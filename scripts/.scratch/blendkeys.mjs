// Which blend-related params do the two-layer materials of a map actually set?
//   node --max-old-space-size=16384 scripts/.scratch/blendkeys.mjs ancient
import path from 'node:path';
import fs from 'node:fs';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';

const slug = process.argv[2] || 'ancient';
const root = `server/data/cs3d/raw/maps/${slug}/world/maps`;
const dir = path.join(root, fs.readdirSync(root)[0]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
const doc = await io.read(`${dir}/world.glb`);
const shaders = new Map();
const keys = new Map();
const seen = new Set();
const t4 = { n: 0, w: 0, wNon0: 0 };
for (const m of doc.getRoot().listMaterials()) {
  const v = m.getExtras()?.vmat;
  if (!v || seen.has(v.Name)) continue;
  seen.add(v.Name);
  const T = v.TextureParams || {};
  const I = v.IntParams || {};
  const layered = T.g_tColor2 || T.g_tColorB || T.g_tLayer2Color || I.F_LAYERS >= 1 || /blend/.test(v.ShaderName);
  if (!layered || /unlit|effects/.test(v.ShaderName)) continue;
  shaders.set(v.ShaderName, (shaders.get(v.ShaderName) || 0) + 1);
  for (const [k, val] of Object.entries({ ...v.FloatParams, ...v.IntParams })) {
    if (!/Blend|Height|Softness|UVSet|Mask|LAYER|NEW|Combine|Replace|Overlay|VertexColor/i.test(k)) continue;
    const key = `${v.ShaderName.replace('.vfx', '')} ${k}`;
    const e = keys.get(key) || { n: 0, vals: new Map() };
    e.n++;
    e.vals.set(val, (e.vals.get(val) || 0) + 1);
    keys.set(key, e);
  }
  for (const k of Object.keys(T)) {
    const key = `${v.ShaderName.replace('.vfx', '')} tex ${k}`;
    const e = keys.get(key) || { n: 0, vals: new Map() };
    e.n++;
    keys.set(key, e);
  }
}
for (const mesh of doc.getRoot().listMeshes()) for (const p of mesh.listPrimitives()) {
  const a = p.getAttribute('_TEXCOORD_4');
  if (!a) continue;
  const el = [];
  for (let i = 0; i < a.getCount(); i++) {
    a.getElement(i, el);
    t4.n++;
    t4.w += el[3];
    if (el[3] > 0.01) t4.wNon0++;
  }
}
console.log('shaders', Object.fromEntries(shaders));
for (const [k, e] of [...keys].sort()) {
  const top = [...e.vals].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([v, n]) => `${v}×${n}`).join(' ');
  console.log(`${k.padEnd(70)} ${String(e.n).padStart(4)}  ${top}`);
}
console.log(`t4.w mean ${(t4.w / Math.max(1, t4.n)).toFixed(3)}, nonzero ${Math.round((100 * t4.wNon0) / Math.max(1, t4.n))}% of ${t4.n}`);
