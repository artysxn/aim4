// ---------------------------------------------------------------------------
// replays/statsIndex.js
// The stats database.
//
// Round files (.json + .bin ticks) are the source of truth. Each demo is boiled
// down once into a compact index — counters per player per round. Geography
// stamping (painted positions / region bags) was removed; Analytics filters via
// user-drawn shapes at query time instead.
//
// AWP Acc is recalculated here from shot angles + smoke geometry (≤10° on an
// enemy, clear path) — not taken raw from the parser.
//
//   server/data/replays/<user>/stats/<demoId>.json
// ---------------------------------------------------------------------------

import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  P,
  PLAYER_SLOTS,
  aggregatePlayers
} from '../../src/replays/shared/statsMath.js';
import { setDemoTopPlayer } from './demoStore.js';
import { projectEntry, resolveColumns } from '../../src/replays/shared/statsColumns.js';
import { forgetColumnar, readColumnar, writeColumnar } from './statsColumnarStore.js';
import { awpAccuracyFromTicks } from '../../src/replays/shared/awpAccuracy.js';
import { cappedDamageFromMeta, playerRoundDamage } from '../../src/replays/shared/roundDamage.js';
import { applyAwpHoldFields } from '../../src/replays/shared/awpHold.js';
import { aimFromRound } from '../../src/replays/shared/aimMetrics.js';
import { AIM_MOTION_VERSION, aimMotionFromRound } from '../../src/replays/shared/aimMotion.js';
import { KILL_FACTS_VERSION, measureKillFacts } from '../../src/replays/shared/killFacts.js';
import { APM_VERSION, roundApm } from '../../src/replays/shared/apm.js';
import { extractEpisodes } from '../../src/replays/duels/episodes.js';
import {
  KILL_RULES_VERSION,
  classifyKill,
  packKillFacts,
  unpackKillFacts
} from '../../src/replays/shared/killReasons.js';
import { encodeKillCode } from '../../src/replays/shared/killMatrix.js';
import { utilityFromRound } from '../../src/replays/shared/utilityMetrics.js';
import { phaseCombatFromMeta } from '../../src/replays/roles/phaseCombat.js';
import {
  averagePossessionOverRound,
  enrichPrwAndSwing
} from '../../src/replays/stats/prwEnrich.js';
import { TickTrack } from '../../src/replays/tickStore.js';
import { timingFor } from '../../src/replays/viewer/roundClock.js';
import {
  buildZonePresence,
  hasControlField,
  prepareControlField,
  registerRadarMask
} from '../../src/replays/zones/zoneOverlay.js';
import { loadRadarMask } from '../../scripts/lib/radarMask.mjs';
import { hasBombSites } from '../../src/replays/zones/bombSites.js';
import { hasKeyZones } from '../../src/replays/zones/keyZones.js';
import { getVisionLayerTests } from '../../src/replays/zones/visionLayers.js';
import {
  accumulateRoundRoles,
  createRoleWork,
  finalizeRoles,
  ROLES_VERSION
} from '../../src/replays/roles/computeRoles.js';
import { applyMovementFields } from '../../src/replays/roles/movementFromTicks.js';
import { roundDuelBag } from '../../src/replays/duels/duelStats.js';
import { roundTagsFor, rowTagged, rowTags } from '../../src/replays/analytics/roundTags.js';
import { hasRoundLibrary } from '../../src/replays/analytics/roundLibrary.js';
import { roundDominance, SCAN_STRIDE } from '../../src/replays/similar/roundSimilarity.js';
import { coreOpeningDuels } from '../../src/replays/shared/coreOpenings.js';

// v19 recomputes per-round damage from the damage events, capped at what the
// victim had left, so ADR is health removed rather than the raw figure the
// parser reports (an AWP headshot logged 440 instead of 100).
//
// v18 adds per-round core opening ids (row.cok / row.cod) for COPATT.
// Written onto new indexes and selective field patches. It does NOT reparse
// demos, and a bump alone must NOT force GET /stats to rewalk the library:
// `needsPhaseEnrichment` keys off missing fields, not entry.v. Use the admin
// "Patch selected fields" tool (or a dedicated pass) when one statistic changes.
//
// Do NOT bump this for round library tags. Tags carry their own
// ROUND_LIBRARY_VERSION instead.
export const STATS_VERSION = 19;

/**
 * Which revision of applyDominanceField wrote every `row.dom` (`entry.domv`).
 *
 * Indexes built before the main build wrote dominance have none, and loading an
 * index turns a missing `dom` into null, so the stamp is the only way to tell
 * "never measured" from "measured, no winner". The background scan
 * (aimScan.js) fills the gaps through refreshDominance.
 */
export const DOMINANCE_VERSION = 1;

/**
 * Named field groups for selective library patches. Each group rewrites only
 * its columns on the stored stats index from already-parsed round meta/ticks.
 * Prefer this over bumping STATS_VERSION or "Recalculate all statistics".
 *
 * @type {ReadonlyArray<{ id: string, label: string }>}
 */
export const STATS_FIELD_GROUPS = Object.freeze([
  { id: 'damage', label: 'Damage' },
  { id: 'awpAcc', label: 'AWP Acc' },
  { id: 'aim', label: 'Aim' },
  { id: 'utility', label: 'Utility' },
  { id: 'phase', label: 'Phase' },
  { id: 'prw', label: 'PRW' },
  { id: 'timing', label: 'Timing' },
  { id: 'possession', label: 'Possession' },
  { id: 'duels', label: 'Duels' },
  { id: 'core', label: 'Core openings' },
  { id: 'movement', label: 'Movement' },
  { id: 'awpHold', label: 'AWP hold' },
  { id: 'dominance', label: 'Dominance' },
  { id: 'apm', label: 'APM' },
  { id: 'roles', label: 'Roles' }
]);

const STATS_FIELD_IDS = new Set(STATS_FIELD_GROUPS.map((g) => g.id));

