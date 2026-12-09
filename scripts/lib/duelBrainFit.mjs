// ---------------------------------------------------------------------------
// scripts/lib/duelBrainFit.mjs
// The raw duel records (scripts/lib/duelBrainMine.mjs, over the library) into
// the tables the Duels V2 bots sample from (src/cs3d/duelBrain.js reads them;
// the shapes are documented there). Pure.
//
// A distribution is kept as its quantiles at QP (every 5%), which is all a
// bot needs to draw from it (inverse CDF, in between points). The crosshair
// at the first shot is kept as real samples, because its two axes go
// together (a flick that stops short stops short on the way it was going).
// ---------------------------------------------------------------------------

/** Quantile points every table uses. */
export const QP = Array.from({ length: 21 }, (_, i) => i / 20);

const r3 = (v) => Math.round(v * 1000) / 1000;
const r1 = (v) => Math.round(v * 10) / 10;

export function quantiles(values, digits = 3) {
  const a = values.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return null;
  const f = 10 ** digits;
  return QP.map((p) => {
    const x = p * (a.length - 1);
    const i = Math.floor(x);
    const v = i + 1 < a.length ? a[i] + (a[i + 1] - a[i]) * (x - i) : a[i];
    return Math.round(v * f) / f;
  });
}

const median = (values) => quantiles(values)?.[10] ?? null;
const share = (list, pred) => (list.length ? list.filter(pred).length / list.length : null);

function bandOf(v, edges) {
  let i = 0;
  while (i < edges.length && v >= edges[i]) i++;
  return i;
}

/** A small seeded generator, so a refit picks the same samples. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(list, n, rand) {
  if (list.length <= n) return list.slice();
  const a = list.slice();
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rand() * (a.length - i));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, n);
}

/** Bands the tables are cut by. */
export const ANGLE_BANDS = [3, 8, 20, 45];
/** Seconds between a glimpse and the next look that count as soon after it. */
const FOLLOW_SOON = 0.5;

/**
 * Whether a first bullet's crosshair, (lead, up) units from the head, is on a
 * standing body: the head, the chest and stomach, the legs.
 */
function onBody([lead, up]) {
  const x = Math.abs(lead);
  if (up <= 5 && up >= -8) return x <= 5;
  if (up < -8 && up >= -40) return x <= 10;
  if (up < -40 && up >= -64) return x <= 7;
  return false;
}

