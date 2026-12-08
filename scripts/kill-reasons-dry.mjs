#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Classify every kill in sampledemos/ and print what the death reasons look
// like: counts, shares, how much could not be judged, and a few example kills
// per reason with viewer links, so the rules can be checked by watching them.
//
// Reads the packages directly, like the duel trainer. Needs the zone networks
// on this machine for line of sight (scripts/fetch-zone-networks.mjs); a map
// without one still runs, with the sight-line reasons reported as unknown.
//
// Usage:
//   npm run reasons:dry
//   node scripts/kill-reasons-dry.mjs --demo dust2 --examples 8
//   node scripts/kill-reasons-dry.mjs --json <file>   (every kill's facts, for tuning)
//   node scripts/kill-reasons-dry.mjs --reason surprise --examples 20
// ---------------------------------------------------------------------------

import fs from 'node:fs/promises';

import { eachRound } from './lib/sampledemoPackages.mjs';
import { prepareMap } from './lib/duelCorpus.mjs';
import { measureKillFacts, orderedKills } from '../src/replays/shared/killFacts.js';
import {
  DEATH_REASONS,
  OVERLAY_DEATH_TRADED,
  OVERLAY_TRADED,
  classifyKill,
  killFactLines,
  packKillFacts,
  unpackKillFacts
} from '../src/replays/shared/killReasons.js';
import { viewerHref } from '../src/replays/shared/viewerLink.js';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const match = arg('--demo', '') || '';
const limit = Number(arg('--limit', 0)) || 0;
const perReason = Number(arg('--examples', 5)) || 0;
const onlyReason = arg('--reason', '') || '';
const jsonOut = arg('--json', '');
const origin = arg('--origin', 'http://localhost:3784');

const mapCache = new Map();
async function networkFor(map) {
  if (mapCache.has(map)) return mapCache.get(map);
  let net = null;
  try {
    net = await prepareMap(map, new Map());
  } catch (e) {
    console.warn(`  ${map}: no sight lines (${e.message})`);
  }
  mapCache.set(map, net);
  return net;
}

const n = DEATH_REASONS.length;
const primary = new Array(n).fill(0);
const any = new Array(n).fill(0);
const unknown = new Array(n).fill(0);
const examples = DEATH_REASONS.map(() => []);
const mech = new Map();
let total = 0;
let traded = 0;
let deathTraded = 0;
let noFacts = 0;
let geoKills = 0;
const dump = [];
const started = Date.now();
let rounds = 0;
let lastDemo = '';

for await (const { pkg, entry, meta, track } of eachRound({ match, limit })) {
  if (pkg.name !== lastDemo) {
    lastDemo = pkg.name;
    console.log(`  ${pkg.name}`);
  }
  rounds++;
  const network = await networkFor(pkg.map);
  const kills = orderedKills(meta);
  const facts = measureKillFacts({ meta, track, network, mapCode: pkg.map });
  const names = new Map((meta.players || []).map((p) => [p.id, p.name]));
  const rate = meta.tickRate || 64;

  kills.forEach((k, i) => {
    if (!facts[i]) {
      noFacts++;
      return;
    }
    // Through the stored form, so packing is tested on every kill.
    const f = unpackKillFacts(packKillFacts(facts[i]));
    const c = classifyKill(f);
    total++;
    if (f.geo) geoKills++;
    primary[c.primaryIndex]++;
    for (let b = 0; b < n; b++) {
      if (c.mask & (1 << b)) any[b]++;
      if (c.unknown & (1 << b)) unknown[b]++;
    }
    if (c.mech) mech.set(c.mech, (mech.get(c.mech) || 0) + 1);
    if (c.overlays & OVERLAY_TRADED) traded++;
    if (c.overlays & OVERLAY_DEATH_TRADED) deathTraded++;

    const elapsed = (k.tick - meta.freezeEndTick) / rate;
    const left = Math.max(0, 115 - elapsed);
    const clock = `${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, '0')}`;
    const ex = {
      demo: pkg.name,
      round: meta.round,
      clock,
      killer: names.get(k.attacker) || k.attacker || 'world',
      victim: names.get(k.victim) || k.victim,
      weapon: k.weapon,
      link: viewerHref({ file: entry.file, tick: Math.max(meta.freezeEndTick, k.tick - 4 * rate), focus: k.victim }, origin),
      reasons: DEATH_REASONS.filter((_, b) => c.mask & (1 << b)).map((r) => r.id),
      mech: c.mech,
      debuffs: `victim ${c.vDebuffs.join(' ') || '-'} / killer ${c.kDebuffs.join(' ') || '-'}`,
      lines: killFactLines(f)
    };
    examples[c.primaryIndex].push(ex);
    if (jsonOut) dump.push({ ...ex, lines: undefined, facts: f, primary: c.primary, mask: c.mask, unknown: c.unknown });
  });
}

const secs = ((Date.now() - started) / 1000).toFixed(1);
const pct = (x, of) => (of ? `${((x / of) * 100).toFixed(1)}%` : '-');

console.log('');
console.log(`${rounds} rounds, ${total} kills (${noFacts} unmeasured), ${pct(geoKills, total)} with sight lines, ${secs} s`);
console.log('');
console.log(`${'reason'.padEnd(26)}${'primary'.padStart(9)}${'share'.padStart(8)}${'any'.padStart(7)}${'unknown'.padStart(9)}`);
DEATH_REASONS.forEach((r, i) => {
  console.log(
    `${r.label.padEnd(26)}${String(primary[i]).padStart(9)}${pct(primary[i], total).padStart(8)}` +
      `${String(any[i]).padStart(7)}${String(unknown[i]).padStart(9)}`
  );
});
console.log('');
console.log(`Traded kills: ${traded} (${pct(traded, total)})   deaths traded: ${deathTraded} (${pct(deathTraded, total)})`);
console.log(`Mechanical kinds: ${[...mech].map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);

if (perReason > 0) {
  DEATH_REASONS.forEach((r, i) => {
    if (onlyReason && r.id !== onlyReason) return;
    const list = examples[i];
    if (!list.length) return;
    // Evenly spread through the corpus, not the first few of one demo.
    const step = list.length / Math.min(perReason, list.length);
    console.log('');
    console.log(`=== ${r.label} (${list.length})`);
    for (let j = 0; j < Math.min(perReason, list.length); j++) {
      const e = list[Math.floor(j * step)];
      console.log(`  ${e.demo} r${e.round} ${e.clock}  ${e.killer} > ${e.victim} (${e.weapon})${e.mech ? ` [${e.mech}]` : ''}`);
      console.log(`    also: ${e.reasons.filter((x) => x !== r.id).join(', ') || '-'}   debuffs: ${e.debuffs}`);
      for (const line of e.lines) console.log(`    ${line}`);
      console.log(`    ${e.link}`);
    }
  });
}

if (jsonOut) {
  await fs.writeFile(jsonOut, JSON.stringify(dump));
  console.log(`\nWrote ${dump.length} kills to ${jsonOut}`);
}
