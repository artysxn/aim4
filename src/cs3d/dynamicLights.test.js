// ---------------------------------------------------------------------------
// src/cs3d/dynamicLights.test.js
// The bookkeeping half of dynamicLights.js: what is on, for how long, which
// lights win when there are more than fit, and how far each one reaches.
// The shading half is a node graph and is checked in the browser.
//
// Run: node src/cs3d/dynamicLights.test.js
// ---------------------------------------------------------------------------

import assert from 'node:assert/strict';

// three/webgpu reads `self` at module scope. Nothing here touches the GPU.
globalThis.self ??= globalThis;
globalThis.window ??= globalThis;

const { DynamicLights, MAX_DYNAMIC_LIGHTS, REACH_RING, REACH_SIZE, muzzleFlash } = await import('./dynamicLights.js');

const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

{
  // A flash rises (if asked to), falls off squared, and is gone at its duration.
  const L = new DynamicLights();
  L.flash({ x: 1, y: 2, z: 3, r: 1, g: 0.5, b: 0.25, intensity: 2, radius: 100, falloff: 10, duration: 0.1, reach: null });
  assert.equal(L.update(0, null), 1);
  const s = L.slots[0];
  assert.deepEqual(s.position.value.toArray().slice(0, 3), [1, 2, 3]);
  assert.ok(near(s.position.value.w, 1 / 10000), '1 / radius squared');
  // colour x intensity x falloff squared, and the falloff squared beside it
  assert.ok(near(s.color.value.x, 2 * 100) && near(s.color.value.y, 100) && near(s.color.value.z, 50) && near(s.color.value.w, 100));
  assert.equal(s.ring[0].value.x, 1e6, 'no reach measured means no wall');
  assert.equal(s.vertical.value.y, 1e6);
  L.update(0.05, null);
  assert.ok(near(s.color.value.x, 2 * 0.25 * 100, 1e-4), 'half way through is a quarter of the light');
  assert.equal(L.update(0.06, null), 0, 'over');
  assert.equal(L.active, 0);
}

{
  // A source is asked every frame, and stops when it is removed.
  const L = new DynamicLights();
  let asked = 0;
  const remove = L.addSource((push, lights) => {
    asked++;
    assert.equal(lights, L);
    push({ x: 0, y: 0, z: 0, intensity: 1, radius: 50 });
  });
  assert.equal(L.update(0.016, null), 1);
  assert.equal(L.update(0.016, null), 1);
  assert.equal(asked, 2);
  assert.ok(near(L.slots[0].color.value.w, 48 * 48), 'falloff defaults to 48');
  remove();
  assert.equal(L.update(0.016, null), 0);
  // A source that throws is survived, and the others still light.
  L.addSource(() => {
    throw new Error('boom');
  });
  L.addSource((push) => push({ x: 0, y: 0, z: 0, intensity: 1, radius: 50 }));
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(L.update(0.016, null), 1);
  } finally {
    console.warn = warn;
  }
}

{
  // More lights than slots: the ones that matter most to the camera are kept.
  const L = new DynamicLights();
  const n = MAX_DYNAMIC_LIGHTS + 3;
  L.addSource((push) => {
    for (let i = 0; i < n; i++) push({ x: i * 1000, y: 0, z: 0, intensity: 1, radius: 100, r: i });
  });
  const camera = { position: { x: (n - 1) * 1000, y: 0, z: 0 } };
  assert.equal(L.update(0.016, camera), MAX_DYNAMIC_LIGHTS);
  // The nearest to the camera is the last one pushed, and it is first.
  assert.equal(L.slots[0].position.value.x, (n - 1) * 1000);
  const kept = L.slots.map((s) => s.position.value.x).sort((a, b) => a - b);
  assert.equal(kept[0], 3000, 'the three farthest are the ones dropped');
  // Off: nothing is lit, and nothing is asked.
  L.on = false;
  assert.equal(L.update(0.016, camera), 0);
  assert.equal(L.flash({ x: 0, y: 0, z: 0, intensity: 1, radius: 10, duration: 1 }), null);
}

