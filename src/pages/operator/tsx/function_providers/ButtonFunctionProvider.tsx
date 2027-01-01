import { isDrinkLockBlockedJoint } from "shared/drinkLock";
import {
    CollisionMonitorFeedback,
    JOINT_INCREMENTS,
    SpeedProfile,
    ValidJoints,
    ValidJointStateDict,
} from "shared/util";
import { ActionModeType } from "../utils/component_definitions";
import { clampTimedMoveMs } from "../utils/timed-move";
import { FunctionProvider } from "./FunctionProvider";

/**
 * Each of the possible buttons which could be on a button pad. The string is
 * the label of the button which appears in the tooltip.
 */
export enum ButtonPadButton {
    OmniForward = "Omni Forward",
    OmniBackward = "Omni Backward",
    StrafeLeft = "Strafe Left",
    StrafeRight = "Strafe Right",
    BaseForward = "Base Forward",
    BaseReverse = "Base Reverse",
    BaseRotateRight = "Base rotate right",
    BaseRotateLeft = "Base rotate left",
    ArmLift = "Arm lift",
    ArmLower = "Arm lower",
    ArmExtend = "Arm extend",
    ArmRetract = "Arm retract",
    GripperOpen = "Gripper open",
    GripperClose = "Gripper close",
    WristRotateIn = "Wrist rotate in",
    WristRotateOut = "Wrist rotate out",
    WristPitchUp = "Wrist pitch up",
    WristPitchDown = "Wrist pitch down",
    WristRollLeft = "Wrist roll left",
    WristRollRight = "Wrist roll right",
}

/** Button functions disabled while DrinkLock is active (wrist + gripper). */
export const DRINK_LOCK_DISABLED_BUTTONS = new Set<ButtonPadButton>([
    ButtonPadButton.WristRotateIn,
    ButtonPadButton.WristRotateOut,
    ButtonPadButton.WristPitchUp,
    ButtonPadButton.WristPitchDown,
    ButtonPadButton.WristRollLeft,
    ButtonPadButton.WristRollRight,
    ButtonPadButton.GripperOpen,
    ButtonPadButton.GripperClose,
]);

/** Button functions which require moving a joint in the negative direction. */
const negativeButtonPadFunctions = new Set<ButtonPadButton>([
    ButtonPadButton.OmniBackward,
    ButtonPadButton.StrafeRight,
    ButtonPadButton.BaseReverse,
    ButtonPadButton.BaseRotateRight,
    ButtonPadButton.ArmLower,
    ButtonPadButton.ArmRetract,
    ButtonPadButton.GripperClose,
    ButtonPadButton.WristRotateOut,
    ButtonPadButton.WristPitchUp,
    ButtonPadButton.WristRollLeft,
]);

/**
 * Sign of the velocity a button sends its joint: -1 for the buttons that move their
 * joint in the negative direction, 1 otherwise.
 */
export function buttonVelocitySign(button: ButtonPadButton): 1 | -1 {
    return negativeButtonPadFunctions.has(button) ? -1 : 1;
}

/** Functions called when the user interacts with a button. */
export type ButtonFunctions = {
    onClick: () => void;
    onRelease?: () => void;
    onLeave?: () => void;
};

/** State for a single button on a button pad. */
export enum ButtonState {
    Inactive = "inactive",
    Active = "active",
    Collision = "collision",
    Limit = "limit",
    CollisionMonitorSlowed = "collision-monitor-slowed",
    CollisionMonitorBlocked = "collision-monitor-blocked",
}

/** Base drive buttons, the only ones collision monitor feedback applies to. */
const BASE_DRIVE_BUTTONS = new Set<ButtonPadButton>([
    ButtonPadButton.OmniForward,
    ButtonPadButton.OmniBackward,
    ButtonPadButton.StrafeLeft,
    ButtonPadButton.StrafeRight,
    ButtonPadButton.BaseForward,
    ButtonPadButton.BaseReverse,
    ButtonPadButton.BaseRotateRight,
    ButtonPadButton.BaseRotateLeft,
]);

