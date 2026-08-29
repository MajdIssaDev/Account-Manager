#pragma once

// Orbit camera producing matrices in the memory layout expected by the INRIA
// CUDA rasterizer: column-major, camera frame x-right / y-down / z-forward,
// projection with z in [0,1] and +z forward (see graphics_utils.py in the
// reference 3DGS code). The same conventions are used by web/src/render.

#include "sim_math.h"

#include <cmath>

namespace h3d {

struct Mat4 {
    float m[16];  // column-major: m[col*4 + row]
};

inline Mat4 mat4_mul(const Mat4& a, const Mat4& b) {
    Mat4 r{};
    for (int c = 0; c < 4; ++c)
        for (int row = 0; row < 4; ++row) {
            float acc = 0.0f;
            for (int k = 0; k < 4; ++k) acc += a.m[k * 4 + row] * b.m[c * 4 + k];
            r.m[c * 4 + row] = acc;
        }
    return r;
}

inline V3 cross(V3 a, V3 b) {
    return V3{a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x};
}
inline V3 normalize(V3 a) {
    const float l = length(a);
    return l > 1e-8f ? a * (1.0f / l) : V3{0.0f, 0.0f, 1.0f};
}

struct OrbitCamera {
    V3 target{0.0f, 0.0f, 0.0f};
    float yaw = 0.0f;
    float pitch = 0.3f;
    float distance = 3.0f;
    float fov_y = 60.0f * 3.14159265f / 180.0f;
    float znear = 0.01f;
    float zfar = 100.0f;
    // COLMAP-style scenes are usually y-down; flip for y-up worlds (UI toggle).
    float up_sign = -1.0f;

    V3 eye() const {
        const float cp = std::cos(pitch), sp = std::sin(pitch);
        const float cy = std::cos(yaw), sy = std::sin(yaw);
        const V3 dir{cp * sy, sp * -up_sign, cp * cy};
        return target - dir * distance;
    }

    // Camera basis rows of the W2C rotation: x-right, y-down, z-forward.
    void basis(V3& right, V3& down, V3& forward) const {
        forward = normalize(target - eye());
        const V3 world_up{0.0f, up_sign, 0.0f};  // up_sign=-1 => world up is -y
        right = normalize(cross(forward, world_up));
        down = cross(forward, right);
    }

    Mat4 view() const {
        V3 r, d, f;
        basis(r, d, f);
        const V3 e = eye();
        Mat4 v{};
        // rows of R go into column-major memory: m[col*4+row] = R[row][col]
        const V3 rows[3] = {r, d, f};
        for (int row = 0; row < 3; ++row) {
            const float* rp = &rows[row].x;
            for (int col = 0; col < 3; ++col) v.m[col * 4 + row] = rp[col];
        }
        v.m[12 + 0] = -dot(r, e);
        v.m[12 + 1] = -dot(d, e);
        v.m[12 + 2] = -dot(f, e);
        v.m[15] = 1.0f;
        return v;
    }

    Mat4 proj(float aspect) const {
        const float tan_y = std::tan(fov_y * 0.5f);
        const float tan_x = tan_y * aspect;
        Mat4 p{};
        p.m[0] = 1.0f / tan_x;
        p.m[5] = 1.0f / tan_y;
        p.m[10] = zfar / (zfar - znear);
        p.m[11] = 1.0f;
        p.m[14] = -(zfar * znear) / (zfar - znear);
        return p;
    }

    Mat4 view_proj(float aspect) const { return mat4_mul(proj(aspect), view()); }
    float tan_fov_y() const { return std::tan(fov_y * 0.5f); }
    float tan_fov_x(float aspect) const { return tan_fov_y() * aspect; }
};

// Projects a world point with the full view-proj matrix; returns false if behind
// the camera. Outputs NDC x,y in [-1,1] (y down) and the camera-space depth.
inline bool project_point(const Mat4& view, const Mat4& view_proj, V3 p, float& ndc_x,
                          float& ndc_y, float& depth) {
    const float* m = view_proj.m;
    const float w = m[3] * p.x + m[7] * p.y + m[11] * p.z + m[15];
    if (w <= 1e-6f) return false;
    ndc_x = (m[0] * p.x + m[4] * p.y + m[8] * p.z + m[12]) / w;
    ndc_y = (m[1] * p.x + m[5] * p.y + m[9] * p.z + m[13]) / w;
    const float* v = view.m;
    depth = v[2] * p.x + v[6] * p.y + v[10] * p.z + v[14];
    return depth > 0.0f;
}

}  // namespace h3d
