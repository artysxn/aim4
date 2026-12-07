// ---------------------------------------------------------------------------
// replays/viewer/demoAimAnalytics.js
// The aim trainer's replay analysis, run on a CS2 round through one player's eyes.
//
// The trainer's engine (src/lib/replayAnalytics.js) is used as it is: the same
// flick detector, the same over / accurate / under call, the same click timing,
// tension and motion states. All it reads is a small replay interface, and this
// file builds that interface out of a demo round:
//
//   camera      the watched player's eye and view angles, per tick
//   targets     the living enemies, each a sphere over the upper body and head
//   clicks      the player's gun shots: the first bullet of every burst (a
//               spray is one decision, not ten), plus the bullet that killed
//   visibility  the map itself (a ray through the pack's collision) and smokes
//
// Two things differ from a trainer recording, and both are handled here rather
// than by touching the engine:
//
//   Rate. The engine's thresholds are per tick at 128 Hz (a flick starts above
//   0.002 rad a tick). CS2 demos are 64 tick, so the round is presented at 128:
//   analysis tick i is demo tick first + i / 2, read between rows the way the
//   droplets are. Every constant then means what it was tuned to mean.
//
//   A hit is not a kill. In the trainer a hit target is gone; here a target
//   goes when it dies, so only the bullet that killed is a "hit", which is
//   what resets the adjustment count and closes an engagement.
//
// Seeking backwards would make the engine start again from the round's first
// tick. It keeps a copy of its state every SNAPSHOT_EVERY ticks instead, so a
// jump costs at most that many ticks of work.
// ---------------------------------------------------------------------------

import { ReplayAnalytics } from '../../lib/replayAnalytics.js';
import { EYE_DUCK, EYE_STAND } from '../../../shared/sim3d/constants.js';
import { isAimWeapon } from '../shared/aimMetrics.js';

/** The rate the trainer's engine was tuned at. */
export const ANALYSIS_RATE = 128;
/**
 * The target sphere: centred this far below the eye, this big. Standing, that
 * spans from mid chest to the top of the head; it ducks with the player.
 */
export const TARGET_BELOW_EYE = 12;
export const TARGET_RADIUS = 16;
/** A new burst starts when this long has passed since the player's last shot (aimMotion.js). */
export const BURST_GAP_SECONDS = 0.35;
/** A kill this soon after a shot was that shot. */
const KILL_WINDOW_SECONDS = 0.2;
/** Smoke as aimMotion.js and the radar model it: a column this wide, this long. */
const SMOKE_SECONDS = 22;
const SMOKE_RADIUS = 144;
/** Analysis ticks between saved states. */
export const SNAPSHOT_EVERY = 512;
/**
 * Line of sight is traced every this many demo ticks, and in between only
 * where the two ends disagree. A ray through the map's collision costs about
 * 40 µs and nearly all of the analysis is those, so this is what keeps a
 * whole round to well under a second. What it can miss is a window shorter
 * than the stride (62 ms at 64 tick) between two blocked samples.
 */
export const SIGHT_STRIDE = 4;
/**
 * Milliseconds of analysis per drawn frame. Playing at 1x needs two or three
 * ticks a frame; this only bites on a jump, which then catches up over a few
 * frames instead of stalling one.
 */
export const ANALYSIS_BUDGET_MS = 4;
/** A step bigger than this is a seek, not playback: its labels are not shown. */
const PLAYBACK_STEP = 48;

const DEG = Math.PI / 180;
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Eye height above the feet for a sampled state. */
export function eyeHeightOf(s) {
  const duck = s?.duckAmount > 0 ? Math.min(1, s.duckAmount) : 0;
  return EYE_STAND + (EYE_DUCK - EYE_STAND) * duck;
}

/** Source view angles (degrees) as the engine's camera angles (radians, three.js YXZ, looking down -z). */
export function engineAngles(pitchDeg, yawDeg) {
  return { pitch: -(Number(pitchDeg) || 0) * DEG, yaw: (Number(yawDeg) || 0) * DEG - Math.PI / 2 };
}

/** Unit view direction in the scene frame for Source angles (degrees). */
export function viewDir(pitchDeg, yawDeg) {
  const a = engineAngles(pitchDeg, yawDeg);
  const cp = Math.cos(a.pitch);
  return [-Math.sin(a.yaw) * cp, Math.sin(a.pitch), -Math.cos(a.yaw) * cp];
}

