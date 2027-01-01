"""Collision avoidance: the collision monitor and the end-effector velocity limiter."""

from __future__ import annotations

import asyncio
import time
from typing import Any, Optional

from geometry_msgs.msg import Twist
from lifecycle_msgs.srv import GetState
from nav2_msgs.msg import CollisionMonitorState
from rcl_interfaces.msg import Parameter as ParameterMsg
from rcl_interfaces.msg import ParameterEvent, ParameterType, ParameterValue
from rcl_interfaces.srv import GetParameters, SetParameters
from rclpy.qos import QoSProfile, ReliabilityPolicy, qos_profile_parameter_events

from stretch4_web_teleop_server.ros_robot import logic
from stretch4_web_teleop_server.ros_robot.base import RobotBase
from stretch4_web_teleop_server.ros_robot.common import (
    COLLISION_DO_NOTHING,
    COLLISION_MONITOR_POLL_S,
    COLLISION_OUTPUT_THROTTLE_S,
    LIFECYCLE_ACTIVE,
    PARAM_RETRY_LIMIT,
    PARAM_RETRY_S,
    STATE_QOS,
)


class CollisionAvoidanceMixin(RobotBase):
    """Collision avoidance: the collision monitor, the end-effector velocity limiter, and
    feedback to the operator when either holds a drive back."""

    def _init_collision_avoidance(self) -> None:
        self._collision_monitor_active = False
        self._collision_avoidance_enabled = True
        self._collision_monitor_action = COLLISION_DO_NOTHING
        self._collision_monitor_feedback = "clear"
        self._collision_output_sub: Any = None
        self._collision_output_last = 0.0
        self._pilot_drive: Optional[dict] = None
        """The drive the operator is holding, to judge the collision monitor's output by."""

        self._subscribe(
            CollisionMonitorState,
            "/collision_monitor_state",
            self._on_collision_monitor_state,
            STATE_QOS,
        )
        self._subscribe(
            ParameterEvent,
            "/parameter_events",
            self._on_parameter_event,
            qos_profile_parameter_events,
        )
        self._collision_monitor_state_srv = self._client(
            GetState, "/collision_monitor/get_state"
        )
        self._collision_monitor_params_srv = self._client(
            GetParameters, "/collision_monitor/get_parameters"
        )
        self._limiter_set_params_srv = (
            self._client(
                SetParameters, f"/{logic.EE_VELOCITY_LIMITER_NODE}/set_parameters"
            )
            if self._ee_velocity_limiter
            else None
        )
        self._limiter_get_params_srv = self._client(
            GetParameters, f"/{logic.EE_VELOCITY_LIMITER_NODE}/get_parameters"
        )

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
