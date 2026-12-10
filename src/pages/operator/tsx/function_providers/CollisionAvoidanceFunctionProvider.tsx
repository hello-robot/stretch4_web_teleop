import { FunctionProvider } from "./FunctionProvider";

/** Pilot's collision avoidance, as last reported by the robot. */
export type CollisionAvoidanceState = {
    /** Teleop base commands go through the collision monitor. */
    enabled: boolean;
    /** The collision monitor is running, so turning collision avoidance off has an effect. */
    collisionMonitorActive: boolean;
};

export type CollisionAvoidanceFunctions = {
    onClick: () => void;
};

/** Pilot's collision avoidance toggle. */
export class CollisionAvoidanceFunctionProvider extends FunctionProvider {
    private state: CollisionAvoidanceState = {
        enabled: true,
        collisionMonitorActive: false,
    };
    private stateChangeCallbacks: Set<
        (state: CollisionAvoidanceState) => void
    > = new Set();

    constructor() {
        super();
        this.provideFunctions = this.provideFunctions.bind(this);
        this.updateState = this.updateState.bind(this);
    }

    /** The collision avoidance state last reported by the robot. */
    public getState(): CollisionAvoidanceState {
        return this.state;
    }

    /**
     * Registers a callback invoked with the current state and on every change.
     *
     * @param callback Callback receiving the collision avoidance state.
     * @returns A cleanup function to unsubscribe the callback.
     */
    public setStateChangeCallback(
        callback: (state: CollisionAvoidanceState) => void
    ): () => void {
        this.stateChangeCallbacks.add(callback);
        callback(this.state);
        return () => {
            this.stateChangeCallbacks.delete(callback);
        };
    }

    /**
     * Adopts a state reported by the robot and notifies listeners.
     *
     * @param state The robot's collision avoidance state.
     */
    public updateState(state: CollisionAvoidanceState): void {
        this.state = {
            enabled: state.enabled,
            collisionMonitorActive: state.collisionMonitorActive,
        };
        for (const callback of this.stateChangeCallbacks) {
            callback(this.state);
        }
    }

    /**
     * Provides UI handler functions for the collision avoidance toggle.
     *
     * @returns CollisionAvoidanceFunctions with click handler.
     */
    public provideFunctions(): CollisionAvoidanceFunctions {
        return {
            onClick: () => {
                if (!this.state.collisionMonitorActive) return;
                FunctionProvider.stopAllActions(true);
                FunctionProvider.remoteRobot?.setCollisionAvoidance(
                    !this.state.enabled
                );
            },
        };
    }
}
