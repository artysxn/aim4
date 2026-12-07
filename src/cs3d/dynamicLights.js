// ---------------------------------------------------------------------------
// src/cs3d/dynamicLights.js
// The lights that come and go: a muzzle flash, a molotov burning, an HE going
// off. Until this the map and the players were lit by the bake and the sun and
// nothing else, so a rifle fired in a dark hallway lit nothing and a fire sat
// on a floor it did not colour.
//
// A handful of point lights, shared by every material that takes them (the
// map's in materials.js, the players' in playerModels.js). Each is diffuse
// only and casts no shadow: a shadow map per light, redrawn per flash, costs
// far more than these are worth. What a shadow would mostly do is stop a fire
// lighting the room on the other side of the wall it burns against, and that
// part is done with eighteen numbers per light instead (`reach`, below): how
// far the light gets in each of sixteen directions around it before a wall,
// and how far above and below it the ceiling and the floor are.
//
// (Six numbers, one per axis and blended by direction, was the first form.
// It let a fire in a corridor light the rooms on both sides of it: a
// direction half way between "along the corridor" and "into the wall" got
// half of the corridor's length.)
//
// Uniforms, all in the render group. A uniform of a material's own that
// changes every frame costs every static map batch its fast path
// (threePatches.js patchStaticRefresh); the render group is uploaded once per
// shader per render call and the fast path keeps it current. And single
// uniforms rather than an array: an array is a buffer binding of its own.
//
// With no light on, a surface pays for one comparison (`count > 0`).
//
// Scene coordinates throughout (x, y up, z), units.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { Fn, If, abs, atan2, clamp, dot, float, floor, length, max, renderGroup, uniform, vec3, vec4 } from 'three/webgpu';
import { createRayWorld } from './rayWorld.js';
import { sceneToSource, sourceToScene } from '../../shared/sim3d/units.js';

/** How many can light a frame. The brightest for the camera win (see `update`). */
export const MAX_DYNAMIC_LIGHTS = 6;

/**
 * How far past the first wall a light still reaches, units. Not zero: the
 * wall's own surface has to be lit, and the rays that measure the distance
 * are few.
 */
const REACH_PAD = 24;

/** Directions around the light its reach is measured in. A multiple of 4. */
export const REACH_RING = 16;

/** A reach: REACH_RING distances round the light, then up, then down. */
export const REACH_SIZE = REACH_RING + 2;

/**
 * Each direction is tried level and tilted up by these, and the furthest of
 * them counts: a wall stops all three at the same distance, while a crate, a
 * kerb or a flight of stairs stops the level one and lets a tilted one over,
 * and none of those is the end of a room.
 */
const REACH_TILTS = [0, (15 * Math.PI) / 180, (30 * Math.PI) / 180];
/** The quick form, for a gunshot: fewer rays. */
const REACH_TILTS_QUICK = [0, (25 * Math.PI) / 180];

/**
 * The floor and the ceiling may fall or rise this much per unit away from the
 * light and still be lit: a street that slopes, stairs going down.
 */
const REACH_SLOPE = 0.5;

/** A gunshot's reach is kept this long for the next shot from the same spot, seconds and units. */
const NEAR_SECONDS = 1.5;
const NEAR_CELL = 32;

/** How far round a surface the light wraps: 0 is a point source's hard N·L. */
const WRAP = 0.3;

/** Rays up and down when a light's reach is measured: the axis, and four leaning off it. */
const REACH_LEAN = 0.45;

const OPEN = 1e6;

const _v = new THREE.Vector3();
const _a = { x: 0, y: 0, z: 0 };
const _b = { x: 0, y: 0, z: 0 };

/**
 * @typedef {object} LightSpec
 * @property {number} x @property {number} y @property {number} z  scene position
 * @property {number} r @property {number} g @property {number} b  linear colour
 * @property {number} intensity  irradiance at `falloff` units from the light, in the sun's units
 * @property {number} radius     nothing is lit past this
 * @property {number} [falloff]  the distance `intensity` is stated at (default 48)
 * @property {Float32Array|number[]|null} [reach]  REACH_SIZE distances, see `measureReach`; null lights through walls
 */

