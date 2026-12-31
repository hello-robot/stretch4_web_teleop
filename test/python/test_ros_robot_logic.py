"""Tests for the ROS-free logic behind RosRobot. Runs without ROS sourced."""

import json
import math
import pathlib
import sys

import pytest

# The package's __init__ imports nothing from ROS, so this runs without ROS sourced.
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from stretch4_web_teleop_server import ros_robot_logic as logic  # noqa: E402


def quaternion(yaw):
    return {"x": 0.0, "y": 0.0, "z": math.sin(yaw / 2), "w": math.cos(yaw / 2)}


def transform(x, y, yaw=0.0):
    return {"translation": {"x": x, "y": y, "z": 0.0}, "rotation": quaternion(yaw)}


# ------------------------------------------------------------------ helpers


def test_sanitize_json_replaces_non_finite():
    value = {"a": float("nan"), "b": [1.0, float("inf")], "c": {"d": 2}}
    assert logic.sanitize_json(value) == {"a": None, "b": [1.0, None], "c": {"d": 2}}
    json.dumps(logic.sanitize_json(value), allow_nan=False)


def test_split_seconds_carries_rounding():
    assert logic.split_seconds(1.5) == (1, 500_000_000)
    assert logic.split_seconds(1.9999999999) == (2, 0)


def test_yaw_from_quaternion():
    assert logic.yaw_from_quaternion(quaternion(0.7)) == pytest.approx(0.7)


def test_battery_charging_statuses():
    assert logic.is_battery_charging(1)
    assert logic.is_battery_charging(3)
    assert not logic.is_battery_charging(2)


def test_parse_tool_metadata_defaults():
    assert logic.parse_tool_metadata("", None) == {
        "name": "unknown",
        "isActuated": True,
    }
    assert logic.parse_tool_metadata("eoa_wrist_dw4_tool_sg4", False) == {
        "name": "eoa_wrist_dw4_tool_sg4",
        "isActuated": False,
    }


# --------------------------------------------------------------- nav plan


def test_thin_nav_plan_drops_close_points_and_keeps_last():
    points = [(0.0, 0.0), (0.01, 0.0), (0.06, 0.0), (0.061, 0.0)]
    assert logic.thin_nav_plan(points) == [0.0, 0.0, 0.06, 0.0, 0.06, 0.0]


def test_thin_nav_plan_caps_point_count():
    points = [(i * 0.1, 0.0) for i in range(1000)]
    flat = logic.thin_nav_plan(points)
    assert len(flat) // 2 <= logic.NAV_PLAN_MAX_POINTS + 1
    assert flat[-2:] == [99.9, 0.0]


def test_thin_nav_plan_empty():
    assert logic.thin_nav_plan([]) == []


# ------------------------------------------------------------ occupancy grid


def test_chunk_occupancy_grid_splits_at_50000():
    data = list(range(120001))
    messages = logic.chunk_occupancy_grid({"frame_id": "map"}, {"width": 1}, data)
    assert [len(m["message"]["data"]) for m in messages] == [50000, 50000, 20001]
    assert all(m["type"] == "occupancyGrid" for m in messages)
    assert sum((m["message"]["data"] for m in messages), []) == data


# ---------------------------------------------------------------- amcl pose


def test_amcl_throttle_interval_motion_and_heartbeat():
    throttle = logic.AmclPoseThrottle()
    assert throttle.should_send(transform(0, 0), 1000)
    assert not throttle.should_send(transform(1, 0), 1200)  # under 500 ms
    assert not throttle.should_send(
        transform(0.001, 0), 1600
    )  # barely moved, no heartbeat yet
    assert throttle.should_send(transform(0.05, 0), 1700)  # moved 5 cm
    assert not throttle.should_send(transform(0.05, 0, 0.01), 2300)  # small turn
    assert throttle.should_send(transform(0.05, 0, 0.05), 2300)  # turned 0.05 rad
    assert throttle.should_send(transform(0.05, 0, 0.05), 3301)  # heartbeat
    throttle.reset()
    assert throttle.should_send(transform(0.05, 0, 0.05), 3302)


def test_transform_changed_thresholds():
    assert logic.transform_changed(None, transform(0, 0))
    assert not logic.transform_changed(transform(0, 0), transform(0.0005, 0))
    assert logic.transform_changed(transform(0, 0), transform(0.01, 0))
    assert logic.transform_changed(transform(0, 0), transform(0, 0, 0.01))


