// node src/cs3d/duelBot.test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { flatWorld } from '../../shared/sim3d/motion.js';
import { DuelBot, FIRST_SHOT_MIN, anglesTo, angleBetween, keysToward, counterKeys, paceChain, trimRouteHold, wrap180 } from './duelBot.js';
import { bodyCapsules, firstCapsuleHit } from './duelHitboxes.js';
import { DuelBrain, drawQuantile, PRE_KNOWN, PRE_DARK } from './duelBrain.js';
import { testBrainData } from './duelBrain.fixture.js';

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
    wake: opts.wake || 0,
    brain: opts.brain || null
  });
}

/** The test brain table, and a profile that is everyone's middle in it. */
const FIX = testBrainData();
const MIDDLE = [1, 1, 0.3, 0.3, 0.3, 0.15, 0.25, 1, 1, 50];
const at = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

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
    const speed = b.speed;
    const ev = b.tick({ target: t, clear: open });
    if (ev.some((e) => e.type === 'shot')) first = { time: b.time, speed, ev: ev.find((e) => e.type === 'shot') };
  }
  assert.ok(first, 'it shoots');
  assert.ok(first.time >= FIRST_SHOT_MIN, `not before a human reaction (${first.time.toFixed(3)} s)`);
  // No faster than its brain said it shoots at (half a tick of braking over it).
  assert.ok(first.speed <= 215 * b.mind.moveCap + 17, `slowed to its shooting speed (${first.speed.toFixed(0)} u/s, cap ${(215 * b.mind.moveCap).toFixed(0)})`);
  const dir = first.ev.dirs[0];
  const shot = { yaw: (Math.atan2(dir.y, dir.x) * 180) / Math.PI, pitch: (-Math.atan2(dir.z, Math.hypot(dir.x, dir.y)) * 180) / Math.PI };
  // At the head or the top of the chest, and not exactly: within a body's width.
  const want = anglesTo(b.eye, { x: t.head.x, y: t.head.y, z: (t.head.z + t.chest.z) / 2 });
  assert.ok(angleBetween(shot, want) < 1.5, `first shot near you (${angleBetween(shot, want).toFixed(2)} deg)`);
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

