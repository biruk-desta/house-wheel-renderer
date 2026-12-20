# Fast wheel renderer: handoff

Draws the `wheel-upgrade.html` wheel to a 720×784, 30 fps, H.264 MP4 on the CPU. No browser, WebGL or
screenshots. The caller supplies the winner; the code never picks one and uses no randomness.

The look is **Rose**: pink slices, rose copper, pearl pegs, a heart on the hub, a pink backdrop with sparkles and a berry title.
Motion, names, winner and sound are unchanged. The earlier dark look is commit `ececd81`.

An optional title band (720×848) and sound were added later: see `SOUND-HANDOFF.md`. This file describes the wheel itself.

## Use

```js
import { renderVideo } from './wheel-fast-renderer/render.mjs';

await renderVideo({
  entries: [{ label: 'Mira' }, { label: 'Nova' }],   // 1 to 50, clockwise
  winnerIndex: 1,                                     // required; missing or out of range throws
  roundNumber: 1,
  outputPath: '/tmp/clip.mp4',
  frameStart: 0, frameCount: 540,                     // frame n always shows the wheel at n / 30 s
  signal                                              // optional AbortSignal
});
```

- **Install:** `npm ci --omit=dev`. Needs Node 20+ and `ffmpeg` with libx264 on the PATH (or `FFMPEG_PATH`).
- **Segments:** a segment lasts `frameCount / 30` s and has exactly the pixels of those frames in a full render.
  Join them without re-encoding: `ffmpeg -f concat -safe 0 -i parts.txt -c copy -movflags +faststart clip.mp4`
- **Cancelling** kills ffmpeg, deletes the partial file and rejects with `signal.reason`. The output path only
  appears once the file is complete.
- **Run it in a child process or worker** on a server: setup blocks the event loop for 0.6 to 1.4 s, then each frame
  for about 20 ms.
- **Result:** `renderVideo` resolves with `winnerIndex`, `labels` (each original `label`, the drawn `text` and its size) and
  `diagnostics: { missingGlyphs: [{ entry, characters }], shortened: [entry] }`. Diagnostics never stop a render.
- Command line: `node render.mjs --job samples/eight-names.json --out clip.mp4 --start 0 --count 180`

## Names

- **Any saved name is accepted and returned unchanged**, in the same order, with the same `winnerIndex`. Only a blank or
  non-text label is refused. Do not change or screen the roster for this renderer.
- **Bundled fonts (all OFL, about 18.5 MB):** Nunito Sans, then Noto Sans (Latin, Greek, Cyrillic, Devanagari), Arabic,
  Emoji, Simplified Chinese (also covers Traditional characters and Japanese) and Korean.
- **Scripts that need shaping** (Arabic, Hebrew, Devanagari, Thai and others) are drawn as one whole string along the
  spoke. One such name switches the whole wheel to that layout, so the names match.
- **Missing characters** are listed in `diagnostics.missingGlyphs` and left to the machine's own fonts. Hebrew, Thai and
  Ethiopic are not bundled: without a system font they show as empty boxes. To cover one, add its font in `src/labels.mjs`.
- Invisible characters (joiners, variation selectors) are skipped only in that coverage check; they are still drawn from.
- **Emoji are ivory, not coloured.** Emoji written with the colour selector U+FE0F (❤️, 1️⃣) use the machine's colour emoji
  font if it has one, turned to light and dark ivory, so their shape can differ between machines. A few joined emoji,
  such as ❤️‍🔥 and 🏳️‍🌈, show as two symbols.
- Chinese, Japanese and Traditional names share one font, so some characters use the mainland Chinese form.

## Measured speed

Docker on an M2 Pro Mac (ARM Linux), limited to 1 CPU and 512 MB, Node 22, ffmpeg 5.1. Other apps were running.

