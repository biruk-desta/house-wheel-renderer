# House wheel renderer

Server-side video renderer adapted from the supplied Claude WebGL wheel. It accepts 1–50 ordered labels and the bot's saved zero-based `winnerIndex`, then renders that result. It never draws a winner or changes the game rules. The intended delivery is an MP4 uploaded directly into the existing Telegram group; players receive no website or renderer link. The renderer receives no Telegram token, member IDs, game odds, payment details or private bot source.

## Railway Free deployment verified — December 19, 2026

The full signed hosted-video test passed. **Live bot use is currently disabled because the measured preparation time is too slow for games.** The private bot has returned to its fast native wheel while this renderer remains deployed on Free. Its exact deployed sources and flag-only configuration change were verified separately; no private bot source or credential is published here. No live Telegram game or preview group message was used for QA.

The eight-name hosted test took **18 minutes 30 seconds** end to end and produced a 15,377,823-byte H.264/yuv420p MP4: 720×784, 30 fps, exactly 540 frames and 18 seconds. The actual final frame visibly centers the saved Luna winner (index 3) under the pointer. Free rendering is slow, varies with load and roster, and concurrent games queue. The verified common engine fingerprint is `9f2438b88a44173dbfc66777b55676076081c702c408ffaf9800584fdd2e4aa2`.

The Railway workspace uses the ongoing Free plan rather than a time-limited trial. Deployment uses one project and its three allowed Free services, each limited to one replica, 1 vCPU and 512 MB RAM (512,000,000 bytes). No card, payment details, paid plan, paid worker, database or volume is used. Railway's [Free plan](https://docs.railway.com/pricing/free-plan) includes $5 of resource usage each month across these services. When that credit runs out, services stop until the next billing cycle; do not enable a billing upgrade to continue rendering.

One full video is rendered in three parallel segments:

| Service | Role | Absolute frames | Video interval |
| --- | --- | --- | --- |
| Parent | Coordinates both helpers and renders the first segment locally | 0–179 | 0–6 seconds |
| Helper 1 | Fixed segment renderer | 180–359 | 6–12 seconds |
| Helper 2 | Fixed segment renderer | 360–539 | 12–18 seconds |

Every frame uses its original absolute time, `frameIndex / 30`; a segment never restarts or rescales the wheel motion. This preserves the supplied shader, pointer physics, 720×784 resolution, 30 fps, 14 moving WebGL samples and settled winner glow. Each segment contains 180 frames and lasts six seconds. The parent validates the helper role, matching renderer version, dimensions, frame rate, duration and actual MP4 before joining the three segments with FFmpeg stream copy. The final output must validate as 540 H.264/yuv420p frames lasting 18 seconds. Splitting the work reduces elapsed rendering time without reducing those visual settings.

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

Leave `RENDER_SEGMENT_INDEX` and `RENDER_AUTH_TOKEN` unset on the parent. Leave `RENDER_PUBLIC_KEY`, `RENDER_SEGMENT_ORIGINS` and `RENDER_INTERNAL_TOKEN` unset on the helpers. The private Ed25519 signing key stays outside this repository and outside all three renderer services. No credential values belong in this README, source control, logs or player messages. Browser rendering is restricted to the bundled wheel page; helper requests are server-side calls to the two configured origins.

No `railway.json` is supplied: the current [Infrastructure as Code documentation](https://docs.railway.com/infrastructure-as-code) says new services cannot use that legacy format, which stops being read on January 1, 2027. These services use the manual settings above.

## Jobs, polling and delivery

The parent exposes:

- `GET /healthz`: health and renderer version, without request data.
- `POST /jobs`: submit `{entries:[{label:"Name"}],winnerIndex:0,roundNumber:1}` with an Ed25519 signature.
- `GET /jobs/:id`: authenticated asynchronous job status.
- `GET /jobs/:id/video`: authenticated download of the complete MP4.

Helpers use the same job routes with their bearer credential and fixed segment role. A client cannot submit an arbitrary frame range or fetch a page for players. Matching input and renderer version reuse the corresponding cached job; full videos and the two helper roles have distinct job identities.

Free services sleep after 5–10 minutes without outbound packets and wake on the next request. CPU activity alone does not prevent sleep. [Railway's serverless rules](https://docs.railway.com/deployments/serverless) count HTTP responses as outbound activity. While a job is queued or rendering, the bot must genuinely poll the parent every 15 seconds, and the parent polls its helpers every 15 seconds. Stop polling at a terminal status so the services can sleep when idle. Deployment health checks do not keep serverless services awake. A cold wake can return 502; bounded retry must preserve the same saved render input.

Jobs and video files are temporary and may disappear on sleep, restart or redeployment. The bot must retain the frozen roster and saved winner, resubmit identical input if a render job is lost, and preserve confirmed Telegram delivery IDs. Rendering and polling must happen before the Telegram upload-attempt fence; cancellation and frozen-result checks must run again after awaited remote work. A renderer failure must never choose another winner or trigger another payment.

The parent allows one active full-video job and two queued jobs. Each active render has a 30-minute limit; the prepared bot adapter has a finite 95-minute delivery window covering queued work and warmup. Free CPU rendering takes minutes, and simultaneous games wait in that queue. This window never changes the saved winner or agreed terms.

For an operator test, run `node client.mjs ORIGIN PRIVATE_KEY_FILE sample-job.json OUTPUT_MP4`. The client signs requests locally without printing the key. Before changing any deployment, verify the complete hosted video, saved winner, memory and latency and the private bot's guarded release. The December 19 deployment passed those checks on all three Free services with their actual 1-vCPU/512,000,000-byte limits and sleeping enabled.

## Local checks and earlier hosting attempt

Run `npm ci` and `npm test`. Build with `docker build -t house-wheel-renderer .`. The 25 focused backend checks cover authenticated jobs, cleanup, bounded queues/cache, 1–50-entry pointer alignment, absolute-time seeking, literal Unicode names, real WebGL frames and cancellation. Real FFmpeg stream-copy concatenation preserves all 540 decoded frames in order with continuous timestamps. A real late segment covering frames 537–539 also passed Chromium/FFmpeg encoding and MP4 probing at 720×784, 30 fps and 0.1 seconds. The full hosted proof above establishes the actual deployment result; the short local check alone does not.

Earlier Render Free setup required card verification despite the $0 option. Both dialogs were cancelled without payment details or paid resources. `render.yaml` remains the historical Render recipe; Railway is the current deployment target.
