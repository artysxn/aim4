// Run: node src/replays/analytics/shapeUtility.test.js
//
// A query as the Search sidebar keeps it (shapeFilters.sanitizeQuery): one
// spelling per question, so a filter switched on and off again compares equal
// to one never touched, a reload's share link equals the state it came from,
// and what is stored per map comes back asking the same thing.
//
// Utility queries own the types they were made with: "molotov in A, smoke in
// B" is one search, and none lit means any type, never a query that cannot match.

import assert from 'node:assert/strict';
import { UTIL_KEYS, compileRoundQuery, evalRoundQuery, recordFromRound } from './patternRecord.js';
import { loadShapes, saveShapes, sanitizeQuery, shapeUtilityKeys, wireQuery } from './shapeFilters.js';

// localStorage, enough of it for a round trip.
if (typeof globalThis.localStorage === 'undefined') {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };
}

const TR = 64;
const A = { type: 'rect', x: 0, y: 0, w: 100, h: 100 };
const B = { type: 'rect', x: 500, y: 500, w: 100, h: 100 };
const only = (...keys) => Object.fromEntries(UTIL_KEYS.map((k) => [k, keys.includes(k)]));

/** One round: team 1 molotovs box A and smokes box B, both early. */
const rec = recordFromRound({
  tickRate: TR,
  startTick: 0,
  freezeEndTick: 0,
  endTick: 115 * TR,
  team1Side: 'T',
  team2Side: 'CT',
  players: [
    { id: 'me', slot: 0, team: 1 },
    { id: 'them', slot: 5, team: 2 }
  ],
  events: {
    kills: [],
    grenades: [
      { type: 'molotov', player: 'me', at: { x: 50, y: 50 }, throwTick: 5 * TR },
      { type: 'smokegrenade', player: 'me', at: { x: 550, y: 550 }, throwTick: 6 * TR }
    ]
  }
});

const util = (geometry, utility) => sanitizeQuery({ id: 'g', feature: 'grenade_in', geometry, utility });
const hits = (q) => evalRoundQuery(compileRoundQuery(q), rec) !== 0;

// ---- each area answers its own question --------------------------------------
assert.equal(hits(util(A, only('molotov'))), true, 'the molotov landed in A');
assert.equal(hits(util(B, only('smoke'))), true, 'the smoke landed in B');
assert.equal(hits(util(A, only('smoke'))), false, 'no smoke in A');
assert.equal(hits(util(B, only('molotov'))), false, 'no molotov in B');
assert.equal(hits(util(A, only(...UTIL_KEYS))), true, 'all four: any utility');
assert.equal(hits(util(A, only())), true, 'none lit reads as any, not as a query that cannot match');
assert.equal(util(A, only(...UTIL_KEYS)).utility, undefined, 'any is stored as nothing');
assert.equal(util(A, only()).utility, undefined, 'so is none');

// ---- what the list calls them -----------------------------------------------
assert.deepEqual(shapeUtilityKeys(util(A, only('smoke'))), ['smoke']);
assert.deepEqual(shapeUtilityKeys(util(A, only('molotov', 'he'))), ['molotov', 'he'], 'in button order');
assert.equal(shapeUtilityKeys(util(A, null)), null, 'any type has no name of its own');
assert.equal(
  shapeUtilityKeys({ feature: 'player_in', geometry: A, utility: only('smoke') }),
  null,
  'only utility queries have types'
);

