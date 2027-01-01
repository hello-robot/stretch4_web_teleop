/**
 * The robot's views as Classic shows them: one large, the others as picture-in-
 * pictures at the top right; tapping one shows it large. The views are the overhead
 * camera, the gripper camera and, when on, the 3D view (the robot in its point cloud).
 * Classic's square camera buttons stack at the top left, a pad can sit over the lower
 * half, and the status bar runs along the bottom. While Pre-grasp picking is on,
 * clicking a camera picks the object.
 */

import React from "react";
import { RemoteStream } from "shared/util";
import { SimpleCameraView } from "../../layout_components/SimpleCameraView";
import { PregraspPick } from "../../react_hooks/usePregraspPick";
import { CameraViewId } from "../../utils/component_definitions";

const RgbdView = React.lazy(() => import("../../rgbd/RgbdView"));

export type StageView = "overhead" | "gripper" | "3d";

const VIEW_NAMES: Record<StageView, string> = {
    overhead: "overhead camera",
    gripper: "gripper camera",
    "3d": "3D view",
};

export interface CameraStageProps {
    remoteStreams: Map<string, RemoteStream>;
    isPicking: boolean;
    pregraspPick: PregraspPick;
    /** Blurred and dimmed, as Classic does while a footer menu is open. */
    isVeiled?: boolean;
    /** Classic-style square buttons, stacked at the top left. */
    buttons?: React.ReactNode;
    /** Over the lower part of the stage, e.g. the drive ring. */
    overlay?: React.ReactNode;
    /** Along the bottom: the status bars. */
    bottom?: React.ReactNode;
    /** Show the picture-in-pictures. */
    showInset?: boolean;
    /** Offer the 3D view. */
    show3D?: boolean;
    /** Views to leave out of the picture-in-pictures, because the layout shows them elsewhere. */
    excludeInsets?: StageView[];
    className?: string;
}

export const CameraStage = ({
    remoteStreams,
    isPicking,
    pregraspPick,
    isVeiled,
    buttons,
    overlay,
    bottom,
    showInset = true,
    show3D = false,
    excludeInsets = [],
    className,
}: CameraStageProps) => {
    const [selected, setSelected] = React.useState<StageView>("overhead");
    const main: StageView =
        selected === "3d" && !show3D ? "overhead" : selected;
    const insets = (["overhead", "gripper", "3d"] as StageView[]).filter(
        (view) =>
            view !== main &&
            (view !== "3d" || show3D) &&
            !excludeInsets.includes(view)
    );

    const camera = (id: CameraViewId, pickAs: "overhead" | "gripper") => (
        <SimpleCameraView
            id={id}
            remoteStreams={remoteStreams}
            isCameraVeilVisible={Boolean(isVeiled)}
            onPick={
                isPicking
                    ? (point) => pregraspPick.pick(pickAs, point)
                    : undefined
            }
            pickDepth={pregraspPick.depth[pickAs]}
            isPickDoubtful={pregraspPick.doubtful === pickAs}
        />
    );

    const render = (view: StageView, large: boolean) => {
        if (view === "3d") {
            return (
                <React.Suspense fallback={<div className="ov-3d" />}>
                    <RgbdView interactive={large} />
                </React.Suspense>
            );
        }
        return view === "overhead"
            ? camera(CameraViewId.overhead, "overhead")
            : camera(CameraViewId.gripper, "gripper");
    };

    const classes = [
        "ov-cam",
        `ov-cam--main-${main}`,
        isPicking ? "is-picking" : "",
        isVeiled ? "is-veiled" : "",
        className ?? "",
    ].join(" ");

    return (
        <div className={classes}>
            <div className="ov-cam__main">{render(main, true)}</div>
            {showInset && insets.length > 0 && (
                <div className="ov-cam__pips">
                    {insets.map((view) => (
                        <div
                            key={view}
                            className={`ov-cam__pip ov-cam__pip--${view}`}
                        >
                            {render(view, false)}
                            <button
                                type="button"
                                className="ov-cam__pipbtn"
                                aria-label={`Show the ${VIEW_NAMES[view]} large`}
                                title={`Show the ${VIEW_NAMES[view]} large`}
                                onClick={() => setSelected(view)}
                            />
                        </div>
                    ))}
                </div>
            )}
            {buttons && <div className="ov-cam__buttons">{buttons}</div>}
            {overlay && <div className="ov-cam__overlay">{overlay}</div>}
            {bottom}
        </div>
    );
};

/** One view on its own, for a layout that gives it a panel. */
export const StagePanel = ({
    view,
    remoteStreams,
    insetRight = 0,
    className,
}: {
    view: "gripper" | "3d";
    remoteStreams: Map<string, RemoteStream>;
    /** Pixels a floating panel covers along the right edge. */
    insetRight?: number;
    className?: string;
}) => (
    <div className={`ov-cam ov-cam--main-${view} ${className ?? ""}`}>
        <div className="ov-cam__main">
            {view === "3d" ? (
                <React.Suspense fallback={<div className="ov-3d" />}>
                    <RgbdView interactive insetRight={insetRight} />
                </React.Suspense>
            ) : (
                <SimpleCameraView
                    id={CameraViewId.gripper}
                    remoteStreams={remoteStreams}
                    isCameraVeilVisible={false}
                />
            )}
        </div>
    </div>
);
