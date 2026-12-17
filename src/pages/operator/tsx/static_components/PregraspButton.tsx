import AdsClickIcon from "@mui/icons-material/AdsClick";
import React from "react";
import "operator/css/PregraspButton.css";
import { FunctionProvider } from "../function_providers/FunctionProvider";
import MagneticWrapper from "./MagneticWrapper";

/** Turns on picking an object in the camera views; pressed again, turns it off. */
export const PregraspButton = (props: {
    isPicking: boolean;
    disabled: boolean;
    onToggle: () => void;
}) => (
    <div className="pregrasp-slot">
        <MagneticWrapper>
            <button
                type="button"
                className={`button-pregrasp ${props.isPicking ? "active" : ""}`}
                onPointerDown={() => FunctionProvider.stopAllActions(true)}
                onClick={() => {
                    if (!props.disabled) props.onToggle();
                }}
                // Not `disabled`: that also stops the pointer events MagneticWrapper
                // needs to let go of the button.
                aria-disabled={props.disabled}
                aria-label="Pre-grasp"
                aria-pressed={props.isPicking}
            >
                <AdsClickIcon />
                <span aria-hidden="true">PRE-GRASP</span>
            </button>
        </MagneticWrapper>
    </div>
);
