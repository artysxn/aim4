// ---------------------------------------------------------------------------
// replays/shared/killMatrix.js
// The kill and death matrix: every classified kill placed on two axes, and the
// Kill rating and Death rating built from them.
//
// Axis 1, value. A death is GOOD when it was necessary: the player died and a
// teammate refragged the killer (an entry that got traded), UNLESS the player
// could have won the fight and threw it (Choke, Mechanical error). Teamkills,
// suicides and the bomb are never good. Everything else is a BAD death.
// A kill is read from the same event: it is BAD when the victim's death was a
// good one (the killer got refragged, so the other team got the trade it played
// for), and GOOD otherwise. A victim who choked makes the kill good even when
// it was traded: the victim threw the fight. A teamkill is always a bad kill.
//
// Axis 2, cause: what decided the fight, mechanical / gamesense / luck. Each
// death reason has one cause per side. A death is the victim's BAD side of
// it, a kill the killer's GOOD side, except a teamkill (bad for the teamkiller).
// The two sides need not share a cause: a victim who whiffed made a mechanical
// mistake, and the killer who survived it got lucky.
//
// Stored per kill as one small integer (`row.kr[i]`, aligned with `row.kt[i]`):
// primary reason index, overlay bits and mechanical kind. Axes and ratings are
// derived from that code at read time, so changing a weight below is a deploy,
// not a rescan. The facts the code was classified from live in a sidecar file
// (statsIndex), so changing a RULE is a re-classify, not a tick walk.
//
// DOM-free.
// ---------------------------------------------------------------------------

import {
  DEATH_REASONS,
  MECH_KINDS,
  OVERLAY_DEATH_TRADED,
  OVERLAY_TRADED,
  REASON_INDEX
} from './killReasons.js';

export const CAUSES = Object.freeze(['mechanical', 'gamesense', 'luck']);
export const CAUSE_LABELS = Object.freeze({ mechanical: 'Mechanical', gamesense: 'Gamesense', luck: 'Luck' });

/**
 * Per death reason: what decided it, from the victim's side and the killer's.
 * `null`: no cause can be named (Unclear), or there is no killer (Suicide).
 */
export const REASON_CAUSES = Object.freeze({
  teamkill: { death: 'luck', kill: 'gamesense' },
  suicide: { death: 'gamesense', kill: null },
  bomb: { death: 'gamesense', kill: 'gamesense' },
  spam: { death: 'luck', kill: 'luck' },
  blind: { death: 'gamesense', kill: 'gamesense' },
  noweapon: { death: 'gamesense', kill: 'gamesense' },
  reload: { death: 'gamesense', kill: 'gamesense' },
  awphold: { death: 'gamesense', kill: 'gamesense' },
  crossfire: { death: 'gamesense', kill: 'gamesense' },
  surprise: { death: 'gamesense', kill: 'gamesense' },
  utility: { death: 'gamesense', kill: 'gamesense' },
  inaccurate: { death: 'mechanical', kill: 'luck' },
  choke: { death: 'mechanical', kill: 'luck' },
  focus: { death: 'mechanical', kill: 'mechanical' },
  mechanical: { death: 'mechanical', kill: 'luck' },
  damaged: { death: 'gamesense', kill: 'gamesense' },
  gun: { death: 'luck', kill: 'luck' },
  range: { death: 'gamesense', kill: 'gamesense' },
  clean: { death: 'mechanical', kill: 'mechanical' },
  unclear: { death: null, kill: null }
});

/** Reasons where the victim had the fight and threw it: never a good death. */
const THREW_IT = new Set(['choke', 'mechanical']);
/** No enemy, or no fight: never a good death. */
const NEVER_GOOD = new Set(['teamkill', 'suicide', 'bomb', ...THREW_IT]);

/**
 * What one kill or death is worth to the ratings, 0 to 1. Weights, not
 * measurements: the ratings are averages of these over a player's kills and
 * deaths, times 100.
 *
 * Kills: earned by aim or by a read is full value, a gift (luck) less, and a
 * kill that got the killer refragged half of either.
 * Deaths: a necessary death is fine. Of the rest, bad luck costs least, losing
 * the aim side of a fight more, and a positioning or timing mistake most.
 */
