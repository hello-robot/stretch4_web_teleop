import React from "react";
import { Quaternion, Transform, Vector3 } from "shared/geometry";
import {
    AutoDockCommand,
    CameraPerspectiveCommand,
    cmd,
    DriveCommand,
    GetCollisionAvoidanceCommand,
    GetDrinkLockCommand,
    GetMaxEeSpeed,
    GetOccupancyGrid,
    GetRunStopCommand,
    GetStretchTool,
    GetVoiceCapabilityCommand,
    HomeTheRobotCommand,
    IncrementalMove,
    MoveBaseCommand,
    PlaybackPosesCommand,
    RequestVoiceTokenCommand,
    RobotPoseCommand,
    SeedLocalizationCommand,
    SetCollisionAvoidanceCommand,
    SetDrinkLockCommand,
    SetInitialPoseCommand,
    GlobalLocalizeCommand,
    GetLocalizationCapabilityCommand,
    SetJointVelocityCommand,
    setRobotModeCommand,
    SetTaskSpaceVelocityCommand,
    ShutdownCommand,
    StopAutoDockCommand,
    StopPregraspCommand,
    GetPregraspDepthCommand,
    StopUndockCommand,
    UndockCommand,
    PregraspCamera,
    PregraspCommand,
    PregraspSpeeds,
    ToggleCommand,
    VelocityCommand
} from "shared/commands";
import {
    RobotPose,
    ROSOdometry,
    ROSPose,
    ValidJoints,
    ValidJointStateDict
} from "shared/util";
import {
    filterPoseForDrinkLock,
    filterPosesForDrinkLock,
    isDrinkLockBlockedJoint,
} from "shared/drinkLock";
export type robotMessageChannel = (message: cmd) => void;

export class RemoteRobot extends React.Component<{}, any> {
    robotChannel: robotMessageChannel;
    sensors: RobotSensors;
    isRunStopped: boolean;
    batteryPercentage: number;
    isCharging: boolean;
    mapPose: Transform;
    moveBaseState?: string;
    private mapPoseListeners: Set<(pose: Transform) => void> = new Set();
    // Nav2 path being followed, flat map-frame [x0, y0, x1, y1, ...]; empty when none
    navPlan: number[] = [];
    private navPlanListeners: Set<(points: number[]) => void> = new Set();

    constructor(props: { robotChannel: robotMessageChannel }) {
        super(props);
        this.robotChannel = props.robotChannel;
        this.sensors = new RobotSensors({});
        this.isRunStopped = false;
        this.batteryPercentage = 0.0;
        this.isCharging = false;
        this.mapPose = {
            translation: {
                x: 0,
                y: 0,
                z: 0,
            } as Vector3,
            rotation: {
                x: 0,
                y: 0,
                z: 0,
                w: 0,
            } as Quaternion,
        } as Transform;
    }

    driveBase(
        linVelX: number,
        linVelY: number,
        angVel: number
    ): VelocityCommand {
        if (!this.sensors.getLeaseDriverHolding()) {
            return {
                stop: () => {},
                affirm: () => {},
            };
        }

        let cmd: DriveCommand = {
            type: "driveBase",
            modifier: { linVelX: linVelX, linVelY: linVelY, angVel: angVel },
        };
        this.robotChannel(cmd);

        return {
            stop: () => {
                let stopEvent: DriveCommand = {
                    type: "driveBase",
                    modifier: { linVelX: 0, linVelY: 0, angVel: 0 },
                };
                this.robotChannel(stopEvent);
            },
            affirm: () => {
                let affirmEvent: DriveCommand = {
                    type: "driveBase",
                    modifier: {
                        linVelX: linVelX,
                        linVelY: linVelY,
                        angVel: angVel,
                    },
                };
                this.robotChannel(affirmEvent);
            },
        };
    }

    setTaskSpaceVelocity(
        linear_X: number,
        linear_Y: number,
        linear_Z: number
    ): VelocityCommand {
        const isZeroStop =
            linear_X === 0 && linear_Y === 0 && linear_Z === 0;
        if (!isZeroStop && this.sensors.getDrinkLockState()) {
            console.warn("DrinkLock active: blocking setTaskSpaceVelocity");
            return {
                stop: () => {},
            };
        }
        if (!this.sensors.getLeaseDriverHolding()) {
            return {
                stop: () => {},
            };
        }

        const cmd: SetTaskSpaceVelocityCommand = {
            type: "setTaskSpaceVelocity",
            linear_X,
            linear_Y,
            linear_Z,
        };
        this.robotChannel(cmd);

        return {
            stop: () => {
                const stopEvent: SetTaskSpaceVelocityCommand = {
                    type: "setTaskSpaceVelocity",
                    linear_X: 0,
                    linear_Y: 0,
                    linear_Z: 0,
                };
                this.robotChannel(stopEvent);
            },
        };
    }

