"""Grasping overlays for the gripper camera, without ROS.

Draws, in this order, over the right gripper camera image:
1. An RGB-D surface point heatmap (JET colormap).
2. The compliant fingertip swept volume manifold (translucent mesh).
3. The tool grasp center (TCP) reticle, colored by how many depth points sit in front
   of the fingertips: red below 100 points, yellow from 100 to 1000, green above 1000
   when they are also near (< 0.20 m).
4. An artificial horizon aligned with wrist pitch and roll.
5. A schematic of the base, arm extension and wrist yaw.

The grasp center and swept volume come from the calibrated stretch4_compliant_gripper
model. On robots without that repo or its calibration, or with a tool other than the
SG4 configured, the grasp center falls back to grasp_center_link in the stretch4_urdf
model, and the swept volume is unavailable.

`web_teleop_server` feeds it `SensorClient` RGB-D frames, and `grasping_perception_node`
feeds it ROS topics for RViz.
"""

import logging
import os
import sys
import threading
from typing import Any, Mapping

import numpy as np

from stretch4_web_teleop_server.overlay_utils import (
    COLOR_MANIFOLD,
    COLOR_WHITE,
    DEFAULT_ARM_LIMITS,
    DEFAULT_ICON_SCALE,
    DEFAULT_KEEPOUT_SLICE_DEG,
    DEFAULT_LIFT_LIMITS,
    DEFAULT_PITCH_LIMITS,
    DEFAULT_ROLL_LIMITS,
    DEFAULT_TCP_Z,
    DEFAULT_YAW_LIMITS,
    GRASP_Z_MAX_DEFAULT,
    N_POINTS_MIN_GREEN,
    N_POINTS_MIN_YELLOW,
    RETICLE_RADIUS_M,
    STATE_RED,
    WINDOW_HALF_WIDTH_M,
    Z_NEAR_M,
    apply_gripper_cam_depth_overlay,
    compute_reticle_pixel_radius,
    compute_reticle_window_mask,
    compute_swept_volume_mask,
    draw_horizon_line_overlay,
    draw_reticle_overlay,
    draw_robot_icon_overlay,
    evaluate_reticle_depth_state,
    project_point_to_pixel,
    project_points_to_pixels,
    render_swept_volume_manifold,
)

COMPLIANT_TOOL_PREFIX: str = "eoa_wrist_dw4_tool_sg4"  # Matches all SG4 versions
MAX_OPEN_PCT: float = 280.0  # Maximum physical gripper opening percentage

# Joint names, in the order they are tried, for each joint the overlays read. Covers the
# ROS /joint_states names and the stretch4_body status names SensorClient frames carry.
_JOINT_ALIASES: dict[str, tuple[str, ...]] = {
    "lift": ("joint_lift", "lift_joint", "lift"),
    "arm": ("arm_joint", "joint_arm", "arm"),
    "yaw": ("wrist_yaw", "wrist_yaw_joint", "joint_wrist_yaw"),
    "pitch": ("wrist_pitch", "wrist_pitch_joint", "joint_wrist_pitch"),
    "roll": ("wrist_roll", "wrist_roll_joint", "joint_wrist_roll"),
    "gripper": ("gripper_joint", "stretch_gripper", "joint_gripper_finger_left"),
}
_ARM_STAGES: tuple[str, ...] = (
    "arm_l1_joint",
    "arm_l2_joint",
    "arm_l3_joint",
    "arm_l4_joint",
    "joint_arm_l1",
    "joint_arm_l2",
    "joint_arm_l3",
    "joint_arm_l4",
)

_compliant_gripper_modules: tuple[Any, Any, Any] | None = None


def _import_compliant_gripper() -> tuple[Any, Any, Any]:
    """Import the optional stretch4_compliant_gripper modeling package.

    Returns:
        (calibration_utils, FingertipVisualizer, SweptVolumeModel), each None when the
        package is not installed.
    """
    global _compliant_gripper_modules
    if _compliant_gripper_modules is not None:
        return _compliant_gripper_modules
    gripper_pkg_dir = os.path.join(
        os.path.expanduser("~"), "repos/stretch4_compliant_gripper/src"
    )
    if gripper_pkg_dir not in sys.path:
        sys.path.insert(0, gripper_pkg_dir)
    try:
        from stretch4_gripper_modeling_and_control import calibration_utils as cu
        from stretch4_gripper_modeling_and_control.fingertip_visualizer import (
            FingertipVisualizer,
        )
        from stretch4_gripper_modeling_and_control.swept_volume_model import (
            SweptVolumeModel,
        )

        _compliant_gripper_modules = (cu, FingertipVisualizer, SweptVolumeModel)
    except ImportError:
        _compliant_gripper_modules = (None, None, None)
    return _compliant_gripper_modules


