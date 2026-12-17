/**
 * Maps a click on a displayed camera stream back to the image the robot's
 * camera took. Coordinates are fractions (0 to 1) of an image's width and height,
 * so the resolution a stream is scaled to on the way does not matter.
 */

export interface ImagePoint {
    u: number;
    v: number;
}

/** How configure_video_streams.py turns a head camera's image into the overhead stream. */
export interface OverheadView {
    camera: "left" | "right" | "center";
    /** Size of the camera's image in pixels. */
    width: number;
    height: number;
    crop: { x_min: number; x_max: number; y_min: number; y_max: number } | null;
    rotate:
        | "ROTATE_90_CLOCKWISE"
        | "ROTATE_180"
        | "ROTATE_90_COUNTERCLOCKWISE"
        | null;
}

/**
 * Find the point of a video that is drawn at a place on the page.
 *
 * Args:
 *     clientX, clientY: The place, as in a mouse event.
 *     box: The video element's bounding box on the page.
 *     video: The video's own size in pixels.
 *     objectFit: The element's CSS object-fit, "cover" or "fill".
 *
 * Returns:
 *     The point, or undefined if the video is not drawn there.
 */
export function clickToVideoPoint(
    clientX: number,
    clientY: number,
    box: { left: number; top: number; width: number; height: number },
    video: { width: number; height: number },
    objectFit: string,
): ImagePoint | undefined {
    if (!box.width || !box.height || !video.width || !video.height) {
        return undefined;
    }
    let { width, height } = box;
    if (objectFit === "cover") {
        const scale = Math.max(
            box.width / video.width,
            box.height / video.height,
        );
        width = video.width * scale;
        height = video.height * scale;
    }
    // The part that does not fit the box is cut off equally on both sides.
    const u = (clientX - box.left + (width - box.width) / 2) / width;
    const v = (clientY - box.top + (height - box.height) / 2) / height;
    return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? { u, v } : undefined;
}

/**
 * Find the point of a head camera's own image shown at a point of the overhead stream.
 *
 * Returns:
 *     The point, or undefined where the stream shows padding around the image.
 */
export function overheadPointToCamera(
    point: ImagePoint,
    view: OverheadView,
): ImagePoint | undefined {
    let { u, v } = point;
    switch (view.rotate) {
        case "ROTATE_90_CLOCKWISE":
            [u, v] = [v, 1 - u];
            break;
        case "ROTATE_90_COUNTERCLOCKWISE":
            [u, v] = [1 - v, u];
            break;
        case "ROTATE_180":
            [u, v] = [1 - u, 1 - v];
            break;
    }
    if (view.crop) {
        const { x_min, x_max, y_min, y_max } = view.crop;
        u = (x_min + u * (x_max - x_min)) / view.width;
        v = (y_min + v * (y_max - y_min)) / view.height;
    }
    return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? { u, v } : undefined;
}
