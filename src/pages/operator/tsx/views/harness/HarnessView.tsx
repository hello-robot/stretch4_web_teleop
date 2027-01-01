/**
 * AI Assist: tell the robot what to do, by typing or speaking, and watch it work.
 *
 * Tasks go to stretch4_harness on the robot, whose cloud model drives the robot with
 * its tools. The feed shows what the model says, each tool it runs (with ✓ / ✗ and how
 * long it took), the camera frames it looked at, and its answer. Stop ends the task and
 * halts the robot; pressing any manual control does too. The robot actions and manual
 * joint controls of the other views stay one tap away.
 *
 * Offered only when the robot reports a usable harness: the stretch4_harness Python
 * module is installed for web_teleop_server's Python, and the claude CLI is present.
 */

import React from "react";
import { RemoteStream } from "shared/util";
import { FunctionProvider } from "../../function_providers/FunctionProvider";
import {
    HarnessFeedItem,
    cameraName,
    resetHarnessConversation,
    sendHarnessTask,
    stopHarnessTask,
    useHarness,
} from "../../harness/harnessStore";
import { StorageHandler } from "../../storage_handler/StorageHandler";
import { LayoutDefinition } from "../../utils/component_definitions";
import type { ClassicIntent } from "../OperatorShell";
import { DrinkLockBanner } from "../../basic_components/DrinkLockBanner";
import { HomingBanner } from "../../basic_components/HomingBanner";
import { CameraStage, StagePanel } from "../shared/CameraStage";
import {
    CameraButton,
    CameraStatusBars,
    ClassicFooters,
    CubeGlyph,
    FlyingPad,
    useFlyingGripper,
} from "../shared/ClassicChrome";
import { GlassJoystick, JointTiles } from "../shared/MotionPad";
import { useRobotActions, useRobotStatus } from "../shared/useRobotStatus";
import {
    updateViewSettings,
    useDriveSettings,
    useNarrow,
    useViewSettings,
} from "../shared/viewSettings";
import { VoiceTeleopHost } from "../shared/VoiceTeleopHost";
import { useDictation } from "./useDictation";
import IconCollapse from "operator/icons/IconCollapse.svg";
import IconExpand from "operator/icons/IconExpand.svg";

/** Example tasks, shown four at a time until the first task of a conversation. */
const SUGGESTIONS = [
    "Look around and tell me what you see",
    "Drive forward half a meter",
    "Raise the arm and open the gripper",
    "Stow the arm",
    "Turn around slowly and describe the room",
    "Find a cup on the table and drive up to it",
    "Lower the lift all the way and close the gripper",
    "Check the battery and tell me how much is left",
    "Point the wrist straight down",
    "Extend the arm halfway and look at what's in front",
    "Back up a little and turn 90 degrees left",
    "Tell me how far the nearest obstacle is",
    "Move the gripper to the height of the table",
    "Take a picture with the gripper camera and describe it",
];
const SUGGESTIONS_SHOWN = 4;
const SUGGESTION_CYCLE_MS = 7000;

/** The example tasks, cycling; paused while pointed at or focused. */
const Suggestions = ({ onPick }: { onPick: (text: string) => void }) => {
    const [start, setStart] = React.useState(0);
    const [paused, setPaused] = React.useState(false);
    React.useEffect(() => {
        if (paused) return;
        const timer = window.setInterval(
            () => setStart((s) => (s + SUGGESTIONS_SHOWN) % SUGGESTIONS.length),
            SUGGESTION_CYCLE_MS
        );
        return () => window.clearInterval(timer);
    }, [paused]);
    const shown = Array.from(
        { length: SUGGESTIONS_SHOWN },
        (_, i) => SUGGESTIONS[(start + i) % SUGGESTIONS.length]
    );
    return (
        <div
            className="ov-suggestions"
            onPointerEnter={() => setPaused(true)}
            onPointerLeave={() => setPaused(false)}
            onFocus={() => setPaused(true)}
            onBlur={() => setPaused(false)}
        >
            {shown.map((text) => (
                <button
                    key={text}
                    type="button"
                    className="ov-suggestion"
                    onClick={() => onPick(text)}
                >
                    {text}
                </button>
            ))}
            <button
                type="button"
                className="ov-suggestion ov-suggestion--more"
                aria-label="More ideas"
                onClick={() =>
                    setStart(
                        (s) => (s + SUGGESTIONS_SHOWN) % SUGGESTIONS.length
                    )
                }
            >
                More ideas
            </button>
        </div>
    );
};

