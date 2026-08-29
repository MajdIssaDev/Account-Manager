#include "scene_io.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <fstream>
#include <map>
#include <sstream>
#include <stdexcept>

namespace h3d {

static constexpr float kShC0 = 0.28209479177387814f;

HostScene load_scene(const std::string& path) {
    if (path.size() >= 4 && path.substr(path.size() - 4) == ".ply") return load_ply(path);
    if (path.size() >= 6 && path.substr(path.size() - 6) == ".splat") return load_splat(path);
    throw std::runtime_error("unsupported scene extension (want .ply or .splat): " + path);
}

HostScene load_ply(const std::string& path) {
    std::ifstream f(path, std::ios::binary);
    if (!f) throw std::runtime_error("cannot open " + path);

    std::string line;
    int n = 0;
    std::vector<std::string> props;
    bool binary_le = false;
    while (std::getline(f, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        std::istringstream ss(line);
        std::string tok;
        ss >> tok;
        if (tok == "format") {
            std::string fmt;
            ss >> fmt;
            binary_le = (fmt == "binary_little_endian");
        } else if (tok == "element") {
            std::string what;
            ss >> what >> n;
            if (what != "vertex") throw std::runtime_error("unexpected ply element: " + what);
        } else if (tok == "property") {
            std::string type, name;
            ss >> type >> name;
            if (type != "float") throw std::runtime_error("non-float ply property: " + name);
            props.push_back(name);
        } else if (tok == "end_header") {
            break;
        }
    }
    if (!binary_le || n <= 0 || props.empty())
        throw std::runtime_error("not a binary_little_endian 3DGS ply: " + path);

    const size_t stride = props.size();
    std::vector<float> data((size_t)n * stride);
    f.read(reinterpret_cast<char*>(data.data()), (std::streamsize)(data.size() * sizeof(float)));
    if (!f) throw std::runtime_error("truncated ply payload: " + path);

    std::map<std::string, size_t> idx;
    for (size_t i = 0; i < props.size(); ++i) idx[props[i]] = i;
    auto need = [&](const std::string& name) {
        auto it = idx.find(name);
        if (it == idx.end()) throw std::runtime_error("ply missing property " + name);
        return it->second;
    };

    int n_rest = 0;
    while (idx.count("f_rest_" + std::to_string(n_rest))) ++n_rest;
    const int m_rest = n_rest / 3;  // coefficients beyond DC, per channel
    int degree = 0, m = 1;
    if (m_rest == 15) degree = 3, m = 16;
    else if (m_rest == 8) degree = 2, m = 9;
    else if (m_rest == 3) degree = 1, m = 4;
    else if (m_rest != 0) throw std::runtime_error("unsupported f_rest count in ply");

    HostScene s;
    s.n = n;
    s.sh_degree = degree;
    s.sh_coeffs = m;
    s.pos.resize((size_t)n * 3);
    s.log_scale.resize((size_t)n * 3);
    s.rot.resize((size_t)n * 4);
    s.opacity.resize(n);
    s.sh.resize((size_t)n * m * 3);

    const size_t ix = need("x"), iy = need("y"), iz = need("z");
    const size_t is0 = need("scale_0"), is1 = need("scale_1"), is2 = need("scale_2");
    const size_t ir0 = need("rot_0"), ir1 = need("rot_1"), ir2 = need("rot_2"), ir3 = need("rot_3");
    const size_t iop = need("opacity");
    const size_t idc0 = need("f_dc_0"), idc1 = need("f_dc_1"), idc2 = need("f_dc_2");
    const size_t irest = m_rest > 0 ? need("f_rest_0") : 0;

    for (int i = 0; i < n; ++i) {
        const float* row = data.data() + (size_t)i * stride;
        s.pos[i * 3 + 0] = row[ix];
        s.pos[i * 3 + 1] = row[iy];
        s.pos[i * 3 + 2] = row[iz];
        s.log_scale[i * 3 + 0] = row[is0];
        s.log_scale[i * 3 + 1] = row[is1];
        s.log_scale[i * 3 + 2] = row[is2];
        float q[4] = {row[ir0], row[ir1], row[ir2], row[ir3]};
        const float qn = std::sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
        const float inv = qn > 1e-8f ? 1.0f / qn : 1.0f;
        for (int k = 0; k < 4; ++k) s.rot[i * 4 + k] = q[k] * inv;
        s.opacity[i] = 1.0f / (1.0f + std::exp(-row[iop]));
        float* sh = s.sh.data() + (size_t)i * m * 3;
        sh[0] = row[idc0];
        sh[1] = row[idc1];
        sh[2] = row[idc2];
        // f_rest layout is channel-major: [3, m_rest] flattened.
        for (int coeff = 1; coeff < m; ++coeff)
            for (int ch = 0; ch < 3; ++ch)
                sh[coeff * 3 + ch] = row[irest + (size_t)ch * m_rest + (coeff - 1)];
    }
    return s;
}

HostScene load_splat(const std::string& path) {
    std::ifstream f(path, std::ios::binary | std::ios::ate);
    if (!f) throw std::runtime_error("cannot open " + path);
    const std::streamsize bytes = f.tellg();
    if (bytes <= 0 || bytes % 32 != 0) throw std::runtime_error("bad .splat size: " + path);
    f.seekg(0);
    const int n = (int)(bytes / 32);
    std::vector<uint8_t> raw((size_t)bytes);
    f.read(reinterpret_cast<char*>(raw.data()), bytes);

    HostScene s;
    s.n = n;
    s.sh_degree = 0;
    s.sh_coeffs = 1;
    s.pos.resize((size_t)n * 3);
    s.log_scale.resize((size_t)n * 3);
    s.rot.resize((size_t)n * 4);
    s.opacity.resize(n);
    s.sh.resize((size_t)n * 3);

    for (int i = 0; i < n; ++i) {
        const uint8_t* rec = raw.data() + (size_t)i * 32;
        float pos[3], scale[3];
        std::memcpy(pos, rec, 12);
        std::memcpy(scale, rec + 12, 12);
        for (int k = 0; k < 3; ++k) {
            s.pos[i * 3 + k] = pos[k];
            s.log_scale[i * 3 + k] = std::log(std::max(scale[k], 1e-8f));
        }
        const uint8_t* rgba = rec + 24;
        for (int k = 0; k < 3; ++k)
            s.sh[i * 3 + k] = (rgba[k] / 255.0f - 0.5f) / kShC0;
        s.opacity[i] = rgba[3] / 255.0f;
        const uint8_t* q8 = rec + 28;
        float q[4];
        for (int k = 0; k < 4; ++k) q[k] = ((float)q8[k] - 128.0f) / 128.0f;
        const float qn = std::sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
        const float inv = qn > 1e-8f ? 1.0f / qn : 1.0f;
        for (int k = 0; k < 4; ++k) s.rot[i * 4 + k] = q[k] * inv;
    }
    return s;
}

HostScene make_synthetic_scene(int n, uint32_t seed) {
    // xorshift32 so C++ and Python (ml/hybrid3dgs/sim_ref.py) generate the exact
    // same scene for golden tests.
    uint32_t st = seed ? seed : 1u;
    auto rnd = [&]() {
        st ^= st << 13;
        st ^= st >> 17;
        st ^= st << 5;
        return (float)(st & 0x00FFFFFFu) / (float)0x01000000u;  // [0,1)
    };

    HostScene s;
    s.n = n;
    s.sh_degree = 0;
    s.sh_coeffs = 1;
    s.pos.resize((size_t)n * 3);
    s.log_scale.resize((size_t)n * 3);
    s.rot.resize((size_t)n * 4);
    s.opacity.resize(n);
    s.sh.resize((size_t)n * 3);

    for (int i = 0; i < n; ++i) {
        // ball of radius 0.5 centered at origin (rejection-free spherical sampling)
        const float u = 2.0f * rnd() - 1.0f;
        const float phi = 6.2831853f * rnd();
        const float rad = 0.5f * std::cbrt(rnd());
        const float sq = std::sqrt(std::max(0.0f, 1.0f - u * u));
        s.pos[i * 3 + 0] = rad * sq * std::cos(phi);
        s.pos[i * 3 + 1] = rad * sq * std::sin(phi);
        s.pos[i * 3 + 2] = rad * u;
        for (int k = 0; k < 3; ++k)
            s.log_scale[i * 3 + k] = std::log(0.02f + 0.02f * rnd());
        float q[4] = {1.0f + rnd(), rnd(), rnd(), rnd()};
        const float qn = std::sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
        for (int k = 0; k < 4; ++k) s.rot[i * 4 + k] = q[k] / qn;
        s.opacity[i] = 0.6f + 0.4f * rnd();
        for (int k = 0; k < 3; ++k)
            s.sh[i * 3 + k] = (0.2f + 0.6f * rnd() - 0.5f) / kShC0;
    }
    return s;
}

}  // namespace h3d
