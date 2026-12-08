// The roster catalogue: scoping without opening a stats index.
import assert from 'node:assert/strict';
import { buildRoster, getRoster, invalidateRoster, scopeRoster } from './rosterCatalogue.js';
import {
  demosForMap,
  demosForPlayer,
  demosForTeam,
  rosterMapCounts,
  rosterMaps,
  rosterTeamPlayers
} from '../../src/replays/shared/rosterQuery.js';

const records = [
  {
    id: 'a', map: 'de_nuke', uploadedAt: 300, score: { team1: 13, team2: 9 },
    team1: { id: 't1', name: 'MASQ' }, team2: { id: 't2', name: 'State' },
    players: [{ id: 'p1', name: 'donk', team: 1 }, { id: 'p2', name: 'zont1x', team: 2 }]
  },
  {
    id: 'b', map: 'de_mirage', uploadedAt: 500,
    team1: { id: 't3', name: 'Vitality' }, team2: { id: 't1', name: 'MASQ' },
    players: [{ id: 'p1', name: 'donk', team: 2 }, { id: 'p3', name: 'ZywOo', team: 1 }]
  },
  // Older manifest with no roster: must be backfilled from its stats index.
  { id: 'c', map: 'de_inferno', uploadedAt: 100, team1: { id: 't3', name: 'Vitality' }, team2: { id: 't4', name: 'G2' } }
];

// A manifest with a roster but no map — statsIndex falls back to the rounds
// for this, so anything that scopes by map has to as well.
records.push({
  id: 'd', uploadedAt: 700, team1: { id: 't5', name: 'FaZe' }, team2: { id: 't6', name: 'NAVI' },
  players: [{ id: 'p1', name: 'donk', team: 1 }]
});

let reads = 0;
const readEntry = async (_user, id) => {
  reads += 1;
  if (id === 'c') return { players: [{ id: 'p3', name: 'ZywOo', team: 1 }], map: 'de_inferno' };
  if (id === 'd') return { map: '', rounds: [{ m: 'de_nuke' }] };
  return null;
};

const cat = await buildRoster({}, 'u', records, { readEntry });

// Only records missing a roster or a map cost a read.
assert.equal(reads, 2, 'records carrying both a roster and a map must not open an index');

// The final score rides along for the Teams / Players win rates; a record
// without one carries none rather than a made-up 0-0.
{
  const a = cat.demos.find((d) => d.id === 'a');
  const b = cat.demos.find((d) => d.id === 'b');
  assert.equal(a.s1, 13);
  assert.equal(a.s2, 9);
  assert.ok(!('s1' in b) && !('s2' in b), 'no score on the record: none in the catalogue');
}

// --- map scoping ------------------------------------------------------------
// Pattern Finder fetches one map's demos, so a demo whose map cannot be
// resolved must never be silently excluded from that set.
assert.deepEqual(rosterMaps(cat).sort(), ['de_inferno', 'de_mirage', 'de_nuke']);
assert.deepEqual(demosForMap(cat, 'de_nuke'), ['d', 'a'], 'backfilled map is found');
// Backfilled from its rounds, so it resolves to its real map rather than
// riding along under every one.
assert.deepEqual(demosForMap(cat, 'de_mirage'), ['b'], 'a backfilled demo is not a wildcard');
assert.deepEqual(demosForMap(cat, ''), []);

// The map menus' counts: matches per map, '' for all of them.
{
  const all = rosterMapCounts(cat);
  assert.deepEqual(Object.fromEntries(all), { '': 4, de_nuke: 2, de_mirage: 1, de_inferno: 1 });
  const zywoo = rosterMapCounts(cat, { players: ['p3'] });
  assert.deepEqual(Object.fromEntries(zywoo), { '': 2, de_mirage: 1, de_inferno: 1 }, 'only the matches a picked player sat in');
  assert.deepEqual(Object.fromEntries(rosterMapCounts(cat, { ids: ['a', 'b'] })), { '': 2, de_nuke: 1, de_mirage: 1 });
  assert.deepEqual(Object.fromEntries(rosterMapCounts(cat, { dateFrom: '2000-01-01' })), { '': 0 }, 'outside the date window');
  assert.equal(rosterMapCounts(null), null, 'no catalogue yet: no counts at all');
}
{
  // A demo the catalogue could not resolve a map for appears under every map,
  // so the round-level filter gets the chance to judge it.
  const blind = { v: 1, players: [], demos: [{ id: 'x', m: '', u: 1, t1: '', t2: '', n1: '', n2: '', p: [] }] };
  assert.deepEqual(demosForMap(blind, 'de_nuke'), ['x']);
  assert.deepEqual(demosForMap(blind, 'de_dust2'), ['x']);
}

// Newest first, and only the matches the player is in.
assert.deepEqual(demosForPlayer(cat, 'p1'), ['d', 'b', 'a']);
assert.deepEqual(demosForPlayer(cat, 'p3'), ['b', 'c'], 'backfilled roster counts');
assert.deepEqual(demosForPlayer(cat, 'nobody'), []);

