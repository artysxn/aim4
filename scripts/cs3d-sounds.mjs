#!/usr/bin/env node
// ---------------------------------------------------------------------------
// scripts/cs3d-sounds.mjs
// The sound pipeline: pull the game's own weapon, grenade, bomb and footstep
// sounds out of the CS2 install into a pack the 3D viewer can stream.
//
//   server/data/cs3d/raw/sounds/     VRF dumps: the event tables and the WAVs
//   server/data/cs3d/pack/sounds/    what src/cs3d/demoAudio.js loads
//     manifest.json                  events, and which event each thing plays
//     weapons/ak47/ak47_01.m4a ...   one file per sample, at the game's paths
//
// Three things worth knowing, each of which shaped it:
//
//   1. Nothing here is chosen by ear. A weapon names its sounds in
//      `scripts/weapons.vdata_c` (`m_aShootSounds`: WEAPON_SOUND_SINGLE,
//      _SPECIAL1 for a silenced shot, _ZOOM_IN / _ZOOM_OUT), and those names
//      are EVENTS, defined in `soundevents/game_sounds_*.vsndevts_c`. An event
//      is not a file: it is a list of interchangeable samples, a volume, a
//      random pitch range, and a curve of volume against distance. The pack
//      carries all of that, so the runtime plays what the game plays.
//   2. A gunshot is two events. `Weapon_AK47.Single` has a child,
//      `Weapon_AK47.SingleDistant`, with its own sample and its own curve: the
//      near one fades out by 2,500 units while the far one fades IN from 800.
//      That crossfade is how the game makes a rifle across the map sound like
//      a rifle across the map, so children are followed and packed too.
//   3. The samples decompile to WAV, about 80 MB for this set. They are
//      re-encoded to AAC with the ffmpeg that is already a dependency
//      (ffmpeg-static), which every browser that can run the viewer decodes.
//
// What is NOT taken, deliberately: reloads, draws, bolt and slide foley,
// grenade bounces, voice lines, music and map ambience. A replay has no event
// for most of them, and each is a decision about what the viewer should sound
// like rather than a gap in this script. Add an entry to ROLES to pack more.
//
// Usage:
//   node scripts/cs3d-sounds.mjs                 # import (if missing) + pack
//   node scripts/cs3d-sounds.mjs --force         # re-export everything
//   node scripts/cs3d-sounds.mjs --skip-import   # pack only, from raw/
//   node scripts/cs3d-sounds.mjs --game "<...>\Counter-Strike Global Offensive\game\csgo"
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

import { ROOT, fail as failWith, assertLocalOutput, findVrf, findGameDir, runVrf } from './lib/vrf.mjs';
import { parseKv3, resolveBase } from './lib/kv3.mjs';

const TAG = 'cs3d-sounds';
const fail = (msg) => failWith(TAG, msg);

export const PACK_VERSION = 1;
const RAW_DIR = path.join(ROOT, 'server', 'data', 'cs3d', 'raw', 'sounds');
const PACK_DIR = path.join(ROOT, 'server', 'data', 'cs3d', 'pack', 'sounds');
const WEAPON_TABLE = path.join(ROOT, 'server', 'data', 'cs3d', 'raw', 'weapons', 'weapons.vdata.txt');

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? String(args[i + 1] || '') : '';
};
const force = flag('--force');
const skipImport = flag('--skip-import');

/** The event tables that hold everything below. */
const EVENT_FILES = ['weapons', 'footsteps', 'player'];

/** AAC bitrate. Gunshots are all transient; this is where they stop smearing. */
const BITRATE = '128k';

/**
 * Events that are not found through a weapon, by what the viewer does with
 * them. The first name that exists in the game's tables is used, so a rename
 * between CS2 builds costs one more name here rather than a silent gap.
 */
