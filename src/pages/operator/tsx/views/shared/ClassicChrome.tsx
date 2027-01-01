/**
 * Classic's own footers, status bars and banners, for the Big Buttons and AI views,
 * so every view looks and works the same around its controls:
 *
 * - FooterPilotMode: SPEED, action mode, PRE-GRASP, CAMERA (the head camera direction).
 * - FooterGlobal: battery, the Main Menu (AutoDock / Undock, DrinkLock, Collision
 *   Detection, Localize, mics, AutoNav) and run-stop.
 * - The Pre-grasp, AutoDock and Undock status bar with its Stop button.
 *
 * Scenes that only Classic has (AutoNav, Localize) open Classic.
 */

import React from "react";
import { ActionState, RemoteStream } from "shared/util";
import {
    PlaybackStatusbar,
    StatusbarType,
} from "../../basic_components/PlaybackStatusbar";
import Ellipsis from "../../basic_components/Ellipsis";
import { FunctionProvider } from "../../function_providers/FunctionProvider";
import FooterGlobal from "../../layout_components/FooterGlobal";
import FooterPilotMode from "../../layout_components/FooterPilotMode";
import { PregraspPick } from "../../react_hooks/usePregraspPick";
import { useExclusiveModal } from "../../react_hooks/useExclusiveModal";
import { ButtonCancelPlayback } from "../../static_components/ButtonCancelPlayback";
import FlyingGripperPad from "../../static_components/FlyingGripperPad";
import type { SharedState } from "../../layout_components/CustomizableComponent";
import {
    ActionModeType,
    CameraViewId,
} from "../../utils/component_definitions";
import type { ClassicIntent } from "../OperatorShell";
import type { RobotActionStatus, RobotStatus } from "./useRobotStatus";

type SetState<T> = React.Dispatch<React.SetStateAction<T>>;

export interface ClassicFootersProps {
    status: RobotStatus;
    speed: number;
    setSpeed: (scale: number) => void;
    actionMode: ActionModeType;
    setActionMode: (mode: ActionModeType) => void;
    isCameraVeilVisible: boolean;
    setCameraVeil: SetState<boolean>;
    isPicking: boolean;
    togglePicking: () => void;
    openClassic: (intent?: ClassicIntent) => void;
    /** Hide the SPEED / mode / PRE-GRASP / CAMERA row. */
    hidePilotRow?: boolean;
}

export const ClassicFooters = ({
    status,
    speed,
    setSpeed,
    actionMode,
    setActionMode,
    isCameraVeilVisible,
    setCameraVeil,
    isPicking,
    togglePicking,
    openClassic,
    hidePilotRow,
}: ClassicFootersProps) => {
    const [isMainMenuOpen, setMainMenuOpen] = React.useState(false);
    useExclusiveModal(isMainMenuOpen, () => setMainMenuOpen(false));
    React.useEffect(() => {
        if (isMainMenuOpen) FunctionProvider.stopAllActions(true);
    }, [isMainMenuOpen]);

    // Classic's footers move between its Pilot and AutoNav slides; here AutoNav is Classic.
    const swipeTo: SetState<number> = React.useCallback(
        (next) => {
            const index = typeof next === "function" ? next(0) : next;
            if (index === 1) openClassic("autonav");
        },
        [openClassic]
    );
    const selectScene: SetState<string> = React.useCallback(
        (next) => {
            const scene =
                typeof next === "function" ? next("pilot-mode") : next;
            if (scene === "autonav" || scene === "localize")
                openClassic("autonav");
        },
        [openClassic]
    );

    return (
        <div className="ov-footers">
            {!hidePilotRow && (
                <FooterPilotMode
                    cameraID={CameraViewId.overhead}
                    setCameraID={() => undefined}
                    actionSpeedCurrent={speed}
                    onActionSpeedChange={setSpeed}
                    actionModeCurrent={actionMode}
                    onActionModeChange={setActionMode}
                    isCameraVeilVisible={isCameraVeilVisible}
                    isCameraVeilVisibleSet={setCameraVeil}
                    swipeableViewsIdxSet={swipeTo}
                    sceneSelected="pilot-mode"
                    onSceneSelectedChange={selectScene}
                    isPickingPregrasp={isPicking}
                    onTogglePregrasp={togglePicking}
                    isPregraspDisabled={
                        isCameraVeilVisible || status.isRunStopped
                    }
                />
            )}
            <FooterGlobal
                swipeableViewsIdxSet={swipeTo}
                sceneSelected="pilot-mode"
                onSceneSelectedChange={selectScene}
                isMainMenuOpen={isMainMenuOpen}
                isMainMenuOpenSet={setMainMenuOpen}
            />
        </div>
    );
};

