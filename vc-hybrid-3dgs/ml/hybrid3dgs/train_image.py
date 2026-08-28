"""Appearance/image finetune with an image-space loss (L1 + D-SSIM) through the
gsplat differentiable rasterizer.

Requires a CUDA GPU and `pip install -e ml[image]`; the state-space training in
train.py is the supported default and must run first. This stage:

  1. re-simulates a few trajectories with both the runtime sim and the
     high-quality target sim (CPU, cached once),
  2. renders hybrid = runtime state + predicted residuals, and target = HQ
     state, from a ring of cameras,
  3. minimizes L1 + 0.2 * D-SSIM between the two renders, with a weight anchor
     so the state-space solution is refined rather than replaced.

Gradients flow into the MLP through d_mu / d_log_scale / d_quat / d_sh_dc.
"""

from __future__ import annotations

import json
import math
import pathlib

import torch
import torch.nn.functional as F

from .features import affected_mask, build_features, density_counts
from .model import ResidualMLP
from .params import SimParams
from .scene import SH_C0
from .sim_ref import SimState, laplacian_smooth, physics_substep, quat_axes


def _gaussian_window(size: int = 11, sigma: float = 1.5) -> torch.Tensor:
    x = torch.arange(size, dtype=torch.float32) - size // 2
    g = torch.exp(-(x ** 2) / (2 * sigma ** 2))
    g = g / g.sum()
    return g[:, None] @ g[None, :]


def d_ssim(a: torch.Tensor, b: torch.Tensor) -> torch.Tensor:
    """(1 - SSIM)/2 for [H,W,3] images in [0,1]."""
    win = _gaussian_window().to(a.device)[None, None].expand(3, 1, 11, 11)
    x = a.permute(2, 0, 1)[None]
    y = b.permute(2, 0, 1)[None]
    mu_x = F.conv2d(x, win, padding=5, groups=3)
    mu_y = F.conv2d(y, win, padding=5, groups=3)
    sx = F.conv2d(x * x, win, padding=5, groups=3) - mu_x ** 2
    sy = F.conv2d(y * y, win, padding=5, groups=3) - mu_y ** 2
    sxy = F.conv2d(x * y, win, padding=5, groups=3) - mu_x * mu_y
    c1, c2 = 0.01 ** 2, 0.03 ** 2
    ssim = ((2 * mu_x * mu_y + c1) * (2 * sxy + c2)) / \
           ((mu_x ** 2 + mu_y ** 2 + c1) * (sx + sy + c2))
    return (1.0 - ssim.mean()) / 2.0


def _apply_small_rotation(rot: torch.Tensor, v: torch.Tensor) -> torch.Tensor:
    """q' = normalize(q + 0.5*(0,v)*q), batched; mirrors sim_math.h."""
    w, x, y, z = rot.unbind(-1)
    vx, vy, vz = v.unbind(-1)
    hw = 0.5 * (-vx * x - vy * y - vz * z)
    hx = 0.5 * (vx * w + vy * z - vz * y)
    hy = 0.5 * (-vx * z + vy * w + vz * x)
    hz = 0.5 * (vx * y - vy * x + vz * w)
    q = torch.stack([w + hw, x + hx, y + hy, z + hz], -1)
    return F.normalize(q, dim=-1)


def _cache_states(scene_cpu, meta, frames_st, n_frames):
    """Re-simulates one trajectory (runtime + HQ) on CPU; returns per-frame
    (rt_state, hq_pos, hq_log_scale, collider c/cv) lists."""
    from scipy.spatial import cKDTree
    import numpy as np

    p_rt = SimParams(**meta["physics"])
    p_hq = SimParams(**{**meta["physics"],
                        "substeps": float(meta["substeps_target"]),
                        "dt": (1.0 / 60.0) / meta["substeps_target"]})
    pos0, ls0, rot0 = scene_cpu["pos0"], scene_cpu["log_scale0"], scene_cpu["rot0"]
    axes = quat_axes(rot0)
    tree = cKDTree(pos0.numpy())
    _, knn = tree.query(pos0.numpy(), k=meta["smooth"]["knn"] + 1)
    knn_idx = torch.from_numpy(knn[:, 1:].astype("int64"))

    centers = frames_st["collider_center"]
    vels = frames_st["collider_velocity"]
    radius = meta["collider"]["radius"]

    rt = SimState.rest(pos0, ls0)
    hq = SimState.rest(pos0, ls0)
    cached = []
    for f in range(n_frames):
        c, cv = centers[f], vels[f]
        for _ in range(int(p_rt.substeps)):
            rt = physics_substep(rt, pos0, ls0, axes, c, radius, cv, p_rt, f)
        for _ in range(int(p_hq.substeps)):
            hq = physics_substep(hq, pos0, ls0, axes, c, radius, cv, p_hq, f)
        hq.pos = laplacian_smooth(hq.pos, pos0, (hq.state & 1) == 1, knn_idx,
                                  meta["smooth"]["lam"], meta["smooth"]["iters"])
        cached.append((rt.clone(), hq.pos.clone(), hq.log_scale.clone(), c, cv))
    return cached, p_rt, radius


