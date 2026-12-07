// Run: node src/cs3d/ragdoll.test.js
//
// Drops the real CT agent skeleton (the pack's ctm_sas.glb, bones only) with
// different hits and checks what a body can and cannot do on the way down and
// on the floor: no folding at the hips past the limit, no knee bending the
// wrong way, bones keep their length, nothing under the floor, and the skin's
// bones end up where the joints are.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// three/webgpu reads `self` at module scope; static imports would run first.
globalThis.self ??= globalThis;
globalThis.window ??= globalThis;
const THREE = await import('three/webgpu');
const { createBoneRagdoll, BODY_PUSH } = await import('./ragdoll.js');
const { ragdollImpulse } = await import('../../shared/sim3d/flinch.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const GLB = path.join(here, '../../server/data/cs3d/pack/players/ctm_sas.glb');

/** The agent's node tree as Object3Ds, skin joints as Bones, in scene units (y up). */
function agentRig() {
  const buf = fs.readFileSync(GLB);
  const json = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString('utf8'));
  const joints = new Set(json.skins.flatMap((s) => s.joints));
  const objs = json.nodes.map((n, i) => {
    const o = joints.has(i) ? new THREE.Bone() : new THREE.Object3D();
    o.name = n.name || '';
    if (n.translation) o.position.fromArray(n.translation);
    if (n.rotation) o.quaternion.fromArray(n.rotation);
    if (n.scale) o.scale.fromArray(n.scale);
    return o;
  });
  json.nodes.forEach((n, i) => (n.children || []).forEach((c) => objs[i].add(objs[c])));
  const scene = new THREE.Scene();
  const group = new THREE.Group();
  scene.add(group);
  const model = new THREE.Group();
  group.add(model);
  for (const i of json.scenes[0].nodes) model.add(objs[i]);
  scene.updateWorldMatrix(true, true);
  return { scene, group, model };
}

/** A thin rig: the playerModels test's chain, no limbs. */
function thinRig() {
  const scene = new THREE.Scene();
  const model = new THREE.Group();
  scene.add(model);
  const rootMotion = new THREE.Bone();
  rootMotion.name = 'root_motion';
  model.add(rootMotion);
  let parent = rootMotion;
  for (const [name, y] of [['pelvis', 40], ['spine_0', 4], ['spine_1', 4], ['spine_2', 5], ['spine_3', 5], ['neck_0', 6], ['head_0', 5]]) {
    const b = new THREE.Bone();
    b.name = name;
    b.position.y = y;
    parent.add(b);
    parent = b;
  }
  scene.updateWorldMatrix(true, true);
  return { scene, model };
}

const v = (p) => new THREE.Vector3(p.x, p.y, p.z);
function angleAt(a, j, b) {
  const u = v(a).sub(v(j)).normalize();
  const w = v(b).sub(v(j)).normalize();
  return (Math.acos(Math.max(-1, Math.min(1, u.dot(w)))) * 180) / Math.PI;
}
/** The torso's right, up and facing from the joints (facing from the toes at the start). */
function frame(j, facing) {
  const up = v(j.neck_0).sub(v(j.pelvis)).normalize();
  const right = v(j.leg_upper_R).sub(v(j.leg_upper_L));
  right.addScaledVector(up, -right.dot(up)).normalize();
  const fwd = new THREE.Vector3().crossVectors(right, up).multiplyScalar(facing);
  return { up, right, fwd };
}

if (!fs.existsSync(GLB)) {
  console.log('ragdoll: skipped (no players pack at', GLB, ')');
  process.exit(0);
}

// The rig stands where we think it does.
{
  const { model } = agentRig();
  const rag = createBoneRagdoll(model, { groundY: 0 });
  const j = rag.joints();
  assert.ok(j.head_0.y > 55 && j.head_0.y < 75, `head at ${j.head_0.y.toFixed(1)}`);
  assert.ok(j.ankle_L.y < 8, `ankle at ${j.ankle_L.y.toFixed(1)}`);
  assert.equal(Object.keys(j).length, 18, 'all the main joints, nothing else');
}

