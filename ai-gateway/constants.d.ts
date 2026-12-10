export declare const VOICE_DURATION_MS_MIN: 100;
export declare const VOICE_DURATION_MS_MAX: 30000;
export declare const VOICE_DURATION_MS_DEFAULT: 800;
export declare const VOICE_DISTANCE_M_MIN: number;
export declare const VOICE_DISTANCE_M_MAX: number;
export declare const VOICE_ROTATION_DEG_MIN: number;
export declare const VOICE_ROTATION_DEG_MAX: number;
export declare const JOINT_DISTANCE_M_MIN: number;
export declare const JOINT_DISTANCE_M_MAX: number;
export declare const JOINT_DISTANCE_RAD_MIN: number;
export declare const JOINT_DISTANCE_RAD_MAX: number;
export declare const EXECUTE_BASE_MOVE: "execute_base_move";
export declare const EXECUTE_JOINT_MOVE: "execute_joint_move";
export declare const STOP_MOTION: "stop_motion";
export declare const REPEAT_BASE_MOVE: "repeat_base_move";
export declare const EXECUTE_MACRO: "execute_macro";
export declare const SWITCH_SCENE: "switch_scene";
export declare const SAVE_MAP_LOCATION: "save_map_location";
export declare const SET_SAVED_LOCATIONS_MODAL: "set_saved_locations_modal";
export declare const SET_MAIN_MENU: "set_main_menu";
export declare const CONTROL_AUTONAV: "control_autonav";
export declare const LOAD_AUTONAV_LOCATION: "load_autonav_location";
export declare const SET_SAVED_POSES_MODAL: "set_saved_poses_modal";
export declare const SAVE_POSE: "save_pose";
export declare const MOVE_TO_POSE: "move_to_pose";
export declare const EDIT_POSE: "edit_pose";
export declare const DELETE_POSE: "delete_pose";
export declare const PIN_POSE: "pin_pose";
export declare const EXECUTE_FLYING_GRIPPER_MOVE: "execute_flying_gripper_move";
export declare const SET_FLYING_GRIPPER_MODE: "set_flying_gripper_mode";
export declare const SET_DRINK_LOCK: "set_drink_lock";
export declare const VOICE_MACRO_NAMES: readonly ["center_wrist", "stow_wrist"];
export declare const VOICE_SCENE_NAMES: readonly ["pilot", "autonav"];
export declare const SAVED_LOCATIONS_MODAL_ACTIONS: readonly ["open", "close"];
export declare const MAIN_MENU_ACTIONS: readonly ["open", "close"];
export declare const SAVED_POSES_MODAL_ACTIONS: readonly ["open", "close"];
export declare const FLYING_GRIPPER_MODE_ACTIONS: readonly ["open", "close"];
export declare const DRINK_LOCK_ACTIONS: readonly ["on", "off"];
export declare const AUTONAV_NAV_ACTIONS: readonly ["start", "cancel"];
export declare const PIN_POSE_ACTIONS: readonly ["pin", "unpin"];
export declare const FLYING_GRIPPER_MOVE_ACTIONS: readonly [
    "forward",
    "backward",
    "left",
    "right",
    "up",
    "down",
];
export declare const VOICE_TOOLS: readonly [
    typeof EXECUTE_BASE_MOVE,
    typeof EXECUTE_JOINT_MOVE,
    typeof STOP_MOTION,
    typeof REPEAT_BASE_MOVE,
    typeof EXECUTE_MACRO,
    typeof SWITCH_SCENE,
    typeof SAVE_MAP_LOCATION,
    typeof SET_SAVED_LOCATIONS_MODAL,
    typeof SET_MAIN_MENU,
    typeof CONTROL_AUTONAV,
    typeof LOAD_AUTONAV_LOCATION,
    typeof SET_SAVED_POSES_MODAL,
    typeof SAVE_POSE,
    typeof MOVE_TO_POSE,
    typeof EDIT_POSE,
    typeof DELETE_POSE,
    typeof PIN_POSE,
    typeof EXECUTE_FLYING_GRIPPER_MOVE,
    typeof SET_FLYING_GRIPPER_MODE,
    typeof SET_DRINK_LOCK,
];

export declare const BASE_TRANSLATE_ACTIONS: readonly [
    "forward",
    "backward",
    "strafe_left",
    "strafe_right",
];
export declare const BASE_ROTATE_ACTIONS: readonly [
    "rotate_left",
    "rotate_right",
];
export declare const BASE_MOVE_ACTIONS: readonly [
    "forward",
    "backward",
    "strafe_left",
    "strafe_right",
    "rotate_left",
    "rotate_right",
];
export declare const JOINT_LIFT_ARM_ACTIONS: readonly [
    "arm_lift",
    "arm_lower",
    "arm_extend",
    "arm_retract",
];
export declare const JOINT_WRIST_ACTIONS: readonly [
    "wrist_roll_left",
    "wrist_roll_right",
    "wrist_pitch_up",
    "wrist_pitch_down",
    "wrist_yaw_in",
    "wrist_yaw_out",
];
export declare const JOINT_GRIPPER_ACTIONS: readonly [
    "gripper_open",
    "gripper_close",
];
export declare const JOINT_MOVE_ACTIONS: readonly [
    "arm_lift",
    "arm_lower",
    "arm_extend",
    "arm_retract",
    "wrist_roll_left",
    "wrist_roll_right",
    "wrist_pitch_up",
    "wrist_pitch_down",
    "wrist_yaw_in",
    "wrist_yaw_out",
    "gripper_open",
    "gripper_close",
];
export declare const MACRO_MOVE_ACTIONS: readonly [
    "center_wrist",
    "stow_wrist",
];

export declare const VOICE_SPEEDS: readonly ["slow", "medium", "fast"];
export declare const VOICE_SPEED_DEFAULT: "medium";
export declare const VOICE_WAKE_PHRASE: "hello stretch";
export declare const VOICE_SLEEP_PHRASE: "bye bye stretch";
export declare const VOICE_WAKE_PHRASE_DISPLAY: "Hello Stretch";
export declare const VOICE_SLEEP_PHRASE_DISPLAY: "Bye bye Stretch";
export declare const VOICE_WAKE_PHRASE_ALT: "hello robot";
export declare const VOICE_SLEEP_PHRASE_ALT: "bye bye robot";
export declare const VOICE_WAKE_PHRASE_ALT_DISPLAY: "Hello Robot";
export declare const VOICE_SLEEP_PHRASE_ALT_DISPLAY: "Bye bye Robot";
