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
// Draws are taken from the draw ANIMATIONS, not from a list: CS2 plays a
// pull-out's sounds from events inside the viewmodel clip (`draw_ak` has
// `Weapon_AK47.Draw` at 0.17 s and `Weapon_AK47.BoltPull_Q` at 0.27 s), so
// each weapon's draw clip, the same one the viewer animates, is read for its
// sound events and their times. See readDrawCues().
//
// Grenade bounces, throws and landings have no event in a replay either; the
// viewer finds their moments in the data it has (a grenade's recorded path,
// its throw tick, a player's airborne flag) and plays the game's events for
// them, which are packed here through ROLES.
//
// Bullet impacts come from the surface table, not from a list: every surface
// names its own `bulletimpact` event (concrete -> Concrete.BulletImpact,
// metalvent -> MetalVehicle.BulletImpact), with the `base` chain followed for
// one that does not. The pack maps surface name -> event, and the viewer
// plays it where a bullet stops on that surface. See readImpacts().
//
// What is NOT taken, deliberately: reloads, voice lines, music and map
// ambience. A replay has no moment for them, and each is a decision about
// what the viewer should sound like rather than a gap in this script. Add an
// entry to ROLES to pack more.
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
import { VM_SETS, weaponVmSet, vmAvailable, listVmClips } from './lib/vmSets.mjs';

const TAG = 'cs3d-sounds';
const fail = (msg) => failWith(TAG, msg);

// 2: events carry how they are mixed and placed (mixgroup, stereo curves,
//    occlusion, distance filtering), and the manifest carries the game's mix.
// 3: `draws`: each weapon's pull-out sounds, timed from its draw clip.
// 4: `bounces`, `throws` (per grenade type) and `land`: a grenade hitting
//    something, leaving a hand, and a player coming down from a jump or a drop.
// 5: `impacts`: surface name -> the event a bullet hitting it plays, from the
//    surface table; events carry `block` (block_duration, block_distance);
//    `silenced` only on the guns with a detachable silencer.
// 6: `hurt`: a bullet landing on a player, by who is listening (the shooter,
//    the one hit, anyone else), head or body, armour or not, and whether it
//    killed. The game's own split (Player.DamageHeadShotArmor.AttackerFeedback ...).
export const PACK_VERSION = 6;
const RAW_DIR = path.join(ROOT, 'server', 'data', 'cs3d', 'raw', 'sounds');
const PACK_DIR = path.join(ROOT, 'server', 'data', 'cs3d', 'pack', 'sounds');
const WEAPON_TABLE = path.join(ROOT, 'server', 'data', 'cs3d', 'raw', 'weapons', 'weapons.vdata.txt');
/** The weapons pack's raw folder: its viewmodel clips say which draw each weapon plays. */
const WEAPONS_RAW = path.join(ROOT, 'server', 'data', 'cs3d', 'raw', 'weapons');
/** The weapons pack: the names and classes the viewer holds weapons by. */
const WEAPONS_MANIFEST = path.join(ROOT, 'server', 'data', 'cs3d', 'pack', 'weapons', 'manifest.json');
/** The draw clips' sound events, read once from the install and kept. */
const DRAW_CUES = path.join(RAW_DIR, 'draw-cues.json');
/**
 * The surface table (`npm run cs3d:surfaces` dumps it): each surface's
 * `audiosounds.bulletimpact`, the event a bullet hitting it plays.
 */
const SURFACE_TABLE = path.join(ROOT, 'server', 'data', 'cs3d', 'raw', 'surfaces', 'surfaceproperties', 'surfaceproperties.vsurf');
const SURFACE_RES = 'surfaceproperties/surfaceproperties.vsurf_c';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? String(args[i + 1] || '') : '';
};
const force = flag('--force');
const skipImport = flag('--skip-import');

/** The event tables that hold everything below. `physics` has the bullet impacts. */
const EVENT_FILES = ['weapons', 'footsteps', 'player', 'physics'];

