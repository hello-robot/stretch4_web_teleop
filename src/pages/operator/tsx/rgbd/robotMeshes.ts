/**
 * The robot's meshes, built by tools/build_robot_meshes.py and shipped with the
 * interface. Each .bin holds quantized vertices and triangle indices; index.json says
 * where each mesh is, by its path in the stretch4_urdf package.
 */

import * as THREE from "three";
import meshIndex from "operator/models/stretch4/index.json";
import body from "operator/models/stretch4/body.bin";
import calibration from "operator/models/stretch4/eoa_wrist_dw4_tool_calibration.bin";
import pg4 from "operator/models/stretch4/eoa_wrist_dw4_tool_pg4.bin";
import sg4 from "operator/models/stretch4/eoa_wrist_dw4_tool_sg4.bin";
import sg4v2 from "operator/models/stretch4/eoa_wrist_dw4_tool_sg4_v2.bin";
import tablet from "operator/models/stretch4/eoa_wrist_dw4_tool_tablet.bin";

interface MeshEntry {
    file: string;
    vertexOffset: number;
    vertexCount: number;
    indexOffset: number;
    indexCount: number;
    min: number[];
    extent: number[];
    /** r, g, b 0-1, as stretch4_mujoco colors the part. */
    color?: number[];
}

const INDEX = meshIndex as Record<string, MeshEntry>;

const FILE_URLS: Record<string, string> = {
    body,
    eoa_wrist_dw4_tool_calibration: calibration,
    eoa_wrist_dw4_tool_pg4: pg4,
    eoa_wrist_dw4_tool_sg4: sg4,
    eoa_wrist_dw4_tool_sg4_v2: sg4v2,
    eoa_wrist_dw4_tool_tablet: tablet,
};

const files = new Map<string, Promise<ArrayBuffer>>();
const geometries = new Map<string, Promise<THREE.BufferGeometry | null>>();

function loadFile(name: string): Promise<ArrayBuffer> {
    let file = files.get(name);
    if (!file) {
        const url = FILE_URLS[name];
        file = url
            ? fetch(url).then((response) => {
                  if (!response.ok)
                      throw new Error(`${url}: ${response.status}`);
                  return response.arrayBuffer();
              })
            : Promise.reject(new Error(`No mesh file ${name}`));
        // Let a later view try again after a failed download.
        file.catch(() => files.delete(name));
        files.set(name, file);
    }
    return file;
}

/** The color stretch4_mujoco gives a mesh, if the interface knows it. */
export function meshColor(key: string): number[] | undefined {
    return INDEX[key]?.color;
}

/**
 * A mesh's geometry, shaded flat, or null if the interface does not ship it.
 *
 * Args:
 *     key: The mesh's path in stretch4_urdf, as the robot model names it.
 */
export function loadMeshGeometry(
    key: string
): Promise<THREE.BufferGeometry | null> {
    let geometry = geometries.get(key);
    if (!geometry) {
        const entry = INDEX[key];
        geometry = entry
            ? loadFile(entry.file)
                  .then((buffer) => build(buffer, entry))
                  .catch((err) => {
                      console.warn(`3D view: mesh ${key} unavailable:`, err);
                      geometries.delete(key);
                      return null;
                  })
            : Promise.resolve(null);
        geometries.set(key, geometry);
    }
    return geometry;
}

function build(buffer: ArrayBuffer, entry: MeshEntry): THREE.BufferGeometry {
    const quantized = new Uint16Array(
        buffer,
        entry.vertexOffset,
        entry.vertexCount * 3
    );
    const positions = new Float32Array(quantized.length);
    for (let i = 0; i < quantized.length; i++) {
        const axis = i % 3;
        positions[i] =
            entry.min[axis] + (quantized[i] / 65535) * entry.extent[axis];
    }
    const indices = new Uint16Array(
        buffer,
        entry.indexOffset,
        entry.indexCount
    );
    const indexed = new THREE.BufferGeometry();
    indexed.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    indexed.setIndex(new THREE.BufferAttribute(new Uint16Array(indices), 1));
    // Flat shading reads well on reduced CAD meshes; smooth normals smear their edges.
    const flat = indexed.toNonIndexed();
    flat.computeVertexNormals();
    indexed.dispose();
    return flat;
}
