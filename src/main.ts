import '@fontsource-variable/familjen-grotesk';
import './style.css';
import { bleedColours, feeds, loopThrough, planSwaps, typicalBand } from './core/bleed.ts';
import { spoolsFor, type StlHeight } from './core/project.ts';
import type { Estimate } from './core/estimate.ts';
import type { Reply, Request, Source } from './worker.ts';
import { View } from './view.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const MINUTES_PER_SWAP = 1.2; // measured from Bambu Studio's estimates for an X1 Carbon
const MAX_COLOURS = 4;

const view = new View($<HTMLCanvasElement>('view'));
/** `skip` holds the colours this one shouldn't change into, when using every combination. */
type Colour = { hex: string; skip: Set<Colour> };
const colour = (hex: string): Colour => ({ hex, skip: new Set() });
const colours = ['#F0684A', '#141414', '#F5F1E6'].map(colour);
let worker: Worker | undefined;
let source: Source;
let model: Estimate | undefined;
let layerHeight = 0.2;
let warnings: string[] = [];

// ---------------------------------------------------------------- loading a model

function load(next: Source) {
  source = next;
  worker?.terminate(); // also frees the previous model's memory
  model = undefined;
  view.clear();
  $('error').hidden = true;
  $('height-row').hidden = !('sample' in next) && !/\.stl$/i.test(next.name);
  for (const b of $('samples').querySelectorAll('button'))
    b.setAttribute('aria-pressed', String('sample' in next && b.dataset.sample === next.sample));
  busy(`Reading ${next.name}`, 0);
  refresh();

  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }: MessageEvent<Reply>) => {
    if (data.kind === 'progress') busy(`Working out the layers of ${next.name}`, data.share);
    else if (data.kind === 'loaded') {
      busy();
      ({ estimate: model, warnings, layerHeight } = data);
      view.show(model);
      refresh();
    } else if (data.kind === 'written') save(data.bytes);
    else fail(data.message);
  };
  worker.onerror = () => fail('This model could not be read. It may be too large for the browser.');
  ask({ kind: 'load', source: next });
}

const ask = (request: Request) => worker!.postMessage(request);

function busy(text?: string, share = 0) {
  $('busy').hidden = !text;
  if (text) { $('busy-text').textContent = text; $<HTMLProgressElement>('busy-bar').value = share; }
}

function fail(message: string) {
  busy();
  $('error').textContent = message;
  $('error').hidden = false;
  refresh();
}

function open(file?: File) {
  if (!file) return;
  if (!/\.(stl|3mf)$/i.test(file.name)) return fail('nopurge reads .stl and .3mf files.');
  load({ name: file.name, height: height(), file });
}
const height = () => $<HTMLSelectElement>('height').value as StlHeight;

// ---------------------------------------------------------------- colours and bands

const linger = () => Number($<HTMLInputElement>('linger').value);

const same = (a: Colour, b: Colour) => a.hex.toUpperCase() === b.hex.toUpperCase();
const everyCombination = () => $<HTMLSelectElement>('mode').value === 'every';

/** Every change from one colour to another, in pairs: there, then back. */
function blends(): [Colour, Colour][] {
  const different = colours.filter((c, i) => colours.findIndex((d) => same(c, d)) === i);
  return different.flatMap((a, i) => different.slice(i + 1).flatMap((b): [Colour, Colour][] => [[a, b], [b, a]]));
}

/** The colours in the order they repeat, or why there is no such order. */
function cycle(): { hexes: string[]; notes: string[]; problem?: string } {
  if (!everyCombination()) {
    const clash = colours.some((c, i) => same(c, colours[(i + 1) % colours.length]));
    return {
      hexes: colours.map((c) => c.hex), notes: [],
      problem: clash ? 'Two neighbouring colours are the same. The last colour is followed by the first, so those two must differ as well.' : undefined,
    };
  }
  const all = blends(), ticked = all.filter(([a, b]) => !a.skip.has(b));
  if (!all.length) return { hexes: [], notes: [], problem: 'Use at least two different colours.' };
  const order = loopThrough(ticked.map(([a, b]): [number, number] => [colours.indexOf(a), colours.indexOf(b)]).sort(([a, b], [c, d]) => a - c || b - d));
  if (!order.length) return { hexes: [], notes: [], problem: 'The ticked blends never lead back to a colour they started from, so they can\'t repeat. Tick one that leads back.' };
  const used = new Set(order.map((c, i) => `${c} ${order[(i + 1) % order.length]}`));
  const out = ticked.filter(([a, b]) => !used.has(`${colours.indexOf(a)} ${colours.indexOf(b)}`));
  const names = out.map(([a, b]) => `${a.hex} to ${b.hex}`.toUpperCase().replace(' TO ', ' to ')).join(', ');
  return { hexes: order.map((c) => colours[c].hex), notes: out.length ? [`Left out, because no ticked blends link it into the same loop: ${names}.`] : [] };
}