    setJointVelocity(
        jointName: ValidJoints,
        velocity: number
    ): VelocityCommand {
        if (
            velocity !== 0 &&
            this.sensors.getDrinkLockState() &&
            isDrinkLockBlockedJoint(jointName)
        ) {
            console.warn(
                `DrinkLock active: blocking setJointVelocity for ${jointName}`,
            );
            return {
                stop: () => {},
            };
        }
        if (!this.sensors.getLeaseDriverHolding()) {
            return {
                stop: () => {},
            };
        }

        let cmd: SetJointVelocityCommand = {
            type: "setJointVelocity",
            jointName: jointName,
            velocity: velocity,
        };
        this.robotChannel(cmd);

        return {
            stop: () => {
                let stopEvent: SetJointVelocityCommand = {
                    type: "setJointVelocity",
                    jointName: jointName,
                    velocity: 0,
                };
                this.robotChannel(stopEvent);
            },
        };
    }

    incrementalMove(
        jointName: ValidJoints,
        increment: number
    ): VelocityCommand {
        if (
            this.sensors.getDrinkLockState() &&
            isDrinkLockBlockedJoint(jointName)
        ) {
            console.warn(
                `DrinkLock active: blocking incrementalMove for ${jointName}`,
            );
            return {
                stop: () => {},
            };
        }
        let cmd: IncrementalMove = {
            type: "incrementalMove",
            jointName: jointName,
            increment: increment,
        };
        this.robotChannel(cmd);

        return {
            stop: () => {
                this.robotChannel({ type: "stopTrajectory" });
            },
        };
    }

    setRobotMode(mode: "position" | "navigation") {
        let cmd: setRobotModeCommand = {
            type: "setRobotMode",
            modifier: mode,
        };
        this.robotChannel(cmd);
    }

    setCameraPerspective(perspective: "left" | "center" | "right") {
        let cmd: CameraPerspectiveCommand = {
            type: "setCameraPerspective",
            perspective: perspective,
        };
        this.robotChannel(cmd);
    }

    setRobotPose(pose: RobotPose) {
        const effectivePose = this.sensors.getDrinkLockState()
            ? filterPoseForDrinkLock(pose)
            : pose;
        if (Object.keys(effectivePose).length === 0) {
            console.warn(
                "DrinkLock active: setRobotPose contained only blocked wrist/gripper joints",
            );
            return;
        }
        let cmd: RobotPoseCommand = {
            type: "setRobotPose",
            pose: effectivePose,
        };
        this.robotChannel(cmd);
    }

    playbackPoses(poses: RobotPose[]) {
        const effectivePoses = this.sensors.getDrinkLockState()
            ? filterPosesForDrinkLock(poses)
            : poses;
        let cmd: PlaybackPosesCommand = {
            type: "playbackPoses",
            poses: effectivePoses,
        };
        this.robotChannel(cmd);
    }

    moveBase(pose: ROSPose) {
        let cmd: MoveBaseCommand = {
            type: "moveBase",
            pose: pose,
        };
        this.robotChannel(cmd);
    }


    setToggle(
        type: "setRunStop",
        toggle: boolean
    ) {
        let cmd: ToggleCommand = {
            type: type,
            toggle: toggle,
        };
        this.robotChannel(cmd);
    }

    getRunStop(type: "getRunStop") {
        let cmd: GetRunStopCommand = {
            type: type,
        };
        this.robotChannel(cmd);
    }

    setDrinkLock(toggle: boolean) {
        let cmd: SetDrinkLockCommand = {
            type: "setDrinkLock",
            toggle: toggle,
        };
        this.robotChannel(cmd);
    }

    getDrinkLock() {
        let cmd: GetDrinkLockCommand = {
            type: "getDrinkLock",
        };
        this.robotChannel(cmd);
    }


    getOccupancyGrid(type: "getOccupancyGrid") {
        let cmd: GetOccupancyGrid = {
            type: type,
        };
        this.robotChannel(cmd);
    }

    getStretchTool(type: "getStretchTool") {
        let cmd: GetStretchTool = {
            type: type,
        };
        this.robotChannel(cmd);
    }

