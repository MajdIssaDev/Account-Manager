# Benchmarks

## Measured: state-space quality (CPU, reproducible anywhere)

`python -m hybrid3dgs.eval --data ml/data/rollouts48 --weights weights` on 6 held-out
trajectories (synthetic 20k-splat scene, 48-trajectory training run, 4 epochs):

| Metric | Physics-only | Hybrid | Improvement |
|---|---|---|---|
| residual L1 (normalized) | 0.08572 | 0.06081 | 29.1% |
| mean mu error vs target sim (mm) | 11.946 | 6.184 | 48.2% |

Cross-implementation parity (golden tests, `ctest --test-dir native/build`):

| Test | Max error |
|---|---|
| physics: C++ vs PyTorch, 512 splats x 120 substeps | 1.04e-07 (position) |
| fused MLP: C++ vs PyTorch through the f16 blob | 7.63e-06 (raw outputs) |

## Template — fill with measured GPU numbers

All native numbers at 1920x1080, Release build, single GPU, 300 frames average after
30-frame warmup, scripted collider path `bench` (deterministic). Use the in-app
`--bench` flag which prints this table as CSV.

## Native (GPU: <model>, driver <version>, CUDA <version>)

| Scene | N splats | Mode | Physics ms | Gather ms | ML ms | Raster ms | Total ms | FPS |
|---|---|---|---|---|---|---|---|---|
| <scene> | 300k | Static | — | — | — | | | |
| <scene> | 300k | Physics | | | — | | | |
| <scene> | 300k | Hybrid | | | | | | |

VRAM: <x> MB (static) / <y> MB (dynamic buffers + weights).

## Quality (vs 20-substep target sim renders, 8 held-out trajectories)

| Mode | PSNR (dB) | SSIM | Mean mu error (mm) |
|---|---|---|---|
| Physics-only | | | |
| Hybrid | | | |

## Web (browser <version>, GPU <model>, 1600x900)

| Scene | N splats | Mode | Physics ms | ML ms | Preprocess+sort ms | FPS |
|---|---|---|---|---|---|---|
| <scene> | 200k | Physics | | | | |
| <scene> | 200k | Hybrid | | | | |

Methodology notes:

- Per-stage GPU times: CUDA events (native), timestamp queries (web,
  `timestamp-query` feature; falls back to frame-time-only when unavailable).
- PSNR/SSIM computed by `python -m hybrid3dgs.eval` on the `--render-targets`
  held-out set.