export class DynamicLights {
  /**
   * @param {object} [o]
   * @param {() => object|null} [o.getCollider]  the map's collision (MapPack.collider), for `reach`
   * @param {() => object|null} [o.getMovers]    doors (interactives.movers)
   * @param {(from:{x,y,z}, dir:{x,y,z}, max:number) => number} [o.cast]  instead of those two: distance to the first wall along a ray, scene frame, or `max`
   */
  constructor({ getCollider = null, getMovers = null, cast = null } = {}) {
    this.getCollider = getCollider;
    this.getMovers = getMovers;
    this._collider = null;
    this._world = null;
    this.cast = cast || (getCollider ? (from, dir, far) => this._castWorld(from, dir, far) : null);
    this.count = uniform(0).setGroup(renderGroup);
    this.slots = Array.from({ length: MAX_DYNAMIC_LIGHTS }, () => ({
      /** xyz position, w = 1 / radius². */
      position: uniform(new THREE.Vector4(0, 0, 0, 1)).setGroup(renderGroup),
      /** rgb colour × intensity × falloff², w = falloff². */
      color: uniform(new THREE.Vector4(0, 0, 0, 1)).setGroup(renderGroup),
      /** Reach round the light, REACH_RING distances, four to a vector. */
      ring: Array.from({ length: REACH_RING / 4 }, () => uniform(new THREE.Vector4(OPEN, OPEN, OPEN, OPEN)).setGroup(renderGroup)),
      /** Reach up and down. */
      vertical: uniform(new THREE.Vector2(OPEN, OPEN)).setGroup(renderGroup)
    }));
    /** Gunshots' reaches by where they were fired from (see `reachNear`). */
    this._near = new Map();
    this._time = 0;
    /** Flashes: lights with a lifetime of their own, on the wall clock. */
    this._flashes = [];
    /** Things that are asked every frame what they are emitting (a fire, a blast). */
    this._sources = new Set();
    this._frame = [];
    this._pool = [];
    this.on = true;
    /** Scale on everything, for tuning. */
    this.gain = 1;
    this._node = null;
  }

  /**
   * A light that starts now and dies on its own.
   *
   * @param {LightSpec & {duration:number, attack?:number}} spec  `duration` seconds in all, `attack` of them rising
   */
  flash(spec) {
    if (!this.on || !(spec.intensity > 0) || !(spec.duration > 0)) return null;
    const f = { ...spec, age: 0 };
    if (f.reach === undefined) f.reach = this.measureReach(f.x, f.y, f.z, f.radius);
    this._flashes.push(f);
    // A long burst of automatic fire in a crowd: the oldest are over anyway.
    if (this._flashes.length > 48) this._flashes.shift();
    return f;
  }

  /**
   * The map as light sees it: what is drawn and solid, the same set a
   * flashbang is traced against (rayWorld.js `flash`).
   */
  _castWorld(from, dir, far) {
    const c = this.getCollider?.() || null;
    const m = this.getMovers?.() || null;
    if (c !== this._collider || m !== this._movers) {
      this._collider = c;
      this._movers = m;
      this._world = c ? createRayWorld(c, m, { flash: true, Ray: THREE.Ray }) : null;
    }
    if (!this._world) return far;
    const a = sceneToSource(from.x, from.y, from.z);
    const b = sceneToSource(from.x + dir.x * far, from.y + dir.y * far, from.z + dir.z * far);
    _a.x = a[0];
    _a.y = a[1];
    _a.z = a[2];
    _b.x = b[0];
    _b.y = b[1];
    _b.z = b[2];
    const hit = this._world.trace(_a, _b);
    return hit ? hit.distance : far;
  }

  /**
   * Something that emits for as long as it likes. `emit(push, lights)` is
   * called once a frame and calls `push(spec)` for each light it has on.
   *
   * @returns {() => void} remove it
   */
  addSource(emit) {
    this._sources.add(emit);
    return () => this._sources.delete(emit);
  }

