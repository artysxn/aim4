// node src/cs3d/duelHitboxes.test.js
import assert from 'node:assert/strict';
import { bodyCapsules, eyeHeight, firstCapsuleHit, hitgroupOf, segmentCapsule, segmentNear } from './duelHitboxes.js';

assert.equal(hitgroupOf(1), 'head');
assert.equal(hitgroupOf(8), 'neck');
assert.equal(hitgroupOf(99), 'generic');
assert.ok(Math.abs(eyeHeight(0) - 64.06) < 1e-9);
assert.ok(Math.abs(eyeHeight(1) - 46.04) < 1e-9);

// A segment through the middle of a capsule enters one radius before its axis.
{
  const t = segmentCapsule({ x: -100, y: 0, z: 50 }, { x: 100, y: 0, z: 50 }, { x: 0, y: 0, z: 40 }, { x: 0, y: 0, z: 60 }, 5);
  assert.ok(Math.abs(t * 200 - 95) < 1e-6, `enters at x = -5 (${t * 200 - 100})`);
  assert.equal(segmentCapsule({ x: -100, y: 20, z: 50 }, { x: 100, y: 20, z: 50 }, { x: 0, y: 0, z: 40 }, { x: 0, y: 0, z: 60 }, 5), null);
  // Past the end cap only within the radius.
  assert.ok(segmentCapsule({ x: -100, y: 0, z: 63 }, { x: 100, y: 0, z: 63 }, { x: 0, y: 0, z: 40 }, { x: 0, y: 0, z: 60 }, 5) != null);
  assert.equal(segmentCapsule({ x: -100, y: 0, z: 66 }, { x: 100, y: 0, z: 66 }, { x: 0, y: 0, z: 40 }, { x: 0, y: 0, z: 60 }, 5), null);
}

// A shot at eye height hits the head; at the belt it hits the stomach; low, the legs.
{
  const feet = { x: 500, y: 0, z: 0 };
  const caps = bodyCapsules(feet, 0, 180);
  const from = (z) => ({ x: 0, y: 0, z });
  const to = (z) => ({ x: 1000, y: 0, z });
  assert.equal(firstCapsuleHit(caps, from(66), to(66)).group, 'head');
  assert.equal(firstCapsuleHit(caps, from(50), to(50)).group, 'chest');
  assert.equal(firstCapsuleHit(caps, from(37), to(37)).group, 'stomach');
  assert.equal(firstCapsuleHit(caps, from(15), to(15)).group, 'leftleg');
  assert.equal(firstCapsuleHit(caps, from(80), to(80)), null, 'over the head');
  const hit = firstCapsuleHit(caps, from(50), to(50));
  assert.ok(hit.distance > 490 && hit.distance < 500, `distance to the front of the chest (${hit.distance})`);
  assert.ok(Math.abs(hit.point.x - hit.distance) < 1e-6);
  // Crouched, the eye-height shot goes over.
  const low = bodyCapsules(feet, 1, 180);
  assert.equal(firstCapsuleHit(low, from(66), to(66)), null);
  assert.equal(firstCapsuleHit(low, from(48), to(48)).group, 'head');
}

assert.equal(segmentNear({ x: 0, y: 0, z: 0 }, { x: 100, y: 0, z: 0 }, { x: 50, y: 10, z: 0 }, 12), true);
assert.equal(segmentNear({ x: 0, y: 0, z: 0 }, { x: 100, y: 0, z: 0 }, { x: 50, y: 30, z: 0 }, 12), false);

console.log('duelHitboxes.test.js ok');