/** @param {unknown} raw */
export function normalizeStatsFields(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const id = String(item || '').trim();
    if (!STATS_FIELD_IDS.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** A death counts as traded when the killer dies inside this window. */
const TRADE_SECONDS = 5;

/**
 * How many demos one GET /stats response may carry, when nothing better is
 * known. The Database pages this size; holding the whole library (thousands of
 * indexes) plus JSON.stringify of it is what blew the default ~2 GB heap.
 *
 * This is a FALLBACK, not the limit. What actually bounds a response is
 * STATS_PAGE_BYTES below — a demo count is the wrong unit, because a demo on
 * the Pattern Finder's contract is a fifth the size of one on the full set,
 * and capping both at 300 made the narrow page five times more conservative
 * than it needed to be. That is what turned one map into four round trips.
 */
export const STATS_LIBRARY_PAGE = 300;

/**
 * What one response may weigh, in bytes of JSON, before the page is cut.
 *
 * The number to respect is not the heap but `JSON.stringify`: the whole page
 * becomes one string before a byte of it is written, and that string is the
 * peak. 64 MB is comfortable inside a default heap with the parsed entries
 * still resident beside it.
 *
 * It lands almost exactly on the old behaviour for the full contract
 * (8,307 bytes a round, ~24 rounds a demo → ~320 demos), so the Database and
 * the admin tools page as they always did. A Pattern Finder page
 * (1,557 bytes a round → ~1,700 demos) becomes one request for any map.
 */
export const STATS_PAGE_BYTES = 64 * 1024 * 1024;

/**
 * How many of these records fit in one response on this contract.
 *
 * Uses each record's own round count rather than an average, so a library of
 * long overtime matches is cut in the same place a library of short ones is —
 * by weight, which is the thing that actually costs.
 *
 * @param {object[]} records   the page candidates, in order
 * @param {number} bytesPerRound  from resolveColumns
 * @param {number} [budget]
 * @returns {number} at least 1, so a single enormous demo still ships
 */
export function demosPerPage(records, bytesPerRound, budget = STATS_PAGE_BYTES) {
  const per = Math.max(1, Number(bytesPerRound) || 1);
  let bytes = 0;
  let n = 0;
  for (const r of records) {
    const rounds = Math.max(1, Number(r?.roundCount ?? r?.rounds) || 24);
    bytes += rounds * per;
    if (n && bytes > budget) break;
    n += 1;
  }
  return Math.max(1, n);
}

/** Keep a little more than one page so a follow-up batch still hits RAM. */
const MEMORY_CAP = STATS_LIBRARY_PAGE + 100;

/**
 * The cap that actually protects the process, in bytes.
 *
 * The entry-count cap alone let this map grow to the heap ceiling: 400
 * entries sounds bounded, but an entry is a demo's whole stats row -- players,
 * rounds, ev tables -- and a long demo's row is megabytes. Four hundred of
 * those is a gigabyte of heap, which on the deployed container put the GC in
 * permanent overtime and stalled every request on the box, cheap or not. The
 * perf panel's shape for it: /api/me at an 8-second p95 next to heap 1158 of
 * 1202 MB.
 *
 * Sized by stringified length at insert. That is an estimate and costs one
 * stringify per index build or disk read -- never per request -- and being a
 * third off does not matter: the point is that total retention is measured in
 * MB, not in entries of unknown size.
 */
const MEMORY_BYTES_CAP = Number(process.env.AIM4_STATS_MEMORY_MB || 192) * 1024 * 1024;

/** demoId -> { key, entry, bytes } for the current process. Insertion order = LRU. */
const memory = new Map();
let memoryBytes = 0;

function remember(id, value) {
  if (!id) return;
  const prior = memory.get(id);
  if (prior) {
    memoryBytes -= prior.bytes || 0;
    memory.delete(id);
  }
  if (value.bytes == null) {
    try {
      value.bytes = JSON.stringify(value.entry)?.length || 0;
    } catch {
      value.bytes = 0;
    }
  }
  memory.set(id, value);
  memoryBytes += value.bytes;
  while (memory.size > MEMORY_CAP || (memoryBytes > MEMORY_BYTES_CAP && memory.size > 1)) {
    const oldest = memory.keys().next().value;
    memoryBytes -= memory.get(oldest)?.bytes || 0;
    memory.delete(oldest);
  }
}

/** demoIds currently computing roles in the background. */
const roleJobs = new Set();

const statsDir = (userDir) => path.join(userDir, 'stats');

// --- kill reasons -------------------------------------------------------------
//
// Each round row carries `kr`, one code per `kt` kill (killMatrix.js), so every
// page reads a kill's reason off the index it already loads. The facts those
// codes were classified from are kept beside the index in their own file,
// `stats/killfacts/<demo>.json`: ~70 numbers a kill is too heavy to ride in
// every stats payload, and keeping them is what makes a rule change a
// re-classify (seconds) instead of a tick walk (the whole library overnight).

const killFactsPath = (io, user, demoId) => path.join(statsDir(io.userDir(user)), 'killfacts', `${demoId}.json`);

async function writeKillFacts(io, user, demoId, rounds) {
  try {
    const file = killFactsPath(io, user, demoId);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, JSON.stringify({ v: KILL_FACTS_VERSION, rounds }));
  } catch {
    /* the codes on the rows still serve; a rule change will re-walk ticks */
  }
}

/** The stored facts by round file, or null when absent or from another facts version. */
async function readKillFacts(io, user, demoId) {
  try {
    const raw = JSON.parse(await fsp.readFile(killFactsPath(io, user, demoId), 'utf8'));
    return raw?.v === KILL_FACTS_VERSION && raw.rounds ? raw.rounds : null;
  } catch {
    return null;
  }
}

/** Packed facts per kill -> one code per kill, under the current rules. */
function killCodesFromFacts(packed) {
  if (!Array.isArray(packed)) return null;
  return packed.map((p) => {
    if (!Array.isArray(p)) return null;
    try {
      return encodeKillCode(classifyKill(unpackKillFacts(p)));
    } catch {
      return null;
    }
  });
}

/**
 * Measure one round's kills, set `row.kr`, and return the packed facts for the
 * sidecar. `network` must be control-ready (ensureMapControl); without one the
 * sight-line reasons come out unknown rather than wrong.
 */
function applyKillReasonFields(row, meta, track, network) {
  let facts = [];
  try {
    facts = measureKillFacts({ meta, track, network, mapCode: meta?.map || row.m || '' });
  } catch {
    facts = [];
  }
  const packed = facts.map((f) => (f ? packKillFacts(f) : null));
  row.kr = killCodesFromFacts(packed);
  return packed;
}

/** Demo identity part of the index key (ignores STATS_VERSION prefix). */
function recordFingerprint(record) {
  return [
    record.parsedAt || 0,
    record.uploadedAt || 0,
    record.roundCount || 0,
    record.team1?.name || '',
    record.team2?.name || ''
  ].join('|');
}

/**
 * Base index fingerprint (parse / rename). Zone edits do not invalidate kill
 * stats.
 */
function versionKey(record) {
  return `${STATS_VERSION}|${recordFingerprint(record)}`;
}

/** True when the stored key is for the same demo bytes / rename, any stats ver. */
function keyMatchesRecord(entryKey, record) {
  if (typeof entryKey !== 'string' || !record) return false;
  const fp = recordFingerprint(record);
  const pipe = entryKey.indexOf('|');
  if (pipe < 0) return false;
  const rest = entryKey.slice(pipe + 1);
  // Accept older/newer STATS_VERSION prefixes with the same fingerprint so a
  // roles-only bump never forces a full library rebuild on GET /stats.
  return rest === fp || rest.startsWith(`${fp}|`);
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function tradedVictims(kills, tickRate) {
  const window = TRADE_SECONDS * (tickRate || 64);
  const traded = new Set();
  for (const k of kills) {
    if (!k.attacker || !k.victim) continue;
    const avenged = kills.some(
      (other) =>
        other.victim === k.attacker && other.tick > k.tick && other.tick - k.tick <= window
    );
    if (avenged) traded.add(k.victim);
  }
  return traded;
}

const NOT_A_GUN =
  /grenade|molotov|incgrenade|firebomb|inferno|decoy|flash|knife|bayonet|karambit|c4|world|taser|zeus/i;

const isGun = (weapon) => {
  const w = String(weapon || '').trim().toLowerCase().replace(/^weapon_/, '');
  return Boolean(w) && !NOT_A_GUN.test(w);
};

function openingDuel(ordered, teamOf) {
  for (const k of ordered) {
    const at = teamOf.get(k.attacker);
    const vt = teamOf.get(k.victim);
    if (!at || !vt || at === vt) continue;
    return { ok: k.attacker, od: k.victim };
  }
  return { ok: '', od: '' };
}

/** One round of a demo -> one compact row. */
function rowFromRound(meta, demoId, file, playerIds, teamOf, tickBuffer = null, network = null) {
  const kills = meta.events?.kills || [];
  const ordered = [...kills].sort((a, b) => (a.tick || 0) - (b.tick || 0));
  const opening = openingDuel(ordered, teamOf);
  const traded = tradedVictims(ordered, meta.tickRate);
  const victims = new Set(ordered.map((k) => k.victim).filter(Boolean));

  const shotsByPlayer = new Map();
  for (const s of meta.events?.shots || []) {
    if (!s.player || !isGun(s.weapon)) continue;
    shotsByPlayer.set(s.player, (shotsByPlayer.get(s.player) || 0) + 1);
  }

  const awpAcc = tickBuffer ? awpAccuracyFromTicks(meta, tickBuffer) : null;
  const capped = cappedDamageFromMeta(meta, teamOf);

  const p = {};
  for (const id of playerIds) {
    const st = meta.stats?.[id] || {};
    const kills0 = st.kills || 0;
    const assists0 = st.assists || 0;
    const deaths0 = st.deaths || 0;
    const survived = !victims.has(id);
    const kast = kills0 > 0 || assists0 > 0 || survived || traded.has(id);
    const awp = awpAcc?.get(id);

    const line = new Array(PLAYER_SLOTS).fill(0);
    line[P.KILLS] = kills0;
    line[P.DEATHS] = deaths0;
    line[P.ASSISTS] = assists0;
    line[P.DAMAGE] = playerRoundDamage(capped, id, st.damage);
    if (st.hits !== undefined) {
      line[P.SHOTS] = st.gunShots ?? shotsByPlayer.get(id) ?? 0;
      line[P.HITS] = st.hits || 0;
      line[P.HEADSHOTS] = st.headshots || 0;
      line[P.AWP_SHOTS] = awp ? awp.shots : st.awpShots || 0;
      line[P.AWP_HITS] = awp ? awp.hits : st.awpHits || 0;
    }
    line[P.KAST] = kast ? 1 : 0;
    p[id] = line;
  }

  const row = {
    f: file,
    d: demoId,
    m: meta.map || '',
    n: meta.round || 0,
    w: meta.winner === 2 ? 2 : 1,
    s1: meta.team1Side || 'T',
    s2: meta.team2Side || 'CT',
    e1: meta.econ1 ?? 0,
    e2: meta.econ2 ?? 0,
    ok: opening.ok,
    od: opening.od,
    p
  };
  applyPhaseBags(row, meta, playerIds, tickBuffer);
  applyPrwFields(row, meta);
  applyTimingFields(row, meta, playerIds);
  applyAimUtility(row, meta, tickBuffer, network);
  return row;
}

/**
 * Timing + buy detail the chart builder needs: when each kill landed (live
 * seconds after freeze end), what each player spent, and how long the round
 * ran. Kept on the row so a time-in-round chart never reopens a round file.
 */
function applyTimingFields(row, meta, playerIds) {
  const timing = timingFor(meta || {});
  const rate = timing.tickRate || 64;
  const secondsAt = (tick) => Math.round(((tick || 0) - timing.freezeEndTick) / rate * 10) / 10;

  row.dur = Math.max(0, Math.round(((timing.endTick - timing.freezeEndTick) / rate) * 10) / 10);
  row.pt = Number.isFinite(timing.plantTick) && timing.plantTick
    ? Math.max(0, secondsAt(timing.plantTick))
    : null;

  const kills = [...(meta?.events?.kills || [])].sort((a, b) => (a.tick || 0) - (b.tick || 0));
  row.kt = kills
    .filter((k) => k.attacker || k.victim)
    .map((k) => ({
      t: secondsAt(k.tick),
      a: k.attacker || '',
      v: k.victim || '',
      h: k.headshot ? 1 : 0,
      g: isGun(k.weapon) ? 1 : 0,
      w: String(k.weapon || '').toLowerCase().replace(/^weapon_/, '')
    }));

  row.ev = {};
  for (const id of playerIds || []) {
    const value = Number(meta?.stats?.[id]?.equipValue);
    if (Number.isFinite(value) && value >= 0) row.ev[id] = Math.round(value);
  }
}

/**
 * How cleanly the round was won, as `row.dom`: the winner's dominance, one number
 * because the side that lost reads 0. Read off the coarse pass whatever else the
 * caller has in hand: dominance is defined on that row spacing (a kill traded
 * inside one row is not a fall), so a finer pass would give a different number
 * from the one the Demo Manager filter and Similar Rounds show.
 *
 * Absent until the admin "Patch selected fields" pass reaches an older demo, and
 * deliberately not in needsPhaseEnrichment: no page view ever pays for it.
 */
async function applyDominanceField(io, user, row, meta) {
  row.dom = null;
  if (typeof io.readRoundTicks !== 'function') return;
  try {
    const read = roundDominance(meta, await io.readRoundTicks(user, row.f, SCAN_STRIDE));
    if (read && Number.isFinite(read[read.winner])) row.dom = read[read.winner];
  } catch {
    row.dom = null;
  }
}

function applyPrwFields(row, meta) {
  const { prw1, prw2, sw, aca1, ack1, aca2, ack2 } = enrichPrwAndSwing(meta);
  row.prw1 = prw1;
  row.prw2 = prw2;
  row.sw = sw;
  row.aca1 = aca1 || 0;
  row.ack1 = ack1 || 0;
  row.aca2 = aca2 || 0;
  row.ack2 = ack2 || 0;
  if (row.pos1 === undefined) row.pos1 = null;
  if (row.pos2 === undefined) row.pos2 = null;
}

/**
 * Aim measurements and utility effectiveness, per player, for this round.
 *
 * Both read only the round meta and its tick buffer, which is why adding these
 * columns is a stats rebuild rather than a demo reparse. Stored as their own
 * per-player bags (like `row.ph`) rather than widened into the fixed-width P
 * line, because they are sums that get divided at query time and the line array
 * is a set of plain counters.
 */
function applyAimUtility(row, meta, tickBuffer, network = null, { motion = true } = {}) {
  if (!tickBuffer) {
    row.am = null;
    row.a2 = null;
    row.ut = null;
    row.utt = null;
    return;
  }
  // Painted vision blocks let the aim pass tell "could not see" from "missed".
  // Absent (no zone network for this map) it falls back to smoke-only, which is
  // how it behaved before zones were wired in.
  let visionBlockAt = null;
  try {
    if (network && meta.map) visionBlockAt = getVisionLayerTests(network, meta.map).visionBlockAt;
  } catch {
    visionBlockAt = null;
  }
  try {
    row.am = aimFromRound(meta, tickBuffer, { visionBlockAt });
  } catch {
    row.am = null;
  }
  // The motion half of the Aim rating (see AIM_MOTION_VERSION). Skipped when a
  // caller only wanted the utility columns: it walks the ticks around every
  // burst and is the most expensive thing in this function.
  if (motion) {
    try {
      row.a2 = aimMotionFromRound(meta, tickBuffer, { visionBlockAt });
    } catch {
      row.a2 = null;
    }
  }
  try {
    const { players, teams } = utilityFromRound(meta, tickBuffer);
    row.ut = players;
    // Team totals are kept per round so "utility damage per round" is a real
    // average over rounds played rather than a sum divided by a guess.
    row.utt = { 1: teams[1].utilDamage, 2: teams[2].utilDamage };
  } catch {
    row.ut = null;
    row.utt = null;
  }
}

function applyPhaseBags(row, meta, playerIds, tickBuffer = null) {
  row.ph = phaseCombatFromMeta(meta, playerIds, tickBuffer);
  // Drop legacy painted location fields if any sneak in.
  for (const bag of Object.values(row.ph || {})) {
    for (const phase of ['early', 'mid', 'late']) {
      if (!bag?.[phase]) continue;
      delete bag[phase].pos;
      delete bag[phase].zone;
      delete bag[phase].area;
    }
  }
}

/**
 * Phase bags / AWP Acc / PRW / duel bags / core openings / aim / utility missing.
 *
 * Deliberately ignores entry.v: a STATS_VERSION bump must not make GET /stats
 * rewalk thousands of tick buffers. Missing columns still backfill lazily;
 * formula changes for existing columns go through refreshLibraryFields.
 */
function needsPhaseEnrichment(entry) {
  if (!entry?.rounds?.length) return false;
  return entry.rounds.some(
    (r) =>
      !r.ph ||
      typeof r.ph !== 'object' ||
      r.prw1 === undefined ||
      r.sw === undefined ||
      r.aca1 === undefined ||
      !Array.isArray(r.kt) ||
      !r.ev ||
      r.du === undefined ||
      r.aw === undefined ||
      !Array.isArray(r.cok) ||
      !Array.isArray(r.cod) ||
      r.am === undefined ||
      r.ut === undefined
  );
}

/**
 * Fill every field needsPhaseEnrichment checks with an inert value, keeping
 * anything already present. For a round whose meta file is unreadable this is
 * the terminal answer: leaving the fields missing keeps needsPhaseEnrichment
 * true forever, and every later enrichment pass re-reads the demo's other
 * rounds to relearn that this one cannot be enriched.
 */
function applyInertPhaseDefaults(row) {
  if (!row.ph || typeof row.ph !== 'object') row.ph = {};
  if (row.prw1 === undefined) row.prw1 = null;
  if (row.prw2 === undefined) row.prw2 = null;
  if (row.sw === undefined) row.sw = null;
  if (row.aca1 === undefined) row.aca1 = 0;
  if (row.ack1 === undefined) row.ack1 = 0;
  if (row.aca2 === undefined) row.aca2 = 0;
  if (row.ack2 === undefined) row.ack2 = 0;
  if (row.pos1 === undefined) row.pos1 = null;
  if (row.pos2 === undefined) row.pos2 = null;
  if (!Array.isArray(row.kt)) row.kt = [];
  if (!row.ev) row.ev = {};
  if (row.du === undefined) row.du = null;
  if (row.aw === undefined) row.aw = {};
  if (!row.hg || typeof row.hg !== 'object') row.hg = {};
  if (!row.mv || typeof row.mv !== 'object') row.mv = {};
  if (!Array.isArray(row.cok)) row.cok = [];
  if (!Array.isArray(row.cod)) row.cod = [];
  if (row.am === undefined) row.am = null;
  if (row.ut === undefined) row.ut = null;
  if (row.utt === undefined) row.utt = null;
  if (row.dom === undefined) row.dom = null;
}

/** Roles missing or on an older role algorithm. */
function needsRoleEnrichment(entry) {
  if (!entry?.rounds?.length) return false;
  if (!entry.roles || entry.roles.v !== ROLES_VERSION) return true;
  return false;
}

/** Held-gun map missing (longest-held primary, Performance Guns). */
function needsHeldGunEnrichment(entry) {
  if (!entry?.rounds?.length) return false;
  return entry.rounds.some((r) => !r.hg || typeof r.hg !== 'object');
}

/**
 * Measure longest-held gun from this demo's tick bins. Used on scoped
 * Performance fetches (a player's 20–30 demos), not the whole library.
 */
async function enrichHeldGun(io, user, entry) {
  if (!needsHeldGunEnrichment(entry)) return entry;
  if (typeof io.readRoundTicks !== 'function') {
    for (const row of entry.rounds) row.hg = row.hg || {};
    return entry;
  }
  const rosterFallback = (entry.players || []).map((p) => ({
    id: p.id,
    name: p.name,
    team: p.team,
    slot: p.slot
  }));
  for (const row of entry.rounds) {
    if (row.hg && typeof row.hg === 'object') {
      await yieldEventLoop();
      continue;
    }
    let meta = null;
    try {
      meta = await io.readRoundMeta(user, row.f);
    } catch {
      meta = null;
    }
    if (!meta) {
      row.hg = {};
      await yieldEventLoop();
      continue;
    }
    meta.map = meta.map || row.m || entry.map || '';
    const roster =
      meta.players?.length
        ? meta.players.map((p) => ({
            id: p.id,
            name: p.name,
            team: p.team,
            slot: p.slot
          }))
        : rosterFallback;
    let tickBuffer = null;
    try {
      tickBuffer = await io.readRoundTicks(user, row.f, 1);
    } catch {
      tickBuffer = null;
    }
    if (!tickBuffer) {
      row.hg = {};
      await yieldEventLoop();
      continue;
    }
    applyAwpHoldFields(row, meta, new TickTrack(tickBuffer), roster);
    await yieldEventLoop();
  }
  return entry;
}

/** PSDT / distance-travelled bags missing on any round. */
function needsMovementEnrichment(entry) {
  if (!entry?.rounds?.length) return false;
  return entry.rounds.some((r) => !r.mv || typeof r.mv !== 'object');
}

/**
 * Round library tags missing, or written by an older set of definitions.
 * Only asked on maps that have a library: everywhere else the empty bag is the
 * final answer and rewalking the ticks would find nothing.
 */
function needsRoundLibraryEnrichment(entry) {
  if (!entry?.rounds?.length) return false;
  return entry.rounds.some((r) => hasRoundLibrary(r.m) && !rowTagged(r));
}

/**
 * Background tick walk for roles and/or movement metrics.
 *
 * Round tags are deliberately NOT here. Every demo indexed before a map got a
 * library is untagged, so including them would queue a tick walk for the whole
 * library the first time anyone opens Statistics. They are written on a fresh
 * build, and rewritten on demand by the admin round rescan.
 */
function needsTickDerivedEnrichment(entry) {
  return (
    needsRoleEnrichment(entry) ||
    needsMovementEnrichment(entry) ||
    needsHeldGunEnrichment(entry)
  );
}

/** Load zone network for a map (bombsites + vision). Always returns an object. */
async function loadMapNetwork(io, mapCode) {
  let network = null;
  try {
    network = typeof io.getZones === 'function' ? await io.getZones(mapCode) : null;
  } catch {
    network = null;
  }
  if (!network) {
    network = {
      map: mapCode,
      visionBlocks: [],
      elevated: [],
      underpasses: [],
      ledges: [],
      bombSites: { a: [], b: [] },
      keyZones: { a: [], b: [] }
    };
  }
  return network;
}

/**
 * Stored utility landing spots for a map, so a detonation can be read back as
 * "navi1" instead of a coordinate. Absent, the smoke-wall round types simply
 * never fire, which is the honest outcome for a map nobody has named yet.
 */
async function loadMapUtilities(io, mapCode, cache) {
  if (!mapCode) return [];
  if (cache.has(mapCode)) return cache.get(mapCode);
  let list = [];
  try {
    const archive =
      typeof io.getCoachUtilities === 'function' ? await io.getCoachUtilities(mapCode) : null;
    list = Array.isArray(archive?.utilities) ? archive.utilities : [];
  } catch {
    list = [];
  }
  cache.set(mapCode, list);
  return list;
}

/** Named round types each side ran, from the painted map and the ticks. */
function applyRoundLibraryFields(row, meta, track, network, utilities) {
  const mapCode = meta?.map || row.m || '';
  if (!hasRoundLibrary(mapCode)) {
    row.rl = null;
    return;
  }
  row.rl = roundTagsFor({ meta, track, network, utilities, mapCode });
}

/**
 * Cache radar + zones per map while indexing one demo.
 * Returns control-ready network for possession, or null if no field.
 * Also fills `zoneCache` with the raw network (for roles / bombsites).
 */
async function ensureMapControl(io, mapCode, cache, zoneCache = null) {
  if (!mapCode) return null;
  if (zoneCache?.has(mapCode) && cache.has(mapCode)) {
    return cache.get(mapCode);
  }
  const network = await loadMapNetwork(io, mapCode);
  if (zoneCache) zoneCache.set(mapCode, network);
  try {
    const mask = await loadRadarMask(mapCode);
    if (mask) registerRadarMask(mapCode, mask);
  } catch {
    /* possession stays null without a walkable mask */
  }
  prepareControlField(network, mapCode, null);
  const ready = hasControlField(network) ? network : null;
  cache.set(mapCode, ready);
  return ready;
}

async function applyPossessionFields(row, meta, track, network) {
  row.pos1 = null;
  row.pos2 = null;
  if (!network || !track || !meta) return;
  const presence = buildZonePresence({
    meta,
    track,
    network,
    mapCode: meta.map || row.m || ''
  });
  if (!presence) return;
  const { pos1, pos2 } = averagePossessionOverRound({
    meta,
    track,
    network,
    presence
  });
  row.pos1 = pos1;
  row.pos2 = pos2;
}

/** Per-round duel model totals for Statistics PFW / PFO. */
/** @returns {object[]|null} the round's duel episodes, for APM in duels */
function applyDuelFields(row, meta, track, network) {
  row.du = null;
  if (!network || !track || !meta) return null;
  const mapCode = meta.map || row.m || '';
  let episodes = null;
  row.du = roundDuelBag({
    meta,
    track,
    network,
    mapCode,
    onEpisodes: (eps) => {
      episodes = eps;
    }
  });
  return episodes;
}

/** A round's duel episodes on their own, when the duel bag is not being rebuilt. */
function duelEpisodes(meta, track, network) {
  if (!network || !track || !meta?.players?.length) return null;
  try {
    return extractEpisodes({ meta, track, network, mapCode: meta.map || '', roundFile: meta.id || '' }).episodes;
  } catch {
    return null;
  }
}

/**
 * Actions per minute (apm.js): `row.ap`, per player. Duels come from the same
 * episodes the duel bag was built from; without a zone network there are none,
 * and duel APM reads as unmeasured rather than as zero.
 */
function applyApmFields(row, meta, tickBuffer, episodes) {
  row.ap = null;
  if (!tickBuffer || !meta) return;
  try {
    row.ap = roundApm(meta, tickBuffer, { episodes: episodes || [] });
  } catch {
    row.ap = null;
  }
}

/**
 * Core opening attempts after 1:30 (COPATT inputs).
 * Needs ticks so findCore can see who was stacked; empty arrays when absent.
 */
function applyCoreOpeningFields(row, meta, track, roster) {
  if (!track || !meta || !roster?.length) {
    row.cok = [];
    row.cod = [];
    return;
  }
  try {
    const { cok, cod } = coreOpeningDuels(meta, track, roster);
    row.cok = cok;
    row.cod = cod;
  } catch {
    row.cok = [];
    row.cod = [];
  }
}

/**
 * Refresh selected (or all) derived columns from round meta/ticks already on
 * disk. Never reparses a demo and never drops unrelated fields.
 *
 * @param {{
 *   roles?: boolean,
 *   fields?: string[]|null
 * }} [opts]  `fields` null/empty = every enrichPhases column (legacy path).
 */
async function enrichPhases(io, user, entry, { roles = true, fields = null } = {}) {
  if (!entry?.rounds?.length) return entry;

  const selected = fields?.length ? new Set(normalizeStatsFields(fields)) : null;
  const want = (id) => !selected || selected.has(id);
  const wantRoles = Boolean(roles) && want('roles');
  const needTicks =
    want('awpAcc') ||
    want('aim') ||
    want('utility') ||
    want('phase') ||
    want('possession') ||
    want('duels') ||
    want('core') ||
    want('movement') ||
    want('awpHold') ||
    want('apm') ||
    wantRoles;

  const rosterFallback = (entry.players || []).map((p) => ({
    id: p.id,
    name: p.name,
    team: p.team,
    slot: p.slot
  }));

  const canTicks = typeof io.readRoundTicks === 'function';
  const controlCache = new Map();
  const zoneCache = new Map();
  const roleWork = wantRoles ? createRoleWork() : null;

  for (const row of entry.rounds) {
    let meta = null;
    try {
      meta = await io.readRoundMeta(user, row.f);
    } catch {
      meta = null;
    }
    if (!meta) {
      // Terminal, not a skip — see applyInertPhaseDefaults. Selective field
      // patches keep the old behaviour: they must not write fields they were
      // not asked to touch.
      if (!selected) applyInertPhaseDefaults(row);
      continue;
    }
    meta.map = meta.map || row.m || entry.map || '';

    const roster =
      meta.players?.length
        ? meta.players.map((p) => ({
            id: p.id,
            name: p.name,
            team: p.team,
            slot: p.slot
          }))
        : rosterFallback;
    const playerIds = roster.map((p) => p.id);

    let tickBuffer = null;
    if (needTicks && canTicks) {
      try {
        // Full-detail ticks for possession sampling; AWP Acc tolerates stride.
        tickBuffer = await io.readRoundTicks(user, row.f, 1);
      } catch {
        tickBuffer = null;
      }
    }

    // Strip legacy geography bags.
    delete row.z;
    delete row.ctTB;

    // Damage is rewritten from the round's own events, capped at the health
    // each victim had left. Needs the meta only, so an index written before
    // v19 is corrected without reopening a demo.
    if (want('damage') && row.p) {
      const capped = cappedDamageFromMeta(meta, new Map(roster.map((pl) => [pl.id, pl.team])));
      if (capped) {
        for (const id of playerIds) {
          const line = row.p[id];
          if (!line) continue;
          line[P.DAMAGE] = playerRoundDamage(capped, id, meta.stats?.[id]?.damage);
        }
      }
    }

    if (want('awpAcc') && tickBuffer && row.p) {
      const awpAcc = awpAccuracyFromTicks(meta, tickBuffer);
      for (const id of playerIds) {
        const line = row.p[id];
        if (!line) continue;
        const awp = awpAcc.get(id);
        if (awp) {
          line[P.AWP_SHOTS] = awp.shots;
          line[P.AWP_HITS] = awp.hits;
        }
      }
    }

    if (want('phase')) applyPhaseBags(row, meta, playerIds, tickBuffer);
    if (want('prw')) applyPrwFields(row, meta);
    if (want('timing')) applyTimingFields(row, meta, playerIds);
    if (want('dominance')) await applyDominanceField(io, user, row, meta);

    const needNetwork =
      want('aim') ||
      want('utility') ||
      want('possession') ||
      want('duels') ||
      want('apm') ||
      wantRoles;

    if (tickBuffer && (needNetwork || want('core') || want('movement') || want('awpHold'))) {
      const network = needNetwork
        ? await ensureMapControl(io, meta.map || row.m, controlCache, zoneCache)
        : null;
      const track = new TickTrack(tickBuffer);
      if (want('aim') || want('utility')) {
        applyAimUtility(row, meta, tickBuffer, network || zoneCache.get(meta.map || row.m), {
          motion: want('aim')
        });
      }
      if (want('possession')) await applyPossessionFields(row, meta, track, network);
      const episodes = want('duels') ? applyDuelFields(row, meta, track, network) : null;
      if (want('apm')) {
        applyApmFields(row, meta, tickBuffer, episodes || duelEpisodes(meta, track, network));
      }
      if (want('core')) applyCoreOpeningFields(row, meta, track, roster);
      if (want('movement')) applyMovementFields(row, meta, track, roster);
      if (want('awpHold')) applyAwpHoldFields(row, meta, track, roster);
      if (roleWork) {
        const zones = zoneCache.get(meta.map || row.m) || network;
        accumulateRoundRoles(roleWork, {
          meta,
          track,
          row,
          network: zones,
          roster
        });
      }
    } else {
      if (want('aim') || want('utility')) {
        applyAimUtility(row, meta, tickBuffer, null, { motion: want('aim') });
      }
      if (want('possession')) {
        row.pos1 = null;
        row.pos2 = null;
      }
      if (want('duels')) row.du = null;
      if (want('apm')) row.ap = null;
      if (want('movement')) row.mv = row.mv || {};
      if (want('awpHold')) {
        row.aw = row.aw || {};
        row.hg = row.hg || {};
      }
      if (want('core')) {
        row.cok = [];
        row.cod = [];
      }
    }
    await yieldEventLoop();
  }

  if (roleWork) {
    const sitesByMap = new Map();
    for (const [map, net] of zoneCache) {
      const bomb = hasBombSites(net);
      sitesByMap.set(map, { bomb, ct: bomb || hasKeyZones(net) });
    }
    entry.roles = finalizeRoles(roleWork, sitesByMap);
  }
  entry.positions = false;
  entry.pz = 0;
  entry.v = STATS_VERSION;
  // Only the pass that actually wrote a2 may claim it is current.
  if (want('aim')) entry.a2v = AIM_MOTION_VERSION;
  if (want('apm')) entry.apv = APM_VERSION;
  if (want('dominance')) entry.domv = DOMINANCE_VERSION;
  return entry;
}

/**
 * Background pass: roles + PSDT/DT from ticks. Does not rebuild kill/phase bags.
 * @param {{ forceRoles?: boolean }} [opts]  forceRoles rewalks ticks for roles
 *   even when entry.roles.v already matches ROLES_VERSION.
 */
async function enrichTickDerived(io, user, entry, opts = {}) {
  if (!entry?.rounds?.length) return entry;
  const wantRoles = Boolean(opts.forceRoles) || needsRoleEnrichment(entry);
  const wantMv = needsMovementEnrichment(entry);
  const wantRl = needsRoundLibraryEnrichment(entry);
  const wantHg = needsHeldGunEnrichment(entry);
  if (!wantRoles && !wantMv && !wantRl && !wantHg) return entry;

  if (typeof io.readRoundTicks !== 'function') {
    if (wantRoles) entry.roles = { v: ROLES_VERSION, maps: {} };
    if (wantMv) {
      for (const row of entry.rounds) row.mv = row.mv || {};
    }
    if (wantHg) {
      for (const row of entry.rounds) row.hg = row.hg || {};
    }
    return entry;
  }

  const rosterFallback = (entry.players || []).map((p) => ({
    id: p.id,
    name: p.name,
    team: p.team,
    slot: p.slot
  }));
  const zoneCache = new Map();
  const utilCache = new Map();
  const roleWork = wantRoles ? createRoleWork() : null;

  for (const row of entry.rounds) {
    let meta = null;
    try {
      meta = await io.readRoundMeta(user, row.f);
    } catch {
      meta = null;
    }
    if (!meta) {
      if (wantMv) row.mv = row.mv || {};
      if (wantHg) row.hg = row.hg || {};
      await yieldEventLoop();
      continue;
    }
    meta.map = meta.map || row.m || entry.map || '';

    const roster =
      meta.players?.length
        ? meta.players.map((p) => ({
            id: p.id,
            name: p.name,
            team: p.team,
            slot: p.slot
          }))
        : rosterFallback;

    let tickBuffer = null;
    try {
      tickBuffer = await io.readRoundTicks(user, row.f, 1);
    } catch {
      tickBuffer = null;
    }
    if (!tickBuffer) {
      if (wantMv) row.mv = row.mv || {};
      if (wantHg) row.hg = row.hg || {};
      await yieldEventLoop();
      continue;
    }

    const track = new TickTrack(tickBuffer);
    if (wantMv) applyMovementFields(row, meta, track, roster);
    if (wantHg) applyAwpHoldFields(row, meta, track, roster);

    const mapCode = meta.map || row.m || '';
    if ((roleWork || wantRl) && !zoneCache.has(mapCode)) {
      zoneCache.set(mapCode, await loadMapNetwork(io, mapCode));
    }
    if (wantRl && !rowTagged(row)) {
      applyRoundLibraryFields(
        row,
        meta,
        track,
        zoneCache.get(mapCode),
        await loadMapUtilities(io, mapCode, utilCache)
      );
    }
    if (roleWork) {
      const zones = zoneCache.get(mapCode);
      accumulateRoundRoles(roleWork, { meta, track, row, network: zones, roster });
    }
    await yieldEventLoop();
  }

  if (roleWork) {
    const sitesByMap = new Map();
    for (const [map, net] of zoneCache) {
      const bomb = hasBombSites(net);
      sitesByMap.set(map, { bomb, ct: bomb || hasKeyZones(net) });
    }
    entry.roles = finalizeRoles(roleWork, sitesByMap);
  }
  return entry;
}

/** Fire-and-forget roles + movement so GET /stats never blocks on tick walks. */
function scheduleTickDerivedEnrichment(io, user, record) {
  if (!record?.id || roleJobs.has(record.id)) return;
  roleJobs.add(record.id);
  setImmediate(() => {
    (async () => {
      try {
        const key = versionKey(record);
        let entry = await loadStoredEntry(io, user, record.id);
        if (!entry || !keyMatchesRecord(entry.key, record)) return;
        if (!needsTickDerivedEnrichment(entry)) return;
        await enrichTickDerived(io, user, entry);
        entry.key = key;
        await persistEntry(io, user, key, entry);
      } catch (err) {
        console.warn(
          `[stats] tick-derived enrich failed for ${record.id}:`,
          err?.message || err
        );
        try {
          const key = versionKey(record);
          const entry = await loadStoredEntry(io, user, record.id);
          if (entry && needsRoleEnrichment(entry)) {
            entry.roles = { v: ROLES_VERSION, maps: {} };
            entry.key = key;
            await persistEntry(io, user, key, entry);
          }
        } catch {
          /* ignore */
        }
      } finally {
        roleJobs.delete(record.id);
      }
    })();
  });
}

async function persistEntry(io, user, key, entry) {
  remember(entry.id, { key, entry });
  try {
    const dir = statsDir(io.userDir(user));
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, `${entry.id}.json`), JSON.stringify(entry));
  } catch {
    /* in-memory copy still serves this process */
  }
}

