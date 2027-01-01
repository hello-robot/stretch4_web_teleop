/**
 * The operator page's views, switched with tabs along the top:
 *
 * - Classic: the mobile teleop interface (pads, AutoNav, saved poses, voice).
 * - Big Buttons: every joint on one screen as large targets, with keyboard and gamepad.
 * - AI Assist: text or voice tasks for stretch4_harness's cloud model; shown only when
 *   the robot has the harness.
 *
 * One view is mounted at a time (some function providers hold a single callback), and
 * switching stops any motion. The choice is remembered per browser, and ?view=classic |
 * buttons | ai picks one from a link.
 */

import React from "react";
import "operator/css/OperatorViews.css";
import { RemoteStream } from "shared/util";
import { FunctionProvider } from "../function_providers/FunctionProvider";
import { useHarness } from "../harness/harnessStore";
import {
    collisionAvoidanceFunctionProvider,
    drinkLockFunctionProvider,
} from "..";
import antiCollisionIcon from "operator/icons/IconAntiCollision.png";
import drinkLockIcon from "operator/icons/IconDrink.svg";
import { MobileOperator } from "../MobileOperator";
import { StorageHandler } from "../storage_handler/StorageHandler";
import { LayoutDefinition } from "../utils/component_definitions";
import { BigButtonsView } from "./bigbuttons/BigButtonsView";
import { HarnessView } from "./harness/HarnessView";

export type OperatorViewId = "classic" | "buttons" | "ai";
/** What to open Classic on, when another view sends the operator there. */
export type ClassicIntent = "autonav" | "saved-poses";

const STORAGE_KEY = "stretch4.operator.view";
const VIEWS: OperatorViewId[] = ["classic", "buttons", "ai"];

function initialView(): OperatorViewId {
    const fromUrl = new URL(window.location.href).searchParams.get("view");
    if (fromUrl && (VIEWS as string[]).includes(fromUrl))
        return fromUrl as OperatorViewId;
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved && (VIEWS as string[]).includes(saved))
        return saved as OperatorViewId;
    return "classic";
}

const TAB_LABELS: Record<OperatorViewId, string> = {
    classic: "Classic",
    buttons: "Big Buttons",
    ai: "AI Assist",
};

const TAB_ICONS: Record<OperatorViewId, React.ReactNode> = {
    classic: (
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <rect
                x="7"
                y="2.5"
                width="10"
                height="19"
                rx="2.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
            />
            <path
                d="M10.5 18.5h3"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
            />
        </svg>
    ),
    buttons: (
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <rect x="3" y="3" width="8" height="8" rx="2" fill="currentColor" />
            <rect
                x="13"
                y="3"
                width="8"
                height="8"
                rx="2"
                fill="currentColor"
                opacity="0.6"
            />
            <rect
                x="3"
                y="13"
                width="8"
                height="8"
                rx="2"
                fill="currentColor"
                opacity="0.6"
            />
            <rect
                x="13"
                y="13"
                width="8"
                height="8"
                rx="2"
                fill="currentColor"
            />
        </svg>
    ),
    ai: (
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path
                d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9zM18.5 15l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z"
                fill="currentColor"
            />
        </svg>
    ),
};

