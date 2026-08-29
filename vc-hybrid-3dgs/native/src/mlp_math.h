#pragma once

// Layer B residual MLP — feature builder, fused forward pass, and residual
// application. Shared by the CUDA kernel (mlp_infer.cu), the CPU golden test,
// and mirrored by ml/hybrid3dgs/{features,model}.py and web/src/sim/mlp.wgsl.
// Spec: docs/design.md section 4.

#include "sim_math.h"

namespace h3d {

constexpr int kMlpIn = 24;
constexpr int kMlpHidden = 96;
constexpr int kMlpOut = 12;
// Layer-major f32 weight layout offsets (dequantized from the f16 weights.bin):
// W1 [96x24] b1 [96] W2 [96x96] b2 [96] W3 [96x96] b3 [96] W4 [12x96] b4 [12]
constexpr int kMlpW1 = 0;
constexpr int kMlpB1 = kMlpW1 + kMlpHidden * kMlpIn;
constexpr int kMlpW2 = kMlpB1 + kMlpHidden;
constexpr int kMlpB2 = kMlpW2 + kMlpHidden * kMlpHidden;
constexpr int kMlpW3 = kMlpB2 + kMlpHidden;
constexpr int kMlpB3 = kMlpW3 + kMlpHidden * kMlpHidden;
constexpr int kMlpW4 = kMlpB3 + kMlpHidden;
constexpr int kMlpB4 = kMlpW4 + kMlpOut * kMlpHidden;
constexpr int kMlpParamCount = kMlpB4 + kMlpOut;

// Output clamps (spec constants, not weights).
constexpr float kClampDMu = 0.05f;
constexpr float kClampDLogScale = 0.35f;
constexpr float kClampDQuat = 0.25f;
constexpr float kClampDShDc = 0.5f;
// Feature normalization constants.
constexpr float kFeatPosScale = 0.5f;
constexpr float kFeatVelScale = 2.0f;

H3D_HD inline void build_features(float* f, const V3 pos, const V3 pos0, const V3 vel,
                                  const V3 log_scale, const V3 log_scale0,
                                  const float opacity, const unsigned state,
                                  const V3 c, const float r, const V3 cv,
                                  const float density_count, const unsigned frame,
                                  const SimParams& p) {
    const float inter_r = p.interaction_mult * r;
    const V3 d = pos - c;
    const float dist = length(d);
    const float inv_dist = 1.0f / fmaxf(dist, 1e-8f);

    f[0] = (pos.x - pos0.x) / kFeatPosScale;
    f[1] = (pos.y - pos0.y) / kFeatPosScale;
    f[2] = (pos.z - pos0.z) / kFeatPosScale;
    f[3] = vel.x / kFeatVelScale;
    f[4] = vel.y / kFeatVelScale;
    f[5] = vel.z / kFeatVelScale;
    f[6] = clampf((dist - r) / inter_r, -1.0f, 2.0f);
    f[7] = d.x * inv_dist;
    f[8] = d.y * inv_dist;
    f[9] = d.z * inv_dist;
    f[10] = (log_scale.x - log_scale0.x) / p.clamp_rel;
    f[11] = (log_scale.y - log_scale0.y) / p.clamp_rel;
    f[12] = (log_scale.z - log_scale0.z) / p.clamp_rel;
    f[13] = (log_scale.x + 5.0f) / 5.0f;
    f[14] = (log_scale.y + 5.0f) / 5.0f;
    f[15] = (log_scale.z + 5.0f) / 5.0f;
    f[16] = clampf(density_count / 32.0f, 0.0f, 2.0f);
    {
        const unsigned active = state & kStateActive;
        const unsigned t0 = state >> 8;
        const float age = active ? (float)(frame - t0) / 120.0f : 0.0f;
        f[17] = clampf(age, 0.0f, 1.0f);
    }
    f[18] = cv.x / kFeatVelScale;
    f[19] = cv.y / kFeatVelScale;
    f[20] = cv.z / kFeatVelScale;
    f[21] = length(pos - pos0) / kFeatPosScale;
    f[22] = length(vel) / kFeatVelScale;
    f[23] = opacity;
}

// Serial fused forward pass; `w` is the dequantized f32 parameter blob.
H3D_HD inline void mlp_forward(const float* w, const float* f, float* out) {
    float h0[kMlpHidden];
    float h1[kMlpHidden];
    for (int o = 0; o < kMlpHidden; ++o) {
        float acc = w[kMlpB1 + o];
        const float* row = w + kMlpW1 + o * kMlpIn;
        for (int i = 0; i < kMlpIn; ++i) acc += row[i] * f[i];
        h0[o] = fmaxf(acc, 0.0f);
    }
    for (int o = 0; o < kMlpHidden; ++o) {
        float acc = w[kMlpB2 + o];
        const float* row = w + kMlpW2 + o * kMlpHidden;
        for (int i = 0; i < kMlpHidden; ++i) acc += row[i] * h0[i];
        h1[o] = fmaxf(acc, 0.0f);
    }
    for (int o = 0; o < kMlpHidden; ++o) {
        float acc = w[kMlpB3 + o];
        const float* row = w + kMlpW3 + o * kMlpHidden;
        for (int i = 0; i < kMlpHidden; ++i) acc += row[i] * h1[i];
        h0[o] = fmaxf(acc, 0.0f);
    }
    for (int o = 0; o < kMlpOut; ++o) {
        float acc = w[kMlpB4 + o];
        const float* row = w + kMlpW4 + o * kMlpHidden;
        for (int i = 0; i < kMlpHidden; ++i) acc += row[i] * h0[i];
        out[o] = acc;
    }
}

struct Residual {
    V3 d_mu;
    V3 d_log_scale;
    V3 d_quat;    // small-angle axis vector
    V3 d_sh_dc;
};

H3D_HD inline Residual squash_outputs(const float* out) {
    Residual r;
    r.d_mu = v3(tanhf(out[0]), tanhf(out[1]), tanhf(out[2])) * kClampDMu;
    r.d_log_scale = v3(tanhf(out[3]), tanhf(out[4]), tanhf(out[5])) * kClampDLogScale;
    r.d_quat = v3(tanhf(out[6]), tanhf(out[7]), tanhf(out[8])) * kClampDQuat;
    r.d_sh_dc = v3(tanhf(out[9]), tanhf(out[10]), tanhf(out[11])) * kClampDShDc;
    return r;
}

}  // namespace h3d
