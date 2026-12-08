// ---------------------------------------------------------------------------
// src/cs3d/duelBot.js
// The Duels V2 opponent: a skilled player's habits on top of the same rules
// you play under. It moves through the movement sim you walk with
// (shared/sim3d/motion.js), its shots read the same accuracy, spread and
// recoil tables yours do (shared/sim3d/inaccuracy.js, recoil.js), so a bot
// that shoots on the move misses for the same reason you do, and one that
// counter-strafes first does not.
//
// What it does, in the order a round brings it:
//
//   before contact   replays its pro's own movement from the real round, on
//                    the real clock: the same route, the same pace, the same
//                    crouches and shift-walks, and the same crosshair
//                    placement. Then it holds where the pro died, and then it
//                    walks your way along the route you came in on.
//   hearing          you running near it, and every shot you fire, tell it
//                    where you are (a little off, as sound does)
//   contact          a human reaction before the crosshair moves, a flick
//                    with an error that shrinks as it settles, a little
//                    tremor that never does
//   the fight        counter-strafe to stop, shoot when stopped, strafe the
//                    other way between bursts (ADAD); taps far away, bursts in
//                    the middle, a crouched spray up close; it pulls its
//                    recoil down, not perfectly
//   corners          with you behind a corner it jiggle-peeks: a short step
//                    out and back, again, sometimes only to bait a shot and
//                    see where you are, then a wide swing
//   the AWP          stop, scope, shoot once, the bolt takes it out of the
//                    scope, strafe out of sight, again
//
// Pure: no three, no page. The duel (duelMode.js) gives it the world as two
// questions, `clear(a, b)` (can a line pass, walls and smoke) and where you
// are, and turns the shots it returns into bullets.
//
// Source frame throughout: x, y ground, z up; yaw counter-clockwise from +x
// in degrees; pitch in degrees, positive DOWN.
// ---------------------------------------------------------------------------

import { createPlayerState, createInput, stepPlayer } from '../../shared/sim3d/motion.js';
import { TICK_DT } from '../../shared/sim3d/constants.js';
import {
  createRecoilState,
  fireRecoil,
  updateRecoil,
  updateRecoilIndex,
  aimPunch,
  applyHitFlinch
} from '../../shared/sim3d/recoil.js';
import {
  createAccuracyState,
  updateAccuracy,
  addFireInaccuracy,
  getInaccuracy,
  getSpread,
  getSpreadSeed,
  sampleCone,
  bulletDirection
} from '../../shared/sim3d/inaccuracy.js';
import { SCOPED_MAX_SPEED, zoomTime } from './practiceScope.js';
import { eyeHeight } from './duelHitboxes.js';

const DEG = 180 / Math.PI;

/**
 * How good it is. One level: very good and still human. Every number is a
 * range drawn per event, so no two peeks are the same.
 */
export const SKILL = Object.freeze({
  /** Seconds from first sight to the crosshair starting to move. */
  reaction: [0.165, 0.245],
  /** The same when you appear inside a few degrees of where it was already aiming. */
  reactionPreaimed: [0.13, 0.19],
  /** Degrees off the crosshair that counts as pre-aimed. */
  preaimCone: 4,
  /** Seconds: how fast the crosshair closes on where it wants to be. */
  flickTau: 0.04,
  /** Degrees per second, the fastest it turns. */
  maxTurn: 1500,
  /** Degrees of error a fresh flick lands with, plus some per degree it travelled. */
  errBase: 0.45,
  errPerDeg: 0.045,
  /** Seconds for that error to shrink by e. */
  errTau: 0.13,
  /** Degrees of hand tremor, always there. */
  tremor: 0.09,
  /** Share of its recoil it pulls down, per burst. */
  recoilControl: [0.86, 0.95],
  /** Seconds of each ADAD strafe. */
  strafe: [0.12, 0.28],
  /** Units: how far it hears you run. */
  hearRun: 1100,
  /** Half the angle it sees in, degrees. */
  fov: 75,
  /** Seconds it keeps fighting the spot it lost you at before it peeks for you. */
  memory: 2.5
});

/** Magazine reload, seconds (weapons.vdata's animation lengths at 1x). */
const RELOAD_SECONDS = {
  ak47: 2.43,
  m4a1: 3.07,
  m4a1_silencer: 3.07,
  famas: 3.3,
  galilar: 3.0,
  aug: 3.77,
  sg556: 2.77,
  awp: 3.67,
  ssg08: 3.7,
  g3sg1: 4.7,
  scar20: 3.1
};

/** A speed that counts as stopped for the first shot, as a share of the gun's run speed. */
const ACCURATE_SHARE = 0.34;
const ACCURATE_SHARE_SCOPED = 0.25;
/** Units: a cone narrower than this at the target's range will hit the body. */
const CHEST_RADIUS = 6.5;
/** Inside this the bot will shoot while still moving a little. */
const POINT_BLANK = 260;

