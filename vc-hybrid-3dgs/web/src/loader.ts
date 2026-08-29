// Scene sources: antimatter15 .splat files (32 B/splat) and the synthetic blob
// (an exact port of native/src/scene_io.cpp make_synthetic_scene).

export interface Scene {
  n: number;
  pos: Float32Array;       // [N,3]
  logScale: Float32Array;  // [N,3]
  rot: Float32Array;       // [N,4] (w,x,y,z)
  opacity: Float32Array;   // [N]
  color: Float32Array;     // [N,3] linear rgb in [0,1] (SH degree 0)
}

export const SH_C0 = 0.28209479177387814;

export function parseSplat(buf: ArrayBuffer): Scene {
  const n = Math.floor(buf.byteLength / 32);
  const f32 = new Float32Array(buf);
  const u8 = new Uint8Array(buf);
  const scene: Scene = {
    n,
    pos: new Float32Array(n * 3),
    logScale: new Float32Array(n * 3),
    rot: new Float32Array(n * 4),
    opacity: new Float32Array(n),
    color: new Float32Array(n * 3),
  };
  for (let i = 0; i < n; i++) {
    const fo = i * 8;   // 8 f32 per record
    const bo = i * 32;
    for (let k = 0; k < 3; k++) {
      scene.pos[i * 3 + k] = f32[fo + k];
      scene.logScale[i * 3 + k] = Math.log(Math.max(f32[fo + 3 + k], 1e-8));
    }
    for (let k = 0; k < 3; k++) scene.color[i * 3 + k] = u8[bo + 24 + k] / 255;
    scene.opacity[i] = u8[bo + 27] / 255;
    let qn = 0;
    const q = [0, 0, 0, 0];
    for (let k = 0; k < 4; k++) {
      q[k] = (u8[bo + 28 + k] - 128) / 128;
      qn += q[k] * q[k];
    }
    qn = Math.sqrt(qn) || 1;
    for (let k = 0; k < 4; k++) scene.rot[i * 4 + k] = q[k] / qn;
  }
  return scene;
}

/** Deterministic synthetic blob (same xorshift32 stream as the native viewer). */
export function syntheticScene(n: number, seed: number): Scene {
  let state = (seed >>> 0) || 1;
  const rnd = () => {
    state ^= (state << 13) >>> 0; state >>>= 0;
    state ^= state >>> 17; state >>>= 0;
    state ^= (state << 5) >>> 0; state >>>= 0;
    return (state & 0x00ffffff) / 0x01000000;
  };
  const scene: Scene = {
    n,
    pos: new Float32Array(n * 3),
    logScale: new Float32Array(n * 3),
    rot: new Float32Array(n * 4),
    opacity: new Float32Array(n),
    color: new Float32Array(n * 3),
  };
  for (let i = 0; i < n; i++) {
    const u = 2 * rnd() - 1;
    const phi = 6.2831853 * rnd();
    const rad = 0.5 * Math.cbrt(rnd());
    const sq = Math.sqrt(Math.max(0, 1 - u * u));
    scene.pos[i * 3 + 0] = rad * sq * Math.cos(phi);
    scene.pos[i * 3 + 1] = rad * sq * Math.sin(phi);
    scene.pos[i * 3 + 2] = rad * u;
    for (let k = 0; k < 3; k++) scene.logScale[i * 3 + k] = Math.log(0.02 + 0.02 * rnd());
    const q = [1 + rnd(), rnd(), rnd(), rnd()];
    const qn = Math.hypot(q[0], q[1], q[2], q[3]);
    for (let k = 0; k < 4; k++) scene.rot[i * 4 + k] = q[k] / qn;
    scene.opacity[i] = 0.6 + 0.4 * rnd();
    for (let k = 0; k < 3; k++) scene.color[i * 3 + k] = 0.2 + 0.6 * rnd();
  }
  return scene;
}

export function sceneBounds(scene: Scene): { center: [number, number, number]; extent: number } {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < scene.n; i++)
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], scene.pos[i * 3 + k]);
      hi[k] = Math.max(hi[k], scene.pos[i * 3 + k]);
    }
  return {
    center: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2],
    extent: Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]),
  };
}

/** f16 -> f32 (weights.bin loader). */
export function decodeHalf(u16: Uint16Array): Float32Array<ArrayBuffer> {
  const out = new Float32Array(u16.length);
  const buf = new ArrayBuffer(4);
  const dv = new DataView(buf);
  for (let i = 0; i < u16.length; i++) {
    const h = u16[i];
    const sign = (h & 0x8000) << 16;
    const exp = (h >> 10) & 0x1f;
    const mant = h & 0x3ff;
    let bits: number;
    if (exp === 0) {
      if (mant === 0) bits = sign;
      else {
        let e = 0, m = mant;
        while ((m & 0x400) === 0) { m <<= 1; e++; }
        bits = sign | ((127 - 15 - e + 1) << 23) | ((m & 0x3ff) << 13);
      }
    } else if (exp === 31) {
      bits = sign | 0x7f800000 | (mant << 13);
    } else {
      bits = sign | ((exp - 15 + 127) << 23) | (mant << 13);
    }
    dv.setUint32(0, bits >>> 0);
    out[i] = dv.getFloat32(0);
  }
  return out;
}
