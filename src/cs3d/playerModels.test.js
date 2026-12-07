// Run: node src/cs3d/playerModels.test.js
//
// The aim tilt must be idempotent.
//
// PlayerBody applies the view pitch to the spine AFTER the mixer, by
// premultiplying onto the bone. That is only safe if the pose underneath is
// rewritten every frame, and three does not promise that: PropertyMixer.apply
// ends with a compare, and when this frame's blended value is bit-identical to
// the last one it never calls binding.setValue at all. The bone then still
// holds the tilt from the previous frame, and the next tilt lands on top of it.
//
// In the viewer that is every paused frame, every forced redraw, and every
// scrub that lands on a tick whose pose has not moved. Two redraws leaned the
// torso, five folded the body through its own chest with the arms overhead,
// and it compounded down the chain because each bone inherits its parent's
// error as well as its own.
//
// So the property under test is not "the tilt is correct" but "applying it N
// times is the same as applying it once", which is what the fix (restore the
// mixer's pose first) actually guarantees.

// three/webgpu reads `self` at module scope for GPUShaderStage. Nothing here
// touches the GPU — PlayerBody's bone maths is plain three — so a shim is
// enough to get the module graph to load under node.
globalThis.self ??= globalThis;
globalThis.window ??= globalThis;

const { Bone, Object3D, AnimationClip, QuaternionKeyframeTrack, VectorKeyframeTrack, Quaternion, Matrix4, Vector3 } = await import('three');
const { PlayerBody, weaponMerge } = await import('./playerModels.js');

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assert failed');
}
const close = (a, b, tol, msg) => assert(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (tol ${tol})`);

// ---- a rig with the bones the tilt touches ---------------------------------

/** The chain AIM_BONES walks, under the model root that cs3d-models writes. */
const CHAIN = ['pelvis', 'spine_0', 'spine_1', 'spine_2', 'spine_3', 'neck_0', 'head_0'];

function makeRig() {
  const scene = new Object3D();
  scene.name = 'model';
  const root = new Bone();
  root.name = 'root_motion';
  root.rotation.x = -Math.PI / 2; // the packed model's Source→scene root
  scene.add(root);
  let parent = root;
  for (const name of CHAIN) {
    const b = new Bone();
    b.name = name;
    b.position.set(0, 4, 0);
    // A rest orientation of its own, so an identity pose cannot hide a bug.
    b.quaternion.setFromAxisAngle(new Quaternion(0, 0, 1, 0).set(0.3, 0.6, 0.74, 0), 0.12);
    parent.add(b);
    parent = b;
  }
  // The right hand, off the chest, and the weapon bone beside the pelvis:
  // where the agents keep them (the arm is under the aim tilt, `wpn` is not).
  const hand = new Bone();
  hand.name = 'hand_R';
  hand.position.set(3, 2, -6);
  hand.quaternion.setFromAxisAngle(new Vector3(0.2, 0.9, 0.1).normalize(), 0.7);
  scene.getObjectByName('spine_3').add(hand);
  const pivot = new Bone();
  pivot.name = 'wpnPivot';
  pivot.position.set(-3, 0, 58);
  const wpn = new Bone();
  wpn.name = 'wpn';
  wpn.position.set(13, 12, 5);
  wpn.quaternion.setFromAxisAngle(new Vector3(0.5, 0.1, 0.8).normalize(), 0.4);
  pivot.add(wpn);
  root.add(pivot);
  return scene;
}

/** A weapon model as cs3d-weapons packs one: a rotated root, the `weapon` bone off its origin. */
function makeWeapon(tx, ty, tz) {
  const model = new Object3D();
  const root = new Object3D();
  root.rotation.x = -Math.PI / 2;
  const bone = new Bone();
  bone.name = 'weapon';
  bone.position.set(tx, ty, tz);
  const grip = new Bone();
  grip.name = 'ag1_hand_r';
  grip.position.set(-3.4, 0.2, -4.5);
  bone.add(grip);
  root.add(bone);
  model.add(root);
  return model;
}

/** The weapons pack as PlayerBody uses it (viewModel.js ViewModelAssets). */
function makeWeapons() {
  const files = { ak47: makeWeapon(3, -0.2, 3), awp: makeWeapon(5.3, 0.2, 9), knife: makeWeapon(0, 0, 0.5) };
  const pack = {
    manifest: { frame: { rootRotationX: -90 } },
    models: new Map([['ak47', files.ak47]]),
    pending: [],
    stats: (name) => (files[name] ? { file: `w_${name}.glb`, vmOffset: [0, 0, 0] } : null),
    model(name) {
      return new Promise((resolve) => pack.pending.push(() => (pack.models.set(name, files[name]), resolve(files[name]))));
    }
  };
  return pack;
}

/** A clip that animates the whole chain, so every aim bone has a binding. */
function makeClip(name, duration) {
  const tracks = [];
  for (const bone of CHAIN) {
    const a = new Quaternion().setFromAxisAngle(new Quaternion(0, 1, 0, 0).set(0, 1, 0, 0), 0.05);
    const b = new Quaternion().setFromAxisAngle(new Quaternion(0, 1, 0, 0).set(0, 1, 0, 0), -0.05);
    tracks.push(
      new QuaternionKeyframeTrack(`${bone}.quaternion`, [0, duration], [a.x, a.y, a.z, a.w, b.x, b.y, b.z, b.w])
    );
    tracks.push(new VectorKeyframeTrack(`${bone}.position`, [0, duration], [0, 4, 0, 0, 4, 0]));
  }
  return new AnimationClip(name, duration, tracks);
}

function makeModels() {
  const clips = new Map();
  for (const name of ['idle', 'run_n', 'run_ne', 'run_e', 'walk_n', 'idle_crouch', 'crouch_n']) {
    clips.set(name, makeClip(name, 0.8));
  }
  return {
    models: {
      T: { scene: makeRig(), hitboxes: [], bones: CHAIN, name: 'test_t' },
      CT: { scene: makeRig(), hitboxes: [], bones: CHAIN, name: 'test_ct' }
    },
    clips: { rifle: clips, shared: new Map([['death_front', makeClip('death_front', 0.4)]]) },
    gait: { rifle: { run: 224.4, walk: 115, crouch: 93.4 } },
    getProbeGrid: () => null,
    weapons: makeWeapons(),
    // No meshes in the rig, so these are never reached; present for shape.
    buildMaterial: () => null,
    propMaterial: () => null
  };
}

const snapshot = (body) => body.aimBones.map(({ bone }) => bone.quaternion.clone());
const compare = (a, b, tol, label) => {
  for (let i = 0; i < a.length; i++) {
    close(a[i].x, b[i].x, tol, `${label} bone ${i} x`);
    close(a[i].y, b[i].y, tol, `${label} bone ${i} y`);
    close(a[i].z, b[i].z, tol, `${label} bone ${i} z`);
    close(a[i].w, b[i].w, tol, `${label} bone ${i} w`);
  }
};

const STATE = {
  speed: 220,
  moveYaw: 0,
  viewYaw: 0,
  pitch: 30,
  duck: 0,
  airborne: false,
  weapon: 'weapon_ak47',
  alive: true
};

// ---- a still frame, redrawn, must not move the body ------------------------
{
  const body = new PlayerBody(makeModels(), 'CT');
  body.set(STATE);
  // Settle: the pitch input is smoothed, so let it reach the target first.
  for (let i = 0; i < 60; i++) body.update(1 / 64);
  assert(body.aimBones.length === 5, `all five aim bones resolved (got ${body.aimBones.length})`);

  const tilted = snapshot(body);
  // The tilt must actually be doing something, or idempotence is vacuous.
  const rest = makeRig();
  let moved = 0;
  for (const { bone } of body.aimBones) {
    const r = rest.getObjectByName(bone.name);
    if (r && bone.quaternion.angleTo(r.quaternion) > 1e-3) moved++;
  }
  assert(moved === 5, `the tilt reaches every aim bone (${moved}/5 moved off the rest pose)`);

  // The reported reproduction: same tick, redrawn. dt = 0 means the mixer
  // blends to the identical value and skips the write.
  for (let i = 0; i < 8; i++) body.update(0);
  compare(tilted, snapshot(body), 1e-12, 'eight redraws of one tick');
}

// ---- the tilt stays bounded by the clamp -----------------------------------
{
  const body = new PlayerBody(makeModels(), 'T');
  body.set({ ...STATE, pitch: 89 });
  for (let i = 0; i < 60; i++) body.update(1 / 64);
  const rest = makeRig();
  for (const { bone, w } of body.aimBones) {
    const r = rest.getObjectByName(bone.name);
    const swing = (bone.quaternion.angleTo(r.quaternion) * 180) / Math.PI;
    // 55° is AIM_PITCH_LIMIT; each bone takes its weight of it, and the parent
    // frame it is expressed in can only rotate the axis, not lengthen it.
    assert(swing <= 55 * w + 1e-6, `${bone.name} takes ${swing.toFixed(2)}°, its share of the clamp is ${(55 * w).toFixed(2)}°`);
  }
  // ...and looking down 89° repeatedly must not walk past it either.
  for (let i = 0; i < 200; i++) body.update(0);
  for (const { bone, w } of body.aimBones) {
    const r = rest.getObjectByName(bone.name);
    const swing = (bone.quaternion.angleTo(r.quaternion) * 180) / Math.PI;
    assert(swing <= 55 * w + 1e-6, `${bone.name} after 200 redraws: ${swing.toFixed(2)}° vs ${(55 * w).toFixed(2)}°`);
  }
}

// ---- scrubbing back a tick at a time ---------------------------------------
//
// This is the case the operator reported, in the shape the viewer actually
// produces it: view3d.js advances the mixers by the TICK DELTA and clamps it
// to forward only, so dragging the slider backwards hands out dt = 0 on every
// frame while the state keeps changing underneath. Nothing about the pose may
// drift across that.
{
  const body = new PlayerBody(makeModels(), 'CT');
  body.set(STATE);
  for (let i = 0; i < 60; i++) body.update(1 / 64);
  const atRest = snapshot(body);
  for (let tick = 100; tick > 60; tick--) {
    body.set({ ...STATE, viewYaw: tick * 2, pitch: 30 - (100 - tick) * 0.5, speed: 220 - (100 - tick) });
    body.update(0);
  }
  compare(atRest, snapshot(body), 1e-12, 'forty ticks scrubbed backwards');
}

// ---- a negative delta must not blow the smoothers up ------------------------
{
  const body = new PlayerBody(makeModels(), 'T');
  body.set(STATE);
  for (let i = 0; i < 60; i++) body.update(1 / 64);
  // A second of demo time backwards. With the easing taken on dt rather than
  // |dt| this factor is about -2.7e5 and every smoothed input leaves its range
  // on the first step.
  body.update(-1);
  assert(Number.isFinite(body.speed) && body.speed >= -1 && body.speed <= 400, `speed stays sane (${body.speed})`);
  assert(body.duck >= -1e-9 && body.duck <= 1, `duck stays in range (${body.duck})`);
  assert(body.air >= -1e-9 && body.air <= 1, `air stays in range (${body.air})`);
  assert(Math.abs(body.pitch) <= 90, `pitch stays in range (${body.pitch})`);
  for (const { bone } of body.aimBones) {
    const q = bone.quaternion;
    assert(Number.isFinite(q.x + q.y + q.z + q.w), `${bone.name} is finite after a backward step`);
  }
}

// ---- a body that never tilts is left alone ---------------------------------
{
  const body = new PlayerBody(makeModels(), 'T');
  body.set({ ...STATE, pitch: 0 });
  for (let i = 0; i < 30; i++) body.update(1 / 64);
  const rest = makeRig();
  for (const { bone } of body.aimBones) {
    const r = rest.getObjectByName(bone.name);
    // Level view: the clip's own animation is all that moved these bones, and
    // the clip rotates about y by 0.05 rad at most.
    assert(bone.quaternion.angleTo(r.quaternion) < 0.2, `${bone.name} is left near its clip pose when the view is level`);
  }
  const level = snapshot(body);
  for (let i = 0; i < 8; i++) body.update(0);
  compare(level, snapshot(body), 1e-12, 'level view, eight redraws');
}

// ---- a corpse stays visible and holds the death pose -----------------------
{
  const body = new PlayerBody(makeModels(), 'T');
  body.set(STATE);
  for (let i = 0; i < 8; i++) body.update(1 / 64);
  body.set({ ...STATE, alive: false });
  body.update(0);
  assert(body.group.visible, 'a dead body is still drawn');
  assert(body._deadHold, 'death clip is held');
  body.update(1);
  assert(body.group.visible, 'the corpse is still there a second later');
  body.set({ ...STATE, alive: true });
  body.update(1 / 64);
  assert(!body._deadHold, 'respawn drops the death clip');
}

// ---- a kill with a bullet force becomes a ragdoll, not the death clip ------
{
  const body = new PlayerBody(makeModels(), 'T');
  body.set(STATE);
  for (let i = 0; i < 8; i++) body.update(1 / 64);
  body.startRagdoll({ force: { x: 80, y: 20, z: 0 }, hitPos: { x: 0, y: 20, z: 0 } });
  body.set({ ...STATE, alive: false });
  body.update(1 / 64);
  assert(body._ragdoll?.active, 'the skeleton is simulating');
  assert(!body._deadHold, 'ragdoll skips the held death clip');
  body.update(0.2);
  assert(body.group.visible, 'the ragdoll stays drawn');
  body.set({ ...STATE, alive: true });
  body.update(1 / 64);
  assert(!body._ragdoll, 'respawn restores the bind pose');
}

// ---- a body revived after a ragdoll death animates again --------------------
//
// _beginRagdoll calls mixer.stopAllAction(), and a stopped action ignores the
// weights _blend writes. Reviving that body (a round switch, a scrub back over
// the kill) therefore left every locomotion loop inert: the restored pose held
// while the position kept updating, which on screen was a lobby of players
// gliding around frozen. The revive branch must put the loops back in play.
{
  const body = new PlayerBody(makeModels(), 'T');
  body.set(STATE);
  for (let i = 0; i < 30; i++) body.update(1 / 64);
  body.startRagdoll({ force: { x: 80, y: 20, z: 0 }, hitPos: { x: 0, y: 20, z: 0 } });
  body.set({ ...STATE, alive: false });
  body.update(1 / 64);
  assert(body._ragdoll?.active, 'the kill ragdolled (stopAllAction has run)');

  // The kill deactivated the loops (that is what stopAllAction does), and a
  // deactivated action ignores the weight and time _blend writes every frame.
  const stopped = [...body.actions.values()].filter(
    (a) => a.timeScale === 0 && !body.mixer._isActiveAction(a)
  );
  assert(stopped.length > 0, 'precondition: the ragdoll death deactivated the loops');

  // The round switches back: same slot, alive, running. Every loop must be
  // back in play or the body holds its restored pose while the position moves.
  body.set(STATE);
  body.update(1 / 64);
  const inert = [...body.actions.values()].filter(
    (a) => a.timeScale === 0 && !body.mixer._isActiveAction(a)
  );
  assert(
    inert.length === 0,
    `a revived body must animate again, not glide frozen (${inert.length} loops still stopped)`
  );
}

// ---- TraceAttack punch tilts the spine on top of the view pitch ------------
{
  const body = new PlayerBody(makeModels(), 'T');
  body.set(STATE);
  for (let i = 0; i < 60; i++) body.update(1 / 64);
  const before = snapshot(body);
  body.applyFlinch({ pitch: -12, yaw: 0, roll: 0 });
  body.update(0);
  let moved = 0;
  const after = snapshot(body);
  for (let i = 0; i < before.length; i++) {
    if (before[i].angleTo(after[i]) > 1e-4) moved++;
  }
  assert(moved === before.length, `flinch reaches every aim bone (${moved}/${before.length})`);
}

console.log('playerModels: aim tilt OK');

// ---- the gun is on the weapon bone, and follows the hands when they tilt ----
{
  const worldOf = (body, name) => {
    body.group.updateMatrixWorld(true);
    return body.group.getObjectByName(name).matrixWorld.clone();
  };
  const same = (a, b, tol, label) => {
    for (let i = 0; i < 16; i++) close(a.elements[i], b.elements[i], tol, `${label} [${i}]`);
  };
  // The weapon's own `weapon` bone, not the body's `wpn`.
  const gunBone = (body) => {
    body.group.updateMatrixWorld(true);
    return body.held.object.getObjectByName('weapon').matrixWorld.clone();
  };

  // Level view: bone merge. The model's `weapon` bone IS the body's `wpn`.
  const level = new PlayerBody(makeModels(), 'T');
  level.set({ ...STATE, pitch: 0 });
  for (let i = 0; i < 30; i++) level.update(1 / 64);
  assert(level.held.object, 'a loaded weapon is in the hands on the first frame');
  assert(level.held.want === 'ak47', `the pack's bare name is what is held (${level.held.want})`);
  same(gunBone(level), worldOf(level, 'wpn'), 1e-9, 'level view: weapon bone on wpn');

  // Looking up: `wpn` is not under the spine, the hands are. The gun must go
  // with the hands, by exactly the transform the tilt gave the right hand.
  const up = new PlayerBody(makeModels(), 'T');
  up.set({ ...STATE, pitch: 40 });
  for (let i = 0; i < 30; i++) up.update(1 / 64);
  const handLevel = worldOf(level, 'hand_R');
  const handUp = worldOf(up, 'hand_R');
  const carried = new Matrix4().copy(handUp).multiply(new Matrix4().copy(handLevel).invert()).multiply(gunBone(level));
  same(gunBone(up), carried, 1e-6, 'tilted view: the gun moves with the right hand');
  const moved = new Vector3().setFromMatrixPosition(gunBone(up)).distanceTo(new Vector3().setFromMatrixPosition(worldOf(up, 'wpn')));
  assert(moved > 1, `the tilt actually moved the gun off the untilted bone (${moved.toFixed(2)} units)`);
  // ...and redrawing a still frame must not walk it (the tilt is idempotent, so must this be).
  const before = gunBone(up);
  for (let i = 0; i < 8; i++) up.update(0);
  same(gunBone(up), before, 1e-9, 'eight redraws leave the gun where it was');
}

