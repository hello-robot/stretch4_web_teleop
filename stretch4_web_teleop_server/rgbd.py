"""The 3D view's data: the head cameras' colored point clouds, and the robot's model.

The head cameras have no depth sensor of their own: stretch4_body's SensorClient projects
the two head lidars into each camera and colors the points, and gives the cloud in
`base_footprint`. The streamer reads `rgbd_left()` and `rgbd_right()`, thins each cloud
and sends it to the operator, only while a 3D view is open, since the robot computes
these clouds on demand. It reads a camera only when its next cloud is due: each frame
read is decoded here, and reading keeps the sensor server computing clouds. When the last
3D view closes it asks the sensor server to close the lidars right away, rather than
after `sensor_idle_close_s`, unless another program uses them.

The robot model is the calibrated URDF of this robot, tool included, reduced to what the
browser needs to pose it: links with their meshes, and joints. The meshes themselves ship
with the interface (tools/build_robot_meshes.py), named by their path in stretch4_urdf.

Operator to robot (src/shared/commands.tsx):

    {"type": "setRgbdStream", "enabled": bool}
    {"type": "getRobotModel"}

Robot to operator (src/shared/util.tsx):

    {"type": "rgbdCloud", "camera": "left" | "right", "part": i, "parts": n, "count": N,
     "points": base64(int16 little-endian x, y, z in mm, in base_footprint),
     "colors": base64(uint8 r, g, b)}          lossy; the newest of each part wins
    {"type": "robotModel", "links": [...], "joints": [...]}    or {"type": "robotModel",
                                                                   "error": str}
"""

from __future__ import annotations

import base64
import logging
import threading
import time
import xml.etree.ElementTree as ET
from typing import Any, Callable

import numpy as np

logger = logging.getLogger(__name__)

RGBD_COMMANDS = frozenset({"setRgbdStream", "getRobotModel"})
CAMERAS = ("left", "right")
MAX_POINTS = 4000
"""Points per camera per message. 4000 points is about 48 KB of JSON: one data
channel message, which browsers only promise up to 64 KiB."""
PARTS = 5
"""Messages per camera per cloud: up to PARTS * MAX_POINTS points."""
VOXEL_M = 0.015
"""The cloud is thinned to one point per cube this wide, so it stays evenly dense
rather than losing whole rows of the camera image."""
MAX_RANGE_M = 8.0
PERIOD_S = 1.0
"""Shortest time between two clouds of one camera. With PARTS full parts from both
cameras this is about 0.5 MB/s."""
SEND_INTERVAL_S = 0.9 * PERIOD_S / (PARTS * len(CAMERAS))
"""Time between two messages. A camera's whole cloud is about 240 KB; sent at once,
both cameras' would overflow the telemetry channel's buffer and the second camera's
would be dropped every time. Paced and taking turns, the parts of both cameras go out
within PERIOD_S, and on a slow link drops fall evenly on both."""
RETRY_S = 2.0
RELEASE_DELAY_S = 0.5
"""After the streams close, time for their lease to reach the sensor server before
asking it to close what no one uses."""
RELEASE_TIMEOUT_S = 10.0
MM_LIMIT = 32767


def pack_cloud(
    points: np.ndarray | None,
    colors: np.ndarray | None,
    max_points: int = MAX_POINTS,
    max_range: float = MAX_RANGE_M,
) -> tuple[int, str, str]:
    """Thin a colored cloud and pack it for the operator.

    Args:
        points: (N, 3) metres.
        colors: (N, 3) uint8 RGB, one per point.
        max_points: Most points to keep, spread evenly over the cloud.
        max_range: Points farther than this from the origin are dropped.

    Returns:
        (count, base64 int16 mm xyz, base64 uint8 rgb).
    """
    if points is None or colors is None or len(points) == 0:
        return 0, "", ""
    points = np.asarray(points, dtype=np.float32).reshape(-1, 3)
    colors = np.asarray(colors, dtype=np.uint8).reshape(-1, 3)
    n = min(len(points), len(colors))
    points, colors = points[:n], colors[:n]
    keep = np.isfinite(points).all(axis=1)
    keep &= np.einsum("ij,ij->i", points, points) <= max_range * max_range
    keep &= np.abs(points).sum(axis=1) > 1e-6  # (0, 0, 0) is "no return"
    points, colors = points[keep], colors[keep]
    if len(points) > max_points:
        index = np.linspace(0, len(points) - 1, max_points).astype(np.int64)
        points, colors = points[index], colors[index]
    mm = np.clip(np.round(points * 1000.0), -MM_LIMIT, MM_LIMIT).astype("<i2")
    return (
        len(mm),
        base64.b64encode(mm.tobytes()).decode("ascii"),
        base64.b64encode(np.ascontiguousarray(colors).tobytes()).decode("ascii"),
    )


