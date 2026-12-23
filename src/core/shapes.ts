// Sample models, made from formulas so that nopurge owns them.

import { weld, type Mesh } from './mesh.ts';

type Point = [number, number, number];

/**
 * Sweep a closed outline (radius, height) around the z axis. The outline starts and ends on the
 * axis and runs outside first. `shape` may move each point.
 */
function sweep(outline: [number, number][], segments: number, shape: (r: number, z: number, angle: number, i: number) => Point): Point[] {
  const out: Point[] = [];
  const at = (i: number, s: number) => shape(outline[i][0], outline[i][1], ((s % segments) / segments) * 2 * Math.PI, i);
  for (let i = 0; i + 1 < outline.length; i++)
    for (let s = 0; s < segments; s++) {
      const a = at(i, s), b = at(i, s + 1), c = at(i + 1, s + 1), d = at(i + 1, s);
      if (outline[i][0] > 0) out.push(a, b, c);
      if (outline[i + 1][0] > 0) out.push(a, c, d);
    }
  return out;
}

const solid = (points: Point[]): Mesh => weld(new Float32Array(points.flat()));

type Feather = { x: number; y: number; angle: number; length: number; width: number; root: number; tip: number };

/**
 * A feather lying almost flat, solid down to the plate so it prints without supports. It slopes
 * gently from `root` to `tip` height, and its shaft and barbs are shallow ridges. The slope
 * spreads each thin layer into a wide stripe, and the ridges make the stripes wavy.
 */
function feather({ x, y, angle, length, width, root, tip }: Feather): Point[] {
  const along = Math.max(24, Math.round(length * 2.2)), across = 20;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const top: Point[][] = [], under: Point[][] = [];
  for (let i = 0; i <= along; i++) {
    const s = 0.5 - 0.5 * Math.cos((i / along) * Math.PI); // finer steps at the two ends
    const half = (width / 2) * Math.sin(Math.PI * s ** 0.72) ** 0.62;
    top.push([]); under.push([]);
    for (let j = 0; j <= across; j++) {
      const t = (j / across) * 2 - 1, u = s * length, v = t * half;
      const crown = 1 - t * t, drop = Math.max(0, (s - 0.8) / 0.2) ** 2;
      const barbs = 0.12 * Math.sin((u - Math.abs(v) * 1.1) * 2.1) * crown;
      const shaft = 0.35 * Math.exp(-((v / 0.7) ** 2)) * (1 - s);
      const z = root + (tip - root) * s + 0.6 * crown * Math.min(1, half / 2) + barbs + shaft - 0.5 * drop;
      const px = x + u * cos - v * sin, py = y + u * sin + v * cos;
      top[i].push([px, py, Math.max(z, 0.4)]);
      under[i].push([px, py, 0]);
    }
  }
  const out: Point[] = [];
  const quad = (a: Point, b: Point, c: Point, d: Point) => out.push(a, b, c, a, c, d);
  for (let i = 0; i < along; i++) {
    for (let j = 0; j < across; j++) {
      quad(top[i][j], top[i + 1][j], top[i + 1][j + 1], top[i][j + 1]);
      quad(under[i][j], under[i][j + 1], under[i + 1][j + 1], under[i + 1][j]);
    }
    quad(under[i][0], under[i + 1][0], top[i + 1][0], top[i][0]);
    quad(under[i + 1][across], under[i][across], top[i][across], top[i + 1][across]);
  }
  for (let j = 0; j < across; j++) {
    quad(under[0][j + 1], under[0][j], top[0][j], top[0][j + 1]);
    quad(under[along][j], under[along][j + 1], top[along][j + 1], top[along][j]);
  }
  return out;
}