// ---- far away it taps: mostly short bursts with a reset between them -------------------------
// People still spray now and then at range (about one burst in five runs to four or more in
// the library), so this checks the mix, not that it never sprays.
{
  const runsAt = (dist, seeds) => {
    const runs = [];
    const firsts = [];
    for (const seed of seeds) {
      const b = bot({ seed, start: { yaw: 15, pitch: 4 } });
      const t = target(dist, 0);
      const times = [];
      for (let i = 0; i < 64 * 4; i++) {
        if (b.tick({ target: t, clear: open }).some((e) => e.type === 'shot')) times.push(b.time);
      }
      if (times.length) firsts.push(times[0]);
      let run = times.length ? 1 : 0;
      for (let i = 1; i < times.length; i++) {
        if (times[i] - times[i - 1] < 0.15) run++;
        else {
          runs.push(run);
          run = 1;
        }
      }
      if (run) runs.push(run);
    }
    return { runs, firsts };
  };
  const seeds = [2, 4, 6, 8, 10, 12, 14, 16];
  const far = runsAt(1600, seeds);
  const near = runsAt(400, seeds);
  const short = far.runs.filter((n) => n <= 2).length / far.runs.length;
  const mean = (a) => a.reduce((n, v) => n + v, 0) / a.length;
  assert.ok(far.runs.length >= seeds.length * 2, `taps more than once (${far.runs.length} bursts)`);
  assert.ok(short >= 0.6, `mostly one or two at 1600 u (${(short * 100).toFixed(0)}%)`);
  assert.ok(mean(near.runs) > mean(far.runs), `longer bursts up close (${mean(near.runs).toFixed(1)} against ${mean(far.runs).toFixed(1)})`);
  // A 15 degree flick takes a person's time: the library's 8-20 degree row runs 0.19 s at
  // its fastest twentieth to 0.84 s at its slowest.
  const firsts = [...far.firsts, ...near.firsts].sort((a, b) => a - b);
  for (const t of firsts) assert.ok(t > 0.1 && t < 1.6, `first shot in a person's range (${t.toFixed(3)} s)`);
  const mid = firsts[firsts.length >> 1];
  assert.ok(mid > 0.25 && mid < 0.6, `a person's middle (${mid.toFixed(3)} s)`);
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

// ---- a route that ends holding an angle is cut to a beat ---------------------------------------
{
  const pt = (t, x) => ({ t, x, y: 0, z: 0, yaw: 0, pitch: 0, duck: false, walk: false, air: false });
  const walkThenHold = [pt(0, 0), pt(0.5, 100), pt(1, 200), pt(2, 205), pt(4, 203), pt(6, 204)];
  const cut = trimRouteHold(walkThenHold);
  assert.ok(cut[cut.length - 1].t <= 1.25 + 1e-9, `held 5 s, kept a beat (${cut[cut.length - 1].t})`);
  assert.equal(cut[2].x, 200, 'the walk there is kept');
  const moving = [pt(0, 0), pt(1, 100), pt(2, 200)];
  assert.equal(trimRouteHold(moving), moving, 'a route that keeps moving is untouched');
  assert.deepEqual(trimRouteHold([]), []);
}

// The corner again: a wall along x = 100 up to y = 40, you at (1000, 300).
const cornerClear = (a, b) => {
  if ((a.x - 100) * (b.x - 100) > 0 || a.x === b.x) return true;
  const k = (100 - a.x) / (b.x - a.x);
  return a.y + (b.y - a.y) * k >= 40;
};

// ---- its pro held the corner; the bot peeks it instead ------------------------------------------
for (const seed of [5, 8, 13]) {
  const still = [];
  for (let i = 0; i <= 48; i++) still.push({ t: i * 0.125, x: 0, y: 0, z: 0, yaw: 20, pitch: 0, duck: false, walk: false, air: false });
  // As duelMode makes it: it knows roughly where you started, and has heard nothing.
  const b = bot({ seed, route: still, known: { x: 980, y: 320, z: 0 } });
  const t = target(1000, 300);
  let peekedAt = null;
  for (let i = 0; i < 64 * 4 && peekedAt == null; i++) {
    b.tick({ target: t, clear: cornerClear });
    if (b.sim.pos.y > 12 || b.mind.visible) peekedAt = b.time;
  }
  assert.ok(peekedAt != null, `peeks the corner its pro only held (seed ${seed})`);
  assert.ok(peekedAt < 2.5, `within a couple of seconds, not after the pro's 6 s hold (${peekedAt.toFixed(2)} s, seed ${seed})`);
}

// ---- a swing that finds nobody moves it on --------------------------------------------------------
{
  // It thinks you are at (900, 0), in plain view; you are really far off and hidden.
  const b = bot({ seed: 21, known: { x: 900, y: 0, z: 0 }, push: [{ x: 900, y: 0, z: 0 }, { x: 1600, y: 0, z: 0 }] });
  b.mind.alerted = true;
  const t = target(0, 4000);
  const hiddenFromYou = (a, p) => Math.hypot(p.x - t.pos.x, p.y - t.pos.y) > 200;
  for (let i = 0; i < 64 * 3; i++) b.tick({ target: t, clear: hiddenFromYou });
  assert.ok(b.sim.pos.x > 250, `goes to look instead of standing (${b.sim.pos.x.toFixed(0)})`);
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

/** Where a bot's bullet lands on someone standing at the target, facing the bot. */
function landsOn(t, shot) {
  const d = shot.dirs[0];
  const to = { x: shot.src.x + d.x * 8192, y: shot.src.y + d.y * 8192, z: shot.src.z + d.z * 8192 };
  return firstCapsuleHit(bodyCapsules(t.pos, 0, 180), shot.src, to)?.group || null;
}

// ---- it aims like a person: you walk into its crosshair, and it still misses some ----------------
{
  let heads = 0;
  let hits = 0;
  const times = [];
  const RUNS = 200;
  for (let seed = 1; seed <= RUNS; seed++) {
    const b = bot({ seed, start: { yaw: seed % 2 ? 2 : -2, pitch: 1 } });
    const t = target(900, 0);
    for (let i = 0; i < 64 * 3; i++) {
      const shot = b.tick({ target: t, clear: open }).find((e) => e.type === 'shot');
      if (!shot) continue;
      const where = landsOn(t, shot);
      if (where) hits++;
      if (where === 'head') heads++;
      times.push(b.time);
      break;
    }
  }
  times.sort((a, b) => a - b);
  assert.equal(times.length, RUNS, 'it always shoots');
  // The library under 3 degrees: 0.31 s in the middle, 0.22 s at the fastest
  // tenth. Its first bullets hit 29% of the time and the head 4% (targets
  // that move and half hide); you standing in the open get a few more.
  const mid = times[RUNS / 2];
  assert.ok(mid > 0.28 && mid < 0.45, `pre-aimed, the first bullet comes in a person's time (${mid.toFixed(3)} s)`);
  assert.ok(times[0] >= FIRST_SHOT_MIN, `never faster than the library's quickest (${times[0].toFixed(3)} s)`);
  assert.ok(heads / RUNS > 0.02 && heads / RUNS < 0.2, `a first-bullet headshot now and then, not a one tap every time (${heads}/${RUNS})`);
  assert.ok(hits / RUNS > 0.18 && hits / RUNS < 0.5, `the first bullet lands about as often as people's (${hits}/${RUNS})`);
}

// ---- a long flick lands wider than a short one, and takes longer ---------------------------------
{
  const run = (flick) => {
    let hits = 0;
    let time = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const b = bot({ seed, start: { yaw: seed % 2 ? flick : -flick, pitch: 1 } });
      const t = target(700, 0);
      for (let i = 0; i < 64 * 3; i++) {
        const shot = b.tick({ target: t, clear: open }).find((e) => e.type === 'shot');
        if (!shot) continue;
        if (landsOn(t, shot)) hits++;
        time += b.time;
        break;
      }
    }
    return { hits, time: time / 150 };
  };
  const near = run(2);
  const far = run(40);
  assert.ok(far.hits < near.hits, `a 40 degree flick lands less often than a 2 degree one (${far.hits} against ${near.hits} of 150)`);
  assert.ok(far.time > near.time + 0.15, `and takes longer (${far.time.toFixed(2)} s against ${near.time.toFixed(2)} s)`);
}

// ---- the hand speeds up into a flick and slows out of it: no snap ---------------------------------
{
  const b = bot({ seed: 4, start: { yaw: 30, pitch: 0 } });
  const t = target(900, 0);
  const steps = [];
  let last = b.aim.yaw;
  // How close the hand gets to you over two seconds (a first bullet can be
  // a real miss of the library's, corrected after).
  let closest = Infinity;
  for (let i = 0; i < 128; i++) {
    b.tick({ target: t, clear: open });
    if (i < 64) steps.push(Math.abs(wrap180(b.aim.yaw - last)));
    last = b.aim.yaw;
    closest = Math.min(closest, Math.abs(wrap180(b.aim.yaw - anglesTo(b.eye, t.chest).yaw)));
  }
  const first = steps.findIndex((s) => s > 1e-3);
  const top = Math.max(...steps);
  assert.ok(first >= 10, `still for the reaction (${first} ticks)`);
  assert.ok(steps[first] < top * 0.5, `starts slower than it peaks (${steps[first].toFixed(2)} then ${top.toFixed(2)} deg a tick)`);
  assert.ok(top < 30 * 0.2, `never most of the way in one tick (${top.toFixed(2)} deg)`);
  // From where it stands then: an ADAD fight has it a step or two to the side.
  assert.ok(closest < 1.5, `and gets there (${closest.toFixed(2)} deg at the closest)`);
}

// ---- before its round is live it sees nothing -----------------------------------------------------
{
  const b = bot({ seed: 6, wake: 0.6 });
  const t = target(800, 0);
  let seenAt = null;
  let shotAt = null;
  for (let i = 0; i < 64 * 3 && shotAt == null; i++) {
    const ev = b.tick({ target: t, clear: open });
    if (seenAt == null && b.mind.visible) seenAt = b.time;
    if (ev.some((e) => e.type === 'shot')) shotAt = b.time;
  }
  assert.ok(seenAt >= 0.6, `you in plain view during the freeze: not seen until it ends (${seenAt})`);
  assert.ok(shotAt >= 0.6 + 0.2, `and the reaction starts then, not before (${shotAt.toFixed(3)} s)`);
}

// ---- the corner, its four ways (the real table) ------------------------------------------------------
{
  const seen = { wide: 0, tight: 0, jiggle: 0, shoulder: 0 };
  const past = { wide: [], tight: [] };
  let jigShots = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const b = bot({ seed, known: { x: 980, y: 320, z: 0 } });
    b.mind.alerted = true;
    const t = target(1000, 300);
    let style = null;
    let shotFrom = null;
    let burst = 0;
    let lastShot = -9;
    let backIn = false;
    let maxY = 0;
    let jigFrom = null;
    for (let i = 0; i < 64 * 5; i++) {
      const ev = b.tick({ target: t, clear: cornerClear });
      if (!style && b.mind.peek) style = b.mind.peek.style;
      maxY = Math.max(maxY, b.sim.pos.y);
      const pk = b.mind.peek;
      for (const e of ev) {
        if (e.type !== 'shot') continue;
        if (shotFrom == null) shotFrom = b.sim.pos.y;
        // A shot out of a jiggle (the jiggle is still on after it, on its way back in).
        if (jigFrom == null && pk?.style === 'jiggle' && ['out', 'plant', 'back'].includes(pk.step)) jigFrom = b.sim.pos.y;
        if (shotFrom != null && !backIn) burst = b.time - lastShot < 0.3 || burst === 0 ? burst + 1 : burst;
        lastShot = b.time;
      }
      if (jigFrom != null && b.sim.pos.y < 12 && !b.mind.visible) backIn = true;
    }
    assert.ok(style, `takes the corner (seed ${seed})`);
    assert.ok(shotFrom != null, `and shoots at you from it (${style}, seed ${seed})`);
    seen[style]++;
    if (past[style]) past[style].push(maxY);
    if (style === 'jiggle') {
      // Not every jiggle gets its shot off before it goes back (the library's
      // shot from 55% of theirs); the ones that do shoot from the edge.
      if (jigFrom != null) {
        jigShots++;
        assert.ok(jigFrom < 75, `a jiggle shot is taken from the edge (${jigFrom.toFixed(0)}, seed ${seed})`);
        assert.ok(backIn, `and it goes back behind the corner after it (seed ${seed})`);
      }
    }
  }
  assert.ok(jigShots >= seen.jiggle * 0.35, `most jiggles that see you get a shot off (${jigShots} of ${seen.jiggle})`);
  // The library: 72% go straight out (59% of those wide), 26% jiggle or show a shoulder first.
  assert.ok(seen.wide + seen.tight >= 30, `straight out is the usual way (${JSON.stringify(seen)})`);
  assert.ok(seen.wide > seen.tight, `wide more than tight (${JSON.stringify(seen)})`);
  assert.ok(seen.jiggle >= 2 && seen.shoulder >= 2 && seen.tight >= 5, `the others happen too (${JSON.stringify(seen)})`);
  assert.ok(at(past.wide, 0.5) > 55, `a wide swing goes well past the edge (${at(past.wide, 0.5).toFixed(0)})`);
  assert.ok(at(past.wide, 0.5) > at(past.tight, 0.5) + 15, `further than a tight one (${at(past.wide, 0.5).toFixed(0)} against ${at(past.tight, 0.5).toFixed(0)})`);
}

