// Run with: node src/replays/shared/apm.test.js
// APM off a hand-built round: every action placed on a known tick, so each
// source and each window can be counted by hand.
import assert from 'node:assert/strict';
import {
  APM_FIELDS,
  addRowApm,
  apmRate,
  debounceRuns,
  emptyApm,
  roundApm
} from './apm.js';
import {
  FLAG_ALIVE,
  FLAG_DEFUSING,
  FLAG_SCOPED,
  totalBytes,
  writeHeader,
  writeRecord
} from './tickFormat.js';

// --- the debounce ------------------------------------------------------------
assert.deepEqual(
  [...debounceRuns(Uint8Array.from([0, 0, 1, 0, 0, 1, 1, 1, 0, 0]), 2)],
  [0, 0, 0, 0, 0, 1, 1, 1, 0, 0],
  'a one-tick blip takes the state around it'
);
assert.deepEqual(
  [...debounceRuns(Uint8Array.from([1, 0, 0, 0, 1, 1]), 3)],
  [1, 0, 0, 0, 1, 1],
  'the first run and the last are kept whatever their length'
);

// --- rates and sums ------------------------------------------------------------
assert.equal(apmRate(100, 600), 100, '100 actions in 600 tenths (a minute)');
assert.equal(apmRate(50, 300), 100, 'half the actions in half the time');
assert.equal(apmRate(1, 7), 85.7, 'one decimal');
assert.equal(apmRate(0, 0), null);
assert.equal(apmRate(7, 0), null);
const into = emptyApm();
addRowApm({ ap: { me: [1, 2, 3, 4, 5, 6, 7, 8, 9] } }, 'me', into);
addRowApm({ ap: { me: [1, 1, 1, 1, 1, 1, 1, 1, 1] } }, 'me', into);
addRowApm({ ap: { other: [9, 9, 9, 9, 9, 9, 9, 9, 9] } }, 'me', into);
addRowApm({}, 'me', into);
// Written by APM v1, before the keyboard was counted apart: left out whole.
addRowApm({ ap: { me: [50, 50, 50, 50, 50, 50, 50, 50] } }, 'me', into);
assert.deepEqual(into, [2, 3, 4, 5, 6, 7, 8, 9, 10]);
assert.equal(APM_FIELDS.length, 9);

// --- a round -----------------------------------------------------------------------
const RATE = 64;
const FIRST = 1000;
const COUNT = 1200;
const AK = 1;
const FLASH = 3;
const AWP = 4;

/** View deltas per tick (yaw), everything else still. */
const yawDelta = new Map();
const span = (a, b, d) => {
  for (let t = a; t <= b; t++) yawDelta.set(t, d);
};
span(1100, 1109, 0.5); // a flick: start + stop
span(1200, 1205, 0.5); // right...
span(1206, 1211, -0.5); // ...then back left: start + turn + stop
span(1300, 1300, 0.01); // one count: start + stop
span(1400, 1402, 0.3); // slow aim with a two-tick pause inside: start + stop only
span(1405, 1407, 0.3);

function weaponAt(t) {
  if (t >= 1780 && t <= 1800) return FLASH;
  if (t >= 1900) return AWP;
  return AK;
}
function scopedAt(t) {
  return (t >= 1920 && t <= 1949) || (t >= 1975 && t <= 1980) || t >= 2070;
}

const buf = new ArrayBuffer(totalBytes(COUNT));
const view = new DataView(buf);
writeHeader(view, { tickCount: COUNT, firstTick: FIRST, stride: 1, tickRate: RATE, playerCount: 2 });
let yaw = 10;
for (let row = 0; row < COUNT; row++) {
  const t = FIRST + row;
  yaw += yawDelta.get(t) || 0;
  let flags = FLAG_ALIVE;
  if (scopedAt(t)) flags |= FLAG_SCOPED;
  if (t >= 2100 && t <= 2120) flags |= FLAG_DEFUSING;
  writeRecord(view, row, 0, { x: 100, y: 100, z: 0, yaw, pitch: 0, health: 100, weapon: weaponAt(t), flags, side: 'CT' });
  const foeAlive = t <= 2150;
  writeRecord(view, row, 1, {
    x: 900,
    y: 900,
    z: 0,
    yaw: 90,
    pitch: 0,
    health: foeAlive ? 100 : 0,
    weapon: AK,
    flags: foeAlive ? FLAG_ALIVE : 0,
    side: 'T'
  });
}

