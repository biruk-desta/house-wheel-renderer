import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkJob, renderVideo } from './fast/render.mjs';
import { createRenderer } from './fast/src/compose.mjs';
import { plan, timeline } from './fast/src/motion.mjs';
import { nameArt, R } from './fast/src/labels.mjs';
import { TAU, WIDTH as W, HEIGHT as H, SCALE, FRAMES, pegsPerSlice, restingTurn, slotUnderPointer } from './fast/src/geometry.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'wheel-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const EIGHT = ['Mira', 'Nova', 'Iris', 'Luna', 'Jade', 'Vera', 'Opal', 'Cleo'];
const FIFTY = ('Abel Bryn Cato Dara Edda Finn Gale Hana Ivor Juno Kira Lior Mina Nilo Orla Pax Quin Rhea Silas Tova Ursa Vito Wren Xeno Yara Zeke ' +
  'Aster Basil Clove Dove Ember Fern Glade Hazel Indigo Jasper Koa Lark Maple North Onyx Piper Quill Rowan Sage Thorn Umber Vale Willow Zinnia').split(' ');

const named = labels => labels.map(label => ({ label }));
const job = (labels, winnerIndex) => ({ entries: named(labels), winnerIndex });

test('the winner must be supplied; nothing is chosen here', () => {
  for (const winnerIndex of [undefined, null, -1, 8, 1.5, '3', NaN]) assert.throws(() => checkJob(job(EIGHT, winnerIndex)), /winnerIndex/);
  for (const entries of [undefined, [], named(Array(51).fill('a')), named(['a', ' ']), named(['a', 3]), ['a']]) assert.throws(() => checkJob({ entries, winnerIndex: 0 }), /entries/);
  assert.deepEqual(checkJob(job(['B', 'A'], 1)), { labels: ['B', 'A'], winnerIndex: 1 });
});

const WORLD = ['محمد علي', '李小龍', 'さくら', '김민준', 'Ana 🎉', '👩🏽‍💻 Dev', '❤️‍🔥', 'Надя Zoë'];

test('Arabic, CJK and emoji names are kept exactly and drawn from the bundled fonts', () => {
  for (let winnerIndex = 0; winnerIndex < WORLD.length; winnerIndex++) assert.deepEqual(checkJob(job(WORLD, winnerIndex)), { labels: WORLD, winnerIndex });
  const { layout } = createRenderer(job(WORLD, 1));
  assert.deepEqual(layout.map(l => l.text), WORLD);
  assert.deepEqual(layout.map(l => l.missing), WORLD.map(() => ''), 'joiners and variation selectors are not missing glyphs');
  assert.ok(layout.every(l => l.way === 'radial'), 'a wheel with Arabic draws whole strings');
  assert.ok(nameArt(WORLD.slice(1)).layout.every(l => l.way === 'curved'), 'CJK and emoji alone keep the original curve');
  // Not even invisible or compatibility characters are normalised away.
  const raw = ['Zoe\u0308', '\uF900', ' Ana  B ', 'a\u200db']; assert.deepEqual(checkJob(job(raw, 2)).labels, raw); assert.deepEqual(nameArt(raw).layout.map(l => l.label), raw);
  // Real glyphs, not repeated empty boxes: every single character leaves different ink.
  const ink = ['李', '小', '龍', 'さ', '김', '민', 'م', 'ع', '🎉', '🔥', '❤️', '👩🏽‍💻'].map(c => createHash('sha256').update(nameArt([c]).data).digest('hex'));
  assert.equal(new Set(ink).size, ink.length);
  // Dark or blue colour glyphs, which the machine's own emoji font may supply, still come out as clear ivory.
  for (const label of ['1️⃣', '✔️', '♠️', '❄️', '🔵']) {
    const { data } = nameArt([label]), inked = data.filter((v, i) => i % 4 === 0 && v);
    assert.ok(inked.length > 2000 && inked.reduce((s, v) => s + v, 0) / inked.length > 90, `${label} is legible`);
  }
  // Arabic letters join: the word differs from the same letters kept apart by invisible non-joiners.
  const size = label => nameArt([label]).data.reduce((s, v, i) => i % 4 ? s : s + v, 0);
  assert.notEqual(size('محمد'), size([...'محمد'].join('\u200c')));
});

