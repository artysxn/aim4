// ---------------------------------------------------------------------------
// replays/practiceDemos.js
// Map Practice duel matches recorded as demos, in a folder of their own.
//
// A finished match (src/cs3d/duelRecorder.js) is posted here as an
// .aim4replay package and lands in `tmp/`: watchable at once in the demo
// viewer and listed on /replay-viewer as the last match, gone when the next
// match starts or finishes, when the server starts again, or after
// TMP_MAX_AGE_MS. Saving moves it to `saved/`, kept until deleted. Neither folder is part of the replay
// library: no listing, search, stats or database table ever reads them, and
// the viewer reaches them only through the `pd-` ids (src/replays/api.js).
//
// Writes need the single-owner local server (server/local/mode.js); the
// hosted site has no business storing anyone's practice on its disk.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodeReplayPackage, isReplayPackage } from '../../src/replays/shared/replayPackage.js';
import { sliceStride } from '../../src/replays/shared/tickFormat.js';
import { localMode } from '../local/mode.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** A practice demo's id: `pd-` and 16 hex. Nothing else is ever a path here. */
export const PRACTICE_ID = /^pd-[0-9a-f]{16}$/;
/** 200 MB: a 40-round 1v3 at 64 tick is under 10. */
const MAX_BYTES = 200 * 1024 * 1024;
/** An unsaved demo nobody removed (a crashed tab) goes after this. */
const TMP_MAX_AGE_MS = 12 * 60 * 60 * 1000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type'
};

export function practiceDir() {
  return process.env.AIM4_PRACTICE_DIR || path.join(__dirname, '..', 'data', 'practice-demos');
}
const savedDir = () => path.join(practiceDir(), 'saved');
const tmpDir = () => path.join(practiceDir(), 'tmp');
const fileIn = (dir, id) => path.join(dir, `${id}.aim4replay`);

/** Writes (upload, save, delete) are the local owner's alone. */
export function practiceWritable() {
  return localMode();
}

/** id -> { mtime, pack, record, saved } */
const cache = new Map();

async function locate(id) {
  if (!PRACTICE_ID.test(String(id || ''))) return null;
  for (const [dir, saved] of [
    [savedDir(), true],
    [tmpDir(), false]
  ]) {
    const file = fileIn(dir, id);
    try {
      const st = await fsp.stat(file);
      return { file, saved, mtime: st.mtimeMs, size: st.size };
    } catch {
      /* not here */
    }
  }
  return null;
}

async function load(id) {
  const at = await locate(id);
  if (!at) return null;
  const hit = cache.get(id);
  if (hit && hit.file === at.file && hit.mtime === at.mtime) return hit;
  const bytes = await fsp.readFile(at.file);
  const { files: pack } = decodeReplayPackage(bytes);
  const manifest = JSON.parse(new TextDecoder().decode(pack.get('manifest.json')));
  const entry = { ...at, bytes, pack, record: stamp(manifest, at) };
  cache.set(id, entry);
  return entry;
}

function stamp(manifest, at) {
  return {
    ...manifest,
    status: 'ready',
    visibility: 'private',
    source: 'practice',
    saved: at.saved,
    sizeBytes: at.size
  };
}

/**
 * Check a posted package before it touches the disk: the magic, a manifest
 * with a practice id, and round files named under that id.
 */
export function validatePracticePackage(bytes) {
  if (!isReplayPackage(bytes)) throw new Error('Not an AIM4 replay package.');
  const { files } = decodeReplayPackage(bytes);
  const raw = files.get('manifest.json');
  if (!raw) throw new Error('The package has no manifest.');
  const manifest = JSON.parse(new TextDecoder().decode(raw));
  if (!PRACTICE_ID.test(String(manifest?.id || ''))) throw new Error('Not a practice demo.');
  if (manifest.source !== 'practice') throw new Error('Not a practice demo.');
  for (const name of files.keys()) {
    if (name === 'manifest.json') continue;
    const m = /^rounds\/([A-Za-z0-9_-]+)~(pd-[0-9a-f]{16})\.(json|bin)$/.exec(name);
    if (!m || m[2] !== manifest.id) throw new Error(`Unexpected file in the package: ${name}`);
  }
  return manifest;
}

