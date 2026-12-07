// ---------------------------------------------------------------------------
// src/cs3d/mapLoader.js
// Streams a map pack (scripts/cs3d-pack.mjs, v2) into a three.js scene:
//
//   1. manifest.json          materials, spawns, sun, group list (tiny)
//   2. phys.glb               collision mesh → BVH for walking, and a flat
//                             grey stand-in so the map is walkable at once
//   3. geo/gNN.glb, in order  meshopt geometry, biggest surfaces first, four
//                             fetches in flight; every tile goes into the
//                             BatchedMesh of its material
//   4. sky3d/gNN.glb          the 3D skybox, same shape, drawn ×16 about the
//                             sky camera
//   5. tex.bin + lightmap.webp   streamed by MaterialLibrary alongside
//
// One BatchedMesh per material is the whole performance story: one pipeline
// bind per material, one culled draw per tile, and the CPU no longer walks
// two thousand meshes a frame. Tiles are added as they arrive; the batch is
// sized up front from the manifest's per-material totals.
//
// Nothing here knows about Source axes: the pack is already in scene units.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { MeshBVH } from 'three-mesh-bvh';
import { MaterialLibrary } from './materials.js';
import { normalizeTileArrays, tileRecords, tintIsMasked } from './tileData.js';
import { decodeRgbeAdd, RGBE_BYTES } from '../../shared/cs3d/rgbe.js';
import { packFetch, packFetchOk, packFetchStats } from './packFetch.js';
import { createStaticBundle } from './threePatches.js';

export const PACK_VERSION = 2;
/** Tiles in flight: a browser opens six connections per host, and these share them. */
const GEO_CONCURRENCY = 6;
/**
 * Tiles this close to the camera are drawn even when outside the view
 * frustum. The WebGPU backend renders the shadow pass with the visibility
 * the main camera computed (r169 never calls onBeforeShadow), so a wall
 * behind the player would otherwise stop casting the shadow that falls in
 * front of them. Cheap: these tiles are clipped after the vertex stage.
 */
const SHADOW_KEEP_RADIUS = 1800;

/** Where the packs live: VITE_CS3D_ASSET_BASE, else the API host's /api/cs3d. */
/** Pack files are immutable; the manifest's timestamp versions every URL. */
export function packVersionQuery(manifest) {
  return `?v=${encodeURIComponent(manifest?.generated || String(manifest?.version ?? ''))}`;
}

export function assetBase() {
  const explicit = import.meta.env?.VITE_CS3D_ASSET_BASE;
  if (explicit) return String(explicit).replace(/\/$/, '');
  return `${String(import.meta.env?.VITE_API_URL || '').replace(/\/$/, '')}/api/cs3d`;
}

/** Collision kinds a player body collides with (grenadeclip is for nades only). */
const WALK_SOLID = new Set(['solid', 'playerclip', 'sky', 'ladder', 'entity']);
/**
 * ...and what a thrown grenade collides with. The two sets differ in BOTH
 * directions and neither difference is cosmetic: `playerclip` fences a player
 * and lets utility sail over it (half the lineups in the game depend on that),
 * while `grenadeclip` is the mapper's invisible wall for utility alone, which a
 * player walks straight through. Nuke ships 13,564 playerclip triangles and
 * 2,504 grenadeclip ones, so handing a grenade the walk hull would bounce it
 * off thin air and handing it the drawn world would let it through the very
 * brushes placed to stop it.
 *
 * `sky` is the other invisible lid: `tools/toolsskybox`, the box that roofs
 * the playable area. Players walk into it; grenades pass through. CS2's nade
 * mask does not include CONTENTS_SKY, which is why a jumpthrow into open sky
 * does not bounce off the atmosphere.
 */
const NADE_SOLID = new Set(['solid', 'entity', 'grenadeclip']);
/**
 * ...and the ones that also stop light. `playerclip` and `sky` are tool brushes
 * — a movement boundary and the lid the sky is drawn through — and neither
 * casts a shadow in the game either; `ladder` is a climb volume, not a ladder.
 */
const LIGHT_SOLID = new Set(['solid', 'entity']);

/**
 * The map's baked light on a lattice: an ambient cube per cell, which is how
 * CS2 lights everything that moves. cs3d-pack resamples the game's own
 * `env_light_probe_volume` atlas into this (see bakeProbeGrid) because a
 * player cannot carry a per-vertex bake the way a crate can.
 *
 * Values are HDR, stored RGBE, in SCENE axis order (+x, −x, +y up, −y, +z, −z)
 * so nothing here converts frames. `sample` reads trilinearly — a body walking
 * a corridor should brighten smoothly at the door, not step at each cell.
 */
class ProbeGrid {
  constructor(meta, buffer) {
    this.min = meta.min;
    this.cell = meta.cell;
    this.dims = meta.dims;
    this.data = new Uint8Array(buffer);
    this.stride = 6 * RGBE_BYTES;
  }

  /**
   * The ambient cube at a scene-space point, into `out` (18 floats: six RGB
   * triples in the axis order above).
   */
  sample(x, y, z, out) {
    const [dx, dy, dz] = this.dims;
    const gx = Math.min(dx - 1, Math.max(0, (x - this.min[0]) / this.cell));
    const gy = Math.min(dy - 1, Math.max(0, (y - this.min[1]) / this.cell));
    const gz = Math.min(dz - 1, Math.max(0, (z - this.min[2]) / this.cell));
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const z0 = Math.floor(gz);
    const fx = gx - x0;
    const fy = gy - y0;
    const fz = gz - z0;
    for (let i = 0; i < 18; i++) out[i] = 0;
    const d = this.data;
    for (let k = 0; k < 8; k++) {
      const w = (k & 1 ? fx : 1 - fx) * (k & 2 ? fy : 1 - fy) * (k & 4 ? fz : 1 - fz);
      if (w <= 0) continue;
      const cx = Math.min(dx - 1, x0 + (k & 1 ? 1 : 0));
      const cy = Math.min(dy - 1, y0 + (k & 2 ? 1 : 0));
      const cz = Math.min(dz - 1, z0 + (k & 4 ? 1 : 0));
      let o = ((cz * dy + cy) * dx + cx) * this.stride;
      for (let c = 0; c < 6; c++, o += RGBE_BYTES) decodeRgbeAdd(d, o, w, out, c * 3);
    }
    return out;
  }
}

export { tintIsMasked };

