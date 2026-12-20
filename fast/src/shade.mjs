// CPU port of the original fragment shader, used only to bake the still layers.
// Functions write their colour to `out` so that baking millions of samples allocates nothing.
import { PEG_RING, PEG_R, PIVOT, ARM, ARM_WIDE, ARM_TIP, FACE_IN, FACE_OUT } from './geometry.mjs';

export const out = new Float64Array(3);
const unit = (x, y, z) => { const l = Math.hypot(x, y, z); return [x / l, y / l, z / l]; };
export const KEY = unit(-0.50, 0.62, 0.62), FILL = unit(0.75, 0.15, 0.62);
export const KEY_E = [2.6, 0.91 * 2.6, 0.80 * 2.6];
export const CAST = [KEY[0] / KEY[2], KEY[1] / KEY[2]];
export const GOLD = [0.960, 0.520, 0.385], BRASS = [0.980, 0.640, 0.330], STEEL = [0.150, 0.150, 0.160];
export const PIN = [0.62, 0.62, 0.64];

const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
export const mix = (a, b, k) => a + (b - a) * k;
export const smooth = (a, b, x) => { const u = clamp((x - a) / (b - a), 0, 1); return u * u * (3 - 2 * u); };
const fract = x => x - Math.floor(x);
export const hash = (x, y) => fract(Math.sin(x * 12.9898 + y * 78.233) * 43758.5453);
export const grain = x => { const i = Math.floor(x); return mix(hash(i, 3), hash(i + 1, 3), smooth(0, 1, x - i)); };
const box = (x, y, bx, by) => {
  const dx = Math.abs(x) - bx, dy = Math.abs(y) - by;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0);
};
export const film = c => { c *= 1.15; return clamp(c * (2.51 * c + 0.03) / (c * (2.43 * c + 0.59) + 0.14), 0, 1); };

export function room(dx, dy, dz, rough) {
  const z = Math.max(dz, 0.08), qx = dx / z, qy = dy / z, s = 0.05 + 1.1 * rough;
  const soft = 2.6 * smooth(s, -s, box(qx + 1.15, qy - 1.35, 0.75, 0.55));
  const strip = 0.75 * smooth(s, -s, box(qx - 2.1, qy + 0.2, 0.22, 1.5));
  const low = 0.22 * smooth(s, -s, box(qx - 0.2, qy + 2.2, 1.6, 0.25));
  const ring = 0.42 * smooth(0.50 + s, 0.50 - s, Math.abs(Math.hypot(qx + 0.1, qy - 0.35) - 1.05));
  const up = smooth(-0.7, 0.9, dy);
  out[0] = mix(0.018, 0.17, up) + ring + soft + 0.72 * strip + low;
  out[1] = mix(0.016, 0.155, up) + 0.88 * ring + 0.90 * soft + 0.80 * strip + 0.66 * low;
  out[2] = mix(0.016, 0.14, up) + 0.75 * ring + 0.78 * soft + 0.95 * strip + 0.46 * low;
}

/** gain scales f0; n, v and t are unit vectors (t may be zero). */
export function metal(f0, gain, nx, ny, nz, vx, vy, vz, tx, ty, tz, rough, brush, lit) {
  let hx = vx + KEY[0], hy = vy + KEY[1], hz = vz + KEY[2], l = 1 / Math.hypot(hx, hy, hz);
  hx *= l; hy *= l; hz *= l;
  let gx = vx + FILL[0], gy = vy + FILL[1], gz = vz + FILL[2];
  l = 1 / Math.hypot(gx, gy, gz); gx *= l; gy *= l; gz *= l;
  const nl = Math.max(nx * KEY[0] + ny * KEY[1] + nz * KEY[2], 0), sr = Math.sqrt(rough);
  const spec = Math.pow(Math.max(nx * hx + ny * hy + nz * hz, 0), mix(420, 14, sr)) * mix(5, 0.7, sr);
  const a = tx * hx + ty * hy + tz * hz, b = tx * gx + ty * gy + tz * gz;
  const streak = Math.pow(Math.max(1 - a * a, 0), 60) + 0.22 * Math.pow(Math.max(1 - b * b, 0), 80);
  const nv = nx * vx + ny * vy + nz * vz, fresnel = 0.5 * Math.pow(1 - Math.max(nv, 0), 5);
  room(2 * nv * nx - vx, 2 * nv * ny - vy, 2 * nv * nz - vz, rough);
  const amb = mix(0.40, 1, lit), key = lit * nl * (spec + brush * streak + 0.02);
  for (let i = 0; i < 3; i++) out[i] = mix(f0[i] * gain, 1, fresnel) * (out[i] * amb + KEY_E[i] * key);
}