    /**
     * Ask the robot to report the velocity limiter's current max_ee_speed.
     *
     * The robot pushes the ceiling whenever it changes, but a push that lands before this
     * operator's data channel is open is lost, so a freshly connected operator pulls it instead
     * of driving at the compiled-in default.
     */
    getMaxEeSpeed() {
        let cmd: GetMaxEeSpeed = { type: "getMaxEeSpeed" };
        this.robotChannel(cmd);
    }

    /**
     * Turn Pilot's collision avoidance on or off. The robot answers with a
     * collisionAvoidance message carrying the state it actually applied.
     */
    setCollisionAvoidance(enabled: boolean) {
        let cmd: SetCollisionAvoidanceCommand = {
            type: "setCollisionAvoidance",
            enabled: enabled,
        };
        this.robotChannel(cmd);
    }

    /** Ask the robot to report Pilot's collision avoidance state. */
    getCollisionAvoidance() {
        let cmd: GetCollisionAvoidanceCommand = {
            type: "getCollisionAvoidance",
        };
        this.robotChannel(cmd);
    }

    setMapPose(pose: Transform) {
        this.mapPose = pose;
        this.mapPoseListeners.forEach((listener) => {
            try {
                listener(pose);
            } catch (err) {
                console.warn("mapPose listener failed:", err);
            }
        });
    }

    getMapPose() {
        return this.mapPose;
    }

    /**
     * Subscribe to map pose (amcl) updates. Returns an unsubscribe function.
     */
    addMapPoseListener(listener: (pose: Transform) => void): () => void {
        this.mapPoseListeners.add(listener);
        return () => {
            this.mapPoseListeners.delete(listener);
        };
    }

    setNavPlan(points: number[]) {
        this.navPlan = points;
        this.navPlanListeners.forEach((listener) => {
            try {
                listener(points);
            } catch (err) {
                console.warn("navPlan listener failed:", err);
            }
        });
    }

    /**
     * Subscribe to Nav2 path updates. Returns an unsubscribe function.
     */
    addNavPlanListener(listener: (points: number[]) => void): () => void {
        this.navPlanListeners.add(listener);
        return () => {
            this.navPlanListeners.delete(listener);
        };
    }

    stopTrajectory() {
        this.robotChannel({ type: "stopTrajectory" });
    }

    stopMoveBase() {
        this.robotChannel({ type: "stopMoveBase" });
    }

    /**
     * Ask the robot to home itself.
     */
    homeTheRobot() {
        if (this.sensors.getDrinkLockState()) {
            console.warn("DrinkLock active: blocking homeTheRobot");
            return;
        }
        let cmd: HomeTheRobotCommand = {
            type: "homeTheRobot",
        };
        this.robotChannel(cmd);
    }

    /**
     * Ask the robot to seed its localization.
     */
    seedLocalization() {
        let cmd: SeedLocalizationCommand = {
            type: "seedLocalization",
        };
        this.robotChannel(cmd);
    }

    /** Ask the robot to find itself on the map. */
    globalLocalize() {
        let cmd: GlobalLocalizeCommand = { type: "globalLocalize" };
        this.robotChannel(cmd);
    }

    /**
     * Seed the robot's localization with a map-frame pose chosen by the operator.
     */
    setInitialPose(pose: ROSPose) {
        let cmd: SetInitialPoseCommand = {
            type: "setInitialPose",
            pose: pose,
        };
        this.robotChannel(cmd);
    }

    /**
     * Tell the robot to dock.
     *
     * Args:
     *     stagingPose: Where to drive before docking, in map coordinates.
     *         Leave out to dock only if the robot can already see the dock.
     *
     * Returns:
     *     None.
     */
    autoDock(stagingPose?: ROSPose): void {
        let cmd: AutoDockCommand = {
            type: "autoDock",
            ...(stagingPose ? { stagingPose } : {}),
        };
        this.robotChannel(cmd);
    }

    /**
     * Send an undock command, served by the undocking server's /undock_robot.
     *
     * Returns:
     *     None.
     */
    undock(): void {
        let cmd: UndockCommand = {
            type: "undock",
        };
        this.robotChannel(cmd);
    }

    /**
     * Cancel an active undock goal.
     *
     * Returns:
     *     None.
     */
    stopUndock(): void {
        let cmd: StopUndockCommand = {
            type: "stopUndock",
        };
        this.robotChannel(cmd);
    }

