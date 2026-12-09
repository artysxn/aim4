// ---------------------------------------------------------------------------
// src/cs3d/liveBody.js
// A player body driven by a LIVE movement sim rather than a recorded tick:
// the explorer's own walking body today, bots and other players tomorrow.
// The same PlayerBody the demo viewers animate — one body, two sources of
// truth, exactly the split CS3D-PLAN §0 asks for (one brain, two bodies): a
// recorded tick and a simulated tick feed the same `set()`.
//
// What the sim gives that a demo does not: exact velocity and ground state
// every tick, so the blend runs on the real numbers instead of a finite
// difference of quantised positions.
// ---------------------------------------------------------------------------

import { sourceYawFromCamera } from '../../shared/sim3d/units.js';
import { EYE_STAND, EYE_DUCK } from '../../shared/sim3d/constants.js';
import { showBody } from './bodyShadows.js';

const RAD = 180 / Math.PI;
/**
 * A new body is drawn this many frames, a ten-thousandth of its size, before
 * it is ever shown. The first draw of a body is when its materials are
 * generated and compiled, and that is a frozen frame; in first person the
 * body is only ever in the shadow pass, so left alone that frame was the one
 * you died on.
 */
const WARM_FRAMES = 4;
const WARM_SCALE = 1e-4;

export class LiveBody {
  /**
   * @param {import('./playerModels.js').PlayerModels} models
   * @param {() => import('three').Object3D|null} getRoot  where the body lives (the pack's world)
   */
  constructor(models, getRoot) {
    this.models = models;
    this.getRoot = getRoot;
    /**
     * One body per side, built on first use and kept. Switching sides used to
     * rebuild the one body's materials, so a duel that put you on the other
     * side paid for a new set the next time the body was seen.
     */
    this.bodies = { T: null, CT: null };
    this.side = 'T';
    /** Sides to build before they are worn (see `prepare`). */
    this._prepare = [];
    this._pendingRagdoll = null;
    /** Drawn into the shadow pass and nowhere else (see `update`). */
    this.shadowOnly = false;
  }

  /** The body being worn. */
  get body() {
    return this.bodies[this.side] || null;
  }

  /** Team model to wear; takes effect on the next update. */
  setSide(side) {
    if (side === 'T' || side === 'CT') this.side = side;
  }

  /** Have these sides' bodies built and compiled now, one a frame, instead of when first worn. */
  prepare(sides = ['T', 'CT']) {
    for (const s of sides) if ((s === 'T' || s === 'CT') && !this.bodies[s] && !this._prepare.includes(s)) this._prepare.push(s);
  }

  _make(side) {
    const root = this.getRoot();
    if (!root) return null;
    const body = this.models.createBody(side);
    root.add(body.group);
    body._warmLeft = WARM_FRAMES;
    this.bodies[side] = body;
    return body;
  }

  /** Show a body as asked, or, while it is new, draw it too small to see. True when it is not a body on screen. */
  _show(body, how, alive = true, drawing = true) {
    if (body._warmLeft > 0 && alive) {
      // Only a frame that is really drawn counts.
      if (drawing) body._warmLeft--;
      body.group.scale.setScalar(WARM_SCALE);
      showBody(body.group, 'shown');
      return true;
    }
    body._warmLeft = 0;
    if (body.group.scale.x !== 1) body.group.scale.setScalar(1);
    return showBody(body.group, how);
  }

  /**
   * TraceAttack's aim punch, forwarded to the world model so third person
   * (and anyone looking at you) sees the same snap the camera takes.
   */
  applyFlinch(delta) {
    this.body?.applyFlinch(delta);
  }

  /** The game's hit reaction clip on the world model (PlayerBody.flinchFrom). */
  flinchFrom(hit) {
    return this.body?.flinchFrom(hit) || false;
  }

  startRagdoll(opts) {
    if (this.body) this.body.startRagdoll(opts);
    else this._pendingRagdoll = opts || {};
  }

  /**
   * Read the explorer's Player (its `sim` is Source frame, its camera angles
   * are the view) and pose the body at it. `visible` false keeps it updated
   * but hidden — first person, where your own body would sit in the camera.
   *
   * `shadow` keeps a hidden body in the players' shadow pass (bodyShadows.js):
   * first person in CS2 still puts your own shadow on the ground under you.
   * The body stays out of every camera that draws layer 0, which is all of
   * them but the shadow cascades (layers 7 and 8), and `shadowOnly` says so
   * to anything that would otherwise take a visible group for a shown one.
   */
  update(player, dt, { visible = true, alive = true, shadow = false, drawing = true } = {}) {
    if (!this.models.ready) return;
    const b = this.bodies[this.side] || this._make(this.side);
    if (!b) return;
    if (this._pendingRagdoll) {
      b.startRagdoll(this._pendingRagdoll);
      this._pendingRagdoll = null;
    }
    const s = player.sim;
    const speed = Math.hypot(s.vel.x, s.vel.y);
    const viewYaw = sourceYawFromCamera(player.yaw);
    // The eased eye height is the duck amount the camera is showing; the body
    // crouches with it rather than snapping with the hull.
    const duck = Math.max(0, Math.min(1, (EYE_STAND - (player.drawEye ?? player.eyeSmooth)) / (EYE_STAND - EYE_DUCK)));
    b.set({
      speed,
      moveYaw: speed > 1 ? Math.atan2(s.vel.y, s.vel.x) * RAD : viewYaw,
      viewYaw,
      // Camera pitch is up-positive radians; Source pitch is down-positive degrees.
      pitch: -player.pitch * RAD,
      duck,
      airborne: !s.onGround,
      weapon: player.weapon,
      alive
    });
    // Between ticks, where the camera is (player.js drawFeet).
    if (player.drawFeet) b.group.position.copy(player.drawFeet);
    else b.group.position.set(s.pos.x, s.pos.z, -s.pos.y);
    b.update(dt);
    this.shadowOnly = this._show(b, visible ? 'shown' : shadow && alive ? 'shadow' : 'hidden', alive, drawing);
    // The other side's body sits out. One still to be built is built here, a
    // frame apart from this one, and drawn its few frames where you stand.
    const otherSide = this.side === 'T' ? 'CT' : 'T';
    let other = this.bodies[otherSide];
    if (!other && this._prepare.includes(otherSide) && !(b._warmLeft > 0)) other = this._make(otherSide);
    this._prepare = this._prepare.filter((s) => !this.bodies[s]);
    if (!other) return;
    if (other._warmLeft > 0) {
      other.set({ ...b.state, speed: 0, airborne: false, alive: true });
      other.group.position.copy(b.group.position);
      other.update(0);
      this._show(other, 'hidden', true, drawing);
    } else if (other.group.visible) showBody(other.group, 'hidden');
  }

  dispose() {
    for (const side of ['T', 'CT']) {
      this.bodies[side]?.dispose();
      this.bodies[side] = null;
    }
    this._prepare = [];
    this._pendingRagdoll = null;
  }
}
