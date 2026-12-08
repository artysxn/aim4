// Run: node src/replays/analytics/patternRecord.test.js
//
// Pattern records (patternRecord.js): the few kilobytes of a round a Pattern
// Finder search reads, and the one evaluator the browser and the server's
// pattern index both answer queries with.
//
// One hand-built round where every answer is known in advance: who stood in
// which box when, who killed whom from where, which grenade was thrown when.
// Each query is answered per team (team 1's phases in bits 0-2, team 2's
// shifted by TEAM_SHIFT), and a stored record answers exactly as the round.

import assert from 'node:assert/strict';
import {
  PATTERN_RECORD_VERSION,
  PHASE_BIT,
  TEAM_SHIFT,
  compileRoundQuery,
  encodePatternRecord,
  evalRoundQueries,
  evalRoundQuery,
  queriesNeedTicks,
  readPatternRecord,
  recordFromRound,
  teamPhases
} from './patternRecord.js';
import { HEADER_BYTES, PLAYER_SLOTS, TICK_BYTES, writeHeader, writeRecord } from '../shared/tickFormat.js';

const TR = 64;
const ROWS = 116;
const IDS = Array.from({ length: 10 }, (_, i) => `p${i}`);
const box = (x, y, w, h) => ({ type: 'rect', x, y, w, h });

// Areas. A and B never overlap; C is where two bodies fall.
const A = box(0, 0, 200, 200);
const B = box(400, 400, 200, 200);
const C = box(900, 900, 200, 200);
const IN_A = { x: 100, y: 100 };
const IN_B = { x: 500, y: 500 };

/** Where each player stands at second `s`: in an area for a stretch, else far off. */
const STANDS = {
  p0: [[10, 20, IN_A], [26, 35, IN_B]],
  p1: [[15, 25, IN_A]],
  p2: [[45, 55, IN_A]],
  p5: [[80, 90, IN_A]]
};
/** Second each player dies at (alive until that row, inclusive). */
const DIES = { p6: 30, p2: 50, p8: 60, p9: 70 };

function posAt(id, s, slot) {
  for (const [from, to, at] of STANDS[id] || []) if (s >= from && s <= to) return at;
  return { x: 3000 + slot * 100, y: 3000 };
}

// One row a second: stride = tick rate.
function ticks() {
  const buf = new ArrayBuffer(HEADER_BYTES + ROWS * TICK_BYTES);
  const view = new DataView(buf);
  writeHeader(view, { version: 1, tickRate: TR, firstTick: 0, stride: TR, tickCount: ROWS, slots: PLAYER_SLOTS });
  for (let r = 0; r < ROWS; r++) {
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      const id = IDS[s];
      const at = posAt(id, r, s);
      const dead = DIES[id] !== undefined && r > DIES[id];
      writeRecord(view, r, s, {
        x: at.x, y: at.y, z: 0, yaw: 0, pitch: 0, health: dead ? 0 : 100, armor: 0, weapon: 0,
        flags: dead ? 0 : 1, flash: 0, side: s < 5 ? 2 : 3
      });
    }
  }
  return buf;
}

const meta = {
  tickRate: TR,
  startTick: 0,
  freezeEndTick: 0,
  endTick: 115 * TR,
  team1Side: 'T',
  team2Side: 'CT',
  players: IDS.map((id, i) => ({ id, slot: i, team: i < 5 ? 1 : 2 })),
  events: {
    kills: [
      // First duel: p0 kills from B, the body lands in C. Mid starts 3 s later (33 s).
      { tick: 30 * TR, attacker: 'p0', victim: 'p6', x: 1000, y: 1000 },
      // No body position on the event: the victim's own row (p2 in A) places it.
      { tick: 50 * TR, attacker: 'p7', victim: 'p2' },
      { tick: 60 * TR, attacker: 'p1', victim: 'p8', x: 1000, y: 1000 },
      { tick: 70 * TR, attacker: 'p3', victim: 'p9', x: 1500, y: 1500 }
    ],
    grenades: [
      // Thrown at 5 s, burst at 7 s: a window from 6 s does not hold it.
      { player: 'p0', type: 'smokegrenade', throwTick: 5 * TR, detonateTick: 7 * TR, at: { x: 100, y: 100 } },
      { player: 'p5', type: 'weapon_molotov', throwTick: 38 * TR, detonateTick: 41 * TR, at: { x: 120, y: 80 } },
      { player: 'p6', type: 'flashbang', throwTick: 20 * TR, at: { x: 1000, y: 1000 } }
    ]
  }
};