    /**
     * Move the gripper in front of the object at a point of a camera stream.
     *
     * Args:
     *     camera: The stream that was clicked.
     *     u, v: Where, as fractions of the stream's width and height.
     *     speeds: How fast to move.
     *     confirmed: Go even if the point is inaccurate.
     */
    pregrasp(
        camera: PregraspCamera,
        u: number,
        v: number,
        speeds: PregraspSpeeds,
        confirmed: boolean,
    ): void {
        let cmd: PregraspCommand = {
            type: "pregrasp",
            camera,
            u,
            v,
            speeds,
            confirmed,
        };
        this.robotChannel(cmd);
    }

    /** Ask for the depth of a camera stream, to show where objects can be picked. */
    getPregraspDepth(camera: PregraspCamera): void {
        let cmd: GetPregraspDepthCommand = { type: "getPregraspDepth", camera };
        this.robotChannel(cmd);
    }

    /** Stop moving to an object. */
    stopPregrasp(): void {
        let cmd: StopPregraspCommand = { type: "stopPregrasp" };
        this.robotChannel(cmd);
    }

    /**
     * Send a command to cancel an active autonomous docking goal.
     *
     * Returns:
     *     None.
     */
    stopAutoDock(): void {
        let cmd: StopAutoDockCommand = {
            type: "stopAutoDock",
        };
        this.robotChannel(cmd);
    }

    /**
     * Ask the robot to shut down its operating system.
     */
    shutdown() {
        let cmd: ShutdownCommand = {
            type: "shutdown",
        };
        this.robotChannel(cmd);
    }

    /** Ask which localization methods the robot has set up; answered by localizationCapability. */
    getLocalizationCapability() {
        let cmd: GetLocalizationCapabilityCommand = {
            type: "getLocalizationCapability",
        };
        this.robotChannel(cmd);
    }

    // @flag voice_control_interface
    getVoiceCapability() {
        let cmd: GetVoiceCapabilityCommand = {
            type: "getVoiceCapability",
        };
        this.robotChannel(cmd);
    }

    // @flag voice_control_interface
    /** Start or stop the head cameras' point clouds. */
    setRgbdStream(enabled: boolean) {
        this.robotChannel({ type: "setRgbdStream", enabled });
    }

    getRobotModel() {
        this.robotChannel({ type: "getRobotModel" });
    }

    /** Stop or resume a camera's video while no view shows it. */
    setVideoPaused(stream: "overhead" | "gripper", paused: boolean) {
        this.robotChannel({ type: "setVideoPaused", stream, paused });
    }

    getHarnessCapability() {
        this.robotChannel({ type: "getHarnessCapability" });
    }

    /** Give the harness a task; its progress arrives as harnessEvent messages. */
    harnessRun(id: string, text: string) {
        this.robotChannel({ type: "harnessRun", id, text });
    }

    harnessStop() {
        this.robotChannel({ type: "harnessStop" });
    }

    harnessReset() {
        this.robotChannel({ type: "harnessReset" });
    }

    requestVoiceToken() {
        let cmd: RequestVoiceTokenCommand = {
            type: "requestVoiceToken",
        };
        this.robotChannel(cmd);
    }
}

class RobotSensors extends React.Component {
    private batteryPercentage: number = 0.0;
    private isCharging: boolean = false;
    private robotPose: RobotPose = {};
    private inJointLimits: ValidJointStateDict = {};
    private inCollision: ValidJointStateDict = {};
    private mode: string | undefined = undefined;
    private isHomed: boolean | undefined = undefined;
    private runStopEnabled: boolean = false;
    private drinkLockEnabled: boolean = false;
    private odom: ROSOdometry | undefined = undefined;
    private leaseHolder: string = "none";
    private leaseDriverHolding: boolean = true;
    private functionProviderCallback?: (
        inJointLimits: ValidJointStateDict,
        inCollision: ValidJointStateDict
    ) => void;
    private batteryFunctionProviderCallback?: (percentage: number, isCharging: boolean) => void;
    private modeFunctionProviderCallback?: (mode: string) => void;
    private isHomedFunctionProviderCallback?: (isHomed: boolean) => void;
    private runStopFunctionProviderCallback?: (enabled: boolean) => void;
    private drinkLockFunctionProviderCallback?: (enabled: boolean) => void;
    private leaseStatusFunctionProviderCallback?: (holder: string, isDriverHolding: boolean) => void;
    private jointStateFunctionProviderCallback?: (robotPose: RobotPose) => void;