// ---- its pro's pace: the first shot as long after sight as theirs --------------------------------
// A standing bot, you standing 1200 units off at the angle its pro had to
// turn. PACE_CHAIN is measured off this same setup; this holds it there.
{
  const firstShot = (ang, pace, seeds = 60) => {
    const times = [];
    for (let seed = 1; seed <= seeds; seed++) {
      const r = (ang * Math.PI) / 180;
      const b = bot({ seed, wake: 0 });
      b.pace = pace;
      const t = target(Math.cos(r) * 1200, Math.sin(r) * 1200);
      for (let i = 0; i < 64 * 3; i++) {
        if (b.tick({ target: t, clear: open }).some((e) => e.type === 'shot')) {
          // From its first sight of you, as its pro's time was counted.
          times.push(b.time - b.mind.spottedAt);
          break;
        }
      }
    }
    assert.equal(times.length, seeds, 'it always shoots');
    return times.reduce((n, v) => n + v, 0) / times.length;
  };
  for (const [ang, ttfs] of [[0, 0.3], [5, 0.3], [15, 0.45], [30, 0.6], [60, 0.8]]) {
    const got = firstShot(ang, { ttfs, angle: ang });
    assert.ok(Math.abs(got - ttfs) <= ttfs * 0.12, `${ang} deg at a ${ttfs} s pace: first shot ${got.toFixed(3)} s`);
  }
  // Faster than its hand would like: the flick speeds up, and the bullet goes on its pro's time
  // with the hand as far as it got (the library's quick first bullets are the wide ones).
  const fast = firstShot(30, { ttfs: 0.25, angle: 30 });
  assert.ok(fast < paceChain(30) + 0.05 && Math.abs(fast - 0.25) <= 0.25 * 0.12, `a fast pro's pace at 30 deg (${fast.toFixed(3)} s)`);
  // A wider turn than its pro had takes longer; a narrower one less.
  const pace = { ttfs: 0.3, angle: 10 };
  const near = firstShot(0, pace);
  const wide = firstShot(45, pace);
  assert.ok(near < 0.3 && wide > 0.36, `the turn still counts (${near.toFixed(3)} / ${wide.toFixed(3)} s)`);
  // Without a pace it answers at the library's pace for the angle (8-20 degrees: 0.38 s in the
  // middle, a long tail behind it).
  const plain = firstShot(15, null, 120);
  assert.ok(plain > 0.33 && plain < 0.55, `unpaced, the library's (${plain.toFixed(3)} s)`);
}

