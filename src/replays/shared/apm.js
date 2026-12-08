// ---------------------------------------------------------------------------
// replays/shared/apm.js
// Actions per minute, read off a round's ticks.
//
// An action is a key going DOWN, a key coming UP, or the mouse changing what
// it is doing. Typing "Abc" is eight: Shift down, A down, Shift up, A up, b
// down, b up, c down, c up. Holding Mouse1 through a spray is two (down, then
// up); tapping is two per tap.
//
// A GOTV demo does not carry the button mask (keypresses.js says why), so the
// keys come from what they DID, and every source here is one the viewer's key
// overlay already trusts:
//
//   W A S D Ctrl Shift Space   keysAt(), inverted out of the movement code,
//                              one action per edge, after a short debounce
//   Mouse1                     weapon_fire. A full-auto spray is one press
//                              (shots closer than the gun's cycle allows a
//                              finger to lift and press again); every
//                              semi-auto shot, grenade and Zeus is its own
//                              click
//   Mouse2                     the scoped flag. Each change is a click, except
//                              the sniper's own unzoom / rezoom around a shot
//   1-5, Q, scroll, G, E       the held weapon changing, as a press and a
//                              release, except the game's own switch after a
//                              grenade leaves the hand or the bomb goes down
//   E (defuse), plant          the defusing / planting flags, one per edge
//
// Keyboard and mouse are also counted apart (kAPM and mAPM). The keyboard is
// W A S D Ctrl Shift Space, the weapon switches and E for the defuse. The mouse
// is Mouse1 (planting too: it is Mouse1 held with the bomb out), Mouse2 and the
// hand's own starts, stops and turns. The two add up to the total.
//
// The mouse is either moving or still, and every change between the two is
// one action. The view angles ARE the crosshair (checked against the usercmd
// view angles on a FACEIT demo: identical to the stored hundredth of a
// degree), so moving means the angle changed this tick. Slow aim moves a
// count every few ticks and sits still in between, so stillness only counts
// once it lasts MOUSE_STILL_TICKS. A turn of more than a right angle while
// moving (left to right, up to down) is the hand changing direction, and that
// is one action as well.
//
// Reload, buy and drop-without-switch leave nothing in the ticks and are not
// counted. So the figure is a floor on the real one, the same floor for every
// player, which is what a comparison between players needs.
//
// The four windows, per player per round:
//   alive   freeze end to death or the round's end
//   kills   the APM_WINDOW_SECONDS before each kill (teamkills excluded),
//           joined where two overlap
//   deaths  the APM_WINDOW_SECONDS before the death
//   duels   each resolved duel (duels/episodes.js), first sight to the kill
//
// Stored per player as sums and their time in tenths of a second (`row.ap[id]`,
// APM_FIELDS order), never as a rate, so rounds, matches and careers fold before anything is
// divided.
//
// DOM-free.
// ---------------------------------------------------------------------------

import {
  FLAG_ALIVE,
  FLAG_DEFUSING,
  FLAG_PLANTING,
  FLAG_SCOPED,
  readHeader,
  readRecord
} from './tickFormat.js';
import { keysAt, STENCIL } from '../viewer/keypresses.js';
import { bareWeapon, isGrenade, isKnife } from '../viewer/equipmentIcons.js';
import { weaponInfo } from './weaponTable.js';

/** Bump to make the background scan re-measure every demo. */
export const APM_VERSION = 2;

/** Order of the stored per-player sums. Times are tenths of a second. */
export const APM_FIELDS = Object.freeze([
  'aliveActions',
  'aliveTenths',
  'killActions',
  'killTenths',
  'deathActions',
  'deathTenths',
  'duelActions',
  'duelTenths',
  // The keyboard's share of aliveActions; the mouse has the rest.
  'aliveKeyActions'
]);
export const APM_INDEX = Object.freeze(Object.fromEntries(APM_FIELDS.map((k, i) => [k, i])));

/** Seconds before a kill or a death that count as "in" it. */
export const APM_WINDOW_SECONDS = 3;

/**
 * Ticks of an unchanged view before the mouse counts as stopped.
 *
 * Aim that is moving slowly moves one mouse count every few ticks and sits
 * still in between: over six stored rounds, 27% of the still spells between
 * moves were a single tick. A hand that has actually stopped stays stopped for far
 * longer than this (62 ms).
 */
export const MOUSE_STILL_TICKS = 4;

/** Ticks the direction of motion is read over. */
const TURN_SPAN = 3;
/** Degrees the view must travel across TURN_SPAN for its direction to count. */
export const MOUSE_TURN_MIN_DEG = 0.15;

