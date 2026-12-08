// ---------------------------------------------------------------------------
// src/cs3d/duelHitboxes.js
// Where a bullet hits a player in Duels V2. Pure geometry, Source frame.
//
// A bot is hit on the agent model's own capsules (the pack's CS2 hitboxes,
// riding the bones of the body you see; duelMode.js reads them off the bones).
// You are hit on capsules laid out from the movement sim: your own body is
// only drawn in third person, and a hitbox that depended on whether you were
// looking at yourself would be a strange rule. The layout follows the CS2
// agent's at rest: head on top of the eye line, chest, stomach, legs, and it
// sinks with the crouch the way the eye does.
// ---------------------------------------------------------------------------

/** The pack's hitbox `group` numbers, as the damage tables name them. */
export const HITGROUP_NAMES = Object.freeze({
  0: 'generic',
  1: 'head',
  2: 'chest',
  3: 'stomach',
  4: 'leftarm',
  5: 'rightarm',
  6: 'leftleg',
  7: 'rightleg',
  8: 'neck'
});

export function hitgroupOf(group) {
  return HITGROUP_NAMES[group] || 'generic';
}

const EYE_STAND = 64.06;
const EYE_DUCK = 46.04;

/** Eye height above the feet for a duck amount 0..1. */
export function eyeHeight(duck = 0) {
  return EYE_STAND + (EYE_DUCK - EYE_STAND) * Math.max(0, Math.min(1, duck || 0));
}

/**
 * Capsules for a player standing at `pos` (feet), view yaw in degrees.
 * Radii and heights from the CS2 agent's hitboxes at rest.
 *
 * @returns {Array<{ a: {x,y,z}, b: {x,y,z}, r: number, group: string }>}
 */
export function bodyCapsules(pos, duck = 0, yaw = 0) {
  const eye = eyeHeight(duck);
  const k = eye / EYE_STAND;
  const f = { x: Math.cos((yaw * Math.PI) / 180), y: Math.sin((yaw * Math.PI) / 180) };
  const at = (fwd, z) => ({ x: pos.x + f.x * fwd, y: pos.y + f.y * fwd, z: pos.z + z });
  return [
    // The head sits a little forward of the spine, its centre just above the eye line.
    { a: at(1.5, eye + 0.5), b: at(1.5, eye + 4.5), r: 4.3, group: 'head' },
    { a: at(0.5, eye - 6), b: at(0.5, eye - 3), r: 3.5, group: 'neck' },
    { a: at(0, eye - 21 * k), b: at(0, eye - 8), r: 6.5, group: 'chest' },
    { a: at(0, eye - 32 * k), b: at(0, eye - 22 * k), r: 6.2, group: 'stomach' },
    { a: at(0, 3), b: at(0, eye - 33 * k), r: 7, group: 'leftleg' }
  ];
}

/**
 * Where segment p0→p1 first enters a capsule (axis a→b, radius r), as a
 * fraction of the segment, or null.
 */
export function segmentCapsule(p0, p1, a, b, r) {
  // Closest approach of the two segments, then back off along the shot by
  // the depth of the sphere at that point.
  const d1 = { x: p1.x - p0.x, y: p1.y - p0.y, z: p1.z - p0.z };
  const d2 = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
  const rr = { x: p0.x - a.x, y: p0.y - a.y, z: p0.z - a.z };
  const A = dot(d1, d1);
  const E = dot(d2, d2);
  const F = dot(d2, rr);
  if (A < 1e-9) return null;
  const C = dot(d1, rr);
  let s;
  let t;
  if (E < 1e-9) {
    s = clamp01(-C / A);
    t = 0;
  } else {
    const B = dot(d1, d2);
    const den = A * E - B * B;
    s = den > 1e-9 ? clamp01((B * F - C * E) / den) : 0;
    t = (B * s + F) / E;
    if (t < 0) {
      t = 0;
      s = clamp01(-C / A);
    } else if (t > 1) {
      t = 1;
      s = clamp01((B - C) / A);
    }
  }
  const cx = p0.x + d1.x * s - (a.x + d2.x * t);
  const cy = p0.y + d1.y * s - (a.y + d2.y * t);
  const cz = p0.z + d1.z * s - (a.z + d2.z * t);
  const dist2 = cx * cx + cy * cy + cz * cz;
  if (dist2 > r * r) return null;
  const len = Math.sqrt(A);
  const back = Math.sqrt(Math.max(0, r * r - dist2)) / len;
  return Math.max(0, s - back);
}

/**
 * The first capsule on the segment.
 *
 * @returns {null | { group: string, t: number, distance: number, point: {x,y,z} }}
 */
export function firstCapsuleHit(capsules, from, to) {
  let best = null;
  for (const c of capsules) {
    const t = segmentCapsule(from, to, c.a, c.b, c.r);
    if (t == null || (best && t >= best.t)) continue;
    best = { group: c.group, t };
  }
  if (!best) return null;
  const len = Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
  return {
    group: best.group,
    t: best.t,
    distance: best.t * len,
    point: { x: from.x + (to.x - from.x) * best.t, y: from.y + (to.y - from.y) * best.t, z: from.z + (to.z - from.z) * best.t }
  };
}

/** Quick reject: does the segment pass within `r` of a point (a player's middle)? */
export function segmentNear(from, to, p, r) {
  const d = { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z };
  const L = dot(d, d);
  const t = L > 0 ? clamp01(((p.x - from.x) * d.x + (p.y - from.y) * d.y + (p.z - from.z) * d.z) / L) : 0;
  const x = from.x + d.x * t - p.x;
  const y = from.y + d.y * t - p.y;
  const z = from.z + d.z * t - p.z;
  return x * x + y * y + z * z <= r * r;
}

function dot(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
