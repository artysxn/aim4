// Run: node src/cs3d/flinchClips.test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { flinchClipName, hitSide } from './flinchClips.js';

// ---- the quarter a hit came from -------------------------------------------
assert.equal(hitSide(0, 0), 'front');
assert.equal(hitSide(40, 0), 'front');
assert.equal(hitSide(90, 0), 'left', 'Source yaw grows to the left');
assert.equal(hitSide(-90, 0), 'right');
assert.equal(hitSide(180, 0), 'rear');
assert.equal(hitSide(-170, 0), 'rear');
assert.equal(hitSide(10, 170), 'rear', 'wraps: 10 is 160 round from 170');
assert.equal(hitSide(-175, 100), 'left', 'wraps across the seam');
assert.equal(hitSide(NaN, 0), 'front');

// ---- the clip ---------------------------------------------------------------
const set = new Set([
  'flinch_head', 'flinch_head_left', 'flinch_head_right', 'flinch_head_rear', 'flinch_head_pistol', 'flinch_head_rear_pistol',
  'flinch_chest', 'flinch_chest_left', 'flinch_chest_right', 'flinch_chest_rear',
  'flinch_stomach', 'flinch_stomach_rear',
  'flinch_arm_left', 'flinch_arm_right', 'flinch_leg_left', 'flinch_leg_right', 'flinch_leg_right_knife'
]);
const has = (n) => set.has(n);
assert.equal(flinchClipName(has, { hitgroup: 'head' }), 'flinch_head');
assert.equal(flinchClipName(has, { hitgroup: 'head', side: 'left' }), 'flinch_head_left');
assert.equal(flinchClipName(has, { hitgroup: 'head', side: 'rear', weaponClass: 'pistol' }), 'flinch_head_rear_pistol');
assert.equal(flinchClipName(has, { hitgroup: 'head', side: 'left', weaponClass: 'pistol' }), 'flinch_head_pistol', 'the hold before the side');
assert.equal(flinchClipName(has, { hitgroup: 'stomach', side: 'left' }), 'flinch_stomach', 'no side clip: the front one');
assert.equal(flinchClipName(has, { hitgroup: 'stomach', side: 'rear' }), 'flinch_stomach_rear');
assert.equal(flinchClipName(has, { hitgroup: 'leftarm', side: 'rear' }), 'flinch_arm_left', 'limbs have no direction');
assert.equal(flinchClipName(has, { hitgroup: 'rightleg', weaponClass: 'knife' }), 'flinch_leg_right_knife');
assert.equal(flinchClipName(has, { hitgroup: 'chest', weaponClass: 'knife' }), 'flinch_chest', 'a hold the pack lacks: the rifle one');
assert.equal(flinchClipName(has, { hitgroup: 'generic' }), 'flinch_chest');
assert.equal(flinchClipName(has, { hitgroup: 'nonsense', side: 'right' }), 'flinch_chest_right');
assert.equal(flinchClipName(() => false, { hitgroup: 'head' }), '', 'no flinch set in the pack');

// ---- against the real pack, when it is on this machine -----------------------
const manifest = new URL('../../server/data/cs3d/pack/players/manifest.json', import.meta.url);
if (fs.existsSync(manifest)) {
  const clips = JSON.parse(fs.readFileSync(manifest, 'utf8')).anims?.flinch?.clips;
  if (clips) {
    const names = new Set(clips.map((c) => c.name));
    for (const hitgroup of ['head', 'chest', 'stomach', 'leftarm', 'rightarm', 'leftleg', 'rightleg']) {
      for (const side of ['front', 'left', 'right', 'rear']) {
        for (const weaponClass of ['rifle', 'pistol', 'knife']) {
          assert.ok(flinchClipName((n) => names.has(n), { hitgroup, side, weaponClass }), `${hitgroup} ${side} ${weaponClass}`);
        }
      }
    }
  }
}

console.log('flinchClips: ok');
