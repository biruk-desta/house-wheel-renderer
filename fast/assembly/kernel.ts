// The per-pixel loops. Built with `npm run kernel`; the result (src/kernel.wasm) is checked in, so renders need no compiler.
// Pointers are byte offsets into one shared memory that compose.mjs lays out.
const MASK: i32 = 0xfffff;

// Constants are stored once by prepare() and read into locals before each loop. Written as literals, the engine builds every
// one of them again for every pixel, which cost more than the arithmetic itself.
const CONSTANTS: usize = memory.data(16 * 30, 16);
function hold(at: i32, v: v128): void { v128.store(CONSTANTS + (<usize>at << 4), v); }
// @ts-ignore
@inline function held(at: i32): v128 { return v128.load(CONSTANTS + (<usize>at << 4)); }

// @ts-ignore
@inline function film(c: v128, c115: v128, c251: v128, c003: v128, c243: v128, c059: v128, c014: v128, one: v128): v128 {
  const x = f32x4.mul(c, c115);
  const top = f32x4.mul(x, f32x4.add(f32x4.mul(x, c251), c003));
  const low = f32x4.add(f32x4.mul(x, f32x4.add(f32x4.mul(x, c243), c059)), c014);
  return f32x4.pmin(f32x4.div(top, low), one);
}

/** Four pixels at a time, with the same single-precision steps in the same order as one at a time, so the result is identical.
 *  hot, 112 bytes: u32x4 row<<20|angle, u32x4 pixel offset, then i16x4 each: shadow angle, shadow row, light r g b, lean, sheen r g b, pad.
 *  cold, 80 bytes: i16x4 each ivory r g b, u16x4 each left gold r g b, right gold r g b, pad. arrange() makes both.
 *  level: per-column brightness, or 0. */
