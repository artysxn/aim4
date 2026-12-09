// ---------------------------------------------------------------------------
// src/cs3d/practiceAudio.js
// Map Practice's sound: the replay viewer's engine (demoAudio.js, the game's
// own samples played by the game's own event tables) told about what the
// player does live instead of what a demo recorded.
//
// The viewer learns of a sound by crossing it on a timeline; here every
// sound is "now", from the code that makes it happen: the trigger, the throw,
// the grenade's own physics step, the walking sim. What this file adds over
// demoAudio is the bookkeeping a live player needs and a demo does not:
//
//   footsteps    the game's own step timer for the player (footsteps.js
//                GameStepTimer): a step every 300 ms at a run, 400 ms under
//                220 u/s, none walking, on a ladder or in the air
//   jump, land   from the sim's take-off and touch-down, a landing as loud as
//                the fall was fast (footsteps.js landVolume)
//   bounces      the game blocks one grenade's Bounce event for 0.1 s and
//                ignores a roll; the sim reports every contact, so this gates
//   pull-out     the draw clip's own sound cues, as the clip on screen passes
//                them (the same reading the viewer does)
//
// Every own sound is played at the ear (`at` null), as the game plays the
// local player's. Positions for everything else are scene space, game units,
// y up: a Source point (x, y, z) is the scene point (x, z, -y).
//
// Browsers start audio only from a click or a key, so nothing exists until
// wake() is called from one; until then every call is a no-op.
// ---------------------------------------------------------------------------

import { DemoAudio } from './demoAudio.js';
import { GameStepTimer, landVolume } from './footsteps.js';
import { BOUNCE_MIN_SPEED } from './grenadeBounces.js';

/** Units off the source the four side rays aim at (see occlusionShare). */
const OCCLUSION_RADIUS = 24;

/**
 * The wall test demoAudio asks for, over a ray world of the map's light band
 * (createRayWorld with `flash: true`, the set a flashbang's line of sight
 * uses): the share of five paths from the ear to a sound that the map blocks.
 * One to the sound and four to points a little way off it, so a source half
 * round a corner is half muffled instead of flipping between clear and walled.
 * The same test the replay viewer runs (view3d occludedShare).
 *
 * Arguments arrive in scene space; the ray world speaks Source (x, -z, y).
 *
 * @param {{ trace(a: object, b: object): ({distance:number}|null) } | null} rays
 */
export function occlusionShare(rays) {
  if (!rays) return null;
  return (ear, src) => {
    const from = { x: ear.x, y: -ear.z, z: ear.y };
    const to = { x: src.x, y: -src.z, z: src.y };
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len = Math.hypot(dx, dy) || 1;
    const sx = (-dy / len) * OCCLUSION_RADIUS;
    const sy = (dx / len) * OCCLUSION_RADIUS;
    const points = [
      to,
      { x: to.x + sx, y: to.y + sy, z: to.z },
      { x: to.x - sx, y: to.y - sy, z: to.z },
      { x: to.x, y: to.y, z: to.z + OCCLUSION_RADIUS },
      { x: to.x, y: to.y, z: to.z - OCCLUSION_RADIUS }
    ];
    let blocked = 0;
    for (const p of points) {
      const far = Math.hypot(p.x - from.x, p.y - from.y, p.z - from.z);
      const hit = rays.trace(from, p);
      // A hit within a couple of units of the end is the floor under the source.
      if (hit && hit.distance < far - 2) blocked++;
    }
    return blocked / points.length;
  };
}

/** The event table's `block_duration` for a grenade's Bounce, seconds. */
const BOUNCE_GAP = 0.1;
/** Seconds a draw waits for its weapon to load before its sounds are given up. */
const DRAW_WAIT = 1;

