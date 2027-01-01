/**
 * The AI view's state: whether the robot has stretch4_harness, and the conversation
 * with its cloud model, built from the harnessEvent messages the robot relays.
 *
 * Module state, so the conversation survives switching views; the text of it is also
 * kept in sessionStorage so it survives a reload (thumbnails are not).
 */

import React from "react";
import type {
    HarnessCapabilityMessage,
    HarnessEventMessage,
} from "shared/util";

export type HarnessFeedItem =
    | { kind: "user"; key: string; taskId: string; text: string; at: number }
    | { kind: "reasoning"; key: string; taskId: string; text: string }
    | {
          kind: "tool";
          key: string;
          taskId: string;
          tool: string;
          summary: string;
          status: "running" | "ok" | "error";
          elapsedS?: number;
      }
    | {
          kind: "image";
          key: string;
          taskId: string;
          camera: string;
          src?: string;
      }
    | {
          kind: "answer";
          key: string;
          taskId: string;
          ok: boolean;
          text: string;
          stopped: boolean;
          costUsd?: number;
      }
    | { kind: "notice"; key: string; tone: "info" | "error"; text: string };

/** What the operator is waiting on. */
export type HarnessPhase =
    | "idle"
    /** Sent; the robot is starting the harness. */
    | "starting"
    /** The model is thinking. */
    | "thinking"
    /** A tool (usually a motion) is running. */
    | "acting"
    /** Stop was pressed; waiting for the task to end. */
    | "stopping";

export interface HarnessSnapshot {
    capability?: HarnessCapabilityMessage;
    feed: HarnessFeedItem[];
    runningTaskId?: string;
    phase: HarnessPhase;
    /** The tool the model is running now, for the status line. */
    activeTool?: string;
}

export interface HarnessSender {
    run: (id: string, text: string) => void;
    stop: () => void;
    reset: () => void;
}

const STORAGE_KEY = "stretch4.harness.feed.v1";
/** Holds one long task: mapping a home was ~200 tool calls, plus the frames the model
 * looked at and its thoughts. Past it, progress items are dropped first, so requests
 * and answers stay. */
const MAX_FEED_ITEMS = 400;
const MAX_IMAGES_WITH_DATA = 12;

let sender: HarnessSender | null = null;
let snapshot: HarnessSnapshot = { feed: loadFeed(), phase: "idle" };
const listeners = new Set<() => void>();
let keyCounter = 0;

function nextKey(): string {
    keyCounter += 1;
    return `${Date.now().toString(36)}-${keyCounter}`;
}

function loadFeed(): HarnessFeedItem[] {
    try {
        const raw = window.sessionStorage.getItem(STORAGE_KEY);
        const feed = raw ? (JSON.parse(raw) as HarnessFeedItem[]) : [];
        // Anything in flight when the page went away is over as far as this page knows.
        return Array.isArray(feed)
            ? feed.map((item) =>
                  item.kind === "tool" && item.status === "running"
                      ? { ...item, status: "error" as const }
                      : item
              )
            : [];
    } catch {
        return [];
    }
}

function saveFeed(feed: HarnessFeedItem[]) {
    try {
        const text = feed.map((item) =>
            item.kind === "image" ? { ...item, src: undefined } : item
        );
        window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(text));
    } catch {
        // Storage full or unavailable: the conversation just won't survive a reload.
    }
}

function set(next: Partial<HarnessSnapshot>) {
    snapshot = { ...snapshot, ...next };
    if (next.feed) saveFeed(snapshot.feed);
    listeners.forEach((listener) => listener());
}

/** What the operator said and was told; kept when the feed is trimmed. */
function isConversation(item: HarnessFeedItem): boolean {
    return item.kind === "user" || item.kind === "answer";
}

function append(...items: HarnessFeedItem[]): HarnessFeedItem[] {
    let feed = [...snapshot.feed, ...items];
    let excess = feed.length - MAX_FEED_ITEMS;
    if (excess > 0) {
        // Oldest progress first, so a long task cannot push its own request out.
        feed = feed.filter((item) => {
            if (excess > 0 && !isConversation(item)) {
                excess -= 1;
                return false;
            }
            return true;
        });
        if (excess > 0) feed = feed.slice(excess);
    }
    // Keep only the latest thumbnails in memory.
    let images = 0;
    for (let i = feed.length - 1; i >= 0; i--) {
        const item = feed[i];
        if (item.kind === "image" && item.src) {
            images += 1;
            if (images > MAX_IMAGES_WITH_DATA)
                feed[i] = { ...item, src: undefined };
        }
    }
    return feed;
}

