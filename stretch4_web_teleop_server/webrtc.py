"""The WebRTC half of an operator session: video, audio and lossy telemetry.

The robot offers; the operator answers. aiortc gathers every ICE candidate before
`setLocalDescription` returns, and the operator waits for its own gathering to finish
before answering, so no candidates are trickled: one offer and one answer, both over
the session's websocket.

The offer names its streams by transceiver mid ({"0": "overhead", ...}) because track
and stream ids are not reliably preserved across browsers.
"""

import asyncio
import logging
from collections.abc import Callable

from aiortc import (
    RTCConfiguration,
    RTCDataChannel,
    RTCIceServer,
    RTCPeerConnection,
    RTCSessionDescription,
)

from stretch4_web_teleop_server.media import RobotMedia

logger = logging.getLogger(__name__)

TELEMETRY_CHANNEL = "telemetry"
MAX_TELEMETRY_BUFFER = 256 * 1024
"""Telemetry beyond this many unsent bytes is dropped rather than queued: it is
superseded by the next message anyway."""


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
            transceivers.append(
                (name, self.pc.addTransceiver(track, direction="sendonly"))
            )
        # Unordered, no retransmits: a lost joint state is replaced by the next one.
        self.telemetry = self.pc.createDataChannel(
            TELEMETRY_CHANNEL, ordered=False, maxRetransmits=0
        )
        offer = await self.pc.createOffer()
        await self.pc.setLocalDescription(offer)
        self.streams = {t.mid: name for name, t in transceivers if t.mid is not None}
        return {
            "kind": "offer",
            "sdp": self.pc.localDescription.sdp,
            "streams": self.streams,
        }

    async def accept_answer(self, sdp: str) -> None:
        """Apply the operator's answer."""
        if self._closed:
            return
        await self.pc.setRemoteDescription(
            RTCSessionDescription(sdp=sdp, type="answer")
        )

    def send_telemetry(self, text: str) -> bool:
        """Send on the lossy channel.

        Returns:
            False when the channel is not open yet, so the caller can fall back to the
            websocket. True when the message was sent or deliberately dropped.
        """
        channel = self.telemetry
        if channel is None or channel.readyState != "open":
            return False
        if channel.bufferedAmount > MAX_TELEMETRY_BUFFER:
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
        try:
            await asyncio.wait_for(self.pc.close(), 5.0)
        except Exception as err:
            logger.debug("Closing the peer connection: %s", err)
