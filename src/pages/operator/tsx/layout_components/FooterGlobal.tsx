import React, {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from "react";

import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import MicIcon from "@mui/icons-material/Mic";
import MicOffIcon from "@mui/icons-material/MicOff";

import MainMenu from "../basic_components/MainMenu";
import SceneCarousel, {
    SceneItem,
    SceneItemStatus,
} from "../basic_components/SceneCarousel";
import MagneticWrapper from "../static_components/MagneticWrapper";
import runStopRunIcon from "operator/icons/RunStop_Run.svg";
import runStopStopIcon from "operator/icons/RunStop_Stop.svg";
import "operator/css/FooterGlobal.css";
import {
    batteryStateFunctionProvider,
    mapFunctionProvider,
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
import { ActionState } from "shared/util";
import {
    getVoiceStatusSnapshot,
    setVoiceStatus,
    useVoiceStatus,
} from "../voice/voiceStatusStore";
import { bumpVoiceCommandActivity } from "../voice/voiceCommandActivity";
import { recoverVoiceMicFromUserGesture } from "../voice/voiceMicRecoverBridge";
import { MapFunction } from "./AutoNav";
import { RobotAudioPlayer } from "../utils/robotAudioPlayer";

/** Menu tiles that run an action without changing the selected scene/footer label. */
const ACTION_TILE_IDS = new Set([
    "mic-mute",
    "robot-mic-mute",
    "localize-aruco",
    "localize-map",
    "autodock",
    "reload-app",
]);
const LOCALIZE_SUCCESS_HOLD_MS = 1500;
const AUTODOCK_STATUS_HOLD_MS = 2500;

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
    /** Enter AutoNav's "tap where the robot is" mode. */
    isSettingRobotPoseSet: React.Dispatch<React.SetStateAction<boolean>>;
}

const FooterGlobal: React.FC<FooterGlobalProps> = ({
    swipeableViewsIdxSet,
    sceneSelected,
    onSceneSelectedChange,
    isMainMenuOpen,
    isMainMenuOpenSet,
    isSettingRobotPoseSet,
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
    const [localizeStatus, localizeStatusSet] =
        useState<SceneItemStatus>("idle");
    const localizeStatusRef = useRef<SceneItemStatus>(localizeStatus);
    const localizeSuccessTimeoutRef = useRef<ReturnType<typeof setTimeout>>();

    const [autoDockStatus, autoDockStatusSet] =
        useState<SceneItemStatus>("idle");
    const autoDockStatusRef = useRef<SceneItemStatus>(autoDockStatus);
    const autoDockStatusTimeoutRef = useRef<ReturnType<typeof setTimeout>>();

    localizeStatusRef.current = localizeStatus;
    autoDockStatusRef.current = autoDockStatus;
    const { connected: voiceConnected, micMuted } = useVoiceStatus();

    useEffect(() => {
        const unsubscribe =
            runStopFunctionProvider.setRunStopStateChangeCallback(
                (stopped) => {
                    isRunStoppedSet(stopped);
                    if (stopped && autoDockStatusRef.current === "loading") {
                        autoDockStatusSet("idle");
                    }
                }
            );
        return () => {
            unsubscribe();
        };
    }, []);
    const functs: RunStopFunctions = runStopFunctionProvider.provideFunctions();

    batteryStateFunctionProvider.setPercentageChangeCallback(batteryPercentageSet);
    batteryStateFunctionProvider.setChargeStateChangeCallback(isChargingSet);
    const batteryFuncts: BatteryStateFunctions = batteryStateFunctionProvider.provideFunctions();

    // Re-register each render (provider may be created after first mount).
    mapFunctionProvider?.setOperatorCallback((state: ActionState) => {
        if (state.alert_type === "success") {
            localizeStatusSet("success");
            if (localizeSuccessTimeoutRef.current) {
                clearTimeout(localizeSuccessTimeoutRef.current);
            }
            localizeSuccessTimeoutRef.current = setTimeout(() => {
                FunctionProvider.stopAllActions(true);
                onSceneSelectedChange("autonav");
                swipeableViewsIdxSet(1);
                isMainMenuOpenSet(false);
                localizeStatusSet("idle");
            }, LOCALIZE_SUCCESS_HOLD_MS);
            return;
        }
        if (state.alert_type === "error") {
            localizeStatusSet("error");
        }
    });

    useEffect(() => {
        if (!mapFunctionProvider) return;
        return mapFunctionProvider.setAutoDockCallback((state: ActionState) => {
            if (autoDockStatusTimeoutRef.current) {
                clearTimeout(autoDockStatusTimeoutRef.current);
            }
            if (state.alert_type === "info") {
                autoDockStatusSet("loading");
                isMainMenuOpenSet(false);
                swipeableViewsIdxSet(0);
                return;
            }
            if (state.alert_type === "success") {
                autoDockStatusSet("success");
                autoDockStatusTimeoutRef.current = setTimeout(() => {
                    autoDockStatusSet("idle");
                }, LOCALIZE_SUCCESS_HOLD_MS);
                return;
            }
            if (state.alert_type === "warning") {
                autoDockStatusSet("idle");
                return;
            }
            if (state.alert_type === "error") {
                autoDockStatusSet("error");
                autoDockStatusTimeoutRef.current = setTimeout(() => {
                    autoDockStatusSet("idle");
                }, AUTODOCK_STATUS_HOLD_MS);
            }
        });
    }, [isMainMenuOpenSet, swipeableViewsIdxSet]);

    useEffect(() => {
        const unsubscribe = RobotAudioPlayer.getInstance().addMuteListener(
            (muted) => isRobotAudioMutedSet(muted)
        );
        return () => {
            unsubscribe();
            if (localizeSuccessTimeoutRef.current) {
                clearTimeout(localizeSuccessTimeoutRef.current);
            }
            if (autoDockStatusTimeoutRef.current) {
                clearTimeout(autoDockStatusTimeoutRef.current);
            }
        };
    }, []);

    const startLocalizeAruco = () => {
        if (localizeStatusRef.current === "loading") {
            return;
        }
        FunctionProvider.stopAllActions(true);
        if (localizeSuccessTimeoutRef.current) {
            clearTimeout(localizeSuccessTimeoutRef.current);
        }
        localizeStatusSet("loading");
        const seedLocalization = mapFunctionProvider?.provideFunctions(
            MapFunction.SeedLocalization
        ) as (() => void) | undefined;
        seedLocalization?.();
    };

    const startAutoDock = () => {
        if (autoDockStatusRef.current === "loading") {
            return;
        }
        FunctionProvider.stopAllActions(true);
        if (autoDockStatusTimeoutRef.current) {
            clearTimeout(autoDockStatusTimeoutRef.current);
        }
        autoDockStatusSet("loading");
        isMainMenuOpenSet(false);
        swipeableViewsIdxSet(0);
        const autoDock = mapFunctionProvider?.provideFunctions(
            MapFunction.AutoDock
        ) as (() => void) | undefined;
        autoDock?.();
    };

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
                id: "localize-aruco",
                name: "Localize (ArUco)",
                description: "TextDescription",
                onClick: startLocalizeAruco,
                icon: <CheckCircleIcon />,
                enabled: localizeStatus !== "loading",
                status: localizeStatus,
            },
            {
                id: "localize-map",
                name: "Localize (Map)",
                description: "Tap Stretch's location on the map",
                onClick: () => {
                    onSceneSelectedChange("autonav");
                    swipeableViewsIdxSet(1);
                    isSettingRobotPoseSet(true);
                },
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
                description: "Dock onto a nearby charging station",
                onClick: startAutoDock,
                icon: <CheckCircleIcon />,
                enabled: autoDockStatus !== "loading" && !isRunStopped,
                status: autoDockStatus,
            },
        ],
        [
            voiceSvc,
            localizeStatus,
            autoDockStatus,
            isRunStopped,
            onSceneSelectedChange,
            swipeableViewsIdxSet,
            isSettingRobotPoseSet,
            micMuted,
            voiceConnected,
            isRobotAudioMuted,
        ]
    );

    const handleSceneSelect = (scene: SceneItem) => {
        FunctionProvider.stopAllActions(true);
        // Action-only items run their handler without switching the active scene.
        if (scene.id === "localize-aruco") {
            if (localizeStatus === "loading") {
                return;
            }
            scene.onClick?.();
            return;
        }
        if (scene.id === "localize-map") {
            scene.onClick?.();
            isMainMenuOpenSet(false);
            return;
        }
        if (scene.id === "autodock") {
            if (autoDockStatus === "loading") {
                return;
            }
            scene.onClick?.();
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

    const sceneNameCurrent = scenes.find(
        (scene) => scene.id === sceneSelected
    )?.name;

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
                                sceneSelected={sceneSelected}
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