async function dropTmpExcept(keep) {
  let names = [];
  try {
    names = await fsp.readdir(tmpDir());
  } catch {
    return;
  }
  for (const name of names) {
    const id = name.replace(/.aim4replay$/, '');
    if (id === keep) continue;
    await fsp.rm(path.join(tmpDir(), name), { force: true }).catch(() => {});
    cache.delete(id);
  }
}

/** Unsaved demos older than TMP_MAX_AGE_MS, or all of them (server start). */
export async function sweepPracticeTmp({ all = false } = {}) {
  let names = [];
  try {
    names = await fsp.readdir(tmpDir());
  } catch {
    return 0;
  }
  let gone = 0;
  const now = Date.now();
  for (const name of names) {
    const file = path.join(tmpDir(), name);
    try {
      const st = await fsp.stat(file);
      if (all || now - st.mtimeMs > TMP_MAX_AGE_MS) {
        await fsp.rm(file, { force: true });
        gone++;
      }
    } catch {
      /* raced */
    }
  }
  return gone;
}

/** Saved demos, or (`saved: false`) the unsaved last match. Newest first, summaries only. */
export async function listPracticeDemos({ saved = true } = {}) {
  let names = [];
  try {
    names = await fsp.readdir(saved ? savedDir() : tmpDir());
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const id = name.replace(/\.aim4replay$/, '');
    if (!PRACTICE_ID.test(id)) continue;
    try {
      const e = await load(id);
      if (!e) continue;
      // The list needs the summary, not every round's row.
      const { rounds, ...rest } = e.record;
      out.push({ ...rest, roundCount: rounds?.length ?? rest.roundCount ?? 0 });
    } catch (err) {
      console.warn(`practicedemos: skip ${name}: ${err?.message || err}`);
    }
  }
  out.sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));
  return out;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BYTES) throw Object.assign(new Error('Too large.'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...CORS
  });
  res.end(payload);
}

function binary(res, buf, type = 'application/octet-stream', extra = {}) {
  const body = Buffer.isBuffer(buf) ? buf : Buffer.from(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf);
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store', ...CORS, ...extra });
  res.end(body);
}

function packGet(pack, stem, ext) {
  return pack.get(`rounds/${stem}${ext}`) || null;
}

function demoIdOfRound(file) {
  const m = /^[A-Za-z0-9_-]+~(pd-[0-9a-f]{16})$/.exec(String(file || '').replace(/\.(json|bin)$/, ''));
  return m ? m[1] : null;
}

/**
 * /api/practicedemos…
 *
 *   GET    /api/practicedemos                     saved demos (summaries)
 *   POST   /api/practicedemos[?save=1]            a package; answers { id }
 *   POST   /api/practicedemos/:id/save            keep it
 *   POST   /api/practicedemos/:id/discard         drop an unsaved one (sendBeacon can only POST)
 *   DELETE /api/practicedemos/:id                 drop it, saved or not
 *   GET    /api/practicedemos/demos/:id           the demo record, as the library's
 *   GET    /api/practicedemos/demos/:id/package   its bytes
 *   GET    /api/practicedemos/rounds/:file        { round: meta }
 *   GET    /api/practicedemos/rounds/:file/ticks  the round's ticks (?stride=)
 *
 * @returns {Promise<boolean>}
 */
