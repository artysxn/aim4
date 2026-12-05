// ---------------------------------------------------------------------------
// demoparser/adapters/awpy.js
// Adapter for Awpy 3 (https://github.com/pnxenopoulos/awpy), the default
// parser since 2026-12.
//
// Awpy is a Python package around a Rust parser, so it runs as a child
// process: awpy_bridge.py keeps the demo open and answers requests over
// stdin/stdout. This file owns that process and turns what it returns into the
// rows ./assemble.js expects. Nothing outside this folder knows Python is
// involved.
//
// Why it replaced demoparser2: it seeks into the demo instead of decoding from
// the start on every call. A 393 MB match that took ~17 s takes a few seconds,
// and a window of ticks costs the same wherever it sits in the file.
//
// Setup (once per host):  npm run awpy:setup
// That builds a private virtualenv in ~/.aim4/awpy. To use another interpreter
// set AIM4_AWPY_PYTHON to its path. With no usable Python the registry in
// ../index.js falls back to demoparser2, so the site keeps parsing either way.
//
// The assembler speaks demoparser2's field names. Three things differ in Awpy
// and are translated here, in one place:
//
//   weapon names   Awpy says `incendiary`, `hkp2000`, `knife_karambit`;
//                  demoparser2 said "Incendiary Grenade", "P2000", "Karambit",
//                  and stored loadouts are in that spelling. See DISPLAY_NAMES.
//   event players  Awpy's raw events carry a user id, not a steamid. Its
//                  datasets (kills, damages, shots, bomb) carry steamids and
//                  are used wherever one exists; the few raw events left are
//                  resolved through userIdResolver().
//   rounds         CS2 demos no longer record round_start / round_end. Awpy
//                  derives rounds from the game rules; those rows are handed
//                  to the assembler as the events it looks for.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  assembleDemo,
  PROP_ONGROUND,
  PROP_DUCKED,
  PROP_DUCK_AMOUNT
} from './assemble.js';

export const name = 'awpy';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(HERE, 'awpy_bridge.py');

/** Oldest Awpy this adapter works with. 2.x has a different API entirely. */
const MIN_MAJOR = 3;

// ---- finding Python -------------------------------------------------------

/** Where `npm run awpy:setup` puts the virtualenv. */
export function venvDir() {
  return process.env.AIM4_AWPY_VENV || path.join(os.homedir(), '.aim4', 'awpy');
}

function venvPython(dir) {
  return process.platform === 'win32'
    ? path.join(dir, 'Scripts', 'python.exe')
    : path.join(dir, 'bin', 'python');
}

/** Interpreters to try, most specific first. */
function candidates() {
  const list = [];
  if (process.env.AIM4_AWPY_PYTHON) list.push(process.env.AIM4_AWPY_PYTHON);
  list.push(venvPython(venvDir()));
  // The container image builds its virtualenv here (see Dockerfile).
  if (process.platform !== 'win32') list.push('/opt/awpy/bin/python');
  list.push(process.platform === 'win32' ? 'python' : 'python3');
  return list;
}

let probed = null; // { python, version } | { error }

/**
 * Find an interpreter that can import Awpy 3. Synchronous because the adapter
 * registry asks "are you available" synchronously; it runs once per process
 * and the answer is kept.
 */
function probe() {
  if (probed) return probed;
  const tried = [];
  for (const python of candidates()) {
    // A path that is not there is skipped without paying for a spawn.
    if (path.isAbsolute(python) && !fs.existsSync(python)) {
      tried.push(`${python}: not found`);
      continue;
    }
    let res;
    try {
      res = spawnSync(
        python,
        ['-c', 'import awpy, numpy, polars; print(awpy.__version__)'],
        { encoding: 'utf8', timeout: 30000, windowsHide: true }
      );
    } catch (err) {
      tried.push(`${python}: ${err.message}`);
      continue;
    }
    const version = String(res.stdout || '').trim();
    if (res.status === 0 && Number.parseInt(version, 10) >= MIN_MAJOR) {
      probed = { python, version };
      return probed;
    }
    const why =
      res.error?.message ||
      (res.status === 0
        ? `awpy ${version} is too old`
        : String(res.stderr || '').trim().split(/\r?\n/).pop() || `exit ${res.status}`);
    tried.push(`${python}: ${why}`);
  }
  probed = {
    error: new Error(
      'Demo parsing with Awpy needs Python 3.11+ with awpy 3 installed. Run ' +
        '`npm run awpy:setup`, or point AIM4_AWPY_PYTHON at an interpreter that ' +
        `has it. Tried: ${tried.join('; ')}`
    )
  };
  return probed;
}

export function isAvailable() {
  return !probe().error;
}

export function version() {
  const p = probe();
  return p.error ? 'unavailable' : p.version;
}

// ---- the bridge process ---------------------------------------------------

