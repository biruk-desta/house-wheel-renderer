// Ivory names, drawn once as a disc of radius R; `data` holds the amount of ivory in every colour channel.
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TAU, SCALE, FACE_IN, FACE_OUT } from './geometry.mjs';

export const R = 1024;

// Bundled fonts, tried in this order. The emoji are single-colour because names are raised ivory. The large CJK files
// are read only when a name needs them. One exception to the order: for an emoji that carries the colour selector U+FE0F,
// such as a red heart, Skia prefers the machine's own colour emoji font when there is one; ivory() keeps those legible.
const FONTS = [['Wheel Label', 'NunitoSans'], ['Wheel Latin', 'NotoSans'], ['Wheel Arabic', 'NotoSansArabic'], ['Wheel Emoji', 'NotoEmoji'],
  ['Wheel CJK', 'NotoSansSC'], ['Wheel Hangul', 'NotoSansKR']].map(([family, file]) => ({ family, file, ranges: null }));
export const font = size => `700 ${size}px ${FONTS.map(f => `"${f.family}"`).join(', ')}, sans-serif`;
function covers(f, code) {
  if (!f.ranges) {
    const at = fileURLToPath(new URL(`../assets/fonts/${f.file}-Bold.ttf`, import.meta.url)), data = readFileSync(at);
    if (!GlobalFonts.register(data, f.family)) throw new Error(`cannot load ${at}`);
    f.ranges = characters(data);
  }
  return f.ranges.some(([a, b]) => code >= a && code <= b);
}

/** The character ranges a TrueType font covers, from its cmap table (formats 4 and 12). */
function characters(b) {
  const ranges = [];
  for (let i = 0; i < b.readUInt16BE(4); i++) {
    const entry = 12 + 16 * i;
    if (b.toString('latin1', entry, entry + 4) !== 'cmap') continue;
    const cmap = b.readUInt32BE(entry + 8);
    for (let k = 0; k < b.readUInt16BE(cmap + 2); k++) {
      const t = cmap + b.readUInt32BE(cmap + 4 + 8 * k + 4), format = b.readUInt16BE(t);
      if (format === 12) for (let g = 0; g < b.readUInt32BE(t + 12); g++) ranges.push([b.readUInt32BE(t + 16 + 12 * g), b.readUInt32BE(t + 20 + 12 * g)]);
      if (format === 4) {
        const n = b.readUInt16BE(t + 6);                      // twice the number of segments
        for (let g = 0; g < n; g += 2) ranges.push([b.readUInt16BE(t + 16 + n + g), b.readUInt16BE(t + 14 + g)]);
      }
    }
  }
  return ranges;
}

/**
 * The characters of a label that no bundled font has, or an empty string; also loads the fonts the label needs.
 * Invisible characters (joiners, variation selectors) are not counted. This is only a report: the name is drawn
 * unchanged either way, and the system's own fonts supply what they can.
 */
export const missingGlyphs = label => [...new Set(label)].filter(c => !/\p{Default_Ignorable_Code_Point}/u.test(c) && !FONTS.some(f => covers(f, c.codePointAt(0)))).join('');

// Scripts whose letters can be placed one at a time along the curve. Any other (Arabic, Hebrew, Devanagari, Thai...)
// joins, reorders or runs right to left, so it is drawn as one whole string along the spoke.
const SEPARATE = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Georgian}\p{Script=Ethiopic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\p{Script=Hangul}\p{Script=Common}\p{Script=Inherited}]*$/u;
const SHORT = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Nd}\p{P}\p{Zs}]*$/u;       // letters that leave room above and below
export const RIGHT_TO_LEFT = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}]/u;

const SMALLEST = 12 / SCALE * R;                              // 12 px in the finished video

export function nameArt(labels) {
  const art = createCanvas(2 * R, 2 * R), c = art.getContext('2d'), slice = TAU / labels.length;
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  c.fillStyle = '#fff'; c.textAlign = 'center'; c.translate(R, R);
  const missing = labels.map(missingGlyphs);
  const widthAt = (text, size) => { c.font = font(size); return c.measureText(text).width; };
  const base = 0.605 * R, room = (Math.min(slice, Math.PI) - 0.17) * base;
  const outer = 0.815 * R, inner = (FACE_IN + 0.06) * R;
  const sized = labels.map(label => {
    const name = label.replace(/\s+/g, ' ').trim();           // as a web page shows it; the label itself is not changed
    const unit = widthAt(name, 100) / 100, tall = SHORT.test(name) ? 0.80 : 0.95;      // width and height per unit of font size
    const fits = size => {
      const from = outer - unit * size;
      return from >= inner && size * tall <= 2 * from * Math.sin(Math.min(slice, Math.PI) / 2) - 0.030 * R;
    };
    let radial = 130;
    while (radial > SMALLEST && !fits(radial)) radial--;
    return { name, curved: Math.min(180, Math.floor(room / unit)), radial, whole: fits(radial) };
  });
  // One style for the whole wheel. Curved is the original look; crowded slices or long names read better along the spoke.
  const least = key => Math.min(...sized.map(s => s[key]));
  const curve = labels.every(name => SEPARATE.test(name)) && (least('curved') >= 80 || least('curved') >= least('radial'));
  const layout = sized.map(({ name, curved, radial, whole }, slot) => {
    let text = name;
    const done = (way, size) => ({ label: labels[slot], text, shortened: text !== name, way, px: +(size * SCALE / R).toFixed(1), missing: missing[slot] });
    if (curve) {                                              // along the curve, upright when it reaches the pointer
      const size = Math.max(curved, Math.ceil(SMALLEST));
      if (curved < size) text = shorten(name, room, size);
      const width = widthAt(text, size), letters = [...segments.segment(text)].map(s => s.segment);
      letters.forEach((letter, i) => {
        const x = c.measureText(letters.slice(0, i + 1).join('')).width - c.measureText(letter).width / 2 - width / 2;
        c.save(); c.rotate((slot + 0.5) * slice + x / base); c.fillText(letter, 0, -base); c.restore();
      });
      return done('curved', size);
    }
    if (!whole) text = shorten(name, outer - inner, radial);
    c.save(); c.font = font(radial); c.textAlign = 'right'; c.direction = RIGHT_TO_LEFT.test(name) ? 'rtl' : 'ltr';
    c.rotate((slot + 0.5) * slice - Math.PI / 2); c.fillText(text, outer, radial * 0.35); c.restore();
    return done('radial', radial);
  });
  function shorten(name, room, size) {
    const letters = [...segments.segment(name)].map(s => s.segment);
    while (letters.length > 1 && widthAt(letters.join('') + '…', size) > room) letters.pop();
    return letters.join('') + '…';
  }
  return { data: ivory(c.getImageData(0, 0, 2 * R, 2 * R).data), layout };
}

/** White text gives its own coverage. Colour glyphs become light and dark ivory, and even black ones stay visible. */
export function ivory(d) {
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    if (a) d[i] = d[i + 1] = d[i + 2] = Math.round(a * (0.4 + 0.6 * (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255));
    d[i + 3] = 255;
  }
  return d;
}