export interface HarnessViewProps {
    remoteStreams: Map<string, RemoteStream>;
    layout: LayoutDefinition;
    storageHandler: StorageHandler;
    openClassic: (intent?: ClassicIntent) => void;
}

export const HarnessView = ({
    remoteStreams,
    layout,
    storageHandler,
    openClassic,
}: HarnessViewProps) => {
    const status = useRobotStatus();
    const harness = useHarness();
    const narrow = useNarrow();
    const { speed, setSpeed, actionMode, setActionMode } = useDriveSettings(
        layout,
        storageHandler
    );
    const [isCameraVeilVisible, setCameraVeil] = React.useState(false);
    const [manualOpen, setManualOpen] = React.useState(false);
    const [chatOpen, setChatOpen] = React.useState(true);
    const [chatExpanded, setChatExpanded] = React.useState(false);
    const settings = useViewSettings();
    const actions = useRobotActions(status.isRunStopped || isCameraVeilVisible);
    const flying = useFlyingGripper(status.isDrinkLocked);

    // The floating overlays cover the bottom of the camera. Publish their heights so
    // what must stay reachable there, like Flying Gripper's Exit, sits above them.
    const rootRef = React.useRef<HTMLDivElement>(null);
    const overlayRef = React.useRef<HTMLDivElement>(null);
    const footersRef = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
        const root = rootRef.current;
        if (!root) return;
        const publish = () => {
            root.style.setProperty(
                "--ov-ai-overlay-h",
                `${overlayRef.current?.getBoundingClientRect().height ?? 0}px`
            );
            root.style.setProperty(
                "--ov-ai-footers-h",
                `${footersRef.current?.getBoundingClientRect().height ?? 0}px`
            );
        };
        const observer = new ResizeObserver(publish);
        if (overlayRef.current) observer.observe(overlayRef.current);
        if (footersRef.current) observer.observe(footersRef.current);
        publish();
        return () => observer.disconnect();
    });
    const [draft, setDraft] = React.useState("");
    const running = Boolean(harness.runningTaskId);
    const capability = harness.capability;

    const send = React.useCallback((text: string) => {
        if (!text.trim()) return;
        FunctionProvider.stopAllActions(true);
        if (sendHarnessTask(text)) setDraft("");
    }, []);

    const dictation = useDictation((text) => {
        if (running) {
            setDraft(text);
            return;
        }
        send(text);
    });

    // Operator takes over: any manual motion stops the harness first.
    const takeOver = React.useCallback(() => {
        if (harness.runningTaskId) stopHarnessTask();
    }, [harness.runningTaskId]);

    React.useEffect(() => {
        if (isCameraVeilVisible) FunctionProvider.stopAllActions(true);
    }, [isCameraVeilVisible]);
    React.useEffect(() => () => FunctionProvider.stopAllActions(true), []);

    if (capability && !capability.available) {
        return (
            <div className="ov-view ov-ai ov-ai--unavailable">
                <div className="ov-empty">
                    <h2>AI Assist is not available on this robot</h2>
                    <p>{capability.reason}</p>
                    <button
                        type="button"
                        className="ov-btn"
                        onClick={() => openClassic()}
                    >
                        Open Classic
                    </button>
                </div>
            </div>
        );
    }

    const padsHidden = isCameraVeilVisible || actions.isPicking;
    const padProps = {
        status,
        actionMode,
        showLabels: true,
        disabled: padsHidden,
    };
    // On phones, manual controls need the room the conversation takes.
    // On phones, manual controls and Flying Gripper need the room the conversation takes.
    const feedShown = chatOpen && !(narrow && (manualOpen || flying.isFlying));

    const chat = (
        <section
            className={`ov-chat ${feedShown ? "" : "is-collapsed"}`}
            aria-label="Conversation with the robot's AI"
        >
            <header className="ov-chat__head">
                <HarnessPill />
                {/* The expanded chat is solid, so opacity applies only to the compact one. */}
                {!chatExpanded && (
                    <button
                        type="button"
                        className="ov-chat__opacity"
                        aria-label={`Chat background ${Math.round(
                            settings.chatOpacity * 100
                        )}% opaque. Change`}
                        title="Change how see-through the chat is"
                        onClick={() =>
                            updateViewSettings({
                                chatOpacity: nextChatOpacity(
                                    settings.chatOpacity
                                ),
                            })
                        }
                    >
                        <OpacityGlyph level={settings.chatOpacity} />
                        <span aria-hidden="true">
                            {Math.round(settings.chatOpacity * 100)}%
                        </span>
                    </button>
                )}
                <button
                    type="button"
                    className="ov-chat__expand"
                    aria-label={
                        chatExpanded
                            ? "Make the chat smaller"
                            : "Make the chat larger"
                    }
                    aria-pressed={chatExpanded}
                    title={chatExpanded ? "Smaller" : "Larger"}
                    onClick={() => {
                        setChatExpanded((expanded) => !expanded);
                        setChatOpen(true);
                    }}
                >
                    <img
                        src={chatExpanded ? IconCollapse : IconExpand}
                        alt=""
                    />
                </button>
                <button
                    type="button"
                    className="ov-chat__toggle"
                    aria-expanded={feedShown}
                    aria-label={
                        feedShown
                            ? "Hide the conversation"
                            : "Show the conversation"
                    }
                    onClick={() => setChatOpen((open) => !open)}
                >
                    <svg
                        viewBox="0 0 24 24"
                        width="18"
                        height="18"
                        aria-hidden="true"
                    >
                        <path
                            d={feedShown ? "M6 9l6 6 6-6" : "M6 15l6-6 6 6"}
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                        />
                    </svg>
                </button>
            </header>
            {feedShown && <Feed items={harness.feed} onSuggestion={send} />}
            <TaskStatus />
            <form
                className="ov-composer"
                onSubmit={(event) => {
                    event.preventDefault();
                    send(draft);
                }}
            >
                <label className="ov-visually-hidden" htmlFor="ov-task">
                    Task for the robot
                </label>
                <textarea
                    id="ov-task"
                    rows={1}
                    value={
                        dictation.listening && dictation.interim
                            ? dictation.interim
                            : draft
                    }
                    placeholder={
                        dictation.listening
                            ? "Listening…"
                            : "Tell Stretch what to do…"
                    }
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.shiftKey) {
                            event.preventDefault();
                            send(draft);
                        }
                    }}
                    enterKeyHint="send"
                />
                <button
                    type="button"
                    className={`ov-mic ${dictation.listening ? "is-listening" : ""}`}
                    aria-label={
                        dictation.listening ? "Stop listening" : "Speak a task"
                    }
                    aria-pressed={dictation.listening}
                    disabled={!dictation.supported}
                    title={
                        dictation.supported
                            ? dictation.listening
                                ? "Stop listening"
                                : "Speak a task; it sends when you finish"
                            : "Voice input is not supported in this browser"
                    }
                    onClick={() =>
                        dictation.listening
                            ? dictation.stop()
                            : dictation.start()
                    }
                >
                    <MicGlyph />
                </button>
                {running ? (
                    <button
                        type="button"
                        className="ov-send ov-send--stop"
                        onClick={stopHarnessTask}
                    >
                        Stop
                    </button>
                ) : (
                    <button
                        type="submit"
                        className="ov-send"
                        disabled={!draft.trim() || status.isRunStopped}
                        title={
                            status.isRunStopped
                                ? "Release run-stop first"
                                : "Send"
                        }
                    >
                        Send
                    </button>
                )}
            </form>
            {dictation.error && (
                <p className="ov-composer__error" role="alert">
                    {dictation.error}
                </p>
            )}
        </section>
    );

    const footers = (
        <div className="ov-ai__footers" ref={footersRef}>
            <ClassicFooters
                status={status}
                speed={speed}
                setSpeed={setSpeed}
                actionMode={actionMode}
                setActionMode={setActionMode}
                isCameraVeilVisible={isCameraVeilVisible}
                setCameraVeil={setCameraVeil}
                isPicking={actions.isPicking}
                togglePicking={actions.togglePicking}
                openClassic={openClassic}
            />
        </div>
    );

    const tiles = manualOpen && !flying.isFlying && (
        <div
            className="ov-ai__tiles"
            onPointerDownCapture={takeOver}
            onClickCapture={takeOver}
        >
            <JointTiles {...padProps} layout="rows" />
        </div>
    );

    // Wide screens give the 3D view (or, without it, the gripper camera) its own panel.
    const panelView: "3d" | "gripper" = settings.show3D ? "3d" : "gripper";

    const classes = [
        "ov-view",
        "ov-ai",
        narrow ? "is-narrow" : "is-wide",
        manualOpen ? "manual-open" : "",
        feedShown ? "chat-open" : "chat-collapsed",
        chatExpanded && feedShown ? "chat-expanded" : "",
    ].join(" ");

    return (
        <div
            className={classes}
            ref={rootRef}
            style={
                {
                    "--ov-chat-alpha": settings.chatOpacity,
                } as React.CSSProperties
            }
        >
            <VoiceTeleopHost
                setActionMode={setActionMode}
                openClassic={openClassic}
            />
            <div className="ov-ai__camera">
                <HomingBanner
                    robotIsHomed={status.isHomed}
                    isRunStopped={status.isRunStopped}
                    isDrinkLocked={status.isDrinkLocked}
                />
                <DrinkLockBanner isDrinkLocked={status.isDrinkLocked} />
                <CameraStage
                    remoteStreams={remoteStreams}
                    isPicking={actions.isPicking}
                    pregraspPick={actions.pregraspPick}
                    isVeiled={isCameraVeilVisible}
                    show3D={settings.show3D}
                    excludeInsets={narrow ? [] : [panelView]}
                    isFlyingGripper={flying.isFlying}
                    onEnterFlyingGripper={flying.enter}
                    flyingGripperBlocked={status.isDrinkLocked}
                    buttons={
                        <>
                            <CameraButton
                                label={
                                    manualOpen
                                        ? "Hide manual controls"
                                        : "Manual controls"
                                }
                                pressed={manualOpen}
                                onClick={() => setManualOpen((open) => !open)}
                            >
                                <JoystickGlyph />
                            </CameraButton>
                            <CameraButton
                                label={
                                    settings.show3D
                                        ? "Hide 3D view"
                                        : "Show 3D view"
                                }
                                pressed={settings.show3D}
                                onClick={() =>
                                    updateViewSettings({
                                        show3D: !settings.show3D,
                                    })
                                }
                            >
                                <CubeGlyph />
                            </CameraButton>
                            <CameraButton
                                label="New chat"
                                onClick={resetHarnessConversation}
                            >
                                <PlusGlyph />
                            </CameraButton>
                        </>
                    }
                    overlay={
                        flying.isFlying && !padsHidden ? (
                            <div
                                className="ov-takeover"
                                onPointerDownCapture={takeOver}
                                onClickCapture={takeOver}
                            >
                                <FlyingPad
                                    status={status}
                                    remoteStreams={remoteStreams}
                                    onClose={flying.exit}
                                />
                            </div>
                        ) : manualOpen && !padsHidden ? (
                            <div
                                onPointerDownCapture={takeOver}
                                onClickCapture={takeOver}
                            >
                                <GlassJoystick {...padProps} />
                            </div>
                        ) : undefined
                    }
                    bottom={
                        <CameraStatusBars
                            isPicking={actions.isPicking}
                            pregraspPick={actions.pregraspPick}
                            action={actions.status}
                        />
                    }
                />
                {!narrow && footers}
            </div>
            {!narrow && (
                <div className="ov-ai__panel">
                    <StagePanel
                        view={panelView}
                        remoteStreams={remoteStreams}
                        insetRight={
                            !feedShown
                                ? 0
                                : chatExpanded
                                  ? Math.min(760, window.innerWidth * 0.56) + 40
                                  : 440
                        }
                    />
                    {tiles}
                </div>
            )}
            <div className="ov-ai__overlay" ref={overlayRef}>
                {narrow && tiles}
                {chat}
                {narrow && footers}
            </div>
        </div>
    );
};