{
  // Reach: sixteen distances round the light, then up and down.
  // One wall across +x at 40, as a plane, as tall as the world.
  const wall = (from, dir, far) => (dir.x > 1e-6 ? Math.min(far, (40 - from.x) / dir.x) : far);
  const L = new DynamicLights({ cast: wall });
  const reach = L.measureReach(0, 0, 0, 200);
  assert.equal(reach.length, REACH_SIZE);
  assert.equal(REACH_RING, 16);
  // Straight at it: 40, however the ray is tilted (it is the distance along the ground).
  assert.ok(near(reach[0], 40, 1e-3), `+x stops at the wall (${reach[0]})`);
  // An eighth of a turn round: the same wall, further along it.
  assert.ok(near(reach[2], 40 * Math.SQRT2, 1e-3), `the diagonal (${reach[2]})`);
  assert.ok(near(reach[14], reach[2], 1e-3), 'and the other side of it');
  // Along the wall and away from it: open to the radius.
  assert.equal(reach[4], 200);
  assert.equal(reach[8], 200);
  assert.equal(reach[12], 200);
  // Up and down: one ray of five leans into the wall.
  const lean = Math.hypot(1, 0.45);
  assert.ok(near(reach[REACH_RING], (4 * 200 + (40 * lean) / 0.45) / 5, 1e-3), `up is mostly open (${reach[REACH_RING]})`);
  assert.ok(near(reach[REACH_RING + 1], reach[REACH_RING], 1e-3));
  // Moved up to the wall, the reach toward it shrinks with it.
  assert.ok(near(L.measureReach(30, 0, 0, 200)[0], 10, 1e-3));

  // A kerb is not a wall: the level ray stops at it, a tilted one goes over,
  // and the furthest counts.
  const kerb = (from, dir, far) => {
    if (!(dir.x > 1e-6)) return far;
    const t = (40 - from.x) / dir.x;
    return from.y + dir.y * t < 8 && t < far ? t : far;
  };
  assert.equal(new DynamicLights({ cast: kerb }).measureReach(0, 0, 0, 200)[0], 200);
  // A wall with open sky above it still is one, when it is tall for how far off it is.
  const tall = (from, dir, far) => {
    if (!(dir.x > 1e-6)) return far;
    const t = (40 - from.x) / dir.x;
    return from.y + dir.y * t < 60 && t < far ? t : far;
  };
  assert.ok(near(new DynamicLights({ cast: tall }).measureReach(0, 0, 0, 200)[0], 40, 1e-3));

  // A cast that fails or answers nonsense leaves the light open.
  const broken = new DynamicLights({
    cast: (from, dir) => {
      if (dir.x > 0.99) throw new Error('no world yet');
      return NaN;
    }
  });
  assert.ok(Array.from(broken.measureReach(0, 0, 0, 90)).every((v) => v === 90));

  // A flash measures its own unless told not to, and the uniforms carry it.
  const f = L.flash({ x: 0, y: 0, z: 0, intensity: 1, radius: 200, duration: 1 });
  assert.ok(f.reach && f.reach[8] === 200);
  L.update(0, null);
  const slot = L.slots[0];
  assert.ok(near(slot.ring[0].value.x, 40, 1e-3) && near(slot.ring[0].value.z, reach[2], 1e-3));
  assert.equal(slot.ring[2].value.x, 200);
  assert.ok(near(slot.vertical.value.x, reach[REACH_RING], 1e-3));
  assert.equal(new DynamicLights().measureReach(0, 0, 0, 10), null, 'no way to ask, no answer');

  // The quick reach of a spray: measured once for the spot, again after a while.
  let rays = 0;
  const counted = new DynamicLights({
    cast: (from, dir, far) => {
      rays++;
      return wall(from, dir, far);
    }
  });
  const first = counted.reachNear(0, 0, 0, 300);
  const cost = rays;
  assert.ok(cost > 0 && cost <= REACH_RING * 2 + 2, `a quick measure is few rays (${cost})`);
  assert.equal(counted.reachNear(3, 2, -4, 300), first, 'the same spot');
  assert.equal(rays, cost);
  counted.reachNear(200, 0, 0, 300);
  assert.ok(rays > cost, 'somewhere else is measured');
  const then = rays;
  counted.update(2, null);
  counted.reachNear(0, 0, 0, 300);
  assert.ok(rays > then, 'and the first spot again once it is stale');
}

{
  // A gunshot: at the muzzle in scene axes (x, z, -y), quieter with a suppressor.
  const L = new DynamicLights();
  muzzleFlash(L, { x: 10, y: 20, z: 30 }, 'weapon_ak47');
  muzzleFlash(L, { x: 10, y: 20, z: 30 }, 'm4a1_silencer');
  assert.equal(L.update(0, null), 2);
  assert.deepEqual(L.slots[0].position.value.toArray().slice(0, 3), [10, 30, -20]);
  const [quiet, loud] = [L.slots[0].color.value.x, L.slots[1].color.value.x].sort((a, b) => a - b);
  assert.ok(quiet > 0 && quiet < loud * 0.3, 'a suppressed shot is a fraction of the flash');
  muzzleFlash(null, { x: 0, y: 0, z: 0 });
  // Face against a wall: the muzzle is past it, the light stays on this side.
  const W = new DynamicLights({ cast: (from, dir, far) => (dir.x > 1e-6 ? Math.min(far, (10 - from.x) / dir.x) : far) });
  muzzleFlash(W, { x: 20, y: 0, z: 0 }, 'ak47', { x: 0, y: 0, z: 0 });
  W.update(0, null);
  assert.ok(near(W.slots[0].position.value.x, 7, 1e-3), `held before the wall (${W.slots[0].position.value.x})`);
  assert.ok(W.slots[0].ring[0].value.x < 4, 'and its reach is measured from there');
  L.dispose();
  assert.equal(L.active, 0);
}

console.log('dynamicLights.test.js OK');
