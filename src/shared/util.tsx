import { Message, Transform } from "shared/geometry";
import { PickDepth } from "./cameraClick";
import { cmd, PregraspCamera } from "./commands";

export type ValidJoints =
    | "gripper_joint"
    | "arm_joint"
    | "wrist_extension"
    | "lift_joint"
    | "wrist_roll_joint"
    | "wrist_pitch_joint"
    | "wrist_yaw_joint"
    | "translate_mobile_base"
    | "rotate_mobile_base"
    | "arm_l0_joint"
    | "arm_l1_joint"
    | "arm_l2_joint"
    | "arm_l3_joint"
    | "arm_l4_joint";



export type RemoteStream = {
    stream: MediaStream;
    track: MediaStreamTrack;
};

export type ValidJointStateDict = { [key in ValidJoints]?: [boolean, boolean] };

export interface ROSJointState extends Message {
    name: [ValidJoints?];
    position: [number];
    effort: [number];
    velocity: [number];
}

export interface DiagnosticArray extends Message {
    status: DiagnosticStatus[];
}

export interface DiagnosticStatus extends Message {
    name: string;
    level: number;
    message: string;
    hardware_id: string;
    values: KeyValue[];
}

export interface KeyValue {
    key: string;
    value: string;
}
export interface ToolMetadata {
    name: string;
    isActuated: boolean;
}

export function parseToolMetadata(toolName: string, isActuated?: boolean): ToolMetadata {
    return {
        name: toolName || "unknown",
        isActuated: isActuated ?? true,
    };
}


export interface BatteryState extends Message {
    percentage: number;
    power_supply_status: number;
}

/**
 * Whether the robot is on a charger.
 */
export function isBatteryCharging(battery: BatteryState): boolean {
    return (
        battery.power_supply_status === 1 || battery.power_supply_status === 3
    );
}



export type WebRTCMessage =
    | ValidJointStateMessage
    | OccupancyGridMessage
    | OccupancyGridUnavailableMessage
    | MapPoseMessage
    | NavPlanMessage
    | StopTrajectoryMessage
    | StopMoveBaseMessage
    | BatteryStateMessage
    | ModeMessage
    | IsHomedMessage
    | IsRunStoppedMessage
    | IsDrinkLockedMessage
    | LeaseStatusMessage
    | StretchToolMessage
    | ActionStateMessage
    | SeedLocalizationStateMessage
    | AutoDockStateMessage
    | UndockStateMessage
    | LocalizationStatusMessage
    | LocalizationCapabilityMessage
    | PregraspStateMessage
    | PregraspDepthMessage
    | VoiceCapabilityMessage
    | VoiceTokenMessage
    | MaxEeSpeedMessage
    | CollisionAvoidanceMessage
    | CollisionMonitorFeedbackMessage
    | HarnessCapabilityMessage
    | HarnessEventMessage
    | RgbdCloudMessage
    | RobotModelMessage
    | cmd;

/**
 * Node name the velocity limiter launches under, as set in web_interface.launch.py. Used to pick
 * its parameters out of /parameter_events.
 */
export const EE_VELOCITY_LIMITER_NODE = "ee_velocity_safety_filter";

/** One entry of rcl_interfaces/msg/ParameterEvent; only the fields this interface reads. */
export interface ParameterEventValue {
    name: string;
    value?: { type?: number; double_value?: number };
}

/** rcl_interfaces/msg/ParameterEvent, as delivered over rosbridge. */
export interface ParameterEvent extends Message {
    node: string;
    new_parameters?: ParameterEventValue[];
    changed_parameters?: ParameterEventValue[];
}

/** Robot -> operator report of the velocity limiter's current max_ee_speed, in m/s. */
export interface MaxEeSpeedMessage {
    type: "maxEeSpeed";
    maxEeSpeed: number;
}

/**
 * Robot -> operator report of Pilot's collision avoidance.
 *
 * enabled: teleop base commands go through the collision monitor.
 * collisionMonitorActive: the collision monitor is running, so turning collision
 *     avoidance off has an effect.
 */
export interface CollisionAvoidanceMessage {
    type: "collisionAvoidance";
    enabled: boolean;
    collisionMonitorActive: boolean;
}