/** What the harness is doing, above the conversation. */
const HarnessPill = () => {
    const { capability, phase } = useHarness();
    if (!capability) return <span className="ov-chip">AI connecting…</span>;
    const label =
        phase === "idle"
            ? capability.state === "idle"
                ? "AI ready"
                : "AI ready"
            : phase === "starting"
              ? "AI starting"
              : phase === "stopping"
                ? "AI stopping"
                : "AI working";
    return (
        <span
            className={`ov-chip ov-aipill ov-aipill--${phase}`}
            title={capability.model ? `Model: ${capability.model}` : undefined}
        >
            <span className="ov-dot is-live" aria-hidden="true" />
            {label}
            {!capability.go && (
                <strong className="ov-aipill__dry">look only</strong>
            )}
            {capability.backend === "mock" && (
                <strong className="ov-aipill__dry">simulated robot</strong>
            )}
        </span>
    );
};

/** The line above the task box: what the robot is doing right now. */
const TaskStatus = () => {
    const { phase, activeTool, feed } = useHarness();
    if (phase === "idle") return null;
    let text = "Thinking…";
    if (phase === "starting") text = "Starting the robot's AI…";
    if (phase === "stopping") text = "Stopping…";
    if (phase === "acting") {
        const tool = [...feed]
            .reverse()
            .find((item) => item.kind === "tool" && item.status === "running");
        text =
            tool && tool.kind === "tool"
                ? `${tool.summary}…`
                : `Running ${activeTool ?? "a tool"}…`;
    }
    return (
        <div
            className={`ov-taskstatus ov-taskstatus--${phase}`}
            role="status"
            aria-live="polite"
        >
            <span className="ov-spinner" aria-hidden="true" />
            {text}
        </div>
    );
};