/**
 * Worker threads for Awpy and Polars. Both size their pools to the machine,
 * and every thread keeps its own allocator cache: on a 32-core PC a 519 MB
 * demo peaked at 1.75 GB resident, against 1.3 GB with four threads, for the
 * same 7.5 s. (About 0.5 GB of either figure is the demo file itself, mapped
 * from disk rather than allocated.) Four is where the time stops improving.
 */
function bridgeThreads() {
  const asked = Number(process.env.AIM4_AWPY_THREADS);
  if (asked > 0) return String(Math.floor(asked));
  const cores = os.availableParallelism?.() ?? os.cpus().length;
  return String(Math.max(1, Math.min(4, cores)));
}

/** One awpy_bridge.py process: requests go in order, replies come back in order. */
class Bridge {
  constructor(python) {
    this.waiting = [];
    this.stderr = '';
    this.dead = null;
    const threads = bridgeThreads();
    this.proc = spawn(python, ['-X', 'utf8', BRIDGE], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        PYTHONIOENCODING: 'utf-8',
        // The bridge's own bytecode cache would land in the source tree.
        PYTHONDONTWRITEBYTECODE: '1',
        POLARS_MAX_THREADS: process.env.POLARS_MAX_THREADS || threads,
        RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS || threads
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => {
      // Only the tail matters, and a chatty library must not grow this forever.
      this.stderr = (this.stderr + chunk).slice(-4000);
    });
    this.proc.stdin.on('error', () => {
      /* the exit handler reports it */
    });
    const lines = readline.createInterface({ input: this.proc.stdout });
    lines.on('line', (line) => {
      const next = this.waiting.shift();
      if (!next) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        next.reject(new Error(`Awpy bridge sent something that is not JSON: ${line.slice(0, 200)}`));
        return;
      }
      if (msg.ok === false) next.reject(new Error(`Awpy: ${msg.error}`));
      else next.resolve(msg);
    });
    const fail = (why) => {
      if (this.dead) return;
      const tail = this.stderr.trim().split(/\r?\n/).slice(-3).join(' | ');
      this.dead = new Error(`Awpy bridge stopped (${why})${tail ? `: ${tail}` : ''}`);
      for (const w of this.waiting.splice(0)) w.reject(this.dead);
    };
    this.proc.on('error', (err) => fail(err.message));
    this.proc.on('exit', (code, signal) => fail(signal ? `signal ${signal}` : `exit ${code}`));
    // The script announces itself before reading anything.
    this.ready = new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  async call(req) {
    await this.ready;
    if (this.dead) throw this.dead;
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      this.proc.stdin.write(`${JSON.stringify(req)}\n`);
    });
  }

  /**
   * Ask it to stop, then close its stdin. End-of-input ends the script on its
   * own, which matters on Windows: a virtualenv's python.exe is a launcher
   * with the real interpreter as its child, and killing the launcher leaves
   * the child running.
   */
  close() {
    if (this.dead) return;
    try {
      this.proc.stdin.write('{"op":"close"}\n');
      this.proc.stdin.end();
    } catch {
      /* already gone */
    }
    const timer = setTimeout(() => {
      try {
        this.proc.kill();
      } catch {
        /* already gone */
      }
    }, 5000);
    timer.unref?.();
    this.proc.on('exit', () => clearTimeout(timer));
  }
}

// ---- names ----------------------------------------------------------------

/**
 * Awpy item stem -> the name demoparser2 gave the same item.
 *
 * Every loadout stored so far uses demoparser2's display names, and the tick
 * buffer's weapon dictionary is built from them (through bareWeapon). Awpy
 * names an item by its class stem, so the two spell most things differently
 * and a few incompatibly (`incendiary` vs "Incendiary Grenade"). Translating
 * here keeps a demo parsed today identical to the same demo parsed last month.
 * A stem that is not listed passes through unchanged.
 */
