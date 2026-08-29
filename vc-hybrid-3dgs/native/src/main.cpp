// Hybrid Deformable 3DGS — native viewer.
//
// Frame loop (docs/design.md):
//   input -> physics substeps (CUDA) -> build render buffers -> gather affected
//   -> fused MLP residual (CUDA) -> INRIA rasterizer forward -> CUDA->GL present
//   -> ImGui overlay (timings, VRAM, counts, collider ring).
//
// Usage: hybrid3dgs_viewer [scene.ply|scene.splat] [--weights DIR] [--synthetic N]
//                          [--width W] [--height H] [--bench]

#include "camera.h"
#include "gl_present.h"
#include "half_decode.h"
#include "mlp_math.h"
#include "scene_io.h"
#include "sim_params.h"

#include "../cuda/gpu_scene.h"
#include "../cuda/rasterizer_bridge.h"

#include <GLFW/glfw3.h>
#include <cuda_runtime.h>
#include <imgui.h>
#include <imgui_impl_glfw.h>
#include <imgui_impl_opengl3.h>

#include <cmath>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <stdexcept>
#include <string>
#include <vector>

using namespace h3d;

namespace {

enum class Mode { Static = 0, Physics = 1, Hybrid = 2 };
const char* kModeNames[] = {"Static", "Physics", "Hybrid"};

struct StageTimers {
    cudaEvent_t ev[6];  // frame start, after physics, gather, mlp, raster, present
    float ema[5] = {0, 0, 0, 0, 0};
    void init() {
        for (auto& e : ev) cudaEventCreate(&e);
    }
    void update() {
        for (int i = 0; i < 5; ++i) {
            float ms = 0.0f;
            cudaEventElapsedTime(&ms, ev[i], ev[i + 1]);
            ema[i] = ema[i] == 0.0f ? ms : ema[i] * 0.95f + ms * 0.05f;
        }
    }
};

struct App {
    GLFWwindow* window = nullptr;
    OrbitCamera camera;
    GpuScene scene;
    RasterizerBridge rasterizer;
    GlPresenter presenter;
    StageTimers timers;

    SimParams params = default_sim_params();
    Collider collider{};
    Mode mode = Mode::Hybrid;
    bool white_background = false;
    uint32_t frame = 0;
    int affected = 0;

