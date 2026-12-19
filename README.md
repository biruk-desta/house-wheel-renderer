# House wheel renderer

Server-side video renderer adapted from the supplied Claude WebGL wheel. This service generates an MP4 for a saved roster and winner. It never draws a winner or changes game rules. The Telegram bot uploads the resulting video directly into its group; players do not open this service.

`render.yaml` defines one **Free** Docker web service, with no database, paid worker, persistent disk, or payment configuration. Free instances sleep and have limited CPU and memory. Measure rendering latency before enabling this renderer for live games.

Deployment is currently blocked: the intended Render account requests card verification from both Blueprint creation and the manual web-service form, even with the **$0 Free** option selected. No payment details were entered and no hosted renderer is confirmed running. The live Telegram bot has not been connected to this service.

The API accepts 1–50 ordered labels and a saved zero-based `winnerIndex`. Render requests and video downloads require authentication. The deployment uses an Ed25519 verification public key; its private signing key stays outside this repository. No Telegram token, member IDs, game odds, billing details, or private bot source are included.

Endpoints:

- `GET /healthz`: service health, without request data.
- `POST /jobs`: submit `{entries:[{label:"Name"}],winnerIndex:0,roundNumber:1}`.
- `GET /jobs/:id`: check an asynchronous job.
- `GET /jobs/:id/video`: download the completed MP4.

For an operator test, run `node client.mjs ORIGIN PRIVATE_KEY_FILE sample-job.json OUTPUT_MP4`. The client signs each request locally and never prints the signing key. Retry the same input to reuse its cached job. Output is temporary on Render and may disappear when a Free instance restarts or sleeps; the bot must keep its saved game result and delivered Telegram file ID.

Run `npm ci` and `npm test` for the service checks. Build with `docker build -t house-wheel-renderer .`.

Validation: 18 checks cover authenticated HTTP, queue and process cleanup, cache identity, 1–50-entry pointer alignment, absolute-time determinism, hostile Unicode labels, and real WebGL frames for 1/8/50 entries. A Linux ARM64 software-WebGL sample under a 512 MB memory cap rendered 720×784 frames in approximately 3.7–4.4 seconds each with a one-CPU quota. This is a sample-frame benchmark, not a completed 540-frame video or a measurement of Render's 0.1-CPU Free host.
