
import { ROSPose, RobotPose } from "./util";
import { ValidJoints } from "./util";

export type cmd =
    | DriveCommand
    | SetJointVelocityCommand
    | SetTaskSpaceVelocityCommand
    | IncrementalMove
    | setRobotModeCommand
    | CameraPerspectiveCommand
    | RobotPoseCommand
    | ToggleCommand
    | GetRunStopCommand
    | SetDrinkLockCommand
    | GetDrinkLockCommand
    | GetOccupancyGrid
    | MoveBaseCommand
    | StopTrajectoryCommand
    | StopMoveBaseCommand
    | PlaybackPosesCommand
    | GetBatteryStateCommand
    | GetStretchTool
    | GetMaxEeSpeed
    | SetCollisionAvoidanceCommand
    | GetCollisionAvoidanceCommand
    | HomeTheRobotCommand
    | SeedLocalizationCommand
    | SetInitialPoseCommand
    | AutoDockCommand
    | StopAutoDockCommand
    | UndockCommand
    | StopUndockCommand
    | GlobalLocalizeCommand
    | GetLocalizationCapabilityCommand
    | PregraspCommand
    | StopPregraspCommand
    | GetPregraspDepthCommand
    | ShutdownCommand
    | GetVoiceCapabilityCommand
    | RequestVoiceTokenCommand
    | GetHarnessCapabilityCommand
    | HarnessRunCommand
    | HarnessStopCommand
    | HarnessResetCommand
    | SetRgbdStreamCommand
    | GetRobotModelCommand
    | SetVideoPausedCommand;

/** Stop or resume a camera's video while no view shows it. */
export interface SetVideoPausedCommand {
    type: "setVideoPaused";
    stream: "overhead" | "gripper";
    paused: boolean;
}

/** Stream the head cameras' point clouds while a 3D view is open. */
export interface SetRgbdStreamCommand {
    type: "setRgbdStream";
    enabled: boolean;
}

/** Ask for this robot's model; answered with a RobotModelMessage. */
export interface GetRobotModelCommand {
    type: "getRobotModel";
}

/** Ask whether the robot has stretch4_harness; answered with a HarnessCapabilityMessage. */
export interface GetHarnessCapabilityCommand {
    type: "getHarnessCapability";
}

/** Give the harness's cloud model a task in plain words. */
export interface HarnessRunCommand {
    type: "harnessRun";
    /** Chosen by the operator; every HarnessEventMessage of this task carries it. */
    id: string;
    text: string;
}

/** Stop the harness task: its model's turn ends and the robot halts. */
export interface HarnessStopCommand {
    type: "harnessStop";
}

/** Forget the harness conversation, so the next task starts fresh. */
export interface HarnessResetCommand {
    type: "harnessReset";
}

export interface AutoDockCommand {
    type: "autoDock";
    /**
     * Where to drive before docking: the saved "Dock" location, in map
     * coordinates. Without it the robot stays put and only docks if it can
     * already see the dock.
     */
    stagingPose?: ROSPose;
}

export interface UndockCommand {
    type: "undock";
}

export interface StopUndockCommand {
    type: "stopUndock";
}

/** Camera streams an object can be picked in. */
export type PregraspCamera = "overhead" | "gripper";

/** Move the gripper in front of the object at a point of a camera stream. */
export interface PregraspCommand {
    type: "pregrasp";
    camera: PregraspCamera;
    /** Fractions (0 to 1) of the stream's width and height. */
    u: number;
    v: number;
    speeds: PregraspSpeeds;
    /** Go even if the point is less accurate than MAX_PICK_ERROR. */
    confirmed: boolean;
}

/** Speed limits for moving to an object. 0 leaves one to the robot. */
export interface PregraspSpeeds {
    /** The base, lift and arm, in m/s. */
    linear: number;
    /** The base, in rad/s. */
    turn: number;
    /** In rad/s. */
    wrist: number;
}

