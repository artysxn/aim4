// ---------------------------------------------------------------------------
// Pattern records: the part of one round a Pattern Finder search reads, and
// the one evaluator that answers a query against it.
//
// A query is a question about a round: WHAT (a player in an area, a duel in
// it, the first duel in it, utility landing in it), WHO (anyone, named
// players, N at once), WHEN (a phase, a stretch of the clock, how many were
// alive) and WHERE (the drawn area). The answer is per team: the phases in
// which a player of team 1, and of team 2, did it. The round's own conditions
// (won, the opening, the buys, the side) are known to the page from the round
// row and are applied to those team answers there.
//
// A search used to download every candidate round's meta (JSON, ~3 KB even
// projected) and its stride-100 tick pass (~11.6 KB), then test each window in
// the browser. Almost all of that is waste: the predicates read the phase
// bounds, the kills, where each grenade landed, and x/y/alive per player per
// coarse row. A record keeps exactly that, ~5 KB, so the server can keep a
// whole map of them in memory and answer a search with a few bytes a round.
//
// The same evaluator runs on both sides. The server answers searches from
// stored records; the browser's fallback path (no endpoint, or map control,
// which needs the full packs anyway) builds a record from the pack it already
// downloaded. One implementation, so the two can never disagree.
//
// Pure: no DOM, no fetch, no Node APIs. The server imports it.
// ---------------------------------------------------------------------------

import { phaseAtTick, phaseBounds } from '../coach/roundPhases.js';
import { HEADER_BYTES, PLAYER_SLOTS, RECORD_BYTES, POS_SCALE, readHeader } from '../shared/tickFormat.js';
import { pointInPiece } from '../zones/zoneGeom.js';

export const PATTERN_RECORD_MAGIC = 0x52503441; // "A4PR"
/** 2: each id's team, and a grenade's tick is its throw (was its detonation). */
export const PATTERN_RECORD_VERSION = 2;

/** Phase bit masks, as the server answers them. */
export const PHASE_BIT = { early: 1, mid: 2, late: 4 };
export const PHASES = ['early', 'mid', 'late'];

/** The live round on the clock: 1:55. Shape windows are elapsed seconds. */
export const SHAPE_WINDOW_MAX_SECONDS = 115;

/** Utility toggles used by Pattern Finder (and grenade_in matching). */
export const UTIL_KEYS = ['smoke', 'molotov', 'flash', 'he'];

const UTIL_KEY = {
  smokegrenade: 'smoke',
  molotov: 'molotov',
  incgrenade: 'molotov',
  firebomb: 'molotov',
  inferno: 'molotov',
  flashbang: 'flash',
  hegrenade: 'he'
};

/** Utility key codes in a record. 0 is a grenade of no known kind. */
const UTIL_CODE = { smoke: 1, molotov: 2, flash: 3, he: 4 };
const UTIL_OF_CODE = [null, 'smoke', 'molotov', 'flash', 'he'];

/** An event participant that is not a string id: equal to nobody. */
const NOBODY = -2;
/** The id a window names when the round has never heard of it. */
export const UNKNOWN_ID = -1;

/** @param {string|undefined} type */
export function utilKeyForType(type) {
  const t = String(type || '')
    .toLowerCase()
    .replace(/^weapon_/, '');
  return UTIL_KEY[t] || null;
}

/**
 * Optional per-shape / global time window, in seconds since the round went
 * live. Absent means the whole round; a full-span window is stored as absent
 * so "cleared the slider" and "never touched it" are the same shape.
 */
export function sanitizeWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const from = Number(raw.from);
  const to = Number(raw.to);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  const lo = Math.max(0, Math.min(SHAPE_WINDOW_MAX_SECONDS, Math.min(from, to)));
  const hi = Math.max(0, Math.min(SHAPE_WINDOW_MAX_SECONDS, Math.max(from, to)));
  if (hi <= lo) return null;
  if (lo === 0 && hi === SHAPE_WINDOW_MAX_SECONDS) return null;
  return { from: lo, to: hi };
}

