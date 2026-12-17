import { createRoot } from "react-dom/client";
import "robot/css/index.css";
import { Transform } from "roslib";
import {
    FEATURE_ARUCO_LOCALIZATION,
    FEATURE_VOICE_CONTROL_INTERFACE,
    FEATURE_VOICE_INPUT_RECORDING,
} from "shared/featureFlags";
import { loginFirebaseSignalerAsRobot } from "shared/signaling/get_signaler";
import {
    ActionState,
    ActionStateMessage,
    audioProps,
    BatteryState,
    BatteryStateMessage,
    CollisionAvoidanceMessage,
    CollisionMonitorFeedback,
    CollisionMonitorFeedbackMessage,
    delay,
    gripperProps,
    isBatteryCharging,
    IsDrinkLockedMessage,
    IsHomedMessage,
    IsRunStoppedMessage,
    LeaseStatusMessage,
    LocalizationCapabilityMessage,
    LocalizationStatus,
    LocalizationStatusMessage,
    MapPoseMessage,
    MaxEeSpeedMessage,
    NavPlanMessage,
    ModeMessage,
    navigationProps,
    OccupancyGridMessage,
    OccupancyGridUnavailableMessage,
    OdomMessage,
    parseToolMetadata,
    RobotPose,
    ROSOccupancyGrid,
    ROSOdometry,
    ValidJointStateDict,
    ValidJointStateMessage,
    VoiceCapabilityMessage,
    VoiceTokenMessage,
    WebRTCMessage,
} from "shared/util";
import { StretchToolMessage } from "../../../shared/util";
import { WebRTCConnection } from "../../../shared/webrtcconnections";
import { SetCollisionAvoidanceCommand } from "shared/commands";
import { Robot } from "../../robot/tsx/robot";
import { AudioStream } from "./audiostreams";
import { AllVideoStreamComponent, VideoStream } from "./videostreams";

export const robot = new Robot({
    jointStateCallback: forwardJointStates,
    batteryStateCallback: forwardBatteryState,
    occupancyGridCallback: forwardOccupancyGrid,
    occupancyGridUnavailableCallback: forwardOccupancyGridUnavailable,
    odomCallback: forwardOdom,
    moveBaseResultCallback: (goalState: ActionState) =>
        forwardActionState(goalState, "moveBaseState"),
    autoDockResultCallback: (goalState: ActionState) =>
        forwardActionState(goalState, "autoDockState"),
    undockResultCallback: (goalState: ActionState) =>
        forwardActionState(goalState, "undockState"),
    pregraspResultCallback: (goalState: ActionState) =>
        forwardActionState(goalState, "pregraspState"),
    playbackPosesResultCallback: (goalState: ActionState) =>
        forwardActionState(goalState, "playbackPosesState"),
    amclPoseCallback: forwardAMCLPose,
    localizationStatusCallback: forwardLocalizationStatus,
    navPlanCallback: forwardNavPlan,
    modeCallback: forwardMode,
    isHomedCallback: forwardIsHomed,
    isRunStoppedCallback: forwardIsRunStopped,
    isDrinkLockedCallback: forwardIsDrinkLocked,
    stretchToolCallback: forwardStretchTool,
    leaseStatusCallback: forwardLeaseStatus,
    maxEeSpeedCallback: forwardMaxEeSpeed,
    collisionAvoidanceCallback: forwardCollisionAvoidance,
    collisionMonitorFeedbackCallback: forwardCollisionMonitorFeedback,
});

export let connection: WebRTCConnection;
export let navigationStream = new VideoStream(navigationProps);
export let gripperStream = new VideoStream(gripperProps);
export let audioStream = new AudioStream(audioProps);
// let occupancyGrid: ROSOccupancyGrid | undefined;

