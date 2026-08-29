# Hybrid Deformable 3DGS

Real-time deformable 3D Gaussian Splatting: a GPU physics layer moves the scene every
frame, and a small learned residual network refines covariance and appearance under
interaction. Physics is the engine, ML is the polish.

```
Static 3DGS scene
      |
[Layer A] GPU physics (CUDA / WGSL)   -> moves mu, heuristic dSigma every frame @ 60fps
      |
[Layer B] ML residual (fused MLP)     -> refined d_mu, d_logscale, d_quat, d_sh from local state
      |
Standard 3DGS rasterizer              -> final image
```

Two deployment tracks share the same math and the same trained weights:

| Track | Stack | Purpose |
|---|---|---|
| `native/` | C++17 + CUDA, GLFW + ImGui | Research prototype: full scenes, SH3, profiling |
| `web/` | TypeScript + WGSL (WebGPU) | Zero-download portfolio demo in the browser |
| `ml/` | Python + PyTorch | Data generation, training, weight export |
| `site/` | Static HTML | Portfolio page (GitHub Pages), embeds the web demo |

## Repository layout

```
native/       C++17 + CUDA app (CMake, FetchContent for all deps - no submodules)
  src/        viewer, camera, PLY loader, UI, shared simulation math header
  cuda/       physics_step.cu, gather.cu, mlp_infer.cu, rasterizer bridge
  tests/      CPU-executable unit tests (CTest) incl. golden-file checks vs PyTorch
ml/           Python package `hybrid3dgs`: reference sim, datagen, training, export
web/          Vite + TypeScript + WGSL WebGPU demo (rasterizer, physics, fused MLP)
assets/       scripts to fetch / prune / quantize scenes (scene data is not committed)
site/         static portfolio page; web demo is built into site/demo by CI
docs/         design notes, training-data schema, benchmarks template, TU Wien email
.github/      CI (native compile, python tests, web build) + GitHub Pages deploy
```

> This folder is repo-root-ready: the `.github/workflows` inside it activate when this
> folder is the root of its own repository. To move it to a fresh repo:
> `git init` in a copy of this folder (or `git subtree split`), push, enable Pages
> (Settings -> Pages -> GitHub Actions).

## Quickstart

### Native (Windows / Linux, NVIDIA GPU + CUDA 12.x required)

```bash
cd native
cmake -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j
./build/hybrid3dgs_viewer path/to/scene.ply        # or scene.splat
ctest --test-dir build                             # CPU-only unit + golden tests
```

Controls: orbit = LMB drag, pan = MMB, zoom = wheel, move collider = RMB drag
(+ wheel for depth), `Space` cycles Static / Physics / Hybrid, `R` resets.

### ML pipeline (CPU is enough for the small demo model)

```bash
cd ml
pip install -e .
python -m hybrid3dgs.datagen --scene synthetic --trajectories 32 --out data/rollouts
python -m hybrid3dgs.train   --data data/rollouts --out runs/mlp
python -m hybrid3dgs.export  --run runs/mlp --out ../weights          # weights.bin + meta.json
python -m hybrid3dgs.goldens --out ../native/tests/goldens            # regen golden files
pytest
```

The image-space loss (L1 + D-SSIM through `gsplat`) is available behind
`--image-loss` and requires a CUDA GPU; the default state-space distillation loss
runs anywhere.

### Web demo

```bash
cd web
npm install
npm run dev        # http://localhost:5173  (Chromium with WebGPU)
npm run build
```

The demo loads `weights/weights.bin` (synced from `weights/` by the build) and
`.splat` scenes from `web/public/scenes/` (fetch them with
`python assets/fetch_scene.py plush nike train truck`), falling back to the
deterministic synthetic blob. Without WebGPU the page falls back to a recorded
video.

Demo UI: a compact stats chip (fps, contact counts, gravity) keeps the object
visible; ⚙ opens the control panel. Guided tour with an intro explainer, a
scene picker, a split-screen **Compare mode** (one simulation rendered twice per
frame — physics-only left of a draggable divider, physics + ML right of it),
live physics sliders (gravity, spring, ball size), and free look (drag orbit,
right-drag pan, wheel zoom, double-click recenter, auto-rotate).

URL parameters: `?scene=plush|nike|train|truck|synthetic`, `?n=40000` (synthetic
splat count), `?mode=0|1|2` (Static / Physics / Hybrid), `?compare=1`, and
`?present=readback` (renders offscreen and blits through a 2D canvas — needed on
software-WebGPU machines like SwiftShader, whose swapchain presentation is
unstable; this path also applies frame backpressure so slow GPUs are not
flooded with queued frames).

## The two layers

**Layer A - physics (hardcoded, real-time).** Each Gaussian center is a particle.
Semi-implicit Euler with gravity (active splats only), a weak spring back to the rest
pose, damping, and sphere-collider push-out with restitution and friction. A cheap
covariance heuristic stretches `log_scale` along per-frame motion and compresses the
orthogonal axes, clamped so splats never explode. See `docs/design.md` for the exact
update equations - CUDA, Python, and WGSL implement them identically and are checked
against golden files.

**Layer B - ML residual (learned, local).** Only Gaussians inside the interaction
radius are gathered (spatial hash + stream compaction) and fed to a ~22k-parameter
MLP that predicts small residuals `(d_mu, d_logscale, d_quat, d_sh_dc)` relative to the
physics state. The network is trained offline to distill a 10x-substep high-quality
simulation with neighborhood smoothing into the cheap runtime sim. Inference is one
fused kernel (all layers in a single dispatch) in both CUDA and WGSL, reading the
same `weights.bin`.

## Measured results

- On 6 held-out interaction trajectories, the hybrid reduces mean splat position
  error vs the 20-substep target sim by **48.2%** (11.9 mm -> 6.2 mm) compared to
  physics-only, at a fixed runtime budget (`python -m hybrid3dgs.eval`).
- Golden tests pin all implementations together: C++ physics matches the PyTorch
  reference to 1e-7 over 120 substeps; the fused MLP matches to 8e-6 through the
  f16 weight blob (`ctest --test-dir native/build`).

## Performance budget (1080p, ~300k Gaussians, native)

| Stage | Target |
|---|---|
| Physics | 1-3 ms |
| ML (affected splats only) | 2-5 ms |
| Rasterization | 8-12 ms |
| Total | ~16-20 ms (50-60 fps) |

## License

Code in this repository is MIT (see `LICENSE`). The native viewer links the Inria
`diff-gaussian-rasterization` CUDA rasterizer, which is under a non-commercial
research license - see `docs/design.md#licensing`.
