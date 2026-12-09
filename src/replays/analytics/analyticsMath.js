// ---------------------------------------------------------------------------
// Pattern Finder search: which rounds of a map answer its queries.
//
// A query asks WHAT happened WHERE (patternRecord.js answers that, per team,
// from the round itself) and under which round conditions: the subject's team
// or side, won or lost, the opening, the buys. Those conditions are on the
// round row the page already holds, so they are applied here, per team: a
// query holds in a round when a team that passes its conditions did the thing.
// Queries combine with Match all (every one holds) or Match any.
// ---------------------------------------------------------------------------

import {
  aggregatePlayers,
  aggregateTeams,
  indexMaps,
  rowPasses
} from '../shared/statsMath.js';
import { PHASES, PHASE_BIT, teamPhases } from './patternRecord.js';
import { answerRoundQueries, sanitizeQuery } from './shapeFilters.js';
import { roundRoleHolders } from '../roles/queryRoles.js';

/** Players one query's WHO may name. */
export const ANALYTICS_PLAYER_MAX = 5;

function teamNameKey(name, shortId = '') {
  const norm = String(name || '')
    .trim()
    .toLowerCase();
  if (!norm || norm === 'team 1' || norm === 'team 2') return shortId || norm || '';
  return norm;
}

/** The team key of a demo's seat (1 or 2), as listTeams() names teams. */
export function seatTeamKey(demo, team) {
  return teamNameKey(team === 1 ? demo?.name1 : demo?.name2, team === 1 ? demo?.t1 : demo?.t2);
}

/** indexMaps() once per payload: every round of a search asks it. */
const indexed = new WeakMap();
function indexOf(payload) {
  let got = indexed.get(payload);
  if (!got) {
    got = indexMaps(payload || {});
    indexed.set(payload, got);
  }
  return got;
}

/**
 * The teams (bit 1 = team 1, bit 2 = team 2) whose seat in this round passes
 * the query's round conditions and the search's ranks.
 */
export function queryTeamMask(q, row, demo, search, idx) {
  const f = {
    side: q.side || '',
    econ: q.econ ?? null,
    oppEcon: q.oppEcon ?? null,
    hasAwp: Boolean(q.hasAwp),
    oppHasAwp: Boolean(q.oppHasAwp),
    result: q.result || '',
    // 5v4: the subject's team drew first blood; 4v5: it lost the first duel.
    advantage: q.opening === 'won' ? '5v4' : q.opening === 'lost' ? '4v5' : '',
    roundOwn: q.roundOwn || [],
    roundOpp: q.roundOpp || [],
    rankOwn: search.rankOwn || '',
    rankOpp: search.rankOpp || ''
  };
  let mask = 0;
  for (const team of [1, 2]) {
    if (q.team && seatTeamKey(demo, team) !== q.team) continue;
    if (!rowPasses(row, f, team, idx.players, idx.demos)) continue;
    mask |= team;
  }
  return mask;
}

/** Rank-only seating: with no queries, a round passes when either seat does. */
function roundPassesRanks(row, search, idx) {
  if (!search.rankOwn && !search.rankOpp) return true;
  const f = { rankOwn: search.rankOwn || '', rankOpp: search.rankOpp || '' };
  return rowPasses(row, f, 1, idx.players, idx.demos) || rowPasses(row, f, 2, idx.players, idx.demos);
}

/**
 * Search the map's rounds.
 *
 * @param {object} payload the map's stats payload
 * @param {{ map: string, queries?: object[], match?: 'all'|'any', rankOwn?: string, rankOpp?: string }} search
 * @param {Map<string, object>} [cache] round packs, kept between searches
 * @param {object} [opts] answerRoundQueries() options (progress, onPack, isStale…)
 * @returns {Promise<{ files: string[], phases: Map<string, number>, anyone: true, windows: [] }>}
 *   `phases`: per matched file, the PHASE_BIT mask of the moments that matched.
 */
