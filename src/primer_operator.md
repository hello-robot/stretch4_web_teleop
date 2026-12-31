# Primer: Operator Page

The **operator page** is the browser-based UI through which a user teleoperates the Stretch 4 robot. It connects to `web_teleop_server` on the robot over a websocket on the LAN or a WebRTC data channel from the cloud (commands and telemetry), plus WebRTC media (cameras, robot audio, lossy telemetry), receives sensor/camera data, and sends movement commands back.

> For a step-by-step checklist of adding a new capability end to end, see [How to Add a New Feature (Summary)](#how-to-add-a-new-feature-summary) below and [`primer_robot.md`](primer_robot.md#how-to-add-a-new-robot-capability-summary).

______________________________________________________________________

## Directory Layout

```
src/pages/operator/
├── html/                        # Entry HTML page
├── css/                         # Page and component stylesheets
├── icons/                       # SVG icon assets
└── tsx/                         # All TypeScript/React source
    ├── index.tsx                # Module entry point — bootstraps WebRTC and renders root
    ├── MobileOperator.tsx       # Mobile operator root component
    ├── function_providers/      # Logic layer connecting UI to the robot
    ├── layout_components/       # Composite, stateful UI components
    ├── basic_components/        # Small, reusable UI primitives
    ├── static_components/       # Mostly-fixed UI panels (header, sidebar, etc.)
    ├── storage_handler/         # Layout persistence (local or Firebase)
    ├── utils/                   # Shared types, enums, and small utilities
    └── default_layouts/         # JSON default layout configs
```

______________________________________________________________________

## Shared Layer (`src/shared/`)

Before describing the operator page itself, it helps to understand the shared layer it builds on. These modules define the common language and signaling transport between the two browser peers. Under multi-rail Firebase Hosting, WebRTC data-channel schemas (`commands.tsx`, `remoterobot.tsx`, `util.tsx`) are paired per release tag via `/r/<tag>/operator/`, whereas Realtime Database signaling rooms (`signaling/`) are governed by one shared live `database.rules.json` across all active rails (see [`primer_firebase_hosting.md`](primer_firebase_hosting.md)).

### `commands.tsx`

This file defines the common language between the operator and the robot. It defines every **command** the interface can transmit — the full vocabulary of robot actions. For example, you can ask Nav2 to navigate the robot using the MoveBaseCommand, or you can ask the driver for the battery's current voltage using GetBatteryStateCommand. Every action taken in the web interface is converted into a command and sent over the session's link (the websocket on the LAN, a WebRTC data channel from the cloud) to `web_teleop_server`, where it is interpreted and further transmitted to Stretch's ROS2 packages.

Each command is a TypeScript interface with a `type` discriminant:

```ts
export interface HomeTheRobotCommand {
    type: "homeTheRobot";
}
```

All commands are collected into the `cmd` union type, which is what the session's link actually carries:

```ts
export type cmd = DriveCommand | IncrementalMove | HomeTheRobotCommand | ...;
```

**When adding a new capability**, define its command here first.

### `remoterobot.tsx`

This file wraps the logic for receiving and transmitting commands, sensor streams, etc. over the robot connection in a nice API for the operator browser. You can think of `RemoteRobot` as the bridge between the operator browser and the robot. The interface creates a single instance of `RemoteRobot` and uses it for the duration of the session that it is connected to the robot. On the other end, `web_teleop_server` is listening for commands from / transmitting data to `RemoteRobot`. Each method packages a command and sends it over the session's link:

```ts
homeTheRobot() {
    let cmd: HomeTheRobotCommand = { type: "homeTheRobot" };
    this.robotChannel(cmd);
}
```

**When adding a new capability**, add a method to `RemoteRobot` that dispatches the new command.

### `util.tsx`

This file contains shared custom message types, variables, and enums For example, this file defines the WebRTC message types:

```js
export type WebRTCMessage =
    ...
    | cmd;
```

`cmd` is imported from `commands.tsx`. This means all commands defined in `commands.tsx` can be transmitted over WebRTC. You do not need to edit this file for the homing functionality, you just need to define your command as described [in this section](#commandstsx).

You generally do not need to edit this file unless adding a new message type.

### `robotconnection.ts`

*Note: You should rarely need to touch this file.*

`RobotConnection` opens the session with the robot. On the LAN it sends `hello` over the websocket; from the cloud it waits for the robot's offer in the Firebase room, and the session runs over the `messages` data channel. Either way it answers the robot's WebRTC offer (video, audio and the lossy `telemetry` data channel), answers pings, and reconnects when the link drops. The protocol is described at the top of `stretch4_web_teleop_server/session.py`.

### `signaling/`

Finds the robot (`get_rendezvous.ts`): `LocalRendezvous` for `/local/operator/` uses `wss://<host>/teleop` on the page's own origin; `FirebaseRendezvous` for cloud operator bundles claims the operator seat in Realtime Database `rooms/<robotUid>` (seat rules in `operatorSeat.ts`) and carries the WebRTC offer and answer through the room.

______________________________________________________________________

## Entry Point: `tsx/index.tsx`

This file is the module entry. It:

1. **Creates** all `FunctionProvider` singletons (see below).
1. **Establishes** the connection to the robot (`RobotConnection`).
1. **Handles two connection callbacks**:
   - `handleRemoteTrackAdded()` — subscribes to video/audio media channels so they feed the camera views.
   - `handleWebRTCMessage()` — a switch statement that routes incoming robot data to the right function provider or state variable:
     ```ts
     case "isRunStopped":
         remoteRobot.sensors.setRunStopState(message.enabled);
     case "moveBaseState":
         underMapFunctionProvider.setMoveBaseState(message.message);
     case "occupancyGrid":
         // chunked and assembled into occupancyGrid module-level var
     ```
1. **Calls** `initializeOperator()` once the robot has accepted the session and is answering, which:
   - Creates the `RemoteRobot` instance and sets up its sensor callbacks.
   - Creates the `StorageHandler` (loads the saved layout).
   - Instantiates providers that require storage (e.g. `MovementRecorderFunctionProvider`, `UnderMapFunctionProvider`, etc.).
   - Renders `MobileOperator` (Note, we currently only have the mobile version of the operator page. On desktop, the mobile operator page is scaled up to fit the screen).

Key module-level exports that components import directly (no prop-drilling):
| Export | Type | Description |
| :--- | :--- | :--- |
| `buttonFunctionProvider` | `ButtonFunctionProvider` | Main movement logic |
| `runStopFunctionProvider` | `RunStopFunctionProvider` | Run-stop state |
| `BatteryStateFunctionProvider` | `BatteryStateFunctionProvider` | Battery display |
| `movementRecorderFunctionProvider` | `MovementRecorderFunctionProvider` | Playback/recording |
| `underMapFunctionProvider` | `UnderMapFunctionProvider` | Autonomous navigation |
| `homeTheRobotFunctionProvider` | `HomeTheRobotFunctionProvider` | Homing sequence |
| `cameraSwitcherFunctionProvider` | `CameraSwitcherFunctionProvider` | Camera perspective |
| `pregraspFunctionProvider` | `PregraspFunctionProvider` | Moving to an object clicked in a camera view |
| `occupancyGrid` | `ROSOccupancyGrid \| undefined` | Current map data |
| `stretchTool` | `StretchTool` | Currently mounted tool |
| `storageHandler` | `StorageHandler` | Persisted layout/recordings |

______________________________________________________________________

## Root Components

### `MobileOperator.tsx`

The active root component rendered on the user's device. Renders two the **Pilot Mode** scene by default (live camera + robot controls) and the **Auto Nav** scene can but accessed from the scene menu (map-based autonomous navigation).

______________________________________________________________________

## Function Providers (`tsx/function_providers/`)

The **function provider** pattern is the core architectural idea: React components are kept logic-free. Each component is given a function provider object at render time, and calls methods on it in response to user interactions. Components define an enum naming the actions they need, and the provider returns an anonymous function for each:

```ts
// In the component:
export enum HomeTheRobotFunction { Home }

// In the provider:
public provideFunctions(fn: HomeTheRobotFunction) {
    switch (fn) {
        case HomeTheRobotFunction.Home:
            return () => { FunctionProvider.remoteRobot?.homeTheRobot(); };
    }
}

// In the component's render:
const Home = homeTheRobotFunctionProvider.provideFunctions(HomeTheRobotFunction.Home);
<button onClick={Home}>Home</button>
```

### `FunctionProvider` (base class)

All providers extend this. It holds:

- `static remoteRobot` — the single shared `RemoteRobot` instance (set via `addRemoteRobot()`)
- `static velocityScale`, `actionMode`, `pilotControlsCurrent` — global control settings shared across all providers
- `setBaseVelocity()` / `incrementalJointMovement()` / `continuousJointMovement()` — shared motion helpers that manage the velocity heartbeat interval (sent every 25 ms)
- `stopCurrentAction()` — cancels any active velocity send loop or timeout

### `ButtonFunctionProvider`

The heaviest provider. Maps every `ButtonPadButton` enum value to robot actions. Handles:

- Different **action modes**: `StepActions` (tap once, move discrete amount), `PressRelease` (hold for continuous), `ClickClick` (tap to start, tap to stop)
- **Joint state callbacks** from the robot → updates which buttons are at their limits/in collision → updates `ButtonStateMap` for the UI
- Drive, arm, lift, wrist, gripper, head, and camera-perspective commands

### `MovementRecorderFunctionProvider`

Manages recording and playing back sequences of joint poses. Interfaces with `StorageHandler` to persist recordings. Streams playback state back via operator callback.

### `UnderMapFunctionProvider`

Handles autonomous move-base navigation. Sends navigation goals via `RemoteRobot`, receives action state feedback, and exposes an operator callback for alert rendering.

### `HomeTheRobotFunctionProvider`

Tracks homing and robot mode state. Exposes `updateModeState()` and `updateIsHomedState()` for the WebRTC message handler to call.

### `RunStopFunctionProvider`

Tracks the software run-stop state. Exposes `updateRunStopState()`.

### `BatteryStateFunctionProvider`

Tracks battery voltage. Exposes `updateVoltage()`.

### `MapFunctionProvider`

Handles click-on-map → navigation goal conversion.

### `CameraSwitcherFunctionProvider`

Manages which camera perspective is active.

______________________________________________________________________

## Component Folders

There are three component folders, each with a different intended scope:

- **`layout_components/`** — customizable components that form the interactive body of the interface (camera views, button pads, map, movement recorder). In the desktop `Operator`, these can be added, removed, or rearranged by toggling "Customize".
- **`static_components/`** — fixed components found in the header, footer, or sidebar (speed controls, action mode selector, run-stop, occupancy grid canvas, etc.). They cannot be moved by the user.
- **`basic_components/`** — generic, robot-agnostic UI primitives (dropdowns, modals, carousels, tab groups) used to build the above two.

### Notable Layout Components

| Component | Purpose |
| :--- | :--- |
| `PilotMode` | Top-level pilot scene: camera view + controls tab group + movement recorder + footer |
| `SimpleCameraView` | Renders a single camera video stream |
| `GripperCamPIP` | Gripper camera picture-in-picture overlay |
| `ButtonPad` | Grid of robot control buttons; receives functions from `ButtonFunctionProvider` |
| `MovementRecorder` | Feature for recording, naming, editing, and replaying pose sequences |
| `AutoNav` | Map view + click-to-navigate goal setting |
| `FooterPilotMode` | Bottom toolbar: camera switcher, pre-grasp, action speed, action mode, scene navigation |
| `FooterAutoNav` | Bottom toolbar in auto-nav scene: goal input, move-base controls |
| `FooterGlobal` | Persistent bottom bar switching between pilot/auto-nav scenes |
| `HomeTheRobot` | Prominent banner shown when robot is un-homed, with a "Home" button |

### Notable Static Components

| Component | Purpose |
| :--- | :--- |
| `ActionMode` | Dropdown: Step Actions / Press-Release / Click-Click |
| `ActionSpeed` | Speed selector (Slowest → Fastest) |
| `PilotControlsToggle` | Switches between button pad layouts (Omni Drive, Arm, etc.) |
| `RunStop` | Software run-stop indicator/button |
| `OccupancyGrid` | Canvas-based 2D map renderer (CreateJS); robot marker, goal marker, saved pose markers |
| `CameraSwitcher` | Buttons to switch camera perspective |

### Notable Basic Components

| Component | Purpose |
| :--- | :--- |
| `SceneCarousel` | Horizontally scrollable scene switcher carousel |
| `PlaybackStatusbar` | Progress bar for movement playback |
| `Flex` | Lightweight flexbox layout wrapper |

______________________________________________________________________

## Storage Handler (`tsx/storage_handler/`)

Persists the operator's layout, map poses, and movement recordings across sessions. Two backends:

- **`LocalStorageHandler`** — uses browser `localStorage`; used when `process.env.storage === "localstorage"`.
- **`FirebaseStorageHandler`** — syncs to **Firebase Realtime Database** under `operators/<alias || uid>`; used when `process.env.storage === "firebase"`.

Both implement the common `StorageHandler` interface. Because all deployed release rails (`/r/<tag>/operator/`) read and write the same `operators/<identity>` node in Realtime Database, schema changes to persisted layouts, map poses, or recordings must remain backward-compatible with older rails still listed in `release.json` (see [`primer_firebase_hosting.md`](primer_firebase_hosting.md)).

______________________________________________________________________

## Utils (`tsx/utils/`)

| File | Contents |
| :--- | :--- |
| `component_definitions.tsx` | Enums and types for the layout system: `ComponentType`, `CameraViewId`, `ActionModeType`, `LayoutDefinition`, `ComponentDefinition`, etc. |
| `genUUID.tsx` | Thin wrapper around the uuid library |
| `hex-to-rgb-array.tsx` | `#rrggbb` → `[r, g, b]` color conversion |
| `svg.tsx` | Inline SVG strings for all button pad icons (arm directions, gripper, head, etc.) |

______________________________________________________________________

## Full Data Flow

```
WebRTC media (aiortc on the robot)
        │
        ▼
  handleRemoteTrackAdded()      ← feeds camera <video> elements

websocket (LAN) or "messages" channel (cloud), + lossy "telemetry" channel (robot → operator)
        │
        ▼
  handleWebRTCMessage()         ← index.tsx switch statement
        │
  ┌─────┴──────────────────────────────────────────────┐
  │ joint states   → buttonFunctionProvider            │
  │ battery        → BatteryStateFunctionProvider    │
  │ mode/homed     → homeTheRobotFunctionProvider      │
  │ run-stop       → runStopFunctionProvider           │
  │ occupancy grid → occupancyGrid (module-level var)  │
  │ move-base      → underMapFunctionProvider          │
  │ playback       → movementRecorderFunctionProvider  │
  └────────────────────────────────────────────────────┘
        │
        ▼
  React components re-render (via provider callbacks)
        │
  User interaction (button press, map click, etc.)
        │
        ▼
  FunctionProvider.provideFunctions(SomeEnum.Action)()
        │
        ▼
  RemoteRobot.someAction()   →   cmd object
        │
        ▼
  websocket wss://<robot>/teleop (LAN) or "messages" channel (cloud) (operator → robot)
        │
        ▼
  web_teleop_server: RosRobot._dispatch()
        │
        ▼
  rclpy → ROS2 topics, services, actions
```

______________________________________________________________________

## How to Add a New Feature (Summary)

1. **`shared/commands.tsx`** — define a new `interface MyCommand { type: "myCommand"; ... }` and add it to the `cmd` union.
1. **`shared/remoterobot.tsx`** — add a method `myAction() { this.robotChannel({ type: "myCommand" }); }`.
1. **`stretch4_web_teleop_server/ros_robot.py`** — add a branch for `"myCommand"` to `_dispatch()` and implement it with rclpy (see [`primer_robot.md`](primer_robot.md)).
1. **`operator/tsx/function_providers/MyFunctionProvider.tsx`** — extend `FunctionProvider`, implement `provideFunctions()`.
1. **`operator/tsx/index.tsx`** — instantiate the new provider and wire up any robot message callbacks.
1. **Component** — define the `enum MyFunction` and render a component that calls `myFunctionProvider.provideFunctions(...)`.

> _**NOTE:**_ While developing a new `cmd` on a branch or dirty working tree, test via `/local/operator/`, `https://<robot-ip>/operator/`, or a preview channel (`./launch_interface.sh -f` `branch-*` or `npm run deploy:hosting -- --preview` `rails-*`). On the live Firebase Hosting site, cards for unreleased checkouts route to the nearest ancestor `<tag>` rail (`/r/<tag>/operator/`), which will not yet contain your new command (see [`primer_firebase_hosting.md`](primer_firebase_hosting.md)).

______________________________________________________________________

## Key Design Decisions

**Function providers are singletons, not React context.** Components import them directly from `index.tsx`. This avoids prop-drilling but means the providers are module-global — they exist for the lifetime of the page.

**Action modes are global, not per-component.** `FunctionProvider.actionMode` is a static field. All button pads share the same mode.

**The operator does not talk to ROS directly.** All ROS communication goes through `web_teleop_server` on the robot (`RosRobot` ↔ rclpy). The operator only speaks to it through `remoterobot.tsx` and `RobotConnection`.

**The operator bundle runs under three `publicPath` prefixes (`/local/`, `/`, and `/r/<tag>/`).** Always import static assets (icons, fonts, media) through webpack or use `./` relative URLs; root-absolute paths such as `/operator/...` fail when served from `/local/operator/` or `/r/<tag>/operator/`.