    constructor(props: {}) {
        super(props);
        this.functionProviderCallback = () => { };
        this.batteryFunctionProviderCallback = () => { };
        this.modeFunctionProviderCallback = () => { };
        this.isHomedFunctionProviderCallback = () => { };
        this.runStopFunctionProviderCallback = () => { };
        this.drinkLockFunctionProviderCallback = () => { };
        this.leaseStatusFunctionProviderCallback = () => { };
        this.setFunctionProviderCallback =
            this.setFunctionProviderCallback.bind(this);
        this.setBatteryFunctionProviderCallback =
            this.setBatteryFunctionProviderCallback.bind(this);
        this.setModeFunctionProviderCallback =
            this.setModeFunctionProviderCallback.bind(this);
        this.setIsHomedFunctionProviderCallback =
            this.setIsHomedFunctionProviderCallback.bind(this);
        this.setRunStopFunctionProviderCallback =
            this.setRunStopFunctionProviderCallback.bind(this);
        this.setDrinkLockFunctionProviderCallback =
            this.setDrinkLockFunctionProviderCallback.bind(this);
        this.setLeaseStatusFunctionProviderCallback =
            this.setLeaseStatusFunctionProviderCallback.bind(this);
        this.setJointStateFunctionProviderCallback =
            this.setJointStateFunctionProviderCallback.bind(this);
    }

    /**
     * Handler for joint state messages with information about if individual
     * joints are in collision or at their limit.
     *
     * @param jointValues mapping of joint name to a pair of booleans for
     *                    [joint is within lower limit, joint is within upper limit]
     * @param effortValues mapping for joint name to pair of booleans for
     *                     [joint in collision at lower end, joint is in
     *                     collision at upper end]
     */
    checkValidJointState(
        robotPose: RobotPose,
        jointValues: ValidJointStateDict,
        effortValues: ValidJointStateDict
    ) {
        if (robotPose !== this.robotPose) {
            this.robotPose = robotPose;
        }

        // Remove existing values from list
        let change = false;
        Object.keys(jointValues).forEach((k) => {
            const key = k as ValidJoints;

            const same =
                key in this.inJointLimits
                    ? jointValues[key]![0] == this.inJointLimits[key]![0] &&
                    jointValues[key]![1] == this.inJointLimits[key]![1]
                    : false;
            // If same value, remove from dict so not passed to callback
            if (same) delete jointValues[key];
            else {
                change = true;
                this.inJointLimits[key] = jointValues[key];
            }
        });
        Object.keys(effortValues).forEach((k) => {
            const key = k as ValidJoints;
            const same =
                key in this.inCollision
                    ? effortValues[key]![0] == this.inCollision[key]![0] &&
                    effortValues[key]![1] == this.inCollision[key]![1]
                    : false;
            // If same value, remove from dict so not passed to callback
            if (same) delete effortValues[key];
            else {
                change = true;
                this.inCollision[key] = effortValues[key];
            }
        });

        // Call the callback when joint limits or in collition joints have changed.
        if (change && this.functionProviderCallback) {
            this.functionProviderCallback(
                this.inJointLimits,
                this.inCollision
            );
        }

        // Call the callback when a new joint state is received.
        if (this.jointStateFunctionProviderCallback) {
            this.jointStateFunctionProviderCallback(this.robotPose);
        }
    }

    /**
     * Records a callback from the function provider. The callback is called
     * whenever a joint state "at limit" or "in collision" changes.
     *
     * @param callback callback to function provider
     */
    setFunctionProviderCallback(
        callback: (
            inJointLimits: ValidJointStateDict,
            inCollision: ValidJointStateDict
        ) => void
    ) {
        this.functionProviderCallback = callback;
    }

    /**
     * Records a callback from the function provider. The callback is called
     * whenever a new joint state is received.
     *
     * @param callback callback to function provider
     */
    setJointStateFunctionProviderCallback(
        callback: (robotPose: RobotPose) => void
    ) {
        this.jointStateFunctionProviderCallback = callback;
    }

    setBatteryState(percentage: number, isCharging: boolean) {
        let change = Math.abs(this.batteryPercentage - percentage) > 0.005 || this.isCharging !== isCharging;
        if (change && this.batteryFunctionProviderCallback) {
            this.batteryPercentage = percentage;
            this.isCharging = isCharging;
            this.batteryFunctionProviderCallback(this.batteryPercentage, this.isCharging);
        }
    }

    setMode(mode: string) {
        this.mode = mode;
        if (this.modeFunctionProviderCallback)
            this.modeFunctionProviderCallback(this.mode);
    }