function plan(hexes: string[]) {
  const { spools, order } = spoolsFor(hexes);
  const swaps = planSwaps(model!.starts, order, spools, linger());
  return { spools, swaps, feed: feeds(order, swaps, model!.starts), total: model!.starts[model!.tops.length] };
}

function refresh() {
  $('linger-out').textContent = linger() ? `+${linger()} ${linger() === 1 ? 'layer' : 'layers'}` : 'None';
  const { hexes, notes: left, problem } = cycle();
  $<HTMLButtonElement>('download').disabled = !model || !!problem;
  $('stats').hidden = !model;
  $('caption').textContent = model ? source.name : '';
  $('problem').textContent = problem ?? '';
  $('problem').hidden = !problem;
  if (problem) return advise();
  if (!model) return advise();

  const { spools, swaps, feed, total } = plan(hexes);
  const step = Math.max(0.5, total / 1_000_000);
  const rgb = bleedColours(feed, spools, total, step);
  view.paint(rgb, step);
  drawStrand(rgb);

  const edges = [0, ...swaps.map((s) => s.layer), model.tops.length];
  const heights = edges.slice(1).map((e, i) => (e - edges[i]) * layerHeight);
  const thin = Math.min(...heights).toFixed(1), tall = Math.max(...heights).toFixed(1);
  const band = typicalBand(feed, total), extra = swaps.length * MINUTES_PER_SWAP;
  $('stats').innerHTML = [
    [String(swaps.length), swaps.length === 1 ? 'colour change' : 'colour changes'],
    [extra < 90 ? `${Math.round(extra)} min` : `${(extra / 60).toFixed(1)} h`, 'added by changes'],
    [`${Math.round(band)} mm`, 'filament per band'],
    [thin === tall ? `${thin} mm` : `${thin}–${tall} mm`, 'band height'],
  ].map(([value, name]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join('');

  const notes = [...warnings, ...left];
  if (!swaps.length) notes.push(`This model is too small for a second colour.${linger() ? ' Try less linger.' : ''}`);
  else if (swaps.length < 4) notes.push('This is a small or flat model, so it only gets a few bands.');
  else if (everyCombination()) {
    const pairs = (list: number[]) => new Set(list.slice(1).map((c, i) => `${list[i]} ${c}`)).size;
    const wanted = pairs([...hexes, hexes[0]].map((h) => spools.indexOf(h.toUpperCase()))), shown = pairs(feed.map((f) => f.colour));
    if (shown < wanted) notes.push(`Only ${shown} of the ${wanted} blends fit on this model.${linger() ? ' Try less linger.' : ''}`);
  }
  advise(notes.join(' '));
}

function advise(text = '') {
  $('advice').textContent = text;
  $('advice').hidden = !text;
}

/** The colour of the filament from the first layer to the last, left to right. */
function drawStrand(rgb: Float32Array) {
  const canvas = $<HTMLCanvasElement>('strand');
  const w = (canvas.width = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio))), h = canvas.height, count = rgb.length / 3;
  const context = canvas.getContext('2d')!, image = context.createImageData(w, h);
  const encode = (c: number) => 255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
  for (let x = 0; x < w; x++) {
    const from = Math.floor((x / w) * count), to = Math.max(from + 1, Math.floor(((x + 1) / w) * count));
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let i = from; i < to; i++) sum += rgb[i * 3 + c];
      for (let y = 0; y < h; y++) image.data[(y * w + x) * 4 + c] = encode(sum / (to - from));
    }
    for (let y = 0; y < h; y++) image.data[(y * w + x) * 4 + 3] = 255;
  }
  context.putImageData(image, 0, 0);
}

