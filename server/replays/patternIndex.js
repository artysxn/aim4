// ---------------------------------------------------------------------------
// The Pattern Finder's round index.
//
// A search reads a few kilobytes of each round: phase bounds, kills, where
// each grenade landed, and x/y/alive per player per 100-tick row. Those are
// kept here as pattern records (src/replays/analytics/patternRecord.js), so a
// search is answered without the browser downloading the rounds at all.
//
// Three layers, cheapest first:
//   · memory: an LRU of decoded records under a byte budget
//     (AIM4_PATTERN_CACHE_MB, default 96, roughly 20,000 rounds);
//   · disk: one sidecar per round in <userDir>/patterns, ~4 KB, stamped with
//     the size and mtime of the round files it was built from;
//   · the round itself: meta + the stride-100 pass, read once, then stored.
//
// Freshness: a cached record is trusted while demoStore's write generation is
// unchanged (it moves on every round write, delete and demo-list
// invalidation) and for at most VERIFY_MS; after that the round files are
// stat-ed again and a changed stamp rebuilds the record. Nothing is built at
// boot: records are made by the searches that need them.
// ---------------------------------------------------------------------------

import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  patternsDir,
  readRoundMeta,
  readRoundTicks,
  roundWriteGeneration,
  userDir
} from './demoStore.js';
import { getSampleRoundMeta, getSampleRoundTicks } from './sampleDemos.js';
import {
  encodePatternRecord,
  patternRecordBytes,
  readPatternRecord,
  recordFromRound
} from '../../src/replays/analytics/patternRecord.js';

const BUDGET_BYTES = Math.max(4, Number(process.env.AIM4_PATTERN_CACHE_MB) || 96) * 1024 * 1024;
/** Longest a cached record goes without its round files being stat-ed again. */
const VERIFY_MS = 5 * 60 * 1000;
const COARSE_STRIDE = 100;

const META_EXTS = ['.json.zst', '.json'];
/** In the order readRoundTicks(…, 100) looks for them. */
const TICK_EXTS = ['.c100.bin', '.tickz', '.bin'];

const SIDECAR_MAGIC = 0x53503441; // "A4PS"
const SIDECAR_EXT = '.pat';

/** @type {Map<string, { rec: object|null, sig: string, gen: number, checkedAt: number, bytes: number }>} oldest first */
const cache = new Map();
let held = 0;
/** @type {Map<string, Promise<object|null>>} */
const inflight = new Map();
const madeDirs = new Set();

const stats = { hits: 0, verified: 0, sidecar: 0, built: 0, missing: 0 };

function remember(key, entry) {
  const old = cache.get(key);
  if (old) {
    held -= old.bytes;
    cache.delete(key);
  }
  cache.set(key, entry);
  held += entry.bytes;
  for (const [k, v] of cache) {
    if (held <= BUDGET_BYTES) break;
    if (k === key) continue;
    cache.delete(k);
    held -= v.bytes;
  }
}

function touch(key, entry) {
  cache.delete(key);
  cache.set(key, entry);
}

function forget(key) {
  const old = cache.get(key);
  if (!old) return;
  held -= old.bytes;
  cache.delete(key);
}