/** Positions of a (possibly quantized) mesh in world space as float32, plus a copied index. */
function worldFloatGeometry(mesh) {
  const src = mesh.geometry;
  const pos = src.getAttribute('position');
  const n = pos.count;
  const out = new Float32Array(n * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    v.set(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(mesh.matrixWorld);
    out[i * 3] = v.x;
    out[i * 3 + 1] = v.y;
    out[i * 3 + 2] = v.z;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(out, 3));
  if (src.index) g.setIndex(src.index.clone());
  return g;
}

/**
 * `new MeshBVH(geometry, options)`, built in a worker (bvh.worker.js): Inferno's
 * collision tree took 0.8 s on the main thread, a freeze early in every load.
 * The worker gets a copy of the positions and index and sends the tree back.
 * Built here instead if the worker cannot start or fails.
 * @param {THREE.BufferGeometry} geometry  indexed, position only
 * @param {object} options  MeshBVH options; plain data
 * @returns {Promise<MeshBVH>}
 */
function buildBvhOffthread(geometry, options) {
  const here = () => new MeshBVH(geometry, options);
  let worker;
  try {
    worker = new Worker(new URL('./bvh.worker.js', import.meta.url), { type: 'module' });
  } catch {
    return Promise.resolve(here());
  }
  return new Promise((resolve) => {
    const done = (bvh) => {
      worker.terminate();
      resolve(bvh);
    };
    const fallback = (why) => {
      console.warn('cs3d: collision BVH worker failed, building on the main thread', why);
      done(here());
    };
    worker.onerror = (e) => fallback(e?.message || 'worker error');
    worker.onmessageerror = () => fallback('message error');
    worker.onmessage = (e) => {
      const { ok, data, error } = e.data || {};
      if (!ok) return fallback(error);
      try {
        done(MeshBVH.deserialize(data, geometry, { setIndex: !!data.index }));
      } catch (err) {
        fallback(err?.message || err);
      }
    };
    worker.postMessage({ id: 1, position: geometry.getAttribute('position').array, index: geometry.index?.array || null, options });
  });
}

/**
 * Workers that parse and normalize geometry groups (tile.worker.js), so the
 * main thread only fetches the bytes and copies finished tiles into batches.
 * A job goes to the worker with the fewest in hand.
 *
 * `run()` rejects when a worker fails; the loader's second pass then fetches
 * that group again and does it on the main thread. A worker that fails before
 * it ever answered (it could not load) takes the pool down, and every later
 * group is done on the main thread from the start.
 */
class TileWorkers {
  /**
   * @param {number} count
   * @param {{ materials: object[], probeAmbient: boolean }} init
   */
  constructor(count, init) {
    this.dead = false;
    this.slots = [];
    this.jobs = new Map();
    this.nextId = 1;
    for (let i = 0; i < count; i++) {
      let w;
      try {
        w = new Worker(new URL('./tile.worker.js', import.meta.url), { type: 'module' });
      } catch {
        break;
      }
      const slot = { w, busy: 0, answered: false };
      w.onmessage = (e) => {
        const { id, ok, tiles, error } = e.data || {};
        const job = this.jobs.get(id);
        if (!job) return;
        this.jobs.delete(id);
        slot.busy--;
        slot.answered = true;
        if (ok) job.resolve(tiles);
        else job.reject(new Error(error));
      };
      w.onerror = (e) => {
        if (!slot.answered) this.dead = true;
        this._failSlot(slot, e?.message || 'tile worker error');
      };
      w.postMessage({ type: 'init', materials: init.materials, probeAmbient: init.probeAmbient });
      this.slots.push(slot);
    }
    if (!this.slots.length) this.dead = true;
  }

  /** Whether jobs can go to the workers. */
  get usable() {
    return !this.dead && this.slots.length > 0;
  }

  /**
   * @param {ArrayBuffer} buf  the group's bytes; moved to the worker
   * @param {boolean} sky
   * @returns {Promise<object[]>} tileData.js tileRecords
   */
  run(buf, sky) {
    let slot = this.slots[0];
    for (const s of this.slots) if (s.busy < slot.busy) slot = s;
    const id = this.nextId++;
    slot.busy++;
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject, slot });
      slot.w.postMessage({ id, buf, sky }, [buf]);
    });
  }

  _failSlot(slot, why) {
    for (const [id, job] of this.jobs) {
      if (job.slot !== slot) continue;
      this.jobs.delete(id);
      job.reject(new Error(why));
    }
    slot.busy = 0;
  }

  dispose() {
    for (const s of this.slots) s.w.terminate();
    for (const job of this.jobs.values()) job.reject(new Error('disposed'));
    this.jobs.clear();
    this.slots = [];
    this.dead = true;
  }
}

/** Concatenate position-only indexed geometries into one. */
function mergePositionGeometries(list) {
  let vCount = 0;
  let iCount = 0;
  for (const g of list) {
    vCount += g.getAttribute('position').count;
    iCount += g.index ? g.index.count : g.getAttribute('position').count;
  }
  const pos = new Float32Array(vCount * 3);
  const idx = vCount > 65535 ? new Uint32Array(iCount) : new Uint16Array(iCount);
  let vo = 0;
  let io = 0;
  for (const g of list) {
    const p = g.getAttribute('position').array;
    pos.set(p, vo * 3);
    const c = g.getAttribute('position').count;
    if (g.index) {
      const src = g.index.array;
      for (let i = 0; i < src.length; i++) idx[io + i] = src[i] + vo;
      io += src.length;
    } else {
      for (let i = 0; i < c; i++) idx[io + i] = vo + i;
      io += c;
    }
    vo += c;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}

/**
 * A pack tile as BatchedMesh wants it (tileData.js normalizeTileArrays), as a
 * geometry with its bounds already set.
 * @param {THREE.Mesh} mesh  world matrix up to date
 * @param {THREE.Color|null} tint  the masked tint, or null
 */
export function normalizeTile(mesh, wantColor, tint, wantAmb, mat = null) {
  return geometryFromTile(normalizeTileArrays(mesh, wantColor, tint ? [tint.r, tint.g, tint.b] : null, wantAmb, mat));
}

/** Tile arrays (tileData.js) as a geometry, bounds included, so BatchedMesh takes them as given. */
function geometryFromTile(t) {
  const g = new THREE.BufferGeometry();
  for (const a of t.attrs) g.setAttribute(a.name, new THREE.BufferAttribute(a.array, a.itemSize, a.normalized));
  if (t.box) {
    const b = t.box;
    const s = t.sphere;
    g.boundingBox = new THREE.Box3(new THREE.Vector3(b[0], b[1], b[2]), new THREE.Vector3(b[3], b[4], b[5]));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(s[0], s[1], s[2]), s[3]);
  }
  g.setIndex(new THREE.BufferAttribute(t.index, 1));
  return g;
}

/**
 * BatchedMesh whose per-tile culling keeps a radius of tiles around the
 * camera alive regardless of the frustum (see SHADOW_KEEP_RADIUS).
 */
class TileBatch extends THREE.BatchedMesh {
  constructor(maxInstances, maxVerts, maxIdx, material) {
    super(maxInstances, maxVerts, maxIdx, material);
    this.isTileBatch = true;
    // Map geometry: three's per-draw refresh runs only when something it reads
    // changed (threePatches.js patchStaticRefresh).
    this.cs3dStatic = true;
    // Never moved: the matrix stays identity, and the world matrix is worked
    // out once from the parent (the sky3d group is placed once, too) rather
    // than recomposed on every render call.
    this.matrixAutoUpdate = false;
    this.matrixWorldNeedsUpdate = true;
    this.keepRadius = SHADOW_KEEP_RADIUS;
    this._camPos = new THREE.Vector3();
    this._sph = new THREE.Sphere();
    this._mat = new THREE.Matrix4();
    this._frustum = new THREE.Frustum();
    this._proj = new THREE.Matrix4();
    this._tileSpheres = new Float32Array(Math.max(1, maxInstances) * 4);
    // World AABB per instance (minxyz/maxxyz). Sphere tests on long tiles
    // (chainlink, ducts) overlap walls metres away; the box does not.
    this._tileBoxes = new Float32Array(Math.max(1, maxInstances) * 6);
    this._aabb = new THREE.Box3();
    this._pt = new THREE.Vector3();
    this._viewFp = new Float32Array(32);
    this._viewFpPrev = new Float32Array(32);
    this._lastIndirect = new Uint32Array(0);
    this._lastCullCount = -1;
    this._cullDirty = true;
    /** Bumped whenever the draw list is rebuilt; a recorded bundle of it is then stale. */
    this.cs3dDrawVersion = 0;
    /** Sphere around every tile, in the batch's own space; see worldSphere(). */
    this._union = new THREE.Sphere();
    this._unionDirty = true;
    this._worldSphere = new THREE.Sphere();
    // Front-to-back sorting is a per-frame sort of every tile for a modest
    // overdraw win; the culling is what matters here.
    this.sortObjects = false;
  }

