import React from "react";
import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import CloseIcon from "@mui/icons-material/Close";
import ErrorIcon from "@mui/icons-material/Error";
import HelpIcon from "@mui/icons-material/Help";
import CircularProgress from "@mui/material/CircularProgress";
import {
    AUTO_CONTINUE_MS,
    localizeFlow,
    LocalizeStep,
    useLocalizeFlow,
} from "./localizeFlowStore";
import "operator/css/LocalizeFlowPanel.css";

type Tone = "busy" | "good" | "unsure" | "error" | "info";

interface PanelContent {
    tone: Tone;
    title: string;
    body?: string;
    actions?: { label: string; onClick: () => void; primary?: boolean; disabled?: boolean }[];
}

function contentFor(step: LocalizeStep): PanelContent | undefined {
    switch (step.kind) {
        case "idle":
            return undefined;
        case "auto":
            return {
                tone: "busy",
                title: "Finding Stretch on the map…",
                body: "Hold still while Stretch matches its lidar scan to the map.",
                actions: [{ label: "Place manually", onClick: () => localizeFlow.placeManually() }],
            };
        case "aruco":
            return {
                tone: step.detecting ? "busy" : "info",
                title: step.detecting ? "Looking for the tag…" : "Use the localization tag",
                body: step.detecting
                    ? undefined
                    : [step.note, "Turn Stretch so its camera faces the ArUco tag, then tap Detect."]
                          .filter(Boolean)
                          .join(" "),
                actions: [
                    {
                        label: "Detect tag",
                        onClick: () => localizeFlow.detectTag(),
                        primary: true,
                        disabled: step.detecting,
                    },
                    {
                        label: "Skip, place manually",
                        onClick: () => localizeFlow.placeManually(),
                        disabled: step.detecting,
                    },
                ],
            };
        case "manual":
            return {
                tone: "info",
                title: "Place Stretch on the map",
                body: [step.note, "Tap where Stretch is, set its heading, then confirm below."]
                    .filter(Boolean)
                    .join(" "),
                actions: [{ label: "Try auto again", onClick: () => localizeFlow.start() }],
            };
        case "checking":
            return {
                tone: "busy",
                title: "Checking the match…",
                body: "Comparing Stretch's scan with the map at the new pose.",
            };
        case "confirm":
            if (step.verdict === "good") {
                return {
                    tone: "good",
                    title: "Localized",
                    actions: [
                        {
                            label: "Fix it",
                            onClick: () =>
                                localizeFlow.placeManually("Tap where Stretch actually is."),
                        },
                    ],
                };
            }
            return {
                tone: "unsure",
                title: "Is this right?",
                body: step.note,
                actions: [
                    { label: "Looks right", onClick: () => localizeFlow.confirm(), primary: true },
                    {
                        label: "Fix it",
                        onClick: () =>
                            localizeFlow.placeManually("Tap where Stretch actually is."),
                    },
                ],
            };
        case "error":
            return {
                tone: "error",
                title: "Can't localize right now",
                body: step.text,
                actions: [
                    { label: "Try again", onClick: () => localizeFlow.start(), primary: true },
                    { label: "Place manually", onClick: () => localizeFlow.placeManually() },
                ],
            };
    }
}

function ToneIcon({ tone }: { tone: Tone }) {
    switch (tone) {
        case "busy":
            return <CircularProgress size={20} thickness={5} color="inherit" />;
        case "good":
            return <CheckCircleIcon fontSize="small" />;
        case "unsure":
            return <HelpIcon fontSize="small" />;
        case "error":
            return <ErrorIcon fontSize="small" />;
        default:
            return null;
    }
}

/** Step-by-step localization panel, shown over the AutoNav map while the flow is active. */
export const LocalizeFlowPanel: React.FC = () => {
    const { step } = useLocalizeFlow();
    const content = contentFor(step);
    if (!content) return null;
    const autoContinuing = step.kind === "confirm" && step.verdict === "good";

    return (
        <div className={`localize-panel localize-panel--${content.tone}`} role="status">
            <div className="localize-panel__header">
                <span className="localize-panel__icon" aria-hidden="true">
                    <ToneIcon tone={content.tone} />
                </span>
                <span className="localize-panel__title">{content.title}</span>
                <button
                    type="button"
                    className="localize-panel__close"
                    aria-label="Close localization"
                    onClick={() => localizeFlow.cancel()}
                >
                    <CloseIcon fontSize="small" />
                </button>
            </div>
            {content.body && <p className="localize-panel__body">{content.body}</p>}
            {content.actions && (
                <div className="localize-panel__actions">
                    {content.actions.map((action) => (
                        <button
                            key={action.label}
                            type="button"
                            className={`localize-panel__btn${action.primary ? " localize-panel__btn--primary" : ""}`}
                            onClick={action.onClick}
                            disabled={action.disabled}
                        >
                            {action.label}
                        </button>
                    ))}
                </div>
            )}
            {autoContinuing && (
                <div
                    className="localize-panel__countdown"
                    style={{ animationDuration: `${AUTO_CONTINUE_MS}ms` }}
                    aria-hidden="true"
                />
            )}
        </div>
    );
};

export default LocalizeFlowPanel;
