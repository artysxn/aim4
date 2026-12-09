// Run: node src/replays/analytics/patternRoles.test.js
//
// A Pattern Finder query's WHO by role ("the T AWPer"): the role keys, who
// held a role in a round (the match's roles, on the side the seat played),
// the evaluator counting only those players, and a whole search answered by
// a server that reads the holders, or by the packs when the server is older.

import assert from 'node:assert/strict';
import {
  QUERY_ROLES_MAX,
  parseRoleKey,
  queryRoleOptions,
  roleKeyName,
  roleMatchesKeys,
  roundRoleHolders,
  sanitizeRoleKeys
} from '../roles/queryRoles.js';
import {
  PHASE_BIT,
  TEAM_SHIFT,
  compileRoundQuery,
  evalRoundQueries,
  packHolders,
  recordFromRound,
  unpackHolders
} from './patternRecord.js';
import { phaseNames, searchRoundsAsync } from './analyticsMath.js';
import { sanitizeQuery, wireQuery } from './shapeFilters.js';

const E = PHASE_BIT.early;
const M = PHASE_BIT.mid;
const BOX = { type: 'rect', x: 0, y: 0, w: 200, h: 200 };

// ---- keys --------------------------------------------------------------------------
{
  assert.deepEqual(parseRoleKey('T:A Long'), { side: 'T', label: 'A Long' });
  assert.deepEqual(parseRoleKey('*:AWPer'), { side: '*', label: 'AWPer' });
  assert.equal(parseRoleKey('X:AWPer'), null);
  assert.equal(parseRoleKey('AWPer'), null);
  assert.deepEqual(
    sanitizeRoleKeys(['T:Lurk', 'CT:Anchor', '*:AWPer', 'T:Lurk', 'junk', 7]),
    ['T:Lurk', 'CT:Anchor', '*:AWPer'],
    'real keys, once'
  );
  assert.deepEqual(sanitizeRoleKeys(['T:Lurk', 'CT:Anchor', '*:AWPer'], 'CT'), ['CT:Anchor', '*:AWPer'], 'the side drops the other');
  const many = Array.from({ length: 20 }, (_, i) => `T:R${i}`);
  assert.equal(sanitizeRoleKeys(many).length, QUERY_ROLES_MAX);

  assert.equal(roleKeyName('*:AWPer'), 'AWPer');
  assert.equal(roleKeyName('T:T Mid'), 'T Mid (T)', 'no "T T Mid"');
  for (const o of queryRoleOptions('DD2')) assert.ok(!roleKeyName(o.key).includes('—'), 'no em dashes');

  // No side: the AWPer once, then each side's own; the tactical ones marked.
  const any = queryRoleOptions('DD2');
  assert.equal(any[0].key, '*:AWPer');
  assert.equal(any.filter((o) => o.label === 'AWPer').length, 1);
  assert.deepEqual(
    any.filter((o) => o.tactical).map((o) => o.key),
    ['*:AWPer', 'T:Lurk', 'T:Pack', 'CT:Anchor', 'CT:Rotation']
  );
  assert.ok(any.some((o) => o.key === 'T:A Long') && any.some((o) => o.key === 'CT:A Long'), 'the map’s positions');
  // A side: only its roles, the AWPer as that side's.
  const ct = queryRoleOptions('MIR', 'CT');
  assert.ok(ct.every((o) => o.side === 'CT'));
  assert.deepEqual(ct.slice(0, 3).map((o) => o.label), ['AWPer', 'Anchor', 'Rotation']);
  assert.ok(ct.some((o) => o.label === 'B Short'));

  // A stored role answers to its position or its tactical role, on its side.
  const lurker = { position: 'aLong', label: 'A Long', tactical: 'Lurk' };
  assert.ok(roleMatchesKeys(['T:A Long'], 'T', lurker));
  assert.ok(roleMatchesKeys(['T:Lurk'], 'T', lurker));
  assert.ok(!roleMatchesKeys(['CT:A Long'], 'T', lurker), 'the other side’s A Long');
  assert.ok(!roleMatchesKeys(['T:Pack'], 'T', lurker));
  assert.ok(roleMatchesKeys(['*:AWPer'], 'CT', { label: 'AWPer', tactical: 'AWPer' }));
  assert.ok(!roleMatchesKeys(['*:AWPer'], 'CT', null));
}