| Job | Time |
|---|---|
| 540 frames, 8 entries | 11.2 to 13.1 s |
| 540 frames, 8 entries, Arabic, CJK and emoji names | 11.1 to 11.6 s |
| 540 frames, 50 entries | 14.0 to 15.1 s |
| 540 frames, 50 entries, Arabic, CJK and emoji names | 12.8 s |
| 540 frames, 1 entry | 10.7 s |
| 180 frames, 8 entries, any third | 4.5 to 4.8 s |
| 180 frames, 8 entries, Arabic, CJK and emoji names, last third | 4.2 to 4.8 s |
| 180 frames, 50 entries, last third | 5.8 to 6.3 s |
| Three 180-frame segments at once, 1 CPU each, container start included | 6.3 to 6.7 s |

Peak memory was 390 MiB, with every font loaded. A full clip did **not** get under 10 s. The free host and x86 were not tested; expect
a slower CPU to take longer. Repeat with `node bench.mjs [entries] [runs] [frameStart] [frameCount] [world]`.

## Tests

`npm test`: all 17 pass on macOS and on Linux. Both draw identical pixels, except emoji written with U+FE0F (see Names).

- Every winner on every wheel from 1 to 50 entries rests under the pointer.
- Arabic, CJK and emoji names keep their text and order, use real glyphs, and unknown ones are reported without failing.
- In finished MP4s with 1, 8 and 50 entries, one of them with mixed scripts, the name read from the last frame is the winner, within 0.05° of centre.
- Segments match the full render, and three joined segments give 540 evenly timed frames in 18 s.
- Cancelling, bad input and colour accuracy.

Checked separately: rotation and pointer motion match the original code to rounding error (6 to 8 entries).

## Differences from the original

- **Ending:** the last frame is at 17.967 s, within 0.001° of the exact resting angle. The winner's glow runs in the
  last 0.35 s; the original starts it after the 18 s stop.
- **Pegs:** 6 to 24 entries keep three per slice. Smaller wheels get more and larger ones get one per slice. Above 26
  pegs the pointer slips off sooner, otherwise it would stop leaning towards the next slice.
- **Labels:** Nunito Sans Bold replaces Avenir Next, which cannot be bundled. Crowded wheels or long names switch to
  text along the spoke; names that still do not fit end in "…".
- **Lighting:** baked once, so divider highlights, the fine inset line, peg shadows and pointer positions are close
  approximations.
- **Motion blur:** uses stepped strengths, and fast labels look slightly sharper than the original.
- Against 12 frames from the original shader, the average difference was 3 to 5 levels out of 255, mostly at the
  edges of letters and dividers.

## For the integrator

- **`roundNumber` is only saved as the file's title tag ("Round 1").** The original design has no place for it, so it
  is not drawn.
- **Silent unless asked.** `audio: true` or `muxWheelSound()` adds sound made from this wheel's own motion.
- Playback was checked through still frames, not watched in full.

## Adapter fast mode (optional)

Set `WHEEL_RENDER_FAST=true` as well as `WHEEL_RENDER_ENABLED=true` in `integration/wheel-remote-renderer.js`:

- Polls every 3 s, backs off at most 5 s, and allows 25 s in total from the record's `createdAt`. Requests and downloads
  still running at that point are aborted.
- After 25 s it returns `this.wheelAnimation(input)` with the same saved input and makes no more remote requests. Older
  records from normal mode fall back at once.
- The fallback runs when the host calls again, so the host must honour the deferral time (never later than the 25 s mark).
- It also falls back at once, without waiting for the 25 s, when the renderer reports a failed job, refuses the job, or
  returns an unusable reply or video. The job stays marked as failed, and normal mode still reports it as an error.
- Bad input, changed saved state, configuration, authorization (401, 403), redirect and clock errors are still thrown.
- The stored record and its 95-minute limit are unchanged, and any value other than `true` keeps the old behaviour.

Tests: `node --test integration/wheel-remote-renderer.test.mjs` (84 pass, including the 48 that were already there). They
use a simulated renderer; the real service was not called.

## Files

`render.mjs` API and CLI · `src/motion.mjs` physics · `src/compose.mjs` frame assembly · `src/face.mjs`, `src/labels.mjs`
slices and names · `src/kernel.wasm` pixel loops (source in `assembly/`, rebuild with `npm run kernel`) ·
`assets/` fonts with licences and baked layers (rebuild with `npm run bake`) · `samples/eight-names.mp4` sample, Jade wins ·
`integration/` remote adapter and its tests
