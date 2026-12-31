# Primer: Robot Server

The robot side of web teleop is one Python process, `web_teleop_server`, started by the ROS launch (`launch/web_interface.launch.py`). It replaced the headless Firefox robot page, Playwright, rosbridge, `tf2_web_republisher` and the `configure_video_streams` image republishers.

It does four things:

- **Serves operators**: who drives, every command and reliable telemetry. LAN operators connect over a websocket; cloud operators over a WebRTC data channel, set up through the Firebase room.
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
├── session.py           # The one operator session, over a websocket or a data channel
├── webrtc.py            # One aiortc peer connection per session
├── media.py             # SensorClient camera threads, aiortc tracks, microphone
├── gripper_overlay.py   # Grasping overlays drawn on the gripper camera
├── overlay_utils.py     # Drawing and geometry helpers for those overlays
├── firebase.py          # Cloud signaling and seat leases over the Realtime Database REST API
├── ros_robot.py         # RosRobot: operator commands to ROS, ROS state to telemetry
└── ros_robot_logic.py   # ROS-free logic behind RosRobot (unit tested)
nodes/web_teleop_server.py   # The executable the launch file starts
```

`main.py` runs three kinds of thread: an asyncio loop for the websocket, aiortc and Firebase; an rclpy `MultiThreadedExecutor` for `RosRobot`; and one thread per camera stream, because `SensorClient` blocks.

______________________________________________________________________

## How an operator connects

### LAN operators

1. The page opens `wss://<host>/teleop`. `server.js` forwards it to `ws://127.0.0.1:8765/teleop`, so the page and its websocket share one origin, port and certificate.
1. The page sends `{"kind": "hello", "protocol": 1, "sessionId", "transport": "local"}`.
1. `session.py` admits one operator at a time, across both doors.
   - The same `sessionId` reconnecting replaces its own half-open socket.
   - Anyone else gets `{"kind": "rejected", "reason": "occupied"}`.
   - In `firebase` mode, a LAN operator also claims a `transport: "local"` seat in the Realtime Database, so cloud operators see the robot as in use.
1. The robot replies `welcome`, stops whatever the last session left moving, opens the cameras, and sends a WebRTC `offer` over the websocket. The offer names its streams by transceiver mid (`{"0": "overhead", "1": "gripper", "2": "audio"}`).
1. The page answers once its ICE gathering finishes. No candidates are trickled.
1. The robot pings every second. An operator silent for 6 s is dropped: the robot stops and the seat is freed.

### Cloud operators

Holding the Firebase seat is what admits a cloud operator, so there is no hello. When one takes the seat, the robot posts an offer for their session in the room. That offer adds a reliable, ordered data channel named `messages`. The operator answers in their own seat, and once `messages` opens the session runs over it exactly as over the websocket: `welcome`, commands, telemetry, pings. See [Firebase signaling](#firebase-signaling).

Because the operator never opens a connection to the robot, WebRTC's NAT traversal (STUN) is all it takes to reach a robot behind a router.

The full message list for both is at the top of `session.py`. Application messages, those with a `type`, are unchanged from the data-channel era: `src/shared/commands.tsx` operator to robot, `src/shared/util.tsx` robot to operator. Either side may send a JSON array of them.

### Which channel telemetry takes

| Messages | Channel | Why |
| :--- | :--- | :--- |
| `validJointState`, `odom`, `amclPose` | WebRTC `telemetry` data channel: unordered, no retransmits | The next message supersedes a lost one. Until the channel opens they fall back to the session's link, latest per type only. |
| Everything else (action states, run-stop, map chunks, tool, ...) | The session's link (websocket or `messages`), in order | Must arrive, and in order |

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
  - `nodes/grasping_perception_node.py` wraps the same `GripperOverlay` for RViz.

Cameras open when the first operator arrives and close 30 s after the last one leaves.

> _**NOTE:**_ The Stretch Body Server has to run a version with the sensor process (`SensorClient`). If it does not, the camera threads log `No answer about sensors from the Stretch Body Server` and retry every 2 s.

______________________________________________________________________

## ROS

`RosRobot` (`ros_robot.py`) is the rclpy port of what the robot page did through rosbridge. It handles every command type the page handled, except the four `session.py` and `media.py` own: `setCameraPerspective`, `setExpandedGripper`, `getVoiceCapability` and `requestVoiceToken`.

Its state lives on one private asyncio loop, like the browser's single JS thread. ROS callbacks and operator commands are posted onto it, so executor threads never block, and a service that is not running fails after 1 s.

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
| `WEB_TELEOP_WS_HOST`, `WEB_TELEOP_WS_PORT` | `127.0.0.1`, `8765` | Where the LAN websocket server listens; `server.js` reads the same two |
| `WEB_TELEOP_VIDEO_FPS`, `WEB_TELEOP_GRIPPER_VIDEO_FPS` | `15`, `15` | Camera stream rates |
| `WEB_TELEOP_VIDEO_MAX_DIM` | `1280` | Longest side of the overhead video, in pixels |
| `WEB_TELEOP_VIDEO_MAX_BITRATE` | `3000000` | Ceiling for aiortc's VP8/H.264 encoders, bit/s |
| `WEB_TELEOP_AUDIO_DEVICE` | `default` | ALSA capture device; empty disables robot audio |
| `WEB_TELEOP_ICE_SERVERS` | Google STUN | Comma-separated STUN/TURN URLs |
| `FEATURE_*` | `features.json` | Feature flags, as `feature-flags.js` resolves them |

`GET http://127.0.0.1:8765/healthz` reports whether ROS is up, whether someone is driving, and frame counts. `server.js` polls it for the local lobby's online/in-use status.

______________________________________________________________________

## How to add a new robot capability

1. **`shared/commands.tsx`:** define `interface MyCommand { type: "myCommand"; ... }` and add it to the `cmd` union.
1. **`shared/remoterobot.tsx`:** add `myAction() { this.robotChannel({ type: "myCommand" }); }`.
1. **`stretch4_web_teleop_server/ros_robot.py`:** add a branch to `_dispatch` and implement it with rclpy. Never block: use `call_async` and action futures, as the existing handlers do. To send data back, call `self._emit({"type": "myState", ...})`. If the next message supersedes it, add its type to `LOSSY_TYPES` so it travels on the lossy channel.
1. **Operator side:** handle the new message type in `operator/tsx/index.tsx` and wire it to a function provider.

Run the Python tests with `python3 -m pytest test/python`. None of them needs ROS or a robot.
