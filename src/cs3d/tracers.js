// ---------------------------------------------------------------------------
// src/cs3d/tracers.js
// The streak a bullet leaves in the air, as CS2 draws it.
//
// Everything here is off `particles/weapons/cs_weapon_fx/weapon_tracers_*.vpcf`,
// which is a one-particle system moved between two control points, and the
// numbers in it are more specific than they look:
//
//   20500 u/s      `C_INIT_MoveBetweenPoints`. A tracer crosses A-long on Dust
//                  in about 0.15 s, which is why a spray reads as a stream of
//                  separate streaks and not a laser.
//   1200 units     `C_OP_RenderTrails.m_flMaxLength`. The streak is a TAIL,
//                  not a line from the muzzle: it is at most 1200 units long
//                  and the rest of the path behind it has already gone.
//   0.2 → 0.3      `C_OP_FadeAndKillForTracers` fades the thing IN over the
//                  first fifth of its flight. A bullet does not flash in your
//                  own face; it appears once it is away from you. Same op
//                  fades it out over the last 5%.
//   0.8 → 1.2      `C_OP_DistanceToTransform`. It scales field 10, the TRAIL
//                  LENGTH, not the radius; the renderer's 1200 cap is shorter
//                  than any length it produces, so it changes nothing drawn.
//   0.75 → 2 ‰     `C_OP_RenderTrails.m_flMinSize` / `m_flMaxSize`: the
//                  ribbon's half-width is clamped to that share of the screen,
//                  at each end. That is why a CS2 tracer is a thin line of a
//                  few pixels however close it passes: your own, leaving the
//                  gun a hand's width from the eye, never fans out.
//   0.63 → 0.69    `C_INIT_InitFloat` into field 7: each tracer's alpha.
//   colour         The texture is grey; `SPRITECARD_TEXTURE_1D_COLOR_LOOKUP`
//                  maps its value through a gradient (red-orange up to 0.38,
//                  orange at 0.47, white at 1) and the value is also the alpha,
//                  so the core is white-hot and the edges a faint orange.
//   every Nth      `m_nTracerFrequency` on the weapon — 3 on the rifles, 1 on
//                  the pistols and the AWP, 0 on the silenced weapons, which is
//                  why an MP5-SD leaves none at all. The M4A1-S and USP-S have
//                  two values, [3, 0] and [1, 0], the second with the silencer
//                  on, which is how they are played. CS2 then overrides the
//                  period: see FREQUENCY_OVERRIDE.
//
// The ribbon is built on the CPU, once a frame, for every live tracer: at most
// a few dozen quads, camera-facing, into one buffer and one draw. Doing it in
// a shader would need a per-instance path and buy nothing at this count.
//
// The one number with no source behind it is the ribbon's world WIDTH between
// the two screen clamps: the radius the particle carries is not set anywhere
// in the system, so it is the definition's default, which VRF does not print.
// `RADIUS` below is dialled to the streak CS2 draws and marked `[verify]`;
// within about 400 units the max clamp decides and it does not matter.
//
// Time: a streak's clock is whatever `update(dt)` is given. The replay viewer
// gives it the DEMO's step, so pausing holds a tracer in the air and slow
// motion slows it, as the game's own demo playback does.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { attribute, float, mix, pow, texture, uv, vec2, vec3 } from 'three/webgpu';
import { sourceToScene } from '../../shared/sim3d/units.js';

/** How many streaks may be in the air at once. */
const MAX_TRACERS = 64;

/**
 * `cl_tracer_frequency_override`, and the one place CS2 and CS:GO differ here.
 *
 * CS:GO left it at −1, so a rifle drew a streak on every third bullet and the
 * first shot of a spray never had one. CS2 ships it at 1: EVERY bullet is a
 * tracer, from every weapon that has one at all. That is a visible change and
 * it is the game being replicated, so 1 it is; −1 falls back to the weapon's
 * own `m_nTracerFrequency` and gives the old behaviour.
 */
const FREQUENCY_OVERRIDE = 1;

/**
 * `m_flFinalTextureScaleU = 5` on the renderer's spark texture. Read here as
 * the texture blown up five times across the ribbon, about its middle: the
 * streak's width is the middle fifth of `spark`, which is its white core
 * (the texture is 32 px across with the core in about 6 of them). Drawn
 * across the whole texture, a streak a few pixels wide sampled only its
 * faint red edges and came out as a dark hairline. [my reading of the field]
 */
const CORE_SCALE_U = 5;

/** [verify] Ribbon half-width, Source units. See the header. */
const RADIUS = 1.2;