def finetune_appearance(model: ResidualMLP, data_dir: pathlib.Path, out_dir: pathlib.Path,
                        device: str, iters: int = 400, lr: float = 1e-4,
                        n_traj: int = 2) -> None:
    if device != "cuda" or not torch.cuda.is_available():
        raise RuntimeError("--image-loss requires a CUDA GPU "
                           "(state-space training was already saved)")
    try:
        from gsplat import rasterization
    except ImportError as e:
        raise RuntimeError("--image-loss requires gsplat: pip install -e ml[image]") from e
    from safetensors.torch import load_file

    data_dir = pathlib.Path(data_dir)
    scene_cpu = load_file(str(data_dir / "scene.safetensors"))
    scene = {k: v.to(device) for k, v in scene_cpu.items()}
    n = scene["pos0"].shape[0]

    traj_dirs = sorted(d for d in data_dir.iterdir() if d.name.startswith("traj_"))[:n_traj]
    caches = []
    for tdir in traj_dirs:
        meta = json.loads((tdir / "meta.json").read_text())
        frames_st = load_file(str(tdir / "frames.safetensors"))
        caches.append(_cache_states(scene_cpu, meta, frames_st, meta["frames"]))
    print(f"[image-loss] cached {sum(len(c[0]) for c in caches)} frames "
          f"from {len(caches)} trajectories")

    # camera ring (native viewer conventions: x-right / y-down / z-forward)
    lo = scene["pos0"].min(0).values
    hi = scene["pos0"].max(0).values
    center = (lo + hi) / 2
    extent = torch.linalg.norm(hi - lo).item()
    width = height = 512
    focal = 0.5 * height / math.tan(0.5 * math.radians(60.0))
    Ks = torch.tensor([[focal, 0, width / 2], [0, focal, height / 2], [0, 0, 1]],
                      device=device, dtype=torch.float32)[None]

    def camera(yaw: float) -> torch.Tensor:
        eye = center + torch.tensor([extent * 1.2 * math.sin(yaw), -0.3 * extent,
                                     extent * 1.2 * math.cos(yaw)], device=device)
        fwd = F.normalize(center - eye, dim=0)
        world_up = torch.tensor([0.0, -1.0, 0.0], device=device)
        right = F.normalize(torch.linalg.cross(fwd, world_up), dim=0)
        down = torch.linalg.cross(fwd, right)
        vm = torch.eye(4, device=device)
        vm[:3, :3] = torch.stack([right, down, fwd])
        vm[:3, 3] = -vm[:3, :3] @ eye
        return vm[None]

    def render(means, quats, scales, colors, viewmat):
        img, _, _ = rasterization(
            means=means, quats=quats, scales=scales,
            opacities=scene["opacity"], colors=colors.clamp(0, 1),
            viewmats=viewmat, Ks=Ks, width=width, height=height)
        return img[0]

    opt = torch.optim.Adam(model.parameters(), lr=lr)
    anchor = {k: v.detach().clone() for k, v in model.state_dict().items()}
    base_colors = (scene["sh_dc"] * SH_C0 + 0.5).clamp(0, 1)

    gen = torch.Generator().manual_seed(0)
    for it in range(iters):
        cache, p_rt, radius = caches[int(torch.randint(0, len(caches), (1,), generator=gen))]
        f = int(torch.randint(0, len(cache), (1,), generator=gen))
        rt, hq_pos, hq_ls, c, cv = cache[f]

        # hybrid state = runtime sim + predicted residuals on the affected set
        mask = affected_mask(rt, c, radius, p_rt)
        idx = torch.nonzero(mask, as_tuple=False).squeeze(-1)
        density = density_counts(rt.pos, c, p_rt.interaction_mult * radius)
        feats = build_features(rt, scene_cpu["pos0"], scene_cpu["log_scale0"],
                               scene_cpu["opacity"], c, radius, cv, density, f, p_rt)[idx]
        res = model.residuals(feats.to(device))
        idx_d = idx.to(device)

        pos = rt.pos.to(device).index_add(0, idx_d, res[:, 0:3])
        ls = rt.log_scale.to(device).index_add(0, idx_d, res[:, 3:6])
        rot = scene["rot0"].clone()
        rot[idx_d] = _apply_small_rotation(rot[idx_d], res[:, 6:9])
        colors = base_colors.index_add(0, idx_d, res[:, 9:12] * SH_C0)

        yaw = 2 * math.pi * (it % 8) / 8
        vm = camera(yaw)
        img = render(pos, rot, torch.exp(ls), colors, vm)
        with torch.no_grad():
            target = render(hq_pos.to(device), scene["rot0"],
                            torch.exp(hq_ls.to(device)), base_colors, vm)

        loss = torch.mean(torch.abs(img - target)) + 0.2 * d_ssim(img, target)
        for k, v in model.state_dict().items():
            loss = loss + 1e-3 * torch.mean((v - anchor[k]) ** 2)
        opt.zero_grad(set_to_none=True)
        loss.backward()
        opt.step()
        if (it + 1) % 50 == 0:
            print(f"[image-loss] iter {it + 1}/{iters} loss {loss.item():.5f}")

    torch.save(model.state_dict(), pathlib.Path(out_dir) / "model_image_ft.pt")
    print(f"[image-loss] saved {out_dir}/model_image_ft.pt")
