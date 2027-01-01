/**
 * Every degree of freedom on one screen: the omnibase as a joystick (eight directions
 * and turning, with Stop in the middle), the lift and arm beside it, and the wrist and
 * gripper below. Used by the Big Buttons view and the AI view's manual controls.
 *
 * Single-joint buttons go through ButtonFunctionProvider exactly like the Classic pads,
 * so they share its action modes, limit and collision states and collision monitor
 * feedback. Diagonals move two base axes at once, which no pad button can, so they go
 * through the teleop mixer with the same action-mode behaviour.
 */

import React from "react";
import armDownIcon from "operator/icons/ArmDown.svg";
import armExtendIcon from "operator/icons/ArmExtend.svg";
import armRetractIcon from "operator/icons/ArmRetract.svg";
import armUpIcon from "operator/icons/ArmUp.svg";
import gripperCloseIcon from "operator/icons/GripperClose.svg";
import gripperOpenIcon from "operator/icons/GripperOpen.svg";
import rotateLeftIcon from "operator/icons/RotateLeft.svg";
import rotateRightIcon from "operator/icons/RotateRight.svg";
import wristPitchDownIcon from "operator/icons/WristPitchDown.svg";
import wristPitchUpIcon from "operator/icons/WristPitchUp.svg";
import wristRollLeftIcon from "operator/icons/WristRollLeft.svg";
import wristRollRightIcon from "operator/icons/WristRollRight.svg";
import wristYawLeftIcon from "operator/icons/WristYawLeft.svg";
import wristYawRightIcon from "operator/icons/WristYawRight.svg";
import { buttonFunctionProvider } from "../..";
import {
    ButtonPadButton,
    ButtonState,
    ButtonStateMap,
    DRINK_LOCK_DISABLED_BUTTONS,
} from "../../function_providers/ButtonFunctionProvider";
import { FunctionProvider } from "../../function_providers/FunctionProvider";
import { AXES } from "../../teleop_input/bindings";
import {
    AxisValues,
    MixerSnapshot,
    teleopInputMixer,
    useMixerSnapshot,
} from "../../teleop_input/TeleopInputMixer";
import { ActionModeType } from "../../utils/component_definitions";
import { BigButton } from "./BigButton";
import type { RobotStatus } from "./useRobotStatus";

export type MotionGroup = "base" | "arm" | "wrist" | "gripper";

/** How long a diagonal moves for in Step mode or from an accessible tap, as the pads do. */
const STEP_MS = 1000;

/**
 * A press shorter than this in Press-Hold mode is a tap, and nudges one step instead of
 * barely moving. iOS Voice Control's "Tap" is such a press.
 */
const QUICK_TAP_MS = 180;

interface ButtonSpec {
    kind: "button";
    button: ButtonPadButton;
    label: string;
    icon: React.ReactNode;
    keyHint?: string;
}

interface DiagonalSpec {
    kind: "diagonal";
    id: string;
    values: AxisValues;
    label: string;
    icon: React.ReactNode;
    keyHint?: string;
}

type MotionSpec = ButtonSpec | DiagonalSpec;

const img = (src: string) => <img src={src} alt="" draggable={false} />;
const arrow = (deg: number) => (
    <svg viewBox="0 0 24 24" width="100%" height="100%" style={{ transform: `rotate(${deg}deg)` }}>
        <path d="M12 4 L19 12 H14.5 V20 H9.5 V12 H5 Z" fill="currentColor" />
    </svg>
);

/** The key each single button's direction is bound to. */
const KEY_FOR_BUTTON = new Map<ButtonPadButton, string>();
/** The mixer direction ("axis:+") each single button moves. */
const DIRECTION_FOR_BUTTON = new Map<ButtonPadButton, string>();
for (const axis of AXES) {
    KEY_FOR_BUTTON.set(axis.posButton, axis.pos);
    KEY_FOR_BUTTON.set(axis.negButton, axis.neg);
    DIRECTION_FOR_BUTTON.set(axis.posButton, `${axis.id}:+`);
    DIRECTION_FOR_BUTTON.set(axis.negButton, `${axis.id}:-`);
}