/** What the collision monitor did to the operator's latest base drive command. */
export type CollisionMonitorFeedback = "clear" | "slowed" | "blocked";

/** Robot -> operator report, sent on change, of collision monitor feedback. */
export interface CollisionMonitorFeedbackMessage {
    type: "collisionMonitorFeedback";
    status: CollisionMonitorFeedback;
}

/** geometry_msgs/Twist, as delivered over rosbridge; only the fields this interface reads. */
export interface ROSTwist {
    linear?: { x?: number; y?: number; z?: number };
    angular?: { x?: number; y?: number; z?: number };
}

/**
 * Robot -> operator: one part of a head camera's colored point cloud, in base_footprint.
 * See stretch4_web_teleop_server/rgbd.py.
 */
export interface RgbdCloudMessage {
    type: "rgbdCloud";
    camera: "left" | "right";
    part: number;
    parts: number;
    count: number;
    /** base64 int16 little-endian x, y, z in millimetres. */
    points: string;
    /** base64 uint8 r, g, b. */
    colors: string;
}

export interface RobotModelVisual {
    /** Path of the mesh inside the stretch4_urdf package. */
    mesh: string;
    xyz: number[];
    rpy: number[];
    scale: number[];
    color?: number[];
}

export interface RobotModelJoint {
    name: string;
    type: string;
    parent: string;
    child: string;
    xyz: number[];
    rpy: number[];
    axis: number[];
    mimic?: { joint: string; multiplier: number; offset: number };
}

/** Robot -> operator: this robot's calibrated URDF, reduced to links and joints. */
export interface RobotModelMessage {
    type: "robotModel";
    links?: { name: string; visuals: RobotModelVisual[] }[];
    joints?: RobotModelJoint[];
    error?: string;
}

/** What the robot's stretch4_harness bridge is doing. */
export type HarnessState = "idle" | "starting" | "ready" | "running";

/**
 * Robot -> operator reply to getHarnessCapability, resent when the harness's state
 * changes. The AI view is offered only when `available`.
 */
export interface HarnessCapabilityMessage {
    type: "harnessCapability";
    available: boolean;
    /** Why it is unavailable, or why it last failed. */
    reason: string;
    /** Whether the harness may move the robot; false means look and read only. */
    go: boolean;
    backend: string;
    model: string;
    state: HarnessState;
}

/** Events a harness task reports, see stretch4_web_teleop_server/harness_bridge.py. */
export type HarnessEventName =
    | "ready"
    | "started"
    | "reasoning"
    | "tool_call"
    | "tool_result"
    | "image"
    | "done"
    | "reset"
    | "error";

/** Robot -> operator progress of a harness task. */
export interface HarnessEventMessage {
    type: "harnessEvent";
    event: HarnessEventName;
    /** The task it belongs to: the id the operator sent with harnessRun. */
    id?: string | null;
    turn?: number;
    /** reasoning: the model's words. */
    text?: string;
    /** tool_call / tool_result */
    tool?: string;
    args?: Record<string, unknown>;
    elapsed_s?: number;
    is_error?: boolean;
    /** image: the camera, and a base64 JPEG thumbnail when it fit in a message. */
    camera?: string;
    jpeg?: string;
    /** done */
    ok?: boolean;
    answer?: string;
    error?: string;
    turns?: number;
    tools_used?: string[];
    cost_usd?: number;
    stopped?: boolean;
    /** error */
    message?: string;
}

/** Robot -> operator reply to getVoiceCapability. */
export interface VoiceCapabilityMessage {
    type: "voiceCapability";
    enabled: boolean;
    voiceInputRecording: boolean;
}

/**
 * Robot -> operator reply to requestVoiceToken. `credential` is the raw
 * OpenAI client_secrets response (short-lived); exactly one of
 * `credential` / `error` is set.
 */
export interface VoiceTokenMessage {
    type: "voiceToken";
    credential?: Record<string, unknown>;
    error?: string;
}

interface StopTrajectoryMessage {
    type: "stopTrajectory";
}

interface StopMoveBaseMessage {
    type: "stopMoveBase";
}