const ROLES = {
  grenades: {
    hegrenade: ['BaseGrenade.Explode'],
    flashbang: ['Flashbang.Explode'],
    smokegrenade: ['BaseSmokeEffect.Sound'],
    molotov: ['Molotov.Start', 'Inferno.Fire.Ignite'],
    incgrenade: ['IncGrenade.Start', 'Molotov.Start']
  },
  bomb: {
    planted: ['c4.plant', 'c4.plantquiet'],
    defused: ['c4.disarmfinish'],
    exploded: ['c4.explode']
  },
  // The surface under a player is not in a demo's tick data, so every step is
  // on concrete: the commonest floor on every map in the pool.
  steps: {
    T: ['T_Concrete.StepLeft', 'T_Default.StepLeft', 'CT_Concrete.StepLeft'],
    CT: ['CT_Concrete.StepLeft', 'CT_Default.StepLeft']
  }
};

/** vdata entries that are not something a player fires. */
const NOT_A_GUN = /knife|bayonet|grenade|flashbang|molotov|decoy|c4|healthshot|shield|tablet|fists|melee|breach|bump|snowball|tagrenade|zone_repulsor/;

// ---- reading the game's tables -------------------------------------------

function readKv3Dump(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const start = raw.indexOf('<!-- kv3');
  return parseKv3(raw.slice(start < 0 ? 0 : start));
}

/** `soundevent:"Name"` values parse to the bare name; an unset one to ''. */
const eventName = (v) => (typeof v === 'string' ? v : v?.value || v?.name || '');

/**
 * One event, flattened to what a player needs. `base` is followed (footsteps
 * inherit their curve from Base.Footstep); children are listed, not inlined,
 * because each plays on its own curve.
 */
function readEvent(table, name) {
  const own = table[name];
  if (!own) return null;
  const e = own.base && table[own.base] ? { ...table[own.base], ...own } : own;
  const files = [];
  for (const key of Object.keys(e).sort()) {
    if (!/^vsnd_files/.test(key)) continue;
    for (const f of [].concat(e[key] || [])) if (typeof f === 'string' && f) files.push(f);
  }
  const children = [];
  for (const key of Object.keys(e).sort()) {
    if (!/^soundevent_\d+$/.test(key)) continue;
    for (const c of [].concat(e[key] || [])) if (eventName(c)) children.push(eventName(c));
  }
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  // Curve points are [distance, value, slope in, slope out, mode, mode]; the
  // first two are the picture and the rest is spline shaping within a segment.
  const curve = e.use_distance_volume_mapping_curve === false
    ? []
    : (e.distance_volume_mapping_curve || [])
        .filter((p) => Array.isArray(p) && p.length >= 2)
        .map((p) => [Math.round(num(p[0], 0) * 10) / 10, Math.round(num(p[1], 0) * 1000) / 1000]);
  return {
    files,
    children,
    volume: num(e.volume, 1),
    pitch: num(e.pitch, 1),
    pitchRand: [num(e.pitch_random_min, 0), num(e.pitch_random_max, 0)],
    volumeRand: [num(e.volume_random_min, 0), num(e.volume_random_max, 0)],
    delay: num(e.delay, 0),
    // Height of the source above the entity's origin (a muzzle is at 60).
    offsetZ: num(e.position_offset?.[2], 0),
    curve
  };
}

/** Every weapon's sound events, keyed by the bare name the repo uses. */
function readWeaponSounds() {
  if (!fs.existsSync(WEAPON_TABLE)) {
    fail(`no weapon table at ${WEAPON_TABLE}. Run \`npm run cs3d:weapons\` first: it extracts it.`);
  }
  const table = readKv3Dump(WEAPON_TABLE);
  const out = {};
  for (const key of Object.keys(table)) {
    // `weapon_ak47_prefab` is the template `weapon_ak47` inherits from, not a
    // second weapon.
    if (!/^weapon_/.test(key) || /_prefab$/.test(key)) continue;
    const name = key.replace(/^weapon_/, '');
    if (NOT_A_GUN.test(name)) continue;
    const sounds = resolveBase(table, table[key]).m_aShootSounds;
    const single = eventName(sounds?.WEAPON_SOUND_SINGLE);
    if (!single) continue;
    out[name] = {
      single,
      // A detachable silencer: SINGLE is the gun without it, SPECIAL1 with.
      silenced: eventName(sounds.WEAPON_SOUND_SPECIAL1),
      zoomIn: eventName(sounds.WEAPON_SOUND_ZOOM_IN),
      zoomOut: eventName(sounds.WEAPON_SOUND_ZOOM_OUT)
    };
  }
  return out;
}

