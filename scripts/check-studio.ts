// Slices nopurge's output with Bambu Studio on this Mac and compares it with the estimate.
//
//   node scripts/check-studio.ts project.3mf                 a Studio project
//   node scripts/check-studio.ts bird --settings project.3mf a sample shape, with that project's settings
//
// --linger 3 keeps each colour for 3 more layers after it has arrived.
//
// Studio's command line does not fill in named presets the way its window does, so samples need
// the settings of a real X1 Carbon project.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { strFromU8, unzipSync } from 'fflate';
import { feeds, planSwaps } from '../src/core/bleed.ts';
import { estimate, loadManifold } from '../src/core/estimate.ts';
import { projectFromStl, readProject, spoolsFor, writeProject, type Project } from '../src/core/project.ts';
import { SAMPLES } from '../src/core/shapes.ts';

const STUDIO = '/Applications/BambuStudio.app/Contents/MacOS/BambuStudio';
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    settings: { type: 'string' }, linger: { type: 'string', default: '0' }, out: { type: 'string' },
    colours: { type: 'string', default: '#F0684A,#141414,#F5F1E6,#141414' },
  },
});
const input = positionals[0];

let project: Project;
if (input in SAMPLES) {
  project = projectFromStl(SAMPLES[input as keyof typeof SAMPLES](), input, '0.20');
  if (!values.settings) throw new Error('Samples need --settings project.3mf');
  const donor = readProject(readFileSync(values.settings));
  Object.assign(project, { config: donor.config, settings: donor.settings });
} else project = readProject(readFileSync(input));

const wasm = await loadManifold();
let t = performance.now();
const est = estimate(wasm, project.parts, project.settings);
const estimateSeconds = (performance.now() - t) / 1000;
const { spools, order } = spoolsFor(values.colours.split(','));
const swaps = planSwaps(est.starts, order, spools, Number(values.linger));
const bytes = writeProject(project, spools, swaps, est.tops);

const dir = values.out ?? mkdtempSync(join(tmpdir(), 'nopurge-'));
const file = join(dir, `${basename(input, '.3mf')}-nopurge.3mf`);
writeFileSync(file, bytes);
t = performance.now();
execFileSync(STUDIO, ['--datadir', join(dir, 'data'), '--debug', '1', '--slice', String(project.plate), '--outputdir', dir,
  '--export-3mf', 'sliced.gcode.3mf', file], { stdio: 'ignore', timeout: 300_000 });
const sliceSeconds = (performance.now() - t) / 1000;
const sliced = unzipSync(readFileSync(join(dir, 'sliced.gcode.3mf')));
const gcode = strFromU8(sliced[`Metadata/plate_${project.plate}.gcode`]);
const info = strFromU8(sliced['Metadata/slice_info.config']);

const GROUP: Record<string, 'walls' | 'solid' | 'sparse'> = {
  'Outer wall': 'walls', 'Inner wall': 'walls', 'Overhang wall': 'walls', 'Sparse infill': 'sparse', 'Internal solid infill': 'solid',
  'Top surface': 'solid', 'Bottom surface': 'solid', Bridge: 'solid', 'Internal Bridge': 'solid', 'Floating vertical shell': 'solid',
};
const real = { walls: 0, solid: 0, sparse: 0 }, other: Record<string, number> = {};
const tops: number[] = [], mm: number[] = [], tools: { used: number; colour: number }[] = [];
let feature = '', used = 0;
for (const line of gcode.split('\n')) {
  let m;
  if (line.startsWith('; Z_HEIGHT:')) { tops.push(Number(line.slice(11))); mm.push(0); }
  else if (line.startsWith('; FEATURE:')) feature = line.slice(10).trim();
  else if ((m = line.match(/^\s*T(\d+)\s*(;.*)?$/)) && +m[1] < 100) {
    if (tools.at(-1)?.colour !== +m[1]) tools.push({ used, colour: +m[1] });
  } else if (tops.length && /^G[123] /.test(line)) {
    const move = line.split(';')[0], e = Number(move.match(/E(-?[\d.]+)/)?.[1] ?? 0);
    if (e > 0 && /[XY]-?[\d.]/.test(move)) {
      used += e; mm[mm.length - 1] += e;
      if (GROUP[feature]) real[GROUP[feature]] += e; else other[feature] = (other[feature] ?? 0) + e;
    }
  }
}

const problems: string[] = [];
if (tops.length !== est.tops.length || tops.some((z, i) => Math.abs(z - est.tops[i]) > 0.001))
  problems.push(`layers differ: ours ${est.tops.length}, Studio ${tops.length}`);
const starts = [0]; for (const v of mm) starts.push(starts.at(-1)! + v);
const want = feeds(order, swaps, starts);
if (want.length !== tools.length || want.some((f, i) => f.colour !== tools[i].colour || Math.abs(f.used - tools[i].used) > 2))
  problems.push(`filament changes differ:\n  asked  ${JSON.stringify(want)}\n  sliced ${JSON.stringify(tools)}`);
const declared = [...info.matchAll(/<filament id="(\d+)"[^>]*color="([^"]+)"/g)].map((m) => m[2]);
if (declared.join() !== spools.join()) problems.push(`AMS list is ${declared}, expected ${spools}`);
if ('Prime tower' in other) problems.push('Studio added a prime tower');

const percent = (a: number, b: number) => (b ? `${a >= b ? '+' : ''}${(100 * (a / b - 1)).toFixed(1)}%` : 'n/a');
const total = est.starts[est.tops.length];
console.log(`${basename(input)}: estimate ${estimateSeconds.toFixed(1)}s, Studio ${sliceSeconds.toFixed(1)}s, ${tops.length} layers, ${tools.length - 1} changes`);
console.log(`  total   ${total.toFixed(0)} vs ${used.toFixed(0)} mm (${percent(total, used)})`);
for (const k of ['walls', 'solid', 'sparse'] as const)
  console.log(`  ${k.padEnd(7)} ${est[k].toFixed(0)} vs ${real[k].toFixed(0)} mm (${percent(est[k], real[k])})`);
console.log(`  not estimated: ${Object.entries(other).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(', ') || 'nothing'}`);
const bands: number[] = [];
const edges = [0, ...swaps.map((s) => s.layer), mm.length];
for (let b = 0; b + 1 < edges.length; b++) {
  const i = edges[b], end = edges[b + 1];
  bands.push(Math.abs((est.starts[end] - est.starts[i]) / (starts[end] - starts[i]) - 1) * 100);
}
bands.sort((a, b) => a - b);
console.log(`  per band: median error ${bands[bands.length >> 1].toFixed(0)}%, worst ${bands.at(-1)!.toFixed(0)}%`);
console.log(problems.length ? `FAILED\n${problems.join('\n')}` : `  Studio made exactly the changes we asked for  (${file})`);
process.exitCode = problems.length ? 1 : 0;