/**
 * Ticks an inferred key state must last before its edge counts, per key.
 *
 * keysAt reads keys off quantized positions, and a key read near its threshold
 * flickers. Real presses are rarely that short: on a FACEIT demo that carries
 * the true button mask (23 rounds, 278 player-minutes), 4-5% of W/A/S/D
 * presses lasted under 4 ticks and Shift was held for a median 37.
 *
 * Fitted on that demo, per minute alive, inferred against real:
 *   W/A/S/D  5 ticks   272 vs 255; 66-75% of inferred edges within 6 ticks of
 *                      a real one, 75-81% of real edges found
 *   Ctrl     2 ticks   17 vs 14; 81% / 97%
 *   Shift    12 ticks  20 vs 19, but only ~25% line up: Shift held while
 *                      standing still leaves no trace, so this is the right
 *                      COUNT at roughly the wrong moments
 *   Mouse1   (shots)   10.3 vs 9.9
 *   Space    2 ticks   12.5 vs 61.5: jump on the scroll wheel is a press and a
 *                      release per notch, and only the takeoff shows
 *   Switches (weapon)  14.5 switches vs 16.8 real weapon changes
 */
export const KEY_MIN_TICKS = Object.freeze({ w: 5, a: 5, s: 5, d: 5, ctrl: 2, shift: 12, space: 2 });

/** Weapons that keep firing while Mouse1 is held. Everything else is a click a shot. */
const FULL_AUTO = new Set([
  'ak47', 'm4a1', 'm4a1_silencer', 'famas', 'galilar', 'aug', 'sg556',
  'mac10', 'mp9', 'mp7', 'mp5sd', 'ump45', 'p90', 'bizon',
  'negev', 'm249', 'cz75a', 'xm1014', 'g3sg1', 'scar20'
]);
/** Bolt guns: they unzoom on the shot and zoom back by themselves. */
const RESUME_ZOOM = new Set(['awp', 'ssg08', 'g3sg1', 'scar20']);
/** How long after a sniper shot the scope may change on its own. */
const RESUME_ZOOM_SECONDS = 1.8;
/** How long after a grenade leaves the hand the game switches weapons for you. */
const AUTO_SWITCH_SECONDS = 1.5;
/** A held press survives a gap this much longer than the gun's cycle. */
const HOLD_SLACK = 1.6;

/** Key bits for the inferred keys, in this order. */
const KEY_NAMES = ['w', 'a', 's', 'd', 'ctrl', 'shift', 'space'];
/** Sources (playerActions parts) pressed on the keyboard. The key edges are too. */
const KEYBOARD_PARTS = new Set(['switch', 'use']);

/** Empty sums for one player. */
export function emptyApm() {
  return APM_FIELDS.map(() => 0);
}

/** Actions per minute from a sum and its tenths of a second, or null with no time. */
export function apmRate(actions, tenths) {
  return tenths > 0 ? Math.round((6000 * actions) / tenths) / 10 : null;
}

/**
 * Add one stored row's sums for `id` into `into` (APM_FIELDS order).
 *
 * A row written by an older apm.js (fewer fields) is left out whole: folding it
 * in would count its actions with no keyboard share and pull kAPM down.
 */
export function addRowApm(row, id, into) {
  const a = row?.ap?.[id];
  if (!Array.isArray(a) || a.length < APM_FIELDS.length) return into;
  for (let i = 0; i < APM_FIELDS.length; i++) into[i] += a[i] || 0;
  return into;
}

function toView(tickBuffer) {
  if (tickBuffer instanceof DataView) return tickBuffer;
  if (tickBuffer instanceof ArrayBuffer) return new DataView(tickBuffer);
  return new DataView(tickBuffer.buffer, tickBuffer.byteOffset, tickBuffer.byteLength);
}

const wrapDeg = (d) => ((d + 540) % 360) - 180;

/**
 * Drop runs shorter than `min` ticks from a 0/1 series, in place: a blip takes
 * the state either side of it. The first run is kept whatever its length.
 */
export function debounceRuns(series, min) {
  const n = series.length;
  let i = 0;
  let prevState = n ? series[0] : 0;
  while (i < n) {
    let j = i;
    while (j < n && series[j] === series[i]) j++;
    if (i > 0 && j - i < min && j < n) {
      for (let k = i; k < j; k++) series[k] = prevState;
    } else {
      prevState = series[i];
    }
    i = j;
  }
  return series;
}

