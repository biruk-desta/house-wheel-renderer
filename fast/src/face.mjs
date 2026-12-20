// The turning face as two polar textures (rows = radius, columns = angle), plus motion-blurred copies.
//   A: lacquer colour r, g, b (square root, scaled) and brushed grain
//   B: ivory, left flank of gold, right flank of gold, shadow thrown by raised parts
import { TAU, SCALE, FACE_IN, FACE_OUT } from './geometry.mjs';
import { ROWS, ROWS_PER_PX, ROW0 } from './bake.mjs';
import { grain, smooth } from './shade.mjs';
import { nameArt, R } from './labels.mjs';

export const PALETTE = ['#7c0f22', '#80500f', '#412078', '#123b7c', '#0b5836', '#8c3310', '#0b535e', '#6b1748'];
export const HUE_MAX = 0.30;
export const NA = 4096;

export function colourIndex(slot, count) {
  // Going round the palette must not put equal colours side by side where the circle closes.
  return count > 1 && slot === count - 1 && slot % 8 === 0 ? 3 : slot % 8;
}

/** Fills A and B, each ROWS x (NA + 1) packed texels; the last column repeats the first. */
export function buildFace(labels, A, B) {
  const count = labels.length, slice = TAU / count, stride = NA + 1, art = nameArt(labels), ink8 = art.data;
  const hues = labels.map((_, i) => [1, 3, 5].map(k => (parseInt(PALETTE[colourIndex(i, count)].slice(k, k + 2), 16) / 255) ** 2.2));
  const inset = Math.min(0.030, 0.11 * slice), W2 = 2 * R;

  const ray = new Float64Array(NA), sum = new Float64Array(3 * NA + 1), line = new Float64Array(NA);
  for (let j = 0; j < NA; j++) {                              // averaged over the texel: the finest grain is below one texel
    for (let s = 0; s < 4; s++) { const a = (j + (s + 0.5) / 4 - 0.5) / NA * TAU; ray[j] += (grain((a + TAU) * 190) * 0.6 + grain((a + TAU) * 61) * 0.4 - 0.5) / 4; }
  }
  // Average of a row over `w` columns centred on each column.
  const soften = (from, to, w) => {
    if (w <= 1) { to.set(from); return; }
    sum[0] = 0;
    for (let j = 0; j < 3 * NA; j++) sum[j + 1] = sum[j] + from[j % NA];
    const at = x => { const i = Math.floor(x); return sum[i] + (sum[i + 1] - sum[i]) * (x - i); };
    for (let j = 0; j < NA; j++) to[j] = (at(j + NA + 0.5 + w / 2) - at(j + NA + 0.5 - w / 2)) / w;
  };
  const sinA = new Float64Array(NA), cosA = new Float64Array(NA), slot = new Uint8Array(NA), side = new Float64Array(NA);
  for (let j = 0; j < NA; j++) {
    const a = j / NA * TAU, s = a / slice, id = Math.min(count - 1, Math.floor(s)), d = (s - id < 0.5 ? s - id : s - id - 1) * slice;
    sinA[j] = Math.sin(a) * R; cosA[j] = Math.cos(a) * R; slot[j] = id;
    side[j] = Math.abs(d) >= Math.PI / 2 ? Math.sign(d) : Math.sin(d);
  }
  const rays = new Float64Array(NA), inks = new Float64Array(NA), px = 1 / SCALE, HALF = 0.0062;
  const cover = (lo, hi) => Math.max(0, Math.min(1, (hi - lo) / px));
  const lineAt = v => smooth(0.0024, 0.0012, Math.abs(v - inset));
  for (let row = 0; row < ROWS; row++) {
    const r = ROW0 + row / ROWS_PER_PX / SCALE, columns = NA / TAU / (r * SCALE);      // columns per finished pixel
    soften(ray, rays, columns);
    let any = 0;
    for (let j = 0; j < NA; j++) {
      let v = 0;
      for (let s = -1; s <= 1; s++) {
        const q = r + s * px / 3, x = R + q * sinA[j], y = R - q * cosA[j], xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, o = 4 * (yi * W2 + xi);
        v += (ink8[o] * (1 - fx) + ink8[o + 4] * fx) * (1 - fy) + (ink8[o + 4 * W2] * (1 - fx) + ink8[o + 4 * W2 + 4] * fx) * fy;
      }
      line[j] = v / 765; any += v;
    }
    if (any) soften(line, inks, columns); else inks.fill(0);
    const wall = Math.min(FACE_OUT - r, r - FACE_IN), o = row * stride;
    for (let j = 0; j < NA; j++) {
      const e = r * side[j], h = hues[slot[j]], g = 1 + 0.16 * rays[j], d = Math.abs(e);
      const left = cover(Math.max(e - px / 2, -HALF), Math.min(e + px / 2, 0)), right = cover(Math.max(e - px / 2, 0), Math.min(e + px / 2, HALF));
      const n = Math.min(d, wall), ivory = inks[j];
      const trim = Math.abs(n - inset) < 0.005 ? (lineAt(n - px / 3) + lineAt(n) + lineAt(n + px / 3)) / 3 * (1 - ivory) / 2 : 0;
      const shade = Math.max(0.62 * ivory, d < 0.010 ? 0.55 * (1 - smooth(0.004, 0.010, d)) : 0);
      const q = c => Math.round(255 * Math.sqrt(h[c] * g / HUE_MAX));
      A[o + j] = q(0) | q(1) << 8 | q(2) << 16 | Math.round(128 + 200 * rays[j]) << 24;
      B[o + j] = Math.round(255 * ivory) | Math.round(255 * Math.min(1, left + trim)) << 8 | Math.round(255 * Math.min(1, right + trim)) << 16 | Math.round(255 * shade) << 24;
    }
    A[o + NA] = A[o]; B[o + NA] = B[o];
  }
  return art.layout;
}

/** Half as many columns. */
export function halve(from, columns, to) {
  const wide = columns + 1, half = columns / 2, narrow = half + 1;
  for (let row = 0; row < ROWS; row++) for (let j = 0; j <= half; j++) {
    const i = row * wide, p = from[i + (j ? 2 * j - 1 : columns - 1)], q = from[i + 2 * j], r = from[i + (2 * j + 1) % columns];
    let v = 0;
    for (let s = 0; s < 32; s += 8) v |= ((p >>> s & 255) + 2 * (q >>> s & 255) + (r >>> s & 255) + 2 >> 2) << s;
    to[row * narrow + j] = v;
  }
}

/** At full speed the original also softens the letters along the radius; this is that, for texture B. */
export function softenRows(from, columns, to, reach = 4) {
  const stride = columns + 1, sum = new Int32Array(4 * stride), size = 2 * reach + 1;
  const add = (row, sign) => {
    const o = Math.max(0, Math.min(ROWS - 1, row)) * stride;
    for (let j = 0; j < stride; j++) for (let c = 0; c < 4; c++) sum[4 * j + c] += sign * (from[o + j] >>> 8 * c & 255);
  };
  for (let r = -reach - 1; r < reach; r++) add(r, 1);
  for (let row = 0; row < ROWS; row++) {
    add(row + reach, 1); add(row - reach - 1, -1);
    for (let j = 0, o = row * stride; j < stride; j++) to[o + j] = sum[4 * j] / size | (sum[4 * j + 1] / size) << 8 | (sum[4 * j + 2] / size) << 16 | (sum[4 * j + 3] / size) << 24;
  }
}
