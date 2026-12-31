"""Operator sessions: who drives, and the link their commands travel over.

There is one operator at a time, over one of two links:

- LAN operators: a websocket. server.js forwards wss://<host>/teleop here.
- Cloud operators: a WebRTC data channel named "messages" (ordered, reliable). The offer
  and answer go through the operator's Firebase room (see firebase.py), because a
  cloud operator usually cannot open a connection to the robot.

Both links carry the same JSON text messages. Messages with a "kind" are session
control; messages with a "type" are the application messages in
src/shared/commands.tsx (operator to robot) and src/shared/util.tsx (robot to operator).
Either side may send a JSON array of application messages.

    operator -> robot  {"kind": "hello", "protocol": 1, "sessionId": "...",
                        "transport": "local"}                    websocket only
    robot -> operator  {"kind": "welcome", "sessionId", "robot", "voice": {...}}
                     | {"kind": "rejected", "reason": "occupied" | "protocol", "detail"}
    robot -> operator  {"kind": "offer", "sdp", "streams": {mid: name}}  websocket only
    operator -> robot  {"kind": "answer", "sdp"}                         websocket only
    operator -> robot  {"kind": "renegotiate"}           new peer connection, new offer
    robot -> operator  {"kind": "ping", "t"}   operator -> robot {"kind": "pong", "t"}
    either             {"kind": "bye", "reason"?}

A cloud operator says no hello: holding the Firebase seat is what admits them. The robot
offers as soon as they take it, and says welcome once their "messages" channel opens.

Telemetry that the next message supersedes (joint states, odometry, map pose) goes over
the WebRTC "telemetry" data channel once it is open: unordered, never retransmitted.
Everything else goes over the session's link, in order.
"""

import asyncio
import json
import logging
import math
import ssl
import time
from collections import deque
from pathlib import Path
from typing import Any

import aiohttp
from aiohttp import web

from stretch4_web_teleop_server.config import ServerConfig
from stretch4_web_teleop_server.media import RobotMedia
from stretch4_web_teleop_server.webrtc import MediaPeer

logger = logging.getLogger(__name__)

PROTOCOL_VERSION = 1
HELLO_TIMEOUT_S = 10.0
PING_INTERVAL_S = 1.0
OPERATOR_TIMEOUT_S = 6.0
"""An operator silent this long is gone: the robot stops. A LAN session ends and frees
the seat; a cloud session waits for the operator to ask for a new peer connection, for
as long as they hold the Firebase seat."""
LOSSY_TYPES = frozenset({"validJointState", "odom", "amclPose"})


# ------------------------------------------------------------------ serialisation


def _default(value: Any) -> Any:
    """JSON for numpy scalars and arrays, which ROS conversions sometimes leave behind."""
    if hasattr(value, "tolist"):
        return value.tolist()
    if hasattr(value, "item"):
        return value.item()
    if isinstance(value, (set, tuple)):
        return list(value)
    raise TypeError(f"{type(value).__name__} is not JSON serializable")


