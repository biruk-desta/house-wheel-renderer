import http from 'node:http';
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { createReadStream, chmodSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { expectedVideoHeight, renderWheelVideo, RENDERER_VERSION, rendererAssetFingerprint } from './renderer.mjs';
import { createSegmentCoordinator, MAX_PART_BYTES, validateSegmentOrigins } from './coordinator.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 16 * 1024;
const MAX_VIDEO_BYTES = 45 * 1024 * 1024;
const SIGNATURE_WINDOW_MS = 5 * 60 * 1000;
const MAX_NONCES = 10_000;

export class RequestError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

function hasOnlyKeys(value, allowed) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => allowed.includes(key));
}

/** One line of text to draw: a name or the title. */
function displayText(value, code) {
  if (typeof value !== 'string'
      || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|\p{Cs}/u.test(value)) throw new RequestError(400, code);
  const text = value.normalize('NFC').trim().replace(/\s+/gu, ' ');
  if (!text || Array.from(text).length > 160) throw new RequestError(400, code);
  return text;
}

export function normalizeJobInput(raw) {
  if (!hasOnlyKeys(raw, ['entries', 'winnerIndex', 'roundNumber', 'title', 'audio'])
      || !Array.isArray(raw.entries) || raw.entries.length < 1 || raw.entries.length > 50
      || !Number.isInteger(raw.winnerIndex) || raw.winnerIndex < 0
      || raw.winnerIndex >= raw.entries.length) throw new RequestError(400, 'invalid_job');
  const entries = raw.entries.map(entry => {
    if (!hasOnlyKeys(entry, ['label'])) throw new RequestError(400, 'invalid_label');
    return Object.freeze({ label: displayText(entry.label, 'invalid_label') });
  });
  const roundNumber = raw.roundNumber === undefined ? 1 : raw.roundNumber;
  if (!Number.isSafeInteger(roundNumber) || roundNumber < 1) throw new RequestError(400, 'invalid_round');
  const title = raw.title === undefined ? undefined : displayText(raw.title, 'invalid_title');
  if (raw.audio !== undefined && typeof raw.audio !== 'boolean') throw new RequestError(400, 'invalid_audio');
  // Absent extras stay absent, so a request without them is the same job as before. audio:false is the same as leaving it out.
  return Object.freeze({ entries: Object.freeze(entries), winnerIndex: raw.winnerIndex, roundNumber,
    ...(title !== undefined && { title }), ...(raw.audio === true && { audio: true }) });
}

export function jobDigest(input, rendererVersion = RENDERER_VERSION, segmentIndex = null) {
  return createHash('sha256').update(JSON.stringify({ rendererVersion, mode: segmentIndex === null ? 'full' : `segment-${segmentIndex}`, input })).digest('hex');
}

/** What the finished file will be. Without an input this is the service's default: the silent 720x784 wheel. */
export function videoSpecFor(segmentIndex = null, input = undefined) {
  if (segmentIndex === undefined || segmentIndex === null || segmentIndex === '') segmentIndex = null;
  else if (segmentIndex === '1' || segmentIndex === 1) segmentIndex = 1;
  else if (segmentIndex === '2' || segmentIndex === 2) segmentIndex = 2;
  else throw new Error('invalid_segment_index');
  return Object.freeze({ segmentIndex, startFrame: segmentIndex === null ? 0 : segmentIndex * 180,
    frameCount: segmentIndex === null ? 540 : 180, frames: segmentIndex === null ? 540 : 180,
    width: 720, height: expectedVideoHeight(input), audio: segmentIndex === null && input?.audio === true, fps: 30, durationSeconds: segmentIndex === null ? 18 : 6, mime: 'video/mp4' });
}

function json(res, status, value, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extraHeaders,
  });
  res.end(body);
}

