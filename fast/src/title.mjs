// An optional band with the group's title, joined on above the finished wheel picture. The wheel itself is never redrawn.
import { createCanvas } from '@napi-rs/canvas';
import { WIDTH as W, HEIGHT as H, TITLE_HEIGHT as T } from './geometry.mjs';
import { font, ivory, missingGlyphs, RIGHT_TO_LEFT } from './labels.mjs';

const LARGEST = 32, SMALLEST = 22, ROOM = W - 2 * 40;
const IVORY = [233, 224, 206], COPPER = [201, 146, 108];

/** Returns the title unchanged, or undefined when there is none. A blank or non-text title is refused, as names are. */
export function checkTitle(title) {
  if (title !== undefined && (typeof title !== 'string' || !title.trim())) throw new TypeError('title must be a non-empty string when it is given');
  return title;
}

/** White text on a clear canvas, as large as fits and cut between whole characters with "…" when even the smallest does not. */
function lettering(title) {
  const canvas = createCanvas(W, T), c = canvas.getContext('2d'), missing = missingGlyphs(title);       // also loads the fonts
  const name = title.replace(/\s+/g, ' ').trim(), widthAt = (text, size) => { c.font = font(size); return c.measureText(text).width; };
  const px = Math.max(SMALLEST, Math.min(LARGEST, Math.floor(ROOM / (widthAt(name, 100) / 100))));
  let text = name;
  if (widthAt(text, px) > ROOM) {
    const letters = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(name)].map(s => s.segment);
    do { letters.pop(); text = `${letters.join('').trimEnd()}…`; } while (letters.length > 1 && widthAt(text, px) > ROOM);
  }
  c.font = font(px); c.fillStyle = '#fff'; c.textAlign = 'center'; c.direction = RIGHT_TO_LEFT.test(name) ? 'rtl' : 'ltr';
  c.fillText(text, W / 2, 30 + px * 0.35);
  return { ink: ivory(c.getImageData(0, 0, W, T).data), layout: { text, shortened: text !== name, px, missing } };
}

/** The band as RGBA. `wheel` is any finished frame (RGBA): its top rows never move, and the band carries their colours on upwards. */
function paint(ink, wheel) {
  const band = new Uint8ClampedArray(4 * W * T), REACH = 24, ROWS = 4;
  for (let x = 0; x < W; x++) {
    const back = [0, 0, 0], from = Math.max(0, x - REACH), to = Math.min(W - 1, x + REACH);
    for (let y = 0; y < ROWS; y++) for (let i = from; i <= to; i++) for (let k = 0; k < 3; k++) back[k] += wheel[4 * (y * W + i) + k];
    const line = Math.max(0, 1 - ((x + 0.5 - W / 2) / 190) ** 2) ** 2;                                 // a fine copper line that fades out at both ends
    for (let y = 0; y < T; y++) {
      const o = 4 * (y * W + x), grain = Math.sin(12.9898 * x + 78.233 * y) * 43758.5453, noise = grain - Math.floor(grain) - 0.5;
      const letter = ink[o] / 255, rule = y === 57 ? 0.62 * line : y === 58 ? 0.24 * line : 0;
      for (let k = 0; k < 3; k++) {
        const under = back[k] / (ROWS * (to - from + 1)) * (1 - rule) + COPPER[k] * rule + noise;
        band[o + k] = under * (1 - letter) + IVORY[k] * letter;
      }
    }
  }
  return band;
}

/** Same whole-number BT.709 conversion as yuv() in assembly/kernel.ts, so the two parts meet without a step in colour. */
function write(band, out) {
  const size = W * (T + H), U = size, V = size * 5 / 4;
  for (let y = 0; y < T; y++) for (let x = 0; x < W; x++) {
    const o = 4 * (y * W + x);
    out[y * W + x] = (47 * band[o] + 157 * band[o + 1] + 16 * band[o + 2] + 128 >> 8) + 16;
  }
  for (let y = 0, p = 0; y < T; y += 2) for (let x = 0; x < W; x += 2, p++) {
    let r = 0, g = 0, b = 0;
    for (const q of [y * W + x, y * W + x + 1, (y + 1) * W + x, (y + 1) * W + x + 1]) { r += band[4 * q]; g += band[4 * q + 1]; b += band[4 * q + 2]; }
    const round = (128 << 18) + (1 << 17);
    out[U + p] = round + 28784 * b - 6598 * r - 22186 * g >> 18;
    out[V + p] = round + 28784 * r - 2639 * b - 26145 * g >> 18;
  }
}

/**
 * Adds the band above a wheel from createRenderer(), which must have drawn a frame. The band is drawn once; join(yuv) then
 * only copies a finished wheel picture in below it and returns the taller one (planar YUV 4:2:0, one reused buffer).
 */
export function titleBand(title, wheel) {
  const { ink, layout } = lettering(title), tall = Buffer.allocUnsafe(1.5 * W * (T + H)), size = W * (T + H), strip = W * T, full = W * H;
  write(paint(ink, wheel), tall);
  return { layout, join(yuv) {
    tall.set(yuv.subarray(0, full), strip);
    tall.set(yuv.subarray(full, full * 5 / 4), size + strip / 4);
    tall.set(yuv.subarray(full * 5 / 4, full * 3 / 2), size * 5 / 4 + strip / 4);
    return tall;
  } };
}