// Teams match on short id or display name, on either side of the match.
assert.deepEqual(demosForTeam(cat, 'MASQ'), ['b', 'a']);
assert.deepEqual(demosForTeam(cat, 't1'), ['b', 'a']);

// Side-aware: donk played for MASQ in both, ZywOo never did.
assert.deepEqual(rosterTeamPlayers(cat, 'MASQ').map((p) => p.name), ['donk']);

// Interning: one entry per player, with an appearance count.
assert.equal(cat.players.length, 3);
assert.equal(cat.players.find((p) => p.i === 'p1').c, 3);

// Compactness is the point — it must stay far below a stats payload.
const bytesPerDemo = JSON.stringify(cat).length / cat.demos.length;
assert.ok(bytesPerDemo < 300, `catalogue must stay small, got ${bytesPerDemo.toFixed(0)} B/demo`);

// Cache keys off the record set, so an upload invalidates it.
invalidateRoster(null);
const first = await getRoster({}, 'u', records, { readEntry });
const second = await getRoster({}, 'u', records, { readEntry });
assert.equal(first, second, 'same record set is served from cache');
const grown = await getRoster({}, 'u', [...records, { id: 'd', uploadedAt: 900, players: [] }], { readEntry });
assert.notEqual(grown, first, 'a new demo rebuilds the catalogue');
assert.equal(grown.demos.length, 5);

// --- one build serves every concurrent caller --------------------------------
// Every scoped page (Database, Performance, the team page) asks for this before
// it asks for anything else, so a cold catalogue is requested several times in
// the same second. Each of those used to walk the library separately, doing the
// backfill reads over and over to produce identical answers.
{
  invalidateRoster(null);
  reads = 0;
  const [x, y, z] = await Promise.all([
    getRoster({}, 'u', records, { readEntry }),
    getRoster({}, 'u', records, { readEntry }),
    getRoster({}, 'u', records, { readEntry })
  ]);
  assert.equal(x, y, 'concurrent callers share one catalogue');
  assert.equal(y, z, 'all of them, not just the first two');
  assert.equal(reads, 2, 'the backfill reads happen once, not once per caller');
}

// --- visibility scoping -----------------------------------------------------
// The catalogue is built over the whole library and narrowed per caller, so a
// narrowed copy must not name a demo — or a player — the caller cannot open.
{
  const visible = new Set(['b']);          // only the Vitality vs MASQ match
  const scoped = scopeRoster(cat, visible);
  assert.deepEqual(scoped.demos.map((d) => d.id), ['b']);
  assert.equal(scoped.total, 1);

  const names = scoped.players.map((p) => p.n).sort();
  assert.deepEqual(names, ['ZywOo', 'donk'], 'only players seated in visible demos');
  assert.ok(!names.includes('zont1x'), 'a player seen only in a hidden demo is dropped');

  // Seat indices must still resolve against the trimmed player list.
  for (const d of scoped.demos) {
    for (let i = 0; i < d.p.length; i += 2) {
      assert.ok(scoped.players[d.p[i]], `seat index ${d.p[i]} must resolve after remapping`);
      assert.ok([1, 2].includes(d.p[i + 1]), 'team survives remapping');
    }
  }

  // Queries over the narrowed catalogue agree with it.
  assert.deepEqual(demosForPlayer(scoped, 'p1'), ['b']);
  assert.deepEqual(demosForPlayer(scoped, 'p2'), [], 'hidden player has no demos');

  // Appearance counts are recomputed, not carried over from the full library.
  assert.equal(scoped.players.find((p) => p.n === 'donk').c, 1);
  assert.equal(cat.players.find((p) => p.i === 'p1').c, 3, 'the full catalogue is untouched');

  // No mask means no copying.
  assert.equal(scopeRoster(cat, null), cat);
  // An empty mask yields an empty catalogue, not the whole library.
  const none = scopeRoster(cat, new Set());
  assert.deepEqual(none.demos, []);
  assert.deepEqual(none.players, []);
}

// `k`: the name a player goes by is the handle on the most demos (latest on a
// tie), while `n` keeps following the latest. One match on a smurf's handle
// must not rename him in a written report.
{
  const named = (id, name, uploadedAt) => ({
    id,
    map: 'de_dust2',
    uploadedAt,
    team1: { id: 't1', name: 'NAVI Junior' },
    team2: { id: 't2', name: 'X' },
    players: [{ id: 'k1', name, team: 1 }]
  });
  const cat = await buildRoster({}, 'u', [named('a', 'kodak', 1), named('b', 'kodak', 2), named('c', 'kdkk', 3)]);
  const p = cat.players.find((x) => x.i === 'k1');
  assert.equal(p.n, 'kdkk', 'n is the latest handle');
  assert.equal(p.k, 'kodak', 'k is the handle on the most demos');
  const tie = await buildRoster({}, 'u', [named('a', 'yoki7132', 1), named('b', 'yoki', 2)]);
  assert.equal(tie.players[0].k, 'yoki', 'a tie goes to the latest');
  assert.equal(scopeRoster(cat, new Set(['c'])).players[0].k, 'kodak', 'scoping keeps it');
}

console.log('rosterCatalogue.test.js: all assertions passed');