const B = ButtonPadButton;
const single = (button: ButtonPadButton, label: string, icon: React.ReactNode): ButtonSpec => ({
    kind: "button",
    button,
    label,
    icon,
    keyHint: KEY_FOR_BUTTON.get(button),
});
const diagonal = (id: string, x: 1 | -1, y: 1 | -1, label: string, deg: number, keys: string): DiagonalSpec => ({
    kind: "diagonal",
    id,
    values: { "base-x": x, "base-y": y },
    label,
    icon: arrow(deg),
    keyHint: keys,
});

export const MOTION = {
    turnLeft: single(B.BaseRotateLeft, "Turn left", img(rotateLeftIcon)),
    turnRight: single(B.BaseRotateRight, "Turn right", img(rotateRightIcon)),
    forward: single(B.OmniForward, "Forward", arrow(0)),
    back: single(B.OmniBackward, "Back", arrow(180)),
    left: single(B.StrafeLeft, "Left", arrow(-90)),
    right: single(B.StrafeRight, "Right", arrow(90)),
    forwardLeft: diagonal("fl", 1, 1, "Forward left", -45, "W+A"),
    forwardRight: diagonal("fr", 1, -1, "Forward right", 45, "W+D"),
    backLeft: diagonal("bl", -1, 1, "Back left", -135, "S+A"),
    backRight: diagonal("br", -1, -1, "Back right", 135, "S+D"),
    liftUp: single(B.ArmLift, "Lift up", img(armUpIcon)),
    liftDown: single(B.ArmLower, "Lift down", img(armDownIcon)),
    armOut: single(B.ArmExtend, "Arm out", img(armExtendIcon)),
    armIn: single(B.ArmRetract, "Arm in", img(armRetractIcon)),
    wristLeft: single(B.WristRotateIn, "Wrist left", img(wristYawLeftIcon)),
    wristRight: single(B.WristRotateOut, "Wrist right", img(wristYawRightIcon)),
    wristUp: single(B.WristPitchUp, "Wrist up", img(wristPitchUpIcon)),
    wristDown: single(B.WristPitchDown, "Wrist down", img(wristPitchDownIcon)),
    rollLeft: single(B.WristRollLeft, "Roll left", img(wristRollLeftIcon)),
    rollRight: single(B.WristRollRight, "Roll right", img(wristRollRightIcon)),
    openGripper: single(B.GripperOpen, "Open gripper", img(gripperOpenIcon)),
    closeGripper: single(B.GripperClose, "Close gripper", img(gripperCloseIcon)),
} satisfies Record<string, MotionSpec>;

/** Joints the Classic pads disable until the robot is homed. */
const NEEDS_HOMING = new Set<ButtonPadButton>([
    B.ArmLower, B.ArmLift, B.ArmExtend, B.ArmRetract,
    B.WristRotateIn, B.WristRotateOut, B.GripperOpen, B.GripperClose,
]);

// ------------------------------------------------------------------ dispatch

let latchedDiagonal: string | undefined;
/** When each button was pressed. Handlers are rebuilt every render, so this lives here. */
const pressedAt = new Map<string, number>();

/**
 * Press, release and accessible-tap handlers for a button in the current action mode.
 *
 * Args:
 *     spec: The button.
 *     actionMode: Press-Hold, Tap-Tap or Step.
 */
