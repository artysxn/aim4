// ---------------------------------------------------------------------------
// demoparser/adapters/laihoe.js
// Adapter for https://github.com/LaihoE/demoparser (npm @laihoe/demoparser2).
//
// Everything specific to that package lives in this file: loading the native
// module, holding the demo's bytes, and the calls that read header, events,
// ticks and grenades. What is done with those rows (rounds, roster, flights,
// packing) is shared with every other adapter and lives in ./assemble.js.
//
// This was the only parser until Awpy 3 (./awpy.js) took over as the default.
// It stays registered as the fallback for hosts with no Python, and its row
// and event field names are the vocabulary assemble.js is written against.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { availableMemoryMb, freeMemoryMb } from '../../replays/hostMemory.js';
import {
  assembleDemo,
  PROP_ONGROUND,
  PROP_DUCKED,
  PROP_DUCK_AMOUNT
} from './assemble.js';

// Re-exported for the tests and scripts that import them from here.
export { batchSpans, buildFlights, isGunName, simplifyPath } from './assemble.js';


const require = createRequire(import.meta.url);

export const name = 'laihoe/demoparser2';

let pkg = null;
let loadError = null;

/** Lazy require so the site boots even when the native module is absent. */
function parser() {
  if (pkg) return pkg;
  if (loadError) throw loadError;
  try {
    pkg = require('@laihoe/demoparser2');
    return pkg;
  } catch (err) {
    loadError = new Error(
      'Demo parsing needs @laihoe/demoparser2. Install it with ' +
        '`npm install @laihoe/demoparser2` on the backend host, then restart. ' +
        `(original error: ${err.message})`
    );
    throw loadError;
  }
}

export function isAvailable() {
  try {
    parser();
    return true;
  } catch {
    return false;
  }
}

// ---- where the bytes come from ---------------------------------------------

/**
 * Hand every parser call the same bytes instead of the same path.
 *
 * Each demoparser entry point decodes from byte 0 forward, so given a path it
 * re-opens and re-reads the file every time. One parse makes ~13 such calls
 * (events, grenades, buys, the roster probe and one per tick batch), and because
 * each stops at its last wanted tick they add up to about 8.3x the file:
 *
 *   events 100% | roster 4% | grenades 100% | buys 98% | batches 15..100%
 *
 * For a 322 MB demo that is 2.7 GB of reads. On a host with room to cache the
 * file that is nearly free, which is exactly why it went unnoticed — but the
 * backend has 3.8 GB of RAM and the parse process alone holds ~970 MB of it, so
 * the file cannot stay resident and those reads land on the volume. At 80-150
 * MB/s that is 18-33 seconds of pure waiting, spread across the batches, which
 * is what shows up as seconds per round on the progress bar.
 *
 * demoparser2 takes `string | Buffer` everywhere, so reading once turns 8.3
 * passes into 1. The cost is one more copy of the demo held for the length of
 * the parse — and only that. Peak memory otherwise tracks BATCH_TICKS, not file
 * size: measured in path mode, a 519 MB and a 393 MB demo both peak around
 * 400-460 MB at 24 000 ticks a batch, and both climb to ~570 MB at 48 000. So
 * the question this has to answer is narrow: is there room for the file on top
 * of what the parse was going to hold anyway?
 *
 * PARSE_RESERVE_MB is that "anyway" figure. The backend reports ~970 MB at
 * 24 000 (roughly double what the same work costs on Windows, which is glibc
 * holding freed pages rather than extra work), so the default leaves 1.2 GB
 * clear and buffers only what fits underneath. Being wrong is survivable rather
 * than fatal: the kernel kills the parse process alone, and jobs.js retries
 * with buffering off before it starts shrinking the batch.
 *
 * @param {string} file
 * @returns {{ ref: string|Buffer, buffered: boolean, sizeMb: number }}
 */

/** What the parse holds regardless of the demo, at the default batch size. */
const PARSE_RESERVE_MB = Number(process.env.AIM4_PARSE_RESERVE_MB || 1200);

function openDemo(file) {
  let sizeMb = 0;
  try {
    sizeMb = Math.round(fs.statSync(file).size / 1048576);
  } catch {
    return { ref: file, buffered: false, sizeMb: 0 };
  }

  const mode = process.env.AIM4_PARSE_BUFFER;
  const forced = mode === '1' || mode === 'true';
  const banned = mode === '0' || mode === 'false';

  const freeMb = freeMemoryMb();
  // Two independent limits. The reserve is about this moment (is the memory
  // there); the quarter-of-the-box cap is about proportion, so a host that
  // happens to look idle cannot be talked into holding half of itself for a
  // speed-up.
  const fits = sizeMb + PARSE_RESERVE_MB <= freeMb;
  const modest = sizeMb <= Math.round(availableMemoryMb() / 4);
  const room = sizeMb > 0 && fits && modest;

  if (banned || !(forced || room)) {
    if (!banned && sizeMb) {
      console.log(
        `[parse] ${sizeMb} MB demo stays on disk (re-read each pass): ${freeMb} MB free, ` +
          `needs ${sizeMb + PARSE_RESERVE_MB} MB${modest ? '' : ', and over a quarter of the host'}`
      );
    }
    return { ref: file, buffered: false, sizeMb };
  }

  try {
    const buf = fs.readFileSync(file);
    console.log(`[parse] holding ${sizeMb} MB demo in memory (${freeMb} MB free)`);
    return { ref: buf, buffered: true, sizeMb };
  } catch {
    // Failing to allocate it is not a reason to fail the parse; the path still
    // works, just slower.
    return { ref: file, buffered: false, sizeMb };
  }
}