export function wrap180(a) {
  let x = ((a + 180) % 360 + 360) % 360 - 180;
  if (x === -180) x = 180;
  return x;
}

/** Yaw and pitch from one point to another, Source degrees. */
export function anglesTo(from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  return { yaw: Math.atan2(dy, dx) * DEG, pitch: -Math.atan2(dz, Math.hypot(dx, dy)) * DEG };
}

export function angleBetween(a, b) {
  return Math.hypot(wrap180(a.yaw - b.yaw), a.pitch - b.pitch);
}

/**
 * WASD for moving along a world direction while looking along `yaw`:
 * forward and side, each -1, 0 or 1, the way keys are.
 */
export function keysToward(dir, yaw) {
  const r = yaw / DEG;
  const fx = Math.cos(r);
  const fy = Math.sin(r);
  const f = dir.x * fx + dir.y * fy;
  const s = dir.x * fy - dir.y * fx;
  const key = (v) => (v > 0.38 ? 1 : v < -0.38 ? -1 : 0);
  return { forward: key(f), side: key(s) };
}

/** The keys that stop you: the opposite of whatever way you are still sliding. */
export function counterKeys(vel, yaw, deadband = 18) {
  const r = yaw / DEG;
  const fx = Math.cos(r);
  const fy = Math.sin(r);
  const f = vel.x * fx + vel.y * fy;
  const s = vel.x * fy - vel.y * fx;
  return {
    forward: f > deadband ? -1 : f < -deadband ? 1 : 0,
    side: s > deadband ? -1 : s < -deadband ? 1 : 0
  };
}

function between(rand, [a, b]) {
  return a + (b - a) * rand();
}