def voxel_thin(
    points: np.ndarray, colors: np.ndarray, size: float = VOXEL_M
) -> tuple[np.ndarray, np.ndarray]:
    """Keep one point per cube of the given size, in the cloud's original order.

    Args:
        points: (N, 3) metres.
        colors: (N, 3), one per point.
        size: Cube width, metres.
    """
    n = min(len(points), len(colors))
    points, colors = points[:n], colors[:n]
    finite = np.isfinite(points).all(axis=1)
    points, colors = points[finite], colors[finite]
    if len(points) == 0:
        return points, colors
    cells = np.floor(points / size).astype(np.int64)
    # Pack the three cell indices into one key: 21 bits each covers +-15 km at 1.5 cm.
    cells -= cells.min(axis=0)
    keys = (cells[:, 0] << 42) | (cells[:, 1] << 21) | cells[:, 2]
    _, first = np.unique(keys, return_index=True)
    first.sort()
    return points[first], colors[first]


def cloud_messages(camera: str, frame: Any, parts: int = PARTS) -> list[dict]:
    """The rgbdCloud messages for an RGBDFrame; none if it has no base-frame cloud.

    The cloud is thinned to parts * MAX_POINTS points and dealt into interleaved parts,
    each one message and each spread over the whole scene, so a lost part only thins
    the view. The operator keeps the newest of each part.
    """
    points = getattr(frame, "pointcloud_base", None)
    colors = getattr(frame, "pointcloud_colors", None)
    if points is None or colors is None:
        return []
    points = np.asarray(points, dtype=np.float32).reshape(-1, 3)
    colors = np.asarray(colors, dtype=np.uint8).reshape(-1, 3)
    points, colors = voxel_thin(points, colors)
    total = parts * MAX_POINTS
    if len(points) > total:
        index = np.linspace(0, len(points) - 1, total).astype(np.int64)
        points, colors = points[index], colors[index]
    messages = []
    for part in range(parts):
        count, packed_points, packed_colors = pack_cloud(
            points[part::parts], colors[part::parts]
        )
        messages.append(
            {
                "type": "rgbdCloud",
                "camera": camera,
                "part": part,
                "parts": parts,
                "count": count,
                "points": packed_points,
                "colors": packed_colors,
            }
        )
    return messages


# ------------------------------------------------------------------- robot model


def _floats(text: str | None, default: tuple[float, ...]) -> list[float]:
    if not text:
        return list(default)
    return [float(v) for v in text.split()]


def _mesh_key(filename: str) -> str:
    """A mesh's path relative to the stretch4_urdf package, as the interface names it.

    URDF mesh paths are absolute (file:///.../stretch4_urdf/SE4_francis/meshes/x.STL) or
    package-relative. The interface ships meshes under the part after "stretch4_urdf/".
    """
    path = filename.replace("file://", "").replace("package://", "")
    marker = "stretch4_urdf/"
    index = path.rfind(marker)
    return path[index + len(marker) :] if index >= 0 else path.lstrip("/")


