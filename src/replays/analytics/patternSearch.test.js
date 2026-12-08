// Run: node src/replays/analytics/patternSearch.test.js
//
// The Search chapter's query search (analyticsMath.searchRoundsAsync).
//
// The evaluator answers WHAT happened WHERE per team (patternRecord.test.js);
// this file is the layer on top: each query's round conditions (the team it is
// about, won or lost, the side, the opening) hold per team, so a query matches
// a round only when a team that passes its conditions is the one that did it.
// Queries combine with Match all or Match any, and rounds the row already
// rules out are never asked about.

import assert from 'node:assert/strict';
import { phaseNames, searchRoundsAsync, seatTeamKey } from './analyticsMath.js';
import { PHASE_BIT, TEAM_SHIFT } from './patternRecord.js';

const E = PHASE_BIT.early;
const M = PHASE_BIT.mid;
const L = PHASE_BIT.late;
const t1 = (bits) => bits;
const t2 = (bits) => bits << TEAM_SHIFT;
const BOX = { type: 'rect', x: 0, y: 0, w: 200, h: 200 };

const players = (a, b) => [
  ...[0, 1].map((i) => ({ id: `${a}${i}`, name: `${a}${i}`, team: 1 })),
  ...[0, 1].map((i) => ({ id: `${b}${i}`, name: `${b}${i}`, team: 2 }))
];

// d0: Alpha (seat 1, T) v Bravo (seat 2, CT). d1: Bravo (seat 1, CT) v Charlie (seat 2, T).
const payload = {
  demos: [
    {
      id: 'd0',
      name1: 'Alpha',
      name2: 'Bravo',
      t1: 'a',
      t2: 'b',
      players: players('a', 'b'),
      rounds: [
        { f: 'f0-1', m: 'DD2', d: 'd0', n: 1, s1: 'T', s2: 'CT', w: 1, ok: 'a0', od: 'b0' },
        { f: 'f0-2', m: 'DD2', d: 'd0', n: 2, s1: 'T', s2: 'CT', w: 2, ok: 'b0', od: 'a1' },
        { f: 'f0-3', m: 'MIR', d: 'd0', n: 3, s1: 'T', s2: 'CT', w: 1 }
      ]
    },
    {
      id: 'd1',
      name1: 'Bravo',
      name2: 'Charlie',
      t1: 'b',
      t2: 'c',
      players: players('b', 'c'),
      rounds: [
        { f: 'f1-1', m: 'DD2', d: 'd1', n: 1, s1: 'CT', s2: 'T', w: 1 },
        { f: 'f1-2', m: 'DD2', d: 'd1', n: 2, s1: 'CT', s2: 'T', w: 2 }
      ]
    }
  ]
};

/** What the evaluator answered, per round, for each kind of question. */
const ANSWERS = {
  player_in: { 'f0-1': t1(E), 'f0-2': t2(L), 'f1-1': t1(M) | t2(E), 'f1-2': 0 },
  duel_in: { 'f0-1': t2(M), 'f0-2': 0, 'f1-1': t1(E), 'f1-2': t2(L) }
};

/** A pattern server that answers from the table and remembers what it was asked. */
function server() {
  const asked = [];
  const fetchRounds = async ({ files, queries }) => {
    asked.push(...files);
    const hits = {};
    for (const f of files) hits[f] = queries.map((q) => ANSWERS[q.feature]?.[f] ?? 0);
    return { v: 2, hits };
  };
  return { asked, fetchRounds };
}

async function search(queries, extra = {}, srv = server()) {
  const got = await searchRoundsAsync(payload, { map: 'DD2', queries, ...extra }, new Map(), {
    fetchRounds: srv.fetchRounds
  });
  return { files: [...got.files].sort(), phases: got.phases, asked: srv.asked };
}

const playerIn = (more = {}) => ({ id: 'q0', feature: 'player_in', geometry: BOX, ...more });
const duelIn = (more = {}) => ({ id: 'q1', feature: 'duel_in', geometry: BOX, ...more });

// Teams are named as the team list names them.
assert.equal(seatTeamKey(payload.demos[0], 1), 'alpha');
assert.equal(seatTeamKey(payload.demos[1], 1), 'bravo');

// ---- one query ---------------------------------------------------------------
{
  const r = await search([playerIn()]);
  assert.deepEqual(r.files, ['f0-1', 'f0-2', 'f1-1'], 'anyone: every round where a team did it');
  assert.deepEqual(phaseNames(r.phases.get('f1-1')), ['early', 'mid'], 'both teams’ moments');
  assert.ok(!r.asked.includes('f0-3'), 'another map is never asked about');
}
{
  const r = await search([playerIn({ team: 'bravo' })]);
  assert.deepEqual(r.files, ['f0-2', 'f1-1'], 'a team, whichever seat it sat in');
  assert.deepEqual(phaseNames(r.phases.get('f1-1')), ['mid'], 'only that team’s moments');
}
{
  const r = await search([playerIn({ result: 'won' })]);
  assert.deepEqual(r.files, ['f0-1', 'f0-2', 'f1-1'], 'done by the team that won');
  assert.deepEqual(phaseNames(r.phases.get('f1-1')), ['mid'], 'the winner’s moments');
  const lost = await search([playerIn({ result: 'lost' })]);
  assert.deepEqual(lost.files, ['f1-1'], 'done by the team that lost');
  assert.deepEqual(phaseNames(lost.phases.get('f1-1')), ['early']);
}
{
  const r = await search([playerIn({ side: 'CT' })]);
  assert.deepEqual(r.files, ['f0-2', 'f1-1'], 'done by the CTs');
}
{
  const r = await search([playerIn({ opening: 'won' })]);
  assert.deepEqual(r.files, ['f0-1', 'f0-2'], '5v4: the team that drew first blood did it');
  assert.ok(!r.asked.includes('f1-1') && !r.asked.includes('f1-2'), 'rounds with no opening are never asked about');
  const down = await search([playerIn({ opening: 'lost' })]);
  assert.deepEqual(down.files, [], '4v5: nobody who lost the opening did it');
}
{
  const r = await search([playerIn({ team: 'charlie', result: 'lost' })]);
  assert.deepEqual(r.files, ['f1-1'], 'conditions stack on the same team');
  const none = await search([playerIn({ team: 'charlie', result: 'won' })]);
  assert.deepEqual(none.files, [], 'Charlie never won a round it did it in');
}

