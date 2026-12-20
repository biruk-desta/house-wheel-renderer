import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { generateKeyPairSync } from 'node:crypto';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signedHeaders } from './client.mjs';
import { createSegmentCoordinator } from './coordinator.mjs';
import { expectedVideoHeight, probeWheelVideo, VIDEO } from './renderer.mjs';
import { createRendererServer, jobDigest, normalizeJobInput, videoSpecFor } from './server.mjs';
import { HEIGHT, TITLE_HEIGHT, WIDTH } from './fast/src/geometry.mjs';

// Synthetic names, keys and peers only. No request leaves this machine.
const TOKEN = 'synthetic-title-audio-token-000000000000000000000', VERSION = 'd'.repeat(64), TITLE = 'The Velvet Room';
const PEERS = ['https://segment-one.up.railway.app', 'https://segment-two.up.railway.app'];
const INPUT = { entries: ['Mira', 'Nova', 'Iris', 'Luna', 'Jade', 'Vera', 'Opal', 'Cleo'].map(label => ({ label })), winnerIndex: 4, roundNumber: 7 };
const clone = value => structuredClone(value), exec = promisify(execFile);
const temporary = async t => { const directory = await mkdtemp(join(tmpdir(), 'wheel-title-audio-')); t.after(() => rm(directory, { recursive: true, force: true })); return directory; };
async function until(task, ms = 3000) { for (const end = Date.now() + ms; Date.now() < end;) { const value = await task(); if (value) return value; await new Promise(done => setTimeout(done, 10)); } return assert.fail('condition timed out'); }

