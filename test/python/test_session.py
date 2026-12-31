"""End-to-end tests of operator sessions: a real websocket server and real aiortc peers
on both ends, with the ROS robot, the cameras and the Firebase room faked. No ROS, robot
or Firebase needed."""

import asyncio
import json
import pathlib
import socket
import sys

import aiohttp
import pytest
from aiortc import RTCPeerConnection, RTCSessionDescription, VideoStreamTrack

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


class FakeRendezvous:
    """The Firebase room, as the server sees it."""

    ready = True

    def __init__(self):
        self.offers = asyncio.Queue()
        self.statuses = []
        self.cleared = 0

    async def publish_offer(self, session_id, offer_id, sdp, streams):
        await self.offers.put((session_id, offer_id, sdp, streams))

    async def clear_offer(self):
        self.cleared += 1

    async def set_status(self, status):
        self.statuses.append(status)

    async def claim_local(self, session_id):
        return "claimed"

    async def release_local(self, session_id):
        pass


async def start_server(rendezvous=None):
    port = free_port()
    media, robot = FakeMedia(), FakeRobot()
    server = TeleopServer(make_config(port), media, rendezvous)
    server.set_robot(robot)
    await server.start()
    return server, media, robot, f"ws://127.0.0.1:{port}/teleop"


async def receive_kind(ws, kind, timeout=10.0):
    """The next control message of `kind`, answering pings on the way."""
    while True:
        msg = await asyncio.wait_for(ws.receive(), timeout)
        if msg.type != aiohttp.WSMsgType.TEXT:
            raise AssertionError(f"socket closed while waiting for {kind}")
        data = json.loads(msg.data)
        if isinstance(data, dict) and data.get("kind") == "ping":
            await ws.send_json({"kind": "pong", "t": data["t"]})
            continue
        if isinstance(data, dict) and data.get("kind") == kind:
            return data


async def hello(ws, session_id="operator-1"):
    await ws.send_json(
        {
            "kind": "hello",
            "protocol": PROTOCOL_VERSION,
            "sessionId": session_id,
            "transport": "local",
        }
    )
    return await receive_kind(ws, "welcome" if session_id else "rejected")


def test_operator_session_end_to_end():
    async def scenario():
        server, media, robot, url = await start_server()
        try:
            async with aiohttp.ClientSession() as http:
                ws = await http.ws_connect(url)
                welcome = await hello(ws)
                assert welcome["robot"] == "stretch-se4-9999"
                assert robot.sessions_started == 1 and media.started == 1

                # The robot offers media; answer it like the browser does.
                offer = await receive_kind(ws, "offer")
                assert set(offer["streams"].values()) == {"overhead", "gripper"}
                pc = RTCPeerConnection()
                tracks, telemetry = [], asyncio.Queue()
                pc.on("track", lambda track: tracks.append(track))

                @pc.on("datachannel")
                def on_datachannel(channel):
                    assert channel.label == "telemetry"
                    channel.on("message", lambda m: telemetry.put_nowait(json.loads(m)))

                await pc.setRemoteDescription(
                    RTCSessionDescription(offer["sdp"], "offer")
                )
                await pc.setLocalDescription(await pc.createAnswer())
                await ws.send_json({"kind": "answer", "sdp": pc.localDescription.sdp})

                # Commands reach the robot; camera choice reaches the media.
                await ws.send_json(
                    {"type": "driveBase", "modifier": {"linVel": 0.1, "angVel": 0}}
                )
                await ws.send_json(
                    [
                        {"type": "getRunStop"},
                        {"type": "setCameraPerspective", "perspective": "left"},
                    ]
                )
                for _ in range(50):
                    if len(robot.commands) == 2 and media.perspectives:
                        break
                    await asyncio.sleep(0.05)
                assert [c["type"] for c in robot.commands] == [
                    "driveBase",
                    "getRunStop",
                ]
                assert media.perspectives == ["left"]

                # Reliable telemetry comes over the websocket, in order.
                server.emit({"type": "isRunStopped", "enabled": False})
                server.emit({"type": "mode", "value": "position"})
                received = []
                while len(received) < 2:
                    msg = json.loads((await asyncio.wait_for(ws.receive(), 5)).data)
                    if msg.get("type"):
                        received.append(msg["type"])
                    elif msg.get("kind") == "ping":
                        await ws.send_json({"kind": "pong", "t": msg["t"]})
                assert received == ["isRunStopped", "mode"]

                # Once the telemetry channel is open, lossy messages use it.
                for _ in range(100):
                    session = server.session
                    if (
                        session.peer
                        and session.peer.telemetry
                        and session.peer.telemetry.readyState == "open"
                    ):
                        break
                    await asyncio.sleep(0.1)
                else:
                    pytest.fail("telemetry channel never opened")
                server.emit(
                    {"type": "validJointState", "robotPose": {"joint_lift": 0.5}}, True
                )
                state = await asyncio.wait_for(telemetry.get(), 5)
                assert state["robotPose"]["joint_lift"] == 0.5
                assert len(tracks) == 2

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
                rejected = await receive_kind(other, "rejected")
                assert rejected["reason"] == "occupied"
                await other.close()

                # Leaving stops the robot and frees the robot for the next operator.
                await ws.send_json({"kind": "bye"})
                await ws.close()
                for _ in range(50):
                    if server.session is None:
                        break
                    await asyncio.sleep(0.05)
                assert server.session is None
                assert robot.sessions_ended == 1 and media.released == 1
                await pc.close()

                again = await http.ws_connect(url)
                assert (await hello(again, "operator-2"))["sessionId"] == "operator-2"
                await again.close()
        finally:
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
                        "protocol": 0,
                        "sessionId": "s",
                        "transport": "local",
                    }
                )
                rejected = await receive_kind(ws, "rejected")
                assert rejected["reason"] == "protocol"
                assert robot.sessions_started == 0
        finally:
            await server.stop()

    asyncio.run(scenario())