const shot = (tick, weapon) => ({ tick, player: 'me', weapon });
const meta = {
  tickRate: RATE,
  freezeEndTick: 1010,
  endTick: 2190,
  plantTick: null,
  weapons: ['none', 'ak47', 'deagle', 'flashbang', 'awp'],
  players: [
    { id: 'me', name: 'Me', team: 1, slot: 0 },
    { id: 'foe', name: 'Foe', team: 2, slot: 1 }
  ],
  events: {
    shots: [
      // A spray: one press.
      shot(1500, 'ak47'), shot(1506, 'ak47'), shot(1513, 'ak47'), shot(1519, 'ak47'), shot(1526, 'ak47'),
      // Two taps, well apart: two presses.
      shot(1600, 'ak47'), shot(1640, 'ak47'),
      // Semi-auto: a click a shot, however close.
      shot(1700, 'deagle'), shot(1716, 'deagle'),
      // A grenade: one click, and the game switches back for you.
      shot(1800, 'flashbang'),
      // A scoped AWP shot: the unzoom after it and the rezoom are the game's.
      shot(1980, 'awp')
    ],
    kills: [{ tick: 2150, attacker: 'me', victim: 'foe', weapon: 'awp' }]
  }
};
const episodes = [
  { aSlot: 0, bSlot: 1, startTick: 1490, endTick: 1530, winnerSlot: 0 },
  // Never resolved: the Database does not count it as a duel, and neither does APM.
  { aSlot: 0, bSlot: 1, startTick: 1600, endTick: 1650, winnerSlot: null }
];

const res = roundApm(meta, buf, { episodes, breakdown: true });
const parts = res.__parts.me;
assert.equal(parts.mouseStart, 4, 'four times the view started moving');
assert.equal(parts.mouseStop, 4, 'and stopped');
assert.equal(parts.mouseTurn, 1, 'one reversal');
assert.equal(parts.click, 2 + 4 + 4 + 2 + 2, 'spray 2, taps 4, deagle 4, grenade 2, awp 2');
assert.equal(parts.switch, 4, 'to the flash and to the AWP; not the switch back after the throw');
assert.equal(parts.scope, 6, 'three scope clicks; the unzoom and rezoom around the shot are not');
assert.equal(parts.use, 2, 'defuse key down and up');
assert.equal(parts.plant, 0, 'no plant');
assert.equal(parts.keys, 0, 'standing still holds no movement keys');

const tenths = (ticks) => Math.round((ticks * 10) / RATE);
const me = res.me;
assert.equal(me[0], 9 + 14 + 4 + 6 + 2, 'every action while alive');
assert.equal(me[8], 4 + 2, 'the keyboard: two weapon switches and the defuse');
assert.equal(me[1], tenths(2190 - 1010 + 1), 'freeze end to the end of the round');
// The 3 s before the kill: scope on (2), the AWP click down and up (2), defuse (2).
assert.equal(me[2], 6);
assert.equal(me[3], tenths(193));
assert.equal(me[4], 0, 'no death');
assert.equal(me[5], 0);
// The resolved duel holds the spray: down and up.
assert.equal(me[6], 2);
assert.equal(me[7], tenths(41));

const foe = res.foe;
assert.equal(foe[0], 0, 'the foe did nothing');
assert.equal(foe[1], tenths(2150 - 1010 + 1), 'alive until the kill');
assert.equal(foe[5], tenths(193), 'the 3 s before the death');
assert.equal(foe[7], tenths(41), 'the duel counts for both players');

// No episodes: duel time stays zero, so duel APM reads as unmeasured.
const noDuels = roundApm(meta, buf);
assert.equal(noDuels.me[7], 0);
assert.equal(apmRate(noDuels.me[6], noDuels.me[7]), null);

// A strided buffer has no edges to count.
const strided = new ArrayBuffer(totalBytes(10));
writeHeader(new DataView(strided), { tickCount: 10, firstTick: FIRST, stride: 16, tickRate: RATE, playerCount: 2 });
assert.deepEqual(roundApm(meta, strided), {});
assert.deepEqual(roundApm(null, buf), {});

console.log('apm.test.js OK');
