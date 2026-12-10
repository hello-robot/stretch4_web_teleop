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
import iconDrink from "operator/icons/IconDrink.svg";
import runStopRunIcon from "operator/icons/RunStop_Run.svg";
import runStopStopIcon from "operator/icons/RunStop_Stop.svg";
import "operator/css/FooterGlobal.css";
import {
    batteryStateFunctionProvider,
    drinkLockFunctionProvider,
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
    "drink-lock",
    "mic-mute",
    "robot-mic-mute",
    "localize-aruco",
    "localize-map",
    "reload-app",
]);
const LOCALIZE_SUCCESS_HOLD_MS = 1500;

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
    const [isDrinkLocked, isDrinkLockedSet] = useState<boolean>(false);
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

    localizeStatusRef.current = localizeStatus;
    const { connected: voiceConnected, micMuted } = useVoiceStatus();

    useEffect(() => {
        const unsubscribe =
            runStopFunctionProvider.setRunStopStateChangeCallback(
                isRunStoppedSet
            );
        return () => {
            unsubscribe();
        };
    }, []);
    useEffect(() => {
        return drinkLockFunctionProvider.setDrinkLockStateChangeCallback(
            isDrinkLockedSet
        );
    }, []);
    const functs: RunStopFunctions = runStopFunctionProvider.provideFunctions();
    const drinkLockFuncts = useMemo(
        () => drinkLockFunctionProvider.provideFunctions(),
        [],
    );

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
        const unsubscribe = RobotAudioPlayer.getInstance().addMuteListener(
            (muted) => isRobotAudioMutedSet(muted)
        );
        return () => {
            unsubscribe();
            if (localizeSuccessTimeoutRef.current) {
                clearTimeout(localizeSuccessTimeoutRef.current);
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
                id: "drink-lock",
                name: isDrinkLocked ? "Unlock DrinkLock" : "DrinkLock",
                description: "Lock wrist and gripper to safely hold a drink",
                onClick: () => {
                    drinkLockFuncts.toggle();
                },
                icon: (
                    <img
                        src={iconDrink}
                        alt=""
                        aria-hidden="true"
                    />
                ),
                alwaysShowIcon: true,
                className: isDrinkLocked
                    ? "scene-carousel-item--drink-lock scene-carousel-item--drink-lock-active"
                    : "scene-carousel-item--drink-lock",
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
            localizeStatus,
            onSceneSelectedChange,
            swipeableViewsIdxSet,
            isSettingRobotPoseSet,
            micMuted,
            voiceConnected,
            isRobotAudioMuted,
            isDrinkLocked,
            drinkLockFuncts,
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
        if (
            scene.id === "drink-lock" ||
            scene.id === "robot-mic-mute" ||
            scene.id === "mic-mute" ||
            scene.id === "reload-app"
        ) {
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
                    className={`scene-menu-button ${isDrinkLocked ? "scene-menu-button--drink-lock" : ""}`}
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
                    {isDrinkLocked ? (
                        <span className="scene-menu-button__drink-lock">
                            <span>DrinkLock</span>
                            <img
                                src={iconDrink}
                                alt=""
                                aria-hidden="true"
                                className="scene-menu-button__drink-lock-icon"
                            />
                        </span>
                    ) : null}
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