/**
 * Build kill/economy stats from round JSON. Uses parsed files only.
 *
 * @param {object} io  { readRoundMeta, readRoundTicks? }
 */
async function buildIndex(io, user, record) {
  const files = (record.rounds || []).map((r) => r.file).filter(Boolean);
  const rounds = [];
  let players = (record.players || []).map((p) => ({
    id: p.id,
    name: p.name,
    team: p.team,
    slot: p.slot
  }));
  const controlCache = new Map();
  const zoneCache = new Map();
  const utilCache = new Map();
  const roleWork = createRoleWork();
  /** Packed kill facts by round file, for the sidecar. */
  const killFacts = {};

  for (const file of files) {
    let meta = null;
    try {
      meta = await io.readRoundMeta(user, file);
    } catch {
      meta = null;
    }
    if (!meta) continue;
    if (!players.length && meta.players?.length) {
      players = meta.players.map((p) => ({
        id: p.id,
        name: p.name,
        team: p.team,
        slot: p.slot
      }));
    }
    const roster =
      meta.players?.length
        ? meta.players.map((p) => ({
            id: p.id,
            name: p.name,
            team: p.team,
            slot: p.slot
          }))
        : players;

    meta.map = meta.map || record.map || '';

    let tickBuffer = null;
    if (typeof io.readRoundTicks === 'function') {
      try {
        tickBuffer = await io.readRoundTicks(user, file, 1);
      } catch {
        tickBuffer = null;
      }
    }

    // Zones are loaded before the row is built, not after: the aim pass needs
    // the painted vision blocks to tell "could not see them" apart from
    // "missed them", and possession and roles reuse the same cached network.
    const controlNetwork = tickBuffer
      ? await ensureMapControl(io, meta.map, controlCache, zoneCache)
      : null;

    const row = rowFromRound(
      meta,
      record.id,
      file,
      roster.map((p) => p.id),
      new Map(roster.map((p) => [p.id, p.team])),
      tickBuffer,
      zoneCache.get(meta.map) || controlNetwork
    );
    await applyDominanceField(io, user, row, meta);

    if (tickBuffer) {
      const network = controlNetwork;
      const track = new TickTrack(tickBuffer);
      killFacts[file] = applyKillReasonFields(row, meta, track, network);
      await applyPossessionFields(row, meta, track, network);
      const episodes = applyDuelFields(row, meta, track, network);
      applyApmFields(row, meta, tickBuffer, episodes);
      applyCoreOpeningFields(row, meta, track, roster);
      applyMovementFields(row, meta, track, roster);
      applyAwpHoldFields(row, meta, track, roster);
      const zones = zoneCache.get(meta.map || row.m) || network;
      applyRoundLibraryFields(
        row,
        meta,
        track,
        zones,
        await loadMapUtilities(io, meta.map || row.m, utilCache)
      );
      accumulateRoundRoles(roleWork, {
        meta,
        track,
        row,
        network: zones,
        roster
      });
    } else {
      row.du = null;
      row.mv = {};
      row.aw = {};
      row.hg = {};
      row.rl = null;
      row.cok = [];
      row.cod = [];
      row.kr = null;
      row.ap = null;
    }

    rounds.push(row);
    await yieldEventLoop();
  }

  const sitesByMap = new Map();
  for (const [map, net] of zoneCache) {
    const bomb = hasBombSites(net);
    sitesByMap.set(map, { bomb, ct: bomb || hasKeyZones(net) });
  }

  await writeKillFacts(io, user, record.id, killFacts);

  const score = record.score || { team1: 0, team2: 0 };
  return {
    id: record.id,
    v: STATS_VERSION,
    /** Kill facts and the rules that turned them into `row.kr` (see refreshKillReasons). */
    kxv: KILL_FACTS_VERSION,
    krv: KILL_RULES_VERSION,
    /**
     * Which revision of the aim MOTION pass wrote every `row.a2` below.
     *
     * Its own version, apart from STATS_VERSION, because it is the only column
     * whose backfill is a background job rather than a lazy page-view repair:
     * `needsPhaseEnrichment` must never see it (see aimScan.js).
     */
    a2v: AIM_MOTION_VERSION,
    /** Which revision of apm.js wrote every `row.ap` (see refreshApm). */
    apv: APM_VERSION,
    /** Which revision of applyDominanceField wrote every `row.dom`. */
    domv: DOMINANCE_VERSION,
    key: versionKey(record),
    map: record.map || rounds[0]?.m || '',
    mapName: record.mapName || '',
    t1: record.team1?.id || '',
    t2: record.team2?.id || '',
    name1: record.team1?.name || 'Team 1',
    name2: record.team2?.name || 'Team 2',
    winner: score.team1 === score.team2 ? 0 : score.team1 > score.team2 ? 1 : 2,
    uploadedAt: record.uploadedAt || record.parsedAt || 0,
    players,
    rounds,
    roles: finalizeRoles(roleWork, sitesByMap),
    positions: false,
    pz: 0
  };
}

