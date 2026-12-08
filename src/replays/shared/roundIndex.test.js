// Run: node src/replays/shared/roundIndex.test.js
//
// The round index must give the old collector's answer to every query: same
// rows, same order, same limit cut. Random libraries, random queries, compared
// row for row against collectRounds + sortRounds.
import assert from 'node:assert/strict';
import { collectRounds, sortRounds, summarize } from './roundFilter.js';
import { buildRoundIndex, buildRoundIndexAsync } from './roundIndex.js';

let seed = 12345;
const rnd = (n) => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed % n;
};
const pick = (list) => list[rnd(list.length)];

// TRN is not a known map code: names on it fail to parse, which is a case too.
const MAPS = ['NUK', 'MIR', 'INF', 'ANC', 'ANU', 'DD2', 'CCH', 'TRN'];
const TEAMS = Array.from({ length: 14 }, (_, i) => `T${String(i).padStart(2, '0')}`);
const PLAYERS = Array.from({ length: 90 }, (_, i) => `p${String(i).padStart(2, '0')}`);
const DEMOS = Array.from({ length: 40 }, (_, i) => `d${i.toString(16).padStart(6, '0')}`);

function makeName() {
  const a = pick(TEAMS);
  let b = pick(TEAMS);
  if (rnd(20) === 0) b = a; // a team on both sides: keep the edge in play
  const pa = Array.from({ length: 5 }, () => pick(PLAYERS));
  const pb = Array.from({ length: 5 }, () => pick(PLAYERS));
  const stem = `${a}-${b}-${1 + rnd(2)}${rnd(7)}${rnd(7)}-${pick(MAPS)}-${String(1 + rnd(30)).padStart(2, '0')}_${pa.join('-')}_${pb.join('-')}`;
  const r = rnd(30);
  if (r === 0) return stem; // legacy: no demo suffix
  if (r === 1) return `junk-${rnd(999)}`; // not a round name at all
  if (r === 2) return `${stem.replace('-', '_')}~${pick(DEMOS)}`; // malformed
  return `${stem}~${pick(DEMOS)}`;
}

function oldFind(names, query, limit) {
  const out = [];
  const CH = 97; // small chunks, so the chunk seams are exercised too
  for (let i = 0; i < names.length && out.length < limit; i += CH) {
    out.push(...collectRounds(names.slice(i, i + CH), query, { limit: limit - out.length }));
  }
  return sortRounds(out);
}

const maybe = (fn) => (rnd(9) === 0 ? fn() : undefined);
const some = (list, max = 3) => Array.from({ length: 1 + rnd(max) }, () => pick(list));

function randomQuery() {
  const q = {
    maps: maybe(() => some([...MAPS, 'XXX'], 2)),
    teams: maybe(() => some([...TEAMS, 'ZZZ'], 2)),
    players: maybe(() => some([...PLAYERS, 'nobody'], 2)),
    playerMode: maybe(() => pick(['all', 'any', 'weird'])),
    wonBy: maybe(() => (rnd(2) ? pick(TEAMS) : some(TEAMS, 2))),
    wonByMode: maybe(() => pick(['selected', 'opponent', ''])),
    economies: maybe(() => some([0, 1, 2, 3, 4, 5, 6])),
    econA: maybe(() => rnd(7)),
    econB: maybe(() => rnd(7)),
    hasAwpA: maybe(() => rnd(2) === 0),
    hasAwpB: maybe(() => rnd(2) === 0),
    econOrdered: maybe(() => rnd(2) === 0),
    equalBuy: maybe(() => rnd(2) === 0),
    teamEconomies: maybe(() => some([0, 1, 2, 3, 4])),
    teamEconomyOf: maybe(() => pick(TEAMS)),
    roundMin: maybe(() => rnd(20)),
    roundMax: maybe(() => 5 + rnd(30)),
    search: maybe(() => pick([pick(PLAYERS), pick(TEAMS).toLowerCase(), '-1', 'nuk'])),
    vs: maybe(() => some(TEAMS, 2)),
    excludeTeams: maybe(() => some(TEAMS, 2)),
    excludePlayers: maybe(() => some(PLAYERS, 2)),
    demos: maybe(() => some([...DEMOS, ''], 3)),
    winnerEconomies: maybe(() => some([0, 1, 2, 3, 4, 6])),
    loserEconomies: maybe(() => some([0, 1, 2, 3, 4, 6])),
    roundNumbers: maybe(() => some([1, 13, 2, 14, 25], 2))
  };
  for (const k of Object.keys(q)) if (q[k] === undefined) delete q[k];
  return q;
}

