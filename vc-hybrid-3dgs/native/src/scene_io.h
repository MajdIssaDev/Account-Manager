#pragma once

// Loaders for pre-trained 3DGS scenes:
//  - .ply  : INRIA training output (binary_little_endian, full SH up to degree 3)
//  - .splat: antimatter15 packed format (32 B/splat, SH degree 0)
// Both produce the same SoA host scene; opacity is linear [0,1], scales are stored
// as log-scales, quaternions are (w,x,y,z) normalized.

#include <cstdint>
#include <string>
#include <vector>

namespace h3d {

struct HostScene {
    int n = 0;
    int sh_degree = 0;   // 0..3
    int sh_coeffs = 1;   // M = (sh_degree+1)^2
    std::vector<float> pos;        // [N,3]
    std::vector<float> log_scale;  // [N,3]
    std::vector<float> rot;        // [N,4] (w,x,y,z)
    std::vector<float> opacity;    // [N]
    std::vector<float> sh;         // [N, M, 3]
};

// Throws std::runtime_error on malformed input.
HostScene load_scene(const std::string& path);
HostScene load_ply(const std::string& path);
HostScene load_splat(const std::string& path);

// Deterministic synthetic test scene (a soft blob of splats), used by unit tests
// and as a fallback when no scene file is given.
HostScene make_synthetic_scene(int n, uint32_t seed);

}  // namespace h3d
