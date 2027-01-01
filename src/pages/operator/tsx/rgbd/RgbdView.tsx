/**
 * The 3D view: the robot's model, posed from its joints, inside the point clouds of the
 * head cameras (colored lidar points). Drag to orbit, pinch or scroll to zoom.
 *
 * Loaded lazily (three.js is large). Renders only when something changes, and only while
 * it is on screen: scrolled away, hidden, or in a background tab, it neither draws nor
 * keeps the robot computing clouds.
 */

import React from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { RobotModelMessage } from "shared/util";
import {
    getCloudParts,
    getRobotModel,
    getRobotPose,
    useRgbd,
    useRgbdStream,
} from "./rgbdStore";
import { loadMeshGeometry, meshColor } from "./robotMeshes";

export interface RgbdViewProps {
    /** Orbit and zoom with the pointer. Off in small picture-in-pictures. */
    interactive?: boolean;
    /** Pixels along the right edge a floating panel covers; the robot frames left of it. */
    insetRight?: number;
    className?: string;
}

const UP = new THREE.Vector3(0, 0, 1);
/** Where the camera looks: about the middle of the robot and what is in front of it. */
const HOME_TARGET = new THREE.Vector3(0.35, 0, 0.75);
/** From behind and to the left of the robot, looking down a little. */
const HOME_DIRECTION = new THREE.Vector3(-1.0, 0.62, 0.55).normalize();
/** Height of scene to fit in view: the robot is about 1.6 m tall. */
const FIT_HEIGHT_M = 2.8;
const FOV_DEG = 45;
/** Cloud points drawn as discs this wide, in metres: wider than the ~2.7 cm
 * between sent points, so neighbours overlap into surfaces. */
const POINT_SIZE_M = 0.06;

let pointDisc: THREE.Texture | undefined;

/**
 * A white disc on transparent, to draw cloud points round instead of square. White
 * keeps each point's own color; the corners are discarded (alphaTest), so overlapping
 * points need no transparency sorting.
 */
function pointDiscTexture(): THREE.Texture {
    if (!pointDisc) {
        const size = 64;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext("2d");
        if (context) {
            context.fillStyle = "#fff";
            context.beginPath();
            context.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2);
            context.fill();
        }
        pointDisc = new THREE.CanvasTexture(canvas);
    }
    return pointDisc;
}
/** Joint changes smaller than this (m or rad) are sensor noise, not worth a frame. */
const POSE_EPSILON = 1e-4;

/**
 * Whether an element is on screen: laid out, in the viewport, and in a visible tab.
 * Not whether something covers it.
 */
