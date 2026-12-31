"""Firebase signaling for cloud operators, over the Realtime Database REST API.

The room scheme is the one the robot browser used:

- rooms/<robotUid>/robot     the robot's slot: {active, uid}, plus the robot's current
                             offer for the seat holder in `sessionDescription`:
                             {type: "offer", sdp, sessionId, offerId, streams}.
- rooms/<robotUid>/operator  the operator seat. Cloud operators claim it by transaction
                             and heartbeat claimedAt, and write their answer into it
                             (`sessionDescription`: {type: "answer", sdp, offerId}). They
                             ask for a new peer connection by writing a fresh nonce to
                             `cameraInfo["hr-renegotiate"]`. The robot claims the seat
                             with transport "local" for LAN operators, so only one
                             operator holds the robot across both doors.
- robots/<fleetId>/status    online / occupied / offline, for the dashboard.

Holding the seat is what admits a cloud operator. The robot offers as soon as they take
it, with every ICE candidate in the SDP, and the operator answers with all of theirs, so
no candidates are trickled. Commands and telemetry then travel over the WebRTC "messages"
data channel, which NAT traversal (STUN) gets through without the operator ever opening
a connection to the robot.

The REST API has no onDisconnect, so a robot that dies without stopping leaves its slot
active until the next launch reclaims it. Cloud operators still arm their own
onDisconnect with the JS SDK.
"""

import asyncio
import json
import logging
import os
import time
from collections.abc import Awaitable, Callable
from copy import deepcopy
from typing import Any

import aiohttp

logger = logging.getLogger(__name__)

REQUEST_TIMEOUT_S = (
    float(os.environ.get("WEB_TELEOP_LEASE_TIMEOUT_MS") or 8000) / 1000.0
)
"""Deadline on each Realtime Database request; the launch scripts call it the lease timeout."""
TOKEN_REFRESH_MARGIN_S = 300.0
STREAM_RETRY_S = 5.0
TRANSACTION_RETRIES = 25


class FirebaseError(Exception):
    """A Firebase request failed."""


class FirebaseAuth:
    """Email/password sign-in with automatic ID token refresh."""

    def __init__(self, session: aiohttp.ClientSession, api_key: str) -> None:
        self._session = session
        self._api_key = api_key
        self.uid: str | None = None
        self.email: str | None = None
        self._id_token: str | None = None
        self._refresh_token: str | None = None
        self._expires_at = 0.0
        self._lock = asyncio.Lock()
        self.on_refresh: Callable[[], None] | None = None

    async def sign_in(self, email: str, password: str) -> str:
        """Sign in and return the account's uid."""
        data = await self._post(
            f"https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key={self._api_key}",
            json={"email": email, "password": password, "returnSecureToken": True},
        )
        self.uid = data["localId"]
        self.email = data.get("email", email)
        self._store(data["idToken"], data["refreshToken"], data["expiresIn"])
        return self.uid

    async def id_token(self) -> str:
        """A current ID token, refreshing it when it is about to expire."""
        async with self._lock:
            if self._id_token is None or self._refresh_token is None:
                raise FirebaseError("Not signed in")
            if time.monotonic() >= self._expires_at - TOKEN_REFRESH_MARGIN_S:
                data = await self._post(
                    f"https://securetoken.googleapis.com/v1/token?key={self._api_key}",
                    data={
                        "grant_type": "refresh_token",
                        "refresh_token": self._refresh_token,
                    },
                )
                self._store(data["id_token"], data["refresh_token"], data["expires_in"])
                if self.on_refresh is not None:
                    self.on_refresh()
            return self._id_token

    def seconds_until_refresh(self) -> float:
        return max(0.0, self._expires_at - TOKEN_REFRESH_MARGIN_S - time.monotonic())

    def _store(self, id_token: str, refresh_token: str, expires_in: str) -> None:
        self._id_token = id_token
        self._refresh_token = refresh_token
        self._expires_at = time.monotonic() + float(expires_in)

    async def _post(self, url: str, **kwargs) -> dict:
        async with self._session.post(
            url, timeout=aiohttp.ClientTimeout(total=REQUEST_TIMEOUT_S), **kwargs
        ) as response:
            body = await response.json(content_type=None)
            if response.status != 200:
                message = (body or {}).get("error", {}).get("message", response.status)
                raise FirebaseError(f"Firebase Auth: {message}")
            return body


