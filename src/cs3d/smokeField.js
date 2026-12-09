// ---------------------------------------------------------------------------
// src/cs3d/smokeField.js
// The CPU half of the volumetric smoke: what the GPU marches through.
//
// Two bakes, both plain arrays so they run (and are tested) in node:
//
//   bakeSmokeField   one cloud's flood fill (shared/sim3d/smokeVolume.js) as a
//                    small 3D texture, four bytes a voxel:
//                      R  density, 0..1
//                      G  how much SUNLIGHT reaches the voxel through the rest
//                         of the cloud (transmittance toward the sun)
//                      B  how much SKY reaches it from above
//                      A  where the voxel sits in the fill order, 0..1, so the
//                         cloud can unfold the way it flooded
//
//   bakeCloudNoise   one tiling volume of billowy cloud noise, shared by every
//                    cloud: inverted Worley in three octaves, the shape a
//                    cumulus edge erodes into.
//
// Why bake the light at all: lighting a volume properly means marching toward
// the sun from every sample, which is what makes the reference implementation
// (a port of Acerola's voxel smoke) cost ~2,500 density lookups a pixel. The
// cloud only changes when it is born or an HE goes off in it, so the light is
// worked out here once per change instead of millions of times a frame, and
// the shader reads it with the density in the same texture fetch. The noise
// erodes the edges on the GPU, so the fine detail is still per pixel.
//
// Coordinates: the fill is in the SOURCE frame (z up); everything baked here
// is in the SCENE frame (y up), the one the renderer draws in. One unit is one
// game unit either way.
// ---------------------------------------------------------------------------

import { sourceToScene } from '../../shared/sim3d/units.js';
import { SMOKE_HANG_MAX, SMOKE_SQUAT, smokeCost } from '../../shared/sim3d/smokeVolume.js';

/**
 * Voxels along each axis, always. Fixed because the GPU texture a cloud is
 * drawn from is created once and refilled in place: three r169 keeps the
 * texture a material compiled against, so a re-bake (an HE hole) cannot hand
 * it a texture of a different size. The voxel size stretches per axis instead,
 * ~12 units for an open-air cloud and coarser along a long corridor.
 */
export const FIELD_RES = 48;
/** The smallest voxel worth having, scene units: a small cloud is padded rather than over-resolved. */
const MIN_VOXEL = 8;

/**
 * Each fill cell is splatted as a soft ball this many lattice pitches across,
 * summed with its neighbours and clipped at 1. Summing (not taking the max) is
 * what stops a dip appearing wherever two cells meet.
 */
const KERNEL_PITCHES = 1.6;
const KERNEL_STRENGTH = 0.85;

/**
 * The fill's own outline, units of its squat-weighted cost (smokeVolume.js):
 * density fades to nothing over ENVELOPE_SOFT inside the cost of its last
 * cell plus ENVELOPE_PAD.
 *
 * The cells stand in flat layers a lattice pitch apart, and the balls they
 * are splatted as follow them: a dome in the open came out as a stack of
 * tiers, the top one a hat set back 60 units from the rim of the one under
 * it. The fill is cheapest-first, so every point it could reach that costs
 * less than its last cell is in it, and that cost is the cloud's smooth
 * outline wherever the budget (not a wall) stopped it. A corridor cloud's
 * last cell is far down the corridor, so its outline lies well outside
 * anything the walls let it reach and takes nothing off.
 */
const ENVELOPE_PAD = 24;
/**
 * Wide on purpose: it is laid on the density after the clip, so this is the
 * ramp the noise erodes into (EROSION bites up to 0.62 off it). Over 44 units
 * of the unclipped sum the ramp came out ~18 units deep and the noise could
 * only move the surface a few units either way: a smooth blob with a fine
 * grain where CS2 has cauliflower lumps.
 */
const ENVELOPE_SOFT = 80;

/**
 * Extinction at density 1, per game unit: the same number the shader uses for
 * what you see through the cloud. ~0.045 makes 60 units of full density take
 * out 93% of the light, which is a smoke you cannot see through.
 */
export const SMOKE_SIGMA = 0.045;

/**
 * How much of that extinction the LIGHT feels on its way in. Less than one:
 * light scattered many times inside a cloud gets further than a single beam
 * would, and a cloud lit by single scattering alone has a coal-black core.
 */
const SUN_SIGMA_SCALE = 0.35;
const SKY_SIGMA_SCALE = 0.5;

/** The HE's pull on the cloud, matching nadeEffects' constants of the same name. */
const HE_PULL_RADIUS = 340;
const HE_PULL_SECONDS = 6;
const HE_PULL_MAX = 0.55;

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

