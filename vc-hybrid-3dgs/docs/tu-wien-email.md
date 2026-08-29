# Draft: contact email to TU Wien (Kerbl / Schütz / Wimmer group)

Subject: Prospective student — real-time deformable 3DGS prototype (interactive
physics + learned residual refinement)

Dear Professor <name>,

I am applying to <program> at TU Wien and would like to briefly introduce a research
prototype I built that is closely aligned with your group's work on real-time and
interactive 3D Gaussian Splatting.

The project is a real-time deformable 3DGS pipeline with two cooperating layers:
a CUDA particle-physics layer updates Gaussian centers and a heuristic covariance
stretch every frame (1–3 ms for ~300k Gaussians), and a small residual MLP
(~22k parameters, fused single-dispatch inference in both CUDA and WGSL) refines
covariance, orientation, and appearance for the Gaussians inside the interaction
region. The network is trained offline to distill a 20-substep simulation with
neighborhood coupling into the cheap runtime simulation, so the interactive path
keeps a fixed compute budget while recovering contact detail the heuristic misses.

Two things may be of particular interest to your group:

1. The whole pipeline also runs in the browser: I reimplemented the physics and the
   fused MLP as WebGPU compute passes over the same packed splat buffers used by a
   from-scratch WebGPU rasterizer (preprocess -> GPU counting sort -> instanced
   blending). The live demo needs no installation: <portfolio URL>
2. The native and web tracks consume identical trained weights and are validated
   against shared golden files, which made the systems side (memory layout,
   kernel fusion, mixed precision) the core of the work rather than an afterthought.

This direction was motivated by your papers on hierarchical 3DGS for very large
scenes, Splatshop's interactive splat editing, and your group's real-time volumetric
rendering work; a natural continuation I would like to explore at TU Wien is
level-of-detail-aware deformation and learned covariance refinement for city-scale
scenes.

Repository and a 2-minute side-by-side video (static vs physics-only vs hybrid, with
per-stage timings): <repo URL> / <video URL>.

I would be glad to hear whether this direction fits an open position or thesis topic
in your group.

Kind regards,
<name>

---

Notes before sending:

- Fill in the measured numbers from `docs/benchmarks.md` (physics ms, ML ms, PSNR
  gain vs physics-only against the target sim) — concrete numbers matter more than
  adjectives.
- Link the exact papers: 3DGS (Kerbl et al. 2023), Hierarchical 3DGS (Kerbl et al.
  2024), Splatshop (Schütz et al.), and one Wimmer real-time rendering paper.
- Keep it under 300 words in the final version; the current draft is the upper bound.
