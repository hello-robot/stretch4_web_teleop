/**
 * Robot state every new view shows, read from the function providers, and the
 * robot actions they offer (AutoDock / Undock, Pre-grasp), with their progress.
 */

import React from "react";
import { ActionState, ToolMetadata } from "shared/util";
import {
    batteryStateFunctionProvider,
    buttonFunctionProvider,
    collisionAvoidanceFunctionProvider,
    drinkLockFunctionProvider,
    homeTheRobotFunctionProvider,
    mapFunctionProvider,
    pregraspFunctionProvider,
    runStopFunctionProvider,
    subscribeToolMetadata,
} from "../..";
import {
    ButtonStateMap,
} from "../../function_providers/ButtonFunctionProvider";
import { FunctionProvider } from "../../function_providers/FunctionProvider";
import { MapFunction } from "../../layout_components/AutoNav";
import { usePregraspPick } from "../../react_hooks/usePregraspPick";
import { teleopInputMixer } from "../../teleop_input/TeleopInputMixer";

export interface RobotStatus {
    isRunStopped: boolean;
    isDrinkLocked: boolean;
    isHomed: boolean;
    batteryPercent: number;
    isCharging: boolean;
    collisionAvoidance: { enabled: boolean; collisionMonitorActive: boolean };
    toolMetadata?: ToolMetadata;
    buttonStateMap?: ButtonStateMap;
}

/**
 * Subscribe to the robot state a view needs. Mount in one view at a time: some
 * providers keep a single callback.
 */
export function useRobotStatus(): RobotStatus {
    const [isRunStopped, setRunStopped] = React.useState(() => runStopFunctionProvider.getRunStopState());
    const [isDrinkLocked, setDrinkLocked] = React.useState(() => drinkLockFunctionProvider.getDrinkLockState());
    const [isHomed, setHomed] = React.useState(() => homeTheRobotFunctionProvider.getIsHomed() ?? true);
    const [batteryPercent, setBattery] = React.useState(() => batteryStateFunctionProvider.getPercentage());
    const [isCharging, setCharging] = React.useState(() => batteryStateFunctionProvider.isCharging);
    const [collisionAvoidance, setCollisionAvoidance] = React.useState(() =>
        collisionAvoidanceFunctionProvider.getState(),
    );
    const [toolMetadata, setToolMetadata] = React.useState<ToolMetadata>();
    const [buttonStateMap, setButtonStateMap] = React.useState<ButtonStateMap>();

    React.useEffect(() => runStopFunctionProvider.setRunStopStateChangeCallback(setRunStopped), []);
    React.useEffect(() => drinkLockFunctionProvider.setDrinkLockStateChangeCallback(setDrinkLocked), []);
    React.useEffect(() => collisionAvoidanceFunctionProvider.setStateChangeCallback(setCollisionAvoidance), []);
    React.useEffect(() => subscribeToolMetadata(setToolMetadata), []);
    React.useEffect(() => {
        homeTheRobotFunctionProvider.setIsHomedCallback(setHomed);
        batteryStateFunctionProvider.setPercentageChangeCallback(() =>
            setBattery(batteryStateFunctionProvider.getPercentage()),
        );
        batteryStateFunctionProvider.setChargeStateChangeCallback(setCharging);
        buttonFunctionProvider.setOperatorCallback((map) => setButtonStateMap(new Map(map)));
    }, []);

    // The mixer checks these on every tick.
    const gates = React.useRef({ isRunStopped, isHomed, toolMetadata });
    gates.current = { isRunStopped, isHomed, toolMetadata };
    React.useEffect(() => {
        teleopInputMixer.setGates({
            isRunStopped: () => gates.current.isRunStopped,
            isHomed: () => gates.current.isHomed,
            gripperActuated: () => gates.current.toolMetadata?.isActuated !== false,
        });
    }, []);

    return {
        isRunStopped,
        isDrinkLocked,
        isHomed,
        batteryPercent,
        isCharging,
        collisionAvoidance,
        toolMetadata,
        buttonStateMap,
    };
}

