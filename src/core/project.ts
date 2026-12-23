// Reads and writes Bambu Studio projects (.3mf). No Bambu Studio settings or scripts are
// copied into this file: a .3mf keeps its own, and an STL project names Studio's built-in
// presets so that Studio fills in its own values when it opens the file.

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { NopurgeError } from './errors.ts';
import type { Part, PrintSettings } from './estimate.ts';
import { bounds, translate, type Mesh } from './mesh.ts';
import type { Swap } from './bleed.ts';
import filamentKeys from './filament-keys.json' with { type: 'json' };

const CONFIG = 'Metadata/project_settings.config';
const OBJECTS = 'Metadata/model_settings.config';
const LAYER_CHANGES = 'Metadata/custom_gcode_per_layer.xml';
const ROOT_MODEL = '3D/3dmodel.model';
const PRINTER = 'Bambu Lab X1 Carbon';
const TOOL_CHANGE = '2'; // Studio's type for "change filament at layer"

type Files = Record<string, Uint8Array>;
type Config = Record<string, string | string[]>;
export type Project = { files: Files; config: Config; parts: Part[]; plate: number; settings: PrintSettings; warnings: string[] };

// ---------------------------------------------------------------- reading

export function readProject(bytes: Uint8Array): Project {
  let files: Files;
  try {
    files = unzipSync(bytes, { filter: (f) => !f.name.endsWith('/') });
  } catch {
    throw new NopurgeError("This file isn't a readable .3mf.");
  }
  if (!files[ROOT_MODEL]) throw new NopurgeError("This file isn't a readable .3mf.");
  if (!files[CONFIG])
    throw new NopurgeError("This .3mf has no Bambu Studio settings. Open it in Studio and save it as a project, or use an STL.");
  const config = JSON.parse(strFromU8(files[CONFIG])) as Config;
  const objects = files[OBJECTS] ? strFromU8(files[OBJECTS]) : '';

  const nozzle = [config.nozzle_diameter].flat()[0];
  if (config.printer_model !== PRINTER || Number(nozzle) !== 0.4)
    throw new NopurgeError(`This project is set up for a ${config.printer_model} with a ${nozzle} mm nozzle. ` +
      'nopurge has only been measured on an X1 Carbon with a 0.4 mm nozzle. Change the printer in Studio and save the project again.');
  if (config.print_sequence === 'by object')
    throw new NopurgeError("This project prints one object at a time. Set the print sequence to 'By layer' in Studio.");
  if (files['Metadata/layer_heights_profile.txt']?.length || /<range\b/.test(text(files, 'Metadata/layer_config_ranges.xml')))
    throw new NopurgeError('This project uses varying layer heights. Reset them in Studio and save it again.');
  if (num(config, 'raft_layers', 0) > 0) throw new NopurgeError('This project prints on a raft, which is not supported yet.');
  if (config.spiral_mode === '1') throw new NopurgeError('This project uses spiral vase mode, which is not supported yet.');

  const plates = [...objects.matchAll(/<plate>(.*?)<\/plate>/gs)].filter((m) => m[1].includes('<model_instance>'));
  if (plates.length > 1) throw new NopurgeError(`This project has ${plates.length} plates. Save the one you want as its own project.`);
  const plate = Number(plates[0]?.[1].match(/key="plater_id" value="(\d+)"/)?.[1] ?? 1);
  if (new Set([...objects.matchAll(/key="extruder" value="(\d+)"/g)].map((m) => m[1])).size > 1)
    throw new NopurgeError('This model already uses several filaments. nopurge needs a single-colour model.');

  const parts = readParts(files, objects);
  const warnings = config.enable_support === '1'
    ? ['This project uses supports. The preview leaves them out, so its colours will drift from the print.'] : [];
  return { files, config, parts, plate, settings: printSettings(config), warnings };
}

const text = (files: Files, name: string) => (files[name] ? strFromU8(files[name]) : '');

function num(config: Config, key: string, fallback: number): number {
  const raw = [config[key]].flat()[0];
  if (raw === undefined || raw === '') return fallback;
  const value = parseFloat(raw);
  return Number.isFinite(value) ? (raw.endsWith('%') ? value / 100 : value) : fallback;
}