export async function searchRoundsAsync(payload, search, cache = new Map(), opts = {}) {
  const out = { files: [], phases: new Map(), anyone: true, windows: [] };
  if (!search?.map) return out;
  const idx = indexOf(payload);
  const all = (search.queries || []).map((q) => sanitizeQuery(q)).filter((q) => q && q.enabled !== false);
  const queries = all.filter((q) => q.feature !== 'map_control');
  // Map control filters nothing; it reads the matched rounds' packs (onPack).
  const control = all.length > queries.length && Boolean(opts.onPack);
  const requireAll = search.match !== 'any';

  /** @type {Array<{ file: string, allowed: number[] }>} */
  const candidates = [];
  /** file -> per query, the players who held its roles in that round */
  const holders = new Map();
  // Who held a role is per match, map and half: one walk serves every round of it.
  const heldMemo = new Map();
  const heldBy = (k, demo, row) => {
    const key = `${k}|${demo.id}|${row.m}|${row.s1}|${row.s2}`;
    let got = heldMemo.get(key);
    if (!got) {
      const ids = roundRoleHolders(queries[k].roles, demo, row);
      let seats = 0;
      for (const id of ids) seats |= (Number(idx.players.get(`${demo.id}:${id}`)?.team) || 0) & 3;
      got = { ids, seats };
      heldMemo.set(key, got);
    }
    return got;
  };
  const seen = new Set();
  for (const demo of payload?.demos || []) {
    for (const row of demo.rounds || []) {
      if (row?.m !== search.map || !row.f || seen.has(row.f)) continue;
      seen.add(row.f);
      if (!roundPassesRanks(row, search, idx)) continue;
      if (!queries.length) {
        candidates.push({ file: row.f, allowed: [] });
        continue;
      }
      const allowed = queries.map((q) => queryTeamMask(q, row, demo, search, idx));
      let held = null;
      for (let k = 0; k < queries.length; k++) {
        if (!queries[k].roles?.length || !allowed[k]) continue;
        const got = heldBy(k, demo, row);
        held ||= queries.map(() => null);
        held[k] = got.ids;
        // With no one named, a team none of whose players held the role
        // cannot answer (nor can a match the roles have not reached).
        if (!queries[k].players?.length) allowed[k] &= got.seats;
      }
      if (held) holders.set(row.f, held);
      // What the round row already rules out is never fetched.
      const viable = requireAll ? allowed.every(Boolean) : allowed.some(Boolean);
      if (viable) candidates.push({ file: row.f, allowed });
    }
  }

  if (!queries.length && !control) {
    out.files = candidates.map((c) => c.file);
    return out;
  }

  const answers = await answerRoundQueries(
    candidates.map((c) => c.file),
    queries,
    cache,
    { ...opts, holders, needTicks: control || opts.needTicks }
  );
  if (opts.isStale?.()) return out;

  for (const c of candidates) {
    const got = answers.get(c.file);
    if (!got) continue;
    if (!queries.length) {
      out.files.push(c.file);
      continue;
    }
    let pass = requireAll;
    let ph = 0;
    for (let k = 0; k < queries.length; k++) {
      const a = c.allowed[k];
      const hit = (a & 1 ? teamPhases(got[k], 1) : 0) | (a & 2 ? teamPhases(got[k], 2) : 0);
      if (hit) {
        ph |= hit;
        if (!requireAll) pass = true;
      } else if (requireAll) {
        pass = false;
        break;
      }
    }
    if (!pass) continue;
    out.files.push(c.file);
    out.phases.set(c.file, ph);
  }
  return out;
}

/** The phase names of a PHASE_BIT mask, in round order. */
export function phaseNames(mask) {
  return PHASES.filter((p) => mask & PHASE_BIT[p]);
}

/**
 * Full-round player leaderboard for a set of matching round files.
 */
export function leaderboardFromFiles(payload, files) {
  const want = new Set((files || []).filter(Boolean));
  if (!want.size) return [];

  /** @type {Map<string, { name: string, team: number, demoId: string }>} */
  const players = new Map();
  const demos = new Map();
  const rows = [];
  for (const demo of payload?.demos || []) {
    demos.set(demo.id, demo);
    for (const p of demo.players || []) {
      if (!p?.id) continue;
      players.set(`${demo.id}:${p.id}`, {
        name: p.name || p.id,
        team: p.team || 0,
        demoId: demo.id
      });
    }
    for (const row of demo.rounds || []) {
      if (row?.f && want.has(row.f)) rows.push(row);
    }
  }
  return aggregatePlayers(rows, players, { files: [...want] }, demos);
}