const Feed = ({
    items,
    onSuggestion,
}: {
    items: HarnessFeedItem[];
    onSuggestion: (text: string) => void;
}) => {
    const end = React.useRef<HTMLDivElement>(null);
    const [zoomed, setZoomed] = React.useState<string>();
    // Follow each new item. Not items.length: once the feed is full it stays the same
    // as old items are dropped for new ones.
    const lastKey = items[items.length - 1]?.key;
    React.useEffect(() => {
        end.current?.scrollIntoView({ block: "end", behavior: "smooth" });
    }, [lastKey]);

    // Until the first task, show examples; after New chat too, beside its notice.
    const hasTask = items.some((item) => item.kind !== "notice");
    if (!hasTask) {
        return (
            <div className="ov-feed ov-feed--empty">
                {items
                    .filter((item) => item.kind === "notice")
                    .slice(-1)
                    .map((item) =>
                        item.kind === "notice" ? (
                            <div
                                key={item.key}
                                className={`ov-notice ov-notice--${item.tone}`}
                            >
                                {item.text}
                            </div>
                        ) : null
                    )}
                <p>
                    Tell Stretch what to do in plain words. It will show you
                    each step.
                </p>
                <Suggestions onPick={onSuggestion} />
            </div>
        );
    }

    return (
        <div
            className="ov-feed"
            role="log"
            aria-live="polite"
            aria-relevant="additions"
        >
            {items.map((item) => {
                switch (item.kind) {
                    case "user":
                        return (
                            <div key={item.key} className="ov-msg ov-msg--user">
                                {item.text}
                            </div>
                        );
                    case "reasoning":
                        return (
                            <div
                                key={item.key}
                                className="ov-msg ov-msg--thought"
                            >
                                {item.text}
                            </div>
                        );
                    case "tool":
                        return (
                            <div
                                key={item.key}
                                className={`ov-tool ov-tool--${item.status}`}
                            >
                                <span
                                    className="ov-tool__mark"
                                    aria-hidden="true"
                                >
                                    {item.status === "running" ? (
                                        <span className="ov-spinner" />
                                    ) : item.status === "ok" ? (
                                        "✓"
                                    ) : (
                                        "✕"
                                    )}
                                </span>
                                <span className="ov-tool__text">
                                    {item.summary}
                                </span>
                                {item.elapsedS !== undefined && (
                                    <span className="ov-tool__time">
                                        {item.elapsedS.toFixed(1)} s
                                    </span>
                                )}
                                <span className="ov-visually-hidden">
                                    {item.status === "running"
                                        ? "running"
                                        : item.status === "ok"
                                          ? "done"
                                          : "failed"}
                                </span>
                            </div>
                        );
                    case "image":
                        return (
                            <figure key={item.key} className="ov-seen">
                                {item.src ? (
                                    <button
                                        type="button"
                                        className="ov-seen__img"
                                        aria-label={`What it saw through the ${cameraName(item.camera)} camera; enlarge`}
                                        onClick={() => setZoomed(item.src)}
                                    >
                                        <img src={item.src} alt="" />
                                    </button>
                                ) : null}
                                <figcaption>
                                    Looked through the {cameraName(item.camera)}{" "}
                                    camera
                                </figcaption>
                            </figure>
                        );
                    case "answer":
                        return (
                            <div
                                key={item.key}
                                className={`ov-msg ov-msg--answer ${item.ok ? "is-ok" : item.stopped ? "is-stopped" : "is-failed"}`}
                            >
                                {item.text}
                                {item.costUsd !== undefined && (
                                    <span className="ov-msg__meta">
                                        ${item.costUsd.toFixed(3)}
                                    </span>
                                )}
                            </div>
                        );
                    case "notice":
                        return (
                            <div
                                key={item.key}
                                className={`ov-notice ov-notice--${item.tone}`}
                                role={
                                    item.tone === "error" ? "alert" : undefined
                                }
                            >
                                {item.text}
                            </div>
                        );
                }
            })}
            <div ref={end} />
            {zoomed && (
                <div
                    className="ov-sheet-backdrop"
                    onClick={() => setZoomed(undefined)}
                >
                    <img
                        className="ov-zoom"
                        src={zoomed}
                        alt="What the robot saw"
                    />
                </div>
            )}
        </div>
    );
};

