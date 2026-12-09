#!/usr/bin/env node
// ---------------------------------------------------------------------------
// scripts/cs3d-blood.mjs
// The textures CS2's blood impacts are drawn with, out of the game's own pak.
//
//   server/data/cs3d/pack/blood/
//     manifest.json   sheet geometry (cells, sequences) for each texture
//     spray.webp      materials/particle/spray1   62 frames in 3 sequences
//     chunks.webp     materials/particle/headshot  sequences 0..2 (one frame each)
//     core.webp       materials/effects/blood_core  the soft round mist puff
//     sparks.webp     materials/particle/sparks  sequences 0, 1, 3, 4: the streaks
//                     impact_helmet_headshot and its _spark child draw as trails
//     flare.webp      materials/effects/yellowflare  the helmet hit's glow dot
//
// The particle systems themselves (particles/blood_impact/*.vpcf) are not
// packed: their numbers are short and are written out in src/cs3d/blood.js
// next to the code that plays them, each one with the file it came from.
//
// Which system a hit plays is `bloodEffectName(damage)` (shared/sim3d/flinch.js):
//
//   blood_impact_heavy           goop_heavy (spray), chunks1 (chunks),
//                                mist_heavy + impact_blood_glow_light_master (core)
//   blood_impact_medium          goop_medium, red_01_goop_a, red_01_goop_b
//                                (spray), mist1 + impact_blood_glow_normal_master
//   blood_impact_light           red_01_goop_a, mist1_light, glow_normal_master
//   blood_impact_light_headshot  red_01_goop_a, mist1_light
//
// A bullet on a helmet plays particles/impact_fx/impact_helmet_headshot.vpcf
// on top of the blood (the game's client and server both name it): sparks off
// the helmet instead of a spray out of the head. Its own three systems are in
// blood.js too; the textures they draw with are the last two sheets here.
//
// Left out on purpose: `red_01_drops` (its C_OP_RenderTrails has
// m_bDisableOperator = true, so the game does not draw it either), the
// `impact_blood_glow*` children (a 1.5-unit additive yellowflare dot that
// lives 0.2 s), and `blood_impact_dust` (grey smoke1 haze on light hits).
//
// Usage: node scripts/cs3d-blood.mjs [--force] [--game <csgo dir>]
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import { ROOT, fail as failWith, assertLocalOutput, findVrf, findGameDir, runVrf } from './lib/vrf.mjs';

const TAG = 'cs3d-blood';
const fail = (msg) => failWith(TAG, msg);

/** Bumped when the atlas layout or the manifest shape changes. */
export const BLOOD_VERSION = 2;

const RAW_DIR = path.join(ROOT, 'server', 'data', 'cs3d', 'raw', 'blood');
const PACK_DIR = path.join(ROOT, 'server', 'data', 'cs3d', 'pack', 'blood');

/** Side of one atlas cell. Every source canvas here is 127-128 px. */
const CELL = 128;

/**
 * `seqs` keeps only those sequences (the headshot sheet has eleven; chunks1
 * plays 0..2). A sheet without frames (blood_core) is a single image.
 */
const TEXTURES = [
  { key: 'spray', tex: 'materials/particle/spray1/spray1.vtex', cols: 8 },
  { key: 'chunks', tex: 'materials/particle/headshot/headshot.vtex', cols: 3, seqs: [0, 1, 2] },
  { key: 'core', tex: 'materials/effects/blood_core.vtex', cols: 1 },
  // Each sequence of the sparks sheet is one narrow strip, a streak drawn
  // along the particle's travel. 0 and 1 are the thin ones, 3 and 4 the flash.
  { key: 'sparks', tex: 'materials/particle/sparks/sparks.vtex', cols: 4, seqs: [0, 1, 3, 4] },
  { key: 'flare', tex: 'materials/effects/yellowflare.vtex', cols: 1 }
];

/**
 * The frame table of a sheet's DATA dump, in pixels. Like cs3d-fx.mjs's
 * parseSheet, except the canvas may differ per frame: the headshot sheet packs
 * 127x127, 79x127 and 47x63 frames side by side. Each frame is stretched to
 * fill its cell, which is what a square sprite card does with it in game.
 */
