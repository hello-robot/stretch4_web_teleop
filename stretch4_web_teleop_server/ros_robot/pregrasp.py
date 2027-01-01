"""Pre-grasp (@flag pregrasp): move the gripper in front of an object clicked in a camera
view, through stretch_grasp."""

from __future__ import annotations

import base64
import time
from typing import Any, Optional

from action_msgs.msg import GoalStatus

from stretch4_web_teleop_server.ros_robot import logic
from stretch4_web_teleop_server.ros_robot.base import RobotBase
from stretch4_web_teleop_server.ros_robot.common import (
    DEPTH_MAP_COLUMNS,
    DEPTH_MAP_ROWS,
    DEPTH_MAP_SERVICE,
    DEPTH_MAP_TIMEOUT_S,
    PIXEL_TO_POINT_SERVICE,
    PREGRASP_ACTION,
    DepthMap,
    GoalRecord,
    MoveToPregrasp,
    PixelToPoint,
)


class PregraspMixin(RobotBase):
    """Pre-grasp: moving the gripper in front of an object the operator clicked."""

    def _init_pregrasp(self) -> None:
        self._pregrasp_enabled = (
            bool(self._features.get("pregrasp", False)) and MoveToPregrasp is not None
        )
        self._pregrasp_goal: Optional[GoalRecord] = None
        self._pregrasp_session: Optional[object] = None
        self._depth_map_requests: dict[str, float] = {}
        self._overhead_view: Optional[dict] = None
        """Which camera the overhead stream shows, and how it is cropped and rotated."""

        self._pregrasp_client = None
        self._pixel_to_point_srv = None
        self._depth_map_srv = None
        if self._pregrasp_enabled:
            self._pregrasp_client = self._action_client(MoveToPregrasp, PREGRASP_ACTION)
            self._pixel_to_point_srv = self._client(
                PixelToPoint, PIXEL_TO_POINT_SERVICE
            )
            self._depth_map_srv = self._client(DepthMap, DEPTH_MAP_SERVICE)

    def _pregrasp_result(self, state: dict) -> None:
        self._emit_action("pregraspState", state)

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
        record = GoalRecord("pregrasp")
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
