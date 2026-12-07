// ---------------------------------------------------------------------------
// src/cs3d/ragdoll.js
// Client ragdoll for a PlayerBody, the same job C_CSRagdoll::CreateCSRagdoll
// does in game/client/cstrike15/c_cs_player.cpp: freeze the live pose, then
// let the body fall under gravity with the bullet's push on it.
//
// No physics engine: position-based dynamics on a stick figure of the main
// joints, which is what a game ragdoll is underneath (a dozen bodies and the
// joints between them). The parts that make it read as a body and not as a
// string of beads:
//
//   * Only the main joints move: pelvis, chest, neck, head, shoulders,
//     elbows, wrists, hips, knees, ankles and toes. Fingers, twist bones,
//     jiggle bones and the weapon mount ride on them as they were at the
//     moment of death. (The first version made every one of the agent's 94
//     bones a free particle, root_motion included, so the pelvis hung off a
//     point on the floor and helper bones fell on their own.)
//   * The torso is one rigid piece: pelvis, chest, neck, shoulders and hips
//     are fitted back onto their shape at death after every pass, the way
//     shape matching does it (Mueller et al.), so the shoulders and hips are
//     always where the drawn spine puts them.
//   * Joints have limits: a knee or an elbow does not fold flat or bend the
//     wrong way, a hip does not let the torso fold onto the thighs or the
//     thigh swing far behind, a neck bends so far and no further. Without
//     these the hips jackknifed.
//   * Each bone is turned to point at its next joint, with the twist carried
//     down from the bone above. (It used to be turned by the offset INTO it
//     from its parent, which for a thigh is a few units sideways at the hip,
//     so the skin wound round itself.)
//   * The bullet's push goes mostly to the whole body and a little more to
//     the part that was hit, in units per second. It used to go to one
//     particle as a displacement per frame: an AK headshot moved the head
//     about 80 units in one step while the rest of the body stayed put.
//   * Floor friction follows the load, so a foot carrying nothing slides.
//
// Gravity is sv_gravity (800). The floor is the plane under the feet.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { GRAVITY } from '../../shared/sim3d/constants.js';
import { ragdollImpulse } from '../../shared/sim3d/flinch.js';

/** Seconds per physics step. Frames are cut into as many as they need. */
const SUBSTEP = 1 / 120;
/** Most steps one call runs: past this a frame is a jump in time, not physics. */
const MAX_SUBSTEPS = 12;
/** Constraint passes per step. */
const ITERATIONS = 8;
/** Passes of the torso's rotation fit, warm-started from the last step. */
const FIT_PASSES = 3;
/** Share of its speed a joint keeps per second in the air. */
const AIR_KEEP = 0.7;
/**
 * Floor friction: a joint pressed into the floor by d units this step slides
 * up to FRICTION x d less. Grip follows the load, so a foot carrying nothing
 * slides and a body lying on the floor stops. (A flat speed loss glued the
 * feet down, and a body pushed backwards then bent its knees the wrong way.)
 */
const FRICTION = 0.7;
/** Share of its sliding speed a joint on the floor keeps per step, on top. */
const FLOOR_KEEP = 0.985;
/**
 * Units/s of the push the whole body takes per unit of bullet force
 * (ragdollImpulse: damage x 10, x 1.3 on the head). An AK headshot moves the
 * body about 90 u/s, a body shot through armour about 15.
 */
export const BODY_PUSH = 0.06;
/** Units/s more the part that was hit takes per unit of force... */
export const HIT_PUSH = 0.2;
/** ...up to this. */
export const HIT_PUSH_MAX = 200;
/** Furthest a thigh swings behind the torso line, degrees (a hip's extension). */
const HIP_BACK = 30;
/** Furthest a shin or forearm leans out of its hinge's plane, degrees. */
const HINGE_SIDE = 12;
/** A knee or elbow bent past this, degrees short of straight, shows which way it folds. */
const BENT = 15;
/** Below this speed, units/s, for SLEEP_AFTER seconds, the body is at rest. */
const SLEEP_SPEED = 5;
const SLEEP_AFTER = 0.6;
/** No joint moves faster than this, units/s: a guard, not a look. */
const MAX_SPEED = 900;
/** Most of the body's own velocity it keeps, units/s (a run is 250). */
const MAX_CARRY = 400;
/** Share of it a foot on the floor keeps; the hips and all above keep the whole. */
const FOOT_CARRY = 0.2;

