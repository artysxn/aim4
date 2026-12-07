// ---------------------------------------------------------------------------
// src/cs3d/grenadeBounces.js
// Where a thrown grenade hit something, from the path the parser recorded.
//
// The path is the projectile's own reported positions, thinned: a point every
// fifth of a second or so in free flight, and one on each side of every
// contact, because a contact is a corner the thinning keeps. Between contacts
// a grenade flies a clean arc (no drag; gravity 0.4 x sv_gravity 800 =
// 320 u/s^2), so the velocity of one leg predicts the next exactly. A leg
// that leaves in a different direction, or at a different speed, than its
// predecessor predicts was a contact, and that corner is where the game
// played the type's Bounce sound.
//
// The game blocks the same event from the same grenade for 0.1 s
// (`block_duration` in the event table), which also covers the two corners a
// single contact leaves when the parser kept a point on each side of it.
// ---------------------------------------------------------------------------

/** A grenade's gravity, units/s^2: CS2's 0.4 grenade gravity scale of sv_gravity 800. */
export const GRENADE_GRAVITY = 320;
/** Velocity change, units/s, beyond what gravity explains, that counts as a contact. */
export const BOUNCE_DV = 80;
/** Slower than this into a contact is a roll or a settle, not a bounce anyone hears. */
export const BOUNCE_MIN_SPEED = 60;
/** The event's block_duration (0.1 s) in ticks at 64 tick. */
const BOUNCE_GAP_SECONDS = 0.1;

/**
 * @param {Array<{tick:number,x:number,y:number,z:number}>} path  the recorded path, Source units
 * @param {number} [rate]  ticks per second
 * @returns {Array<{tick:number,x:number,y:number,z:number,speed:number}>}  contacts in time order;
 *   `speed` is how fast it was going into the contact, units/s
 */
export function grenadeBounces(path, rate = 64) {
  const out = [];
  if (!Array.isArray(path) || path.length < 3) return out;
  const gap = BOUNCE_GAP_SECONDS * rate;
  let last = -Infinity;
  for (let i = 1; i < path.length - 1; i++) {
    const a = path[i - 1];
    const b = path[i];
    const c = path[i + 1];
    const t0 = (b.tick - a.tick) / rate;
    const t1 = (c.tick - b.tick) / rate;
    if (!(t0 > 0) || !(t1 > 0)) continue;
    // Average velocity of each leg, which in free flight is the velocity at its middle.
    const vin = [(b.x - a.x) / t0, (b.y - a.y) / t0, (b.z - a.z) / t0];
    const vout = [(c.x - b.x) / t1, (c.y - b.y) / t1, (c.z - b.z) / t1];
    // What the second leg would be with nothing in the way: gravity over the time between the two middles.
    const fall = GRENADE_GRAVITY * ((t0 + t1) / 2);
    const dv = Math.hypot(vout[0] - vin[0], vout[1] - vin[1], vout[2] - (vin[2] - fall));
    if (!(dv > BOUNCE_DV)) continue;
    const speed = Math.hypot(vin[0], vin[1], vin[2]);
    if (!(speed >= BOUNCE_MIN_SPEED)) continue;
    if (b.tick - last < gap) continue;
    last = b.tick;
    out.push({ tick: b.tick, x: b.x, y: b.y, z: b.z, speed });
  }
  return out;
}

const _cache = new WeakMap();

/** grenadeBounces for a grenade event, worked out once per event object. */
export function bouncesOf(grenade, rate = 64) {
  if (!grenade || typeof grenade !== 'object') return [];
  let list = _cache.get(grenade);
  if (!list) {
    list = grenadeBounces(grenade.path, rate);
    _cache.set(grenade, list);
  }
  return list;
}
