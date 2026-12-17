import React from "react";
import { SimpleCameraView } from "./SimpleCameraView";
import { TabGroup } from "../basic_components/TabGroup";
import FooterPilotMode from "./FooterPilotMode";
import {
    ActionModeType,
    CameraViewId,
    PilotButtonPadType,
} from "../utils/component_definitions";
import { AnimatePresence, motion } from "framer-motion";
import { MovementRecorder } from "./MovementRecorder";
import { SharedState } from "./CustomizableComponent";
import { PilotControlsToggle } from "../static_components/PilotControlsToggle";
import FlyingGripperPad from "../static_components/FlyingGripperPad";
import { PlaybackStatusbar, StatusbarType } from "../basic_components/PlaybackStatusbar";
import { ButtonCancelPlayback } from "../static_components/ButtonCancelPlayback";
import Ellipsis from "../basic_components/Ellipsis";
import { PregraspPick } from "../react_hooks/usePregraspPick";
import { ActionState } from "shared/util";
import "../../css/PilotMode.css";

const PAD_SWAP_TRANSITION = { duration: 0.3, ease: "easeOut" } as const;

interface PilotModeProps {
    cameraID: CameraViewId;
    remoteStreams: any; // Replace 'any' with the actual type if known
    isCameraVeilVisible: boolean;
    isCameraVeilVisibleSet: (visible: boolean) => void;
    tabContent: ((active: boolean) => React.JSX.Element)[];
    activeMainGroupTab: number;
    setActiveMainGroupTab: (index: number) => void;
    velocityScale: number;
    onVelocityScaleChange: (scale: number) => void;
    actionMode: ActionModeType;
    setActionMode: (mode: ActionModeType) => void;
    pilotControlsCurrent: PilotButtonPadType;
    setPilotControlsCurrent: (pilotControlsCurrent: string) => void;
    swipeableViewsIdxSet: (idx: number) => void;
    setCameraID: (id: CameraViewId) => void;
    sceneSelected: string;
    onSceneSelectedChange: React.Dispatch<React.SetStateAction<string>>;
    globalRecord?: boolean;
    sharedState?: SharedState;
    isFlyingGripper: boolean;
    onExitFlyingGripper: () => void;
    autoDockState?: ActionState;
    onStopAutoDock?: () => void;
    undockState?: ActionState;
    onStopUndock?: () => void;
    pregraspState?: ActionState;
    onStopPregrasp?: () => void;
    isPickingPregrasp: boolean;
    onTogglePregrasp: () => void;
    pregraspPick: PregraspPick;
}

