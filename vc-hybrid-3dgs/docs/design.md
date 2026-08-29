# Design notes — shared simulation and inference spec

This document is the single source of truth for the math implemented three times:

- `native/src/sim_math.h` (C++ host + CUDA device, via the `H3D_HD` macro)
- `ml/hybrid3dgs/sim_ref.py` (vectorized PyTorch reference, CPU-runnable)
- `web/src/sim/physics.wgsl` and `web/src/sim/mlp.wgsl`

All three are validated against the same golden files produced by
`python -m hybrid3dgs.goldens` (see `native/tests/`). Any change to this spec must
regenerate goldens and update all three implementations.

## 1. State per Gaussian

| Buffer | Type | Notes |
|---|---|---|
| `pos` | f32 x3 | current center (mu) |
| `vel` | f32 x3 | velocity |
| `log_scale` | f32 x3 | log of principal std-devs |
| `rot` | f32 x4 | unit quaternion (w, x, y, z) — fixed by physics, refined by ML |
| `opacity` | f32 | logit in `.ply` sources, linear [0,1] at runtime |
| `sh` | f32 x3K | SH coefficients, K = (deg+1)^2; web uses deg 0 or 1 |
| `state` | u32 | bit 0: active; bits 8..31: activation frame (for contact age) |
| rest pose | | `pos0`, `log_scale0`, `rot0` copies taken at load |

Covariance is always parameterized as `R(rot) * diag(exp(log_scale))^2 * R(rot)^T`.
Nothing ever writes a raw 3x3, so eigenvalue clamping is a clamp on `log_scale`.

## 2. Layer A — physics step

Fixed timestep `dt = 1/60 / substeps` (`substeps = 2` native and web,
high-quality offline target uses `substeps = 20`). Collider is a sphere
(center `c`, radius `r`, velocity `cv` supplied by input).

Per Gaussian, in this exact order:

```
1. activation:  if |pos - c| < r + activate_margin:   state.active = 1
                (activation frame recorded on first activation)
2. if !active:  pos stays pinned at pos0; vel = 0; skip to 7
3. forces:      vel += dt * gravity            (gravity = (0, g, 0), g <= 0)
                vel += dt * k_spring * (pos0 - pos)
4. damping:     vel *= exp(-dt * damping)
5. integrate:   pos += dt * vel
6. collide:     d = pos - c; dist = |d|
                if dist < r:
                    n = d / max(dist, 1e-8)
                    pos += n * (r - dist)
                    vn = dot(vel - cv, n)
                    if vn < 0: vel -= (1 + restitution) * vn * n
                    vt = (vel - cv) - dot(vel - cv, n) * n
                    vel -= friction * vt
7. covariance heuristic (active only), disp = pos - pos_prev_frame:
                if |disp| > 1e-7:
                    dir = disp / |disp|
                    s   = min(k_stretch * |disp| / dt, stretch_max)   # >= 0
                    for axis j in 0..2:
                        a_j = |dot(R(rot) e_j, dir)|                  # alignment
                        log_scale_j += s * (a_j - 0.5 * (1 - a_j))    # stretch/compress
                relaxation:  log_scale = mix(log_scale, log_scale0, k_relax * dt)
                clamp:       log_scale_j in [log_scale0_j - clamp_rel, log_scale0_j + clamp_rel]
                             and in [log(scale_min), log(scale_max)]
```

Default parameters (also in `meta.json` and `ml/hybrid3dgs/params.py`):

```
gravity_y = -3.0      k_spring = 40.0     damping = 3.0
restitution = 0.2     friction = 0.15     activate_margin = 0.08
k_stretch = 1.2       stretch_max = 0.8   k_relax = 4.0
clamp_rel = 0.7       scale_min = 1e-4    scale_max = 0.5
interaction_radius = 3.0 * r  (ML gather radius around collider)
```

Design choices worth remembering:

- Gravity only acts on *activated* splats (ones the collider has touched). Untouched
  splats stay pinned at the rest pose, so the scene does not sag globally while still
  jiggling and settling where poked. The weak spring returns activated splats home.
- The heuristic never rotates `rot`; rotation residuals are ML's job. Keeping the
  heuristic axis-aligned in the splat frame makes the three implementations trivially
  consistent.

## 3. Gather (interaction set)

A splat is *affected* this frame if `|pos - c| < interaction_radius` or it is active.
Affected indices are stream-compacted with an atomic counter into `affected_idx`
(CUDA: `atomicAdd`; WGSL: `atomicAdd` on a storage atomic). A uniform grid
(cell size = `2 * mean_scale`, 64k cells, open hash) is rebuilt per frame over the
interaction AABB; the per-cell count of the splat's own cell is the local-density
feature. Only affected splats run the MLP.

## 4. Layer B — residual MLP

### Features (24 f32, built identically in `features.py`, `mlp_infer.cu`, `mlp.wgsl`)

