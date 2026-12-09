// Run: node src/cs3d/deathCam.test.js
import assert from 'node:assert/strict';
import { DEATH_CAM, deathCamPose, turnTo, yawToward } from './deathCam.js';

const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

// ---- angles ------------------------------------------------------------------
assert.ok(near(turnTo(0, 1), 1));
assert.ok(near(turnTo(3, -3), Math.PI * 2 - 6), 'the short way across the seam');
assert.ok(near(turnTo(-3, 3), -(Math.PI * 2 - 6)));
assert.ok(near(yawToward({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -10 }), 0), 'yaw 0 looks down -z');
assert.ok(near(yawToward({ x: 0, y: 0, z: 0 }, { x: -10, y: 0, z: 0 }), Math.PI / 2), 'a positive yaw turns left (-x)');
assert.equal(yawToward({ x: 1, y: 0, z: 1 }, { x: 1, y: 50, z: 1 }), null, 'straight above is no direction');

// ---- the pose ----------------------------------------------------------------
const death = { eye: { x: 100, y: 64, z: -40 }, yaw: 0.4, pitch: 0.1, killer: { x: 100, y: 64, z: -540 } };

// At the moment of death the camera is still your eyes: no jump.
const p0 = deathCamPose(0, death);
assert.deepEqual(p0.focus, death.eye);
assert.ok(near(p0.yaw, 0.4) && near(p0.pitch, 0.1) && near(p0.dist, 0));

// Settled: back from the body, looking down on it, facing the killer.
const p1 = deathCamPose(5, death);
assert.ok(near(p1.dist, DEATH_CAM.back));
assert.ok(near(p1.focus.y, 64 - DEATH_CAM.sink));
assert.ok(near(p1.pitch, -DEATH_CAM.tilt));
assert.ok(near(p1.yaw, 0), 'the killer is down -z: yaw 0');

// On the way it only ever moves toward that.
let last = p0.dist;
for (let t = 0.05; t < 1; t += 0.05) {
  const p = deathCamPose(t, death);
  assert.ok(p.dist >= last - 1e-9, 'pulls back, never in');
  assert.ok(p.yaw <= 0.4 + 1e-9 && p.yaw >= -1e-9, 'turns the short way and does not overshoot');
  last = p.dist;
}

// Nobody to face (a grenade of your own): the view keeps its heading.
const alone = deathCamPose(5, { eye: death.eye, yaw: -2, pitch: 0 });
assert.ok(near(alone.yaw, -2));

// The out object is reused.
const out = { focus: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, dist: 0 };
assert.equal(deathCamPose(1, death, out), out);

console.log('deathCam: ok');
