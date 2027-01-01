"""ROS-free logic behind RosRobot.

Everything here is a pure function or a small state holder with no rclpy import, so it can be
tested without a ROS installation. The behaviour follows what the robot page (formerly
src/pages/robot/tsx/robot.tsx and index.tsx) did, and the shared helpers it used from
src/shared/util.tsx, src/shared/drinkLock.ts and src/shared/cameraClick.ts.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any, Iterable, Optional

# ---------------------------------------------------------------- constants

# action_msgs/msg/GoalStatus values.
STATUS_UNKNOWN = 0
STATUS_ACCEPTED = 1
STATUS_EXECUTING = 2
STATUS_CANCELING = 3
STATUS_SUCCEEDED = 4
STATUS_CANCELED = 5
STATUS_ABORTED = 6
TERMINAL_STATUSES = (STATUS_SUCCEEDED, STATUS_CANCELED, STATUS_ABORTED)
ACTIVE_STATUSES = (STATUS_ACCEPTED, STATUS_EXECUTING, STATUS_CANCELING)

# Playback / pose goal states the operator's movement recorder expects.
MOVEMENT_EXECUTING = "movement executing!"
MOVEMENT_SUCCESS = "movement successful!"
MOVEMENT_CANCEL = "movement canceled!"
MOVEMENT_FAIL = "movement failed!"

NAV_EXECUTING = "Navigation executing!"
NAV_CANCELED = "Navigation canceled!"
NAV_SUCCEEDED = "Navigation succeeded!"
NAV_FAILED = "Navigation failed!"

# What to tell the operator for each nav2_msgs/action/DockRobot feedback state.
# State 0 covers stowing the arm before the robot moves.
DOCK_PROGRESS_TEXT: dict[int, str] = {
    0: "getting ready",
    1: "navigating to the dock",  # NAV_TO_STAGING_POSE
    2: "navigating to the dock",  # INITIAL_PERCEPTION: still driving, now looking
    3: "docking",  # CONTROLLING
    4: "docking",  # WAIT_FOR_CHARGE
    5: "lost the dock, navigating back",  # RETRY
}
# nav2_msgs/action/DockRobot result code FAILED_TO_DETECT_DOCK.
DOCK_NOT_DETECTED_ERROR_CODE = 904

NAV_PLAN_MIN_SPACING_M = 0.05
NAV_PLAN_MAX_POINTS = 400

OCCUPANCY_GRID_CHUNK = 50000

AMCL_POSE_MIN_INTERVAL_MS = 500
AMCL_POSE_HEARTBEAT_MS = 1000
AMCL_POSE_MIN_TRANSLATION_M = 0.02
AMCL_POSE_MIN_YAW_RAD = 0.03

# Republish period for continuous joint velocity commands, in ms. Matches the JointJog duration.
JOINT_VELOCITY_HEARTBEAT_MS = 50

EE_VELOCITY_LIMITER_NODE = "ee_velocity_safety_filter"
DEFAULT_MAX_EE_SPEED = 0.15
PROFILE_SCALE_FAST = 2.0
MOVE_TO_POSE_PLAYBACK_GAIN = 1.25

# Tool-frame linear speed each joint produces per unit of its own velocity (see util.tsx).
TOOL_SPEED_PER_UNIT: dict[str, float] = {
    "lift_joint": 1.0,
    "arm_joint": 1.0,
    "translate_mobile_base": 1.0,
    "rotate_mobile_base": 0.2862,
    "wrist_yaw_joint": 0.1065,
    "wrist_pitch_joint": 0.0608,
}
UNLIMITED_JOINT_VELOCITIES: dict[str, float] = {"gripper_joint": 0.075}

MAX_PICK_ERROR = 0.05

DRINK_LOCK_BLOCKED_JOINTS = frozenset(
    {
        "wrist_yaw_joint",
        "wrist_pitch_joint",
        "wrist_roll_joint",
        "gripper_joint",
        "stretch_gripper_joint",
        "gripper_aperture",
        "wrist_yaw",
        "wrist_pitch",
        "wrist_roll",
    }
)
DRINK_LOCK_STOP_JOINTS = (
    "wrist_yaw_joint",
    "wrist_pitch_joint",
    "wrist_roll_joint",
    "gripper_joint",
)

GRIPPER_JOINT_ALIASES = ("gripper_joint", "stretch_gripper_joint", "gripper_aperture")
ARM_LINK_JOINTS = ("arm_l1_joint", "arm_l2_joint", "arm_l3_joint", "arm_l4_joint")
FLOATING_BASE_JOINTS = ("translate_mobile_base", "rotate_mobile_base")


# ------------------------------------------------------------------ helpers


def finite_or_none(value: Any) -> Optional[float]:
    """Return value as a float, or None if it is missing, NaN or infinite.

    JSON has no NaN; the robot page's JSON.stringify turned those into null.
    """
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def sanitize_json(value: Any) -> Any:
    """Recursively replace non-finite floats with None so the value is valid JSON."""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {k: sanitize_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [sanitize_json(v) for v in value]
    return value


def split_seconds(seconds: float) -> tuple[int, int]:
    """Split a duration in seconds into (sec, nanosec), carrying a rounded-up nanosecond."""
    secs = int(math.floor(seconds))
    nsecs = int(round((seconds - secs) * 1e9))
    if nsecs >= 1_000_000_000:
        secs += 1
        nsecs = 0
    return secs, nsecs


def yaw_from_quaternion(rotation: dict) -> float:
    """Yaw (rad) of a quaternion given as a dict with x, y, z, w."""
    x, y, z, w = (float(rotation.get(k, 0.0)) for k in ("x", "y", "z", "w"))
    siny_cosp = 2 * (w * z + x * y)
    cosy_cosp = 1 - 2 * (y * y + z * z)
    return math.atan2(siny_cosp, cosy_cosp)


def is_battery_charging(power_supply_status: int) -> bool:
    """Whether a sensor_msgs/BatteryState power_supply_status means the robot is on a charger."""
    return power_supply_status in (1, 3)


def parse_tool_metadata(
    tool_name: Optional[str], is_actuated: Optional[bool] = None
) -> dict:
    """Port of parseToolMetadata from util.tsx."""
    return {
        "name": tool_name or "unknown",
        "isActuated": True if is_actuated is None else bool(is_actuated),
    }


def thin_nav_plan(points: Iterable[tuple[float, float]]) -> list[float]:
    """Reduce a path to flat [x0, y0, x1, y1, ...] at cm precision.

    Drops points closer than NAV_PLAN_MIN_SPACING_M to the last kept one and evenly thins to at
    most NAV_PLAN_MAX_POINTS. The last pose is always kept so the line reaches the goal.

    Args:
        points: (x, y) map-frame positions of the path's poses, in order.

    Returns:
        The flat list of rounded coordinates.
    """
    poses = list(points)
    kept: list[tuple[float, float]] = []
    for i, (x, y) in enumerate(poses):
        is_last = i == len(poses) - 1
        if (
            not kept
            or is_last
            or math.hypot(x - kept[-1][0], y - kept[-1][1]) >= NAV_PLAN_MIN_SPACING_M
        ):
            kept.append((x, y))
    stride = math.ceil(len(kept) / NAV_PLAN_MAX_POINTS) or 1
    flat: list[float] = []
    for i, (x, y) in enumerate(kept):
        if i % stride == 0 or i == len(kept) - 1:
            flat.extend((_round_cm(x), _round_cm(y)))
    return flat


def _round_cm(value: float) -> float:
    # Math.round rounds halves up; Python's round() rounds halves to even.
    return math.floor(value * 100 + 0.5) / 100


def chunk_occupancy_grid(
    header: dict, info: dict, data: list, chunk_size: int = OCCUPANCY_GRID_CHUNK
) -> list[dict]:
    """Split an occupancy grid into the occupancyGrid messages the operator reassembles."""
    messages = []
    for start in range(0, len(data), chunk_size):
        messages.append(
            {
                "type": "occupancyGrid",
                "message": {
                    "header": header,
                    "info": info,
                    "data": list(data[start : start + chunk_size]),
                },
            }
        )
    return messages


class AmclPoseThrottle:
    """Keeps amclPose to ~2 Hz while moving and a 1 Hz heartbeat while still."""

    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        """Forget what was last sent, so the next pose goes out."""
        self._last_sent_at_ms: float = 0.0
        self._last_sent: Optional[dict] = None

    def _moved_enough(self, transform: dict) -> bool:
        last = self._last_sent
        if last is None:
            return True
        dx = transform["translation"]["x"] - last["translation"]["x"]
        dy = transform["translation"]["y"] - last["translation"]["y"]
        dyaw = abs(
            yaw_from_quaternion(transform["rotation"])
            - yaw_from_quaternion(last["rotation"])
        )
        if dyaw > math.pi:
            dyaw = 2 * math.pi - dyaw
        return (
            math.hypot(dx, dy) >= AMCL_POSE_MIN_TRANSLATION_M
            or dyaw >= AMCL_POSE_MIN_YAW_RAD
        )

    def should_send(self, transform: dict, now_ms: float) -> bool:
        """Whether to forward this transform now; records it as sent when True."""
        elapsed = now_ms - self._last_sent_at_ms
        if elapsed < AMCL_POSE_MIN_INTERVAL_MS:
            return False
        if (
            self._last_sent is not None
            and not self._moved_enough(transform)
            and elapsed < AMCL_POSE_HEARTBEAT_MS
        ):
            return False
        self._last_sent_at_ms = now_ms
        self._last_sent = transform
        return True


def transform_changed(
    a: Optional[dict], b: dict, trans_thres: float = 0.001, angular_thres: float = 0.001
) -> bool:
    """TFClient-style change test: translation or rotation moved beyond a threshold."""
    if a is None:
        return True
    dt = math.dist(
        (a["translation"]["x"], a["translation"]["y"], a["translation"]["z"]),
        (b["translation"]["x"], b["translation"]["y"], b["translation"]["z"]),
    )
    qa, qb = a["rotation"], b["rotation"]
    dot = abs(sum(float(qa[k]) * float(qb[k]) for k in ("x", "y", "z", "w")))
    angle = 2 * math.acos(min(1.0, dot))
    return dt > trans_thres or angle > angular_thres


# ------------------------------------------------------------- diagnostics

_POS_RE = re.compile(r"['\"]pos['\"]\s*:\s*(True|1)", re.IGNORECASE)
_NEG_RE = re.compile(r"['\"]neg['\"]\s*:\s*(True|1)", re.IGNORECASE)


def normalize_diag_joint_name(raw_key: str) -> str:
    """Diagnostics name the gripper three ways; the interface knows it as gripper_joint."""
    return "gripper_joint" if raw_key in GRIPPER_JOINT_ALIASES else raw_key


def parse_neg_pos(value: str) -> tuple[bool, bool]:
    """Parse a diagnostics value such as "{'neg': False, 'pos': True}" into (is_neg, is_pos)."""
    return bool(_NEG_RE.search(value or "")), bool(_POS_RE.search(value or ""))


def parse_lease_status(values: list[tuple[str, str]]) -> tuple[str, bool]:
    """Read /server_lease_holder key/values into (holder, is_driver_holding)."""
    holder = "none"
    expired = False
    for key, value in values:
        if key == "lease_holder":
            holder = value
        elif key == "lease_expired":
            expired = value.lower() == "true"
    return holder, holder == "ros2_driver" or expired


def parse_localization_status(values: list[tuple[str, str]]) -> dict:
    """Read a /localization/status DiagnosticStatus into the operator's LocalizationStatus."""
    kv = dict(values)
    verdict = kv.get("verdict")
    return {
        "verdict": verdict if verdict in ("good", "unsure", "bad") else "unknown",
        "trigger": kv.get("trigger", ""),
    }