  addInstance(geometryId) {
    const id = super.addInstance(geometryId);
    // r169's addInstance does not mark the draw list stale. The culled path
    // rebuilds it whenever the view moves, so it never showed; an unculled
    // (bundled) batch would keep drawing the tiles it had on its first frame.
    this._visibilityChanged = true;
    return id;
  }

  setTileVisible(iid, vis) {
    const di = this._drawInfo[iid];
    if (!di || di.visible === vis) return;
    di.visible = vis;
    this._cullDirty = true;
    // ...and for the unculled path (bundled batches), BatchedMesh's own flag.
    this._visibilityChanged = true;
  }

  cacheTileSphere(iid, gid) {
    this.getBoundingSphereAt(gid, this._sph);
    this.getMatrixAt(iid, this._mat);
    if (!this._mat.equals(_IDENTITY)) this._sph.applyMatrix4(this._mat);
    const need = (iid + 1) * 4;
    if (this._tileSpheres.length < need) {
      const next = new Float32Array(need * 2);
      next.set(this._tileSpheres);
      this._tileSpheres = next;
    }
    const o = iid * 4;
    this._tileSpheres[o] = this._sph.center.x;
    this._tileSpheres[o + 1] = this._sph.center.y;
    this._tileSpheres[o + 2] = this._sph.center.z;
    this._tileSpheres[o + 3] = this._sph.radius;

    const box = this._aabb;
    let local = false;
    if (typeof this.getBoundingBoxAt === 'function') {
      this.getBoundingBoxAt(gid, box);
      local = Number.isFinite(box.min.x) && !box.isEmpty();
    }
    if (!local) {
      box.makeEmpty();
      const range = this._drawRanges?.[gid];
      const pos = this.geometry?.getAttribute('position');
      if (range && pos && range.count > 0) {
        const arr = pos.array;
        const stride = pos.itemSize;
        const ia = this.geometry.index?.array;
        const end = range.start + range.count;
        for (let i = range.start; i < end; i++) {
          const vi = ia ? ia[i] : i;
          const p = vi * stride;
          box.expandByPoint(this._pt.set(arr[p], arr[p + 1], arr[p + 2]));
        }
      }
      local = !box.isEmpty();
    }
    if (!local) {
      const r = this._sph.radius;
      box.min.set(this._sph.center.x - r, this._sph.center.y - r, this._sph.center.z - r);
      box.max.set(this._sph.center.x + r, this._sph.center.y + r, this._sph.center.z + r);
    } else if (!this._mat.equals(_IDENTITY)) {
      box.applyMatrix4(this._mat);
    }
    const bNeed = (iid + 1) * 6;
    if (this._tileBoxes.length < bNeed) {
      const next = new Float32Array(bNeed * 2);
      next.set(this._tileBoxes);
      this._tileBoxes = next;
    }
    const bo = iid * 6;
    this._tileBoxes[bo] = box.min.x;
    this._tileBoxes[bo + 1] = box.min.y;
    this._tileBoxes[bo + 2] = box.min.z;
    this._tileBoxes[bo + 3] = box.max.x;
    this._tileBoxes[bo + 4] = box.max.y;
    this._tileBoxes[bo + 5] = box.max.z;
    this._cullDirty = true;
    this._unionDirty = true;
  }

  /**
   * One sphere around every tile, in world space, or null while the batch is
   * empty. The union is rebuilt only when a tile is added.
   */
  worldSphere() {
    if (this._unionDirty) {
      this._unionDirty = false;
      const u = this._union;
      u.makeEmpty();
      const sph = this._tileSpheres;
      const box = this._aabb.makeEmpty();
      const n = this._drawInfo.length;
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        const r = sph[o + 3];
        box.expandByPoint(this._pt.set(sph[o] - r, sph[o + 1] - r, sph[o + 2] - r));
        box.expandByPoint(this._pt.set(sph[o] + r, sph[o + 1] + r, sph[o + 2] + r));
      }
      if (!box.isEmpty()) {
        box.getCenter(u.center);
        let r = 0;
        for (let i = 0; i < n; i++) {
          const o = i * 4;
          const d = Math.hypot(sph[o] - u.center.x, sph[o + 1] - u.center.y, sph[o + 2] - u.center.z) + sph[o + 3];
          if (d > r) r = d;
        }
        u.radius = r;
      }
    }
    if (this._union.isEmpty()) return null;
    return this._worldSphere.copy(this._union).applyMatrix4(this.matrixWorld);
  }

  onBeforeRender(renderer, scene, camera, geometry, material) {
    if (!this.perObjectFrustumCulled) {
      // r169's WebGPU backend widens a Uint16 index to Uint32 when it first
      // uploads it (WebGPUAttributeUtils.createAttribute), which is after the
      // first draw list was built with 2-byte offsets. The culled path rebuilt
      // on the next view change; an unculled list has to be told.
      const bytes = geometry.getIndex()?.array.BYTES_PER_ELEMENT ?? 1;
      if (bytes !== this._listBytes) {
        this._listBytes = bytes;
        this._visibilityChanged = true;
      }
      if (this._visibilityChanged) this.cs3dDrawVersion++;
      return super.onBeforeRender(renderer, scene, camera, geometry, material);
    }
    const e = camera.matrixWorldInverse.elements;
    const p = camera.projectionMatrix.elements;
    this._viewFp.set(e, 0);
    this._viewFp.set(p, 16);
    let viewSame = !this._cullDirty;
    if (viewSame) {
      const a = this._viewFp;
      const b = this._viewFpPrev;
      for (let i = 0; i < 32; i++) {
        if (Math.abs(a[i] - b[i]) > 1e-6) {
          viewSame = false;
          break;
        }
      }
    }
    if (viewSame) return;

    const index = geometry.getIndex();
    const bytesPerElement = index === null ? 1 : index.array.BYTES_PER_ELEMENT;
    const drawInfo = this._drawInfo;
    const starts = this._multiDrawStarts;
    const counts = this._multiDrawCounts;
    const ranges = this._drawRanges;
    const indirect = this._indirectTexture.image.data;
    this._proj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(this.matrixWorld);
    this._frustum.setFromProjectionMatrix(this._proj, renderer.coordinateSystem);
    this._camPos.setFromMatrixPosition(camera.matrixWorld);
    const planes = this._frustum.planes;
    const sph = this._tileSpheres;
    const keepR = this.keepRadius;
    const r2 = keepR * keepR;
    const cx = this._camPos.x;
    const cy = this._camPos.y;
    const cz = this._camPos.z;
    let count = 0;
    for (let i = 0, l = drawInfo.length; i < l; i++) {
      const di = drawInfo[i];
      if (!di.visible || !di.active) continue;
      const o = i * 4;
      const x = sph[o];
      const y = sph[o + 1];
      const z = sph[o + 2];
      const r = sph[o + 3];
      let keep = true;
      for (let pi = 0; pi < 6; pi++) {
        const pl = planes[pi];
        if (pl.normal.x * x + pl.normal.y * y + pl.normal.z * z + pl.constant < -r) {
          keep = false;
          break;
        }
      }
      if (!keep && keepR > 0) {
        const dx = x - cx;
        const dy = y - cy;
        const dz = z - cz;
        const d = dx * dx + dy * dy + dz * dz;
        const reach = keepR + r;
        keep = d < reach * reach && d < r2 * 4;
      }
      if (!keep) continue;
      const gid = di.geometryIndex;
      const range = ranges[gid];
      starts[count] = range.start * bytesPerElement;
      counts[count] = range.count;
      indirect[count] = i;
      count++;
    }
    let same = count === this._lastCullCount && this._lastIndirect.length >= count;
    if (same) {
      for (let i = 0; i < count; i++) {
        if (indirect[i] !== this._lastIndirect[i]) {
          same = false;
          break;
        }
      }
    }
    if (!same) {
      if (this._lastIndirect.length < count) this._lastIndirect = new Uint32Array(Math.max(count, 8));
      this._lastIndirect.set(indirect.subarray(0, count));
      this._lastCullCount = count;
      this._indirectTexture.needsUpdate = true;
    }
    this._multiDrawCount = count;
    this._visibilityChanged = false;
    this._cullDirty = false;
    this._viewFpPrev.set(this._viewFp);
  }
}