const DISPLAY_NAMES = {
  // Pistols
  deagle: 'Desert Eagle',
  revolver: 'R8 Revolver',
  elite: 'Dual Berettas',
  fiveseven: 'Five-SeveN',
  glock: 'Glock-18',
  hkp2000: 'P2000',
  usp_silencer: 'USP-S',
  p250: 'P250',
  cz75a: 'CZ75-Auto',
  tec9: 'Tec-9',
  taser: 'Zeus x27',
  // Rifles and snipers
  ak47: 'AK-47',
  aug: 'AUG',
  awp: 'AWP',
  famas: 'FAMAS',
  g3sg1: 'G3SG1',
  galilar: 'Galil AR',
  m4a1: 'M4A4',
  m4a1_silencer: 'M4A1-S',
  scar20: 'SCAR-20',
  sg556: 'SG 553',
  ssg08: 'SSG 08',
  // SMGs and heavy
  bizon: 'PP-Bizon',
  mac10: 'MAC-10',
  mp5sd: 'MP5-SD',
  mp7: 'MP7',
  mp9: 'MP9',
  p90: 'P90',
  ump45: 'UMP-45',
  m249: 'M249',
  mag7: 'MAG-7',
  negev: 'Negev',
  nova: 'Nova',
  sawedoff: 'Sawed-Off',
  xm1014: 'XM1014',
  // Utility and the bomb
  flashbang: 'Flashbang',
  hegrenade: 'High Explosive Grenade',
  smokegrenade: 'Smoke Grenade',
  molotov: 'Molotov',
  incendiary: 'Incendiary Grenade',
  decoy: 'Decoy Grenade',
  c4: 'C4 Explosive',
  // Knives. The two default knives keep their stems in demoparser2 as well.
  knife: 'knife',
  knife_t: 'knife_t',
  bayonet: 'Bayonet',
  knife_css: 'Classic Knife',
  knife_flip: 'Flip Knife',
  knife_gut: 'Gut Knife',
  knife_karambit: 'Karambit',
  knife_m9_bayonet: 'M9 Bayonet',
  knife_tactical: 'Huntsman Knife',
  knife_falchion: 'Falchion Knife',
  knife_survival_bowie: 'Bowie Knife',
  knife_butterfly: 'Butterfly Knife',
  knife_push: 'Shadow Daggers',
  knife_cord: 'Paracord Knife',
  knife_canis: 'Survival Knife',
  knife_ursus: 'Ursus Knife',
  knife_gypsy_jackknife: 'Navaja Knife',
  knife_outdoor: 'Nomad Knife',
  knife_stiletto: 'Stiletto Knife',
  knife_widowmaker: 'Talon Knife',
  knife_skeleton: 'Skeleton Knife',
  knife_kukri: 'Kukri Knife'
};

export function displayName(stem) {
  if (stem === null || stem === undefined || stem === '') return null;
  const key = String(stem).replace(/^weapon_/, '');
  return DISPLAY_NAMES[key] || String(stem);
}

/**
 * Awpy's comma-joined inventory -> a loadout in demoparser2's spelling.
 *
 * Awpy names each item once and counts grenades separately. A second
 * flashbang is the only duplicate the game allows, and demoparser2 listed it
 * twice, so it is listed twice here.
 */
export function inventoryNames(inventory, flashbangs = 1, fix = (stem) => stem) {
  if (!inventory) return [];
  const out = [];
  for (const part of String(inventory).split(',')) {
    const stem = part.trim();
    if (!stem) continue;
    const copies = stem === 'flashbang' ? Math.max(1, Number(flashbangs) || 1) : 1;
    for (let i = 0; i < copies; i++) out.push(displayName(fix(stem)));
  }
  return out;
}

/** The first tick a demo has player data for. */
const FIRST_TICK = 1;

const TEAM_NUM = { terrorist: 2, 'counter-terrorist': 3 };
const SIDE_CODE = { terrorist: 'T', 'counter-terrorist': 'CT' };

// ---- shaping tables into event rows ---------------------------------------

/** Raw event values all arrive as strings; these read them back. */
const n = (v) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const flag = (v) => v === true || v === 'true' || v === 1 || v === '1';
const len = (table) => {
  for (const key in table || {}) return table[key].length;
  return 0;
};

/**
 * Raw events name players by user id. Awpy resolves steamids only in its
 * datasets, so the mapping is recovered from the three places where a raw
 * event and a dataset describe the same thing row for row: weapon_fire and
 * shots, player_hurt and damages, player_death and kills. Only the acting
 * player's own id is used (the shooter, the victim), never an attacker field,
 * which is not a player at all when the world did the damage.
 *
 * A user id is a server slot and can change hands if someone leaves and
 * another player joins, so each id keeps a timeline and a lookup takes the
 * owner at that tick.
 *
 * @returns {(userid: unknown, tick: number) => string} steamid or ''
 */
export function userIdResolver(raw = {}, datasets = {}) {
  const seen = []; // [tick, userid, steamid]
  const pair = (rawTable, dataset, steamCol) => {
    const ids = rawTable?.userid;
    const steams = dataset?.[steamCol];
    if (!ids || !steams || ids.length !== steams.length) return;
    const rawTicks = rawTable.tick || [];
    const dsTicks = dataset.tick || [];
    for (let i = 0; i < ids.length; i++) {
      // Row-for-row only holds while both tables agree on the tick.
      if (n(rawTicks[i]) !== n(dsTicks[i])) return;
    }
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] === null || ids[i] === undefined || !steams[i]) continue;
      seen.push([n(rawTicks[i]), String(ids[i]), String(steams[i])]);
    }
  };
  pair(raw.weapon_fire, datasets.shots, 'steamid');
  pair(raw.player_hurt, datasets.damages, 'victim_steamid');
  pair(raw.player_death, datasets.kills, 'victim_steamid');
  seen.sort((a, b) => a[0] - b[0]);

  const timelines = new Map(); // userid -> [{ from, steam }]
  for (const [tick, id, steam] of seen) {
    let runs = timelines.get(id);
    if (!runs) timelines.set(id, (runs = []));
    if (!runs.length || runs[runs.length - 1].steam !== steam) runs.push({ from: tick, steam });
  }

  return (userid, tick) => {
    if (userid === null || userid === undefined || userid === '') return '';
    const runs = timelines.get(String(userid));
    if (!runs) return '';
    let owner = runs[0].steam;
    for (const run of runs) {
      if (run.from > tick) break;
      owner = run.steam;
    }
    return owner;
  };
}