@dataclass
class JointStateEvaluator:
    """Joint values, limits and collisions, as the robot page computed them for validJointState."""

    names: list[str] = field(default_factory=list)
    positions: list[float] = field(default_factory=list)
    # Simulation only: [lower, upper] from /joint_limits.
    sim_limits: dict[str, tuple[float, float]] = field(default_factory=dict)
    # [withinLower, withinUpper] from /joint_states_diagnostics at_limit.
    diag_limits: dict[str, tuple[bool, bool]] = field(default_factory=dict)
    # [inCollisionNeg, inCollisionPos] from /joint_states_diagnostics in_collision.
    diag_collision: dict[str, tuple[bool, bool]] = field(default_factory=dict)

    @property
    def has_state(self) -> bool:
        return bool(self.names)

    def set_joint_state(self, names: list[str], positions: list[float]) -> None:
        self.names = list(names)
        self.positions = list(positions)

    def _position_of(self, name: str) -> Optional[float]:
        try:
            idx = self.names.index(name)
        except ValueError:
            return None
        return self.positions[idx] if idx < len(self.positions) else None

    def get_joint_value(self, joint: str) -> Optional[float]:
        """Port of Robot.getJointValue: sums arm links, resolves gripper aliases, fakes base joints."""
        if joint in FLOATING_BASE_JOINTS:
            return 0.0
        if joint in ("arm_joint", "wrist_extension"):
            found = [self._position_of(link) for link in ARM_LINK_JOINTS]
            found = [v for v in found if v is not None]
            if found:
                return float(sum(found))
            value = self._position_of(joint)
            if value is not None:
                return value
            return self._position_of(
                "wrist_extension" if joint == "arm_joint" else "arm_joint"
            )
        if joint == "gripper_joint":
            for name in GRIPPER_JOINT_ALIASES:
                value = self._position_of(name)
                if value is not None:
                    return value
        return self._position_of(joint)

    def set_diagnostic(
        self, kind: str, raw_key: str, value: str
    ) -> tuple[str, tuple[bool, bool]]:
        """Record one at_limit or in_collision entry. Returns (joint, recorded pair)."""
        joint = normalize_diag_joint_name(raw_key)
        is_neg, is_pos = parse_neg_pos(value)
        if kind == "at_limit":
            pair = (not is_neg, not is_pos)
            target = self.diag_limits
        else:
            pair = (is_neg, is_pos)
            target = self.diag_collision
        target[joint] = pair
        # The driver says arm_joint, while parts of the interface ask for wrist_extension.
        if joint == "arm_joint":
            target["wrist_extension"] = pair
        if joint == "wrist_extension":
            target["arm_joint"] = pair
        return joint, pair

    @staticmethod
    def _alias(joint: str) -> Optional[str]:
        return {"arm_joint": "wrist_extension", "wrist_extension": "arm_joint"}.get(
            joint
        )

    def in_joint_limits(self, joint: str) -> Optional[list[bool]]:
        if joint in self.diag_limits:
            return list(self.diag_limits[joint])
        alias = self._alias(joint)
        if alias and alias in self.diag_limits:
            return list(self.diag_limits[alias])
        limits = self.sim_limits.get(joint)
        if not limits:
            return None
        value = self.get_joint_value(joint)
        if value is None or not math.isfinite(value):
            # Comparisons with undefined/NaN are false in JS.
            return [False, False]
        return [value >= limits[0], value <= limits[1]]

    def in_collision(self, joint: str) -> list[bool]:
        if joint in self.diag_collision:
            return list(self.diag_collision[joint])
        alias = self._alias(joint)
        if alias and alias in self.diag_collision:
            return list(self.diag_collision[alias])
        return [False, False]

    def evaluate(self) -> tuple[dict, dict, dict]:
        """Build (robotPose, jointsInLimits, jointsInCollision) for a validJointState message."""
        robot_pose: dict[str, Optional[float]] = {}
        for name, position in zip(self.names, self.positions):
            if name:
                robot_pose[name] = finite_or_none(position)
        arm = self.get_joint_value("arm_joint")
        if arm is not None:
            robot_pose["arm_joint"] = finite_or_none(arm)
        in_limits: dict[str, list[bool]] = {}
        in_collision: dict[str, list[bool]] = {}
        joints = list(dict.fromkeys([*self.names, "arm_joint", "wrist_extension"]))
        for joint in joints:
            if not joint:
                continue
            limits = self.in_joint_limits(joint)
            if limits is not None:
                in_limits[joint] = limits
            in_collision[joint] = self.in_collision(joint)
        return robot_pose, in_limits, in_collision


