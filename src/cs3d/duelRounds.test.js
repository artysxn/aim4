// node src/cs3d/duelRounds.test.js
import assert from 'node:assert/strict';
import { writeHeader, writeRecord, totalBytes, readHeader, FLAG_ALIVE } from '../replays/shared/tickFormat.js';
import {
  duelSetup,
  duelLabel,
  duelStartTick,
  equalGuns,
  gunClass,
  killGroups,
  recordedReaction,
  standingSmokes,
  tickTrack,
  TYPICAL_PACE
} from './duelRounds.js';

// ---- a hand-made round ---------------------------------------------------------
// Team 1 (T): A at the bottom of the map walking up. Team 2 (CT): B, C, D up top.
// A kills B, C and D one after another with an AK; the CTs hold M4s.

const RATE = 64;
const FIRST = 1000;
const TICKS = 64 * 30;
const WEAPONS = ['none', 'ak47', 'm4a1_silencer', 'awp', 'glock', 'hegrenade'];
const players = [
  { id: 'A', name: 'alpha', team: 1, slot: 0 },
  { id: 'B', name: 'bravo', team: 2, slot: 1 },
  { id: 'C', name: 'charlie', team: 2, slot: 2 },
  { id: 'D', name: 'delta', team: 2, slot: 3 },
  { id: 'E', name: 'echo', team: 1, slot: 4 }
];

function makeRound({ kills, damage = [], grenades = [], shots = [], blind = null, victimGun = 2 }) {
  const buf = new ArrayBuffer(totalBytes(TICKS));
  const view = new DataView(buf);
  writeHeader(view, { tickCount: TICKS, firstTick: FIRST, stride: 1, tickRate: RATE, playerCount: 5 });
  const deathOf = (id) => kills.find((k) => k.victim === id)?.tick ?? Infinity;
  for (let row = 0; row < TICKS; row++) {
    const tick = FIRST + row;
    // A walks north from y=0 at 100 u/s.
    const ay = Math.min(1500, (row / RATE) * 100);
    const rows = {
      A: { x: 0, y: ay, z: 0, yaw: 90, weapon: 1, side: 'T' },
      B: { x: -200, y: 2000, z: 0, yaw: -90, weapon: victimGun, side: 'CT' },
      C: { x: 0, y: 2100, z: 0, yaw: -90, weapon: 2, side: 'CT' },
      D: { x: 200, y: 2000, z: 0, yaw: -90, weapon: 2, side: 'CT' },
      E: { x: 3000, y: 0, z: 0, yaw: 0, weapon: 1, side: 'T' }
    };
    for (const p of players) {
      const r = rows[p.id];
      const alive = tick < deathOf(p.id);
      const flash = blind && blind.id === p.id && tick >= blind.from && tick <= blind.to ? 1 : 0;
      writeRecord(view, row, p.slot, { ...r, health: alive ? 100 : 0, flags: alive ? FLAG_ALIVE : 0, flash });
    }
  }
  const meta = {
    id: 'round-test',
    map: 'DD2',
    round: 7,
    tickRate: RATE,
    team1: { name: 'Team A' },
    team2: { name: 'Team B' },
    team1Side: 'T',
    team2Side: 'CT',
    freezeEndTick: FIRST,
    players,
    weapons: WEAPONS,
    events: { kills, damage, grenades, shots }
  };
  return { meta, ticks: { header: readHeader(view), view } };
}

const kill = (tick, attacker, victim, extra = {}) => ({
  tick,
  attacker,
  victim,
  weapon: 'ak47',
  headshot: true,
  throughSmoke: false,
  penetrated: false,
  attackerBlind: false,
  ...extra
});

// Sight: they see each other once A is past y = 1000 (a wall below that).
const sight = (a, b) => Math.min(a.y, b.y) > 1000;

// ---- guns ---------------------------------------------------------------------
assert.equal(gunClass('weapon_ak47'), 'rifle');
assert.equal(equalGuns('ak47', 'm4a1_silencer'), true);
assert.equal(equalGuns('awp', 'ak47'), false);
assert.equal(equalGuns('glock', 'glock'), false, 'pistols are not a duel gun');

// ---- groups --------------------------------------------------------------------
const K1 = FIRST + 64 * 14; // A is at y = 1400
const K2 = K1 + 64 * 3;
const K3 = K2 + 64 * 2;
const three = [kill(K1, 'A', 'B'), kill(K2, 'A', 'C'), kill(K3, 'A', 'D')];
{
  const { meta } = makeRound({ kills: three });
  assert.equal(killGroups(meta, 1).length, 3, 'each kill is a 1v1');
  assert.equal(killGroups(meta, 2).length, 2, 'two consecutive pairs');
  const g3 = killGroups(meta, 3);
  assert.equal(g3.length, 1);
  assert.deepEqual(g3[0].victims, ['B', 'C', 'D']);
}