export function face(hot: usize, cold: usize, n: i32, A: usize, B: usize, stride: i32, shift: i32, back: i32, frame: usize,
                     gamma: usize, crisp: i32, level: usize, count: f32, scale: f32, leanScale: f32, ribRows: f32): void {
  const down = shift - 8, scales = f32x4.splat(scale), leans = f32x4.splat(leanScale), backs = i32x4.splat(back), strides = i32x4.splat(stride), q14 = held(0);
  const c115 = held(1), c251 = held(2), c003 = held(3), c243 = held(4), c059 = held(5), c014 = held(6), unit = held(7), c4095 = held(8);
  const mask = held(16), bytes = held(17), low = held(18), raised = held(19), wholes = held(20), middle = held(21), part256 = held(22), one = held(23), ff = held(24), zero = i32x4.splat(0);
  const plainGold = f32x4.splat(<f32>(<f32>1 * <f32>(1.0 / 65280.0)) / <f32>65535.0);
  for (let j = 0; j < n; j += 4, hot += 112, cold += 80) {
    const key = v128.load(hot), row = i32x4.shr_u(key, 20), a = v128.and(i32x4.sub(key, backs), mask), column = i32x4.shr_u(a, shift);
    const at = i32x4.shl(i32x4.add(i32x4.mul(row, strides), column), 2), at01 = i64x2.extract_lane(at, 0), at23 = i64x2.extract_lane(at, 1);
    const i0 = <usize>at01, i1 = <usize>(at01 >>> 32), i2 = <usize>at23, i3 = <usize>(at23 >>> 32);
    const f = v128.and(i32x4.shr_u(a, down), ff), far = v128.or(f, i32x4.shl(f, 16)), near = i16x8.sub(wholes, far);      // weights of the two neighbouring texels
    const p = v128.load64_lane(A + i1, v128.load64_zero(A + i0), 1), q = v128.load64_lane(A + i3, v128.load64_zero(A + i2), 1);
    const t = v128.shuffle<u32>(p, q, 0, 2, 4, 6), u = v128.shuffle<u32>(p, q, 1, 3, 5, 7);
    const rb = i16x8.add(i16x8.mul(v128.and(t, bytes), near), i16x8.mul(v128.and(u, bytes), far)), ga = i16x8.add(i16x8.mul(i16x8.shr_u(t, 8), near), i16x8.mul(i16x8.shr_u(u, 8), far));

    const cast = v128.load(hot, 32), sa = i32x4.extend_low_i16x8_s(cast), sr = i32x4.extend_high_i16x8_s(cast);
    const s = i32x4.shl(i32x4.add(i32x4.mul(i32x4.add(row, sr), strides), i32x4.shr_u(v128.and(i32x4.add(a, sa), mask), shift)), 2), s01 = i64x2.extract_lane(s, 0), s23 = i64x2.extract_lane(s, 1);
    const dark = four(B + 3 + <usize>(<u32>s01), B + 3 + <usize>(s01 >>> 32), B + 3 + <usize>(<u32>s23), B + 3 + <usize>(s23 >>> 32), zero);
    const open = f32x4.mul(f32x4.convert_i32x4_s(i32x4.sub(held(25), dark)), part256), grain = f32x4.sub(f32x4.convert_i32x4_s(i32x4.shr_u(ga, 16)), middle);
    const l1 = v128.load(hot, 48), l2 = v128.load(hot, 64), l3 = v128.load(hot, 80), l4 = v128.load(hot, 96);
    const m = f32x4.mul(f32x4.add(unit, f32x4.mul(f32x4.mul(grain, f32x4.convert_i32x4_s(i32x4.extend_high_i16x8_s(l2))), leans)), open);
    const ur = f32x4.mul(f32x4.mul(f32x4.convert_i32x4_s(v128.and(rb, low)), f32x4.convert_i32x4_s(i32x4.extend_low_i16x8_s(l1))), scales);
    const ug = f32x4.mul(f32x4.mul(f32x4.convert_i32x4_s(v128.and(ga, low)), f32x4.convert_i32x4_s(i32x4.extend_high_i16x8_s(l1))), scales);
    const ub = f32x4.mul(f32x4.mul(f32x4.convert_i32x4_s(i32x4.shr_u(rb, 16)), f32x4.convert_i32x4_s(i32x4.extend_low_i16x8_s(l2))), scales);
    let cr = f32x4.add(f32x4.mul(f32x4.mul(ur, ur), m), f32x4.mul(f32x4.convert_i32x4_s(i32x4.extend_low_i16x8_s(l3)), q14));
    let cg = f32x4.add(f32x4.mul(f32x4.mul(ug, ug), m), f32x4.mul(f32x4.convert_i32x4_s(i32x4.extend_high_i16x8_s(l3)), q14));
    let cb = f32x4.add(f32x4.mul(f32x4.mul(ub, ub), m), f32x4.mul(f32x4.convert_i32x4_s(i32x4.extend_low_i16x8_s(l4)), q14));
    let k = unit;
    if (level) {
      const c01 = i64x2.extract_lane(column, 0), c23 = i64x2.extract_lane(column, 1);
      k = v128.load32_lane(level + (<usize>(c23 >>> 32) << 2), v128.load32_lane(level + (<usize>(<u32>c23) << 2), v128.load32_lane(level + (<usize>(c01 >>> 32) << 2), v128.load32_zero(level + (<usize>(<u32>c01) << 2)), 1), 2), 3);
      cr = f32x4.mul(cr, k); cg = f32x4.mul(cg, k); cb = f32x4.mul(cb, k);
    }
    cr = film(cr, c115, c251, c003, c243, c059, c014, unit); cg = film(cg, c115, c251, c003, c243, c059, c014, unit); cb = film(cb, c115, c251, c003, c243, c059, c014, unit);

    const p2 = v128.load64_lane(B + i1, v128.load64_zero(B + i0), 1), q2 = v128.load64_lane(B + i3, v128.load64_zero(B + i2), 1);
    if (v128.any_true(v128.and(v128.or(p2, q2), raised))) {   // raised ivory and gold lie over the lacquer; a pixel without any is left as it is
      const t2 = v128.shuffle<u32>(p2, q2, 0, 2, 4, 6), u2 = v128.shuffle<u32>(p2, q2, 1, 3, 5, 7);
      const ir = i16x8.add(i16x8.mul(v128.and(t2, bytes), near), i16x8.mul(v128.and(u2, bytes), far)), lx = i16x8.add(i16x8.mul(i16x8.shr_u(t2, 8), near), i16x8.mul(i16x8.shr_u(u2, 8), far));
      const iv = f32x4.convert_i32x4_s(v128.and(ir, low)), gl = f32x4.convert_i32x4_s(v128.and(lx, low)), gr = f32x4.convert_i32x4_s(i32x4.shr_u(ir, 16));
      const left = f32x4.pmax(f32x4.sub(unit, f32x4.mul(f32x4.add(f32x4.add(iv, gl), gr), one)), zero);
      cr = f32x4.mul(cr, left); cg = f32x4.mul(cg, left); cb = f32x4.mul(cb, left);
      if (v128.any_true(v128.and(ir, low))) {
        let kn = k;
        if (crisp) {                                          // a slight bevel on the letters
          const da = i32x4.shr_s(sa, 2), dr = i32x4.shr_s(sr, 2);
          const x = i32x4.shl(i32x4.add(i32x4.mul(i32x4.sub(row, dr), strides), i32x4.shr_u(v128.and(i32x4.sub(a, da), mask), shift)), 2);
          const y = i32x4.shl(i32x4.add(i32x4.mul(i32x4.add(row, dr), strides), i32x4.shr_u(v128.and(i32x4.add(a, da), mask), shift)), 2);
          const x01 = i64x2.extract_lane(x, 0), x23 = i64x2.extract_lane(x, 1), y01 = i64x2.extract_lane(y, 0), y23 = i64x2.extract_lane(y, 1);
          const lo = four(B + <usize>(<u32>x01), B + <usize>(x01 >>> 32), B + <usize>(<u32>x23), B + <usize>(x23 >>> 32), zero);
          const hi = four(B + <usize>(<u32>y01), B + <usize>(y01 >>> 32), B + <usize>(<u32>y23), B + <usize>(y23 >>> 32), zero);
          kn = f32x4.mul(kn, f32x4.add(unit, f32x4.mul(f32x4.convert_i32x4_s(i32x4.sub(lo, hi)), held(26))));
        }
        const w = f32x4.mul(kn, q14), o = f32x4.mul(iv, one);
        cr = f32x4.add(cr, f32x4.mul(film(f32x4.mul(f32x4.convert_i32x4_s(v128.load16x4_s(cold)), w), c115, c251, c003, c243, c059, c014, unit), o));
        cg = f32x4.add(cg, f32x4.mul(film(f32x4.mul(f32x4.convert_i32x4_s(v128.load16x4_s(cold, 8)), w), c115, c251, c003, c243, c059, c014, unit), o));
        cb = f32x4.add(cb, f32x4.mul(film(f32x4.mul(f32x4.convert_i32x4_s(v128.load16x4_s(cold, 16)), w), c115, c251, c003, c243, c059, c014, unit), o));
      }
      let g = plainGold;
      if (level) {                                            // the fine inset line dims with its slice, the ribs do not
        const turn = f32x4.mul(f32x4.mul(f32x4.convert_i32x4_s(a), held(27)), f32x4.splat(count)), part = f32x4.sub(turn, f32x4.floor(turn));
        const away = f32x4.mul(v128.bitselect(part, f32x4.sub(unit, part), f32x4.lt(part, held(9))), f32x4.add(f32x4.splat(ribRows), f32x4.convert_i32x4_s(row)));
        const kg = v128.bitselect(k, unit, f32x4.gt(f32x4.mul(away, held(28)), f32x4.splat(<f32>6.0 * count)));
        g = f32x4.div(f32x4.mul(kg, one), held(29));
      }
      const gL = f32x4.mul(gl, g), gR = f32x4.mul(gr, g);
      cr = f32x4.pmin(f32x4.add(cr, f32x4.add(f32x4.mul(f32x4.convert_i32x4_s(v128.load16x4_u(cold, 24)), gL), f32x4.mul(f32x4.convert_i32x4_s(v128.load16x4_u(cold, 48)), gR))), unit);
      cg = f32x4.pmin(f32x4.add(cg, f32x4.add(f32x4.mul(f32x4.convert_i32x4_s(v128.load16x4_u(cold, 32)), gL), f32x4.mul(f32x4.convert_i32x4_s(v128.load16x4_u(cold, 56)), gR))), unit);
      cb = f32x4.pmin(f32x4.add(cb, f32x4.add(f32x4.mul(f32x4.convert_i32x4_s(v128.load16x4_u(cold, 40)), gL), f32x4.mul(f32x4.convert_i32x4_s(v128.load16x4_u(cold, 64)), gR))), unit);
    }
    // ---- film-space light to packed pixels. A square root is never negative, so the signed conversion gives the same whole numbers.
    const rg = v128.or(i32x4.trunc_sat_f32x4_s(f32x4.mul(f32x4.sqrt(cr), c4095)), i32x4.shl(i32x4.trunc_sat_f32x4_s(f32x4.mul(f32x4.sqrt(cg), c4095)), 16)), bb = i32x4.trunc_sat_f32x4_s(f32x4.mul(f32x4.sqrt(cb), c4095));
    const x0 = i64x2.extract_lane(rg, 0), x1 = i64x2.extract_lane(rg, 1), b0 = i64x2.extract_lane(bb, 0), b1 = i64x2.extract_lane(bb, 1);
    const o01 = load<u64>(hot, 16), o23 = load<u64>(hot, 24);
    store<u32>(frame + <usize>(<u32>o01), packed(gamma, <usize>(x0 & 0xffff), <usize>(x0 >>> 16 & 0xffff), <usize>(<u32>b0)));
    store<u32>(frame + <usize>(o01 >>> 32), packed(gamma, <usize>(x0 >>> 32 & 0xffff), <usize>(x0 >>> 48), <usize>(b0 >>> 32)));
    store<u32>(frame + <usize>(<u32>o23), packed(gamma, <usize>(x1 & 0xffff), <usize>(x1 >>> 16 & 0xffff), <usize>(<u32>b1)));
    store<u32>(frame + <usize>(o23 >>> 32), packed(gamma, <usize>(x1 >>> 32 & 0xffff), <usize>(x1 >>> 48), <usize>(b1 >>> 32)));
  }
}
// @ts-ignore
@inline function four(a: usize, b: usize, c: usize, d: usize, zero: v128): v128 {                 // four bytes from four places
  return v128.load8_lane(d, v128.load8_lane(c, v128.load8_lane(b, v128.load8_lane(a, zero, 0), 4), 8), 12);
}
// @ts-ignore
@inline function packed(gamma: usize, r: usize, g: usize, b: usize): u32 {
  return <u32>load<u8>(gamma + r) | <u32>load<u8>(gamma + g) << 8 | <u32>load<u8>(gamma + b) << 16 | 0xff000000;
}

