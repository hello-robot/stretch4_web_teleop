/**
 * OpenAI Realtime WebRTC client (speech input and tools-calling only)
 *
 * Docs: https://developers.openai.com/api/docs/guides/realtime-webrtc
 */

import {
    getOperatorVoiceInputRecording,
    getOperatorVoiceSessionToken,
} from "shared/operatorVoiceSession";
import { DRINK_LOCK_BLOCKED_VOICE_DETAIL } from "shared/drinkLock";
import {
    FlyingGripperButton,
} from "../function_providers/FlyingGripperFunctionProvider";
import { FunctionProvider } from "../function_providers/FunctionProvider";
import {
    drinkLockFunctionProvider,
    flyingGripperFunctionProvider,
} from "../index";
import type { ButtonFunctionProvider } from "../function_providers/ButtonFunctionProvider";
import { PROFILE_SCALES, TASK_SPACE_LINEAR_VEL } from "shared/util";
import { isIosLike } from "../utils/isIosLike";
import { RobotAudioPlayer } from "../utils/robotAudioPlayer";
import {
    clearLastVoiceBaseMove,
    executeBaseMoveOnProvider,
    executeRepeatBaseMoveOnProvider,
    setVoiceMoveExecutionContext,
} from "./executeBaseMove";
import {
    executeMacroOnProvider,
    executeJointMoveOnProvider,
    executeStopMotionOnProvider,
} from "./executeJointMove";
import {
    executeSaveMapLocation,
    type SaveMapLocationResult,
    type SaveSelectedGoal,
} from "./executeSaveMapLocation";
import {
    executeDeletePose,
    executeEditPose,
    executeMoveToPose,
    executePinPose,
    executeSavePose,
    executeSetSavedPosesModal,
} from "./executePoseCommands";
import { matchSavedLocation } from "./matchSavedLocation";
import { logMicHealthStatus } from "./micHealthLog";
import {
    createMicLevelGate,
    type MicLevelGate,
    type UplinkRingMark,
} from "./micLevelGate";
import {
    EXECUTE_BASE_MOVE,
    EXECUTE_FLYING_GRIPPER_MOVE,
    EXECUTE_JOINT_MOVE,
    EXECUTE_MACRO,
    SWITCH_SCENE,
    SAVE_MAP_LOCATION,
    SET_DRINK_LOCK,
    SET_FLYING_GRIPPER_MODE,
    SET_SAVED_LOCATIONS_MODAL,
    SET_MAIN_MENU,
    CONTROL_AUTONAV,
    LOAD_AUTONAV_LOCATION,
    SET_SAVED_POSES_MODAL,
    SAVE_POSE,
    MOVE_TO_POSE,
    EDIT_POSE,
    DELETE_POSE,
    PIN_POSE,
    PIN_POSE_ACTIONS,
    DRINK_LOCK_ACTIONS,
    FLYING_GRIPPER_MODE_ACTIONS,
    FLYING_GRIPPER_MOVE_ACTIONS,
    SAVED_LOCATIONS_MODAL_ACTIONS,
    MAIN_MENU_ACTIONS,
    AUTONAV_NAV_ACTIONS,
    isPlaceholderArgs,
    NO_ARG_VOICE_TOOLS,
    STOP_MOTION,
    VOICE_CLIP_SAMPLE_RATE,
    VOICE_CLIP_SILENCE_RMS,
    VOICE_CLIP_START_LOOKBACK_MS,
    type ExecuteToolResult,
    type DrinkLockAction,
    type FlyingGripperModeAction,
    type FlyingGripperMoveAction,
    type SetDrinkLockResult,
    type SetFlyingGripperModeResult,
    type SavedLocationsModalAction,
    type SetSavedLocationsModalResult,
    type SavedPosesModalAction,
    type SetSavedPosesModalResult,
    type SavePoseResult,
    type MoveToPoseResult,
    type EditPoseResult,
    type DeletePoseResult,
    type PinPoseResult,
    type PinPoseAction,
    type MainMenuAction,
    type SetMainMenuResult,
    type ControlAutoNavAction,
    type ControlAutoNavResult,
    type LoadAutoNavLocationResult,
    type VoiceSceneName,
    type VoiceSpeed,
    type VoiceMoveExecutionMode,
    type VoiceToolName,
    VOICE_SCENE_NAMES,
    VOICE_SPEED_DEFAULT,
    VOICE_SPEEDS,
    VOICE_DURATION_MS_DEFAULT,
    VOICE_TOOLS,
    VOICE_ASLEEP_TOOL_DEFER_MS,
    VOICE_STOP_KEYWORDS,
    VOICE_WAKE_PHRASE_ALT_DISPLAY,
    VOICE_WAKE_PHRASE_DISPLAY,
} from "./constants";
import { bumpVoiceCommandActivity } from "./voiceCommandActivity";
import {
    emitVoiceAudioClip,
    emitVoiceInteraction,
} from "./voiceInteractionEmitter";
import type { VoiceMoveFeedback } from "./voiceMoveFeedback";
import {
    createVoiceWakeSleep,
    type VoiceListeningState,
    type VoiceWakeSleep,
} from "./voiceWakeSleep";

/** Log metadata for optional uplink Opus join (item_id / VAD ms). */
export type VoiceLogMeta = {
    item_id?: string;
    audio_start_ms?: number;
    audio_end_ms?: number;
};

/** Downsample float32 PCM to Int16 LE at targetRate (linear). */
function downsampleFloat32ToInt16(
    input: Float32Array,
    fromRate: number,
    toRate: number,
): Int16Array {
    if (input.length === 0 || fromRate <= 0 || toRate <= 0) {
        return new Int16Array(0);
    }
    if (fromRate === toRate) {
        const out = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) {
            const s = Math.max(-1, Math.min(1, input[i] ?? 0));
            out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        return out;
    }
    const ratio = fromRate / toRate;
    const outLen = Math.max(1, Math.floor(input.length / ratio));
    const out = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
        const s = Math.max(
            -1,
            Math.min(1, input[Math.min(input.length - 1, Math.floor(i * ratio))] ?? 0),
        );
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
}

function float32Rms(samples: Float32Array): number {
    if (samples.length === 0) {
        return 0;
    }
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
        const s = samples[i] ?? 0;
        sum += s * s;
    }
    return Math.sqrt(sum / samples.length);
}

const OAI_REALTIME_AUDIO_PATH = "/v1/realtime/calls";
const OAI_REALTIME_HC = "https://api.openai.com";

/** Last logged privilege — avoids spam on connect-retry after denial. */
let lastMicPrivilege: "granted" | "rejected" | null = null;
/** Last logged capture connectedness (live input track). */
let lastMicCaptureConnected: boolean | null = null;

function logMicPrivilege(granted: boolean): void {
    const next = granted ? "granted" : "rejected";
    if (lastMicPrivilege === next) {
        return;
    }
    lastMicPrivilege = next;
    logMicHealthStatus(
        granted ? "User access granted" : "User access rejected",
    );
}

function logMicCaptureConnected(connected: boolean): void {
    if (lastMicCaptureConnected === connected) {
        return;
    }
    lastMicCaptureConnected = connected;
    logMicHealthStatus(connected ? "Connected" : "Disconnected");
}

function isMicPermissionDenied(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }
    return (
        error.name === "NotAllowedError" ||
        error.name === "PermissionDeniedError"
    );
}

function streamHasLiveAudio(stream: MediaStream): boolean {
    return stream
        .getAudioTracks()
        .some((t) => t.readyState === "live");
}

const sleepMs = (ms: number) =>
    new Promise<void>((resolve) => {
        window.setTimeout(resolve, ms);
    });

/** Extract user transcript text from Realtime transcription events. */
function extractUserTranscript(blob: Record<string, unknown>): string {
    if (typeof blob.transcript === "string") {
        return blob.transcript;
    }
    if (typeof blob.delta === "string") {
        return blob.delta;
    }
    const item = blob.item as { transcript?: string } | undefined;
    if (typeof item?.transcript === "string") {
        return item.transcript;
    }
    return "";
}

function realtimeHost(): string {
    return OAI_REALTIME_HC;
}

function extractEphemeralKey(tokenJson: Record<string, unknown>): string | null {
    if (typeof tokenJson.value === "string") {
        return tokenJson.value;
    }
    if (typeof tokenJson.client_secret === "string") {
        return tokenJson.client_secret;
    }
    const cs = tokenJson.client_secret as
        | Record<string, unknown>
        | undefined;
    if (cs && typeof cs.value === "string") {
        return cs.value;
    }
    const top = tokenJson as { ephemeral_key?: string };
    if (typeof top.ephemeral_key === "string") {
        return top.ephemeral_key;
    }
    const key = tokenJson as { api_key?: string };
    if (typeof key.api_key === "string") {
        return key.api_key;
    }
    return null;
}

interface ExtractedFnCall {
    call_id: string;
    name: string;
    arguments: string;
}

type ToolCallSource =
    | "function_call_arguments.done"
    | "accumulateFunctionCalls";

