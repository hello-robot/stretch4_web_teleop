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

/**
 * An icon, moved so its drawing sits in the middle of the button.
 *
 * Args:
 *     src: The icon.
 *     dx, dy: How far its drawing is off-centre within the file, as a fraction of its
 *         size (measured from the painted pixels); the icon is shifted back by as much.
 */
const img = (src: string, dx = 0, dy = 0) => (
    <img
        src={src}
        alt=""
        draggable={false}
        style={
            dx || dy
                ? { transform: `translate(${-dx * 100}%, ${-dy * 100}%)` }
                : undefined
        }
    />
);
const arrow = (deg: number) => (
    <svg
        viewBox="0 0 24 24"
        width="100%"
        height="100%"
        style={{ transform: `rotate(${deg}deg)` }}
    >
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
const single = (
    button: ButtonPadButton,
    label: string,
    icon: React.ReactNode
): ButtonSpec => ({
    kind: "button",
    button,
    label,
    icon,
    keyHint: KEY_FOR_BUTTON.get(button),
});
const diagonal = (
    id: string,
    x: 1 | -1,
    y: 1 | -1,
    label: string,
    deg: number,
    keys: string
): DiagonalSpec => ({
    kind: "diagonal",
    id,
    values: { "base-x": x, "base-y": y },
    label,
    icon: arrow(deg),
    keyHint: keys,
});

export const MOTION = {
    turnLeft: single(
        B.BaseRotateLeft,
        "Turn left",
        img(rotateLeftIcon, -0.021, -0.012)
    ),
    turnRight: single(
        B.BaseRotateRight,
        "Turn right",
        img(rotateRightIcon, -0.037, -0.012)
    ),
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
    wristLeft: single(
        B.WristRotateIn,
        "Wrist left",
        img(wristYawLeftIcon, -0.061, 0)
    ),
    wristRight: single(
        B.WristRotateOut,
        "Wrist right",
        img(wristYawRightIcon, 0.031, 0)
    ),
    wristUp: single(
        B.WristPitchUp,
        "Wrist up",
        img(wristPitchUpIcon, 0.045, -0.127)
    ),
    wristDown: single(
        B.WristPitchDown,
        "Wrist down",
        img(wristPitchDownIcon, 0.061, 0.119)
    ),
    rollLeft: single(B.WristRollLeft, "Roll left", img(wristRollLeftIcon)),
    rollRight: single(B.WristRollRight, "Roll right", img(wristRollRightIcon)),
    openGripper: single(
        B.GripperOpen,
        "Open gripper",
        img(gripperOpenIcon, 0, -0.016)
    ),
    closeGripper: single(
        B.GripperClose,
        "Close gripper",
        img(gripperCloseIcon)
    ),
} satisfies Record<string, MotionSpec>;

/** Joints the Classic pads disable until the robot is homed. */
const NEEDS_HOMING = new Set<ButtonPadButton>([
    B.ArmLower,
    B.ArmLift,
    B.ArmExtend,
    B.ArmRetract,
    B.WristRotateIn,
    B.WristRotateOut,
    B.GripperOpen,
    B.GripperClose,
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
        const functions = () =>
            buttonFunctionProvider.provideFunctions(spec.button);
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
                    if (
                        Date.now() - (pressedAt.get(spec.label) ?? 0) <
                        QUICK_TAP_MS
                    )
                        step();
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
                if (
                    Date.now() - (pressedAt.get(spec.label) ?? 0) <
                    QUICK_TAP_MS
                )
                    pulse();
            },
            onAccessibleTap: pulse,
        };
    }
    if (actionMode === ActionModeType.ClickClick) {
        const toggle = () => {
            if (
                latchedDiagonal === spec.id &&
                teleopInputMixer.hasSource("screen")
            ) {
                latchedDiagonal = undefined;
                FunctionProvider.stopAllActions(true);
                return;
            }
            FunctionProvider.stopAllActions(true);
            latchedDiagonal = spec.id;
            teleopInputMixer.setSource("screen", spec.values);
        };
        return {
            onPress: toggle,
            onRelease: undefined,
            onAccessibleTap: toggle,
        };
    }
    return { onPress: pulse, onRelease: undefined, onAccessibleTap: pulse };
}

