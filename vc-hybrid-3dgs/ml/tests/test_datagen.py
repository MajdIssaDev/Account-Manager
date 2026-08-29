import subprocess
import sys

import numpy as np
import torch
from safetensors.torch import load_file

from hybrid3dgs.features import affected_mask, build_features, density_counts
from hybrid3dgs.params import MLP_IN, SimParams
from hybrid3dgs.scene import synthetic_scene
from hybrid3dgs.sim_ref import SimState, physics_substep, quat_axes


def test_features_shape_and_ranges():
    scene = synthetic_scene(128, seed=42)
    pos0, ls0, rot0 = scene["pos0"], scene["log_scale0"], scene["rot0"]
    st = SimState.rest(pos0, ls0)
    p = SimParams()
    c, cv, r = torch.zeros(3), torch.zeros(3), 0.3
    axes = quat_axes(rot0)
    for f in range(4):
        st = physics_substep(st, pos0, ls0, axes, c, r, cv, p, f)
    density = density_counts(st.pos, c, p.interaction_mult * r)
    feats = build_features(st, pos0, ls0, scene["opacity"], c, r, cv, density, 3, p)
    assert feats.shape == (128, MLP_IN)
    assert torch.isfinite(feats).all()
    assert feats[:, 6].min() >= -1.0 and feats[:, 6].max() <= 2.0   # sdf clamp
    assert feats[:, 16].min() >= 0.0 and feats[:, 16].max() <= 2.0  # density clamp
    assert feats[:, 17].min() >= 0.0 and feats[:, 17].max() <= 1.0  # contact age


def test_affected_mask_contains_active():
    scene = synthetic_scene(128, seed=42)
    pos0, ls0, rot0 = scene["pos0"], scene["log_scale0"], scene["rot0"]
    st = SimState.rest(pos0, ls0)
    p = SimParams()
    axes = quat_axes(rot0)
    for f in range(4):
        st = physics_substep(st, pos0, ls0, axes, torch.zeros(3), 0.3, torch.zeros(3), p, f)
    far = torch.tensor([50.0, 0.0, 0.0])
    mask = affected_mask(st, far, 0.3, p)
    active = (st.state & 1) == 1
    assert torch.all(mask[active]), "activated splats stay in the interaction set"


def test_datagen_cli_smoke(tmp_path):
    out = tmp_path / "rollouts"
    subprocess.run(
        [sys.executable, "-m", "hybrid3dgs.datagen", "--scene", "synthetic",
         "--n-splats", "512", "--trajectories", "2", "--frames", "12",
         "--out", str(out)],
        check=True,
    )
    assert (out / "scene.safetensors").exists()
    frames = load_file(str(out / "traj_0000" / "frames.safetensors"))
    offsets = frames["frame_offsets"].numpy()
    assert offsets.shape == (13,)
    assert np.all(np.diff(offsets) >= 0)
    assert frames["features"].shape[0] == offsets[-1]
    assert frames["features"].shape[1] == MLP_IN
    assert frames["target_residual"].shape == (offsets[-1], 9)
    assert frames["target_residual"].to(torch.float32).abs().max() <= 1.0
