"""Feature builder — mirrors native/src/mlp_math.h build_features exactly
(docs/design.md section 4). Vectorized over the affected set.
"""

from __future__ import annotations

import torch

from .params import FEAT_POS_SCALE, FEAT_VEL_SCALE, GRID_RES, MLP_IN, SimParams
from .sim_ref import SimState


def density_counts(pos: torch.Tensor, c: torch.Tensor, inter_r: float) -> torch.Tensor:
    """Per-splat count of the density-grid cell each splat falls into; 0 for
    splats outside the interaction radius (mirrors k_gather + density_lookup)."""
    d = pos - c
    near = torch.linalg.norm(d, dim=-1) < inter_r
    cell = (2.0 * inter_r) / GRID_RES
    g = torch.floor((d + inter_r) / cell).long().clamp_(0, GRID_RES - 1)
    flat = (g[:, 2] * GRID_RES + g[:, 1]) * GRID_RES + g[:, 0]
    counts = torch.bincount(flat[near], minlength=GRID_RES ** 3)
    out = counts[flat].float()
    return torch.where(near, out, torch.zeros_like(out))


def build_features(st: SimState, pos0: torch.Tensor, log_scale0: torch.Tensor,
                   opacity: torch.Tensor, c: torch.Tensor, r: float, cv: torch.Tensor,
                   density: torch.Tensor, frame: int, p: SimParams) -> torch.Tensor:
    """Returns [N, 24] float32 features for every splat (caller selects the
    affected subset)."""
    inter_r = p.interaction_mult * r
    d = st.pos - c
    dist = torch.linalg.norm(d, dim=-1, keepdim=True)
    inv_dist = 1.0 / torch.clamp(dist, min=1e-8)

    active = (st.state & 1) == 1
    t0 = (st.state >> 8).float()
    age = torch.where(active, (frame - t0) / 120.0, torch.zeros_like(t0))

    f = torch.cat(
        [
            (st.pos - pos0) / FEAT_POS_SCALE,                                   # 0:3
            st.vel / FEAT_VEL_SCALE,                                            # 3:6
            torch.clamp((dist - r) / inter_r, -1.0, 2.0),                       # 6
            d * inv_dist,                                                       # 7:10
            (st.log_scale - log_scale0) / p.clamp_rel,                          # 10:13
            (st.log_scale + 5.0) / 5.0,                                         # 13:16
            torch.clamp(density / 32.0, 0.0, 2.0).unsqueeze(-1),                # 16
            torch.clamp(age, 0.0, 1.0).unsqueeze(-1),                           # 17
            (cv / FEAT_VEL_SCALE).expand_as(st.pos),                            # 18:21
            (torch.linalg.norm(st.pos - pos0, dim=-1) / FEAT_POS_SCALE)
                .unsqueeze(-1),                                                 # 21
            (torch.linalg.norm(st.vel, dim=-1) / FEAT_VEL_SCALE).unsqueeze(-1), # 22
            opacity.unsqueeze(-1),                                              # 23
        ],
        dim=-1,
    )
    assert f.shape[-1] == MLP_IN
    return f


def affected_mask(st: SimState, c: torch.Tensor, r: float, p: SimParams) -> torch.Tensor:
    """Interaction set (mirrors k_gather): near the collider or ever activated."""
    near = torch.linalg.norm(st.pos - c, dim=-1) < p.interaction_mult * r
    return near | ((st.state & 1) == 1)
