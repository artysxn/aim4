// ---------------------------------------------------------------------------
// replays/shared/killCuts.js
// One player's kills or deaths (or both: every duel they won or lost), turned
// into the parts of each round worth watching: from a few seconds before the
// first kill of a run to a few after its last. The viewer plays only those
// parts and skips everything between.
//
// Ticks throughout. A cut is { start, end, ticks } with start/end clamped to
// the round, and `ticks` the kills (or deaths) it covers.
//
// A list of moments can narrow a round to some of those kills: the KD Matrix
// plays one category (say, every death to a crossfire), named by when each
// kill landed in tenths of a second after freeze end, the way the stats rows
// store it (`row.kt[i].t`).
// ---------------------------------------------------------------------------

import { timingFor } from '../viewer/roundClock.js';

/** Seconds kept before the first kill of a run. */
export const CUT_BEFORE = 4;
/** Seconds kept after the last kill of a run. */
export const CUT_AFTER = 3;
/** Two cuts closer than this play as one: a skip that short only jolts. */
export const CUT_JOIN = 1;

/** What the skull plays: the player's kills, their deaths, or every duel (both). */
export const CUT_KINDS = Object.freeze(['kills', 'deaths', 'duels']);

/** A kind from a button or a link, kills when it is not one. */
export function cutKind(value) {
  return CUT_KINDS.includes(value) ? value : 'kills';
}

/**
 * The ids this player has in one round's roster. The short id is stable for a
 * player within a match; steamId backs it up across rosters, and the name is
 * the last resort for a roster that has neither.
 *
 * @param {Array<{ id?: string, steamId?: string, name?: string }>} players
 * @param {{ id?: string, steamId?: string, name?: string }} who
 * @returns {Set<string>}
 */
export function playerIdsIn(players, who) {
  const ids = new Set();
  const list = Array.isArray(players) ? players : [];
  const id = String(who?.id || '');
  const steamId = String(who?.steamId || '');
  for (const p of list) {
    if (!p?.id) continue;
    if ((id && p.id === id) || (steamId && p.steamId && String(p.steamId) === steamId)) ids.add(p.id);
  }
  if (!ids.size && who?.name) {
    for (const p of list) if (p?.id && p.name === who.name) ids.add(p.id);
  }
  // A kill can name an id the roster lost track of (a reconnect).
  if (!ids.size && id) ids.add(id);
  return ids;
}

/**
 * When a kill landed, in whole tenths of a second after freeze end: the stats
 * rows' `kt[i].t` times ten, computed the same way so the two can be matched.
 */
export function killTenthsAt(meta, tick) {
  const t = timingFor(meta || {});
  return Math.round(((tick - t.freezeEndTick) / (t.tickRate || 64)) * 10);
}

/**
 * The ticks of this player's kills (enemies only: no teamkills, no suicides),
 * deaths (any cause), or both ('duels') in one round, in order.
 *
 * With `at`, only the kills that landed at one of those moments (tenths of a
 * second after freeze end), teamkills included: the list was picked from the
 * classified kills, which count a teamkill as a bad kill.
 *
 * @param {{ players?: object[], events?: { kills?: object[] } }} meta
 * @param {{ id?: string, steamId?: string, name?: string }} who
 * @param {'kills'|'deaths'|'duels'} kind
 * @param {number[]|null} [at]
 * @returns {number[]}
 */
export function cutTicks(meta, who, kind, at = null) {
  if (kind === 'duels') {
    const both = new Set([...cutTicks(meta, who, 'kills', at), ...cutTicks(meta, who, 'deaths', at)]);
    return [...both].sort((a, b) => a - b);
  }
  const kills = meta?.events?.kills;
  if (!Array.isArray(kills) || !kills.length) return [];
  const players = Array.isArray(meta.players) ? meta.players : [];
  const ids = playerIdsIn(players, who);
  const teamOf = new Map(players.filter((p) => p?.id).map((p) => [p.id, p.team]));
  const only = Array.isArray(at) ? new Set(at.map((n) => Math.round(Number(n)))) : null;
  const wanted = (tick) => !only || only.has(killTenthsAt(meta, tick));
  const out = [];
  for (const k of kills) {
    const tick = Number(k?.tick);
    if (!Number.isFinite(tick)) continue;
    if (kind === 'deaths') {
      if (ids.has(k.victim) && wanted(tick)) out.push(tick);
      continue;
    }
    if (!ids.has(k.attacker) || ids.has(k.victim)) continue;
    const ta = teamOf.get(k.attacker);
    if (!only && ta != null && ta === teamOf.get(k.victim)) continue;
    if (wanted(tick)) out.push(tick);
  }
  return out.sort((a, b) => a - b);
}

/**
 * The parts of one round to play for this player's kills, deaths or both.
 *
 * @param {object} meta  the round's meta (players, events.kills, timing)
 * @param {{ id?: string, steamId?: string, name?: string }} who
 * @param {'kills'|'deaths'|'duels'} kind
 * @param {{ tickRate?: number, startTick?: number, officialEndTick?: number }} [timing]
 *   the bounds the viewer plays the round with; the meta's own when left out
 * @param {number[]|null} [at]  only these moments (see cutTicks)
 * @returns {Array<{ start: number, end: number, ticks: number[] }>}
 */