export function readSheet(dump) {
  const width = Number(dump.match(/^Width\s*=\s*(\d+)/m)?.[1]);
  const height = Number(dump.match(/^Height\s*=\s*(\d+)/m)?.[1]);
  if (!width || !height) fail('no Width/Height in the DATA dump; is this a .vtex?');
  const rect = String.raw`\{\s*\(\s*([\d.eE+-]+),\s*([\d.eE+-]+)\s*\),\s*\(\s*([\d.eE+-]+),\s*([\d.eE+-]+)\s*\)\s*\}`;
  const re = new RegExp(
    String.raw`\[(\d+)\.(\d+)\.(\d+)\]\s*uvCropped\s*=\s*${rect}\s*` +
      String.raw`\[\d+\.\d+\.\d+\]\s*uvUncropped\s*=\s*${rect}`,
    'g'
  );
  const frames = [];
  for (const m of dump.matchAll(re)) {
    if (Number(m[3]) !== 0) continue; // image 0 is the frame
    const c = [m[4] * width, m[5] * height, m[6] * width, m[7] * height];
    const u = [m[8] * width, m[9] * height, m[10] * width, m[11] * height];
    frames.push({
      seq: Number(m[1]),
      frame: Number(m[2]),
      inset: [c[0] - u[0], c[1] - u[1]],
      cropped: [c[2] - c[0], c[3] - c[1]],
      canvas: [u[2] - u[0], u[3] - u[1]]
    });
  }
  const clamps = [...dump.matchAll(/m_bClamp\s*=\s*(True|False)/g)].map((m) => m[1] === 'True');
  return { width, height, frames, clamps };
}

/** The leaf directory VRF wrote a texture's PNGs into. */
function findLeaf(dir, prefix) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) {
      const r = findLeaf(p, prefix);
      if (r) return r;
    } else if (name.startsWith(prefix) && name.endsWith('.png')) return dir;
  }
  return null;
}

async function extract(vrf, pak, entry, force) {
  const base = path.basename(entry.tex, '.vtex');
  const frameDir = path.join(RAW_DIR, base);
  const dumpFile = path.join(RAW_DIR, `${base}.data.txt`);
  if (force || !fs.existsSync(dumpFile)) {
    const dump = await runVrf(vrf, ['-i', pak, '-f', `${entry.tex}_c`, '-b', 'DATA'], `${entry.key} sheet`, { capture: true });
    await fsp.mkdir(RAW_DIR, { recursive: true });
    await fsp.writeFile(dumpFile, dump);
  }
  if (force || !fs.existsSync(frameDir)) {
    await fsp.mkdir(frameDir, { recursive: true });
    await runVrf(vrf, ['-i', pak, '-o', frameDir, '-d', '-f', `${entry.tex}_c`], `${entry.key} frames`);
  }
  const dir = findLeaf(frameDir, base) || fail(`no PNGs under ${frameDir}`);
  return { sheet: readSheet(await fsp.readFile(dumpFile, 'utf8')), dir, base };
}

/** RGBA of one PNG, resized to w x h when it is not that already. */
async function pixels(file, w, h) {
  let img = sharp(file).ensureAlpha();
  const meta = await sharp(file).metadata();
  if (w && h && (meta.width !== w || meta.height !== h)) img = img.resize(w, h, { fit: 'fill', kernel: 'lanczos3' });
  return img.raw().toBuffer({ resolveWithObject: true });
}