// ---- its brain: WHEN the first bullet goes, as the table has it ------------------------------------
// The test table (duelBrain.fixture.js): straight ahead 0.12 to 0.6 s, 30 degrees off 0.35 to 1.1 s,
// evenly. A bot standing, you standing in the open: from its first sight of you to its first
// bullet is the table's time, at every part of the spread, and a slower player's is slower.
{
  const sightToShot = (ang, profile = MIDDLE, seeds = 160) => {
    const out = [];
    for (let seed = 1; seed <= seeds; seed++) {
      const r = (ang * Math.PI) / 180;
      const b = bot({ seed, brain: { data: FIX, profile } });
      const t = target(Math.cos(r) * 1000, Math.sin(r) * 1000);
      for (let i = 0; i < 64 * 3; i++) {
        if (b.tick({ target: t, clear: open }).some((e) => e.type === 'shot')) {
          out.push(b.time - b.mind.spottedAt);
          break;
        }
      }
    }
    assert.equal(out.length, seeds, 'it always shoots');
    return out;
  };
  for (const [ang, row] of [[0, FIX.reaction.rifle[0]], [30, FIX.reaction.rifle[3]]]) {
    const got = sightToShot(ang);
    for (const p of [0.1, 0.25, 0.5, 0.75, 0.9]) {
      const want = drawQuantile(row, p);
      assert.ok(Math.abs(at(got, p) - want) < 0.06, `${ang} deg, p${p * 100}: ${at(got, p).toFixed(3)} s against the table's ${want.toFixed(3)} s`);
    }
  }
  const slow = sightToShot(0, [1.3, 1, 0.3, 0.3, 0.3, 0.15, 0.25, 1, 1, 50]);
  const want = drawQuantile(FIX.reaction.rifle[0], 0.5) * 1.3;
  assert.ok(Math.abs(at(slow, 0.5) - want) < 0.06, `a slower player: ${at(slow, 0.5).toFixed(3)} s against ${want.toFixed(3)} s`);
}

