// ---------------------------------------------------------------------------
// scripts/lib/duelBrainMine.mjs
// What real players do in a gunfight, read off one library round: the half of
// scripts/duel-brains.mjs that looks at ticks. Pure: it is handed the round's
// meta, its tick track (duelRounds tickTrack) and a sight test for the map, so
// it runs in a worker, a test, anywhere.
//
// Everything is built on EXPOSURES: one player (the shooter) has an enemy on
// screen (within FACE degrees of their view) and some part of the enemy is in
// sight (head, chest, hips, or only a shoulder), sampled every S ticks, a gap
// of under MERGE samples being the same exposure. Each gun shot is given to
// the exposure it was aimed at (the enemy nearest its crosshair, within
// ATTRIB_DEG, the exposure live or just ended), and a shot is a hit when the
// round's damage events have the shooter hurting that enemy on that tick.
//
// Per exposure: time from sight to the first shot, how far the crosshair was
// off then (in units at the target, from the head), how fast the shooter was
// moving, whether it hit. A short exposure followed by nothing is a GLIMPSE.
// An exposure made by the enemy moving while the shooter held still is a PEEK,
// and the peeker's path through it says how they peeked.
// ---------------------------------------------------------------------------

import { gunClass, bareGun } from '../../src/cs3d/duelRounds.js';

const DEG = 180 / Math.PI;

/** Ticks between sight samples (32 Hz on a 64 tick demo). */
export const S = 2;
/** Units: further apart than this is not a duel. */
export const MAX_DIST = 3500;
/** Degrees either side of the view an enemy can be and still be on screen (CS2: 53 at 16:9, a little slack). */
export const FACE = 62;
/** Samples: a gap this short in sight is the same exposure. */
export const MERGE = 4;
/** Ticks before an exposure starts a shot still belongs to it (a pre-fire). */
export const PRE = 6;
/** Ticks after an exposure ends a shot still belongs to it (shooting where they were). */
export const POST = 22;
/** Degrees: a shot further than this off every enemy was not aimed at one. */
export const ATTRIB_DEG = 20;
/** Units per second that counts as moving. */
export const MOVE = 60;
/** Seconds without sight before an exposure counts as a fresh contact. */
export const FRESH_GAP = 3;
/** Seconds: an exposure this short that ends with the enemy alive and out of sight is a glimpse. */
export const GLIMPSE_MAX = 0.4;
/** Seconds of no sight after a glimpse before it counts as one. */
export const GLIMPSE_QUIET = 0.3;
/** Seconds after a glimpse the next exposure of the pair is its follow-up. */
export const FOLLOW_GAP = 4;
/** Seconds between two peeks by the same player on the same holder that keep them one sequence. */
export const PEEK_SEQ_GAP = 3;

/** Smoke: a sphere about this far up from where it landed, and this wide. */
const SMOKE_UP = 56;
const SMOKE_R = 128;
const SMOKE_LIFE_TICKS = (rate) => 18 * rate;

const MAX_SPEED = { ak47: 215, m4a1: 225, m4a1_silencer: 225, famas: 220, galilar: 215, aug: 220, sg556: 210, awp: 200 };
const CYCLE = { ak47: 0.1, m4a1: 0.09, m4a1_silencer: 0.1, famas: 0.09, galilar: 0.09, aug: 0.1, sg556: 0.11, awp: 1.455 };

/** 1 rifle, 2 AWP, 0 anything else (the guns a duel is fought with). */
export function classCode(weapon) {
  const c = gunClass(weapon);
  return c === 'rifle' ? 1 : c === 'awp' ? 2 : 0;
}

function wrap(a) {
  let x = ((((a + 180) % 360) + 360) % 360) - 180;
  if (x === -180) x = 180;
  return x;
}

function segPointDist(a, b, c) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const len2 = dx * dx + dy * dy + dz * dz;
  let t = len2 > 0 ? ((c.x - a.x) * dx + (c.y - a.y) * dy + (c.z - a.z) * dz) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(c.x - (a.x + dx * t), c.y - (a.y + dy * t), c.z - (a.z + dz * t));
}

