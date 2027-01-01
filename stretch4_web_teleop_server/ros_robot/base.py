"""The ROS node under RosRobot, and the plumbing between rclpy and the asyncio loop."""

from __future__ import annotations

import asyncio
import time
from typing import TYPE_CHECKING, Any, Callable, Coroutine, Optional

import rclpy
from action_msgs.srv import CancelGoal
from rcl_interfaces.msg import Parameter as ParameterMsg
from rcl_interfaces.msg import ParameterType, ParameterValue
from rcl_interfaces.srv import GetParameters, SetParameters
from rclpy.action import ActionClient
from rclpy.callback_groups import ReentrantCallbackGroup
from rclpy.node import Node
from std_srvs.srv import Trigger

from stretch4_web_teleop_server.ros_robot import logic
from stretch4_web_teleop_server.ros_robot.common import (
    LOSSY_TYPES,
    SERVICE_CALL_TIMEOUT_S,
    SERVICE_READY_TIMEOUT_S,
    GoalRecord,
    ServiceUnavailable,
    action_message,
)


class RobotBase(Node):
    """The ROS node and the plumbing every area uses.

    Every piece of mutable state lives on one asyncio loop, the server's own, like the
    single JavaScript thread the robot page ran on. ROS callbacks (from the executor's
    threads) and operator commands are posted onto it, and rclpy futures are bridged into
    it, so no executor thread ever blocks waiting on ROS.
    """

    def __init__(
        self,
        emit: Callable[[dict, bool], None],
        features: dict[str, bool],
        loop: asyncio.AbstractEventLoop,
        node_name: str,
    ) -> None:
        super().__init__(node_name)
        self._emit_fn = emit
        self._features = dict(features)
        self._ee_velocity_limiter = bool(features.get("ee_velocity_limiter", False))
        self._cb = ReentrantCallbackGroup()
        self._closed = False
        self._loop = loop
        self._tasks: set[asyncio.Task] = set()

    if TYPE_CHECKING:
        # What the areas use of each other. RosRobot combines the mixins that provide
        # them; declaring them here keeps each area's dependencies on the others in one
        # place, and lets mypy check them.

        # joints.py
        _is_charging: bool
        _odom_position: Optional[tuple[float, float]]
        _velocities: logic.JointVelocityTable
        _ee_cmd_vel: Any

        @property
        def _cmd_vel(self) -> Any:
            ...

        def _is_stopped_for_runstop(self) -> bool:
            ...

        async def _switch_mode(self, mode: str) -> None:
            ...

        def _toggle_base_only_collision(self, value: bool) -> None:
            ...

        def stop_trajectory_client(self) -> None:
            ...

        # navigation.py
        def stop_move_base_client(self, cancel_all: bool = True) -> None:
            ...

        def _spawn_cancel_navigation(self) -> asyncio.Future:
            ...

        async def _is_navigation_active(self) -> bool:
            ...

        # docking.py
        def stop_dock_robot_client(self) -> None:
            ...

        def stop_undock_robot_client(self) -> None:
            ...

        async def _send_undock_goal(self) -> str:
            ...

        # collision.py
        _pilot_drive: Optional[dict]

        def _set_collision_monitor_feedback(self, status: str) -> None:
            ...

        # robot.py
        def stop_execution(self, stop_trajectory_client: bool = False) -> None:
            ...

    def _subscribe(
        self, msg_type: Any, topic: str, handler: Callable[[Any], None], qos: Any
    ) -> Any:
        """Subscribe on the executor; `handler` runs on the loop."""
        create: Any = self.create_subscription  # mypy cannot infer through the lambda
        return create(
            msg_type,
            topic,
            lambda msg: self._post(handler, msg),
            qos,
            callback_group=self._cb,
        )

    def _client(self, srv_type: Any, name: str) -> Any:
        return self.create_client(srv_type, name, callback_group=self._cb)

    def _action_client(self, action_type: Any, name: str) -> ActionClient:
        return ActionClient(self, action_type, name, callback_group=self._cb)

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
        self._emit(action_message(type_, state))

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
        record: GoalRecord,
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

    async def _get_parameter(self, client, name: str) -> Optional[ParameterValue]:
        response = await self._call(client, GetParameters.Request(names=[name]))
        if (
            not response.values
            or response.values[0].type == ParameterType.PARAMETER_NOT_SET
        ):
            return None
        return response.values[0]

    async def _set_parameter(self, client, parameter: ParameterMsg) -> tuple[bool, str]:
        response = await self._call(
            client, SetParameters.Request(parameters=[parameter])
        )
        result = response.results[0] if response.results else None
        return bool(result and result.successful), (
            result.reason if result else "no result"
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