// ---- several queries -------------------------------------------------------------
{
  const all = await search([playerIn(), duelIn()], { match: 'all' });
  assert.deepEqual(all.files, ['f0-1', 'f1-1'], 'Match all: every query holds');
  assert.deepEqual(phaseNames(all.phases.get('f0-1')), ['early', 'mid'], 'moments of every query');
  const any = await search([playerIn(), duelIn()], { match: 'any' });
  assert.deepEqual(any.files, ['f0-1', 'f0-2', 'f1-1', 'f1-2'], 'Match any');
  const off = await search([playerIn(), duelIn({ enabled: false })], { match: 'all' });
  assert.deepEqual(off.files, ['f0-1', 'f0-2', 'f1-1'], 'a query ticked off asks nothing');
  // Each query holds for its own team: Alpha did the first, Bravo the second.
  const split = await search([playerIn({ team: 'alpha' }), duelIn({ team: 'bravo' })], { match: 'all' });
  assert.deepEqual(split.files, ['f0-1'], 'per-query teams');
}

// ---- nothing asked ---------------------------------------------------------------
{
  const r = await search([]);
  assert.deepEqual(r.files, ['f0-1', 'f0-2', 'f1-1', 'f1-2'], 'no queries: every round of the map');
  assert.equal(r.asked.length, 0, 'and nothing is fetched');
  const draft = await search([{ id: 'q9', feature: 'player_in' }]);
  assert.deepEqual(draft.files, ['f0-1', 'f0-2', 'f1-1', 'f1-2'], 'a query not yet drawn asks nothing');
  const control = await search([{ id: 'q8', feature: 'map_control', geometry: BOX, window: { from: 20, to: 40 } }]);
  assert.deepEqual(control.files, ['f0-1', 'f0-2', 'f1-1', 'f1-2'], 'map control filters nothing');
}

// ---- an older server: the packs answer instead ---------------------------------------
{
  const metaCalls = [];
  const fetchMeta = async (file) => {
    metaCalls.push(file);
    const [a, b] = file.startsWith('f0') ? ['a', 'b'] : ['b', 'c'];
    return {
      tickRate: 64,
      startTick: 0,
      freezeEndTick: 0,
      endTick: 115 * 64,
      team1Side: 'T',
      team2Side: 'CT',
      players: [
        { id: `${a}0`, slot: 0, team: 1 },
        { id: `${b}0`, slot: 5, team: 2 }
      ],
      events: {
        kills: [],
        // f0-1: seat 1 smokes the box early; f1-2: seat 2 smokes it late.
        grenades:
          file === 'f0-1'
            ? [{ player: `${a}0`, type: 'smokegrenade', throwTick: 5 * 64, at: { x: 100, y: 100 } }]
            : file === 'f1-2'
              ? [{ player: `${b}0`, type: 'smokegrenade', throwTick: 100 * 64, at: { x: 100, y: 100 } }]
              : []
      }
    };
  };
  let serverCalls = 0;
  const fetchRounds = async () => {
    serverCalls += 1;
    throw Object.assign(new Error('Not found'), { status: 404 });
  };
  const opts = { fetchRounds, fetchMeta };
  const q = [{ id: 'g', feature: 'grenade_in', geometry: BOX }];
  const got = await searchRoundsAsync(payload, { map: 'DD2', queries: q }, new Map(), opts);
  assert.deepEqual([...got.files].sort(), ['f0-1', 'f1-2'], 'the packs answer the same question');
  assert.deepEqual(phaseNames(got.phases.get('f1-2')), ['late']);
  assert.equal(serverCalls, 1, 'asked the server once');
  assert.equal(metaCalls.length, 4, 'then read each round of the map');
  const won = await searchRoundsAsync(payload, { map: 'DD2', queries: [{ ...q[0], result: 'won' }] }, new Map(), opts);
  assert.deepEqual([...won.files].sort(), ['f0-1', 'f1-2'], 'conditions on the packs path too: each smoke was the winner’s');
  const lostPacks = await searchRoundsAsync(payload, { map: 'DD2', queries: [{ ...q[0], result: 'lost' }] }, new Map(), opts);
  assert.deepEqual(lostPacks.files, [], 'no loser smoked the box');
  assert.equal(serverCalls, 1, 'a server without the index is not asked again');
}

console.log('patternSearch.test.js: ok');