async function readBody(req) {
  const length = Number(req.headers['content-length']);
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
    req.resume();
    throw new RequestError(413, 'body_too_large');
  }
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    const cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', error); req.off('aborted', aborted); };
    const data = chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        cleanup(); req.resume(); reject(new RequestError(413, 'body_too_large'));
      } else chunks.push(chunk);
    };
    const end = () => { cleanup(); resolveBody(Buffer.concat(chunks)); };
    const error = () => { cleanup(); reject(new RequestError(400, 'invalid_body')); };
    const aborted = () => { cleanup(); reject(new RequestError(400, 'invalid_body')); };
    req.on('data', data); req.once('end', end); req.once('error', error); req.once('aborted', aborted);
  });
}

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/** A standalone service. Tests can inject render without launching a browser or using a network service. */
export function createRendererServer({
  authToken,
  publicKey,
  render = renderWheelVideo,
  cacheDir,
  now = Date.now,
  ttlMs = 60 * 60 * 1000,
  maxPending = 2,
  maxCachedJobs = 8,
  maxCacheBytes = 128 * 1024 * 1024,
  renderDeadlineMs = 30 * 60 * 1000,
  rendererVersion,
  segmentIndex = null,
  segmentOrigins,
  internalToken,
  coordinatorOptions = {},
  wheelHtmlPath = join(HERE, 'public', 'wheel.html'),
} = {}) {
  const videoSpec = videoSpecFor(segmentIndex);
  segmentIndex = videoSpec.segmentIndex;
  const peers = segmentOrigins === undefined ? null : validateSegmentOrigins(segmentOrigins);
  if (segmentIndex !== null && (peers || publicKey || !authToken || (internalToken !== undefined && internalToken !== authToken))) throw new Error('invalid_segment_authentication');
  if (peers && (!publicKey || authToken)) throw new Error('coordinator_requires_signature_authentication');
  if (authToken !== undefined && (typeof authToken !== 'string' || !authToken || /\s/u.test(authToken))) throw new Error('invalid_auth_token');
  let signingKey;
  if (publicKey !== undefined) {
    try {
      signingKey = typeof publicKey === 'string' && publicKey.includes('-----BEGIN PUBLIC KEY-----')
        ? createPublicKey(publicKey)
        : createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
      if (signingKey.asymmetricKeyType !== 'ed25519') throw new Error('invalid_type');
    } catch { throw new Error('invalid_public_key'); }
  }
  if (!authToken && !signingKey) throw new Error('authentication_required');
  if (typeof render !== 'function' || typeof now !== 'function'
      || !Number.isFinite(ttlMs) || ttlMs <= 0
      || !Number.isInteger(maxPending) || maxPending < 0 || maxPending > 2
      || !Number.isInteger(maxCachedJobs) || maxCachedJobs < 1
      || !Number.isFinite(maxCacheBytes) || maxCacheBytes < 1
      || !Number.isFinite(renderDeadlineMs) || renderDeadlineMs <= 0) throw new Error('invalid_server_options');
  const ownsDirectory = !cacheDir;
  const directory = cacheDir ? resolve(cacheDir) : mkdtempSync(join(tmpdir(), 'wheel-renderer-'));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  if (rendererVersion === undefined) {
    const versionHash = createHash('sha256').update(RENDERER_VERSION).update(readFileSync(join(HERE, 'renderer.mjs')))
      .update(readFileSync(join(HERE, 'coordinator.mjs'))).update(rendererAssetFingerprint());
    try { versionHash.update(readFileSync(wheelHtmlPath)); }
    catch (error) { if (render === renderWheelVideo) throw new Error('wheel_template_unavailable'); versionHash.update('injected-test-renderer'); }
    rendererVersion = versionHash.digest('hex');
  }
  if (typeof rendererVersion !== 'string' || !rendererVersion) throw new Error('invalid_renderer_version');
  const authHash = authToken ? createHash('sha256').update(authToken).digest() : null;
  const browserToken = randomBytes(32).toString('hex');
  const renderJob = peers ? createSegmentCoordinator({ pollIntervalMs: 1000, ...coordinatorOptions, origins: peers, internalToken, rendererVersion, renderLocal: render }) : render;
  const nonces = new Map();
  const jobs = new Map();
  const queue = [];
  let active = null;
  let activePromise = Promise.resolve();
  let stopping = false;

  function bearerAuthorized(req) {
    if (!authHash) return false;
    const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || '');
    if (!match) return false;
    return timingSafeEqual(authHash, createHash('sha256').update(match[1]).digest());
  }
  function signatureHeaders(req) {
    if (!signingKey) return null;
    const timestamp = req.headers['x-render-timestamp'];
    const nonce = req.headers['x-render-nonce'];
    const signature = req.headers['x-render-signature'];
    if (typeof timestamp !== 'string' || !/^(?:0|[1-9]\d{0,15})$/.test(timestamp)
        || !Number.isSafeInteger(Number(timestamp)) || Math.abs(now() - Number(timestamp)) > SIGNATURE_WINDOW_MS
        || typeof nonce !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(nonce)
        || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return null;
    return { timestamp, nonce, signature };
  }
  function signatureAuthorized(req, pathname, rawBody, headers) {
    if (!headers) return false;
    for (const [nonce, expiresAt] of nonces) if (now() > expiresAt) nonces.delete(nonce);
    if (nonces.has(headers.nonce) || nonces.size >= MAX_NONCES) return false;
    const prefix = Buffer.from(`${headers.timestamp}\n${headers.nonce}\n${req.method}\n${pathname}\n`);
    let valid = false;
    try { valid = verify(null, Buffer.concat([prefix, rawBody]), signingKey, Buffer.from(headers.signature, 'base64')); }
    catch { return false; }
    if (!valid) return false;
    // A future-dated request stays valid until timestamp + window, not receipt time + window.
    nonces.set(headers.nonce, Number(headers.timestamp) + SIGNATURE_WINDOW_MS);
    return true;
  }
  function terminal(job) { return job.status === 'complete' || job.status === 'failed'; }
  function removeJob(job) {
    jobs.delete(job.id);
    if (job.outputPath) void rm(job.outputPath, { force: true }).catch(() => {});
  }
  function sweep() {
    for (const job of jobs.values()) {
      if (terminal(job) && now() - job.finishedAt >= ttlMs) removeJob(job);
    }
    const cached = [...jobs.values()].filter(terminal).sort((a, b) => a.finishedAt - b.finishedAt);
    let bytes = cached.reduce((sum, job) => sum + (job.bytes || 0), 0);
    while (cached.length > maxCachedJobs || bytes > maxCacheBytes) {
      const job = cached.shift();
      if (!job) break;
      bytes -= job.bytes || 0;
      removeJob(job);
    }
  }
  function view(job) {
    const result = { id: job.id, status: job.status, rendererVersion, createdAt: job.createdAt, ...job.videoSpec, videoSpec: job.videoSpec };
    if (job.finishedAt !== undefined) result.expiresAt = job.finishedAt + ttlMs;
    if (job.status === 'complete') result.bytes = job.bytes;
    if (job.status === 'failed') result.error = job.error;
    return result;
  }
  async function execute(job) {
    const controller = new AbortController();
    active = { job, controller };
    job.status = 'rendering';
    const address = server.address();
    const origin = `http://127.0.0.1:${address.port}`;
    let timeout;
    let renderTask;
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort(new Error('render_timeout'));
        reject(new Error('render_timeout'));
      }, renderDeadlineMs);
      timeout.unref?.();
    });
    try {
      renderTask = Promise.resolve().then(() => renderJob(job, {
          signal: controller.signal, outputPath: job.outputPath, origin, internalToken: browserToken,
          deadlineMs: renderDeadlineMs, maxBytes: segmentIndex === null ? MAX_VIDEO_BYTES : MAX_PART_BYTES,
          frameStart: videoSpec.startFrame, frameCount: videoSpec.frameCount,
        }));
      const result = await Promise.race([renderTask, deadline]);
      if (controller.signal.aborted || stopping) throw new Error('render_cancelled');
      const bytes = Buffer.isBuffer(result) ? result : result?.bytes;
      if (bytes !== undefined) {
        if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > (segmentIndex === null ? MAX_VIDEO_BYTES : MAX_PART_BYTES)) throw new Error('invalid_render_output');
        await writeFile(job.outputPath, bytes, { mode: 0o600 });
      } else if (result?.path && resolve(result.path) !== job.outputPath) {
        throw new Error('invalid_render_path');
      }
      const info = await stat(job.outputPath);
      if (!info.isFile() || info.size < 1 || info.size > (segmentIndex === null ? MAX_VIDEO_BYTES : MAX_PART_BYTES)) throw new Error('invalid_render_output');
      chmodSync(job.outputPath, 0o600);
      job.status = 'complete';
      job.bytes = info.size;
    } catch (error) {
      // Native cleanup must finish before the next memory-constrained browser is launched.
      if ((peers || render === renderWheelVideo) && renderTask) await renderTask.catch(() => {});
      job.status = 'failed';
      job.error = controller.signal.aborted && !stopping ? 'render_timeout' : 'render_failed';
      await rm(job.outputPath, { force: true }).catch(() => {});
    } finally {
      clearTimeout(timeout);
      delete job.input;
      job.finishedAt = now();
      active = null;
      sweep();
      if (!stopping) pump();
    }
  }
  function pump() {
    if (stopping || active || !queue.length) return;
    const job = queue.shift();
    // execute sets active synchronously before its first await.
    activePromise = execute(job);
    void activePromise.catch(() => {});
  }

  const server = http.createServer(async (req, res) => {
    try {
      sweep();
      const url = new URL(req.url || '/', 'http://renderer.invalid');
      if (url.search || url.hash) return json(res, 404, { error: 'not_found' });
      if (url.pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (req.method === 'HEAD') { res.writeHead(200, { 'Cache-Control': 'no-store' }); return res.end(); }
        return json(res, 200, { ok: true, rendererVersion, ...videoSpec, videoSpec });
      }
      if (url.pathname === '/internal/wheel.html') {
        if (req.method !== 'GET' || !isLoopback(req.socket.remoteAddress)
            || req.headers['x-wheel-internal'] !== browserToken) return json(res, 404, { error: 'not_found' });
        const html = await readFile(wheelHtmlPath);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length,
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'",
        });
        return res.end(html);
      }
      if (!(url.pathname === '/jobs' || /^\/jobs\/[a-f0-9]{64}(?:\/video)?$/.test(url.pathname))) {
        return json(res, 404, { error: 'not_found' });
      }
      const bearer = bearerAuthorized(req);
      const signedHeaders = bearer ? null : signatureHeaders(req);
      if (!bearer && !signedHeaders) return json(res, 401, { error: 'unauthorized' });
      let rawBody = Buffer.alloc(0);
      if (url.pathname === '/jobs' && req.method === 'POST') rawBody = await readBody(req);
      else if (Number(req.headers['content-length'] || 0) > 0 || req.headers['transfer-encoding']) {
        req.resume(); return json(res, 400, { error: 'unexpected_body' });
      }
      if (!bearer && !signatureAuthorized(req, url.pathname, rawBody, signedHeaders)) return json(res, 401, { error: 'unauthorized' });
      if (stopping) return json(res, 503, { error: 'shutting_down' });
      if (url.pathname === '/jobs') {
        if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new RequestError(415, 'json_required');
        let parsed;
        try { parsed = JSON.parse(rawBody.toString('utf8')); } catch { throw new RequestError(400, 'invalid_json'); }
        const { audio, ...silent } = normalizeJobInput(parsed);
        // A helper's segment is always silent, so audio never gives it a second version of the same job.
        const input = Object.freeze(audio && segmentIndex === null ? { ...silent, audio } : silent);
        const id = jobDigest(input, rendererVersion, segmentIndex);
        const existing = jobs.get(id);
        if (existing) return json(res, existing.status === 'complete' || existing.status === 'failed' ? 200 : 202,
          { ...view(existing), reused: true });
        if (active && queue.length >= maxPending) return json(res, 503, { error: 'queue_full' }, { 'Retry-After': '30' });
        const job = {
          id, input, videoSpec: videoSpecFor(segmentIndex, input), status: 'queued', createdAt: now(),
          outputPath: join(directory, `${id}-${randomBytes(6).toString('hex')}.mp4`),
        };
        jobs.set(id, job);
        queue.push(job);
        pump();
        return json(res, 202, view(job));
      }
      if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
      const [, , id, suffix] = url.pathname.split('/');
      const job = jobs.get(id);
      if (!job) return json(res, 404, { error: 'not_found' });
      if (!suffix) return json(res, 200, view(job));
      if (job.status !== 'complete') return json(res, 409, { error: 'video_not_ready', status: job.status });
      let info;
      try { info = await stat(job.outputPath); } catch { removeJob(job); return json(res, 404, { error: 'not_found' }); }
      res.writeHead(200, {
        'Content-Type': 'video/mp4', 'Content-Length': info.size, 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `attachment; filename="wheel-${id.slice(0, 12)}.mp4"`,
      });
      await pipeline(createReadStream(job.outputPath), res).catch(() => {});
    } catch (error) {
      json(res, error instanceof RequestError ? error.status : 500,
        { error: error instanceof RequestError ? error.code : 'internal_error' });
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;
  const interval = setInterval(sweep, Math.min(ttlMs, 60_000));
  interval.unref?.();
  function stop() {
    if (stopping) return;
    stopping = true;
    clearInterval(interval);
    active?.controller.abort(new Error('service_shutdown'));
    for (const job of queue.splice(0)) {
      job.status = 'failed'; job.error = 'render_failed'; job.finishedAt = now(); delete job.input;
    }
  }
  server.on('close', stop);
  server.sweep = sweep;
  server.shutdown = async () => {
    stop();
    server.closeIdleConnections?.();
    if (server.listening) await new Promise(resolveClose => server.close(resolveClose));
    await activePromise;
    for (const job of jobs.values()) await rm(job.outputPath, { force: true }).catch(() => {});
    if (ownsDirectory) await rm(directory, { recursive: true, force: true }).catch(() => {});
  };
  return server;
}