/** Event types that may carry nested complete function_call items (fallback path). */
const FALLBACK_FN_CALL_EVENT_TYPES = new Set([
    "response.output_item.done",
    "response.done",
]);

function formatToolCallLog(
    fc: ExtractedFnCall,
    source: ToolCallSource,
): string {
    const ts = new Date().toISOString().slice(11, 23);
    let argsSummary = fc.arguments.slice(0, 120);
    if (fc.name === EXECUTE_BASE_MOVE) {
        try {
            const parsed = JSON.parse(fc.arguments || "{}") as Record<
                string,
                unknown
            >;
            const summary: Record<string, unknown> = {
                action: parsed.action,
                speed: parsed.speed ?? VOICE_SPEED_DEFAULT,
            };
            if (parsed.distance_m !== undefined && parsed.distance_m !== null) {
                summary.distance_m = parsed.distance_m;
            } else if (parsed.rotation_rad !== undefined && parsed.rotation_rad !== null) {
                summary.rotation_rad = parsed.rotation_rad;
            } else {
                summary.duration_ms = parsed.duration_ms ?? VOICE_DURATION_MS_DEFAULT;
            }
            argsSummary = JSON.stringify(summary);
        } catch {
            //
        }
    } else if (fc.name === EXECUTE_JOINT_MOVE) {
        try {
            const parsed = JSON.parse(fc.arguments || "{}") as Record<
                string,
                unknown
            >;
            const summary: Record<string, unknown> = {
                action: parsed.action,
                speed: parsed.speed ?? VOICE_SPEED_DEFAULT,
            };
            if (parsed.distance !== undefined && parsed.distance !== null) {
                summary.distance = parsed.distance;
            } else {
                summary.duration_ms = parsed.duration_ms ?? VOICE_DURATION_MS_DEFAULT;
            }
            argsSummary = JSON.stringify(summary);
        } catch {
            //
        }
    } else if (fc.name === EXECUTE_MACRO) {
        try {
            const parsed = JSON.parse(fc.arguments || "{}") as Record<
                string,
                unknown
            >;
            argsSummary = JSON.stringify({ macro: parsed.macro });
        } catch {
            //
        }
    } else if (fc.name === SWITCH_SCENE) {
        try {
            const parsed = JSON.parse(fc.arguments || "{}") as Record<
                string,
                unknown
            >;
            argsSummary = JSON.stringify({ scene: parsed.scene });
        } catch {
            //
        }
    } else if (
        fc.name === SET_SAVED_LOCATIONS_MODAL ||
        fc.name === SET_MAIN_MENU ||
        fc.name === CONTROL_AUTONAV ||
        fc.name === SET_FLYING_GRIPPER_MODE ||
        fc.name === EXECUTE_FLYING_GRIPPER_MOVE ||
        fc.name === SET_DRINK_LOCK
    ) {
        try {
            const parsed = JSON.parse(fc.arguments || "{}") as Record<
                string,
                unknown
            >;
            argsSummary = JSON.stringify(
                fc.name === EXECUTE_FLYING_GRIPPER_MOVE
                    ? { action: parsed.action, duration_ms: parsed.duration_ms }
                    : { action: parsed.action },
            );
        } catch {
            //
        }
    } else if (fc.name === LOAD_AUTONAV_LOCATION || fc.name === SAVE_MAP_LOCATION) {
        try {
            const parsed = JSON.parse(fc.arguments || "{}") as Record<
                string,
                unknown
            >;
            argsSummary = JSON.stringify({ label: parsed.label });
        } catch {
            //
        }
    } else if (fc.name === EDIT_POSE) {
        try {
            const parsed = JSON.parse(fc.arguments || "{}") as Record<
                string,
                unknown
            >;
            argsSummary = JSON.stringify({
                old_name: parsed.old_name,
                new_name: parsed.new_name,
            });
        } catch {
            //
        }
    } else if (fc.name === DELETE_POSE || fc.name === SAVE_POSE || fc.name === MOVE_TO_POSE) {
        try {
            const parsed = JSON.parse(fc.arguments || "{}") as Record<
                string,
                unknown
            >;
            argsSummary = JSON.stringify({ name: parsed.name });
        } catch {
            //
        }
    } else if (fc.name === PIN_POSE) {
        try {
            const parsed = JSON.parse(fc.arguments || "{}") as Record<
                string,
                unknown
            >;
            argsSummary = JSON.stringify({
                action: parsed.action,
                name: parsed.name,
            });
        } catch {
            //
        }
    }
    return `[Realtime] ${ts} Tool ${fc.name} ${fc.call_id} src=${source} args=${argsSummary}`;
}

function isVoiceToolName(name: string): name is VoiceToolName {
    return (VOICE_TOOLS as readonly string[]).includes(name);
}

function resolveStreamedArgString(fromDoneTrimmed: string, buffered: string): string {
    if (!isPlaceholderArgs(fromDoneTrimmed)) {
        return fromDoneTrimmed;
    }
    if (!isPlaceholderArgs(buffered)) {
        /** `.done.arguments` may be `{}` while deltas streamed the payload (common on mobility clients). */
        return buffered;
    }
    return "";
}

/** Try to record one no-arg tool call from streamed / nested payloads. */
function tryFinalizeNoArgToolCall(
    found: ExtractedFnCall[],
    callId: string,
    nameVal: string,
    argsRaw: string,
): "pushed" | "partial" | "not_no_arg" {
    if (!NO_ARG_VOICE_TOOLS.has(nameVal)) {
        return "not_no_arg";
    }
    const trimmedArgs = argsRaw.trim();
    if (isPlaceholderArgs(trimmedArgs)) {
        found.push({ call_id: callId, name: nameVal, arguments: "{}" });
        return "pushed";
    }
    try {
        JSON.parse(trimmedArgs);
        found.push({ call_id: callId, name: nameVal, arguments: "{}" });
        return "pushed";
    } catch {
        return "partial";
    }
}

function parsedArgsCompleteForTool(
    nameVal: string,
    parsed: Record<string, unknown>,
): boolean {
    if (nameVal === EXECUTE_BASE_MOVE || nameVal === EXECUTE_JOINT_MOVE) {
        return typeof parsed.action === "string" && parsed.action.length > 0;
    }
    if (nameVal === EXECUTE_MACRO) {
        return typeof parsed.macro === "string" && parsed.macro.length > 0;
    }
    if (nameVal === SWITCH_SCENE) {
        return typeof parsed.scene === "string" && parsed.scene.length > 0;
    }
    if (
        nameVal === SAVE_MAP_LOCATION ||
        nameVal === LOAD_AUTONAV_LOCATION
    ) {
        return typeof parsed.label === "string" && parsed.label.length > 0;
    }
    if (nameVal === EDIT_POSE) {
        return (
            typeof parsed.old_name === "string" &&
            parsed.old_name.length > 0 &&
            typeof parsed.new_name === "string" &&
            parsed.new_name.length > 0
        );
    }
    if (nameVal === DELETE_POSE || nameVal === SAVE_POSE || nameVal === MOVE_TO_POSE) {
        return typeof parsed.name === "string" && parsed.name.length > 0;
    }
    if (nameVal === PIN_POSE) {
        return (
            typeof parsed.action === "string" &&
            parsed.action.length > 0 &&
            typeof parsed.name === "string" &&
            parsed.name.length > 0
        );
    }
    if (
        nameVal === SET_SAVED_LOCATIONS_MODAL ||
        nameVal === SET_MAIN_MENU ||
        nameVal === CONTROL_AUTONAV ||
        nameVal === SET_FLYING_GRIPPER_MODE ||
        nameVal === EXECUTE_FLYING_GRIPPER_MOVE ||
        nameVal === SET_DRINK_LOCK
    ) {
        return typeof parsed.action === "string" && parsed.action.length > 0;
    }
    return false;
}