// ---- the match: Alpha (seat 1) v Bravo (seat 2), roles on Dust2 ----------------------------
const role = (label, tactical) => ({ label, tactical });
const d0 = {
  id: 'd0',
  name1: 'Alpha',
  name2: 'Bravo',
  t1: 'a',
  t2: 'b',
  players: [
    { id: 'a0', name: 'a0', team: 1 },
    { id: 'a1', name: 'a1', team: 1 },
    { id: 'b0', name: 'b0', team: 2 },
    { id: 'b1', name: 'b1', team: 2 }
  ],
  roles: {
    v: 6,
    maps: {
      DD2: {
        T: {
          a0: role('AWPer', 'AWPer'),
          a1: role('A Long', 'Lurk'),
          b0: role('AWPer', 'AWPer'),
          b1: role('T Mid', 'Pack')
        },
        CT: {
          a0: role('AWPer', 'AWPer'),
          a1: role('B Anchor', 'Anchor'),
          b0: role('AWPer', 'AWPer'),
          b1: role('B Anchor', 'Anchor')
        }
      }
    }
  },
  rounds: [
    { f: 'f0-1', m: 'DD2', d: 'd0', n: 1, s1: 'T', s2: 'CT', w: 1 },
    { f: 'f0-2', m: 'DD2', d: 'd0', n: 2, s1: 'T', s2: 'CT', w: 2 },
    // After the half Alpha is CT: a1 anchors B now.
    { f: 'f0-13', m: 'DD2', d: 'd0', n: 13, s1: 'CT', s2: 'T', w: 1 }
  ]
};
// A match the roles have not reached.
const d1 = {
  id: 'd1',
  name1: 'Bravo',
  name2: 'Charlie',
  t1: 'b',
  t2: 'c',
  players: [
    { id: 'b0', name: 'b0', team: 1 },
    { id: 'c0', name: 'c0', team: 2 }
  ],
  rounds: [{ f: 'f1-1', m: 'DD2', d: 'd1', n: 1, s1: 'CT', s2: 'T', w: 2 }]
};
const payload = { demos: [d0, d1] };

{
  const [r1, , r13] = d0.rounds;
  assert.deepEqual(roundRoleHolders(['*:AWPer'], d0, r1).sort(), ['a0', 'b0'], 'each side’s AWPer');
  assert.deepEqual(roundRoleHolders(['T:Lurk'], d0, r1), ['a1'], 'Alpha’s T lurk while Alpha is T');
  assert.deepEqual(roundRoleHolders(['T:Lurk'], d0, r13), [], 'Bravo has no lurk; Alpha is CT now');
  assert.deepEqual(roundRoleHolders(['CT:B Anchor'], d0, r13), ['a1'], 'a1 anchors B on CT');
  assert.deepEqual(roundRoleHolders(['CT:Anchor'], d0, r1), ['b1']);
  assert.deepEqual(roundRoleHolders(['*:AWPer'], d1, d1.rounds[0]), [], 'no roles, no holders');
  assert.deepEqual(roundRoleHolders(['*:AWPer'], d0, { ...r1, m: 'MIR' }), [], 'roles are per map');
}

// ---- the rounds themselves: who threw a smoke into the box, and when -------------------------
const SMOKES = {
  // a0 (T AWPer) early, b1 (CT anchor) mid.
  'f0-1': [
    ['a0', 5],
    ['b1', 50]
  ],
  // a1 (T lurk) early.
  'f0-2': [['a1', 5]],
  // a1, now the CT B anchor, early; b1, now the T Mid pack, mid.
  'f0-13': [
    ['a1', 5],
    ['b1', 50]
  ],
  // c0 early, in a match with no roles.
  'f1-1': [['c0', 5]]
};
function metaOf(file) {
  const demo = file.startsWith('f0') ? d0 : d1;
  return {
    tickRate: 64,
    startTick: 0,
    freezeEndTick: 0,
    endTick: 115 * 64,
    players: demo.players.map((p, i) => ({ id: p.id, slot: i, team: p.team })),
    events: {
      kills: [],
      grenades: SMOKES[file].map(([player, s]) => ({
        player,
        type: 'smokegrenade',
        throwTick: s * 64,
        at: { x: 100, y: 100 }
      }))
    }
  };
}