/**
 * The utility types one grenade selection is about: a snapshot of the
 * switches when it was drawn. All four on is "any grenade"; none on is coerced
 * to all on. null ⇒ the selection has none of its own (not a grenade
 * selection, or drawn before selections carried them).
 * @returns {Record<string, boolean>|null}
 */
export function sanitizeShapeUtility(raw, feature) {
  if (feature !== 'grenade_in' || !raw || typeof raw !== 'object') return null;
  let on = UTIL_KEYS.filter((k) => raw[k] === true);
  if (!on.length) on = [...UTIL_KEYS];
  const out = {};
  for (const k of UTIL_KEYS) out[k] = on.includes(k);
  return out;
}

/** True when at least one util type is turned off. */
export function utilityIsNarrow(u) {
  if (!u || typeof u !== 'object') return false;
  return UTIL_KEYS.some((k) => u[k] === false);
}

// ---- building ---------------------------------------------------------------

function openingKillIndex(kills, teamOf) {
  const order = kills.map((k, i) => i);
  // Stable, exactly as the per-window predicate sorted a copy of the list.
  order.sort((a, b) => (kills[a].tick || 0) - (kills[b].tick || 0));
  for (const i of order) {
    const k = kills[i];
    const at = teamOf.get(k.attacker);
    const vt = teamOf.get(k.victim);
    if (!at || !vt || at === vt) continue;
    return i;
  }
  return -1;
}

const finiteOrNaN = (v) => (Number.isFinite(v) ? v : NaN);

/**
 * The record of one round, as an object, straight from its meta and (optional)
 * tick buffer. `ticks` is any stride; the evaluator divides by its own stride.
 */
