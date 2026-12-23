import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { bleedColours, feeds, loopThrough, oldColourLeft, planSwaps, typicalBand } from '../src/core/bleed.ts';
import { estimate, loadManifold, sliceMesh, type PrintSettings } from '../src/core/estimate.ts';
import { bounds, readStl, weld, writeStl, type Mesh } from '../src/core/mesh.ts';
import { parseModel, projectFromStl, readProject, spoolsFor, withSpools, writeProject } from '../src/core/project.ts';
import { SAMPLES } from '../src/core/shapes.ts';

const wasm = await loadManifold();
const SETTINGS: PrintSettings = {
  layerHeight: 0.2, firstLayerHeight: 0.2, outerWidth: 0.42, innerWidth: 0.45, walls: 2, topLayers: 5, bottomLayers: 3,
  infill: 0.15, minSparseArea: 15, elephantFoot: 0, filamentDiameter: 1.75, flow: 1,
};

/** An axis-aligned box as 12 separate triangles. */
function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Mesh {
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const f = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7];
  return weld(new Float32Array(f.flatMap((i) => v[i])));
}
const area = (p: number[][]) => p.reduce((s, a, i) => { const b = p[(i + 1) % p.length]; return s + (a[0] * b[1] - b[0] * a[1]) / 2; }, 0);

test('each colour arrives, lingers, then makes way for the next', () => {
  // 100 layers of 30 mm, then 100 thin ones of 2 mm, like a tip.
  const starts = [0];
  for (let i = 0; i < 200; i++) starts.push(starts[i] + (i < 100 ? 30 : 2));
  const plan = (linger: number) => planSwaps(starts, [0, 1], ['#FFFFFF', '#000000'], linger);
  const lengths = (swaps: { layer: number }[]) => swaps.slice(1).map((s, i) => s.layer - swaps[i].layer);

  const swaps = plan(0), bands = lengths(swaps); // black first, then white
  assert.ok(swaps.every((s, i) => s.colour === (i + 1) % 2), 'colours alternate');
  assert.ok(bands[1] > bands[0], 'white after black needs longer than black after white');
  assert.ok(Math.max(...bands) > 5, 'bands get taller where layers are thin');
  assert.ok(lengths(plan(4)).every((l) => l >= 5));
  assert.ok(plan(4).length < swaps.length && plan(10).length < plan(4).length, 'more linger, fewer changes');
  assert.deepEqual(planSwaps([0, 5, 10, 15], [0, 1], ['#FFFFFF', '#000000'], 0), [], 'too small for a second colour');
});

test('every combination uses each blend, never an unticked one, in the shortest loop', () => {
  const every = (n: number) => Array.from({ length: n * n }, (_, i): [number, number] => [Math.floor(i / n), i % n]).filter(([a, b]) => a !== b);
  const steps = (order: number[]) => order.map((c, i) => `${c}${order[(i + 1) % order.length]}`);
  assert.deepEqual(loopThrough(every(4)), [0, 1, 0, 2, 0, 3, 1, 2, 1, 3, 2, 3]);
  assert.deepEqual(loopThrough(every(3)), [0, 1, 0, 2, 1, 2]);
  assert.deepEqual(loopThrough([[0, 1], [1, 2], [2, 0]]), [0, 1, 2]);
  assert.deepEqual(loopThrough([[0, 1], [1, 2], [2, 0], [1, 0]]), [0, 1, 2, 0, 1], 'repeats a blend when it has to');
  assert.deepEqual(loopThrough([[0, 1], [1, 2], [2, 1]]), [1, 2], 'nothing leads back to the first colour');
  assert.deepEqual(loopThrough([[0, 1], [0, 2]]), []);
  assert.deepEqual(loopThrough([]), []);

  // Every choice of ticks for four colours: only ticked blends, and all of them if they connect.
  const all = every(4);
  for (let ticks = 0; ticks < 4096; ticks++) {
    const ticked = all.filter((_, b) => ticks & (1 << b)), names = new Set(ticked.map((b) => b.join('')));
    const used = new Set(steps(loopThrough(ticked)));
    for (const s of used) assert.ok(names.has(s), `${s} is not ticked`);
    // Leading from any colour to any other means everything fits in one loop.
    const near = [0, 1, 2, 3].map((from) => { const s = new Set([from]); for (const at of s) for (const [a, b] of ticked) if (a === at) s.add(b); return s.size; });
    if (near.every((n) => n === 4)) assert.equal(used.size, ticked.length);
  }
});