function isActive(
    spec: MotionSpec,
    map: ButtonStateMap | undefined,
    mixer: MixerSnapshot
): boolean {
    if (spec.kind === "button") {
        const direction = DIRECTION_FOR_BUTTON.get(spec.button);
        return (
            map?.get(spec.button) === ButtonState.Active ||
            Boolean(direction && mixer.active.has(direction))
        );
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

function disabledReason(
    spec: MotionSpec,
    status: RobotStatus
): string | undefined {
    if (status.isRunStopped) return "Run-stop is on";
    if (spec.kind !== "button") return undefined;
    if (!status.isHomed && NEEDS_HOMING.has(spec.button))
        return "Home the robot first";
    if (status.isDrinkLocked && DRINK_LOCK_DISABLED_BUTTONS.has(spec.button))
        return "DrinkLock is on";
    if (
        (spec.button === B.GripperOpen || spec.button === B.GripperClose) &&
        status.toolMetadata?.isActuated === false
    ) {
        return "This tool has no gripper";
    }
    return undefined;
}

// ---------------------------------------------------------------- component

interface PadProps {
    status: RobotStatus;
    actionMode: ActionModeType;
    showKeyHints?: boolean;
    /** Show each button's name under its icon. Voice Control reads the name either way. */
    showLabels?: boolean;
    dwellMs?: number;
    /** Disable everything, e.g. while the cameras are covered. */
    disabled?: boolean;
}

function useRender(props: PadProps) {
    const mixer = useMixerSnapshot();
    return function renderMotionButton(
        spec: MotionSpec,
        extra: { className?: string; style?: React.CSSProperties } = {}
    ) {
        const reason = props.disabled
            ? "Unavailable right now"
            : disabledReason(spec, props.status);
        return (
            <BigButton
                key={spec.label}
                className={extra.className}
                style={extra.style}
                label={spec.label}
                showLabel={props.showLabels}
                icon={spec.icon}
                keyHint={spec.keyHint}
                showKeyHint={props.showKeyHints}
                active={isActive(spec, props.status.buttonStateMap, mixer)}
                feedback={feedbackOf(spec, props.status.buttonStateMap)}
                disabled={Boolean(reason)}
                disabledReason={reason}
                dwellMs={props.dwellMs}
                {...motionHandlers(spec, props.actionMode)}
            />
        );
    };
}

/** Unit-square point at a distance from the centre, at an angle clockwise from up. */
const polar = (radius: number, degrees: number) => {
    const a = (degrees * Math.PI) / 180;
    return `${(0.5 + radius * Math.sin(a)).toFixed(4)} ${(0.5 - radius * Math.cos(a)).toFixed(4)}`;
};

const RING_OUTER = 0.5;
const RING_INNER = 0.2;
const LABEL_RADIUS = (RING_OUTER + RING_INNER) / 2 + 0.01;

/** One eighth of the ring, centred on an angle, in objectBoundingBox units. */
function wedgePath(center: number): string {
    const a0 = center - 22.5;
    const a1 = center + 22.5;
    return [
        `M ${polar(RING_INNER, a0)}`,
        `L ${polar(RING_OUTER, a0)}`,
        `A ${RING_OUTER} ${RING_OUTER} 0 0 1 ${polar(RING_OUTER, a1)}`,
        `L ${polar(RING_INNER, a1)}`,
        `A ${RING_INNER} ${RING_INNER} 0 0 0 ${polar(RING_INNER, a0)}`,
        "Z",
    ].join(" ");
}

/** The ring's eight directions, clockwise from forward. */
const RING: { spec: MotionSpec; angle: number }[] = [
    { spec: MOTION.forward, angle: 0 },
    { spec: MOTION.forwardRight, angle: 45 },
    { spec: MOTION.right, angle: 90 },
    { spec: MOTION.backRight, angle: 135 },
    { spec: MOTION.back, angle: 180 },
    { spec: MOTION.backLeft, angle: 225 },
    { spec: MOTION.left, angle: 270 },
    { spec: MOTION.forwardLeft, angle: 315 },
];

let joystickCount = 0;

/**
 * The omnibase as the Classic pad's glass ring, with all eight directions so the
 * robot can drive diagonally, and turning in the two halves of the centre.
 */
export const GlassJoystick = (props: PadProps & { className?: string }) => {
    const render = useRender(props);
    const id = React.useMemo(() => `ov-ring-${++joystickCount}`, []);
    const chevron = (
        <svg viewBox="0 0 24 24" width="100%" height="100%" aria-hidden="true">
            <path
                d="M6 15 12 9l6 6"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
    return (
        <div
            className={`ov-ring ${props.className ?? ""}`}
            role="group"
            aria-label="Drive"
        >
            <svg
                className="ov-ring__defs"
                width="0"
                height="0"
                aria-hidden="true"
                focusable="false"
            >
                <defs>
                    {RING.map(({ angle }) => (
                        <clipPath
                            key={angle}
                            id={`${id}-w${angle}`}
                            clipPathUnits="objectBoundingBox"
                        >
                            <path d={wedgePath(angle)} />
                        </clipPath>
                    ))}
                    <clipPath id={`${id}-tl`} clipPathUnits="objectBoundingBox">
                        <path
                            d={`M 0.5 ${0.5 - RING_INNER} A ${RING_INNER} ${RING_INNER} 0 0 0 0.5 ${0.5 + RING_INNER} Z`}
                        />
                    </clipPath>
                    <clipPath id={`${id}-tr`} clipPathUnits="objectBoundingBox">
                        <path
                            d={`M 0.5 ${0.5 - RING_INNER} A ${RING_INNER} ${RING_INNER} 0 0 1 0.5 ${0.5 + RING_INNER} Z`}
                        />
                    </clipPath>
                </defs>
            </svg>
            {RING.map(({ spec, angle }) => {
                const a = (angle * Math.PI) / 180;
                const style = {
                    clipPath: `url(#${id}-w${angle})`,
                    WebkitClipPath: `url(#${id}-w${angle})`,
                    "--ov-at-x": `${(50 + LABEL_RADIUS * 100 * Math.sin(a)).toFixed(2)}%`,
                    "--ov-at-y": `${(50 - LABEL_RADIUS * 100 * Math.cos(a)).toFixed(2)}%`,
                    "--ov-rot": `${angle}deg`,
                } as React.CSSProperties;
                return render(
                    // Chevrons, as on the Classic pad, turned to point outwards.
                    { ...spec, icon: chevron },
                    {
                        className: `ov-ring__btn ${angle % 90 === 0 ? "is-cardinal" : "is-diagonal"}`,
                        style,
                    }
                );
            })}
            {render(MOTION.turnLeft, {
                className: "ov-ring__btn ov-ring__turn is-left",
                style: {
                    clipPath: `url(#${id}-tl)`,
                    WebkitClipPath: `url(#${id}-tl)`,
                },
            })}
            {render(MOTION.turnRight, {
                className: "ov-ring__btn ov-ring__turn is-right",
                style: {
                    clipPath: `url(#${id}-tr)`,
                    WebkitClipPath: `url(#${id}-tr)`,
                },
            })}
            <svg
                className="ov-ring__lines"
                viewBox="0 0 100 100"
                aria-hidden="true"
            >
                <circle cx="50" cy="50" r="49.4" />
                <circle cx="50" cy="50" r={RING_INNER * 100} />
                {RING.map(({ angle }) => {
                    const a = ((angle + 22.5) * Math.PI) / 180;
                    return (
                        <line
                            key={angle}
                            x1={50 + RING_INNER * 100 * Math.sin(a)}
                            y1={50 - RING_INNER * 100 * Math.cos(a)}
                            x2={50 + 49.4 * Math.sin(a)}
                            y2={50 - 49.4 * Math.cos(a)}
                        />
                    );
                })}
                <line
                    x1="50"
                    y1={50 - RING_INNER * 100}
                    x2="50"
                    y2={50 + RING_INNER * 100}
                />
            </svg>
        </div>
    );
};

/** The lift, arm, wrist and gripper, as glass tiles in pairs. */
export const JointTiles = (
    props: PadProps & {
        groups?: Partial<Record<MotionGroup, boolean>>;
        layout?: "rows" | "wide";
    }
) => {
    const render = useRender(props);
    const show = {
        arm: true,
        wrist: true,
        gripper: true,
        ...(props.groups ?? {}),
    };
    const tiles: MotionSpec[][] = [];
    if (show.arm)
        tiles.push(
            [MOTION.liftUp, MOTION.liftDown],
            [MOTION.armOut, MOTION.armIn]
        );
    if (show.wrist) {
        tiles.push(
            [MOTION.wristUp, MOTION.wristDown],
            [MOTION.wristLeft, MOTION.wristRight],
            [MOTION.rollLeft, MOTION.rollRight]
        );
    }
    if (show.gripper) tiles.push([MOTION.openGripper, MOTION.closeGripper]);
    if (tiles.length === 0) return null;
    return (
        <div
            className={`ov-tiles ov-tiles--${props.layout ?? "rows"}`}
            style={{ "--ov-pairs": tiles.length } as React.CSSProperties}
            role="group"
            aria-label="Lift, arm, wrist and gripper"
        >
            {tiles.map(([top, bottom]) => (
                <div className="ov-tiles__pair" key={top.label}>
                    {render(top, { className: "ov-tile" })}
                    {render(bottom, { className: "ov-tile" })}
                </div>
            ))}
        </div>
    );
};

/** Stop every motion the views started. */
export function stopAll() {
    FunctionProvider.stopAllActions(true);
}
