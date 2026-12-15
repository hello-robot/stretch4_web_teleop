"""Launch description for standalone grasping perception with robot driver and camera."""

from ament_index_python.packages import get_package_share_path
from launch_ros.actions import Node
from launch_ros.parameter_descriptions import ParameterValue

from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument, IncludeLaunchDescription
from launch.launch_description_sources import PythonLaunchDescriptionSource
from launch.substitutions import LaunchConfiguration, PathJoinSubstitution


def generate_launch_description() -> LaunchDescription:
    """
    Generate launch description for standalone grasping perception system.

    Launches the Stretch robot driver, the gripper camera driver, and the
    grasping perception node.

    Args:
        None.

    Returns:
        Configured LaunchDescription containing the pipeline actions.
    """
    core_package = str(get_package_share_path("stretch_core"))

    use_compliant_gripper_calibration_arg = DeclareLaunchArgument(
        "use_compliant_gripper_calibration",
        default_value="true",
        choices=["true", "false", "True", "False"],
        description=(
            "Use the stretch4_compliant_gripper calibration for the grasp center when "
            "it is available. Set to false to always use the stretch4_urdf grasp center."
        ),
    )

    # Stretch Driver Launch
    stretch_driver_launch = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            PathJoinSubstitution([core_package, "launch", "stretch_driver.launch.py"])
        ),
    )

    # Gripper Camera Driver Launch
    gripper_camera_launch = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            PathJoinSubstitution([core_package, "launch", "gripper_camera.launch.py"])
        ),
    )

    # Grasping Perception Node
    grasping_perception_node = Node(
        package="stretch4_web_teleop",
        executable="grasping_perception_node.py",
        name="grasping_perception_node",
        output="screen",
        parameters=[
            {
                "use_compliant_gripper_calibration": ParameterValue(
                    LaunchConfiguration("use_compliant_gripper_calibration"),
                    value_type=bool,
                )
            }
        ],
    )

    return LaunchDescription(
        [
            use_compliant_gripper_calibration_arg,
            stretch_driver_launch,
            gripper_camera_launch,
            grasping_perception_node,
        ]
    )
