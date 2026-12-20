// Puts one frame together from the baked layers: still picture, lit face, pegs, pointer.
// Every loop over pixels is in the kernel (assembly/kernel.ts); this file lays out its memory and works out what moves where.
import { WIDTH as W, HEIGHT as H, SCALE, TAU, PEG_RING, MAX_ENTRIES, ease, toX, toY, pegsPerSlice } from './geometry.mjs';
import { readFileSync } from 'node:fs';
import { loadLayers, ANG, LIGHT, LEAN, ROWS, ROWS_PER_PX, ROW0, PEG_BINS, ARM_FROM, ARM_STEP, ARM_BINS } from './bake.mjs';
import { CAST, height } from './shade.mjs';
import { buildFace, halve, softenRows, HUE_MAX, NA } from './face.mjs';
import { timeline } from './motion.mjs';

const GAMMA = new Uint8Array(65536), LINEAR = new Float32Array(256);
for (let i = 0; i < 65536; i++) GAMMA[i] = Math.round(255 * Math.pow(i / 65535, 1 / 2.2));
for (let i = 0; i < 256; i++) LINEAR[i] = 65535 * Math.pow(i / 255, 2.2);
const kernelCode = new WebAssembly.Module(readFileSync(new URL('./kernel.wasm', import.meta.url)));
const SLOTS = 4;

/** Checks { entries: [{ label }], winnerIndex } and returns the names. Any script is accepted. There is deliberately no default winner. */
export function checkJob({ entries, winnerIndex } = {}) {
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > MAX_ENTRIES) throw new RangeError(`entries must be an array of 1 to ${MAX_ENTRIES}`);
  const labels = entries.map(e => e?.label);                   // kept exactly as given
  labels.forEach((label, i) => { if (typeof label !== 'string' || !label.trim()) throw new TypeError(`entries[${i}].label must be a non-empty string`); });
  if (!Number.isInteger(winnerIndex) || winnerIndex < 0 || winnerIndex >= labels.length) throw new RangeError(`winnerIndex must be a whole number from 0 to ${labels.length - 1}; this renderer never picks one`);
  return { labels, winnerIndex };
}