/**
 * Weapons that share an entity class with a twin, by item definition index.
 *
 * Awpy names a held weapon mostly from its entity class, and on some servers
 * that is not enough: on a FACEIT demo it called ten of sixteen M4A1-S kills'
 * weapons an M4A4 (the kill feed, which the game writes itself, said M4A1-S;
 * demoparser2, which reads the definition index, agreed with the kill feed).
 * The demo does record the truth each time a weapon reaches a player:
 * item_pickup carries the definition index. So for these pairs the name Awpy
 * gives is replaced by the player's latest pickup from the same pair.
 */
const VARIANT_BY_DEFINDEX = {
  16: 'm4a1',
  60: 'm4a1_silencer',
  32: 'hkp2000',
  61: 'usp_silencer',
  1: 'deagle',
  64: 'revolver',
  33: 'mp7',
  23: 'mp5sd',
  36: 'p250',
  63: 'cz75a'
};
const VARIANT_PAIR = {
  m4a1: 'm4',
  m4a1_silencer: 'm4',
  hkp2000: 'p2000',
  usp_silencer: 'p2000',
  deagle: 'deagle',
  revolver: 'deagle',
  mp7: 'mp7',
  mp5sd: 'mp7',
  p250: 'p250',
  cz75a: 'p250'
};

/**
 * @returns {(steamid: string, tick: number, stem: string) => string} the stem
 *   to use: the player's latest pickup from the same pair at or before `tick`,
 *   or `stem` unchanged when it is not one of a pair or nothing was recorded.
 */
export function variantResolver(raw = {}, steamOf = () => '') {
  const items = raw.item_pickup || {};
  const byOwner = new Map(); // `${steamid}:${pair}` -> { ticks: number[], stems: string[] }
  const count = len(items);
  if (items.defindex) {
    for (let i = 0; i < count; i++) {
      const stem = VARIANT_BY_DEFINDEX[n(items.defindex[i])];
      if (!stem) continue;
      const tick = n(items.tick[i]);
      const steam = steamOf(items.userid?.[i], tick);
      if (!steam) continue;
      const key = `${steam}:${VARIANT_PAIR[stem]}`;
      let line = byOwner.get(key);
      if (!line) byOwner.set(key, (line = { ticks: [], stems: [] }));
      line.ticks.push(tick);
      line.stems.push(stem);
    }
  }
  return (steamid, tick, stem) => {
    const pair = VARIANT_PAIR[stem];
    if (!pair) return stem;
    const line = byOwner.get(`${steamid}:${pair}`);
    if (!line) return stem;
    // Last pickup at or before the tick. Events arrive in tick order.
    let lo = 0;
    let hi = line.ticks.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (line.ticks[mid] <= tick) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found < 0 ? stem : line.stems[found];
  };
}

/** Raw detonation events the assembler pairs with projectile flights. */
const DETONATIONS = [
  'smokegrenade_detonate',
  'hegrenade_detonate',
  'flashbang_detonate',
  'decoy_started',
  'inferno_startburn'
];

/**
 * player_hurt.hitgroup, in the words demoparser2 used for it.
 *
 * The raw event has the engine's number. demoparser2 turned it into a name
 * and the assembler stores whatever shared/sim3d/flinch.js recognises of it,
 * which is head, chest, stomach and generic: its spelling for limbs
 * (`right_arm`) is not one flinch.js knows, so limb hits have always been
 * stored with no hitgroup. Handing over the bare number instead would store
 * `rightarm` for them, which is more correct and is also a change to what a
 * parse of the same demo produces. That belongs with a PARSER_REVISION bump,
 * not inside a parser swap, so the old words are kept.
 */
const HITGROUP_NAMES = [
  'generic',
  'head',
  'chest',
  'stomach',
  'left_arm',
  'right_arm',
  'left_leg',
  'right_leg',
  'neck',
  null,
  'gear'
];

export function hitgroupLabel(value) {
  if (value === null || value === undefined || value === '') return '';
  const i = Number(value);
  if (!Number.isInteger(i)) return String(value);
  return HITGROUP_NAMES[i] ?? String(value);
}