export class PracticeAudio {
  /**
   * @param {{ volume?: () => number, base?: string }} [opts]
   *   volume: 0..1, read on wake and on setVolume()
   */
  constructor({ volume, base } = {}) {
    this._volume = typeof volume === 'function' ? volume : () => 1;
    this._base = base;
    /** @type {DemoAudio|null} */
    this.audio = null;
    this._occluded = null;
    this._steps = new GameStepTimer();
    this._falls = [];
    /** The pull-out being voiced: { weapon, next, seen, wait }. */
    this._draw = null;
    /** grenade sim -> clock time of its last bounce sound. */
    this._bounces = new WeakMap();
    /** Weapons asked for before the pack was up. */
    this._wanted = new Set();
  }

  /** A click or a key: create the context if this is the first, and resume it. */
  wake() {
    if (!this.audio) {
      this.audio = new DemoAudio(this._base ? { base: this._base } : {});
      this.audio.setOcclusionTest(this._occluded);
      if (this._wanted.size) this.audio.preload([...this._wanted]);
      if (this._surfaces) this.audio.preloadSurfaces(this._surfaces);
    }
    this.audio.setVolume(this._volume());
    this.audio.resume();
  }

  /** Follow the settings' volume (master x game). */
  setVolume() {
    this.audio?.setVolume(this._volume());
  }

  /** The tab is hidden: stop the clock. wake() starts it again. */
  pause() {
    this.audio?.pause();
  }

  /** `fn(ear, source)` in scene space, the blocked share 0..1 (see DemoAudio). */
  setOcclusionTest(fn) {
    this._occluded = typeof fn === 'function' ? fn : null;
    this.audio?.setOcclusionTest(this._occluded);
  }

  get live() {
    return Boolean(this.audio?.running);
  }

  /** Have these weapons' shots and pull-outs decoded before they are needed. */
  preload(weapons) {
    let grew = false;
    for (const w of weapons || []) {
      const n = String(w || '').replace(/^weapon_/, '');
      if (n && !this._wanted.has(n)) {
        this._wanted.add(n);
        grew = true;
      }
    }
    if (grew && this.audio) this.audio.preload([...this._wanted]);
  }

  /** Once per drawn frame, after the camera has moved. */
  listener(camera) {
    if (this.live) this.audio.syncListener(camera);
  }

  // ---- the player's own ---------------------------------------------------

  /** The trigger: one shot sound per pull, however many pellets it threw. */
  shot(weapon) {
    if (this.live) this.audio.shot(weapon, null);
  }

  /** The scope going up or coming down, by hand. */
  zoom(weapon, zoomingIn) {
    if (this.live) this.audio.zoom(weapon, zoomingIn);
  }

  /** A grenade leaving the hand. */
  thrown(type) {
    if (this.live) this.audio.thrown(type, null);
  }

  /**
   * Footfalls for one frame of the walking sim, on the game's own step timer
   * (footsteps.js GameStepTimer): when a step plays follows from how fast you
   * are going and for how long, exactly as it does in the game.
   *
   * @param {{ speed: number, dt: number, onGround: boolean, ducking: boolean, walking: boolean, off: boolean, side: string }} s
   *   speed: the whole velocity's length. off: dead, on a ladder, flying.
   */
  steps({ speed, dt, onGround, ducking, walking, off, side }) {
    const falls = this._steps.advance({ speed, dt, onGround, ducking, walking, off }, this._falls);
    if (!falls.length || !this.live) return;
    // Each one where it fell inside the frame that just went by: a frame late,
    // as everything here is, but spaced as the feet spaced them.
    for (const back of falls) this.audio.step(side, null, Math.max(0, dt - back));
  }

  /** Took off: the game plays the surface's footstep for it. */
  jump(side) {
    if (this.live) this.audio.jump(side, null);
  }

  /** Touched down at this downward speed, units/s. */
  land(fallSpeed) {
    const volume = landVolume(fallSpeed);
    // A landing you can hear is a step: the next one is a beat away.
    if (volume > 0) this._steps.landed();
    if (this.live) this.audio.land(null, 0, volume);
  }

  /** A weapon came out: voice its draw clip's cues as the clip plays. */
  startDraw(weapon) {
    this._draw = weapon ? { weapon: String(weapon), next: 0, seen: false, wait: 0 } : null;
  }

