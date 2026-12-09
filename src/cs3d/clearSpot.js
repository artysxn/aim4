// ---------------------------------------------------------------------------
// src/cs3d/clearSpot.js
// Somewhere a body fits, as near as possible to where a demo had it.
//
// A recorded position is the game's, and the map here is a port of the game's:
// a few units of difference in a wall, a prop that is solid here and was not
// there, a player who was crouched under something, and the standing hull put
// down at that spot starts inside the world. The walking sim then refuses
// every move (a trace that starts solid goes nowhere), which is a player
// stuck in a wall for the whole duel.
//
// So before anyone is put down, the spot is checked with the hull they will
// stand in, and if it is solid the nearest free one is taken instead: first a
// little higher (a floor or a step it was sunk into), then in rings around it.
//
// Source frame: x, y ground, z up; `at` is the hull's feet (bottom centre).
// ---------------------------------------------------------------------------

import { HULL_HALF_WIDE, HULL_STAND, HULL_DUCK } from '../../shared/sim3d/constants.js';

/** Lifts tried at every point: on the floor, then up to a step's height. */
const LIFTS = [1, 4, 9, 14, 18];
/** Directions per ring. */
const RING_DIRS = 16;

/**
 * @param {{ boxSolid(at: {x,y,z}, halfWide: number, height: number): boolean } | null} world
 * @param {{x:number, y:number, z:number}} at  feet, Source frame
 * @param {object} [o]
 * @param {number} [o.radius]  furthest it looks, units
 * @param {number} [o.step]    ring spacing, units
 * @returns {{ x: number, y: number, z: number, moved: number, duck: boolean, found: boolean }}
 *   moved: how far it went, units. duck: only a crouched body fits there.
 *   found false: nothing fits within the radius, and `at` comes back as it was.
 */
export function clearSpot(world, at, { radius = 96, step = 8 } = {}) {
  const same = { x: at.x, y: at.y, z: at.z, moved: 0, duck: false, found: true };
  if (!world || typeof world.boxSolid !== 'function') return same;
  const fits = (x, y, height) => {
    for (const lift of LIFTS) {
      const p = { x, y, z: at.z + lift };
      if (!world.boxSolid(p, HULL_HALF_WIDE, height)) return p;
    }
    return null;
  };
  const search = (height) => {
    const here = fits(at.x, at.y, height);
    if (here) return { ...here, moved: here.z - at.z };
    for (let r = step; r <= radius; r += step) {
      // Turn each ring a little against the last, so the rings do not line up.
      const turn = (r / step) * 0.5;
      for (let i = 0; i < RING_DIRS; i++) {
        const a = ((i + turn) / RING_DIRS) * Math.PI * 2;
        const p = fits(at.x + Math.cos(a) * r, at.y + Math.sin(a) * r, height);
        if (p) return { ...p, moved: Math.hypot(p.x - at.x, p.y - at.y, p.z - at.z) };
      }
    }
    return null;
  };
  const standing = search(HULL_STAND);
  if (standing && standing.moved <= 24) return { ...standing, duck: false, found: true };
  // Under something where a crouch fits but a stand does not: crouched there
  // beats standing somewhere else, when the stand would be a long way off.
  const ducked = search(HULL_DUCK);
  if (ducked && (!standing || ducked.moved + 24 < standing.moved)) return { ...ducked, duck: true, found: true };
  if (standing) return { ...standing, duck: false, found: true };
  return { ...same, found: false };
}
