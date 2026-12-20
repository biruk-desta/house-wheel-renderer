// The per-pixel loops. Built with `npm run kernel`; the result (src/kernel.wasm) is checked in, so renders need no compiler.
// Pointers are byte offsets into one shared memory that compose.mjs lays out.
const MASK: i32 = 0xfffff;

// @ts-ignore
@inline function film(c: v128): v128 {
  const x = f32x4.mul(c, f32x4.splat(1.15));
  const top = f32x4.mul(x, f32x4.add(f32x4.mul(x, f32x4.splat(2.51)), f32x4.splat(0.03)));
  const low = f32x4.add(f32x4.mul(x, f32x4.add(f32x4.mul(x, f32x4.splat(2.43)), f32x4.splat(0.59))), f32x4.splat(0.14));
  return f32x4.min(f32x4.div(top, low), f32x4.splat(1));
}
// @ts-ignore
@inline function finish(c: v128, gamma: usize): u32 {         // film-space light to a packed pixel
  const i = i32x4.trunc_sat_f32x4_u(f32x4.mul(f32x4.sqrt(c), f32x4.splat(4095.5)));
  return <u32>load<u8>(gamma + i32x4.extract_lane(i, 0)) | <u32>load<u8>(gamma + i32x4.extract_lane(i, 1)) << 8
       | <u32>load<u8>(gamma + i32x4.extract_lane(i, 2)) << 16 | 0xff000000;
}
// @ts-ignore
@inline function between(at: usize, weight: v128): v128 {     // blend of two neighbouring texels, 0 to 65280 per lane
  const p = i16x8.mul(i16x8.extend_low_i8x16_u(v128.load64_zero(at)), weight);
  return f32x4.convert_i32x4_u(i32x4.extend_low_i16x8_u(i16x8.add(p, v128.shuffle<u64>(p, p, 1, 0))));
}
// @ts-ignore
@inline function shorts(at: usize): v128 { return f32x4.convert_i32x4_s(i32x4.extend_low_i16x8_s(v128.load64_zero(at))); }
// @ts-ignore
@inline function words(at: usize): v128 { return f32x4.convert_i32x4_u(i32x4.extend_low_i16x8_u(v128.load64_zero(at))); }

/** hot: u32 row<<20|angle, i16 shadow angle, i16 shadow row, i16x3 light, i16 lean, i16x3 sheen, pad, u32 pixel offset, pad.
 *  cold: i16x4 ivory, u16x4 left gold, u16x4 right gold, pad. level: per-column brightness, or 0. */