    // input state
    double last_x = 0.0, last_y = 0.0;
    bool orbiting = false, panning = false, dragging_collider = false;
    float collider_prev[3] = {0, 0, 0};
};

App* g_app = nullptr;

std::vector<float> load_weights_blob(const std::string& dir) {
    std::ifstream f(dir + "/weights.bin", std::ios::binary | std::ios::ate);
    if (!f) return {};
    const std::streamsize bytes = f.tellg();
    if (bytes != (std::streamsize)kMlpParamCount * 2) {
        std::fprintf(stderr, "[warn] %s/weights.bin has %lld bytes, expected %d — ignoring\n",
                     dir.c_str(), (long long)bytes, kMlpParamCount * 2);
        return {};
    }
    f.seekg(0);
    std::vector<uint8_t> raw((size_t)bytes);
    f.read(reinterpret_cast<char*>(raw.data()), bytes);
    return decode_half_blob(raw.data(), kMlpParamCount);
}

void scene_bounds(const HostScene& s, V3& lo, V3& hi) {
    lo = v3(1e30f, 1e30f, 1e30f);
    hi = v3(-1e30f, -1e30f, -1e30f);
    for (int i = 0; i < s.n; ++i) {
        lo.x = std::min(lo.x, s.pos[i * 3 + 0]);
        lo.y = std::min(lo.y, s.pos[i * 3 + 1]);
        lo.z = std::min(lo.z, s.pos[i * 3 + 2]);
        hi.x = std::max(hi.x, s.pos[i * 3 + 0]);
        hi.y = std::max(hi.y, s.pos[i * 3 + 1]);
        hi.z = std::max(hi.z, s.pos[i * 3 + 2]);
    }
}

void mouse_button_callback(GLFWwindow* w, int button, int action, int) {
    if (ImGui::GetIO().WantCaptureMouse) return;
    App& a = *g_app;
    glfwGetCursorPos(w, &a.last_x, &a.last_y);
    const bool down = action == GLFW_PRESS;
    if (button == GLFW_MOUSE_BUTTON_LEFT) a.orbiting = down;
    if (button == GLFW_MOUSE_BUTTON_MIDDLE) a.panning = down;
    if (button == GLFW_MOUSE_BUTTON_RIGHT) a.dragging_collider = down;
}

void cursor_callback(GLFWwindow*, double x, double y) {
    App& a = *g_app;
    const float dx = (float)(x - a.last_x), dy = (float)(y - a.last_y);
    a.last_x = x;
    a.last_y = y;
    if (ImGui::GetIO().WantCaptureMouse) return;

    if (a.orbiting) {
        a.camera.yaw -= dx * 0.005f;
        a.camera.pitch = clampf(a.camera.pitch + dy * 0.005f, -1.5f, 1.5f);
    }
    if (a.panning || a.dragging_collider) {
        int fbw, fbh;
        glfwGetFramebufferSize(a.window, &fbw, &fbh);
        const float aspect = (float)fbw / (float)fbh;
        V3 right, downv, fwd;
        a.camera.basis(right, downv, fwd);
        if (a.panning) {
            const float k = 2.0f * a.camera.distance * a.camera.tan_fov_y() / (float)fbh;
            a.camera.target = a.camera.target - right * (dx * k) - downv * (dy * k);
        }
        if (a.dragging_collider) {
            const V3 c{a.collider.center[0], a.collider.center[1], a.collider.center[2]};
            const Mat4 view = a.camera.view();
            const float* v = view.m;
            const float depth = v[2] * c.x + v[6] * c.y + v[10] * c.z + v[14];
            const float k = 2.0f * std::max(depth, 0.05f) * a.camera.tan_fov_y() / (float)fbh;
            (void)aspect;
            a.collider.center[0] += right.x * dx * k + downv.x * dy * k;
            a.collider.center[1] += right.y * dx * k + downv.y * dy * k;
            a.collider.center[2] += right.z * dx * k + downv.z * dy * k;
        }
    }
}

void scroll_callback(GLFWwindow*, double, double dy) {
    if (ImGui::GetIO().WantCaptureMouse) return;
    App& a = *g_app;
    if (a.dragging_collider) {
        V3 right, downv, fwd;
        a.camera.basis(right, downv, fwd);
        const float step = 0.05f * a.camera.distance * (float)dy;
        a.collider.center[0] += fwd.x * step;
        a.collider.center[1] += fwd.y * step;
        a.collider.center[2] += fwd.z * step;
    } else {
        a.camera.distance = clampf(a.camera.distance * (1.0f - 0.1f * (float)dy), 0.05f, 100.0f);
    }
}

void key_callback(GLFWwindow* w, int key, int, int action, int) {
    if (action != GLFW_PRESS) return;
    App& a = *g_app;
    if (key == GLFW_KEY_SPACE) a.mode = (Mode)(((int)a.mode + 1) % 3);
    if (key == GLFW_KEY_R) a.scene.reset();
    if (key == GLFW_KEY_B) a.white_background = !a.white_background;
    if (key == GLFW_KEY_ESCAPE) glfwSetWindowShouldClose(w, GLFW_TRUE);
}

void run_frame(App& a, float frame_dt, bool bench) {
    int fbw, fbh;
    glfwGetFramebufferSize(a.window, &fbw, &fbh);
    if (fbw == 0 || fbh == 0) return;
    a.presenter.resize(fbw, fbh);
    const float aspect = (float)fbw / (float)fbh;

    // collider velocity from UI motion
    a.collider.velocity[0] = (a.collider.center[0] - a.collider_prev[0]) / frame_dt;
    a.collider.velocity[1] = (a.collider.center[1] - a.collider_prev[1]) / frame_dt;
    a.collider.velocity[2] = (a.collider.center[2] - a.collider_prev[2]) / frame_dt;
    std::memcpy(a.collider_prev, a.collider.center, sizeof(a.collider_prev));

    cudaEventRecord(a.timers.ev[0]);
    if (a.mode != Mode::Static) {
        const int substeps = (int)a.params.substeps;
        for (int s = 0; s < substeps; ++s)
            launch_physics_step(a.scene, a.collider, a.params, a.frame);
    }
    cudaEventRecord(a.timers.ev[1]);
    launch_build_render(a.scene);
    if (a.mode != Mode::Static) launch_gather(a.scene, a.collider, a.params);
    cudaEventRecord(a.timers.ev[2]);
    if (a.mode == Mode::Hybrid) launch_mlp_apply(a.scene, a.collider, a.params, a.frame);
    cudaEventRecord(a.timers.ev[3]);

    CameraGpu cam{};
    const Mat4 view = a.camera.view();
    const Mat4 vp = a.camera.view_proj(aspect);
    std::memcpy(cam.view, view.m, sizeof(cam.view));
    std::memcpy(cam.view_proj, vp.m, sizeof(cam.view_proj));
    const V3 eye = a.camera.eye();
    cam.cam_pos[0] = eye.x;
    cam.cam_pos[1] = eye.y;
    cam.cam_pos[2] = eye.z;
    cam.tan_fovx = a.camera.tan_fov_x(aspect);
    cam.tan_fovy = a.camera.tan_fov_y();

    const float* image = a.rasterizer.render(a.scene, cam, fbw, fbh, a.white_background);
    cudaEventRecord(a.timers.ev[4]);

    uint8_t* rgba = a.presenter.map_for_cuda();
    launch_chw_to_rgba(image, rgba, fbw, fbh);
    cudaEventRecord(a.timers.ev[5]);
    cudaEventSynchronize(a.timers.ev[5]);
    a.timers.update();
    a.presenter.present();

    if (a.mode != Mode::Static) a.affected = a.scene.affected_host();

    // ---- overlay ----
    ImGui_ImplOpenGL3_NewFrame();
    ImGui_ImplGlfw_NewFrame();
    ImGui::NewFrame();

    // collider ring
    {
        float nx, ny, depth;
        const V3 c{a.collider.center[0], a.collider.center[1], a.collider.center[2]};
        if (project_point(view, vp, c, nx, ny, depth)) {
            const float px = (nx * 0.5f + 0.5f) * fbw;
            const float py = (ny * 0.5f + 0.5f) * fbh;
            const float pr = a.collider.radius * (0.5f * fbh / cam.tan_fovy) / depth;
            ImDrawList* dl = ImGui::GetBackgroundDrawList();
            dl->AddCircle(ImVec2(px, py), pr, IM_COL32(255, 200, 60, 220), 48, 2.5f);
            dl->AddCircleFilled(ImVec2(px, py), 3.0f, IM_COL32(255, 200, 60, 220));
        }
    }

    if (!bench) {
        ImGui::SetNextWindowPos(ImVec2(10, 10), ImGuiCond_FirstUseEver);
        ImGui::Begin("Hybrid 3DGS", nullptr, ImGuiWindowFlags_AlwaysAutoResize);
        ImGui::Text("%.1f fps  (%.2f ms)", ImGui::GetIO().Framerate,
                    1000.0f / ImGui::GetIO().Framerate);
        size_t free_b = 0, total_b = 0;
        cudaMemGetInfo(&free_b, &total_b);
        ImGui::Text("VRAM %zu / %zu MB", (total_b - free_b) >> 20, total_b >> 20);
        ImGui::Text("splats %d   affected %d", a.scene.n, a.affected);
        ImGui::Separator();
        ImGui::Text("physics %.2f  gather %.2f  ml %.2f", a.timers.ema[0], a.timers.ema[1],
                    a.timers.ema[2]);
        ImGui::Text("raster  %.2f  present %.2f", a.timers.ema[3], a.timers.ema[4]);
        ImGui::Separator();
        int mode = (int)a.mode;
        ImGui::Combo("mode (Space)", &mode, kModeNames, 3);
        a.mode = (Mode)mode;
        if (!a.scene.has_weights && a.mode == Mode::Hybrid)
            ImGui::TextColored(ImVec4(1, 0.5f, 0.3f, 1), "no weights loaded -> physics only");
        ImGui::SliderFloat("gravity", &a.params.gravity_y, -10.0f, 10.0f);
        ImGui::SliderFloat("spring", &a.params.k_spring, 0.0f, 120.0f);
        ImGui::SliderFloat("collider r", &a.collider.radius, 0.02f, 1.0f);
        bool yup = a.camera.up_sign > 0.0f;
        if (ImGui::Checkbox("world y-up", &yup)) a.camera.up_sign = yup ? 1.0f : -1.0f;
        ImGui::Checkbox("white bg (B)", &a.white_background);
        if (ImGui::Button("reset scene (R)")) a.scene.reset();
        ImGui::TextDisabled("LMB orbit  MMB pan  RMB drag collider (+wheel depth)");
        ImGui::End();
    }

    ImGui::Render();
    ImGui_ImplOpenGL3_RenderDrawData(ImGui::GetDrawData());
    a.frame++;
}

int run_bench(App& a) {
    // Deterministic collider orbit through the scene; fixed camera.
    const int warmup = 30, measure = 300;
    const V3 base{a.collider.center[0], a.collider.center[1], a.collider.center[2]};
    double sums[5] = {0, 0, 0, 0, 0};
    double frame_sum = 0.0;
    for (int f = 0; f < warmup + measure && !glfwWindowShouldClose(a.window); ++f) {
        glfwPollEvents();
        const float t = (float)f / 60.0f;
        a.collider.center[0] = base.x + 0.6f * std::sin(1.7f * t);
        a.collider.center[1] = base.y + 0.25f * std::sin(2.3f * t);
        a.collider.center[2] = base.z + 0.6f * std::cos(1.7f * t);
        const double t0 = glfwGetTime();
        run_frame(a, 1.0f / 60.0f, /*bench=*/true);
        glfwSwapBuffers(a.window);
        if (f >= warmup) {
            for (int i = 0; i < 5; ++i) sums[i] += a.timers.ema[i];
            frame_sum += (glfwGetTime() - t0) * 1000.0;
        }
    }
    std::printf("mode,n_splats,affected,physics_ms,gather_ms,ml_ms,raster_ms,present_ms,frame_ms\n");
    std::printf("%s,%d,%d,%.3f,%.3f,%.3f,%.3f,%.3f,%.3f\n", kModeNames[(int)a.mode], a.scene.n,
                a.affected, sums[0] / measure, sums[1] / measure, sums[2] / measure,
                sums[3] / measure, sums[4] / measure, frame_sum / measure);
    return 0;
}

}  // namespace

