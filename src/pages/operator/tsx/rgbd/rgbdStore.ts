/**
 * The 3D view's data: the head cameras' point clouds, the robot's model, and its joints.
 *
 * Clouds arrive as interleaved parts (see stretch4_web_teleop_server/rgbd.py); the newest
 * of each part is kept, so a lost message only thins the view. The robot streams only
 * while at least one 3D view is on screen: views register with useRgbdStream(). A moment
 * after the last one goes, the robot stops computing clouds and the clouds here are
 * dropped.
 */

import React from "react";
import type {
    RgbdCloudMessage,
    RobotModelMessage,
    RobotPose,
} from "shared/util";

export interface CloudPart {
    /** x, y, z in metres, base_footprint. */
    positions: Float32Array;
    /** r, g, b, 0-255. */
    colors: Uint8Array;
    receivedAt: number;
}

export interface RgbdSender {
    setStream: (enabled: boolean) => void;
    getModel: () => void;
}

type Listener = () => void;

let sender: RgbdSender | null = null;
const parts = new Map<string, CloudPart>();
let cloudRevision = 0;
let model: RobotModelMessage | undefined;
let pose: RobotPose = {};
let poseRevision = 0;
let viewers = 0;
let stopTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<Listener>();
/**
 * How long the stream outlives the last view: swapping the 3D view between a
 * picture-in-picture and the main view, or toggling it back, does not restart it.
 */
const STOP_GRACE_MS = 2000;

function notify() {
    listeners.forEach((listener) => listener());
}

function decode(text: string): Uint8Array {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

/** Connect to the robot; null when it goes away. Resumes streaming if views are open. */
export function configureRgbdSender(next: RgbdSender | null) {
    sender = next;
    if (sender && viewers > 0) {
        sender.setStream(true);
        if (!model || model.error) sender.getModel();
    }
}

export function handleRgbdCloud(message: RgbdCloudMessage) {
    // Still in flight when the stream stopped.
    if (viewers === 0 && stopTimer === undefined) return;
    const count = message.count;
    if (!count) {
        parts.delete(`${message.camera}:${message.part}`);
    } else {
        const mm = new Int16Array(decode(message.points).buffer, 0, count * 3);
        const positions = new Float32Array(count * 3);
        for (let i = 0; i < mm.length; i++) positions[i] = mm[i] / 1000;
        parts.set(`${message.camera}:${message.part}`, {
            positions,
            colors: decode(message.colors).subarray(0, count * 3),
            receivedAt: Date.now(),
        });
    }
    // Parts beyond what the robot sends now are stale.
    for (const key of parts.keys()) {
        const [camera, part] = key.split(":");
        if (camera === message.camera && Number(part) >= message.parts) {
            parts.delete(key);
        }
    }
    cloudRevision += 1;
    notify();
}

export function handleRobotModel(message: RobotModelMessage) {
    model = message;
    notify();
}

export function setRobotPose(next: RobotPose) {
    pose = next;
    poseRevision += 1;
    notify();
}

export function getCloudParts(): ReadonlyMap<string, CloudPart> {
    return parts;
}

export function getRobotModel(): RobotModelMessage | undefined {
    return model;
}

export function getRobotPose(): RobotPose {
    return pose;
}

export interface RgbdSnapshot {
    cloudRevision: number;
    poseRevision: number;
    hasModel: boolean;
    modelError?: string;
}

let snapshot: RgbdSnapshot = {
    cloudRevision: 0,
    poseRevision: 0,
    hasModel: false,
};

function getSnapshot(): RgbdSnapshot {
    if (
        snapshot.cloudRevision !== cloudRevision ||
        snapshot.poseRevision !== poseRevision ||
        snapshot.hasModel !== Boolean(model?.links) ||
        snapshot.modelError !== model?.error
    ) {
        snapshot = {
            cloudRevision,
            poseRevision,
            hasModel: Boolean(model?.links),
            modelError: model?.error,
        };
    }
    return snapshot;
}

export function subscribeRgbd(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function useRgbd(): RgbdSnapshot {
    return React.useSyncExternalStore(subscribeRgbd, getSnapshot, getSnapshot);
}

function addViewer() {
    viewers += 1;
    if (viewers !== 1) return;
    if (stopTimer !== undefined) {
        // Still streaming.
        clearTimeout(stopTimer);
        stopTimer = undefined;
    } else {
        sender?.setStream(true);
    }
    if (!model || model.error) sender?.getModel();
}

function removeViewer() {
    viewers -= 1;
    if (viewers !== 0) return;
    if (stopTimer !== undefined) clearTimeout(stopTimer);
    stopTimer = setTimeout(() => {
        stopTimer = undefined;
        if (viewers !== 0) return;
        sender?.setStream(false);
        // Free the clouds: by the next view they would be stale anyway.
        if (parts.size > 0) {
            parts.clear();
            cloudRevision += 1;
            notify();
        }
    }, STOP_GRACE_MS);
}

/**
 * Keep the robot streaming clouds while this component is mounted and `active`.
 */
export function useRgbdStream(active: boolean) {
    React.useEffect(() => {
        if (!active) return;
        addViewer();
        return removeViewer;
    }, [active]);
}