// BOMB SITE. Awpy's bomb dataset knows the site by letter (`bombsite`: A or
// B). It is not passed to the assembler, on purpose. demoparser2 reported the
// site as an entity index, the assembler reads anything that is not literally
// 1 or 'B' as 'A', and so every round stored so far says site A. Passing the
// real letter would be correct and would also change the output of a parse.
// Like the hitgroup above it is left for a PARSER_REVISION bump: add
// `site: bomb.bombsite[i]` to the rows below and bump the revision together.

/** Awpy's bomb dataset names -> the events demoparser2 emitted. */
const BOMB_EVENTS = {
  finish_plant: 'bomb_planted',
  defuse: 'bomb_defused',
  drop: 'bomb_dropped',
  pickup: 'bomb_pickup'
};

/**
 * Every event row the assembler asks for, in demoparser2's shape.
 * Pure, so it can be tested without a demo.
 *
 * @param {{ datasets: object, raw: object }} tables  from the bridge
 * @returns {Array<object>}
 */
export function shapeEvents(tables) {
  const ds = tables?.datasets || {};
  const raw = tables?.raw || {};
  const steamOf = userIdResolver(raw, ds);
  const out = [];

  // Rounds. Awpy has already decided which rounds are real, so each row
  // becomes the four boundary events and none carries a round number: the
  // assembler's de-duplication is for a parser that repeats them.
  //
  // All four ticks come from Awpy's round table, including freeze end and the
  // official end, which the demo also records as events. The raw events were
  // tried and are worse: a warmup leaves a stray round_freeze_end near the
  // start of the file, and paired with Awpy's start tick for round 1 (which
  // reaches back that far) it moved the first round's freeze end by two
  // minutes on a real demo.
  const rounds = ds.rounds || {};
  const preRounds = out.length;
  for (let i = 0; i < len(rounds); i++) {
    // A knife round is not a round of the match: it has no economy and would
    // shift every pistol round after it by one.
    if (rounds.is_knife_round?.[i]) continue;
    const end = rounds.end_tick[i];
    if (end === null) continue;
    // No start tick means the recording began inside this round (tournament
    // GOTV demos often start as round 1 goes live). It is still a round: it
    // starts at the first tick on disk and has no freeze end, which is the
    // shape the assembler recognises and keeps. Only a first row can be one.
    const start = rounds.start_tick[i] ?? (out.length === preRounds ? FIRST_TICK : null);
    if (start === null) continue;
    out.push({ event_name: 'round_start', tick: start });
    if (rounds.freeze_end_tick[i] !== null) {
      out.push({ event_name: 'round_freeze_end', tick: rounds.freeze_end_tick[i] });
    }
    out.push({
      event_name: 'round_end',
      tick: end,
      winner: SIDE_CODE[rounds.winner_side?.[i]] ?? rounds.winner?.[i] ?? null,
      reason: rounds.reason?.[i] ?? null,
      total_rounds_played: 0
    });
    // An official end equal to the end tick is Awpy filling in a last round
    // the recording stopped on. It is left out so the assembler applies its
    // own rule for that case (the end plus five seconds of aftermath).
    const official = rounds.official_end_tick[i];
    if (official !== null && official > end) {
      out.push({ event_name: 'round_officially_ended', tick: official });
    }
  }

  // Kills and damage come from the RAW events, with players resolved here.
  //
  // Awpy's kills and damages datasets are the same rows with steamids already
  // filled in, and they would be the obvious thing to use. They differ from
  // the raw event in ways that change what gets stored:
  //   - burn damage loses its attacker once the thrower's pawn is gone (the
  //     raw event still names them), which silently drops molotov damage;
  //   - the weapon is corrected to the gun actually held (`usp_silencer`),
  //     where the event, and every round stored so far, says `hkp2000`.
  // The datasets are the fallback for a demo whose raw events are missing.
  const deaths = raw.player_death || {};
  const kills = ds.kills || {};
  if (len(deaths)) {
    for (let i = 0; i < len(deaths); i++) {
      const tick = n(deaths.tick[i]);
      out.push({
        event_name: 'player_death',
        tick,
        user_steamid: steamOf(deaths.userid?.[i], tick),
        attacker_steamid: steamOf(deaths.attacker?.[i], tick),
        assister_steamid: steamOf(deaths.assister?.[i], tick),
        weapon: deaths.weapon?.[i] || '',
        headshot: flag(deaths.headshot?.[i]),
        noscope: flag(deaths.noscope?.[i]),
        thrusmoke: flag(deaths.thrusmoke?.[i]),
        penetrated: n(deaths.penetrated?.[i]),
        attackerblind: flag(deaths.attackerblind?.[i])
      });
    }
  } else {
    for (let i = 0; i < len(kills); i++) {
      out.push({
        event_name: 'player_death',
        tick: kills.tick[i],
        user_steamid: kills.victim_steamid[i],
        attacker_steamid: kills.attacker_steamid[i],
        assister_steamid: kills.assister_steamid[i],
        weapon: kills.weapon[i],
        headshot: flag(kills.headshot[i]),
        noscope: flag(kills.noscope[i]),
        thrusmoke: flag(kills.thrusmoke[i]),
        penetrated: n(kills.penetrated[i]),
        attackerblind: false
      });
    }
  }

  const hurts = raw.player_hurt || {};
  const damages = ds.damages || {};
  if (len(hurts)) {
    for (let i = 0; i < len(hurts); i++) {
      const tick = n(hurts.tick[i]);
      out.push({
        event_name: 'player_hurt',
        tick,
        attacker_steamid: steamOf(hurts.attacker?.[i], tick),
        user_steamid: steamOf(hurts.userid?.[i], tick),
        dmg_health: n(hurts.dmg_health?.[i]),
        weapon: hurts.weapon?.[i] || '',
        hitgroup: hitgroupLabel(hurts.hitgroup?.[i])
      });
    }
  } else {
    for (let i = 0; i < len(damages); i++) {
      out.push({
        event_name: 'player_hurt',
        tick: damages.tick[i],
        attacker_steamid: damages.attacker_steamid[i],
        user_steamid: damages.victim_steamid[i],
        dmg_health: damages.dmg_health[i],
        weapon: damages.weapon[i],
        hitgroup: hitgroupLabel(damages.hitgroup[i])
      });
    }
  }

  // Shots and bomb events carry the player's state one tick before the event
  // (px.., read back by the bridge; see with_player_state there). Awpy's own
  // position is the fallback when that tick has no row for the player.
  const shots = ds.shots || {};
  for (let i = 0; i < len(shots); i++) {
    out.push({
      event_name: 'weapon_fire',
      tick: shots.tick[i],
      user_steamid: shots.steamid[i],
      weapon: shots.weapon[i],
      user_X: shots.px?.[i] ?? shots.x[i],
      user_Y: shots.py?.[i] ?? shots.y[i],
      user_Z: shots.pz?.[i] ?? shots.z[i],
      user_yaw: shots.pyaw?.[i] ?? shots.yaw[i],
      user_pitch: shots.ppitch?.[i] ?? shots.pitch[i]
    });
  }

  // Bomb. No `site` is passed on, deliberately: see BOMB SITE below.
  const bomb = ds.bomb || {};
  for (let i = 0; i < len(bomb); i++) {
    const event = BOMB_EVENTS[bomb.event[i]];
    if (!event) continue;
    out.push({
      event_name: event,
      tick: bomb.tick[i],
      user_steamid: bomb.steamid[i],
      user_X: bomb.px?.[i] ?? bomb.x[i],
      user_Y: bomb.py?.[i] ?? bomb.y[i],
      user_Z: bomb.pz?.[i] ?? bomb.z[i]
    });
  }
  const exploded = raw.bomb_exploded || {};
  for (let i = 0; i < len(exploded); i++) {
    const tick = n(exploded.tick[i]);
    out.push({
      event_name: 'bomb_exploded',
      tick,
      user_steamid: steamOf(exploded.userid?.[i], tick)
    });
  }

  // Pickups, from the raw event, as before. Awpy also has an `item_events`
  // dataset built from inventory changes, which knows about DROPS (the demo
  // never records item_remove, so the site has always inferred them). Storing
  // those is a change to the output and waits for a PARSER_REVISION bump.
  for (const eventName of ['item_pickup', 'item_remove']) {
    const items = raw[eventName] || {};
    for (let i = 0; i < len(items); i++) {
      const tick = n(items.tick[i]);
      out.push({
        event_name: eventName,
        tick,
        user_steamid: steamOf(items.userid?.[i], tick),
        item: items.item?.[i] || ''
      });
    }
  }

  const killed = raw.entity_killed || {};
  for (let i = 0; i < len(killed); i++) {
    out.push({
      event_name: 'entity_killed',
      tick: n(killed.tick[i]),
      entindex_killed: n(killed.entindex_killed?.[i]),
      entindex_attacker: n(killed.entindex_attacker?.[i]),
      entindex_inflictor: n(killed.entindex_inflictor?.[i]),
      damagebits: n(killed.damagebits?.[i])
    });
  }

  for (const eventName of DETONATIONS) {
    const dets = raw[eventName] || {};
    for (let i = 0; i < len(dets); i++) {
      const tick = n(dets.tick[i]);
      out.push({
        event_name: eventName,
        tick,
        user_steamid: steamOf(dets.userid?.[i], tick),
        entityid: n(dets.entityid?.[i]),
        x: n(dets.x?.[i]),
        y: n(dets.y?.[i]),
        z: n(dets.z?.[i])
      });
    }
  }

  return out;
}