async function main() {
  const authToken = process.env.RENDER_AUTH_TOKEN;
  const publicKey = process.env.RENDER_PUBLIC_KEY;
  const segmentIndex = process.env.RENDER_SEGMENT_INDEX;
  let segmentOrigins;
  if (process.env.RENDER_SEGMENT_ORIGINS !== undefined) {
    try { segmentOrigins = JSON.parse(process.env.RENDER_SEGMENT_ORIGINS); }
    catch { throw new Error('invalid_segment_origins'); }
  }
  if (authToken && authToken.length < 32) throw new Error('RENDER_AUTH_TOKEN must contain at least 32 characters');
  if (!authToken && !publicKey) throw new Error('renderer authentication required');
  const port = Number(process.env.PORT || 10000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid PORT');
  process.umask(0o077);
  const server = createRendererServer({ authToken, publicKey, segmentIndex, segmentOrigins, internalToken: process.env.RENDER_INTERNAL_TOKEN });
  server.listen(port, '0.0.0.0', () => console.log(`wheel renderer listening on ${port}`));
  const shutdown = () => {
    const force = setTimeout(() => process.exit(1), 10_000); force.unref();
    void server.shutdown().finally(() => { clearTimeout(force); process.exit(0); });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error('wheel renderer startup failed'); process.exitCode = 1; });
}