test('a glyph no bundled font has is reported, never refused, removed or replaced', async () => {
  const names = ['ሰላም Ana', 'Nova', '\u200b'], outputPath = path.join(dir, 'unknown.mp4');
  const made = await renderVideo({ ...job(names, 0), outputPath, frameStart: 537, frameCount: 3 });
  assert.deepEqual(made.labels.map(l => l.text), names); assert.equal(made.winnerIndex, 0);
  assert.deepEqual(made.diagnostics, { missingGlyphs: [{ entry: 0, characters: 'ሰላም' }], shortened: [] });
});

test('frame ranges outside the clip are refused', async () => {
  for (const range of [{ frameStart: -1 }, { frameStart: 400 }, { frameCount: 0 }, { frameCount: 541 }, { frameStart: 1.5, frameCount: 2 }]) {
    await assert.rejects(renderVideo({ ...job(EIGHT, 0), outputPath: path.join(dir, 'never.mp4'), ...range }), /frameStart and frameCount/);
  }
});

test('every winner on every wheel from 1 to 50 rests exactly under the pointer', () => {
  for (let count = 1; count <= 50; count++) {
    assert.equal(pegsPerSlice(count) % 2, 1);
    for (let w = 0; w < count; w++) {
      const p = plan(restingTurn(0, count), w, count);
      assert.equal(p.end, restingTurn(w, count));
      assert.equal(slotUnderPointer(p.end, count), w);
    }
  }
});

test('the wheel never runs backwards and the pointer ends upright', () => {
  for (let count = 1; count <= 50; count++) for (const w of new Set([0, count >> 1, count - 1])) {
    const { plan: p, frames } = timeline({ count, winnerIndex: w });
    assert.equal(frames.length, FRAMES);
    for (let i = 1; i < FRAMES; i++) assert.ok(frames[i].turn >= frames[i - 1].turn, `${count}/${w} frame ${i}`);
    assert.ok(Math.abs(frames.at(-1).turn - p.end) < 2e-5 && slotUnderPointer(frames.at(-1).turn, count) === w);      // 0.001 degree
    assert.equal(frames.at(-1).glow, 1);
    for (const i of [-2, -1]) assert.ok(Math.abs(frames.at(i).arm) < 0.01, `pointer leans ${frames.at(i).arm} with ${count} entries`);
  }
});

test('a segment has exactly the pixels of the same frames in a full render', () => {
  const one = frames => {                                     // hash of each listed frame, from a fresh renderer
    const wheel = createRenderer(job(EIGHT, 2));
    return new Map(frames.map(i => { wheel.draw(i); return [i, createHash('sha256').update(wheel.yuv()).digest('hex')]; }));
  };
  const walk = one(Array.from({ length: 180 }, (_, i) => 3 * i + (i % 2))), listed = [...walk.keys()];
  for (const start of [0, 180, 360]) {
    const part = one(listed.filter(i => i >= start && i < start + 180));
    for (const [i, hash] of part) assert.equal(hash, walk.get(i), `frame ${i}`);
  }
});

// ---- the finished file, judged only from its decoded last frame
const CLI = new URL('./fast/render.mjs', import.meta.url).pathname;
function decode(file, frame) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `select=eq(n\\,${frame})`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { maxBuffer: 1e7 });
  assert.equal(raw.length, W * H);
  return (r, a) => {                                          // brightness at a radius and a clockwise angle from the pointer
    const x = W / 2 + r * Math.sin(a) * SCALE - 0.5, y = H / 2 - (r * Math.cos(a) - 0.085) * SCALE - 0.5, i = Math.floor(x), j = Math.floor(y), p = j * W + i;
    return (raw[p] * (i + 1 - x) + raw[p + 1] * (x - i)) * (j + 1 - y) + (raw[p + W] * (i + 1 - x) + raw[p + W + 1] * (x - i)) * (y - j);
  };
}
function alike(a, b) {
  const n = a.length, ma = a.reduce((s, v) => s + v, 0) / n, mb = b.reduce((s, v) => s + v, 0) / n;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) { ab += (a[i] - ma) * (b[i] - mb); aa += (a[i] - ma) ** 2; bb += (b[i] - mb) ** 2; }
  return ab / Math.sqrt(aa * bb || 1);
}