/** The chat background opacities the opacity button steps through. */
const CHAT_OPACITIES = [0.2, 0.4, 0.7];

function nextChatOpacity(current: number): number {
    const index = CHAT_OPACITIES.findIndex((v) => Math.abs(v - current) < 0.01);
    return CHAT_OPACITIES[(index + 1) % CHAT_OPACITIES.length];
}

/** A circle filled as far as the chat is opaque. */
const OpacityGlyph = ({ level }: { level: number }) => (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
        <defs>
            <clipPath id="ov-opacity-clip">
                <rect x="0" y={24 - 24 * level} width="24" height="24" />
            </clipPath>
        </defs>
        <circle
            cx="12"
            cy="12"
            r="8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
        />
        <circle
            cx="12"
            cy="12"
            r="8"
            fill="currentColor"
            clipPath="url(#ov-opacity-clip)"
        />
    </svg>
);

const MicGlyph = () => (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" />
        <path
            d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
        />
    </svg>
);

const PlusGlyph = () => (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path
            d="M12 5v14M5 12h14"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
        />
    </svg>
);

const JoystickGlyph = () => (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <circle
            cx="12"
            cy="8"
            r="3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
        />
        <path
            d="M12 11.5V16M5 16h14v4H5z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
        />
    </svg>
);