/**
 * The best-rated player in one match, by the same rating the Database shows.
 *
 * `aggregatePlayers` sorts by A4 rating (falling back to rating), so the answer
 * is the head of that list. Runs over one demo's own rows, so it is a match
 * rating and not a career one.
 *
 * @returns {{ id: string, name: string, rating: number }|null}
 */
export function topPlayerOf(entry) {
  if (!entry?.rounds?.length) return null;
  let list;
  try {
    // aggregatePlayers keys players by `demoId:playerId`, not by id alone.
    // Passing the bare roster array left every lookup undefined and the whole
    // call throwing, so the card's rating was always blank.
    const players = new Map(
      (entry.players || []).map((p) => [`${entry.id}:${p.id}`, { name: p.name, team: p.team }])
    );
    list = aggregatePlayers(entry.rounds, players);
  } catch {
    return null;
  }
  const best = (list || []).find((p) => Number.isFinite(p?.rating));
  if (!best) return null;
  return { id: String(best.id || ''), name: String(best.name || ''), rating: best.rating };
}

/**
 * Rewrite ONLY the team names on a stored stats index, and stamp its key so it
 * is not rebuilt for the rename.
 *
 * The version fingerprint includes both team names, so a rename invalidates
 * the index — correct for one demo, catastrophic for a library-wide team
 * rescan: thousands of invalidated indexes means the next Database load
 * rebuilds them all from round files. Names are the only thing a rename
 * changes, so patch them in place for one JSON read and write per demo.
 */
