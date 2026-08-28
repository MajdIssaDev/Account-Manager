"""Generates the golden files that pin the C++/CUDA/WGSL implementations to this
PyTorch reference (docs/data-schema.md, "Golden files").

  physics_golden.bin : scripted 512-splat rollout, final state after 120 substeps
  mlp_golden.bin     : f16 weight blob + 64 random feature rows + raw outputs

Usage:
  python -m hybrid3dgs.goldens --out ../native/tests/goldens [--weights ../weights]
"""

from __future__ import annotations

import argparse
import pathlib
import struct

import numpy as np
import torch

from .export import load_weights_blob
from .model import ResidualMLP
from .params import MLP_IN, MLP_PARAM_COUNT, SimParams
from .scene import synthetic_scene
from .sim_ref import SimState, physics_substep, quat_axes


def collider_script(steps: int, p: SimParams) -> np.ndarray:
    """Per-substep [steps, 7] (c[3], r, cv[3]) — polynomial path (no trig, so all
    languages agree bit-for-bit)."""
    out = np.zeros((steps, 7), np.float32)
    radius = 0.18
    for s in range(steps):
        t = np.float32(s) * np.float32(p.dt)
        c = np.array([-0.7 + 0.9 * t, 0.15 - 0.1 * t, 0.05 * t * t], np.float32)
        cv = np.array([0.9, -0.1, 0.1 * t], np.float32)
        out[s, 0:3] = c
        out[s, 3] = radius
        out[s, 4:7] = cv
    return out


def write_physics_golden(path: pathlib.Path, n: int = 512, steps: int = 120) -> None:
    p = SimParams()
    scene = synthetic_scene(n, seed=42)
    pos0, ls0, rot0 = scene["pos0"], scene["log_scale0"], scene["rot0"]
    axes = quat_axes(rot0)
    script = collider_script(steps, p)

    st = SimState.rest(pos0, ls0)
    substeps = int(p.substeps)
    for s in range(steps):
        c = torch.from_numpy(script[s, 0:3].copy())
        r = float(script[s, 3])
        cv = torch.from_numpy(script[s, 4:7].copy())
        st = physics_substep(st, pos0, ls0, axes, c, r, cv, p, frame=s // substeps)

    with open(path, "wb") as f:
        f.write(struct.pack("<II", n, steps))
        f.write(p.to_block().tobytes())
        f.write(pos0.numpy().astype("<f4").tobytes())
        f.write(ls0.numpy().astype("<f4").tobytes())
        f.write(rot0.numpy().astype("<f4").tobytes())
        f.write(script.astype("<f4").tobytes())
        f.write(st.pos.numpy().astype("<f4").tobytes())
        f.write(st.vel.numpy().astype("<f4").tobytes())
        f.write(st.log_scale.numpy().astype("<f4").tobytes())
        f.write(st.state.numpy().astype("<u4").tobytes())
    active = int(((st.state & 1) == 1).sum())
    print(f"wrote {path} ({n} splats, {steps} substeps, {active} active at end)")


def write_mlp_golden(path: pathlib.Path, weights_dir: pathlib.Path | None,
                     batch: int = 64) -> None:
    model = ResidualMLP()
    if weights_dir is not None and (weights_dir / "weights.bin").exists():
        flat = load_weights_blob(weights_dir / "weights.bin")
        model.load_flat_parameters(flat)
        print(f"mlp golden uses trained weights from {weights_dir}")
    else:
        # deterministic random weights (still exercises the full data path)
        gen = torch.Generator().manual_seed(7)
        for layer in model.net:
            if isinstance(layer, torch.nn.Linear):
                torch.nn.init.uniform_(layer.weight, -0.3, 0.3, generator=gen)
                torch.nn.init.uniform_(layer.bias, -0.1, 0.1, generator=gen)
        print("mlp golden uses deterministic random weights (no --weights dir)")

    # quantize -> dequantize so the golden pins the f16 blob round-trip
    half = model.flat_parameters().to(torch.float16)
    model.load_flat_parameters(half.to(torch.float32))

    gen = torch.Generator().manual_seed(11)
    feats = torch.randn(batch, MLP_IN, generator=gen, dtype=torch.float32)
    with torch.no_grad():
        raw = model(feats)

    with open(path, "wb") as f:
        f.write(struct.pack("<IIII", batch, MLP_IN, raw.shape[1], MLP_PARAM_COUNT))
        f.write(half.numpy().astype("<f2").tobytes())
        f.write(feats.numpy().astype("<f4").tobytes())
        f.write(raw.numpy().astype("<f4").tobytes())
    print(f"wrote {path} (batch {batch}, |out| max {raw.abs().max():.3f})")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", type=pathlib.Path, required=True)
    ap.add_argument("--weights", type=pathlib.Path, default=None,
                    help="exported weights dir; falls back to seeded random weights")
    args = ap.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    write_physics_golden(args.out / "physics_golden.bin")
    write_mlp_golden(args.out / "mlp_golden.bin", args.weights)


if __name__ == "__main__":
    main()
