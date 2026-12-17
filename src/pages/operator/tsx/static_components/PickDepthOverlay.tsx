import React from "react";
import { MAX_PICK_ERROR, PickDepth, pickDepthReader } from "shared/cameraClick";

/** Distances, in meters, at the two ends of the color scale. */
const NEAREST = 0.4;
const FARTHEST = 4;
/** Video pixels per overlay pixel. */
const SCALE = 8;

/** The Turbo color map, for x from 0 (blue) to 1 (red). Returns 0 to 255 each. */
function turbo(x: number): [number, number, number] {
    const channel = (c: number[]) =>
        255 * c.reduceRight((sum, coefficient) => sum * x + coefficient, 0);
    return [
        channel([0.1357, 4.5974, -42.3277, 130.5887, -150.5666, 58.1375]),
        channel([0.0914, 2.1856, 4.8052, -14.0195, 4.2109, 2.7747]),
        channel([0.1067, 12.5925, -60.1097, 109.0745, -88.5066, 26.8183]),
    ];
}

/**
 * Colors a camera view by distance, red for near, where an object can be picked
 * accurately, and darkens the rest.
 */
export const PickDepthOverlay = (props: {
    depth: PickDepth;
    /** The video to cover. */
    video: HTMLVideoElement | null;
}) => {
    const canvasRef = React.useRef<HTMLCanvasElement>(null);

    React.useEffect(() => {
        const canvas = canvasRef.current;
        const context = canvas?.getContext("2d");
        const video = props.video;
        if (!canvas || !context || !video?.videoWidth) return;
        canvas.width = Math.round(video.videoWidth / SCALE);
        canvas.height = Math.round(video.videoHeight / SCALE);
        canvas.style.marginTop = video.style.marginTop;

        const read = pickDepthReader(props.depth);
        const image = context.createImageData(canvas.width, canvas.height);
        for (let y = 0, i = 0; y < canvas.height; y++) {
            for (let x = 0; x < canvas.width; x++, i += 4) {
                const estimate = read({
                    u: (x + 0.5) / canvas.width,
                    v: (y + 0.5) / canvas.height,
                });
                if (estimate === "none" || estimate.error > MAX_PICK_ERROR) {
                    image.data.set([0, 0, 0, 140], i);
                    continue;
                }
                const level =
                    Math.log(FARTHEST / estimate.distance) /
                    Math.log(FARTHEST / NEAREST);
                const color = turbo(Math.min(Math.max(level, 0), 1));
                image.data.set([...color, 80], i);
            }
        }
        context.putImageData(image, 0, 0);
    }, [props.depth, props.video]);

    return (
        <canvas
            ref={canvasRef}
            className="simple-video-canvas pick-depth-overlay"
            aria-hidden="true"
        />
    );
};