connection = new WebRTCConnection({
    peerRole: "robot",
    polite: false,
    onRobotConnectionStart: handleSessionStart,
    onMessage: handleMessage,
    onDisconnect: () => robot.stopExecution(true),
});
robot.setOnRosConnectCallback(async () => {
    robot.subscribeToVideo({
        topicName: "/navigation_camera/image_raw/rotated/compressed",
        callback: navigationStream.updateImage,
    });
    navigationStream.start();

    robot.subscribeToVideo({
        topicName: "/grasping_perception/annotated_image/compressed",
        callback: gripperStream.updateImage,
    });
    gripperStream.start();

    await audioStream.start().catch((err) => {
        console.error("AudioStream start failed:", err);
    });

    robot.getOccupancyGrid();

    console.log(
        "Waiting for configured signaler (i.e. logging in if using Firebase)"
    );
    try {
        await loginFirebaseSignalerAsRobot();
        console.log("Firebase login successful!");
    } catch (e) {
        console.error("Firebase login FAILED:", e);
    }
    await connection.configure_signaler("");
    console.log("Signaler ready! Joining room.");
    let joinedRobotRoom = await connection.joinRobotRoom();
    while (!joinedRobotRoom) {
        await delay(500);
        joinedRobotRoom = await connection.joinRobotRoom();
    }

    return Promise.resolve();
});
robot.connect();

/**
 * Handles WebRTC session start when an operator joins the robot room.
 * Removes existing tracks, attaches navigation, gripper, and robot audio tracks,
 * and opens the bidirectional data channels.
 */
function handleSessionStart(): void {
    robot.stopExecution(true);
    connection.removeTracks();

    console.log("adding local media stream to peer connection");

    let stream: MediaStream = navigationStream.outputVideoStream!;
    stream
        .getTracks()
        .forEach((track) => connection.addTrack(track, stream, "overhead"));

    stream = gripperStream.outputVideoStream!;
    stream
        .getTracks()
        .forEach((track) => connection.addTrack(track, stream, "gripper"));

    if (audioStream.outputAudioStream) {
        stream = audioStream.outputAudioStream;
        const audioTracks = stream.getTracks();
        if (audioTracks.length > 0) {
            audioTracks.forEach((track) =>
                connection.addTrack(track, stream, "audio")
            );
            console.log("Added robot audio track to peer connection");
        } else {
            console.warn("No audio tracks found on robot outputAudioStream");
        }
    }

    connection.openDataChannels();
}

function forwardActionState(state: ActionState, type: string) {
    if (!connection) throw "WebRTC connection undefined!";

    connection.sendData({
        type: type,
        message: state,
    } as ActionStateMessage);
}

function forwardLocalizationStatus(status: LocalizationStatus) {
    // The topic is latched, so a result can arrive before an operator connects.
    if (!connection) return;
    connection.sendData({
        type: "localizationStatus",
        message: status,
    } as LocalizationStatusMessage);
}

function forwardLocalizationCapability() {
    if (!connection) throw "WebRTC connection undefined!";
    connection.sendData({
        type: "localizationCapability",
        aruco: FEATURE_ARUCO_LOCALIZATION,
    } as LocalizationCapabilityMessage);
}

function forwardMode(mode: string) {
    if (!connection) throw "WebRTC connection undefined!";

    connection.sendData({
        type: "mode",
        value: mode,
    } as ModeMessage);
}

function forwardIsHomed(isHomed: boolean) {
    if (!connection) throw "WebRTC connection undefined!";

    connection.sendData({
        type: "isHomed",
        value: isHomed,
    } as IsHomedMessage);
}

function forwardIsRunStopped(isRunStopped: boolean) {
    if (!connection) throw "WebRTC connection undefined!";

    connection.sendData({
        type: "isRunStopped",
        enabled: isRunStopped,
    } as IsRunStoppedMessage);
}

function forwardIsDrinkLocked(isDrinkLocked: boolean) {
    if (!connection) throw "WebRTC connection undefined!";

    connection.sendData({
        type: "isDrinkLocked",
        enabled: isDrinkLocked,
    } as IsDrinkLockedMessage);
}

function forwardLeaseStatus(holder: string, isDriverHolding: boolean) {
    if (!connection) throw "WebRTC connection undefined!";

    connection.sendData({
        type: "leaseStatus",
        holder: holder,
        isDriverHolding: isDriverHolding,
    } as LeaseStatusMessage);
}

