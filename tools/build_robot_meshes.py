"""Build the 3D view's robot meshes from stretch4_urdf.

The interface draws the robot from its URDF (sent by the robot, see
stretch4_web_teleop_server/rgbd.py) with meshes it ships itself, because an operator on
Firebase Hosting cannot fetch files from the robot. This tool reduces stretch4_urdf's
visual STL meshes to a size a phone can download, and writes them to
src/pages/operator/models/stretch4/:

- body.bin and one <tool>.bin per tool: each mesh as one or more colored parts. A part
  is its vertices as uint16, quantized over the part's bounding box, then its triangle
  indices as uint16, then, if textured, a uint16 (u, v) per triangle corner over 0-1.
- head_link.png: the head's painted sensor face.
- index.json: for each mesh, named by its path inside the stretch4_urdf package (as the
  robot's URDF names it), the file and its parts: offsets, counts, the box to
  dequantize with, and the color, texture or finish to draw it with.

The parts and colors follow stretch4_mujoco, so the 3D view looks like the simulator:
the head gets its camera face, lidar domes and lit LED rings around the cameras, the PG4
fingers a blue fin-ray on a black base with steel screws, and the SG4 fingertips an
off-white tag holder on a black pad. stretch4_mujoco's own code finds those parts.

Run it with the system python, which has stretch4_urdf and stretch4_mujoco, whenever
the meshes change:

    /usr/bin/python3 tools/build_robot_meshes.py
"""

from __future__ import annotations

import argparse
import functools
import io
import json
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

REPO = Path(__file__).resolve().parents[1]
OUTPUT = REPO / "src" / "pages" / "operator" / "models" / "stretch4"
MAX_FACES = 2500
"""Most triangles kept per part."""
HEAD_MAX_FACES = 4000
"""The head keeps more: each triangle is drawn from one row of its texture."""
HEAD_TEXTURE_SCALE = 0.5
"""stretch4_mujoco paints the head at 4000 px/m; half of that is plenty on screen."""
MAX_FILE_BYTES = 450_000
"""Stay under pre-commit's check-added-large-files limit (500 KB)."""
MODEL = "SE4"
BATCH = "francis"
HEAD_SENSOR_TOOL = "eoa_wrist_dw4_tool_sg4"
"""Any tool: the head sensors' positions do not depend on it."""

SHELL = [0.9, 0.9, 0.88]
GREY = [0.5, 0.5, 0.5]
DARK = [0.15, 0.15, 0.15]
WHITE = [1.0, 1.0, 1.0]
PG4_FINGER = [0.05, 0.62, 0.85]
STEEL = [0.72, 0.74, 0.77]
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
    models/stretch_4/mjcf_generator.py, in the same order. Meshes the simulator paints
    or splits further (the head, the PG4 fingers, the SG4 fingertips) get their parts
    in `mesh_parts`.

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


@dataclass
class Part:
    """One colored piece of a mesh, in the mesh's frame."""

    mesh: Any
    """trimesh.Trimesh."""
    color: list[float]
    max_faces: int = MAX_FACES
    texture: str | None = None
    """Name of a PNG next to the meshes; `uv` then gives each corner's coordinates."""
    uv: Any = None
    """Called with the reduced (vertices, faces): (faces, 3, 2) texture coordinates."""
    emissive: bool = False
    """Lit: drawn in its color regardless of the light, like the LED rings."""
    metal: bool = False


# ------------------------------------------------------------------------- inputs


def stretch4_urdf_dir() -> Path:
    import stretch4_urdf  # noqa: PLC0415

    return Path(stretch4_urdf.__file__).resolve().parent


@functools.lru_cache(maxsize=None)
def load_urdf(tool: str):
    """The robot's URDF with `tool`, uncalibrated, for the transforms between links."""
    import yourdfpy  # noqa: PLC0415
    from stretch4_urdf import get_urdf  # noqa: PLC0415

    return yourdfpy.URDF.load(
        io.StringIO(get_urdf(MODEL, BATCH, tool)),
        load_meshes=False,
        load_collision_meshes=False,
        build_collision_scene_graph=False,
    )