/**
 * The game's mixer: how loud each mix group plays relative to the others
 * (Weapons 0.6, Footsteps 0.8, Explosions 0.7, ...). An event names its group;
 * without this a footstep and a rifle would sit at the levels of their raw
 * samples, which is not how the game balances them. A plain KV3 text file.
 */
const MIXER_FILE = 'scripts/soundmixers.txt';
/** The mixer the game runs with outside replays and menus. */
const MIXER_NAME = 'Default_Mix';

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
  // on concrete: the commonest floor on every map in the pool. A jump is a
  // step too: the game plays the surface's footstep at take-off.
  steps: {
    T: ['T_Concrete.StepLeft', 'T_Default.StepLeft', 'CT_Concrete.StepLeft'],
    CT: ['CT_Concrete.StepLeft', 'CT_Default.StepLeft']
  },
  // A grenade touching a wall or the floor in flight, one event per type. The
  // decoy has none of its own in the tables and falls to the flashbang's.
  bounces: {
    hegrenade: ['HEGrenade.Bounce'],
    flashbang: ['Flashbang.Bounce'],
    smokegrenade: ['SmokeGrenade.Bounce'],
    molotov: ['Molotov.Bounce'],
    incgrenade: ['IncGrenade.Bounce', 'Molotov.Bounce'],
    decoy: ['Decoy.Bounce', 'Flashbang.Bounce']
  },
  // A grenade leaving the hand. Broadcast events: everyone near hears a throw.
  throws: {
    hegrenade: ['HEGrenade.Throw'],
    flashbang: ['Flashbang.Throw'],
    smokegrenade: ['SmokeGrenade.Throw'],
    molotov: ['Molotov.Throw'],
    incgrenade: ['IncGrenade.Throw', 'Molotov.Throw'],
    decoy: ['Decoy.Throw', 'Flashbang.Throw']
  },
  // Coming down from a jump or a drop, on concrete like the steps.
  land: ['Land_Concrete.StepLeft', 'Land_Default.StepLeft', 'Base.Land']
};

// A bullet landing on a player is `Player.<what>.<listener>` in the game's
// table: one event for the shooter, one for the player hit, one for everyone
// else, each split by where it landed, whether armour took it and whether it
// was the last one.
const HURT_LISTENERS = { attacker: 'AttackerFeedback', victim: 'Victim', onlooker: 'Onlooker' };
const HURT_KINDS = {
  body: 'DamageBody',
  bodyArmor: 'DamageBodyArmor',
  head: 'DamageHeadShot',
  headArmor: 'DamageHeadShotArmor',
  killBody: 'DeathBody',
  killBodyArmor: 'DeathBodyArmor',
  killHead: 'DeathHeadShot',
  killHeadArmor: 'DeathHeadShotArmor'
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
  const points = (raw) =>
    (raw || [])
      .filter((p) => Array.isArray(p) && p.length >= 2)
      .map((p) => [Math.round(num(p[0], 0) * 10) / 10, Math.round(num(p[1], 0) * 1000) / 1000]);
  const curve = e.use_distance_volume_mapping_curve === false ? [] : points(e.distance_volume_mapping_curve);
  return {
    mixgroup: typeof e.mixgroup === 'string' ? e.mixgroup : '',
    // How much of the sound plays as its own stereo file rather than placed in
    // the world, by distance: 1 at the shooter's own ear, 0 a few metres off.
    // Null when the event does not use it, which means always placed.
    stereo: e.use_distance_unfiltered_stereo_mapping_curve ? points(e.distance_unfiltered_stereo_mapping_curve) : null,
    // The same by seconds since the sound started: an AWP's tail opens out.
    stereoTime: e.use_time_unfiltered_stereo_mapping_curve ? points(e.time_unfiltered_stereo_mapping_curve) : null,
    // Muffling through walls, 0..1, and how much of it falls on the top end.
    occlusion: num(e.occlusion_intensity, 0),
    occlusionFreq: num(e.occlusion_frequency_scale, 1),
    // How much air absorption (the top end thinning with distance) applies.
    air: num(e.distance_effect_mix, 0),
    files,
    children,
    volume: num(e.volume, 1),
    pitch: num(e.pitch, 1),
    pitchRand: [num(e.pitch_random_min, 0), num(e.pitch_random_max, 0)],
    volumeRand: [num(e.volume_random_min, 0), num(e.volume_random_max, 0)],
    delay: num(e.delay, 0),
    // Height of the source above the entity's origin (a muzzle is at 60).
    offsetZ: num(e.position_offset?.[2], 0),
    // [seconds, units]: a second start of this event within that time and that
    // distance of the last one is not played. A spray into one wall is one
    // impact sound per 0.1 s, not ten stacked. Absent when the event has none.
    ...(num(e.block_duration, 0) > 0 && num(e.block_distance, 0) > 0
      ? { block: [num(e.block_duration, 0), num(e.block_distance, 0)] }
      : {}),
    curve
  };
}

