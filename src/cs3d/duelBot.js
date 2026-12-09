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
//                    placement, up to where the pro stopped. A pro who then
//                    held an angle for seconds is not copied: a beat on the
//                    spot, and it comes for you (see corners).
//   hearing          you running near it, and every shot you fire, tell it
//                    where you are (a little off, as sound does)
//   contact          its brain (duelBrain.js, learned from the library's real
//                    duels) says when the first bullet goes, as long after
//                    sight as a real player's took for a crosshair that far
//                    off, and how fast it may still be moving then. The hand
//                    reacts and flicks so it gets there on time; the body
//                    carries on until it reacts. An arm or a shoulder round
//                    a corner is enough to be seen.
//   the first bullet where a real first bullet that quick went: picked from
//                    the library's, from the head, in units at the target,
//                    trailing a moving target as people do; the quicker the
//                    wider. No correction before it: the eye has not had the
//                    time. After it, each correction takes most of what is
//                    left of the miss.
//   on the move      the first bullet does not wait for the stop: it goes
//                    while the counter-strafe is still under way, or mid
//                    swing, as often as the library's did, with the moving
//                    inaccuracy the game gives that speed.
//   a glimpse        you in sight a moment and gone before its shot: as
//                    often as real players did, it fires anyway at where you
//                    were; and a shot at a glimpse leaves its next first
//                    bullet slower and wider, by the library's ratio.
//   the aim          after that the head, or the top of the chest, and the
//                    middle of you deep in a spray. A tremor never goes.
//   the fight        counter-strafe to stop (now and then not quite), shoot,
//                    strafe the other way between bursts, for as long as
//                    real players paused; bursts as long as theirs at the
//                    range, crouched as often. It pulls its recoil down most
//                    of the way and sideways less, a little late, and every
//                    bullet shakes the hand.
//   ADAD fights      some fights are taps: one bullet (or two), a tap of the
//                    strafe key across the line to you, the counter-strafe,
//                    the next tap, the strafe back. The brain says how often
//                    (more far away and with only your head in sight) and how
//                    hard each strafe is.
//   unseen           it knows whether you know where it is: seen, heard
//                    running, heard shooting, hit, all give it away, and a
//                    couple of seconds of none of that and you have lost it.
//                    Then it shift-walks within earshot of you, holds the
//                    angle you are about to walk into when it hears you
//                    coming, and peeks without a jiggle first. Seen and lost
//                    again, it often moves off the spot, quietly, so the next
//                    peek is not where your crosshair waits.
//   corners          with you behind a corner it takes the fight to you the
//                    way its brain does: jiggle shots (out to the edge, a
//                    short burst, back in) or shoulders (out and back, mostly
//                    to bait a shot), more of them when you know about where
//                    it is; then the peek that stays, a wide swing at a run
//                    or a tight one, as far past the edge as theirs. A swing
//                    that finds nobody moves it on toward you, and it peeks
//                    the next corner.
//   the AWP          stop, scope, shoot once, the bolt takes it out of the
//                    scope, strafe out of sight, again
//
// SKILL holds the hand's mechanics (the flick, the corrections, the recoil
// pull, the tremor); the brain holds the decisions and the numbers that make
// them human, and differs per bot: its pro's own profile when the library has
// enough of them, a random real player's otherwise.
//
// Its pace: a bot given its pro's own (duelRounds recordedReaction, in the
// fight being replayed) gets its first shot off as long after first seeing
// you as its pro did, when you turn up as far off its crosshair as its pro's
// enemy did; further off takes the longer flick. Every later sighting, and a
// bot without one, takes the brain's.
//
// Pure: no three, no page. The duel (duelMode.js) gives it the world as two
// questions, `clear(a, b)` (can a line pass, walls and smoke) and where you
// are, and turns the shots it returns into bullets.
//
// Source frame throughout: x, y ground, z up; yaw counter-clockwise from +x
// in degrees; pitch in degrees, positive DOWN.
// ---------------------------------------------------------------------------

import { createPlayerState, createInput, stepPlayer } from '../../shared/sim3d/motion.js';
import { HULL_HALF_WIDE, HULL_STAND, STEP_HEIGHT, TICK_DT } from '../../shared/sim3d/constants.js';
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
import { DuelBrain } from './duelBrain.js';

const DEG = 180 / Math.PI;

/**
 * The hand and the habits around the brain's decisions (duelBrain.js has
 * those). Every number is a range drawn per event, so no two peeks are the
 * same.
 */