const _cullProj = new THREE.Matrix4();
const _cullFrustum = new THREE.Frustum();
const _cullCam = new THREE.Vector3();

export class MapPack {
  /**
   * @param {object} o
   * @param {string} o.slug
   * @param {THREE.Scene} o.scene
   * @param {THREE.WebGPURenderer} o.renderer
   * @param {(p: object) => void} [o.onProgress]
   * @param {(batch: THREE.BatchedMesh) => void} [o.onBatch]  called for every batch created
   * @param {(collider: object, placeholder: THREE.Mesh) => void} [o.onPhys]
   * @param {number} [o.lightmapIntensity]
   * @param {number} [o.textureScale]  texture quality: 1 as packed, 0.5 medium, 0.25 low (shrunk at decode)
   */
  constructor({ slug, scene, renderer, onProgress, onBatch, onPhys, onWorldChanged, lightmapIntensity, textureScale = 1 }) {
    this.slug = slug;
    this.textureScale = textureScale;
    this.scene = scene;
    this.renderer = renderer;
    this.onProgress = onProgress || (() => {});
    this.onBatch = onBatch || (() => {});
    this.onPhys = onPhys || (() => {});
    // Tiles arrived or a material got its textures: anything cached off the
    // world (the shadow map) is stale.
    this.onWorldChanged = onWorldChanged || (() => {});
    this.lightmapIntensity = lightmapIntensity;
    /** {toSun, color, intensity} for the world's analytic sun; set by main before load(). */
    this.sun = null;
    /** TSL float that shades the world's sun term (bodyShadows.js); set before load(). */
    this.sunShade = null;
    /** The occlusion pass's switch (ambientOcclusion.js `share`); set before load(). */
    this.aoShare = null;
    /** The lights that come and go (dynamicLights.js); set before load(). */
    this.dynamicLights = null;
    this.base = `${assetBase()}/${slug}`;
    this.manifest = null;
    this.materials = null;
    this.world = new THREE.Group();
    this.world.name = 'world';
    // The world's opaque batches are replayed from one GPU bundle at this
    // marker (threePatches.js patchStaticRefresh); the 3D skybox gets its own.
    this.worldBundle = createStaticBundle(THREE, 0);
    this.worldBundle.visible = false;
    this.world.add(this.worldBundle);
    this.skyBundle = null;
    this.sky3d = null; // Group, when the map has a 3D skybox
    this.batches = new Map(); // matId → TileBatch
    /** matId → world-space surface area, summed over its tiles (tileData.js tileRecords). */
    this.matArea = new Map();
    /**
     * Every instance tint ever applied, as [batch, instanceId, colour].
     *
     * BatchedMesh multiplies its per-instance colour into every fragment
     * (three's NodeMaterial: `colorNode = batchColor.mul(colorNode)`), so the
     * flat view has to flatten these to white or its greys come out carrying
     * Dust 2's taxi yellow. Kept as a list rather than a snapshot of the colour
     * texture so a tile that streams in while the view is on still gets its
     * tint when the view is switched off.
     */
    this.tints = [];
    this.tintsOff = false;
    /**
     * Make every world batch receive the dynamic sun's shadows, including ones
     * created later. Lightmapped geometry normally does not — its shadows are
     * in the bake — but the flat view throws the bake away and needs them from
     * the shadow map instead.
     */
    this.forceReceiveShadow = false;
    this.placeholder = null;
    /** A world tile has landed: the grey stand-in is no longer wanted. */
    this._worldTileIn = false;
    this.collider = null; // { geometry, bvh }
    /** The map's baked ambient on a lattice, for things that move. See ProbeGrid. */
    this.probeGrid = null;
    this.groupsLoaded = 0;
    this.groupsTotal = 0;
    this.bytesLoaded = 0;
    this.bytesTotal = 0;
    this.tileCount = 0;
    /**
     * Geometry tiles that never arrived, after the retries in packFetch.js and
     * the second pass in _loadGroups. Non-empty means the map on screen has
     * holes in it and nothing else in the app should trust its geometry.
     */
    this.missingGroups = [];
    /** @type {((files: string[]) => void)|null} called once, if any tile is lost. */
    this.onGroupsMissing = null;
    this.aborted = false;
    this.gltf = new GLTFLoader();
    this.gltf.setMeshoptDecoder(MeshoptDecoder);
    scene.add(this.world);
  }

  _progress(phase, extra = {}) {
    this.onProgress({
      phase,
      groupsLoaded: this.groupsLoaded,
      groupsTotal: this.groupsTotal,
      bytesLoaded: this.bytesLoaded,
      bytesTotal: this.bytesTotal,
      texLoaded: this.materials?.loadedTex || 0,
      texTotal: this.materials?.totalTex || 0,
      texBytesLoaded: this.materials?.bytesLoaded || 0,
      texBytesTotal: this.materials?.bytesTotal || 0,
      ...extra
    });
  }

  /** Fetch + parse the manifest only (callers that need sun/spawns before geometry). */
  async fetchManifest() {
    const res = await packFetch(`${this.base}/manifest.json`, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`No pack for "${this.slug}" (${res.status} from ${this.base}/manifest.json)`);
    const manifest = await res.json();
    // Callers fetch pack files between this and load() (the colour grade, the
    // sky, the shadow mask). Without the version here those URLs ended in the
    // string "undefined": `post/lut.binundefined`, a 404, and no grade.
    this.v = packVersionQuery(manifest);
    return manifest;
  }

