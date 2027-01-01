/**
 * The 3D view in Classic: a picture-in-picture at the top left of the overhead camera,
 * across from the gripper camera's. Tap it to make it large and orbit; tap Done to put
 * it back. The Main Menu's 3D View tile turns it on and off.
 */

import React from "react";
import { useViewSettings } from "./viewSettings";

const RgbdView = React.lazy(() => import("../../rgbd/RgbdView"));

export const Classic3DPip = ({ active }: { active: boolean }) => {
    const { show3D } = useViewSettings();
    const [large, setLarge] = React.useState(false);
    if (!show3D || !active) return null;
    return (
        <div className={`ov-classic3d ${large ? "is-large" : ""}`}>
            <React.Suspense fallback={<div className="ov-3d" />}>
                <RgbdView interactive={large} />
            </React.Suspense>
            {large ? (
                <button
                    type="button"
                    className="ov-classic3d__done"
                    onClick={() => setLarge(false)}
                >
                    Done
                </button>
            ) : (
                <button
                    type="button"
                    className="ov-cam__pipbtn"
                    aria-label="Show the 3D view large"
                    title="Show the 3D view large"
                    onClick={() => setLarge(true)}
                />
            )}
        </div>
    );
};