class RealtimeDatabase:
    """The few Realtime Database REST calls the robot needs."""

    def __init__(
        self, session: aiohttp.ClientSession, database_url: str, auth: FirebaseAuth
    ) -> None:
        self._session = session
        self._base = database_url.rstrip("/")
        self._auth = auth

    def _url(self, path: str) -> str:
        return f"{self._base}/{path.strip('/')}.json"

    async def _request(
        self, method: str, path: str, body: Any = None, headers: dict | None = None
    ) -> tuple[int, Any, str | None]:
        params = {"auth": await self._auth.id_token()}
        kwargs: dict[str, Any] = {
            "params": params,
            "headers": headers or {},
            "timeout": aiohttp.ClientTimeout(total=REQUEST_TIMEOUT_S),
        }
        if body is not None or method in ("PUT", "PATCH"):
            kwargs["data"] = json.dumps(body)
        async with self._session.request(method, self._url(path), **kwargs) as response:
            text = await response.text()
            value = json.loads(text) if text else None
            return response.status, value, response.headers.get("ETag")

    async def get(self, path: str) -> Any:
        status, value, _ = await self._request("GET", path)
        if status != 200:
            raise FirebaseError(f"GET {path}: {status} {value}")
        return value

    async def put(self, path: str, value: Any) -> None:
        status, body, _ = await self._request("PUT", path, value)
        if status != 200:
            raise FirebaseError(f"PUT {path}: {status} {body}")

    async def patch(self, path: str, value: dict) -> None:
        status, body, _ = await self._request("PATCH", path, value)
        if status != 200:
            raise FirebaseError(f"PATCH {path}: {status} {body}")

    async def transaction(
        self, path: str, update: Callable[[Any], tuple[bool, Any]]
    ) -> tuple[bool, Any]:
        """Compare-and-set with ETags, retried while others write in between.

        Args:
            path: Database path.
            update: Called with the current value; returns (commit, new_value). A False
                commit aborts the transaction, as returning undefined does in the JS SDK.

        Returns:
            (committed, value): the value written, or the current one when aborted.
        """
        status, value, etag = await self._request(
            "GET", path, headers={"X-Firebase-ETag": "true"}
        )
        if status != 200:
            raise FirebaseError(f"GET {path}: {status} {value}")
        for _ in range(TRANSACTION_RETRIES):
            commit, new_value = update(deepcopy(value))
            if not commit:
                return False, value
            status, body, new_etag = await self._request(
                "PUT", path, new_value, headers={"if-match": etag or ""}
            )
            if status == 200:
                return True, new_value
            if status == 412:
                value, etag = body, new_etag
                continue
            raise FirebaseError(f"PUT {path}: {status} {body}")
        raise FirebaseError(f"Transaction on {path} kept conflicting")

    async def stream(
        self, path: str, on_value: Callable[[Any], None], stop: asyncio.Event
    ) -> None:
        """Mirror the value at `path`, calling `on_value` with it after every change.

        Reconnects on errors and when the ID token is revoked or refreshed, until `stop`
        is set.
        """
        mirror: Any = None
        while not stop.is_set():
            try:
                token = await self._auth.id_token()
                async with self._session.get(
                    self._url(path),
                    params={"auth": token},
                    headers={"Accept": "text/event-stream"},
                    timeout=aiohttp.ClientTimeout(total=None, sock_read=90),
                ) as response:
                    if response.status != 200:
                        raise FirebaseError(f"stream {path}: {response.status}")
                    event, data = None, None
                    refresh_after = self._auth.seconds_until_refresh()
                    opened = time.monotonic()
                    async for raw in response.content:
                        if stop.is_set():
                            return
                        line = raw.decode("utf-8").rstrip("\r\n")
                        if line.startswith("event:"):
                            event = line[6:].strip()
                        elif line.startswith("data:"):
                            data = line[5:].strip()
                        elif line == "" and event is not None:
                            if event in ("put", "patch"):
                                payload = json.loads(data) if data else {}
                                mirror = _apply_event(
                                    mirror,
                                    event,
                                    payload.get("path", "/"),
                                    payload.get("data"),
                                )
                                on_value(deepcopy(mirror))
                            elif event in ("cancel", "auth_revoked"):
                                logger.info("Firebase stream %s: %s", path, event)
                                break
                            event, data = None, None
                        if time.monotonic() - opened > refresh_after:
                            break  # Reconnect with a fresh token before this one expires.
            except asyncio.CancelledError:
                raise
            except Exception as err:
                if stop.is_set():
                    return
                logger.warning("Firebase stream %s dropped: %s", path, err)
                try:
                    await asyncio.wait_for(stop.wait(), STREAM_RETRY_S)
                except asyncio.TimeoutError:
                    pass