  /** @param {object} [preloaded] a manifest from fetchManifest(), to skip the second round trip */
  async load(preloaded) {
    const manifest = preloaded || (await this.fetchManifest());
    if (manifest.version !== PACK_VERSION) {
      throw new Error(`Pack "${this.slug}" is v${manifest.version}; this build reads v${PACK_VERSION}. Re-run cs3d-pack.`);
    }
    this.manifest = manifest;
    // Pack files are served immutable; the manifest's timestamp versions every URL
    // so a re-pack under the same names is never served from a stale cache.
    this.v = packVersionQuery(manifest);
    const skyGroups = manifest.sky3d?.groups || [];
    this.groupsTotal = manifest.groups.length + skyGroups.length;
    this.bytesTotal = [...manifest.groups, ...skyGroups].reduce((a, g) => a + (g.bytes || 0), 0);
    this.materials = new MaterialLibrary(manifest, this.base, this.renderer, this.v, {
      lightmapIntensity: this.lightmapIntensity,
      probeAmbient: !!manifest.probeAmbient,
      sunShade: this.sunShade,
      aoShare: this.aoShare,
      dynamicLights: this.dynamicLights,
      textureScale: this.textureScale
    });
    if (this.sun) this.materials.setSun(this.sun);
    if (this.skyAmbient) this.materials.setSkyAmbient(this.skyAmbient);
    this.materials.onProgress = () => this._progress('textures');
    this.materials.onMaterialReady = () => this.onWorldChanged();
    this._progress('manifest');

    if (manifest.sky3d) this._setupSky3d(manifest.sky3d);

    // Everything at once. The packs are read off this machine, so the network
    // is never what a load waits on; the main thread is. The collision BVH is
    // the longest single block of it (Inferno: ~1 s) and used to stand in
    // front of every texture and every tile, with the decoders idle behind
    // it. Started together, the textures decode off the main thread while it
    // builds, and the tiles fill the gaps.
    this.materials.streamAll();
    const phys = this._loadPhys().then(() => this._progress(this.groupsLoaded ? 'geometry' : 'phys'));
    // Small, and everything that moves waits on it.
    const probe = manifest.probeGrid ? this._loadProbeGrid(manifest.probeGrid) : null;
    const jobs = [
      ...manifest.groups.map((g) => ({ g, root: this.world })),
      ...skyGroups.map((g) => ({ g, root: this.sky3d, sky: true }))
    ];
    const tiles = this._loadGroups(jobs);
    const failed = (await Promise.allSettled([phys, probe, tiles])).find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    this._progress('geometry');
    return this;
  }

  async _loadProbeGrid(meta) {
    try {
      const res = await packFetch(`${this.base}/${meta.file}${this.v}`);
      if (res.ok) this.probeGrid = new ProbeGrid(meta, await res.arrayBuffer());
    } catch (e) {
      console.warn('cs3d: probe grid unavailable, dynamic bodies fall back to the sky probe', e);
    }
  }

  _setupSky3d(s) {
    // world = (v - camOrigin) * scale + refOrigin, all in scene units.
    const g = new THREE.Group();
    g.name = 'sky3d';
    const k = s.scale || 16;
    g.scale.setScalar(k);
    g.position.set(
      (s.refOrigin?.[0] || 0) - (s.camOrigin?.[0] || 0) * k,
      (s.refOrigin?.[1] || 0) - (s.camOrigin?.[1] || 0) * k,
      (s.refOrigin?.[2] || 0) - (s.camOrigin?.[2] || 0) * k
    );
    g.updateMatrixWorld(true);
    this.sky3d = g;
    this.skyBundle = createStaticBundle(THREE, -2);
    this.skyBundle.visible = this.bundling;
    g.add(this.skyBundle);
    this.scene.add(g);
  }

  /**
   * Whether the static batches are drawn from recorded bundles: on WebGPU with
   * the static patch, unless `r_bundles 0` turned it off.
   */
  get bundling() {
    return !!this.renderer?._cs3dStaticRefresh?.bundles;
  }

  /**
   * Bundles on or off. A bundled batch draws every tile: re-recording the
   * bundle whenever the camera's tile set changes would cost more than it
   * saves, and per-tile culling only trimmed 10-20% of the triangles
   * (keepRadius keeps everything near the camera for the shadow pass anyway).
   */
  setBundles(on) {
    const ctl = this.renderer?._cs3dStaticRefresh;
    if (!ctl) return false;
    ctl.bundles = !!on;
    this.worldBundle.visible = ctl.bundles;
    if (this.skyBundle) this.skyBundle.visible = ctl.bundles;
    for (const b of this.batches.values()) {
      b.perObjectFrustumCulled = !ctl.bundles;
      b._visibilityChanged = true;
      b._cullDirty = true;
    }
    return ctl.bundles;
  }

  async _fetchGlb(url) {
    const res = await packFetchOk(url + this.v, 'geometry');
    const buf = await res.arrayBuffer();
    return new Promise((resolve, reject) => this.gltf.parse(buf, '', resolve, reject));
  }

