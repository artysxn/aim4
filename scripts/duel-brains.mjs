#!/usr/bin/env node
// ---------------------------------------------------------------------------
// scripts/duel-brains.mjs
// Learn how real players fight duels from the replay library, and write it out
// as the Duels V2 bots' brains (src/cs3d/duelBrainData.js, read by
// src/cs3d/duelBrain.js).
//
// Every round of every ready demo whose map is packed locally is walked with
// the map's real collision (scripts/lib/mapSight.mjs, the same sight the duel
// finder uses), in worker threads, by scripts/lib/duelBrainMine.mjs: every
// time a player had an enemy on screen and in sight, when they first shot,
// how far off their crosshair was, how fast they were moving, what a glimpse
// made them do, how the enemy peeked them. scripts/lib/duelBrainFit.mjs turns
// that into the tables and per-player profiles the bots sample from.
//
// The raw records are kept (scripts/duel-cache/brains/, gitignored) so the
// tables can be refitted without walking the library again.
//
// Usage:
//   node scripts/duel-brains.mjs                      walk the library, write the data
//   node scripts/duel-brains.mjs --limit 6 --maps DD2 --dry-run
//   node scripts/duel-brains.mjs --from-raw           refit from the last walk
//   node scripts/duel-brains.mjs --workers 12
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const RAW_DIR = path.join(HERE, 'duel-cache', 'brains');
const RAW_FILE = path.join(RAW_DIR, 'raw.json.gz');
const OUT = path.join(ROOT, 'src', 'cs3d', 'duelBrainData.js');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
}
const has = (name) => process.argv.includes(name);

// ---- worker ------------------------------------------------------------------

async function workerMain() {
  const { readRoundMeta, readRoundTicks } = await import('../server/replays/demoStore.js');
  const { SHARED_LIBRARY } = await import('../server/replays/auth.js');
  const { readHeader } = await import('../src/replays/shared/tickFormat.js');
  const { tickTrack } = await import('../src/cs3d/duelRounds.js');
  const { analyzeRound } = await import('./lib/duelBrainMine.mjs');
  const { loadMapSight } = await import('./lib/mapSight.mjs');
  const { brainKey } = await import('../src/cs3d/duelBrain.js');
  const sights = new Map();
  parentPort.on('message', async (job) => {
    const res = { exposures: [], peeks: [], sequences: [], bursts: [], rounds: 0, demos: 0, counts: { samples: 0, rays: 0, shots: 0, attributed: 0 }, warn: [] };
    try {
      if (!sights.has(job.map)) sights.set(job.map, await loadMapSight(job.map));
      const { sight } = sights.get(job.map);
      for (const demo of job.demos) {
        res.demos++;
        for (const file of demo.files) {
          let meta;
          let track;
          try {
            meta = await readRoundMeta(SHARED_LIBRARY, file);
            const buf = meta && (await readRoundTicks(SHARED_LIBRARY, file, 1));
            if (!buf) continue;
            const view = new DataView(buf);
            track = tickTrack(meta, { header: readHeader(view), view });
          } catch (err) {
            res.warn.push(`${file}: ${err.message}`);
            continue;
          }
          const r = analyzeRound({ meta, track, sight });
          res.rounds++;
          for (const k of Object.keys(res.counts)) res.counts[k] += r.counts[k] || 0;
          const tag = (x) => {
            x.who = brainKey(x.who);
            x.map = job.map;
            return x;
          };
          for (const x of r.exposures) res.exposures.push(tag(x));
          for (const x of r.peeks) res.peeks.push(tag(x));
          for (const x of r.sequences || []) res.sequences.push(tag(x));
          for (const x of r.bursts) res.bursts.push(tag(x));
        }
      }
    } catch (err) {
      res.warn.push(`${job.map}: ${err.stack || err.message}`);
    }
    parentPort.postMessage(res);
  });
}

// ---- main ------------------------------------------------------------------------