# --------------------------------------------------------------- diagnostics


def test_lease_status():
    assert logic.parse_lease_status([("lease_holder", "ros2_driver")]) == (
        "ros2_driver",
        True,
    )
    assert logic.parse_lease_status(
        [("lease_holder", "client_x"), ("lease_expired", "True")]
    ) == ("client_x", True)
    assert logic.parse_lease_status(
        [("lease_holder", "client_x"), ("lease_expired", "false")]
    ) == ("client_x", False)
    assert logic.parse_lease_status([]) == ("none", False)


def test_localization_status():
    assert logic.parse_localization_status(
        [("verdict", "good"), ("trigger", "service")]
    ) == {
        "verdict": "good",
        "trigger": "service",
    }
    assert logic.parse_localization_status([("verdict", "weird")]) == {
        "verdict": "unknown",
        "trigger": "",
    }


def test_diagnostics_limits_and_collisions_with_aliases():
    ev = logic.JointStateEvaluator()
    joint, pair = ev.set_diagnostic(
        "at_limit", "arm_joint", "{'neg': False, 'pos': True}"
    )
    assert (joint, pair) == ("arm_joint", (True, False))
    assert ev.diag_limits["wrist_extension"] == (True, False)
    joint, pair = ev.set_diagnostic(
        "in_collision", "stretch_gripper_joint", '{"neg": 1, "pos": 0}'
    )
    assert (joint, pair) == ("gripper_joint", (True, False))


def test_joint_values_sum_arm_links_and_resolve_gripper():
    ev = logic.JointStateEvaluator()
    ev.set_joint_state(
        [
            "arm_l1_joint",
            "arm_l2_joint",
            "arm_l3_joint",
            "arm_l4_joint",
            "stretch_gripper_joint",
            "lift_joint",
        ],
        [0.1, 0.1, 0.1, 0.1, 0.3, 0.5],
    )
    assert ev.get_joint_value("arm_joint") == pytest.approx(0.4)
    assert ev.get_joint_value("wrist_extension") == pytest.approx(0.4)
    assert ev.get_joint_value("gripper_joint") == 0.3
    assert ev.get_joint_value("translate_mobile_base") == 0.0
    assert ev.get_joint_value("missing") is None


def test_evaluate_builds_valid_joint_state():
    ev = logic.JointStateEvaluator()
    ev.set_joint_state(["lift_joint", "arm_joint"], [0.5, float("nan")])
    ev.sim_limits["lift_joint"] = (0.0, 0.4)
    ev.set_diagnostic("in_collision", "lift_joint", "{'neg': True, 'pos': False}")
    pose, limits, collisions = ev.evaluate()
    assert pose == {"lift_joint": 0.5, "arm_joint": None}
    assert limits == {"lift_joint": [True, False]}
    assert collisions["lift_joint"] == [True, False]
    assert collisions["wrist_extension"] == [False, False]


# ---------------------------------------------------------- joint velocities


def test_joint_velocity_table_follows_max_ee_speed():
    table = logic.JointVelocityTable()
    assert table.velocities["lift_joint"] == pytest.approx(0.15 / 2.0)
    wrist = min(0.15 / (2 * 0.0608), 0.15 / (2 * 0.1065))
    assert table.velocities["wrist_roll_joint"] == pytest.approx(wrist)
    assert table.playback_velocity("arm_l2_joint") == pytest.approx(0.075 * 1.25)
    assert table.playback_velocity("gripper_aperture") == pytest.approx(0.075 * 1.25)
    assert table.playback_velocity("unknown_joint") == pytest.approx(0.1 * 1.25)
    assert not table.set_max_ee_speed(0)
    assert not table.set_max_ee_speed(float("nan"))
    assert not table.set_max_ee_speed(0.15)
    assert table.set_max_ee_speed(0.3)
    assert table.velocities["lift_joint"] == pytest.approx(0.15)


# ---------------------------------------------------------------- DrinkLock