# --------------------------------------------------------- joint velocities


class JointVelocityTable:
    """Playback joint velocities derived from the velocity limiter's max_ee_speed (util.tsx)."""

    def __init__(self, max_ee_speed: float = DEFAULT_MAX_EE_SPEED) -> None:
        self.max_ee_speed = max_ee_speed
        self.velocities: dict[str, float] = {}
        self._rebuild()

    def _rebuild(self) -> None:
        limited = {
            joint: self.max_ee_speed / (PROFILE_SCALE_FAST * per_unit)
            for joint, per_unit in TOOL_SPEED_PER_UNIT.items()
        }
        wrist = min(limited["wrist_pitch_joint"], limited["wrist_yaw_joint"])
        self.velocities = {
            **UNLIMITED_JOINT_VELOCITIES,
            **limited,
            "wrist_roll_joint": wrist,
            "wrist_pitch_joint": wrist,
            "wrist_yaw_joint": wrist,
        }

    def set_max_ee_speed(self, speed: Any) -> bool:
        """Adopt a new ceiling. Returns True if it changed (non-finite or non-positive is ignored)."""
        value = finite_or_none(speed) if not isinstance(speed, bool) else None
        if value is None or value <= 0 or value == self.max_ee_speed:
            return False
        self.max_ee_speed = value
        self._rebuild()
        return True

    def playback_velocity(self, joint: str) -> float:
        """Port of getPlaybackJointVelocity."""
        resolved = joint
        if joint in ("stretch_gripper_joint", "gripper_aperture"):
            resolved = "gripper_joint"
        elif joint in ("wrist_extension", "arm_l0_joint", *ARM_LINK_JOINTS):
            resolved = "arm_joint"
        velocity = self.velocities.get(resolved) or self.velocities.get(joint)
        return (velocity or 0.1) * MOVE_TO_POSE_PLAYBACK_GAIN

    def playback_velocities(self, joints: list[str]) -> list[float]:
        return [self.playback_velocity(j) for j in joints]


