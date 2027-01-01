/**
 * Mixes every held input (keyboard keys, gamepad sticks, the Big Buttons view's diagonal
 * buttons) into one base velocity and a velocity per joint, and streams them to the robot.
 *
 * The button pads move one thing at a time: each press stops whatever else was moving.
 * Keyboards and gamepads are expected to combine, as in the MuJoCo simulator: W with A
 * drives diagonally, W with Q arcs, and the lift can rise while the base drives. So the
 * mixer sums its sources per axis on a fixed tick and sends the result, rather than
 * starting and stopping a single action per input.
 *
 * It is a FunctionProvider, so FunctionProvider.stopAllActions() stops it too; a source
 * that was held when that happened is ignored until it is let go, so a held key cannot
 * restart motion the operator just stopped.
 */

import React from "react";
import { JOINT_VELOCITY_HEARTBEAT_MS, ValidJoints } from "shared/util";
import { buttonFunctionProvider } from "..";
import {
    ButtonPadButton,
    ButtonState,
    buttonVelocitySign,
} from "../function_providers/ButtonFunctionProvider";
import { FunctionProvider } from "../function_providers/FunctionProvider";
import { AXES, AxisBinding, axisForKey } from "./bindings";

/** Axis id to deflection in [-1, 1]; +1 is the axis's positive (posButton) direction. */
export type AxisValues = Partial<Record<string, number>>;

export interface MixerSnapshot {
    /** "axisId:+" / "axisId:-" for every direction moving now. */
    active: ReadonlySet<string>;
    /** Keyboard keys held, for lighting the keycaps. */
    heldKeys: ReadonlySet<string>;
    gamepad?: { id: string; index: number };
}

const TICK_MS = 25;
const JOINT_SEND_EVERY = Math.max(
    1,
    Math.round(JOINT_VELOCITY_HEARTBEAT_MS / TICK_MS)
);
const EPSILON = 1e-3;

/** Joints the Classic pads disable until the robot is homed; the mixer disables all. */
const NEEDS_HOMING = (joint: ValidJoints) =>
    joint !== "translate_mobile_base" && joint !== "rotate_mobile_base";

export interface MixerGates {
    isRunStopped: () => boolean;
    isHomed: () => boolean;
    gripperActuated: () => boolean;
}

export class TeleopInputMixer extends FunctionProvider {
    private sources = new Map<string, AxisValues>();
    private suppressed = new Set<string>();
    private heldKeys = new Set<string>();
    private pulses = new Map<string, ReturnType<typeof setTimeout>>();
    private timer?: number;
    private tickCount = 0;
    private baseMoving = false;
    private movingJoints = new Set<ValidJoints>();
    private stoppingOthers = false;
    private listeners = new Set<() => void>();
    private snapshot: MixerSnapshot = {
        active: new Set(),
        heldKeys: new Set(),
    };
    private gates: MixerGates = {
        isRunStopped: () => false,
        isHomed: () => true,
        gripperActuated: () => true,
    };

    public setGates(gates: MixerGates) {
        this.gates = gates;
    }

    // ------------------------------------------------------------- sources

    /**
     * Set what a source is asking for. Axes it leaves out are 0.
     *
     * Args:
     *     source: e.g. "keyboard", "gamepad", "screen".
     *     values: Deflection per axis id.
     */
    public setSource(source: string, values: AxisValues) {
        const neutral = Object.values(values).every(
            (v) => !v || Math.abs(v) < EPSILON
        );
        if (this.suppressed.has(source)) {
            if (!neutral) return;
            this.suppressed.delete(source);
        }
        const previous = this.sources.get(source);
        if (neutral ? previous === undefined : sameValues(previous, values))
            return;
        if (neutral) this.sources.delete(source);
        else this.sources.set(source, values);
        this.kick();
    }

    public hasSource(source: string): boolean {
        return this.sources.has(source);
    }

    public clearSource(source: string) {
        const timer = this.pulses.get(source);
        if (timer) clearTimeout(timer);
        this.pulses.delete(source);
        this.suppressed.delete(source);
        this.sources.delete(source);
        this.kick();
    }