  async _loadPhys() {
    const gltf = await this._fetchGlb(`${this.base}/${this.manifest.phys || 'phys.glb'}`);
    gltf.scene.updateMatrixWorld(true);
    // One BVH, three audiences: what stops a PLAYER, what stops a GRENADE, and
    // what stops LIGHT. No two of those are the same set, and none of the
    // differences is small — a Source map is roofed over the whole playable
    // area by a `sky` brush and fenced by `playerclip`, both invisible, both
    // transparent to the sun, and both transparent to utility (the sky lid
    // is CONTENTS_SKY; the fence is CONTENTS_PLAYERCLIP).
    //
    // So the geometry is merged in BANDS, and every audience is a range (or two)
    // of triangle indices into the merged whole:
    //
    //   [0,     light)  solid + entity               light, player, grenade
    //   [light, both)   walk ∩ nade (empty today)
    //   [both,  walk)   sky + playerclip + ladder    player
    //   [walk,  total)  grenadeclip                  grenade
    //
    // The bands only survive the BVH build with `indirect: true`. A direct
    // MeshBVH partitions geometry.index IN PLACE — measured: 1185 of 1200
    // entries move on a 400-triangle test — so a triangle's index after the
    // build says nothing about which band it came from. Indirect keeps the
    // index buffer intact and hands out the mapping through
    // resolveTriangleIndex(), at no measurable build cost (60 ms either way at
    // 190k triangles). The `lightTriangles` range predates this and was quietly
    // meaningless for exactly that reason; nothing read it, and now it is real.
    //
    // Each source mesh also keeps its own half-open triangle range in the
    // merged whole, which is what lets three later features address geometry
    // rather than just trace against it:
    //
    //   `entities`   phys.glb carries one node per breakable entity, tagged
    //                `kind: entity` with its classname — 17 of them on Nuke,
    //                one per window, vent and glass brush. Knowing its range
    //                means breaking it is `mask.fill(1, start, end)`.
    //   `ladders`    the `ladder` volumes, so motion.js can climb them.
    //   `surfaceOf`  the surface name per triangle (`glass`, `metalgrate`,
    //                `concrete`, ...), which is what a bullet needs to know
    //                whether it goes through — see shared/sim3d/penetration.js.
    const bands = { light: [], both: [], walkOnly: [], nadeOnly: [] };
    const kinds = {};
    const surfaces = [];
    const surfaceId = new Map();
    gltf.scene.traverse((o) => {
      if (!o.isMesh) return;
      const kind = o.userData?.kind || 'solid';
      kinds[kind] = (kinds[kind] || 0) + 1;
      const walk = WALK_SOLID.has(kind);
      const nade = NADE_SOLID.has(kind);
      if (!walk && !nade) return;
      const geo = worldFloatGeometry(o);
      const surface = o.userData?.surface || 'default';
      if (!surfaceId.has(surface)) {
        surfaceId.set(surface, surfaces.length);
        surfaces.push(surface);
      }
      // `physics_passbullets_*`: brushes the mapper marked as no obstacle to a
// bullet at all. Nuke has three of them (chainlink, metalgrate and one
      // unnamed set), and they are why shooting through those fences costs
      // nothing rather than costing what the surface table would charge.
      const passBullets = /passbullets/i.test(o.name || '');
      const entry = { geo, kind, surface, sid: surfaceId.get(surface), node: o, passBullets, start: 0, end: 0 };
      if (LIGHT_SOLID.has(kind)) bands.light.push(entry);
      else if (walk && nade) bands.both.push(entry);
      else if (walk) bands.walkOnly.push(entry);
      else bands.nadeOnly.push(entry);
    });
    const order = [...bands.light, ...bands.both, ...bands.walkOnly, ...bands.nadeOnly];
    if (!order.length) return;
    // Walk the merge order once, stamping every entry with where it landed.
    let at = 0;
    for (const e of order) {
      const n = (e.geo.index ? e.geo.index.count : e.geo.attributes.position.count) / 3;
      e.start = at;
      e.end = at = at + n;
    }
    const triCount = (list) => (list.length ? list[list.length - 1].end - list[0].start : 0);
    const tLight = triCount(bands.light);
    const tBoth = tLight + triCount(bands.both);
    const tWalk = tBoth + triCount(bands.walkOnly);
    const tAll = at;
    const solid = order.map((e) => e.geo);
    const merged = mergePositionGeometries(solid);
    const bvh = await buildBvhOffthread(merged, { targetLeafSize: 8, indirect: true });
    merged.boundsTree = bvh;
    // Surface per triangle. u8 while the map has 255 or fewer distinct surfaces
    // — Nuke has 18 — and u16 beyond that, so this is 190 kB rather than 760.
    const surfaceOf = surfaces.length > 255 ? new Uint16Array(tAll) : new Uint8Array(tAll);
    const passBullets = new Uint8Array(tAll);
    for (const e of order) {
      surfaceOf.fill(e.sid, e.start, e.end);
      if (e.passBullets) passBullets.fill(1, e.start, e.end);
    }
    const boxOf = (e) => {
      e.geo.computeBoundingBox();
      const b = e.geo.boundingBox;
      // Scene → Source: (x, y, z) → (x, −z, y).
      return { min: [b.min.x, -b.max.z, b.min.y], max: [b.max.x, -b.min.z, b.max.y] };
    };
    const entities = order.filter((e) => e.kind === 'entity').map((e) => ({
      classname: e.node.userData?.classname || '',
      surface: e.surface,
      start: e.start,
      end: e.end,
      box: boxOf(e)
    }));
    // Ladders, per FACE rather than per mesh. The packer merges every climb
    // volume on the map into one node — Nuke's is 16 triangles spread from
    // x −523 to x 1130 — so its bounding box is the whole level and useless.
    // There are only a handful of them, so each face carries its own box and
    // its own outward normal, which is what a climbing body needs.
    const ladders = [];
    for (const e of order) {
      if (e.kind !== 'ladder') continue;
      const pos = e.geo.getAttribute('position');
      const idx = e.geo.index;
      const n = (idx ? idx.count : pos.count) / 3;
      for (let t = 0; t < n; t++) {
        const p = [];
        for (let k = 0; k < 3; k++) {
          const vi = idx ? idx.getX(t * 3 + k) : t * 3 + k;
          // Scene → Source.
          p.push([pos.getX(vi), -pos.getZ(vi), pos.getY(vi)]);
        }
        const ux = p[1][0] - p[0][0];
        const uy = p[1][1] - p[0][1];
        const uz = p[1][2] - p[0][2];
        const vx = p[2][0] - p[0][0];
        const vy = p[2][1] - p[0][1];
        const vz = p[2][2] - p[0][2];
        let nx = uy * vz - uz * vy;
        let ny = uz * vx - ux * vz;
        let nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len;
        ny /= len;
        nz /= len;
        // A climb face is vertical; the floor and ceiling caps of the volume
        // are not ladders and would let a body climb thin air above one.
        if (Math.abs(nz) > 0.7) continue;
        const min = [Math.min(p[0][0], p[1][0], p[2][0]), Math.min(p[0][1], p[1][1], p[2][1]), Math.min(p[0][2], p[1][2], p[2][2])];
        const max = [Math.max(p[0][0], p[1][0], p[2][0]), Math.max(p[0][1], p[1][1], p[2][1]), Math.max(p[0][2], p[1][2], p[2][2])];
        ladders.push({ normal: [nx, ny, nz], min, max, triangle: e.start + t });
      }
    }
    for (const g of solid) g.dispose();
    this.collider = {
      geometry: merged,
      bvh,
      kinds,
      triangles: tAll,
      lightTriangles: tLight,
      /**
       * Per-triangle kill switch, honoured by every tracer through
       * src/cs3d/hullWorld.js. Nonzero means "this triangle is not there any
       * more": a broken window, a door leaf that swings on a mover instead.
       */
      mask: new Uint8Array(tAll),
      /** Bumped whenever `mask` changes, so caches can tell. */
      maskVersion: 0,
      surfaces,
      surfaceOf,
      /** 1 where the mapper said bullets go straight through. */
      passBullets,
      entities,
      ladders,
      /** Half-open triangle ranges per audience; see the band table above. */
      ranges: {
        light: [[0, tLight]],
        walk: [[0, tWalk]],
        nade: tWalk === tAll ? [[0, tBoth]] : [[0, tBoth], [tWalk, tAll]]
      }
    };
    // Stand-in world: flat grey collision geometry until real surfaces arrive.
    // The tiles stream alongside this now, so they may have beaten it here.
    const ph = new THREE.Mesh(merged, new THREE.MeshLambertMaterial({ color: 0x6b6b6b, flatShading: true }));
    ph.name = 'phys-placeholder';
    ph.frustumCulled = true;
    ph.visible = !this._worldTileIn;
    this.placeholder = ph;
    this.world.add(ph);
    this.onPhys(this.collider, ph);
  }

