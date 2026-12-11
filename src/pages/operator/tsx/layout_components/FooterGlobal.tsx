import React, {
    useCallback,
    useEffect,
    useMemo,
    useState,
    useSyncExternalStore,
} from "react";

import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import MicIcon from "@mui/icons-material/Mic";
import MicOffIcon from "@mui/icons-material/MicOff";

import MainMenu from "../basic_components/MainMenu";
import SceneCarousel, {
    SceneItem,
} from "../basic_components/SceneCarousel";
import MagneticWrapper from "../static_components/MagneticWrapper";
import runStopRunIcon from "operator/icons/RunStop_Run.svg";
import runStopStopIcon from "operator/icons/RunStop_Stop.svg";
import "operator/css/FooterGlobal.css";
import {
    batteryStateFunctionProvider,
    runStopFunctionProvider,
    underMapFunctionProvider,
} from "..";
import { BatteryStateFunctions } from "../function_providers/BatteryStateFunctionProvider";
import { FunctionProvider } from "../function_providers/FunctionProvider";
import { RunStopFunctions } from "../function_providers/RunStopFunctionProvider";
import { UnderMapButton } from "../function_providers/UnderMapFunctionProvider";
import {
    isVoiceControlEnabled,
    subscribeOperatorVoiceSvc,
} from "shared/operatorVoiceSession";
import {
    getVoiceStatusSnapshot,
    setVoiceStatus,
    useVoiceStatus,
} from "../voice/voiceStatusStore";
import { bumpVoiceCommandActivity } from "../voice/voiceCommandActivity";
import { recoverVoiceMicFromUserGesture } from "../voice/voiceMicRecoverBridge";
import { RobotAudioPlayer } from "../utils/robotAudioPlayer";
import { localizeFlow, useLocalizeFlow } from "../localize/localizeFlowStore";

/** Menu tiles that run an action without changing the selected scene/footer label. */
const ACTION_TILE_IDS = new Set([
    "mic-mute",
    "robot-mic-mute",
    "localize",
    "reload-app",
]);
// @flag voice_control_interface
// Loaded lazily so the animated voice chrome is fetched only once
// isVoiceControlEnabled() is true.
const VoicePilotSceneChrome = React.lazy(
    () => import("../static_components/VoicePilotSceneChrome")
);

interface FooterGlobalProps {
    swipeableViewsIdxSet: React.Dispatch<React.SetStateAction<number>>;
    sceneSelected: string;
    onSceneSelectedChange: React.Dispatch<React.SetStateAction<string>>;
    isMainMenuOpen: boolean;
    isMainMenuOpenSet: React.Dispatch<React.SetStateAction<boolean>>;
}