export function subscribeHarness(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function getHarnessSnapshot(): HarnessSnapshot {
    return snapshot;
}

export function useHarness(): HarnessSnapshot {
    return React.useSyncExternalStore(
        subscribeHarness,
        getHarnessSnapshot,
        getHarnessSnapshot
    );
}

/** True when the robot reported a usable harness. */
export function useHarnessAvailable(): boolean {
    return Boolean(useHarness().capability?.available);
}

/** Connect the store to the robot; null when the robot goes away. */
export function configureHarnessSender(next: HarnessSender | null) {
    sender = next;
}

// ------------------------------------------------------------------ robot input

export function handleHarnessCapability(message: HarnessCapabilityMessage) {
    const next: Partial<HarnessSnapshot> = { capability: message };
    // The robot is the authority on whether a task is running, e.g. after a reload.
    if (
        message.state !== "running" &&
        snapshot.runningTaskId &&
        snapshot.phase !== "starting"
    ) {
        next.runningTaskId = undefined;
        next.phase = "idle";
        next.activeTool = undefined;
    }
    if (message.state === "starting" && snapshot.runningTaskId)
        next.phase = "starting";
    set(next);
}

export function handleHarnessEvent(message: HarnessEventMessage) {
    const taskId = message.id ?? "";
    switch (message.event) {
        case "ready":
            if (snapshot.phase === "starting") set({ phase: "thinking" });
            return;
        case "started":
            set({ runningTaskId: taskId, phase: "thinking" });
            return;
        case "reasoning":
            if (!message.text) return;
            set({
                feed: append({
                    kind: "reasoning",
                    key: nextKey(),
                    taskId,
                    text: message.text,
                }),
            });
            return;
        case "tool_call": {
            const tool = message.tool ?? "tool";
            set({
                phase: snapshot.phase === "stopping" ? "stopping" : "acting",
                activeTool: tool,
                feed: append({
                    kind: "tool",
                    key: nextKey(),
                    taskId,
                    tool,
                    summary: describeTool(tool, message.args ?? {}),
                    status: "running",
                }),
            });
            return;
        }
        case "tool_result": {
            const feed = [...snapshot.feed];
            for (let i = feed.length - 1; i >= 0; i--) {
                const item = feed[i];
                if (
                    item.kind === "tool" &&
                    item.status === "running" &&
                    item.taskId === taskId &&
                    item.tool === message.tool
                ) {
                    feed[i] = {
                        ...item,
                        status: message.is_error ? "error" : "ok",
                        elapsedS: message.elapsed_s,
                    };
                    break;
                }
            }
            set({
                feed,
                activeTool: undefined,
                phase: snapshot.phase === "stopping" ? "stopping" : "thinking",
            });
            return;
        }
        case "image":
            set({
                feed: append({
                    kind: "image",
                    key: nextKey(),
                    taskId,
                    camera: message.camera ?? "",
                    src: message.jpeg
                        ? `data:image/jpeg;base64,${message.jpeg}`
                        : undefined,
                }),
            });
            return;
        case "done": {
            const stopped = Boolean(message.stopped);
            const text =
                message.answer ||
                (stopped
                    ? "Stopped."
                    : message.error ||
                      (message.ok ? "Done." : "The task failed."));
            // Tools that never reported back did not finish.
            const feed = snapshot.feed.map((item) =>
                item.kind === "tool" &&
                item.status === "running" &&
                item.taskId === taskId
                    ? { ...item, status: "error" as const }
                    : item
            );
            snapshot = { ...snapshot, feed };
            set({
                runningTaskId: undefined,
                phase: "idle",
                activeTool: undefined,
                feed: append({
                    kind: "answer",
                    key: nextKey(),
                    taskId,
                    ok: Boolean(message.ok),
                    text,
                    stopped,
                    costUsd: message.cost_usd,
                }),
            });
            return;
        }
        case "reset":
            set({
                feed: append({
                    kind: "notice",
                    key: nextKey(),
                    tone: "info",
                    text: "New conversation. The model has forgotten earlier tasks.",
                }),
            });
            return;
        case "error": {
            const next: Partial<HarnessSnapshot> = {
                feed: append({
                    kind: "notice",
                    key: nextKey(),
                    tone: "error",
                    text: message.message || "The harness reported an error.",
                }),
            };
            if (!taskId || taskId === snapshot.runningTaskId) {
                next.runningTaskId = undefined;
                next.phase = "idle";
                next.activeTool = undefined;
            }
            set(next);
            return;
        }
    }
}

// ----------------------------------------------------------------- user actions

/**
 * Give the harness a task.
 *
 * Returns:
 *     False if it was not sent: empty, a task is running, or no robot.
 */
export function sendHarnessTask(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || !sender || snapshot.runningTaskId) return false;
    const taskId = `task-${nextKey()}`;
    set({
        runningTaskId: taskId,
        phase: snapshot.capability?.state === "ready" ? "thinking" : "starting",
        feed: append({
            kind: "user",
            key: nextKey(),
            taskId,
            text: trimmed,
            at: Date.now(),
        }),
    });
    sender.run(taskId, trimmed);
    return true;
}

