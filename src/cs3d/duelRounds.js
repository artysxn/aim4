// ---------------------------------------------------------------------------
// src/cs3d/duelRounds.js
// Duels V2: which real fights from the replay library become a duel, and how
// one is set up. Pure: it reads a round's meta and its tick buffer, and is
// handed a sight test for the map, so it runs under node in a test.
//
// A duel is one player killing 1, 2 or 3 opponents, each a clean gunfight:
//
//   full buy against full buy       the library search does this part
//   equal guns                      rifle against rifle, AWP against AWP: the
//                                   killer's gun and the victim's gun at the
//                                   moment of the kill are the same class
//   nothing but the two guns        no flash on either player (the tick's own
//                                   blind timer), no grenade or fire damage to
//                                   either, nobody else's bullets in either,
//                                   no burning molotov near them, and the kill
//                                   was neither a wallbang nor through smoke
//
// For a 1v2 or 1v3 the killer's kills come in quick succession, each within
// KILL_GAP seconds of the one before (a little longer for a triple, which a
// clean fight rarely gives), at any moment of any round (not only
// when the killer was the last one alive), and you play the killer against
// bots playing the victims. A 1v1 can be played from either side.
//
// Each bot answers at its pro's own pace in that fight (recordedReaction):
// as long from you coming into sight to its first shot as its pro took, at
// the angle its pro had to turn. A pro who died without firing takes the
// fight's other measured pace, and a fight with none to read (about a fifth
// of the 1v1s) the library's typical one (TYPICAL_PACE).
//
// The duel starts where the fight started: the last moment before the first
// kill at which the killer and the victims could not see each other, a beat
// earlier. Everyone stands where they stood then, holding what they held, and
// the smokes that were up near them are up again, at the same age.
//
// Positions and angles are Source: x, y on the ground, z up, degrees.
// ---------------------------------------------------------------------------

import { readRecord, FLAG_AIRBORNE } from '../replays/shared/tickFormat.js';

export const DUEL_SIZES = Object.freeze([1, 2, 3]);

/** Most seconds from one of the killer's kills to the next, by how many: a quick double or triple, not a hunt. */
export const KILL_GAP = Object.freeze({ 1: 0, 2: 3, 3: 4 });
/** A first shot this long after the other came into sight was not a reaction to them: they were holding. */
export const REACT_MAX = 1.2;
/**
 * The pace of a fight with none to read: the middle 1v1 of the Dust 2
 * library (2026-12-08, 905 paced bots: 250 ms from sight to the first shot
 * at 2.7 degrees off).
 */
export const TYPICAL_PACE = Object.freeze({ ttfs: 0.25, angle: 2.7 });
/** A shot may come this long after the other dropped out of sight and still be fired at them. */
const SHOT_SIGHT_SLACK = 0.25;
/** Seconds before the first kill the duel may start, at most. */
export const LEAD_MAX = 8;
/** Seconds before the first kill used when they could see each other all along. */
export const LEAD_OPEN = 3;
/** Seconds added before the moment they first could see each other. */
export const LEAD_PAD = 0.75;
/** Seconds after the round goes live before a duel may start. */
export const FREEZE_PAD = 1;
/** A smoke's whole life, seconds (shared/sim3d/smokeVolume.js SMOKE_SECONDS + its fade). */
export const SMOKE_LIFE = 19.4;
/** A smoke is part of a duel when it is this close to anyone in it... */
export const SMOKE_NEAR = 700;
/** ...or this close to the line between the killer and a victim. */
export const SMOKE_LINE = 350;
/** A fire this close to anyone in the fight while it burns makes it unclean. */
export const FIRE_NEAR = 550;
/** A molotov burns this long, seconds. */
export const FIRE_LIFE = 7.5;
/** Route samples, seconds apart. */
export const ROUTE_STEP = 0.125;

const EYE_STAND = 64.06;
const EYE_DUCK = 46.04;