// Renders run in their own processes, three at a time.
let free = 3; const waiting = [];
async function render(labels, winnerIndex, output, start = 0, count = FRAMES) {
  if (free > 0) free--; else await new Promise(go => waiting.push(go));
  try {
    writeFileSync(`${output}.json`, JSON.stringify({ ...job(labels, winnerIndex), roundNumber: 7 }));
    return JSON.parse((await promisify(execFile)(process.execPath, [CLI, '--job', `${output}.json`, '--out', output, '--start', String(start), '--count', String(count)])).stdout);
  } finally { if (waiting.length) waiting.shift()(); else free++; }
}
const probe = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-show_entries', 'frame=pts_time', '-of', 'json', file], { maxBuffer: 1e8 }));
function checkStream(file, frames) {
  const { streams, format, frames: shown } = probe(file), s = streams[0];
  assert.equal(streams.length, 1);
  assert.deepEqual([s.codec_name, s.width, s.height, s.r_frame_rate, +s.nb_read_frames, s.pix_fmt, s.color_space], ['h264', W, H, '30/1', frames, 'yuv420p', 'bt709']);
  assert.ok(Math.abs(s.duration - frames / 30) < 1e-4 && Math.abs(format.duration - frames / 30) < 1e-3, `lasts ${s.duration} / ${format.duration} s`);
  shown.forEach((f, i) => assert.ok(Math.abs(f.pts_time - shown[0].pts_time - i / 30) < 1e-4, `frame ${i} is at ${f.pts_time} s`));
  return format;
}