/** Back-compat shim for stray events carrying a complete function_call item (rare vs .done stream). */
function accumulateFunctionCalls(
    roots: Record<string, unknown>[],
): ExtractedFnCall[] {
    const found: ExtractedFnCall[] = [];

    function visit(node: unknown) {
        if (node === null || node === undefined) {
            return;
        }
        if (typeof node === "string" || typeof node === "number") {
            return;
        }
        if (Array.isArray(node)) {
            node.forEach(visit);
            return;
        }
        const obj = node as Record<string, unknown>;

        const callId = obj.call_id;
        const nameVal = obj.name;
        let argsRaw = obj.arguments;
        /** Some events nest under `tool_call` shape */
        if (argsRaw === undefined && typeof obj.function === "object") {
            const fn = obj.function as Record<string, unknown>;
            argsRaw =
                typeof fn.arguments === "string"
                    ? fn.arguments
                    : typeof fn.arguments === "object"
                        ? JSON.stringify(fn.arguments ?? {})
                        : undefined;
            if (
                typeof callId !== "string" &&
                typeof fn.name === "string" &&
                nameVal === undefined
            ) {
                visit({
                    ...obj,
                    ...fn,
                    name: fn.name,
                    arguments:
                        typeof fn.arguments === "string"
                            ? fn.arguments
                            : JSON.stringify(fn.arguments ?? {}),
                });
                return;
            }
        }

        if (
            typeof callId === "string" &&
            typeof nameVal === "string" &&
            (
                nameVal === EXECUTE_BASE_MOVE ||
                nameVal === EXECUTE_JOINT_MOVE ||
                nameVal === EXECUTE_MACRO ||
                nameVal === SWITCH_SCENE ||
                nameVal === SAVE_MAP_LOCATION ||
                nameVal === SET_SAVED_LOCATIONS_MODAL ||
                nameVal === SET_MAIN_MENU ||
                nameVal === CONTROL_AUTONAV ||
                nameVal === LOAD_AUTONAV_LOCATION ||
                nameVal === SET_SAVED_POSES_MODAL ||
                nameVal === SAVE_POSE ||
                nameVal === MOVE_TO_POSE ||
                nameVal === EDIT_POSE ||
                nameVal === DELETE_POSE ||
                nameVal === PIN_POSE ||
                nameVal === SET_FLYING_GRIPPER_MODE ||
                nameVal === EXECUTE_FLYING_GRIPPER_MOVE ||
                nameVal === SET_DRINK_LOCK
            ) &&
            typeof argsRaw === "string"
        ) {
            /** Skip placeholder streaming frames ({}); wait for streamed JSON or `.done`. */
            const trimmedArgs = argsRaw.trim();
            if (isPlaceholderArgs(trimmedArgs)) {
                // continue walking for nested payloads
                for (const v of Object.values(obj)) {
                    visit(v);
                }
                return;
            }
            let parsedProb: Record<string, unknown>;
            try {
                parsedProb = JSON.parse(trimmedArgs) as Record<
                    string,
                    unknown
                >;
            } catch {
                /** Partial JSON fragments while streaming traverse nested nodes only */
                for (const v of Object.values(obj)) {
                    visit(v);
                }
                return;
            }
            if (!parsedArgsCompleteForTool(nameVal, parsedProb)) {
                for (const v of Object.values(obj)) {
                    visit(v);
                }
                return;
            }
            found.push({ call_id: callId, name: nameVal, arguments: trimmedArgs });
        } else if (
            typeof callId === "string" &&
            typeof nameVal === "string" &&
            typeof argsRaw === "string"
        ) {
            const noArgState = tryFinalizeNoArgToolCall(
                found,
                callId,
                nameVal,
                argsRaw,
            );
            if (noArgState === "partial") {
                for (const v of Object.values(obj)) {
                    visit(v);
                }
                return;
            }
        }

        for (const v of Object.values(obj)) {
            visit(v);
        }
    }

    for (const root of roots) {
        visit(root);
    }

    /** Dedupe identical call ids (keep latest args) */
    const byCall = new Map<string, ExtractedFnCall>();
    for (const c of found) {
        byCall.set(c.call_id, c);
    }
    return Array.from(byCall.values());
}


function mintTokenErrorMessage(status: number, body: string): string {
    if (status === 403) {
        return "Voice session not authorized — join the robot room as operator first";
    }
    return `Token endpoint HTTP ${status}: ${body.slice(0, 400)}`;
}

/** Local signaling path: same-origin mint authorized by the socket.io voice session. */
async function fetchCredentialFromServer(
    tokenUrl: string,
    voiceSessionToken: string,
): Promise<Record<string, unknown>> {
    const r = await fetch(tokenUrl, {
        method: "GET",
        credentials: "same-origin",
        headers: { "X-Voice-Session-Token": voiceSessionToken },
    });
    if (!r.ok) {
        const t = await r.text();
        throw new Error(mintTokenErrorMessage(r.status, t));
    }
    return (await r.json()) as Record<string, unknown>;
}

function ephemeralKeyFromCredential(raw: Record<string, unknown>): string {
    const key = extractEphemeralKey(raw);
    if (!key) {
        console.warn("[Realtime] Unexpected token payload keys", Object.keys(raw));
        throw new Error("Token response missing ephemeral key (checked value, client_secret.value, …)");
    }
    return key;
}

/** Send tool result to Realtime without requesting a spoken response. */
function sendFnOutput(
    dc: RTCDataChannel,
    callId: string,
    output: ExecuteToolResult,
) {
    dc.send(
        JSON.stringify({
            type: "conversation.item.create",
            item: {
                type: "function_call_output",
                call_id: callId,
                output: JSON.stringify(output),
            },
        }),
    );
}

/** Same constraints for first connect and later reacquire. */
const MIC_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
};

/** getUserMedia with privilege transition logs (granted / rejected only). */
async function getUserMediaWithPrivilegeLog(): Promise<MediaStream> {
    // Create the robot AudioContext before capture. Do not await resume();
    // iOS drops the unmute gesture if resume() is awaited first.
    RobotAudioPlayer.getInstance().ensureContextBeforeCapture();
    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: MIC_AUDIO_CONSTRAINTS,
        });
        logMicPrivilege(true);
        RobotAudioPlayer.getInstance().kickPlayAndRecordRoute();
        return stream;
    } catch (error) {
        if (isMicPermissionDenied(error)) {
            logMicPrivilege(false);
        }
        throw error;
    }
}

/**
 * Home-screen / standalone PWA on iOS.
 * Control Center and App Switcher background these harder than a Safari tab,
 * and the mic AudioContext / getUserMedia graph often dies.
 */
function isIosStandalonePwa(): boolean {
    if (!isIosLike()) {
        return false;
    }
    const nav = navigator as Navigator & { standalone?: boolean };
    if (nav.standalone === true) {
        return true;
    }
    return window.matchMedia("(display-mode: standalone)").matches;
}

export type RealtimeVoiceConnectOptions = {
    /** Relative or absolute mint URL (HTTPS same-origin recommended) */
    tokenUrl?: string;
    /** Override socket.io voice session token (tests); default from operatorVoiceSession */
    voiceSessionToken?: string;
    /**
     * Alternative credential source returning the raw OpenAI client_secrets
     * payload. When set, tokenUrl / voiceSessionToken are ignored (Firebase:
     * the robot browser mints and relays over the WebRTC data channel).
     */
    mintCredential?: () => Promise<Record<string, unknown>>;
    voiceProvider: ButtonFunctionProvider;
    onStatus?: (s: string) => void;
    onLog?: (s: string, meta?: VoiceLogMeta) => void;
    /**
     * Normalized mic RMS (0–1) and whether the RMS threshold gate is open
     * (for UI). Uplink may still transmit while asleep via wake-sleep bypass
     * even when gateOpen is false.
     */
    onMicLevel?: (level: number, gateOpen: boolean) => void;
    /**
     * Fired when we reset SVC to cold-start (muted + asleep) on mic reacquire /
     * failure. Caller syncs UI and cancels AutoNav without a toast.
     */
    onMicSafeReset?: () => void;
    /** Temporary POC: direct timedBaseDrive vs directional pad button path */
    voiceMoveExecutionMode?: VoiceMoveExecutionMode;
    /** Switch operator to Press-Hold before each voice move */
    onVoicePressAndHoldRequired?: () => void;
    /** Structured feedback when a voice move is accepted or rejected (toast UX). */
    onVoiceMoveFeedback?: (feedback: VoiceMoveFeedback) => void;
    /** Switch operator UI scene (Pilot / AutoNav). */
    onSwitchScene?: (scene: VoiceSceneName) => void;
    /** Toast UX after save_map_location succeeds or fails. */
    onSaveMapLocationResult?: (result: SaveMapLocationResult) => void;
    /**
     * Save the tapped destination, or the robot's current pose when none is tapped.
     * AutoNav-gated in MobileOperator.
     */
    onSaveSelectedGoal?: SaveSelectedGoal;
    /**
     * Open/close Saved Locations modal (AutoNav-gated in MobileOperator).
     * Return result for tool output; VoiceCommandAssistant toasts errors.
     */
    onSetSavedLocationsModal?: (
        action: SavedLocationsModalAction,
    ) => SetSavedLocationsModalResult;
    /** Open/close the operator Main Menu overlay. */
    onSetMainMenu?: (action: MainMenuAction) => SetMainMenuResult;
    /**
     * Start/cancel AutoNav navigation (AutoNav-gated in MobileOperator).
     * Return result for tool output; VoiceCommandAssistant toasts errors.
     */
    onControlAutoNav?: (action: ControlAutoNavAction) => ControlAutoNavResult;
    /**
     * Cancel AutoNav if currently navigating (used by bare stop / stop_motion).
     * No-ops when not navigating; VoiceCommandAssistant toasts success only.
     */
    onCancelAutoNavOnStop?: () => ControlAutoNavResult;
    /**
     * Saved pose names for load_autonav_location matching.
     * Return null when AutoNav controls are unavailable / not on AutoNav.
     */
    onGetAutoNavSavedPoseNames?: () => string[] | null;
    /**
     * Load a resolved Saved Location pose (AutoNav-gated in MobileOperator).
     * VoiceCommandAssistant toasts success only.
     */
    onLoadAutoNavLocation?: (poseName: string) => LoadAutoNavLocationResult;
    /** Asleep/awake listening mode (wake/sleep phrases). */
    onListeningState?: (state: VoiceListeningState) => void;
    /** Programmatically open or close Saved Poses / Movement Recorder modal */
    onSetSavedPosesModal?: (
        action: SavedPosesModalAction,
    ) => SetSavedPosesModalResult;
    onSetSavedPosesModalFeedback?: (result: SetSavedPosesModalResult) => void;
    onSavePoseFeedback?: (result: SavePoseResult) => void;
    onMoveToPoseFeedback?: (result: MoveToPoseResult) => void;
    onEditPoseFeedback?: (result: EditPoseResult) => void;
    onDeletePoseFeedback?: (result: DeletePoseResult) => void;
    onPinPoseFeedback?: (result: PinPoseResult) => void;
    /** Open or close Flying Gripper mode on Pilot screen. */
    onSetFlyingGripperMode?: (
        action: FlyingGripperModeAction,
    ) => SetFlyingGripperModeResult;
    onSetFlyingGripperModeFeedback?: (
        result: SetFlyingGripperModeResult,
    ) => void;
    /** Whether flying gripper mode overlay is currently active. */
    isFlyingGripperActive?: () => boolean;
    /** Turn DrinkLock on or off. */
    onSetDrinkLock?: (action: DrinkLockAction) => SetDrinkLockResult;
    onSetDrinkLockFeedback?: (result: SetDrinkLockResult) => void;
};