export async function patchIndexTeamNames(io, user, record) {
  if (!record?.id) return false;
  const entry = await loadStoredEntry(io, user, record.id);
  if (!entry) return false;
  entry.name1 = record.team1?.name || entry.name1 || '';
  entry.name2 = record.team2?.name || entry.name2 || '';
  entry.key = versionKey(record);
  await persistEntry(io, user, entry.key, entry);
  return true;
}

export async function loadStoredEntry(io, user, demoId) {
  const file = path.join(statsDir(io.userDir(user)), `${demoId}.json`);
  const cached = memory.get(demoId);
  if (cached?.entry) {
    // An entry this function read off disk itself carries the file's mtime,
    // and is trusted only while the file still has it. Anything may rewrite
    // an index behind this cache — patchIndexTeamNames, the aim scan, a
    // reparse, a test — and handing back the parse of a file that has since
    // changed is exactly the bug a rename test caught: the heal appended the
    // OLD team name. A stat is microseconds; the parse it stands in for is
    // milliseconds to seconds. Entries put here by persistEntry carry no
    // mtime and are served as before: that path wrote the file itself.
    if (cached.mtimeMs == null) {
      remember(demoId, cached);
      return cached.entry;
    }
    const st = await fsp.stat(file).catch(() => null);
    // The size too: two writes inside the clock's tick (15 ms on Windows) share
    // an mtime, and a reparse that changed the file almost always changed its length.
    if (st && st.mtimeMs === cached.mtimeMs && (cached.size == null || st.size === cached.size)) {
      remember(demoId, cached);
      return cached.entry;
    }
    memory.delete(demoId);
    memoryBytes -= cached.bytes || 0;
  }
  try {
    const text = await fsp.readFile(file, 'utf8');
    const st = await fsp.stat(file).catch(() => null);
    const entry = JSON.parse(text);
    // Keep it. This path is what the hot store's build and heal, the aim scan
    // and every paged /stats read go through, and it used to parse the file
    // and hand it back without remembering: five people paging the library
    // at once was five full parses of every index on the one thread. The
    // cache is bounded in bytes (AIM4_STATS_MEMORY_MB), and the size is the
    // text we just read, so this costs no stringify.
    remember(demoId, {
      key: entry?.key,
      entry,
      bytes: text.length,
      mtimeMs: st ? st.mtimeMs : 0,
      size: st ? st.size : null
    });
    return entry;
  } catch {
    return null;
  }
}