  /**
   * Once per frame, after the viewmodel has advanced.
   * @param {{ weaponName: string, drawProgress(): ({time:number,duration:number}|null) }} viewModel
   */
  drawFrame(viewModel, dt) {
    const cue = this._draw;
    if (!cue) return;
    if (viewModel.weaponName !== cue.weapon) {
      // Still loading the weapon, or another one replaced it.
      if (cue.seen || (cue.wait += dt) > DRAW_WAIT) this._draw = null;
      return;
    }
    const p = viewModel.drawProgress();
    if (!p) {
      if (cue.seen || (cue.wait += dt) > DRAW_WAIT) this._draw = null;
      return;
    }
    cue.seen = true;
    const spec = this.audio?.drawCues(cue.weapon);
    if (!spec?.cues?.length || !(p.duration > 0)) return;
    // The packed clip runs a few percent short of the game's; the cues are
    // taken as a share of it (as view3d does).
    const at = (p.time / p.duration) * spec.duration;
    while (cue.next < spec.cues.length && spec.cues[cue.next][0] <= at + 1e-4) {
      const event = spec.cues[cue.next++][1];
      if (this.live) this.audio.draw(event);
    }
  }

  // ---- the world ------------------------------------------------------------

  /**
   * A grenade touched something in flight.
   *
   * @param {object} sim    the grenade's sim (one gate per grenade)
   * @param {string} type
   * @param {{x:number,y:number,z:number}} at    scene space
   * @param {number} speed  how fast it went in, units/s
   * @param {number} now    seconds
   */
  bounce(sim, type, at, speed, now) {
    if (!(speed >= BOUNCE_MIN_SPEED)) return;
    const last = this._bounces.get(sim);
    if (last != null && now - last < BOUNCE_GAP) return;
    this._bounces.set(sim, now);
    if (this.live) this.audio.bounce(type, at);
  }

  /** A grenade went off, scene space. */
  blast(type, at) {
    if (this.live) this.audio.blast(type, at);
  }

  /** Someone else's gun, at their feet (scene space). */
  shotAt(weapon, at) {
    if (this.live) this.audio.shot(weapon, at);
  }

  /**
   * One of your bullets landed on someone: the game's own feedback to the
   * shooter (the helmet dink, the thud into kevlar, the kill).
   *
   * @param {{ head?: boolean, armor?: boolean, kill?: boolean }} what
   * @param {{x:number,y:number,z:number}} at  their feet, scene space
   */
  hitGiven(what, at) {
    if (this.live) this.audio.hurt('attacker', what, at);
  }

  /** A bullet landed on you: what the one taking it hears. */
  hitTaken(what) {
    if (this.live) this.audio.hurt('victim', what, null);
  }

  /** A bullet stopping on a surface, at the hit (scene space). */
  impact(surface, at) {
    if (this.live) this.audio.impact(surface, at);
  }

  /** The map's surface names, so their impact sounds are decoded before the first shot. */
  surfaces(names) {
    this._surfaces = names || null;
    if (this.audio && this._surfaces) this.audio.preloadSurfaces(this._surfaces);
  }

  /**
   * Someone else's footfalls for one frame, at their feet (scene space), on
   * their own step timer.
   *
   * @param {import('./footsteps.js').GameStepTimer} timer
   * @param {{ speed: number, dt: number, onGround: boolean, ducking: boolean, walking: boolean, off: boolean, side: string, at: {x,y,z} }} s
   */
  stepsAt(timer, { speed, dt, onGround, ducking, walking, off, side, at }) {
    if (!this._otherFalls) this._otherFalls = [];
    const falls = timer.advance({ speed, dt, onGround, ducking, walking, off }, this._otherFalls);
    if (!falls.length || !this.live) return;
    for (const back of falls) this.audio.step(side, at, Math.max(0, dt - back));
  }

  dispose() {
    this.audio?.dispose();
    this.audio = null;
  }
}