export function motionHandlers(spec: MotionSpec, actionMode: ActionModeType) {
    if (spec.kind === "button") {
        const functions = () => buttonFunctionProvider.provideFunctions(spec.button);
        const step = () => {
            // A click from assistive technology cannot hold: nudge, as Step mode does.
            const saved = FunctionProvider.actionMode;
            FunctionProvider.actionMode = ActionModeType.StepActions;
            try {
                buttonFunctionProvider.provideFunctions(spec.button).onClick();
            } finally {
                FunctionProvider.actionMode = saved;
            }
        };
        if (actionMode === ActionModeType.PressAndHold) {
            return {
                onPress: () => {
                    pressedAt.set(spec.label, Date.now());
                    functions().onClick();
                },
                onRelease: () => {
                    const f = functions();
                    (f.onRelease ?? f.onLeave)?.();
                    if (Date.now() - (pressedAt.get(spec.label) ?? 0) < QUICK_TAP_MS) step();
                },
                onAccessibleTap: step,
            };
        }
        // Tap-Tap toggles, Step nudges: both act on the press alone.
        return {
            onPress: () => functions().onClick(),
            onRelease: undefined,
            onAccessibleTap: () => functions().onClick(),
        };
    }

    const pulse = () => {
        latchedDiagonal = undefined;
        teleopInputMixer.pulse("screen", spec.values, STEP_MS);
    };
    if (actionMode === ActionModeType.PressAndHold) {
        return {
            onPress: () => {
                pressedAt.set(spec.label, Date.now());
                latchedDiagonal = undefined;
                teleopInputMixer.setSource("screen", spec.values);
            },
            onRelease: () => {
                teleopInputMixer.clearSource("screen");
                if (Date.now() - (pressedAt.get(spec.label) ?? 0) < QUICK_TAP_MS) pulse();
            },
            onAccessibleTap: pulse,
        };
    }
    if (actionMode === ActionModeType.ClickClick) {
        const toggle = () => {
            if (latchedDiagonal === spec.id && teleopInputMixer.hasSource("screen")) {
                latchedDiagonal = undefined;
                FunctionProvider.stopAllActions(true);
                return;
            }
            FunctionProvider.stopAllActions(true);
            latchedDiagonal = spec.id;
            teleopInputMixer.setSource("screen", spec.values);
        };
        return { onPress: toggle, onRelease: undefined, onAccessibleTap: toggle };
    }
    return { onPress: pulse, onRelease: undefined, onAccessibleTap: pulse };
}

function isActive(spec: MotionSpec, map: ButtonStateMap | undefined, mixer: MixerSnapshot): boolean {
    if (spec.kind === "button") {
        const direction = DIRECTION_FOR_BUTTON.get(spec.button);
        return map?.get(spec.button) === ButtonState.Active || Boolean(direction && mixer.active.has(direction));
    }
    const x = `base-x:${spec.values["base-x"]! > 0 ? "+" : "-"}`;
    const y = `base-y:${spec.values["base-y"]! > 0 ? "+" : "-"}`;
    return mixer.active.has(x) && mixer.active.has(y);
}

function feedbackOf(spec: MotionSpec, map: ButtonStateMap | undefined) {
    if (spec.kind !== "button") return undefined;
    switch (map?.get(spec.button)) {
        case ButtonState.Limit:
            return "limit" as const;
        case ButtonState.Collision:
            return "collision" as const;
        case ButtonState.CollisionMonitorSlowed:
            return "slowed" as const;
        case ButtonState.CollisionMonitorBlocked:
            return "blocked" as const;
    }
    return undefined;
}

function disabledReason(spec: MotionSpec, status: RobotStatus): string | undefined {
    if (status.isRunStopped) return "Run-stop is on";
    if (spec.kind !== "button") return undefined;
    if (!status.isHomed && NEEDS_HOMING.has(spec.button)) return "Home the robot first";
    if (status.isDrinkLocked && DRINK_LOCK_DISABLED_BUTTONS.has(spec.button)) return "DrinkLock is on";
    if (
        (spec.button === B.GripperOpen || spec.button === B.GripperClose) &&
        status.toolMetadata?.isActuated === false
    ) {
        return "This tool has no gripper";
    }
    return undefined;
}

// ---------------------------------------------------------------- component

export interface MotionPadProps {
    status: RobotStatus;
    actionMode: ActionModeType;
    groups?: Partial<Record<MotionGroup, boolean>>;
    showKeyHints?: boolean;
    dwellMs?: number;
    /** compact: the AI view's drawer. */
    variant?: "full" | "compact";
    /** Disable everything, e.g. while the cameras are covered. */
    disabled?: boolean;
}

