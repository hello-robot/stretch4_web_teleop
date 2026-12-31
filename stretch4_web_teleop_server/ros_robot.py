"""The robot side of web teleop, in ROS 2.

RosRobot is the rclpy port of what the headless robot browser did through rosbridge
(src/pages/robot/tsx/robot.tsx and index.tsx): it turns operator commands into ROS topics,
services, actions and parameters, and turns ROS state into the telemetry messages the operator
interface reads.

Threading: every piece of mutable state is owned by one private asyncio loop, like the single
JavaScript thread the robot page ran on. ROS callbacks (from the executor's threads) and operator
commands (from the session's thread) are posted onto that loop, and rclpy futures are bridged into
it, so no executor thread ever blocks waiting on ROS.
"""

from __future__ import annotations

import asyncio
import base64
import itertools
import math
import threading
import time
from typing import Any, Callable, Coroutine, Optional

import rclpy
from action_msgs.msg import GoalStatus, GoalStatusArray
from action_msgs.srv import CancelGoal
from builtin_interfaces.msg import Duration
from control_msgs.action import FollowJointTrajectory
from control_msgs.msg import JointJog
from diagnostic_msgs.msg import DiagnosticArray, DiagnosticStatus
from geometry_msgs.msg import Point, Pose, PoseWithCovarianceStamped, Quaternion, Twist
from lifecycle_msgs.srv import GetState
from nav2_msgs.action import DockRobot, NavigateToPose, UndockRobot
from nav2_msgs.msg import CollisionMonitorState
from nav_msgs.msg import OccupancyGrid, Odometry, Path
from nav_msgs.srv import GetMap
from rcl_interfaces.msg import Parameter as ParameterMsg
from rcl_interfaces.msg import ParameterEvent, ParameterType, ParameterValue
from rcl_interfaces.srv import GetParameters, SetParameters
from rclpy.action import ActionClient
from rclpy.callback_groups import ReentrantCallbackGroup
from rclpy.node import Node
from rclpy.qos import (
    DurabilityPolicy,
    QoSProfile,
    ReliabilityPolicy,
    qos_profile_action_status_default,
    qos_profile_parameter_events,
)
from rclpy.time import Time
from rosidl_runtime_py.convert import message_to_ordereddict
from sensor_msgs.msg import BatteryState, JointState
from std_msgs.msg import Bool, String
from std_srvs.srv import SetBool, Trigger
from tf2_ros import Buffer, TransformListener
from trajectory_msgs.msg import JointTrajectoryPoint

from stretch4_web_teleop_server import ros_robot_logic as logic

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


class _GoalRecord:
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


def _ros_to_dict(msg: Any) -> dict:
    """A ROS message as nested plain dicts and lists, with the field names roslib used."""
    return logic.sanitize_json(_plain(message_to_ordereddict(msg)))


