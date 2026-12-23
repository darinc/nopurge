// Works out how much filament each layer needs, and in what order, straight from the mesh.
// It copies what Bambu Studio does closely enough to place colours, not to print from.

import type { CrossSection, ManifoldToplevel, SimplePolygon, Vec2 } from 'manifold-3d';
import { NopurgeError } from './errors.ts';
import { bounds, type Mesh } from './mesh.ts';

export type PrintSettings = {
  layerHeight: number;
  firstLayerHeight: number;
  outerWidth: number;
  innerWidth: number;
  walls: number;
  topLayers: number;
  bottomLayers: number;
  infill: number; // 0 to 1
  minSparseArea: number; // mm²; smaller patches of infill are printed solid
  elephantFoot: number;
  filamentDiameter: number;
  flow: number;
};

export type Estimate = {
  /** Top of each layer, and mm of filament used before it starts. `starts` has one extra entry: the total. */
  tops: Float32Array;
  starts: Float64Array;
  /** Totals in mm of filament, for checking against Studio. */
  walls: number;
  solid: number;
  sparse: number;
  /** Outer walls, 8 floats per segment: ax, ay, bx, by, bottom z, top z, filament used at a and at b. */
  wallSegments: Float32Array;
  /** Flat areas facing up or down, 5 floats per triangle corner: x, y, z, filament used, +1 up or -1 down. */
  flats: Float32Array;
};

/** A part of the model. Negative parts cut holes in the others. */
export type Part = Mesh & { negative?: boolean };

export async function loadManifold(options?: object): Promise<ManifoldToplevel> {
  const { default: Module } = await import('manifold-3d');
  const wasm = await (Module as (o?: object) => Promise<ManifoldToplevel>)(options);
  wasm.setup();
  return wasm;
}

/** Cross-sections of one mesh at each height, as closed loops with the solid on the left. */
export function sliceMesh({ verts, tris }: Mesh, heights: ArrayLike<number>): SimplePolygon[][] {
  const layers = heights.length, count = tris.length / 3;
  // A vertex exactly on the cutting plane counts as above it, so no triangle is ever "touched".
  const firstAtOrAbove = (z: number) => {
    let lo = 0, hi = layers;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (heights[mid] > z) hi = mid; else lo = mid + 1;
    }
    return lo; // first plane strictly above z
  };
  const vertexLayer = new Int32Array(verts.length / 3);
  for (let v = 0; v < vertexLayer.length; v++) vertexLayer[v] = firstAtOrAbove(verts[v * 3 + 2]);

  // The planes that cut a triangle are those above its lowest vertex and not above its highest.
  const perLayer = new Uint32Array(layers + 1);
  const range = (t: number) => {
    const a = vertexLayer[tris[t * 3]], b = vertexLayer[tris[t * 3 + 1]], c = vertexLayer[tris[t * 3 + 2]];
    return [Math.min(a, b, c), Math.max(a, b, c)];
  };
  for (let t = 0; t < count; t++) {
    const [lo, hi] = range(t);
    for (let l = lo; l < hi; l++) perLayer[l + 1]++;
  }
  for (let l = 0; l < layers; l++) perLayer[l + 1] += perLayer[l];
  const list = new Uint32Array(perLayer[layers]), fill = perLayer.slice();
  for (let t = 0; t < count; t++) {
    const [lo, hi] = range(t);
    for (let l = lo; l < hi; l++) list[fill[l]++] = t;
  }

  const n = verts.length / 3;
  const out: SimplePolygon[][] = [];
  for (let l = 0; l < layers; l++) {
    const z = heights[l];
    const from: number[] = [], to: number[] = [], points: Vec2[] = [], ends: Vec2[] = [];
    const edge = (a: number, b: number) => (a < b ? a * n + b : b * n + a);
    const cross = (a: number, b: number): Vec2 => {
      if (a > b) [a, b] = [b, a]; // same arithmetic from both sides, so neighbours agree exactly
      const za = verts[a * 3 + 2], t = (z - za) / (verts[b * 3 + 2] - za);
      return [verts[a * 3] + t * (verts[b * 3] - verts[a * 3]), verts[a * 3 + 1] + t * (verts[b * 3 + 1] - verts[a * 3 + 1])];
    };
    for (let k = perLayer[l]; k < perLayer[l + 1]; k++) {
      const t = list[k] * 3;
      let a = tris[t], b = tris[t + 1], c = tris[t + 2];
      const ua = verts[a * 3 + 2] >= z, ub = verts[b * 3 + 2] >= z, uc = verts[c * 3 + 2] >= z;
      // Turn the triangle so `a` is alone on its side of the plane.
      if (ub !== ua && ub !== uc) [a, b, c] = [b, c, a];
      else if (uc !== ua && uc !== ub) [a, b, c] = [c, a, b];
      const alone = verts[a * 3 + 2] >= z;
      const [p, q] = alone ? [b, c] : [c, b];
      from.push(edge(a, p)); to.push(edge(a, q)); points.push(cross(a, p)); ends.push(cross(a, q));
    }
    out.push(chain(from, to, points, ends));
  }
  return out;
}

