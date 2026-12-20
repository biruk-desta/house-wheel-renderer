import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { muxWheelSound, renderVideo, videoHeight, WIDTH as W, HEIGHT as H, TITLE_HEIGHT as T } from './fast/render.mjs';
import { wheelSound, CHIME_AT, PEAK, SAMPLE_RATE } from './fast/src/sound.mjs';
import { pegReleases, timeline } from './fast/src/motion.mjs';
import { pegsPerSlice, TAU } from './fast/src/geometry.mjs';

const run = promisify(execFile), dir = mkdtempSync(path.join(tmpdir(), 'wheel-sound-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const named = labels => labels.map(label => ({ label }));
const EIGHT = named(['Mira', 'Nova', 'Iris', 'Luna', 'Jade', 'Vera', 'Opal', 'Cleo']), TITLE = 'The Velvet Room', TALL = T + H;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// Stands in for ffmpeg and saves exactly what the renderer would have had encoded.
const recorder = path.join(dir, 'recorder.sh');
writeFileSync(recorder, '#!/bin/sh\nfor last; do :; done\nprintf "%s\\n" "$@" > "$last.args"\ncat > "$last"\nmv "$last.args" "$(dirname "$last")/args.txt"\n'); chmodSync(recorder, 0o755);
let serial = 0;
async function raw(job) {
  const outputPath = path.join(dir, `raw-${++serial}.yuv`), made = await renderVideo({ entries: EIGHT, winnerIndex: 4, outputPath, ffmpegPath: recorder, ...job });
  const film = readFileSync(outputPath), size = W * made.height * 3 / 2;
  assert.equal(film.length, size * made.frameCount);
  return { made, frames: Array.from({ length: made.frameCount }, (_, i) => film.subarray(i * size, (i + 1) * size)), args: readFileSync(path.join(dir, 'args.txt'), 'utf8').split('\n') };
}
/** Splits a tall picture into the band and the wheel below it, each as planar YUV. */
function split(tall) {
  const part = (from, rows) => { const y = W * TALL, q = W / 2; return Buffer.concat([tall.subarray(from * W, (from + rows) * W),
    tall.subarray(y + from / 2 * q, y + (from + rows) / 2 * q), tall.subarray(y * 5 / 4 + from / 2 * q, y * 5 / 4 + (from + rows) / 2 * q)]); };
  return { band: part(0, T), wheel: part(T, H) };
}
// Rose writes the title in dark berry on a pale pink band.
const inked = band => { const spots = []; for (let i = 0; i < W * 54; i++) if (band[i] < 120) spots.push([i % W, i / W | 0]); return spots; };

test('a title adds a 64 px band and leaves every wheel pixel alone, at any absolute frame', async () => {
  assert.deepEqual([W, H, T, videoHeight(), videoHeight(TITLE)], [720, 784, 64, 784, 848]);
  const bands = new Set();
  for (const frameStart of [0, 179, 180, 360, 537]) {
    const range = { frameStart, frameCount: 3 }, plain = await raw(range), titled = await raw({ ...range, title: TITLE });
    assert.deepEqual([plain.made.width, plain.made.height, 'title' in plain.made], [720, 784, false]);
    assert.deepEqual([titled.made.width, titled.made.height, titled.made.title], [720, 848, { text: TITLE, shortened: false, px: 32, missing: '' }]);
    assert.ok(plain.args.includes('720x784') && titled.args.includes('720x848'));
    titled.frames.forEach((frame, i) => { const { band, wheel } = split(frame); bands.add(sha(band)); assert.equal(sha(wheel), sha(plain.frames[i]), `frame ${frameStart + i}`); });
    assert.deepEqual([plain.made.audio, titled.made.audio], [false, false], 'silent unless asked');
  }
  assert.equal(bands.size, 1, 'the band is the same in every frame and segment, so nothing flickers where segments join');
});

test('the band holds legible, centred text and meets the wheel without a seam', async () => {
  const { frames: [frame] } = await raw({ frameStart: 100, frameCount: 1, title: TITLE }), { band, wheel } = split(frame), spots = inked(band);
  const xs = spots.map(s => s[0]), ys = spots.map(s => s[1]), middle = (Math.min(...xs) + Math.max(...xs)) / 2;
  assert.ok(spots.length > 800 && Math.abs(middle - W / 2) < 3 && Math.min(...ys) >= 10 && Math.max(...ys) <= 48, `${spots.length} px around ${middle}`);
  // Berry is [118, 16, 62], which is Y 51, U 138, V 171. Look at 2x2 blocks that lie wholly inside a letter.
  const cores = [], size = W * T;
  for (let y = 0; y < 54; y += 2) for (let x = 0; x < W; x += 2) if ([0, 1, W, W + 1].every(k => band[y * W + x + k] <= 54)) cores.push(size + y / 2 * W / 2 + x / 2);
  const average = shift => cores.reduce((s, i) => s + band[i + shift], 0) / cores.length, pale = [...band.subarray(0, 8 * W)].reduce((s, v) => s + v, 0) / (8 * W);
  assert.ok(cores.length > 100 && Math.abs(average(0) - 138) < 3 && Math.abs(average(size / 4) - 171) < 3, `berry letters: ${cores.length} blocks, U ${average(0)}, V ${average(size / 4)}`);
  assert.ok(pale > 165, `pale band behind them: ${pale}`);
  const mean = (plane, row) => plane.subarray(row * W, (row + 2) * W).reduce((s, v) => s + v, 0) / (2 * W);
  assert.ok(Math.abs(mean(band, T - 2) - mean(wheel, 0)) < 0.6, 'the backdrop carries on at the same brightness');
  for (const at of [W * T, W * T * 5 / 4]) {                  // and the same colour, away from the text
    const chroma = (plane, start, row) => plane.subarray(start + row * W / 2, start + (row + 1) * W / 2).reduce((s, v) => s + v, 0) / (W / 2);
    assert.ok(Math.abs(chroma(band, at, 31) - chroma(wheel, at / T * H, 0)) < 0.6);
  }
});

test('titles in any script use real glyphs, and long ones end in "…" inside the margins', async () => {
  const draw = async title => { const { made, frames } = await raw({ frameStart: 0, frameCount: 1, title }); return { ...made.title, band: split(frames[0]).band }; };
  const kept = ['محمد علي', '李小龍', 'さくら', '김민준', 'Надя Zoë', '👩🏽‍💻 🎉', '❤️‍🔥'], seen = [];
  for (const title of kept) {
    const made = await draw(title); seen.push(sha(made.band));
    assert.deepEqual([made.text, made.shortened, made.missing], [title, false, '']); assert.ok(inked(made.band).length > 150, title);
  }
  assert.equal(new Set(seen).size, kept.length, 'no repeated empty boxes');
  assert.equal((await draw('ሰላም')).missing, 'ሰላም', 'a glyph no bundled font has is reported, not refused');
  for (const [title, unit] of [['An extraordinarily long synthetic title '.repeat(4).trim(), ''], ['👩🏽‍💻'.repeat(60), '👩🏽‍💻'], ['محمد علي '.repeat(16).trim(), '']]) {
    const made = await draw(title), xs = inked(made.band).map(s => s[0]);
    assert.ok(made.shortened && made.px === 22 && made.text.endsWith('…') && title.startsWith(made.text.slice(0, -1)), made.text);
    assert.ok(Math.min(...xs) >= 36 && Math.max(...xs) <= W - 36, `${Math.min(...xs)} to ${Math.max(...xs)}`);
    if (unit) assert.equal(made.text.slice(0, -1).replaceAll(unit, ''), '', 'joined emoji are never cut in half');
  }
  for (const title of ['', '   ', null, 7, ['a']]) await assert.rejects(renderVideo({ entries: EIGHT, winnerIndex: 0, title, outputPath: path.join(dir, 'never.mp4') }), /title must be/);
});

test('ticks fall exactly where pegs slip off the pointer, for every wheel', () => {
  for (let count = 1; count <= 50; count++) for (const winnerIndex of new Set([0, count >> 1, count - 1])) {
    const ticks = pegReleases({ count, winnerIndex }), { plan, frames } = timeline({ count, winnerIndex }), gap = TAU / (count * pegsPerSlice(count)), name = `${count}/${winnerIndex}`;
    assert.ok(Math.abs(ticks.length - (plan.end - plan.start) / gap) <= 1, `${name}: one tick per peg that passes`);
    for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i] > ticks[i - 1]);
    assert.ok(ticks[0] > 0 && ticks.at(-1) < CHIME_AT - 0.1, `${name}: last tick ${ticks.at(-1)}`);
    // In the drawn frames the pointer is pushed aside before each slow tick and has sprung back just after it.
    for (const [i, at] of ticks.entries()) if (at > 8 && at - ticks[i - 1] > 0.2) {
      const held = frames[Math.floor(at * 30)].arm, free = frames[Math.min(539, Math.ceil(at * 30) + 2)].arm;
      assert.ok(held > 0.08 && free < held * 0.6, `${name}: pointer ${held.toFixed(3)} then ${free.toFixed(3)} around ${at.toFixed(3)} s`);
    }
  }
});

