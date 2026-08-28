"""Physics parameter block — must match native/src/sim_params.h exactly.

The flat f32[16] layout is part of the golden-file format.
"""

from __future__ import annotations

import dataclasses

import numpy as np


@dataclasses.dataclass
class SimParams:
    gravity_y: float = -3.0
    k_spring: float = 40.0
    damping: float = 3.0
    restitution: float = 0.2
    friction: float = 0.15
    activate_margin: float = 0.08
    k_stretch: float = 1.2
    stretch_max: float = 0.8
    k_relax: float = 4.0
    clamp_rel: float = 0.7
    scale_min: float = 1e-4
    scale_max: float = 0.5
    interaction_mult: float = 3.0
    dt: float = (1.0 / 60.0) / 2.0
    substeps: float = 2.0
    reserved: float = 0.0

    def to_block(self) -> np.ndarray:
        return np.array(dataclasses.astuple(self), dtype=np.float32)

    @classmethod
    def from_block(cls, block: np.ndarray) -> "SimParams":
        return cls(*[float(v) for v in np.asarray(block, dtype=np.float32)])

    def to_dict(self) -> dict:
        return dataclasses.asdict(self)


# Layer B constants (native/src/mlp_math.h / web/src/sim/mlp.wgsl).
MLP_IN = 24
MLP_HIDDEN = 96
MLP_OUT = 12
MLP_LAYERS = [(MLP_IN, MLP_HIDDEN), (MLP_HIDDEN, MLP_HIDDEN), (MLP_HIDDEN, MLP_HIDDEN), (MLP_HIDDEN, MLP_OUT)]
MLP_PARAM_COUNT = sum(i * o + o for i, o in MLP_LAYERS)

CLAMP_D_MU = 0.05
CLAMP_D_LOG_SCALE = 0.35
CLAMP_D_QUAT = 0.25
CLAMP_D_SH_DC = 0.5
FEAT_POS_SCALE = 0.5
FEAT_VEL_SCALE = 2.0

GRID_RES = 16  # density grid resolution (native/cuda/gpu_scene.h kGridRes)