def normalize_joint_positions(joints: Mapping[str, float]) -> dict[str, float]:
    """Pick the joints the overlays read out of a name to position mapping.

    Args:
        joints: Joint positions by any of the names in `_JOINT_ALIASES`, or by the
            telescoping arm stage names, which are summed.

    Returns:
        Positions under the canonical keys lift, arm, yaw, pitch, roll and gripper.
        Joints that are missing are left out.
    """
    positions: dict[str, float] = {}
    for key, aliases in _JOINT_ALIASES.items():
        for alias in aliases:
            if alias in joints:
                positions[key] = float(joints[alias])
                break
    if "arm" not in positions:
        stages = [float(joints[name]) for name in _ARM_STAGES if name in joints]
        if stages:
            positions["arm"] = float(sum(stages))
    return positions


class GripperOverlay:
    """Renders the grasping overlays onto gripper camera frames.

    Thread-safe: joint positions, intrinsics and toggles may be updated from any thread
    while another thread renders.
    """

    def __init__(
        self,
        use_compliant_gripper_calibration: bool = True,
        logger: logging.Logger | Any | None = None,
    ) -> None:
        """Load the gripper model and URDF limits.

        Args:
            use_compliant_gripper_calibration: Use the stretch4_compliant_gripper
                calibration for the grasp center when it is available. False always uses
                the stretch4_urdf grasp center.
            logger: A `logging.Logger`, or an rclpy logger (which spells warning() the
                same way). Defaults to this module's logger.
        """
        self.log = logger if logger is not None else logging.getLogger(__name__)

        # Feature toggle states
        self.processing_enabled: bool = True
        self.show_swept_volume: bool = False
        self.show_depth_points: bool = True
        self.show_reticle: bool = True
        self.show_horizon: bool = True
        self.show_robot_icon: bool = True
        self.max_open: float = MAX_OPEN_PCT

        self._lock = threading.RLock()
        self.joint_positions: dict[str, float] = {
            "lift": 0.0,
            "arm": 0.0,
            "yaw": 0.0,
            "pitch": 0.0,
            "roll": 0.0,
            "gripper": 0.0,
        }
        self.joint_limits = self._load_urdf_joint_limits()

        # Camera intrinsics
        self.camera_matrix: np.ndarray | None = None
        self.distortion_coefficients: np.ndarray | None = None

        # Tool Grasp Center Point (TCP) projection
        self.grasp_center_2d: tuple[float, float] | None = None
        self.grasp_center_3d_cam: np.ndarray | None = None
        self.grasp_center_radius_px: float = 9.0

        # Calibrated compliant fingertip model, or None to use the URDF grasp center
        self.fingertip_model: Any | None = self._load_fingertip_model(
            use_compliant_gripper_calibration
        )

        # Compliant fingertip swept volume trajectory geometry
        self.swept_volume_data: list[dict[str, Any]] = []
        self.grasp_z_max: float = GRASP_Z_MAX_DEFAULT
        self.grasp_z_near: float = Z_NEAR_M

        # Real-time statistics & state
        self.num_window_pts: int = 0
        self.num_near_window_pts: int = 0
        self.reticle_state: int = STATE_RED

    # ------------------------------------------------------------------ setup

    def _load_fingertip_model(self, use_calibration: bool) -> Any | None:
        """Load the calibrated compliant fingertip model, if it applies to this robot.

        The calibration file stays on the robot when the tool is changed, so the
        configured tool is checked before using it.

        Args:
            use_calibration: False skips the model and uses the URDF grasp center.

        Returns:
            A FingertipVisualizer, or None if the calibration is disabled, the
            configured tool is not an SG4, stretch4_compliant_gripper is not installed,
            or the gripper has not been calibrated.
        """
        if not use_calibration:
            self.log.info(
                "Using the URDF grasp center without a swept volume, because "
                "use_compliant_gripper_calibration is false."
            )
            return None

        try:
            from stretch4_urdf import get_robot_params

            _, _, tool_name = get_robot_params()
        except Exception as err:
            tool_name = None
            self.log.warning(f"Could not read the configured tool: {err}")

        cu, fingertip_visualizer, swept_volume_model = _import_compliant_gripper()
        if not (tool_name or "").startswith(COMPLIANT_TOOL_PREFIX):
            reason = f"the configured tool is not an SG4 (tool: {tool_name})"
        elif fingertip_visualizer is None or swept_volume_model is None or cu is None:
            reason = "stretch4_compliant_gripper is not installed"
        else:
            model_path = cu.get_default_model_path()
            if not model_path:
                reason = "no compliant gripper calibration was found"
            else:
                try:
                    return fingertip_visualizer(model_path)
                except Exception as err:
                    reason = f"'{model_path}' could not be loaded: {err}"

        self.log.warning(
            f"Using the URDF grasp center without a swept volume, because {reason}."
        )
        return None

    def _load_urdf_joint_limits(self) -> dict[str, tuple[float, float]]:
        """Load joint limits from the robot's calibrated (or default) URDF.

        Returns:
            Dictionary mapping canonical joint names to (lower, upper) limits.
        """
        limits = {
            "lift": DEFAULT_LIFT_LIMITS,
            "arm": DEFAULT_ARM_LIMITS,
            "yaw": DEFAULT_YAW_LIMITS,
            "pitch": DEFAULT_PITCH_LIMITS,
            "roll": DEFAULT_ROLL_LIMITS,
        }
        try:
            from stretch4_urdf import get_joint_limits, get_urdf_from_robot_params

            urdf_limits = get_joint_limits(get_urdf_from_robot_params())
            for joint_name, canonical_key in (
                ("lift_joint", "lift"),
                ("joint_lift", "lift"),
                ("wrist_yaw_joint", "yaw"),
                ("joint_wrist_yaw", "yaw"),
                ("wrist_pitch_joint", "pitch"),
                ("joint_wrist_pitch", "pitch"),
                ("wrist_roll_joint", "roll"),
                ("joint_wrist_roll", "roll"),
            ):
                if joint_name in urdf_limits:
                    limits[canonical_key] = urdf_limits[joint_name]
            self.log.info(f"Loaded {len(urdf_limits)} URDF joint limits.")
        except Exception as err:
            self.log.warning(f"Could not load URDF joint limits: {err}")
        return limits

    # ----------------------------------------------------------------- inputs

    def update_joint_positions(self, joints: Mapping[str, float]) -> None:
        """Record the latest joint positions.

        Args:
            joints: Joint positions by ROS or stretch4_body name; see
                `normalize_joint_positions`.
        """
        positions = normalize_joint_positions(joints)
        with self._lock:
            self.joint_positions.update(positions)

    def set_intrinsics(
        self, camera_matrix: np.ndarray, distortion_coefficients: np.ndarray | None
    ) -> None:
        """Set the gripper camera intrinsics, and project the grasp center with them.

        Only the first valid set is used: the calibration does not change while the
        process runs, and reprojecting the swept volume every frame is expensive.

        Args:
            camera_matrix: 3x3 camera matrix of the image the overlays are drawn on.
            distortion_coefficients: OpenCV distortion coefficients, or None for none.
        """
        camera_matrix = np.asarray(camera_matrix, dtype=np.float32).reshape(3, 3)
        if camera_matrix[0, 0] <= 0:
            self.log.warning("Ignoring a gripper camera matrix with fx <= 0.")
            return
        with self._lock:
            if self.camera_matrix is not None:
                return
            self.camera_matrix = camera_matrix
            if distortion_coefficients is None or len(distortion_coefficients) == 0:
                self.distortion_coefficients = np.zeros(5, dtype=np.float32)
            else:
                self.distortion_coefficients = np.asarray(
                    distortion_coefficients, dtype=np.float32
                ).ravel()
            self._init_tcp_reticle_projection()
            if self.fingertip_model is not None and not self.swept_volume_data:
                self._init_swept_volume_model(max_open=self.max_open)

    @property
    def has_intrinsics(self) -> bool:
        return self.camera_matrix is not None

    # ------------------------------------------------------------- projection

    def _init_tcp_reticle_projection(self) -> None:
        """Compute the projected pixel location and radius of the TCP reticle."""
        if self.camera_matrix is None or self.camera_matrix[0, 0] <= 0:
            self.log.warning(
                "Camera matrix not available; cannot compute TCP reticle projection."
            )
            return

        grasp_center_3d, source_desc = self._compute_3d_grasp_center()
        if grasp_center_3d is None:
            return
        self.grasp_center_3d_cam = grasp_center_3d.ravel()
        xyz = ", ".join(f"{c:.4f}" for c in self.grasp_center_3d_cam)
        self.log.info(f"Grasp center ({xyz}) m from {source_desc}.")
        u, v = project_point_to_pixel(
            self.grasp_center_3d_cam,
            self.camera_matrix,
            self.distortion_coefficients,
        )
        self.grasp_center_2d = (u, v)

        fx = float(self.camera_matrix[0, 0])
        z_tcp = float(self.grasp_center_3d_cam[2])
        self.grasp_center_radius_px = compute_reticle_pixel_radius(
            fx=fx,
            z_tcp=z_tcp,
            reticle_radius_m=RETICLE_RADIUS_M,
            default_radius_px=9.0,
        )

        if self.fingertip_model is None:
            # The default depth bounds describe the compliant gripper. Pull them in for
            # shorter tools (e.g. the parallel jaw gripper) so that points well beyond
            # the grasp center are not counted as graspable.
            margin = GRASP_Z_MAX_DEFAULT - DEFAULT_TCP_Z
            self.grasp_z_max = min(GRASP_Z_MAX_DEFAULT, z_tcp + margin)
            self.grasp_z_near = min(Z_NEAR_M, z_tcp)

    def _compute_3d_grasp_center(self) -> tuple[np.ndarray | None, str]:
        """Compute the tool grasp center in the camera frame.

        Returns:
            The (3,) position, or None, and a description of where it came from.
        """
        grasp_center_3d = None
        source_desc = ""

        if self.fingertip_model is not None:
            try:
                pos_l, _ = self.fingertip_model.predict("left", 0.0)
                pos_r, _ = self.fingertip_model.predict("right", 0.0)
                if pos_l is not None and pos_r is not None:
                    grasp_center_3d = (pos_l + pos_r) / 2.0
                    source_desc = "calibrated compliant fingertip model"
            except Exception as err:
                self.log.warning(
                    f"Failed computing grasp center with FingertipVisualizer: {err}"
                )

        if grasp_center_3d is None:
            try:
                from stretch4_urdf import get_transform, get_urdf_from_robot_params

                T = get_transform(
                    get_urdf_from_robot_params(),
                    frame_to="grasp_center_link",
                    frame_from="gripper_right_camera_color_optical_frame",
                )
                grasp_center_3d = T[:3, 3].astype(np.float32)
                source_desc = "Stretch 4 URDF Kinematics (grasp_center_link)"
            except Exception as err:
                self.log.warning(f"Failed computing grasp center from URDF: {err}")

        if grasp_center_3d is None:
            grasp_center_3d = np.array([0.0, 0.0, DEFAULT_TCP_Z], dtype=np.float32)
            source_desc = (
                f"Default Stretch 4 Gripper Baseline Offset (Z={DEFAULT_TCP_Z:.3f}m)"
            )

        return grasp_center_3d, source_desc

    def _init_swept_volume_model(self, max_open: float = MAX_OPEN_PCT) -> None:
        """Build the swept volume and project its rings into the image.

        Args:
            max_open: Gripper opening percentage the trajectory starts from.
        """
        if self.camera_matrix is None or self.camera_matrix[0, 0] <= 0:
            return
        self.swept_volume_data = []
        if self.fingertip_model is None:
            return
        _, _, swept_volume_model = _import_compliant_gripper()

        try:
            for side in ["left", "right"]:
                sv_model = swept_volume_model(
                    kinematic_model=self.fingertip_model,
                    side=side,
                    start_cfg=max_open,
                    end_cfg=0.0,
                )
                if not sv_model.valid:
                    continue

                pcts = sv_model.get_sampled_pcts(
                    sampling_method="pos_pct", num_samples=30
                )
                side_rings_2d: list[np.ndarray] = []
                side_rings_3d: list[np.ndarray] = []
                z_depths: list[float] = []

                for pct in pcts:
                    pts_3d = sv_model.get_circle_points(pct, num_points=16)
                    pos, _ = sv_model.get_frame(pct)
                    if pts_3d is not None and pos is not None:
                        pts_3d_np = np.array(pts_3d, dtype=np.float32)
                        pts_2d = project_points_to_pixels(
                            pts_3d_np,
                            self.camera_matrix,
                            self.distortion_coefficients,
                        )
                        side_rings_2d.append(np.round(pts_2d).astype(np.int32))
                        side_rings_3d.append(pts_3d_np)
                        z_depths.extend(pts_3d_np[:, 2].tolist())

                if side_rings_2d:
                    self.swept_volume_data.append(
                        {
                            "side": side,
                            "rings_2d": side_rings_2d,
                            "rings_3d": side_rings_3d,
                            "z_min": float(np.min(z_depths)),
                            "z_max": float(np.max(z_depths)),
                        }
                    )

            if self.swept_volume_data:
                self.grasp_z_max = (
                    max(d["z_max"] for d in self.swept_volume_data) + 0.01
                )
        except Exception as err:
            self.log.warning(f"Error initializing swept volume models: {err}")

    # ---------------------------------------------------------------- toggles

    def toggle(self, overlay: str) -> tuple[bool, str]:
        """Flip one overlay on or off.

        Args:
            overlay: One of swept_volume, depth_heatmap, reticle, horizon, robot_icon.

        Returns:
            (success, message), as the ROS Trigger services answer.
        """
        with self._lock:
            if overlay == "swept_volume":
                if self.fingertip_model is None:
                    return (
                        False,
                        "Swept volume overlay requires an SG4 with its gripper "
                        "calibration in use.",
                    )
                self.show_swept_volume = not self.show_swept_volume
                return True, _toggled("Swept volume overlay", self.show_swept_volume)
            if overlay == "depth_heatmap":
                self.show_depth_points = not self.show_depth_points
                return True, _toggled("Depth heatmap overlay", self.show_depth_points)
            if overlay == "reticle":
                self.show_reticle = not self.show_reticle
                return True, _toggled("Reticle crosshair", self.show_reticle)
            if overlay == "horizon":
                self.show_horizon = not self.show_horizon
                return True, _toggled("Horizon line overlay", self.show_horizon)
            if overlay == "robot_icon":
                self.show_robot_icon = not self.show_robot_icon
                return True, _toggled("Robot icon overlay", self.show_robot_icon)
        return False, f"Unknown overlay {overlay!r}."

    @property
    def needs_depth(self) -> bool:
        """Whether an overlay that is on uses depth: the heatmap, or the reticle's color."""
        return self.processing_enabled and (self.show_depth_points or self.show_reticle)

    def set_processing_enabled(self, enabled: bool) -> str:
        """Turn the overlays on or off as a whole. Off passes frames through untouched."""
        self.processing_enabled = bool(enabled)
        return f"Perception processing {'enabled' if self.processing_enabled else 'disabled'}."

    # -------------------------------------------------------------- rendering

    def render(self, image_bgr: np.ndarray, depth_m: np.ndarray | None) -> np.ndarray:
        """Draw every enabled overlay onto a copy of a gripper camera frame.

        Args:
            image_bgr: The right gripper camera image, as captured (not rotated).
            depth_m: Depth in meters aligned to `image_bgr`, 0 where unknown, or None.

        Returns:
            The annotated BGR image. `image_bgr` itself when processing is disabled.
        """
        if not self.processing_enabled:
            return image_bgr
        with self._lock:
            vis_h, vis_w = image_bgr.shape[:2]
            self._update_reticle_depth_window(depth_m, vis_w, vis_h)
            # Strict layer order: heatmap underneath, icon on top.
            vis_frame = self._draw_depth_heatmap_overlay(image_bgr.copy(), depth_m)
            vis_frame = self._draw_swept_volume_overlay(vis_frame)
            vis_frame = self._draw_reticle_overlay(vis_frame)
            vis_frame = self._draw_horizon_overlay(vis_frame)
            return self._draw_robot_icon_overlay(vis_frame)

    def _get_reticle_window_mask(self, vis_w: int, vis_h: int) -> np.ndarray:
        if self.camera_matrix is None or self.camera_matrix[0, 0] <= 0:
            return np.zeros((vis_h, vis_w), dtype=bool)
        fx = float(self.camera_matrix[0, 0])
        z_tcp = (
            float(self.grasp_center_3d_cam[2])
            if self.grasp_center_3d_cam is not None
            else DEFAULT_TCP_Z
        )
        return compute_reticle_window_mask(
            vis_w=vis_w,
            vis_h=vis_h,
            grasp_center_2d=self.grasp_center_2d,
            fx=fx,
            z_tcp=z_tcp,
            grasp_center_radius_px=self.grasp_center_radius_px,
            window_half_width_m=WINDOW_HALF_WIDTH_M,
            # The swept volume normally bounds the top of the window
            limit_top=not self.swept_volume_data,
        )

    def _update_reticle_depth_window(
        self, depth_img: np.ndarray | None, vis_w: int, vis_h: int
    ) -> None:
        if depth_img is None or depth_img.size == 0:
            return
        window_mask = self._get_reticle_window_mask(vis_w, vis_h)
        if self.swept_volume_data:
            sv_mask = (
                compute_swept_volume_mask(vis_w, vis_h, self.swept_volume_data) > 0
            )
            counting_mask = window_mask & sv_mask
        else:
            counting_mask = window_mask
        state, num_pts, num_near = evaluate_reticle_depth_state(
            depth_m=depth_img,
            counting_mask=counting_mask,
            z_max=self.grasp_z_max,
            z_near_m=self.grasp_z_near,
            min_yellow=N_POINTS_MIN_YELLOW,
            min_green=N_POINTS_MIN_GREEN,
        )
        self.reticle_state = state
        self.num_window_pts = num_pts
        self.num_near_window_pts = num_near

    def _draw_depth_heatmap_overlay(
        self, vis_frame: np.ndarray, depth_img: np.ndarray | None
    ) -> np.ndarray:
        if not self.show_depth_points or depth_img is None or depth_img.size == 0:
            return vis_frame
        return apply_gripper_cam_depth_overlay(
            image_bgr=vis_frame,
            depth_img=depth_img,
            z_thresh1=self.grasp_z_max,
        )

    def _draw_swept_volume_overlay(self, vis_frame: np.ndarray) -> np.ndarray:
        if self.swept_volume_data and self.show_swept_volume:
            rendered_frame, _ = render_swept_volume_manifold(
                vis_frame=vis_frame,
                swept_volume_data=self.swept_volume_data,
            )
            return rendered_frame
        return vis_frame

    def _draw_reticle_overlay(self, vis_frame: np.ndarray) -> np.ndarray:
        if not self.show_reticle:
            return vis_frame
        if self.grasp_center_2d is None and self.camera_matrix is not None:
            self._init_tcp_reticle_projection()
        if self.grasp_center_2d is None:
            return vis_frame
        return draw_reticle_overlay(
            vis_frame=vis_frame,
            grasp_center_2d=self.grasp_center_2d,
            radius_px=self.grasp_center_radius_px,
            state=self.reticle_state,
            tick_length=10,
        )

    def _draw_horizon_overlay(self, vis_frame: np.ndarray) -> np.ndarray:
        if not self.show_horizon:
            return vis_frame
        if self.camera_matrix is None or self.grasp_center_2d is None:
            return vis_frame
        return draw_horizon_line_overlay(
            vis_frame=vis_frame,
            grasp_center_2d=self.grasp_center_2d,
            pitch_pos=self.joint_positions.get("pitch", 0.0),
            roll_pos=self.joint_positions.get("roll", 0.0),
            fy=float(self.camera_matrix[1, 1]),
            horizon_color=COLOR_WHITE,
        )

    def _draw_robot_icon_overlay(self, vis_frame: np.ndarray) -> np.ndarray:
        if not self.show_robot_icon:
            return vis_frame
        return draw_robot_icon_overlay(
            vis_frame=vis_frame,
            arm_pos=self.joint_positions.get("arm", 0.0),
            yaw_pos=self.joint_positions.get("yaw", 0.0),
            arm_lim=self.joint_limits.get("arm", DEFAULT_ARM_LIMITS),
            yaw_lim=self.joint_limits.get("yaw", DEFAULT_YAW_LIMITS),
            is_in_collision=False,
            icon_color=COLOR_MANIFOLD,
            scale=DEFAULT_ICON_SCALE,
            keepout_slice_deg=DEFAULT_KEEPOUT_SLICE_DEG,
        )


def _toggled(name: str, enabled: bool) -> str:
    return f"{name} {'enabled' if enabled else 'disabled'}."