function printSettings(c: Config): PrintSettings {
  const layerHeight = num(c, 'layer_height', 0.2);
  const shell = (side: string) =>
    Math.max(num(c, `${side}_shell_layers`, 4), Math.ceil(num(c, `${side}_shell_thickness`, 0) / layerHeight - 1e-9));
  return {
    layerHeight,
    firstLayerHeight: num(c, 'initial_layer_print_height', 0.2),
    outerWidth: num(c, 'outer_wall_line_width', 0.42) || 0.42,
    innerWidth: num(c, 'inner_wall_line_width', 0.45) || 0.45,
    walls: num(c, 'wall_loops', 2),
    topLayers: shell('top'),
    bottomLayers: shell('bottom'),
    infill: num(c, 'sparse_infill_density', 0.15),
    minSparseArea: num(c, 'minimum_sparse_infill_area', 15),
    elephantFoot: num(c, 'elefant_foot_compensation', 0),
    filamentDiameter: num(c, 'filament_diameter', 1.75),
    flow: num(c, 'filament_flow_ratio', 1),
  };
}

type Matrix = number[]; // 3MF order: 9 rotation/scale values by row, then the offset
const IDENTITY: Matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

/** Apply `a` first, then `b`. */
function compose(a: Matrix, b: Matrix): Matrix {
  const out: Matrix = [];
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 3; c++)
      out.push(a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c] + (r === 3 ? b[9 + c] : 0));
  return out;
}

