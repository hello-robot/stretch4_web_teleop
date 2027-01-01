# Primer: Robot Server

The robot side of web teleop is one Python process, `web_teleop_server`, started by the ROS launch (`launch/web_interface.launch.py`). It replaced the headless Firefox robot page, Playwright, rosbridge, `tf2_web_republisher` and the `configure_video_streams` image republishers.

It does four things:

- **Serves operators**: who drives, every command and reliable telemetry, over a WebRTC data channel. LAN operators set it up over a websocket, cloud operators through the Firebase room.
- **Streams media** with aiortc: the overhead and gripper cameras, the robot's microphone, and lossy telemetry on a second data channel.
- **Reads the cameras** through stretch4_body's `SensorClient`. The Stretch Body Server owns the devices, so the ROS camera nodes and this process share them.
- **Talks to the rest of the robot** through rclpy: `stretch_driver`, Nav2, docking, localization, pre-grasp, the velocity limiter and the collision monitor.

> For how the robot and the operator fit together, see [`primer_software_architecture.md`](primer_software_architecture.md).

______________________________________________________________________

## Layout

```
stretch4_web_teleop_server/
├── main.py              # Entry point: wires the pieces below together
├── config.py            # Environment, .env and features.json
├── session.py           # The one operator session, and the LAN websocket that admits it
├── webrtc.py            # One aiortc peer connection per session
├── media.py             # SensorClient camera threads, aiortc tracks, microphone
├── gripper_overlay.py   # Grasping overlays drawn on the gripper camera
├── overlay_utils.py     # Drawing and geometry helpers for those overlays
├── firebase.py          # Cloud signaling and seat leases over the Realtime Database REST API
└── ros_robot/           # RosRobot: operator commands to ROS, ROS state to telemetry
    ├── robot.py         # RosRobot: puts the areas together, routes operator commands
    ├── base.py          # The node, and the plumbing between rclpy and the asyncio loop
    ├── joints.py        # Joints and the base: modes, velocity, trajectories, run-stop, DrinkLock
    ├── navigation.py    # The map, the map pose, localization and Nav2 goals
    ├── docking.py       # Docking and undocking
    ├── pregrasp.py      # Moving the gripper in front of a clicked object
    ├── collision.py     # The collision monitor and the end-effector velocity limiter
    ├── common.py        # ROS names, QoS profiles, timings and message helpers they share
    └── logic.py         # The ROS-free logic behind them (unit tested)
nodes/web_teleop_server.py   # The executable the launch file starts
```

`main.py` runs three kinds of thread: the asyncio loop, for the operator sessions, aiortc, Firebase and all of `RosRobot`'s state and logic; an rclpy `MultiThreadedExecutor`, whose threads only hand ROS callbacks to the loop; and one thread per camera stream, because `SensorClient` blocks, plus aiortc's encoder threads.

______________________________________________________________________

## How an operator connects

Every session runs over one WebRTC peer connection: the cameras, the robot's microphone, and two data channels. `messages` (ordered, reliable) carries `welcome`, every command, reliable telemetry and pings. `telemetry` (unordered, no retransmits) carries state the next message supersedes. Only the way the peer connection is set up depends on the door.

### LAN operators

1. The page opens `wss://<host>/teleop`. `server.js` forwards it to `ws://127.0.0.1:8765/teleop`, so the page and its websocket share one origin, port and certificate.
1. The page sends `{"kind": "hello", "protocol": 2, "sessionId", "transport": "local"}`.
1. `session.py` admits one operator at a time, across both doors.
   - The same `sessionId` reconnecting replaces its own half-open socket.
   - Anyone else gets `{"kind": "rejected", "reason": "occupied"}`.
   - In `firebase` mode, a LAN operator also claims a `transport: "local"` seat in the Realtime Database, so cloud operators see the robot as in use.
1. The robot stops whatever the last session left moving, opens the cameras, and sends a WebRTC `offer` over the websocket. The offer names its streams by transceiver mid (`{"0": "overhead", "1": "gripper", "2": "audio"}`).
1. The page answers on the websocket once its ICE gathering finishes. No candidates are trickled.
1. When `messages` opens, the robot says `welcome` on it, and the session runs over it.

The websocket stays open as the session's signaling: `renegotiate` asks for a new peer connection, and closing it ends the session.

### Cloud operators

