/**
 * The robot's cameras for the new views: one large, the other inset, swappable.
 * While Pre-grasp picking is on, clicking either picks the object to reach for.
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
    /** Overlaid along the top: camera direction, status. */
    topLeft?: React.ReactNode;
    topRight?: React.ReactNode;
    /** Overlaid along the bottom: action status, pick instructions. */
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
    topLeft,
    topRight,
    bottom,
    showInset = true,
    className,
}: CameraStageProps) => {
    const [mainId, setMainId] = React.useState<CameraViewId>(CameraViewId.overhead);
    const insetId = mainId === CameraViewId.overhead ? CameraViewId.gripper : CameraViewId.overhead;

    const view = (id: CameraViewId) => {
        const camera = PICK_CAMERA[id];
        return (
            <SimpleCameraView
                id={id}
                remoteStreams={remoteStreams}
                isCameraVeilVisible={false}
                onPick={isPicking ? (point) => pregraspPick.pick(camera, point) : undefined}
                pickDepth={pregraspPick.depth[camera]}
                isPickDoubtful={pregraspPick.doubtful === camera}
            />
        );
    };

    return (
        <div className={`ov-cam ${isPicking ? "is-picking" : ""} ${className ?? ""}`}>
            <div className={`ov-cam__main ov-cam__main--${mainId.toLowerCase()}`}>{view(mainId)}</div>
            {showInset && (
                <div className={`ov-cam__inset ov-cam__inset--${insetId.toLowerCase()}`}>
                    {view(insetId)}
                    <button
                        type="button"
                        className="ov-cam__swap"
                        aria-label={`Show ${insetId.toLowerCase()} camera large`}
                        title="Swap cameras"
                        onClick={() => setMainId(insetId)}
                    >
                        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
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
            {(topLeft || topRight) && (
                <div className="ov-cam__top">
                    <div>{topLeft}</div>
                    <div>{topRight}</div>
                </div>
            )}
            <div className="ov-cam__bottom">
                {isPicking && (
                    <div
                        className={`ov-pickbar ${pregraspPick.isWarning ? "is-warning" : ""}`}
                        role="status"
                        aria-live="polite"
                    >
                        <span>{pregraspPick.message}</span>
                        {pregraspPick.confirm && (
                            <button type="button" onClick={pregraspPick.confirm}>
                                Go anyway
                            </button>
                        )}
                    </div>
                )}
                {bottom}
            </div>
        </div>
    );
};