/** Best-effort: a failed stamp must never cost the caller its index. */
async function stampTopPlayer(user, record, entry) {
  try {
    await setDemoTopPlayer(user, record.id, topPlayerOf(entry));
  } catch {
    /* the card loses one number; the stats themselves are unaffected */
  }
}

/**
 * Ensure the stats index exists. Never re-parses a demo — only reads round
 * JSON / tick bins already on disk.
 *
 * Role assignment is scheduled in the background so GET /stats stays fast.
 * Pass `{ roles: true }` to wait for roles (explicit refresh).
 * Pass `{ heldGun: true }` to wait for longest-held gun from this demo's ticks
 * (Performance, a player's demos). Full-library pages must not set this.
 *
 * @param {object} io  { userDir, readRoundMeta, readRoundTicks? }
 * @param {{ roles?: boolean, heldGun?: boolean, skipBackgroundEnrichment?: boolean }} [opts]
 */
export async function demoIndex(io, user, record, opts = {}) {
  if (!record || record.status !== 'ready') return null;

  const label = String(record.filename || record.mapName || record.id || 'demo');
  const emit = (phase) => {
    try {
      opts.onProgress?.({ id: record.id, current: label, phase });
    } catch {
      /* progress UI must never break indexing */
    }
  };

  const key = versionKey(record);
  let entry = await loadStoredEntry(io, user, record.id);
  const keyOk = entry && keyMatchesRecord(entry.key, record);

  if (!entry || !keyOk) {
    emit('building');
    entry = await buildIndex(io, user, record);
    await persistEntry(io, user, key, entry);
    await stampTopPlayer(user, record, entry);
    return entry;
  }
  // Backfill for demos indexed before the card carried a rating. Writes only
  // when the answer actually changes, so the listing cache is left alone.
  if (!record.topPlayer) await stampTopPlayer(user, record, entry);

  if (entry.key !== key) entry.key = key;

  if (needsPhaseEnrichment(entry)) {
    // Only explicit refresh paths pay for this here. Library pages
    // (statsPayload sets skipBackgroundEnrichment) serve the stored row as-is:
    // enrichPhases re-reads every round meta and full tick buffer of the demo,
    // and letting GET /stats do that inline turned the first page after a
    // column was added into minutes of request time — hours across a big
    // library. Stale columns backfill when the admin runs "Recalculate all
    // statistics", which is the same walk done once, off the request path.
    if (!opts.skipBackgroundEnrichment) {
      emit('rebuilding');
      await enrichPhases(io, user, entry, { roles: true });
      await persistEntry(io, user, key, entry);
      return entry;
    }
  }

  if (opts.heldGun && needsHeldGunEnrichment(entry)) {
    emit('enriching');
    await enrichHeldGun(io, user, entry);
    await persistEntry(io, user, key, entry);
  }

  if (needsTickDerivedEnrichment(entry)) {
    if (opts.roles) {
      emit('enriching');
      await enrichTickDerived(io, user, entry);
      await persistEntry(io, user, key, entry);
    } else if (!opts.skipBackgroundEnrichment) {
      scheduleTickDerivedEnrichment(io, user, record);
    }
  }

  // Clear legacy geography flags on old indexes that already have phase bags.
  if (entry.positions || entry.pz) {
    entry.positions = false;
    entry.pz = 0;
  }

  emit('ready');
  remember(record.id, { key, entry });
  return entry;
}

/**
 * Fire-and-forget after a successful parse (or import). Safe to call often.
 *
 * @param {(err: Error|null) => void} [done] called once the index has landed.
 *   The upload progress bar reports "analyzed" as its own phase, so it needs to
 *   know when this finished rather than only that it started. Failures still
 *   call back: a demo whose stats did not build is watchable, and leaving the
 *   bar stuck at "parsed" forever would be the worse outcome.
 */
export function scheduleStatsIndex(io, user, record, done) {
  if (!record || record.status !== 'ready') {
    done?.(null);
    return;
  }
  demoIndex(io, user, record)
    .then(() => done?.(null))
    .catch((err) => {
      console.warn(`[stats] index failed for ${record.id}:`, err?.message || err);
      done?.(err instanceof Error ? err : new Error(String(err)));
    });
}

/**
 * Indexes for a whole library (or a subset of it). One page at a time:
 * offset/limit cap each response at STATS_LIBRARY_PAGE so the process never
 * stringifies thousands of indexes in one go.
 *
 * @param {object} io
 * @param {string} user
 * @param {object[]} records
 * @param {string[]|null} [demoIds]
 * @param {{ offset?: number, limit?: number, onProgress?: (p: {
 *   done: number,
 *   total: number,
 *   current: string|null,
 *   phase: string,
 *   id?: string
 * }) => void, columns?: string[]|string|null }} [opts]
 * @returns {Promise<{
 *   demos: object[],
 *   total: number,
 *   offset: number,
 *   count: number,
 *   hasMore: boolean
 * }>}
 */
export async function statsPayload(io, user, records, demoIds = null, opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  // Column contract. Resolved once per request; `projectEntry` is a no-op when
  // the caller asked for everything, so the admin / charts path is unchanged.
  const contract = resolveColumns(opts.columns ?? null);
  const wanted = demoIds?.length ? new Set(demoIds) : null;
  const list = [];
  for (const record of records || []) {
    if (wanted && !wanted.has(record.id)) continue;
    list.push(record);
  }
  const libraryTotal = list.length;
  const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
  const rawLimit = Number(opts.limit);
  // What the caller asked for, then what the response can actually carry. The
  // second is the real cap (see STATS_PAGE_BYTES); the first only ever narrows.
  const asked =
    Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : list.length || STATS_LIBRARY_PAGE;
  const candidates = list.slice(offset, offset + asked);
  const limit = demosPerPage(candidates, contract.bytesPerRound);
  const page = candidates.slice(0, limit);
  const total = page.length;
  onProgress?.({
    done: 0,
    total,
    offset,
    libraryTotal,
    current: null,
    phase: 'start'
  });

  const demos = [];
  let done = 0;
  // A page is one or two small file reads per demo (sidecar or full JSON), and
  // doing them one await at a time made page latency the sum of every seek on
  // the volume. A few readers keep the disk busy; results merge back in page
  // order below, so the response is byte-identical to the serial loop's.
  const PAGE_READ_CONCURRENCY = 4;
  const results = new Array(page.length);
  let cursor = 0;
  const loadOne = async (record) => {
    const label = String(record.filename || record.mapName || record.id || 'demo');
    onProgress?.({
      done,
      total,
      offset,
      libraryTotal,
      current: label,
      phase: 'loading',
      id: record.id
    });
    // Fast path: a columnar sidecar built from the current JSON lets this read
    // touch only the contract's columns instead of parsing the whole index.
    // It declines (returns null) whenever anything looks stale, so the slow
    // path below stays the authority — and refreshes the sidecar as it goes.
    let entry = null;
    let fromSidecar = false;
    if (!contract.all && contract.worthColumnar) {
      const wantsHeldGun = contract.groups.includes('heldGun');
      const cached = await readColumnar(io, user, record.id, contract.groups, {
        // heldGun is enriched on demand by the slow path; a sidecar written
        // before that ran must not stand in for it.
        require: wantsHeldGun ? ['heldGun'] : []
      });
      // The sidecar tracks its JSON, but the JSON must also still describe this
      // record — a rename or reparse changes the key without touching columns.
      if (cached && keyMatchesRecord(cached.key, record)) {
        entry = cached;
        fromSidecar = true;
      }
    }

    if (!entry) {
      entry = await demoIndex(io, user, record, {
        skipBackgroundEnrichment: true,
        heldGun: Boolean(wanted && contract.groups.includes('heldGun') && !contract.all),
        onProgress: (p) =>
          onProgress?.({
            done,
            total,
            offset,
            libraryTotal,
            current: p.current || label,
            phase: p.phase || 'loading',
            id: p.id || record.id
          })
      });
      // Refresh the sidecar off the entry we just paid full price for, so the
      // next request on any contract reads columns instead of the whole file.
      if (entry) void writeColumnar(io, user, record.id, entry);
    }
    done += 1;
    onProgress?.({
      done,
      total,
      offset,
      libraryTotal,
      current: label,
      phase: 'ready',
      id: record.id
    });
    return entry ? (fromSidecar ? entry : projectEntry(entry, contract)) : null;
  };
  const readers = Array.from(
    { length: Math.max(1, Math.min(PAGE_READ_CONCURRENCY, page.length)) },
    async () => {
      while (cursor < page.length) {
        const idx = cursor++;
        results[idx] = await loadOne(page[idx]);
        // A miss is a sync JSON.parse of up to several MB, and four readers
        // back to back held the loop for a visible hiccup on every live
        // request: rounds not loading in the viewer while somebody else's
        // Database page was being served. One setImmediate per demo costs
        // microseconds and lets a tick request through between parses.
        await yieldEventLoop();
      }
    }
  );
  await Promise.all(readers);
  for (const entry of results) if (entry) demos.push(entry);
  const next = offset + page.length;
  return {
    demos,
    total: libraryTotal,
    offset,
    count: demos.length,
    hasMore: next < libraryTotal,
    // What the client actually holds. The cache keys reuse off this, and
    // `ratingReady: false` is the client's signal not to render A4R from it.
    columns: contract.groups,
    ratingReady: contract.ratingReady
  };
}

/**
 * Walk every ready demo and rebuild or enrich stats indexes that are missing
 * or behind STATS_VERSION (PRW / possession / swing, etc.).
 *
 * @param {object} io
 * @param {string} user
 * @param {object[]} records  from listDemos
 * @param {{ force?: boolean }} [opts]  force=true drops existing indexes first
 * @returns {Promise<{
 *   total: number,
 *   ready: number,
 *   built: number,
 *   enriched: number,
 *   current: number,
 *   failed: number,
 *   errors: Array<{ id: string, filename?: string, error: string }>
 * }>}
 */