  /**
   * Every geometry tile, then a second pass over whatever did not arrive.
   *
   * A dropped group is not a cosmetic loss: each one is a slab of the map, and
   * the tile that fails is a wall someone walks through or a roof that is not
   * there. Before packFetch.js the loader logged a warning and moved on, which
   * is how Anubis came to be missing nine of its seventy-four tiles on a live
   * page — the CDN rate-limited the opening burst and nothing ever asked again.
   *
   * So there are two backstops. `packFetch` retries each request against a
   * shared cooldown, and anything that still failed is retried once more HERE,
   * after the rest of the map is in and the burst that caused it is over. Only
   * then is a group given up on, and giving up is an error, not a warning.
   */
  async _loadGroups(jobs) {
    let next = 0;
    /** Jobs whose fetch or parse threw, for the second pass. */
    const failed = [];
    const worker = async () => {
      while (next < jobs.length && !this.aborted) {
        const job = jobs[next++];
        try {
          await this._loadGroup(job);
        } catch (e) {
          failed.push({ job, error: e });
        }
        this.groupsLoaded++;
        this.bytesLoaded += job.g.bytes || 0;
        // The first group is the map's big surfaces; the grey stand-in has
        // done its job (or, if collision is still building, never shows).
        if (!this._worldTileIn && !job.sky) {
          this._worldTileIn = true;
          if (this.placeholder) this.placeholder.visible = false;
        }
        this._progress('geometry');
      }
    };
    await Promise.all(Array.from({ length: GEO_CONCURRENCY }, worker));
    // Their parsers and buffers are dead weight from here on; the second pass
    // runs here.
    this._tilePool?.dispose();

    // Second pass: one at a time, with the rest of the load finished. Whatever
    // squeezed the first attempt out is no longer competing with it.
    const stillMissing = [];
    for (const { job, error } of failed) {
      if (this.aborted) break;
      try {
        const gltf = await this._fetchGlb(`${this.base}/${job.g.file}`);
        this._addGroup(gltf, job);
        console.warn(`cs3d: group ${job.g.file} recovered on the second pass (${error?.message || error})`);
      } catch (e) {
        stillMissing.push(job.g.file);
        console.error(`cs3d: group ${job.g.file} LOST — this map is missing geometry`, e);
      }
    }
    this.missingGroups = stillMissing;
    if (stillMissing.length) {
      console.error(
        `cs3d: ${stillMissing.length}/${jobs.length} geometry tiles never loaded for "${this.slug}" ` +
          `(${stillMissing.join(', ')}). The map is incomplete: walls and floors are missing. ` +
          `${packFetchStats.rateLimited} request(s) were rate-limited by the asset host.`
      );
      this.onGroupsMissing?.(stillMissing);
    }
  }

  /** The batch for a material id, created on first use from the manifest's totals. */
  _batchFor(id, root) {
    const key = root === this.sky3d ? `s${id}` : id;
    let b = this.batches.get(key);
    if (b) return b;
    const m = this.manifest.materials[id];
    if (!m) return null;
    const verts = Math.max(3, m.verts || 3);
    const idx = Math.max(3, m.idx || verts);
    const tiles = Math.max(1, m.tiles || 1);
    b = new TileBatch(tiles, verts, idx, this.materials.get(id));
    b.name = `batch:m${id}`;
    b.userData.matId = id;
    // Per-tile colours from the start, so the shader is built with the batch
    // colour in it; creating the texture on the first tinted tile after the
    // first frame would need a recompile the node material does not notice.
    b._initColorsTexture();
    b.perObjectFrustumCulled = !this.bundling;
    b.frustumCulled = false; // per-tile culling covers it; the whole-batch sphere is the map
    b.cs3dBundle = root === this.sky3d ? this.skyBundle : this.worldBundle;
    this.worldBundle.visible = this.bundling;
    const decal = !!m.decal;
    // The world's own shadows are baked into its lightmap, so lightmapped
    // geometry never *receives* the dynamic sun; it still *casts*, so a prop
    // standing in an alley is shaded by the walls the way its floor is.
    b.castShadow = !decal && m.alphaMode !== 'BLEND' && root !== this.sky3d;
    b.receiveShadow = (this.forceReceiveShadow || !m.lightmapped) && root !== this.sky3d;
    if (decal) b.renderOrder = 1;
    if (root === this.sky3d) {
      // The skybox is scenery: no shadows either way, drawn first.
      b.renderOrder = -2;
      b.keepRadius = 0;
    }
    this.materials.bind(id, b);
    this.batches.set(key, b);
    root.add(b);
    this.onBatch(b);
    return b;
  }

  /**
   * Keep off-screen tiles around the camera so they still cast into the
   * shadow map. Off when the live map is not being redrawn: the extra tiles
   * are then just more vertex work in the colour pass.
   */
  /**
   * Hide whole batches the camera cannot see.
   *
   * Every batch is one object to the renderer, and r169 pays for each object
   * it draws whether or not a single tile of it survives the per-tile cull
   * inside onBeforeRender: bindings, uniforms and a draw, ~30 µs apiece on
   * the main thread, for 400-odd batches a frame. A batch whose tiles are all
   * outside the view and outside the radius kept for the shadow pass (the
   * same two tests the per-tile cull makes) is hidden instead, which drops it
   * before any of that.
   *
   * Call once a frame, before drawing, with the camera the frame is drawn
   * from. Nothing else on a batch drives `visible`.
   * @param {THREE.Camera} camera
   */
  cullBatches(camera) {
    // A bundle is recorded with its members; switching batches on and off by
    // view would re-record it every few frames for no saving (see setBundles).
    if (this.bundling) return 0;
    camera.updateMatrixWorld();
    _cullProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _cullFrustum.setFromProjectionMatrix(_cullProj, this.renderer?.coordinateSystem);
    _cullCam.setFromMatrixPosition(camera.matrixWorld);
    let hidden = 0;
    for (const b of this.batches.values()) {
      const s = b.worldSphere?.();
      let show = true;
      if (s) {
        show = _cullFrustum.intersectsSphere(s);
        if (!show && b.keepRadius > 0) {
          const reach = b.keepRadius + s.radius;
          show = s.center.distanceToSquared(_cullCam) < reach * reach;
        }
      }
      if (b.visible !== show) b.visible = show;
      if (!show) hidden++;
    }
    return hidden;
  }

  setShadowKeep(on) {
    const r = on ? SHADOW_KEEP_RADIUS : 0;
    for (const [key, b] of this.batches) {
      if (typeof key === 'string' && key.charAt(0) === 's') continue;
      b.keepRadius = r;
      b._cullDirty = true;
    }
  }

  /** A group parsed on the main thread (no tile workers, or the second pass). */
  _addGroup(gltf, job) {
    if (this.aborted) return;
    this._addTiles(tileRecords(gltf.scene, { materials: this.manifest.materials, probeAmbient: !!this.manifest.probeAmbient, sky: !!job.sky }), job);
  }

  /** A group's tiles (tileData.js tileRecords) into their batches. */
  _addTiles(tiles, job) {
    if (this.aborted) return;
    const root = job.root || this.world;
    for (const t of tiles) {
      const id = t.id;
      const m = this.manifest.materials[id];
      const batch = this._batchFor(id, root);
      if (!batch) continue;
      const masked = tintIsMasked(m);
      const geom = geometryFromTile(t);
      // The manifest's totals are exact; addGeometry throwing means a stale
      // pack, and dropping the tile beats taking the page down.
      try {
        const gid = batch.addGeometry(geom, t.n, t.index.length);
        const iid = batch.addInstance(gid);
        batch.setMatrixAt(iid, _IDENTITY);
        batch.cacheTileSphere(iid, gid);
        // The tile's own tint: VRF put each prop instance's rendercolor on
        // its glTF material's baseColorFactor (tileData.js). The pack merged
        // those variants into one material per vmat; the colour survives per
        // tile. Masked materials already carry it in COLOR_0.gba, and must not
        // take it twice.
        const c = t.tint;
        if (!masked && c && (c[0] !== 1 || c[1] !== 1 || c[2] !== 1)) {
          const tint = new THREE.Color(c[0], c[1], c[2]);
          this.tints.push([batch, iid, tint]);
          if (!this.tintsOff) batch.setColorAt(iid, tint);
        }
        // The flat view's shading input (0 for the 3D skybox).
        if (!job.sky) this.matArea.set(id, (this.matArea.get(id) || 0) + t.area);
        this.tileCount++;
      } catch (e) {
        console.warn(`cs3d: tile for m${id} rejected`, e.message);
      }
      geom.dispose();
    }
    this.onWorldChanged();
  }