// ---- the evaluator: with roles, only the holders count --------------------------------------
{
  const q = compileRoundQuery({ feature: 'grenade_in', geometry: BOX, roles: ['*:AWPer'] });
  assert.equal(q.byRole, true);
  assert.equal(compileRoundQuery({ feature: 'grenade_in', geometry: BOX }).byRole, false);
  const rec = recordFromRound(metaOf('f0-1'), null);
  assert.deepEqual(evalRoundQueries([q], rec), [0], 'nobody held it: nothing');
  assert.deepEqual(evalRoundQueries([q], rec, [new Set(['a0'])]), [E], 'the holder’s smoke');
  assert.deepEqual(evalRoundQueries([q], rec, [new Set(['b1'])]), [M << TEAM_SHIFT]);
  // Named players still count beside the holders.
  const both = compileRoundQuery({ feature: 'grenade_in', geometry: BOX, roles: ['*:AWPer'], players: ['b1'] });
  assert.deepEqual(evalRoundQueries([both], rec, [new Set(['a0'])]), [E | (M << TEAM_SHIFT)]);
  // A query without roles ignores holders it is handed.
  const anyone = compileRoundQuery({ feature: 'grenade_in', geometry: BOX });
  assert.deepEqual(evalRoundQueries([anyone], rec, [new Set(['zz'])]), [E | (M << TEAM_SHIFT)]);

  // The wire form reads back as it went.
  const holders = new Map([
    ['f0-1', [['a0', 'b0'], null]],
    ['f0-2', [null, ['a1']]]
  ]);
  const packed = packHolders(['f0-1', 'f0-2', 'f9'], holders);
  assert.deepEqual(packed, { ids: ['a0', 'b0', 'a1'], files: { 'f0-1': [[0, 1], 0], 'f0-2': [0, [2]] } });
  const back = unpackHolders(JSON.parse(JSON.stringify(packed)), 2);
  assert.deepEqual([...back.get('f0-1')[0]], ['a0', 'b0']);
  assert.equal(back.get('f0-1')[1], null);
  assert.deepEqual([...back.get('f0-2')[1]], ['a1']);
  assert.equal(unpackHolders(null, 2), null);
  assert.deepEqual([...unpackHolders({ ids: ['x'], files: { f: [[0, 5, 'y', -1]] } }, 1).get('f')[0]], ['x'], 'bad indexes dropped');
}

// ---- the stored query --------------------------------------------------------------------
{
  const q = sanitizeQuery({ id: 'q', feature: 'player_in', geometry: BOX, side: 'CT', roles: ['T:Lurk', '*:AWPer', 'CT:Anchor'] });
  assert.deepEqual(q.roles, ['*:AWPer', 'CT:Anchor'], 'a CT query keeps no T role');
  assert.equal(sanitizeQuery({ id: 'q', feature: 'player_in', geometry: BOX, roles: [] }).roles, undefined);
  assert.deepEqual(wireQuery(q).roles, ['*:AWPer', 'CT:Anchor'], 'the server is told there are roles');
}

// ---- a search: the server reads the holders ----------------------------------------------------
/** A pattern server as routes.js runs it: the real evaluator, holders unpacked. */
function server(version = 3) {
  const asked = [];
  const bodies = [];
  const fetchRounds = async (body) => {
    bodies.push(body);
    asked.push(...body.files);
    const compiled = body.queries.map((q) => compileRoundQuery(q));
    const holders = version >= 3 ? unpackHolders(JSON.parse(JSON.stringify(body.holders || null)), compiled.length) : null;
    const hits = {};
    for (const f of body.files) {
      hits[f] = evalRoundQueries(compiled, recordFromRound(metaOf(f), null), holders?.get(f) || null);
    }
    return { v: version, hits };
  };
  return { asked, bodies, fetchRounds };
}
const smokeIn = (more = {}) => ({ id: 'q0', feature: 'grenade_in', geometry: BOX, ...more });

