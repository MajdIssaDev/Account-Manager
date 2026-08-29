"""Rollout data generator (docs/data-schema.md).

Runs the runtime sim (cheap) and the high-quality target sim (10x substeps +
Laplacian neighborhood coupling) side by side on random smooth collider paths,
and stores runtime features + state residual targets for the affected set.

Usage:
  python -m hybrid3dgs.datagen --scene synthetic --trajectories 32 --out data/rollouts
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import pathlib

import numpy as np
import torch
from safetensors.torch import save_file
from scipy.spatial import cKDTree

from .params import (CLAMP_D_LOG_SCALE, CLAMP_D_MU, CLAMP_D_QUAT, SimParams)
from .features import affected_mask, build_features, density_counts
from .scene import load_scene
from .sim_ref import SimState, physics_substep, quat_axes, laplacian_smooth


def bezier_path(rng: np.random.Generator, center: np.ndarray, extent: float,
                frames: int, fps: float = 60.0) -> tuple[np.ndarray, np.ndarray]:
    """Smooth random cubic Bezier through the scene; returns per-frame centers
    and finite-difference velocities, both [T,3] float32."""
    # start and end outside the object, control points pull the path through it
    def shell_point(rmin: float, rmax: float) -> np.ndarray:
        v = rng.normal(size=3)
        v /= np.linalg.norm(v)
        return center + v * rng.uniform(rmin, rmax)

    p0 = shell_point(0.7 * extent, 1.0 * extent)
    p3 = shell_point(0.7 * extent, 1.0 * extent)
    p1 = shell_point(0.0, 0.35 * extent)
    p2 = shell_point(0.0, 0.35 * extent)
    t = np.linspace(0.0, 1.0, frames, dtype=np.float64)[:, None]
    pts = ((1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t ** 2 * p2
           + t ** 3 * p3).astype(np.float32)
    vel = np.zeros_like(pts)
    vel[1:] = (pts[1:] - pts[:-1]) * fps
    vel[0] = vel[1]
    return pts, vel


@dataclasses.dataclass
class TrajectoryResult:
    frame_offsets: torch.Tensor
    affected_idx: torch.Tensor
    features: torch.Tensor
    target_residual: torch.Tensor
    collider_center: torch.Tensor
    collider_velocity: torch.Tensor


def run_trajectory(scene: dict[str, torch.Tensor], centers: torch.Tensor,
                   velocities: torch.Tensor, radius: float, p_rt: SimParams,
                   p_hq: SimParams, knn_idx: torch.Tensor,
                   smooth_lam: float, smooth_iters: int) -> TrajectoryResult:
    pos0, ls0, rot0 = scene["pos0"], scene["log_scale0"], scene["rot0"]
    opacity = scene["opacity"]
    axes = quat_axes(rot0)

    rt = SimState.rest(pos0, ls0)
    hq = SimState.rest(pos0, ls0)

    frames = centers.shape[0]
    offsets = [0]
    idx_chunks, feat_chunks, target_chunks = [], [], []

    for f in range(frames):
        c, cv = centers[f], velocities[f]
        for _ in range(int(p_rt.substeps)):
            rt = physics_substep(rt, pos0, ls0, axes, c, radius, cv, p_rt, f)
        for _ in range(int(p_hq.substeps)):
            hq = physics_substep(hq, pos0, ls0, axes, c, radius, cv, p_hq, f)
        active_hq = (hq.state & 1) == 1
        hq.pos = laplacian_smooth(hq.pos, pos0, active_hq, knn_idx, smooth_lam, smooth_iters)

        mask = affected_mask(rt, c, radius, p_rt)
        idx = torch.nonzero(mask, as_tuple=False).squeeze(-1)
        density = density_counts(rt.pos, c, p_rt.interaction_mult * radius)
        feats = build_features(rt, pos0, ls0, opacity, c, radius, cv, density, f, p_rt)[idx]

        d_mu = (hq.pos - rt.pos)[idx] / CLAMP_D_MU
        d_ls = (hq.log_scale - rt.log_scale)[idx] / CLAMP_D_LOG_SCALE
        d_q = torch.zeros_like(d_mu) / CLAMP_D_QUAT  # HQ target has no rotation signal in v1
        target = torch.clamp(torch.cat([d_mu, d_ls, d_q], dim=-1), -1.0, 1.0)

        offsets.append(offsets[-1] + idx.numel())
        idx_chunks.append(idx.to(torch.int32))
        feat_chunks.append(feats.to(torch.float16))
        target_chunks.append(target.to(torch.float16))

    return TrajectoryResult(
        frame_offsets=torch.tensor(offsets, dtype=torch.int64),
        affected_idx=torch.cat(idx_chunks) if idx_chunks else torch.zeros(0, dtype=torch.int32),
        features=torch.cat(feat_chunks) if feat_chunks else torch.zeros(0, 24, dtype=torch.float16),
        target_residual=torch.cat(target_chunks) if target_chunks else torch.zeros(0, 9, dtype=torch.float16),
        collider_center=centers,
        collider_velocity=velocities,
    )


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--scene", default="synthetic", help="'synthetic' or path to .splat/.ply")
    ap.add_argument("--n-splats", type=int, default=20000, help="synthetic scene size")
    ap.add_argument("--trajectories", type=int, default=32)
    ap.add_argument("--frames", type=int, default=120)
    ap.add_argument("--seed", type=int, default=1234)
    ap.add_argument("--knn", type=int, default=8)
    ap.add_argument("--smooth-lam", type=float, default=0.5)
    ap.add_argument("--smooth-iters", type=int, default=8)
    ap.add_argument("--target-substeps", type=int, default=20)
    ap.add_argument("--out", type=pathlib.Path, required=True)
    args = ap.parse_args()

    torch.manual_seed(args.seed)
    scene = load_scene(args.scene, args.n_splats, seed=42)
    n = scene["pos0"].shape[0]

    p_rt = SimParams()
    p_hq = SimParams(substeps=float(args.target_substeps),
                     dt=(1.0 / 60.0) / args.target_substeps)

    lo = scene["pos0"].min(0).values.numpy()
    hi = scene["pos0"].max(0).values.numpy()
    center = (lo + hi) / 2.0
    extent = float(np.linalg.norm(hi - lo))
    radius = max(0.05, extent * 0.12)

    tree = cKDTree(scene["pos0"].numpy())
    _, knn = tree.query(scene["pos0"].numpy(), k=args.knn + 1)
    knn_idx = torch.from_numpy(knn[:, 1:].astype(np.int64))  # drop self

    args.out.mkdir(parents=True, exist_ok=True)
    save_file({k: v for k, v in scene.items()}, str(args.out / "scene.safetensors"))

    rng = np.random.default_rng(args.seed)
    total_rows = 0
    for t in range(args.trajectories):
        centers_np, vels_np = bezier_path(rng, center, extent, args.frames)
        res = run_trajectory(scene, torch.from_numpy(centers_np), torch.from_numpy(vels_np),
                             radius, p_rt, p_hq, knn_idx, args.smooth_lam, args.smooth_iters)
        tdir = args.out / f"traj_{t:04d}"
        tdir.mkdir(exist_ok=True)
        save_file(dataclasses.asdict(res), str(tdir / "frames.safetensors"))
        meta = {
            "seed": args.seed,
            "frames": args.frames,
            "n_splats": n,
            "substeps_runtime": int(p_rt.substeps),
            "substeps_target": int(p_hq.substeps),
            "collider": {"radius": radius, "path": "bezier"},
            "smooth": {"lam": args.smooth_lam, "iters": args.smooth_iters, "knn": args.knn},
            "physics": p_rt.to_dict(),
        }
        (tdir / "meta.json").write_text(json.dumps(meta, indent=2))
        total_rows += res.features.shape[0]
        print(f"traj {t}: {res.features.shape[0]} affected rows "
              f"(mean {res.features.shape[0] / args.frames:.0f}/frame)")
    print(f"wrote {args.trajectories} trajectories, {total_rows} rows -> {args.out}")


if __name__ == "__main__":
    main()
