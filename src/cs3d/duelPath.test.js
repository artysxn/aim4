// node src/cs3d/duelPath.test.js
import assert from 'node:assert/strict';
import { PathSearch, findPath, pathStep, PATH_CELL } from './duelPath.js';
import { DuelBot } from './duelBot.js';

/**
 * A floor at z = 0 with boxes on it. A swept hull against axis-aligned boxes,
 * exact enough for a path: the hull is a box, the world is boxes, the sweep
 * is the slab test on their sum.
 */
function boxWorld(boxes, { floor = 0, holes = [] } = {}) {
  const solids = [...boxes];
  return {
    traces: 0,
    traceHull(start, end, hw, height) {
      this.traces++;
      let best = 1;
      let normal = null;
      let startSolid = false;
      const all = [...solids];
      // The floor, except over a hole.
      const overHole = holes.some((h) => start.x > h.minX && start.x < h.maxX && start.y > h.minY && start.y < h.maxY);
      if (!overHole) all.push({ minX: -1e6, maxX: 1e6, minY: -1e6, maxY: 1e6, minZ: floor - 1000, maxZ: floor });
      for (const b of all) {
        const min = [b.minX - hw, b.minY - hw, b.minZ - height];
        const max = [b.maxX + hw, b.maxY + hw, b.maxZ];
        const s = [start.x, start.y, start.z];
        const d = [end.x - start.x, end.y - start.y, end.z - start.z];
        if (s[0] > min[0] && s[0] < max[0] && s[1] > min[1] && s[1] < max[1] && s[2] > min[2] && s[2] < max[2]) {
          startSolid = true;
          best = 0;
          continue;
        }
        // From just before the start: a hull resting on a face and moving into it is a hit at 0.
        let t0 = -1e-9;
        let t1 = 1;
        let axis = -1;
        let ok = true;
        for (let i = 0; i < 3 && ok; i++) {
          if (Math.abs(d[i]) < 1e-9) {
            if (s[i] <= min[i] || s[i] >= max[i]) ok = false;
            continue;
          }
          let a = (min[i] - s[i]) / d[i];
          let c = (max[i] - s[i]) / d[i];
          if (a > c) [a, c] = [c, a];
          if (a > t0) {
            t0 = a;
            axis = i;
          }
          if (c < t1) t1 = c;
          if (t0 > t1) ok = false;
        }
        if (!ok || axis < 0 || t0 >= best) continue;
        best = Math.max(0, t0);
        normal = { x: 0, y: 0, z: 0 };
        normal['xyz'[axis]] = d[axis] > 0 ? -1 : 1;
      }
      return {
        fraction: best,
        endpos: { x: start.x + (end.x - start.x) * best, y: start.y + (end.y - start.y) * best, z: start.z + (end.z - start.z) * best },
        normal,
        startSolid
      };
    }
  };
}

const length = (path) => path.reduce((a, p, i) => (i ? a + Math.hypot(p.x - path[i - 1].x, p.y - path[i - 1].y) : 0), 0);
const through = (path, box) =>
  path.some((p) => p.x > box.minX - 16 && p.x < box.maxX + 16 && p.y > box.minY - 16 && p.y < box.maxY + 16);

// ---- a step ---------------------------------------------------------------------
{
  const kerb = boxWorld([{ minX: 40, maxX: 400, minY: -200, maxY: 200, minZ: 0, maxZ: 12 }]);
  const up = pathStep(kerb, { x: 0, y: 0, z: 0 }, 1, 0, 64);
  assert.ok(up && Math.abs(up.z - 12) < 0.5, 'a kerb is walked up');
  const wall = boxWorld([{ minX: 40, maxX: 60, minY: -200, maxY: 200, minZ: 0, maxZ: 120 }]);
  assert.equal(pathStep(wall, { x: 0, y: 0, z: 0 }, 1, 0, 32), null, 'a wall is not');
  const ledge = boxWorld([{ minX: -400, maxX: 16, minY: -200, maxY: 200, minZ: 0, maxZ: 60 }]);
  const down = pathStep(ledge, { x: 0, y: 0, z: 60 }, 1, 0, 64);
  assert.ok(down && Math.abs(down.z) < 0.5, 'a ledge is stepped off');
  assert.equal(pathStep(ledge, { x: 64, y: 0, z: 0 }, -1, 0, 64), null, 'and not climbed back up');
  const pit = boxWorld([], { holes: [{ minX: 20, maxX: 400, minY: -400, maxY: 400 }] });
  assert.equal(pathStep(pit, { x: 0, y: 0, z: 0 }, 1, 0, 64), null, 'a hole is not walked into');
}

// ---- open ground: more or less straight there ---------------------------------------
{
  const s = findPath(boxWorld([]), { x: 0, y: 0, z: 0 }, { x: 900, y: 300, z: 0 });
  assert.equal(s.state, 'found');
  assert.ok(s.arrived);
  const end = s.path[s.path.length - 1];
  assert.ok(Math.hypot(end.x - 900, end.y - 300) < 1, 'ends at the goal');
  assert.ok(length(s.path) < Math.hypot(900, 300) * 1.15, `no detour on open ground (${length(s.path).toFixed(0)})`);
  assert.ok(s.expanded < 120, `and no wide search (${s.expanded} spots)`);
}

