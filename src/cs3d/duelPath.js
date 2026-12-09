// ---------------------------------------------------------------------------
// src/cs3d/duelPath.js
// A way to walk from one spot on the map to another, for the duel bots.
//
// A bot knows roughly where you are and has to get there. The recorded round
// gives it one line toward you (the way you came, backwards), which only
// helps when it happens to stand on that line: otherwise it walked straight
// at it, into the first wall, and stood there for the rest of the duel.
//
// So the way is found, on the same collision the walking sim uses. A* over a
// grid of spots a body can stand on, a stride apart. A step from one to the
// next is tested the way the sim takes it: the standing hull lifted a step
// height and swept across (a kerb is walked up, a wall is not), then dropped
// to find the floor (a ledge is stepped off, a hole is not walked into).
// Steps are one-way for that reason: down a drop, not back up it.
//
// The search is cut into slices of a millisecond or so and run over frames
// (PathSearch.step), since a long way round is tens of thousands of hull
// traces. If it runs out before it arrives, the way to the spot nearest you
// that it did reach is what it returns: most of the way beats none of it.
//
// Pure: no three, no page. `world` is anything with the sim's `traceHull`.
// Source frame: x, y ground, z up; positions are a hull's feet.
// ---------------------------------------------------------------------------

import { HULL_HALF_WIDE, HULL_STAND, STEP_HEIGHT } from '../../shared/sim3d/constants.js';

/**
 * Units between spots: half a body's width. At a whole body's width a spot
 * rarely falls inside a doorway, and the search then goes the long way round
 * or not at all (measured on Dust 2: 5 of 16 ways not found at 32, 1 at 16,
 * and that one was a player standing on a box).
 */
