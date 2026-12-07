// ---------------------------------------------------------------------------
// src/cs3d/tileData.js
// A pack geometry group turned into tiles a batch can take, as plain arrays.
//
// Shared by the map loader (mapLoader.js) and its tile workers
// (tile.worker.js): a group is parsed and normalized off the main thread, and
// the main thread only copies the arrays into its batches. On Cache that was
// 0.9 s of the main thread during the load, while it had shaders to build.
// The same code runs on the main thread when no worker can start, so both
// paths give the same tiles.
//
// No `three` import: the worker brings its own, and nothing here needs more
// than the mesh it is handed.
// ---------------------------------------------------------------------------

import { surfaceArea } from '../../shared/cs3d/flatGreys.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Material id from a pack mesh's material name ("m12"). */
export function materialIdOf(mesh) {
  const name = mesh.material?.name || mesh.name || '';
  const m = /^m(\d+)$/.exec(name);
  return m ? Number(m[1]) : -1;
}

/**
 * Whether a material's per-tile tint is applied through a mask (per texel, via
 * COLOR_0.gba) rather than as a BatchedMesh instance colour over the whole
 * tile. True for a dedicated tint mask, for a mask on either blend layer, or
 * for a blend layer whose tint-mask brightness is below 1 without a texture:
 * every one of those needs the per-texel path. Must agree with the check in
 * MaterialLibrary._build, or the tint is applied twice or not at all.
 */
export function tintIsMasked(m) {
  if (!m) return false;
  // csgo_environment applies its tint itself, per texel, with the game's own
  // luminance-preserving formula — always through COLOR_0.gba, whether or not a
  // mask texture exists, because "amount 0" and "g_bModelTint off" have to be
  // able to apply NO tint, which a BatchedMesh colour cannot express.
  if (m.envTint) return true;
  return m.tintMask !== undefined;
}

/**
 * A pack tile as BatchedMesh wants it: one fixed attribute layout per
 * material regardless of how meshopt quantized this particular tile
 * (positions int16 with a node transform, UVs float or u16 depending on
 * range, ...). Positions are baked to world space so the instance matrix is
 * identity; normals stay 8-bit, lightmap UVs 16-bit, colours 8-bit.
 *
 * @param {object} mesh  a three mesh with its world matrix up to date
 * @param {boolean} wantColor
 * @param {number[]|null} tint  linear [r, g, b] for the masked tint, or null
 * @param {boolean} wantAmb
 * @param {object|null} mat  the manifest material
 * @returns {{ n: number, attrs: { name: string, array: ArrayLike<number>, itemSize: number, normalized: boolean }[],
 *   index: Uint16Array|Uint32Array, box: number[]|null, sphere: number[]|null }}
 */