function forwardStretchTool(value: string) {
    if (!connection) throw "WebRTC connection undefined!";

    const isActuated = robot.isToolActuated();
    connection.sendData({
        type: "stretchTool",
        value: value,
        toolMetadata: parseToolMetadata(value, isActuated),
    } as StretchToolMessage);
}

// @flag voice_control_interface
function forwardVoiceCapability() {
    if (!connection) throw "WebRTC connection undefined!";

    connection.sendData({
        type: "voiceCapability",
        enabled: FEATURE_VOICE_CONTROL_INTERFACE,
        voiceInputRecording:
            FEATURE_VOICE_CONTROL_INTERFACE && FEATURE_VOICE_INPUT_RECORDING,
    } as VoiceCapabilityMessage);
}

/**
 * Mint an OpenAI Realtime credential from the local server and relay it to
 * the operator. The robot browser runs on the robot itself, so the server
 * accepts this loopback request without an operator voice session token.
 */
// @flag voice_control_interface
async function forwardVoiceToken() {
    if (!connection) throw "WebRTC connection undefined!";

    const reply = (message: Omit<VoiceTokenMessage, "type">) =>
        connection.sendData({ type: "voiceToken", ...message } as VoiceTokenMessage);

    if (!FEATURE_VOICE_CONTROL_INTERFACE) {
        reply({ error: "Voice control is not enabled on this robot" });
        return;
    }
    try {
        const r = await fetch("/openai-realtime/token", {
            method: "GET",
            credentials: "same-origin",
        });
        if (!r.ok) {
            reply({ error: `Token endpoint HTTP ${r.status}: ${(await r.text()).slice(0, 200)}` });
            return;
        }
        reply({ credential: (await r.json()) as Record<string, unknown> });
    } catch (err) {
        reply({ error: err instanceof Error ? err.message : String(err) });
    }
}

function forwardMaxEeSpeed(maxEeSpeed: number) {
    if (!connection) throw "WebRTC connection undefined!";

    connection.sendData({
        type: "maxEeSpeed",
        maxEeSpeed: maxEeSpeed,
    } as MaxEeSpeedMessage);
}

function forwardCollisionMonitorFeedback(status: CollisionMonitorFeedback) {
    if (!connection) return;

    connection.sendData({
        type: "collisionMonitorFeedback",
        status: status,
    } as CollisionMonitorFeedbackMessage);
}

function forwardCollisionAvoidance(
    enabled: boolean,
    collisionMonitorActive: boolean
) {
    if (!connection) return;

    connection.sendData({
        type: "collisionAvoidance",
        enabled: enabled,
        collisionMonitorActive: collisionMonitorActive,
    } as CollisionAvoidanceMessage);
}

function forwardJointStates(
    robotPose: RobotPose,
    jointValues: ValidJointStateDict,
    effortValues: ValidJointStateDict
) {
    if (!connection) throw "WebRTC connection undefined!";

    connection.sendData({
        type: "validJointState",
        robotPose: robotPose,
        jointsInLimits: jointValues,
        jointsInCollision: effortValues,
    } as ValidJointStateMessage);
}

function forwardBatteryState(batteryState: BatteryState) {
    if (!connection) throw "WebRTC connection undefined";

    connection.sendData({
        type: "batteryState",
        percentage: batteryState.percentage,
        isCharging: isBatteryCharging(batteryState),
    } as BatteryStateMessage);
}

function forwardOdom(odom: ROSOdometry) {
    if (!connection) throw "WebRTC connection undefined";

    connection.sendData({
        type: "odom",
        message: odom,
    } as OdomMessage);
}

function forwardOccupancyGridUnavailable() {
    if (!connection) throw "WebRTC connection undefined";

    connection.sendData({
        type: "occupancyGridUnavailable",
    } as OccupancyGridUnavailableMessage);
}

