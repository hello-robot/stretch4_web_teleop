"""Tests of the 3D view's data (stretch4_web_teleop_server/rgbd.py). No robot needed;
one test also reads this computer's robot model when stretch4_urdf can build it."""

import base64
import pathlib
import sys
import threading
import time
from types import SimpleNamespace

import numpy as np
import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from stretch4_web_teleop_server import rgbd  # noqa: E402
from stretch4_web_teleop_server.rgbd import (  # noqa: E402
    RgbdStreamer,
    cloud_messages,
    describe_robot,
    pack_cloud,
)


def unpack(count, points, colors):
    xyz = np.frombuffer(base64.b64decode(points), dtype="<i2").reshape(count, 3)
    rgb = np.frombuffer(base64.b64decode(colors), dtype=np.uint8).reshape(count, 3)
    return xyz, rgb


def test_pack_cloud_quantizes_to_millimetres():
    points = np.array([[1.0, -0.5, 0.25], [0.001, 0.002, 0.003]], dtype=np.float32)
    colors = np.array([[255, 0, 10], [1, 2, 3]], dtype=np.uint8)
    count, packed, packed_colors = pack_cloud(points, colors)
    xyz, rgb = unpack(count, packed, packed_colors)
    assert count == 2
    assert xyz.tolist() == [[1000, -500, 250], [1, 2, 3]]
    assert rgb.tolist() == [[255, 0, 10], [1, 2, 3]]


def test_pack_cloud_drops_bad_points_and_thins():
    points = np.array(
        [[0, 0, 0], [np.nan, 1, 1], [20, 0, 0], [1, 1, 1]], dtype=np.float32
    )
    colors = np.zeros((4, 3), dtype=np.uint8)
    count, packed, _ = pack_cloud(points, colors)
    assert count == 1
    xyz, _ = unpack(count, packed, base64.b64encode(bytes(3)).decode())
    assert xyz.tolist() == [[1000, 1000, 1000]]

    many = np.random.default_rng(0).uniform(-3, 3, (20000, 3)).astype(np.float32)
    count, packed, packed_colors = pack_cloud(many, np.zeros((20000, 3), np.uint8))
    assert count == rgbd.MAX_POINTS
    # Fits one data channel message with room to spare.
    assert len(packed) + len(packed_colors) < 60_000


def test_pack_cloud_of_nothing():
    assert pack_cloud(None, None) == (0, "", "")
    assert pack_cloud(np.zeros((0, 3)), np.zeros((0, 3))) == (0, "", "")


def test_voxel_thin_keeps_one_point_per_cube():
    points = np.array(
        [[0.001, 0.001, 0.001], [0.002, 0.002, 0.002], [0.5, 0, 0], [np.nan, 0, 0]],
        dtype=np.float32,
    )
    colors = np.arange(12, dtype=np.uint8).reshape(4, 3)
    kept, kept_colors = rgbd.voxel_thin(points, colors)
    assert len(kept) == 2
    # The first point of each cube, in order.
    assert kept_colors.tolist() == [[0, 1, 2], [6, 7, 8]]


def test_cloud_messages_need_a_base_frame_cloud():
    frame = SimpleNamespace(pointcloud_base=None, pointcloud_colors=None)
    assert cloud_messages("left", frame) == []


def test_cloud_messages_deal_interleaved_parts():
    rng = np.random.default_rng(1)
    points = rng.uniform(-2, 2, (50000, 3)).astype(np.float32)
    frame = SimpleNamespace(
        pointcloud_base=points, pointcloud_colors=np.zeros((50000, 3), np.uint8)
    )
    messages = cloud_messages("right", frame)
    assert [m["part"] for m in messages] == list(range(rgbd.PARTS))
    assert all(m["parts"] == rgbd.PARTS and m["camera"] == "right" for m in messages)
    assert all(m["count"] == rgbd.MAX_POINTS for m in messages)
    # Each part spans the scene, not one slice of it.
    for m in messages:
        xyz, _ = unpack(m["count"], m["points"], m["colors"])
        assert xyz[:, 0].min() < -1500 and xyz[:, 0].max() > 1500


