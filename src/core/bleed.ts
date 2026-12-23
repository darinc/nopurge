// How colours blend when a 0.4 mm nozzle changes filament without purging.

/**
 * Fitted to one calibration print on a Bambu Lab X1 Carbon, using two colour pairs. After a
 * change, nothing is visible for `delay` mm of filament; then most of the old colour clears
 * quickly (`fast`) and a small share (`tailShare`) lingers (`tail`).
 */
export const X1C = { delay: 24.3, fast: 8.5, tailShare: 0.041, tail: 49 };

/** Beyond this many mm the previous colour is gone (under 0.1% left). */
const FORGOTTEN = 250;

export type Swap = { layer: number; colour: number };
/** From `used` mm of filament onwards, the printer feeds `colour`. */
export type Feed = { used: number; colour: number };

/** How far a colour gets, from 0 to 1, before it counts as arrived. Lower values turn muddy. */
const ARRIVED = 0.9;

/**
 * Let each colour arrive, keep it for `linger` more layers, then change to the next. Thin layers
 * use little filament, so colours take more of them to arrive, and light colours take longest.
 */
export function planSwaps(starts: ArrayLike<number>, order: number[], hexes: string[], linger: number): Swap[] {
  const layers = starts.length - 1, swaps: Swap[] = [], absorb = hexes.map(absorption);
  const feed: Feed[] = [{ used: 0, colour: order[0] }];
  const looks = (used: number) => lab(mixAt(feed, feed.length - 1, used, absorb).map(reflectance));
  const distance = (a: number[], b: number[]) => Math.hypot(...a.map((v, i) => v - b[i]));
  let before = looks(0);
  for (let layer = 1; layer < layers; layer++) {
    // A change here only shows `delay` mm later, so the current colour still gets that far.
    const target = lab(absorb[feed.at(-1)!.colour].map(reflectance));
    if (distance(looks(starts[layer] + X1C.delay), target) > (1 - ARRIVED) * distance(before, target)) continue;
    layer += linger;
    if (layer >= layers || starts[layers] - starts[layer] < X1C.delay + X1C.fast) break; // the next colour would barely show
    before = looks(starts[layer] + X1C.delay);
    const colour = order[(swaps.length + 1) % order.length];
    swaps.push({ layer, colour });
    feed.push({ used: starts[layer], colour });
  }
  return swaps;
}

/**
 * The shortest repeating order of colours that uses every blend, given as [from, to], and no
 * others. Blends that can't be part of one loop are left out, keeping the largest loop. Returns
 * an empty order if nothing leads back to where it started.
 */
export function loopThrough(blends: [number, number][]): number[] {
  const reach = (from: number, along: [number, number][]) => {
    const seen = new Set([from]);
    for (const at of seen) for (const [a, b] of along) if (a === at) seen.add(b); // a Set also visits what is added on the way
    return seen;
  };
  const repeatable = blends.filter(([from, to]) => reach(to, blends).has(from));
  let loop: [number, number][] = [];
  for (const [start] of repeatable) {
    const colours = reach(start, repeatable), found = repeatable.filter(([from]) => colours.has(from));
    if (found.length > loop.length) loop = found;
  }
  if (!loop.length) return [];

  // Breadth first over (colour, blends used so far), so the first full round trip is the shortest.
  const start = Math.min(...loop.map(([from]) => from)), all = 2 ** loop.length - 1;
  const steps = [{ at: start, used: 0, previous: -1 }], seen = new Set<string>();
  for (let i = 0; ; i++) {
    const { at, used } = steps[i];
    if (at === start && used === all) {
      const order: number[] = [];
      for (let s = steps[i].previous; s >= 0; s = steps[s].previous) order.unshift(steps[s].at);
      return order;
    }
    loop.forEach(([from, to], b) => {
      const next = used | (1 << b), key = `${to} ${next}`;
      if (from !== at || seen.has(key)) return;
      seen.add(key);
      steps.push({ at: to, used: next, previous: i });
    });
  }
}

/** `starts[i]` is the filament used before layer i, in mm. */
export function feeds(order: number[], swaps: Swap[], starts: ArrayLike<number>): Feed[] {
  return [{ used: 0, colour: order[0] }, ...swaps.map((s) => ({ used: starts[s.layer], colour: s.colour }))];
}

/** Typical mm of filament between colour changes. */
export function typicalBand(feed: Feed[], total: number): number {
  const lengths = feed.map((f, i) => (feed[i + 1]?.used ?? total) - f.used).sort((a, b) => a - b);
  const mid = lengths.length >> 1;
  return lengths.length % 2 ? lengths[mid] : (lengths[mid - 1] + lengths[mid]) / 2;
}

export function oldColourLeft(mm: number, m = X1C): number {
  const u = Math.max(mm - m.delay, 0);
  return (1 - m.tailShare) * Math.exp(-u / m.fast) + m.tailShare * Math.exp(-u / m.tail);
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/**
 * Kubelka-Munk absorption of a colour. Pigments mix by absorption, not by averaging RGB: a
 * trace of black darkens white far more than a trace of white lightens black.
 */
function absorption(hex: string): number[] {
  return [1, 3, 5].map((i) => {
    const r = Math.min(Math.max(toLinear(parseInt(hex.slice(i, i + 2), 16) / 255), 0.025), 0.88);
    return (1 - r) ** 2 / (2 * r);
  });
}

const reflectance = (k: number) => 1 + k - Math.sqrt(k * k + 2 * k);

/** Linear RGB to CIE Lab (D65), where distance is roughly how different two colours look. */
function lab([r, g, b]: number[]): number[] {
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.9505), y = f(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.089);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/** Absorption of the plastic leaving the nozzle at `used` mm, while `feed[current]` is loaded. */
function mixAt(feed: Feed[], current: number, used: number, absorb: number[][]): number[] {
  // Walk back through earlier colours. `room` is the share not yet claimed by a newer one.
  const mix = [0, 0, 0];
  let room = 1;
  for (let i = current; i >= 0; i--) {
    const since = used - feed[i].used;
    const left = i === 0 || since > FORGOTTEN ? 0 : oldColourLeft(since);
    // arrived(i) = 1 - left(i); this colour's share is arrived(i) minus what newer colours took.
    const share = Math.max(0, 1 - left - (1 - room));
    const a = absorb[feed[i].colour];
    for (let c = 0; c < 3; c++) mix[c] += share * a[c];
    room -= share;
    if (room <= 1e-6) break;
  }
  return mix;
}

/**
 * Linear RGB of the plastic leaving the nozzle, sampled every `step` mm of filament from 0 to
 * `total`. Returns rgb triples.
 */
export function bleedColours(feed: Feed[], hexes: string[], total: number, step: number): Float32Array {
  const absorb = hexes.map(absorption);
  const samples = Math.ceil(total / step) + 2;
  const out = new Float32Array(samples * 3);
  let current = 0;
  for (let s = 0; s < samples; s++) {
    const used = s * step;
    while (current + 1 < feed.length && feed[current + 1].used <= used) current++;
    const mix = mixAt(feed, current, used, absorb);
    for (let c = 0; c < 3; c++) out[s * 3 + c] = reflectance(mix[c]);
  }
  return out;
}
