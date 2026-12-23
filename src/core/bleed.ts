// How colours blend when a 0.4 mm nozzle changes filament without purging.

/**
 * Fitted to one calibration print on a Bambu Lab X1 Carbon, using two colour pairs. After a
 * change, nothing is visible for `delay` mm of filament; then most of the old colour clears
 * quickly (`fast`) and a small share (`tailShare`) lingers (`tail`).
 */
export const X1C = { delay: 24.3, fast: 8.5, tailShare: 0.041, tail: 49 };

/** Below this many mm of filament per colour, bands never reach a clear colour. */
export const MUDDY_BELOW = 40;

/** Beyond this many mm the previous colour is gone (under 0.1% left). */
const FORGOTTEN = 250;

export type Swap = { layer: number; colour: number };
/** From `used` mm of filament onwards, the printer feeds `colour`. */
export type Feed = { used: number; colour: number };

/** Change colour every `every` layers, cycling through `order` after its first colour. */
export function planSwaps(layers: number, order: number[], every: number): Swap[] {
  const swaps: Swap[] = [];
  for (let layer = every; layer < layers; layer += every)
    swaps.push({ layer, colour: order[(swaps.length + 1) % order.length] });
  return swaps;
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
    for (let c = 0; c < 3; c++) out[s * 3 + c] = 1 + mix[c] - Math.sqrt(mix[c] * mix[c] + 2 * mix[c]);
  }
  return out;
}