/** Shortest time collision monitor feedback stays up, so a quick tap still shows it. */
const COLLISION_MONITOR_FEEDBACK_MIN_MS = 800;

/**
 * After a press has been released, feedback arriving later than this no longer
 * belongs to it.
 */
const COLLISION_MONITOR_FEEDBACK_WINDOW_MS = 1500;

/** Mapping from each type of button pad button to the state for that button */
export type ButtonStateMap = Map<ButtonPadButton, ButtonState>;

/**
 * Provides functions for the button pads
 */
export class ButtonFunctionProvider extends FunctionProvider {
    private buttonStateMap: ButtonStateMap = new Map<
        ButtonPadButton,
        ButtonState
    >();

    /**
     * Callback function to update the button state map in the operator so it
     * can rerender the button pads.
     */
    private operatorCallback?: (buttonStateMap: ButtonStateMap) => void =
        undefined;

    /** Drive button last pressed, and when, so robot feedback can find it. */
    private lastDriveButton?: ButtonPadButton;
    private lastDrivePressAt = 0;

    /** Collision monitor feedback shown on one drive button. */
    private collisionMonitorFeedback?: {
        button: ButtonPadButton;
        state:
            | ButtonState.CollisionMonitorSlowed
            | ButtonState.CollisionMonitorBlocked;
        shownAt: number;
    };
    private collisionMonitorFeedbackClearTimer?: ReturnType<typeof setTimeout>;

    constructor() {
        super();
        this.provideFunctions = this.provideFunctions.bind(this);
        this.updateJointStates = this.updateJointStates.bind(this);
        this.setButtonActiveState = this.setButtonActiveState.bind(this);
        this.setButtonInactiveState = this.setButtonInactiveState.bind(this);
        this.updateCollisionMonitorFeedback =
            this.updateCollisionMonitorFeedback.bind(this);
    }

    /**
     * Shows what the collision monitor did to the latest base drive command on the
     * drive button that sent it: amber while slowed, red when blocked.
     *
     * Args:
     *     status: The robot's report for the current drive command.
     */
    public updateCollisionMonitorFeedback(status: CollisionMonitorFeedback) {
        if (status === "clear") {
            if (!this.collisionMonitorFeedback) return;
            const remaining =
                this.collisionMonitorFeedback.shownAt +
                COLLISION_MONITOR_FEEDBACK_MIN_MS -
                Date.now();
            if (remaining <= 0) {
                this.clearCollisionMonitorFeedback();
            } else {
                clearTimeout(this.collisionMonitorFeedbackClearTimer);
                this.collisionMonitorFeedbackClearTimer = setTimeout(
                    () => this.clearCollisionMonitorFeedback(),
                    remaining
                );
            }
            return;
        }

        const button = this.lastDriveButton;
        if (!button) return;
        // A flying-gripper heartbeat must not paint the last drive arrow.
        const ownsHeartbeat =
            this.isVelocityHeartbeatActive() &&
            this.activeButtonPadFunction === button;
        const isRecent =
            ownsHeartbeat ||
            Date.now() - this.lastDrivePressAt <=
                COLLISION_MONITOR_FEEDBACK_WINDOW_MS;
        if (!isRecent) return;

        clearTimeout(this.collisionMonitorFeedbackClearTimer);
        this.collisionMonitorFeedbackClearTimer = undefined;
        const state =
            status === "blocked"
                ? ButtonState.CollisionMonitorBlocked
                : ButtonState.CollisionMonitorSlowed;
        if (
            this.collisionMonitorFeedback?.button === button &&
            this.collisionMonitorFeedback.state === state
        ) {
            return;
        }
        this.collisionMonitorFeedback = { button, state, shownAt: Date.now() };
        this.notifyOperator();
    }