async function service(t, { segmentIndex = null, render = async () => ({ bytes: Buffer.from('synthetic MP4') }), ...options } = {}) {
  const calls = [], server = createRendererServer({ authToken: TOKEN, rendererVersion: VERSION, cacheDir: await temporary(t), segmentIndex, ...options,
    render: async (job, settings) => { calls.push({ input: clone(job.input), settings }); return render(job, settings); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(async () => { server.closeAllConnections(); await server.shutdown(); });
  const request = (path, init = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...init.headers } });
  const post = body => request('/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const status = async id => (await request(`/jobs/${id}`)).json();
  return { calls, request, post, status, done: id => until(async () => { const job = await status(id); return job.status === 'complete' && job; }) };
}

test('the title and audio fields are strict, and absent ones leave the job exactly as it was', async t => {
  const f = await service(t);
  const bad = { invalid_title: [null, 7, true, {}, ['a'], '', '   ', 'line\nbreak', 'bad\u0000', 'bad\u202ename', '\ud800', 'x'.repeat(161)], invalid_audio: [null, 0, 1, 'true', 'yes', {}, []] };
  for (const [code, values] of Object.entries(bad)) for (const value of values) {
    const response = await f.post({ ...INPUT, [code.slice(8)]: value }); assert.equal(response.status, 400, JSON.stringify(value)); assert.deepEqual(await response.json(), { error: code });
  }
  for (const extra of [{ Title: 'x' }, { titles: 'x' }, { height: 848 }, { videoSpec: {} }, { sound: true }]) assert.equal((await f.post({ ...INPUT, ...extra })).status, 400);
  assert.equal(f.calls.length, 0);
  const old = { entries: INPUT.entries, winnerIndex: 4, roundNumber: 7 };
  assert.equal(JSON.stringify(normalizeJobInput(INPUT)), JSON.stringify(old)); assert.equal(jobDigest(normalizeJobInput({ ...INPUT, audio: false }), VERSION), jobDigest(old, VERSION));
  assert.deepEqual(normalizeJobInput({ ...INPUT, title: '  Cafe\u0301   Noir ', audio: true }), { ...old, title: 'Caf\u00e9 Noir', audio: true });
  assert.equal(normalizeJobInput({ ...INPUT, title: '🐷'.repeat(160) }).title, '🐷'.repeat(160));
  const ids = [{}, { title: TITLE }, { title: 'Other' }, { audio: true }, { title: TITLE, audio: true }].map(extra => jobDigest(normalizeJobInput({ ...INPUT, ...extra }), VERSION)); assert.equal(new Set(ids).size, 5, 'each look has its own cached file');
});

test('each job keeps its own size and sound in its status after its input is deleted', async t => {
  assert.deepEqual([VIDEO.width, VIDEO.height, VIDEO.titleHeight], [WIDTH, HEIGHT, TITLE_HEIGHT]); assert.deepEqual([expectedVideoHeight({}), expectedVideoHeight({ title: 'x' })], [784, 848]);
  const f = await service(t), seen = [];
  for (const [extra, height, audio] of [[{}, 784, false], [{ audio: false }, 784, false], [{ title: TITLE }, 848, false], [{ audio: true }, 784, true], [{ title: TITLE, audio: true }, 848, true]]) {
    const submitted = await (await f.post({ ...INPUT, ...extra })).json(), job = await f.done(submitted.id); seen.push(job);
    for (const view of [submitted, job, job.videoSpec]) assert.deepEqual([view.width, view.height, view.audio, view.frameCount, view.durationSeconds], [720, height, audio, 540, 18]);
  }
  assert.equal(seen[0].id, seen[1].id); assert.equal(f.calls.length, 4);
  for (const job of seen) assert.equal((await f.status(job.id)).height, job.height, 'later jobs do not change earlier ones');
  assert.deepEqual(f.calls.at(-1).input, { ...INPUT, title: TITLE, audio: true });
  const health = await (await f.request('/healthz')).json(); assert.deepEqual([health.height, health.audio, health.videoSpec.height], [784, false, 784]);
});

test('helper segments take the title but are always silent', async t => {
  for (const segmentIndex of [1, 2]) {
    const f = await service(t, { segmentIndex }), loud = await (await f.post({ ...INPUT, title: TITLE, audio: true })).json(), job = await f.done(loud.id);
    assert.deepEqual([job.height, job.audio, job.frameCount, job.startFrame], [848, false, 180, segmentIndex * 180]);
    assert.equal((await (await f.post({ ...INPUT, title: TITLE })).json()).id, loud.id); assert.deepEqual(f.calls.map(call => call.input), [{ ...INPUT, title: TITLE }]);
    assert.equal(videoSpecFor(segmentIndex, { title: TITLE, audio: true }).audio, false);
  }
});

/** The real coordinator with stand-ins for drawing, joining, sound and probing. */
async function coordination(t, { peerView = {}, muxing, broken } = {}) {
  const directory = await temporary(t), log = [], bodies = [], controller = new AbortController(), outputPath = join(directory, 'joined.mp4');
  const metadata = options => ({ width: 720, height: options.expectedHeight, frameCount: options.frameCount });
  const coordinate = createSegmentCoordinator({ origins: PEERS, internalToken: TOKEN, rendererVersion: VERSION, sleep: async () => {},
    renderLocal: async (job, options) => { log.push(['render', clone(job.input), options.frameStart, options.frameCount]); await writeFile(options.outputPath, 'part-0'); return { path: options.outputPath }; },
    fetchImpl: async (url, init) => {
      const index = PEERS.indexOf(new URL(url).origin) + 1, spec = videoSpecFor(index, init.body ? bodies[bodies.push(JSON.parse(init.body)) - 1] : bodies[0]);
      if (url.endsWith('/video')) return new Response(`part-${index}`, { headers: { 'content-type': 'video/mp4', 'content-length': '6' } });
      return Response.json({ id: String(index).repeat(64), status: 'complete', rendererVersion: VERSION, ...spec, bytes: 6, ...peerView });
    },
    probe: async (path, options) => { log.push(['probe', options.frameCount, options.expectedHeight, options.expectAudio ?? false]); if (broken?.(options)) throw new Error('synthetic bad file'); return metadata(options); },
    concat: async (paths, destination, options) => { log.push(['concat', options.expectedHeight]); await writeFile(destination, (await Promise.all(paths.map(path => readFile(path, 'utf8')))).join('+')); return { path: destination }; },
    mux: async options => { log.push(['mux', { entries: options.entries, winnerIndex: options.winnerIndex }]); assert.equal(options.videoPath, outputPath); assert.equal(options.signal.aborted, false); assert.equal(await readFile(outputPath, 'utf8'), 'part-0+part-1+part-2'); await muxing?.(options, controller); await writeFile(outputPath, 'with sound'); } });
  return { log, bodies, directory, outputPath, run: input => coordinate({ id: 'a'.repeat(64), input: clone(input) }, { signal: controller.signal, outputPath, deadlineMs: 60000 }) };
}

test('the coordinator asks every segment for the same silent title and adds sound exactly once, after joining', async t => {
  for (const [extra, height] of [[{}, 784], [{ title: TITLE }, 848], [{ audio: true }, 784], [{ title: TITLE, audio: true }, 848]]) {
    const f = await coordination(t), { audio = false, ...silent } = { ...INPUT, ...extra }, result = await f.run({ ...INPUT, ...extra });
    assert.deepEqual(f.bodies, [silent, silent], 'helpers never see the audio flag');
    assert.deepEqual(f.log, [['render', silent, 0, 180], ...Array(3).fill(['probe', 180, height, false]), ['concat', height],
      ...(audio ? [['mux', { entries: INPUT.entries, winnerIndex: 4 }]] : []), ['probe', 540, height, audio]]);
    assert.equal(result.height, height); assert.equal(await readFile(f.outputPath, 'utf8'), audio ? 'with sound' : 'part-0+part-1+part-2'); assert.deepEqual(await readdir(f.directory), ['joined.mp4']);
  }
});

test('a peer of the wrong size, a failed or cancelled sound step, or a bad final file yields no video', async t => {
  const loud = { ...INPUT, title: TITLE, audio: true };
  for (const [input, options, steps] of [[loud, { peerView: { height: 784 } }, 0], [INPUT, { peerView: { height: 848 } }, 0], [loud, { muxing: () => { throw new Error('synthetic ffmpeg failure'); } }, 1],
    [loud, { muxing: (_options, controller) => controller.abort() }, 1], [loud, { broken: options => options.expectAudio }, 1]]) {
    const f = await coordination(t, options); await assert.rejects(f.run(input), /segment_render_failed/);
    assert.equal(f.log.filter(([step]) => step === 'mux').length, steps); assert.deepEqual(await readdir(f.directory), []);
  }
});

// ---------------------------------------------------------------- real drawing, encoding and sound
const packets = async file => (await exec('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts,dts,size,data_hash', '-show_data_hash', 'sha256', '-of', 'csv', file], { maxBuffer: 1e8 })).stdout;
const keys = generateKeyPairSync('ed25519'), publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' });
async function signed(t, options) {
  const server = createRendererServer({ publicKey, cacheDir: await temporary(t), ...options }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await server.shutdown(); });
  const request = (pathname, method = 'GET', body = '') => fetch(`http://127.0.0.1:${server.address().port}${pathname}`, { method, ...(body && { body }),
    headers: { ...signedHeaders({ privateKey: keys.privateKey, method, pathname, body }), ...(body && { 'content-type': 'application/json' }) } });
  return async (input, file) => {                             // submit, poll and download, as the bot does
    const posted = await request('/jobs', 'POST', JSON.stringify(input)); assert.equal(posted.status, 202); const { id } = await posted.json();
    const job = await until(async () => { const view = await (await request(`/jobs/${id}`)).json(); assert.notEqual(view.status, 'failed'); return view.status === 'complete' && view; }, 120000);
    const bytes = Buffer.from(await (await request(`/jobs/${id}/video`)).arrayBuffer()); assert.equal(bytes.length, job.bytes); await writeFile(file, bytes); return job;
  };
}
const audible = file => { const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a', '-f', 'f32le', 'pipe:1'], { maxBuffer: 1e8 }), all = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length)); return all.reduce((most, v) => Math.max(most, Math.abs(v)), 0); };

test('a real full render through a signed standalone service has the title and sound', { timeout: 180000 }, async t => {
  const file = join(await temporary(t), 'full.mp4'), job = await (await signed(t))({ ...INPUT, title: TITLE, audio: true }, file);
  assert.deepEqual([job.height, job.audio, job.durationSeconds], [848, true, 18]);
  const probed = await probeWheelVideo(file, { expectedHeight: 848, expectAudio: true }); assert.deepEqual([probed.height, probed.audio, probed.frameCount, probed.durationSeconds], [848, true, 540, 18]);
  const peak = audible(file); assert.ok(peak > 0.25 && peak < 0.6, `peak ${peak}`);
  // The probe is what guards every job, so it must refuse a file that is not what was asked for.
  for (const [options, reason] of [[{ expectAudio: true }, /invalid_video/], [{ expectedHeight: 848 }, /invalid_video_streams/], [{ expectedHeight: 800 }, /invalid_video_height/]]) await assert.rejects(probeWheelVideo(file, options), reason);
  const stereo = `${file}.stereo.mp4`; await exec('ffmpeg', ['-v', 'error', '-i', file, '-c:v', 'copy', '-ac', '2', '-c:a', 'aac', stereo]); await assert.rejects(probeWheelVideo(stereo, { expectedHeight: 848, expectAudio: true }), /invalid_audio/);
});

test('a real parent and two real helper processes deliver one joined clip with one sound track', { timeout: 240000 }, async t => {
  const helpers = await Promise.all([1, 2].map(async index => {
    const probe = createServer().listen(0, '127.0.0.1'); await once(probe, 'listening'); const { port } = probe.address(); await new Promise(done => probe.close(done));
    const child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], { env: { PATH: process.env.PATH, PORT: String(port), RENDER_AUTH_TOKEN: TOKEN, RENDER_SEGMENT_INDEX: String(index) }, stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); } }); await once(child.stdout, 'data'); return `http://127.0.0.1:${port}`;
  }));
  const directory = await temporary(t), parts = [], counts = {}; let before;
  const { muxWheelSound } = await import('./fast/src/sound.mjs');
  const deliver = await signed(t, { segmentOrigins: PEERS, internalToken: TOKEN, coordinatorOptions: {
    fetchImpl: async (url, init) => { const { origin, pathname } = new URL(url); counts[init.method] = (counts[init.method] ?? 0) + 1; const response = await fetch(helpers[PEERS.indexOf(origin)] + pathname, init);
      if (!pathname.endsWith('/video')) return response; const file = join(directory, `helper-${parts.length}.mp4`), bytes = Buffer.from(await response.arrayBuffer()); parts.push(file); await writeFile(file, bytes); return new Response(bytes, { headers: response.headers }); },
    mux: async options => { counts.mux = (counts.mux ?? 0) + 1; before = join(directory, 'before.mp4'); await copyFile(options.videoPath, before); return muxWheelSound(options); } } });
  const file = join(directory, 'full.mp4'), job = await deliver({ ...INPUT, title: TITLE, audio: true }, file);
  assert.deepEqual([job.height, job.audio, counts.mux, counts.POST], [848, true, 1, 2]);
  for (const part of parts) assert.deepEqual((({ height, audio, frameCount }) => [height, audio, frameCount])(await probeWheelVideo(part, { frameCount: 180, expectedHeight: 848 })), [848, false, 180]);
  await probeWheelVideo(before, { expectedHeight: 848 }); await probeWheelVideo(file, { expectedHeight: 848, expectAudio: true });
  assert.equal(await packets(file), await packets(before), 'adding the sound changes no H.264 packet'); assert.ok(audible(file) > 0.25);
});
