import React from "react";
import {
    Action,
    Goal,
    Message,
    Param,
    Ros,
    ROS2TFClient,
    Service,
    Topic,
    Transform,
} from "roslib";
import {
    describeError,
    describeEstimate,
    ImagePoint,
    MAX_PICK_ERROR,
    overheadPointToCamera,
    OverheadView,
    PickDepth,
} from "shared/cameraClick";
import { PregraspCamera, PregraspSpeeds } from "shared/commands";
import {
    FEATURE_EE_VELOCITY_LIMITER,
    FEATURE_PREGRASP,
} from "shared/featureFlags";
import {
    DRINK_LOCK_STOP_JOINTS,
    filterPoseForDrinkLock,
    filterPosesForDrinkLock,
    isDrinkLockBlockedJoint,
} from "shared/drinkLock";
import {
    ActionState,
    ActionStatusList,
    BatteryState,
    CollisionMonitorFeedback,
    DiagnosticArray,
    EE_VELOCITY_LIMITER_NODE,
    getMaxEeSpeed,
    isBatteryCharging,
    getPlaybackJointVelocities,
    getPlaybackJointVelocity,
    GRIPPER_INCREMENT_RANGE_FRACTION,
    JOINT_VELOCITY_HEARTBEAT_MS,
    LocalizationStatus,
    ParameterEvent,
    ROSCompressedImage,
    ROSJointState,
    ROSOccupancyGrid,
    ROSOdometry,
    ROSPath,
    ROSPose,
    ROSTwist,
    setMaxEeSpeed,
    updateJointIncrements,
    ValidJoints,
    VideoProps,
} from "shared/util";
import {
    RobotPose,
    rosJointStatetoRobotPose,
    ValidJointStateDict
} from "../../../shared/util";
const { createRosReconnectGuard } = require("./rosReconnectGuard");

/** Ask /map_server/map once, then retry a miss up to this many times. */
const OCCUPANCY_GRID_MAX_RETRIES = 10;
const OCCUPANCY_GRID_RETRY_MS = 2000;

// rcl_interfaces/msg/ParameterType
const PARAMETER_BOOL = 1;
const PARAMETER_STRING = 4;

export var robotMode: "navigation" | "position" | "velocity" | "unknown" = "position";
export var rosConnected = false;

// Constants for movement states
export enum MovementState {
    Executing = "movement executing!",
    Success = "movement successful!",
    Cancel = "movement canceled!",
    Fail = "movement failed!",
}

// Enum for movement states
export const movementStatesTerminal: MovementState[] = [
    MovementState.Success,
    MovementState.Cancel,
    MovementState.Fail,
];
export const movementStatesTransitory: MovementState[] = [MovementState.Executing];

export const movementStatesAll = Object.values(MovementState);

// ROS 2 action_msgs/msg/GoalStatus values.
// Reference: https://github.com/ros2/rcl_interfaces/blob/humble/action_msgs/msg/GoalStatus.msg
export enum GoalStatus {
    STATUS_UNKNOWN = 0,
    STATUS_ACCEPTED = 1,
    STATUS_EXECUTING = 2,
    STATUS_CANCELING = 3,
    STATUS_SUCCEEDED = 4,
    STATUS_CANCELED = 5,
    STATUS_ABORTED = 6,
}

// Names of ROS actions
const moveBaseActionName = "/navigate_to_pose";
const followJointTrajectoryActionName = "/follow_joint_trajectory";
const dockRobotActionName = "/dock_robot";
const undockRobotActionName = "/undock_robot";
// Served by the stretch_grasp package.
const pregraspActionName = "/stretch_grasp/move_to_pregrasp";
const pixelToPointServiceName = "/rgbd_lookup/pixel_to_point";
const depthMapServiceName = "/rgbd_lookup/depth_map";
/** Size of the depth maps sent to the operator, in the camera's own orientation. */
const DEPTH_MAP_COLUMNS = 96;
const DEPTH_MAP_ROWS = 60;
/** Give up on a depth map after this long, in ms, and ask again. */
const DEPTH_MAP_TIMEOUT_MS = 10000;

// What to tell the operator for each nav2_msgs/action/DockRobot feedback state.
// State 0 covers stowing the arm before the robot moves.
const DOCK_PROGRESS_TEXT: Record<number, string> = {
    0: "getting ready",
    1: "navigating to the dock", // NAV_TO_STAGING_POSE
    2: "navigating to the dock", // INITIAL_PERCEPTION: still driving, now looking
    3: "docking", // CONTROLLING
    4: "docking", // WAIT_FOR_CHARGE
    5: "lost the dock, navigating back", // RETRY
};
// nav2_msgs/action/DockRobot result code FAILED_TO_DETECT_DOCK.
const DOCK_NOT_DETECTED_ERROR = /"error_code":\s*904\b/;
// How long AutoDock waits for earlier navigation to cancel before starting.
const NAV_CANCEL_TIMEOUT_MS = 2000;
// How long AutoDock waits to hear whether Nav2 is up before assuming it isn't.
const NAV_STATE_TIMEOUT_MS = 2000;
// How far (m) an undock must move the robot to count as having left the dock.
const UNDOCK_MIN_TRAVEL_M = 0.2;
// How long the robot has to stop charging after undocking.
const CHARGING_STOP_TIMEOUT_MS = 3000;
// Seconds the robot has to drive to a saved dock location before docking fails.
const DOCK_STAGING_TIMEOUT_S = 230.0;
// Path Nav2's FollowPath is given (no smoother in the BT)
const navPlanTopicName = "/plan";
/** Minimum spacing (m) between forwarded path points. */
const NAV_PLAN_MIN_SPACING_M = 0.05;
/** Maximum number of forwarded path points; longer paths are evenly thinned. */
const NAV_PLAN_MAX_POINTS = 400;

/**
 * Reduce a nav_msgs/Path to flat [x0, y0, x1, y1, ...] (cm precision), dropping
 * points closer than NAV_PLAN_MIN_SPACING_M and capping at NAV_PLAN_MAX_POINTS.
 * The last pose is always kept so the line reaches the goal.
 */
function thinNavPlan(path: ROSPath): number[] {
    const poses = path.poses ?? [];
    const kept: { x: number; y: number }[] = [];
    poses.forEach((stamped, i) => {
        const p = stamped.pose.position;
        const last = kept[kept.length - 1];
        const isLast = i === poses.length - 1;
        if (
            !last ||
            isLast ||
            Math.hypot(p.x - last.x, p.y - last.y) >= NAV_PLAN_MIN_SPACING_M
        ) {
            kept.push({ x: p.x, y: p.y });
        }
    });
    const stride = Math.ceil(kept.length / NAV_PLAN_MAX_POINTS) || 1;
    const points: number[] = [];
    kept.forEach((p, i) => {
        if (i % stride === 0 || i === kept.length - 1) {
            points.push(Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100);
        }
    });
    return points;
}

export class Robot extends React.Component {
    private ros: Ros;
    private readonly rosURL = "wss://localhost:9090";
    private rosReconnectTimerID?: ReturnType<typeof setTimeout>;
    private rosReconnectGuard = createRosReconnectGuard();
    private onRosConnectCallback?: () => Promise<void>;
    /**
     * Simulation only [lower, upper] position bounds per joint
     * Only the simulated (mujoco) driver publishes to the /joint_limits topic.
     */
    private jointLimits: { [key in ValidJoints]?: [number, number] } = {};
    /**
     * [withinLowerLimit, withinUpperLimit] per joint, from the real driver's
     * /joint_states_diagnostics topic (the "at_limit" status). This is the
     * authoritative source for at-limit state on real hardware.
     */
    private diagnosticJointLimits: { [key in ValidJoints]?: [boolean, boolean] } = {};
    /**
     * [inCollisionNeg, inCollisionPos] per joint, from the real driver's
     * /joint_states_diagnostics topic (the "in_collision" status).
     */
    private diagnosticInCollision: { [key in ValidJoints]?: [boolean, boolean] } = {};
    private jointState?: ROSJointState;
    private poseGoal?: Goal;
    private poseGoalID?: string;
    private poseGoalWatchdogTimerID?: ReturnType<typeof setTimeout>;
    private trajectoryStopSeq = 0;
    private isRunStopped?: boolean;
    /** Authoritative DrinkLock state (opt-in; boots unlocked). */
    private isDrinkLocked = false;
    private moveBaseGoal?: Goal;
    private moveBaseGoalID?: string;
    /**
     * Nav2 keeps SUCCEEDED entries in /_action/status forever. We only treat a
     * terminal status as "our" result after we've seen an in-progress status
     * (or feedback) for the current sendGoal session.
     */
    private moveBaseStatusWatching = false;
    private moveBaseStatusSeenActive = false;
    private moveBaseStatusLastEmitted?: number;
    /** Count of terminal statuses when this goal session began (stale SUCCEEDED pile). */
    private moveBaseTerminalBaseline?: number;
    private trajectoryClient?: Action;
    private moveBaseClient?: Action;
    private dockRobotClient?: Action;
    private dockRobotGoalID?: string;
    private dockRobotStatusWatching = false;
    private dockRobotStatusSeenActive = false;
    private dockRobotStatusLastEmitted?: number;
    private dockRobotTerminalBaseline?: number;
    private dockRobotSessionEpoch = 0;
    private dockRobotProgress?: string;
    private undockRobotClient?: Action;
    private undockRobotGoalID?: string;
    /** Goes up on every navigation stop, so an undock it interrupted gives up. */
    private navStopSeq = 0;
    private isUndockingForNav = false;
    private isCharging = false;
    /** Latest wheel odometry position, in meters. */
    private odomPosition?: { x: number; y: number };
    private pregraspClient?: Action;
    private pregraspGoalID?: string;
    /** Set while a pre-grasp is under way; a stop or a newer one replaces it. */
    private pregraspSession?: symbol;
    private pixelToPointService?: Service;
    private depthMapService?: Service;
    /** When each depth map that is still to come was asked for. */
    private depthMapRequests = new Map<PregraspCamera, number>();
    /** Which camera the overhead stream shows, and how it is cropped and rotated. */
    private overheadView?: OverheadView;
    /** Drive with obstacle stopping: collision_monitor forwards this to /cmd_vel. */
    private cmdVelNavTopic?: Topic;
    /** Drive straight to the driver (or to /teleop/cmd_vel when velocity limiter is active). */
    private cmdVelDirectTopic?: Topic;
    private collisionMonitorStateService?: Service;
    private collisionMonitorActive = false;
    private collisionMonitorPollTimerID?: ReturnType<typeof setInterval>;
    /** Pilot's collision avoidance. False: teleop base commands skip the collision monitor. */
    private collisionAvoidanceEnabled = true;
    /** velocity_limiter's SetParameters service; undefined when the limiter is off. */
    private limiterSetParametersService?: Service;
    private collisionMonitorGetParametersService?: Service;
    /** The collision monitor's output (cmd_vel_out_topic); subscribed while it is active. */
    private collisionMonitorOutputTopic?: Topic;
    private collisionAvoidanceCallback: (
        enabled: boolean,
        collisionMonitorActive: boolean
    ) => void;
    /** The operator's current non-zero base drive command, and when it started. */
    private pilotDrive?: {
        key: string;
        startedAt: number;
        /** Base drive expects cmd_vel. Task-space motion only counts when the monitor acts. */
        source: "base" | "task";
    };
    /** nav2_msgs/CollisionMonitorState action_type; 0 (DO_NOTHING) when not acting. */
    private collisionMonitorAction = 0;
    private collisionMonitorFeedback: CollisionMonitorFeedback = "clear";
    private collisionMonitorFeedbackCallback: (
        status: CollisionMonitorFeedback
    ) => void;
    private occupancyGridPollTimerID?: ReturnType<typeof setTimeout>;
    /** Ignores a /map_server/map reply after a newer getOccupancyGrid call. */
    private occupancyGridRequestId = 0;
    /** Retries already scheduled for the current getOccupancyGrid call. */
    private occupancyGridRetries = 0;
    private jointVelTopic?: Topic;
    private eeCmdVelTopic?: Topic;
    private useCenterCameraService?: Service;
    private useLeftCameraService?: Service;
    private useRightCameraService?: Service;
    private setExpandedGripperService?: Service;
    private setRunStopService?: Service;
    private toggleBaseOnlyCollisionService?: Service;
    private robotFrameTfClient?: ROS2TFClient;
    private mapFrameTfClient?: ROS2TFClient;
    private linkGripperFingerLeftTF?: Transform;
    private linkWristYawTF?: Transform;
    private jointStateCallback: (
        robotPose: RobotPose,
        jointValues: ValidJointStateDict,
        effortValues: ValidJointStateDict
    ) => void;
    private batteryStateCallback: (batteryState: BatteryState) => void;
    private occupancyGridCallback: (occupancyGrid: ROSOccupancyGrid) => void;
    private occupancyGridUnavailableCallback: () => void;
    private odomCallback: (odom: ROSOdometry) => void;
    private moveBaseResultCallback: (goalState: ActionState) => void;
    private autoDockResultCallback?: (goalState: ActionState) => void;
    private undockResultCallback?: (goalState: ActionState) => void;
    private pregraspResultCallback?: (goalState: ActionState) => void;
    private playbackPosesResultCallback: (goalState: ActionState) => void;
    private amclPoseCallback: (pose: Transform) => void;
    private localizationStatusCallback: (status: LocalizationStatus) => void;
    private navPlanCallback: (points: number[]) => void;
    // True while a move-base goal is executing; /plan is only forwarded then
    private navPlanActive = false;
    private modeCallback: (mode: string) => void;
    private isHomedCallback: (isHomed: boolean) => void;
    private isRunStoppedCallback: (isRunStopped: boolean) => void;
    private isDrinkLockedCallback: (isDrinkLocked: boolean) => void;
    private stretchToolCallback: (value: string) => void;
    private leaseStatusCallback: (holder: string, isDriverHolding: boolean) => void;
    private maxEeSpeedCallback: (maxEeSpeed: number) => void;
    private subscriptions: Topic[] = [];
    private stretchToolParam?: Param;
    private toolIsActuatedParam?: Param;
    private modeParam: Param;
    private homeTheRobotService?: Service;
    private seedLocalizationService?: Service;
    private globalLocalizationService?: Service;
    private initialPoseTopic?: Topic;
    private shutdownService?: Service;
    private stretchToolName: string = "unknown";
    private toolIsActuated: boolean = true;
    private stretchParamsReady: Promise<void> = Promise.resolve();