async function search(queries, srv = server()) {
  const got = await searchRoundsAsync(payload, { map: 'DD2', queries }, new Map(), { fetchRounds: srv.fetchRounds });
  return { files: [...got.files].sort(), phases: got.phases, asked: [...srv.asked].sort(), bodies: srv.bodies };
}

{
  const r = await search([smokeIn({ roles: ['*:AWPer'] })]);
  assert.deepEqual(r.files, ['f0-1'], 'only the AWPers’ smokes');
  assert.deepEqual(phaseNames(r.phases.get('f0-1')), ['early'], 'not the anchor’s');
  assert.ok(!r.asked.includes('f1-1'), 'a match without roles is never asked about');
  assert.ok(r.bodies[0].holders?.ids?.length, 'holders travel with the search');
}
{
  const lurk = await search([smokeIn({ roles: ['T:Lurk'] })]);
  assert.deepEqual(lurk.files, ['f0-2'], 'by the tactical role');
  assert.deepEqual(lurk.asked, ['f0-1', 'f0-2'], 'after the half nobody on T lurks: not asked');
  const pos = await search([smokeIn({ roles: ['T:A Long'] })]);
  assert.deepEqual(pos.files, ['f0-2'], 'by the map position');
  const anchor = await search([smokeIn({ roles: ['CT:B Anchor'] })]);
  assert.deepEqual(anchor.files, ['f0-1', 'f0-13'], 'whoever anchored B that half');
  assert.deepEqual(phaseNames(anchor.phases.get('f0-13')), ['early'], 'a1 after the half, not b1');
}
{
  const r = await search([smokeIn({ roles: ['*:AWPer'], team: 'bravo' })]);
  assert.deepEqual(r.files, [], 'Bravo’s AWPer smoked nothing');
  const named = await search([smokeIn({ roles: ['*:AWPer'], players: ['c0'] })]);
  assert.deepEqual(named.files, ['f0-1', 'f1-1'], 'a named player counts beside the role');
  const side = await search([smokeIn({ roles: ['*:AWPer'], side: 'CT' })]);
  assert.deepEqual(side.files, [], 'the CT AWPer smoked nothing');
  const plain = await search([smokeIn()]);
  assert.deepEqual(plain.files, ['f0-1', 'f0-13', 'f0-2', 'f1-1'], 'no roles: anyone');
  assert.equal(plain.bodies[0].holders, undefined, 'and no holders sent');
}

// ---- an older server answers as if anyone: the packs answer instead -------------------------
{
  const srv = server(2);
  const metaCalls = [];
  const fetchMeta = async (file) => {
    metaCalls.push(file);
    return metaOf(file);
  };
  const got = await searchRoundsAsync(
    payload,
    { map: 'DD2', queries: [smokeIn({ roles: ['*:AWPer'] })] },
    new Map(),
    { fetchRounds: srv.fetchRounds, fetchMeta }
  );
  assert.deepEqual([...got.files].sort(), ['f0-1'], 'the packs read the holders too');
  assert.deepEqual(phaseNames(got.phases.get('f0-1')), ['early']);
  assert.equal(srv.bodies.length, 1, 'the server was asked');
  assert.deepEqual(metaCalls.sort(), ['f0-1', 'f0-13', 'f0-2'], 'then the packs of the rounds with an AWPer');
  // A search without roles still takes that server's answer.
  const plain = await searchRoundsAsync(payload, { map: 'DD2', queries: [smokeIn()] }, new Map(), {
    fetchRounds: srv.fetchRounds,
    fetchMeta: async () => {
      throw new Error('not fetched');
    }
  });
  assert.equal(plain.files.length, 4);
}

console.log('patternRoles.test.js OK');
