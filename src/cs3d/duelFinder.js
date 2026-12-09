// ---------------------------------------------------------------------------
// src/cs3d/duelFinder.js
// Duels V2: the queue of clean duels for one map, out of the round library.
//
// Full buy against full buy rounds on this map, in a shuffled order; each
// round's meta is read for kill groups of the size asked for (duelRounds.js
// killGroups: equal guns, no utility, nobody else involved), and only a round
// that has one has its ticks fetched, to set the duel up against them
// (duelSetup: where everyone stood a beat before first sight, the smokes that
// were up, the bots' routes). A couple are kept ready so the next duel starts
// the moment the last one ends.
//
// No three.js here: the sight test and the library calls come in from the
// caller, so this runs under node.
// ---------------------------------------------------------------------------

import { readHeader } from '../replays/shared/tickFormat.js';
import { duelSetup, killGroups, tickTrack } from './duelRounds.js';

/** Duels kept ready ahead of the one being played. */
export const QUEUE_AHEAD = 2;
/** Round metas fetched at once while searching. */
export const META_BATCH = 4;
/** Tick stride for the setup: 32 Hz is plenty to place people and replay a route. */
export const TICKS_STRIDE = 2;
/** Rounds whose ticks are kept, for the next kill group in the same round. */
const TICK_CACHE = 4;
/** The library's economy bucket for a full buy (findRounds econA / econB). */
export const FULL_BUY = 4;

function shuffle(list, rand) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export class DuelFinder {
  /**
   * @param {object} o
   * @param {string} o.mapCode  the library's map code ('DD2', 'MIR', ...)
   * @param {{ findRounds: Function, fetchRoundMeta: Function, fetchRoundTicks: Function }} o.api
   * @param {(a: {x,y,z}, b: {x,y,z}) => boolean} [o.sight]  nothing solid between two eyes
   * @param {() => number} [o.rand]
   */
  constructor({ mapCode, api, sight = null, rand = Math.random }) {
    this.mapCode = mapCode;
    this.api = api;
    this.sight = sight;
    this.rand = rand;
    this.size = 1;
    /** Why the last search came back empty: 'none' (searched it all) or 'error'. */
    this.reason = '';
    this._files = null;
    this._metas = new Map();
    this._ticks = new Map();
    /** Per size: where in the shuffled list the search is, and rounds with groups left. */
    this._cursor = { 1: 0, 2: 0, 3: 0 };
    this._pending = { 1: [], 2: [], 3: [] };
    this._used = new Set();
    this._queue = [];
    this._filling = null;
    this._gen = 0;
    this._done = false;
  }

  /** 1, 2 or 3 bots. A change drops what was queued for the old size. */
  setSize(n) {
    const size = n === 2 || n === 3 ? n : 1;
    if (size === this.size) return;
    this.size = size;
    this._gen++;
    this._queue = [];
    this._filling = null;
    this._done = false;
    this.reason = '';
  }

  /** Start (again) after an error or an empty answer: the list is read afresh after an error. */
  retry() {
    if (!this._done) return;
    if (this.reason === 'error') this._files = null;
    if (this.reason === 'none') {
      // Played them all: go round again.
      const size = this.size;
      this._cursor[size] = 0;
      this._pending[size] = [];
      for (const k of [...this._used]) if (k.startsWith(`${size}:`)) this._used.delete(k);
    }
    this._gen++;
    this._queue = [];
    this._filling = null;
    this._done = false;
    this.reason = '';
  }

  /** The next duel, or null when the library has none left for this size. */
  async next() {
    if (!this._queue.length) await this._fill();
    const setup = this._queue.shift() || null;
    // Top up behind it while this one is played.
    void this._fill();
    return setup;
  }

  /** The guns in the duels already found and waiting. */
  upcomingWeapons() {
    const out = new Set();
    for (const s of this._queue) {
      if (s?.you?.weapon) out.add(s.you.weapon);
      for (const b of s?.bots || []) if (b?.weapon) out.add(b.weapon);
    }
    return [...out];
  }

  _fill() {
    if (this._filling) return this._filling;
    const gen = this._gen;
    const run = (async () => {
      while (gen === this._gen && this._queue.length < QUEUE_AHEAD && !this._done) {
        let found = null;
        try {
          found = await this._search(gen);
        } catch (err) {
          console.warn('duels: search failed', err);
          this.reason = 'error';
          this._done = true;
          break;
        }
        if (gen !== this._gen) break;
        if (!found) {
          this.reason = this.reason || 'none';
          this._done = true;
          break;
        }
        this._queue.push(found);
      }
    })();
    const p = run.finally(() => {
      if (this._filling === p) this._filling = null;
    });
    this._filling = p;
    return p;
  }

  async _roundFiles() {
    if (this._files) return this._files;
    const res = await this.api.findRounds({ maps: [this.mapCode], econA: FULL_BUY, econB: FULL_BUY }, 2000);
    const files = (res?.rounds || []).map((r) => r.file).filter(Boolean);
    this._files = shuffle([...new Set(files)], this.rand);
    return this._files;
  }

  _meta(file) {
    if (!this._metas.has(file)) {
      this._metas.set(
        file,
        Promise.resolve()
          .then(() => this.api.fetchRoundMeta(file))
          .catch(() => null)
      );
    }
    return this._metas.get(file);
  }

  async _track(file, meta) {
    if (this._ticks.has(file)) {
      const t = this._ticks.get(file);
      // Most recently used last.
      this._ticks.delete(file);
      this._ticks.set(file, t);
      return t;
    }
    let track = null;
    try {
      const buf = await this.api.fetchRoundTicks(file, TICKS_STRIDE);
      const view = new DataView(buf);
      track = tickTrack(meta, { header: readHeader(view), view });
    } catch {
      track = null;
    }
    this._ticks.set(file, track);
    while (this._ticks.size > TICK_CACHE) this._ticks.delete(this._ticks.keys().next().value);
    return track;
  }

  /** The next clean duel of the current size, or null when the list is used up. */
  async _search(gen) {
    const size = this.size;
    const files = await this._roundFiles();
    const pending = this._pending[size];
    for (;;) {
      if (gen !== this._gen) return null;
      if (!pending.length) {
        if (this._cursor[size] >= files.length) return null;
        const batch = files.slice(this._cursor[size], this._cursor[size] + META_BATCH);
        this._cursor[size] += batch.length;
        const metas = await Promise.all(batch.map((f) => this._meta(f)));
        for (let i = 0; i < batch.length; i++) {
          const meta = metas[i];
          if (!meta || (meta.map && meta.map !== this.mapCode)) continue;
          const groups = killGroups(meta, size);
          if (groups.length) pending.push({ file: batch[i], meta, groups: shuffle(groups, this.rand) });
        }
        continue;
      }
      const round = pending[0];
      const group = round.groups.shift();
      if (!round.groups.length) pending.shift();
      if (!group) continue;
      const key = `${size}:${round.file}:${group.killer}:${group.first}`;
      if (this._used.has(key)) continue;
      this._used.add(key);
      const track = await this._track(round.file, round.meta);
      if (!track) continue;
      const swap = size === 1 && this.rand() < 0.5;
      const setup = duelSetup(group, { meta: round.meta, track, sight: this.sight, swap, file: round.file });
      if (setup) return setup;
    }
  }
}