/**
 * Awpy's projectile samples -> the rows buildFlights groups into throws.
 *
 * Awpy writes a row only on a tick the projectile moved. A grenade that comes
 * to rest before it goes off (an HE rolling to a stop, a flash on the floor)
 * has no rows for those last ticks, and a smoke has none for the 18 seconds it
 * sits there smoking. demoparser2 wrote a row for every tick the entity
 * existed, and the assembler depends on that in two places: it pairs a flight
 * with its detonation by the flight's last tick, and the simplified path it
 * stores is cut from those per-tick samples.
 *
 * So the still ticks are put back, holding the last position, from the first
 * sample to the entity's `end_tick`. Without this an HE that rests for a third
 * of a second is stored as detonating when it stopped moving.
 */
export function shapeGrenades(tables) {
  const g = tables?.datasets?.grenades || {};
  const count = len(g);
  // One group per thrown grenade. Entity ids are recycled within a match, so
  // the lifetime's first tick is part of the key.
  const flights = new Map();
  for (let i = 0; i < count; i++) {
    const key = `${g.entity_id[i]}:${g.start_tick?.[i] ?? ''}`;
    let list = flights.get(key);
    if (!list) flights.set(key, (list = []));
    list.push(i);
  }

  const rows = [];
  for (const list of flights.values()) {
    list.sort((a, b) => g.tick[a] - g.tick[b]);
    const first = list[0];
    const base = {
      grenade_entity_id: g.entity_id[first],
      grenade_type: g.type[first],
      steamid: g.thrower_steamid[first]
    };
    const last = list[list.length - 1];
    const endTick = g.end_tick?.[first] ?? g.tick[last];
    for (let k = 0; k < list.length; k++) {
      const i = list[k];
      rows.push({ ...base, tick: g.tick[i], x: g.x[i], y: g.y[i], z: g.z[i] });
      // Hold this position until the next sample, or to the end of the
      // entity's life after the last one.
      //
      // A single skipped tick is left as a gap. That is a sample dropped in
      // mid-air (a demo recorded at half rate skips every other one), and
      // holding the old position there would put a stall into a path that had
      // none; the viewer interpolates across it. Two or more is a grenade at
      // rest, and it must be filled: a gap that long would otherwise read as
      // one grenade ending and a second one appearing where it lay.
      const until = k + 1 < list.length ? g.tick[list[k + 1]] - 1 : endTick;
      if (until - g.tick[i] < 2 && k + 1 < list.length) continue;
      for (let tick = g.tick[i] + 1; tick <= until; tick++) {
        rows.push({ ...base, tick, x: g.x[i], y: g.y[i], z: g.z[i] });
      }
    }
  }
  return rows;
}