  /**
   * How far a light at this point reaches before a wall: REACH_RING
   * horizontal distances round it (direction k is k / REACH_RING of a turn
   * from +x toward +z), then the distance up to the ceiling and down to the
   * floor. Null without a way to ask.
   *
   * @param {number} radius  nothing is looked for past it
   * @param {Float32Array} [out]
   * @param {{quick?: boolean}} [o]  fewer rays, for something brief
   */
  measureReach(x, y, z, radius, out = null, { quick = false } = {}) {
    if (!this.cast) return null;
    const reach = out || new Float32Array(REACH_SIZE);
    const from = { x, y, z };
    const dir = { x: 0, y: 0, z: 0 };
    const cast = (far) => {
      try {
        const hit = this.cast(from, dir, far);
        if (Number.isFinite(hit)) return Math.min(far, Math.max(0, hit));
      } catch {
        /* no world yet */
      }
      return far;
    };
    const tilts = quick ? REACH_TILTS_QUICK : REACH_TILTS;
    for (let k = 0; k < REACH_RING; k++) {
      const az = (k / REACH_RING) * Math.PI * 2;
      const cx = Math.cos(az);
      const cz = Math.sin(az);
      let best = 0;
      for (let t = 0; t < tilts.length && best < radius; t++) {
        const c = Math.cos(tilts[t]);
        dir.x = cx * c;
        dir.y = Math.sin(tilts[t]);
        dir.z = cz * c;
        // As far along the ground as the radius, however tilted.
        const far = radius / c;
        const d = cast(far);
        best = Math.max(best, d >= far ? radius : d * c);
      }
      reach[k] = best;
    }
    // Up and down: five rays each, averaged, so a beam is not a ceiling.
    for (let a = 0; a < 2; a++) {
      const ay = a === 0 ? 1 : -1;
      let sum = 0;
      const n = quick ? 1 : 5;
      for (let k = 0; k < n; k++) {
        const s = k === 0 ? 0 : REACH_LEAN;
        _v.set(k === 1 ? s : k === 2 ? -s : 0, ay, k === 3 ? s : k === 4 ? -s : 0).normalize();
        dir.x = _v.x;
        dir.y = _v.y;
        dir.z = _v.z;
        sum += cast(radius);
      }
      reach[REACH_RING + a] = sum / n;
    }
    return reach;
  }

  /**
   * The reach of something brief at this point: the quick measure, kept for a
   * moment by where it was taken, so a spray from one spot casts its rays once.
   */
  reachNear(x, y, z, radius) {
    if (!this.cast) return null;
    const key = `${Math.round(x / NEAR_CELL)},${Math.round(y / NEAR_CELL)},${Math.round(z / NEAR_CELL)},${Math.round(radius)}`;
    const now = this._time;
    const had = this._near.get(key);
    if (had && now - had.at < NEAR_SECONDS) return had.reach;
    if (this._near.size > 64) this._near.clear();
    const reach = this.measureReach(x, y, z, radius, had?.reach || null, { quick: true });
    this._near.set(key, { reach, at: now });
    return reach;
  }

  /**
   * Age the flashes, ask the sources, and put the lights that matter most to
   * this camera into the uniforms.
   *
   * @param {number} dt seconds
   * @param {THREE.Camera} [camera]
   */
  update(dt, camera = null) {
    const frame = this._frame;
    for (const s of frame) this._pool.push(s);
    frame.length = 0;
    this._time += Math.max(0, dt || 0);
    if (this.on) {
      for (let i = this._flashes.length - 1; i >= 0; i--) {
        const f = this._flashes[i];
        f.age += dt;
        if (f.age >= f.duration) {
          this._flashes.splice(i, 1);
          continue;
        }
        const attack = f.attack || 0;
        const k = f.age < attack ? f.age / attack : 1 - (f.age - attack) / Math.max(1e-4, f.duration - attack);
        // Squared on the way down: a flash is mostly gone long before it is over.
        this._push(f, k * k);
      }
      const push = (spec) => this._push(spec, 1);
      for (const emit of this._sources) {
        try {
          emit(push, this);
        } catch (e) {
          if (!this._warned) {
            this._warned = true;
            console.warn('cs3d: a light source failed', e);
          }
        }
      }
    }
    // Brightest for the camera first: what it would add at the camera's own
    // distance, more or less.
    if (frame.length > MAX_DYNAMIC_LIGHTS && camera) {
      const c = camera.position;
      for (const s of frame) {
        const dx = s.x - c.x;
        const dy = s.y - c.y;
        const dz = s.z - c.z;
        s.score = (s.power * s.radius * s.radius) / (dx * dx + dy * dy + dz * dz + s.radius * s.radius);
      }
      frame.sort((a, b) => b.score - a.score);
    }
    const n = Math.min(frame.length, MAX_DYNAMIC_LIGHTS);
    for (let i = 0; i < n; i++) {
      const s = frame[i];
      const slot = this.slots[i];
      const f2 = s.falloff * s.falloff;
      slot.position.value.set(s.x, s.y, s.z, 1 / (s.radius * s.radius));
      slot.color.value.set(s.r * s.power * f2, s.g * s.power * f2, s.b * s.power * f2, f2);
      const r = s.reach && s.reach.length >= REACH_SIZE ? s.reach : null;
      for (let q = 0; q < slot.ring.length; q++) {
        if (r) slot.ring[q].value.set(r[q * 4], r[q * 4 + 1], r[q * 4 + 2], r[q * 4 + 3]);
        else slot.ring[q].value.set(OPEN, OPEN, OPEN, OPEN);
      }
      slot.vertical.value.set(r ? r[REACH_RING] : OPEN, r ? r[REACH_RING + 1] : OPEN);
    }
    this.count.value = n;
    return n;
  }

