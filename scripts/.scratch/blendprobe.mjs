// What does a two-layer world material actually carry? Params, vertex paint
// (TEXCOORD_4 xyzw, COLOR_0), and the channels of its textures.
//
//   node --max-old-space-size=16384 scripts/.scratch/blendprobe.mjs ancient "regex"

import path from 'node:path';
import fs from 'node:fs';
import sharp from 'sharp';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';

const slug = process.argv[2] || 'ancient';
const WANT = new RegExp(process.argv[3] || 'blend_wall_stone_04', 'i');
const root = `server/data/cs3d/raw/maps/${slug}/world/maps`;
const dir = path.join(root, fs.readdirSync(root)[0]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
const doc = await io.read(`${dir}/world.glb`);
const png = (v) => (v ? path.join(dir, path.basename(String(v)).replace(/\.vtex$/i, '.png')) : null);
async function stats(file) {
  if (!file || !fs.existsSync(file)) return 'n/a';
  const st = await sharp(file, { limitInputPixels: false }).stats();
  return st.channels.map((s, i) => `${'rgba'[i]} ${s.mean.toFixed(0)}±${s.stdev.toFixed(0)} [${s.min}..${s.max}]`).join('  ');
}
const seen = new Set();
const prims = new Map();
for (const mesh of doc.getRoot().listMeshes()) for (const p of mesh.listPrimitives()) {
  const v = p.getMaterial()?.getExtras()?.vmat;
  if (!v || !WANT.test(v.Name)) continue;
  if (!prims.has(v.Name)) prims.set(v.Name, []);
  prims.get(v.Name).push(p);
}
for (const m of doc.getRoot().listMaterials()) {
  const v = m.getExtras()?.vmat;
  if (!v || !WANT.test(v.Name) || seen.has(v.Name)) continue;
  seen.add(v.Name);
  console.log(`\n== ${v.Name}  (${v.ShaderName})`);
  const keep = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !/^g_vTexCoordXform|Expression/.test(k)));
  console.log('  ints  ', JSON.stringify(keep(v.IntParams)));
  console.log('  floats', JSON.stringify(keep(v.FloatParams)));
  console.log('  vecs  ', JSON.stringify(keep(v.VectorParams)));
  for (const [k, t] of Object.entries(v.TextureParams || {})) console.log(`  ${k.padEnd(22)} ${path.basename(String(t))}\n      ${await stats(png(t))}`);
  const ps = prims.get(v.Name) || [];
  const acc = { n: 0, sx: 0, sy: 0, sz: 0, sw: 0, minx: 9, maxx: -9, minw: 9, maxw: -9, c: [0, 0, 0, 0], hist: new Array(11).fill(0) };
  const names = new Set();
  for (const p of ps) {
    for (const s of p.listSemantics()) names.add(s);
    const t4 = p.getAttribute('_TEXCOORD_4') || p.getAttribute('TEXCOORD_4');
    const col = p.getAttribute('COLOR_0');
    const n = p.getAttribute('POSITION').getCount();
    const el = [], ce = [];
    for (let i = 0; i < n; i++) {
      if (t4) {
        t4.getElement(i, el);
        acc.sx += el[0]; acc.sy += el[1] || 0; acc.sz += el[2] || 0; acc.sw += el[3] ?? 0;
        acc.minx = Math.min(acc.minx, el[0]); acc.maxx = Math.max(acc.maxx, el[0]);
        acc.minw = Math.min(acc.minw, el[3] ?? 0); acc.maxw = Math.max(acc.maxw, el[3] ?? 0);
        acc.hist[Math.max(0, Math.min(10, Math.round(el[0] * 10)))]++;
      }
      if (col) { col.getElement(i, ce); for (let k = 0; k < 4; k++) acc.c[k] += ce[k] ?? 1; }
      acc.n++;
    }
  }
  console.log(`  prims ${ps.length}, verts ${acc.n}, attrs ${[...names].join(',')}`);
  if (acc.n) {
    console.log(`  t4 mean x ${(acc.sx / acc.n).toFixed(3)} y ${(acc.sy / acc.n).toFixed(3)} z ${(acc.sz / acc.n).toFixed(3)} w ${(acc.sw / acc.n).toFixed(3)}; x [${acc.minx.toFixed(2)}..${acc.maxx.toFixed(2)}] w [${acc.minw.toFixed(2)}..${acc.maxw.toFixed(2)}]`);
    console.log(`  t4.x hist ${acc.hist.map((h) => Math.round((100 * h) / acc.n)).join(' ')}`);
    console.log(`  color mean ${acc.c.map((c) => (c / acc.n).toFixed(3)).join(' ')}`);
  }
}