// ---- tick columns ---------------------------------------------------------

const TYPED = {
  i32: Int32Array,
  f32: Float32Array,
  i16: Int16Array,
  u16: Uint16Array,
  u8: Uint8Array
};

/** Bits the bridge packs per row; see op_ticks in awpy_bridge.py. */
const BIT_SCOPED = 1;
const BIT_DEFUSING = 2;
const BIT_HELMET = 4;
const BIT_DUCKED = 16;
const BIT_AIRBORNE = 32;
const BIT_ALIVE = 64;

/**
 * A reader over the bridge's column file, presenting each row under the keys
 * the assembler reads. One object is reused for every row.
 *
 * @param {Buffer} buf     the column file
 * @param {object} reply   the bridge's description of it
 * @param {(steamid: string, tick: number, stem: string) => string} [variant]
 *   see variantResolver
 */
export function columnReader(buf, reply, variant = null) {
  const rows = reply.rows;
  const cols = {};
  for (const { name: colName, dtype, offset } of reply.columns) {
    const Type = TYPED[dtype];
    const start = buf.byteOffset + offset;
    // Columns start on 8-byte boundaries in the file, so a view is free unless
    // Node handed back a slice of its pool at an odd offset.
    cols[colName] =
      start % Type.BYTES_PER_ELEMENT === 0
        ? new Type(buf.buffer, start, rows)
        : new Type(buf.buffer.slice(start, start + rows * Type.BYTES_PER_ELEMENT));
  }
  const players = reply.players || [];
  const names = reply.names || {};
  const stems = reply.weapons || [];
  const weapons = stems.map(displayName);
  // Only the few stems that have a twin are worth a lookup per row.
  const twinned = stems.map((stem) => Boolean(variant && VARIANT_PAIR[stem]));

  const view = {};
  return {
    length: rows,
    at(i) {
      const bits = cols.bits[i];
      const steam = players[cols.player[i]] || '';
      view.tick = cols.tick[i];
      view.steamid = steam;
      view.name = names[steam];
      view.X = cols.x[i];
      view.Y = cols.y[i];
      view.Z = cols.z[i];
      view.pitch = cols.pitch[i];
      view.yaw = cols.yaw[i];
      view.health = cols.health[i];
      view.armor_value = cols.armor[i];
      // Past the end of the dictionary means "holding nothing" (dead, or
      // between weapons), which the assembler stores as `none`.
      const w = cols.weapon[i];
      view.active_weapon_name = twinned[w]
        ? displayName(variant(steam, view.tick, stems[w]))
        : (weapons[w] ?? null);
      view.is_alive = (bits & BIT_ALIVE) !== 0;
      view.team_num = cols.team[i];
      view.flash_duration = cols.flash[i];
      view.is_scoped = (bits & BIT_SCOPED) !== 0;
      view.has_helmet = (bits & BIT_HELMET) !== 0;
      view.is_defusing = (bits & BIT_DEFUSING) !== 0;
      // The assembler reads FL_ONGROUND out of m_fFlags; Awpy has already
      // reduced it to "is jumping", so the one bit is put back.
      view[PROP_ONGROUND] = bits & BIT_AIRBORNE ? 0 : 1;
      view[PROP_DUCKED] = (bits & BIT_DUCKED) !== 0;
      view[PROP_DUCK_AMOUNT] = cols.duck[i];
      return view;
    }
  };
}