    /**
     * Records a drive button press; feedback on a different button is stale.
     *
     * Args:
     *     button: The drive button that started moving the base.
     */
    private noteDrivePress(button: ButtonPadButton) {
        this.lastDriveButton = button;
        this.lastDrivePressAt = Date.now();
        if (
            this.collisionMonitorFeedback &&
            this.collisionMonitorFeedback.button !== button
        ) {
            this.clearCollisionMonitorFeedback();
        }
    }

    /** Removes any collision monitor feedback and tells the operator. */
    private clearCollisionMonitorFeedback() {
        clearTimeout(this.collisionMonitorFeedbackClearTimer);
        this.collisionMonitorFeedbackClearTimer = undefined;
        if (!this.collisionMonitorFeedback) return;
        this.collisionMonitorFeedback = undefined;
        this.notifyOperator();
    }

    /** Sends the button states, with any collision monitor feedback overlaid, to the operator. */
    private notifyOperator() {
        if (!this.operatorCallback) return;
        const feedback = this.collisionMonitorFeedback;
        const baseState = feedback
            ? this.buttonStateMap.get(feedback.button)
            : undefined;
        if (
            !feedback ||
            baseState === ButtonState.Collision ||
            baseState === ButtonState.Limit
        ) {
            this.operatorCallback(this.buttonStateMap);
            return;
        }
        const merged = new Map(this.buttonStateMap);
        merged.set(feedback.button, feedback.state);
        this.operatorCallback(merged);
    }

    /**
     * Takes joint states and updates the button state map based on which joints
     * are in collision or at their limit. If the currently active button enters
     * a limit or collision state, its motion is stopped immediately while
     * preserving the limit or collision indicator on the button.
     *
     * Args:
     *     inJointLimit: Dictionary of joints whose limit booleans have changed.
     *     inCollision: Dictionary of joints whose collision booleans have changed.
     */
    public updateJointStates(
        inJointLimit: ValidJointStateDict,
        inCollision: ValidJointStateDict
    ) {
        const allJointKeys = Array.from(
            new Set([...Object.keys(inCollision), ...Object.keys(inJointLimit)])
        ) as ValidJoints[];

        const targetButtonStates = new Map<ButtonPadButton, ButtonState>();

        allJointKeys.forEach((key) => {
            const buttons = getButtonsFromJointName(key);
            if (!buttons) return;

            const [buttonNeg, buttonPos] = buttons;
            const collisionTuple = inCollision[key];
            const limitTuple = inJointLimit[key];

            const [inCollisionNeg, inCollisionPos] = collisionTuple || [];
            const [inLimitNeg, inLimitPos] = limitTuple || [];

            const updateTargetState = (
                btn: ButtonPadButton,
                isCollision?: boolean,
                isWithinLimit?: boolean
            ) => {
                const currentTarget = targetButtonStates.get(btn) || ButtonState.Inactive;

                if (isCollision === true) {
                    targetButtonStates.set(btn, ButtonState.Collision);
                } else if (isWithinLimit === false && currentTarget !== ButtonState.Collision) {
                    targetButtonStates.set(btn, ButtonState.Limit);
                }
            };

            updateTargetState(buttonNeg, inCollisionNeg, inLimitNeg);
            updateTargetState(buttonPos, inCollisionPos, inLimitPos);
        });

        const buttonsToUpdate = new Set([
            ...Array.from(targetButtonStates.keys()),
            ...Array.from(this.buttonStateMap.keys()).filter(k =>
                this.buttonStateMap.get(k) === ButtonState.Collision ||
                this.buttonStateMap.get(k) === ButtonState.Limit
            )
        ]);

        let shouldStopActive = false;
        buttonsToUpdate.forEach(btn => {
            const targetState = targetButtonStates.get(btn) || ButtonState.Inactive;
            const currentState = this.buttonStateMap.get(btn) || ButtonState.Inactive;

            if (targetState === ButtonState.Collision || targetState === ButtonState.Limit) {
                if (currentState !== targetState) {
                    console.log(`[ButtonProvider] Setting ${btn} to state: ${targetState}`);
                    this.buttonStateMap.set(btn, targetState);
                }
                if (this.activeButtonPadFunction === btn) {
                    shouldStopActive = true;
                }
            } else {
                if (currentState === ButtonState.Collision || currentState === ButtonState.Limit) {
                    this.buttonStateMap.set(btn, ButtonState.Inactive);
                }
            }
        });

        if (shouldStopActive) {
            this.stopCurrentAction(true);
        }

        this.notifyOperator();
    }

