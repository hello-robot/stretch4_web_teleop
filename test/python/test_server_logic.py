"""Tests for web_teleop_server's ROS-free pieces: config, image transforms, Firebase seat
logic and message serialisation. Runs without ROS sourced or a robot."""

import json
import pathlib
import sys

import cv2
import numpy as np
import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from stretch4_web_teleop_server import config, firebase, media  # noqa: E402
from stretch4_web_teleop_server.gripper_overlay import (  # noqa: E402
    normalize_joint_positions,
)
from stretch4_web_teleop_server.session import dumps  # noqa: E402

REPO = pathlib.Path(__file__).resolve().parents[2]


# -------------------------------------------------------------------- config


def test_read_env_file_handles_comments_quotes_and_export(tmp_path):
    env = tmp_path / ".env"
    env.write_text(
        "# comment\n"
        "A=1\n"
        "export B='two'\n"
        'C="three"\n'
        "\n"
        "D=\n"
        "E=has=equals\n"
        "not a line\n"
    )
    assert config.read_env_file(env) == {
        "A": "1",
        "B": "two",
        "C": "three",
        "D": "",
        "E": "has=equals",
    }


def test_read_env_file_missing_is_empty(tmp_path):
    assert config.read_env_file(tmp_path / "nope") == {}


def test_features_follow_features_json_then_environment():
    features = config.load_features(
        REPO, {"FEATURE_PREGRASP": "0", "FEATURE_ARUCO_LOCALIZATION": "yes"}
    )
    declared = json.loads((REPO / "features.json").read_text())
    assert set(declared) <= set(features)
    assert features["pregrasp"] is False
    assert features["aruco_localization"] is True
    assert features["ee_velocity_limiter"] is declared["ee_velocity_limiter"]["enabled"]


def test_features_reject_non_boolean_override():
    with pytest.raises(ValueError):
        config.load_features(REPO, {"FEATURE_PREGRASP": "maybe"})


def test_load_config_environment_wins_over_dotenv(tmp_path):
    (tmp_path / ".env").write_text(
        "HOSTING_MODE=firebase\nHELLO_FLEET_ID=stretch-se4-0001\n"
    )
    (tmp_path / "features.json").write_text("{}")
    cfg = config.load_config(
        {
            "WEB_TELEOP_REPO_DIR": str(tmp_path),
            "HOSTING_MODE": "local",
        }
    )
    assert cfg.hosting_mode == "local"
    assert cfg.fleet_id == "stretch-se4-0001"
    assert not cfg.firebase_enabled


def test_load_config_harness_turn_limits(tmp_path):
    (tmp_path / "features.json").write_text("{}")
    defaults = config.load_config({"WEB_TELEOP_REPO_DIR": str(tmp_path)})
    assert defaults.harness_max_turns == 500
    assert defaults.harness_turn_timeout_s == 120.0
    cfg = config.load_config(
        {
            "WEB_TELEOP_REPO_DIR": str(tmp_path),
            "WEB_TELEOP_HARNESS_MAX_TURNS": "40",
            "WEB_TELEOP_HARNESS_TURN_TIMEOUT_S": "90",
        }
    )
    assert (cfg.harness_max_turns, cfg.harness_turn_timeout_s) == (40, 90.0)


def test_load_config_rejects_unknown_hosting_mode(tmp_path):
    (tmp_path / "features.json").write_text("{}")
    with pytest.raises(ValueError):
        config.load_config(
            {"WEB_TELEOP_REPO_DIR": str(tmp_path), "HOSTING_MODE": "dual"}
        )


# ------------------------------------------------------------------- images


def test_crop_pads_outside_the_image_with_background():
    image = np.zeros((4, 6, 3), np.uint8)
    out = media.crop_image(image, {"x_min": -2, "x_max": 4, "y_min": 1, "y_max": 5})
    assert out.shape == (4, 6, 3)
    assert (out[:, :2] == media.BACKGROUND_COLOR).all()  # left of the image
    assert (out[3] == media.BACKGROUND_COLOR).all()  # below the image
    assert (out[:3, 2:] == 0).all()  # the image itself


def test_configure_image_matches_the_overhead_params():
    params = media.load_video_params(
        REPO / "config" / "configure_video_streams_params.yaml"
    )
    right = params["overhead"]["right"]
    image = np.zeros((1200, 1920, 3), np.uint8)
    out = media.configure_image(image, right)
    crop = right["crop"]
    # Cropped, then rotated a quarter turn.
    assert out.shape[:2] == (
        crop["x_max"] - crop["x_min"],
        crop["y_max"] - crop["y_min"],
    )