export async function refreshLibraryStats(io, user, records, { force = false, onProgress = null } = {}) {
  const ready = (records || []).filter((r) => (r.status || 'ready') === 'ready');
  const report = {
    total: (records || []).length,
    ready: ready.length,
    built: 0,
    enriched: 0,
    current: 0,
    failed: 0,
    errors: []
  };

  const emit = (done, current = null) => {
    if (typeof onProgress !== 'function') return;
    onProgress({
      done,
      total: ready.length,
      percent: ready.length ? Math.round((done / ready.length) * 100) : 100,
      current
    });
  };

  emit(0, null);

  let i = 0;
  for (const record of ready) {
    emit(i, record.filename || record.id || null);
    try {
      if (force) await forgetDemoIndex(io, user, record.id);

      const before = force ? null : await loadStoredEntry(io, user, record.id);
      const keyOk = before && keyMatchesRecord(before.key, record);
      const wasMissing = !before || !keyOk;
      const wasStale = Boolean(
        before &&
          keyOk &&
          (needsPhaseEnrichment(before) || needsTickDerivedEnrichment(before))
      );

      const entry = await demoIndex(io, user, record, { roles: true });
      if (!entry) {
        report.failed++;
        report.errors.push({
          id: record.id,
          filename: record.filename,
          error: 'No stats index produced.'
        });
        i++;
        continue;
      }

      if (wasMissing || force) report.built++;
      else if (wasStale) report.enriched++;
      else report.current++;
    } catch (err) {
      report.failed++;
      report.errors.push({
        id: record.id,
        filename: record.filename,
        error: err?.message || String(err)
      });
    }
    i++;
  }

  emit(ready.length, null);
  return report;
}

/**
 * Patch only the chosen field groups on every ready demo's stored stats index.
 *
 * Reads round meta + tick bins already on disk (the same material that came
 * out of .aim4replay / parse). Does not drop the index, does not reparse
 * demos, and leaves unselected columns alone.
 *
 * @param {object} io
 * @param {string} user
 * @param {object[]} records
 * @param {{ fields: string[], onProgress?: Function }} opts
 */
export async function refreshLibraryFields(io, user, records, { fields, onProgress = null } = {}) {
  const selected = normalizeStatsFields(fields);
  if (!selected.length) {
    throw new Error('Select at least one stats field to patch.');
  }

  const ready = (records || []).filter((r) => (r.status || 'ready') === 'ready');
  const report = {
    total: (records || []).length,
    ready: ready.length,
    updated: 0,
    built: 0,
    skipped: 0,
    failed: 0,
    fields: selected,
    errors: []
  };

  const emit = (done, current = null) => {
    if (typeof onProgress !== 'function') return;
    onProgress({
      done,
      total: ready.length,
      percent: ready.length ? Math.round((done / ready.length) * 100) : 100,
      current
    });
  };

  emit(0, null);

  let i = 0;
  for (const record of ready) {
    emit(i, record.filename || record.id || null);
    try {
      const key = versionKey(record);
      let entry = await loadStoredEntry(io, user, record.id);
      let built = false;
      if (!entry || !keyMatchesRecord(entry.key, record)) {
        // No usable index yet: build once, then the selected fields are already
        // covered by the full pass.
        entry = await demoIndex(io, user, record, { roles: true });
        built = true;
      }
      if (!entry?.rounds?.length) {
        report.skipped++;
        i++;
        continue;
      }

      if (!built) {
        await enrichPhases(io, user, entry, {
          roles: selected.includes('roles'),
          fields: selected
        });
        entry.key = key;
        await persistEntry(io, user, key, entry);
        report.updated++;
      } else {
        report.built++;
      }
    } catch (err) {
      report.failed++;
      report.errors.push({
        id: record.id,
        filename: record.filename,
        error: err?.message || String(err)
      });
    }
    i++;
  }

  emit(ready.length, null);
  return report;
}

/**
 * Measure the aim MOTION half for one demo, from round files already on disk.
 *
 * The narrowest possible pass: one column, one demo, no reparse, and no other
 * field touched. That is what lets it run in the background against a live
 * library (see replays/aimScan.js) — a demo it has not reached yet keeps
 * serving the outcome-only Aim rating it already served, and one it has
 * finished starts serving the blended one, with nothing in between.
 *
 * Nothing here is lazy-repaired on a page view on purpose. `enrichPhases`
 * heals missing columns when GET /stats walks a stale demo, which is right for
 * a column that costs a JSON read and wrong for one that costs every tick of
 * every round: that is the shape of the 30-minute table build this codebase
 * has already paid for once.
 *
 * @param {object} io
 * @param {string} user
 * @param {object} record  one listDemos record
 * @param {{ force?: boolean }} [opts]  force re-measures an already-current demo
 * @returns {Promise<{ state: 'updated'|'current'|'skipped', rounds: number, reason?: string }>}
 */
export async function refreshAimMotion(io, user, record, { force = false } = {}) {
  const entry = await loadStoredEntry(io, user, record.id);
  if (!entry?.rounds?.length) {
    // Never indexed, or indexed to nothing. Building one is a full stats pass
    // and is not this function's job: the enrichment tools own that.
    return { state: 'skipped', rounds: 0, reason: 'no stats index' };
  }
  if (!keyMatchesRecord(entry.key, record)) {
    return { state: 'skipped', rounds: 0, reason: 'index is for different demo bytes' };
  }
  if (!force && entry.a2v === AIM_MOTION_VERSION) {
    return { state: 'current', rounds: entry.rounds.length };
  }
  if (typeof io.readRoundTicks !== 'function') {
    return { state: 'skipped', rounds: 0, reason: 'no tick storage' };
  }

  const networks = new Map();
  let measured = 0;

  for (const row of entry.rounds) {
    let meta = null;
    try {
      meta = await io.readRoundMeta(user, row.f);
    } catch {
      meta = null;
    }
    if (!meta) {
      // Terminal, exactly as applyInertPhaseDefaults is terminal: a round whose
      // meta cannot be read must end up with a value, or the entry never
      // reaches AIM_MOTION_VERSION and the scan revisits this demo forever.
      row.a2 = null;
      continue;
    }
    meta.map = meta.map || row.m || entry.map || '';

    let tickBuffer = null;
    try {
      tickBuffer = await io.readRoundTicks(user, row.f, 1);
    } catch {
      tickBuffer = null;
    }
    if (!tickBuffer) {
      row.a2 = null;
      continue;
    }

    const mapCode = meta.map;
    if (mapCode && !networks.has(mapCode)) {
      networks.set(mapCode, await loadMapNetwork(io, mapCode));
    }
    let visionBlockAt = null;
    try {
      const network = mapCode ? networks.get(mapCode) : null;
      if (network) visionBlockAt = getVisionLayerTests(network, mapCode).visionBlockAt;
    } catch {
      visionBlockAt = null;
    }

    try {
      row.a2 = aimMotionFromRound(meta, tickBuffer, { visionBlockAt });
      measured += 1;
    } catch {
      row.a2 = null;
    }
    // One round at a time, with the loop released in between. A demo is
    // twenty-odd megabytes of ticks and this is a background pass: holding the
    // thread through all of it is the whole failure mode being avoided.
    await yieldEventLoop();
  }

  entry.a2v = AIM_MOTION_VERSION;
  await persistEntry(io, user, entry.key, entry);
  return { state: 'updated', rounds: measured };
}

/**
 * Bring one demo's kill reasons up to date: `row.kr` on every round, the facts
 * sidecar, `entry.kxv` / `entry.krv`.
 *
 * Facts current but rules changed: re-classify from the sidecar, no ticks read.
 * Facts missing or from an older walk: walk the ticks. Run by the background
 * scan beside the aim motion pass (aimScan.js), never on a page view.
 */
export async function refreshKillReasons(io, user, record, { force = false } = {}) {
  const entry = await loadStoredEntry(io, user, record.id);
  if (!entry?.rounds?.length) return { state: 'skipped', rounds: 0, reason: 'no stats index' };
  if (!keyMatchesRecord(entry.key, record)) {
    return { state: 'skipped', rounds: 0, reason: 'index is for different demo bytes' };
  }
  const factsCurrent = entry.kxv === KILL_FACTS_VERSION;
  if (!force && factsCurrent && entry.krv === KILL_RULES_VERSION) {
    return { state: 'current', rounds: entry.rounds.length };
  }

  if (!force && factsCurrent) {
    const stored = await readKillFacts(io, user, record.id);
    if (stored) {
      for (const row of entry.rounds) row.kr = killCodesFromFacts(stored[row.f]);
      entry.krv = KILL_RULES_VERSION;
      await persistEntry(io, user, entry.key, entry);
      return { state: 'updated', rounds: entry.rounds.length };
    }
  }

  if (typeof io.readRoundTicks !== 'function') {
    return { state: 'skipped', rounds: 0, reason: 'no tick storage' };
  }
  const controlCache = new Map();
  const facts = {};
  let measured = 0;
  for (const row of entry.rounds) {
    let meta = null;
    try {
      meta = await io.readRoundMeta(user, row.f);
    } catch {
      meta = null;
    }
    let tickBuffer = null;
    if (meta) {
      try {
        tickBuffer = await io.readRoundTicks(user, row.f, 1);
      } catch {
        tickBuffer = null;
      }
    }
    let track = null;
    try {
      track = tickBuffer ? new TickTrack(tickBuffer) : null;
    } catch {
      track = null;
    }
    if (!meta || !track) {
      // Terminal, like the aim pass: a round that cannot be read is stamped
      // with nothing, or the demo would be revisited forever.
      row.kr = null;
      continue;
    }
    meta.map = meta.map || row.m || entry.map || '';
    let network = null;
    try {
      network = await ensureMapControl(io, meta.map, controlCache);
    } catch {
      network = null;
    }
    facts[row.f] = applyKillReasonFields(row, meta, track, network);
    measured += 1;
    await yieldEventLoop();
  }
  await writeKillFacts(io, user, record.id, facts);
  entry.kxv = KILL_FACTS_VERSION;
  entry.krv = KILL_RULES_VERSION;
  await persistEntry(io, user, entry.key, entry);
  return { state: 'updated', rounds: measured };
}

/**
 * Bring one demo's APM up to date: `row.ap` on every round, `entry.apv`.
 *
 * Run by the background scan beside the aim motion and kill reasons passes
 * (aimScan.js), never on a page view: it reads every tick of every round and
 * re-finds the duels, which is the expensive half of a stats build.
 */