    /**
     * The state a button is in now, without collision monitor feedback.
     *
     * Args:
     *     button: The button to look up.
     */
    public getButtonState(button: ButtonPadButton): ButtonState {
        return this.buttonStateMap.get(button) ?? ButtonState.Inactive;
    }

    /**
     * Sets the local pointer to the operator's callback function, to be called
     * whenever the button state map updates.
     *
     * @param callback operator's callback function to update the button state map
     */
    public setOperatorCallback(
        callback: (buttonStateMap: ButtonStateMap) => void
    ) {
        this.operatorCallback = callback;
    }

    /**
     * Sets a type of a button pad button to active.
     *
     * @param buttonType the button pad button to set active
     */
    private setButtonActiveState(buttonType: ButtonPadButton) {
        const currentState = this.buttonStateMap.get(buttonType);

        // Don't set to active if in collision or at it's limit
        if (
            currentState === ButtonState.Collision ||
            currentState === ButtonState.Limit
        )
            return;

        this.buttonStateMap.set(buttonType, ButtonState.Active);
        this.notifyOperator();
    }

    /**
     * Sets a type of a button pad button to inactive.
     *
     * @param buttonType the button pad button to set active
     */
    private setButtonInactiveState(buttonType: ButtonPadButton) {
        const currentState = this.buttonStateMap.get(buttonType);

        // Don't set to inactive if in collision or at it's limit
        if (
            currentState === ButtonState.Collision ||
            currentState === ButtonState.Limit ||
            currentState === ButtonState.Inactive
        )
            return;

        this.buttonStateMap.set(buttonType, ButtonState.Inactive);
        this.notifyOperator();
    }

    /**
     * Releases any active or latched button states in {@link buttonStateMap} while preserving
     * {@link ButtonState.Collision} and {@link ButtonState.Limit} entries.
     */
    protected onActionStopped(): void {
        let changed = false;

        if (this.activeButtonPadFunction !== undefined) {
            const currentState = this.buttonStateMap.get(this.activeButtonPadFunction);
            if (
                currentState !== ButtonState.Collision &&
                currentState !== ButtonState.Limit &&
                currentState !== ButtonState.Inactive
            ) {
                this.buttonStateMap.set(this.activeButtonPadFunction, ButtonState.Inactive);
                changed = true;
            }
            this.activeButtonPadFunction = undefined;
        }

        this.buttonStateMap.forEach((state, btn) => {
            if (state === ButtonState.Active) {
                this.buttonStateMap.set(btn, ButtonState.Inactive);
                changed = true;
            }
        });

        if (changed) this.notifyOperator();
    }

    /**
     * Wraps a button's action so drive buttons record their press for collision
     * monitor feedback.
     *
     * Args:
     *     button: The button the action belongs to.
     *     action: The action to run on press.
     *
     * Returns:
     *     The action, recording the press first when the button drives the base.
     */
    private trackDrivePress(
        button: ButtonPadButton,
        action: () => void
    ): () => void {
        if (!BASE_DRIVE_BUTTONS.has(button)) return action;
        return () => {
            this.noteDrivePress(button);
            action();
        };
    }

    /**
     * Stops any currently executing movement action and releases active or latched button states.
     */
    public disableActiveButton(): void {
        this.stopCurrentAction(true);
    }

