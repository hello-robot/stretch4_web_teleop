/**
 * Shared voice Realtime contract (server + client).
 * Tool wire names, duration bounds, and execute_base_move enums used in
 * openai-realtime-api.js and operator voice code.
 */

/** Matches Realtime tool minimum on duration_ms in buildRealtimeVoiceSessionPayload(). */
const VOICE_DURATION_MS_MIN = 100;

/** Matches Realtime tool maximum on duration_ms in buildRealtimeVoiceSessionPayload(). */
const VOICE_DURATION_MS_MAX = 30000;

/** Server schema default when the model omits duration_ms. */
const VOICE_DURATION_MS_DEFAULT = 800;

/**
 * Minimum distance (meters) for distance-based translation moves.
 */
const VOICE_DISTANCE_M_MIN = 0.05;

/** Maximum distance (meters) for distance-based translation moves. */
const VOICE_DISTANCE_M_MAX = 5.0;

/** Minimum rotation (degrees) for distance-based base rotation. */
const VOICE_ROTATION_DEG_MIN = 1.0;

/** Maximum rotation (degrees) for distance-based base rotation. */
const VOICE_ROTATION_DEG_MAX = 360.0;


// ── Joint move distance bounds ────────────────────────────────────────────────

/** Minimum travel (meters) for lift / arm extension joint moves. */
const JOINT_DISTANCE_M_MIN = 0.01;

/** Maximum travel (meters) for lift joint moves (full range ≈ 1.1 m). */
const JOINT_DISTANCE_M_MAX = 1.1;

/** Minimum angle (radians) for wrist joint moves. */
const JOINT_DISTANCE_RAD_MIN = 0.05;

/** Maximum angle (radians) for wrist joint moves (≈ full 2π). */
const JOINT_DISTANCE_RAD_MAX = 6.28;

// ── Tool names ────────────────────────────────────────────────────────────────

/** Timed holonomic base translation or in-place rotation (action, speed, duration_ms). */
const EXECUTE_BASE_MOVE = "execute_base_move";

/** Timed joint move for arm, wrist, and gripper (action, speed, duration_ms | distance). */
const EXECUTE_JOINT_MOVE = "execute_joint_move";

/** Halt any ongoing motion — base or joint. */
const STOP_MOTION = "stop_motion";

/** Replay last successful voice execute_base_move from client memory (no arguments). */
const REPEAT_BASE_MOVE = "repeat_base_move";

/** Run a named macro that moves the robot to a predefined pose. */
const EXECUTE_MACRO = "execute_macro";

/** Switch the operator UI scene (Pilot / AutoNav). */
const SWITCH_SCENE = "switch_scene";

/** Save a tapped destination, or the robot's current map pose when none is tapped. */
const SAVE_MAP_LOCATION = "save_map_location";

/** Open or close the Saved Locations modal (AutoNav only). */
const SET_SAVED_LOCATIONS_MODAL = "set_saved_locations_modal";

/** Open or close the operator Main Menu overlay. */
const SET_MAIN_MENU = "set_main_menu";

/** Start or cancel AutoNav navigation (AutoNav only; requires a loaded pose for start). */
const CONTROL_AUTONAV = "control_autonav";

/** Load a Saved Location pose in AutoNav (requires "Navigate to …" / "Navigate to the …" utterance). */
const LOAD_AUTONAV_LOCATION = "load_autonav_location";

/** Open or close the Saved Poses / Movement Recorder modal. */
const SET_SAVED_POSES_MODAL = "set_saved_poses_modal";

/** Save current robot pose under a user-provided name. */
const SAVE_POSE = "save_pose";

/** Move robot to a previously saved pose by name. */
const MOVE_TO_POSE = "move_to_pose";

/** Edit/rename a saved pose. */
const EDIT_POSE = "edit_pose";

/** Delete a saved pose. */
const DELETE_POSE = "delete_pose";

/** Pin or unpin a saved pose. */
const PIN_POSE = "pin_pose";

/** Execute translation in the camera/tool frame when flying gripper mode is active. */
const EXECUTE_FLYING_GRIPPER_MOVE = "execute_flying_gripper_move";

/** Open or close the flying gripper overlay on the Pilot screen. */
const SET_FLYING_GRIPPER_MODE = "set_flying_gripper_mode";

