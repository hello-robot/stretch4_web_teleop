/**
 * The same voice teleop as Classic (OpenAI Realtime, when the voice_control_interface
 * feature is on), for the Big Buttons and AI views. Voice commands that need Classic's
 * map or menus open Classic; the rest work here.
 */

import React, { useSyncExternalStore } from "react";
import {
    isVoiceControlEnabled,
    subscribeOperatorVoiceSvc,
} from "shared/operatorVoiceSession";
import { drinkLockFunctionProvider } from "../..";
import { FunctionProvider } from "../../function_providers/FunctionProvider";
import Toasts, { AddToastFn, useToasts } from "../../layout_components/Toasts";
import { ActionModeType } from "../../utils/component_definitions";
import type { ClassicIntent } from "../OperatorShell";

const VoiceCommandAssistant = React.lazy(
    () => import("../../static_components/VoiceCommandAssistant")
);

const unavailable = (what: string) => ({
    ok: false,
    detail: `${what} is in the Classic view. Say "switch to AutoNav" or open Classic.`,
});

/** Toasts for the view, plus the voice session when the robot offers voice. */
export const VoiceTeleopHost = ({
    setActionMode,
    openClassic,
    addToastRef,
}: {
    setActionMode: (mode: ActionModeType) => void;
    openClassic: (intent?: ClassicIntent) => void;
    /** Receives the view's addToast, so the view can show toasts too. */
    addToastRef?: React.MutableRefObject<AddToastFn | undefined>;
}) => {
    const { toasts, toastsSet, addToast } = useToasts();
    if (addToastRef) addToastRef.current = addToast;
    const voiceSvc = useSyncExternalStore(
        subscribeOperatorVoiceSvc,
        isVoiceControlEnabled
    );

    return (
        <>
            <Toasts toasts={toasts} toastsSet={toastsSet} />
            {voiceSvc ? (
                <React.Suspense fallback={null}>
                    <VoiceCommandAssistant
                        setActionMode={setActionMode}
                        addToast={addToast}
                        onSwitchScene={(scene) => {
                            FunctionProvider.stopAllActions(true);
                            if (scene === "autonav") openClassic("autonav");
                        }}
                        onSetSavedLocationsModal={() =>
                            unavailable("Saved Locations")
                        }
                        onSetSavedPosesModal={(action) => {
                            if (action === "open") openClassic("saved-poses");
                            return {
                                ok: action === "open",
                                detail:
                                    action === "open"
                                        ? "Opened Saved Poses in Classic."
                                        : "Saved Poses is not open.",
                            };
                        }}
                        onSetMainMenu={() => unavailable("The Main Menu")}
                        onSetFlyingGripperMode={() =>
                            unavailable("Flying Gripper")
                        }
                        isFlyingGripperActive={false}
                        onSetDrinkLock={(action) => {
                            if (!FunctionProvider.robotIsConnected()) {
                                return {
                                    ok: false,
                                    detail: "Robot is disconnected; cannot change DrinkLock.",
                                };
                            }
                            const enabled = action === "on";
                            drinkLockFunctionProvider.setDrinkLock(enabled);
                            return {
                                ok: true,
                                enabled,
                                detail: enabled
                                    ? "DrinkLock enabled"
                                    : "DrinkLock unlocked",
                            };
                        }}
                        onControlAutoNav={() => unavailable("AutoNav")}
                        onCancelAutoNavOnStop={() => ({
                            ok: false,
                            detail: "AutoNav is not running.",
                        })}
                        onGetAutoNavSavedPoseNames={() => null}
                        onLoadAutoNavLocation={() => unavailable("AutoNav")}
                        onSaveSelectedGoal={() =>
                            unavailable("Saving a location")
                        }
                    />
                </React.Suspense>
            ) : null}
        </>
    );
};