  /**
   * One group, fetched here and parsed in a tile worker when there are any
   * (TileWorkers), or parsed here.
   */
  async _loadGroup(job) {
    const pool = this._tileWorkers();
    if (!pool) {
      const gltf = await this._fetchGlb(`${this.base}/${job.g.file}`);
      this._addGroup(gltf, job);
      return;
    }
    const res = await packFetchOk(`${this.base}/${job.g.file}${this.v}`, 'geometry');
    const buf = await res.arrayBuffer();
    if (this.aborted) return;
    this._addTiles(await pool.run(buf, !!job.sky), job);
  }

  /** The tile workers, started on first use; null when none can run. */
  _tileWorkers() {
    if (this._tilePool === undefined) {
      const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
      this._tilePool = typeof Worker === 'function' ? new TileWorkers(Math.max(1, Math.min(3, cores - 2)), { materials: this.manifest.materials, probeAmbient: !!this.manifest.probeAmbient }) : null;
    }
    if (this._tilePool && !this._tilePool.usable) {
      if (!this._tilePoolWarned) console.warn('cs3d: tile workers unavailable, geometry is parsed on the main thread');
      this._tilePoolWarned = true;
      return null;
    }
    return this._tilePool;
  }

  /**
   * Turn every tile's instance tint on or off (see `this.tints`).
   *
   * Off means white, which is the identity for the multiply three bakes into
   * every batched material — so the flat view's greys stay grey.
   * @param {boolean} on
   */
  setTintsEnabled(on) {
    this.tintsOff = !on;
    for (const [batch, iid, color] of this.tints) batch.setColorAt(iid, on ? color : _WHITE);
  }

  /** Spawn list for a side, or the other side if that one is empty. */
  spawns(side) {
    const s = this.manifest?.spawns || {};
    return (s[side] && s[side].length ? s[side] : s[side === 'T' ? 'CT' : 'T']) || [];
  }

  /**
   * What the ray hits, and everything known about it.
   *
   * The renderer draws the world as one BatchedMesh per pack material, so a hit
   * gives three separate layers of truth worth reporting side by side: the
   * manifest row (what the vmat said), the live three material (what was
   * actually built from it, which differs while textures are still streaming),
   * and the tile itself (its instance tint, which is per tile and not on the
   * material at all).
   *
   * @param {THREE.Raycaster} raycaster
   * @returns {object|null}
   */
  pick(raycaster) {
    const roots = [];
    if (this.world) roots.push(this.world);
    if (this.sky3d) roots.push(this.sky3d);
    if (!roots.length) return null;
    const hits = raycaster.intersectObjects(roots, true);
    const hit = hits.find((h) => h.object && h.object.visible !== false);
    if (!hit) return null;
    const obj = hit.object;
    const id = MaterialLibrary.idOf(obj);
    const m = (this.manifest?.materials || [])[id] || null;
    const live = this.materials?.get(id) || null;
    const dir = this.manifest?.tex?.dir || [];

    // The tile's instance tint. Masked materials carry it in COLOR_0.gba (the
    // material applies it through the tint mask); everything else has it as the
    // BatchedMesh instance colour.
    let tileTint = null;
    let paint = null;
    let tintFrom = null;
    const attr = obj.geometry?.getAttribute?.('color');
    if (attr && hit.face) {
      paint = attr.getX(hit.face.a);
      if (m && tintIsMasked(m)) {
        tileTint = [attr.getY(hit.face.a), attr.getZ(hit.face.a), attr.getW(hit.face.a)];
        tintFrom = 'COLOR_0.gba (masked)';
      }
    }
    if (!tileTint && obj.isBatchedMesh && hit.batchId !== undefined && obj._colorsTexture) {
      try {
        const c = new THREE.Color();
        obj.getColorAt(hit.batchId, c);
        tileTint = [c.r, c.g, c.b];
        tintFrom = 'BatchedMesh instance colour';
      } catch {
        /* no instance colour on this batch */
      }
    }

    const tex = (i) => {
      if (i === undefined || i === null) return null;
      const e = dir[i];
      return { index: i, ...(e ? { w: e.w, h: e.h, kind: e.kind, bytes: e.len, avg: e.avg } : {}) };
    };
    const isSky = !!(this.sky3d && (obj === this.sky3d || obj.parent === this.sky3d));
    const name = String(m?.name || '');
    return {
      hit: {
        distance: hit.distance,
        point: [hit.point.x, hit.point.y, hit.point.z],
        batchId: hit.batchId ?? null,
        uv: hit.uv ? [hit.uv.x, hit.uv.y] : null,
        object: obj.name || obj.type
      },
      // What kind of thing this is, as far as the pack can tell. VRF paths are
      // the only reliable signal: models/ is a prop, everything else is world
      // brushwork. `#props` is the pack's own split of a vmat shared between
      // the two (see splitByLightmapChart).
      kind: {
        source: isSky ? '3D skybox' : /\/models\//.test(name) ? 'prop model' : 'world brush',
        propsTwin: /#props$/.test(name),
        placeholder: obj.name === 'phys-placeholder',
        interim: !!live?.userData?.interim
      },
      id,
      manifest: m,
      live: live
        ? {
            type: live.type,
            color: live.color ? [live.color.r, live.color.g, live.color.b] : null,
            roughness: live.roughness,
            metalness: live.metalness,
            opacity: live.opacity,
            transparent: live.transparent,
            alphaTest: live.alphaTest,
            side: live.side === THREE.DoubleSide ? 'double' : live.side === THREE.BackSide ? 'back' : 'front',
            depthWrite: live.depthWrite,
            maps: {
              map: !!live.map,
              normalMap: !!live.normalMap,
              roughnessMap: !!live.roughnessMap,
              metalnessMap: !!live.metalnessMap,
              aoMap: !!live.aoMap
            },
            nodes: {
              colorNode: !!live.colorNode,
              normalNode: !!live.normalNode,
              emissiveNode: !!live.emissiveNode,
              lightsDisabled: !!live.lightsNode
            }
          }
        : null,
      textures: m
        ? {
            base: tex(m.base),
            normal: tex(m.normal),
            orm: tex(m.orm),
            tintMask: tex(m.tintMask),
            emissiveMask: tex(m.emissiveMask),
            blendBase: tex(m.blend?.base),
            blendNormal: tex(m.blend?.normal),
            blendMod: tex(m.blend?.mod),
            blendHeights: tex(m.blend?.heights)
          }
        : null,
      tile: { tint: tileTint, tintFrom, blendPaint: paint }
    };
  }

  dispose() {
    this.aborted = true;
    this.scene.remove(this.world);
    if (this.sky3d) this.scene.remove(this.sky3d);
    for (const b of this.batches.values()) b.dispose();
    this._tilePool?.dispose();
    this.materials?.dispose();
    this.collider?.geometry.dispose();
  }
}

const _IDENTITY = new THREE.Matrix4();
const _WHITE = new THREE.Color(1, 1, 1);
