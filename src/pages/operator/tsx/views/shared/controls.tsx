/**
 * Controls shared by the Big Buttons and AI views: run-stop, speed, action mode,
 * camera direction, robot status chips and the robot actions bar.
 */

import React from "react";
import { FEATURE_PREGRASP } from "shared/featureFlags";
import { PROFILE_SCALES, SpeedProfile } from "shared/util";
import runStopRunIcon from "operator/icons/RunStop_Run.svg";
import runStopStopIcon from "operator/icons/RunStop_Stop.svg";
import drinkLockIcon from "operator/icons/IconDrink.svg";
import antiCollisionIcon from "operator/icons/IconAntiCollision.png";
import {
    cameraSwitcherFunctionProvider,
    collisionAvoidanceFunctionProvider,
    drinkLockFunctionProvider,
    homeTheRobotFunctionProvider,
    runStopFunctionProvider,
} from "../..";
import { HomeTheRobotFunction } from "../../basic_components/HomingBanner";
import { CameraSwitcherFunctions } from "../../function_providers/CameraSwitcherFunctionProvider";
import { FunctionProvider } from "../../function_providers/FunctionProvider";
import { ActionModeType } from "../../utils/component_definitions";
import { RobotAudioPlayer } from "../../utils/robotAudioPlayer";
import { BigButton } from "./BigButton";
import type { RobotActionStatus, RobotStatus } from "./useRobotStatus";

// ------------------------------------------------------------------ run-stop

export const RunStopButton = ({ isRunStopped, compact }: { isRunStopped: boolean; compact?: boolean }) => (
    <button
        type="button"
        className={`ov-runstop ${isRunStopped ? "is-stopped" : ""} ${compact ? "is-compact" : ""}`}
        aria-label={isRunStopped ? "Resume robot" : "Run-stop robot"}
        aria-pressed={isRunStopped}
        title={isRunStopped ? "Resume the robot (releases run-stop)" : "Run-stop: stop the robot now (Esc)"}
        onClick={() => runStopFunctionProvider.provideFunctions().onClick()}
    >
        <img src={isRunStopped ? runStopRunIcon : runStopStopIcon} alt="" aria-hidden="true" />
        <span>{isRunStopped ? "Resume" : "Run-stop"}</span>
    </button>
);

// --------------------------------------------------------------- segmented

interface SegmentedOption<T> {
    value: T;
    label: string;
    title?: string;
}

export function Segmented<T extends string | number>({
    label,
    options,
    value,
    onChange,
    className,
}: {
    label: string;
    options: SegmentedOption<T>[];
    value: T;
    onChange: (value: T) => void;
    className?: string;
}) {
    return (
        <div className={`ov-seg ${className ?? ""}`} role="radiogroup" aria-label={label}>
            <span className="ov-seg__label" aria-hidden="true">
                {label}
            </span>
            <div className="ov-seg__options">
                {options.map((option) => (
                    <button
                        key={String(option.value)}
                        type="button"
                        role="radio"
                        aria-checked={option.value === value}
                        aria-label={`${label} ${option.label}`}
                        title={option.title ?? option.label}
                        className={option.value === value ? "is-on" : ""}
                        onClick={() => onChange(option.value)}
                    >
                        {option.label}
                    </button>
                ))}
            </div>
        </div>
    );
}

const SPEEDS: SpeedProfile[] = ["slow", "medium", "fast"];

export const SpeedControl = ({ scale, onChange }: { scale: number; onChange: (scale: number) => void }) => (
    <Segmented
        label="Speed"
        value={SPEEDS.find((s) => PROFILE_SCALES[s] === scale) ?? "medium"}
        options={[
            { value: "slow", label: "Slow" },
            { value: "medium", label: "Medium" },
            { value: "fast", label: "Fast" },
        ]}
        onChange={(speed) => onChange(PROFILE_SCALES[speed])}
    />
);