async function stamp(dir, stem, exts) {
  for (const ext of exts) {
    try {
      const st = await fsp.stat(path.join(dir, `${stem}${ext}`));
      return `${ext}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return '';
}

function encodeSidecar(sig, bytes) {
  const s = Buffer.from(sig, 'utf8');
  const out = Buffer.alloc(6 + s.length + bytes.length);
  out.writeUInt32LE(SIDECAR_MAGIC, 0);
  out.writeUInt16LE(s.length, 4);
  s.copy(out, 6);
  out.set(bytes, 6 + s.length);
  return out;
}

/** The record in a sidecar, or null when it is missing, stale or unreadable. */
function decodeSidecar(buf, sig) {
  if (!buf || buf.length < 6 || buf.readUInt32LE(0) !== SIDECAR_MAGIC) return null;
  const len = buf.readUInt16LE(4);
  if (buf.toString('utf8', 6, 6 + len) !== sig) return null;
  return readPatternRecord(new Uint8Array(buf.buffer, buf.byteOffset + 6 + len, buf.length - 6 - len));
}

async function readIfPresent(file) {
  try {
    return await fsp.readFile(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function writeSidecar(user, stem, sig, bytes) {
  const dir = patternsDir(user);
  try {
    if (!madeDirs.has(dir)) {
      await fsp.mkdir(dir, { recursive: true });
      madeDirs.add(dir);
    }
    // Written aside and renamed, so a concurrent reader never sees half a file.
    const file = path.join(dir, `${stem}${SIDECAR_EXT}`);
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    await fsp.writeFile(tmp, encodeSidecar(sig, bytes));
    await fsp.rename(tmp, file).catch(async () => {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    });
  } catch {
    /* the sidecar is an optimisation; the record is still answered */
  }
}

async function build(user, file, stem, key, sig, gen, now, hit) {
  if (!sig) {
    // Not in this library: a sample-library round, or gone.
    const meta = await getSampleRoundMeta(file);
    if (!meta) {
      forget(key);
      stats.missing++;
      return null;
    }
    const ticks = await getSampleRoundTicks(file, COARSE_STRIDE);
    const rec = recordFromRound(meta, ticks);
    stats.built++;
    remember(key, { rec, sig: 'sample', gen, checkedAt: now, bytes: patternRecordBytes(rec) });
    return rec;
  }
  if (hit && hit.sig === sig) {
    hit.gen = gen;
    hit.checkedAt = now;
    touch(key, hit);
    stats.verified++;
    return hit.rec;
  }
  const side = await readIfPresent(path.join(patternsDir(user), `${stem}${SIDECAR_EXT}`));
  let rec = side ? decodeSidecar(side, sig) : null;
  if (rec) {
    stats.sidecar++;
  } else {
    const meta = await readRoundMeta(user, file);
    if (!meta) {
      forget(key);
      stats.missing++;
      return null;
    }
    // As the packs route reads it: this library's ticks, else the sample's.
    const ticks =
      (await readRoundTicks(user, file, COARSE_STRIDE)) ||
      (await getSampleRoundTicks(file, COARSE_STRIDE));
    rec = recordFromRound(meta, ticks);
    stats.built++;
    void writeSidecar(user, stem, sig, encodePatternRecord(rec));
  }
  remember(key, { rec, sig, gen, checkedAt: now, bytes: patternRecordBytes(rec) });
  return rec;
}

/**
 * The pattern record of one round file, or null when the round cannot be
 * read. `file` must already be a valid round name (the route checks it).
 */
export async function loadPatternRecord(user, file) {
  const stem = String(file).split('.')[0];
  const key = `${userDir(user)}|${stem}`;
  const gen = roundWriteGeneration();
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.gen === gen && now - hit.checkedAt < VERIFY_MS) {
    touch(key, hit);
    stats.hits++;
    return hit.rec;
  }
  const running = inflight.get(key);
  if (running) return running;
  const job = (async () => {
    const dir = path.join(userDir(user), 'rounds');
    const metaStamp = await stamp(dir, stem, META_EXTS);
    const sig = metaStamp ? `${metaStamp}|${await stamp(dir, stem, TICK_EXTS)}` : '';
    return build(user, file, stem, key, sig, gen, now, hit);
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

/** What the index holds, for logs and the admin memory view. */
export function patternIndexStats() {
  return { records: cache.size, bytes: held, budget: BUDGET_BYTES, ...stats };
}

/** Tests: start from nothing. */
export function resetPatternIndex() {
  cache.clear();
  held = 0;
  inflight.clear();
  for (const k of Object.keys(stats)) stats[k] = 0;
}