export function roundCuts(meta, who, kind, timing = null, at = null) {
  const ticks = cutTicks(meta, who, kind, at);
  if (!ticks.length) return [];
  const t = timing || meta || {};
  const rate = Number(t.tickRate) || Number(meta?.tickRate) || 64;
  const lo = Number.isFinite(Number(t.startTick)) ? Number(t.startTick) : -Infinity;
  const hi = Number.isFinite(Number(t.officialEndTick)) ? Number(t.officialEndTick) : Infinity;
  const cuts = [];
  for (const tick of ticks) {
    const start = Math.max(lo, tick - CUT_BEFORE * rate);
    const end = Math.min(hi, tick + CUT_AFTER * rate);
    const last = cuts[cuts.length - 1];
    if (last && start <= last.end + CUT_JOIN * rate) {
      last.end = Math.max(last.end, end);
      last.ticks.push(tick);
    } else {
      cuts.push({ start, end, ticks: [tick] });
    }
  }
  return cuts;
}

/**
 * Where the playhead goes next under the cuts.
 *
 * Inside a cut it stays (`{ inside: true }`). Before a cut of its round it goes
 * to that cut's start; past the last one, to the first cut of the next round
 * that has one. Null when no cut is left after this point.
 *
 * @param {Array<Array<{ start: number, end: number }>|null|undefined>} byIndex
 *   cuts per round, in play order
 * @param {number} index  round the playhead is in (-1: before the first)
 * @param {number} tick   the playhead's tick in that round
 * @returns {{ inside: true } | { index: number, tick: number } | null}
 */
export function nextCut(byIndex, index, tick) {
  const here = index >= 0 ? byIndex[index] : null;
  if (here?.length) {
    for (const c of here) {
      if (tick < c.start) return { index, tick: c.start };
      if (tick <= c.end) return { inside: true };
    }
  }
  for (let i = Math.max(0, index + 1); i < byIndex.length; i++) {
    const c = byIndex[i]?.[0];
    if (c) return { index: i, tick: c.start };
  }
  return null;
}

/**
 * Which of round `index`'s cuts the tick is inside, or -1. With the round, it
 * names one moment, so the viewer can do something once as a moment starts.
 */
export function cutIndexAt(byIndex, index, tick) {
  const here = index >= 0 ? byIndex[index] : null;
  if (!here?.length) return -1;
  for (let i = 0; i < here.length; i++) {
    if (tick >= here[i].start && tick <= here[i].end) return i;
  }
  return -1;
}

/** The player's slot in a round's roster, or -1. */
export function playerSlotIn(players, who) {
  const ids = playerIdsIn(players, who);
  const p = (Array.isArray(players) ? players : []).find((q) => q?.id && ids.has(q.id));
  return p && Number.isInteger(p.slot) ? p.slot : -1;
}

/** The round index with cuts nearest `from` in direction `dir` (+1 / -1), or -1. */
export function stepCutRound(byIndex, from, dir) {
  for (let i = from + dir; i >= 0 && i < byIndex.length; i += dir) {
    if (byIndex[i]?.length) return i;
  }
  return -1;
}

/** How many kills (or deaths) the cuts cover, and in how many rounds. */
export function cutTotals(byIndex) {
  let count = 0;
  let rounds = 0;
  for (const list of byIndex) {
    if (!list?.length) continue;
    rounds++;
    for (const c of list) count += c.ticks.length;
  }
  return { count, rounds };
}

// --- a list of moments as a viewer link ---------------------------------------

/**
 * `/demos?rounds=...&cut=...&at=...` for some of one player's kills or deaths
 * across many rounds: the rounds in play order, and per round the moments
 * (tenths after freeze end) to play. Rounds are joined by `.`, moments in a
 * round by `_`, both characters a query string leaves alone.
 *
 * @param {{ who: { id: string, name?: string }, kind: 'kills'|'deaths',
 *   moments: Array<{ file: string, t: number }> }} o  `t` in seconds, as `kt[i].t`
 */
export function cutsListHref({ who, kind, moments }) {
  const byFile = new Map();
  for (const m of moments || []) {
    const file = String(m?.file || '').trim();
    const t = Number(m?.t);
    if (!file || !Number.isFinite(t)) continue;
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(Math.round(t * 10));
  }
  if (!byFile.size || !who?.id) return '';
  const q = new URLSearchParams();
  q.set('rounds', [...byFile.keys()].join(','));
  q.set('cut', `${cutKind(kind)}.${who.id}`);
  q.set('at', [...byFile.values()].map((list) => list.join('_')).join('.'));
  if (who.name) q.set('name', who.name);
  return `/demos?${q}`;
}

/**
 * The cuts a `/demos?rounds=` link asks for, or null: who, which kind, and
 * the moments per round file.
 *
 * @param {{ cut?: string, at?: string, name?: string }} params
 * @param {string[]} files  the link's rounds, in its order
 */
export function readCutsList(params, files) {
  const m = /^(kills|deaths|duels)\.(.+)$/.exec(String(params?.cut || ''));
  if (!m) return null;
  const parts = String(params.at || '').split('.');
  const at = {};
  (files || []).forEach((file, i) => {
    at[file] = (parts[i] || '')
      .split('_')
      .filter(Boolean)
      .map(Number)
      .filter(Number.isFinite);
  });
  return { who: { id: m[2], name: String(params.name || '') }, kind: m[1], at: params.at ? at : null };
}