const GUN_CLASS = Object.freeze({
  ak47: 'rifle',
  m4a1: 'rifle',
  m4a1_silencer: 'rifle',
  aug: 'rifle',
  sg556: 'rifle',
  famas: 'rifle',
  galilar: 'rifle',
  awp: 'awp',
  ssg08: 'scout',
  g3sg1: 'auto',
  scar20: 'auto'
});

const UTILITY = new Set([
  'hegrenade',
  'flashbang',
  'smokegrenade',
  'molotov',
  'incgrenade',
  'inferno',
  'decoy',
  'high_explosive_grenade',
  'incendiary_grenade',
  'smoke_grenade'
]);

export function bareGun(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/^weapon_/, '');
}

/** 'rifle' | 'awp' | 'scout' | 'auto', or '' for anything a duel is not fought with. */
export function gunClass(name) {
  return GUN_CLASS[bareGun(name)] || '';
}

/** Two guns are equal when they are the same class of gun. */
export function equalGuns(a, b) {
  const ca = gunClass(a);
  return Boolean(ca) && ca === gunClass(b);
}

function cleanKillShape(k) {
  return Boolean(gunClass(k.weapon)) && !k.attackerBlind && !k.throughSmoke && !k.penetrated;
}

function teamOf(meta, id) {
  return (meta.players || []).find((p) => p.id === id)?.team ?? null;
}

/**
 * The fights in a round that could be a duel of this size, from the meta
 * alone. The tick checks (`duelSetup`) come after.
 *
 * @param {object} meta  a library round meta
 * @param {number} size  1, 2 or 3 opponents
 * @returns {Array<{ killer: string, victims: string[], kills: object[], first: number, last: number }>}
 */
export function killGroups(meta, size) {
  const rate = meta?.tickRate || 64;
  const kills = (meta?.events?.kills || [])
    .filter((k) => k.attacker && k.victim && k.attacker !== k.victim)
    .slice()
    .sort((a, b) => a.tick - b.tick);
  const damage = meta?.events?.damage || [];
  const gap = (KILL_GAP[size] ?? KILL_GAP[3]) * rate;
  const lead = LEAD_MAX * rate;
  const byKiller = new Map();
  for (const k of kills) {
    if (!byKiller.has(k.attacker)) byKiller.set(k.attacker, []);
    byKiller.get(k.attacker).push(k);
  }
  const out = [];
  for (const [killer, list] of byKiller) {
    const side = teamOf(meta, killer);
    for (let i = 0; i + size <= list.length; i++) {
      const group = list.slice(i, i + size);
      const victims = group.map((k) => k.victim);
      if (new Set(victims).size !== size) continue;
      if (victims.some((v) => teamOf(meta, v) == null || teamOf(meta, v) === side)) continue;
      if (!group.every(cleanKillShape)) continue;
      // One kind of gun all the way through: an AWPer who switched to a pistol
      // for the third is not the fight being set up.
      if (!group.every((k) => gunClass(k.weapon) === gunClass(group[0].weapon))) continue;
      const first = group[0].tick;
      const last = group[group.length - 1].tick;
      if (group.some((k, j) => j > 0 && k.tick - group[j - 1].tick > gap)) continue;
      if (!onlyEachOther(damage, killer, victims, first - lead, last)) continue;
      out.push({ killer, victims, kills: group, first, last });
    }
  }
  return out;
}

/**
 * Inside the window, every hit on the killer came from a victim and every hit
 * on a victim came from the killer, all of them bullets.
 */
function onlyEachOther(damage, killer, victims, from, to) {
  const vs = new Set(victims);
  for (const d of damage) {
    if (d.tick < from || d.tick > to) continue;
    const onKiller = d.victim === killer;
    const onVictim = vs.has(d.victim);
    if (!onKiller && !onVictim) continue;
    // A pistol shot in a rifle fight is still a gunfight; grenades and fire
    // are not.
    const w = bareGun(d.weapon);
    if (UTILITY.has(w) || /grenade|inferno|molotov/.test(w)) return false;
    if (onKiller && !vs.has(d.attacker)) return false;
    if (onVictim && d.attacker !== killer) return false;
  }
  return true;
}

// ---- ticks ------------------------------------------------------------------

