"""Joints and the base: joint states, the driver's mode, velocity control, trajectories and
playback, homing, run-stop and DrinkLock."""

from __future__ import annotations

import asyncio
import time
from typing import Optional

from action_msgs.msg import GoalStatus
from action_msgs.srv import CancelGoal
from builtin_interfaces.msg import Duration
from control_msgs.action import FollowJointTrajectory
from control_msgs.msg import JointJog
from diagnostic_msgs.msg import DiagnosticArray, DiagnosticStatus
from geometry_msgs.msg import Twist
from nav_msgs.msg import Odometry
from rcl_interfaces.msg import Parameter as ParameterMsg
from rcl_interfaces.msg import ParameterType, ParameterValue
from rcl_interfaces.srv import GetParameters, SetParameters
from sensor_msgs.msg import BatteryState, JointState
from std_msgs.msg import Bool, String
from std_srvs.srv import SetBool, Trigger
from trajectory_msgs.msg import JointTrajectoryPoint

from stretch4_web_teleop_server.ros_robot import logic
from stretch4_web_teleop_server.ros_robot.base import RobotBase
from stretch4_web_teleop_server.ros_robot.common import (
    COMMAND_QOS,
    FOLLOW_JOINT_TRAJECTORY_ACTION,
    LATCHED_QOS,
    PARAM_RETRY_LIMIT,
    PARAM_RETRY_S,
    STATE_QOS,
    STRETCH_DRIVER,
    STRETCH_PARAMS_TIMEOUT_S,
    GoalRecord,
    ros_to_dict,
    twist,
)


class JointsMixin(RobotBase):
    """Joints and the base: state, modes, velocity control, trajectories, run-stop and
    DrinkLock."""

    def _init_joints(self, tool: str) -> None:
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
        self._pose_goal: Optional[GoalRecord] = None
        self._pose_goal_watchdog: Optional[asyncio.TimerHandle] = None
        self._trajectory_stop_seq = 0

        self._subscribe(JointState, "/joint_states", self._on_joint_state, STATE_QOS)
        self._subscribe(JointState, "/joint_limits", self._on_joint_limits, STATE_QOS)
        self._subscribe(BatteryState, "/battery", self._on_battery, STATE_QOS)
        self._subscribe(Odometry, "/wheel_odom", self._on_odom, STATE_QOS)
        self._subscribe(String, "/mode", self._on_mode, LATCHED_QOS)
        self._subscribe(Bool, "/is_runstopped", self._on_runstopped, LATCHED_QOS)
        self._subscribe(
            DiagnosticArray,
            "/joint_states_diagnostics",
            self._on_joint_diagnostics,
            STATE_QOS,
        )
        self._subscribe(
            DiagnosticStatus, "/server_lease_holder", self._on_lease_holder, STATE_QOS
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

        self._driver_get_params_srv = self._client(
            GetParameters, f"{STRETCH_DRIVER}/get_parameters"
        )
        self._driver_set_params_srv = self._client(
            SetParameters, f"{STRETCH_DRIVER}/set_parameters"
        )
        self._home_srv = self._client(Trigger, "/home_the_robot")
        self._runstop_srv = self._client(SetBool, "/runstop_the_robot")
        self._base_only_collision_srv = self._client(SetBool, "/joystick_control")
        self._trajectory_cancel_srv = self._client(
            CancelGoal, f"{FOLLOW_JOINT_TRAJECTORY_ACTION}/_action/cancel_goal"
        )
        self._trajectory_client = self._action_client(
            FollowJointTrajectory, FOLLOW_JOINT_TRAJECTORY_ACTION
        )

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
        self._emit({"type": "odom", "message": ros_to_dict(msg)})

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
            self._ee_cmd_vel.publish(twist())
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
            self._cmd_vel.publish(twist())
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
        self._cmd_vel.publish(twist(lin_x, lin_y, 0.0, ang))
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
            self._ee_cmd_vel.publish(twist())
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
        self._ee_cmd_vel.publish(twist(x, y, z))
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

    def _playback_result(self, state: str, alert_type: str) -> None:
        self._emit_action("playbackPosesState", logic.action_state(state, alert_type))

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
        record = GoalRecord("pose")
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

        record = GoalRecord("playback")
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
        record = GoalRecord("incremental")
        self._pose_goal = record
        status, _ = await self._run_goal(self._trajectory_client, goal, record)
        self.get_logger().debug(f"Incremental move ended with status {status}")
        if self._pose_goal is record:
            self._pose_goal = None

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