    setIsHomed(isHomed: boolean) {
        this.isHomed = isHomed;
        if (this.isHomedFunctionProviderCallback)
            this.isHomedFunctionProviderCallback(this.isHomed);
    }

    setRunStopState(enabled: boolean) {
        this.runStopEnabled = enabled;
        if (this.runStopFunctionProviderCallback)
            this.runStopFunctionProviderCallback(this.runStopEnabled);
    }

    setDrinkLockState(enabled: boolean) {
        this.drinkLockEnabled = enabled;
        if (this.drinkLockFunctionProviderCallback)
            this.drinkLockFunctionProviderCallback(this.drinkLockEnabled);
    }

    getDrinkLockState(): boolean {
        return this.drinkLockEnabled;
    }

    setLeaseStatus(holder: string, isDriverHolding: boolean) {
        this.leaseHolder = holder;
        this.leaseDriverHolding = isDriverHolding;
        if (this.leaseStatusFunctionProviderCallback)
            this.leaseStatusFunctionProviderCallback(this.leaseHolder, this.leaseDriverHolding);
    }

    getLeaseHolder(): string {
        return this.leaseHolder;
    }

    getLeaseDriverHolding(): boolean {
        return this.leaseDriverHolding;
    }

    setOdom(odom: ROSOdometry) {
        this.odom = odom;
    }

    /** Returns the latest odometry snapshot, or undefined if none has been received yet. */
    getOdom(): ROSOdometry | undefined {
        return this.odom;
    }

    /**
     * Records a callback from the function provider. The callback is called
     * whenever the battery voltage changes.
     *
     * @param callback callback to function provider
     */
    setBatteryFunctionProviderCallback(callback: (percentage: number, isCharging: boolean) => void) {
        this.batteryFunctionProviderCallback = callback;
    }

    /**
     * Records a callback from the function provider. The callback is called
     * whenever the driver's mode changes.
     *
     * @param callback callback to function provider
     */
    setModeFunctionProviderCallback(callback: (mode: string) => void) {
        this.modeFunctionProviderCallback = callback;
    }

    /**
     * Records a callback from the function provider. The callback is called
     * whenever the "is_homed" state changes.
     *
     * @param callback callback to function provider
     */
    setIsHomedFunctionProviderCallback(callback: (isHomed: boolean) => void) {
        this.isHomedFunctionProviderCallback = callback;
    }

    /**
     * Records a callback from the function provider. The callback is called
     * whenever the battery voltage changes.
     *
     * @param callback callback to function provider
     */
    setRunStopFunctionProviderCallback(callback: (enabled: boolean) => void) {
        this.runStopFunctionProviderCallback = callback;
    }

    /**
     * Records a callback from the DrinkLock function provider. The callback is
     * called whenever the robot's DrinkLock state changes.
     *
     * @param callback callback to function provider
     */
    setDrinkLockFunctionProviderCallback(callback: (enabled: boolean) => void) {
        this.drinkLockFunctionProviderCallback = callback;
    }

    /**
     * Records a callback from the function provider. The callback is called
     * whenever the lease status changes.
     *
     * @param callback callback to function provider
     */
    setLeaseStatusFunctionProviderCallback(callback: (holder: string, isDriverHolding: boolean) => void) {
        this.leaseStatusFunctionProviderCallback = callback;
    }

    /**
     * @returns current robot pose
     */
    getRobotPose(
        arm: boolean,
        lift: boolean,
        wrist_roll: boolean,
        wrist_pitch: boolean,
        wrist_yaw: boolean,
        gripper: boolean
    ): RobotPose {
        let filteredPose: RobotPose = {};
        if (arm) {
            filteredPose["arm_joint"] = this.robotPose["arm_joint"];
        }
        if (lift) {
            filteredPose["lift_joint"] = this.robotPose["lift_joint"];
        }
        if (wrist_roll) {
            filteredPose["wrist_roll_joint"] =
                this.robotPose["wrist_roll_joint"];
        }
        if (wrist_pitch) {
            filteredPose["wrist_pitch_joint"] =
                this.robotPose["wrist_pitch_joint"];
        }
        if (wrist_yaw) {
            filteredPose["wrist_yaw_joint"] = this.robotPose["wrist_yaw_joint"];
        }
        if (gripper) {
            filteredPose["gripper_joint"] = this.robotPose["gripper_joint"];
        }
        return filteredPose;
    }
}