/** A bird seen from above with its wings spread: rows of overlapping feathers, highest at the shoulders. */
export function bird(): Mesh {
  const DOWN = -Math.PI / 2; // towards the tail
  const feathers: Feather[] = [];
  const row = (count: number, make: (f: number, i: number) => Feather) => {
    for (let i = 0; i < count; i++) feathers.push(make(count > 1 ? i / (count - 1) : 0.5, i));
  };
  row(5, (f) => ({ x: (f - 0.5) * 5, y: -8, angle: DOWN + (f - 0.5) * 0.95, length: 36 - 14 * Math.abs(f - 0.5), width: 8.5,
    root: 7.4 - 2 * Math.abs(f - 0.5), tip: 1.5 - Math.abs(f - 0.5) }));
  for (const side of [1, -1]) {
    // f runs from the shoulder to the wing tip. Feathers sweep back near the body and out at the tip.
    // Each row starts higher than the one under it and slopes less than the wing does, so its tips stand proud.
    const wing = (count: number, reach: number, length: number, width: number, root: number, tip: number) => row(count, (f) => {
      const swing = 0.12 + 1.02 * f ** 1.25, flatten = 1 - 0.3 * f;
      return { x: side * (6 + reach * f), y: 9 + 7 * Math.sin(f * 2.2) - (1 - f), angle: DOWN + side * swing,
        length: length * (0.78 + 0.4 * f - 0.12 * f * f), width, root: root * flatten, tip: tip * flatten };
    });
    wing(9, 25, 26, 6.6, 7.4, 1.1);
    wing(8, 24, 16, 6, 9, 4.6);
    wing(7, 22, 9, 5.2, 10.4, 7.6);
  }
  for (let r = 0; r < 6; r++)
    row(r % 2 ? 4 : 3, (f) => {
      const side = Math.abs(f - 0.5) * 3;
      return { x: (f - 0.5) * (r % 2 ? 12 : 9), y: -5 + r * 4.6, angle: DOWN + (f - 0.5) * 0.5, length: 13, width: 6.2, root: 7.6 + r * 1.15 - side, tip: 5 + r * 1.15 - side };
    });

  /** The top half of an egg, standing on the plate. */
  const mound = (cx: number, cy: number, rx: number, ry: number, height: number, base = 0): Point[] => {
    const outline: [number, number][] = [[0, 0]];
    for (let i = 0; i <= 28; i++) outline.push([i === 28 ? 0 : Math.cos((i / 28) * (Math.PI / 2)), Math.sin((i / 28) * (Math.PI / 2))]);
    return sweep(outline, 72, (r, z, a) => [cx + rx * r * Math.cos(a), cy + ry * r * Math.sin(a), base + height * z]);
  };
  return solid([
    ...feathers.map(feather),
    mound(0, 4, 8, 18, 7), mound(0, 23.5, 8.4, 9.6, 14.5),
    mound(0, 33, 2.8, 6.5, 8), mound(5.6, 27.2, 1.9, 1.9, 11), mound(-5.6, 27.2, 1.9, 1.9, 11),
  ].flat());
}

/** A wide dome, whose shallow top shows a lot of flat steps. */
export function dome(): Mesh {
  const outline: [number, number][] = [[0, 0]];
  for (let i = 0; i <= 60; i++) outline.push([32 * Math.cos((i / 60) * (Math.PI / 2)), 18 * Math.sin((i / 60) * (Math.PI / 2))]);
  outline[outline.length - 1][0] = 0;
  return solid(sweep(outline, 180, (r, z, a) => [r * Math.cos(a), r * Math.sin(a), z]));
}

/** A little creature on four thin legs: many overlapping pieces, and layers with separate islands. */
export function creature(): Mesh {
  const ball = (cx: number, cy: number, cz: number, rx: number, ry: number, rz: number): Point[] => {
    const outline: [number, number][] = [];
    for (let i = 0; i <= 32; i++) outline.push([i % 32 ? Math.sin((i / 32) * Math.PI) : 0, -Math.cos((i / 32) * Math.PI)]);
    return sweep(outline, 64, (r, z, a) => [cx + rx * r * Math.cos(a), cy + ry * r * Math.sin(a), cz + rz * z]);
  };
  const leg = (x: number, y: number): Point[] =>
    sweep([[0, 0], [3.4, 0], [2.6, 3], [2.4, 14], [0, 14]], 48, (r, z, a) => [x + r * Math.cos(a), y + r * Math.sin(a), z]);
  const spikes = Array.from({ length: 6 }, (_, i): Point[] => {
    const x = -13 + i * 5, base = 24 - (i - 2.5) ** 2 * 0.5;
    return sweep([[0, 0], [3, 0], [0, 9]], 24, (r, z, a) => [x + r * Math.cos(a), r * Math.sin(a) * 0.5, base + z]);
  });
  return solid([
    ball(0, 0, 18, 20, 12, 10), ball(21, 0, 24, 9, 8, 8), ball(28, 0, 22, 5, 4.5, 4),
    leg(-11, -7), leg(-11, 7), leg(11, -7), leg(11, 7), ...spikes,
  ].flat());
}

export const SAMPLES = { bird, creature, dome };