const PilotMode: React.FC<PilotModeProps> = ({
    cameraID,
    remoteStreams,
    isCameraVeilVisible,
    isCameraVeilVisibleSet,
    tabContent,
    activeMainGroupTab,
    setActiveMainGroupTab,
    velocityScale,
    onVelocityScaleChange,
    actionMode,
    setActionMode,
    pilotControlsCurrent,
    setPilotControlsCurrent,
    swipeableViewsIdxSet,
    setCameraID,
    sceneSelected,
    onSceneSelectedChange,
    sharedState,
    isFlyingGripper,
    onExitFlyingGripper,
    autoDockState,
    onStopAutoDock,
    undockState,
    onStopUndock,
    pregraspState,
    onStopPregrasp,
    isPickingPregrasp,
    onTogglePregrasp,
    pregraspPick,
}) => {
    const [isRecording, isRecordingSet] = React.useState<boolean>(false);

    // While an object is being picked, clear the pads off the camera views.
    const arePadsHidden = isCameraVeilVisible || isPickingPregrasp;

    // Docking, undocking and pre-grasping share one status bar and Stop button. Show
    // whichever is running, so a leftover result from one can't hide Stop for another.
    const robotActions = [
        { label: "Undock", state: undockState, onStop: onStopUndock },
        { label: "AutoDock", state: autoDockState, onStop: onStopAutoDock },
        { label: "Pre-grasp", state: pregraspState, onStop: onStopPregrasp },
    ];
    const shownAction =
        robotActions.find(({ state }) => state?.alert_type === "info") ??
        robotActions.find(({ state }) => state);
    const robotActionLabel = shownAction?.label;
    const robotActionState = shownAction?.state;
    const onStopRobotAction = shownAction?.onStop;
    const isRobotActionActive = robotActionState?.alert_type === "info";
    const robotActionStatusbarType: StatusbarType =
        robotActionState?.alert_type === "warning"
            ? "warning"
            : robotActionState?.alert_type === "error"
              ? "error"
              : "success";

    const wrapperClassName = [
        "pilot-mode-wrapper",
        isRecording ? "is-recording" : "",
        isFlyingGripper ? "is-flying-gripper" : "",
        isPickingPregrasp ? "is-picking" : "",
    ]
        .filter(Boolean)
        .join(" ");

    return (
        <div className={wrapperClassName}>
            <div className="controls">
                <div className="pilot-status-spacer" aria-hidden="true" />
                <div className="pilot-video-stage">
                    <div className="simple-camera-view-wrapper_XP">
                        <SimpleCameraView
                            id={CameraViewId.overhead}
                            remoteStreams={remoteStreams}
                            isCameraVeilVisible={isCameraVeilVisible}
                            // The flying gripper view covers and blurs this one.
                            onPick={
                                isPickingPregrasp && !isFlyingGripper
                                    ? (point) => pregraspPick.pick("overhead", point)
                                    : undefined
                            }
                            pickDepth={pregraspPick.depth.overhead}
                            isPickDoubtful={pregraspPick.doubtful === "overhead"}
                        />
                    </div>
                    <AnimatePresence initial={false} mode="wait">
                    {!arePadsHidden && (
                        <motion.div
                            key="main-group"
                            className="pilot-mode-pads"
                            initial={{
                                position: 'absolute',
                                top: 0,
                                width: '100%',
                                height: '100%',
                                opacity: 0,
                                filter: "blur(10px)",
                                y: 3,
                            }}
                            animate={{
                                zIndex: 2,
                                position: 'absolute',
                                top: 0,
                                width: '100%',
                                height: '100%',
                                opacity: 1,
                                filter: "blur(0px)",
                                y: 0
                            }}
                            exit={{
                                position: 'absolute',
                                top: 0,
                                width: '100%',
                                height: '100%',
                                opacity: 0,
                                filter: "blur(10px)",
                                y: 3
                            }}
                            transition={{
                                type: "spring",
                                duration: 1,
                                bounce: 0.2,
                                filter: { type: "tween", duration: 0.3, ease: "easeOut" }
                            }}
                        >
                            <AnimatePresence initial={false} mode="wait">
                                {isFlyingGripper ? (
                                    <motion.div
                                        key="flying-gripper-pad"
                                        className="pilot-mode-pad-slot"
                                        initial={{ opacity: 0, y: 24 }}
                                        animate={{ opacity: 1, y: 0 }}
                                        exit={{ opacity: 0, y: 24 }}
                                        transition={PAD_SWAP_TRANSITION}
                                    >
                                        <FlyingGripperPad
                                            onClose={onExitFlyingGripper}
                                            sharedState={sharedState}
                                        />
                                    </motion.div>
                                ) : (
                                    <motion.div
                                        key="pilot-pad"
                                        className="pilot-mode-pad-slot"
                                        initial={{ opacity: 0, y: 24 }}
                                        animate={{ opacity: 1, y: 0 }}
                                        exit={{ opacity: 0, y: 24 }}
                                        transition={PAD_SWAP_TRANSITION}
                                    >
                                        <TabGroup
                                            tabLabels={["Controls", "Recordings"]}
                                            tabContent={tabContent}
                                            startIdx={activeMainGroupTab}
                                            onChange={(index: number) =>
                                                setActiveMainGroupTab(index)
                                            }
                                            pill={false}
                                        />
                                    </motion.div>
                                )}
                            </AnimatePresence>
                        </motion.div>
                    )}
                </AnimatePresence>
                    {/* Movement Recorder button <MovementRecordButton */}
                    <MovementRecorder
                        sharedState={sharedState}
                        isCameraVeilVisible={isCameraVeilVisible}
                        setCameraVeilCallback={isCameraVeilVisibleSet}
                        isRecording={isRecording}
                        isRecordingSet={isRecordingSet}
                        hideButton={isFlyingGripper || isPickingPregrasp}
                    />

                    <PilotControlsToggle
                        onChange={setPilotControlsCurrent}
                        isCameraVeilVisible={arePadsHidden || isFlyingGripper}
                        pilotControlsCurrent={pilotControlsCurrent}
                    />
                    <div className="mrecord">
                        <PlaybackStatusbar
                            isVisible={isPickingPregrasp}
                            type={pregraspPick.isWarning ? "warning" : "info"}
                        >
                            {pregraspPick.message}
                            {pregraspPick.confirm && (
                                <button
                                    type="button"
                                    className="pick-confirm"
                                    onClick={pregraspPick.confirm}
                                >
                                    Go anyway
                                </button>
                            )}
                        </PlaybackStatusbar>
                        <PlaybackStatusbar
                            isVisible={Boolean(robotActionState)}
                            type={robotActionStatusbarType}
                        >
                            {robotActionState && (
                                <div className="mrecord-statusbar-row mrecord-statusbar-row--loose">
                                    <span style={{ flex: "none" }}>
                                        {robotActionLabel}
                                    </span>{" "}
                                    <span className="mrecord-statusbar-muted">
                                        {robotActionState.state}
                                        {isRobotActionActive && (
                                            <>
                                                &nbsp;
                                                <Ellipsis />
                                            </>
                                        )}
                                    </span>
                                </div>
                            )}
                        </PlaybackStatusbar>
                        <ButtonCancelPlayback
                            isRecordingPlaying={isRobotActionActive}
                            handlePlaybackCancel={() => onStopRobotAction?.()}
                        />
                    </div>
                </div>
            </div>
            <FooterPilotMode
                cameraID={cameraID}
                setCameraID={setCameraID}
                // Action Speed
                actionSpeedCurrent={velocityScale}
                onActionSpeedChange={onVelocityScaleChange}
                // Action Mode
                actionModeCurrent={actionMode}
                onActionModeChange={setActionMode}
                // Camera Veil
                isCameraVeilVisible={isCameraVeilVisible}
                isCameraVeilVisibleSet={isCameraVeilVisibleSet}
                // Swipeable Views
                swipeableViewsIdxSet={swipeableViewsIdxSet}
                // Scene Selection
                sceneSelected={sceneSelected}
                onSceneSelectedChange={onSceneSelectedChange}
                // Pre-grasp
                isPickingPregrasp={isPickingPregrasp}
                onTogglePregrasp={onTogglePregrasp}
                isPregraspDisabled={
                    isCameraVeilVisible || Boolean(sharedState?.isRunStopped)
                }
            />
        </div >
    );
};

export default PilotMode;