/**
 * The clamp on that width, as a fraction of the frame's HEIGHT at each end's
 * own distance — `C_OP_RenderTrails.m_flMinSize` / `m_flMaxSize` (the bullets
 * manifest carries both; these are the fallbacks). The floor keeps a streak
 * 3000 units out from going thinner than a pixel and strobing; the ceiling
 * keeps one passing close to the eye a line instead of a fan.
 *
 * A fraction of the frame rather than a pixel count, so it needs the field of
 * view and the distance but not the resolution: the same streak covers the
 * same share of the screen at 1080p and at 4K, which is what the particle
 * system's own units mean.
 */
const MIN_SCREEN = 0.00075;
const MAX_SCREEN = 0.002;

/**
 * NOT CS2. Seconds a streak stays up after its head arrives, fading out while
 * the tail keeps closing on the impact. CS2 kills the streak over the last 5%
 * of the flight, which at duel range (500-1500 units, 25-75 ms of flight) is
 * one to three frames: in Map Practice duels nobody saw their own tracers or
 * the bots'. 0 restores the game's timing.
 */
export const TRACER_LINGER = 0.09;

/** `C_INIT_InitFloat` → field 7: a tracer's alpha, uniform in this range. */
const ALPHA_RANGE = [0.627451, 0.686275];

/**
 * The colour lookup, sRGB 0..1: [texture value, colour]. Below the first stop
 * the first colour holds.
 */
const GRADIENT = [
  [0.377261, [255 / 255, 68 / 255, 21 / 255]],
  [0.470284, [255 / 255, 165 / 255, 0]],
  [1, [1, 1, 1]]
];

const _camPos = new THREE.Vector3();
const _side = new THREE.Vector3();
const _toCam = new THREE.Vector3();
const _head = new THREE.Vector3();
const _tail = new THREE.Vector3();
const _mid = new THREE.Vector3();

/**
 * Bullet streaks.
 *
 * @example
 *   const tracers = new Tracers({ assets, camera });
 *   tracers.attach(pack.world);
 *   tracers.fire({ from: muzzleSource, to: impactSource, weapon, shotIndex });
 *   tracers.update(dt);
 */
export class Tracers {
  /**
   * @param {object} o
   * @param {import('./bulletPack.js').BulletAssets} o.assets
   * @param {THREE.Camera} o.camera
   * @param {boolean} [o.enabled]
   */
  constructor({ assets, camera, enabled = true, linger = TRACER_LINGER }) {
    this.linger = Math.max(0, Number(linger) || 0);
    this.assets = assets;
    this.camera = camera;
    this.enabled = enabled;
    this.root = new THREE.Group();
    this.root.name = 'tracers';
    this.live = [];
    this.mesh = null;
    this._geo = null;
    /** Rolling count of shots per weapon, for `m_nTracerFrequency`. */
    this._shots = new Map();
  }

  attach(parent) {
    if (parent && this.root.parent !== parent) parent.add(this.root);
    return this;
  }