/**
 * Read access to one round's tick buffer by demo tick and player id.
 *
 * @param {object} meta
 * @param {{ header: object, view: DataView }} ticks  readHeader + the buffer
 */
export function tickTrack(meta, ticks) {
  const { header, view } = ticks;
  const slots = new Map((meta.players || []).map((p) => [p.id, p.slot]));
  const weapons = meta.weapons || [];
  const rowOf = (tick) =>
    Math.max(0, Math.min(header.tickCount - 1, Math.round((tick - header.firstTick) / Math.max(1, header.stride))));
  return {
    header,
    rate: meta.tickRate || header.tickRate || 64,
    first: header.firstTick,
    last: header.firstTick + (header.tickCount - 1) * Math.max(1, header.stride),
    step: Math.max(1, header.stride),
    /** A player's record at a tick, with `weaponName` and `eye`, or null. */
    at(tick, id) {
      const slot = slots.get(id);
      if (slot == null) return null;
      const r = readRecord(view, rowOf(tick), slot, {});
      r.weaponName = weapons[r.weapon] || '';
      r.airborne = (r.flags & FLAG_AIRBORNE) !== 0;
      r.eyeZ = r.z + EYE_STAND + (EYE_DUCK - EYE_STAND) * (r.duckAmount || 0);
      return r;
    }
  };
}

function eyeOf(r) {
  return { x: r.x, y: r.y, z: r.eyeZ };
}

/** A point up a player's body: 1 is the eyes, 0 the feet. */
function bodyAt(r, k) {
  return { x: r.x, y: r.y, z: r.z + (r.eyeZ - r.z) * k };
}

/**
 * Can either of two players see any of the other: eye to eye, and each one's
 * eyes to the other's chest and hips. Eye to eye alone calls two players
 * hidden when a head is behind a box and the rest of the body is not, and the
 * duel then starts with one of them already looking at the other.
 */
export function inSight(sight, a, b) {
  const ea = eyeOf(a);
  const eb = eyeOf(b);
  if (sight(ea, eb)) return true;
  for (const k of [0.78, 0.5]) {
    if (sight(ea, bodyAt(b, k)) || sight(eb, bodyAt(a, k))) return true;
  }
  return false;
}

/** Distance from point p to the segment a-b, on the ground plane. */
export function distToSegment2(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}

/**
 * The smokes standing at `tick` near the fight, with their age.
 *
 * @param {object} meta
 * @param {number} tick
 * @param {{x,y,z}} you            the killer's (your) position
 * @param {Array<{x,y,z}>} others  the victims'
 */
export function standingSmokes(meta, tick, you, others) {
  const rate = meta.tickRate || 64;
  const sideOf = (id) => {
    const t = teamOf(meta, id);
    if (t === 1) return meta.team1Side || '';
    if (t === 2) return meta.team2Side || '';
    return '';
  };
  const out = [];
  for (const g of meta.events?.grenades || []) {
    if (g.type !== 'smokegrenade' || !g.at || !(g.detonateTick <= tick)) continue;
    const age = (tick - g.detonateTick) / rate;
    if (age >= SMOKE_LIFE) continue;
    const at = { x: g.at.x, y: g.at.y, z: g.at.z };
    const near = [you, ...others].some((p) => Math.hypot(at.x - p.x, at.y - p.y) <= SMOKE_NEAR);
    const between = others.some((p) => distToSegment2(at, you, p) <= SMOKE_LINE);
    if (!near && !between) continue;
    out.push({ ...at, age, side: sideOf(g.player) });
  }
  return out;
}

/** Was a fire burning near any of these players while the fight was on? */
function fireNear(meta, track, ids, from, to) {
  const rate = track.rate;
  for (const g of meta.events?.grenades || []) {
    if (g.type !== 'molotov' && g.type !== 'incgrenade') continue;
    if (!g.at || g.detonateTick == null) continue;
    const burnTo = g.detonateTick + FIRE_LIFE * rate;
    if (burnTo < from || g.detonateTick > to) continue;
    const a = Math.max(from, g.detonateTick);
    const b = Math.min(to, burnTo);
    for (let t = a; t <= b; t += rate / 2) {
      for (const id of ids) {
        const r = track.at(t, id);
        if (r?.alive && Math.hypot(r.x - g.at.x, r.y - g.at.y) <= FIRE_NEAR) return true;
      }
    }
  }
  return false;
}

