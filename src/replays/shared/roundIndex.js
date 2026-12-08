// ---------------------------------------------------------------------------
// replays/shared/roundIndex.js
// The round collector, parsed once and indexed.
//
// collectRounds parses every name with a regex on every query. At library
// scale that is ~160k parses per filter click, and a query for one team or one
// player paid the whole scan to find a few dozen rounds (~200 ms, measured).
// Names only change when a round is written or deleted, so this parses them
// once into flat columns, keeps a posting list per map, team, player and demo,
// and answers a query by walking the smallest list that must contain every
// match.
//
// compileQuery stays the judge of every row. The index only decides which rows
// are worth asking, and every narrowing it applies is a condition the matcher
// itself requires, so the answer cannot drift from collectRounds. The rows
// that come back are built exactly the way collectRounds builds them.
// ---------------------------------------------------------------------------

import { buyBucket, parseRoundId } from './roundId.js';
import { compileQuery, sortRounds, splitStoredName } from './roundFilter.js';

const SEATS = 10;

function createInterner() {
  const ids = new Map();
  const values = [];
  return {
    ids,
    values,
    id(v) {
      let i = ids.get(v);
      if (i === undefined) {
        i = values.length;
        ids.set(v, i);
        values.push(v);
      }
      return i;
    }
  };
}

/** The asSet rule compileQuery applies, so both read a field the same way. */
const asSet = (v) => (v && v.length ? new Set(v) : null);

/**
 * Compressed posting lists: rows holding key k are
 * `positions[offsets[k] .. offsets[k + 1])`, ascending, each row once.
 */
function buildPostings(nKeys, n, width, keyAt) {
  const offsets = new Int32Array(nKeys + 1);
  const seen = new Int32Array(width);
  const eachKey = (i, fn) => {
    let m = 0;
    for (let s = 0; s < width; s++) {
      const k = keyAt(i, s);
      if (k < 0) continue;
      let dup = false;
      for (let j = 0; j < m; j++) if (seen[j] === k) dup = true;
      if (dup) continue;
      seen[m++] = k;
      fn(k);
    }
  };
  for (let i = 0; i < n; i++) eachKey(i, (k) => (offsets[k + 1] += 1));
  for (let k = 0; k < nKeys; k++) offsets[k + 1] += offsets[k];
  const fill = offsets.slice(0, nKeys);
  const positions = new Int32Array(offsets[nKeys]);
  for (let i = 0; i < n; i++) eachKey(i, (k) => (positions[fill[k]++] = i));
  return {
    size: (k) => (k >= 0 && k < nKeys ? offsets[k + 1] - offsets[k] : 0),
    list: (k) => positions.subarray(offsets[k], offsets[k + 1])
  };
}

/** Sorted, de-duplicated union of several posting lists. */
function unionOf(lists) {
  if (lists.length === 1) return lists[0];
  let total = 0;
  for (const l of lists) total += l.length;
  const all = new Int32Array(total);
  let at = 0;
  for (const l of lists) {
    all.set(l, at);
    at += l.length;
  }
  all.sort();
  let w = 0;
  for (let r = 0; r < all.length; r++) if (r === 0 || all[r] !== all[r - 1]) all[w++] = all[r];
  return all.subarray(0, w);
}

/**
 * Incremental builder, so a server can parse a six-figure name list in slices
 * and let other requests run between them.
 */
function createBuilder(names) {
  const n = names.length;
  const ok = new Uint8Array(n);
  const map = new Uint16Array(n);
  const round = new Uint8Array(n);
  const t1 = new Int32Array(n);
  const t2 = new Int32Array(n);
  const win = new Uint8Array(n);
  const e1 = new Uint8Array(n);
  const e2 = new Uint8Array(n);
  const demo = new Int32Array(n);
  const pl = new Int32Array(n * SEATS).fill(-1);
  const maps = createInterner();
  const teams = createInterner();
  const players = createInterner();
  const demos = createInterner();

  const feed = (from, to) => {
    for (let i = from; i < to; i++) {
      const { stem, demoId } = splitStoredName(names[i]);
      const meta = parseRoundId(stem);
      demo[i] = demos.id(demoId);
      if (!meta) continue;
      ok[i] = 1;
      map[i] = maps.id(meta.map);
      round[i] = meta.round;
      t1[i] = teams.id(meta.team1);
      t2[i] = teams.id(meta.team2);
      win[i] = meta.winner;
      e1[i] = meta.econ1;
      e2[i] = meta.econ2;
      const base = i * SEATS;
      for (let s = 0; s < SEATS && s < meta.players.length; s++) pl[base + s] = players.id(meta.players[s]);
    }
  };

  const finish = () =>
    makeIndex({
      names, n, ok, map, round, t1, t2, win, e1, e2, demo, pl, maps, teams, players, demos,
      byMap: buildPostings(maps.values.length, n, 1, (i) => (ok[i] ? map[i] : -1)),
      byTeam: buildPostings(teams.values.length, n, 2, (i, s) => (ok[i] ? (s ? t2[i] : t1[i]) : -1)),
      byPlayer: buildPostings(players.values.length, n, SEATS, (i, s) => (ok[i] ? pl[i * SEATS + s] : -1)),
      byDemo: buildPostings(demos.values.length, n, 1, (i) => (ok[i] ? demo[i] : -1))
    });

  return { n, feed, finish };
}

