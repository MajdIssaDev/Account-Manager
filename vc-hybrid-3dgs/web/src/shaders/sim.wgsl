// Layer A physics + gather + fused Layer B MLP as WebGPU compute passes.
// Mirrors native/src/sim_math.h and native/src/mlp_math.h exactly
// (spec: docs/design.md; pinned by the shared golden files).
//
// Buffer packing (offsets in f32/u32 elements, n = splat count):
//   static_f32 : pos0[3n] | log_scale0[3n] | rot0[4n] | opacity[n] | color0[3n]
//   dyn_f32    : pos[3n] | vel[3n] | log_scale[3n]
//   state_u32  : state[n]           (bit0 active, bits 8+ activation frame)
//   render_f32 : posR[3n] | scaleR[3n] | rotR[4n] | colorR[4n]  (rgba, a=opacity)
//   meta_u32   : [0] affected_count | [1] visible_count | [2] near_count |
//                [3 .. 3+4096) grid_count | [4099 .. 4099+n) affected_idx

struct SimUniforms {
  collider_c : vec3f,
  collider_r : f32,
  collider_v : vec3f,
  frame : u32,
  gravity_y : f32,
  k_spring : f32,
  damping : f32,
  restitution : f32,
  friction : f32,
  activate_margin : f32,
  k_stretch : f32,
  stretch_max : f32,
  k_relax : f32,
  clamp_rel : f32,
  scale_min : f32,
  scale_max : f32,
  interaction_mult : f32,
  dt : f32,
  n : u32,
  apply_ml : u32,
}

@group(0) @binding(0) var<uniform> U : SimUniforms;
@group(0) @binding(1) var<storage, read> static_f32 : array<f32>;
@group(0) @binding(2) var<storage, read_write> dyn_f32 : array<f32>;
@group(0) @binding(3) var<storage, read_write> state_u32 : array<u32>;
@group(0) @binding(4) var<storage, read_write> render_f32 : array<f32>;
@group(0) @binding(5) var<storage, read_write> meta_u32 : array<atomic<u32>>;
@group(0) @binding(6) var<storage, read> weights : array<f32>;

const GRID_RES : u32 = 16u;
const GRID_CELLS : u32 = 4096u;
const META_GRID : u32 = 3u;
const META_AFFECTED : u32 = 3u + 4096u;

// ---------- packed accessors ----------
fn pos0_of(i : u32) -> vec3f {
  return vec3f(static_f32[3u * i], static_f32[3u * i + 1u], static_f32[3u * i + 2u]);
}
fn ls0_of(i : u32) -> vec3f {
  let o = 3u * U.n + 3u * i;
  return vec3f(static_f32[o], static_f32[o + 1u], static_f32[o + 2u]);
}
fn rot0_of(i : u32) -> vec4f {  // (w,x,y,z)
  let o = 6u * U.n + 4u * i;
  return vec4f(static_f32[o], static_f32[o + 1u], static_f32[o + 2u], static_f32[o + 3u]);
}
fn opacity_of(i : u32) -> f32 { return static_f32[10u * U.n + i]; }
fn color0_of(i : u32) -> vec3f {
  let o = 11u * U.n + 3u * i;
  return vec3f(static_f32[o], static_f32[o + 1u], static_f32[o + 2u]);
}
fn get_pos(i : u32) -> vec3f {
  return vec3f(dyn_f32[3u * i], dyn_f32[3u * i + 1u], dyn_f32[3u * i + 2u]);
}
fn set_pos(i : u32, v : vec3f) {
  dyn_f32[3u * i] = v.x; dyn_f32[3u * i + 1u] = v.y; dyn_f32[3u * i + 2u] = v.z;
}
fn get_vel(i : u32) -> vec3f {
  let o = 3u * U.n + 3u * i;
  return vec3f(dyn_f32[o], dyn_f32[o + 1u], dyn_f32[o + 2u]);
}
fn set_vel(i : u32, v : vec3f) {
  let o = 3u * U.n + 3u * i;
  dyn_f32[o] = v.x; dyn_f32[o + 1u] = v.y; dyn_f32[o + 2u] = v.z;
}
fn get_ls(i : u32) -> vec3f {
  let o = 6u * U.n + 3u * i;
  return vec3f(dyn_f32[o], dyn_f32[o + 1u], dyn_f32[o + 2u]);
}
fn set_ls(i : u32, v : vec3f) {
  let o = 6u * U.n + 3u * i;
  dyn_f32[o] = v.x; dyn_f32[o + 1u] = v.y; dyn_f32[o + 2u] = v.z;
}
fn set_posR(i : u32, v : vec3f) {
  render_f32[3u * i] = v.x; render_f32[3u * i + 1u] = v.y; render_f32[3u * i + 2u] = v.z;
}
fn set_scaleR(i : u32, v : vec3f) {
  let o = 3u * U.n + 3u * i;
  render_f32[o] = v.x; render_f32[o + 1u] = v.y; render_f32[o + 2u] = v.z;
}
fn set_rotR(i : u32, q : vec4f) {
  let o = 6u * U.n + 4u * i;
  render_f32[o] = q.x; render_f32[o + 1u] = q.y; render_f32[o + 2u] = q.z; render_f32[o + 3u] = q.w;
}
fn set_colorR(i : u32, c : vec4f) {
  let o = 10u * U.n + 4u * i;
  render_f32[o] = c.x; render_f32[o + 1u] = c.y; render_f32[o + 2u] = c.z; render_f32[o + 3u] = c.w;
}
fn get_colorR_rgb(i : u32) -> vec3f {
  let o = 10u * U.n + 4u * i;
  return vec3f(render_f32[o], render_f32[o + 1u], render_f32[o + 2u]);
}

