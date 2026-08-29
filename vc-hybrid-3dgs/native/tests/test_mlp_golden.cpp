// Validates the fused-MLP math (mlp_math.h — the exact code the CUDA kernel and
// the WGSL port mirror) against PyTorch outputs computed from the same f16
// weight blob. Golden format: docs/data-schema.md (weights embedded).

#include "test_common.h"

#include "../src/half_decode.h"
#include "../src/mlp_math.h"

using namespace h3d;

int main(int argc, char** argv) {
    const std::string path = argc > 1 ? argv[1] : "goldens/mlp_golden.bin";
    const std::vector<uint8_t> blob = read_file_or_skip(path);
    BinReader r(blob);

    const uint32_t batch = r.scalar<uint32_t>();
    const uint32_t in_dim = r.scalar<uint32_t>();
    const uint32_t out_dim = r.scalar<uint32_t>();
    const uint32_t param_count = r.scalar<uint32_t>();
    CHECK(in_dim == (uint32_t)kMlpIn);
    CHECK(out_dim == (uint32_t)kMlpOut);
    CHECK(param_count == (uint32_t)kMlpParamCount);

    const std::vector<uint8_t> w_half = r.array<uint8_t>((size_t)param_count * 2);
    const std::vector<float> w = decode_half_blob(w_half.data(), param_count);
    const std::vector<float> feats = r.array<float>((size_t)batch * in_dim);
    const std::vector<float> want = r.array<float>((size_t)batch * out_dim);

    double max_err = 0.0;
    for (uint32_t b = 0; b < batch; ++b) {
        float out[kMlpOut];
        mlp_forward(w.data(), feats.data() + (size_t)b * in_dim, out);
        for (uint32_t o = 0; o < out_dim; ++o) {
            const float expected = want[(size_t)b * out_dim + o];
            max_err = std::max(max_err, (double)std::fabs(out[o] - expected));
            CHECK_NEAR(out[o], expected, 2e-3);
        }
    }

    // Also sanity-check the residual squashing stays within the spec clamps.
    for (uint32_t b = 0; b < batch; ++b) {
        float out[kMlpOut];
        mlp_forward(w.data(), feats.data() + (size_t)b * in_dim, out);
        const Residual res = squash_outputs(out);
        CHECK(std::fabs(res.d_mu.x) <= kClampDMu + 1e-6f);
        CHECK(std::fabs(res.d_log_scale.z) <= kClampDLogScale + 1e-6f);
        CHECK(std::fabs(res.d_quat.y) <= kClampDQuat + 1e-6f);
        CHECK(std::fabs(res.d_sh_dc.x) <= kClampDShDc + 1e-6f);
    }

    std::printf("mlp golden ok: batch %u, max |err| = %.2e\n", batch, max_err);
    return 0;
}