    constructor(props: {
        jointStateCallback: (
            robotPose: RobotPose,
            jointValues: ValidJointStateDict,
            effortValues: ValidJointStateDict
        ) => void;
        batteryStateCallback: (batteryState: BatteryState) => void;
        occupancyGridCallback: (occupancyGrid: ROSOccupancyGrid) => void;
        occupancyGridUnavailableCallback: () => void;
        odomCallback: (odom: ROSOdometry) => void;
        moveBaseResultCallback: (goalState: ActionState) => void;
        autoDockResultCallback?: (goalState: ActionState) => void;
        undockResultCallback?: (goalState: ActionState) => void;
        pregraspResultCallback?: (goalState: ActionState) => void;
        playbackPosesResultCallback: (goalState: ActionState) => void;
        amclPoseCallback: (pose: Transform) => void;
        localizationStatusCallback: (status: LocalizationStatus) => void;
        navPlanCallback: (points: number[]) => void;
        modeCallback: (mode: string) => void;
        isHomedCallback: (isHomed: boolean) => void;
        isRunStoppedCallback: (isRunStopped: boolean) => void;
        isDrinkLockedCallback: (isDrinkLocked: boolean) => void;
        stretchToolCallback: (value: string) => void;
        leaseStatusCallback: (holder: string, isDriverHolding: boolean) => void;
        maxEeSpeedCallback: (maxEeSpeed: number) => void;
        collisionAvoidanceCallback: (
            enabled: boolean,
            collisionMonitorActive: boolean
        ) => void;
        collisionMonitorFeedbackCallback: (
            status: CollisionMonitorFeedback
        ) => void;
    }) {
        super(props);
        this.jointStateCallback = props.jointStateCallback;
        this.batteryStateCallback = props.batteryStateCallback;
        this.occupancyGridCallback = props.occupancyGridCallback;
        this.occupancyGridUnavailableCallback =
            props.occupancyGridUnavailableCallback;
        this.odomCallback = props.odomCallback;
        this.moveBaseResultCallback = (goalState) => {
            if (goalState.state === "Navigation executing!") {
                this.navPlanActive = true;
            } else {
                this.moveBaseGoalID = undefined;
                this.moveBaseGoal = undefined;
                this.moveBaseStatusWatching = false;
                this.moveBaseStatusSeenActive = false;
                this.moveBaseTerminalBaseline = undefined;
                if (this.navPlanActive) {
                    this.navPlanActive = false;
                    this.navPlanCallback([]);
                }
            }
            props.moveBaseResultCallback(goalState);
        };
        this.autoDockResultCallback = (goalState) => {
            if (goalState.alert_type !== "info") {
                this.dockRobotGoalID = undefined;
                this.dockRobotStatusWatching = false;
                this.dockRobotStatusSeenActive = false;
                this.dockRobotTerminalBaseline = undefined;
                this.dockRobotProgress = undefined;
            }
            props.autoDockResultCallback?.(goalState);
        };
        this.undockResultCallback = (goalState) => {
            if (goalState.alert_type !== "info") {
                this.undockRobotGoalID = undefined;
            }
            props.undockResultCallback?.(goalState);
        };
        this.pregraspResultCallback = props.pregraspResultCallback;
        this.playbackPosesResultCallback = props.playbackPosesResultCallback;
        this.amclPoseCallback = props.amclPoseCallback;
        this.localizationStatusCallback = props.localizationStatusCallback;
        this.navPlanCallback = props.navPlanCallback;
        this.modeCallback = props.modeCallback;
        this.isHomedCallback = props.isHomedCallback;
        this.isRunStoppedCallback = props.isRunStoppedCallback;
        this.isDrinkLockedCallback = props.isDrinkLockedCallback;
        this.stretchToolCallback = props.stretchToolCallback;
        this.leaseStatusCallback = props.leaseStatusCallback;
        this.maxEeSpeedCallback = props.maxEeSpeedCallback;
        this.collisionAvoidanceCallback = props.collisionAvoidanceCallback;
        this.collisionMonitorFeedbackCallback =
            props.collisionMonitorFeedbackCallback;
    }

    setOnRosConnectCallback(callback: () => Promise<void>) {
        this.onRosConnectCallback = callback;
    }

    async connect(): Promise<void> {
        console.log("Connecting to ROS...");
        this.ros = new Ros({
            url: this.rosURL,
        });

        this.ros.on("connection", async () => {
            console.log("Connected to ROS.");
            // We check that bidirectional communications with ROS are working, and
            // that some key topics have publishers (which are indicative of all
            // required nodes being loaded). This is because ROSbridge matches the
            // QoS of publishers, so without publishers there is likely to be a
            // QoS mismatch.
            let isConnected = await this.checkROSConnection();
            if (isConnected) {
                await this.onConnect();
                if (this.onRosConnectCallback)
                    await this.onRosConnectCallback();
            } else {
                console.log(
                    "Required ROS nodes are not yet loaded. Reconnecting."
                );
                this.reconnect();
            }
        });
        this.ros.on("error", (error) => {
            console.log("Error connecting to ROS:", error);
            this.reconnect();
        });

        this.ros.on("close", () => {
            console.log("Connection to ROS has been closed.");
            if (!this.rosReconnectGuard.shouldReconnectAfterClose()) {
                console.log("Ignoring close requested by ROS reconnect.");
                return;
            }
            this.reconnect();
        });
    }

    async reconnect(interval_ms: number = 1000) {
        if (this.rosReconnectTimerID) {
            return;
        }
        this.rosReconnectTimerID = setTimeout(() => {
            // Clear before close/connect. Those events call reconnect()
            // synchronously, and a still-set timer id would drop the next try.
            this.rosReconnectTimerID = undefined;
            console.log("Reconnecting to ROS...");
            try {
                this.rosReconnectGuard.beginIntentionalClose();
                this.ros.close();
            } catch (error) {
                this.rosReconnectGuard.cancelIntentionalClose();
                console.log("Error closing ROS socket:", error);
            }
            this.ros.connect(this.rosURL);
        }, interval_ms);
    }

    async checkROSConnection(
        required_topics: string[] = [
            "/grasping_perception/annotated_image/compressed",
            "/navigation_camera/image_raw/rotated/compressed",
            // "/stretch/joint_states",
        ],
        timeout_ms: number = 5000
    ): Promise<boolean> {
        // For backwards compatibility with older versions of roslibjs, use the
        // local copy of getPublishers if the ROS object does not have it.
        let getPublishers = this.getPublishers.bind(this);
        if (this.ros.getTopics !== undefined) {
            getPublishers = this.ros.getTopics.bind(this.ros);
        }

        let numRequiredTopicsWithPublisher = 0;
        let isResolved = false;
        console.log("Checking ROS connection...");
        return new Promise(async (resolve) => {
            if (this.ros.isConnected) {
                this.ros.getTopics(
                    (result: { topics: string[]; types: string[] }) => {
                        for (let required_topic of required_topics) {
                            if (!result.topics.includes(required_topic)) {
                                console.log(
                                    "Required topic not found:",
                                    required_topic
                                );
                                isResolved = true;
                                resolve(false);
                            }
                        }
                        console.log("All required topics found.");
                        isResolved = true;
                        resolve(true);
                    },
                    (error) => {
                        console.log("Error in getting topics:", error);
                        isResolved = true;
                        resolve(false);
                    }
                );

                resolve(
                    await new Promise<boolean>((resolve) =>
                        setTimeout(() => {
                            if (!isResolved) {
                                if (
                                    numRequiredTopicsWithPublisher <
                                    required_topics.length
                                ) {
                                    console.log(
                                        "Timed out with at least one required topic not having publishers."
                                    );
                                    resolve(false);
                                }
                            }
                        }, timeout_ms)
                    )
                );
            } else {
                console.log("ROS is not connected.");
                isResolved = true;
                resolve(false);
            }
        });
    }

    async onConnect() {
        console.log("onConnect");

        this.subscribeToJointState();
        this.subscribeToJointLimits();
        this.subscribeToBatteryState();
        this.subscribeToOdom();
        this.subscribeToNavPlan();
        this.subscribeToMode();
        this.subscribeToIsRunStopped();
        this.subscribetoJointStateDiagnostics();
        this.subscribeToLeaseHolder();
        this.createTrajectoryClient();
        this.createMoveBaseClient();
        this.createDockRobotClient();
        this.createUndockRobotClient();
        // @flag pregrasp
        if (FEATURE_PREGRASP) this.createPregraspClients();
        // Primary completion signal: rosbridge sendGoal result callbacks are
        // unreliable; Nav2 /_action/status is the durable path for Stop UI.
        this.subscribeToActionResult(
            moveBaseActionName,
            this.handleMoveBaseResult.bind(this),
            "Navigation executing!",
            "Navigation canceled!",
            "Navigation succeeded!",
            "Navigation failed!",
        );
        this.subscribeToActionResult(
            dockRobotActionName,
            (goalState) => {
                const isRunning = goalState.alert_type === "info";
                this.autoDockResultCallback?.(
                    isRunning && this.dockRobotProgress
                        ? { ...goalState, state: this.dockRobotProgress }
                        : goalState,
                );
            },
            "docking",
            "canceled",
            "succeeded",
            "aborted",
        );

        this.createCmdVelTopics();
        this.startCollisionMonitorPoll();
        // The limiter outlives this page; clear any bypass a previous session left on.
        this.applyCollisionAvoidance(this.collisionAvoidanceEnabled);
        this.subscribeToCollisionMonitorFeedback();
        this.createJointVelTopic();
        this.createEeCmdVelTopic();
        this.createUseCenterCameraService();
        this.createUseLeftCameraService();
        this.createUseRightCameraService();
        this.createExpandedGripperService();
        this.createRunStopService();
        this.createToggleBaseOnlyCollisionService();
        this.toggleBaseOnlyCollision(true);
        // this.createRobotFrameTFClient();
        // this.createMapFrameTFClient();
        // this.subscribeToMapTF();
        this.createHomeTheRobotService();
        this.createSeedLocalizationService();
        this.createGlobalLocalizationService();
        this.subscribeToLocalizationStatus();
        this.createInitialPoseTopic();
        this.createShutdownService();
        this.initStretchParams();

        return Promise.resolve();
    }

    closeROSConnection() {
        this.stopCollisionMonitorPoll();
        this.unsubscribeFromCollisionMonitorOutput();
        this.subscriptions.forEach((topic) => {
            topic.unsubscribe();
        });
        this.ros.close();
    }

    isROSConnected() {
        return this.ros.isConnected;
    }

    subscribeToJointState() {
        const jointStateTopic: Topic<ROSJointState> = new Topic({
            ros: this.ros,
            name: "/joint_states",
            messageType: "sensor_msgs/msg/JointState",
        });
        this.subscriptions.push(jointStateTopic);

        jointStateTopic.subscribe((msg: ROSJointState) => {
            this.jointState = msg;
            let robotPose: RobotPose = rosJointStatetoRobotPose(
                this.jointState
            );
            robotPose["arm_joint"] = this.getJointValue("arm_joint");
            let jointValues: ValidJointStateDict = {};
            let effortValues: ValidJointStateDict = {};
            const jointsToEvaluate = new Set([...this.jointState.name as ValidJoints[], "arm_joint" as ValidJoints, "wrist_extension" as ValidJoints]);
            jointsToEvaluate.forEach((name?: ValidJoints) => {
                if (!name) return;
                let inLimits = this.inJointLimits(name);
                let collision = this.inCollision(name);
                if (inLimits) jointValues[name] = inLimits;
                if (collision) effortValues[name] = collision;
            });

            if (this.jointStateCallback)
                this.jointStateCallback(robotPose, jointValues, effortValues);
        });
    }

    subscribeToJointLimits() {
        const jointLimitsTopic: Topic<ROSJointState> = new Topic({
            ros: this.ros,
            name: "/joint_limits",
            messageType: "sensor_msgs/msg/JointState",
        });
        this.subscriptions.push(jointLimitsTopic);

        jointLimitsTopic.subscribe((msg: ROSJointState) => {
            msg.name.forEach((name: string, idx: number) => {
                console.log(
                    "Got joint limit for",
                    name,
                    msg.position[idx],
                    msg.velocity[idx]
                );
                // if (name == "arm_joint") name = "wrist_extension";
                this.jointLimits[name] = [msg.position[idx], msg.velocity[idx]];
            });
        });
    }

    subscribeToBatteryState() {
        const batteryStateTopic: Topic<BatteryState> = new Topic({
            ros: this.ros,
            name: "/battery",
            messageType: "sensor_msgs/msg/BatteryState",
        });
        this.subscriptions.push(batteryStateTopic);

        batteryStateTopic.subscribe((msg: BatteryState) => {
            this.isCharging = isBatteryCharging(msg);
            if (this.batteryStateCallback) this.batteryStateCallback(msg);
        });
    }

    subscribeToOdom() {
        const odomTopic: Topic<ROSOdometry> = new Topic({
            ros: this.ros,
            name: "/wheel_odom",
            messageType: "nav_msgs/msg/Odometry",
        });
        this.subscriptions.push(odomTopic);

        odomTopic.subscribe((msg: ROSOdometry) => {
            const { x, y } = msg.pose.pose.position;
            this.odomPosition = { x, y };
            if (this.odomCallback) this.odomCallback(msg);
        });
    }

    /**
     * Forward the Nav2 path as flat map-frame [x, y, ...] points while a
     * move-base goal is executing.
     */
    subscribeToNavPlan() {
        const planTopic: Topic<ROSPath> = new Topic({
            ros: this.ros,
            name: navPlanTopicName,
            messageType: "nav_msgs/msg/Path",
        });
        this.subscriptions.push(planTopic);

        planTopic.subscribe((msg: ROSPath) => {
            if (!this.navPlanActive || !this.navPlanCallback) return;
            this.navPlanCallback(thinNavPlan(msg));
        });
    }

    subscribeToMode() {
        const modeTopic: Topic = new Topic({
            ros: this.ros,
            name: "/mode",
            messageType: "std_msgs/msg/String",
        });
        this.subscriptions.push(modeTopic);

        modeTopic.subscribe((msg: any) => {
            robotMode = msg.data;
            if (this.modeCallback) this.modeCallback(msg.data);
        });
    }

    subscribeToIsRunStopped() {
        const runStopTopic: Topic = new Topic({
            ros: this.ros,
            name: "/is_runstopped",
            messageType: "std_msgs/msg/Bool",
        });
        this.subscriptions.push(runStopTopic);

        runStopTopic.subscribe((msg: any) => {
            const isRunStopped = Boolean(msg.data);
            this.isRunStopped = isRunStopped;
            if (isRunStopped) {
                this.stopExecution(true);
                this.toggleBaseOnlyCollision(true);
            }
            if (this.isRunStoppedCallback) this.isRunStoppedCallback(isRunStopped);
        });
    }

    getIsRunStopped(): boolean {
        return Boolean(this.isRunStopped);
    }

    getIsDrinkLocked(): boolean {
        return this.isDrinkLocked;
    }

    /**
     * Authoritative DrinkLock toggle on the robot browser.
     * Engaging DrinkLock immediately cancels any trajectory/pose playback,
     * zeros end-effector task-space velocity, and zeros all wrist/gripper
     * joint velocities while leaving arm/lift/base untouched.
     */
    setDrinkLock(toggle: boolean) {
        const next = Boolean(toggle);
        this.isDrinkLocked = next;
        if (next) {
            if (this.trajectoryClient) {
                this.stopTrajectoryClient();
            }
            this.eeCmdVelTopic?.publish({
                linear: { x: 0, y: 0, z: 0 },
                angular: { x: 0, y: 0, z: 0 },
            });
            if (this.jointVelTopic) {
                this.jointVelTopic.publish({
                    joint_names: [...DRINK_LOCK_STOP_JOINTS],
                    velocities: DRINK_LOCK_STOP_JOINTS.map(() => 0),
                    duration: JOINT_VELOCITY_HEARTBEAT_MS / 1000,
                });
            }
        }
        console.log(`DrinkLock state set to ${this.isDrinkLocked}`);
        if (this.isDrinkLockedCallback) {
            this.isDrinkLockedCallback(this.isDrinkLocked);
        }
    }

    subscribeToLeaseHolder() {
        const leaseHolderTopic: Topic = new Topic({
            ros: this.ros,
            name: "/server_lease_holder",
            messageType: "diagnostic_msgs/msg/DiagnosticStatus",
        });
        this.subscriptions.push(leaseHolderTopic);

        leaseHolderTopic.subscribe((message: Message) => {
            const status = message as any;
            let leaseHolder = "none";
            let leaseExpired = false;
            if (status && status.values) {
                const holderPair = status.values.find((pair: any) => pair.key === "lease_holder");
                if (holderPair) {
                    leaseHolder = holderPair.value;
                }
                const expiredPair = status.values.find((pair: any) => pair.key === "lease_expired");
                if (expiredPair) {
                    leaseExpired = expiredPair.value.toLowerCase() === "true";
                }
            }
            const isDriverHolding = leaseHolder === "ros2_driver" || leaseExpired;
            if (this.leaseStatusCallback) {
                this.leaseStatusCallback(leaseHolder, isDriverHolding);
            }
        });
    }