    /** Hold a source for a fixed time, for the step action mode. */
    public pulse(source: string, values: AxisValues, durationMs: number) {
        this.clearSource(source);
        this.setSource(source, values);
        this.pulses.set(
            source,
            setTimeout(() => this.clearSource(source), durationMs)
        );
    }

    public keyDown(key: string) {
        if (!axisForKey(key)) return;
        this.heldKeys.add(key);
        this.syncKeyboard();
    }

    public keyUp(key: string) {
        if (!this.heldKeys.delete(key)) return;
        this.syncKeyboard();
    }

    /** Let go of every key, e.g. when the window loses focus and keyups go missing. */
    public releaseKeyboard() {
        this.heldKeys.clear();
        this.suppressed.delete("keyboard");
        this.syncKeyboard();
    }

    private syncKeyboard() {
        const values: AxisValues = {};
        this.heldKeys.forEach((key) => {
            const hit = axisForKey(key);
            if (hit)
                values[hit.axis.id] = (values[hit.axis.id] ?? 0) + hit.sign;
        });
        if (this.heldKeys.size === 0) this.suppressed.delete("keyboard");
        this.setSource("keyboard", values);
        this.publish();
    }

    public setGamepad(gamepad?: { id: string; index: number }) {
        if (
            gamepad?.id === this.snapshot.gamepad?.id &&
            gamepad?.index === this.snapshot.gamepad?.index
        )
            return;
        this.snapshot = { ...this.snapshot, gamepad };
        this.listeners.forEach((listener) => listener());
    }

    // ---------------------------------------------------------------- loop

    private kick() {
        if (this.timer === undefined && this.sources.size > 0) {
            if (!this.baseMoving && this.movingJoints.size === 0) {
                // Starting: stop a latched button, a voice move or a flying gripper heartbeat.
                this.stoppingOthers = true;
                try {
                    FunctionProvider.stopAllActions(true);
                } finally {
                    this.stoppingOthers = false;
                }
            }
            this.tickCount = 0;
            this.tick();
            this.timer = window.setInterval(() => this.tick(), TICK_MS);
        } else if (this.timer !== undefined) {
            // Apply a release at once rather than on the next tick.
            this.tick();
        }
    }

    /** The combined deflection of each axis, after the safety gates. */
    private mix(): Map<AxisBinding, number> {
        const mixed = new Map<AxisBinding, number>();
        if (this.gates.isRunStopped()) return mixed;
        for (const axis of AXES) {
            let value = 0;
            this.sources.forEach((values) => {
                value += values[axis.id] ?? 0;
            });
            value = Math.max(-1, Math.min(1, value));
            if (Math.abs(value) < EPSILON) continue;
            const button = value > 0 ? axis.posButton : axis.negButton;
            if (this.isBlocked(axis, button)) continue;
            mixed.set(axis, value);
        }
        return mixed;
    }

    private isBlocked(axis: AxisBinding, button: ButtonPadButton): boolean {
        const state = buttonFunctionProvider.getButtonState(button);
        if (state === ButtonState.Collision || state === ButtonState.Limit)
            return true;
        if (axis.target.kind === "joint") {
            if (NEEDS_HOMING(axis.target.joint) && !this.gates.isHomed())
                return true;
            if (
                axis.target.joint === "gripper_joint" &&
                !this.gates.gripperActuated()
            )
                return true;
        }
        return false;
    }

