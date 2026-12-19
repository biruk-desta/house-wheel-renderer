import { spawn } from 'node:child_process';
import { chmod, rm, stat } from 'node:fs/promises';

export const RENDERER_VERSION = 'wheel-mp4-v1';
export const VIDEO = Object.freeze({ width: 720, height: 784, viewportHeight: 900, fps: 30, duration: 18 });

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
export async function renderWheelVideo(job, {
  signal, outputPath, origin, internalToken, maxBytes = 45 * 1024 * 1024,
  deadlineMs = 30 * 60 * 1000,
  executablePath = process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobePath = process.env.FFPROBE_PATH || 'ffprobe',
} = {}) {
  if (!job?.input || !outputPath || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin || '') || !internalToken) {
    throw new Error('invalid_renderer_context');
  }
  checkAbort(signal);
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0 || deadlineMs > 30 * 60 * 1000) throw new Error('invalid_render_deadline');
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
      '-t', String(VIDEO.duration), '-fs', String(maxBytes), '-movflags', '+faststart', '-f', 'mp4', outputPath,
    ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    // Attach rejection handling immediately; a broken encoder must not become an unhandled rejection mid-frame.
    encoder.stdin.on('error', () => {});
    encoderDone = childResult(encoder, { signal });
    void encoderDone.catch(() => {});
    const frames = VIDEO.fps * VIDEO.duration;
    for (let frame = 0; frame < frames; frame++) {
      checkAbort(signal);
      await page.evaluate(seconds => window.renderAt(seconds), frame / VIDEO.fps);
      const png = await page.screenshot({ type: 'png', clip, animations: 'disabled', caret: 'hide', timeout: 120_000 });
      await writeFrame(encoder.stdin, png, signal);
    }
    encoder.stdin.end();
    await encoderDone;
    checkAbort(signal);
    const info = await stat(outputPath);
    if (!info.isFile() || info.size < 1 || info.size > maxBytes) throw new Error('video_size_limit');
    const probe = spawn(ffprobePath, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,pix_fmt,width,height,nb_frames:format=duration', '-of', 'json', outputPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const probeTimer = setTimeout(() => probe.kill('SIGKILL'), 30_000); probeTimer.unref?.();
    let metadata;
    try { metadata = JSON.parse((await childResult(probe, { signal })).toString('utf8')); }
    finally { clearTimeout(probeTimer); }
    const video = metadata.streams?.[0];
    if (video?.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p'
        || video.width !== VIDEO.width || video.height !== VIDEO.height
        || Number(video.nb_frames) !== frames
        || Math.abs(Number(metadata.format?.duration) - VIDEO.duration) > 1 / VIDEO.fps) throw new Error('invalid_video');
    await chmod(outputPath, 0o600);
    return { path: outputPath, mime: 'video/mp4', bytes: undefined };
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