def describe_robot(urdf: str) -> dict:
    """The links, meshes and joints of a URDF, for the browser to draw and pose.

    Args:
        urdf: URDF XML.

    Returns:
        {"links": [{"name", "visuals": [{"mesh", "xyz", "rpy", "scale", "color"?}]}],
         "joints": [{"name", "type", "parent", "child", "xyz", "rpy", "axis",
                     "mimic"?: {"joint", "multiplier", "offset"}}]}
    """
    root = ET.fromstring(urdf)
    colors: dict[str, list[float]] = {}
    for material in root.findall("material"):
        color = material.find("color")
        if material.get("name") and color is not None:
            colors[material.get("name", "")] = _floats(color.get("rgba"), (0.8,) * 4)

    links = []
    for link in root.findall("link"):
        visuals = []
        for visual in link.findall("visual"):
            mesh = visual.find("geometry/mesh")
            if mesh is None or not mesh.get("filename"):
                continue
            origin = visual.find("origin")
            entry: dict[str, Any] = {
                "mesh": _mesh_key(mesh.get("filename", "")),
                "xyz": _floats(
                    origin.get("xyz") if origin is not None else None, (0, 0, 0)
                ),
                "rpy": _floats(
                    origin.get("rpy") if origin is not None else None, (0, 0, 0)
                ),
                "scale": _floats(mesh.get("scale"), (1, 1, 1)),
            }
            material = visual.find("material")
            if material is not None:
                color = material.find("color")
                rgba = (
                    _floats(color.get("rgba"), (0.8,) * 4)
                    if color is not None
                    else colors.get(material.get("name", ""))
                )
                if rgba:
                    entry["color"] = rgba
            visuals.append(entry)
        links.append({"name": link.get("name"), "visuals": visuals})

    joints = []
    for joint in root.findall("joint"):
        origin = joint.find("origin")
        axis = joint.find("axis")
        entry = {
            "name": joint.get("name"),
            "type": joint.get("type"),
            "parent": joint.find("parent").get("link"),  # type: ignore[union-attr]
            "child": joint.find("child").get("link"),  # type: ignore[union-attr]
            "xyz": _floats(
                origin.get("xyz") if origin is not None else None, (0, 0, 0)
            ),
            "rpy": _floats(
                origin.get("rpy") if origin is not None else None, (0, 0, 0)
            ),
            "axis": _floats(axis.get("xyz") if axis is not None else None, (1, 0, 0)),
        }
        mimic = joint.find("mimic")
        if mimic is not None:
            entry["mimic"] = {
                "joint": mimic.get("joint"),
                "multiplier": float(mimic.get("multiplier", "1")),
                "offset": float(mimic.get("offset", "0")),
            }
        joints.append(entry)
    return {"links": links, "joints": joints}


def load_robot_model() -> dict:
    """This robot's calibrated model, tool included, as a robotModel message."""
    try:
        from stretch4_urdf import get_urdf_from_robot_params  # noqa: PLC0415

        urdf = get_urdf_from_robot_params(apply_calibration=True)
        return {"type": "robotModel", **describe_robot(urdf)}
    except Exception as err:  # noqa: BLE001 - the operator shows the cloud without it
        logger.warning("Could not describe the robot model: %s", err)
        return {"type": "robotModel", "error": str(err)}


# --------------------------------------------------------------------- streamer


