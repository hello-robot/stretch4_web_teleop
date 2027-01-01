"""End-to-end tests of operator sessions: a real websocket server and real aiortc peers
on both ends, with the ROS robot, the cameras and the Firebase room faked. No ROS, robot
or Firebase needed."""

import asyncio
import json
import pathlib
import socket
import sys

import aiohttp
from aiortc import (
    RTCConfiguration,
    RTCPeerConnection,
    RTCSessionDescription,
    VideoStreamTrack,
)

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from stretch4_web_teleop_server import session as session_module  # noqa: E402
from stretch4_web_teleop_server.config import ServerConfig  # noqa: E402
from stretch4_web_teleop_server.session import (  # noqa: E402
    PROTOCOL_VERSION,
    TeleopServer,
)


class FakeMedia:
    def __init__(self):
        self.perspectives = []
        self.started = 0
        self.released = 0

    def tracks(self):
        return {"overhead": VideoStreamTrack(), "gripper": VideoStreamTrack()}

    def start(self):
        self.started += 1

    def release(self):
        self.released += 1

    def stop(self):
        pass

    def set_perspective(self, perspective):
        self.perspectives.append(perspective)
        return True

    def stats(self):
        return {}


class FakeRobot:
    def __init__(self):
        self.commands = []
        self.sessions_started = 0
        self.sessions_ended = 0

    def handle_command(self, message):
        self.commands.append(message)

    def on_session_start(self):
        self.sessions_started += 1

    def on_session_end(self):
        self.sessions_ended += 1


class FakeRendezvous:
    """The Firebase room, as the server sees it."""

    ready = True

    def __init__(self):
        self.offers = asyncio.Queue()
        self.statuses = []
        self.cleared = 0

    async def publish_offer(self, session_id, offer_id, sdp, streams):
        await self.offers.put(
            {
                "sessionId": session_id,
                "offerId": offer_id,
                "sdp": sdp,
                "streams": streams,
            }
        )

    async def clear_offer(self):
        self.cleared += 1

    async def set_status(self, status):
        self.statuses.append(status)

    async def claim_local(self, session_id):
        return "claimed"

    async def release_local(self, session_id):
        pass


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def make_config(port: int) -> ServerConfig:
    return ServerConfig(
        repo_dir=pathlib.Path(__file__).resolve().parents[2],
        fleet_id="stretch-se4-9999",
        hosting_mode="local",
        ws_host="127.0.0.1",
        ws_port=port,
        local_server_url="https://localhost",
        video_params_file=pathlib.Path("unused"),
        video_fps=15,
        video_max_dim=1280,
        gripper_video_fps=15,
        audio_device="",
        ice_servers=[],
        features={"voice_control_interface": False},
    )


async def start_server(rendezvous=None):
    port = free_port()
    media, robot = FakeMedia(), FakeRobot()
    server = TeleopServer(make_config(port), media, rendezvous)
    server.set_robot(robot)
    await server.start()
    return server, media, robot, f"ws://127.0.0.1:{port}/teleop"


async def receive_kind(ws, kind, timeout=10.0):
    """The next message of `kind` on a websocket."""
    while True:
        msg = await asyncio.wait_for(ws.receive(), timeout)
        if msg.type != aiohttp.WSMsgType.TEXT:
            raise AssertionError(f"socket closed while waiting for {kind}")
        data = json.loads(msg.data)
        if isinstance(data, dict) and data.get("kind") == kind:
            return data


async def wait_for(condition, timeout=5.0):
    for _ in range(int(timeout / 0.05)):
        if condition():
            return
        await asyncio.sleep(0.05)
    raise AssertionError("timed out")


class Operator:
    """A browser: answers the robot's offers and talks over "messages"."""

    def __init__(self):
        self.pc = None
        self.inbox = asyncio.Queue()
        self.telemetry = asyncio.Queue()
        self.channel = None
        self.tracks = []
        self.answer_pings = True

    async def answer(self, offer, send_answer):
        assert set(offer["streams"].values()) == {"overhead", "gripper"}
        if self.pc is not None:
            await self.pc.close()
        # No STUN: aiortc would wait for answers on every interface before answering.
        pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.pc = pc
        opened = asyncio.Event()
        pc.on("track", lambda track: self.tracks.append(track))

        @pc.on("datachannel")
        def on_datachannel(channel):
            if channel.label == "telemetry":
                channel.on(
                    "message", lambda m: self.telemetry.put_nowait(json.loads(m))
                )
                return
            assert channel.label == "messages"
            self.channel = channel
            channel.on("message", lambda m: self._on_message(json.loads(m)))
            opened.set()

        await pc.setRemoteDescription(RTCSessionDescription(offer["sdp"], "offer"))
        await pc.setLocalDescription(await pc.createAnswer())
        await send_answer(offer["offerId"], pc.localDescription.sdp)
        await asyncio.wait_for(opened.wait(), 10)

    def _on_message(self, data):
        if isinstance(data, dict) and data.get("kind") == "ping":
            if self.answer_pings:
                self.channel.send(json.dumps({"kind": "pong", "t": data["t"]}))
            return
        self.inbox.put_nowait(data)

    def send(self, message):
        self.channel.send(json.dumps(message))

    async def receive(self, kind=None, type_=None, timeout=10):
        while True:
            data = await asyncio.wait_for(self.inbox.get(), timeout)
            if isinstance(data, dict) and (
                (kind and data.get("kind") == kind)
                or (type_ and data.get("type") == type_)
            ):
                return data

    async def close(self):
        if self.pc is not None:
            await self.pc.close()