async function walkLibrary() {
  const { listDemos } = await import('../server/replays/demoStore.js');
  const { SHARED_LIBRARY } = await import('../server/replays/auth.js');
  const { hasMapSight } = await import('./lib/mapSight.mjs');
  const limit = Number(arg('--limit', 0)) || 0;
  const maps = (arg('--maps', '') || '').split(',').filter(Boolean);
  const records = (await listDemos(SHARED_LIBRARY, { fresh: true })).filter(
    (r) => (!r.status || r.status === 'ready') && Array.isArray(r.rounds) && r.rounds.length && r.map
  );
  const skipped = new Set();
  const byMap = new Map();
  let used = 0;
  for (const r of records) {
    if (maps.length && !maps.includes(r.map)) continue;
    if (!hasMapSight(r.map)) {
      skipped.add(r.map);
      continue;
    }
    if (limit && used >= limit) break;
    used++;
    if (!byMap.has(r.map)) byMap.set(r.map, []);
    byMap.get(r.map).push({ name: r.filename || r.id, files: r.rounds.map((x) => x.file).filter(Boolean) });
  }
  if (skipped.size) console.log(`No packed collision, skipped: ${[...skipped].join(', ')}`);
  const jobs = [];
  for (const [map, demos] of byMap) for (let i = 0; i < demos.length; i += 2) jobs.push({ map, demos: demos.slice(i, i + 2) });
  const total = jobs.reduce((n, j) => n + j.demos.reduce((m, d) => m + d.files.length, 0), 0);
  const W = Math.max(1, Math.min(Number(arg('--workers', 0)) || Math.max(1, os.cpus().length - 6), jobs.length));
  console.log(`Library: ${used} demos, ${total} rounds on ${[...byMap.keys()].join(', ')}; ${W} workers`);

  const all = { exposures: [], peeks: [], sequences: [], bursts: [], rounds: 0, demos: 0, counts: { samples: 0, rays: 0, shots: 0, attributed: 0 } };
  const t0 = Date.now();
  await new Promise((resolve) => {
    let running = 0;
    const workers = [];
    const next = (w) => {
      if (!jobs.length) {
        w.terminate();
        if (--running === 0) resolve();
        return;
      }
      let k = jobs.findIndex((j) => j.map === w.lastMap);
      if (k < 0) k = 0;
      const job = jobs.splice(k, 1)[0];
      w.lastMap = job.map;
      w.postMessage(job);
    };
    for (let i = 0; i < W; i++) {
      const w = new Worker(fileURLToPath(import.meta.url));
      w.lastMap = null;
      running++;
      w.on('message', (res) => {
        for (const k of ['exposures', 'peeks', 'sequences', 'bursts']) for (const x of res[k]) all[k].push(x);
        all.rounds += res.rounds;
        all.demos += res.demos;
        for (const k of Object.keys(all.counts)) all.counts[k] += res.counts[k];
        for (const w2 of res.warn) console.warn(`  ${w2}`);
        const s = (Date.now() - t0) / 1000;
        process.stdout.write(`\r  ${all.rounds}/${total} rounds, ${all.exposures.length} exposures, ${s.toFixed(0)} s   `);
        next(w);
      });
      w.on('error', (err) => {
        console.error(`\nworker failed: ${err.stack || err.message}`);
        if (--running === 0) resolve();
      });
      workers.push(w);
      next(w);
    }
  });
  process.stdout.write('\n');
  return all;
}

async function main() {
  let raw;
  if (has('--from-raw')) {
    raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(RAW_FILE)).toString('utf8'));
    // Walks before the keys went decimal hashed names to base 36: the same number.
    if (raw.keys !== 'decimal') {
      for (const list of [raw.exposures, raw.peeks, raw.sequences, raw.bursts]) {
        for (const x of list || []) if (typeof x.who === 'string') x.who = String(parseInt(x.who, 36));
      }
      raw.keys = 'decimal';
    }
    console.log(`Raw: ${raw.demos} demos, ${raw.rounds} rounds, ${raw.exposures.length} exposures (${RAW_FILE})`);
  } else {
    raw = await walkLibrary();
    raw.walkedAt = new Date().toISOString();
    raw.keys = 'decimal';
    fs.mkdirSync(RAW_DIR, { recursive: true });
    fs.writeFileSync(RAW_FILE, zlib.gzipSync(JSON.stringify(raw)));
    console.log(`Raw records kept: ${RAW_FILE}`);
  }
  const { fitBrainData, brainReport } = await import('./lib/duelBrainFit.mjs');
  const data = fitBrainData(raw);
  console.log(brainReport(data));
  if (has('--dry-run')) return;
  const body =
    '// Generated by scripts/duel-brains.mjs from the replay library: do not edit by hand.\n' +
    '// What it holds and how the bots read it: src/cs3d/duelBrain.js.\n' +
    `export const DUEL_BRAIN_DATA = ${JSON.stringify(data)};\n`;
  fs.writeFileSync(OUT, body);
  console.log(`Wrote ${path.relative(ROOT, OUT)} (${(body.length / 1024).toFixed(1)} kB)`);
}

if (isMainThread) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
} else {
  workerMain();
}