/**
 * A demo round as the trainer replay interface.
 *
 * @param {object} o
 * @param {(slot:number, tick:number, out?:object)=>object|null} o.sample  tick-track sampler (interpolated)
 * @param {number} o.slot        whose eyes
 * @param {string} o.playerId    their id in the round's events
 * @param {number[]} o.enemySlots
 * @param {number} o.firstTick   first demo tick of the round's buffer
 * @param {number} o.lastTick
 * @param {number} o.tickRate    the demo's (64)
 * @param {object[]} [o.shots]   round events.shots
 * @param {object[]} [o.kills]   round events.kills
 * @param {Map<string, number>} [o.slotOfId]
 */
export function demoReplay({ sample, slot, playerId, enemySlots, firstTick, lastTick, tickRate = 64, shots = [], kills = [], slotOfId = new Map() }) {
  const k = ANALYSIS_RATE / (tickRate || 64);
  const totalTicks = Math.max(0, Math.floor((lastTick - firstTick) * k) + 1);
  const demoTickAt = (tf) => firstTick + tf / k;
  const analysisTickAt = (demoTick) => (demoTick - firstTick) * k;
  const scratch = {};
  const scratchE = {};

  const eyeAt = (demoTick) => {
    const s = sample(slot, demoTick, scratch);
    if (!s || !Number.isFinite(s.x)) return null;
    return { s, px: s.x, py: s.z + eyeHeightOf(s), pz: -s.y };
  };

  // ---- the clicks -----------------------------------------------------------
  const own = (shots || [])
    .filter((sh) => sh && sh.player === playerId && isAimWeapon(sh.weapon) && Number.isFinite(sh.tick))
    .filter((sh) => sh.tick >= firstTick && sh.tick <= lastTick)
    .sort((a, b) => a.tick - b.tick);
  const gap = Math.max(1, Math.round(BURST_GAP_SECONDS * tickRate));
  const killWindow = Math.max(1, Math.round(KILL_WINDOW_SECONDS * tickRate));
  const myKills = (kills || []).filter((kl) => kl && kl.attacker === playerId && isAimWeapon(kl.weapon) && slotOfId.has(kl.victim));

  /** The last shot at or before each kill is the one that killed. */
  const killerShot = new Map();
  for (const kl of myKills) {
    let best = null;
    for (const sh of own) {
      if (sh.tick > kl.tick) break;
      if (kl.tick - sh.tick <= killWindow) best = sh;
    }
    if (best) killerShot.set(best, slotOfId.get(kl.victim));
  }

  const events = [];
  let last = -Infinity;
  for (const sh of own) {
    const first = sh.tick - last >= gap;
    last = sh.tick;
    const victim = killerShot.get(sh);
    if (!first && victim == null) continue;
    const eye = eyeAt(sh.tick);
    if (!eye) continue;
    const pitch = Number.isFinite(sh.pitch) ? sh.pitch : eye.s.pitch;
    const yaw = Number.isFinite(sh.yaw) ? sh.yaw : eye.s.yaw;
    const d = viewDir(pitch, yaw);
    const o = [eye.px, eye.py, eye.pz];
    events.push({
      type: 'shot',
      by: 'player',
      t: Math.round(analysisTickAt(sh.tick)),
      hit: victim != null,
      ent: victim != null ? victim : undefined,
      o,
      e: [o[0] + d[0] * 4096, o[1] + d[1] * 4096, o[2] + d[2] * 4096]
    });
  }

  return {
    totalTicks,
    tickRate: ANALYSIS_RATE,
    events,
    entities: enemySlots.map((id) => ({ id, start: 0, len: totalTicks })),
    environment: [],
    firstTick,
    lastTick,
    demoTickAt,
    analysisTickAt,
    sampleCamera(tf) {
      const eye = eyeAt(demoTickAt(tf));
      if (!eye) return { px: 0, py: 0, pz: 0, pitch: 0, yaw: 0 };
      const a = engineAngles(eye.s.pitch, eye.s.yaw);
      return { px: eye.px, py: eye.py, pz: eye.pz, pitch: a.pitch, yaw: a.yaw };
    },
    sampleEntityAim(ent, tf) {
      const s = sample(ent.id, demoTickAt(tf), scratchE);
      if (!s || !s.alive || !(s.health > 0) || !Number.isFinite(s.x)) return null;
      return { x: s.x, y: s.z + eyeHeightOf(s) - TARGET_BELOW_EYE, z: -s.y, radius: TARGET_RADIUS };
    }
  };
}

/** Smoke columns standing at a demo tick, Source x/y. */
export function smokesAt(grenades, demoTick, tickRate = 64) {
  const out = [];
  const life = SMOKE_SECONDS * tickRate;
  for (const g of grenades || []) {
    if (g?.type !== 'smokegrenade') continue;
    const det = Number(g.detonateTick);
    if (!Number.isFinite(det) || demoTick < det || demoTick > det + life) continue;
    if (!g.at || !Number.isFinite(g.at.x) || !Number.isFinite(g.at.y)) continue;
    out.push(g.at);
  }
  return out;
}