/** Puts the face's baked records (32 bytes hot, 32 cold, a pixel) in the given order, four pixels to a block, as face() reads them.
 *  The last block is filled up with its last pixel. */
export function arrange(hot: usize, cold: usize, order: usize, n: i32, toHot: usize, toCold: usize): void {
  for (let j = 0; j < n; j += 4, toHot += 112, toCold += 80) for (let k = 0; k < 4; k++) {
    const at = <usize>load<u32>(order + (<usize>min(j + k, n - 1) << 2)) << 5, h = hot + at, c = cold + at, s = <usize>k << 1;
    store<u32>(toHot + 2 * s, load<u32>(h)); store<u32>(toHot + 2 * s, load<u32>(h, 24), 16);
    store<u16>(toHot + s, load<u16>(h, 4), 32); store<u16>(toHot + s, load<u16>(h, 6), 40);
    for (let i: usize = 0; i < 7; i++) store<u16>(toHot + s + 8 * i, load<u16>(h + 2 * i, 8), 48);
    for (let i: usize = 0; i < 3; i++) {
      store<u16>(toCold + s + 8 * i, load<u16>(c + 2 * i)); store<u16>(toCold + s + 8 * i, load<u16>(c + 2 * i, 8), 24); store<u16>(toCold + s + 8 * i, load<u16>(c + 2 * i, 16), 48);
    }
  }
}

