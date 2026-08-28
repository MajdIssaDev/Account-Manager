#include "gl_present.h"

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif

#include <GL/gl.h>
#include <GLFW/glfw3.h>
#include <cuda_gl_interop.h>
#include <cuda_runtime.h>

#include <cstddef>
#include <stdexcept>
#include <string>

// ---- minimal loader for post-1.1 GL entry points (portable across WGL/GLX) ----

typedef char GLchar;
typedef ptrdiff_t GLsizeiptr;

#define GL_PIXEL_UNPACK_BUFFER 0x88EC
#define GL_STREAM_DRAW 0x88E0
#define GL_FRAGMENT_SHADER 0x8B30
#define GL_VERTEX_SHADER 0x8B31
#define GL_COMPILE_STATUS 0x8B81
#define GL_LINK_STATUS 0x8B82
#define GL_TEXTURE0 0x84C0

namespace {

#define H3D_GL_FUNCS(X)                                                                  \
    X(GLuint, glCreateShader, (GLenum))                                                  \
    X(void, glShaderSource, (GLuint, GLsizei, const GLchar* const*, const GLint*))       \
    X(void, glCompileShader, (GLuint))                                                   \
    X(void, glGetShaderiv, (GLuint, GLenum, GLint*))                                     \
    X(void, glGetShaderInfoLog, (GLuint, GLsizei, GLsizei*, GLchar*))                    \
    X(GLuint, glCreateProgram, (void))                                                   \
    X(void, glAttachShader, (GLuint, GLuint))                                            \
    X(void, glLinkProgram, (GLuint))                                                     \
    X(void, glGetProgramiv, (GLuint, GLenum, GLint*))                                    \
    X(void, glGetProgramInfoLog, (GLuint, GLsizei, GLsizei*, GLchar*))                   \
    X(void, glUseProgram, (GLuint))                                                      \
    X(void, glDeleteShader, (GLuint))                                                    \
    X(void, glDeleteProgram, (GLuint))                                                   \
    X(void, glGenVertexArrays, (GLsizei, GLuint*))                                       \
    X(void, glBindVertexArray, (GLuint))                                                 \
    X(void, glDeleteVertexArrays, (GLsizei, const GLuint*))                              \
    X(void, glGenBuffers, (GLsizei, GLuint*))                                            \
    X(void, glBindBuffer, (GLenum, GLuint))                                              \
    X(void, glBufferData, (GLenum, GLsizeiptr, const void*, GLenum))                     \
    X(void, glDeleteBuffers, (GLsizei, const GLuint*))                                   \
    X(GLint, glGetUniformLocation, (GLuint, const GLchar*))                              \
    X(void, glUniform1i, (GLint, GLint))                                                 \
    X(void, glActiveTexture, (GLenum))

#define H3D_DECLARE(ret, name, args) ret(APIENTRY* p_##name) args = nullptr;
H3D_GL_FUNCS(H3D_DECLARE)
#undef H3D_DECLARE

void load_gl_functions() {
    if (p_glCreateShader) return;
#define H3D_LOAD(ret, name, args)                                        \
    p_##name = reinterpret_cast<ret(APIENTRY*) args>(                    \
        reinterpret_cast<void*>(glfwGetProcAddress(#name)));             \
    if (!p_##name) throw std::runtime_error("missing GL entry point " #name);
    H3D_GL_FUNCS(H3D_LOAD)
#undef H3D_LOAD
}

const char* kVertSrc = R"(#version 330 core
out vec2 v_uv;
void main() {
    // fullscreen triangle
    vec2 pos = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0;
    gl_Position = vec4(pos, 0.0, 1.0);
    // image row 0 is the top; GL v=0 is the bottom of the texture we filled
    v_uv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
}
)";

const char* kFragSrc = R"(#version 330 core
in vec2 v_uv;
out vec4 frag;
uniform sampler2D u_image;
void main() { frag = texture(u_image, v_uv); }
)";

GLuint compile_shader(GLenum type, const char* src) {
    GLuint sh = p_glCreateShader(type);
    p_glShaderSource(sh, 1, &src, nullptr);
    p_glCompileShader(sh);
    GLint ok = 0;
    p_glGetShaderiv(sh, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[1024];
        p_glGetShaderInfoLog(sh, sizeof(log), nullptr, log);
        throw std::runtime_error(std::string("GL shader compile failed: ") + log);
    }
    return sh;
}

void cuda_check(cudaError_t err, const char* what) {
    if (err != cudaSuccess)
        throw std::runtime_error(std::string(what) + ": " + cudaGetErrorString(err));
}

}  // namespace

namespace h3d {

void GlPresenter::init(int width, int height) {
    load_gl_functions();

    GLuint vs = compile_shader(GL_VERTEX_SHADER, kVertSrc);
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, kFragSrc);
    program_ = p_glCreateProgram();
    p_glAttachShader(program_, vs);
    p_glAttachShader(program_, fs);
    p_glLinkProgram(program_);
    GLint ok = 0;
    p_glGetProgramiv(program_, GL_LINK_STATUS, &ok);
    if (!ok) throw std::runtime_error("GL program link failed");
    p_glDeleteShader(vs);
    p_glDeleteShader(fs);

