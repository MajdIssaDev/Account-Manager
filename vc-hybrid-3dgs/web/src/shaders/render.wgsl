// Splat preprocessing: cull, project, EWA 2D covariance, emit compacted
// instances + 16-bit depth keys for the counting sort.
// Conventions match the native track (docs/design.md section 6): camera frame
// x-right / y-down / z-forward, column-major matrices, z in [0,1].
//
//   render_f32 : posR[3n] | scaleR[3n] | rotR[4n] | colorR[4n]
//   instances  : 12 f32 per splat: center_ndc.xy, axis1_ndc.xy, axis2_ndc.xy,
//                rgba, pad2
//   meta_u32   : [1] = visible count

struct CamUniforms {
  view : mat4x4f,
  view_proj : mat4x4f,
  screen : vec2f,
  focal : vec2f,
  depth_range : vec2f,   // near, far for key quantization
  tan_fov : vec2f,
  n : u32,
  pad0 : u32,
}

@group(0) @binding(0) var<uniform> C : CamUniforms;
@group(0) @binding(1) var<storage, read> render_f32 : array<f32>;
@group(0) @binding(2) var<storage, read_write> instances : array<f32>;
@group(0) @binding(3) var<storage, read_write> keys : array<u32>;
@group(0) @binding(4) var<storage, read_write> meta_u32 : array<atomic<u32>>;

fn posR_of(i : u32) -> vec3f {
  return vec3f(render_f32[3u * i], render_f32[3u * i + 1u], render_f32[3u * i + 2u]);
}
fn scaleR_of(i : u32) -> vec3f {
  let o = 3u * C.n + 3u * i;
  return vec3f(render_f32[o], render_f32[o + 1u], render_f32[o + 2u]);
}
fn rotR_of(i : u32) -> vec4f {
  let o = 6u * C.n + 4u * i;
  return vec4f(render_f32[o], render_f32[o + 1u], render_f32[o + 2u], render_f32[o + 3u]);
}
fn colorR_of(i : u32) -> vec4f {
  let o = 10u * C.n + 4u * i;
  return vec4f(render_f32[o], render_f32[o + 1u], render_f32[o + 2u], render_f32[o + 3u]);
}

// R(q) for q=(w,x,y,z) packed as vec4f(.x=w).
fn quat_to_mat(q : vec4f) -> mat3x3f {
  let w = q.x; let x = q.y; let y = q.z; let z = q.w;
  return mat3x3f(
    vec3f(1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y + w * z), 2.0 * (x * z - w * y)),
    vec3f(2.0 * (x * y - w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z + w * x)),
    vec3f(2.0 * (x * z + w * y), 2.0 * (y * z - w * x), 1.0 - 2.0 * (x * x + y * y)));
}

@compute @workgroup_size(256)
fn preprocess(@builtin(global_invocation_id) gid : vec3u) {
  let i = gid.x;
  if (i >= C.n) { return; }

  let color = colorR_of(i);
  if (color.a < 1.0 / 255.0) { return; }

  let p = posR_of(i);
  let t4 = C.view * vec4f(p, 1.0);
  var t = t4.xyz;
  if (t.z < 0.05) { return; }

  // clip-space center
  let h = C.view_proj * vec4f(p, 1.0);
  let ndc = h.xy / h.w;
  if (abs(ndc.x) > 1.3 || abs(ndc.y) > 1.3) { return; }

  // EWA: cov2d = J W Sigma W^T J^T (forward.cu computeCov2D)
  let limx = 1.3 * C.tan_fov.x;
  let limy = 1.3 * C.tan_fov.y;
  t.x = clamp(t.x / t.z, -limx, limx) * t.z;
  t.y = clamp(t.y / t.z, -limy, limy) * t.z;

  let R = quat_to_mat(rotR_of(i));
  let s = scaleR_of(i);
  let M = mat3x3f(R[0] * s.x, R[1] * s.y, R[2] * s.z);  // R * diag(s), columns
  let sigma = M * transpose(M);

  let W = mat3x3f(C.view[0].xyz, C.view[1].xyz, C.view[2].xyz);  // world->cam rotation
  let cov_cam = W * sigma * transpose(W);

  let inv_z = 1.0 / t.z;
  let j00 = C.focal.x * inv_z;
  let j11 = C.focal.y * inv_z;
  let j02 = -C.focal.x * t.x * inv_z * inv_z;
  let j12 = -C.focal.y * t.y * inv_z * inv_z;
  // 2x2 block of J * cov_cam * J^T
  let a = j00 * (j00 * cov_cam[0][0] + j02 * cov_cam[2][0])
        + j02 * (j00 * cov_cam[0][2] + j02 * cov_cam[2][2]) + 0.3;
  let b = j00 * (j11 * cov_cam[1][0] + j12 * cov_cam[2][0])
        + j02 * (j11 * cov_cam[1][2] + j12 * cov_cam[2][2]);
  let dd = j11 * (j11 * cov_cam[1][1] + j12 * cov_cam[2][1])
         + j12 * (j11 * cov_cam[1][2] + j12 * cov_cam[2][2]) + 0.3;

  let det = a * dd - b * b;
  if (det <= 0.0) { return; }
  let mid = 0.5 * (a + dd);
  let disc = sqrt(max(mid * mid - det, 0.0000001));
  let l1 = mid + disc;
  let l2 = max(mid - disc, 0.0000001);
  if (3.0 * sqrt(l1) < 0.3) { return; }  // sub-pixel

  var v1 = vec2f(b, l1 - a);
  if (dot(v1, v1) < 1e-12) { v1 = vec2f(1.0, 0.0); } else { v1 = normalize(v1); }
  let v2 = vec2f(-v1.y, v1.x);
  // 1-sigma axes in NDC units (pixels -> ndc: * 2/screen)
  let axis1 = v1 * sqrt(l1) * 2.0 / C.screen;
  let axis2 = v2 * sqrt(l2) * 2.0 / C.screen;

  let slot = atomicAdd(&meta_u32[1], 1u);
  let o = 12u * slot;
  instances[o + 0u] = ndc.x;
  instances[o + 1u] = ndc.y;
  instances[o + 2u] = axis1.x;
  instances[o + 3u] = axis1.y;
  instances[o + 4u] = axis2.x;
  instances[o + 5u] = axis2.y;
  instances[o + 6u] = color.r;
  instances[o + 7u] = color.g;
  instances[o + 8u] = color.b;
  instances[o + 9u] = color.a;
  instances[o + 10u] = 0.0;
  instances[o + 11u] = 0.0;

  // back-to-front: far splats get small keys
  let znorm = clamp((t.z - C.depth_range.x) / (C.depth_range.y - C.depth_range.x), 0.0, 1.0);
  keys[slot] = 65535u - u32(znorm * 65535.0);
}
