import React, {
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useRef,
    useState,
} from "react";
import { createPortal } from "react-dom";

/** Space between the trigger and the tip. */
const GAP_PX = 5;
const ENTER_MS = 200;
/** Matches the .hr-tooltip opacity and transform transition. */
const MOTION_MS = 250;

type TipBox = {
    top: number | "auto";
    bottom: number | "auto";
    right: number;
};

type TipHandlers = {
    ref?: React.Ref<HTMLElement | null>;
    onPointerEnter?: React.PointerEventHandler<HTMLElement>;
    onPointerLeave?: React.PointerEventHandler<HTMLElement>;
    onFocus?: React.FocusEventHandler<HTMLElement>;
    onBlur?: React.FocusEventHandler<HTMLElement>;
};

const assignRef = (
    ref: React.Ref<HTMLElement | null> | undefined,
    node: HTMLElement | null
) => {
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
};

/** Right edge aligned with the trigger, `GAP_PX` above or below it. */
const placeTip = (anchor: DOMRect, placement: "above" | "below"): TipBox => {
    const right = window.innerWidth - anchor.right;
    if (placement === "above") {
        return {
            top: "auto",
            bottom: window.innerHeight - anchor.top + GAP_PX,
            right,
        };
    }
    return { top: anchor.bottom + GAP_PX, bottom: "auto", right };
};

const sameBox = (a: TipBox | null, b: TipBox) =>
    a !== null && a.top === b.top && a.bottom === b.bottom && a.right === b.right;

/**
 * Shows `text` on hover and keyboard focus. Portaled so a card's overflow
 * or shadow doesn't clip it, and so the words aren't part of the trigger's
 * accessible name. No text renders the child unchanged.
 */
export const HoverTip = ({
    text,
    placement = "below",
    children,
}: {
    text: string | null;
    /** Which side of the trigger the tip sits on. */
    placement?: "above" | "below";
    children: React.ReactElement;
}) => {
    const id = useId();
    const anchor = useRef<HTMLElement | null>(null);
    const priorRef = useRef<React.Ref<HTMLElement | null> | undefined>(undefined);
    const enterTimer = useRef<number | null>(null);
    const hovering = useRef(false);
    const dismissed = useRef(false);
    const [open, openSet] = useState(false);
    const [box, boxSet] = useState<TipBox | null>(null);
    /** Stays mounted through the leave transition. */
    const [held, heldSet] = useState(false);
    /** Drives the visible opacity and shift. Applied a frame after mount. */
    const [shown, shownSet] = useState(false);
    const child = children.props as TipHandlers;

    priorRef.current =
        (children as { ref?: React.Ref<HTMLElement | null> }).ref ?? child.ref;

    const clearEnter = () => {
        if (enterTimer.current == null) return;
        window.clearTimeout(enterTimer.current);
        enterTimer.current = null;
    };

    const hide = () => {
        clearEnter();
        openSet(false);
    };

    const move = useCallback(() => {
        const el = anchor.current;
        if (!el) return;
        const next = placeTip(el.getBoundingClientRect(), placement);
        boxSet((prev) => (sameBox(prev, next) ? prev : next));
    }, [placement]);

    const show = () => {
        if (dismissed.current || !text) return;
        move();
        openSet(true);
    };

    const setAnchor = useCallback((node: HTMLElement | null) => {
        anchor.current = node;
        assignRef(priorRef.current, node);
    }, []);

    useEffect(() => () => clearEnter(), []);

    useEffect(() => {
        if (text) return;
        clearEnter();
        openSet(false);
        dismissed.current = false;
    }, [text]);

    useLayoutEffect(() => {
        if (open) move();
    }, [open, text, move]);

    useLayoutEffect(() => {
        if (open) {
            heldSet(true);
            return;
        }
        shownSet(false);
    }, [open]);

    useEffect(() => {
        if (!held || !open) return;
        const frame = requestAnimationFrame(() => shownSet(true));
        return () => cancelAnimationFrame(frame);
    }, [held, open]);

    useEffect(() => {
        if (open || !held) return;
        const ms = window.matchMedia("(prefers-reduced-motion: reduce)").matches
            ? 0
            : MOTION_MS;
        const timer = window.setTimeout(() => heldSet(false), ms);
        return () => window.clearTimeout(timer);
    }, [open, held]);

    useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            dismissed.current = true;
            clearEnter();
            openSet(false);
        };
        window.addEventListener("resize", move);
        window.addEventListener("scroll", move, true);
        document.addEventListener("keydown", onKey);
        return () => {
            window.removeEventListener("resize", move);
            window.removeEventListener("scroll", move, true);
            document.removeEventListener("keydown", onKey);
        };
    }, [open, move]);

    if (!text) return children;

    return (
        <>
            {React.cloneElement(children, {
                ref: setAnchor,
                "aria-describedby": open ? id : undefined,
                onPointerEnter: (event: React.PointerEvent<HTMLElement>) => {
                    child.onPointerEnter?.(event);
                    if (event.pointerType !== "mouse") return;
                    hovering.current = true;
                    if (dismissed.current) return;
                    clearEnter();
                    enterTimer.current = window.setTimeout(show, ENTER_MS);
                },
                onPointerLeave: (event: React.PointerEvent<HTMLElement>) => {
                    child.onPointerLeave?.(event);
                    hovering.current = false;
                    dismissed.current = false;
                    if (!event.currentTarget.matches(":focus-visible")) hide();
                },
                onFocus: (event: React.FocusEvent<HTMLElement>) => {
                    child.onFocus?.(event);
                    if (!event.currentTarget.matches(":focus-visible")) return;
                    clearEnter();
                    show();
                },
                onBlur: (event: React.FocusEvent<HTMLElement>) => {
                    child.onBlur?.(event);
                    dismissed.current = false;
                    if (!hovering.current) hide();
                },
            } as TipHandlers)}
            {held && box
                ? createPortal(
                      <span
                          id={id}
                          role="tooltip"
                          className={[
                              "hr-tooltip",
                              placement === "above"
                                  ? "hr-tooltip--above"
                                  : "hr-tooltip--below",
                              shown ? "is-on" : "",
                          ]
                              .filter(Boolean)
                              .join(" ")}
                          style={{
                              top: box.top,
                              right: box.right,
                              bottom: box.bottom,
                          }}
                      >
                          {text}
                      </span>,
                      document.body
                  )
                : null}
        </>
    );
};