def _plain(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    return value


def _pose_from_dict(pose: dict) -> Pose:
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


def _twist(
    x: float = 0.0, y: float = 0.0, z: float = 0.0, angular_z: float = 0.0
) -> Twist:
    twist = Twist()
    twist.linear.x, twist.linear.y, twist.linear.z = float(x), float(y), float(z)
    twist.angular.z = float(angular_z)
    return twist


def _action_message(type_: str, state: dict) -> dict:
    return {"type": type_, "message": state}


class RosRobot(Node):
    """Operator commands in, robot telemetry out, over ROS 2.

    Args:
        emit: Thread-safe; called as emit(message, lossy) with a JSON-serialisable telemetry
            message shaped like the robot page's WebRTC messages. lossy is True only for state a
            newer message supersedes (validJointState, odom, amclPose).
        features: Feature flags: aruco_localization, pregrasp, ee_velocity_limiter,
            local_collision_avoidance.
        tool: The stretch tool name, from stretch4_body's robot params.
        node_name: ROS node name.
    """

    def __init__(
        self,
        emit: Callable[[dict, bool], None],
        features: dict[str, bool],
        tool: str,
        node_name: str = "web_teleop_server",
    ) -> None:
        super().__init__(node_name)
        self._emit_fn = emit
        self._features = dict(features)
        self._ee_velocity_limiter = bool(features.get("ee_velocity_limiter", False))
        self._pregrasp_enabled = (
            bool(features.get("pregrasp", False)) and MoveToPregrasp is not None
        )
        self._cb = ReentrantCallbackGroup()
        self._closed = False

        # The loop every piece of state below belongs to.
        self._loop = asyncio.new_event_loop()
        self._loop_thread = threading.Thread(
            target=self._run_loop, name="ros_robot_loop", daemon=True
        )
        self._tasks: set[asyncio.Task] = set()

        # Robot state.
        self._robot_mode = "position"
        self._mode_switches: dict[str, asyncio.Future] = {}
        self._is_runstopped: Optional[bool] = None
        self._is_drink_locked = False
        self._is_charging = False
        self._odom_position: Optional[tuple[float, float]] = None
        self._joints = logic.JointStateEvaluator()
        self._velocities = logic.JointVelocityTable()
        self._tool_name = tool or "unknown"
        self._tool_is_actuated = True
        self._stretch_params_ready = asyncio.Event()
        self._stretch_params_started_at = time.monotonic()
        self._overhead_view: Optional[dict] = None

        # Trajectories.
        self._pose_goal: Optional[_GoalRecord] = None
        self._pose_goal_watchdog: Optional[asyncio.TimerHandle] = None
        self._trajectory_stop_seq = 0

        # Navigation.
        self._move_base_goal: Optional[_GoalRecord] = None
        self._move_base_status = logic.TrackedGoalStatus(
            logic.NAV_EXECUTING,
            logic.NAV_CANCELED,
            logic.NAV_SUCCEEDED,
            logic.NAV_FAILED,
            "error",
        )
        self._nav_plan_active = False
        self._nav_stop_seq = 0
        self._is_undocking_for_nav = False

        # Docking.
        self._dock_goal: Optional[_GoalRecord] = None
        self._dock_status = logic.TrackedGoalStatus(
            "docking", "canceled", "succeeded", "aborted", "warning"
        )
        self._dock_session_epoch = 0
        self._dock_progress: Optional[str] = None
        self._undock_goal: Optional[_GoalRecord] = None

        # Pre-grasp.
        self._pregrasp_goal: Optional[_GoalRecord] = None
        self._pregrasp_session: Optional[object] = None
        self._depth_map_requests: dict[str, float] = {}

        # Collision avoidance.
        self._collision_monitor_active = False
        self._collision_avoidance_enabled = True
        self._collision_monitor_action = COLLISION_DO_NOTHING
        self._collision_monitor_feedback = "clear"
        self._collision_output_sub: Any = None
        self._collision_output_last = 0.0
        self._pilot_drive: Optional[dict] = None

        # Map and map pose.
        self._occupancy_grid_request_id = 0
        self._occupancy_grid_retries = 0
        self._occupancy_grid_retry: Optional[asyncio.TimerHandle] = None
        self._latest_map: Optional[OccupancyGrid] = None
        self._map_tf_task: Optional[asyncio.Task] = None
        self._map_tf_last: Optional[dict] = None
        self._amcl_throttle = logic.AmclPoseThrottle()

        self._create_ros_interfaces()
        self._loop_thread.start()
        self._spawn(self._startup())

    # ------------------------------------------------------------------ public

    def handle_command(self, message: dict) -> None:
        """Handle one operator command. Thread-safe and non-blocking."""
        self._post(self._dispatch, message)

    def on_session_start(self) -> None:
        """A new operator session: stop whatever the last one left moving, and reset throttles."""
        self._post(self._session_start)

    def on_session_end(self) -> None:
        """The operator went away: stop the robot."""
        self._post(self.stop_execution, True)

    def set_overhead_view(self, view: dict) -> None:
        """Record which camera the overhead stream shows and how it is cropped and rotated."""
        self._post(setattr, self, "_overhead_view", dict(view) if view else None)

    def shutdown_node(self) -> None:
        """Stop all motion, cancel goals and stop background work. Idempotent.

        Call destroy_node() afterwards, once the executor no longer spins this node; that destroys
        the subscriptions, service and action clients.
        """
        if self._closed:
            return
        if self._loop.is_running():
            future = asyncio.run_coroutine_threadsafe(self._shutdown(), self._loop)
            try:
                future.result(timeout=2.0)
            except Exception as error:  # noqa: BLE001 - best effort on the way out
                self.get_logger().warning(f"Shutdown did not finish cleanly: {error}")
        self._closed = True
        try:
            self._loop.call_soon_threadsafe(self._loop.stop)
        except RuntimeError:
            pass
        self._loop_thread.join(timeout=2.0)

    # ------------------------------------------------------- loop plumbing

    def _run_loop(self) -> None:
        asyncio.set_event_loop(self._loop)
        self._loop.run_forever()

    def _post(self, fn: Callable, *args: Any) -> None:
        """Run fn(*args) on the state loop, from any thread."""
        if self._closed:
            return

        def run() -> None:
            try:
                fn(*args)
            except (
                Exception
            ) as error:  # noqa: BLE001 - one bad message must not stop the loop
                self.get_logger().error(
                    f"{getattr(fn, '__name__', fn)} failed: {error!r}"
                )

        try:
            self._loop.call_soon_threadsafe(run)
        except RuntimeError:
            pass  # Loop closed during shutdown.

    def _spawn(self, coro: Coroutine) -> None:
        """Run a coroutine on the state loop, from any thread, logging what it raises."""

        def start() -> None:
            task = self._loop.create_task(coro)
            self._tasks.add(task)
            task.add_done_callback(self._task_done)

        try:
            if self._on_loop():
                start()
            else:
                self._loop.call_soon_threadsafe(start)
        except RuntimeError:
            coro.close()

    def _task_done(self, task: asyncio.Task) -> None:
        self._tasks.discard(task)
        if task.cancelled():
            return
        error = task.exception()
        if error is not None:
            self.get_logger().error(f"Background task failed: {error!r}")

    def _on_loop(self) -> bool:
        try:
            return asyncio.get_running_loop() is self._loop
        except RuntimeError:
            return False

    def _emit(self, message: dict) -> None:
        try:
            self._emit_fn(
                logic.sanitize_json(message), message.get("type") in LOSSY_TYPES
            )
        except Exception as error:  # noqa: BLE001
            self.get_logger().warning(
                f"Could not send {message.get('type')}: {error!r}"
            )

    def _emit_action(self, type_: str, state: dict) -> None:
        self._emit(_action_message(type_, state))

    async def _await_rclpy(
        self, future: rclpy.task.Future, timeout: Optional[float] = None
    ) -> Any:
        """Await an rclpy future on the state loop."""
        loop = self._loop
        result: asyncio.Future = loop.create_future()

        def settle(done: rclpy.task.Future) -> None:
            def apply() -> None:
                if result.done():
                    return
                if done.cancelled():
                    result.cancel()
                    return
                error = done.exception()
                if error is not None:
                    result.set_exception(error)
                else:
                    result.set_result(done.result())

            try:
                loop.call_soon_threadsafe(apply)
            except RuntimeError:
                pass

        future.add_done_callback(settle)
        try:
            if timeout is None:
                return await result
            return await asyncio.wait_for(result, timeout)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            future.cancel()
            raise

    async def _wait_ready(
        self, is_ready: Callable[[], bool], timeout: float = SERVICE_READY_TIMEOUT_S
    ) -> bool:
        deadline = time.monotonic() + timeout
        while not is_ready():
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(0.05)
        return True

    async def _call(
        self,
        client,
        request,
        timeout: float = SERVICE_CALL_TIMEOUT_S,
        ready_timeout: float = SERVICE_READY_TIMEOUT_S,
    ) -> Any:
        """Call a service, failing fast like rosbridge did when it is not running.

        Raises:
            ServiceUnavailable: Nobody serves it.
            asyncio.TimeoutError: It did not answer in time.
        """
        if not await self._wait_ready(client.service_is_ready, ready_timeout):
            raise ServiceUnavailable(f"Service {client.srv_name} does not exist")
        return await self._await_rclpy(client.call_async(request), timeout)

    def _call_and_forget(
        self,
        client,
        request,
        label: str,
        on_done: Optional[Callable[[Any], None]] = None,
    ) -> None:
        async def run() -> None:
            try:
                response = await self._call(client, request)
            except Exception as error:  # noqa: BLE001
                self.get_logger().warning(f"{label} failed: {error!r}")
                return
            if on_done:
                on_done(response)

        self._spawn(run())

    async def _run_goal(
        self,
        client: ActionClient,
        goal: Any,
        record: _GoalRecord,
        feedback: Optional[Callable[[Any], None]] = None,
    ) -> tuple[Optional[int], Any]:
        """Send a goal and wait for its result.

        Returns:
            (status, result) once it ends, (None, "unavailable") when there is no server, or
            (None, "rejected") when the server refused it.
        """
        if not await self._wait_ready(client.server_is_ready):
            return None, "unavailable"

        def on_feedback(message: Any) -> None:
            if feedback is not None:
                self._post(feedback, message.feedback)

        handle = await self._await_rclpy(
            client.send_goal_async(goal, feedback_callback=on_feedback)
        )
        if not handle.accepted:
            return None, "rejected"
        record.handle = handle
        if record.cancel_requested:
            handle.cancel_goal_async()
        response = await self._await_rclpy(handle.get_result_async())
        return response.status, response.result

    def _cancel_all_goals(self, client, label: str) -> None:
        """An empty CancelGoal request cancels every goal of an action."""
        if client is None or not client.service_is_ready():
            return
        try:
            client.call_async(CancelGoal.Request())
        except Exception as error:  # noqa: BLE001
            self.get_logger().warning(f"Cancelling all {label} goals failed: {error!r}")

    # --------------------------------------------------- ROS interface setup

    def _create_ros_interfaces(self) -> None:
        cb = self._cb
        # Any: mypy cannot infer the message type through the lambdas below.
        sub: Any = self.create_subscription
        post = self._post

        sub(
            JointState,
            "/joint_states",
            lambda m: post(self._on_joint_state, m),
            STATE_QOS,
            callback_group=cb,
        )
        sub(
            JointState,
            "/joint_limits",
            lambda m: post(self._on_joint_limits, m),
            STATE_QOS,
            callback_group=cb,
        )
        sub(
            BatteryState,
            "/battery",
            lambda m: post(self._on_battery, m),
            STATE_QOS,
            callback_group=cb,
        )
        sub(
            Odometry,
            "/wheel_odom",
            lambda m: post(self._on_odom, m),
            STATE_QOS,
            callback_group=cb,
        )
        sub(
            Path,
            NAV_PLAN_TOPIC,
            lambda m: post(self._on_nav_plan, m),
            STATE_QOS,
            callback_group=cb,
        )
        sub(
            String,
            "/mode",
            lambda m: post(self._on_mode, m),
            LATCHED_QOS,
            callback_group=cb,
        )
        sub(
            Bool,
            "/is_runstopped",
            lambda m: post(self._on_runstopped, m),
            LATCHED_QOS,
            callback_group=cb,
        )
        sub(
            DiagnosticArray,
            "/joint_states_diagnostics",
            lambda m: post(self._on_joint_diagnostics, m),
            STATE_QOS,
            callback_group=cb,
        )
        sub(
            DiagnosticStatus,
            "/server_lease_holder",
            lambda m: post(self._on_lease_holder, m),
            STATE_QOS,
            callback_group=cb,
        )
        sub(
            DiagnosticArray,
            "/localization/status",
            lambda m: post(self._on_localization_status, m),
            LATCHED_QOS,
            callback_group=cb,
        )
        sub(
            OccupancyGrid,
            "/map",
            lambda m: post(setattr, self, "_latest_map", m),
            LATCHED_QOS,
            callback_group=cb,
        )
        sub(
            CollisionMonitorState,
            "/collision_monitor_state",
            lambda m: post(self._on_collision_monitor_state, m),
            STATE_QOS,
            callback_group=cb,
        )
        sub(
            ParameterEvent,
            "/parameter_events",
            lambda m: post(self._on_parameter_event, m),
            qos_profile_parameter_events,
            callback_group=cb,
        )
        sub(
            GoalStatusArray,
            f"{MOVE_BASE_ACTION}/_action/status",
            lambda m: post(self._on_move_base_status, m),
            qos_profile_action_status_default,
            callback_group=cb,
        )
        sub(
            GoalStatusArray,
            f"{DOCK_ROBOT_ACTION}/_action/status",
            lambda m: post(self._on_dock_status, m),
            qos_profile_action_status_default,
            callback_group=cb,
        )

        # Base drive. With the velocity limiter it decides where commands go.
        if self._ee_velocity_limiter:
            self._cmd_vel_direct = self.create_publisher(
                Twist, "/teleop/cmd_vel", COMMAND_QOS
            )
            self._cmd_vel_nav = None
        else:
            self._cmd_vel_nav = self.create_publisher(
                Twist, "/cmd_vel_nav", COMMAND_QOS
            )
            self._cmd_vel_direct = self.create_publisher(Twist, "/cmd_vel", COMMAND_QOS)
        self._joint_vel = self.create_publisher(
            JointJog,
            "/teleop/joint_vel" if self._ee_velocity_limiter else "/joint_vel",
            COMMAND_QOS,
        )
        self._ee_cmd_vel = self.create_publisher(Twist, "/ee_cmd_vel", COMMAND_QOS)
        self._initial_pose = self.create_publisher(
            PoseWithCovarianceStamped, "/initialpose", COMMAND_QOS
        )

        client = lambda srv, name: self.create_client(
            srv, name, callback_group=cb
        )  # noqa: E731
        self._collision_monitor_state_srv = client(
            GetState, "/collision_monitor/get_state"
        )
        self._collision_monitor_params_srv = client(
            GetParameters, "/collision_monitor/get_parameters"
        )
        self._limiter_set_params_srv = (
            client(SetParameters, f"/{logic.EE_VELOCITY_LIMITER_NODE}/set_parameters")
            if self._ee_velocity_limiter
            else None
        )
        self._limiter_get_params_srv = client(
            GetParameters, f"/{logic.EE_VELOCITY_LIMITER_NODE}/get_parameters"
        )
        self._driver_get_params_srv = client(
            GetParameters, f"{STRETCH_DRIVER}/get_parameters"
        )
        self._driver_set_params_srv = client(
            SetParameters, f"{STRETCH_DRIVER}/set_parameters"
        )
        self._home_srv = client(Trigger, "/home_the_robot")
        self._seed_localization_srv = client(Trigger, "/seed_localization")
        self._global_localization_srv = client(
            Trigger, "/static_global_localization/localize"
        )
        self._shutdown_srv = client(Trigger, "/system/shutdown")
        self._runstop_srv = client(SetBool, "/runstop_the_robot")
        self._base_only_collision_srv = client(SetBool, "/joystick_control")
        self._get_map_srv = client(GetMap, "/map_server/map")
        self._bt_navigator_state_srv = client(GetState, "/bt_navigator/get_state")
        self._trajectory_cancel_srv = client(
            CancelGoal, f"{FOLLOW_JOINT_TRAJECTORY_ACTION}/_action/cancel_goal"
        )
        self._move_base_cancel_srv = client(
            CancelGoal, f"{MOVE_BASE_ACTION}/_action/cancel_goal"
        )
        self._dock_cancel_srv = client(
            CancelGoal, f"{DOCK_ROBOT_ACTION}/_action/cancel_goal"
        )

        action = lambda type_, name: ActionClient(
            self, type_, name, callback_group=cb
        )  # noqa: E731
        self._trajectory_client = action(
            FollowJointTrajectory, FOLLOW_JOINT_TRAJECTORY_ACTION
        )
        self._move_base_client = action(NavigateToPose, MOVE_BASE_ACTION)
        self._dock_client = action(DockRobot, DOCK_ROBOT_ACTION)
        self._undock_client = action(UndockRobot, UNDOCK_ROBOT_ACTION)
        self._pregrasp_client = None
        self._pixel_to_point_srv = None
        self._depth_map_srv = None
        if self._pregrasp_enabled:
            self._pregrasp_client = action(MoveToPregrasp, PREGRASP_ACTION)
            self._pixel_to_point_srv = client(PixelToPoint, PIXEL_TO_POINT_SERVICE)
            self._depth_map_srv = client(DepthMap, DEPTH_MAP_SERVICE)

        self._tf_buffer = Buffer()
        self._tf_listener = TransformListener(self._tf_buffer, self)

    async def _startup(self) -> None:
        """What the robot page did on connecting to rosbridge, past creating the interfaces."""
        self._start_periodic(self._poll_collision_monitor, COLLISION_MONITOR_POLL_S)
        # The limiter outlives this node; clear any bypass a previous session left on.
        self._apply_collision_avoidance(self._collision_avoidance_enabled)
        self._toggle_base_only_collision(True)
        self._spawn(self._load_stretch_params())
        self._spawn(self._load_max_ee_speed())

    def _start_periodic(self, fn: Callable[[], Coroutine], period: float) -> None:
        async def loop() -> None:
            while True:
                try:
                    await fn()
                except asyncio.CancelledError:
                    raise
                except Exception as error:  # noqa: BLE001
                    self.get_logger().warning(f"{fn.__name__} failed: {error!r}")
                await asyncio.sleep(period)

        self._spawn(loop())

    async def _shutdown(self) -> None:
        self.stop_execution(True)
        if self._occupancy_grid_retry is not None:
            self._occupancy_grid_retry.cancel()
        if self._pose_goal_watchdog is not None:
            self._pose_goal_watchdog.cancel()
        current = asyncio.current_task()
        for task in list(self._tasks):
            if task is not current:
                task.cancel()

    def _session_start(self) -> None:
        self.stop_execution(True)
        self._amcl_throttle.reset()
        self._map_tf_last = None
        self._depth_map_requests.clear()

    # ------------------------------------------------------ command dispatch

    def _dispatch(self, message: dict) -> None:
        if not isinstance(message, dict) or "type" not in message:
            self.get_logger().error(f"Malformed message: {message!r}")
            return
        kind = message["type"]
        spawn = self._spawn
        if kind == "driveBase":
            spawn(self.execute_base_velocity(message.get("modifier") or {}))
        elif kind == "setJointVelocity":
            spawn(
                self.set_joint_velocity(
                    message.get("jointName"), message.get("velocity", 0)
                )
            )
        elif kind == "setTaskSpaceVelocity":
            spawn(
                self.set_task_space_velocity(
                    message.get("linear_X", 0),
                    message.get("linear_Y", 0),
                    message.get("linear_Z", 0),
                )
            )
        elif kind == "incrementalMove":
            spawn(
                self.execute_incremental_move(
                    message.get("jointName"), message.get("increment", 0)
                )
            )
        elif kind == "stopTrajectory":
            self.stop_trajectory_client()
        elif kind == "stopMoveBase":
            self.stop_move_base_client()
        elif kind == "setRobotMode":
            spawn(
                self._switch_mode(
                    "navigation"
                    if message.get("modifier") == "navigation"
                    else "position"
                )
            )
        elif kind == "setRobotPose":
            spawn(self.execute_pose_goal(message.get("pose") or {}))
        elif kind == "playbackPoses":
            spawn(self.execute_pose_goals(message.get("poses") or []))
        elif kind == "moveBase":
            spawn(self.execute_move_base_goal(message.get("pose") or {}))
        elif kind == "setRunStop":
            self.set_run_stop(bool(message.get("toggle")))
        elif kind == "setDrinkLock":
            self.set_drink_lock(bool(message.get("toggle")))
        elif kind == "getOccupancyGrid":
            self.get_occupancy_grid()
        elif kind == "getStretchTool":
            spawn(self.get_stretch_tool())
        elif kind == "getMaxEeSpeed":
            self._emit(
                {"type": "maxEeSpeed", "maxEeSpeed": self._velocities.max_ee_speed}
            )
        elif kind == "setCollisionAvoidance":
            enabled = message.get("enabled")
            if not isinstance(enabled, bool):
                self.get_logger().warning(
                    f"Ignoring setCollisionAvoidance without a boolean: {enabled!r}"
                )
            else:
                self._apply_collision_avoidance(enabled)
        elif kind == "getCollisionAvoidance":
            self._report_collision_avoidance()
        elif kind == "getRunStop":
            self._emit({"type": "isRunStopped", "enabled": bool(self._is_runstopped)})
        elif kind == "getDrinkLock":
            self._emit({"type": "isDrinkLocked", "enabled": self._is_drink_locked})
        elif kind == "homeTheRobot":
            self.home_the_robot()
        elif kind == "seedLocalization":
            spawn(
                self._trigger_with_reply(
                    self._seed_localization_srv,
                    "seedLocalizationState",
                    "Seed localization",
                )
            )
        elif kind == "globalLocalize":
            spawn(
                self._trigger_with_reply(
                    self._global_localization_srv,
                    "globalLocalizationState",
                    "Global localization",
                )
            )
        elif kind == "setInitialPose":
            self.set_initial_pose(message.get("pose") or {})
        elif kind == "autoDock":
            spawn(self.execute_auto_dock(message.get("stagingPose")))
        elif kind == "stopAutoDock":
            self.stop_dock_robot_client()
        elif kind == "undock":
            spawn(self.execute_undock())
        elif kind == "stopUndock":
            self.stop_undock_robot_client()
        elif kind == "getLocalizationCapability":
            self._emit(
                {
                    "type": "localizationCapability",
                    "aruco": bool(self._features.get("aruco_localization", False)),
                }
            )
        elif kind == "pregrasp":  # @flag pregrasp
            spawn(
                self.execute_pregrasp(
                    message.get("camera"),
                    {"u": message.get("u"), "v": message.get("v")},
                    message.get("speeds") or {},
                    bool(message.get("confirmed")),
                )
            )
        elif kind == "getPregraspDepth":  # @flag pregrasp
            spawn(self.get_pregrasp_depth(message.get("camera")))
        elif kind == "stopPregrasp":  # @flag pregrasp
            self.stop_pregrasp()
        elif kind == "shutdown":
            self._call_and_forget(
                self._shutdown_srv,
                Trigger.Request(),
                "Shutdown",
                lambda r: self.get_logger().info(
                    f"Shutdown initiated: {r.success} {r.message}"
                ),
            )
        elif kind in NOT_ROS_COMMANDS:
            return
        else:
            self.get_logger().debug(f"Ignoring unknown command {kind!r}")

    # ------------------------------------------------------- ROS callbacks

    def _on_joint_state(self, msg: JointState) -> None:
        self._joints.set_joint_state(list(msg.name), list(msg.position))
        robot_pose, in_limits, in_collision = self._joints.evaluate()
        self._emit(
            {
                "type": "validJointState",
                "robotPose": robot_pose,
                "jointsInLimits": in_limits,
                "jointsInCollision": in_collision,
            }
        )

    def _on_joint_limits(self, msg: JointState) -> None:
        for idx, name in enumerate(msg.name):
            lower = msg.position[idx] if idx < len(msg.position) else float("nan")
            upper = msg.velocity[idx] if idx < len(msg.velocity) else float("nan")
            self.get_logger().info(f"Got joint limit for {name} {lower} {upper}")
            self._joints.sim_limits[name] = (lower, upper)

    def _on_battery(self, msg: BatteryState) -> None:
        self._is_charging = logic.is_battery_charging(msg.power_supply_status)
        self._emit(
            {
                "type": "batteryState",
                "percentage": msg.percentage,
                "isCharging": self._is_charging,
            }
        )

    def _on_odom(self, msg: Odometry) -> None:
        position = msg.pose.pose.position
        self._odom_position = (position.x, position.y)
        self._emit({"type": "odom", "message": _ros_to_dict(msg)})

    def _on_nav_plan(self, msg: Path) -> None:
        if not self._nav_plan_active:
            return
        points = logic.thin_nav_plan(
            (p.pose.position.x, p.pose.position.y) for p in msg.poses
        )
        self._emit({"type": "navPlan", "points": points})

    def _on_mode(self, msg: String) -> None:
        self._robot_mode = msg.data
        self._emit({"type": "mode", "value": msg.data})

    def _on_runstopped(self, msg: Bool) -> None:
        is_runstopped = bool(msg.data)
        self._is_runstopped = is_runstopped
        if is_runstopped:
            self.stop_execution(True)
            self._toggle_base_only_collision(True)
        self._emit({"type": "isRunStopped", "enabled": is_runstopped})

    def _on_lease_holder(self, msg: DiagnosticStatus) -> None:
        holder, is_driver_holding = logic.parse_lease_status(
            [(kv.key, kv.value) for kv in msg.values]
        )
        self._emit(
            {
                "type": "leaseStatus",
                "holder": holder,
                "isDriverHolding": is_driver_holding,
            }
        )

    def _on_joint_diagnostics(self, msg: DiagnosticArray) -> None:
        for status in msg.status:
            if status.name == "is_homed":
                self._emit(
                    {
                        "type": "isHomed",
                        "value": all(v.value == "True" for v in status.values),
                    }
                )
            elif status.name in ("at_limit", "in_collision"):
                table = (
                    self._joints.diag_limits
                    if status.name == "at_limit"
                    else self._joints.diag_collision
                )
                for v in status.values:
                    joint = logic.normalize_diag_joint_name(v.key)
                    previous = table.get(joint)
                    _, pair = self._joints.set_diagnostic(status.name, v.key, v.value)
                    if previous != pair:
                        self.get_logger().info(
                            f"[Diagnostics] {status.name} for {v.key} ({joint}): {list(pair)} raw={v.value!r}"
                        )

    def _on_localization_status(self, msg: DiagnosticArray) -> None:
        if not msg.status:
            return
        status = logic.parse_localization_status(
            [(kv.key, kv.value) for kv in msg.status[0].values]
        )
        self._emit({"type": "localizationStatus", "message": status})

    def _on_collision_monitor_state(self, msg: CollisionMonitorState) -> None:
        self._collision_monitor_action = int(msg.action_type)

    def _on_parameter_event(self, event: ParameterEvent) -> None:
        if not event.node.endswith(f"/{logic.EE_VELOCITY_LIMITER_NODE}"):
            return
        for parameter in [*event.new_parameters, *event.changed_parameters]:
            if parameter.name == "max_ee_speed":
                if parameter.value.type == ParameterType.PARAMETER_DOUBLE:
                    self._apply_max_ee_speed(parameter.value.double_value)
                return

    # ------------------------------------------------------ robot params

    async def _get_parameter(self, client, name: str) -> Optional[ParameterValue]:
        response = await self._call(client, GetParameters.Request(names=[name]))
        if (
            not response.values
            or response.values[0].type == ParameterType.PARAMETER_NOT_SET
        ):
            return None
        return response.values[0]

    async def _load_stretch_params(self) -> None:
        """Read the tool's is_actuated flag from the driver (it may start after this node)."""
        for attempt in range(PARAM_RETRY_LIMIT):
            try:
                value = await self._get_parameter(
                    self._driver_get_params_srv, "tool_info.is_actuated"
                )
            except Exception:  # noqa: BLE001 - driver not up yet
                value = None
                if attempt == 0:
                    self.get_logger().info("Waiting for stretch_driver parameters")
            else:
                if value is not None and value.type == ParameterType.PARAMETER_BOOL:
                    self._tool_is_actuated = value.bool_value
                self._stretch_params_ready.set()
                return
            await asyncio.sleep(PARAM_RETRY_S)
        self._stretch_params_ready.set()

    async def get_stretch_tool(self) -> None:
        """Report the tool, waiting briefly for the driver's tool_info so the first answer is right."""
        remaining = STRETCH_PARAMS_TIMEOUT_S - (
            time.monotonic() - self._stretch_params_started_at
        )
        if not self._stretch_params_ready.is_set() and remaining > 0:
            try:
                await asyncio.wait_for(self._stretch_params_ready.wait(), remaining)
            except asyncio.TimeoutError:
                pass
        self._emit(
            {
                "type": "stretchTool",
                "value": self._tool_name,
                "toolMetadata": logic.parse_tool_metadata(
                    self._tool_name, self._tool_is_actuated
                ),
            }
        )

    async def _load_max_ee_speed(self) -> None:
        """Read the limiter's max_ee_speed once it is up; /parameter_events covers later changes."""
        for _ in range(PARAM_RETRY_LIMIT):
            try:
                value = await self._get_parameter(
                    self._limiter_get_params_srv, "max_ee_speed"
                )
            except Exception:  # noqa: BLE001 - the limiter may be off or not up yet
                await asyncio.sleep(PARAM_RETRY_S)
                continue
            if value is not None and value.type == ParameterType.PARAMETER_DOUBLE:
                self._apply_max_ee_speed(value.double_value)
            return

    def _apply_max_ee_speed(self, speed: float) -> None:
        if self._velocities.set_max_ee_speed(speed):
            self._emit(
                {"type": "maxEeSpeed", "maxEeSpeed": self._velocities.max_ee_speed}
            )

    async def _set_parameter(self, client, parameter: ParameterMsg) -> tuple[bool, str]:
        response = await self._call(
            client, SetParameters.Request(parameters=[parameter])
        )
        result = response.results[0] if response.results else None
        return bool(result and result.successful), (
            result.reason if result else "no result"
        )

    # ------------------------------------------------------------- modes

    def _is_stopped_for_runstop(self) -> bool:
        return bool(self._is_runstopped) or self._robot_mode == "runstopped"

    async def _switch_mode(self, mode: str) -> None:
        """Set the driver's mode parameter. Concurrent requests for the same mode share one call."""
        if self._is_stopped_for_runstop():
            self.get_logger().warning("Cannot switch mode while robot is runstopped")
            return
        if self._robot_mode == mode:
            return
        pending = self._mode_switches.get(mode)
        if pending is None:
            pending = self._loop.create_future()
            self._mode_switches[mode] = pending
            try:
                parameter = ParameterMsg(
                    name="mode",
                    value=ParameterValue(
                        type=ParameterType.PARAMETER_STRING, string_value=mode
                    ),
                )
                ok, reason = await self._set_parameter(
                    self._driver_set_params_srv, parameter
                )
                if ok:
                    self._robot_mode = mode
                    self.get_logger().info(f"Switched to {mode} mode")
                else:
                    self.get_logger().warning(
                        f"stretch_driver refused mode {mode}: {reason}"
                    )
            except Exception as error:  # noqa: BLE001
                self.get_logger().warning(f"Switching to {mode} mode failed: {error!r}")
            finally:
                self._mode_switches.pop(mode, None)
                if not pending.done():
                    pending.set_result(None)
            return
        await pending

    # ------------------------------------------------- run-stop and DrinkLock

    def set_run_stop(self, toggle: bool) -> None:
        """Engage or release the software run-stop; engaging stops everything first."""
        if toggle:
            self.stop_execution(True)
            self._toggle_base_only_collision(True)
        self.get_logger().info(f"Calling /runstop_the_robot with data={toggle}")
        self._call_and_forget(
            self._runstop_srv,
            SetBool.Request(data=toggle),
            "setRunStop",
            lambda r: self.get_logger().info(
                f"setRunStop response: {r.success} {r.message}"
            ),
        )

    def set_drink_lock(self, toggle: bool) -> None:
        """Authoritative DrinkLock toggle. Engaging stops trajectories and every wrist/gripper joint."""
        self._is_drink_locked = toggle
        if toggle:
            self.stop_trajectory_client()
            self._ee_cmd_vel.publish(_twist())
            self._joint_vel.publish(
                JointJog(
                    joint_names=list(logic.DRINK_LOCK_STOP_JOINTS),
                    velocities=[0.0] * len(logic.DRINK_LOCK_STOP_JOINTS),
                    duration=logic.JOINT_VELOCITY_HEARTBEAT_MS / 1000,
                )
            )
        self.get_logger().info(f"DrinkLock state set to {toggle}")
        self._emit({"type": "isDrinkLocked", "enabled": toggle})

    def _toggle_base_only_collision(self, value: bool) -> None:
        self._call_and_forget(
            self._base_only_collision_srv,
            SetBool.Request(data=value),
            f"toggleBaseOnlyCollision({value})",
        )

    def home_the_robot(self) -> None:
        if self._is_drink_locked:
            self.get_logger().warning(
                "Ignoring homeTheRobot while DrinkLock is enabled"
            )
            return
        self._call_and_forget(
            self._home_srv,
            Trigger.Request(),
            "homeTheRobot",
            lambda r: self.get_logger().info("Homing complete"),
        )

    async def _trigger_with_reply(self, client, reply_type: str, label: str) -> None:
        try:
            response = await self._call(client, Trigger.Request(), timeout=None)
            state = logic.action_state(
                response.message, "success" if response.success else "error"
            )
        except Exception as error:  # noqa: BLE001
            self.get_logger().warning(f"{label} call failed: {error!r}")
            state = logic.action_state(f"UNAVAILABLE: {error}", "error")
        self._emit_action(reply_type, state)

    def set_initial_pose(self, pose: dict) -> None:
        """Seed localization with an operator-chosen map-frame pose on /initialpose."""
        msg = PoseWithCovarianceStamped()
        msg.header.frame_id = "map"
        msg.header.stamp = self.get_clock().now().to_msg()
        position = pose.get("position") or {}
        msg.pose.pose = _pose_from_dict(
            {"position": {**position, "z": 0.0}, "orientation": pose.get("orientation")}
        )
        covariance = [0.0] * 36
        covariance[0] = 0.05
        covariance[7] = 0.05
        covariance[35] = 0.03
        msg.pose.covariance = covariance
        self._initial_pose.publish(msg)
        self.get_logger().info(f"Published /initialpose {pose}")

    # ------------------------------------------------------- velocity control

    @property
    def _cmd_vel(self):
        if self._ee_velocity_limiter:
            return self._cmd_vel_direct
        if self._collision_monitor_active and self._collision_avoidance_enabled:
            return self._cmd_vel_nav
        return self._cmd_vel_direct

    async def execute_base_velocity(self, modifier: dict) -> None:
        """Publish a planar twist to the base."""
        lin_x = float(modifier.get("linVelX", 0) or 0)
        lin_y = float(modifier.get("linVelY", 0) or 0)
        ang = float(modifier.get("angVel", 0) or 0)
        if lin_x == 0 and lin_y == 0 and ang == 0:
            if self._pilot_drive and self._pilot_drive["source"] == "base":
                self._pilot_drive = None
            self._set_collision_monitor_feedback("clear")
            self._cmd_vel.publish(_twist())
            return
        if self._is_stopped_for_runstop():
            self.get_logger().warning(
                "Ignoring executeBaseVelocity while robot is runstopped"
            )
            return
        await self._switch_mode("velocity")
        if self._is_stopped_for_runstop():
            return
        self.stop_execution()
        self._cmd_vel.publish(_twist(lin_x, lin_y, 0.0, ang))
        # The operator resends the same command every 25 ms; only a new one restarts the settle time.
        key = f"{lin_x},{lin_y},{ang}"
        if (
            not self._pilot_drive
            or self._pilot_drive["key"] != key
            or self._pilot_drive["source"] != "base"
        ):
            self._pilot_drive = {
                "key": key,
                "started_at": time.monotonic(),
                "source": "base",
            }

    async def set_task_space_velocity(self, x: float, y: float, z: float) -> None:
        """Publish a linear end-effector velocity on /ee_cmd_vel."""
        x, y, z = float(x or 0), float(y or 0), float(z or 0)
        if x == 0 and y == 0 and z == 0:
            if self._pilot_drive and self._pilot_drive["source"] == "task":
                self._pilot_drive = None
                self._set_collision_monitor_feedback("clear")
            self._ee_cmd_vel.publish(_twist())
            return
        if self._is_drink_locked:
            self.get_logger().warning(
                "Ignoring setTaskSpaceVelocity while DrinkLock is enabled"
            )
            return
        if self._is_stopped_for_runstop():
            self.get_logger().warning(
                "Ignoring setTaskSpaceVelocity while robot is runstopped"
            )
            return
        await self._switch_mode("velocity")
        if self._is_drink_locked or self._is_stopped_for_runstop():
            return
        self.stop_execution()
        self._ee_cmd_vel.publish(_twist(x, y, z))
        key = f"{x},{y},{z}"
        if (
            not self._pilot_drive
            or self._pilot_drive["key"] != key
            or self._pilot_drive["source"] != "task"
        ):
            self._pilot_drive = {
                "key": key,
                "started_at": time.monotonic(),
                "source": "task",
            }

    def _joint_jog(self, joint: str, velocity: float) -> JointJog:
        return JointJog(
            joint_names=[joint],
            velocities=[float(velocity)],
            duration=logic.JOINT_VELOCITY_HEARTBEAT_MS / 1000,
        )

    async def set_joint_velocity(self, joint: Optional[str], velocity: float) -> None:
        """Publish a single-joint velocity with the heartbeat duration."""
        if not joint:
            return
        velocity = float(velocity or 0)
        if velocity == 0:
            self._joint_vel.publish(self._joint_jog(joint, 0.0))
            return
        if self._is_drink_locked and logic.is_drink_lock_blocked_joint(joint):
            self.get_logger().warning(
                f"Ignoring setJointVelocity for {joint} while DrinkLock is enabled"
            )
            return
        if self._is_stopped_for_runstop():
            self.get_logger().warning(
                "Ignoring setJointVelocity while robot is runstopped"
            )
            return
        await self._switch_mode("velocity")
        if (
            self._is_drink_locked and logic.is_drink_lock_blocked_joint(joint)
        ) or self._is_stopped_for_runstop():
            return
        self.stop_execution()
        self._joint_vel.publish(self._joint_jog(joint, velocity))

    # -------------------------------------------------- collision avoidance

    def _apply_collision_avoidance(self, enabled: bool) -> None:
        """Route teleop base commands by collision avoidance.

        With the limiter, its bypass_collision_monitor must confirm first, so the operator is never
        told avoidance is on while the limiter still bypasses it.
        """

        def adopt() -> None:
            self._collision_avoidance_enabled = enabled
            self._report_collision_avoidance()

        if self._limiter_set_params_srv is None:
            adopt()
            return

        async def run() -> None:
            parameter = ParameterMsg(
                name="bypass_collision_monitor",
                value=ParameterValue(
                    type=ParameterType.PARAMETER_BOOL, bool_value=not enabled
                ),
            )
            try:
                ok, reason = await self._set_parameter(
                    self._limiter_set_params_srv, parameter
                )
            except Exception as error:  # noqa: BLE001
                ok, reason = False, repr(error)
            if ok:
                adopt()
            else:
                self.get_logger().warning(
                    f"Could not set bypass_collision_monitor: {reason}"
                )
                self._report_collision_avoidance()

        self._spawn(run())

    def _report_collision_avoidance(self) -> None:
        self._emit(
            {
                "type": "collisionAvoidance",
                "enabled": self._collision_avoidance_enabled,
                "collisionMonitorActive": self._collision_monitor_active,
            }
        )

    async def _poll_collision_monitor(self) -> None:
        """collision_monitor only forwards /cmd_vel_nav once ACTIVE, so poll its lifecycle state."""
        try:
            response = await self._call(
                self._collision_monitor_state_srv,
                GetState.Request(),
                timeout=COLLISION_MONITOR_POLL_S,
            )
            active = response.current_state.id == LIFECYCLE_ACTIVE
        except Exception:  # noqa: BLE001 - not running
            active = False
        self._set_collision_monitor_active(active)

    def _set_collision_monitor_active(self, active: bool) -> None:
        if active == self._collision_monitor_active:
            return
        self._collision_monitor_active = active
        if active:
            # The limiter may not have been up when this node started.
            self._apply_collision_avoidance(self._collision_avoidance_enabled)
            self._spawn(self._subscribe_to_collision_monitor_output())
        else:
            self._unsubscribe_from_collision_monitor_output()
        self._report_collision_avoidance()
        self.get_logger().info(
            "collision_monitor ACTIVE: Drive -> /cmd_vel_nav"
            if active
            else "collision_monitor not active: Drive -> /cmd_vel (no obstacle stopping)"
        )

    async def _subscribe_to_collision_monitor_output(self) -> None:
        try:
            value = await self._get_parameter(
                self._collision_monitor_params_srv, "cmd_vel_out_topic"
            )
        except Exception as error:  # noqa: BLE001
            self.get_logger().warning(
                f"Could not read collision monitor output topic: {error!r}"
            )
            return
        if (
            value is None
            or value.type != ParameterType.PARAMETER_STRING
            or not value.string_value
        ):
            return
        if not self._collision_monitor_active:
            return  # It stopped while the call was in flight.
        name = (
            value.string_value
            if value.string_value.startswith("/")
            else f"/{value.string_value}"
        )
        self._unsubscribe_from_collision_monitor_output()
        subscribe: Any = (
            self.create_subscription
        )  # mypy cannot infer through the lambda
        self._collision_output_sub = subscribe(
            Twist,
            name,
            lambda m: self._post(self._on_cmd_vel_output, m),
            QoSProfile(depth=1, reliability=ReliabilityPolicy.BEST_EFFORT),
            callback_group=self._cb,
        )

    def _unsubscribe_from_collision_monitor_output(self) -> None:
        if self._collision_output_sub is not None:
            self.destroy_subscription(self._collision_output_sub)
            self._collision_output_sub = None

    def _on_cmd_vel_output(self, output: Twist) -> None:
        now = time.monotonic()
        if now - self._collision_output_last < COLLISION_OUTPUT_THROTTLE_S:
            return
        self._collision_output_last = now
        drive = self._pilot_drive
        # Skip output that may still answer the previous command.
        if (
            not drive
            or (now - drive["started_at"]) * 1000 < logic.COLLISION_FEEDBACK_SETTLE_MS
        ):
            return
        if not self._collision_avoidance_enabled or not self._collision_monitor_active:
            self._set_collision_monitor_feedback("clear")
            return
        self._set_collision_monitor_feedback(
            logic.classify_cmd_vel_output(
                drive["source"],
                output.linear.x,
                output.linear.y,
                output.angular.z,
                self._collision_monitor_action != COLLISION_DO_NOTHING,
            )
        )

    def _set_collision_monitor_feedback(self, status: str) -> None:
        if status == self._collision_monitor_feedback:
            return
        self._collision_monitor_feedback = status
        self._emit({"type": "collisionMonitorFeedback", "status": status})

    # ----------------------------------------------------------- map

    def get_occupancy_grid(self) -> None:
        """Send the map, retrying a miss up to OCCUPANCY_GRID_MAX_RETRIES times."""
        self._stop_occupancy_grid_poll()
        self._occupancy_grid_retries = 0
        self._occupancy_grid_request_id += 1
        self._spawn(self._request_occupancy_grid(self._occupancy_grid_request_id))

    async def _request_occupancy_grid(self, request_id: int) -> None:
        grid: Optional[OccupancyGrid] = None
        try:
            response = await self._call(self._get_map_srv, GetMap.Request())
            grid = response.map
        except (
            Exception
        ):  # noqa: BLE001 - map_server not running; slam_toolbox publishes /map instead
            grid = None
        if request_id != self._occupancy_grid_request_id:
            return
        if grid is None or grid.info.width * grid.info.height <= 0:
            grid = self._latest_map
        if grid is None or grid.info.width * grid.info.height <= 0:
            self._report_occupancy_grid_unavailable(request_id)
            return
        self._stop_occupancy_grid_poll()
        self._start_map_tf()
        header = _ros_to_dict(grid.header)
        info = _ros_to_dict(grid.info)
        for message in logic.chunk_occupancy_grid(header, info, list(grid.data)):
            self._emit(message)

    def _report_occupancy_grid_unavailable(self, request_id: int) -> None:
        self._stop_occupancy_grid_poll()
        self._emit({"type": "occupancyGridUnavailable"})
        if self._occupancy_grid_retries >= OCCUPANCY_GRID_MAX_RETRIES:
            return
        self._occupancy_grid_retries += 1

        def retry() -> None:
            self._occupancy_grid_retry = None
            if request_id == self._occupancy_grid_request_id:
                self._spawn(self._request_occupancy_grid(request_id))

        self._occupancy_grid_retry = self._loop.call_later(
            OCCUPANCY_GRID_RETRY_S, retry
        )

    def _stop_occupancy_grid_poll(self) -> None:
        if self._occupancy_grid_retry is not None:
            self._occupancy_grid_retry.cancel()
            self._occupancy_grid_retry = None

    def _start_map_tf(self) -> None:
        """Follow base_link in the map frame (what the robot page's map-frame TFClient did)."""
        if self._map_tf_task is not None and not self._map_tf_task.done():
            return

        async def follow() -> None:
            while True:
                await asyncio.sleep(1.0 / MAP_TF_RATE_HZ)
                try:
                    stamped = self._tf_buffer.lookup_transform(
                        "map", "base_link", Time()
                    )
                except Exception:  # noqa: BLE001 - not localized yet
                    continue
                t, r = stamped.transform.translation, stamped.transform.rotation
                transform = {
                    "translation": {"x": t.x, "y": t.y, "z": t.z},
                    "rotation": {"x": r.x, "y": r.y, "z": r.z, "w": r.w},
                }
                if not logic.transform_changed(self._map_tf_last, transform):
                    continue
                self._map_tf_last = transform
                if self._amcl_throttle.should_send(transform, time.monotonic() * 1000):
                    self._emit({"type": "amclPose", "message": transform})

        self._map_tf_task = self._loop.create_task(follow())
        self._tasks.add(self._map_tf_task)
        self._map_tf_task.add_done_callback(self._task_done)

    # ----------------------------------------------------- action statuses

    def _on_move_base_status(self, msg: GoalStatusArray) -> None:
        statuses = [s.status for s in msg.status_list]
        if not statuses:
            return
        for event, state in self._move_base_status.process(statuses):
            if event == "start_active":
                self.get_logger().info(
                    f"{MOVE_BASE_ACTION} has active goal on (re)load; following it"
                )
                self._toggle_base_only_collision(False)
            elif event == "terminal":
                self._toggle_base_only_collision(True)
            elif state is not None:
                self._handle_move_base_result(state)

    def _on_dock_status(self, msg: GoalStatusArray) -> None:
        statuses = [s.status for s in msg.status_list]
        if not statuses:
            return
        for event, state in self._dock_status.process(statuses):
            if event != "state" or state is None:
                continue
            if state["alert_type"] == "info" and self._dock_progress:
                state = {**state, "state": self._dock_progress}
            self._auto_dock_result(state)

    def _handle_move_base_result(self, state: dict) -> None:
        if state["state"] == logic.NAV_EXECUTING:
            self._toggle_base_only_collision(False)
        elif state["state"] in (
            logic.NAV_SUCCEEDED,
            logic.NAV_CANCELED,
            logic.NAV_FAILED,
        ):
            self.get_logger().info(
                f"Navigation finished with state: {state['state']}. Restoring base-only collision."
            )
            self._toggle_base_only_collision(True)
        self._move_base_result(state)

    def _move_base_result(self, state: dict) -> None:
        if state["state"] == logic.NAV_EXECUTING:
            self._nav_plan_active = True
        else:
            self._move_base_goal = None
            self._move_base_status.end()
            if self._nav_plan_active:
                self._nav_plan_active = False
                self._emit({"type": "navPlan", "points": []})
        self._emit_action("moveBaseState", state)

    def _auto_dock_result(self, state: dict) -> None:
        if state["alert_type"] != "info":
            self._dock_goal = None
            self._dock_status.end()
            self._dock_progress = None
        self._emit_action("autoDockState", state)

    def _undock_result(self, state: dict) -> None:
        if state["alert_type"] != "info":
            self._undock_goal = None
        self._emit_action("undockState", state)

    def _pregrasp_result(self, state: dict) -> None:
        self._emit_action("pregraspState", state)

    def _playback_result(self, state: str, alert_type: str) -> None:
        self._emit_action("playbackPosesState", logic.action_state(state, alert_type))

    # ------------------------------------------------------- trajectories

    def _trajectory_goal(
        self, spec: logic.TrajectorySpec
    ) -> FollowJointTrajectory.Goal:
        goal = FollowJointTrajectory.Goal()
        goal.trajectory.joint_names = list(spec.joint_names)
        for point in spec.points:
            if any(p is None for p in point.positions):
                raise ValueError("a joint in the pose has no current position")
            goal.trajectory.points.append(
                JointTrajectoryPoint(
                    positions=[float(p) for p in point.positions],
                    velocities=[float(v) for v in point.velocities],
                    time_from_start=Duration(sec=point.sec, nanosec=point.nanosec),
                )
            )
        return goal

    def _finish_later(self, delay: float, state: str, alert_type: str) -> None:
        self._loop.call_later(delay, self._playback_result, state, alert_type)

    async def execute_pose_goal(self, pose: dict) -> None:
        """Move the joints to one pose, in navigation mode."""
        if self._is_stopped_for_runstop():
            self.get_logger().warning(
                "Ignoring executePoseGoal while robot is runstopped"
            )
            self._playback_result(logic.MOVEMENT_CANCEL, "error")
            return
        stop_seq = self._trajectory_stop_seq
        await self._switch_mode("navigation")
        if self._trajectory_stop_seq != stop_seq or self._is_stopped_for_runstop():
            self.get_logger().warning("Ignoring executePoseGoal after stop/runstop")
            self._playback_result(logic.MOVEMENT_CANCEL, "error")
            return
        effective = (
            logic.filter_pose_for_drink_lock(pose) if self._is_drink_locked else pose
        )
        if not effective:
            self.get_logger().warning(
                "DrinkLock active: skipping executePoseGoal with only wrist/gripper joints"
            )
            self._playback_result(logic.MOVEMENT_EXECUTING, "info")
            self._finish_later(0.3, logic.MOVEMENT_SUCCESS, "info")
            return
        if logic.is_already_at_pose(effective, self._joints):
            self.get_logger().info(
                "Robot is already at target pose, skipping execution."
            )
            self._playback_result(logic.MOVEMENT_EXECUTING, "info")
            self._finish_later(1.0, logic.MOVEMENT_SUCCESS, "info")
            return
        self.stop_execution()
        try:
            spec = logic.make_pose_goal(
                effective, self._joints, self._velocities, 1.5, self._is_drink_locked
            )
            goal = self._trajectory_goal(spec)
        except ValueError as error:
            self.get_logger().warning(f"Cannot build pose goal: {error}")
            self._playback_result(logic.MOVEMENT_FAIL, "error")
            return
        record = _GoalRecord("pose")
        self._pose_goal = record
        status, result = await self._run_goal(self._trajectory_client, goal, record)
        self.get_logger().info(f"Pose goal ended with status {status}")
        if status == GoalStatus.STATUS_SUCCEEDED:
            if result.error_code == 0:
                self._playback_result(logic.MOVEMENT_SUCCESS, "info")
            return
        error_code = getattr(result, "error_code", -4) if status is not None else -4
        if error_code == 0:
            self._playback_result(logic.MOVEMENT_CANCEL, "error")
        else:
            self._playback_result(logic.MOVEMENT_FAIL, "error")

    async def execute_pose_goals(self, poses: list[dict]) -> None:
        """Play back a sequence of poses as one trajectory, with a duration +10% watchdog."""
        if self._is_stopped_for_runstop():
            self.get_logger().warning(
                "Ignoring executePoseGoals while robot is runstopped"
            )
            self._playback_result(logic.MOVEMENT_CANCEL, "error")
            return
        stop_seq = self._trajectory_stop_seq
        await self._switch_mode("navigation")
        if self._trajectory_stop_seq != stop_seq or self._is_stopped_for_runstop():
            self.get_logger().warning("Ignoring executePoseGoals after stop/runstop")
            self._playback_result(logic.MOVEMENT_CANCEL, "error")
            return
        effective = (
            logic.filter_poses_for_drink_lock(poses)
            if self._is_drink_locked
            else list(poses)
        )
        if not effective:
            self.get_logger().warning(
                "DrinkLock active: skipping executePoseGoals with only wrist/gripper joints"
            )
            self._playback_result(logic.MOVEMENT_EXECUTING, "info")
            self._finish_later(0.3, logic.MOVEMENT_SUCCESS, "info")
            return
        if all(logic.is_already_at_pose(p, self._joints) for p in effective):
            self.get_logger().info(
                "Robot is already at all target poses in sequence, skipping execution."
            )
            self._playback_result(logic.MOVEMENT_EXECUTING, "info")
            self._finish_later(1.0, logic.MOVEMENT_SUCCESS, "info")
            return

        self.stop_execution()
        self._cancel_pose_watchdog()
        try:
            spec = logic.make_pose_goals(
                effective, self._joints, self._velocities, 1.5, self._is_drink_locked
            )
            goal = self._trajectory_goal(spec)
        except ValueError as error:
            self.get_logger().warning(f"Cannot build playback goal: {error}")
            self._playback_result(logic.MOVEMENT_FAIL, "error")
            return
        self._playback_result(logic.MOVEMENT_EXECUTING, "info")

        record = _GoalRecord("playback")
        self._pose_goal = record
        duration = spec.duration_s
        final_pose = effective[-1]
        if duration > 0:

            def watchdog() -> None:
                self._pose_goal_watchdog = None
                if self._pose_goal is not record:
                    return
                self.get_logger().warning(
                    f"Trajectory watchdog expired ({duration * 1.1:.2f}s). Evaluating robot pose..."
                )
                at_final = logic.is_already_at_pose(final_pose, self._joints)
                record.cancel()
                self._pose_goal = None
                if at_final:
                    self._playback_result(logic.MOVEMENT_SUCCESS, "info")
                else:
                    self._playback_result(logic.MOVEMENT_FAIL, "error")

            self._pose_goal_watchdog = self._loop.call_later(duration * 1.1, watchdog)

        status, result = await self._run_goal(self._trajectory_client, goal, record)
        if self._pose_goal is not record:
            return
        self._cancel_pose_watchdog()
        self._pose_goal = None
        if status == GoalStatus.STATUS_SUCCEEDED:
            if result.error_code == 0:
                self._playback_result(logic.MOVEMENT_SUCCESS, "info")
            else:
                self._playback_result(logic.MOVEMENT_FAIL, "error")
            return
        error_code = getattr(result, "error_code", -4) if status is not None else -4
        self._playback_result(
            logic.MOVEMENT_CANCEL if error_code == 0 else logic.MOVEMENT_FAIL, "error"
        )

    def _cancel_pose_watchdog(self) -> None:
        if self._pose_goal_watchdog is not None:
            self._pose_goal_watchdog.cancel()
            self._pose_goal_watchdog = None

    async def execute_incremental_move(
        self, joint: Optional[str], increment: float
    ) -> None:
        """Step one joint by an increment, in navigation (position) mode."""
        if not joint:
            return
        if self._is_drink_locked and logic.is_drink_lock_blocked_joint(joint):
            self.get_logger().warning(
                f"Ignoring executeIncrementalMove for {joint} while DrinkLock is enabled"
            )
            return
        if self._is_stopped_for_runstop():
            self.get_logger().warning(
                "Ignoring executeIncrementalMove while robot is runstopped"
            )
            return
        stop_seq = self._trajectory_stop_seq
        await self._switch_mode("navigation")
        if (
            (self._is_drink_locked and logic.is_drink_lock_blocked_joint(joint))
            or self._trajectory_stop_seq != stop_seq
            or self._is_stopped_for_runstop()
        ):
            self.get_logger().warning(
                "Ignoring executeIncrementalMove after stop/runstop/DrinkLock"
            )
            return
        if not self._joints.has_state:
            self.get_logger().warning(
                "Ignoring executeIncrementalMove before the first joint state"
            )
            return
        current = (
            0.0
            if joint in logic.FLOATING_BASE_JOINTS
            else self._joints.get_joint_value(joint)
        )
        if current is None:
            self.get_logger().warning(
                f"Ignoring executeIncrementalMove for unknown joint {joint}"
            )
            return
        try:
            spec = logic.make_pose_goal(
                {joint: current + float(increment)},
                self._joints,
                self._velocities,
                0.5,
                self._is_drink_locked,
            )
            goal = self._trajectory_goal(spec)
        except ValueError as error:
            self.get_logger().warning(f"Cannot build incremental goal: {error}")
            return
        record = _GoalRecord("incremental")
        self._pose_goal = record
        status, _ = await self._run_goal(self._trajectory_client, goal, record)
        self.get_logger().debug(f"Incremental move ended with status {status}")
        if self._pose_goal is record:
            self._pose_goal = None

    def stop_execution(self, stop_trajectory_client: bool = False) -> None:
        """Stop autonomous clients; with stop_trajectory_client also cancel trajectories and zero velocities."""
        if stop_trajectory_client:
            self.stop_trajectory_client()
            self._cmd_vel.publish(_twist())
            self._ee_cmd_vel.publish(_twist())
        self._stop_autonomous_clients()

    def _stop_autonomous_clients(self) -> None:
        self.stop_move_base_client()
        self.stop_dock_robot_client()
        self.stop_undock_robot_client()
        self.stop_pregrasp()

    def stop_trajectory_client(self) -> None:
        """Cancel any trajectory goal and report a canceled playback if one was running."""
        self._trajectory_stop_seq += 1
        self._cancel_pose_watchdog()
        had_pose_goal = self._pose_goal is not None
        if self._pose_goal is not None:
            self._pose_goal.cancel()
        self._cancel_all_goals(self._trajectory_cancel_srv, "trajectory")
        self._pose_goal = None
        if had_pose_goal:
            self._playback_result(logic.MOVEMENT_CANCEL, "error")

    # ---------------------------------------------------------- navigation

    async def execute_move_base_goal(self, pose: dict) -> None:
        """Navigate to a map pose, undocking first if the robot is charging."""
        if self._is_stopped_for_runstop():
            self.get_logger().warning(
                "Ignoring executeMoveBaseGoal while robot is runstopped"
            )
            return
        if self._is_undocking_for_nav:
            # A newer goal replaces the one the robot is undocking for.
            self.stop_move_base_client(False)
        if self._is_charging and not await self._undock_for_navigation():
            return
        self._spawn(self._send_move_base_goal(pose))

    async def _undock_for_navigation(self) -> bool:
        old_nav_canceled = self._spawn_cancel_navigation()
        stop_seq = self._nav_stop_seq

        def is_canceled() -> bool:
            return stop_seq != self._nav_stop_seq

        def give_up(reason: dict) -> bool:
            self.get_logger().warning(f"Not navigating: {reason['state']}")
            self._is_undocking_for_nav = False
            self._move_base_result(reason)
            return False

        self._is_undocking_for_nav = True
        self._move_base_result(
            logic.action_state(
                "Undocking",
                "info",
                "AutoNav will start once the robot is off the dock.",
            )
        )
        await old_nav_canceled
        await self._switch_mode("navigation")
        if is_canceled():
            return False
        self.stop_trajectory_client()
        self.stop_dock_robot_client()

        start = self._odom_position
        outcome = await self._send_undock_goal()
        if is_canceled():
            return False
        if outcome == "canceled":
            return give_up(logic.action_state(logic.NAV_CANCELED, "error"))
        if outcome == "aborted":
            return give_up(
                logic.action_state(
                    "Couldn't undock",
                    "warning",
                    "Make sure the robot's right side is clear, then try again.",
                )
            )
        deadline = time.monotonic() + CHARGING_STOP_TIMEOUT_S
        while self._is_charging and time.monotonic() < deadline:
            await asyncio.sleep(0.1)
            if is_canceled():
                return False
        if self._is_charging:
            end = self._odom_position
            travel = (
                math.hypot(end[0] - start[0], end[1] - start[1])
                if start and end
                else 0.0
            )
            self.get_logger().warning(f"Still charging after undocking {travel:.2f} m")
            if travel >= UNDOCK_MIN_TRAVEL_M:
                return give_up(
                    logic.action_state(
                        "Robot moved but is still charging",
                        "warning",
                        "Is the robot tethered?",
                    )
                )
            return give_up(
                logic.action_state(
                    "Still on the dock",
                    "warning",
                    "The robot didn't move. Check that nothing is blocking it.",
                )
            )
        self._is_undocking_for_nav = False
        return True

    async def _send_move_base_goal(self, pose: dict) -> None:
        self._toggle_base_only_collision(False)
        goal = NavigateToPose.Goal()
        goal.pose.header.frame_id = "map"
        goal.pose.pose = _pose_from_dict(pose)
        record = _GoalRecord("navigate")
        self._move_base_goal = record
        # A new watch session: ignore historical SUCCEEDED until this goal shows up as active.
        self._move_base_status.begin()
        self._move_base_result(logic.action_state(logic.NAV_EXECUTING, "info"))

        def on_feedback(_feedback: Any) -> None:
            # Feedback proves this goal is live even if the status topic lags.
            if self._move_base_goal is record:
                self._move_base_status.seen_active = True

        status, result = await self._run_goal(
            self._move_base_client, goal, record, on_feedback
        )
        if self._move_base_goal is not None and self._move_base_goal is not record:
            return  # A newer goal replaced this one.
        if status == GoalStatus.STATUS_SUCCEEDED:
            self.get_logger().info("Navigation succeeded")
            self._move_base_result(logic.action_state(logic.NAV_SUCCEEDED, "success"))
        elif status == GoalStatus.STATUS_CANCELED:
            self._move_base_result(logic.action_state(logic.NAV_CANCELED, "error"))
        else:
            self.get_logger().info(f"Navigation failed: {status} {result!r}")
            self._move_base_result(logic.action_state(logic.NAV_FAILED, "error"))
        self._toggle_base_only_collision(True)

    def stop_move_base_client(self, cancel_all: bool = True) -> None:
        """Cancel navigation; reports a cancel if a goal was active."""
        self._nav_stop_seq += 1
        if self._is_undocking_for_nav:
            self._is_undocking_for_nav = False
            self.stop_undock_robot_client()
            self._move_base_result(logic.action_state(logic.NAV_CANCELED, "error"))
        had_active_goal = (
            self._move_base_goal is not None or self._move_base_status.watching
        )
        if cancel_all:
            self._cancel_all_goals(self._move_base_cancel_srv, "navigation")
        if self._move_base_goal is not None:
            self._move_base_goal.cancel()
        if had_active_goal:
            self._move_base_goal = None
            # The cancel below is the operator's answer; stop watching so a stale SUCCEEDED can't race it.
            self._move_base_status.end()
            self._toggle_base_only_collision(True)
            self._move_base_result(logic.action_state(logic.NAV_CANCELED, "error"))

    def _spawn_cancel_navigation(self) -> asyncio.Future:
        """Cancel every navigation goal; the returned future resolves once Nav2 took the request."""
        self.stop_move_base_client(False)
        done: asyncio.Future = self._loop.create_future()

        async def run() -> None:
            try:
                await self._call(
                    self._move_base_cancel_srv,
                    CancelGoal.Request(),
                    timeout=NAV_CANCEL_TIMEOUT_S,
                )
            except asyncio.TimeoutError:
                self.get_logger().warning("Timed out waiting for navigation to cancel")
            except Exception as error:  # noqa: BLE001
                self.get_logger().warning(f"Error canceling navigation: {error!r}")
            finally:
                if not done.done():
                    done.set_result(None)

        self._spawn(run())
        return done

    async def _is_navigation_active(self) -> bool:
        try:
            response = await self._call(
                self._bt_navigator_state_srv,
                GetState.Request(),
                timeout=NAV_STATE_TIMEOUT_S,
            )
        except asyncio.TimeoutError:
            self.get_logger().warning("Timed out asking whether Nav2 is up")
            return False
        except Exception:  # noqa: BLE001
            return False
        return response.current_state.id == LIFECYCLE_ACTIVE

    # ------------------------------------------------------------ docking

    async def execute_auto_dock(self, staging_pose: Optional[dict]) -> None:
        """Dock via /dock_robot, driving to a saved staging pose first when Nav2 is up."""
        aborted = logic.action_state("aborted", "error")
        if self._is_stopped_for_runstop():
            self.get_logger().warning(
                "Ignoring executeAutoDock while robot is runstopped"
            )
            self._auto_dock_result(aborted)
            return
        await self._switch_mode("navigation")
        # Wait for old navigation to be canceled; a late cancel would stop the dock's own drive.
        await self._spawn_cancel_navigation()
        is_nav_up = await self._is_navigation_active()
        if not is_nav_up and staging_pose:
            self.get_logger().info("Nav2 is not up: docking without the saved location")
            staging_pose = None
        if self._is_stopped_for_runstop():
            self._auto_dock_result(aborted)
            return

        # Stop other motion without cancelling /dock_robot right before sending; the server preempts.
        self.stop_trajectory_client()
        self._cmd_vel.publish(_twist())
        self._ee_cmd_vel.publish(_twist())

        goal = DockRobot.Goal()
        goal.use_dock_id = False
        goal.dock_id = ""
        goal.dock_type = "stretch4_dock"
        if staging_pose:
            goal.dock_pose.header.frame_id = "map"
            goal.dock_pose.pose = _pose_from_dict(staging_pose)
            goal.max_staging_time = DOCK_STAGING_TIMEOUT_S
            goal.navigate_to_staging_pose = True
        else:
            goal.max_staging_time = 0.0
            goal.navigate_to_staging_pose = False

        self._dock_session_epoch += 1
        epoch = self._dock_session_epoch
        self._dock_status.begin()
        self._dock_progress = logic.DOCK_PROGRESS_TEXT[0]
        self._auto_dock_result(logic.action_state(self._dock_progress, "info"))

        record = _GoalRecord("dock")
        self._dock_goal = record

        def on_feedback(feedback: Any) -> None:
            # Late feedback from a finished goal must not bring Stop back.
            if epoch != self._dock_session_epoch or self._dock_goal is None:
                return
            self._dock_status.seen_active = True
            progress = logic.DOCK_PROGRESS_TEXT.get(int(feedback.state))
            if progress and progress != self._dock_progress:
                self._dock_progress = progress
                self._auto_dock_result(logic.action_state(progress, "info"))

        status, result = await self._run_goal(
            self._dock_client, goal, record, on_feedback
        )
        self.get_logger().info(f"AutoDock ended with status {status}: {result!r}")
        if epoch != self._dock_session_epoch:
            return
        if status == GoalStatus.STATUS_SUCCEEDED:
            if self._dock_status.last_emitted is not None:
                return
            ok = bool(result.success)
            self._dock_status.last_emitted = (
                GoalStatus.STATUS_SUCCEEDED if ok else GoalStatus.STATUS_ABORTED
            )
            self._auto_dock_result(
                logic.action_state(
                    "succeeded" if ok else "aborted", "success" if ok else "error"
                )
            )
            return
        if (
            status is not None
            and getattr(result, "error_code", 0) == logic.DOCK_NOT_DETECTED_ERROR_CODE
        ):
            self._dock_status.last_emitted = GoalStatus.STATUS_ABORTED
            self._auto_dock_result(
                logic.action_state(
                    "can't find the dock, no dock location saved"
                    if is_nav_up and not staging_pose
                    else "can't find the dock",
                    "error",
                )
            )
            return
        if self._dock_status.last_emitted is not None:
            return
        self._dock_status.last_emitted = GoalStatus.STATUS_ABORTED
        self._auto_dock_result(aborted)

    def stop_dock_robot_client(self) -> None:
        """Cancel docking; /dock_robot/_action/status reports the end once the server unwinds."""
        if self._dock_goal is None and not self._dock_status.watching:
            return
        self._cancel_all_goals(self._dock_cancel_srv, "dock")
        if self._dock_goal is not None:
            self._dock_goal.cancel()

    async def execute_undock(self) -> None:
        """Undock via /undock_robot, in navigation mode."""
        aborted = logic.action_state("aborted", "error")
        if self._is_stopped_for_runstop():
            self.get_logger().warning(
                "Ignoring executeUndock while robot is runstopped"
            )
            self._undock_result(aborted)
            return
        await self._switch_mode("navigation")
        if self._is_stopped_for_runstop():
            self._undock_result(aborted)
            return
        self.stop_trajectory_client()
        self.stop_move_base_client()
        self.stop_dock_robot_client()
        self._undock_result(logic.action_state("undocking", "info"))
        outcome = await self._send_undock_goal()
        if outcome == "aborted":
            self._undock_result(aborted)
            return
        self._undock_result(
            logic.action_state(
                outcome, "success" if outcome == "succeeded" else "warning"
            )
        )

    async def _send_undock_goal(self) -> str:
        """Send the undock goal and wait. Returns succeeded, canceled or aborted."""
        record = _GoalRecord("undock")
        self._undock_goal = record
        goal = UndockRobot.Goal(dock_type="stretch4_dock", max_undocking_time=0.0)
        status, result = await self._run_goal(self._undock_client, goal, record)
        self.get_logger().info(f"Undock ended with status {status}: {result!r}")
        # Leave a newer undock's record alone, or Stop couldn't cancel it.
        if self._undock_goal is record:
            self._undock_goal = None
        if status == GoalStatus.STATUS_SUCCEEDED:
            return "succeeded" if result.success else "aborted"
        if status == GoalStatus.STATUS_CANCELED:
            return "canceled"
        return "aborted"

    def stop_undock_robot_client(self) -> None:
        if self._undock_goal is not None:
            self._undock_goal.cancel()

    # ---------------------------------------------------------- pre-grasp

    async def execute_pregrasp(
        self, camera: Optional[str], point: dict, speeds: dict, confirmed: bool
    ) -> None:
        """Move the gripper in front of the object at a point (fractions) of a camera stream."""
        self.stop_pregrasp()
        session = object()

        def report(state: str, alert_type: str) -> None:
            # A stopped or replaced pre-grasp has nothing more to say.
            if self._pregrasp_session is not session:
                return
            if alert_type != "info":
                self._pregrasp_session = None
                self._pregrasp_goal = None
            self._pregrasp_result(logic.action_state(state, alert_type))

        self._pregrasp_session = session
        if self._is_stopped_for_runstop():
            report("the robot is run-stopped", "error")
            return
        if self._pregrasp_client is None or self._pixel_to_point_srv is None:
            report("not available on this robot", "error")
            return

        source = "gripper"
        pixel: Optional[dict] = point
        if camera == "overhead":
            view = self._overhead_view
            if not view:
                report("waiting for the camera, try again", "error")
                return
            source = f"head_{view['camera']}"
            pixel = logic.overhead_point_to_camera(point, view)
        if not pixel:
            report("there is no image at that point", "error")
            return

        report("looking at the object", "info")
        self.stop_trajectory_client()
        self.stop_move_base_client()
        self.stop_dock_robot_client()
        self.stop_undock_robot_client()
        # The server needs this mode; switching here also tells the next jog to switch back.
        await self._switch_mode("navigation")

        try:
            response = await self._call(
                self._pixel_to_point_srv,
                PixelToPoint.Request(
                    camera=source,
                    u=float(pixel["u"]),
                    v=float(pixel["v"]),
                    normalized=True,
                ),
            )
        except Exception as error:  # noqa: BLE001
            self.get_logger().warning(f"Looking up the clicked point failed: {error!r}")
            report("not running on this robot", "error")
            return
        if self._pregrasp_session is not session:
            return
        if not response.success:
            report(response.message, "error")
            return
        if response.error > logic.MAX_PICK_ERROR and not confirmed:
            report(
                f"only {logic.describe_estimate(response.distance, response.error)} there. Move closer",
                "error",
            )
            return

        accuracy = logic.describe_error(response.error)

        def report_moving(state: str, alert_type: str) -> None:
            # Keep the accuracy in sight while the robot moves.
            report(
                f"{state} ({accuracy})" if alert_type == "info" else state, alert_type
            )

        goal = MoveToPregrasp.Goal(
            target=response.point,
            linear_speed=float(speeds.get("linear", 0.0) or 0.0),
            turn_speed=float(speeds.get("turn", 0.0) or 0.0),
            wrist_speed=float(speeds.get("wrist", 0.0) or 0.0),
        )
        record = _GoalRecord("pregrasp")
        self._pregrasp_goal = record
        status, result = await self._run_goal(
            self._pregrasp_client,
            goal,
            record,
            lambda feedback: report_moving(feedback.stage, "info"),
        )
        if status == GoalStatus.STATUS_SUCCEEDED:
            report_moving(result.message, "success")
        elif status == GoalStatus.STATUS_CANCELED:
            report_moving("canceled", "warning")
        elif status is None and result == "unavailable":
            report_moving("not running on this robot", "error")
        else:
            report_moving(
                logic.pregrasp_failure_message(
                    status == GoalStatus.STATUS_ABORTED,
                    getattr(result, "message", None),
                    result == "rejected",
                ),
                "error",
            )

    async def get_pregrasp_depth(self, camera: Optional[str]) -> None:
        """Send the depth of a camera stream, to show where objects can be picked."""
        if camera not in ("overhead", "gripper"):
            return
        now = time.monotonic()
        last = self._depth_map_requests.get(camera)
        if last is not None and now - last < DEPTH_MAP_TIMEOUT_S:
            return
        view = self._overhead_view if camera == "overhead" else None

        def reply(result: Any) -> None:
            self._emit(
                {
                    "type": "pregraspDepth",
                    "message": {"camera": camera, "result": result},
                }
            )

        if self._depth_map_srv is None or (camera == "overhead" and not view):
            reply("waiting for the camera")
            return
        self._depth_map_requests[camera] = now
        request = DepthMap.Request(
            camera=f"head_{view['camera']}" if view else "gripper",
            columns=DEPTH_MAP_COLUMNS,
            rows=DEPTH_MAP_ROWS,
        )
        try:
            response = await self._call(
                self._depth_map_srv, request, timeout=DEPTH_MAP_TIMEOUT_S
            )
        except Exception as error:  # noqa: BLE001
            self._depth_map_requests.pop(camera, None)
            self.get_logger().warning(f"Getting the depth map failed: {error!r}")
            reply("not running on this robot")
            return
        self._depth_map_requests.pop(camera, None)
        if not response.success:
            reply(response.message)
            return
        result = {
            "columns": DEPTH_MAP_COLUMNS,
            "rows": DEPTH_MAP_ROWS,
            # Encoded the way rosbridge sent uint8[]: base64.
            "distance": base64.b64encode(bytes(response.distance)).decode("ascii"),
            "error": base64.b64encode(bytes(response.error)).decode("ascii"),
        }
        if view:
            result = {"view": view, **result}
        reply(result)

    def stop_pregrasp(self) -> None:
        """Stop moving to an object, if the robot is."""
        if self._pregrasp_session is None:
            return
        if self._pregrasp_goal is not None:
            self._pregrasp_goal.cancel()
        self._pregrasp_session = None
        self._pregrasp_goal = None
        self._pregrasp_result(logic.action_state("canceled", "warning"))


__all__ = ["RosRobot", "LOSSY_TYPES", "ServiceUnavailable"]
