// node src/replays/viewer/demoAimAnalytics.test.js
// The trainer's flick analysis, run on a made-up 64-tick round.
import assert from 'node:assert/strict';
import {
  createDemoAimAnalytics,
  TARGET_BELOW_EYE,
  SNAPSHOT_EVERY,
  SIGHT_STRIDE,
  HEAD_UP,
  HEAD_FWD,
  bodyGrid,
  edgePoint,
  AIM_STRIDE
} from './demoAimAnalytics.js';

const RATE = 64;
const FIRST = 1000;
const LAST = FIRST + 6 * RATE;
const ENEMY = { x: 1000, y: 0, z: 0 };
/** Pitch that puts the crosshair on the target sphere's centre from a standing eye. */
const PITCH = (Math.atan2(TARGET_BELOW_EYE, ENEMY.x) * 180) / Math.PI;

const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/**
 * A round where slot 0 looks `from` degrees off the enemy (slot 5), flicks to
 * `to` degrees off it over `ticks` demo ticks starting at `at`, and holds.
 */
function round({ from, to, at = FIRST + RATE, ticks = 8, shots = [], kills = [], dieAt = Infinity, enemyY = () => 0 }) {
  const yawAt = (tick) => from + (to - from) * smooth((tick - at) / ticks);
  const sample = (slot, tick, out = {}) => {
    if (slot === 0) {
      Object.assign(out, { x: 0, y: 0, z: 0, yaw: yawAt(tick), pitch: PITCH, alive: true, health: 100, side: 'CT', duckAmount: 0 });
    } else {
      const alive = tick < dieAt;
      Object.assign(out, { ...ENEMY, y: enemyY(tick), yaw: 180, pitch: 0, alive, health: alive ? 100 : 0, side: 'T', duckAmount: 0 });
    }
    return out;
  };
  const frame = {
    tickRate: RATE,
    players: [
      { id: 'me', slot: 0 },
      { id: 'them', slot: 5 }
    ],
    events: {
      shots: shots.map((tick) => ({ tick, player: 'me', weapon: 'ak47', yaw: yawAt(tick), pitch: PITCH })),
      kills: kills.map((tick) => ({ tick, attacker: 'me', victim: 'them', weapon: 'ak47' }))
    }
  };
  return { frame, sample, range: { first: FIRST, last: LAST } };
}

const run = (r, opts = {}) => {
  const a = createDemoAimAnalytics({ ...r, slot: 0, ...opts });
  let s = null;
  for (let t = FIRST; t <= LAST; t += 1) s = a.sampleAtDemoTick(t, 1e9) || s;
  return { a, s };
};

// One flick onto the target from 30 degrees: accurate.
{
  const { s } = run(round({ from: 30, to: 0 }));
  assert.deepEqual(s.flicks, { accurate: 1, over: 0, under: 0 }, 'a flick that lands on the body is accurate');
  assert.equal(s.onTarget, true);
  assert.equal(s.motionState === 'tracking' || s.motionState === 'idle', true, `held on target, not ${s.motionState}`);
  assert.ok(s.flickSpeedMsPerDeg > 0 && s.flickAccuracyPct > 90, `speed ${s.flickSpeedMsPerDeg}, closeness ${s.flickAccuracyPct}`);
}

// Past it by five degrees: over. Five short: under.
{
  const over = run(round({ from: 30, to: -5 })).s;
  assert.deepEqual(over.flicks, { accurate: 0, over: 1, under: 0 }, 'five degrees past is an overflick');
  const under = run(round({ from: 30, to: 8 })).s;
  assert.deepEqual(under.flicks, { accurate: 0, over: 0, under: 1 }, 'eight degrees short is an underflick');
  // A yaw that crosses the +-180 seam is still one 35 degree flick.
  const seam = run(round({ from: 30, to: -5 }));
  assert.equal(seam.s.flicks.over, 1);
}