test('a new colour hides for 24 mm, then takes over', () => {
  assert.equal(oldColourLeft(0), 1);
  assert.equal(oldColourLeft(24.3), 1);
  assert.ok(oldColourLeft(60) < 0.05);
  const feed = [{ used: 0, colour: 0 }, { used: 100, colour: 1 }];
  const rgb = bleedColours(feed, ['#FFFFFF', '#000000'], 400, 1);
  assert.ok(rgb[110 * 3] > 0.85, 'still white just after the change');
  assert.ok(rgb[350 * 3] < 0.04, 'black in the end');
});

test('colours that never clear still add up to a sane mix', () => {
  const feed = Array.from({ length: 40 }, (_, i) => ({ used: i * 10, colour: i % 3 }));
  for (const v of bleedColours(feed, ['#FF0000', '#00FF00', '#0000FF'], 400, 1)) assert.ok(v >= 0 && v <= 1);
});

test('typical band', () => {
  assert.equal(typicalBand([{ used: 0, colour: 0 }, { used: 10, colour: 1 }, { used: 30, colour: 0 }], 60), 20);
});

test('slicing gives closed anticlockwise loops, also through vertices', () => {
  const [low, middle] = sliceMesh(box(0, 0, 0, 10, 20, 5), [0, 2.5]);
  assert.equal(low.length, 0, 'a plane at the very bottom cuts nothing');
  assert.equal(middle.length, 1);
  assert.ok(Math.abs(area(middle[0]) - 200) < 1e-6);
});

test('a mesh with a missing triangle still slices', () => {
  const b = box(0, 0, 0, 10, 10, 10);
  const [loops] = sliceMesh({ verts: b.verts, tris: b.tris.slice(0, -3) }, [2]);
  assert.ok(Math.abs(loops.reduce((s, l) => s + area(l), 0) - 100) < 1);
});

test('overlapping parts are not counted twice, and negative parts cut', () => {
  const one = estimate(wasm, [box(0, 0, 0, 20, 20, 10)], SETTINGS);
  const both = estimate(wasm, [box(0, 0, 0, 20, 20, 10), box(5, 5, 0, 15, 15, 10)], SETTINGS);
  const cut = estimate(wasm, [box(0, 0, 0, 20, 20, 10), { ...box(5, 5, -1, 15, 15, 11), negative: true }], SETTINGS);
  assert.ok(Math.abs(one.starts[50] - both.starts[50]) < 0.01);
  assert.ok(cut.walls > one.walls * 1.3);
});

test('a solid box uses its own volume of plastic', () => {
  const e = estimate(wasm, [box(0, 0, 0, 20, 20, 10)], { ...SETTINGS, infill: 1 });
  const volume = e.starts[50] * Math.PI * (1.75 / 2) ** 2;
  assert.equal(e.tops.length, 50);
  assert.ok(Math.abs(volume / 4000 - 1) < 0.02, `${volume} mm³`);
});

