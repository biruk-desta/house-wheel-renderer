// The wheel's sound, worked out from its motion: a soft tick as each peg leaves the pointer and a short chime as the winner
// lights up. Nothing here is recorded or random, so the same wheel always gets the same sound.
import { spawn } from 'node:child_process';
import { chmodSync, renameSync, rmSync, statSync } from 'node:fs';
import { checkJob } from './compose.mjs';
import { pegReleases } from './motion.mjs';
import { SECONDS, TAU } from './geometry.mjs';

export const SAMPLE_RATE = 48000, CHIME_AT = 17.65, PEAK = 0.42;                 // PEAK is 7.5 dB below full scale
const LENGTH = SECONDS * SAMPLE_RATE;
let serial = 0;

/** A short sound as samples. Every sound starts from silence and is faded to silence over its last fifth. */
function make(seconds, wave) {
  const sound = new Float32Array(Math.round(seconds * SAMPLE_RATE));
  for (let i = 0; i < sound.length; i++) sound[i] = wave(i / SAMPLE_RATE) * Math.min(1, 5 * (1 - i / sound.length));
  return sound;
}
// Tones that start together and die away: [pitch, loudness, seconds to fade].
const ring = (t, tones) => tones.reduce((sum, [hz, level, fade]) => sum + level * Math.sin(TAU * hz * t) * Math.exp(-t / fade), 0);

// A sprung blade slipping off a brass peg: a breath of noise, a short ring and a low knock, softer than the web page's.
function tick() {
  let seed = 1, soft = 0;
  const hiss = () => { seed = Math.imul(seed, 1664525) + 1013904223 | 0; return soft += (seed / 2 ** 31 - soft) * 0.45; };
  return make(0.10, t => (1 - Math.exp(-t / 0.0004)) * (0.30 * hiss() * Math.exp(-t / 0.0022)
    + ring(t, [[205, 0.46, 0.020], [1460, 0.26, 0.009], [2590, 0.14, 0.006], [4180, 0.05, 0.004]])));
}
// Three quick bell notes that are over when the clip is.
function chime() {
  const bell = t => t < 0 ? 0 : (1 - Math.exp(-t / 0.002)) * ring(t, [[1, 0.60, 0.16], [2, 0.20, 0.10], [3.005, 0.08, 0.05]].map(([k, level, fade]) => [523.25 * k, level, fade]));
  return make(SECONDS - CHIME_AT, t => [[0, 1], [0.06, 1.26], [0.12, 1.498]].reduce((sum, [wait, rate]) => sum + 0.28 * bell((t - wait) * rate), 0));
}

/**
 * The whole 18 s as mono samples at 48 kHz, with the tick times in seconds.
 * @returns {{ samples: Float32Array, ticks: number[], chimeAt: number, sampleRate: number }}
 */
export function wheelSound({ entries, winnerIndex }) {
  const { labels } = checkJob({ entries, winnerIndex }), ticks = pegReleases({ count: labels.length, winnerIndex });
  const samples = new Float32Array(LENGTH), clack = tick();
  let last = -1;
  ticks.forEach((at, n) => {
    // Quick ticks are lighter, in step with how many there are, so a fast or crowded wheel is no louder than a slow one.
    const level = 0.62 * Math.sqrt(Math.min(1, (at - last) / 0.25)), rate = 0.96 + 0.08 * (n * 0.618 % 1), from = Math.ceil(at * SAMPLE_RATE);
    last = at;
    for (let i = from; i < LENGTH; i++) {
      const x = (i - at * SAMPLE_RATE) * rate, k = Math.floor(x);
      if (k + 1 >= clack.length) break;
      samples[i] += level * (clack[k] + (clack[k + 1] - clack[k]) * (x - k));
    }
  });
  chime().forEach((v, i) => { const at = Math.round(CHIME_AT * SAMPLE_RATE) + i; if (at < LENGTH) samples[at] += v; });
  const loudest = samples.reduce((most, v) => Math.max(most, Math.abs(v)), 0);
  for (let i = 0; i < LENGTH; i++) samples[i] *= PEAK / loudest;
  return { samples, ticks, chimeAt: CHIME_AT, sampleRate: SAMPLE_RATE };
}

/**
 * Gives a finished, full 18 s clip its sound (AAC-LC, mono, 48 kHz). The H.264 stream is copied bit for bit, never encoded
 * again. Call it once, after any segments are joined. Any sound already in the file is replaced.
 * The file at videoPath is swapped in one step: on failure or cancelling it is left as it was, and no partial file remains.
 * @param {object} o
 * @param {{label: string}[]} o.entries   the same entries and winnerIndex the clip was drawn with
 * @param {number} o.winnerIndex
 * @param {string} o.videoPath
 * @param {AbortSignal} [o.signal]        stops ffmpeg and rejects with signal.reason
 */
export async function muxWheelSound({ entries, winnerIndex, videoPath, signal, ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg' } = {}) {
  signal?.throwIfAborted();
  if (typeof videoPath !== 'string' || !videoPath) throw new TypeError('videoPath is required');
  checkJob({ entries, winnerIndex });
  const began = performance.now(), { mode } = statSync(videoPath), { samples, ticks } = wheelSound({ entries, winnerIndex });
  const partial = `${videoPath}.${process.pid}-${++serial}.sound.part`;
  const child = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoPath,
    '-f', 'f32le', '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', 'pipe:0', '-map', '0:v:0', '-map', '1:a:0', '-map_metadata', '0',
    '-c:v', 'copy', '-video_track_timescale', '15360', '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '96k', '-threads', '1',
    '-movflags', '+faststart', '-f', 'mp4', partial], { stdio: ['pipe', 'ignore', 'pipe'] });
  let trouble = '';
  child.stderr.on('data', d => { trouble += d; });
  child.stdin.on('error', () => {});                          // ffmpeg's exit tells the story
  const exit = new Promise(resolve => {
    child.on('error', resolve);
    child.on('close', code => resolve(code === 0 ? null : new Error(`ffmpeg stopped with code ${code}`)));
  });
  const stop = () => child.kill('SIGKILL');
  signal?.addEventListener('abort', stop, { once: true });
  try {
    if (signal?.aborted) stop();
    child.stdin.end(Buffer.from(samples.buffer));
    const failed = await exit;
    signal?.throwIfAborted();
    if (failed) throw failed;
    chmodSync(partial, mode & 0o777);
    renameSync(partial, videoPath);
  } catch (error) {
    stop();
    await exit;
    rmSync(partial, { force: true });
    if (signal?.aborted) throw signal.reason;
    throw new Error(`${error.message}${trouble ? `: ${trouble.trim()}` : ''}`, { cause: error });
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  return { videoPath, duration: SECONDS, sampleRate: SAMPLE_RATE, channels: 1, ticks: ticks.length, chimeAt: CHIME_AT,
    seconds: +((performance.now() - began) / 1000).toFixed(2) };
}
