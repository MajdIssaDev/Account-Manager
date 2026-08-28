// Replays the scripted golden rollout with the shared sim_math.h on the CPU and
// compares the final state to the PyTorch reference (ml/hybrid3dgs/goldens.py).
// Golden format: docs/data-schema.md.

#include "test_common.h"

#include "../src/sim_math.h"

using namespace h3d;

int main(int argc, char** argv) {
    const std::string path = argc > 1 ? argv[1] : "goldens/physics_golden.bin";
    const std::vector<uint8_t> blob = read_file_or_skip(path);
    BinReader r(blob);

    const uint32_t n = r.scalar<uint32_t>();
    const uint32_t steps = r.scalar<uint32_t>();
    SimParams p{};
    {
        const std::vector<float> pb = r.array<float>(16);
        std::memcpy(&p, pb.data(), sizeof(p));
    }
    std::vector<float> pos = r.array<float>((size_t)n * 3);
    std::vector<float> log_scale = r.array<float>((size_t)n * 3);
    const std::vector<float> rot0 = r.array<float>((size_t)n * 4);
    const std::vector<float> pos0 = pos;
    const std::vector<float> log_scale0 = log_scale;
    const std::vector<float> collider = r.array<float>((size_t)steps * 7);  // c[3], r, cv[3]
    const std::vector<float> want_pos = r.array<float>((size_t)n * 3);
    const std::vector<float> want_vel = r.array<float>((size_t)n * 3);
    const std::vector<float> want_ls = r.array<float>((size_t)n * 3);
    const std::vector<uint32_t> want_state = r.array<uint32_t>(n);

    std::vector<float> vel((size_t)n * 3, 0.0f);
    std::vector<uint32_t> state(n, 0u);

    const unsigned substeps_per_frame = (unsigned)p.substeps;
    for (uint32_t s = 0; s < steps; ++s) {
        const float* cb = collider.data() + (size_t)s * 7;
        const V3 c{cb[0], cb[1], cb[2]};
        const float cr = cb[3];
        const V3 cv{cb[4], cb[5], cb[6]};
        const unsigned frame = s / substeps_per_frame;
        for (uint32_t i = 0; i < n; ++i) {
            V3 x{pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]};
            V3 v{vel[i * 3], vel[i * 3 + 1], vel[i * 3 + 2]};
            V3 ls{log_scale[i * 3], log_scale[i * 3 + 1], log_scale[i * 3 + 2]};
            const V3 x0{pos0[i * 3], pos0[i * 3 + 1], pos0[i * 3 + 2]};
            const V3 ls0{log_scale0[i * 3], log_scale0[i * 3 + 1], log_scale0[i * 3 + 2]};
            const V4 q{rot0[i * 4], rot0[i * 4 + 1], rot0[i * 4 + 2], rot0[i * 4 + 3]};
            physics_substep(x, v, ls, state[i], x0, ls0, q, c, cr, cv, p, frame);
            pos[i * 3] = x.x;
            pos[i * 3 + 1] = x.y;
            pos[i * 3 + 2] = x.z;
            vel[i * 3] = v.x;
            vel[i * 3 + 1] = v.y;
            vel[i * 3 + 2] = v.z;
            log_scale[i * 3] = ls.x;
            log_scale[i * 3 + 1] = ls.y;
            log_scale[i * 3 + 2] = ls.z;
        }
    }

    double max_err = 0.0;
    for (size_t k = 0; k < (size_t)n * 3; ++k) {
        max_err = std::max(max_err, (double)std::fabs(pos[k] - want_pos[k]));
        CHECK_NEAR(pos[k], want_pos[k], 5e-4);
        CHECK_NEAR(vel[k], want_vel[k], 5e-3);
        CHECK_NEAR(log_scale[k], want_ls[k], 5e-4);
    }
    for (uint32_t i = 0; i < n; ++i) CHECK(state[i] == want_state[i]);

    std::printf("physics golden ok: %u splats, %u substeps, max |pos err| = %.2e\n", n, steps,
                max_err);
    return 0;
}