# ---------------------------------------------------------------- DrinkLock


def is_drink_lock_blocked_joint(joint: str) -> bool:
    return joint in DRINK_LOCK_BLOCKED_JOINTS


def filter_pose_for_drink_lock(pose: dict) -> dict:
    return {
        k: v
        for k, v in pose.items()
        if not is_drink_lock_blocked_joint(k) and v is not None
    }


def filter_poses_for_drink_lock(poses: list[dict]) -> list[dict]:
    return [p for p in (filter_pose_for_drink_lock(pose) for pose in poses) if p]


# ------------------------------------------------------------- pose goals


@dataclass
class TrajectoryPointSpec:
    positions: list[float]
    velocities: list[float]
    sec: int
    nanosec: int


@dataclass
class TrajectorySpec:
    joint_names: list[str]
    points: list[TrajectoryPointSpec]

    @property
    def duration_s(self) -> float:
        if not self.points:
            return 0.0
        last = self.points[-1]
        return last.sec + last.nanosec / 1e9


def _resolve_gripper_target(joint: str, state_names: list[str]) -> str:
    if joint == "gripper_joint":
        if "stretch_gripper_joint" in state_names:
            return "stretch_gripper_joint"
        if "gripper_aperture" in state_names:
            return "gripper_aperture"
    return joint