/** Join segments end to end. Loops left open by holes in the mesh are closed with a straight line. */
function chain(from: number[], to: number[], points: Vec2[], ends: Vec2[]): SimplePolygon[] {
  const next = new Map<number, number[]>();
  from.forEach((key, i) => {
    const same = next.get(key);
    if (same) same.push(i); else next.set(key, [i]);
  });
  const reached = new Set(to), used = new Uint8Array(from.length), loops: SimplePolygon[] = [];
  const walk = (start: number) => {
    const loop: SimplePolygon = [];
    for (let i: number | undefined = start; i !== undefined; ) {
      used[i] = 1;
      loop.push(points[i]);
      const last: number = i, options = next.get(to[i]);
      i = undefined;
      while (options?.length) {
        const candidate = options.pop()!;
        if (!used[candidate]) { i = candidate; break; }
      }
      if (i === undefined && to[last] !== from[start]) loop.push(ends[last]); // ran into a hole
    }
    if (loop.length > 2) loops.push(loop);
  };
  for (let i = 0; i < from.length; i++) if (!used[i] && !reached.has(from[i])) walk(i);
  for (let i = 0; i < from.length; i++) if (!used[i]) walk(i);
  return loops;
}

const ROUNDING = 1 - Math.PI / 4;
/** Slicers model a line of plastic as a rectangle with rounded ends. */
const lineArea = (width: number, height: number) => width * height - height * height * ROUNDING;

function perimeter(polygons: SimplePolygon[]): number {
  let sum = 0;
  for (const p of polygons)
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) sum += Math.hypot(p[i][0] - p[j][0], p[i][1] - p[j][1]);
  return sum;
}

export function layerTops(height: number, s: PrintSettings): number[] {
  const tops = [s.firstLayerHeight];
  while (tops[tops.length - 1] + s.layerHeight / 2 < height)
    tops.push(Math.round((tops[tops.length - 1] + s.layerHeight) * 1e4) / 1e4);
  return tops;
}

