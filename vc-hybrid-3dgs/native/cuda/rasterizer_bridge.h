#pragma once

// Thin bridge around the torch-free CudaRasterizer::Rasterizer::forward core of
// INRIA diff-gaussian-rasterization. Owns the resizable scratch buffers and the
// CHW float output image.

#include "gpu_scene.h"

#include <cstdint>

namespace h3d {

struct CameraGpu {
    float view[16];       // column-major W2C (x-right, y-down, z-forward)
    float view_proj[16];  // column-major P*V
    float cam_pos[3];
    float tan_fovx;
    float tan_fovy;
};

class RasterizerBridge {
public:
    ~RasterizerBridge();

    // Renders the scene's *_render buffers into an internal CHW float image and
    // returns the device pointer ([3, height, width]). `white_background` selects
    // the blend background.
    const float* render(const GpuScene& scene, const CameraGpu& cam, int width,
                        int height, bool white_background);

    int last_rendered_splats() const { return last_rendered_; }

private:
    char* geom_ = nullptr;
    char* binning_ = nullptr;
    char* image_ = nullptr;
    size_t geom_size_ = 0, binning_size_ = 0, image_size_ = 0;
    float* out_color_ = nullptr;
    int out_w_ = 0, out_h_ = 0;
    float* background_ = nullptr;  // [3] on device
    bool background_white_ = false;
    int last_rendered_ = 0;
};

}  // namespace h3d
