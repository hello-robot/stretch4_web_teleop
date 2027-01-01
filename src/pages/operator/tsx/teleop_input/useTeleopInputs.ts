/**
 * Keyboard and gamepad input for the Big Buttons view, fed into the teleop mixer.
 *
 * Keyboard: keydown adds a key to the held set, keyup removes it, auto-repeat is
 * ignored, and losing focus lets go of everything, since the keyups go missing.
 *
 * Gamepad (standard mapping, Xbox layout), polled at 50 Hz like the MuJoCo simulator:
 * left stick drives, bumpers turn, right stick aims the wrist, the D-pad works lift and
 * arm, B / A open and close the gripper, and the left trigger slows everything down.
 */

import React from "react";
import {
    HANDLED_KEYS,
    KeyActionId,
    KEY_ACTIONS,
    axisForKey,
    isTypingTarget,
    keyName,
} from "./bindings";
import { AxisValues, teleopInputMixer } from "./TeleopInputMixer";

const ACTION_BY_KEY = new Map(
    KEY_ACTIONS.map((action) => [action.key, action.id])
);

/**
 * Drive the robot from the keyboard while enabled.
 *
 * Args:
 *     enabled: Listen for keys.
 *     onAction: Called for the non-motion keys (stop, speed, help, run-stop).
 */
export function useKeyboardTeleop(
    enabled: boolean,
    onAction: (action: KeyActionId) => void
) {
    const onActionRef = React.useRef(onAction);
    onActionRef.current = onAction;

    React.useEffect(() => {
        if (!enabled) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            if (isTypingTarget(event.target)) return;
            const key = keyName(event);
            if (!key || !HANDLED_KEYS.has(key)) return;
            event.preventDefault();
            if (event.repeat) return;
            if (axisForKey(key)) {
                teleopInputMixer.keyDown(key);
                return;
            }
            const action = ACTION_BY_KEY.get(key);
            if (action) onActionRef.current(action);
        };
        const onKeyUp = (event: KeyboardEvent) => {
            const key = keyName(event);
            if (!key) return;
            if (HANDLED_KEYS.has(key)) event.preventDefault();
            teleopInputMixer.keyUp(key);
        };
        const onBlur = () => teleopInputMixer.releaseKeyboard();
        window.addEventListener("keydown", onKeyDown);
        window.addEventListener("keyup", onKeyUp);
        window.addEventListener("blur", onBlur);
        return () => {
            window.removeEventListener("keydown", onKeyDown);
            window.removeEventListener("keyup", onKeyUp);
            window.removeEventListener("blur", onBlur);
            teleopInputMixer.releaseKeyboard();
        };
    }, [enabled]);
}

// -------------------------------------------------------------------- gamepad

export const STICK_DEADZONE = 0.08;
const POLL_MS = 20;

/** Standard Gamepad API button indices. */
const B = {
    A: 0,
    B: 1,
    X: 2,
    Y: 3,
    LB: 4,
    RB: 5,
    LT: 6,
    RT: 7,
    BACK: 8,
    START: 9,
    UP: 12,
    DOWN: 13,
    LEFT: 14,
    RIGHT: 15,
} as const;

export interface GamepadBinding {
    control: string;
    label: string;
    group: "Base" | "Arm" | "Wrist" | "Gripper" | "Speed" | "Safety";
}

/** The gamepad legend, in the order the controls are read below. */
export const GAMEPAD_BINDINGS: GamepadBinding[] = [
    {
        group: "Base",
        control: "Left stick",
        label: "Drive and strafe, any direction",
    },
    { group: "Base", control: "LB / RB", label: "Turn left / right" },
    { group: "Arm", control: "D-pad ↑ / ↓", label: "Lift up / down" },
    { group: "Arm", control: "D-pad ← / →", label: "Arm in / out" },
    {
        group: "Wrist",
        control: "Right stick",
        label: "Wrist left / right, up / down",
    },
    { group: "Wrist", control: "RT + LB / RB", label: "Roll left / right" },
    { group: "Gripper", control: "B / A", label: "Open / close" },
    {
        group: "Speed",
        control: "LT (hold)",
        label: "Precision: slow everything down",
    },
    { group: "Speed", control: "X / Y", label: "Slower / faster speed" },
    { group: "Safety", control: "Back", label: "Stop all motion" },
];

/**
 * A stick axis with the dead zone taken out and the rest rescaled to reach ±1.
 *
 * Args:
 *     value: Raw axis value, -1 to 1.
 *     deadzone: Fraction around the centre treated as 0.
 */
