/**
 * Robot state the new views need from the function providers, and Pre-grasp picking
 * with the progress of AutoDock / Undock / Pre-grasp.
 */

import React from "react";
import { ActionState, ToolMetadata } from "shared/util";
import {
    buttonFunctionProvider,
    collisionAvoidanceFunctionProvider,
    drinkLockFunctionProvider,
    homeTheRobotFunctionProvider,
    mapFunctionProvider,
    pregraspFunctionProvider,
    runStopFunctionProvider,
    subscribeToolMetadata,
} from "../..";
import { ButtonStateMap } from "../../function_providers/ButtonFunctionProvider";
import { FunctionProvider } from "../../function_providers/FunctionProvider";
import { MapFunction } from "../../layout_components/AutoNav";
import { usePregraspPick } from "../../react_hooks/usePregraspPick";
import { teleopInputMixer } from "../../teleop_input/TeleopInputMixer";

export interface RobotStatus {
    isRunStopped: boolean;
    isDrinkLocked: boolean;
    isHomed: boolean;
    collisionAvoidance: { enabled: boolean; collisionMonitorActive: boolean };
    toolMetadata?: ToolMetadata;
    buttonStateMap?: ButtonStateMap;
}

/**
 * Subscribe to the robot state a view needs. Mount in one view at a time: some
 * providers keep a single callback. The battery's belong to FooterGlobal.
 */
export function useRobotStatus(): RobotStatus {
    const [isRunStopped, setRunStopped] = React.useState(() =>
        runStopFunctionProvider.getRunStopState()
    );
    const [isDrinkLocked, setDrinkLocked] = React.useState(() =>
        drinkLockFunctionProvider.getDrinkLockState()
    );
    const [isHomed, setHomed] = React.useState(
        () => homeTheRobotFunctionProvider.getIsHomed() ?? true
    );
    const [collisionAvoidance, setCollisionAvoidance] = React.useState(() =>
        collisionAvoidanceFunctionProvider.getState()
    );
    const [toolMetadata, setToolMetadata] = React.useState<ToolMetadata>();
    const [buttonStateMap, setButtonStateMap] =
        React.useState<ButtonStateMap>();

    React.useEffect(
        () =>
            runStopFunctionProvider.setRunStopStateChangeCallback(
                setRunStopped
            ),
        []
    );
    React.useEffect(
        () =>
            drinkLockFunctionProvider.setDrinkLockStateChangeCallback(
                setDrinkLocked
            ),
        []
    );
    React.useEffect(
        () =>
            collisionAvoidanceFunctionProvider.setStateChangeCallback(
                setCollisionAvoidance
            ),
        []
    );
    React.useEffect(() => subscribeToolMetadata(setToolMetadata), []);
    React.useEffect(() => {
        homeTheRobotFunctionProvider.setIsHomedCallback(setHomed);
        buttonFunctionProvider.setOperatorCallback((map) =>
            setButtonStateMap(new Map(map))
        );
    }, []);

    // The mixer checks these on every tick.
    const gates = React.useRef({ isRunStopped, isHomed, toolMetadata });
    gates.current = { isRunStopped, isHomed, toolMetadata };
    React.useEffect(() => {
        teleopInputMixer.setGates({
            isRunStopped: () => gates.current.isRunStopped,
            isHomed: () => gates.current.isHomed,
            gripperActuated: () =>
                gates.current.toolMetadata?.isActuated !== false,
        });
    }, []);

    return {
        isRunStopped,
        isDrinkLocked,
        isHomed,
        collisionAvoidance,
        toolMetadata,
        buttonStateMap,
    };
}

export interface RobotActionStatus {
    label: string;
    state: ActionState;
    /** Still running, so Stop applies. */
    running: boolean;
    stop: () => void;
}

/**
 * Pre-grasp picking, and the status of whichever of AutoDock, Undock and Pre-grasp is
 * running or last finished (FooterGlobal's Main Menu starts docking).
 *
 * Args:
 *     blockPicking: Anything that covers the cameras or stops the robot ends picking.
 */
export function useRobotActions(blockPicking: boolean) {
    const [autoDock, setAutoDock] = React.useState<ActionState>();
    const [undock, setUndock] = React.useState<ActionState>();
    const [pregrasp, setPregrasp] = React.useState<ActionState>();
    const [isPicking, setPicking] = React.useState(false);

    React.useEffect(() => {
        const timers = new Map<string, ReturnType<typeof setTimeout>>();
        const track =
            (
                name: string,
                setState: (state: ActionState | undefined) => void
            ) =>
            (state: ActionState) => {
                clearTimeout(timers.get(name));
                setState(state);
                if (state.alert_type === "info") return;
                timers.set(
                    name,
                    setTimeout(
                        () => setState(undefined),
                        state.alert_type === "error" ? 4000 : 1500
                    )
                );
            };
        const offs = [
            mapFunctionProvider.setAutoDockCallback(track("dock", setAutoDock)),
            mapFunctionProvider.setUndockCallback(track("undock", setUndock)),
            pregraspFunctionProvider.setPregraspCallback(
                track("pregrasp", setPregrasp)
            ),
        ];
        return () => {
            offs.forEach((off) => off());
            timers.forEach((timer) => clearTimeout(timer));
        };
    }, []);

    React.useEffect(() => {
        if (blockPicking) setPicking(false);
    }, [blockPicking]);

    const pregraspPick = usePregraspPick(
        pregraspFunctionProvider,
        isPicking,
        () => setPicking(false)
    );

    const stopMap = (fn: MapFunction) =>
        (
            mapFunctionProvider.provideFunctions(fn) as (() => void) | undefined
        )?.();

    // As in Classic, show whichever is running, so a leftover result can't hide Stop.
    const candidates: RobotActionStatus[] = [];
    if (undock) {
        candidates.push({
            label: "Undock",
            state: undock,
            running: undock.alert_type === "info",
            stop: () => stopMap(MapFunction.StopUndock),
        });
    }
    if (autoDock) {
        candidates.push({
            label: "AutoDock",
            state: autoDock,
            running: autoDock.alert_type === "info",
            stop: () => stopMap(MapFunction.StopAutoDock),
        });
    }
    if (pregrasp) {
        candidates.push({
            label: "Pre-grasp",
            state: pregrasp,
            running: pregrasp.alert_type === "info",
            stop: () => pregraspFunctionProvider.stop(),
        });
    }
    const status = candidates.find((c) => c.running) ?? candidates[0];

    return {
        status,
        isPicking,
        togglePicking: () => {
            FunctionProvider.stopAllActions(true);
            setPicking((picking) => !picking);
        },
        pregraspPick,
    };
}
