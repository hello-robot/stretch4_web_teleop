"""The WebRTC half of an operator session: video, audio and lossy telemetry, and for
cloud operators the session link itself.

The robot offers; the operator answers. aiortc gathers every ICE candidate before
`setLocalDescription` returns, and the operator waits for its own gathering to finish
before answering, so no candidates are trickled: one offer and one answer. LAN operators
exchange them over their websocket, cloud operators through their Firebase room.

The offer names its streams by transceiver mid ({"0": "overhead", ...}) because track
and stream ids are not reliably preserved across browsers.
"""

import asyncio
import ipaddress
import logging
import uuid
from collections.abc import Callable

from aiortc import (
    MediaStreamTrack,
    RTCConfiguration,
    RTCDataChannel,
    RTCIceServer,
    RTCPeerConnection,
    RTCSessionDescription,
)

from stretch4_web_teleop_server.media import RobotMedia

logger = logging.getLogger(__name__)


def limit_ice_gathering(seconds: float) -> None:
    """Bound how long aiortc waits for STUN answers before it can make an offer.

    aioice waits up to 5 s for every interface's STUN query, and interfaces that can
    never get an answer (Tailscale, a second uplink) always take all 5 s. Since aiortc
    cannot trickle candidates, that wait delays every offer. A reachable STUN server
    answers in well under a second.
    """
    import aioice.ice

    original = aioice.ice.Connection.get_component_candidates
    if getattr(original, "_web_teleop_limited", False):
        return

    async def get_component_candidates(self, component, addresses, timeout=5):
        return await original(self, component, addresses, timeout=min(timeout, seconds))

    get_component_candidates._web_teleop_limited = True  # type: ignore[attr-defined]
    aioice.ice.Connection.get_component_candidates = get_component_candidates


_SHARED_ADDRESS_SPACE = ipaddress.ip_network("100.64.0.0/10")
"""Carrier-grade NAT, which is also where Tailscale gives out addresses."""


def is_nearby(address: str | None) -> bool:
    """Whether an operator at `address` can reach this robot's own addresses.

    True for loopback, private, link-local and Tailscale addresses. Such an operator
    needs no STUN candidates, so their offer is ready at once.
    """
    if not address:
        return True
    try:
        ip = ipaddress.ip_address(address.strip().split("%")[0])
    except ValueError:
        return False
    if ip.version == 6 and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return (
        ip.is_loopback
        or ip.is_private
        or ip.is_link_local
        or (ip.version == 4 and ip in _SHARED_ADDRESS_SPACE)
    )


TELEMETRY_CHANNEL = "telemetry"
MESSAGES_CHANNEL = "messages"
"""Cloud operators only: ordered and reliable, it carries what the LAN websocket does."""
MAX_TELEMETRY_BUFFER = 256 * 1024
"""Telemetry beyond this many unsent bytes is dropped rather than queued: it is
superseded by the next message anyway."""
MAX_BULK_TELEMETRY_BUFFER = 128 * 1024
"""Bulk telemetry, like the 3D view's clouds, is dropped sooner, so it never leaves
joint states without room."""


class MediaPeer:
    """One RTCPeerConnection carrying the robot's media to one operator."""

    def __init__(
        self,
        media: RobotMedia,
        ice_servers: list[str],
        on_state: Callable[[str], None] | None = None,
    ) -> None:
        self._media = media
        self._on_state = on_state
        config = RTCConfiguration(
            iceServers=[RTCIceServer(urls=url) for url in ice_servers]
        )
        self.pc = RTCPeerConnection(configuration=config)
        self.telemetry: RTCDataChannel | None = None
        self.streams: dict[str, str] = {}
        self._tracks: list[MediaStreamTrack] = []
        self._by_name: dict[str, MediaStreamTrack] = {}
        self.offer_id = uuid.uuid4().hex[:16]
        """Names this peer's offer, so an answer to an older one can be told apart."""
        self.on_messages_channel: Callable[[RTCDataChannel], None] | None = None
        """Set before create_offer() to also open a "messages" channel; called with it
        once it is open."""
        self._closed = False

        @self.pc.on("connectionstatechange")
        async def on_connectionstatechange() -> None:
            state = self.pc.connectionState
            logger.info("WebRTC connection %s", state)
            if self._on_state is not None:
                self._on_state(state)

    async def create_offer(self) -> dict:
        """Add the tracks and telemetry channel, and return the offer message."""
        transceivers = []
        for name, track in self._media.tracks().items():
            self._tracks.append(track)
            self._by_name[name] = track
            transceiver = self.pc.addTransceiver(track, direction="sendonly")
            # aiortc puts every track in one stream (one msid). A browser then plays
            # whichever video track comes first in each <video> it gives that stream,
            # so the gripper view could show the head camera. One stream per track.
            transceiver.sender._stream_id = str(uuid.uuid4())
            transceivers.append((name, transceiver))
        # Unordered, no retransmits: a lost joint state is replaced by the next one.
        self.telemetry = self.pc.createDataChannel(
            TELEMETRY_CHANNEL, ordered=False, maxRetransmits=0
        )
        if self.on_messages_channel is not None:
            messages = self.pc.createDataChannel(MESSAGES_CHANNEL, ordered=True)
            callback = self.on_messages_channel

            @messages.on("open")
            def on_open() -> None:
                if not self._closed:
                    callback(messages)

        offer = await self.pc.createOffer()
        await self.pc.setLocalDescription(offer)
        self.streams = {t.mid: name for name, t in transceivers if t.mid is not None}
        return {
            "kind": "offer",
            "sdp": self.pc.localDescription.sdp,
            "streams": self.streams,
            "offerId": self.offer_id,
        }

    async def accept_answer(self, sdp: str) -> None:
        """Apply the operator's answer."""
        if self._closed:
            return
        await self.pc.setRemoteDescription(
            RTCSessionDescription(sdp=sdp, type="answer")
        )

    def set_video_paused(self, paused: "set[str] | frozenset[str]") -> None:
        """Pause the named video tracks ("overhead", "gripper") and resume the others."""
        for name, track in self._by_name.items():
            set_paused = getattr(track, "set_paused", None)
            if set_paused is not None:
                set_paused(name in paused)

    def send_telemetry(self, text: str, bulk: bool = False) -> bool:
        """Send on the lossy channel.

        Args:
            text: The message.
            bulk: Large and frequent, like a cloud part: dropped at a lower
                MAX_BULK_TELEMETRY_BUFFER.

        Returns:
            False when the channel is not open yet, so the caller can fall back to the
            websocket. True when the message was sent or deliberately dropped.
        """
        channel = self.telemetry
        if channel is None or channel.readyState != "open":
            return False
        limit = MAX_BULK_TELEMETRY_BUFFER if bulk else MAX_TELEMETRY_BUFFER
        if channel.bufferedAmount > limit:
            return True
        try:
            channel.send(text)
        except Exception as err:
            logger.debug("Telemetry send failed: %s", err)
            return False
        return True

    @property
    def connection_state(self) -> str:
        return self.pc.connectionState

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        # Closing the connection stops its senders but not their tracks. A camera feed
        # keeps converting frames for a track that is still live.
        for track in self._tracks:
            track.stop()
        self._tracks = []
        self._by_name = {}
        try:
            await asyncio.wait_for(self.pc.close(), 5.0)
        except Exception as err:
            logger.debug("Closing the peer connection: %s", err)
