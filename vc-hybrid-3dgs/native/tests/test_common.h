#pragma once

// Tiny test harness: CHECK macros + binary golden-file reader.
// Tests exit 0 on pass, 1 on failure, 77 when a golden file is missing
// (registered as the CTest skip return code).

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <string>
#include <vector>

#define CHECK(cond)                                                              \
    do {                                                                         \
        if (!(cond)) {                                                           \
            std::fprintf(stderr, "CHECK failed at %s:%d: %s\n", __FILE__,        \
                         __LINE__, #cond);                                       \
            std::exit(1);                                                        \
        }                                                                        \
    } while (0)

#define CHECK_NEAR(a, b, tol)                                                    \
    do {                                                                         \
        const double a__ = (a), b__ = (b), t__ = (tol);                          \
        if (!(std::fabs(a__ - b__) <= t__)) {                                    \
            std::fprintf(stderr,                                                 \
                         "CHECK_NEAR failed at %s:%d: %s=%g vs %s=%g (tol %g)\n",\
                         __FILE__, __LINE__, #a, a__, #b, b__, t__);             \
            std::exit(1);                                                        \
        }                                                                        \
    } while (0)

inline std::vector<uint8_t> read_file_or_skip(const std::string& path) {
    std::ifstream f(path, std::ios::binary | std::ios::ate);
    if (!f) {
        std::fprintf(stderr, "golden file missing (%s) — skipping\n", path.c_str());
        std::exit(77);
    }
    const std::streamsize n = f.tellg();
    f.seekg(0);
    std::vector<uint8_t> data((size_t)n);
    f.read(reinterpret_cast<char*>(data.data()), n);
    return data;
}

struct BinReader {
    const uint8_t* p;
    const uint8_t* end;
    explicit BinReader(const std::vector<uint8_t>& d) : p(d.data()), end(d.data() + d.size()) {}
    template <typename T>
    T scalar() {
        T v;
        CHECK(p + sizeof(T) <= end);
        std::memcpy(&v, p, sizeof(T));
        p += sizeof(T);
        return v;
    }
    template <typename T>
    std::vector<T> array(size_t count) {
        std::vector<T> v(count);
        CHECK(p + count * sizeof(T) <= end);
        std::memcpy(v.data(), p, count * sizeof(T));
        p += count * sizeof(T);
        return v;
    }
};
