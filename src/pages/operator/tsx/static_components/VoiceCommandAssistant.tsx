/** Headless auto-connect lifecycle for the OpenAI Realtime voice session. */

import React, {
    useCallback,
    useEffect,
    useRef,
    useState,
} from "react";
import { buttonFunctionProvider } from "..";
import { FunctionProvider } from "../function_providers/FunctionProvider";
import { ActionModeType } from "../utils/component_definitions";
import {
    connectOpenAIRealtimeVoice,
    type ActiveRealtimeVoiceSession,
} from "../voice/realtimeSession";
import { setVoiceMoveExecutionContext } from "../voice/executeBaseMove";
import {
    getVoiceStatusSnapshot,
    setVoiceStatus,
    subscribeVoiceStatus,
} from "../voice/voiceStatusStore";
import { registerVoiceMicRecover } from "../voice/voiceMicRecoverBridge";
import { emitVoiceAssistantLog } from "../voice/voiceInteractionEmitter";
import { requestVoiceTokenViaRobot } from "../voice/voiceTokenRelay";
import { getOperatorVoiceSessionToken } from "shared/operatorVoiceSession";
import {
    isVoiceToolLogLine,
    VOICE_ASSISTANT_LOG_SLUG,
    VOICE_AUTO_MUTE_ENABLED,
    VOICE_AUTO_MUTE_IDLE_MS,
    VOICE_AUTO_SLEEP_POLL_MS,
    type ControlAutoNavAction,
    type ControlAutoNavResult,
    type DrinkLockAction,
    type FlyingGripperModeAction,
    type LoadAutoNavLocationResult,
    type MainMenuAction,
    type MoveToPoseResult,
    type EditPoseResult,
    type DeletePoseResult,
    type PinPoseResult,
    type SavedLocationsModalAction,
    type SavedPosesModalAction,
    type SavePoseResult,
    type SetDrinkLockResult,
    type SetFlyingGripperModeResult,
    type SetMainMenuResult,
    type SetSavedLocationsModalResult,
    type SetSavedPosesModalResult,
    type VoiceSceneName,
    type VoiceSpeed,
    type VoiceMoveExecutionMode,
} from "../voice/constants";
import {
    bumpVoiceCommandActivity,
    getLastVoiceCommandActivityAt,
} from "../voice/voiceCommandActivity";
import { voiceMoveFeedbackToToast, type VoiceMoveFeedback } from "../voice/voiceMoveFeedback";
import type {
    SaveMapLocationResult,
    SaveSelectedGoal,
} from "../voice/executeSaveMapLocation";
import type { AddToastFn } from "../layout_components/Toasts";

const SCENE_TOAST_LABELS: Record<VoiceSceneName, string> = {
    pilot: "Switching to Pilot",
    autonav: "Switching to AutoNav",
};

/**
 * Firebase (cloud) operators have no socket.io voice session token; the robot
 * browser mints OpenAI credentials and relays them over the data channel.
 * LAN/ngrok (LocalStorage + socket.io) operators mint from the server directly.
 */
const isFirebaseStorage = process.env.storage === "firebase";

/** Product default; "direct" remains available for future user preferences. */
const VOICE_MOVE_EXECUTION_MODE: VoiceMoveExecutionMode = "button_provider";

/** Cooldown before auto-retry after a failed connect (no manual retry UI). */
const CONNECT_RETRY_MS = 3000;

const clearVoiceUiStatus = () =>
    setVoiceStatus({
        connected: false,
        micGateOpen: false,
        listeningState: "asleep",
    });