const bead = (r, c, w) => { const x = (r - c) / w; return w * Math.sqrt(Math.max(0, 1 - x * x)); };
export function height(r) {
  if (r > 0.972) return 0.070 + bead(r, 0.986, 0.014);
  if (r > 0.896) { const x = (r - 0.934) / 0.038; return 0.072 + 0.010 * (1 - x * x * x * x); }
  if (r > FACE_OUT) return 0.076 + bead(r, 0.883, 0.013);
  if (r > FACE_IN) return -0.05 * r * r;
  if (r > 0.200) return 0.030 + bead(r, 0.216, 0.016);
  if (r > 0.082) return 0.034 + 0.9 * (0.040 - r * r);
  const g = (r - 0.054) / 0.0035;
  return 0.084 + 0.016 * (1 - Math.pow(r / 0.083, 10)) - 0.0025 * Math.exp(-g * g);
}

// The pointer arm: signed distance, with the position along (armL) and across (armA) the blade.
export let armA = 0, armL = 0;
export function armShape(x, y, swing) {
  const s = Math.sin(swing), c = -Math.cos(swing), qy = y - PIVOT;
  armA = x * -c + qy * s; armL = x * s + qy * c;
  const k = clamp(armL / ARM, 0, 1);
  return Math.hypot(x - s * ARM * k, qy - c * ARM * k) - mix(ARM_WIDE, ARM_TIP, k);
}
export const plate = (x, y) => box(x, y - 1.162, 0.072, 0.040) - 0.020;

export function underPointer(x, y, swing, h) {
  const s = 0.004 + 0.16 * h;
  return smooth(-s, s, armShape(x + CAST[0] * h, y + CAST[1] * h, swing))
       * smooth(-s, s, plate(x + CAST[0] * (h + 0.01), y + CAST[1] * (h + 0.01)));
}

export function wallShade(x, y, under) {
  const drop = smooth(-0.12, 0.17, Math.hypot(x + CAST[0] * 0.14, y + CAST[1] * 0.14) - 1);
  const close = smooth(0, 0.10, Math.hypot(x, y) - 1);
  const ex = Math.min(x + 1.08, 1.08 - x), ey = Math.min(y + 1.09, 1.26 - y);
  return (1 - mix(0.14, 1, drop) * mix(0.45, 1, close) * mix(0.35, 1, under)) * smooth(0, 0.09, Math.min(ex, ey));
}

/** Rim and hub: every part that looks the same at any turn. `shade` is extra shadow (1 = none). */
export function turned(x, y, shade) {
  const r = Math.hypot(x, y), ex = x / Math.max(r, 1e-4), ey = y / Math.max(r, 1e-4);
  let vx = -x, vy = 0.15 - y, vz = 3.6, l = 1 / Math.hypot(vx, vy, vz); vx *= l; vy *= l; vz *= l;
  const slope = clamp((height(r + 0.0007) - height(r - 0.0007)) / 0.0014, -4, 4);
  l = 1 / Math.hypot(slope, 1);
  const nx = -slope * ex * l, ny = -slope * ey * l, nz = l, fine = grain(r * 1400) - 0.5;
  let k = 1;
  if (r > 0.972 || (r > FACE_OUT && r <= 0.896)) metal(GOLD, 1, nx, ny, nz, vx, vy, vz, ey, -ex, 0, 0.07, 0.10, shade);
  else if (r > 0.896) {
    const q = 1 / Math.hypot(1, 0.06 * fine);
    metal(STEEL, 1 + 0.35 * fine, nx, ny, nz, vx, vy, vz, ey * q, -ex * q, 0.06 * fine * q, 0.30, 1.15, shade);
    k = mix(0.45, 1, smooth(0, 0.007, Math.min(0.972 - r, r - 0.896)));
  } else if (r > 0.200) metal(GOLD, 1, nx, ny, nz, vx, vy, vz, ey, -ex, 0, 0.10, 0.10, shade);
  else if (r > 0.082) {
    const lit = shade * mix(0.25, 1, smooth(0.070, 0.095, Math.hypot(x + CAST[0] * 0.045, y + CAST[1] * 0.045)));
    metal(STEEL, 1 + 0.35 * fine, nx, ny, nz, vx, vy, vz, ey, -ex, 0, 0.28, 1.15, lit);
    k = mix(0.4, 1, smooth(0, 0.010, Math.min(0.200 - r, r - 0.082)));
  } else metal(GOLD, 1 + 0.25 * fine, nx, ny, nz, vx, vy, vz, ey, -ex, 0, 0.20, 0.85, 1);
  if (k !== 1) { out[0] *= k; out[1] *= k; out[2] *= k; }
}

