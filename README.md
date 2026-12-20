# House wheel renderer

Server-side video renderer adapted from the supplied Claude wheel, using cached materials and a native CPU compositor. It accepts 1–50 ordered labels and the bot's saved zero-based `winnerIndex`, then renders that result. It never draws a winner or changes the game rules. The intended delivery is an MP4 uploaded directly into the existing Telegram group; players receive no website or renderer link. The renderer receives no Telegram token, member IDs, game odds, payment details or private bot source.

## Fast Railway Free deployment verified — December 20, 2026

The fast CPU wheel is deployed and enabled in the bot. An actual signed eight-name
hosted test completed in **29.435 seconds**, producing a 7,146,031-byte
H.264/yuv420p MP4: 720×848, 30 fps, exactly 540 frames and 18 seconds, with AAC-LC mono 48 kHz audio.
The final frame visibly centers the saved Luna winner (index 3) under the pointer.
The verified engine fingerprint is
`dae1f69517f3e095fc7b6dae29b801cef31ef158159c39b5e13f1b839ef5e1ea`.
The earlier browser-rendered version took over 18 minutes and is historical.

The current bot polls every three seconds and allows 35 seconds total for new title/audio
preparation (existing silent deliveries retain 25 seconds). An overdue or failed render falls back to the existing native GIF
using the same saved result. Cancellation and upload fences still apply.
These tests used synthetic names; no live Telegram game or preview message was sent.

The Railway workspace uses the ongoing Free plan rather than a time-limited trial. Deployment uses one project and its three allowed Free services, each limited to one replica, 1 vCPU and 512 MB RAM (512,000,000 bytes). No card, payment details, paid plan, paid worker, database or volume is used. Railway's [Free plan](https://docs.railway.com/pricing/free-plan) includes $5 of resource usage each month across these services. When that credit runs out, services stop until the next billing cycle; do not enable a billing upgrade to continue rendering.

One full video is rendered in three parallel segments:

| Service | Role | Absolute frames | Video interval |
| --- | --- | --- | --- |
| Parent | Coordinates both helpers and renders the first segment locally | 0–179 | 0–6 seconds |
| Helper 1 | Fixed segment renderer | 180–359 | 6–12 seconds |
| Helper 2 | Fixed segment renderer | 360–539 | 12–18 seconds |

Every frame uses its original absolute time, `frameIndex / 30`; a segment never restarts or rescales the wheel motion. The compositor uses baked wheel materials, a WebAssembly raster kernel, bundled Unicode fonts and stepped motion blur. It preserves the supplied pointer physics, 720×784 resolution, 30 fps and settled winner glow without launching Chromium for ordinary jobs. Each segment contains 180 frames and lasts six seconds. The parent validates the helper role, matching renderer version, dimensions, frame rate, duration and actual MP4 before joining the three segments with FFmpeg stream copy. The final output must validate as 540 H.264/yuv420p frames lasting 18 seconds. Splitting the work reduces elapsed rendering time without reducing those visual settings.

## Service settings and authentication

All three services build the standalone repository's automatically detected root `Dockerfile` and use its default `node server.mjs` command. Configure HTTP health check `/healthz` with a 300-second startup timeout. The server already listens on `0.0.0.0` using Railway's injected `PORT`; see [Dockerfile detection](https://docs.railway.com/builds/dockerfiles) and [health checks](https://docs.railway.com/deployments/healthchecks). Keep automatic deployments off while verifying the coordinated release.

| Service | Environment variable | Meaning |
| --- | --- | --- |
| Parent | `RENDER_PUBLIC_KEY` | Ed25519 verification public key for the bot/operator's signed requests |
| Parent | `RENDER_SEGMENT_ORIGINS` | JSON array of exactly two fixed HTTPS Railway origins, ordered Helper 1 then Helper 2 |
| Parent | `RENDER_INTERNAL_TOKEN` | Separate shared bearer credential used only for parent-to-helper requests |
| Helper 1 | `RENDER_SEGMENT_INDEX=1` | Restricts this service to frames 180–359 |
| Helper 2 | `RENDER_SEGMENT_INDEX=2` | Restricts this service to frames 360–539 |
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
The parent adds one AAC-LC mono 48 kHz track after the silent segments join,
copying the H.264 stream. Requests without the new fields remain silent and
compatible with existing clients. For sound, Telegram delivery uses an inline
video upload with streaming enabled. Telegram clients control muting.

Helpers use the same job routes with their bearer credential and fixed segment role. A client cannot submit an arbitrary frame range or fetch a page for players. Matching input and renderer version reuse the corresponding cached job; full videos and the two helper roles have distinct job identities.

Free services sleep after 5–10 minutes without outbound packets and wake on the next request. CPU activity alone does not prevent sleep. [Railway's serverless rules](https://docs.railway.com/deployments/serverless) count HTTP responses as outbound activity. While a job is queued or rendering, the bot genuinely polls the parent every three seconds, and the parent polls its helpers every second. Stop polling at a terminal status so the services can sleep when idle. Deployment health checks do not keep serverless services awake. A cold wake can return 502; bounded retry must preserve the same saved render input.

Jobs and video files are temporary and may disappear on sleep, restart or redeployment. The bot must retain the frozen roster and saved winner, resubmit identical input if a render job is lost, and preserve confirmed Telegram delivery IDs. Rendering and polling must happen before the Telegram upload-attempt fence; cancellation and frozen-result checks must run again after awaited remote work. A renderer failure must never choose another winner or trigger another payment.

The parent allows one active full-video job and two queued jobs. The backend retains a 30-minute cleanup deadline, but the live bot uses a 35-second total preparation budget for title/audio (25 seconds for existing silent deliveries) and falls back to its native wheel after that budget. Simultaneous jobs queue; they never change the saved winner or agreed terms. A cold wake or load can exceed the measured test time.

For an operator test, run `node client.mjs ORIGIN PRIVATE_KEY_FILE sample-job.json OUTPUT_MP4`. The client signs requests locally without printing the key. Before changing any deployment, verify the complete hosted video, saved winner, memory and latency and the private bot's guarded release. The December 19 deployment passed those checks on all three Free services with their actual 1-vCPU/512,000,000-byte limits and sleeping enabled.

## Local checks and earlier hosting attempt

Run `npm ci` and `npm test`. Build with `docker build -t house-wheel-renderer .`. The 17 fast CPU checks plus 25 focused backend checks cover authenticated jobs, cleanup, bounded queues/cache, 1–50-entry pointer alignment, absolute-time seeking, literal Unicode names, real WebGL frames and cancellation. Real FFmpeg stream-copy concatenation preserves all 540 decoded frames in order with continuous timestamps. A real late segment covering frames 537–539 also passed Chromium/FFmpeg encoding and MP4 probing at 720×784, 30 fps and 0.1 seconds. The full hosted proof above establishes the actual deployment result; the short local check alone does not.

Earlier Render Free setup required card verification despite the $0 option. Both dialogs were cancelled without payment details or paid resources. `render.yaml` remains the historical Render recipe; Railway is the current deployment target.