export const SKILL = Object.freeze({
  /** Seconds a flick takes: a base, and this much more each time the angle doubles. */
  flickBase: 0.11,
  flickPerBit: 0.035,
  /** Degrees per second, the fastest it turns. */
  maxTurn: 1500,
  /** How fast the hand closes on where it wants to be when looking around, and when tracking, 1/s. */
  idleOmega: 18,
  trackOmega: 34,
  /** Seconds from a flick landing to the first correction, and from each to the next. */
  fixDelay: [0.11, 0.2],
  /** The share of the error a correction leaves, and the degrees it never gets under. */
  fixKeep: [0.15, 0.45],
  fixFloor: 0.11,
  /** Seconds of your movement it cannot be sure of: the faster you cross, the wider it lands. */
  errPerSpeed: 0.03,
  /** Seconds its hand trails you when you move (a little ahead, at best). */
  trackLag: [-0.01, 0.05],
  /** Seconds it takes to notice you changed direction. */
  trackSmooth: 0.09,
  /** Seconds from the crosshair arriving to the click. */
  click: [0.015, 0.07],
  /** Degrees of hand tremor, always there. */
  tremor: 0.08,
  /** Share of its recoil it pulls down, and sideways, per burst, and how late the hand is with it. */
  recoilDown: [0.8, 0.98],
  recoilSide: [0.45, 0.9],
  recoilLag: [0.035, 0.075],
  /** Degrees each bullet of a spray shakes the hand. */
  sprayShake: 0.055,
  /** Share of bursts it starts before it has properly stopped. */
  sloppyStop: 0.12,
  /** Degrees a bullet that hits it throws its aim off. */
  hitShake: 0.4,
  /** Seconds of each ADAD strafe. */
  strafe: [0.12, 0.28],
  /** Units: how far it hears you run. */
  hearRun: 1100,
  /** Half the angle it sees in, degrees. */
  fov: 75,
  /** Seconds it stays on the spot it lost you at before it peeks for you; now and then it waits you out. */
  lostHold: [0.25, 0.6],
  lostWait: [1, 2],
  lostWaitShare: 0.2,
  /** Seconds it stays where its route ended before it comes for you. */
  settle: [0.05, 0.45],
  settleLong: [0.8, 1.6],
  settleLongShare: 0.15,
  /** Seconds it holds the angle a wide swing opened before it moves on. */
  swingHold: [0.25, 0.7],
  /** Its pro's pace for the first sight is off by up to this share either way. */
  paceJitter: 0.12,
  /** Seconds it runs on after a swing that found nobody, before peeking again. */
  advance: [0.6, 1.3],
  /** Units a swing runs past the point it first sees your spot from, when the brain has no say. */
  swingPast: [60, 130],
  /** Share of bots that shift-walk the last stretch to you. The rest run. */
  sneakShare: 0.2,
  /** Seconds since you last saw it, heard it run or heard it shoot after which it reckons you have lost track of it. */
  darkAfter: 2,
  /** Unseen and within this of you (about how far a run is heard): it shift-walks, this often, so it stays unheard. */
  quietRange: 1150,
  darkWalk: 0.85,
  /** Unseen and hearing you come: this often it stops and holds the angle you will walk into, this long. */
  ambushShare: 0.55,
  ambush: [1.2, 3],
  /** Seen and lost: this often it moves off the spot, quietly, this long, before it peeks you again. */
  shiftShare: 0.55,
  shiftFor: [0.35, 0.8],
  /** Share of shoulder peeks that are baits: out only far enough to be seen, and back in without a shot. */
  baitShare: 0.7,
  /** Seconds an ADAD strafe key is held at most, and at least. */
  adadTap: [0.06, 0.3]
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

/**
 * Seconds from the hand starting to move to the first bullet, by how far it
 * has to turn (degrees), as this aim model runs with SKILL: the flick, the
 * click, and the share of long flicks it checks before it shoots. Measured
 * off the bot itself (duelBot.test.js holds it to this), so a pace becomes a
 * reaction by taking this off it.
 */
const PACE_CHAIN = [
  [0, 0.1],
  [5, 0.215],
  [15, 0.32],
  [30, 0.435],
  [60, 0.54],
  [90, 0.6]
];

/** PACE_CHAIN at an angle, in between its points. */
export function paceChain(angle) {
  const a = Math.max(0, Number(angle) || 0);
  for (let i = 1; i < PACE_CHAIN.length; i++) {
    const [a1, t1] = PACE_CHAIN[i];
    if (a <= a1) {
      const [a0, t0] = PACE_CHAIN[i - 1];
      return t0 + ((t1 - t0) * (a - a0)) / (a1 - a0);
    }
  }
  return PACE_CHAIN[PACE_CHAIN.length - 1][1];
}

/**
 * Seconds from sight to a first bullet it never beats: the library's quickest
 * answers are pre-fires and timings that no reaction makes.
 */
export const FIRST_SHOT_MIN = 0.1;
/** Seconds before the hand moves at all, at the least, and from the hand arriving to the click. */
const REACT_MIN = 0.08;
const CLICK_LEAD = 0.02;
/** Units from the head the height it settles on may be: the neck down to the top of the chest, a little over the head. */
const INTENT_LOW = -14;
const INTENT_HIGH = 3;
/** Units/s² a counter-strafe takes off (the sim: 208 to 16 u/s in six ticks). */
const COUNTER_DECEL = 2100;

/** A speed that counts as stopped for the first shot, as a share of the gun's run speed. */
const ACCURATE_SHARE = 0.34;
const ACCURATE_SHARE_SCOPED = 0.25;
/** Units: a cone narrower than this at the target's range will hit the body. */
const CHEST_RADIUS = 6.5;
/** Inside this the bot will shoot while still moving a little. */
const POINT_BLANK = 260;
/** Units to the side it looks for a corner to peek from. */
const PEEK_STEPS = [32, 64, 96, 128, 176, 224, 272, 320];

const clampPitch = (p) => Math.max(-89, Math.min(89, p));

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

/**
 * Its pro's route without a long wait at the end. A route ends where the pro
 * died, and a pro who died holding an angle stood still for the last seconds
 * of it: replayed, that is a bot that never peeks. Keep `keep` seconds of the
 * standing still, so it arrives, and drop the rest.
 *
 * @param {object[]} route  duelRounds routeOf points ({ t, x, y, ... })
 * @param {number} [keep]   seconds of the still tail kept
 * @param {number} [still]  units: closer than this to the last point is still
 */
export function trimRouteHold(route, keep = 0.25, still = 24) {
  if (!Array.isArray(route) || route.length < 2) return route || [];
  const end = route[route.length - 1];
  let i = route.length - 1;
  while (i > 0 && Math.hypot(route[i - 1].x - end.x, route[i - 1].y - end.y) < still) i--;
  if (end.t - route[i].t <= keep) return route;
  const cut = route[i].t + keep;
  return route.filter((p) => p.t <= cut + 1e-9);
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
   * @param {{ ttfs: number, angle: number, own?: boolean }|null} [o.pace]  its pro's first shot after sight in
   *   this fight, s, and the turn it took, deg; only its pro's own (`own`) is used, for the first sight
   * @param {DuelBrain|object} [o.brain]  when it acts and how (duelBrain.js): a brain, or options for
   *   one ({ data, profile }); one of its own from `name` by default
   */
  constructor({ id, name, side, weapon, stats, start, route = [], push = [], known = null, world, rand = Math.random, skill = SKILL, wake = 0.35, pace = null, brain = null }) {
    this.id = id;
    this.name = name || 'Bot';
    this.side = side === 'CT' ? 'CT' : 'T';
    this.weapon = String(weapon || 'ak47');
    this.stats = stats || null;
    this.skill = skill;
    this.rand = rand;
    this.world = world;
    this.route = trimRouteHold(route);
    this.push = push;
    this.wake = wake;
    this.pace =
      pace && Number.isFinite(pace.ttfs) && pace.own !== false
        ? { ttfs: pace.ttfs, angle: Math.max(0, Number(pace.angle) || 0) }
        : null;
    // A brain given whole, or the options for one of its own (a table, a profile).
    this.brain =
      brain instanceof DuelBrain
        ? brain
        : new DuelBrain({ name: this.name, awp: (stats?.zoomLevels || 0) > 0 && !!stats?.unzoomAfterShot, rand, ...(brain || {}) });
    /** Someone is finding its ways for it (the duel: pathWanted / setPath). */
    this.pathing = false;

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
      phase: this.route.length ? 'route' : 'hold',
      visible: false,
      spottedAt: -Infinity,
      reactAt: Infinity,
      lastSeenAt: -Infinity,
      known: known ? { ...known } : null,
      alerted: false,
      contact: false,
      heardShotAt: -Infinity,
      heardStepAt: -Infinity,
      /** The parts of you in sight this tick; `shoulder` only when nothing else is (an arm round a corner). */
      seen: { head: false, chest: false, pelvis: false, shoulder: null },
      /** Times it has had you in sight this duel. */
      sightings: 0,
      /** This sighting: when the first bullet goes, how fast it may still be moving then, and whether it has gone. */
      shootAt: Infinity,
      moveCap: 0.34,
      firstDone: true,
      /** Of this sighting: only ever a shoulder; and the crosshair angle it started at. */
      shoulderOnly: false,
      spotAngle: 0,
      /** A shot it is going to take at where you were, though you are gone (a glimpse). */
      commitAt: 0,
      /** It shot at a glimpse and you got away: the next first bullet is slower and wider, until then. */
      rattle: null,
      glimpseShot: false,
      /** This fight it goes for the head; otherwise the top of the chest. */
      high: true,
      point: { x: 0, y: 0, z: 0 },
      /** Where the hand is heading is off by this; a correction shrinks it toward `intent`, the height it means to hit. */
      err: { yaw: 0, pitch: 0 },
      intent: { yaw: 0, pitch: 0 },
      tremor: { yaw: 0, pitch: 0 },
      /** The hand: how fast it is turning, and how hard it is closing on `look`. */
      aimVel: { yaw: 0, pitch: 0 },
      omega: skill.idleOmega,
      landAt: Infinity,
      fixAt: Infinity,
      clickAt: 0,
      /** You, as its hand follows you: the angles, how fast they change, how fast you cross. */
      want: { yaw: 0, pitch: 0, dist: 0, on: false },
      rate: { yaw: 0, pitch: 0 },
      cross: 0,
      lag: 0.02,
      /** The recoil it is pulling against, how much of it, how late; and what a spray shakes loose. */
      pull: { yaw: 0, pitch: 0 },
      shake: { yaw: 0, pitch: 0 },
      down: 0.9,
      side: 0.7,
      pullTau: 0.05,
      lostFor: 0.4,
      sneaky: rand() < skill.sneakShare,
      /** It wants a way found to where it thinks you are (pathWanted / setPath). */
      replan: !!known,
      pathGoal: null,
      /** The way it is on was found for it (setPath), not the recorded line. */
      planned: false,
      aheadIx: 0,
      aheadAt: -1,
      fight: null,
      peek: null,
      // Without a route of its own it starts by settling where it stands.
      holdUntil: this.route.length ? 0 : between(rand, [0.6, 1.6]),
      /** Walking on after a swing that found nobody, until then. */
      advanceUntil: 0,
      nextProbeAt: 0,
      directBlockedUntil: 0,
      pathIx: 0,
      stuckFor: 0,
      lastPos: { x: start.x, y: start.y },
      /** When you last had word of where it is: saw it, heard it run, heard it shoot, hit it. You know its start. */
      revealedAt: 0,
      /** Whether this unseen spell it shift-walks near you (drawn each time it gives itself away). */
      darkWalk: rand() < skill.darkWalk,
      /** Holding an angle for you to walk into, until then; one per unseen spell. */
      ambushUntil: 0,
      ambushDone: false,
      /** Moving off the spot it was last seen at: { dir, until }; and whether it is going to. */
      shift: null,
      shiftPending: false,
      /** The side of the corner to peek next, after a shift (the other one from last time). */
      preferSide: 0
    };
  }

  /** You have word of where it is now. */
  _reveal() {
    const m = this.mind;
    if (this.time - m.revealedAt > this.skill.darkAfter) {
      m.darkWalk = this.rand() < this.skill.darkWalk;
      m.ambushDone = false;
    }
    m.revealedAt = this.time;
  }

  /**
   * You have no idea where it is: not seen, not heard running or shooting
   * for a while. It knows that, and plays on it: it shift-walks, waits for
   * you, peeks without giving anything away first.
   */
  get dark() {
    return this.time - this.mind.revealedAt > this.skill.darkAfter;
  }

  /** Shift-walk here: a sneaky one on the last stretch, or an unseen one within earshot of you. */
  _quiet(dKnown) {
    const m = this.mind;
    if (m.sneaky && dKnown < 500) return true;
    return this._youAlive !== false && this.dark && m.darkWalk && dKnown < this.skill.quietRange;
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
    this._reveal();
    if (from) m.known = { x: from.x, y: from.y, z: from.z };
    // A bullet landing throws the hand off: it has to find you again.
    m.err.yaw += gauss(this.rand) * this.skill.hitShake;
    m.err.pitch += gauss(this.rand) * this.skill.hitShake * 0.7;
    if (Number.isFinite(m.fixAt)) m.fixAt = Math.max(m.fixAt, this.time + this.skill.fixDelay[0]);
    if (this.hp <= 0) {
      this.alive = false;
      this.input.forward = this.input.side = 0;
    }
    return this.hp;
  }

  /**
   * Where it wants a way found to, or null. The duel runs the search
   * (duelPath.js) on the map's collision and hands the way back with setPath.
   */
  pathWanted() {
    const m = this.mind;
    return this.alive && m.replan && m.known && !m.visible ? m.known : null;
  }

  /**
   * The way to walk to `goal`: feet positions from about where it stands. No
   * way found (`points` null): it keeps the line it had.
   */
  setPath(points, goal) {
    const m = this.mind;
    m.replan = false;
    m.pathGoal = { x: goal.x, y: goal.y, z: goal.z };
    if (!points || points.length < 2) return;
    this.push = points;
    m.pushStarted = true;
    m.planned = true;
    m.aheadAt = -1;
    // Joined near its start: the way was found from where it stood a moment
    // ago, and a later stretch that happens to pass close by (a floor up,
    // the other side of a wall) is not where it is.
    const p = this.sim.pos;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < points.length && i < 30; i++) {
      const d = Math.hypot(points[i].x - p.x, points[i].y - p.y, (points[i].z - p.z) * 3);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    m.pathIx = best;
  }

  /** Word of where you are, from a team that can see the round: about there. */
  hint(at) {
    if (!this.alive) return;
    const m = this.mind;
    if (m.visible) return;
    m.known = { x: at.x, y: at.y, z: at.z };
    m.alerted = true;
    // The way it has leads somewhere else, or it has walked it to the end.
    const g = m.pathGoal;
    if (!g || m.pathIx >= this.push.length || Math.hypot(at.x - g.x, at.y - g.y) > 60) m.replan = true;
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
    /** Someone to stay unheard by. */
    this._youAlive = !!t?.alive;

    if (this._tick % 2 === 0 || m.visible) this._perceive(ctx);
    this._listen(t);
    if (m.visible && t?.alive) this._follow(t);
    let want = null;
    if (this.time < this.wake) want = { keys: { forward: 0, side: 0 } };
    else if (m.visible && this.time >= m.reactAt && t?.alive) want = this._fight(ctx);
    else if (m.visible) want = this._react();
    else if (m.contact || m.alerted) want = this._hunt(ctx);
    else want = this._approach(ctx);

    // A glimpse it had already pulled the trigger on in its head: the bullet
    // goes where you were.
    if (m.commitAt && !m.visible && this.time >= m.commitAt) this._commitShot();

    this._reloadIfIdle();
    this._drive(want);
    this._steerAim(dt);
    this._stepWeapon(dt);
    stepPlayer(this.sim, this.input, this.world, dt);
    this._unstick(want, dt);
    // Running within earshot gives it away, as your steps do you (duelMode's `running`).
    if (t?.alive && this.speed > 135 && this.sim.onGround && !this.input.walk && (this.sim.duckAmount || 0) < 0.5) {
      if (Math.hypot(t.pos.x - this.sim.pos.x, t.pos.y - this.sim.pos.y) < this.skill.hearRun) this._reveal();
    }
    return this.events;
  }

  // ---- senses ---------------------------------------------------------------

  _perceive(ctx) {
    const m = this.mind;
    const t = ctx.target;
    const eye = this.eye;
    const s = m.seen;
    s.head = s.chest = s.pelvis = false;
    s.shoulder = null;
    // Before its round is live it has seen nothing: the reaction starts then.
    if (t?.alive && this.time >= this.wake) {
      const dir = anglesTo(eye, t.chest);
      const off = Math.abs(wrap180(dir.yaw - this.view.yaw));
      const close = Math.hypot(t.chest.x - eye.x, t.chest.y - eye.y) < 180;
      if (off <= this.skill.fov || close) {
        s.head = !!t.head && ctx.clear(eye, t.head);
        s.chest = !!t.chest && ctx.clear(eye, t.chest);
        s.pelvis = !s.head && !s.chest && !!t.pelvis && ctx.clear(eye, t.pelvis);
        // Nothing of the middle of you: an arm or a shoulder round the edge
        // still shows (the library's players fired at those too).
        if (!s.head && !s.chest && !s.pelvis && t.chest) s.shoulder = this._shoulderSeen(ctx, eye, t);
      }
    }
    if (s.head || s.chest || s.pelvis || s.shoulder) {
      if (!m.visible) this._spotted(t);
      else if (!s.shoulder) m.shoulderOnly = false;
      m.visible = true;
      // In sight both ways: you have seen it too.
      this._reveal();
      m.shift = null;
      m.ambushUntil = 0;
      m.lastSeenAt = this.time;
      m.known = { x: t.pos.x, y: t.pos.y, z: t.pos.z };
      m.contact = true;
      m.alerted = true;
    } else if (m.visible) {
      m.visible = false;
      m.fight = null;
      m.want.on = false;
      m.omega = this.skill.idleOmega;
      m.fixAt = Infinity;
      const k = this.skill;
      m.lostFor = between(this.rand, this.rand() < k.lostWaitShare ? k.lostWait : k.lostHold);
      // A jiggle on its way back in goes a step past the edge, not just to it.
      if (m.peek?.step === 'back') m.peek.until = this.time + between(this.rand, [0.06, 0.14]);
      // You know where it was just now: now and then it does not peek you
      // again from the same spot. A corner it is still working through
      // (jiggles, shoulders, the peek after them) is finished as planned.
      const planning = !!m.peek && m.peek.step !== 'swing' && m.peek.step !== 'hold';
      m.shiftPending = !planning && this.rand() < this.skill.shiftShare;
      this._lostGlimpse();
    }
  }

  /** A shoulder of yours in sight, the one nearer the edge, or null: a body's half width to each side, at the chest. */
  _shoulderSeen(ctx, eye, t) {
    const dx = t.chest.x - eye.x;
    const dy = t.chest.y - eye.y;
    const L = Math.hypot(dx, dy) || 1;
    const px = (-dy / L) * 14;
    const py = (dx / L) * 14;
    const z = t.chest.z + 4;
    for (const k of [1, -1]) {
      const p = { x: t.chest.x + px * k, y: t.chest.y + py * k, z };
      if (ctx.clear(eye, p)) return p;
    }
    return null;
  }

  /**
   * You went out of sight. Gone before its first bullet: a short look and a
   * trigger already on its way goes anyway, at where you were, as often as
   * the library's players did (DuelBrain.commitChance). Any shot at a glimpse
   * leaves it rattled for its next look at you.
   */
  _lostGlimpse() {
    const m = this.mind;
    const seen = this.time - m.spottedAt;
    if (seen <= 0.45 && m.glimpseShot) this._rattled();
    if (m.firstDone || !(m.shootAt > this.time)) return;
    const c = this.brain.commitChance(seen, m.shootAt - m.spottedAt, m.spotAngle, m.shoulderOnly);
    if (this.rand() < c) m.commitAt = Math.max(this.time + TICK_DT, m.shootAt);
    m.firstDone = true;
  }

  _rattled() {
    const r = this.brain.rattle();
    this.mind.rattle = { at: this.time, until: this.time + r.within, err: r.err, errSoon: r.errSoon, soon: r.soon, time: r.time };
  }

  /** The glimpse shot: once, at where the hand is, if the gun will. */
  _commitShot() {
    const m = this.mind;
    m.commitAt = 0;
    if (this.time > m.lastSeenAt + 0.6) return;
    if (this.time < this.nextShotAt || this.reloading || this.clip <= 0 || !this.stats) return;
    if (this.isAwp && !this.scoped) return;
    this._fire();
    this._rattled();
  }

  /** The part of you it is trying to put the bullet in, of the parts it can see. */
  _aimPoint(t) {
    const m = this.mind;
    const s = m.seen;
    if (s.shoulder) return s.shoulder;
    if (!s.chest) return s.head ? t.head : t.pelvis || t.chest;
    if (this.isAwp || !s.head) return t.chest;
    // The head, or the top of the chest. Deep in a spray the hand is busy
    // with the recoil and it is the middle of you.
    const k = (m.fight?.fired || 0) >= 4 ? 0.15 : m.high ? 1 : 0.45;
    const p = m.point;
    p.x = t.chest.x + (t.head.x - t.chest.x) * k;
    p.y = t.chest.y + (t.head.y - t.chest.y) * k;
    p.z = t.chest.z + (t.head.z - t.chest.z) * k;
    return p;
  }

  /**
   * You, as the hand follows you: the angles to the part it wants, a little
   * behind where you are when you move, how fast those angles are changing
   * (it takes a moment to notice a change of direction), and how fast you
   * cross its view.
   */
  _follow(t) {
    const m = this.mind;
    const eye = this.eye;
    const p = this._aimPoint(t);
    const vx = t.vel?.x || 0;
    const vy = t.vel?.y || 0;
    const ax = p.x - vx * m.lag - eye.x;
    const ay = p.y - vy * m.lag - eye.y;
    const az = p.z - eye.z;
    const flat = Math.hypot(ax, ay) || 1;
    const yaw = Math.atan2(ay, ax) * DEG;
    const pitch = -Math.atan2(az, flat) * DEG;
    const w = m.want;
    if (w.on) {
      const a = 1 - Math.exp(-TICK_DT / this.skill.trackSmooth);
      m.rate.yaw += (wrap180(yaw - w.yaw) / TICK_DT - m.rate.yaw) * a;
      m.rate.pitch += ((pitch - w.pitch) / TICK_DT - m.rate.pitch) * a;
    } else {
      m.rate.yaw = m.rate.pitch = 0;
    }
    w.yaw = yaw;
    w.pitch = pitch;
    w.dist = Math.hypot(flat, az);
    w.on = true;
    const rx = vx - this.sim.vel.x;
    const ry = vy - this.sim.vel.y;
    m.cross = (Math.abs(rx * ay - ry * ax) / (flat * flat)) * DEG;
  }

  /**
   * First sight. The brain says when the first bullet goes (the library's
   * time from sight to a first shot, for a crosshair this far off), how fast
   * it may still be moving then, and where that bullet's crosshair is (a real
   * first shot as quick as this one: the quicker, the wider). The hand is
   * set going so it gets there on time: a reaction, then the flick, and no
   * correction before the bullet.
   */
  _spotted(t) {
    const m = this.mind;
    const s = this.skill;
    // The head is where the angles are taken from; how high it really aims
    // is the brain's (m.intent).
    m.high = true;
    m.fight = null;
    m.want.on = false;
    m.commitAt = 0;
    m.glimpseShot = false;
    m.shoulderOnly = !!m.seen.shoulder;
    const point = this._aimPoint(t);
    const want = anglesTo(this.eye, point);
    const size = angleBetween(want, this.aim);
    m.spottedAt = this.time;
    m.spotAngle = size;
    const rattle = m.rattle && this.time < m.rattle.until ? m.rattle : null;
    m.rattle = null;

    // WHEN. Its pro's own answer in this very fight for the first sight (a
    // wider turn than its pro had takes longer), the brain's after that.
    let t1;
    if (m.sightings === 0 && this.pace) {
      t1 = (this.pace.ttfs + paceChain(size) - paceChain(this.pace.angle)) * (1 - s.paceJitter + 2 * s.paceJitter * this.rand());
    } else {
      t1 = this.brain.firstShot(size);
    }
    if (rattle) t1 *= rattle.time;
    t1 = Math.max(FIRST_SHOT_MIN, t1);
    m.sightings++;
    m.shootAt = this.time + t1;
    m.firstDone = false;
    m.moveCap = this.brain.shootSpeed(this._role(t));

    // The hand: a reaction, then a flick that lands by the time the bullet
    // goes. A bullet due sooner than its hand would get there makes the
    // flick quicker, as far as a hand goes.
    const T = this._flickTime(size) * (0.85 + 0.3 * this.rand());
    const react = Math.min(t1 - 0.02, Math.max(REACT_MIN, t1 - T - CLICK_LEAD));
    m.reactAt = this.time + react;
    const quick = Math.max(0.3, Math.min(1, (t1 - react - CLICK_LEAD) / T));
    // The first bullet's trail of a moving target is in its aim (below).
    m.lag = 0;
    this._flick(m.reactAt, T * quick);
    // WHERE.
    const aim = this.brain.firstAim(t1, size);
    if (rattle) {
      const k = this.time - rattle.at <= rattle.soon ? rattle.errSoon : rattle.err;
      aim.lead *= k;
      aim.up *= k;
    }
    this._firstAimError(t, want, aim);
    // No correction before the bullet: the eye has not had the time.
    m.fixAt = Math.max(m.fixAt, m.shootAt + 0.02);
    this._newBurst();
    // A bait runs to its end, jiggle shots go on from behind the corner, and
    // a swing under way is run out to where it was going.
    const p = m.peek;
    m.peek = p && (p.bait || p.style === 'jiggle' || p.step === 'swing') ? p : null;
  }

  /** Who is doing the moving as it sees you: 'peeker' (it is), 'holder' (you are), 'both' or 'none'. */
  _role(t) {
    const me = this.speed > 60;
    const you = Math.hypot(t?.vel?.x || 0, t?.vel?.y || 0) > 60;
    return me && you ? 'both' : me ? 'peeker' : you ? 'holder' : 'none';
  }

  /** Seconds a flick of `size` degrees takes on average. */
  _flickTime(size) {
    const s = this.skill;
    return (s.flickBase + s.flickPerBit * Math.log2(1 + size / 3)) * 1.05;
  }

  /**
   * The first bullet's crosshair, from the brain's `{ lead, up }` (units at
   * you, from your head; an AWP's from your chest), as an error on the angles
   * the hand is heading for (`want`, at the part it aims at).
   */
  _firstAimError(t, want, aim) {
    const m = this.mind;
    const eye = this.eye;
    const s = m.seen;
    const ref = this.isAwp ? t.chest : s.shoulder ? s.shoulder : s.head || s.chest ? t.head : this._aimPoint(t);
    const dx = ref.x - eye.x;
    const dy = ref.y - eye.y;
    const L = Math.hypot(dx, dy) || 1;
    // Sideways, to its left; ahead of you is the way you are going.
    const lx = -dy / L;
    const ly = dx / L;
    const lat = (t.vel?.x || 0) * lx + (t.vel?.y || 0) * ly;
    const sign = Math.abs(lat) > 40 ? Math.sign(lat) : this.rand() < 0.5 ? -1 : 1;
    const p = { x: ref.x + lx * aim.lead * sign, y: ref.y + ly * aim.lead * sign, z: ref.z + aim.up };
    const a = anglesTo(eye, p);
    m.err.yaw = wrap180(a.yaw - want.yaw);
    m.err.pitch = a.pitch - want.pitch;
    // Where its corrections take it afterwards: the height this player aims
    // at (the library's crosshairs sit about the neck), straight on.
    const up = this.isAwp ? 0 : Math.max(INTENT_LOW, Math.min(INTENT_HIGH, aim.up));
    const ai = anglesTo(eye, { x: ref.x, y: ref.y, z: ref.z + up });
    m.intent.yaw = wrap180(ai.yaw - want.yaw);
    m.intent.pitch = ai.pitch - want.pitch;
  }

  /**
   * A flick from `from`, taking `T` seconds: the hand speeds up into it and
   * slows out of it (a critically damped follower, closing in this time), and
   * the eye sees where it landed a moment later. Where it lands is the first
   * bullet's error (_firstAimError).
   */
  _flick(from, T) {
    const m = this.mind;
    m.omega = 6.6 / T;
    m.landAt = from + T;
    m.fixAt = m.landAt + between(this.rand, this.skill.fixDelay);
    m.clickAt = 0;
  }

  /** How well this burst's recoil is going to be held. */
  _newBurst() {
    const m = this.mind;
    const s = this.skill;
    m.down = between(this.rand, s.recoilDown);
    m.side = between(this.rand, s.recoilSide);
    m.pullTau = between(this.rand, s.recoilLag);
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

  /** Its pro's own route, on the round's clock; then a beat; then it comes for you. */
  _approach(ctx) {
    const m = this.mind;
    if (m.phase === 'route') {
      const end = this.route[this.route.length - 1];
      // The route runs on the round's clock from the moment it wakes.
      const clock = this.time - this.wake;
      if (!end || clock > end.t + 0.1) {
        m.phase = 'hold';
        // Mostly it comes straight on; now and then it waits a while first.
        const k = this.skill;
        m.holdUntil = this.time + between(this.rand, this.rand() < k.settleLongShare ? k.settleLong : k.settle);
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
      // It is their round: they know about where you are. Go and peek it
      // rather than wait for you to come round the corner.
      if (m.known && ctx) {
        m.alerted = true;
        return this._hunt(ctx);
      }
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

  /** Along the way you came in, at a run; a few of them shift-walk the last stretch. */
  _walkPush() {
    const m = this.mind;
    if (!m.pushStarted) {
      m.pushStarted = true;
      m.pathIx = this._nearestPushIx();
    }
    // A way to you is being found: a moment's wait beats setting off down
    // the wrong one. Not for long: the line it has is better than standing.
    if (this.pathing && m.replan && !m.pathGoal && this.time < this.wake + 3) return { keys: this._stopKeys() };
    if (this.isAwp && this.scoped) this._setScope(false);
    const pos = this.sim.pos;
    if (m.planned) {
      // A found way turns every half body width: a spot is passed when it
      // stands on it, whichever of the next few that is.
      for (let i = Math.min(this.push.length, m.pathIx + 7) - 1; i >= m.pathIx; i--) {
        const q = this.push[i];
        if (Math.hypot(q.x - pos.x, q.y - pos.y) <= 12 && Math.abs(q.z - pos.z) < 40) {
          m.pathIx = i + 1;
          m.aheadAt = -1;
          break;
        }
      }
    } else {
      while (m.pathIx < this.push.length) {
        const p = this.push[m.pathIx];
        if (Math.hypot(p.x - pos.x, p.y - pos.y) > 40) break;
        m.pathIx++;
      }
    }
    const known = m.known;
    const dKnown = known ? Math.hypot(known.x - this.sim.pos.x, known.y - this.sim.pos.y) : Infinity;
    if (known && dKnown < 2600) {
      const eyeK = { x: known.x, y: known.y, z: known.z + 64 };
      this.look = anglesTo(this.eye, eyeK);
    }
    const p = m.planned ? this._ahead() : this.push[m.pathIx];
    if (!p) {
      // The end of the way and you are still somewhere else: another one.
      if (known && dKnown > 140) m.replan = true;
      return { keys: this._stopKeys() };
    }
    const dx = p.x - this.sim.pos.x;
    const dy = p.y - this.sim.pos.y;
    const d = Math.hypot(dx, dy) || 1;
    if (!(known && dKnown < 2600)) this.look = { yaw: Math.atan2(dy, dx) * DEG, pitch: 2 };
    return { keys: keysToward({ x: dx / d, y: dy / d }, this.view.yaw), walk: this._quiet(dKnown), moving: true };
  }

  /**
   * The spot on a found way to walk at: the furthest of the next few a body
   * can go straight to from here. Aim past a turn and the body catches the
   * corner the way goes round (a door jamb, and it stood pushing at it);
   * take every turn and it walks like a chess king.
   */
  _ahead() {
    const m = this.mind;
    if (m.pathIx >= this.push.length) return undefined;
    if (this._tick < m.aheadAt + 4 && m.aheadIx >= m.pathIx && m.aheadIx < this.push.length) return this.push[m.aheadIx];
    const pos = this.sim.pos;
    const up = Number(STEP_HEIGHT);
    const a = { x: pos.x, y: pos.y, z: pos.z + up };
    const b = { x: 0, y: 0, z: 0 };
    let ix = m.pathIx;
    if (this.world?.traceHull) {
      for (let i = Math.min(this.push.length - 1, m.pathIx + 6); i > m.pathIx; i--) {
        const q = this.push[i];
        b.x = q.x;
        b.y = q.y;
        b.z = Math.max(q.z, pos.z) + up;
        const t = this.world.traceHull(a, b, HULL_HALF_WIDE, HULL_STAND);
        if (!t.startSolid && t.fraction >= 1) {
          ix = i;
          break;
        }
      }
    }
    m.aheadIx = ix;
    m.aheadAt = this._tick;
    return this.push[ix];
  }

  /**
   * Toward where it thinks you are when nothing is left to peek from here:
   * straight at the spot when it is in plain view (and you are not on it),
   * along your way in when it is round a corner. Reaching the spot with
   * nobody there, it lets it go and carries on along your way in.
   */
  _closeIn(ctx, knownEye, dKnown) {
    const m = this.mind;
    if (dKnown < 140) {
      m.known = null;
      m.alerted = false;
      m.contact = false;
      m.peek = null;
      m.advanceUntil = 0;
      return this._walkPush();
    }
    // A way found for it is the way a body can go: seeing the spot is not
    // being able to walk at it (a railing, a drop, a box).
    if (m.planned && m.pathIx < this.push.length) return this._walkPush();
    // Round a corner, or straight was tried and something low was in the way.
    if (this.time < m.directBlockedUntil || !ctx.clear(this.eye, knownEye)) return this._walkPush();
    const dx = knownEye.x - this.sim.pos.x;
    const dy = knownEye.y - this.sim.pos.y;
    const d = Math.hypot(dx, dy) || 1;
    if (this.isAwp && this.scoped) this._setScope(false);
    return { keys: keysToward({ x: dx / d, y: dy / d }, this.view.yaw), walk: this._quiet(dKnown), moving: true };
  }

  // ---- contact ------------------------------------------------------------------

  /** Seen, not yet reacted: the hand stays where it was, the body carries on with what it was doing. */
  _react() {
    const p = this.mind.peek;
    if (p && p.step !== 'wait' && p.step !== 'hold') return this._peekStep();
    const inp = this.input;
    return { keys: { forward: inp.forward, side: inp.side }, walk: inp.walk, duck: inp.duck, moving: this._moving };
  }

  _fight(ctx) {
    const m = this.mind;
    const w = m.want;
    this.look = { yaw: w.yaw + m.err.yaw + m.tremor.yaw, pitch: w.pitch + m.err.pitch + m.tremor.pitch };
    // A bait peek runs to the end before it fights (see _hunt).
    if (m.peek?.bait && (m.peek.step === 'out' || m.peek.step === 'in')) return this._peekStep(ctx);
    // So does a swing: running on past where it first saw you is what makes
    // it wide. Then it stops and shoots; or, when its first bullet is due and
    // it shoots on the move (the brain's moveCap), it fires mid-swing.
    if (m.peek?.step === 'swing') {
      if (this.time < m.peek.until) {
        if (!m.firstDone && !this.isAwp && this._canShoot(w.dist, true)) this._fire();
        return this._peekStep();
      }
      m.peek = null;
    }
    if (this.reloading) return this._dodge(w.dist);
    return this.isAwp ? this._fightAwp(w.dist) : this._fightRifle(w.dist);
  }

  /** The jiggle it is in the middle of, while it still has shots to take from the corner. */
  _jiggling() {
    const p = this.mind.peek;
    return p && p.style === 'jiggle' && p.count < p.max ? p : null;
  }

  /** A jiggle shot is done: back behind the corner it came out from. */
  _toCover(f, jig) {
    f.step = 'cover';
    f.until = this.time + 0.7;
    jig.step = 'back';
    jig.until = this.time + 0.7;
    return this._cover(f);
  }

  /** On the way back in. Losing sight of you ends the fight by itself (_perceive). */
  _cover(f) {
    const p = this.mind.peek;
    if (!p || this.time >= f.until) {
      // Nowhere to hide from here: it is a fight in the open now.
      this.mind.peek = null;
      f.step = 'strafe';
      f.until = this.time + between(this.rand, this.skill.strafe);
      return { keys: { forward: 0, side: f.dir } };
    }
    return { keys: keysToward({ x: -p.dir.x, y: -p.dir.y }, this.view.yaw) };
  }

  /** Bullets in a burst at this range, as the library's players fired them (the brain). */
  _burstFor(dist) {
    return this.brain.burst(dist);
  }

  _fightRifle(dist) {
    const m = this.mind;
    const s = this.skill;
    // From a jiggle it is two or three bullets and back in, not a spray; an
    // ADAD fight is taps.
    const burst = () =>
      f?.adad ? this.brain.tap(dist) : this._jiggling() ? Math.min(this._burstFor(dist), 1 + Math.floor(this.rand() * 3)) : this._burstFor(dist);
    let f = m.fight;
    if (!f) {
      // Fought ADAD (tap, strafe across, stop, tap, strafe back) as often as
      // the brain says for the range and for a fight at only your head.
      const s0 = m.seen;
      const headOnly = !!s0.head && !s0.chest && !s0.pelvis;
      const adad = !this._jiggling() && this.rand() < this.brain.adadFight(dist, headOnly);
      f = m.fight = {
        step: this.speed > this.runSpeed * ACCURATE_SHARE ? 'stop' : 'shoot',
        until: this.time + 0.12,
        dir: this.rand() < 0.5 ? -1 : 1,
        adad,
        taps: 0,
        burst: 0,
        fired: 0,
        crouch: adad ? false : this.brain.crouch(dist),
        sloppy: this.rand() < s.sloppyStop
      };
      f.burst = burst();
    }
    if (f.step === 'cover') return this._cover(f);
    if (f.step === 'strafe') {
      // An ADAD strafe is a tap of the key: let go at the brain's speed.
      const tapped = f.peak && this.time >= f.from + s.adadTap[0] && this.speed >= f.peak * this.runSpeed;
      if (this.time >= f.until || tapped) {
        f.step = 'stop';
        f.until = this.time + 0.12;
      }
      return { keys: { forward: 0, side: f.dir } };
    }
    if (f.step === 'stop') {
      // The first bullet of a sighting does not wait for the stop: it goes
      // when it goes, the counter-strafe still under way.
      const early = !m.firstDone && this._canShoot(dist, true);
      // Nor does the stop start the moment it sees you. It keeps going as it
      // was, and only stops in time to be down to the speed it shoots at
      // (the brain's moveCap) when the bullet is due.
      const going = !early && this._firstStop(f);
      if (going) {
        f.until = this.time + 0.12;
        return going;
      }
      if (early || this.speed <= this.runSpeed * ACCURATE_SHARE * 0.8 || this.time >= f.until) {
        f.step = 'shoot';
        f.burst = burst();
        f.fired = 0;
        f.sloppy = this.rand() < s.sloppyStop;
        this._newBurst();
        if (early) {
          this._fire();
          f.fired = 1;
        }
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
      // The tap is gone: straight onto the strafe, the gun recovering on the way.
      if (f.adad && f.fired >= f.burst) return this._adadStrafe(f);
    } else if (f.adad) {
      return this._adadStrafe(f);
    } else if (this.time >= this.nextShotAt) {
      const jig = this._jiggling();
      if (jig) return this._toCover(f, jig);
      // Between bursts: strafe one way or the other, the ADAD. Up close a
      // spray mostly keeps going; far away it sometimes just holds still.
      const strafe = dist < 350 ? this.rand() < 0.45 : dist > 1800 ? this.rand() < 0.5 : this.rand() < 0.85;
      if (strafe) {
        f.step = 'strafe';
        f.dir = this.rand() < 0.75 ? -f.dir : f.dir;
        // The library's pause between one burst and the next, less the stop
        // and the click that end it.
        f.until = this.time + Math.max(s.strafe[0] * 0.5, this.brain.burstGap() - 0.14);
        f.crouch = this.brain.crouch(dist);
      } else {
        f.burst = burst();
        f.fired = 0;
        this._newBurst();
      }
    }
    return { keys: counterKeys(this.sim.vel, this.view.yaw), duck: f.crouch };
  }

  /**
   * ADAD: off the tap, a tap of the strafe key across the line to you, the
   * other way from the last one as often as the library's players turned;
   * held until it is moving as fast across as theirs were. The stop and the
   * next tap follow (strafe, stop, shoot).
   */
  _adadStrafe(f) {
    const st = this.brain.adadStrafe();
    if (f.taps > 0 && this.rand() < st.reverse) f.dir = -f.dir;
    f.taps++;
    f.step = 'strafe';
    f.peak = st.peak;
    f.from = this.time;
    f.until = this.time + this.skill.adadTap[1];
    f.crouch = false;
    return { keys: { forward: 0, side: f.dir } };
  }

  _fightAwp(dist) {
    const m = this.mind;
    let f = m.fight;
    if (!f) {
      const ready = this.scoped && this.speed <= 40;
      f = m.fight = { step: ready ? 'scope' : 'stop', until: this.time + 0.12, dir: this.rand() < 0.5 ? -1 : 1, settle: 0 };
    }
    if (f.step === 'cover') return this._cover(f);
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
      // Out of sight while the bolt works: back behind its corner when it
      // came from one, a strafe in the open otherwise.
      const p = m.peek;
      if (p?.dir && p.style === 'jiggle') return this._toCover(f, p);
      f.step = 'strafe';
      f.dir = -f.dir;
      f.until = this.time + between(this.rand, [0.18, 0.32]);
    }
    return { keys: counterKeys(this.sim.vel, this.view.yaw) };
  }

  /** Reloading in sight: get out of the line, or at least do not stand still. */
  _dodge() {
    const m = this.mind;
    if (m.peek?.dir) return { keys: keysToward({ x: -m.peek.dir.x, y: -m.peek.dir.y }, this.view.yaw) };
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
    const m = this.mind;
    if (!m.firstDone) return this._firstReady(dist);
    // The crosshair has to have arrived where the hand is taking it (which
    // is not always where you are), and then the finger takes its moment.
    const tol = Math.max(0.3, Math.atan2(4.5, Math.max(1, dist)) * DEG);
    const off = angleBetween(this.aim, this.look);
    if (off > tol) {
      // A small correction does not start the finger over; losing you does.
      if (off > tol * 3) m.clickAt = 0;
      return false;
    }
    if (!m.clickAt) m.clickAt = this.time + between(this.rand, this.skill.click);
    if (this.time < m.clickAt) return false;
    // Stopped first; now and then not quite, and the gun says so.
    const sloppy = !!m.fight?.sloppy;
    const share = (this.scoped ? ACCURATE_SHARE_SCOPED : ACCURATE_SHARE) * (sloppy ? 1.9 : 1);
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
    const allow = (dist > 1200 ? 1.25 : dist > 600 ? 1.8 : 3) * (sloppy ? 3 : 1);
    return now <= Math.max(rest * allow, CHEST_RADIUS / Math.max(1, dist)) + 1e-6;
  }

  /**
   * The first bullet of a sighting goes when the brain said, wherever the
   * hand has got to, and whether or not the gun has settled: no faster than
   * it was going to shoot moving (`moveCap`), and a moment's grace for a hand
   * still on its way.
   */
  _firstReady(dist) {
    const m = this.mind;
    if (this.time < m.shootAt) return false;
    const tol = Math.max(0.3, Math.atan2(4.5, Math.max(1, dist)) * DEG);
    if (angleBetween(this.aim, this.look) > tol * 2 && this.time < m.shootAt + 0.06) return false;
    const cap = this.isAwp ? Math.min(m.moveCap, ACCURATE_SHARE_SCOPED) : m.moveCap;
    // Within half a tick of braking of it: the stop is timed to land there.
    return this.speed <= this.runSpeed * Math.max(0.05, cap) + COUNTER_DECEL * TICK_DT * 0.5;
  }

  /**
   * Its feet while its first bullet is still to come: the keys it had when
   * the fight began, for as long as a counter-strafe still has time to bring
   * it down to its moveCap by then (or while it is not over it, also while
   * the hand is still arriving after the bullet was due); the counter-strafe
   * otherwise. Null when the first bullet is not pending.
   */
  _firstStop(f) {
    const m = this.mind;
    if (m.firstDone || !Number.isFinite(m.shootAt)) return null;
    const inp = this.input;
    if (!f.go) f.go = { forward: inp.forward, side: inp.side, walk: inp.walk, duck: inp.duck };
    const cap = this.isAwp ? Math.min(m.moveCap, ACCURATE_SHARE_SCOPED) : m.moveCap;
    // Half a tick of braking over it still counts as at it (_firstReady).
    const over = this.speed - this.runSpeed * Math.max(0.05, cap) - COUNTER_DECEL * TICK_DT * 0.5;
    const g = f.go;
    if (over <= 0 || this.time + over / COUNTER_DECEL < m.shootAt) return { keys: { forward: g.forward, side: g.side }, walk: g.walk, duck: g.duck };
    return { keys: counterKeys(this.sim.vel, this.view.yaw) };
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

  /** Knows roughly where you are and cannot see you: it goes and takes the corner. */
  _hunt(ctx) {
    const m = this.mind;
    const known = m.known;
    if (!known) return this._approach(ctx);
    const dKnown = Math.hypot(known.x - this.sim.pos.x, known.y - this.sim.pos.y);
    const knownEye = { x: known.x, y: known.y, z: known.z + 64 };
    this.look = anglesTo(this.eye, knownEye);
    // You are not where the way it has leads any more: it wants another.
    if (m.pathGoal && Math.hypot(known.x - m.pathGoal.x, known.y - m.pathGoal.y) > 250) m.replan = true;
    // A jiggle on its way back behind the corner finishes that first.
    if (m.peek?.step === 'back') return this._peekStep();
    // Lost sight a moment ago: keep the crosshair on the spot, stand still.
    if (this.time - m.lastSeenAt < m.lostFor) return { keys: counterKeys(this.sim.vel, this.view.yaw) };
    // You saw it there: off the spot, quietly, before it peeks you again, so
    // the next peek is not where your crosshair is waiting.
    if (m.shiftPending) {
      m.shiftPending = false;
      m.shift = this._newShift(ctx, knownEye);
      if (m.shift) {
        m.peek = null;
        m.preferSide = -(m.lastPeek?.side || 0);
      }
    }
    if (m.shift) {
      if (this.time < m.shift.until) return { keys: keysToward(m.shift.dir, this.view.yaw), walk: true, moving: true };
      m.shift = null;
    }
    // You have no idea where it is and it can hear you coming: it stops and
    // holds the angle you are about to walk into, once a quiet spell.
    if (this.dark && !m.ambushDone && dKnown < 1600 && this.time - m.heardStepAt < 1 && (!m.peek || m.peek.step === 'wait')) {
      m.ambushDone = true;
      if (this.rand() < this.skill.ambushShare) m.ambushUntil = this.time + between(this.rand, this.skill.ambush);
    }
    if (this.time < m.ambushUntil) {
      if (this.isAwp && !this.scoped && this.time >= this.nextShotAt) this._setScope(true);
      return { keys: this._stopKeys() };
    }
    if (dKnown > 2600) return this._walkPush();
    // A swing found nobody: move on before peeking again, or it would stand
    // in the open jiggling at the same empty spot.
    if (this.time < m.advanceUntil) return this._closeIn(ctx, knownEye, dKnown);
    if (!m.peek || this.time - m.peek.probedAt > 1.5) {
      // A handful of traces a probe: four times a second is plenty while moving.
      if (!m.peek && this.time < m.nextProbeAt) return this._closeIn(ctx, knownEye, dKnown);
      m.nextProbeAt = this.time + 0.25;
      // In plain view already and you are not there: nothing to peek.
      const probe = ctx.clear(this.eye, knownEye) ? null : this._probe(ctx, knownEye);
      if (!probe) {
        m.peek = null;
        return this._closeIn(ctx, knownEye, dKnown);
      }
      if (m.peek && m.peek.side === probe.side) {
        m.peek.off = probe.off;
        m.peek.room = probe.room;
        m.peek.probedAt = this.time;
        if (m.peek.step === 'wait') m.peek.dir = probe.dir;
      } else {
        m.peek = this._newPeek(probe, /awp/i.test(ctx.target?.weapon || ''));
        m.lastPeek = { dir: probe.dir, side: probe.side };
        m.preferSide = 0;
      }
    }
    return this._peekStep();
  }

  /**
   * Where to move off to after you saw it: back from the corner it showed
   * itself at and away from you, or along the cover, a few steps at a walk,
   * to a spot still out of your sight. Null when there is no such spot near.
   */
  _newShift(ctx, knownEye) {
    const eye = this.eye;
    const dx = knownEye.x - eye.x;
    const dy = knownEye.y - eye.y;
    const d = Math.hypot(dx, dy) || 1;
    const to = { x: dx / d, y: dy / d };
    const unit = (x, y) => {
      const l = Math.hypot(x, y) || 1;
      return { x: x / l, y: y / l };
    };
    const out = this.mind.lastPeek?.dir;
    const side = this.rand() < 0.5 ? 1 : -1;
    const options = [];
    if (out) options.push(unit(-out.x - to.x * 0.5, -out.y - to.y * 0.5), unit(-out.x, -out.y));
    options.push(unit(-to.y * side - to.x * 0.4, to.x * side - to.y * 0.4), unit(to.y * side - to.x * 0.4, -to.x * side - to.y * 0.4), unit(-to.x, -to.y));
    const T = between(this.rand, this.skill.shiftFor);
    // A walk covers about half a run.
    const reach = T * this.runSpeed * 0.52 + 16;
    for (const o of options) {
      const p = { x: eye.x + o.x * reach, y: eye.y + o.y * reach, z: eye.z };
      if (ctx.clear(eye, p) && !ctx.clear(p, knownEye)) return { dir: o, until: this.time + T };
    }
    return null;
  }

  /**
   * Which way the corner is: the nearest step that would see `knownEye`
   * (`off`), and how far that way there is room to run (`room`). To the side
   * of the line to you, or on along the way it is walking to you.
   */
  _probe(ctx, knownEye) {
    const eye = this.eye;
    const dx = knownEye.x - eye.x;
    const dy = knownEye.y - eye.y;
    const d = Math.hypot(dx, dy) || 1;
    const perp = { x: -dy / d, y: dx / d };
    const prefer = this.mind.preferSide || 0;
    const first = prefer || this.mind.peek?.side || (this.rand() < 0.5 ? 1 : -1);
    let best = null;
    for (const side of [first, -first]) {
      let off = 0;
      let room = 0;
      for (const step of PEEK_STEPS) {
        const p = { x: eye.x + perp.x * side * step, y: eye.y + perp.y * side * step, z: eye.z };
        if (!ctx.clear(eye, p)) break;
        room = step;
        if (!off && ctx.clear(p, knownEye)) off = step;
        if (off && step >= off + 140) break;
      }
      if (!off) continue;
      // After a shift, the other side of the corner from last time wins
      // unless it is a long way further out.
      const take = !best || (side === prefer ? off < best.off + 140 : best.side === prefer ? off + 140 < best.off : off < best.off);
      if (take) best = { side, off, room, dir: { x: perp.x * side, y: perp.y * side } };
    }
    const ahead = this._pathCorner(ctx, knownEye);
    if (ahead && (!best || ahead.off < best.off)) best = ahead;
    return best;
  }

  /** The corner on the way it is walking: the first spot along its path that sees your spot. */
  _pathCorner(ctx, knownEye) {
    const m = this.mind;
    const eye = this.eye;
    const up = eye.z - this.sim.pos.z;
    let along = 0;
    let prev = this.sim.pos;
    for (let i = m.pathIx; i < this.push.length && along < 320; i++) {
      const p = this.push[i];
      along += Math.hypot(p.x - prev.x, p.y - prev.y);
      prev = p;
      const at = { x: p.x, y: p.y, z: p.z + up };
      if (!ctx.clear(at, knownEye)) continue;
      const ax = at.x - eye.x;
      const ay = at.y - eye.y;
      const off = Math.hypot(ax, ay);
      // Straight there from here, or it is not this corner's turn yet.
      if (off < 24 || off > 320 || !ctx.clear(eye, at)) return null;
      const dir = { x: ax / off, y: ay / off };
      let room = off;
      for (const more of [48, 96, 144]) {
        if (!ctx.clear(at, { x: at.x + dir.x * more, y: at.y + dir.y * more, z: at.z })) break;
        room = off + more;
      }
      return { side: 0, off, room, dir };
    }
    return null;
  }

  /**
   * How it is going to take this corner, as its brain does it (the library's
   * peeks, its own taste): jiggle shots or shoulders first and how many, or
   * straight into the peek that stays, a wide swing or a tight one.
   */
  _newPeek(probe, vsAwp = false) {
    // You know about where it is: more jiggles and baits. You do not: it
    // gives nothing away before the peek that counts.
    const plan = this.brain.peekPlan(vsAwp, { known: !this.dark });
    const style = plan.count ? plan.pre : plan.final;
    return {
      side: probe.side,
      dir: probe.dir,
      off: probe.off,
      room: probe.room,
      probedAt: this.time,
      style,
      final: plan.final,
      past: plan.past,
      plant: Math.max(0.12, Math.min(0.6, (plan.outFor || 0.4) - 0.1)),
      step: 'wait',
      until: this.time + between(this.rand, plan.count ? [0.1, 0.4] : [0.05, 0.3]),
      count: 0,
      // Jiggle shots, or shoulders, before the peek that stays.
      max: plan.count,
      bait: false,
      outFor: 0
    };
  }

  /**
   * The corner, a step at a time.
   *   wide      a beat, then the swing
   *   jiggle    out to where it sees your spot, stopped, crosshair on it: you
   *             are there and it shoots (the fight takes over, a short burst,
   *             and sends it back in), or you are not and it goes back in;
   *             two or three times, then the swing
   *   shoulder  out a little and back, once or twice, the first sometimes
   *             only to be seen; then the swing
   * The swing runs out past where it first sees your spot and holds there;
   * nobody home, it moves on.
   */
  _peekStep() {
    const m = this.mind;
    const p = m.peek;
    const out = p.dir;
    const run = this.runSpeed;
    // Seconds to cover a distance from standing: the run, and getting up to it.
    const timeFor = (dist) => dist / run + 0.09;
    if (p.step === 'wait') {
      if (this.time >= p.until) {
        if (p.count >= p.max) {
          p.step = 'swing';
          const past = Math.min(p.past ?? between(this.rand, this.skill.swingPast), Math.max(24, p.room - p.off));
          p.until = this.time + timeFor(p.off + past);
        } else {
          p.step = 'out';
          // A shoulder is mostly a bait: out just far enough to be seen, to draw a shot.
          p.bait = p.style === 'shoulder' && this.rand() < this.skill.baitShare * (p.count === 0 ? 1 : 0.7);
          const reach =
            p.style === 'jiggle' ? p.off + between(this.rand, [6, 22]) : p.off * (p.bait ? 0.55 : between(this.rand, [0.7, 1.05]));
          p.until = this.time + timeFor(reach);
        }
        p.outFor = p.until - this.time;
      }
      return { keys: counterKeys(this.sim.vel, this.view.yaw) };
    }
    if (p.step === 'out') {
      if (this.time >= p.until) {
        if (p.style === 'jiggle') {
          p.step = 'plant';
          p.until = this.time + (p.plant ?? between(this.rand, [0.3, 0.55]));
        } else {
          p.step = 'in';
          p.until = this.time + (p.outFor || 0.15) * 0.9;
        }
      }
      return { keys: keysToward(out, this.view.yaw) };
    }
    if (p.step === 'plant') {
      if (this.time >= p.until) {
        p.step = 'back';
        p.until = this.time + (p.outFor || 0.15) * 0.9;
      }
      return { keys: counterKeys(this.sim.vel, this.view.yaw) };
    }
    if (p.step === 'in' || p.step === 'back') {
      if (this.time >= p.until) {
        p.step = 'wait';
        p.count++;
        p.bait = false;
        p.until = this.time + between(this.rand, p.style === 'jiggle' ? [0.15, 0.5] : [0.2, 0.6]);
      }
      return { keys: keysToward({ x: -out.x, y: -out.y }, this.view.yaw) };
    }
    if (p.step === 'swing') {
      if (this.time >= p.until) {
        p.step = 'hold';
        p.until = this.time + between(this.rand, this.skill.swingHold);
      }
      return { keys: keysToward(out, this.view.yaw) };
    }
    // Hold the angle it swung to; nobody there, it moves on.
    if (this.time >= p.until) {
      m.peek = null;
      m.advanceUntil = this.time + between(this.rand, this.skill.advance);
    }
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

  /**
   * The hand. It closes on `look` the way a hand does, speeding up and
   * slowing into where it is going; what it is heading for is off by the
   * flick's error until a correction; and the recoil is pulled against, most
   * of it, a little late.
   */
  _steerAim(dt) {
    const m = this.mind;
    const s = this.skill;
    // The tremor wanders and never goes.
    const theta = 6;
    const k = Math.sqrt(2 * theta * dt) * s.tremor;
    m.tremor.yaw += -m.tremor.yaw * theta * dt + gauss(this.rand) * k;
    m.tremor.pitch += -m.tremor.pitch * theta * dt + gauss(this.rand) * k;

    // The error a flick landed with stays until the eye has seen it. Then a
    // correction takes most of it away, the next one most of the rest, and
    // none of them gets it exactly, least of all on someone moving.
    if (m.visible && this.time >= m.fixAt) {
      const keep = between(this.rand, s.fixKeep);
      const floor = s.fixFloor + s.errPerSpeed * (m.cross || 0);
      // Deep in a spray it is the middle of you, not a height it picked.
      const deep = (m.fight?.fired || 0) >= 4;
      const iy = deep ? 0 : m.intent.yaw;
      const ip = deep ? 0 : m.intent.pitch;
      m.err.yaw = iy + (m.err.yaw - iy) * keep + gauss(this.rand) * floor;
      m.err.pitch = ip + (m.err.pitch - ip) * keep + gauss(this.rand) * floor * 0.6;
      m.fixAt = this.time + between(this.rand, s.fixDelay);
      m.omega = s.trackOmega;
    }

    const v = m.aimVel;
    if (m.visible && this.time < m.reactAt) {
      // Not reacted yet: the hand does not know, and coasts to a stop.
      const d = Math.exp(-dt * 12);
      v.yaw *= d;
      v.pitch *= d;
      this.aim.yaw = wrap180(this.aim.yaw + v.yaw * dt);
      this.aim.pitch = clampPitch(this.aim.pitch + v.pitch * dt);
    } else {
      // Following you, it moves with you (m.rate): a steady run is tracked,
      // a change of direction is not until it has been noticed.
      const tracking = m.visible && m.want.on;
      const ry = tracking ? m.rate.yaw : 0;
      const rp = tracking ? m.rate.pitch : 0;
      const w = m.omega;
      const e = Math.exp(-w * dt);
      const x = wrap180(this.aim.yaw - this.look.yaw) + ry * dt;
      const y = this.aim.pitch - this.look.pitch + rp * dt;
      const cx = v.yaw - ry + w * x;
      const cy = v.pitch - rp + w * y;
      let sx = (x + cx * dt) * e - x + ry * dt;
      let sy = (y + cy * dt) * e - y + rp * dt;
      v.yaw = ry + (v.yaw - ry - w * cx * dt) * e;
      v.pitch = rp + (v.pitch - rp - w * cy * dt) * e;
      const max = s.maxTurn * dt;
      const len = Math.hypot(sx, sy);
      if (len > max) {
        sx *= max / len;
        sy *= max / len;
        v.yaw = sx / dt;
        v.pitch = sy / dt;
      }
      this.aim.yaw = wrap180(this.aim.yaw + sx);
      this.aim.pitch = clampPitch(this.aim.pitch + sy);
    }

    // The recoil: the hand pulls against where the gun has kicked to, a
    // moment behind it, and what a spray shook loose settles again.
    const punch = aimPunch(this.recoil, this._punch || (this._punch = [0, 0, 0]));
    const a = 1 - Math.exp(-dt / m.pullTau);
    m.pull.pitch += (punch[0] * m.down - m.pull.pitch) * a;
    m.pull.yaw += (punch[1] * m.side - m.pull.yaw) * a;
    const calm = Math.exp(-dt / 0.35);
    m.shake.yaw *= calm;
    m.shake.pitch *= calm;
    this.view.yaw = wrap180(this.aim.yaw - m.pull.yaw + m.shake.yaw);
    this.view.pitch = clampPitch(this.aim.pitch - m.pull.pitch + m.shake.pitch);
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
    this.events.push({ type: 'shot', src: this.eye, dirs, weapon: this.weapon, pitch, yaw, view: { yaw: this.view.yaw, pitch: this.view.pitch } });
    // A shot is heard: you know where it is.
    this._reveal();
    // Every bullet shakes the hand a little, more the longer the spray.
    const m = this.mind;
    const shake = this.skill.sprayShake * (1 + 0.12 * Math.min(12, this.recoil.index || 0));
    m.shake.yaw += gauss(this.rand) * shake;
    m.shake.pitch += gauss(this.rand) * shake * 0.7;
    m.clickAt = 0;
    if (m.visible) m.glimpseShot = true;
    if (!m.firstDone) {
      // The first bullet is gone: now the eye sees where it went, and the
      // hand starts tracking you properly.
      m.firstDone = true;
      m.fixAt = this.time + between(this.rand, this.skill.fixDelay);
      m.lag = between(this.rand, this.skill.trackLag);
    }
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
      // Walking straight at you ran into something: your way in, for a while,
      // and a way round it from here.
      m.directBlockedUntil = this.time + 2.5;
      m.replan = true;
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