// Column j of the rotation matrix of quaternion q=(w,x,y,z) — sim_math.h quat_axis.
fn quat_axis(q : vec4f, j : u32) -> vec3f {
  let w = q.x; let x = q.y; let y = q.z; let z = q.w;
  if (j == 0u) {
    return vec3f(1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y + w * z), 2.0 * (x * z - w * y));
  }
  if (j == 1u) {
    return vec3f(2.0 * (x * y - w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z + w * x));
  }
  return vec3f(2.0 * (x * z + w * y), 2.0 * (y * z - w * x), 1.0 - 2.0 * (x * x + y * y));
}

fn quat_apply_small_rotation(q : vec4f, v : vec3f) -> vec4f {
  let hw = 0.5 * (-v.x * q.y - v.y * q.z - v.z * q.w);
  let hx = 0.5 * (v.x * q.x + v.y * q.w - v.z * q.z);
  let hy = 0.5 * (-v.x * q.w + v.y * q.x + v.z * q.y);
  let hz = 0.5 * (v.x * q.z - v.y * q.y + v.z * q.x);
  let r = vec4f(q.x + hw, q.y + hx, q.z + hy, q.w + hz);
  let n = length(r);
  return select(r, r / n, n > 1e-8);
}

// ---------- physics substep (sim_math.h physics_substep) ----------
@compute @workgroup_size(256)
fn physics_step(@builtin(global_invocation_id) gid : vec3u) {
  let i = gid.x;
  if (i >= U.n) { return; }

  var pos = get_pos(i);
  var vel = get_vel(i);
  var ls = get_ls(i);
  var st = state_u32[i];
  let p0 = pos0_of(i);
  let ls0 = ls0_of(i);
  let rot = rot0_of(i);
  let c = U.collider_c;
  let r = U.collider_r;
  let cv = U.collider_v;

  // 1. activation
  if (length(pos - c) < r + U.activate_margin && (st & 1u) == 0u) {
    st = 1u | (U.frame << 8u);
  }
  // 2. pinned
  if ((st & 1u) == 0u) {
    set_pos(i, p0);
    set_vel(i, vec3f(0.0));
    state_u32[i] = st;
    return;
  }
  let pos_start = pos;

  // 3. forces
  vel.y = vel.y + U.dt * U.gravity_y;
  vel = vel + (p0 - pos) * (U.dt * U.k_spring);
  // 4. damping
  vel = vel * exp(-U.dt * U.damping);
  // 5. integrate
  pos = pos + vel * U.dt;
  // 6. sphere collision
  {
    let d = pos - c;
    let dist = length(d);
    if (dist < r) {
      let nrm = d / max(dist, 1e-8);
      pos = pos + nrm * (r - dist);
      let rel = vel - cv;
      let vn = dot(rel, nrm);
      if (vn < 0.0) { vel = vel - nrm * ((1.0 + U.restitution) * vn); }
      let rel2 = vel - cv;
      let vt = rel2 - nrm * dot(rel2, nrm);
      vel = vel - vt * U.friction;
    }
  }
  // 7. covariance heuristic
  {
    let disp = pos - pos_start;
    let dl = length(disp);
    if (dl > 1e-7) {
      let dir = disp / dl;
      let s = min(U.k_stretch * dl / U.dt, U.stretch_max);
      for (var j = 0u; j < 3u; j = j + 1u) {
        let a = abs(dot(quat_axis(rot, j), dir));
        ls[j] = ls[j] + s * (a - 0.5 * (1.0 - a));
      }
    }
    let t = min(U.k_relax * U.dt, 1.0);
    let lo_abs = log(U.scale_min);
    let hi_abs = log(U.scale_max);
    for (var j = 0u; j < 3u; j = j + 1u) {
      ls[j] = mix(ls[j], ls0[j], t);
      ls[j] = clamp(ls[j], ls0[j] - U.clamp_rel, ls0[j] + U.clamp_rel);
      ls[j] = clamp(ls[j], lo_abs, hi_abs);
    }
  }

  set_pos(i, pos);
  set_vel(i, vel);
  set_ls(i, ls);
  state_u32[i] = st;
}

