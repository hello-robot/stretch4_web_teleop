# Software Architecture

![Software Architecture](../.gitbook/assets/software_architecture.png)

Stretch Web Teleop utilizes `ROS2`, `Python` (`aiohttp`, `aiortc`), `NodeJS`, and `TypeScript`. Webpack compiles two browser entrypoints (`src/pages/`): the **operator** teleoperation UI and the optional **home** fleet lobby. On the robot, one Python process, `web_teleop_server` (`stretch4_web_teleop_server/`, see [`primer_robot.md`](primer_robot.md)), serves operators:

- **Every operator** sends commands and receives reliable telemetry over a WebRTC data channel (`messages`).
- **LAN operators** set that peer connection up over a websocket at `wss://<robot>/teleop`, which the robot's `express` server (`server.js`) forwards to `web_teleop_server` on loopback. The websocket also admits them, and closing it ends the session.
- **Cloud operators** set it up through the Firebase room, so they never open a connection to the robot.
- **A WebRTC peer connection** (aiortc on the robot) carries what needs UDP for every operator: the overhead and gripper cameras, the robot's microphone, and a lossy `telemetry` data channel for joint states, odometry and map pose.
- **The cameras** come from stretch4_body's `SensorClient`. The Stretch Body Server owns the devices, so the ROS camera nodes (used by ArUco and pre-grasp) and `web_teleop_server` share them.
- **Everything else** goes through `rclpy` to the same ROS 2 nodes as before: `stretch_driver`, Nav2 (`dual_hesai.launch.py` lidars, AMCL or `slam_toolbox`), docking, localization, pre-grasp, the end-effector velocity limiter and the collision monitor.

There is no robot browser, no Playwright and no rosbridge.

When the interface is launched on the robot (see [`primer_launch.md`](primer_launch.md)), the `ROS2` stack (with `web_teleop_server`) and then the local `express` HTTPS server start in sequence. Depending on `HOSTING_MODE`, operators reach the robot through one or both doors:

- **`local` mode (default)**: Operators load `https://<robot-ip>/local/operator/` over the LAN (or remotely through a tunnel such as `ngrok` or Tailscale; see [`README.md`](../README.md#using-the-interface-remotely)), which opens `wss://<robot-ip>/teleop` on the same origin.
- **`firebase` mode (optional, self-hosted)**: `web_teleop_server` also joins the Firebase Realtime Database room `rooms/<robotUid>`. A cloud operator (`https://<project-id>.web.app/`) claims the operator seat there; the robot posts a WebRTC offer for that session in the room, the operator answers in its seat, and the session runs over the peer connection. WebRTC's NAT traversal reaches a robot behind a router, so no tunnel is needed.

Because commands and telemetry (`src/shared/commands.tsx`, `src/shared/remoterobot.tsx`) are version-coupled between the operator bundle and `web_teleop_server`, a Firebase Hosting deployment serves one shared fleet lobby (`/`) alongside multiple immutable, versioned operator **rails** (`/r/<tag>/operator/`). Each robot's onboard daemon (`scripts/stretch_firebase_daemon.js`) publishes its git tag to `robots/<fleetId>/build`, and the lobby routes each robot card to its matching `/r/<tag>/operator/?robot=<fleetId>` bundle (see [`primer_firebase_hosting.md`](primer_firebase_hosting.md)). A LAN operator's `hello` also carries a protocol version, and a mismatched operator is refused rather than misread.

> _**NOTE:**_ Only one operator session can be active at a time across both doors. `web_teleop_server` refuses other operators until the active session ends, and in `firebase` mode it holds the Firebase operator seat for LAN operators too, so the dashboard shows the robot as in use.

Once the robot accepts the operator, the interface renders the default layout (see [render logic flow](primer_software_architecture.md#render-logic-flow)) on the operator browser and the user can control the robot.

For example, when the user clicks a button to drive the robot forward, the command travels over the `messages` data channel to `web_teleop_server`, which publishes it to ROS 2. The robot sends information such as joint limits and collision state back to the operator. When the user closes the browser, or stops answering the robot's pings for 6 s, the robot stops and another operator can connect.

## Render Logic Flow

![Render Logic Flow](../.gitbook/assets/render_logic_flow.png)

The `StorageHandler` (`LocalStorageHandler` backed by browser `localStorage`, or `FirebaseStorageHandler` backed by Realtime Database `operators/<identity>`) persists and retrieves the operator's `layout` — including action mode, speed, and pilot controls — and passes it to `MobileOperator` on startup. `MobileOperator` is the root React component and manages all top-level state (button collisions, camera selection, velocity scale, active scene, etc.). It initializes a set of **Function Providers** (e.g. `ButtonFunctionProvider`, `RunStopFunctionProvider`, `BatteryStateFunctionProvider`) that abstract the communication layer between UI components and the remote robot, exposing functions and firing callbacks back into `MobileOperator` when robot state changes.

`MobileOperator` renders a **Scenes** container that holds the currently active scene alongside `FooterGlobal`. Each scene (currently `PilotMode` and `AutoNav`) is a self-contained view: `PilotMode` hosts the overhead camera, drive controls, movement recorder, and gripper picture-in-picture, while `AutoNav` hosts the occupancy-grid map and autonomous navigation controls. `FooterGlobal` is always visible and provides the **Scene Switcher** (via `MainMenu`) to transition between scenes, a **Battery Indicator**, and the **Run-Stop** button.
