/**
 * Single source of truth for DrinkLock safety policy.
 *
 * When DrinkLock is active, all end-of-arm wrist joints (yaw, pitch, roll) and
 * gripper actuation are blocked across UI, voice control, operator WebRTC send,
 * and robot-side ROS dispatch. Arm extension/retraction, lift, mobile base
 * driving, AutoNav, and zero-velocity / stop commands remain allowed.
 */

import type { RobotPose, ValidJoints } from "shared/util";

export const DRINK_LOCK_BLOCKED_JOINTS = new Set<string>([
    "wrist_yaw_joint",
    "wrist_pitch_joint",
    "wrist_roll_joint",
    "gripper_joint",
    "stretch_gripper_joint",
    "gripper_aperture",
    "wrist_yaw",
    "wrist_pitch",
    "wrist_roll",
]);

/**
 * Returns true if the given joint must be prevented from moving while DrinkLock is active.
 */
export function isDrinkLockBlockedJoint(jointName: string): boolean {
    return DRINK_LOCK_BLOCKED_JOINTS.has(jointName);
}

/**
 * Returns a copy of `pose` with all wrist and gripper joints stripped.
 */
export function filterPoseForDrinkLock(pose: RobotPose): RobotPose {
    const filtered: RobotPose = {};
    for (const key of Object.keys(pose) as ValidJoints[]) {
        if (!isDrinkLockBlockedJoint(key) && pose[key] !== undefined) {
            filtered[key] = pose[key];
        }
    }
    return filtered;
}

/**
 * Filters a sequence of recorded poses for DrinkLock playback, removing all
 * wrist and gripper joints from every waypoint and dropping any empty waypoints.
 */
export function filterPosesForDrinkLock(poses: RobotPose[]): RobotPose[] {
    return poses
        .map(filterPoseForDrinkLock)
        .filter((pose) => Object.keys(pose).length > 0);
}

/**
 * Shared ordered list of ROS joint names to zero immediately when DrinkLock engages.
 */
export const DRINK_LOCK_STOP_JOINTS = [
    "wrist_yaw_joint",
    "wrist_pitch_joint",
    "wrist_roll_joint",
    "gripper_joint",
] as const;

export const DRINK_LOCK_BLOCKED_VOICE_DETAIL =
    "DrinkLock is enabled. Go to Main Menu to unlock DrinkLock first.";
