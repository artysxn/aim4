// Run: node src/replays/viewer/scopeView.test.js

import assert from 'node:assert/strict';
import { LENS_AT, scopeBlur, scopeSpec, scopedHFov, stepScope } from './scopeView.js';

// ---- which weapons scope, and how -----------------------------------------

for (const sniper of ['awp', 'ssg08', 'scar20', 'g3sg1']) {
  const s = scopeSpec(sniper);
  assert.equal(s.lens, true, `${sniper} draws a lens`);
  assert.equal(s.fov, 40);
}
for (const rifle of ['aug', 'sg556']) {
  const s = scopeSpec(rifle);
  assert.equal(s.lens, false, `${rifle} zooms with the gun still up`);
  assert.equal(s.fov, 45);
}
assert.equal(scopeSpec('ak47'), null);
assert.equal(scopeSpec('knife_karambit'), null);
assert.equal(scopeSpec(''), null);

// The tick dictionary and the demo's own spellings land on the same weapon.
assert.equal(scopeSpec('weapon_awp').fov, 40);
assert.equal(scopeSpec('AWP').fov, 40);
assert.equal(scopeSpec('SG 553').fov, 45);
assert.equal(scopeSpec('SSG 08').lens, true);

// The weapon pack wins when it is loaded, and a weapon it says cannot zoom
// falls back to the table rather than to "no scope" only when the table has it.
assert.deepEqual(
  scopeSpec('awp', { zoomLevels: 2, zoomFov: [38, 10], zoomTime: [0.05, 0.07, 0.05], hideViewModelWhenZoomed: true }),
  { fov: 38, lens: true, time: 0.07 }
);
assert.equal(scopeSpec('ak47', { zoomLevels: 0, zoomFov: [90, 90], zoomTime: [0, 0, 0] }), null);

// ---- the transition -------------------------------------------------------

assert.equal(stepScope(0, 1, 0), 0, 'a held frame does not move it');
assert.equal(stepScope(0.4, 1, -0.1), 0.4, 'nor does a backward step');
{
  // In: reaches 1 and stops there, in about the minimum time.
  let a = 0;
  let frames = 0;
  while (a < 1 && frames < 100) {
    a = stepScope(a, 1, 1 / 60, 0.05);
    frames++;
  }
  assert.equal(a, 1);
  assert.ok(frames >= 5 && frames <= 7, `zoom in took ${frames} frames at 60 Hz`);
  // Out: back to exactly 0.
  while (a > 0) a = stepScope(a, 0, 1 / 60, 0.05);
  assert.equal(a, 0);
}
// A slower weapon takes its own time.
assert.ok(stepScope(0, 1, 0.05, 0.1) < stepScope(0, 1, 0.05, 0.05));
assert.ok(LENS_AT > 0 && LENS_AT < 1);

// ---- field of view --------------------------------------------------------

assert.equal(scopedHFov(90, null, 1), 90);
assert.equal(scopedHFov(90, scopeSpec('awp'), 0), 90);
assert.equal(scopedHFov(90, scopeSpec('awp'), 1), 40);
assert.equal(scopedHFov(90, scopeSpec('aug'), 1), 45);
assert.equal(scopedHFov(90, scopeSpec('awp'), 0.5), 65, 'halfway through the zoom');
// The viewer's own wheel zoom and the scope multiply.
assert.equal(scopedHFov(45, scopeSpec('awp'), 1), 20);
assert.equal(scopedHFov(90, scopeSpec('awp'), 3), 40, 'never past fully zoomed');

// ---- hairline blur --------------------------------------------------------

assert.equal(scopeBlur(0), 0);
assert.equal(scopeBlur(30), 0, 'a shuffle keeps the lines sharp');
assert.ok(scopeBlur(100) > 0);
assert.equal(scopeBlur(1000), 6, 'capped');
assert.equal(scopeBlur(undefined), 0);

console.log('scopeView.test: ok');