/** One peg seen at screen angle `at`, sampled at p. Returns false where the peg does not cover p. */
export function peg(x, y, at) {
  const sx = Math.sin(at), sy = Math.cos(at), fx = x - PEG_RING * sx, fy = y - PEG_RING * sy;
  let vx = -x, vy = 0.15 - y, vz = 3.6, l = 1 / Math.hypot(vx, vy, vz); vx *= l; vy *= l; vz *= l;
  const ux = (fx - sx * 0.021) / PEG_R, uy = (fy - sy * 0.021) / PEG_R, uu = ux * ux + uy * uy;
  if (uu < 1) {
    const nz = 0.35 + Math.sqrt(1 - uu); l = 1 / Math.hypot(ux, uy, nz);
    metal(BRASS, 1, ux * l, uy * l, nz * l, vx, vy, vz, 0, 0, 0, 0.10, 0, 1);
    return true;
  }
  const up = clamp(fx * sx + fy * sy, 0, 0.021);
  if (Math.hypot(fx - sx * up, fy - sy * up) >= PEG_R) return false;
  const side = (fx * sy - fy * sx) / PEG_R, back = Math.sqrt(Math.max(0, 1 - side * side));
  const mx = sy * side - sx * back, my = -sx * side - sy * back;
  l = 1 / Math.hypot(mx, my, 0.25);
  metal(BRASS, 1, mx * l, my * l, 0.25 * l, vx, vy, vz, 0, 0, 0, 0.16, 0, pegShadow(-fx, -fy, 0.135 - height(Math.hypot(x, y))));
  out[0] *= 0.8; out[1] *= 0.8; out[2] *= 0.8;
  return true;
}

/** Light left by a peg whose foot is at (qx, qy) from the point, for a surface h below the peg's top. */
export function pegShadow(qx, qy, h) {
  const rx = CAST[0] * h, ry = CAST[1] * h;
  const along = clamp((qx * rx + qy * ry) / (rx * rx + ry * ry), 0, 1), s = 0.002 + 0.012 * along;
  return mix(0.16, 1, smooth(-s, s, Math.hypot(qx - rx * along, qy - ry * along) - PEG_R));
}

/** The fixed mount and the sprung blade. Returns false where neither covers p. */
export function pointer(x, y, swing) {
  let vx = -x, vy = 0.15 - y, vz = 3.5, l = 1 / Math.hypot(vx, vy, vz); vx *= l; vy *= l; vz *= l;
  const d = armShape(x, y, swing), across = armA, along = armL;
  if (d < 0) {
    const ax = Math.cos(swing), ay = Math.sin(swing), qy = y - PIVOT, pin = Math.hypot(x, qy);
    if (pin < 0.019) {
      const nx = x / 0.019 * 0.9, ny = qy / 0.019 * 0.9; l = 1 / Math.hypot(nx, ny, 0.6);
      metal(PIN, 1, nx * l, ny * l, 0.6 * l, vx, vy, vz, 0, 0, 0, 0.14, 0, 1);
      return true;
    }
    const side = clamp(across / 0.0025, -1, 1) * (0.30 + 0.9 * smooth(-0.005, 0, d)), fine = grain(across * 1500) - 0.5;
    l = 1 / Math.hypot(side, 1);
    const q = 1 / Math.hypot(1, 0.25 * fine);
    metal(GOLD, 1 + 0.12 * fine, ax * side * l, ay * side * l, l, vx, vy, vz, ay * q, -ax * q, 0.25 * fine * q, 0.16, 0.30, 1);
    const k = (0.80 + 0.55 * smooth(0, 0.30, along))
            * mix(0.35, 1, smooth(0.018, 0.026, Math.hypot(x + CAST[0] * 0.006, qy + CAST[1] * 0.006)));
    out[0] *= k; out[1] *= k; out[2] *= k;
    return true;
  }
  const m = plate(x, y);
  if (m >= 0) return false;
  const rim = smooth(-0.012, 0, m) * 1.2, gx = (plate(x + 0.001, y) - m) / 0.001 * rim, gy = (plate(x, y + 0.001) - m) / 0.001 * rim;
  l = 1 / Math.hypot(gx, gy, 1);
  const lit = smooth(-0.006, 0.006, armShape(x + CAST[0] * 0.022, y + CAST[1] * 0.022, swing));
  metal(m > -0.0045 ? GOLD : STEEL, 1, gx * l, gy * l, l, vx, vy, vz, 1, 0, 0, 0.22, 0.6, mix(0.2, 1, lit));
  return true;
}