test('the preview covers the surface and its filament never runs backwards out of a layer', () => {
  const e = estimate(wasm, [SAMPLES.creature()], SETTINGS);
  for (let i = 0; i < e.wallSegments.length; i += 8) {
    const layer = Math.round((e.wallSegments[i + 5] - 0.2) / 0.2);
    for (const u of [e.wallSegments[i + 6], e.wallSegments[i + 7]])
      assert.ok(u >= e.starts[layer] - 0.01 && u <= e.starts[layer + 1] + 0.01);
  }
  let up = 0;
  for (let i = 0; i < e.flats.length; i += 15) {
    const [ax, ay, , , facing, bx, by, , , , cx, cy] = e.flats.slice(i, i + 15);
    const signed = ((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2;
    assert.ok(signed * facing > -1e-6, 'triangles face outwards');
    up += Math.max(signed, 0);
  }
  assert.ok(up > 500);
});

test('samples are watertight', () => {
  for (const [name, make] of Object.entries(SAMPLES)) {
    const { tris, verts } = make();
    const n = verts.length / 3, edges = new Map<number, number>();
    for (let i = 0; i < tris.length; i += 3)
      for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
        const p = tris[i + a], q = tris[i + b];
        const key = p < q ? p * n + q : q * n + p;
        edges.set(key, (edges.get(key) ?? 0) + (p < q ? 1 : -1));
      }
    assert.ok([...edges.values()].every((v) => v === 0), name);
  }
});

test('STL round trip, binary and text', () => {
  const mesh = box(0, 0, 0, 1, 2, 3);
  assert.deepEqual(readStl(writeStl(mesh)), mesh);
  const ascii = 'solid x\n' + Array.from(mesh.tris).map((v, i) =>
    `${i % 3 ? '' : 'facet normal 0 0 0\nouter loop\n'}vertex ${mesh.verts.slice(v * 3, v * 3 + 3).join(' ')}\n${i % 3 === 2 ? 'endloop\nendfacet\n' : ''}`).join('') + 'endsolid';
  assert.deepEqual(readStl(strToU8(ascii)), mesh);
  assert.throws(() => readStl(strToU8('hello')), /no readable triangles/);
});

test('model numbers parse in every notation and attribute order', () => {
  const xml = '<model><resources><object id="7"><mesh><vertices><vertex x="1.25" y="-3" z="1e-2"/><vertex z="3" y="2" x="1"/><vertex x="0" y="0" z="0"/></vertices>' +
    '<triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build><item objectid="7" transform="1 0 0 0 1 0 0 0 1 5 6 7"/></build></model>';
  const { objects, items } = parseModel(strToU8(xml), 'x');
  const mesh = objects.get('7') as Mesh;
  assert.deepEqual([...mesh.verts], [1.25, -3, Math.fround(0.01), 1, 2, 3, 0, 0, 0]);
  assert.deepEqual([...mesh.tris], [0, 1, 2]);
  assert.deepEqual(items[0].matrix.slice(9), [5, 6, 7]);
  assert.throws(() => parseModel(strToU8('<triangle v1="0" v2="1" v3="2" paint_color="8" pid="1"/>'), 'x'), /already painted/);
});

test('spools: repeats share a spool, neighbours must differ', () => {
  assert.deepEqual(spoolsFor(['#ff0000', '#000000', '#FFFFFF', '#000000']), { spools: ['#FF0000', '#000000', '#FFFFFF'], order: [0, 1, 2, 1] });
  assert.throws(() => spoolsFor(['#FF0000']));
  assert.throws(() => spoolsFor(['#FF0000', '#000000', '#FF0000']), /last one is followed by the first/);
});

test('every spool copies the first filament', () => {
  const c = withSpools({
    filament_colour: ['#1', '#2'], nozzle_temperature: ['220', '221', '250', '251'], filament_type: ['PLA', 'PETG'], filament_self_index: ['1', '1', '2', '2'],
    filament_dev_value_count: ['filament_dev_ams_drying_time:8,8'], layer_height: '0.2', flush_multiplier: ['1'],
    different_settings_to_system: ['brim_type', 'a', 'b', 'printer'],
  }, ['#A', '#B', '#C']);
  assert.deepEqual(c.nozzle_temperature, ['220', '221', '220', '221', '220', '221']);
  assert.deepEqual(c.filament_type, ['PLA', 'PLA', 'PLA']);
  assert.deepEqual(c.filament_self_index, ['1', '1', '2', '2', '3', '3']);
  assert.deepEqual(c.filament_dev_value_count, ['filament_dev_ams_drying_time:8,8,8']);
  assert.deepEqual(c.different_settings_to_system, ['brim_type;enable_prime_tower', 'a', 'a', 'a', 'printer']);
  assert.equal(c.flush_volumes_matrix.length, 9);
  assert.deepEqual([c.enable_prime_tower, c.flush_multiplier, c.layer_height], ['0', ['0'], '0.2']);
});

test('an STL becomes a project that reads back the same, centred on the plate', () => {
  const project = projectFromStl(SAMPLES.dome(), 'a "dome" <1>.stl', '0.20');
  const { spools, order } = spoolsFor(['#FF0000', '#0000FF']);
  const e = estimate(wasm, project.parts, project.settings);
  const swaps = planSwaps(e.starts, order, spools, 4);
  const bytes = writeProject(project, spools, swaps, e.tops);
  const back = readProject(bytes);
  const { min, max } = bounds(back.parts);
  assert.ok(Math.abs(min[0] + max[0] - 256) < 0.01 && Math.abs(min[2]) < 1e-6);
  const xml = strFromU8(unzipSync(bytes)['Metadata/custom_gcode_per_layer.xml']);
  assert.equal(xml.match(/type="2"/g)!.length, swaps.length);
  assert.ok(xml.includes('top_z="1.2" type="2" extruder="2" color="#0000FF"'), 'first change starts at layer 6');
  assert.deepEqual(feeds(order, swaps, e.starts).length, swaps.length + 1);
  // Studio must swap this for the real start-up script, or refuse to slice.
  assert.match(back.config.machine_start_gcode as string, /^\{\w+\}$/);
});

test('pauses already in a project survive, old filament changes do not', () => {
  const project = projectFromStl(SAMPLES.dome(), 'd', '0.20');
  project.files['Metadata/custom_gcode_per_layer.xml'] = strToU8('<custom_gcodes_per_layer><plate><plate_info id="1"/>' +
    '<layer top_z="2" type="1" extruder="1" color="" extra="" gcode="M400 U1"/><layer top_z="3" type="2" extruder="1" color="#1" extra="" gcode="tool_change"/>' +
    '<mode value="MultiAsSingle"/></plate></custom_gcodes_per_layer>');
  const xml = strFromU8(unzipSync(writeProject(project, ['#A', '#B'], [{ layer: 1, colour: 1 }], [0.2, 0.4]))['Metadata/custom_gcode_per_layer.xml']);
  assert.deepEqual([...xml.matchAll(/top_z="(\S+)" type="(\d)"/g)].map((m) => [m[1], m[2]]), [['0.4', '2'], ['2', '1']]);
});

test('projects nopurge cannot handle say what to do', () => {
  const change = (edit: (files: Record<string, Uint8Array>, config: Record<string, unknown>) => void) => {
    const p = projectFromStl(SAMPLES.dome(), 'd', '0.20');
    const files = unzipSync(writeProject(p, ['#A', '#B'], [], []));
    const config = JSON.parse(strFromU8(files['Metadata/project_settings.config']));
    edit(files, config);
    if (files['Metadata/project_settings.config']) files['Metadata/project_settings.config'] = strToU8(JSON.stringify(config));
    return () => readProject(zipSync(files, { level: 0 }));
  };
  assert.throws(change((_, c) => { c.printer_model = 'Bambu Lab A1'; }), /only been measured on an X1 Carbon/);
  assert.throws(change((_, c) => { c.print_sequence = 'by object'; }), /By layer/);
  assert.throws(change((f) => { delete f['Metadata/project_settings.config']; }), /save it as a project/);
  assert.throws(change((f) => { f['3D/3dmodel.model'] = strToU8('<model><resources/><build/></model>'); }), /no model/);
  assert.throws(() => readProject(strToU8('not a zip')), /readable/);
});