// ---- HOW: it keeps moving into its first bullet, as far as its player did ----------------------------
// Running its route when you come into view: it does not stop the moment it sees you. It keeps
// going through its reaction, and stops only as far as its brain's speed for that first bullet.
// A player who shot on the move does it often, one who stopped first hardly ever; and the gun
// says so: those bullets land less often.
{
  const route = [];
  for (let i = 0; i <= 40; i++) route.push({ t: i * 0.125, x: 0, y: i * 0.125 * 250, z: 0, yaw: 0, pitch: 0, duck: false, walk: false, air: false });
  const run = (moving, seeds = 150) => {
    const shots = [];
    for (let seed = 1; seed <= seeds; seed++) {
      const b = bot({ seed, route, brain: { data: FIX, profile: [1, 1, moving, 0.3, 0.3, 0.15, 0.25, 1, 1, 50] } });
      const t = target(900, 300);
      let i = 0;
      // Out of view until it is running.
      const clear = () => i >= 40;
      let atSight = null;
      for (; i < 64 * 3; i++) {
        const speed = b.speed;
        const shot = b.tick({ target: t, clear }).find((e) => e.type === 'shot');
        if (atSight == null && b.mind.visible) atSight = speed;
        if (shot) {
          shots.push({ share: speed / 215, cap: b.mind.moveCap, atSight, hit: !!landsOn(t, shot) });
          break;
        }
      }
    }
    assert.equal(shots.length, seeds, 'it always shoots');
    return shots;
  };
  const over = (list) => list.filter((x) => x.share > 0.34).length / list.length;
  const runner = run(0.6);
  const stopper = run(0.08);
  for (const x of [...runner, ...stopper]) {
    assert.ok(x.atSight > 200, 'running when it saw you');
    assert.ok(x.share <= Math.max(0.05, x.cap) + 17 / 215 + 1e-6, `no faster than its brain's speed for it (${x.share.toFixed(2)} against ${x.cap.toFixed(2)}, 0.05 at least)`);
  }
  assert.ok(over(runner) > 0.55, `a player who shot moving: ${(over(runner) * 100).toFixed(0)}% of first bullets over the accurate speed`);
  assert.ok(over(stopper) < 0.25, `one who stopped first: ${(over(stopper) * 100).toFixed(0)}%`);
  // Close to its brain's own pick, not braked down to a stop.
  const near = runner.filter((x) => Math.abs(x.share - x.cap) < 0.12 || x.cap > 1).length / runner.length;
  assert.ok(near > 0.7, `fired at about the speed it picked (${(near * 100).toFixed(0)}%)`);
  const all = [...runner, ...stopper];
  const hitRate = (list) => list.filter((x) => x.hit).length / Math.max(1, list.length);
  const moving = all.filter((x) => x.share > 0.34);
  const still = all.filter((x) => x.share <= 0.2);
  assert.ok(hitRate(moving) < hitRate(still) - 0.1, `moving bullets land less (${hitRate(moving).toFixed(2)} against ${hitRate(still).toFixed(2)} standing)`);
}

// ---- a glimpse: it fires at one about as often as people, mostly after you are gone ----------------------
// The test table: a 0.1-0.2 s glimpse is fired at 30% of the time, half of those after it had
// gone (15% of glimpses). Its bullet goes where you were.
{
  let during = 0;
  let after = 0;
  const RUNS = 300;
  for (let seed = 1; seed <= RUNS; seed++) {
    const b = bot({ seed, brain: { data: FIX, profile: MIDDLE } });
    const t = target(900, 0);
    let i = 0;
    const clear = () => i < 10; // on screen 10 ticks, 0.16 s
    for (; i < 64 * 2; i++) {
      const shot = b.tick({ target: t, clear }).find((e) => e.type === 'shot');
      if (!shot) continue;
      if (b.mind.visible) during++;
      else {
        after++;
        assert.ok(angleBetween(shot.view, anglesTo(b.eye, t.head)) < 3, 'at where you were');
      }
      break;
    }
  }
  assert.ok(Math.abs(after / RUNS - 0.15) < 0.05, `fired after the glimpse had gone: ${after}/${RUNS}`);
  assert.ok(during < after, `mostly after, as people do (${during} while you were there)`);
}

// ---- and its next look at you is quicker and worse ---------------------------------------------------------
// After shooting at a glimpse its next first bullet comes as many times sooner or later as the
// table says, and lands wider: the library's players hit less with it (22% against 25%, and
// 18.5% when that look came within half a second), and the table carries that as a wider bullet.
// Every glimpse is fired at here; the other bot saw the same glimpse and let it go.
{
  const always = { durs: [0.1, 0.2, 0.3], n: [1, 1, 1, 1], fire: [1, 1, 1, 1], after: [1, 1, 1, 1], hit: [0, 0, 0, 0], shoulder: { n: 1, fire: 1 } };
  const never = { ...always, fire: [0, 0, 0, 0], shoulder: { n: 1, fire: 0 } };
  const nextLook = (glimpse, back, seeds = 200) => {
    const out = [];
    for (let seed = 1; seed <= seeds; seed++) {
      const b = bot({ seed, brain: { data: testBrainData({ glimpse }), profile: MIDDLE } });
      const t = target(900, 0);
      let i = 0;
      let again = null;
      // 6 ticks on screen (shorter than any of the table's answers), then gone until `back`.
      const clear = () => i < 6 || (again != null && i >= again);
      let fired = false;
      for (; i < 64 * 3; i++) {
        const shot = b.tick({ target: t, clear }).find((e) => e.type === 'shot');
        if (i === 6 && again == null && !back.afterShot) again = back.at;
        if (!shot) continue;
        if (!b.mind.visible && !fired) {
          fired = true;
          if (back.afterShot) again = i + back.afterShot;
          continue;
        }
        if (!b.mind.visible) continue;
        out.push({ t1: b.time - b.mind.spottedAt, off: angleBetween(shot.view, anglesTo(b.eye, { x: t.head.x, y: t.head.y, z: t.head.z - 5.5 })), fired });
        break;
      }
    }
    return out;
  };
  // Back in view a second and a half on: past the table's half second.
  const shotAt = nextLook(always, { at: 96 }).filter((x) => x.fired);
  const quiet = nextLook(never, { at: 96 });
  assert.ok(shotAt.length > 100 && quiet.length > 150, `enough looks (${shotAt.length}, ${quiet.length})`);
  assert.ok(quiet.every((x) => !x.fired), 'the quiet one never fired at the glimpse');
  const tRatio = at(shotAt.map((x) => x.t1), 0.5) / at(quiet.map((x) => x.t1), 0.5);
  assert.ok(Math.abs(tRatio - FIX.follow.t1Ratio) < 0.12, `its next first bullet x${tRatio.toFixed(2)} the time (table x${FIX.follow.t1Ratio})`);
  const offRatio = at(shotAt.map((x) => x.off), 0.5) / at(quiet.map((x) => x.off), 0.5);
  assert.ok(Math.abs(offRatio - FIX.follow.errHit) < 0.3, `and x${offRatio.toFixed(2)} as wide (table x${FIX.follow.errHit})`);
  // Back in view right after its glimpse shot: wider again.
  const soon = nextLook(always, { afterShot: 2 }).filter((x) => x.fired);
  const soonRatio = at(soon.map((x) => x.off), 0.5) / at(quiet.map((x) => x.off), 0.5);
  assert.ok(Math.abs(soonRatio - FIX.follow.errHitSoon) < 0.4 && soonRatio > offRatio + 0.2, `a quick second look lands wider still (x${soonRatio.toFixed(2)}, table x${FIX.follow.errHitSoon})`);
}