def test_drink_lock_filters():
    pose = {"lift_joint": 0.5, "wrist_yaw_joint": 1.0, "gripper_joint": 0.1}
    assert logic.filter_pose_for_drink_lock(pose) == {"lift_joint": 0.5}
    assert logic.filter_poses_for_drink_lock([pose, {"wrist_roll_joint": 0.2}]) == [
        {"lift_joint": 0.5}
    ]
    assert logic.is_drink_lock_blocked_joint("wrist_pitch")
    assert not logic.is_drink_lock_blocked_joint("lift_joint")


# ---------------------------------------------------------------- pose goals


def make_evaluator():
    ev = logic.JointStateEvaluator()
    ev.set_joint_state(
        ["lift_joint", "arm_joint", "stretch_gripper_joint"], [0.5, 0.1, 0.0]
    )
    return ev


def test_make_pose_goal_times_by_slowest_joint_and_renames_gripper():
    ev, table = make_evaluator(), logic.JointVelocityTable()
    spec = logic.make_pose_goal(
        {"lift_joint": 0.8, "gripper_joint": 0.2}, ev, table, 0.5
    )
    assert spec.joint_names == ["lift_joint", "stretch_gripper_joint"]
    point = spec.points[0]
    assert point.positions == [0.8, 0.2]
    expected = max(
        0.5,
        0.3 / table.playback_velocity("lift_joint"),
        0.2 / table.playback_velocity("gripper_joint"),
    )
    assert point.sec + point.nanosec / 1e9 == pytest.approx(expected)
    assert len(point.velocities) == 2


def test_make_pose_goal_drink_lock_and_empty():
    ev, table = make_evaluator(), logic.JointVelocityTable()
    spec = logic.make_pose_goal(
        {"lift_joint": 0.6, "wrist_yaw_joint": 1.0}, ev, table, drink_locked=True
    )
    assert spec.joint_names == ["lift_joint"]
    with pytest.raises(ValueError):
        logic.make_pose_goal({"wrist_yaw_joint": 1.0}, ev, table, drink_locked=True)


def test_make_pose_goals_cumulative_and_fills_missing_joints():
    ev, table = make_evaluator(), logic.JointVelocityTable()
    spec = logic.make_pose_goals(
        [{"lift_joint": 0.5, "arm_joint": 0.1}, {"lift_joint": 0.9}], ev, table, 1.5
    )
    assert spec.joint_names == ["lift_joint", "arm_joint"]
    assert spec.points[0].positions == [0.5, 0.1]
    assert spec.points[1].positions == [0.9, 0.1]
    first = spec.points[0].sec + spec.points[0].nanosec / 1e9
    assert first == pytest.approx(1.5)
    second = max(1.5, 0.4 / table.playback_velocity("lift_joint"))
    assert spec.duration_s == pytest.approx(1.5 + second)


def test_is_already_at_pose():
    ev = make_evaluator()
    assert logic.is_already_at_pose({"lift_joint": 0.505}, ev)
    assert not logic.is_already_at_pose({"lift_joint": 0.6}, ev)
    assert not logic.is_already_at_pose({"missing": 0.0}, ev)
    assert not logic.is_already_at_pose(
        {"lift_joint": 0.5}, logic.JointStateEvaluator()
    )


# ----------------------------------------------------------- action statuses


def nav_tracker():
    return logic.TrackedGoalStatus("exec", "cancel", "ok", "fail", "error")


def states(events):
    return [state["state"] for kind, state in events if kind == "state"]


def test_tracked_status_ignores_stale_success_until_active():
    tracker = nav_tracker()
    tracker.begin()
    assert (
        tracker.process([logic.STATUS_SUCCEEDED]) == []
    )  # stale pile from earlier goals
    assert states(
        tracker.process([logic.STATUS_SUCCEEDED, logic.STATUS_EXECUTING])
    ) == ["exec"]
    assert tracker.process([logic.STATUS_SUCCEEDED, logic.STATUS_EXECUTING]) == []
    events = tracker.process([logic.STATUS_SUCCEEDED, logic.STATUS_SUCCEEDED])
    assert states(events) == ["ok"]
    assert ("terminal", None) in events
    assert tracker.process([logic.STATUS_SUCCEEDED, logic.STATUS_SUCCEEDED]) == []


def test_tracked_status_new_terminal_entry_counts_without_executing():
    tracker = nav_tracker()
    tracker.begin()
    tracker.process([logic.STATUS_SUCCEEDED])
    assert states(tracker.process([logic.STATUS_SUCCEEDED, logic.STATUS_ABORTED])) == [
        "fail"
    ]


