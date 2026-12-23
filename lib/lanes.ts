// Lane geometry for Lane Assist, analysed on the CPU from a small gradient
// strip the GPU renders each frame (see LANE_FS in engine.ts).
//
// The strip covers the road band of the frame: 96 cells across, 24 rows from
// a third of the way down to the bottom. Buffer row 0 is the farthest row of
// that band, row 23 the nearest. Each cell carries the signed horizontal
// luminance gradient (gx) and edge strength (e). A lane line seen by a
// forward camera is a bright stripe on dark road: its left border has
// gx > 0, its right border gx < 0.

export const LANE_W = 96;
export const LANE_H = 24;

export interface LaneState {
  quality: number;   // 0..1, how clearly two lane edges were seen
  offset: number;    // lane centre vs frame centre at the near edge, in half lane widths
  angle: number;     // lane direction vs straight ahead, -1 left .. 1 right
  level: 0 | 1 | 2;  // 0 fine, 1 soft warning, 2 firm warning
  side: 'left' | 'right' | null; // side the car is drifting toward
}

const EDGE_MIN = 0.06;   // an edge must be at least this strong to count
const MIN_PAIRS = 0.22;  // fraction of rows that must show both lines
const SOFT = 0.5;        // lane centre this far off centre: soft warning
const FIRM = 0.78;       // this far: firm warning

interface RowHit { rn: number; c: number; w: number; weight: number }

export function analyseLanes(gx: ArrayLike<number>, e: ArrayLike<number>): LaneState {
  const hits: RowHit[] = [];
  let weightSum = 0;
  for (let r = 0; r < LANE_H; r++) {
    const row = r * LANE_W;
    let xl = -1, el = 0, xr = -1, er = 0;
    for (let x = 1; x < LANE_W / 2 - 1; x++) {
      const s = e[row + x];
      if (s > el) { el = s; xl = x; }
    }
    for (let x = LANE_W / 2 + 1; x < LANE_W - 1; x++) {
      const s = e[row + x];
      if (s > er) { er = s; xr = x; }
    }
    if (el < EDGE_MIN || er < EDGE_MIN) continue;
    const w = xr - xl;
    if (w < LANE_W * 0.22 || w > LANE_W * 0.92) continue;
    const c = (xl + xr) / 2;
    const weight = (el + er) / 2;
    hits.push({ rn: r / (LANE_H - 1), c, w, weight });
    weightSum += weight;
  }

  const n = hits.length;
  const frac = n / LANE_H;
  if (n < 4 || frac < MIN_PAIRS) {
    return { quality: 0, offset: 0, angle: 0, level: 0, side: null };
  }

  // weighted least squares for the lane centre line c(r) = a + b*rn
  let sw = 0, sr = 0, sc = 0, srr = 0, src = 0;
  for (const h of hits) {
    sw += h.weight; sr += h.weight * h.rn; sc += h.weight * h.c;
    srr += h.weight * h.rn * h.rn; src += h.weight * h.rn * h.c;
  }
  const den = sw * srr - sr * sr;
  const b = Math.abs(den) < 1e-6 ? 0 : (sw * src - sr * sc) / den;
  const a = (sc - b * sr) / sw;

  // lane width near the camera: mean width of the nearest third of the rows
  const near = hits.slice().sort((p, q) => q.rn - p.rn).slice(0, Math.max(1, Math.round(n / 3)));
  const wNear = near.reduce((s, h) => s + h.w, 0) / near.length;

  const cNear = a + b;   // lane centre at the near edge
  const cFar = a;        // lane centre at the far edge
  const half = Math.max(wNear / 2, 4);
  const offset = Math.max(-1.2, Math.min(1.2, (cNear - LANE_W / 2) / half));
  const angle = Math.max(-1, Math.min(1, ((cNear - cFar) / half) * 0.5));

  const meanW = weightSum / n;
  const quality = Math.min(1, frac / 0.6) * Math.min(1, meanW / 0.18);

  const d = Math.abs(offset);
  let level: 0 | 1 | 2 = 0;
  if (quality >= 0.3) {
    if (d >= FIRM) level = 2;
    else if (d >= SOFT) level = 1;
    else if (d >= 0.3 && Math.abs(angle) >= 0.55) level = 1;
  }
  const side: 'left' | 'right' | null = level === 0 ? null : offset > 0 ? 'left' : 'right';
  return { quality, offset, angle, level, side };
}