// @ts-ignore
@inline function colour(p: usize): v128 {                     // averaged as fourth powers, close to where the film curve leaves dark tones
  const x = f32x4.convert_i32x4_u(i32x4.extend_low_i16x8_u(i16x8.extend_low_i8x16_u(v128.load32_zero(p)))), y = f32x4.mul(x, x);
  return v128.shuffle<f32>(f32x4.mul(y, y), x, 0, 1, 2, 7);
}
// @ts-ignore
@inline function plain(p: usize): v128 { return f32x4.convert_i32x4_u(i32x4.extend_low_i16x8_u(i16x8.extend_low_i8x16_u(v128.load32_zero(p)))); }
// @ts-ignore
@inline function pack(x: v128, half: v128): u32 {
  const i = i32x4.trunc_sat_f32x4_u(f32x4.add(x, half)), s = i16x8.narrow_i32x4_u(i, i);
  return i32x4.extract_lane(i8x16.narrow_i16x8_u(s, s), 0);
}

/** Average of each row over the angles passed through: n whole columns and a part, each older one weighted by w.
 *  Every column waits for the sum of the one before it, so two rows are worked on side by side. rows must be even. */
export function blur(A: usize, B: usize, toA: usize, toB: usize, rows: i32, columns: i32, n: i32, part: f32, w: f32, oldest: f32, total: f32): void {
  const ws = f32x4.splat(w), os = f32x4.splat(oldest), ps = f32x4.splat(part * oldest), g = f32x4.splat(1.0 / total), zero = f32x4.splat(0), half = held(9);
  const line = <usize>(columns + 1) << 2;
  for (let row = 0; row < rows; row += 2, A += 2 * line, B += 2 * line, toA += 2 * line, toB += 2 * line) {
    let s = zero, t = zero, s2 = zero, t2 = zero;
    for (let j = columns + n; j >= columns; j--) {
      const p = <usize>(j % columns) << 2, p2 = p + line;
      s = f32x4.add(colour(A + p), f32x4.mul(s, ws)); t = f32x4.add(plain(B + p), f32x4.mul(t, ws));
      s2 = f32x4.add(colour(A + p2), f32x4.mul(s2, ws)); t2 = f32x4.add(plain(B + p2), f32x4.mul(t2, ws));
    }
    let k = (n + columns) % columns;                          // the column just past the window
    for (let j = columns - 1; j >= 0; j--) {
      const p = <usize>j << 2, q = <usize>k << 2, p2 = p + line, q2 = q + line;
      const xa = colour(A + q), xb = plain(B + q), xa2 = colour(A + q2), xb2 = plain(B + q2);
      s = f32x4.sub(f32x4.add(colour(A + p), f32x4.mul(s, ws)), f32x4.mul(xa, os));
      t = f32x4.sub(f32x4.add(plain(B + p), f32x4.mul(t, ws)), f32x4.mul(xb, os));
      s2 = f32x4.sub(f32x4.add(colour(A + p2), f32x4.mul(s2, ws)), f32x4.mul(xa2, os));
      t2 = f32x4.sub(f32x4.add(plain(B + p2), f32x4.mul(t2, ws)), f32x4.mul(xb2, os));
      const c = f32x4.max(zero, f32x4.mul(f32x4.add(s, f32x4.mul(xa, ps)), g)), root = f32x4.sqrt(f32x4.sqrt(c));
      const c2 = f32x4.max(zero, f32x4.mul(f32x4.add(s2, f32x4.mul(xa2, ps)), g)), root2 = f32x4.sqrt(f32x4.sqrt(c2));
      store<u32>(toA + p, pack(v128.shuffle<f32>(root, c, 0, 1, 2, 7), half));
      store<u32>(toA + p2, pack(v128.shuffle<f32>(root2, c2, 0, 1, 2, 7), half));
      store<u32>(toB + p, pack(f32x4.max(zero, f32x4.mul(f32x4.add(t, f32x4.mul(xb, ps)), g)), half));
      store<u32>(toB + p2, pack(f32x4.max(zero, f32x4.mul(f32x4.add(t2, f32x4.mul(xb2, ps)), g)), half));
      if (--k < 0) k = columns - 1;
    }
    store<u32>(toA + line - 4, load<u32>(toA)); store<u32>(toB + line - 4, load<u32>(toB));
    store<u32>(toA + 2 * line - 4, load<u32>(toA + line)); store<u32>(toB + 2 * line - 4, load<u32>(toB + line));
  }
}