/** Nobody in the fight was blind for any tick of it. */
function nobodyBlind(track, ids, from, deathOf) {
  for (const id of ids) {
    const to = deathOf(id);
    for (let t = from; t <= to; t += track.step) {
      const r = track.at(t, id);
      if (r && r.alive && r.flash > 0) return false;
    }
  }
  return true;
}

/**
 * The tick the duel starts on: a beat before the last moment nobody in it
 * could see an opponent, inside LEAD_MAX of the first kill, and itself a
 * moment nobody could see an opponent. A fight that was in the open for the
 * whole lead has no such moment and is not a duel to be dropped into: null.
 *
 * @param {(a: {x,y,z}, b: {x,y,z}) => boolean} sight  point to point, true when clear
 */
export function duelStartTick(group, track, meta, sight) {
  const rate = track.rate;
  const earliest = Math.max(
    track.first,
    (meta.freezeEndTick ?? track.first) + FREEZE_PAD * rate,
    group.first - LEAD_MAX * rate
  );
  const latest = group.first - Math.round(0.4 * rate);
  if (latest <= earliest) return null;
  const step = Math.max(track.step, 2);
  /** Anyone in sight of an opponent at t; null when someone in it is not alive then. */
  const seenAt = (t) => {
    const k = track.at(t, group.killer);
    if (!k?.alive) return null;
    let seen = false;
    for (const v of group.victims) {
      const r = track.at(t, v);
      if (!r?.alive) return null;
      if (!seen && sight && inSight(sight, k, r)) seen = true;
    }
    return seen;
  };
  let hidden = null;
  for (let t = latest; t >= earliest; t -= step) {
    const seen = seenAt(t);
    if (seen == null) return null;
    if (!seen) {
      hidden = t;
      break;
    }
  }
  if (hidden == null) return null;
  // A place to start: out of everyone's sight, and nobody in the air (the
  // sim would drop them from where the jump was). A beat before the last
  // hidden moment if that will do, the nearest earlier one that will if not
  // (they can come into view and go out again inside that beat), and failing
  // that a later one, with less of a lead.
  const everyone = [group.killer, ...group.victims];
  const good = (t) => seenAt(t) === false && everyone.every((id) => !track.at(t, id)?.airborne);
  const want = Math.max(earliest, Math.round(hidden - LEAD_PAD * rate));
  for (let t = want; t >= earliest; t -= step) if (good(t)) return Math.round(t);
  for (let t = want + step; t <= hidden; t += step) if (good(t)) return Math.round(t);
  return null;
}

/**
 * One player's movement from `from` to `to`, sampled for the bot to replay:
 * position, the view they held, crouched or not, walking or not, airborne.
 */
export function routeOf(track, id, from, to) {
  const rate = track.rate;
  const step = Math.max(track.step, Math.round(ROUTE_STEP * rate));
  const out = [];
  let prev = null;
  for (let t = from; t <= to; t += step) {
    const r = track.at(t, id);
    if (!r || !r.alive) break;
    const speed = prev ? Math.hypot(r.x - prev.x, r.y - prev.y) / ((t - prev.t) / rate) : 0;
    out.push({
      t: (t - from) / rate,
      x: r.x,
      y: r.y,
      z: r.z,
      yaw: r.yaw,
      pitch: r.pitch,
      duck: r.duckAmount > 0.5,
      air: r.airborne,
      walk: speed > 20 && speed < 150
    });
    prev = { x: r.x, y: r.y, t };
  }
  return out;
}