int main(int argc, char** argv) {
    std::string scene_path, weights_dir = "weights";
    int width = 1600, height = 900, synthetic_n = 60000;
    bool bench = false;
    for (int i = 1; i < argc; ++i) {
        const std::string arg = argv[i];
        if (arg == "--weights" && i + 1 < argc) weights_dir = argv[++i];
        else if (arg == "--width" && i + 1 < argc) width = std::atoi(argv[++i]);
        else if (arg == "--height" && i + 1 < argc) height = std::atoi(argv[++i]);
        else if (arg == "--synthetic" && i + 1 < argc) synthetic_n = std::atoi(argv[++i]);
        else if (arg == "--bench") bench = true;
        else if (arg[0] != '-') scene_path = arg;
    }

    try {
        HostScene host = scene_path.empty() ? make_synthetic_scene(synthetic_n, 42)
                                            : load_scene(scene_path);
        std::printf("scene: %d splats, SH degree %d\n", host.n, host.sh_degree);

        if (!glfwInit()) throw std::runtime_error("glfwInit failed");
        glfwWindowHint(GLFW_CONTEXT_VERSION_MAJOR, 3);
        glfwWindowHint(GLFW_CONTEXT_VERSION_MINOR, 3);
        glfwWindowHint(GLFW_OPENGL_PROFILE, GLFW_OPENGL_CORE_PROFILE);
        GLFWwindow* window =
            glfwCreateWindow(width, height, "Hybrid Deformable 3DGS", nullptr, nullptr);
        if (!window) throw std::runtime_error("glfwCreateWindow failed");
        glfwMakeContextCurrent(window);
        glfwSwapInterval(bench ? 0 : 1);

        App app;
        g_app = &app;
        app.window = window;
        app.timers.init();
        app.scene.upload(host);
        app.presenter.init(width, height);

        const std::vector<float> weights = load_weights_blob(weights_dir);
        if (!weights.empty()) {
            app.scene.upload_weights(weights);
            std::printf("loaded MLP weights from %s (%d params)\n", weights_dir.c_str(),
                        kMlpParamCount);
        } else {
            std::printf("no MLP weights at %s — Hybrid mode falls back to physics only\n",
                        weights_dir.c_str());
        }

        V3 lo, hi;
        scene_bounds(host, lo, hi);
        const V3 center = (lo + hi) * 0.5f;
        const float extent = length(hi - lo);
        app.camera.target = center;
        app.camera.distance = std::max(0.5f, extent * 0.9f);
        app.collider.center[0] = center.x;
        app.collider.center[1] = center.y;
        app.collider.center[2] = center.z - extent * 0.35f;
        // radius matches the training distribution (ml/hybrid3dgs/datagen.py)
        app.collider.radius = std::max(0.05f, extent * 0.12f);
        std::memcpy(app.collider_prev, app.collider.center, sizeof(app.collider_prev));

        IMGUI_CHECKVERSION();
        ImGui::CreateContext();
        ImGui_ImplGlfw_InitForOpenGL(window, true);
        ImGui_ImplOpenGL3_Init("#version 330");

        glfwSetMouseButtonCallback(window, mouse_button_callback);
        glfwSetCursorPosCallback(window, cursor_callback);
        glfwSetScrollCallback(window, scroll_callback);
        glfwSetKeyCallback(window, key_callback);

        int rc = 0;
        if (bench) {
            rc = run_bench(app);
        } else {
            double prev = glfwGetTime();
            while (!glfwWindowShouldClose(window)) {
                glfwPollEvents();
                const double now = glfwGetTime();
                const float dt = clampf((float)(now - prev), 1e-4f, 0.1f);
                prev = now;
                run_frame(app, dt, false);
                glfwSwapBuffers(window);
            }
        }

        ImGui_ImplOpenGL3_Shutdown();
        ImGui_ImplGlfw_Shutdown();
        ImGui::DestroyContext();
        app.presenter.destroy();
        app.scene.destroy();
        glfwDestroyWindow(window);
        glfwTerminate();
        return rc;
    } catch (const std::exception& e) {
        std::fprintf(stderr, "fatal: %s\n", e.what());
        return 1;
    }
}
