import { NopurgeError } from './errors.ts';

/** Triangles with shared vertices, in mm. `verts` holds xyz triples, `tris` vertex index triples. */
export type Mesh = { verts: Float32Array; tris: Uint32Array };

export function bounds(meshes: Mesh[]) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const { verts } of meshes)
    for (let i = 0; i < verts.length; i++) {
      const c = i % 3, v = verts[i];
      if (v < min[c]) min[c] = v;
      if (v > max[c]) max[c] = v;
    }
  return { min, max };
}

export function translate(mesh: Mesh, by: number[]) {
  for (let i = 0; i < mesh.verts.length; i++) mesh.verts[i] += by[i % 3];
}

/** Merge corners that sit at exactly the same position, so neighbouring triangles share vertices. */
export function weld(corners: Float32Array): Mesh {
  const count = corners.length / 3;
  let size = 1024;
  while (size < count * 2) size *= 2;
  const table = new Int32Array(size).fill(-1);
  const bits = new Int32Array(corners.buffer, corners.byteOffset, corners.length);
  const verts = new Float32Array(corners.length);
  const tris = new Uint32Array(count);
  let n = 0;
  for (let i = 0; i < count; i++) {
    const x = corners[i * 3] + 0, y = corners[i * 3 + 1] + 0, z = corners[i * 3 + 2] + 0; // + 0 turns -0 into 0
    let slot = (Math.imul(bits[i * 3] << 1, 73856093) ^ Math.imul(bits[i * 3 + 1] << 1, 19349663) ^ Math.imul(bits[i * 3 + 2] << 1, 83492791));
    slot = (slot ^ (slot >>> 15)) & (size - 1);
    let v = table[slot];
    while (v >= 0 && (verts[v * 3] !== x || verts[v * 3 + 1] !== y || verts[v * 3 + 2] !== z)) {
      slot = (slot + 1) & (size - 1);
      v = table[slot];
    }
    if (v < 0) {
      v = table[slot] = n++;
      verts[v * 3] = x; verts[v * 3 + 1] = y; verts[v * 3 + 2] = z;
    }
    tris[i] = v;
  }
  // Triangles that collapsed to a line or a point add nothing.
  let kept = 0;
  for (let t = 0; t < count; t += 3) {
    const a = tris[t], b = tris[t + 1], c = tris[t + 2];
    if (a === b || b === c || c === a) continue;
    tris[kept++] = a; tris[kept++] = b; tris[kept++] = c;
  }
  return { verts: verts.slice(0, n * 3), tris: tris.slice(0, kept) };
}

export function readStl(bytes: Uint8Array): Mesh {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.length >= 84 ? view.getUint32(80, true) : 0;
  let corners: Float32Array;
  // Some binary files start with "solid" too, so trust the size, not the first word.
  if (count > 0 && bytes.length >= 84 + count * 50) {
    corners = new Float32Array(count * 9);
    for (let t = 0; t < count; t++)
      for (let k = 0; k < 9; k++) corners[t * 9 + k] = view.getFloat32(84 + t * 50 + 12 + k * 4, true);
  } else {
    const values: number[] = [];
    for (const m of new TextDecoder().decode(bytes).matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g))
      values.push(+m[1], +m[2], +m[3]);
    corners = new Float32Array(values);
  }
  if (!corners.length || corners.length % 9 || !corners.every(Number.isFinite))
    throw new NopurgeError("This STL has no readable triangles. Try exporting it again.");
  return weld(corners);
}

export function writeStl({ verts, tris }: Mesh): Uint8Array {
  const count = tris.length / 3;
  const out = new Uint8Array(84 + count * 50);
  const view = new DataView(out.buffer);
  view.setUint32(80, count, true);
  for (let t = 0; t < count; t++)
    for (let k = 0; k < 3; k++)
      for (let c = 0; c < 3; c++)
        view.setFloat32(84 + t * 50 + 12 + k * 12 + c * 4, verts[tris[t * 3 + k] * 3 + c], true);
  return out;
}