// -------------------------------------------------------------- robot actions

export interface RobotActionStatus {
    label: string;
    state: ActionState;
    /** Still running, so Stop applies. */
    running: boolean;
    stop: () => void;
}

const DOCK_SETTLE_MS = 1500;

/**
 * AutoDock / Undock and Pre-grasp, as the Classic view runs them, with the status of
 * whichever is running or last finished.
 *
 * Args:
 *     isCharging: From useRobotStatus; decides whether docking or undocking is offered.
 *     blockPicking: Anything that covers the cameras or stops the robot ends picking.
 */
export function useRobotActions(isCharging: boolean, blockPicking: boolean) {
    const [autoDock, setAutoDock] = React.useState<ActionState>();
    const [undock, setUndock] = React.useState<ActionState>();
    const [pregrasp, setPregrasp] = React.useState<ActionState>();
    const [isPicking, setPicking] = React.useState(false);
    const [chargingSettled, setChargingSettled] = React.useState(isCharging);

    React.useEffect(() => {
        const timer = setTimeout(() => setChargingSettled(isCharging), DOCK_SETTLE_MS);
        return () => clearTimeout(timer);
    }, [isCharging]);

    React.useEffect(() => {
        const timers = new Map<string, ReturnType<typeof setTimeout>>();
        const track =
            (name: string, setState: (state: ActionState | undefined) => void) =>
            (state: ActionState) => {
                clearTimeout(timers.get(name));
                setState(state);
                if (state.alert_type === "info") return;
                timers.set(
                    name,
                    setTimeout(() => setState(undefined), state.alert_type === "error" ? 5000 : 2500),
                );
            };
        const offs = [
            mapFunctionProvider.setAutoDockCallback(track("dock", setAutoDock)),
            mapFunctionProvider.setUndockCallback(track("undock", setUndock)),
            pregraspFunctionProvider.setPregraspCallback(track("pregrasp", setPregrasp)),
        ];
        return () => {
            offs.forEach((off) => off());
            timers.forEach((timer) => clearTimeout(timer));
        };
    }, []);

    React.useEffect(() => {
        if (blockPicking) setPicking(false);
    }, [blockPicking]);

    const pregraspPick = usePregraspPick(pregraspFunctionProvider, isPicking, () => setPicking(false));

    const run = (fn: MapFunction) => {
        FunctionProvider.stopAllActions(true);
        (mapFunctionProvider.provideFunctions(fn) as (() => void) | undefined)?.();
    };

    const candidates: RobotActionStatus[] = [];
    if (undock) candidates.push({ label: "Undock", state: undock, running: undock.alert_type === "info", stop: () => run(MapFunction.StopUndock) });
    if (autoDock) candidates.push({ label: "AutoDock", state: autoDock, running: autoDock.alert_type === "info", stop: () => run(MapFunction.StopAutoDock) });
    if (pregrasp) candidates.push({ label: "Pre-grasp", state: pregrasp, running: pregrasp.alert_type === "info", stop: () => pregraspFunctionProvider.stop() });
    const status = candidates.find((c) => c.running) ?? candidates[0];

    const dockMode: "dock" | "undock" = chargingSettled ? "undock" : "dock";
    const dockBusy = Boolean(autoDock?.alert_type === "info" || undock?.alert_type === "info");

    return {
        status,
        dockMode,
        dockBusy,
        startDock: () => {
            if (dockBusy) return;
            setAutoDock({ state: "Starting", alert_type: "info" });
            run(MapFunction.AutoDock);
        },
        startUndock: () => {
            if (dockBusy) return;
            setUndock({ state: "Starting", alert_type: "info" });
            run(MapFunction.Undock);
        },
        isPicking,
        togglePicking: () => {
            FunctionProvider.stopAllActions(true);
            setPicking((picking) => !picking);
        },
        pregraspPick,
    };
}
