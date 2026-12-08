// ---------------------------------------------------------------------------
// replays/shared/killFacts.js
// The measurements behind every kill's reason. No thresholds live here:
// killReasons.js judges these numbers, and they are stored so that changing a
// rule never needs another tick walk.
//
// For each kill (killer K, victim V, tick t_d) the last 8 s before the death
// are walked for that pair only, two ticks at a time: where each crosshair sat
// relative to the other, whether a line of sight existed, who had whom on
// screen. Three full duel snapshots (the same function the Duels columns and
// the trainer use) price the fight at the moments that matter: when K came on
// V's screen, at V's first shot, at K's first shot.
//
// Line of sight comes from the map's zone network, exactly as the duel model
// reads it. Without one the sight-line facts are null (unknown), and so are the
// win chances, because the model would be reading through walls.
//
// Kills are returned in the order statsIndex writes `row.kt` (by tick, stable,
// rows with neither attacker nor victim dropped), so `row.kx[i]` is `row.kt[i]`.
//
// DOM-free.
// ---------------------------------------------------------------------------

import { FLAG_AIRBORNE, FLAG_ALIVE, FLAG_SCOPED } from './tickFormat.js';
import { accurateSpeed } from './weaponTable.js';
import { classifyFlickMiss } from './aimMetrics.js';
import { FLAG, KIND } from './killReasons.js';
import { bareWeapon, isKnife, isPrimaryGun } from '../viewer/equipmentIcons.js';
import { VISION_HALF_FOV_DEG, angleOffset, bearingDeg, pairVision } from '../duels/visionState.js';
import { SMOKE_FADE_SECONDS, SMOKE_LIFETIME_SECONDS, blockingSmokesAt, getBlockedMask } from '../duels/sightRay.js';
import { createReloadTracker } from '../duels/reloadTracker.js';
import { computeDuelSnapshot, duelContext } from '../duels/duelSnapshot.js';
import { contextLogit, pairLogit, predictDuel, threatTerms } from '../duels/duelModel.js';
import { DUEL_MODEL_PARAMS, paramVector } from '../duels/duelModelParams.js';
import { hasControlField } from '../zones/zoneOverlay.js';

/** Bump when a fact's measurement changes: stored facts are rescanned. */
export const KILL_FACTS_VERSION = 1;

/** Walk stride, ticks. Two at 64 tick is 31 ms: finer than any reaction worth timing. */
const STEP = 2;
/** The walk's length. Long enough to see a jiggle repeated three times. */
const LOOK_SECONDS = 8;
/** The fight: shots, crosshair minimum and health are read inside this. */
const FIGHT_SECONDS = 5;
/** How far back blindness, fire and HE are looked for. */
const STATUS_SECONDS = 5;
/** How far back a trade is looked for, and forward for the death being traded. */
const TRADE_LOOK_SECONDS = 10;
/** A shot by K counts as at V when this close to V's bearing. */
const K_CONE_DEG = 25;
/** A shot by V counts as at K inside this. Wide, so a missed flick still counts. */
const V_CONE_DEG = 45;
/** A burst ends after this much silence. Matches aimMetrics. */
const BURST_GAP_SECONDS = 0.35;
/** A hit belongs to a shot this soon after it. Matches aimMetrics. */
const HIT_WINDOW_SECONDS = 0.2;
/** Pre-flick yaw this far before the first shot. Matches aimMetrics. */
const FLICK_LOOKBACK_SECONDS = 0.2;
/** Did not flick: crosshair closed less than this on an enemy on screen this long. */
const NO_FLICK_DEG = 2;
const NO_FLICK_MIN_MS = 200;
const NO_FLICK_MIN_OFF = 3;
/**
 * Speed measured over this many ticks before a shot. One tick: a CS2 shot is
 * taken somewhere inside the tick it is reported on, so the move across that
 * one tick is the closest a stored track gets to the speed at the trigger. A
 * longer window reads the counter-strafe, not the shot: on the sample demos
 * two ticks called 32% of rifle first bullets moving, one tick 29%. Positions
 * are quarter units, so this is up to ~20 u/s of noise, against a rifle
 * threshold of ~75.
 */
