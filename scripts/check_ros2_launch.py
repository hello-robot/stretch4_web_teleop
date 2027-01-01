#!/usr/bin/env python3
"""Waits for web_interface.launch.py to come up and reports what did not.

`ros2 launch` keeps running when one of its nodes dies, a node can stay up
while the hardware behind it failed (a camera that never booted), and a
stretch_core or stretch_nav2 launch file that another launch is already running
is skipped rather than started twice. So neither "the launch is running" nor
"every node exists" means web teleop works. This checks, whoever started them:

  - that each node web teleop needs is in the ROS graph,
  - that the cameras deliver what operators see: web_teleop_server reads them
    from the Stretch Body Server, not from ROS, so this opens the same streams
    it opens and reads a frame from each,
  - that the topics web teleop's ROS features use are carrying data (the ROS
    camera streams ArUco and pre-grasp read, and the driver's joint states),
  - that no process died, read from the launch log, and
  - that no launch file web teleop reused is running with different arguments
    than web teleop asked for (e.g. a driver without the odom TF).

Usage:
    check_ros2_launch.py --log <web_interface_launch.txt> [--map] [--timeout 30]

It exits as soon as it knows: once everything has been up for the settle time,
or as soon as something fails -- the launch exits, a process dies, a reused
launch has the wrong arguments, or a node logs an error while it, or the data
that depends on it, is not up yet. The timeout only bounds the wait for a
node or stream that neither appears nor reports a problem.

Exit codes:
    0  everything web teleop needs is running
    1  something web teleop needs is not running or not working
    2  everything is running, but the launch log has errors worth a look
"""
import argparse
import os
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Set, Tuple

RED = "\033[0;31m"
GREEN = "\033[0;32m"
YELLOW = "\033[0;33m"
BLUE = "\033[0;34m"
NC = "\033[0m"

INCLUDED = ("1", "true", "yes", "on")

# Nodes web teleop cannot work without, by what an operator would call them.
# Keep in step with launch/web_interface.launch.py and the files it includes.
REQUIRED_NODES = {
    "stretch_driver": "Stretch driver",
    "robot_state_publisher": "Robot model (TF)",
    "luxonis_camera_node": "Head camera",
    "luxonis_camera_node_gripper": "Gripper camera",
    "web_teleop_server": "Web teleop server (operators, video)",
    "task_space_controller": "Task space controller",
    "shutdown_robot_node": "Shutdown service",
}
EE_VELOCITY_LIMITER_NODES = {
    "ee_velocity_safety_filter": "End-effector velocity limiter",
}
PREGRASP_NODES = {
    "stretch_grasp": "Pre-grasp",
    "rgbd_lookup": "Pre-grasp: object lookup",
}
NAVIGATION_NODES = {
    "map_server": "Navigation: map server",
    "amcl": "Navigation: localization",
    "planner_server": "Navigation: planner",
    "controller_server": "Navigation: controller",
    "bt_navigator": "Navigation: behavior tree",
}
COLLISION_AVOIDANCE_NODES = {
    "collision_monitor": "Collision avoidance",
}

# Topics that must carry data, as (label, message type, nodes it depends on).
# The camera topics feed the ROS side of web teleop (ArUco, pre-grasp); operator
# video does not come from them, see VIDEO_STREAMS. An error logged by a node a
# silent topic depends on fails the check right away instead of at the timeout.
REQUIRED_TOPICS = {
    "/cameras_head/right/image_raw/compressed": (
        "Head camera (ROS: ArUco, pre-grasp)",
        "sensor_msgs.msg.CompressedImage",
        ("luxonis_camera_node",),
    ),
    "/cameras_gripper/right/image_raw/compressed": (
        "Gripper camera (ROS: pre-grasp)",
        "sensor_msgs.msg.CompressedImage",
        ("luxonis_camera_node_gripper",),
    ),
    "/joint_states": (
        "Robot joint states",
        "sensor_msgs.msg.JointState",
        ("stretch_driver",),
    ),
}