/** RGBA to planar 4:2:0, BT.709 limited range. Width must be a multiple of 8. */
export function yuv(frame: usize, out: usize, width: i32, height: i32): void {
  let U = out + width * height, V = U + (width * height >> 2);
  const low = i32x4.splat(255), r = i16x8.splat(47), g = i16x8.splat(157), b = i16x8.splat(16), half = i16x8.splat(128);
  const round = held(10), blue = held(11), red = held(12), green = held(13), red2 = held(14), green2 = held(15);       // scaled by 65536, sums by 4
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 8) {
      let sr = i16x8.splat(0), sg = sr, sb = sr;
      for (let k = 0; k < 2; k++) {
        const p = frame + <usize>((y + k) * width + x) * 4, p0 = v128.load(p), p1 = v128.load(p, 16);
        const R = i16x8.narrow_i32x4_u(v128.and(p0, low), v128.and(p1, low));
        const G = i16x8.narrow_i32x4_u(v128.and(i32x4.shr_u(p0, 8), low), v128.and(i32x4.shr_u(p1, 8), low));
        const C = i16x8.narrow_i32x4_u(v128.and(i32x4.shr_u(p0, 16), low), v128.and(i32x4.shr_u(p1, 16), low));
        const Y = i16x8.add(i16x8.shr_u(i16x8.add(i16x8.add(i16x8.mul(R, r), i16x8.mul(G, g)), i16x8.add(i16x8.mul(C, b), half)), 8), i16x8.splat(16));
        v128.store64_lane(out + (y + k) * width + x, i8x16.narrow_i16x8_u(Y, Y), 0);
        sr = i16x8.add(sr, R); sg = i16x8.add(sg, G); sb = i16x8.add(sb, C);
      }
      const R = i32x4.extadd_pairwise_i16x8_s(sr), G = i32x4.extadd_pairwise_i16x8_s(sg), C = i32x4.extadd_pairwise_i16x8_s(sb);
      const u = i32x4.shr_s(i32x4.add(round, i32x4.add(i32x4.mul(C, blue), i32x4.sub(i32x4.mul(R, red), i32x4.mul(G, green)))), 18);
      const v = i32x4.shr_s(i32x4.add(round, i32x4.add(i32x4.mul(R, blue), i32x4.sub(i32x4.mul(C, red2), i32x4.mul(G, green2)))), 18);
      const us = i16x8.narrow_i32x4_s(u, u), vs = i16x8.narrow_i32x4_s(v, v);
      store<u32>(U, i32x4.extract_lane(i8x16.narrow_i16x8_u(us, us), 0)); store<u32>(V, i32x4.extract_lane(i8x16.narrow_i16x8_u(vs, vs), 0));
      U += 4; V += 4;
    }
  }
}

// ------------------------------------------------------------------ pegs, pointer and what they uncover
// These keep the double-precision sums of the JavaScript they replace, in the same order, so every pixel is unchanged.
const W: i32 = 720, H: i32 = 784, SCALE: f64 = 720.0 / 2.16, PEG_R: f64 = 0.012, PATCH: i32 = 50;
let BASE: usize, FRAME: usize, DROP: usize, KIND: usize, RING: usize, LINEAR: usize, GAMMA: usize, PEG: usize, BOX: usize;
let SHADE: usize, TINT: usize, SEEN: usize, LIST: usize, castX: f64, castY: f64;

/** The first byte the kernel does not use itself. */
export function start(): usize { return __heap_base; }

/** base, frame: u32 a pixel. drop: f32, how far a pixel lies below the peg tops, 0 where no shadow falls. kind: i32, above 0 a rim
 *  pixel (its place in ring + 1), below 0 a face pixel (-1 - its light in shadow), or 0. ring: u16x4 lit, u16x4 dark.
 *  linear: f32x256. gamma: u8x65536. peg: u16x4 texels, 256 views. box: i32x4 a view, filled in here.
 *  shade: f32 and tint: f32x4 a pixel, sums that start and end at 0. seen: u8 a pixel. list: u32, the pixels touched. */
export function prepare(base: usize, frame: usize, drop: usize, kind: usize, ring: usize, linear: usize, gamma: usize, peg: usize, box: usize,
                        shade: usize, tint: usize, seen: usize, list: usize, cx: f64, cy: f64): void {
  BASE = base; FRAME = frame; DROP = drop; KIND = kind; RING = ring; LINEAR = linear; GAMMA = gamma; PEG = peg; BOX = box;
  SHADE = shade; TINT = tint; SEEN = seen; LIST = list; castX = cx; castY = cy;
  hold(0, f32x4.splat(1.0 / 16384.0)); hold(1, f32x4.splat(1.15)); hold(2, f32x4.splat(2.51)); hold(3, f32x4.splat(0.03)); hold(4, f32x4.splat(2.43));
  hold(5, f32x4.splat(0.59)); hold(6, f32x4.splat(0.14)); hold(7, f32x4.splat(1)); hold(8, f32x4.splat(4095.5)); hold(9, f32x4.splat(0.5));
  hold(10, i32x4.splat((128 << 18) + (1 << 17))); hold(11, i32x4.splat(28784)); hold(12, i32x4.splat(-6598)); hold(13, i32x4.splat(22186));
  hold(14, i32x4.splat(-2639)); hold(15, i32x4.splat(26145)); hold(16, i32x4.splat(MASK)); hold(17, i32x4.splat(0x00ff00ff)); hold(18, i32x4.splat(0xffff));
  hold(19, i32x4.splat(0x00ffffff)); hold(20, i16x8.splat(256)); hold(21, f32x4.splat(32768)); hold(22, f32x4.splat(1.0 / 256.0)); hold(23, f32x4.splat(1.0 / 65280.0));
  hold(24, i32x4.splat(255)); hold(25, i32x4.splat(256)); hold(26, f32x4.splat(0.55 / 255.0)); hold(27, f32x4.splat(1.0 / 1048576.0)); hold(28, f32x4.splat(6.2831853)); hold(29, f32x4.splat(65535));
  for (let b = 0; b < 256; b++) {                             // the part of each view that is not empty
    let x0 = PATCH, x1 = -1, y0 = PATCH, y1 = -1, at = peg + <usize>(b * PATCH * PATCH) * 8 + 6;
    for (let y = 0; y < PATCH; y++) for (let x = 0; x < PATCH; x++, at += 8) if (load<u16>(at)) {
      x0 = min(x0, x); x1 = max(x1, x); y0 = min(y0, y); y1 = max(y1, y);
    }
    const o = box + <usize>b * 16;
    store<i32>(o, x0); store<i32>(o, x1, 4); store<i32>(o, y0, 8); store<i32>(o, y1, 12);
  }
}