    private tick() {
        const robot = FunctionProvider.remoteRobot;
        const mixed = this.mix();

        // Base: one command carrying x, y and yaw together.
        let x = 0;
        let y = 0;
        let yaw = 0;
        mixed.forEach((value, axis) => {
            if (axis.target.kind !== "base") return;
            const sign = buttonVelocitySign(
                value > 0 ? axis.posButton : axis.negButton
            );
            const magnitude = Math.abs(value) * sign;
            if (axis.target.axis === "x") x = magnitude;
            else if (axis.target.axis === "y") y = magnitude;
            else yaw = magnitude;
        });
        const baseActive = x !== 0 || y !== 0 || yaw !== 0;
        if (baseActive && robot) {
            const linear =
                FunctionProvider.jointVelocity("translate_mobile_base") ?? 0;
            const angular =
                FunctionProvider.jointVelocity("rotate_mobile_base") ?? 0;
            // A diagonal goes no faster than a straight line at the same deflection.
            const norm = Math.hypot(x, y);
            const scale = norm > 1 ? 1 / norm : 1;
            robot.driveBase(
                x * scale * linear,
                y * scale * linear,
                yaw * angular
            );
        } else if (this.baseMoving && robot) {
            robot.driveBase(0, 0, 0);
        }
        this.baseMoving = baseActive;

        // Joints: a velocity each, on the joint heartbeat.
        const sendJoints = this.tickCount % JOINT_SEND_EVERY === 0;
        const nowMoving = new Set<ValidJoints>();
        mixed.forEach((value, axis) => {
            if (axis.target.kind !== "joint") return;
            const joint = axis.target.joint;
            nowMoving.add(joint);
            if (!sendJoints && this.movingJoints.has(joint)) return;
            const sign = buttonVelocitySign(
                value > 0 ? axis.posButton : axis.negButton
            );
            const velocity =
                (FunctionProvider.jointVelocity(joint) ?? 0) *
                Math.abs(value) *
                sign;
            robot?.setJointVelocity(joint, velocity);
        });
        this.movingJoints.forEach((joint) => {
            if (!nowMoving.has(joint)) robot?.setJointVelocity(joint, 0);
        });
        this.movingJoints = nowMoving;
        this.tickCount += 1;

        if (this.sources.size === 0 && this.timer !== undefined) {
            window.clearInterval(this.timer);
            this.timer = undefined;
        }
        this.publish(mixed);
    }

    // --------------------------------------------------- FunctionProvider

    /** Stop everything the mixer moves. Held sources stay ignored until let go. */
    public stopCurrentAction(sendStopCommand: boolean = false) {
        if (this.stoppingOthers) return;
        const wasMoving = this.baseMoving || this.movingJoints.size > 0;
        this.sources.forEach((_, source) => {
            if (source !== "screen") this.suppressed.add(source);
        });
        this.pulses.forEach((timer) => clearTimeout(timer));
        this.pulses.clear();
        this.sources.clear();
        // Held keys stay recorded: the keyboard source is released once they all come up.
        if (this.timer !== undefined) {
            window.clearInterval(this.timer);
            this.timer = undefined;
        }
        const robot = FunctionProvider.remoteRobot;
        if (wasMoving && sendStopCommand && robot) {
            if (this.baseMoving) robot.driveBase(0, 0, 0);
            this.movingJoints.forEach((joint) =>
                robot.setJointVelocity(joint, 0)
            );
        }
        this.baseMoving = false;
        this.movingJoints.clear();
        super.stopCurrentAction(false);
        this.publish(new Map());
    }

    public isMotionActive(): boolean {
        return (
            this.baseMoving ||
            this.movingJoints.size > 0 ||
            super.isMotionActive()
        );
    }

    // ------------------------------------------------------------- state

    private publish(mixed?: Map<AxisBinding, number>) {
        const active = new Set<string>();
        (mixed ?? new Map()).forEach((value, axis) =>
            active.add(`${axis.id}:${value > 0 ? "+" : "-"}`)
        );
        const next: MixerSnapshot = {
            active: mixed ? active : this.snapshot.active,
            heldKeys: new Set(this.heldKeys),
            gamepad: this.snapshot.gamepad,
        };
        if (
            sameSet(next.active, this.snapshot.active) &&
            sameSet(next.heldKeys, this.snapshot.heldKeys)
        )
            return;
        this.snapshot = next;
        this.listeners.forEach((listener) => listener());
    }

    public subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    public getSnapshot = (): MixerSnapshot => this.snapshot;
}

/** Same deflections, to within what a stick's noise moves. */
function sameValues(a: AxisValues | undefined, b: AxisValues): boolean {
    if (!a) return false;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
        if (Math.abs((a[key] ?? 0) - (b[key] ?? 0)) > 0.02) return false;
    }
    return true;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
    if (a.size !== b.size) return false;
    for (const item of a) if (!b.has(item)) return false;
    return true;
}

export const teleopInputMixer = new TeleopInputMixer();

export function useMixerSnapshot(): MixerSnapshot {
    return React.useSyncExternalStore(
        teleopInputMixer.subscribe,
        teleopInputMixer.getSnapshot,
        teleopInputMixer.getSnapshot
    );
}