def test_silent_operator_is_dropped_and_the_robot_stopped(monkeypatch):
    monkeypatch.setattr(session_module, "OPERATOR_TIMEOUT_S", 1.5)

    async def scenario():
        server, media, robot, url = await start_server()
        try:
            async with aiohttp.ClientSession() as http:
                ws = await http.ws_connect(url)
                await hello(ws)
                # Stop answering pings.
                closed = False
                for _ in range(80):
                    msg = await asyncio.wait_for(ws.receive(), 5)
                    if msg.type in (
                        aiohttp.WSMsgType.CLOSE,
                        aiohttp.WSMsgType.CLOSED,
                        aiohttp.WSMsgType.CLOSING,
                    ):
                        closed = True
                        break
                    data = json.loads(msg.data)
                    if data.get("kind") == "bye":
                        assert data["reason"] == "operator timed out"
                assert closed
                assert server.session is None
                assert robot.sessions_ended == 1
        finally:
            await server.stop()

    asyncio.run(scenario())


def test_same_tab_reconnecting_replaces_its_old_socket():
    async def scenario():
        server, _, robot, url = await start_server()
        try:
            async with aiohttp.ClientSession() as http:
                first = await http.ws_connect(url)
                await hello(first, "tab")
                second = await http.ws_connect(url)
                await hello(second, "tab")
                assert server.session is not None and server.session.ws is not None
                bye = await receive_kind(first, "bye")
                assert bye["reason"] == "replaced by a reconnect"
                assert robot.sessions_started == 2
                await second.close()
        finally:
            await server.stop()

    asyncio.run(scenario())


class CloudOperator:
    """A browser in the cloud: answers the robot's offers and talks over "messages"."""

    def __init__(self, server, session_id):
        self.server = server
        self.session_id = session_id
        self.pc = None
        self.inbox = asyncio.Queue()
        self.channel = None

    async def answer(self, offer):
        session_id, offer_id, sdp, streams = offer
        assert session_id == self.session_id
        assert set(streams.values()) == {"overhead", "gripper"}
        if self.pc is not None:
            await self.pc.close()
        pc = RTCPeerConnection()
        self.pc = pc
        opened = asyncio.Event()

        @pc.on("datachannel")
        def on_datachannel(channel):
            if channel.label != "messages":
                return
            self.channel = channel
            channel.on("message", lambda m: self.inbox.put_nowait(json.loads(m)))
            opened.set()

        await pc.setRemoteDescription(RTCSessionDescription(sdp, "offer"))
        await pc.setLocalDescription(await pc.createAnswer())
        await self.server.on_cloud_answer(
            self.session_id, offer_id, pc.localDescription.sdp
        )
        await asyncio.wait_for(opened.wait(), 10)
        return offer_id

    async def receive(self, kind=None, type_=None, timeout=10):
        while True:
            data = await asyncio.wait_for(self.inbox.get(), timeout)
            if data.get("kind") == "ping":
                self.channel.send(json.dumps({"kind": "pong", "t": data["t"]}))
                continue
            if (kind and data.get("kind") == kind) or (
                type_ and data.get("type") == type_
            ):
                return data


def test_cloud_operator_drives_over_a_data_channel():
    async def scenario():
        room = FakeRendezvous()
        server, media, robot, url = await start_server(room)
        operator = CloudOperator(server, "cloud-1")
        try:
            # Taking the seat is what admits them: the robot offers straight away.
            await server.on_cloud_seat("cloud-1")
            first_offer = await asyncio.wait_for(room.offers.get(), 10)
            await operator.answer(first_offer)
            welcome = await operator.receive(kind="welcome")
            assert welcome["sessionId"] == "cloud-1"
            assert "occupied" in room.statuses

            # Commands go over "messages"; reliable telemetry comes back on it.
            operator.channel.send(json.dumps({"type": "getRunStop"}))
            server.emit({"type": "isRunStopped", "enabled": False})
            assert (await operator.receive(type_="isRunStopped"))["enabled"] is False
            for _ in range(40):
                if robot.commands:
                    break
                await asyncio.sleep(0.05)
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
            assert second_offer[1] != first_offer[1]
            await server.on_cloud_answer(
                "cloud-1", first_offer[1], "v=0\r\n"
            )  # ignored
            await operator.answer(second_offer)
            await operator.receive(kind="welcome")
            assert robot.sessions_started >= 2

            # Losing the seat ends the session and stops the robot.
            await server.on_cloud_seat(None)
            assert server.session is None
            assert robot.sessions_ended >= 1
            assert room.cleared == 1
        finally:
            if operator.pc is not None:
                await operator.pc.close()
            await server.stop()

    asyncio.run(scenario())


def test_a_cloud_operator_waits_for_the_lan_operator_to_finish():
    async def scenario():
        room = FakeRendezvous()
        server, _, _, url = await start_server(room)
        try:
            async with aiohttp.ClientSession() as http:
                lan = await http.ws_connect(url)
                await hello(lan, "lan")
                # Only possible when the LAN seat was granted without Firebase.
                await server.on_cloud_seat("cloud-2")
                assert server.session.transport == "local"
                assert room.offers.empty()
                await lan.send_json({"kind": "bye"})
                offer = await asyncio.wait_for(room.offers.get(), 10)
                assert offer[0] == "cloud-2"
                assert server.session.transport == "firebase"
                await lan.close()
        finally:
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