def test_configure_image_rejects_unknown_rotation():
    with pytest.raises(ValueError):
        media.configure_image(np.zeros((2, 2, 3), np.uint8), {"rotate": "ROTATE_45"})


def test_reduced_decode_matches_full_decode_after_scaling():
    params = {
        "crop": {"x_min": 40, "x_max": 360, "y_min": 20, "y_max": 220},
        "rotate": "ROTATE_90_CLOCKWISE",
    }
    image = np.random.default_rng(0).integers(0, 255, (240, 400, 3), np.uint8)
    full = media.configure_image(image, params)
    half = media.configure_image(
        cv2.resize(image, (200, 120)), media.scale_params(params, 2)
    )
    assert half.shape[0] * 2 == full.shape[0] and half.shape[1] * 2 == full.shape[1]


def test_reduced_decode_factor():
    assert media.reduced_decode_factor(1845, 1280) == 1
    assert media.reduced_decode_factor(3690, 1280) == 2
    assert media.reduced_decode_factor(4056, 960) == 4
    assert media.reduced_decode_factor(100, 0) == 1


def test_fit_within_keeps_aspect_and_even_sizes():
    out = media.fit_within(np.zeros((1845, 801, 3), np.uint8), 1280)
    assert max(out.shape[:2]) <= 1280
    assert out.shape[0] % 2 == 0 and out.shape[1] % 2 == 0
    small = np.zeros((100, 50, 3), np.uint8)
    assert media.fit_within(small, 1280) is small


def test_crop_inside_the_image_is_a_view():
    image = np.arange(4 * 6 * 3, dtype=np.uint8).reshape(4, 6, 3)
    out = media.crop_image(image, {"x_min": 1, "x_max": 5, "y_min": 0, "y_max": 4})
    assert out.shape == (4, 4, 3) and np.shares_memory(out, image)
    assert (out == image[0:4, 1:5]).all()


def test_to_video_frame_is_yuv420p_matching_ffmpeg():
    h, w = 121, 81  # Odd sizes: yuv420p needs even ones.
    yy, xx = np.mgrid[0:h, 0:w]
    image = np.stack([xx * 3, yy * 2, (xx + yy)], -1).astype(np.uint8)
    frame = media.to_video_frame(image)
    assert frame.format.name == "yuv420p"
    assert (frame.width, frame.height) == (80, 120)
    reference = media.VideoFrame.from_ndarray(
        np.ascontiguousarray(image[:120, :80]), format="bgr24"
    ).reformat(format="yuv420p")
    assert (
        np.abs(
            frame.to_ndarray().astype(int) - reference.to_ndarray().astype(int)
        ).max()
        <= 2
    )


def test_video_feed_fans_out_the_newest_frame_and_stops_when_unwatched():
    import asyncio

    async def scenario():
        feed = media.VideoFeed(asyncio.get_running_loop(), "test")
        image = np.zeros((4, 6, 3), np.uint8)
        feed.push(image, 0.0)  # No tracks: nothing to do.
        assert not feed.has_viewers
        a, b = feed.create_track(), feed.create_track()
        assert feed.has_viewers
        feed.push(image, 0.0)
        feed.push(image, 0.0)  # Replaces the first: tracks never queue frames.
        await asyncio.sleep(0)
        first_a, first_b = await a.recv(), await b.recv()
        assert first_a is first_b and first_a.format.name == "yuv420p"
        feed.push(image, 0.0)
        second = await a.recv()
        assert second.pts > first_a.pts
        a.stop()
        b.stop()
        assert not feed.has_viewers
        with pytest.raises(media.MediaStreamError):
            await a.recv()

    asyncio.run(scenario())


def test_paused_tracks_get_no_frames_and_do_not_count_as_viewers():
    import asyncio

    async def scenario():
        feed = media.VideoFeed(asyncio.get_running_loop(), "test")
        image = np.zeros((4, 6, 3), np.uint8)
        a, b = feed.create_track(), feed.create_track()
        a.set_paused(True)
        assert feed.has_viewers  # b still shows it.
        feed.push(image, 0.0)
        await asyncio.sleep(0)
        assert a._frame is None and b._frame is not None
        b.set_paused(True)
        assert not feed.has_viewers
        assert not feed.wait_for_viewers(timeout=0.01)
        a.set_paused(False)
        assert feed.wait_for_viewers(timeout=0.01)
        a.stop()
        b.stop()

    asyncio.run(scenario())


