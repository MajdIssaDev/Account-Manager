#pragma once

// Physics parameter block. Field order and count are part of the golden-file
// format (f32[16]) and must match ml/hybrid3dgs/params.py exactly.
// See docs/design.md section 2.

struct SimParams {
    float gravity_y;         // 0
    float k_spring;          // 1
    float damping;           // 2
    float restitution;       // 3
    float friction;          // 4
    float activate_margin;   // 5
    float k_stretch;         // 6
    float stretch_max;       // 7
    float k_relax;           // 8
    float clamp_rel;         // 9
    float scale_min;         // 10
    float scale_max;         // 11
    float interaction_mult;  // 12  interaction_radius = interaction_mult * collider_r
    float dt;                // 13  per-substep timestep
    float substeps;          // 14  stored as float for the flat block
    float reserved;          // 15
};

static_assert(sizeof(SimParams) == 16 * sizeof(float), "SimParams must stay a flat f32[16] block");

inline SimParams default_sim_params() {
    SimParams p{};
    p.gravity_y = -3.0f;
    p.k_spring = 40.0f;
    p.damping = 3.0f;
    p.restitution = 0.2f;
    p.friction = 0.15f;
    p.activate_margin = 0.08f;
    p.k_stretch = 1.2f;
    p.stretch_max = 0.8f;
    p.k_relax = 4.0f;
    p.clamp_rel = 0.7f;
    p.scale_min = 1e-4f;
    p.scale_max = 0.5f;
    p.interaction_mult = 3.0f;
    p.substeps = 2.0f;
    p.dt = (1.0f / 60.0f) / p.substeps;
    p.reserved = 0.0f;
    return p;
}
