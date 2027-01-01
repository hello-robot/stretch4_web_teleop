/**
 * The robot's meshes, built by tools/build_robot_meshes.py and shipped with the
 * interface. A mesh is one or more colored parts, as stretch4_mujoco draws it: the head
 * is textured with its sensor face and has lit LED rings, the grippers' fingers are
 * split by color. Each .bin holds the parts' quantized vertices, triangle indices and,
 * when textured, texture coordinates; index.json says where each mesh's parts are, by
 * the mesh's path in the stretch4_urdf package.
 */

import * as THREE from "three";
import meshIndex from "operator/models/stretch4/index.json";
import body from "operator/models/stretch4/body.bin";
import calibration from "operator/models/stretch4/eoa_wrist_dw4_tool_calibration.bin";
import pg4 from "operator/models/stretch4/eoa_wrist_dw4_tool_pg4.bin";
import sg4 from "operator/models/stretch4/eoa_wrist_dw4_tool_sg4.bin";
import sg4v2 from "operator/models/stretch4/eoa_wrist_dw4_tool_sg4_v2.bin";
import tablet from "operator/models/stretch4/eoa_wrist_dw4_tool_tablet.bin";
import headTexture from "operator/models/stretch4/head_link.png";

interface PartEntry {
    vertexOffset: number;
    vertexCount: number;
    indexOffset: number;
    indexCount: number;
    min: number[];
    extent: number[];
    /** r, g, b 0-1. */
    color: number[];
    /** Drawn from this texture, with a (u, v) per triangle corner at uvOffset. */
    texture?: string;
    uvOffset?: number;
    /** Lit, like the LED rings: its color whatever the light. */
    emissive?: boolean;
    metal?: boolean;
}

interface MeshEntry {
    file: string;
    parts: PartEntry[];
}

/** One colored piece of a mesh. Shared between views: do not dispose. */
export interface MeshPart {
    geometry: THREE.BufferGeometry;
    color: number[];
    texture?: THREE.Texture;
    emissive: boolean;
    metal: boolean;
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

const TEXTURE_URLS: Record<string, string> = {
    head_link: headTexture,
};

const files = new Map<string, Promise<ArrayBuffer>>();
const meshes = new Map<string, Promise<MeshPart[] | null>>();
const textures = new Map<string, Promise<THREE.Texture>>();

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

function loadTexture(name: string): Promise<THREE.Texture> {
    let texture = textures.get(name);
    if (!texture) {
        const url = TEXTURE_URLS[name];
        texture = url
            ? new THREE.TextureLoader().loadAsync(url).then((loaded) => {
                  loaded.colorSpace = THREE.SRGBColorSpace;
                  return loaded;
              })
            : Promise.reject(new Error(`No texture ${name}`));
        texture.catch(() => textures.delete(name));
        textures.set(name, texture);
    }
    return texture;
}

/**
 * A mesh's colored parts, shaded flat, or null if the interface does not ship it.
 *
 * Args:
 *     key: The mesh's path in stretch4_urdf, as the robot model names it.
 */
export function loadMeshParts(key: string): Promise<MeshPart[] | null> {
    let parts = meshes.get(key);
    if (!parts) {
        const entry = INDEX[key];
        parts = entry
            ? loadFile(entry.file)
                  .then((buffer) =>
                      Promise.all(entry.parts.map((part) => build(buffer, part)))
                  )
                  .catch((err) => {
                      console.warn(`3D view: mesh ${key} unavailable:`, err);
                      meshes.delete(key);
                      return null;
                  })
            : Promise.resolve(null);
        meshes.set(key, parts);
    }
    return parts;
}

async function build(buffer: ArrayBuffer, entry: PartEntry): Promise<MeshPart> {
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
    // Unindexed, the vertices run in index order: one per triangle corner.
    const flat = indexed.toNonIndexed();
    flat.computeVertexNormals();
    indexed.dispose();
    let texture: THREE.Texture | undefined;
    if (entry.texture && entry.uvOffset !== undefined) {
        const quantizedUv = new Uint16Array(
            buffer,
            entry.uvOffset,
            entry.indexCount * 2
        );
        const uv = new Float32Array(quantizedUv.length);
        for (let i = 0; i < uv.length; i++) uv[i] = quantizedUv[i] / 65535;
        flat.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
        texture = await loadTexture(entry.texture);
    }
    return {
        geometry: flat,
        color: entry.color,
        texture,
        emissive: Boolean(entry.emissive),
        metal: Boolean(entry.metal),
    };
}