    /**
     * Simulates press-and-hold on a ButtonPad for durationMs.
     * Also, VC automatically sets ActionMode to PressAndHold.
     *
     * Args:
     *     buttonPadButton: The button pad action to execute.
     *     durationMs: Duration in milliseconds to hold the action.
     *     speedProfile: Optional speed profile override for voice commands.
     *
     * Returns:
     *     True if the action was started, false if the robot is disconnected.
     */
    public timedButtonPadPress(
        buttonPadButton: ButtonPadButton,
        durationMs: number,
        speedProfile?: SpeedProfile,
    ): boolean {
        if (!FunctionProvider.remoteRobot) {
            return false;
        }
        if (
            FunctionProvider.remoteRobot.sensors.getDrinkLockState() &&
            DRINK_LOCK_DISABLED_BUTTONS.has(buttonPadButton)
        ) {
            return false;
        }

        const clampedMs = clampTimedMoveMs(durationMs);
        FunctionProvider.stopAllActions(true);
        const functs = this.provideFunctions(buttonPadButton, speedProfile);
        functs.onClick();
        this.timedVoiceMoveActive = true;
        this.activeButtonPadFunction = buttonPadButton;

        this.timedVoiceMoveTimer = setTimeout(() => {
            this.timedVoiceMoveTimer = undefined;
            this.timedVoiceMoveActive = false;
            functs.onRelease?.();
            this.stopCurrentAction(true);
        }, clampedMs);
        return true;
    }