function popParts(m) {
  return (m & 1 ? 1 : 0) + (m & 2 ? 1 : 0) + (m & 4 ? 1 : 0);
}

/**
 * @param {object} o
 * @param {object} o.meta   library round meta
 * @param {object} o.track  duelRounds tickTrack over stride-1 ticks
 * @param {(a: {x,y,z}, b: {x,y,z}) => boolean} o.sight  true when nothing solid is between
 * @param {(w: string) => number} [o.maxSpeedOf]
 * @param {(w: string) => number} [o.cycleOf]
 * @returns {{ exposures: object[], peeks: object[], bursts: object[], counts: object }}
 */
export function analyzeRound({ meta, track, sight, maxSpeedOf = null, cycleOf = null }) {
  const rate = track.rate || 64;
  const maxSpeed = (w) => maxSpeedOf?.(bareGun(w)) || MAX_SPEED[bareGun(w)] || 220;
  const cycle = (w) => cycleOf?.(bareGun(w)) || CYCLE[bareGun(w)] || 0.1;
  const players = (meta.players || []).filter((p) => p.slot != null && (p.team === 1 || p.team === 2));
  const NP = players.length;
  const from = Math.max(track.first + 4, meta.freezeEndTick ?? track.first);
  const to = Math.min(track.last - 4, meta.endTick ?? track.last);
  const out = { exposures: [], peeks: [], bursts: [], counts: { samples: 0, rays: 0, shots: 0, attributed: 0 } };
  if (NP < 2 || to - from < rate * 3) return out;
  const n = Math.floor((to - from) / S) + 1;

  // ---- who stood where, every sample ------------------------------------------
  const recs = players.map((p) => {
    const a = new Array(n);
    for (let k = 0; k < n; k++) a[k] = track.at(from + k * S, p.id);
    return a;
  });
  const ix = new Map(players.map((p, i) => [p.id, i]));
  const at = (i, t) => track.at(t, players[i].id);
  const velAt = (i, t) => {
    const a = at(i, t - 2);
    const b = at(i, t + 2);
    if (!a || !b) return { x: 0, y: 0 };
    const k = rate / 4;
    return { x: (b.x - a.x) * k, y: (b.y - a.y) * k };
  };
  const speedAt = (i, t) => {
    const v = velAt(i, t);
    return Math.hypot(v.x, v.y);
  };

  // ---- sight, smoke and all ---------------------------------------------------
  const smokes = (meta.events?.grenades || [])
    .filter((g) => g.type === 'smokegrenade' && g.at && g.detonateTick != null)
    .map((g) => ({ c: { x: g.at.x, y: g.at.y, z: g.at.z + SMOKE_UP }, from: g.detonateTick, to: g.detonateTick + SMOKE_LIFE_TICKS(rate) }));
  const see = (a, b, t) => {
    for (const s of smokes) if (t >= s.from && t < s.to && segPointDist(a, b, s.c) < SMOKE_R) return false;
    out.counts.rays++;
    return sight(a, b);
  };
  const eyeOf = (r) => ({ x: r.x, y: r.y, z: r.eyeZ });
  /** The parts of `r` an eye at `e` sees: head 1, chest 2, hips 4; 8 when only a shoulder shows. */
  const partsSeen = (e, r, t) => {
    let m = 0;
    if (see(e, { x: r.x, y: r.y, z: r.z + (r.eyeZ - r.z) * 0.78 }, t)) m |= 2;
    if (see(e, { x: r.x, y: r.y, z: r.eyeZ + 2 }, t)) m |= 1;
    if (see(e, { x: r.x, y: r.y, z: r.z + (r.eyeZ - r.z) * 0.5 }, t)) m |= 4;
    if (!m) {
      const dx = r.x - e.x;
      const dy = r.y - e.y;
      const L = Math.hypot(dx, dy) || 1;
      const px = (-dy / L) * 14;
      const py = (dx / L) * 14;
      const z = r.z + (r.eyeZ - r.z) * 0.82;
      if (see(e, { x: r.x + px, y: r.y + py, z }, t) || see(e, { x: r.x - px, y: r.y - py, z }, t)) m |= 8;
    }
    return m;
  };
  const facing = (a, b) => {
    const yaw = Math.atan2(b.y - a.y, b.x - a.x) * DEG;
    return Math.abs(wrap(yaw - a.yaw)) <= FACE;
  };
  /** What i sees of j at tick t, read fresh (for the one-tick refinements). */
  const seesAt = (i, j, t) => {
    const a = at(i, t);
    const b = at(j, t);
    if (!a?.alive || !b?.alive) return 0;
    if (!facing(a, b)) return 0;
    return partsSeen(eyeOf(a), b, t);
  };

  const vis = new Map();
  const key = (i, j) => i * NP + j;
  for (let i = 0; i < NP; i++) {
    for (let j = 0; j < NP; j++) if (players[i].team !== players[j].team) vis.set(key(i, j), new Uint8Array(n));
  }
  for (let k = 0; k < n; k++) {
    const t = from + k * S;
    out.counts.samples++;
    for (let i = 0; i < NP; i++) {
      const a = recs[i][k];
      if (!a?.alive) continue;
      for (let j = i + 1; j < NP; j++) {
        if (players[i].team === players[j].team) continue;
        const b = recs[j][k];
        if (!b?.alive) continue;
        if (Math.hypot(a.x - b.x, a.y - b.y) > MAX_DIST) continue;
        const fi = facing(a, b);
        const fj = facing(b, a);
        if (fi) vis.get(key(i, j))[k] = partsSeen(eyeOf(a), b, t);
        if (fj) vis.get(key(j, i))[k] = partsSeen(eyeOf(b), a, t);
      }
    }
  }

  // ---- exposures ------------------------------------------------------------------
  const deathTick = new Map();
  for (const kl of meta.events?.kills || []) if (kl.victim && !deathTick.has(kl.victim)) deathTick.set(kl.victim, kl.tick);
  const aliveAt = (i, t) => {
    const d = deathTick.get(players[i].id);
    return d == null || t < d;
  };
  /** exps[key] = exposures of i seeing j, in order. */
  const exps = new Map();
  for (const [kk, v] of vis) {
    const i = Math.floor(kk / NP);
    const j = kk % NP;
    const list = [];
    let k = 0;
    while (k < n) {
      if (!v[k]) {
        k++;
        continue;
      }
      let end = k;
      let parts = 0;
      let partsMax = 0;
      let k2 = k;
      while (k2 < n) {
        if (v[k2]) {
          end = k2;
          parts |= v[k2];
          partsMax = Math.max(partsMax, popParts(v[k2]));
          k2++;
          continue;
        }
        let g = k2;
        while (g < n && !v[g] && g - end <= MERGE) g++;
        if (g < n && v[g] && g - end <= MERGE) {
          k2 = g;
          continue;
        }
        break;
      }
      let onset = from + k * S;
      if (k > 0 && seesAt(i, j, onset - 1)) onset -= 1;
      let last = from + end * S;
      if (end < n - 1 && seesAt(i, j, last + 1)) last += 1;
      list.push({ i, j, onset, last, parts, partsMax, shots: [] });
      k = end + 1;
    }
    exps.set(kk, list);
  }

  // ---- shots, given to what they were aimed at -----------------------------------------------
  const dmg = new Map();
  for (const d of meta.events?.damage || []) {
    if (!gunClass(d.weapon)) continue;
    const kd = `${d.attacker}|${d.tick}`;
    if (!dmg.has(kd)) dmg.set(kd, []);
    dmg.get(kd).push(d);
  }
  const hitOf = (shooter, victim, tick) => {
    for (const tk of [tick, tick + 1]) {
      for (const d of dmg.get(`${shooter}|${tk}`) || []) if (d.victim === victim) return d;
    }
    return null;
  };
  const shotsBy = new Map();
  for (const s of meta.events?.shots || []) {
    if (s.tick < from || s.tick > to) continue;
    const c = classCode(s.weapon);
    if (!c) continue;
    const i = ix.get(s.player);
    if (i == null) continue;
    out.counts.shots++;
    if (!shotsBy.has(i)) shotsBy.set(i, []);
    shotsBy.get(i).push(s);
  }
  for (const [i, list] of shotsBy) {
    list.sort((a, b) => a.tick - b.tick);
    for (const s of list) {
      const me = at(i, s.tick);
      if (!me) continue;
      const eye = { x: s.x, y: s.y, z: me.eyeZ - me.z + s.z };
      let best = null;
      let bestOff = ATTRIB_DEG;
      for (let j = 0; j < NP; j++) {
        if (players[j].team === players[i].team) continue;
        const list2 = exps.get(key(i, j));
        if (!list2?.length) continue;
        const e = list2.find((x) => s.tick >= x.onset - PRE && s.tick <= x.last + POST);
        if (!e) continue;
        const them = at(j, s.tick);
        if (!them?.alive) continue;
        const dx = them.x - eye.x;
        const dy = them.y - eye.y;
        const dz = them.eyeZ - 8 - eye.z;
        const yaw = Math.atan2(dy, dx) * DEG;
        const pitch = -Math.atan2(dz, Math.hypot(dx, dy)) * DEG;
        const off = Math.hypot(wrap(s.yaw - yaw), s.pitch - pitch);
        if (off < bestOff) {
          bestOff = off;
          best = { e, j, them };
        }
      }
      if (!best) continue;
      out.counts.attributed++;
      const { e, j, them } = best;
      const head = { x: them.x, y: them.y, z: them.eyeZ + 2 };
      const dx = head.x - eye.x;
      const dy = head.y - eye.y;
      const flat = Math.hypot(dx, dy) || 1;
      const yawH = Math.atan2(dy, dx) * DEG;
      const pitchH = -Math.atan2(head.z - eye.z, flat) * DEG;
      const dyaw = wrap(s.yaw - yawH);
      const vj = velAt(j, s.tick);
      // Their sideways speed across the line, positive to the shooter's left.
      const lat = -vj.x * Math.sin(yawH / DEG) + vj.y * Math.cos(yawH / DEG);
      const hit = hitOf(s.player, players[j].id, s.tick);
      e.shots.push({
        tick: s.tick,
        weapon: bareGun(s.weapon),
        cls: classCode(s.weapon),
        dist: Math.hypot(flat, head.z - eye.z),
        // Units at the target: sideways (left +) and up from the head.
        ex: flat * Math.tan(dyaw / DEG),
        ez: flat * Math.tan((pitchH - s.pitch) / DEG),
        lat,
        hit: !!hit,
        head: hit?.hitgroup === 'head',
        speed: speedAt(i, s.tick) / maxSpeed(s.weapon),
        duck: (me.duckAmount || 0) > 0.5,
        seen: s.tick <= e.last + 1
      });
    }
  }

  // ---- per exposure ------------------------------------------------------------------
  const lastShotAt = new Map();
  const ordered = [];
  for (const list of exps.values()) for (const e of list) ordered.push(e);
  ordered.sort((a, b) => a.onset - b.onset);
  const prevOf = new Map();
  for (const e of ordered) {
    const kk = key(e.i, e.j);
    const prev = prevOf.get(kk) || null;
    prevOf.set(kk, e);
    const { i, j } = e;
    const a = at(i, e.onset);
    const b = at(j, e.onset);
    if (!a?.alive || !b?.alive) continue;
    const cls = classCode(a.weaponName);
    const enemyCls = classCode(b.weaponName);
    const dist = Math.hypot(b.x - a.x, b.y - a.y, b.eyeZ - a.eyeZ);
    const dyaw = wrap(Math.atan2(b.y - a.y, b.x - a.x) * DEG - a.yaw);
    const dp = -Math.atan2(b.eyeZ - 8 - a.eyeZ, Math.hypot(b.x - a.x, b.y - a.y)) * DEG - a.pitch;
    const angle = Math.hypot(dyaw, dp);
    const spdA = speedAt(i, e.onset);
    const spdB = speedAt(j, e.onset);
    const role = spdA > MOVE && spdB > MOVE ? 'both' : spdA > MOVE ? 'peeker' : spdB > MOVE ? 'holder' : 'none';
    const gapPrev = prev ? (e.onset - prev.last) / rate : Infinity;
    const lastShot = lastShotAt.get(kk) ?? -Infinity;
    const cont = e.onset - lastShot < rate;
    const shots = e.shots;
    if (shots.length) lastShotAt.set(kk, shots[shots.length - 1].tick);
    const dur = (e.last - e.onset + 1) / rate;
    const enemyDies = !aliveAt(j, e.last + POST);
    const first = shots[0] || null;
    const rec = {
      who: players[i].name || players[i].id,
      cls,
      enemyCls,
      dist,
      angle,
      spdA: spdA / maxSpeed(a.weaponName),
      spdB,
      role,
      dur,
      parts: e.parts,
      partsMax: e.partsMax,
      gapPrev,
      cont,
      blind: (a.flash || 0) > 0,
      enemyDies,
      nShots: shots.length,
      nHits: shots.filter((x) => x.hit).length,
      t1: first ? (first.tick - e.onset) / rate : null,
      afterEnd: first ? first.tick > e.last : false,
      first: first
        ? { ex: first.ex, ez: first.ez, lat: first.lat, hit: first.hit, head: first.head, speed: first.speed, duck: first.duck, dist: first.dist, seen: first.seen }
        : null,
      second: shots[1] && shots[1].tick - shots[0].tick < rate * 0.5 ? { hit: shots[1].hit, ex: shots[1].ex, ez: shots[1].ez } : null,
      glimpse: false,
      follow: null
    };
    // A glimpse: short, they lived, and nothing more of them for a while.
    const nextE = (exps.get(kk) || []).find((x) => x.onset > e.last);
    const quiet = !nextE || (nextE.onset - e.last) / rate >= GLIMPSE_QUIET;
    rec.glimpse = dur <= GLIMPSE_MAX && !enemyDies && quiet;
    e.rec = rec;
    // The exposure after a glimpse of the same enemy.
    if (prev?.rec?.glimpse && gapPrev <= FOLLOW_GAP) {
      rec.follow = { fired: prev.rec.nShots > 0, hit: prev.rec.nHits > 0, gap: gapPrev };
    }
    if (cls) out.exposures.push(rec);

    // ---- bursts -------------------------------------------------------------------------
    if (cls === 1 && shots.length) {
      let b0 = 0;
      let prevEnd = null;
      const exId = `${from}:${out.exposures.length}`;
      const vv = vis.get(kk);
      for (let k = 1; k <= shots.length; k++) {
        const gapT = k < shots.length ? shots[k].tick - shots[k - 1].tick : Infinity;
        if (gapT <= cycle(shots[k - 1].weapon) * rate * 1.6) continue;
        const run = shots.slice(b0, k);
        const s0 = run[0];
        // The gap before this burst: how hard it strafed across the line to
        // the enemy (the ADAD between taps), and which way.
        let latPeak = null;
        let latSign = 0;
        if (prevEnd != null && s0.tick - prevEnd <= rate * 1.5) {
          latPeak = 0;
          const ms = maxSpeed(a.weaponName);
          for (let t = prevEnd + 1; t < s0.tick; t += 2) {
            const me = at(i, t);
            const them = at(j, t);
            if (!me || !them) continue;
            const dx = them.x - me.x;
            const dy = them.y - me.y;
            const L = Math.hypot(dx, dy) || 1;
            const v = velAt(i, t);
            const lat = (-dy * v.x + dx * v.y) / L / ms;
            if (Math.abs(lat) > latPeak) {
              latPeak = Math.abs(lat);
              latSign = Math.sign(lat);
            }
          }
          latPeak = Math.round(latPeak * 1000) / 1000;
        }
        // Only the head of them in sight at the burst: a headshot fight.
        const kv = Math.max(0, Math.min(n - 1, Math.round((s0.tick - from) / S)));
        const seenNow = vv ? vv[kv] : 0;
        out.bursts.push({
          who: rec.who,
          dist: s0.dist,
          len: run.length,
          duck: s0.duck,
          speed: s0.speed,
          gapBefore: prevEnd == null ? null : (s0.tick - prevEnd) / rate,
          index: out.bursts.length,
          hits: run.map((x) => (x.hit ? (x.head ? 2 : 1) : 0)),
          ex: exId,
          latPeak,
          latSign,
          headOnly: (seenNow & 7) === 1
        });
        prevEnd = run[run.length - 1].tick;
        b0 = k;
      }
    }

    // ---- the peek, when the enemy made it ----------------------------------------------
    if (role !== 'holder' || !cls || !enemyCls) continue;
    const v0 = velAt(j, e.onset);
    const vl = Math.hypot(v0.x, v0.y) || 1;
    const ux = v0.x / vl;
    const uy = v0.y / vl;
    let past = 0;
    let back = 0;
    let peakAt = e.onset;
    const until = e.onset + Math.round(1.2 * rate);
    const dieTick = deathTick.get(players[j].id) ?? Infinity;
    for (let t = e.onset; t <= Math.min(until, to, dieTick - 1); t += S) {
      const r = at(j, t);
      if (!r?.alive) break;
      const p = (r.x - b.x) * ux + (r.y - b.y) * uy;
      if (p > past) {
        past = p;
        peakAt = t;
      }
      back = Math.max(back, past - p);
    }
    const peekerDied = dieTick <= e.last + POST;
    const returned = !peekerDied && dur <= 1 && back >= 12 && !enemyDies;
    // Did the peeker shoot at the holder while out?
    let peekerFired = false;
    for (const x of exps.get(key(j, i)) || []) {
      if (x.last < e.onset - PRE || x.onset > e.last + POST) continue;
      if (x.shots.some((s) => s.tick >= e.onset - PRE && s.tick <= e.last + 13)) peekerFired = true;
    }
    const peekSpeed = spdB / maxSpeed(b.weaponName);
    let style;
    if (returned) style = peekerFired ? 'jiggle' : 'shoulder';
    else if (peekerDied && dieTick - e.onset < 0.35 * rate) style = peekSpeed >= 0.75 ? 'wide' : 'tight';
    else style = past >= 48 && peekSpeed >= 0.5 ? 'wide' : 'tight';
    out.peeks.push({
      who: players[j].name || players[j].id,
      holder: i,
      peeker: j,
      cls: enemyCls,
      holderCls: cls,
      onset: e.onset,
      last: e.last,
      dist,
      dur,
      past,
      speed: peekSpeed,
      peakAt: (peakAt - e.onset) / rate,
      returned,
      fired: peekerFired,
      style
    });
  }

  // ---- peek sequences: what came before the peek that stayed -----------------------------------
  const byPair = new Map();
  for (const p of out.peeks) {
    const kk = `${p.holder}|${p.peeker}`;
    if (!byPair.has(kk)) byPair.set(kk, []);
    byPair.get(kk).push(p);
  }
  out.sequences = [];
  for (const list of byPair.values()) {
    list.sort((a, b) => a.onset - b.onset);
    let seq = null;
    let lastEnd = -Infinity;
    const flush = () => {
      if (seq) out.sequences.push(seq);
      seq = null;
    };
    for (const p of list) {
      if (!seq || (p.onset - lastEnd) / rate > PEEK_SEQ_GAP || seq.final) {
        flush();
        seq = { who: p.who, cls: p.cls, holderCls: p.holderCls, pre: [], final: null, past: null, speed: null };
      }
      lastEnd = p.last;
      if (p.returned) seq.pre.push(p.style);
      else {
        seq.final = p.style;
        seq.past = p.past;
        seq.speed = p.speed;
      }
    }
    flush();
  }
  for (const p of out.peeks) {
    delete p.holder;
    delete p.peeker;
  }
  return out;
}
