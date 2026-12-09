// Run: node server/replays/patternIndexRoute.test.js
//
// POST /api/replays/patterns/rounds end to end against a real temp library:
//
//   · the server's answer is the browser's answer: the same evaluator over the
//     round packs the browser would have downloaded gives the same team/phase
//     bits for every query;
//   · the first search writes a sidecar per round, and a later one reads it;
//   · rewriting a round changes the answer at once (write generation);
//   · deleting the demo removes its sidecars and its rounds stop answering.

import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  HEADER_BYTES,
  TICK_BYTES,
  PLAYER_SLOTS,
  writeHeader,
  writeRecord as writeTickRecord
} from '../../src/replays/shared/tickFormat.js';
import { buildRoundId } from '../../src/replays/shared/roundId.js';
import { decodeRoundPacks } from '../../src/replays/shared/roundPackWire.js';
import {
  PHASE_BIT,
  TEAM_SHIFT,
  compileRoundQuery,
  evalRoundQueries,
  packHolders,
  recordFromRound
} from '../../src/replays/analytics/patternRecord.js';

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assert failed');
}

const ROOT = await fsp.mkdtemp(path.join(os.tmpdir(), 'aim4-patterns-'));
process.env.AIM4_REPLAY_DIR = ROOT;

const store = await import('./demoStore.js');
const { handleReplayRequest } = await import('./routes.js');
const { patternIndexStats, resetPatternIndex } = await import('./patternIndex.js');

const USER = 'local';
const DEMO_ID = 'fedcba9876543210';
const IDS = Array.from({ length: 10 }, (_, i) => `p${i}`);

/** Player s walks east from (s*200, 0) at one unit a tick; alive throughout. */
function makeTicks(rows, firstTick) {
  const buf = Buffer.alloc(HEADER_BYTES + rows * TICK_BYTES);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  writeHeader(view, { tickCount: rows, firstTick, stride: 1, tickRate: 64, playerCount: PLAYER_SLOTS });
  for (let r = 0; r < rows; r++) {
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      writeTickRecord(view, r, s, {
        x: s * 200 + r,
        y: s * 100,
        z: 0,
        yaw: 0,
        pitch: 0,
        health: 100,
        armor: 0,
        weapon: 1,
        flags: s === 9 && r > 3000 ? 0 : 1,
        flash: 0,
        side: s < 5 ? 2 : 3
      });
    }
  }
  return buf;
}

const roundIdFor = (round) =>
  buildRoundId({
    team1: 'AAA',
    team2: 'BBB',
    winner: 1,
    econ1: 4,
    econ2: 4,
    map: 'MIR',
    round,
    players1: ['aaa', 'bbb', 'ccc', 'ddd', 'eee'],
    players2: ['fff', 'ggg', 'hhh', 'iii', 'jjj']
  });

function roundMeta(round, killX) {
  return {
    id: roundIdFor(round),
    round,
    winner: 1,
    team1: { id: 'AAA', name: 'Alpha' },
    team2: { id: 'BBB', name: 'Beta' },
    team1Side: 'T',
    team2Side: 'CT',
    tickRate: 64,
    startTick: 1000,
    freezeEndTick: 1200,
    endTick: 1200 + 115 * 64,
    players: IDS.map((id, i) => ({ id, name: id, team: i < 5 ? 1 : 2, slot: i })),
    events: {
      kills: [
        { tick: 1200 + 20 * 64, attacker: 'p0', victim: 'p7', x: killX, y: 700 },
        { tick: 1200 + 60 * 64, attacker: 'p6', victim: 'p1', x: 400, y: 100 }
      ],
      grenades: [
        { player: 'p2', type: 'smokegrenade', throwTick: 1300, detonateTick: 1400, at: { x: 50, y: 50 } },
        { player: 'p8', type: 'molotov', throwTick: 1200 + 70 * 64, detonateTick: 1200 + 71 * 64, at: { x: 900, y: 900 } },
        { player: 'p3', type: 'decoy', throwTick: 1500, detonateTick: 1600, at: { x: 50, y: 50 } }
      ],
      shots: [],
      bomb: []
    }
  };
}

