// ---------------------------------------------------------------------------
// replays/stats/zoneSelection.js
// Database > Advanced Filters: every player's numbers counted only inside a
// selection on one map, made of the map's painted zones, rectangles or
// polygons drawn on it, and a window of round time.
//
// The same reading as Performance > Zones (performance/zoneStats.js), with the
// whole selection as one region. A player's round counts when they did
// something inside it: a kill, an assist or a hit from it, a death in it, or
// still standing in it when the round ended. The rating is Rating 3.0 in the
// neutral-economy form over those events. A round in which the player also
// fought somewhere else is split between the places they fought, so a player
// who only passes through does not get a whole round of credit for one kill.
//
// The time window works the same way: an event before or after it is outside
// the selection, and counts as one more place the round was fought. With no
// zones or shapes picked the whole map is inside, so the window alone filters.
//
// Events come from roundZoneEvents records (where each kill, death, assist and
// hit happened), loaded once per map and kept, so editing the selection or a
// filter re-aggregates in memory.
// ---------------------------------------------------------------------------

import { positionsAtPoint } from '../zones/pointInZone.js';
import { mapHasStackedFloors, regionLevelForZ } from '../zones/zoneLevel.js';
import { pointInPiece } from '../zones/zoneGeom.js';
import { positionZoneIndex } from '../performance/zoneStats.js';
import { ZONE_EVENT_FLAGS } from '../shared/roundZoneEvents.js';
import { rating3FromCounters } from '../shared/rating3.js';
import { aim4RatingBreakdown, impactOf } from '../shared/statsMath.js';

/** Drawn shapes kept per selection. */
export const ZONE_SHAPES_MAX = 12;
/** Points kept per drawn polygon. */
const RING_MAX = 64;
/** Marks an event inside the selection; any other key names the place it was. */
const IN = '\u0001in';
/** Inside the picked ground but outside the time window. */
const OTHER_TIME = '\u0001time';
/**
 * The timeline's length in seconds from the end of freeze time: the 1:55 round
 * clock, as the Pattern Finder's. A window that reaches it has no end, so the
 * time after a plant stays in.
 */
export const ROUND_SECONDS_MAX = 115;

/**
 * @typedef {{ level: 'default'|'lower', ring: [number, number][] }} ZoneShape
 * @typedef {{ map: string, ids: string[], shapes: ZoneShape[], time: [number, number]|null }} ZoneSelection
 *   time: seconds after freeze time, null for the whole round
 */

/** @returns {ZoneSelection} */
export function emptySelection(map = '') {
  return { map: String(map || '').toUpperCase(), ids: [], shapes: [], time: null };
}

/** Picked zones and drawn shapes. */
export function selectionSize(sel) {
  return (sel?.ids?.length || 0) + (sel?.shapes?.length || 0);
}

export function selectionHasTime(sel) {
  return Array.isArray(sel?.time);
}

/** Anything picked at all: ground or a time window. */
export function selectionActive(sel) {
  return selectionSize(sel) > 0 || selectionHasTime(sel);
}