# The camera streams operators see, read the way web_teleop_server reads them:
# through the Stretch Body Server's SensorClient, with the calls in
# stretch4_web_teleop_server/media.py (OverheadCamera._open, GripperCamera).
VIDEO_STREAMS = {
    "head": "Head camera (right)",
    "gripper": "Gripper camera with depth",
}
# How long one attempt waits for a frame, and how long to wait between attempts.
VIDEO_FRAME_TIMEOUT_SEC = 5.0
VIDEO_RETRY_SEC = 1.0
# web_teleop_server's log line when a camera stream fails.
VIDEO_STREAM_FAILED = re.compile(r"camera stream failed")

# Errors these setups log on every launch, and that do not mean anything failed.
KNOWN_HARMLESS_ERRORS = re.compile(
    r"Model name OAK-FFC-3P not found|load firetimes error|Inflation layer either not found|rcl_shutdown already called"
)
PROCESS_DIED = re.compile(
    r"\[ERROR\] \[([^\]]+)\]: process has died \[pid \d+, exit code (-?\d+)"
)
# Logged by hello_helpers.launch_utils.launch_singleton when it skips a launch file.
SINGLETON_SKIPPED = re.compile(r"\[launch singleton\] (.*)")
DIFFERENT_ARGUMENTS = "started with different arguments"
# A node's ROS log line: [<process>] [ERROR] [<stamp>] [<node logger>]: <message>
NODE_ERROR = re.compile(r"\[ERROR\] \[\d+\.\d+\] \[([^\]]+)\]: ")
# How long to keep watching after the first process dies, to catch the ones that go with it.
DEATH_GRACE_SEC = 2.0
# How long a node that logged an error gets to recover before what depends on it fails.
ERROR_GRACE_SEC = 3.0
# Error lines to show for each thing that is not up.
BLAME_LINES = 3
# Lines of a dead node's own output to show; its traceback is at the end.
DIED_NODE_TAIL_LINES = 15
# The most common cause of a missing executable or package: source pulled or
# edited without rebuilding the workspace, so install/ lacks it.
OUT_OF_DATE_INSTALL = re.compile(
    r"not found on the libexec directory|[Pp]ackage '[^']+' not found"
)
NOT_FOUND_PACKAGE = re.compile(r"[Pp]ackage '([^']+)' not found|install/([^/]+)/lib")


def launch_is_running(pattern: str) -> bool:
    uid = os.getuid()
    me = os.getpid()
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit() or int(proc.name) == me:
            continue
        try:
            if proc.stat().st_uid != uid:
                continue
            if pattern in (proc / "cmdline").read_bytes().decode(errors="replace"):
                return True
        except OSError:
            continue
    return False


def read_log(path: Path) -> list:
    try:
        return path.read_text(errors="replace").splitlines()
    except OSError:
        return []


def has_package(name: str) -> bool:
    """Whether a ROS package is installed, for features that are skipped without it."""
    from ament_index_python.packages import PackageNotFoundError, get_package_prefix

    try:
        get_package_prefix(name)
        return True
    except PackageNotFoundError:
        return False


def required_nodes(with_map: bool) -> dict:
    nodes = dict(REQUIRED_NODES)
    if os.environ.get("FEATURE_EE_VELOCITY_LIMITER", "1").lower() in INCLUDED:
        nodes.update(EE_VELOCITY_LIMITER_NODES)
    if os.environ.get("FEATURE_PREGRASP", "1").lower() in INCLUDED and has_package(
        "stretch_grasp"
    ):
        nodes.update(PREGRASP_NODES)
    if with_map:
        nodes.update(NAVIGATION_NODES)
    elif os.environ.get("FEATURE_LOCAL_COLLISION_AVOIDANCE", "0").lower() in INCLUDED:
        nodes.update(COLLISION_AVOIDANCE_NODES)
    return nodes