/**
 * @param {object} o
 * @param {{cells: {x,y,z,d}[], cell: number}} o.vol    from buildSmokeVolume (Source frame)
 * @param {(i: number) => number} [o.weightOf]          0..1 per cell: the HE knit-back
 * @param {{x,y,z,age}[]|null} [o.pulls]                live blasts, SCENE frame
 * @param {{x,y,z,r}[]|null} [o.holes]                  open holes, SCENE frame
 * @param {number[]} [o.toSun]                          unit vector toward the sun, SCENE frame
 * @returns {{ dims: number[], min: number[], size: number[], voxel: number, data: Uint8Array, filled: number }}
 */
export function bakeSmokeField({ vol, weightOf = null, pulls = null, holes = null, toSun = [0.3, 0.8, 0.4] }) {
  const cells = vol?.cells || [];
  const pitch = vol?.cell || 32;
  const R = pitch * KERNEL_PITCHES * 0.5 * 2; // kernel radius: 1.6 pitches across → reaches 1.6 pitches out
  let maxD = 1e-6;
  for (const c of cells) if (c.d > maxD) maxD = c.d;

  // Cells in the scene frame, pulled toward any live blast.
  const pts = [];
  for (let i = 0; i < cells.length; i++) {
    const w = weightOf ? weightOf(i) : 1;
    if (!(w > 0)) continue;
    const p = sourceToScene(cells[i].x, cells[i].y, cells[i].z);
    let x = p[0];
    let y = p[1];
    let z = p[2];
    if (pulls) {
      let best = 0;
      let bx = 0;
      let by = 0;
      let bz = 0;
      for (const b of pulls) {
        const dx = b.x - x;
        const dy = b.y - y;
        const dz = b.z - z;
        const d = Math.hypot(dx, dy, dz);
        if (d > HE_PULL_RADIUS || d < 1e-3) continue;
        const pull = HE_PULL_MAX * Math.max(0, 1 - b.age / HE_PULL_SECONDS) * (1 - d / HE_PULL_RADIUS);
        if (pull > best) {
          best = pull;
          bx = dx;
          by = dy;
          bz = dz;
        }
      }
      x += bx * best;
      y += by * best;
      z += bz * best;
    }
    // Height of the floor under the cell, from the fill centre (Source z).
    const cz = cells[i].z - (vol.origin?.z ?? cells[i].z);
    const rest = cells[i].rest ?? Math.max(0, cz);
    const floor = cz - Math.min(rest, SMOKE_HANG_MAX);
    pts.push({ x, y, z, w: Math.min(1, w), seat: cells[i].d / maxD, up: cells[i].up || SMOKE_SQUAT, floor });
  }

  // Bounds: the cells plus a kernel radius and a voxel of slack.
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) {
    const v = [p.x, p.y, p.z];
    for (let a = 0; a < 3; a++) {
      if (v[a] < lo[a]) lo[a] = v[a];
      if (v[a] > hi[a]) hi[a] = v[a];
    }
  }
  if (!pts.length) {
    const o = vol?.origin ? sourceToScene(vol.origin.x, vol.origin.y, vol.origin.z) : [0, 0, 0];
    for (let a = 0; a < 3; a++) {
      lo[a] = o[a];
      hi[a] = o[a];
    }
  }
  const pad = R + MIN_VOXEL * 2;
  const dims = [FIELD_RES, FIELD_RES, FIELD_RES];
  const vs = [0, 1, 2].map((a) => Math.max(MIN_VOXEL, (hi[a] - lo[a] + pad * 2) / FIELD_RES));
  const size = vs.map((v) => v * FIELD_RES);
  // Centred on the cloud, so the padding a small cloud gets is even all round.
  const min = [0, 1, 2].map((a) => (lo[a] + hi[a]) / 2 - size[a] / 2);
  const voxel = Math.min(...vs);
  const [nx, ny, nz] = dims;
  const count = nx * ny * nz;
  const idx = (i, j, k) => i + nx * (j + ny * k);

  // Density: sum of soft balls, clipped. Seat: the density-weighted mean.
  // So are the climb weighting and the floor height the outline measures
  // with: a voxel up against a wall belongs to cells that were allowed to
  // stand taller, one at the foot of a ledge to cells resting on the floor.
  const dens = new Float32Array(count);
  const seatSum = new Float32Array(count);
  const upSum = new Float32Array(count);
  const floorSum = new Float32Array(count);
  const R2 = R * R;
  for (const p of pts) {
    const i0 = Math.max(0, Math.floor((p.x - R - min[0]) / vs[0]));
    const i1 = Math.min(nx - 1, Math.ceil((p.x + R - min[0]) / vs[0]));
    const j0 = Math.max(0, Math.floor((p.y - R - min[1]) / vs[1]));
    const j1 = Math.min(ny - 1, Math.ceil((p.y + R - min[1]) / vs[1]));
    const k0 = Math.max(0, Math.floor((p.z - R - min[2]) / vs[2]));
    const k1 = Math.min(nz - 1, Math.ceil((p.z + R - min[2]) / vs[2]));
    for (let k = k0; k <= k1; k++) {
      const vz = min[2] + (k + 0.5) * vs[2] - p.z;
      for (let j = j0; j <= j1; j++) {
        const vy = min[1] + (j + 0.5) * vs[1] - p.y;
        for (let i = i0; i <= i1; i++) {
          const vx = min[0] + (i + 0.5) * vs[0] - p.x;
          const r2 = vx * vx + vy * vy + vz * vz;
          if (r2 >= R2) continue;
          const f = 1 - r2 / R2;
          const kw = KERNEL_STRENGTH * f * f * p.w;
          const n = idx(i, j, k);
          dens[n] += kw;
          seatSum[n] += kw * p.seat;
          upSum[n] += kw * p.up;
          floorSum[n] += kw * p.floor;
        }
      }
    }
  }

  // Holes an HE blew: nothing inside, a short soft rim.
  if (holes?.length) {
    for (let k = 0; k < nz; k++) {
      const z = min[2] + (k + 0.5) * vs[2];
      for (let j = 0; j < ny; j++) {
        const y = min[1] + (j + 0.5) * vs[1];
        for (let i = 0; i < nx; i++) {
          const n = idx(i, j, k);
          if (!(dens[n] > 0)) continue;
          const x = min[0] + (i + 0.5) * vs[0];
          for (const h of holes) {
            if (!(h.r > 0)) continue;
            const d = Math.hypot(x - h.x, y - h.y, z - h.z);
            if (d < h.r + 12) dens[n] *= clamp01((d - (h.r - 12)) / 24);
          }
        }
      }
    }
  }

  let filled = 0;
  for (let n = 0; n < count; n++) {
    const seat = dens[n] > 0 ? seatSum[n] / dens[n] : 1;
    seatSum[n] = seat;
    upSum[n] = dens[n] > 0 ? upSum[n] / dens[n] : SMOKE_SQUAT;
    floorSum[n] = dens[n] > 0 ? floorSum[n] / dens[n] : 0;
    dens[n] = Math.min(1, dens[n]);
  }

  // The outline (ENVELOPE_PAD), on the clipped density: scene voxel back to
  // the fill's source frame, measured with the fill's own cost (smokeCost),
  // so the part of a cloud that poured off a ledge or stood up a wall is
  // inside it rather than faded out as if it had hung there.
  const o = vol?.origin;
  if (o && cells.length) {
    const edge = maxD + ENVELOPE_PAD;
    for (let k = 0; k < nz; k++) {
      const dy = -(min[2] + (k + 0.5) * vs[2]) - o.y;
      for (let j = 0; j < ny; j++) {
        const dz = min[1] + (j + 0.5) * vs[1] - o.z;
        for (let i = 0; i < nx; i++) {
          const n = idx(i, j, k);
          if (!(dens[n] > 0)) continue;
          const dx = min[0] + (i + 0.5) * vs[0] - o.x;
          const rest = Math.max(0, dz - floorSum[n]);
          const e = (edge - smokeCost(dx, dy, dz, upSum[n], vol.fall !== false, rest)) / ENVELOPE_SOFT;
          if (e < 1) dens[n] *= e > 0 ? e * e * (3 - 2 * e) : 0;
        }
      }
    }
  }

  for (let n = 0; n < count; n++) if (dens[n] > 0.01) filled++;

  // Sky: transmittance from straight above, one pass down each column.
  const sky = new Float32Array(count);
  const skyStep = SMOKE_SIGMA * SKY_SIGMA_SCALE * vs[1];
  for (let k = 0; k < nz; k++) {
    for (let i = 0; i < nx; i++) {
      let tau = 0;
      for (let j = ny - 1; j >= 0; j--) {
        const n = idx(i, j, k);
        // Half of this voxel's own density: light reaching its middle.
        sky[n] = Math.exp(-(tau + dens[n] * skyStep * 0.5));
        tau += dens[n] * skyStep;
      }
    }
  }

  // Sun: transmittance toward the sun from each voxel that has smoke in it.
  const sun = new Float32Array(count);
  const len = Math.hypot(toSun[0], toSun[1], toSun[2]) || 1;
  const sx = toSun[0] / len;
  const sy = toSun[1] / len;
  const sz = toSun[2] / len;
  // Stepped one smallest-voxel at a time in WORLD units, converted to voxel
  // coordinates per axis, since the voxels need not be cubes.
  const stepLen = voxel;
  const sunStep = SMOKE_SIGMA * SUN_SIGMA_SCALE * stepLen;
  const gx = (sx * stepLen) / vs[0];
  const gy = (sy * stepLen) / vs[1];
  const gz = (sz * stepLen) / vs[2];
  const maxSteps = Math.ceil(Math.hypot(nx * vs[0], ny * vs[1], nz * vs[2]) / stepLen);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const n = idx(i, j, k);
        if (!(dens[n] > 0.002)) {
          sun[n] = 1;
          continue;
        }
        let tau = dens[n] * sunStep * 0.5;
        let fx = i + 0.5;
        let fy = j + 0.5;
        let fz = k + 0.5;
        for (let s = 0; s < maxSteps; s++) {
          fx += gx;
          fy += gy;
          fz += gz;
          const ii = Math.floor(fx);
          const jj = Math.floor(fy);
          const kk = Math.floor(fz);
          if (ii < 0 || jj < 0 || kk < 0 || ii >= nx || jj >= ny || kk >= nz) break;
          tau += dens[idx(ii, jj, kk)] * sunStep;
          if (tau > 8) break;
        }
        sun[n] = Math.exp(-tau);
      }
    }
  }

  const data = new Uint8Array(count * 4);
  for (let n = 0; n < count; n++) {
    data[n * 4] = Math.round(dens[n] * 255);
    data[n * 4 + 1] = Math.round(clamp01(sun[n]) * 255);
    data[n * 4 + 2] = Math.round(clamp01(sky[n]) * 255);
    data[n * 4 + 3] = Math.round(clamp01(seatSum[n]) * 255);
  }
  return { dims, min, size, voxel: vs, data, filled };
}