def test_camera_reads_nothing_while_no_one_watches():
    import asyncio
    import threading
    import time

    class FakeImage:
        def is_compressed(self):
            return False

        image_raw = np.zeros((8, 8, 3), np.uint8)

    class FakeStream:
        def __init__(self):
            self.read = 0

        def __iter__(self):
            return self

        def __next__(self):
            self.read += 1
            time.sleep(0.005)
            return type("Frame", (), {"data": FakeImage(), "timestamp": 0.0})()

        def close(self):
            pass

    stream = FakeStream()

    class FakeClient:
        def camera_left_compressed(self, **kwargs):
            return stream

        camera_right_compressed = camera_center_compressed = camera_left_compressed

    async def scenario():
        feed = media.VideoFeed(asyncio.get_running_loop(), "overhead")
        camera = media.OverheadCamera(
            feed,
            {"left": {}, "right": {}, "center": {}},
            fps=0,
            max_dim=64,
            on_view=lambda view: None,
        )
        track = feed.create_track()
        thread = threading.Thread(target=camera._stream, args=(FakeClient(),))
        thread.start()
        await asyncio.sleep(0.1)
        assert camera.frames > 0
        track.set_paused(True)
        await asyncio.sleep(0.05)
        read = stream.read
        await asyncio.sleep(0.2)
        assert stream.read <= read + 1  # Idle: no frames fetched or decoded.
        frames = camera.frames
        track.set_paused(False)
        await asyncio.sleep(0.1)
        assert camera.frames > frames
        camera._stop.set()
        track.stop()
        thread.join(timeout=2.0)
        assert not thread.is_alive()

    asyncio.run(scenario())


def test_jpeg_size_reads_the_header():
    ok, jpeg = cv2.imencode(".jpg", np.zeros((1200, 1920, 3), np.uint8))
    assert ok
    assert media._jpeg_size(np.asarray(jpeg).ravel()) == (1200, 1920)


def test_joint_names_from_ros_and_stretch4_body():
    assert normalize_joint_positions({"joint_lift": 0.5, "wrist_pitch": -0.2}) == {
        "lift": 0.5,
        "pitch": -0.2,
    }
    arm = normalize_joint_positions(
        {"joint_arm_l0": 9, "joint_arm_l1": 0.1, "joint_arm_l2": 0.2}
    )
    assert arm["arm"] == pytest.approx(0.3)
    assert normalize_joint_positions({"arm": 0.4, "stretch_gripper": 12.0}) == {
        "arm": 0.4,
        "gripper": 12.0,
    }


# ----------------------------------------------------------------- firebase


def test_claim_local_seat_respects_an_active_seat():
    other = {"active": True, "transport": "firebase", "sessionId": "cloud"}
    assert firebase.claim_local_seat(other, "lan", 1) == (False, other)
    commit, seat = firebase.claim_local_seat(
        {"active": False, "sessionId": "cloud"}, "lan", 7
    )
    assert commit and seat == firebase.local_seat("lan", True, 7)
    assert firebase.claim_local_seat(None, "lan", 7)[0]
    # The same LAN session may claim again.
    assert firebase.claim_local_seat(firebase.local_seat("lan", True, 1), "lan", 2)[0]


def test_release_local_seat_only_releases_its_own():
    assert firebase.release_local_seat(None, "lan", 1)[0] is False
    cloud = {"active": True, "transport": "firebase", "sessionId": "lan"}
    assert firebase.release_local_seat(cloud, "lan", 1)[0] is False
    commit, seat = firebase.release_local_seat(
        firebase.local_seat("lan", True, 1), "lan", 2
    )
    assert commit and seat["active"] is False and seat["transport"] == "local"


def test_cloud_session_of():
    assert (
        firebase.cloud_session_of(
            {"active": True, "transport": "firebase", "sessionId": "s"}
        )
        == "s"
    )
    assert (
        firebase.cloud_session_of({"active": True, "sessionId": "s"}) == "s"
    )  # older operators
    assert (
        firebase.cloud_session_of(
            {"active": True, "transport": "local", "sessionId": "s"}
        )
        is None
    )
    assert firebase.cloud_session_of({"active": False, "sessionId": "s"}) is None
    assert firebase.cloud_session_of(None) is None