/** One checkbox per blend, showing how the change should look as it comes out of the nozzle. */
function listBlends() {
  $('combinations').hidden = !everyCombination();
  $('blends').replaceChildren(...blends().map(([from, to]) => {
    const row = document.createElement('li'), label = document.createElement('label'), chip = document.createElement('span');
    const box = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !from.skip.has(to) });
    box.setAttribute('aria-label', `${from.hex.toUpperCase()} to ${to.hex.toUpperCase()}`);
    box.onchange = () => { if (box.checked) from.skip.delete(to); else from.skip.add(to); refresh(); };
    const rgb = bleedColours([{ used: 0, colour: 0 }, { used: 5, colour: 1 }], [from.hex, to.hex], 120, 5);
    const stops = Array.from({ length: rgb.length / 3 }, (_, i) => `color(srgb-linear ${rgb.slice(i * 3, i * 3 + 3).join(' ')})`);
    chip.style.backgroundImage = `linear-gradient(90deg, ${stops.join(', ')})`;
    label.title = box.getAttribute('aria-label')!;
    label.append(box, chip);
    row.append(label);
    return row;
  }));
}

function listColours() {
  listBlends();
  $('colours').replaceChildren(...colours.map((entry, i) => {
    const { hex } = entry, set = (next: string) => { entry.hex = next; listBlends(); refresh(); };
    const row = document.createElement('li');
    const swatch = Object.assign(document.createElement('input'), { type: 'color', value: hex.toLowerCase() });
    const code = Object.assign(document.createElement('input'), { type: 'text', value: hex.toUpperCase(), maxLength: 7, spellcheck: false });
    swatch.setAttribute('aria-label', `Colour ${i + 1}`);
    code.setAttribute('aria-label', `Hex code of colour ${i + 1}`);
    swatch.oninput = () => { code.value = swatch.value.toUpperCase(); set(swatch.value); };
    code.onchange = () => {
      const typed = code.value.trim().replace(/^#?/, '#');
      if (/^#[0-9a-f]{6}$/i.test(typed)) { swatch.value = typed.toLowerCase(); set(typed); }
      code.value = entry.hex.toUpperCase();
    };
    const button = (text: string, name: string, act: () => void, off: boolean) => {
      const b = Object.assign(document.createElement('button'), { type: 'button', textContent: text, disabled: off, title: name });
      b.setAttribute('aria-label', `${name} colour ${i + 1}`);
      b.onclick = () => { act(); listColours(); refresh(); };
      return b;
    };
    row.append(swatch, code,
      button('↑', 'Move up', () => { [colours[i - 1], colours[i]] = [colours[i], colours[i - 1]]; }, i === 0),
      button('↓', 'Move down', () => { [colours[i + 1], colours[i]] = [colours[i], colours[i + 1]]; }, i === colours.length - 1),
      button('×', 'Remove', () => { colours.splice(i, 1); }, colours.length <= 2));
    return row;
  }));
  $('add').hidden = colours.length >= MAX_COLOURS;
}

function save(bytes: Uint8Array<ArrayBuffer>) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], { type: 'model/3mf' }));
  link.download = `${source.name.replace(/\.(stl|3mf)$/i, '')}-nopurge.3mf`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  $<HTMLButtonElement>('download').disabled = false;
  $<HTMLDetailsElement>('howto').open = true;
}

// ---------------------------------------------------------------- events

$('panel').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!model) return;
  $<HTMLButtonElement>('download').disabled = true;
  const { spools, swaps } = plan(cycle().hexes);
  ask({ kind: 'write', spools, swaps });
});
$('linger').addEventListener('input', refresh);
$('mode').addEventListener('change', () => { listBlends(); refresh(); });
$('add').addEventListener('click', () => {
  colours.push(['#FFFFFF', '#F4C430', '#5E43B7', '#2E8B57'].map(colour).find((c) => !colours.some((d) => same(c, d)))!);
  listColours();
  refresh();
});
$('height').addEventListener('change', () => load({ ...source, height: height() }));
$('file').addEventListener('change', (event) => {
  const input = event.target as HTMLInputElement;
  open(input.files?.[0]);
  input.value = '';
});
$('samples').addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest('button');
  if (button) load({ name: button.textContent!, height: height(), sample: button.dataset.sample as 'bird' });
});
new ResizeObserver(() => refresh()).observe($('strand'));

let dragging = 0;
addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { dragging++; $('drop').hidden = false; } });
addEventListener('dragleave', () => { dragging = Math.max(0, dragging - 1); $('drop').hidden = !dragging; });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  dragging = 0;
  $('drop').hidden = true;
  open(e.dataTransfer?.files[0]);
});

listColours();
load({ name: 'Bird', height: height(), sample: 'bird' });
