"""RosRobot: operator commands to ROS 2, ROS 2 state to operator telemetry.

- base.py        the node, and the plumbing between rclpy and the asyncio loop
- joints.py      joints and the base: modes, velocity, trajectories, run-stop, DrinkLock
- navigation.py  the map, the map pose, localization and Nav2 goals
- docking.py     docking and undocking
- pregrasp.py    moving the gripper in front of a clicked object
- collision.py   the collision monitor and the end-effector velocity limiter
- robot.py       RosRobot, which puts them together and routes operator commands
- logic.py       the ROS-free logic behind them, unit tested
"""

from stretch4_web_teleop_server.ros_robot.robot import RosRobot

__all__ = ["RosRobot"]
