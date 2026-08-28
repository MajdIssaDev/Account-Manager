#include "gpu_scene.h"

#include "../src/mlp_math.h"
#include "../src/sim_math.h"

#include <stdexcept>
#include <string>

namespace h3d {

namespace {

constexpr int kBlock = 256;

__device__ inline V3 load3(const float* a, int i) { return V3{a[i * 3 + 0], a[i * 3 + 1], a[i * 3 + 2]}; }
__device__ inline void store3(float* a, int i, V3 v) {
    a[i * 3 + 0] = v.x;
    a[i * 3 + 1] = v.y;
    a[i * 3 + 2] = v.z;
}
__device__ inline V4 load4(const float* a, int i) { return V4{a[i * 4 + 0], a[i * 4 + 1], a[i * 4 + 2], a[i * 4 + 3]}; }

__global__ void k_physics_step(int n, float* pos, float* vel, float* log_scale,
                               uint32_t* state, const float* pos0, const float* log_scale0,
                               const float* rot0, Collider col, SimParams p, uint32_t frame) {
    const int i = blockIdx.x * blockDim.x + threadIdx.x;
    if (i >= n) return;
    V3 x = load3(pos, i), v = load3(vel, i), ls = load3(log_scale, i);
    uint32_t st = state[i];
    const V3 c{col.center[0], col.center[1], col.center[2]};
    const V3 cv{col.velocity[0], col.velocity[1], col.velocity[2]};
    physics_substep(x, v, ls, st, load3(pos0, i), load3(log_scale0, i), load4(rot0, i),
                    c, col.radius, cv, p, frame);
    store3(pos, i, x);
    store3(vel, i, v);
    store3(log_scale, i, ls);
    state[i] = st;
}

__global__ void k_build_render(int n, int m, const float* pos, const float* log_scale,
                               const float* rot0, const float* sh0, float* pos_render,
                               float* scale_render, float* rot_render, float* sh_render) {
    const int i = blockIdx.x * blockDim.x + threadIdx.x;
    if (i >= n) return;
    for (int k = 0; k < 3; ++k) {
        pos_render[i * 3 + k] = pos[i * 3 + k];
        scale_render[i * 3 + k] = expf(log_scale[i * 3 + k]);
    }
    for (int k = 0; k < 4; ++k) rot_render[i * 4 + k] = rot0[i * 4 + k];
    // Only DC coefficients can be modified by ML; copy them fresh each frame.
    for (int k = 0; k < 3; ++k) sh_render[(size_t)i * m * 3 + k] = sh0[(size_t)i * m * 3 + k];
}

__global__ void k_gather(int n, const float* pos, const uint32_t* state, Collider col,
                         SimParams p, int* affected_idx, int* affected_count,
                         int* grid_count) {
    const int i = blockIdx.x * blockDim.x + threadIdx.x;
    if (i >= n) return;
    const V3 x = load3(pos, i);
    const V3 c{col.center[0], col.center[1], col.center[2]};
    const float inter_r = p.interaction_mult * col.radius;
    const V3 d = x - c;
    const bool near = length(d) < inter_r;
    const bool active = (state[i] & kStateActive) != 0u;
    if (!near && !active) return;

    const int slot = atomicAdd(affected_count, 1);
    affected_idx[slot] = i;

    if (near) {
        // density grid over the interaction AABB
        const float cell = (2.0f * inter_r) / kGridRes;
        int gx = (int)floorf((d.x + inter_r) / cell);
        int gy = (int)floorf((d.y + inter_r) / cell);
        int gz = (int)floorf((d.z + inter_r) / cell);
        gx = min(max(gx, 0), kGridRes - 1);
        gy = min(max(gy, 0), kGridRes - 1);
        gz = min(max(gz, 0), kGridRes - 1);
        atomicAdd(&grid_count[(gz * kGridRes + gy) * kGridRes + gx], 1);
    }
}

__device__ inline float density_lookup(const int* grid_count, V3 d, float inter_r) {
    if (length(d) >= inter_r) return 0.0f;
    const float cell = (2.0f * inter_r) / kGridRes;
    int gx = (int)floorf((d.x + inter_r) / cell);
    int gy = (int)floorf((d.y + inter_r) / cell);
    int gz = (int)floorf((d.z + inter_r) / cell);
    gx = min(max(gx, 0), kGridRes - 1);
    gy = min(max(gy, 0), kGridRes - 1);
    gz = min(max(gz, 0), kGridRes - 1);
    return (float)grid_count[(gz * kGridRes + gy) * kGridRes + gx];
}

__global__ void k_mlp_apply(int m, const int* affected_idx, const int* affected_count,
                            const float* w, const float* pos, const float* vel,
                            const float* log_scale, const uint32_t* state,
                            const float* pos0, const float* log_scale0, const float* rot0,
                            const float* opacity, const int* grid_count, Collider col,
                            SimParams p, uint32_t frame, float* pos_render,
                            float* scale_render, float* rot_render, float* sh_render) {
    const int t = blockIdx.x * blockDim.x + threadIdx.x;
    if (t >= *affected_count) return;
    const int i = affected_idx[t];

    const V3 c{col.center[0], col.center[1], col.center[2]};
    const V3 cv{col.velocity[0], col.velocity[1], col.velocity[2]};
    const float inter_r = p.interaction_mult * col.radius;
    const V3 x = load3(pos, i);

    float feat[kMlpIn];
    build_features(feat, x, load3(pos0, i), load3(vel, i), load3(log_scale, i),
                   load3(log_scale0, i), opacity[i], state[i], c, col.radius, cv,
                   density_lookup(grid_count, x - c, inter_r), frame, p);

    float out[kMlpOut];
    mlp_forward(w, feat, out);
    const Residual r = squash_outputs(out);

    pos_render[i * 3 + 0] = x.x + r.d_mu.x;
    pos_render[i * 3 + 1] = x.y + r.d_mu.y;
    pos_render[i * 3 + 2] = x.z + r.d_mu.z;
    for (int k = 0; k < 3; ++k) {
        const float ls = log_scale[i * 3 + k] + (&r.d_log_scale.x)[k];
        scale_render[i * 3 + k] = expf(clampf(ls, logf(p.scale_min), logf(p.scale_max)));
    }
    const V4 q = quat_apply_small_rotation(load4(rot0, i), r.d_quat);
    rot_render[i * 4 + 0] = q.w;
    rot_render[i * 4 + 1] = q.x;
    rot_render[i * 4 + 2] = q.y;
    rot_render[i * 4 + 3] = q.z;
    const size_t sh_base = (size_t)i * m * 3;
    sh_render[sh_base + 0] += r.d_sh_dc.x;
    sh_render[sh_base + 1] += r.d_sh_dc.y;
    sh_render[sh_base + 2] += r.d_sh_dc.z;
}

__global__ void k_chw_to_rgba(const float* chw, uint8_t* rgba, int width, int height) {
    const int idx = blockIdx.x * blockDim.x + threadIdx.x;
    const int np = width * height;
    if (idx >= np) return;
    for (int ch = 0; ch < 3; ++ch) {
        const float v = chw[ch * np + idx];
        rgba[idx * 4 + ch] = (uint8_t)(fminf(fmaxf(v, 0.0f), 1.0f) * 255.0f + 0.5f);
    }
    rgba[idx * 4 + 3] = 255;
}

template <typename T>
T* device_upload(const std::vector<T>& host) {
    T* d = nullptr;
    H3D_CUDA_CHECK(cudaMalloc(&d, host.size() * sizeof(T)));
    H3D_CUDA_CHECK(cudaMemcpy(d, host.data(), host.size() * sizeof(T), cudaMemcpyHostToDevice));
    return d;
}

template <typename T>
T* device_alloc(size_t count) {
    T* d = nullptr;
    H3D_CUDA_CHECK(cudaMalloc(&d, count * sizeof(T)));
    H3D_CUDA_CHECK(cudaMemset(d, 0, count * sizeof(T)));
    return d;
}

inline int blocks_for(int n) { return (n + kBlock - 1) / kBlock; }

}  // namespace

void GpuScene::upload(const HostScene& host) {
    destroy();
    n = host.n;
    sh_coeffs = host.sh_coeffs;
    sh_degree = host.sh_degree;

    pos0 = device_upload(host.pos);
    log_scale0 = device_upload(host.log_scale);
    rot0 = device_upload(host.rot);
    opacity = device_upload(host.opacity);
    sh0 = device_upload(host.sh);

    pos = device_upload(host.pos);
    vel = device_alloc<float>((size_t)n * 3);
    log_scale = device_upload(host.log_scale);
    state = device_alloc<uint32_t>(n);

    pos_render = device_upload(host.pos);
    scale_render = device_alloc<float>((size_t)n * 3);
    rot_render = device_upload(host.rot);
    sh_render = device_upload(host.sh);

    affected_idx = device_alloc<int>(n);
    affected_count = device_alloc<int>(1);
    grid_count = device_alloc<int>(kGridCells);
}

void GpuScene::upload_weights(const std::vector<float>& w) {
    if ((int)w.size() != kMlpParamCount)
        throw std::runtime_error("weight blob has wrong parameter count: " +
                                 std::to_string(w.size()));
    if (mlp_weights) H3D_CUDA_CHECK(cudaFree(mlp_weights));
    mlp_weights = device_upload(w);
    has_weights = true;
}

void GpuScene::reset() {
    const size_t f3 = (size_t)n * 3 * sizeof(float);
    H3D_CUDA_CHECK(cudaMemcpy(pos, pos0, f3, cudaMemcpyDeviceToDevice));
    H3D_CUDA_CHECK(cudaMemcpy(log_scale, log_scale0, f3, cudaMemcpyDeviceToDevice));
    H3D_CUDA_CHECK(cudaMemset(vel, 0, f3));
    H3D_CUDA_CHECK(cudaMemset(state, 0, (size_t)n * sizeof(uint32_t)));
}

void GpuScene::destroy() {
    for (float** b : {&pos0, &log_scale0, &rot0, &opacity, &sh0, &pos, &vel, &log_scale,
                      &pos_render, &scale_render, &rot_render, &sh_render, &mlp_weights}) {
        if (*b) cudaFree(*b);
        *b = nullptr;
    }
    if (state) cudaFree(state), state = nullptr;
    if (affected_idx) cudaFree(affected_idx), affected_idx = nullptr;
    if (affected_count) cudaFree(affected_count), affected_count = nullptr;
    if (grid_count) cudaFree(grid_count), grid_count = nullptr;
    n = 0;
    has_weights = false;
}

int GpuScene::affected_host() const {
    int count = 0;
    H3D_CUDA_CHECK(cudaMemcpy(&count, affected_count, sizeof(int), cudaMemcpyDeviceToHost));
    return count;
}

void launch_physics_step(GpuScene& s, const Collider& c, const SimParams& p, uint32_t frame) {
    k_physics_step<<<blocks_for(s.n), kBlock>>>(s.n, s.pos, s.vel, s.log_scale, s.state,
                                                s.pos0, s.log_scale0, s.rot0, c, p, frame);
}

void launch_build_render(GpuScene& s) {
    k_build_render<<<blocks_for(s.n), kBlock>>>(s.n, s.sh_coeffs, s.pos, s.log_scale, s.rot0,
                                                s.sh0, s.pos_render, s.scale_render,
                                                s.rot_render, s.sh_render);
}

void launch_gather(GpuScene& s, const Collider& c, const SimParams& p) {
    H3D_CUDA_CHECK(cudaMemsetAsync(s.affected_count, 0, sizeof(int)));
    H3D_CUDA_CHECK(cudaMemsetAsync(s.grid_count, 0, kGridCells * sizeof(int)));
    k_gather<<<blocks_for(s.n), kBlock>>>(s.n, s.pos, s.state, c, p, s.affected_idx,
                                          s.affected_count, s.grid_count);
}

void launch_mlp_apply(GpuScene& s, const Collider& c, const SimParams& p, uint32_t frame) {
    if (!s.has_weights) return;
    // Launch for the worst case (n); threads beyond *affected_count exit early.
    k_mlp_apply<<<blocks_for(s.n), kBlock>>>(s.sh_coeffs, s.affected_idx, s.affected_count,
                                             s.mlp_weights, s.pos, s.vel, s.log_scale,
                                             s.state, s.pos0, s.log_scale0, s.rot0,
                                             s.opacity, s.grid_count, c, p, frame,
                                             s.pos_render, s.scale_render, s.rot_render,
                                             s.sh_render);
}

void launch_chw_to_rgba(const float* chw, uint8_t* rgba, int width, int height) {
    const int np = width * height;
    k_chw_to_rgba<<<blocks_for(np), kBlock>>>(chw, rgba, width, height);
}

}  // namespace h3d