/** The next speed up or down from a scale, clamped at the ends. */
export function stepSpeed(scale: number, direction: 1 | -1): number {
    const index = Math.max(0, SPEEDS.findIndex((s) => PROFILE_SCALES[s] === scale));
    return PROFILE_SCALES[SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, index + direction))]];
}

export const ModeControl = ({ mode, onChange }: { mode: ActionModeType; onChange: (mode: ActionModeType) => void }) => (
    <Segmented
        label="Mode"
        value={mode}
        options={[
            { value: ActionModeType.PressAndHold, label: "Hold", title: "Press and hold: moves while held" },
            { value: ActionModeType.ClickClick, label: "Tap", title: "Tap to start, tap again to stop" },
            { value: ActionModeType.StepActions, label: "Step", title: "Each tap moves a small step" },
        ]}
        onChange={onChange}
    />
);

// ---------------------------------------------------------- camera direction

export type Perspective = "left" | "center" | "right";
const PERSPECTIVES: Perspective[] = ["left", "center", "right"];
const PERSPECTIVE_FUNCTIONS: Record<Perspective, CameraSwitcherFunctions> = {
    left: CameraSwitcherFunctions.SetCameraLeft,
    center: CameraSwitcherFunctions.SetCameraCenter,
    right: CameraSwitcherFunctions.SetCameraRight,
};

// The head camera's direction, shared by the views. The Classic switcher starts on right.
let perspective: Perspective = "right";
const perspectiveListeners = new Set<() => void>();

export function setPerspective(next: Perspective) {
    perspective = next;
    (cameraSwitcherFunctionProvider.provideFunctions(PERSPECTIVE_FUNCTIONS[next]) as (() => void) | undefined)?.();
    perspectiveListeners.forEach((listener) => listener());
}

export function usePerspective(): Perspective {
    return React.useSyncExternalStore(
        (listener) => {
            perspectiveListeners.add(listener);
            return () => {
                perspectiveListeners.delete(listener);
            };
        },
        () => perspective,
        () => perspective,
    );
}

const PERSPECTIVE_LABELS: Record<Perspective, string> = { left: "Left", center: "Center", right: "Right" };

/**
 * Where the head camera looks. Wide screens show all three directions; narrow ones a
 * single button that turns to the next.
 */
export const CameraDirection = ({ narrow }: { narrow: boolean }) => {
    const current = usePerspective();
    if (narrow) {
        const next = PERSPECTIVES[(PERSPECTIVES.indexOf(current) + 1) % PERSPECTIVES.length];
        return (
            <button
                type="button"
                className="ov-camdir-cycle"
                aria-label={`Camera direction ${PERSPECTIVE_LABELS[current]}`}
                title={`Camera looks ${PERSPECTIVE_LABELS[current].toLowerCase()}; tap for ${PERSPECTIVE_LABELS[next].toLowerCase()}`}
                onClick={() => setPerspective(next)}
            >
                <CameraGlyph direction={current} />
                <span>{PERSPECTIVE_LABELS[current]}</span>
            </button>
        );
    }
    return (
        <Segmented
            className="ov-camdir"
            label="Camera"
            value={current}
            options={PERSPECTIVES.map((p) => ({ value: p, label: PERSPECTIVE_LABELS[p], title: `Camera looks ${p}` }))}
            onChange={setPerspective}
        />
    );
};

const CameraGlyph = ({ direction }: { direction: Perspective }) => (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <path
            d="M4 8h3l1.5-2h7L17 8h3v11H4z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
        />
        <circle
            cx={direction === "left" ? 10 : direction === "right" ? 14 : 12}
            cy="13.5"
            r="3"
            fill="currentColor"
        />
    </svg>
);

// ----------------------------------------------------------------- status