function forwardOccupancyGrid(occupancyGrid: ROSOccupancyGrid) {
    if (!connection) throw "WebRTC connection undefined";

    let splitOccupancyGrid: ROSOccupancyGrid = {
        header: occupancyGrid.header,
        info: occupancyGrid.info,
        data: [],
    };

    const data_size = 50000;
    for (let i = 0; i < occupancyGrid.data.length; i += data_size) {
        const data_chunk = occupancyGrid.data.slice(i, i + data_size);
        splitOccupancyGrid.data = data_chunk;
        connection.sendData({
            type: "occupancyGrid",
            message: splitOccupancyGrid,
        } as OccupancyGridMessage);
    }

    // occupancyGrid.data = occupancyGrid.data.slice(0, 70000)
    // console.log('forwarding', occupancyGrid)
    // connection.sendData({
    //     type: 'occupancyGrid',
    //     message: occupancyGrid
    // } as OccupancyGridMessage);
}

// Keep amclPose on the data channel during nav (joint state is chatty).
const AMCL_POSE_MIN_INTERVAL_MS = 500; // ~2 Hz max
const AMCL_POSE_HEARTBEAT_MS = 1000; // refresh even if nearly static
const AMCL_POSE_MIN_TRANSLATION_M = 0.02;
const AMCL_POSE_MIN_YAW_RAD = 0.03;
let lastAmclPoseSentAt = 0;
let lastAmclPoseSent: Transform | undefined;

function yawFromQuaternion(rotation: {
    x: number;
    y: number;
    z: number;
    w: number;
}): number {
    const sinyCosp = 2 * (rotation.w * rotation.z + rotation.x * rotation.y);
    const cosyCosp =
        1 - 2 * (rotation.y * rotation.y + rotation.z * rotation.z);
    return Math.atan2(sinyCosp, cosyCosp);
}

function amclPoseMovedEnough(transform: Transform): boolean {
    if (!lastAmclPoseSent) {
        return true;
    }
    const dx = transform.translation.x - lastAmclPoseSent.translation.x;
    const dy = transform.translation.y - lastAmclPoseSent.translation.y;
    const dist = Math.hypot(dx, dy);
    let dyaw = Math.abs(
        yawFromQuaternion(transform.rotation) -
            yawFromQuaternion(lastAmclPoseSent.rotation),
    );
    if (dyaw > Math.PI) {
        dyaw = 2 * Math.PI - dyaw;
    }
    return (
        dist >= AMCL_POSE_MIN_TRANSLATION_M || dyaw >= AMCL_POSE_MIN_YAW_RAD
    );
}

function forwardAMCLPose(transform: Transform) {
    if (!connection) throw "WebRTC connection undefined";

    const now = Date.now();
    const elapsed = now - lastAmclPoseSentAt;
    if (elapsed < AMCL_POSE_MIN_INTERVAL_MS) {
        return;
    }
    if (
        lastAmclPoseSent &&
        !amclPoseMovedEnough(transform) &&
        elapsed < AMCL_POSE_HEARTBEAT_MS
    ) {
        return;
    }

    lastAmclPoseSentAt = now;
    lastAmclPoseSent = transform;
    connection.sendData({
        type: "amclPose",
        message: transform,
    } as MapPoseMessage);
}

function forwardNavPlan(points: number[]) {
    if (!connection) throw "WebRTC connection undefined";

    connection.sendData({
        type: "navPlan",
        points: points,
    } as NavPlanMessage);
}