export type RobotPose = { [key in ValidJoints]?: number };

export interface ValidJointStateMessage {
    type: "validJointState";
    robotPose: RobotPose;
    jointsInLimits: { [key in ValidJoints]?: [boolean, boolean] };
    jointsInCollision: { [key in ValidJoints]?: [boolean, boolean] };
}

export interface ModeMessage {
    type: "mode";
    value: string;
}

export interface IsHomedMessage {
    type: "isHomed";
    value: boolean;
}

export interface IsRunStoppedMessage {
    type: "isRunStopped";
    enabled: boolean;
}

/** Robot -> operator report of the authoritative DrinkLock state. */
export interface IsDrinkLockedMessage {
    type: "isDrinkLocked";
    enabled: boolean;
}

export interface LeaseStatusMessage {
    type: "leaseStatus";
    holder: string;
    isDriverHolding: boolean;
}

export interface StretchToolMessage {
    type: "stretchTool";
    value: string;
    toolMetadata?: ToolMetadata;
}

export interface ActionState {
    state: string;
    alert_type: string;
    detail?: string;
}

export interface ActionStateMessage {
    type: string;
    message: ActionState;
}

export interface SeedLocalizationStateMessage {
    type: "seedLocalizationState";
    message: ActionState;
}

export interface AutoDockStateMessage {
    type: "autoDockState";
    message: ActionState;
}

export interface UndockStateMessage {
    type: "undockState";
    message: ActionState;
}

export interface LocalizationStatus {
    /** good: confident match; unsure: borderline; bad: scan doesn't fit; unknown: not scored. */
    verdict: "good" | "unsure" | "bad" | "unknown";
    /** What ran the check: initialpose or service. */
    trigger: string;
}

export interface LocalizationStatusMessage {
    type: "localizationStatus";
    message: LocalizationStatus;
}

export interface LocalizationCapabilityMessage {
    type: "localizationCapability";
    /** ArUco tag localization is set up on this robot (aruco_localization feature flag). */
    aruco: boolean;
}

export interface PregraspStateMessage {
    type: "pregraspState";
    message: ActionState;
}

/** Robot -> operator: the depth of a camera stream, or why there is none. */
export interface PregraspDepthMessage {
    type: "pregraspDepth";
    message: { camera: PregraspCamera; result: PickDepth | string };
}

export interface ActionStatusList {
    status_list: { status: number }[];
}

export interface OccupancyGridMessage {
    type: "occupancyGrid";
    message: ROSOccupancyGrid;
}

/** Robot -> operator: /map_server/map is missing or returned an empty grid. */
export interface OccupancyGridUnavailableMessage {
    type: "occupancyGridUnavailable";
}

export interface MapPoseMessage {
    type: "amclPose";
    message: Transform;
}

/**
 * Robot -> operator: the Nav2 path being followed, as flat map-frame
 * [x0, y0, x1, y1, ...] in meters. Empty when no path is being followed.
 */
export interface NavPlanMessage {
    type: "navPlan";
    points: number[];
}

export interface BatteryStateMessage {
    type: "batteryState";
    percentage: number;
    isCharging: boolean;
}

export interface OdomMessage {
    type: "odom";
    message: ROSOdometry;
}

export interface ROSPoint extends Message {
    x: number;
    y: number;
    z: number;
}

export interface ROSQuaternion extends Message {
    x: number;
    y: number;
    z: number;
    w: number;
}

export interface ROSPose extends Message {
    position: ROSPoint;
    orientation: ROSQuaternion;
}

/** nav_msgs/msg/Path; only the fields this interface reads. */
export interface ROSPath extends Message {
    poses: { pose: ROSPose }[];
}

export interface ROSMapMetaData extends Message {
    map_load_time: number;
    resolution: number;
    width: number;
    height: number;
    origin: ROSPose;
}

export interface ROSOccupancyGrid {
    header: string;
    info: ROSMapMetaData;
    data: number[];
}

export interface ROSOdometry extends Message {
    header: string;
    child_frame_id: string;
    pose: {
        pose: ROSPose;
        covariance: number[];
    };
    twist: {
        twist: {
            linear: { x: number; y: number; z: number };
            angular: { x: number; y: number; z: number };
        };
        covariance: number[];
    };
}


