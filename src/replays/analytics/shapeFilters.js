// ---------------------------------------------------------------------------
// Pattern Finder queries: what the sidebar stores (localStorage, per map), and
// how a search gets them answered, by the server's pattern index or, failing
// that, off the round packs in the browser. The evaluator itself is
// patternRecord.js, shared with the server, so the two paths cannot disagree.
// ---------------------------------------------------------------------------

import { fetchPatternRounds, fetchRoundMeta, fetchRoundPacks, fetchRoundTicks } from '../api.js';
import { COARSE_STRIDE } from '../tickStore.js';
import { pointInPiece } from '../zones/zoneGeom.js';
import { sanitizeRoleKeys } from '../roles/queryRoles.js';
import {
  PHASES,
  QUERY_PLAYERS_MAX,
  SHAPE_WINDOW_MAX_SECONDS,
  UTIL_KEYS,
  compileRoundQuery,
  evalRoundQueries,
  packHolders,
  queriesNeedTicks,
  recordFromRound,
  sanitizeShapeUtility,
  sanitizeWindow,
  utilKeyForType,
  utilityIsNarrow
} from './patternRecord.js';

export { SHAPE_WINDOW_MAX_SECONDS, UTIL_KEYS, utilKeyForType };

/**
 * @typedef {'player_in'|'duel_in'|'first_duel_in'|'grenade_in'|'map_control'} ShapeFeature
 */

/** What a query can ask, in the order the New query menu offers them. */
export const SHAPE_FEATURES = [
  { key: 'player_in', label: 'Player in' },
  { key: 'duel_in', label: 'Duel in' },
  { key: 'first_duel_in', label: 'First duel in' },
  { key: 'grenade_in', label: 'Utility in' },
  // The odd one out, and deliberately so: it keeps every round it is given and
  // reports how they split by who held the ground. See analytics/zoneControl.js.
  { key: 'map_control', label: 'Map control in' }
];

/** Areas drawn before duels were one question: a kill or a death in them. */
const LEGACY_FEATURES = {
  kill_from: { feature: 'duel_in', duel: 'kill' },
  death_from: { feature: 'duel_in', duel: 'death' }
};

const STORAGE_PREFIX = 'aim4.an.shapes.';

/** Optional clock window. Full span ⇒ null. */
export function sanitizeTimeWindow(raw) {
  return sanitizeWindow(raw);
}

function storageKey(map) {
  return `${STORAGE_PREFIX}${String(map || '').toUpperCase()}`;
}

export function newShapeId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * @param {string} map
 * @returns {Array<object>}
 */
export function loadShapes(map) {
  if (!map || typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(storageKey(map));
    if (!raw) return [];
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.map((q) => sanitizeQuery(q)).filter(Boolean);
  } catch {
    return [];
  }
}

/** @param {string} map @param {Array<object>} shapes */
export function saveShapes(map, shapes) {
  if (!map || typeof localStorage === 'undefined') return;
  try {
    const list = (shapes || []).map((q) => sanitizeQuery(q)).filter(Boolean);
    localStorage.setItem(storageKey(map), JSON.stringify(list));
  } catch {
    /* quota / private mode */
  }
}

/**
 * The utility keys a grenade query names, or null when it names none in
 * particular (any type).
 * @returns {string[]|null}
 */
export function shapeUtilityKeys(shape) {
  const u = sanitizeShapeUtility(shape?.utility, shape?.feature || 'player_in');
  if (!u) return null;
  const on = UTIL_KEYS.filter((k) => u[k]);
  return on.length === UTIL_KEYS.length ? null : on;
}