  _push(spec, scale) {
    const power = (spec.intensity || 0) * scale * this.gain;
    if (!(power > 1e-4) || !(spec.radius > 1)) return;
    const s = this._pool.pop() || {};
    s.x = spec.x;
    s.y = spec.y;
    s.z = spec.z;
    s.r = spec.r ?? 1;
    s.g = spec.g ?? 1;
    s.b = spec.b ?? 1;
    s.power = power;
    s.radius = spec.radius;
    s.falloff = spec.falloff || 48;
    s.reach = spec.reach || null;
    s.score = 0;
    this._frame.push(s);
  }

  /** Lights on in the last `update`, for the debug overlay and the tests. */
  get active() {
    return this.count.value;
  }

  /**
   * TSL: `(position, normal) => vec3`, the irradiance these lights put on a
   * surface point, both in world space. One function for every material, so
   * the map and the players can never disagree about a light.
   *
   * A WGSL function of its own (`setLayout`): three builds a layout function
   * once and every shader calls it. Inline, the six unrolled lights were
   * rebuilt inside each of a map's ~200 batch shaders, about a fifth of every
   * one's code and of the time spent building it. The slots go in as
   * arguments: a uniform read inside a shared function would only be declared
   * in the first shader that happened to build it.
   */
  get irradiance() {
    if (this._node) return this._node;
    const per = 3 + this.slots[0].ring.length;
    const inputs = [
      { name: 'dlPosition', type: 'vec3' },
      { name: 'dlNormal', type: 'vec3' },
      { name: 'dlCount', type: 'float' }
    ];
    const args = [this.count];
    this.slots.forEach((s, i) => {
      inputs.push({ name: `dlPos${i}`, type: 'vec4' }, { name: `dlColor${i}`, type: 'vec4' });
      args.push(s.position, s.color);
      s.ring.forEach((r, q) => {
        inputs.push({ name: `dlRing${i}_${q}`, type: 'vec4' });
        args.push(r);
      });
      inputs.push({ name: `dlVertical${i}`, type: 'vec2' });
      args.push(s.vertical);
    });
    const fn = Fn(([positionIn, normalIn, count, ...rest]) => {
      const slot = (i) => ({
        position: rest[i * per],
        color: rest[i * per + 1],
        ring: rest.slice(i * per + 2, i * per + per - 1),
        vertical: rest[i * per + per - 1]
      });
      // (Arguments are worked out at the call, before any branch here. Inline,
      // the normal had to be pinned to a var at the top: first used inside
      // `if (count > 0)`, it was only ever computed with a light on, and with
      // none the sun lit every floor with a normal of zero.)
      const position = positionIn.toVar();
      const normal = normalIn.toVar();
      const total = vec3(0).toVar();
      // Nested, so a frame with nothing on tests `count` once and a frame with
      // one light on tests it twice.
      const light = (i) => {
        If(count.greaterThan(i), () => {
          const s = slot(i);
          const to = s.position.xyz.sub(position).toVar();
          const d2 = dot(to, to).toVar();
          const d = d2.sqrt().toVar();
          // Off at the radius, smoothly: (1 − (d/r)⁴)².
          const edge = d2.mul(s.position.w);
          const window = clamp(float(1).sub(edge.mul(edge)), 0, 1);
          // Inverse square, stated at the falloff distance: colour.rgb is
          // already × falloff².
          const fall = float(1).div(d2.add(s.color.w));
          // Wrapped a little: a fire is a body of flame and a flash a ball of
          // gas, not points, and a floor a point would light edge-on is lit
          // from above by the rest of it.
          const facing = max(dot(normal, to).div(d.max(1e-3)).add(WRAP).div(1 + WRAP), 0);
          // The walls (see the header). Round the light: its reach in the
          // two measured directions this point lies between, mixed, against
          // how far out the point is; a short fade past it.
          const out = to.negate().toVar();
          const flat = length(out.xz).toVar();
          const turn = atan2(out.z, out.x.add(1e-6)).mul(REACH_RING / (Math.PI * 2)).toVar();
          const wall = float(0).toVar();
          for (let q = 0; q < s.ring.length; q++) {
            // 1 at a direction's own angle, 0 at its neighbours', round the turn.
            const t = turn.sub(vec4(q * 4, q * 4 + 1, q * 4 + 2, q * 4 + 3)).div(REACH_RING).toVar();
            const near = abs(t.sub(floor(t.add(0.5)))).mul(REACH_RING);
            wall.addAssign(dot(max(float(1).sub(near), 0), s.ring[q]));
          }
          const sides = clamp(wall.add(REACH_PAD).sub(flat).div(REACH_PAD), 0, 1);
          // Above and below: the ceiling and the floor, each allowed to slope
          // away.
          const slack = flat.mul(REACH_SLOPE).add(REACH_PAD);
          const above = clamp(s.vertical.x.add(slack).sub(out.y).div(REACH_PAD), 0, 1);
          const below = clamp(s.vertical.y.add(slack).add(out.y).div(REACH_PAD), 0, 1);
          const open = sides.mul(above).mul(below);
          total.addAssign(s.color.xyz.mul(window.mul(window).mul(fall).mul(facing).mul(open)));
          if (i + 1 < MAX_DYNAMIC_LIGHTS) light(i + 1);
        });
      };
      light(0);
      return total;
    }).setLayout({ name: 'cs3dDynamicLights', type: 'vec3', inputs });
    this._node = (position, normal) => fn(position, normal, ...args);
    return this._node;
  }

