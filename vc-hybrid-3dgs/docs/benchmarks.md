# Benchmarks (template — fill with measured numbers)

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