def load_mesh(path: Path):
    import trimesh  # noqa: PLC0415

    return trimesh.load(path, force="mesh", process=True)


def reduce_mesh(mesh, max_faces: int) -> tuple[np.ndarray, np.ndarray]:
    """A mesh's vertices (float32, metres) and triangles, with at most max_faces."""
    import open3d as o3d  # noqa: PLC0415

    mesh = mesh.copy()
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


# -------------------------------------------------------------------------- parts


def head_parts(path: Path, output: Path) -> list[Part]:
    """The head: its shell textured with the sensor face, and the two LED rings.

    stretch4_mujoco's head_texture decides which faces are the sensor face, the lidar
    domes and the shell, and paints the texture. The reduced head keeps, for each
    triangle, the texture row of the original triangle nearest to it.
    """
    import trimesh  # noqa: PLC0415
    from PIL import Image  # noqa: PLC0415
    from scipy.spatial import cKDTree  # noqa: PLC0415
    from stretch4_mujoco.enums.led_ring import LED_RING_DEFAULT_RGBA  # noqa: PLC0415
    from stretch4_mujoco.models.stretch_4 import head_texture  # noqa: PLC0415

    urdf = load_urdf(HEAD_SENSOR_TOOL)
    sensors = {
        link: tuple(urdf.get_transform(link, "head_link")[:3, 3])
        for link in head_texture.SENSOR_LINKS
    }
    with tempfile.TemporaryDirectory() as tmp:
        obj, png, ring_obj = (Path(tmp) / n for n in ("h.obj", "h.png", "r.obj"))
        atlas, placements = head_texture.generate(path, obj, png, sensors, ring_obj)
        full = trimesh.load(path, process=True)
        rows = _obj_face_rows(obj, len(full.vertices))
        image = Image.open(png)
        size = (
            round(image.width * HEAD_TEXTURE_SCALE),
            round(image.height * HEAD_TEXTURE_SCALE),
        )
        image.resize(size, Image.LANCZOS).save(output / "head_link.png", optimize=True)
        ring = trimesh.load(ring_obj, process=False)

    nearest = cKDTree(full.triangles_center)

    def uv(vertices: np.ndarray, faces: np.ndarray) -> np.ndarray:
        _, index = nearest.query(vertices[faces].mean(axis=1))
        corners = vertices[faces]  # (faces, 3, 3)
        row = np.repeat(rows[index], 3)
        u, v = atlas.uv(corners[..., 1].ravel(), corners[..., 2].ravel(), row)
        return np.stack([u, v], axis=1).reshape(-1, 3, 2)

    parts = [
        Part(
            full,
            SHELL,
            max_faces=HEAD_MAX_FACES,
            texture="head_link",
            uv=uv,
        )
    ]
    for pos, quat in placements.values():
        placed = ring.copy()
        transform = trimesh.transformations.quaternion_matrix(quat)  # w, x, y, z
        transform[:3, 3] = pos
        placed.apply_transform(transform)
        parts.append(Part(placed, list(LED_RING_DEFAULT_RGBA[:3]), emissive=True))
    return parts