    subscribetoJointStateDiagnostics() {
        const jointStateDiagnosticsTopic: Topic = new Topic({
            ros: this.ros,
            name: "/joint_states_diagnostics",
            messageType: "diagnostic_msgs/msg/DiagnosticArray",
        });
        this.subscriptions.push(jointStateDiagnosticsTopic);
        jointStateDiagnosticsTopic.subscribe((message: Message) => {
            let msg = message as DiagnosticArray;
            msg.status.forEach((status) => {
                if (status.name == "is_homed") {
                    let isHomed = status.values.every((v) => v.value == 'True');
                    if (this.isHomedCallback) this.isHomedCallback(isHomed);
                }
                if (status.name == "at_limit") {
                    status.values.forEach((v) => {
                        let rawKey = v.key;
                        let jointName = (rawKey === "gripper_joint" || rawKey === "stretch_gripper_joint" || rawKey === "gripper_aperture" ? "gripper_joint" : rawKey) as ValidJoints;
                        let valStr = v.value;
                        let isPos = /['"]pos['"]\s*:\s*(True|1)/i.test(valStr);
                        let isNeg = /['"]neg['"]\s*:\s*(True|1)/i.test(valStr);
                        let limits: [boolean, boolean] = [!isNeg, !isPos];
                        let prevLimits = this.diagnosticJointLimits[jointName];
                        if (!prevLimits || prevLimits[0] !== limits[0] || prevLimits[1] !== limits[1]) {
                            console.log(`[Diagnostics] at_limit for ${rawKey} (${jointName}): limits=[${limits[0]}, ${limits[1]}] (isNeg=${isNeg}, isPos=${isPos}) raw="${valStr}"`);
                        }
                        this.diagnosticJointLimits[jointName] = limits;
                        // Handle joint name aliasing: ROS driver uses "arm_joint" while UI/web teleop components may query "wrist_extension"
                        if (jointName === "arm_joint") this.diagnosticJointLimits["wrist_extension"] = limits;
                        if (jointName === "wrist_extension") this.diagnosticJointLimits["arm_joint"] = limits;
                    });
                }
                if (status.name == "in_collision") {
                    status.values.forEach((v) => {
                        let rawKey = v.key;
                        let jointName = (rawKey === "gripper_joint" || rawKey === "stretch_gripper_joint" || rawKey === "gripper_aperture" ? "gripper_joint" : rawKey) as ValidJoints;
                        let valStr = v.value;
                        let isPos = /['"]pos['"]\s*:\s*(True|1)/i.test(valStr);
                        let isNeg = /['"]neg['"]\s*:\s*(True|1)/i.test(valStr);
                        let collisions: [boolean, boolean] = [isNeg, isPos];
                        let prevCollisions = this.diagnosticInCollision[jointName];
                        if (!prevCollisions || prevCollisions[0] !== collisions[0] || prevCollisions[1] !== collisions[1]) {
                            console.log(`[Diagnostics] in_collision for ${rawKey} (${jointName}): collisions=[${collisions[0]}, ${collisions[1]}] (isNeg=${isNeg}, isPos=${isPos}) raw="${valStr}"`);
                        }
                        this.diagnosticInCollision[jointName] = collisions;
                        // Handle joint name aliasing: ROS driver uses "arm_joint" while UI/web teleop components may query "wrist_extension"
                        if (jointName === "arm_joint") this.diagnosticInCollision["wrist_extension"] = collisions;
                        if (jointName === "wrist_extension") this.diagnosticInCollision["arm_joint"] = collisions;
                    });
                }
            });
        });
    }

    subscribeToVideo(props: VideoProps) {
        let topic: Topic<ROSCompressedImage> = new Topic({
            ros: this.ros,
            name: props.topicName,
            messageType: "sensor_msgs/CompressedImage",
        });
        topic.subscribe(props.callback);
        this.subscriptions.push(topic);
    }

    initStretchParams() {
        console.log("Getting stretch tool", this.ros.isConnected);
        // NOTE: This information can also come from the /tool topic.
        // However, we only need it once, so opt for a parameter.
        this.stretchToolParam = new Param({
            ros: this.ros,
            name: "/configure_video_streams_gripper:stretch_tool",
        });
        const stretchToolReady = new Promise<void>((resolve) => {
            this.stretchToolParam!.get((value: string) => {
                this.stretchToolName = value || "unknown";
                resolve();
            });
        });

        this.toolIsActuatedParam = new Param({
            ros: this.ros,
            name: "/stretch_driver:tool_info.is_actuated",
        });
        const toolIsActuatedReady = new Promise<void>((resolve) => {
            this.toolIsActuatedParam!.get((value: boolean) => {
                this.toolIsActuated = value ?? true;
                resolve();
            });
        });

        // Guard against a Param.get() that never calls back (e.g. the
        // parameter doesn't exist yet on the robot) so getStretchTool()
        // can't hang forever waiting on this promise.
        this.stretchParamsReady = Promise.race([
            Promise.all([stretchToolReady, toolIsActuatedReady]).then(() => { }),
            new Promise<void>((resolve) => setTimeout(resolve, 3000)),
        ]);

        // Scale the gripper's jog increment from the attached tool's advertised travel.
        new Param({
            ros: this.ros,
            name: "/stretch_driver:tool_info.urdf_range",
        }).get((value: number[]) => {
            if (Array.isArray(value) && value.length === 2) {
                const travel = Math.abs(value[1] - value[0]);
                if (travel > 0) {
                    updateJointIncrements({
                        gripper_joint: travel * GRIPPER_INCREMENT_RANGE_FRACTION,
                    });
                }
            }
        });

        this.modeParam = new Param({
            ros: this.ros,
            name: "/stretch_driver:mode"
        });

        this.initMaxEeSpeed();
    }

    /**
     * Track the velocity limiter's max_ee_speed, which every derived joint velocity scales from.
     *
     * The limiter re-reads this parameter on each command, so an operator raising or lowering it
     * at runtime changes what the robot actually does; the interface has to follow or its speed
     * profiles stop describing the motion. The parameter is read once at startup and then watched
     * on /parameter_events. If the limiter is not running the read simply never calls back, and
     * the compiled-in default stands.
     */
    initMaxEeSpeed() {
        new Param({
            ros: this.ros,
            name: `/${EE_VELOCITY_LIMITER_NODE}:max_ee_speed`,
        }).get((value: number) => this.applyMaxEeSpeed(value));

        const parameterEvents: Topic = new Topic({
            ros: this.ros,
            name: "/parameter_events",
            messageType: "rcl_interfaces/msg/ParameterEvent",
        });
        this.subscriptions.push(parameterEvents);
        parameterEvents.subscribe((message: Message) => {
            const event = message as ParameterEvent;
            if (!event?.node?.endsWith(`/${EE_VELOCITY_LIMITER_NODE}`)) return;
            const changed = [
                ...(event.new_parameters ?? []),
                ...(event.changed_parameters ?? []),
            ].find((parameter) => parameter?.name === "max_ee_speed");
            if (changed) this.applyMaxEeSpeed(changed.value?.double_value);
        });
    }

    /**
     * Adopt a ceiling reported by ROS and tell the operator, if it is a real change.
     *
     * Args:
     *     speed: Ceiling in m/s, or undefined when the parameter event carried no double value.
     */
    private applyMaxEeSpeed(speed: number | undefined) {
        if (typeof speed !== "number") return;
        if (!setMaxEeSpeed(speed)) return;
        this.getMaxEeSpeed();
    }

    /** Report the ceiling the joint velocity table is derived from to the operator. */
    getMaxEeSpeed() {
        if (this.maxEeSpeedCallback) this.maxEeSpeedCallback(getMaxEeSpeed());
    }

    isToolActuated(): boolean {
        return this.toolIsActuated;
    }

    async getStretchTool() {
        // Wait for the initial Param fetches so a request that arrives
        // right after connecting reports the robot's real values instead
        // of racing initStretchParams() and reading its hardcoded defaults.
        await this.stretchParamsReady;
        if (this.stretchToolCallback)
            this.stretchToolCallback(this.stretchToolName);
    }

    getOccupancyGrid() {
        this.stopOccupancyGridPoll();
        this.occupancyGridRetries = 0;
        const requestId = ++this.occupancyGridRequestId;
        this.requestOccupancyGrid(requestId);
    }

    private requestOccupancyGrid(requestId: number) {
        const getMapService = new Service({
            ros: this.ros,
            name: "/map_server/map",
            serviceType: "nav2_msgs/srv/GetMap",
        });

        getMapService.callService(
            {},
            (response: { map?: ROSOccupancyGrid }) => {
                if (requestId !== this.occupancyGridRequestId) return;
                const map = response?.map;
                const cells =
                    (map?.info?.width ?? 0) * (map?.info?.height ?? 0);
                if (!map || cells <= 0) {
                    this.reportOccupancyGridUnavailable(requestId);
                    return;
                }
                this.stopOccupancyGridPoll();
                this.subscribeToMapTF();
                this.occupancyGridCallback(map);
            },
            () => {
                if (requestId !== this.occupancyGridRequestId) return;
                this.reportOccupancyGridUnavailable(requestId);
            },
        );
    }

    private reportOccupancyGridUnavailable(requestId: number) {
        this.stopOccupancyGridPoll();
        this.occupancyGridUnavailableCallback();
        if (this.occupancyGridRetries >= OCCUPANCY_GRID_MAX_RETRIES) return;
        this.occupancyGridRetries += 1;
        this.occupancyGridPollTimerID = setTimeout(() => {
            this.occupancyGridPollTimerID = undefined;
            if (requestId !== this.occupancyGridRequestId) return;
            this.requestOccupancyGrid(requestId);
        }, OCCUPANCY_GRID_RETRY_MS);
    }

    private stopOccupancyGridPoll() {
        if (this.occupancyGridPollTimerID !== undefined) {
            clearTimeout(this.occupancyGridPollTimerID);
            this.occupancyGridPollTimerID = undefined;
        }
    }



    subscribeToActionResult(
        actionName: string,
        callback?: (goalState: ActionState) => void,
        executingMsg?: string,
        cancelMsg?: string,
        successMsg?: string,
        failureMsg?: string
    ) {
        // Get the messages
        if (!executingMsg) {
            executingMsg = "Action " + actionName + "executing!";
        }
        if (!cancelMsg) {
            cancelMsg = "Action " + actionName + "canceled!";
        }
        if (!successMsg) {
            successMsg = "Action " + actionName + "succeeded!";
        }
        if (!failureMsg) {
            failureMsg = "Action " + actionName + "failed!";
        }

        // Create the topic
        let topic: Topic<ActionStatusList> = new Topic({
            ros: this.ros,
            name: actionName + "/_action/status",
            messageType: "action_msgs/msg/GoalStatusArray",
        });
        this.subscriptions.push(topic);

        // Subscribe to the topic
        topic.subscribe((msg: ActionStatusList) => {
            const statusList = msg.status_list;
            if (!statusList?.length || !callback) {
                return;
            }

            if (actionName === moveBaseActionName) {
                this.handleMoveBaseActionStatus(
                    statusList,
                    callback,
                    executingMsg!,
                    cancelMsg!,
                    successMsg!,
                    failureMsg!,
                );
                return;
            }

            if (actionName === dockRobotActionName) {
                this.handleDockRobotActionStatus(
                    statusList,
                    callback,
                    executingMsg!,
                    cancelMsg!,
                    successMsg!,
                    failureMsg!,
                );
                return;
            }

            // Generic (non-move-base) path: newest status only.
            const status = statusList[statusList.length - 1]?.status;
            console.log("For action ", actionName, "got status ", status);
            if (status === undefined) {
                return;
            }
            if (status == GoalStatus.STATUS_EXECUTING)
                callback({
                    state: executingMsg,
                    alert_type: "info",
                });
            else if (status == GoalStatus.STATUS_SUCCEEDED)
                callback({
                    state: successMsg,
                    alert_type: "success",
                });
            else if (status == GoalStatus.STATUS_CANCELED)
                callback({
                    state: cancelMsg,
                    alert_type: "error",
                });
            else if (status == GoalStatus.STATUS_ABORTED)
                callback({
                    state: failureMsg,
                    alert_type: "error",
                });
        });
    }

    /**
     * Interpret Nav2 /navigate_to_pose/_action/status without treating a pile of
     * historical SUCCEEDED entries as the current goal finishing.
     */
    private handleMoveBaseActionStatus(
        statusList: { status: number }[],
        callback: (goalState: ActionState) => void,
        executingMsg: string,
        cancelMsg: string,
        successMsg: string,
        failureMsg: string,
    ) {
        const state = {
            watching: this.moveBaseStatusWatching,
            seenActive: this.moveBaseStatusSeenActive,
            lastEmitted: this.moveBaseStatusLastEmitted,
            terminalBaseline: this.moveBaseTerminalBaseline,
        };
        this.processTrackedGoalStatus(
            moveBaseActionName,
            statusList,
            state,
            callback,
            executingMsg,
            cancelMsg,
            successMsg,
            failureMsg,
            "error",
            () => this.toggleBaseOnlyCollision(false),
            () => this.toggleBaseOnlyCollision(true),
        );
        this.moveBaseStatusWatching = state.watching;
        this.moveBaseStatusSeenActive = state.seenActive;
        this.moveBaseStatusLastEmitted = state.lastEmitted;
        this.moveBaseTerminalBaseline = state.terminalBaseline;
    }

    /**
     * Interpret /dock_robot/_action/status without treating historical terminal
     * entries as the current docking goal finishing.
     */
    private handleDockRobotActionStatus(
        statusList: { status: number }[],
        callback: (goalState: ActionState) => void,
        executingMsg: string,
        cancelMsg: string,
        successMsg: string,
        failureMsg: string,
    ): void {
        const state = {
            watching: this.dockRobotStatusWatching,
            seenActive: this.dockRobotStatusSeenActive,
            lastEmitted: this.dockRobotStatusLastEmitted,
            terminalBaseline: this.dockRobotTerminalBaseline,
        };
        this.processTrackedGoalStatus(
            dockRobotActionName,
            statusList,
            state,
            callback,
            executingMsg,
            cancelMsg,
            successMsg,
            failureMsg,
            "warning",
        );
        this.dockRobotStatusWatching = state.watching;
        this.dockRobotStatusSeenActive = state.seenActive;
        this.dockRobotStatusLastEmitted = state.lastEmitted;
        this.dockRobotTerminalBaseline = state.terminalBaseline;
    }

    private processTrackedGoalStatus(
        actionName: string,
        statusList: { status: number }[],
        state: {
            watching: boolean;
            seenActive: boolean;
            lastEmitted?: number;
            terminalBaseline?: number;
        },
        callback: (goalState: ActionState) => void,
        executingMsg: string,
        cancelMsg: string,
        successMsg: string,
        failureMsg: string,
        cancelAlertType: "error" | "warning",
        onStartActive?: () => void,
        onTerminal?: () => void,
    ): void {
        // rosbridge may deliver status as string; coerce before compares.
        const statuses = statusList.map((entry) => Number(entry.status));
        const terminalCount = statuses.filter(
            (status) =>
                status === GoalStatus.STATUS_SUCCEEDED ||
                status === GoalStatus.STATUS_CANCELED ||
                status === GoalStatus.STATUS_ABORTED,
        ).length;
        if (state.terminalBaseline === undefined) {
            state.terminalBaseline = terminalCount;
        }

        const hasAccepted = statuses.includes(GoalStatus.STATUS_ACCEPTED);
        const hasExecuting = statuses.includes(GoalStatus.STATUS_EXECUTING);
        const hasCanceling = statuses.includes(GoalStatus.STATUS_CANCELING);

        // Sync mid-action if the server is already tracking an active goal on (re)load.
        if (!state.watching) {
            if (hasAccepted || hasExecuting || hasCanceling) {
                console.log(`${actionName} has active goal on (re)load; activating watch session`);
                state.watching = true;
                state.seenActive = true;
                onStartActive?.();
                callback({
                    state: executingMsg,
                    alert_type: "info",
                });
                state.lastEmitted = GoalStatus.STATUS_EXECUTING;
            }
            return;
        }

        if (hasAccepted || hasExecuting || hasCanceling) {
            state.seenActive = true;
            if (
                hasExecuting &&
                state.lastEmitted !== GoalStatus.STATUS_EXECUTING
            ) {
                console.log(
                    "For action ",
                    actionName,
                    "got status ",
                    GoalStatus.STATUS_EXECUTING,
                );
                callback({
                    state: executingMsg,
                    alert_type: "info",
                });
                state.lastEmitted = GoalStatus.STATUS_EXECUTING;
            }
            return;
        }

        // Fallback when rosbridge never shows EXECUTING: a new terminal entry
        // appeared after this goal was sent.
        if (
            !state.seenActive &&
            terminalCount > (state.terminalBaseline ?? 0)
        ) {
            state.seenActive = true;
        }

        // No in-progress goals. Ignore stale terminal entries until we've seen ours active.
        if (!state.seenActive) {
            return;
        }

        // Prefer the newest terminal status in the list.
        let terminal: number | undefined;
        for (let i = statuses.length - 1; i >= 0; i--) {
            const status = statuses[i];
            if (
                status === GoalStatus.STATUS_SUCCEEDED ||
                status === GoalStatus.STATUS_CANCELED ||
                status === GoalStatus.STATUS_ABORTED
            ) {
                terminal = status;
                break;
            }
        }
        if (terminal === undefined || terminal === state.lastEmitted) {
            return;
        }

        console.log("For action ", actionName, "got status ", terminal);
        if (terminal === GoalStatus.STATUS_SUCCEEDED) {
            callback({
                state: successMsg,
                alert_type: "success",
            });
            onTerminal?.();
        } else if (terminal === GoalStatus.STATUS_CANCELED) {
            callback({
                state: cancelMsg,
                alert_type: cancelAlertType,
            });
            onTerminal?.();
        } else if (terminal === GoalStatus.STATUS_ABORTED) {
            callback({
                state: failureMsg,
                alert_type: "error",
            });
            onTerminal?.();
        }
        state.lastEmitted = terminal;
    }

    createTrajectoryClient() {
        this.trajectoryClient = new Action({
            ros: this.ros,
            name: followJointTrajectoryActionName,
            actionType: "control_msgs/action/FollowJointTrajectory",
        });
        console.log("created trajectory client");
    }

    createMoveBaseClient() {
        this.moveBaseClient = new Action({
            ros: this.ros,
            name: moveBaseActionName,
            actionType: "nav2_msgs/action/NavigateToPose",
            // timeout: 100
        });
    }

    /**
     * Initialize the ROS 2 action client for /dock_robot (nav2_msgs/action/DockRobot).
     *
     * Returns:
     *     None.
     */
    createDockRobotClient(): void {
        this.dockRobotClient = new Action({
            ros: this.ros,
            name: dockRobotActionName,
            actionType: "nav2_msgs/action/DockRobot",
        });
    }

    /**
     * Create the client for /undock_robot (nav2_msgs/action/UndockRobot),
     * which stretch_nav2's undocking_server provides.
     *
     * Returns:
     *     None.
     */
    createUndockRobotClient(): void {
        this.undockRobotClient = new Action({
            ros: this.ros,
            name: undockRobotActionName,
            actionType: "nav2_msgs/action/UndockRobot",
        });
    }

    /** Create the clients for the stretch_grasp package. */
    createPregraspClients(): void {
        this.pregraspClient = new Action({
            ros: this.ros,
            name: pregraspActionName,
            actionType: "stretch_grasp/action/MoveToPregrasp",
        });
        this.pixelToPointService = new Service({
            ros: this.ros,
            name: pixelToPointServiceName,
            serviceType: "stretch_grasp/srv/PixelToPoint",
        });
        this.depthMapService = new Service({
            ros: this.ros,
            name: depthMapServiceName,
            serviceType: "stretch_grasp/srv/DepthMap",
        });
        const viewTopic: Topic = new Topic({
            ros: this.ros,
            name: "/navigation_camera/view",
            messageType: "std_msgs/msg/String",
        });
        this.subscriptions.push(viewTopic);
        viewTopic.subscribe((msg: any) => {
            this.overheadView = JSON.parse(msg.data);
        });
    }

    createCmdVelTopics() {
        if (FEATURE_EE_VELOCITY_LIMITER) {
            this.cmdVelDirectTopic = new Topic({
                ros: this.ros,
                name: "/teleop/cmd_vel",
                messageType: "geometry_msgs/Twist",
            });
        } else {
            this.cmdVelNavTopic = new Topic({
                ros: this.ros,
                name: "/cmd_vel_nav",
                messageType: "geometry_msgs/Twist",
            });
            this.cmdVelDirectTopic = new Topic({
                ros: this.ros,
                name: "/cmd_vel",
                messageType: "geometry_msgs/Twist",
            });
        }
        this.collisionMonitorStateService = new Service({
            ros: this.ros,
            name: "/collision_monitor/get_state",
            serviceType: "lifecycle_msgs/srv/GetState",
        });
        if (FEATURE_EE_VELOCITY_LIMITER) {
            this.limiterSetParametersService = new Service({
                ros: this.ros,
                name: `/${EE_VELOCITY_LIMITER_NODE}/set_parameters`,
                serviceType: "rcl_interfaces/srv/SetParameters",
            });
        }
        this.collisionMonitorGetParametersService = new Service({
            ros: this.ros,
            name: "/collision_monitor/get_parameters",
            serviceType: "rcl_interfaces/srv/GetParameters",
        });
    }

    /** Drive publisher for base commands (filtered by velocity_limiter when enabled, else dynamic collision monitor routing). */
    private get cmdVelTopic(): Topic | undefined {
        if (FEATURE_EE_VELOCITY_LIMITER) {
            return this.cmdVelDirectTopic;
        }
        return this.collisionMonitorActive && this.collisionAvoidanceEnabled
            ? this.cmdVelNavTopic
            : this.cmdVelDirectTopic;
    }

    /**
     * Turn Pilot's collision avoidance on or off.
     *
     * Args:
     *     enabled: True to route teleop base commands through the collision monitor.
     */
    setCollisionAvoidance(enabled: boolean) {
        if (typeof enabled !== "boolean") {
            console.warn(
                "Ignoring setCollisionAvoidance without a boolean:",
                enabled
            );
            return;
        }
        this.applyCollisionAvoidance(enabled);
    }

    /**
     * Route teleop base commands by collision avoidance. With the limiter, its
     * bypass_collision_monitor must confirm first, so the operator is never told it is
     * on while the limiter still bypasses; without it, cmdVelTopic reads the flag.
     *
     * Args:
     *     enabled: True to route teleop base commands through the collision monitor.
     */
    private applyCollisionAvoidance(enabled: boolean) {
        const adopt = () => {
            this.collisionAvoidanceEnabled = enabled;
            this.reportCollisionAvoidance();
        };
        if (!this.limiterSetParametersService) {
            adopt();
            return;
        }
        this.setBoolParameter(
            this.limiterSetParametersService,
            "bypass_collision_monitor",
            !enabled,
            (ok) => (ok ? adopt() : this.reportCollisionAvoidance())
        );
    }

    /**
     * Set one bool parameter on a node.
     *
     * Args:
     *     service: The node's SetParameters service.
     *     name: The parameter name.
     *     value: The value to set.
     *     onDone: Called with whether the node accepted it.
     */
    private setBoolParameter(
        service: Service | undefined,
        name: string,
        value: boolean,
        onDone?: (ok: boolean) => void
    ) {
        if (!service) {
            onDone?.(false);
            return;
        }
        const fail = (reason?: string) => {
            console.warn(`Could not set ${service.name} ${name}:`, reason);
            onDone?.(false);
        };
        service.callService(
            {
                parameters: [
                    {
                        name,
                        value: { type: PARAMETER_BOOL, bool_value: value },
                    },
                ],
            },
            (response: {
                results?: { successful?: boolean; reason?: string }[];
            }) => {
                const result = response?.results?.[0];
                if (result?.successful) onDone?.(true);
                else fail(result?.reason);
            },
            fail
        );
    }

    /** Report Pilot's collision avoidance state, and whether a monitor is there to bypass. */
    reportCollisionAvoidance() {
        this.collisionAvoidanceCallback?.(
            this.collisionAvoidanceEnabled,
            this.collisionMonitorActive
        );
    }

    createJointVelTopic() {
        this.jointVelTopic = new Topic({
            ros: this.ros,
            name: FEATURE_EE_VELOCITY_LIMITER ? "/teleop/joint_vel" : "/joint_vel",
            messageType: "control_msgs/JointJog",
        });
    }

    createEeCmdVelTopic() {
        this.eeCmdVelTopic = new Topic({
            ros: this.ros,
            name: "/ee_cmd_vel",
            messageType: "geometry_msgs/Twist",
        });
    }

    createUseLeftCameraService() {
        this.useLeftCameraService = new Service({
            ros: this.ros,
            name: "/use_left_camera",
            serviceType: "std_srvs/Trigger",
        });
    }

    createUseRightCameraService() {
        this.useRightCameraService = new Service({
            ros: this.ros,
            name: "/use_right_camera",
            serviceType: "std_srvs/Trigger",
        });
    }

    createUseCenterCameraService() {
        this.useCenterCameraService = new Service({
            ros: this.ros,
            name: "/use_center_camera",
            serviceType: "std_srvs/Trigger",
        });
    }

    createHomeTheRobotService() {
        this.homeTheRobotService = new Service({
            ros: this.ros,
            name: "/home_the_robot",
            serviceType: "std_srvs/Trigger",
        });
    }

    createSeedLocalizationService() {
        this.seedLocalizationService = new Service({
            ros: this.ros,
            name: "/seed_localization",
            serviceType: "std_srvs/Trigger",
        });
    }

    createGlobalLocalizationService() {
        this.globalLocalizationService = new Service({
            ros: this.ros,
            name: "/static_global_localization/localize",
            serviceType: "std_srvs/Trigger",
        });
    }

    /** Forward /localization/status results. */
    subscribeToLocalizationStatus() {
        const statusTopic: Topic = new Topic({
            ros: this.ros,
            name: "/localization/status",
            messageType: "diagnostic_msgs/msg/DiagnosticArray",
        });
        this.subscriptions.push(statusTopic);

        statusTopic.subscribe((msg: any) => {
            const status = msg.status?.[0];
            if (!status) return;
            const values: Record<string, string> = {};
            for (const kv of status.values ?? []) values[kv.key] = kv.value;
            const verdict = ["good", "unsure", "bad"].includes(values.verdict)
                ? values.verdict
                : "unknown";
            this.localizationStatusCallback?.({
                verdict: verdict as LocalizationStatus["verdict"],
                trigger: values.trigger ?? "",
            });
        });
    }

    createInitialPoseTopic() {
        this.initialPoseTopic = new Topic({
            ros: this.ros,
            name: "/initialpose",
            messageType: "geometry_msgs/msg/PoseWithCovarianceStamped",
        });
    }

    createShutdownService() {
        this.shutdownService = new Service({
            ros: this.ros,
            name: "/system/shutdown",
            serviceType: "std_srvs/Trigger",
        });
    }

    createExpandedGripperService() {
        this.setExpandedGripperService = new Service({
            ros: this.ros,
            name: "/expanded_gripper",
            serviceType: "std_srvs/srv/SetBool",
        });
    }

    createRunStopService() {
        this.setRunStopService = new Service({
            ros: this.ros,
            name: "/runstop_the_robot",
            serviceType: "std_srvs/srv/SetBool",
        });
    }

    createToggleBaseOnlyCollisionService() {
        this.toggleBaseOnlyCollisionService = new Service({
            ros: this.ros,
            name: "/joystick_control",
            serviceType: "std_srvs/srv/SetBool",
        });
    }

    createRobotFrameTFClient() {
        this.robotFrameTfClient = new ROS2TFClient({
            ros: this.ros,
            fixedFrame: "base_link",
            angularThres: 0.001,
            transThres: 0.001,
            rate: 10,
        });
    }

    createMapFrameTFClient() {
        this.mapFrameTfClient = new ROS2TFClient({
            ros: this.ros,
            fixedFrame: "map",
            angularThres: 0.001,
            transThres: 0.001,
            rate: 10,
        });
    }

    useLeftCamera() {
        this.useLeftCameraService?.callService({}, () => {
            console.log("Successfully switched to left camera")
        });
    }

    useRightCamera() {
        this.useRightCameraService?.callService({}, () => {
            console.log("Successfully switched to right camera")
        });
    }

    useCenterCamera() {
        this.useCenterCameraService?.callService({}, () => {
            console.log("Successfully switched to center camera")
        });
    }

    subscribeToGripperFingerTF() {
        this.robotFrameTfClient?.subscribe(
            "gripper_finger_left_link",
            (transform) => {
                this.linkGripperFingerLeftTF = transform;
            }
        );
    }

    subscribeToWristYawTF() {
        this.robotFrameTfClient?.subscribe("wrist_yaw_link", (transform) => {
            this.linkWristYawTF = transform;
        });
    }

    subscribeToMapTF() {
        this.createMapFrameTFClient();
        this.mapFrameTfClient?.subscribe("base_link", (transform) => {
            if (this.amclPoseCallback) this.amclPoseCallback(transform);
        });
    }

    setExpandedGripper(toggle: boolean) {
        var request = { data: toggle };
        this.setExpandedGripperService?.callService(
            request,
            (response: boolean) => {
                response
                    ? console.log(
                        "Successfully set expanded gripper to",
                        toggle
                    )
                    : console.log("Failed to set expanded gripper to", toggle);
            }
        );
    }

    /**
     * Set the software runstop state. If enabled (toggle=true), stops all
     * active execution on the robot.
     *
     * @param toggle True to engage runstop, false to release.
     */
    setRunStop(toggle: boolean) {
        if (!this.setRunStopService) {
            console.error("setRunStopService is undefined");
            return;
        }
        if (toggle) {
            this.stopExecution(true);
            this.toggleBaseOnlyCollision(true);
        }
        var request = { data: toggle };
        console.log(`Calling /runstop_the_robot with data=${toggle}`);
        this.setRunStopService.callService(
            request,
            (response: { success?: boolean; message?: string }) => {
                console.log("setRunStop service response:", response);
            },
            (error: any) => {
                console.error("setRunStop service call failed:", error);
            }
        );
    }

    toggleBaseOnlyCollision(bool: boolean) {
        console.log("toggleBaseOnlyCollision called with value:", bool);
        var request = { data: bool };
        this.toggleBaseOnlyCollisionService?.callService(
            request,
            (response: boolean) => {
                response
                    ? console.log(
                        "Successfully toggled base only collision to",
                        bool
                    )
                    : console.log("Failed to toggle base only collision to", bool);
            }
        );
    }

    private handleMoveBaseResult(goalState: ActionState) {
        if (goalState.state === "Navigation executing!") {
            this.toggleBaseOnlyCollision(false);
        } else if (
            goalState.state === "Navigation succeeded!" ||
            goalState.state === "Navigation canceled!" ||
            goalState.state === "Navigation failed!"
        ) {
            console.log(`Navigation finished with state: ${goalState.state}. Restoring base-only collision.`);
            this.toggleBaseOnlyCollision(true);
        }

        if (this.moveBaseResultCallback) {
            this.moveBaseResultCallback(goalState);
        }
    }

    /**
     * In navigation mode, you can send position commands to the arm and
     * velocity commands to the base.
     */
    switchToNavigationMode(): Promise<void> {
        return new Promise((resolve) => {
            if (this.isRunStopped || robotMode === ("runstopped" as any)) {
                console.warn("Cannot switch mode while robot is runstopped");
                resolve();
                return;
            }
            if (robotMode === "navigation") {
                resolve();
                return;
            }
            this.modeParam.set("navigation", () => {
                robotMode = "navigation";
                console.log("Switched to navigation mode");
                resolve();
            });
        })
    }

    /**
     * In position mode, you can send position commands to the arm and
     * position commands to the base.
     */
    switchToPositionMode = (): Promise<void> => {
        return new Promise((resolve) => {
            if (this.isRunStopped || robotMode === ("runstopped" as any)) {
                console.warn("Cannot switch mode while robot is runstopped");
                resolve();
                return;
            }
            if (robotMode === "position") {
                resolve();
                return;
            }
            this.modeParam.set("position", () => {
                robotMode = "position";
                console.log("Switched to position mode");
                resolve();
            });
        });
    };

    /**
     * In velocity mode, you can send velocity commands to the arm and base.
     */
    switchToVelocityMode = (): Promise<void> => {
        return new Promise((resolve) => {
            if (this.isRunStopped || robotMode === ("runstopped" as any)) {
                console.warn("Cannot switch mode while robot is runstopped");
                resolve();
                return;
            }
            if (robotMode === "velocity") {
                resolve();
                return;
            }
            this.modeParam.set("velocity", () => {
                robotMode = "velocity";
                console.log("Switched to velocity mode");
                resolve();
            });
        });
    };

    /**
     * Ask the robot to home itself.
     */
    homeTheRobot() {
        if (this.isDrinkLocked) {
            console.warn("Ignoring homeTheRobot while DrinkLock is enabled");
            return;
        }
        var request = {};
        this.homeTheRobotService!.callService(request, () => {
            console.log("Homing complete");
        });
    }

    /**
     * Ask the robot to seed its localization via /seed_localization (std_srvs/Trigger).
     */
    seedLocalization(
        resultCallback?: (result: { success: boolean; message: string }) => void
    ) {
        var request = {};
        this.seedLocalizationService!.callService(
            request,
            (response: { success: boolean; message: string }) => {
                console.log("Seed localization complete", response);
                resultCallback?.(response);
            }
        );
    }

    /** Call /static_global_localization/localize; reports UNAVAILABLE if it is missing. */
    globalLocalize(
        resultCallback: (result: { success: boolean; message: string }) => void
    ) {
        if (!this.globalLocalizationService) {
            resultCallback({ success: false, message: "UNAVAILABLE: service not created" });
            return;
        }
        this.globalLocalizationService.callService(
            {},
            (response: { success: boolean; message: string }) => {
                console.log("Global localization result", response);
                resultCallback(response);
            },
            (error: string) => {
                console.warn("Global localization call failed", error);
                resultCallback({ success: false, message: `UNAVAILABLE: ${error}` });
            }
        );
    }

    /**
     * Seed localization with an operator-chosen map-frame pose by publishing
     * to /initialpose.
     */
    setInitialPose(pose: ROSPose) {
        if (!this.initialPoseTopic) {
            console.warn("setInitialPose: /initialpose publisher not ready");
            return;
        }
        const covariance = new Array(36).fill(0);
        covariance[0] = 0.05;
        covariance[7] = 0.05;
        covariance[35] = 0.03;
        const nowMs = Date.now();
        this.initialPoseTopic.publish({
            header: {
                frame_id: "map",
                stamp: {
                    sec: Math.floor(nowMs / 1000),
                    nanosec: (nowMs % 1000) * 1e6,
                },
            },
            pose: {
                pose: {
                    position: { x: pose.position.x, y: pose.position.y, z: 0 },
                    orientation: pose.orientation,
                },
                covariance,
            },
        });
        console.log("Published /initialpose", pose);
    }

    /**
     * Dock the robot via /dock_robot (nav2_msgs/action/DockRobot).
     *
     * Switches to navigation mode first. Given a staging pose, the docking
     * server drives there with Nav2, looks for the dock as it gets close, then
     * lines up and docks. Without one, or when Nav2 isn't up to drive there, the
     * robot only docks if it can already see the dock. Progress is followed on
     * /dock_robot/_action/status.
     *
     * Args:
     *     stagingPose: Where to drive before docking, in map coordinates,
     *         e.g. a saved "Dock" location. Leave out to dock from here.
     *         Ignored when Nav2 isn't up.
     *
     * Returns:
     *     Promise resolving once the docking goal has been dispatched or rejected.
     */
    async executeAutoDock(stagingPose?: ROSPose): Promise<void> {
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            console.warn("Ignoring executeAutoDock while robot is runstopped");
            this.autoDockResultCallback?.({
                state: "aborted",
                alert_type: "error",
            });
            return;
        }
        if (!this.dockRobotClient) {
            this.autoDockResultCallback?.({
                state: "aborted",
                alert_type: "error",
            });
            return;
        }

        await this.switchToNavigationMode();
        // Wait for old navigation to be canceled. The docking server may start its
        // own drive right away, and a late cancel would stop that one instead.
        await this.cancelNavigationAndWait();
        const isNavUp = await this.isNavigationActive();
        if (!isNavUp && stagingPose) {
            console.log("Nav2 is not up: docking without the saved location");
            stagingPose = undefined;
        }
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            this.autoDockResultCallback?.({
                state: "aborted",
                alert_type: "error",
            });
            return;
        }

        // Stop other motion without sending an async cancelAllGoals to /dock_robot
        // right before sendGoal; docking_server.py preempts any incumbent goal.
        this.stopTrajectoryClient();
        const zeroTwist = {
            linear: { x: 0, y: 0, z: 0 },
            angular: { x: 0, y: 0, z: 0 },
        };
        this.cmdVelTopic?.publish(zeroTwist);
        this.eeCmdVelTopic?.publish(zeroTwist);

        const goal = {
            use_dock_id: false,
            dock_id: "",
            dock_type: "stretch4_dock",
            ...(stagingPose
                ? {
                      dock_pose: {
                          header: { frame_id: "map" },
                          pose: stagingPose,
                      },
                      max_staging_time: DOCK_STAGING_TIMEOUT_S,
                      navigate_to_staging_pose: true,
                  }
                : {
                      max_staging_time: 0.0,
                      navigate_to_staging_pose: false,
                  }),
        };

        const sessionEpoch = ++this.dockRobotSessionEpoch;
        this.dockRobotStatusWatching = true;
        this.dockRobotStatusSeenActive = false;
        this.dockRobotStatusLastEmitted = undefined;
        this.dockRobotTerminalBaseline = undefined;

        this.dockRobotProgress = DOCK_PROGRESS_TEXT[0];
        this.autoDockResultCallback?.({
            state: this.dockRobotProgress,
            alert_type: "info",
        });

        this.dockRobotGoalID = this.dockRobotClient.sendGoal(
            goal,
            (result: {
                success?: boolean;
                error_code?: number;
                error_msg?: string;
            }) => {
                console.log("AutoDock result:", result);
                if (
                    sessionEpoch !== this.dockRobotSessionEpoch ||
                    this.dockRobotStatusLastEmitted !== undefined
                ) {
                    return;
                }
                const ok = Boolean(result?.success);
                this.dockRobotStatusLastEmitted = ok
                    ? GoalStatus.STATUS_SUCCEEDED
                    : GoalStatus.STATUS_ABORTED;
                this.autoDockResultCallback?.({
                    state: ok ? "succeeded" : "aborted",
                    alert_type: ok ? "success" : "error",
                });
            },
            (feedback: { state?: number }) => {
                console.log("AutoDock feedback:", feedback);
                // Late feedback from a finished goal must not bring Stop back.
                if (
                    sessionEpoch !== this.dockRobotSessionEpoch ||
                    this.dockRobotGoalID === undefined
                ) {
                    return;
                }
                this.dockRobotStatusSeenActive = true;
                const progress = DOCK_PROGRESS_TEXT[Number(feedback?.state)];
                if (progress && progress !== this.dockRobotProgress) {
                    this.dockRobotProgress = progress;
                    this.autoDockResultCallback?.({
                        state: progress,
                        alert_type: "info",
                    });
                }
            },
            (error: string) => {
                console.warn("AutoDock failed/canceled:", error);
                if (sessionEpoch !== this.dockRobotSessionEpoch) {
                    return;
                }
                if (DOCK_NOT_DETECTED_ERROR.test(String(error))) {
                    this.dockRobotStatusLastEmitted = GoalStatus.STATUS_ABORTED;
                    this.autoDockResultCallback?.({
                        state:
                            isNavUp && !stagingPose
                                ? "can't find the dock, no dock location saved"
                                : "can't find the dock",
                        alert_type: "error",
                    });
                    return;
                }
                if (this.dockRobotStatusLastEmitted !== undefined) {
                    return;
                }
                this.dockRobotStatusLastEmitted = GoalStatus.STATUS_ABORTED;
                this.autoDockResultCallback?.({
                    state: "aborted",
                    alert_type: "error",
                });
            },
        );
    }

    /**
     * Request cancellation of any active autonomous docking goal on /dock_robot.
     *
     * Terminal state is emitted by /dock_robot/_action/status once the server
     * finishes unwinding any in-flight stowing or seating routine.
     *
     * Returns:
     *     None.
     */
    stopDockRobotClient(): void {
        if (
            !this.dockRobotClient ||
            (this.dockRobotGoalID === undefined && !this.dockRobotStatusWatching)
        ) {
            return;
        }
        try {
            this.dockRobotClient.cancelAllGoals();
        } catch (e) {
            console.warn("Error calling cancelAllGoals on dockRobotClient:", e);
        }
        if (this.dockRobotGoalID) {
            this.dockRobotClient.cancelGoal(this.dockRobotGoalID);
        }
    }

    /**
     * Undock the robot via /undock_robot (nav2_msgs/action/UndockRobot).
     *
     * Switches to navigation mode first. The undocking server checks that the
     * robot's right side is clear before moving off the dock, and refuses if
     * it isn't.
     *
     * Returns:
     *     Promise that resolves once the undock finishes, fails or is refused.
     */
    async executeUndock(): Promise<void> {
        const abort = () =>
            this.undockResultCallback?.({
                state: "aborted",
                alert_type: "error",
            });
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            console.warn("Ignoring executeUndock while robot is runstopped");
            abort();
            return;
        }
        if (!this.undockRobotClient) {
            abort();
            return;
        }

        await this.switchToNavigationMode();
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            abort();
            return;
        }

        this.stopTrajectoryClient();
        this.stopMoveBaseClient();
        this.stopDockRobotClient();

        this.undockResultCallback?.({
            state: "undocking",
            alert_type: "info",
        });

        const outcome = await this.sendUndockGoal();
        if (outcome === "aborted") {
            abort();
            return;
        }
        this.undockResultCallback?.({
            state: outcome,
            alert_type: outcome === "succeeded" ? "success" : "warning",
        });
    }

