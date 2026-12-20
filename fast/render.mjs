#!/usr/bin/env node
// renderVideo() draws the wheel clip, or any run of its frames, to an H.264 MP4. The caller has already chosen the winner.
import { spawn } from 'node:child_process';
import { readFileSync, renameSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createRenderer, checkJob } from './src/compose.mjs';
import { checkTitle, titleBand } from './src/title.mjs';
import { muxWheelSound } from './src/sound.mjs';
import { WIDTH, HEIGHT, TITLE_HEIGHT, FPS, FRAMES } from './src/geometry.mjs';

export { checkJob, muxWheelSound, WIDTH, HEIGHT, TITLE_HEIGHT, FPS, FRAMES };
/** The picture's height: 784, or 848 with a title. */
export const videoHeight = title => HEIGHT + (title === undefined ? 0 : TITLE_HEIGHT);
let serial = 0;

/**
 * @param {object} o
 * @param {{label: string}[]} o.entries   1 to 50, in wheel order (clockwise)
 * @param {number} o.winnerIndex          index into entries; required, never chosen here
 * @param {number} [o.roundNumber]        stored as the file's title tag; not drawn and never affects the picture
 * @param {string} [o.title]              drawn in a 64 px band above the wheel, which makes the picture 720x848 instead of 720x784
 * @param {boolean} [o.audio]             true adds the sound, for the full clip only; segments stay silent and get it once joined
 * @param {string} o.outputPath           appears only once the file is complete
 * @param {number} [o.frameStart]         first frame; frame n of the clip shows the wheel at n / 30 s
 * @param {number} [o.frameCount]         the file lasts frameCount / 30 s
 * @param {AbortSignal} [o.signal]        stops ffmpeg, removes the partial file and rejects with signal.reason
 */
export async function renderVideo({ entries, winnerIndex, roundNumber, title, audio = false, outputPath, frameStart = 0, frameCount = FRAMES, signal,
  preset = 'superfast', crf = 20, ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg' } = {}) {
  signal?.throwIfAborted();
  checkJob({ entries, winnerIndex });
  const height = videoHeight(checkTitle(title));
  if (typeof outputPath !== 'string' || !outputPath) throw new TypeError('outputPath is required');
  if (roundNumber !== undefined && !(Number.isSafeInteger(roundNumber) && roundNumber >= 0)) throw new RangeError('roundNumber must be a whole number, 0 or more');
  if (!Number.isInteger(frameStart) || !Number.isInteger(frameCount) || frameStart < 0 || frameCount < 1 || frameStart + frameCount > FRAMES) {
    throw new RangeError(`frameStart and frameCount must stay within the clip's ${FRAMES} frames`);
  }
  if (typeof audio !== 'boolean') throw new TypeError('audio must be true or false');
  if (audio && frameCount !== FRAMES) throw new RangeError('audio needs the full clip; join silent segments, then call muxWheelSound once');
  const began = performance.now(), wheel = createRenderer({ entries, winnerIndex }), ready = performance.now();
  const partial = `${outputPath}.${process.pid}-${++serial}.part`;
  // Both ends carry the same colour labels. With only the output labelled, ffmpeg 7 "converts" the picture and darkens it.
  const colour = ['-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'];
  const child = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${WIDTH}x${height}`, '-r', String(FPS), ...colour, '-i', 'pipe:0',
    '-c:v', 'libx264', '-preset', preset, '-crf', String(crf), '-threads', '1', '-profile:v', 'high', ...colour,
    ...(roundNumber === undefined ? [] : ['-metadata', `title=Round ${roundNumber}`]),
    '-video_track_timescale', '15360', '-movflags', '+faststart', '-an', '-f', 'mp4', partial], { stdio: ['pipe', 'ignore', 'pipe'] });
  let trouble = '', drawing = 0, band = null;
  child.stderr.on('data', d => { trouble += d; });
  child.stdin.on('error', () => {});                          // ffmpeg's exit tells the story
  const exit = new Promise(resolve => {
    child.on('error', resolve);
    child.on('close', code => resolve(code === 0 ? null : new Error(`ffmpeg stopped with code ${code}`)));
  });
  const stop = () => child.kill('SIGKILL');
  signal?.addEventListener('abort', stop, { once: true });
  try {
    for (let i = 0; i < frameCount; i++) {
      signal?.throwIfAborted();
      const t = performance.now();
      wheel.draw(frameStart + i);
      if (title !== undefined) band ??= titleBand(title, wheel.rgba);
      const bytes = band ? band.join(wheel.yuv()) : wheel.yuv();
      drawing += performance.now() - t;
      // The frame buffer is reused, so wait until ffmpeg has taken all of it.
      const failed = await Promise.race([new Promise(done => child.stdin.write(bytes, done)), exit]);
      if (failed) throw await exit || failed;
    }
    child.stdin.end();
    const failed = await exit;
    signal?.throwIfAborted();
    if (failed) throw failed;
    if (audio) await muxWheelSound({ entries, winnerIndex, videoPath: partial, signal, ffmpegPath });
    renameSync(partial, outputPath);
  } catch (error) {
    stop();
    await exit;
    rmSync(partial, { force: true });
    if (signal?.aborted) throw signal.reason;
    throw new Error(`${error.message}${trouble ? `: ${trouble.trim()}` : ''}`, { cause: error });
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  const seconds = ms => +(ms / 1000).toFixed(2);
  // Never a reason to fail: names that lean on the system's fonts, and names too long to show in full.
  const diagnostics = { missingGlyphs: [], shortened: [] };
  wheel.layout.forEach(({ shortened, missing }, entry) => {
    if (missing) diagnostics.missingGlyphs.push({ entry, characters: missing });
    if (shortened) diagnostics.shortened.push(entry);
  });
  return { outputPath, frameStart, frameCount, duration: frameCount / FPS, width: WIDTH, height, audio, winnerIndex, labels: wheel.layout,
    ...(band && { title: band.layout }), diagnostics,
    seconds: { setup: seconds(ready - began), drawing: seconds(drawing), total: seconds(performance.now() - began) } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const at = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? fallback : process.argv[i + 1]; };
  if (!at('job') || !at('out')) {
    console.error('Usage: node render.mjs --job job.json --out clip.mp4 [--start 0] [--count 540]\njob.json: { "entries": [{ "label": "Mira" }, ...], "winnerIndex": 0, "roundNumber": 1, "title": "optional", "audio": true }');
    process.exit(2);
  }
  const stop = new AbortController();
  for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => stop.abort());
  renderVideo({ ...JSON.parse(readFileSync(at('job'), 'utf8')), outputPath: at('out'), frameStart: Number(at('start', 0)), frameCount: Number(at('count', FRAMES)), signal: stop.signal })
    .then(r => console.log(JSON.stringify(r)), e => { console.error(e.message); process.exit(1); });
}