class LaunchLog:
    """What the launch output says so far."""

    def __init__(self, lines: list):
        self.lines = lines
        self.deaths: Dict[str, str] = {}
        self.node_errors: Dict[str, List[str]] = {}
        self.other_errors: List[str] = []
        for line in lines:
            m = PROCESS_DIED.search(line)
            if m:
                self.deaths[m.group(1)] = m.group(2)
                continue
            if "ERROR" not in line or KNOWN_HARMLESS_ERRORS.search(line):
                continue
            self.other_errors.append(line)
            m = NODE_ERROR.search(line)
            if m:
                self.node_errors.setdefault(m.group(1), []).append(line)
        self.reused = [m.group(1) for m in map(SINGLETON_SKIPPED.search, lines) if m]
        self.reused_mismatched = [
            msg for msg in self.reused if DIFFERENT_ARGUMENTS in msg
        ]
        self.reused_matching = [
            msg for msg in self.reused if DIFFERENT_ARGUMENTS not in msg
        ]

    def errors_from(self, nodes) -> list:
        """Errors logged by these nodes, or by their child loggers (<node>.<name>)."""
        return [
            line
            for logger, lines in self.node_errors.items()
            if any(logger == n or logger.startswith(n + ".") for n in nodes)
            for line in lines
        ]


def died_node_output(log: list, tag: str) -> list:
    """The last lines a process wrote. ros2 launch prefixes a process's output with [<tag>]."""
    prefix = f"[{tag}] "
    return [line for line in log if line.startswith(prefix)][-DIED_NODE_TAIL_LINES:]


def rebuild_hint(error_lines: list) -> str:
    text = "\n".join(error_lines)
    if not OUT_OF_DATE_INSTALL.search(text):
        return ""
    m = NOT_FOUND_PACKAGE.search(text)
    package = (m.group(1) or m.group(2)) if m else ""
    return (
        "The installed workspace looks out of date with the source. Rebuild it:\n"
        f"    cd ~/ament_ws && colcon build{' --packages-select ' + package if package else ''}"
    )


def open_video_stream(client, key: str):
    if key == "head":
        return client.camera_right_compressed(
            is_run_pipeline=False, sync=False, timeout=VIDEO_FRAME_TIMEOUT_SEC
        )
    return client.rgbd_gripper_right(
        is_rotate=False, sync=False, timeout=VIDEO_FRAME_TIMEOUT_SEC
    )


class VideoProbe:
    """Reads one frame of each of VIDEO_STREAMS, retrying until each works or time runs out.

    Runs on a thread of its own, because SensorClient blocks.
    """

    def __init__(self, deadline: float):
        self.deadline = deadline
        self.ok: Set[str] = set()
        self.errors: Dict[str, str] = {}
        self.done = threading.Event()
        self._stop = threading.Event()
        self._thread = threading.Thread(
            target=self._run, name="video-probe", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=VIDEO_FRAME_TIMEOUT_SEC + 2.0)

    def _run(self) -> None:
        try:
            from stretch4_body.subsystem.sensors import SensorClient
        except Exception as err:  # noqa: BLE001 - reported as the failure
            for key in VIDEO_STREAMS:
                self.errors[key] = f"stretch4_body is not importable: {err}"
            self.done.set()
            return
        pending = list(VIDEO_STREAMS)
        while pending and not self._stop.is_set() and time.monotonic() < self.deadline:
            for key in list(pending):
                client, stream = SensorClient(), None
                try:
                    stream = open_video_stream(client, key)
                    next(stream)
                    self.ok.add(key)
                    self.errors.pop(key, None)
                    pending.remove(key)
                except Exception as err:  # noqa: BLE001 - reported as the failure
                    self.errors[key] = f"{type(err).__name__}: {err}"
                finally:
                    for closer in (getattr(stream, "close", None), client.stop):
                        try:
                            if closer is not None:
                                closer()
                        except Exception:  # noqa: BLE001
                            pass
            if pending:
                self._stop.wait(VIDEO_RETRY_SEC)
        self.done.set()


def env_seconds(name: str, default: float) -> float:
    try:
        return float(os.environ[name])
    except (KeyError, ValueError):
        return default