// ---- HOW it takes a corner: the table's mix, more jiggles when you know where it is -----------------------
// The test table, rifle against rifle: 45% show something first (a jiggle or a shoulder), 55% go
// straight out, half of those wide; against an AWP 60% show something first. A middle player
// mixes its own taste in half and half: of the ones that show something, 39% jiggle. You know
// about where it is (it starts where you saw it): PRE_KNOWN times as many show something first.
// You have lost track of it: PRE_DARK times as many, because a jiggle gives it away.
{
  const firstStyles = (weapon, { dark = false, seeds = 240 } = {}) => {
    const seen = { wide: 0, tight: 0, jiggle: 0, shoulder: 0 };
    for (let seed = 1; seed <= seeds; seed++) {
      const b = bot({ seed, known: { x: 980, y: 320, z: 0 }, brain: { data: FIX, profile: MIDDLE } });
      b.mind.alerted = true;
      if (dark) b.mind.revealedAt = -10;
      const t = { ...target(1000, 300), weapon };
      for (let i = 0; i < 64 * 3 && !b.mind.peek; i++) b.tick({ target: t, clear: cornerClear });
      assert.ok(b.mind.peek, `takes the corner (seed ${seed})`);
      assert.equal(b.dark, dark, 'known or not, as set up');
      seen[b.mind.peek.style]++;
    }
    for (const k of Object.keys(seen)) seen[k] /= seeds;
    return seen;
  };
  const mix = (pre) => ({ jiggle: pre * 0.3875, shoulder: pre * 0.6125, wide: (1 - pre) / 2, tight: (1 - pre) / 2 });
  const check = (got, want, what) => {
    for (const k of Object.keys(want)) {
      assert.ok(Math.abs(got[k] - want[k]) < 0.08, `${what} ${k}: ${(got[k] * 100).toFixed(0)}% against ${(want[k] * 100).toFixed(0)}%`);
    }
  };
  const rifle = firstStyles('ak47');
  check(rifle, mix(Math.min(1, 0.45 * PRE_KNOWN)), 'known');
  const dark = firstStyles('ak47', { dark: true });
  check(dark, mix(0.45 * PRE_DARK), 'unseen');
  const shows = (m) => m.jiggle + m.shoulder;
  assert.ok(shows(rifle) > shows(dark) + 0.3, `jiggles and baits when you know, not when you do not (${(shows(rifle) * 100).toFixed(0)}% against ${(shows(dark) * 100).toFixed(0)}%)`);
  const awp = firstStyles('awp');
  assert.ok(shows(awp) > shows(rifle) + 0.07, `more careful against an AWP (${(shows(awp) * 100).toFixed(0)}% against ${(shows(rifle) * 100).toFixed(0)}%)`);
}

