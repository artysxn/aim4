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

export class LiveBody {
  /**
   * @param {import('./playerModels.js').PlayerModels} models
   * @param {() => import('three').Object3D|null} getRoot  where the body lives (the pack's world)
   */
  constructor(models, getRoot) {
    this.models = models;
    this.getRoot = getRoot;
    this.body = null;
    this.side = 'T';
    this._pendingRagdoll = null;
    /** Drawn into the shadow pass and nowhere else (see `update`). */
    this.shadowOnly = false;
  }

  /** Team model to wear; takes effect on the next update. */
  setSide(side) {
    if (side === 'T' || side === 'CT') this.side = side;
  }

  /**
   * TraceAttack's aim punch, forwarded to the world model so third person
   * (and anyone looking at you) sees the same snap the camera takes.
   */
  applyFlinch(delta) {
    this.body?.applyFlinch(delta);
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
  update(player, dt, { visible = true, alive = true, shadow = false } = {}) {
    if (!this.models.ready) return;
    if (!this.body) {
      const root = this.getRoot();
      if (!root) return;
      this.body = this.models.createBody(this.side);
      root.add(this.body.group);
      if (this._pendingRagdoll) {
        this.body.startRagdoll(this._pendingRagdoll);
        this._pendingRagdoll = null;
      }
    } else if (this.body.side !== this.side) this.body.setSide(this.side);
    const b = this.body;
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
    this.shadowOnly = showBody(b.group, visible ? 'shown' : shadow && alive ? 'shadow' : 'hidden');
  }

  dispose() {
    this.body?.dispose();
    this.body = null;
    this._pendingRagdoll = null;
  }
}