const ECON_OK = (v) => typeof v === 'number' && Number.isFinite(v);
const strList = (v, max) =>
  Array.isArray(v) ? [...new Set(v.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, max) : [];

/**
 * One query in its one spelling: every field at its default is left out, so a
 * filter switched on and off again compares equal to never touched (which is
 * what tells the Search button nothing changed), and a shared link stays short.
 *
 *   what   feature, duel (kill | death), utility (types), count (2+ players)
 *   who    players (ids), roles (queryRoles.js keys), team (a team key), side (T | CT)
 *   when   phase, window (clock), alive { own, opp }
 *   round  result, opening (won = 5v4), econ / oppEcon (+ AWP), roundOwn / roundOpp
 *   where  geometry
 *
 * `geometry` may be omitted only with `allowDraft` (a query still being made).
 */
export function sanitizeQuery(raw, { allowDraft = false } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const legacy = LEGACY_FEATURES[raw.feature];
  const feature = legacy
    ? legacy.feature
    : SHAPE_FEATURES.some((f) => f.key === raw.feature)
      ? raw.feature
      : 'player_in';
  const geometry = sanitizeGeometry(raw.geometry);
  if (!geometry && !allowDraft) return null;
  const out = {
    id: String(raw.id || '').trim() || newShapeId(),
    feature
  };
  const name = String(raw.name || '').trim();
  if (name) out.name = name;
  if (geometry) out.geometry = geometry;
  out.enabled = raw.enabled !== false;

  const window = sanitizeWindow(raw.window);
  if (window) out.window = window;
  // Map control asks one thing: who held the ground over a stretch of clock.
  if (feature === 'map_control') return out;

  const duel = legacy?.duel || raw.duel;
  if ((feature === 'duel_in' || feature === 'first_duel_in') && (duel === 'kill' || duel === 'death')) out.duel = duel;
  // Any type is stored as nothing: none lit reads as all four, so neither is kept.
  const utility = feature === 'grenade_in' ? sanitizeShapeUtility(raw.utility, feature) : null;
  if (utility && utilityIsNarrow(utility)) out.utility = utility;
  const count = Math.round(Number(raw.count));
  if (feature === 'player_in' && count >= 2 && count <= 5) out.count = count;

  const players = strList(raw.players, QUERY_PLAYERS_MAX);
  if (players.length) out.players = players;
  const team = String(raw.team || '').trim();
  if (team) out.team = team;
  if (raw.side === 'T' || raw.side === 'CT') out.side = raw.side;
  // A role of the other side could never be held by this query's subject.
  const roles = sanitizeRoleKeys(raw.roles, out.side || '');
  if (roles.length) out.roles = roles;

  if (PHASES.includes(raw.phase)) out.phase = raw.phase;
  const own = Math.round(Number(raw.alive?.own));
  const opp = Math.round(Number(raw.alive?.opp));
  const alive = {};
  if (own >= 1 && own <= 5) alive.own = own;
  if (opp >= 1 && opp <= 5) alive.opp = opp;
  if (alive.own || alive.opp) out.alive = alive;

  if (raw.result === 'won' || raw.result === 'lost') out.result = raw.result;
  if (raw.opening === 'won' || raw.opening === 'lost') out.opening = raw.opening;
  if (ECON_OK(raw.econ)) out.econ = raw.econ;
  if (ECON_OK(raw.oppEcon)) out.oppEcon = raw.oppEcon;
  if (raw.hasAwp) out.hasAwp = true;
  if (raw.oppHasAwp) out.oppHasAwp = true;
  // Round calls are named per side, so they only mean something with one.
  if (out.side) {
    const roundOwn = strList(raw.roundOwn, 32);
    const roundOpp = strList(raw.roundOpp, 32);
    if (roundOwn.length) out.roundOwn = roundOwn;
    if (roundOpp.length) out.roundOpp = roundOpp;
  }
  return out;
}

function sanitizeGeometry(g) {
  if (!g || typeof g !== 'object') return null;
  if (g.type === 'rect') {
    const x = Number(g.x);
    const y = Number(g.y);
    const w = Number(g.w);
    const h = Number(g.h);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
    return { type: 'rect', x, y, w, h };
  }
  if (g.type === 'poly' && Array.isArray(g.ring) && g.ring.length >= 3) {
    const ring = [];
    for (const p of g.ring.slice(0, 64)) {
      if (!Array.isArray(p) || p.length < 2) continue;
      const px = Number(p[0]);
      const py = Number(p[1]);
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
      ring.push([px, py]);
    }
    if (ring.length < 3) return null;
    return { type: 'poly', ring };
  }
  return null;
}

/** @param {number} x @param {number} y @param {object} geometry */
export function pointInShape(x, y, geometry) {
  if (!geometry) return false;
  return pointInPiece(x, y, geometry);
}

/**
 * What the evaluator reads of a query, and all the server is sent: the round's
 * own conditions (team, side, won, buys) are the page's to apply. Roles go as
 * they are, which only says the query has some: who held them in each round
 * travels beside the queries (`holders`).
 */
export function wireQuery(q) {
  const out = { feature: q.feature, geometry: q.geometry, enabled: q.enabled !== false };
  for (const k of ['players', 'roles', 'count', 'duel', 'utility', 'phase', 'window', 'alive']) {
    if (q[k] !== undefined) out[k] = q[k];
  }
  return out;
}

/**
 * A pack's record, built once and kept on the pack until its ticks change
 * (released for the memory budget, or reloaded).
 */
function packRecord(pack) {
  if (!pack.rec || pack.recTicks !== pack.ticks) {
    pack.rec = recordFromRound(pack.meta, pack.ticks);
    pack.recTicks = pack.ticks;
  }
  return pack.rec;
}

/** Query features that read positions out of the tick buffer. */
const TICK_FEATURES = new Set([
  'player_in',
  'duel_in',
  'first_duel_in',
  // As stored before duels were one question.
  'kill_from',
  'death_from',
  // Possession is walked from the same buffer, one sample a second.
  'map_control'
]);

/**
 * Does this search need tick buffers at all? A utility query answers off the
 * round's own grenade events, so it never pays for one.
 */
export function searchNeedsTicks(activeShapes) {
  return (activeShapes || []).some((s) => TICK_FEATURES.has(s?.feature || 'player_in'));
}

/** Round packs fetched at once. Enough to fill a link, few enough to stay polite. */
export const PACK_CONCURRENCY = 8;

/**
 * Rounds per batched /rounds/packs request, and how many such requests run at
 * once. One request for ~150 rounds replaces ~300 per-round GETs; three in
 * flight keep the link busy while the server reads the next chunk's files —
 * with match-projected metas a batch is a few hundred KB, so three at once is
 * still polite to the box.
 */
export const PACK_BATCH_FILES = 150;
const PACK_BATCH_CONCURRENCY = 3;

/**
 * Load the round packs a set of windows needs, in parallel, reporting progress.
 *
 * This replaces a loop that awaited `fetchRoundMeta` and then `fetchRoundTicks`
 * inline, one window at a time. Two things were wrong with that and both are
 * felt rather than seen:
 *
 *   · **Serial.** Every distinct round file cost two round-trips end to end
 *     before the next one started. A map with twenty thousand rounds is forty
 *     thousand requests in a queue of one, and the whole phase is network
 *     latency with an idle CPU behind it.
 *   · **Silent.** The caller could only say "Matching selections…" because the
 *     loop had no idea how many files it was going to touch. `onProgress` here
 *     is what lets it count.
 *
 * Files already in `cache` are not refetched, so changing one shape and
 * searching again pays only for what it has not seen.
 */
export async function loadRoundPacks(
  files,
  cache,
  {
    ticks = true,
    onProgress = null,
    concurrency = PACK_CONCURRENCY,
    // Injected so a test can drive the pool without a network. Production
    // callers never pass these.
    fetchMeta = fetchRoundMeta,
    fetchTicks = fetchRoundTicks,
    // The batched transport. Tests that inject per-round fetchers get the
    // per-round pool unless they inject this too; production gets batching.
    fetchPacks = undefined
  } = {}
) {
  const missing = files.filter((f) => {
    if (!f) return false;
    const pack = cache.get(f);
    if (!pack) return true;
    // Its ticks were dropped to stay under the retained-bytes budget (see
    // `releaseTicks`), and this search reads positions. A miss, not a hit.
    return Boolean(ticks && pack.ticksReleased);
  });
  const total = missing.length;
  if (!total) {
    onProgress?.({ done: 0, total: 0 });
    return cache;
  }
  let done = 0;
  onProgress?.({ done: 0, total });

  const batcher =
    fetchPacks !== undefined
      ? fetchPacks
      : fetchMeta === fetchRoundMeta && fetchTicks === fetchRoundTicks
        ? fetchRoundPacks
        : null;

  // Files the batch could not answer (endpoint unavailable, or a round the
  // batch reported as missing/denied) fall back to the per-round pool below,
  // which still knows about the sample-demo mirrors.
  let queue = missing;
  if (batcher) {
    queue = [];
    const chunks = [];
    for (let i = 0; i < missing.length; i += PACK_BATCH_FILES) {
      chunks.push(missing.slice(i, i + PACK_BATCH_FILES));
    }
    let nextChunk = 0;
    const batchWorker = async () => {
      while (nextChunk < chunks.length) {
        const chunk = chunks[nextChunk++];
        let got = null;
        try {
          // The matching projection: the fields the predicates below read
          // and nothing else. A full meta is mostly `events.shots`, which no
          // predicate looks at, and across thousands of rounds that was the
          // difference between a progress burst and a ten-second silence.
          got = await batcher(chunk, { stride: COARSE_STRIDE, ticks, meta: 'match' });
        } catch {
          got = null;
        }
        if (!got) {
          queue.push(...chunk);
          continue;
        }
        for (const file of chunk) {
          const entry = got.get(file);
          // A released pack still has its meta; the batch's copy wins when
          // both exist, but either serves.
          const meta = entry?.meta || cache.get(file)?.meta || null;
          if (!meta) {
            queue.push(file);
            continue;
          }
          cache.set(file, { meta, ticks: ticks ? entry?.ticks || null : null });
          done += 1;
          onProgress?.({ done, total });
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PACK_BATCH_CONCURRENCY, chunks.length) }, batchWorker)
    );
    if (!queue.length) return cache;
  }

  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const file = queue[next++];
      // A released pack still has its meta; only its ticks were dropped, so
      // re-reading it costs one request rather than two.
      const pack = { meta: cache.get(file)?.meta || null, ticks: null };
      if (!pack.meta) {
        try {
          pack.meta = await fetchMeta(file);
        } catch {
          pack.meta = null;
        }
      }
      if (pack.meta && ticks) {
        try {
          // COARSE_STRIDE, not a stride of this search's own choosing.
          //
          // The server precomputes exactly one thinned pass per round, the
          // `.c100.bin` the timeline's coarse pass reads, and serves it as a
          // plain file read. Any other stride misses that file and falls
          // through to `decodeTickzStride`, which zstd-decompresses and
          // columnar-unpacks the WHOLE 1.1 MB round to hand back 18 KB —
          // measured at 4.2 ms of synchronous CPU per round, on Node's only
          // thread, so concurrent requests do not overlap and every meta
          // request queues behind them. This asked for 64 and paid that on
          // every round of every position search.
          //
          // Nothing above needs the finer grid: the evaluator samples
          // `player_in` once a second, and the event features read one row at
          // a kill tick. `samplePlayerAt` divides by the buffer's own header
          // stride, so the coarser buffer is read correctly without a change.
          pack.ticks = await fetchTicks(file, COARSE_STRIDE);
        } catch {
          pack.ticks = null;
        }
      }
      cache.set(file, pack);
      done += 1;
      onProgress?.({ done, total });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, worker));
  return cache;
}