def _apply_event(mirror: Any, event: str, path: str, data: Any) -> Any:
    """Apply a streaming put or patch to a local copy of the value."""
    keys = [k for k in path.split("/") if k]
    if not keys:
        if event == "put":
            return data
        merged = dict(mirror) if isinstance(mirror, dict) else {}
        for key, value in (data or {}).items():
            if value is None:
                merged.pop(key, None)
            else:
                merged[key] = value
        return merged or None
    root = dict(mirror) if isinstance(mirror, dict) else {}
    node = root
    for key in keys[:-1]:
        child = node.get(key)
        node[key] = dict(child) if isinstance(child, dict) else {}
        node = node[key]
    last = keys[-1]
    if event == "put":
        if data is None:
            node.pop(last, None)
        else:
            node[last] = data
    else:
        child = dict(node.get(last) or {})
        for key, value in (data or {}).items():
            if value is None:
                child.pop(key, None)
            else:
                child[key] = value
        node[last] = child
    return root or None


# ------------------------------------------------------------------ seat logic


def local_seat(session_id: str, active: bool, now_ms: int) -> dict:
    """The operator seat as the robot writes it for a LAN operator."""
    return {
        "active": active,
        "transport": "local",
        "sessionId": session_id,
        "uid": f"local:{session_id}",
        "alias": "Local",
        "claimedAt": now_ms,
    }


def claim_local_seat(current: Any, session_id: str, now_ms: int) -> tuple[bool, Any]:
    """Take the seat for a LAN operator unless another session is active in it."""
    if (
        isinstance(current, dict)
        and current.get("active") is True
        and current.get("sessionId") != session_id
    ):
        return False, current
    return True, local_seat(session_id, True, now_ms)


def release_local_seat(current: Any, session_id: str, now_ms: int) -> tuple[bool, Any]:
    """Free the seat if this LAN session holds it. An empty seat needs no release, and the
    rules would refuse one: the robot may only release a seat its LAN session holds."""
    if (
        not isinstance(current, dict)
        or current.get("transport") != "local"
        or current.get("sessionId") != session_id
    ):
        return False, current
    return True, local_seat(session_id, False, now_ms)


def cloud_session_of(seat: Any) -> str | None:
    """The session id of the cloud operator holding `seat`, or None."""
    if (
        isinstance(seat, dict)
        and seat.get("active") is True
        and seat.get("transport", "firebase") == "firebase"
        and isinstance(seat.get("sessionId"), str)
    ):
        return seat["sessionId"]
    return None


def answer_of(seat: Any) -> tuple[str, str] | None:
    """(offerId, sdp) of the answer in a seat, or None."""
    description = seat.get("sessionDescription") if isinstance(seat, dict) else None
    if (
        isinstance(description, dict)
        and description.get("type") == "answer"
        and isinstance(description.get("offerId"), str)
        and isinstance(description.get("sdp"), str)
    ):
        return description["offerId"], description["sdp"]
    return None


def renegotiate_nonce_of(seat: Any) -> str | None:
    """The seat holder's latest request for a new peer connection, or None."""
    info = seat.get("cameraInfo") if isinstance(seat, dict) else None
    nonce = info.get(RENEGOTIATE_KEY) if isinstance(info, dict) else None
    return nonce if isinstance(nonce, str) else None


RENEGOTIATE_KEY = "hr-renegotiate"