/**
 * The joints that move: name, the joint whose bone leads to it (in this list),
 * how far it keeps off the floor (units, the flesh around it), and its weight.
 */
const JOINTS = [
  ['pelvis', null, 6, 14],
  ['spine_2', 'pelvis', 6, 10],
  ['neck_0', 'spine_2', 4, 3],
  ['head_0', 'neck_0', 5, 4],
  ['arm_upper_L', 'spine_2', 3.5, 3],
  ['arm_lower_L', 'arm_upper_L', 2.5, 2],
  ['hand_L', 'arm_lower_L', 2, 1],
  ['arm_upper_R', 'spine_2', 3.5, 3],
  ['arm_lower_R', 'arm_upper_R', 2.5, 2],
  ['hand_R', 'arm_lower_R', 2, 1],
  ['leg_upper_L', 'pelvis', 5, 7],
  ['leg_lower_L', 'leg_upper_L', 3, 4],
  ['ankle_L', 'leg_lower_L', 2.5, 2],
  ['ball_L', 'ankle_L', 1.5, 0.5],
  ['leg_upper_R', 'pelvis', 5, 7],
  ['leg_lower_R', 'leg_upper_R', 3, 4],
  ['ankle_R', 'leg_lower_R', 2.5, 2],
  ['ball_R', 'ankle_R', 1.5, 0.5]
];

/** The joints that move together as the torso. */
const TORSO = ['pelvis', 'spine_2', 'neck_0', 'arm_upper_L', 'arm_upper_R', 'leg_upper_L', 'leg_upper_R'];

/**
 * Joint limits as the least angle allowed at the middle joint between the two
 * bones that meet there, degrees (180 = straight). Checked as a distance, so
 * they hold in every direction at once.
 */
const LIMITS = [
  ['spine_2', 'neck_0', 'head_0', 120],
  ['arm_upper_L', 'arm_lower_L', 'hand_L', 30],
  ['arm_upper_R', 'arm_lower_R', 'hand_R', 30],
  ['spine_2', 'leg_upper_L', 'leg_lower_L', 75],
  ['spine_2', 'leg_upper_R', 'leg_lower_R', 75],
  ['leg_upper_L', 'leg_lower_L', 'ankle_L', 45],
  ['leg_upper_R', 'leg_lower_R', 'ankle_R', 45],
  ['leg_lower_L', 'ankle_L', 'ball_L', 60],
  ['leg_lower_R', 'ankle_R', 'ball_R', 60]
];

/** Upper bone, joint, lower bone's end: the joints that bend one way only. */
const HINGES = [
  ['leg_upper_L', 'leg_lower_L', 'ankle_L'],
  ['leg_upper_R', 'leg_lower_R', 'ankle_R'],
  ['arm_upper_L', 'arm_lower_L', 'hand_L'],
  ['arm_upper_R', 'arm_lower_R', 'hand_R']
];

/** The joint each written bone is turned to point at. */
const AIM = {
  neck_0: 'head_0',
  arm_upper_L: 'arm_lower_L',
  arm_lower_L: 'hand_L',
  arm_upper_R: 'arm_lower_R',
  arm_lower_R: 'hand_R',
  leg_upper_L: 'leg_lower_L',
  leg_lower_L: 'ankle_L',
  ankle_L: 'ball_L',
  leg_upper_R: 'leg_lower_R',
  leg_lower_R: 'ankle_R',
  ankle_R: 'ball_R'
};

/**
 * Bones written each frame, parents before children, each with the bone whose
 * turn it starts from (its twist). Hands take their forearm's turn whole; the
 * head and toes ride on the bone above.
 */
const WRITE = [
  ['neck_0', 'torso'],
  ['arm_upper_L', 'torso'],
  ['arm_lower_L', 'arm_upper_L'],
  ['hand_L', 'arm_lower_L'],
  ['arm_upper_R', 'torso'],
  ['arm_lower_R', 'arm_upper_R'],
  ['hand_R', 'arm_lower_R'],
  ['leg_upper_L', 'torso'],
  ['leg_lower_L', 'leg_upper_L'],
  ['ankle_L', 'leg_lower_L'],
  ['leg_upper_R', 'torso'],
  ['leg_lower_R', 'leg_upper_R'],
  ['ankle_R', 'leg_lower_R']
];

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qp = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _scl = new THREE.Vector3();
const _fit = new Float64Array(9);