| # | Feature | Dim | Normalization |
|---|---|---|---|
| 0 | `pos - pos0` | 3 | / feat_pos_scale (0.5) |
| 3 | `vel` | 3 | / feat_vel_scale (2.0) |
| 6 | signed distance `|pos-c| - r` | 1 | / interaction_radius, clamp [-1, 2] |
| 7 | contact normal `(pos-c)/|pos-c|` | 3 | — |
| 10 | `log_scale - log_scale0` | 3 | / clamp_rel |
| 13 | `log_scale` | 3 | + 5.0, / 5.0 |
| 16 | local density | 1 | count / 32, clamp [0, 2] |
| 17 | contact age | 1 | frames since activation / 120, clamp [0, 1] |
| 18 | collider velocity `cv` | 3 | / feat_vel_scale |
| 21 | `|pos - pos0|` | 1 | / feat_pos_scale |
| 22 | `|vel|` | 1 | / feat_vel_scale |
| 23 | opacity | 1 | — |

### Network

`24 -> 96 -> 96 -> 96 -> 12`, ReLU between layers, linear head. ~22k params.
Outputs are squashed and scaled *outside* the network (part of the spec, not the
weights):

```
d_mu        = tanh(out[0:3])  * 0.05      (meters)
d_log_scale = tanh(out[3:6])  * 0.35
d_quat      = tanh(out[6:9])  * 0.25      (small-angle axis vector, applied as
                                           q' = normalize(q + 0.5 * (w_vec ⊗ q)))
d_sh_dc     = tanh(out[9:12]) * 0.5       (added to DC SH coefficients)
```

Residuals are composed after physics each frame; they never feed back into `pos`/`vel`
state (render-only refinement), which keeps the sim unconditionally stable.

### Weight blob format

`weights/meta.json`:

```json
{
  "format": "h3d-mlp-1",
  "layers": [[24, 96], [96, 96], [96, 96], [96, 12]],
  "activation": "relu",
  "dtype": "f16",
  "out_clamp": { "d_mu": 0.05, "d_log_scale": 0.35, "d_quat": 0.25, "d_sh_dc": 0.5 },
  "features": { "pos_scale": 0.5, "vel_scale": 2.0 },
  "physics": { "...": "the section-2 parameter block, so all runtimes agree" }
}
```

`weights/weights.bin`: little-endian f16, layer-major:
`W1 [out x in, row-major], b1 [out], W2, b2, W3, b3, W4, b4`. Total 22,188 halfs.

### Fused inference kernel

One thread (CUDA) / invocation (WGSL) per affected splat runs the whole network:
weights are read from global/storage memory (44 KB f16 — L2/L1 resident), activations
live in registers / function-scope arrays. No shared-memory tiling is needed at this
size; measured cost is bandwidth on the feature build, not FLOPs.

## 5. Training = distillation of a better sim

The runtime sim (substeps=2, no coupling between particles) is cheap but mushy and
crack-prone. The offline target sim is the same integrator at substeps=20 plus a
neighborhood-smoothing pass (Laplacian smoothing of displacements over a kNN graph,
lambda=0.5, 8 iterations) that mimics elastic coupling. The MLP learns the *state
residual* between them, given only runtime-observable features:

```
L = ||d_mu_pred - d_mu_target||_1 / 0.05
  + ||d_ls_pred - d_ls_target||_1 / 0.35
  + ||d_q_pred - d_q_target||_1 / 0.25
  + lambda_resid * mean(|pred|)              # ML corrects, never replaces (lambda=0.01)
  + lambda_temp  * ||pred_t - pred_{t-1}||_2 # temporal smoothness (lambda=0.1)
```

`--image-loss` adds L1 + D-SSIM between the hybrid render and the target render via
`gsplat` (CUDA required); it fine-tunes appearance (`d_sh_dc`) after state-space
convergence. State-space training runs on CPU in minutes for the demo model.

## 6. Rasterization

- Native: Inria `CudaRasterizer::Rasterizer::forward` (torch-free C++/CUDA core of
  `diff-gaussian-rasterization`), output float3 buffer -> CUDA->GL PBO -> textured quad.
- Web: WebGPU pipeline in three passes:
  1. `preprocess` compute: cull, project, EWA 2D covariance, SH -> RGB, emit compacted
     instances + 16-bit depth keys.
  2. counting sort by depth (histogram 65536 bins -> exclusive scan -> scatter);
     3 dispatches total, stable enough for alpha blending.
  3. instanced-quad render pass, premultiplied alpha, back-to-front.

## 7. Licensing

All first-party code is MIT. `diff-gaussian-rasterization` (fetched at configure
time, never vendored) is Inria/MPII research-only, non-commercial. The web pipeline
is written from scratch (counting-sort approach inspired by public-domain
descriptions of GPU counting sort; no code copied), so the deployed portfolio page
contains no research-license code.