export const MotionPad = ({
    status,
    actionMode,
    groups = {},
    showKeyHints,
    dwellMs,
    variant = "full",
    disabled,
}: MotionPadProps) => {
    const mixer = useMixerSnapshot();
    const show = { base: true, arm: true, wrist: true, gripper: true, ...groups };

    const render = (spec: MotionSpec, area: string) => {
        const reason = disabled ? "Unavailable right now" : disabledReason(spec, status);
        const handlers = motionHandlers(spec, actionMode);
        return (
            <BigButton
                key={area}
                className={`ov-area-${area}`}
                label={spec.label}
                icon={spec.icon}
                keyHint={spec.keyHint}
                showKeyHint={showKeyHints}
                active={isActive(spec, status.buttonStateMap, mixer)}
                feedback={feedbackOf(spec, status.buttonStateMap)}
                disabled={Boolean(reason)}
                disabledReason={reason}
                dwellMs={dwellMs}
                {...handlers}
            />
        );
    };

    const stop = (
        <BigButton
            key="stop"
            className="ov-area-stop"
            tone="stop"
            label="Stop"
            keyHint="Space"
            showKeyHint={showKeyHints}
            icon={
                <svg viewBox="0 0 24 24" width="100%" height="100%">
                    <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" />
                </svg>
            }
            dwellMs={dwellMs}
            onPress={() => FunctionProvider.stopAllActions(true)}
        />
    );

    const driveAreas =
        show.base && show.arm
            ? ['"tl fl f fr tr"', '"lu l stop r ao"', '"ld bl b br ai"']
            : show.base
              ? ['"tl fl f fr tr"', '". l stop r ."', '". bl b br ."']
              : ['"lu ao"', '"ld ai"', '"stop stop"'];
    const handAreas =
        show.wrist && show.gripper
            ? ['"wl wu rl go"', '"wr wd rr gc"']
            : show.wrist
              ? ['"wl wu rl"', '"wr wd rr"']
              : ['"go"', '"gc"'];
    const gridStyle = (areas: string[]): React.CSSProperties => ({
        gridTemplateAreas: areas.join(" "),
        gridTemplateColumns: `repeat(${areas[0].split(" ").length}, var(--ov-btn))`,
        gridTemplateRows: `repeat(${areas.length}, var(--ov-btn-h))`,
    });

    return (
        <div className={`ov-motion ov-motion--${variant}`} role="group" aria-label="Robot controls">
            {(show.base || show.arm) && (
                <div className="ov-drive" style={gridStyle(driveAreas)} role="group" aria-label="Base, lift and arm">
                    {show.base && (
                        <>
                            {render(MOTION.turnLeft, "tl")}
                            {render(MOTION.forwardLeft, "fl")}
                            {render(MOTION.forward, "f")}
                            {render(MOTION.forwardRight, "fr")}
                            {render(MOTION.turnRight, "tr")}
                            {render(MOTION.left, "l")}
                            {stop}
                            {render(MOTION.right, "r")}
                            {render(MOTION.backLeft, "bl")}
                            {render(MOTION.back, "b")}
                            {render(MOTION.backRight, "br")}
                        </>
                    )}
                    {show.arm && (
                        <>
                            {render(MOTION.liftUp, "lu")}
                            {render(MOTION.liftDown, "ld")}
                            {render(MOTION.armOut, "ao")}
                            {render(MOTION.armIn, "ai")}
                        </>
                    )}
                    {!show.base && stop}
                </div>
            )}
            {(show.wrist || show.gripper) && (
                <div className="ov-hand" style={gridStyle(handAreas)} role="group" aria-label="Wrist and gripper">
                    {show.wrist && (
                        <>
                            {render(MOTION.wristLeft, "wl")}
                            {render(MOTION.wristRight, "wr")}
                            {render(MOTION.wristUp, "wu")}
                            {render(MOTION.wristDown, "wd")}
                            {render(MOTION.rollLeft, "rl")}
                            {render(MOTION.rollRight, "rr")}
                        </>
                    )}
                    {show.gripper && (
                        <>
                            {render(MOTION.openGripper, "go")}
                            {render(MOTION.closeGripper, "gc")}
                        </>
                    )}
                </div>
            )}
        </div>
    );
};
