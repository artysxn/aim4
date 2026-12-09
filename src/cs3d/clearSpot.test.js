// node src/cs3d/clearSpot.test.js
import assert from 'node:assert/strict';
import { clearSpot } from './clearSpot.js';

/** A world of boxes; a hull is solid when it overlaps one by more than a hair. */
function boxWorld(boxes) {
  const calls = { n: 0 };
  return {
    calls,
    boxSolid(at, half, height) {
      calls.n++;
      const a = { x0: at.x - half, x1: at.x + half, y0: at.y - half, y1: at.y + half, z0: at.z, z1: at.z + height };
      return boxes.some(
        (b) => a.x0 < b.x1 - 0.01 && a.x1 > b.x0 + 0.01 && a.y0 < b.y1 - 0.01 && a.y1 > b.y0 + 0.01 && a.z0 < b.z1 - 0.01 && a.z1 > b.z0 + 0.01
      );
    }
  };
}

const floor = { x0: -1000, x1: 1000, y0: -1000, y1: 1000, z0: -50, z1: 0 };

// Free: stays put (a unit up, off the floor).
{
  const w = boxWorld([floor]);
  const s = clearSpot(w, { x: 100, y: 50, z: 0 });
  assert.equal(s.found, true);
  assert.equal(s.x, 100);
  assert.equal(s.y, 50);
  assert.ok(s.z > 0 && s.z <= 1);
  assert.equal(s.duck, false);
}

// Half inside a wall (the wall's face at x = 10): out to where the hull clears it.
{
  const wall = { x0: -200, x1: 10, y0: -500, y1: 500, z0: 0, z1: 200 };
  const s = clearSpot(boxWorld([floor, wall]), { x: 4, y: 0, z: 0 });
  assert.equal(s.found, true);
  assert.ok(s.x - 16 >= 10 - 0.01, `clear of the wall: x ${s.x}`);
  assert.ok(Math.hypot(s.x - 4, s.y) <= 40, 'and not far');
}

// Sunk into a step: lifted, not moved sideways.
{
  const step = { x0: -100, x1: 100, y0: -100, y1: 100, z0: 0, z1: 8 };
  const s = clearSpot(boxWorld([floor, step]), { x: 0, y: 0, z: 2 });
  assert.equal(s.x, 0);
  assert.equal(s.y, 0);
  assert.ok(s.z >= 8, 'on top of the step');
}

// Under a low ceiling everywhere near: crouched, in place.
{
  const ceiling = { x0: -300, x1: 300, y0: -300, y1: 300, z0: 60, z1: 80 };
  const s = clearSpot(boxWorld([floor, ceiling]), { x: 0, y: 0, z: 0 });
  assert.equal(s.found, true);
  assert.equal(s.duck, true);
  assert.equal(s.x, 0);
}

// Nothing fits anywhere: handed back as it was, flagged.
{
  const solid = { x0: -1000, x1: 1000, y0: -1000, y1: 1000, z0: -10, z1: 500 };
  const s = clearSpot(boxWorld([solid]), { x: 5, y: 6, z: 7 }, { radius: 16 });
  assert.equal(s.found, false);
  assert.deepEqual([s.x, s.y, s.z], [5, 6, 7]);
}

// No world yet: nothing to check against.
assert.deepEqual(clearSpot(null, { x: 1, y: 2, z: 3 }), { x: 1, y: 2, z: 3, moved: 0, duck: false, found: true });

console.log('clearSpot.test.js ok');
