#!/usr/bin/env python3

"""Node holding web teleop settings as parameters."""

from typing import Any

import rclpy
from rclpy.node import Node


class WebTeleopSettingsNode(Node):
    """
    Holds web teleop settings for the robot page.

    The launch sets their starting values. The robot page reads them on connect and
    updates them when the operator changes them, so a page reload keeps them.
    """

    def __init__(self) -> None:
        """Initialize the WebTeleopSettingsNode and declare its settings."""
        super().__init__("web_teleop_settings")

        self.declare_parameter("collision_avoidance", True)


def main(args: Any = None) -> None:
    """
    Entrypoint for the web teleop settings node.

    Args:
        args: Command-line arguments forwarded to rclpy.init.
    """
    rclpy.init(args=args)
    node = WebTeleopSettingsNode()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == "__main__":
    main()
