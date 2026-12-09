// ---------------------------------------------------------------------------
// src/cs3d/duelMode.js
// Duels V2 in Map Practice: you against 1, 2 or 3 bots, set up from a real
// round in the library.
//
// A duel is a moment a pro won (or lost) with a rifle or an AWP against equal
// guns, with no flashes or fire in it and nobody else involved
// (duelRounds.js). You stand where one side stood a beat before first sight,
// holding their gun; the bots stand where the other side stood, holding
// theirs, and replay their own movement from there until they see or hear
// you (duelBot.js). The smokes that were up near you are up again.
//
// In 1v1 you are either side, at random. In 1v2 and 1v3 you are the one who
// won it, against the players they killed.
//
// The bots hit you on capsules laid out from your movement sim; you hit them
// on the agent model's own CS2 hitboxes as the body is posed (both
// duelHitboxes.js). Their bullets are the same solver as yours
// (shooting.js / penetration.js): through what the gun can go through, with
// the same falloff and armour.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { findRounds, fetchRoundMeta, fetchRoundTicks } from '../replays/api.js';
import { sourceToScene, sourceYawFromCamera } from '../../shared/sim3d/units.js';
import { createPlayerState, createInput, stepPlayer } from '../../shared/sim3d/motion.js';
import { TICK_DT, HULL_HALF_WIDE, HULL_STAND, HULL_DUCK } from '../../shared/sim3d/constants.js';
import { boxTriangles } from '../../shared/sim3d/hullTrace.js';
import { cellOpacity } from '../../shared/sim3d/smokeVolume.js';
import { flinchPunch, bloodMagnitude, ragdollImpulse } from '../../shared/sim3d/flinch.js';
import { createRayWorld } from './rayWorld.js';
import { createHullWorld } from './hullWorld.js';
import { clearSpot } from './clearSpot.js';
import { Shooting } from './shooting.js';
import { GameStepTimer } from './footsteps.js';
import { DuelBot } from './duelBot.js';
import { PathSearch } from './duelPath.js';
import { DuelFinder } from './duelFinder.js';
import { duelLabel } from './duelRounds.js';
import { bodyCapsules, eyeHeight, firstCapsuleHit, hitgroupOf, segmentNear } from './duelHitboxes.js';
import { armorCovers } from './soundEvents.js';
import { DuelRecorder } from './duelRecorder.js';
import {
  discardPracticeDemo,
  practiceViewerHref,
  savePracticeDemo,
  uploadPracticeDemo
} from '../replays/practiceDemos.js';
import { icon } from '../ui/icons.js';

/** Seconds a duel runs before it is called off. */
export const DUEL_TIMEOUT = 40;
/** Seconds at the start when nobody moves: time to see where you are. */
export const DUEL_FREEZE = 0.6;
/** Duels looked at for one with a start that will do, before giving up. */
const START_TRIES = 12;
/**
 * The share of a frame spent finding a bot's way to you (more in the opening
 * freeze, when the bots are not moving yet either), and the most milliseconds
 * that may come to. A share, not a fixed slice: the search then gets the same
 * time a second at any frame rate, and costs every frame rate the same.
 */
const PATH_SHARE = 0.15;
const PATH_SHARE_FROZEN = 0.3;
const PATH_MS_MAX = 3;
/** A match: first to this many duels won, or this many decided, whichever comes first. */
export const MATCH_FIRST_TO = 21;
export const MATCH_ROUNDS = 40;
/** Seconds from the deciding duel's result to the end of the match screen. */
const MATCH_END_AFTER = 1.6;
/** Seconds before the same bot's way is looked for again, and after a search that did not arrive. */
const PATH_AGAIN = 1.5;
const PATH_AGAIN_SHORT = 4;
/** Seconds a bot goes without seeing you before it is told about where you are, and how exactly. */
const HINT_AFTER = 3.5;
const HINT_SPREAD = 220;
/** Units inside which smoke does not hide a body from a bot. */
const SMOKE_NEAR = 90;
/**
 * Seconds from the result to the next duel: long enough to see them drop, or
 * to see yourself on the floor, and no longer. The next one is already
 * found (duelFinder.js keeps two ahead), so this is the whole wait.
 */
const NEXT_AFTER = { won: 0.7, lost: 1.3, timeout: 0.5 };
/** A bullet's sound sits this far off the wall it hit, on the shooter's side (view3d does the same). */
const IMPACT_LIFT = 4;
/** Units between samples on a sight line through a smoke, and how much of it hides you. */
const SMOKE_STEP = 12;
const SMOKE_HIDES = 20;
const SMOKE_OPAQUE = 0.35;
const DEG = Math.PI / 180;
/** A new body is drawn this many frames, far too small to see, before a bot wears it (see `_stepWarm`). */
const WARM_FRAMES = 4;
/** Half a body's width for the start-in-sight test, units (the standing hull is 32 across). */
const BODY_HALF_WIDTH = 13;
const WARM_SCALE = 1e-4;
/**
 * A duel does not go live while its warm-up is still drawing, nor until the
 * frames after it have settled: this many in a row under SETTLED_FRAME_MS.
 * The first duel used to start before its bodies, guns and smoke had been
 * drawn once, and ~200 textures (both agents, every gun and arms, with their
 * mipmaps) went to the GPU in the first frame of the fight: 1-2.5 s of
 * stalls headless, right as the first shots were fired.
 */
const SETTLED_FRAMES = 8;
const SETTLED_FRAME_MS = 50;
/** Never wait longer than this for it (a slow machine still gets its duel). */
const WARM_WAIT_MAX_MS = 8000;
/** Spare bodies kept per side: the most bots a duel has. */
const SPARE_BODIES = 3;
/** The guns nearly every duel is fought with: loaded and drawn once when Duels starts. */
const COMMON_GUNS = ['ak47', 'm4a1', 'm4a1_silencer', 'awp'];

/** Duel bot ids are strings, so they never collide with the practice dummies' numbers. */
export function isDuelId(id) {
  return typeof id === 'string' && id.startsWith('duel:');
}

// ---- smoke on a sight line -------------------------------------------------------

function smokeIndex(vol) {
  if (vol._duelIndex) return vol._duelIndex;
  const cells = new Map();
  let reach = 0;
  vol.cells.forEach((c, idx) => {
    cells.set(`${c.i},${c.j},${c.k}`, idx);
    reach = Math.max(reach, Math.hypot(c.x - vol.origin.x, c.y - vol.origin.y, c.z - vol.origin.z));
  });
  vol._duelIndex = { cells, reach: reach + vol.cell };
  return vol._duelIndex;
}

/** Does this cloud hide `b` from `a`? Enough opaque cells along the line, not one corner. */
export function smokeOnLine(vol, a, b) {
  if (!vol?.cells?.length) return false;
  const { cells, reach } = smokeIndex(vol);
  const o = vol.origin;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const L2 = dx * dx + dy * dy + dz * dz;
  if (!(L2 > 0)) return false;
  let t = ((o.x - a.x) * dx + (o.y - a.y) * dy + (o.z - a.z) * dz) / L2;
  t = Math.max(0, Math.min(1, t));
  const px = a.x + dx * t - o.x;
  const py = a.y + dy * t - o.y;
  const pz = a.z + dz * t - o.z;
  const d2 = px * px + py * py + pz * pz;
  if (d2 > reach * reach) return false;
  const L = Math.sqrt(L2);
  const half = Math.sqrt(reach * reach - d2) / L;
  const t0 = Math.max(0, t - half);
  const t1 = Math.min(1, t + half);
  const n = Math.max(1, Math.ceil(((t1 - t0) * L) / SMOKE_STEP));
  const step = ((t1 - t0) * L) / n;
  const size = vol.cell;
  let thick = 0;
  for (let s = 0; s <= n; s++) {
    const u = t0 + ((t1 - t0) * s) / n;
    const i = Math.round((a.x + dx * u - o.x) / size);
    const j = Math.round((a.y + dy * u - o.y) / size);
    const k = Math.round((a.z + dz * u - o.z) / size);
    const idx = cells.get(`${i},${j},${k}`);
    if (idx != null && cellOpacity(vol, idx) > SMOKE_OPAQUE) {
      thick += step;
      if (thick >= SMOKE_HIDES) return true;
    }
  }
  return false;
}