async function buildAtlas(entry, { sheet, dir, base }) {
  // A plain texture: one cell, the image scaled to it.
  if (!sheet.frames.length) {
    const file = path.join(dir, `${base}.png`);
    if (!fs.existsSync(file)) fail(`missing ${path.basename(file)}`);
    const { data } = await pixels(file, CELL, CELL);
    const buffer = await sharp(data, { raw: { width: CELL, height: CELL, channels: 4 } })
      .webp({ quality: 94, alphaQuality: 100, effort: 5 })
      .toBuffer();
    return { buffer, width: CELL, height: CELL, cols: 1, rows: 1, cell: CELL, frames: 1, sequences: [{ start: 0, count: 1, clamp: true }] };
  }

  const keep = entry.seqs ? new Set(entry.seqs) : null;
  const frames = sheet.frames.filter((f) => !keep || keep.has(f.seq));
  const cols = entry.cols;
  const rows = Math.ceil(frames.length / cols);
  const W = cols * CELL;
  const H = rows * CELL;
  const atlas = new Uint8Array(W * H * 4);

  const sequences = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const s = sequences.find((q) => q.id === f.seq) || (sequences.push({ id: f.seq, start: i, count: 0, clamp: sheet.clamps[f.seq] ?? false }), sequences.at(-1));
    s.count++;

    // A sheet sequence of one frame is written without a frame number.
    const named = [path.join(dir, `${base}_seq${f.seq}_${f.frame}.png`), path.join(dir, `${base}_seq${f.seq}.png`)];
    const file = named.find((p) => fs.existsSync(p)) || fail(`missing frame export ${path.basename(named[0])}`);

    // Stretch the frame's own canvas onto the cell. Within a pixel of the cell
    // already (spray1's 127.5) it is copied as is.
    const sx = Math.abs(f.canvas[0] - CELL) < 1 ? 1 : CELL / f.canvas[0];
    const sy = Math.abs(f.canvas[1] - CELL) < 1 ? 1 : CELL / f.canvas[1];
    const meta = await sharp(file).metadata();
    const w = Math.max(1, Math.round(meta.width * sx));
    const h = Math.max(1, Math.round(meta.height * sy));
    const { data, info } = await pixels(file, w, h);
    const left = (i % cols) * CELL + Math.round(f.inset[0] * sx);
    const top = Math.floor(i / cols) * CELL + Math.round(f.inset[1] * sy);
    const right = ((i % cols) + 1) * CELL;
    const bottom = (Math.floor(i / cols) + 1) * CELL;
    // Straight copies, never a composite: frames do not overlap, and alpha
    // blending against a transparent canvas would premultiply the colour.
    for (let y = 0; y < info.height; y++) {
      const ay = top + y;
      if (ay < 0 || ay >= bottom) continue;
      for (let x = 0; x < info.width; x++) {
        const ax = left + x;
        if (ax < 0 || ax >= right) continue;
        const s4 = (y * info.width + x) * info.channels;
        const d = (ay * W + ax) * 4;
        atlas[d] = data[s4];
        atlas[d + 1] = data[s4 + 1];
        atlas[d + 2] = data[s4 + 2];
        atlas[d + 3] = data[s4 + 3];
      }
    }
  }
  const buffer = await sharp(atlas, { raw: { width: W, height: H, channels: 4 } })
    .webp({ quality: 94, alphaQuality: 100, effort: 5 })
    .toBuffer();
  return {
    buffer,
    width: W,
    height: H,
    cols,
    rows,
    cell: CELL,
    frames: frames.length,
    sequences: sequences.map(({ start, count, clamp }) => ({ start, count, clamp }))
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const force = argv.includes('--force');
  const vrf = findVrf(TAG);
  const gameDir = findGameDir(TAG, argv.includes('--game') ? argv[argv.indexOf('--game') + 1] : undefined);
  const pak = path.join(gameDir, 'pak01_dir.vpk');
  if (!fs.existsSync(pak)) fail(`no pak01_dir.vpk in ${gameDir}`);
  assertLocalOutput(TAG, PACK_DIR);
  await fsp.mkdir(PACK_DIR, { recursive: true });

  const manifest = { version: BLOOD_VERSION, generated: new Date().toISOString(), source: 'csgo/pak01_dir.vpk', sheets: {} };
  for (const entry of TEXTURES) {
    const got = await extract(vrf, pak, entry, force);
    const atlas = await buildAtlas(entry, got);
    const file = `${entry.key}.webp`;
    await fsp.writeFile(path.join(PACK_DIR, file), atlas.buffer);
    const { buffer, ...meta } = atlas;
    manifest.sheets[entry.key] = { file, from: entry.tex, ...meta };
    console.log(`  ${entry.key.padEnd(7)} ${atlas.width}x${atlas.height}, ${atlas.frames} frames, ${atlas.sequences.length} seq (${(buffer.length / 1024).toFixed(0)} KB)`);
  }
  await fsp.writeFile(path.join(PACK_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`${TAG}: wrote ${Object.keys(manifest.sheets).length} sheets + manifest.json to ${path.relative(ROOT, PACK_DIR)}`);
}

main().catch((err) => fail(err?.stack || String(err)));