/** A path back the other way, thinned to points a stride apart. */
function backtrack(track, id, from, to, spacing = 48) {
  const pts = [];
  for (let t = to; t >= from; t -= track.step) {
    const r = track.at(t, id);
    if (!r || !r.alive) continue;
    const last = pts[pts.length - 1];
    if (last && Math.hypot(r.x - last.x, r.y - last.y) < spacing) continue;
    pts.push({ x: r.x, y: r.y, z: r.z, duck: r.duckAmount > 0.5 });
  }
  return pts;
}

/**
 * How fast one player answered another in the recorded fight: from the moment
 * the other came into sight (the last time before the shot) to their first
 * shot at them, and how far their crosshair was off the other then, degrees.
 * Null when they never fired at them in the window, or took so long it was
 * not a reaction.
 *
 * @param {object} meta
 * @param {object} track   tickTrack
 * @param {(a, b) => boolean} sight
 * @param {string} id      who answered
 * @param {string} other   who they answered
 * @param {number} from    a tick neither could see the other (the duel's start)
 * @param {number} to      the end of their fight
 * @returns {{ ttfs: number, angle: number } | null}
 */
export function recordedReaction(meta, track, sight, id, other, from, to) {
  if (!sight) return null;
  const rate = track.rate;
  const shots = (meta.events?.shots || [])
    .filter((s) => s.player === id && s.tick > from && s.tick <= to && gunClass(s.weapon))
    .sort((a, b) => a.tick - b.tick);
  const seen = (t) => {
    const a = track.at(t, id);
    const b = track.at(t, other);
    return Boolean(a?.alive && b?.alive && inSight(sight, a, b));
  };
  for (const s of shots) {
    // In sight at the shot or just before it; a shot at nothing in sight
    // (a spray into a corner, a pre-fire) times nothing.
    const slack = s.tick - SHOT_SIGHT_SLACK * rate;
    let t = s.tick;
    while (t >= slack && !seen(t)) t -= track.step;
    if (t < slack) continue;
    // Back to the moment that sight began. The start is a moment nobody
    // could see anyone, so this stops there at the latest.
    while (t - track.step > from && seen(t - track.step)) t -= track.step;
    const ttfs = (s.tick - t) / rate;
    if (ttfs > REACT_MAX) return null;
    const me = track.at(t, id);
    const them = track.at(t, other);
    const dx = them.x - me.x;
    const dy = them.y - me.y;
    // Between the head and the chest.
    const dz = them.eyeZ - 8 - me.eyeZ;
    const yaw = (Math.atan2(dy, dx) * 180) / Math.PI;
    const pitch = (-Math.atan2(dz, Math.hypot(dx, dy)) * 180) / Math.PI;
    const dyaw = ((((yaw - me.yaw + 180) % 360) + 360) % 360) - 180;
    return { ttfs, angle: Math.hypot(dyaw, pitch - me.pitch) };
  }
  return null;
}

/** The mean of some paces, or null. */
function meanPace(list) {
  const got = list.filter(Boolean);
  if (!got.length) return null;
  return {
    ttfs: got.reduce((n, p) => n + p.ttfs, 0) / got.length,
    angle: got.reduce((n, p) => n + p.angle, 0) / got.length
  };
}

/**
 * Everyone's pace in the recorded fight: each victim's answer to the killer,
 * and the killer's to each victim (from the kill before, or the start), as
 * the mean of them.
 */
function fightPaces(group, meta, track, sight, start, deathOf) {
  const out = new Map();
  if (!sight) return out;
  for (const v of group.victims) {
    out.set(v, recordedReaction(meta, track, sight, v, group.killer, start, deathOf(v)));
  }
  const mine = group.victims.map((v, i) =>
    recordedReaction(meta, track, sight, group.killer, v, i ? deathOf(group.victims[i - 1]) : start, deathOf(v))
  );
  out.set(group.killer, meanPace(mine));
  return out;
}

function nameOf(meta, id) {
  return (meta.players || []).find((p) => p.id === id)?.name || id;
}

function sideOfPlayer(meta, id, rec) {
  if (rec?.side === 'T' || rec?.side === 'CT') return rec.side;
  const t = teamOf(meta, id);
  return t === 1 ? meta.team1Side : t === 2 ? meta.team2Side : 'T';
}

