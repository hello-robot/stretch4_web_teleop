"""What every part of RosRobot shares: ROS names, QoS profiles, timings and message helpers."""

from __future__ import annotations

import itertools
from typing import Any

from geometry_msgs.msg import Point, Pose, Quaternion, Twist
from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
from rosidl_runtime_py.convert import message_to_ordereddict

from stretch4_web_teleop_server.ros_robot import logic

try:  # @flag pregrasp: served by stretch_grasp from stretch4_ros2.
    from stretch_grasp.action import MoveToPregrasp
    from stretch_grasp.srv import DepthMap, PixelToPoint
except ImportError:  # pragma: no cover - depends on the workspace
    MoveToPregrasp = DepthMap = PixelToPoint = None

# Names of ROS actions and services.
MOVE_BASE_ACTION = "/navigate_to_pose"
FOLLOW_JOINT_TRAJECTORY_ACTION = "/follow_joint_trajectory"
DOCK_ROBOT_ACTION = "/dock_robot"
UNDOCK_ROBOT_ACTION = "/undock_robot"
PREGRASP_ACTION = "/stretch_grasp/move_to_pregrasp"
PIXEL_TO_POINT_SERVICE = "/rgbd_lookup/pixel_to_point"
DEPTH_MAP_SERVICE = "/rgbd_lookup/depth_map"
NAV_PLAN_TOPIC = "/plan"
STRETCH_DRIVER = "/stretch_driver"

OCCUPANCY_GRID_MAX_RETRIES = 10
OCCUPANCY_GRID_RETRY_S = 2.0
DEPTH_MAP_COLUMNS = 96
DEPTH_MAP_ROWS = 60
DEPTH_MAP_TIMEOUT_S = 10.0
NAV_CANCEL_TIMEOUT_S = 2.0
NAV_STATE_TIMEOUT_S = 2.0
UNDOCK_MIN_TRAVEL_M = 0.2
CHARGING_STOP_TIMEOUT_S = 3.0
DOCK_STAGING_TIMEOUT_S = 230.0
STRETCH_PARAMS_TIMEOUT_S = 3.0
COLLISION_MONITOR_POLL_S = 2.0
COLLISION_OUTPUT_THROTTLE_S = 0.1
MAP_TF_RATE_HZ = 10.0
SERVICE_READY_TIMEOUT_S = 1.0
SERVICE_CALL_TIMEOUT_S = 10.0
PARAM_RETRY_S = 2.0
PARAM_RETRY_LIMIT = 15
# lifecycle_msgs/State PRIMARY_STATE_ACTIVE
LIFECYCLE_ACTIVE = 3
# nav2_msgs/CollisionMonitorState DO_NOTHING
COLLISION_DO_NOTHING = 0

# Every robot-side topic the stretch driver publishes with a latching QoS.
LATCHED_QOS = QoSProfile(
    depth=1,
    reliability=ReliabilityPolicy.RELIABLE,
    durability=DurabilityPolicy.TRANSIENT_LOCAL,
)
# Superseded state: a best-effort subscription matches both reliable and best-effort publishers.
STATE_QOS = QoSProfile(
    depth=5,
    reliability=ReliabilityPolicy.BEST_EFFORT,
    durability=DurabilityPolicy.VOLATILE,
)
COMMAND_QOS = QoSProfile(
    depth=10,
    reliability=ReliabilityPolicy.RELIABLE,
    durability=DurabilityPolicy.VOLATILE,
)

# Telemetry that a newer message supersedes, so it may travel on a lossy channel.
LOSSY_TYPES = frozenset({"validJointState", "odom", "amclPose"})

# Commands the session or media layer answers, not this node.
NOT_ROS_COMMANDS = frozenset(
    {
        "setCameraPerspective",
        "setExpandedGripper",
        "getVoiceCapability",
        "requestVoiceToken",
    }
)


class ServiceUnavailable(RuntimeError):
    """The service or action server is not running."""


class GoalRecord:
    """A goal this node sent. Stands in for the goal ID roslib returned synchronously from sendGoal."""

    _ids = itertools.count(1)

    def __init__(self, label: str) -> None:
        self.id = next(self._ids)
        self.label = label
        self.handle = None
        self.cancel_requested = False

    def cancel(self) -> None:
        """Cancel the goal now, or as soon as the server accepts it."""
        self.cancel_requested = True
        if self.handle is not None:
            self.handle.cancel_goal_async()


def ros_to_dict(msg: Any) -> dict:
    """A ROS message as nested plain dicts and lists, with the field names roslib used."""
    return logic.sanitize_json(plain(message_to_ordereddict(msg)))


def plain(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    return value


def pose_from_dict(pose: dict) -> Pose:
    position = pose.get("position") or {}
    orientation = pose.get("orientation") or {}
    return Pose(
        position=Point(
            x=float(position.get("x", 0.0)),
            y=float(position.get("y", 0.0)),
            z=float(position.get("z", 0.0)),
        ),
        orientation=Quaternion(
            x=float(orientation.get("x", 0.0)),
            y=float(orientation.get("y", 0.0)),
            z=float(orientation.get("z", 0.0)),
            w=float(orientation.get("w", 1.0)),
        ),
    )


def twist(
    x: float = 0.0, y: float = 0.0, z: float = 0.0, angular_z: float = 0.0
) -> Twist:
    twist = Twist()
    twist.linear.x, twist.linear.y, twist.linear.z = float(x), float(y), float(z)
    twist.angular.z = float(angular_z)
    return twist


def action_message(type_: str, state: dict) -> dict:
    return {"type": type_, "message": state}