// ---------- render-buffer rebuild ----------
@compute @workgroup_size(256)
fn build_render(@builtin(global_invocation_id) gid : vec3u) {
  let i = gid.x;
  if (i >= U.n) { return; }
  set_posR(i, get_pos(i));
  set_scaleR(i, exp(get_ls(i)));
  set_rotR(i, rot0_of(i));
  set_colorR(i, vec4f(color0_of(i), opacity_of(i)));
}

// ---------- gather + density grid (gpu_scene.h k_gather) ----------
@compute @workgroup_size(256)
fn gather(@builtin(global_invocation_id) gid : vec3u) {
  let i = gid.x;
  if (i >= U.n) { return; }
  let pos = get_pos(i);
  let inter_r = U.interaction_mult * U.collider_r;
  let d = pos - U.collider_c;
  let near = length(d) < inter_r;
  let is_active = (state_u32[i] & 1u) != 0u;
  if (!near && !is_active) { return; }

  let slot = atomicAdd(&meta_u32[0], 1u);
  atomicStore(&meta_u32[META_AFFECTED + slot], i);

  if (near) {
    atomicAdd(&meta_u32[2], 1u);
    let cell = (2.0 * inter_r) / f32(GRID_RES);
    let g = clamp(vec3i(floor((d + inter_r) / cell)), vec3i(0), vec3i(i32(GRID_RES) - 1));
    let flat = (u32(g.z) * GRID_RES + u32(g.y)) * GRID_RES + u32(g.x);
    atomicAdd(&meta_u32[META_GRID + flat], 1u);
  }
}

// ---------- fused MLP + residual compose (mlp_math.h / gpu_scene.h k_mlp_apply) ----------
const MLP_IN : u32 = 24u;
const MLP_H : u32 = 96u;
const MLP_OUT : u32 = 12u;
const W1 : u32 = 0u;
const B1 : u32 = W1 + MLP_H * MLP_IN;      // 2304
const W2 : u32 = B1 + MLP_H;               // 2400
const B2 : u32 = W2 + MLP_H * MLP_H;       // 11616
const W3 : u32 = B2 + MLP_H;               // 11712
const B3 : u32 = W3 + MLP_H * MLP_H;       // 20928
const W4 : u32 = B3 + MLP_H;               // 21024
const B4 : u32 = W4 + MLP_OUT * MLP_H;     // 22176

const CLAMP_D_MU : f32 = 0.05;
const CLAMP_D_LS : f32 = 0.35;
const CLAMP_D_Q : f32 = 0.25;
const CLAMP_D_SH : f32 = 0.5;
const FEAT_POS_SCALE : f32 = 0.5;
const FEAT_VEL_SCALE : f32 = 2.0;
const SH_C0 : f32 = 0.28209479177387814;

fn density_lookup(d : vec3f, inter_r : f32) -> f32 {
  if (length(d) >= inter_r) { return 0.0; }
  let cell = (2.0 * inter_r) / f32(GRID_RES);
  let g = clamp(vec3i(floor((d + inter_r) / cell)), vec3i(0), vec3i(i32(GRID_RES) - 1));
  let flat = (u32(g.z) * GRID_RES + u32(g.y)) * GRID_RES + u32(g.x);
  return f32(atomicLoad(&meta_u32[META_GRID + flat]));
}

