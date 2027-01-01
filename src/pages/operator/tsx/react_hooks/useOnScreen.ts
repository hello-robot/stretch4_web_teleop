import React from "react";

/**
 * Whether an element is on screen: laid out, in the viewport, and in a visible tab.
 * Not whether something covers it, nor whether it is see-through.
 */
export function useOnScreen(ref: React.RefObject<HTMLElement>): boolean {
    const [inView, setInView] = React.useState(true);
    const [pageVisible, setPageVisible] = React.useState(
        () => document.visibilityState !== "hidden"
    );
    React.useEffect(() => {
        const element = ref.current;
        if (!element || typeof IntersectionObserver === "undefined") return;
        const observer = new IntersectionObserver((entries) => {
            const entry = entries[entries.length - 1];
            setInView(entry.isIntersecting);
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, [ref]);
    React.useEffect(() => {
        const update = () =>
            setPageVisible(document.visibilityState !== "hidden");
        document.addEventListener("visibilitychange", update);
        return () => document.removeEventListener("visibilitychange", update);
    }, []);
    return inView && pageVisible;
}