  clear() {
    this._flashes.length = 0;
    this._near.clear();
    this.count.value = 0;
  }

  dispose() {
    this.clear();
    this._sources.clear();
  }
}

/**
 * A gunshot's light. `[guessed]`: set by eye, like the grenades' (nadeEffects.js
 * `pushLights`).
 */
const MUZZLE_LIGHT = { color: [1, 0.74, 0.4], intensity: 3, radius: 300, falloff: 40, seconds: 0.07 };

/** How much flash a weapon makes next to a rifle. A suppressor hides nearly all of it. */
function muzzleScale(weapon) {
  const w = String(weapon || '')
    .toLowerCase()
    .replace(/^weapon_/, '');
  if (w.includes('silencer')) return 0.18;
  if (['awp', 'ssg08', 'scar20', 'g3sg1', 'nova', 'xm1014', 'mag7', 'sawedoff', 'deagle', 'revolver', 'negev', 'm249'].includes(w)) return 1.35;
  if (['glock', 'hkp2000', 'p250', 'fiveseven', 'tec9', 'cz75a', 'elite', 'mac10', 'mp9', 'mp7', 'mp5sd', 'ump45', 'p90', 'bizon'].includes(w)) {
    return w === 'mp5sd' ? 0.18 : 0.8;
  }
  return 1;
}

/**
 * Light the surroundings for one shot.
 *
 * @param {DynamicLights|null} lights
 * @param {{x:number,y:number,z:number}} at  the muzzle, SOURCE frame
 * @param {string} [weapon]
 * @param {{x:number,y:number,z:number}} [eye]  the shooter's eye, SOURCE frame.
 *   The muzzle is a point ahead of it, and with a face against a wall that
 *   point is inside the wall: the light is then held on the shooter's side.
 */
export function muzzleFlash(lights, at, weapon = '', eye = null) {
  if (!lights || !at) return;
  let [x, y, z] = sourceToScene(at.x, at.y, at.z);
  if (eye && lights.cast) {
    const [ex, ey, ez] = sourceToScene(eye.x, eye.y, eye.z);
    const dx = x - ex;
    const dy = y - ey;
    const dz = z - ez;
    const len = Math.hypot(dx, dy, dz);
    if (len > 1e-3) {
      let hit = len;
      try {
        hit = lights.cast({ x: ex, y: ey, z: ez }, { x: dx / len, y: dy / len, z: dz / len }, len);
      } catch {
        /* no world yet */
      }
      if (Number.isFinite(hit) && hit < len) {
        const k = Math.max(0, hit - 3) / len;
        x = ex + dx * k;
        y = ey + dy * k;
        z = ez + dz * k;
      }
    }
  }
  lights.flash({
    x,
    y,
    z,
    r: MUZZLE_LIGHT.color[0],
    g: MUZZLE_LIGHT.color[1],
    b: MUZZLE_LIGHT.color[2],
    intensity: MUZZLE_LIGHT.intensity * muzzleScale(weapon),
    radius: MUZZLE_LIGHT.radius,
    falloff: MUZZLE_LIGHT.falloff,
    duration: MUZZLE_LIGHT.seconds,
    reach: lights.reachNear(x, y, z, MUZZLE_LIGHT.radius)
  });
}