@compute @workgroup_size(64)
fn mlp_apply(@builtin(global_invocation_id) gid : vec3u) {
  let t = gid.x;
  if (t >= atomicLoad(&meta_u32[0])) { return; }
  let i = atomicLoad(&meta_u32[META_AFFECTED + t]);

  let c = U.collider_c;
  let r = U.collider_r;
  let cv = U.collider_v;
  let inter_r = U.interaction_mult * r;
  let pos = get_pos(i);
  let p0 = pos0_of(i);
  let vel = get_vel(i);
  let ls = get_ls(i);
  let ls0 = ls0_of(i);
  let st = state_u32[i];

  // features — order matches mlp_math.h build_features
  var f : array<f32, 24>;
  let d = pos - c;
  let dist = length(d);
  let inv_dist = 1.0 / max(dist, 1e-8);
  f[0] = (pos.x - p0.x) / FEAT_POS_SCALE;
  f[1] = (pos.y - p0.y) / FEAT_POS_SCALE;
  f[2] = (pos.z - p0.z) / FEAT_POS_SCALE;
  f[3] = vel.x / FEAT_VEL_SCALE;
  f[4] = vel.y / FEAT_VEL_SCALE;
  f[5] = vel.z / FEAT_VEL_SCALE;
  f[6] = clamp((dist - r) / inter_r, -1.0, 2.0);
  f[7] = d.x * inv_dist;
  f[8] = d.y * inv_dist;
  f[9] = d.z * inv_dist;
  f[10] = (ls.x - ls0.x) / U.clamp_rel;
  f[11] = (ls.y - ls0.y) / U.clamp_rel;
  f[12] = (ls.z - ls0.z) / U.clamp_rel;
  f[13] = (ls.x + 5.0) / 5.0;
  f[14] = (ls.y + 5.0) / 5.0;
  f[15] = (ls.z + 5.0) / 5.0;
  f[16] = clamp(density_lookup(d, inter_r) / 32.0, 0.0, 2.0);
  var age = 0.0;
  if ((st & 1u) != 0u) { age = f32(U.frame - (st >> 8u)) / 120.0; }
  f[17] = clamp(age, 0.0, 1.0);
  f[18] = cv.x / FEAT_VEL_SCALE;
  f[19] = cv.y / FEAT_VEL_SCALE;
  f[20] = cv.z / FEAT_VEL_SCALE;
  f[21] = length(pos - p0) / FEAT_POS_SCALE;
  f[22] = length(vel) / FEAT_VEL_SCALE;
  f[23] = opacity_of(i);

  // fused forward pass — mlp_math.h mlp_forward
  var h0 : array<f32, 96>;
  var h1 : array<f32, 96>;
  for (var o = 0u; o < MLP_H; o = o + 1u) {
    var acc = weights[B1 + o];
    let row = W1 + o * MLP_IN;
    for (var k = 0u; k < MLP_IN; k = k + 1u) { acc = acc + weights[row + k] * f[k]; }
    h0[o] = max(acc, 0.0);
  }
  for (var o = 0u; o < MLP_H; o = o + 1u) {
    var acc = weights[B2 + o];
    let row = W2 + o * MLP_H;
    for (var k = 0u; k < MLP_H; k = k + 1u) { acc = acc + weights[row + k] * h0[k]; }
    h1[o] = max(acc, 0.0);
  }
  for (var o = 0u; o < MLP_H; o = o + 1u) {
    var acc = weights[B3 + o];
    let row = W3 + o * MLP_H;
    for (var k = 0u; k < MLP_H; k = k + 1u) { acc = acc + weights[row + k] * h1[k]; }
    h0[o] = max(acc, 0.0);
  }
  var out : array<f32, 12>;
  for (var o = 0u; o < MLP_OUT; o = o + 1u) {
    var acc = weights[B4 + o];
    let row = W4 + o * MLP_H;
    for (var k = 0u; k < MLP_H; k = k + 1u) { acc = acc + weights[row + k] * h0[k]; }
    out[o] = acc;
  }

  // squash + compose (mlp_math.h squash_outputs, gpu_scene.h k_mlp_apply)
  let d_mu = vec3f(tanh(out[0]), tanh(out[1]), tanh(out[2])) * CLAMP_D_MU;
  let d_ls = vec3f(tanh(out[3]), tanh(out[4]), tanh(out[5])) * CLAMP_D_LS;
  let d_q = vec3f(tanh(out[6]), tanh(out[7]), tanh(out[8])) * CLAMP_D_Q;
  let d_sh = vec3f(tanh(out[9]), tanh(out[10]), tanh(out[11])) * CLAMP_D_SH;

  set_posR(i, pos + d_mu);
  let lo_abs = log(U.scale_min);
  let hi_abs = log(U.scale_max);
  set_scaleR(i, exp(clamp(ls + d_ls, vec3f(lo_abs), vec3f(hi_abs))));
  set_rotR(i, quat_apply_small_rotation(rot0_of(i), d_q));
  let rgb = clamp(get_colorR_rgb(i) + d_sh * SH_C0, vec3f(0.0), vec3f(1.0));
  set_colorR(i, vec4f(rgb, opacity_of(i)));
}
