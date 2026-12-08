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
import { TICK_DT, HULL_HALF_WIDE, HULL_STAND, HULL_DUCK } from '../../shared/sim3d/constants.js';
import { boxTriangles } from '../../shared/sim3d/hullTrace.js';
import { cellOpacity } from '../../shared/sim3d/smokeVolume.js';
import { flinchPunch, bloodMagnitude, ragdollImpulse } from '../../shared/sim3d/flinch.js';
import { createRayWorld } from './rayWorld.js';
import { createHullWorld } from './hullWorld.js';
import { Shooting } from './shooting.js';
import { StepClock, seedOf } from './footsteps.js';
import { DuelBot } from './duelBot.js';
import { DuelFinder } from './duelFinder.js';
import { duelLabel } from './duelRounds.js';
import { bodyCapsules, eyeHeight, firstCapsuleHit, hitgroupOf, segmentNear } from './duelHitboxes.js';

/** Seconds a duel runs before it is called off. */
export const DUEL_TIMEOUT = 40;
/** Seconds at the start when nobody moves: time to see where you are. */
export const DUEL_FREEZE = 1;
/** Seconds from the result to the next duel. */
const NEXT_AFTER = { won: 1.6, lost: 2.4, timeout: 1.2 };
/** Units between samples on a sight line through a smoke, and how much of it hides you. */
const SMOKE_STEP = 12;
const SMOKE_HIDES = 20;
const SMOKE_OPAQUE = 0.35;
const DEG = Math.PI / 180;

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
   * @param {(at, weapon, eye) => void} [host.muzzleFlash]
   * @param {(name: string) => object|null} host.weaponStats
   * @param {() => boolean} host.ready       map collision and weapons pack are in
   * @param {() => void} host.clearWorld      holes, streaks, utility, dropped guns
   * @param {(you: object) => void} host.placePlayer
   * @param {(hit: object) => void} host.hurtPlayer
   * @param {() => string} host.heldWeapon
   * @param {(bot: object) => void} [host.onBotDied]
   * @param {() => void} [host.onChange]  state or status changed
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
    this.bots = [];
    this.smokes = [];
    this.clock = 0;
    this._acc = 0;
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
      onImpact: host.decals ? (im) => host.decals.add(im) : null
    });
    this.ui = host.uiRoot ? buildUi(host.uiRoot) : null;
  }

  /** Nobody moves yet (the opening second). */
  get frozen() {
    return this.state === 'live' && this.clock < DUEL_FREEZE;
  }

  /** The map's collision is in: sight, walking and bullets for the bots. */
  setCollider(collider, movers = null) {
    this.rays = collider ? createRayWorld(collider, movers, { flash: true, Ray: THREE.Ray }) : null;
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
    this.size = size === 2 || size === 3 ? size : 1;
    if (!this.finder) {
      this.finder = new DuelFinder({
        mapCode: this.host.map?.code || '',
        api: { findRounds, fetchRoundMeta, fetchRoundTicks },
        sight: this._sight
      });
    }
    this.finder.setSize(this.size);
    this.finder.retry();
    if (!this.active) {
      this.score = { won: 0, lost: 0 };
      this.played = 0;
    }
    this.active = true;
    void this._advance();
  }

  /** The next duel now, whatever state this one is in. */
  skip() {
    if (this.active) void this._advance();
  }

  stop() {
    this._token++;
    this.active = false;
    this.state = 'idle';
    this.setup = null;
    this._clearBots();
    this._clearSmokes();
    this._setStatus('');
  }

  /** You fired: heard by every bot, wherever it is. */
  notePlayerShot() {
    if (this.state === 'live') this._firedAt = this.clock;
  }

  // ---- the next duel -------------------------------------------------------------

  async _advance() {
    const token = ++this._token;
    this._clearBots();
    this.state = 'finding';
    this.setup = null;
    this._setStatus('Finding a duel');
    if (!(await this._whenReady(token))) return;
    let setup = null;
    try {
      setup = await this.finder.next();
      if (!setup && this.finder.reason === 'none' && this.played > 0) {
        this.finder.retry();
        setup = await this.finder.next();
      }
    } catch (err) {
      console.warn('duels: no duel', err);
    }
    if (token !== this._token || !this.active) return;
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

  async _whenReady(token) {
    while (!(this.rays && this.host.ready())) {
      await new Promise((r) => setTimeout(r, 200));
      if (token !== this._token || !this.active) return false;
    }
    return true;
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
    this.result = '';
    h.placePlayer(setup.you);

    // The smokes that were standing near you, as old as they were.
    for (const s of setup.smokes || []) {
      const fx = h.nadeEffects.spawn({ type: 'smokegrenade', pos: { x: s.x, y: s.y, z: s.z }, side: s.side });
      if (!fx) continue;
      h.nadeEffects.setAge(fx, Math.max(0, s.age));
      this.smokes.push(fx);
    }

    const you = setup.you;
    setup.bots.forEach((seat, i) => {
      const stats = h.weaponStats(seat.weapon) || h.weaponStats(seat.side === 'CT' ? 'm4a1' : 'ak47');
      // They know roughly where you were: it is their round, and they had
      // heard you coming in it.
      const known = { x: you.x + (Math.random() - 0.5) * 300, y: you.y + (Math.random() - 0.5) * 300, z: you.z };
      const bot = new DuelBot({
        id: `duel:${i + 1}`,
        name: seat.name,
        side: seat.side,
        weapon: seat.weapon,
        stats,
        start: seat,
        route: seat.route,
        push: seat.push,
        known,
        world: this.hull,
        wake: DUEL_FREEZE + Math.random() * 0.12
      });
      this.bots.push({
        bot,
        body: null,
        bones: null,
        boneModel: null,
        pendingRagdoll: null,
        steps: new StepClock(seedOf(`duel-${seat.id}`)),
        prev: { x: seat.x, y: seat.y, z: seat.z }
      });
    });
    this.state = 'live';
    this._setStatus('');
  }

  // ---- every frame --------------------------------------------------------------

  update(dt) {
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
      const quiet = !b.alive || !b.sim.onGround || b.input.walk || (b.sim.duckAmount || 0) > 0.5;
      this.host.sound?.stepsAt?.(e.steps, { speed: b.speed, dt, quiet, side: b.side, at: sceneAt(b.sim.pos) });
    }
    if (this.state === 'over' && performance.now() >= this._nextAt) void this._advance();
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
    }
    if (this.state === 'live') this._judge();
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
      firedAt: this._firedAt
    };
  }

  /** Nothing solid (by the light band a flash uses) and no smoke between two points. */
  _lineClear(a, b) {
    if (this.rays && this.rays.trace(a, b)) return false;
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
    this._nextAt = performance.now() + (NEXT_AFTER[result] || 1.6) * 1000;
    this._setStatus(result === 'won' ? 'Won' : result === 'lost' ? 'Lost' : 'Out of time');
  }

  // ---- their bullets --------------------------------------------------------------

  _botShot(e, ev) {
    const h = this.host;
    const b = e.bot;
    this._shooter = b;
    let last = null;
    for (const dir of ev.dirs) {
      const shot = this.shooting.fire(ev.src, dir);
      if (!shot) continue;
      last = shot;
      for (const hit of shot.hits || []) {
        if (hit.id !== 'you') continue;
        h.hurtPlayer({
          damage: hit.damage,
          armor: hit.armor || 0,
          group: hit.group,
          point: hit.point,
          dir,
          from: ev.src,
          by: { name: b.name, side: b.side, weapon: b.weapon }
        });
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
    b.hurt({ damage, armor, punch, from: { x: you.x, y: you.y, z: you.z } });
    e.body?.applyFlinch(punch);
    if (point) {
      h.blood?.spawn({ point, dir, magnitude: bloodMagnitude({ damage, armor: hadArmor, hitgroup: group, helmet: b.helmet }), damage });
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
    e.body = h.playerModels.createBody(e.bot.side);
    root.add(e.body.group);
    if (e.pendingRagdoll) {
      e.body.startRagdoll(e.pendingRagdoll);
      e.pendingRagdoll = null;
    }
  }

  _clearBots() {
    for (const e of this.bots) e.body?.dispose();
    this.bots = [];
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
    if (this.state !== 'live' || h.match.dead || h.player.mode !== 'walk') return;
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

  /** "1v2 as ZywOo · Vitality vs MOUZ, round 14". */
  label() {
    const s = this.setup;
    if (!s) return '';
    const head = `1v${s.bots.length}${s.you?.name ? ` as ${s.you.name}` : ''}`;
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
  }

  dispose() {
    this.stop();
    this.ui?.el.remove();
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
  return {
    el,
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

/** About where the barrel ends: ahead of the eye, a little right and down. Source frame. */
function muzzleOf(src, yawDeg, pitchDeg) {
  const y = yawDeg * DEG;
  const p = pitchDeg * DEG;
  const fx = Math.cos(p) * Math.cos(y);
  const fy = Math.cos(p) * Math.sin(y);
  const fz = -Math.sin(p);
  return { x: src.x + fx * 28 + Math.sin(y) * 5, y: src.y + fy * 28 - Math.cos(y) * 5, z: src.z + fz * 28 - 5 };
}
