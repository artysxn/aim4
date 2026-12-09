// Run: node src/cs3d/soundEvents.test.js

import assert from 'node:assert/strict';
import {
  armorCovers,
  hurtEvent,
  airAbsorption,
  audibleRange,
  curveGain,
  eventFiles,
  hasSilencer,
  impactEvent,
  mixGain,
  occlusionBands,
  resolveVoices,
  shotEvent,
  stereoShare
} from './soundEvents.js';

// The AK's two events as the game ships them (curves from
// soundevents/game_sounds_weapons.vsndevts_c).
const manifest = {
  weapons: {
    ak47: { single: 'Weapon_AK47.Single' },
    m4a1_silencer: { single: 'Weapon_M4A1.Single', silenced: 'Weapon_M4A1.Silenced' },
    // As cs3d:sounds v4 packed it: the weapon table gives the M4A4 the
    // M4A1-S's silenced event too.
    m4a1: { single: 'Weapon_M4A4.Single', silenced: 'Weapon_M4A1.Silenced' },
    awp: { single: 'Weapon_AWP.Single', zoomIn: 'Weapon_AWP.Zoom', zoomOut: 'Weapon_AWP.ZoomOut' }
  },
  events: {
    'Weapon_AK47.Single': {
      files: ['weapons/ak47/ak47_01.m4a', 'weapons/ak47/ak47_02.m4a', 'weapons/ak47/ak47_04.m4a'],
      children: ['Weapon_AK47.SingleDistant'],
      volume: 1.1,
      pitch: 1,
      pitchRand: [0, 0],
      volumeRand: [0, 0],
      delay: 0,
      offsetZ: 60,
      curve: [[25, 0.8], [30, 1], [175.7, 1], [440, 0.735], [1288, 0.331], [2500, 0.015]]
    },
    'Weapon_AK47.SingleDistant': {
      files: ['weapons/ak47/ak47_distant.m4a'],
      children: [],
      volume: 0.5,
      pitch: 1,
      pitchRand: [-0.02, 0.02],
      volumeRand: [0, 0],
      delay: 0,
      offsetZ: 60,
      curve: [[800, 0], [2336, 0.54], [2869, 0.1]]
    },
    'Weapon_M4A1.Single': { files: ['weapons/m4a1/m4a1_01.m4a'], children: [], volume: 1, pitch: 1, curve: [] },
    'Weapon_M4A1.Silenced': { files: ['weapons/m4a1/m4a1_silencer_01.m4a'], children: [], volume: 0.8, pitch: 1, curve: [] },
    Loop: { files: ['a.m4a'], children: ['Loop'], volume: 1, pitch: 1, curve: [] }
  }
};
const AK = manifest.events['Weapon_AK47.Single'].curve;

// ---- the curve ------------------------------------------------------------

assert.equal(curveGain(AK, 0), 0.8, 'closer than the first point is the first point');
assert.equal(curveGain(AK, 30), 1);
assert.equal(curveGain(AK, 100), 1, 'flat between two equal points');
assert.ok(Math.abs(curveGain(AK, (175.7 + 440) / 2) - (1 + 0.735) / 2) < 1e-9, 'halfway is the mean');
assert.equal(curveGain(AK, 2500), 0.015);
assert.equal(curveGain(AK, 9000), 0.015, 'past the last point stays at the last point');
assert.equal(curveGain([], 500), 1, 'no curve, no attenuation');
assert.equal(curveGain(null, 500), 1);
assert.equal(curveGain(AK, NaN), 0.8);
assert.equal(curveGain(AK, -5), 0.8);
// A curve can be written with two points at one distance (a step).
assert.equal(curveGain([[0, 1], [100, 1], [100, 0.2], [200, 0]], 100), 1);

assert.equal(audibleRange(AK), Infinity, 'the AK is never fully silent by its own curve');
assert.equal(audibleRange([[0, 1], [1400, 0]]), 1400);
assert.equal(audibleRange([]), Infinity);

// ---- which event ----------------------------------------------------------

