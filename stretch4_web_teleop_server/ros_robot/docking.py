"""Docking: driving onto the charger, and off it."""

from __future__ import annotations

from typing import Any, Optional

from action_msgs.msg import GoalStatus, GoalStatusArray
from action_msgs.srv import CancelGoal
from nav2_msgs.action import DockRobot, UndockRobot
from rclpy.qos import qos_profile_action_status_default

from stretch4_web_teleop_server.ros_robot import logic
from stretch4_web_teleop_server.ros_robot.base import RobotBase
from stretch4_web_teleop_server.ros_robot.common import (
    DOCK_ROBOT_ACTION,
    DOCK_STAGING_TIMEOUT_S,
    UNDOCK_ROBOT_ACTION,
    GoalRecord,
    pose_from_dict,
    twist,
)


class DockingMixin(RobotBase):
    """Docking and undocking, with the nav2 docking servers."""

    def _init_docking(self) -> None:
        self._dock_goal: Optional[GoalRecord] = None
        self._dock_status = logic.TrackedGoalStatus(
            "docking", "canceled", "succeeded", "aborted", "warning"
        )
        self._dock_session_epoch = 0
        self._dock_progress: Optional[str] = None
        self._undock_goal: Optional[GoalRecord] = None

        self._subscribe(
            GoalStatusArray,
            f"{DOCK_ROBOT_ACTION}/_action/status",
            self._on_dock_status,
            qos_profile_action_status_default,
        )
        self._dock_cancel_srv = self._client(
            CancelGoal, f"{DOCK_ROBOT_ACTION}/_action/cancel_goal"
        )
        self._dock_client = self._action_client(DockRobot, DOCK_ROBOT_ACTION)
        self._undock_client = self._action_client(UndockRobot, UNDOCK_ROBOT_ACTION)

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
        self._cmd_vel.publish(twist())
        self._ee_cmd_vel.publish(twist())

        goal = DockRobot.Goal()
        goal.use_dock_id = False
        goal.dock_id = ""
        goal.dock_type = "stretch4_dock"
        if staging_pose:
            goal.dock_pose.header.frame_id = "map"
            goal.dock_pose.pose = pose_from_dict(staging_pose)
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

        record = GoalRecord("dock")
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
        record = GoalRecord("undock")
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
