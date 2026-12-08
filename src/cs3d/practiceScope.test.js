// node src/cs3d/practiceScope.test.js
import assert from 'node:assert/strict';
import {
  accuracyMode,
  createScope,
  cycleScope,
  dropScope,
  lensBlur,
  lensUp,
  scopeAfterShot,
  scopeLookScale,
  scopedHFov,
  scopedSpeed,
  stepScope,
  zoomFovs,
  ZOOM_REPEAT
} from './practiceScope.js';

// The pack's rows, trimmed to what the scope reads (server/data/cs3d/pack/weapons).
const AWP = { name: 'awp', zoomLevels: 2, zoomFov: [40, 10], zoomTime: [0.05, 0.05, 0.05], unzoomAfterShot: true, hideViewModelWhenZoomed: true };
const AUG = { name: 'aug', zoomLevels: 1, zoomFov: [45, 90], zoomTime: [0.06, 0.1, 0], unzoomAfterShot: false, hideViewModelWhenZoomed: false };
const SCAR = { name: 'scar20', zoomLevels: 2, zoomFov: [40, 15], zoomTime: [0.05, 0.05, 0.05], unzoomAfterShot: false, hideViewModelWhenZoomed: true };
const AK = { name: 'ak47', zoomLevels: 0, zoomFov: [90, 90] };

// Levels: a second level of 90 is no zoom; a rifle without a scope has none.
assert.deepEqual(zoomFovs(AWP), [40, 10]);
assert.deepEqual(zoomFovs(AUG), [45]);
assert.deepEqual(zoomFovs(AK), []);
assert.deepEqual(zoomFovs({ ...AWP, grenade: true }), []);

// AWP: hip -> 40 -> 10 -> hip, one step per click, never faster than ZOOM_REPEAT.
{
  const s = createScope();
  assert.deepEqual(cycleScope(s, AWP, 1), { from: 0, to: 1 });
  assert.equal(cycleScope(s, AWP, 1 + ZOOM_REPEAT / 2), null, 'a bounced click does not skip a level');
  assert.deepEqual(cycleScope(s, AWP, 1 + ZOOM_REPEAT), { from: 1, to: 2 });
  assert.deepEqual(cycleScope(s, AWP, 2), { from: 2, to: 0 });
  assert.equal(s.level, 0);
}

// The view gets there in the weapon's zoom time, and the look speed and
// accuracy table follow the level.
{
  const s = createScope();
  cycleScope(s, AWP, 0);
  stepScope(s, AWP, 0.025, 0.025);
  assert.ok(s.ratio < 1 && s.ratio > 40 / 90, 'half way through the zoom time');
  stepScope(s, AWP, 0.03, 0.055);
  assert.ok(Math.abs(s.ratio - 40 / 90) < 1e-9, 'there after zoomTime');
  assert.ok(Math.abs(scopedHFov(90, s) - 40) < 1e-9);
  assert.ok(Math.abs(scopedHFov(100, s) - 400 / 9) < 1e-9, 'relative to the player own FOV');
  assert.ok(Math.abs(scopeLookScale(s, AWP) - 40 / 90) < 1e-9);
  assert.equal(accuracyMode(s), 1);
  assert.equal(lensUp(s, AWP), true);
  assert.equal(scopedSpeed(s, 'awp'), 100);
  assert.equal(scopedSpeed(s, 'weapon_ssg08'), 230);
}

// A bolt rifle drops out for the bolt and comes back to the same level when
// the next shot is ready; a click during the bolt is refused.
{
  const s = createScope();
  cycleScope(s, AWP, 0);
  cycleScope(s, AWP, 1);
  stepScope(s, AWP, 1, 1);
  assert.equal(s.level, 2);
  assert.equal(scopeAfterShot(s, AWP, 3.455), true);
  assert.equal(s.level, 0);
  assert.equal(s.ratio, 1, 'the scope comes down at once');
  assert.equal(accuracyMode(s), 0);
  assert.equal(cycleScope(s, AWP, 2, 3.455), null, 'no zoom while the bolt cycles');
  assert.equal(stepScope(s, AWP, 0.016, 3.4), false);
  assert.equal(stepScope(s, AWP, 0.016, 3.456), true, 'back when the bolt is home');
  assert.equal(s.level, 2);
}

// A shot from the hip schedules nothing.
{
  const s = createScope();
  assert.equal(scopeAfterShot(s, AWP, 2), false);
  assert.equal(s.resumeAt, 0);
}

// The semi-automatic sniper and the AUG keep their scope through a shot; the
// AUG's gun stays up and it has only the one level.
{
  const s = createScope();
  cycleScope(s, SCAR, 0);
  assert.equal(scopeAfterShot(s, SCAR, 0.25), false);
  assert.equal(s.level, 1);
  const a = createScope();
  cycleScope(a, AUG, 0);
  assert.equal(a.level, 1);
  assert.equal(lensUp(a, AUG), false);
  assert.equal(scopedSpeed(a, 'aug'), 150);
  assert.deepEqual(cycleScope(a, AUG, 1), { from: 1, to: 0 });
}

// Dropping (new weapon, reload, death) forgets a pending resume.
{
  const s = createScope();
  cycleScope(s, AWP, 0);
  scopeAfterShot(s, AWP, 2);
  dropScope(s, 'ak47');
  assert.equal(stepScope(s, AWP, 0.016, 5), false);
  assert.equal(s.level, 0);
  assert.equal(s.weapon, 'ak47');
}

// The draw and a semi-automatic's cycle hold a zoom back as well.
{
  const s = createScope();
  assert.equal(cycleScope(s, SCAR, 1, 1.2), null, 'still deploying');
  assert.deepEqual(cycleScope(s, SCAR, 1.2, 1.2), { from: 0, to: 1 });
}

// No zoom on a gun without a scope.
assert.equal(cycleScope(createScope(), AK, 0), null);
assert.equal(scopedSpeed(createScope(), 'awp'), null, 'unscoped speed is the weapon table');

// Hairlines: sharp on a scoped AWP standing still, smeared on the move.
assert.ok(lensBlur(0.0022) < 0.5);
assert.equal(lensBlur(0.17648), 10);
assert.equal(lensBlur(0), 0);

console.log('practiceScope.test.js ok');
