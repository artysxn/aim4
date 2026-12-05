// ---------------------------------------------------------------------------
// demoparser/index.js
// The only entry point the rest of the backend uses. It picks an adapter,
// runs it, and validates the result against the schema before anything is
// written to storage.
//
//   import { parseDemo } from '../demoparser/index.js';
//   const demo = await parseDemo('/path/to/match.dem', { onProgress });
//
// Adapters are registered below. AIM4_DEMO_PARSER selects one by key; the
// default is whichever registered adapter reports itself available, in order,
// and a demo the first one cannot read is tried with the next.
// See README.md before swapping or upgrading.
// ---------------------------------------------------------------------------

import * as awpy from './adapters/awpy.js';
import * as laihoe from './adapters/laihoe.js';
import { validateDemo, SCHEMA_VERSION } from './schema.js';

// Order is preference. Awpy 3 is the parser; demoparser2 is what a host
// without Python falls back to.
const ADAPTERS = {
  awpy,
  laihoe
};

export { SCHEMA_VERSION };

export function listAdapters() {
  return Object.entries(ADAPTERS).map(([key, a]) => ({
    key,
    name: a.name,
    version: a.version?.() ?? 'unknown',
    available: a.isAvailable?.() ?? true
  }));
}

/** Resolve the adapter to use, honoring AIM4_DEMO_PARSER when set. */
export function selectAdapter(key = process.env.AIM4_DEMO_PARSER) {
  if (key) {
    const chosen = ADAPTERS[key];
    if (!chosen) {
      throw new Error(
        `Unknown demo parser "${key}". Registered: ${Object.keys(ADAPTERS).join(', ')}`
      );
    }
    return chosen;
  }
  const available = Object.values(ADAPTERS).find((a) => a.isAvailable?.() ?? true);
  return available || Object.values(ADAPTERS)[0];
}

export function parserStatus() {
  const adapter = selectAdapter();
  return {
    name: adapter.name,
    version: adapter.version?.() ?? 'unknown',
    available: adapter.isAvailable?.() ?? true,
    schemaVersion: SCHEMA_VERSION
  };
}

/**
 * Parse a demo into the normalized shape.
 *
 * @param {string} file      absolute path to a .dem
 * @param {object} [opts]
 * @param {(p: object) => void} [opts.onProgress]
 * @param {string} [opts.adapter]  force one adapter by key
 * @returns {Promise<import('./schema.js').NormalizedDemo>}
 */
export async function parseDemo(file, opts = {}) {
  const forced = opts.adapter || process.env.AIM4_DEMO_PARSER;
  const adapter = selectAdapter(opts.adapter);
  try {
    return await runAdapter(adapter, file, opts);
  } catch (err) {
    // A second opinion, when nobody asked for one parser in particular.
    //
    // The parsers do not fail on the same files. Awpy refuses a recording
    // that was cut off mid-write (it wants the file-info block at the end);
    // demoparser2 reads the rounds that made it to disk. Going the other way,
    // demoparser2 finds no rounds in some FACEIT demos that Awpy reads whole.
    // So one parser's error is worth a try with the next before it becomes the
    // user's error. A demo that is simply unusable fails twice and reports the
    // first, more relevant, failure.
    const next = forced ? null : fallbackAfter(adapter);
    if (!next) throw err;
    console.warn(
      `[parse] ${adapter.name} failed (${err.message}); trying ${next.name}`
    );
    try {
      return await runAdapter(next, file, opts);
    } catch {
      throw err;
    }
  }
}

async function runAdapter(adapter, file, opts) {
  const demo = await adapter.parseDemo(file, opts);
  const problems = validateDemo(demo);
  if (problems.length) {
    throw new Error(`Parser "${adapter.name}" produced an invalid demo: ${problems.join('; ')}`);
  }
  return demo;
}

/** The next available adapter after `adapter` in preference order, if any. */
function fallbackAfter(adapter) {
  const all = Object.values(ADAPTERS);
  return (
    all.slice(all.indexOf(adapter) + 1).find((a) => a.isAvailable?.() ?? true) || null
  );
}
