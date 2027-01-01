import React from "react";
import {
    clickToVideoPoint,
    describeEstimate,
    ImagePoint,
    PickDepth,
    pickDepthReader,
} from "shared/cameraClick";
import { className, RemoteStream } from "shared/util";
import { PickDepthOverlay } from "../static_components/PickDepthOverlay";
import { useOnScreen } from "../react_hooks/useOnScreen";
import { useVideoViewer } from "../videoViewerStore";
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
    /** When set, clicking the video calls this with the point of it that was clicked. */
    onPick?: (point: ImagePoint) => void;
    /** Shown over the video while onPick is set. */
    pickDepth?: PickDepth;
    /** Whether the last click needs confirming, so is to be marked. */
    isPickDoubtful?: boolean;
    /**
     * False while the view is hidden in a way the page cannot tell, e.g. faded out or
     * slid aside. The robot stops sending a camera no view shows.
     */
    shown?: boolean;
}) => {
    // Reference to the video element
    const videoRef = React.useRef<HTMLVideoElement>(null);
    const streamRevision = React.useSyncExternalStore(
        subscribeRemoteStreams,
        remoteStreamRevision,
        remoteStreamRevision,
    );
    // Get the stream to display inside the video. The robot sends the cameras
    // a moment after it accepts the operator, so it may not be here yet; the
    // stream store's revision re-renders this view when it arrives.
    const stream: MediaStream | null = getStream(props.id, props.remoteStreams);
    // Reference to the div immediately around the video element
    const videoAreaRef = React.useRef<HTMLDivElement>(null);
    const onScreen = useOnScreen(videoAreaRef);
    useVideoViewer(
        props.id === CameraViewId.gripper ? "gripper" : "overhead",
        onScreen && props.shown !== false,
    );
    // Boolean representing if the video stream needs to be constrained by height
    // (constrained by width otherwise)
    const [constrainedHeight, setConstrainedHeight] =
        React.useState<boolean>(false);

    // Update the source of the video stream
    React.useEffect(() => {
        const video = videoRef.current;
        if (!video) return;
        if (video.srcObject !== stream) video.srcObject = stream;
        if (stream) video.play().catch(() => {});
    }, [stream, streamRevision]);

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

    const pointAt = (event: React.MouseEvent<HTMLVideoElement>) => {
        const video = event.currentTarget;
        return clickToVideoPoint(
            event.clientX,
            event.clientY,
            video.getBoundingClientRect(),
            { width: video.videoWidth, height: video.videoHeight },
            getComputedStyle(video).objectFit,
        );
    };
    /** Where in the area around the video an event was. */
    const placeOf = (event: React.MouseEvent): Place => {
        const box = videoAreaRef.current!.getBoundingClientRect();
        return {
            left: event.clientX - box.left,
            top: event.clientY - box.top,
            isRightHalf: event.clientX > box.left + box.width / 2,
        };
    };
    const [clicked, setClicked] = React.useState<Place>();
    const handleClick = (event: React.MouseEvent<HTMLVideoElement>) => {
        const point = pointAt(event);
        if (!point) return;
        setClicked(placeOf(event));
        props.onPick?.(point);
    };

    // What clicking at the cursor would aim at. A touch has no cursor to show it at.
    const readDepth = React.useMemo(
        () => props.pickDepth && pickDepthReader(props.pickDepth),
        [props.pickDepth],
    );
    const [hover, setHover] = React.useState<Place & { text: string }>();
    const isPicking = Boolean(props.onPick);
    React.useEffect(() => {
        if (!isPicking) setHover(undefined);
    }, [isPicking]);
    const handlePointerMove = (event: React.PointerEvent<HTMLVideoElement>) => {
        const point = event.pointerType === "mouse" && pointAt(event);
        if (!point || !readDepth) {
            setHover(undefined);
            return;
        }
        const estimate = readDepth(point);
        const text =
            estimate === "none" ? "No depth" : describeEstimate(estimate);
        setHover({ ...placeOf(event), text });
    };
    const pickHandlers = props.onPick && {
        onClick: handleClick,
        onPointerMove: handlePointerMove,
        onPointerLeave: () => setHover(undefined),
    };
    const pickOverlay = props.onPick && (
        <>
            {props.pickDepth && (
                <PickDepthOverlay
                    depth={props.pickDepth}
                    video={videoRef.current}
                />
            )}
            {props.isPickDoubtful && clicked && (
                <div
                    className="pick-marker"
                    style={{ left: clicked.left, top: clicked.top }}
                />
            )}
            {hover && (
                <div
                    className={`pick-readout ${hover.isRightHalf ? "flipped" : ""}`}
                    style={{ left: hover.left, top: hover.top }}
                >
                    {hover.text}
                </div>
            )}
        </>
    );
    const videoClassName = `simple-video-canvas ${props.onPick ? "pickable" : ""}`;

    const videoComponent =
        props.id === CameraViewId.overhead ? (
            <>
                <div
                    className="simple-realsense"
                >
                    <div
                        className="simple-video-area"
                        style={{ gridRow: 2, gridColumn: 1 }}
                        ref={videoAreaRef}
                    >
                        <video
                            ref={videoRef}
                            autoPlay
                            muted={true}
                            disablePictureInPicture={true}
                            playsInline={true}
                            className={videoClassName}
                            {...pickHandlers}
                            onPlay={() => setVideoSize(videoRef)}
                        />
                        {pickOverlay}
                    </div>
                </div>
            </>
        ) : (
            <>
                <div
                    className="simple-video-area"
                    style={{ gridRow: 2, gridColumn: 1 }}
                    ref={videoAreaRef}
                >
                    <video
                        ref={videoRef}
                        autoPlay
                        muted={true}
                        disablePictureInPicture={true}
                        playsInline={true}
                        className={videoClassName}
                        {...pickHandlers}
                        onPlay={() => setVideoSize(videoRef)}
                    />
                    {pickOverlay}
                </div>
            </>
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

/** A place in the area around the video, in pixels. */
interface Place {
    left: number;
    top: number;
    isRightHalf: boolean;
}

/**
 * Gets the stream based on the identifier
 *
 * @param id identifier for the video stream
 * @param remoteStreams map of {@link RemoteStream}
 * @returns the corresponding stream, or null until the robot has sent it
 */
function getStream(
    id: CameraViewId,
    remoteStreams: Map<string, RemoteStream>,
): MediaStream | null {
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
    return remoteStreams.get(streamName)?.stream ?? null;
}