/**
 * Round files loaded, and evaluated, before the next batch starts.
 *
 * The load used to be one call for every file the search touched. That was
 * fine while a whole-map search only ever looked at a handful of rounds; it is
 * not fine now that it looks at all of them, because every tick buffer would
 * be resident at once before the first one was read. Batching bounds the peak
 * without changing the answer — files are independent of each other.
 */
export const PACK_CHUNK_FILES = 300;

/**
 * Tick bytes kept in the cache between searches.
 *
 * Ticks are the expensive half to fetch — a whole-map search is two requests
 * per round and the browser will only run six at a time — so keeping them is
 * what makes editing a shape and searching again nearly free rather than
 * another few minutes. A stride-100 round is ~11.6 KB (74 samples x 10 slots
 * x 16 bytes), so this holds a little over 11,000 rounds: a full Dust2 library
 * fits, and a map several times that size is capped rather than allowed to
 * grow without limit. Past the budget the oldest buffers are dropped and
 * refetched if a later search wants them. Meta is kept either way — it is the
 * small half and every search needs it.
 */
export const TICK_CACHE_BYTES = 128 * 1024 * 1024;

/**
 * Drop the oldest tick buffers until the cache is back under `budget`.
 * Insertion order is load order, so the front of the map is the least recently
 * fetched. Meta stays; `ticksReleased` marks the pack so `loadRoundPacks`
 * knows to re-read it rather than treating it as a hit.
 */
