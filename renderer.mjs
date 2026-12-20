import { spawn } from 'node:child_process';
import { chmod, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const RENDERER_VERSION = 'wheel-mp4-v2-cached-cpu';
export const VIDEO = Object.freeze({ width: 720, height: 784, titleHeight: 64, viewportHeight: 900, fps: 30, duration: 18 });

/** 784, or 848 for a job with a title. */
export const expectedVideoHeight = input => VIDEO.height + (input?.title === undefined ? 0 : VIDEO.titleHeight);

export function wheelFrameRange(frameStart = 0, frameCount = VIDEO.fps * VIDEO.duration) {
  const totalFrames = VIDEO.fps * VIDEO.duration;
  if (!Number.isInteger(frameStart) || !Number.isInteger(frameCount) || frameStart < 0
      || frameCount < 1 || frameStart + frameCount > totalFrames) throw new Error('invalid_frame_range');
  return Object.freeze({ frameStart, frameCount, durationSeconds: frameCount / VIDEO.fps });
}

function abortError() { return new Error('render_cancelled'); }
function checkAbort(signal) { if (signal?.aborted) throw abortError(); }

function childResult(child, { signal, maxStdout = 16_384 } = {}) {
  let stdout = Buffer.alloc(0);
  // Error output is deliberately discarded: neither source labels nor process diagnostics enter API errors/logs.
  child.stderr?.resume();
  child.stdout?.on('data', data => {
    if (stdout.length + data.length <= maxStdout) stdout = Buffer.concat([stdout, data]);
    else child.kill('SIGKILL');
  });
  const onAbort = () => child.kill('SIGKILL');
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  return new Promise((resolve, reject) => {
    child.once('error', () => reject(new Error('encoder_unavailable')));
    child.once('close', code => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(abortError());
      else if (code !== 0) reject(new Error('encoder_failed'));
      else resolve(stdout);
    });
  });
}