const SPEED_TICKS = 1;
/** K counts as in V's sights inside this cone. Same as aimMetrics' "ready". */
const SIGHTS_DEG = 25;
/** Smoke cloud lifetime, seconds, fade included. Matches sightRay / aimMetrics. */
const SMOKE_SECONDS = SMOKE_LIFETIME_SECONDS;
/** Opaque part of a smoke's life, without the fade. */
const SMOKE_OPAQUE_SECONDS = SMOKE_LIFETIME_SECONDS - SMOKE_FADE_SECONDS;
/**
 * A smoke counts against a kill line only on the same floor: the cloud's
 * detonation point within this many units of the line's height (players'
 * feet) where the line passes closest. Wide enough for a smoke that landed on
 * a box and filled down around it (JW's kill on Neityu, Cache: 182 units up),
 * short of the next floor on Nuke or Vertigo.
 */
const SMOKE_FLOOR_UNITS = 220;
const MAX_PLAUSIBLE_SPEED = 400;
/** First bullets read for the Inaccurate rule. */
const INACC_FIRST = 4;
/** Samples of "not on screen" a continuous run may bridge (flicker at a doorframe edge). */
const RUN_GAP_SAMPLES = 2;
/** A sight line has to hold this many samples to count as an appearance. */
const APPEAR_MIN_SAMPLES = 2;
/** The bomb kills within this of the explosion event. */
const BOMB_KILL_TICKS = 64;
/** "Carried a primary" looks this far back. */
const PRIMARY_LOOK_SECONDS = 20;

const UTILITY_RE = /grenade|molotov|incgrenade|firebomb|inferno|decoy|flash|smoke/;
const FIRE_RE = /inferno|molotov|incgrenade|firebomb/;

/** Gun, utility, melee, bomb or nothing, for any weapon stem the parser writes. */
export function weaponKind(name) {
  const b = bareWeapon(name);
  if (!b || b === 'none' || b === 'world') return 'none';
  if (b.includes('c4')) return 'bomb';
  if (UTILITY_RE.test(b)) return 'utility';
  if (isKnife(name) || b === 'taser' || b === 'zeus') return 'melee';
  return 'gun';
}

/** Not something to shoot back with: the knife, a grenade, the bomb, empty hands. */
function noGun(name) {
  const k = weaponKind(name);
  return k === 'none' || k === 'bomb' || k === 'utility' || (k === 'melee' && isKnife(name));
}

/** Kills in `row.kt` order. */
export function orderedKills(meta) {
  return [...(meta?.events?.kills || [])]
    .sort((a, b) => (a.tick || 0) - (b.tick || 0))
    .filter((k) => k.attacker || k.victim);
}

const ms = (ticks, rate) => (ticks / rate) * 1000;

/**
 * Measure every kill of one round.
 *
 * @param {object} args
 * @param {object} args.meta
 * @param {import('../tickStore.js').TickTrack} args.track  stride-1 ticks
 * @param {object|null} [args.network]  prepared zone network (control field built)
 * @param {string} [args.mapCode]
 * @returns {object[]} one facts object per kill, in orderedKills order
 */