/** Stop the running task and halt the robot. Harmless when nothing runs. */
export function stopHarnessTask() {
    sender?.stop();
    if (snapshot.runningTaskId) set({ phase: "stopping" });
}

export function resetHarnessConversation() {
    if (snapshot.runningTaskId) sender?.stop();
    sender?.reset();
    set({
        feed: [],
        runningTaskId: undefined,
        phase: "idle",
        activeTool: undefined,
    });
}

// ---------------------------------------------------------------- presentation

function num(value: unknown, digits = 2): string | undefined {
    return typeof value === "number" && Number.isFinite(value)
        ? value.toFixed(digits)
        : undefined;
}

const CAMERA_NAMES: Record<string, string> = {
    head: "head",
    center: "head",
    head_left: "left head",
    head_right: "right head",
    gripper: "gripper",
};

/** Camera name as the operator knows it. */
export function cameraName(camera: string): string {
    return CAMERA_NAMES[camera] ?? camera.replace(/_/g, " ");
}

/**
 * One line saying what a harness tool call does, in the operator's words.
 *
 * Args:
 *     tool: The MCP tool, without its mcp__robot__ prefix.
 *     args: Its arguments.
 */
export function describeTool(
    tool: string,
    args: Record<string, unknown>
): string {
    switch (tool) {
        case "status":
            return "Check the robot's status";
        case "look": {
            const camera = cameraName(String(args.camera ?? "head"));
            return args.x !== undefined
                ? `Look at a point in the ${camera} camera`
                : `Look through the ${camera} camera`;
        }
        case "drive": {
            const m = num(args.metres ?? args.meters ?? args.distance);
            return m
                ? `Drive ${Number(m) < 0 ? "back" : "forward"} ${Math.abs(Number(m)).toFixed(2)} m`
                : "Drive";
        }
        case "strafe": {
            const m = num(args.metres ?? args.meters ?? args.distance);
            return m
                ? `Strafe ${Number(m) < 0 ? "right" : "left"} ${Math.abs(Number(m)).toFixed(2)} m`
                : "Strafe";
        }
        case "turn": {
            const d = num(args.degrees, 0);
            return d
                ? `Turn ${Number(d) < 0 ? "right" : "left"} ${Math.abs(Number(d))}°`
                : "Turn";
        }
        case "move_joints": {
            const joints =
                args.joints && typeof args.joints === "object"
                    ? Object.keys(args.joints as object)
                    : [];
            return joints.length
                ? `Move ${joints.map((j) => j.replace(/_/g, " ")).join(", ")}`
                : "Move joints";
        }
        case "gripper": {
            const pose = args.pose ?? args.action ?? args.state;
            return pose ? `Gripper: ${String(pose)}` : "Move the gripper";
        }
        case "move_tool_to":
        case "move_tool_by":
            return "Move the gripper in space";
        case "stow":
            return "Stow the arm";
        case "home":
            return "Home the robot";
        case "stop":
            return "Stop all motion";
        case "dock":
            return "Dock";
        case "undock":
            return "Undock";
        case "nav_goto":
            return "Navigate on the map";
        case "lidar_clearance":
            return "Check clearance with the lidar";
        case "map_pose":
            return "Find where it is on the map";
        case "measure_pixel":
            return "Measure a distance in the camera";
        case "skill":
            return args.name
                ? `Read the “${String(args.name)}” skill`
                : "Read a skill";
        case "remember":
            return "Save a note to memory";
        default:
            return tool.replace(/_/g, " ");
    }
}