// ---- a wall between: round the end of it ------------------------------------------------
{
  const wall = { minX: 300, maxX: 330, minY: -600, maxY: 200, minZ: 0, maxZ: 200 };
  const w = boxWorld([wall]);
  const s = findPath(w, { x: 0, y: 0, z: 0 }, { x: 700, y: 0, z: 0 });
  assert.equal(s.state, 'found');
  assert.ok(!through(s.path, wall), 'never inside the wall');
  assert.ok(s.path.some((p) => p.y > 200), 'goes round the open end');
  // A stride at a time, then the last step straight to the goal.
  for (let i = 1; i < s.path.length - 1; i++) {
    assert.ok(Math.hypot(s.path[i].x - s.path[i - 1].x, s.path[i].y - s.path[i - 1].y) <= PATH_CELL * 1.5, 'a stride at a time');
  }
  assert.deepEqual(s.path[s.path.length - 1], { x: 700, y: 0, z: 0 }, 'ends on the goal itself');
}

// ---- walled in: the nearest it can get, not nothing --------------------------------------
{
  const pen = [
    { minX: 200, maxX: 220, minY: -2000, maxY: 2000, minZ: 0, maxZ: 200 },
    { minX: -2000, maxX: -1980, minY: -2000, maxY: 2000, minZ: 0, maxZ: 200 },
    { minX: -2000, maxX: 220, minY: 2000, maxY: 2020, minZ: 0, maxZ: 200 },
    { minX: -2000, maxX: 220, minY: -2020, maxY: -2000, minZ: 0, maxZ: 200 }
  ];
  const s = findPath(boxWorld(pen), { x: 0, y: 0, z: 0 }, { x: 600, y: 0, z: 0 }, { maxNodes: 400 });
  assert.equal(s.state, 'partial');
  assert.equal(s.arrived, false);
  const end = s.path[s.path.length - 1];
  assert.ok(end.x > 120 && end.x < 200, `up against the wall nearest you (${end.x})`);
}

// ---- in slices: the same answer as in one go ---------------------------------------------
{
  const wall = { minX: 300, maxX: 330, minY: -600, maxY: 200, minZ: 0, maxZ: 200 };
  const whole = findPath(boxWorld([wall]), { x: 0, y: 0, z: 0 }, { x: 700, y: 0, z: 0 });
  const s = new PathSearch(boxWorld([wall]), { x: 0, y: 0, z: 0 }, { x: 700, y: 0, z: 0 });
  let slices = 0;
  while (s.step(0) === 'searching') slices++;
  assert.ok(slices > 3, `a zero budget still moves on a little each call (${slices} slices)`);
  assert.deepEqual(s.path, whole.path);
}

// ---- a bot walks a found way through a doorway it would catch on if it cut the corner -----
{
  // A wall across the way with a door a body and a bit wide, well off to the side.
  const wall = [
    { minX: 300, maxX: 330, minY: -2000, maxY: 400, minZ: 0, maxZ: 200 },
    { minX: 300, maxX: 330, minY: 440, maxY: 2000, minZ: 0, maxZ: 200 }
  ];
  const world = boxWorld(wall);
  const goal = { x: 700, y: 0, z: 0 };
  const b = new DuelBot({
    id: 1,
    name: 'b',
    side: 'CT',
    weapon: 'ak47',
    stats: { maxSpeed: 215, cycleTime: 0.1, clip: 30 },
    start: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, duck: 0 },
    route: [],
    push: [{ x: 0, y: 0, z: 0 }],
    known: goal,
    world,
    rand: () => 0.5,
    wake: 0
  });
  assert.deepEqual(b.pathWanted(), goal, 'it knows where you are and has no way there: it asks for one');
  const s = findPath(world, b.sim.pos, goal);
  assert.equal(s.state, 'found');
  b.setPath(s.path, s.goal);
  assert.equal(b.pathWanted(), null, 'and stops asking once it has it');
  const ctx = { target: { alive: false }, clear: () => false };
  let through = null;
  let slow = 0;
  for (let i = 0; i < 64 * 12 && !through; i++) {
    b.tick(ctx);
    if (i > 64 && Math.hypot(b.sim.vel.x, b.sim.vel.y) < 60) slow++;
    if (b.sim.pos.x > 360) through = i / 64;
  }
  assert.ok(through && through < 6, `through the door at a run (${through} s)`);
  assert.ok(slow < 20, `without standing pushing at the jamb (${slow} slow ticks)`);
  // Word that you are somewhere else: it wants a way there.
  b.hint({ x: 700, y: 900, z: 0 });
  assert.deepEqual(b.pathWanted(), { x: 700, y: 900, z: 0 });
}

console.log('duelPath.test.js ok');