// ---- ADAD: a tap, a tap of the strafe key across, the stop, the next tap, the strafe back ---------------
// You stand in the open 1300 units off. An ADAD fight is taps (one bullet or two); between two
// taps it strafes across the line to you, as fast as the table's strafes, mostly the other way
// from the last one; each tap goes when it has stopped again (or near enough).
{
  const RUNS = 120;
  let adadFights = 0;
  let turns = 0;
  let strafes = 0;
  let bigBursts = 0;
  let taps = 0;
  const peaks = [];
  const tapSpeeds = [];
  for (let seed = 1; seed <= RUNS; seed++) {
    const b = bot({ seed, brain: { data: FIX, profile: MIDDLE } });
    const t = target(1300, 0);
    let lastShot = -9;
    let burst = 0;
    let fromY = null;
    let lastDir = 0;
    let peak = 0;
    for (let i = 0; i < 64 * 4; i++) {
      const f0 = b.mind.fight;
      const speed = b.speed;
      const ev = b.tick({ target: t, clear: open });
      const f = b.mind.fight || f0;
      if (!f?.adad) continue;
      peak = Math.max(peak, Math.abs(b.sim.vel.y));
      for (const e of ev) {
        if (e.type !== 'shot') continue;
        if (b.time - lastShot > 0.15) {
          // A new tap: the last one was this long.
          if (burst > 2) bigBursts++;
          if (lastShot > 0) {
            taps++;
            tapSpeeds.push(speed / 215);
            // Which way it went since the last tap, and how hard.
            const moved = b.sim.pos.y - fromY;
            const dir = Math.sign(moved);
            if (Math.abs(moved) > 3) {
              strafes++;
              peaks.push(peak / 215);
              if (lastDir && dir !== lastDir) turns++;
              lastDir = dir;
            }
          }
          fromY = b.sim.pos.y;
          peak = 0;
          burst = 0;
        }
        burst++;
        lastShot = b.time;
      }
    }
    if (b.mind.fight?.adad) adadFights++;
  }
  const want = Math.max(FIX.adad.fight[2], 0.4);
  assert.ok(Math.abs(adadFights / RUNS - want) < 0.12, `ADAD as often as the brain says at 1300 u (${adadFights}/${RUNS}, ${want})`);
  assert.ok(taps > adadFights * 4, `tap after tap (${taps} taps in ${adadFights} fights)`);
  assert.equal(bigBursts, 0, 'an ADAD fight never sprays');
  assert.ok(strafes > taps * 0.9, `a strafe between every two taps (${strafes} of ${taps})`);
  assert.ok(turns / Math.max(1, strafes - adadFights) > 0.7, `mostly the other way from the last (${turns} turns in ${strafes} strafes)`);
  assert.ok(at(peaks, 0.5) > 0.4 && at(peaks, 0.5) < 0.85, `as hard as the table's strafes (${at(peaks, 0.5).toFixed(2)} of run speed)`);
  assert.ok(at(tapSpeeds, 0.75) <= 0.34, `each tap from a stop, or near one (p75 ${at(tapSpeeds, 0.75).toFixed(2)} of run speed)`);
}

// ---- ADAD where it pays: far more than close, and on your head behind cover -----------------------------
{
  const share = (dist, clear, seeds = 160) => {
    let n = 0;
    for (let seed = 1; seed <= seeds; seed++) {
      const b = bot({ seed, brain: { data: FIX, profile: MIDDLE } });
      const t = target(dist, 0);
      for (let i = 0; i < 64 * 2 && !b.mind.fight; i++) b.tick({ target: t, clear });
      if (b.mind.fight?.adad) n++;
    }
    return n / seeds;
  };
  const close = share(300, open);
  const far = share(2000, open);
  // Only your head shows over a box: nothing below 60 units is in sight.
  const box = (a, p) => p.z > 60 || a.z < 60 === false;
  const head = share(700, (a, p) => p.z > 60);
  assert.ok(far > close + 0.3, `far more than close (${far.toFixed(2)} against ${close.toFixed(2)})`);
  assert.ok(head >= 0.5, `a head fight is mostly ADAD (${head.toFixed(2)})`);
  void box;
}

// ---- unseen: you have lost track of it, it knows, and shift-walks ----------------------------------------
// It thinks you are 900 units off in plain view (you are not). Unseen, within earshot of you, it
// walks there, as often as darkWalk; seen a moment ago it runs. Walking, it stays unseen.
{
  const walkShare = (dark, seeds = 160) => {
    let walked = 0;
    let stayedDark = 0;
    for (let seed = 1; seed <= seeds; seed++) {
      const b = bot({ seed, known: { x: 900, y: 0, z: 0 }, push: [{ x: 900, y: 0, z: 0 }, { x: 1600, y: 0, z: 0 }] });
      b.mind.alerted = true;
      // You, 1000 units to the side of where it thinks you are, behind something.
      const t = target(900, 1000);
      const hidden = (a, p) => Math.hypot(p.x - t.pos.x, p.y - t.pos.y) > 200 && Math.hypot(a.x - t.pos.x, a.y - t.pos.y) > 200;
      b.mind.revealedAt = dark ? -10 : 0;
      let w = 0;
      let n = 0;
      for (let i = 0; i < 64 * 2; i++) {
        if (!dark) b.mind.revealedAt = b.time;
        b.tick({ target: t, clear: hidden });
        if (b.input.forward || b.input.side) {
          n++;
          if (b.input.walk) w++;
        }
      }
      if (n && w / n > 0.8) walked++;
      if (b.dark) stayedDark++;
    }
    return { walked: walked / seeds, dark: stayedDark / seeds };
  };
  const dark = walkShare(true);
  const seen = walkShare(false);
  assert.ok(Math.abs(dark.walked - 0.85) < 0.1, `unseen, it shift-walks (${dark.walked.toFixed(2)}, darkWalk 0.85)`);
  assert.ok(seen.walked < 0.25, `seen a moment ago, it runs (${seen.walked.toFixed(2)})`);
  assert.ok(dark.dark > 0.8, `and walking, it stays unheard (${dark.dark.toFixed(2)})`);
}