export function normalizeTileArrays(mesh, wantColor, tint, wantAmb, mat = null) {
  const src = mesh.geometry;
  const n = src.getAttribute('position').count;
  const attrs = [];
  const add = (name, array, itemSize, normalized = false) => attrs.push({ name, array, itemSize, normalized });

  // Every attribute is read once, straight off its array (valuesOf); the
  // per-vertex accessors were most of the time this took on a big map.
  const P = valuesOf(src.getAttribute('position'), n, 3);
  const wp = new Float32Array(n * 3);
  const e = mesh.matrixWorld.elements;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = P[i * 3];
    const y = P[i * 3 + 1];
    const z = P[i * 3 + 2];
    // Matrix4 applied as Vector3.applyMatrix4 does, w divide included.
    const w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
    // fround: the bounds are of the stored floats, as three would read them back.
    const wx = (wp[i * 3] = Math.fround((e[0] * x + e[4] * y + e[8] * z + e[12]) * w));
    const wy = (wp[i * 3 + 1] = Math.fround((e[1] * x + e[5] * y + e[9] * z + e[13]) * w));
    const wz = (wp[i * 3 + 2] = Math.fround((e[2] * x + e[6] * y + e[10] * z + e[14]) * w));
    if (wx < x0) x0 = wx;
    if (wx > x1) x1 = wx;
    if (wy < y0) y0 = wy;
    if (wy > y1) y1 = wy;
    if (wz < z0) z0 = wz;
    if (wz > z1) z1 = wz;
  }
  add('position', wp, 3);
  // The tile's bounds, so BatchedMesh takes them as given (setGeometryAt)
  // instead of walking every index through the accessors again. Same box and
  // sphere three would make: the box's centre, the farthest vertex.
  let box = null;
  let sphere = null;
  if (n > 0) {
    box = [x0, y0, z0, x1, y1, z1];
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const cz = (z0 + z1) / 2;
    let r2 = 0;
    for (let i = 0; i < n * 3; i += 3) {
      const dx = wp[i] - cx;
      const dy = wp[i + 1] - cy;
      const dz = wp[i + 2] - cz;
      const d = dx * dx + dy * dy + dz * dz;
      if (d > r2) r2 = d;
    }
    sphere = [cx, cy, cz, Math.sqrt(r2)];
  }

  // Normals: 4 × int8 (snorm8x4; WebGPU has no 3-wide 8-bit vertex format).
  const nrm = valuesOf(src.getAttribute('normal'), n, 3);
  const nb = new Int8Array(n * 4);
  if (nrm) {
    for (let i = 0; i < n; i++) {
      nb[i * 4] = Math.round(clamp(nrm[i * 3], -1, 1) * 127);
      nb[i * 4 + 1] = Math.round(clamp(nrm[i * 3 + 1], -1, 1) * 127);
      nb[i * 4 + 2] = Math.round(clamp(nrm[i * 3 + 2], -1, 1) * 127);
    }
  } else {
    for (let i = 0; i < n; i++) nb[i * 4 + 1] = 127;
  }
  add('normal', nb, 4, true);

  const uv0 = valuesOf(src.getAttribute('uv'), n, 2);
  const uf = new Float32Array(n * 2);
  if (uv0) uf.set(uv0);
  add('uv', uf, 2);

  const uv1 = valuesOf(src.getAttribute('uv1'), n, 2);
  const u1 = new Uint16Array(n * 2);
  if (uv1) {
    for (let i = 0; i < n * 2; i++) u1[i] = Math.round(clamp(uv1[i], 0, 1) * 65535);
  }
  add('uv1', u1, 2, true);

  // COLOR_0 carries two unrelated things, neither of them a vertex colour:
  //   .r    the blend shaders' vertex paint
  //   .gba  this tile's instance tint, when the material masks it
  // The tint rides here rather than on the BatchedMesh's own colour because
  // three multiplies that into the fragment unconditionally, and a masked tint
  // has to be applied per texel (see MaterialLibrary._wireTintMask).
  if (wantColor) {
    const col = valuesOf(src.getAttribute('color'), n, 1);
    const cb = new Uint8Array(n * 4);
    const q = (v) => Math.round(clamp(v, 0, 1) * 255);
    const tr = tint ? q(tint[0]) : 255;
    const tg = tint ? q(tint[1]) : 255;
    const tb = tint ? q(tint[2]) : 255;
    for (let i = 0; i < n; i++) {
      cb[i * 4] = col ? q(col[i]) : 0;
      cb[i * 4 + 1] = tr;
      cb[i * 4 + 2] = tg;
      cb[i * 4 + 3] = tb;
    }
    add('color', cb, 4, true);
  }

  // csgo_environment_blend's whole vertex paint: x layer 2, y layer 3,
  // z wetness, w extra softness (see MaterialLibrary._wireEnvBlend).
  if (mat?.envBlend) {
    const p = valuesOf(src.getAttribute('_paint'), n, 4);
    const pb = new Uint8Array(n * 4);
    const q = (v) => Math.round(clamp(v, 0, 1) * 255);
    if (p) for (let i = 0; i < n * 4; i++) pb[i] = q(p[i]);
    add('_paint', pb, 4, true);
  }

  // The mesh's second UV set: layers that tile on it, and csgo_complex's AO.
  if (mat?.uv2) {
    const s2 = valuesOf(src.getAttribute('_uv2'), n, 2);
    const ub = new Float32Array(n * 2);
    if (s2) ub.set(s2);
    add('_uv2', ub, 2);
  }

  // Baked probe irradiance, per vertex, for geometry with no lightmap chart.
  // Float rather than packed: it is HDR and this is the only thing lighting a
  // prop, so a byte's worth of banding would show.
  if (wantAmb) {
    const amb = valuesOf(src.getAttribute('_amb'), n, 3);
    const ab = new Float32Array(n * 3);
    if (amb) ab.set(amb);
    add('_amb', ab, 3);

    // Baked sun visibility, 1 = daylight. Charted geometry reads this from the
    // shadow-mask atlas; a prop has no chart, so it rides the vertex instead.
    // Missing (a pack from before the bake) means full sun, which is the old
    // behaviour rather than a black map.
    const svis = valuesOf(src.getAttribute('_sun'), n, 1);
    const sb = new Float32Array(n);
    if (svis) sb.set(svis);
    else sb.fill(1);
    add('_sun', sb, 1);
  }

  const idx = src.index;
  let index;
  if (idx) {
    index = idx.array.slice();
  } else {
    index = n > 65535 ? new Uint32Array(n) : new Uint16Array(n);
    for (let i = 0; i < n; i++) index[i] = i;
  }
  return { n, attrs, index, box, sphere };
}

