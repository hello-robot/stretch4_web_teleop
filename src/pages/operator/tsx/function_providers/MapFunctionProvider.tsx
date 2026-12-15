import { ActionState, ROSPose } from "shared/util";
import { MapFunction } from "../layout_components/AutoNav";
import { FunctionProvider } from "./FunctionProvider";
import {
    occupancyGrid,
    storageHandler,
    underMapFunctionProvider,
} from "operator/tsx/index";

// AutoDock drives to a saved location with one of these names, in any case:
// "dock", "docking", or anything starting with "dock_", like "dock_kitchen".
const DOCK_LOCATION_NAMES = new Set(["dock", "docking"]);
const DOCK_LOCATION_PREFIX = "dock_";

function isDockLocationName(name: string): boolean {
    const lower = name.trim().toLowerCase();
    return (
        DOCK_LOCATION_NAMES.has(lower) ||
        (lower.startsWith(DOCK_LOCATION_PREFIX) &&
            lower.length > DOCK_LOCATION_PREFIX.length)
    );
}

/**
 * Find the saved location AutoDock should drive to before docking.
 *
 * Picks the first saved location named "dock", "docking" or "dock_...".
 *
 * Returns:
 *     The location in map coordinates, or undefined if none is saved.
 */
export function findDockStagingPose(): ROSPose | undefined {
    let names: string[];
    try {
        names = storageHandler?.getMapPoseNames() ?? [];
    } catch (e) {
        console.warn("Could not list saved map locations:", e);
        return undefined;
    }
    const idx = names.findIndex(isDockLocationName);
    if (idx < 0) return undefined;
    try {
        const pose = storageHandler.getMapPose(names[idx]);
        if (!pose?.translation || !pose?.rotation) return undefined;
        console.log(`AutoDock staging from saved location "${names[idx]}"`);
        return {
            position: {
                x: pose.translation.x,
                y: pose.translation.y,
                z: 0,
            },
            orientation: {
                x: pose.rotation.x,
                y: pose.rotation.y,
                z: pose.rotation.z,
                w: pose.rotation.w,
            },
        } as ROSPose;
    } catch (e) {
        console.warn(`Could not load saved location "${names[idx]}":`, e);
        return undefined;
    }
}

export class MapFunctionProvider extends FunctionProvider {
    private operatorCallback?: (state: ActionState) => void = undefined;
    // Kept on the class, not the instance: a new provider is created each time
    // the robot connects, and listeners registered before that must still hear
    // dock and undock updates.
    private static autoDockCallbacks = new Set<(state: ActionState) => void>();
    private static undockCallbacks = new Set<(state: ActionState) => void>();

    constructor() {
        super();
        this.provideFunctions = this.provideFunctions.bind(this);
        FunctionProvider.remoteRobot?.getOccupancyGrid("getOccupancyGrid");
    }

    public setSeedLocalizationState(state: ActionState) {
        if (this.operatorCallback) this.operatorCallback(state);
    }

    public setOperatorCallback(callback: (state: ActionState) => void) {
        this.operatorCallback = callback;
    }

    /**
     * Forward an autonomous docking state update to the registered UI callback.
     *
     * Args:
     *     state: ActionState containing status message and alert type.
     *
     * Returns:
     *     None.
     */
    public setAutoDockState(state: ActionState): void {
        MapFunctionProvider.autoDockCallbacks.forEach((callback) => callback(state));
    }

    /**
     * Register a callback invoked when autonomous docking state updates arrive.
     *
     * Args:
     *     callback: Handler receiving the updated ActionState.
     *
     * Returns:
     *     Unsubscribe function removing the registered callback.
     */
    public static setAutoDockCallback(
        callback: (state: ActionState) => void
    ): () => void {
        MapFunctionProvider.autoDockCallbacks.add(callback);
        return () => {
            MapFunctionProvider.autoDockCallbacks.delete(callback);
        };
    }

    /**
     * Pass an undock status update to every component listening for it.
     *
     * Args:
     *     state: The new undock status.
     *
     * Returns:
     *     None.
     */
    public setUndockState(state: ActionState): void {
        MapFunctionProvider.undockCallbacks.forEach((callback) => callback(state));
    }

    /**
     * Listen for undock status updates.
     *
     * Args:
     *     callback: Called with each new undock status.
     *
     * Returns:
     *     A function that stops listening.
     */
    public static setUndockCallback(
        callback: (state: ActionState) => void
    ): () => void {
        MapFunctionProvider.undockCallbacks.add(callback);
        return () => {
            MapFunctionProvider.undockCallbacks.delete(callback);
        };
    }

    /**
     * Return a handler function or data reference for the requested map action.
     *
     * Args:
     *     mapFunction: MapFunction identifier specifying the operation to bind.
     *
     * Returns:
     *     Callable action handler or occupancy grid reference.
     */
    public provideFunctions(mapFunction: MapFunction) {
        switch (mapFunction) {
            case MapFunction.GetMap:
                return occupancyGrid;
            case MapFunction.GetPose:
                return () => {
                    return FunctionProvider.remoteRobot?.getMapPose();
                };
            case MapFunction.MoveBase:
                return (pose: ROSPose) => {
                    underMapFunctionProvider.setMoveBaseState({
                        state: "Navigation executing!",
                        alert_type: "info",
                    });
                    // FunctionProvider.remoteRobot?.stopExecution()
                    FunctionProvider.remoteRobot?.moveBase(pose);
                };
            case MapFunction.SeedLocalization:
                return () => {
                    FunctionProvider.remoteRobot?.seedLocalization();
                };
            case MapFunction.SetInitialPose:
                return (pose: ROSPose) => {
                    FunctionProvider.remoteRobot?.setInitialPose(pose);
                };
            case MapFunction.AutoDock:
                return () => {
                    FunctionProvider.remoteRobot?.autoDock(
                        findDockStagingPose()
                    );
                };
            case MapFunction.StopAutoDock:
                return () => {
                    FunctionProvider.remoteRobot?.stopAutoDock();
                };
            case MapFunction.Undock:
                return () => {
                    FunctionProvider.remoteRobot?.undock();
                };
            case MapFunction.StopUndock:
                return () => {
                    FunctionProvider.remoteRobot?.stopUndock();
                };
        }
    }
}