export function releaseTicks(cache, budget = TICK_CACHE_BYTES) {
  let held = 0;
  for (const pack of cache.values()) held += pack?.ticks?.byteLength || 0;
  if (held <= budget) return held;
  for (const pack of cache.values()) {
    if (!pack?.ticks) continue;
    held -= pack.ticks.byteLength || 0;
    pack.ticks = null;
    pack.ticksReleased = true;
    // Its record holds a copy of the positions; it goes with them.
    pack.rec = null;
    if (held <= budget) break;
  }
  return held;
}


/**
 * A server that answered the pattern route with 404 is older than it: stop
 * asking for the rest of the session and use the round packs.
 */
let serverRoundsUnavailable = false;

/**
 * Rounds per pattern-index request, and how many such requests run at once.
 * The server already reads a request's rounds sixteen at a time, so a split
 * buys no parallelism on its own; it is there to keep a whole-library search
 * reporting progress, and each request pays the library lookup again.
 */
const SERVER_MATCH_FILES = 1500;
const SERVER_MATCH_CONCURRENCY = 3;

/** A round's holders as the evaluator reads them: a Set per query, or null. */
function holderSets(per) {
  return per ? per.map((list) => (list?.length ? new Set(list) : null)) : null;
}

/**
 * Answer the queries from the server's pattern index: no round is downloaded,
 * each request carries a few bytes per round back. Fills `out`; false when the
 * server could not answer (an older server, or an error), with `out` left
 * empty so the caller can fall back to the packs.
 */