/**
 * Every action one player made in a stretch of ticks, as a count per tick.
 *
 * @param {object} a
 * @param {DataView} a.view
 * @param {object} a.header       readHeader() of the buffer
 * @param {object} a.meta         round meta
 * @param {object} a.player       { id, slot }
 * @param {number} a.from         first tick (inclusive), an alive tick
 * @param {number} a.to           last tick (inclusive)
 * @returns {{ acts: Uint16Array, keyActs: Uint16Array, alive: Uint8Array, parts: Record<string, number> }}
 *   `acts[i]` / `alive[i]` are for tick `from + i`; `keyActs[i]` is the keyboard's
 *   part of `acts[i]`.
 */
export function playerActions({ view, header, meta, player, from, to, keyMin = KEY_MIN_TICKS, trace = false }) {
  const len = Math.max(0, to - from + 1);
  const acts = new Uint16Array(len);
  const keyActs = new Uint16Array(len);
  const alive = new Uint8Array(len);
  const parts = {
    keys: 0, w: 0, a: 0, s: 0, d: 0, ctrl: 0, shift: 0, space: 0,
    click: 0, scope: 0, switch: 0, use: 0, plant: 0,
    mouseStart: 0, mouseStop: 0, mouseTurn: 0
  };
  if (!len) return { acts, keyActs, alive, parts };

  const rate = header.tickRate || meta.tickRate || 64;
  const firstTick = header.firstTick;
  const lastTick = header.firstTick + header.tickCount - 1;
  const slot = player.slot;
  const weapons = meta.weapons || [];

  const sample = (tick, out) => {
    const row = Math.round(tick) - firstTick;
    if (row < 0 || row >= header.tickCount) return null;
    return readRecord(view, row, slot, out);
  };

  // --- one pass over the ticks: state, keys, view ------------------------
  const keyBits = new Uint8Array(len);
  const flags = new Uint8Array(len);
  const weapon = new Uint8Array(len);
  const yaw = new Float32Array(len);
  const pitch = new Float32Array(len);
  const st = {};
  const keys = {};
  for (let i = 0; i < len; i++) {
    const s = sample(from + i, st);
    if (!s || !(s.flags & FLAG_ALIVE) || s.health <= 0) continue;
    alive[i] = 1;
    flags[i] = s.flags;
    weapon[i] = s.weapon;
    yaw[i] = s.yaw;
    pitch[i] = s.pitch;
    keysAt({
      at: from + i,
      rate,
      firstTick,
      lastTick,
      sample,
      weaponName: bareWeapon(weapons[s.weapon] || ''),
      out: keys
    });
    let bits = 0;
    for (let k = 0; k < KEY_NAMES.length; k++) if (keys[KEY_NAMES[k]]) bits |= 1 << k;
    keyBits[i] = bits;
  }

  const add = (i, n, part) => {
    if (i <= 0 || i >= len || !alive[i] || !alive[i - 1]) return;
    acts[i] += n;
    if (KEYBOARD_PARTS.has(part)) keyActs[i] += n;
    parts[part] += n;
  };

  // --- W A S D Ctrl Shift Space: one action per edge ---------------------
  const series = new Uint8Array(len);
  for (let k = 0; k < KEY_NAMES.length; k++) {
    for (let i = 0; i < len; i++) series[i] = alive[i] ? (keyBits[i] >> k) & 1 : 0;
    debounceRuns(series, keyMin[KEY_NAMES[k]] ?? 2);
    for (let i = 1; i < len; i++) {
      if (series[i] !== series[i - 1] && alive[i] && alive[i - 1]) {
        acts[i] += 1;
        keyActs[i] += 1;
        parts[KEY_NAMES[k]] += 1;
        parts.keys += 1;
        if (trace) (parts.edges ||= {})[KEY_NAMES[k]] = [...(parts.edges?.[KEY_NAMES[k]] || []), from + i];
      }
    }
  }

  // --- Mouse1 from the shots ------------------------------------------------
  const shots = [];
  for (const sh of meta.events?.shots || []) {
    if (sh.player !== player.id || !Number.isFinite(sh.tick)) continue;
    if (sh.tick < from || sh.tick > to) continue;
    const w = bareWeapon(sh.weapon);
    if (!w || w === 'c4' || w === 'none') continue;
    shots.push({ tick: sh.tick, w });
  }
  shots.sort((x, y) => x.tick - y.tick);
  const sniperShots = [];
  const grenadeThrows = [];
  for (let i = 0; i < shots.length; i++) {
    const sh = shots[i];
    if (RESUME_ZOOM.has(sh.w)) sniperShots.push(sh.tick);
    if (isGrenade(sh.w)) grenadeThrows.push(sh.tick);
    const auto = FULL_AUTO.has(sh.w) || isKnife(sh.w);
    const prev = shots[i - 1];
    if (auto && prev && prev.w === sh.w) {
      const cycle = (isKnife(sh.w) ? 0.5 : weaponInfo(sh.w).cycleSeconds) * rate;
      if (sh.tick - prev.tick <= cycle * HOLD_SLACK + 2) {
        // Still the same press. Its release moves to after this shot.
        continue;
      }
    }
    // A new press: down now, up after the last shot it fired.
    let last = sh.tick;
    if (auto) {
      const cycle = (isKnife(sh.w) ? 0.5 : weaponInfo(sh.w).cycleSeconds) * rate;
      for (let j = i + 1; j < shots.length; j++) {
        if (shots[j].w !== sh.w || shots[j].tick - shots[j - 1].tick > cycle * HOLD_SLACK + 2) break;
        last = shots[j].tick;
      }
    }
    add(sh.tick - from, 1, 'click');
    add(Math.min(len - 1, last + 1 - from), 1, 'click');
  }

  const nearAfter = (list, tick, span) => {
    for (const t of list) if (tick >= t && tick - t <= span) return true;
    return false;
  };

  // --- flags and the held weapon ----------------------------------------------
  const resume = RESUME_ZOOM_SECONDS * rate;
  const autoSwitch = AUTO_SWITCH_SECONDS * rate;
  const plantTick = Number.isFinite(meta.plantTick) ? meta.plantTick : null;
  for (let i = 1; i < len; i++) {
    if (!alive[i] || !alive[i - 1]) continue;
    const tick = from + i;
    const f0 = flags[i - 1];
    const f1 = flags[i];
    const w0 = weapon[i - 1];
    const w1 = weapon[i];
    const switched = w0 !== w1;

    if (switched && w0 !== 0 && w1 !== 0) {
      const fromName = bareWeapon(weapons[w0] || '');
      const thrown = isGrenade(fromName) && nearAfter(grenadeThrows, tick, autoSwitch);
      const planted = fromName === 'c4' && plantTick !== null && tick >= plantTick && tick - plantTick <= rate;
      if (!thrown && !planted) add(i, 2, 'switch');
    }

    if ((f0 ^ f1) & FLAG_SCOPED) {
      const auto = switched || nearAfter(sniperShots, tick, resume);
      if (!auto) add(i, 2, 'scope');
    }
    if ((f0 ^ f1) & FLAG_DEFUSING) add(i, 1, 'use');
    if ((f0 ^ f1) & FLAG_PLANTING) add(i, 1, 'plant');
  }

  // --- the mouse -----------------------------------------------------------
  let moving = false;
  let stillRun = 0;
  let started = false;
  let dirX = 0;
  let dirY = 0;
  const dy = new Float32Array(len);
  const dp = new Float32Array(len);
  for (let i = 1; i < len; i++) {
    if (!alive[i] || !alive[i - 1]) {
      started = false;
      continue;
    }
    dy[i] = wrapDeg(yaw[i] - yaw[i - 1]);
    dp[i] = pitch[i] - pitch[i - 1];
    const changed = dy[i] !== 0 || dp[i] !== 0;
    if (!started) {
      // The first live tick sets the state; nothing changed into it.
      started = true;
      moving = changed;
      stillRun = changed ? 0 : MOUSE_STILL_TICKS;
      dirX = 0;
      dirY = 0;
      continue;
    }
    if (changed) {
      stillRun = 0;
      if (!moving) {
        moving = true;
        dirX = 0;
        dirY = 0;
        add(i, 1, 'mouseStart');
      }
      // Direction over the last few ticks, so one count of jitter is not a turn.
      let sx = 0;
      let sy = 0;
      for (let k = 0; k < TURN_SPAN && i - k >= 1; k++) {
        sx += dy[i - k];
        sy += dp[i - k];
      }
      if (Math.hypot(sx, sy) >= MOUSE_TURN_MIN_DEG) {
        if ((dirX || dirY) && sx * dirX + sy * dirY < 0) add(i, 1, 'mouseTurn');
        dirX = sx;
        dirY = sy;
      }
    } else {
      stillRun += 1;
      if (moving && stillRun === MOUSE_STILL_TICKS) {
        moving = false;
        // The hand stopped when the view did, not when we became sure of it.
        add(i - MOUSE_STILL_TICKS + 1, 1, 'mouseStop');
      }
    }
  }

  return { acts, keyActs, alive, parts };
}

