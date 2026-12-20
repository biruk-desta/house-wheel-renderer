# House wheel renderer

Server-side video renderer adapted from the supplied Claude wheel, using cached materials and a native CPU compositor. It accepts 1–50 ordered labels and the bot's saved zero-based `winnerIndex`, then renders that result. It never draws a winner or changes the game rules. The intended delivery is an MP4 uploaded directly into the existing Telegram group; players receive no website or renderer link. The renderer receives no Telegram token, member IDs, game odds, payment details or private bot source.

## Single-service Free rendering — December 20, 2026

The live parent now renders all 540 frames locally using its existing signed,
authenticated full-render path. Removing only `RENDER_SEGMENT_ORIGINS` avoids two
helper cold starts, repeated setup, downloads and concatenation. No renderer
source or visual/audio settings changed. Existing helpers remain sleeping for
operator rollback; no paid resources or extra service were added.

Actual signed, uncached eight-name videos, using the bot's three-second polling:

| Measurement | Preparation through MP4 download |
| --- | ---: |
| Fresh parent process | 20.718 s |
| Warm parent process | 16.175 s |
| Confirmed sleep, no prewarming | 21.340 s |
| Subsequent real main-group bot delivery | 18.612 s |
| Previous three-service hosted test | 29.435 s |

All five synthetic outputs passed media probing and final-frame inspection, with
the saved Luna winner under the pointer. Their H.264 packet hashes are identical
across distinct uncached8-name rounds. Two simultaneous jobs (8 and50 mixed-script
names) also passed, finishing in21.647 and40.041 seconds including queue time. Quality remains 720×848 with title (720×784
without),30 fps,540 frames,18 seconds,H.264/yuv420p,CRF20/superfast, and AAC-LC
mono48kHz sound when requested. Engine fingerprint:
`dae1f69517f3e095fc7b6dae29b801cef31ef158159c39b5e13f1b839ef5e1ea`.

The Railway workspace remains on ongoing Free, with no card/billing details,
paid plan, volume or database. Each existing service is capped at one CPU,
512,000,000 bytes RAM and one replica, with sleep enabled. Free monthly usage
limits still apply. Players receive inline Telegram video, without renderer links.
No live test game, payment or preview group message was created for QA.

The earlier three-service design is still supported when the parent is configured
with both helper origins and its separate internal bearer token. Every segment
uses its original absolute time, preserving the wheel frames and saved winner.
The simpler standalone path currently has lower hosted preparation latency.

## Service settings and authentication

All three services build the standalone repository's automatically detected root `Dockerfile` and use its default `node server.mjs` command. Configure HTTP health check `/healthz` with a 300-second startup timeout. The server already listens on `0.0.0.0` using Railway's injected `PORT`; see [Dockerfile detection](https://docs.railway.com/builds/dockerfiles) and [health checks](https://docs.railway.com/deployments/healthchecks). Keep automatic deployments off while verifying the coordinated release.

| Service | Environment variable | Meaning |
| --- | --- | --- |
| Parent | `RENDER_PUBLIC_KEY` | Ed25519 verification public key for the bot/operator's signed requests |
| Parent (parallel mode only) | `RENDER_SEGMENT_ORIGINS` | Omit for the current standalone mode; otherwise exactly two fixed HTTPS helper origins |
| Parent (parallel mode only) | `RENDER_INTERNAL_TOKEN` | Separate bearer credential for parent-to-helper requests; unused in standalone mode |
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

Free services sleep after 5–10 minutes without outbound packets and wake on the next request. CPU activity alone does not prevent sleep. [Railway's serverless rules](https://docs.railway.com/deployments/serverless) count HTTP responses as outbound activity. While a job is queued or rendering, the bot genuinely polls the parent every three seconds. In parallel mode only, the parent polls its helpers every second. Stop polling at a terminal status so the services can sleep when idle. Deployment health checks do not keep serverless services awake. A cold wake can return 502; bounded retry must preserve the same saved render input.

Jobs and video files are temporary and may disappear on sleep, restart or redeployment. The bot must retain the frozen roster and saved winner, resubmit identical input if a render job is lost, and preserve confirmed Telegram delivery IDs. Rendering and polling must happen before the Telegram upload-attempt fence; cancellation and frozen-result checks must run again after awaited remote work. A renderer failure must never choose another winner or trigger another payment.

The parent allows one active full-video job and two queued jobs in either mode. The backend retains a 30-minute cleanup deadline, but the live bot gives title/audio deliveries a 60-second preparation window, one final ready check and a 70-second hard bound (25 seconds for existing plain deliveries) and falls back to its native wheel after that budget. Simultaneous jobs queue; they never change the saved winner or agreed terms. A cold wake or load can exceed the measured test time.

For an operator test, run `node client.mjs ORIGIN PRIVATE_KEY_FILE sample-job.json OUTPUT_MP4`. The client signs requests locally without printing the key. Before changing any deployment, verify the complete hosted video, saved winner, memory and latency and the private bot's guarded release. The December 19 deployment passed those checks on all three Free services with their actual 1-vCPU/512,000,000-byte limits and sleeping enabled.

## Local checks and earlier hosting attempt

Run `npm ci` and `npm test`. Build with `docker build -t house-wheel-renderer .`. The 17 fast CPU checks plus 25 focused backend checks cover authenticated jobs, cleanup, bounded queues/cache, 1–50-entry pointer alignment, absolute-time seeking, literal Unicode names, real WebGL frames and cancellation. Real FFmpeg stream-copy concatenation preserves all 540 decoded frames in order with continuous timestamps. A real late segment covering frames 537–539 also passed Chromium/FFmpeg encoding and MP4 probing at 720×784, 30 fps and 0.1 seconds. The full hosted proof above establishes the actual deployment result; the short local check alone does not.

Earlier Render Free setup required card verification despite the $0 option. Both dialogs were cancelled without payment details or paid resources. `render.yaml` remains the historical Render recipe; Railway is the current deployment target.