export function face(hot: usize, cold: usize, n: i32, A: usize, B: usize, stride: i32, shift: i32, back: i32, frame: usize,
                     gamma: usize, weights: usize, crisp: i32, level: usize, count: f32, scale: f32, leanScale: f32, ribRows: f32): void {
  const down = shift - 8, scales = f32x4.splat(scale), q14 = f32x4.splat(1.0 / 16384.0);
  for (let j = 0; j < n; j++, hot += 32, cold += 32) {
    const key = load<u32>(hot), row = <i32>(key >>> 20), a = (<i32>(key & 0xfffff) - back) & MASK;
    const i = (<usize>(row * stride + (a >>> shift))) << 2, weight = v128.load(weights + (<usize>((a >>> down) & 255) << 4));
    const v = between(A + i, weight), light = shorts(hot + 8);
    const sa = (a + <i32>load<i16>(hot, 4)) & MASK, sr = <i32>load<i16>(hot, 6);
    const shade = <i32>load<u8>(B + (<usize>((row + sr) * stride + (sa >>> shift)) << 2), 3);
    const open: f32 = (256.0 - <f32>shade) / 256.0, grain: f32 = f32x4.extract_lane(v, 3) - 32768.0;
    const m: f32 = (1.0 + grain * f32x4.extract_lane(light, 3) * leanScale) * open;
    const u = f32x4.mul(f32x4.mul(v, light), scales);
    let c = f32x4.add(f32x4.mul(f32x4.mul(u, u), f32x4.splat(m)), f32x4.mul(shorts(hot + 16), q14));
    let k: f32 = 1;
    if (level) { k = load<f32>(level + (<usize>(a >>> shift) << 2)); c = f32x4.mul(c, f32x4.splat(k)); }
    c = film(c);
    if (load<u64>(B + i) & 0x00ffffff00ffffff) {              // raised ivory and gold lie over the lacquer
      const s = between(B + i, weight), iv = f32x4.extract_lane(s, 0), gl = f32x4.extract_lane(s, 1), gr = f32x4.extract_lane(s, 2);
      let kn = k, kg: f32 = 1;
      if (iv > 0 && crisp) {                                  // a slight bevel on the letters
        const dr = sr >> 2, da = <i32>load<i16>(hot, 4) >> 2;
        const lo = <i32>load<u8>(B + (<usize>((row - dr) * stride + (((a - da) & MASK) >>> shift)) << 2));
        const hi = <i32>load<u8>(B + (<usize>((row + dr) * stride + (((a + da) & MASK) >>> shift)) << 2));
        kn *= 1.0 + <f32>(lo - hi) * <f32>(0.55 / 255.0);
      }
      if (level) {                                            // the fine inset line dims with its slice, the ribs do not
        const t = <f32>a / 1048576.0 * count, part = t - floor(t), away = (part < 0.5 ? part : <f32>1 - part) * (ribRows + <f32>row);
        if (away * <f32>6.2831853 > 6.0 * count) kg = k;
      }
      const one: f32 = 1.0 / 65280.0;
      let r = f32x4.mul(c, f32x4.splat(max<f32>(0, 1.0 - (iv + gl + gr) * one)));
      if (iv > 0) r = f32x4.add(r, f32x4.mul(film(f32x4.mul(shorts(cold), f32x4.splat(kn / 16384.0))), f32x4.splat(iv * one)));
      const g: f32 = kg * one / 65535.0;
      r = f32x4.add(r, f32x4.add(f32x4.mul(words(cold + 8), f32x4.splat(gl * g)), f32x4.mul(words(cold + 16), f32x4.splat(gr * g))));
      c = f32x4.min(r, f32x4.splat(1));
    }
    store<u32>(frame + load<u32>(hot, 24), finish(c, gamma));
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
@inline function pack(x: v128): u32 {
  const i = i32x4.trunc_sat_f32x4_u(f32x4.add(x, f32x4.splat(0.5))), s = i16x8.narrow_i32x4_u(i, i);
  return i32x4.extract_lane(i8x16.narrow_i16x8_u(s, s), 0);
}

/** Average of each row over the angles passed through: n whole columns and a part, each older one weighted by w. */
export function blur(A: usize, B: usize, toA: usize, toB: usize, rows: i32, columns: i32, n: i32, part: f32, w: f32, oldest: f32, total: f32): void {
  const ws = f32x4.splat(w), os = f32x4.splat(oldest), ps = f32x4.splat(part * oldest), g = f32x4.splat(1.0 / total), zero = f32x4.splat(0);
  const line = <usize>(columns + 1) << 2;
  for (let row = 0; row < rows; row++, A += line, B += line, toA += line, toB += line) {
    let s = zero, t = zero;
    for (let j = columns + n; j >= columns; j--) {
      const p = <usize>(j % columns) << 2;
      s = f32x4.add(colour(A + p), f32x4.mul(s, ws)); t = f32x4.add(plain(B + p), f32x4.mul(t, ws));
    }
    let k = (n + columns) % columns;                          // the column just past the window
    for (let j = columns - 1; j >= 0; j--) {
      const p = <usize>j << 2, q = <usize>k << 2, xa = colour(A + q), xb = plain(B + q);
      s = f32x4.sub(f32x4.add(colour(A + p), f32x4.mul(s, ws)), f32x4.mul(xa, os));
      t = f32x4.sub(f32x4.add(plain(B + p), f32x4.mul(t, ws)), f32x4.mul(xb, os));
      const c = f32x4.max(zero, f32x4.mul(f32x4.add(s, f32x4.mul(xa, ps)), g)), root = f32x4.sqrt(f32x4.sqrt(c));
      store<u32>(toA + p, pack(v128.shuffle<f32>(root, c, 0, 1, 2, 7)));
      store<u32>(toB + p, pack(f32x4.max(zero, f32x4.mul(f32x4.add(t, f32x4.mul(xb, ps)), g))));
      if (--k < 0) k = columns - 1;
    }
    store<u32>(toA + line - 4, load<u32>(toA)); store<u32>(toB + line - 4, load<u32>(toB));
  }
}

/** RGBA to planar 4:2:0, BT.709 limited range. Width must be a multiple of 8. */
export function yuv(frame: usize, out: usize, width: i32, height: i32): void {
  let U = out + width * height, V = U + (width * height >> 2);
  const low = i32x4.splat(255), r = i16x8.splat(47), g = i16x8.splat(157), b = i16x8.splat(16), half = i16x8.splat(128), line = <usize>width << 2;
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
      const round = i32x4.splat((128 << 18) + (1 << 17));     // coefficients are scaled by 65536, sums by 4
      const u = i32x4.shr_s(i32x4.add(round, i32x4.add(i32x4.mul(C, i32x4.splat(28784)), i32x4.sub(i32x4.mul(R, i32x4.splat(-6598)), i32x4.mul(G, i32x4.splat(22186))))), 18);
      const v = i32x4.shr_s(i32x4.add(round, i32x4.add(i32x4.mul(R, i32x4.splat(28784)), i32x4.sub(i32x4.mul(C, i32x4.splat(-2639)), i32x4.mul(G, i32x4.splat(26145))))), 18);
      const us = i16x8.narrow_i32x4_s(u, u), vs = i16x8.narrow_i32x4_s(v, v);
      store<u32>(U, i32x4.extract_lane(i8x16.narrow_i16x8_u(us, us), 0)); store<u32>(V, i32x4.extract_lane(i8x16.narrow_i16x8_u(vs, vs), 0));
      U += 4; V += 4;
    }
  }
}
