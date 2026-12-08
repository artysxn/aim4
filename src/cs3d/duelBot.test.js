// node src/cs3d/duelBot.test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { flatWorld } from '../../shared/sim3d/motion.js';
import { DuelBot, anglesTo, angleBetween, keysToward, counterKeys } from './duelBot.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST = path.join(HERE, '../../server/data/cs3d/pack/weapons/manifest.json');
const packRows = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).weapons || {} : {};

// The AK's pack row, as cs3d:weapons writes it (used when the pack is not on disk).
const AK = packRows.ak47 || {
  name: 'ak47', auto: true, cycleTime: [0.1, 0.1], clip: 30, damage: 36, headshot: 4, armorRatio: 1.55,
  penetration: 2, range: 8192, rangeModifier: 0.98, maxSpeed: 215, bullets: 1, spread: 0.0006,
  inaccuracyStand: 0.00641, inaccuracyMove: 0.17506, recoilMagnitude: 30, recoilAngle: 0, recoilSeed: 223,
  recoveryStand: 0.368,
  recoil: { seed: 223, angle: [0, 0], angleVariance: [70, 70], magnitude: [30, 30], magnitudeVariance: [0, 0],
    recoveryTimeStand: 0.368, recoveryTimeCrouch: 0.305257, recoveryTimeStandFinal: 0.506,
    recoveryTimeCrouchFinal: 0.419728, recoveryTransitionStartBullet: 2, recoveryTransitionEndBullet: 5 },
  accuracy: { spread: [0.0006, 0.0006], stand: [0.00641, 0.00641], crouch: [0.00481, 0.00481],
    move: [0.17506, 0.17506], jump: [0.14076, 0.14076], land: [0.000242, 0.000242], ladder: [0.14, 0.14],
    fire: [0.0078, 0.0078], jumpInitial: 0.10094, jumpApex: 0, reload: 0, pitchShift: 0, spreadSeed: 0 },
  zoomLevels: 0, zoomFov: [90, 90], zoomTime: [0, 0, 0], unzoomAfterShot: false, class: 'rifle'
};
const AWP = packRows.awp || null;

function rng(seed = 7) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function target(x, y, { running = false, firedAt = -Infinity } = {}) {
  return {
    alive: true,
    pos: { x, y, z: 0 },
    head: { x, y, z: 66 },
    chest: { x, y, z: 50 },
    pelvis: { x, y, z: 36 },
    vel: { x: 0, y: 0, z: 0 },
    running,
    firedAt
  };
}

function bot(opts = {}) {
  return new DuelBot({
    id: 1,
    name: 'b',
    side: 'CT',
    weapon: opts.weapon || 'ak47',
    stats: opts.stats || AK,
    start: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, duck: 0, ...(opts.start || {}) },
    route: opts.route || [],
    push: opts.push || [],
    known: opts.known || null,
    world: flatWorld(0),
    rand: rng(opts.seed || 3),
    wake: 0
  });
}

const open = () => true;

// ---- keys ------------------------------------------------------------------------
assert.deepEqual(keysToward({ x: 1, y: 0 }, 0), { forward: 1, side: 0 });
assert.deepEqual(keysToward({ x: 0, y: -1 }, 0), { forward: 0, side: 1 }, 'facing +x, right is -y (D)');
assert.deepEqual(counterKeys({ x: 0, y: -200, z: 0 }, 0), { forward: 0, side: -1 }, 'sliding right: press A');

// ---- the first shot waits for the reaction and for the stop -------------------------
{
  const b = bot();
  b.sim.vel.y = -215; // strafing right at full speed, facing the target
  const t = target(1200, 0);
  let first = null;
  for (let i = 0; i < 64 * 2 && !first; i++) {
    const ev = b.tick({ target: t, clear: open });
    if (ev.some((e) => e.type === 'shot')) first = { time: b.time, speed: b.speed, ev: ev.find((e) => e.type === 'shot') };
  }
  assert.ok(first, 'it shoots');
  assert.ok(first.time >= 0.13, `not before a human reaction (${first.time.toFixed(3)} s)`);
  assert.ok(first.speed <= 215 * 0.34, `counter-strafed first (${first.speed.toFixed(0)} u/s)`);
  const dir = first.ev.dirs[0];
  const shot = { yaw: (Math.atan2(dir.y, dir.x) * 180) / Math.PI, pitch: (-Math.atan2(dir.z, Math.hypot(dir.x, dir.y)) * 180) / Math.PI };
  const want = anglesTo(b.eye, t.head);
  assert.ok(angleBetween(shot, want) < 1.2, `first shot near the head (${angleBetween(shot, want).toFixed(2)} deg)`);
}

// ---- ADAD between bursts, many shots --------------------------------------------------
{
  const b = bot({ seed: 11 });
  const t = target(900, 0);
  let flips = 0;
  let lastSign = 0;
  let shots = 0;
  for (let i = 0; i < 64 * 5; i++) {
    const ev = b.tick({ target: t, clear: open });
    shots += ev.filter((e) => e.type === 'shot').length;
    const vy = b.sim.vel.y;
    if (Math.abs(vy) > 60) {
      const s = Math.sign(vy);
      if (lastSign && s !== lastSign) flips++;
      lastSign = s;
    }
  }
  assert.ok(shots >= 6, `keeps shooting (${shots})`);
  assert.ok(flips >= 2, `strafes both ways between bursts (${flips} direction changes)`);
}

