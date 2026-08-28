"""Vectorized PyTorch reference of the Layer A physics (native/src/sim_math.h).

Operation order matches the C++ substep exactly so golden files agree to float32
tolerance. All tensors are float32 on CPU unless stated otherwise; `state` is
int64 holding the same bit layout as the C++ uint32 (bit 0 active, bits 8+
activation frame).
"""

from __future__ import annotations

import dataclasses
import math

import torch

from .params import SimParams


@dataclasses.dataclass
class SimState:
    pos: torch.Tensor        # [N,3] f32
    vel: torch.Tensor        # [N,3] f32
    log_scale: torch.Tensor  # [N,3] f32
    state: torch.Tensor      # [N] int64

    @classmethod
    def rest(cls, pos0: torch.Tensor, log_scale0: torch.Tensor) -> "SimState":
        return cls(
            pos=pos0.clone(),
            vel=torch.zeros_like(pos0),
            log_scale=log_scale0.clone(),
            state=torch.zeros(pos0.shape[0], dtype=torch.int64),
        )

    def clone(self) -> "SimState":
        return SimState(self.pos.clone(), self.vel.clone(), self.log_scale.clone(),
                        self.state.clone())


def quat_axes(rot: torch.Tensor) -> torch.Tensor:
    """Rotation-matrix columns of quaternions (w,x,y,z): returns [N,3,3] where
    axes[:, :, j] is column j (matches quat_axis in sim_math.h)."""
    w, x, y, z = rot.unbind(-1)
    col0 = torch.stack([1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)], -1)
    col1 = torch.stack([2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)], -1)
    col2 = torch.stack([2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)], -1)
    return torch.stack([col0, col1, col2], dim=-1)


def physics_substep(st: SimState, pos0: torch.Tensor, log_scale0: torch.Tensor,
                    axes: torch.Tensor, c: torch.Tensor, r: float, cv: torch.Tensor,
                    p: SimParams, frame: int) -> SimState:
    """One substep for all splats. `axes` is quat_axes(rot0)."""
    pos, vel, ls, state = st.pos, st.vel, st.log_scale, st.state

    # 1. activation
    dist0 = torch.linalg.norm(pos - c, dim=-1)
    newly = (dist0 < r + p.activate_margin) & ((state & 1) == 0)
    state = torch.where(newly, torch.tensor(1 | (frame << 8), dtype=torch.int64), state)
    active = (state & 1) == 1
    act3 = active.unsqueeze(-1)

    # 2. pinned splats
    pos = torch.where(act3, pos, pos0)
    vel = torch.where(act3, vel, torch.zeros_like(vel))
    pos_start = pos.clone()

    # 3. forces
    g = torch.tensor([0.0, p.dt * p.gravity_y, 0.0], dtype=torch.float32)
    v1 = vel + g
    v1 = v1 + (pos0 - pos) * (p.dt * p.k_spring)
    # 4. damping
    v1 = v1 * float(math.exp(-p.dt * p.damping))
    # 5. integrate
    x1 = pos + v1 * p.dt
    # 6. sphere collision
    d = x1 - c
    dist = torch.linalg.norm(d, dim=-1, keepdim=True)
    coll = (dist < r).squeeze(-1)
    n = d / torch.clamp(dist, min=1e-8)
    x1 = torch.where(coll.unsqueeze(-1), x1 + n * (r - dist), x1)
    rel = v1 - cv
    vn = (rel * n).sum(-1, keepdim=True)
    v1 = torch.where((coll & (vn.squeeze(-1) < 0)).unsqueeze(-1),
                     v1 - n * ((1.0 + p.restitution) * vn), v1)
    rel2 = v1 - cv
    vt = rel2 - n * (rel2 * n).sum(-1, keepdim=True)
    v1 = torch.where(coll.unsqueeze(-1), v1 - vt * p.friction, v1)

    # 7. covariance heuristic (active splats only)
    disp = x1 - pos_start
    dl = torch.linalg.norm(disp, dim=-1, keepdim=True)
    moved = active & (dl.squeeze(-1) > 1e-7)
    direction = disp / torch.clamp(dl, min=1e-30)
    s = torch.clamp(p.k_stretch * dl / p.dt, max=p.stretch_max)
    # a[:, j] = |dot(column_j, dir)|
    a = torch.abs(torch.einsum("nij,ni->nj", axes, direction))
    ls1 = torch.where(moved.unsqueeze(-1), ls + s * (a - 0.5 * (1.0 - a)), ls)
    t = min(p.k_relax * p.dt, 1.0)
    ls1 = ls1 + (log_scale0 - ls1) * t
    ls1 = torch.clamp(ls1, min=log_scale0 - p.clamp_rel, max=log_scale0 + p.clamp_rel)
    ls1 = torch.clamp(ls1, min=math.log(p.scale_min), max=math.log(p.scale_max))
    ls = torch.where(act3, ls1, ls)

    # inactive splats keep rest pose
    pos = torch.where(act3, x1, pos0)
    vel = torch.where(act3, v1, torch.zeros_like(v1))
    return SimState(pos, vel, ls, state)


def laplacian_smooth(pos: torch.Tensor, pos0: torch.Tensor, active: torch.Tensor,
                     knn_idx: torch.Tensor, lam: float = 0.5, iters: int = 8) -> torch.Tensor:
    """Neighborhood coupling for the high-quality target sim: smooths the
    displacement field over a rest-pose kNN graph (active splats only)."""
    disp = pos - pos0
    for _ in range(iters):
        neigh = disp[knn_idx]              # [N,K,3]
        mean = neigh.mean(dim=1)
        disp = torch.where(active.unsqueeze(-1), disp * (1.0 - lam) + mean * lam, disp)
    return pos0 + disp


def rollout(pos0: torch.Tensor, log_scale0: torch.Tensor, rot0: torch.Tensor,
            collider_center: torch.Tensor, collider_radius: float,
            collider_velocity: torch.Tensor, p: SimParams,
            knn_idx: torch.Tensor | None = None,
            smooth_lam: float = 0.5, smooth_iters: int = 8):
    """Runs a full rollout. collider_center/velocity are [T,3] per *frame*.

    Yields (frame, SimState) after each frame (substeps per frame = p.substeps
    at timestep p.dt). If knn_idx is given, applies Laplacian smoothing after
    each frame (the high-quality target configuration).
    """
    axes = quat_axes(rot0)
    st = SimState.rest(pos0, log_scale0)
    frames = collider_center.shape[0]
    substeps = int(p.substeps)
    for f in range(frames):
        c = collider_center[f]
        cv = collider_velocity[f]
        for _ in range(substeps):
            st = physics_substep(st, pos0, log_scale0, axes, c, collider_radius, cv, p, f)
        if knn_idx is not None:
            active = (st.state & 1) == 1
            st.pos = laplacian_smooth(st.pos, pos0, active, knn_idx, smooth_lam, smooth_iters)
        yield f, st