// @ts-ignore
@inline function touch(p: i32, size: i32): i32 {
  if (load<u8>(SEEN + p)) return size;
  store<u8>(SEEN + p, 1); store<u32>(LIST + (<usize>size << 2), p);
  return size + 1;
}

/** Adds one peg with its foot at (fx, fy), and its shadow, for one moment of the exposure. Returns how many pixels are touched so far. */
export function peg(fx: f64, fy: f64, reach: f64, view: i32, weight: f64, size: i32): i32 {
  const cx = fx * SCALE + 360, cy = 392 - (fy - 0.085) * SCALE;
  // ---- shadow: a slanted strip, so only the part of each row it can reach is visited
  const x0 = <i32>Math.floor(cx - 6), x1 = <i32>Math.ceil(cx - castX * reach * SCALE + 8), y0 = <i32>Math.floor(cy - 6), y1 = <i32>Math.ceil(cy + castY * reach * SCALE + 8);
  const reachX = 0.036 / castY * SCALE, CX = f64x2.splat(castX), CY = f64x2.splat(castY), FX = f64x2.splat(fx), WT = f64x2.splat(weight), S = f64x2.splat(SCALE);
  const zero = f64x2.splat(0), one = f64x2.splat(1), c360 = f64x2.splat(360), c002 = f64x2.splat(0.002), c012 = f64x2.splat(0.012), R = f64x2.splat(PEG_R), two = f64x2.splat(2), three = f64x2.splat(3);
  for (let y = max(0, y0); y < y1 && y < H; y++) {
    const qy = fy - ((392 - (<f64>y + 0.5)) / SCALE + 0.085), mid = (fx - qy * castX / castY) * SCALE + 360, QY = f64x2.splat(qy);
    const from = max(x0, <i32>Math.floor(mid - reachX)), to = min(x1, <i32>Math.ceil(mid + reachX));
    for (let x = from; x < to; x += 2) {
      const p = y * W + x, dropAt = DROP + (<usize>p << 2);
      let h2 = v128.load64_zero(dropAt);
      if (x + 1 >= to) h2 = v128.load32_zero(dropAt);         // a drop of 0 gives no number below, and no shadow
      const h = f64x2.promote_low_f32x4(h2), rx = f64x2.mul(CX, h), ry = f64x2.mul(CY, h);
      const px = f64x2.replace_lane(f64x2.splat(<f64>x + 0.5), 1, <f64>(x + 1) + 0.5), qx = f64x2.sub(FX, f64x2.div(f64x2.sub(px, c360), S));
      const ratio = f64x2.div(f64x2.add(f64x2.mul(qx, rx), f64x2.mul(QY, ry)), f64x2.add(f64x2.mul(rx, rx), f64x2.mul(ry, ry)));
      const along = f64x2.pmin(f64x2.pmax(ratio, zero), one);
      const ex = f64x2.sub(qx, f64x2.mul(rx, along)), ey = f64x2.sub(QY, f64x2.mul(ry, along)), s = f64x2.add(c002, f64x2.mul(c012, along));
      const d = f64x2.sub(f64x2.sqrt(f64x2.add(f64x2.mul(ex, ex), f64x2.mul(ey, ey))), R), hit = f64x2.lt(d, s);
      if (!v128.any_true(hit)) continue;
      let k = v128.andnot(f64x2.div(f64x2.add(d, s), f64x2.mul(two, s)), f64x2.le(d, f64x2.neg(s)));
      k = f64x2.mul(f64x2.mul(k, k), f64x2.sub(three, f64x2.mul(two, k)));
      const at = SHADE + (<usize>p << 2), more = f64x2.mul(WT, f64x2.sub(one, k));
      const sum = f32x4.demote_f64x2_zero(f64x2.add(f64x2.promote_low_f32x4(v128.load64_zero(at)), more));
      if (i64x2.extract_lane(hit, 0)) { store<f32>(at, f32x4.extract_lane(sum, 0)); size = touch(p, size); }
      if (i64x2.extract_lane(hit, 1)) { store<f32>(at, f32x4.extract_lane(sum, 1), 4); size = touch(p + 1, size); }
    }
  }
  // ---- the peg itself, from the baked view nearest to its angle
  const half = 12.5, texels = PEG + <usize>(view * PATCH * PATCH) * 8, box = BOX + <usize>view * 16;
  const bx0 = load<i32>(box), bx1 = load<i32>(box, 4), by0 = load<i32>(box, 8), by1 = load<i32>(box, 12), alpha = i64x2.splat(0xffff000000000000), line: usize = PATCH * 8;
  for (let y = <i32>Math.ceil(cy - half); <f64>y < cy + half - 0.5; y++) {
    const py = (<f64>y + 0.5 - cy) * 2 + 25 - 0.5, yf = Math.floor(py), yi = <i32>yf, gy = py - yf;
    if (yi < 0 || yi >= PATCH - 1 || yi + 1 < by0 || yi > by1) continue;
    for (let x = <i32>Math.ceil(cx - half); <f64>x < cx + half - 0.5; x++) {
      const pxx = (<f64>x + 0.5 - cx) * 2 + 25 - 0.5, xf = Math.floor(pxx), xi = <i32>xf, gx = pxx - xf;
      if (xi < 0 || xi >= PATCH - 1 || xi + 1 < bx0 || xi > bx1) continue;
      const i = texels + <usize>(yi * PATCH + xi) * 8, above = v128.load(i), below = v128.load(i + line);
      if (!v128.any_true(v128.and(v128.or(above, below), alpha))) continue;
      const p = y * W + x, a = f64x2.splat((1 - gx) * (1 - gy) * weight), b = f64x2.splat(gx * (1 - gy) * weight), c = f64x2.splat((1 - gx) * gy * weight), d = f64x2.splat(gx * gy * weight);
      size = touch(p, size);
      const ta = i32x4.extend_low_i16x8_u(above), tb = i32x4.extend_high_i16x8_u(above), tc = i32x4.extend_low_i16x8_u(below), td = i32x4.extend_high_i16x8_u(below);
      const rg = f64x2.add(f64x2.add(f64x2.add(f64x2.mul(low2(ta), a), f64x2.mul(low2(tb), b)), f64x2.mul(low2(tc), c)), f64x2.mul(low2(td), d));
      const ba = f64x2.add(f64x2.add(f64x2.add(f64x2.mul(high2(ta), a), f64x2.mul(high2(tb), b)), f64x2.mul(high2(tc), c)), f64x2.mul(high2(td), d));
      gather(TINT + (<usize>p << 4), rg, ba);
    }
  }
  return size;
}
// @ts-ignore
@inline function low2(x: v128): v128 { return f64x2.convert_low_i32x4_u(x); }
// @ts-ignore
@inline function high2(x: v128): v128 { return f64x2.convert_low_i32x4_u(v128.shuffle<u64>(x, x, 1, 0)); }
// @ts-ignore
@inline function upper(x: v128): v128 { return f64x2.promote_low_f32x4(v128.shuffle<u64>(x, x, 1, 0)); }
// @ts-ignore
@inline function gather(at: usize, rg: v128, ba: v128): void {                  // single-precision totals of double-precision terms
  const was = v128.load(at);
  v128.store(at, v128.shuffle<u64>(f32x4.demote_f64x2_zero(f64x2.add(f64x2.promote_low_f32x4(was), rg)), f32x4.demote_f64x2_zero(f64x2.add(upper(was), ba)), 0, 2));
}
// @ts-ignore
@inline function seen3(c: u32, linear: usize): v128 {                           // an 8-bit pixel as linear light
  return v128.load32_lane(linear + (<usize>(c >>> 16 & 255) << 2), v128.load32_lane(linear + (<usize>(c >>> 8 & 255) << 2), v128.load32_zero(linear + (<usize>(c & 255) << 2)), 1), 2);
}
// @ts-ignore
@inline function shown(rg: v128, ba: v128, most: v128, gamma: usize): u32 {     // linear light as an 8-bit pixel
  const i = i32x4.trunc_sat_f64x2_s_zero(f64x2.pmin(rg, most)), j = i32x4.trunc_sat_f64x2_s_zero(f64x2.pmin(ba, most));
  return <u32>load<u8>(gamma + i32x4.extract_lane(i, 0)) | <u32>load<u8>(gamma + i32x4.extract_lane(i, 1)) << 8 | <u32>load<u8>(gamma + i32x4.extract_lane(j, 0)) << 16 | 0xff000000;
}

