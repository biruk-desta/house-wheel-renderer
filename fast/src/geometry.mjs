// Shared numbers. The wheel has radius 1 and angles run clockwise from the top, as in wheel-upgrade.html.
export const TAU = 2 * Math.PI;
export const WIDTH = 720, HEIGHT = 784, TITLE_HEIGHT = 64, FPS = 30, SECONDS = 18, FRAMES = FPS * SECONDS;
export const SCALE = WIDTH / 2.16;                       // pixels per wheel radius
export const PEG_RING = 0.916, PEG_R = 0.012;
export const PIVOT = 1.14, ARM = 0.234, ARM_WIDE = 0.045, ARM_TIP = 0.007;
export const FACE_IN = 0.232, FACE_OUT = 0.870;
export const MAX_ENTRIES = 50;

export const ease = u => { u = Math.max(0, Math.min(1, u)); return u * u * (3 - 2 * u); };
export const toX = px => (px - WIDTH / 2) / SCALE;
export const toY = py => (HEIGHT / 2 - py) / SCALE + 0.085;

// Always odd, so the middle of a slice rests between two pegs. 6 to 24 entries match the original (3 each).
export function pegsPerSlice(count) {
  if (count > 24) return 1;
  const n = Math.max(3, Math.floor(24 / count));
  return n % 2 ? n : n - 1;
}

// The turn that puts the middle of a slice exactly under the pointer, and its inverse.
export const restingTurn = (slot, count) => -(slot + 0.5) * TAU / count;
export function slotUnderPointer(turn, count) {
  const a = ((-turn % TAU) + TAU) % TAU;
  return Math.floor(a / (TAU / count)) % count;
}