test('the sound is repeatable, quiet, never clips and is over at 18 s', () => {
  const energy = (s, from, to) => { let e = 0; for (let i = Math.round(from * SAMPLE_RATE); i < Math.round(to * SAMPLE_RATE); i++) e += s[i] ** 2; return e / ((to - from) * SAMPLE_RATE); };
  for (const count of [1, 2, 8, 24, 25, 50]) {
    const job = { entries: named(Array.from({ length: count }, (_, i) => `n${i}`)), winnerIndex: count >> 1 }, { samples, ticks, chimeAt } = wheelSound(job);
    assert.equal(samples.length, 18 * 48000); assert.equal(sha(samples), sha(wheelSound(job).samples));
    const peak = samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0), rms = 10 * Math.log10(energy(samples, 0, 18));
    assert.ok(Math.abs(peak - PEAK) < 1e-6 && PEAK < 0.5 && rms > -32 && rms < -24, `${count}: peak ${peak}, ${rms.toFixed(1)} dB`);
    const last = ticks.at(-1); assert.ok(energy(samples, last, last + 0.02) > 1000 * energy(samples, last - 0.02, last), 'silence, then the last tick');
    assert.equal(chimeAt, 17.65); assert.ok(energy(samples, 17.65, 17.9) > 1000 * energy(samples, 17.6, 17.65) && energy(samples, 17.99, 18) < 1e-5);
  }
  assert.notEqual(sha(wheelSound({ entries: EIGHT, winnerIndex: 0 }).samples), sha(wheelSound({ entries: EIGHT, winnerIndex: 1 }).samples), 'follows the real motion');
  assert.throws(() => wheelSound({ entries: EIGHT }), /winnerIndex/);
});

