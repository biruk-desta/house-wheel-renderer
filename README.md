# House wheel renderer

Server-side video renderer adapted from the supplied Claude wheel, using cached materials and a native CPU compositor. It accepts 1–50 ordered labels and the bot's saved zero-based `winnerIndex`, then renders that result. It never draws a winner or changes the game rules. The intended delivery is an MP4 uploaded directly into the existing Telegram group; players receive no website or renderer link. The renderer receives no Telegram token, member IDs, game odds, payment details or private bot source.

## Faster Free rendering — December 20, 2026

Current parent deployment: `c1e24f16-4e49-43a3-99e8-a9096f6546f7`.
Engine: `872bf937f39473a318b7d7fa0331a2e6c13667f4576fc09fcb8b827d77c45d4a`.
The parent renders all 540 frames in its existing standalone signed-request path.
It does not call either helper. No extra service, paid resource, card or billing
change was introduced. All three existing services remain on ongoing Free,
one CPU, 512,000,000 bytes RAM, one replica and sleep enabled. Free usage limits
still apply; no artificial keepalive or prewarming is used.

**Under 10 seconds is not reliable on this Free host.** Actual uncached jobs,
including status polling and MP4 download, measured:

| Measurement | Preparation through MP4 download |
| --- | ---: |
| Signed parent, first eight-name render after deployment | 16.140 s |
| Signed parent, warm eight-name render | 10.652 s |
| Existing spare, warm eight-name render | 12.428 s |
| Existing spare, warm fifty-name render | 14.054 s |
| Existing spare, two names after idle/wake | 25.780 s |
| Previous parent, warm eight-name render, three-second polling | 16.175 s |

These operator tests do not include Telegram upload or a real game. Host wake-up,
queueing and network transfer can take longer. Two concurrent games still share
the parent's one-render-at-a-time queue. The bot now polls title/audio jobs every
second and overlaps preparation with the waiting sticker's minimum display time;
it still waits at least 1.2 seconds before upload. The existing 60/70-second
bounds and saved-result fallback remain.

Only four renderer files changed: `renderer.mjs`, `fast/assembly/kernel.ts`,
`fast/src/compose.mjs` and the rebuilt `fast/src/kernel.wasm`. Hot compositor loops
now run in the existing SIMD kernel. Full clips with 1–8 names use x264
`ultrafast`/CRF15; 9–50-name clips and all segments retain `superfast`/CRF20.
If a quick clip exceeds the caller's size limit or 24 MiB, it is rendered again
with the original settings, the same saved input and the same cancellation
signal/deadline. That rare fallback costs a second render.

Quality remains 720×848 with title (720×784 without), 30 fps, 540 frames,
18 seconds, H.264/yuv420p and optional AAC-LC mono 48 kHz sound. All raw graphics,
materials, motion, names, title and sound are preserved. Claude's isolated suite
passed 64 checks, including frame comparisons and fallback/cancellation. Actual
hosted eight-name output scored no worse than the previous encoder on any of
540 frames against pristine raw references (SSIM, brightness SSIM and PSNR).
Hosted fifty-name video and audio packets are identical to the old renderer.
Signed parent output matches the quality-verified spare's media packets; its
saved Luna winner was inspected under the pointer.

The speed/quality tradeoff is file size: eight-name clips grew from about
7.2 MB to 18.4 MB and use H.264 Constrained Baseline rather than High. Telegram
transfer can offset some of the rendering gain. Local peak memory reached
448 MiB within the 512,000,000-byte cap without an OOM; memory headroom is reduced.
The bot passed native Worker checks with two concurrent 24 MiB uploads and bounded
single-buffer downloads. No live test game, payment or preview group message was
created. Player delivery remains inline Telegram video without renderer links.

Helper 1 retains segment role 1. Helper 2 is currently an authenticated standalone
full-render spare: its `RENDER_SEGMENT_INDEX` is absent. To restore parallel mode,
first restore its segment role 2 and deploy matching source on both helpers;
restoring only the parent's old routing variable is insufficient. The protected
original runtime is the rollback source; never replay a completed deployment
helper. Earlier release measurements describe historical code.

## Service settings and authentication

