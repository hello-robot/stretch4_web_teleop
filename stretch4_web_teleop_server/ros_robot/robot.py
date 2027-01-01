"""RosRobot: the robot side of web teleop in ROS 2, put together from its areas.

It is the rclpy port of what the headless robot browser did through rosbridge
(src/pages/robot/tsx/robot.tsx and index.tsx): it turns operator commands into ROS topics,
services, actions and parameters, and turns ROS state into the telemetry messages the
operator interface reads."""

from __future__ import annotations

import asyncio
from typing import Callable

from std_srvs.srv import Trigger

from stretch4_web_teleop_server.ros_robot.collision import CollisionAvoidanceMixin
from stretch4_web_teleop_server.ros_robot.common import (
    COLLISION_MONITOR_POLL_S,
    NOT_ROS_COMMANDS,
    twist,
)
from stretch4_web_teleop_server.ros_robot.docking import DockingMixin
from stretch4_web_teleop_server.ros_robot.joints import JointsMixin
from stretch4_web_teleop_server.ros_robot.navigation import NavigationMixin
from stretch4_web_teleop_server.ros_robot.pregrasp import PregraspMixin


class RosRobot(
    JointsMixin, NavigationMixin, DockingMixin, PregraspMixin, CollisionAvoidanceMixin
):
    """Operator commands in, robot telemetry out, over ROS 2.

    Each area of the robot is a mixin with its own state, ROS interfaces and methods; this
    class puts them together, and routes operator commands to them.

    Args:
        emit: Thread-safe; called as emit(message, lossy) with a JSON-serialisable telemetry
            message shaped like the robot page's WebRTC messages. lossy is True only for state a
            newer message supersedes (validJointState, odom, amclPose).
        features: Feature flags: aruco_localization, pregrasp, ee_velocity_limiter,
            local_collision_avoidance.
        tool: The stretch tool name, from stretch4_body's robot params.
        loop: The asyncio loop every piece of state lives on: the server's own.
        node_name: ROS node name.
    """

    def __init__(
        self,
        emit: Callable[[dict, bool], None],
        features: dict[str, bool],
        tool: str,
        loop: asyncio.AbstractEventLoop,
        node_name: str = "web_teleop_server",
    ) -> None:
        super().__init__(emit, features, loop, node_name)
        self._init_joints(tool)
        self._init_navigation()
        self._init_docking()
        self._init_pregrasp()
        self._init_collision_avoidance()
        self._shutdown_srv = self._client(Trigger, "/system/shutdown")
        self._spawn(self._startup())

    async def shutdown(self) -> None:
        """Stop all motion, cancel goals and stop background work. Idempotent.

        Call destroy_node() afterwards, once the executor no longer spins this node; that
        destroys the subscriptions, service and action clients.
        """
        if self._closed:
            return
        self.stop_execution(True)
        self._stop_occupancy_grid_poll()
        self._cancel_pose_watchdog()
        self._closed = True
        current = asyncio.current_task()
        tasks = [task for task in self._tasks if task is not current]
        for task in tasks:
            task.cancel()
        # Let them unwind before the node is destroyed under them.
        if tasks:
            await asyncio.wait(tasks, timeout=2.0)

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

    async def _startup(self) -> None:
        """What the robot page did on connecting to rosbridge, past creating the interfaces."""
        self._start_periodic(self._poll_collision_monitor, COLLISION_MONITOR_POLL_S)
        # The limiter outlives this node; clear any bypass a previous session left on.
        self._apply_collision_avoidance(self._collision_avoidance_enabled)
        self._toggle_base_only_collision(True)
        self._spawn(self._load_stretch_params())
        self._spawn(self._load_max_ee_speed())

    def _session_start(self) -> None:
        self.stop_execution(True)
        self._amcl_throttle.reset()
        self._map_tf_last = None
        self._depth_map_requests.clear()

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

    def stop_execution(self, stop_trajectory_client: bool = False) -> None:
        """Stop autonomous clients; with stop_trajectory_client also cancel trajectories and zero velocities."""
        if stop_trajectory_client:
            self.stop_trajectory_client()
            self._cmd_vel.publish(twist())
            self._ee_cmd_vel.publish(twist())
        self._stop_autonomous_clients()

    def _stop_autonomous_clients(self) -> None:
        self.stop_move_base_client()
        self.stop_dock_robot_client()
        self.stop_undock_robot_client()
        self.stop_pregrasp()