    /**
     * Send the undock goal and wait for it to finish. Other motion must already
     * be stopped and the robot in navigation mode.
     *
     * Returns:
     *     Promise with how the undock ended.
     */
    private sendUndockGoal(): Promise<"succeeded" | "canceled" | "aborted"> {
        return new Promise((resolve) => {
            if (!this.undockRobotClient) {
                resolve("aborted");
                return;
            }
            let goalID: string | undefined;
            const finish = (outcome: "succeeded" | "canceled" | "aborted") => {
                // Leave a newer undock's ID alone, or Stop couldn't cancel it.
                if (this.undockRobotGoalID === goalID) {
                    this.undockRobotGoalID = undefined;
                }
                resolve(outcome);
            };
            // max_undocking_time 0 means the server picks how far to move.
            goalID = this.undockRobotClient.sendGoal(
                { dock_type: "stretch4_dock", max_undocking_time: 0.0 },
                (result: { success?: boolean }) => {
                    console.log("Undock result:", result);
                    finish(result?.success ? "succeeded" : "aborted");
                },
                (feedback: unknown) => {
                    console.log("Undock feedback:", feedback);
                },
                (error: string) => {
                    console.warn("Undock failed/canceled:", error);
                    finish(
                        String(error).includes("Action was canceled")
                            ? "canceled"
                            : "aborted",
                    );
                },
            );
            this.undockRobotGoalID = goalID;
        });
    }