/** Turn DrinkLock on or off (locks/unlocks wrist and gripper joints). */
const SET_DRINK_LOCK = "set_drink_lock";

/** Names of available macros (matches voiceMacros.ts on the client). */
const VOICE_MACRO_NAMES = [
    "center_wrist",
    "stow_wrist",
    "dock_robot",
    "undock_robot",
];

/** Valid switch_scene.scene values (maps to operator scene ids on the client). */
const VOICE_SCENE_NAMES = ["pilot", "autonav"];

/** Valid set_saved_locations_modal.action values. */
const SAVED_LOCATIONS_MODAL_ACTIONS = ["open", "close"];

/** Valid set_main_menu.action values. */
const MAIN_MENU_ACTIONS = ["open", "close"];

/** Valid set_saved_poses_modal.action values. */
const SAVED_POSES_MODAL_ACTIONS = ["open", "close"];

/** Valid set_flying_gripper_mode.action values. */
const FLYING_GRIPPER_MODE_ACTIONS = ["open", "close"];

/** Valid set_drink_lock.action values. */
const DRINK_LOCK_ACTIONS = ["on", "off"];

/** Valid control_autonav.action values. */
const AUTONAV_NAV_ACTIONS = ["start", "cancel"];

/** Valid actions for pin_pose. */
const PIN_POSE_ACTIONS = ["pin", "unpin"];

/** Valid actions for execute_flying_gripper_move. */
const FLYING_GRIPPER_MOVE_ACTIONS = [
    "forward",
    "backward",
    "left",
    "right",
    "up",
    "down",
];

/** All voice Realtime tools registered in the session payload and executed on the client. */
const VOICE_TOOLS = [
    EXECUTE_BASE_MOVE,
    EXECUTE_JOINT_MOVE,
    STOP_MOTION,
    REPEAT_BASE_MOVE,
    EXECUTE_MACRO,
    SWITCH_SCENE,
    SAVE_MAP_LOCATION,
    SET_SAVED_LOCATIONS_MODAL,
    SET_MAIN_MENU,
    CONTROL_AUTONAV,
    LOAD_AUTONAV_LOCATION,
    SET_SAVED_POSES_MODAL,
    SAVE_POSE,
    MOVE_TO_POSE,
    EDIT_POSE,
    DELETE_POSE,
    PIN_POSE,
    EXECUTE_FLYING_GRIPPER_MOVE,
    SET_FLYING_GRIPPER_MODE,
    SET_DRINK_LOCK,
];

// ── Base move action enums ────────────────────────────────────────────────────

/** Holonomic translation actions for execute_base_move.action. */
const BASE_TRANSLATE_ACTIONS = [
    "forward",
    "backward",
    "strafe_left",
    "strafe_right",
];

/** In-place rotation actions for execute_base_move.action. */
const BASE_ROTATE_ACTIONS = ["rotate_left", "rotate_right"];

/** All valid execute_base_move.action values (translation + rotation). */
const BASE_MOVE_ACTIONS = [
    ...BASE_TRANSLATE_ACTIONS,
    ...BASE_ROTATE_ACTIONS,
];

// ── Joint move action enums ───────────────────────────────────────────────────

/**
 * Lift and arm actions — distance in meters.
 * Velocity from JOINT_VELOCITIES: lift_joint = 0.04 m/s, arm_joint = 0.04 m/s.
 */
const JOINT_LIFT_ARM_ACTIONS = [
    "arm_lift",
    "arm_lower",
    "arm_extend",
    "arm_retract",
];

/**
 * Wrist rotation actions — distance in radians.
 * Velocity from JOINT_VELOCITIES: wrist_roll/pitch = 0.1 rad/s, wrist_yaw = 0.4 rad/s.
 */
const JOINT_WRIST_ACTIONS = [
    "wrist_roll_left",
    "wrist_roll_right",
    "wrist_pitch_up",
    "wrist_pitch_down",
    "wrist_yaw_in",
    "wrist_yaw_out",
];

/**
 * Gripper actions — duration-only (no meaningful distance unit).
 */
const JOINT_GRIPPER_ACTIONS = [
    "gripper_open",
    "gripper_close",
];

/** All valid execute_joint_move.action values. */
const JOINT_MOVE_ACTIONS = [
    ...JOINT_LIFT_ARM_ACTIONS,
    ...JOINT_WRIST_ACTIONS,
    ...JOINT_GRIPPER_ACTIONS,
];