export async function handlePracticeDemoRequest(req, res, url) {
  const p = url.pathname.replace(/\/+$/, '');
  if (!p.startsWith('/api/practicedemos')) return false;
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return true;
  }
  try {
    if (p === '/api/practicedemos') {
      if (req.method === 'GET') {
        await sweepPracticeTmp();
        json(res, 200, {
          demos: await listPracticeDemos(),
          unsaved: await listPracticeDemos({ saved: false }),
          writable: practiceWritable()
        });
        return true;
      }
      if (req.method === 'POST') {
        if (!practiceWritable()) return json(res, 403, { error: 'Practice demos are stored by the local app only.' }), true;
        const bytes = await readBody(req);
        const manifest = validatePracticePackage(bytes);
        const save = url.searchParams.get('save') === '1';
        const dir = save ? savedDir() : tmpDir();
        // One unsaved match at a time: a new one is the end of the last run.
        if (!save) await dropTmpExcept(manifest.id);
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(fileIn(dir, manifest.id), bytes);
        // A demo is in one folder only.
        await fsp.rm(fileIn(save ? tmpDir() : savedDir(), manifest.id), { force: true });
        json(res, 200, { id: manifest.id, saved: save });
        return true;
      }
      json(res, 405, { error: 'Method not allowed.' });
      return true;
    }

    let m = /^\/api\/practicedemos\/(pd-[0-9a-f]{16})(?:\/(save|discard))?$/.exec(p);
    if (m) {
      const [, id, action] = m;
      if (!practiceWritable()) return json(res, 403, { error: 'Practice demos are stored by the local app only.' }), true;
      if (req.method === 'POST' && action === 'save') {
        const tmp = fileIn(tmpDir(), id);
        if (!fs.existsSync(tmp)) {
          if (fs.existsSync(fileIn(savedDir(), id))) return json(res, 200, { id, saved: true }), true;
          return json(res, 404, { error: 'That demo is gone.' }), true;
        }
        await fsp.mkdir(savedDir(), { recursive: true });
        await fsp.rename(tmp, fileIn(savedDir(), id));
        cache.delete(id);
        json(res, 200, { id, saved: true });
        return true;
      }
      if (req.method === 'POST' && action === 'discard') {
        // Unsaved only: a page closing must never take a saved demo with it.
        await fsp.rm(fileIn(tmpDir(), id), { force: true });
        cache.delete(id);
        json(res, 200, { id, gone: true });
        return true;
      }
      if (req.method === 'DELETE' && !action) {
        await fsp.rm(fileIn(tmpDir(), id), { force: true });
        await fsp.rm(fileIn(savedDir(), id), { force: true });
        cache.delete(id);
        json(res, 200, { id, gone: true });
        return true;
      }
      json(res, 405, { error: 'Method not allowed.' });
      return true;
    }

    if (req.method !== 'GET') {
      json(res, 405, { error: 'Method not allowed.' });
      return true;
    }

    m = /^\/api\/practicedemos\/demos\/(pd-[0-9a-f]{16})(\/package)?$/.exec(p);
    if (m) {
      const e = await load(m[1]);
      if (!e) return json(res, 404, { error: 'Demo not found.' }), true;
      if (m[2]) binary(res, e.bytes, 'application/octet-stream', { 'Content-Disposition': `attachment; filename="${m[1]}.aim4replay"` });
      else json(res, 200, e.record);
      return true;
    }

    m = /^\/api\/practicedemos\/rounds\/([A-Za-z0-9_~-]+)(\/ticks)?$/.exec(p);
    if (m) {
      const stem = m[1];
      const id = demoIdOfRound(stem);
      const e = id ? await load(id) : null;
      if (!e) return json(res, 404, { error: 'Round not found.' }), true;
      if (m[2]) {
        const raw = packGet(e.pack, stem, '.bin');
        if (!raw) return json(res, 404, { error: 'Round has no ticks.' }), true;
        const step = Math.max(1, Math.min(1000, Number(url.searchParams.get('stride')) || 1));
        const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
        binary(res, step === 1 ? buf : sliceStride(buf, step));
        return true;
      }
      const meta = packGet(e.pack, stem, '.json');
      if (!meta) return json(res, 404, { error: 'Round not found.' }), true;
      json(res, 200, { round: JSON.parse(new TextDecoder().decode(meta)) });
      return true;
    }

    json(res, 404, { error: 'Not found.' });
    return true;
  } catch (err) {
    json(res, err?.status || 400, { error: err?.message || 'Bad request.' });
    return true;
  }
}
