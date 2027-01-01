#!/usr/bin/env python3
"""
ROS 2 Grasping Perception Node for Stretch 4.

Publishes the gripper camera with the grasping overlays drawn on it, for RViz and other
ROS consumers. The overlays themselves live in
`stretch4_web_teleop_server.gripper_overlay.GripperOverlay`, which web teleop runs on
`SensorClient` frames without going through this node; see that module for what each
overlay shows.

Emits reticle state metadata and the annotated image, raw and compressed.
"""

import threading

import numpy as np
import rclpy
from rclpy.callback_groups import MutuallyExclusiveCallbackGroup
from rclpy.executors import MultiThreadedExecutor
from rclpy.node import Node
from rclpy.qos import QoSProfile, ReliabilityPolicy
from sensor_msgs.msg import CameraInfo, CompressedImage, Image, JointState
from std_msgs.msg import Int8
from std_srvs.srv import SetBool, Trigger

from stretch4_web_teleop_helpers.conversions import (
    cv2_image_to_ros_msg,
    ros_msg_to_cv2_image,
)
from stretch4_web_teleop_server.gripper_overlay import GripperOverlay


class GraspingPerceptionNode(Node):
    """Feeds ROS gripper camera topics through `GripperOverlay` and republishes them."""

    def __init__(self) -> None:
        """Initialize the overlay, subscribers, publishers and services."""
        super().__init__("grasping_perception_node")
        self.get_logger().info("Initializing Grasping Perception Node...")
        self.declare_parameter("use_compliant_gripper_calibration", True)

        self.overlay = GripperOverlay(
            use_compliant_gripper_calibration=self.get_parameter(
                "use_compliant_gripper_calibration"
            ).value,
            logger=self.get_logger(),
        )

        self.image_lock = threading.Lock()
        self.latest_rgb_msg: CompressedImage | None = None
        self.cached_depth_img: np.ndarray | None = None

        sensor_qos = QoSProfile(depth=1, reliability=ReliabilityPolicy.BEST_EFFORT)
        cb_group = MutuallyExclusiveCallbackGroup()

        self.create_subscription(
            CompressedImage,
            "/cameras_gripper/right/image_raw/compressed",
            self._rgb_cb,
            sensor_qos,
            callback_group=cb_group,
        )
        self.create_subscription(
            CompressedImage,
            "/cameras_gripper/stereo/image_raw/compressedDepth",
            self._depth_cb,
            sensor_qos,
            callback_group=cb_group,
        )
        self.create_subscription(
            Image,
            "/cameras_gripper/stereo/image_raw",
            self._depth_cb,
            sensor_qos,
            callback_group=cb_group,
        )
        self.create_subscription(
            CameraInfo,
            "/cameras_gripper/right/camera_info",
            self._camera_info_cb,
            sensor_qos,
            callback_group=cb_group,
        )
        self.create_subscription(
            JointState,
            "/joint_states",
            self._joint_states_cb,
            sensor_qos,
            callback_group=cb_group,
        )

        self.pub_reticle_state = self.create_publisher(
            Int8, "/grasping_perception/reticle_state", 10
        )
        self.pub_annotated_raw = self.create_publisher(
            Image, "/grasping_perception/annotated_image", 10
        )
        self.pub_annotated_img = self.create_publisher(
            CompressedImage, "/grasping_perception/annotated_image/compressed", 10
        )

        toggles = {
            "/grasping_perception/toggle_swept_volume": "swept_volume",
            "/grasping_perception/toggle_depth_heatmap": "depth_heatmap",
            "/grasping_perception/toggle_reticle": "reticle",
            "/grasping_perception/toggle_horizon": "horizon",
            "/grasping_perception/toggle_robot_icon": "robot_icon",
            # Compatibility aliases under /grasping_visualization
            "/grasping_visualization/toggle_depth_heatmap": "depth_heatmap",
            "/grasping_visualization/toggle_horizon": "horizon",
            "/grasping_visualization/toggle_robot_icon": "robot_icon",
        }
        self._toggle_services = [
            self.create_service(Trigger, name, self._make_toggle_cb(overlay))
            for name, overlay in toggles.items()
        ]
        self.create_service(
            SetBool,
            "/grasping_perception/enable_processing",
            self._enable_processing_cb,
        )

        # Main processing timer (15 Hz)
        self.timer = self.create_timer(1.0 / 15.0, self._process_loop)
        self.get_logger().info(
            "Grasping Perception Node fully initialized and running."
        )

    def _joint_states_cb(self, msg: JointState) -> None:
        """Pass joint positions to the overlay."""
        self.overlay.update_joint_positions(dict(zip(msg.name, msg.position)))

    def _camera_info_cb(self, msg: CameraInfo) -> None:
        """Pass the right gripper camera intrinsics to the overlay."""
        if len(msg.k) == 9 and msg.k[0] > 0:
            self.overlay.set_intrinsics(np.array(msg.k), np.array(msg.d))
        else:
            self.get_logger().warning(
                "Received invalid camera_info message; ignoring.",
                throttle_duration_sec=5.0,
            )

    def _rgb_cb(self, msg: CompressedImage) -> None:
        with self.image_lock:
            self.latest_rgb_msg = msg

    def _depth_cb(self, msg: CompressedImage | Image) -> None:
        """Decode and cache a compressed or raw depth frame, in meters."""
        try:
            depth_raw = ros_msg_to_cv2_image(msg)
            if depth_raw is not None and depth_raw.size > 0:
                if depth_raw.dtype == np.uint16 or np.nanmax(depth_raw) > 50.0:
                    depth_m = depth_raw.astype(np.float32) / 1000.0
                else:
                    depth_m = depth_raw.astype(np.float32)
                with self.image_lock:
                    self.cached_depth_img = depth_m
        except Exception as err:
            self.get_logger().warning(f"Error decoding depth ROS message: {err}")

    def _make_toggle_cb(self, overlay: str):
        def toggle_cb(req: Trigger.Request, res: Trigger.Response) -> Trigger.Response:
            res.success, res.message = self.overlay.toggle(overlay)
            if res.success:
                self.get_logger().info(res.message)
            else:
                self.get_logger().warning(res.message)
            return res

        return toggle_cb

    def _enable_processing_cb(
        self, req: SetBool.Request, res: SetBool.Response
    ) -> SetBool.Response:
        res.message = self.overlay.set_processing_enabled(req.data)
        res.success = True
        self.get_logger().info(res.message)
        return res

    def _process_loop(self) -> None:
        """Draw the overlays on the latest frame and publish it."""
        if not self.overlay.processing_enabled:
            return
        with self.image_lock:
            rgb_msg = self.latest_rgb_msg
            depth_img = self.cached_depth_img
        if rgb_msg is None:
            return

        try:
            image_bgr = ros_msg_to_cv2_image(rgb_msg)
        except Exception as err:
            self.get_logger().warning(f"Error decoding image ROS message: {err}")
            return
        if image_bgr is None or image_bgr.size == 0:
            return

        vis_frame = self.overlay.render(image_bgr, depth_img)

        self.pub_reticle_state.publish(Int8(data=int(self.overlay.reticle_state)))

        raw_msg = cv2_image_to_ros_msg(vis_frame, compress=False)
        raw_msg.header = rgb_msg.header
        self.pub_annotated_raw.publish(raw_msg)

        annotated_msg = cv2_image_to_ros_msg(vis_frame, compress=True)
        annotated_msg.header = rgb_msg.header
        self.pub_annotated_img.publish(annotated_msg)


def main(args: list[str] | None = None) -> None:
    """Run GraspingPerceptionNode until interrupted."""
    rclpy.init(args=args)
    node = GraspingPerceptionNode()
    executor = MultiThreadedExecutor(num_threads=4)
    try:
        rclpy.spin(node, executor=executor)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