    /**
     * Takes a ButtonPadFunction which indicates the type of button (e.g. drive
     * base forward, lift arm), and returns a set of functions to execute when
     * the user interacts with the button.
     *
     * Args:
     *     buttonPadFunction: The {@link ButtonPadButton} to bind.
     *     speedProfile: Speed to resolve the joint velocity at; defaults to the
     *         interface's current setting. Voice moves pass the speed their command
     *         named, which leaves the speedometer untouched.
     *
     * Returns:
     *     The {@link ButtonFunctions} for the button.
     */
    public provideFunctions(
        buttonPadFunction: ButtonPadButton,
        speedProfile?: SpeedProfile,
    ): ButtonFunctions {
        let action: () => void;
        const isAtLimitOrCollision = () => {
            const state = this.buttonStateMap.get(buttonPadFunction);
            return state === ButtonState.Collision || state === ButtonState.Limit;
        };
        const isBlockedByDrinkLock = () =>
            Boolean(FunctionProvider.remoteRobot?.sensors.getDrinkLockState()) &&
            isDrinkLockBlockedJoint(getJointNameFromButtonFunction(buttonPadFunction));
        const onLeave = () => {
            this.stopCurrentAction(true);
            this.setButtonInactiveState(buttonPadFunction);
        };

        const jointName: ValidJoints =
            getJointNameFromButtonFunction(buttonPadFunction);
        const multiplier: number = negativeButtonPadFunctions.has(
            buttonPadFunction
        )
            ? -1
            : 1;
        const jointVelocity = FunctionProvider.jointVelocityAt(
            jointName,
            speedProfile ?? FunctionProvider.speedProfile,
        );
        if (jointVelocity === undefined) {
            throw new Error(`ButtonFunctionProvider::provideFunctions: Velocity for joint ${jointName} is undefined!`);
        }
        const velocity = multiplier * jointVelocity;

        const jointIncrement = JOINT_INCREMENTS[jointName];
        if (jointIncrement === undefined) {
            throw new Error(`ButtonFunctionProvider::provideFunctions: Increment for joint ${jointName} is undefined!`);
        }
        const increment =
            multiplier * jointIncrement * FunctionProvider.velocityScale;

        switch (FunctionProvider.actionMode) {
            case ActionModeType.StepActions:
                switch (buttonPadFunction) {
                    case ButtonPadButton.OmniForward:
                    case ButtonPadButton.OmniBackward:
                    case ButtonPadButton.BaseForward:
                    case ButtonPadButton.BaseReverse:
                        action = () => this.setBaseVelocity(velocity, 0.0, 0.0);
                        break;
                    case ButtonPadButton.StrafeLeft:
                    case ButtonPadButton.StrafeRight:
                        action = () => this.setBaseVelocity(0.0, velocity, 0.0);
                        break;
                    case ButtonPadButton.BaseRotateLeft:
                    case ButtonPadButton.BaseRotateRight:
                        action = () => this.setBaseVelocity(0.0, 0.0, velocity);
                        break;
                    case ButtonPadButton.ArmLower:
                    case ButtonPadButton.ArmLift:
                    case ButtonPadButton.ArmExtend:
                    case ButtonPadButton.ArmRetract:
                    case ButtonPadButton.WristRotateIn:
                    case ButtonPadButton.WristRotateOut:
                    case ButtonPadButton.WristPitchUp:
                    case ButtonPadButton.WristPitchDown:
                    case ButtonPadButton.WristRollLeft:
                    case ButtonPadButton.WristRollRight:
                    case ButtonPadButton.GripperOpen:
                    case ButtonPadButton.GripperClose:
                        action = () =>
                            this.incrementalJointMove(jointName, increment);
                        break;
                }
                action = this.trackDrivePress(buttonPadFunction, action);
                return {
                    onClick: () => {
                        if (isAtLimitOrCollision() || isBlockedByDrinkLock()) return;
                        action();
                        this.setButtonActiveState(buttonPadFunction);
                        // Set button state inactive after 1 second
                        setTimeout(() => {
                            this.setButtonInactiveState(buttonPadFunction);
                            this.setBaseVelocity(0.0, 0.0, 0.0);
                        }, 1000);
                    },
                    // onLeave: onLeave,
                };
            case ActionModeType.PressAndHold:
            case ActionModeType.ClickClick:
                switch (buttonPadFunction) {
                    case ButtonPadButton.OmniForward:
                    case ButtonPadButton.OmniBackward:
                    case ButtonPadButton.BaseForward:
                    case ButtonPadButton.BaseReverse:
                        action = () => this.setBaseVelocity(velocity, 0.0, 0.0);
                        break;
                    case ButtonPadButton.StrafeLeft:
                    case ButtonPadButton.StrafeRight:
                        action = () => this.setBaseVelocity(0.0, velocity, 0.0);
                        break;
                    case ButtonPadButton.BaseRotateLeft:
                    case ButtonPadButton.BaseRotateRight:
                        action = () => this.setBaseVelocity(0.0, 0.0, velocity);
                        break;

                    case ButtonPadButton.ArmLower:
                    case ButtonPadButton.ArmLift:
                    case ButtonPadButton.ArmExtend:
                    case ButtonPadButton.ArmRetract:
                    case ButtonPadButton.WristRotateIn:
                    case ButtonPadButton.WristRotateOut:
                    case ButtonPadButton.WristPitchUp:
                    case ButtonPadButton.WristPitchDown:
                    case ButtonPadButton.WristRollLeft:
                    case ButtonPadButton.WristRollRight:
                    case ButtonPadButton.GripperOpen:
                    case ButtonPadButton.GripperClose:
                        action = () =>
                            this.continuousJointMovement(jointName, velocity);
                        break;
                }
                action = this.trackDrivePress(buttonPadFunction, action);

                return FunctionProvider.actionMode ===
                    ActionModeType.PressAndHold
                    ? {
                        onClick: () => {
                            if (isAtLimitOrCollision() || isBlockedByDrinkLock()) return;
                            action();
                            this.setButtonActiveState(buttonPadFunction);
                        },
                        // For press-release, stop when button released
                        onRelease: () => {
                            this.stopCurrentAction(true);
                            this.setButtonInactiveState(buttonPadFunction);
                        },
                        onLeave: onLeave,
                    }
                    : {
                        // For click-click, stop if button already active
                        onClick: () => {
                            const isMoving = this.isVelocityHeartbeatActive();
                            const isSameButton =
                                this.activeButtonPadFunction === buttonPadFunction;

                            // If the robot is moving and the same button is pressed,
                            // stop and set the button to inactive.
                            if (isMoving && isSameButton) {
                                this.stopCurrentAction(true);
                                return;
                            }

                            // If the target button is in collision, at its limit, or DrinkLocked,
                            // stop any existing motion and do not start moving.
                            if (isAtLimitOrCollision() || isBlockedByDrinkLock()) {
                                if (isMoving) {
                                    this.stopCurrentAction(true);
                                }
                                return;
                            }

                            // Stop any previous active button and start the newly tapped button.
                            if (isMoving) {
                                this.stopCurrentAction(true);
                            }
                            action();
                            this.activeButtonPadFunction = buttonPadFunction;
                            this.setButtonActiveState(buttonPadFunction);
                        },
                        // onLeave: onLeave,
                    };
        }
    }
}

