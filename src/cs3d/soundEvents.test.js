// Run: node src/cs3d/soundEvents.test.js

import assert from 'node:assert/strict';
import { audibleRange, curveGain, eventFiles, resolveVoices, shotEvent } from './soundEvents.js';

// The AK's two events as the game ships them (curves from
// soundevents/game_sounds_weapons.vsndevts_c).
const manifest = {
  weapons: {
    ak47: { single: 'Weapon_AK47.Single' },
    m4a1_silencer: { single: 'Weapon_M4A1.Single', silenced: 'Weapon_M4A1.Silenced' },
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
assert.equal(shotEvent(manifest, 'knife_karambit'), '');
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

console.log('soundEvents.test: ok');