assert.equal(shotEvent(manifest, 'ak47'), 'Weapon_AK47.Single');
assert.equal(shotEvent(manifest, 'm4a1_silencer'), 'Weapon_M4A1.Silenced', 'a silenced gun is assumed silenced');
assert.equal(shotEvent(manifest, 'm4a1'), 'Weapon_M4A4.Single', 'the M4A4 has no silencer, whatever the table lists');
assert.equal(shotEvent(manifest, 'knife_karambit'), '');
assert.equal(hasSilencer('usp_silencer'), true);
assert.equal(hasSilencer('m4a1'), false);
assert.equal(hasSilencer(''), false);

const impacts = { impacts: { default: 'Default.BulletImpact', concrete: 'Concrete.BulletImpact', no_decal: '' } };
assert.equal(impactEvent(impacts, 'concrete'), 'Concrete.BulletImpact');
assert.equal(impactEvent(impacts, 'Concrete'), 'Concrete.BulletImpact', 'surface names are matched without case');
assert.equal(impactEvent(impacts, 'vrf_unknown_key_2838185980'), 'Default.BulletImpact', 'an unknown surface sounds like the default');
assert.equal(impactEvent(impacts, 'no_decal'), '', 'a surface the game leaves silent stays silent');
assert.equal(impactEvent(impacts, undefined), 'Default.BulletImpact');
assert.equal(impactEvent({}, 'concrete'), '', 'an older pack has no impact sounds');
assert.equal(shotEvent(null, 'ak47'), '');

assert.deepEqual(
  [...eventFiles(manifest, 'Weapon_AK47.Single')].sort(),
  ['weapons/ak47/ak47_01.m4a', 'weapons/ak47/ak47_02.m4a', 'weapons/ak47/ak47_04.m4a', 'weapons/ak47/ak47_distant.m4a']
);
assert.deepEqual([...eventFiles(manifest, 'Loop')], ['a.m4a'], 'a cycle of children ends');
assert.deepEqual([...eventFiles(manifest, 'nope')], []);

// ---- voices ---------------------------------------------------------------

const first = () => 0; // always the first sample, the low end of every range

// In the hand: the near sample alone. The distant one is silent this close.
{
  const v = resolveVoices(manifest, 'Weapon_AK47.Single', 0, first);
  assert.equal(v.length, 1);
  assert.equal(v[0].file, 'weapons/ak47/ak47_01.m4a');
  assert.ok(Math.abs(v[0].gain - 1.1 * 0.8) < 1e-9);
  assert.equal(v[0].rate, 1);
  assert.equal(v[0].offsetZ, 60);
}

// Mid range: both, the distant one coming in under the near one.
{
  const v = resolveVoices(manifest, 'Weapon_AK47.Single', 1600, first);
  assert.deepEqual(v.map((x) => x.file).sort(), ['weapons/ak47/ak47_01.m4a', 'weapons/ak47/ak47_distant.m4a']);
  const near = v.find((x) => x.file.endsWith('ak47_01.m4a'));
  const far = v.find((x) => x.file.endsWith('distant.m4a'));
  assert.ok(near.gain > 0.2 && near.gain < 0.37);
  assert.ok(far.gain > 0.1 && far.gain < 0.2);
  assert.equal(far.rate, 0.98, 'the low end of its pitch range');
}

// Across the map: the distant sample carries it.
{
  const v = resolveVoices(manifest, 'Weapon_AK47.Single', 2500, first);
  const near = v.find((x) => x.file.endsWith('ak47_01.m4a'));
  const far = v.find((x) => x.file.endsWith('distant.m4a'));
  assert.ok(far.gain > near.gain * 5);
}

// The sample is picked across the whole list, and never past its end.
assert.equal(resolveVoices(manifest, 'Weapon_AK47.Single', 0, () => 0.999999)[0].file, 'weapons/ak47/ak47_04.m4a');
assert.equal(resolveVoices(manifest, 'Weapon_AK47.Single', 0, () => 1)[0].file, 'weapons/ak47/ak47_04.m4a');

assert.deepEqual(resolveVoices(manifest, 'nope', 0), []);
assert.equal(resolveVoices(manifest, 'Loop', 0).length, 1, 'a cycle of children plays once');

// ---- mix, stereo, air, walls -------------------------------------------------