export function estimate(wasm: ManifoldToplevel, parts: Part[], s: PrintSettings, progress?: (share: number) => void): Estimate {
  const { CrossSection } = wasm;
  const { min, max } = bounds(parts.filter((p) => !p.negative));
  const tops = layerTops(max[2] - min[2], s);
  if (tops.length > 5000) throw new NopurgeError(`This model would need ${tops.length} layers. Check that its size is in millimetres.`);
  const thick = tops.map((_, i) => (i ? s.layerHeight : s.firstLayerHeight));
  const heights = tops.map((z, i) => min[2] + z - thick[i] / 2);

  const cut = (some: Part[]) => {
    const slices = some.map((p) => sliceMesh(p, heights));
    return heights.map((_, i) => {
      const each = slices.map((sl) => CrossSection.nonZero(sl[i]));
      const all = each.length === 1 ? each[0] : CrossSection.union(each);
      if (each.length > 1) each.forEach((e) => e.delete());
      const simple = all.simplify(0.01);
      all.delete();
      return simple;
    });
  };
  const sections = cut(parts.filter((p) => !p.negative));
  const holes = parts.filter((p) => p.negative);
  if (holes.length)
    cut(holes).forEach((hole, i) => {
      const whole = sections[i];
      sections[i] = whole.subtract(hole);
      whole.delete(); hole.delete();
    });
  if (s.elephantFoot) {
    const first = sections[0];
    sections[0] = first.offset(-s.elephantFoot, 'Miter');
    first.delete();
  }
  // Studio leaves out a tip that is too thin for a line of plastic.
  while (sections.length > 1) {
    const last = sections[sections.length - 1], core = last.offset(-s.outerWidth / 3, 'Miter'), printable = !core.isEmpty();
    core.delete();
    if (printable) break;
    last.delete();
    sections.pop();
  }
  const n = sections.length;
  tops.length = n;
  progress?.(0.3);

  const filament = (Math.PI * (s.filamentDiameter / 2) ** 2) / s.flow; // mm³ of plastic per mm of filament
  const so = s.outerWidth - s.layerHeight * ROUNDING, si = s.innerWidth - s.layerHeight * ROUNDING;
  const band = s.walls > 1 ? s.outerWidth / 2 + (so + si) / 2 + si * (s.walls - 2) + si / 2 : s.walls ? s.outerWidth : 0;
  const insides = sections.map((c) => c.offset(-band, 'Miter'));

  const starts = new Float64Array(n + 1);
  const totals = { walls: 0, solid: 0, sparse: 0 };
  const wallSegments: number[] = [], flats: number[] = [];

  for (let i = 0; i < n; i++) {
    const t = thick[i], bottom = tops[i] - t, top = tops[i];

    // Sparse infill goes only where enough layers above and below are also inside the walls.
    let sparse: CrossSection = i >= s.bottomLayers && i + s.topLayers < n ? insides[i].offset(0) : new CrossSection([]);
    for (let j = i - s.bottomLayers; j <= i + s.topLayers && !sparse.isEmpty(); j++) {
      if (j === i) continue;
      const smaller = sparse.intersect(insides[j]);
      sparse.delete();
      sparse = smaller;
    }
    let sparseArea = 0;
    for (const patch of sparse.decompose()) {
      const area = patch.area();
      if (area >= s.minSparseArea) sparseArea += area;
      patch.delete();
    }
    sparse.delete();
    const insideArea = insides[i].area();
    const solidMm = ((insideArea - sparseArea) * t) / filament, sparseMm = (sparseArea * t * s.infill) / filament;

    // One island at a time, as Studio does: inner walls, outer wall, then infill.
    let used = starts[i];
    for (const island of sections[i].decompose()) {
      const outline = island.toPolygons();
      let centre = s.outerWidth / 2, outerMm = 0, innerMm = 0;
      for (let k = 0; k < s.walls; k++) {
        const loop = island.offset(-centre, 'Miter');
        const mm = (perimeter(loop.toPolygons()) * lineArea(k ? s.innerWidth : s.outerWidth, t)) / filament;
        if (k) innerMm += mm; else outerMm = mm;
        loop.delete();
        centre += k ? si : (so + si) / 2;
      }
      const inside = island.offset(-band, 'Miter');
      const fillMm = insideArea > 0 ? ((solidMm + sparseMm) * inside.area()) / insideArea : 0;
      inside.delete();

      used += innerMm;
      const length = perimeter(outline);
      let along = 0;
      for (const p of outline)
        for (let a = 0; a < p.length; a++) {
          const b = (a + 1) % p.length, step = Math.hypot(p[b][0] - p[a][0], p[b][1] - p[a][1]);
          wallSegments.push(p[a][0], p[a][1], p[b][0], p[b][1], bottom, top,
            used + (along / length) * outerMm, used + ((along + step) / length) * outerMm);
          along += step;
        }
      used += outerMm;
      for (const [other, z, facing] of [[sections[i + 1], top, 1], [sections[i - 1], bottom, -1]] as const)
        addFlat(wasm, flats, island, other, z, facing, used, fillMm);
      used += fillMm;
      totals.walls += innerMm + outerMm;
      island.delete();
    }
    totals.solid += solidMm;
    totals.sparse += sparseMm;
    starts[i + 1] = used;
    if (i % 8 === 0) progress?.(0.3 + (0.7 * i) / n);
  }
  for (const c of [...sections, ...insides]) c.delete();
  if (!(starts[n] > 0)) throw new NopurgeError('There is nothing to print in this model at this size.');
  return { tops: new Float32Array(tops), starts, ...totals, wallSegments: new Float32Array(wallSegments), flats: new Float32Array(flats) };
}

/** Add the part of `island` not covered by the next layer, coloured as infill sweeping across it. */
function addFlat(wasm: ManifoldToplevel, out: number[], island: CrossSection, cover: CrossSection | undefined,
  z: number, facing: number, used: number, fillMm: number) {
  const open = cover ? island.subtract(cover) : island;
  const polygons = open.toPolygons();
  if (polygons.length) {
    const corners = polygons.flat();
    const { min, max } = island.bounds();
    const from = min[0] + min[1], span = Math.max(max[0] + max[1] - from, 1e-6); // infill runs at 45°
    for (const tri of wasm.triangulate(polygons))
      for (const k of facing > 0 ? tri : [tri[0], tri[2], tri[1]]) {
        const [x, y] = corners[k];
        out.push(x, y, z, used + ((x + y - from) / span) * fillMm, facing);
      }
  }
  if (cover) open.delete();
}