/** A window in whole seconds, or null when it covers the whole round. */
export function cleanTime(raw) {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  let a = Number(raw[0]);
  let b = Number(raw[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  a = Math.max(0, Math.min(ROUND_SECONDS_MAX, Math.round(a)));
  b = Math.max(0, Math.min(ROUND_SECONDS_MAX, Math.round(b)));
  if (a > b) [a, b] = [b, a];
  if (a === b) {
    if (b < ROUND_SECONDS_MAX) b++;
    else a--;
  }
  if (a <= 0 && b >= ROUND_SECONDS_MAX) return null;
  return [a, b];
}

/** Seconds after freeze time as the round clock counting down: 0 is "1:55". */
export function formatRoundTime(seconds) {
  const left = Math.max(0, ROUND_SECONDS_MAX - Math.round(seconds));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

/** The window's ends as words: "Start" and "End" at the ends of the round. */
export function timeEdgeLabels(time) {
  const t = cleanTime(time) || [0, ROUND_SECONDS_MAX];
  return [t[0] <= 0 ? 'Start' : formatRoundTime(t[0]), t[1] >= ROUND_SECONDS_MAX ? 'End' : formatRoundTime(t[1])];
}

/** "1:40 to 1:00", or '' for the whole round. */
export function timeWindowLabel(time) {
  if (!cleanTime(time)) return '';
  const [a, b] = timeEdgeLabels(time);
  return `${a} to ${b}`;
}

function cleanRing(raw) {
  if (!Array.isArray(raw)) return null;
  const ring = [];
  for (const p of raw.slice(0, RING_MAX)) {
    const x = Number(p?.[0]);
    const y = Number(p?.[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) ring.push([Math.round(x), Math.round(y)]);
  }
  return ring.length >= 3 ? ring : null;
}

/** @returns {ZoneSelection} */
export function sanitizeSelection(raw) {
  const out = emptySelection(raw?.map);
  if (!out.map) return out;
  const ids = Array.isArray(raw?.ids) ? raw.ids : [];
  out.ids = [...new Set(ids.map((id) => String(id || '').trim()).filter((id) => /^[A-Za-z0-9_-]{2,40}$/.test(id)))];
  const shapes = Array.isArray(raw?.shapes) ? raw.shapes : [];
  for (const s of shapes.slice(0, ZONE_SHAPES_MAX)) {
    const ring = cleanRing(s?.ring);
    if (ring) out.shapes.push({ level: s?.level === 'lower' ? 'lower' : 'default', ring });
  }
  out.time = cleanTime(raw?.time);
  return out;
}

/**
 * The selection as short URL values: zone ids, the drawn shapes as "x y,x y,…"
 * rings joined with "|" (a leading "L:" marks the lower floor), and the time
 * window as "from-to" in seconds.
 */
export function selectionToParams(sel) {
  const s = sanitizeSelection(sel);
  return {
    zones: s.ids.join(','),
    zshapes: s.shapes
      .map((shape) => `${shape.level === 'lower' ? 'L:' : ''}${shape.ring.map((p) => `${p[0]} ${p[1]}`).join(',')}`)
      .join('|'),
    ztime: s.time ? `${s.time[0]}-${s.time[1]}` : ''
  };
}

export function selectionFromParams(map, zones = '', zshapes = '', ztime = '') {
  const ids = String(zones || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const shapes = String(zshapes || '')
    .split('|')
    .filter(Boolean)
    .map((part) => {
      const lower = part.startsWith('L:');
      const ring = (lower ? part.slice(2) : part).split(',').map((pt) => pt.trim().split(/\s+/).map(Number));
      return { level: lower ? 'lower' : 'default', ring };
    });
  const time = /^\d+-\d+$/.test(String(ztime || '')) ? String(ztime).split('-').map(Number) : null;
  return sanitizeSelection({ map, ids, shapes, time });
}

/** A stable key for "the same selection", to know when classifications are stale. */
export function selectionKey(sel) {
  const s = sanitizeSelection(sel);
  const p = selectionToParams(s);
  return `${s.map}#${p.zones}#${p.zshapes}#${p.ztime}`;
}

/** Seconds after freeze time at which an event happened. */
function eventSeconds(tick, record) {
  const start = Number(record?.b?.[0]);
  const rate = Number(record?.r) || 64;
  return Number.isFinite(start) ? (tick - start) / rate : 0;
}

/**
 * Where an event is, for this selection: IN when it is inside, OTHER_TIME when
 * it is on the picked ground outside the time window, otherwise the painted
 * zone (or lone position) it falls in, '' when it is nowhere painted.
 */
function makeClassifier(sel, network, mapCode) {
  const where = makeAreaClassifier(sel, network, mapCode);
  const time = sel.time;
  if (!time) return (ev) => where(ev[3], ev[4], ev[5]);
  const open = time[1] >= ROUND_SECONDS_MAX;
  return (ev, record) => {
    const place = where(ev[3], ev[4], ev[5]);
    const t = eventSeconds(ev[2], record);
    if (t >= time[0] && (open || t <= time[1])) return place;
    return place === IN ? OTHER_TIME : place;
  };
}

/** The ground part: with no zones or shapes picked, the whole map is inside. */
function makeAreaClassifier(sel, network, mapCode) {
  if (!selectionSize(sel)) return () => IN;
  const stacked = mapHasStackedFloors(mapCode);
  const zoneOf = positionZoneIndex(network);
  const picked = new Set(sel.ids);
  const pieces = sel.shapes.map((s) => ({ level: s.level, piece: { type: 'poly', ring: s.ring } }));
  return (x, y, z) => {
    const level = stacked ? regionLevelForZ(mapCode, z) : null;
    const hit = network ? positionsAtPoint(x, y, network, level ? { level } : {}) : [];
    const pid = hit[0]?.id || '';
    const zid = pid ? zoneOf.get(pid) || '' : '';
    if ((pid && picked.has(pid)) || (zid && picked.has(zid))) return IN;
    for (const s of pieces) {
      if (stacked && s.level !== (level || 'default')) continue;
      if (pointInPiece(x, y, s.piece)) return IN;
    }
    return zid || pid;
  };
}

/** Each event's place for this selection, worked out once and kept on the record. */
function eventPlaces(record, key, classify) {
  if (record._zsKey === key) return record._zs;
  record._zs = record.e.map((ev) => classify(ev, record));
  record._zsKey = key;
  return record._zs;
}

function emptyCounters() {
  return {
    rounds: 0,
    weight: 0,
    kills: 0,
    deaths: 0,
    assists: 0,
    damage: 0,
    openKills: 0,
    openDeaths: 0,
    headshots: 0,
    kastWeight: 0,
    /** Rounds by kills inside the selection: index 5 is 5+. */
    mk: [0, 0, 0, 0, 0, 0],
    files: []
  };
}

/**
 * Per-player totals inside the selection.
 *
 * @param {object} args
 * @param {Array<{ file: string, ids: string[] }>} args.rounds  rounds that
 *   passed the filters, with the players who passed in each
 * @param {Map<string, object|null>} args.records  file -> roundZoneEvents record
 * @param {ZoneSelection} args.selection
 * @param {object|null} args.network  the map's painted network
 * @param {string} args.mapCode
 * @returns {{ players: Map<string, object>, rounds: number }}
 *   `rounds`: how many of the given rounds had positions to read
 */
export function selectionTotals({ rounds, records, selection, network, mapCode }) {
  const sel = sanitizeSelection(selection);
  const players = new Map();
  if (!selectionActive(sel)) return { players, rounds: 0 };
  const key = `${selectionKey(sel)}@${network?.updatedAt || 0}:${network?.positions?.length || 0}`;
  const classify = makeClassifier(sel, network, mapCode);
  const { OPENING, HEADSHOT, TRADED } = ZONE_EVENT_FLAGS;
  let read = 0;

  for (const r of rounds) {
    const record = records.get(r.file);
    if (!record?.e) continue;
    read++;
    const places = eventPlaces(record, key, classify);
    const ids = new Set(r.ids);
    /** player -> { places touched, this round's counts inside } */
    const cells = new Map();
    for (let i = 0; i < record.e.length; i++) {
      const ev = record.e[i];
      if (!ids.has(ev[1])) continue;
      const place = places[i];
      if (!place) continue;
      let cell = cells.get(ev[1]);
      if (!cell) {
        cell = { touched: new Set(), k: 0, d: 0, a: 0, h: 0, ok: 0, od: 0, hs: 0, s: 0, t: 0 };
        cells.set(ev[1], cell);
      }
      cell.touched.add(place);
      if (place !== IN) continue;
      const n = ev[6] || 0;
      if (ev[0] === 'k') {
        cell.k++;
        if (n & OPENING) cell.ok++;
        if (n & HEADSHOT) cell.hs++;
      } else if (ev[0] === 'd') {
        cell.d++;
        if (n & OPENING) cell.od++;
        if (n & TRADED) cell.t++;
      } else if (ev[0] === 'a') cell.a++;
      else if (ev[0] === 'h') cell.h += n;
      else if (ev[0] === 's') cell.s++;
    }
    for (const [id, cell] of cells) {
      if (!cell.touched.has(IN)) continue;
      const w = 1 / cell.touched.size;
      let c = players.get(id);
      if (!c) {
        c = emptyCounters();
        players.set(id, c);
      }
      c.rounds++;
      c.weight += w;
      if (cell.k || cell.a || cell.s || cell.t) c.kastWeight += w;
      c.kills += cell.k;
      c.deaths += cell.d;
      c.assists += cell.a;
      c.damage += cell.h;
      c.openKills += cell.ok;
      c.openDeaths += cell.od;
      c.headshots += cell.hs;
      c.mk[Math.min(5, cell.k)]++;
      c.files.push(r.file);
    }
  }
  return { players, rounds: read };
}

/**
 * A Database player row for the numbers inside the selection.
 *
 * Who the player is (name, team, roles) comes from `base`, the row the filters
 * gave without zones. Every number that can be read off the events is
 * replaced; every number that cannot (aim, utility, swing, the duel model,
 * movement) is left out rather than shown for the whole round.
 *
 * @param {object} base  aggregatePlayers row
 * @param {object} c     selectionTotals counters for the same player
 */
export function zonePlayerRow(base, c) {
  const w = c.weight || 0;
  const kills = c.kills;
  const deaths = c.deaths;
  const kd = deaths ? kills / deaths : kills;
  const kpr = w ? kills / w : 0;
  const apr = w ? c.assists / w : 0;
  const kast = w ? (c.kastWeight / w) * 100 : 0;
  const rating = w
    ? rating3FromCounters({ rounds: w, kills, deaths, assists: c.assists, damage: c.damage, kast: c.kastWeight })
    : null;
  const duels = c.openKills + c.openDeaths;
  const opkRate = duels ? (c.openKills / duels) * 100 : null;
  const opatt = w ? duels / w : null;
  const fights = kills + deaths;
  const tfw = fights ? (kills / fights) * 100 : null;
  const a4rDetail = aim4RatingBreakdown({
    rating,
    kd,
    duelWin: tfw,
    kast,
    opatt,
    or: opkRate,
    rounds: c.rounds
  });
  return {
    id: base.id,
    name: base.name,
    teams: base.teams,
    teamLabel: base.teamLabel,
    clubGames: base.clubGames,
    posT: base.posT,
    posCT: base.posCT,
    roleT: base.roleT,
    roleCT: base.roleCT,
    roleMode: base.roleMode,
    rounds: c.rounds,
    zoneWeight: w,
    zoneFiles: c.files,
    kills,
    deaths,
    assists: c.assists,
    damage: c.damage,
    kd,
    adr: w ? c.damage / w : null,
    kast,
    impact: impactOf({ kpr, apr }),
    rating,
    a4r: a4rDetail.value,
    a4rDetail,
    openKills: c.openKills,
    openDeaths: c.openDeaths,
    opkd: c.openKills - c.openDeaths,
    opatt,
    opkRate,
    tfw,
    headshots: c.headshots,
    mk5: c.mk[5],
    mk4: c.mk[4],
    mk3: c.mk[3],
    mk2: c.mk[2],
    mk1: c.mk[1],
    mk0: c.mk[0]
  };
}