// ---- far away it taps: short bursts with a reset between them --------------------------------
for (const seed of [2, 4, 6]) {
  const b = bot({ seed, start: { yaw: 15, pitch: 4 } });
  const t = target(1600, 0);
  const times = [];
  for (let i = 0; i < 64 * 4; i++) {
    if (b.tick({ target: t, clear: open }).some((e) => e.type === 'shot')) times.push(b.time);
  }
  let run = 1;
  let longest = times.length ? 1 : 0;
  for (let i = 1; i < times.length; i++) {
    run = times[i] - times[i - 1] < 0.15 ? run + 1 : 1;
    longest = Math.max(longest, run);
  }
  assert.ok(times.length >= 3, `taps more than once (${times.length})`);
  assert.ok(longest <= 2, `no spray at 1600 u (${longest} in a row, seed ${seed})`);
  assert.ok(times[0] < 0.48, `a 15 degree flick fires in time (${times[0].toFixed(3)} s)`);
}

// ---- it hears you run and shoot -----------------------------------------------------------
{
  const b = bot();
  const hidden = () => false;
  b.tick({ target: target(700, 300, { running: true }), clear: hidden });
  assert.equal(b.mind.alerted, true, 'footsteps inside earshot');
  assert.ok(Math.hypot(b.mind.known.x - 700, b.mind.known.y - 300) < 400, 'roughly where you are');
  const far = bot();
  far.tick({ target: target(3000, 0, { running: true }), clear: hidden });
  assert.equal(far.mind.alerted, false, 'too far to hear steps');
  far.tick({ target: target(3000, 0, { firedAt: 0.01 }), clear: hidden });
  assert.equal(far.mind.alerted, true, 'a shot is heard anywhere');
}

// ---- behind a corner it jiggles: out, back, out ---------------------------------------------
{
  // A wall along x = 100 up to y = 40. You stand at (1000, 300): the bot at
  // y = 0 cannot see you, one step to +y it can.
  const crosses = (a, b) => {
    if ((a.x - 100) * (b.x - 100) > 0 || a.x === b.x) return false;
    const k = (100 - a.x) / (b.x - a.x);
    return a.y + (b.y - a.y) * k < 40;
  };
  const clear = (a, b) => !crosses(a, b);
  const b = bot({ seed: 5, known: { x: 1000, y: 300, z: 0 } });
  b.mind.alerted = true;
  b.mind.contact = true;
  const t = target(1000, 300);
  t.alive = true;
  let outs = 0;
  let wasOut = false;
  let maxY = -Infinity;
  for (let i = 0; i < 64 * 6; i++) {
    b.tick({ target: t, clear });
    const out = b.sim.pos.y > 12;
    if (out && !wasOut) outs++;
    wasOut = out;
    maxY = Math.max(maxY, b.sim.pos.y);
  }
  assert.ok(outs >= 1, `peeks out from the corner (${outs})`);
  assert.ok(maxY < 220, `and does not wander off (${maxY.toFixed(0)})`);
  assert.ok(Math.abs(b.sim.pos.x) < 60, 'stays at its corner');
}

// ---- it replays its pro's route on the round's clock ------------------------------------------
{
  const route = [];
  for (let i = 0; i <= 16; i++) route.push({ t: i * 0.125, x: i * 0.125 * 200, y: 0, z: 0, yaw: 0, pitch: 0, duck: false, walk: false, air: false });
  const b = bot({ route });
  const quiet = target(5000, 5000);
  for (let i = 0; i < 64; i++) b.tick({ target: quiet, clear: () => false });
  assert.ok(Math.abs(b.sim.pos.x - 200) < 50, `on the route after 1 s (${b.sim.pos.x.toFixed(0)})`);
}

// ---- the AWP scopes, shoots once, and comes out of the scope for the bolt --------------------
if (AWP) {
  const b = bot({ weapon: 'awp', stats: AWP, seed: 9 });
  const t = target(1500, 0);
  const log = [];
  for (let i = 0; i < 64 * 4; i++) {
    for (const e of b.tick({ target: t, clear: open })) log.push({ ...e, scoped: b.scoped });
  }
  const shots = log.filter((e) => e.type === 'shot');
  assert.ok(shots.length >= 1, 'it fires');
  const firstShot = log.indexOf(shots[0]);
  assert.ok(log.slice(0, firstShot).some((e) => e.type === 'scope' && e.on), 'scoped before the shot');
  assert.equal(shots[0].scoped, false, 'the bolt takes it out of the scope');
  for (let i = 1; i < shots.length; i++) {
    assert.ok(shots[i].pitch !== undefined);
  }
} else {
  console.log('duelBot.test.js: no weapons pack on disk, AWP case skipped');
}

// ---- hurt: tagged, alerted, dead ----------------------------------------------------------------
{
  const b = bot();
  b.hurt({ damage: 30, armor: 5, from: { x: 400, y: 0, z: 0 } });
  assert.equal(b.hp, 70);
  assert.equal(b.sim.velocityModifier, 0.5);
  assert.equal(b.mind.alerted, true);
  b.hurt({ damage: 200 });
  assert.equal(b.alive, false);
}

console.log('duelBot.test.js ok');
