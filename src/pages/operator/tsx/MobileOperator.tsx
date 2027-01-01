import "operator/css/MobileOperator.css";
import antiCollisionIcon from "operator/icons/IconAntiCollision.png";
import drinkLockIcon from "operator/icons/IconDrink.svg";
import { default as React, useState, useSyncExternalStore } from "react";
import {
    isVoiceControlEnabled,
    subscribeOperatorVoiceSvc,
} from "shared/operatorVoiceSession";
import { usePregraspPick } from "./react_hooks/usePregraspPick";
import {
    ActionState,
    ActionState as MoveBaseState,
    RemoteStream,
    ToolMetadata,
} from "shared/util";
import {
    buttonFunctionProvider,
    collisionAvoidanceFunctionProvider,
    drinkLockFunctionProvider,
    homeTheRobotFunctionProvider,
    mapFunctionProvider,
    movementRecorderFunctionProvider,
    pregraspFunctionProvider,
    runStopFunctionProvider,
    subscribeToolMetadata,
    underMapFunctionProvider,
} from ".";
import {
    ButtonPadButton,
    ButtonState,
    ButtonStateMap,
} from "./function_providers/ButtonFunctionProvider";
import { FunctionProvider } from "./function_providers/FunctionProvider";
import { ButtonPad } from "./layout_components/ButtonPad";
import { SharedState } from "./layout_components/CustomizableComponent";
import type {
    AutoNavNavControlResult,
    AutoNavNavControls,
} from "./layout_components/FooterAutoNav";
import PilotMode from "./layout_components/PilotMode";
import { StorageHandler } from "./storage_handler/StorageHandler";
import {
    ActionModeType,
    ButtonPadIdMobile,
    CameraViewId,
    ComponentType,
    LayoutDefinition,
    PilotButtonPadType
} from "./utils/component_definitions";
// import Swipe from "./static_components/Swipe";
import SwipeableViews from "react-swipeable-views";
import { TabGroup } from "./basic_components/TabGroup";
import AutoNav, { MapFunction } from "./layout_components/AutoNav";

import { DrinkLockBanner } from "./basic_components/DrinkLockBanner";
import { HomingBanner } from "./basic_components/HomingBanner";
import { AutoNavBanner } from "./basic_components/AutoNavBanner";
import FooterGlobal from "./layout_components/FooterGlobal";
import GripperCamPIP from "./layout_components/GripperCamPIP";
import { Classic3DPip } from "./views/shared/Classic3DPip";
import Toasts, { useToasts } from "./layout_components/Toasts";
import { useExclusiveModal } from "./react_hooks/useExclusiveModal";
import type {
    ControlAutoNavAction,
    ControlAutoNavResult,
    DrinkLockAction,
    FlyingGripperModeAction,
    LoadAutoNavLocationResult,
    MainMenuAction,
    SavedLocationsModalAction,
    SetDrinkLockResult,
    SetFlyingGripperModeResult,
    SetMainMenuResult,
    SetSavedLocationsModalResult,
} from "./voice/constants";

// @flag voice_control_interface
// Loaded lazily so the Realtime session, microphone capture, and the voice
// tool runners stay out of the operator bundle's initial chunk. The chunk is
// never requested while isVoiceControlEnabled() is false.
const VoiceCommandAssistant = React.lazy(
    () => import("./static_components/VoiceCommandAssistant")
);