def make_pose_goal(
    pose: dict,
    evaluator: JointStateEvaluator,
    velocities: JointVelocityTable,
    min_duration: float = 0.5,
    drink_locked: bool = False,
) -> TrajectorySpec:
    """Port of Robot.makePoseGoal: one point, timed by the slowest joint at playback speed."""
    safe_pose = filter_pose_for_drink_lock(pose) if drink_locked else dict(pose)
    if not safe_pose:
        raise ValueError("Pose object cannot be empty")
    max_duration = min_duration
    names: list[str] = []
    positions: list[float] = []
    for joint, target in safe_pose.items():
        current = evaluator.get_joint_value(joint)
        if current is not None and math.isfinite(current) and target is not None:
            limit = velocities.playback_velocity(joint)
            if limit > 0:
                duration = abs(float(target) - current) / limit
                if math.isfinite(duration) and duration > max_duration:
                    max_duration = duration
        names.append(_resolve_gripper_target(joint, evaluator.names))
        positions.append(float(target))
    secs, nsecs = split_seconds(max_duration)
    return TrajectorySpec(
        joint_names=names,
        points=[
            TrajectoryPointSpec(
                positions, velocities.playback_velocities(names), secs, nsecs
            )
        ],
    )


def make_pose_goals(
    poses: list[dict],
    evaluator: JointStateEvaluator,
    velocities: JointVelocityTable,
    min_segment_duration: float = 0.5,
    drink_locked: bool = False,
) -> TrajectorySpec:
    """Port of Robot.makePoseGoals: one point per pose, cumulative timing from segment lengths."""
    safe_poses = filter_poses_for_drink_lock(poses) if drink_locked else list(poses)
    if not safe_poses:
        raise ValueError("Poses array cannot be empty")
    names = list(safe_poses[0].keys())
    points: list[TrajectoryPointSpec] = []
    cumulative = 0.0
    for index, pose in enumerate(safe_poses):
        segment = min_segment_duration
        positions: list[Any] = []
        for j, name in enumerate(names):
            reference = (
                evaluator.get_joint_value(name)
                if index == 0
                else points[index - 1].positions[j]
            )
            target = pose.get(name)
            if target is None:
                target = reference
            positions.append(target)
            if (
                target is not None
                and reference is not None
                and math.isfinite(reference)
            ):
                limit = velocities.playback_velocity(name)
                if limit > 0:
                    segment = max(
                        segment, abs(float(target) - float(reference)) / limit
                    )
        cumulative += segment
        secs, nsecs = split_seconds(cumulative)
        points.append(
            TrajectoryPointSpec(
                positions, velocities.playback_velocities(names), secs, nsecs
            )
        )
    return TrajectorySpec(joint_names=names, points=points)