function seat(meta, track, id, tick, weapon) {
  const r = track.at(tick, id);
  return {
    id,
    name: nameOf(meta, id),
    side: sideOfPlayer(meta, id, r),
    x: r.x,
    y: r.y,
    z: r.z,
    yaw: r.yaw,
    pitch: r.pitch,
    duck: r.duckAmount || 0,
    weapon
  };
}

/**
 * Check a kill group against its ticks and set the duel up.
 *
 * @param {object} group   from killGroups
 * @param {object} o
 * @param {object} o.meta
 * @param {object} o.track  tickTrack(meta, ticks)
 * @param {(a, b) => boolean} [o.sight]
 * @param {boolean} [o.swap]  1v1 only: you play the victim and the bot the killer
 * @param {string} [o.file]
 * @returns {object|null} the setup, or null when the ticks say it was not clean
 */
export function duelSetup(group, { meta, track, sight = null, swap = false, file = '' }) {
  const rate = track.rate;
  const deathOf = (id) => {
    const k = group.kills.find((x) => x.victim === id);
    return k ? k.tick - track.step : group.last;
  };
  // Equal guns, as they were held when it was decided.
  for (const k of group.kills) {
    const v = track.at(k.tick - track.step, k.victim);
    if (!v || !equalGuns(k.weapon, v.weaponName)) return null;
  }
  const start = duelStartTick(group, track, meta, sight);
  if (start == null) return null;
  const everyone = [group.killer, ...group.victims];
  if (!nobodyBlind(track, everyone, start, deathOf)) return null;
  if (fireNear(meta, track, everyone, start, group.last)) return null;

  const killerGun = bareGun(group.kills[0].weapon);
  const victimGun = (id) => bareGun(track.at(deathOf(id), id)?.weaponName || killerGun);
  const killerSeat = seat(meta, track, group.killer, start, killerGun);
  const victimSeats = group.victims.map((id) => seat(meta, track, id, start, victimGun(id)));
  const smokes = standingSmokes(meta, start, killerSeat, victimSeats);

  const youAreKiller = !(swap && group.victims.length === 1);
  const you = youAreKiller ? killerSeat : victimSeats[0];
  const botSeats = youAreKiller ? victimSeats : [killerSeat];
  const paces = fightPaces(group, meta, track, sight, start, deathOf);
  const fightPace = meanPace([...paces.values()]);
  const bots = botSeats.map((s) => {
    const killedAt = youAreKiller ? deathOf(s.id) : group.first;
    // Their own movement up to the fight, then the way you came, backwards:
    // a walkable line from their spot to yours.
    const route = routeOf(track, s.id, start, killedAt);
    const push = youAreKiller
      ? backtrack(track, group.killer, start, group.kills.find((k) => k.victim === s.id)?.tick ?? group.last)
      : backtrack(track, group.victims[0], start, group.first);
    // Its pro's own pace, or, for one who never got a shot off, the fight's,
    // or the library's typical one.
    const own = paces.get(s.id) || null;
    const pace = own
      ? { ...own, own: true }
      : fightPace
        ? { ...fightPace, own: false }
        : { ...TYPICAL_PACE, own: false, typical: true };
    return { ...s, route, push, pace };
  });

  return {
    id: `${file || meta.id}:${group.killer}:${group.first}${youAreKiller ? '' : ':swap'}`,
    file,
    map: meta.map,
    round: meta.round,
    teams: [meta.team1?.name || '', meta.team2?.name || ''],
    size: group.victims.length,
    startTick: start,
    seconds: (group.last - start) / rate,
    you,
    bots,
    smokes,
    killer: nameOf(meta, group.killer),
    victims: group.victims.map((id) => nameOf(meta, id))
  };
}

/** "Vitality vs MOUZ, round 14". */
export function duelLabel(setup) {
  const [a, b] = setup.teams || [];
  const teams = a && b ? `${a} vs ${b}` : a || b || '';
  return [teams, setup.round != null ? `round ${setup.round}` : ''].filter(Boolean).join(', ');
}