URDF = """<?xml version="1.0"?>
<robot name="test">
  <material name="grey"><color rgba="0.5 0.5 0.5 1"/></material>
  <link name="base_footprint"/>
  <link name="base_link">
    <visual>
      <origin xyz="0 0 0.1" rpy="0 0 1.57"/>
      <geometry><mesh filename="file:///opt/x/stretch4_urdf/SE4_francis/meshes/base_link.STL"/></geometry>
      <material name="grey"/>
    </visual>
  </link>
  <link name="lift_link">
    <visual><geometry><mesh filename="package://stretch4_urdf/SE4_francis/meshes/lift_link.STL" scale="0.001 0.001 0.001"/></geometry></visual>
  </link>
  <link name="finger_left"/>
  <joint name="base_ref" type="fixed">
    <parent link="base_footprint"/><child link="base_link"/>
    <origin xyz="0 0 0.028" rpy="0 0 0"/>
  </joint>
  <joint name="lift_joint" type="prismatic">
    <parent link="base_link"/><child link="lift_link"/>
    <axis xyz="0 0 1"/>
  </joint>
  <joint name="finger_left_joint" type="revolute">
    <parent link="lift_link"/><child link="finger_left"/>
    <mimic joint="lift_joint" multiplier="-1" offset="0.5"/>
  </joint>
</robot>
"""


def test_describe_robot():
    model = describe_robot(URDF)
    links = {link["name"]: link for link in model["links"]}
    base = links["base_link"]["visuals"][0]
    assert base["mesh"] == "SE4_francis/meshes/base_link.STL"
    assert base["xyz"] == [0, 0, 0.1] and base["rpy"] == [0, 0, 1.57]
    assert base["color"] == [0.5, 0.5, 0.5, 1]
    lift = links["lift_link"]["visuals"][0]
    assert lift["mesh"] == "SE4_francis/meshes/lift_link.STL"
    assert lift["scale"] == [0.001, 0.001, 0.001]
    joints = {joint["name"]: joint for joint in model["joints"]}
    assert joints["base_ref"]["xyz"] == [0, 0, 0.028]
    assert joints["lift_joint"]["type"] == "prismatic"
    assert joints["lift_joint"]["axis"] == [0, 0, 1]
    assert joints["finger_left_joint"]["mimic"] == {
        "joint": "lift_joint",
        "multiplier": -1.0,
        "offset": 0.5,
    }


def test_describe_this_robot():
    try:
        from stretch4_urdf import get_urdf_from_robot_params
    except ImportError:
        pytest.skip("stretch4_urdf is not installed")
    try:
        urdf = get_urdf_from_robot_params(apply_calibration=True)
    except Exception as err:  # noqa: BLE001
        pytest.skip(f"not on a robot: {err}")
    model = describe_robot(urdf)
    names = {joint["name"] for joint in model["joints"]}
    assert {"lift_joint", "arm_l1_joint", "wrist_yaw_joint", "base_ref"} <= names
    meshes = [v["mesh"] for link in model["links"] for v in link["visuals"]]
    assert "SE4_francis/meshes/base_link.STL" in meshes
    assert all(not mesh.startswith("/") for mesh in meshes)


# ----------------------------------------------------------------- streamer


class FakeStream:
    def __init__(self, camera):
        self.camera = camera
        self.closed = False
        self.frames = 0

    def poll(self):
        self.frames += 1
        points = np.full((5, 3), 1.0, np.float32)
        colors = np.full((5, 3), 9, np.uint8)
        return SimpleNamespace(
            data=SimpleNamespace(pointcloud_base=points, pointcloud_colors=colors)
        )

    def close(self):
        self.closed = True


class FakeClient:
    def __init__(self):
        self.streams = []
        self.stopped = False

    def rgbd_left(self, **kwargs):
        assert kwargs["is_rotate"] is False
        self.streams.append(FakeStream("left"))
        return self.streams[-1]

    def rgbd_right(self, **kwargs):
        self.streams.append(FakeStream("right"))
        return self.streams[-1]

    def stop(self):
        self.stopped = True


def wait_for(predicate, timeout=5.0):
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)


