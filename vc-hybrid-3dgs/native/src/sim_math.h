#pragma once

// Layer A physics — the shared math implemented identically in:
//   - this header (C++ host for tests, CUDA device for the viewer)
//   - ml/hybrid3dgs/sim_ref.py (PyTorch reference)
//   - web/src/sim/physics.wgsl (WebGPU)
// Spec: docs/design.md section 2. Golden tests pin all three together.

#include "sim_params.h"

#include <cmath>

#if defined(__CUDACC__)
#define H3D_HD __host__ __device__
#else
#define H3D_HD
#endif

namespace h3d {

struct V3 {
    float x, y, z;
};
struct V4 {
    float w, x, y, z;  // quaternion, real part first (matches .ply rot_0..rot_3)
};

H3D_HD inline V3 v3(float x, float y, float z) { return V3{x, y, z}; }
H3D_HD inline V3 operator+(V3 a, V3 b) { return V3{a.x + b.x, a.y + b.y, a.z + b.z}; }
H3D_HD inline V3 operator-(V3 a, V3 b) { return V3{a.x - b.x, a.y - b.y, a.z - b.z}; }
H3D_HD inline V3 operator*(V3 a, float s) { return V3{a.x * s, a.y * s, a.z * s}; }
H3D_HD inline float dot(V3 a, V3 b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
H3D_HD inline float length(V3 a) { return sqrtf(dot(a, a)); }
H3D_HD inline float clampf(float v, float lo, float hi) { return v < lo ? lo : (v > hi ? hi : v); }
H3D_HD inline float mixf(float a, float b, float t) { return a + (b - a) * t; }

// Column j of the rotation matrix of quaternion q (w,x,y,z).
H3D_HD inline V3 quat_axis(V4 q, int j) {
    const float w = q.w, x = q.x, y = q.y, z = q.z;
    if (j == 0) return V3{1.0f - 2.0f * (y * y + z * z), 2.0f * (x * y + w * z), 2.0f * (x * z - w * y)};
    if (j == 1) return V3{2.0f * (x * y - w * z), 1.0f - 2.0f * (x * x + z * z), 2.0f * (y * z + w * x)};
    return V3{2.0f * (x * z + w * y), 2.0f * (y * z - w * x), 1.0f - 2.0f * (x * x + y * y)};
}

// q' = normalize(q + 0.5 * (0, v) * q)  — first-order exponential-map update.
H3D_HD inline V4 quat_apply_small_rotation(V4 q, V3 v) {
    const float hw = 0.5f * (-v.x * q.x - v.y * q.y - v.z * q.z);
    const float hx = 0.5f * (v.x * q.w + v.y * q.z - v.z * q.y);
    const float hy = 0.5f * (-v.x * q.z + v.y * q.w + v.z * q.x);
    const float hz = 0.5f * (v.x * q.y - v.y * q.x + v.z * q.w);
    V4 r{q.w + hw, q.x + hx, q.y + hy, q.z + hz};
    const float n = sqrtf(r.w * r.w + r.x * r.x + r.y * r.y + r.z * r.z);
    const float inv = n > 1e-8f ? 1.0f / n : 1.0f;
    return V4{r.w * inv, r.x * inv, r.y * inv, r.z * inv};
}

constexpr unsigned kStateActive = 1u;

// One physics substep for one Gaussian. `frame` is the render-frame index used to
// timestamp activation (contact-age feature). Mutates pos/vel/log_scale/state.
H3D_HD inline void physics_substep(V3& pos, V3& vel, V3& log_scale, unsigned& state,
                                   const V3 pos0, const V3 log_scale0, const V4 rot,
                                   const V3 c, const float r, const V3 cv,
                                   const SimParams& p, const unsigned frame) {
    // 1. activation
    {
        const V3 d = pos - c;
        if (length(d) < r + p.activate_margin && (state & kStateActive) == 0u) {
            state = kStateActive | (frame << 8);
        }
    }
    // 2. pinned splats do nothing
    if ((state & kStateActive) == 0u) {
        pos = pos0;
        vel = v3(0.0f, 0.0f, 0.0f);
        return;
    }

    const V3 pos_start = pos;

    // 3. forces
    vel.y += p.dt * p.gravity_y;
    vel = vel + (pos0 - pos) * (p.dt * p.k_spring);
    // 4. damping
    {
        const float f = expf(-p.dt * p.damping);
        vel = vel * f;
    }
    // 5. integrate
    pos = pos + vel * p.dt;
    // 6. sphere collision
    {
        const V3 d = pos - c;
        const float dist = length(d);
        if (dist < r) {
            const float inv = 1.0f / fmaxf(dist, 1e-8f);
            const V3 n = d * inv;
            pos = pos + n * (r - dist);
            const V3 rel = vel - cv;
            const float vn = dot(rel, n);
            if (vn < 0.0f) {
                vel = vel - n * ((1.0f + p.restitution) * vn);
            }
            const V3 rel2 = vel - cv;
            const V3 vt = rel2 - n * dot(rel2, n);
            vel = vel - vt * p.friction;
        }
    }
    // 7. covariance heuristic
    {
        const V3 disp = pos - pos_start;
        const float dl = length(disp);
        if (dl > 1e-7f) {
            const V3 dir = disp * (1.0f / dl);
            const float s = fminf(p.k_stretch * dl / p.dt, p.stretch_max);
            float* ls = &log_scale.x;
            for (int j = 0; j < 3; ++j) {
                const float a = fabsf(dot(quat_axis(rot, j), dir));
                ls[j] += s * (a - 0.5f * (1.0f - a));
            }
        }
        const float t = fminf(p.k_relax * p.dt, 1.0f);
        const float lo_abs = logf(p.scale_min), hi_abs = logf(p.scale_max);
        float* ls = &log_scale.x;
        const float* ls0 = &log_scale0.x;
        for (int j = 0; j < 3; ++j) {
            ls[j] = mixf(ls[j], ls0[j], t);
            ls[j] = clampf(ls[j], ls0[j] - p.clamp_rel, ls0[j] + p.clamp_rel);
            ls[j] = clampf(ls[j], lo_abs, hi_abs);
        }
    }
}

}  // namespace h3d