/**
 * Every tile of a parsed group: its material id, its arrays, its instance
 * tint and, outside the 3D skybox, its world-space area (the flat view's
 * shading input). Meshes without a pack material are skipped.
 *
 * @param {object} scene  the group's glTF scene
 * @param {{ materials: object[], probeAmbient: boolean, sky: boolean }} o
 */
export function tileRecords(scene, { materials, probeAmbient, sky }) {
  scene.updateMatrixWorld(true);
  const meshes = [];
  scene.traverse((o) => {
    if (o.isMesh) meshes.push(o);
  });
  const out = [];
  for (const o of meshes) {
    const id = materialIdOf(o);
    if (id < 0) continue;
    const m = materials[id];
    if (!m) continue;
    // A masked tint cannot go through BatchedMesh.setColorAt: three multiplies
    // that colour into every fragment of the tile. It goes into the tile's own
    // COLOR_0.gba instead, and the material applies it through the mask.
    const masked = tintIsMasked(m);
    // VRF put each prop instance's rendercolor on its glTF material's
    // baseColorFactor, which GLTFLoader hands over as material.color (linear).
    const c = o.material?.color;
    const tint = c ? [c.r, c.g, c.b] : null;
    // `_amb`/`_sun` only for geometry the pack actually baked them onto. The
    // 3D skybox is excluded: it sits outside every probe volume, so the pack
    // skips it and asking here would fill zeros and black it out.
    const wantAmb = !m.lightmapped && !m.sky && !!probeAmbient;
    const t = normalizeTileArrays(o, !!m.blend || masked, masked ? tint : null, wantAmb, m);
    t.id = id;
    t.tint = tint;
    // The 3D skybox is left out: the view hides it, and its ×16 group scale is
    // not in these positions anyway.
    t.area = sky ? 0 : surfaceArea(t.attrs[0].array, t.index);
    o.geometry.dispose();
    out.push(t);
  }
  return out;
}

/**
 * `comps` values per vertex of `attr` for the first `n` vertices, as getX..getW
 * would return them (normalized integers scaled, interleaved data strided), in
 * doubles so nothing is rounded before the caller rounds it the same way it
 * always did. Components the attribute lacks read 0; no attribute, null.
 */
export function valuesOf(attr, n, comps) {
  if (!attr) return null;
  const inter = attr.isInterleavedBufferAttribute === true;
  const arr = inter ? attr.data.array : attr.array;
  const stride = inter ? attr.data.stride : attr.itemSize;
  const off = inter ? attr.offset : 0;
  const k = Math.min(comps, attr.itemSize);
  if (attr.normalized && !NORM_SCALE.has(arr.constructor)) {
    // A type the table does not know: the accessors, slowly.
    const out = new Float64Array(n * comps);
    const get = ['getX', 'getY', 'getZ', 'getW'];
    for (let i = 0; i < n; i++) for (let c = 0; c < k; c++) out[i * comps + c] = attr[get[c]](i);
    return out;
  }
  // One native conversion to doubles; every loop after it reads one array
  // type only (a loop over seven kinds of typed array is several times slower).
  let out;
  if (!inter && stride === comps && arr.length >= n * comps) {
    out = new Float64Array(n * comps);
    out.set(arr.length === n * comps ? arr : arr.subarray(0, n * comps));
  } else {
    const raw = new Float64Array(arr.length);
    raw.set(arr);
    out = new Float64Array(n * comps);
    for (let i = 0; i < n; i++) {
      const o = i * stride + off;
      for (let c = 0; c < k; c++) out[i * comps + c] = raw[o + c];
    }
  }
  const scale = attr.normalized ? NORM_SCALE.get(arr.constructor) : undefined;
  if (scale) {
    const div = scale.div;
    if (scale.signed) for (let i = 0; i < out.length; i++) out[i] = Math.max(out[i] / div, -1);
    else for (let i = 0; i < out.length; i++) out[i] = out[i] / div;
  }
  return out;
}

/** three's MathUtils.denormalize, per array type. */
const NORM_SCALE = new Map([
  [Float32Array, undefined],
  [Uint32Array, { div: 4294967295, signed: false }],
  [Uint16Array, { div: 65535, signed: false }],
  [Uint8Array, { div: 255, signed: false }],
  [Int32Array, { div: 2147483647, signed: true }],
  [Int16Array, { div: 32767, signed: true }],
  [Int8Array, { div: 127, signed: true }]
]);