export function recordFromRound(meta, ticks = null) {
  const bounds = phaseBounds(meta);
  const ids = [];
  const idIndex = new Map();
  const intern = (id) => {
    // A window never names an empty id, so neither does a record.
    if (typeof id !== 'string' || !id) return NOBODY;
    let i = idIndex.get(id);
    if (i === undefined) {
      i = ids.length;
      ids.push(id);
      idIndex.set(id, i);
    }
    return i;
  };

  // slotOf() took the FIRST player entry with the id; the team map took the
  // last. Both are kept that way.
  const firstSlot = new Map();
  for (const p of meta.players || []) {
    const i = intern(p?.id);
    if (i < 0 || firstSlot.has(i)) continue;
    const slot = p.slot;
    firstSlot.set(i, slot == null || !(Number(slot) >= 0) ? -1 : Number(slot));
  }
  const teamOf = new Map((meta.players || []).map((p) => [p.id, p.team]));

  const rawKills = meta.events?.kills || [];
  const nk = rawKills.length;
  const kTick = new Float64Array(nk);
  const kAtt = new Int16Array(nk);
  const kVic = new Int16Array(nk);
  const kX = new Float64Array(nk);
  const kY = new Float64Array(nk);
  for (let i = 0; i < nk; i++) {
    const k = rawKills[i] || {};
    kTick[i] = Number(k.tick || 0);
    kAtt[i] = intern(k.attacker);
    kVic[i] = intern(k.victim);
    // `Number.isFinite`, not `Number()`: a death position is only trusted
    // when it is a real number on the event.
    kX[i] = finiteOrNaN(k.x);
    kY[i] = finiteOrNaN(k.y);
  }
  const open = nk ? openingKillIndex(rawKills.map((k) => k || {}), teamOf) : -1;

  const rawNades = meta.events?.grenades || [];
  const ng = rawNades.length;
  const gPl = new Int16Array(ng);
  const gKey = new Uint8Array(ng);
  const gTick = new Float64Array(ng);
  const gX = new Float64Array(ng);
  const gY = new Float64Array(ng);
  for (let i = 0; i < ng; i++) {
    const g = rawNades[i] || {};
    gPl[i] = intern(g.player);
    const key = utilKeyForType(g.type);
    gKey[i] = key ? UTIL_CODE[key] : 0;
    // When it was THROWN: "a smoke in this stretch of the clock" means one
    // thrown in it, not one still hanging there.
    gTick[i] = Number(g.throwTick ?? g.detonateTick);
    gX[i] = Number(g.at?.x);
    gY[i] = Number(g.at?.y);
  }

  const slots = new Int16Array(ids.length).fill(-1);
  for (const [i, s] of firstSlot) slots[i] = Math.min(32767, s);
  // 1 or 2, the seat a round row's winner and buys are named by; 0 for an id
  // that is only an event participant (not on the round's roster).
  const team = new Uint8Array(ids.length);
  for (let i = 0; i < ids.length; i++) {
    const t = Number(teamOf.get(ids[i]));
    team[i] = t === 1 || t === 2 ? t : 0;
  }

  const rec = {
    hasTicks: false,
    mtr: Number(meta.tickRate || 64),
    fe: bounds.freezeEndTick,
    mid: bounds.midStartTick,
    late: bounds.lateStartTick,
    end: bounds.endTick,
    firstTick: 0,
    stride: 1,
    rows: 0,
    htr: 0,
    ids,
    idIndex,
    slots,
    team,
    kTick,
    kAtt,
    kVic,
    kX,
    kY,
    open,
    gPl,
    gKey,
    gTick,
    gX,
    gY,
    px: new Int16Array(0),
    py: new Int16Array(0),
    alive: new Uint8Array(0)
  };

  const view =
    ticks instanceof DataView
      ? ticks
      : ticks instanceof ArrayBuffer
        ? new DataView(ticks)
        : ArrayBuffer.isView(ticks)
          ? new DataView(ticks.buffer, ticks.byteOffset, ticks.byteLength)
          : null;
  if (view) {
    let header = null;
    try {
      header = view.byteLength >= HEADER_BYTES ? readHeader(view) : null;
    } catch {
      header = null;
    }
    if (header) {
      // Only rows the buffer actually holds: a read past them threw before.
      const held = Math.max(0, Math.floor((view.byteLength - HEADER_BYTES) / (RECORD_BYTES * PLAYER_SLOTS)));
      const rows = Math.min(header.tickCount, held);
      const n = rows * PLAYER_SLOTS;
      const px = new Int16Array(n);
      const py = new Int16Array(n);
      const alive = new Uint8Array(n);
      for (let e = 0; e < n; e++) {
        const o = HEADER_BYTES + e * RECORD_BYTES;
        px[e] = view.getInt16(o, true);
        py[e] = view.getInt16(o + 2, true);
        alive[e] = view.getUint8(o + 13) & 1;
      }
      rec.hasTicks = true;
      rec.firstTick = header.firstTick;
      rec.stride = header.stride;
      rec.rows = rows;
      rec.htr = header.tickRate;
      rec.px = px;
      rec.py = py;
      rec.alive = alive;
    }
  }
  return rec;
}

// ---- bytes ------------------------------------------------------------------

const enc = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const dec = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

