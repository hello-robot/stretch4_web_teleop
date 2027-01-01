/**
 * Big Buttons: every joint on one screen, as large targets.
 *
 * Made for operators who point with a head pointer (large targets, optional dwell to
 * press) or drive by voice with iOS Voice Control (every button named by its label and
 * always on screen, no menus to open). Keyboard (WASD, as in the MuJoCo simulator) and
 * gamepad drive it too, and Customize changes what it shows and how big.
 *
 * Wide screens show the camera beside the controls; phones stack them, with a single
 * button to turn the head camera.
 */

import React from "react";
import { RemoteStream } from "shared/util";
import { runStopFunctionProvider } from "../..";
import { FunctionProvider } from "../../function_providers/FunctionProvider";
import { KeyActionId } from "../../teleop_input/bindings";
import { useGamepadTeleop, useKeyboardTeleop } from "../../teleop_input/useTeleopInputs";
import { LayoutDefinition } from "../../utils/component_definitions";
import { StorageHandler } from "../../storage_handler/StorageHandler";
import type { ClassicIntent } from "../OperatorShell";
import { CameraStage } from "../shared/CameraStage";
import {
    ActionsBar,
    ActionStatusBar,
    BatteryChip,
    CameraDirection,
    ModeControl,
    RunStopButton,
    SpeedControl,
    StatusChips,
    stepSpeed,
} from "../shared/controls";
import { MotionPad } from "../shared/MotionPad";
import { useRobotActions, useRobotStatus } from "../shared/useRobotStatus";
import { useDriveSettings, useNarrow, useViewSettings } from "../shared/viewSettings";
import { VoiceTeleopHost } from "../shared/VoiceTeleopHost";
import { CommandsLegend, InputStatus, KeyCluster } from "./KeyboardPanel";
import { SettingsSheet } from "./SettingsSheet";

export interface BigButtonsViewProps {
    remoteStreams: Map<string, RemoteStream>;
    layout: LayoutDefinition;
    storageHandler: StorageHandler;
    openClassic: (intent?: ClassicIntent) => void;
}