export type ActiveRealtimeVoiceSession = {
    disconnect: () => Promise<void>;
    /** Manual wake when Web Speech API is unavailable. */
    wake: () => void;
    sleep: () => void;
    /** Force-close mic uplink (no audio to OpenAI) while session stays up. */
    setMicMuted: (muted: boolean) => void;
    /**
     * Recover mic after foreground, or from Unmute.
     * Serializes concurrent calls. `fromUserGesture: true` skips the safe-reset
     * so Unmute doesn't immediately mute/sleep again.
     */
    recoverMic: (opts?: { fromUserGesture?: boolean }) => Promise<void>;
};

export type RecoverMicOptions = {
    /** Unmute path — keep operator mute/wake intent; start getUserMedia in-gesture. */
    fromUserGesture?: boolean;
};

export type { VoiceListeningState } from "./voiceWakeSleep";

export async function connectOpenAIRealtimeVoice(
    opts: RealtimeVoiceConnectOptions,
): Promise<ActiveRealtimeVoiceSession> {
    let mintCredential = opts.mintCredential;
    if (!mintCredential) {
        const tokenUrl = opts.tokenUrl ?? "/openai-realtime/token";
        const voiceSessionToken =
            opts.voiceSessionToken ?? getOperatorVoiceSessionToken();
        if (!voiceSessionToken) {
            throw new Error(
                "No operator voice session — join the robot room first",
            );
        }
        mintCredential = () =>
            fetchCredentialFromServer(tokenUrl, voiceSessionToken);
    }

    opts.onStatus?.("Fetching token…");

    const ephemeralKey = ephemeralKeyFromCredential(await mintCredential());

    const pc = new RTCPeerConnection({
        iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
        bundlePolicy: "max-bundle",
    });

    pc.ontrack = () => { };

    RobotAudioPlayer.getInstance().ensureContextBeforeCapture();
    let inputStream = await navigator.mediaDevices.getUserMedia({
        audio: MIC_AUDIO_CONSTRAINTS,
    });
    RobotAudioPlayer.getInstance().kickPlayAndRecordRoute();

    const syncMicCaptureFromInputStream = () => {
        logMicCaptureConnected(streamHasLiveAudio(inputStream));
    };
    const bindInputStreamEnded = (stream: MediaStream) => {
        for (const track of stream.getAudioTracks()) {
            track.addEventListener("ended", () => {
                if (stream !== inputStream) {
                    return;
                }
                syncMicCaptureFromInputStream();
            });
        }
    };
    bindInputStreamEnded(inputStream);
    syncMicCaptureFromInputStream();


    let voiceWakeSleep: VoiceWakeSleep | undefined;

    /** Cleared on wake so trailing STT events from the same utterance are ignored. */
    const transcriptByItem = new Map<string, string>();
    /**
     * Item that last updated the transcript (delta or completed — not
     * speech_started). Tool joins use this so a tool that fires before
     * transcription.completed still gets the in-flight clip, while a later
     * speech_started cannot overwrite the join.
     */
    let lastTranscriptItemId = "";
    const voiceInputRecording = getOperatorVoiceInputRecording();

    /** item_id → uplink ring mark (speech_started). Only when voice_input_recording is on. */
    const uplinkMarks = voiceInputRecording
        ? new Map<string, UplinkRingMark>()
        : undefined;
    /** item_id → VAD start/end ms. Only when voice_input_recording is on. */
    const audioMetaByItem = voiceInputRecording
        ? new Map<string, { audio_start_ms?: number; audio_end_ms?: number }>()
        : undefined;
    const AUDIO_META_CAP = 32;

    const pruneAudioMetaIfNeeded = () => {
        if (!audioMetaByItem || !uplinkMarks) {
            return;
        }
        while (audioMetaByItem.size > AUDIO_META_CAP) {
            const oldest = audioMetaByItem.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            audioMetaByItem.delete(oldest);
            uplinkMarks.delete(oldest);
        }
    };

    const getAudioMeta = (itemId: string | undefined) =>
        itemId && audioMetaByItem ? audioMetaByItem.get(itemId) : undefined;

    /** Latest completed user transcript (for voice-interaction logging). */
    let lastCompletedUserTranscript = "";
    /** Any in-flight transcript(s), else the last completed one (for logging). */
    const latestUserTranscriptForLog = (): string => {
        if (transcriptByItem.size > 0) {
            return [...transcriptByItem.values()].join(" ");
        }
        return lastCompletedUserTranscript;
    };

    /** Dedupe accidental double tool fires for the same place. */
    let lastLoadedAutoNavLabel = "";
    let lastLoadedAutoNavAtMs = 0;
    const LOAD_AUTONAV_DEDUPE_MS = 2500;

    const tryLoadAutoNavLocationLabel = (
        label: string,
        source: string,
    ): ExecuteToolResult => {
        const trimmed = label.trim();
        if (!trimmed) {
            return {
                ok: false,
                detail: "Missing location label.",
                ignored: true,
            };
        }
        if (voiceWakeSleep?.state === "asleep") {
            return {
                ok: false,
                detail: `Voice asleep — say "${VOICE_WAKE_PHRASE_DISPLAY}" or "${VOICE_WAKE_PHRASE_ALT_DISPLAY}" to wake.`,
                ignored: true,
            };
        }
        if (
            !opts.onGetAutoNavSavedPoseNames ||
            !opts.onLoadAutoNavLocation
        ) {
            return {
                ok: false,
                detail: "AutoNav location loading is unavailable.",
                ignored: true,
            };
        }
        const poseNames = opts.onGetAutoNavSavedPoseNames();
        if (poseNames === null) {
            return {
                ok: false,
                detail: "AutoNav location loading is unavailable.",
                ignored: true,
            };
        }
        const match = matchSavedLocation(trimmed, poseNames);
        if (match.kind !== "unique") {
            opts.onLog?.(
                `[Realtime] ${LOAD_AUTONAV_LOCATION} ignored (${source}) — ${match.kind} match for "${trimmed}"`,
            );
            return {
                ok: false,
                detail:
                    match.kind === "ambiguous"
                        ? `Ambiguous location: "${trimmed}".`
                        : `Unknown location: "${trimmed}".`,
                ignored: true,
            };
        }
        const now = Date.now();
        if (
            match.name === lastLoadedAutoNavLabel &&
            now - lastLoadedAutoNavAtMs < LOAD_AUTONAV_DEDUPE_MS
        ) {
            opts.onLog?.(
                `[Realtime] ${LOAD_AUTONAV_LOCATION} deduped (${source}) — "${match.name}"`,
            );
            return {
                ok: true,
                detail: `Already loaded "${match.name}".`,
            };
        }
        const result = opts.onLoadAutoNavLocation(match.name);
        if (result.ok) {
            lastLoadedAutoNavLabel = match.name;
            lastLoadedAutoNavAtMs = now;
            opts.onLog?.(
                `[Realtime] ${LOAD_AUTONAV_LOCATION} ok (${source}) — "${match.name}"`,
            );
            return { ok: true, detail: result.detail };
        }
        return { ok: false, detail: result.detail, ignored: true };
    };

    voiceWakeSleep = createVoiceWakeSleep({
        provider: opts.voiceProvider,
        onStateChange: (s) => {
            opts.onListeningState?.(s);
            if (s === "awake") {
                transcriptByItem.clear();
            }
        },
        onLog: opts.onLog,
    });
    voiceWakeSleep.start();

    let micGate: MicLevelGate | undefined;
    /** Operator mute intent — reapplied after we rebuild the mic gate. */
    let micMutedIntent = false;
    let sessionDisposed = false;
    let recoverMicInFlight: Promise<void> | null = null;
    /** Unmute arrived while a background recover was still in flight — run again after. */
    let pendingGestureRecover = false;
    /** Skip recover on first paint; only run after we've actually been backgrounded. */
    let sawHidden = document.hidden;

    const micGateOptions = () => ({
        bypassGate: () => voiceWakeSleep?.state === "asleep",
        onGateChange: (gateOpen: boolean, level: number) => {
            opts.onMicLevel?.(level, gateOpen);
        },
        recordUplink: voiceInputRecording,
    });

    micGate = await createMicLevelGate(inputStream, micGateOptions());

    if (opts.onVoicePressAndHoldRequired) {
        const baseFeedback = opts.onVoiceMoveFeedback;
        setVoiceMoveExecutionContext({
            mode: opts.voiceMoveExecutionMode ?? "button_provider",
            onPressAndHoldRequired: opts.onVoicePressAndHoldRequired,
            onVoiceMoveFeedback: (feedback) => {
                if (
                    feedback.kind === "move_started" ||
                    feedback.kind === "macro_started"
                ) {
                    bumpVoiceCommandActivity();
                }
                baseFeedback?.(feedback);
            },
        });
    } else {
        setVoiceMoveExecutionContext(undefined);
    }

    let audioSender: RTCRtpSender | undefined;
    for (const t of micGate.transmitStream.getAudioTracks()) {
        audioSender = pc.addTrack(t, micGate.transmitStream);
    }

    /**
     * Cold-start SVC posture while the Realtime peer stays up:
     * stop motion, asleep, muted.
     */
    const resetSvcToSafeDefaults = () => {
        executeStopMotionOnProvider(opts.voiceProvider, {
            cancelAutoNav: opts.onCancelAutoNavOnStop,
        });
        voiceWakeSleep?.sleep("disconnect");
        micMutedIntent = true;
        micGate?.setForceClosed(true);
        opts.onMicSafeReset?.();
    };

    /** Fresh getUserMedia → rebuild gate → replaceTrack on the OpenAI sender. */
    const reacquireMicStream = async (fromUserGesture: boolean) => {
        if (sessionDisposed) {
            return;
        }
        // Kick off getUserMedia before any await — iOS drops the Unmute gesture
        // if we await AudioContext.resume() first.
        const gumPromise = getUserMediaWithPrivilegeLog();
        if (!fromUserGesture) {
            resetSvcToSafeDefaults();
        }
        const nextStream = await gumPromise;
        if (sessionDisposed) {
            nextStream.getTracks().forEach((t) => {
                t.stop();
            });
            return;
        }

        inputStream.getTracks().forEach((t) => {
            t.stop();
        });
        micGate?.stop();
        inputStream = nextStream;
        bindInputStreamEnded(inputStream);
        // After swap — avoid a false Disconnected while the old track stops.
        syncMicCaptureFromInputStream();
        micGate = await createMicLevelGate(inputStream, micGateOptions());
        micGate.setForceClosed(micMutedIntent);

        const newTrack = micGate.transmitStream.getAudioTracks()[0] ?? null;
        if (!audioSender) {
            throw new Error("No RTCRtpSender for mic uplink");
        }
        await audioSender.replaceTrack(newTrack);

        if (!micGate.isHealthy()) {
            throw new Error("Mic still unhealthy after reacquire");
        }
        // Orange-dot / track.live can still mean silence — require a real callback.
        const active = await micGate.probeActivity();
        if (!active) {
            throw new Error("Mic reacquired but ScriptProcessor inactive");
        }
        opts.onLog?.("[Realtime] mic reacquired after foreground");
    };

    /**
     * Foreground / Unmute mic recovery.
     *
     * iOS standalone PWA: on background restore we only safe-reset + release
     * capture. getUserMedia waits for Unmute (tap gesture). Safari tabs and
     * other clients try resume + activity probe first, then reacquire if needed.
     */
    const recoverMicAfterForeground = (
        recoverOpts?: RecoverMicOptions,
    ): Promise<void> => {
        if (sessionDisposed) {
            return Promise.resolve();
        }
        const fromUserGesture = recoverOpts?.fromUserGesture === true;
        if (recoverMicInFlight) {
            // Don't drop an Unmute that raced a background recover — queue it.
            if (fromUserGesture) {
                pendingGestureRecover = true;
                return recoverMicInFlight.then(() => {
                    if (!pendingGestureRecover || sessionDisposed) {
                        return;
                    }
                    pendingGestureRecover = false;
                    return recoverMicAfterForeground({
                        fromUserGesture: true,
                    });
                });
            }
            return recoverMicInFlight;
        }

        const iosPwa = isIosStandalonePwa();
        recoverMicInFlight = (async () => {
            try {
                if (sessionDisposed) {
                    return;
                }

                // App Switcher / Control Center without a gesture: releasing is
                // safer than getUserMedia. iOS often returns a live track that
                // never delivers audio (Dynamic Island still shows the orange mic).
                if (iosPwa && !fromUserGesture) {
                    opts.onLog?.(
                        "[Realtime] iOS standalone PWA — release mic; unmute to reacquire",
                    );
                    resetSvcToSafeDefaults();
                    inputStream.getTracks().forEach((t) => {
                        t.stop();
                    });
                    micGate?.stop();
                    syncMicCaptureFromInputStream();
                    if (audioSender) {
                        await audioSender.replaceTrack(null);
                    }
                    return;
                }

                if (!fromUserGesture && micGate) {
                    const resumed = await micGate.resume();
                    if (sessionDisposed) {
                        return;
                    }
                    if (
                        resumed &&
                        micGate.isHealthy() &&
                        (await micGate.probeActivity())
                    ) {
                        opts.onLog?.(
                            "[Realtime] mic recovered via AudioContext.resume + activity probe",
                        );
                        return;
                    }
                }

                opts.onLog?.(
                    "[Realtime] reacquiring getUserMedia" +
                    (fromUserGesture ? " (user gesture)" : ""),
                );
                await reacquireMicStream(fromUserGesture);
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                opts.onLog?.(`[Realtime] mic recovery failed: ${msg}`);
                resetSvcToSafeDefaults();
            }
        })().finally(() => {
            recoverMicInFlight = null;
        });
        return recoverMicInFlight;
    };

    const onVisibilityForMic = () => {
        if (document.hidden) {
            sawHidden = true;
            return;
        }
        // Ignore the visible state at session start.
        if (!sawHidden) {
            return;
        }
        sawHidden = false;
        void recoverMicAfterForeground();
    };
    const onPageShowForMic = (event: PageTransitionEvent) => {
        // bfcache restore, or coming back after we already saw hidden.
        if (event.persisted || sawHidden) {
            sawHidden = false;
            void recoverMicAfterForeground();
        }
    };
    document.addEventListener("visibilitychange", onVisibilityForMic);
    window.addEventListener("pageshow", onPageShowForMic);

    opts.onStatus?.("Negotiating WebRTC…");

    const dc = pc.createDataChannel("oai-events");

    const processedCalls = new Set<string>();

    /** `call_id` → streamed JSON substring from `response.function_call_arguments.delta`. */
    const fcArgFragments = new Map<string, string>();

    const voiceToolRunners: Record<
        VoiceToolName,
        (
            voiceProvider: ButtonFunctionProvider,
            fc: ExtractedFnCall,
        ) => ExecuteToolResult | Promise<ExecuteToolResult>
    > = {
        execute_base_move: (voiceProvider, fc) => {
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                opts.onLog?.(
                    `[Realtime] Bad JSON arguments: ${fc.arguments}`,
                );
                rawArgs = {};
            }
            return executeBaseMoveOnProvider(voiceProvider, rawArgs);
        },
        execute_joint_move: (voiceProvider, fc) => {
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                opts.onLog?.(
                    `[Realtime] Bad JSON arguments: ${fc.arguments}`,
                );
                rawArgs = {};
            }
            return executeJointMoveOnProvider(voiceProvider, rawArgs);
        },
        stop_motion: (voiceProvider) => {
            let cancelResult: ControlAutoNavResult | undefined;
            const stopResult = executeStopMotionOnProvider(voiceProvider, {
                cancelAutoNav: () => {
                    cancelResult = opts.onCancelAutoNavOnStop?.();
                    return cancelResult ?? { ok: false };
                },
            });
            if (cancelResult?.ok) {
                return {
                    ok: true,
                    detail: stopResult.ok
                        ? `${stopResult.detail} Cancelled AutoNav.`
                        : cancelResult.detail,
                };
            }
            return stopResult;
        },
        repeat_base_move: (voiceProvider) =>
            executeRepeatBaseMoveOnProvider(voiceProvider),
        execute_macro: (voiceProvider, fc) => {
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                opts.onLog?.(
                    `[Realtime] Bad JSON arguments for execute_macro: ${fc.arguments}`,
                );
                rawArgs = {};
            }
            return executeMacroOnProvider(voiceProvider, rawArgs);
        },
        switch_scene: (_voiceProvider, fc) => {
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                opts.onLog?.(
                    `[Realtime] Bad JSON arguments for switch_scene: ${fc.arguments}`,
                );
                rawArgs = {};
            }
            const scene = typeof rawArgs.scene === "string" ? rawArgs.scene : "";
            if (!(VOICE_SCENE_NAMES as readonly string[]).includes(scene)) {
                return {
                    ok: false,
                    detail: `Unknown scene: "${scene}".`,
                    ignored: true,
                };
            }
            if (!opts.onSwitchScene) {
                return {
                    ok: false,
                    detail: "Scene switching is unavailable.",
                    ignored: true,
                };
            }
            opts.onSwitchScene(scene as VoiceSceneName);
            return { ok: true, detail: `Switched to ${scene}.` };
        },
        save_map_location: (_voiceProvider, fc) => {
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                opts.onLog?.(
                    `[Realtime] Bad JSON arguments for ${SAVE_MAP_LOCATION}: ${fc.arguments}`,
                );
                rawArgs = {};
            }
            const result = executeSaveMapLocation(
                rawArgs,
                opts.onSaveSelectedGoal,
            );
            opts.onSaveMapLocationResult?.({
                ok: result.ok,
                label: result.label,
                detail: result.detail,
            });
            return result;
        },
        set_saved_locations_modal: (_voiceProvider, fc) => {
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                opts.onLog?.(
                    `[Realtime] Bad JSON arguments for ${SET_SAVED_LOCATIONS_MODAL}: ${fc.arguments}`,
                );
                rawArgs = {};
            }
            const action =
                typeof rawArgs.action === "string" ? rawArgs.action : "";
            if (
                !(SAVED_LOCATIONS_MODAL_ACTIONS as readonly string[]).includes(
                    action,
                )
            ) {
                return {
                    ok: false,
                    detail: `Unknown action: "${action}".`,
                    ignored: true,
                };
            }
            if (!opts.onSetSavedLocationsModal) {
                return {
                    ok: false,
                    detail: "Saved Locations modal is unavailable.",
                    ignored: true,
                };
            }
            const result = opts.onSetSavedLocationsModal(
                action as SavedLocationsModalAction,
            );
            return result.ok
                ? { ok: true, detail: result.detail }
                : { ok: false, detail: result.detail, ignored: true };
        },
        set_main_menu: (_voiceProvider, fc) => {
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                opts.onLog?.(
                    `[Realtime] Bad JSON arguments for ${SET_MAIN_MENU}: ${fc.arguments}`,
                );
                rawArgs = {};
            }
            const action =
                typeof rawArgs.action === "string" ? rawArgs.action : "";
            if (!(MAIN_MENU_ACTIONS as readonly string[]).includes(action)) {
                return {
                    ok: false,
                    detail: `Unknown action: "${action}".`,
                    ignored: true,
                };
            }
            if (!opts.onSetMainMenu) {
                return {
                    ok: false,
                    detail: "Main Menu is unavailable.",
                    ignored: true,
                };
            }
            const result = opts.onSetMainMenu(action as MainMenuAction);
            return result.ok
                ? { ok: true, detail: result.detail }
                : { ok: false, detail: result.detail, ignored: true };
        },
        control_autonav: (_voiceProvider, fc) => {
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                opts.onLog?.(
                    `[Realtime] Bad JSON arguments for ${CONTROL_AUTONAV}: ${fc.arguments}`,
                );
                rawArgs = {};
            }
            const action =
                typeof rawArgs.action === "string" ? rawArgs.action : "";
            if (!(AUTONAV_NAV_ACTIONS as readonly string[]).includes(action)) {
                return {
                    ok: false,
                    detail: `Unknown action: "${action}".`,
                    ignored: true,
                };
            }
            if (!opts.onControlAutoNav) {
                return {
                    ok: false,
                    detail: "AutoNav controls are unavailable.",
                    ignored: true,
                };
            }
            const result = opts.onControlAutoNav(
                action as ControlAutoNavAction,
            );
            return result.ok
                ? { ok: true, detail: result.detail }
                : { ok: false, detail: result.detail, ignored: true };
        },
        load_autonav_location: (_voiceProvider, fc) => {
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                opts.onLog?.(
                    `[Realtime] Bad JSON arguments for ${LOAD_AUTONAV_LOCATION}: ${fc.arguments}`,
                );
                rawArgs = {};
            }
            const label =
                typeof rawArgs.label === "string" ? rawArgs.label.trim() : "";
            if (!label) {
                return {
                    ok: false,
                    detail: "Missing location label.",
                    ignored: true,
                };
            }
            return tryLoadAutoNavLocationLabel(label, "tool");
        },
        set_saved_poses_modal: (_voiceProvider, fc) => {
            const res = executeSetSavedPosesModal(
                fc.arguments,
                opts.onSetSavedPosesModal,
            );
            opts.onSetSavedPosesModalFeedback?.(res);
            return res;
        },
        save_pose: async (_voiceProvider, fc) => {
            const res = await executeSavePose(fc.arguments, opts.voiceProvider);
            opts.onSavePoseFeedback?.(res);
            return res;
        },
        move_to_pose: (_voiceProvider, fc) => {
            const res = executeMoveToPose(fc.arguments);
            opts.onMoveToPoseFeedback?.(res);
            return res;
        },
        edit_pose: (_voiceProvider, fc) => {
            const res = executeEditPose(fc.arguments);
            opts.onEditPoseFeedback?.(res);
            return res;
        },
        delete_pose: (_voiceProvider, fc) => {
            const res = executeDeletePose(fc.arguments);
            opts.onDeletePoseFeedback?.(res);
            return res;
        },
        pin_pose: (_voiceProvider, fc) => {
            const res = executePinPose(fc.arguments);
            opts.onPinPoseFeedback?.(res);
            return res;
        },
        set_flying_gripper_mode: (_voiceProvider, fc) => {
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                rawArgs = {};
            }
            const action = rawArgs.action as FlyingGripperModeAction;
            if (!FLYING_GRIPPER_MODE_ACTIONS.includes(action)) {
                return {
                    ok: false,
                    detail: `Invalid action for set_flying_gripper_mode: "${String(rawArgs.action)}".`,
                    ignored: true,
                };
            }
            if (!opts.onSetFlyingGripperMode) {
                return {
                    ok: false,
                    detail: "Flying gripper mode control unavailable.",
                    ignored: true,
                };
            }
            const res = opts.onSetFlyingGripperMode(action);
            opts.onSetFlyingGripperModeFeedback?.(res);
            return res;
        },
        set_drink_lock: (_voiceProvider, fc) => {
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                opts.onLog?.(
                    `[Realtime] Bad JSON arguments for ${SET_DRINK_LOCK}: ${fc.arguments}`,
                );
                rawArgs = {};
            }
            const action =
                typeof rawArgs.action === "string" ? rawArgs.action : "";
            if (!(DRINK_LOCK_ACTIONS as readonly string[]).includes(action)) {
                return {
                    ok: false,
                    detail: `Invalid action for ${SET_DRINK_LOCK}: "${action}".`,
                    ignored: true,
                };
            }
            if (!opts.onSetDrinkLock) {
                return {
                    ok: false,
                    detail: "DrinkLock control is unavailable.",
                    ignored: true,
                };
            }
            const res = opts.onSetDrinkLock(action as DrinkLockAction);
            opts.onSetDrinkLockFeedback?.(res);
            return res;
        },
        execute_flying_gripper_move: (voiceProvider, fc) => {
            if (drinkLockFunctionProvider.getDrinkLockState()) {
                opts.onVoiceMoveFeedback?.({
                    kind: "rejected",
                    reason: "drink_locked",
                });
                return {
                    ok: false,
                    detail: DRINK_LOCK_BLOCKED_VOICE_DETAIL,
                };
            }
            const isActive = opts.isFlyingGripperActive?.() ?? false;
            if (!isActive) {
                return {
                    ok: false,
                    detail: "Flying gripper controls are only available in Flying Gripper mode.",
                    ignored: true,
                };
            }
            let rawArgs: Record<string, unknown>;
            try {
                rawArgs = JSON.parse(fc.arguments || "{}") as Record<
                    string,
                    unknown
                >;
            } catch {
                rawArgs = {};
            }
            const action = rawArgs.action as FlyingGripperMoveAction;
            if (!FLYING_GRIPPER_MOVE_ACTIONS.includes(action)) {
                return {
                    ok: false,
                    detail: `Invalid action for execute_flying_gripper_move: "${String(rawArgs.action)}".`,
                    ignored: true,
                };
            }

            FunctionProvider.stopAllActions(true);

            const speed =
                typeof rawArgs.speed === "string" &&
                (VOICE_SPEEDS as readonly string[]).includes(rawArgs.speed)
                    ? (rawArgs.speed as VoiceSpeed)
                    : VOICE_SPEED_DEFAULT;

            opts.onVoicePressAndHoldRequired?.();

            const speedMultiplier = PROFILE_SCALES[speed];

            let distance_m: number | undefined;
            if (
                typeof rawArgs.distance_m === "number" &&
                Number.isFinite(rawArgs.distance_m) &&
                rawArgs.distance_m > 0
            ) {
                distance_m = Math.max(0.01, Math.min(1.0, rawArgs.distance_m));
            }

            let durationMs = 1000;
            if (distance_m !== undefined) {
                const vel = TASK_SPACE_LINEAR_VEL * speedMultiplier;
                durationMs = Math.max(
                    100,
                    Math.min(10000, Math.round((distance_m / vel) * 1000)),
                );
            } else if (
                typeof rawArgs.duration_ms === "number" &&
                Number.isFinite(rawArgs.duration_ms)
            ) {
                durationMs = Math.max(100, Math.min(10000, rawArgs.duration_ms));
            }

            const buttonMap: Record<FlyingGripperMoveAction, FlyingGripperButton> = {
                forward: FlyingGripperButton.Forward,
                backward: FlyingGripperButton.Backward,
                left: FlyingGripperButton.Left,
                right: FlyingGripperButton.Right,
                up: FlyingGripperButton.Up,
                down: FlyingGripperButton.Down,
            };

            const button = buttonMap[action];
            const started = flyingGripperFunctionProvider.timedFlyingMove(
                button,
                durationMs,
                speedMultiplier,
            );
            if (!started) {
                opts.onVoiceMoveFeedback?.({
                    kind: "rejected",
                    reason: FunctionProvider.robotIsConnected()
                        ? "busy"
                        : "disconnected",
                });
                return {
                    ok: false,
                    detail: "Failed to execute flying gripper movement (robot not connected).",
                };
            }

            opts.onVoiceMoveFeedback?.({
                kind: "move_started",
                action: `fly_${action}`,
                speed,
                duration_ms: durationMs,
                distance_display:
                    distance_m !== undefined
                        ? `${distance_m % 1 === 0 ? distance_m : distance_m.toFixed(2)} m`
                        : undefined,
            });

            return {
                ok: true,
                detail:
                    distance_m !== undefined
                        ? `Flying gripper moved ${action} ${distance_m}m at ${speed} speed (${durationMs}ms).`
                        : `Flying gripper moved ${action} at ${speed} speed for ${durationMs}ms.`,
            };
        },
    };

    /** `item_id` → accumulated transcript from streaming deltas. */
    const handleUserTranscription = (
        blob: Record<string, unknown>,
        eventType: string,
    ) => {
        const itemId =
            typeof blob.item_id === "string" ? blob.item_id : "_default";

        if (eventType === "conversation.item.input_audio_transcription.failed") {
            const err =
                typeof (blob.error as { message?: string } | undefined)
                    ?.message === "string"
                    ? (blob.error as { message: string }).message
                    : "unknown";
            opts.onLog?.(`[Realtime] user transcription failed: ${err}`);
            transcriptByItem.delete(itemId);
            return;
        }

        if (eventType === "conversation.item.input_audio_transcription.delta") {
            const delta = extractUserTranscript(blob);
            if (!delta) {
                return;
            }
            const next = (transcriptByItem.get(itemId) ?? "") + delta;
            transcriptByItem.set(itemId, next);
            if (itemId !== "_default") {
                lastTranscriptItemId = itemId;
            }
            opts.onLog?.(
                `[Realtime] user transcript (partial): ${next.slice(0, 160)}`,
            );
            voiceWakeSleep?.tryPhraseFromTranscript(next, false);
            return;
        }

        if (eventType !== "conversation.item.input_audio_transcription.completed") {
            return;
        }

        const transcript =
            extractUserTranscript(blob) || transcriptByItem.get(itemId) || "";
        transcriptByItem.delete(itemId);
        if (!transcript) {
            return;
        }
        lastCompletedUserTranscript = transcript;
        if (itemId !== "_default") {
            lastTranscriptItemId = itemId;
        }
        const completedItemId =
            itemId !== "_default" ? itemId : lastTranscriptItemId;
        const meta = voiceInputRecording ? getAudioMeta(completedItemId) : undefined;
        opts.onLog?.(
            `[Realtime] user transcript: ${transcript.slice(0, 160)}`,
            voiceInputRecording && completedItemId
                ? {
                      item_id: completedItemId,
                      audio_start_ms: meta?.audio_start_ms,
                      audio_end_ms: meta?.audio_end_ms,
                  }
                : undefined,
        );
        voiceWakeSleep?.tryPhraseFromTranscript(transcript, true);
    };

    const runVoiceToolOnce = async (
        fc: ExtractedFnCall,
        source: ToolCallSource,
    ) => {
        if (processedCalls.has(fc.call_id)) {
            return;
        }
        processedCalls.add(fc.call_id);
        opts.onLog?.(formatToolCallLog(fc, source));

        if (
            voiceWakeSleep?.state === "asleep" &&
            fc.name !== STOP_MOTION
        ) {
            await sleepMs(VOICE_ASLEEP_TOOL_DEFER_MS);
        }

        if (voiceWakeSleep?.shouldIgnoreErroneousToolAfterPhraseWake()) {
            const ignored: ExecuteToolResult = {
                ok: false,
                detail: "Ignored — wake phrase only (no movement).",
                ignored: true,
            };
            opts.onLog?.(
                `[Realtime] Tool result ${JSON.stringify(ignored)} (${fc.call_id})`,
            );
            if (dc.readyState === "open") {
                sendFnOutput(dc, fc.call_id, ignored);
            }
            return;
        }

        const asleep = voiceWakeSleep?.state === "asleep";
        if (asleep && fc.name !== STOP_MOTION) {
            const ignored: ExecuteToolResult = {
                ok: false,
                detail: `Voice asleep — say "${VOICE_WAKE_PHRASE_DISPLAY}" or "${VOICE_WAKE_PHRASE_ALT_DISPLAY}" to wake.`,
                ignored: true,
            };
            opts.onLog?.(
                `[Realtime] Tool result ${JSON.stringify(ignored)} (${fc.call_id})`,
            );
            if (dc.readyState === "open") {
                sendFnOutput(dc, fc.call_id, ignored);
            }
            return;
        }

        const result: ExecuteToolResult = !isVoiceToolName(fc.name)
            ? {
                ok: false,
                detail: `Unknown tool: ${fc.name}`,
                ignored: true,
            }
            : await voiceToolRunners[fc.name](opts.voiceProvider, fc);

        if (result.ok) {
            bumpVoiceCommandActivity();
        }

        opts.onLog?.(
            `[Realtime] Tool result ${JSON.stringify(result)} (${fc.call_id})`,
        );

        let parsedArgs: Record<string, unknown> = {};
        try {
            parsedArgs = JSON.parse(fc.arguments || "{}") as Record<string, unknown>;
        } catch {
            //
        }

        const toolItemId = voiceInputRecording
            ? lastTranscriptItemId || undefined
            : undefined;
        const toolMeta = getAudioMeta(toolItemId);
        emitVoiceInteraction({
            transcript: latestUserTranscriptForLog(),
            stt_model: "gpt-4o-transcribe",
            tool_name: fc.name,
            tool_args: parsedArgs,
            reasoning_model: "gpt-realtime-2.1",
            success: result.ok,
            detail: result.detail,
            listening_state: voiceWakeSleep?.state || "unknown",
            execution_mode: opts.voiceMoveExecutionMode || "button_provider",
            item_id: toolItemId,
            audio_start_ms: toolMeta?.audio_start_ms,
            audio_end_ms: toolMeta?.audio_end_ms,
        });

        if (dc.readyState === "open") {
            sendFnOutput(dc, fc.call_id, result);
        }
    };

    const handleVadSpeechEvents = (blob: Record<string, unknown>, eventType: string) => {
        if (!voiceInputRecording || !audioMetaByItem || !uplinkMarks) {
            return;
        }
        if (eventType === "input_audio_buffer.speech_started") {
            const itemId =
                typeof blob.item_id === "string" ? blob.item_id : "";
            if (!itemId) {
                return;
            }
            const audioStartMs =
                typeof blob.audio_start_ms === "number"
                    ? blob.audio_start_ms
                    : undefined;
            const prev = audioMetaByItem.get(itemId) ?? {};
            audioMetaByItem.set(itemId, {
                ...prev,
                ...(audioStartMs !== undefined
                    ? { audio_start_ms: audioStartMs }
                    : {}),
            });
            pruneAudioMetaIfNeeded();
            if (voiceInputRecording && micGate && !micGate.forceClosed) {
                const mark = micGate.markUplink(VOICE_CLIP_START_LOOKBACK_MS);
                if (mark) {
                    uplinkMarks.set(itemId, mark);
                }
            }
            return;
        }

        if (eventType !== "input_audio_buffer.speech_stopped") {
            return;
        }

        const itemId =
            typeof blob.item_id === "string" ? blob.item_id : "";
        if (!itemId) {
            return;
        }
        const audioEndMs =
            typeof blob.audio_end_ms === "number"
                ? blob.audio_end_ms
                : undefined;
        const prev = audioMetaByItem.get(itemId) ?? {};
        const meta = {
            ...prev,
            ...(audioEndMs !== undefined ? { audio_end_ms: audioEndMs } : {}),
        };
        audioMetaByItem.set(itemId, meta);

        if (!voiceInputRecording || !micGate || micGate.forceClosed) {
            uplinkMarks.delete(itemId);
            return;
        }

        const mark = uplinkMarks.get(itemId);
        uplinkMarks.delete(itemId);
        const floatSamples = mark
            ? micGate.copyUplinkSince(mark)
            : micGate.copyUplinkRecent(
                  Math.max(
                      VOICE_CLIP_START_LOOKBACK_MS,
                      meta.audio_end_ms !== undefined &&
                          meta.audio_start_ms !== undefined
                          ? meta.audio_end_ms -
                                meta.audio_start_ms +
                                VOICE_CLIP_START_LOOKBACK_MS
                          : 3000,
                  ),
              );

        if (
            floatSamples.length === 0 ||
            float32Rms(floatSamples) < VOICE_CLIP_SILENCE_RMS
        ) {
            return;
        }

        const pcm = downsampleFloat32ToInt16(
            floatSamples,
            micGate.sampleRate,
            VOICE_CLIP_SAMPLE_RATE,
        );
        if (pcm.length === 0) {
            return;
        }

        emitVoiceAudioClip({
            item_id: itemId,
            sampleRate: VOICE_CLIP_SAMPLE_RATE,
            pcm: pcm.buffer.slice(
                pcm.byteOffset,
                pcm.byteOffset + pcm.byteLength,
            ) as ArrayBuffer,
            audio_start_ms: meta.audio_start_ms,
            audio_end_ms: meta.audio_end_ms,
        });
    };

    const handleRealtimeDataMessage = async (blob: Record<string, unknown>) => {
        const eventType = String(blob.type ?? "");

        if (
            eventType === "input_audio_buffer.speech_started" ||
            eventType === "input_audio_buffer.speech_stopped"
        ) {
            if (voiceInputRecording) {
                handleVadSpeechEvents(blob, eventType);
            }
            return;
        }

        if (eventType.includes("input_audio_transcription")) {
            handleUserTranscription(blob, eventType);
            const transcript =
                extractUserTranscript(blob) ||
                transcriptByItem.get(
                    typeof blob.item_id === "string" ? blob.item_id : "_default",
                ) ||
                "";
            if (
                eventType ===
                "conversation.item.input_audio_transcription.completed" &&
                transcript
            ) {
                // ── Interrupt policy: intentional stop only ───────────────────────────────────
                // Motion continues through non-command speech and VAD speech_started.
                // Local stop for short transcripts matching VOICE_STOP_KEYWORDS — both
                // asleep and awake (safety). Otherwise wait for stop_motion or a
                // superseding movement tool.
                const words = transcript
                    .trim()
                    .toLowerCase()
                    .split(/\s+/)
                    .map((w) => w.replace(/[^a-z]/g, ""))
                    .filter(Boolean);
                if (
                    words.length <= 3 &&
                    words.some((w) => VOICE_STOP_KEYWORDS.has(w.replace(/[^a-z]/g, "")))
                ) {
                    opts.onLog?.(
                        `[Realtime] Fast-path stop triggered by transcript: "${transcript.trim()}"`,
                    );
                    executeStopMotionOnProvider(opts.voiceProvider, {
                        cancelAutoNav: opts.onCancelAutoNavOnStop,
                    });
                }
            }
            return;
        }

        /** Streamed tool args (`response.function_call_arguments.delta`), finish on `.done`. */
        if (blob.type === "response.function_call_arguments.delta") {
            const cid =
                typeof blob.call_id === "string" ? blob.call_id : "";
            if (!cid) {
                return;
            }
            const delta =
                typeof blob.delta === "string" ? blob.delta : "";
            fcArgFragments.set(cid, (fcArgFragments.get(cid) ?? "") + delta);
            return;
        }

        if (blob.type === "response.function_call_arguments.done") {
            const cid =
                typeof blob.call_id === "string" ? blob.call_id : "";
            const fname =
                typeof blob.name === "string" ? blob.name : "";

            const fromDone =
                typeof blob.arguments === "string"
                    ? blob.arguments.trim()
                    : "";
            const buffered = (fcArgFragments.get(cid) ?? "").trim();
            fcArgFragments.delete(cid);

            const argStr = resolveStreamedArgString(fromDone, buffered);

            if (!cid || !isVoiceToolName(fname)) {
                return;
            }

            if (isPlaceholderArgs(argStr)) {
                if (NO_ARG_VOICE_TOOLS.has(fname)) {
                    await runVoiceToolOnce(
                        {
                            call_id: cid,
                            name: fname,
                            arguments: "{}",
                        },
                        "function_call_arguments.done",
                    );
                    return;
                }
                if (processedCalls.has(cid)) {
                    return;
                }
                processedCalls.add(cid);
                const dead: ExecuteToolResult = {
                    ok: false,
                    detail:
                        "Empty or interrupted voice tool arguments (Realtime .done emitted before streaming finished).",
                    ignored: true,
                };
                opts.onLog?.(
                    `[Realtime] Tool result ${JSON.stringify(dead)} (${cid})`,
                );
                if (dc.readyState === "open") {
                    sendFnOutput(dc, cid, dead);
                }
                return;
            }

            await runVoiceToolOnce(
                {
                    call_id: cid,
                    name: fname,
                    arguments: argStr,
                },
                "function_call_arguments.done",
            );
            return;
        }

        /** Rare: nested `function_call` item with complete args on `response.output_item.done` etc. */
        if (!FALLBACK_FN_CALL_EVENT_TYPES.has(eventType)) {
            return;
        }
        const calls = accumulateFunctionCalls([blob]);
        for (const fc of calls) {
            await runVoiceToolOnce(fc, "accumulateFunctionCalls");
        }
    };

    dc.addEventListener("message", async (evt) => {
        try {
            const rawTxt = evt.data?.toString();
            if (!rawTxt) {
                return;
            }
            const blob = JSON.parse(rawTxt) as Record<string, unknown>;

            opts.onLog?.(`[Realtime] ${String(blob.type)}`);

            await handleRealtimeDataMessage(blob);
        } catch (e) {
            opts.onLog?.(`[Realtime] parse/channel error ${String(e)}`);
        }
    });

    dc.addEventListener("open", () => {
        opts.onStatus?.(
            `Data channel ready — say ${VOICE_WAKE_PHRASE_DISPLAY} or ${VOICE_WAKE_PHRASE_ALT_DISPLAY} to wake`,
        );
    });

    const offer = await pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: false,
    });
    await pc.setLocalDescription(offer);

    const sdpResp = await fetch(
        `${realtimeHost()}${OAI_REALTIME_AUDIO_PATH}`,
        {
            method: "POST",
            body: pc.localDescription?.sdp ?? offer.sdp,
            headers: {
                Authorization: `Bearer ${ephemeralKey}`,
                "Content-Type": "application/sdp",
            },
        },
    );

    if (!sdpResp.ok) {
        const errTxt = await sdpResp.text();
        sessionDisposed = true;
        document.removeEventListener("visibilitychange", onVisibilityForMic);
        window.removeEventListener("pageshow", onPageShowForMic);
        voiceWakeSleep?.stop();
        voiceWakeSleep = undefined;
        micGate?.stop();
        inputStream.getTracks().forEach((t) => {
            t.stop();
        });
        pc.close();
        throw new Error(
            `Realtime WebRTC SDP failed HTTP ${sdpResp.status}: ${errTxt.slice(0, 512)}`,
        );
    }

    const answer = {
        type: "answer" as const,
        sdp: await sdpResp.text(),
    };
    await pc.setRemoteDescription(answer);

    opts.onStatus?.("Connected (Realtime)");

    async function disconnect() {
        sessionDisposed = true;
        document.removeEventListener("visibilitychange", onVisibilityForMic);
        window.removeEventListener("pageshow", onPageShowForMic);
        if (recoverMicInFlight) {
            await recoverMicInFlight.catch(() => undefined);
        }
        voiceWakeSleep?.stop();
        voiceWakeSleep = undefined;
        micGate?.stop();
        micGate?.transmitStream.getTracks().forEach((t) => {
            t.stop();
        });
        micGate = undefined;
        setVoiceMoveExecutionContext(undefined);
        clearLastVoiceBaseMove();
        dc.close();
        inputStream.getTracks().forEach((t) => {
            t.stop();
        });
        syncMicCaptureFromInputStream();
        pc.close();
        opts.onStatus?.("Disconnected");
    }

    return {
        disconnect,
        wake: () => voiceWakeSleep?.wake(),
        sleep: () => voiceWakeSleep?.sleep("phrase"),
        setMicMuted: (muted: boolean) => {
            micMutedIntent = muted;
            micGate?.setForceClosed(muted);
        },
        recoverMic: (recoverOpts) => recoverMicAfterForeground(recoverOpts),
    };
}