// ── Speed presets (shared by both tools) ─────────────────────────────────────

/** Speed presets for execute_base_move / execute_joint_move. */
const VOICE_SPEEDS = ["slow", "medium", "fast"];

/** Server schema default when the model omits speed. */
const VOICE_SPEED_DEFAULT = "medium";

/** Normalized wake phrase (substring match in client transcripts). */
const VOICE_WAKE_PHRASE = "hello stretch";

/** Normalized sleep phrase (substring match in client transcripts). */
const VOICE_SLEEP_PHRASE = "bye bye stretch";

/** User-facing wake phrase label (UI, errors, model instructions). */
const VOICE_WAKE_PHRASE_DISPLAY = "Hello Stretch";

/** User-facing sleep phrase label (UI, errors, model instructions). */
const VOICE_SLEEP_PHRASE_DISPLAY = "Bye bye Stretch";

/** Alternate normalized wake phrase (substring match in client transcripts). */
const VOICE_WAKE_PHRASE_ALT = "hello robot";

/** Alternate normalized sleep phrase (substring match in client transcripts). */
const VOICE_SLEEP_PHRASE_ALT = "bye bye robot";

/** User-facing alternate wake phrase label. */
const VOICE_WAKE_PHRASE_ALT_DISPLAY = "Hello Robot";

/** User-facing alternate sleep phrase label. */
const VOICE_SLEEP_PHRASE_ALT_DISPLAY = "Bye bye Robot";


module.exports = {
    VOICE_DURATION_MS_MIN,
    VOICE_DURATION_MS_MAX,
    VOICE_DURATION_MS_DEFAULT,
    VOICE_DISTANCE_M_MIN,
    VOICE_DISTANCE_M_MAX,
    VOICE_ROTATION_DEG_MIN,
    VOICE_ROTATION_DEG_MAX,
    JOINT_DISTANCE_M_MIN,
    JOINT_DISTANCE_M_MAX,
    JOINT_DISTANCE_RAD_MIN,
    JOINT_DISTANCE_RAD_MAX,
    EXECUTE_BASE_MOVE,
    EXECUTE_JOINT_MOVE,
    STOP_MOTION,
    REPEAT_BASE_MOVE,
    EXECUTE_MACRO,
    SWITCH_SCENE,
    SAVE_MAP_LOCATION,
    SET_SAVED_LOCATIONS_MODAL,
    SET_MAIN_MENU,
    CONTROL_AUTONAV,
    LOAD_AUTONAV_LOCATION,
    SET_SAVED_POSES_MODAL,
    SAVE_POSE,
    MOVE_TO_POSE,
    EDIT_POSE,
    DELETE_POSE,
    PIN_POSE,
    EXECUTE_FLYING_GRIPPER_MOVE,
    SET_FLYING_GRIPPER_MODE,
    SET_DRINK_LOCK,
    VOICE_MACRO_NAMES,
    VOICE_SCENE_NAMES,
    SAVED_LOCATIONS_MODAL_ACTIONS,
    MAIN_MENU_ACTIONS,
    SAVED_POSES_MODAL_ACTIONS,
    FLYING_GRIPPER_MODE_ACTIONS,
    DRINK_LOCK_ACTIONS,
    AUTONAV_NAV_ACTIONS,
    PIN_POSE_ACTIONS,
    FLYING_GRIPPER_MOVE_ACTIONS,

    VOICE_TOOLS,
    BASE_TRANSLATE_ACTIONS,
    BASE_ROTATE_ACTIONS,
    BASE_MOVE_ACTIONS,
    JOINT_LIFT_ARM_ACTIONS,
    JOINT_WRIST_ACTIONS,
    JOINT_GRIPPER_ACTIONS,
    JOINT_MOVE_ACTIONS,
    VOICE_SPEEDS,
    VOICE_SPEED_DEFAULT,
    VOICE_WAKE_PHRASE,
    VOICE_SLEEP_PHRASE,
    VOICE_WAKE_PHRASE_DISPLAY,
    VOICE_SLEEP_PHRASE_DISPLAY,
    VOICE_WAKE_PHRASE_ALT,
    VOICE_SLEEP_PHRASE_ALT,
    VOICE_WAKE_PHRASE_ALT_DISPLAY,
    VOICE_SLEEP_PHRASE_ALT_DISPLAY,
};
