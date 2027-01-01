"""Camera and microphone streams for WebRTC.

The cameras come from stretch4_body's `SensorClient`. The Stretch Body Server owns the
devices, so the ROS camera nodes, the perception nodes and this process read the same
cameras at once.

- Overhead: one head camera (right by default; the operator picks left, right or center),
  cropped and rotated by config/configure_video_streams_params.yaml, as the ROS
  configure_video_streams node used to.
- Gripper: the right gripper camera with its stereo depth, through `GripperOverlay`.
- Audio: the robot's microphone, through ALSA.

Each image stream runs on a thread of its own, because SensorClient is blocking. That
thread also converts each frame to the yuv420p `VideoFrame` aiortc's encoders take, and
hands it to a `VideoFeed`, which passes it to one `LatestFrameTrack` per peer connection.
No pixel is copied or converted on the event loop, and nothing is processed while no
operator watches.
"""

import asyncio
import fractions
import logging
import os
import statistics
import threading
import time
from collections import deque
from collections.abc import Callable
from typing import Any

import cv2
import numpy as np
import yaml
from aiortc import MediaStreamTrack
from aiortc.contrib.media import MediaPlayer, MediaRelay
from aiortc.mediastreams import MediaStreamError
from av import VideoFrame

from stretch4_web_teleop_server.gripper_overlay import GripperOverlay

logger = logging.getLogger(__name__)

VIDEO_CLOCK_RATE = 90000
VIDEO_TIME_BASE = fractions.Fraction(1, VIDEO_CLOCK_RATE)
BACKGROUND_COLOR = (200, 200, 200)
PERSPECTIVES = ("left", "right", "center")
DEFAULT_PERSPECTIVE = "right"
CAMERA_RETRY_S = 2.0
CAMERA_FAILURES_BEFORE_ERROR = 3
"""Consecutive failures of a camera stream after which they are logged as errors."""
IDLE_STOP_S = 30.0
"""How long the cameras stay open after the last operator leaves, so a page reload
does not wait for them to reopen."""
IDLE_CHECK_S = 0.5
"""While no one watches a camera, how often its thread checks whether to stop or switch
streams."""


# --------------------------------------------------------------------- transforms


def crop_image(image: np.ndarray, params: dict[str, int]) -> np.ndarray:
    """Crop to [y_min:y_max, x_min:x_max], padding with the background color.

    A crop may reach past the image; what falls outside it is filled, so the output
    always has the size the crop asks for.

    Args:
        image: H x W x C image.
        params: x_min, x_max, y_min, y_max in pixels of `image`.

    Returns:
        The (y_max - y_min) x (x_max - x_min) crop.
    """
    for key in ("x_min", "x_max", "y_min", "y_max"):
        if params.get(key) is None:
            raise ValueError(f"Crop {key} is not defined!")
    x_min, x_max = int(params["x_min"]), int(params["x_max"])
    y_min, y_max = int(params["y_min"]), int(params["y_max"])
    if 0 <= y_min < y_max <= image.shape[0] and 0 <= x_min < x_max <= image.shape[1]:
        return image[y_min:y_max, x_min:x_max]  # Inside the image: a view, no copy.
    width, height = x_max - x_min, y_max - y_min
    channels = image.shape[2] if image.ndim == 3 else 1
    background = BACKGROUND_COLOR if channels == 3 else (*BACKGROUND_COLOR, 255)
    cropped = np.empty((height, width, channels), dtype=np.uint8)
    cropped[:] = background[:channels]
    src_y0, src_y1 = max(y_min, 0), min(y_max, image.shape[0])
    src_x0, src_x1 = max(x_min, 0), min(x_max, image.shape[1])
    if src_y1 > src_y0 and src_x1 > src_x0:
        dst_y0, dst_x0 = src_y0 - y_min, src_x0 - x_min
        cropped[
            dst_y0 : dst_y0 + (src_y1 - src_y0), dst_x0 : dst_x0 + (src_x1 - src_x0)
        ] = image[src_y0:src_y1, src_x0:src_x1].reshape(
            src_y1 - src_y0, src_x1 - src_x0, channels
        )
    return cropped