/** Ask for the depth of a camera stream. The robot answers with a PregraspDepthMessage. */
export interface GetPregraspDepthCommand {
    type: "getPregraspDepth";
    camera: PregraspCamera;
}

export interface StopPregraspCommand {
    type: "stopPregrasp";
}

export interface StopAutoDockCommand {
    type: "stopAutoDock";
}

export interface ShutdownCommand {
    type: "shutdown";
}

export interface SeedLocalizationCommand {
    type: "seedLocalization";
}

/** Ask the robot to find itself on the map from its current scan. */
export interface GlobalLocalizeCommand {
    type: "globalLocalize";
}

/** Ask the robot which localization methods are set up (e.g. ArUco). */
export interface GetLocalizationCapabilityCommand {
    type: "getLocalizationCapability";
}

/** Seed localization with an operator-chosen map-frame pose. */
export interface SetInitialPoseCommand {
    type: "setInitialPose";
    pose: ROSPose;
}

/** Ask the robot whether its server can mint OpenAI Realtime credentials. */
export interface GetVoiceCapabilityCommand {
    type: "getVoiceCapability";
}

/**
 * Ask the robot to mint an OpenAI Realtime ephemeral credential and relay it
 * back over the data channel (used when the operator page cannot reach the
 * robot's local server, e.g. Firebase Hosting).
 */
export interface RequestVoiceTokenCommand {
    type: "requestVoiceToken";
}

export interface VelocityCommand {
    stop: () => void;
    affirm?: () => void;
}

export interface DriveCommand {
    type: "driveBase";
    modifier: {
        linVelX: number;
        linVelY: number;
        angVel: number;
    };
}

export interface SetJointVelocityCommand {
    type: "setJointVelocity";
    jointName: ValidJoints;
    velocity: number;
}

/** Tool-frame linear twist for stretch_kinematics task_space_controller (/ee_cmd_vel). */
export interface SetTaskSpaceVelocityCommand {
    type: "setTaskSpaceVelocity";
    linear_X: number;
    linear_Y: number;
    linear_Z: number;
}

export interface IncrementalMove {
    type: "incrementalMove";
    jointName: ValidJoints;
    increment: number;
}

export interface RobotPoseCommand {
    type: "setRobotPose";
    pose: RobotPose;
}

export interface PlaybackPosesCommand {
    type: "playbackPoses";
    poses: RobotPose[];
}

export interface setRobotModeCommand {
    type: "setRobotMode";
    modifier: "position" | "navigation";
}

export interface CameraPerspectiveCommand {
    type: "setCameraPerspective";
    perspective: "left" | "center" | "right";
}

export interface ToggleCommand {
    type: "setRunStop";
    toggle: boolean;
}

export interface GetRunStopCommand {
    type: "getRunStop";
}

/** Toggle DrinkLock on the robot browser (hard failsafe for wrist + gripper). */
export interface SetDrinkLockCommand {
    type: "setDrinkLock";
    toggle: boolean;
}

/** Query the robot browser's authoritative DrinkLock state. */
export interface GetDrinkLockCommand {
    type: "getDrinkLock";
}

export interface GetOccupancyGrid {
    type: "getOccupancyGrid";
}

export interface GetStretchTool {
    type: "getStretchTool";
}

export interface SetCollisionAvoidanceCommand {
    type: "setCollisionAvoidance";
    enabled: boolean;
}

export interface GetCollisionAvoidanceCommand {
    type: "getCollisionAvoidance";
}

export interface GetMaxEeSpeed {
    type: "getMaxEeSpeed";
}

export interface MoveBaseCommand {
    type: "moveBase";
    pose: ROSPose;
}

export interface StopTrajectoryCommand {
    type: "stopTrajectory";
}

export interface StopMoveBaseCommand {
    type: "stopMoveBase";
}

export interface GetBatteryStateCommand {
    type: "getBatteryState";
}

export interface HomeTheRobotCommand {
    type: "homeTheRobot";
}