// ---- encoding -------------------------------------------------------------

function findFfmpeg() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) return process.env.FFMPEG_PATH;
  try {
    const p = createRequire(import.meta.url)('ffmpeg-static');
    if (p && fs.existsSync(p)) return p;
  } catch {
    /* fall through */
  }
  fail('no ffmpeg. `npm install` brings ffmpeg-static; or set FFMPEG_PATH.');
}

function encode(ffmpeg, wav, out) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      ['-v', 'error', '-y', '-i', wav, '-vn', '-c:a', 'aac', '-b:a', BITRATE, '-movflags', '+faststart', out],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
    );
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${err.trim().slice(0, 300)}`))));
  });
}

// ---- main -----------------------------------------------------------------

async function main() {
  assertLocalOutput(TAG, RAW_DIR);
  assertLocalOutput(TAG, PACK_DIR);
  await fsp.mkdir(RAW_DIR, { recursive: true });

  // 1. The event tables.
  let vrf = null;
  let pak = null;
  if (!skipImport) {
    vrf = findVrf(TAG);
    pak = path.join(findGameDir(TAG, opt('--game')), 'pak01_dir.vpk');
    for (const n of EVENT_FILES) {
      const file = path.join(RAW_DIR, `game_sounds_${n}.txt`);
      if (!force && fs.existsSync(file)) continue;
      const txt = await runVrf(vrf, ['-i', pak, '-f', `soundevents/game_sounds_${n}.vsndevts_c`, '-b', 'DATA'], `${n} events`, { capture: true });
      await fsp.writeFile(file, txt);
      console.log(`  ${n} events: ${(txt.length / 1024).toFixed(0)} kB`);
    }
  }
  const table = {};
  for (const n of EVENT_FILES) {
    const file = path.join(RAW_DIR, `game_sounds_${n}.txt`);
    if (!fs.existsSync(file)) fail(`missing ${file}; run without --skip-import`);
    Object.assign(table, readKv3Dump(file));
  }

  // 2. Which events the pack needs, following children.
  //
  // The game looks an event up without regard to case, and its own data relies
  // on that: the weapon table says `Weapon_scar20.Single` and the event table
  // defines `Weapon_SCAR20.Single`. So a name is resolved to the table's own
  // spelling first, and that spelling is what the pack uses everywhere.
  const spelling = new Map(Object.keys(table).map((k) => [k.toLowerCase(), k]));
  const events = {};
  const missing = [];
  /** Add an event (and its children) to the pack. Returns its name in the pack, or ''. */
  const want = (asked) => {
    if (!asked) return '';
    const name = spelling.get(String(asked).toLowerCase());
    if (!name) {
      missing.push(asked);
      return '';
    }
    if (events[name]) return name;
    const e = readEvent(table, name);
    events[name] = e;
    e.children = e.children.map((c) => want(c)).filter(Boolean);
    // Nothing to play and nothing beneath it: a reference to a sample this
    // build does not ship. Dropped, so the runtime never waits on it.
    if (!e.files.length && !e.children.length) {
      delete events[name];
      return '';
    }
    return name;
  };
  const firstOf = (names) => {
    for (const n of names) {
      const got = want(n);
      if (got) return got;
    }
    return '';
  };

  const weapons = {};
  for (const [name, s] of Object.entries(readWeaponSounds())) {
    const single = want(s.single);
    if (!single) continue;
    weapons[name] = { single };
    for (const k of ['silenced', 'zoomIn', 'zoomOut']) {
      const got = want(s[k]);
      if (got) weapons[name][k] = got;
    }
  }
  const grenades = {};
  for (const [type, names] of Object.entries(ROLES.grenades)) grenades[type] = firstOf(names);
  const bomb = {};
  for (const [what, names] of Object.entries(ROLES.bomb)) bomb[what] = firstOf(names);
  const steps = {};
  for (const [side, names] of Object.entries(ROLES.steps)) {
    // One event per surface and side, despite the name: its sample list covers
    // both feet (17 takes on concrete), picked at random like any other.
    steps[side] = firstOf(names);
  }

  // 3. The samples behind those events.
  const samples = new Set();
  for (const e of Object.values(events)) for (const f of e.files) samples.add(f);
  const list = [...samples].sort();
  const wavOf = (vsnd) => path.join(RAW_DIR, 'audio', ...vsnd.replace(/\.vsnd$/, '.wav').split('/'));
  const mp3Of = (vsnd) => path.join(RAW_DIR, 'audio', ...vsnd.replace(/\.vsnd$/, '.mp3').split('/'));
  const sourceOf = (vsnd) => [wavOf(vsnd), mp3Of(vsnd)].find((f) => fs.existsSync(f)) || '';

  if (!skipImport) {
    const todo = force ? list : list.filter((f) => !sourceOf(f));
    // The path filter takes a comma-separated list; batches keep the command
    // line under Windows' limit.
    for (let i = 0; i < todo.length; i += 60) {
      const batch = todo.slice(i, i + 60).map((f) => `${f}_c`);
      await runVrf(vrf, ['-i', pak, '-f', batch.join(','), '-d', '-o', path.join(RAW_DIR, 'audio')], `samples ${i + 1}-${i + batch.length} of ${todo.length}`);
    }
  }

  // 4. The pack.
  const ffmpeg = findFfmpeg();
  await fsp.mkdir(PACK_DIR, { recursive: true });
  const packed = {};
  let bytes = 0;
  let encoded = 0;
  const lost = [];
  for (const vsnd of list) {
    const src = sourceOf(vsnd);
    if (!src) {
      lost.push(vsnd);
      continue;
    }
    const rel = vsnd.replace(/^sounds\//, '').replace(/\.vsnd$/, '.m4a');
    const out = path.join(PACK_DIR, ...rel.split('/'));
    if (force || !fs.existsSync(out) || fs.statSync(out).mtimeMs < fs.statSync(src).mtimeMs) {
      await fsp.mkdir(path.dirname(out), { recursive: true });
      await encode(ffmpeg, src, out);
      encoded++;
    }
    bytes += fs.statSync(out).size;
    packed[vsnd] = rel;
  }
  for (const e of Object.values(events)) e.files = e.files.map((f) => packed[f]).filter(Boolean);

  // An event whose every sample failed to export would play nothing forever.
  const empty = Object.entries(events).filter(([, e]) => !e.files.length && !e.children.length).map(([n]) => n);
  for (const n of empty) delete events[n];
  for (const e of Object.values(events)) e.children = e.children.filter((c) => events[c]);

  const manifest = {
    version: PACK_VERSION,
    generated: new Date().toISOString(),
    format: 'm4a',
    weapons,
    grenades,
    bomb,
    steps,
    events
  };
  await fsp.writeFile(path.join(PACK_DIR, 'manifest.json'), JSON.stringify(manifest));

  console.log(
    `${TAG}: ${Object.keys(weapons).length} weapons, ${Object.keys(events).length} events, ` +
      `${Object.keys(packed).length} samples (${encoded} encoded now), ${(bytes / 1048576).toFixed(1)} MB -> ${path.relative(ROOT, PACK_DIR)}`
  );
  if (missing.length) console.log(`  events named but not in the game's tables: ${[...new Set(missing)].join(', ')}`);
  if (lost.length) console.log(`  samples that did not export: ${lost.join(', ')}`);
  if (empty.length) console.log(`  events with no sample at all: ${empty.join(', ')}`);
  for (const [role, map] of Object.entries({ grenades, bomb })) {
    for (const [k, v] of Object.entries(map)) if (!v) console.log(`  no event found for ${role}.${k}`);
  }
}

main().catch((err) => fail(err?.stack || String(err)));
