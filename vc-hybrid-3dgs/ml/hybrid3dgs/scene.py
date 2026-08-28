"""Scene sources for datagen: synthetic blob (bit-exact mirror of
native/src/scene_io.cpp make_synthetic_scene) and .splat/.ply loaders.
"""

from __future__ import annotations

import pathlib

import numpy as np
import torch

SH_C0 = 0.28209479177387814


def synthetic_scene(n: int, seed: int) -> dict[str, torch.Tensor]:
    """xorshift32-based synthetic blob, identical to the C++ generator."""
    state = np.uint32(seed if seed else 1)

    def rnd() -> float:
        nonlocal state
        state ^= np.uint32(state << np.uint32(13))
        state ^= np.uint32(state >> np.uint32(17))
        state ^= np.uint32(state << np.uint32(5))
        return float(np.float32(state & np.uint32(0x00FFFFFF)) / np.float32(0x01000000))

    pos = np.empty((n, 3), np.float32)
    log_scale = np.empty((n, 3), np.float32)
    rot = np.empty((n, 4), np.float32)
    opacity = np.empty(n, np.float32)
    sh_dc = np.empty((n, 3), np.float32)
    for i in range(n):
        u = 2.0 * rnd() - 1.0
        phi = 6.2831853 * rnd()
        rad = 0.5 * np.cbrt(rnd())
        sq = np.sqrt(max(0.0, 1.0 - u * u))
        pos[i] = (rad * sq * np.cos(phi), rad * sq * np.sin(phi), rad * u)
        for k in range(3):
            log_scale[i, k] = np.log(np.float32(0.02 + 0.02 * rnd()))
        q = np.array([1.0 + rnd(), rnd(), rnd(), rnd()], np.float32)
        rot[i] = q / np.linalg.norm(q)
        opacity[i] = 0.6 + 0.4 * rnd()
        for k in range(3):
            sh_dc[i, k] = (0.2 + 0.6 * rnd() - 0.5) / SH_C0
    return {
        "pos0": torch.from_numpy(pos),
        "log_scale0": torch.from_numpy(log_scale),
        "rot0": torch.from_numpy(rot),
        "opacity": torch.from_numpy(opacity),
        "sh_dc": torch.from_numpy(sh_dc),
    }


def load_splat(path: str | pathlib.Path) -> dict[str, torch.Tensor]:
    raw = np.fromfile(path, dtype=np.uint8).reshape(-1, 32)
    pos = raw[:, 0:12].copy().view(np.float32).reshape(-1, 3)
    scale = raw[:, 12:24].copy().view(np.float32).reshape(-1, 3)
    rgba = raw[:, 24:28].astype(np.float32) / 255.0
    quat = (raw[:, 28:32].astype(np.float32) - 128.0) / 128.0
    quat /= np.maximum(np.linalg.norm(quat, axis=1, keepdims=True), 1e-8)
    return {
        "pos0": torch.from_numpy(pos),
        "log_scale0": torch.from_numpy(np.log(np.maximum(scale, 1e-8))),
        "rot0": torch.from_numpy(quat.astype(np.float32)),
        "opacity": torch.from_numpy(rgba[:, 3].copy()),
        "sh_dc": torch.from_numpy(((rgba[:, :3] - 0.5) / SH_C0).astype(np.float32)),
    }


def load_ply(path: str | pathlib.Path) -> dict[str, torch.Tensor]:
    with open(path, "rb") as f:
        header = b""
        while not header.endswith(b"end_header\n"):
            header += f.readline()
        lines = header.decode().splitlines()
        n = next(int(l.split()[-1]) for l in lines if l.startswith("element vertex"))
        props = [l.split()[-1] for l in lines if l.startswith("property")]
        data = np.fromfile(f, dtype=np.float32, count=n * len(props)).reshape(n, len(props))
    col = {name: data[:, i] for i, name in enumerate(props)}
    rot = np.stack([col[f"rot_{i}"] for i in range(4)], axis=1)
    rot /= np.maximum(np.linalg.norm(rot, axis=1, keepdims=True), 1e-8)
    return {
        "pos0": torch.from_numpy(np.stack([col["x"], col["y"], col["z"]], 1)),
        "log_scale0": torch.from_numpy(np.stack([col[f"scale_{i}"] for i in range(3)], 1)),
        "rot0": torch.from_numpy(rot.astype(np.float32)),
        "opacity": torch.from_numpy((1.0 / (1.0 + np.exp(-col["opacity"]))).astype(np.float32)),
        "sh_dc": torch.from_numpy(np.stack([col[f"f_dc_{i}"] for i in range(3)], 1)),
    }


def load_scene(spec: str, n_splats: int = 20000, seed: int = 42) -> dict[str, torch.Tensor]:
    if spec == "synthetic":
        return synthetic_scene(n_splats, seed)
    p = pathlib.Path(spec)
    if p.suffix == ".splat":
        return load_splat(p)
    if p.suffix == ".ply":
        return load_ply(p)
    raise ValueError(f"unknown scene spec: {spec}")