/**
 * Uses the name of a joint on the robot to get the two related button pad buttons.
 *
 * @param jointName the name of the joint
 * @returns both of the corresponding button types (for moving the joint in the
 * negative or positive direction respectively)
 */
function getButtonsFromJointName(
    jointName: ValidJoints
): [ButtonPadButton, ButtonPadButton] | undefined {
    switch (jointName) {
        case "gripper_joint":
            return [ButtonPadButton.GripperClose, ButtonPadButton.GripperOpen];
        case "arm_joint":
        case "wrist_extension":
            return [ButtonPadButton.ArmRetract, ButtonPadButton.ArmExtend];
        case "lift_joint":
            return [ButtonPadButton.ArmLower, ButtonPadButton.ArmLift];
        case "wrist_roll_joint":
            return [
                ButtonPadButton.WristRollLeft,
                ButtonPadButton.WristRollRight,
            ];
        case "wrist_pitch_joint":
            return [
                ButtonPadButton.WristPitchUp,
                ButtonPadButton.WristPitchDown,
            ];
        case "wrist_yaw_joint":
            return [
                ButtonPadButton.WristRotateOut,
                ButtonPadButton.WristRotateIn,
            ];
        case "translate_mobile_base":
            return [ButtonPadButton.BaseReverse, ButtonPadButton.BaseForward];
        case "rotate_mobile_base":
            return [
                ButtonPadButton.BaseRotateRight,
                ButtonPadButton.BaseRotateLeft,
            ];
        default:
            return undefined;
    }
}

/**
 * Uses the type of a button pad button to get the corresponding joint name.
 *
 * @param buttonType the type of button in a button pad
 * @returns the name of the corresponding joint
 */
function getJointNameFromButtonFunction(
    buttonType: ButtonPadButton
): ValidJoints {
    switch (buttonType) {
        case ButtonPadButton.OmniForward:
        case ButtonPadButton.OmniBackward:
        case ButtonPadButton.StrafeLeft:
        case ButtonPadButton.StrafeRight:
        case ButtonPadButton.BaseReverse:
        case ButtonPadButton.BaseForward:
            return "translate_mobile_base";

        case ButtonPadButton.BaseRotateLeft:
        case ButtonPadButton.BaseRotateRight:
            return "rotate_mobile_base";

        case ButtonPadButton.ArmLower:
        case ButtonPadButton.ArmLift:
            return "lift_joint";

        case ButtonPadButton.ArmRetract:
        case ButtonPadButton.ArmExtend:
            return "arm_joint";

        case ButtonPadButton.GripperClose:
        case ButtonPadButton.GripperOpen:
            return "gripper_joint";

        case ButtonPadButton.WristRollLeft:
        case ButtonPadButton.WristRollRight:
            return "wrist_roll_joint";

        case ButtonPadButton.WristPitchUp:
        case ButtonPadButton.WristPitchDown:
            return "wrist_pitch_joint";

        case ButtonPadButton.WristRotateIn:
        case ButtonPadButton.WristRotateOut:
            return "wrist_yaw_joint";

        default:
            throw Error("unknown button pad function" + buttonType);
    }
}
