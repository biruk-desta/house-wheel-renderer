import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { expectedVideoHeight, probeWheelVideo, renderWheelVideo } from './renderer.mjs';

export const SEGMENT_FRAMES = 180;
export const MAX_PART_BYTES = 24 * 1024 * 1024;
const MAX_FINAL_BYTES = 45 * 1024 * 1024;
const MAX_JSON_BYTES = 16 * 1024;
const TRANSIENT = new Set([408, 429, 500, 502, 503, 504]);

function stopped(signal) { if (signal?.aborted) throw new Error('segment_cancelled'); }

export function abortableSleep(ms, { signal } = {}) {
  return new Promise((resolveSleep, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const abort = () => { clearTimeout(timer); cleanup(); reject(new Error('segment_cancelled')); };
    const timer = setTimeout(() => { cleanup(); resolveSleep(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export function validateSegmentOrigins(origins) {
  if (!Array.isArray(origins) || origins.length !== 2 || new Set(origins).size !== 2) throw new Error('invalid_segment_origins');
  for (const origin of origins) {
    let url;
    try { url = new URL(origin); } catch { throw new Error('invalid_segment_origins'); }
    if (typeof origin !== 'string' || url.origin !== origin || url.protocol !== 'https:'
        || !/^[a-z0-9][a-z0-9-]*\.up\.railway\.app$/.test(url.hostname)) throw new Error('invalid_segment_origins');
  }
  return Object.freeze([...origins]);
}

async function boundedJson(response) {
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '') || !response.body) throw new Error('segment_protocol');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > MAX_JSON_BYTES) throw new Error('segment_protocol');
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('segment_protocol'); }
}

async function persistResult(result, outputPath, maxBytes) {
  const bytes = result instanceof Uint8Array ? result : result?.bytes instanceof Uint8Array ? result.bytes : null;
  if (bytes) {
    if (!bytes.length || bytes.length > maxBytes) throw new Error('segment_size_limit');
    await writeFile(outputPath, bytes, { mode: 0o600 });
  } else if (result?.path && resolve(result.path) !== resolve(outputPath)) throw new Error('segment_output_path');
  const info = await stat(outputPath);
  if (!info.isFile() || info.size < 1 || info.size > maxBytes) throw new Error('segment_size_limit');
  await chmod(outputPath, 0o600);
  return info;
}

/** Joins locally-owned MP4 segments without re-encoding or changing their frame order. */
export async function concatWheelSegments(paths, outputPath, {
  signal, maxBytes = MAX_FINAL_BYTES, expectedHeight, ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobePath = process.env.FFPROBE_PATH || 'ffprobe',
} = {}) {
  if (!Array.isArray(paths) || paths.length !== 3 || paths.some(file => typeof file !== 'string' || /[\r\n]/.test(file))) throw new Error('segment_concat_input');
  stopped(signal);
  const directory = await mkdtemp(join(tmpdir(), 'wheel-concat-'));
  await chmod(directory, 0o700);
  const list = join(directory, 'parts.txt');
  const quoted = file => "'" + resolve(file).replaceAll("'", "'\\''") + "'";
  let child;
  const abort = () => child?.kill('SIGKILL');
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await writeFile(list, paths.map(file => `file ${quoted(file)}`).join('\n') + '\n', { mode: 0o600 });
    stopped(signal);
    child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '1',
      '-protocol_whitelist', 'file,pipe', '-f', 'concat', '-safe', '0', '-i', list,
      '-map', '0:v:0', '-an', '-c:v', 'copy', '-t', '18', '-frames:v', '540',
      '-fs', String(maxBytes), '-movflags', '+faststart', '-f', 'mp4', outputPath,
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    child.stderr.resume();
    const timeout = setTimeout(abort, 60_000); timeout.unref?.();
    try {
      await new Promise((resolveChild, reject) => {
        child.once('error', () => reject(new Error('segment_concat_failed')));
        child.once('close', code => code === 0 && !signal?.aborted ? resolveChild() : reject(new Error('segment_concat_failed')));
        if (signal?.aborted) abort();
      });
    } finally { clearTimeout(timeout); }
    stopped(signal);
    const metadata = await probeWheelVideo(outputPath, { signal, frameCount: 540, maxBytes, expectedHeight, ffprobePath });
    await chmod(outputPath, 0o600);
    return { ...metadata, path: outputPath };
  } catch {
    child?.kill('SIGKILL');
    await rm(outputPath, { force: true }).catch(() => {});
    throw new Error('segment_concat_failed');
  } finally {
    signal?.removeEventListener('abort', abort);
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

/** Adds the sound to a joined clip. The video stream is copied, and a failure leaves no partial file. */
async function muxSound(options) {
  const { muxWheelSound } = await import('./fast/src/sound.mjs');
  return muxWheelSound(options);
}

/** Only deployment configuration supplies peer URLs; request bodies cannot choose an origin or frame range. */
export function createSegmentCoordinator({
  origins, internalToken, rendererVersion, renderLocal = renderWheelVideo, fetchImpl = globalThis.fetch,
  pollIntervalMs = 15_000, sleep = abortableSleep, now = Date.now,
  concat = concatWheelSegments, probe = probeWheelVideo, mux = muxSound,
} = {}) {
  const peers = validateSegmentOrigins(origins);
  if (typeof internalToken !== 'string' || internalToken.length < 32 || /\s/u.test(internalToken)
      || typeof rendererVersion !== 'string' || !/^[a-f0-9]{64}$/.test(rendererVersion)
      || typeof renderLocal !== 'function' || typeof fetchImpl !== 'function'
      || typeof concat !== 'function' || typeof probe !== 'function' || typeof mux !== 'function' || typeof sleep !== 'function'
      || typeof now !== 'function' || !Number.isFinite(pollIntervalMs) || pollIntervalMs < 1) throw new Error('invalid_segment_configuration');

  return async function coordinate(job, options = {}) {
    if (!job?.input || typeof options.outputPath !== 'string') throw new Error('invalid_segment_job');
    // All three segments are drawn silent, title included; the sound goes on once, after they are joined.
    const { audio, ...silentInput } = job.input, expectedHeight = expectedVideoHeight(job.input);
    const deadlineMs = options.deadlineMs ?? 30 * 60 * 1000;
    if (!Number.isFinite(deadlineMs) || deadlineMs <= 0 || deadlineMs > 30 * 60 * 1000) throw new Error('invalid_segment_deadline');
    const maxBytes = Math.min(options.maxBytes ?? MAX_FINAL_BYTES, MAX_FINAL_BYTES);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('invalid_segment_size_limit');
    const controller = new AbortController(), parentSignal = options.signal;
    const parentAbort = () => controller.abort(new Error('segment_cancelled'));
    parentSignal?.addEventListener('abort', parentAbort, { once: true });
    if (parentSignal?.aborted) parentAbort();
    const signal = controller.signal, deadlineAt = now() + deadlineMs;
    const timer = setTimeout(() => controller.abort(new Error('segment_timeout')), deadlineMs); timer.unref?.();
    let directory;
    try { directory = await mkdtemp(join(tmpdir(), 'wheel-segments-')); await chmod(directory, 0o700); }
    catch {
      clearTimeout(timer); parentSignal?.removeEventListener('abort', parentAbort);
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
      throw new Error('segment_storage_unavailable');
    }
    const paths = [0, 1, 2].map(index => join(directory, `part-${index}.mp4`));
    const check = () => { stopped(signal); if (now() >= deadlineAt) throw new Error('segment_timeout'); };
    const wait = async (delay = pollIntervalMs) => { check(); await sleep(Math.min(delay, Math.max(1, deadlineAt - now())), { signal }); check(); };
    const tasks = [];

    async function request(url, init, expectedStatuses) {
      for (;;) {
        check();
        let response;
        try {
          response = await fetchImpl(url, {
            ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(30_000, Math.max(1, deadlineAt - now())))]),
            headers: { Authorization: `Bearer ${internalToken}`, ...(init.headers || {}) },
          });
        } catch {
          check(); await wait(); continue;
        }
        if (expectedStatuses.includes(response.status)) return response;
        if (!TRANSIENT.has(response.status)) {
          await response.body?.cancel().catch(() => {});
          throw new Error('segment_request_rejected');
        }
        const retryAfter = response.headers.get('retry-after');
        const retryMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0;
        await response.body?.cancel().catch(() => {});
        await wait(Math.max(pollIntervalMs, Number.isFinite(retryMs) ? retryMs : 0));
      }
    }

    function validateSegment(value, index, id = null) {
      if (!value || !/^[a-f0-9]{64}$/.test(value.id || '') || (id && value.id !== id)
          || !['queued', 'rendering', 'complete', 'failed'].includes(value.status)
          || value.rendererVersion !== rendererVersion || value.segmentIndex !== index
          || value.startFrame !== index * SEGMENT_FRAMES || value.frameCount !== SEGMENT_FRAMES
          || value.frames !== SEGMENT_FRAMES || value.width !== 720 || value.height !== expectedHeight
          || value.fps !== 30 || value.durationSeconds !== 6 || value.mime !== 'video/mp4') throw new Error('segment_protocol');
      if (value.status === 'failed') throw new Error('segment_remote_failed');
      if (value.status === 'complete' && (!Number.isSafeInteger(value.bytes) || value.bytes < 1 || value.bytes > MAX_PART_BYTES)) throw new Error('segment_size_limit');
      return value;
    }

    async function remote(index) {
      const origin = peers[index - 1];
      const posted = await request(origin + '/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(silentInput) }, [200, 202]);
      let state = validateSegment(await boundedJson(posted), index);
      const id = state.id;
      while (state.status !== 'complete') {
        await wait();
        const response = await request(origin + `/jobs/${id}`, { method: 'GET' }, [200]);
        state = validateSegment(await boundedJson(response), index, id);
      }
      const response = await request(origin + `/jobs/${id}/video`, { method: 'GET' }, [200]);
      const length = response.headers.get('content-length');
      if (!/^video\/mp4(?:\s*;|$)/i.test(response.headers.get('content-type') || '') || !response.body
          || (length !== null && (!/^\d+$/.test(length) || Number(length) !== state.bytes))) {
        await response.body?.cancel().catch(() => {}); throw new Error('segment_video_protocol');
      }
      let received = 0;
      const limit = new Transform({ highWaterMark: 16 * 1024, transform(chunk, _encoding, callback) {
        const bytes = Buffer.from(chunk); received += bytes.length;
        callback(received > MAX_PART_BYTES || received > state.bytes ? new Error('segment_size_limit') : null, bytes);
      } });
      await pipeline(Readable.from(response.body, { objectMode: false, highWaterMark: 16 * 1024 }), limit,
        createWriteStream(paths[index], { flags: 'wx', mode: 0o600, highWaterMark: 16 * 1024 }), { signal });
      if (received !== state.bytes) throw new Error('segment_video_protocol');
      await chmod(paths[index], 0o600);
    }

    try {
      check();
      tasks.push((async () => {
        const result = await renderLocal({ ...job, input: silentInput }, { ...options, signal, outputPath: paths[0], frameStart: 0, frameCount: SEGMENT_FRAMES, maxBytes: MAX_PART_BYTES });
        await persistResult(result, paths[0], MAX_PART_BYTES);
      })(), remote(1), remote(2));
      await Promise.all(tasks); check();
      // Chromium and its encoder are closed before additional probe processes use the small instance's RAM.
      for (const file of paths) {
        await probe(file, { signal, frameCount: SEGMENT_FRAMES, maxBytes: MAX_PART_BYTES, expectedHeight, ffprobePath: options.ffprobePath });
        check();
      }
      const joined = await concat(paths, options.outputPath, { ...options, signal, maxBytes, expectedHeight });
      await persistResult(joined, options.outputPath, maxBytes); check();
      if (audio === true) {
        await mux({ entries: job.input.entries, winnerIndex: job.input.winnerIndex, videoPath: options.outputPath,
          signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]), ffmpegPath: options.ffmpegPath });
        await persistResult(null, options.outputPath, maxBytes); check();
      }
      const metadata = await probe(options.outputPath, { signal, frameCount: 540, maxBytes, expectedHeight, expectAudio: audio === true, ffprobePath: options.ffprobePath });
      check();
      return { ...metadata, path: options.outputPath, mime: 'video/mp4', bytes: undefined, frameStart: 0, frameCount: 540, durationSeconds: 18 };
    } catch {
      controller.abort(new Error('segment_cancelled'));
      await Promise.allSettled(tasks);
      await rm(options.outputPath, { force: true }).catch(() => {});
      throw new Error('segment_render_failed');
    } finally {
      clearTimeout(timer); parentSignal?.removeEventListener('abort', parentAbort);
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  };
}
