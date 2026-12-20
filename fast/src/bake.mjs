// Bakes everything that does not depend on the names, the winner or the number of slices, into assets/.
// The asset ships with the module. `npm run bake` rebuilds it after a change to shade.mjs or geometry.mjs.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { WIDTH as W, HEIGHT as H, SCALE, TAU, PEG_RING, FACE_IN, FACE_OUT, toX, toY } from './geometry.mjs';
import * as S from './shade.mjs';
const { out, mix, smooth, film, CAST, KEY, FILL, KEY_E, GOLD } = S;

const ASSET = fileURLToPath(new URL(`../assets/static-${W}x${H}.bin.gz`, import.meta.url));

export const ROWS_PER_PX = 2, ROW0 = FACE_IN - 0.02;          // polar textures: radius of row 0
export const ROWS = Math.ceil((FACE_OUT + 0.02 - ROW0) * SCALE * ROWS_PER_PX);
export const ANG = 1 << 20;                                   // fixed-point full circle
export const SHADOW = 0.0115;                                 // how far raised parts throw their shadow
export const PEG_BINS = 256, PEG_PATCH = 50, PEG_ZOOM = 2;    // 25 px patch at double size
export const ARM_FROM = -0.30, ARM_STEP = 0.02, ARM_BINS = 49;
export const LIGHT = 16000, LEAN = 4000;                     // fixed-point scales the kernel undoes
const Q = 65535;

function background(px, py) {
  const d = Math.hypot((px / W - 0.38) / 0.75, (py / H - 0.30) / 0.60);
  const A = [255, 214, 228], B = [247, 178, 202], C = [232, 140, 174];
  const wall = d < 0.55 ? A.map((a, i) => mix(a, B[i], d / 0.55)) : B.map((b, i) => mix(b, C[i], Math.min(1, (d - 0.55) / 0.45)));
  let star = 0;                                               // white sparkles: x, y and size in pixels
  for (const [x, y, size] of [[62, 112, 20], [104, 60, 9], [30, 172, 8], [652, 96, 23], [610, 50, 9], [694, 160, 9], [48, 712, 22], [92, 756, 9], [22, 654, 8], [668, 704, 20], [628, 752, 9], [700, 648, 8]]) {
    const q = (Math.sqrt(Math.abs(px - x)) + Math.sqrt(Math.abs(py - y))) / Math.sqrt(size), glow = Math.hypot(px - x, py - y) / size;
    star = Math.max(star, smooth(1.0, 0.62, q), 0.30 * smooth(1.1, 0, glow));
  }
  return wall.map((c, i) => mix(c, 255, star));
}
const TINT = [0.50, 1.15, 0.85];                              // a rosy shadow: red is dimmed least, so pink never turns grey
const gamma = v => Math.pow(v, 1 / 2.2);
const lumFilm = (r, g, b) => 0.2126 * film(r) + 0.7152 * film(g) + 0.0722 * film(b);