export function createRenderer(job) {
  const { labels, winnerIndex } = checkJob(job), count = labels.length;
  const L = loadLayers(), pegs = count * pegsPerSlice(count), gap = TAU / pegs;
  const { plan, frames } = timeline({ count, winnerIndex });
  const { base, facePix, faceCover, faceDark, ringPix, ringLit, ringDark, armStart, armPix } = L, n = facePix.length, N = W * H;

  // ---------------------------------------------------------------- one block of memory shared with the kernel
  const kernel = new WebAssembly.Instance(kernelCode, {}).exports;
  let top = kernel.start();
  const reserve = bytes => { top = Math.ceil(top / 16) * 16; const at = top; top += bytes; return at; };
  const size = columns => 4 * ROWS * (columns + 1), face = columns => ({ A: reserve(size(columns)), B: reserve(size(columns)), columns });
  const at = { frame: reserve(4 * N), yuv: reserve(1.5 * N), gamma: reserve(4096), level: reserve(4 * (NA + 1)), hot: reserve(112 * Math.ceil(n / 4)), cold: reserve(80 * Math.ceil(n / 4)),
    base: reserve(4 * N), drop: reserve(4 * N), kind: reserve(4 * N), ring: reserve(16 * ringPix.length), edge: reserve(8 * n), order: reserve(4 * n),
    linear: reserve(1024), gamma16: reserve(65536), peg: reserve(L.peg.byteLength), box: reserve(16 * PEG_BINS), armPix: reserve(armPix.byteLength), armCol: reserve(L.armCol.byteLength),
    // Sums per pixel, then the pixels touched. Reserved for the whole picture, but memory is only used where something is drawn.
    shade: reserve(4 * N), tint: reserve(16 * N), seen: reserve(N), list: reserve(4 * N), arm: reserve(16 * N), armSeen: reserve(N), armList: reserve(4 * N),
    smearList: reserve(4 * N), smearShade: reserve(4 * N), smearTint: reserve(16 * N), smearDone: reserve(4 * N) };
  const sharp = face(NA), half = face(NA / 2), quarter = face(NA / 4), soft = { ...quarter, B: reserve(size(NA / 4)) };
  const slots = Array.from({ length: SLOTS }, () => ({ ...face(NA), key: '', used: 0 }));
  kernel.memory.grow(Math.ceil(top / 65536) - kernel.memory.buffer.byteLength / 65536);
  const ram = kernel.memory.buffer, texels = (p, columns) => new Uint32Array(ram, p, ROWS * (columns + 1));
  const level = new Float32Array(ram, at.level, NA + 1);
  const put = (p, from) => new from.constructor(ram, p, from.length).set(from);
  put(at.frame, base); put(at.base, base); put(at.linear, LINEAR); put(at.gamma16, GAMMA); put(at.peg, L.peg); put(at.armPix, armPix); put(at.armCol, L.armCol);
  new Uint8Array(ram, at.gamma, 4096).forEach((_, i, a) => { a[i] = Math.round(255 * Math.pow(i / 4095, 2 / 2.2)); });
  {
    // Each face pixel is worked out on its own, so their order is free. In small squares, neighbours share the texels just read.
    const tile = p => (p / W >> 4) * 64 + (p % W >> 4), from = new Uint32Array(64 * 64 + 1), order = new Uint32Array(ram, at.order, n);
    for (let j = 0; j < n; j++) from[tile(facePix[j]) + 1]++;
    for (let i = 0; i < 64 * 64; i++) from[i + 1] += from[i];
    for (let j = 0; j < n; j++) order[from[tile(facePix[j])]++] = j;
    // Two empty places for blurred faces hold the records meanwhile; blur() always fills a place completely before it is used.
    put(slots[0].A, L.hot); put(slots[1].A, L.cold); kernel.arrange(slots[0].A, slots[1].A, at.order, n, at.hot, at.cold);
  }
  // What the pegs need to know about each pixel: rim, face or neither, and how far it lies below the peg tops.
  const kind = new Int32Array(ram, at.kind, N), drop = new Float32Array(ram, at.drop, N), ring = new Uint16Array(ram, at.ring, 8 * ringPix.length), edge = new Uint32Array(ram, at.edge, 2 * n);
  const below = p => 0.135 - height(Math.hypot(toX(p % W + 0.5), toY((p / W | 0) + 0.5)));
  let edges = 0;
  for (let i = 0; i < ringPix.length; i++) {
    const p = ringPix[i];
    kind[p] = i + 1; drop[p] = below(p);
    for (let c = 0; c < 3; c++) { ring[8 * i + c] = ringLit[3 * i + c]; ring[8 * i + 4 + c] = ringDark[3 * i + c]; }
  }
  for (let j = 0; j < n; j++) {
    const p = facePix[j];
    if (faceCover[j] === 255) { kind[p] = -1 - faceDark[j]; drop[p] = below(p); } else { edge[2 * edges] = p; edge[2 * edges++ + 1] = faceCover[j]; }
  }
  kernel.prepare(at.base, at.frame, at.drop, at.kind, at.ring, at.linear, at.gamma16, at.peg, at.box, at.shade, at.tint, at.seen, at.list, CAST[0], CAST[1]);
  const layout = buildFace(labels, texels(sharp.A, NA), texels(sharp.B, NA));
  for (const c of ['A', 'B']) { halve(texels(sharp[c], NA), NA, texels(half[c], NA / 2)); halve(texels(half[c], NA / 2), NA / 2, texels(quarter[c], NA / 4)); }
  softenRows(texels(quarter.B, NA / 4), NA / 4, texels(soft.B, NA / 4));

  // ---------------------------------------------------------------- motion blur: a small shelf of blurred faces
  let tick = 0;
  function faceFor(sweep, fade) {
    if (sweep < 0.0012) return sharp;
    const step = Math.round(Math.log(sweep) / Math.log(1.25)), fades = Math.round(fade * 2) / 2, key = `${step}/${fades}`;
    let t = slots.find(s => s.key === key);
    if (!t) {
      const s = 1.25 ** step, from = s < 0.005 ? sharp : s < 0.06 ? half : s < 0.2 ? quarter : soft;
      t = slots.reduce((a, b) => b.used < a.used ? b : a);
      t.key = key; t.columns = from.columns;
      const span = s / TAU * t.columns, whole = Math.floor(span), part = span - whole, w = Math.exp(-fades / Math.max(span, 1)), oldest = w ** (whole + 1);
      let total = part * oldest; for (let k = 0; k <= whole; k++) total += w ** k;
      kernel.blur(from.A, from.B, t.A, t.B, ROWS, t.columns, whole, part, w, oldest, total);
    }
    t.used = ++tick;
    return t;
  }

  // ---------------------------------------------------------------- the coloured face
  function drawFace(t, turn, glow) {
    const back = Math.floor((((turn / TAU) % 1) + 1) % 1 * ANG), shift = 8 + Math.log2(NA / t.columns);
    if (glow > 0) for (let i = 0; i <= t.columns; i++) {
      const id = Math.floor((i % t.columns + 0.5) / t.columns * count);
      level[i] = 1 + ((id === winnerIndex ? 1.55 : 0.42) - 1) * glow;
    }
    kernel.face(at.hot, at.cold, n, t.A, t.B, t.columns + 1, shift, back, at.frame, at.gamma, t === sharp ? 1 : 0, glow > 0 ? at.level : 0,
      count, Math.sqrt(HUE_MAX) / 65280 / LIGHT, 1 / 256 / 200 / LEAN, ROW0 * SCALE * ROWS_PER_PX);
    kernel.edges(at.edge, edges);                             // soft edge against the rim and hub
  }

  // ---------------------------------------------------------------- pegs
  // For every touched pixel: shadow, coverage and colour, summed over the moments the shutter was open.
  let touched = 0;                                            // pixels in at.list, put back before the next frame is drawn
  function addPegs(turn, weight, size) {
    for (let k = 0; k < pegs; k++) {
      const a = (((k * gap + turn) % TAU) + TAU) % TAU, fx = PEG_RING * Math.sin(a), fy = PEG_RING * Math.cos(a);
      // Only pegs on the lit side throw a shadow past the rim's own shadow onto the face.
      const reach = Math.hypot(fx - CAST[0] * 0.17, fy - CAST[1] * 0.17) < 0.80 ? 0.175 : 0.066;
      size = kernel.peg(fx, fy, reach, Math.round(a / TAU * PEG_BINS) % PEG_BINS, weight, size);
    }
    return size;
  }
  // Once the wheel passes more than a whole gap per exposure the pegs are an even smear, the same in every frame.
  let smear = null, smeared = false;
  function drawPegs(turn, sweep, fade) {
    if (sweep > gap) {
      const { smearList: list, smearShade: shade, smearTint: tint, smearDone: done } = at;
      if (smear) kernel.copy(list + 4 * smear.face, smear.rim, done, at.frame);
      else {
        let all = 0;
        for (let i = 0; i < 24; i++) all = addPegs(i / 24 * gap, 1 / 24, all);
        const face = kernel.keep(at.smearList, at.smearShade, at.smearTint, all), rim = all - face;
        kernel.finishPegs(list + 4 * face, shade + 4 * face, tint + 16 * face, rim, 1);
        kernel.copy(list + 4 * face, rim, at.frame, done);    // the rim part never changes, so keep its finished pixels
        smear = { face, rim };
      }
      kernel.finishPegs(list, shade, tint, smear.face, 1);
      smeared = true;
      return;
    }
    const moments = Math.max(1, Math.min(14, Math.ceil(sweep * PEG_RING * SCALE / 2.2))), w = [];
    let total = 0;
    for (let i = 0; i < moments; i++) total += w[i] = Math.exp(-fade * (i + 0.5) / moments);
    for (let i = 0; i < moments; i++) touched = addPegs(turn - (moments > 1 ? sweep * (i + 0.5) / moments : 0), w[i] / total, touched);
    kernel.finishPegs(at.list, at.shade, at.tint, touched, 0);
  }

  // ---------------------------------------------------------------- mount and blade
  let share = new Float64Array(ARM_BINS), shareBefore = new Float64Array(ARM_BINS).fill(-1), armSize = 0;
  function drawPointer(arm, before, fade) {
    const moments = Math.max(1, Math.min(8, Math.ceil(Math.abs(arm - before) / 0.025)));
    share.fill(0);
    let total = 0;
    for (let i = 0; i < moments; i++) total += Math.exp(-fade * (i + 0.5) / moments);
    for (let i = 0; i < moments; i++) {
      const k = (i + 0.5) / moments, a = moments > 1 ? arm + (before - arm) * k : arm, w = Math.exp(-fade * k) / total;
      const b = Math.max(0, Math.min(ARM_BINS - 1.001, (a - ARM_FROM) / ARM_STEP)), lo = Math.floor(b + 1e-6), f = Math.max(0, b - lo);
      share[lo] += w * (1 - f); share[lo + 1] += w * f;
    }
    if (share.some((w, b) => w !== shareBefore[b])) {
      kernel.clearSwing(at.arm, at.armSeen, at.armList, armSize); armSize = 0;
      for (let b = 0; b < ARM_BINS; b++) {
        if (share[b] < 1e-4) continue;
        armSize = kernel.swing(at.armPix + 4 * armStart[b], at.armCol + 8 * armStart[b], armStart[b + 1] - armStart[b], share[b], at.arm, at.armSeen, at.armList, armSize);
      }
      [share, shareBefore] = [shareBefore, share];
    }
    kernel.finishPointer(at.arm, at.armList, armSize);
  }

  // ---------------------------------------------------------------- one frame
  /** Draws a given state. The same buffer (RGBA bytes) is returned every time. */
  function drawState({ turn, step, arm, armBefore, glow }) {
    const fast = ease(step / 0.15), sweep = step * (0.8 + 1.2 * fast), fade = 2.2 * fast;
    // Put back what the last pegs and pointer covered. The face is drawn afresh below.
    kernel.copy(at.list, touched, at.base, at.frame); touched = 0;
    kernel.copy(at.armList, armSize, at.base, at.frame);
    if (smeared) { kernel.copy(at.smearList, smear.face + smear.rim, at.base, at.frame); smeared = false; }
    drawFace(faceFor(sweep, fade), turn, glow);
    drawPegs(turn, sweep, fade);
    drawPointer(arm, armBefore, fade);
    return rgba32;
  }
  const rgba32 = new Uint32Array(ram, at.frame, N);
  const planar = Buffer.from(ram, at.yuv, 1.5 * W * H);
  return { plan, frames, layout, pegs, drawState, draw: i => drawState(frames[i]),
    rgba: Buffer.from(ram, at.frame, 4 * W * H),
    /** The current frame as planar YUV 4:2:0, BT.709 limited range. Also one reused buffer. */
    yuv() { kernel.yuv(at.frame, at.yuv, W, H); return planar; } };
}
