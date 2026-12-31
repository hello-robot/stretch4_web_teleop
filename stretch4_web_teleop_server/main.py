"""Entry point of `web_teleop_server`.

One process, three threads of work:
- the asyncio loop: the LAN operator websocket, WebRTC (aiortc), Firebase signaling;
- an rclpy MultiThreadedExecutor: `RosRobot`, which talks to the rest of the robot;
- one thread per camera stream, reading stretch4_body's `SensorClient`.
"""

import asyncio
import logging
import os
import signal
import sys
import threading

import rclpy
from rclpy.executors import MultiThreadedExecutor
from rclpy.signals import SignalHandlerOptions

from stretch4_web_teleop_server.config import ServerConfig, load_config
from stretch4_web_teleop_server.media import (
    RobotMedia,
    configure_bitrates,
    load_video_params,
)
from stretch4_web_teleop_server.session import TeleopServer

logger = logging.getLogger("web_teleop_server")

FIREBASE_RETRY_S = 30.0


def robot_tool() -> str:
    """The configured end-of-arm tool, e.g. eoa_wrist_dw4_tool_sg4_v2."""
    try:
        from stretch4_body.core.robot_params import RobotParams

        return str(RobotParams().get_params()[1]["robot"]["tool"])
    except Exception as err:
        logger.warning("Could not read the configured tool from stretch4_body: %s", err)
        return ""


async def _keep_firebase_up(rendezvous, stop: asyncio.Event) -> None:
    """Join the Firebase room, retrying while the cloud is unreachable.

    LAN teleop never waits on this: an unreachable cloud costs the robot its cloud door
    only.
    """
    while not stop.is_set():
        try:
            await rendezvous.start()
            return
        except Exception as err:
            logger.error(
                "Firebase rendezvous failed; LAN teleop continues. Retrying in %.0fs: %s",
                FIREBASE_RETRY_S,
                err,
            )
            try:
                await asyncio.wait_for(stop.wait(), FIREBASE_RETRY_S)
            except asyncio.TimeoutError:
                pass


async def run(config: ServerConfig) -> None:
    """Serve operators until SIGINT or SIGTERM."""
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)

    robot = None
    last_view: dict | None = None

    def on_overhead_view(view: dict) -> None:
        nonlocal last_view
        last_view = view
        if robot is not None:
            robot.set_overhead_view(view)

    configure_bitrates(int(os.environ.get("WEB_TELEOP_VIDEO_MAX_BITRATE", "3000000")))
    media = RobotMedia(
        loop,
        load_video_params(config.video_params_file),
        video_fps=config.video_fps,
        video_max_dim=config.video_max_dim,
        gripper_fps=config.gripper_video_fps,
        audio_device=config.audio_device,
        on_overhead_view=on_overhead_view,
        use_compliant_gripper_calibration=config.use_compliant_gripper_calibration,
    )

    rendezvous = None
    server: TeleopServer | None = None
    if config.firebase_enabled:
        from stretch4_web_teleop_server.firebase import FirebaseRendezvous

        rendezvous = FirebaseRendezvous(
            config.firebase,
            config.robot_username,
            config.robot_password,
            config.fleet_id,
            on_cloud_seat=lambda session_id: server.on_cloud_seat(session_id),
            on_answer=lambda session_id, offer_id, sdp: server.on_cloud_answer(
                session_id, offer_id, sdp
            ),
            on_renegotiate=lambda session_id: server.on_cloud_renegotiate(session_id),
        )

    server = TeleopServer(config, media, rendezvous)
    await server.start()

    from stretch4_web_teleop_server.ros_robot import RosRobot

    robot = RosRobot(emit=server.emit, features=config.features, tool=robot_tool())
    if last_view is not None:
        robot.set_overhead_view(last_view)
    executor = MultiThreadedExecutor(num_threads=8)
    executor.add_node(robot)
    spin_thread = threading.Thread(target=executor.spin, name="rclpy", daemon=True)
    spin_thread.start()
    server.set_robot(robot)
    logger.info("ROS is up; serving operators")

    firebase_task = None
    if rendezvous is not None:
        firebase_task = asyncio.create_task(_keep_firebase_up(rendezvous, stop))

    await stop.wait()
    logger.info("Shutting down")

    await server.stop()
    if firebase_task is not None:
        firebase_task.cancel()
    if rendezvous is not None:
        await rendezvous.stop()
    await loop.run_in_executor(None, media.stop)
    try:
        robot.shutdown_node()
    except Exception:
        logger.exception("Stopping the robot failed")
    executor.shutdown(timeout_sec=2.0)
    robot.destroy_node()


def main(argv: list[str] | None = None) -> None:
    """Run the server. ROS arguments (--ros-args ...) are passed to rclpy."""
    logging.basicConfig(
        level=logging.INFO,
        format="[%(asctime)s] [%(levelname)s] [%(name)s]: %(message)s",
        stream=sys.stdout,
    )
    for noisy in ("aioice", "aiortc", "aiohttp.access"):
        logging.getLogger(noisy).setLevel(logging.WARNING)

    config = load_config()
    logger.info("Configuration:\n%s", config.describe())

    rclpy.init(
        args=argv if argv is not None else sys.argv,
        signal_handler_options=SignalHandlerOptions.NO,
    )
    try:
        asyncio.run(run(config))
    finally:
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
