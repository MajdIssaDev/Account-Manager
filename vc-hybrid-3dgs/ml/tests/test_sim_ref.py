import math

import torch

from hybrid3dgs.params import SimParams
from hybrid3dgs.scene import synthetic_scene
from hybrid3dgs.sim_ref import SimState, physics_substep, quat_axes


def make_setup(n=64):
    scene = synthetic_scene(n, seed=42)
    pos0, ls0, rot0 = scene["pos0"], scene["log_scale0"], scene["rot0"]
    return pos0, ls0, rot0, quat_axes(rot0), SimParams()


def test_pinned_splats_do_not_move():
    pos0, ls0, rot0, axes, p = make_setup()
    st = SimState.rest(pos0, ls0)
    # collider far away -> nothing activates
    c = torch.tensor([100.0, 0.0, 0.0])
    cv = torch.zeros(3)
    for f in range(10):
        st = physics_substep(st, pos0, ls0, axes, c, 0.2, cv, p, f)
    assert torch.equal(st.pos, pos0)
    assert torch.all(st.vel == 0)
    assert torch.all((st.state & 1) == 0)


def test_collision_pushes_out_and_activates():
    pos0, ls0, rot0, axes, p = make_setup()
    st = SimState.rest(pos0, ls0)
    c = torch.zeros(3)  # collider at the blob center
    r = 0.3
    cv = torch.zeros(3)
    for f in range(5):
        st = physics_substep(st, pos0, ls0, axes, c, r, cv, p, f)
    active = (st.state & 1) == 1
    assert active.any(), "collider inside the blob must activate splats"
    dist = torch.linalg.norm(st.pos[active] - c, dim=-1)
    assert (dist > r - 1e-4).all(), "active splats must be pushed out of the sphere"


def test_activation_frame_recorded():
    pos0, ls0, rot0, axes, p = make_setup()
    st = SimState.rest(pos0, ls0)
    c, cv = torch.zeros(3), torch.zeros(3)
    st = physics_substep(st, pos0, ls0, axes, c, 0.3, cv, p, frame=17)
    active = (st.state & 1) == 1
    assert torch.all((st.state[active] >> 8) == 17)


def test_log_scale_clamps_hold():
    pos0, ls0, rot0, axes, p = make_setup()
    st = SimState.rest(pos0, ls0)
    c = torch.zeros(3)
    cv = torch.tensor([5.0, 0.0, 0.0])  # fast collider -> big stretches
    for f in range(60):
        st = physics_substep(st, pos0, ls0, axes, c, 0.35, cv, p, f)
    assert torch.all(st.log_scale <= ls0 + p.clamp_rel + 1e-5)
    assert torch.all(st.log_scale >= ls0 - p.clamp_rel - 1e-5)
    assert torch.all(st.log_scale <= math.log(p.scale_max) + 1e-5)


def test_spring_returns_home():
    pos0, ls0, rot0, axes, p = make_setup()
    st = SimState.rest(pos0, ls0)
    c, cv = torch.zeros(3), torch.zeros(3)
    # poke, then remove the collider far away and let the spring settle
    for f in range(10):
        st = physics_substep(st, pos0, ls0, axes, c, 0.3, cv, p, f)
    far = torch.tensor([100.0, 0.0, 0.0])
    disp_after_poke = torch.linalg.norm(st.pos - pos0, dim=-1).max()
    for f in range(10, 600):
        st = physics_substep(st, pos0, ls0, axes, far, 0.3, cv, p, f)
    assert disp_after_poke > 1e-4
    # Active splats settle at the gravity/spring equilibrium sag |g|/k on y and
    # return home on x/z; velocities die out.
    sag = abs(p.gravity_y) / p.k_spring
    active = (st.state & 1) == 1
    dy = (st.pos[active, 1] - pos0[active, 1]).abs()
    dxz = torch.linalg.norm((st.pos - pos0)[active][:, [0, 2]], dim=-1)
    assert torch.all((dy - sag).abs() < 0.02), "y must settle at the equilibrium sag"
    assert torch.all(dxz < 0.01), "x/z must return to rest"
    assert torch.all(st.vel[active].abs() < 0.01), "velocities must be damped out"
