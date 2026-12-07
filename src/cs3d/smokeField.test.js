// Run: node src/cs3d/smokeField.test.js

import assert from 'node:assert/strict';
import { bakeCloudNoise, bakeSmokeField, FIELD_RES } from './smokeField.js';
import { buildSmokeVolume } from '../../shared/sim3d/smokeVolume.js';
import { sourceToScene } from '../../shared/sim3d/units.js';

const at = (f, x, y, z) => {
  const i = Math.min(f.dims[0] - 1, Math.max(0, Math.floor((x - f.min[0]) / f.voxel[0])));
  const j = Math.min(f.dims[1] - 1, Math.max(0, Math.floor((y - f.min[1]) / f.voxel[1])));
  const k = Math.min(f.dims[2] - 1, Math.max(0, Math.floor((z - f.min[2]) / f.voxel[2])));
  const n = (i + f.dims[0] * (j + f.dims[1] * k)) * 4;
  return { d: f.data[n] / 255, sun: f.data[n + 1] / 255, sky: f.data[n + 2] / 255, seat: f.data[n + 3] / 255 };
};

// An open-air smoke: no world, so the fill is the free dome.
const vol = buildSmokeVolume({ origin: { x: 0, y: 0, z: 0 } });
const centre = sourceToScene(vol.origin.x, vol.origin.y, vol.origin.z);
const t0 = performance.now();
const field = bakeSmokeField({ vol, toSun: [0, 1, 0] });
const ms = performance.now() - t0;

assert.deepEqual(field.dims, [FIELD_RES, FIELD_RES, FIELD_RES], 'always the texture size');
assert.ok(field.voxel.every((v) => v >= 8 && v < 20), `voxel ${field.voxel}`);
assert.equal(field.data.length, field.dims[0] * field.dims[1] * field.dims[2] * 4);
assert.ok(field.filled > 1000, `${field.filled} voxels with smoke in them`);
assert.ok(ms < 400, `bake took ${ms.toFixed(0)} ms`);

// The middle is solid smoke: the fill has no dip where cells meet.
const mid = at(field, centre[0], centre[1], centre[2]);
assert.ok(mid.d > 0.95, `centre density ${mid.d}`);
// Far outside the cloud there is none.
assert.equal(at(field, centre[0] + 2000, centre[1], centre[2]).d, 0);
// A smoke in a long corridor keeps the same texture with longer voxels.
{
  const corridor = { cells: Array.from({ length: 40 }, (_, i) => ({ x: i * 32, y: 0, z: 0, d: i })), cell: 32 };
  const f = bakeSmokeField({ vol: corridor });
  assert.deepEqual(f.dims, [FIELD_RES, FIELD_RES, FIELD_RES]);
  assert.ok(f.voxel[0] > f.voxel[1] * 2, `long axis stretched (${f.voxel})`);
  assert.ok(at(f, 20 * 32, 0, 0).d > 0.9, 'still solid along it');
}

// Sun straight overhead: the top of the cloud is lit, the bottom is in its own shadow.
let top = null;
let bottom = null;
for (let y = centre[1] + 400; y > centre[1] - 400; y -= 4) {
  const s = at(field, centre[0], y, centre[2]);
  if (s.d > 0.3) {
    if (!top) top = s;
    bottom = s;
  }
}
assert.ok(top && bottom, 'found the cloud along the vertical');
assert.ok(top.sun > 0.6, `top of the cloud sees the sun (${top.sun})`);
assert.ok(bottom.sun < top.sun * 0.5, `bottom is shadowed by the cloud above (${bottom.sun} vs ${top.sun})`);
assert.ok(bottom.sky < top.sky, 'and sees less sky');

// The seat runs from the middle outward, the way the fill flooded.
const edgeSeat = (() => {
  for (let x = centre[0] + 400; x > centre[0]; x -= 4) {
    const s = at(field, x, centre[1], centre[2]);
    if (s.d > 0.2) return s.seat;
  }
  return 0;
})();
assert.ok(edgeSeat > mid.seat, `the edge arrives after the middle (${edgeSeat} > ${mid.seat})`);

// An HE hole empties the middle.
const holed = bakeSmokeField({ vol, holes: [{ x: centre[0], y: centre[1], z: centre[2], r: 100 }], toSun: [0, 1, 0] });
assert.ok(at(holed, centre[0], centre[1], centre[2]).d < 0.02, 'nothing left at the blast');

// The knit-back: cells weighted to zero contribute nothing.
const gone = bakeSmokeField({ vol, weightOf: () => 0 });
assert.equal(gone.filled, 0);

// ---- noise --------------------------------------------------------------------
{
  const n = 16;
  const noise = bakeCloudNoise(n);
  assert.equal(noise.length, n ** 3);
  let min = 255;
  let max = 0;
  for (const v of noise) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  assert.equal(min, 0);
  assert.equal(max, 255);
  // It tiles: the two faces of each axis differ from each other no more than
  // neighbouring slices do on average.
  const v = (i, j, k) => noise[i + n * (j + n * k)];
  let seam = 0;
  let inner = 0;
  for (let j = 0; j < n; j++) {
    for (let k = 0; k < n; k++) {
      seam += Math.abs(v(0, j, k) - v(n - 1, j, k));
      inner += Math.abs(v(n / 2, j, k) - v(n / 2 - 1, j, k));
    }
  }
  assert.ok(seam < inner * 2, `seam ${seam} vs inner ${inner}`);
  // Deterministic.
  assert.deepEqual(bakeCloudNoise(n), noise);
}

console.log(`smokeField.test: ok (bake ${ms.toFixed(1)} ms, dims ${field.dims.join('x')})`);