function gauss(rand) {
  const u = Math.max(1e-9, rand());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

function sampleRoute(route, t) {
  if (!route.length) return null;
  if (t <= route[0].t) return route[0];
  const last = route[route.length - 1];
  if (t >= last.t) return last;
  let i = 1;
  while (i < route.length && route[i].t < t) i++;
  const a = route[i - 1];
  const b = route[i];
  const k = (t - a.t) / Math.max(1e-6, b.t - a.t);
  return {
    t,
    x: a.x + (b.x - a.x) * k,
    y: a.y + (b.y - a.y) * k,
    z: a.z + (b.z - a.z) * k,
    yaw: a.yaw + wrap180(b.yaw - a.yaw) * k,
    pitch: a.pitch + (b.pitch - a.pitch) * k,
    duck: k < 0.5 ? a.duck : b.duck,
    walk: a.walk,
    air: b.air && !a.air
  };
}

export class DuelBot {
  /**
   * @param {object} o
   * @param {string|number} o.id
   * @param {string} o.name
   * @param {'T'|'CT'} o.side
   * @param {string} o.weapon      bare weapon name
   * @param {object} o.stats       the weapon pack's row for it
   * @param {{x,y,z,yaw,pitch,duck}} o.start
   * @param {object[]} [o.route]   duelRounds routeOf: its pro's movement
   * @param {object[]} [o.push]    points toward where you started
   * @param {{x,y,z}} [o.known]    where it thinks you are at the start
   * @param {object} o.world       the walk tracer (hullWorld) or motion.flatWorld()
   * @param {() => number} [o.rand]
   * @param {number} [o.wake]      seconds before it moves at all (its route starts then)
   */
  constructor({ id, name, side, weapon, stats, start, route = [], push = [], known = null, world, rand = Math.random, skill = SKILL, wake = 0.35 }) {
    this.id = id;
    this.name = name || 'Bot';
    this.side = side === 'CT' ? 'CT' : 'T';
    this.weapon = String(weapon || 'ak47');
    this.stats = stats || null;
    this.skill = skill;
    this.rand = rand;
    this.world = world;
    this.route = route;
    this.push = push;
    this.wake = wake;

    this.sim = createPlayerState(start.x, start.y, start.z);
    this.sim.onGround = true;
    this.input = createInput();
    const crouched = (start.duck || 0) > 0.5;
    if (crouched) {
      this.sim.ducked = true;
      this.sim.ducking = true;
      this.sim.duckAmount = 1;
      this.sim.duckHeld = true;
    }
    /** The view the body and the gun point along. */
    this.view = { yaw: start.yaw || 0, pitch: start.pitch || 0 };
    /** Where its hand is pointing (the view before it pulls the recoil down). */
    this.aim = { ...this.view };
    /** Where it wants its hand. */
    this.look = { ...this.view };

    this.hp = 100;
    this.armor = 100;
    this.helmet = true;
    this.alive = true;
    this.time = 0;
    this.clip = stats?.clip || 30;
    this.reloadUntil = 0;
    this.nextShotAt = 0;
    this.scoped = false;
    this.scopedAt = 0;
    this.resumeAt = 0;
    this.recoil = createRecoilState();
    this.accuracy = createAccuracyState();
    this._seed = Math.floor(rand() * 1e6);
    this._tick = 0;
    /** What it did this tick that the world has to act on. */
    this.events = [];

    this.mind = {
      phase: route.length ? 'route' : 'hold',
      visible: false,
      spottedAt: -Infinity,
      reactAt: Infinity,
      lastSeenAt: -Infinity,
      known: known ? { ...known } : null,
      alerted: false,
      contact: false,
      heardShotAt: -Infinity,
      heardStepAt: -Infinity,
      aimPoint: null,
      err: { yaw: 0, pitch: 0 },
      tremor: { yaw: 0, pitch: 0 },
      comp: 0.9,
      fight: null,
      peek: null,
      // Without a route of its own it starts by holding where it stands.
      holdUntil: route.length ? 0 : between(rand, [2.5, 5.5]),
      pathIx: 0,
      stuckFor: 0,
      lastPos: { x: start.x, y: start.y }
    };
  }

  get eye() {
    return { x: this.sim.pos.x, y: this.sim.pos.y, z: this.sim.pos.z + eyeHeight(this.sim.duckAmount) };
  }

  get speed() {
    return Math.hypot(this.sim.vel.x, this.sim.vel.y);
  }

  get isAwp() {
    return (this.stats?.zoomLevels || 0) > 0 && !!this.stats?.unzoomAfterShot;
  }

  get runSpeed() {
    if (this.scoped) return SCOPED_MAX_SPEED[this.weapon] || this.stats?.maxSpeed || 250;
    return this.stats?.maxSpeed || 250;
  }

  get reloading() {
    return this.time < this.reloadUntil;
  }

  /** The table a shot reads: the scoped run speed counts while zoomed. */
  _accWeapon() {
    if (!this.stats) return null;
    if (!this.scoped) return this.stats;
    if (!this._scopedStats) this._scopedStats = { ...this.stats, maxSpeed: this.runSpeed };
    return this._scopedStats;
  }

  _playerState() {
    return {
      speed: this.speed,
      velocityZ: this.sim.vel.z,
      onGround: this.sim.onGround,
      ducking: this.sim.ducking,
      onLadder: false,
      walking: this.input.walk,
      reloading: this.reloading,
      recoilIndex: this.recoil.index
    };
  }

  /**
   * Taken a bullet: the punch, the slow-down, and now it knows where you are.
   * @param {{ damage: number, armor?: number, punch?: number[], from?: {x,y,z} }} hit
   * @returns {number} hp left
   */
  hurt({ damage = 0, armor = 0, punch = null, from = null } = {}) {
    if (!this.alive) return 0;
    this.hp = Math.max(0, this.hp - Math.max(0, damage));
    this.armor = Math.max(0, this.armor - Math.max(0, armor));
    if (punch) applyHitFlinch(this.recoil, punch);
    // Tagging: a hit takes half the speed away; the sim gives it back.
    this.sim.velocityModifier = Math.min(this.sim.velocityModifier ?? 1, 0.5);
    const m = this.mind;
    m.contact = true;
    m.alerted = true;
    if (from) m.known = { x: from.x, y: from.y, z: from.z };
    if (this.hp <= 0) {
      this.alive = false;
      this.input.forward = this.input.side = 0;
    }
    return this.hp;
  }

  /**
   * One 64 Hz tick.
   *
   * @param {object} ctx
   * @param {object} ctx.target  you: { alive, pos, head, chest, pelvis, vel, running, firedAt }
   * @param {(a: {x,y,z}, b: {x,y,z}) => boolean} ctx.clear  nothing solid and no smoke between
   * @returns {object[]} events: { type: 'shot', src, dirs, weapon } | { type: 'scope', on }
   */
  tick(ctx) {
    this.events.length = 0;
    const dt = TICK_DT;
    this.time += dt;
    this._tick++;
    if (!this.alive) {
      this.input.forward = this.input.side = 0;
      this.input.duck = false;
      this.input.jump = false;
      stepPlayer(this.sim, this.input, this.world, dt);
      return this.events;
    }
    const m = this.mind;
    const t = ctx.target;

    if (this._tick % 2 === 0 || m.visible) this._perceive(ctx);
    this._listen(t);

    let want = null;
    if (this.time < this.wake) want = { keys: { forward: 0, side: 0 } };
    else if (m.visible && this.time >= m.reactAt && t?.alive) want = this._fight(ctx);
    else if (m.visible) want = this._react(ctx);
    else if (m.contact || m.alerted) want = this._hunt(ctx);
    else want = this._approach(ctx);

    this._reloadIfIdle();
    this._drive(want);
    this._steerAim(dt);
    this._stepWeapon(dt);
    stepPlayer(this.sim, this.input, this.world, dt);
    this._unstick(want, dt);
    return this.events;
  }

  // ---- senses ---------------------------------------------------------------

  _perceive(ctx) {
    const m = this.mind;
    const t = ctx.target;
    const eye = this.eye;
    let point = null;
    if (t?.alive) {
      const dir = anglesTo(eye, t.chest);
      const off = Math.abs(wrap180(dir.yaw - this.view.yaw));
      const close = Math.hypot(t.chest.x - eye.x, t.chest.y - eye.y) < 180;
      if (off <= this.skill.fov || close) {
        const order = this.isAwp ? [t.chest, t.head, t.pelvis] : [t.head, t.chest, t.pelvis];
        point = order.find((p) => p && ctx.clear(eye, p)) || null;
      }
    }
    if (point) {
      if (!m.visible) this._spotted(point);
      m.visible = true;
      m.aimPoint = point;
      m.lastSeenAt = this.time;
      m.known = { x: t.pos.x, y: t.pos.y, z: t.pos.z };
      m.contact = true;
      m.alerted = true;
    } else if (m.visible) {
      m.visible = false;
      m.fight = null;
    }
  }

  /** First sight: when the hand starts moving, and how far off it will land. */
  _spotted(point) {
    const m = this.mind;
    const want = anglesTo(this.eye, point);
    const flick = angleBetween(want, this.aim);
    const preaimed = flick <= this.skill.preaimCone;
    m.spottedAt = this.time;
    m.reactAt = this.time + between(this.rand, preaimed ? this.skill.reactionPreaimed : this.skill.reaction);
    // The error lands mostly along the flick (over or under), a little across it.
    const size = this.skill.errBase + this.skill.errPerDeg * Math.min(flick, 90);
    const dy = wrap180(want.yaw - this.aim.yaw);
    const dp = want.pitch - this.aim.pitch;
    const len = Math.hypot(dy, dp) || 1;
    const along = gauss(this.rand) * size * 0.8;
    const across = gauss(this.rand) * size * 0.35;
    m.err.yaw = (dy / len) * along - (dp / len) * across;
    m.err.pitch = (dp / len) * along + (dy / len) * across;
    m.comp = between(this.rand, this.skill.recoilControl);
    m.fight = null;
    m.peek = m.peek?.bait ? m.peek : null;
  }

  _listen(t) {
    const m = this.mind;
    if (!t?.alive) return;
    const jitter = (r) => ({ x: t.pos.x + gauss(this.rand) * r, y: t.pos.y + gauss(this.rand) * r, z: t.pos.z });
    if (t.firedAt > m.heardShotAt) {
      m.heardShotAt = t.firedAt;
      m.alerted = true;
      if (!m.visible) m.known = jitter(50);
    }
    const d = Math.hypot(t.pos.x - this.sim.pos.x, t.pos.y - this.sim.pos.y);
    if (t.running && d < this.skill.hearRun && this.time - m.heardStepAt > 0.3) {
      m.heardStepAt = this.time;
      m.alerted = true;
      if (!m.visible) m.known = jitter(80);
    }
  }

  // ---- before contact -----------------------------------------------------

  /** Its pro's own route, on the round's clock; then hold; then come your way. */
  _approach() {
    const m = this.mind;
    if (m.phase === 'route') {
      const end = this.route[this.route.length - 1];
      // The route runs on the round's clock from the moment it wakes.
      const clock = this.time - this.wake;
      if (!end || clock > end.t + 0.25) {
        m.phase = 'hold';
        m.holdUntil = this.time + between(this.rand, [2.5, 5.5]);
      } else {
        const g = sampleRoute(this.route, clock);
        this.look = { yaw: g.yaw, pitch: g.pitch };
        const dx = g.x - this.sim.pos.x;
        const dy = g.y - this.sim.pos.y;
        const d = Math.hypot(dx, dy);
        const keys = d > 10 ? keysToward({ x: dx / d, y: dy / d }, this.view.yaw) : this._stopKeys();
        if (this.isAwp) {
          // Scoped where its pro stood still, not while running between spots.
          if (d <= 10 && this.speed < 30 && !this.scoped && this.time >= this.nextShotAt) this._setScope(true);
          else if (d > 40 && this.scoped) this._setScope(false);
        }
        return { keys, walk: g.walk && d < 80, duck: g.duck, jump: g.air && this.sim.onGround, moving: d > 10 };
      }
    }
    if (m.phase === 'hold') {
      const end = this.route[this.route.length - 1];
      if (end) this.look = { yaw: end.yaw, pitch: end.pitch };
      if (this.isAwp && !this.scoped && this.speed < 30 && this.time >= this.nextShotAt) this._setScope(true);
      if (this.time < m.holdUntil) return { keys: this._stopKeys(), duck: end?.duck };
      m.phase = 'push';
    }
    return this._walkPush();
  }

  _nearestPushIx() {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < this.push.length; i++) {
      const d = Math.hypot(this.push[i].x - this.sim.pos.x, this.push[i].y - this.sim.pos.y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  /** Along the way you came in, shift-walking once it is close to you. */
  _walkPush() {
    const m = this.mind;
    if (!m.pushStarted) {
      m.pushStarted = true;
      m.pathIx = this._nearestPushIx();
    }
    if (this.isAwp && this.scoped) this._setScope(false);
    while (m.pathIx < this.push.length) {
      const p = this.push[m.pathIx];
      if (Math.hypot(p.x - this.sim.pos.x, p.y - this.sim.pos.y) > 40) break;
      m.pathIx++;
    }
    const known = m.known;
    const dKnown = known ? Math.hypot(known.x - this.sim.pos.x, known.y - this.sim.pos.y) : Infinity;
    if (known && dKnown < 2600) {
      const eyeK = { x: known.x, y: known.y, z: known.z + 64 };
      this.look = anglesTo(this.eye, eyeK);
    }
    const p = this.push[m.pathIx];
    if (!p) return { keys: this._stopKeys() };
    const dx = p.x - this.sim.pos.x;
    const dy = p.y - this.sim.pos.y;
    const d = Math.hypot(dx, dy) || 1;
    if (!(known && dKnown < 2600)) this.look = { yaw: Math.atan2(dy, dx) * DEG, pitch: 2 };
    return { keys: keysToward({ x: dx / d, y: dy / d }, this.view.yaw), walk: dKnown < 1100, moving: true };
  }

  // ---- contact ------------------------------------------------------------------

  /** Seen, not yet reacted: the hand stays where it was, the body keeps going. */
  _react() {
    return { keys: this._stopKeys(), duck: this.sim.ducking && this.input.duck };
  }

  _fight(ctx) {
    const m = this.mind;
    const t = ctx.target;
    const point = m.aimPoint || t.head;
    const lead = 0.04;
    const at = { x: point.x + (t.vel?.x || 0) * lead, y: point.y + (t.vel?.y || 0) * lead, z: point.z };
    const ideal = anglesTo(this.eye, at);
    this.look = { yaw: ideal.yaw + m.err.yaw + m.tremor.yaw, pitch: ideal.pitch + m.err.pitch + m.tremor.pitch };
    const dist = Math.hypot(at.x - this.eye.x, at.y - this.eye.y, at.z - this.eye.z);
    // A bait peek runs to the end before it fights (see _hunt).
    if (m.peek?.bait && (m.peek.step === 'out' || m.peek.step === 'in')) return this._peekStep(ctx);
    if (this.reloading) return this._dodge(dist);
    return this.isAwp ? this._fightAwp(dist) : this._fightRifle(dist);
  }

  _burstFor(dist) {
    const r = this.rand();
    if (dist > 1800) return 1;
    if (dist > 1100) return r < 0.6 ? 1 : 2;
    if (dist > 650) return 2 + Math.floor(r * 3);
    if (dist > 350) return 4 + Math.floor(r * 4);
    return 8 + Math.floor(r * 7);
  }

  _fightRifle(dist) {
    const m = this.mind;
    let f = m.fight;
    if (!f) {
      f = m.fight = {
        step: this.speed > this.runSpeed * ACCURATE_SHARE ? 'stop' : 'shoot',
        until: this.time + 0.12,
        dir: this.rand() < 0.5 ? -1 : 1,
        burst: this._burstFor(dist),
        fired: 0,
        crouch: dist < 700 && this.rand() < (dist < 350 ? 0.5 : 0.3)
      };
    }
    if (f.step === 'strafe') {
      if (this.time >= f.until) {
        f.step = 'stop';
        f.until = this.time + 0.12;
      }
      return { keys: { forward: 0, side: f.dir } };
    }
    if (f.step === 'stop') {
      if (this.speed <= this.runSpeed * ACCURATE_SHARE * 0.8 || this.time >= f.until) {
        f.step = 'shoot';
        f.burst = this._burstFor(dist);
        f.fired = 0;
        m.comp = between(this.rand, this.skill.recoilControl);
      }
      return { keys: counterKeys(this.sim.vel, this.view.yaw) };
    }
    // Shoot. The burst is counted before the trigger, or the tick the gun is
    // ready again would always add one more bullet and the spray never ends.
    if (f.fired < f.burst) {
      if (this._canShoot(dist, f.fired === 0)) {
        this._fire();
        f.fired++;
      }
    } else if (this.time >= this.nextShotAt) {
      // Between bursts: strafe one way or the other, the ADAD. Up close a
      // spray mostly keeps going; far away it sometimes just holds still.
      const strafe = dist < 350 ? this.rand() < 0.45 : dist > 1800 ? this.rand() < 0.5 : this.rand() < 0.85;
      if (strafe) {
        f.step = 'strafe';
        f.dir = this.rand() < 0.75 ? -f.dir : f.dir;
        f.until = this.time + between(this.rand, this.skill.strafe);
        f.crouch = dist < 700 && this.rand() < 0.3;
      } else {
        f.burst = this._burstFor(dist);
        f.fired = 0;
      }
    }
    return { keys: counterKeys(this.sim.vel, this.view.yaw), duck: f.crouch };
  }

  _fightAwp(dist) {
    const m = this.mind;
    let f = m.fight;
    if (!f) {
      const ready = this.scoped && this.speed <= 40;
      f = m.fight = { step: ready ? 'scope' : 'stop', until: this.time + 0.12, dir: this.rand() < 0.5 ? -1 : 1, settle: 0 };
    }
    if (f.step === 'strafe') {
      if (this.time >= f.until) {
        f.step = 'stop';
        f.until = this.time + 0.12;
      }
      return { keys: { forward: 0, side: f.dir } };
    }
    if (f.step === 'stop') {
      if (this.speed <= 40 || this.time >= f.until) {
        f.step = 'scope';
        f.settle = between(this.rand, [0.04, 0.1]);
      }
      return { keys: counterKeys(this.sim.vel, this.view.yaw) };
    }
    if (f.step === 'scope') {
      // Not while the bolt is still working: the game will not zoom then.
      if (!this.scoped) {
        if (this.time >= this.nextShotAt) this._setScope(true);
      } else if (this.time >= this.scopedAt + (f.settle || 0)) f.step = 'shoot';
      return { keys: counterKeys(this.sim.vel, this.view.yaw) };
    }
    if (this._canShoot(dist, true)) {
      this._fire();
      // Out of sight while the bolt works, then back.
      f.step = 'strafe';
      f.dir = this.mind.peek ? -this.mind.peek.side : -f.dir;
      f.until = this.time + between(this.rand, [0.18, 0.32]);
    }
    return { keys: counterKeys(this.sim.vel, this.view.yaw) };
  }

  /** Reloading in sight: get out of the line, or at least do not stand still. */
  _dodge() {
    const m = this.mind;
    if (m.peek) {
      const dir = this._peekDir(-m.peek.side);
      return { keys: keysToward(dir, this.view.yaw) };
    }
    const f = m.fight || (m.fight = { step: 'strafe', dir: 1, until: 0 });
    if (this.time >= f.until) {
      f.dir = -f.dir;
      f.until = this.time + between(this.rand, this.skill.strafe);
    }
    return { keys: { forward: 0, side: f.dir } };
  }

  _canShoot(dist, first) {
    if (this.time < this.nextShotAt || this.reloading || this.clip <= 0 || !this.stats) return false;
    if (this.isAwp && !this.scoped) return false;
    if (!first) return true;
    // The crosshair has to have arrived where it is going.
    const tol = Math.max(0.3, Math.atan2(4.5, Math.max(1, dist)) * DEG);
    if (angleBetween(this.aim, this.look) > tol) return false;
    const share = this.scoped ? ACCURATE_SHARE_SCOPED : ACCURATE_SHARE;
    if (this.speed > this.runSpeed * share && dist > POINT_BLANK) return false;
    // And the last burst's kick has worn off enough for the range: a tap far
    // away waits for the gun to settle completely, a burst up close does not.
    const w = this._accWeapon();
    const mode = this.scoped ? 1 : 0;
    const now = getInaccuracy(this.accuracy, w, this._playerState(), mode);
    // The stance's floor lives in the penalty, which only updateAccuracy
    // sets: settle a fresh state into it, then read it.
    const restPlayer = this._restState();
    const settled = createAccuracyState();
    updateAccuracy(settled, w, restPlayer, 0, mode);
    const rest = getInaccuracy(settled, w, restPlayer, mode);
    const allow = dist > 1200 ? 1.25 : dist > 600 ? 1.8 : 3;
    return now <= Math.max(rest * allow, CHEST_RADIUS / Math.max(1, dist)) + 1e-6;
  }

  /** Standing (or crouched) still with a settled gun: the best this gun does. */
  _restState() {
    return {
      speed: 0,
      velocityZ: 0,
      onGround: true,
      ducking: this.sim.ducking,
      onLadder: false,
      walking: false,
      reloading: false,
      recoilIndex: 0
    };
  }

  // ---- out of sight ------------------------------------------------------------

  /** Knows roughly where you are and cannot see you: hold it, jiggle for it, go to it. */
  _hunt(ctx) {
    const m = this.mind;
    const known = m.known;
    if (!known) return this._approach(ctx);
    const dKnown = Math.hypot(known.x - this.sim.pos.x, known.y - this.sim.pos.y);
    const knownEye = { x: known.x, y: known.y, z: known.z + 64 };
    this.look = anglesTo(this.eye, knownEye);
    // Lost sight a moment ago: keep the crosshair on the spot, stand still.
    if (this.time - m.lastSeenAt < 0.6) return { keys: counterKeys(this.sim.vel, this.view.yaw) };
    if (dKnown > 2600) return this._walkPush();
    if (!m.peek || this.time - m.peek.probedAt > 1.5) {
      const probe = this._probe(ctx, knownEye);
      if (!probe) {
        m.peek = null;
        return this._walkPush();
      }
      const keep = m.peek && m.peek.side === probe.side ? m.peek : null;
      m.peek = {
        side: probe.side,
        off: probe.off,
        probedAt: this.time,
        step: keep?.step || 'wait',
        until: keep?.until ?? this.time + between(this.rand, [0.1, 0.4]),
        count: keep?.count || 0,
        max: keep?.max || 1 + Math.floor(this.rand() * 3),
        bait: false
      };
    }
    return this._peekStep(ctx);
  }

  /** Which way the corner is: the nearest step sideways that would see `knownEye`. */
  _probe(ctx, knownEye) {
    const eye = this.eye;
    const dx = knownEye.x - eye.x;
    const dy = knownEye.y - eye.y;
    const d = Math.hypot(dx, dy) || 1;
    const perp = { x: -dy / d, y: dx / d };
    const order = this.mind.peek ? [this.mind.peek.side, -this.mind.peek.side] : this.rand() < 0.5 ? [1, -1] : [-1, 1];
    let best = null;
    for (const side of order) {
      for (const off of [36, 72, 108, 144]) {
        const p = { x: eye.x + perp.x * side * off, y: eye.y + perp.y * side * off, z: eye.z };
        if (!ctx.clear(eye, p)) break;
        if (ctx.clear(p, knownEye)) {
          if (!best || off < best.off) best = { side, off };
          break;
        }
      }
    }
    return best;
  }

  _peekDir(side) {
    const known = this.mind.known;
    const dx = known.x - this.sim.pos.x;
    const dy = known.y - this.sim.pos.y;
    const d = Math.hypot(dx, dy) || 1;
    return { x: (-dy / d) * side, y: (dx / d) * side };
  }

  /**
   * Out a little, back in, wait; one to three times, some of them only to be
   * seen; then a wide swing and a hold.
   */
  _peekStep() {
    const m = this.mind;
    const p = m.peek;
    const out = this._peekDir(p.side);
    const run = this.runSpeed;
    if (p.step === 'wait') {
      if (this.time >= p.until) {
        if (p.count >= p.max) {
          p.step = 'swing';
          p.until = this.time + (p.off + 56) / run;
        } else {
          p.step = 'out';
          p.bait = p.count === 0 && this.rand() < 0.5;
          const reach = p.bait ? 0.55 : between(this.rand, [0.7, 1.05]);
          p.until = this.time + (p.off * reach) / run + 0.05;
        }
        p.outFor = p.until - this.time;
      }
      return { keys: counterKeys(this.sim.vel, this.view.yaw) };
    }
    if (p.step === 'out') {
      if (this.time >= p.until) {
        p.step = 'in';
        p.until = this.time + (p.outFor || 0.15) * 0.9;
      }
      return { keys: keysToward(out, this.view.yaw) };
    }
    if (p.step === 'in') {
      if (this.time >= p.until) {
        p.step = 'wait';
        p.count++;
        p.bait = false;
        p.until = this.time + between(this.rand, [0.25, 0.8]);
      }
      return { keys: keysToward({ x: -out.x, y: -out.y }, this.view.yaw) };
    }
    if (p.step === 'swing') {
      if (this.time >= p.until) {
        p.step = 'hold';
        p.until = this.time + between(this.rand, [1.2, 2.6]);
      }
      return { keys: keysToward(out, this.view.yaw) };
    }
    // Hold the angle it swung to, then think again.
    if (this.time >= p.until) m.peek = null;
    if (this.isAwp && !this.scoped && this.time >= this.nextShotAt) this._setScope(true);
    return { keys: counterKeys(this.sim.vel, this.view.yaw) };
  }

  // ---- hands and feet -------------------------------------------------------------

  _stopKeys() {
    return counterKeys(this.sim.vel, this.view.yaw, 30);
  }

  _drive(want) {
    const keys = want?.keys || { forward: 0, side: 0 };
    const inp = this.input;
    inp.forward = keys.forward;
    inp.side = keys.side;
    inp.yaw = this.view.yaw;
    inp.pitch = this.view.pitch;
    inp.duck = !!want?.duck;
    inp.walk = !!want?.walk;
    inp.jump = !!want?.jump;
    inp.maxSpeed = this.runSpeed;
    inp.scoped = this.scoped;
    this._moving = !!want?.moving || keys.forward !== 0 || keys.side !== 0;
  }

  /** The hand closes on `look` like a person's, then the recoil pull-down is laid over it. */
  _steerAim(dt) {
    const m = this.mind;
    const s = this.skill;
    // The landing error shrinks; the tremor wanders and never goes.
    const decay = Math.exp(-dt / s.errTau);
    m.err.yaw *= decay;
    m.err.pitch *= decay;
    const theta = 6;
    const k = Math.sqrt(2 * theta * dt) * s.tremor;
    m.tremor.yaw += -m.tremor.yaw * theta * dt + gauss(this.rand) * k;
    m.tremor.pitch += -m.tremor.pitch * theta * dt + gauss(this.rand) * k;

    // Not reacted yet: the hand does not know.
    const frozen = m.visible && this.time < m.reactAt;
    if (!frozen) {
      const a = 1 - Math.exp(-dt / s.flickTau);
      let dy = wrap180(this.look.yaw - this.aim.yaw) * a;
      let dp = (this.look.pitch - this.aim.pitch) * a;
      const max = s.maxTurn * dt;
      const len = Math.hypot(dy, dp);
      if (len > max) {
        dy *= max / len;
        dp *= max / len;
      }
      this.aim.yaw = wrap180(this.aim.yaw + dy);
      this.aim.pitch = Math.max(-89, Math.min(89, this.aim.pitch + dp));
    }
    const punch = aimPunch(this.recoil, this._punch || (this._punch = [0, 0, 0]));
    this.view.yaw = wrap180(this.aim.yaw - punch[1] * m.comp);
    this.view.pitch = Math.max(-89, Math.min(89, this.aim.pitch - punch[0] * m.comp));
  }

  _stepWeapon(dt) {
    const w = this._accWeapon();
    if (!w) return;
    const mode = this.scoped ? 1 : 0;
    const cycle = this._cycle();
    updateRecoil(this.recoil, dt);
    updateRecoilIndex(this.recoil, dt, cycle, this.time);
    updateAccuracy(this.accuracy, w, this._playerState(), dt, mode);
    if (this.resumeAt && this.time >= this.resumeAt) {
      if (!this.reloading) this._setScope(true);
      this.resumeAt = 0;
    }
    if (this.reloadUntil && this.time >= this.reloadUntil) {
      this.reloadUntil = 0;
      this.clip = this.stats?.clip || 30;
    }
  }

  _cycle() {
    const c = this.stats?.cycleTime;
    const v = Array.isArray(c) ? c[this.scoped ? 1 : 0] || c[0] : c;
    return v > 0 ? v : 0.1;
  }

  _reloadIfIdle() {
    if (this.reloading || !this.stats) return;
    const full = this.stats.clip || 30;
    const m = this.mind;
    const quiet = !m.visible && this.time - m.lastSeenAt > 1.2;
    if (this.clip <= 0 || (quiet && this.clip < full * 0.4)) this._reload();
  }

  _reload() {
    this.reloadUntil = this.time + (RELOAD_SECONDS[this.weapon] || 2.8);
    if (this.scoped) this._setScope(false);
    this.events.push({ type: 'reload' });
  }

  _setScope(on) {
    this.resumeAt = 0;
    if (on === this.scoped) return;
    if (on && !(this.stats?.zoomLevels > 0)) return;
    this.scoped = on;
    this._scopedStats = null;
    this.scopedAt = this.time + (on ? zoomTime(this.stats, 1) : 0);
    this.events.push({ type: 'scope', on });
  }

  _fire() {
    const st = this.stats;
    const mode = this.scoped ? 1 : 0;
    const w = this._accWeapon();
    const inacc = getInaccuracy(this.accuracy, w, this._playerState(), mode);
    const punch = aimPunch(this.recoil, [0, 0, 0]);
    const pitch = this.view.pitch + punch[0];
    const yaw = this.view.yaw + punch[1];
    const cone = sampleCone({
      seed: this._seed++,
      inaccuracy: inacc,
      spread: getSpread(st, mode),
      spreadSeed: getSpreadSeed(st),
      bullets: Math.max(1, st.bullets || 1)
    });
    const dirs = cone.map((c) => bulletDirection(pitch, yaw, c.x, c.y));
    addFireInaccuracy(this.accuracy, st, mode);
    fireRecoil(this.recoil, st, { mode, now: this.time });
    this.nextShotAt = this.time + this._cycle();
    this.clip--;
    this.events.push({ type: 'shot', src: this.eye, dirs, weapon: this.weapon, pitch, yaw });
    if (this.scoped && st.unzoomAfterShot) {
      this._setScope(false);
      // The game zooms back in by itself when the bolt is done.
      this.resumeAt = this.nextShotAt;
    }
  }

  /** Walking into a wall: hop, and if that does not do it, give up on that point. */
  _unstick(want, dt) {
    const m = this.mind;
    const moved = Math.hypot(this.sim.pos.x - m.lastPos.x, this.sim.pos.y - m.lastPos.y);
    m.lastPos.x = this.sim.pos.x;
    m.lastPos.y = this.sim.pos.y;
    if (!want?.moving || moved > 0.5) {
      m.stuckFor = 0;
      return;
    }
    m.stuckFor += dt;
    if (m.stuckFor > 0.45 && this.sim.onGround) this.input.jump = true;
    if (m.stuckFor > 1.4) {
      m.stuckFor = 0;
      if (m.phase === 'push') m.pathIx++;
    }
  }

  /** The animation state for the body. */
  pose() {
    const v = this.sim.vel;
    const speed = Math.hypot(v.x, v.y);
    return {
      speed,
      moveYaw: speed > 1 ? Math.atan2(v.y, v.x) * DEG : this.view.yaw,
      viewYaw: this.view.yaw,
      pitch: this.view.pitch,
      duck: this.sim.duckAmount || 0,
      airborne: !this.sim.onGround,
      weapon: this.weapon,
      alive: this.alive
    };
  }
}