export const BatteryChip = ({ percent, isCharging }: { percent: number; isCharging: boolean }) => {
    const tone = percent > 40 ? "ok" : percent > 20 ? "low" : "critical";
    return (
        <span
            className={`ov-chip ov-battery ov-battery--${tone}`}
            role="img"
            aria-label={`Battery ${percent} percent${isCharging ? ", charging" : ""}`}
            title={`Battery ${percent}%${isCharging ? " (charging)" : ""}`}
        >
            <span className="ov-battery__shell" aria-hidden="true">
                <span className="ov-battery__fill" style={{ width: `${Math.max(4, percent)}%` }} />
            </span>
            <span aria-hidden="true">
                {percent}%{isCharging ? " ⚡" : ""}
            </span>
        </span>
    );
};

export const StatusChips = ({ status }: { status: RobotStatus }) => (
    <div className="ov-chips" role="status" aria-live="polite">
        {status.isRunStopped && <span className="ov-chip ov-chip--danger">Run-stopped</span>}
        {!status.isHomed && <span className="ov-chip ov-chip--warn">Not homed</span>}
        {status.isDrinkLocked && <span className="ov-chip ov-chip--warn">DrinkLock on</span>}
        {status.collisionAvoidance.collisionMonitorActive && status.collisionAvoidance.enabled && (
            <span className="ov-chip ov-chip--info">Collision detection on</span>
        )}
    </div>
);

/** The status of AutoDock / Undock / Pre-grasp while it runs, with Stop. */
export const ActionStatusBar = ({ status }: { status?: RobotActionStatus }) => {
    if (!status) return null;
    const tone =
        status.state.alert_type === "error"
            ? "error"
            : status.state.alert_type === "warning"
              ? "warning"
              : status.running
                ? "info"
                : "success";
    return (
        <div className={`ov-actionstatus ov-actionstatus--${tone}`} role="status" aria-live="polite">
            <strong>{status.label}</strong>
            <span>
                {status.state.state}
                {status.running ? "…" : ""}
            </span>
            {status.running && (
                <button type="button" className="ov-actionstatus__stop" onClick={status.stop}>
                    Stop {status.label}
                </button>
            )}
        </div>
    );
};

// ----------------------------------------------------------------- actions

export interface ActionsBarProps {
    status: RobotStatus;
    actions: {
        dockMode: "dock" | "undock";
        dockBusy: boolean;
        startDock: () => void;
        startUndock: () => void;
        isPicking: boolean;
        togglePicking: () => void;
    };
    /** Open the Classic view on its map or saved poses. */
    onOpenClassic?: (intent: "autonav" | "saved-poses") => void;
    dwellMs?: number;
    /** Extra tiles, e.g. the AI view's New chat. */
    children?: React.ReactNode;
    /** Actions that have no room stay reachable from More. */
    variant?: "bar" | "grid";
}