// A grenade in either of them, or someone else's bullets, is not a clean duel.
{
  const he = { tick: K1 - 64, attacker: 'C', victim: 'A', hp: 20, weapon: 'hegrenade' };
  const { meta } = makeRound({ kills: three, damage: [he] });
  assert.equal(killGroups(meta, 3).length, 0, 'HE damage on the killer');
  const third = { tick: K1 - 10, attacker: 'E', victim: 'B', hp: 30, weapon: 'ak47' };
  const m2 = makeRound({ kills: [kill(K1, 'A', 'B')], damage: [third] }).meta;
  assert.equal(killGroups(m2, 1).length, 0, 'a teammate shot the victim too');
  const own = { tick: K1 - 10, attacker: 'B', victim: 'A', hp: 27, weapon: 'm4a1_silencer' };
  const m3 = makeRound({ kills: [kill(K1, 'A', 'B')], damage: [own] }).meta;
  assert.equal(killGroups(m3, 1).length, 1, 'trading shots with each other is the duel');
}

// Through smoke, a wallbang or a blind killer are out; kills too far apart are not a 1v3.
{
  const m = makeRound({ kills: [kill(K1, 'A', 'B', { throughSmoke: true })] }).meta;
  assert.equal(killGroups(m, 1).length, 0);
  const far = [kill(K1, 'A', 'B'), kill(K1 + 64 * 20, 'A', 'C')];
  assert.equal(killGroups(makeRound({ kills: far }).meta, 2).length, 0);
  // In quick succession: every kill within KILL_GAP of the one before, not
  // just the whole lot inside a window. A triple gets a little longer.
  const slow = [kill(K1, 'A', 'B'), kill(K1 + 64 * 2, 'A', 'C'), kill(K1 + 64 * 7, 'A', 'D')];
  assert.equal(killGroups(makeRound({ kills: slow }).meta, 3).length, 0, 'five seconds to the third is a hunt');
  assert.equal(killGroups(makeRound({ kills: slow }).meta, 2).length, 1, 'the first two are a double');
  const steady = [kill(K1, 'A', 'B'), kill(K1 + 64 * 4, 'A', 'C'), kill(K1 + 64 * 8, 'A', 'D')];
  assert.equal(killGroups(makeRound({ kills: steady }).meta, 3).length, 1, 'four seconds apart is still a triple');
  assert.equal(killGroups(makeRound({ kills: steady }).meta, 2).length, 0, 'but not a double');
}

// ---- the pace each of them had --------------------------------------------------
// They come into each other's sight when A passes y = 1000: row 641.
{
  const SIGHT = FIRST + 641;
  const shot = (row, player, weapon = 'ak47') => ({ tick: FIRST + row, player, weapon });
  const shots = [
    shot(600, 'A'), // before sight: a pre-fire into the wall times nothing
    shot(660, 'A'), // A answers B 19 ticks after sight
    shot(700, 'B', 'm4a1_silencer'), // B is slow
    shot(641 + 64 * 2, 'D', 'm4a1_silencer') // D two seconds later: holding, not a reaction
  ];
  const { meta, ticks } = makeRound({ kills: three, shots });
  const track = tickTrack(meta, ticks);
  const [g] = killGroups(meta, 3);
  const start = duelStartTick(g, track, meta, sight);
  const a = recordedReaction(meta, track, sight, 'A', 'B', start, K1);
  assert.ok(Math.abs(a.ttfs - (660 - 641) / RATE) < 1e-9, `A: from sight to the shot (${a.ttfs})`);
  // A faces north; B is 200 to the left and 1000 ahead: about 11 degrees.
  assert.ok(a.angle > 10 && a.angle < 12.5, `A had to turn ${a.angle.toFixed(1)} deg`);
  assert.ok(Math.abs(recordedReaction(meta, track, sight, 'B', 'A', start, K1).ttfs - (700 - 641) / RATE) < 1e-9);
  assert.equal(recordedReaction(meta, track, sight, 'C', 'A', start, K2), null, 'C never fired');
  assert.equal(recordedReaction(meta, track, sight, 'D', 'A', start, K3), null, 'two seconds is not a reaction');
  assert.equal(recordedReaction(meta, track, null, 'A', 'B', start, K1), null, 'no sight test, no pace');
  assert.ok(SIGHT > start);

  const setup = duelSetup(g, { meta, track, sight });
  const [pb, pc, pd] = setup.bots.map((b) => b.pace);
  assert.equal(pb.own, true, 'B plays at its own pace');
  assert.ok(Math.abs(pb.ttfs - (700 - 641) / RATE) < 1e-9);
  // C and D never answered: the fight's pace, the mean of A's and B's.
  assert.equal(pc.own, false);
  assert.ok(Math.abs(pc.ttfs - ((660 - 641) / RATE + (700 - 641) / RATE) / 2) < 1e-9, `fight pace ${pc.ttfs}`);
  assert.deepEqual(pd, pc);
  // Swapped, the bot is A, at A's pace.
  const one = killGroups(meta, 1).find((x) => x.victims[0] === 'B');
  const swapped = duelSetup(one, { meta, track, sight, swap: true });
  assert.equal(swapped.bots[0].id, 'A');
  assert.equal(swapped.bots[0].pace.own, true);
  assert.ok(Math.abs(swapped.bots[0].pace.ttfs - (660 - 641) / RATE) < 1e-9);
  // Nobody fired: the library's typical pace.
  const quiet = makeRound({ kills: three });
  const qs = duelSetup(killGroups(quiet.meta, 3)[0], { meta: quiet.meta, track: tickTrack(quiet.meta, quiet.ticks), sight });
  assert.ok(qs.bots.every((b) => b.pace.typical && b.pace.ttfs === TYPICAL_PACE.ttfs && b.pace.angle === TYPICAL_PACE.angle));
}

