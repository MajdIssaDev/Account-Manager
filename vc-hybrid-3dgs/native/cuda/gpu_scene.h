#pragma once

// Device-side scene state (SoA) and kernel launchers for Layer A physics,
// gather, and the fused Layer B MLP. All buffers are float SoA, matching
// docs/design.md section 1.

#include "../src/scene_io.h"
#include "../src/sim_params.h"

#include <cuda_runtime.h>

#include <cstdint>
#include <vector>

namespace h3d {

#define H3D_CUDA_CHECK(expr)                                                     \
    do {                                                                         \
        cudaError_t err__ = (expr);                                              \
        if (err__ != cudaSuccess)                                                \
            throw std::runtime_error(std::string("CUDA error at " #expr ": ") +  \
                                     cudaGetErrorString(err__));                 \
    } while (0)

struct Collider {
    float center[3];
    float radius;
    float velocity[3];
};

// Density grid over the interaction AABB (docs/design.md section 3).
constexpr int kGridRes = 16;
constexpr int kGridCells = kGridRes * kGridRes * kGridRes;

struct GpuScene {
    int n = 0;
    int sh_coeffs = 1;
    int sh_degree = 0;

    // rest pose (static)
    float* pos0 = nullptr;        // [N,3]
    float* log_scale0 = nullptr;  // [N,3]
    float* rot0 = nullptr;        // [N,4]
    float* opacity = nullptr;     // [N]
    float* sh0 = nullptr;         // [N,M,3]

    // dynamic physics state
    float* pos = nullptr;        // [N,3]
    float* vel = nullptr;        // [N,3]
    float* log_scale = nullptr;  // [N,3]
    uint32_t* state = nullptr;   // [N]

    // per-frame render buffers (physics + ML residual composed)
    float* pos_render = nullptr;    // [N,3]
    float* scale_render = nullptr;  // [N,3] linear scales (exp applied)
    float* rot_render = nullptr;    // [N,4]
    float* sh_render = nullptr;     // [N,M,3]

    // gather / density
    int* affected_idx = nullptr;   // [N]
    int* affected_count = nullptr; // [1]
    int* grid_count = nullptr;     // [kGridCells]

    // MLP weights (f32, dequantized; empty if no weights loaded)
    float* mlp_weights = nullptr;
    bool has_weights = false;

    void upload(const HostScene& host);
    void upload_weights(const std::vector<float>& w);  // kMlpParamCount floats
    void reset();  // back to rest pose
    void destroy();

    int affected_host() const;  // sync readback of affected_count
};

// Kernel launchers (all async on stream 0).
void launch_physics_step(GpuScene& s, const Collider& c, const SimParams& p, uint32_t frame);
void launch_build_render(GpuScene& s);
void launch_gather(GpuScene& s, const Collider& c, const SimParams& p);
void launch_mlp_apply(GpuScene& s, const Collider& c, const SimParams& p, uint32_t frame);
// Converts the rasterizer's CHW float image into an RGBA8 pixel buffer.
void launch_chw_to_rgba(const float* chw, uint8_t* rgba, int width, int height);

}  // namespace h3d