const probe = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file], { maxBuffer: 1e8 }));
const packets = file => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts,dts,duration,flags,size,data_hash', '-show_data_hash', 'sha256', '-of', 'csv', file], { maxBuffer: 1e8 }).toString();
function checkSound(file) {
  const { streams, format } = probe(file), [v, a] = streams;
  assert.deepEqual([streams.length, v.codec_name, v.width, +v.nb_read_frames, v.r_frame_rate, +v.start_time], [2, 'h264', W, 540, '30/1', 0]);
  assert.deepEqual([a.codec_name, a.profile, a.channels, a.sample_rate, +a.start_time], ['aac', 'LC', 1, '48000', 0]);
  for (const s of [v, a, format]) assert.equal(+s.duration, 18);
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a', '-f', 'f32le', 'pipe:1'], { maxBuffer: 1e8 }), heard = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length));
  // AAC comes in blocks of 1024 samples, so this decoder also hands over the padding in the last one. The file ends at 18 s, above.
  const extra = heard.length - 18 * 48000; assert.ok(extra >= 0 && extra < 1024 && heard.subarray(18 * 48000).every(x => Math.abs(x) < 0.001), `${extra} samples of padding`);
  const peak = heard.reduce((m, x) => Math.max(m, Math.abs(x)), 0); assert.ok(peak > 0.25 && peak < 0.6, `decoded peak ${peak}`);
  return { heard, height: v.height, tags: format.tags };
}
const CLI = new URL('./fast/render.mjs', import.meta.url).pathname;
const render = async (file, job, ...range) => { writeFileSync(`${file}.json`, JSON.stringify(job)); return JSON.parse((await run(process.execPath, [CLI, '--job', `${file}.json`, '--out', file, ...range])).stdout); };
const silent = path.join(dir, 'joined.mp4');