function useOnScreen(ref: React.RefObject<HTMLElement>): boolean {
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

/**
 * Put the camera where the whole robot fits the view, at any aspect ratio.
 */
function fitCamera(
    camera: THREE.PerspectiveCamera,
    target: THREE.Vector3,
    visibleAspect: number = camera.aspect
) {
    const halfFov = THREE.MathUtils.degToRad(FOV_DEG / 2);
    // Narrow views fit width instead of height, so the robot does not get cut off.
    const fit = FIT_HEIGHT_M / Math.min(1, visibleAspect);
    const distance = fit / 2 / Math.tan(halfFov);
    camera.position.copy(target).addScaledVector(HOME_DIRECTION, distance);
    camera.lookAt(target);
}

interface Posable {
    motion: THREE.Object3D;
    type: string;
    axis: THREE.Vector3;
    name: string;
    mimic?: { joint: string; multiplier: number; offset: number };
    /** The value it is posed at. */
    value?: number;
}

/** The robot's links and joints as three.js objects, rooted at base_footprint. */
function buildRobot(model: RobotModelMessage, onMeshLoaded: () => void) {
    const root = new THREE.Group();
    const links = new Map<string, THREE.Group>();
    const materials = new Map<string, THREE.MeshStandardMaterial>();
    // Colors as stretch4_mujoco's model has them, else the URDF's, else the shell's.
    const materialFor = (rgb: number[]) => {
        const key = rgb.map((v) => v.toFixed(3)).join(",");
        let material = materials.get(key);
        if (!material) {
            material = new THREE.MeshStandardMaterial({
                color: new THREE.Color().setRGB(
                    rgb[0],
                    rgb[1],
                    rgb[2],
                    THREE.SRGBColorSpace
                ),
                roughness: 0.6,
                metalness: 0.05,
            });
            materials.set(key, material);
        }
        return material;
    };
    for (const link of model.links ?? []) {
        const group = new THREE.Group();
        group.name = link.name;
        for (const visual of link.visuals) {
            const holder = new THREE.Group();
            holder.position.fromArray(visual.xyz);
            holder.rotation.set(
                visual.rpy[0],
                visual.rpy[1],
                visual.rpy[2],
                "ZYX"
            );
            holder.scale.fromArray(visual.scale);
            group.add(holder);
            const meshMaterial = materialFor(
                meshColor(visual.mesh) ?? visual.color ?? [0.9, 0.9, 0.88]
            );
            void loadMeshGeometry(visual.mesh).then((geometry) => {
                if (!geometry) return;
                holder.add(new THREE.Mesh(geometry, meshMaterial));
                onMeshLoaded();
            });
        }
        links.set(link.name, group);
    }
    const children = new Set<string>();
    const posables: Posable[] = [];
    for (const joint of model.joints ?? []) {
        const parent = links.get(joint.parent);
        const child = links.get(joint.child);
        if (!parent || !child) continue;
        children.add(joint.child);
        const frame = new THREE.Group();
        frame.position.fromArray(joint.xyz);
        frame.rotation.set(joint.rpy[0], joint.rpy[1], joint.rpy[2], "ZYX");
        const motion = new THREE.Group();
        frame.add(motion);
        motion.add(child);
        parent.add(frame);
        if (joint.type !== "fixed") {
            posables.push({
                motion,
                type: joint.type,
                axis: new THREE.Vector3().fromArray(joint.axis).normalize(),
                name: joint.name,
                mimic: joint.mimic,
            });
        }
    }
    links.forEach((group, name) => {
        if (!children.has(name)) root.add(group);
    });
    return { root, posables, materials: [...materials.values()] };
}

/** Pose the robot from its joints. Returns whether any joint moved. */
function poseRobot(posables: Posable[]): boolean {
    let moved = false;
    const pose = getRobotPose() as Record<string, number | null | undefined>;
    for (const joint of posables) {
        let value = pose[joint.name];
        if ((value === undefined || value === null) && joint.mimic) {
            const source = pose[joint.mimic.joint];
            if (typeof source === "number") {
                value = source * joint.mimic.multiplier + joint.mimic.offset;
            }
        }
        const v =
            typeof value === "number" && Number.isFinite(value) ? value : 0;
        if (
            joint.value !== undefined &&
            Math.abs(v - joint.value) < POSE_EPSILON
        ) {
            continue;
        }
        joint.value = v;
        moved = true;
        if (joint.type === "prismatic") {
            joint.motion.position.copy(joint.axis).multiplyScalar(v);
        } else {
            joint.motion.quaternion.setFromAxisAngle(joint.axis, v);
        }
    }
    return moved;
}

const RgbdView = ({
    interactive = true,
    insetRight = 0,
    className,
}: RgbdViewProps) => {
    const host = React.useRef<HTMLDivElement>(null);
    const onScreen = useOnScreen(host);
    const onScreenRef = React.useRef(onScreen);
    onScreenRef.current = onScreen;
    useRgbdStream(onScreen);
    const rgbd = useRgbd();
    const engine = React.useRef<{
        renderer: THREE.WebGLRenderer;
        scene: THREE.Scene;
        camera: THREE.PerspectiveCamera;
        controls: OrbitControls;
        clouds: THREE.Group;
        robot?: {
            root: THREE.Group;
            posables: Posable[];
            materials: THREE.Material[];
        };
        render: () => void;
    }>();
    const [failed, setFailed] = React.useState(false);
    const interactiveAtStart = React.useRef(interactive);
    const refitRef = React.useRef<() => void>();
    const insetRightRef = React.useRef(insetRight);
    insetRightRef.current = insetRight;
    const resizeRef = React.useRef<() => void>();
    const redrawIfStaleRef = React.useRef<() => void>();

    // Set up the scene once.
    React.useEffect(() => {
        const element = host.current;
        if (!element) return;
        let renderer: THREE.WebGLRenderer;
        try {
            renderer = new THREE.WebGLRenderer({
                antialias: true,
                alpha: true,
            });
        } catch {
            setFailed(true);
            return;
        }
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        renderer.setClearColor(0x000000, 0);
        element.appendChild(renderer.domElement);

        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(FOV_DEG, 1, 0.05, 60);
        camera.up.copy(UP);
        fitCamera(camera, HOME_TARGET);
        scene.add(new THREE.HemisphereLight(0xffffff, 0x122837, 1.3));
        const sun = new THREE.DirectionalLight(0xffffff, 1.4);
        sun.position.set(2, -1.5, 4);
        scene.add(sun);

        const grid = new THREE.GridHelper(10, 20, 0x5a6b7a, 0x2a3d4c);
        grid.rotation.x = Math.PI / 2;
        (grid.material as THREE.Material).transparent = true;
        (grid.material as THREE.Material).opacity = 0.45;
        scene.add(grid);

        const clouds = new THREE.Group();
        scene.add(clouds);

        const controls = new OrbitControls(camera, renderer.domElement);
        controls.target.copy(HOME_TARGET);
        controls.enabled = interactiveAtStart.current;
        controls.minDistance = 0.4;
        controls.maxDistance = 12;

        let frame = 0;
        // Off screen, a change is only noted; it is drawn once the view is back.
        let stale = false;
        // Meshes still loading call render() after the view is gone.
        let disposed = false;
        const render = () => {
            if (disposed) return;
            if (!onScreenRef.current) {
                stale = true;
                return;
            }
            stale = false;
            if (frame) return;
            frame = requestAnimationFrame(() => {
                frame = 0;
                renderer.render(scene, camera);
            });
        };
        redrawIfStaleRef.current = () => {
            if (stale) render();
        };
        controls.addEventListener("change", render);
        // Keep refitting to the view's size until the operator moves the camera.
        let moved = false;
        controls.addEventListener("start", () => {
            moved = true;
        });
        controls.update();

        const resize = () => {
            const { width, height } = element.getBoundingClientRect();
            if (!width || !height) return;
            renderer.setSize(width, height, false);
            // Center the projection in the part no floating panel covers. With a view
            // offset, three.js wants the aspect of the whole virtual frame; using the
            // visible part's aspect instead stretches everything sideways.
            const inset = Math.min(insetRightRef.current, width * 0.6);
            if (inset > 0) {
                camera.setViewOffset(
                    width + inset,
                    height,
                    inset,
                    0,
                    width,
                    height
                );
            } else {
                camera.clearViewOffset();
            }
            camera.aspect = (width + inset) / height;
            camera.updateProjectionMatrix();
            if (!moved) {
                fitCamera(camera, controls.target, (width - inset) / height);
                controls.update();
            }
            render();
        };
        resizeRef.current = resize;
        refitRef.current = () => {
            moved = false;
            controls.target.copy(HOME_TARGET);
            resize();
        };
        const observer = new ResizeObserver(resize);
        observer.observe(element);
        resize();

        engine.current = { renderer, scene, camera, controls, clouds, render };
        return () => {
            disposed = true;
            observer.disconnect();
            cancelAnimationFrame(frame);
            controls.dispose();
            clouds.children.forEach((child) => {
                const points = child as THREE.Points;
                points.geometry.dispose();
                (points.material as THREE.Material).dispose();
            });
            // The robot's geometries are shared between views (robotMeshes caches them).
            engine.current?.robot?.materials.forEach((material) =>
                material.dispose()
            );
            (grid.material as THREE.Material).dispose();
            grid.geometry.dispose();
            renderer.dispose();
            // Give the GPU context back now rather than whenever it is collected;
            // browsers allow only a few at a time.
            renderer.forceContextLoss();
            renderer.domElement.remove();
            engine.current = undefined;
            redrawIfStaleRef.current = undefined;
        };
    }, []);

    React.useEffect(() => {
        if (engine.current) engine.current.controls.enabled = interactive;
    }, [interactive]);

    React.useEffect(() => {
        resizeRef.current?.();
    }, [insetRight]);

    React.useEffect(() => {
        if (onScreen) redrawIfStaleRef.current?.();
    }, [onScreen]);

    // Clouds: one Points object per camera part.
    React.useEffect(() => {
        const current = engine.current;
        if (!current) return;
        const parts = getCloudParts();
        const existing = new Map(
            current.clouds.children.map((child) => [
                child.name,
                child as THREE.Points,
            ])
        );
        parts.forEach((part, key) => {
            let points = existing.get(key);
            if (!points) {
                points = new THREE.Points(
                    new THREE.BufferGeometry(),
                    new THREE.PointsMaterial({
                        // World-sized splats that scale with distance, so the
                        // lidar's sparse returns read as surfaces, not dots.
                        size: POINT_SIZE_M,
                        sizeAttenuation: true,
                        vertexColors: true,
                        // Round points.
                        map: pointDiscTexture(),
                        alphaTest: 0.5,
                    })
                );
                points.name = key;
                points.frustumCulled = false;
                current.clouds.add(points);
            }
            points.geometry.setAttribute(
                "position",
                new THREE.BufferAttribute(part.positions, 3)
            );
            points.geometry.setAttribute(
                "color",
                new THREE.BufferAttribute(part.colors, 3, true)
            );
            existing.delete(key);
        });
        existing.forEach((points) => {
            points.geometry.dispose();
            (points.material as THREE.Material).dispose();
            current.clouds.remove(points);
        });
        current.render();
    }, [rgbd.cloudRevision]);

    // The robot model, once the robot has described it.
    React.useEffect(() => {
        const current = engine.current;
        const model = getRobotModel();
        if (!current || !model?.links || current.robot) return;
        current.robot = buildRobot(model, current.render);
        current.scene.add(current.robot.root);
        poseRobot(current.robot.posables);
        current.render();
    }, [rgbd.hasModel]);

    React.useEffect(() => {
        const current = engine.current;
        if (!current?.robot) return;
        if (poseRobot(current.robot.posables)) current.render();
    }, [rgbd.poseRevision]);

    const waiting = getCloudParts().size === 0;

    return (
        <div
            className={`ov-3d ${className ?? ""}`}
            aria-label="3D view of the robot"
        >
            <div ref={host} className="ov-3d__canvas" />
            {failed ? (
                <p className="ov-3d__note">
                    3D needs WebGL, which this browser has off.
                </p>
            ) : waiting ? (
                <p className="ov-3d__note">
                    Waiting for the robot&apos;s 3D view…
                </p>
            ) : null}
            {interactive && !failed && (
                <button
                    type="button"
                    className="ov-3d__home"
                    aria-label="Reset 3D view"
                    title="Reset the 3D view"
                    onClick={() => refitRef.current?.()}
                >
                    <svg
                        viewBox="0 0 24 24"
                        width="18"
                        height="18"
                        aria-hidden="true"
                    >
                        <path
                            d="M4 12a8 8 0 1 0 2.4-5.7M4 4v4h4"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                        />
                    </svg>
                </button>
            )}
        </div>
    );
};

export default RgbdView;