const stems = [];
for (const round of [3, 4, 5]) {
  const meta = roundMeta(round, round === 4 ? 1500 : 1400);
  const ticks = makeTicks(9000, 1000);
  const stem = await store.writeRound(
    USER,
    DEMO_ID,
    { ...meta, ticks: ticks.buffer.slice(ticks.byteOffset, ticks.byteOffset + ticks.byteLength) },
    { map: 'MIR' }
  );
  stems.push(stem);
}
await store.writeRecord(USER, {
  id: DEMO_ID,
  status: 'ready',
  filename: 'alpha-vs-beta-mirage.dem',
  map: 'MIR',
  uploadedAt: Date.now() - 40 * 24 * 60 * 60 * 1000,
  team1: { id: 'AAA', name: 'Alpha' },
  team2: { id: 'BBB', name: 'Beta' },
  roundCount: stems.length,
  rounds: stems.map((file) => ({ file }))
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (await handleReplayRequest(req, res, url)) return;
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const post = async (route, body) => {
  const res = await fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return res;
};

const ask = async (queries, files = stems) => {
  const res = await post('/api/replays/patterns/rounds', { files, queries });
  assert(res.ok, `rounds answers 200 (${res.status})`);
  const got = await res.json();
  assert(got.v === 3, 'answer version');
  return got.hits;
};

/** The browser's answer: the same evaluator over the packs it would fetch. */
async function browserAnswer(queries, files = stems) {
  const res = await post('/api/replays/rounds/packs', { files, stride: 100, meta: 'match' });
  const packs = decodeRoundPacks(await res.arrayBuffer());
  const compiled = queries.map((q) => compileRoundQuery(q));
  const out = {};
  for (const p of packs) {
    if (!p.meta) continue;
    out[p.file] = evalRoundQueries(compiled, recordFromRound(p.meta, p.ticks));
  }
  return out;
}

const box = (x, y, w, h) => ({ type: 'rect', x, y, w, h });
const E = PHASE_BIT.early;
const t2 = (bits) => bits << TEAM_SHIFT;
// Player s walks east from (s*200, s*100); p0 kills p7 at 20 s (body at killX,
// 700), p6 kills p1 at 60 s; p2 smokes (50, 50) right after freeze end.
const QUERIES = [
  { feature: 'player_in', geometry: box(0, -50, 600, 100) },
  { feature: 'player_in', geometry: box(1600, 750, 900, 100), window: { from: 30, to: 80 } },
  { feature: 'player_in', geometry: box(0, -50, 3000, 600), count: 2, phase: 'mid' },
  { feature: 'duel_in', geometry: box(0, -50, 3000, 100), duel: 'kill' },
  { feature: 'duel_in', geometry: box(1350, 650, 100, 100), duel: 'death' },
  { feature: 'duel_in', geometry: box(1350, 650, 100, 100), duel: 'death', alive: { own: 5, opp: 5 } },
  { feature: 'first_duel_in', geometry: box(0, -100, 5000, 1200) },
  { feature: 'grenade_in', geometry: box(0, 0, 100, 100), utility: { smoke: false, molotov: true, flash: false, he: false } },
  { feature: 'grenade_in', geometry: box(0, 0, 100, 100), window: { from: 0, to: 5 } },
  { feature: 'grenade_in', geometry: box(800, 800, 200, 200), players: ['p8'] },
  { feature: 'player_in', geometry: box(0, -50, 600, 100), players: ['p0', 'p9', 'nobody'], phase: 'mid' },
  { feature: 'player_in', geometry: { type: 'poly', ring: [[0, -10], [3000, -10], [3000, 10], [0, 10]] } },
  { feature: 'player_in', geometry: box(0, -50, 600, 100), enabled: false }
];

// ---- the server's answer is the browser's -------------------------------------
resetPatternIndex();
{
  const got = await ask(QUERIES);
  const want = await browserAnswer(QUERIES);
  for (const file of stems) {
    assert(want[file], 'the packs answer every round');
    assert(Array.isArray(got[file]) && got[file].length === QUERIES.length, 'one answer per query');
    for (let k = 0; k < QUERIES.length; k++) {
      assert(
        got[file][k] === want[file][k],
        `${JSON.stringify(QUERIES[k]).slice(0, 100)}: ${file.slice(-20)} server ${got[file][k]} vs browser ${want[file][k]}`
      );
    }
  }
  // Something actually matched, so the comparison above is not vacuous.
  assert((got[stems[0]][0] & E) !== 0, 'team 1 (p0) starts inside the first box');
  assert(got[stems[0]][3] === E, 'p0 killed from the strip in early, for team 1');
  assert(got[stems[0]][4] === t2(E), 'p7 (team 2) died in the box in early');
  assert(got[stems[0]][5] === t2(E), 'and it was 5v5 then');
  assert(got[stems[0]][9] !== 0, 'p8\u2019s molotov landed in its box');
  assert(got[stems[0]][12] === 0, 'a query ticked off answers nothing');
}

// ---- WHO by role: the page names each round's holders, the server counts only them ----
{
  // p2 smokes (50, 50) early for team 1. Holders: p2 in the first round, p0
  // (who threw nothing) in the second, none sent for the third.
  const q = [{ feature: 'grenade_in', geometry: box(0, 0, 100, 100), roles: ['*:AWPer'] }];
  const holders = packHolders(stems, new Map([[stems[0], [['p2']]], [stems[1], [['p0']]]]));
  const res = await post('/api/replays/patterns/rounds', { files: stems, queries: q, holders });
  const got = await res.json();
  assert(got.v === 3, 'a server that reads holders says so');
  assert(got.hits[stems[0]][0] === E, 'the holder’s smoke');
  assert(got.hits[stems[1]][0] === 0, 'a holder who threw nothing');
  assert(got.hits[stems[2]][0] === 0, 'no holders: nobody');
  const plain = await ask([{ feature: 'grenade_in', geometry: box(0, 0, 100, 100) }]);
  assert(plain[stems[1]][0] === E && plain[stems[2]][0] === E, 'without roles, anyone');
}

// ---- sidecars -------------------------------------------------------------------
{
  const dir = path.join(store.userDir(USER), 'patterns');
  const names = await fsp.readdir(dir);
  for (const stem of stems) assert(names.includes(`${stem}.pat`), `sidecar written for ${stem}`);
  resetPatternIndex();
  await ask(QUERIES.slice(0, 1));
  const s = patternIndexStats();
  assert(s.sidecar === stems.length && s.built === 0, `a cold index reads sidecars (${JSON.stringify(s)})`);
  await ask(QUERIES.slice(0, 1));
  assert(patternIndexStats().hits === stems.length, 'and then answers from memory');
}

// ---- a rewritten round answers anew ---------------------------------------------
{
  const deathBox = [QUERIES[4]];
  const before = await ask(deathBox);
  assert(before[stems[0]][0] === t2(E), 'p7 died in the box');
  const moved = roundMeta(3, 4000);
  await store.writeRoundMeta(USER, stems[0], { ...moved, demoId: DEMO_ID, map: 'MIR' });
  const after = await ask(deathBox);
  assert(after[stems[0]][0] === 0, `the moved death no longer matches (${after[stems[0]][0]})`);
  const want = await browserAnswer(deathBox);
  assert(after[stems[0]][0] === want[stems[0]][0], 'and agrees with the packs');
}

// ---- a deleted demo is gone -------------------------------------------------------
{
  await store.deleteDemo(USER, DEMO_ID);
  const names = await fsp.readdir(path.join(store.userDir(USER), 'patterns')).catch(() => []);
  assert(!names.some((n) => n.includes(DEMO_ID)), 'sidecars removed with the demo');
  const got = await ask(QUERIES.slice(0, 1));
  assert(Object.keys(got).length === 0, 'and its rounds no longer answer');
}

// ---- refusals ---------------------------------------------------------------------
{
  const res = await post('/api/replays/patterns/rounds', { files: [], queries: [] });
  assert(res.status === 400, 'no files is a 400');
  const many = await post('/api/replays/patterns/rounds', {
    files: stems,
    queries: Array.from({ length: 40 }, () => ({ feature: 'player_in', geometry: box(0, 0, 1, 1) }))
  });
  assert(many.status === 400, 'forty queries is a 400');
  const old = await post('/api/replays/patterns/match', { files: stems, shapes: [] });
  assert(old.status === 404 || old.status === 405, `the old route is gone (${old.status})`);
}

server.close();
await fsp.rm(ROOT, { recursive: true, force: true });
console.log('patternIndexRoute.test.js: ok');
