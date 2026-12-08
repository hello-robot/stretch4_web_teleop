import React from "react";
import { className, RemoteStream } from "shared/util";
import { CameraViewId } from "../utils/component_definitions";
import {
    remoteStreamRevision,
    subscribeRemoteStreams,
} from "../remoteStreamStore";
import "operator/css/SimpleCameraView.css";

/**
 * Displays a video stream with an optional button pad overlay
 *
 * @param props properties
 */
export const SimpleCameraView = (props: {
    id: CameraViewId;
    remoteStreams: Map<string, RemoteStream>;
    isCameraVeilVisible: boolean;
}) => {
    // Reference to the video element
    const videoRef = React.useRef<HTMLVideoElement>(null);
    const playAttemptRef = React.useRef(0);
    const [needsTapToPlay, needsTapToPlaySet] = React.useState(false);
    const streamRevision = React.useSyncExternalStore(
        subscribeRemoteStreams,
        remoteStreamRevision,
        remoteStreamRevision,
    );
    // Get the stream to display inside the video
    const stream: MediaStream = getStream(props.id, props.remoteStreams);
    // Reference to the div immediately around the video element
    const videoAreaRef = React.useRef<HTMLDivElement>(null);
    // Boolean representing if the video stream needs to be constrained by height
    // (constrained by width otherwise)
    const [constrainedHeight, setConstrainedHeight] =
        React.useState<boolean>(false);

    // Attempt playback. iOS Safari and Chrome disagree on when muted autoplay is
    // allowed, so a NotAllowedError surfaces a "tap to play" overlay instead of
    // just showing a black screen with a big 'ole play button.
    const attemptPlay = React.useCallback(() => {
        const video = videoRef.current;
        if (!video) return;

        const attempt = ++playAttemptRef.current;
        video.muted = true;
        video.playsInline = true;

        video.play().then(
            () => {
                if (attempt === playAttemptRef.current) {
                    needsTapToPlaySet(false);
                }
            },
            (error: unknown) => {
                if (attempt !== playAttemptRef.current) return; // superseded by newer srcObject
                const err = error as DOMException | undefined;
                // NotAllowedError = autoplay blocked; AbortError = interrupted by a
                // newer load (usually benign); NotSupportedError = source/format issue.
                if (err?.name === "AbortError") return;
                if (err?.name === "NotAllowedError") {
                    needsTapToPlaySet(true);
                    return;
                }
                console.error(
                    "Camera video play() failed:",
                    err?.name ?? "unknown",
                    err?.message ?? String(error),
                );
            },
        );
    }, []);

    // Update the source of the video stream and retry playback on readiness/visibility signals
    React.useEffect(() => {
        const video = videoRef.current;
        if (!video) return;
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        needsTapToPlaySet(false);
        attemptPlay();

        const onMediaReady = () => attemptPlay();
        const onForeground = () => {
            if (document.visibilityState === "visible") attemptPlay();
        };
        video.addEventListener("loadedmetadata", onMediaReady);
        video.addEventListener("canplay", onMediaReady);
        document.addEventListener("visibilitychange", onForeground);
        window.addEventListener("pageshow", onForeground);
        return () => {
            video.removeEventListener("loadedmetadata", onMediaReady);
            video.removeEventListener("canplay", onMediaReady);
            document.removeEventListener("visibilitychange", onForeground);
            window.removeEventListener("pageshow", onForeground);
        };
    }, [stream, streamRevision, attemptPlay]);

    function setVideoSize(videoRef) {
        const videoRect = videoRef.current.getBoundingClientRect();
        let marginTop = 0;
        let min_control_panel_size = 0; // in pixels
        marginTop = Math.min(
            window.innerHeight - min_control_panel_size - videoRect.height,
            0,
        );
        document
            .querySelector(".btn-down")
            ?.setAttribute(
                "style",
                "margin-top:" +
                (videoRect.height + marginTop - 70).toString() +
                "px;",
            );
        document
            .querySelector(".depth-sensing")
            ?.setAttribute(
                "style",
                "margin-top:" +
                (videoRect.height + marginTop - 42).toString() +
                "px;",
            );
        videoRef.current.style.marginTop = marginTop.toString() + "px";
    }

    // While playback is blocked, any real user gesture is a chance to unlock it
    // (the overlay button is the obvious target, but taps elsewhere count too).
    React.useEffect(() => {
        if (!needsTapToPlay) return;
        const unlock = () => attemptPlay();
        document.addEventListener("pointerdown", unlock, { once: true });
        document.addEventListener("touchstart", unlock, { once: true });
        document.addEventListener("keydown", unlock, { once: true });
        return () => {
            document.removeEventListener("pointerdown", unlock);
            document.removeEventListener("touchstart", unlock);
            document.removeEventListener("keydown", unlock);
        };
    }, [needsTapToPlay, attemptPlay]);

    // Constrain the width or height when the stream gets too large
    React.useEffect(() => {
        const resizeObserver = new ResizeObserver((entries) => {
            // height and width of area around the video stream
            const { height, width } = entries[0].contentRect;

            // height and width of video stream
            if (!videoRef?.current) return;
            const videoRect = videoRef.current.getBoundingClientRect();

            if (videoRect.height > height) {
                setConstrainedHeight(true);
            } else if (videoRect.width > width) {
                setConstrainedHeight(false);
            }
        });
        if (!videoAreaRef?.current) return;
        resizeObserver.observe(videoAreaRef.current);
        return () => resizeObserver.disconnect();
    }, []);

    const videoElement = (
        <>
            <video
                ref={videoRef}
                autoPlay
                muted={true}
                disablePictureInPicture={true}
                playsInline={true}
                className="simple-video-canvas"
                onPlay={() => setVideoSize(videoRef)}
            />
            {needsTapToPlay && (
                <button
                    type="button"
                    className="simple-video-tap-to-play"
                    onClick={attemptPlay}
                    aria-label="Tap to play camera video"
                >
                    Tap to play
                </button>
            )}
        </>
    );

    const videoComponent =
        props.id === CameraViewId.overhead ? (
            <div className="simple-realsense">
                <div
                    className="simple-video-area"
                    style={{ gridRow: 2, gridColumn: 1 }}
                    ref={videoAreaRef}
                >
                    {videoElement}
                </div>
            </div>
        ) : (
            <div
                className="simple-video-area"
                style={{ gridRow: 2, gridColumn: 1 }}
                ref={videoAreaRef}
            >
                {videoElement}
            </div>
        );

    return (
        <div className="simple-video-container" draggable={false}>
            {videoComponent}
        </div>
    );
};

/*******************************************************************************
 * Helper functions
 */

/**
 * Gets the stream based on the identifier
 *
 * @param id identifier for the video stream
 * @param remoteStreams map of {@link RemoteStream}
 * @returns the corresponding stream
 */
function getStream(
    id: CameraViewId,
    remoteStreams: Map<string, RemoteStream>,
): MediaStream {
    let streamName: string;
    switch (id) {
        case CameraViewId.overhead:
            streamName = "overhead";
            break;
        case CameraViewId.gripper:
            streamName = "gripper";
            break;
        default:
            throw Error(`unknow video stream id: ${id}`);
    }
    return remoteStreams.get(streamName)!.stream;
}