test('real clips', { concurrency: 2 }, async t => {
  const joined = t.test('three silent titled segments are joined, then given their sound once', async () => {
    const parts = [0, 180, 360].map(start => path.join(dir, `part-${start}.mp4`));
    const made = await Promise.all(parts.map((file, i) => render(file, { entries: EIGHT, winnerIndex: 4, title: TITLE }, '--start', String(180 * i), '--count', '180')));
    made.forEach(m => assert.deepEqual([m.height, m.duration, m.audio], [848, 6, false]));
    parts.forEach(file => assert.equal(probe(file).streams.length, 1, 'segments have no sound'));
    writeFileSync(`${silent}.txt`, parts.map(file => `file '${file}'`).join('\n'));
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'concat', '-safe', '0', '-i', `${silent}.txt`, '-c', 'copy', '-movflags', '+faststart', silent]); chmodSync(silent, 0o600);
    const loud = path.join(dir, 'loud.mp4'), before = packets(silent); copyFileSync(silent, loud);
    const result = await muxWheelSound({ entries: EIGHT, winnerIndex: 4, videoPath: loud });
    assert.deepEqual([result.duration, result.channels, result.sampleRate, result.ticks, result.chimeAt], [18, 1, 48000, pegReleases({ count: 8, winnerIndex: 4 }).length, 17.65]);
    assert.equal(packets(loud), before, 'every H.264 packet keeps its bytes and its time');
    const { heard, height } = checkSound(loud); assert.equal(height, 848); assert.equal(statSync(loud).mode & 0o777, 0o600);
    const bytes = readFileSync(loud); assert.ok(bytes.indexOf('moov') < bytes.indexOf('mdat'), 'starts playing before it has all arrived');
    const { samples, ticks } = wheelSound({ entries: EIGHT, winnerIndex: 4 });      // the encoded sound is still in step with the wheel
    const match = shift => { let s = 0; for (let i = 600000; i < 840000; i++) s += samples[i] * heard[i + shift]; return s; }, best = [...Array(201).keys()].map(i => i - 100).reduce((a, b) => match(b) > match(a) ? b : a);
    assert.ok(Math.abs(best) <= 2 && ticks.at(-1) < 17.65, `off by ${best} samples`);
    await muxWheelSound({ entries: EIGHT, winnerIndex: 4, videoPath: loud }); checkSound(loud); assert.equal(packets(loud), before, 'a repeat replaces the sound and never stacks it');
  });
  const single = t.test('renderVideo({ audio: true }) makes a full clip with sound in one call', async () => {
    const file = path.join(dir, 'single.mp4'), made = await render(file, { entries: named(['Solo']), winnerIndex: 0, roundNumber: 7, audio: true });
    assert.deepEqual([made.height, made.audio], [784, true]); const { height, tags } = checkSound(file); assert.deepEqual([height, tags.title], [784, 'Round 7']);
  });
  await Promise.all([joined, single]);
});

test('sound is refused for part of a clip', async () => {
  const outputPath = path.join(dir, 'never.mp4');
  await assert.rejects(renderVideo({ entries: EIGHT, winnerIndex: 0, outputPath, audio: true, frameCount: 180 }), /full clip/);
  await assert.rejects(renderVideo({ entries: EIGHT, winnerIndex: 0, outputPath, audio: 'yes' }), /audio must be/); assert.ok(!existsSync(outputPath));
});

test('cancelling or failing leaves the silent clip as it was and no partial file', async () => {
  const own = path.join(dir, 'own'), videoPath = path.join(own, 'clip.mp4'), hang = path.join(dir, 'hang.sh'); execFileSync('mkdir', [own]); copyFileSync(silent, videoPath);
  writeFileSync(hang, '#!/bin/sh\nfor last; do :; done\necho partial > "$last"\nexec sleep 60\n'); chmodSync(hang, 0o755);
  const before = sha(readFileSync(videoPath)), job = { entries: EIGHT, winnerIndex: 4, videoPath }, intact = () => { assert.deepEqual(readdirSync(own), ['clip.mp4']); assert.equal(sha(readFileSync(videoPath)), before); };
  await assert.rejects(muxWheelSound({ ...job, signal: AbortSignal.abort() }), { name: 'AbortError' }); intact();
  const stop = new AbortController(), running = muxWheelSound({ ...job, signal: stop.signal, ffmpegPath: hang }), refused = assert.rejects(running, /round cancelled/);
  while (readdirSync(own).length < 2) await new Promise(done => setTimeout(done, 5));
  const at = performance.now(); stop.abort(new Error('round cancelled')); await refused; assert.ok(performance.now() - at < 2000, 'ffmpeg is stopped, not waited for'); intact();
  await assert.rejects(muxWheelSound({ ...job, ffmpegPath: '/no/such/ffmpeg' }), /ENOENT/); intact();
  for (const bad of [{ winnerIndex: undefined }, { winnerIndex: 8 }, { entries: [] }, { videoPath: '' }]) await assert.rejects(muxWheelSound({ ...job, ...bad }), /winnerIndex|entries|videoPath/); intact();
  writeFileSync(videoPath, 'not a video'); await assert.rejects(muxWheelSound(job), /ffmpeg stopped/); assert.deepEqual(readdirSync(own), ['clip.mp4']); assert.equal(readFileSync(videoPath, 'utf8'), 'not a video');
});

