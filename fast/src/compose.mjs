// Puts one frame together from the baked layers: still picture, lit face, pegs, pointer.
import { WIDTH as W, HEIGHT as H, SCALE, TAU, PEG_RING, PEG_R, MAX_ENTRIES, ease, toX, toY, pegsPerSlice } from './geometry.mjs';
import { readFileSync } from 'node:fs';
import { loadLayers, ANG, LIGHT, LEAN, ROWS, ROWS_PER_PX, ROW0, PEG_BINS, PEG_PATCH, PEG_ZOOM, ARM_FROM, ARM_STEP, ARM_BINS } from './bake.mjs';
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
  const n = L.facePix.length, { facePix, faceCover, faceDark } = L;

  // ---------------------------------------------------------------- one block of memory shared with the kernel
  const kernel = new WebAssembly.Instance(kernelCode, {}).exports;
  let top = 1024;
  const reserve = bytes => { const at = top; top = Math.ceil((top + bytes) / 16) * 16; return at; };
  const size = columns => 4 * ROWS * (columns + 1), face = columns => ({ A: reserve(size(columns)), B: reserve(size(columns)), columns });
  const at = { frame: reserve(4 * W * H), yuv: reserve(1.5 * W * H), gamma: reserve(4096), weights: reserve(4096), level: reserve(4 * (NA + 1)), hot: reserve(32 * n), cold: reserve(32 * n) };
  const sharp = face(NA), half = face(NA / 2), quarter = face(NA / 4), soft = { ...quarter, B: reserve(size(NA / 4)) };
  const slots = Array.from({ length: SLOTS }, () => ({ ...face(NA), key: '', used: 0 }));
  kernel.memory.grow(Math.ceil(top / 65536) - kernel.memory.buffer.byteLength / 65536);
  const ram = kernel.memory.buffer, texels = (p, columns) => new Uint32Array(ram, p, ROWS * (columns + 1));
  const frame = new Uint32Array(ram, at.frame, W * H), level = new Float32Array(ram, at.level, NA + 1);
  frame.set(L.base);
  new Uint8Array(ram, at.gamma, 4096).forEach((_, i, a) => { a[i] = Math.round(255 * Math.pow(i / 4095, 2 / 2.2)); });
  new Uint16Array(ram, at.weights, 2048).forEach((_, i, a) => { a[i] = i % 8 < 4 ? 256 - (i >> 3) : i >> 3; });
  new Int16Array(ram, at.hot, 16 * n).set(L.hot); new Int16Array(ram, at.cold, 16 * n).set(L.cold);
  delete L.hot; delete L.cold;
  const layout = buildFace(labels, texels(sharp.A, NA), texels(sharp.B, NA));
  for (const c of ['A', 'B']) { halve(texels(sharp[c], NA), NA, texels(half[c], NA / 2)); halve(texels(half[c], NA / 2), NA / 2, texels(quarter[c], NA / 4)); }
  softenRows(texels(quarter.B, NA / 4), NA / 4, texels(soft.B, NA / 4));
  const edge = []; for (let j = 0; j < n; j++) if (faceCover[j] < 255) edge.push(j);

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
    kernel.face(at.hot, at.cold, n, t.A, t.B, t.columns + 1, shift, back, at.frame, at.gamma, at.weights, t === sharp ? 1 : 0, glow > 0 ? at.level : 0,
      count, Math.sqrt(HUE_MAX) / 65280 / LIGHT, 1 / 256 / 200 / LEAN, ROW0 * SCALE * ROWS_PER_PX);
    for (const j of edge) {                                   // soft edge against the rim and hub
      const p = facePix[j], k = faceCover[j], v = frame[p], o = L.base[p];
      const ch = s => Math.round(((v >>> s & 255) * k + (o >>> s & 255) * (255 - k)) / 255);
      frame[p] = ch(0) | ch(8) << 8 | ch(16) << 16 | 0xff000000;
    }
  }

  // ---------------------------------------------------------------- pegs
  // For every touched pixel: shadow, coverage and colour, summed over the moments the shutter was open.
  const ringAt = new Int32Array(W * H).fill(-1), faceAt = new Int32Array(W * H).fill(-1);
  L.ringPix.forEach((p, i) => { ringAt[p] = i; }); facePix.forEach((p, i) => { if (faceCover[i] === 255) faceAt[p] = i; });
  const drop = new Float32Array(W * H);                       // how far each pixel lies below the peg tops
  for (const list of [L.ringPix, facePix]) for (const p of list) drop[p] = 0.135 - height(Math.hypot(toX(p % W + 0.5), toY((p / W | 0) + 0.5)));
  const tray = () => ({ v: new Float32Array(5 * W * H), seen: new Uint8Array(W * H), list: new Uint32Array(W * H), size: 0 });
  const now = tray();
  const clear = t => { for (let i = 0; i < t.size; i++) { const p = t.list[i]; const o = 5 * p; t.seen[p] = 0; t.v[o] = t.v[o + 1] = t.v[o + 2] = t.v[o + 3] = t.v[o + 4] = 0; } t.size = 0; };

  function addPegs(t, turn, weight) {
    const { v, seen, list } = t, { peg } = L, half = PEG_PATCH / 2 / PEG_ZOOM;
    for (let k = 0; k < pegs; k++) {
      const at = (((k * gap + turn) % TAU) + TAU) % TAU, fx = PEG_RING * Math.sin(at), fy = PEG_RING * Math.cos(at);
      const cx = fx * SCALE + W / 2, cy = H / 2 - (fy - 0.085) * SCALE;
      // Shadow. Only pegs on the lit side reach past the rim's own shadow onto the face.
      const reach = Math.hypot(fx - CAST[0] * 0.17, fy - CAST[1] * 0.17) < 0.80 ? 0.175 : 0.066;
      const x0 = Math.floor(cx - 6), x1 = Math.ceil(cx - CAST[0] * reach * SCALE + 8), y0 = Math.floor(cy - 6), y1 = Math.ceil(cy + CAST[1] * reach * SCALE + 8);
      for (let y = Math.max(0, y0); y < y1 && y < H; y++) {
        // The shadow is a slanted strip: visit only the part of this row it can reach.
        const qy = fy - toY(y + 0.5), mid = (fx - qy * CAST[0] / CAST[1]) * SCALE + W / 2, reachX = 0.036 / CAST[1] * SCALE;
        const from = Math.max(x0, Math.floor(mid - reachX)), to = Math.min(x1, Math.ceil(mid + reachX));
        for (let x = from, p = y * W + from; x < to; x++, p++) {
          if (ringAt[p] < 0 && faceAt[p] < 0) continue;
          const h = drop[p], rx = CAST[0] * h, ry = CAST[1] * h, qx = fx - toX(x + 0.5);
          let along = (qx * rx + qy * ry) / (rx * rx + ry * ry); along = along < 0 ? 0 : along > 1 ? 1 : along;
          const ex = qx - rx * along, ey = qy - ry * along, s = 0.002 + 0.012 * along, d = Math.sqrt(ex * ex + ey * ey) - PEG_R;
          if (d >= s) continue;
          let k = d <= -s ? 0 : (d + s) / (2 * s); k = k * k * (3 - 2 * k);
          if (!seen[p]) { seen[p] = 1; list[t.size++] = p; }
          v[5 * p] += weight * (1 - k);
        }
      }
      // The peg itself, from the baked view nearest to this angle.
      const bin = Math.round(at / TAU * PEG_BINS) % PEG_BINS, o = bin * PEG_PATCH * PEG_PATCH;
      for (let y = Math.ceil(cy - half); y < cy + half - 0.5; y++) {
        const py = (y + 0.5 - cy) * PEG_ZOOM + PEG_PATCH / 2 - 0.5, yi = Math.floor(py), gy = py - yi;
        if (yi < 0 || yi >= PEG_PATCH - 1) continue;
        for (let x = Math.ceil(cx - half); x < cx + half - 0.5; x++) {
          const pxx = (x + 0.5 - cx) * PEG_ZOOM + PEG_PATCH / 2 - 0.5, xi = Math.floor(pxx), gx = pxx - xi;
          if (xi < 0 || xi >= PEG_PATCH - 1) continue;
          const i = 4 * (o + yi * PEG_PATCH + xi), i2 = i + 4 * PEG_PATCH;
          if (peg[i + 3] + peg[i + 7] + peg[i2 + 3] + peg[i2 + 7] === 0) continue;
          const p = y * W + x, a = (1 - gx) * (1 - gy) * weight, b = gx * (1 - gy) * weight, c = (1 - gx) * gy * weight, d = gx * gy * weight;
          if (!seen[p]) { seen[p] = 1; list[t.size++] = p; }
          for (let q = 0; q < 4; q++) v[5 * p + 1 + q] += peg[i + q] * a + peg[i + 4 + q] * b + peg[i2 + q] * c + peg[i2 + 4 + q] * d;
        }
      }
    }
  }
  function finishPegs(t) {
    const { v, list, size } = t, { ringLit, ringDark } = L;
    for (let i = 0; i < size; i++) {
      const p = list[i], o = 5 * p, shadow = Math.min(1, v[o]), keep = Math.max(0, 1 - v[o + 4] / 65532), k = ringAt[p];
      let r, g, b;
      if (k >= 0) {
        r = ringLit[3 * k] + (ringDark[3 * k] - ringLit[3 * k]) * shadow;
        g = ringLit[3 * k + 1] + (ringDark[3 * k + 1] - ringLit[3 * k + 1]) * shadow;
        b = ringLit[3 * k + 2] + (ringDark[3 * k + 2] - ringLit[3 * k + 2]) * shadow;
      } else {
        const c = frame[p], f = faceAt[p], m = f < 0 ? 1 : 1 - (1 - faceDark[f] / 255) * shadow;
        r = LINEAR[c & 255] * m; g = LINEAR[c >>> 8 & 255] * m; b = LINEAR[c >>> 16 & 255] * m;
      }
      r = r * keep + v[o + 1]; g = g * keep + v[o + 2]; b = b * keep + v[o + 3];
      frame[p] = GAMMA[Math.min(65535, r) | 0] | GAMMA[Math.min(65535, g) | 0] << 8 | GAMMA[Math.min(65535, b) | 0] << 16 | 0xff000000;
    }
  }
  // Once the wheel passes more than a whole gap per exposure the pegs are an even smear.
  let smear = null;
  function drawPegs(turn, sweep, fade) {
    if (sweep > gap) {
      if (!smear) {                                           // the rim part never changes, so keep its finished pixels
        smear = tray();
        for (let i = 0; i < 24; i++) addPegs(smear, i / 24 * gap, 1 / 24);
        finishPegs(smear);
        smear.rim = smear.list.slice(0, smear.size).filter(p => ringAt[p] >= 0);
        smear.done = smear.rim.map(p => frame[p]);
        const rest = smear.list.slice(0, smear.size).filter(p => ringAt[p] < 0);
        smear.list.set(rest); smear.size = rest.length;
        return;
      }
      const { rim, done } = smear;
      for (let i = 0; i < rim.length; i++) frame[rim[i]] = done[i];
      finishPegs(smear);
      return;
    }
    const moments = Math.max(1, Math.min(14, Math.ceil(sweep * PEG_RING * SCALE / 2.2))), w = [];
    let total = 0;
    for (let i = 0; i < moments; i++) total += w[i] = Math.exp(-fade * (i + 0.5) / moments);
    for (let i = 0; i < moments; i++) addPegs(now, turn - (moments > 1 ? sweep * (i + 0.5) / moments : 0), w[i] / total);
    finishPegs(now);
    clear(now);
  }

  // ---------------------------------------------------------------- mount and blade
  const armTray = tray(), share = new Float64Array(ARM_BINS);
  function drawPointer(arm, before, fade) {
    const { v, seen, list } = armTray, { armStart, armPix, armCol } = L;
    const moments = Math.max(1, Math.min(8, Math.ceil(Math.abs(arm - before) / 0.025)));
    share.fill(0);
    let total = 0;
    for (let i = 0; i < moments; i++) total += Math.exp(-fade * (i + 0.5) / moments);
    for (let i = 0; i < moments; i++) {
      const k = (i + 0.5) / moments, at = moments > 1 ? arm + (before - arm) * k : arm, w = Math.exp(-fade * k) / total;
      const b = Math.max(0, Math.min(ARM_BINS - 1.001, (at - ARM_FROM) / ARM_STEP)), lo = Math.floor(b + 1e-6), f = Math.max(0, b - lo);
      share[lo] += w * (1 - f); share[lo + 1] += w * f;
    }
    for (let b = 0; b < ARM_BINS; b++) {
      const w = share[b];
      if (w < 1e-4) continue;
      for (let i = armStart[b]; i < armStart[b + 1]; i++) {
        const p = armPix[i], o = 5 * p;
        if (!seen[p]) { seen[p] = 1; list[armTray.size++] = p; }
        v[o] += armCol[4 * i] * w; v[o + 1] += armCol[4 * i + 1] * w; v[o + 2] += armCol[4 * i + 2] * w; v[o + 3] += (1 - armCol[4 * i + 3] / 65535) * w;
      }
    }
    for (let i = 0; i < armTray.size; i++) {
      const p = list[i], o = 5 * p, c = frame[p], keep = 1 - v[o + 3];
      frame[p] = GAMMA[Math.min(65535, LINEAR[c & 255] * keep + v[o]) | 0] | GAMMA[Math.min(65535, LINEAR[c >>> 8 & 255] * keep + v[o + 1]) | 0] << 8
               | GAMMA[Math.min(65535, LINEAR[c >>> 16 & 255] * keep + v[o + 2]) | 0] << 16 | 0xff000000;
    }
    clear(armTray);
  }

  // ---------------------------------------------------------------- one frame
  const { ringPix, armPix, base } = L, behind = Uint32Array.from(new Set(armPix)).filter(p => ringAt[p] < 0 && faceAt[p] < 0);
  /** Draws a given state. The same buffer (RGBA bytes) is returned every time. */
  function drawState({ turn, step, arm, armBefore, glow }) {
    const fast = ease(step / 0.15), sweep = step * (0.8 + 1.2 * fast), fade = 2.2 * fast;
    for (let i = 0; i < ringPix.length; i++) frame[ringPix[i]] = base[ringPix[i]];
    for (let i = 0; i < behind.length; i++) frame[behind[i]] = base[behind[i]];
    drawFace(faceFor(sweep, fade), turn, glow);
    drawPegs(turn, sweep, fade);
    drawPointer(arm, armBefore, fade);
    return frame;
  }
  const planar = Buffer.from(ram, at.yuv, 1.5 * W * H);
  return { plan, frames, layout, pegs, drawState, draw: i => drawState(frames[i]),
    rgba: Buffer.from(ram, at.frame, 4 * W * H),
    /** The current frame as planar YUV 4:2:0, BT.709 limited range. Also one reused buffer. */
    yuv() { kernel.yuv(at.frame, at.yuv, W, H); return planar; } };
}