/**
 * One round's APM sums for every player.
 *
 * @param {object} meta          round meta (players, events, freezeEndTick, endTick)
 * @param {ArrayBuffer|DataView|Uint8Array} tickBuffer  stride-1 tick buffer
 * @param {{ episodes?: Array<{aSlot: number, bSlot: number, startTick: number, endTick: number, winnerSlot: number|null}>, breakdown?: boolean }} [opts]
 * @returns {Record<string, number[]>} id → APM_FIELDS sums; `{}` when unreadable.
 *   With `breakdown`, also `out.__parts[id]` per-source counts.
 */
export function roundApm(meta, tickBuffer, opts = {}) {
  const out = {};
  if (!meta?.players?.length || !tickBuffer) return out;
  const view = toView(tickBuffer);
  let header;
  try {
    header = readHeader(view);
  } catch {
    return out;
  }
  // Every action is an edge between two ticks: a strided buffer has none.
  if ((header.stride || 1) !== 1) return out;

  const rate = header.tickRate || meta.tickRate || 64;
  const tenthsPerTick = 10 / rate;
  const firstTick = header.firstTick;
  const lastTick = header.firstTick + header.tickCount - 1;
  // The key reader's stencil must fit inside the buffer at both ends.
  const live0 = Math.max(meta.freezeEndTick ?? meta.startTick ?? firstTick, firstTick + STENCIL);
  const live1 = Math.min(meta.endTick ?? lastTick, lastTick - STENCIL);
  if (live1 <= live0) return out;

  const window = Math.round(APM_WINDOW_SECONDS * rate);
  const teamOf = new Map(meta.players.map((p) => [p.id, p.team]));
  const idOfSlot = new Map(meta.players.map((p) => [p.slot, p.id]));
  const kills = meta.events?.kills || [];
  const duelsBy = new Map();
  for (const ep of opts.episodes || []) {
    if (ep?.winnerSlot === null || ep?.winnerSlot === undefined) continue;
    for (const s of [ep.aSlot, ep.bSlot]) {
      const id = idOfSlot.get(s);
      if (!id) continue;
      if (!duelsBy.has(id)) duelsBy.set(id, []);
      duelsBy.get(id).push([ep.startTick, ep.endTick]);
    }
  }
  if (opts.breakdown) out.__parts = {};

  for (const p of meta.players) {
    if (p.slot == null) continue;
    const sums = emptyApm();
    out[p.id] = sums;
    const { acts, keyActs, alive, parts } = playerActions({
      view,
      header,
      meta,
      player: p,
      from: live0,
      to: live1,
      keyMin: opts.keyMin || KEY_MIN_TICKS,
      trace: opts.breakdown === 'trace'
    });
    if (opts.breakdown) out.__parts[p.id] = parts;
    const len = acts.length;
    if (!len) continue;

    // Which ticks each window covers. Bit 1 kills, 2 death, 4 duels.
    const mask = new Uint8Array(len);
    const mark = (a, b, bit) => {
      const i0 = Math.max(0, Math.ceil(a) - live0);
      const i1 = Math.min(len - 1, Math.floor(b) - live0);
      for (let i = i0; i <= i1; i++) mask[i] |= bit;
    };
    for (const k of kills) {
      if (!Number.isFinite(k.tick)) continue;
      if (k.attacker === p.id && k.victim !== p.id && teamOf.get(k.victim) !== p.team) {
        mark(k.tick - window, k.tick, 1);
      }
      if (k.victim === p.id) mark(k.tick - window, k.tick, 2);
    }
    for (const [a, b] of duelsBy.get(p.id) || []) mark(a, b, 4);

    let aliveTicks = 0;
    const winTicks = [0, 0, 0];
    for (let i = 0; i < len; i++) {
      if (!alive[i]) continue;
      aliveTicks += 1;
      sums[0] += acts[i];
      sums[8] += keyActs[i];
      const m = mask[i];
      if (m & 1) {
        sums[2] += acts[i];
        winTicks[0] += 1;
      }
      if (m & 2) {
        sums[4] += acts[i];
        winTicks[1] += 1;
      }
      if (m & 4) {
        sums[6] += acts[i];
        winTicks[2] += 1;
      }
    }
    sums[1] = Math.round(aliveTicks * tenthsPerTick);
    sums[3] = Math.round(winTicks[0] * tenthsPerTick);
    sums[5] = Math.round(winTicks[1] * tenthsPerTick);
    sums[7] = Math.round(winTicks[2] * tenthsPerTick);
  }
  return out;
}