async function answerOnServer(files, queries, opts, out) {
  const body = { queries: queries.map(wireQuery) };
  // A server from before roles reads the query as anyone's (v 2): those
  // searches take the packs instead.
  const byRole = queries.some((q) => q?.roles?.length);
  const chunks = [];
  for (let i = 0; i < files.length; i += SERVER_MATCH_FILES) chunks.push(files.slice(i, i + SERVER_MATCH_FILES));
  const fetcher = opts.fetchRounds || fetchPatternRounds;
  const total = files.length;
  let done = 0;
  let next = 0;
  let failed = false;
  opts.onProgress?.({ done: 0, total });

  const worker = async () => {
    while (!failed && next < chunks.length) {
      if (opts.isStale?.()) return;
      const chunk = chunks[next++];
      let got;
      const req = { ...body, files: chunk };
      if (byRole) req.holders = packHolders(chunk, opts.holders);
      try {
        got = await fetcher(req);
      } catch (err) {
        if (err?.status === 404) serverRoundsUnavailable = true;
        failed = true;
        return;
      }
      if (byRole && !(Number(got?.v) >= 3)) {
        failed = true;
        return;
      }
      const hits = got?.hits && typeof got.hits === 'object' ? got.hits : {};
      for (const file of chunk) {
        const h = hits[file];
        // Not answered: the round could not be read, so it matches nothing,
        // exactly as a pack whose meta failed to load.
        if (Array.isArray(h) && h.length === queries.length) out.set(file, h.map((m) => m | 0));
      }
      done += chunk.length;
      opts.onProgress?.({ done, total });
    }
  };
  await Promise.all(Array.from({ length: Math.min(SERVER_MATCH_CONCURRENCY, chunks.length) }, worker));
  if (failed) {
    out.clear();
    return false;
  }
  return true;
}