/**
 * Surface name (lower case) -> its `bulletimpact` event name, as the table
 * spells it. A surface with no event of its own takes its `base` surface's;
 * one the game leaves empty all the way down maps to '' (silent on purpose).
 * `default` is always present when the table is.
 */
async function readImpacts(vrf, pak) {
  if (!fs.existsSync(SURFACE_TABLE) && vrf && pak) {
    const out = path.join(ROOT, 'server', 'data', 'cs3d', 'raw', 'surfaces');
    await runVrf(vrf, ['-i', pak, '-f', SURFACE_RES, '-o', out, '-d'], 'surface table', { quiet: true });
  }
  if (!fs.existsSync(SURFACE_TABLE)) {
    console.log('  no surface table, so no impact sounds. Run `npm run cs3d:surfaces` first.');
    return {};
  }
  const rows = new Map();
  for (const row of readKv3Dump(SURFACE_TABLE).SurfacePropertiesList || []) {
    const name = String(row?.surfacePropertyName || '').toLowerCase();
    if (name) rows.set(name, row);
  }
  const resolve = (name, seen = new Set()) => {
    const row = rows.get(name);
    if (!row || seen.has(name)) return undefined;
    seen.add(name);
    const own = row.audiosounds?.bulletimpact;
    if (typeof own === 'string' && own) return own;
    const base = String(row.base || '').toLowerCase();
    return base ? resolve(base, seen) : own === '' ? '' : undefined;
  };
  const out = {};
  for (const name of rows.keys()) {
    const e = resolve(name);
    if (e !== undefined) out[name] = e;
  }
  return out;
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
      // Only the guns that have one. The M4A4 (`weapon_m4a1`) carries the
      // M4A1-S's silenced event in SPECIAL1 too, and taking it made the M4A4
      // play the M4A1-S's shot.
      silenced: /_silencer$/.test(name) ? eventName(sounds.WEAPON_SOUND_SPECIAL1) : '',
      zoomIn: eventName(sounds.WEAPON_SOUND_ZOOM_IN),
      zoomOut: eventName(sounds.WEAPON_SOUND_ZOOM_OUT)
    };
  }
  return out;
}

// ---- draws ------------------------------------------------------------------

/** Clip names the viewer plays for a pull-out, in its own order (viewModel.js CLIP_ALIASES.draw). */
const DRAW_NAMES = ['draw', 'draw_silenced', 'deploy'];

/**
 * Which draw clip each weapon plays, as the install path of its .vnmclip_c.
 *
 * The same choice the viewer makes: the weapon's own clip folder first, then
 * its class's `_default_<class>` folder, and within a folder `draw`, then
 * `draw_silenced`, then `deploy`. Read off the clips cs3d:weapons extracted.
 */
function drawClipFor(name, cls, available) {
  const sets = [];
  const own = weaponVmSet(name, cls, available);
  if (own) sets.push(own);
  const fallback = VM_SETS.find((s) => s.key === cls) || VM_SETS.find((s) => s.key === 'rifle');
  if (fallback) sets.push(fallback);
  for (const set of sets) {
    const clips = listVmClips(WEAPONS_RAW, set);
    for (const want of DRAW_NAMES) {
      const c = clips.find((x) => x.name === want);
      if (!c) continue;
      const rel = path.relative(path.join(WEAPONS_RAW, 'vmanims'), c.file).split(path.sep).join('/');
      return rel.replace(/\.glb$/, '.vnmclip_c');
    }
  }
  return '';
}