Holding the Firebase seat is what admits a cloud operator, so there is no hello. When one takes the seat, the robot posts an offer for their session in the room; the operator answers in their own seat; the session runs over `messages` exactly as on the LAN. See [Firebase signaling](#firebase-signaling).

Because the operator never opens a connection to the robot, WebRTC's NAT traversal (STUN) is all it takes to reach a robot behind a router.

### Staying connected

The robot pings every second on `messages`. An operator silent for 6 s has lost their peer connection: the robot stops, and waits for them to ask for a new one. The session itself ends when a LAN operator's websocket closes, or a cloud operator's seat is released.

### How fast an offer is ready

aiortc cannot trickle ICE candidates, so it gathers all of them before each offer. STUN answers take time, and interfaces that can never get one (Tailscale, a second uplink) used to hold every offer up for 5 s. So:

- LAN operators on the robot's own networks (loopback, private, link-local and Tailscale `100.64/10` addresses) are offered host candidates only, and their offer is ready at once. An operator arriving through a tunnel such as ngrok gets STUN candidates too: `server.js` passes on the tunnel's `X-Forwarded-For`.
- Cloud operators always get STUN candidates, and the wait for STUN answers is capped at `WEB_TELEOP_ICE_GATHER_TIMEOUT_S`.

The full message list is at the top of `session.py`. Application messages, those with a `type`, are unchanged from the data-channel era: `src/shared/commands.tsx` operator to robot, `src/shared/util.tsx` robot to operator. Either side may send a JSON array of them.

### Which channel telemetry takes

| Messages | Channel | Why |
| :--- | :--- | :--- |
| `validJointState`, `odom`, `amclPose` | WebRTC `telemetry` data channel: unordered, no retransmits | The next message supersedes a lost one. Until the channel opens they go on `messages`, latest per type only. |
| Everything else (action states, run-stop, map chunks, tool, ...) | `messages`, in order | Must arrive, and in order |

______________________________________________________________________

## Cameras

`media.py` reads `SensorClient` streams with `is_run_pipeline=False`, so frames arrive as the JPEG the camera captured. It then:

- **Overhead:** reads one head camera; `setCameraPerspective` switches left, right or center (right by default).
  - Crops, masks and rotates it with `config/configure_video_streams_params.yaml`, written for the unrotated image, as the old ROS node did.
  - JPEG-decodes at reduced size when the output is smaller (the 12 MP center camera at a quarter), and fits it within `WEB_TELEOP_VIDEO_MAX_DIM`.
  - Reports the view (camera, full-resolution size, crop, rotation) to `RosRobot`. Pre-grasp needs it to map a click back to a camera pixel.
- **Gripper:** reads `rgbd_gripper_right` and draws `GripperOverlay` on it: depth heatmap, swept volume, reticle, horizon and robot icon.
  - The frame carries its own intrinsics and joint states.
  - If depth keeps failing, it falls back to the plain gripper camera.
  - Depth is only read while an overlay that uses it (the depth heatmap or the reticle) is on, because SensorClient decodes and reprojects it for every frame.
  - `nodes/grasping_perception_node.py` wraps the same `GripperOverlay` for RViz.

Cameras open when the first operator arrives and close 30 s after the last one leaves. Each camera thread converts its frames to yuv420p, the format aiortc's encoders take, once for every peer connection, so the event loop that carries commands and pings never touches pixels. While no peer connection takes a camera, its frames are read and dropped.

The camera threads and aiortc's encoder threads run at normal priority, because video that yields the CPU arrives late. On a robot short of CPU, set `WEB_TELEOP_VIDEO_NICENESS=10`: video then loses frames before the operator's commands and pings are delayed, and a link that misses pings for 6 s stops the robot.

> _**NOTE:**_ The Stretch Body Server has to run a version with the sensor process (`SensorClient`). If it does not, the camera threads log `No answer about sensors from the Stretch Body Server` and retry every 2 s.

______________________________________________________________________

## ROS

`RosRobot` (`ros_robot/`) is the rclpy port of what the robot page did through rosbridge. Each area of the robot is a mixin with its own state, ROS interfaces and methods (`joints.py`, `navigation.py`, `docking.py`, `pregrasp.py`, `collision.py`), and `robot.py` puts them together. What one area uses of another is declared on `RobotBase` in `base.py`. It handles every command type the page handled, except the four `session.py` and `media.py` own: `setCameraPerspective`, `setExpandedGripper`, `getVoiceCapability` and `requestVoiceToken`.

Its state lives on the server's asyncio loop, like the browser's single JS thread: ROS callbacks are posted onto it from the executor's threads, rclpy futures are awaited on it, and a service that is not running fails after 1 s. There is no lock, because only the loop touches that state.

Teleop commands go through ROS as before: `/teleop/cmd_vel` and `/teleop/joint_vel` (through the end-effector velocity limiter when it is on), `/follow_joint_trajectory`, `/navigate_to_pose`, and so on. The limiter, the collision monitor and the Nav2 lease hand-off behave exactly as they did.

The map comes from `/map_server/map`, falling back to the latched `/map` topic, which is how a live `slam_toolbox` map (`use_slam:=true`) reaches the operator.

______________________________________________________________________

## Firebase signaling

With `HOSTING_MODE=firebase`, `firebase.py` signs in as the robot account from `.env` (REST, no browser) and:

- Sets `rooms/<robotUid>/robot = {active: true, uid}`, and `robots/<fleetId>/status` to `online`, `occupied` or `offline`.
- Streams `rooms/<robotUid>/operator`, the seat. When a cloud operator takes it, the robot posts its offer in `rooms/<robotUid>/robot/sessionDescription`: `{type: "offer", sdp, sessionId, offerId, streams}`.
- Applies the answer the operator writes into the seat, `sessionDescription: {type: "answer", sdp, offerId}`, if it answers the current offer.
- Makes a new peer connection, and a new offer, when the operator writes a fresh nonce to the seat's `cameraInfo["hr-renegotiate"]`. That is how a cloud operator recovers a dropped link.
- Ends the session when the seat changes hands, and withdraws the offer.

These are the fields the robot browser used for signaling, so the database rules are unchanged. Every ICE candidate is in the SDP on both sides, so no `candidate` is ever written.

A cloud operator who goes silent for 6 s stops the robot, but keeps the session for as long as they hold the seat, waiting for them to ask for a new peer connection.

The REST API has no `onDisconnect`, so a robot that dies without stopping leaves its slot active until the next launch reclaims it.

> _**NOTE:**_ Like before, only STUN is configured. Two networks that both use symmetric NAT need a TURN server: add one to `WEB_TELEOP_ICE_SERVERS` on the robot, and to `ICE_SERVERS` in `src/shared/robotconnection.ts`.

______________________________________________________________________

## Configuration

`start_ros2.sh` exports everything the server reads. Run on its own, the server falls back to the checkout's `.env` and `features.json`.

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `HOSTING_MODE` | `.env`, else `local` | `firebase` also serves cloud operators |
| `WEB_TELEOP_REPO_DIR` | `~/ament_ws/src/stretch4_web_teleop` | Checkout holding `.env` and `features.json` |
| `WEB_TELEOP_WS_HOST`, `WEB_TELEOP_WS_PORT` | `127.0.0.1`, `8765` | Where the LAN signaling websocket listens; `server.js` reads the same two |
| `WEB_TELEOP_VIDEO_FPS`, `WEB_TELEOP_GRIPPER_VIDEO_FPS` | `15`, `15` | Most frames per second sent. The cameras deliver about 22 (head; 10 for the 12 MP center camera) and 29 (gripper), but every frame costs CPU on a robot that is already busy |
| `WEB_TELEOP_VIDEO_MAX_DIM` | `1280` | Longest side of the overhead video, in pixels |
| `WEB_TELEOP_VIDEO_START_BITRATE` | `1000000` | Bitrate aiortc's encoders start at, bit/s; they adapt to the browser's bandwidth estimate from there |
| `WEB_TELEOP_VIDEO_MAX_BITRATE` | `2000000` | Ceiling for aiortc's VP8/H.264 encoders, bit/s. Keep the range narrow: aiortc restarts its VP8 encoder, sending a keyframe, whenever the target moves by more than 10% |
| `WEB_TELEOP_VIDEO_NICENESS` | `0` | Niceness of the camera and encoder threads; above 0, video yields the CPU to the rest of the robot at the cost of latency |
| `WEB_TELEOP_AUDIO_DEVICE` | `default` | ALSA capture device; empty disables robot audio |
| `WEB_TELEOP_ICE_SERVERS` | Google STUN | Comma-separated STUN/TURN URLs, for cloud and tunneled operators |
| `WEB_TELEOP_ICE_GATHER_TIMEOUT_S` | `1.5` | Longest wait for STUN answers before an offer |
| `FEATURE_*` | `features.json` | Feature flags, as `feature-flags.js` resolves them |

`GET http://127.0.0.1:8765/healthz` reports whether ROS is up, whether someone is driving, and for each camera the frames per second handed to the encoder and how old they were by then (`capture_to_encoder_ms`). `server.js` polls it for the local lobby's online/in-use status.

______________________________________________________________________

## How to add a new robot capability

1. **`shared/commands.tsx`:** define `interface MyCommand { type: "myCommand"; ... }` and add it to the `cmd` union.
1. **`shared/remoterobot.tsx`:** add `myAction() { this.robotChannel({ type: "myCommand" }); }`.
1. **`stretch4_web_teleop_server/ros_robot/`:** add a branch to `_dispatch` in `robot.py`, and implement it with rclpy in the area it belongs to (create its ROS interfaces in that area's `_init_*`). Never block: use `call_async` and action futures, as the existing handlers do. To send data back, call `self._emit({"type": "myState", ...})`. If the next message supersedes it, add its type to `LOSSY_TYPES` so it travels on the lossy channel.
1. **Operator side:** handle the new message type in `operator/tsx/index.tsx` and wire it to a function provider.

Run the Python tests with `python3 -m pytest test/python`. None of them needs ROS or a robot.