/**
 * Full-round TEAM leaderboard for a set of matching round files. The same
 * rounds the player board shows, seated by team: rounds played, rounds won,
 * and the members' average rating over those rounds.
 */
export function teamLeaderboardFromFiles(payload, files) {
  const want = new Set((files || []).filter(Boolean));
  if (!want.size) return [];
  const { players, demos } = indexMaps(payload);
  const rows = [];
  for (const demo of payload?.demos || []) {
    for (const row of demo.rounds || []) {
      if (row?.f && want.has(row.f)) rows.push(row);
    }
  }
  return aggregateTeams(rows, players, demos, {});
}

/** Unique maps across a stats payload. */
export function listMaps(payload) {
  const maps = new Set();
  for (const demo of payload?.demos || []) {
    if (demo.map) maps.add(demo.map);
    for (const row of demo.rounds || []) {
      if (row.m) maps.add(row.m);
    }
  }
  return [...maps].sort();
}

/** Unique players across a stats payload. */
export function listPlayers(payload) {
  /** @type {Map<string, { id: string, name: string, maps: Set<string>, teamKeys: Set<string> }>} */
  const byId = new Map();
  for (const demo of payload?.demos || []) {
    const map = demo.map || '';
    for (const p of demo.players || []) {
      if (!p.id) continue;
      let cur = byId.get(p.id);
      if (!cur) {
        cur = { id: p.id, name: p.name || p.id, maps: new Set(), teamKeys: new Set() };
        byId.set(p.id, cur);
      }
      if (p.name) cur.name = p.name;
      if (map) cur.maps.add(map);
      const team = p.team === 2 ? 2 : p.team === 1 ? 1 : 0;
      if (team) {
        const shortId = team === 1 ? demo.t1 : demo.t2;
        const displayName = team === 1 ? demo.name1 : demo.name2;
        const key = teamNameKey(displayName, shortId);
        if (key) cur.teamKeys.add(key);
      }
      for (const row of demo.rounds || []) {
        if (row.p?.[p.id] || row.ph?.[p.id]) {
          if (row.m) cur.maps.add(row.m);
        }
      }
    }
  }
  return [...byId.values()]
    .map((p) => ({
      id: p.id,
      name: p.name,
      maps: [...p.maps].sort(),
      teamKeys: [...p.teamKeys]
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Teams merged by display name across demos (same idea as Statistics).
 * @returns {Array<{ key: string, name: string, playerIds: string[], maps: string[] }>}
 */
export function listTeams(payload) {
  /** @type {Map<string, { key: string, name: string, nameCounts: Map<string, number>, playerIds: Set<string>, maps: Set<string> }>} */
  const byKey = new Map();

  for (const demo of payload?.demos || []) {
    const map = demo.map || '';
    for (const team of [1, 2]) {
      const shortId = team === 1 ? demo.t1 : demo.t2;
      const displayName = team === 1 ? demo.name1 : demo.name2;
      const key = teamNameKey(displayName, shortId);
      if (!key) continue;
      let cur = byKey.get(key);
      if (!cur) {
        cur = {
          key,
          name: String(displayName || shortId || key).trim() || key,
          nameCounts: new Map(),
          playerIds: new Set(),
          maps: new Set()
        };
        byKey.set(key, cur);
      }
      const label = String(displayName || '').trim();
      if (label) cur.nameCounts.set(label, (cur.nameCounts.get(label) || 0) + 1);
      if (map) cur.maps.add(map);
      for (const p of demo.players || []) {
        if (p?.id && p.team === team) cur.playerIds.add(p.id);
      }
      for (const row of demo.rounds || []) {
        if (row.m) cur.maps.add(row.m);
      }
    }
  }

  const out = [];
  for (const cur of byKey.values()) {
    if (!cur.playerIds.size) continue;
    let bestName = cur.name;
    let bestCount = -1;
    for (const [label, count] of cur.nameCounts) {
      if (count > bestCount || (count === bestCount && label.localeCompare(bestName) < 0)) {
        bestName = label;
        bestCount = count;
      }
    }
    out.push({
      key: cur.key,
      name: bestName,
      playerIds: [...cur.playerIds],
      maps: [...cur.maps].sort()
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
