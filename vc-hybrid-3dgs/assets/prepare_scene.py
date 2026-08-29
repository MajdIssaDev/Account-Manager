#!/usr/bin/env python3
"""Prune / convert scenes for the web demo.

- Reads 3DGS .ply (full SH) or .splat (antimatter15 packed).
- Prunes low-opacity and oversized splats, optionally caps the splat count by
  opacity-weighted importance.
- Writes .splat (the web demo's streaming format) and/or .ply.

Usage:
  python assets/prepare_scene.py scenes/garden.ply --max-splats 200000 --out scenes/garden_web.splat
"""

import argparse
import pathlib
import struct
import sys

import numpy as np

SH_C0 = 0.28209479177387814


def read_splat(path: pathlib.Path):
    raw = np.fromfile(path, dtype=np.uint8).reshape(-1, 32)
    pos = raw[:, 0:12].copy().view(np.float32).reshape(-1, 3)
    scale = raw[:, 12:24].copy().view(np.float32).reshape(-1, 3)
    rgba = raw[:, 24:28].astype(np.float32) / 255.0
    quat = (raw[:, 28:32].astype(np.float32) - 128.0) / 128.0  # (w,x,y,z)
    quat /= np.maximum(np.linalg.norm(quat, axis=1, keepdims=True), 1e-8)
    return {
        "pos": pos,
        "log_scale": np.log(np.maximum(scale, 1e-8)),
        "rot": quat,
        "opacity": rgba[:, 3],
        "sh_dc": (rgba[:, :3] - 0.5) / SH_C0,
    }


def read_ply(path: pathlib.Path):
    # Minimal binary-little-endian 3DGS .ply reader (property order as written by
    # the reference INRIA training code).
    with open(path, "rb") as f:
        header = b""
        while not header.endswith(b"end_header\n"):
            header += f.readline()
        lines = header.decode().splitlines()
        n = next(int(l.split()[-1]) for l in lines if l.startswith("element vertex"))
        props = [l.split()[-1] for l in lines if l.startswith("property")]
        data = np.fromfile(f, dtype=np.float32, count=n * len(props)).reshape(n, len(props))
    col = {name: data[:, i] for i, name in enumerate(props)}
    pos = np.stack([col["x"], col["y"], col["z"]], axis=1)
    log_scale = np.stack([col[f"scale_{i}"] for i in range(3)], axis=1)
    rot = np.stack([col[f"rot_{i}"] for i in range(4)], axis=1)  # (w,x,y,z)
    rot /= np.maximum(np.linalg.norm(rot, axis=1, keepdims=True), 1e-8)
    opacity = 1.0 / (1.0 + np.exp(-col["opacity"]))
    sh_dc = np.stack([col[f"f_dc_{i}"] for i in range(3)], axis=1)
    return {"pos": pos, "log_scale": log_scale, "rot": rot,
            "opacity": opacity, "sh_dc": sh_dc}


def write_splat(path: pathlib.Path, s):
    n = len(s["pos"])
    rgba = np.empty((n, 4), np.uint8)
    rgba[:, :3] = np.clip((s["sh_dc"] * SH_C0 + 0.5) * 255.0, 0, 255).astype(np.uint8)
    rgba[:, 3] = np.clip(s["opacity"] * 255.0, 0, 255).astype(np.uint8)
    quat = np.clip(s["rot"] * 128.0 + 128.0, 0, 255).astype(np.uint8)
    out = np.empty((n, 32), np.uint8)
    out[:, 0:12] = s["pos"].astype(np.float32).reshape(n, -1).view(np.uint8)
    out[:, 12:24] = np.exp(s["log_scale"]).astype(np.float32).reshape(n, -1).view(np.uint8)
    out[:, 24:28] = rgba
    out[:, 28:32] = quat
    out.tofile(path)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("input", type=pathlib.Path)
    ap.add_argument("--out", type=pathlib.Path, required=True)
    ap.add_argument("--max-splats", type=int, default=250_000)
    ap.add_argument("--min-opacity", type=float, default=0.02)
    ap.add_argument("--max-scale", type=float, default=0.5)
    args = ap.parse_args()

    scene = (read_ply if args.input.suffix == ".ply" else read_splat)(args.input)
    n0 = len(scene["pos"])

    keep = (scene["opacity"] >= args.min_opacity) & \
           (np.exp(scene["log_scale"]).max(axis=1) <= args.max_scale)
    scene = {k: v[keep] for k, v in scene.items()}

    if len(scene["pos"]) > args.max_splats:
        # opacity * projected-area importance
        importance = scene["opacity"] * np.exp(scene["log_scale"]).prod(axis=1) ** (1 / 3)
        order = np.argsort(-importance)[: args.max_splats]
        scene = {k: v[order] for k, v in scene.items()}

    args.out.parent.mkdir(parents=True, exist_ok=True)
    write_splat(args.out, scene)
    print(f"{n0} -> {len(scene['pos'])} splats, wrote {args.out} "
          f"({args.out.stat().st_size / 1e6:.1f} MB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
