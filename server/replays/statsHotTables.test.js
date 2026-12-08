// Run: node server/replays/statsHotTables.test.js
//
// The Database's table cache: a repeated question is answered without another
// pass, and nothing that changes the answer can be served a stale or foreign
// one. The cases that matter most are the visibility mask (one caller's rows
// must never reach a caller who sees a different library) and an in-place
// rename (same store object, new names).
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  getHotStore,
  hotTableCacheStatus,
  hotTables,
  invalidateHotStore,
  patchHotStoreTeamNames
} from './statsHotService.js';

process.env.AIM4_HOT_SNAPSHOT = 'off';

let seed = 3;
const rnd = (n) => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed % n;
};
const MAPS = ['de_nuke', 'de_mirage'];

function entryFor(i) {
  const pids = Array.from({ length: 10 }, (_, j) => `p${(i % 3) * 10 + j}`);
  const players = pids.map((id, j) => ({ id, name: `n${id}`, team: j < 5 ? 1 : 2, slot: j }));
  const map = MAPS[i % 2];
  const rounds = Array.from({ length: 6 + rnd(6) }, (_, k) => {
    const p = {};
    for (const id of pids) p[id] = [rnd(4), rnd(2), rnd(2), rnd(140), rnd(30), rnd(14), rnd(5), rnd(6), rnd(3), rnd(2)];
    return {
      f: `aaa-bbb-1${rnd(5)}${rnd(5)}-NUK-${String(k + 1).padStart(2, '0')}_aa1-aa2-aa3-aa4-aa5_bb1-bb2-bb3-bb4-bb5~d${i}r${k}`,
      d: `d${i}`, m: map, n: k + 1, w: (k % 2) + 1,
      s1: k < 3 ? 'T' : 'CT', s2: k < 3 ? 'CT' : 'T', e1: rnd(5), e2: rnd(5),
      ok: pids[rnd(10)], od: pids[rnd(10)], p, sw: {}, du: {}, am: {}, ut: {},
      cok: [], cod: [], mv: {}, aw: {}, ph: {}, utt: {}, rl: null, dur: 60, pt: null,
      kt: [], ev: [], pos1: 0.5, pos2: 0.5, prw1: 0.5, prw2: 0.5, aca1: 0, ack1: 0, aca2: 0, ack2: 0
    };
  });
  return {
    id: `d${i}`, v: 19, key: `19|${i}|${i}|${rounds.length}|A|B`, map, mapName: map,
    t1: `t${i % 3}`, t2: `t${(i + 1) % 3}`, name1: `Club ${i % 3}`, name2: `Club ${(i + 1) % 3}`,
    winner: (i % 2) + 1, uploadedAt: Date.UTC(2026, 0, 1 + i), players, rounds,
    roles: { v: 6, maps: {} }, positions: false, pz: 0
  };
}

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'aim4-hot-tables-'));
await fsp.mkdir(path.join(tmp, 'stats'), { recursive: true });
const entries = Array.from({ length: 12 }, (_, i) => entryFor(i));
for (const e of entries) await fsp.writeFile(path.join(tmp, 'stats', `${e.id}.json`), JSON.stringify(e));
const io = { userDir: () => tmp };
const records = entries.map((e) => ({
  id: e.id, status: 'ready', parsedAt: Number(e.key.split('|')[1]), roundCount: e.rounds.length,
  team1: { name: e.name1 }, team2: { name: e.name2 }
}));
await getHotStore(io, 'local', records);

const everyone = new Set(entries.map((e) => e.id));
const some = new Set(entries.slice(0, 5).map((e) => e.id));
const opts = (allowedIds, extra = {}) => ({ allowedIds, teams: true, roles: true, ...extra });