/** Rows of a small columnar reply, as a reader. */
function snapReader(rows, shape) {
  const count = len(rows);
  return {
    length: count,
    at: (i) => shape(rows, i)
  };
}

// ---- the adapter ----------------------------------------------------------

/**
 * @param {string} file  absolute path to a .dem
 * @param {{onProgress?: (p: {stage: string, round?: number, total?: number}) => void}} [opts]
 */
export async function parseDemo(file, opts = {}) {
  const found = probe();
  if (found.error) throw found.error;

  let sizeMb = 0;
  let stamp = '';
  try {
    sizeMb = Math.round(fs.statSync(file).size / 1048576);
    // The eight-byte file magic. demoparser2 reported it as the demo's stamp.
    const fd = fs.openSync(file, 'r');
    const magic = Buffer.alloc(8);
    fs.readSync(fd, magic, 0, 8, 0);
    fs.closeSync(fd);
    stamp = magic.toString('latin1');
  } catch {
    /* the bridge reports a missing or unreadable file properly */
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim4-awpy-'));
  const bridge = new Bridge(found.python);
  let tables = null;

  let variant = null;
  const loadTables = async () => {
    if (tables) return tables;
    const reply = await bridge.call({ op: 'tables' });
    tables = JSON.parse(fs.readFileSync(reply.file, 'utf8'));
    fs.rmSync(reply.file, { force: true });
    variant = variantResolver(tables.raw, userIdResolver(tables.raw, tables.datasets));
    return tables;
  };

  try {
    const opened = await bridge.call({ op: 'open', file, tmp });

    return await assembleDemo(
      {
        name,
        version: () => opened.version,
        info: { sizeMb },
        header: () => ({
          ...opened.header,
          tickrate: opened.tickRate,
          demo_file_stamp: stamp
        }),
        async events() {
          const rows = shapeEvents(await loadTables());
          // An explosion names its planter by user id only, so unlike the
          // other bomb events the bridge could not attach where they stood.
          // Same convention as the rest: the tick before the event.
          const booms = rows.filter((e) => e.event_name === 'bomb_exploded' && e.user_steamid);
          if (booms.length) {
            const { rows: snap } = await bridge.call({
              op: 'snap',
              ticks: booms.map((e) => e.tick - 1).filter((t) => t > 0)
            });
            for (const e of booms) {
              for (let i = 0; i < len(snap); i++) {
                if (snap.tick[i] !== e.tick - 1 || snap.steamid[i] !== e.user_steamid) continue;
                e.user_X = snap.x[i];
                e.user_Y = snap.y[i];
                e.user_Z = snap.z[i];
                break;
              }
            }
          }
          return rows;
        },
        grenadeRows: async () => shapeGrenades(await loadTables()),

        async rosterRows(tick) {
          const { rows } = await bridge.call({ op: 'snap', ticks: [tick] });
          return snapReader(rows, (r, i) => ({
            steamid: r.steamid[i],
            name: r.name[i],
            team_num: TEAM_NUM[r.side[i]] || 0,
            health: r.health[i]
          }));
        },

        async buyRows(ticks) {
          await loadTables();
          const { rows } = await bridge.call({ op: 'snap', ticks });
          return snapReader(rows, (r, i) => ({
            tick: r.tick[i],
            steamid: r.steamid[i],
            balance: r.money[i],
            current_equip_value: r.equipment_value[i],
            inventory: inventoryNames(r.inventory[i], r.flashbangs?.[i], (stem) =>
              variant(r.steamid[i], r.tick[i], stem)
            ),
            team_num: TEAM_NUM[r.side[i]] || 0
          }));
        },

        async tickRows(from, to) {
          await loadTables();
          const reply = await bridge.call({ op: 'ticks', start: from, end: to });
          const buf = fs.readFileSync(reply.file);
          fs.rmSync(reply.file, { force: true });
          return columnReader(buf, reply, variant);
        }
      },
      opts
    );
  } finally {
    bridge.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* a leftover temp directory is not worth failing a parse over */
    }
  }
}