// A shot once on target is a well-timed click; the kill shot resets the count.
{
  const at = FIRST + RATE;
  const { s } = run(round({ from: 30, to: 0, at, shots: [at + 20, at + 21, at + 22], kills: [at + 22], dieAt: at + 23 }));
  assert.equal(s.clicks.accurate, 1, `one burst, one click on target (got ${JSON.stringify(s.clicks)})`);
  assert.equal(s.targetsHit, 1, 'the burst killed');
  assert.equal(s.adjustmentsSinceKill, 0, 'a kill starts the count again');
  assert.equal(s.adjustmentsTotal, 1);
  assert.equal(s.target, null, 'a dead enemy is no target');
}

// The engine times a click against the shot's own ray: an enemy strafing
// into a held crosshair, shot a few ticks before they reach it, is early, and
// shot a few ticks after they left it, late.
{
  const cross = FIRST + 2 * RATE;
  const enemyY = (tick) => (tick - cross) * (250 / RATE);
  const early = run(round({ from: 0, to: 0, shots: [cross - 5], enemyY })).s;
  assert.equal(early.clicks.early, 1, `fired before they arrived (${JSON.stringify(early.clicks)})`);
  const late = run(round({ from: 0, to: 0, shots: [cross + 5], enemyY })).s;
  assert.equal(late.clicks.late, 1, `fired after they left (${JSON.stringify(late.clicks)})`);
  const off = run(round({ from: 30, to: 30, shots: [cross] })).s;
  assert.equal(off.clicks.early + off.clicks.accurate + off.clicks.late, 0, 'a shot nowhere near anyone is not timed');
}

// Seeking back lands on the same numbers as playing to that point.
{
  const r = round({ from: 30, to: -5, at: FIRST + 4 * RATE });
  const { a } = run(r);
  const mid = FIRST + 4 * RATE + 20;
  const back = a.sampleAtDemoTick(mid, 1e9);
  const fresh = createDemoAimAnalytics({ ...r, slot: 0 });
  let s = null;
  for (let t = FIRST; t <= mid; t++) s = fresh.sampleAtDemoTick(t, 1e9) || s;
  assert.deepEqual(back.flicks, s.flicks, 'restored state matches a straight run');
  assert.equal(back.adjustmentsTotal, s.adjustmentsTotal);
  assert.ok(a._snaps.size >= Math.floor((4 * RATE * 2) / SNAPSHOT_EVERY), 'states were saved on the way');
  // ...and back again before the flick: nothing counted yet.
  const early = a.sampleAtDemoTick(FIRST + RATE, 1e9);
  assert.deepEqual(early.flicks, { accurate: 0, over: 0, under: 0 });
  assert.deepEqual(early.flashEvents, [], 'a seek shows no labels');
}

// A wall between them: no target, so nothing to flick at.
{
  const { s } = run(round({ from: 30, to: 0 }), { canSee: () => false });
  assert.equal(s.target, null);
  assert.deepEqual(s.flicks, { accurate: 0, over: 0, under: 0 });
}

// Sight is traced every SIGHT_STRIDE demo ticks, and tick by tick only where
// it changed: the enemy steps out at an odd tick, and the analysis knows from
// exactly that tick, for a fraction of the traces.
{
  const out = FIRST + 2 * RATE + 3;
  let calls = 0;
  const canSee = (from, to, demoTick) => {
    calls++;
    return demoTick >= out;
  };
  const { a } = run(round({ from: 30, to: 30 }), { canSee });
  const ent = a.replay.entities[0];
  const at = (tick) => a.closestAt(a.replay.analysisTickAt(tick));
  assert.equal(at(out - 1), null, 'still behind the wall a tick before');
  assert.equal(at(out)?.ent, ent, 'in sight on the tick they stepped out');
  assert.equal(at(out + 0.5)?.ent, ent, 'and between demo ticks after it');
  const demoTicks = LAST - FIRST + 1;
  assert.ok(calls < demoTicks / SIGHT_STRIDE + 2 * SIGHT_STRIDE, `${calls} traces for ${demoTicks} demo ticks`);
}

