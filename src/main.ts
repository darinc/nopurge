import '@fontsource-variable/familjen-grotesk';
import './style.css';
import { bleedColours, feeds, MUDDY_BELOW, planSwaps, typicalBand } from './core/bleed.ts';
import { spoolsFor, type StlHeight } from './core/project.ts';
import type { Estimate } from './core/estimate.ts';
import type { Reply, Request, Source } from './worker.ts';
import { View } from './view.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const MINUTES_PER_SWAP = 1.2; // measured from Bambu Studio's estimates for an X1 Carbon
const MAX_COLOURS = 4;

const view = new View($<HTMLCanvasElement>('view'));
let colours = ['#F0684A', '#141414', '#F5F1E6', '#141414'];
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

function plan() {
  const { spools, order } = spoolsFor(colours);
  const every = Number($<HTMLInputElement>('every').value);
  const swaps = planSwaps(model!.tops.length, order, every);
  return { spools, swaps, feed: feeds(order, swaps, model!.starts), total: model!.starts[model!.tops.length] };
}

function refresh() {
  const every = Number($<HTMLInputElement>('every').value);
  $('every-out').textContent = `${every} ${every === 1 ? 'layer' : 'layers'}`;
  const clash = colours.some((c, i) => c.toUpperCase() === colours[(i + 1) % colours.length].toUpperCase());
  $<HTMLButtonElement>('download').disabled = !model || clash;
  $('stats').hidden = !model;
  $('caption').textContent = model ? source.name : '';
  if (clash) return advise('Two neighbouring colours are the same. The last colour is followed by the first, so those two must differ as well.');
  if (!model) return advise();

  const { spools, swaps, feed, total } = plan();
  const step = Math.max(0.5, total / 1_000_000);
  const rgb = bleedColours(feed, spools, total, step);
  view.paint(rgb, step);
  drawStrand(rgb);

  const band = typicalBand(feed, total), extra = swaps.length * MINUTES_PER_SWAP;
  $('stats').innerHTML = [
    [String(swaps.length), swaps.length === 1 ? 'colour change' : 'colour changes'],
    [extra < 90 ? `${Math.round(extra)} min` : `${(extra / 60).toFixed(1)} h`, 'added by changes'],
    [`${Math.round(band)} mm`, 'filament per band'],
    [`${(every * layerHeight).toFixed(1)} mm`, 'band height'],
  ].map(([value, name]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join('');

  const notes = [...warnings];
  if (!swaps.length) notes.push('This model is too short to change colour. Use fewer layers per colour.');
  else if (band < MUDDY_BELOW) {
    const enough = Math.ceil((every * 80) / band);
    notes.push(`Each band gets only ${Math.round(band)} mm of filament, so the colours will mostly blend to mud. ` +
      (enough <= 30 ? `Try about ${enough} layers, or a bigger model.` : 'This works better on a bigger model.'));
  } else if (swaps.length < 4) notes.push('This is a flat model, so it only gets a few bands.');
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

function listColours() {
  $('colours').replaceChildren(...colours.map((hex, i) => {
    const row = document.createElement('li');
    const swatch = Object.assign(document.createElement('input'), { type: 'color', value: hex.toLowerCase() });
    const code = Object.assign(document.createElement('input'), { type: 'text', value: hex.toUpperCase(), maxLength: 7, spellcheck: false });
    swatch.setAttribute('aria-label', `Colour ${i + 1}`);
    code.setAttribute('aria-label', `Hex code of colour ${i + 1}`);
    swatch.oninput = () => { colours[i] = swatch.value; code.value = swatch.value.toUpperCase(); refresh(); };
    code.onchange = () => {
      const typed = code.value.trim().replace(/^#?/, '#');
      if (/^#[0-9a-f]{6}$/i.test(typed)) { colours[i] = typed; swatch.value = typed.toLowerCase(); refresh(); }
      code.value = colours[i].toUpperCase();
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
  const { spools, swaps } = plan();
  ask({ kind: 'write', spools, swaps });
});
$('every').addEventListener('input', refresh);
$('add').addEventListener('click', () => {
  colours.push(['#FFFFFF', '#F4C430', '#5E43B7'].find((c) => !colours.includes(c))!);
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