/** Serialize a record object. */
export function encodePatternRecord(rec) {
  const idBytes = rec.ids.map((s) => enc.encode(s));
  const nk = rec.kTick.length;
  const ng = rec.gTick.length;
  const ne = rec.px.length;
  const size =
    64 +
    idBytes.reduce((a, b) => a + 2 + b.length, 0) +
    rec.ids.length * 3 +
    4 +
    nk * 28 +
    2 +
    ng * 28 +
    ne * 5;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  let o = 0;
  v.setUint32(o, PATTERN_RECORD_MAGIC, true);
  v.setUint16(o + 4, PATTERN_RECORD_VERSION, true);
  v.setUint16(o + 6, rec.hasTicks ? 1 : 0, true);
  v.setFloat64(o + 8, rec.mtr, true);
  v.setFloat64(o + 16, rec.fe, true);
  v.setFloat64(o + 24, rec.mid, true);
  v.setFloat64(o + 32, rec.late, true);
  v.setFloat64(o + 40, rec.end, true);
  v.setInt32(o + 48, rec.firstTick, true);
  v.setUint32(o + 52, rec.stride, true);
  v.setUint32(o + 56, rec.rows, true);
  v.setUint16(o + 60, rec.htr, true);
  v.setUint16(o + 62, rec.ids.length, true);
  o = 64;
  for (const b of idBytes) {
    v.setUint16(o, b.length, true);
    out.set(b, o + 2);
    o += 2 + b.length;
  }
  for (let i = 0; i < rec.ids.length; i++, o += 2) v.setInt16(o, rec.slots[i], true);
  for (let i = 0; i < rec.ids.length; i++, o++) out[o] = rec.team[i];
  v.setUint16(o, nk, true);
  v.setInt16(o + 2, rec.open, true);
  o += 4;
  for (let i = 0; i < nk; i++, o += 28) {
    v.setFloat64(o, rec.kTick[i], true);
    v.setInt16(o + 8, rec.kAtt[i], true);
    v.setInt16(o + 10, rec.kVic[i], true);
    v.setFloat64(o + 12, rec.kX[i], true);
    v.setFloat64(o + 20, rec.kY[i], true);
  }
  v.setUint16(o, ng, true);
  o += 2;
  for (let i = 0; i < ng; i++, o += 28) {
    v.setInt16(o, rec.gPl[i], true);
    v.setUint16(o + 2, rec.gKey[i], true);
    v.setFloat64(o + 4, rec.gTick[i], true);
    v.setFloat64(o + 12, rec.gX[i], true);
    v.setFloat64(o + 20, rec.gY[i], true);
  }
  for (let e = 0; e < ne; e++, o += 4) {
    v.setInt16(o, rec.px[e], true);
    v.setInt16(o + 2, rec.py[e], true);
  }
  for (let e = 0; e < ne; e++, o++) out[o] = rec.alive[e];
  return out;
}

/** Build the stored bytes of one round. */
export function buildPatternRecord(meta, ticks = null) {
  return encodePatternRecord(recordFromRound(meta, ticks));
}

/**
 * Read stored bytes back into a record object; null when they are not a
 * record of this version (a stale sidecar is rebuilt, never misread).
 * @param {Uint8Array} bytes
 */
export function readPatternRecord(bytes) {
  if (!bytes || bytes.byteLength < 64) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint32(0, true) !== PATTERN_RECORD_MAGIC) return null;
  if (v.getUint16(4, true) !== PATTERN_RECORD_VERSION) return null;
  try {
    const nid = v.getUint16(62, true);
    let o = 64;
    const ids = new Array(nid);
    const idIndex = new Map();
    for (let i = 0; i < nid; i++) {
      const len = v.getUint16(o, true);
      ids[i] = dec.decode(bytes.subarray(o + 2, o + 2 + len));
      idIndex.set(ids[i], i);
      o += 2 + len;
    }
    const slots = new Int16Array(nid);
    for (let i = 0; i < nid; i++, o += 2) slots[i] = v.getInt16(o, true);
    const team = bytes.slice(o, o + nid);
    o += nid;
    const nk = v.getUint16(o, true);
    const open = v.getInt16(o + 2, true);
    o += 4;
    const kTick = new Float64Array(nk);
    const kAtt = new Int16Array(nk);
    const kVic = new Int16Array(nk);
    const kX = new Float64Array(nk);
    const kY = new Float64Array(nk);
    for (let i = 0; i < nk; i++, o += 28) {
      kTick[i] = v.getFloat64(o, true);
      kAtt[i] = v.getInt16(o + 8, true);
      kVic[i] = v.getInt16(o + 10, true);
      kX[i] = v.getFloat64(o + 12, true);
      kY[i] = v.getFloat64(o + 20, true);
    }
    const ng = v.getUint16(o, true);
    o += 2;
    const gPl = new Int16Array(ng);
    const gKey = new Uint8Array(ng);
    const gTick = new Float64Array(ng);
    const gX = new Float64Array(ng);
    const gY = new Float64Array(ng);
    for (let i = 0; i < ng; i++, o += 28) {
      gPl[i] = v.getInt16(o, true);
      gKey[i] = v.getUint16(o + 2, true);
      gTick[i] = v.getFloat64(o + 4, true);
      gX[i] = v.getFloat64(o + 12, true);
      gY[i] = v.getFloat64(o + 20, true);
    }
    const rows = v.getUint32(56, true);
    const ne = rows * PLAYER_SLOTS;
    const px = new Int16Array(ne);
    const py = new Int16Array(ne);
    for (let e = 0; e < ne; e++, o += 4) {
      px[e] = v.getInt16(o, true);
      py[e] = v.getInt16(o + 2, true);
    }
    const alive = bytes.slice(o, o + ne);
    if (alive.length !== ne) return null;
    return {
      hasTicks: (v.getUint16(6, true) & 1) === 1,
      mtr: v.getFloat64(8, true),
      fe: v.getFloat64(16, true),
      mid: v.getFloat64(24, true),
      late: v.getFloat64(32, true),
      end: v.getFloat64(40, true),
      firstTick: v.getInt32(48, true),
      stride: v.getUint32(52, true),
      rows,
      htr: v.getUint16(60, true),
      ids,
      idIndex,
      slots,
      team,
      kTick,
      kAtt,
      kVic,
      kX,
      kY,
      open,
      gPl,
      gKey,
      gTick,
      gX,
      gY,
      px,
      py,
      alive
    };
  } catch {
    return null;
  }
}

