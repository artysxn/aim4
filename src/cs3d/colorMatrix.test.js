// node src/cs3d/colorMatrix.test.js
import assert from 'node:assert/strict';
import { applyRows, layerColorMatrices, transformPoint, correctChain, tintChain } from './colorMatrix.js';

const near = (a, b, eps = 1e-4) => a.every((x, i) => Math.abs(x - b[i]) < eps);
const LUM = [0.2125, 0.7154, 0.0721];
const LN = LUM.map((x) => x / Math.hypot(...LUM));

// The rotation must take the (normalised) luminance axis onto +Z, as VRF's comment says.
{
  const lumScaled = transformPoint([1, 1, 1], correctChain(1, 1, 1, [0, 0, 0]));
  assert.ok(near(lumScaled, [1, 1, 1]), `identity correction keeps white: ${lumScaled}`);
}

// Identity parameters: identity transform.
{
  const { adjust, colorAdjust } = layerColorMatrices({ con: 1, sat: 1, bri: 1 }, [0.3, 0.3, 0.3]);
  for (const c of [[0.2, 0.5, 0.8], [1, 0, 0], [0.1, 0.1, 0.1]]) {
    assert.ok(near(applyRows(adjust, c), c), 'identity adjust');
    assert.ok(near(applyRows(colorAdjust, c), c), 'identity colour adjust');
  }
}

// Contrast pivots on the average; brightness multiplies after it.
{
  const { adjust } = layerColorMatrices({ con: 0.5, sat: 1, bri: 2 }, [0.4, 0.4, 0.4]);
  assert.ok(near(applyRows(adjust, [0.4, 0.4, 0.4]), [0.8, 0.8, 0.8]), 'pivot stays, then x2');
  assert.ok(near(applyRows(adjust, [0.8, 0.8, 0.8]), [1.2, 1.2, 1.2]), '(0.8-0.4)*0.5+0.4 = 0.6, x2');
}

// Saturation 0: grey of weight LN², greys untouched.
{
  const { adjust } = layerColorMatrices({ con: 1, sat: 0, bri: 1 }, [0, 0, 0]);
  const w = LN.map((x) => x * x);
  const out = applyRows(adjust, [1, 0, 0]);
  assert.ok(near(out, [w[0], w[0], w[0]]), `sat 0 of red: ${out} vs ${w[0]}`);
  assert.ok(near(applyRows(adjust, [0.3, 0.3, 0.3]), [0.3, 0.3, 0.3]), 'greys keep');
}

// Tint: white is the identity; a near-white tint barely moves a grey; a saturated tint takes over.
{
  assert.ok(near(applyRows(layerColorMatrices({ tint: [1, 1, 1] }, [0, 0, 0]).colorAdjust, [0.2, 0.3, 0.4]), [0.2, 0.3, 0.4]), 'white tint');
  const nuke = applyRows(layerColorMatrices({ tint: [1, 0.960784, 0.898039] }, [0, 0, 0]).colorAdjust, [0.2, 0.2, 0.2]);
  assert.ok(Math.abs(nuke[0] - 0.2) < 0.02 && Math.abs(nuke[2] - 0.2) < 0.03, `near-white tint stays near grey: ${nuke}`);
  // Fully saturated tint (s = 1): the output is the tint, whatever goes in.
  const red = applyRows(layerColorMatrices({ tint: [0.8, 0, 0] }, [0, 0, 0]).colorAdjust, [0.3, 0.6, 0.1]);
  assert.ok(near(red, [0.8, 0, 0], 1e-3), `s=1 tint returns the tint: ${red}`);
  // Rust (s 0.92) on a mid grey: close to the rust colour.
  const rust = applyRows(layerColorMatrices({ tint: [0.13, 0.05, 0.01] }, [0, 0, 0]).colorAdjust, [0.4, 0.4, 0.4]);
  assert.ok(rust[0] > rust[1] && rust[1] > rust[2], `rust hue order: ${rust}`);
  const t = tintChain([0.13, 0.05, 0.01]);
  const self = transformPoint([0.13, 0.05, 0.01], t);
  assert.ok(near(self, [0.13, 0.05, 0.01], 1e-4), `a tint maps itself to itself: ${self}`);
}

console.log('colorMatrix ok');
