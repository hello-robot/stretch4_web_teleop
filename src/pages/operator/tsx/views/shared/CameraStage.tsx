/**
 * The cameras as Classic shows them: the overhead camera large, the gripper camera in
 * a picture-in-picture at the top right, swappable. Classic's square camera buttons
 * stack at the top left, a pad can sit over the lower half, and the status bar runs
 * along the bottom. While Pre-grasp picking is on, clicking a camera picks the object.
 */

import React from "react";
import { RemoteStream } from "shared/util";
import { SimpleCameraView } from "../../layout_components/SimpleCameraView";
import { PregraspPick } from "../../react_hooks/usePregraspPick";
import { CameraViewId } from "../../utils/component_definitions";

export interface CameraStageProps {
    remoteStreams: Map<string, RemoteStream>;
    isPicking: boolean;
    pregraspPick: PregraspPick;
    /** Blurred and dimmed, as Classic does while a footer menu is open. */
    isVeiled?: boolean;
    /** Classic-style square buttons, stacked at the top left. */
    buttons?: React.ReactNode;
    /** Over the lower part of the camera, e.g. the drive ring. */
    overlay?: React.ReactNode;
    /** Along the bottom of the camera: the status bars. */
    bottom?: React.ReactNode;
    showInset?: boolean;
    className?: string;
}

const PICK_CAMERA: Record<CameraViewId, "overhead" | "gripper"> = {
    [CameraViewId.overhead]: "overhead",
    [CameraViewId.gripper]: "gripper",
};

export const CameraStage = ({
    remoteStreams,
    isPicking,
    pregraspPick,
    isVeiled,
    buttons,
    overlay,
    bottom,
    showInset = true,
    className,
}: CameraStageProps) => {
    const [mainId, setMainId] = React.useState<CameraViewId>(
        CameraViewId.overhead
    );
    const insetId =
        mainId === CameraViewId.overhead
            ? CameraViewId.gripper
            : CameraViewId.overhead;

    const view = (id: CameraViewId) => {
        const camera = PICK_CAMERA[id];
        return (
            <SimpleCameraView
                id={id}
                remoteStreams={remoteStreams}
                isCameraVeilVisible={Boolean(isVeiled)}
                onPick={
                    isPicking
                        ? (point) => pregraspPick.pick(camera, point)
                        : undefined
                }
                pickDepth={pregraspPick.depth[camera]}
                isPickDoubtful={pregraspPick.doubtful === camera}
            />
        );
    };

    const classes = [
        "ov-cam",
        isPicking ? "is-picking" : "",
        isVeiled ? "is-veiled" : "",
        className ?? "",
    ].join(" ");

    return (
        <div className={classes}>
            <div className="ov-cam__main">{view(mainId)}</div>
            {showInset && (
                <div className="ov-cam__pip">
                    {view(insetId)}
                    <button
                        type="button"
                        className="ov-cam__swap"
                        aria-label={`Show ${insetId.toLowerCase()} camera large`}
                        title="Swap cameras"
                        onClick={() => setMainId(insetId)}
                    >
                        <svg
                            viewBox="0 0 24 24"
                            width="16"
                            height="16"
                            aria-hidden="true"
                        >
                            <path
                                d="M7 7h11l-3-3M17 17H6l3 3"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.8"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                        </svg>
                    </button>
                </div>
            )}
            {buttons && <div className="ov-cam__buttons">{buttons}</div>}
            {overlay && <div className="ov-cam__overlay">{overlay}</div>}
            {bottom}
        </div>
    );
};
