// ---------------------------------------------------------------------------
// scripts/lib/mapSight.mjs
// A map's sight test under node: the pack's collision (phys.glb), the band
// light stops at (solid + entity, src/cs3d/mapLoader.js LIGHT_SOLID), through
// the same ray world the duel's own finder sights with (src/cs3d/rayWorld.js,
// `flash: true`). Returns `(a, b) => true` when nothing solid is between two
// Source points.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import { createRayWorld } from '../../src/cs3d/rayWorld.js';
import { cs3dMap } from '../../shared/cs3d/maps.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Must match src/cs3d/mapLoader.js LIGHT_SOLID. */
const LIGHT_SOLID = new Set(['solid', 'entity']);

/** The pack folder for a library map code ('DD2' -> 'dust2'), or ''. */
export function packSlug(code) {
  return cs3dMap(code)?.slug || '';
}

/** Is this map's collision on disk? */
export function hasMapSight(code) {
  const slug = packSlug(code);
  return !!slug && fs.existsSync(path.join(ROOT, 'server', 'data', 'cs3d', 'pack', slug, 'phys.glb'));
}

/**
 * @param {string} code  library map code or pack slug
 * @returns {Promise<{ sight: (a, b) => boolean, triangles: number }>}
 */
export async function loadMapSight(code) {
  const slug = packSlug(code) || code;
  const file = path.join(ROOT, 'server', 'data', 'cs3d', 'pack', slug, 'phys.glb');
  if (!fs.existsSync(file)) throw new Error(`no packed collision for "${slug}" (${file})`);
  await MeshoptDecoder.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const doc = await io.read(file);
  const tris = [];
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const kind = node.getExtras()?.kind || 'solid';
    if (!LIGHT_SOLID.has(kind)) continue;
    const m = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      const idx = prim.getIndices();
      const count = idx ? idx.getCount() : pos.getCount();
      const v = [0, 0, 0];
      for (let i = 0; i < count; i++) {
        pos.getElement(idx ? idx.getScalar(i) : i, v);
        tris.push(
          m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12],
          m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13],
          m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14]
        );
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(tris), 3));
  const bvh = new MeshBVH(geo, { targetLeafSize: 8 });
  const triangles = tris.length / 9;
  const collider = { bvh, triangles, ranges: { light: [[0, triangles]] } };
  const rays = createRayWorld(collider, null, { flash: true, Ray: THREE.Ray });
  return { sight: (a, b) => !rays.trace(a, b), triangles };
}