/**
 * Answer a search's queries for a set of round files: file → one answer per
 * query (evalRoundQuery's team/phase bits), in query order. A round that could
 * not be read is left out.
 *
 * The server's pattern index answers when it can. Map control needs the
 * rounds themselves (`onPack`), and an older server has no index; both take
 * the round packs, in batches of PACK_CHUNK_FILES, each answered before the
 * next is fetched.
 *
 * @param {string[]} files
 * @param {Array<object>} queries stored queries (sanitizeQuery), switched on
 * @param {Map<string, object>} [cache] round packs, kept between searches
 * @param {{
 *   onProgress?: (p: { done: number, total: number }) => void,
 *   onPack?: (file: string, pack: object) => void,
 *   needTicks?: boolean,
 *   isStale?: () => boolean,
 *   holders?: Map<string, Array<string[]|null>>,
 *   server?: boolean,
 *   fetchRounds?: Function,
 *   concurrency?: number,
 *   chunk?: number,
 *   tickBudget?: number,
 *   fetchMeta?: Function,
 *   fetchTicks?: Function
 * }} [opts]
 * @returns {Promise<Map<string, number[]>>}
 */
export async function answerRoundQueries(files, queries, cache = new Map(), opts = {}) {
  /** @type {Map<string, number[]>} */
  const out = new Map();
  const list = [...new Set((files || []).filter(Boolean))];
  if (!list.length) return out;

  const useServer =
    queries.length > 0 &&
    opts.server !== false &&
    !serverRoundsUnavailable &&
    !opts.onPack &&
    // Tests that inject the round fetchers mean the packs path, unless they
    // inject a pattern server too.
    (opts.fetchRounds || (!opts.fetchMeta && !opts.fetchTicks));
  if (useServer && (await answerOnServer(list, queries, opts, out))) return out;

  const compiled = queries.map((q) => compileRoundQuery(q));
  const needTicks = Boolean(opts.needTicks) || queriesNeedTicks(compiled);
  const chunk = Math.max(1, opts.chunk || PACK_CHUNK_FILES);
  const budget = Number.isFinite(opts.tickBudget) ? opts.tickBudget : TICK_CACHE_BYTES;
  for (let i = 0; i < list.length; i += chunk) {
    if (opts.isStale?.()) break;
    const slice = list.slice(i, i + chunk);
    // Progress counts files over the WHOLE search, not within a batch.
    const cached = slice.filter((f) => {
      const pack = cache.get(f);
      return pack && !(needTicks && pack.ticksReleased);
    }).length;
    await loadRoundPacks(slice, cache, {
      ticks: needTicks,
      concurrency: opts.concurrency,
      fetchMeta: opts.fetchMeta,
      fetchTicks: opts.fetchTicks,
      onProgress: opts.onProgress
        ? ({ done }) => opts.onProgress({ done: i + cached + done, total: list.length })
        : null
    });
    opts.onProgress?.({ done: Math.min(i + slice.length, list.length), total: list.length });

    for (const file of slice) {
      const pack = cache.get(file);
      if (!pack?.meta) continue;
      // Handed out while the pack is still whole: anything a caller wants to
      // measure per round has to happen before the batch's ticks are let go.
      opts.onPack?.(file, pack);
      out.set(file, evalRoundQueries(compiled, packRecord(pack), holderSets(opts.holders?.get(file))));
    }
    if (needTicks) releaseTicks(cache, budget);
  }
  return out;
}