def test_tracked_status_reattaches_on_reload():
    tracker = nav_tracker()
    events = tracker.process([logic.STATUS_EXECUTING])
    assert events[0] == ("start_active", None)
    assert states(events) == ["exec"]
    assert tracker.watching


def test_tracked_status_not_watching_ignores_terminal():
    tracker = nav_tracker()
    assert tracker.process([logic.STATUS_CANCELED]) == []


def test_tracked_status_cancel_alert_type():
    tracker = logic.TrackedGoalStatus(
        "docking", "canceled", "succeeded", "aborted", "warning"
    )
    tracker.begin()
    tracker.process([logic.STATUS_EXECUTING])
    events = tracker.process([logic.STATUS_CANCELED])
    assert ("state", {"state": "canceled", "alert_type": "warning"}) in events


def test_generic_status_state():
    assert logic.generic_status_state(logic.STATUS_EXECUTING, "e", "c", "s", "f") == {
        "state": "e",
        "alert_type": "info",
    }
    assert logic.generic_status_state(logic.STATUS_ABORTED, "e", "c", "s", "f") == {
        "state": "f",
        "alert_type": "error",
    }
    assert logic.generic_status_state(logic.STATUS_ACCEPTED, "e", "c", "s", "f") is None


def test_action_state_detail():
    assert logic.action_state("Undocking", "info", "later") == {
        "state": "Undocking",
        "alert_type": "info",
        "detail": "later",
    }


# --------------------------------------------------------- collision monitor


def test_classify_cmd_vel_output():
    assert logic.classify_cmd_vel_output("base", 0, 0, 0, False) == "blocked"
    assert logic.classify_cmd_vel_output("base", 0.1, 0, 0, True) == "slowed"
    assert logic.classify_cmd_vel_output("base", 0.1, 0, 0, False) == "clear"
    assert logic.classify_cmd_vel_output("task", 0, 0, 0, False) == "clear"
    assert logic.classify_cmd_vel_output("task", 0, 0, 0, True) == "blocked"
    assert logic.classify_cmd_vel_output("task", 0, 0, 0.2, True) == "slowed"


# ------------------------------------------------------------ camera clicks


def test_overhead_point_to_camera_rotations_and_crop():
    view = {
        "camera": "right",
        "width": 1920,
        "height": 1200,
        "crop": {"x_min": 50, "x_max": 1895, "y_min": 250, "y_max": 1050},
        "rotate": "ROTATE_90_CLOCKWISE",
    }
    p = logic.overhead_point_to_camera({"u": 0.5, "v": 0.5}, view)
    assert p["u"] == pytest.approx((50 + 0.5 * 1845) / 1920)
    assert p["v"] == pytest.approx((250 + 0.5 * 800) / 1200)
    p = logic.overhead_point_to_camera({"u": 0.0, "v": 0.0}, {**view, "crop": None})
    assert (p["u"], p["v"]) == (0.0, 1.0)
    p = logic.overhead_point_to_camera(
        {"u": 0.2, "v": 0.3},
        {**view, "crop": None, "rotate": "ROTATE_90_COUNTERCLOCKWISE"},
    )
    assert (p["u"], p["v"]) == pytest.approx((0.7, 0.2))
    p = logic.overhead_point_to_camera(
        {"u": 0.2, "v": 0.3}, {**view, "crop": None, "rotate": "ROTATE_180"}
    )
    assert (p["u"], p["v"]) == pytest.approx((0.8, 0.7))
    padded = {
        **view,
        "rotate": None,
        "crop": {"x_min": -100, "x_max": 1920, "y_min": 0, "y_max": 1200},
    }
    assert logic.overhead_point_to_camera({"u": 0.0, "v": 0.5}, padded) is None


def test_describe_error_and_estimate():
    assert logic.describe_error(0.031) == "±3 cm"
    assert logic.describe_error(0.001) == "±1 cm"
    assert logic.describe_estimate(1.23, 0.025) == "±3 cm at 1.2 m"


def test_pregrasp_failure_message():
    assert (
        logic.pregrasp_failure_message(False, None, True)
        == "already moving to an object"
    )
    assert logic.pregrasp_failure_message(True, "no path", False) == "no path"
    assert logic.pregrasp_failure_message(True, "", False) == "failed"
