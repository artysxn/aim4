// ---------------------------------------------------------------------------
// src/cs3d/tracers.test.js
// The streak's shape against CS2's particle numbers: its width clamped to the
// renderer's screen share at each end, no streak from a silenced gun, and a
// launch part-way into a frame landing where its own moment puts it.
//
// Run: node src/cs3d/tracers.test.js
// ---------------------------------------------------------------------------

// three/webgpu reads `self` at module scope.
globalThis.self ??= globalThis;
globalThis.window ??= globalThis;

const assert = (await import('node:assert/strict')).default;
const THREE = await import('three/webgpu');
const { Tracers } = await import('./tracers.js');

const manifest = { tracer: { speed: 20500, maxLength: 1200, fadeInAt: 0.2, fadeOutAt: 0.95, nearFade: 0, minSize: 0.00075, maxSize: 0.002 } };
const camera = new THREE.PerspectiveCamera(74, 16 / 9, 1, 30000);
camera.position.set(0, 64, 0);
camera.updateMatrixWorld();
const make = () => new Tracers({ assets: { ready: true, manifest, tracer: new THREE.Texture() }, camera });

const AK = { name: 'ak47', tracerFrequency: 3 };

/** Half-widths at the tail and head ends of the first quad, and where they are. */
function ends(t) {
  const P = t._geo.getAttribute('position').array;
  const at = (i) => new THREE.Vector3(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
  // Vertices: tail-, tail+, head+, tail-, head+, head-.
  const tail = at(0).add(at(1)).multiplyScalar(0.5);
  const head = at(2).add(at(5)).multiplyScalar(0.5);
  return { tail, head, wTail: at(0).distanceTo(at(1)) / 2, wHead: at(2).distanceTo(at(5)) / 2 };
}
const perFraction = 2 * Math.tan((74 * Math.PI) / 360);

// ---- a streak from the eye's own gun is a line, not a fan ------------------
{
  const t = make();
  // Source frame: x forward. The muzzle a hand's width ahead of the eye.
  assert.equal(t.fire({ from: { x: 25, y: -4, z: 60 }, to: { x: 3000, y: 0, z: 64 }, weapon: AK }), true);
  t.update(0.03); // the head ~615 units out, the tail still at the muzzle
  const e = ends(t);
  const dTail = e.tail.distanceTo(camera.position);
  assert.ok(dTail < 40, `tail at the muzzle (${dTail.toFixed(1)})`);
  assert.ok(e.wTail <= 0.002 * perFraction * dTail + 1e-6, `tail clamped to 2 per mille of the frame: ${e.wTail}`);
  assert.ok(e.wTail < 0.1, 'about a pixel at the muzzle, where the world width (1.2) would fill a tenth of the screen');
  const dHead = e.head.distanceTo(camera.position);
  assert.ok(e.wHead >= 0.00075 * perFraction * dHead - 1e-6, 'head no thinner than the floor');
  assert.ok(e.wHead <= 0.002 * perFraction * dHead + 1e-6, 'head no wider than the ceiling');
}

// ---- far away, the floor holds ---------------------------------------------
{
  const t = make();
  // Off to one side: a streak straight down the line of sight has no width to measure.
  t.fire({ from: { x: 5000, y: 600, z: 64 }, to: { x: 9000, y: 600, z: 64 }, weapon: AK });
  t.update(0.06);
  const e = ends(t);
  const d = e.head.distanceTo(camera.position);
  assert.ok(Math.abs(e.wHead / (0.00075 * perFraction * d) - 1) < 1e-3, `far head sits on the floor: ${e.wHead}`);
}

// ---- silenced guns leave none; everything else with a tracer does ----------
{
  const t = make();
  assert.equal(t.wants({ name: 'm4a1_silencer', tracerFrequency: 3 }), false);
  assert.equal(t.wants({ name: 'usp_silencer', tracerFrequency: 1 }), false);
  assert.equal(t.wants({ name: 'mp5sd', tracerFrequency: 0 }), false);
  assert.equal(t.wants({ name: 'm4a1', tracerFrequency: 3 }), true);
  assert.equal(t.wants({ name: 'm4a1', tracerFrequency: 3 }), true, 'every bullet, not every third (cl_tracer_frequency_override 1)');
}

// ---- age: a shot from part-way into the frame lands at its own moment ------
{
  const a = make();
  const b = make();
  const shot = { from: { x: 0, y: 300, z: 64 }, to: { x: 1500, y: 300, z: 64 }, weapon: AK };
  a.fire(shot);
  a.update(0.05);
  // Both past the fade-in (a fifth of the way). Fired 0.02 s later than `a`, then the same frame step.
  b.fire({ ...shot, age: -0.02 });
  b.update(0.05);
  const ha = ends(a).head.x;
  const hb = ends(b).head.x;
  assert.ok(Math.abs(ha - hb - 0.02 * 20500) < 1, `0.02 s behind is 410 units behind: ${ha} vs ${hb}`);
  // Not drawn before its moment.
  const c = make();
  c.fire({ ...shot, age: -0.1 });
  c.update(0.05);
  assert.equal(c._geo.drawRange.count, 0);
}

// ---- alpha is the particle's own 0.63-0.69, under the fades ----------------
{
  const t = make();
  t.fire({ from: { x: 0, y: 300, z: 64 }, to: { x: 8000, y: 300, z: 64 }, weapon: AK });
  t.update(0.15); // well past the fade-in, short of the fade-out
  const c = t._geo.getAttribute('color').array[0];
  assert.ok(c >= 0.627 && c <= 0.687, `alpha ${c}`);
}

console.log('tracers: ok');