/** Speed setting, matching the driver's slow / default / fast motion profiles. */
export type SpeedProfile = "slow" | "medium" | "fast";

/**
 * Web teleop speed multipliers, applied to both DEFAULT_JOINT_VELOCITIES and JOINT_INCREMENTS so
 * a speed profile changes held and step actions by the same proportion.
 */
export const PROFILE_SCALES: Record<SpeedProfile, number> = {
    slow: 0.75,
    medium: 1.0,
    fast: 2.0,
};

/**
 * Fallback end-effector speed ceiling, in m/s, matching the max_ee_speed launch argument's own
 * default. Used until the robot reports the limiter's actual value, and whenever the limiter is
 * not running at all, so the table is never derived from nothing.
 */
const DEFAULT_MAX_EE_SPEED = 0.15;

/**
 * Ceiling currently in force, in m/s. Seeded with the launch default and replaced by the robot's
 * live value once it arrives; the limiter re-reads its own parameter on every command, so an
 * operator editing it at runtime takes effect immediately on the robot and this has to follow.
 */
let maxEeSpeed = DEFAULT_MAX_EE_SPEED;

/**
 * Tool-frame linear speed each joint produces per unit of its own velocity. Measured against the
 * limiter's own kinematics, forward_velocity() to tool_attachment_site_link.
 *
 * The lift, arm and base translation move the tool one-for-one in every pose. Wrist pitch is
 * likewise fixed, and wrist yaw's figure is the largest it reaches over the wrist's travel, so
 * those stay within the ceiling wherever the arm happens to be.
 *
 * Base rotation is the exception: its moment arm grows with arm extension, reaching 0.78 with the
 * arm half a metre out, and the figure here is the stowed one. Sizing it for the extended case
 * would leave the base crawling in the pose it spends most of its time in, so the faster profiles
 * are instead allowed to clip once the arm is extended, which is the limiter doing its job.
 *
 * Joints absent here move the tool only in ways this ceiling cannot measure, so the limiter never
 * scales them: the head is off the tool chain entirely, the gripper is not part of the limiter's
 * joint vector, and wrist roll turns the tool about its own axis, giving the attachment site
 * exactly zero linear velocity. The head and gripper take their velocities from
 * UNLIMITED_JOINT_VELOCITIES; roll follows the rest of the wrist, see WRIST_VELOCITY.
 */
const TOOL_SPEED_PER_UNIT: { [key in ValidJoints]?: number } = {
    lift_joint: 1.0,
    arm_joint: 1.0,
    translate_mobile_base: 1.0,
    rotate_mobile_base: 0.2862,
    wrist_yaw_joint: 0.1065,
    wrist_pitch_joint: 0.0608,
};

/**
 * Medium-profile velocity for the gripper, in URDF units/s. The limiter cannot see it, so nothing
 * downstream bounds it and this is the only thing deciding how fast the gripper moves.
 *
 * The gripper's URDF units depend on the attached tool, so its entry is only nominal; its jog
 * increment is normalized to the tool's travel in updateJointIncrements().
 */
const UNLIMITED_JOINT_VELOCITIES: { [key in ValidJoints]?: number } = {
    gripper_joint: 0.075,
};

/**
 * Joint velocities at the medium speed setting, in URDF units/s; PROFILE_SCALES derives the slow
 * and fast settings from these. The driver's own joint_velocity.* params are its default motion
 * profile, which is far faster than the end-effector limiter allows, so these come from here
 * rather than from it.
 *
 * Every joint the limiter constrains is derived from MAX_EE_SPEED rather than written down, which
 * puts the fast profile exactly on the ceiling and makes it impossible to set a velocity the
 * limiter would clip. That matters because a clipped axis does not merely run slower: the limiter
 * scales a command by a single gain until the tool reaches MAX_EE_SPEED, so an axis over the
 * ceiling at every profile produces the same speed for all three, and the speed setting silently
 * stops working on it.
 */
export const DEFAULT_JOINT_VELOCITIES: { [key in ValidJoints]?: number } = {};