async def lan_join(http, url, session_id="operator-1"):
    """Say hello, answer the offer and wait for the welcome. Returns (ws, operator)."""
    ws = await http.ws_connect(url)
    await ws.send_json(
        {
            "kind": "hello",
            "protocol": PROTOCOL_VERSION,
            "sessionId": session_id,
            "transport": "local",
        }
    )
    operator = Operator()
    offer = await receive_kind(ws, "offer")

    async def send_answer(offer_id, sdp):
        await ws.send_json({"kind": "answer", "sdp": sdp, "offerId": offer_id})

    await operator.answer(offer, send_answer)
    welcome = await operator.receive(kind="welcome")
    assert welcome["sessionId"] == session_id
    return ws, operator


def test_lan_operator_drives_over_the_data_channel():
    async def scenario():
        server, media, robot, url = await start_server()
        operator = None
        try:
            async with aiohttp.ClientSession() as http:
                ws, operator = await lan_join(http, url)
                assert robot.sessions_started >= 1 and media.started == 1
                assert len(operator.tracks) == 2

                # Commands go over "messages"; camera choice reaches the media.
                operator.send({"type": "driveBase", "modifier": {"linVel": 0.1}})
                operator.send(
                    [
                        {"type": "getRunStop"},
                        {"type": "setCameraPerspective", "perspective": "left"},
                    ]
                )
                await wait_for(lambda: len(robot.commands) == 2 and media.perspectives)
                assert [c["type"] for c in robot.commands] == [
                    "driveBase",
                    "getRunStop",
                ]

                # Reliable telemetry comes back on "messages", in order.
                server.emit({"type": "isRunStopped", "enabled": False})
                server.emit({"type": "mode", "value": "position"})
                first = await operator.receive(type_="isRunStopped")
                second = await operator.receive(type_="mode")
                assert first["enabled"] is False and second["value"] == "position"

                # Superseded state uses the lossy channel.
                await wait_for(
                    lambda: server.session.peer.telemetry.readyState == "open"
                )
                server.emit(
                    {"type": "validJointState", "robotPose": {"joint_lift": 0.5}}, True
                )
                state = await asyncio.wait_for(operator.telemetry.get(), 5)
                assert state["robotPose"]["joint_lift"] == 0.5

                # Commands sent on the websocket are not accepted any more.
                await ws.send_json({"type": "driveBase", "modifier": {"linVel": 1}})
                await asyncio.sleep(0.3)
                assert len(robot.commands) == 2

                # A second operator is turned away while the first drives.
                other = await http.ws_connect(url)
                await other.send_json(
                    {
                        "kind": "hello",
                        "protocol": PROTOCOL_VERSION,
                        "sessionId": "operator-2",
                        "transport": "local",
                    }
                )
                assert (await receive_kind(other, "rejected"))["reason"] == "occupied"
                await other.close()

                # Asking for a new peer connection gets a new offer on the websocket.
                await ws.send_json({"kind": "renegotiate"})
                offer = await receive_kind(ws, "offer")

                async def send_answer(offer_id, sdp):
                    await ws.send_json(
                        {"kind": "answer", "sdp": sdp, "offerId": offer_id}
                    )

                await operator.answer(offer, send_answer)
                await operator.receive(kind="welcome")

                # Closing the websocket ends the session and frees the robot.
                await ws.close()
                await wait_for(lambda: server.session is None and media.released == 1)
                assert robot.sessions_ended >= 1

                again, second_operator = await lan_join(http, url, "operator-2")
                await second_operator.close()
                await again.close()
        finally:
            if operator is not None:
                await operator.close()
            await server.stop()

    asyncio.run(scenario())


def test_wrong_protocol_is_refused():
    async def scenario():
        server, _, robot, url = await start_server()
        try:
            async with aiohttp.ClientSession() as http:
                ws = await http.ws_connect(url)
                await ws.send_json(
                    {
                        "kind": "hello",
                        "protocol": 1,
                        "sessionId": "s",
                        "transport": "local",
                    }
                )
                assert (await receive_kind(ws, "rejected"))["reason"] == "protocol"
                assert robot.sessions_started == 0
        finally:
            await server.stop()

    asyncio.run(scenario())


