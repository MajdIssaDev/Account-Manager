// Orbit camera — a direct port of native/src/camera.h (column-major matrices,
// camera frame x-right / y-down / z-forward, projection with z in [0,1]).

export type Vec3 = [number, number, number];

export function sub(a: Vec3, b: Vec3): Vec3 { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
export function add(a: Vec3, b: Vec3): Vec3 { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
export function scale(a: Vec3, s: number): Vec3 { return [a[0] * s, a[1] * s, a[2] * s]; }
export function dot(a: Vec3, b: Vec3): number { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
export function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
export function normalize(a: Vec3): Vec3 {
  const l = Math.hypot(a[0], a[1], a[2]);
  return l > 1e-8 ? scale(a, 1 / l) : [0, 0, 1];
}

/** Column-major 4x4 multiply: r = a * b. */
export function mat4Mul(a: Float32Array, b: Float32Array): Float32Array {
  const r = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let row = 0; row < 4; row++) {
      let acc = 0;
      for (let k = 0; k < 4; k++) acc += a[k * 4 + row] * b[c * 4 + k];
      r[c * 4 + row] = acc;
    }
  return r;
}

export class OrbitCamera {
  target: Vec3 = [0, 0, 0];
  yaw = 0.6;
  pitch = 0.3;
  distance = 3;
  fovY = (60 * Math.PI) / 180;
  znear = 0.01;
  zfar = 100;
  /** COLMAP-style scenes are usually y-down; +1 flips to y-up worlds. */
  upSign = -1;

  eye(): Vec3 {
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    const dir: Vec3 = [cp * sy, sp * -this.upSign, cp * cy];
    return sub(this.target, scale(dir, this.distance));
  }

  basis(): { right: Vec3; down: Vec3; forward: Vec3 } {
    const forward = normalize(sub(this.target, this.eye()));
    const worldUp: Vec3 = [0, this.upSign, 0];
    const right = normalize(cross(forward, worldUp));
    const down = cross(forward, right);
    return { right, down, forward };
  }

  view(): Float32Array {
    const { right, down, forward } = this.basis();
    const e = this.eye();
    const m = new Float32Array(16);
    const rows = [right, down, forward];
    for (let row = 0; row < 3; row++)
      for (let col = 0; col < 3; col++) m[col * 4 + row] = rows[row][col];
    m[12] = -dot(right, e);
    m[13] = -dot(down, e);
    m[14] = -dot(forward, e);
    m[15] = 1;
    return m;
  }

  proj(aspect: number): Float32Array {
    const tanY = Math.tan(this.fovY / 2);
    const tanX = tanY * aspect;
    const m = new Float32Array(16);
    m[0] = 1 / tanX;
    m[5] = 1 / tanY;
    m[10] = this.zfar / (this.zfar - this.znear);
    m[11] = 1;
    m[14] = -(this.zfar * this.znear) / (this.zfar - this.znear);
    return m;
  }

  viewProj(aspect: number): Float32Array { return mat4Mul(this.proj(aspect), this.view()); }
  tanFovY(): number { return Math.tan(this.fovY / 2); }
}