/**
 * Rebuild DEFAULT_JOINT_VELOCITIES for the ceiling now in force.
 *
 * The object is rewritten in place rather than replaced, so the function providers and anything
 * else holding a reference see the new values without being told.
 *
 * The wrist turns at one speed across roll, pitch and yaw, taken from whichever of them the
 * limiter holds slowest. Yaw sweeps the tool through the widest arc, so it sets the pace.
 * Matching the other two to it keeps the wrist predictable to drive, and it is the only thing
 * bounding roll at all: rolling turns the tool about its own axis, which moves the attachment
 * site nowhere, so the limiter computes no gain for it and would otherwise let it spin as fast
 * as this table asked.
 */
function rebuildJointVelocities(): void {
    const limited = Object.fromEntries(
        Object.entries(TOOL_SPEED_PER_UNIT).map(([joint, toolSpeedPerUnit]) => [
            joint,
            maxEeSpeed / (PROFILE_SCALES.fast * toolSpeedPerUnit!),
        ]),
    ) as { [key in ValidJoints]?: number };

    const wrist = Math.min(limited.wrist_pitch_joint!, limited.wrist_yaw_joint!);

    Object.assign(DEFAULT_JOINT_VELOCITIES, UNLIMITED_JOINT_VELOCITIES, limited, {
        wrist_roll_joint: wrist,
        wrist_pitch_joint: wrist,
        wrist_yaw_joint: wrist,
    });
}

rebuildJointVelocities();

/**
 * Adopt the limiter's end-effector speed ceiling and rescale every joint derived from it.
 *
 * Args:
 *     speed: Ceiling in m/s, as reported by the limiter's max_ee_speed parameter. Values that
 *         are not finite and positive are ignored, since a zero or missing parameter would
 *         otherwise pin every derived joint at a standstill.
 *
 * Returns:
 *     True if the ceiling changed and the table was rebuilt.
 */
export function setMaxEeSpeed(speed: number): boolean {
    if (!Number.isFinite(speed) || speed <= 0 || speed === maxEeSpeed) return false;
    maxEeSpeed = speed;
    rebuildJointVelocities();
    return true;
}

/** Ceiling the joint velocity table is currently derived from, in m/s. */
export function getMaxEeSpeed(): number {
    return maxEeSpeed;
}

/** Tool-frame linear speed for flying gripper (m/s), scaled by velocityScale. */
export const TASK_SPACE_LINEAR_VEL = 0.04;

/**
 * Default fallback jog increments. The gripper's is refreshed at runtime from the driver's
 * tool_info.urdf_range, since the right step depends on which tool is attached.
 */
export const JOINT_INCREMENTS: { [key in ValidJoints]?: number } = {
    gripper_joint: 0.1,
    arm_joint: 0.1,
    lift_joint: 0.1,
    wrist_roll_joint: 0.1,
    wrist_pitch_joint: 0.1,
    wrist_yaw_joint: 0.1,
    translate_mobile_base: 0.2,
    rotate_mobile_base: 0.5,
};

export function updateJointIncrements(newIncrements: Record<string, number>) {
    for (const [key, val] of Object.entries(newIncrements)) {
        if (typeof val === "number" && val > 0) {
            (JOINT_INCREMENTS as Record<string, number>)[key] = val;
        }
    }
}

/**
 * Republish period for continuous joint velocity commands, in ms. The JointJog `duration` must
 * match it: the driver multiplies rate by duration to get each command's displacement, so a
 * mismatch scales the realised joint speed by the ratio between them.
 */
export const JOINT_VELOCITY_HEARTBEAT_MS = 50;

/** Fraction of a tool's full travel that one jog click should cover. */
export const GRIPPER_INCREMENT_RANGE_FRACTION = 0.1;

const MOVE_TO_POSE_PLAYBACK_GAIN = 1.25;  // Gain factor for move-to-pose playback

/**
 * Returns the target velocity limit for a joint during pose playback.
 *
 * Resolves joint name aliases (such as tool-specific gripper and telescoping arm links)
 * to ensure correct velocity limits are applied.
 *
 * @param jointName The joint identifier to look up.
 * @returns The playback joint velocity limit in m/s or rad/s.
 */
