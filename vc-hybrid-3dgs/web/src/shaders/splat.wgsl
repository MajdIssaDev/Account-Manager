// Instanced splat rendering: 4-vertex triangle strip per sorted instance,
// gaussian falloff in the fragment, premultiplied "over" blending
// (instances arrive back-to-front from the counting sort).

struct CamUniforms {
  view : mat4x4f,
  view_proj : mat4x4f,
  screen : vec2f,
  focal : vec2f,
  depth_range : vec2f,
  tan_fov : vec2f,
  n : u32,
  pad0 : u32,
}

@group(0) @binding(0) var<uniform> C : CamUniforms;
@group(0) @binding(1) var<storage, read> instances : array<f32>;
@group(0) @binding(2) var<storage, read> order : array<u32>;

struct VsOut {
  @builtin(position) pos : vec4f,
  @location(0) uv : vec2f,      // in sigma units
  @location(1) color : vec4f,
}

const CUTOFF_SIGMA : f32 = 3.0;

@vertex
fn vs(@builtin(vertex_index) vid : u32, @builtin(instance_index) iid : u32) -> VsOut {
  let inst = order[iid];
  let o = 12u * inst;
  let center = vec2f(instances[o], instances[o + 1u]);
  let axis1 = vec2f(instances[o + 2u], instances[o + 3u]);
  let axis2 = vec2f(instances[o + 4u], instances[o + 5u]);
  let color = vec4f(instances[o + 6u], instances[o + 7u], instances[o + 8u], instances[o + 9u]);

  // strip corners: (-1,-1) (1,-1) (-1,1) (1,1)
  let corner = vec2f(f32(vid & 1u) * 2.0 - 1.0, f32(vid >> 1u) * 2.0 - 1.0);
  let uv = corner * CUTOFF_SIGMA;
  let ndc = center + (axis1 * uv.x + axis2 * uv.y);

  var out : VsOut;
  // our NDC is y-down (COLMAP convention); WebGPU clip space is y-up
  out.pos = vec4f(ndc.x, -ndc.y, 0.0, 1.0);
  out.uv = uv;
  out.color = color;
  return out;
}

@fragment
fn fs(in : VsOut) -> @location(0) vec4f {
  let r2 = dot(in.uv, in.uv);
  if (r2 > CUTOFF_SIGMA * CUTOFF_SIGMA) { discard; }
  let alpha = in.color.a * exp(-0.5 * r2);
  if (alpha < 1.0 / 255.0) { discard; }
  return vec4f(in.color.rgb * alpha, alpha);
}