// ---- noise -------------------------------------------------------------------

/** A small integer hash, stable across runs: the same smoke looks the same in every replay. */
function hash3(x, y, z, seed) {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647 + seed * 144665) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Tiling Worley distance to the nearest feature point, cells per side `cells`, at a point in [0,1)^3. */
function worley(px, py, pz, cells, seed) {
  const x = px * cells;
  const y = py * cells;
  const z = pz * cells;
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  let best = 9;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cx = xi + dx;
        const cy = yi + dy;
        const cz = zi + dz;
        // Wrap the cell index so the volume tiles.
        const wx = ((cx % cells) + cells) % cells;
        const wy = ((cy % cells) + cells) % cells;
        const wz = ((cz % cells) + cells) % cells;
        const fx = cx + hash3(wx, wy, wz, seed);
        const fy = cy + hash3(wx, wy, wz, seed + 1);
        const fz = cz + hash3(wx, wy, wz, seed + 2);
        const d = (fx - x) ** 2 + (fy - y) ** 2 + (fz - z) ** 2;
        if (d < best) best = d;
      }
    }
  }
  return Math.min(1, Math.sqrt(best));
}

/** Noise volume size: 48^3 bakes in ~0.25 s at map load (64^3 took 0.6 s). */
export const NOISE_RES = 48;

/**
 * Billowy, tiling cloud noise: 1 - Worley at three octaves, weighted 0.625 /
 * 0.25 / 0.125. Inverted Worley is round where it is high and creased where
 * cells meet, which is what a cumulus edge looks like when it is eroded by it.
 *
 * @param {number} [n]  voxels per side
 * @returns {Uint8Array} n^3 bytes, x fastest
 */
export function bakeCloudNoise(n = NOISE_RES) {
  const out = new Uint8Array(n * n * n);
  const octaves = [
    [3, 0.625],
    [6, 0.25],
    [12, 0.125]
  ];
  let lo = Infinity;
  let hi = -Infinity;
  const raw = new Float32Array(out.length);
  for (let k = 0; k < n; k++) {
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const px = (i + 0.5) / n;
        const py = (j + 0.5) / n;
        const pz = (k + 0.5) / n;
        let v = 0;
        for (let o = 0; o < octaves.length; o++) v += (1 - worley(px, py, pz, octaves[o][0], o * 7)) * octaves[o][1];
        const m = i + n * (j + n * k);
        raw[m] = v;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
  }
  const span = hi - lo || 1;
  for (let m = 0; m < out.length; m++) out[m] = Math.round(((raw[m] - lo) / span) * 255);
  return out;
}