// ---- weaponMerge: the fit is only for a model with no root bone -------------
{
  const merged = weaponMerge(makeWeapon(3, -0.2, 3), { vmOffset: [9, 9, 9] });
  const at = new Vector3(3, -0.2, 3).applyMatrix4(new Matrix4().makeRotationX(-Math.PI / 2)).applyMatrix4(merged);
  close(at.length(), 0, 1e-9, 'the weapon bone lands on the origin whatever vmOffset says');
  const bare = new Object3D();
  const fit = weaponMerge(bare, { vmOffset: [1, 2, 3] });
  const p = new Vector3(0, 0, 0).applyMatrix4(fit);
  // RotX(+90°) of (1, 2, 3): the pack's y-up offset in the bone's z-up frame.
  close(p.x, 1, 1e-9, 'fallback x');
  close(p.y, -3, 1e-9, 'fallback y');
  close(p.z, 2, 1e-9, 'fallback z');
}

// ---- what is in the hands follows the state ---------------------------------
{
  const models = makeModels();
  const body = new PlayerBody(models, 'CT');
  body.set(STATE);
  body.update(1 / 64);
  const ak = body.held.object;
  assert(ak && ak.parent === body.gripMount, 'the AK hangs off the right hand');

  // A weapon the pack has not loaded yet: empty hands until it arrives.
  body.set({ ...STATE, weapon: 'weapon_awp' });
  body.update(1 / 64);
  assert(!body.held.object && !ak.parent, 'the AK is put away while the AWP loads');
  assert(models.weapons.pending.length === 1, 'one request went out');
  // The player switches back before it lands: the late model must not appear.
  body.set(STATE);
  body.update(1 / 64);
  assert(body.held.object === ak, 'switching back re-uses the body\'s own copy');
  models.weapons.pending.shift()();
  await null;
  await null;
  assert(body.held.object === ak, 'a model that arrives for a weapon no longer held is dropped');

  // Now it is loaded, the switch is immediate, and placed before any frame.
  body.set({ ...STATE, weapon: 'weapon_awp' });
  body.update(1 / 64);
  assert(body.held.want === 'awp' && body.held.object && body.held.object !== ak, 'the AWP is out');
  body.group.updateMatrixWorld(true);
  const gun = new Vector3().setFromMatrixPosition(body.held.object.getObjectByName('weapon').matrixWorld);
  const wpn = new Vector3().setFromMatrixPosition(body.group.getObjectByName('wpn').matrixWorld);
  assert(gun.distanceTo(wpn) < 20, 'the AWP is near the weapon bone, not at the origin');

  // A knife skin the pack does not carry is still a knife; nonsense is nothing.
  body.set({ ...STATE, weapon: 'weapon_knife_made_up' });
  body.update(1 / 64);
  assert(body.held.want === 'knife', `an unknown knife falls back to the knife (${body.held.want})`);
  body.set({ ...STATE, weapon: 'weapon_nonexistent' });
  body.update(1 / 64);
  assert(body.held.want === '' && !body.held.object, 'a weapon the pack lacks leaves the hands empty');

  // Dead hands hold nothing; the respawn gets the gun back.
  body.set(STATE);
  body.update(1 / 64);
  body.set({ ...STATE, alive: false });
  body.update(1 / 64);
  assert(!body.held.object && !ak.parent, 'a corpse does not hold its gun');
  body.set(STATE);
  body.update(1 / 64);
  assert(body.held.object === ak, 'alive again, armed again');

  // Half time: the model is swapped, the gun moves to the new hands.
  body.setSide('T');
  assert(body.held.object === ak && ak.parent === body.gripMount, 'a side change keeps what was held');
  assert(body.gripMount.parent === body.model.getObjectByName('hand_R'), 'on the new model\'s hand');
  body.update(1 / 64);

  body.dispose();
  assert(!ak.parent, 'dispose takes the gun out of the scene');
}

console.log('playerModels: held weapon OK');