{
  const m = {
    mix: { Weapons: 0.6, Footsteps: 0.8 },
    events: {
      Shot: {
        files: ['s.m4a'],
        children: [],
        volume: 1,
        pitch: 1,
        curve: [],
        mixgroup: 'Weapons',
        stereo: [[35, 1], [300, 0]],
        occlusion: 0.6,
        occlusionFreq: 1,
        air: 1
      },
      Plain: { files: ['p.m4a'], children: [], volume: 1, pitch: 1, curve: [], mixgroup: 'Nope' }
    }
  };
  assert.equal(mixGain(m, 'Weapons'), 0.6);
  assert.equal(mixGain(m, 'Nope'), 1, 'a group the mix does not list plays at 1');
  assert.equal(mixGain(null, 'Weapons'), 1);

  const [near] = resolveVoices(m, 'Shot', 0, () => 0);
  assert.equal(near.gain, 0.6, 'the mix group is part of the gain');
  assert.equal(near.stereo, 1, "the watched player's own shot is the file's own stereo");
  const [far] = resolveVoices(m, 'Shot', 1000, () => 0);
  assert.equal(far.stereo, 0, 'a shot across the map is placed in the world');
  assert.ok(Math.abs(resolveVoices(m, 'Shot', 167.5, () => 0)[0].stereo - 0.5) < 1e-9, 'halfway through the blend');
  assert.equal(resolveVoices(m, 'Plain', 0, () => 0)[0].stereo, 0, 'no stereo curve: always placed');
  assert.equal(near.occlusion, 0.6);
  assert.equal(near.air, 1);

  assert.equal(stereoShare(null, 0), 0);
  assert.equal(stereoShare({ stereo: [[50, 1], [60, 0]] }, 55), 0.5);
}

{
  const none = airAbsorption(1000, 0);
  assert.deepEqual(none, { low: 1, mid: 1, high: 1 }, 'mix 0 leaves the sound alone');
  const here = airAbsorption(0, 1);
  assert.deepEqual(here, { low: 1, mid: 1, high: 1 });
  const far = airAbsorption(2000, 1); // ~51 m
  assert.ok(far.high < far.mid && far.mid < far.low, 'the top end goes first');
  assert.ok(Math.abs(far.high - Math.exp(-0.0182 * 50.8)) < 1e-9);
}

{
  assert.deepEqual(occlusionBands(0, 0.6), { low: 1, mid: 1, high: 1 }, 'a clear line changes nothing');
  assert.deepEqual(occlusionBands(1, 0), { low: 1, mid: 1, high: 1 }, 'an event that ignores walls');
  const wall = occlusionBands(1, 0.6, 1);
  assert.ok(Math.abs(wall.low - 0.46) < 1e-9);
  assert.ok(wall.high < wall.mid && wall.mid < wall.low, 'a wall takes more of the top');
  const half = occlusionBands(0.5, 0.6, 1);
  assert.ok(half.low > wall.low && half.low < 1, 'partly blocked is in between');
}

{
  const m = { hurt: { attacker: { body: 'B', bodyArmor: 'BA', head: 'H', headArmor: 'HA', killBody: 'KB', killHead: 'KH', killHeadArmor: 'KHA' } } };
  assert.equal(hurtEvent(m, 'attacker', {}), 'B');
  assert.equal(hurtEvent(m, 'attacker', { armor: true }), 'BA');
  assert.equal(hurtEvent(m, 'attacker', { head: true }), 'H');
  assert.equal(hurtEvent(m, 'attacker', { head: true, armor: true }), 'HA', 'the helmet dink');
  assert.equal(hurtEvent(m, 'attacker', { head: true, armor: true, kill: true }), 'KHA');
  assert.equal(hurtEvent(m, 'attacker', { armor: true, kill: true }), 'KB', 'no armoured one packed: the bare kill');
  assert.equal(hurtEvent(m, 'victim', { head: true }), '', 'a listener the pack lacks');
  assert.equal(hurtEvent({}, 'attacker', {}), '', 'an older pack');
  assert.equal(armorCovers('head', { armor: 100, helmet: false }), false, 'kevlar is not a helmet');
  assert.equal(armorCovers('head', { armor: 0, helmet: true }), true);
  assert.equal(armorCovers('chest', { armor: 40 }), true);
  assert.equal(armorCovers('leftarm', { armor: 40 }), true);
  assert.equal(armorCovers('rightleg', { armor: 100, helmet: true }), false, 'nothing covers the legs');
  assert.equal(armorCovers('stomach', { armor: 0 }), false);
}

console.log('soundEvents.test: ok');