// ---- the mode -------------------------------------------------------------------

export class DuelMode {
  /**
   * @param {object} host  what Map Practice lends the duel
   * @param {{ code: string, name: string }} host.map
   * @param {object} host.player         the walking player (its `sim` is Source frame)
   * @param {object} host.match          practiceMatch
   * @param {object} host.playerModels
   * @param {() => THREE.Object3D|null} host.getRoot
   * @param {object} host.nadeEffects
   * @param {object} host.interactives
   * @param {object} [host.decals]
   * @param {object} [host.tracers]
   * @param {object} [host.sound]
   * @param {object} [host.blood]
   * @param {(hit: { point: object, dir: object, damage: number }) => void} [host.bleed]  blood on the world behind a hit
   * @param {(at, weapon, eye) => void} [host.muzzleFlash]
   * @param {(name: string) => object|null} host.weaponStats
   * @param {() => boolean} host.ready       map collision and weapons pack are in
   * @param {() => void} host.clearWorld      holes, streaks, utility, dropped guns
   * @param {(you: object) => void} host.placePlayer
   * @param {(hit: object) => void} host.hurtPlayer
   * @param {() => string} host.heldWeapon
   * @param {(bot: object) => void} [host.onBotDied]
   * @param {() => void} [host.onChange]  state or status changed
   * @param {() => void} [host.prewarm]  Duels is starting: build what a duel shows for the first time
   * @param {() => boolean} [host.drawing]  whole frames are being drawn (not the boot screen)
   * @param {(names: string[]) => void} [host.warmWeapons]  load and draw these guns once, unseen
   * @param {HTMLElement} [host.uiRoot]
   */
  constructor(host) {
    this.host = host;
    this.active = false;
    this.size = 1;
    /** 'idle' | 'finding' | 'live' | 'over' */
    this.state = 'idle';
    this.status = '';
    this.setup = null;
    this.result = '';
    this.score = { won: 0, lost: 0 };
    this.played = 0;
    /** Every duel of the match, written down as a demo (duelRecorder.js). */
    this.recorder = null;
    /** `{ result, won, lost, rounds }` once a match is over. */
    this.matchOver = null;
    this.firstTo = MATCH_FIRST_TO;
    /** The finished match's demo: `{ id, state, saved, error, bytes, ready }`. */
    this.demo = null;
    this._matchDone = false;
    this.bots = [];
    /**
     * Bodies not in use, by side, hidden. A duel takes its bots' bodies from
     * here and gives them back: a body built new generates and compiles its
     * materials (four shaders of 50,000 characters), which was 0.3 to 1.5 s
     * of frozen frames at the start of every duel.
     */
    this._spare = { T: [], CT: [] };
    /** Bodies being drawn their few unseen frames: { body, left }. */
    this._warming = [];
    /** How many bodies per side to have ready; 0 once they are. */
    this._wantBodies = 0;
    this._smokeWarm = null;
    this._smokeWarmed = false;
    this.smokes = [];
    this.clock = 0;
    this._acc = 0;
    /** What you did to them this duel: health taken off and bullets landed. */
    this.dealt = { damage: 0, hits: 0 };
    this._firedAt = -Infinity;
    this._token = 0;
    this._nextAt = 0;
    this.rays = null;
    this.hull = null;
    this.finder = null;
    this._shooter = null;
    this._clear = (a, b) => this._lineClear(a, b);
    this._sight = (a, b) => !this.rays || !this.rays.trace(a, b);
    this._v = new THREE.Vector3();
    this.shooting = new Shooting({
      getWeapon: () => this._shooter?.stats || null,
      interactives: host.interactives || null,
      traces: false,
      hitTargets: (from, to) => this._hitYou(from, to),
      // Their bullets leave the same holes and make the same crack on a wall as yours.
      onImpact: (im) => {
        host.decals?.add(im);
        if (im.point) host.sound?.impact?.(im.surface, sceneAt(liftOff(im.point, im.normal)));
      }
    });
    this.ui = host.uiRoot ? buildUi(host.uiRoot) : null;
    this.ui?.end.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-end-act]');
      if (btn) this._endAction(btn.dataset.endAct);
    });
    // Clicks on the panel are the panel's, not the canvas's (which takes the mouse).
    this.ui?.end.addEventListener('mousedown', (e) => e.stopPropagation());
  }

  /** Nobody moves yet (the opening second). */
  get frozen() {
    return this.state === 'live' && this.clock < DUEL_FREEZE;
  }

  /** The map's collision is in: sight, walking and bullets for the bots. */
  setCollider(collider, movers = null) {
    this.rays = collider ? createRayWorld(collider, movers, { flash: true, Ray: THREE.Ray }) : null;
    // What an eye sees through for the start test: the bullet set, which skips
    // the see-through brushes (chain-link, grates) the bots' own sight stops at.
    this.seeRays = collider ? createRayWorld(collider, movers, { Ray: THREE.Ray }) : null;
    // The bots walk into the map, the doors, and you.
    const solid = {
      emit: (minX, minY, minZ, maxX, maxY, maxZ, visit) => {
        movers?.emit?.(minX, minY, minZ, maxX, maxY, maxZ, visit);
        this._emitYou(minX, minY, minZ, maxX, maxY, maxZ, visit);
      },
      rayHit: (from, to) => movers?.rayHit?.(from, to) ?? null
    };
    this.hull = collider ? createHullWorld(collider, 'walk', solid) : null;
    this.shooting.setCollider(collider, movers);
    for (const e of this.bots) e.bot.world = this.hull || e.bot.world;
  }

  // ---- control ------------------------------------------------------------------

  start(size = this.size) {
    const next = size === 2 || size === 3 ? size : 1;
    // A new match when none is running, the last one is over, or the size changes.
    const fresh = !this.active || !!this.matchOver || next !== this.size;
    this.size = next;
    if (!this.finder) {
      this.finder = new DuelFinder({
        mapCode: this.host.map?.code || '',
        api: { findRounds, fetchRoundMeta, fetchRoundTicks },
        sight: this._sight
      });
    }
    this.finder.setSize(this.size);
    this.finder.retry();
    if (fresh) this._newMatch();
    this.active = true;
    // What a duel puts on screen for the first time, built now, while the
    // first one is still being found (see `_stepWarm`).
    this._wantBodies = this.size;
    this.host.prewarm?.();
    this.host.warmWeapons?.(COMMON_GUNS);
    void this._advance();
  }

  /** The next duel now, whatever state this one is in. After a match, the next match. */
  skip() {
    if (this.matchOver) this.start(this.size);
    else if (this.active) void this._advance();
  }

  _newMatch() {
    this.score = { won: 0, lost: 0 };
    this.played = 0;
    this.matchOver = null;
    this._matchDone = false;
    // The last match's demo goes with it unless it was saved: a new match is
    // the end of that run.
    const last = this.demo;
    if (last && !last.saved) void Promise.resolve(last.ready).then(() => !last.saved && discardPracticeDemo(last.id));
    this.demo = null;
    this._renderEnd();
    if (!this.recorder) {
      this.recorder = new DuelRecorder({ mapCode: this.host.map?.code || '', mapName: this.host.map?.name || '' });
    }
    this.recorder.reset({
      size: this.size,
      youName: this.host.match?.state?.name || 'You',
      firstTo: MATCH_FIRST_TO,
      rounds: MATCH_ROUNDS
    });
  }

  /** The duel on now, closed into the demo (a skipped one counts for nobody). */
  _closeRound() {
    if (!this.recorder?.recording) return;
    this.recorder.endRound({ result: this.state === 'over' ? this.result : 'skipped' });
  }

  stop() {
    this._token++;
    this._closeRound();
    this.active = false;
    this._matchDone = false;
    this.state = 'idle';
    this.setup = null;
    this._clearBots();
    this._clearSmokes();
    // Its demo stays the last match (on /replay-viewer) until the next one.
    this.matchOver = null;
    this._renderEnd();
    this._setStatus('');
  }

  /**
   * You fired: heard by every bot, wherever it is, and written into the demo.
   *
   * @param {{ weapon: string, from: object, feetZ: number, dir: object }} [shot]
   *   Source frame: the eye, the feet's height and the first bullet's direction
   */
  notePlayerShot(shot = null) {
    if (this.state !== 'live') return;
    this._firedAt = this.clock;
    if (shot?.dir && this.recorder?.recording) {
      this.recorder.shot({ player: 'you', weapon: shot.weapon, x: shot.from.x, y: shot.from.y, z: shot.feetZ, ...anglesOf(shot.dir) });
    }
  }

  // ---- the next duel -------------------------------------------------------------

  async _advance() {
    this._closeRound();
    const token = ++this._token;
    this._clearBots();
    this.state = 'finding';
    this.setup = null;
    this._setStatus('Finding a duel');
    if (!(await this._whenReady(token))) return;
    let setup = null;
    try {
      // A start with someone already in your sight, or you in theirs, is
      // passed over: the duel is the peek, and it has to be yours to take.
      let again = this.played > 0;
      for (let i = 0; i < START_TRIES; i++) {
        setup = await this.finder.next();
        if (!setup && this.finder.reason === 'none' && again) {
          again = false;
          this.finder.retry();
          setup = await this.finder.next();
        }
        if (!setup || token !== this._token || !(this._startsInSight(setup) || this._startsStuck(setup))) break;
        setup = null;
      }
    } catch (err) {
      console.warn('duels: no duel', err);
    }
    if (token !== this._token || !this.active) return;
    if (setup && !(await this._whenWarm(token))) return;
    if (!setup) {
      this.active = false;
      this.state = 'idle';
      const what = `1v${this.size}`;
      this._setStatus(
        this.finder.reason === 'error'
          ? 'Could not read the round library'
          : `No clean ${what} duels on ${this.host.map?.name || 'this map'}`
      );
      return;
    }
    this._begin(setup);
  }

  /** Something drawn once ahead of a duel is still waiting for its frame. */
  _warmBusy() {
    return this._warming.length > 0 || this._wantBodies > 0 || !!this._smokeWarm || !!this.host.warmPending?.();
  }

  /** Until the warm-up is drawn and the frames after it are smooth again (SETTLED_FRAMES). */
  async _whenWarm(token) {
    const until = performance.now() + WARM_WAIT_MAX_MS;
    let smooth = 0;
    let last = performance.now();
    while (performance.now() < until) {
      await new Promise((r) => requestAnimationFrame(() => r()));
      if (token !== this._token || !this.active) return false;
      const now = performance.now();
      const dt = now - last;
      last = now;
      if (this._warmBusy()) {
        smooth = 0;
        continue;
      }
      if (smooth === 0 && this.host.gpuIdle) {
        // The warm-up's shaders compile in the GPU process after the calls that
        // asked for them have returned, so smooth frames alone said "ready"
        // while a second of compiling was still queued: wait for the queue.
        await Promise.race([this.host.gpuIdle(), new Promise((r) => setTimeout(r, WARM_WAIT_MAX_MS))]);
        if (token !== this._token || !this.active) return false;
        last = performance.now();
        smooth = 1;
        continue;
      }
      smooth = dt < SETTLED_FRAME_MS ? smooth + 1 : 0;
      if (smooth >= SETTLED_FRAMES) return true;
    }
    return true;
  }

  async _whenReady(token) {
    while (!(this.rays && this.host.ready())) {
      await new Promise((r) => setTimeout(r, 200));
      if (token !== this._token || !this.active) return false;
    }
    return true;
  }

  /**
   * Would this duel start with someone already in sight? The recorded start
   * is out of sight (duelRounds), but the spots are moved out of this port's
   * walls first (clearSpot), and that can put a head round a corner.
   *
   * Any part of a body counts, both ways: from each eye (where it starts and
   * standing up, which anyone can do on the first tick) to the head, the
   * shoulders, the chest, the hips, the knees and the feet, and seen through
   * chain-link and grates (seeRays). It used to be eye to head, chest and hips
   * down the middle of the body only, through rays that stop at a fence, and
   * your spot was found in the bots' world (where you are a solid body, at
   * your last duel's spot) rather than your own: a shoulder round a corner,
   * a leg under a box, or a body behind a fence started in plain sight.
   */
  _startsInSight(setup) {
    const rays = this.seeRays || this.rays;
    if (!rays) return false;
    const seen = (a, b) => !rays.trace(a, b);
    const you = this.host.player?.world || this.hull;
    const spotOf = (seat, mine) => (mine ? clearSpot(you, { x: seat.x, y: seat.y, z: seat.z }) : clearSpot(this.hull, seat));
    const eyes = (seat, spot) => {
      const own = eyeHeight(spot.duck ? 1 : seat.duck || 0);
      const stand = eyeHeight(0);
      return (own < stand - 1 ? [own, stand] : [own]).map((h) => ({ x: spot.x, y: spot.y, z: spot.z + h }));
    };
    // The body's points as seen from `eye`: a column up the middle, and the
    // shoulders and hips a body's half-width to each side across the line of sight.
    const body = (seat, spot, eye) => {
      const h = eyeHeight(spot.duck ? 1 : seat.duck || 0);
      let sx = spot.x - eye.x;
      let sy = spot.y - eye.y;
      const len = Math.hypot(sx, sy) || 1;
      sx = (-sy / len) * BODY_HALF_WIDTH;
      sy = ((spot.x - eye.x) / len) * BODY_HALF_WIDTH;
      const out = [1.08, 1, 0.85, 0.62, 0.35, 0.08].map((k) => ({ x: spot.x, y: spot.y, z: spot.z + h * k }));
      for (const k of [0.85, 0.55]) {
        out.push({ x: spot.x + sx, y: spot.y + sy, z: spot.z + h * k }, { x: spot.x - sx, y: spot.y - sy, z: spot.z + h * k });
      }
      return out;
    };
    const me = spotOf(setup.you, true);
    const myEyes = eyes(setup.you, me);
    for (const seat of setup.bots) {
      const it = spotOf(seat, false);
      for (const eye of eyes(seat, it)) if (body(setup.you, me, eye).some((p) => seen(eye, p))) return true;
      for (const eye of myEyes) if (body(seat, it, eye).some((p) => seen(eye, p))) return true;
    }
    return false;
  }

  /**
   * Is someone put down where the sim will not move them? clearSpot finds a
   * spot the box test calls free, and now and then the walking traces still
   * start solid there: a bot that stands on the spot for the whole duel, or
   * you. Walk a body a few ticks each way and see.
   */
  _startsStuck(setup) {
    if (!this.hull) return false;
    return [setup.you, ...setup.bots].some((seat) => !this._canWalkFrom(clearSpot(this.hull, seat)));
  }

  _canWalkFrom(spot) {
    for (let k = 0; k < 4; k++) {
      const sim = createPlayerState(spot.x, spot.y, spot.z);
      sim.onGround = true;
      const input = createInput();
      input.forward = 1;
      input.yaw = k * 90;
      input.duck = !!spot.duck;
      for (let i = 0; i < 14; i++) stepPlayer(sim, input, this.hull, TICK_DT);
      if (Math.hypot(sim.pos.x - spot.x, sim.pos.y - spot.y) > 4) return true;
    }
    return false;
  }

  /**
   * The bots' ways to you. One search at a time, a slice of it a frame
   * (duelPath.js): a bot asks when it has none, when it walked into
   * something, and when you are no longer where its way leads.
   */
  _stepPaths() {
    const t = performance.now();
    const frame = Math.max(4, Math.min(34, t - (this._pathAt || t - 16)));
    this._pathAt = t;
    if (this.state !== 'live' || !this.hull) return;
    for (const e of this.bots) {
      const b = e.bot;
      if (!b.alive) {
        e.search = null;
        continue;
      }
      if (!e.search) {
        let goal = this.clock >= e.searchAfter ? b.pathWanted() : null;
        if (!goal) continue;
        // About where you are can be inside a wall; where you are cannot.
        if (this.hull.boxSolid(goal, HULL_HALF_WIDE, HULL_STAND)) goal = this.host.player.sim.pos;
        e.search = new PathSearch(this.hull, b.sim.pos, goal);
      }
      // A bot with no way yet is standing waiting for this one.
      const hurry = this.frozen || !b.mind.pathGoal;
      const budget = Math.min(PATH_MS_MAX, frame * (hurry ? PATH_SHARE_FROZEN : PATH_SHARE));
      this._pathing = true;
      const state = e.search.step(budget);
      this._pathing = false;
      if (state !== 'searching') {
        b.setPath(e.search.path, e.search.goal);
        e.searchAfter = this.clock + (state === 'found' ? PATH_AGAIN : PATH_AGAIN_SHORT);
        e.search = null;
      }
      return;
    }
  }

  _begin(setup) {
    const h = this.host;
    this._clearBots();
    this._clearSmokes();
    h.clearWorld();
    this.setup = setup;
    this.clock = 0;
    this._acc = 0;
    this._firedAt = -Infinity;
    this.dealt = { damage: 0, hits: 0 };
    this.result = '';
    // Out of the wall if the port puts a recorded spot in one (clearSpot.js).
    const starts = setup.bots.map((seat) => {
      const spot = clearSpot(this.hull, seat);
      return { ...seat, x: spot.x, y: spot.y, z: spot.z, duck: spot.duck ? 1 : seat.duck };
    });
    // A 1v1 starts with the crosshair where they are standing, at head
    // height, through whatever is in between: the duel is the peek, not the
    // search. With two or three there is no one place to look, so the view is
    // the one the player whose spot this is had.
    const face = starts.length === 1 ? starts[0] : null;
    h.placePlayer(
      face ? { ...setup.you, aimAt: { x: face.x, y: face.y, z: face.z + eyeHeight(face.duck ? 1 : 0) } } : setup.you
    );

    // The smokes that were standing near you, as old as they were.
    for (const s of setup.smokes || []) {
      const fx = h.nadeEffects.spawn({ type: 'smokegrenade', pos: { x: s.x, y: s.y, z: s.z }, side: s.side });
      if (!fx) continue;
      h.nadeEffects.setAge(fx, Math.max(0, s.age));
      this.smokes.push(fx);
    }

    const you = setup.you;
    // Their guns' sounds decoded before the first shot (a sample still on its
    // way when the shot comes is skipped).
    h.sound?.preload?.(setup.bots.map((seat) => seat.weapon));
    setup.bots.forEach((seat, i) => {
      const stats = h.weaponStats(seat.weapon) || h.weaponStats(seat.side === 'CT' ? 'm4a1' : 'ak47');
      // They know roughly where you were: it is their round, and they had
      // heard you coming in it.
      const known = { x: you.x + (Math.random() - 0.5) * 300, y: you.y + (Math.random() - 0.5) * 300, z: you.z };
      const start = starts[i];
      const bot = new DuelBot({
        id: `duel:${i + 1}`,
        name: seat.name,
        side: seat.side,
        weapon: seat.weapon,
        stats,
        start,
        route: seat.route,
        push: seat.push,
        known,
        world: this.hull,
        wake: DUEL_FREEZE + Math.random() * 0.12,
        // Its pro's pace in this fight: first shot as long after sight as theirs.
        pace: seat.pace || null
      });
      bot.pathing = true;
      this.bots.push({
        bot,
        body: null,
        bones: null,
        boneModel: null,
        pendingRagdoll: null,
        steps: new GameStepTimer(),
        search: null,
        searchAfter: 0,
        hintAt: HINT_AFTER,
        prev: { x: start.x, y: start.y, z: start.z }
      });
    });
    this.recorder?.beginRound({
      you: { name: h.match.state?.name || 'You', side: you.side },
      bots: setup.bots.map((seat, i) => ({ id: `duel:${i + 1}`, name: seat.name, side: seat.side, weapon: seat.weapon })),
      freezeTicks: Math.round(DUEL_FREEZE / TICK_DT),
      label: duelLabel(setup) || ''
    });
    this.state = 'live';
    this._setStatus('');
  }

  // ---- every frame --------------------------------------------------------------

  update(dt) {
    this._stepWarm();
    this._stepPaths();
    if (this.state === 'live' || this.state === 'over') {
      this._acc += dt;
      let n = 0;
      while (this._acc >= TICK_DT && n < 8) {
        this._acc -= TICK_DT;
        n++;
        this._tick();
      }
      if (n >= 8) this._acc = 0;
    }
    const alpha = Math.min(1, this._acc / TICK_DT);
    for (const e of this.bots) {
      this._poseBody(e, dt, alpha);
      const b = e.bot;
      this.host.sound?.stepsAt?.(e.steps, {
        speed: Math.hypot(b.sim.vel?.x || 0, b.sim.vel?.y || 0, b.sim.vel?.z || 0) || b.speed,
        dt,
        onGround: !!b.sim.onGround,
        ducking: (b.sim.duckAmount || 0) > 0.5,
        walking: !!b.input.walk,
        off: !b.alive,
        side: b.side,
        at: sceneAt(b.sim.pos)
      });
    }
    if (this.state === 'over' && performance.now() >= this._nextAt) {
      if (this._matchDone) this._endMatch();
      else void this._advance();
    }
  }

  _tick() {
    this.clock += TICK_DT;
    const ctx = { target: this._target(), clear: this._clear };
    for (const e of this.bots) {
      e.prev.x = e.bot.sim.pos.x;
      e.prev.y = e.bot.sim.pos.y;
      e.prev.z = e.bot.sim.pos.z;
      const events = e.bot.tick(ctx);
      for (const ev of events) if (ev.type === 'shot') this._botShot(e, ev);
      // It is their round and their team can see it: a bot that has lost
      // you for a while hears about where you are, and comes.
      const m = e.bot.mind;
      if (m.visible) {
        e.hintAt = this.clock + HINT_AFTER;
        e.hints = 0;
      } else if (this.clock >= e.hintAt && ctx.target.alive) {
        e.hintAt = this.clock + HINT_AFTER;
        // Each word of you is nearer the mark than the last.
        const spread = HINT_SPREAD / (1 << Math.min(4, e.hints || 0));
        e.hints = (e.hints || 0) + 1;
        const p = ctx.target.pos;
        e.bot.hint({ x: p.x + (Math.random() - 0.5) * spread, y: p.y + (Math.random() - 0.5) * spread, z: p.z });
      }
    }
    if (this.state === 'live') this._judge();
    if (this.recorder?.recording) this.recorder.sample(this._recordStates());
  }

  /** Everyone this tick as the demo stores them, you first. Source frame, view angles. */
  _recordStates() {
    const h = this.host;
    const p = h.player;
    const s = p.sim;
    const st = h.match.state || {};
    const out = [
      {
        x: s.pos.x,
        y: s.pos.y,
        z: s.pos.z,
        yaw: sourceYawFromCamera(p.yaw),
        pitch: (-p.pitch * 180) / Math.PI,
        health: st.hp ?? 100,
        armor: st.armor ?? 0,
        helmet: !!st.helmet,
        weapon: h.heldWeapon?.() || '',
        alive: !h.match.dead,
        duck: s.duckAmount || 0,
        scoped: !!h.scoped?.(),
        airborne: s.onGround === false
      }
    ];
    for (const e of this.bots) {
      const b = e.bot;
      out.push({
        x: b.sim.pos.x,
        y: b.sim.pos.y,
        z: b.sim.pos.z,
        yaw: b.view.yaw,
        pitch: b.view.pitch,
        health: b.hp,
        armor: b.armor,
        helmet: b.helmet,
        weapon: b.weapon,
        alive: b.alive,
        duck: b.sim.duckAmount || 0,
        scoped: !!b.scoped,
        airborne: b.sim.onGround === false
      });
    }
    return out;
  }

  /** You, as the bots see and hear you. Source frame. */
  _target() {
    const p = this.host.player;
    const s = p.sim;
    const duck = s.duckAmount || 0;
    const eye = s.pos.z + eyeHeight(duck);
    const k = eyeHeight(duck) / eyeHeight(0);
    const speed = Math.hypot(s.vel.x, s.vel.y);
    return {
      alive: !this.host.match.dead && p.mode === 'walk',
      pos: { x: s.pos.x, y: s.pos.y, z: s.pos.z },
      head: { x: s.pos.x, y: s.pos.y, z: eye + 2.5 },
      chest: { x: s.pos.x, y: s.pos.y, z: eye - 14 * k },
      pelvis: { x: s.pos.x, y: s.pos.y, z: s.pos.z + 32 * k },
      vel: s.vel,
      running: speed > 135 && !!s.onGround && !p.input?.walk && duck < 0.5,
      firedAt: this._firedAt,
      // An AWP on the other side changes how a bot takes a corner (duelBrain peekPlan).
      weapon: this.host.heldWeapon?.() || ''
    };
  }

  /** Nothing solid (by the light band a flash uses) and no smoke between two points. */
  _lineClear(a, b) {
    if (this.rays && this.rays.trace(a, b)) return false;
    // At arm's length smoke hides nobody: a bot that walks into you in one knows it.
    if (Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) < SMOKE_NEAR) return true;
    for (const fx of this.host.nadeEffects.live || []) {
      if (fx.kind === 'smoke' && fx.vol && smokeOnLine(fx.vol, a, b)) return false;
    }
    return true;
  }

  _judge() {
    if (!this.bots.some((e) => e.bot.alive)) this._finish('won');
    else if (this.host.match.dead) this._finish('lost');
    else if (this.clock > DUEL_TIMEOUT) this._finish('timeout');
  }

  _finish(result) {
    this.state = 'over';
    this.result = result;
    this.played++;
    if (result === 'won') this.score.won++;
    else if (result === 'lost') this.score.lost++;
    this.recorder?.decide(result);
    // Out of time is a duel for nobody: it does not count toward the forty.
    const { won, lost } = this.score;
    this._matchDone = won >= MATCH_FIRST_TO || lost >= MATCH_FIRST_TO || won + lost >= MATCH_ROUNDS;
    this._nextAt = performance.now() + (this._matchDone ? MATCH_END_AFTER : NEXT_AFTER[result] || 1.6) * 1000;
    this._setStatus(result === 'won' ? 'Won' : result === 'lost' ? 'Lost' : 'Out of time');
    // The guns of the duels already found, drawn once now, in the pause after
    // the result, rather than on the first frame of the duel that has them.
    const guns = this.finder?.upcomingWeapons?.() || [];
    if (guns.length) this.host.warmWeapons?.(guns);
  }

  // ---- their bullets --------------------------------------------------------------

  _botShot(e, ev) {
    const h = this.host;
    const b = e.bot;
    this._shooter = b;
    let last = null;
    const rec = this.recorder?.recording ? this.recorder : null;
    const rid = rec ? rec.idOfBot(b.id) : null;
    if (rid && ev.dirs[0]) rec.shot({ player: rid, weapon: b.weapon, x: ev.src.x, y: ev.src.y, z: b.sim.pos.z, ...anglesOf(ev.dirs[0]) });
    for (const dir of ev.dirs) {
      const shot = this.shooting.fire(ev.src, dir);
      if (!shot) continue;
      last = shot;
      for (const hit of shot.hits || []) {
        if (hit.id !== 'you') continue;
        const hpBefore = h.match.state?.hp ?? 100;
        const wasDead = !!h.match.dead;
        h.hurtPlayer({
          damage: hit.damage,
          armor: hit.armor || 0,
          group: hit.group,
          point: hit.point,
          dir,
          from: ev.src,
          by: { name: b.name, side: b.side, weapon: b.weapon }
        });
        if (rid && !wasDead) {
          const dealt = hpBefore - (h.match.dead ? 0 : (h.match.state?.hp ?? hpBefore));
          if (dealt > 0) rec.damage({ attacker: rid, victim: 'you', hp: dealt, weapon: b.weapon, hitgroup: hit.group });
          if (h.match.dead) rec.kill({ attacker: rid, victim: 'you', weapon: b.weapon, headshot: hit.group === 'head' });
        }
      }
    }
    this._shooter = null;
    const muzzle = muzzleOf(ev.src, ev.yaw, ev.pitch);
    if (last?.end) h.tracers?.fire({ from: muzzle, to: last.end, weapon: b.stats });
    h.muzzleFlash?.(muzzle, b.weapon, ev.src);
    h.sound?.shotAt(b.weapon, sceneAt(b.sim.pos));
  }

  /** penetration.js hitTargets for a bot's bullet: you, on capsules from your sim. */
  _hitYou(from, to) {
    const h = this.host;
    if (h.match.dead || h.player.mode !== 'walk') return null;
    const s = h.player.sim;
    if (!segmentNear(from, to, { x: s.pos.x, y: s.pos.y, z: s.pos.z + 36 }, 72)) return null;
    const yaw = sourceYawFromCamera(h.player.yaw);
    const hit = firstCapsuleHit(bodyCapsules(s.pos, s.duckAmount || 0, yaw), from, to);
    if (!hit) return null;
    const st = h.match.state;
    return { id: 'you', group: hit.group, distance: hit.distance, point: hit.point, armor: st.armor || 0, helmet: !!st.helmet };
  }

  // ---- your bullets -----------------------------------------------------------------

  /** penetration.js hitTargets for your bullet: the first live bot on the segment. */
  hitTargets(from, to) {
    let best = null;
    for (const e of this.bots) {
      const b = e.bot;
      if (!b.alive) continue;
      if (!segmentNear(from, to, { x: b.sim.pos.x, y: b.sim.pos.y, z: b.sim.pos.z + 36 }, 72)) continue;
      const hit = firstCapsuleHit(this._capsulesOf(e), from, to);
      if (!hit || (best && hit.distance >= best.distance)) continue;
      best = { id: b.id, group: hit.group, distance: hit.distance, point: hit.point, armor: b.armor, helmet: b.helmet };
    }
    return best;
  }

  /** One of your bullets landed on a bot. `armor` is what the solver took off its kevlar. */
  takeHit({ id, damage = 0, armor = 0, group = 'chest', point = null, dir = null }) {
    const e = this.bots.find((x) => x.bot.id === id);
    if (!e || !e.bot.alive) return;
    const h = this.host;
    const b = e.bot;
    const hadArmor = b.armor;
    const punch = flinchPunch({ hitgroup: group, damage, armor: hadArmor, helmet: b.helmet });
    const you = h.player.sim.pos;
    const hpBefore = b.hp;
    b.hurt({ damage, armor, punch, from: { x: you.x, y: you.y, z: you.z } });
    e.body?.applyFlinch(punch);
    // What a hit looks and sounds like from behind the gun: the body jolts
    // (the game's own flinch clip for that place and side) and the shooter
    // hears it land (the helmet dink, the thud into kevlar, the kill).
    const fromYaw = dir ? Math.atan2(-dir.y, -dir.x) / DEG : Math.atan2(you.y - b.sim.pos.y, you.x - b.sim.pos.x) / DEG;
    e.body?.flinchFrom({ hitgroup: group, fromYaw });
    h.sound?.hitGiven?.(
      { head: group === 'head', armor: armorCovers(group, { armor: hadArmor, helmet: b.helmet }), kill: !b.alive },
      sceneAt(b.sim.pos)
    );
    this.dealt.damage += hpBefore - b.hp;
    this.dealt.hits++;
    const rid = this.recorder?.recording ? this.recorder.idOfBot(id) : null;
    if (rid) {
      const weapon = h.heldWeapon();
      this.recorder.damage({ attacker: 'you', victim: rid, hp: hpBefore - b.hp, weapon, hitgroup: group });
      if (!b.alive) this.recorder.kill({ attacker: 'you', victim: rid, weapon, headshot: group === 'head' });
    }
    if (point) {
      h.blood?.spawn({ point, dir, magnitude: bloodMagnitude({ damage, armor: hadArmor, hitgroup: group, helmet: b.helmet }), damage });
      // On the wall behind them, and off the helmet: what tells a body shot
      // from a headshot at a glance.
      h.bleed?.({ point, dir, damage });
      if (group === 'head' && b.helmet) h.blood?.helmet?.({ point, dir });
    }
    if (b.alive) return;
    if (dir) {
      const impulse = ragdollImpulse(dir, damage, { headshot: group === 'head' });
      const [fx, fy, fz] = sourceToScene(impulse.x, impulse.y, impulse.z);
      const hitPos = point ? sceneAt(point) : null;
      const opts = { force: { x: fx, y: fy, z: fz }, hitPos };
      if (e.body) e.body.startRagdoll(opts);
      else e.pendingRagdoll = opts;
    }
    h.match.addKill({
      killer: h.match.state.name,
      victim: b.name,
      weapon: h.heldWeapon(),
      killerSide: h.match.side,
      victimSide: b.side
    });
    h.onBotDied?.({
      weapon: b.weapon,
      origin: { x: b.sim.pos.x, y: b.sim.pos.y, z: b.sim.pos.z },
      yaw: b.view.yaw
    });
  }

  /**
   * The body's own CS2 hitboxes, on its bones as posed, Source frame. Falls back
   * to the layout from the sim while the agent model is not in, or if what the
   * bones say is nowhere near where the bot is.
   */
  _capsulesOf(e) {
    const b = e.bot;
    const body = e.body;
    const boxes = body?.hitboxes?.boxes;
    if (body?.model && boxes?.length && b.alive) {
      if (e.boneModel !== body.model) {
        e.boneModel = body.model;
        // The hitbox table names the limbs in lower case (leg_upper_l) and the
        // skeleton does not (leg_upper_L): match without the case.
        const lower = new Map();
        body.model.traverse((o) => {
          const k = o.name?.toLowerCase();
          if (k && !lower.has(k)) lower.set(k, o);
        });
        e.bones = boxes.map((bx) => body.model.getObjectByName(bx.bone) || lower.get(String(bx.bone).toLowerCase()) || null);
      }
      body.group.updateMatrixWorld(true);
      const out = [];
      const p = b.sim.pos;
      let sane = true;
      for (let i = 0; i < boxes.length && sane; i++) {
        const bone = e.bones[i];
        if (!bone) continue;
        const bx = boxes[i];
        const a = this._boneToSource(bone, bx.min);
        const c = this._boneToSource(bone, bx.max);
        for (const q of [a, c]) {
          if (Math.hypot(q.x - p.x, q.y - p.y) > 60 || q.z < p.z - 12 || q.z > p.z + 90) sane = false;
        }
        out.push({ a, b: c, r: bx.radius, group: hitgroupOf(bx.group) });
      }
      if (sane && out.length >= 5) return out;
    }
    return bodyCapsules(b.sim.pos, b.sim.duckAmount || 0, b.view.yaw);
  }

  _boneToSource(bone, local) {
    const v = this._v.set(local[0], local[1], local[2]).applyMatrix4(bone.matrixWorld);
    return { x: v.x, y: -v.z, z: v.y };
  }

  // ---- bodies --------------------------------------------------------------------

  _poseBody(e, dt, alpha) {
    if (!e.body) this._ensureBody(e);
    const body = e.body;
    if (!body) return;
    const b = e.bot;
    body.set(b.pose());
    const x = e.prev.x + (b.sim.pos.x - e.prev.x) * alpha;
    const y = e.prev.y + (b.sim.pos.y - e.prev.y) * alpha;
    const z = e.prev.z + (b.sim.pos.z - e.prev.z) * alpha;
    const [sx, sy, sz] = sourceToScene(x, y, z);
    body.group.position.set(sx, sy, sz);
    body.update(dt);
  }

  _ensureBody(e) {
    const h = this.host;
    if (e.body || !h.playerModels?.ready) return;
    const root = h.getRoot?.();
    if (!root) return;
    const side = e.bot.side === 'CT' ? 'CT' : 'T';
    const body = this._spare[side].pop() || h.playerModels.createBody(side);
    if (body.group.parent !== root) root.add(body.group);
    body.group.scale.setScalar(1);
    body.group.visible = true;
    e.body = body;
    if (e.pendingRagdoll) {
      e.body.startRagdoll(e.pendingRagdoll);
      e.pendingRagdoll = null;
    }
  }

  /** The bots go; their bodies are kept for the next ones (see `_spare`). */
  _clearBots() {
    for (const e of this.bots) {
      const body = e.body;
      if (!body) continue;
      const spare = this._spare[body.side === 'CT' ? 'CT' : 'T'];
      if (spare.length >= SPARE_BODIES) {
        body.dispose();
        continue;
      }
      body.reset();
      body.group.visible = false;
      spare.push(body);
    }
    this.bots = [];
  }

  /**
   * Build ahead of need, a piece a frame: a body for every bot of either
   * side, and the smoke pass. Each generates and compiles its materials the
   * first time it is drawn, so each is drawn once here, where you stand but
   * a ten-thousandth of its size (a smoke: in the last instant of its life),
   * while the first duel is still being found.
   */
  _stepWarm() {
    const h = this.host;
    if (!this.active && !this._warming.length && !this._smokeWarm) return;
    // A frame only builds what it draws: behind the boot screen none would count.
    if (h.drawing && !h.drawing()) return;
    const root = h.playerModels?.ready ? h.getRoot?.() : null;
    if (this._wantBodies > 0 && root && !this._warming.length) {
      let made = false;
      for (const side of ['T', 'CT']) {
        const have = this._spare[side].length + this.bots.filter((e) => e.body?.side === side).length;
        if (have >= Math.min(SPARE_BODIES, this._wantBodies)) continue;
        const body = h.playerModels.createBody(side);
        root.add(body.group);
        this._spare[side].push(body);
        this._warming.push({ body, left: WARM_FRAMES });
        made = true;
        break;
      }
      if (!made) this._wantBodies = 0;
    }
    const p = h.player?.sim?.pos;
    for (let i = this._warming.length - 1; i >= 0; i--) {
      const w = this._warming[i];
      const spare = this._spare[w.body.side === 'CT' ? 'CT' : 'T'];
      // Taken for a bot in the meantime: it is being drawn for real.
      if (!spare.includes(w.body)) {
        this._warming.splice(i, 1);
        continue;
      }
      if (w.left-- > 0 && p) {
        const [x, y, z] = sourceToScene(p.x, p.y, p.z);
        w.body.group.position.set(x, y, z);
        w.body.group.scale.setScalar(WARM_SCALE);
        w.body.set({ speed: 0, alive: true });
        w.body.update(0);
      } else {
        w.body.group.visible = false;
        w.body.group.scale.setScalar(1);
        this._warming.splice(i, 1);
      }
    }
    if (!this._smokeWarmed && p && this.rays && h.ready() && this.state === 'finding') {
      this._smokeWarmed = true;
      const fx = h.nadeEffects.spawn({ type: 'smokegrenade', pos: { x: p.x, y: p.y, z: p.z }, side: 'CT', driven: true });
      if (fx) {
        // The closing instant of its fade: drawn, and nothing to see.
        h.nadeEffects.setAge(fx, (fx.life || 18) - 0.015);
        this._smokeWarm = { fx, left: WARM_FRAMES + 1 };
      }
    } else if (this._smokeWarm) {
      // Cleared with the world before it had its frames (a duel began at
      // once): it built nothing, so the next search tries again.
      const gone = !(h.nadeEffects.live || []).includes(this._smokeWarm.fx);
      if (gone && this._smokeWarm.left > 1) this._smokeWarmed = false;
      if (gone || --this._smokeWarm.left <= 0) {
        h.nadeEffects.remove(this._smokeWarm.fx);
        this._smokeWarm = null;
      }
    }
  }

  _clearSmokes() {
    for (const fx of this.smokes) this.host.nadeEffects.remove(fx);
    this.smokes = [];
  }

  /**
   * The live bots as standing hulls for your walk tracer, scene-frame
   * triangles: you cannot walk through them. Same contract as
   * interactives.movers.emit (and practiceBots.emitWalk).
   */
  emitWalk(minX, minY, minZ, maxX, maxY, maxZ, visit) {
    for (const e of this.bots) {
      const b = e.bot;
      if (b.alive) this._emitHull(b.sim, minX, minY, minZ, maxX, maxY, maxZ, visit);
    }
  }

  /** You, for the bots' walk tracer. */
  _emitYou(minX, minY, minZ, maxX, maxY, maxZ, visit) {
    const h = this.host;
    // Not while a way to you is being found: the way ends where you stand.
    if (this._pathing || this.state !== 'live' || h.match.dead || h.player.mode !== 'walk') return;
    this._emitHull(h.player.sim, minX, minY, minZ, maxX, maxY, maxZ, visit);
  }

  /** One standing (or ducked) hull at a sim's origin, as scene-frame triangles inside the bounds. */
  _emitHull(sim, minX, minY, minZ, maxX, maxY, maxZ, visit) {
    const o = sim.pos;
    const tall = (sim.duckAmount || 0) > 0.5 ? HULL_DUCK : HULL_STAND;
    const mins = [o.x - HULL_HALF_WIDE, o.y - HULL_HALF_WIDE, o.z];
    const maxs = [o.x + HULL_HALF_WIDE, o.y + HULL_HALF_WIDE, o.z + tall];
    if (maxs[0] < minX || mins[0] > maxX || maxs[2] < minY || mins[2] > maxY || -mins[1] < minZ || -maxs[1] > maxZ) return;
    const tris = (this._tris ||= []);
    tris.length = 0;
    boxTriangles(mins, maxs, tris);
    for (let i = 0; i < tris.length; i += 9) {
      visit(tris[i], tris[i + 1], tris[i + 2], tris[i + 3], tris[i + 4], tris[i + 5], tris[i + 6], tris[i + 7], tris[i + 8]);
    }
  }

  // ---- what the HUD and the radar read ------------------------------------------------

  /** Radar marks for the live bots. */
  marks() {
    return this.bots
      .filter((e) => e.bot.alive)
      .map((e) => ({ x: e.bot.sim.pos.x, y: e.bot.sim.pos.y, z: e.bot.sim.pos.z, yaw: e.bot.view.yaw, side: e.bot.side }));
  }

  /** "Round 5 · 1v2 as ZywOo · Vitality vs MOUZ, round 14". */
  label() {
    const s = this.setup;
    if (!s) return '';
    const n = Math.min(MATCH_ROUNDS, this.score.won + this.score.lost + (this.state === 'over' ? 0 : 1));
    const head = `Round ${n} · 1v${s.bots.length}${s.you?.name ? ` as ${s.you.name}` : ''}`;
    const round = duelLabel(s);
    return round ? `${head} · ${round}` : head;
  }

  _setStatus(text) {
    this.status = text;
    // With no duel running, a message (none found, the library is down) goes
    // after a while; the pause menu's Duels window still has it.
    clearTimeout(this._statusTimer);
    if (text && !this.active) {
      this._statusTimer = setTimeout(() => {
        if (!this.active && this.status === text) {
          this.status = '';
          this._render();
        }
      }, 6000);
    }
    this._render();
    this.host.onChange?.();
  }

  _render() {
    const ui = this.ui;
    if (!ui) return;
    ui.el.hidden = !this.active && !this.status;
    ui.won.textContent = String(this.score.won);
    ui.lost.textContent = String(this.score.lost);
    ui.label.textContent = this.label();
    ui.status.textContent = this.status;
    ui.el.dataset.result = this.state === 'over' ? this.result : '';
    // The match screen has the score; the strip at the top steps aside.
    if (this.matchOver) ui.el.hidden = true;
  }

  // ---- the end of a match -------------------------------------------------------

  _endMatch() {
    this._matchDone = false;
    this._closeRound();
    this.state = 'done';
    const { won, lost } = this.score;
    const result = won > lost ? 'won' : lost > won ? 'lost' : 'draw';
    this.matchOver = { result, won, lost, rounds: this.recorder?.rounds.length || 0 };
    this.status = '';
    const bytes = this.recorder?.buildPackage({ result }) || null;
    const id = this.recorder?.id || '';
    this.demo = bytes && id ? { id, state: 'uploading', saved: false, error: '', bytes, ready: null } : null;
    const d = this.demo;
    if (d) {
      d.ready = uploadPracticeDemo(bytes)
        .then(() => {
          d.state = 'ready';
        })
        .catch((err) => {
          d.state = 'failed';
          d.error = err?.message || 'Could not store the demo';
        })
        .finally(() => this._renderEnd());
    }
    this._render();
    this._renderEnd();
    this.host.onChange?.();
    this.host.onMatchOver?.();
  }

  async _endAction(act) {
    const d = this.demo;
    if (act === 'again') {
      this.start(this.size);
      this.host.requestLock?.();
      return;
    }
    if (act === 'leave') {
      this.stop();
      this.host.requestLock?.();
      return;
    }
    if (!d) return;
    if (act === 'download') {
      const url = URL.createObjectURL(new Blob([d.bytes], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `duels-1v${this.size}-${(this.host.map?.name || 'map').toLowerCase()}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.aim4replay`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      return;
    }
    if (act === 'watch') {
      // Opened now, in the click, or the browser blocks it; pointed at the
      // demo once it is stored.
      const tab = window.open('about:blank', '_blank');
      await d.ready;
      if (d.state === 'failed') {
        tab?.close();
        return;
      }
      if (tab) tab.location.href = practiceViewerHref(d.id);
      return;
    }
    if (act === 'save' && !d.saved) {
      d.saving = true;
      this._renderEnd();
      try {
        await d.ready;
        if (d.state === 'failed') await uploadPracticeDemo(d.bytes, { save: true });
        else await savePracticeDemo(d.id);
        d.saved = true;
        d.state = 'ready';
        d.error = '';
      } catch (err) {
        d.error = err?.message || 'Could not save the demo';
      }
      d.saving = false;
      this._renderEnd();
    }
  }

  _renderEnd() {
    const ui = this.ui;
    if (!ui) return;
    const m = this.matchOver;
    ui.end.hidden = !m;
    if (!m) return;
    ui.endTitle.textContent = m.result === 'won' ? 'Match won' : m.result === 'lost' ? 'Match lost' : 'Match drawn';
    ui.end.dataset.result = m.result;
    ui.endWon.textContent = String(m.won);
    ui.endLost.textContent = String(m.lost);
    const d = this.demo;
    const busy = !d || d.state === 'uploading';
    const failed = d?.state === 'failed';
    ui.endWatch.disabled = busy || failed;
    ui.endWatch.querySelector('span').textContent = busy && d ? 'Preparing replay' : 'Watch in 3D';
    ui.endSave.disabled = !d || d.saved || d.saving;
    ui.endSave.querySelector('span').textContent = d?.saved ? 'Saved to Practice demos' : d?.saving ? 'Saving' : 'Save demo';
    ui.endDownload.disabled = !d;
    ui.endNote.textContent = d?.error || '';
  }

  dispose() {
    this.stop();
    if (this._smokeWarm) this.host.nadeEffects.remove(this._smokeWarm.fx);
    this._smokeWarm = null;
    for (const side of ['T', 'CT']) {
      for (const body of this._spare[side]) body.dispose();
      this._spare[side] = [];
    }
    this._warming = [];
    this.ui?.el.remove();
    this.ui?.end.remove();
  }
}

function buildUi(root) {
  const el = document.createElement('div');
  el.className = 'c3-duel';
  el.hidden = true;
  el.innerHTML =
    '<div class="c3-duel-score"><b data-won>0</b><i>:</i><b data-lost>0</b></div>' +
    '<div class="c3-duel-label" data-label></div>' +
    '<div class="c3-duel-status" data-status></div>';
  root.appendChild(el);
  const end = document.createElement('div');
  end.className = 'c3-duel-end';
  end.hidden = true;
  const btn = (act, ic, text, primary = false) =>
    `<button type="button" class="c3-duel-end-btn${primary ? ' is-primary' : ''}" data-end-act="${act}">${icon(ic, { size: 18 })}<span>${text}</span></button>`;
  end.innerHTML =
    '<div class="c3-duel-end-panel">' +
    '<div class="c3-duel-end-title" data-end-title></div>' +
    '<div class="c3-duel-end-score"><b data-end-won>0</b><i>:</i><b data-end-lost>0</b></div>' +
    '<div class="c3-duel-end-acts">' +
    btn('watch', '3d', 'Watch in 3D', true) +
    btn('save', 'save', 'Save demo') +
    btn('download', 'cloud-download', 'Download') +
    btn('again', 'refresh', 'Play again') +
    btn('leave', 'close', 'Leave') +
    '</div>' +
    '<div class="c3-duel-end-note" data-end-note></div>' +
    '</div>';
  root.appendChild(end);
  return {
    el,
    end,
    endTitle: end.querySelector('[data-end-title]'),
    endWon: end.querySelector('[data-end-won]'),
    endLost: end.querySelector('[data-end-lost]'),
    endWatch: end.querySelector('[data-end-act="watch"]'),
    endSave: end.querySelector('[data-end-act="save"]'),
    endDownload: end.querySelector('[data-end-act="download"]'),
    endNote: end.querySelector('[data-end-note]'),
    won: el.querySelector('[data-won]'),
    lost: el.querySelector('[data-lost]'),
    label: el.querySelector('[data-label]'),
    status: el.querySelector('[data-status]')
  };
}

function sceneAt(p) {
  const [x, y, z] = sourceToScene(p.x, p.y, p.z);
  return { x, y, z };
}

/** A hit point moved a little off its wall, along the wall's normal. Source frame. */
function liftOff(point, normal) {
  const n = normal && Number.isFinite(normal.x) ? normal : { x: 0, y: 0, z: 0 };
  return { x: point.x + n.x * IMPACT_LIFT, y: point.y + n.y * IMPACT_LIFT, z: point.z + n.z * IMPACT_LIFT };
}

/** A direction's view angles, Source frame and degrees (pitch positive down). */
export function anglesOf(dir) {
  const len = Math.hypot(dir.x, dir.y, dir.z) || 1;
  return {
    yaw: Math.atan2(dir.y, dir.x) / DEG,
    pitch: -Math.asin(Math.max(-1, Math.min(1, dir.z / len))) / DEG
  };
}

/** About where the barrel ends: ahead of the eye, a little right and down. Source frame. */
function muzzleOf(src, yawDeg, pitchDeg) {
  const y = yawDeg * DEG;
  const p = pitchDeg * DEG;
  const fx = Math.cos(p) * Math.cos(y);
  const fy = Math.cos(p) * Math.sin(y);
  const fz = -Math.sin(p);
  return { x: src.x + fx * 28 + Math.sin(y) * 5, y: src.y + fy * 28 - Math.cos(y) * 5, z: src.z + fz * 28 - 5 };
}