// ---- one spelling ---------------------------------------------------------------
{
  const plain = sanitizeQuery({ id: 'q', feature: 'player_in', geometry: A });
  assert.deepEqual(plain, { id: 'q', feature: 'player_in', geometry: A, enabled: true }, 'defaults are left out');
  const touched = sanitizeQuery({
    id: 'q',
    feature: 'player_in',
    geometry: A,
    side: '',
    result: '',
    opening: '',
    phase: '',
    econ: null,
    oppEcon: null,
    hasAwp: false,
    players: [],
    team: '',
    count: 0,
    alive: { own: 0, opp: 0 },
    roundOwn: [],
    window: { from: 0, to: 115 }
  });
  assert.deepEqual(touched, plain, 'switched on and off again equals never touched');

  const full = sanitizeQuery({
    id: 'q',
    feature: 'player_in',
    geometry: A,
    players: ['b', 'a', 'a'],
    team: 'navi',
    side: 'CT',
    count: 3,
    phase: 'mid',
    window: { from: 10, to: 40 },
    alive: { own: 5, opp: 4 },
    result: 'won',
    opening: 'lost',
    econ: 4,
    oppHasAwp: true,
    roundOwn: ['stack_b']
  });
  assert.deepEqual(full.players, ['b', 'a'], 'players once each, in the order picked');
  assert.equal(full.count, 3);
  assert.deepEqual(full.alive, { own: 5, opp: 4 });
  assert.deepEqual(full.window, { from: 10, to: 40 });
  assert.deepEqual(full.roundOwn, ['stack_b']);
  assert.deepEqual(sanitizeQuery(full), full, 'sanitizing twice changes nothing');

  const noSide = sanitizeQuery({ ...full, side: '' });
  assert.equal(noSide.roundOwn, undefined, 'round calls are named per side, so they need one');
  assert.equal(sanitizeQuery({ ...full, feature: 'duel_in' }).count, undefined, 'at once is player in only');
  assert.equal(sanitizeQuery({ id: 'd', feature: 'duel_in', geometry: A, duel: 'kill' }).duel, 'kill');
  assert.equal(sanitizeQuery({ id: 'd', feature: 'player_in', geometry: A, duel: 'kill' }).duel, undefined);
}

// ---- before duels were one question ----------------------------------------------
assert.deepEqual(
  sanitizeQuery({ id: 'k', feature: 'kill_from', geometry: A }),
  { id: 'k', feature: 'duel_in', geometry: A, enabled: true, duel: 'kill' },
  'kill from: a kill in'
);
assert.equal(sanitizeQuery({ id: 'k', feature: 'death_from', geometry: A }).duel, 'death', 'died in: a death in');

// ---- drafts and map control --------------------------------------------------------
assert.equal(sanitizeQuery({ id: 'x', feature: 'player_in' }), null, 'not drawn yet: not a query');
assert.equal(sanitizeQuery({ id: 'x', feature: 'player_in' }, { allowDraft: true }).feature, 'player_in', 'unless a draft is asked for');
assert.deepEqual(
  sanitizeQuery({ id: 'c', feature: 'map_control', geometry: A, window: { from: 20, to: 40 }, side: 'T', players: ['a'] }),
  { id: 'c', feature: 'map_control', geometry: A, enabled: true, window: { from: 20, to: 40 } },
  'map control asks who held the ground, nothing else'
);
assert.equal(sanitizeQuery({ id: 'o', feature: 'player_in', geometry: A, enabled: false }).enabled, false, 'ticked off stays off');

// ---- what goes over the wire ---------------------------------------------------------
{
  const w = wireQuery(sanitizeQuery({ id: 'q', feature: 'player_in', geometry: A, team: 'navi', result: 'won', count: 2 }));
  assert.equal(w.count, 2, 'the evaluator’s fields go to the server');
  assert.equal(w.team, undefined, 'round conditions stay in the page, which holds the round rows');
  assert.equal(w.result, undefined);
}

// ---- it survives the round trip through storage -----------------------------
{
  saveShapes('DUST2', [
    util(A, only('molotov')),
    { ...util(B, only('smoke')), id: 'g2' },
    { id: 'p1', feature: 'player_in', geometry: A, enabled: true, side: 'T', count: 2 },
    { id: 'old', feature: 'kill_from', geometry: B },
    { id: 'draft', feature: 'player_in' }
  ]);
  const back = loadShapes('DUST2');
  assert.equal(back.length, 4, 'a draft is never stored');
  assert.deepEqual(shapeUtilityKeys(back[0]), ['molotov'], 'A is still molotov after a reload');
  assert.deepEqual(shapeUtilityKeys(back[1]), ['smoke'], 'B is still smoke');
  assert.equal(back[2].utility, undefined, 'a player query carries none');
  assert.equal(back[2].count, 2);
  assert.equal(back[3].feature, 'duel_in', 'an old area comes back as the new question');
  assert.equal(hits(back[0]), true);
  assert.equal(hits(back[1]), true);
  assert.deepEqual(loadShapes('dust2'), back, 'maps are stored by code, any case');
}

console.log('shapeUtility.test.js: ok');
