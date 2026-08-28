#include "rasterizer_bridge.h"

#include <rasterizer.h>

#include <stdexcept>

namespace h3d {

namespace {

char* ensure_size(char*& buf, size_t& current, size_t wanted) {
    if (wanted > current) {
        if (buf) cudaFree(buf);
        // grow with slack to avoid re-allocating every frame
        current = wanted + wanted / 4;
        H3D_CUDA_CHECK(cudaMalloc(&buf, current));
    }
    return buf;
}

}  // namespace

RasterizerBridge::~RasterizerBridge() {
    if (geom_) cudaFree(geom_);
    if (binning_) cudaFree(binning_);
    if (image_) cudaFree(image_);
    if (out_color_) cudaFree(out_color_);
    if (background_) cudaFree(background_);
}

const float* RasterizerBridge::render(const GpuScene& scene, const CameraGpu& cam,
                                      int width, int height, bool white_background) {
    if (width != out_w_ || height != out_h_) {
        if (out_color_) cudaFree(out_color_);
        H3D_CUDA_CHECK(cudaMalloc(&out_color_, (size_t)3 * width * height * sizeof(float)));
        out_w_ = width;
        out_h_ = height;
    }
    if (!background_ || white_background != background_white_) {
        if (!background_) H3D_CUDA_CHECK(cudaMalloc(&background_, 3 * sizeof(float)));
        const float bg = white_background ? 1.0f : 0.0f;
        const float host_bg[3] = {bg, bg, bg};
        H3D_CUDA_CHECK(cudaMemcpy(background_, host_bg, sizeof(host_bg), cudaMemcpyHostToDevice));
        background_white_ = white_background;
    }

    float *d_view = nullptr, *d_proj = nullptr, *d_campos = nullptr;
    // Small per-frame uploads; use a single allocation to keep it tidy.
    static float* d_cam_block = nullptr;
    if (!d_cam_block) H3D_CUDA_CHECK(cudaMalloc(&d_cam_block, (16 + 16 + 3) * sizeof(float)));
    H3D_CUDA_CHECK(cudaMemcpy(d_cam_block, cam.view, 16 * sizeof(float), cudaMemcpyHostToDevice));
    H3D_CUDA_CHECK(cudaMemcpy(d_cam_block + 16, cam.view_proj, 16 * sizeof(float), cudaMemcpyHostToDevice));
    H3D_CUDA_CHECK(cudaMemcpy(d_cam_block + 32, cam.cam_pos, 3 * sizeof(float), cudaMemcpyHostToDevice));
    d_view = d_cam_block;
    d_proj = d_cam_block + 16;
    d_campos = d_cam_block + 32;

    auto geom_alloc = [this](size_t s) { return ensure_size(geom_, geom_size_, s); };
    auto binning_alloc = [this](size_t s) { return ensure_size(binning_, binning_size_, s); };
    auto image_alloc = [this](size_t s) { return ensure_size(image_, image_size_, s); };

    last_rendered_ = CudaRasterizer::Rasterizer::forward(
        geom_alloc, binning_alloc, image_alloc,
        scene.n, scene.sh_degree, scene.sh_coeffs,
        background_,
        width, height,
        scene.pos_render,
        scene.sh_render,
        /*colors_precomp=*/nullptr,
        scene.opacity,
        scene.scale_render,
        /*scale_modifier=*/1.0f,
        scene.rot_render,
        /*cov3D_precomp=*/nullptr,
        d_view,
        d_proj,
        d_campos,
        cam.tan_fovx, cam.tan_fovy,
        /*prefiltered=*/false,
        out_color_,
        /*radii=*/nullptr,
        /*debug=*/false);

    return out_color_;
}

}  // namespace h3d