export const PATH_CELL = 16;
/** Units a step may fall. Higher than this it is a jump down, and it goes round. */
export const PATH_DROP = 96;
/** Spots looked at before it settles for the nearest one it reached. */
export const PATH_MAX_NODES = 5000;
/** Close enough to the goal to try the last step straight to it, on the ground and in height. */
const REACH = 72;
const REACH_Z = 60;
/** Spots looked at without getting any nearer before it stops: the goal is somewhere a body cannot walk to. */
const STALE = 1500;
/** How hard it leans toward the goal: straighter searches, slightly longer ways. */
const GREED = 1.6;
/** Too steep to stand on (the sim's own limit is 0.7). */
const MIN_FLOOR_Z = 0.7;
const DIRS = [
  [1, 0, 1],
  [0, 1, 1],
  [-1, 0, 1],
  [0, -1, 1],
  [1, 1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [-1, -1, Math.SQRT2],
  [1, -1, Math.SQRT2]
];

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * One step from `p` along (dx, dy) grid cells: where the feet end up, or null
 * when a body cannot make it.
 */
export function pathStep(world, p, dx, dy, cell = PATH_CELL) {
  const up = Number(STEP_HEIGHT);
  const a = { x: p.x, y: p.y, z: p.z + up };
  const b = { x: p.x + dx * cell, y: p.y + dy * cell, z: p.z + up };
  let t = world.traceHull(a, b, HULL_HALF_WIDE, HULL_STAND);
  if (t.startSolid || t.fraction < 1) return null;
  const c = { x: b.x, y: b.y, z: p.z - PATH_DROP };
  t = world.traceHull(b, c, HULL_HALF_WIDE, HULL_STAND);
  if (t.startSolid || t.fraction >= 1) return null;
  if (t.normal && t.normal.z < MIN_FLOOR_Z) return null;
  return { x: b.x, y: b.y, z: t.endpos.z };
}

export class PathSearch {
  /**
   * @param {{ traceHull: Function }} world
   * @param {{x,y,z}} from  feet
   * @param {{x,y,z}} to    feet
   * @param {{ maxNodes?: number, cell?: number }} [o]
   */
  constructor(world, from, to, { maxNodes = PATH_MAX_NODES, cell = PATH_CELL } = {}) {
    this.world = world;
    this.cell = cell;
    this.goal = { x: to.x, y: to.y, z: to.z };
    this.maxNodes = maxNodes;
    this.state = 'searching';
    /** The way, feet positions from the start to the goal (or as near as it got). */
    this.path = null;
    /** True when the path ends at the goal, false when it is the nearest it reached. */
    this.arrived = false;
    this.expanded = 0;
    this._ox = from.x;
    this._oy = from.y;
    this._nodes = new Map();
    /** Spots by cell, whatever their floor: a step toward one already dealt with is not traced again. */
    this._cells = new Map();
    this._heap = [];
    const start = { x: from.x, y: from.y, z: from.z, ix: 0, iy: 0, g: 0, f: 0, parent: null, closed: false };
    start.h = this._h(start);
    start.f = start.h * GREED;
    this._nodes.set(this._key(0, 0, from.z), start);
    this._cells.set('0,0', [start]);
    this._push(start);
    this._best = start;
    this._bestAt = 0;
  }

  _h(n) {
    return Math.hypot(this.goal.x - n.x, this.goal.y - n.y, (this.goal.z - n.z) * 1.5);
  }

  /** Two floors over the same cell are two spots: a storey apart in the key. */
  _key(ix, iy, z) {
    return `${ix},${iy},${Math.round(z / 56)}`;
  }

  _push(n) {
    const h = this._heap;
    h.push(n);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (h[p].f <= h[i].f) break;
      [h[p], h[i]] = [h[i], h[p]];
      i = p;
    }
  }

  _pop() {
    const h = this._heap;
    const top = h[0];
    const last = h.pop();
    if (h.length) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && h[l].f < h[m].f) m = l;
        if (r < h.length && h[r].f < h[m].f) m = r;
        if (m === i) break;
        [h[m], h[i]] = [h[i], h[m]];
        i = m;
      }
    }
    return top;
  }

  /**
   * Search for up to `budgetMs`.
   * @returns {'searching'|'found'|'partial'|'failed'}
   */
  step(budgetMs = 1) {
    if (this.state !== 'searching') return this.state;
    const until = now() + budgetMs;
    for (let n = 0; ; n++) {
      if ((n & 3) === 3 && now() >= until) return this.state;
      const node = this._pop();
      if (!node) return this._end();
      if (node.closed) continue;
      node.closed = true;
      if (node.h < this._best.h - 1) {
        this._best = node;
        this._bestAt = this.expanded;
      }
      // Near the goal: the last step is straight to it, if a body can take
      // it. The goal is where someone stands, often against a wall, and no
      // spot of the grid need be any nearer than this.
      if (Math.hypot(node.x - this.goal.x, node.y - this.goal.y) <= REACH && Math.abs(node.z - this.goal.z) <= REACH_Z && this._straight(node)) {
        this.arrived = true;
        return this._end(node);
      }
      if (++this.expanded >= this.maxNodes || this.expanded - this._bestAt > STALE) return this._end();
      for (const [dx, dy, len] of DIRS) {
        const ix = node.ix + dx;
        const iy = node.iy + dy;
        // Two hull traces a step: not spent on a spot that is already done
        // and on this floor.
        const cell = `${ix},${iy}`;
        const there = this._cells.get(cell);
        if (there && there.some((c) => c.closed && Math.abs(c.z - node.z) <= 24)) continue;
        const at = pathStep(this.world, node, dx, dy, this.cell);
        if (!at) continue;
        const key = this._key(ix, iy, at.z);
        const g = node.g + len * this.cell + Math.abs(at.z - node.z) * 0.5;
        let next = this._nodes.get(key);
        if (next) {
          if (next.closed || next.g <= g) continue;
        } else {
          next = { x: at.x, y: at.y, z: at.z, ix, iy, g: 0, f: 0, h: 0, parent: null, closed: false };
          next.h = this._h(next);
          this._nodes.set(key, next);
          if (there) there.push(next);
          else this._cells.set(cell, [next]);
        }
        next.g = g;
        next.parent = node;
        next.f = g + next.h * GREED;
        this._push(next);
      }
    }
  }

  /**
   * Can a body walk straight from this spot to the goal? The world it is
   * asked of must not have whoever stands at the goal in it (the duel leaves
   * you out while it searches): a body is in the way of a body, and a search
   * that forgave that also forgave a wall beside you.
   */
  _straight(node) {
    const up = Number(STEP_HEIGHT);
    const a = { x: node.x, y: node.y, z: Math.max(node.z, this.goal.z) + up };
    const b = { x: this.goal.x, y: this.goal.y, z: a.z };
    const t = this.world.traceHull(a, b, HULL_HALF_WIDE, HULL_STAND);
    return !t.startSolid && t.fraction >= 1;
  }

  _end(node = null) {
    const last = node || (this._best.parent ? this._best : null);
    if (!last) {
      this.state = 'failed';
    } else {
      const out = [];
      for (let n = last; n; n = n.parent) out.push({ x: n.x, y: n.y, z: n.z });
      this.path = out.reverse();
      if (node) this.path.push({ x: this.goal.x, y: this.goal.y, z: this.goal.z });
      this.state = node ? 'found' : 'partial';
    }
    this._nodes = null;
    this._cells = null;
    this._heap = null;
    return this.state;
  }
}

/** The whole search in one go (tests, and anything not on a frame). */
export function findPath(world, from, to, o) {
  const s = new PathSearch(world, from, to, o);
  while (s.step(50) === 'searching');
  return s;
}
