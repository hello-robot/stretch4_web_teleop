"""Build the 3D view's robot meshes from stretch4_urdf.

The interface draws the robot from its URDF (sent by the robot, see
stretch4_web_teleop_server/rgbd.py) with meshes it ships itself, because an operator on
Firebase Hosting cannot fetch files from the robot. This tool reduces stretch4_urdf's
visual STL meshes to a size a phone can download, and writes them to
src/pages/operator/models/stretch4/:

- body.bin and one <tool>.bin per tool: each mesh's vertices as uint16, quantized over
  the mesh's bounding box, then its triangle indices as uint16.
- index.json: for each mesh, named by its path inside the stretch4_urdf package (as the
  robot's URDF names it), the file, offsets and counts, and the box to dequantize with.

Run it with the system python, which has stretch4_urdf, whenever the meshes change:

    /usr/bin/python3 tools/build_robot_meshes.py
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parents[1]
OUTPUT = REPO / "src" / "pages" / "operator" / "models" / "stretch4"
MAX_FACES = 2500
"""Most triangles kept per mesh."""
MAX_FILE_BYTES = 450_000
"""Stay under pre-commit's check-added-large-files limit (500 KB)."""

SHELL = [0.9, 0.9, 0.88]
GREY = [0.5, 0.5, 0.5]
DARK = [0.15, 0.15, 0.15]
WHITE = [1.0, 1.0, 1.0]
PG4_FINGER = [0.05, 0.62, 0.85]
DARK_PARTS = (
    "wrist",
    "gripper",
    "tool",
    "quick_connect",
    "pjg_body",
    "grasp",
    "camera",
    "lidar",
    "sensor",
    "wheel",
)


def mesh_color(mesh: str) -> list[float]:
    """A mesh's color, by the rules stretch4_mujoco colors its robot model with.

    Mirrors the visual-geom coloring in stretch4_mujoco's
    models/stretch_4/mjcf_generator.py, in the same order, so the 3D view and the
    simulator look alike. The simulator also splits some meshes (the PG4 fingers'
    black base, the SG4 tag holders) into parts of their own color; here each mesh
    keeps its main color.

    Args:
        mesh: The mesh's name, without its extension, e.g. "arm_l4_link".
    """
    if "aruco" in mesh:
        return WHITE
    if mesh.startswith("finger_"):
        return PG4_FINGER  # PG4 fin-ray fingers; SG4's are "gripper_finger_*".
    if "finger_" in mesh:
        return SHELL
    if any(part in mesh for part in DARK_PARTS):
        return DARK
    if any(part in mesh for part in ("mast", "arm")):
        return GREY
    return SHELL


def stretch4_urdf_dir() -> Path:
    import stretch4_urdf  # noqa: PLC0415

    return Path(stretch4_urdf.__file__).resolve().parent


def reduce_mesh(path: Path, max_faces: int) -> tuple[np.ndarray, np.ndarray]:
    """A mesh's vertices (float32, metres) and triangles, with at most max_faces."""
    import open3d as o3d  # noqa: PLC0415
    import trimesh  # noqa: PLC0415

    mesh = trimesh.load(path, force="mesh")
    mesh.merge_vertices()
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    faces = np.asarray(mesh.faces, dtype=np.int64)
    if len(faces) > max_faces:
        o3d_mesh = o3d.geometry.TriangleMesh(
            o3d.utility.Vector3dVector(vertices), o3d.utility.Vector3iVector(faces)
        )
        o3d_mesh = o3d_mesh.simplify_quadric_decimation(max_faces)
        o3d_mesh.remove_unreferenced_vertices()
        vertices = np.asarray(o3d_mesh.vertices)
        faces = np.asarray(o3d_mesh.triangles)
    return vertices.astype(np.float32), faces.astype(np.int64)


def quantize(vertices: np.ndarray) -> tuple[np.ndarray, list[float], list[float]]:
    """Vertices as uint16 over their bounding box, with the box's min and extent."""
    low = vertices.min(axis=0)
    extent = np.maximum(vertices.max(axis=0) - low, 1e-9)
    q = np.round((vertices - low) / extent * 65535.0).astype("<u2")
    return q, [float(v) for v in low], [float(v) for v in extent]


def groups(package: Path) -> dict[str, list[Path]]:
    """Visual meshes by output file: the body, and each tool."""
    result = {
        "body": sorted(
            p
            for p in (package / "SE4_francis" / "meshes").glob("*.STL")
            if "_collision" not in p.name
        )
    }
    for tool in sorted((package / "SE4_tools").glob("*/meshes")):
        meshes = sorted(p for p in tool.glob("*.STL") if "_collision" not in p.name)
        if meshes:
            result[tool.parent.name] = meshes
    return result


def build(output: Path, max_faces: int = MAX_FACES) -> dict:
    package = stretch4_urdf_dir()
    output.mkdir(parents=True, exist_ok=True)
    index: dict[str, dict] = {}
    for name, meshes in groups(package).items():
        chunks: list[bytes] = []
        offset = 0
        for path in meshes:
            vertices, faces = reduce_mesh(path, max_faces)
            if len(vertices) > 65535:
                raise ValueError(f"{path} has too many vertices for uint16 indices")
            q, low, extent = quantize(vertices)
            vertex_bytes = q.tobytes()
            index_bytes = faces.astype("<u2").tobytes()
            key = path.relative_to(package).as_posix()
            index[key] = {
                "file": name,
                "vertexOffset": offset,
                "vertexCount": int(len(vertices)),
                "indexOffset": offset + len(vertex_bytes),
                "indexCount": int(faces.size),
                "min": low,
                "extent": extent,
                "color": mesh_color(path.stem),
            }
            chunks += [vertex_bytes, index_bytes]
            offset += len(vertex_bytes) + len(index_bytes)
            # Keep every block 4-byte aligned for typed-array views.
            if offset % 4:
                pad = 4 - offset % 4
                chunks.append(bytes(pad))
                offset += pad
        data = b"".join(chunks)
        if len(data) > MAX_FILE_BYTES:
            raise ValueError(
                f"{name}.bin is {len(data)} bytes; lower --max-faces to stay under "
                f"{MAX_FILE_BYTES}"
            )
        (output / f"{name}.bin").write_bytes(data)
        print(f"{name}.bin: {len(meshes)} meshes, {len(data) / 1000:.0f} kB")
    (output / "index.json").write_text(
        json.dumps(index, indent=1, sort_keys=True) + "\n"
    )
    return index


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--output", type=Path, default=OUTPUT)
    parser.add_argument("--max-faces", type=int, default=MAX_FACES)
    args = parser.parse_args()
    build(args.output, args.max_faces)


if __name__ == "__main__":
    main()
