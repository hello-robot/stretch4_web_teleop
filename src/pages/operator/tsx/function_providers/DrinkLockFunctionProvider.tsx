import { FunctionProvider } from "./FunctionProvider";
import { playDrinkLockSfx } from "../utils/drinkLockSfx";

export type DrinkLockFunctions = {
    toggle: () => void;
    setEnabled: (enabled: boolean) => void;
};

/**
 * Coordinates DrinkLock state between the robot browser (source of truth)
 * and operator UI / voice / button providers.
 *
 * Fail-closed behavior:
 * - Enabling DrinkLock updates local state immediately and stops any active
 *   end-of-arm / trajectory / flying-gripper motion while sending `setDrinkLock(true)`.
 * - Unlocking sends `setDrinkLock(false)` and waits for the robot's confirmed
 *   `isDrinkLocked: false` reply before re-enabling locked controls.
 */
export class DrinkLockFunctionProvider extends FunctionProvider {
    private enabled = false;
    private hasSyncedRobotState = false;
    private stateChangeCallbacks: Set<(enabled: boolean) => void> = new Set();
    private onDrinkLockEngaged?: () => void;

    constructor() {
        super();
        this.provideFunctions = this.provideFunctions.bind(this);
        this.updateDrinkLockState = this.updateDrinkLockState.bind(this);
        this.getDrinkLockState = this.getDrinkLockState.bind(this);
        this.setDrinkLock = this.setDrinkLock.bind(this);
    }

    public getDrinkLockState(): boolean {
        return this.enabled;
    }

    public setDrinkLockStateChangeCallback(
        callback: (enabled: boolean) => void,
    ): () => void {
        this.stateChangeCallbacks.add(callback);
        callback(this.enabled);
        return () => {
            this.stateChangeCallbacks.delete(callback);
        };
    }

    public setOnDrinkLockEngagedCallback(callback: () => void): void {
        this.onDrinkLockEngaged = callback;
    }

    public updateDrinkLockState(enabled: boolean): void {
        const next = Boolean(enabled);
        const prev = this.enabled;
        const wasSynced = this.hasSyncedRobotState;
        this.hasSyncedRobotState = true;
        this.enabled = next;
        if (wasSynced && next !== prev) {
            playDrinkLockSfx(next);
        }
        if (next && this.onDrinkLockEngaged) {
            this.onDrinkLockEngaged();
        }
        for (const callback of this.stateChangeCallbacks) {
            callback(this.enabled);
        }
    }

    public setDrinkLock(targetState: boolean): void {
        const next = Boolean(targetState);
        this.hasSyncedRobotState = true;
        if (next) {
            // Fail closed immediately on the operator side before the robot round-trip.
            if (FunctionProvider.remoteRobot) {
                FunctionProvider.remoteRobot.sensors.setDrinkLockState(true);
            } else {
                this.updateDrinkLockState(true);
            }
        }
        FunctionProvider.remoteRobot?.setDrinkLock(next);
    }

    public provideFunctions(): DrinkLockFunctions {
        return {
            toggle: () => {
                this.setDrinkLock(!this.enabled);
            },
            setEnabled: (enabled: boolean) => {
                this.setDrinkLock(enabled);
            },
        };
    }
}