/**
 * Turn `q` toward the rotation in the 3x3 matrix `a` (column-major, nine
 * numbers), warm-started from where `q` is: Mueller, Bender, Chentanez and
 * Macklin, "A Robust Method to Extract the Rotational Part of Deformations"
 * (2016). Never flips, and a body that barely moved costs one pass.
 */
export function fitRotation(a, q, passes = FIT_PASSES) {
  for (let it = 0; it < passes; it++) {
    const e = _m.makeRotationFromQuaternion(q).elements;
    let ox = 0;
    let oy = 0;
    let oz = 0;
    let dot = 0;
    for (let c = 0; c < 3; c++) {
      const rx = e[c * 4];
      const ry = e[c * 4 + 1];
      const rz = e[c * 4 + 2];
      const ax = a[c * 3];
      const ay = a[c * 3 + 1];
      const az = a[c * 3 + 2];
      ox += ry * az - rz * ay;
      oy += rz * ax - rx * az;
      oz += rx * ay - ry * ax;
      dot += rx * ax + ry * ay + rz * az;
    }
    const s = 1 / (Math.abs(dot) + 1e-9);
    const w = Math.hypot(ox, oy, oz) * s;
    if (w < 1e-9) break;
    _qp.setFromAxisAngle(_v.set(ox, oy, oz).normalize(), w);
    q.premultiply(_qp).normalize();
  }
  return q;
}

/**
 * @param {import('three').Object3D} root  the skinned model (PlayerBody.model)
 * @param {object} o
 * @param {number} o.groundY  scene Y of the floor under the feet
 * @param {{x,y,z,carry?}} [o.force]  scene-frame push (ragdollImpulse). Its
 *   `carry`, if any, is the body's own velocity at death (scene units/s): it
 *   rides on the force because PlayerBody hands that object over as it is.
 * @param {{x,y,z}} [o.hitPos]  scene-frame hit, to pick the part that takes the push
 * @param {{x,y,z}} [o.carry]  the body's own velocity, the same as force.carry
 * @returns {null | { active: boolean, asleep: boolean, step(dt: number): void, restore(): void, joints(): object }}
 *   null when the skeleton has no pelvis and nothing above it to move
 */
