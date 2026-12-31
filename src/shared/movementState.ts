/**
 * States of a saved-pose playback, as the robot reports them in
 * playbackPosesState messages. The strings are the protocol: web_teleop_server
 * (stretch4_web_teleop_server/ros_robot_logic.py) sends exactly these.
 */
export enum MovementState {
    Executing = "movement executing!",
    Success = "movement successful!",
    Cancel = "movement canceled!",
    Fail = "movement failed!",
}

export const movementStatesTerminal: MovementState[] = [
    MovementState.Success,
    MovementState.Cancel,
    MovementState.Fail,
];
export const movementStatesTransitory: MovementState[] = [MovementState.Executing];

export const movementStatesAll = Object.values(MovementState);
