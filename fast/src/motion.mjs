// Rotation and sprung-pointer physics, ported unchanged from wheel-upgrade.html.
// The winner is an input. Nothing here is random.
import { TAU, SECONDS, FPS, FRAMES, PEG_RING, PEG_R, PIVOT, ARM, ARM_WIDE, ARM_TIP, ease, pegsPerSlice, restingTurn } from './geometry.mjs';

const RATE = 240;
const travel = [0], trim = [0];
const speed = t => {
  const left = SECONDS - t;
  return ease(t / 6.5) * 0.052 * left ** 1.5 * (1 + (left / 5.6) ** 2);
};
for (let i = 1; i <= SECONDS * RATE; i++) {
  const t = (i - 0.5) / RATE;
  travel.push(travel[i - 1] + speed(t) / RATE);
  trim.push(trim[i - 1] + (t > 3 && t < 11 ? Math.sin((t - 3) / 8 * Math.PI) ** 2 / 4 / RATE : 0));
}

export function plan(start, slot, count) {
  const end = restingTurn(slot, count);
  let extra = (end - start - travel[SECONDS * RATE]) % TAU;
  if (extra < -Math.PI) extra += TAU;
  if (extra >= Math.PI) extra -= TAU;
  return { slot, end, start: end - travel[SECONDS * RATE] - extra, extra, pegs: count * pegsPerSlice(count) };
}

export function turnAt(p, t) {
  if (t >= SECONDS) return p.end;
  const i = Math.floor(t * RATE), k = t * RATE - i;
  const read = list => list[i] + (list[i + 1] - list[i]) * k;
  const turn = p.start + read(travel) + p.extra * read(trim);
  // Near the end each peg visibly holds the wheel back, then lets it slip past.
  const drag = 0.5 * ease((7 - (SECONDS - t)) / 4);
  return turn + drag / p.pegs * Math.sin(p.pegs * (turn - p.end));
}

// On a crowded wheel the original reach would leave the arm leaning on a peg, pointing at the next slice.
// There the peg slips off the tip sooner, before the gap's middle. Up to 26 pegs nothing changes.
function reachFor(gap) {
  const a = 0.42 * gap;
  return Math.min(ARM + ARM_TIP + PEG_R, gap / 2 > 0.12 ? 1 : Math.hypot(PEG_RING * Math.sin(a), PIVOT - PEG_RING * Math.cos(a)));
}

function pegLimit(turn, gap, reach) {
  let limit = -1;
  const nearest = Math.round(-turn / gap);
  for (let k = nearest - 1; k <= nearest + 1; k++) {
    const a = k * gap + turn;
    const x = PEG_RING * Math.sin(a), y = PIVOT - PEG_RING * Math.cos(a), d = Math.hypot(x, y);
    if (d >= reach) continue;
    const half = ARM_WIDE + (ARM_TIP - ARM_WIDE) * Math.min(1, d / ARM) + PEG_R;
    const clear = d <= ARM ? Math.asin(half / d) : Math.acos(Math.min(1, (d * d + ARM * ARM - half * half) / (2 * d * ARM)));
    limit = Math.max(limit, Math.atan2(x, y) + clear);
  }
  return limit;
}

/**
 * One entry per video frame: { turn, step, arm, armBefore, glow }. Frame i always shows t = i / 30 s.
 * At the last frame (17.967 s) the wheel is within 0.001 degree of the exact resting turn.
 * The winner's glow fills the last `reveal` seconds, when the wheel has under 0.2 degree left to go.
 * All 540 entries are always worked out (a few ms), so any segment matches the same frames of a full render.
 */
export function timeline({ count, winnerIndex, startTurn = restingTurn(0, count), reveal = 0.35 }) {
  const p = plan(startTurn, winnerIndex, count), gap = TAU / p.pegs, reach = reachFor(gap), frames = [];
  let arm = 0, armSpeed = 0, ms = 0, shownTurn = p.start, shownArm = 0;
  for (let i = 0; i < FRAMES; i++) {
    const t = i / FPS;
    for (ms++; ms <= t * 1000 + 1e-6; ms++) {
      const before = arm, dt = 0.001;
      armSpeed += (-6400 * arm - 44 * armSpeed) * dt;
      arm += armSpeed * dt;
      const limit = pegLimit(turnAt(p, ms / 1000), gap, reach);
      if (arm < limit) { arm = limit; armSpeed = Math.max(armSpeed, Math.min(30, (limit - before) / dt)); }
      if (arm > 0.66) { arm = 0.66; armSpeed = -0.2 * Math.abs(armSpeed); }
    }
    ms--;
    const turn = turnAt(p, t);
    frames.push({ turn, step: Math.max(0, Math.min(0.4, turn - shownTurn)), arm, armBefore: shownArm,
      glow: ease((t - ((FRAMES - 1) / FPS - reveal)) / reveal) });
    shownTurn = turn; shownArm = arm;
  }
  return { plan: p, frames };
}

/**
 * The times, in seconds, at which each peg slips off the tip of the pointer: the moments the wheel ticks. It uses the
 * same motion and reach as timeline(), solved to a microsecond instead of being read off the 30 fps frames.
 */
export function pegReleases({ count, winnerIndex, startTurn = restingTurn(0, count) }) {
  const p = plan(startTurn, winnerIndex, count), gap = TAU / p.pegs, reach = reachFor(gap), times = [];
  const leave = Math.acos((PIVOT ** 2 + PEG_RING ** 2 - reach ** 2) / (2 * PIVOT * PEG_RING));       // angle past the top where a peg lets go
  const passed = t => Math.floor((turnAt(p, t) - leave) / gap);
  let done = passed(0);
  for (let ms = 1; ms <= SECONDS * 1000; ms++) for (const now = passed(ms / 1000); done < now; done++) {
    let from = (ms - 1) / 1000, to = ms / 1000;
    for (let i = 0; i < 10; i++) { const middle = (from + to) / 2; if (passed(middle) > done) to = middle; else from = middle; }
    times.push(to);
  }
  return times;
}
