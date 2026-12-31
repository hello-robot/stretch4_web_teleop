"""The websocket every operator talks to, and the one operator session it allows.

Protocol (JSON text frames). Messages with a "kind" are session control; messages with
a "type" are the application messages in src/shared/commands.tsx (operator to robot)
and src/shared/util.tsx (robot to operator), unchanged from the WebRTC data channel era.
Either side may send a JSON array of application messages.

    operator -> robot  {"kind": "hello", "protocol": 1, "sessionId": "...",
                        "transport": "local" | "firebase", "token"?: "..."}
    robot -> operator  {"kind": "welcome", "sessionId", "robot", "voice": {...}}
                     | {"kind": "rejected", "reason": "occupied" | "token" | "protocol"
                                                     | "unavailable", "detail"}
    robot -> operator  {"kind": "offer", "sdp", "streams": {mid: name}}
    operator -> robot  {"kind": "answer", "sdp"}
    operator -> robot  {"kind": "renegotiate"}           new peer connection, new offer
    robot -> operator  {"kind": "ping", "t"}   operator -> robot {"kind": "pong", "t"}
    either             {"kind": "bye", "reason"?}

Telemetry that the next message supersedes (joint states, odometry, map pose) goes over
the WebRTC "telemetry" data channel once it is open: unordered, never retransmitted.
Everything else goes over the websocket, in order.

LAN operators reach this server through server.js, which forwards wss://<host>/teleop
here. Cloud operators get the same URL, a session id and a token from the
Firebase room (see firebase.py).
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
"""An operator silent this long is gone: the robot stops and the seat is freed."""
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
    """One operator connection."""

    def __init__(
        self, session_id: str, transport: str, ws: web.WebSocketResponse
    ) -> None:
        self.id = session_id
        self.transport = transport
        self.ws = ws
        self.peer: MediaPeer | None = None
        self.last_seen = time.monotonic()
        self.reliable: deque[Any] = deque()
        self.lossy: dict[str, Any] = {}
        self.wake = asyncio.Event()
        self.tasks: list[asyncio.Task] = []
        self.ended = False
        self.end_reason = ""
        self.voice_registered = False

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
            "Operators: ws://%s:%d/teleop (wss://<robot>/teleop through server.js)",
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
        if session is None or session.ended:
            return
        if lossy and isinstance(message, dict):
            if session.peer is not None and session.peer.send_telemetry(dumps(message)):
                return
            session.lossy[message.get("type", "")] = message
        else:
            session.reliable.append(message)
        session.wake.set()

    async def _sender(self, session: Session) -> None:
        """Drain a session's queues onto its websocket, reliable messages first."""
        while not session.ended:
            await session.wake.wait()
            session.wake.clear()
            try:
                while session.reliable:
                    await session.ws.send_str(dumps(session.reliable.popleft()))
                if session.lossy:
                    pending, session.lossy = session.lossy, {}
                    for message in pending.values():
                        await session.ws.send_str(dumps(message))
            except (ConnectionResetError, RuntimeError) as err:
                logger.info("%s: send failed: %s", session, err)
                return

    async def _send_control(self, session: Session, message: dict) -> None:
        try:
            await session.ws.send_str(dumps(message))
        except (ConnectionResetError, RuntimeError):
            pass

    # ------------------------------------------------------------------ inbound

    async def _handle_health(self, request: web.Request) -> web.Response:
        session = self.session
        return web.json_response(
            {
                "ok": True,
                "robot": self.config.fleet_id,
                "rosReady": self.robot is not None,
                "session": None
                if session is None
                else {"transport": session.transport},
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

        session = await self._admit_session(ws, hello, peer)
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

    async def _admit_session(
        self, ws: web.WebSocketResponse, hello: dict, peer: str | None
    ) -> Session | None:
        """Decide whether this operator may drive, and start their session if so."""

        async def reject(reason: str, detail: str) -> None:
            logger.info(
                "Rejected %s operator from %s: %s (%s)", transport, peer, reason, detail
            )
            await ws.send_str(
                dumps({"kind": "rejected", "reason": reason, "detail": detail})
            )

        session_id = hello.get("sessionId")
        transport = hello.get("transport", "local")
        if hello.get("protocol") != PROTOCOL_VERSION:
            await reject(
                "protocol",
                f"This robot speaks protocol {PROTOCOL_VERSION}; reload the page to get "
                "the matching interface.",
            )
            return None
        if (
            not isinstance(session_id, str)
            or not session_id
            or transport not in ("local", "firebase")
        ):
            await reject("protocol", "hello needs a sessionId and a transport")
            return None

        async with self._admit:
            current = self.session
            same_session = current is not None and current.id == session_id

            if transport == "firebase":
                if self.rendezvous is None or not self.rendezvous.ready:
                    await reject(
                        "unavailable", "This robot is not serving cloud operators."
                    )
                    return None
                if not self.rendezvous.verify_cloud(session_id, hello.get("token")):
                    await reject(
                        "token", "This session does not hold the operator seat."
                    )
                    return None
            if current is not None and not same_session:
                await reject("occupied", "Another operator is driving this robot.")
                return None
            if same_session:
                # The same tab reconnecting, e.g. after its network changed: it keeps
                # the seat, and the half-open old socket is dropped.
                await self._end(
                    current, "replaced by a reconnect", notify=True, keep_seat=True
                )
            elif transport == "local" and self.rendezvous is not None:
                outcome = await self.rendezvous.claim_local(session_id)
                if outcome == "held":
                    await reject("occupied", "A cloud operator is driving this robot.")
                    return None
                if outcome == "unavailable":
                    logger.warning("Firebase lease unreachable, granting the LAN seat")

            session = Session(session_id, transport, ws)
            self.session = session

        logger.info("Operator connected: %s from %s", session, peer)
        voice = await self._voice_session(session, active=True)
        await self._send_control(
            session,
            {
                "kind": "welcome",
                "protocol": PROTOCOL_VERSION,
                "sessionId": session_id,
                "robot": self.config.fleet_id,
                "voice": voice,
            },
        )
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
        return session

    async def _on_message(self, session: Session, data: Any) -> None:
        if isinstance(data, list):
            for item in data:
                await self._on_message(session, item)
            return
        if not isinstance(data, dict):
            return
        kind = data.get("kind")
        if kind is not None:
            if kind == "answer" and session.peer is not None:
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
        old, session.peer = session.peer, None
        if old is not None:
            await old.close()
        if session.ended:
            return
        peer = MediaPeer(self.media, self.config.ice_servers)
        session.peer = peer
        try:
            offer = await peer.create_offer()
        except Exception:
            logger.exception("%s: could not create a WebRTC offer", session)
            return
        if session.peer is peer and not session.ended:
            await self._send_control(session, offer)

    async def _keepalive(self, session: Session) -> None:
        """Ping every second; end a session whose operator stopped answering."""
        while not session.ended:
            await asyncio.sleep(PING_INTERVAL_S)
            if time.monotonic() - session.last_seen > OPERATOR_TIMEOUT_S:
                logger.warning(
                    "%s: operator silent for %.0fs", session, OPERATOR_TIMEOUT_S
                )
                await self._end(session, "operator timed out", notify=True)
                return
            await self._send_control(
                session, {"kind": "ping", "t": int(time.time() * 1000)}
            )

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
        if self.robot is not None:
            try:
                self.robot.on_session_end()
            except Exception:
                logger.exception("Stopping the robot after %s failed", session)
        if notify:
            await self._send_control(session, {"kind": "bye", "reason": reason})
        for task in session.tasks:
            if task is not asyncio.current_task():
                task.cancel()
        if session.peer is not None:
            await session.peer.close()
            session.peer = None
        if not session.ws.closed and notify:
            await session.ws.close()
        if self.session is None:
            self.media.release()

        if not keep_seat:
            await self._voice_session(session, active=False)
            if self.rendezvous is not None:
                if session.transport == "local":
                    await self.rendezvous.release_local(session.id)
                if self.session is None:
                    await self.rendezvous.set_status("online")

    async def on_cloud_seat(self, session_id: str | None) -> None:
        """The Firebase seat changed hands: end a cloud session that lost it."""
        session = self.session
        if (
            session is not None
            and session.transport == "firebase"
            and session.id != session_id
        ):
            await self._end(session, "operator seat released", notify=True)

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
        if not svc or session.transport != "local" or self._http is None:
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
