import { PickDepth } from "shared/cameraClick";
import { ActionState } from "shared/util";
import { PregraspCamera } from "shared/commands";
import { FunctionProvider } from "./FunctionProvider";

/** How often to ask for depth while picking, in ms. The robot skips what it cannot keep up with. */
const DEPTH_PERIOD_MS = 2500;

type DepthCallback = (
    camera: PregraspCamera,
    result: PickDepth | string
) => void;

/** Sends the robot to objects the operator clicks, and passes on how it is going. */
export class PregraspFunctionProvider extends FunctionProvider {
    private callbacks = new Set<(state: ActionState) => void>();
    private depthCallback?: DepthCallback;

    /**
     * Move the gripper in front of the object at a point of a camera stream, at the
     * speed setting in force now.
     *
     * Args:
     *     camera: The stream that was clicked.
     *     u, v: Where, as fractions of the stream's width and height.
     *     confirmed: Go even if the point is inaccurate.
     */
    public start(
        camera: PregraspCamera,
        u: number,
        v: number,
        confirmed: boolean
    ): void {
        FunctionProvider.stopAllActions(true);
        const speeds = {
            // The lift and the base's translation share the arm's velocity, and the
            // wrist joints share one, see rebuildJointVelocities().
            linear: FunctionProvider.jointVelocity("arm_joint") ?? 0,
            turn: FunctionProvider.jointVelocity("rotate_mobile_base") ?? 0,
            wrist: FunctionProvider.jointVelocity("wrist_yaw_joint") ?? 0,
        };
        FunctionProvider.remoteRobot?.pregrasp(camera, u, v, speeds, confirmed);
    }

    /** Stop moving to the object. */
    public stop(): void {
        FunctionProvider.remoteRobot?.stopPregrasp();
    }

    /**
     * Keep getting the depth of the camera streams.
     *
     * Args:
     *     callback: Called with the depth of a stream, or with why there is none.
     *
     * Returns:
     *     A function that stops it.
     */
    public watchDepth(callback: DepthCallback): () => void {
        this.depthCallback = callback;
        const request = () => {
            FunctionProvider.remoteRobot?.getPregraspDepth("overhead");
            FunctionProvider.remoteRobot?.getPregraspDepth("gripper");
        };
        request();
        const timer = setInterval(request, DEPTH_PERIOD_MS);
        return () => {
            clearInterval(timer);
            this.depthCallback = undefined;
        };
    }

    /** Pass depth from the robot to whoever is watching it. */
    public setDepth(camera: PregraspCamera, result: PickDepth | string): void {
        this.depthCallback?.(camera, result);
    }

    /** Pass a status update from the robot to every component listening for it. */
    public setPregraspState(state: ActionState): void {
        this.callbacks.forEach((callback) => callback(state));
    }

    /**
     * Listen for status updates.
     *
     * Returns:
     *     A function that stops listening.
     */
    public setPregraspCallback(
        callback: (state: ActionState) => void
    ): () => void {
        this.callbacks.add(callback);
        return () => {
            this.callbacks.delete(callback);
        };
    }
}