/** Rough resident size of a record object, for a cache budget. */
export function patternRecordBytes(rec) {
  return (
    256 +
    rec.ids.reduce((a, s) => a + 49 + s.length * 2, 0) +
    rec.kTick.length * 28 +
    rec.gTick.length * 28 +
    rec.px.length * 5
  );
}

// ---- queries ----------------------------------------------------------------

/** What a query can ask about an area. Map control is asked elsewhere. */
export const QUERY_FEATURES = ['player_in', 'duel_in', 'first_duel_in', 'grenade_in'];

/** Features that read positions out of the tick rows. */
const TICK_QUERY_FEATURES = new Set(['player_in', 'duel_in', 'first_duel_in']);

/** Named players one query may carry. */
export const QUERY_PLAYERS_MAX = 64;

/** Bits a team's phases are shifted by in an answer: team 1 low, team 2 next. */
export const TEAM_SHIFT = 3;

/** The phases (PHASE_BIT mask) team `team` (1 or 2) answered with. */
export function teamPhases(answer, team) {
  return team === 2 ? (answer >> TEAM_SHIFT) & 7 : answer & 7;
}

function clampInt(v, lo, hi, dflt) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= lo && n <= hi ? n : dflt;
}

/**
 * One query as the evaluator reads it, or null when there is nothing to ask
 * (switched off, no area, or not a question this evaluator answers). The same
 * on both sides of the wire: the server compiles what the page sent.
 *
 * @param {object} raw a query as the sidebar stores it
 */
export function compileRoundQuery(raw) {
  if (!raw || typeof raw !== 'object' || raw.enabled === false) return null;
  const feature = QUERY_FEATURES.includes(raw.feature) ? raw.feature : null;
  if (!feature) return null;
  const geometry = raw.geometry && typeof raw.geometry === 'object' ? raw.geometry : null;
  if (!geometry) return null;
  const named = Array.isArray(raw.players)
    ? raw.players.filter((id) => typeof id === 'string' && id).slice(0, QUERY_PLAYERS_MAX)
    : [];
  const duel =
    (feature === 'duel_in' || feature === 'first_duel_in') && (raw.duel === 'kill' || raw.duel === 'death')
      ? raw.duel
      : '';
  const alive = raw.alive && typeof raw.alive === 'object' ? raw.alive : {};
  return {
    feature,
    geometry,
    players: named.length ? new Set(named) : null,
    // WHO by role: who held it differs per round, so the caller hands each
    // round its holders (evalRoundQuery's `holders`).
    byRole: Array.isArray(raw.roles) && raw.roles.length > 0,
    count: feature === 'player_in' ? clampInt(raw.count, 1, 5, 1) : 1,
    duel,
    // null: any type. A grenade of no known kind is never ruled out.
    utility: feature === 'grenade_in' && utilityIsNarrow(raw.utility) ? sanitizeShapeUtility(raw.utility, feature) : null,
    phase: PHASES.includes(raw.phase) ? raw.phase : '',
    window: sanitizeWindow(raw.window),
    aliveOwn: clampInt(alive.own, 0, 5, 0),
    aliveOpp: clampInt(alive.opp, 0, 5, 0)
  };
}