  _build() {
    if (this.mesh || !this.assets?.ready || !this.assets.manifest?.tracer) return this.mesh;
    const g = new THREE.BufferGeometry();
    // Six vertices a quad: no index, because the buffer is rewritten whole
    // every frame anyway and an index would be one more upload.
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAX_TRACERS * 6 * 3), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(MAX_TRACERS * 6 * 2), 2));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(MAX_TRACERS * 6 * 3), 3));
    // Static usage: the writer flags needsUpdate itself, and r169's WebGPU
    // backend re-uploads a DynamicDrawUsage buffer whole on every pass that
    // draws it, changed or not.
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    const mat = new THREE.MeshBasicNodeMaterial({
      transparent: true,
      // Additive, like every hot streak in the game: a tracer over a dark wall
      // is light added to it, and one crossing a smoke does not punch a hole.
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      toneMapped: false,
      fog: false
    });
    // Written out rather than left to `map` + `vertexColors`, because the two
    // together on a node material are a guess about which of them wins.
    // The per-vertex value is the streak's fade, and it multiplies the colour
    // rather than the alpha: under additive blending that is what makes a
    // fading tracer go dim instead of going grey.
    //
    // The colour is the game's lookup: the grey texture's value (as authored,
    // so the sampled linear value is taken back through the display curve)
    // picks a colour off GRADIENT, and the same value is the alpha
    // (SPRITECARD_TEXTURE_CHANNEL_MIX_RGBA_RGBALPHA). Additive, so alpha is a
    // multiplier on the light added.
    const tex = texture(this.assets.tracer, vec2(uv().x.sub(0.5).div(CORE_SCALE_U).add(0.5), uv().y));
    const v = pow(tex.r.max(0), float(1 / 2.2));
    const [[p0, c0], [p1, c1], [p2, c2]] = GRADIENT;
    const low = mix(vec3(...c0), vec3(...c1), v.sub(p0).div(p1 - p0).clamp(0, 1));
    const srgb = mix(low, vec3(...c2), v.sub(p1).div(p2 - p1).clamp(0, 1));
    const linear = pow(srgb, vec3(2.2));
    mat.colorNode = linear.mul(v).mul(attribute('color', 'vec3'));
    mat.opacityNode = float(1);
    this._geo = g;
    this.mesh = new THREE.Mesh(g, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    this.mesh.name = 'tracers';
    this.root.add(this.mesh);
    return this.mesh;
  }

  /**
   * Does this shot get a streak?
   *
   * `m_nTracerFrequency` is a period: 3 means one bullet in three, counted per
   * weapon from the first shot fired with it, so the pattern is stable rather
   * than re-rolled. 0 means the weapon has no tracer at all.
   */
  wants(weapon) {
    // A weapon with no tracer at all still has none: the override changes the
    // PERIOD, not whether the weapon draws one.
    if (!(weapon?.tracerFrequency ?? 0)) return false;
    // Nor does a silenced M4A1-S or USP-S: the pack keeps the first of their
    // two values (silencer off), and both are played silenced.
    if (/_silencer$/.test(weapon?.name || '')) return false;
    const freq = FREQUENCY_OVERRIDE >= 0 ? FREQUENCY_OVERRIDE : weapon.tracerFrequency;
    if (!freq) return false;
    const name = weapon.name || '?';
    const n = this._shots.get(name) || 0;
    this._shots.set(name, n + 1);
    return n % freq === 0;
  }

  /**
   * Send one down the line.
   *
   * @param {object} o
   * @param {{x,y,z}} o.from   the muzzle, SOURCE frame
   * @param {{x,y,z}} o.to     where the bullet stopped, SOURCE frame
   * @param {object} [o.weapon] the weapons-pack row, for its tracer frequency
   * @param {boolean} [o.force] draw regardless of frequency
   * @param {number} [o.age]   seconds of flight already behind it when the next
   *   `update` runs, before that update's own `dt` is added. Negative is fine:
   *   the replay viewer launches a shot fired part-way into a frame this way.
   */
  fire({ from, to, weapon = null, force = false, age = 0 }) {
    if (!this.enabled) return false;
    if (!this._build()) return false;
    if (!force && weapon && !this.wants(weapon)) return false;

    const t = this.assets.manifest.tracer;
    const a = sourceToScene(from.x, from.y, from.z);
    const b = sourceToScene(to.x, to.y, to.z);
    const start = new THREE.Vector3(a[0], a[1], a[2]);
    const end = new THREE.Vector3(b[0], b[1], b[2]);
    const dist = start.distanceTo(end);
    if (!(dist > 1)) return false;

    if (this.live.length >= MAX_TRACERS) this.live.shift();
    this.live.push({
      start,
      dir: end.clone().sub(start).multiplyScalar(1 / dist),
      dist,
      t: Number.isFinite(age) ? age : 0,
      speed: t.speed || 20500,
      len: t.maxLength || 1200,
      grow: Number(t.lengthFadeIn) > 0 ? Number(t.lengthFadeIn) : 0,
      fadeIn: [t.fadeInAt ?? 0.2, (t.fadeInAt ?? 0.2) + 0.1],
      fadeOut: t.fadeOutAt ?? 0.95,
      alpha: ALPHA_RANGE[0] + (ALPHA_RANGE[1] - ALPHA_RANGE[0]) * Math.random(),
      minSize: Number(t.minSize) > 0 ? Number(t.minSize) : MIN_SCREEN,
      maxSize: Number(t.maxSize) > 0 ? Number(t.maxSize) : MAX_SCREEN
    });
    return true;
  }

  /** Advance every streak and rebuild the ribbon. */
  update(dt) {
    // Compile the ribbon material once lighting/assets exist, not on the
    // first shot — same hitch class as the first grenade before SmokePass.warm.
    if (!this.mesh) this._build();
    if (!this.mesh) return;
    for (let i = this.live.length - 1; i >= 0; i--) {
      const s = this.live[i];
      s.t += dt;
      // Gone once the HEAD has arrived and the tail has caught up with it.
      // With a linger, also gone once that has run out after the arrival.
      if (s.t * s.speed - lengthAt(s) > s.dist) this.live.splice(i, 1);
      else if (this.linger > 0 && s.t - s.dist / s.speed > this.linger) this.live.splice(i, 1);
    }
    this._rebuild();
  }

  _rebuild() {
    const g = this._geo;
    const P = g.getAttribute('position').array;
    const U = g.getAttribute('uv').array;
    const C = g.getAttribute('color').array;
    this.camera.getWorldPosition(_camPos);
    const fov = (this.camera.fov || 90) * (Math.PI / 180);
    // World units per screen fraction, per unit of distance: the ribbon's
    // width clamp in the world is whatever minSize / maxSize work out to there.
    const perFraction = 2 * Math.tan(fov / 2);

    let v = 0;
    for (const s of this.live) {
      const travelled = s.t * s.speed;
      const headAt = Math.min(travelled, s.dist);
      const tailAt = Math.max(0, Math.min(travelled - lengthAt(s), s.dist));
      if (headAt - tailAt < 1) continue;

      // Fade in over the first fifth of the flight, out over the last 5%:
      // `C_OP_FadeAndKillForTracers`, in the units it counts in (fraction of
      // the way there).
      const u = headAt / s.dist;
      let alpha = s.alpha * smoothstep(s.fadeIn[0], s.fadeIn[1], u);
      if (this.linger > 0) {
        // TRACER_LINGER: full strength in flight, then out over the linger.
        const since = s.t - s.dist / s.speed;
        if (since > 0) alpha *= 1 - since / this.linger;
      } else if (u > s.fadeOut) alpha *= 1 - (u - s.fadeOut) / (1 - s.fadeOut);
      if (alpha <= 0.001) continue;

      _head.copy(s.start).addScaledVector(s.dir, headAt);
      _tail.copy(s.start).addScaledVector(s.dir, tailAt);
      _mid.addVectors(_head, _tail).multiplyScalar(0.5);

      // No fade by distance from the camera. The pack's `nearFade` (180) is
      // `C_INIT_DistanceToCPInit`, which writes field 1, the particle's
      // LIFETIME, not its alpha; read as an alpha it dimmed your own streak
      // for most of its flight and every streak coming at you as it arrived.

      // Face the camera: the ribbon's width runs perpendicular to both the
      // flight and the line of sight, which is what keeps a streak coming
      // straight at you from collapsing to a point.
      _toCam.subVectors(_camPos, _mid);
      _side.crossVectors(s.dir, _toCam);
      if (_side.lengthSq() < 1e-8) continue;
      _side.normalize();

      // The world width, clamped to the renderer's screen share at EACH end's
      // own distance: a streak from your own gun is a line at the muzzle a
      // hand's width away and still a line where it lands.
      const widthAt = (p) => {
        const d = p.distanceTo(_camPos);
        return Math.min(Math.max(RADIUS, s.minSize * perFraction * d), s.maxSize * perFraction * d);
      };
      const wTail = widthAt(_tail);
      const wHead = widthAt(_head);

      // v runs 0 at the tail to 1 at the head — the spark texture tapers at
      // one end and that end is the bullet.
      const quad = [
        [_tail, wTail, -1, 0],
        [_tail, wTail, 1, 0],
        [_head, wHead, 1, 1],
        [_tail, wTail, -1, 0],
        [_head, wHead, 1, 1],
        [_head, wHead, -1, 1]
      ];
      for (const [p, w, sideSign, vv] of quad) {
        P[v * 3] = p.x + _side.x * w * sideSign;
        P[v * 3 + 1] = p.y + _side.y * w * sideSign;
        P[v * 3 + 2] = p.z + _side.z * w * sideSign;
        U[v * 2] = sideSign > 0 ? 1 : 0;
        U[v * 2 + 1] = vv;
        C[v * 3] = alpha;
        C[v * 3 + 1] = alpha;
        C[v * 3 + 2] = alpha;
        v++;
      }
      if (v + 6 > MAX_TRACERS * 6) break;
    }

    // Everything past the last streak is collapsed to the origin, where it is
    // a zero-area triangle and costs no fragments.
    if (v < MAX_TRACERS * 6) {
      P.fill(0, v * 3);
      C.fill(0, v * 3);
    }
    g.setDrawRange(0, v);
    for (const a of Object.values(g.attributes)) a.needsUpdate = true;
  }

  clear() {
    this.live.length = 0;
    this._shots.clear();
    if (this._geo) this._geo.setDrawRange(0, 0);
  }

  dispose() {
    this.mesh?.geometry.dispose();
    this.mesh?.material.dispose();
    this.root.removeFromParent();
    this.mesh = null;
    this._geo = null;
  }
}

/**
 * The streak's length now: `m_flLengthFadeInTime` (0.08 s) grows it from
 * nothing to `m_flMaxLength` (1200) over its first 0.08 s, so its tail
 * leaves the muzzle at once (at 20500 - 1200 / 0.08 = 5500 units a second)
 * instead of staying on the gun until the bullet is 1200 units out. Pinned
 * there, the streak's dim end lay right in front of the shooter's eye and,
 * that close, took up most of its length on screen.
 */
function lengthAt(s) {
  if (!(s.grow > 0)) return s.len;
  return s.len * Math.min(1, Math.max(0, s.t) / s.grow);
}

function smoothstep(a, b, x) {
  if (b <= a) return x >= b ? 1 : 0;
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