export function bake() {
  const L = {}, N = W * H, SPP = 16, jx = [], jy = [];
  for (let i = 0; i < SPP; i++) { jx.push((0.754878 * i + 0.5) % 1); jy.push((0.569840 * i + 0.5) % 1); }

  // ---- still picture: wall, rim and hub, without pegs, pointer or coloured face
  const base = L.base = new Uint32Array(N);                   // finished 8-bit pixels
  const ringPix = [], ringLit = [], ringDark = [], facePix = [], faceCover = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const cx = toX(x + 0.5), cy = toY(y + 0.5), rc = Math.hypot(cx, cy), px = 0.75 / SCALE;
    const inFace = rc > FACE_IN + px && rc < FACE_OUT - px;
    let sr = 0, sg = 0, sb = 0, solid = 0, shade = 0, face = 0, dr = 0, dg = 0, db = 0;
    if (inFace) face = SPP;
    else if (rc > 1 + px) { shade = SPP * S.wallShade(cx, cy, 1); }
    else for (let i = 0; i < SPP; i++) {
      const X = toX(x + jx[i]), Y = toY(y + jy[i]), r = Math.hypot(X, Y);
      if (r > FACE_IN && r <= FACE_OUT) { face++; continue; }
      if (r >= 1) { shade += S.wallShade(X, Y, 1); continue; }
      S.turned(X, Y, 1); solid++; sr += film(out[0]); sg += film(out[1]); sb += film(out[2]);
      if (rc > FACE_OUT) { S.turned(X, Y, 0.16); dr += film(out[0]); dg += film(out[1]); db += film(out[2]); }
    }
    const i = y * W + x, n = SPP - face;
    if (n) {
      const bg = background(x + 0.5, y + 0.5), a = solid / n, dither = S.hash(x + 0.5, H - y - 0.5) - 0.5;
      const c = [sr, sg, sb].map((v, k) => Math.max(0, Math.min(255, Math.round(255 * a * gamma(v / Math.max(solid, 1)) + bg[k] * (1 - a - TINT[k] * shade / n) + dither))));
      base[i] = (c[0] | c[1] << 8 | c[2] << 16 | 255 << 24) >>> 0;
    }
    if (face) { facePix.push(i); faceCover.push(Math.round(255 * face / SPP)); }
    if (rc > FACE_OUT && solid === SPP) {
      ringPix.push(i);
      ringLit.push(sr / SPP * Q, sg / SPP * Q, sb / SPP * Q);
      ringDark.push(dr / SPP * Q, dg / SPP * Q, db / SPP * Q);
    }
  }
  L.ringPix = Uint32Array.from(ringPix); L.ringLit = Uint16Array.from(ringLit); L.ringDark = Uint16Array.from(ringDark);

  // ---- light falling on the coloured face, fixed on screen while the slices turn beneath it
  const n = facePix.length;
  L.facePix = Uint32Array.from(facePix); L.faceCover = Uint8Array.from(faceCover);
  // Two 32-byte records per pixel, laid out as assembly/kernel.ts reads them.
  L.hot = new Int16Array(16 * n); L.cold = new Int16Array(16 * n);
  const hot = L.hot, cold = L.cold, gold = new Uint16Array(cold.buffer), where = new Uint32Array(hot.buffer);
  L.faceDark = new Uint8Array(n);                             // what is left of the light in a peg's shadow
  const castLen = Math.hypot(CAST[0], CAST[1]), ux = CAST[0] / castLen * SHADOW, uy = CAST[1] / castLen * SHADOW;
  const A = [0, 0, 0, 0, 0, 0];
  for (let j = 0, o = 0; j < n; j++, o += 16) {
    const i = facePix[j], x = toX(i % W + 0.5), y = toY((i / W | 0) + 0.5);
    const rr = Math.hypot(x, y), r = Math.max(FACE_IN + 1e-4, Math.min(FACE_OUT - 1e-4, rr)), ex = x / rr, ey = y / rr;
    let vx = -x, vy = 0.15 - y, vz = 3.6, l = 1 / Math.hypot(vx, vy, vz); vx *= l; vy *= l; vz *= l;
    l = 1 / Math.hypot(0.1 * r, 1);
    const nx = 0.1 * r * ex * l, ny = 0.1 * r * ey * l, nz = l, tx = ey, ty = -ex;
    const lit = (1 - smooth(FACE_OUT - 0.022, FACE_OUT + 0.016, Math.hypot(x + CAST[0] * 0.088, y + CAST[1] * 0.088)))
              * smooth(FACE_IN - 0.020, FACE_IN + 0.012, Math.hypot(x + CAST[0] * 0.050, y + CAST[1] * 0.050));
    const corner = mix(0.42, 1, smooth(0, 0.050, FACE_OUT - r)) * mix(0.45, 1, smooth(0, 0.040, r - FACE_IN));
    const nl = Math.max(0, nx * KEY[0] + ny * KEY[1] + nz * KEY[2]);
    const hl = 1 / Math.hypot(vx + KEY[0], vy + KEY[1], vz + KEY[2]), gl = 1 / Math.hypot(vx + FILL[0], vy + FILL[1], vz + FILL[2]);
    for (let s = 0; s < 2; s++) {                             // two leanings of the brushed grain
      const lean = 0.22 * (s ? 0.2 : -0.2), q = 1 / Math.hypot(1, lean), ax = (ex + tx * lean) * q, ay = (ey + ty * lean) * q;
      const a = (ax * (vx + KEY[0]) + ay * (vy + KEY[1])) * hl, b = (ax * (vx + FILL[0]) + ay * (vy + FILL[1])) * gl;
      const sun = Math.pow(1 - a * a, 26), sun2 = Math.pow(1 - b * b, 40), k = lit * nl * (0.24 + 0.90 * sun);
      A[3 * s] = (KEY_E[0] * k + 0.80 * 0.34 * sun2 + 0.3) * corner;
      A[3 * s + 1] = (KEY_E[1] * k + 0.86 * 0.34 * sun2 + 0.25) * corner;
      A[3 * s + 2] = (KEY_E[2] * k + 0.34 * sun2 + 0.28) * corner;
    }
    for (let c = 0; c < 3; c++) hot[o + 4 + c] = Math.min(32767, Math.sqrt((A[c] + A[c + 3]) / 2) * LIGHT);
    hot[o + 7] = Math.max(-32767, Math.min(32767, (A[4] - A[1]) / (0.2 * (A[1] + A[4])) * LEAN));      // change of light per unit of grain
    const nv = nx * vx + ny * vy + nz * vz;
    S.room(2 * nv * nx - vx, 2 * nv * ny - vy, 2 * nv * nz - vz, 0.10);
    for (let c = 0; c < 3; c++) hot[o + 8 + c] = out[c] * 0.045 * mix(0.3, 1, lit) * 16384;
    // How much darker a mid-toned slice gets when a peg blocks the key light here.
    const key = KEY_E[1] * lit * nl * 0.45 * corner, amb = (0.08 + 0.1) * corner;
    L.faceDark[j] = Math.round(255 * film(0.12 * (amb + key * 0.16) + 0.01) / film(0.12 * (amb + key) + 0.01));
    const iv = mix(0.15, 0.36, lit) * nl, dim = mix(0.75, 1, corner);
    [0.97, 0.9, 0.84].forEach((v, c) => { cold[o + c] = v * (KEY_E[c] * iv + 0.95) * dim * 16384; });
    for (let s = 0; s < 2; s++) {                             // the two flanks of a half-round gold rib
      let a0 = 0, a1 = 0, a2 = 0;
      for (const u0 of [0.17, 0.5, 0.83]) {
        const u = (s ? u0 : -u0) * 1.3, q = 1 / Math.hypot(u, 1);
        S.metal(GOLD, mix(0.6, 1, corner), tx * u * q, ty * u * q, q, vx, vy, vz, ex, ey, 0, 0.14, 0.12, lit);
        a0 += film(out[0]); a1 += film(out[1]); a2 += film(out[2]);
      }
      gold[o + 4 + 4 * s] = a0 / 3 * Q; gold[o + 5 + 4 * s] = a1 / 3 * Q; gold[o + 6 + 4 * s] = a2 / 3 * Q;
    }
    const ang = (px, py) => Math.floor(((Math.atan2(px, py) / TAU + 1) % 1) * ANG) & (ANG - 1);
    const row = q => Math.max(0, Math.min(ROWS - 1, Math.round((q - ROW0) * SCALE * ROWS_PER_PX)));
    const r0 = row(rr), a0 = ang(x, y);
    where[o / 2] = r0 << 20 | a0; where[o / 2 + 6] = 4 * i;
    hot[o + 2] = ang(x + ux, y + uy) - a0 << 12 >> 12; hot[o + 3] = row(Math.hypot(x + ux, y + uy)) - r0;       // this point's shadow caster
  }

  // ---- one peg, seen from every direction (film-space colour and coverage)
  L.peg = new Uint16Array(PEG_BINS * PEG_PATCH * PEG_PATCH * 4);
  for (let b = 0, o = 0; b < PEG_BINS; b++) {
    const at = b / PEG_BINS * TAU, fx = PEG_RING * Math.sin(at), fy = PEG_RING * Math.cos(at);
    for (let v = 0; v < PEG_PATCH; v++) for (let u = 0; u < PEG_PATCH; u++, o += 4) {
      const sx = ((u + 0.5) - PEG_PATCH / 2) / PEG_ZOOM / SCALE, sy = -((v + 0.5) - PEG_PATCH / 2) / PEG_ZOOM / SCALE;
      if (Math.hypot(sx, sy) > 0.038) continue;
      for (let i = 0; i < 4; i++) {
        const e = 0.5 / SCALE;
        if (!S.peg(fx + sx + ((i & 1) - 0.5) * e, fy + sy + ((i >> 1) - 0.5) * e, at)) continue;
        L.peg[o] += film(out[0]) * Q / 4; L.peg[o + 1] += film(out[1]) * Q / 4; L.peg[o + 2] += film(out[2]) * Q / 4; L.peg[o + 3] += Q / 4 | 0;
      }
    }
  }

  // ---- the mount and blade at each swing, with the shadow they throw: colour plus what still shows through
  const start = [0], aPix = [], aCol = [];
  const x0 = Math.floor(W / 2 - 0.24 * SCALE), x1 = Math.ceil(W / 2 + 0.42 * SCALE), y1 = Math.ceil(H / 2 + (0.085 - 0.60) * SCALE);
  const region = [];
  for (let y = 0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const X = toX(x + 0.5), Y = toY(y + 0.5), r = Math.hypot(X, Y);
    const q = { i: y * W + x, x, y, X, Y, r, h: r < 1 ? 0.135 - S.height(r) : 0.07 };
    if (r >= 1) q.wall = TINT.map(t => 1 - t * S.wallShade(X, Y, 1));
    else {
      const face = r > FACE_IN && r <= FACE_OUT;
      const litAt = face ? 1 - smooth(FACE_OUT - 0.022, FACE_OUT + 0.016, Math.hypot(X + CAST[0] * 0.088, Y + CAST[1] * 0.088)) : 1;
      const tone = k => {
        if (face) { const v = 0.12 * (0.18 + 0.64 * litAt * k) + 0.01; return [v, v, v]; }
        S.turned(X, Y, k); return [...out];
      };
      q.lit = tone(1); q.dark = tone(0); q.full = lumFilm(...q.lit);
    }
    region.push(q);
  }
  for (let b = 0; b < ARM_BINS; b++) {
    const swing = ARM_FROM + b * ARM_STEP;
    for (const q of region) {
      const under = S.underPointer(q.X, q.Y, swing, q.h);
      let through = 1, rosy = [0, 0, 0];                     // rosy: the red and blue a tinted shadow on the wall lets past
      if (under < 0.999 && q.r >= 1) {
        const f = TINT.map((t, k) => Math.pow((1 - t * S.wallShade(q.X, q.Y, under)) / q.wall[k], 2.2)); through = Math.min(...f);
        rosy = f.map((v, k) => (v - through) * Math.pow((base[q.i] >>> 8 * k & 255) / 255, 2.2));
      } else if (under < 0.999) through = lumFilm(mix(q.dark[0], q.lit[0], under), mix(q.dark[1], q.lit[1], under), mix(q.dark[2], q.lit[2], under)) / q.full;
      let a = 0, c0 = 0, c1 = 0, c2 = 0;
      if (S.armShape(q.X, q.Y, swing) < 0.004 || S.plate(q.X, q.Y) < 0.004) for (let i = 0; i < SPP; i++) {
        if (S.pointer(toX(q.x + jx[i]), toY(q.y + jy[i]), swing)) { a++; c0 += film(out[0]); c1 += film(out[1]); c2 += film(out[2]); }
      }
      through *= 1 - a / SPP;
      if (through > 0.996) continue;
      const open = 1 - a / SPP;
      aPix.push(q.i); aCol.push((c0 / SPP + rosy[0] * open) * Q, (c1 / SPP + rosy[1] * open) * Q, (c2 / SPP + rosy[2] * open) * Q, through * Q);
    }
    start.push(aPix.length);
  }
  L.armStart = Uint32Array.from(start); L.armPix = Uint32Array.from(aPix); L.armCol = Uint16Array.from(aCol);
  return L;
}

