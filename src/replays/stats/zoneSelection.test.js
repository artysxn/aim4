// Run: node src/replays/stats/zoneSelection.test.js
//
// Database > Advanced Filters, off hand-built event records: what counts
// inside a selection of painted zones, drawn shapes and a time window, how a
// round fought in two places is split, and the URL form of a selection.

import assert from 'node:assert/strict';
import {
  ROUND_SECONDS_MAX,
  cleanTime,
  emptySelection,
  formatRoundTime,
  selectionActive,
  timeEdgeLabels,
  timeWindowLabel,
  sanitizeSelection,
  selectionFromParams,
  selectionKey,
  selectionSize,
  selectionToParams,
  selectionTotals,
  zonePlayerRow
} from './zoneSelection.js';

const network = {
  positions: [
    { id: 'p_west', name: 'West', pieces: [{ type: 'rect', x: -100, y: -100, w: 700, h: 800 }] },
    { id: 'p_east', name: 'East', pieces: [{ type: 'rect', x: 600, y: -100, w: 1600, h: 800 }] },
    { id: 'p_far', name: 'Far', pieces: [{ type: 'rect', x: 3000, y: -100, w: 500, h: 800 }] }
  ],
  zones: [
    { id: 'z_west', name: 'West', positionIds: ['p_west'] },
    { id: 'z_east', name: 'East', positionIds: ['p_east'] }
  ]
};

// event = [kind, playerId, tick, x, y, z, n]; n: 1 opening, 2 headshot, 4 traded
const rec = (e) => ({ r: 64, b: [0, 2000, 4000, 6000], e });
const records = new Map([
  // a: two kills in the west (one opening headshot), alive in the west at the end.
  ['r1', rec([['k', 'a', 100, 0, 0, 0, 3], ['k', 'a', 200, 100, 0, 0, 0], ['h', 'a', 90, 0, 0, 0, 100], ['s', 'a', 6000, 50, 0, 0, 0]])],
  // a: kill in the west, death in the east: the round is split between them.
  ['r2', rec([['k', 'a', 100, 0, 0, 0, 0], ['d', 'a', 300, 1000, 0, 0, 0]])],
  // a: only the far position, never the west.
  ['r3', rec([['k', 'a', 100, 3200, 0, 0, 0]])],
  // b: an assist from the west and a traded death in it.
  ['r4', rec([['a', 'b', 100, 10, 10, 0, 0], ['d', 'b', 200, 20, 20, 0, 4]])]
]);
const rounds = [
  { file: 'r1', ids: ['a'] },
  { file: 'r2', ids: ['a'] },
  { file: 'r3', ids: ['a'] },
  { file: 'r4', ids: ['b'] },
  { file: 'missing', ids: ['a'] }
];

// ---- a painted zone -------------------------------------------------------

const west = { map: 'DD2', ids: ['z_west'], shapes: [] };
const t1 = selectionTotals({ rounds, records, selection: west, network, mapCode: 'DD2' });
assert.equal(t1.rounds, 4, 'the round without a record is not read');
const a = t1.players.get('a');
assert.equal(a.rounds, 2, 'r1 and r2 touched the west, r3 did not');
assert.equal(a.weight, 1.5, 'r2 is split with the east');
assert.equal(a.kills, 3);
assert.equal(a.deaths, 0, 'the death was in the east');
assert.equal(a.damage, 100);
assert.equal(a.openKills, 1);
assert.equal(a.headshots, 1);
assert.deepEqual(a.mk.slice(0, 3), [0, 1, 1], 'one round with one kill, one with two');
assert.deepEqual(a.files, ['r1', 'r2']);
const b = t1.players.get('b');
assert.equal(b.rounds, 1);
assert.equal(b.assists, 1);
assert.equal(b.deaths, 1);
assert.equal(b.kastWeight, 1, 'assist and traded both make KAST');

const rowA = zonePlayerRow({ id: 'a', name: 'A', teams: [], teamLabel: 'T1', roleT: 'Lurk' }, a);
assert.equal(rowA.rounds, 2);
assert.equal(rowA.name, 'A');
assert.equal(rowA.roleT, 'Lurk');
assert.equal(rowA.kd, 3, 'no deaths: K/D is the kills');
assert.ok(Math.abs(rowA.adr - 100 / 1.5) < 1e-9);
assert.ok(rowA.rating > 1.5, 'three kills in a round and a half, no deaths');
assert.ok(Number.isFinite(rowA.a4r));
assert.equal(rowA.mk2, 1);
assert.equal(rowA.zoneFiles.length, 2);
assert.equal(rowA.accuracy, undefined, 'whole-round numbers are left out');
assert.equal(rowA.prwSwing, undefined);

// ---- a drawn shape, alone and with the zone ---------------------------------

// A rectangle round the far position only.
const far = { map: 'DD2', ids: [], shapes: [{ level: 'default', ring: [[2900, -200], [3600, -200], [3600, 800], [2900, 800]] }] };
const t2 = selectionTotals({ rounds, records, selection: far, network, mapCode: 'DD2' });
assert.equal(t2.players.get('a').rounds, 1);
assert.equal(t2.players.get('a').kills, 1);
assert.equal(t2.players.has('b'), false);

const both = { map: 'DD2', ids: ['z_west'], shapes: far.shapes };
const t3 = selectionTotals({ rounds, records, selection: both, network, mapCode: 'DD2' });
assert.equal(t3.players.get('a').rounds, 3);
assert.equal(t3.players.get('a').kills, 4);

// Changing the selection re-reads the events rather than reusing the last answer.
const again = selectionTotals({ rounds, records, selection: west, network, mapCode: 'DD2' });
assert.equal(again.players.get('a').kills, 3);

