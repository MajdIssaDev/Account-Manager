#pragma once

// Presents the CUDA-rendered RGBA8 image via an OpenGL PBO (CUDA-GL interop:
// the conversion kernel writes straight into the mapped pixel buffer, so the
// frame never touches host memory) and draws it as a fullscreen textured quad.

#include <cstdint>

struct GLFWwindow;

namespace h3d {

class GlPresenter {
public:
    // Requires a current GL >= 3.3 context (created by GLFW).
    void init(int width, int height);
    void resize(int width, int height);
    void destroy();

    // Maps the PBO for CUDA and returns the device pointer of the RGBA8 buffer
    // (width*height*4 bytes, row 0 = image top).
    uint8_t* map_for_cuda();
    // Unmaps, uploads PBO -> texture and draws the fullscreen quad.
    void present();

    int width() const { return width_; }
    int height() const { return height_; }

private:
    void create_buffers();
    void destroy_buffers();

    int width_ = 0, height_ = 0;
    unsigned int tex_ = 0;
    unsigned int pbo_ = 0;
    unsigned int vao_ = 0;
    unsigned int program_ = 0;
    void* cuda_resource_ = nullptr;  // cudaGraphicsResource*
    bool mapped_ = false;
};

}  // namespace h3d