export function measureKillFacts({ meta, track, network = null, mapCode = '' }) {
  const kills = orderedKills(meta);
  if (!kills.length || !track) return kills.map(() => null);

  const rate = meta.tickRate || track.header?.tickRate || 64;
  const geo = Boolean(network && mapCode && hasControlField(network));
  const blockedMask = geo ? getBlockedMask(network, mapCode) : null;
  const model = geo && DUEL_MODEL_PARAMS.trainedOn > 0 ? paramVector() : null;
  const weapons = meta.weapons || [];
  const players = meta.players || [];
  const byId = new Map(players.map((p) => [p.id, p]));
  const teamOf = (id) => byId.get(id)?.team;
  const grenades = meta.events?.grenades || [];
  const reloadTracker = createReloadTracker({ meta });
  const freezeEnd = meta.freezeEndTick ?? meta.startTick ?? track.firstTick;
  const decidedTick = meta.endTick ?? Infinity;
  const explodeTick = (meta.events?.bomb || []).find((b) => b.type === 'exploded')?.tick ?? null;

  // Shots per player, guns only, in tick order.
  const shotsBy = new Map();
  for (const s of meta.events?.shots || []) {
    if (!s.player || weaponKind(s.weapon) !== 'gun') continue;
    if (!shotsBy.has(s.player)) shotsBy.set(s.player, []);
    shotsBy.get(s.player).push(s);
  }
  for (const list of shotsBy.values()) list.sort((a, b) => a.tick - b.tick);

  const damage = [...(meta.events?.damage || [])].sort((a, b) => a.tick - b.tick);

  const scratch = {};
  const state = (slot, tick) => track.sample(slot, Math.max(track.firstTick, Math.min(track.lastTick, tick)), {});
  const alive = (s) => s && (s.flags & FLAG_ALIVE) !== 0 && s.health > 0;
  const speedOf = (slot, tick) => {
    const a = track.sample(slot, tick, scratch);
    const ax = a.x;
    const ay = a.y;
    const was = track.sample(slot, Math.max(track.firstTick, tick - SPEED_TICKS), {});
    const sp = Math.hypot(ax - was.x, ay - was.y) / (SPEED_TICKS / rate);
    return sp > MAX_PLAUSIBLE_SPEED ? 0 : sp;
  };
  const weaponAt = (slot, tick) => weapons[state(slot, tick).weapon] || '';
  /**
   * Smokes up at a tick. `full`: the whole cloud lifetime including the fade,
   * for a kill CS2 flagged through smoke (one during the fade still went
   * through one). Otherwise only fully opaque clouds.
   */
  const smokesAt = (tick, full) => {
    const life = (full ? SMOKE_SECONDS : SMOKE_OPAQUE_SECONDS) * rate;
    const out = [];
    for (const g of grenades) {
      if (g.type !== 'smokegrenade') continue;
      const det = Number(g.detonateTick);
      if (!Number.isFinite(det) || tick < det || tick > det + life) continue;
      if (g.at && Number.isFinite(g.at.x) && Number.isFinite(g.at.y)) out.push(g.at);
    }
    return out;
  };

  return kills.map((k) => {
    try {
      return measureOne(k);
    } catch {
      return null;
    }
  });

  function measureOne(k) {
    const f = blankFacts();
    const tD = k.tick;
    const V = byId.get(k.victim);
    const K = byId.get(k.attacker);
    const kw = bareWeapon(k.weapon);
    f.kGun = kw;
    f.geo = geo ? 1 : 0;
    let flags = 0;
    if (k.throughSmoke) flags |= FLAG.throughSmoke;
    if (k.penetrated) flags |= FLAG.penetrated;
    if (k.noscope) flags |= FLAG.noscope;
    if (k.headshot) flags |= FLAG.headshot;
    if (tD > decidedTick) flags |= FLAG.postRound;
    if (explodeTick != null && tD >= explodeTick) flags |= FLAG.afterExplosion;
    f.flags = flags;

    if (!V) {
      f.kind = KIND.world;
      return f;
    }
    const vAtDeath = state(V.slot, tD - 1);
    f.vGun = bareWeapon(weapons[vAtDeath.weapon] || '');
    f.vArmor = vAtDeath.armor > 0 ? 1 : 0;
    f.vPrimary = carriedPrimary(V.slot, tD) ? 1 : 0;

    if (!K || k.attacker === k.victim) {
      const bombish = kw.includes('c4') || (explodeTick != null && Math.abs(tD - explodeTick) <= BOMB_KILL_TICKS);
      f.kind = bombish ? KIND.bomb : KIND.world;
      return f;
    }
    if (teamOf(K.id) === teamOf(V.id)) {
      f.kind = KIND.team;
      return f;
    }
    const wk = weaponKind(kw);
    f.kind = wk === 'utility' ? KIND.utility : wk === 'melee' ? KIND.melee : wk === 'bomb' ? KIND.bomb : KIND.gun;
    if (f.kind === KIND.bomb) return f;

    const kAtDeath = state(K.slot, tD - 1);
    f.dist = Math.hypot(kAtDeath.x - vAtDeath.x, kAtDeath.y - vAtDeath.y);
    // On the kill tick itself the victim is already dead: no weapon, no yaw
    // worth reading. A one-tap makes K's first shot that tick, so every read of
    // a moment is pulled back to the last tick V was alive.
    const live = (t) => Math.min(t, tD - 1);

    // --- the walk ----------------------------------------------------------
    const walkStart = Math.max(freezeEnd, tD - LOOK_SECONDS * rate);
    const fightStart = Math.max(freezeEnd, tD - FIGHT_SECONDS * rate);
    const walk = [];
    for (let t = walkStart; t <= tD - 1; t += STEP) {
      const v = state(V.slot, t);
      const kk = state(K.slot, t);
      const row = { t, vAlive: alive(v), kAlive: alive(kk), v, k: kk, los: null, vSees: null, kSees: null, offV: null, offK: null };
      if (row.vAlive && row.kAlive) {
        if (geo) {
          const smokes = blockingSmokesAt(grenades, t, rate);
          const pv = pairVision({ a: v, b: kk, network, mapCode, smokes, blockedMask });
          row.los = pv.losClear;
          row.vSees = pv.aSeesB;
          row.kSees = pv.bSeesA;
          row.offV = pv.offA;
          row.offK = pv.offB;
        } else {
          const toK = bearingDeg(v.x, v.y, kk.x, kk.y);
          row.offV = angleOffset(v.yaw, toK);
          row.offK = angleOffset(kk.yaw, toK + 180);
        }
      }
      walk.push(row);
    }

    // --- shots -------------------------------------------------------------
    const kShots = (shotsBy.get(K.id) || []).filter((s) => s.tick >= fightStart && s.tick <= tD);
    const vShots = (shotsBy.get(V.id) || []).filter((s) => s.tick >= fightStart && s.tick <= tD);
    const shotAt = (shot, shooterSlot, targetSlot, cone) => {
      const me = state(shooterSlot, shot.tick);
      const them = state(targetSlot, shot.tick);
      const x = Number.isFinite(shot.x) && (shot.x || shot.y) ? shot.x : me.x;
      const y = Number.isFinite(shot.y) && (shot.x || shot.y) ? shot.y : me.y;
      const yaw = Number.isFinite(shot.yaw) ? shot.yaw : me.yaw;
      return angleOffset(yaw, bearingDeg(x, y, them.x, them.y)) <= cone;
    };
    const kAtV = kShots.filter((s) => shotAt(s, K.slot, V.slot, K_CONE_DEG));
    const vAtK = vShots.filter((s) => shotAt(s, V.slot, K.slot, V_CONE_DEG));

    // K's first shot: the first one pointed at V, or the start of the burst that
    // first drew blood, whichever came first. A flick from far off can open with
    // a shot outside the cone and still be the one that started the fight.
    let tK1 = kAtV.length ? kAtV[0].tick : null;
    const firstHit = damage.find((d) => d.attacker === K.id && d.victim === V.id && d.tick >= fightStart && d.tick <= tD && weaponKind(d.weapon) === 'gun');
    if (firstHit) {
      const gap = BURST_GAP_SECONDS * rate;
      let burst = null;
      for (let i = kShots.length - 1; i >= 0; i--) {
        const s = kShots[i];
        if (s.tick > firstHit.tick) continue;
        if (burst === null) {
          if (firstHit.tick - s.tick > HIT_WINDOW_SECONDS * rate) break;
          burst = s.tick;
        } else if (burst - s.tick <= gap) {
          burst = s.tick;
        } else break;
      }
      if (burst !== null && (tK1 === null || burst < tK1)) tK1 = burst;
    }
    // A knife has no first shot: its first hit on V opens the attack, and the
    // killing stab when the first hit was the kill.
    if (f.kind === KIND.melee) {
      const stab = damage.find((d) => d.attacker === K.id && d.victim === V.id && d.tick >= fightStart && d.tick <= tD && weaponKind(d.weapon) === 'melee');
      tK1 = stab ? stab.tick : tD;
    } else if (f.kind !== KIND.gun) tK1 = null;
    const tV1 = vAtK.length ? vAtK[0].tick : null;

    f.k1Ms = tK1 !== null ? ms(tD - tK1, rate) : null;
    f.v1Ms = tV1 !== null ? ms(tD - tV1, rate) : null;
    f.vShots = vAtK.length;
    f.vHits = damage.filter(
      (d) => d.attacker === V.id && d.victim === K.id && d.tick >= fightStart && d.tick <= tD && weaponKind(d.weapon) === 'gun'
    ).length;
    if (f.kind === KIND.gun && tK1 !== null && kShots.length) {
      // The kill shot is K's last shot at or before the kill.
      const last = kShots[kShots.length - 1];
      f.kShotsBefore = kShots.filter((s) => s.tick >= tK1 && s.tick < last.tick).length;
      f.kSpeed = speedOf(K.slot, last.tick);
    }

    // --- who saw whom --------------------------------------------------------
    let tSee = null;
    let tSeen = null;
    let tSights = null;
    if (geo) {
      tSee = lastRunOnset(walk, 'vSees');
      tSeen = lastRunOnset(walk, 'kSees');
      // In V's sights: a clear line, K close to V's crosshair, and K facing V
      // too. The radar's sight lines see past boxes and ledges, so "V could
      // see K" alone opens fights early; K looking back is the cheapest check
      // that the two really were exposed to each other.
      for (const row of walk) {
        row.inSights = row.los === true && row.kSees === true && row.offV !== null && row.offV <= SIGHTS_DEG;
      }
      tSights = lastRunOnset(walk, 'inSights');
      for (const row of walk) {
        row.kSights = row.los === true && row.vSees === true && row.offK !== null && row.offK <= SIGHTS_DEG;
      }
      const tKSights = lastRunOnset(walk, 'kSights');
      if (tKSights !== null && tK1 !== null && tK1 >= tKSights) f.kSilentMs = ms(tK1 - tKSights, rate);
    }
    // How deep in a smoke the kill line ran: the distance from the line to the
    // nearest smoke's centre on the same floor. CS2 flags a kill through the
    // thin edge of a smoke too, where both players saw each other fine, and
    // now and then leaves the flag off a kill through the middle of one; the
    // distance settles both. For a knife kill it says whether the two were in
    // a smoke.
    if (f.kind === KIND.gun || f.kind === KIND.melee) {
      const killShot = f.kind === KIND.gun && kShots.length ? kShots[kShots.length - 1].tick : tD;
      const kk = state(K.slot, live(killShot));
      const v = state(V.slot, live(killShot));
      let gap = null;
      for (const s of smokesAt(killShot, Boolean(k.throughSmoke))) {
        const d = smokeLineGap(s, kk, v);
        if (d !== null && (gap === null || d < gap)) gap = d;
      }
      f.smokeGap = gap;
    }
    f.seeMs = tSee !== null ? ms(tD - tSee, rate) : null;
    f.seenMs = tSeen !== null ? ms(tD - tSeen, rate) : null;
    if (tSee !== null) {
      const firstAfter = vAtK.find((s) => s.tick >= tSee);
      f.vReactMs = firstAfter ? ms(firstAfter.tick - tSee, rate) : null;
    }
    // Time with K in a clear line and close to V's crosshair before V fired at
    // K. Anywhere on a 106 degree screen is too wide to call "had time to
    // shoot", and the radar's sight lines are generous at the screen's edges.
    if (tSights !== null) {
      const firstAfter = vAtK.find((s) => s.tick >= tSights);
      f.vSilentMs = ms((firstAfter ? firstAfter.tick : tD) - tSights, rate);
    }
    if (tSeen !== null && tK1 !== null && tK1 >= tSeen) f.kReactMs = ms(tK1 - tSeen, rate);

    // --- crosshairs ----------------------------------------------------------
    const vOffAt = (t) => {
      const v = state(V.slot, live(t));
      const kk = state(K.slot, live(t));
      return angleOffset(v.yaw, bearingDeg(v.x, v.y, kk.x, kk.y));
    };
    const kOffAt = (t) => {
      const v = state(V.slot, live(t));
      const kk = state(K.slot, live(t));
      return angleOffset(kk.yaw, bearingDeg(kk.x, kk.y, v.x, v.y));
    };
    if (tK1 !== null) f.offK1 = vOffAt(tK1);
    if (tSee !== null) f.offSee = vOffAt(tSee);
    if (tV1 !== null) f.offKV1 = kOffAt(tV1);
    else if (tSee !== null) f.offKV1 = kOffAt(tSee);

    const candidates = [tSee, tSeen, tK1, tV1].filter((t) => t !== null);
    const onset = Math.max(fightStart, candidates.length ? Math.min(...candidates) : tD - rate);
    if (f.kind === KIND.gun || f.kind === KIND.melee) {
      let min = Infinity;
      for (const row of walk) {
        if (row.t < onset || row.offV === null) continue;
        if (row.offV < min) min = row.offV;
      }
      f.minOff = Number.isFinite(min) ? min : null;
    }

    // --- health when the fight opened ----------------------------------------
    const hpAt = Math.max(freezeEnd, onset - 8);
    f.vHp0 = state(V.slot, hpAt).health;
    f.kHp0 = state(K.slot, hpAt).health;

    // --- first bullets: speed, air, flick ------------------------------------
    const firsts = vAtK.slice(0, INACC_FIRST);
    f.vInaccN = firsts.length;
    f.vInacc4 = 0;
    firsts.forEach((s, i) => {
      const st = state(V.slot, s.tick);
      const scoped = (st.flags & FLAG_SCOPED) !== 0;
      const sp = speedOf(V.slot, s.tick);
      const bad = sp > accurateSpeed(s.weapon, scoped) || (st.flags & FLAG_AIRBORNE) !== 0;
      if (bad) f.vInacc4 += 1;
      if (i === 0) {
        f.vInacc1 = bad ? 1 : 0;
        f.vSpeed1 = sp;
      }
    });
    if (f.kind === KIND.gun && tK1 !== null) {
      const s = kShots.find((x) => x.tick === tK1) || { tick: tK1, weapon: kw };
      const st = state(K.slot, s.tick);
      const sp = speedOf(K.slot, s.tick);
      f.kInacc1 = sp > accurateSpeed(s.weapon, (st.flags & FLAG_SCOPED) !== 0) || (st.flags & FLAG_AIRBORNE) !== 0 ? 1 : 0;
    }

    f.flick = 0;
    if (tV1 !== null) {
      const hit = damage.some(
        (d) => d.attacker === V.id && d.victim === K.id && d.tick >= tV1 && d.tick <= tV1 + HIT_WINDOW_SECONDS * rate
      );
      if (!hit) {
        const shot = vAtK[0];
        const before = state(V.slot, tV1 - Math.round(FLICK_LOOKBACK_SECONDS * rate));
        const me = state(V.slot, tV1);
        const them = state(K.slot, tV1);
        const yaw = Number.isFinite(shot.yaw) ? shot.yaw : me.yaw;
        const kind = classifyFlickMiss(before.yaw, yaw, bearingDeg(me.x, me.y, them.x, them.y));
        if (kind === 'over') f.flick = 1;
        else if (kind === 'under') f.flick = 2;
      }
    } else if (tSee !== null && ms(tD - tSee, rate) >= NO_FLICK_MIN_MS) {
      const startOff = vOffAt(tSee);
      const endOff = vOffAt(tD - 1);
      if (endOff > NO_FLICK_MIN_OFF && startOff - endOff < NO_FLICK_DEG) f.flick = 3;
    }

    // --- blind, fire, HE ---------------------------------------------------------
    const blindV = blindFacts(V.slot, tD);
    f.vBlindMs = blindV.agoMs;
    f.vFlashPeak = blindV.peak;
    f.kBlindMs = blindFacts(K.slot, tD).agoMs;
    if (blindV.onset !== null) f.flashBy = flashThrower(blindV.onset, K, V);
    Object.assign(f, utilityFacts('v', V.id, tD), utilityFacts('k', K.id, tD));

    // --- reloads (estimate), weapon in hand ------------------------------------
    const vReloadT = live(tK1 ?? tD - 1);
    f.vReload =
      reloadTracker.stateAt(V.id, weapons[state(V.slot, vReloadT).weapon] || '', vReloadT).reloading ||
      reloadTracker.stateAt(V.id, weapons[vAtDeath.weapon] || '', tD - 1).reloading
        ? 1
        : 0;
    const kReloadT = tV1 ?? onset;
    f.kReload = reloadTracker.stateAt(K.id, weapons[state(K.slot, kReloadT).weapon] || '', kReloadT).reloading ? 1 : 0;
    // Caught without a gun: holding none when K opened fire, or holding none
    // when K appeared and never getting a shot off. A player who had a flash
    // out, switched and fired was not caught without a weapon.
    const noGunAtK1 = noGun(weaponAt(V.slot, live(tK1 ?? tD - 1)));
    const noGunAtSee = tV1 === null && noGun(weaponAt(V.slot, live(tSee ?? onset)));
    f.vNoGun = noGunAtK1 || noGunAtSee ? 1 : 0;

    // --- AWP: scoped from before V came on screen to the kill ---------------------
    if (kw === 'awp') {
      const from = tSeen !== null ? tSeen - 2 : tK1 !== null ? tK1 - Math.round(0.25 * rate) : null;
      if (from === null) f.kScoped = null;
      else {
        let scoped = true;
        for (let t = Math.max(walkStart, from); t <= tD - 1; t += STEP) {
          const st = state(K.slot, t);
          if ((st.flags & FLAG_SCOPED) === 0) {
            scoped = false;
            break;
          }
        }
        f.kScoped = scoped ? 1 : 0;
      }
    }

    // --- jiggles: K in and out of V's line of sight -----------------------------
    if (geo) {
      const runs = losRuns(walk);
      f.appear = runs.length;
      let spread = 0;
      for (const run of runs) {
        for (const row of run) {
          const d = Math.hypot(row.v.x - vAtDeath.x, row.v.y - vAtDeath.y);
          if (d > spread) spread = d;
        }
      }
      f.vSpread = spread;
    }

    // --- the duel model ------------------------------------------------------------
    if (model) {
      const ctxAt = (at) => {
        if (at === null) return null;
        const t = live(at);
        const snap = computeDuelSnapshot({
          meta,
          track,
          tick: t,
          network,
          mapCode,
          smokes: blockingSmokesAt(grenades, t, rate),
          visionTracker: null,
          reloadTracker
        });
        return duelContext(snap, V.slot, K.slot);
      };
      const tOpen = tSee ?? tSeen ?? tK1;
      const cOpen = ctxAt(tOpen);
      // Other enemies watching V that V had on screen too: a second fight V
      // knew about, pulling at the crosshair and the attention.
      const spotted = (c) => (c ? c.threatsOnA.filter((w) => Number.isFinite(w.selfOff) && w.selfOff <= VISION_HALF_FOV_DEG).length : 0);
      if (cOpen) {
        f.pSee = predictDuel(cOpen, model);
        const { a, b, offA, offB, dist } = cOpen.pair;
        const mine = threatTerms(a, b, offA, dist, model);
        const theirs = threatTerms(b, a, offB, dist, model);
        f.tWeapon = mine.weapon - theirs.weapon;
        f.tRange = mine.range - theirs.range;
        f.tCross = mine.crosshair - theirs.crosshair;
        f.tMove = mine.movement - theirs.movement;
        f.tHealth = mine.health - theirs.health;
        f.tFlash = mine.flash - theirs.flash;
        f.tReload = mine.reload - theirs.reload;
        f.tStance = mine.stance - theirs.stance;
        f.tCrowd = contextLogit(cOpen, model) - pairLogit(cOpen.pair, model);
      }
      const cV1 = tV1 !== null ? ctxAt(tV1) : null;
      if (cV1) {
        f.pV1 = predictDuel(cV1, model);
        f.kThreats = cV1.threatsOnB.length;
      }
      const cK1 = tK1 !== null ? ctxAt(tK1) : null;
      if (cK1) {
        f.pK1 = predictDuel(cK1, model);
        f.vThreats = cK1.threatsOnA.length;
        const toK = cK1.pair.offA;
        f.vCommitted = cK1.threatsOnA.some((w) => Number.isFinite(w.selfOff) && w.selfOff < toK) ? 1 : 0;
        f.vSpotted = Math.max(spotted(cOpen), spotted(cK1));
        if (f.kThreats === null) f.kThreats = cK1.threatsOnB.length;
      }
    }

    // --- trades ------------------------------------------------------------------
    const trade = kills
      .filter(
        (o) =>
          o.attacker === V.id &&
          o.victim &&
          o.tick < tD &&
          tD - o.tick <= TRADE_LOOK_SECONDS * rate &&
          teamOf(o.victim) === teamOf(K.id) &&
          o.victim !== K.id
      )
      .pop();
    if (trade) {
      const mate = byId.get(trade.victim);
      f.tradeMs = ms(tD - trade.tick, rate);
      if (mate) {
        const m = state(mate.slot, trade.tick - 1);
        const kk = state(K.slot, trade.tick);
        f.tradeDist = Math.hypot(m.x - kk.x, m.y - kk.y);
      }
    }
    const avenged = kills.find(
      (o) =>
        o.victim === K.id &&
        o.attacker &&
        o.tick > tD &&
        o.tick - tD <= TRADE_LOOK_SECONDS * rate &&
        teamOf(o.attacker) === teamOf(V.id)
    );
    if (avenged) f.deathTradedMs = ms(avenged.tick - tD, rate);

    return f;
  }

  /** Did the player hold a primary gun at any point in the last 20 s? */
  function carriedPrimary(slot, tD) {
    const from = Math.max(freezeEnd, tD - PRIMARY_LOOK_SECONDS * rate);
    for (let t = tD - 1; t >= from; t -= 16) {
      if (isPrimaryGun(weaponAt(slot, t))) return true;
    }
    return false;
  }

  /**
   * The last blindness before a death: how long ago it ended (0 = still blind),
   * how strong it got, and when it began.
   */
  function blindFacts(slot, tD) {
    const from = Math.max(track.firstTick, tD - STATUS_SECONDS * rate);
    let last = null;
    for (let t = tD - 1; t >= from; t -= STEP) {
      if (state(slot, t).flash > 0) {
        last = t;
        break;
      }
    }
    if (last === null) return { agoMs: null, peak: null, onset: null };
    let peak = 0;
    let onset = last;
    const floor = Math.max(track.firstTick, last - 8 * rate);
    for (let t = last; t >= floor; t -= STEP) {
      const fl = state(slot, t).flash;
      if (!(fl > 0)) break;
      if (fl > peak) peak = fl;
      onset = t;
    }
    return { agoMs: Math.max(0, ms(tD - 1 - last, rate)), peak, onset };
  }

  /** Who threw the flash that started at `onset`, relative to the killer. */
  function flashThrower(onset, K, V) {
    let best = null;
    for (const g of grenades) {
      if (g.type !== 'flashbang') continue;
      const det = Number(g.detonateTick);
      if (!Number.isFinite(det) || det > onset + 2 || det < onset - 16) continue;
      if (!best || Math.abs(det - onset) < Math.abs(best.detonateTick - onset)) best = g;
    }
    if (!best) return 0;
    if (best.player === K.id) return 1;
    if (teamOf(best.player) === teamOf(K.id)) return 2;
    if (teamOf(best.player) === teamOf(V.id)) return 3;
    return 0;
  }

  /** Fire and HE damage taken shortly before the death, for one side. */
  function utilityFacts(side, id, tD) {
    const from = tD - STATUS_SECONDS * rate;
    let burn = null;
    let heDmg = null;
    let heAt = null;
    for (const d of damage) {
      if (d.tick < from) continue;
      if (d.tick > tD) break;
      if (d.victim !== id) continue;
      const w = bareWeapon(d.weapon);
      if (FIRE_RE.test(w)) burn = d.tick;
      else if (w === 'hegrenade' && (heDmg === null || d.hp >= heDmg)) {
        heDmg = Math.min(100, d.hp);
        heAt = d.tick;
      }
    }
    return {
      [`${side}BurnMs`]: burn !== null ? ms(tD - burn, rate) : null,
      [`${side}HeDmg`]: heDmg,
      [`${side}HeMs`]: heAt !== null ? ms(tD - heAt, rate) : null
    };
  }
}