export const BigButtonsView = ({ remoteStreams, layout, storageHandler, openClassic }: BigButtonsViewProps) => {
    const status = useRobotStatus();
    const settings = useViewSettings();
    const narrow = useNarrow();
    const { speed, setSpeed, actionMode, setActionMode } = useDriveSettings(layout, storageHandler);
    const [settingsOpen, setSettingsOpen] = React.useState(false);
    const [legendOpen, setLegendOpen] = React.useState(false);
    const actions = useRobotActions(status.isCharging, status.isRunStopped || settingsOpen);

    const showButtons = settings.controls !== "keyboard";
    const showKeys = settings.controls !== "buttons";
    const keyboardOn = settings.keyboardEnabled && !settingsOpen;
    const dwellMs = settings.dwell ? settings.dwellMs : undefined;

    const legendOpenRef = React.useRef(legendOpen);
    legendOpenRef.current = legendOpen;
    const onKeyAction = React.useCallback(
        (action: KeyActionId) => {
            switch (action) {
                case "stop":
                    FunctionProvider.stopAllActions(true);
                    return;
                case "run-stop":
                    if (legendOpenRef.current) {
                        // Esc closes the commands list first.
                        setLegendOpen(false);
                        return;
                    }
                    if (!runStopFunctionProvider.getRunStopState()) {
                        runStopFunctionProvider.provideFunctions().onClick();
                    }
                    return;
                case "slower":
                    setSpeed(stepSpeed(FunctionProvider.velocityScale, -1));
                    return;
                case "faster":
                    setSpeed(stepSpeed(FunctionProvider.velocityScale, 1));
                    return;
                case "help":
                    setLegendOpen((open) => !open);
                    return;
            }
        },
        [setSpeed],
    );
    useKeyboardTeleop(keyboardOn, onKeyAction);
    useGamepadTeleop(settings.gamepadEnabled && !settingsOpen, (action) => onKeyAction(action));

    // Leaving the view stops whatever it started.
    React.useEffect(() => () => FunctionProvider.stopAllActions(true), []);

    const classes = [
        "ov-view",
        "ov-bb",
        `ov-size-${settings.buttonSize}`,
        narrow ? "is-narrow" : "is-wide",
        settings.controlsSide === "left" ? "controls-left" : "controls-right",
        showButtons ? "" : "keys-only",
    ].join(" ");

    return (
        <div className={classes} onContextMenu={(event) => event.preventDefault()}>
            <VoiceTeleopHost setActionMode={setActionMode} openClassic={openClassic} />
            <header className="ov-topbar">
                <div className="ov-topbar__status">
                    <BatteryChip percent={status.batteryPercent} isCharging={status.isCharging} />
                    {!narrow && <StatusChips status={status} />}
                </div>
                <div className="ov-topbar__settings">
                    <SpeedControl scale={speed} onChange={setSpeed} />
                    <ModeControl mode={actionMode} onChange={setActionMode} />
                </div>
                <div className="ov-topbar__end">
                    <button
                        type="button"
                        className="ov-iconbtn"
                        aria-label="Customize"
                        title="Customize this view"
                        onClick={() => {
                            FunctionProvider.stopAllActions(true);
                            setSettingsOpen(true);
                        }}
                    >
                        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                            <path
                                d="M4 7h10M18 7h2M4 17h4M12 17h8"
                                stroke="currentColor"
                                strokeWidth="1.8"
                                strokeLinecap="round"
                            />
                            <circle cx="16" cy="7" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
                            <circle cx="10" cy="17" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
                        </svg>
                        {!narrow && <span>Customize</span>}
                    </button>
                    <RunStopButton isRunStopped={status.isRunStopped} compact={narrow} />
                </div>
            </header>
            {narrow && <StatusChips status={status} />}

            <main className="ov-bb__main">
                <CameraStage
                    className="ov-bb__camera"
                    remoteStreams={remoteStreams}
                    isPicking={actions.isPicking}
                    pregraspPick={actions.pregraspPick}
                    showInset={settings.showInsetCamera}
                    topLeft={<CameraDirection narrow={narrow} />}
                    bottom={<ActionStatusBar status={actions.status} />}
                />
                <section className="ov-bb__controls" aria-label="Controls">
                    {showButtons && (
                        <MotionPad
                            status={status}
                            actionMode={actionMode}
                            groups={settings.groups}
                            showKeyHints={settings.showKeyHints && !narrow}
                            dwellMs={dwellMs}
                            disabled={actions.isPicking}
                        />
                    )}
                    {showKeys && !narrow && (
                        <div className="ov-keys">
                            <KeyCluster onHelp={() => setLegendOpen((open) => !open)} helpOpen={legendOpen} />
                            <InputStatus keyboard={keyboardOn} gamepadEnabled={settings.gamepadEnabled} />
                            {(settings.controls === "keyboard" || legendOpen) && <CommandsLegend />}
                        </div>
                    )}
                    {!showKeys && !narrow && settings.keyboardEnabled && (
                        <button type="button" className="ov-keyhint" onClick={() => setLegendOpen(true)}>
                            <kbd>?</kbd> Keyboard and gamepad commands
                        </button>
                    )}
                </section>
            </main>

            <footer className="ov-bb__footer">
                <ActionsBar status={status} actions={actions} onOpenClassic={openClassic} dwellMs={dwellMs} />
            </footer>

            {legendOpen && !showKeys && (
                <div className="ov-sheet-backdrop" onClick={() => setLegendOpen(false)}>
                    <div
                        className="ov-sheet ov-sheet--legend"
                        role="dialog"
                        aria-modal="true"
                        aria-label="Keyboard and gamepad commands"
                        onClick={(event) => event.stopPropagation()}
                    >
                        <header className="ov-sheet__head">
                            <h2>Commands</h2>
                            <button type="button" className="ov-btn" onClick={() => setLegendOpen(false)}>
                                Close
                            </button>
                        </header>
                        <div className="ov-sheet__body">
                            <CommandsLegend />
                        </div>
                    </div>
                </div>
            )}
            {settingsOpen && <SettingsSheet onClose={() => setSettingsOpen(false)} />}
        </div>
    );
};