def is_already_at_pose(
    pose: dict, evaluator: JointStateEvaluator, tolerance: float = 0.01
) -> bool:
    """Whether every joint of pose is within tolerance of the live joint state."""
    if not evaluator.has_state:
        return False
    for joint, target in pose.items():
        if target is None:
            continue
        current = evaluator.get_joint_value(joint)
        if current is None or not math.isfinite(current):
            return False
        if abs(float(target) - current) > tolerance:
            return False
    return True


# --------------------------------------------------------- action statuses


def action_state(state: str, alert_type: str, detail: Optional[str] = None) -> dict:
    """An ActionState as the operator expects it."""
    message = {"state": state, "alert_type": alert_type}
    if detail is not None:
        message["detail"] = detail
    return message


def generic_status_state(
    status: int, executing: str, canceled: str, succeeded: str, failed: str
) -> Optional[dict]:
    """ActionState for the newest status of an untracked action, or None."""
    if status == STATUS_EXECUTING:
        return action_state(executing, "info")
    if status == STATUS_SUCCEEDED:
        return action_state(succeeded, "success")
    if status == STATUS_CANCELED:
        return action_state(canceled, "error")
    if status == STATUS_ABORTED:
        return action_state(failed, "error")
    return None


@dataclass
class TrackedGoalStatus:
    """Interprets /_action/status for one action without mistaking stale terminal entries for ours.

    Port of Robot.processTrackedGoalStatus. Nav2 keeps old SUCCEEDED entries in the status list, so
    a terminal status only counts once this session has seen its goal active.
    """

    executing: str
    canceled: str
    succeeded: str
    failed: str
    cancel_alert_type: str = "error"
    watching: bool = False
    seen_active: bool = False
    last_emitted: Optional[int] = None
    terminal_baseline: Optional[int] = None

    def begin(self) -> None:
        """Start a watch session for a goal this node just sent."""
        self.watching = True
        self.seen_active = False
        self.last_emitted = None
        self.terminal_baseline = None

    def end(self) -> None:
        """Stop watching (the goal finished or was canceled locally)."""
        self.watching = False
        self.seen_active = False
        self.terminal_baseline = None

    def process(self, statuses: list[int]) -> list[tuple[str, Optional[dict]]]:
        """Feed one status list. Returns events: ("start_active", None), ("state", ActionState), ("terminal", None)."""
        statuses = [int(s) for s in statuses]
        events: list[tuple[str, Optional[dict]]] = []
        terminal_count = sum(1 for s in statuses if s in TERMINAL_STATUSES)
        if self.terminal_baseline is None:
            self.terminal_baseline = terminal_count
        active = any(s in ACTIVE_STATUSES for s in statuses)
        has_executing = STATUS_EXECUTING in statuses

        if not self.watching:
            # The server already runs a goal when this node (re)starts: follow it.
            if active:
                self.watching = True
                self.seen_active = True
                events.append(("start_active", None))
                events.append(("state", action_state(self.executing, "info")))
                self.last_emitted = STATUS_EXECUTING
            return events

        if active:
            self.seen_active = True
            if has_executing and self.last_emitted != STATUS_EXECUTING:
                events.append(("state", action_state(self.executing, "info")))
                self.last_emitted = STATUS_EXECUTING
            return events

        if not self.seen_active and terminal_count > (self.terminal_baseline or 0):
            self.seen_active = True
        if not self.seen_active:
            return events

        terminal = next((s for s in reversed(statuses) if s in TERMINAL_STATUSES), None)
        if terminal is None or terminal == self.last_emitted:
            return events
        if terminal == STATUS_SUCCEEDED:
            events.append(("state", action_state(self.succeeded, "success")))
        elif terminal == STATUS_CANCELED:
            events.append(
                ("state", action_state(self.canceled, self.cancel_alert_type))
            )
        else:
            events.append(("state", action_state(self.failed, "error")))
        events.append(("terminal", None))
        self.last_emitted = terminal
        return events


