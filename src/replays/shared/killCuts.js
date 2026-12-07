// ---------------------------------------------------------------------------
// replays/shared/killCuts.js
// One player's kills or deaths, turned into the parts of each round worth
// watching: from a few seconds before the first kill of a run to a few after
// its last. The viewer plays only those parts and skips everything between.
//
// Ticks throughout. A cut is { start, end, ticks } with start/end clamped to
// the round, and `ticks` the kills (or deaths) it covers.
// ---------------------------------------------------------------------------

/** Seconds kept before the first kill of a run. */
export const CUT_BEFORE = 4;
/** Seconds kept after the last kill of a run. */
export const CUT_AFTER = 3;
/** Two cuts closer than this play as one: a skip that short only jolts. */
export const CUT_JOIN = 1;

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
 * The ticks of this player's kills (enemies only: no teamkills, no suicides)
 * or deaths (any cause) in one round, in order.
 *
 * @param {{ players?: object[], events?: { kills?: object[] } }} meta
 * @param {{ id?: string, steamId?: string, name?: string }} who
 * @param {'kills'|'deaths'} kind
 * @returns {number[]}
 */
export function cutTicks(meta, who, kind) {
  const kills = meta?.events?.kills;
  if (!Array.isArray(kills) || !kills.length) return [];
  const players = Array.isArray(meta.players) ? meta.players : [];
  const ids = playerIdsIn(players, who);
  const teamOf = new Map(players.filter((p) => p?.id).map((p) => [p.id, p.team]));
  const out = [];
  for (const k of kills) {
    const tick = Number(k?.tick);
    if (!Number.isFinite(tick)) continue;
    if (kind === 'deaths') {
      if (ids.has(k.victim)) out.push(tick);
      continue;
    }
    if (!ids.has(k.attacker) || ids.has(k.victim)) continue;
    const ta = teamOf.get(k.attacker);
    if (ta != null && ta === teamOf.get(k.victim)) continue;
    out.push(tick);
  }
  return out.sort((a, b) => a - b);
}

/**
 * The parts of one round to play for this player's kills or deaths.
 *
 * @param {object} meta  the round's meta (players, events.kills, timing)
 * @param {{ id?: string, steamId?: string, name?: string }} who
 * @param {'kills'|'deaths'} kind
 * @param {{ tickRate?: number, startTick?: number, officialEndTick?: number }} [timing]
 *   the bounds the viewer plays the round with; the meta's own when left out
 * @returns {Array<{ start: number, end: number, ticks: number[] }>}
 */
export function roundCuts(meta, who, kind, timing = null) {
  const ticks = cutTicks(meta, who, kind);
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
