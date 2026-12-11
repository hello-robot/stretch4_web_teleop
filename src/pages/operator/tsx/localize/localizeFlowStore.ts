/**
 * Guided localization flow: auto → ArUco tag (if set up) → manual placement, then the
 * localization check's verdict on the new pose.
 */
import { useSyncExternalStore } from "react";
import { ActionState, LocalizationStatus } from "shared/util";
import { mapFunctionProvider } from "operator/tsx/index";
import { MapFunction } from "../layout_components/AutoNav";

type LocalizeMethod = "auto" | "aruco" | "manual";

export type LocalizeStep =
    | { kind: "idle" }
    /** Global localization is searching the map. */
    | { kind: "auto" }
    /** Asking the operator to face the ArUco tag; `detecting` while the seed call runs. */
    | { kind: "aruco"; note?: string; detecting: boolean }
    /** The operator places Stretch on the map. */
    | { kind: "manual"; note?: string }
    /** A pose was set; waiting for the localization check. */
    | { kind: "checking"; method: LocalizeMethod }
    /** The check's verdict. "good" closes on its own; "unsure" waits, with a note why. */
    | { kind: "confirm"; method: LocalizeMethod; verdict: "good" }
    | {
          kind: "confirm";
          method: LocalizeMethod;
          verdict: "unsure";
          note: string;
      }
    /** Something is wrong with the setup (no map, no scan, service missing). */
    | { kind: "error"; text: string };

interface LocalizeFlowSnapshot {
    step: LocalizeStep;
    /** The robot has ArUco localization set up (aruco_localization feature flag). */
    arucoAvailable: boolean;
}

/** Global search normally takes ~1 s; this only catches a missing reply. */
const AUTO_TIMEOUT_MS = 30000;
const ARUCO_TIMEOUT_MS = 15000;
/** Upper bound for the check after a new pose (AMCL wait plus scoring). */
const CHECK_TIMEOUT_MS = 6000;
/** How long a confident result stays on screen (with "Fix it") before the panel closes. */
export const AUTO_CONTINUE_MS = 3000;
/** Auto results with a smaller lead ask the operator to confirm: another spot looks similar. */
const CLEAR_LEAD = 0.2;

let snapshot: LocalizeFlowSnapshot = { step: { kind: "idle" }, arucoAvailable: false };
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
/** Check results are numbered; only those after the latest pose request count. */
let statusSeq = 0;
let poseRequestedSeq = 0;
/** Whether the auto result had a clear lead over the runner-up (see CLEAR_LEAD). */
let autoLeadClear = true;
/** Latest check result (it can arrive before the auto reply). */
let lastStatus: { status: LocalizationStatus; seq: number } | undefined;

function emit() {
    listeners.forEach((listener) => listener());
}

function setStep(step: LocalizeStep) {
    clearTimer();
    snapshot = { ...snapshot, step };
    emit();
}

function clearTimer() {
    if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
    }
}

function startTimer(ms: number, onTimeout: () => void) {
    clearTimer();
    timer = setTimeout(() => {
        timer = undefined;
        onTimeout();
    }, ms);
}

function callMap(fn: MapFunction) {
    const call = mapFunctionProvider?.provideFunctions(fn) as (() => void) | undefined;
    call?.();
}

/** After auto fails: the tag if this robot has one, otherwise manual placement. */
function fallBack(note: string) {
    if (snapshot.arucoAvailable) {
        setStep({ kind: "aruco", note, detecting: false });
    } else {
        setStep({ kind: "manual", note });
    }
}

function startChecking(method: LocalizeMethod) {
    setStep({ kind: "checking", method });
    if (lastStatus && isFreshCheck(lastStatus.status, lastStatus.seq)) {
        resolveCheck(lastStatus.status);
        return;
    }
    startTimer(CHECK_TIMEOUT_MS, () =>
        setStep({
            kind: "confirm",
            method,
            verdict: "unsure",
            note: "Couldn't check the match automatically. Compare the map with the camera view.",
        }),
    );
}

function isFreshCheck(status: LocalizationStatus, seq: number) {
    return status.trigger === "initialpose" && seq > poseRequestedSeq;
}