/** The scale on these crosshairs that leaves `ratio` of their hits on a body (1 when it is not a loss). */
function scaleForHits(samples, ratio) {
  if (!samples.length || !(ratio > 0) || ratio >= 1) return 1;
  const hits = (k) => samples.reduce((n, [a, b]) => n + (onBody([a * k, b * k]) ? 1 : 0), 0);
  const want = hits(1) * ratio;
  let lo = 1;
  let hi = 4;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (hits(mid) > want) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
/** A first bullet quicker than this from sight is a snap: wider than the rest. */
export const QUICK = 0.22;
export const GLIMPSE_BANDS = [0.1, 0.2, 0.3];
export const DIST_BANDS = [500, 1000, 1600];
/** Most seconds from sight to the first shot that is still a reaction (duelRounds REACT_MAX). */
const REACT_MAX = 1.2;
/** Fewer seconds than this from sight to the first shot is no reaction to the sight: a pre-fire, or already shooting. */
const REACT_MIN = 0.1;
/** Seconds out of sight before a look counts as a fresh contact. */
const FRESH_GAP = 1.5;
/** Units from the head to the chest (the AWP's aim point). */
const CHEST_DOWN = 14;
/** Share of run speed under which a rifle's first bullet is as good as standing (duelBot ACCURATE_SHARE). */
const ACCURATE = 0.34;
/** Samples kept per first-shot crosshair cell. */
const AIM_SAMPLES = 160;
/** What a player needs before they get a profile of their own: answered contacts, or peeks. */
const PROFILE_MIN = 12;
const PROFILE_MIN_PEEKS = 25;
/** Pseudo-counts pulling each of a profile's traits toward everyone (how much a player's own numbers must say). */
const SHRINK = 12;
const SHRINK_STYLE = 20;

/**
 * Seconds of the target's sideways motion to fold out of the crosshair error:
 * a demo shows the target where the server had it, the shooter saw it a ping
 * and an interpolation earlier. The lag that puts the hits closest to the
 * middle of the head is the one used.
 */
function fitLag(firsts) {
  const moving = firsts.filter((f) => f.hit && Math.abs(f.lat) > 100 && f.dist < 2000);
  if (moving.length < 50) return 0;
  let best = 0;
  let bestErr = Infinity;
  for (let ms = 0; ms <= 160; ms += 4) {
    const dt = ms / 1000;
    const m = median(moving.map((f) => Math.abs(f.ex + f.lat * dt)));
    if (m < bestErr) {
      bestErr = m;
      best = dt;
    }
  }
  return best;
}

/** A first shot's crosshair, from the head, sideways as lead (+) or trail (-) of the target's motion. */
function aimSample(f, lag, down = 0) {
  const ex = f.ex + f.lat * lag;
  const moving = Math.abs(f.lat) > 40;
  return [r1(moving ? ex * Math.sign(f.lat) : ex), r1(f.ez + down)];
}

/** Share of run speed across the line to the enemy that counts as a strafe between bursts. */
const STRAFE_MIN = 0.4;
/** Bullets: a burst this short is a tap. */
const TAP_MAX = 2;

/**
 * The ADAD: between two taps at the same enemy, a strafe across the line to
 * them, and the next one the other way. From the bursts' gaps (the miner's
 * latPeak / latSign): how often a gap between taps has a strafe in it, by
 * range and when only the head is in sight; how often the next strafe goes
 * the other way; how hard, and how long the gap. A FIGHT played that way is
 * an exposure with at least two gaps between taps, two thirds of them
 * strafed: the bot picks the mode per fight at that rate.
 *
 * Null when the raw records are older than the strafe fields.
 */
export function fitAdad(list) {
  if (!list.some((x) => x.latPeak != null)) return null;
  const strafed = (x) => x.latPeak >= STRAFE_MIN;
  // Gaps between two taps, the burst before it being in the same exposure.
  const tapGaps = [];
  const turns = [];
  const fights = new Map();
  for (let k = 1; k < list.length; k++) {
    const x = list[k];
    const p = list[k - 1];
    if (x.latPeak == null || x.ex == null || p.ex !== x.ex || p.who !== x.who) continue;
    if (x.len > TAP_MAX || p.len > TAP_MAX) continue;
    tapGaps.push(x);
    if (!fights.has(x.ex)) fights.set(x.ex, { dist: p.dist, head: false, gaps: [] });
    const f = fights.get(x.ex);
    f.gaps.push(x);
    if (x.headOnly || p.headOnly) f.head = true;
    // The strafe before this one, in the same run of taps.
    const q = k >= 2 ? list[k - 1] : null;
    if (strafed(x) && q?.latPeak != null && q.ex === x.ex && strafed(q) && x.latSign && q.latSign) turns.push(x.latSign !== q.latSign);
  }
  const bandShare = (rows, pred) =>
    Array.from({ length: DIST_BANDS.length + 1 }, (_, b) => {
      const inBand = rows.filter((x) => bandOf(x.dist, DIST_BANDS) === b);
      return { s: share(inBand, pred), n: inBand.length };
    });
  const gapRows = bandShare(tapGaps, strafed);
  const fightList = [...fights.values()].filter((f) => f.gaps.length >= 2);
  const isAdad = (f) => f.gaps.filter(strafed).length >= (f.gaps.length * 2) / 3;
  // A band with few fights in it (up close people spray, not tap) takes its
  // neighbour's in with it.
  const fightRows = bandShare(fightList, isAdad).map((r, b, rows) => {
    if (r.n >= 40) return r;
    const nb = b < rows.length - 1 ? b + 1 : b - 1;
    const both = fightList.filter((f) => {
      const fb = bandOf(f.dist, DIST_BANDS);
      return fb === b || fb === nb;
    });
    return { s: share(both, isAdad), n: r.n };
  });
  const headF = fightList.filter((f) => f.head);
  const bodyF = fightList.filter((f) => !f.head);
  const byWho = new Map();
  for (const x of tapGaps) {
    if (!byWho.has(x.who)) byWho.set(x.who, []);
    byWho.get(x.who).push(strafed(x) ? 1 : 0);
  }
  const strafes = tapGaps.filter(strafed);
  return {
    dists: DIST_BANDS,
    /** Share of gaps between taps with a strafe in them, by range band; and how many gaps. */
    gap: gapRows.map((r) => r3(r.s ?? 0)),
    gapN: gapRows.map((r) => r.n),
    /** Share of fights (2+ gaps between taps) fought ADAD, by range band; and how many fights. */
    fight: fightRows.map((r) => r3(r.s ?? 0)),
    fightN: fightRows.map((r) => r.n),
    /** The same with only the head in sight, and with more of the body. */
    head: r3(share(headF, isAdad) ?? 0),
    body: r3(share(bodyF, isAdad) ?? 0),
    headN: headF.length,
    /** Of two strafes in a row, the share that go the other way. */
    reverse: r3(share(turns, (v) => v) ?? 0.75),
    /** Peak speed across the line, share of run speed, and the gap, s, of a strafed gap between taps. */
    peak: quantiles(strafes.map((x) => x.latPeak)),
    time: quantiles(strafes.map((x) => x.gapBefore)),
    tapShare: r3(share(tapGaps, strafed) ?? 0),
    byWho
  };
}

/**
 * @param {object} raw  { exposures, peeks, sequences, bursts, rounds, demos, counts }
 */
export function fitBrainData(raw) {
  const rand = rng(20261208);
  const ex = raw.exposures;
  // The raw cache is JSON: "no earlier sight of them" (Infinity) comes back
  // as null, and a refit would drop every pair's first contact as not fresh.
  for (const e of ex) if (e.gapPrev == null) e.gapPrev = Infinity;
  // A fresh contact: none of them seen for a while, not already firing at
  // them, not blind, and a duel gun in hand.
  // (A look right after a glimpse it shot at is not fresh: see `follow`.)
  const fresh = ex.filter(
    (e) => e.gapPrev > FRESH_GAP && !e.cont && !e.blind && !e.follow?.fired && (e.cls === 1 || e.cls === 2)
  );
  const shotAt = fresh.filter((e) => e.t1 != null && e.t1 <= REACT_MAX && e.t1 >= -0.1);
  const answered = shotAt.filter((e) => e.t1 >= REACT_MIN);
  const clsName = (c) => (c === 2 ? 'awp' : 'rifle');

  // ---- WHEN: sight to the first shot --------------------------------------------
  const reaction = { angles: ANGLE_BANDS };
  const answer = { angles: ANGLE_BANDS };
  for (const c of [1, 2]) {
    const rows = [];
    const ans = [];
    for (let b = 0; b <= ANGLE_BANDS.length; b++) {
      const inBand = (e) => e.cls === c && bandOf(e.angle, ANGLE_BANDS) === b;
      // A thin band (the AWP's widest) borrows the one below it.
      let times = answered.filter(inBand).map((e) => e.t1);
      if (times.length < 40 && b > 0) times = answered.filter((e) => e.cls === c && bandOf(e.angle, ANGLE_BANDS) >= b - 1 && bandOf(e.angle, ANGLE_BANDS) <= b).map((e) => e.t1);
      rows.push(quantiles(times));
      // Of the contacts that lasted long enough to answer, the share that were.
      const long = fresh.filter((e) => inBand(e) && e.dur >= 0.4);
      ans.push(r3(share(long, (e) => e.t1 != null && e.t1 <= REACT_MAX)));
    }
    reaction[clsName(c)] = rows;
    answer[clsName(c)] = ans;
  }

  // ---- HOW WELL: the crosshair at the first shot ------------------------------------
  // In units at the target: a player's miss in units hardly changes with the
  // range (measured: 16 u at 300, 18 u at 2000), so the same table serves
  // every range. It grows with the flick and with a snap shot.
  const firstsOf = (c) =>
    answered
      .filter((e) => e.cls === c && e.first && e.first.seen && e.first.dist > 150)
      .map((e) => ({ ...e.first, t1: e.t1, angle: e.angle, who: e.who }));
  const firsts = firstsOf(1);
  const awpFirsts = firstsOf(2);
  const lag = fitLag(firsts);
  const aim = { angles: ANGLE_BANDS, quick: QUICK, lag: r3(lag), cells: [], awp: [], n: [], hit: [], head: [], err: [], up: [] };
  for (let b = 0; b <= ANGLE_BANDS.length; b++) {
    const row = { cells: [], n: [], hit: [], head: [], err: [], up: [] };
    for (const quick of [true, false]) {
      // Too few snaps at a wide angle: widen toward the nearer angles until
      // there are enough (a 30 degree snap is like a 15 degree one, not a 1).
      let list = [];
      for (let lo = b; lo >= 0 && list.length < 40; lo--) {
        list = firsts.filter((f) => {
          const fb = bandOf(f.angle, ANGLE_BANDS);
          return fb >= lo && fb <= b && f.t1 < QUICK === quick;
        });
      }
      row.cells.push(pick(list, AIM_SAMPLES, rand).map((f) => aimSample(f, lag)));
      row.n.push(list.length);
      row.hit.push(r3(share(list, (f) => f.hit)));
      row.head.push(r3(share(list, (f) => f.head)));
      row.err.push(r1(median(list.map((f) => Math.hypot(...aimSample(f, lag))))));
      row.up.push(r1(median(list.map((f) => f.ez))));
    }
    for (const k of Object.keys(row)) aim[k].push(row[k]);
    // An AWP's first shot, from the chest (where an AWP aims), by angle alone.
    let awpList = [];
    for (let lo = b; lo >= 0 && awpList.length < 40; lo--) {
      awpList = awpFirsts.filter((f) => bandOf(f.angle, ANGLE_BANDS) >= lo && bandOf(f.angle, ANGLE_BANDS) <= b);
    }
    aim.awp.push(pick(awpList, AIM_SAMPLES / 2, rand).map((f) => aimSample(f, lag, CHEST_DOWN)));
  }
  aim.awpHit = r3(share(awpFirsts, (f) => f.hit));
  aim.awpErr = r1(median(awpFirsts.map((f) => Math.hypot(...aimSample(f, lag, CHEST_DOWN)))));
  aim.awpN = awpFirsts.length;
  const prefire = r3(share(shotAt, (e) => e.t1 < REACT_MIN));

  // ---- moving when it goes --------------------------------------------------------
  const move = {};
  for (const role of ['peeker', 'holder', 'both', 'none']) {
    move[role] = quantiles(answered.filter((e) => e.cls === 1 && e.role === role && e.first?.seen).map((e) => e.first.speed));
  }
  const moveHit = [];
  for (const [lo, hi] of [[0, 0.2], [0.2, ACCURATE], [ACCURATE, 0.6], [0.6, 9]]) {
    const list = firsts.filter((f) => f.speed >= lo && f.speed < hi);
    moveHit.push({ from: lo, to: hi === 9 ? null : hi, n: list.length, hit: r3(share(list, (f) => f.hit)) });
  }

  // ---- glimpses -------------------------------------------------------------------------
  const glimpses = ex.filter((e) => e.glimpse && !e.cont && !e.blind && e.cls === 1);
  const glimpse = { durs: GLIMPSE_BANDS, n: [], fire: [], after: [], hit: [] };
  for (let b = 0; b <= GLIMPSE_BANDS.length; b++) {
    const list = glimpses.filter((e) => bandOf(e.dur, GLIMPSE_BANDS) === b);
    const fired = list.filter((e) => e.nShots > 0);
    glimpse.n.push(list.length);
    glimpse.fire.push(r3(share(list, (e) => e.nShots > 0)));
    glimpse.after.push(r3(share(fired, (e) => e.afterEnd)));
    glimpse.hit.push(r3(share(fired, (e) => e.nHits > 0)));
  }
  const shoulderOnly = glimpses.filter((e) => e.parts === 8);
  glimpse.shoulder = { n: shoulderOnly.length, fire: r3(share(shoulderOnly, (e) => e.nShots > 0)) };

  // ---- after a glimpse: the next look at the same enemy ---------------------------------
  const nextLooks = ex.filter(
    (e) => e.follow && !e.blind && e.cls === 1 && e.t1 != null && e.t1 <= REACT_MAX && e.t1 >= REACT_MIN && e.first?.seen && e.first.dist > 150
  );
  const summarize = (list) => ({
    n: list.length,
    t1: r3(median(list.map((e) => Math.max(0, e.t1)))),
    hit: r3(share(list, (e) => e.first.hit)),
    err: r1(median(list.map((e) => Math.hypot(...aimSample(e.first, lag)))))
  });
  const base = summarize(answered.filter((e) => e.cls === 1 && e.first?.seen && e.first.dist > 150));
  const afterMiss = summarize(nextLooks.filter((e) => e.follow.fired && !e.follow.hit));
  const afterHit = summarize(nextLooks.filter((e) => e.follow.fired && e.follow.hit));
  const afterQuiet = summarize(nextLooks.filter((e) => !e.follow.fired));
  const afterMissSoon = summarize(nextLooks.filter((e) => e.follow.fired && !e.follow.hit && e.follow.gap <= FOLLOW_SOON));
  // The crosshair after a missed glimpse shot is no wider than a fresh one,
  // but its first bullet lands less often: the gun and the hurry. The scale
  // on the first bullet's error that loses as many hits carries that.
  const freshAim = firsts.map((f) => aimSample(f, lag));
  const hitRatio = afterMiss.hit / base.hit;
  const hitRatioSoon = afterMissSoon.hit / base.hit;
  const follow = {
    fresh: base,
    afterMiss,
    afterMissSoon,
    afterHit,
    afterQuiet,
    errRatio: r3(afterMiss.err / base.err),
    t1Ratio: r3(afterMiss.t1 / base.t1),
    hitRatio: r3(hitRatio),
    hitRatioSoon: r3(hitRatioSoon),
    errHit: r3(scaleForHits(freshAim, hitRatio)),
    errHitSoon: r3(scaleForHits(freshAim, hitRatioSoon)),
    soon: FOLLOW_SOON,
    gap: quantiles(nextLooks.filter((e) => e.follow.fired && !e.follow.hit).map((e) => e.follow.gap))
  };

  // ---- the second bullet ----------------------------------------------------------------
  const pairs = ex.filter((e) => e.cls === 1 && e.first?.seen && e.second);
  const second = {
    afterHit: r3(share(pairs.filter((e) => e.first.hit), (e) => e.second.hit)),
    afterMiss: r3(share(pairs.filter((e) => !e.first.hit), (e) => e.second.hit)),
    errAfterMiss: r1(median(pairs.filter((e) => !e.first.hit).map((e) => Math.hypot(e.second.ex, e.second.ez)))),
    errFirstMiss: r1(median(pairs.filter((e) => !e.first.hit).map((e) => Math.hypot(e.first.ex, e.first.ez))))
  };

  // ---- peeks ------------------------------------------------------------------------------
  const peek = {};
  const seqs = raw.sequences.filter((s) => s.cls && s.holderCls);
  for (const c of [1, 2]) {
    for (const h of [1, 2]) {
      const list = seqs.filter((s) => s.cls === c && s.holderCls === h);
      const pre = [0, 0, 0, 0];
      let jig = 0;
      let sho = 0;
      let wide = 0;
      let tight = 0;
      for (const s of list) {
        pre[Math.min(3, s.pre.length)]++;
        for (const k of s.pre) k === 'jiggle' ? jig++ : sho++;
        if (s.final === 'wide') wide++;
        else if (s.final === 'tight') tight++;
      }
      const n = list.length || 1;
      peek[`${clsName(c)}V${clsName(h)}`] = {
        n: list.length,
        pre: pre.map((v) => r3(v / n)),
        jiggle: r3(jig / Math.max(1, jig + sho)),
        wide: r3(wide / Math.max(1, wide + tight))
      };
    }
  }
  const finals = raw.peeks.filter((p) => !p.returned);
  peek.past = { wide: quantiles(finals.filter((p) => p.style === 'wide').map((p) => p.past), 1), tight: quantiles(finals.filter((p) => p.style === 'tight').map((p) => p.past), 1) };
  peek.speed = { wide: quantiles(finals.filter((p) => p.style === 'wide').map((p) => p.speed)), tight: quantiles(finals.filter((p) => p.style === 'tight').map((p) => p.speed)) };
  const returns = raw.peeks.filter((p) => p.returned);
  peek.out = { jiggle: quantiles(returns.filter((p) => p.style === 'jiggle').map((p) => p.dur)), shoulder: quantiles(returns.filter((p) => p.style === 'shoulder').map((p) => p.dur)) };

  // ---- bursts -----------------------------------------------------------------------------
  const bursts = { dists: DIST_BANDS, len: [], crouch: [], gap: null, n: [] };
  for (let b = 0; b <= DIST_BANDS.length; b++) {
    const list = raw.bursts.filter((x) => bandOf(x.dist, DIST_BANDS) === b);
    const h = new Array(15).fill(0);
    for (const x of list) h[Math.min(15, x.len) - 1]++;
    bursts.len.push(h.map((v) => r3(v / Math.max(1, list.length))));
    bursts.crouch.push(r3(share(list, (x) => x.duck)));
    bursts.n.push(list.length);
  }
  bursts.gap = quantiles(raw.bursts.filter((x) => x.gapBefore != null && x.gapBefore < 2).map((x) => x.gapBefore));
  const adad = fitAdad(raw.bursts);
  const shotHit = [];
  const shotHead = [];
  for (let k = 0; k < 10; k++) {
    let n = 0;
    let h = 0;
    let hd = 0;
    for (const x of raw.bursts) {
      if (x.hits.length <= k) continue;
      n++;
      if (x.hits[k]) h++;
      if (x.hits[k] === 2) hd++;
    }
    shotHit.push(r3(h / Math.max(1, n)));
    shotHead.push(r3(hd / Math.max(1, n)));
  }

  // ---- people: a profile per player who fought enough ------------------------------------
  // Each trait is the player's own against everyone's in the same situation
  // (their time to the first shot over the middle time for that crosshair
  // angle; their miss over the middle miss for that angle and pace), pulled
  // toward everyone's by how little of it there is.
  const midT1 = Array.from({ length: ANGLE_BANDS.length + 1 }, (_, b) => median(answered.filter((e) => e.cls === 1 && bandOf(e.angle, ANGLE_BANDS) === b).map((e) => e.t1)));
  const midErr = aim.err.map((row) => row);
  const g = {
    moving: share(firsts, (f) => f.speed > ACCURATE),
    burst: raw.bursts.filter((x) => x.dist >= 500 && x.dist < 1600).reduce((n, x) => n + x.len, 0) /
      Math.max(1, raw.bursts.filter((x) => x.dist >= 500 && x.dist < 1600).length)
  };
  const allPeeks = raw.peeks;
  const gStyle = {
    wide: share(allPeeks, (p) => p.style === 'wide'),
    tight: share(allPeeks, (p) => p.style === 'tight'),
    jiggle: share(allPeeks, (p) => p.style === 'jiggle'),
    shoulder: share(allPeeks, (p) => p.style === 'shoulder')
  };
  const byWho = new Map();
  const slot = (k) => {
    if (!byWho.has(k)) byWho.set(k, { t1: [], err: [], moving: [], bursts: [], peeks: [] });
    return byWho.get(k);
  };
  for (const e of answered) if (e.cls === 1) slot(e.who).t1.push(e.t1 / midT1[bandOf(e.angle, ANGLE_BANDS)]);
  for (const f of firsts) {
    const s = slot(f.who);
    s.err.push(Math.hypot(...aimSample(f, lag)) / midErr[bandOf(f.angle, ANGLE_BANDS)][f.t1 < QUICK ? 0 : 1]);
    s.moving.push(f.speed > ACCURATE ? 1 : 0);
  }
  for (const x of raw.bursts) if (x.dist >= 500 && x.dist < 1600) slot(x.who).bursts.push(x.len);
  for (const p of allPeeks) slot(p.who).peeks.push(p.style);
  for (const [who, list] of adad?.byWho || []) slot(who).adad = list;
  const pull = (own, n, glob, k = SHRINK) => (own * n + glob * k) / (n + k);
  const profiles = {};
  for (const [k, s] of byWho) {
    if (s.t1.length < PROFILE_MIN && s.peeks.length < PROFILE_MIN_PEEKS) continue;
    const ratio = (list) => (list.length ? pull(median(list), list.length, 1) : 1);
    const st = (name) => pull(share(s.peeks, (p) => p === name) ?? gStyle[name], s.peeks.length, gStyle[name], SHRINK_STYLE);
    profiles[k] = [
      r3(ratio(s.t1)),
      r3(ratio(s.err)),
      r3(pull(share(s.moving, (v) => v) ?? g.moving, s.moving.length, g.moving)),
      r3(st('wide')),
      r3(st('tight')),
      r3(st('jiggle')),
      r3(st('shoulder')),
      r3(s.bursts.length ? pull(s.bursts.reduce((n, v) => n + v, 0) / s.bursts.length / g.burst, s.bursts.length, 1) : 1),
      // How much more (or less) than everyone it strafes between taps.
      r3(adad?.tapShare && s.adad?.length ? pull(share(s.adad, (v) => v) / adad.tapShare, s.adad.length, 1, SHRINK_STYLE) : 1),
      s.t1.length
    ];
  }
  if (adad) delete adad.byWho;

  return {
    version: 1,
    source: {
      demos: raw.demos,
      rounds: raw.rounds,
      exposures: ex.length,
      fresh: fresh.length,
      answered: answered.length,
      prefire,
      shots: raw.counts?.shots || 0,
      attributed: raw.counts?.attributed || 0,
      peeks: raw.peeks.length,
      bursts: raw.bursts.length,
      walkedAt: raw.walkedAt || null
    },
    reaction,
    answer,
    aim,
    move,
    moveHit,
    glimpse,
    follow,
    second,
    peek,
    bursts,
    adad,
    shotHit,
    shotHead,
    globals: { moving: r3(g.moving), burst: r3(g.burst), style: Object.fromEntries(Object.entries(gStyle).map(([k, v]) => [k, r3(v)])) },
    profileFields: ['react', 'err', 'moving', 'wide', 'tight', 'jiggle', 'shoulder', 'burst', 'adad', 'n'],
    profiles
  };
}

/** The numbers worth reading, as text. */
export function brainReport(d) {
  const q = (a) => (a ? `p10 ${a[2]}  p25 ${a[5]}  p50 ${a[10]}  p75 ${a[15]}  p90 ${a[18]}` : '-');
  const lines = [];
  const s = d.source;
  lines.push(`Library: ${s.demos} demos, ${s.rounds} rounds; ${s.exposures} exposures, ${s.fresh} fresh contacts, ${s.answered} answered; ${s.attributed}/${s.shots} gun shots aimed at someone; ${s.peeks} peeks, ${s.bursts} rifle bursts`);
  lines.push('');
  lines.push('Sight to first shot, s (rifle, by crosshair angle at sight):');
  const edges = ANGLE_BANDS.map((v, i) => (i ? `${ANGLE_BANDS[i - 1]}-${v}` : `<${v}`)).concat(`${ANGLE_BANDS[ANGLE_BANDS.length - 1]}+`);
  d.reaction.rifle.forEach((row, i) => lines.push(`  ${edges[i].padEnd(5)} ${q(row)}   answered ${d.answer.rifle[i]}`));
  lines.push('Sight to first shot, s (AWP):');
  d.reaction.awp.forEach((row, i) => lines.push(`  ${edges[i].padEnd(5)} ${q(row)}   answered ${d.answer.awp[i]}`));
  lines.push('');
  lines.push(`Pre-fires (a first shot under 0.1 s from sight, left out above): ${s.prefire}`);
  lines.push('');
  lines.push(`First bullet (rifle), by crosshair angle at sight, snap (<${d.aim.quick} s) | the rest; target lag folded out ${d.aim.lag} s:`);
  d.aim.cells.forEach((row, i) =>
    lines.push(
      `  ${edges[i].padEnd(5)} n ${d.aim.n[i].join(' | ')}  hit ${d.aim.hit[i].join(' | ')}  head ${d.aim.head[i].join(' | ')}  crosshair off ${d.aim.err[i].join(' | ')} u, height ${d.aim.up[i].join(' | ')} u from the head`
    )
  );
  lines.push(`  AWP: n ${d.aim.awpN}, first bullet hits ${d.aim.awpHit}, crosshair off the chest ${d.aim.awpErr} u`);
  lines.push('');
  lines.push('Speed at the first bullet, share of run speed:');
  for (const [k, v] of Object.entries(d.move)) lines.push(`  ${k.padEnd(7)} ${q(v)}`);
  for (const m of d.moveHit) lines.push(`  ${m.from}-${m.to ?? 'run'}: n ${m.n}, first bullet hits ${m.hit}`);
  lines.push('');
  lines.push('Glimpses (rifle, on screen and gone again):');
  const gb = ['<0.1', '0.1-0.2', '0.2-0.3', '0.3-0.4'];
  d.glimpse.fire.forEach((p, i) => lines.push(`  ${gb[i].padEnd(8)} n ${d.glimpse.n[i]}  fired ${p}  of those after it was gone ${d.glimpse.after[i]}  hit ${d.glimpse.hit[i]}`));
  lines.push(`  only a shoulder seen: n ${d.glimpse.shoulder.n}, fired ${d.glimpse.shoulder.fire}`);
  const f = d.follow;
  lines.push('Next look at the same enemy, within 4 s of a glimpse:');
  for (const k of ['fresh', 'afterMiss', 'afterHit', 'afterQuiet']) lines.push(`  ${k.padEnd(10)} n ${f[k].n}  t1 ${f[k].t1}  first bullet hits ${f[k].hit}  crosshair off ${f[k].err} u`);
  lines.push(`  afterMiss within ${f.soon} s: n ${f.afterMissSoon.n}  t1 ${f.afterMissSoon.t1}  first bullet hits ${f.afterMissSoon.hit}  crosshair off ${f.afterMissSoon.err} u`);
  lines.push(`  after a missed glimpse shot: crosshair x${f.errRatio}, time x${f.t1Ratio}; first bullet hits x${f.hitRatio} (x${f.hitRatioSoon} within ${f.soon} s), as if it were x${f.errHit} (x${f.errHitSoon}) wider`);
  lines.push(`Second bullet hits: after a first hit ${d.second.afterHit}, after a first miss ${d.second.afterMiss}`);
  lines.push('');
  lines.push('Peeks (peeker v holder): no jiggle first / 1 / 2 / 3+, jiggles that shoot, wide of the peeks that stay:');
  for (const k of ['rifleVrifle', 'rifleVawp', 'awpVrifle', 'awpVawp']) {
    const p = d.peek[k];
    lines.push(`  ${k.padEnd(12)} n ${p.n}  ${p.pre.join(' / ')}  jiggle shots ${p.jiggle}  wide ${p.wide}`);
  }
  lines.push(`  past the edge, units: wide ${q(d.peek.past.wide)}`);
  lines.push(`                        tight ${q(d.peek.past.tight)}`);
  lines.push(`  out for, s: jiggle ${q(d.peek.out.jiggle)}`);
  lines.push(`              shoulder ${q(d.peek.out.shoulder)}`);
  lines.push('');
  lines.push('Rifle bursts by distance (<500, 500-1000, 1000-1600, 1600+): 1 / 2 / 3 / 4-6 / 7+ bullets, crouched');
  d.bursts.len.forEach((h, i) => {
    const s4 = h.slice(3, 6).reduce((n, v) => n + v, 0);
    const s7 = h.slice(6).reduce((n, v) => n + v, 0);
    lines.push(`  ${String(d.bursts.dists[i - 1] ?? 0).padStart(4)}+  n ${d.bursts.n[i]}  ${h[0]} / ${h[1]} / ${h[2]} / ${r3(s4)} / ${r3(s7)}  crouched ${d.bursts.crouch[i]}`);
  });
  lines.push(`  pause between bursts, s: ${q(d.bursts.gap)}`);
  lines.push(`  hit by bullet in burst: ${d.shotHit.join(' ')}`);
  lines.push(`  head by bullet in burst: ${d.shotHead.join(' ')}`);
  lines.push('');
  if (d.adad) {
    const a = d.adad;
    lines.push('ADAD between taps (a strafe across the line between two 1-2 bullet bursts), by distance (<500, 500-1000, 1000-1600, 1600+):');
    lines.push(`  gaps strafed: ${a.gap.join(' / ')}  (n ${a.gapN.join(' / ')})`);
    lines.push(`  fights fought ADAD (2+ gaps, 2/3 strafed): ${a.fight.join(' / ')}  (n ${a.fightN.join(' / ')})`);
    lines.push(`  only the head in sight: ${a.head} (n ${a.headN}), more of the body: ${a.body}`);
    lines.push(`  next strafe the other way: ${a.reverse}; peak speed across ${q(a.peak)}; gap, s ${q(a.time)}`);
    lines.push('');
  }
  const prof = Object.values(d.profiles);
  const fieldIx = (k) => (d.profileFields || []).indexOf(k);
  const spread = (i) => {
    const v = prof.map((p) => p[i]).sort((a, b) => a - b);
    return v.length ? `${v[Math.floor(v.length * 0.1)]} to ${v[Math.floor(v.length * 0.9)]}` : '-';
  };
  lines.push(`Profiles: ${prof.length} players (${PROFILE_MIN}+ answered contacts or ${PROFILE_MIN_PEEKS}+ peeks); middle 80%:`);
  lines.push(`  pace x${spread(0)}, miss x${spread(1)}, first bullet on the move ${spread(2)}, wide ${spread(3)}, jiggle ${spread(5)}, burst x${spread(7)}${fieldIx('adad') >= 0 ? `, ADAD x${spread(fieldIx('adad'))}` : ''}`);
  return lines.join('\n');
}
