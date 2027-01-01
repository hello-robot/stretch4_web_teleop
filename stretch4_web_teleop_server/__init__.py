"""The robot side of web teleop, in one process.

`web_teleop_server` replaces the headless robot browser, rosbridge and the ROS image
republishers. It serves operators over a websocket (session, commands, telemetry and
WebRTC signaling), streams the cameras and microphone over WebRTC with aiortc, reads
the cameras through stretch4_body's `SensorClient`, and talks to the rest of the robot
through rclpy. See `src/primer_robot.md`.
"""