const TYPES = { Uint8Array, Int16Array, Uint16Array, Uint32Array };
function pack(L) {
  const index = {}; let at = 0;
  for (const [k, a] of Object.entries(L)) { index[k] = [a.constructor.name, at, a.length]; at += Math.ceil(a.byteLength / 16) * 16; }
  const head = Buffer.from(JSON.stringify(index)), buf = Buffer.alloc(4096 + at);
  buf.writeUInt32LE(head.length, 0); head.copy(buf, 4);
  for (const [k, a] of Object.entries(L)) Buffer.from(a.buffer, a.byteOffset, a.byteLength).copy(buf, 4096 + index[k][1]);
  return gzipSync(buf, { level: 9 });
}

export function loadLayers() {
  if (!existsSync(ASSET)) return bake();                      // slower by some seconds, same picture
  const buf = gunzipSync(readFileSync(ASSET)), L = {};
  const own = buf.byteOffset % 16 ? Uint8Array.from(buf) : buf;
  for (const [k, [type, at, length]] of Object.entries(JSON.parse(buf.subarray(4, 4 + buf.readUInt32LE(0)).toString()))) L[k] = new TYPES[type](own.buffer, own.byteOffset + 4096 + at, length);
  return L;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const t = performance.now(), asset = pack(bake()); writeFileSync(ASSET, asset);
  console.log(`baked ${ASSET} in ${((performance.now() - t) / 1000).toFixed(1)} s, ${(asset.length / 1e6).toFixed(1)} MB`);
}