const FooterGlobal: React.FC<FooterGlobalProps> = ({
    swipeableViewsIdxSet,
    sceneSelected,
    onSceneSelectedChange,
    isMainMenuOpen,
    isMainMenuOpenSet,
}) => {
    const [isRunStopped, isRunStoppedSet] = useState<boolean>(false);
    const [batteryPercentage, batteryPercentageSet] = useState<number>(0);
    const [isCharging, isChargingSet] = useState<boolean>(false);
    const [isRobotAudioMuted, isRobotAudioMutedSet] = useState<boolean>(
        RobotAudioPlayer.getInstance().getMuted()
    );
    // @flag voice_control_interface
    const voiceSvc = useSyncExternalStore(
        subscribeOperatorVoiceSvc,
        isVoiceControlEnabled,
    );
    const { connected: voiceConnected, micMuted } = useVoiceStatus();
    const isLocalizing = useLocalizeFlow().step.kind !== "idle";

    useEffect(() => {
        const unsubscribe =
            runStopFunctionProvider.setRunStopStateChangeCallback(
                isRunStoppedSet
            );
        return () => {
            unsubscribe();
        };
    }, []);
    const functs: RunStopFunctions = runStopFunctionProvider.provideFunctions();

    batteryStateFunctionProvider.setPercentageChangeCallback(batteryPercentageSet);
    batteryStateFunctionProvider.setChargeStateChangeCallback(isChargingSet);
    const batteryFuncts: BatteryStateFunctions = batteryStateFunctionProvider.provideFunctions();

    /** Open the map and start the guided localization flow (auto → tag → manual). */
    const startLocalize = () => {
        FunctionProvider.stopAllActions(true);
        onSceneSelectedChange("autonav");
        swipeableViewsIdxSet(1);
        isMainMenuOpenSet(false);
        localizeFlow.start();
    };

    useEffect(() => {
        const unsubscribe = RobotAudioPlayer.getInstance().addMuteListener(
            (muted) => isRobotAudioMutedSet(muted)
        );
        return () => {
            unsubscribe();
        };
    }, []);

    const scenes: SceneItem[] = useMemo(
        () => [
            {
                id: "pilot-mode",
                name: "Pilot",
                description: "TextDescription",
                onClick: () => {
                    swipeableViewsIdxSet(0);
                    onSceneSelectedChange("pilot-mode");
                },
                icon: <CheckCircleIcon />,
                enabled: true,
            },
            {
                id: "autonav",
                name: "AutoNav",
                description: "TextDescription",
                onClick: () => {
                    onSceneSelectedChange("autonav");
                    swipeableViewsIdxSet(1);
                },
                icon: <CheckCircleIcon />,
                enabled: true,
            },
            {
                id: "localize",
                name: "Localize",
                description: "Find Stretch on the map",
                onClick: startLocalize,
                icon: <CheckCircleIcon />,
                enabled: true,
            },
            {
                id: "robot-mic-mute",
                name: isRobotAudioMuted ? "Unmute Robot Mic" : "Mute Robot Mic",
                description: "Toggle robot microphone audio stream playback",
                onClick: () => {
                    const player = RobotAudioPlayer.getInstance();
                    if (player.getMuted()) {
                        player.unlockFromUserGesture();
                    }
                    player.toggleMuted();
                },
                icon: isRobotAudioMuted ? <MicOffIcon /> : <MicIcon />,
                enabled: true,
            },
            // @flag voice_control_interface
            ...(voiceSvc
                ? [
                    {
                        id: "mic-mute",
                        name: micMuted
                            ? "Enable Voice Control"
                            : "Disable Voice Control",
                        description: "Toggle microphone uplink to OpenAI",
                        onClick: () => {
                            const nextMuted =
                                !getVoiceStatusSnapshot().micMuted;
                            setVoiceStatus({ micMuted: nextMuted });
                            if (!nextMuted) {
                                bumpVoiceCommandActivity();
                                // Reacquire from this tap — iOS needs the gesture for getUserMedia.
                                void recoverVoiceMicFromUserGesture();
                            }
                        },
                        icon: micMuted ? <MicOffIcon /> : <MicIcon />,
                        enabled: voiceConnected,
                    } satisfies SceneItem,
                ]
                : []),
            {
                id: "reload-app",
                name: "Reload App",
                description: "Reload the operator page",
                onClick: () => {
                    try {
                        const cancelFn = underMapFunctionProvider?.provideFunctions(
                            UnderMapButton.CancelGoal,
                        ) as (() => void) | undefined;
                        cancelFn?.();
                    } catch (e) {
                        console.warn("Failed to cancel navigation on reload:", e);
                    }
                    setTimeout(() => {
                        window.location.reload();
                    }, 150);
                },
                enabled: true,
            },
            {
                id: "autodock",
                name: "AutoDock",
                description: "TextDescription",
                onClick: () => console.log("You selected 'autodock'"),
                icon: <CheckCircleIcon />,
                enabled: false,
            },
        ],
        [
            voiceSvc,
            onSceneSelectedChange,
            swipeableViewsIdxSet,
            micMuted,
            voiceConnected,
            isRobotAudioMuted,
        ]
    );

    const handleSceneSelect = (scene: SceneItem) => {
        FunctionProvider.stopAllActions(true);
        // Action-only items run their handler without switching the active scene.
        if (scene.id === "localize") {
            scene.onClick?.(); // switches to the map and closes the menu itself
            return;
        }
        if (scene.id === "robot-mic-mute" || scene.id === "mic-mute") {
            scene.onClick?.();
            isMainMenuOpenSet(false);
            return;
        }
        onSceneSelectedChange(scene.id);
        scene.onClick?.();
        isMainMenuOpenSet(false);
    };

    // Localize runs on the AutoNav map; label it Localize while the flow is active.
    const sceneNameCurrent = isLocalizing
        ? "Localize"
        : scenes.find((scene) => scene.id === sceneSelected)?.name;

    return (
        <div className="footer-global">
            <div className="battery-container">
                <span
                    className="battery-percentage"
                    style={{ color: batteryFuncts.getBatteryColor() }}
                >
                    {batteryFuncts.getPercentage()}
                </span>
                <img
                    src={batteryFuncts.getBatteryIcon()}
                    alt="Battery"
                    className="battery"
                />
            </div>
            <div className="scene-menu-button-container">
                <button
                    className="scene-menu-button"
                    onPointerDown={() => {
                        FunctionProvider.stopAllActions(true);
                    }}
                    onClick={() => {
                        FunctionProvider.stopAllActions(true);
                        isMainMenuOpenSet(true);
                    }}
                >
                    {/* @flag voice_control_interface */}
                    {voiceSvc ? (
                        <React.Suspense
                            fallback={
                                <span className="scene-menu-button__label">
                                    {sceneNameCurrent}
                                </span>
                            }
                        >
                            <VoicePilotSceneChrome
                                sceneSelected={isLocalizing ? "localize" : sceneSelected}
                                fallbackName={sceneNameCurrent}
                            />
                        </React.Suspense>
                    ) : (
                        <span className="scene-menu-button__label">
                         {sceneNameCurrent}
                        </span>
                    )}
                </button>
                <MainMenu
                    isOpen={isMainMenuOpen}
                    title="Main Menu"
                    onClose={() => isMainMenuOpenSet(false)}
                    footer={
                        <MagneticWrapper>
                            <button
                                type="button"
                                className="btn btn-tertiary"
                                aria-label="Close main menu"
                                onClick={() => {
                                    FunctionProvider.stopAllActions(true);
                                    isMainMenuOpenSet(false);
                                }}
                            >
                                Close
                            </button>
                        </MagneticWrapper>
                    }
                    children={
                        <SceneCarousel
                            scenes={scenes}
                            onSceneSelect={handleSceneSelect}
                            selectedSceneId={sceneSelected}
                            NavButtonWrapper={MagneticWrapper}
                        />
                    }
                />
            </div>
            <div className="run-stop-container">
                <MagneticWrapper>
                    <button
                        onClick={() => functs.onClick()}
                        type="button"
                        className={`run-stop-button ${isRunStopped ? "stopped" : "running"}`}
                        aria-label={isRunStopped ? "Run" : "Stop"}
                    >
                        <img
                            src={!isRunStopped ? runStopStopIcon : runStopRunIcon}
                            alt=""
                            aria-hidden="true"
                            className="icon"
                        />
                    </button>
                </MagneticWrapper>
            </div>
        </div>
    );
};

export default FooterGlobal;