class RgbdStreamer:
    """Streams the head cameras' clouds to the operator while a 3D view is open.

    Args:
        emit: Thread-safe: sends a message to the operator; emit(message, lossy).
        open_client: Makes a SensorClient; replaceable in tests.
        release_sensors: Closes the sensor devices no program uses; replaceable in
            tests.
    """

    def __init__(
        self,
        emit: Callable[[dict, bool], None],
        open_client: Callable[[], Any] | None = None,
        release_sensors: Callable[[], None] | None = None,
    ) -> None:
        self._emit = emit
        self._open_client = open_client or _sensor_client
        self._release_sensors = release_sensors or _release_unused_sensors
        self._thread: threading.Thread | None = None
        self._halt = threading.Event()
        self._lock = threading.Lock()
        self._model: dict | None = None

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def handle(self, message: dict) -> None:
        """Handle an operator command. Call on the server's loop."""
        kind = message.get("type")
        if kind == "setRgbdStream":
            if message.get("enabled"):
                self.start()
            else:
                self.stop()
        elif kind == "getRobotModel":
            threading.Thread(target=self._send_model, daemon=True).start()

    def _send_model(self) -> None:
        with self._lock:
            if self._model is None or "error" in self._model:
                self._model = load_robot_model()
            model = self._model
        self._emit(model, False)

    def start(self) -> None:
        with self._lock:
            # Clearing first keeps a thread that is stopping alive, rather than racing it.
            self._halt.clear()
            if self.running:
                return
            self._thread = threading.Thread(
                target=self._run, name="rgbd-stream", daemon=True
            )
            self._thread.start()

    def stop(self) -> None:
        """Stop streaming. Safe to call when stopped; does not wait."""
        self._halt.set()

    def _run(self) -> None:
        while not self._halt.is_set():
            client = None
            streams: dict[str, Any] = {}
            try:
                client = self._open_client()
                streams = {
                    "left": client.rgbd_left(is_rotate=False, sync=False, timeout=10.0),
                    "right": client.rgbd_right(
                        is_rotate=False, sync=False, timeout=10.0
                    ),
                }
                self._pump(streams)
            except (
                Exception
            ) as err:  # noqa: BLE001 - retried; the view says it is waiting
                if not self._halt.is_set():
                    logger.warning("RGB-D stream failed, retrying: %s", err)
                    self._halt.wait(RETRY_S)
            finally:
                for stream in streams.values():
                    try:
                        stream.close()
                    except Exception:  # noqa: BLE001
                        pass
                if client is not None:
                    try:
                        client.stop()
                    except Exception:  # noqa: BLE001
                        pass
        # Apart, so that a view opening again meanwhile starts at once.
        threading.Thread(target=self._release, name="rgbd-release", daemon=True).start()

    def _release(self) -> None:
        """Close the lidars now that no 3D view is open, if nothing else uses them."""
        time.sleep(RELEASE_DELAY_S)
        if not self._halt.is_set():
            return  # A view opened again.
        try:
            self._release_sensors()
        except Exception as err:  # noqa: BLE001 - they close by themselves later
            logger.debug("Could not release the sensors: %s", err)

    def _pump(self, streams: dict[str, Any]) -> None:
        """Send each camera's cloud once per PERIOD_S, a part at a time, taking turns.

        A camera is read only when its next cloud is due: every frame read is decoded
        here (image, points, depth), and reading keeps the sensor server computing
        clouds, so between clouds the streams are left alone. A new cloud replaces
        what is left unsent of the camera's last one.
        """
        last_read = {camera: float("-inf") for camera in streams}
        unsent: dict[str, list[dict]] = {camera: [] for camera in streams}
        turns = list(streams)
        next_send = 0.0
        while not self._halt.is_set():
            now = time.monotonic()
            for camera, stream in streams.items():
                if now - last_read[camera] < PERIOD_S:
                    continue
                frame = stream.poll()
                if frame is None:
                    continue
                messages = cloud_messages(camera, frame.data)
                if messages:
                    last_read[camera] = now
                    unsent[camera] = messages
            # Reading a frame takes a while; pace from now, not the loop's start.
            if time.monotonic() >= next_send:
                for _ in turns:
                    camera = turns.pop(0)
                    turns.append(camera)
                    if unsent[camera]:
                        self._emit(unsent[camera].pop(0), True)
                        next_send = time.monotonic() + SEND_INTERVAL_S
                        break
            self._halt.wait(0.02)


def _sensor_client() -> Any:
    from stretch4_body.subsystem.sensors import SensorClient  # noqa: PLC0415

    return SensorClient()


def _release_unused_sensors() -> None:
    """Ask the sensor server to close the devices no program uses, now.

    Devices another stream uses, like the head cameras the overhead video reads, stay
    open. Older stretch4_body has no release; the devices then close after
    `robot.server.sensor_idle_close_s`.
    """
    try:
        from stretch4_body.subsystem.sensors.server_connection import (  # noqa: PLC0415
            SensorStatusQuery,
        )
    except ImportError:
        return
    if not hasattr(SensorStatusQuery, "release"):
        return
    query = SensorStatusQuery()
    try:
        result = query.release(timeout_s=RELEASE_TIMEOUT_S)
        if result and result.get("released"):
            logger.info("3D view closed; released %s", ", ".join(result["released"]))
    finally:
        query.close()