/** Every robot action Classic's footer and Main Menu offer, as big tiles. */
export const ActionsBar = ({ status, actions, onOpenClassic, dwellMs, children, variant = "bar" }: ActionsBarProps) => {
    const [robotMuted, setRobotMuted] = React.useState(() => RobotAudioPlayer.getInstance().getMuted());
    React.useEffect(() => RobotAudioPlayer.getInstance().addMuteListener(setRobotMuted), []);
    const collision = status.collisionAvoidance;
    const collisionOn = collision.collisionMonitorActive && collision.enabled;

    return (
        <div className={`ov-actions ov-actions--${variant}`} role="toolbar" aria-label="Robot actions">
            {!status.isHomed && (
                <BigButton
                    tone="accent"
                    label="Home robot"
                    icon={<span className="ov-emoji">⌂</span>}
                    dwellMs={dwellMs}
                    disabled={status.isRunStopped || status.isDrinkLocked}
                    disabledReason={status.isRunStopped ? "Run-stop is on" : "DrinkLock is on"}
                    onPress={() => {
                        FunctionProvider.stopAllActions(true);
                        homeTheRobotFunctionProvider.provideFunctions(HomeTheRobotFunction.Home)?.();
                    }}
                />
            )}
            {actions.dockMode === "dock" ? (
                <BigButton
                    label="AutoDock"
                    icon={<DockGlyph />}
                    dwellMs={dwellMs}
                    active={actions.dockBusy}
                    disabled={status.isRunStopped || actions.dockBusy}
                    disabledReason={actions.dockBusy ? "Docking" : "Run-stop is on"}
                    onPress={actions.startDock}
                />
            ) : (
                <BigButton
                    label="Undock"
                    icon={<DockGlyph undock />}
                    dwellMs={dwellMs}
                    active={actions.dockBusy}
                    disabled={status.isRunStopped || actions.dockBusy}
                    disabledReason={actions.dockBusy ? "Undocking" : "Run-stop is on"}
                    onPress={actions.startUndock}
                />
            )}
            {FEATURE_PREGRASP && (
                <BigButton
                    label="Pre-grasp"
                    icon={<TargetGlyph />}
                    dwellMs={dwellMs}
                    active={actions.isPicking}
                    pressed={actions.isPicking}
                    disabled={status.isRunStopped}
                    disabledReason="Run-stop is on"
                    onPress={actions.togglePicking}
                />
            )}
            <BigButton
                label={status.isDrinkLocked ? "Unlock DrinkLock" : "DrinkLock"}
                icon={<img src={drinkLockIcon} alt="" />}
                dwellMs={dwellMs}
                active={status.isDrinkLocked}
                pressed={status.isDrinkLocked}
                tone={status.isDrinkLocked ? "warning" : "default"}
                onPress={() => drinkLockFunctionProvider.provideFunctions().toggle()}
            />
            <BigButton
                label="Collision Detection"
                icon={<img src={antiCollisionIcon} alt="" />}
                dwellMs={dwellMs}
                active={collisionOn}
                pressed={collision.enabled}
                disabled={!collision.collisionMonitorActive}
                disabledReason="The collision monitor is not running"
                onPress={() => collisionAvoidanceFunctionProvider.provideFunctions().onClick()}
            />
            {onOpenClassic && (
                <>
                    <BigButton
                        label="Map"
                        icon={<MapGlyph />}
                        dwellMs={dwellMs}
                        onPress={() => onOpenClassic("autonav")}
                    />
                    <BigButton
                        label="Saved poses"
                        icon={<PosesGlyph />}
                        dwellMs={dwellMs}
                        onPress={() => onOpenClassic("saved-poses")}
                    />
                </>
            )}
            <BigButton
                label={robotMuted ? "Unmute robot mic" : "Mute robot mic"}
                icon={<span className="ov-emoji">{robotMuted ? "🔇" : "🔊"}</span>}
                dwellMs={dwellMs}
                pressed={!robotMuted}
                onPress={() => {
                    const player = RobotAudioPlayer.getInstance();
                    if (player.getMuted()) player.unlockFromUserGesture();
                    player.toggleMuted();
                }}
            />
            {children}
        </div>
    );
};

const DockGlyph = ({ undock }: { undock?: boolean }) => (
    <svg viewBox="0 0 24 24" width="100%" height="100%" aria-hidden="true">
        <rect x="3" y="15" width="18" height="5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <path
            d={undock ? "M12 13V4M8 7.5 12 4l4 3.5" : "M12 4v9M8 9.5l4 3.5 4-3.5"}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

const TargetGlyph = () => (
    <svg viewBox="0 0 24 24" width="100%" height="100%" aria-hidden="true">
        <circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="12" cy="12" r="2.5" fill="currentColor" />
        <path d="M12 1.5v4M12 18.5v4M1.5 12h4M18.5 12h4" stroke="currentColor" strokeWidth="1.6" />
    </svg>
);

const MapGlyph = () => (
    <svg viewBox="0 0 24 24" width="100%" height="100%" aria-hidden="true">
        <path
            d="M3 6.5 9 4l6 2.5L21 4v13.5L15 20l-6-2.5L3 20z M9 4v13.5 M15 6.5V20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
        />
    </svg>
);

const PosesGlyph = () => (
    <svg viewBox="0 0 24 24" width="100%" height="100%" aria-hidden="true">
        <path
            d="M6 3h12v18l-6-4-6 4z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
        />
    </svg>
);