// Shots are aimed off the way the rig faces (its toes), not the scene axes.
const AHEAD = (() => {
  const j = createBoneRagdoll(agentRig().model, { groundY: 0 }).joints();
  return v(j.ball_L).sub(v(j.ankle_L)).add(v(j.ball_R).sub(v(j.ankle_R))).setY(0).normalize();
})();
const SIDE = new THREE.Vector3(0, 1, 0).cross(AHEAD);
/** Bullet travel: `b` parts backwards (shot from the front), `s` sideways, `d` down. */
const travel = (b, s = 0, d = 0) => AHEAD.clone().multiplyScalar(-b).addScaledVector(SIDE, s).setY(-d);

const HITS = [
  ['falls with no push', null, null],
  ['headshot from the front', ragdollImpulse(travel(1), 111, { headshot: true }), 'head_0'],
  ['headshot from behind', ragdollImpulse(travel(-1), 111, { headshot: true }), 'head_0'],
  ['chest shot from the side', ragdollImpulse(travel(0, 1), 36), 'spine_2'],
  ['AWP to the stomach', ragdollImpulse(travel(1, 0.3, 0.2), 115), 'pelvis'],
  ['AWP to the back', ragdollImpulse(travel(-1, -0.2, 0.1), 115), 'spine_2'],
  ['legs taken out from behind', ragdollImpulse(travel(-1), 30), 'leg_lower_L'],
  ['headshot from the front-left', ragdollImpulse(travel(0.7, 0.7, 0.1), 143, { headshot: true }), 'head_0'],
  // Running at the shooter and shot in the chest: the run wins, face first.
  ['shot running forward', ragdollImpulse(travel(1), 27), 'spine_2', AHEAD.clone().multiplyScalar(250)],
  ['shot strafing', ragdollImpulse(travel(0, -1), 27), 'spine_2', SIDE.clone().multiplyScalar(240)]
];