// A tight budget catches up over several calls instead of in one.
{
  const a = createDemoAimAnalytics({ ...round({ from: 30, to: 0 }), slot: 0 });
  let calls = 0;
  let s = null;
  while (!s && calls < 10000) {
    s = a.sampleAtDemoTick(LAST, 0);
    calls++;
  }
  assert.ok(calls > 1, 'a zero budget still makes progress, a slice at a time');
  assert.deepEqual(s.flicks, { accurate: 1, over: 0, under: 0 });
}

// The optimal path ends at the head when the head is in sight; with only
// part of the body in sight, at the edge of that part next to the cover;
// with none of it, nowhere. The enemy stands 1000 units down +x facing back
// (yaw 180), so across the line of sight is the scene's z.
{
  const r = round({ from: 0, to: 0 });
  const eyeStand = 64.06;
  const aimWith = (canSee) => {
    const a = createDemoAimAnalytics({ ...r, slot: 0, canSee });
    return a.aimPointAt(FIRST + 10);
  };
  const open = aimWith(() => true);
  assert.equal(open.part, 'head', 'all in sight: the head');
  assert.ok(Math.abs(open.y - (eyeStand + HEAD_UP)) < 0.6, `head height, got ${open.y}`);
  assert.ok(Math.abs(open.x - (ENEMY.x - HEAD_FWD)) < 0.01 && Math.abs(open.z) < 0.01, 'the head centre, a little ahead of the spine');

  // A wall edge 4 units to one side of the middle: the head is behind it, a
  // shoulder and an arm are out. The line ends on the edge, as high as the
  // visible part goes (the shoulder), not at the middle of the chest.
  const EDGE = -4;
  const wall = aimWith((from, to) => to[2] < EDGE);
  assert.equal(wall.part, 'edge', 'the head hidden: the edge');
  assert.ok(wall.z < EDGE && wall.z > EDGE - 1.2, `on the edge, within a unit of it (z ${wall.z})`);
  assert.ok(wall.y > eyeStand - 11 && wall.y < eyeStand, `at shoulder height, the highest that shows (y ${wall.y})`);

  // The other side: the same, mirrored.
  const other = aimWith((from, to) => to[2] > -EDGE);
  assert.ok(other.z > -EDGE && other.z < -EDGE + 1.2, `mirrored edge (z ${other.z})`);

  // Under a ledge only the legs show: the top of them.
  const LEDGE = 30;
  const legs = aimWith((from, to) => to[1] < LEDGE);
  assert.equal(legs.part, 'edge');
  assert.ok(legs.y < LEDGE && legs.y > LEDGE - 1.5, `just under the ledge (y ${legs.y})`);
  assert.ok(Math.abs(legs.z) < 3, 'the middle of the legs');

  // Behind the head of a box, crouched or not, the head alone shows: the head.
  assert.equal(aimWith((from, to) => to[1] > eyeStand).part, 'head');

  // Nothing of them in sight.
  assert.equal(aimWith(() => false), null);

  // The grid's edge pick on its own: of points next to hidden ones, the highest.
  const e = edgePoint(
    [{ lat: -6, h: 30 }, { lat: -6, h: 50 }, { lat: -12, h: 60 }],
    [{ lat: 0, h: 30 }, { lat: 0, h: 50 }, { lat: 0, h: 66 }]
  );
  assert.deepEqual(e.seen, { lat: -6, h: 50 }, 'the highest point next to the cover');
}

// Traced once a demo tick: asking again in the same tick costs nothing.
{
  let calls = 0;
  const a = createDemoAimAnalytics({ ...round({ from: 0, to: 0 }), slot: 0, canSee: (from, to) => (calls++, to[2] < -4) });
  a.aimPointAt(FIRST + 10);
  const once = calls;
  a.aimPointAt(FIRST + 10.5);
  assert.equal(calls, once, 'the same demo tick reuses the trace');
  a.aimPointAt(FIRST + 10 + AIM_STRIDE);
  assert.ok(calls > once, 'a stride on it traces again');
  assert.ok(once <= bodyGrid(64.06).length + 1 + 4, `${once} rays for one body`);
}

console.log('demoAimAnalytics: ok');