def mask_image(image: np.ndarray, params: dict[str, Any]) -> np.ndarray:
    """Fill everything outside a circle with the background color.

    Args:
        image: H x W x C image.
        params: width and height of the mask, and optionally center {x, y} and radius.

    Returns:
        The masked image.
    """
    if params.get("width") is None or params.get("height") is None:
        raise ValueError("Mask width and height must be defined!")
    w, h = int(params["width"]), int(params["height"])
    center = (
        (params["center"]["x"], params["center"]["y"])
        if params.get("center")
        else (w // 2, h // 2)
    )
    radius = params.get("radius")
    if radius is None:
        radius = min(center[0], center[1], w - center[0], h - center[1])
    yy, xx = np.ogrid[:h, :w]
    mask = (xx - center[0]) ** 2 + (yy - center[1]) ** 2 <= radius**2
    out = image.copy()
    background = BACKGROUND_COLOR if image.shape[-1] == 3 else (*BACKGROUND_COLOR, 255)
    out[~mask] = background
    return out


ROTATIONS = {
    "ROTATE_90_CLOCKWISE": cv2.ROTATE_90_CLOCKWISE,
    "ROTATE_180": cv2.ROTATE_180,
    "ROTATE_90_COUNTERCLOCKWISE": cv2.ROTATE_90_COUNTERCLOCKWISE,
}


def configure_image(image: np.ndarray, params: dict[str, Any] | None) -> np.ndarray:
    """Apply a stream's crop, mask and rotation, in that order.

    Args:
        image: BGR image.
        params: {"crop": ..., "mask": ..., "rotate": ...}; any of them may be null.

    Returns:
        The configured image.
    """
    if not params:
        return image
    if params.get("crop"):
        image = crop_image(image, params["crop"])
    if params.get("mask"):
        image = mask_image(image, params["mask"])
    rotate = params.get("rotate")
    if rotate:
        if rotate not in ROTATIONS:
            raise ValueError(
                f"Invalid rotate value {rotate!r}: expected one of {', '.join(ROTATIONS)}"
            )
        image = cv2.rotate(image, ROTATIONS[rotate])
    return image


def scale_params(params: dict[str, Any] | None, factor: int) -> dict[str, Any] | None:
    """Crop and mask parameters for an image decoded at 1/`factor` of its size."""
    if not params or factor == 1:
        return params
    scaled = dict(params)
    if params.get("crop"):
        scaled["crop"] = {k: int(v) // factor for k, v in params["crop"].items()}
    if params.get("mask"):
        mask = dict(params["mask"])
        for key in ("width", "height", "radius"):
            if mask.get(key) is not None:
                mask[key] = int(mask[key]) // factor
        if mask.get("center"):
            mask["center"] = {k: int(v) // factor for k, v in mask["center"].items()}
        scaled["mask"] = mask
    return scaled


def fit_within(image: np.ndarray, max_dim: int) -> np.ndarray:
    """Shrink an image so its longer side is at most `max_dim`, keeping even sizes."""
    h, w = image.shape[:2]
    scale = min(1.0, max_dim / max(h, w)) if max_dim > 0 else 1.0
    new_w = max(2, int(w * scale) // 2 * 2)
    new_h = max(2, int(h * scale) // 2 * 2)
    if (new_w, new_h) == (w, h):
        return image
    return cv2.resize(image, (new_w, new_h), interpolation=cv2.INTER_AREA)


def reduced_decode_factor(full_dim: int, max_dim: int) -> int:
    """The largest JPEG decode reduction (1, 2, 4 or 8) that still leaves `max_dim` pixels."""
    for factor in (8, 4, 2):
        if max_dim > 0 and full_dim // factor >= max_dim:
            return factor
    return 1


_REDUCED_FLAGS = {
    1: cv2.IMREAD_COLOR,
    2: cv2.IMREAD_REDUCED_COLOR_2,
    4: cv2.IMREAD_REDUCED_COLOR_4,
    8: cv2.IMREAD_REDUCED_COLOR_8,
}


def load_video_params(path) -> dict[str, Any]:
    """Read configure_video_streams_params.yaml."""
    with open(path, "r") as f:
        return yaml.safe_load(f) or {}


def lower_thread_priority(niceness: int) -> None:
    """Make the calling thread yield the CPU to the rest of the process when it is busy.

    On Linux, niceness is per thread, and raising it needs no privileges. Video that
    yields waits for the CPU, which the operator sees as latency, so this is opt-in.
    """
    if niceness <= 0:
        return
    try:
        os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), niceness)
    except (OSError, AttributeError) as err:
        logger.debug(
            "Could not lower the priority of %s: %s",
            threading.current_thread().name,
            err,
        )


# -------------------------------------------------------------------------- tracks


def to_video_frame(image_bgr: np.ndarray) -> VideoFrame:
    """A BGR image as a yuv420p frame, the format aiortc's encoders take.

    OpenCV's conversion matches FFmpeg's (BT.601, limited range) to within one level
    and costs a fifth as much. yuv420p needs even sizes, so an odd last row or column
    is dropped.
    """
    h, w = image_bgr.shape[:2]
    if h % 2 or w % 2:
        image_bgr = image_bgr[: h - h % 2, : w - w % 2]
    yuv = cv2.cvtColor(np.ascontiguousarray(image_bgr), cv2.COLOR_BGR2YUV_I420)
    return VideoFrame.from_ndarray(yuv, format="yuv420p")


class VideoFeed:
    """One camera stream's newest frame, fanned out to a track per peer connection.

    `push()` runs on the camera's thread and does all the pixel work there, once for
    every peer: it converts the frame to yuv420p and stamps its time. The tracks only
    hand that frame to their encoder. With no live track, `push()` does nothing.

    An operator pauses its track while it does not show that camera. A paused track gets
    no frames, so its encoder idles; with every track paused the feed has no viewers and
    its camera stops reading frames (see `_CameraWorker`).
    """

    def __init__(self, loop: asyncio.AbstractEventLoop, name: str) -> None:
        self.name = name
        self._loop = loop
        self._tracks: set[LatestFrameTrack] = set()
        self._lock = threading.Lock()
        self._viewers_changed = threading.Condition(self._lock)
        self._start = time.monotonic()
        self._last_pts = -1
        self._latencies: deque[float] = deque(maxlen=90)
        self._pushed_at: deque[float] = deque(maxlen=90)

    @property
    def has_viewers(self) -> bool:
        """Whether any peer connection shows this feed. Camera threads skip work otherwise."""
        return any(not track.paused for track in self._tracks)

    def wait_for_viewers(self, timeout: float) -> bool:
        """Wait up to `timeout` seconds for a viewer. Returns `has_viewers`."""
        with self._viewers_changed:
            return self._viewers_changed.wait_for(
                lambda: self.has_viewers, timeout=timeout
            )

    def create_track(self) -> "LatestFrameTrack":
        """A new track for one peer connection. Stop it when the connection closes."""
        track = LatestFrameTrack(self)
        with self._viewers_changed:
            self._tracks.add(track)
            self._viewers_changed.notify_all()
        return track

    def _remove(self, track: "LatestFrameTrack") -> None:
        with self._viewers_changed:
            self._tracks.discard(track)
            self._viewers_changed.notify_all()

    def _set_paused(self, track: "LatestFrameTrack", paused: bool) -> None:
        with self._viewers_changed:
            track._paused = paused
            self._viewers_changed.notify_all()

    def push(self, image_bgr: np.ndarray, captured_at: float) -> None:
        """Hand every track a new BGR frame. Thread-safe; tracks keep only the newest.

        Args:
            image_bgr: The frame.
            captured_at: When the camera captured it, as time.time() on this computer.
        """
        with self._lock:
            tracks = [track for track in self._tracks if not track.paused]
        if not tracks:
            return
        frame = to_video_frame(image_bgr)
        # One timeline for the feed, set here, because every track shares the frame.
        pts = int((time.monotonic() - self._start) * VIDEO_CLOCK_RATE)
        if pts <= self._last_pts:
            pts = self._last_pts + 1
        self._last_pts = pts
        frame.pts = pts
        frame.time_base = VIDEO_TIME_BASE
        self._pushed_at.append(time.time())
        for track in tracks:
            self._loop.call_soon_threadsafe(track._set_frame, frame, captured_at)

    def _record_sent(self, captured_at: float) -> None:
        self._latencies.append(time.time() - captured_at)

    def stats(self) -> dict[str, float]:
        """Frames sent to the peers per second, and how old they were by the encoder."""
        pushed = list(self._pushed_at)
        fps = (
            (len(pushed) - 1) / (pushed[-1] - pushed[0])
            if len(pushed) > 1 and pushed[-1] > pushed[0]
            else 0.0
        )
        latencies = list(self._latencies)
        latency = statistics.median(latencies) * 1000 if latencies else 0.0
        return {"fps": round(fps, 1), "capture_to_encoder_ms": round(latency, 1)}


class LatestFrameTrack(MediaStreamTrack):
    """One peer connection's video track of a `VideoFeed`; sends the newest frame.

    `recv()` waits for a frame newer than the last one it returned, so a stalled camera
    freezes the picture rather than resending it. A frame the encoder has not taken yet
    is replaced, never queued.
    """

    kind = "video"

    def __init__(self, feed: VideoFeed) -> None:
        super().__init__()
        self._feed = feed
        self._frame: VideoFrame | None = None
        self._captured_at = 0.0
        self._new_frame = asyncio.Event()
        self._paused = False

    @property
    def paused(self) -> bool:
        """The operator does not show this camera: no frames are sent, and the
        browser keeps the last one."""
        return self._paused

    def set_paused(self, paused: bool) -> None:
        """Pause or resume. Thread-safe."""
        self._feed._set_paused(self, bool(paused))

    def _set_frame(self, frame: VideoFrame, captured_at: float) -> None:
        self._frame = frame
        self._captured_at = captured_at
        self._new_frame.set()

    async def recv(self) -> VideoFrame:
        while True:
            if self.readyState != "live":
                raise MediaStreamError
            await self._new_frame.wait()
            self._new_frame.clear()
            frame, self._frame = self._frame, None
            if frame is not None:
                break
        self._feed._record_sent(self._captured_at)
        return frame

    def stop(self) -> None:
        super().stop()
        self._feed._remove(self)
        self._new_frame.set()


class _CameraWorker:
    """A thread that reads one SensorClient stream and pushes processed frames."""

    def __init__(self, name: str, fps: float, niceness: int = 0) -> None:
        self.name = name
        self.period = 1.0 / fps if fps > 0 else 0.0
        self.niceness = niceness
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.frames = 0
        self._failures = 0

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(
            target=self._run, name=f"camera-{self.name}", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        thread, self._thread = self._thread, None
        if thread is not None:
            thread.join(timeout=5.0)

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def _run(self) -> None:
        from stretch4_body.subsystem.sensors import SensorClient

        # SensorClient's own threads start from this one, and inherit its niceness.
        lower_thread_priority(self.niceness)
        while not self._stop.is_set():
            client = SensorClient()
            try:
                self._stream(client)
            except Exception as err:
                if self._stop.is_set():
                    break
                self._failures += 1
                # Operators see no video from this camera: past a blip, that is an error.
                level = (
                    logging.ERROR
                    if self._failures >= CAMERA_FAILURES_BEFORE_ERROR
                    else logging.WARNING
                )
                logger.log(
                    level,
                    "%s camera stream failed (%d in a row), retrying in %.0fs: %s",
                    self.name,
                    self._failures,
                    CAMERA_RETRY_S,
                    err,
                )
                self._stop.wait(CAMERA_RETRY_S)
            finally:
                try:
                    client.stop()
                except Exception:
                    pass

    def _idle_while_unwatched(self, interrupt: Callable[[], bool]) -> None:
        """Wait, reading nothing, until the feed has a viewer, or stop or `interrupt()`.

        The stream stays open, so the camera stays warm and a viewer gets frames at
        once; unread, its frames are neither fetched nor decoded.
        """
        feed: VideoFeed = self.feed  # type: ignore[attr-defined]
        while not self._stop.is_set() and not interrupt():
            if feed.wait_for_viewers(timeout=IDLE_CHECK_S):
                return

    def _throttle(self, last_sent: float) -> bool:
        """True when a frame now would exceed the configured rate."""
        return self.period > 0 and time.monotonic() - last_sent < self.period * 0.9

    def _stream(self, client) -> None:
        raise NotImplementedError


class OverheadCamera(_CameraWorker):
    """The navigation view: one head camera, cropped and rotated for the operator."""

    def __init__(
        self,
        feed: VideoFeed,
        params: dict[str, Any],
        fps: float,
        max_dim: int,
        on_view: Callable[[dict], None],
        niceness: int = 0,
    ) -> None:
        super().__init__("overhead", fps, niceness)
        self.feed = feed
        self.params = params
        self.max_dim = max_dim
        self.on_view = on_view
        self._perspective = DEFAULT_PERSPECTIVE
        self._perspective_changed = threading.Event()
        self._view: dict | None = None

    @property
    def perspective(self) -> str:
        return self._perspective

    def set_perspective(self, perspective: str) -> bool:
        """Switch the head camera the view comes from. Thread-safe.

        Returns:
            False for an unknown perspective, which is ignored.
        """
        if perspective not in PERSPECTIVES or perspective not in self.params:
            logger.warning("Unknown camera perspective %r", perspective)
            return False
        if perspective != self._perspective:
            logger.info("Overhead camera: %s", perspective)
            self._perspective = perspective
            self._perspective_changed.set()
        return True

    def _open(self, client, perspective: str):
        opener = {
            "left": client.camera_left_compressed,
            "right": client.camera_right_compressed,
            "center": client.camera_center_compressed,
        }[perspective]
        # is_run_pipeline=False keeps the JPEG as captured, unrotated, which is the
        # orientation the crop parameters were written for.
        return opener(is_run_pipeline=False, sync=False, timeout=10.0)

    def _stream(self, client) -> None:
        last_sent = 0.0
        while not self._stop.is_set():
            perspective = self._perspective
            self._perspective_changed.clear()
            stream = self._open(client, perspective)
            try:
                for frame in stream:
                    if self._stop.is_set() or self._perspective_changed.is_set():
                        break
                    self._failures = 0
                    if not self.feed.has_viewers:
                        # Dropped: by the time someone watches, it is old.
                        self._idle_while_unwatched(self._perspective_changed.is_set)
                        continue
                    if self._throttle(last_sent):
                        continue
                    last_sent = time.monotonic()
                    self._process(frame.data, perspective, frame.timestamp)
            finally:
                stream.close()

    def _process(self, image_frame, perspective: str, captured_at: float) -> None:
        params = self.params[perspective]
        if image_frame.is_compressed():
            jpeg = np.frombuffer(np.asarray(image_frame.image_raw), dtype=np.uint8)
            full_h, full_w = _jpeg_size(jpeg)
            crop = params.get("crop") or {}
            # Decode only as many pixels as the stream will show.
            shown = max(
                crop.get("x_max", full_w) - crop.get("x_min", 0),
                crop.get("y_max", full_h) - crop.get("y_min", 0),
            )
            factor = reduced_decode_factor(shown, self.max_dim)
            image = cv2.imdecode(jpeg, _REDUCED_FLAGS[factor])
            if image is None:
                logger.warning("Could not decode a %s head camera frame", perspective)
                return
            if not full_h or not full_w:
                # No readable SOF header; the decoded size is right to within a pixel.
                full_h, full_w = image.shape[0] * factor, image.shape[1] * factor
        else:
            image = np.asarray(image_frame.image_raw)
            factor = 1
            full_h, full_w = image.shape[:2]

        out = configure_image(image, scale_params(params, factor))
        self.feed.push(fit_within(out, self.max_dim), captured_at)
        self.frames += 1

        view = {
            "camera": perspective,
            "width": int(full_w),
            "height": int(full_h),
            "crop": params.get("crop"),
            "rotate": params.get("rotate"),
        }
        if view != self._view:
            self._view = view
            self.on_view(view)


def _jpeg_size(jpeg: np.ndarray) -> tuple[int, int]:
    """(height, width) from a JPEG's SOF header, without decoding it."""
    data = jpeg.tobytes()
    i = 2
    while i + 9 < len(data):
        if data[i] != 0xFF:
            i += 1
            continue
        marker = data[i + 1]
        if marker in (
            0xC0,
            0xC1,
            0xC2,
            0xC3,
            0xC5,
            0xC6,
            0xC7,
            0xC9,
            0xCA,
            0xCB,
            0xCD,
            0xCE,
            0xCF,
        ):
            height = (data[i + 5] << 8) | data[i + 6]
            width = (data[i + 7] << 8) | data[i + 8]
            return height, width
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            i += 2
            continue
        i += 2 + ((data[i + 2] << 8) | data[i + 3])
    decoded = cv2.imdecode(jpeg, cv2.IMREAD_REDUCED_GRAYSCALE_8)
    if decoded is None:
        return 0, 0
    return decoded.shape[0] * 8, decoded.shape[1] * 8


class GripperCamera(_CameraWorker):
    """The right gripper camera with the grasping overlays drawn on it.

    Depth is costly: SensorClient decodes a 16-bit PNG and reprojects every depth pixel
    into the color camera for each frame. So the gripper streams with depth only while
    an overlay that uses it is on, and switches streams when that changes.
    """

    MAX_RGBD_FAILURES = 3

    def __init__(
        self,
        feed: VideoFeed,
        overlay: GripperOverlay,
        fps: float,
        niceness: int = 0,
    ) -> None:
        super().__init__("gripper", fps, niceness)
        self.feed = feed
        self.overlay = overlay
        self._rgbd_failures = 0

    def _wants_depth(self) -> bool:
        return self._rgbd_failures < self.MAX_RGBD_FAILURES and self.overlay.needs_depth

    def _stream(self, client) -> None:
        while not self._stop.is_set():
            if self._wants_depth():
                self._stream_with_depth(client)
            else:
                self._stream_without_depth(client)

    def _stream_with_depth(self, client) -> None:
        stream = client.rgbd_gripper_right(is_rotate=False, sync=False, timeout=10.0)
        last_sent = 0.0
        try:
            for frame in stream:
                if self._stop.is_set() or not self._wants_depth():
                    break
                self._failures = 0
                self._rgbd_failures = 0
                if not self.feed.has_viewers:
                    self._idle_while_unwatched(lambda: not self._wants_depth())
                    continue
                if self._throttle(last_sent):
                    continue
                last_sent = time.monotonic()
                rgbd = frame.data
                if not self.overlay.has_intrinsics:
                    self.overlay.set_intrinsics(
                        rgbd.camera_matrix, rgbd.distortion_coefficients
                    )
                self.overlay.update_joint_positions(
                    _joint_positions(frame.joint_states)
                )
                image = np.asarray(rgbd.image_frame.image_raw)
                self.feed.push(
                    self.overlay.render(image, rgbd.depth_image), frame.timestamp
                )
                self.frames += 1
        except Exception as err:
            from stretch4_body.subsystem.sensors import SensorConnectionError

            if isinstance(err, SensorConnectionError):
                raise  # The server is unreachable; that says nothing about depth.
            self._rgbd_failures += 1
            if self._rgbd_failures >= self.MAX_RGBD_FAILURES:
                logger.warning(
                    "Gripper depth keeps failing; streaming the gripper camera without "
                    "depth overlays."
                )
            raise
        finally:
            stream.close()

    def _stream_without_depth(self, client) -> None:
        stream = client.camera_gripper_right(is_rotate=False, sync=False, timeout=10.0)
        last_sent = 0.0
        try:
            for frame in stream:
                if self._stop.is_set() or self._wants_depth():
                    break
                self._failures = 0
                if not self.feed.has_viewers:
                    self._idle_while_unwatched(self._wants_depth)
                    continue
                if self._throttle(last_sent):
                    continue
                last_sent = time.monotonic()
                self.overlay.update_joint_positions(
                    _joint_positions(frame.joint_states)
                )
                image = np.asarray(frame.data.image_raw)
                self.feed.push(self.overlay.render(image, None), frame.timestamp)
                self.frames += 1
        finally:
            stream.close()


def _joint_positions(joint_states: dict) -> dict[str, float]:
    """{name: position} out of a SensorFrame's joint states."""
    return {
        name: value["pos"]
        for name, value in joint_states.items()
        if isinstance(value, dict) and isinstance(value.get("pos"), (int, float))
    }


# --------------------------------------------------------------------------- media


class RobotMedia:
    """Owns the robot's camera tracks and microphone, shared by every peer connection.

    Cameras open when the first operator arrives and close `IDLE_STOP_S` after the last
    one leaves.
    """

    def __init__(
        self,
        loop: asyncio.AbstractEventLoop,
        video_params: dict[str, Any],
        video_fps: float,
        video_max_dim: int,
        gripper_fps: float,
        audio_device: str,
        on_overhead_view: Callable[[dict], None],
        use_compliant_gripper_calibration: bool = True,
        video_niceness: int = 0,
    ) -> None:
        self.loop = loop
        self.relay = MediaRelay()
        """For the microphone, which several peer connections share."""
        self.overhead_feed = VideoFeed(loop, "overhead")
        self.gripper_feed = VideoFeed(loop, "gripper")
        self.overlay = GripperOverlay(
            use_compliant_gripper_calibration=use_compliant_gripper_calibration,
            logger=logging.getLogger("gripper_overlay"),
        )
        self.overhead = OverheadCamera(
            self.overhead_feed,
            video_params.get("overhead", {}),
            video_fps,
            video_max_dim,
            on_overhead_view,
            niceness=video_niceness,
        )
        self.gripper = GripperCamera(
            self.gripper_feed, self.overlay, gripper_fps, niceness=video_niceness
        )
        self.audio_device = audio_device
        self._player: MediaPlayer | None = None
        self._idle_handle: asyncio.TimerHandle | None = None

    def start(self) -> None:
        """Open the cameras (and microphone) if they are not open already."""
        if self._idle_handle is not None:
            self._idle_handle.cancel()
            self._idle_handle = None
        self.overhead.start()
        self.gripper.start()
        self._open_microphone()

    def release(self) -> None:
        """The last operator left: close everything after a grace period."""
        if self._idle_handle is not None:
            self._idle_handle.cancel()
        self._idle_handle = self.loop.call_later(IDLE_STOP_S, self._stop_idle)

    def _stop_idle(self) -> None:
        self._idle_handle = None
        logger.info("No operator for %.0fs; closing cameras", IDLE_STOP_S)
        threading.Thread(target=self._stop_cameras, daemon=True).start()
        self._close_microphone()

    def _stop_cameras(self) -> None:
        self.overhead.stop()
        self.gripper.stop()

    def _open_microphone(self) -> None:
        if self._player is not None or not self.audio_device:
            return
        try:
            self._player = MediaPlayer(
                self.audio_device,
                format="alsa",
                options={"channels": "1", "sample_rate": "48000"},
            )
            logger.info("Robot microphone open on ALSA device %s", self.audio_device)
        except Exception as err:
            logger.warning(
                "No robot audio: could not open ALSA device %r: %s",
                self.audio_device,
                err,
            )
            self._player = None

    def _close_microphone(self) -> None:
        player, self._player = self._player, None
        if player is not None and player.audio is not None:
            player.audio.stop()

    def tracks(self) -> dict[str, MediaStreamTrack]:
        """Fresh tracks for one peer connection, by stream name.

        The caller stops them when the connection closes; a video feed does no work once
        none of its tracks is live.
        """
        tracks: dict[str, MediaStreamTrack] = {
            "overhead": self.overhead_feed.create_track(),
            "gripper": self.gripper_feed.create_track(),
        }
        if self._player is not None and self._player.audio is not None:
            tracks["audio"] = self.relay.subscribe(self._player.audio, buffered=False)
        return tracks

    def set_perspective(self, perspective: str) -> bool:
        return self.overhead.set_perspective(perspective)

    def stop(self) -> None:
        """Close everything now."""
        if self._idle_handle is not None:
            self._idle_handle.cancel()
            self._idle_handle = None
        self._stop_cameras()
        self._close_microphone()

    def stats(self) -> dict:
        return {
            "overhead_frames": self.overhead.frames,
            "gripper_frames": self.gripper.frames,
            "overhead": self.overhead_feed.stats(),
            "gripper": self.gripper_feed.stats(),
        }


def configure_bitrates(start_bitrate: int | None, max_bitrate: int | None) -> None:
    """Set aiortc's encoder bitrates.

    aiortc starts VP8 at 500 kbps and caps it at 1.5 Mbps (H.264: 1 and 3 Mbps), and
    only moves within that range as the browser reports bandwidth. A 554x1280 overhead
    view at 500 kbps is soft for its first seconds.

    Keep the range narrow: aiortc's VP8 encoder restarts, and so sends a keyframe,
    whenever its target bitrate moves by more than 10%. A wide range means more of
    those restarts, each a burst of data that the operator sees as a latency spike.

    Args:
        start_bitrate: Bitrate each encoder starts at, bit/s. None keeps aiortc's.
        max_bitrate: Ceiling, bit/s. None keeps aiortc's.
    """
    from aiortc.codecs import h264, vpx

    for module in (vpx, h264):
        if max_bitrate:
            module.MAX_BITRATE = max(module.MAX_BITRATE, max_bitrate)
        if start_bitrate:
            module.DEFAULT_BITRATE = min(
                max(start_bitrate, module.MIN_BITRATE), module.MAX_BITRATE
            )