def test_silent_operator_stops_the_robot_until_they_reconnect(monkeypatch):
    monkeypatch.setattr(session_module, "OPERATOR_TIMEOUT_S", 1.5)

    async def scenario():
        server, _, robot, url = await start_server()
        operator = None
        try:
            async with aiohttp.ClientSession() as http:
                ws, operator = await lan_join(http, url)
                ended_before = robot.sessions_ended
                operator.answer_pings = False
                await wait_for(lambda: robot.sessions_ended > ended_before, timeout=6)
                # The session survives while the websocket does: the operator can ask
                # for a new peer connection.
                assert server.session is not None
                assert not server.session.link_up
                await ws.send_json({"kind": "renegotiate"})
                offer = await receive_kind(ws, "offer")
                operator.answer_pings = True

                async def send_answer(offer_id, sdp):
                    await ws.send_json(
                        {"kind": "answer", "sdp": sdp, "offerId": offer_id}
                    )

                await operator.answer(offer, send_answer)
                await operator.receive(kind="welcome")
                await ws.close()
        finally:
            if operator is not None:
                await operator.close()
            await server.stop()

    asyncio.run(scenario())


def test_same_tab_reconnecting_replaces_its_old_socket():
    async def scenario():
        server, _, robot, url = await start_server()
        operators = []
        try:
            async with aiohttp.ClientSession() as http:
                first, operator = await lan_join(http, url, "tab")
                operators.append(operator)
                second, operator = await lan_join(http, url, "tab")
                operators.append(operator)
                bye = await receive_kind(first, "bye")
                assert bye["reason"] == "replaced by a reconnect"
                assert server.session is not None and server.session.ws is not None
                await second.close()
        finally:
            for operator in operators:
                await operator.close()
            await server.stop()

    asyncio.run(scenario())


def test_cloud_operator_drives_over_a_data_channel():
    async def scenario():
        room = FakeRendezvous()
        server, media, robot, url = await start_server(room)
        operator = Operator()

        async def send_answer(offer_id, sdp):
            await server.on_cloud_answer("cloud-1", offer_id, sdp)

        try:
            # Taking the seat is what admits them: the robot offers straight away.
            await server.on_cloud_seat("cloud-1")
            first_offer = await asyncio.wait_for(room.offers.get(), 10)
            assert first_offer["sessionId"] == "cloud-1"
            await operator.answer(first_offer, send_answer)
            await operator.receive(kind="welcome")
            assert "occupied" in room.statuses

            operator.send({"type": "getRunStop"})
            server.emit({"type": "isRunStopped", "enabled": False})
            assert (await operator.receive(type_="isRunStopped"))["enabled"] is False
            await wait_for(lambda: robot.commands)
            assert [c["type"] for c in robot.commands] == ["getRunStop"]

            # A LAN operator is turned away while the cloud operator drives.
            async with aiohttp.ClientSession() as http:
                lan = await http.ws_connect(url)
                await lan.send_json(
                    {
                        "kind": "hello",
                        "protocol": PROTOCOL_VERSION,
                        "sessionId": "lan",
                        "transport": "local",
                    }
                )
                assert (await receive_kind(lan, "rejected"))["reason"] == "occupied"
                await lan.close()

            # Asking for a new peer connection gets a new offer; the old answer is stale.
            await server.on_cloud_renegotiate("cloud-1")
            second_offer = await asyncio.wait_for(room.offers.get(), 10)
            assert second_offer["offerId"] != first_offer["offerId"]
            await server.on_cloud_answer("cloud-1", first_offer["offerId"], "v=0\r\n")
            await operator.answer(second_offer, send_answer)
            await operator.receive(kind="welcome")

            # Losing the seat ends the session and stops the robot.
            await server.on_cloud_seat(None)
            assert server.session is None
            assert robot.sessions_ended >= 1
            assert room.cleared == 1
        finally:
            await operator.close()
            await server.stop()

    asyncio.run(scenario())


def test_a_cloud_operator_waits_for_the_lan_operator_to_finish():
    async def scenario():
        room = FakeRendezvous()
        server, _, _, url = await start_server(room)
        operator = None
        try:
            async with aiohttp.ClientSession() as http:
                lan, operator = await lan_join(http, url, "lan")
                # Only possible when the LAN seat was granted without Firebase.
                await server.on_cloud_seat("cloud-2")
                assert server.session.transport == "local"
                assert room.offers.empty()
                await lan.send_json({"kind": "bye"})
                offer = await asyncio.wait_for(room.offers.get(), 10)
                assert offer["sessionId"] == "cloud-2"
                assert server.session.transport == "firebase"
                await lan.close()
        finally:
            if operator is not None:
                await operator.close()
            await server.stop()

    asyncio.run(scenario())


def test_lan_hello_cannot_claim_to_be_a_cloud_operator():
    async def scenario():
        server, _, robot, url = await start_server(FakeRendezvous())
        try:
            async with aiohttp.ClientSession() as http:
                ws = await http.ws_connect(url)
                await ws.send_json(
                    {
                        "kind": "hello",
                        "protocol": PROTOCOL_VERSION,
                        "sessionId": "x",
                        "transport": "firebase",
                    }
                )
                assert (await receive_kind(ws, "rejected"))["reason"] == "protocol"
                assert robot.sessions_started == 0
        finally:
            await server.stop()

    asyncio.run(scenario())