/** Do any of these (compiled) queries read positions? */
export function queriesNeedTicks(queries) {
  return (queries || []).some((q) => q && TICK_QUERY_FEATURES.has(q.feature));
}

function phaseTickRange(rec, phase) {
  const from = phase === 'early' ? rec.fe : phase === 'mid' ? rec.mid : rec.late;
  const to = phase === 'early' ? rec.mid : phase === 'mid' ? rec.late : rec.end;
  return { from, to };
}

/** Bounds in the shape `phaseAtTick` reads. */
function boundsOf(rec) {
  return (rec._bounds ||= {
    freezeEndTick: rec.fe,
    midStartTick: rec.mid,
    lateStartTick: rec.late,
    endTick: rec.end
  });
}

/**
 * Who was alive when: each team's roster size and its deaths in tick order,
 * off the kill events (exact, where the coarse rows are a second and a half
 * apart). Kept on the record; every query of a search asks it.
 */
function aliveTable(rec) {
  if (rec._alive) return rec._alive;
  const size = [0, 0, 0];
  for (let i = 0; i < rec.team.length; i++) if (rec.team[i]) size[rec.team[i]]++;
  const deaths = [[], [], []];
  for (let i = 0; i < rec.kTick.length; i++) {
    const v = rec.kVic[i];
    const t = v >= 0 ? rec.team[v] : 0;
    if (t) deaths[t].push(rec.kTick[i]);
  }
  deaths[1].sort((a, b) => a - b);
  deaths[2].sort((a, b) => a - b);
  rec._alive = { size, deaths };
  return rec._alive;
}

/** Players of `team` alive just before `tick` (a death at `tick` is not yet one). */
function aliveAt(table, team, tick) {
  const list = table.deaths[team];
  let n = 0;
  while (n < list.length && list[n] < tick) n++;
  return Math.max(0, table.size[team] - n);
}

/**
 * Is entry `e` (row * 10 + slot, the buffer's own record order) inside the
 * area? Memoized per query per record: a sample loop revisits rows, and every
 * player of a round is asked about the same rows.
 */
function insideAt(rec, e, q, memo) {
  if (e < 0 || e >= rec.alive.length || !rec.alive[e]) return false;
  let m = memo.get(q);
  if (!m) {
    m = new Uint8Array(rec.alive.length);
    memo.set(q, m);
  }
  const got = m[e];
  if (got) return got === 2;
  const inside = pointInPiece(rec.px[e] / POS_SCALE, rec.py[e] / POS_SCALE, q.geometry);
  m[e] = inside ? 2 : 1;
  return inside;
}

/** The tick-buffer entry a sample at `tick` reads for slot `slot`. */
function entryAt(rec, slot, tick) {
  const raw = (tick - rec.firstTick) / Math.max(1, rec.stride);
  const row = Math.max(0, Math.min(rec.rows - 1, Math.floor(raw)));
  return row * PLAYER_SLOTS + slot;
}

/**
 * Answer one compiled query for one round: the phases (PHASE_BIT) in which a
 * player of team 1 did it, and those of team 2 shifted by TEAM_SHIFT.
 *
 *   · player_in      at some sample (~1 Hz) `count` of the team's subjects,
 *                    alive, stand in the area together;
 *   · duel_in        a subject killed from the area (kill), died in it
 *                    (death), or either;
 *   · first_duel_in  the same, for the round's opening duel only;
 *   · grenade_in     a subject's grenade of an allowed type landed in the
 *                    area, timed by when it was thrown.
 *
 * WHEN holds at the moment itself: its phase, its second on the clock, and
 * how many of the subject's team (own) and the other (opp) were alive.
 *
 * WHO: the named players, and with roles (`byRole`) also `holders`, the
 * players who held one of them in this round. Neither set: anyone.
 *
 * @param {Set<string>|null} [holders]
 */