export function version() {
  try {
    return require('@laihoe/demoparser2/package.json').version || 'unknown';
  } catch {
    return 'unavailable';
  }
}

// Per-tick props.
//
// `inventory` is deliberately NOT here. It returns an array per player per
// tick, so a full match asks for over a million small arrays and that single
// prop dominates everything else a parse allocates. The loadout only matters
// once per round, so it is fetched separately at the freezetime ticks below.
// Same reasoning for `balance` and `current_equip_value`: both are buy-time
// facts, not per-tick ones.
const TICK_PROPS = [
  'X',
  'Y',
  'Z',
  'pitch',
  'yaw',
  'health',
  'armor_value',
  'active_weapon_name',
  'is_alive',
  'team_num',
  'flash_duration',
  'is_scoped',
  'has_helmet',
  'is_defusing',
  PROP_ONGROUND,
  PROP_DUCKED,
  PROP_DUCK_AMOUNT
];

// Older parser builds reject unknown props, so a rejected sweep retries with
// just these, which have existed for as long as the binding has.
const CORE_PROPS = [
  'X',
  'Y',
  'Z',
  'pitch',
  'yaw',
  'health',
  'armor_value',
  'active_weapon_name',
  'is_alive',
  'team_num'
];

/** Read once per round, at freezetime end: what each player bought. */
const BUY_PROPS = ['inventory', 'balance', 'current_equip_value', 'team_num'];

let propMode = null; // 'full' | 'core', decided on the first sweep of a demo

/**
 * Uniform reader over whichever shape parseTicks returns.
 *
 * structOfArrays gives back one array per prop instead of one object per row,
 * which drops the per-object overhead across a million-plus rows. Not every
 * build honors the flag, so this normalizes both shapes to an indexed reader
 * and the callers never learn which one they got.
 */
function readTicks(src, props, ticks, { structOfArrays = true } = {}) {
  const p = parser();
  let raw;
  if (propMode !== 'core') {
    try {
      raw = p.parseTicks(src, props, ticks, null, structOfArrays);
      propMode = 'full';
    } catch (err) {
      if (propMode === 'full') throw err;
      propMode = 'core';
    }
  }
  if (raw === undefined) {
    raw = p.parseTicks(src, CORE_PROPS, ticks, null, structOfArrays);
  }
  return tickReader(raw);
}

export function tickReader(raw) {
  // Array of row objects: the classic shape.
  if (Array.isArray(raw)) {
    return { length: raw.length, at: (i) => raw[i] };
  }
  // Struct of arrays: { X: [...], Y: [...], tick: [...], ... }
  const cols = {};
  let length = 0;
  for (const [key, value] of Object.entries(raw || {})) {
    if (Array.isArray(value)) {
      cols[key] = value;
      if (value.length > length) length = value.length;
    }
  }
  const keys = Object.keys(cols);
  // One reused view object rather than a fresh one per row: callers consume
  // each row immediately, and allocating a million short-lived objects here
  // would undo the point of asking for columns.
  const view = {};
  return {
    length,
    at(i) {
      for (const k of keys) view[k] = cols[k][i];
      return view;
    }
  };
}

function readEvents(src, names) {
  const p = parser();
  try {
    return p.parseEvents(
      src,
      names,
      ['X', 'Y', 'Z', 'yaw', 'pitch'],
      ['total_rounds_played', 'is_warmup_period']
    );
  } catch {
    // Extra-field support varies by build; the bare form is always accepted.
    try {
      return p.parseEvents(src, names);
    } catch (err) {
      // Not "this demo has no rounds". When even the bare call throws, the
      // parser cannot decode the file at all, which is what happens to a demo
      // from a CS2 build newer than the installed demoparser2 (0.41.3 throws
      // VectorResizeFailure / EntityNotFound from patch 14197 on). Returning
      // an empty list here reported every such demo as "No completed rounds".
      throw new Error(
        `demoparser2 ${version()} could not read this demo (${err?.message || err}). ` +
          'It is probably from a newer CS2 build than this parser supports.'
      );
    }
  }
}

/**
 * @param {string} file  absolute path to a .dem
 * @param {{onProgress?: (p: {stage: string, round?: number, total?: number}) => void}} [opts]
 */
export async function parseDemo(file, opts = {}) {
  const p = parser();
  propMode = null;

  // Read the demo once and hand the same bytes to every call below, when there
  // is room for it. See openDemo: on a path, each call re-reads the file, and
  // they add up to ~8.3 passes over it.
  const { ref: src, buffered, sizeMb } = openDemo(file);

  return assembleDemo(
    {
      name,
      version,
      info: { buffered, sizeMb },
      header: () => p.parseHeader(src) || {},
      events: (names) => readEvents(src, names),
      rosterRows: (tick) => readTicks(src, CORE_PROPS, [tick], { structOfArrays: false }),
      buyRows: (ticks) => readTicks(src, BUY_PROPS, ticks, { structOfArrays: false }),
      tickRows(from, to) {
        const wanted = [];
        for (let t = from; t <= to; t++) wanted.push(t);
        return readTicks(src, TICK_PROPS, wanted);
      },
      // `false` = projectiles only. Carried grenades report the holder's
      // position for the whole match and are ~90% of the rows.
      grenadeRows: () => p.parseGrenades(src, null, false) || []
    },
    opts
  );
}