for (const [label, force, part, carry] of HITS) {
  const { scene, model } = agentRig();
  const start = createBoneRagdoll(model, { groundY: 0 }).joints();
  const hitPos = part ? start[part] : null;
  const { model: m2, scene: s2 } = agentRig();
  const rag = createBoneRagdoll(m2, { groundY: 0, force: force && carry ? { ...force, carry } : force, hitPos });
  const j0 = rag.joints();
  const toes = v(j0.ball_L).sub(v(j0.ankle_L));
  const r0 = frame(j0, 1);
  const facing = Math.sign(toes.dot(r0.fwd));
  const lengths = [
    ['pelvis', 'spine_2'],
    ['spine_2', 'neck_0'],
    ['neck_0', 'head_0'],
    ['arm_upper_L', 'arm_lower_L'],
    ['arm_lower_R', 'hand_R'],
    ['leg_upper_L', 'leg_lower_L'],
    ['leg_lower_R', 'ankle_R'],
    ['leg_upper_L', 'leg_upper_R'],
    ['pelvis', 'arm_upper_R']
  ].map(([a, b]) => [a, b, v(j0[a]).distanceTo(v(j0[b]))]);

  // Which way each knee may bend, fixed to the drawn thigh bone: the body's
  // forward at the start (the rig stands with straight legs), in the bone's
  // own frame. Checked against the drawn joints, so it is what is on screen.
  const byName = {};
  m2.traverse((o) => o.isBone && !byName[o.name] && (byName[o.name] = o));
  const drawn = (name) => new THREE.Vector3().setFromMatrixPosition(byName[name].matrixWorld);
  const thighQ = (s) => byName[`leg_upper_${s}`].getWorldQuaternion(new THREE.Quaternion());
  const kneeWay = {};
  for (const s of ['L', 'R']) {
    const t0 = drawn(`leg_lower_${s}`).sub(drawn(`leg_upper_${s}`)).normalize();
    const f0 = frame(j0, facing).fwd;
    kneeWay[s] = f0.addScaledVector(t0, -f0.dot(t0)).normalize().applyQuaternion(thighQ(s).invert());
  }

  let worstHip = 180;
  let worstKnee = 180;
  let worstElbow = 180;
  let worstBend = 0;
  let worstBack = 1;
  let worstStretch = 0;
  let lowest = Infinity;
  const DT = 1 / 64;
  for (let i = 0; i < 64 * 5; i++) {
    rag.step(DT);
    const j = rag.joints();
    for (const p of Object.values(j)) {
      assert.ok(Number.isFinite(p.x + p.y + p.z), `${label}: a joint went NaN`);
      lowest = Math.min(lowest, p.y);
    }
    const f = frame(j, facing);
    for (const s of ['L', 'R']) {
      worstHip = Math.min(worstHip, angleAt(j.spine_2, j[`leg_upper_${s}`], j[`leg_lower_${s}`]));
      worstKnee = Math.min(worstKnee, angleAt(j[`leg_upper_${s}`], j[`leg_lower_${s}`], j[`ankle_${s}`]));
      worstElbow = Math.min(worstElbow, angleAt(j[`arm_upper_${s}`], j[`arm_lower_${s}`], j[`hand_${s}`]));
      const thigh = v(j[`leg_lower_${s}`]).sub(v(j[`leg_upper_${s}`]));
      worstBack = Math.min(worstBack, thigh.dot(f.fwd) / thigh.length());
      s2.updateWorldMatrix(true, true);
      const way = kneeWay[s].clone().applyQuaternion(thighQ(s));
      const mid = drawn(`leg_upper_${s}`).add(drawn(`ankle_${s}`)).multiplyScalar(0.5);
      worstBend = Math.min(worstBend, drawn(`leg_lower_${s}`).sub(mid).dot(way));
    }
    for (const [a, b, len] of lengths) {
      worstStretch = Math.max(worstStretch, Math.abs(v(j[a]).distanceTo(v(j[b])) - len) / len);
    }
  }
  let restStretch = 0;
  {
    const j = rag.joints();
    for (const [a, b, len] of lengths) restStretch = Math.max(restStretch, Math.abs(v(j[a]).distanceTo(v(j[b])) - len) / len);
  }
  const j = rag.joints();
  const tag = `${label}: hip ${worstHip.toFixed(0)} knee ${worstKnee.toFixed(0)} elbow ${worstElbow.toFixed(0)} bend ${worstBend.toFixed(2)} back ${worstBack.toFixed(2)} stretch ${(worstStretch * 100).toFixed(1)}% floor ${lowest.toFixed(1)}`;
  console.log('  ', tag, `| pelvis rests at ${j.pelvis.y.toFixed(1)}, moved ${v(j.pelvis).sub(v(j0.pelvis)).setY(0).length().toFixed(0)} u, asleep ${rag.asleep}`);

  // Limits hold through the whole fall, a little slack for the solver.
  // (75 is the limit; a body slamming into the floor folded overshoots for a frame or two.)
  assert.ok(worstHip > 65, `${tag}: folded at the hips`);
  assert.ok(worstKnee > 40, `${tag}: knee folded flat`);
  assert.ok(worstElbow > 25, `${tag}: elbow folded flat`);
  assert.ok(worstBend > -1.5, `${tag}: a knee bent the wrong way`);
  assert.ok(worstBack > -0.6, `${tag}: a thigh swung far behind the body`);
  // A few percent for a frame or two as it hits the floor; whole once at rest.
  assert.ok(worstStretch < 0.08, `${tag}: a bone stretched`);
  assert.ok(restStretch < 0.02, `${tag}: a bone lies stretched (${(restStretch * 100).toFixed(1)}%)`);
  assert.ok(lowest > -0.01, `${tag}: a joint went under the floor`);
  // It ends lying down, at rest.
  assert.ok(j.pelvis.y < 14, `${tag}: still standing`);
  assert.ok(rag.asleep, `${tag}: still moving after five seconds`);
  // Pushed bodies go the way they were pushed.
  if (force && Math.hypot(force.x, force.z) > 500) {
    const moved = v(j.pelvis).sub(v(j0.pelvis)).setY(0);
    const dir = new THREE.Vector3(force.x, 0, force.z).normalize();
    assert.ok(moved.dot(dir) > 4, `${tag}: did not go with the push (${moved.dot(dir).toFixed(1)})`);
  }
  // A body that was moving goes on the way it was moving, and topples that way.
  if (carry) {
    const dir = carry.clone().setY(0).normalize();
    const went = v(j.pelvis).sub(v(j0.pelvis)).setY(0).dot(dir);
    const lean = v(j.head_0).sub(v(j.pelvis)).setY(0).dot(dir);
    assert.ok(went > 30, `${tag}: kept only ${went.toFixed(0)} u of its run`);
    assert.ok(lean > 10, `${tag}: did not fall the way it was going (head ${lean.toFixed(0)} u ahead of the hips)`);
  }
  // The skin's bones are where the joints are: what is drawn is what was simulated.
  s2.updateWorldMatrix(true, true);
  for (const name of ['pelvis', 'neck_0', 'head_0', 'arm_lower_L', 'hand_R', 'leg_lower_L', 'ankle_R', 'ball_L']) {
    const at = new THREE.Vector3().setFromMatrixPosition(byName[name].matrixWorld);
    const off = at.distanceTo(v(j[name]));
    assert.ok(off < 2.5, `${tag}: ${name} drawn ${off.toFixed(2)} u from its joint`);
  }
  void scene;
}