// ---- unseen, and it hears you coming: it holds the angle you walk into ---------------------------------
{
  const holds = (dark, seeds = 160) => {
    let held = 0;
    for (let seed = 1; seed <= seeds; seed++) {
      const b = bot({ seed, known: { x: 980, y: 320, z: 0 } });
      b.mind.alerted = true;
      b.mind.revealedAt = dark ? -10 : 0;
      // You run about behind the corner, 1050 units off: it hears every step.
      const t = target(1000, 300, { running: true });
      let still = 0;
      let peeked = false;
      for (let i = 0; i < 64 * 1.2; i++) {
        if (!dark) b.mind.revealedAt = b.time;
        b.tick({ target: t, clear: cornerClear });
        if (b.sim.pos.y > 12) peeked = true;
        if (b.speed < 5) still++;
      }
      if (!peeked && still > 64) held++;
    }
    return held / seeds;
  };
  const dark = holds(true);
  const seen = holds(false);
  assert.ok(Math.abs(dark - 0.55) < 0.12, `unseen, it waits for you as often as ambushShare (${dark.toFixed(2)})`);
  assert.ok(seen < 0.1, `seen, it takes the corner to you (${seen.toFixed(2)})`);
}

// ---- seen and lost: off the spot, quietly, out of your sight, before the next peek ---------------------
{
  let moved = 0;
  const RUNS = 40;
  for (let seed = 1; seed <= RUNS; seed++) {
    const b = bot({ seed, known: { x: 980, y: 320, z: 0 } });
    const m = b.mind;
    m.alerted = m.contact = true;
    // It peeked out toward +y a moment ago and you saw it; you are gone now.
    m.lastPeek = { dir: { x: 0, y: 1 }, side: 1 };
    m.lastSeenAt = -1;
    m.shiftPending = true;
    const t = target(1000, 300);
    const knownEye = { x: 980, y: 320, z: 64 };
    const start = { ...b.sim.pos };
    let walking = 0;
    let ticks = 0;
    let sawYou = false;
    for (let i = 0; i < 64; i++) {
      b.tick({ target: t, clear: cornerClear });
      if (!m.shift) break;
      ticks++;
      if (b.input.walk) walking++;
      if (cornerClear(b.eye, knownEye)) sawYou = true;
    }
    assert.ok(ticks > 10, `it moves off (seed ${seed}, ${ticks} ticks)`);
    assert.equal(walking, ticks, 'at a walk');
    assert.ok(!sawYou, 'staying out of your sight');
    const d = Math.hypot(b.sim.pos.x - start.x, b.sim.pos.y - start.y);
    assert.ok(b.sim.pos.y < start.y - 5, `back from the corner it showed at (${b.sim.pos.y.toFixed(0)})`);
    if (d > 20) moved++;
  }
  assert.ok(moved > RUNS * 0.8, `a few steps (${moved}/${RUNS} over 20 units)`);
}

// ---- baits: a shoulder is mostly out just far enough to be seen, and back without a shot -----------------
{
  let shoulders = 0;
  let baits = 0;
  for (let seed = 1; seed <= 400 && shoulders < 120; seed++) {
    const b = bot({ seed, known: { x: 980, y: 320, z: 0 }, brain: { data: FIX, profile: MIDDLE } });
    b.mind.alerted = true;
    const t = target(1000, 300);
    for (let i = 0; i < 64 * 3; i++) {
      b.tick({ target: t, clear: cornerClear });
      const p = b.mind.peek;
      if (p?.style === 'shoulder' && p.step === 'out' && p.count === 0) {
        shoulders++;
        if (p.bait) baits++;
        break;
      }
    }
  }
  assert.ok(Math.abs(baits / shoulders - 0.7) < 0.12, `first shoulders are baits as often as baitShare (${baits}/${shoulders})`);
}

// ---- what gives it away: a shot, running near you, being seen; a walk does not -----------------------------
{
  const b = bot({ seed: 3 });
  b.mind.revealedAt = -10;
  assert.equal(b.dark, true);
  b._fire();
  assert.equal(b.dark, false, 'a shot is heard');
  const r = bot({ seed: 4 });
  r.mind.revealedAt = -10;
  const t = target(800, 600);
  r.sim.vel.x = 240;
  r.mind.phase = 'push';
  r.push = [{ x: 3000, y: 0, z: 0 }];
  r.tick({ target: t, clear: () => false });
  assert.equal(r.dark, false, 'running within earshot is heard');
  const w = bot({ seed: 5 });
  w.mind.revealedAt = -10;
  w.mind.sneaky = true;
  w.mind.darkWalk = true;
  w.mind.known = { x: 1000, y: 0, z: 0 };
  w.mind.alerted = true;
  // You, 600 units to the side and behind something: in earshot of a run.
  const away = (a, p) => Math.hypot(p.x - 800, p.y - 600) > 200 && Math.hypot(a.x - 800, a.y - 600) > 200;
  let walkedAt = 0;
  for (let i = 0; i < 64; i++) {
    w.tick({ target: target(800, 600), clear: away });
    walkedAt = Math.max(walkedAt, w.speed);
  }
  assert.ok(walkedAt > 60 && w.input.walk, `it walks (${walkedAt.toFixed(0)} u/s)`);
  assert.equal(w.dark, true, `walking is not heard (${w.speed.toFixed(0)} u/s)`);
}

console.log('duelBot.test.js ok');
