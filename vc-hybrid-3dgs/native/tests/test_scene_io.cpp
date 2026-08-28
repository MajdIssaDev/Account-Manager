// Round-trip tests for the scene loaders (no golden files needed).

#include "test_common.h"

#include "../src/scene_io.h"

#include <cstdio>

using namespace h3d;

static void write_synthetic_splat(const HostScene& s, const std::string& path) {
    std::ofstream f(path, std::ios::binary);
    const float kShC0 = 0.28209479177387814f;
    for (int i = 0; i < s.n; ++i) {
        float rec_f[6];
        for (int k = 0; k < 3; ++k) rec_f[k] = s.pos[i * 3 + k];
        for (int k = 0; k < 3; ++k) rec_f[3 + k] = std::exp(s.log_scale[i * 3 + k]);
        uint8_t rgba[4], quat[4];
        for (int k = 0; k < 3; ++k) {
            float v = (s.sh[i * 3 + k] * kShC0 + 0.5f) * 255.0f;
            rgba[k] = (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
        }
        rgba[3] = (uint8_t)(s.opacity[i] * 255.0f);
        for (int k = 0; k < 4; ++k) {
            float v = s.rot[i * 4 + k] * 128.0f + 128.0f;
            quat[k] = (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
        }
        f.write(reinterpret_cast<const char*>(rec_f), 24);
        f.write(reinterpret_cast<const char*>(rgba), 4);
        f.write(reinterpret_cast<const char*>(quat), 4);
    }
}

static void write_synthetic_ply(const HostScene& s, const std::string& path) {
    std::ofstream f(path, std::ios::binary);
    f << "ply\nformat binary_little_endian 1.0\n";
    f << "element vertex " << s.n << "\n";
    const char* names[] = {"x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity",
                           "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"};
    for (const char* nm : names) f << "property float " << nm << "\n";
    f << "end_header\n";
    for (int i = 0; i < s.n; ++i) {
        // inverse-sigmoid the linear opacity so the loader's sigmoid restores it
        const float op = s.opacity[i];
        const float logit = std::log(op / (1.0f - op));
        float row[14] = {s.pos[i * 3], s.pos[i * 3 + 1], s.pos[i * 3 + 2],
                         s.sh[i * 3], s.sh[i * 3 + 1], s.sh[i * 3 + 2],
                         logit,
                         s.log_scale[i * 3], s.log_scale[i * 3 + 1], s.log_scale[i * 3 + 2],
                         s.rot[i * 4], s.rot[i * 4 + 1], s.rot[i * 4 + 2], s.rot[i * 4 + 3]};
        f.write(reinterpret_cast<const char*>(row), sizeof(row));
    }
}

int main() {
    const HostScene ref = make_synthetic_scene(512, 7);
    CHECK(ref.n == 512);
    CHECK(ref.sh_coeffs == 1);

    // .splat round trip (quantized: expect ~1/255 tolerances on color/opacity/rot)
    write_synthetic_splat(ref, "roundtrip.splat");
    const HostScene sp = load_splat("roundtrip.splat");
    CHECK(sp.n == ref.n);
    for (int i = 0; i < ref.n; ++i) {
        for (int k = 0; k < 3; ++k) {
            CHECK_NEAR(sp.pos[i * 3 + k], ref.pos[i * 3 + k], 1e-6);
            CHECK_NEAR(sp.log_scale[i * 3 + k], ref.log_scale[i * 3 + k], 1e-5);
            CHECK_NEAR(sp.sh[i * 3 + k], ref.sh[i * 3 + k], 2.0 / 255.0 / 0.2821);
        }
        CHECK_NEAR(sp.opacity[i], ref.opacity[i], 2.0 / 255.0);
        for (int k = 0; k < 4; ++k)
            CHECK_NEAR(sp.rot[i * 4 + k], ref.rot[i * 4 + k], 2.0 / 128.0);
    }

    // .ply round trip (float: tight tolerances)
    write_synthetic_ply(ref, "roundtrip.ply");
    const HostScene pl = load_ply("roundtrip.ply");
    CHECK(pl.n == ref.n);
    CHECK(pl.sh_degree == 0);
    for (int i = 0; i < ref.n; ++i) {
        for (int k = 0; k < 3; ++k) {
            CHECK_NEAR(pl.pos[i * 3 + k], ref.pos[i * 3 + k], 1e-6);
            CHECK_NEAR(pl.log_scale[i * 3 + k], ref.log_scale[i * 3 + k], 1e-6);
            CHECK_NEAR(pl.sh[i * 3 + k], ref.sh[i * 3 + k], 1e-6);
        }
        CHECK_NEAR(pl.opacity[i], ref.opacity[i], 1e-5);
        for (int k = 0; k < 4; ++k)
            CHECK_NEAR(pl.rot[i * 4 + k], ref.rot[i * 4 + k], 1e-6);
    }

    std::remove("roundtrip.splat");
    std::remove("roundtrip.ply");
    std::printf("scene_io ok\n");
    return 0;
}