def test_stream_events_rebuild_the_value():
    value = firebase._apply_event(None, "put", "/", {"active": True, "sessionId": "a"})
    value = firebase._apply_event(value, "patch", "/", {"claimedAt": 5})
    assert value == {"active": True, "sessionId": "a", "claimedAt": 5}
    value = firebase._apply_event(value, "put", "/sessionId", "b")
    assert value["sessionId"] == "b"
    value = firebase._apply_event(value, "put", "/claimedAt", None)
    assert "claimedAt" not in value
    value = firebase._apply_event(value, "patch", "/nested", {"x": 1})
    assert value["nested"] == {"x": 1}
    assert firebase._apply_event(value, "put", "/", None) is None


def _seat(session_id, active=True, answer=None, nonce=None, transport="firebase"):
    seat = {"active": active, "transport": transport, "sessionId": session_id}
    if answer:
        seat["sessionDescription"] = {"type": "answer", "offerId": answer, "sdp": "v=0"}
    if nonce:
        seat["cameraInfo"] = {"hr-renegotiate": nonce}
    return seat


def test_seat_watcher_reports_seat_changes_answers_and_renegotiation():
    watcher = firebase.SeatWatcher()
    assert watcher.update(_seat("a")) == [("seat", "a")]
    assert watcher.update({**_seat("a"), "claimedAt": 5}) == []  # heartbeat
    assert watcher.update(_seat("a", answer="o1")) == [("answer", "a", "o1", "v=0")]
    assert watcher.update(_seat("a", answer="o1")) == []
    assert watcher.update(_seat("a", answer="o1", nonce="n1")) == [("renegotiate", "a")]
    assert watcher.update(_seat("a", answer="o2", nonce="n1")) == [
        ("answer", "a", "o2", "v=0")
    ]
    assert watcher.update(_seat("a", active=False)) == [("seat", None)]
    assert watcher.update(None) == []


def test_seat_watcher_ignores_what_a_new_seat_holder_left_from_before():
    watcher = firebase.SeatWatcher()
    # A tab that rejoins keeps its old answer and nonce in the seat for a moment.
    assert watcher.update(_seat("b", answer="old", nonce="old")) == [("seat", "b")]
    assert watcher.update(_seat("b", answer="new", nonce="old")) == [
        ("answer", "b", "new", "v=0")
    ]


def test_seat_watcher_ignores_lan_seats():
    watcher = firebase.SeatWatcher()
    assert watcher.update(_seat("lan", transport="local")) == []
    assert watcher.update(_seat("c")) == [("seat", "c")]
    assert watcher.update(_seat("lan", transport="local")) == [("seat", None)]


# ------------------------------------------------------------ serialisation


def test_dumps_is_compact_and_browser_safe():
    text = dumps(
        {
            "a": float("nan"),
            "b": np.float32(1.5),
            "c": np.arange(3),
            "d": [float("-inf")],
        }
    )
    assert json.loads(text) == {"a": None, "b": 1.5, "c": [0, 1, 2], "d": [None]}
    assert " " not in dumps({"x": [1, 2]})


# -------------------------------------------------------------------- webrtc


def test_nearby_operators_skip_stun():
    from stretch4_web_teleop_server.webrtc import is_nearby

    for address in (
        "127.0.0.1",
        "::1",
        "192.168.1.20",
        "10.0.0.5",
        "100.111.29.48",  # Tailscale
        "::ffff:100.111.29.48",
        "::ffff:127.0.0.1",
        "fe80::1%eth0",
        None,
    ):
        assert is_nearby(address), address
    for address in ("23.113.219.217", "8.8.8.8", "2001:4860::8888", "not an ip"):
        assert not is_nearby(address), address


def test_ice_gathering_limit_is_applied_once():
    import aioice.ice

    from stretch4_web_teleop_server.webrtc import limit_ice_gathering

    original = aioice.ice.Connection.get_component_candidates
    try:
        limit_ice_gathering(1.5)
        limited = aioice.ice.Connection.get_component_candidates
        limit_ice_gathering(1.0)
        assert aioice.ice.Connection.get_component_candidates is limited
    finally:
        aioice.ice.Connection.get_component_candidates = original