for (const size of [0, 1, 50, 1500]) {
  const names = Array.from({ length: size }, makeName);
  if (size > 10) names.push(names[3], names[7]); // the same file listed twice
  const index = buildRoundIndex(names);
  const asyncIndex = await buildRoundIndexAsync(names, { chunk: 1000 });
  const trials = size ? 1200 : 20;
  let nonEmpty = 0;
  for (let t = 0; t < trials; t++) {
    const query = t === 0 ? {} : randomQuery();
    const limit = pick([Infinity, 2000, 1, 0, 7, 40, NaN, 2.5]);
    const label = `${size} names, limit ${limit}, ${JSON.stringify(query)}`;
    const want = oldFind(names, query, limit);
    const got = index.find(query, { limit });
    assert.deepStrictEqual(got.rounds, want, `rows: ${label}`);
    assert.deepStrictEqual(asyncIndex.find(query, { limit }).rounds, want, `async rows: ${label}`);

    const every = sortRounds(collectRounds(names, query));
    assert.equal(got.matched, every.length, `matched: ${label}`);
    if (want.length) nonEmpty++;

    if (t % 10 === 0) {
      assert.deepStrictEqual(index.find(query, { facets: true }).facets, summarize(every), `facets: ${label}`);
      // Pages cut from the sorted whole line up end to end.
      const pageSize = 1 + rnd(60);
      const pages = [];
      for (let off = 0; off < every.length + pageSize; off += pageSize) {
        const page = index.find(query, { limit: pageSize, offset: off, sorted: true });
        assert.equal(page.offset, off);
        assert.equal(page.matched, every.length);
        pages.push(...page.rounds);
      }
      assert.deepStrictEqual(pages, every, `pages: ${label}`);

      // Visibility is applied before the limit: hidden demos never use up the page.
      const hidden = new Set(some(DEMOS, 10));
      const seen = every.filter((r) => !hidden.has(r.demoId));
      const visible = (row) => !hidden.has(index.demoValue(index.demoAt(row)));
      const lim = 1 + rnd(30);
      const vis = index.find(query, { limit: lim, visible });
      assert.equal(vis.matched, seen.length, `visible matched: ${label}`);
      const firstSeen = [];
      for (const raw of names) {
        if (firstSeen.length >= lim) break;
        const hit = collectRounds([raw], query)[0];
        if (hit && !hidden.has(hit.demoId)) firstSeen.push(hit);
      }
      assert.deepStrictEqual(vis.rounds, sortRounds(firstSeen), `visible rows: ${label}`);
    }
  }
  // A comparison of two empty answers proves nothing; most queries must hit.
  if (size >= 1500) assert.ok(nonEmpty > trials * 0.4, `only ${nonEmpty} of ${trials} queries matched anything`);
  if (size >= 1500) console.log(`  ${size} names: ${nonEmpty} of ${trials} random queries matched rows`);
}

// Old query forms only: the new fields are inert until set.
{
  const names = Array.from({ length: 300 }, makeName);
  const base = { teams: [TEAMS[1]], maps: ['NUK', 'MIR'] };
  const empty = { ...base, vs: [], excludeTeams: [], excludePlayers: [], demos: [], winnerEconomies: [], loserEconomies: [], roundNumbers: [] };
  assert.deepStrictEqual(collectRounds(names, empty), collectRounds(names, base));
}

// Pistol rounds, an eco win, and a head-to-head mean what they say.
{
  const names = Array.from({ length: 2000 }, makeName);
  const index = buildRoundIndex(names);
  for (const r of index.find({ roundNumbers: [1, 13] }).rounds) assert.ok(r.round === 1 || r.round === 13);
  for (const r of index.find({ winnerEconomies: [0, 1], loserEconomies: [4] }).rounds) {
    const w = r.winner === 1 ? r.econ1 : r.econ2;
    const l = r.winner === 1 ? r.econ2 : r.econ1;
    assert.ok((w === 0 || w === 1) && (l === 4 || l === 5));
  }
  const h2h = index.find({ teams: [TEAMS[2]], vs: [TEAMS[5]] }).rounds;
  for (const r of h2h) {
    assert.ok(
      (r.team1 === TEAMS[2] && r.team2 === TEAMS[5]) || (r.team1 === TEAMS[5] && r.team2 === TEAMS[2])
    );
  }
  for (const r of index.find({ excludePlayers: [PLAYERS[0]] }).rounds) assert.ok(!r.players.includes(PLAYERS[0]));
  for (const r of index.find({ demos: [DEMOS[3]] }).rounds) assert.equal(r.demoId, DEMOS[3]);
}

console.log('roundIndex.test.js OK');
