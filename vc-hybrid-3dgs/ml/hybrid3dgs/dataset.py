"""Loads rollout directories produced by datagen into flat training arrays,
plus temporal (frame t, t+1) row pairs for the smoothness loss.
"""

from __future__ import annotations

import pathlib

import numpy as np
import torch
from safetensors.torch import load_file


class RolloutData:
    def __init__(self, features: torch.Tensor, targets: torch.Tensor,
                 pair_a: torch.Tensor, pair_b: torch.Tensor):
        self.features = features      # [R, 24] f32
        self.targets = targets        # [R, 9]  f32 (normalized residuals)
        self.pair_a = pair_a          # [P] row indices at frame t
        self.pair_b = pair_b          # [P] matching rows at frame t+1

    def __len__(self) -> int:
        return self.features.shape[0]


def load_rollouts(data_dir: pathlib.Path, traj_dirs: list[pathlib.Path]) -> RolloutData:
    feats, targets, pa, pb = [], [], [], []
    row_base = 0
    for tdir in traj_dirs:
        t = load_file(str(tdir / "frames.safetensors"))
        f = t["features"].to(torch.float32)
        y = t["target_residual"].to(torch.float32)
        offsets = t["frame_offsets"].numpy()
        idx = t["affected_idx"].numpy()
        feats.append(f)
        targets.append(y)
        # temporal pairs: same splat appearing in consecutive frames
        for fr in range(len(offsets) - 2):
            a0, a1 = offsets[fr], offsets[fr + 1]
            b0, b1 = offsets[fr + 1], offsets[fr + 2]
            common, ia, ib = np.intersect1d(idx[a0:a1], idx[b0:b1], return_indices=True)
            if common.size:
                pa.append(torch.from_numpy(row_base + a0 + ia))
                pb.append(torch.from_numpy(row_base + b0 + ib))
        row_base += f.shape[0]
    return RolloutData(
        features=torch.cat(feats),
        targets=torch.cat(targets),
        pair_a=torch.cat(pa) if pa else torch.zeros(0, dtype=torch.int64),
        pair_b=torch.cat(pb) if pb else torch.zeros(0, dtype=torch.int64),
    )


def split_trajectories(data_dir: pathlib.Path, val_fraction: float = 0.125):
    traj_dirs = sorted(d for d in pathlib.Path(data_dir).iterdir()
                       if d.is_dir() and d.name.startswith("traj_"))
    if not traj_dirs:
        raise FileNotFoundError(f"no traj_* directories under {data_dir}")
    n_val = max(1, int(len(traj_dirs) * val_fraction)) if len(traj_dirs) > 1 else 0
    return traj_dirs[:len(traj_dirs) - n_val], traj_dirs[len(traj_dirs) - n_val:]