/** Draws the gathered pegs. dense: the sums are stored one after another, as keep() leaves them, and stay for the next frame.
 *  Otherwise they are stored by pixel and are cleared here. */
export function finishPegs(list: usize, shade: usize, tint: usize, size: i32, dense: i32): void {
  const most = f64x2.splat(65535), linear = LINEAR, gamma = GAMMA, frame = FRAME, kinds = KIND, ring = RING;
  for (let i = 0; i < size; i++) {
    const p = load<u32>(list + (<usize>i << 2)), at: usize = dense ? i : p, t = v128.load(tint + (at << 4));
    const shadow = min<f64>(1, <f64>load<f32>(shade + (at << 2))), keep = f64x2.splat(max<f64>(0, 1 - <f64>f32x4.extract_lane(t, 3) / 65532)), k = load<i32>(kinds + (<usize>p << 2));
    let rg: v128, ba: v128;
    if (k > 0) {
      const o = ring + (<usize>(k - 1) << 4), S = f64x2.splat(shadow), lit = v128.load16x4_u(o), dark = v128.load16x4_u(o + 8);
      const a = low2(lit), b = high2(lit);
      rg = f64x2.add(a, f64x2.mul(f64x2.sub(low2(dark), a), S)); ba = f64x2.add(b, f64x2.mul(f64x2.sub(high2(dark), b), S));
    } else {
      const c = seen3(load<u32>(frame + (<usize>p << 2)), linear), m = f64x2.splat(k == 0 ? 1 : 1 - (1 - <f64>(-1 - k) / 255) * shadow);
      rg = f64x2.mul(f64x2.promote_low_f32x4(c), m); ba = f64x2.mul(upper(c), m);
    }
    rg = f64x2.add(f64x2.mul(rg, keep), f64x2.promote_low_f32x4(t)); ba = f64x2.add(f64x2.mul(ba, keep), upper(t));
    store<u32>(frame + (<usize>p << 2), shown(rg, ba, most, gamma));
    if (!dense) { store<u8>(SEEN + p, 0); store<f32>(shade + (at << 2), 0); v128.store(tint + (at << 4), i64x2.splat(0)); }
  }
}

