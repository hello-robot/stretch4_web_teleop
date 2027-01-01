/**
 * Which robot cameras the operator shows now. The robot sends video only for those: a
 * camera no view shows is paused a moment after the last one goes (see
 * stretch4_web_teleop_server/media.py), so the robot neither reads, converts nor
 * encodes its frames. Camera views register with useVideoViewer().
 */

import React from "react";

export type VideoStreamName = "overhead" | "gripper";

export interface VideoSender {
    setPaused: (stream: VideoStreamName, paused: boolean) => void;
}

const STREAMS: VideoStreamName[] = ["overhead", "gripper"];
/**
 * How long a camera keeps streaming after its last view goes: moving it between the
 * main view and a picture-in-picture, or hiding and showing it, does not pause it.
 */
const PAUSE_GRACE_MS = 2000;

let sender: VideoSender | null = null;
const viewers: Record<VideoStreamName, number> = { overhead: 0, gripper: 0 };
/** What the robot was last told; it starts each connection with both playing. */
const paused: Record<VideoStreamName, boolean> = {
    overhead: false,
    gripper: false,
};
const timers: Partial<Record<VideoStreamName, ReturnType<typeof setTimeout>>> =
    {};

function send(stream: VideoStreamName, pause: boolean) {
    if (paused[stream] === pause) return;
    paused[stream] = pause;
    sender?.setPaused(stream, pause);
}

function sync(stream: VideoStreamName) {
    const timer = timers[stream];
    if (timer !== undefined) {
        clearTimeout(timer);
        delete timers[stream];
    }
    if (viewers[stream] > 0) {
        send(stream, false);
        return;
    }
    if (paused[stream]) return;
    timers[stream] = setTimeout(() => {
        delete timers[stream];
        if (viewers[stream] === 0) send(stream, true);
    }, PAUSE_GRACE_MS);
}

/** Connect to the robot; null when it goes away. */
export function configureVideoSender(next: VideoSender | null) {
    sender = next;
    // A new connection plays everything until told otherwise.
    STREAMS.forEach((stream) => {
        paused[stream] = false;
        if (next) sync(stream);
    });
}

/** Keep `stream` playing while this component is mounted and `active`. */
export function useVideoViewer(stream: VideoStreamName, active: boolean) {
    React.useEffect(() => {
        if (!active) return;
        viewers[stream] += 1;
        sync(stream);
        return () => {
            viewers[stream] -= 1;
            sync(stream);
        };
    }, [stream, active]);
}