/**
 * Index a list of stored round names (stems, with or without `~<demoId>`).
 * @param {string[]} names treated as read-only and kept by reference
 */
export function buildRoundIndex(names) {
  const b = createBuilder(names);
  b.feed(0, b.n);
  return b.finish();
}

/**
 * Same, in slices with `pause()` awaited between them.
 * @param {string[]} names
 * @param {{ chunk?: number, pause?: () => Promise<void> }} [opts]
 */
export async function buildRoundIndexAsync(names, opts = {}) {
  const chunk = Math.max(1000, opts.chunk || 15_000);
  const pause = opts.pause || (() => new Promise((resolve) => setTimeout(resolve, 0)));
  const b = createBuilder(names);
  for (let i = 0; i < b.n; i += chunk) {
    b.feed(i, Math.min(b.n, i + chunk));
    if (i + chunk < b.n) await pause();
  }
  return b.finish();
}

function makeIndex(ix) {
  const { names, n, ok, map, round, t1, t2, win, e1, e2, demo, pl, maps, teams, players, demos } = ix;
  const collator = new Intl.Collator();

  /** Postings for one key list, or [] for keys this library never saw. */
  const listsFor = (postings, interner, keys) => {
    const out = [];
    for (const key of keys) {
      const k = interner.ids.get(key);
      if (k !== undefined) out.push(postings.list(k));
    }
    return out;
  };
  const sizeOf = (lists) => lists.reduce((a, l) => a + l.length, 0);

  /**
   * The smallest row set that must hold every match, or null for "all rows".
   * Each option is a condition compileQuery requires on its own, read with the
   * same coercions it applies.
   */
  function candidates(query) {
    /** @type {Int32Array[][]} each entry: lists whose union is a superset */
    const options = [];
    const mapSet = asSet(query.maps);
    if (mapSet) options.push(listsFor(ix.byMap, maps, mapSet));
    const teamSet = asSet(query.teams);
    if (teamSet) options.push(listsFor(ix.byTeam, teams, teamSet));
    const vsSet = asSet(query.vs);
    if (vsSet) options.push(listsFor(ix.byTeam, teams, vsSet));
    const demoSet = asSet(query.demos);
    if (demoSet) options.push(listsFor(ix.byDemo, demos, demoSet));
    if (query.teamEconomyOf && query.teamEconomies?.length) {
      options.push(listsFor(ix.byTeam, teams, [query.teamEconomyOf]));
    }
    const wonBy = asSet(
      Array.isArray(query.wonBy)
        ? query.wonBy
        : query.wonBy
          ? String(query.wonBy)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : null
    );
    if (wonBy) options.push(listsFor(ix.byTeam, teams, wonBy));
    const wanted = query.players?.length ? [...query.players] : null;
    if (wanted) {
      if (query.playerMode === 'any') {
        options.push(listsFor(ix.byPlayer, players, wanted));
      } else {
        // Every listed player must be present, so any one list will do: the
        // shortest. One this library never saw means nothing can match.
        let best = null;
        for (const p of wanted) {
          const k = players.ids.get(p);
          const list = k === undefined ? new Int32Array(0) : ix.byPlayer.list(k);
          if (!best || list.length < best.length) best = list;
        }
        options.push([best]);
      }
    }
    if (!options.length) return null;
    let pick = options[0];
    for (const o of options) if (sizeOf(o) < sizeOf(pick)) pick = o;
    return pick.length ? unionOf(pick) : new Int32Array(0);
  }

  const stemOf = (i) => splitStoredName(names[i]).stem;
  /**
   * Round ids as compileQuery's `meta.id` holds them, built on the first text
   * search and kept: re-splitting every name per search was most of its cost.
   */
  let ids = null;
  const idAt = (i) => {
    if (!ids) {
      ids = new Array(n);
      for (let r = 0; r < n; r++) ids[r] = ok[r] ? stemOf(r).trim() : '';
    }
    return ids[i];
  };

  /** A row built exactly the way collectRounds builds one. */
  function materialize(i) {
    const { stem, demoId, file } = splitStoredName(names[i]);
    const meta = parseRoundId(stem);
    meta.demoId = demoId;
    return { ...meta, demoId, file };
  }

  /** sortRounds' order: map, then round, then id. Collator == localeCompare. */
  function sortPositions(hits) {
    const mapRank = new Int32Array(maps.values.length);
    [...maps.values.keys()]
      .sort((a, b) => maps.values[a].localeCompare(maps.values[b]))
      .forEach((k, r) => (mapRank[k] = r));
    const ids = new Map();
    const idOf = (i) => {
      let s = ids.get(i);
      if (s === undefined) ids.set(i, (s = stemOf(i).trim()));
      return s;
    };
    // Stable, like sortRounds, so equal keys keep name order.
    return [...hits].sort(
      (a, b) =>
        mapRank[map[a]] - mapRank[map[b]] ||
        round[a] - round[b] ||
        collator.compare(idOf(a), idOf(b))
    );
  }

  function facetsOf(hits) {
    const bump = (obj, key) => {
      obj[key] = (obj[key] || 0) + 1;
    };
    const out = { total: hits.length, maps: {}, teams: {}, players: {}, economies: {} };
    for (const i of hits) {
      bump(out.maps, maps.values[map[i]]);
      bump(out.teams, teams.values[t1[i]]);
      bump(out.teams, teams.values[t2[i]]);
      bump(out.economies, buyBucket(e1[i]));
      bump(out.economies, buyBucket(e2[i]));
      const base = i * SEATS;
      for (let s = 0; s < SEATS; s++) if (pl[base + s] >= 0) bump(out.players, players.values[pl[base + s]]);
    }
    return out;
  }

  return {
    names,
    size: n,
    /** Interned demo id of row i, and back. For per-demo visibility memos. */
    demoAt: (i) => demo[i],
    demoValue: (d) => demos.values[d],
    demoCount: () => demos.values.length,

    /**
     * @param {import('./roundFilter.js').RoundQuery} query
     * @param {{
     *   limit?: number,
     *   offset?: number,
     *   sorted?: boolean,
     *   facets?: boolean,
     *   visible?: (row: number) => boolean
     * }} [opts]
     *   Without `offset`/`sorted`, rows are exactly findRounds' old answer: the
     *   first `limit` matches in name order, sorted. With either, every match
     *   is sorted first and the page is cut from that order, so pages line up.
     * @returns {{ rounds: object[], matched: number, offset: number, facets?: object }}
     */
    find(query = {}, opts = {}) {
      const limit = opts.limit ?? Infinity;
      const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
      const paged = Boolean(opts.sorted) || offset > 0;
      const visible = typeof opts.visible === 'function' ? opts.visible : null;
      const match = compileQuery(query);
      const reads = match.reads || { players: true, id: true, demoId: true };
      const cand = candidates(query);
      const view = {
        id: '', map: '', round: 0, team1: '', team2: '', winner: 0, econ1: 0, econ2: 0,
        players: new Array(SEATS), demoId: ''
      };
      const hits = [];
      const total = cand ? cand.length : n;
      for (let k = 0; k < total; k++) {
        const i = cand ? cand[k] : k;
        if (!ok[i]) continue;
        view.map = maps.values[map[i]];
        view.round = round[i];
        view.team1 = teams.values[t1[i]];
        view.team2 = teams.values[t2[i]];
        view.winner = win[i];
        view.econ1 = e1[i];
        view.econ2 = e2[i];
        if (reads.players) {
          const base = i * SEATS;
          for (let s = 0; s < SEATS; s++) view.players[s] = players.values[pl[base + s]];
        }
        if (reads.id) view.id = idAt(i);
        if (reads.demoId) view.demoId = demos.values[demo[i]];
        if (!match(view)) continue;
        if (visible && !visible(i)) continue;
        hits.push(i);
      }

      const order = paged ? sortPositions(hits) : hits;
      const page = [];
      for (let k = paged ? offset : 0; k < order.length; k++) {
        // The same comparison findRounds made, so a NaN or fractional limit
        // keeps meaning what it meant.
        if (!(page.length < limit)) break;
        page.push(order[k]);
      }
      let rounds = page.map(materialize);
      if (!paged) rounds = sortRounds(rounds);
      return {
        rounds,
        matched: hits.length,
        offset: paged ? offset : 0,
        ...(opts.facets ? { facets: facetsOf(hits) } : {})
      };
    }
  };
}