def _sanitize(value: Any) -> Any:
    """Replace NaN and infinities with None, as JSON.stringify does."""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {k: _sanitize(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_sanitize(v) for v in value]
    if hasattr(value, "tolist"):
        return _sanitize(value.tolist())
    return value


def dumps(message: Any) -> str:
    """Compact JSON the browser's JSON.parse accepts."""
    try:
        return json.dumps(
            message, allow_nan=False, separators=(",", ":"), default=_default
        )
    except ValueError:
        return json.dumps(_sanitize(message), separators=(",", ":"), default=_default)


# ------------------------------------------------------------------------- session


class Session:
    """One operator, over a websocket (LAN) or a WebRTC data channel (cloud)."""

    def __init__(
        self,
        session_id: str,
        transport: str,
        ws: web.WebSocketResponse | None = None,
    ) -> None:
        self.id = session_id
        self.transport = transport
        self.ws = ws
        self.channel = None
        """Cloud sessions: the open "messages" data channel, if there is one."""
        self.peer: MediaPeer | None = None
        self.last_seen = time.monotonic()
        self.reliable: deque[Any] = deque()
        self.lossy: dict[str, Any] = {}
        self.wake = asyncio.Event()
        self.tasks: list[asyncio.Task] = []
        self.ended = False
        self.end_reason = ""
        self.voice_registered = False

    @property
    def is_cloud(self) -> bool:
        return self.ws is None

    @property
    def link_up(self) -> bool:
        if self.ws is not None:
            return not self.ws.closed
        return self.channel is not None and self.channel.readyState == "open"

    async def send_text(self, text: str) -> None:
        """Send on the session's link.

        Raises:
            ConnectionResetError: The link is down.
        """
        if self.ws is not None:
            await self.ws.send_str(text)
        elif self.channel is not None and self.channel.readyState == "open":
            self.channel.send(text)
        else:
            raise ConnectionResetError("link down")

    def __repr__(self) -> str:
        return f"<{self.transport} session {self.id[:8]}>"


class TeleopServer:
    """Serves operators, one at a time, and connects them to the robot."""

    def __init__(
        self, config: ServerConfig, media: RobotMedia, rendezvous=None
    ) -> None:
        self.config = config
        self.media = media
        self.rendezvous = rendezvous
        self.robot = None
        self.loop = asyncio.get_running_loop()
        self.session: Session | None = None
        self._admit = asyncio.Lock()
        self._cloud_seat: str | None = None
        """The cloud operator holding the Firebase seat, whether or not they drive."""
        self._runner: web.AppRunner | None = None
        self._http: aiohttp.ClientSession | None = None
        self._loopback_ssl = _loopback_ssl_context(config.repo_dir)

    # -------------------------------------------------------------- lifecycle

    def set_robot(self, robot) -> None:
        """Attach the RosRobot that commands are sent to."""
        self.robot = robot

    async def start(self) -> None:
        app = web.Application()
        app.router.add_get("/teleop", self._handle_ws)
        app.router.add_get("/healthz", self._handle_health)
        self._runner = web.AppRunner(app, access_log=None)
        await self._runner.setup()
        site = web.TCPSite(self._runner, self.config.ws_host, self.config.ws_port)
        await site.start()
        self._http = aiohttp.ClientSession()
        logger.info(
            "LAN operators: ws://%s:%d/teleop (wss://<robot>/teleop through server.js)",
            self.config.ws_host,
            self.config.ws_port,
        )

    async def stop(self) -> None:
        if self.session is not None:
            await self._end(self.session, "robot shutting down", notify=True)
        if self._runner is not None:
            await self._runner.cleanup()
        if self._http is not None:
            await self._http.close()

    # ---------------------------------------------------------------- outbound

    def emit(self, message: dict, lossy: bool = False) -> None:
        """Send an application message to the operator. Thread-safe."""
        self.loop.call_soon_threadsafe(self._enqueue, message, lossy)

    def _enqueue(self, message: Any, lossy: bool = False) -> None:
        session = self.session
        if session is None or session.ended or not session.link_up:
            # Nobody to tell. The operator asks for the state it needs on connecting.
            return
        if lossy and isinstance(message, dict):
            if session.peer is not None and session.peer.send_telemetry(dumps(message)):
                return
            session.lossy[message.get("type", "")] = message
        else:
            session.reliable.append(message)
        session.wake.set()

    async def _sender(self, session: Session) -> None:
        """Drain a session's queues onto its link, reliable messages first."""
        while not session.ended:
            await session.wake.wait()
            session.wake.clear()
            try:
                while session.reliable:
                    await session.send_text(dumps(session.reliable.popleft()))
                if session.lossy:
                    pending, session.lossy = session.lossy, {}
                    for message in pending.values():
                        await session.send_text(dumps(message))
            except (ConnectionResetError, RuntimeError) as err:
                logger.info("%s: send failed: %s", session, err)
                session.reliable.clear()
                session.lossy.clear()

    async def _send_control(self, session: Session, message: dict) -> None:
        try:
            await session.send_text(dumps(message))
        except (ConnectionResetError, RuntimeError):
            pass

    # ------------------------------------------------------------- LAN operators

    async def _handle_health(self, request: web.Request) -> web.Response:
        session = self.session
        return web.json_response(
            {
                "ok": True,
                "robot": self.config.fleet_id,
                "rosReady": self.robot is not None,
                "session": None
                if session is None
                else {"transport": session.transport, "linkUp": session.link_up},
                "firebase": None if self.rendezvous is None else self.rendezvous.ready,
                **self.media.stats(),
            }
        )

    async def _handle_ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(max_msg_size=16 * 1024 * 1024, heartbeat=None)
        await ws.prepare(request)
        peer = request.headers.get("X-Forwarded-For", request.remote)

        try:
            first = await ws.receive(timeout=HELLO_TIMEOUT_S)
        except asyncio.TimeoutError:
            await ws.close(code=4000, message=b"no hello")
            return ws
        hello = _parse(first.data) if first.type == aiohttp.WSMsgType.TEXT else None
        if not isinstance(hello, dict) or hello.get("kind") != "hello":
            await ws.close(code=4000, message=b"expected hello")
            return ws

        session = await self._admit_lan_session(ws, hello, peer)
        if session is None:
            await ws.close()
            return ws

        try:
            async for msg in ws:
                if msg.type != aiohttp.WSMsgType.TEXT:
                    continue
                session.last_seen = time.monotonic()
                data = _parse(msg.data)
                if data is None:
                    continue
                await self._on_message(session, data)
                if session.ended:
                    break
        finally:
            if not session.ended:
                await self._end(session, "websocket closed", notify=False)
        return ws

    async def _admit_lan_session(
        self, ws: web.WebSocketResponse, hello: dict, peer: str | None
    ) -> Session | None:
        """Decide whether this LAN operator may drive, and start their session if so."""

        async def reject(reason: str, detail: str) -> None:
            logger.info("Rejected operator from %s: %s (%s)", peer, reason, detail)
            await ws.send_str(
                dumps({"kind": "rejected", "reason": reason, "detail": detail})
            )

        session_id = hello.get("sessionId")
        if hello.get("protocol") != PROTOCOL_VERSION:
            await reject(
                "protocol",
                f"This robot speaks protocol {PROTOCOL_VERSION}; reload the page to get "
                "the matching interface.",
            )
            return None
        if not isinstance(session_id, str) or not session_id:
            await reject("protocol", "hello needs a sessionId")
            return None
        if hello.get("transport", "local") != "local":
            await reject(
                "protocol", "Cloud operators connect through the Firebase room."
            )
            return None

        async with self._admit:
            current = self.session
            same_session = (
                current is not None
                and current.id == session_id
                and current.transport == "local"
            )
            if current is not None and not same_session:
                await reject("occupied", "Another operator is driving this robot.")
                return None
            if same_session:
                # The same tab reconnecting, e.g. after its network changed: it keeps
                # the seat, and the half-open old socket is dropped.
                await self._end(
                    current, "replaced by a reconnect", notify=True, keep_seat=True
                )
            elif self.rendezvous is not None:
                outcome = await self.rendezvous.claim_local(session_id)
                if outcome == "held":
                    await reject("occupied", "A cloud operator is driving this robot.")
                    return None
                if outcome == "unavailable":
                    logger.warning("Firebase lease unreachable, granting the LAN seat")

            session = Session(session_id, "local", ws)
            self.session = session

        logger.info("Operator connected: %s from %s", session, peer)
        await self._welcome(session)
        await self._begin(session)
        return session

    # ----------------------------------------------------------- cloud operators

    async def on_cloud_seat(self, session_id: str | None) -> None:
        """The Firebase seat changed hands.

        A cloud session whose operator lost the seat ends; a new seat holder gets a
        session, and the robot offers them a peer connection.
        """
        self._cloud_seat = session_id
        session = self.session
        if session is not None and session.is_cloud and session.id != session_id:
            await self._end(session, "operator seat released", notify=True)
        if session_id is not None:
            await self._start_cloud_session(session_id)

    async def on_cloud_answer(self, session_id: str, offer_id: str, sdp: str) -> None:
        """The cloud operator answered an offer, in their seat."""
        session = self.session
        peer = session.peer if session is not None else None
        if session is None or not session.is_cloud or session.id != session_id:
            return
        if peer is None or peer.offer_id != offer_id:
            logger.info("%s: ignoring an answer to an old offer", session)
            return
        try:
            await peer.accept_answer(sdp)
        except Exception as err:
            logger.warning("%s: bad answer: %s", session, err)

    async def on_cloud_renegotiate(self, session_id: str) -> None:
        """The cloud operator asked for a new peer connection, in their seat."""
        session = self.session
        if session is not None and session.is_cloud and session.id == session_id:
            logger.info("%s: operator asked for a new peer connection", session)
            await self._new_peer(session)
        elif session is None and session_id == self._cloud_seat:
            # A session that ended (the operator said bye) while they kept the seat.
            await self._start_cloud_session(session_id)

    async def _start_cloud_session(self, session_id: str) -> None:
        async with self._admit:
            if self._cloud_seat != session_id:
                return
            current = self.session
            if current is not None:
                if current.id != session_id:
                    # Only possible when a LAN operator was let in while Firebase was
                    # unreachable. They keep the robot; this operator gets it after.
                    logger.warning(
                        "Ignoring cloud operator %s while %s drives",
                        session_id[:8],
                        current,
                    )
                return
            session = Session(session_id, "firebase")
            self.session = session
        logger.info("Operator holds the seat: %s", session)
        await self._begin(session)

    def _on_channel(self, session: Session, peer: MediaPeer, channel) -> None:
        """A cloud operator's "messages" channel opened: that is their link now."""
        if session.ended or session.peer is not peer:
            channel.close()
            return
        session.channel = channel
        session.last_seen = time.monotonic()

        @channel.on("message")
        def on_message(text) -> None:
            session.last_seen = time.monotonic()
            data = _parse(text)
            if data is not None:
                asyncio.ensure_future(self._on_message(session, data))

        @channel.on("close")
        def on_close() -> None:
            if session.channel is channel and not session.ended:
                session.channel = None
                logger.warning("%s: messages channel closed", session)
                self._stop_robot(session)

        logger.info("%s: messages channel open", session)
        asyncio.ensure_future(self._welcome(session))
        if self.robot is not None:
            self.robot.on_session_start()

    # ------------------------------------------------------------- both doors

    async def _welcome(self, session: Session) -> None:
        voice = await self._voice_session(session, active=True)
        await self._send_control(
            session,
            {
                "kind": "welcome",
                "protocol": PROTOCOL_VERSION,
                "sessionId": session.id,
                "robot": self.config.fleet_id,
                "voice": voice,
            },
        )

    async def _begin(self, session: Session) -> None:
        """Stop whatever the last session left moving, and offer media."""
        if self.robot is not None:
            self.robot.on_session_start()
        if self.rendezvous is not None:
            asyncio.ensure_future(self.rendezvous.set_status("occupied"))
        self.media.start()
        session.tasks = [
            asyncio.create_task(self._sender(session)),
            asyncio.create_task(self._keepalive(session)),
        ]
        await self._new_peer(session)

    async def _on_message(self, session: Session, data: Any) -> None:
        if session.ended:
            return
        if isinstance(data, list):
            for item in data:
                await self._on_message(session, item)
            return
        if not isinstance(data, dict):
            return
        kind = data.get("kind")
        if kind is not None:
            if kind == "answer" and session.peer is not None and not session.is_cloud:
                try:
                    await session.peer.accept_answer(data["sdp"])
                except Exception as err:
                    logger.warning("%s: bad answer: %s", session, err)
            elif kind == "renegotiate":
                await self._new_peer(session)
            elif kind == "bye":
                await self._end(
                    session, data.get("reason") or "operator left", notify=False
                )
            return
        self._on_command(session, data)

    def _on_command(self, session: Session, message: dict) -> None:
        kind = message.get("type")
        if kind == "setCameraPerspective":
            self.media.set_perspective(message.get("perspective", ""))
        elif kind == "setExpandedGripper":
            # The expanded gripper view was a crop of a stream the interface no longer
            # shows; the gripper stream is the overlay view either way.
            pass
        elif kind == "getVoiceCapability":
            svc = self.config.features.get("voice_control_interface", False)
            self._enqueue(
                {
                    "type": "voiceCapability",
                    "enabled": svc,
                    "voiceInputRecording": svc
                    and self.config.features.get("voice_input_recording", False),
                }
            )
        elif kind == "requestVoiceToken":
            asyncio.ensure_future(self._relay_voice_token(session))
        elif self.robot is None:
            logger.warning("Dropped %s: ROS is not up yet", kind)
        else:
            try:
                self.robot.handle_command(message)
            except Exception:
                logger.exception("Command %s failed", kind)

    # --------------------------------------------------------------- the peer

    async def _new_peer(self, session: Session) -> None:
        """Replace the session's peer connection and send the new offer."""
        old, session.peer = session.peer, None
        session.channel = None
        if old is not None:
            await old.close()
        if session.ended:
            return
        peer = MediaPeer(self.media, self.config.ice_servers)
        if session.is_cloud:
            peer.on_messages_channel = lambda channel: self._on_channel(
                session, peer, channel
            )
        session.peer = peer
        try:
            offer = await peer.create_offer()
        except Exception:
            logger.exception("%s: could not create a WebRTC offer", session)
            return
        if session.peer is not peer or session.ended:
            return
        if session.is_cloud:
            await self.rendezvous.publish_offer(
                session.id, peer.offer_id, offer["sdp"], offer["streams"]
            )
        else:
            await self._send_control(session, offer)

    async def _keepalive(self, session: Session) -> None:
        """Ping every second; act on an operator who stopped answering."""
        while not session.ended:
            await asyncio.sleep(PING_INTERVAL_S)
            if not session.link_up:
                continue  # A cloud operator still connecting, or asked to reconnect.
            if time.monotonic() - session.last_seen > OPERATOR_TIMEOUT_S:
                logger.warning(
                    "%s: operator silent for %.0fs", session, OPERATOR_TIMEOUT_S
                )
                if not session.is_cloud:
                    await self._end(session, "operator timed out", notify=True)
                    return
                # They may still hold the seat; stop, and wait for them to ask for a
                # new peer connection.
                session.channel = None
                self._stop_robot(session)
                peer, session.peer = session.peer, None
                if peer is not None:
                    await peer.close()
                continue
            await self._send_control(
                session, {"kind": "ping", "t": int(time.time() * 1000)}
            )

    def _stop_robot(self, session: Session) -> None:
        if self.robot is not None:
            try:
                self.robot.on_session_end()
            except Exception:
                logger.exception("Stopping the robot after %s failed", session)

    # ---------------------------------------------------------------- teardown

    async def _end(
        self, session: Session, reason: str, notify: bool, keep_seat: bool = False
    ) -> None:
        """Stop the robot, close the session's connections and free its seat."""
        if session.ended:
            return
        session.ended = True
        session.end_reason = reason
        session.wake.set()
        logger.info("Operator disconnected: %s (%s)", session, reason)
        if self.session is session:
            self.session = None
        self._stop_robot(session)
        if notify:
            await self._send_control(session, {"kind": "bye", "reason": reason})
        for task in session.tasks:
            if task is not asyncio.current_task():
                task.cancel()
        if session.peer is not None:
            await session.peer.close()
            session.peer = None
        session.channel = None
        if session.ws is not None and not session.ws.closed and notify:
            await session.ws.close()
        if self.session is None:
            self.media.release()

        if not keep_seat:
            await self._voice_session(session, active=False)
            if self.rendezvous is not None:
                if session.is_cloud:
                    await self.rendezvous.clear_offer()
                else:
                    await self.rendezvous.release_local(session.id)
                if self.session is None:
                    await self.rendezvous.set_status("online")
        if (
            self.session is None
            and not session.is_cloud
            and self._cloud_seat is not None
        ):
            # A cloud operator took the seat while this LAN operator drove.
            asyncio.ensure_future(self._start_cloud_session(self._cloud_seat))

    # ------------------------------------------------------------------ voice

    async def _voice_session(self, session: Session, active: bool) -> dict:
        """Tell server.js about LAN sessions so it can mint voice credentials directly.

        Returns:
            What the operator needs: {"svc", "inputRecording", "sessionToken"?}. Cloud
            operators cannot reach server.js and use requestVoiceToken instead.
        """
        svc = self.config.features.get("voice_control_interface", False)
        info: dict[str, Any] = {
            "svc": svc,
            "inputRecording": svc
            and self.config.features.get("voice_input_recording", False),
        }
        if not svc or session.is_cloud or self._http is None:
            return info
        if not active and not session.voice_registered:
            return info
        try:
            async with self._http.post(
                f"{self.config.local_server_url}/internal/teleop-session",
                json={"sessionId": session.id, "active": active},
                ssl=self._loopback_ssl,
                timeout=aiohttp.ClientTimeout(total=3.0),
            ) as response:
                if response.status == 200:
                    body = await response.json()
                    session.voice_registered = active
                    if active and body.get("voiceSessionToken"):
                        info["sessionToken"] = body["voiceSessionToken"]
                else:
                    logger.warning(
                        "server.js refused the voice session: HTTP %s", response.status
                    )
        except Exception as err:
            logger.warning("Could not reach server.js for the voice session: %s", err)
        return info

    async def _relay_voice_token(self, session: Session) -> None:
        """Mint an OpenAI Realtime credential through server.js and pass it on.

        server.js accepts loopback requests without an operator token, which is how
        cloud operators get credentials at all.
        """
        if not self.config.features.get("voice_control_interface", False):
            self._enqueue(
                {
                    "type": "voiceToken",
                    "error": "Voice control is not enabled on this robot",
                }
            )
            return
        try:
            async with self._http.get(
                f"{self.config.local_server_url}/openai-realtime/token",
                ssl=self._loopback_ssl,
                timeout=aiohttp.ClientTimeout(total=15.0),
            ) as response:
                if response.status != 200:
                    text = (await response.text())[:200]
                    self._enqueue(
                        {
                            "type": "voiceToken",
                            "error": f"Token endpoint HTTP {response.status}: {text}",
                        }
                    )
                    return
                self._enqueue(
                    {"type": "voiceToken", "credential": await response.json()}
                )
        except Exception as err:
            self._enqueue({"type": "voiceToken", "error": str(err)})


def _parse(text: Any) -> Any:
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        logger.warning("Malformed message: %.200s", text)
        return None


def _loopback_ssl_context(repo_dir: Path) -> ssl.SSLContext | bool:
    """TLS for calls to this robot's own server.js over https://localhost.

    Its certificate comes from the checkout's mkcert root, which the system does not
    trust. Without that root, skip verification: the request never leaves loopback.
    """
    root = repo_dir / "certificates" / "rootCA.pem"
    if root.exists():
        try:
            return ssl.create_default_context(cafile=str(root))
        except ssl.SSLError:
            pass
    return False
