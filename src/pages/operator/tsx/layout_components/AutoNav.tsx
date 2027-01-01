import {
    getOccupancyGridStatus,
    mapFunctionProvider,
    subscribeOccupancyGridStatus,
    underMapFunctionProvider,
} from 'operator/tsx/index';
import type { OccupancyGridStatus } from 'operator/tsx/index';
import mapMarkerIcon from 'home/public/icons/map-marker.svg';
import React, {
    Dispatch,
    SetStateAction,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';
import { Quaternion, Transform, Vector3 } from 'shared/geometry';
import {
    ActionState,
    ROSOccupancyGrid,
    ROSPoint,
    ROSPose,
} from 'shared/util';
import '../../css/AutoNav.css';
import { UnderMapButton } from '../function_providers/UnderMapFunctionProvider';
import { Canvas } from "../static_components/Canvas";
import { GoalHeadingClock } from '../static_components/GoalHeadingClock';
import { OccupancyGrid } from '../static_components/OccupancyGrid';
import { SharedState } from './CustomizableComponent';
import FooterAutoNav, { type AutoNavNavControls } from './FooterAutoNav';
import { Map } from './Map';
import type { AddToastFn } from './Toasts';
import { useExclusiveModal } from '../react_hooks/useExclusiveModal';
import { goalToTransform } from '../utils/goalPose';
import LocalizeFlowPanel from '../localize/LocalizeFlowPanel';
import { localizeFlow, useLocalizeFlow } from '../localize/localizeFlowStore';

interface AutoNavProps {
    sharedState: SharedState;
    swipeableViewsIdx: number;
    swipeableViewsIdxSet: Dispatch<SetStateAction<number>>;
    sceneSelected: string;
    onSceneSelectedChange: Dispatch<SetStateAction<string>>;
    addToast: AddToastFn;
    isModalLocationsMenuVisible: boolean;
    isModalLocationsMenuVisibleSet: Dispatch<SetStateAction<boolean>>;
    onRegisterAutoNavNavControls?: (controls: AutoNavNavControls | null) => void;
    /** Terminal move-base alerts clear AutoNav Start/Stop UI. */
    moveBaseState?: ActionState;
    /** True while the operator is placing the robot's pose to seed localization. */
    isSettingRobotPose: boolean;
    isSettingRobotPoseSet: Dispatch<SetStateAction<boolean>>;
}

export enum MapFunction {
    GetMap,
    GetPose,
    MoveBase,
    SeedLocalization,
    SetInitialPose,
    AutoDock,
    StopAutoDock,
    Undock,
    StopUndock,
    GlobalLocalize,
}

/**
 * TODO: AutoNavFunctions and MapFunctions should be merged
 * into a single interface.
 */

export interface AutoNavFunctions {
    SelectGoal: (toggle: boolean) => void;
    CancelGoal: () => void;
    DeleteGoal: (goalId: number) => void;
    DeleteMapPose: (poseName: string) => void;
    SaveGoal: (locationName: string, pose: Transform) => void;
    LoadGoal: (poseName: string) => Transform;
    NavigateToPose: (pose: Transform) => void;
    GetPose: () => Transform;
    GetSavedPoseNames: () => string[];
    GetSavedPoseTypes: () => string[];
    GetSavedPoses: () => Transform[];
    DisplayPoseMarkers: (
        toggle: boolean,
        poses: Transform[],
        poseNames: string[],
        poseTypes: string[],
    ) => void;
    DisplayGoalMarker: (pose: Vector3, rotation?: Quaternion) => void;
    Play: () => void;
    ClearTappedGoal: () => void;
    RemoveGoalMarker: () => void;
    RenamePose: (poseNameOld: string, poseNameNew: string) => void;
}

export interface MapFunctions {
    GetMap: ROSOccupancyGrid;
    GetPose: () => Transform;
    MoveBase: (pose: ROSPose) => void;
    SelectGoal: () => boolean;
    SetSelectGoal: (selectGoal: boolean) => void;
    SeedLocalization: () => void;
    SetInitialPose: (pose: ROSPose) => void;
}

/**
 * AutoNav component for handling autonomous navigation features.
 * It provides a map interface, goal selection, and navigation controls.
 *
 * @param sharedState - Shared state for the application
 * @param swipeableViewsIdx - Current index of the swipeable views
 * @param swipeableViewsIdxSet - Function to set the swipeable views index
 */

const AutoNav: React.FC<AutoNavProps> = ({
    sharedState,
    swipeableViewsIdx,
    swipeableViewsIdxSet,
    sceneSelected,
    onSceneSelectedChange,
    addToast,
    isModalLocationsMenuVisible,
    isModalLocationsMenuVisibleSet,
    onRegisterAutoNavNavControls,
    moveBaseState,
    isSettingRobotPose,
    isSettingRobotPoseSet,
}) => {

    // Index of the selected .locations-menu-list-item
    const [selectedLocationMenuItem, selectedLocationMenuItemSet] = useState<string | undefined>();

    // Manage goal position
    const [goalPosition, goalPositionSet] = useState<ROSPoint | undefined>(undefined);

    // OccupancyGrid instance for map and marker operations
    const [occupancyGrid, occupancyGridSet] = useState<OccupancyGrid>();
    // loading until the map arrives; unavailable when /map_server/map reports none
    const [mapStatus, mapStatusSet] = useState<OccupancyGridStatus>(
        () => getOccupancyGridStatus(),
    );
    const mapReady = mapStatus === "ready";
    // Skip a second paint while this map stays ready (scene switches do not reset it).
    const mapInitializedRef = useRef(false);
    const canvasRef = useRef<Canvas>();
    const autoNavShown = swipeableViewsIdx === 1;
    const autoNavShownRef = useRef(autoNavShown);

    // Subscribe to goal position updates from the OccupancyGrid
    useEffect(() => {
        const callback = (pos: ROSPoint | undefined) => {
            goalPositionSet(pos);
            // A tap replaces a previously loaded saved location.
            if (pos) {
                selectedLocationMenuItemSet(undefined);
            }
        };
        const unsubscribeOnUnmount = occupancyGrid?.goalPositionSubscribe(callback);
        return () => {
            // Return callback to unsubscribe
            // when <AutoNav> component unmounts
            if (unsubscribeOnUnmount) unsubscribeOnUnmount();
        };
    }, [occupancyGrid]);

    // Goal heading (map-frame yaw, radians), as shown on the goal marker
    const [goalYaw, goalYawSet] = useState<number | undefined>(undefined);
    useEffect(() => {
        return occupancyGrid?.goalYawSubscribe(goalYawSet);
    }, [occupancyGrid]);

    // Goal marker position inside .map-wrapper (CSS px), where the heading clock is drawn
    const mapWrapperRef = useRef<HTMLDivElement>(null);
    const [goalCenter, goalCenterSet] = useState<{ x: number; y: number }>();
    useLayoutEffect(() => {
        const wrapper = mapWrapperRef.current;
        const update = () => {
            const point = occupancyGrid?.goalClientPoint();
            if (!wrapper || !point || !goalPosition) {
                goalCenterSet(undefined);
                return;
            }
            const rect = wrapper.getBoundingClientRect();
            goalCenterSet({ x: point.x - rect.left, y: point.y - rect.top });
        };
        update();
        if (!wrapper || !goalPosition || typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(update);
        observer.observe(wrapper);
        return () => observer.disconnect();
    }, [occupancyGrid, goalPosition]);

    useEffect(() => {
        return subscribeOccupancyGridStatus(mapStatusSet);
    }, []);

    /**
     * All navigation-related functions, provided by underMapFunctionProvider.
     * Many of these are ROS actions or service calls.
     * Some functions require occupancyGrid to be set.
     */
    const functs: AutoNavFunctions = {
        SelectGoal: underMapFunctionProvider.provideFunctions(
            UnderMapButton.SelectGoal,
        ) as (toggle: boolean) => void,
        CancelGoal: underMapFunctionProvider.provideFunctions(
            UnderMapButton.CancelGoal,
        ) as () => void,
        DeleteGoal: underMapFunctionProvider.provideFunctions(
            UnderMapButton.DeleteGoal,
        ) as (goalId: number) => void,
        DeleteMapPose: underMapFunctionProvider.provideFunctions(
            UnderMapButton.DeleteMapPose,
        ) as (poseName: string) => void,
        SaveGoal: underMapFunctionProvider.provideFunctions(
            UnderMapButton.SaveGoal,
        ) as (locationName: string, pose: Transform) => void,
        LoadGoal: underMapFunctionProvider.provideFunctions(
            UnderMapButton.LoadGoal,
        ) as (poseName: string) => Transform,
        NavigateToPose: underMapFunctionProvider.provideFunctions(
            UnderMapButton.NavigateToPose,
        ) as (pose: Transform) => void,
        GetPose: underMapFunctionProvider.provideFunctions(
            UnderMapButton.GetPose,
        ) as () => Transform,
        GetSavedPoseNames: underMapFunctionProvider.provideFunctions(
            UnderMapButton.GetSavedPoseNames,
        ) as () => string[],
        GetSavedPoseTypes: underMapFunctionProvider.provideFunctions(
            UnderMapButton.GetSavedPoseTypes,
        ) as () => string[],
        GetSavedPoses: underMapFunctionProvider.provideFunctions(
            UnderMapButton.GetSavedPoses,
        ) as () => Transform[],

        /**
         * Display pose markers on the map. Requires occupancyGrid to be set.
         */
        DisplayPoseMarkers: (
            toggle: boolean,
            poses: Transform[],
            poseNames: string[],
            poseTypes: string[],
        ) => {
            return occupancyGrid!.displayPoseMarkers(
                toggle,
                poses,
                poseNames,
                poseTypes,
            );
        },
        /**
         * Display a goal marker on the map at the given pose.
         */
        DisplayGoalMarker: (pose: Vector3, rotation?: Quaternion) =>
            occupancyGrid!.createGoalMarker(pose.x, pose.y, true, rotation),

        /**
         * Play the current navigation sequence (if supported by occupancyGrid).
         */
        Play: () => occupancyGrid!.play(),
        ClearTappedGoal: () => occupancyGrid?.clearTappedGoal(),
        RemoveGoalMarker: () => occupancyGrid!.removeGoalMarker(),
        RenamePose: underMapFunctionProvider.provideFunctions(
            UnderMapButton.RenamePose,
        ) as (poseNameOld: string, poseNameNew: string) => void,
    };

    // Navigation goal selection state (true if selecting a goal).
    const [isSelectingGoal, isSelectingGoalSet] = useState<boolean>(true);
    // OccupancyGrid keeps the mapFn from the render that created it, so it
    // reads the current value through this ref.
    const isSelectingGoalRef = useRef(isSelectingGoal);
    isSelectingGoalRef.current = isSelectingGoal;

    /**
     * Callback to update the goal selection state.
     */
    const handleSelectGoal = (isSelectingGoal: boolean) => {
        isSelectingGoalSet(isSelectingGoal);
    };

    /**
     * Map-related functions for interacting with the map and robot pose.
     * These are provided by mapFunctionProvider.
     */
    const mapFn: MapFunctions = {
        GetMap: mapFunctionProvider.provideFunctions(
            MapFunction.GetMap,
        ) as ROSOccupancyGrid,
        GetPose: mapFunctionProvider.provideFunctions(
            MapFunction.GetPose,
        ) as () => Transform,
        MoveBase: mapFunctionProvider.provideFunctions(
            MapFunction.MoveBase,
        ) as (pose: ROSPose) => void,
        SeedLocalization: mapFunctionProvider.provideFunctions(
            MapFunction.SeedLocalization,
        ) as () => void,
        SetInitialPose: mapFunctionProvider.provideFunctions(
            MapFunction.SetInitialPose,
        ) as (pose: ROSPose) => void,
        /**
         * Returns whether a goal is currently being selected.
         */
        SelectGoal: (): boolean => {
            return isSelectingGoalRef.current;
        },
        /**
         * Sets the goal selection state.
         */
        SetSelectGoal: (isSelectingGoal: boolean) => {
            handleSelectGoal(isSelectingGoal);
        },
    };

    // Modal visibility state for adding a location
    const [isModalAddLocationVisible, isModalAddLocationVisibleSet] = useState<boolean>(false);
    // Apply exclusive modal to prevent multiple modals
    useExclusiveModal(isModalAddLocationVisible, () =>
        isModalAddLocationVisibleSet(false),
    );
    // Whether to display all goal markers on the map
    const [displayGoals, displayGoalsSet] = useState<boolean>(false);
    // Whether the robot is currently auto-navigating
    const [isCurrentlyMoving, isCurrentlyMovingSet] = useState<boolean>(false);

    // Drive Start/Stop from terminal Nav2 / cancel alerts or executing alerts.
    useEffect(() => {
        if (!moveBaseState) {
            return;
        }
        const alertType = moveBaseState.alert_type;
        if (alertType === "info" && moveBaseState.state === "Navigation executing!") {
            isCurrentlyMovingSet(true);
            isSelectingGoalSet(false);
            return;
        }
        if (
            alertType !== "success" &&
            alertType !== "warning" &&
            alertType !== "error"
        ) {
            return;
        }
        isCurrentlyMovingSet(false);
        isSelectingGoalSet(true);
        occupancyGrid?.removeGoalMarker();
        // A saved location picked during the drive is still what Start will
        // navigate to, so keep its arrow on the map.
        if (occupancyGrid && selectedLocationMenuItem !== undefined) {
            try {
                const pose = functs.LoadGoal(selectedLocationMenuItem);
                functs.DisplayGoalMarker(pose.translation, pose.rotation);
            } catch {
                // The location was deleted or renamed after it was picked.
                selectedLocationMenuItemSet(undefined);
            }
        }
        // Force a marker refresh in case the last amclPose was dropped in flight.
        try {
            occupancyGrid?.updateRobotMarker(functs.GetPose());
        } catch {
            // Pose may be unavailable before WebRTC map TF arrives.
        }
    }, [moveBaseState, occupancyGrid]);

    /**
     * Create the canvas and OccupancyGrid once the full map has arrived.
     * AutoNav stays mounted across Pilot/AutoNav switches, so this does not
     * rerun on every visit. A reconnect clears the map and paints again.
     */
    useEffect(() => {
        if (!mapReady || mapInitializedRef.current) return;
        if (!document.getElementById("map")) return;

        const map = mapFn.GetMap;
        if (!map) return;

        mapInitializedRef.current = true;
        const width = map.info.width;
        const height = map.info.height;
        const canvas = new Canvas({
            divID: "map",
            className: "mapCanvas",
            width: width * 5, // Scale width to avoid blurriness when making map larger
            height: height * 5, // Scale height to avoid blurriness when making map larger
        });
        const grid = new OccupancyGrid({
            functs: mapFn,
            rootObject: canvas.scene!,
        });
        canvas.scaleToDimensions(grid.width, grid.height);
        // Stage scale is applied above; refresh so markers use the real scale.
        grid.refreshMarkerScales();
        occupancyGridSet(grid);
        canvasRef.current = canvas;
        canvas.setLive(autoNavShownRef.current);
        return () => {
            mapInitializedRef.current = false;
            grid.dispose();
            canvas.dispose();
            canvasRef.current = undefined;
        };
    }, [mapReady]);

    // Redraw the map only while AutoNav is the scene on screen.
    useEffect(() => {
        autoNavShownRef.current = autoNavShown;
        canvasRef.current?.setLive(autoNavShown);
    }, [autoNavShown]);

    // Robot-pose mode: taps place where the robot is.
    // Entering it cancels any goal in progress.
    useEffect(() => {
        if (!occupancyGrid) return;
        if (isSettingRobotPose) {
            if (isCurrentlyMoving) {
                functs.CancelGoal();
                isCurrentlyMovingSet(false);
            }
            selectedLocationMenuItemSet(undefined);
            isSelectingGoalSet(true);
        }
        occupancyGrid.setRobotPoseMode(isSettingRobotPose);
    }, [isSettingRobotPose, occupancyGrid]);

    // Robot pose mode is on exactly while the localize flow is at its manual step.
    const localizeStep = useLocalizeFlow().step.kind;
    useEffect(() => {
        isSettingRobotPoseSet(localizeStep === "manual");
    }, [localizeStep]);

    // Leaving AutoNav abandons localization in progress.
    useEffect(() => {
        if (sceneSelected !== "autonav") {
            localizeFlow.cancel();
        }
    }, [sceneSelected]);

    /** Set the placed pose; the flow then checks it. */
    const confirmRobotPose = () => {
        if (!goalPosition) return;
        const pose = goalToTransform(goalPosition, goalYaw ?? 0);
        localizeFlow.manualPlaced();
        mapFn.SetInitialPose({
            position: { x: goalPosition.x, y: goalPosition.y, z: 0 },
            orientation: pose.rotation,
        } as ROSPose);
    };

    const cancelRobotPose = () => {
        localizeFlow.cancel();
    };

    // Show friendly, helpful toast when
    // user dives into the AutoNav UX with a map on screen
    useEffect(() => {
        if (swipeableViewsIdx !== 1 || !mapReady || localizeFlow.isActive()) return;
        const timer = window.setTimeout(() => {
            addToast('info', 'Tap a location in the map');
        }, 500);
        return () => window.clearTimeout(timer);
    }, [swipeableViewsIdx, mapReady, addToast])

    return (
        <div className='auto-nav'>
            <div className="map-wrapper" ref={mapWrapperRef}>
                <Map />
                <LocalizeFlowPanel />
                {goalPosition && goalYaw !== undefined && goalCenter && (
                    <GoalHeadingClock
                        yaw={goalYaw}
                        center={goalCenter}
                        onSelect={(yaw) => occupancyGrid?.setGoalYaw(yaw)}
                        onDismiss={() => {
                            occupancyGrid?.removeGoalMarker();
                            handleSelectGoal(true);
                            selectedLocationMenuItemSet(undefined);
                        }}
                        dismissLabel={
                            isSettingRobotPose
                                ? "Clear Stretch's location"
                                : "Clear destination"
                        }
                        robotPose={isSettingRobotPose}
                    />
                )}
                {mapStatus !== "ready" && (
                    <div
                        className="map-loading-overlay"
                        role="status"
                        aria-busy={mapStatus === "loading"}
                    >
                        {mapStatus === "loading" ? (
                            <div className="loader" aria-hidden="true" />
                        ) : (
                            <div className="loading-text map-empty">
                                <span
                                    className="map-empty-icon"
                                    aria-hidden="true"
                                    style={{
                                        maskImage: `url("${mapMarkerIcon}")`,
                                        WebkitMaskImage: `url("${mapMarkerIcon}")`,
                                    }}
                                />
                                <span>No map selected</span>
                            </div>
                        )}
                    </div>
                )}
            </div>
            <FooterAutoNav
                handleSelectGoal={handleSelectGoal}
                functs={functs}
                isModalAddLocationVisible={isModalAddLocationVisible}
                isModalAddLocationVisibleSet={isModalAddLocationVisibleSet}
                isModalLocationsMenuVisible={isModalLocationsMenuVisible}
                isModalLocationsMenuVisibleSet={isModalLocationsMenuVisibleSet}
                isCurrentlyMoving={isCurrentlyMoving}
                isCurrentlyMovingSet={isCurrentlyMovingSet}
                isSelectingGoal={isSelectingGoal}
                isSelectingGoalSet={isSelectingGoalSet}
                selectedLocationMenuItem={selectedLocationMenuItem}
                selectedLocationMenuItemSet={selectedLocationMenuItemSet}
                goalPosition={goalPosition}
                goalYaw={goalYaw}
                addToast={addToast}
                swipeableViewsIdxSet={swipeableViewsIdxSet}
                sceneSelected={sceneSelected}
                onSceneSelectedChange={onSceneSelectedChange}
                onRegisterAutoNavNavControls={onRegisterAutoNavNavControls}
                isSettingRobotPose={isSettingRobotPose}
                onConfirmRobotPose={confirmRobotPose}
                onCancelRobotPose={cancelRobotPose}
            />
        </div>
    );
};

export default AutoNav;