const rec = recordFromRound(meta, ticks());
const E = PHASE_BIT.early;
const M = PHASE_BIT.mid;
const L = PHASE_BIT.late;
const t1 = (bits) => bits;
const t2 = (bits) => bits << TEAM_SHIFT;

/** Answer one query as the sidebar would store it. */
function ask(raw) {
  return evalRoundQuery(compileRoundQuery({ enabled: true, ...raw }), rec);
}

// ---- player in ----------------------------------------------------------------
assert.equal(ask({ feature: 'player_in', geometry: A }), t1(E | M) | t2(L), 'p0/p1 early and p2 mid for team 1; p5 late for team 2');
assert.equal(ask({ feature: 'player_in', geometry: A, count: 2 }), t1(E), 'two of team 1 at once only while p0 and p1 overlap');
assert.equal(ask({ feature: 'player_in', geometry: A, count: 3 }), 0, 'never three at once');
assert.equal(ask({ feature: 'player_in', geometry: A, players: ['p1'] }), t1(E), 'one named player');
assert.equal(ask({ feature: 'player_in', geometry: A, players: ['p1', 'p5'] }), t1(E) | t2(L), 'players of both teams');
assert.equal(ask({ feature: 'player_in', geometry: A, phase: 'mid' }), t1(M), 'phase narrows the samples');
assert.equal(ask({ feature: 'player_in', geometry: A, window: { from: 0, to: 12 } }), t1(E), 'round clock narrows the samples');
assert.equal(ask({ feature: 'player_in', geometry: A, window: { from: 21, to: 40 } }), t1(E), 'p1 alone until 25 s');
assert.equal(ask({ feature: 'player_in', geometry: A, window: { from: 26, to: 40 } }), 0, 'nobody in A from 26 to 40 s');
// p2 stands in A after p6 died (team 2 down to four); p5 after p2 died (team 1 down to four).
assert.equal(ask({ feature: 'player_in', geometry: A, alive: { opp: 4 } }), t1(M) | t2(L), 'alive counts of the other team');
assert.equal(ask({ feature: 'player_in', geometry: A, alive: { own: 5, opp: 4 } }), t1(M), '5v4');
assert.equal(ask({ feature: 'player_in', geometry: A, alive: { own: 5, opp: 5 } }), t1(E), '5v5 only before the first kill');

// ---- duel in ------------------------------------------------------------------
assert.equal(ask({ feature: 'duel_in', geometry: B, duel: 'kill' }), t1(E), 'a kill is placed where the killer stood');
assert.equal(ask({ feature: 'duel_in', geometry: B, duel: 'death' }), 0, 'nobody died in B');
assert.equal(ask({ feature: 'duel_in', geometry: C, duel: 'death' }), t2(E | M), 'bodies in C: p6 early, p8 mid');
assert.equal(ask({ feature: 'duel_in', geometry: C }), t2(E | M), 'either way: only deaths happened in C');
assert.equal(ask({ feature: 'duel_in', geometry: A, duel: 'death' }), t1(M), 'no body position: the victim’s row places it');
assert.equal(ask({ feature: 'duel_in', geometry: C, duel: 'death', alive: { own: 4 } }), t2(M), 'own = the victim’s team, just before the kill');
assert.equal(ask({ feature: 'duel_in', geometry: C, duel: 'death', alive: { opp: 4 } }), t2(M), 'opp = the other team');
assert.equal(ask({ feature: 'duel_in', geometry: C, duel: 'death', players: ['p8'] }), t2(M), 'named victim');
assert.equal(ask({ feature: 'duel_in', geometry: C, duel: 'death', window: { from: 0, to: 40 } }), t2(E), 'clock');

// ---- first duel ----------------------------------------------------------------
assert.equal(ask({ feature: 'first_duel_in', geometry: B, duel: 'kill' }), t1(E), 'opening kill from B');
assert.equal(ask({ feature: 'first_duel_in', geometry: C, duel: 'death' }), t2(E), 'opening death in C');
assert.equal(ask({ feature: 'first_duel_in', geometry: A, duel: 'death' }), 0, 'p2 died later, not in the opening duel');