const cases = [[['Solo'], 0], [WORLD, 0], [EIGHT, 4], [FIFTY, 0], [FIFTY, 23], [FIFTY, 49], [EIGHT, 6, 'three joined segments']];
test('finished clips', { concurrency: 6 }, async t => {
  await Promise.all(cases.map(([labels, winnerIndex, joined]) => t.test(`${labels.length} entries, winner ${winnerIndex} (${labels[winnerIndex]})${joined ? `, ${joined}` : ''}`, async () => {
    const output = path.join(dir, `${labels.length}-${winnerIndex}.mp4`), count = labels.length, slice = TAU / count;
    if (joined) {
      const parts = [0, 180, 360].map(start => `${output}.${start}.mp4`);
      const made = await Promise.all(parts.map((file, i) => render(labels, winnerIndex, file, 180 * i, 180)));
      made.forEach(m => assert.equal(m.duration, 6));
      parts.forEach(file => checkStream(file, 180));
      writeFileSync(`${output}.txt`, parts.map(file => `file '${file}'`).join('\n'));
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'concat', '-safe', '0', '-i', `${output}.txt`, '-c', 'copy', '-movflags', '+faststart', output]);
    } else await render(labels, winnerIndex, output);
    const format = checkStream(output, FRAMES);
    if (!joined) assert.equal(format.tags.title, 'Round 7');

    // Which name is at the top, and how far from centred is it?
    const seen = decode(output, FRAMES - 1), art = nameArt(labels).data, reach = Math.min(slice * 0.46, 0.5), spots = [];
    for (let r = 0.30; r < 0.83; r += 0.004) for (let a = -reach; a <= reach; a += 0.004 / r) spots.push([r, a]);
    const ink = (slot, turn) => spots.map(([r, a]) => { const q = a + (slot + 0.5) * slice + turn; return art[4 * (Math.round(R - R * r * Math.cos(q)) * 2 * R + Math.round(R + R * r * Math.sin(q)))]; });
    const top = spots.map(([r, a]) => seen(r, a)), scores = labels.map((_, slot) => alike(top, ink(slot, 0)));
    const best = scores.indexOf(Math.max(...scores)), second = Math.max(...scores.filter((_, i) => i !== best), 0);
    assert.equal(best, winnerIndex, `the name at the top looks like ${labels[best]}`);
    assert.ok(scores[best] > 0.6 && scores[best] > second + 0.1, `match ${scores[best].toFixed(2)}, next ${second.toFixed(2)}`);
    let off = 0, peak = -1;
    for (let d = -2; d <= 2.001; d += 0.05) { const v = alike(top, ink(winnerIndex, d / 360 * TAU)); if (v > peak) { peak = v; off = d; } }
    assert.ok(Math.abs(off) <= 0.2, `name sits ${off.toFixed(2)} degrees off centre`);

    // Only the slice at the top lights up: compare each slice with itself just before the reveal.
    const before = decode(output, 528);
    const gain = k => { let v = 0, u = 0; for (let r = 0.34; r < 0.5; r += 0.01) for (let a = -0.25; a <= 0.25; a += 0.05) { v += seen(r, (k + a) * slice); u += before(r, (k + a) * slice); } return v / u; };
    assert.ok(gain(0) > 1.1, `the winning slice changed by ${gain(0).toFixed(2)}`);
    for (let k = 1; k < count; k++) assert.ok(gain(k) < 0.9, `slice ${k} from the top changed by ${gain(k).toFixed(2)}`);
    t.diagnostic(`${count}/${winnerIndex}: match ${scores[best].toFixed(2)}, next best ${second.toFixed(2)}, off centre ${off.toFixed(2)} degrees, glow ${gain(0).toFixed(2)}`);
  })));
});

test('cancelling stops ffmpeg and leaves nothing behind', async () => {
  const outputPath = path.join(dir, 'cancelled.mp4'), files = () => readdirSync(dir).filter(f => f.startsWith('cancelled'));
  await assert.rejects(renderVideo({ ...job(EIGHT, 0), outputPath, signal: AbortSignal.abort() }), { name: 'AbortError' });
  const stop = new AbortController(), running = renderVideo({ ...job(EIGHT, 0), outputPath, signal: stop.signal });
  const seen = new Promise(done => { const t = setInterval(() => { if (files().length) { clearInterval(t); done(); } }, 5); });
  await Promise.race([seen, running]);
  stop.abort(new Error('round cancelled'));
  await assert.rejects(running, /round cancelled/);
  assert.deepEqual(files(), []);
  await assert.rejects(renderVideo({ ...job(EIGHT, 0), outputPath, ffmpegPath: '/no/such/ffmpeg' }), /ENOENT/);
  assert.deepEqual(files(), []);
});

test('encoding keeps the colours that were drawn', async () => {
  const outputPath = path.join(dir, 'colour.mp4'), wheel = createRenderer(job(EIGHT, 4)), size = W * H * 3 / 2;
  await renderVideo({ ...job(EIGHT, 4), outputPath, frameStart: 480, frameCount: 12 });
  const film = execFileSync('ffmpeg', ['-v', 'error', '-i', outputPath, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'], { maxBuffer: 1e8 });
  assert.equal(film.length, 12 * size);
  for (const f of [0, 6, 11]) {
    wheel.draw(480 + f);
    const drawn = wheel.yuv(), planes = [[0, W * H], [W * H, W * H * 5 / 4], [W * H * 5 / 4, size]];
    planes.forEach(([from, to], k) => {
      let drift = 0; for (let p = from; p < to; p++) drift += film[f * size + p] - drawn[p];
      assert.ok(Math.abs(drift / (to - from)) < 0.5, `${'YUV'[k]} drifts by ${(drift / (to - from)).toFixed(2)} in frame ${f}`);
    });
  }
});