/** Moves the sums gathered for the listed pixels to their own, closely packed place, rim pixels last. Returns how many are not rim. */
export function keep(list: usize, shade: usize, tint: usize, size: i32): i32 {
  let n = 0;
  for (let rim = 0; rim < 2; rim++) for (let i = 0; i < size; i++) {
    const p = load<u32>(LIST + (<usize>i << 2));
    if ((load<i32>(KIND + (<usize>p << 2)) > 0) != (rim == 1)) continue;
    store<u32>(list + (<usize>n << 2), p);
    store<f32>(shade + (<usize>n << 2), load<f32>(SHADE + (<usize>p << 2))); v128.store(tint + (<usize>n << 4), v128.load(TINT + (<usize>p << 4)));
    store<u8>(SEEN + p, 0); store<f32>(SHADE + (<usize>p << 2), 0); v128.store(TINT + (<usize>p << 4), i64x2.splat(0));
    n++;
    if (!rim) others = n;
  }
  return others;
}
let others: i32 = 0;

/** Copies the listed pixels from one picture to another. */
export function copy(list: usize, size: i32, from: usize, to: usize): void {
  for (let i = 0; i < size; i++) { const p = <usize>load<u32>(list + (<usize>i << 2)) << 2; store<u32>(to + p, load<u32>(from + p)); }
}

/** The soft edge of the face against the rim and hub. pixels: u32 pixel, u32 cover of 255. */
export function edges(pixels: usize, size: i32): void {
  for (let i = 0; i < size; i++, pixels += 8) {
    const p = <usize>load<u32>(pixels) << 2, k = load<u32>(pixels, 4), v = load<u32>(FRAME + p), o = load<u32>(BASE + p);
    const r = ((v & 255) * k + (o & 255) * (255 - k) + 127) / 255, g = ((v >>> 8 & 255) * k + (o >>> 8 & 255) * (255 - k) + 127) / 255, b = ((v >>> 16 & 255) * k + (o >>> 16 & 255) * (255 - k) + 127) / 255;
    store<u32>(FRAME + p, r | g << 8 | b << 16 | 0xff000000);
  }
}

/** Adds the pointer at one baked swing. sums: f32x4 a pixel of the top `rows` rows, seen: u8, list: u32. Returns how many pixels are touched so far. */
export function swing(pixels: usize, colours: usize, n: i32, weight: f64, sums: usize, seen: usize, list: usize, size: i32): i32 {
  const w = f64x2.splat(weight), all = f64x2.splat(65535), one = f64x2.splat(1);
  for (let i = 0; i < n; i++, pixels += 4, colours += 8) {
    const p = load<u32>(pixels);
    if (!load<u8>(seen + p)) { store<u8>(seen + p, 1); store<u32>(list + (<usize>size << 2), p); size++; }
    const c = v128.load16x4_u(colours), ba = high2(c), cover = f64x2.sub(one, f64x2.div(ba, all));
    gather(sums + (<usize>p << 4), f64x2.mul(low2(c), w), f64x2.mul(v128.shuffle<u64>(ba, cover, 0, 3), w));
  }
  return size;
}
export function clearSwing(sums: usize, seen: usize, list: usize, size: i32): void {
  for (let i = 0; i < size; i++) { const p = load<u32>(list + (<usize>i << 2)); store<u8>(seen + p, 0); v128.store(sums + (<usize>p << 4), i64x2.splat(0)); }
}
export function finishPointer(sums: usize, list: usize, size: i32): void {
  const most = f64x2.splat(65535), linear = LINEAR, gamma = GAMMA, frame = FRAME;
  for (let i = 0; i < size; i++) {
    const p = <usize>load<u32>(list + (<usize>i << 2)), t = v128.load(sums + (p << 4)), c = seen3(load<u32>(frame + (p << 2)), linear), left = f64x2.splat(1 - <f64>f32x4.extract_lane(t, 3));
    store<u32>(frame + (p << 2), shown(f64x2.add(f64x2.mul(f64x2.promote_low_f32x4(c), left), f64x2.promote_low_f32x4(t)), f64x2.add(f64x2.mul(upper(c), left), upper(t)), most, gamma));
  }
}
