import React from "react";
import {
    describeEstimate,
    ImagePoint,
    MAX_PICK_ERROR,
    PickDepth,
    pickDepthReader,
} from "shared/cameraClick";
import { PregraspCamera } from "shared/commands";
import { PregraspFunctionProvider } from "../function_providers/PregraspFunctionProvider";

/** What the operator is shown while picking an object. */
export interface PregraspPick {
    /** Depth of each camera view, once the robot has sent it. */
    depth: Partial<Record<PregraspCamera, PickDepth>>;
    /** The view with a click that was too inaccurate to go to without asking. */
    doubtful?: PregraspCamera;
    message: string;
    isWarning: boolean;
    /** Go to a point of a view, or say why not. */
    pick: (camera: PregraspCamera, point: ImagePoint) => void;
    /** Go to the doubtful click after all. Unset if there is none. */
    confirm?: () => void;
}

/**
 * Picking an object in the camera views: shows where that works, and checks each click.
 *
 * Args:
 *     provider: Talks to the robot.
 *     isPicking: Whether the operator is picking now.
 *     onDone: Called when the robot is sent off.
 */
export function usePregraspPick(
    provider: PregraspFunctionProvider,
    isPicking: boolean,
    onDone: () => void
): PregraspPick {
    const [depth, setDepth] = React.useState<PregraspPick["depth"]>({});
    const [problems, setProblems] = React.useState<
        Partial<Record<PregraspCamera, string>>
    >({});
    const [click, setClick] = React.useState<{
        camera: PregraspCamera;
        message: string;
        /** Unset if there is nothing there to go to. */
        confirm?: () => void;
    }>();

    React.useEffect(() => {
        if (!isPicking) return;
        const stop = provider.watchDepth((camera, result) => {
            const isDepth = typeof result !== "string";
            setDepth((all) => ({
                ...all,
                [camera]: isDepth ? result : undefined,
            }));
            setProblems((all) => ({
                ...all,
                [camera]: isDepth ? undefined : result,
            }));
        });
        return () => {
            stop();
            setDepth({});
            setProblems({});
            setClick(undefined);
        };
    }, [provider, isPicking]);

    const pick = (camera: PregraspCamera, point: ImagePoint) => {
        const go = (confirmed: boolean) => {
            onDone();
            provider.start(camera, point.u, point.v, confirmed);
        };
        // Without depth to check it against, the robot checks the click itself.
        const estimate =
            depth[camera] && pickDepthReader(depth[camera]!)(point);
        if (estimate === "none") {
            setClick({ camera, message: "No depth there. Try another spot" });
        } else if (estimate && estimate.error > MAX_PICK_ERROR) {
            setClick({
                camera,
                message: `Inaccurate: ${describeEstimate(estimate)}`,
                confirm: () => go(true),
            });
        } else {
            go(false);
        }
    };

    let message = "Click an object to move the gripper to it";
    if (click) message = click.message;
    else if (problems.overhead) message = `No depth: ${problems.overhead}`;
    else if (depth.overhead) message = "Click an object in the colored area";
    return {
        depth,
        doubtful: click?.confirm ? click.camera : undefined,
        message,
        isWarning: Boolean(click ?? problems.overhead),
        pick,
        confirm: click?.confirm,
    };
}