// ---- utility in ----------------------------------------------------------------
assert.equal(ask({ feature: 'grenade_in', geometry: A }), t1(E) | t2(M), 'smoke (team 1, early) and molotov (team 2, mid)');
assert.equal(
  ask({ feature: 'grenade_in', geometry: A, utility: { smoke: true, molotov: false, flash: false, he: false } }),
  t1(E),
  'smokes only'
);
assert.equal(
  ask({ feature: 'grenade_in', geometry: A, utility: { smoke: false, molotov: true, flash: false, he: false } }),
  t2(M),
  'molotovs only'
);
assert.equal(ask({ feature: 'grenade_in', geometry: A, window: { from: 0, to: 6 } }), t1(E), 'thrown at 5 s');
assert.equal(ask({ feature: 'grenade_in', geometry: A, window: { from: 6, to: 20 } }), 0, 'timed by the throw, not the burst');
assert.equal(ask({ feature: 'grenade_in', geometry: C, players: ['p6'] }), t2(E), 'the flash in C');

// ---- what a query compiles to ----------------------------------------------------
assert.equal(compileRoundQuery({ feature: 'player_in', geometry: A, enabled: false }), null, 'switched off');
assert.equal(compileRoundQuery({ feature: 'player_in' }), null, 'no area');
assert.equal(compileRoundQuery({ feature: 'map_control', geometry: A }), null, 'control is read off the packs');
assert.equal(compileRoundQuery({ feature: 'player_in', geometry: A, count: 9 }).count, 1, 'count out of range');
assert.equal(compileRoundQuery({ feature: 'duel_in', geometry: A, count: 3 }).count, 1, 'count is player in only');
assert.equal(queriesNeedTicks([compileRoundQuery({ feature: 'grenade_in', geometry: A })]), false, 'utility reads events');
assert.equal(queriesNeedTicks([compileRoundQuery({ feature: 'duel_in', geometry: A })]), true, 'duels read rows');
assert.equal(teamPhases(t1(E | L) | t2(M), 1), E | L);
assert.equal(teamPhases(t1(E | L) | t2(M), 2), M);

// ---- bytes round-trip --------------------------------------------------------------
const QUERIES = [
  { feature: 'player_in', geometry: A },
  { feature: 'player_in', geometry: A, count: 2 },
  { feature: 'player_in', geometry: A, alive: { opp: 4 } },
  { feature: 'duel_in', geometry: C, duel: 'death' },
  { feature: 'duel_in', geometry: A, duel: 'death' },
  { feature: 'first_duel_in', geometry: B, duel: 'kill' },
  { feature: 'grenade_in', geometry: A, window: { from: 0, to: 6 } },
  { feature: 'grenade_in', geometry: { type: 'poly', ring: [[0, 0], [300, 0], [300, 300], [0, 300]] } }
].map((q) => compileRoundQuery({ enabled: true, ...q }));

const bytes = encodePatternRecord(rec);
const stored = readPatternRecord(bytes);
assert.ok(stored, 'decodes');
assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getUint16(4, true), PATTERN_RECORD_VERSION, 'version byte');
assert.deepEqual(stored.ids, rec.ids, 'ids survive');
assert.deepEqual([...stored.team], [...rec.team], 'teams survive');
assert.deepEqual(evalRoundQueries(QUERIES, stored), evalRoundQueries(QUERIES, rec), 'a stored record answers as the round');

// Without ticks only the event questions answer.
const eventsOnly = recordFromRound(meta, null);
assert.equal(evalRoundQuery(QUERIES[0], eventsOnly), 0, 'player in needs rows');
assert.equal(evalRoundQuery(QUERIES[3], eventsOnly), evalRoundQuery(QUERIES[3], rec), 'a death with a body position needs none');
assert.equal(evalRoundQuery(QUERIES[6], eventsOnly), evalRoundQuery(QUERIES[6], rec), 'utility needs none');
const storedEvents = readPatternRecord(encodePatternRecord(eventsOnly));
assert.deepEqual(evalRoundQueries(QUERIES, storedEvents), evalRoundQueries(QUERIES, eventsOnly), 'event-only record round-trips');

// An older record version is refused, so its sidecar is rebuilt.
const old = bytes.slice();
new DataView(old.buffer).setUint16(4, 1, true);
assert.equal(readPatternRecord(old), null, 'version 1 is rebuilt, not read');

console.log('patternRecord.test.js: ok');