export async function refreshApm(io, user, record, { force = false } = {}) {
  const entry = await loadStoredEntry(io, user, record.id);
  if (!entry?.rounds?.length) return { state: 'skipped', rounds: 0, reason: 'no stats index' };
  if (!keyMatchesRecord(entry.key, record)) {
    return { state: 'skipped', rounds: 0, reason: 'index is for different demo bytes' };
  }
  if (!force && entry.apv === APM_VERSION) return { state: 'current', rounds: entry.rounds.length };
  if (typeof io.readRoundTicks !== 'function') {
    return { state: 'skipped', rounds: 0, reason: 'no tick storage' };
  }
  const controlCache = new Map();
  let measured = 0;
  for (const row of entry.rounds) {
    let meta = null;
    try {
      meta = await io.readRoundMeta(user, row.f);
    } catch {
      meta = null;
    }
    let tickBuffer = null;
    if (meta) {
      try {
        tickBuffer = await io.readRoundTicks(user, row.f, 1);
      } catch {
        tickBuffer = null;
      }
    }
    let track = null;
    try {
      track = tickBuffer ? new TickTrack(tickBuffer) : null;
    } catch {
      track = null;
    }
    if (!meta || !track) {
      // Terminal, like the other passes: an unreadable round is stamped with
      // nothing, or the demo would be revisited forever.
      row.ap = null;
      continue;
    }
    meta.map = meta.map || row.m || entry.map || '';
    let network = null;
    try {
      network = await ensureMapControl(io, meta.map, controlCache);
    } catch {
      network = null;
    }
    applyApmFields(row, meta, tickBuffer, duelEpisodes(meta, track, network));
    measured += 1;
    await yieldEventLoop();
  }
  entry.apv = APM_VERSION;
  await persistEntry(io, user, entry.key, entry);
  return { state: 'updated', rounds: measured };
}

/**
 * Bring one demo's dominance up to date: `row.dom` on every round,
 * `entry.domv`. Before this the admin "Patch selected fields" pass was the only
 * way an older demo got one, so most of a library sat at "-". Coarse ticks
 * only (SCAN_STRIDE), a small part of what the APM pass reads.
 */
export async function refreshDominance(io, user, record, { force = false } = {}) {
  const entry = await loadStoredEntry(io, user, record.id);
  if (!entry?.rounds?.length) return { state: 'skipped', rounds: 0, reason: 'no stats index' };
  if (!keyMatchesRecord(entry.key, record)) {
    return { state: 'skipped', rounds: 0, reason: 'index is for different demo bytes' };
  }
  if (!force && entry.domv === DOMINANCE_VERSION) return { state: 'current', rounds: entry.rounds.length };
  if (typeof io.readRoundTicks !== 'function') {
    return { state: 'skipped', rounds: 0, reason: 'no tick storage' };
  }
  let measured = 0;
  for (const row of entry.rounds) {
    let meta = null;
    try {
      meta = await io.readRoundMeta(user, row.f);
    } catch {
      meta = null;
    }
    if (!meta) {
      row.dom = null;
      continue;
    }
    meta.map = meta.map || row.m || entry.map || '';
    await applyDominanceField(io, user, row, meta);
    measured += 1;
    await yieldEventLoop();
  }
  entry.domv = DOMINANCE_VERSION;
  await persistEntry(io, user, entry.key, entry);
  return { state: 'updated', rounds: measured };
}

/** Has this demo's stored index already been measured at the current version? */
export async function hasAimMotion(io, user, demoId) {
  const entry = await loadStoredEntry(io, user, demoId);
  return entry?.a2v === AIM_MOTION_VERSION;
}

/**
 * Walk every ready demo and recompute Autocoach / Database roles from tick
 * player positions only. Does not rebuild kill bags, PRW, possession, or other
 * stats fields — only reads .bin tick tracks for x/y samples.
 *
 * @param {object} io
 * @param {string} user
 * @param {object[]} records
 * @param {{ onProgress?: Function }} [opts]
 */
export async function refreshLibraryPositions(io, user, records, { onProgress = null } = {}) {
  const ready = (records || []).filter((r) => (r.status || 'ready') === 'ready');
  const report = {
    total: (records || []).length,
    ready: ready.length,
    updated: 0,
    skipped: 0,
    failed: 0,
    errors: []
  };

  const emit = (done, current = null) => {
    if (typeof onProgress !== 'function') return;
    onProgress({
      done,
      total: ready.length,
      percent: ready.length ? Math.round((done / ready.length) * 100) : 100,
      current
    });
  };

  emit(0, null);

  let i = 0;
  for (const record of ready) {
    emit(i, record.filename || record.id || null);
    try {
      const key = versionKey(record);
      let entry = await loadStoredEntry(io, user, record.id);
      if (!entry || !keyMatchesRecord(entry.key, record)) {
        // No compact index yet — build once so roles have a home, then roles
        // are already included from ticks inside buildIndex.
        entry = await demoIndex(io, user, record, { roles: true });
        if (!entry) {
          report.failed++;
          report.errors.push({
            id: record.id,
            filename: record.filename,
            error: 'No stats index produced.'
          });
        } else {
          report.updated++;
        }
        i++;
        continue;
      }

      if (!entry.rounds?.length) {
        report.skipped++;
        i++;
        continue;
      }

      // Drop cached roles so the forced walk always rewrites them.
      entry.roles = { v: 0, maps: {} };
      await enrichTickDerived(io, user, entry, { forceRoles: true });
      entry.key = key;
      await persistEntry(io, user, key, entry);
      report.updated++;
    } catch (err) {
      report.failed++;
      report.errors.push({
        id: record.id,
        filename: record.filename,
        error: err?.message || String(err)
      });
    }
    i++;
  }

  emit(ready.length, null);
  return report;
}

/**
 * Re-tag every round in the library against the round library.
 *
 * Separate from the full stats rebuild because it is the pass people will run
 * most often: the definitions are edited, or a map gets painted, or a utility
 * spot is finally named, and none of that touches kills, PRW or possession.
 * Existing tags are dropped first, so this is always a fresh read rather than
 * a backfill of whatever happens to be missing.
 *
 * @param {object} io
 * @param {string} user
 * @param {object[]} records  from listDemos
 * @returns {Promise<{
 *   total: number, ready: number, scanned: number, skipped: number,
 *   rounds: number, tagged: number, maps: Record<string, number>,
 *   failed: number, errors: Array<{ id: string, filename?: string, error: string }>
 * }>}
 */
export async function refreshLibraryRoundTags(io, user, records, { onProgress = null } = {}) {
  const ready = (records || []).filter((r) => (r.status || 'ready') === 'ready');
  const report = {
    total: (records || []).length,
    ready: ready.length,
    scanned: 0,
    skipped: 0,
    rounds: 0,
    tagged: 0,
    /** Rounds tagged per map, so an unpainted map shows up as a zero. */
    maps: {},
    failed: 0,
    errors: []
  };

  const emit = (done, current = null) => {
    if (typeof onProgress !== 'function') return;
    onProgress({
      done,
      total: ready.length,
      percent: ready.length ? Math.round((done / ready.length) * 100) : 100,
      current
    });
  };

  emit(0, null);

  let i = 0;
  for (const record of ready) {
    emit(i, record.filename || record.id || null);
    try {
      const key = versionKey(record);
      let entry = await loadStoredEntry(io, user, record.id);
      if (!entry || !keyMatchesRecord(entry.key, record)) {
        entry = await demoIndex(io, user, record, { roles: true });
      }
      if (!entry?.rounds?.length) {
        report.skipped++;
        i++;
        continue;
      }
      const library = entry.rounds.filter((r) => hasRoundLibrary(r.m));
      if (!library.length) {
        report.skipped++;
        i++;
        continue;
      }
      for (const row of library) row.rl = null;
      await enrichTickDerived(io, user, entry);
      for (const row of library) {
        report.rounds++;
        const tags = [...rowTags(row, 'T'), ...rowTags(row, 'CT')].filter(
          (t) => t.k !== 'default'
        );
        if (tags.length) report.tagged++;
        report.maps[row.m] = (report.maps[row.m] || 0) + (tags.length ? 1 : 0);
      }
      entry.key = key;
      await persistEntry(io, user, key, entry);
      report.scanned++;
    } catch (err) {
      report.failed++;
      report.errors.push({
        id: record.id,
        filename: record.filename,
        error: err?.message || String(err)
      });
    }
    i++;
  }

  emit(ready.length, null);
  return report;
}

/**
 * Recompute Rating 3.0 across the whole library.
 *
 * The rating is derived at query time from fields the index already stores
 * (the kill timeline, per-player equipment value, economy, swing), so nothing
 * has to be reparsed: what this pass does is make sure every demo actually has
 * those fields, and re-stamp the rating cached on each demo card, which is the
 * one place a stale number would survive a formula change.
 *
 * @param {object} io
 * @param {string} user
 * @param {object[]} records  from listDemos
 * @returns {Promise<{
 *   total: number, ready: number, rated: number, enriched: number,
 *   skipped: number, failed: number, topPlayers: number,
 *   errors: Array<{ id: string, filename?: string, error: string }>
 * }>}
 */
export async function refreshLibraryRatings(io, user, records, { onProgress = null } = {}) {
  const ready = (records || []).filter((r) => (r.status || 'ready') === 'ready');
  const report = {
    total: (records || []).length,
    ready: ready.length,
    rated: 0,
    enriched: 0,
    skipped: 0,
    failed: 0,
    topPlayers: 0,
    errors: []
  };

  const emit = (done, current = null) => {
    if (typeof onProgress !== 'function') return;
    onProgress({
      done,
      total: ready.length,
      percent: ready.length ? Math.round((done / ready.length) * 100) : 100,
      current
    });
  };

  emit(0, null);

  let i = 0;
  for (const record of ready) {
    emit(i, record.filename || record.id || null);
    try {
      const key = versionKey(record);
      let entry = await loadStoredEntry(io, user, record.id);
      const keyOk = entry && keyMatchesRecord(entry.key, record);

      if (!entry || !keyOk) {
        entry = await demoIndex(io, user, record, { roles: false });
        if (entry) report.enriched++;
      } else if (needsPhaseEnrichment(entry)) {
        // Missing the kill timeline or equipment values: fill them in, which is
        // a walk of round files already on disk rather than a reparse.
        await enrichPhases(io, user, entry, { roles: false });
        entry.key = key;
        await persistEntry(io, user, key, entry);
        report.enriched++;
      }

      if (!entry?.rounds?.length) {
        report.skipped++;
        i++;
        continue;
      }

      const top = topPlayerOf(entry);
      if (top) {
        await setDemoTopPlayer(user, record.id, top);
        report.topPlayers++;
      }
      report.rated++;
    } catch (err) {
      report.failed++;
      report.errors.push({
        id: record.id,
        filename: record.filename,
        error: err?.message || String(err)
      });
    }
    i++;
  }

  emit(ready.length, null);
  return report;
}

/** Drop a demo's index when the demo goes. */
export async function forgetDemoIndex(io, user, demoId) {
  memoryBytes -= memory.get(demoId)?.bytes || 0;
  memory.delete(demoId);
  try {
    await fsp.rm(path.join(statsDir(io.userDir(user)), `${demoId}.json`), { force: true });
    await forgetColumnar(io, user, demoId);
  } catch {
    /* nothing cached */
  }
}

/** @deprecated Painted networks are gone — always false. */
export function needsPositionAnalysis(_entry, _network) {
  return false;
}