export const OperatorShell = (props: {
    remoteStreams: Map<string, RemoteStream>;
    layout: LayoutDefinition;
    storageHandler: StorageHandler;
}) => {
    const [view, setView] = React.useState<OperatorViewId>(initialView);
    const [classicIntent, setClassicIntent] = React.useState<ClassicIntent>();
    const { capability } = useHarness();
    const aiAvailable = Boolean(capability?.available);
    // Until the robot answers, an AI view chosen earlier waits rather than falling back.
    const aiKnownMissing = capability !== undefined && !capability.available;
    const shown: OperatorViewId =
        view === "ai" && aiKnownMissing ? "classic" : view;
    const tabs = VIEWS.filter(
        (id) => id !== "ai" || aiAvailable || view === "ai"
    );

    // Classic's status badges, shown beside the view buttons in every view.
    const [collision, setCollision] = React.useState(() =>
        collisionAvoidanceFunctionProvider.getState()
    );
    const [drinkLocked, setDrinkLocked] = React.useState(() =>
        drinkLockFunctionProvider.getDrinkLockState()
    );
    React.useEffect(
        () =>
            collisionAvoidanceFunctionProvider.setStateChangeCallback(
                setCollision
            ),
        []
    );
    React.useEffect(
        () =>
            drinkLockFunctionProvider.setDrinkLockStateChangeCallback(
                setDrinkLocked
            ),
        []
    );
    const collisionOn = collision.collisionMonitorActive && collision.enabled;

    const switchTo = React.useCallback(
        (next: OperatorViewId, intent?: ClassicIntent) => {
            FunctionProvider.stopAllActions(true);
            setClassicIntent(next === "classic" ? intent : undefined);
            setView(next);
            try {
                window.localStorage.setItem(STORAGE_KEY, next);
            } catch {
                // Not remembered in private mode.
            }
        },
        []
    );
    const openClassic = React.useCallback(
        (intent?: ClassicIntent) => switchTo("classic", intent),
        [switchTo]
    );

    // The Classic layout sizes its scene from the viewport; tell it about the tab bar.
    React.useEffect(() => {
        document.documentElement.style.setProperty("--view-tabs-h", "56px");
        return () => {
            document.documentElement.style.removeProperty("--view-tabs-h");
        };
    }, []);

    const onTabKeyDown = (event: React.KeyboardEvent, index: number) => {
        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
        event.preventDefault();
        const next =
            tabs[
                (index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) %
                    tabs.length
            ];
        switchTo(next);
        document.getElementById(`ov-tab-${next}`)?.focus();
    };

    return (
        <div className={`ov-shell is-${shown}`}>
            <nav className="ov-tabs" aria-label="Operator views">
                <div className="ov-tabs__track" role="tablist">
                    {tabs.map((id, index) => (
                        <button
                            key={id}
                            id={`ov-tab-${id}`}
                            type="button"
                            role="tab"
                            aria-selected={shown === id}
                            aria-controls="ov-panel"
                            tabIndex={shown === id ? 0 : -1}
                            className={`ov-tab ${shown === id ? "is-on" : ""}`}
                            onClick={() => switchTo(id)}
                            onKeyDown={(event) => onTabKeyDown(event, index)}
                        >
                            <span className="ov-tab__icon" aria-hidden="true">
                                {TAB_ICONS[id]}
                            </span>
                            <span className="ov-tab__label">
                                {TAB_LABELS[id]}
                            </span>
                            {id === "ai" &&
                                capability?.state === "running" &&
                                shown !== "ai" && (
                                    <span
                                        className="ov-tab__badge"
                                        aria-label="working"
                                    />
                                )}
                        </button>
                    ))}
                </div>
                <div className="ov-badges" role="status" aria-live="polite">
                    <span
                        className={`ov-badge ${collisionOn ? "is-on" : ""}`}
                        aria-hidden={!collisionOn}
                    >
                        <img
                            src={antiCollisionIcon}
                            alt="Collision detection on"
                        />
                    </span>
                    <span
                        className={`ov-badge ov-badge--drink ${drinkLocked ? "is-on" : ""}`}
                        aria-hidden={!drinkLocked}
                    >
                        <img src={drinkLockIcon} alt="DrinkLock on" />
                    </span>
                </div>
            </nav>
            <div
                id="ov-panel"
                role="tabpanel"
                aria-labelledby={`ov-tab-${shown}`}
                className="ov-panel"
            >
                {shown === "classic" && (
                    <MobileOperator
                        remoteStreams={props.remoteStreams}
                        layout={props.layout}
                        storageHandler={props.storageHandler}
                        initialIntent={classicIntent}
                    />
                )}
                {shown === "buttons" && (
                    <BigButtonsView
                        remoteStreams={props.remoteStreams}
                        layout={props.layout}
                        storageHandler={props.storageHandler}
                        openClassic={openClassic}
                    />
                )}
                {shown === "ai" && (
                    <HarnessView
                        remoteStreams={props.remoteStreams}
                        layout={props.layout}
                        storageHandler={props.storageHandler}
                        openClassic={openClassic}
                    />
                )}
            </div>
        </div>
    );
};