    p_glGenVertexArrays(1, &vao_);

    width_ = width;
    height_ = height;
    create_buffers();
}

void GlPresenter::create_buffers() {
    glGenTextures(1, &tex_);
    glBindTexture(GL_TEXTURE_2D, tex_);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, width_, height_, 0, GL_RGBA, GL_UNSIGNED_BYTE,
                 nullptr);

    p_glGenBuffers(1, &pbo_);
    p_glBindBuffer(GL_PIXEL_UNPACK_BUFFER, pbo_);
    p_glBufferData(GL_PIXEL_UNPACK_BUFFER, (GLsizeiptr)width_ * height_ * 4, nullptr,
                   GL_STREAM_DRAW);
    p_glBindBuffer(GL_PIXEL_UNPACK_BUFFER, 0);

    cudaGraphicsResource* res = nullptr;
    cuda_check(cudaGraphicsGLRegisterBuffer(&res, pbo_, cudaGraphicsRegisterFlagsWriteDiscard),
               "cudaGraphicsGLRegisterBuffer");
    cuda_resource_ = res;
}

void GlPresenter::destroy_buffers() {
    if (cuda_resource_) {
        cudaGraphicsUnregisterResource(static_cast<cudaGraphicsResource*>(cuda_resource_));
        cuda_resource_ = nullptr;
    }
    if (pbo_) p_glDeleteBuffers(1, &pbo_), pbo_ = 0;
    if (tex_) glDeleteTextures(1, &tex_), tex_ = 0;
}

void GlPresenter::resize(int width, int height) {
    if (width == width_ && height == height_) return;
    destroy_buffers();
    width_ = width;
    height_ = height;
    create_buffers();
}

void GlPresenter::destroy() {
    destroy_buffers();
    if (vao_) p_glDeleteVertexArrays(1, &vao_), vao_ = 0;
    if (program_) p_glDeleteProgram(program_), program_ = 0;
}

uint8_t* GlPresenter::map_for_cuda() {
    auto* res = static_cast<cudaGraphicsResource*>(cuda_resource_);
    cuda_check(cudaGraphicsMapResources(1, &res), "cudaGraphicsMapResources");
    void* ptr = nullptr;
    size_t bytes = 0;
    cuda_check(cudaGraphicsResourceGetMappedPointer(&ptr, &bytes, res),
               "cudaGraphicsResourceGetMappedPointer");
    mapped_ = true;
    return static_cast<uint8_t*>(ptr);
}

void GlPresenter::present() {
    if (mapped_) {
        auto* res = static_cast<cudaGraphicsResource*>(cuda_resource_);
        cuda_check(cudaGraphicsUnmapResources(1, &res), "cudaGraphicsUnmapResources");
        mapped_ = false;
    }
    p_glBindBuffer(GL_PIXEL_UNPACK_BUFFER, pbo_);
    glBindTexture(GL_TEXTURE_2D, tex_);
    glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
    glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, width_, height_, GL_RGBA, GL_UNSIGNED_BYTE,
                    nullptr);
    p_glBindBuffer(GL_PIXEL_UNPACK_BUFFER, 0);

    p_glUseProgram(program_);
    p_glActiveTexture(GL_TEXTURE0);
    glBindTexture(GL_TEXTURE_2D, tex_);
    p_glUniform1i(p_glGetUniformLocation(program_, "u_image"), 0);
    p_glBindVertexArray(vao_);
    glDisable(GL_DEPTH_TEST);
    glDrawArrays(GL_TRIANGLES, 0, 3);
    p_glBindVertexArray(0);
}

}  // namespace h3d