class SeatWatcher:
    """Turns successive values of the operator seat into the events the server acts on.

    Returns, for each new seat value, the calls to make: ("seat", session_id or None),
    ("answer", session_id, offer_id, sdp) and ("renegotiate", session_id).
    """

    def __init__(self) -> None:
        self.session: str | None = None
        self._answer: str | None = None
        self._nonce: str | None = None

    def update(self, seat: Any) -> list[tuple]:
        events: list[tuple] = []
        session_id = cloud_session_of(seat)
        if session_id != self.session:
            self.session = session_id
            # What the seat already says belongs to an older peer connection: the
            # server offers a new seat holder a fresh one anyway.
            answer = answer_of(seat)
            self._answer = answer[0] if answer else None
            self._nonce = renegotiate_nonce_of(seat)
            events.append(("seat", session_id))
        if session_id is None:
            return events
        answer = answer_of(seat)
        if answer is not None and answer[0] != self._answer:
            self._answer = answer[0]
            events.append(("answer", session_id, answer[0], answer[1]))
        nonce = renegotiate_nonce_of(seat)
        if nonce is not None and nonce != self._nonce:
            self._nonce = nonce
            events.append(("renegotiate", session_id))
        return events


class FirebaseRendezvous:
    """The robot's side of the Firebase room.

    Calls, one at a time and in order:
    - `on_cloud_seat(session_id or None)` when the cloud operator holding the seat changes;
    - `on_answer(session_id, offer_id, sdp)` when they answer an offer;
    - `on_renegotiate(session_id)` when they ask for a new peer connection.
    """

    def __init__(
        self,
        config: dict[str, str],
        username: str,
        password: str,
        fleet_id: str,
        on_cloud_seat: Callable[[str | None], Awaitable[None]],
        on_answer: Callable[[str, str, str], Awaitable[None]],
        on_renegotiate: Callable[[str], Awaitable[None]],
    ) -> None:
        self._config = config
        self._username = username
        self._password = password
        self.fleet_id = fleet_id
        self._handlers: dict[str, Callable[..., Awaitable[None]]] = {
            "seat": on_cloud_seat,
            "answer": on_answer,
            "renegotiate": on_renegotiate,
        }
        self._session: aiohttp.ClientSession | None = None
        self.auth: FirebaseAuth | None = None
        self.db: RealtimeDatabase | None = None
        self.room_uid: str | None = None
        self._stop = asyncio.Event()
        self._tasks: list[asyncio.Task] = []
        self._seat = SeatWatcher()
        self._events: asyncio.Queue = asyncio.Queue()
        self.ready = False

    def _check_config(self) -> None:
        missing = [k for k, v in self._config.items() if not v]
        if missing or not self._username or not self._password:
            raise FirebaseError(
                "Firebase hosting needs PUBLIC_FIREBASE_* and ROBOT_USERNAME/ROBOT_PASSWORD "
                f"in .env (missing: {', '.join(missing) or 'robot credentials'})"
            )

    async def start(self) -> None:
        """Sign in, verify this robot's assignment, take the robot slot and watch the seat."""
        self._check_config()
        self._session = aiohttp.ClientSession()
        self.auth = FirebaseAuth(self._session, self._config["PUBLIC_FIREBASE_API_KEY"])
        self.db = RealtimeDatabase(
            self._session, self._config["PUBLIC_FIREBASE_DATABASE_URL"], self.auth
        )
        uid = await self.auth.sign_in(self._username, self._password)
        assignment = await self.db.get(f"assignments/{uid}") or {}
        if assignment.get("role") != "robot" or assignment.get("name") != self.fleet_id:
            raise FirebaseError(
                f"Robot account is not provisioned for {self.fleet_id} "
                f"(assignment: role={assignment.get('role')!r}, name={assignment.get('name')!r})"
            )
        self.room_uid = uid

        # A LAN seat left behind by a previous run can never be released by its session.
        seat = await self.db.get(f"rooms/{uid}/operator")
        if (
            isinstance(seat, dict)
            and seat.get("transport") == "local"
            and seat.get("sessionId")
        ):
            stale = seat["sessionId"]
            await self.db.transaction(
                f"rooms/{uid}/operator",
                lambda current: release_local_seat(current, stale, _now_ms()),
            )

        # Always reclaim the slot; this also drops any offer a previous run left there.
        await self.db.put(f"rooms/{uid}/robot", {"active": True, "uid": uid})
        await self.set_status("online")
        self.ready = True
        self._tasks = [
            asyncio.create_task(self._dispatch_events()),
            asyncio.create_task(
                self.db.stream(f"rooms/{uid}/operator", self._on_seat, self._stop)
            ),
        ]
        logger.info("Firebase rendezvous ready in rooms/%s for %s", uid, self.fleet_id)

    async def stop(self) -> None:
        """Leave the room and mark the robot offline."""
        self._stop.set()
        for task in self._tasks:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
        if self.ready and self.db is not None and self.room_uid is not None:
            try:
                await self.db.put(f"rooms/{self.room_uid}/robot", {"active": False})
                await self.set_status("offline")
            except Exception as err:
                logger.warning("Could not leave the Firebase room: %s", err)
        self.ready = False
        if self._session is not None:
            await self._session.close()

    async def set_status(self, status: str) -> None:
        """Set robots/<fleetId>/status for the dashboard. Best effort."""
        if self.db is None:
            return
        try:
            await self.db.patch(f"robots/{self.fleet_id}", {"status": status})
        except Exception as err:
            logger.warning("Could not set robot status to %s: %s", status, err)

    # ----------------------------------------------------------- cloud operator

    def _on_seat(self, seat: Any) -> None:
        for event in self._seat.update(seat):
            if event[0] == "seat":
                logger.info("Cloud operator seat: %s", event[1] or "free")
            self._events.put_nowait(event)

    async def _dispatch_events(self) -> None:
        while True:
            event = await self._events.get()
            try:
                await self._handlers[event[0]](*event[1:])
            except Exception:
                logger.exception("Handling the seat event %s failed", event[0])

    async def publish_offer(
        self, session_id: str, offer_id: str, sdp: str, streams: dict[str, str]
    ) -> None:
        """Offer the seat holder a peer connection."""
        try:
            await self.db.patch(
                f"rooms/{self.room_uid}/robot",
                {
                    "sessionDescription": {
                        "type": "offer",
                        "sdp": sdp,
                        "sessionId": session_id,
                        "offerId": offer_id,
                        # A list: a map keyed "0", "1", ... would come back as an array.
                        "streams": [
                            {"mid": mid, "name": name} for mid, name in streams.items()
                        ],
                    }
                },
            )
        except Exception as err:
            logger.error("Could not publish the WebRTC offer: %s", err)

    async def clear_offer(self) -> None:
        """Withdraw the offer once its session is over. Best effort."""
        if self.db is None or self.room_uid is None:
            return
        try:
            await self.db.patch(
                f"rooms/{self.room_uid}/robot", {"sessionDescription": None}
            )
        except Exception as err:
            logger.warning("Could not withdraw the WebRTC offer: %s", err)

    # ------------------------------------------------------------ LAN operator

    async def claim_local(self, session_id: str) -> str:
        """Take the seat for a LAN operator.

        Returns:
            "claimed", "held" when a cloud operator holds it, or "unavailable" when
            Firebase could not be reached. A seat that cannot be read is granted: the
            only thing that could hold it is a cloud operator, who needs the same
            Firebase this claim failed to reach.
        """
        if not self.ready:
            return "unavailable"
        try:
            committed, _ = await self.db.transaction(
                f"rooms/{self.room_uid}/operator",
                lambda current: claim_local_seat(current, session_id, _now_ms()),
            )
        except Exception as err:
            logger.error("Local teleop lease unreachable: %s", err)
            return "unavailable"
        return "claimed" if committed else "held"

    async def release_local(self, session_id: str) -> None:
        """Free the seat a LAN operator held. Best effort."""
        if not self.ready:
            return
        try:
            await self.db.transaction(
                f"rooms/{self.room_uid}/operator",
                lambda current: release_local_seat(current, session_id, _now_ms()),
            )
        except Exception as err:
            logger.error("Local teleop lease release failed: %s", err)


def _now_ms() -> int:
    return int(time.time() * 1000)