def message_type(dotted: str):
    module, name = dotted.rsplit(".", 1)
    return getattr(__import__(module, fromlist=[name]), name)


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--log", required=True, type=Path, help="output of ros2 launch")
    parser.add_argument(
        "--map", action="store_true", help="a map was given, so navigation should be up"
    )
    parser.add_argument(
        "--launch-pattern",
        default="web_interface.launch.py",
        help="command line text that identifies the launch process",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=env_seconds("WEB_TELEOP_ROS_TIMEOUT_SECONDS", 30.0),
        help="seconds to wait for everything to come up (env: WEB_TELEOP_ROS_TIMEOUT_SECONDS)",
    )
    parser.add_argument(
        "--settle",
        type=float,
        default=env_seconds("WEB_TELEOP_ROS_SETTLE_SECONDS", 2.0),
        help="seconds to keep watching once everything is up, for anything that dies right away "
        "(env: WEB_TELEOP_ROS_SETTLE_SECONDS)",
    )
    args = parser.parse_args()

    import rclpy
    from rclpy.node import Node
    from rclpy.qos import QoSProfile, ReliabilityPolicy

    expected_nodes = required_nodes(args.map)
    print(
        f"Waiting for {len(expected_nodes)} ROS2 nodes, {len(REQUIRED_TOPICS)} data streams "
        f"and {len(VIDEO_STREAMS)} operator video streams (up to {args.timeout:.0f}s)...",
        flush=True,
    )

    rclpy.init()
    node = Node("web_teleop_launch_check")
    received: Set[str] = set()
    # Best effort matches both best effort and reliable publishers.
    qos = QoSProfile(depth=1, reliability=ReliabilityPolicy.BEST_EFFORT)

    def mark_received(topic: str) -> Callable[[Any], None]:
        return lambda _msg: received.add(topic)

    subscriptions = []
    for topic, (_, type_name, _) in REQUIRED_TOPICS.items():
        subscriptions.append(
            node.create_subscription(
                message_type(type_name),
                topic,
                mark_received(topic),
                qos,
            )
        )

    # Each thing that must come up, with the nodes whose errors explain it not coming up.
    items: Dict[Tuple[str, str], Tuple[str, ...]] = {
        ("node", n): (n,) for n in expected_nodes
    }
    items.update(
        {("topic", t): producers for t, (_, _, producers) in REQUIRED_TOPICS.items()}
    )

    def pending_items(seen):
        return [
            i
            for i in items
            if (i[1] not in seen if i[0] == "node" else i[1] not in received)
        ]

    start = time.monotonic()
    video = VideoProbe(deadline=start + args.timeout)
    ready_since = None
    first_death = None
    blamed_since: Dict[Tuple[str, str], float] = {}
    launch_alive = True
    seen = set()
    log = LaunchLog([])
    try:
        while True:
            rclpy.spin_once(node, timeout_sec=0.5)
            now = time.monotonic()
            log = LaunchLog(read_log(args.log))
            seen = {
                name for name, ns in node.get_node_names_and_namespaces() if ns == "/"
            }
            launch_alive = launch_is_running(args.launch_pattern)
            pending = pending_items(seen)
            video_pending = [k for k in VIDEO_STREAMS if k not in video.ok]

            if not launch_alive or log.reused_mismatched:
                break
            if video.done.is_set() and video_pending:
                break  # The probe gave up: operators would get no video.
            if log.deaths:
                first_death = first_death or now
                if now - first_death >= DEATH_GRACE_SEC:
                    break
            # Something not up yet whose node logged an error: give it a moment to recover, then fail.
            blamed_since = {
                i: blamed_since.get(i, now)
                for i in pending
                if log.errors_from(items[i])
            }
            if any(now - t >= ERROR_GRACE_SEC for t in blamed_since.values()):
                break
            if not pending and not video_pending:
                ready_since = ready_since or now
                if now - ready_since >= args.settle:
                    break
            else:
                ready_since = None
            if now - start >= args.timeout:
                break
    finally:
        video.stop()
        for sub in subscriptions:
            node.destroy_subscription(sub)
        node.destroy_node()
        rclpy.try_shutdown()

    elapsed = time.monotonic() - start
    deaths = log.deaths
    reused = log.reused
    reused_mismatched = log.reused_mismatched
    reused_matching = log.reused_matching
    other_errors = log.other_errors
    missing_nodes = [n for n in expected_nodes if n not in seen]
    silent_topics = [t for t in REQUIRED_TOPICS if t not in received]
    missing_video = [k for k in VIDEO_STREAMS if k not in video.ok]

    def print_blame(nodes):
        for line in log.errors_from(nodes)[-BLAME_LINES:]:
            print(f"    {line}")

    print("")
    print("ROS2 nodes:")
    for name, label in expected_nodes.items():
        if name in seen:
            print(f"  {GREEN}OK{NC}       {label} ({name})")
        else:
            print(f"  {RED}MISSING{NC}  {label} ({name})")
    print("Data:")
    for topic, (label, _, _) in REQUIRED_TOPICS.items():
        if topic in received:
            print(f"  {GREEN}OK{NC}       {label} ({topic})")
        else:
            print(f"  {RED}NO DATA{NC}  {label} ({topic})")

    print("Operator video (Stretch Body Server):")
    for key, label in VIDEO_STREAMS.items():
        if key in video.ok:
            print(f"  {GREEN}OK{NC}       {label}")
        else:
            print(f"  {RED}NO VIDEO{NC} {label}")

    if reused_matching:
        print("")
        print(
            f"{BLUE}Already running in another launch, so reused rather than started again:{NC}"
        )
        for msg in reused_matching:
            print(f"  {msg}")

    failed = False
    if not launch_alive:
        failed = True
        print("")
        print(f"{RED}ERROR:{NC} ros2 launch exited. Last lines of {args.log}:")
        for line in log.lines[-25:]:
            print(f"    {line}")
    if deaths:
        failed = True
        print("")
        print(f"{RED}ERROR:{NC} These processes died:")
        for proc, code in deaths.items():
            print(f"  {proc} (exit code {code})")
        for proc in deaths:
            output = died_node_output(log.lines, proc)
            if output:
                print("")
                print(f"{BLUE}Last output from {proc}:{NC}")
                for line in output:
                    print(f"    {line}")
    if reused_mismatched:
        failed = True
        print("")
        print(
            f"{RED}ERROR:{NC} Web teleop reused these from another launch, but they run with different "
            "arguments than web teleop needs. Stop that launch and relaunch web teleop:"
        )
        for msg in reused_mismatched:
            print(f"  {msg}")
    if missing_nodes:
        failed = True
        print("")
        print(f"{RED}ERROR:{NC} Not running after {elapsed:.0f}s:")
        for n in missing_nodes:
            print(f"  {expected_nodes[n]} ({n})")
            print_blame((n,))
    if silent_topics:
        failed = True
        print("")
        print(
            f"{RED}ERROR:{NC} No data after {elapsed:.0f}s. A node can be running while the hardware "
            "behind it failed:"
        )
        for t in silent_topics:
            label, _, producers = REQUIRED_TOPICS[t]
            print(f"  {label} ({t})")
            print_blame(producers)
    if missing_video:
        failed = True
        print("")
        print(
            f"{RED}ERROR:{NC} No frame after {elapsed:.0f}s from these camera streams, read the way "
            "web_teleop_server reads them. Operators would see no video from them. Is the Stretch "
            "Body Server running with its sensors?"
        )
        for key in missing_video:
            print(f"  {VIDEO_STREAMS[key]}: {video.errors.get(key, 'no frame yet')}")
        failures = [line for line in log.lines if VIDEO_STREAM_FAILED.search(line)]
        for line in failures[-BLAME_LINES:]:
            print(f"    {line}")
    if (missing_nodes or silent_topics) and reused:
        print(
            "  Some of these were left to another launch (above). If it is the one not working, "
            "stop it and relaunch."
        )
    if other_errors:
        print("")
        print(f"{YELLOW}WARNING:{NC} The launch log has errors:")
        for line in other_errors[:20]:
            print(f"  {line}")
        if len(other_errors) > 20:
            print(f"  ...and {len(other_errors) - 20} more.")

    hint = rebuild_hint([line for line in log.lines if "ERROR" in line])
    if hint:
        print("")
        print(f"{BLUE}Hint:{NC} {hint}")

    print(f"Checked in {elapsed:.0f}s. Full launch output: {args.log}")
    if failed:
        return 1
    return 2 if other_errors else 0


if __name__ == "__main__":
    sys.exit(main())