/** Whether a flat segment passes through any of the smokes. */
export function throughSmoke(x0, y0, x1, y1, smokes) {
  const r2 = SMOKE_RADIUS * SMOKE_RADIUS;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const l2 = dx * dx + dy * dy;
  for (const s of smokes) {
    let t = l2 > 1e-9 ? ((s.x - x0) * dx + (s.y - y0) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const px = x0 + t * dx - s.x;
    const py = y0 + t * dy - s.y;
    if (px * px + py * py <= r2) return true;
  }
  return false;
}

/**
 * Fields a saved state leaves out: the round itself, caches, and the labels
 * waiting to be shown. Written as object keys rather than strings so the
 * translation extractor does not take them for copy.
 */
const PRIVATE = new Set(
  Object.keys({ replay: 0, totalTicks: 0, tickRate: 0, _boundaries: 0, _shots: 0, _deadAt: 0, _see: 0, _sight: 0, _entById: 0, _snaps: 0, _flashEvents: 0 })
);

/**
 * The trainer's engine with three changes: what blocks sight is the map, the
 * nearest-target search tests sight only for the closest candidates instead of
 * every enemy, and a paintball trail does not take the long way round when the
 * yaw wraps. Plus saved states for seeking.
 */
export class DemoAimAnalytics extends ReplayAnalytics {
  /**
   * @param {object} replay  from demoReplay()
   * @param {{ canSee?: (from:number[], to:number[], demoTick:number)=>boolean }} [o]
   */
  constructor(replay, { canSee = null } = {}) {
    super(replay);
    this._see = canSee;
    /** Traced sight by demo tick and target: demoTick * 64 + id -> boolean. */
    this._sight = new Map();
    this._entById = new Map(replay.entities.map((e) => [e.id, e]));
    /** analysis tick -> a copy of the engine's state right after it */
    this._snaps = new Map();
  }

  /** The traced answer: the watched eye to one target at a whole demo tick. */
  _sightAt(id, demoTick) {
    const key = demoTick * 64 + id;
    const known = this._sight.get(key);
    if (known !== undefined) return known;
    const r = this.replay;
    const tf = r.analysisTickAt(demoTick);
    const ent = this._entById.get(id);
    const a = ent ? r.sampleEntityAim(ent, tf) : null;
    let ok = false;
    if (a) {
      const cam = r.sampleCamera(tf);
      ok = !!this._see([cam.px, cam.py, cam.pz], [a.x, a.y, a.z], demoTick);
    }
    if (this._sight.size > 8192) this._sight.clear();
    this._sight.set(key, ok);
    return ok;
  }

  /**
   * Sight from the watched player's own eye, at the demo tick under this
   * analysis tick (the demo's positions only change once a demo tick). The
   * engine also asks this from a shot's origin; that is the same eye a moment
   * apart, so it gets the same answer.
   */
  _canSee(camPos, aim, tickFloat) {
    if (!this._see) return true;
    const r = this.replay;
    if (aim.id == null) return this._see(camPos, [aim.x, aim.y, aim.z], r.demoTickAt(tickFloat));
    const d = Math.floor(r.demoTickAt(tickFloat) + 1e-6);
    const s0 = d - ((((d - r.firstTick) % SIGHT_STRIDE) + SIGHT_STRIDE) % SIGHT_STRIDE);
    const v0 = this._sightAt(aim.id, s0);
    if (d === s0) return v0;
    const s1 = Math.min(s0 + SIGHT_STRIDE, Math.floor(r.lastTick));
    if (s1 <= d) return this._sightAt(aim.id, d);
    return v0 === this._sightAt(aim.id, s1) ? v0 : this._sightAt(aim.id, d);
  }

  /** As the engine's, but nearest first and sight tested only until one is visible. */
  closestAt(tickFloat, originOverride = null, fwdOverride = null) {
    const r = this.replay;
    const cam = r.sampleCamera(tickFloat);
    const camPos = originOverride || [cam.px, cam.py, cam.pz];
    let fwd = fwdOverride;
    if (!fwd) {
      const cp = Math.cos(cam.pitch);
      fwd = [-Math.sin(cam.yaw) * cp, Math.sin(cam.pitch), -Math.cos(cam.yaw) * cp];
    }
    const cands = [];
    for (const ent of r.entities) {
      if (this._isEntityDead(ent, tickFloat)) continue;
      const a = r.sampleEntityAim(ent, tickFloat);
      if (!a) continue;
      const tx = a.x - camPos[0];
      const ty = a.y - camPos[1];
      const tz = a.z - camPos[2];
      const dist = Math.hypot(tx, ty, tz);
      if (dist < 1e-6) continue;
      const c = Math.max(-1, Math.min(1, (fwd[0] * tx + fwd[1] * ty + fwd[2] * tz) / dist));
      cands.push({ ent, aim: { ...a, id: ent.id }, angle: Math.acos(c), dist });
    }
    cands.sort((a, b) => a.angle - b.angle);
    for (const c of cands) {
      if (!this._canSee(camPos, c.aim, tickFloat)) continue;
      return { ent: c.ent, aim: c.aim, angle: c.angle, dist: c.dist, camPos, fwd };
    }
    return null;
  }

  _appendFlickTrail(from, to, steps) {
    // Yaw wraps at +-180 degrees; interpolate the short way round.
    let dy = to.yaw - from.yaw;
    dy -= Math.round(dy / (2 * Math.PI)) * 2 * Math.PI;
    super._appendFlickTrail(from, { pitch: to.pitch, yaw: from.yaw + dy }, steps);
  }

  _advanceTo(tickFloat) {
    const target = Math.min(this.totalTicks - 1, Math.floor(tickFloat));
    if (target < this._cursor) this._restoreBefore(target);
    while (this._cursor < target) {
      this._processTick(++this._cursor);
      if (this._cursor > 0 && this._cursor % SNAPSHOT_EVERY === 0 && !this._snaps.has(this._cursor)) this._snapshot();
    }
  }

  _snapshot() {
    const state = {};
    for (const key of Object.keys(this)) if (!PRIVATE.has(key)) state[key] = this[key];
    this._snaps.set(this._cursor, structuredClone(state));
  }

  _restoreBefore(target) {
    let best = -1;
    for (const t of this._snaps.keys()) if (t <= target && t > best) best = t;
    if (best < 0) {
      this.reset();
      return;
    }
    Object.assign(this, structuredClone(this._snaps.get(best)));
    this._flashEvents = [];
  }

  /**
   * The overlay's per-frame read at a demo tick. Null while the analysis is
   * still catching up with a jump (it gets ANALYSIS_BUDGET_MS a call).
   * Flick and click labels only come out of playback, never out of a seek.
   */
  sampleAtDemoTick(demoTick, budgetMs = ANALYSIS_BUDGET_MS) {
    if (!(this.totalTicks > 0)) return null;
    const tf = Math.max(0, Math.min(this.totalTicks - 1, this.replay.analysisTickAt(demoTick)));
    const target = Math.floor(tf);
    const from = this._cursor;
    if (target < this._cursor) this._restoreBefore(target);
    const until = now() + budgetMs;
    let n = 0;
    while (this._cursor < target) {
      this._advanceTo(this._cursor + 1);
      if (++n % 32 === 0 && now() > until) break;
    }
    if (this._cursor < target) {
      this._flashEvents = [];
      return null;
    }
    if (target < from || target - from > PLAYBACK_STEP) this._flashEvents = [];
    return this.sampleTick(tf);
  }
}

/**
 * Everything the 3D view knows, turned into an analysis for one player of one
 * round, or null when there is nothing to analyse (no track, not a player).
 */
export function createDemoAimAnalytics({ frame, slot, sample, range, canSee = null }) {
  if (!frame || !sample || !range || slot == null || slot < 0) return null;
  const players = frame.players || [];
  const me = players.find((p) => p.slot === slot);
  if (!me) return null;
  const rate = frame.tickRate || 64;
  const mid = Math.round((range.first + range.last) / 2);
  const sideOf = (s) => sample(s, range.first, {})?.side || sample(s, mid, {})?.side || '';
  const mySide = sideOf(slot);
  const enemySlots = players
    .filter((p) => p.slot != null && p.slot !== slot)
    .filter((p) => {
      const side = sideOf(p.slot);
      return side && mySide ? side !== mySide : p.team != null && me.team != null && p.team !== me.team;
    })
    .map((p) => p.slot);
  const replay = demoReplay({
    sample,
    slot,
    playerId: me.id,
    enemySlots,
    firstTick: range.first,
    lastTick: range.last,
    tickRate: rate,
    shots: frame.events?.shots || [],
    kills: frame.events?.kills || [],
    slotOfId: new Map(players.filter((p) => p.slot != null).map((p) => [p.id, p.slot]))
  });
  return new DemoAimAnalytics(replay, { canSee });
}