// Paused and scrubbed: no time, no movement; a huge step is clipped, not exploded.
{
  const { model } = agentRig();
  const rag = createBoneRagdoll(model, { groundY: 0, force: ragdollImpulse({ x: 1, y: 0, z: 0 }, 100), hitPos: null });
  const before = JSON.stringify(rag.joints());
  rag.step(0);
  rag.step(-0.5);
  assert.equal(JSON.stringify(rag.joints()), before, 'no time, no movement');
  rag.step(30);
  for (const p of Object.values(rag.joints())) assert.ok(Number.isFinite(p.y) && p.y > -0.01);
  const head = rag.joints().head_0.y;
  assert.ok(head > 20, `one 30 s step runs a tenth of a second, not the whole fall (head at ${head.toFixed(1)})`);
}

// Restore puts every bone back the way it was handed over.
{
  const { model } = agentRig();
  const snap = [];
  model.traverse((o) => o.isBone && snap.push([o, o.position.clone(), o.quaternion.clone()]));
  const rag = createBoneRagdoll(model, { groundY: 0, force: ragdollImpulse({ x: 0, y: 0, z: 1 }, 50) });
  for (let i = 0; i < 40; i++) rag.step(1 / 64);
  rag.restore();
  assert.equal(rag.active, false);
  for (const [o, p, q] of snap) {
    assert.ok(o.position.distanceTo(p) < 1e-9 && o.quaternion.equals(q), `${o.name} restored`);
  }
}

// A rig with no arms or legs still falls (the playerModels test rig).
{
  const { model } = thinRig();
  const rag = createBoneRagdoll(model, { groundY: 0, force: { x: 80, y: 20, z: 0 } });
  assert.ok(rag, 'a spine is enough');
  for (let i = 0; i < 64 * 3; i++) rag.step(1 / 64);
  const j = rag.joints();
  for (const p of Object.values(j)) assert.ok(Number.isFinite(p.y) && p.y > -0.01);
  assert.ok(j.head_0.y < 15, `the thin rig lies down too (head at ${j.head_0.y.toFixed(1)})`);
}

// No pelvis, nothing to do.
assert.equal(createBoneRagdoll(new THREE.Group(), { groundY: 0 }), null);
assert.ok(BODY_PUSH > 0);

console.log('ragdoll: ok');