function resolveCheck(status: LocalizationStatus) {
    const step = snapshot.step;
    if (step.kind !== "checking") return;
    const { method } = step;

    if (status.verdict === "bad") {
        const note = "Stretch's scan doesn't match the map at that spot.";
        if (method === "auto") fallBack(note);
        else if (method === "aruco") setStep({ kind: "manual", note });
        else setStep({ kind: "manual", note: `${note} Try placing it again.` });
        return;
    }
    if (status.verdict === "good" && (method !== "auto" || autoLeadClear)) {
        setStep({
            kind: "confirm",
            method,
            verdict: "good",
        });
        startTimer(AUTO_CONTINUE_MS, () => setStep({ kind: "idle" }));
        return;
    }
    setStep({
        kind: "confirm",
        method,
        verdict: "unsure",
        note:
            status.verdict === "good"
                ? "Another spot on the map looks similar. Check the camera view."
                : status.verdict === "unknown"
                  ? "Couldn't check the match. Compare the map with the camera view."
                  : "Not sure this is right. Check the camera view.",
    });
}

/** Parse "lead=0.38" / "lead=none" from the localize reply; none = no similar spot found. */
function parseLeadClear(message: string): boolean {
    const match = message.match(/lead=([0-9.]+|none)/);
    if (!match || match[1] === "none") return true;
    return parseFloat(match[1]) >= CLEAR_LEAD;
}

export const localizeFlow = {
    /** Begin at step 1 (auto). Also used by "Try auto again". */
    start() {
        poseRequestedSeq = statusSeq;
        setStep({ kind: "auto" });
        startTimer(AUTO_TIMEOUT_MS, () =>
            fallBack("Finding Stretch automatically took too long."),
        );
        callMap(MapFunction.GlobalLocalize);
    },

    /** Reply from /static_global_localization/localize. */
    onAutoResult(state: ActionState) {
        if (snapshot.step.kind !== "auto") return; // cancelled or timed out meanwhile
        const message = state.state ?? "";
        if (state.alert_type === "success") {
            autoLeadClear = parseLeadClear(message);
            startChecking("auto");
            return;
        }
        if (message.startsWith("NOT_ACCEPTED")) {
            fallBack(
                message.includes("ambiguous")
                    ? "Several spots on the map look alike."
                    : "Couldn't find a convincing match on the map.",
            );
            return;
        }
        if (message.startsWith("FAILED")) {
            fallBack("Couldn't find Stretch on the map.");
            return;
        }
        if (message.startsWith("NO_DATA")) {
            setStep({
                kind: "error",
                text: message.includes("map")
                    ? "No map loaded. Is navigation running with a saved map?"
                    : "No lidar scan yet. Wait a moment and try again.",
            });
            return;
        }
        if (message.startsWith("UNAVAILABLE")) {
            setStep({
                kind: "error",
                text: "Auto-localize isn't running. Is navigation running with a saved map?",
            });
            return;
        }
        setStep({ kind: "error", text: `Auto-localize failed: ${message}` });
    },

    /** Step 2: the operator faces the tag and asks to detect it. */
    detectTag() {
        if (snapshot.step.kind !== "aruco") return;
        poseRequestedSeq = statusSeq;
        setStep({ kind: "aruco", detecting: true });
        startTimer(ARUCO_TIMEOUT_MS, () =>
            setStep({
                kind: "aruco",
                detecting: false,
                note: "No answer from tag localization.",
            }),
        );
        callMap(MapFunction.SeedLocalization);
    },

    /** Reply from the ArUco seed service. */
    onArucoResult(state: ActionState) {
        const step = snapshot.step;
        if (step.kind !== "aruco" || !step.detecting) return;
        if (state.alert_type === "success") {
            startChecking("aruco");
            return;
        }
        setStep({
            kind: "aruco",
            detecting: false,
            note: "Tag not found. Turn Stretch so its camera faces the tag, then try again.",
        });
    },

    /** Go straight to manual placement (also "Fix it" and "Skip"). */
    placeManually(note?: string) {
        setStep({ kind: "manual", note });
    },

    /** Call just before the manually placed pose is published to /initialpose. */
    manualPlaced() {
        poseRequestedSeq = statusSeq;
        startChecking("manual");
    },

    /** The operator accepts a doubtful result. */
    confirm() {
        setStep({ kind: "idle" });
    },

    cancel() {
        if (snapshot.step.kind !== "idle") setStep({ kind: "idle" });
    },

    /** A /localization/status result from the robot. */
    onStatus(status: LocalizationStatus) {
        statusSeq += 1;
        lastStatus = { status, seq: statusSeq };
        if (snapshot.step.kind === "checking" && isFreshCheck(status, statusSeq)) {
            resolveCheck(status);
        }
    },

    setArucoAvailable(available: boolean) {
        if (snapshot.arucoAvailable === available) return;
        snapshot = { ...snapshot, arucoAvailable: available };
        emit();
    },

    isActive() {
        return snapshot.step.kind !== "idle";
    },
};

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function getSnapshot() {
    return snapshot;
}

export function useLocalizeFlow(): LocalizeFlowSnapshot {
    return useSyncExternalStore(subscribe, getSnapshot);
}