def test_streamer_sends_both_cameras_lossy_and_throttled(monkeypatch):
    monkeypatch.setattr(rgbd, "PERIOD_S", 0.2)
    sent = []
    lock = threading.Lock()
    client = FakeClient()

    def emit(message, lossy):
        with lock:
            sent.append((message, lossy))

    streamer = RgbdStreamer(
        emit, open_client=lambda: client, release_sensors=lambda: None
    )
    streamer.handle({"type": "setRgbdStream", "enabled": True})
    wait_for(lambda: {m["camera"] for m, _ in sent} == {"left", "right"})
    time.sleep(0.5)
    streamer.handle({"type": "setRgbdStream", "enabled": False})
    wait_for(lambda: not streamer.running)

    assert all(lossy for _, lossy in sent)
    left = [m for m, _ in sent if m["camera"] == "left" and m["part"] == 0]
    assert 2 <= len(left) <= 5
    # Read only when a cloud is due, since every frame read is decoded.
    assert all(stream.frames <= 5 for stream in client.streams)
    assert client.stopped and all(stream.closed for stream in client.streams)


def test_streamer_paces_parts_taking_turns_between_cameras(monkeypatch):
    # Both clouds at once would overflow the telemetry buffer and drop the second.
    monkeypatch.setattr(rgbd, "PERIOD_S", 0.5)
    monkeypatch.setattr(rgbd, "SEND_INTERVAL_S", 0.04)
    sent = []
    streamer = RgbdStreamer(
        lambda m, lossy: sent.append((time.monotonic(), m["camera"], m["part"])),
        open_client=FakeClient,
        release_sensors=lambda: None,
    )
    streamer.start()
    wait_for(lambda: len(sent) >= 10)
    streamer.stop()
    wait_for(lambda: not streamer.running)

    first = sent[:10]
    assert [camera for _, camera, _ in first] == ["left", "right"] * 5
    assert [part for _, _, part in first] == [0, 0, 1, 1, 2, 2, 3, 3, 4, 4]
    gaps = [b[0] - a[0] for a, b in zip(first, first[1:])]
    assert min(gaps) >= 0.03


def test_streamer_releases_the_sensors_when_the_last_view_closes(monkeypatch):
    monkeypatch.setattr(rgbd, "RELEASE_DELAY_S", 0.05)
    released = []
    streamer = RgbdStreamer(
        lambda m, lossy: None,
        open_client=FakeClient,
        release_sensors=lambda: released.append(1),
    )
    streamer.start()
    time.sleep(0.1)
    streamer.stop()
    wait_for(lambda: released)
    assert released == [1]


def test_streamer_keeps_the_sensors_when_a_view_opens_again(monkeypatch):
    monkeypatch.setattr(rgbd, "RELEASE_DELAY_S", 0.2)
    released = []
    streamer = RgbdStreamer(
        lambda m, lossy: None,
        open_client=FakeClient,
        release_sensors=lambda: released.append(1),
    )
    streamer.start()
    time.sleep(0.1)
    streamer.stop()
    wait_for(lambda: not streamer.running)
    streamer.start()
    time.sleep(0.4)
    assert released == []
    streamer.stop()
    wait_for(lambda: released)


def test_streamer_retries_when_the_sensors_are_down(monkeypatch):
    monkeypatch.setattr(rgbd, "RETRY_S", 0.05)
    attempts = []

    def broken():
        attempts.append(1)
        raise ConnectionError("no body server")

    streamer = RgbdStreamer(
        lambda m, lossy: None, open_client=broken, release_sensors=lambda: None
    )
    streamer.start()
    wait_for(lambda: len(attempts) >= 3)
    streamer.stop()
    wait_for(lambda: not streamer.running)


def test_robot_model_is_sent_reliably(monkeypatch):
    sent = []
    monkeypatch.setattr(
        rgbd,
        "load_robot_model",
        lambda: {"type": "robotModel", "links": [], "joints": []},
    )
    streamer = RgbdStreamer(lambda m, lossy: sent.append((m, lossy)))
    streamer.handle({"type": "getRobotModel"})
    wait_for(lambda: sent)
    assert sent[0] == ({"type": "robotModel", "links": [], "joints": []}, False)