All three services build the standalone repository's automatically detected root `Dockerfile` and use its default `node server.mjs` command. Configure HTTP health check `/healthz` with a 300-second startup timeout. The server already listens on `0.0.0.0` using Railway's injected `PORT`; see [Dockerfile detection](https://docs.railway.com/builds/dockerfiles) and [health checks](https://docs.railway.com/deployments/healthchecks). Keep automatic deployments off while verifying the coordinated release.

| Service | Environment variable | Meaning |
| --- | --- | --- |
| Parent | `RENDER_PUBLIC_KEY` | Ed25519 verification public key for the bot/operator's signed requests |
| Parent (parallel mode only) | `RENDER_SEGMENT_ORIGINS` | Omit for the current standalone mode; otherwise exactly two fixed HTTPS helper origins |
| Parent (parallel mode only) | `RENDER_INTERNAL_TOKEN` | Separate bearer credential for parent-to-helper requests; unused in standalone mode |
| Helper 1 | `RENDER_SEGMENT_INDEX=1` | Restricts this service to frames 180–359 |
| Helper 2 | `RENDER_SEGMENT_INDEX` absent | Current authenticated standalone spare; restore `=2` before parallel mode |
| Both helpers | `RENDER_AUTH_TOKEN` | Same credential as the parent's `RENDER_INTERNAL_TOKEN` |

Leave `RENDER_SEGMENT_INDEX` and `RENDER_AUTH_TOKEN` unset on the parent. Leave `RENDER_PUBLIC_KEY`, `RENDER_SEGMENT_ORIGINS` and `RENDER_INTERNAL_TOKEN` unset on the helpers. The private Ed25519 signing key stays outside this repository and outside all three renderer services. No credential values belong in this README, source control, logs or player messages. The historical browser path is restricted to the bundled wheel page; helper requests are server-side calls to the two configured origins.

No `railway.json` is supplied: the current [Infrastructure as Code documentation](https://docs.railway.com/infrastructure-as-code) says new services cannot use that legacy format, which stops being read on January 1, 2027. These services use the manual settings above.

## Jobs, polling and delivery

The parent exposes:

- `GET /healthz`: health and renderer version, without request data.
- `POST /jobs`: submit `{entries:[{label:"Name"}],winnerIndex:0,roundNumber:1}` with an Ed25519 signature. Optional `title:"Group name"` and `audio:true` add presentation.
- `GET /jobs/:id`: authenticated asynchronous job status.
- `GET /jobs/:id/video`: authenticated download of the complete MP4.

An optional group title adds a 64-pixel band above the wheel, producing 720×848;
without it the output remains 720×784. Unicode text uses bundled fonts and long
titles are fitted with an ellipsis. The wheel is never shrunk or cropped.
Optional sound is a quiet mechanical tick at each peg release and a final chime.
In standalone mode the parent adds one AAC-LC mono 48 kHz track after encoding; in parallel mode it adds it after the silent segments join,
copying the H.264 stream. Requests without the new fields remain silent and
compatible with existing clients. For sound, Telegram delivery uses an inline
video upload with streaming enabled. Telegram clients control muting.

Helpers use the same job routes with their bearer credential. Helper 1 has a fixed segment role; the current spare renders full clips. A client cannot submit an arbitrary frame range or fetch a page for players. Matching input and renderer version reuse the corresponding cached job; full videos and the two helper roles have distinct job identities.

Free services sleep after 5–10 minutes without outbound packets and wake on the next request. CPU activity alone does not prevent sleep. [Railway's serverless rules](https://docs.railway.com/deployments/serverless) count HTTP responses as outbound activity. While a job is queued or rendering, the bot genuinely polls title/audio jobs on the parent every second (three seconds for existing plain jobs). In parallel mode only, the parent polls its helpers every second. Stop polling at a terminal status so the services can sleep when idle. Deployment health checks do not keep serverless services awake. A cold wake can return 502; bounded retry must preserve the same saved render input.

Jobs and video files are temporary and may disappear on sleep, restart or redeployment. The bot must retain the frozen roster and saved winner, resubmit identical input if a render job is lost, and preserve confirmed Telegram delivery IDs. Rendering and polling must happen before the Telegram upload-attempt fence; cancellation and frozen-result checks must run again after awaited remote work. A renderer failure must never choose another winner or trigger another payment.

The parent allows one active full-video job and two queued jobs in either mode. The backend retains a 30-minute cleanup deadline, but the live bot gives title/audio deliveries a 60-second preparation window, one final ready check and a 70-second hard bound (25 seconds for existing plain deliveries) and falls back to its native wheel after that budget. Simultaneous jobs queue; they never change the saved winner or agreed terms. A cold wake or load can exceed the measured test time.

For an operator test, run `node client.mjs ORIGIN PRIVATE_KEY_FILE sample-job.json OUTPUT_MP4`. The client signs requests locally without printing the key. Before changing any deployment, verify the complete hosted video, saved winner, memory and latency and the private bot's guarded release. The December 19 deployment passed those checks on all three Free services with their actual 1-vCPU/512,000,000-byte limits and sleeping enabled.

## Local checks and earlier hosting attempt

Run `npm ci` and `npm test`. Build with `docker build -t house-wheel-renderer .`. The 17 fast CPU checks plus 25 focused backend checks cover authenticated jobs, cleanup, bounded queues/cache, 1–50-entry pointer alignment, absolute-time seeking, literal Unicode names, real WebGL frames and cancellation. Real FFmpeg stream-copy concatenation preserves all 540 decoded frames in order with continuous timestamps. A real late segment covering frames 537–539 also passed Chromium/FFmpeg encoding and MP4 probing at 720×784, 30 fps and 0.1 seconds. The full hosted proof above establishes the actual deployment result; the short local check alone does not.

Earlier Render Free setup required card verification despite the $0 option. Both dialogs were cancelled without payment details or paid resources. `render.yaml` remains the historical Render recipe; Railway is the current deployment target.