/** Operator interface webpage */
export const MobileOperator = (props: {
    remoteStreams: Map<string, RemoteStream>;
    layout: LayoutDefinition;
    storageHandler: StorageHandler;
    /** Open on the map or the saved poses, when another view sends the operator here. */
    initialIntent?: "autonav" | "saved-poses";
}) => {
    const [buttonCollision, setButtonCollision] = React.useState<
        ButtonPadButton[]
    >([]);
    const [moveBaseState, setMoveBaseState] = React.useState<MoveBaseState>();
    const [autoDockState, setAutoDockState] = React.useState<ActionState>();
    const [undockState, setUndockState] = React.useState<ActionState>();
    const [pregraspState, setPregraspState] = React.useState<ActionState>();
    // True while the next click on a camera view picks an object to move to.
    const [isPickingPregrasp, setIsPickingPregrasp] = useState(false);
    const [playbackPosesState, setPlaybackPosesState] = React.useState<ActionState>(undefined);
    const [cameraID, setCameraID] = React.useState<CameraViewId>(
        CameraViewId.overhead
    );
    const [velocityScale, setVelocityScale] = React.useState<number>(
        FunctionProvider.velocityScale
    );
    const applyVelocityScale = React.useCallback((scale: number) => {
        FunctionProvider.velocityScale = scale;
        setVelocityScale(FunctionProvider.velocityScale);
    }, []);
    const [activeMainGroupTab, setActiveMainGroupTab] =
        React.useState<number>(0);
    const [activeControlTab, setActiveControlTab] = React.useState<number>(0);
    const [depthSensing, setDepthSensing] = React.useState<boolean>(false);
    const [showAlert, setShowAlert] = React.useState<boolean>(true);
    const [idxFixedRecordingPlaying, idxFixedRecordingPlayingSet] = React.useState<number>(-1);

    // Manage the blurring+darkening of the camera feed
    const [isCameraVeilVisible, isCameraVeilVisibleSet] = useState(false);

    // Track homed state in local React state
    const [robotIsHomed, robotIsHomedSet] = useState<boolean>(true);
    // Track runstop state in local React state
    const [isRunStopped, isRunStoppedSet] = useState<boolean>(false);
    // Track DrinkLock state in local React state
    const [isDrinkLocked, isDrinkLockedSet] = useState<boolean>(false);
    const [collisionAvoidance, collisionAvoidanceSet] = useState(
        () => collisionAvoidanceFunctionProvider.getState()
    );
    React.useEffect(
        () => collisionAvoidanceFunctionProvider.setStateChangeCallback(collisionAvoidanceSet),
        []
    );
    // Track tool metadata in local React state so MobileOperator (and its
    // descendants, e.g. ButtonPad) re-render when the attached tool changes
    const [toolMetadata, toolMetadataSet] = useState<ToolMetadata | undefined>(
        undefined,
    );
    React.useEffect(() => subscribeToolMetadata(toolMetadataSet), []);
    // True once `HomingBanner` has fully dismissed (after success strip + exit), not merely `robotIsHomed`
    const [homingBannerDismissed, homingBannerDismissedSet] =
        useState(false);

    // When the robot is homed, update local React state `robotIsHomed` to `true`
    React.useEffect(() => {
        homeTheRobotFunctionProvider.setIsHomedCallback(robotIsHomedSet);
    }, []);

    // When the robot runstop state changes, update local React state `isRunStopped`
    React.useEffect(() => {
        return runStopFunctionProvider.setRunStopStateChangeCallback(
            isRunStoppedSet
        );
    }, []);

    // When DrinkLock state changes, update local React state `isDrinkLocked`
    React.useEffect(() => {
        return drinkLockFunctionProvider.setDrinkLockStateChangeCallback(
            isDrinkLockedSet
        );
    }, []);

    // State for swipeable views
    const [swipeableViewsIdx, swipeableViewsIdxSet] = useState<number>(0);
    const [swipeableViewsStyles, swipeableViewsStylesSet] = useState([
        { filter: "brightness(1) blur(0px)" },
        { filter: "brightness(1) blur(0px)" },
    ]);

    // State for selected scene
    const [sceneSelected, setSceneSelected] = useState<string>("pilot-mode");
    const showCollisionStatus =
        sceneSelected === "pilot-mode" &&
        collisionAvoidance.collisionMonitorActive &&
        collisionAvoidance.enabled;
    const showViewportStatus = showCollisionStatus || isDrinkLocked;
    const operatorBodyRef = React.useRef<HTMLDivElement>(null);
    React.useLayoutEffect(() => {
        const body = operatorBodyRef.current;
        if (!body || swipeableViewsIdx !== 0) return;

        // The status bar changes the camera's rendered width as it opens.
        const camera = body.querySelector<HTMLVideoElement>(
            ".pilot-video-stage .simple-video-canvas"
        );
        if (!camera) return;

        const updateWidth = () => {
            const { width } = camera.getBoundingClientRect();
            if (width > 0) body.style.setProperty("--drink-lock-scene-width", `${width}px`);
        };
        updateWidth();
        const observer = new ResizeObserver(updateWidth);
        observer.observe(camera);
        return () => {
            observer.disconnect();
            body.style.removeProperty("--drink-lock-scene-width");
        };
    }, [swipeableViewsIdx]);
    // AutoNav map taps place the robot's pose (seed localization) instead of a goal.
    const [isSettingRobotPose, isSettingRobotPoseSet] = useState<boolean>(false);
    /** Live scene for voice tools (connect opts capture callbacks, not render values). */
    const sceneSelectedRef = React.useRef(sceneSelected);
    sceneSelectedRef.current = sceneSelected;

    // Saved Locations modal (owned here so voice can open/close with AutoNav gate)
    const [isModalLocationsMenuVisible, isModalLocationsMenuVisibleSet] =
        useState(false);

    // Main Menu (owned here so voice can open/close via Realtime tool)
    const [isMainMenuOpen, isMainMenuOpenSet] = useState(false);
    // Apply exclusive modal to prevent multiple modals
    useExclusiveModal(isMainMenuOpen, () => isMainMenuOpenSet(false));
    useExclusiveModal(isModalLocationsMenuVisible, () =>
        isModalLocationsMenuVisibleSet(false),
    );

    React.useEffect(() => {
        if (isMainMenuOpen || isCameraVeilVisible) {
            FunctionProvider.stopAllActions(true);
        }
    }, [isMainMenuOpen, isCameraVeilVisible]);

    /** Imperative Start/Stop from FooterAutoNav for voice control_autonav. */
    const autoNavNavControlsRef = React.useRef<AutoNavNavControls | null>(null);
    const registerAutoNavNavControls = React.useCallback(
        (controls: AutoNavNavControls | null) => {
            autoNavNavControlsRef.current = controls;
        },
        [],
    );

    // GripperPIP
    const [isGripperCamPIPViz, isGripperCamPIPVizSet] = useState<boolean>(true);
    const [isGripperCamLarge, isGripperCamLargeSet] = useState<boolean>(false);

    // Flying gripper: Pilot-only overlay where the gripper cam becomes the hero
    // view. Session-only, never persisted.
    const [isFlyingGripper, isFlyingGripperSet] = useState(false);
    const setFlyingGripper = React.useCallback((flying: boolean) => {
        // Never carry an in-flight press across a pad swap.
        FunctionProvider.stopAllActions(true);
        isFlyingGripperSet(flying);
    }, []);
    const enterFlyingGripper = React.useCallback(
        () => setFlyingGripper(true),
        [setFlyingGripper],
    );
    const exitFlyingGripper = React.useCallback(
        () => setFlyingGripper(false),
        [setFlyingGripper],
    );

    const handleSetFlyingGripperMode = React.useCallback(
        (action: FlyingGripperModeAction): SetFlyingGripperModeResult => {
            if (action === "open") {
                if (drinkLockFunctionProvider.getDrinkLockState()) {
                    return {
                        ok: false,
                        detail: "DrinkLock is enabled. Unlock DrinkLock in Main Menu to use Flying Gripper.",
                    };
                }
                if (sceneSelectedRef.current !== "pilot-mode" || swipeableViewsIdx !== 0) {
                    swipeableViewsIdxSet(0);
                    setSceneSelected("pilot-mode");
                }
                setFlyingGripper(true);
                return {
                    ok: true,
                    detail: "Opened Flying Gripper mode.",
                };
            } else {
                setFlyingGripper(false);
                return {
                    ok: true,
                    detail: "Closed Flying Gripper mode.",
                };
            }
        },
        [setFlyingGripper, swipeableViewsIdx],
    );

    // Engaging DrinkLock exits Flying Gripper so task-space motion cannot stay active.
    React.useEffect(() => {
        if (isDrinkLocked && isFlyingGripper) {
            setFlyingGripper(false);
        }
    }, [isDrinkLocked, isFlyingGripper, setFlyingGripper]);

    const handleSetDrinkLock = React.useCallback(
        (action: DrinkLockAction): SetDrinkLockResult => {
            if (!FunctionProvider.robotIsConnected()) {
                return {
                    ok: false,
                    detail: "Robot is disconnected; cannot change DrinkLock.",
                };
            }
            const nextEnabled = action === "on";
            drinkLockFunctionProvider.setDrinkLock(nextEnabled);
            return {
                ok: true,
                enabled: nextEnabled,
                detail: nextEnabled
                    ? "DrinkLock enabled"
                    : "DrinkLock unlocked",
            };
        },
        [],
    );

    // Leaving Pilot (scene or slide) stops any active motion and drops flying
    // gripper so AutoNav never sits on top of it.
    React.useEffect(() => {
        FunctionProvider.stopAllActions(true);
        if (
            isFlyingGripper &&
            (sceneSelected !== "pilot-mode" || swipeableViewsIdx !== 0)
        ) {
            setFlyingGripper(false);
        }
    }, [isFlyingGripper, sceneSelected, swipeableViewsIdx, setFlyingGripper]);

    const { toasts, toastsSet, addToast } = useToasts();

    // Close Saved Locations when leaving AutoNav
    React.useEffect(() => {
        if (sceneSelected !== "autonav") {
            isModalLocationsMenuVisibleSet(false);
        }
    }, [sceneSelected]);

    const handleSetMainMenu = React.useCallback(
        (action: MainMenuAction): SetMainMenuResult => {
            if (action === "open") {
                FunctionProvider.stopAllActions(true);
            }
            isMainMenuOpenSet(action === "open");
            return {
                ok: true,
                detail:
                    action === "open"
                        ? "Opened Main Menu."
                        : "Closed Main Menu.",
            };
        },
        [],
    );

    const handleSetSavedPosesModal = React.useCallback(
        (action: SavedLocationsModalAction): SetSavedLocationsModalResult => {
            if (action === "open") {
                FunctionProvider.stopAllActions(true);
            }
            movementRecorderFunctionProvider.setModalOpen(action === "open");
            return {
                ok: true,
                detail:
                    action === "open"
                        ? "Opened Saved Poses."
                        : "Closed Saved Poses.",
            };
        },
        [],
    );

    /** Bare stop / stop_motion: cancel only if AutoNav is actively navigating. */
    const handleCancelAutoNavOnStop =
        React.useCallback((): ControlAutoNavResult => {
            const controls = autoNavNavControlsRef.current;
            if (!controls) {
                underMapFunctionProvider?.cancelGoal(true);
                return {
                    ok: false,
                    detail: "AutoNav is not ready.",
                };
            }
            const result = controls.cancel(true);
            if (!result.ok) {
                underMapFunctionProvider?.cancelGoal(true);
            }
            return result;
        }, []);

    const handleGetAutoNavSavedPoseNames = React.useCallback(():
        | string[]
        | null => {
        if (sceneSelectedRef.current !== "autonav") {
            return null;
        }
        const controls = autoNavNavControlsRef.current;
        if (!controls) {
            return null;
        }
        return controls.getSavedPoseNames();
    }, []);

    const handleSaveSelectedGoal = React.useCallback(
        (label: string): AutoNavNavControlResult => {
            if (sceneSelectedRef.current !== "autonav") {
                return {
                    ok: false,
                    detail: "Saving a location is only available in AutoNav",
                };
            }
            const controls = autoNavNavControlsRef.current;
            if (!controls) {
                return {
                    ok: false,
                    detail: "AutoNav is not ready.",
                };
            }
            return controls.saveSelectedGoal(label);
        },
        [],
    );

    const handleLoadAutoNavLocation = React.useCallback(
        (poseName: string): LoadAutoNavLocationResult => {
            if (sceneSelectedRef.current !== "autonav") {
                return {
                    ok: false,
                    detail: "AutoNav location loading is only available in AutoNav",
                };
            }
            const controls = autoNavNavControlsRef.current;
            if (!controls) {
                return {
                    ok: false,
                    detail: "AutoNav is not ready.",
                };
            }
            const result = controls.loadLocation(poseName);
            return result.ok
                ? { ok: true, detail: result.detail, label: poseName }
                : { ok: false, detail: result.detail };
        },
        [],
    );

    const handleSetSavedLocationsModal = React.useCallback(
        (action: SavedLocationsModalAction): SetSavedLocationsModalResult => {
            if (sceneSelectedRef.current !== "autonav") {
                return {
                    ok: false,
                    detail: "Saved Locations is only available in AutoNav",
                };
            }
            isModalLocationsMenuVisibleSet(action === "open");
            return {
                ok: true,
                detail:
                    action === "open"
                        ? "Opened Saved Locations."
                        : "Closed Saved Locations.",
            };
        },
        [],
    );

    const handleControlAutoNav = React.useCallback(
        (action: ControlAutoNavAction): ControlAutoNavResult => {
            if (sceneSelectedRef.current !== "autonav") {
                return {
                    ok: false,
                    detail: "AutoNav controls are only available in AutoNav",
                };
            }
            const controls = autoNavNavControlsRef.current;
            if (!controls) {
                return {
                    ok: false,
                    detail: "AutoNav is not ready.",
                };
            }
            return action === "start" ? controls.start() : controls.cancel();
        },
        [],
    );

    React.useEffect(() => {
        if (props.initialIntent === "autonav") {
            setSceneSelected("autonav");
            swipeableViewsIdxSet(1);
        } else if (props.initialIntent === "saved-poses") {
            movementRecorderFunctionProvider.setModalOpen(true);
        }
    }, [props.initialIntent]);

    const alertTimeoutDuration = 100; // milliseconds
    React.useEffect(() => {
        setTimeout(function () {
            setShowAlert(false);
        }, 5000);
    }, []);

    // Just used as a flag to force the operator to rerender when the button state map
    // has been updated. This is a React anti-pattern that prob should be addressed
    // at some point.
    const [buttonStateMapRerender, setButtonStateMapRerender] =
        React.useState<boolean>(false);
    const buttonStateMap = React.useRef<ButtonStateMap>();
    function operatorCallback(bsm: ButtonStateMap) {
        let collisionButtons: ButtonPadButton[] = [];
        bsm.forEach((state, button) => {
            if (state == ButtonState.Collision) collisionButtons.push(button);
        });
        setButtonCollision(collisionButtons);
        buttonStateMap.current = new Map(bsm);
        setButtonStateMapRerender((prev) => !prev);
    }
    buttonFunctionProvider.setOperatorCallback(operatorCallback);

    const layout = React.useRef<LayoutDefinition>(props.layout);
    const [actionMode, actionModeSet] = React.useState<ActionModeType>(
        props.layout.actionMode ??
            FunctionProvider.actionMode ??
            ActionModeType.PressAndHold,
    );
    const [pilotControlsCurrent, pilotControlsCurrentSet] =
        React.useState<PilotButtonPadType>(
            (props.layout.pilotControlsCurrent as PilotButtonPadType) ??
                FunctionProvider.pilotControlsCurrent,
        );

    /** Rerenders the operator */
    function updateLayout() {
        console.log("update layout");
        setButtonStateMapRerender(!buttonStateMapRerender);
    }
    /**
     * Updates the action mode in the layout (visually) and in the function
     * provider (functionally).
     */
    const setActionMode = React.useCallback(
        (nextActionMode: ActionModeType) => {
            FunctionProvider.stopAllActions(true);
            layout.current.actionMode = nextActionMode;
            FunctionProvider.actionMode = nextActionMode;
            actionModeSet(nextActionMode);
            props.storageHandler.saveCurrentLayout(layout.current);
        },
        [props.storageHandler],
    );

    const setPilotControlsCurrent = React.useCallback(
        (nextPilotControls: string) => {
            FunctionProvider.stopAllActions(true);
            const nextPad = nextPilotControls as PilotButtonPadType;
            layout.current.pilotControlsCurrent = nextPad;
            FunctionProvider.pilotControlsCurrent = nextPad;
            pilotControlsCurrentSet(nextPad);
            props.storageHandler.saveCurrentLayout(layout.current);
        },
        [props.storageHandler],
    );

    function moveBaseStateCallback(state: MoveBaseState) {
        setMoveBaseState(state);
    }
    underMapFunctionProvider.setOperatorCallback(moveBaseStateCallback);
    let moveBaseAlertTimeout: NodeJS.Timeout;
    React.useEffect(() => {
        if (moveBaseState && moveBaseState.alert_type != "info") {
            if (moveBaseAlertTimeout) clearTimeout(moveBaseAlertTimeout);
            moveBaseAlertTimeout = setTimeout(() => {
                setMoveBaseState(undefined);
            }, 5000);
        }
    }, [moveBaseState]);

    React.useEffect(() => {
        const clearTimeouts = new Map<
            string,
            ReturnType<typeof setTimeout> | undefined
        >();
        const showStatus =
            (
                name: string,
                setState: (state: ActionState | undefined) => void,
            ) =>
            (state: ActionState) => {
                clearTimeout(clearTimeouts.get(name));
                clearTimeouts.set(name, undefined);
                setState(state);
                if (state.alert_type === "info") {
                    isCameraVeilVisibleSet(true);
                    return;
                }
                const holdMs = state.alert_type === "error" ? 4000 : 1500;
                clearTimeouts.set(
                    name,
                    setTimeout(() => {
                        setState(undefined);
                        clearTimeouts.delete(name);
                        if (clearTimeouts.size === 0) {
                            isCameraVeilVisibleSet(false);
                        }
                    }, holdMs),
                );
            };
        const unsubscribeAutoDock = mapFunctionProvider.setAutoDockCallback(
            showStatus("autoDock", setAutoDockState),
        );
        const unsubscribeUndock = mapFunctionProvider.setUndockCallback(
            showStatus("undock", setUndockState),
        );
        const unsubscribePregrasp =
            pregraspFunctionProvider.setPregraspCallback(
                showStatus("pregrasp", setPregraspState),
            );
        return () => {
            unsubscribeAutoDock();
            unsubscribeUndock();
            unsubscribePregrasp();
            clearTimeouts.forEach((timeout) => clearTimeout(timeout));
        };
    }, []);

    const handleStopAutoDock = React.useCallback(() => {
        const stopAutoDock = mapFunctionProvider?.provideFunctions(
            MapFunction.StopAutoDock,
        ) as (() => void) | undefined;
        stopAutoDock?.();
    }, []);

    const handleStopUndock = React.useCallback(() => {
        const stopUndock = mapFunctionProvider?.provideFunctions(
            MapFunction.StopUndock,
        ) as (() => void) | undefined;
        stopUndock?.();
    }, []);

    const pregraspPick = usePregraspPick(
        pregraspFunctionProvider,
        isPickingPregrasp,
        () => setIsPickingPregrasp(false),
    );
    // Anything that covers the camera views, or stops the robot, ends picking.
    React.useEffect(() => {
        if (
            isMainMenuOpen ||
            isCameraVeilVisible ||
            isRunStopped ||
            swipeableViewsIdx !== 0
        ) {
            setIsPickingPregrasp(false);
        }
    }, [isMainMenuOpen, isCameraVeilVisible, isRunStopped, swipeableViewsIdx]);

    // Callback for when the move base state is updated (e.g., the ROS2 action returns)
    // Used to render alerts to the operator.
    function playbackPosesCallback(state: ActionState) {
        setPlaybackPosesState(state);
    }
    movementRecorderFunctionProvider.setOperatorCallback(playbackPosesCallback);
    let playbackPosesAlertTimeout: NodeJS.Timeout;
    React.useEffect(() => {
        if (playbackPosesState && playbackPosesState.alert_type != "info") {
            if (playbackPosesAlertTimeout) clearTimeout(playbackPosesAlertTimeout);
            playbackPosesAlertTimeout = setTimeout(() => {
                setPlaybackPosesState(undefined);
            }, alertTimeoutDuration);
        }
    }, [playbackPosesState]);

    let remoteStreams = props.remoteStreams;

    /** State passed from the operator and shared by all components */
    const sharedState: SharedState = {
        customizing: false,
        onSelect: () => { },
        remoteStreams: remoteStreams,
        selectedPath: "deselected",
        dropZoneState: {
            onDrop: () => { },
            selectedDefinition: undefined,
        },
        buttonStateMap: buttonStateMap.current,
        hideLabels: false,
        toolMetadata: toolMetadata,
        robotIsHomed: robotIsHomed,
        isRunStopped: isRunStopped,
        isDrinkLocked: isDrinkLocked,
        playbackPosesState: playbackPosesState,
        idxFixedRecordingPlaying: idxFixedRecordingPlaying,
        idxFixedRecordingPlayingSet: idxFixedRecordingPlayingSet,
    };

    const buttonPad = (show: boolean) => {
        return show ? (
            <React.Fragment key={"drive-mode"}>
                <ButtonPad
                    {...{
                        path: "",
                        definition: {
                            type: ComponentType.ButtonPad,
                            id: ButtonPadIdMobile.OmniDrive,
                        },
                        sharedState: sharedState,
                        overlay: false,
                        aspectRatio: 3.35,
                        isCameraVeilVisible: isCameraVeilVisible,
                        pilotControlsCurrent: pilotControlsCurrent,
                    }}
                />
            </React.Fragment>
        ) : (
            <></>
        );
    };

    const controlModes = (show: boolean) => {
        return show ? (
            <TabGroup
                tabLabels={[""]}
                tabContent={[buttonPad]}
                startIdx={activeControlTab}
                onChange={(index: number) => setActiveControlTab(index)}
                pill={true}
                key={"controls-group"}
            />
        ) : (
            <></>
        );
    };

    // @flag voice_control_interface
    const voiceSvc = useSyncExternalStore(
        subscribeOperatorVoiceSvc,
        isVoiceControlEnabled,
    );

    return (
        <div id="mobile-operator" onContextMenu={(e) => e.preventDefault()}>
            <AutoNavBanner moveBaseState={moveBaseState} />
            <Toasts toasts={toasts} toastsSet={toastsSet} />
            {/* @flag voice_control_interface */}
            {voiceSvc ? (
                <React.Suspense fallback={null}>
                    <VoiceCommandAssistant
                        setActionMode={setActionMode}
                        addToast={addToast}
                        onSwitchScene={(scene) => {
                            FunctionProvider.stopAllActions(true);
                            if (scene === "pilot") {
                                swipeableViewsIdxSet(0);
                                setSceneSelected("pilot-mode");
                            } else {
                                setSceneSelected("autonav");
                                swipeableViewsIdxSet(1);
                            }
                        }}
                        onSetSavedLocationsModal={handleSetSavedLocationsModal}
                        onSetSavedPosesModal={handleSetSavedPosesModal}
                        onSetMainMenu={handleSetMainMenu}
                        onControlAutoNav={handleControlAutoNav}
                        onCancelAutoNavOnStop={handleCancelAutoNavOnStop}
                        onGetAutoNavSavedPoseNames={handleGetAutoNavSavedPoseNames}
                        onLoadAutoNavLocation={handleLoadAutoNavLocation}
                        onSaveSelectedGoal={handleSaveSelectedGoal}
                        onSetFlyingGripperMode={handleSetFlyingGripperMode}
                        isFlyingGripperActive={isFlyingGripper}
                        onSetDrinkLock={handleSetDrinkLock}
                    />
                </React.Suspense>
            ) : null}
            <HomingBanner
                robotIsHomed={robotIsHomed}
                isRunStopped={isRunStopped}
                isDrinkLocked={isDrinkLocked}
                homingBannerDismissedSet={homingBannerDismissedSet}
            />
            <div
                id="mobile-operator-body"
                ref={operatorBodyRef}
                className={showViewportStatus ? "viewport-status-on" : undefined}
            >
                <div className="viewport-status-bar">
                    <span
                        className={`viewport-status-item${showCollisionStatus ? " is-on" : ""}`}
                        aria-hidden={!showCollisionStatus}
                    >
                        <img src={antiCollisionIcon} alt="Collision Detection on" />
                    </span>
                    <span
                        className={`viewport-status-item viewport-status-item--drink${isDrinkLocked ? " is-on" : ""}`}
                        aria-hidden={!isDrinkLocked}
                    >
                        <img src={drinkLockIcon} alt="DrinkLock on" />
                    </span>
                </div>
                <DrinkLockBanner isDrinkLocked={isDrinkLocked} />
                <SwipeableViews
                    className="swipeable-views"
                    index={swipeableViewsIdx}
                    onChangeIndex={(idx: number) => swipeableViewsIdxSet(idx)}
                    // Disable touch events. Scenes are always programmatically changed.
                    disabled
                    // Disable mouse events. Scenes are always programmatically changed.
                    enableMouseEvents={false}
                    containerStyle={{ height: "100%" }}
                    slideStyle={{ overflowX: "hidden", position: "relative" }}
                    springConfig={{
                        duration: "0.2s",
                        easeFunction: "cubic-bezier(0.15, 0.3, 0.25, 1)",
                        delay: "0s",
                    }}
                    // This "style" prop is required...
                    // CSS via "className" won't be applied.
                    style={{ overflowX: "visible", height: "100%" }}
                    // Handler for animation brightness/blur fx
                    // as user is swiping between views
                    onSwitching={(slideOffset, type) => {
                        if (type === "move") {
                            // Calculate filter values based on slide offset
                            const newStyles = swipeableViewsStyles.map(
                                (style, index) => {
                                    // Determine the position of each slide relative to the active slide
                                    const relativePosition =
                                        index - slideOffset;
                                    const absPosition =
                                        Math.abs(relativePosition);

                                    // Apply brightness and blur: reduce brightness and increase blur as slides move away
                                    const brightness = Math.max(
                                        0.2,
                                        1 - absPosition * 0.7
                                    ); // Min brightness 0.5
                                    const blur = Math.min(10, absPosition * 5); // Max blur 5px

                                    return {
                                        filter: `brightness(${brightness}) blur(${blur}px)`,
                                    };
                                }
                            );
                            swipeableViewsStylesSet(newStyles);
                        } else if (type === "end") {
                            // Reset styles when transition ends
                            const newStyles = swipeableViewsStyles.map(() => ({
                                filter: "brightness(1) blur(0px)",
                            }));
                            swipeableViewsStylesSet(newStyles);
                        }
                    }}
                >
                    <div
                        style={swipeableViewsStyles[0]}
                        className="pilot-mode-wrapper"
                        aria-hidden={swipeableViewsIdx !== 0}
                    >
                        <PilotMode
                            cameraID={cameraID}
                            setCameraID={setCameraID}
                            remoteStreams={remoteStreams}
                            isCameraVeilVisible={isCameraVeilVisible}
                            tabContent={[controlModes]}
                            activeMainGroupTab={activeMainGroupTab}
                            setActiveMainGroupTab={setActiveMainGroupTab}
                            velocityScale={velocityScale}
                            onVelocityScaleChange={applyVelocityScale}
                            actionMode={actionMode}
                            setActionMode={setActionMode}
                            pilotControlsCurrent={pilotControlsCurrent}
                            setPilotControlsCurrent={setPilotControlsCurrent}
                            isCameraVeilVisibleSet={isCameraVeilVisibleSet}
                            swipeableViewsIdxSet={swipeableViewsIdxSet}
                            sceneSelected={sceneSelected}
                            onSceneSelectedChange={setSceneSelected}
                            sharedState={sharedState}
                            isFlyingGripper={isFlyingGripper}
                            onExitFlyingGripper={exitFlyingGripper}
                            autoDockState={autoDockState}
                            onStopAutoDock={handleStopAutoDock}
                            undockState={undockState}
                            onStopUndock={handleStopUndock}
                            pregraspState={pregraspState}
                            onStopPregrasp={() =>
                                pregraspFunctionProvider.stop()
                            }
                            isPickingPregrasp={isPickingPregrasp}
                            onTogglePregrasp={() =>
                                setIsPickingPregrasp((picking) => !picking)
                            }
                            pregraspPick={pregraspPick}
                        />
                        <Classic3DPip
                            active={
                                swipeableViewsIdx === 0 && !isFlyingGripper
                            }
                        />
                        <GripperCamPIP
                            cameraID={CameraViewId.gripper}
                            remoteStreams={remoteStreams}
                            isCameraVeilVisible={isCameraVeilVisible}
                            isGripperCamPIPViz={isGripperCamPIPViz}
                            isGripperCamPIPVizSet={isGripperCamPIPVizSet}
                            isGripperCamLarge={isGripperCamLarge}
                            isGripperCamLargeSet={isGripperCamLargeSet}
                            homingBannerDismissed={homingBannerDismissed}
                            isFlyingGripper={isFlyingGripper}
                            isDrinkLocked={isDrinkLocked}
                            onEnterFlyingGripper={enterFlyingGripper}
                            onPick={
                                isPickingPregrasp
                                    ? (point) =>
                                          pregraspPick.pick("gripper", point)
                                    : undefined
                            }
                            pickDepth={pregraspPick.depth.gripper}
                            isPickDoubtful={pregraspPick.doubtful === "gripper"}
                        />
                    </div>
                    <div
                        style={swipeableViewsStyles[1]}
                        className="auto-nav-wrapper"
                        aria-hidden={swipeableViewsIdx !== 1}
                    >
                        <AutoNav
                            sharedState={sharedState}
                            swipeableViewsIdx={swipeableViewsIdx}
                            swipeableViewsIdxSet={swipeableViewsIdxSet}
                            sceneSelected={sceneSelected}
                            onSceneSelectedChange={setSceneSelected}
                            addToast={addToast}
                            isModalLocationsMenuVisible={
                                isModalLocationsMenuVisible
                            }
                            isModalLocationsMenuVisibleSet={
                                isModalLocationsMenuVisibleSet
                            }

                            moveBaseState={moveBaseState}
                            onRegisterAutoNavNavControls={
                                registerAutoNavNavControls
                            }
                            isSettingRobotPose={isSettingRobotPose}
                            isSettingRobotPoseSet={isSettingRobotPoseSet}
                        />
                    </div>
                </SwipeableViews>
                <FooterGlobal
                    swipeableViewsIdxSet={swipeableViewsIdxSet}
                    sceneSelected={sceneSelected}
                    onSceneSelectedChange={setSceneSelected}
                    isMainMenuOpen={isMainMenuOpen}
                    isMainMenuOpenSet={isMainMenuOpenSet}
                />
            </div>
        </div>
    );
};
