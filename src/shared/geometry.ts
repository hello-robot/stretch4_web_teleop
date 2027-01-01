/**
 * Plain geometry types in the shape ROS messages arrive in.
 *
 * These replace the roslib classes the operator used only as types: the robot
 * now sends ROS messages as JSON over the session's link, and nothing in the browser
 * talks to rosbridge.
 */

/** Fields of a ROS message, as JSON. */
export interface Message {}

export interface Vector3 {
    x: number;
    y: number;
    z: number;
}

export interface Quaternion {
    x: number;
    y: number;
    z: number;
    w: number;
}

/** geometry_msgs/Transform */
export interface Transform {
    translation: Vector3;
    rotation: Quaternion;
}

/** geometry_msgs/Pose, with roslib's defaults for missing fields. */
export class Pose {
    position: Vector3;
    orientation: Quaternion;

    constructor(options?: {
        position?: Partial<Vector3> | null;
        orientation?: Partial<Quaternion> | null;
    }) {
        const position = options?.position ?? {};
        const orientation = options?.orientation ?? {};
        this.position = {
            x: position.x ?? 0,
            y: position.y ?? 0,
            z: position.z ?? 0,
        };
        this.orientation = {
            x: orientation.x ?? 0,
            y: orientation.y ?? 0,
            z: orientation.z ?? 0,
            w: orientation.w ?? 1,
        };
    }
}