# ------------------------------------------------------- collision monitor

COLLISION_FEEDBACK_SETTLE_MS = 100
_VELOCITY_EPSILON = 1e-4


def classify_cmd_vel_output(
    drive_source: str,
    linear_x: float,
    linear_y: float,
    angular_z: float,
    monitor_acting: bool,
) -> str:
    """Classify what reached the base against the operator's drive: clear, slowed or blocked."""
    is_moving = any(abs(v) > _VELOCITY_EPSILON for v in (linear_x, linear_y, angular_z))
    if drive_source == "task":
        if not is_moving and monitor_acting:
            return "blocked"
        if is_moving and monitor_acting:
            return "slowed"
        return "clear"
    if not is_moving:
        return "blocked"
    return "slowed" if monitor_acting else "clear"


# ------------------------------------------------------------ camera clicks


def overhead_point_to_camera(point: dict, view: dict) -> Optional[dict]:
    """Map a point of the overhead stream (fractions) to the head camera's own image (fractions)."""
    u, v = float(point["u"]), float(point["v"])
    rotate = view.get("rotate")
    if rotate == "ROTATE_90_CLOCKWISE":
        u, v = v, 1 - u
    elif rotate == "ROTATE_90_COUNTERCLOCKWISE":
        u, v = 1 - v, u
    elif rotate == "ROTATE_180":
        u, v = 1 - u, 1 - v
    crop = view.get("crop")
    if crop:
        u = (crop["x_min"] + u * (crop["x_max"] - crop["x_min"])) / view["width"]
        v = (crop["y_min"] + v * (crop["y_max"] - crop["y_min"])) / view["height"]
    return {"u": u, "v": v} if 0 <= u <= 1 and 0 <= v <= 1 else None


def describe_error(error: float) -> str:
    """e.g. "±3 cm"."""
    return f"±{max(int(math.floor(error * 100 + 0.5)), 1)} cm"


def describe_estimate(distance: float, error: float) -> str:
    """e.g. "±3 cm at 1.2 m"."""
    return f"{describe_error(error)} at {distance:.1f} m"


def pregrasp_failure_message(
    status_aborted: bool, result_message: Optional[str], rejected: bool
) -> str:
    """What to tell the operator when a pre-grasp goal ends without success."""
    if rejected:
        return "already moving to an object"
    if status_aborted and result_message:
        return result_message
    return "failed"