export type VoiceCommandAssistantProps = {
    setActionMode: (mode: ActionModeType) => void;
    addToast: AddToastFn;
    onSwitchScene: (scene: VoiceSceneName) => void;
    onSetSavedLocationsModal: (
        action: SavedLocationsModalAction,
    ) => SetSavedLocationsModalResult;
    onSetMainMenu: (action: MainMenuAction) => SetMainMenuResult;
    onSetSavedPosesModal?: (
        action: SavedPosesModalAction,
    ) => SetSavedPosesModalResult;
    onSetFlyingGripperMode?: (
        action: FlyingGripperModeAction,
    ) => SetFlyingGripperModeResult;
    isFlyingGripperActive?: boolean;
    onSetDrinkLock?: (action: DrinkLockAction) => SetDrinkLockResult;
    onControlAutoNav: (action: ControlAutoNavAction) => ControlAutoNavResult;
    onCancelAutoNavOnStop: () => ControlAutoNavResult;
    onGetAutoNavSavedPoseNames: () => string[] | null;
    onLoadAutoNavLocation: (poseName: string) => LoadAutoNavLocationResult;
    onSaveSelectedGoal: SaveSelectedGoal;
};

/** OpenAI speech-to-speech voice session controller (Realtime WebRTC). */
export const VoiceCommandAssistant = ({
    setActionMode,
    addToast,
    onSwitchScene,
    onSetSavedLocationsModal,
    onSetMainMenu,
    onSetSavedPosesModal,
    onSetFlyingGripperMode,
    isFlyingGripperActive,
    onSetDrinkLock,
    onControlAutoNav,
    onCancelAutoNavOnStop,
    onGetAutoNavSavedPoseNames,
    onLoadAutoNavLocation,
    onSaveSelectedGoal,
}: VoiceCommandAssistantProps) => {
    const sessionRef =
        useRef<ActiveRealtimeVoiceSession | null>(null);
    const connectInFlightRef = useRef(false);
    const retryTimeoutRef = useRef<number | null>(null);
    const [phase, phaseSet] = useState<
        "idle" | "connecting" | "live" | "error"
    >("idle");
    const [voiceSessionReady, voiceSessionReadySet] = useState(
        () => isFirebaseStorage || Boolean(getOperatorVoiceSessionToken()),
    );
    const [robotOk, robotOkSet] = useState(() =>
        FunctionProvider.robotIsConnected(),
    );

    useEffect(() => {
        const id = window.setInterval(() => {
            voiceSessionReadySet(
                isFirebaseStorage || Boolean(getOperatorVoiceSessionToken()),
            );
            robotOkSet(FunctionProvider.robotIsConnected());
        }, 500);
        return () => window.clearInterval(id);
    }, []);

    const disconnect = useCallback(async () => {
        if (retryTimeoutRef.current !== null) {
            window.clearTimeout(retryTimeoutRef.current);
            retryTimeoutRef.current = null;
        }
        registerVoiceMicRecover(null);
        if (sessionRef.current) {
            await sessionRef.current.disconnect().catch(() => undefined);
            sessionRef.current = null;
        }
        phaseSet("idle");
        clearVoiceUiStatus();
    }, []);

    useEffect(() => {
        return () => {
            void disconnect();
        };
    }, [disconnect]);

    const onVoicePressAndHoldRequired = useCallback(
        () => setActionMode(ActionModeType.PressAndHold),
        [setActionMode],
    );

    const onVoiceMoveFeedback = useCallback(
        (feedback: VoiceMoveFeedback) => {
            const toast = voiceMoveFeedbackToToast(feedback);
            if (toast) {
                addToast(toast.type, toast.message, undefined, "voice");
            }
        },
        [addToast],
    );

    const handleSwitchScene = useCallback(
        (scene: VoiceSceneName) => {
            onSwitchScene(scene);
            addToast("info", SCENE_TOAST_LABELS[scene], undefined, "voice");
        },
        [onSwitchScene, addToast],
    );

    const handleSaveMapLocationResult = useCallback(
        (result: SaveMapLocationResult) => {
            if (result.ok) {
                const label = result.label ?? "";
                addToast(
                    "info",
                    `Location "${label}" added.`,
                    undefined,
                    "voice",
                );
                return;
            }
            addToast("error", result.detail, undefined, "voice");
        },
        [addToast],
    );

    const handleSetSavedLocationsModal = useCallback(
        (action: SavedLocationsModalAction): SetSavedLocationsModalResult => {
            const result = onSetSavedLocationsModal(action);
            if (!result.ok) {
                addToast("error", result.detail, undefined, "voice");
            }
            return result;
        },
        [onSetSavedLocationsModal, addToast],
    );

    const handleSetMainMenu = useCallback(
        (action: MainMenuAction): SetMainMenuResult => {
            const result = onSetMainMenu(action);
            if (!result.ok) {
                addToast("error", result.detail, undefined, "voice");
            }
            return result;
        },
        [onSetMainMenu, addToast],
    );

    const isFlyingGripperActiveRef = useRef(isFlyingGripperActive ?? false);
    useEffect(() => {
        isFlyingGripperActiveRef.current = isFlyingGripperActive ?? false;
    }, [isFlyingGripperActive]);

    const handleSetFlyingGripperModeFeedback = useCallback(
        (result: SetFlyingGripperModeResult) => {
            if (result.ok) {
                addToast("info", result.detail, undefined, "voice");
            } else {
                addToast("error", result.detail, undefined, "voice");
            }
        },
        [addToast],
    );

    const handleSetDrinkLockFeedback = useCallback(
        (result: SetDrinkLockResult) => {
            if (result.ok) {
                addToast("info", result.detail, undefined, "voice");
            } else {
                addToast("error", result.detail, undefined, "voice");
            }
        },
        [addToast],
    );

    const handleSetSavedPosesModal = useCallback(
        (action: SavedPosesModalAction): SetSavedPosesModalResult => {
            if (!onSetSavedPosesModal) {
                return {
                    ok: false,
                    detail: "Saved Poses modal control unavailable.",
                };
            }
            const result = onSetSavedPosesModal(action);
            if (!result.ok) {
                addToast("error", result.detail, undefined, "voice");
            } else {
                addToast(
                    "info",
                    action === "open" ? "Opening Saved Poses" : "Closing Saved Poses",
                    undefined,
                    "voice",
                );
            }
            return result;
        },
        [onSetSavedPosesModal, addToast],
    );

    const handleSavePoseFeedback = useCallback(
        (result: SavePoseResult) => {
            if (result.ok) {
                addToast(
                    "info",
                    `Saved pose "${result.name ?? ""}"`,
                    undefined,
                    "voice",
                );
            } else {
                addToast("error", result.detail, undefined, "voice");
            }
        },
        [addToast],
    );

    const handleMoveToPoseFeedback = useCallback(
        (result: MoveToPoseResult) => {
            if (result.ok) {
                addToast(
                    "info",
                    `Moving to pose "${result.name ?? ""}"`,
                    undefined,
                    "voice",
                );
            } else {
                addToast("error", result.detail, undefined, "voice");
            }
        },
        [addToast],
    );

    /**
     * Toast feedback handler for edit_pose voice tool.
     *
     * Args:
     *     result: Execution result containing status and user-facing detail.
     *
     * Returns:
     *     None.
     */
    const handleEditPoseFeedback = useCallback(
        (result: EditPoseResult) => {
            if (result.ok) {
                addToast(
                    "info",
                    result.detail,
                    undefined,
                    "voice",
                );
            } else {
                addToast("error", result.detail, undefined, "voice");
            }
        },
        [addToast],
    );

    /**
     * Toast feedback handler for delete_pose voice tool.
     *
     * Args:
     *     result: Execution result containing status and user-facing detail.
     *
     * Returns:
     *     None.
     */
    const handleDeletePoseFeedback = useCallback(
        (result: DeletePoseResult) => {
            if (result.ok) {
                addToast(
                    "info",
                    result.detail,
                    undefined,
                    "voice",
                );
            } else {
                addToast("error", result.detail, undefined, "voice");
            }
        },
        [addToast],
    );

    /**
     * Toast feedback handler for pin_pose voice tool.
     *
     * Args:
     *     result: Execution result containing status and user-facing detail.
     *
     * Returns:
     *     None.
     */
    const handlePinPoseFeedback = useCallback(
        (result: PinPoseResult) => {
            if (result.ok) {
                addToast(
                    "info",
                    result.detail,
                    undefined,
                    "voice",
                );
            } else {
                addToast("error", result.detail, undefined, "voice");
            }
        },
        [addToast],
    );

    const handleControlAutoNav = useCallback(
        (action: ControlAutoNavAction): ControlAutoNavResult => {
            const result = onControlAutoNav(action);
            if (!result.ok) {
                addToast("error", result.detail, undefined, "voice");
            } else {
                addToast(
                    "info",
                    action === "start"
                        ? "Starting AutoNav"
                        : "Cancelling AutoNav",
                    undefined,
                    "voice",
                );
            }
            return result;
        },
        [onControlAutoNav, addToast],
    );

    /** Bare stop: cancel AutoNav only when navigating; never toast failures. */
    const handleCancelAutoNavOnStop = useCallback((): ControlAutoNavResult => {
        const result = onCancelAutoNavOnStop();
        if (result.ok) {
            addToast("info", "Cancelling AutoNav", undefined, "voice");
        }
        return result;
    }, [onCancelAutoNavOnStop, addToast]);

    const handleLoadAutoNavLocation = useCallback(
        (poseName: string): LoadAutoNavLocationResult => {
            const result = onLoadAutoNavLocation(poseName);
            // Success only — unknown/ambiguous/prefix failures stay silent.
            if (result.ok) {
                const label = result.label ?? poseName;
                addToast(
                    "info",
                    `Selected "${label}"`,
                    undefined,
                    "voice",
                );
            }
            return result;
        },
        [onLoadAutoNavLocation, addToast],
    );

    const connect = useCallback(async () => {
        if (phase === "connecting" || phase === "live") {
            return;
        }
        try {
            phaseSet("connecting");
            const s = await connectOpenAIRealtimeVoice({
                voiceProvider: buttonFunctionProvider,
                mintCredential: isFirebaseStorage
                    ? requestVoiceTokenViaRobot
                    : undefined,
                voiceMoveExecutionMode: VOICE_MOVE_EXECUTION_MODE,
                onVoicePressAndHoldRequired,
                onVoiceMoveFeedback,
                onSwitchScene: handleSwitchScene,
                onSaveMapLocationResult: handleSaveMapLocationResult,
                onSaveSelectedGoal,
                onSetSavedLocationsModal: handleSetSavedLocationsModal,
                onSetMainMenu: handleSetMainMenu,
                onSetSavedPosesModal: handleSetSavedPosesModal,
                onSavePoseFeedback: handleSavePoseFeedback,
                onMoveToPoseFeedback: handleMoveToPoseFeedback,
                onEditPoseFeedback: handleEditPoseFeedback,
                onDeletePoseFeedback: handleDeletePoseFeedback,
                onPinPoseFeedback: handlePinPoseFeedback,
                onSetFlyingGripperMode,
                onSetFlyingGripperModeFeedback: handleSetFlyingGripperModeFeedback,
                isFlyingGripperActive: () => isFlyingGripperActiveRef.current,
                onSetDrinkLock,
                onSetDrinkLockFeedback: handleSetDrinkLockFeedback,
                onControlAutoNav: handleControlAutoNav,
                onCancelAutoNavOnStop: handleCancelAutoNavOnStop,
                onGetAutoNavSavedPoseNames,
                onLoadAutoNavLocation: handleLoadAutoNavLocation,
                onListeningState: (listeningState) => {
                    setVoiceStatus({ listeningState });
                },
                onLog: (lg, meta) => {
                    if (
                        lg.includes("[WakeSleep]") ||
                        lg.includes("user transcript") ||
                        isVoiceToolLogLine(lg)
                    ) {
                        const audioHint = meta?.item_id
                            ? ` item_id=${meta.item_id}`
                            : "";
                        console.log(
                            VOICE_ASSISTANT_LOG_SLUG,
                            (lg + audioHint).slice(0, 320),
                        );
                        emitVoiceAssistantLog(lg, meta);
                    }
                },
                onMicLevel: (_level, gateOpen) => {
                    setVoiceStatus({ micGateOpen: gateOpen });
                },
                onMicSafeReset: () => {
                    // Mirror cold-start chrome after iOS background mic release.
                    setVoiceStatus({
                        micMuted: true,
                        micGateOpen: false,
                        listeningState: "asleep",
                    });
                    // No toast — Control Center / App Switcher restore shouldn't spam.
                    onCancelAutoNavOnStop();
                },
            });
            sessionRef.current = s;
            // Footer Unmute reaches recoverMic through the gesture bridge.
            registerVoiceMicRecover((recoverOpts) => s.recoverMic(recoverOpts));
            s.setMicMuted(getVoiceStatusSnapshot().micMuted);
            phaseSet("live");
            setVoiceStatus({ connected: true });
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.error(`${VOICE_ASSISTANT_LOG_SLUG} connect failed`, e);
            emitVoiceAssistantLog(`connect failed: ${msg}`);
            setVoiceMoveExecutionContext(undefined);
            phaseSet("error");
            registerVoiceMicRecover(null);
            sessionRef.current = null;
            clearVoiceUiStatus();
            if (retryTimeoutRef.current !== null) {
                window.clearTimeout(retryTimeoutRef.current);
            }
            retryTimeoutRef.current = window.setTimeout(() => {
                retryTimeoutRef.current = null;
                phaseSet((current) =>
                    current === "error" ? "idle" : current,
                );
            }, CONNECT_RETRY_MS);
        }
    }, [
        phase,
        onVoicePressAndHoldRequired,
        onVoiceMoveFeedback,
        handleSwitchScene,
        handleSaveMapLocationResult,
        onSaveSelectedGoal,
        handleSetSavedLocationsModal,
        handleSetMainMenu,
        handleSetSavedPosesModal,
        handleSavePoseFeedback,
        handleMoveToPoseFeedback,
        handleEditPoseFeedback,
        handleDeletePoseFeedback,
        handlePinPoseFeedback,
        onSetFlyingGripperMode,
        handleSetFlyingGripperModeFeedback,
        onSetDrinkLock,
        handleSetDrinkLockFeedback,
        handleControlAutoNav,
        handleCancelAutoNavOnStop,
        onCancelAutoNavOnStop,
        onGetAutoNavSavedPoseNames,
        handleLoadAutoNavLocation,
    ]);

    const canConnectVoice = robotOk && voiceSessionReady;

    useEffect(() => {
        if (
            !canConnectVoice ||
            phase !== "idle" ||
            connectInFlightRef.current
        ) {
            return;
        }
        connectInFlightRef.current = true;
        void connect().finally(() => {
            connectInFlightRef.current = false;
        });
    }, [canConnectVoice, phase, connect]);

    useEffect(() => {
        return subscribeVoiceStatus(() => {
            sessionRef.current?.setMicMuted(
                getVoiceStatusSnapshot().micMuted,
            );
        });
    }, []);

    // Unmute resets the idle clock. Mic reacquire itself is started from the
    // Footer Unmute click (gesture bridge) — not from this subscriber.
    useEffect(() => {
        let wasMuted = getVoiceStatusSnapshot().micMuted;
        const onStatus = () => {
            const { micMuted } = getVoiceStatusSnapshot();
            if (wasMuted && !micMuted) {
                bumpVoiceCommandActivity();
            }
            wasMuted = micMuted;
        };
        const unsub = subscribeVoiceStatus(onStatus);
        onStatus();
        return unsub;
    }, []);

    useEffect(() => {
        if (!VOICE_AUTO_MUTE_ENABLED || phase !== "live") {
            return;
        }
        const id = window.setInterval(() => {
            const { connected, micMuted } = getVoiceStatusSnapshot();
            if (!connected || micMuted) {
                return;
            }
            const lastAt = getLastVoiceCommandActivityAt();
            if (
                lastAt > 0 &&
                Date.now() - lastAt >= VOICE_AUTO_MUTE_IDLE_MS
            ) {
                setVoiceStatus({ micMuted: true });
            }
        }, VOICE_AUTO_SLEEP_POLL_MS);
        return () => window.clearInterval(id);
    }, [phase]);

    return null;
};

export default VoiceCommandAssistant;
