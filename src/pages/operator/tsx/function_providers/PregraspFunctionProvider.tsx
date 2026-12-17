import { ActionState } from "shared/util";
import { PregraspCamera } from "shared/commands";
import { FunctionProvider } from "./FunctionProvider";

/** Sends the robot to objects the operator clicks, and passes on how it is going. */
export class PregraspFunctionProvider extends FunctionProvider {
    private callbacks = new Set<(state: ActionState) => void>();

    /**
     * Move the gripper in front of the object at a point of a camera stream.
     *
     * Args:
     *     camera: The stream that was clicked.
     *     u, v: Where, as fractions of the stream's width and height.
     */
    public start(camera: PregraspCamera, u: number, v: number): void {
        FunctionProvider.stopAllActions(true);
        FunctionProvider.remoteRobot?.pregrasp(camera, u, v);
    }

    /** Stop moving to the object. */
    public stop(): void {
        FunctionProvider.remoteRobot?.stopPregrasp();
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
        callback: (state: ActionState) => void,
    ): () => void {
        this.callbacks.add(callback);
        return () => {
            this.callbacks.delete(callback);
        };
    }
}