// Nothing picked, nothing counted.
assert.equal(selectionTotals({ rounds, records, selection: emptySelection('DD2'), network, mapCode: 'DD2' }).players.size, 0);

// A map with no painted network still works with drawn shapes.
const bare = selectionTotals({ rounds, records, selection: far, network: null, mapCode: 'DD2' });
assert.equal(bare.players.get('a').kills, 1);

// ---- the time window ----------------------------------------------------------

// 64 ticks a second from freeze end at tick 0: 100 is 0:01.6, 200 is 0:03.1,
// 300 is 0:04.7 and the end of the round, 6000, is 1:33.8.
const early = { map: 'DD2', ids: ['z_west'], shapes: [], time: [0, 3] };
const t4 = selectionTotals({ rounds, records, selection: early, network, mapCode: 'DD2' });
const a4 = t4.players.get('a');
assert.equal(a4.rounds, 2);
assert.equal(a4.kills, 2, "r1's second kill came after 0:03");
assert.equal(a4.weight, 1, 'r1 is split with its later events, r2 with the east');
assert.equal(a4.damage, 100);
const b4 = t4.players.get('b');
assert.equal(b4.assists, 1);
assert.equal(b4.deaths, 0, 'the death came after 0:03');
assert.equal(b4.weight, 0.5);

// The window alone: the whole map is inside.
const firstSeconds = { map: 'DD2', ids: [], shapes: [], time: [0, 3] };
assert.equal(selectionSize(firstSeconds), 0);
assert.equal(selectionActive(firstSeconds), true);
const t5 = selectionTotals({ rounds, records, selection: firstSeconds, network, mapCode: 'DD2' });
assert.equal(t5.players.get('a').rounds, 3, 'the far kill counts too');
assert.equal(t5.players.get('a').kills, 3);
assert.equal(t5.players.get('a').weight, 2);
// No network is needed when no ground is picked.
assert.equal(selectionTotals({ rounds, records, selection: firstSeconds, network: null, mapCode: 'DD2' }).players.get('a').kills, 3);

// A window that runs to the end has no end: alive at 1:33 counts.
const late = { map: 'DD2', ids: [], shapes: [], time: [4, ROUND_SECONDS_MAX] };
const t6 = selectionTotals({ rounds, records, selection: late, network, mapCode: 'DD2' });
const a6 = t6.players.get('a');
assert.equal(a6.rounds, 2, 'r1 (alive at the end) and r2 (died at 0:04.7)');
assert.equal(a6.kills, 0);
assert.equal(a6.deaths, 1);
assert.equal(a6.kastWeight, 0.5, 'alive at the end in r1');

assert.deepEqual(cleanTime([10, 5]), [5, 10]);
assert.equal(cleanTime([0, ROUND_SECONDS_MAX]), null, 'the whole round is no window');
assert.equal(cleanTime([-4, 999]), null);
assert.deepEqual(cleanTime([7, 7]), [7, 8]);
assert.deepEqual(cleanTime([ROUND_SECONDS_MAX, ROUND_SECONDS_MAX]), [ROUND_SECONDS_MAX - 1, ROUND_SECONDS_MAX]);
assert.equal(cleanTime('nope'), null);
assert.equal(formatRoundTime(0), '1:55', 'the round clock counts down');
assert.equal(formatRoundTime(65), '0:50');
assert.deepEqual(timeEdgeLabels(null), ['Start', 'End']);
assert.deepEqual(timeEdgeLabels([15, ROUND_SECONDS_MAX]), ['1:40', 'End']);
assert.equal(timeWindowLabel([15, 55]), '1:40 to 1:00');
assert.equal(timeWindowLabel([0, 20]), 'Start to 1:35');
assert.equal(timeWindowLabel(null), '');

// ---- sanitising and the URL form -------------------------------------------

const messy = sanitizeSelection({
  map: 'nuk',
  ids: ['z_a', 'z_a', 'bad id!', ''],
  shapes: [
    { level: 'lower', ring: [[0.4, 0], [10, 0], [10, 10]] },
    { ring: [[0, 0], [1, 1]] },
    { ring: 'nope' }
  ]
});
assert.equal(messy.map, 'NUK');
assert.deepEqual(messy.ids, ['z_a']);
assert.equal(messy.shapes.length, 1, 'a two-point ring is not a shape');
assert.equal(messy.shapes[0].level, 'lower');
assert.deepEqual(messy.shapes[0].ring[0], [0, 0]);
assert.equal(selectionSize(messy), 2);

const params = selectionToParams(messy);
assert.equal(params.zones, 'z_a');
assert.equal(params.zshapes, 'L:0 0,10 0,10 10');
const back = selectionFromParams('NUK', params.zones, params.zshapes);
assert.deepEqual(back, messy);
assert.equal(selectionKey(back), selectionKey(messy));
assert.notEqual(selectionKey(back), selectionKey(west));
assert.equal(selectionSize(selectionFromParams('DD2', '', '')), 0);
assert.equal(selectionActive(selectionFromParams('DD2', '', '')), false);

const timed = sanitizeSelection({ map: 'DD2', ids: ['z_west'], shapes: [], time: [5, 40] });
const timedParams = selectionToParams(timed);
assert.equal(timedParams.ztime, '5-40');
assert.deepEqual(selectionFromParams('DD2', timedParams.zones, timedParams.zshapes, timedParams.ztime), timed);
assert.notEqual(selectionKey(timed), selectionKey({ ...timed, time: null }));
assert.equal(selectionFromParams('DD2', '', '', 'junk').time, null);
assert.equal(selectionToParams(west).ztime, '');

console.log('zoneSelection: all assertions passed');