    /**
     * Cancel the undock in progress, if there is one.
     *
     * Returns:
     *     None.
     */
    stopUndockRobotClient(): void {
        if (!this.undockRobotClient || this.undockRobotGoalID === undefined) {
            return;
        }
        try {
            this.undockRobotClient.cancelGoal(this.undockRobotGoalID);
        } catch (e) {
            console.warn("Error canceling undock goal:", e);
        }
    }

    /**
     * Move the gripper in front of the object at a point of a camera stream.
     *
     * Looks up the 3D point there, then sends it to stretch_grasp's pre-grasp server.
     *
     * Args:
     *     camera: The stream that was clicked.
     *     point: Where, as fractions of the stream's width and height.
     *     speeds: How fast to move.
     *     confirmed: Go even if the point is inaccurate.
     */
    async executePregrasp(
        camera: PregraspCamera,
        point: ImagePoint,
        speeds: PregraspSpeeds,
        confirmed: boolean,
    ): Promise<void> {
        this.stopPregrasp();
        const session = Symbol("pregrasp");
        const report = (state: string, alert_type: string) => {
            // A stopped or replaced pre-grasp has nothing more to say.
            if (this.pregraspSession !== session) return;
            if (alert_type !== "info") {
                this.pregraspSession = undefined;
                this.pregraspGoalID = undefined;
            }
            this.pregraspResultCallback?.({ state, alert_type });
        };
        this.pregraspSession = session;

        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            report("the robot is run-stopped", "error");
            return;
        }
        if (!this.pregraspClient || !this.pixelToPointService) {
            report("not available on this robot", "error");
            return;
        }

        let source = "gripper";
        let pixel: ImagePoint | undefined = point;
        if (camera === "overhead") {
            if (!this.overheadView) {
                report("waiting for the camera, try again", "error");
                return;
            }
            source = `head_${this.overheadView.camera}`;
            pixel = overheadPointToCamera(point, this.overheadView);
        }
        if (!pixel) {
            report("there is no image at that point", "error");
            return;
        }

        report("looking at the object", "info");
        this.stopTrajectoryClient();
        this.stopMoveBaseClient();
        this.stopDockRobotClient();
        this.stopUndockRobotClient();
        // The server needs this mode. Switching here, not just there, lets the next
        // jog know that it has to switch back.
        await this.switchToNavigationMode();

