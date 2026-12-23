// Runs the slow work off the page's main thread. One worker handles one model.

import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { NopurgeError } from './core/errors.ts';
import { estimate, loadManifold, type Estimate } from './core/estimate.ts';
import { readStl } from './core/mesh.ts';
import { projectFromStl, readProject, writeProject, type Project, type StlHeight } from './core/project.ts';
import { SAMPLES } from './core/shapes.ts';
import type { Swap } from './core/bleed.ts';

export type Source = { name: string; height: StlHeight } & ({ sample: keyof typeof SAMPLES } | { file: File });
export type Request = { kind: 'load'; source: Source } | { kind: 'write'; spools: string[]; swaps: Swap[] };
export type Reply =
  | { kind: 'progress'; share: number }
  | { kind: 'loaded'; estimate: Estimate; warnings: string[]; layerHeight: number }
  | { kind: 'written'; bytes: Uint8Array<ArrayBuffer> }
  | { kind: 'error'; message: string };

const send = (reply: Reply, transfer: Transferable[] = []) => postMessage(reply, { transfer });
let project: Project, tops: Float32Array;

async function load(source: Source) {
  if ('sample' in source) project = projectFromStl(SAMPLES[source.sample](), source.name, source.height);
  else {
    const bytes = new Uint8Array(await source.file.arrayBuffer());
    project = /\.stl$/i.test(source.name) ? projectFromStl(readStl(bytes), source.name, source.height) : readProject(bytes);
  }
  send({ kind: 'progress', share: 0.1 });
  const wasm = await loadManifold({ locateFile: () => wasmUrl });
  const e = estimate(wasm, project.parts, project.settings, (share) => send({ kind: 'progress', share: 0.1 + share * 0.9 }));
  tops = e.tops.slice();
  send({ kind: 'loaded', estimate: e, warnings: project.warnings, layerHeight: project.settings.layerHeight },
    [e.tops.buffer, e.starts.buffer, e.wallSegments.buffer, e.flats.buffer]);
}

onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    if (data.kind === 'load') await load(data.source);
    else {
      const bytes = writeProject(project, data.spools, data.swaps, tops) as Uint8Array<ArrayBuffer>;
      send({ kind: 'written', bytes }, [bytes.buffer]);
    }
  } catch (error) {
    if (!(error instanceof NopurgeError)) console.error(error);
    send({ kind: 'error', message: error instanceof NopurgeError ? error.message : "Something went wrong reading this model. If it opens in Bambu Studio, please report it on GitHub." });
  }
};