const matrixOf = (value?: string): Matrix => (value ? value.trim().split(/\s+/).map(Number) : IDENTITY);
const attributes = (tag: string) => Object.fromEntries([...tag.matchAll(/([\w:]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));

type Component = { path: string; id: string; matrix: Matrix };
type ModelFile = { objects: Map<string, Mesh | Component[]>; items: { id: string; matrix: Matrix; printable: boolean }[] };

/**
 * Model files reach hundreds of megabytes, so this walks the bytes once instead of building a
 * DOM: vertices and triangles are parsed in place, and only the rare other tags become strings.
 */
export function parseModel(bytes: Uint8Array, name: string): ModelFile {
  const objects: ModelFile['objects'] = new Map(), items: ModelFile['items'] = [];
  let id = '', verts: number[] = [], tris: number[] = [], components: Component[] = [];
  const LT = 60, GT = 62, QUOTE = 34, SPACE = 32, EQUALS = 61, SLASH = 47;
  const decode = (a: number, b: number) => strFromU8(bytes.subarray(a, b));
  const startsWith = (at: number, word: string) => {
    for (let i = 0; i < word.length; i++) if (bytes[at + i] !== word.charCodeAt(i)) return false;
    const after = bytes[at + word.length];
    return after <= SPACE || after === SLASH || after === GT;
  };
  const number = (a: number, b: number) => {
    let i = a, sign = 1, value = 0, scale = 0;
    if (bytes[i] === 45) { sign = -1; i++; }
    for (; i < b; i++) {
      const c = bytes[i];
      if (c >= 48 && c <= 57) { value = value * 10 + c - 48; scale *= 10; }
      else if (c === 46 && !scale) scale = 1;
      else return Number(decode(a, b)); // exponents and anything unusual
    }
    return (sign * value) / (scale || 1);
  };
  /** Reads attributes of the tag at `at` into `out`, matching the last letter of each name. */
  const read = (at: number, end: number, prefix: number, wanted: number[], out: number[]) => {
    const base = out.length;
    out.push(NaN, NaN, NaN);
    for (let i = at; i < end; i++) {
      if (bytes[i] !== EQUALS) continue;
      const quote = i + 1;
      let close = quote + 1;
      while (bytes[close] !== QUOTE) close++;
      const slot = wanted.indexOf(bytes[i - 1]);
      const start = i - 1 - (prefix ? 1 : 0);
      if (slot >= 0 && bytes[start - 1] <= SPACE && (!prefix || bytes[start] === prefix)) out[base + slot] = number(quote + 1, close);
      i = close;
    }
  };

  for (let i = bytes.indexOf(LT); i >= 0; i = bytes.indexOf(LT, i + 1)) {
    const tag = i + 1;
    const c = bytes[tag];
    if (c !== 118 && c !== 116 && c !== 111 && c !== 99 && c !== 105 && c !== SLASH) continue; // v t o c i /
    let end = tag;
    while (end < bytes.length && bytes[end] !== GT) end++;
    if (startsWith(tag, 'vertex')) read(tag, end, 0, [120, 121, 122], verts); // x y z
    else if (startsWith(tag, 'triangle')) {
      read(tag, end, 118, [49, 50, 51], tris); // v1 v2 v3
      // Painted triangles carry an extra attribute; plain ones are short.
      if (end - tag > 40 && decode(tag, end).includes('paint_color='))
        throw new NopurgeError('This model is already painted. nopurge needs a single-colour model.');
    } else if (startsWith(tag, 'object')) {
      id = attributes(decode(tag, end)).id;
      verts = []; tris = []; components = [];
    } else if (startsWith(tag, 'component')) {
      const a = attributes(decode(tag, end));
      components.push({ path: (a['p:path'] ?? name).replace(/^\//, ''), id: a.objectid, matrix: matrixOf(a.transform) });
    } else if (startsWith(tag, 'item')) {
      const a = attributes(decode(tag, end));
      items.push({ id: a.objectid, matrix: matrixOf(a.transform), printable: a.printable !== '0' });
    } else if (startsWith(tag, '/object'))
      objects.set(id, tris.length ? { verts: new Float32Array(verts), tris: new Uint32Array(tris) } : components);
    i = end;
  }
  return { objects, items };
}

function readParts(files: Files, settings: string): Part[] {
  // Modifiers and support blockers aren't printed; negative parts cut holes.
  const subtypes = new Map<string, string>();
  for (const [, object, body] of settings.matchAll(/<object id="(\d+)">(.*?)<\/object>/gs))
    for (const [, part, subtype] of body.matchAll(/<part id="(\d+)" subtype="(\w+)"/g)) subtypes.set(`${object}/${part}`, subtype);

  const parsed = new Map<string, ModelFile>();
  const model = (name: string) => {
    if (!files[name]) throw new NopurgeError("This project is missing part of its model. If it's a sliced file, use the unsliced project.");
    if (!parsed.has(name)) parsed.set(name, parseModel(files[name], name));
    return parsed.get(name)!;
  };
  const parts: Part[] = [];
  const collect = (file: string, id: string, matrix: Matrix, item: string, depth: number) => {
    const object = model(file).objects.get(id);
    if (!object || depth > 8) throw new NopurgeError("This project's model could not be read.");
    if (Array.isArray(object)) {
      for (const c of object) {
        const subtype = depth ? undefined : subtypes.get(`${item}/${c.id}`);
        if (subtype && subtype !== 'normal_part' && subtype !== 'negative_part') continue;
        const before = parts.length;
        collect(c.path, c.id, compose(c.matrix, matrix), item, depth + 1);
        if (subtype === 'negative_part') for (const p of parts.slice(before)) p.negative = true;
      }
      return;
    }
    const v = object.verts, verts = new Float32Array(v.length), m = matrix;
    for (let i = 0; i < v.length; i += 3)
      for (let c = 0; c < 3; c++) verts[i + c] = v[i] * m[c] + v[i + 1] * m[3 + c] + v[i + 2] * m[6 + c] + m[9 + c];
    parts.push({ verts, tris: object.tris });
  };
  for (const item of model(ROOT_MODEL).items) if (item.printable) collect(ROOT_MODEL, item.id, item.matrix, item.id, 0);
  if (!parts.some((p) => !p.negative))
    throw new NopurgeError("There is no model in this file. If it's a sliced .gcode.3mf, use the unsliced project.");
  return parts;
}

// ---------------------------------------------------------------- an STL as a project

export const STL_PROFILES = {
  '0.12': '0.12mm Fine @BBL X1C',
  '0.16': '0.16mm Optimal @BBL X1C',
  '0.20': '0.20mm Standard @BBL X1C',
} as const;
export type StlHeight = keyof typeof STL_PROFILES;

const PRESET_MISSING = '{nopurge_needs_the_X1_Carbon_preset}';

/** A new project for an STL, centred on the X1 Carbon's plate. */
export function projectFromStl(mesh: Mesh, name: string, height: StlHeight): Project {
  const { min, max } = bounds([mesh]);
  const size = max.map((v, i) => v - min[i]);
  if (size[0] > 256 || size[1] > 256 || size[2] > 256)
    throw new NopurgeError(`This model is ${size.map((v) => v.toFixed(0)).join(' × ')} mm, too big for the X1 Carbon. Scale it down and try again.`);
  if (Math.max(...size) < 2)
    throw new NopurgeError('This model is under 2 mm across. It was probably exported in inches or metres; export it in millimetres.');
  translate(mesh, [128 - (min[0] + max[0]) / 2, 128 - (min[1] + max[1]) / 2, -min[2]]);

  const config: Config = {
    from: 'project',
    name: 'project_settings',
    version: '02.09.02.65',
    printer_model: PRINTER,
    printer_settings_id: `${PRINTER} 0.4 nozzle`,
    print_settings_id: STL_PROFILES[height],
    filament_settings_id: ['Bambu PLA Basic @BBL X1C'],
    filament_ids: ['GFA00'],
    filament_type: ['PLA'],
    filament_colour: ['#FFFFFF'],
    filament_diameter: ['1.75'],
    // The preset has one set of values per nozzle type. Studio rejects the whole project if
    // these two lists don't cover every filament.
    filament_self_index: ['1', '1'],
    filament_extruder_variant: ['Direct Drive Standard', 'Direct Drive High Flow'],
    nozzle_diameter: ['0.4'],
    layer_height: height,
    different_settings_to_system: ['', '', ''],
    // Studio replaces this with the printer's real start-up script. If it ever can't find the
    // printer preset, this unknown variable makes slicing fail instead of printing without one.
    machine_start_gcode: PRESET_MISSING,
  };
  const title = name.replace(/[<>&"']/g, '_');
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  const files: Files = {
    '[Content_Types].xml': strToU8(xml + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'),
    '_rels/.rels': strToU8(xml + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    [ROOT_MODEL]: writeModel(mesh, xml),
    [OBJECTS]: strToU8(`${xml}<config>
  <object id="1">
    <metadata key="name" value="${title}"/>
    <metadata key="extruder" value="1"/>
  </object>
  <plate>
    <metadata key="plater_id" value="1"/>
    <model_instance>
      <metadata key="object_id" value="1"/>
      <metadata key="instance_id" value="0"/>
    </model_instance>
  </plate>
</config>`),
  };
  // Only used for the preview. Studio slices with its own preset.
  const layerHeight = Number(height);
  const shell = (layers: number, thickness: number) => Math.max(layers, Math.ceil(thickness / layerHeight - 1e-9));
  const settings: PrintSettings = {
    layerHeight, firstLayerHeight: 0.2, outerWidth: 0.42, innerWidth: 0.45, walls: 2,
    topLayers: shell(5, 1), bottomLayers: shell(3, 0), infill: 0.15, minSparseArea: 15, elephantFoot: 0.15,
    filamentDiameter: 1.75, flow: 0.98,
  };
  return { files, config, parts: [mesh], plate: 1, settings, warnings: [] };
}

function writeModel({ verts, tris }: Mesh, xml: string): Uint8Array {
  // Studio only reads the settings of files that say they come from Studio.
  const chunks = [xml + '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">\n' +
    '<metadata name="Application">BambuStudio-02.09.02.65</metadata>\n<metadata name="BambuStudio:3mfVersion">1</metadata>\n' +
    '<resources>\n<object id="1" type="model">\n<mesh>\n<vertices>\n'];
  for (let i = 0; i < verts.length; i += 3) chunks.push(`<vertex x="${verts[i]}" y="${verts[i + 1]}" z="${verts[i + 2]}"/>\n`);
  chunks.push('</vertices>\n<triangles>\n');
  for (let i = 0; i < tris.length; i += 3) chunks.push(`<triangle v1="${tris[i]}" v2="${tris[i + 1]}" v3="${tris[i + 2]}"/>\n`);
  chunks.push('</triangles>\n</mesh>\n</object>\n</resources>\n<build>\n<item objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0" printable="1"/>\n</build>\n</model>\n');
  return strToU8(chunks.join(''));
}

// ---------------------------------------------------------------- writing

/** Spools in the order they first appear, and the cycle as indices into them. */
export function spoolsFor(cycle: string[]): { spools: string[]; order: number[] } {
  const colours = cycle.map((c) => c.toUpperCase());
  if (colours.length < 2 || colours.some((c, i) => c === colours[(i + 1) % colours.length]))
    throw new NopurgeError('Use at least two colours, and no colour twice in a row (the last one is followed by the first).');
  const spools = [...new Set(colours)];
  return { spools, order: colours.map((c) => spools.indexOf(c)) };
}

/** The project with one filament per spool, purging off and a filament change at each swap. */
export function writeProject(project: Project, spools: string[], swaps: Swap[], tops: ArrayLike<number>): Uint8Array {
  const files = { ...project.files };
  files[CONFIG] = strToU8(JSON.stringify(withSpools(project.config, spools), null, 4));
  files[OBJECTS] = strToU8(text(files, OBJECTS)
    .replace(/(key="extruder" value=")\d+/g, '$11')
    .replace(/\s*<metadata key="filament_maps"[^>]*>/g, ''));
  files[LAYER_CHANGES] = strToU8(layerChanges(text(files, LAYER_CHANGES), project.plate, spools, swaps, tops));
  return zipSync(files, { level: 1 });
}

export function withSpools(source: Config, spools: string[]): Config {
  const config = { ...source };
  const before = [config.filament_colour].flat().length, n = spools.length;

  // Every spool gets a copy of the settings of the project's first filament. Settings hold one
  // value per filament, or several (one per nozzle type).
  for (const key of filamentKeys) {
    const value = config[key];
    if (Array.isArray(value) && value.length && value.length % before === 0) {
      const first = value.slice(0, value.length / before);
      config[key] = spools.flatMap(() => first);
    }
  }
  if (Array.isArray(config.filament_dev_value_count)) // entries look like "setting:4,4"
    config.filament_dev_value_count = config.filament_dev_value_count.map((entry) => {
      const [key, counts] = entry.split(':');
      return `${key}:${spools.map(() => counts.split(',')[0]).join(',')}`;
    });
  if (Array.isArray(config.filament_self_index)) {
    const each = config.filament_self_index.length / before;
    config.filament_self_index = spools.flatMap((_, i) => Array<string>(each).fill(String(i + 1)));
  }
  config.filament_colour = spools;
  config.filament_multi_colour = spools;

  // Purging off. The matrix only matters if someone turns purging back on in Studio.
  config.enable_prime_tower = '0';
  config.flush_multiplier = Array.isArray(config.flush_multiplier) ? config.flush_multiplier.map(() => '0') : ['0'];
  config.flush_volumes_matrix = spools.flatMap((_, a) => spools.map((_, b) => (a === b ? '0' : '280')));
  config.flush_volumes_vector = Array<string>(n * 2).fill('140');

  // One entry for the print settings, one per filament, one for the printer. Studio resets any
  // setting that differs from its preset and isn't listed here when it opens the project.
  for (const key of ['different_settings_to_system', 'inherits_group']) {
    const list = config[key];
    if (Array.isArray(list)) config[key] = [list[0] ?? '', ...spools.map(() => list[1] ?? ''), list[before + 1] ?? ''];
  }
  const different = (config.different_settings_to_system as string[] | undefined) ?? Array<string>(n + 2).fill('');
  different[0] = [...new Set([...different[0].split(';').filter(Boolean), 'enable_prime_tower'])].sort().join(';');
  config.different_settings_to_system = different;
  return config;
}

/** Keeps pauses and custom G-code already in the project, and replaces its filament changes. */
function layerChanges(existing: string, plate: number, spools: string[], swaps: Swap[], tops: ArrayLike<number>): string {
  const own = [...existing.matchAll(/<plate>(.*?)<\/plate>/gs)].find((m) => m[1].includes(`<plate_info id="${plate}"`))?.[1] ?? '';
  const layers = [...own.matchAll(/<layer\b[^>]*\/>/g)].map((m) => m[0]).filter((l) => !l.includes(`type="${TOOL_CHANGE}"`));
  for (const s of swaps)
    layers.push(`<layer top_z="${+tops[s.layer].toFixed(4)}" type="${TOOL_CHANGE}" extruder="${s.colour + 1}" color="${spools[s.colour]}" extra="" gcode="tool_change"/>`);
  const z = (l: string) => Number(l.match(/top_z="([^"]+)"/)?.[1]);
  layers.sort((a, b) => z(a) - z(b));
  return `<?xml version="1.0" encoding="utf-8"?>\n<custom_gcodes_per_layer>\n<plate>\n<plate_info id="${plate}"/>\n${layers.join('\n')}\n<mode value="MultiAsSingle"/>\n</plate>\n</custom_gcodes_per_layer>\n`;
}