export async function probeWheelVideo(outputPath, {
  signal, frameCount = VIDEO.fps * VIDEO.duration, maxBytes = 45 * 1024 * 1024,
  expectedHeight = VIDEO.height, expectAudio = false,
  ffprobePath = process.env.FFPROBE_PATH || 'ffprobe',
} = {}) {
  const range = wheelFrameRange(0, frameCount);
  if (![VIDEO.height, VIDEO.height + VIDEO.titleHeight].includes(expectedHeight)) throw new Error('invalid_video_height');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('invalid_video_size_limit');
  checkAbort(signal);
  const info = await stat(outputPath);
  if (!info.isFile() || info.size < 1 || info.size > maxBytes) throw new Error('video_size_limit');
  const probe = spawn(ffprobePath, [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,profile,pix_fmt,width,height,nb_frames,avg_frame_rate,r_frame_rate,sample_rate,channels,duration:format=duration', '-of', 'json', outputPath,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const probeTimer = setTimeout(() => probe.kill('SIGKILL'), 30_000); probeTimer.unref?.();
  let metadata;
  try { metadata = JSON.parse((await childResult(probe, { signal })).toString('utf8')); }
  finally { clearTimeout(probeTimer); }
  checkAbort(signal);
  const streams = Array.isArray(metadata.streams) ? metadata.streams : [], duration = Number(metadata.format?.duration);
  const video = streams.find(stream => stream.codec_type === 'video'), audio = streams.find(stream => stream.codec_type === 'audio');
  const fps = value => {
    if (typeof value !== 'string' || !/^\d+\/[1-9]\d*$/.test(value)) return NaN;
    const [numerator, denominator] = value.split('/').map(Number);
    return numerator / denominator;
  };
  if (video?.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p'
      || video.width !== VIDEO.width || video.height !== expectedHeight
      || fps(video.avg_frame_rate) !== VIDEO.fps || fps(video.r_frame_rate) !== VIDEO.fps
      || Number(video.nb_frames) !== range.frameCount || !Number.isFinite(duration)
      || Math.abs(duration - range.durationSeconds) > 1 / VIDEO.fps) throw new Error('invalid_video');
  // Exactly the streams asked for: silent segments stay silent, and a finished clip has its sound once.
  if (streams.length !== (expectAudio ? 2 : 1)) throw new Error('invalid_video_streams');
  if (expectAudio && (audio?.codec_name !== 'aac' || audio.profile !== 'LC' || Number(audio.sample_rate) !== 48_000
      || audio.channels !== 1 || !(Math.abs(Number(audio.duration) - range.durationSeconds) <= 0.005))) throw new Error('invalid_audio');
  return { bytes: info.size, width: VIDEO.width, height: expectedHeight, audio: expectAudio, fps: VIDEO.fps,
    frameCount: range.frameCount, durationSeconds: range.durationSeconds, mime: 'video/mp4' };
}

async function writeFrame(stream, png, signal) {
  checkAbort(signal);
  if (stream.destroyed || stream.writableEnded) throw new Error('encoder_closed');
  if (!stream.write(png)) {
    await new Promise((resolveDrain, reject) => {
      const cleanup = () => {
        stream.off('drain', drain); stream.off('error', error); stream.off('close', close);
        signal?.removeEventListener('abort', abort);
      };
      const drain = () => { cleanup(); resolveDrain(); };
      const error = () => { cleanup(); reject(new Error('encoder_closed')); };
      const close = () => { cleanup(); reject(new Error('encoder_closed')); };
      const abort = () => { cleanup(); reject(abortError()); };
      stream.once('drain', drain); stream.once('error', error); stream.once('close', close);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
}

/** Renders only the bundled, network-isolated wheel. The winner is supplied; rendering never draws one. */
export async function renderWebGLWheelVideo(job, {
  signal, outputPath, origin, internalToken, maxBytes = 45 * 1024 * 1024,
  deadlineMs = 30 * 60 * 1000,
  frameStart = 0, frameCount = VIDEO.fps * VIDEO.duration,
  executablePath = process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobePath = process.env.FFPROBE_PATH || 'ffprobe',
} = {}) {
  if (!job?.input || !outputPath || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin || '') || !internalToken) {
    throw new Error('invalid_renderer_context');
  }
  checkAbort(signal);
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0 || deadlineMs > 30 * 60 * 1000) throw new Error('invalid_render_deadline');
  const range = wheelFrameRange(frameStart, frameCount);
  const parentSignal = signal;
  const controller = new AbortController();
  const parentAbort = () => controller.abort(abortError());
  parentSignal?.addEventListener('abort', parentAbort, { once: true });
  signal = controller.signal;
  if (parentSignal?.aborted) parentAbort();
  let browser;
  let encoder;
  let encoderDone;
  const closeBrowser = () => { if (browser) void browser.close().catch(() => {}); };
  const cancel = () => { encoder?.kill('SIGKILL'); closeBrowser(); };
  signal?.addEventListener('abort', cancel, { once: true });
  const hardDeadline = setTimeout(() => controller.abort(new Error('render_timeout')), deadlineMs);
  hardDeadline.unref?.();
  try {
    checkAbort(signal);
    const { chromium } = await import('playwright-core');
    const noSandbox = process.env.CHROMIUM_NO_SANDBOX === '1';
    browser = await chromium.launch({
      executablePath, headless: true, chromiumSandbox: !noSandbox, timeout: 120_000,
      args: [
        '--disable-dev-shm-usage', '--disable-background-networking', '--disable-component-update',
        '--disable-default-apps', '--disable-sync', '--metrics-recording-only', '--no-first-run',
        '--no-default-browser-check', '--use-gl=angle', '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader', '--renderer-process-limit=1', '--js-flags=--max-old-space-size=128',
        ...(noSandbox ? ['--no-sandbox'] : []),
      ],
    });
    checkAbort(signal);
    const context = await browser.newContext({
      viewport: { width: VIDEO.width, height: VIDEO.viewportHeight }, deviceScaleFactor: 1,
      serviceWorkers: 'block', acceptDownloads: false, javaScriptEnabled: true,
    });
    const wheelUrl = `${origin}/internal/wheel.html`;
    await context.route('**/*', async route => {
      const request = route.request();
      if (request.url() === wheelUrl && request.method() === 'GET' && request.isNavigationRequest()) {
        await route.continue({ headers: { ...request.headers(), 'x-wheel-internal': internalToken } });
      } else await route.abort('blockedbyclient');
    });
    // The wheel is wholly bundled. No page, worker, websocket, font or texture can reach the internet.
    if (typeof context.routeWebSocket === 'function') await context.routeWebSocket('**/*', socket => socket.close());
    const page = await context.newPage();
    page.on('popup', popup => { void popup.close(); });
    await page.addInitScript(input => {
      Object.defineProperty(window, '__WHEEL_INPUT__', { value: input, writable: false, configurable: false });
    }, job.input);
    await page.goto(wheelUrl, { waitUntil: 'load', timeout: 120_000 });
    await page.waitForFunction(() => window.__WHEEL_READY__ === true && typeof window.renderAt === 'function', null, { timeout: 120_000 });
    await page.evaluate(() => document.fonts.ready);
    const clip = await page.locator('canvas').first().boundingBox();
    if (!clip || Math.round(clip.width) !== VIDEO.width || Math.round(clip.height) !== VIDEO.height
        || clip.x < 0 || clip.y < 0 || clip.y + clip.height > VIDEO.viewportHeight) throw new Error('invalid_wheel_dimensions');
    encoder = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-threads', '1', '-f', 'image2pipe', '-framerate', String(VIDEO.fps), '-vcodec', 'png', '-i', 'pipe:0',
      '-an', '-c:v', 'libx264', '-threads', '1', '-filter_threads', '1', '-preset', 'ultrafast',
      '-crf', '23', '-pix_fmt', 'yuv420p', '-profile:v', 'main', '-level:v', '3.1',
      '-t', String(range.durationSeconds), '-fs', String(maxBytes), '-movflags', '+faststart', '-f', 'mp4', outputPath,
    ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    // Attach rejection handling immediately; a broken encoder must not become an unhandled rejection mid-frame.
    encoder.stdin.on('error', () => {});
    encoderDone = childResult(encoder, { signal });
    void encoderDone.catch(() => {});
    for (let offset = 0; offset < range.frameCount; offset++) {
      checkAbort(signal);
      // Segments seek into the same full motion; they never restart or rescale it.
      const frame = range.frameStart + offset;
      await page.evaluate(seconds => window.renderAt(seconds), frame / VIDEO.fps);
      const png = await page.screenshot({ type: 'png', clip, animations: 'disabled', caret: 'hide', timeout: 120_000 });
      await writeFrame(encoder.stdin, png, signal);
    }
    encoder.stdin.end();
    await encoderDone;
    checkAbort(signal);
    await probeWheelVideo(outputPath, { signal, frameCount: range.frameCount, maxBytes, ffprobePath });
    await chmod(outputPath, 0o600);
    return { path: outputPath, mime: 'video/mp4', bytes: undefined, frameStart: range.frameStart,
      frameCount: range.frameCount, durationSeconds: range.durationSeconds,
      fps: VIDEO.fps, width: VIDEO.width, height: VIDEO.height };
  } catch (error) {
    encoder?.kill('SIGKILL');
    await encoderDone?.catch(() => {});
    await rm(outputPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    clearTimeout(hardDeadline);
    signal?.removeEventListener('abort', cancel);
    parentSignal?.removeEventListener('abort', parentAbort);
    await browser?.close().catch(() => {});
  }
}

// Every runtime source, font, baked material and dependency lock binds the cache identity.
export function rendererAssetFingerprint() {
  const hash = createHash('sha256');
  const walk = (directory, prefix = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const name = prefix + entry.name, path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path, name + '/');
      else if (entry.isFile()) hash.update(name).update('\0').update(readFileSync(path)).update('\0');
      else throw new Error('invalid_renderer_asset');
    }
  };
  walk(fileURLToPath(new URL('./fast/', import.meta.url)));
  hash.update(readFileSync(new URL('./package-lock.json', import.meta.url)));
  return hash.digest('hex');
}

// Small wheels, whole clips only: a quicker x264 preset at a higher quality setting. Its files are larger but no frame scores
// below the usual superfast / CRF 20. Larger wheels would come near the bot's 24 MiB limit, and segments must all be encoded
// alike to be joined without re-encoding, so both keep the usual setting.
const QUICK_ENCODE = Object.freeze({ preset: 'ultrafast', crf: 15 });
const QUICK_MAX_ENTRIES = 8, QUICK_MAX_BYTES = 24 * 1024 * 1024;

/** Adapts Claude's deterministic CPU compositor to the existing authenticated queue. */
export async function renderWheelVideo(job, options = {}) {
  const { outputPath, origin, internalToken, maxBytes = 45 * 1024 * 1024, deadlineMs = 30 * 60 * 1000,
    frameStart = 0, frameCount = VIDEO.fps * VIDEO.duration, ffmpegPath, ffprobePath } = options;
  if (!job?.input || !outputPath || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin || '') || !internalToken) throw new Error('invalid_renderer_context');
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 30 * 60 * 1000) throw new Error('invalid_render_deadline');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('invalid_video_size_limit');
  const range = wheelFrameRange(frameStart, frameCount);
  // Only a whole clip gets sound here. Segments stay silent; the coordinator adds it once they are joined.
  const { entries, winnerIndex, roundNumber, title } = job.input, expectedHeight = expectedVideoHeight(job.input);
  const audio = job.input.audio === true && range.frameCount === VIDEO.fps * VIDEO.duration;
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(deadlineMs)]);
  signal.throwIfAborted();
  try {
    const { renderVideo } = await import('./fast/render.mjs');
    const render = encode => renderVideo({ entries, winnerIndex, roundNumber, title, audio, outputPath, frameStart: range.frameStart, frameCount: range.frameCount, signal, ffmpegPath, ...encode });
    const quick = entries.length <= QUICK_MAX_ENTRIES && range.frameCount === VIDEO.fps * VIDEO.duration;
    await render(quick ? QUICK_ENCODE : undefined);
    // Names can be anything, so the size is checked, not assumed. The same job is then drawn again with the usual setting, under
    // the same signal and deadline, once the first render has returned and nothing holds its memory.
    if (quick && (await stat(outputPath)).size > Math.min(maxBytes, QUICK_MAX_BYTES)) await render();
    const metadata = await probeWheelVideo(outputPath, { signal, frameCount: range.frameCount, maxBytes, expectedHeight, expectAudio: audio, ffprobePath });
    await chmod(outputPath, 0o600);
    return { ...metadata, path: outputPath, bytes: undefined, frameStart: range.frameStart };
  } catch (error) {
    await rm(outputPath, { force: true }).catch(() => {});
    throw error;
  }
}