export function evalRoundQuery(q, rec, memo = new Map(), holders = null) {
  if (!q || !rec) return 0;
  const bits = [0, 0, 0];
  const bounds = boundsOf(rec);
  const tickRate = Math.max(1, rec.mtr);
  const table = q.aliveOwn || q.aliveOpp ? aliveTable(rec) : null;
  const subject = (idx) => {
    if (idx < 0 || idx >= rec.team.length) return 0;
    const t = rec.team[idx];
    if (!t) return 0;
    if (q.players || q.byRole) {
      const id = rec.ids[idx];
      if (!q.players?.has(id) && !(q.byRole && holders?.has(id))) return 0;
    }
    return t;
  };
  const aliveOk = (team, tick) => {
    if (!table) return true;
    if (q.aliveOwn && aliveAt(table, team, tick) !== q.aliveOwn) return false;
    if (q.aliveOpp && aliveAt(table, 3 - team, tick) !== q.aliveOpp) return false;
    return true;
  };
  /** The phase of an event at `tick` when WHEN's phase and clock allow it, else ''. */
  const momentPhase = (tick) => {
    if (!Number.isFinite(tick)) return '';
    const ph = phaseAtTick(tick, bounds);
    if (q.phase && ph !== q.phase) return '';
    if (q.window) {
      const elapsed = (tick - rec.fe) / tickRate;
      if (elapsed < q.window.from || elapsed > q.window.to) return '';
    }
    return ph;
  };
  const standsIn = (idx, tick) => {
    const slot = rec.slots[idx];
    if (!rec.hasTicks || slot < 0) return false;
    return insideAt(rec, entryAt(rec, slot, tick), q, memo);
  };

  if (q.feature === 'player_in') {
    if (!rec.hasTicks) return 0;
    const slotsOf = [[], [], []];
    for (let i = 0; i < rec.ids.length; i++) {
      const t = subject(i);
      if (t && rec.slots[i] >= 0) slotsOf[t].push(rec.slots[i]);
    }
    const need = q.count;
    if (slotsOf[1].length < need && slotsOf[2].length < need) return 0;
    const sampleRate = rec.htr || rec.mtr;
    const step = Math.max(1, sampleRate);
    let from = rec.fe;
    let to = rec.end;
    if (q.phase) {
      const r = phaseTickRange(rec, q.phase);
      from = Math.max(from, r.from);
      to = Math.min(to, r.to);
    }
    if (q.window) {
      from = Math.max(from, rec.fe + Math.round(q.window.from * sampleRate));
      to = Math.min(to, rec.fe + Math.round(q.window.to * sampleRate));
    }
    for (let tick = from; tick < to; tick += step) {
      const bit = PHASE_BIT[phaseAtTick(tick, bounds)];
      for (let t = 1; t <= 2; t++) {
        if (bits[t] & bit || slotsOf[t].length < need || !aliveOk(t, tick)) continue;
        let n = 0;
        for (const slot of slotsOf[t]) {
          if (insideAt(rec, entryAt(rec, slot, tick), q, memo) && ++n >= need) break;
        }
        if (n >= need) bits[t] |= bit;
      }
    }
    return bits[1] | (bits[2] << TEAM_SHIFT);
  }

  if (q.feature === 'duel_in' || q.feature === 'first_duel_in') {
    const first = q.feature === 'first_duel_in';
    if (first && rec.open < 0) return 0;
    const lo = first ? rec.open : 0;
    const hi = first ? rec.open + 1 : rec.kTick.length;
    for (let i = lo; i < hi; i++) {
      const tick = rec.kTick[i];
      const ph = momentPhase(tick);
      if (!ph) continue;
      const bit = PHASE_BIT[ph];
      if (q.duel !== 'death') {
        // A kill is placed where the killer stood.
        const a = rec.kAtt[i];
        const t = subject(a);
        if (t && !(bits[t] & bit) && aliveOk(t, tick) && standsIn(a, tick)) bits[t] |= bit;
      }
      if (q.duel !== 'kill') {
        // A death where the event put the body, else where the row has them.
        const v = rec.kVic[i];
        const t = subject(v);
        if (t && !(bits[t] & bit) && aliveOk(t, tick)) {
          const x = rec.kX[i];
          const y = rec.kY[i];
          const placed =
            Number.isFinite(x) && Number.isFinite(y) ? pointInPiece(x, y, q.geometry) : standsIn(v, tick);
          if (placed) bits[t] |= bit;
        }
      }
    }
    return bits[1] | (bits[2] << TEAM_SHIFT);
  }

  if (q.feature === 'grenade_in') {
    for (let i = 0; i < rec.gTick.length; i++) {
      const t = subject(rec.gPl[i]);
      if (!t) continue;
      const key = UTIL_OF_CODE[rec.gKey[i]];
      if (q.utility && key && q.utility[key] === false) continue;
      const x = rec.gX[i];
      const y = rec.gY[i];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const tick = rec.gTick[i];
      const ph = momentPhase(tick);
      if (!ph) continue;
      const bit = PHASE_BIT[ph];
      if (bits[t] & bit || !aliveOk(t, tick)) continue;
      if (pointInPiece(x, y, q.geometry)) bits[t] |= bit;
    }
    return bits[1] | (bits[2] << TEAM_SHIFT);
  }

  return 0;
}

