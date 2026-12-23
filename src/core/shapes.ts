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

/** A lobed vase that twists as it rises. */
export function vase(): Mesh {
  const height = 70, wall = 2.4, floor = 1.6, steps = 100;
  const radius = (z: number) => 17 + 7 * Math.sin((z / height) * Math.PI * 1.35 + 0.35);
  const outline: [number, number][] = [[0, 0]];
  for (let i = 0; i <= steps; i++) outline.push([radius((i / steps) * height), (i / steps) * height]);
  for (let i = steps; i >= 0; i--) {
    const z = floor + (i / steps) * (height - floor);
    outline.push([radius(z) - wall, z]);
  }
  outline.push([0, floor]);
  return solid(sweep(outline, 240, (r, z, angle) => {
    const lobe = r ? 1.5 * Math.cos(7 * (angle - (z / height) * 1.4)) : 0;
    return [(r + lobe) * Math.cos(angle), (r + lobe) * Math.sin(angle), z];
  }));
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

export const SAMPLES = { vase, dome, creature };