/**
 * The sound events inside draw clips: `{ [clip]: { duration, cues: [[seconds, event], ...] } }`.
 *
 * One VRF run for every clip not already read (each run opens the VPK index,
 * which is most of its time), split on the `[n/m] path` line VRF prints
 * before each file. Kept in raw/ so a re-pack does not ask the install again.
 */
async function readDrawCues(vrf, pak, clips) {
  const have = !force && fs.existsSync(DRAW_CUES) ? JSON.parse(fs.readFileSync(DRAW_CUES, 'utf8')) : {};
  const todo = clips.filter((c) => !have[c]);
  if (todo.length && vrf) {
    for (let i = 0; i < todo.length; i += 40) {
      const batch = todo.slice(i, i + 40);
      const txt = await runVrf(vrf, ['-i', pak, '-f', batch.join(','), '-b', 'DATA'], `draw clips ${i + 1}-${i + batch.length} of ${todo.length}`, { capture: true, quiet: true });
      const parts = txt.split(/^\[\d+\/\d+\] (\S+)\s*$/m);
      for (let k = 1; k + 1 < parts.length; k += 2) {
        const clip = parts[k].trim();
        const body = parts[k + 1];
        const start = body.indexOf('<!-- kv3');
        if (start < 0) continue;
        let doc;
        try {
          doc = parseKv3(body.slice(start));
        } catch {
          continue;
        }
        const cues = [];
        for (const e of doc.m_events || []) {
          if (e?._class !== 'CNmSoundEvent' || !e.m_name) continue;
          cues.push([Math.round(Number(e.m_flStartTime?.m_flValue || 0) * 10000) / 10000, String(e.m_name)]);
        }
        cues.sort((a, b) => a[0] - b[0]);
        have[clip] = { duration: Number(doc.m_flDuration) || 0, cues };
      }
    }
    await fsp.writeFile(DRAW_CUES, JSON.stringify(have, null, 1));
  }
  return have;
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
  const bounces = {};
  for (const [type, names] of Object.entries(ROLES.bounces)) bounces[type] = firstOf(names);
  const throws = {};
  for (const [type, names] of Object.entries(ROLES.throws)) throws[type] = firstOf(names);
  const land = firstOf(ROLES.land);
  // Bullet impacts, by the surface the bullet stopped on.
  const impacts = {};
  const impactMissing = [];
  for (const [surface, asked] of Object.entries(await readImpacts(vrf, pak))) {
    if (!asked) {
      impacts[surface] = '';
      continue;
    }
    const got = want(asked);
    if (got) impacts[surface] = got;
    else impactMissing.push(`${surface} (${asked})`);
  }
  if (Object.keys(impacts).length && !impacts.default) impacts.default = want('Default.BulletImpact');
  // Bullets on players, per listener.
  const hurt = {};
  for (const [who, suffix] of Object.entries(HURT_LISTENERS)) {
    hurt[who] = {};
    for (const [kind, stem] of Object.entries(HURT_KINDS)) {
      const got = want(`Player.${stem}.${suffix}`);
      if (got) hurt[who][kind] = got;
    }
  }

  // Pull-outs: every weapon the viewer can hold, by the draw clip it plays.
  const draws = {};
  const drawMissing = [];
  if (!fs.existsSync(WEAPONS_MANIFEST)) {
    console.log('  no weapons pack, so no draw sounds. Run `npm run cs3d:weapons` first.');
  } else {
    const held = JSON.parse(fs.readFileSync(WEAPONS_MANIFEST, 'utf8')).weapons || {};
    const available = vmAvailable(WEAPONS_RAW);
    const clipOf = {};
    for (const [name, w] of Object.entries(held)) {
      const clip = drawClipFor(name, w.class, available);
      if (clip) clipOf[name] = clip;
    }
    const cues = await readDrawCues(vrf, pak, [...new Set(Object.values(clipOf))]);
    for (const [name, clip] of Object.entries(clipOf)) {
      const c = cues[clip];
      if (!c) {
        drawMissing.push(`${name} (${clip})`);
        continue;
      }
      const list = c.cues.map(([t, e]) => [t, want(e)]).filter(([, e]) => e);
      if (list.length) draws[name] = { clip: clip.split('/').pop().replace(/\.vnmclip_c$/, ''), duration: c.duration, cues: list };
    }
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

  // 5. The mix: group volumes, each multiplied up its parent chain to "All".
  const mix = await readMix(vrf, pak);

  const manifest = {
    version: PACK_VERSION,
    generated: new Date().toISOString(),
    format: 'm4a',
    mix,
    weapons,
    grenades,
    bomb,
    steps,
    bounces,
    throws,
    land,
    draws,
    impacts,
    hurt,
    events
  };
  await fsp.writeFile(path.join(PACK_DIR, 'manifest.json'), JSON.stringify(manifest));

  console.log(
    `${TAG}: ${Object.keys(weapons).length} weapons, ${Object.keys(events).length} events, ` +
      `${Object.keys(packed).length} samples (${encoded} encoded now), ${(bytes / 1048576).toFixed(1)} MB -> ${path.relative(ROOT, PACK_DIR)}`
  );
  console.log(`  draws: ${Object.keys(draws).length} weapons`);
  console.log(`  impacts: ${Object.keys(impacts).length} surfaces, ${new Set(Object.values(impacts).filter(Boolean)).size} events`);
  if (impactMissing.length) console.log(`  impact events named by surfaces but not packed: ${impactMissing.join(', ')}`);
  if (drawMissing.length) console.log(`  draw clips not read: ${drawMissing.join(', ')}`);
  if (missing.length) console.log(`  events named but not in the game's tables: ${[...new Set(missing)].join(', ')}`);
  if (lost.length) console.log(`  samples that did not export: ${lost.join(', ')}`);
  if (empty.length) console.log(`  events with no sample at all: ${empty.join(', ')}`);
  for (const [role, map] of Object.entries({ grenades, bomb })) {
    for (const [k, v] of Object.entries(map)) if (!v) console.log(`  no event found for ${role}.${k}`);
  }
}

/**
 * Group -> volume, from the game's mixer table. A group's level is its own
 * `vol` times its parents' (most are children of "All").
 */
async function readMix(vrf, pak) {
  const file = path.join(RAW_DIR, 'soundmixers.txt');
  if (!skipImport && (force || !fs.existsSync(file))) {
    await runVrf(vrf, ['-i', pak, '-f', MIXER_FILE, '-o', path.join(RAW_DIR, 'mixer')], 'mixer', { quiet: true });
    const dumped = path.join(RAW_DIR, 'mixer', ...MIXER_FILE.split('/'));
    if (fs.existsSync(dumped)) await fsp.copyFile(dumped, file);
  }
  if (!fs.existsSync(file)) {
    console.log('  no mixer table; every group plays at 1');
    return {};
  }
  const doc = readKv3Dump(file);
  const vols = new Map();
  for (const row of doc.SoundMixers?.[MIXER_NAME] || []) {
    if (row?.mixgroup && Number.isFinite(Number(row.vol))) vols.set(row.mixgroup, Number(row.vol));
  }
  const parent = new Map((doc.MixGroups || []).map((g) => [g.name, g.parent || '']));
  const out = {};
  for (const name of parent.keys()) {
    let v = 1;
    const seen = new Set();
    for (let g = name; g && !seen.has(g); g = parent.get(g)) {
      seen.add(g);
      v *= vols.has(g) ? vols.get(g) : 1;
    }
    out[name] = Math.round(v * 1000) / 1000;
  }
  return out;
}

main().catch((err) => fail(err?.stack || String(err)));
