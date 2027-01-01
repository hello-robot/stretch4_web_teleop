"""Navigation: the occupancy grid, the robot's map pose, localization and Nav2 goals."""

from __future__ import annotations

import asyncio
import math
import time
from typing import Any, Optional

from action_msgs.msg import GoalStatus, GoalStatusArray
from action_msgs.srv import CancelGoal
from diagnostic_msgs.msg import DiagnosticArray
from geometry_msgs.msg import PoseWithCovarianceStamped
from lifecycle_msgs.srv import GetState
from nav2_msgs.action import NavigateToPose
from nav_msgs.msg import OccupancyGrid, Path
from nav_msgs.srv import GetMap
from rclpy.qos import qos_profile_action_status_default
from rclpy.time import Time
from std_srvs.srv import Trigger
from tf2_ros import Buffer, TransformListener

from stretch4_web_teleop_server.ros_robot import logic
from stretch4_web_teleop_server.ros_robot.base import RobotBase
from stretch4_web_teleop_server.ros_robot.common import (
    CHARGING_STOP_TIMEOUT_S,
    COMMAND_QOS,
    LATCHED_QOS,
    LIFECYCLE_ACTIVE,
    MAP_TF_RATE_HZ,
    MOVE_BASE_ACTION,
    NAV_CANCEL_TIMEOUT_S,
    NAV_PLAN_TOPIC,
    NAV_STATE_TIMEOUT_S,
    OCCUPANCY_GRID_MAX_RETRIES,
    OCCUPANCY_GRID_RETRY_S,
    STATE_QOS,
    UNDOCK_MIN_TRAVEL_M,
    GoalRecord,
    pose_from_dict,
    ros_to_dict,
)


class NavigationMixin(RobotBase):
    """Navigation: the map, the map pose, localization and Nav2 goals."""

    def _init_navigation(self) -> None:
        self._move_base_goal: Optional[GoalRecord] = None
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
        self._occupancy_grid_request_id = 0
        self._occupancy_grid_retries = 0
        self._occupancy_grid_retry: Optional[asyncio.TimerHandle] = None
        self._latest_map: Optional[OccupancyGrid] = None
        self._map_tf_task: Optional[asyncio.Task] = None
        self._map_tf_last: Optional[dict] = None
        self._amcl_throttle = logic.AmclPoseThrottle()

        self._subscribe(Path, NAV_PLAN_TOPIC, self._on_nav_plan, STATE_QOS)
        self._subscribe(
            DiagnosticArray,
            "/localization/status",
            self._on_localization_status,
            LATCHED_QOS,
        )
        self._subscribe(OccupancyGrid, "/map", self._on_map, LATCHED_QOS)
        self._subscribe(
            GoalStatusArray,
            f"{MOVE_BASE_ACTION}/_action/status",
            self._on_move_base_status,
            qos_profile_action_status_default,
        )
        self._initial_pose = self.create_publisher(
            PoseWithCovarianceStamped, "/initialpose", COMMAND_QOS
        )
        self._seed_localization_srv = self._client(Trigger, "/seed_localization")
        self._global_localization_srv = self._client(
            Trigger, "/static_global_localization/localize"
        )
        self._get_map_srv = self._client(GetMap, "/map_server/map")
        self._bt_navigator_state_srv = self._client(GetState, "/bt_navigator/get_state")
        self._move_base_cancel_srv = self._client(
            CancelGoal, f"{MOVE_BASE_ACTION}/_action/cancel_goal"
        )
        self._move_base_client = self._action_client(NavigateToPose, MOVE_BASE_ACTION)
        self._tf_buffer = Buffer()
        self._tf_listener = TransformListener(self._tf_buffer, self)

    def _on_map(self, msg: OccupancyGrid) -> None:
        """slam_toolbox's live map, for when map_server is not running."""
        self._latest_map = msg

    def _on_nav_plan(self, msg: Path) -> None:
        if not self._nav_plan_active:
            return
        points = logic.thin_nav_plan(
            (p.pose.position.x, p.pose.position.y) for p in msg.poses
        )
        self._emit({"type": "navPlan", "points": points})

    def _on_localization_status(self, msg: DiagnosticArray) -> None:
        if not msg.status:
            return
        status = logic.parse_localization_status(
            [(kv.key, kv.value) for kv in msg.status[0].values]
        )
        self._emit({"type": "localizationStatus", "message": status})

    def set_initial_pose(self, pose: dict) -> None:
        """Seed localization with an operator-chosen map-frame pose on /initialpose."""
        msg = PoseWithCovarianceStamped()
        msg.header.frame_id = "map"
        msg.header.stamp = self.get_clock().now().to_msg()
        position = pose.get("position") or {}
        msg.pose.pose = pose_from_dict(
            {"position": {**position, "z": 0.0}, "orientation": pose.get("orientation")}
        )
        covariance = [0.0] * 36
        covariance[0] = 0.05
        covariance[7] = 0.05
        covariance[35] = 0.03
        msg.pose.covariance = covariance
        self._initial_pose.publish(msg)
        self.get_logger().info(f"Published /initialpose {pose}")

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
        header = ros_to_dict(grid.header)
        info = ros_to_dict(grid.info)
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
        goal.pose.pose = pose_from_dict(pose)
        record = GoalRecord("navigate")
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
