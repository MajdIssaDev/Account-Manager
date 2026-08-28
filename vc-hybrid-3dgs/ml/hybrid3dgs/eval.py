"""State-space evaluation: physics-only vs hybrid against the high-quality
target sim, on held-out trajectories.

Reports mean position error in millimeters (assuming scene units are meters)
and the normalized residual L1. Image-space PSNR requires --image extras and a
GPU; see docs/benchmarks.md.

Usage:
  python -m hybrid3dgs.eval --data data/rollouts --weights ../weights
"""

from __future__ import annotations

import argparse
import pathlib

import torch

from .dataset import load_rollouts, split_trajectories
from .export import load_weights_blob
from .model import ResidualMLP
from .params import CLAMP_D_MU


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--data", type=pathlib.Path, required=True)
    ap.add_argument("--weights", type=pathlib.Path, required=True)
    args = ap.parse_args()

    _, val_dirs = split_trajectories(args.data)
    if not val_dirs:
        raise SystemExit("need at least 2 trajectories for a held-out split")
    val = load_rollouts(args.data, val_dirs)

    model = ResidualMLP()
    model.load_flat_parameters(load_weights_blob(args.weights / "weights.bin"))
    model.eval()

    with torch.no_grad():
        pred = model.normalized(val.features)

    target = val.targets
    # physics-only = zero residual
    l1_physics = torch.mean(torch.abs(target)).item()
    l1_hybrid = torch.mean(torch.abs(pred[:, :9] - target)).item()
    # position error in physical units (mm), per affected splat
    mu_err_physics = torch.mean(torch.linalg.norm(target[:, 0:3] * CLAMP_D_MU, dim=-1)).item()
    mu_err_hybrid = torch.mean(
        torch.linalg.norm((pred[:, 0:3] - target[:, 0:3]) * CLAMP_D_MU, dim=-1)).item()

    print(f"held-out trajectories: {len(val_dirs)}   rows: {len(val)}")
    print(f"{'':16s}{'physics-only':>14s}{'hybrid':>14s}{'improvement':>14s}")
    print(f"{'residual L1':16s}{l1_physics:14.5f}{l1_hybrid:14.5f}"
          f"{100.0 * (1 - l1_hybrid / max(l1_physics, 1e-12)):13.1f}%")
    print(f"{'mu error (mm)':16s}{1000 * mu_err_physics:14.3f}{1000 * mu_err_hybrid:14.3f}"
          f"{100.0 * (1 - mu_err_hybrid / max(mu_err_physics, 1e-12)):13.1f}%")


if __name__ == "__main__":
    main()