function handleMessage(message: WebRTCMessage) {
    if (!("type" in message)) {
        console.error("Malformed message:", message);
        return;
    }

    switch (message.type) {
        case "driveBase":
            robot.executeBaseVelocity(message.modifier);
            break;
        case "setJointVelocity":
            robot.setJointVelocity(message.jointName, message.velocity);
            break;
        case "setTaskSpaceVelocity":
            robot.setTaskSpaceVelocity(message.linear_X, message.linear_Y, message.linear_Z);
            break;
        case "incrementalMove":
            robot.executeIncrementalMove(message.jointName, message.increment);
            break;
        case "stopTrajectory":
            robot.stopTrajectoryClient();
            break;
        case "stopMoveBase":
            robot.stopMoveBaseClient();
            break;
        case "setRobotMode":
            message.modifier == "navigation"
                ? robot.switchToNavigationMode()
                : robot.switchToPositionMode();
            break;
        case "setCameraPerspective":
            if (message.perspective == "left") robot.useLeftCamera();
            else if (message.perspective == "right") robot.useRightCamera();
            else if (message.perspective == "center") robot.useCenterCamera();
            break;
        case "setRobotPose":
            robot.executePoseGoal(message.pose);
            break;
        case "playbackPoses":
            robot.executePoseGoals(message.poses, 0);
            break;
        case "moveBase":
            void robot.executeMoveBaseGoal(message.pose);
            break;
        case "setExpandedGripper":
            robot.setExpandedGripper(message.toggle);
            break;
        case "setRunStop":
            robot.setRunStop(message.toggle);
            break;
        case "setDrinkLock":
            robot.setDrinkLock(message.toggle);
            break;
        case "getOccupancyGrid":
            robot.getOccupancyGrid();
            break;
        case "getStretchTool":
            robot.getStretchTool();
            break;
        case "getMaxEeSpeed":
            robot.getMaxEeSpeed();
            break;
        case "setCollisionAvoidance":
            robot.setCollisionAvoidance(
                (message as SetCollisionAvoidanceCommand).enabled
            );
            break;
        case "getCollisionAvoidance":
            robot.reportCollisionAvoidance();
            break;
        case "getRunStop":
            forwardIsRunStopped(robot.getIsRunStopped());
            break;
        case "getDrinkLock":
            forwardIsDrinkLocked(robot.getIsDrinkLocked());
            break;
        case "homeTheRobot":
            robot.homeTheRobot();
            break;
        case "seedLocalization":
            robot.seedLocalization((response) => {
                forwardActionState(
                    {
                        state: response.message,
                        alert_type: response.success ? "success" : "error",
                    },
                    "seedLocalizationState"
                );
            });
            break;
        case "globalLocalize":
            robot.globalLocalize((response) => {
                forwardActionState(
                    {
                        state: response.message,
                        alert_type: response.success ? "success" : "error",
                    },
                    "globalLocalizationState"
                );
            });
            break;
        case "setInitialPose":
            robot.setInitialPose(message.pose);
            break;
        case "autoDock":
            void robot.executeAutoDock(message.stagingPose);
            break;
        case "stopAutoDock":
            robot.stopDockRobotClient();
            break;
        case "undock":
            void robot.executeUndock();
            break;
        case "stopUndock":
            robot.stopUndockRobotClient();
            break;
        case "getLocalizationCapability":
            forwardLocalizationCapability();
            break;
        // @flag pregrasp
        case "pregrasp":
            void robot.executePregrasp(
                message.camera,
                { u: message.u, v: message.v },
                message.speeds,
                message.confirmed,
            );
            break;
        // @flag pregrasp
        case "getPregraspDepth":
            robot.getPregraspDepth(message.camera, (result) =>
                connection.sendData({
                    type: "pregraspDepth",
                    message: { camera: message.camera, result },
                }),
            );
            break;
        // @flag pregrasp
        case "stopPregrasp":
            robot.stopPregrasp();
            break;
        case "shutdown":
            robot.shutdown((response) => {
                console.log("Shutdown initiated:", response);
            });
            break;
        // @flag voice_control_interface
        case "getVoiceCapability":
            forwardVoiceCapability();
            break;
        // @flag voice_control_interface
        case "requestVoiceToken":
            void forwardVoiceToken();
            break;
    }
}

/**
 * Stops active robot execution and closes the ROS and WebRTC connections.
 */
function disconnectFromRobot(): void {
    robot.stopExecution(true);
    robot.closeROSConnection();
    connection.hangup();
}

window.onbeforeunload = () => {
    robot.stopExecution(true);
    robot.closeROSConnection();
    connection.hangup();
};

// New method of rendering in react 18
const container = document.getElementById("root");
const root = createRoot(container!); // createRoot(container!) if you use TypeScript
root.render(
    <AllVideoStreamComponent
        streams={[navigationStream, gripperStream]}
    />
);