// Cached answers equal freshly computed ones, filter by filter.
for (const filter of [{}, { maps: ['de_nuke'] }, { side: 'T', result: 'won' }, { vsTeam: 'Club 1' }, { roundNumbers: [1, 4] }]) {
  const fresh = await hotTables(io, 'local', records, filter, opts(everyone, { cache: false }));
  const first = await hotTables(io, 'local', records, filter, opts(everyone));
  const again = await hotTables(io, 'local', records, filter, opts(everyone));
  assert.deepStrictEqual(first, fresh, `first answer equals an uncached one: ${JSON.stringify(filter)}`);
  assert.deepStrictEqual(again, fresh, `cached answer equals an uncached one: ${JSON.stringify(filter)}`);
  assert.equal(again.players[0], first.players[0], 'the repeat is served from the cache, not recomputed');
  assert.notEqual(again.players, first.players, 'each caller gets its own array');
}
assert.ok(hotTableCacheStatus().entries >= 5, 'one entry per distinct question');

// Identical questions asked together share one pass.
{
  const filter = { maps: ['de_mirage'], side: 'CT' };
  const [a, b, c] = await Promise.all([
    hotTables(io, 'local', records, filter, opts(everyone)),
    hotTables(io, 'local', records, filter, opts(everyone)),
    hotTables(io, 'local', records, filter, opts(everyone))
  ]);
  assert.ok(a.players.length > 0);
  assert.equal(b.players[0], a.players[0], "the second caller got the first caller's rows");
  assert.equal(c.players[0], a.players[0], 'and so did the third');
  assert.deepStrictEqual(a, await hotTables(io, 'local', records, filter, opts(everyone, { cache: false })));
}

// A different visibility set is a different question, always.
{
  const all = await hotTables(io, 'local', records, {}, opts(everyone));
  const part = await hotTables(io, 'local', records, {}, opts(some));
  const partFresh = await hotTables(io, 'local', records, {}, opts(some, { cache: false }));
  assert.deepStrictEqual(part, partFresh, 'the narrower caller gets their own answer');
  const roundsOf = (t) => t.players.reduce((a, p) => a + p.rounds, 0);
  assert.ok(roundsOf(part) < roundsOf(all), 'and it is narrower');
  const allAgain = await hotTables(io, 'local', records, {}, opts(everyone));
  assert.deepStrictEqual(allAgain, all, 'and the wider caller is not served the narrow one');
}

// Mutating what came back cannot change the next answer.
{
  const a = await hotTables(io, 'local', records, {}, opts(everyone));
  const n = a.players.length;
  a.players.length = 0;
  a.teams.length = 0;
  const b = await hotTables(io, 'local', records, {}, opts(everyone));
  assert.equal(b.players.length, n, 'a caller emptying its array leaves the cache whole');
}

// An in-place rename keeps the store object but changes the answer.
{
  const before = await hotTables(io, 'local', records, {}, opts(everyone));
  assert.ok(before.teams.some((t) => t.name === 'Club 0'));
  const renamed = records.map((r) =>
    r.team1.name === 'Club 0' ? { ...r, team1: { name: 'Renamed' } } : r
  );
  assert.ok(patchHotStoreTeamNames(io, 'local', renamed.filter((r, i) => r !== records[i])) > 0);
  const after = await hotTables(io, 'local', renamed, {}, opts(everyone));
  assert.ok(after.teams.some((t) => t.name === 'Renamed'), 'the renamed team shows its new name');
  assert.deepStrictEqual(
    after,
    await hotTables(io, 'local', renamed, {}, opts(everyone, { cache: false })),
    'and matches an uncached answer'
  );
}

// The budget holds: a zero budget caches nothing and still answers.
{
  process.env.AIM4_TABLE_CACHE_MB = '0';
  invalidateHotStore();
  await getHotStore(io, 'local', records);
  const a = await hotTables(io, 'local', records, {}, opts(everyone));
  assert.ok(a.players.length > 0);
  assert.equal(hotTableCacheStatus().entries, 0, 'nothing held past the budget');
  delete process.env.AIM4_TABLE_CACHE_MB;
}

invalidateHotStore();
await fsp.rm(tmp, { recursive: true, force: true });
console.log('statsHotTables.test.js: cache hits, shared passes, visibility isolation, fresh arrays, renames and the budget all pass');
