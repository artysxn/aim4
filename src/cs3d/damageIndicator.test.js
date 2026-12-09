// Run: node src/cs3d/damageIndicator.test.js
import assert from 'node:assert/strict';
import { INDICATOR_SECONDS, indicatorAlpha, indicatorAngle } from './damageIndicator.js';

const eye = { x: 0, y: 0 };
// Looking down +x (Source yaw 0); +y is to the left.
assert.equal(indicatorAngle(0, eye, { x: 100, y: 0 }), 0, 'from the front');
assert.equal(indicatorAngle(0, eye, { x: 0, y: 100 }), -90, 'from the left');
assert.equal(indicatorAngle(0, eye, { x: 0, y: -100 }), 90, 'from the right');
assert.equal(Math.abs(indicatorAngle(0, eye, { x: -100, y: 0 })), 180, 'from behind');
// Turn to face it and it comes round to the front.
assert.equal(indicatorAngle(90, eye, { x: 0, y: 100 }), 0);
assert.equal(indicatorAngle(180, eye, { x: 0, y: 100 }), 90, 'facing -x, a shot from +y is on the right');
assert.ok(Math.abs(indicatorAngle(170, eye, { x: -100, y: -17.6327 }) + 20) < 1e-3, 'wraps across the seam');
assert.equal(indicatorAngle(45, eye, eye), 0, 'no direction: drawn ahead');

assert.equal(indicatorAlpha(0), 1);
assert.equal(indicatorAlpha(0.2), 1);
assert.ok(indicatorAlpha(0.7) > 0 && indicatorAlpha(0.7) < 1);
assert.equal(indicatorAlpha(INDICATOR_SECONDS), 0);
assert.equal(indicatorAlpha(-1), 0);

console.log('damageIndicator: ok');