/**
 * Flat distance from a smoke's centre to the line between two players, or
 * null when the smoke is on another floor where the line passes it.
 */
function smokeLineGap(smoke, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 1e-9 ? ((smoke.x - a.x) * dx + (smoke.y - a.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  if (Number.isFinite(smoke.z) && Number.isFinite(a.z) && Number.isFinite(b.z)) {
    const z = a.z + t * (b.z - a.z);
    if (Math.abs(smoke.z - z) > SMOKE_FLOOR_UNITS) return null;
  }
  return Math.hypot(a.x + t * dx - smoke.x, a.y + t * dy - smoke.y);
}

/** Onset tick of the last run of `key` true in the walk, bridging short gaps. */
function lastRunOnset(walk, key) {
  let i = walk.length - 1;
  while (i >= 0 && walk[i][key] !== true) i--;
  if (i < 0) return null;
  let onset = walk[i].t;
  let gap = 0;
  for (let j = i - 1; j >= 0; j--) {
    if (walk[j][key] === true) {
      onset = walk[j].t;
      gap = 0;
    } else if (++gap > RUN_GAP_SAMPLES) break;
  }
  return onset;
}

/** Runs of clear line of sight between the pair, each at least APPEAR_MIN_SAMPLES long. */
function losRuns(walk) {
  const runs = [];
  let cur = [];
  let gap = 0;
  for (const row of walk) {
    if (row.los === true) {
      cur.push(row);
      gap = 0;
    } else if (cur.length && ++gap > RUN_GAP_SAMPLES) {
      if (cur.length >= APPEAR_MIN_SAMPLES) runs.push(cur);
      cur = [];
      gap = 0;
    }
  }
  if (cur.length >= APPEAR_MIN_SAMPLES) runs.push(cur);
  return runs;
}

function blankFacts() {
  return {
    kind: KIND.gun,
    flags: 0,
    geo: 0,
    dist: null,
    vGun: '',
    kGun: '',
    seeMs: null,
    seenMs: null,
    k1Ms: null,
    v1Ms: null,
    vSilentMs: null,
    vReactMs: null,
    kReactMs: null,
    offK1: null,
    offSee: null,
    minOff: null,
    offKV1: null,
    vShots: 0,
    vHits: 0,
    vInacc1: null,
    vInacc4: null,
    vInaccN: 0,
    vSpeed1: null,
    flick: 0,
    kInacc1: null,
    pSee: null,
    pV1: null,
    pK1: null,
    tWeapon: null,
    tRange: null,
    tCross: null,
    tMove: null,
    tHealth: null,
    tFlash: null,
    tReload: null,
    tStance: null,
    tCrowd: null,
    vHp0: null,
    kHp0: null,
    vBlindMs: null,
    vFlashPeak: null,
    kBlindMs: null,
    vBurnMs: null,
    vHeDmg: null,
    vHeMs: null,
    kBurnMs: null,
    kHeDmg: null,
    kHeMs: null,
    vReload: 0,
    kReload: 0,
    vNoGun: 0,
    kScoped: null,
    kShotsBefore: null,
    kSpeed: null,
    appear: null,
    vSpread: null,
    vThreats: null,
    kThreats: null,
    vCommitted: null,
    tradeMs: null,
    tradeDist: null,
    deathTradedMs: null,
    vArmor: 0,
    vPrimary: 0,
    flashBy: 0,
    smokeGap: null,
    kSilentMs: null,
    vSpotted: null
  };
}
