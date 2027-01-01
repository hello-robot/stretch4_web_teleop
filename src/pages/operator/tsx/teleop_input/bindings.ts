/**
 * Keyboard bindings for the Big Buttons view, one table that drives the key handling,
 * the on-screen keycaps and the commands legend, so they cannot drift apart.
 *
 * The keys follow the MuJoCo web simulator (stretch4_mujoco_wasm) so operators can move
 * between the two: WASD drives, QE turns, the right hand works the arm and wrist.
 */

import { ValidJoints } from "shared/util";
import { ButtonPadButton } from "../function_providers/ButtonFunctionProvider";

/** What an axis moves: the base's x, y or yaw, or one joint. */
export type AxisTarget =
    | { kind: "base"; axis: "x" | "y" | "yaw" }
    | { kind: "joint"; joint: ValidJoints };

export type AxisGroup = "Base" | "Arm" | "Wrist" | "Gripper";

export interface AxisBinding {
    id: string;
    group: AxisGroup;
    target: AxisTarget;
    /** Key, lower case, that moves the axis in its positive direction. */
    pos: string;
    neg: string;
    /** Legend line, e.g. "Drive forward / back". */
    label: string;
    /** Big-button names of the positive and negative directions. */
    posName: string;
    negName: string;
    /** The ButtonPadButtons for each direction, whose limit and collision state applies. */
    posButton: ButtonPadButton;
    negButton: ButtonPadButton;
}

/**
 * Positive directions follow the robot: base x forward, y left, yaw counter-clockwise;
 * lift up, arm out, gripper open, wrist yaw / pitch / roll as the Classic pads send them.
 */
export const AXES: AxisBinding[] = [
    {
        id: "base-x",
        group: "Base",
        target: { kind: "base", axis: "x" },
        pos: "w",
        neg: "s",
        label: "Drive forward / back",
        posName: "Forward",
        negName: "Back",
        posButton: ButtonPadButton.OmniForward,
        negButton: ButtonPadButton.OmniBackward,
    },
    {
        id: "base-y",
        group: "Base",
        target: { kind: "base", axis: "y" },
        pos: "a",
        neg: "d",
        label: "Strafe left / right",
        posName: "Left",
        negName: "Right",
        posButton: ButtonPadButton.StrafeLeft,
        negButton: ButtonPadButton.StrafeRight,
    },
    {
        id: "base-yaw",
        group: "Base",
        target: { kind: "base", axis: "yaw" },
        pos: "q",
        neg: "e",
        label: "Turn left / right",
        posName: "Turn left",
        negName: "Turn right",
        posButton: ButtonPadButton.BaseRotateLeft,
        negButton: ButtonPadButton.BaseRotateRight,
    },
    {
        id: "lift",
        group: "Arm",
        target: { kind: "joint", joint: "lift_joint" },
        pos: "u",
        neg: "j",
        label: "Lift up / down",
        posName: "Lift up",
        negName: "Lift down",
        posButton: ButtonPadButton.ArmLift,
        negButton: ButtonPadButton.ArmLower,
    },
    {
        id: "arm",
        group: "Arm",
        target: { kind: "joint", joint: "arm_joint" },
        pos: "k",
        neg: "h",
        label: "Arm out / in",
        posName: "Arm out",
        negName: "Arm in",
        posButton: ButtonPadButton.ArmExtend,
        negButton: ButtonPadButton.ArmRetract,
    },
    {
        id: "wrist-yaw",
        group: "Wrist",
        target: { kind: "joint", joint: "wrist_yaw_joint" },
        pos: "p",
        neg: "o",
        label: "Wrist left / right",
        posName: "Wrist left",
        negName: "Wrist right",
        posButton: ButtonPadButton.WristRotateIn,
        negButton: ButtonPadButton.WristRotateOut,
    },
    {
        id: "wrist-pitch",
        group: "Wrist",
        target: { kind: "joint", joint: "wrist_pitch_joint" },
        pos: "c",
        neg: "v",
        label: "Wrist up / down",
        posName: "Wrist up",
        negName: "Wrist down",
        posButton: ButtonPadButton.WristPitchUp,
        negButton: ButtonPadButton.WristPitchDown,
    },
    {
        id: "wrist-roll",
        group: "Wrist",
        target: { kind: "joint", joint: "wrist_roll_joint" },
        pos: "t",
        neg: "y",
        label: "Roll left / right",
        posName: "Roll left",
        negName: "Roll right",
        posButton: ButtonPadButton.WristRollLeft,
        negButton: ButtonPadButton.WristRollRight,
    },
    {
        id: "gripper",
        group: "Gripper",
        target: { kind: "joint", joint: "gripper_joint" },
        pos: "n",
        neg: "m",
        label: "Open / close",
        posName: "Open gripper",
        negName: "Close gripper",
        posButton: ButtonPadButton.GripperOpen,
        negButton: ButtonPadButton.GripperClose,
    },
];

export type KeyActionId = "stop" | "slower" | "faster" | "help" | "run-stop";

export interface KeyActionBinding {
    id: KeyActionId;
    group: "Speed" | "Safety" | "Help";
    key: string;
    label: string;
}

export const KEY_ACTIONS: KeyActionBinding[] = [
    { id: "stop", group: "Safety", key: "space", label: "Stop all motion" },
    {
        id: "run-stop",
        group: "Safety",
        key: "escape",
        label: "Run-stop the robot",
    },
    { id: "slower", group: "Speed", key: "[", label: "Slower speed" },
    { id: "faster", group: "Speed", key: "]", label: "Faster speed" },
    { id: "help", group: "Help", key: "?", label: "Show / hide this list" },
];

const KEY_LABELS: Record<string, string> = {
    space: "Space",
    escape: "Esc",
};

/** How a key is written on a keycap. */
export function keyLabel(key: string): string {
    return KEY_LABELS[key] ?? key.toUpperCase();
}

/**
 * The binding name of a keyboard event's key, or null if it is not one to handle.
 *
 * Args:
 *     event: The keyboard event.
 */
export function keyName(event: KeyboardEvent): string | null {
    if (event.code === "Space") return "space";
    if (event.key === "Escape") return "escape";
    if (event.key === "/") return "?";
    if (event.key.length === 1) return event.key.toLowerCase();
    return null;
}

/** Keys the Big Buttons view handles: every axis direction and every action. */
export const HANDLED_KEYS = new Set<string>([
    ...AXES.flatMap((axis) => [axis.pos, axis.neg]),
    ...KEY_ACTIONS.map((action) => action.key),
]);

const AXIS_BY_KEY = new Map<string, { axis: AxisBinding; sign: 1 | -1 }>();
for (const axis of AXES) {
    AXIS_BY_KEY.set(axis.pos, { axis, sign: 1 });
    AXIS_BY_KEY.set(axis.neg, { axis, sign: -1 });
}

export function axisForKey(
    key: string
): { axis: AxisBinding; sign: 1 | -1 } | undefined {
    return AXIS_BY_KEY.get(key);
}

export const AXIS_BY_ID = new Map(AXES.map((axis) => [axis.id, axis]));

/**
 * Whether a key event comes from typing in a field, which must not drive the robot.
 * Checkboxes, sliders and buttons do not count, so clicking one keeps the keys working.
 */
export function isTypingTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    if (!element || !element.tagName) return false;
    if (element.isContentEditable) return true;
    const tag = element.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT") {
        const type = (element as HTMLInputElement).type;
        return ![
            "checkbox",
            "radio",
            "range",
            "button",
            "submit",
            "reset",
            "color",
        ].includes(type);
    }
    return false;
}
