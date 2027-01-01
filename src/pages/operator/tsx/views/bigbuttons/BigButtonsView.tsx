/**
 * Big Buttons: Classic's Pilot view with every joint on screen at once.
 *
 * The camera, footers, menus and banners are Classic's own. The drive pad is Classic's
 * glass ring with all eight directions (so the robot drives diagonally) and turning in
 * its centre; the lift, arm, wrist and gripper sit below it as glass tiles, so nothing
 * hides behind a pad switch. Every button is named by its label, for iOS Voice Control.
 *
 * On wide screens Classic's column stays on the left and the pad and tiles grow large
 * on the right, for head pointers (with optional dwell to press), keyboard (WASD, as in
 * the MuJoCo simulator) and gamepad.
 */

import React from "react";
import { RemoteStream } from "shared/util";
import { runStopFunctionProvider } from "../..";
import { DrinkLockBanner } from "../../basic_components/DrinkLockBanner";
import { HomingBanner } from "../../basic_components/HomingBanner";
import { FunctionProvider } from "../../function_providers/FunctionProvider";
import { StorageHandler } from "../../storage_handler/StorageHandler";
import { KeyActionId } from "../../teleop_input/bindings";
import {
    useGamepadTeleop,
    useKeyboardTeleop,
} from "../../teleop_input/useTeleopInputs";
import { LayoutDefinition } from "../../utils/component_definitions";
import type { ClassicIntent } from "../OperatorShell";
import { CameraStage } from "../shared/CameraStage";
import {
    CameraButton,
    CameraStatusBars,
    ClassicFooters,
    CubeGlyph,
    FlyingPad,
    useFlyingGripper,
} from "../shared/ClassicChrome";
import { stepSpeed } from "../shared/controls";
import { GlassJoystick, JointTiles } from "../shared/MotionPad";
import { useRobotActions, useRobotStatus } from "../shared/useRobotStatus";
import {
    updateViewSettings,
    useDriveSettings,
    useNarrow,
    useViewSettings,
} from "../shared/viewSettings";
import { VoiceTeleopHost } from "../shared/VoiceTeleopHost";
import { CommandsLegend, InputStatus, KeyCluster } from "./KeyboardPanel";
import { SettingsSheet } from "./SettingsSheet";

export interface BigButtonsViewProps {
    remoteStreams: Map<string, RemoteStream>;
    layout: LayoutDefinition;
    storageHandler: StorageHandler;
    openClassic: (intent?: ClassicIntent) => void;
}