export function getPlaybackJointVelocity(jointName: ValidJoints): number {
    let resolvedJoint: ValidJoints = jointName;
    if ((jointName as string) === "stretch_gripper_joint" || (jointName as string) === "gripper_aperture") {
        resolvedJoint = "gripper_joint";
    } else if (
        jointName === "wrist_extension" ||
        jointName === "arm_l0_joint" ||
        jointName === "arm_l1_joint" ||
        jointName === "arm_l2_joint" ||
        jointName === "arm_l3_joint" ||
        jointName === "arm_l4_joint"
    ) {
        resolvedJoint = "arm_joint";
    }

    const velocity =
        DEFAULT_JOINT_VELOCITIES[resolvedJoint] ?? DEFAULT_JOINT_VELOCITIES[jointName];
    return (velocity || 0.1) * MOVE_TO_POSE_PLAYBACK_GAIN;
}

/**
 * Maps a list of joint names to their corresponding playback velocities.
 *
 * @param jointNames Array of joint names.
 * @returns Array of playback velocities in the same order as jointNames.
 */
export function getPlaybackJointVelocities(jointNames: ValidJoints[]): number[] {
    return jointNames.map((name) => getPlaybackJointVelocity(name));
}

export function rosJointStatetoRobotPose(jointState: ROSJointState): RobotPose {
    let robotPose: RobotPose = {};
    const names = jointState.name;
    const positions = jointState.position;
    names.map((name, index) => {
        if (name) {
            robotPose[name] = positions[index];
        }
    });
    return robotPose;
}
////////////////////////////////////////////////////////////
// safelyParseJSON code copied from
// https://stackoverflow.com/questions/29797946/handling-bad-json-parse-in-node-safely
// on August 18, 2017
export function safelyParseJSON<T = any>(json: string): T {
    // This function cannot be optimized, it's best to
    // keep it small!
    let parsed;

    try {
        parsed = JSON.parse(json);
    } catch (e) {
        console.warn(e);
    }

    return parsed; // Could be undefined!
}

export type uuid = string;
// From: https://stackoverflow.com/a/2117523/6454085
export function generateUUID(): uuid {
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(
        /[xy]/g,
        function (c) {
            var r = (Math.random() * 16) | 0,
                v = c == "x" ? r : (r & 0x3) | 0x8;
            return v.toString(16);
        }
    );
}

export async function waitUntil(
    condition,
    timeout = 5000,
    checkInterval = 100
) {
    let interval;
    let waitPromise = new Promise((resolve) => {
        interval = setInterval(() => {
            if (!condition()) {
                return;
            }
            clearInterval(interval);
            resolve(true);
        }, checkInterval);
    });
    let timeoutPromise = new Promise((resolve) =>
        setTimeout(() => {
            clearInterval(interval);
            resolve(false);
        }, timeout)
    );
    return await Promise.any([waitPromise, timeoutPromise]);
}

export async function waitUntilAsync(
    condition,
    timeout = 5000,
    checkInterval = 100
) {
    let interval;
    let waitPromise = new Promise((resolve) => {
        interval = setInterval(async () => {
            let value = await condition();
            if (!value) {
                return;
            }
            clearInterval(interval);
            resolve(true);
        }, checkInterval);
    });
    let timeoutPromise = new Promise((resolve) =>
        setTimeout(() => {
            clearInterval(interval);
            resolve(false);
        }, timeout)
    );
    return await Promise.any([waitPromise, timeoutPromise]);
}

export const delay = (ms: number) => new Promise((res) => setTimeout(res, ms));

/**
 * Creates a class name string based on a base class name and additional flags
 * to include.
 *
 * @param baseName base name of the class
 * @param flags additional flags to append to the class name
 * @returns returns a string for the class name
 *
 * @example ```js
 * className("foreground-button", {"active": false, "customizing": true})
 * // returns "foreground-button customizing"
 * ```
 */
export function className(baseName: string, flags: {}): string {
    let className = baseName;
    for (const [k, b] of Object.entries(flags)) {
        if (b) {
            className += " " + k;
        }
    }
    return className;
}