function statusbarType(state?: ActionState): StatusbarType {
    if (state?.alert_type === "warning") return "warning";
    if (state?.alert_type === "error") return "error";
    return "success";
}

/**
 * Classic's status bar along the bottom of the camera: Pre-grasp picking hints, and
 * AutoDock / Undock / Pre-grasp progress with its Stop button.
 */
export const CameraStatusBars = ({
    isPicking,
    pregraspPick,
    action,
}: {
    isPicking: boolean;
    pregraspPick: PregraspPick;
    action?: RobotActionStatus;
}) => (
    <div className="ov-statusbars">
        <PlaybackStatusbar
            isVisible={isPicking}
            type={pregraspPick.isWarning ? "warning" : "info"}
        >
            {pregraspPick.message}
            {pregraspPick.confirm && (
                <button
                    type="button"
                    className="pick-confirm"
                    onClick={pregraspPick.confirm}
                >
                    Go anyway
                </button>
            )}
        </PlaybackStatusbar>
        <PlaybackStatusbar
            isVisible={Boolean(action)}
            type={action?.running ? "success" : statusbarType(action?.state)}
        >
            {action && (
                <div className="mrecord-statusbar-row mrecord-statusbar-row--loose">
                    <span style={{ flex: "none" }}>{action.label}</span>{" "}
                    <span className="mrecord-statusbar-muted">
                        {action.state.state}
                        {action.running && (
                            <>
                                &nbsp;
                                <Ellipsis />
                            </>
                        )}
                    </span>
                </div>
            )}
        </PlaybackStatusbar>
        <ButtonCancelPlayback
            isRecordingPlaying={Boolean(action?.running)}
            handlePlaybackCancel={() => action?.stop()}
        />
    </div>
);

/** A small square button on the camera, like Classic's. */
export const CameraButton = ({
    label,
    onClick,
    children,
    pressed,
}: {
    label: string;
    onClick: () => void;
    children: React.ReactNode;
    pressed?: boolean;
}) => (
    <button
        type="button"
        className={`ov-cambtn ${pressed ? "is-on" : ""}`}
        aria-label={label}
        aria-pressed={pressed}
        title={label}
        onClick={onClick}
    >
        {children}
    </button>
);

/** A cube, for the 3D view's toggle. */
export const CubeGlyph = () => (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path
            d="M12 3 4 7.5v9L12 21l8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
        />
    </svg>
);

/**
 * Flying Gripper as Classic runs it: entering or leaving stops all motion, and
 * DrinkLock both blocks it and ends it.
 */
export function useFlyingGripper(isDrinkLocked: boolean) {
    const [isFlying, setFlyingState] = React.useState(false);
    const setFlying = React.useCallback((next: boolean) => {
        // Never carry an in-flight press across a pad swap.
        FunctionProvider.stopAllActions(true);
        setFlyingState(next);
    }, []);
    React.useEffect(() => {
        if (isDrinkLocked && isFlying) setFlying(false);
    }, [isDrinkLocked, isFlying, setFlying]);
    return {
        isFlying,
        enter: React.useCallback(() => setFlying(true), [setFlying]),
        exit: React.useCallback(() => setFlying(false), [setFlying]),
    };
}

/**
 * Classic's flying gripper pad, sized to fill its container the way Classic sizes it
 * to the camera.
 */
export const FlyingPad = ({
    status,
    remoteStreams,
    onClose,
    variant = "camera",
}: {
    status: RobotStatus;
    remoteStreams: Map<string, RemoteStream>;
    onClose: () => void;
    /** camera: over a camera view. panel: in a controls area of its own. */
    variant?: "camera" | "panel";
}) => {
    const sharedState: SharedState = {
        customizing: false,
        onSelect: () => undefined,
        remoteStreams,
        buttonStateMap: status.buttonStateMap,
        toolMetadata: status.toolMetadata,
        robotIsHomed: status.isHomed,
        isRunStopped: status.isRunStopped,
        isDrinkLocked: status.isDrinkLocked,
        // The pad does not play back recordings; Classic's movement recorder does.
        idxFixedRecordingPlaying: -1,
        idxFixedRecordingPlayingSet: () => undefined,
    };
    return (
        <div className={`ov-flypad ov-flypad--${variant}`}>
            <FlyingGripperPad onClose={onClose} sharedState={sharedState} />
        </div>
    );
};
