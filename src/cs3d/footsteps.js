// ---------------------------------------------------------------------------
// src/cs3d/footsteps.js
// When a replayed player's feet hit the ground, from the ground they cover.
//
// A step falls every STEP_UNITS of travel at a run, so a faster player steps
// more often and a stop stops the steps. Two things keep a group from
// marching in lockstep, which is how four players who leave spawn on the same
// tick at the same speed used to sound: one stomp, four times as loud.
//
//   1. Each player's stride clock starts at a phase of its own when they set
//      off, rather than the same half stride for everybody.
//   2. Each stride is a few percent longer or shorter than the last, the way a
//      person's are, so two players at one speed drift apart instead of
//      staying locked once they are in step.
//
// Both come from a hash of the player's seed and a counter, not Math.random,
// so a replay sounds the same every time it is played and the tests can pin it.
//
// advance() also says where inside the frame each step fell, in demo seconds
// before the frame's moment, so the sound can be placed there rather than on
// the frame clock (see demoAudio.js).
// ---------------------------------------------------------------------------

/** Slower than this is a walk or a crouch, which makes no footstep sound. */
export const STEP_MIN_SPEED = 140;
/** Ground covered between two footfalls at a run, in units. */
export const STEP_UNITS = 95;
/** How far one stride may stray from STEP_UNITS, as a share of it. */
export const STRIDE_JITTER = 0.06;
/** The first step after setting off comes this share of a stride in, at the least... */
const FIRST_MIN = 0.15;
/** ...and at the most. */
const FIRST_MAX = 0.85;
/** More steps than this in one frame is a jump in time, not a run: the rest are dropped. */
const MAX_PER_FRAME = 3;

/**
 * Rise over the first few ticks in the air that makes it a jump rather than
 * a walk off an edge, units. A jump leaves at 301 u/s, about 14 units in
 * three ticks; stepping off a ledge goes down from the first tick.
 */
export const JUMP_RISE = 4;
/** Ticks after take-off that JUMP_RISE is measured over. */
export const JUMP_TICKS = 3;
/** sv_gravity, units/s^2: a fall's speed grows by this every second. */
export const PLAYER_GRAVITY = 800;
/** Under this fall speed a landing makes no sound (the game's PLAYER_MIN_BOUNCE_SPEED), units/s. */
export const LAND_MIN_SPEED = 200;
/** The game's PLAYER_MAX_SAFE_FALL_SPEED, units/s: past it a landing is at full volume. */
export const LAND_SAFE_SPEED = 580;

/**
 * How loud a landing is, from how fast the player came down, the way the
 * game's CheckFalling picks it: silent under 200 u/s, half volume up to half
 * the safe fall speed, 0.85 up to the safe speed, full past it. A standing
 * jump lands at about 300 u/s, so 0.85.
 */
export function landVolume(fallSpeed) {
  if (!(fallSpeed >= LAND_MIN_SPEED)) return 0;
  if (fallSpeed > LAND_SAFE_SPEED) return 1;
  if (fallSpeed > LAND_SAFE_SPEED / 2) return 0.85;
  return 0.5;
}