export const BigButtonsView = ({
    remoteStreams,
    layout,
    storageHandler,
    openClassic,
}: BigButtonsViewProps) => {
    const status = useRobotStatus();
    const settings = useViewSettings();
    const narrow = useNarrow();
    const { speed, setSpeed, actionMode, setActionMode } = useDriveSettings(
        layout,
        storageHandler
    );
    const [isCameraVeilVisible, setCameraVeil] = React.useState(false);
    const [settingsOpen, setSettingsOpen] = React.useState(false);
    const [legendOpen, setLegendOpen] = React.useState(false);
    const actions = useRobotActions(
        status.isRunStopped || isCameraVeilVisible || settingsOpen
    );
    const flying = useFlyingGripper(status.isDrinkLocked);

    const keyboardOn =
        settings.keyboardEnabled && !settingsOpen && !isCameraVeilVisible;
    const dwellMs = settings.dwell ? settings.dwellMs : undefined;
    const padsHidden = isCameraVeilVisible || actions.isPicking;

    React.useEffect(() => {
        if (isCameraVeilVisible) FunctionProvider.stopAllActions(true);
    }, [isCameraVeilVisible]);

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
        [setSpeed]
    );
    useKeyboardTeleop(keyboardOn, onKeyAction);
    useGamepadTeleop(settings.gamepadEnabled && !settingsOpen, (action) =>
        onKeyAction(action)
    );

    // Leaving the view stops whatever it started.
    React.useEffect(() => () => FunctionProvider.stopAllActions(true), []);

    const padProps = {
        status,
        actionMode,
        showKeyHints: settings.showKeyHints && !narrow,
        showLabels: settings.showLabels,
        dwellMs,
        disabled: padsHidden,
    };
    const showKeys = settings.controls !== "buttons" && !narrow;
    const showButtons = settings.controls !== "keyboard" || narrow;
    const ring = showButtons && settings.groups.base && (
        <GlassJoystick {...padProps} />
    );
    const tiles = showButtons && (
        <JointTiles
            {...padProps}
            groups={settings.groups}
            layout={narrow ? "rows" : "wide"}
        />
    );

    const cameraButtons = (
        <>
            <CameraButton
                label="Customize"
                onClick={() => {
                    FunctionProvider.stopAllActions(true);
                    setSettingsOpen(true);
                }}
            >
                <SlidersGlyph />
            </CameraButton>
            <CameraButton
                label={settings.show3D ? "Hide 3D view" : "Show 3D view"}
                pressed={settings.show3D}
                onClick={() => updateViewSettings({ show3D: !settings.show3D })}
            >
                <CubeGlyph />
            </CameraButton>
            <CameraButton
                label="Saved poses"
                onClick={() => openClassic("saved-poses")}
            >
                <BookmarkGlyph />
            </CameraButton>
            {!narrow && settings.keyboardEnabled && (
                <CameraButton
                    label="Keyboard and gamepad commands"
                    pressed={legendOpen}
                    onClick={() => setLegendOpen((open) => !open)}
                >
                    <span className="ov-cambtn__text">?</span>
                </CameraButton>
            )}
        </>
    );

    const footers = (
        <ClassicFooters
            status={status}
            speed={speed}
            setSpeed={setSpeed}
            actionMode={actionMode}
            setActionMode={setActionMode}
            isCameraVeilVisible={isCameraVeilVisible}
            setCameraVeil={setCameraVeil}
            isPicking={actions.isPicking}
            togglePicking={actions.togglePicking}
            openClassic={openClassic}
        />
    );

    const classes = [
        "ov-view",
        "ov-bb",
        `ov-size-${settings.buttonSize}`,
        narrow ? "is-narrow" : "is-wide",
        settings.controlsSide === "left" ? "controls-left" : "controls-right",
        padsHidden ? "pads-hidden" : "",
    ].join(" ");

    return (
        <div
            className={classes}
            onContextMenu={(event) => event.preventDefault()}
        >
            <VoiceTeleopHost
                setActionMode={setActionMode}
                openClassic={openClassic}
            />
            <div className="ov-column">
                <div className="ov-column__stage">
                    <HomingBanner
                        robotIsHomed={status.isHomed}
                        isRunStopped={status.isRunStopped}
                        isDrinkLocked={status.isDrinkLocked}
                    />
                    <DrinkLockBanner isDrinkLocked={status.isDrinkLocked} />
                    <CameraStage
                        remoteStreams={remoteStreams}
                        isPicking={actions.isPicking}
                        pregraspPick={actions.pregraspPick}
                        isVeiled={isCameraVeilVisible}
                        showInset={settings.showInsetCamera}
                        show3D={settings.show3D}
                        buttons={cameraButtons}
                        isFlyingGripper={flying.isFlying}
                        onEnterFlyingGripper={flying.enter}
                        flyingGripperBlocked={status.isDrinkLocked}
                        overlay={
                            padsHidden ? undefined : flying.isFlying ? (
                                narrow ? (
                                    <FlyingPad
                                        status={status}
                                        remoteStreams={remoteStreams}
                                        onClose={flying.exit}
                                    />
                                ) : undefined
                            ) : narrow ? (
                                ring
                            ) : undefined
                        }
                        bottom={
                            <CameraStatusBars
                                isPicking={actions.isPicking}
                                pregraspPick={actions.pregraspPick}
                                action={actions.status}
                            />
                        }
                    />
                </div>
                {narrow && !flying.isFlying && (
                    <div className="ov-column__tiles">{tiles}</div>
                )}
                {narrow && footers}
            </div>

            {!narrow && (
                <section className="ov-bb__controls" aria-label="Controls">
                    <div className="ov-bb__pad">
                        {flying.isFlying ? (
                            <FlyingPad
                                status={status}
                                remoteStreams={remoteStreams}
                                onClose={flying.exit}
                                variant="panel"
                            />
                        ) : (
                            <>
                                {ring}
                                {tiles}
                            </>
                        )}
                        {showKeys && (
                            <div className="ov-keys">
                                <KeyCluster
                                    onHelp={() =>
                                        setLegendOpen((open) => !open)
                                    }
                                    helpOpen={legendOpen}
                                />
                                <InputStatus
                                    keyboard={keyboardOn}
                                    gamepadEnabled={settings.gamepadEnabled}
                                />
                            </div>
                        )}
                        {(legendOpen || settings.controls === "keyboard") && (
                            <div className="ov-keys ov-keys--legend">
                                <CommandsLegend />
                            </div>
                        )}
                    </div>
                    {/* On wide screens the camera takes the column's full height. */}
                    {footers}
                </section>
            )}

            {settingsOpen && (
                <SettingsSheet onClose={() => setSettingsOpen(false)} />
            )}
        </div>
    );
};

const SlidersGlyph = () => (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path
            d="M4 7h10M18 7h2M4 17h4M12 17h8"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
        />
        <circle
            cx="16"
            cy="7"
            r="2.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
        />
        <circle
            cx="10"
            cy="17"
            r="2.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
        />
    </svg>
);

const BookmarkGlyph = () => (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path
            d="M7 4h10v16l-5-3.5L7 20z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
        />
    </svg>
);