        this.pixelToPointService.callService(
            { camera: source, ...pixel, normalized: true },
            (response: any) => {
                if (this.pregraspSession !== session) return;
                if (!response.success) {
                    report(response.message, "error");
                    return;
                }
                if (response.error > MAX_PICK_ERROR && !confirmed) {
                    report(
                        `only ${describeEstimate(response)} there. Move closer`,
                        "error",
                    );
                    return;
                }
                this.sendPregraspGoal(
                    response.point,
                    speeds,
                    // Keep the accuracy in sight while the robot moves.
                    (state, alert_type) =>
                        report(
                            alert_type === "info"
                                ? `${state} (${describeError(response.error)})`
                                : state,
                            alert_type,
                        ),
                );
            },
            (error: string) => {
                console.warn("Looking up the clicked point failed:", error);
                report("not running on this robot", "error");
            },
        );
    }

    /**
     * Get the depth of a camera stream, to show where objects can be picked.
     *
     * Args:
     *     camera: The stream.
     *     callback: Called with the depth, or with why there is none. Not called if the
     *         last one asked for is still to come.
     */
    getPregraspDepth(
        camera: PregraspCamera,
        callback: (result: PickDepth | string) => void,
    ): void {
        const now = Date.now();
        const last = this.depthMapRequests.get(camera);
        if (last !== undefined && now - last < DEPTH_MAP_TIMEOUT_MS) return;
        const view = camera === "overhead" ? this.overheadView : undefined;
        if (!this.depthMapService || (camera === "overhead" && !view)) {
            callback("waiting for the camera");
            return;
        }
        this.depthMapRequests.set(camera, now);
        const columns = DEPTH_MAP_COLUMNS;
        const rows = DEPTH_MAP_ROWS;
        this.depthMapService.callService(
            { camera: view ? `head_${view.camera}` : "gripper", columns, rows },
            (response: any) => {
                this.depthMapRequests.delete(camera);
                // rosbridge sends uint8[] as base64.
                const { distance, error } = response;
                callback(
                    response.success
                        ? { view, columns, rows, distance, error }
                        : response.message,
                );
            },
            (error: string) => {
                this.depthMapRequests.delete(camera);
                console.warn("Getting the depth map failed:", error);
                callback("not running on this robot");
            },
        );
    }

    /** Send a 3D point (geometry_msgs/PointStamped) to the pre-grasp server. */
    private sendPregraspGoal(
        target: unknown,
        speeds: PregraspSpeeds,
        report: (state: string, alert_type: string) => void,
    ): void {
        // Whether to use Nav2 and obstacle avoidance is left to the server's parameters.
        this.pregraspGoalID = this.pregraspClient!.sendGoal(
            {
                target,
                linear_speed: speeds.linear,
                turn_speed: speeds.turn,
                wrist_speed: speeds.wrist,
            },
            (result: any) => report(result.message, "success"),
            (feedback: any) => report(feedback.stage, "info"),
            (error: string) => {
                console.warn("Pre-grasp failed/canceled:", error);
                const text = String(error);
                if (text.includes("Action was canceled")) {
                    report("canceled", "warning");
                    return;
                }
                // An aborted goal's error ends with its result, as JSON.
                let message = "failed";
                try {
                    message =
                        JSON.parse(text.slice(text.indexOf("{"))).message ||
                        message;
                } catch {
                    if (text.includes("rejected")) {
                        message = "already moving to an object";
                    }
                }
                report(message, "error");
            },
        );
    }

    /** Stop moving to an object, if the robot is. */
    stopPregrasp(): void {
        if (!this.pregraspSession) return;
        if (this.pregraspGoalID !== undefined) {
            this.pregraspClient?.cancelGoal(this.pregraspGoalID);
        }
        this.pregraspSession = undefined;
        this.pregraspGoalID = undefined;
        this.pregraspResultCallback?.({
            state: "canceled",
            alert_type: "warning",
        });
    }

    /**
     * Ask the robot to shut down via /system/shutdown (std_srvs/Trigger).
     */
    shutdown(
        resultCallback?: (result: { success: boolean; message: string }) => void
    ) {
        var request = {};
        this.shutdownService!.callService(
            request,
            (response: { success: boolean; message: string }) => {
                console.log("Shutdown complete", response);
                resultCallback?.(response);
            }
        );
    }

    /**
     * Publishes a planar velocity twist command to the base velocity topic.
     *
     * Args:
     *     props: Linear X/Y and angular Z velocity targets.
     */
    executeBaseVelocity = async (props: {
        linVelX: number;
        linVelY: number;
        angVel: number;
    }): Promise<void> => {
        const isZeroStop =
            props.linVelX === 0 && props.linVelY === 0 && props.angVel === 0;
        if (isZeroStop) {
            if (this.pilotDrive?.source === "base") this.pilotDrive = undefined;
            this.setCollisionMonitorFeedback("clear");
            if (!this.cmdVelTopic) return;
            this.cmdVelTopic.publish({
                linear: { x: 0, y: 0, z: 0 },
                angular: { x: 0, y: 0, z: 0 },
            });
            return;
        }
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            console.warn("Ignoring executeBaseVelocity while robot is runstopped");
            return;
        }
        await this.switchToVelocityMode();
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            return;
        }
        this.stopExecution();
        let twist = {
            linear: {
                x: props.linVelX,
                y: props.linVelY,
                z: 0,
            },
            angular: {
                x: 0,
                y: 0,
                z: props.angVel,
            },
        };

        if (!this.cmdVelTopic) throw "cmdVelTopic is undefined";
        console.log("Publishing base velocity twist message");
        this.cmdVelTopic.publish(twist);

        // The operator resends the same command every 25 ms while driving; only a new
        // command restarts the settle time in onCmdVelOutput.
        const key = `${props.linVelX},${props.linVelY},${props.angVel}`;
        if (this.pilotDrive?.key !== key || this.pilotDrive.source !== "base") {
            this.pilotDrive = { key, startedAt: Date.now(), source: "base" };
        }
    };

    /**
     * Watch what actually reaches the base so the operator can see when the collision
     * monitor holds back a drive command.
     */
    subscribeToCollisionMonitorFeedback() {
        const monitorState = new Topic({
            ros: this.ros,
            name: "/collision_monitor_state",
            messageType: "nav2_msgs/CollisionMonitorState",
        });
        this.subscriptions.push(monitorState);
        monitorState.subscribe((message: Message) => {
            this.collisionMonitorAction =
                (message as { action_type?: number }).action_type ?? 0;
        });
    }

    /**
     * Subscribe to the collision monitor's output, which it names in cmd_vel_out_topic.
     * Called when the monitor becomes active.
     */
    private subscribeToCollisionMonitorOutput() {
        this.collisionMonitorGetParametersService?.callService(
            { names: ["cmd_vel_out_topic"] },
            (response: {
                values?: { type?: number; string_value?: string }[];
            }) => {
                const value = response?.values?.[0];
                if (value?.type !== PARAMETER_STRING || !value.string_value)
                    return;
                // The monitor may have stopped while this call was in flight.
                if (!this.collisionMonitorActive) return;
                const name = value.string_value.startsWith("/")
                    ? value.string_value
                    : `/${value.string_value}`;
                this.unsubscribeFromCollisionMonitorOutput();
                this.collisionMonitorOutputTopic = new Topic({
                    ros: this.ros,
                    name,
                    messageType: "geometry_msgs/Twist",
                    throttle_rate: 100,
                    queue_length: 1,
                });
                this.collisionMonitorOutputTopic.subscribe((message: Message) =>
                    this.onCmdVelOutput(message as unknown as ROSTwist)
                );
            },
            (error: string) => {
                console.warn(
                    "Could not read collision monitor output topic:",
                    error
                );
            }
        );
    }

    private unsubscribeFromCollisionMonitorOutput() {
        this.collisionMonitorOutputTopic?.unsubscribe();
        this.collisionMonitorOutputTopic = undefined;
    }

    /**
     * Classify the base's executed velocity against the operator's drive command.
     *
     * Blocked: the command is non-zero but the base got zero.
     * Slowed: the base is moving and the monitor reports it is acting; a smaller speed
     * alone could be the velocity limiter, so it needs the monitor's state to count.
     *
     * Args:
     *     output: A /cmd_vel message.
     */
    private onCmdVelOutput(output: ROSTwist) {
        const drive = this.pilotDrive;
        // Skip output that may still answer the previous command.
        const SETTLE_MS = 100;
        if (!drive || Date.now() - drive.startedAt < SETTLE_MS) return;
        if (!this.collisionAvoidanceEnabled || !this.collisionMonitorActive) {
            this.setCollisionMonitorFeedback("clear");
            return;
        }
        const EPSILON = 1e-4;
        const isMoving =
            Math.abs(output?.linear?.x ?? 0) > EPSILON ||
            Math.abs(output?.linear?.y ?? 0) > EPSILON ||
            Math.abs(output?.angular?.z ?? 0) > EPSILON;
        // nav2_msgs/CollisionMonitorState: DO_NOTHING = 0
        const DO_NOTHING = 0;
        const monitorActing = this.collisionMonitorAction !== DO_NOTHING;
        // Task-space motion does not always command the base. Zero output with
        // the monitor idle is not a block; base drive still treats zero as blocked.
        if (drive.source === "task") {
            if (!isMoving && monitorActing) {
                this.setCollisionMonitorFeedback("blocked");
            } else if (isMoving && monitorActing) {
                this.setCollisionMonitorFeedback("slowed");
            } else {
                this.setCollisionMonitorFeedback("clear");
            }
            return;
        }
        if (!isMoving) {
            this.setCollisionMonitorFeedback("blocked");
        } else if (monitorActing) {
            this.setCollisionMonitorFeedback("slowed");
        } else {
            this.setCollisionMonitorFeedback("clear");
        }
    }

    private setCollisionMonitorFeedback(status: CollisionMonitorFeedback) {
        if (status === this.collisionMonitorFeedback) return;
        this.collisionMonitorFeedback = status;
        this.collisionMonitorFeedbackCallback?.(status);
    }

    /**
     * Publishes a linear velocity command in end-effector task space.
     *
     * Args:
     *     linear_X: Forward velocity component in m/s.
     *     linear_Y: Lateral velocity component in m/s.
     *     linear_Z: Vertical velocity component in m/s.
     */
    async setTaskSpaceVelocity(linear_X: number, linear_Y: number, linear_Z: number) {
        const isZeroStop =
            linear_X === 0 && linear_Y === 0 && linear_Z === 0;
        if (isZeroStop) {
            if (this.pilotDrive?.source === "task") {
                this.pilotDrive = undefined;
                this.setCollisionMonitorFeedback("clear");
            }
            if (!this.eeCmdVelTopic) return;
            this.eeCmdVelTopic.publish({
                linear: { x: 0, y: 0, z: 0 },
                angular: { x: 0, y: 0, z: 0 },
            });
            return;
        }
        if (this.isDrinkLocked) {
            console.warn("Ignoring setTaskSpaceVelocity while DrinkLock is enabled");
            return;
        }
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            console.warn("Ignoring setTaskSpaceVelocity while robot is runstopped");
            return;
        }
        await this.switchToVelocityMode();
        if (this.isDrinkLocked || this.isRunStopped || robotMode === ("runstopped" as any)) {
            return;
        }
        this.stopExecution();
        const twist = {
            linear: {
                x: linear_X,
                y: linear_Y,
                z: linear_Z,
            },
            angular: {
                x: 0,
                y: 0,
                z: 0,
            },
        };
        if (!this.eeCmdVelTopic) throw "eeCmdVelTopic is undefined";
        this.eeCmdVelTopic.publish(twist);
        const key = `${linear_X},${linear_Y},${linear_Z}`;
        if (this.pilotDrive?.key !== key || this.pilotDrive.source !== "task") {
            this.pilotDrive = { key, startedAt: Date.now(), source: "task" };
        }
    }

    /**
     * Publishes a single-joint velocity command with a short heartbeat duration.
     *
     * Args:
     *     jointName: Target joint identifier.
     *     velocity: Commanded joint velocity in rad/s or m/s.
     */
    async setJointVelocity(jointName: ValidJoints, velocity: number) {
        if (velocity === 0) {
            if (!this.jointVelTopic) return;
            this.jointVelTopic.publish({
                joint_names: [jointName],
                velocities: [0],
                duration: JOINT_VELOCITY_HEARTBEAT_MS / 1000,
            });
            return;
        }
        if (this.isDrinkLocked && isDrinkLockBlockedJoint(jointName)) {
            console.warn(`Ignoring setJointVelocity for ${jointName} while DrinkLock is enabled`);
            return;
        }
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            console.warn("Ignoring setJointVelocity while robot is runstopped");
            return;
        }
        await this.switchToVelocityMode();
        if (
            (this.isDrinkLocked && isDrinkLockBlockedJoint(jointName)) ||
            this.isRunStopped ||
            robotMode === ("runstopped" as any)
        ) {
            return;
        }
        this.stopExecution();
        let jointVelocities = {
            joint_names: [jointName],
            velocities: [velocity],
            duration: JOINT_VELOCITY_HEARTBEAT_MS / 1000
        };
        if (!this.jointVelTopic) throw "jointVelTopic is undefined";
        this.jointVelTopic.publish(jointVelocities);
    }

    makeIncrementalMoveGoal(
        jointName: ValidJoints,
        jointValueInc: number
    ): Goal | undefined {
        if (!this.jointState) throw "jointState is undefined";
        let newJointValue = this.getJointValue(jointName);
        // Paper over Hello's fake joints
        if (
            jointName === "translate_mobile_base" ||
            jointName === "rotate_mobile_base"
        ) {
            // These imaginary joints are floating, always have 0 as their reference
            newJointValue = 0;
        }

        // let collision = this.inCollision({
        //     jointStateMessage: this.jointState,
        //     jointName: jointName,
        // });
        // let collisionIndex = jointValueInc <= 0 ? 0 : 1;
        // if (jointName === "wrist_yaw_joint") {
        //     collisionIndex = jointValueInc <= 0 ? 1 : 0;
        // }
        // Negative joint increment is for lower/retract/wrist out
        // Positive joint increment is for lift/extend/wrist in
        // let index = jointValueInc <= 0 ? 0 : 1;
        // If request to move the joint in the direction of collision, cancel movement
        // if (collision[collisionIndex]) return;

        newJointValue = newJointValue + jointValueInc;

        // Make sure new joint value is within limits
        // if (jointName in this.jointLimits) {
        //     let inLimits = this.inJointLimitsHelper(newJointValue, jointName);
        //     if (!inLimits) throw "invalid joint name";
        //     // console.log(newJointValue, this.jointLimits[jointName]![index], inLimits[index])
        //     if (!inLimits[index])
        //         newJointValue = this.jointLimits[jointName]![index];
        // }

        let pose = { [jointName]: newJointValue };
        if (!this.trajectoryClient) throw "trajectoryClient is undefined";
        return this.makePoseGoal(pose);
    }

    makeMoveBaseGoal(pose: ROSPose) {
        if (!this.moveBaseClient) throw "moveBaseClient is undefined";

        let newGoal = {
            pose: {
                header: {
                    frame_id: "map",
                },
                pose: pose,
            },
        };

        return newGoal;
    }


    makePoseGoal(pose: RobotPose, minDuration: number = 0.5) {
        const safePose = this.isDrinkLocked ? filterPoseForDrinkLock(pose) : pose;
        const allJointNames = Object.keys(safePose) as ValidJoints[];
        if (allJointNames.length === 0) throw new Error("Pose object cannot be empty");

        let maxDuration = minDuration;
        const jointNames: ValidJoints[] = [];
        const jointPositions: number[] = [];

        for (let key in safePose) {
            const jointName = key as ValidJoints;
            let targetPos = safePose[jointName]!;

            try {
                const currentPos = this.getJointValue(jointName);
                if (currentPos !== undefined && !isNaN(currentPos)) {
                    const distance = Math.abs(targetPos - currentPos);
                    const velocityLimit = getPlaybackJointVelocity(jointName);

                    if (velocityLimit > 0) {
                        const jointDuration = distance / velocityLimit;
                        if (!isNaN(jointDuration) && jointDuration > maxDuration) {
                            maxDuration = jointDuration;
                        }
                    }
                }
            } catch (e) {
                console.warn(`Could not compute dynamic duration for ${jointName}:`, e);
            }
            let targetJointName: ValidJoints = jointName;
            if (jointName === "gripper_joint") {
                if (this.jointState?.name?.includes("stretch_gripper_joint" as ValidJoints)) {
                    targetJointName = "stretch_gripper_joint" as ValidJoints;
                } else if (this.jointState?.name?.includes("gripper_aperture" as ValidJoints)) {
                    targetJointName = "gripper_aperture" as ValidJoints;
                }
            }
            jointNames.push(targetJointName);
            jointPositions.push(targetPos);
        }

        if (jointNames.length === 0) {
            // Defensive fallback: if all joints are skipped, include the first one to avoid empty goal errors
            const firstKey = Object.keys(safePose)[0] as ValidJoints;
            jointNames.push(firstKey);
            jointPositions.push(safePose[firstKey]!);
        }

        // Safe nanosecond calculation
        let secs = Math.floor(maxDuration);
        let nsecs = Math.round((maxDuration - secs) * 1e9);
        if (nsecs >= 1e9) {
            secs += 1;
            nsecs = 0;
        }

        console.log("Calculated synchronized trajectory duration:", maxDuration, "secs:", secs, "nsecs:", nsecs);

        if (!this.trajectoryClient) throw new Error("trajectoryClient is undefined");

        const playbackVelocities = getPlaybackJointVelocities(jointNames);

        return {
            trajectory: {
                header: {
                    stamp: { secs: 0, nsecs: 0 }, // Execute immediately
                },
                joint_names: jointNames,
                points: [
                    {
                        positions: jointPositions,
                        velocities: playbackVelocities,
                        time_from_start: {
                            sec: secs,
                            nanosec: nsecs,
                            secs: secs,
                            nsecs: nsecs,
                        },
                    },
                ],
            },
        };
    }

    makePoseGoals(poses: RobotPose[], minSegmentDuration: number = 0.5) {
        const safePoses = this.isDrinkLocked
            ? filterPosesForDrinkLock(poses)
            : poses;
        if (!safePoses || safePoses.length === 0) {
            throw new Error("Poses array cannot be empty");
        }

        // Standardize joint list using the union of keys or the first pose's keys
        const jointNames = Object.keys(safePoses[0]) as ValidJoints[];
        const points: any[] = [];
        let cumulativeTime = 0.0;

        // keep track of cumulative duration for timestamps for each point
        safePoses.forEach((pose, index) => {
            let segmentDuration = minSegmentDuration;
            const jointPositions: number[] = [];

            jointNames.forEach((name) => {
                if (index === 0) {
                    // First pose: evaluate vs. live state
                    const currentPos = this.getJointValue(name);
                    const targetPos = pose[name] !== undefined ? pose[name]! : currentPos;
                    jointPositions.push(targetPos);

                    if (targetPos !== undefined && currentPos !== undefined && !isNaN(currentPos)) {
                        const distance = Math.abs(targetPos - currentPos);
                        const velocityLimit = getPlaybackJointVelocity(name);
                        if (velocityLimit > 0) {
                            segmentDuration = Math.max(segmentDuration, distance / velocityLimit);
                        }
                    }
                } else {
                    // Subsequent poses: evaluate vs. previous point's recorded target position
                    const prevPos = points[index - 1].positions[jointNames.indexOf(name)];
                    const targetPos = pose[name] !== undefined ? pose[name]! : prevPos;
                    jointPositions.push(targetPos);

                    if (targetPos !== undefined && prevPos !== undefined) {
                        const distance = Math.abs(targetPos - prevPos);
                        const velocityLimit = getPlaybackJointVelocity(name);
                        if (velocityLimit > 0) {
                            segmentDuration = Math.max(segmentDuration, distance / velocityLimit);
                        }
                    }
                }
            });

            cumulativeTime += segmentDuration;

            // Safe nanosecond calculation
            let secs = Math.floor(cumulativeTime);
            let nsecs = Math.round((cumulativeTime - secs) * 1e9);
            if (nsecs >= 1e9) {
                secs += 1;
                nsecs = 0;
            }

            const jointVelocities = getPlaybackJointVelocities(jointNames);

            points.push({
                positions: jointPositions,
                velocities: jointVelocities,
                time_from_start: {
                    sec: secs,
                    nanosec: nsecs,
                    secs: secs,
                    nsecs: nsecs,
                },
            });
        });

        if (!this.trajectoryClient) throw new Error("trajectoryClient is undefined");

        return {
            trajectory: {
                header: {
                    stamp: { secs: 0, nsecs: 0 },
                },
                joint_names: jointNames,
                points: points,
            },
        };
    }

    isAlreadyAtPose(pose: RobotPose, tolerance: number = 0.01): boolean {
        if (!this.jointState) {
            console.log("isAlreadyAtPose: No jointState received yet.");
            return false;
        }
        console.log("Checking if robot is already at pose. Target vs Current:");
        for (let key in pose) {
            const jointName = key as ValidJoints;
            const targetPos = pose[jointName];
            if (targetPos !== undefined) {
                try {
                    const currentPos = this.getJointValue(jointName);
                    if (currentPos === undefined || isNaN(currentPos)) {
                        console.log(`isAlreadyAtPose: Joint ${jointName} has invalid current position:`, currentPos);
                        return false;
                    }
                    const diff = Math.abs(targetPos - currentPos);
                    console.log(`- ${jointName}: Target=${targetPos.toFixed(4)}, Current=${currentPos.toFixed(4)}, Diff=${diff.toFixed(4)} (Tol=${tolerance})`);
                    if (diff > tolerance) {
                        console.log(`isAlreadyAtPose: Joint ${jointName} exceeds tolerance.`);
                        return false;
                    }
                } catch (e) {
                    console.log(`isAlreadyAtPose: Exception querying joint ${jointName}:`, e);
                    return false;
                }
            }
        }
        console.log("isAlreadyAtPose: All joints within tolerance. Already at pose!");
        return true;
    }

    /**
     * Executes a single pose goal by switching to navigation mode and sending
     * the trajectory goal to the ROS action server.
     *
     * Args:
     *     pose: The target RobotPose to move joints toward.
     *
     * Returns:
     *     A promise resolving when execution has been dispatched.
     */
    async executePoseGoal(pose: RobotPose): Promise<void> {
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            console.warn("Ignoring executePoseGoal while robot is runstopped");
            if (this.playbackPosesResultCallback) {
                this.playbackPosesResultCallback({
                    state: MovementState.Cancel,
                    alert_type: "error",
                });
            }
            return;
        }
        const stopSeq = this.trajectoryStopSeq;
        await this.switchToNavigationMode();
        if (this.trajectoryStopSeq !== stopSeq || this.isRunStopped || robotMode === ("runstopped" as any)) {
            console.warn("Ignoring executePoseGoal while robot is stopped/runstopped (after switch mode)");
            if (this.playbackPosesResultCallback) {
                this.playbackPosesResultCallback({
                    state: MovementState.Cancel,
                    alert_type: "error",
                });
            }
            return;
        }

        const effectivePose = this.isDrinkLocked
            ? filterPoseForDrinkLock(pose)
            : pose;
        if (Object.keys(effectivePose).length === 0) {
            console.warn("DrinkLock active: skipping executePoseGoal with only wrist/gripper joints");
            this.playbackPosesResultCallback({
                state: MovementState.Executing,
                alert_type: "info",
            });
            setTimeout(() => {
                this.playbackPosesResultCallback({
                    state: MovementState.Success,
                    alert_type: "info",
                });
            }, 300);
            return;
        }

        /// check if at goal already
        if (this.isAlreadyAtPose(effectivePose)) {
            console.log("Robot is already at target pose, skipping execution.");
            this.playbackPosesResultCallback({
                state: MovementState.Executing,
                alert_type: "info",
            });
            setTimeout(() => {
                this.playbackPosesResultCallback({
                    state: MovementState.Success,
                    alert_type: "info",
                });
            }, 1000);
            return;
        }
        console.log("executing pose goal");

        this.stopExecution();
        this.poseGoal = this.makePoseGoal(effectivePose, 1.5);
        console.log("execute: ", effectivePose);
        this.poseGoalID = this.trajectoryClient.sendGoal(
            this.poseGoal,
            (result) => {
                console.log(
                    "Result for action goal on " +
                    this.trajectoryClient.name +
                    ": " +
                    result.error_code
                );
                if (result.error_code == 0) {
                    this.playbackPosesResultCallback({
                        state: MovementState.Success,
                        alert_type: "info",
                    });
                }
            },
            (feedback) => {
                console.log(
                    "Feedback for action on " +
                    this.trajectoryClient.name +
                    ": " +
                    feedback
                );
            },
            (error) => {
                let error_code = -4; // default fallback error code
                try {
                    error_code = JSON.parse(error.slice(error.indexOf("{"))).error_code;
                } catch (e) {
                    console.warn("Could not parse action error code:", e);
                }
                console.log(
                    "Error for action on " +
                    this.trajectoryClient.name +
                    ": " +
                    error
                );
                if (error_code == 0) {
                    this.playbackPosesResultCallback({
                        state: MovementState.Cancel,
                        alert_type: "error",
                    });
                } else {
                    this.playbackPosesResultCallback({
                        state: MovementState.Fail,
                        alert_type: "error",
                    });
                }
            }
        );
    }

    /**
     * Executes a series of pose goals sequentially by switching to navigation mode
     * and sending the trajectory goals to the ROS action server.
     *
     * Args:
     *     poses: Array of target RobotPose waypoints.
     *     index: Starting index in the pose list.
     *
     * Returns:
     *     A promise resolving when execution has been dispatched.
     */
    async executePoseGoals(poses: RobotPose[], index: number): Promise<void> {
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            console.warn("Ignoring executePoseGoals while robot is runstopped");
            if (this.playbackPosesResultCallback) {
                this.playbackPosesResultCallback({
                    state: MovementState.Cancel,
                    alert_type: "error",
                });
            }
            return;
        }
        const stopSeq = this.trajectoryStopSeq;
        await this.switchToNavigationMode();
        if (this.trajectoryStopSeq !== stopSeq || this.isRunStopped || robotMode === ("runstopped" as any)) {
            console.warn("Ignoring executePoseGoals while robot is stopped/runstopped (after switch mode)");
            if (this.playbackPosesResultCallback) {
                this.playbackPosesResultCallback({
                    state: MovementState.Cancel,
                    alert_type: "error",
                });
            }
            return;
        }

        const effectivePoses = this.isDrinkLocked
            ? filterPosesForDrinkLock(poses)
            : poses;

        // If DrinkLock stripped every joint (e.g. a wrist/gripper-only recording),
        // complete immediately without moving the robot so the playback UI finishes cleanly.
        if (effectivePoses.length === 0) {
            console.warn("DrinkLock active: skipping executePoseGoals with only wrist/gripper joints");
            this.playbackPosesResultCallback({
                state: MovementState.Executing,
                alert_type: "info",
            });
            setTimeout(() => {
                this.playbackPosesResultCallback({
                    state: MovementState.Success,
                    alert_type: "info",
                });
            }, 300);
            return;
        }

        // Check if robot is already at all target poses in the sequence.
        // For a multi-pose sequence, if the robot is only at the final pose but not the start,
        // it must not be skipped; it should move to poses[0] and execute the full sequence.
        if (effectivePoses.every((pose) => this.isAlreadyAtPose(pose))) {
            console.log("Robot is already at all target poses in sequence, skipping execution.");
            this.playbackPosesResultCallback({
                state: MovementState.Executing,
                alert_type: "info",
            });
            setTimeout(() => {
                this.playbackPosesResultCallback({
                    state: MovementState.Success,
                    alert_type: "info",
                });
            }, 1000);
            return;
        }

        this.stopExecution();
        if (this.poseGoalWatchdogTimerID) {
            clearTimeout(this.poseGoalWatchdogTimerID);
            this.poseGoalWatchdogTimerID = undefined;
        }

        this.poseGoal = this.makePoseGoals(effectivePoses, 1.5);
        this.playbackPosesResultCallback({
            state: MovementState.Executing,
            alert_type: "info",
        });

        // Compute cumulative trajectory duration and establish a watchdog timeout (+10%)
        const trajectoryPoints = (this.poseGoal as any)?.trajectory?.points;
        const lastPoint = trajectoryPoints && trajectoryPoints.length > 0
            ? trajectoryPoints[trajectoryPoints.length - 1]
            : undefined;
        const cumulativeTime = lastPoint?.time_from_start
            ? Number(lastPoint.time_from_start.sec || 0) + Number(lastPoint.time_from_start.nanosec || 0) / 1e9
            : 0;

        this.poseGoalID = this.trajectoryClient.sendGoal(
            this.poseGoal,
            (result) => {
                if (this.poseGoalWatchdogTimerID) {
                    clearTimeout(this.poseGoalWatchdogTimerID);
                    this.poseGoalWatchdogTimerID = undefined;
                }
                if (this.poseGoalID !== goalID) {
                    return;
                }
                this.poseGoal = undefined;
                this.poseGoalID = undefined;
                console.log(
                    "Result for action goal on " +
                    this.trajectoryClient.name +
                    ": " +
                    result.error_code
                );
                if (result.error_code == 0) {
                    this.playbackPosesResultCallback({
                        state: MovementState.Success,
                        alert_type: "info",
                    });
                } else {
                    this.playbackPosesResultCallback({
                        state: MovementState.Fail,
                        alert_type: "error",
                    });
                }
            },
            (feedback) => {
                console.log(
                    "Feedback for action on " +
                    this.trajectoryClient.name +
                    ": " +
                    feedback
                );
            },
            (error) => {
                if (this.poseGoalWatchdogTimerID) {
                    clearTimeout(this.poseGoalWatchdogTimerID);
                    this.poseGoalWatchdogTimerID = undefined;
                }
                if (this.poseGoalID !== goalID) {
                    return;
                }
                this.poseGoal = undefined;
                this.poseGoalID = undefined;
                let error_code = -4; // default fallback error code
                try {
                    error_code = JSON.parse(error.slice(error.indexOf("{"))).error_code;
                } catch (e) {
                    console.warn("Could not parse action error code:", e);
                }
                console.log(
                    "Error for action on " +
                    this.trajectoryClient.name +
                    ": " +
                    error
                );
                if (error_code == 0) {
                    this.playbackPosesResultCallback({
                        state: MovementState.Cancel,
                        alert_type: "error",
                    });
                } else {
                    this.playbackPosesResultCallback({
                        state: MovementState.Fail,
                        alert_type: "error",
                    });
                }
            }
        );

        const goalID = this.poseGoalID;

        // Arm the cumulativeTime + 10% watchdog
        if (cumulativeTime > 0) {
            const watchdogMs = Math.round(cumulativeTime * 1.1 * 1000);
            this.poseGoalWatchdogTimerID = setTimeout(() => {
                this.poseGoalWatchdogTimerID = undefined;
                if (!this.poseGoalID || this.poseGoalID !== goalID) {
                    return;
                }
                console.warn(
                    `Trajectory watchdog expired (${(cumulativeTime * 1.1).toFixed(2)}s). Evaluating robot pose...`
                );
                const finalPose = effectivePoses.length > 0 ? effectivePoses[effectivePoses.length - 1] : undefined;
                const isAtFinalPose = finalPose ? this.isAlreadyAtPose(finalPose) : false;

                if (this.poseGoalID && this.trajectoryClient) {
                    try {
                        this.trajectoryClient.cancelGoal(this.poseGoalID);
                    } catch (e) {
                        console.warn("Could not cancel trajectory goal on watchdog timeout:", e);
                    }
                }
                this.poseGoal = undefined;
                this.poseGoalID = undefined;

                if (isAtFinalPose) {
                    console.log("Watchdog: robot reached final pose; treating as Success.");
                    this.playbackPosesResultCallback({
                        state: MovementState.Success,
                        alert_type: "info",
                    });
                } else {
                    console.warn("Watchdog: robot did not reach final pose; treating as Fail.");
                    this.playbackPosesResultCallback({
                        state: MovementState.Fail,
                        alert_type: "error",
                    });
                }
            }, watchdogMs);
        }
    }

    /**
     * Navigate to a map pose, undocking first if the robot is charging.
     *
     * If the robot moves off the dock and is still charging, it is probably
     * plugged in by a cable, so it doesn't navigate.
     *
     * Args:
     *     pose: Where to go, in map coordinates.
     *
     * Returns:
     *     Promise that resolves once the goal is sent, or navigation is given up.
     */
    async executeMoveBaseGoal(pose: ROSPose): Promise<void> {
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            console.warn("Ignoring executeMoveBaseGoal while robot is runstopped");
            return;
        }
        if (this.isUndockingForNav) {
            // A newer goal replaces the one the robot is undocking for.
            this.stopMoveBaseClient(false);
        }
        if (this.isCharging && !(await this.undockForNavigation())) {
            return;
        }
        this.sendMoveBaseGoal(pose);
    }

    /**
     * Undock before navigating, and check that the robot stopped charging.
     *
     * Returns:
     *     Promise with whether the robot is clear to navigate.
     */
    private async undockForNavigation(): Promise<boolean> {
        const oldNavCanceled = this.cancelNavigationAndWait();
        const stopSeq = this.navStopSeq;
        // When canceled, stopMoveBaseClient() has already told the operator.
        const isCanceled = () => stopSeq !== this.navStopSeq;
        const giveUp = (reason: ActionState): boolean => {
            console.warn("Not navigating:", reason.state);
            this.isUndockingForNav = false;
            this.moveBaseResultCallback?.(reason);
            return false;
        };

        this.isUndockingForNav = true;
        this.moveBaseResultCallback?.({
            state: "Undocking",
            detail: "AutoNav will start once the robot is off the dock.",
            alert_type: "info",
        });
        await oldNavCanceled;
        await this.switchToNavigationMode();
        if (isCanceled()) return false;

        this.stopTrajectoryClient();
        this.stopDockRobotClient();

        const start = this.odomPosition;
        const outcome = await this.sendUndockGoal();
        if (isCanceled()) return false;
        if (outcome === "canceled") {
            return giveUp({
                state: "Navigation canceled!",
                alert_type: "error",
            });
        }
        if (outcome === "aborted") {
            return giveUp({
                state: "Couldn't undock",
                detail: "Make sure the robot's right side is clear, then try again.",
                alert_type: "warning",
            });
        }

        const deadline = Date.now() + CHARGING_STOP_TIMEOUT_MS;
        while (this.isCharging && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            if (isCanceled()) return false;
        }
        if (this.isCharging) {
            const end = this.odomPosition;
            const travel =
                start && end ? Math.hypot(end.x - start.x, end.y - start.y) : 0;
            console.warn(
                `Still charging after undocking ${travel.toFixed(2)} m`,
            );
            return giveUp(
                travel >= UNDOCK_MIN_TRAVEL_M
                    ? {
                          state: "Robot moved but is still charging",
                          detail: "Is the robot tethered?",
                          alert_type: "warning",
                      }
                    : {
                          state: "Still on the dock",
                          detail: "The robot didn't move. Check that nothing is blocking it.",
                          alert_type: "warning",
                      },
            );
        }
        this.isUndockingForNav = false;
        return true;
    }

    /**
     * Send the navigation goal to Nav2 and follow its progress.
     *
     * Args:
     *     pose: Where to go, in map coordinates.
     */
    private sendMoveBaseGoal(pose: ROSPose): void {
        // this.switchToNavigationMode();
        // this.stopExecution()

        // Toggle base-only collision when publication starts (set to false to enforce full-body collision)
        this.toggleBaseOnlyCollision(false);

        this.moveBaseGoal = this.makeMoveBaseGoal(pose);

        // New status-watch session: ignore historical SUCCEEDED until we see
        // ACCEPTED/EXECUTING (or feedback) for this goal.
        this.moveBaseStatusWatching = true;
        this.moveBaseStatusSeenActive = false;
        this.moveBaseStatusLastEmitted = undefined;
        this.moveBaseTerminalBaseline = undefined;

        // Immediately notify operator that navigation has started executing
        this.moveBaseResultCallback({
            state: "Navigation executing!",
            alert_type: "info",
        });

        this.moveBaseGoalID = this.moveBaseClient.sendGoal(
            this.moveBaseGoal,
            (result) => {
                console.log("Navigation succeeded:", result);
                this.moveBaseResultCallback({
                    state: "Navigation succeeded!",
                    alert_type: "success",
                });
                this.toggleBaseOnlyCollision(true);
            },
            (feedback) => {
                // Feedback proves this goal is live even if status topic is laggy.
                this.moveBaseStatusSeenActive = true;
                console.log("Navigation feedback:", feedback);
            },
            (error) => {
                console.log("Navigation failed/canceled:", error);
                if (error && (error.includes("canceled") || error.includes("cancel"))) {
                    this.moveBaseResultCallback({
                        state: "Navigation canceled!",
                        alert_type: "error",
                    });
                } else {
                    this.moveBaseResultCallback({
                        state: "Navigation failed!",
                        alert_type: "error",
                    });
                }
                this.toggleBaseOnlyCollision(true);
            }
        );
    }

    async executeIncrementalMove(jointName: ValidJoints, increment: number) {
        if (this.isDrinkLocked && isDrinkLockBlockedJoint(jointName)) {
            console.warn(`Ignoring executeIncrementalMove for ${jointName} while DrinkLock is enabled`);
            return;
        }
        if (this.isRunStopped || robotMode === ("runstopped" as any)) {
            console.warn("Ignoring executeIncrementalMove while robot is runstopped");
            return;
        }
        const stopSeq = this.trajectoryStopSeq;
        await this.switchToNavigationMode();
        if (
            (this.isDrinkLocked && isDrinkLockBlockedJoint(jointName)) ||
            this.trajectoryStopSeq !== stopSeq ||
            this.isRunStopped ||
            robotMode === ("runstopped" as any)
        ) {
            console.warn("Ignoring executeIncrementalMove after stop/runstop/DrinkLock");
            return;
        }
        // this.stopAutonomousClients();
        this.poseGoal = this.makeIncrementalMoveGoal(jointName, increment);
        console.log("incremental: ", jointName, increment, this.poseGoal);
        const goalID = this.trajectoryClient.sendGoal(
            this.poseGoal,
            (result) => {
                console.log(
                    "Result for action goal on " +
                    this.trajectoryClient.name +
                    ": " +
                    result.error_string
                );
                if (this.poseGoalID === goalID) {
                    this.poseGoal = undefined;
                    this.poseGoalID = undefined;
                }
            },
            (feedback) => {
                console.log(
                    "Feedback for action on " +
                    this.trajectoryClient.name +
                    ": " +
                    feedback
                );
            },
            (error) => {
                console.log(
                    "Error for action on " +
                    this.trajectoryClient.name +
                    ": " +
                    error
                );
                if (this.poseGoalID === goalID) {
                    this.poseGoal = undefined;
                    this.poseGoalID = undefined;
                }
            }
        );
        this.poseGoalID = goalID;
    }

    /**
     * Stops active autonomous navigation clients and optionally halts trajectory and velocity topics.
     *
     * Args:
     *     stop_trajectory_client: When true, cancels active trajectory goals and publishes zero velocity twists.
     */
    stopExecution(stop_trajectory_client: boolean = false) {
        if (stop_trajectory_client) {
            this.stopTrajectoryClient();
            const zeroTwist = {
                linear: { x: 0, y: 0, z: 0 },
                angular: { x: 0, y: 0, z: 0 },
            };
            this.cmdVelTopic?.publish(zeroTwist);
            this.eeCmdVelTopic?.publish(zeroTwist);
        }
        this.stopAutonomousClients();
    }

    /**
     * Stop and cancel active autonomous clients, specifically the move base and dock clients.
     */
    stopAutonomousClients() {
        this.stopMoveBaseClient();
        this.stopDockRobotClient();
        this.stopUndockRobotClient();
        this.stopPregrasp();
    }

    /**
     * Cancels any active trajectory action goal and emits a canceled playback state.
     *
     * Args:
     *     None.
     *
     * Returns:
     *     None.
     */
    stopTrajectoryClient(): void {
        this.trajectoryStopSeq += 1;
        if (!this.trajectoryClient) throw "trajectoryClient is undefined";
        if (this.poseGoalWatchdogTimerID) {
            clearTimeout(this.poseGoalWatchdogTimerID);
            this.poseGoalWatchdogTimerID = undefined;
        }
        const hadPoseGoal = Boolean(this.poseGoal || this.poseGoalID);
        if (this.poseGoalID) {
            try {
                this.trajectoryClient.cancelGoal(this.poseGoalID);
            } catch (err) {
                console.warn("cancelGoal failed:", err);
            }
        }
        try {
            this.trajectoryClient.cancelAllGoals();
        } catch (err) {
            console.warn("cancelAllGoals failed:", err);
        }
        this.poseGoal = undefined;
        this.poseGoalID = undefined;
        if (hadPoseGoal && this.playbackPosesResultCallback) {
            this.playbackPosesResultCallback({
                state: MovementState.Cancel,
                alert_type: "error",
            });
        }
    }

    /**
     * Cancel active navigation execution on the move_base / navigate_to_pose action client.
     * Cancels any active goals via rosbridge without throwing if uninitialized,
     * resets state tracking, and emits a cancellation alert if navigation was active.
     *
     * Args:
     *     cancelAll: Also cancel goals this page didn't send. This isn't waited
     *         for, so it can hit a goal sent right after it.
     */
    stopMoveBaseClient(cancelAll: boolean = true): void {
        this.navStopSeq += 1;
        if (this.isUndockingForNav) {
            this.isUndockingForNav = false;
            this.stopUndockRobotClient();
            this.moveBaseResultCallback?.({
                state: "Navigation canceled!",
                alert_type: "error",
            });
        }
        if (!this.moveBaseClient) return;

        const hadActiveGoal = this.moveBaseGoalID !== undefined || this.moveBaseStatusWatching;
        if (cancelAll) {
            try {
                this.moveBaseClient.cancelAllGoals();
            } catch (e) {
                console.warn("Error calling cancelAllGoals on moveBaseClient:", e);
            }
        }

        if (this.moveBaseGoalID) {
            this.moveBaseClient.cancelGoal(this.moveBaseGoalID);
        }

        if (hadActiveGoal) {
            this.moveBaseGoalID = undefined;
            this.moveBaseGoal = undefined;
            // Operator CancelGoal already synthesizes local cancel UI; stop
            // watching so a later stale SUCCEEDED does not clear/start races.
            this.moveBaseStatusWatching = false;
            this.moveBaseStatusSeenActive = false;
            this.moveBaseTerminalBaseline = undefined;
            this.moveBaseGoalXY = undefined;
            this.moveBaseInsideTolStreak = 0;
            this.toggleBaseOnlyCollision(true);
            if (this.moveBaseResultCallback) {
                this.moveBaseResultCallback({
                    state: "Navigation canceled!",
                    alert_type: "error",
                });
            }
        }
    }

    /**
     * Cancel every navigation goal and wait until Nav2 has taken the request, so
     * it can't cancel a goal sent afterwards.
     *
     * Returns:
     *     Promise that resolves once Nav2 answers, or after
     *     NAV_CANCEL_TIMEOUT_MS if it doesn't.
     */
    private cancelNavigationAndWait(): Promise<void> {
        this.stopMoveBaseClient(false);
        return new Promise((resolve) => {
            const timeout = setTimeout(() => {
                console.warn("Timed out waiting for navigation to cancel");
                resolve();
            }, NAV_CANCEL_TIMEOUT_MS);
            const done = () => {
                clearTimeout(timeout);
                resolve();
            };
            // An empty request cancels all goals.
            new Service({
                ros: this.ros,
                name: `${moveBaseActionName}/_action/cancel_goal`,
                serviceType: "action_msgs/srv/CancelGoal",
            }).callService({}, done, (error) => {
                console.warn("Error canceling navigation:", error);
                done();
            });
        });
    }

    /**
     * Ask whether Nav2 is up and can take navigation goals.
     *
     * Returns:
     *     Promise with true if Nav2 is active, or false if it isn't or doesn't
     *     answer in time.
     */
    private isNavigationActive(): Promise<boolean> {
        // lifecycle_msgs/State: PRIMARY_STATE_ACTIVE = 3
        const ACTIVE = 3;
        return new Promise((resolve) => {
            const timeout = setTimeout(() => {
                console.warn("Timed out asking whether Nav2 is up");
                resolve(false);
            }, NAV_STATE_TIMEOUT_MS);
            const done = (isActive: boolean) => {
                clearTimeout(timeout);
                resolve(isActive);
            };
            new Service({
                ros: this.ros,
                name: "/bt_navigator/get_state",
                serviceType: "lifecycle_msgs/srv/GetState",
            }).callService(
                {},
                (response: { current_state?: { id?: number } }) =>
                    done(response?.current_state?.id === ACTIVE),
                () => done(false),
            );
        });
    }

    getJointValue(jointName: ValidJoints): number {
        if (
            jointName === "translate_mobile_base" ||
            jointName === "rotate_mobile_base"
        ) {
            return 0;
        }

        let name: string = jointName;
        if (name === "arm_joint" || name === "wrist_extension") {
            let total = 0;
            let foundAny = false;
            for (let link of ["arm_l1_joint", "arm_l2_joint", "arm_l3_joint", "arm_l4_joint"]) {
                let idx = this.jointState.name.indexOf(link as ValidJoints);
                if (idx !== -1) {
                    total += this.jointState.position[idx];
                    foundAny = true;
                }
            }
            if (foundAny) return total;

            // Fallback for when individual telescoping links are not published:
            // Check if either "arm_joint" or "wrist_extension" is available in the jointState.
            let idx = this.jointState.name.indexOf(name as ValidJoints);
            if (idx !== -1) {
                return this.jointState.position[idx];
            }
            let fallbackName = name === "arm_joint" ? "wrist_extension" : "arm_joint";
            let fallbackIdx = this.jointState.name.indexOf(fallbackName as ValidJoints);
            if (fallbackIdx !== -1) {
                return this.jointState.position[fallbackIdx];
            }
        }

        if (name === "gripper_joint") {
            for (let gName of ["gripper_joint", "stretch_gripper_joint", "gripper_aperture"]) {
                let idx = this.jointState.name.indexOf(gName as ValidJoints);
                if (idx !== -1) {
                    return this.jointState.position[idx];
                }
            }
        }

        let jointIndex = this.jointState.name.indexOf(name as ValidJoints);
        return this.jointState.position[jointIndex];
    }


    inJointLimits(jointName: ValidJoints) {
        let jointValue = this.getJointValue(jointName);
        return this.inJointLimitsHelper(jointValue, jointName);
    }

    inJointLimitsHelper(jointValue: number, jointName: ValidJoints) {
        if (this.diagnosticJointLimits[jointName] !== undefined) {
            return this.diagnosticJointLimits[jointName];
        }

        let alias: ValidJoints | undefined =
            jointName === "arm_joint" ? "wrist_extension" :
                jointName === "wrist_extension" ? "arm_joint" : undefined;
        if (alias && this.diagnosticJointLimits[alias] !== undefined) {
            return this.diagnosticJointLimits[alias];
        }

        // this.jointLimits comes from the /joint_limits topic, which only the
        // simulated (mujoco) driver publishes. The real stretch_driver never
        // publishes it, so this fallback stays empty and inert on hardware -
        // meaningful at-limit values there always come from diagnosticJointLimits
        // above (populated from /joint_states_diagnostics).
        let jointLimits = this.jointLimits[jointName];
        if (!jointLimits) return;

        let inLimits: [boolean, boolean] = [true, true];
        inLimits[0] = jointValue >= jointLimits[0]; // Lower joint limit
        inLimits[1] = jointValue <= jointLimits[1]; // Upper joint limit
        return inLimits;
    }

    inCollision(jointName: ValidJoints) {
        let res: [boolean, boolean] = [false, false];
        if (this.diagnosticInCollision[jointName] !== undefined) {
            res = this.diagnosticInCollision[jointName]!;
        } else {
            let alias: ValidJoints | undefined =
                jointName === "arm_joint" ? "wrist_extension" :
                    jointName === "wrist_extension" ? "arm_joint" : undefined;
            if (alias && this.diagnosticInCollision[alias] !== undefined) {
                res = this.diagnosticInCollision[alias]!;
            }
        }
        return res;
    }

    /**
     * collision_monitor is a lifecycle node. It exists in the graph as soon as
     * Nav2 loads it, but it only forwards /cmd_vel_nav -> /cmd_vel once ACTIVE.
     * If Nav2 bringup aborts (e.g. no map TF) it sits INACTIVE forever, so a
     * "node exists" check is not enough.
     */
    startCollisionMonitorPoll(intervalMs: number = 2000) {
        this.stopCollisionMonitorPoll();
        const poll = () => this.queryCollisionMonitorActive();
        poll();
        this.collisionMonitorPollTimerID = setInterval(poll, intervalMs);
    }

    stopCollisionMonitorPoll() {
        if (this.collisionMonitorPollTimerID !== undefined) {
            clearInterval(this.collisionMonitorPollTimerID);
            this.collisionMonitorPollTimerID = undefined;
        }
    }

    private queryCollisionMonitorActive() {
        if (!this.collisionMonitorStateService) return;
        // lifecycle_msgs/State: PRIMARY_STATE_ACTIVE = 3
        const ACTIVE = 3;
        this.collisionMonitorStateService.callService(
            {},
            (response: { current_state?: { id?: number } }) => {
                this.setCollisionMonitorActive(
                    response?.current_state?.id === ACTIVE
                );
            },
            () => this.setCollisionMonitorActive(false)
        );
    }

    private setCollisionMonitorActive(active: boolean) {
        if (active === this.collisionMonitorActive) return;
        this.collisionMonitorActive = active;
        if (active) {
            // The limiter may not have been up at ROS connect.
            this.applyCollisionAvoidance(this.collisionAvoidanceEnabled);
            this.subscribeToCollisionMonitorOutput();
        } else {
            this.unsubscribeFromCollisionMonitorOutput();
        }
        this.reportCollisionAvoidance();
        console.log(
            active
                ? "collision_monitor ACTIVE: Drive -> /cmd_vel_nav"
                : "collision_monitor not active: Drive -> /cmd_vel (no obstacle stopping)"
        );
    }

    /**
     * Copied from https://github.com/hello-vinitha/roslibjs/pull/1 and
     * https://github.com/RobotWebTools/roslibjs/pull/760 , included here for
     * backwards compatibility.
     */
    getPublishers(
        topic: string,
        callback: (publishers: string[]) => void,
        failedCallback: (message: any) => void
    ) {
        var publishersClient = new Service({
            ros: this.ros,
            name: "/rosapi/publishers",
            serviceType: "rosapi_msgs/srv/Publishers",
        });

        var request = { topic: topic };
        if (typeof failedCallback === "function") {
            publishersClient.callService(
                request,
                function (result: any) {
                    callback(result.publishers);
                },
                failedCallback
            );
        } else {
            publishersClient.callService(request, function (result) {
                callback(result.publishers);
            });
        }
    }
}