export function createBoneRagdoll(root, { groundY, force = null, hitPos = null, carry = null } = {}) {
  if (!root) return null;
  const byName = new Map();
  const all = [];
  root.traverse((o) => {
    if (!o.isBone) return;
    all.push(o);
    if (!byName.has(o.name)) byName.set(o.name, o);
  });
  if (!byName.has('pelvis')) return null;
  const bind = all.map((b) => ({ bone: b, pos: b.position.clone(), quat: b.quaternion.clone() }));

  root.updateWorldMatrix(true, true);
  const parts = [];
  const index = new Map();
  for (const [name, parent, radius, mass] of JOINTS) {
    const bone = byName.get(name);
    if (!bone) continue;
    if (parent && !index.has(parent)) continue; // its chain is broken above it
    bone.matrixWorld.decompose(_pos, _q, _scl);
    index.set(name, parts.length);
    parts.push({
      name,
      bone,
      parent,
      radius,
      w: 1 / mass,
      x: _pos.x,
      y: _pos.y,
      z: _pos.z,
      ox: _pos.x,
      oy: _pos.y,
      oz: _pos.z,
      vx: 0,
      vy: 0,
      vz: 0,
      x0: _pos.x,
      y0: _pos.y,
      z0: _pos.z,
      q0: _q.clone()
    });
  }
  const top = index.has('neck_0') ? 'neck_0' : index.has('spine_2') ? 'spine_2' : null;
  if (!top) return null;
  const get = (name) => (index.has(name) ? parts[index.get(name)] : null);
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const along = (a, b, d) => (b.x - a.x) * d.x + (b.y - a.y) * d.y + (b.z - a.z) * d.z;

  // The torso: its joints, their weights and where each sits from the middle.
  const torso = [];
  let torsoMass = 0;
  const centre0 = new THREE.Vector3();
  for (const name of TORSO) {
    const p = get(name);
    if (!p) continue;
    const m = 1 / p.w;
    torso.push({ p, m, r: new THREE.Vector3() });
    torsoMass += m;
    centre0.x += p.x * m;
    centre0.y += p.y * m;
    centre0.z += p.z * m;
  }
  centre0.divideScalar(torsoMass);
  for (const t of torso) t.r.set(t.p.x - centre0.x, t.p.y - centre0.y, t.p.z - centre0.z);
  const torsoParts = torso.map((t) => t.p);
  const inTorso = new Set(torsoParts);
  /** The torso's turn since death. */
  const torsoQ = new THREE.Quaternion();
  const centre = new THREE.Vector3().copy(centre0);

  // Links: every joint to the one before it, unless both are in the torso.
  const links = [];
  for (const p of parts) {
    const q = p.parent ? get(p.parent) : null;
    if (q && !(inTorso.has(p) && inTorso.has(q))) links.push({ a: q, b: p, rest: dist(q, p) });
  }

  // Limits, as the least distance between the two outer joints.
  const limits = [];
  for (const [na, nj, nb, deg] of LIMITS) {
    const a = get(na);
    const j = get(nj);
    const b = get(nb);
    if (!a || !j || !b) continue;
    const la = dist(a, j);
    const lb = dist(b, j);
    const min = Math.sqrt(Math.max(0, la * la + lb * lb - 2 * la * lb * Math.cos((deg * Math.PI) / 180)));
    // Never tighter than the pose it died in: a crouched body starts folded.
    limits.push({ a, b, min: Math.min(min, dist(a, b)) });
  }

  const floor = Number.isFinite(groundY) ? groundY : get('pelvis').y - 40;

  // Which way the body faces at death: minus (right x up) for a right-handed
  // frame, and the toes say so for certain.
  const fwd0 = new THREE.Vector3();
  {
    const p = get('pelvis');
    const t = get(top);
    const up = new THREE.Vector3(t.x - p.x, t.y - p.y, t.z - p.z).normalize();
    const l = get('leg_upper_L') || get('arm_upper_L');
    const r = get('leg_upper_R') || get('arm_upper_R');
    const right = l && r ? new THREE.Vector3(r.x - l.x, r.y - l.y, r.z - l.z) : new THREE.Vector3(1, 0, 0).applyQuaternion(p.q0);
    right.addScaledVector(up, -right.dot(up));
    if (right.lengthSq() < 1e-8) right.set(up.y, -up.x, 0);
    right.normalize();
    fwd0.crossVectors(up, right).normalize();
    let toes = 0;
    for (const s of ['L', 'R']) {
      const a = get(`ankle_${s}`);
      const b = get(`ball_${s}`);
      if (a && b) toes += along(a, b, fwd0);
    }
    if (toes < 0) fwd0.negate();
  }
  const fwd = new THREE.Vector3().copy(fwd0);

  // A thigh swings far forward but only a little behind the body; one
  // already further back (a running stride) keeps the room it died with.
  const hips = [];
  for (const s of ['L', 'R']) {
    const h = get(`leg_upper_${s}`);
    const k = get(`leg_lower_${s}`);
    if (!h || !k) continue;
    const least = Math.min(-Math.sin((HIP_BACK * Math.PI) / 180), along(h, k, fwd0) / (dist(h, k) || 1));
    hips.push({ h, k, least });
  }

  // Each knee and elbow keeps the way it was bent when the body died (a
  // running knee, an elbow holding a gun) or, for a straight leg, the body's
  // forward. That way then turns with the upper bone, the same turn write()
  // gives the bone, so it does not flip: an axis taken from the hips'
  // left-right line fell apart when a leg splayed out sideways.
  const hinges = [];
  for (const [hn, kn, an] of HINGES) {
    const h = get(hn);
    const k = get(kn);
    const a = get(an);
    if (!h || !k || !a) continue;
    const t0 = new THREE.Vector3(k.x - h.x, k.y - h.y, k.z - h.z).normalize();
    const lower = new THREE.Vector3(a.x - k.x, a.y - k.y, a.z - k.z);
    const lowerLen = lower.length() || 1;
    const bent = (Math.acos(Math.max(-1, Math.min(1, lower.dot(t0) / lowerLen))) * 180) / Math.PI;
    let b0;
    if (bent > BENT) b0 = lower.clone().negate();
    else if (hn.startsWith('leg')) b0 = fwd0.clone();
    else continue; // a straight arm gives no way to fold
    b0.addScaledVector(t0, -b0.dot(t0));
    if (b0.lengthSq() < 1e-8) continue;
    b0.normalize();
    const n0 = new THREE.Vector3().crossVectors(t0, b0);
    hinges.push({
      h,
      k,
      a,
      t0,
      b0,
      // How far the lower bone reaches ahead of the upper one's line, which a
      // bent joint never does, and out of the hinge's plane: never tighter
      // than it died with.
      slack: Math.max(0, along(k, a, b0)),
      side: Math.max(lowerLen * Math.sin((HINGE_SIDE * Math.PI) / 180), Math.abs(along(k, a, n0)))
    });
  }
  const bend = new THREE.Vector3();

  // The way it was moving: the game's ragdoll starts with the player's
  // velocity, so a body shot mid-run pitches forward instead of sitting down
  // where it stood. A runner's planted foot is not moving, though, only what
  // is above it: each joint takes the speed in step with its height up to the
  // hips. (All of it at the full speed slid the body along, and its knees
  // gave way under it and sat it down backwards.)
  const moving = carry || force?.carry;
  if (moving) {
    const mx = Number(moving.x) || 0;
    const my = Number(moving.y) || 0;
    const mz = Number(moving.z) || 0;
    const sp = Math.hypot(mx, my, mz);
    const k = sp > MAX_CARRY ? MAX_CARRY / sp : 1;
    const hips = Math.max(1, get('pelvis').y - floor);
    for (const p of parts) {
      const share = FOOT_CARRY + (1 - FOOT_CARRY) * Math.min(1, Math.max(0, (p.y - floor) / hips));
      p.vx += mx * k * share;
      p.vy += my * k * share;
      p.vz += mz * k * share;
    }
  }

  // The push: the body as a whole, and a little more where it was hit.
  if (force && (force.x || force.y || force.z)) {
    const f = Math.hypot(force.x, force.y, force.z);
    for (const p of parts) {
      p.vx += force.x * BODY_PUSH;
      p.vy += force.y * BODY_PUSH;
      p.vz += force.z * BODY_PUSH;
    }
    let hit = get('head_0') || get(top);
    if (hitPos) {
      let best = Infinity;
      for (const p of parts) {
        const d = (p.x - hitPos.x) ** 2 + (p.y - hitPos.y) ** 2 + (p.z - hitPos.z) ** 2;
        if (d < best) {
          best = d;
          hit = p;
        }
      }
    }
    const extra = Math.min(HIT_PUSH_MAX, f * HIT_PUSH) / f;
    hit.vx += force.x * extra;
    hit.vy += force.y * extra;
    hit.vz += force.z * extra;
  }

  let alive = true;
  let asleep = false;
  let still = 0;
  let owed = 0;

  /** Equal (`min` false) or at least (`min` true) `target` apart, by weight. */
  function project(pa, pb, target, min) {
    const dx = pb.x - pa.x;
    const dy = pb.y - pa.y;
    const dz = pb.z - pa.z;
    const d = Math.hypot(dx, dy, dz);
    if (d < 1e-6 || (min && d >= target)) return;
    const k = (d - target) / d / (pa.w + pb.w);
    pa.x += dx * k * pa.w;
    pa.y += dy * k * pa.w;
    pa.z += dz * k * pa.w;
    pb.x -= dx * k * pb.w;
    pb.y -= dy * k * pb.w;
    pb.z -= dz * k * pb.w;
  }

  /** Move a set of joints together along `dir` by `s`. */
  function shift(list, dir, s) {
    for (const p of list) {
      p.x += dir.x * s;
      p.y += dir.y * s;
      p.z += dir.z * s;
    }
  }

  /** Fit the torso's joints back onto its shape: best turn, same middle. */
  function matchTorso() {
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (const t of torso) {
      cx += t.p.x * t.m;
      cy += t.p.y * t.m;
      cz += t.p.z * t.m;
    }
    cx /= torsoMass;
    cy /= torsoMass;
    cz /= torsoMass;
    _fit.fill(0);
    for (const t of torso) {
      const dx = (t.p.x - cx) * t.m;
      const dy = (t.p.y - cy) * t.m;
      const dz = (t.p.z - cz) * t.m;
      for (let j = 0; j < 3; j++) {
        const r = j === 0 ? t.r.x : j === 1 ? t.r.y : t.r.z;
        _fit[j * 3] += dx * r;
        _fit[j * 3 + 1] += dy * r;
        _fit[j * 3 + 2] += dz * r;
      }
    }
    fitRotation(_fit, torsoQ);
    for (const t of torso) {
      _w.copy(t.r).applyQuaternion(torsoQ);
      t.p.x = cx + _w.x;
      t.p.y = cy + _w.y;
      t.p.z = cz + _w.z;
    }
    centre.set(cx, cy, cz);
  }

  function onFloor() {
    for (const p of parts) {
      const low = floor + p.radius;
      if (p.y >= low) continue;
      const depth = low - p.y;
      p.y = low;
      const sx = p.x - p.ox;
      const sz = p.z - p.oz;
      const slide = Math.hypot(sx, sz);
      if (slide > 1e-9) {
        const cut = Math.min(slide, FRICTION * depth) / slide;
        p.x -= sx * cut;
        p.z -= sz * cut;
      }
    }
  }

  function solve() {
    for (let n = 0; n < ITERATIONS; n++) {
      fwd.copy(fwd0).applyQuaternion(torsoQ);
      // Limits first and lengths after, so a pass ends with the bones whole.
      for (const c of limits) project(c.a, c.b, c.min, true);
      for (const c of hips) {
        const d = dist(c.h, c.k);
        const ahead = along(c.h, c.k, fwd);
        if (d < 1e-6 || ahead >= c.least * d) continue;
        // The knee forward and the hip joint back, by weight. Only the hip:
        // the torso fit then turns that into the torso pitching forward over
        // the leg, which is what a hip at its limit does. (Pushing the whole
        // torso back made a runner whose knees caught the floor sit down
        // backwards instead of going over on its face.)
        const short = c.least * d - ahead;
        const wsum = c.h.w + c.k.w;
        shift([c.k], fwd, (short * c.k.w) / wsum);
        shift([c.h], fwd, -(short * c.h.w) / wsum);
      }
      for (const c of hinges) {
        const { h, k, a } = c;
        _b.set(k.x - h.x, k.y - h.y, k.z - h.z);
        const d = _b.length();
        if (d < 1e-6) continue;
        _b.divideScalar(d);
        // The upper bone where the torso alone would have carried it, then
        // swung onto where it is: the bend way goes along both turns.
        _a.copy(c.t0).applyQuaternion(torsoQ);
        _q.setFromUnitVectors(_a, _b);
        bend.copy(c.b0).applyQuaternion(torsoQ).applyQuaternion(_q);
        // A bent knee has its shin behind the thigh's line, never ahead of
        // it. The fix moves the ankle back and the whole thigh forward, so
        // the thigh keeps its direction and the way it bends with it. (Moving
        // the knee alone turned the line under it and, with a knee folded
        // tight, ran away: a leg flicked up into the air two seconds in.)
        const mUpper = 1 / h.w + 1 / k.w;
        const mLower = 1 / a.w;
        const over = along(k, a, bend) - c.slack;
        if (over > 0) {
          shift([a], bend, -(over * mUpper) / (mUpper + mLower));
          shift([h, k], bend, (over * mLower) / (mUpper + mLower));
        }
        // And it folds in its plane, not out to the side.
        _w.crossVectors(_b, bend);
        const sideways = along(k, a, _w);
        const out = Math.abs(sideways) - c.side;
        if (out > 0) {
          const s = Math.sign(sideways) * out;
          shift([a], _w, -(s * mUpper) / (mUpper + mLower));
          shift([h, k], _w, (s * mLower) / (mUpper + mLower));
        }
      }
      // The floor on both sides of the lengths: a joint the limits pushed
      // under it comes out before the bones are fixed, and the bones do not
      // leave one under it at the end.
      onFloor();
      for (const c of links) project(c.a, c.b, c.rest, false);
      matchTorso();
      onFloor();
    }
  }

  function substep(h) {
    const keep = Math.pow(AIR_KEEP, h);
    for (const p of parts) {
      p.vx *= keep;
      p.vy = p.vy * keep - GRAVITY * h;
      p.vz *= keep;
      p.ox = p.x;
      p.oy = p.y;
      p.oz = p.z;
      p.x += p.vx * h;
      p.y += p.vy * h;
      p.z += p.vz * h;
    }
    solve();
    let fastest = 0;
    for (const p of parts) {
      p.vx = (p.x - p.ox) / h;
      p.vy = (p.y - p.oy) / h;
      p.vz = (p.z - p.oz) / h;
      const sp = Math.hypot(p.vx, p.vy, p.vz);
      if (sp > MAX_SPEED) {
        const k = MAX_SPEED / sp;
        p.vx *= k;
        p.vy *= k;
        p.vz *= k;
      }
      if (p.y <= floor + p.radius + 0.01) {
        p.vx *= FLOOR_KEEP;
        p.vz *= FLOOR_KEEP;
        if (p.vy < 0) p.vy = 0;
      }
      fastest = Math.max(fastest, Math.abs(p.vx) + Math.abs(p.vy) + Math.abs(p.vz));
    }
    still = fastest < SLEEP_SPEED ? still + h : 0;
    if (still > SLEEP_AFTER) asleep = true;
  }

  /** World rotation of a bone's parent, as it stands right now. */
  function parentQuat(bone, out) {
    const parent = bone.parent;
    if (!parent) return out.identity();
    parent.updateWorldMatrix(true, false);
    parent.matrixWorld.decompose(_pos, out, _scl);
    return out;
  }

  const turn = new Map([['torso', torsoQ]]);
  for (const [name] of WRITE) turn.set(name, new THREE.Quaternion());
  const pelvis = get('pelvis');
  const pelvisR = torso.find((t) => t.p === pelvis).r;
  let wroteAsleep = false;

  function write() {
    // Everything that is not turned below holds the pose it died in, aim
    // tilt included: PlayerBody._unaim takes the tilt off the spine on the
    // first dead frame, and the torso was fitted with it on.
    for (const b of bind) b.bone.quaternion.copy(b.quat);
    // The torso: one turn for all of it, the pelvis where the fit puts it.
    const pb = pelvis.bone;
    _q.copy(torsoQ).multiply(pelvis.q0);
    parentQuat(pb, _qp);
    pb.quaternion.copy(_qp.invert().multiply(_q));
    if (pb.parent) {
      _pos.copy(pelvisR).applyQuaternion(torsoQ).add(centre);
      _m.copy(pb.parent.matrixWorld).invert();
      pb.position.copy(_pos.applyMatrix4(_m));
    }
    // Then each limb, from the turn of the bone above it plus its own swing
    // onto the joint it leads to.
    for (const [name, base] of WRITE) {
      const p = get(name);
      if (!p) continue;
      const from = turn.get(base);
      const own = turn.get(name).copy(from);
      const aim = AIM[name] ? get(AIM[name]) : null;
      if (aim) {
        _a.set(aim.x0 - p.x0, aim.y0 - p.y0, aim.z0 - p.z0).applyQuaternion(from);
        _b.set(aim.x - p.x, aim.y - p.y, aim.z - p.z);
        if (_a.lengthSq() > 1e-8 && _b.lengthSq() > 1e-8) {
          own.setFromUnitVectors(_a.normalize(), _b.normalize()).multiply(from);
        }
      }
      _q.copy(own).multiply(p.q0);
      parentQuat(p.bone, _qp);
      p.bone.quaternion.copy(_qp.invert().multiply(_q));
    }
  }

  return {
    get active() {
      return alive;
    },
    get asleep() {
      return asleep;
    },
    step(dt) {
      if (!alive) return;
      const t = Number.isFinite(dt) && dt > 0 ? dt : 0;
      if (t > 0 && !asleep) {
        owed = Math.min(owed + t, SUBSTEP * MAX_SUBSTEPS);
        while (owed >= SUBSTEP && !asleep) {
          substep(SUBSTEP);
          owed -= SUBSTEP;
        }
      }
      // At rest the pose stops changing: write it once more and leave it.
      if (asleep && wroteAsleep) return;
      write();
      wroteAsleep = asleep;
    },
    /** Where each moving joint is, scene units, for tests and debugging. */
    joints() {
      const out = {};
      for (const p of parts) out[p.name] = { x: p.x, y: p.y, z: p.z };
      return out;
    },
    restore() {
      for (const b of bind) {
        b.bone.position.copy(b.pos);
        b.bone.quaternion.copy(b.quat);
      }
      alive = false;
    }
  };
}

export { ragdollImpulse };
