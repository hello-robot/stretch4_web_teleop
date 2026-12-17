/**
 * Build-time feature flags.
 *
 * webpack's DefinePlugin substitutes each value from features.json (see
 * feature-flags.js), so a disabled feature's guards are boolean literals in
 * the bundle rather than a runtime lookup.
 */

/**
 * Speech voice control. Off unless features.json or
 * FEATURE_VOICE_CONTROL_INTERFACE enables it.
 */
export const FEATURE_VOICE_CONTROL_INTERFACE: boolean = Boolean(
    process.env.FEATURE_VOICE_CONTROL_INTERFACE,
);

/**
 * End-effector velocity limiter. Enforces Cartesian velocity limits on the tool.
 */

export const FEATURE_EE_VELOCITY_LIMITER: boolean = Boolean(
    process.env.FEATURE_EE_VELOCITY_LIMITER,
);

/** Pre-grasp: click an object in a camera view and the robot moves up to it. */
export const FEATURE_PREGRASP: boolean = Boolean(process.env.FEATURE_PREGRASP);

/**
 * Opus audio-snippet clip recording of voice inputs. Only meaningful when
 * FEATURE_VOICE_CONTROL_INTERFACE is also on.
 */

export const FEATURE_VOICE_INPUT_RECORDING: boolean = Boolean(
    process.env.FEATURE_VOICE_INPUT_RECORDING,
);

/** Offer ArUco tag localization when auto-localize fails (needs a calibrated tag). */
export const FEATURE_ARUCO_LOCALIZATION: boolean = Boolean(
    process.env.FEATURE_ARUCO_LOCALIZATION,
);
