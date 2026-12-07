// node scripts/lib/eyeBake.test.mjs
import assert from 'node:assert/strict';
import { Matrix4, Vector3 } from 'three';
import { bakeEyes, irisRadiusOf } from './eyeBake.mjs';

const image = (w, h, channels, fill) => {
  const data = new Uint8Array(w * h * channels);
  for (let i = 0; i < w * h; i++)
    for (let c = 0; c < channels; c++) data[i * channels + c] = typeof fill === 'function' ? fill(i % w, Math.floor(i / w), c) : fill[c];
  return { data, width: w, height: h, channels };
};
const at = (img, x, y) => Array.from(img.data.slice((y * img.width + x) * img.channels, (y * img.width + x) * img.channels + 3));

// An eyeball texture: red sclera, a green iris disc a fifth of the width in radius, alpha marking the iris.
const E = 128;
const eye = image(E, E, 4, (x, y, c) => {
  const iris = Math.hypot(x + 0.5 - E / 2, y + 0.5 - E / 2) < 0.2 * E;
  return c === 3 ? (iris ? 255 : 0) : iris ? [0, 200, 0][c] : [200, 0, 0][c];
});
assert.ok(Math.abs(irisRadiusOf(eye) - 0.2) < 0.01, `iris radius ${irisRadiusOf(eye)}`);

// Two eyes at x = ±2, looking down +z, y up. Each is a flat 2x2 patch one radius in front of its
// bone, mapped onto its own half of a 64x32 sheet. Mesh space is the eyes' space shifted along x.
const R = 1;
const quad = (cx, u0) => ({
  position: new Float32Array([cx - 1, -1, R, cx + 1, -1, R, cx + 1, 1, R, cx - 1, 1, R]),
  uv: new Float32Array([u0, 1, u0 + 0.5, 1, u0 + 0.5, 0, u0, 0]),
  index: new Uint16Array([0, 1, 2, 0, 2, 3])
});
const eyeAt = (cx) => ({ toEye: new Matrix4().makeTranslation(-cx, 0, 0), target: new Vector3(0, 0, 100), up: new Vector3(0, 1, 0) });
const run = (opts = {}) => {
  const base = image(64, 32, 3, [255, 255, 255]);
  const mask = opts.mask || image(64, 32, 3, [255, 0, 0]);
  const done = bakeEyes({ base, mask, eye, prims: [quad(-2, 0), quad(2, 0.5)], eyes: [eyeAt(-2), eyeAt(2)], radius: R, irisSize: 1, pupil: 0.25, ...opts });
  return { base, done };
};

{
  const { base, done } = run();
  assert.equal(done.texels, 64 * 32, 'every texel of both patches is painted');
  assert.equal(done.eyes[0].texels, 32 * 32);
  assert.ok(Math.abs(done.eyes[0].near - R) < 0.05 && done.eyes[0].far < R * 1.8, `surface distance ${done.eyes[0].near}-${done.eyes[0].far}`);
  // The patch is 2 units wide and the texture covers 2R = 2: the sheet's half shows the whole eyeball.
  // Centre of each half: the pupil (radius 0.25 x 2 x 0.4 = 0.2 units = 3.2 texels of 32).
  for (const cx of [16, 48]) {
    const c = at(base, cx, 16);
    assert.ok(c[0] < 40 && c[1] < 40 && c[2] < 40, `pupil at ${cx}: ${c}`);
    // Iris: 5 texels out, inside the iris (radius 0.4 units = 6.4 texels), outside the pupil.
    const i = at(base, cx + 5, 16);
    assert.ok(i[1] > 150 && i[0] < 60, `iris at ${cx}+5: ${i}`);
    // Sclera: 12 texels out.
    const s = at(base, cx + 12, 16);
    assert.ok(s[0] > 150 && s[1] < 60, `sclera at ${cx}+12: ${s}`);
  }
}

{
  // Up is up: a texture whose top half is blue lands on the half of the patch with the larger y.
  const split = image(E, E, 4, (x, y, c) => (c === 3 ? 0 : y < E / 2 ? [0, 0, 250][c] : [250, 250, 0][c]));
  const base = image(64, 32, 3, [255, 255, 255]);
  bakeEyes({ base, mask: image(64, 32, 3, [255, 0, 0]), eye: split, prims: [quad(-2, 0), quad(2, 0.5)], eyes: [eyeAt(-2), eyeAt(2)], radius: R, pupil: 0.001 });
  // uv v = 0 is y = +1 on the patch (see quad), so the sheet's top rows are the eye's top.
  assert.ok(at(base, 16, 4)[2] > 200, `top of the eye reads the texture's top: ${at(base, 16, 4)}`);
  assert.ok(at(base, 16, 27)[2] < 60, `bottom reads the bottom: ${at(base, 16, 27)}`);
}

{
  // Walleye turns each eye away from the other: the iris moves outward on the sheet, mirrored.
  const { base } = run({ walleye: [20, 20] });
  // 20 degrees at one radius is 0.34 units = 5.5 texels. Left eye (sheet x 0..31) is at mesh -x, so its iris moves toward -x.
  const greenCentre = (x0) => {
    let sum = 0;
    let n = 0;
    for (let x = x0; x < x0 + 32; x++) {
      const c = at(base, x, 16);
      if (c[1] > 120 && c[0] < 90) {
        sum += x;
        n++;
      }
    }
    return sum / n;
  };
  const l = greenCentre(0) - 15.5;
  const r = greenCentre(32) - 47.5;
  assert.ok(l < -3 && r > 3 && Math.abs(l + r) < 1.5, `walleye moves the irises apart: ${l.toFixed(1)} ${r.toFixed(1)}`);
}

{
  // Where the mask is empty nothing is touched, and a half mask is a half blend.
  const mask = image(64, 32, 3, (x, y, c) => (c === 0 ? (x < 32 ? 0 : 128) : 0));
  const { base, done } = run({ mask });
  assert.deepEqual(at(base, 16, 16), [255, 255, 255], 'unmasked eye untouched');
  assert.equal(done.eyes[0].texels, 0);
  const s = at(base, 60, 16);
  assert.ok(s[0] > 215 && s[0] < 240 && s[1] > 110 && s[1] < 145, `half-masked sclera is half white: ${s}`);
}

{
  // A surface far from both bones is not an eyeball, whatever the mask says.
  const far = { position: new Float32Array([-1, -1, 9, 1, -1, 9, 1, 1, 9, -1, 1, 9]), uv: quad(0, 0).uv, index: new Uint16Array([0, 1, 2, 0, 2, 3]) };
  const base = image(64, 32, 3, [255, 255, 255]);
  const done = bakeEyes({ base, mask: image(64, 32, 3, [255, 0, 0]), eye, prims: [far], eyes: [eyeAt(-2), eyeAt(2)], radius: R });
  assert.equal(done.texels, 0);
  assert.deepEqual(at(base, 8, 8), [255, 255, 255]);
}

console.log('eyeBake: OK');