export const RATING_WEIGHTS = Object.freeze({
  kill: { mechanical: 1, gamesense: 1, luck: 0.4, unknown: 0.7, badFactor: 0.5 },
  death: { good: 1, luck: 0.8, mechanical: 0.4, gamesense: 0.1, unknown: 0.5 }
});

// --- the stored code ---------------------------------------------------------

/** One kill's classification as a small integer: reason | overlays << 5 | mech << 7. */
export function encodeKillCode(c) {
  const primary = c.primaryIndex & 31;
  const overlays = (c.overlays || 0) & 3;
  const mech = Math.max(0, MECH_KINDS.indexOf(c.mech || '')) & 7;
  return primary | (overlays << 5) | (mech << 7);
}

/** @returns {{ reason: string, reasonIndex: number, traded: boolean, deathTraded: boolean, mech: string }|null} */
export function decodeKillCode(code) {
  if (!Number.isInteger(code) || code < 0) return null;
  const reasonIndex = code & 31;
  const r = DEATH_REASONS[reasonIndex];
  if (!r) return null;
  const overlays = (code >> 5) & 3;
  return {
    reason: r.id,
    reasonIndex,
    traded: (overlays & OVERLAY_TRADED) !== 0,
    deathTraded: (overlays & OVERLAY_DEATH_TRADED) !== 0,
    mech: MECH_KINDS[(code >> 7) & 7] || ''
  };
}

// --- the two axes -----------------------------------------------------------

/**
 * The death side of a kill.
 * @returns {{ reason: string, value: 'good'|'bad', cause: string|null, sign: 'bad' }|null}
 */
export function deathAxes(code) {
  const d = decodeKillCode(code);
  if (!d) return null;
  const good = d.deathTraded && !NEVER_GOOD.has(d.reason);
  return { reason: d.reason, value: good ? 'good' : 'bad', cause: REASON_CAUSES[d.reason]?.death ?? null, sign: 'bad' };
}

/**
 * The kill side of a kill. Null for a suicide or the bomb: nobody killed.
 * @returns {{ reason: string, value: 'good'|'bad', cause: string|null, sign: 'good'|'bad', traded: boolean }|null}
 */
export function killAxes(code) {
  const d = decodeKillCode(code);
  if (!d || d.reason === 'suicide') return null;
  const death = deathAxes(code);
  const teamkill = d.reason === 'teamkill';
  const value = teamkill || death.value === 'good' ? 'bad' : 'good';
  return {
    reason: d.reason,
    value,
    cause: REASON_CAUSES[d.reason]?.kill ?? null,
    sign: teamkill ? 'bad' : 'good',
    traded: d.traded
  };
}

/** A death's worth to the Death rating, 0 to 1. */
export function deathScore(code) {
  const a = deathAxes(code);
  if (!a) return null;
  const W = RATING_WEIGHTS.death;
  if (a.reason === 'suicide') return 0;
  if (a.value === 'good') return W.good;
  return a.cause ? W[a.cause] : W.unknown;
}

/** A kill's worth to the Kill rating, 0 to 1. Null for teamkills: not a kill. */
export function killScore(code) {
  const a = killAxes(code);
  if (!a || a.reason === 'teamkill') return null;
  const W = RATING_WEIGHTS.kill;
  const base = a.cause ? W[a.cause] : W.unknown;
  return a.value === 'good' ? base : base * W.badFactor;
}

/**
 * Scores are summed in twentieths, as whole numbers. Every weight above is a
 * multiple of 0.05, so nothing is lost, and integer sums come out identical
 * whichever order or path adds them: the raw aggregate and the hot store's
 * packed seats must agree to the last digit.
 */
export const QUALITY_UNITS = 20;
const units = (score) => Math.round(score * QUALITY_UNITS);

/** Summed units / count -> a 0-100 rating, or null with nothing to rate. */
export function qualityRating(sumUnits, n) {
  return n > 0 ? Math.round((1000 * sumUnits) / QUALITY_UNITS / n) / 10 : null;
}

// --- reading rows ---------------------------------------------------------------

/**
 * Each classified kill of a stats row: attacker id, victim id, code. Rows from
 * before the kill reasons existed (no `kr`) yield nothing.
 *
 * @param {{ kt?: Array<{a: string, v: string, t: number}>, kr?: Array<number|null> }} row
 * @param {(k: { i: number, a: string, v: string, t: number, code: number }) => void} fn
 */
