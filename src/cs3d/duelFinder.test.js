// node src/cs3d/duelFinder.test.js
import assert from 'node:assert/strict';
import { writeHeader, writeRecord, totalBytes, FLAG_ALIVE } from '../replays/shared/tickFormat.js';
import { DuelFinder, FULL_BUY } from './duelFinder.js';

// A round: A (T) walks north from y = 0 and kills whoever is in `victims`, up top.
const RATE = 64;
const FIRST = 1000;
const TICKS = 64 * 30;
const players = [
  { id: 'A', name: 'alpha', team: 1, slot: 0 },
  { id: 'B', name: 'bravo', team: 2, slot: 1 },
  { id: 'C', name: 'charlie', team: 2, slot: 2 },
  { id: 'D', name: 'delta', team: 2, slot: 3 }
];
const K1 = FIRST + 64 * 14;
const kill = (tick, victim) => ({ tick, attacker: 'A', victim, weapon: 'ak47', headshot: true, throughSmoke: false, penetrated: false, attackerBlind: false });

function round(id, victims) {
  const kills = victims.map((v, i) => kill(K1 + i * 64 * 3, v));
  const buf = new ArrayBuffer(totalBytes(TICKS));
  const view = new DataView(buf);
  writeHeader(view, { tickCount: TICKS, firstTick: FIRST, stride: 1, tickRate: RATE, playerCount: 4 });
  const deathOf = (pid) => kills.find((k) => k.victim === pid)?.tick ?? Infinity;
  for (let row = 0; row < TICKS; row++) {
    const tick = FIRST + row;
    const rows = {
      A: { x: 0, y: Math.min(1500, (row / RATE) * 100), z: 0, yaw: 90, weapon: 1, side: 'T' },
      B: { x: -200, y: 2000, z: 0, yaw: -90, weapon: 2, side: 'CT' },
      C: { x: 0, y: 2100, z: 0, yaw: -90, weapon: 2, side: 'CT' },
      D: { x: 200, y: 2000, z: 0, yaw: -90, weapon: 2, side: 'CT' }
    };
    for (const p of players) {
      const alive = tick < deathOf(p.id);
      writeRecord(view, row, p.slot, { ...rows[p.id], health: alive ? 100 : 0, flags: alive ? FLAG_ALIVE : 0, flash: 0 });
    }
  }
  const meta = {
    id,
    map: 'DD2',
    round: 3,
    tickRate: RATE,
    team1: { name: 'Team A' },
    team2: { name: 'Team B' },
    team1Side: 'T',
    team2Side: 'CT',
    freezeEndTick: FIRST,
    players,
    weapons: ['none', 'ak47', 'm4a1_silencer'],
    events: { kills, damage: [], grenades: [] }
  };
  return { meta, buf };
}

const library = {
  'r-quiet': round('r-quiet', []),
  'r-one': round('r-one', ['B']),
  'r-three': round('r-three', ['B', 'C', 'D'])
};
const calls = { find: [], meta: [], ticks: [] };
const api = {
  async findRounds(query, limit) {
    calls.find.push({ query, limit });
    return { rounds: Object.keys(library).map((file) => ({ file })) };
  },
  async fetchRoundMeta(file) {
    calls.meta.push(file);
    return library[file].meta;
  },
  async fetchRoundTicks(file, stride) {
    calls.ticks.push({ file, stride });
    return library[file].buf;
  }
};

const sight = (a, b) => Math.min(a.y, b.y) > 1000;
let seed = 1;
const rand = () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};

{
  const f = new DuelFinder({ mapCode: 'DD2', api, sight, rand });
  f.setSize(3);
  const s = await f.next();
  assert.ok(s, 'finds the 1v3');
  assert.equal(s.size, 3);
  assert.equal(s.you.id, 'A');
  assert.equal(s.bots.length, 3);
  assert.deepEqual(calls.find[0].query, { maps: ['DD2'], econA: FULL_BUY, econB: FULL_BUY }, 'full buy vs full buy on this map');
  assert.ok(!calls.ticks.some((c) => c.file === 'r-quiet'), 'a round without a group never has its ticks fetched');
  assert.equal(await f.next(), null, 'one 1v3 in the library, and it was used');
  assert.equal(f.reason, 'none');

  // 1v1: three of them, each once: one in r-one and two in r-three. The
  // third kill in r-three came after eight seconds in each other's sight, so
  // there is no moment to start it from that is not already the fight.
  f.setSize(1);
  const seen = new Set();
  for (let i = 0; i < 3; i++) {
    const d = await f.next();
    assert.ok(d, `1v1 number ${i + 1}`);
    assert.equal(d.size, 1);
    assert.equal(d.bots.length, 1);
    seen.add(d.id.replace(/:swap$/, ''));
  }
  assert.equal(seen.size, 3, 'no duel twice');
  assert.equal(await f.next(), null);
  assert.ok(calls.ticks.every((c) => c.stride === 2));
  f.retry();
  assert.ok(await f.next(), 'after the last one it goes round again');
}

// The library failing is an answer too, not a hang.
{
  const broken = { ...api, findRounds: async () => { throw new Error('offline'); } };
  const f = new DuelFinder({ mapCode: 'DD2', api: broken, sight, rand });
  assert.equal(await f.next(), null);
  assert.equal(f.reason, 'error');
}

console.log('duelFinder.test.js ok');