def _obj_face_rows(obj: Path, vertex_count: int) -> np.ndarray:
    """Each face's texture row in head_texture's OBJ, from its texture indices.

    The OBJ has one block of texture coordinates per row, so a face's row is which
    block its corners index.
    """
    rows = []
    for line in obj.read_text().splitlines():
        if line.startswith("f "):
            vt = int(line.split()[1].split("/")[1]) - 1
            rows.append(vt // vertex_count)
    return np.asarray(rows)


def pg4_finger_parts(path: Path) -> list[Part]:
    """A PG4 finger: the blue fin-ray, the black base and grip strip, steel screws."""
    from stretch4_mujoco.models.stretch_4 import gripper_texture  # noqa: PLC0415

    fin_ray, black, screws = gripper_texture.split_parallel_gripper_finger(path)
    parts = [Part(fin_ray, PG4_FINGER), Part(black, DARK)]
    if screws is not None:
        parts.append(Part(screws, STEEL, metal=True))
    return parts


def sg4_fingertip_parts(path: Path, urdf, link: str, side: str) -> list[Part] | None:
    """An SG4 fingertip: the off-white ArUco tag holder on the black pad."""
    from stretch4_mujoco.models.stretch_4 import gripper_texture  # noqa: PLC0415

    tag_link = f"aruco_fingertip_{side}_link"
    if tag_link not in urdf.link_map:
        return None
    tag_position = urdf.get_transform(tag_link, link)[:3, 3]
    holder, pad = gripper_texture.split_standard_gripper_fingertip(path, tag_position)
    return [Part(pad, DARK), Part(holder, SHELL)]


def mesh_parts(path: Path, tool: str | None, output: Path) -> list[Part]:
    """A mesh's colored parts, as stretch4_mujoco draws it."""
    stem = path.stem
    if tool is None and stem == "head_link":
        return head_parts(path, output)
    if tool is not None and stem.startswith("finger_"):
        return pg4_finger_parts(path)
    if tool is not None and stem.startswith("gripper_fingertip_"):
        side = stem.removeprefix("gripper_fingertip_").removesuffix("_link")
        parts = sg4_fingertip_parts(path, load_urdf(tool), stem, side)
        if parts:
            return parts
    return [Part(load_mesh(path), mesh_color(stem))]


# ------------------------------------------------------------------------ packing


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
            for p in (package / f"{MODEL}_{BATCH}" / "meshes").glob("*.STL")
            if "_collision" not in p.name
        )
    }
    for tool in sorted((package / f"{MODEL}_tools").glob("*/meshes")):
        meshes = sorted(p for p in tool.glob("*.STL") if "_collision" not in p.name)
        if meshes:
            result[tool.parent.name] = meshes
    return result


class Packer:
    """Lays parts end to end in one file, each block 4-byte aligned."""

    def __init__(self) -> None:
        self.chunks: list[bytes] = []
        self.offset = 0

    def add(self, data: bytes) -> int:
        start = self.offset
        self.chunks.append(data)
        self.offset += len(data)
        if self.offset % 4:
            pad = 4 - self.offset % 4
            self.chunks.append(bytes(pad))
            self.offset += pad
        return start

    def pack(self, part: Part) -> dict:
        vertices, faces = reduce_mesh(part.mesh, part.max_faces)
        if len(vertices) > 65535:
            raise ValueError("a part has too many vertices for uint16 indices")
        q, low, extent = quantize(vertices)
        entry: dict[str, Any] = {
            "vertexOffset": self.add(q.tobytes()),
            "vertexCount": int(len(vertices)),
            "indexOffset": self.add(faces.astype("<u2").tobytes()),
            "indexCount": int(faces.size),
            "min": low,
            "extent": extent,
            "color": [round(float(c), 4) for c in part.color],
        }
        if part.texture is not None:
            uv = np.clip(part.uv(vertices, faces), 0.0, 1.0)
            entry["texture"] = part.texture
            entry["uvOffset"] = self.add(np.round(uv * 65535.0).astype("<u2").tobytes())
        if part.emissive:
            entry["emissive"] = True
        if part.metal:
            entry["metal"] = True
        return entry


def build(output: Path) -> dict:
    package = stretch4_urdf_dir()
    output.mkdir(parents=True, exist_ok=True)
    index: dict[str, dict] = {}
    for name, meshes in groups(package).items():
        tool = None if name == "body" else name
        packer = Packer()
        for path in meshes:
            key = path.relative_to(package).as_posix()
            parts = mesh_parts(path, tool, output)
            index[key] = {"file": name, "parts": [packer.pack(p) for p in parts]}
        data = b"".join(packer.chunks)
        if len(data) > MAX_FILE_BYTES:
            raise ValueError(
                f"{name}.bin is {len(data)} bytes; lower MAX_FACES to stay under "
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
    args = parser.parse_args()
    build(args.output)


if __name__ == "__main__":
    main()