export function eachClassifiedKill(row, fn) {
  const kt = row?.kt;
  const kr = row?.kr;
  if (!Array.isArray(kt) || !Array.isArray(kr)) return;
  const n = Math.min(kt.length, kr.length);
  for (let i = 0; i < n; i++) {
    const code = kr[i];
    if (!Number.isInteger(code) || code < 0) continue;
    const k = kt[i];
    fn({ i, a: k?.a || '', v: k?.v || '', t: k?.t ?? 0, code });
  }
}

/**
 * Add one row's kill and death quality for player `id` into `s.kqSum`,
 * `s.kqN`, `s.dqSum`, `s.dqN` (sums in QUALITY_UNITS). What statsMath and the
 * hot store both accumulate, here so the two can never disagree.
 */
export function addPlayerRowQuality(row, id, s) {
  eachClassifiedKill(row, ({ a, v, code }) => {
    if (a === id && v !== id) {
      const k = killScore(code);
      if (k !== null) {
        s.kqSum += units(k);
        s.kqN += 1;
      }
    }
    if (v === id) {
      const d = deathScore(code);
      if (d !== null) {
        s.dqSum += units(d);
        s.dqN += 1;
      }
    }
  });
  return s;
}

/** One player's sums over rows. */
export function qualitySums(rows, id) {
  const s = { kqSum: 0, kqN: 0, dqSum: 0, dqN: 0 };
  for (const row of rows || []) addPlayerRowQuality(row, id, s);
  return s;
}

/** Reason ids in priority order, for charts. */
export const REASON_IDS = Object.freeze(DEATH_REASONS.map((r) => r.id));

// --- types: what share of a player's kills and deaths each reason was ---------

/** How many kill or death types there are: one per reason. */
export const TYPE_COUNT = DEATH_REASONS.length;
/**
 * Typed kills one player keeps per round: five enemies and a teamkill. The
 * Database's two paths (statsMath and the hot store) both stop here, so a
 * round with more can never make them disagree.
 */
export const TYPE_KILL_SLOTS = 6;

/**
 * One player's typed kills and death in one row, as reason indexes
 * (DEATH_REASONS order). The same split as the KD Matrix: a death is the
 * victim's, a kill the killer's (teamkills included), a suicide only a death.
 *
 * @returns {{ kills: number[], death: number }}  death -1 when none was typed
 */
export function rowTypeIndexes(row, id) {
  const kills = [];
  let death = -1;
  eachClassifiedKill(row, ({ a, v, code }) => {
    if (v === id) {
      if (death < 0 && deathAxes(code)) death = decodeKillCode(code).reasonIndex;
    } else if (a === id && kills.length < TYPE_KILL_SLOTS && killAxes(code)) {
      kills.push(decodeKillCode(code).reasonIndex);
    }
  });
  return { kills, death };
}

/**
 * The same typed kills and death as rowTypeIndexes, each with when it landed
 * (`kt[i].t`, seconds after freeze end). The Database opens a type share's
 * kills or deaths from these, so the moments it plays are the ones it counted.
 *
 * @returns {{ kills: Array<{ reason: number, t: number }>, death: { reason: number, t: number } | null }}
 */
export function rowTypeMoments(row, id) {
  const kills = [];
  let death = null;
  eachClassifiedKill(row, ({ a, v, t, code }) => {
    if (v === id) {
      if (!death && deathAxes(code)) death = { reason: decodeKillCode(code).reasonIndex, t };
    } else if (a === id && kills.length < TYPE_KILL_SLOTS && killAxes(code)) {
      kills.push({ reason: decodeKillCode(code).reasonIndex, t });
    }
  });
  return { kills, death };
}

/** Add one row's typed kills and death for player `id` into count arrays (TYPE_COUNT long). */
export function addPlayerRowTypes(row, id, kTypes, dTypes) {
  const { kills, death } = rowTypeIndexes(row, id);
  for (const i of kills) kTypes[i] += 1;
  if (death >= 0) dTypes[death] += 1;
}

/** Each type's share of the counts, in percent, or null with nothing typed. */
export function typeShares(counts) {
  let total = 0;
  for (const n of counts || []) total += n;
  return { total, share: (i) => (total > 0 ? ((counts[i] || 0) / total) * 100 : null) };
}
export { REASON_INDEX };