/**
 * Answer every query of a search for one round, in order.
 * @param {Array<object|null>} compiled compileRoundQuery() of each
 * @param {Array<Set<string>|null>|null} [holders] per query, this round's role holders
 */
export function evalRoundQueries(compiled, rec, holders = null) {
  const memo = new Map();
  return compiled.map((q, k) => evalRoundQuery(q, rec, memo, holders?.[k] || null));
}

/** Ids one round's holder list may carry: ten seated, a few subs at most. */
const HOLDERS_PER_ROUND = 16;

/**
 * A search's role holders for the wire: every id once, and per round file,
 * per query, the indexes of the players who held its roles in that round
 * (0 for a query without roles, or nobody).
 *
 * @param {string[]} files
 * @param {Map<string, Array<string[]|null>>|undefined} holders file -> per query ids
 * @returns {{ ids: string[], files: Record<string, Array<number[]|0>> }}
 */
export function packHolders(files, holders) {
  const ids = [];
  const at = new Map();
  const indexOf = (id) => {
    let i = at.get(id);
    if (i === undefined) {
      i = ids.length;
      ids.push(id);
      at.set(id, i);
    }
    return i;
  };
  const out = {};
  for (const file of files) {
    const per = holders?.get(file);
    if (per) out[file] = per.map((list) => (list?.length ? list.map(indexOf) : 0));
  }
  return { ids, files: out };
}

/**
 * packHolders() read back, from a request body (so nothing is trusted):
 * file -> per query a Set of ids, or null.
 *
 * @param {unknown} raw
 * @param {number} queryCount
 * @returns {Map<string, Array<Set<string>|null>>|null}
 */
export function unpackHolders(raw, queryCount) {
  if (!raw || typeof raw !== 'object') return null;
  const ids = Array.isArray(raw.ids) ? raw.ids.map((s) => String(s || '')) : [];
  const files = raw.files && typeof raw.files === 'object' ? raw.files : {};
  const out = new Map();
  for (const [file, per] of Object.entries(files)) {
    if (!Array.isArray(per)) continue;
    out.set(
      file,
      per.slice(0, queryCount).map((list) => {
        if (!Array.isArray(list) || !list.length) return null;
        const set = new Set();
        for (const i of list.slice(0, HOLDERS_PER_ROUND)) if (Number.isInteger(i) && ids[i]) set.add(ids[i]);
        return set.size ? set : null;
      })
    );
  }
  return out;
}

/** Index of a player id in the record, or UNKNOWN_ID. */
export function recordIdOf(rec, playerId) {
  if (typeof playerId !== 'string' || !playerId) return UNKNOWN_ID;
  const i = rec.idIndex.get(playerId);
  return i === undefined ? UNKNOWN_ID : i;
}