// ---- the setup -------------------------------------------------------------------
{
  const { meta, ticks } = makeRound({ kills: three });
  const track = tickTrack(meta, ticks);
  const [g] = killGroups(meta, 3);
  // The last tick nobody could see anyone is where A crossed y = 1000 (row 640).
  const start = duelStartTick(g, track, meta, sight);
  assert.ok(start <= FIRST + 640 && start >= FIRST + 640 - 64, `start ${start} is a beat before contact`);
  const setup = duelSetup(g, { meta, track, sight, file: 'f1' });
  assert.ok(setup, 'a clean 1v3');
  assert.equal(setup.you.id, 'A');
  assert.equal(setup.you.weapon, 'ak47');
  assert.equal(setup.you.side, 'T');
  assert.deepEqual(
    setup.bots.map((b) => [b.id, b.weapon, b.side]),
    [
      ['B', 'm4a1_silencer', 'CT'],
      ['C', 'm4a1_silencer', 'CT'],
      ['D', 'm4a1_silencer', 'CT']
    ]
  );
  assert.ok(Math.abs(setup.you.y - ((start - FIRST) / RATE) * 100) < 1, 'you stand where A stood');
  assert.ok(setup.bots[0].route.length > 4, 'the bot replays its own movement');
  assert.ok(setup.bots[0].push.length > 2, 'and has a way to where you started');
  assert.equal(duelLabel(setup), 'Team A vs Team B, round 7');
  assert.deepEqual(setup.victims, ['bravo', 'charlie', 'delta']);
}

// Unequal guns, a flash, or a burning molotov near them throw it out at the tick stage.
{
  const awpVictim = makeRound({ kills: [kill(K1, 'A', 'B')], victimGun: 3 });
  const g = killGroups(awpVictim.meta, 1)[0];
  assert.equal(duelSetup(g, { meta: awpVictim.meta, track: tickTrack(awpVictim.meta, awpVictim.ticks), sight }), null);

  const flashed = makeRound({ kills: [kill(K1, 'A', 'B')], blind: { id: 'B', from: K1 - 30, to: K1 - 10 } });
  const gf = killGroups(flashed.meta, 1)[0];
  assert.equal(duelSetup(gf, { meta: flashed.meta, track: tickTrack(flashed.meta, flashed.ticks), sight }), null);

  const molly = { type: 'molotov', player: 'B', throwTick: K1 - 200, detonateTick: K1 - 150, at: { x: -100, y: 1900, z: 0 } };
  const fire = makeRound({ kills: [kill(K1, 'A', 'B')], grenades: [molly] });
  const gm = killGroups(fire.meta, 1)[0];
  assert.equal(duelSetup(gm, { meta: fire.meta, track: tickTrack(fire.meta, fire.ticks), sight }), null);
}

// 1v1 from the other side: you are the victim, the bot is the killer.
{
  const { meta, ticks } = makeRound({ kills: [kill(K1, 'A', 'B')] });
  const g = killGroups(meta, 1)[0];
  const s = duelSetup(g, { meta, track: tickTrack(meta, ticks), sight, swap: true });
  assert.equal(s.you.id, 'B');
  assert.equal(s.you.weapon, 'm4a1_silencer');
  assert.equal(s.bots[0].id, 'A');
  assert.equal(s.bots[0].weapon, 'ak47');
}

// ---- smokes ---------------------------------------------------------------------
{
  const meta = {
    tickRate: RATE,
    team1Side: 'T',
    team2Side: 'CT',
    players,
    events: {
      grenades: [
        { type: 'smokegrenade', player: 'B', detonateTick: 5000, at: { x: 0, y: 1000, z: 0 } }, // between them
        { type: 'smokegrenade', player: 'B', detonateTick: 5000, at: { x: 5000, y: 5000, z: 0 } }, // far away
        { type: 'smokegrenade', player: 'A', detonateTick: 5000 - 64 * 25, at: { x: 0, y: 900, z: 0 } }, // gone
        { type: 'smokegrenade', player: 'A', detonateTick: 6000, at: { x: 0, y: 900, z: 0 } } // not yet
      ]
    }
  };
  const smokes = standingSmokes(meta, 5000 + 64 * 5, { x: 0, y: 0, z: 0 }, [{ x: 0, y: 2000, z: 0 }]);
  assert.equal(smokes.length, 1);
  assert.equal(smokes[0].side, 'CT');
  assert.ok(Math.abs(smokes[0].age - 5) < 1e-9);
}

console.log('duelRounds.test.js ok');
