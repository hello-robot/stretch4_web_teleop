/**
 * Settings of the new views, kept per browser in localStorage: how the Big Buttons
 * view shows its controls, and the drive settings (speed, action mode) every view
 * shares with Classic through FunctionProvider and the saved layout.
 */

import React from "react";
import { FunctionProvider } from "../../function_providers/FunctionProvider";
import { StorageHandler } from "../../storage_handler/StorageHandler";
import {
    ActionModeType,
    LayoutDefinition,
} from "../../utils/component_definitions";
import type { MotionGroup } from "./MotionPad";

export type ControlDisplay = "buttons" | "keyboard" | "both";
export type ButtonSize = "m" | "l" | "xl";

export interface ViewSettings {
    /** Big buttons, the keyboard panel, or both. */
    controls: ControlDisplay;
    buttonSize: ButtonSize;
    /** Names under the icons. Voice Control reads them either way. */
    showLabels: boolean;
    showKeyHints: boolean;
    /** Dwell to press, for head pointers and eye trackers. */
    dwell: boolean;
    dwellMs: number;
    groups: Record<MotionGroup, boolean>;
    /** Which side of the camera the controls sit on, on wide screens. */
    controlsSide: "left" | "right";
    showInsetCamera: boolean;
    /** The 3D view: the robot in the head cameras' point clouds. */
    show3D: boolean;
    /** How opaque AI Assist's chat background is: 0.2, 0.4 or 0.7. */
    chatOpacity: number;
    /** Keyboard and gamepad drive the robot in the Big Buttons view. */
    keyboardEnabled: boolean;
    gamepadEnabled: boolean;
}

const STORAGE_KEY = "stretch4.views.settings.v1";

const finePointer = () =>
    typeof window !== "undefined" &&
    window.matchMedia?.("(pointer: fine)").matches;

export const DEFAULT_VIEW_SETTINGS: ViewSettings = {
    controls: "buttons",
    buttonSize: "l",
    showLabels: true,
    showKeyHints: finePointer(),
    dwell: false,
    dwellMs: 900,
    groups: { base: true, arm: true, wrist: true, gripper: true },
    controlsSide: "right",
    showInsetCamera: true,
    show3D: true,
    chatOpacity: 0.4,
    keyboardEnabled: true,
    gamepadEnabled: true,
};

function load(): ViewSettings {
    try {
        const saved = JSON.parse(
            window.localStorage.getItem(STORAGE_KEY) ?? "{}"
        );
        return {
            ...DEFAULT_VIEW_SETTINGS,
            ...saved,
            groups: {
                ...DEFAULT_VIEW_SETTINGS.groups,
                ...(saved?.groups ?? {}),
            },
        };
    } catch {
        return DEFAULT_VIEW_SETTINGS;
    }
}

let settings = load();
const listeners = new Set<() => void>();

export function updateViewSettings(patch: Partial<ViewSettings>) {
    settings = { ...settings, ...patch };
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
        // Private mode: settings last until the page closes.
    }
    listeners.forEach((listener) => listener());
}

export function resetViewSettings() {
    updateViewSettings(DEFAULT_VIEW_SETTINGS);
}

export function useViewSettings(): ViewSettings {
    return React.useSyncExternalStore(
        (listener) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        () => settings,
        () => settings
    );
}

/**
 * Speed and action mode, shared with Classic: FunctionProvider holds them, and the
 * action mode is saved in the layout as Classic saves it.
 */
export function useDriveSettings(
    layout: LayoutDefinition,
    storageHandler: StorageHandler
) {
    const [speed, setSpeedState] = React.useState(
        () => FunctionProvider.velocityScale
    );
    const [actionMode, setActionModeState] = React.useState<ActionModeType>(
        () =>
            FunctionProvider.actionMode ??
            layout.actionMode ??
            ActionModeType.PressAndHold
    );
    const setSpeed = React.useCallback((scale: number) => {
        FunctionProvider.velocityScale = scale;
        setSpeedState(FunctionProvider.velocityScale);
    }, []);
    const setActionMode = React.useCallback(
        (mode: ActionModeType) => {
            FunctionProvider.stopAllActions(true);
            FunctionProvider.actionMode = mode;
            layout.actionMode = mode;
            setActionModeState(mode);
            storageHandler.saveCurrentLayout(layout);
        },
        [layout, storageHandler]
    );
    return { speed, setSpeed, actionMode, setActionMode };
}

/** True below the width where everything fits side by side. */
export function useNarrow(breakpoint = 900): boolean {
    const query = `(max-width: ${breakpoint - 1}px)`;
    const [narrow, setNarrow] = React.useState(
        () => window.matchMedia(query).matches
    );
    React.useEffect(() => {
        const media = window.matchMedia(query);
        const onChange = () => setNarrow(media.matches);
        media.addEventListener("change", onChange);
        onChange();
        return () => media.removeEventListener("change", onChange);
    }, [query]);
    return narrow;
}