/** 32-bit FNV-1a of a string, for seeding a player's clock. */
export function seedOf(text) {
  let h = 0x811c9dc5;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A number in [0, 1) from a seed and a counter (a small integer mix). */
export function unit(seed, n) {
  let x = (seed ^ Math.imul(n + 1, 0x9e3779b1)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

export class StepClock {
  /** @param {number} seed  one per player (seedOf their id), so no two share a rhythm */
  constructor(seed = 0) {
    this.seed = seed >>> 0;
    /** Strides drawn so far: the counter the hash reads. */
    this.count = 0;
    /** Units to go before the next footfall; null while standing, walking or in the air. */
    this.left = null;
  }

  _stride() {
    const u = unit(this.seed, this.count++);
    return STEP_UNITS * (1 + STRIDE_JITTER * (2 * u - 1));
  }

  /** Back to standing: the next run starts a phase of its own. */
  stop() {
    this.left = null;
  }

  /**
   * Move the clock on by one frame.
   *
   * @param {number} speed  ground speed, units per demo second
   * @param {number} dt     demo seconds this frame covered (forward only)
   * @param {boolean} quiet walking, crouched or airborne: no steps
   * @param {number[]} [out] filled with one entry per footfall in this frame:
   *   demo seconds BEFORE the end of the frame that it fell, 0..dt
   * @returns {number[]} out
   */
  advance(speed, dt, quiet, out = []) {
    out.length = 0;
    if (quiet || !(speed >= STEP_MIN_SPEED)) {
      this.stop();
      return out;
    }
    if (!(dt > 0)) return out;
    if (this.left == null) {
      const u = unit(this.seed, this.count++);
      this.left = this._stride() * (FIRST_MIN + (FIRST_MAX - FIRST_MIN) * u);
    }
    const travel = speed * dt;
    let covered = 0;
    while (travel - covered >= this.left) {
      covered += this.left;
      if (out.length < MAX_PER_FRAME) out.push((travel - covered) / speed);
      this.left = this._stride();
    }
    this.left -= travel - covered;
    return out;
  }
}

// ---------------------------------------------------------------------------
// The game's own step timer, for a player this page simulates (you in Map
// Practice, the duel bots). StepClock above guesses a replayed player's steps
// from the ground they cover, because a demo does not carry them; a live
// player has everything the game itself looks at, so it gets the game's rule.
//
// Read out of client.dll (the movement services' UpdateStepSound and
// SetStepSoundTime, and the base GetStepSoundVelocities; December 2026
// build). The timer is `m_flStepSoundTime`, in milliseconds:
//
//   - it only runs while you move at 0.52 × 260 = 135.2 u/s or more with the
//     walk key up. Slower than that it stands where it is, and at a
//     standstill (speed² under 10) it is put back to a full 300 ms
//   - when it has run out, a step plays if you are on the ground at 135 u/s
//     or more, and the timer is set again: 300 ms at 220 u/s and over,
//     400 ms under it (an AK runs at 215, so it steps slower than a knife),
//     100 ms more while crouched
//   - a landing loud enough to hear sets it to 400 ms
//
// It is counted once a tick, so 300 ms is 20 ticks (312.5 ms) at 64 Hz.
// ---------------------------------------------------------------------------

/** Under this speed, or with walk held, no step and the timer does not run: 0.52 × 260. */
export const STEP_SILENT_SPEED = 0.52 * 260;
/** GetStepSoundVelocities: slower than the first is no step, slower than the second is the slow beat. */
export const STEP_WALK_SPEED = 135;
export const STEP_RUN_SPEED = 220;
/** Milliseconds between steps at a run, under run speed, and what a crouch adds. */
export const STEP_MS_RUN = 300;
export const STEP_MS_SLOW = 400;
export const STEP_MS_DUCK = 100;
/** Milliseconds to the next step after a landing that made a sound. */
export const STEP_MS_LANDED = 400;
/** Speed squared under which you are standing: the timer is wound back up. */
const STEP_STOPPED_SQR = 10;
const STEP_TICK = 1 / 64;

export class GameStepTimer {
  constructor() {
    /** m_flStepSoundTime, milliseconds. */
    this.left = 0;
    this._acc = 0;
  }

  /** A landing that was heard (PlayerRoughLandingEffects). */
  landed() {
    this.left = STEP_MS_LANDED;
  }

  /**
   * Move the timer on by one frame.
   *
   * @param {object} s
   * @param {number} s.speed      the whole velocity's length, units/s
   * @param {number} s.dt         seconds this frame covered
   * @param {boolean} [s.onGround]
   * @param {boolean} [s.ducking] fully crouched
   * @param {boolean} [s.walking] the walk key is down
   * @param {boolean} [s.off]     dead, frozen, not walking at all: nothing runs
   * @param {number[]} [out] filled with one entry per footfall in this frame:
   *   seconds BEFORE the end of the frame that it fell
   * @returns {number[]} out
   */
  advance({ speed = 0, dt = 0, onGround = true, ducking = false, walking = false, off = false }, out = []) {
    out.length = 0;
    if (off || !(dt > 0)) return out;
    this._acc += Math.min(dt, 0.25);
    while (this._acc >= STEP_TICK) {
      this._acc -= STEP_TICK;
      if (this._tick(speed, onGround, ducking, walking) && out.length < 3) out.push(this._acc);
    }
    return out;
  }

  /** One game tick. True when a step fell on it. */
  _tick(speed, onGround, ducking, walking) {
    if (speed < STEP_SILENT_SPEED || walking) {
      if (speed * speed < STEP_STOPPED_SQR) this.left = STEP_MS_RUN + (ducking ? STEP_MS_DUCK : 0);
      return false;
    }
    if (this.left > 0) {
      this.left = Math.max(0, this.left - STEP_TICK * 1000);
      if (this.left > 0) return false;
    }
    if (speed < STEP_WALK_SPEED || !onGround) return false;
    this.left = (speed < STEP_RUN_SPEED ? STEP_MS_SLOW : STEP_MS_RUN) + (ducking ? STEP_MS_DUCK : 0);
    return true;
  }
}