export function deadzoned(
    value: number,
    deadzone: number = STICK_DEADZONE
): number {
    const magnitude = Math.abs(value);
    if (!Number.isFinite(value) || magnitude <= deadzone) return 0;
    return (
        Math.sign(value) * Math.min(1, (magnitude - deadzone) / (1 - deadzone))
    );
}

/**
 * Axis deflections asked for by a gamepad's current state.
 *
 * Args:
 *     pad: The gamepad, standard mapping.
 */
export function gamepadAxes(pad: Gamepad): AxisValues {
    const pressed = (i: number) => Boolean(pad.buttons[i]?.pressed);
    const value = (i: number) => pad.buttons[i]?.value ?? 0;
    const axis = (i: number) => deadzoned(pad.axes[i] ?? 0);
    const precision = 1 - 0.75 * Math.max(0, Math.min(1, value(B.LT)));
    const rollMode = value(B.RT) > 0.5;
    const bumpers = (pressed(B.LB) ? 1 : 0) - (pressed(B.RB) ? 1 : 0);

    const values: AxisValues = {
        // Stick up is negative on the Gamepad API; forward and left are positive here.
        "base-x": -axis(1),
        "base-y": -axis(0),
        "base-yaw": rollMode ? 0 : bumpers,
        "wrist-roll": rollMode ? bumpers : 0,
        "wrist-yaw": -axis(2),
        "wrist-pitch": -axis(3),
        lift: (pressed(B.UP) ? 1 : 0) - (pressed(B.DOWN) ? 1 : 0),
        arm: (pressed(B.RIGHT) ? 1 : 0) - (pressed(B.LEFT) ? 1 : 0),
        gripper: (pressed(B.B) ? 1 : 0) - (pressed(B.A) ? 1 : 0),
    };
    for (const key of Object.keys(values))
        values[key] = (values[key] ?? 0) * precision;
    return values;
}

export type GamepadAction = "stop" | "slower" | "faster";

const GAMEPAD_ACTIONS: [number, GamepadAction][] = [
    [B.BACK, "stop"],
    [B.X, "slower"],
    [B.Y, "faster"],
];

/**
 * Drive the robot from the first connected gamepad while enabled.
 *
 * Args:
 *     enabled: Poll the gamepad.
 *     onAction: Called once per press of the action buttons.
 */
export function useGamepadTeleop(
    enabled: boolean,
    onAction: (action: GamepadAction) => void
) {
    const onActionRef = React.useRef(onAction);
    onActionRef.current = onAction;

    React.useEffect(() => {
        if (
            !enabled ||
            typeof navigator === "undefined" ||
            !navigator.getGamepads
        )
            return;
        let index: number | undefined;
        const previous = new Map<number, boolean>();

        const find = () => {
            const pads = navigator.getGamepads();
            for (const pad of pads) {
                if (pad && pad.connected) return pad;
            }
            return null;
        };
        const onConnected = (event: GamepadEvent) => {
            if (index === undefined) index = event.gamepad.index;
        };
        const onDisconnected = (event: GamepadEvent) => {
            if (event.gamepad.index === index) {
                index = undefined;
                teleopInputMixer.clearSource("gamepad");
                teleopInputMixer.setGamepad(undefined);
            }
        };
        window.addEventListener("gamepadconnected", onConnected);
        window.addEventListener("gamepaddisconnected", onDisconnected);

        const timer = window.setInterval(() => {
            const pad =
                (index !== undefined ? navigator.getGamepads()[index] : null) ??
                find();
            if (!pad || !pad.connected) {
                teleopInputMixer.setGamepad(undefined);
                return;
            }
            index = pad.index;
            teleopInputMixer.setGamepad({ id: pad.id, index: pad.index });
            if (document.visibilityState !== "visible") {
                teleopInputMixer.clearSource("gamepad");
                return;
            }
            teleopInputMixer.setSource("gamepad", gamepadAxes(pad));
            for (const [button, action] of GAMEPAD_ACTIONS) {
                const down = Boolean(pad.buttons[button]?.pressed);
                if (down && !previous.get(button)) onActionRef.current(action);
                previous.set(button, down);
            }
        }, POLL_MS);

        return () => {
            window.clearInterval(timer);
            window.removeEventListener("gamepadconnected", onConnected);
            window.removeEventListener("gamepaddisconnected", onDisconnected);
            teleopInputMixer.clearSource("gamepad");
            teleopInputMixer.setGamepad(undefined);
        };
    }, [enabled]);
}
