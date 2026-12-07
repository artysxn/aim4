// Run with: node src/replays/shared/killCuts.test.js
import assert from 'node:assert/strict';
import { cutIndexAt, cutTicks, cutTotals, nextCut, playerIdsIn, playerSlotIn, roundCuts, stepCutRound } from './killCuts.js';

const R = 64;
const players = [
  { id: 'zyw', steamId: '7656', name: 'ZywOo', team: 1 },
  { id: 'apx', steamId: '7657', name: 'apEX', team: 1 },
  { id: 'nko', steamId: '7658', name: 'NiKo', team: 2 },
  { id: 'm0n', steamId: '7659', name: 'm0NESY', team: 2 }
];
const zywoo = { id: 'zyw', steamId: '7656', name: 'ZywOo' };

// Round clock: freeze ends at tick 1000 with 1:55 on it, so second s of the
// round clock is tick 1000 + (115 - s) * 64.
const at = (clockSeconds) => 1000 + (115 - clockSeconds) * R;
const meta = {
  tickRate: R,
  startTick: 1000 - 15 * R,
  freezeEndTick: 1000,
  officialEndTick: 1000 + 120 * R,
  players,
  events: {
    kills: [
      { tick: at(102), attacker: 'zyw', victim: 'nko' }, // 1:42
      { tick: at(102) + 20, attacker: 'zyw', victim: 'm0n' }, // 1:42
      { tick: at(90), attacker: 'nko', victim: 'apx' }, // someone else
      { tick: at(80), attacker: 'zyw', victim: 'nko' }, // 1:20
      { tick: at(70), attacker: 'zyw', victim: 'apx' }, // teamkill: not a kill
      { tick: at(60), attacker: '', victim: 'zyw' } // world death
    ]
  }
};

// Ids: short id, then steamId, then name.
assert.deepEqual([...playerIdsIn(players, zywoo)], ['zyw']);
assert.deepEqual([...playerIdsIn([{ id: 'x1', steamId: '7656', name: 'Z' }], zywoo)], ['x1']);
assert.deepEqual([...playerIdsIn([{ id: 'x2', name: 'ZywOo' }], { name: 'ZywOo' })], ['x2']);

// Kills skip teamkills; deaths count any cause.
assert.deepEqual(cutTicks(meta, zywoo, 'kills'), [at(102), at(102) + 20, at(80)]);
assert.deepEqual(cutTicks(meta, zywoo, 'deaths'), [at(60)]);
assert.deepEqual(cutTicks(meta, { id: 'apx' }, 'deaths'), [at(90), at(70)]);

// The example: two kills at 1:42 and one at 1:20 play 1:46 to 1:39, then
// 1:24 to 1:17.
const cuts = roundCuts(meta, zywoo, 'kills');
assert.equal(cuts.length, 2);
assert.equal(cuts[0].start, at(106));
assert.equal(cuts[0].end, at(102) + 20 + 3 * R);
assert.deepEqual(cuts[0].ticks, [at(102), at(102) + 20]);
assert.equal(cuts[1].start, at(84));
assert.equal(cuts[1].end, at(77));

// Runs closer than a second join into one cut.
const close = roundCuts(
  { ...meta, events: { kills: [{ tick: 5000, attacker: 'zyw', victim: 'nko' }, { tick: 5000 + 7.5 * R, attacker: 'zyw', victim: 'm0n' }] } },
  zywoo,
  'kills'
);
assert.equal(close.length, 1);

// Clamped to the round.
const early = roundCuts({ ...meta, events: { kills: [{ tick: meta.startTick + 10, attacker: 'zyw', victim: 'nko' }] } }, zywoo, 'kills');
assert.equal(early[0].start, meta.startTick);

// Where the playhead goes.
const byIndex = [[], cuts, [], [{ start: 9000, end: 9500, ticks: [9256] }]];
assert.deepEqual(nextCut(byIndex, 0, 2000), { index: 1, tick: cuts[0].start });
assert.deepEqual(nextCut(byIndex, 1, 0), { index: 1, tick: cuts[0].start });
assert.deepEqual(nextCut(byIndex, 1, cuts[0].start + 5), { inside: true });
assert.deepEqual(nextCut(byIndex, 1, cuts[0].end + 1), { index: 1, tick: cuts[1].start });
assert.deepEqual(nextCut(byIndex, 1, cuts[1].end + 1), { index: 3, tick: 9000 });
assert.equal(nextCut(byIndex, 3, 9600), null);
assert.deepEqual(nextCut(byIndex, -1, -Infinity), { index: 1, tick: cuts[0].start });

assert.equal(stepCutRound(byIndex, 1, 1), 3);
assert.equal(stepCutRound(byIndex, 3, -1), 1);
assert.equal(stepCutRound(byIndex, 1, -1), -1);
assert.deepEqual(cutTotals(byIndex), { count: 4, rounds: 2 });

// Which moment the playhead is in: the viewer puts the picked player in the
// 3D camera once per moment.
assert.equal(cutIndexAt(byIndex, 1, cuts[0].start), 0);
assert.equal(cutIndexAt(byIndex, 1, cuts[0].end), 0);
assert.equal(cutIndexAt(byIndex, 1, cuts[0].end + 1), -1);
assert.equal(cutIndexAt(byIndex, 1, cuts[1].start + 3), 1);
assert.equal(cutIndexAt(byIndex, 0, 5000), -1);
assert.equal(cutIndexAt(byIndex, -1, 5000), -1);

// The picked player's slot in a round's roster, by id, steamId or name.
const seated = [
  { id: 'apx', steamId: '7657', name: 'apEX', slot: 0 },
  { id: 'zz9', steamId: '7656', name: 'ZywOo', slot: 3 }
];
assert.equal(playerSlotIn(seated, zywoo), 3);
assert.equal(playerSlotIn(seated, { id: 'nope', name: 'nobody' }), -1);
assert.equal(playerSlotIn(null, zywoo), -1);

console.log('killCuts.test.js OK');
