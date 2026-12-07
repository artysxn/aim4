// Run: node src/cs3d/grenadeBounces.test.js

import assert from 'node:assert/strict';
import { grenadeBounces, bouncesOf, GRENADE_GRAVITY } from './grenadeBounces.js';

const RATE = 64;

/**
 * A path the way the parser keeps one: a point every `every` ticks of free
 * flight from `p` at `v`, plus the point of each contact in `hits` (tick ->
 * velocity after it), until `end`.
 */
function flight(p, v, end, { every = 13, hits = {} } = {}) {
  const out = [{ tick: 0, ...p }];
  let pos = { ...p };
  let vel = { ...v };
  for (let t = 1; t <= end; t++) {
    const dt = 1 / RATE;
    pos = { x: pos.x + vel.x * dt, y: pos.y + vel.y * dt, z: pos.z + vel.z * dt - 0.5 * GRENADE_GRAVITY * dt * dt };
    vel = { ...vel, z: vel.z - GRENADE_GRAVITY * dt };
    if (hits[t]) vel = { ...hits[t] };
    if (t % every === 0 || hits[t] || t === end) out.push({ tick: t, x: pos.x, y: pos.y, z: pos.z });
  }
  return out;
}

// A clean arc has no contacts, however finely or coarsely it was sampled.
{
  for (const every of [1, 7, 13, 22]) {
    const path = flight({ x: 0, y: 0, z: 0 }, { x: 600, y: -90, z: 500 }, 180, { every });
    assert.deepEqual(grenadeBounces(path, RATE), [], `sampled every ${every}`);
  }
}

// A wall turns it round: one contact, at the corner, with the speed it hit at.
{
  const path = flight({ x: 0, y: 0, z: 0 }, { x: 600, y: 0, z: 400 }, 160, { hits: { 70: { x: -250, y: 40, z: 0 } } });
  const b = grenadeBounces(path, RATE);
  assert.equal(b.length, 1, JSON.stringify(b));
  assert.equal(b[0].tick, 70);
  assert.ok(b[0].speed > 550 && b[0].speed < 700, `speed ${b[0].speed}`);
}

// Floor, floor, floor, then a roll: each bounce, but not the settle.
{
  const path = flight({ x: 0, y: 0, z: 200 }, { x: 300, y: 0, z: 0 }, 300, {
    hits: { 60: { x: 200, y: 0, z: 250 }, 110: { x: 120, y: 0, z: 120 }, 140: { x: 70, y: 0, z: 40 }, 160: { x: 30, y: 0, z: 0 } }
  });
  // The floor is wherever the grenade was at each hit; the path does not care.
  const ticks = grenadeBounces(path, RATE).map((b) => b.tick);
  assert.deepEqual(ticks, [60, 110, 140], `got ${ticks}`);
}

// Two corners one tick apart (a point on each side of one contact) are one sound.
{
  const path = [
    { tick: 0, x: 0, y: 0, z: 100 },
    { tick: 13, x: 120, y: 0, z: 90 },
    { tick: 26, x: 240, y: 0, z: 60 },
    { tick: 27, x: 245, y: 0, z: 57 },
    { tick: 40, x: 190, y: 0, z: 30 },
    { tick: 53, x: 135, y: 0, z: -10 }
  ];
  assert.equal(grenadeBounces(path, RATE).length, 1);
}

// Short or missing paths are quiet, and the per-event cache returns the same list.
{
  assert.deepEqual(grenadeBounces(null), []);
  assert.deepEqual(grenadeBounces([{ tick: 0, x: 0, y: 0, z: 0 }]), []);
  const g = { path: flight({ x: 0, y: 0, z: 0 }, { x: 600, y: 0, z: 400 }, 160, { hits: { 70: { x: -250, y: 40, z: 0 } } }) };
  assert.equal(bouncesOf(g), bouncesOf(g));
  assert.equal(bouncesOf(g).length, 1);
}

console.log('grenadeBounces: ok');
