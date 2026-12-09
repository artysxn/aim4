// ---------------------------------------------------------------------------
// src/cs3d/duelBrain.js
// A Duels V2 bot's brain: WHEN it does things and HOW, drawn from what real
// players did in the duels of the replay library (scripts/duel-brains.mjs
// walks the library and writes src/cs3d/duelBrainData.js; this reads it).
//
// Every bot gets a brain of its own. The pro it plays has a profile when they
// fought enough in the library (keyed by a hash of the name, brainKey); any
// other bot takes a random real player's. A profile moves the library's
// distributions the way that player differs from everyone: slower or quicker
// to the first shot, wider or tighter with it, more or less often on the
// move, more wide swings or more jiggles, longer or shorter bursts.
//
// What it answers (duelBot.js asks):
//
//   firstShot(angle)      seconds from sight to the first bullet, for a
//                         crosshair this far off at sight
//   firstAim(t1, angle)   where that bullet's crosshair is, from the head
//                         (an AWP's from the chest), in units at the target:
//                         sideways as lead (+) or trail (-) of your motion,
//                         and up (+) or down. A real first bullet's, for a
//                         flick that size and a shot that quick: the further
//                         the flick and the quicker the snap, the wider. In
//                         units because a player's miss in units hardly
//                         changes with the range.
//   shootSpeed(role)      how fast it is still moving, at most, when it
//                         takes the first shot (a share of its run speed)
//   commitChance(seen, t) you were in sight `seen` seconds and gone before
//                         its shot at `t`: the chance it fires anyway
//   rattle()              after a shot at a glimpse, how much sooner (and
//                         wider, which the library says is hardly at all) the
//                         next first bullet is. That bullet is still worse:
//                         the gun has not recovered from the glimpse shot,
//                         and the bot shoots through the game's own recoil
//                         and inaccuracy (library: 18.5% hits when the next
//                         look comes within 0.5 s, against 25.5%).
//   peekPlan(vsAwp)       how it takes a corner: jiggles or shoulders first
//                         (how many), then a wide swing or a tight peek, and
//                         how far past the edge
//   burst(dist), crouch(dist), burstGap()
//   adadFight(dist, head) the chance a fight is fought ADAD (taps, a strafe
//                         across between each, the other way each time):
//                         the library's rate for the range, more with only
//                         your head in sight, never under ADAD_FLOOR
//   adadStrafe(), tap(dist)  one strafe's speed and turn; a tap's bullets
//
// Pure: no three, no page. `rand` is the bot's own generator.
// ---------------------------------------------------------------------------

import { DUEL_BRAIN_DATA } from './duelBrainData.js';

/** A player's key in the brain data: a hash of the name, so no names are stored. */
export function brainKey(name) {
  let h = 0x811c9dc5;
  const s = String(name || '').trim().toLowerCase();
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // Decimal: a number to the site's string extractor (scripts/i18n-extract.mjs),
  // which would take a base-36 key for a word to translate.
  return String(h);
}

/** A draw from a distribution kept as quantiles at even steps (0, 5%, ... 100%). */
export function drawQuantile(q, u) {
  if (!Array.isArray(q) || !q.length) return NaN;
  const x = Math.max(0, Math.min(1, u)) * (q.length - 1);
  const i = Math.min(q.length - 2, Math.floor(x));
  if (i < 0) return q[0];
  return q[i] + (q[i + 1] - q[i]) * (x - i);
}

/** The share of a quantile-kept distribution under `v`. */
export function cdfQuantile(q, v) {
  if (!Array.isArray(q) || !q.length) return NaN;
  if (v <= q[0]) return 0;
  const n = q.length - 1;
  if (v >= q[n]) return 1;
  for (let i = 0; i < n; i++) {
    if (v < q[i + 1]) {
      const span = q[i + 1] - q[i];
      return (i + (span > 0 ? (v - q[i]) / span : 0)) / n;
    }
  }
  return 1;
}

/** Seconds after you went that a glimpse shot it had planned still goes. */
const COMMIT_LATE = 0.35;

function bandOf(v, edges) {
  let i = 0;
  while (i < edges.length && v >= edges[i]) i++;
  return i;
}

function gauss(rand) {
  const u = Math.max(1e-9, rand());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

/** Share of run speed under which a rifle's first bullet is as good as standing. */
const ACCURATE = 0.34;

/**
 * Jiggles and shoulders before a peek, times the library's rate: when you
 * know about where it is, more (asked for: "jiggle and bait shots a bit
 * more"); when you have no idea, fewer, because a jiggle gives it away.
 */
export const PRE_KNOWN = 1.6;
export const PRE_DARK = 0.45;

/** Range bands the ADAD rates are kept in when the table has none, and rates for them. */
const ADAD_DISTS = [500, 1000, 1600];
const ADAD_FALLBACK = [0.1, 0.3, 0.4, 0.45];
/**
 * The least share of fights fought ADAD, by range band, and with only your
 * head in sight: asked for where it pays (long range, head fights), above
 * what the library's players did when they did less.
 */
export const ADAD_FLOOR = [0, 0.2, 0.4, 0.5];
export const ADAD_FLOOR_HEAD = 0.55;
/**
 * The least chance the next ADAD strafe goes the other way: the A, then the
 * D, as asked. The library's players turned only 41% of the time (they
 * often strafed on the same way, toward cover or a better angle).
 */
export const ADAD_REVERSE_MIN = 0.8;

export class DuelBrain {
  /**
   * @param {object} o
   * @param {string} [o.name]     the pro the bot plays
   * @param {boolean} [o.awp]
   * @param {() => number} [o.rand]
   * @param {object} [o.data]     DUEL_BRAIN_DATA, or a table shaped like it (tests)
   * @param {number[]} [o.profile]  a profile row to use as is
   */
  constructor({ name = '', awp = false, rand = Math.random, data = DUEL_BRAIN_DATA, profile = null } = {}) {
    this.data = data;
    this.rand = rand;
    this.cls = awp ? 'awp' : 'rifle';
    const own = data.profiles?.[brainKey(name)] || null;
    let p = profile || own;
    if (!p) {
      const keys = Object.keys(data.profiles || {});
      p = keys.length ? data.profiles[keys[Math.floor(rand() * keys.length)]] : null;
    }
    /** Whether this is its own pro's profile. */
    this.own = !profile && !!own;
    const f = data.profileFields || [];
    const at = (k, d) => {
      const i = f.indexOf(k);
      return p && i >= 0 && Number.isFinite(p[i]) ? p[i] : d;
    };
    const g = data.globals || {};
    const gs = g.style || {};
    /** Its traits, each against everyone's: 1 is the library's middle. */
    this.traits = {
      react: at('react', 1),
      err: at('err', 1),
      moving: at('moving', g.moving ?? 0.3),
      wide: at('wide', gs.wide ?? 0.3),
      tight: at('tight', gs.tight ?? 0.4),
      jiggle: at('jiggle', gs.jiggle ?? 0.1),
      shoulder: at('shoulder', gs.shoulder ?? 0.2),
      burst: at('burst', 1),
      adad: at('adad', 1)
    };
    // Its moving shots: the library's speeds at the first bullet, warped so the
    // share over ACCURATE is its own (u -> u^gamma).
    const all = data.move?.none || data.move?.holder || null;
    const u0 = all ? cdfQuantile(all, ACCURATE) : 0.7;
    const want = Math.max(0.02, Math.min(0.95, this.traits.moving));
    const glob = Math.max(0.02, Math.min(0.95, g.moving ?? 1 - u0));
    // gamma > 1 pushes draws up (more moving shots); 1 when it is the library's.
    this._moveGamma = u0 > 0 && u0 < 1 ? Math.log(1 - want) / Math.log(1 - glob) : 1;
  }

  /** Seconds from you coming into sight to its first bullet, for a crosshair `angle` degrees off then. */
  firstShot(angle) {
    const r = this.data.reaction;
    const q = r?.[this.cls]?.[bandOf(Math.max(0, angle || 0), r.angles || [])];
    const t = drawQuantile(q, this.rand());
    return Math.max(0, (Number.isFinite(t) ? t : 0.3) * this.traits.react);
  }

  /** The share of the first-shot times this brain draws that come before `t`, at `angle`. */
  firstShotBefore(t, angle) {
    const r = this.data.reaction;
    const q = r?.[this.cls]?.[bandOf(Math.max(0, angle || 0), r.angles || [])];
    return q ? cdfQuantile(q, t / this.traits.react) : 0.5;
  }

  /**
   * The crosshair at the first bullet, from your head, units at your range:
   * `lead` along your motion (+ ahead of you, - behind; sideways at random
   * when you stand), `up` above (+) or below. A real first shot of the
   * library's, picked for how quick it is, scaled by this brain's own.
   */
  firstAim(t1, angle = 0) {
    const a = this.data.aim;
    const band = bandOf(Math.max(0, angle || 0), a?.angles || []);
    const cell = (this.cls === 'awp' && a?.awp?.[band]?.length ? a.awp[band] : a?.cells?.[band]?.[t1 < (a?.quick ?? 0.22) ? 0 : 1]) || [];
    if (!cell.length) return { lead: 0, up: 0 };
    const [x, z] = cell[Math.floor(this.rand() * cell.length) % cell.length];
    // A sample is one shot: a little of its own wobble so no two are the same.
    const k = this.traits.err * (1 + 0.08 * gauss(this.rand));
    return { lead: x * k + gauss(this.rand) * 0.6, up: z * k + gauss(this.rand) * 0.6 };
  }

  /**
   * How fast it may still be moving when the first bullet goes, as a share
   * of run speed: drawn per sighting, for who is doing the moving
   * ('peeker' it is, 'holder' you are, 'both', 'none').
   */
  shootSpeed(role = 'none') {
    const q = this.data.move?.[role] || this.data.move?.none;
    if (!q) return ACCURATE;
    const u = Math.pow(this.rand(), 1 / Math.max(0.2, this._moveGamma));
    return Math.max(0, drawQuantile(q, u));
  }

  /**
   * You were in sight for `seen` seconds and gone before its first shot was
   * due at `t1` (from sight): the chance it fires anyway, at where you were.
   * Set so that, over its draws, it fires on a glimpse as often as the
   * library's players did, and as often after you were gone.
   */
  commitChance(seen, t1, angle = 0, shoulderOnly = false) {
    const gl = this.data.glimpse;
    if (!gl) return 0;
    if (seen > (gl.durs?.[gl.durs.length - 1] ?? 0.3) + 0.1) return 0;
    const b = bandOf(seen, gl.durs || []);
    let late = (gl.fire?.[b] || 0) * (gl.after?.[b] || 0);
    if (shoulderOnly && gl.shoulder?.fire != null) {
      const all = gl.fire.reduce((n, v, i) => n + v * (gl.n?.[i] || 1), 0) / Math.max(1, (gl.n || [1]).reduce((n, v) => n + v, 0));
      if (all > 0) late *= gl.shoulder.fire / all;
    }
    // A shot planned for long after you went is let go.
    if (t1 - seen > COMMIT_LATE) return 0;
    // Of its own draws, the share whose shot would have come after you left,
    // but not so long after that it is let go.
    const after = this.firstShotBefore(seen + COMMIT_LATE, angle) - this.firstShotBefore(seen, angle);
    if (!(after > 0.02)) return 0;
    return Math.max(0, Math.min(1, late / after));
  }

  /** After a shot at a glimpse: the next first bullet's crosshair and timing, scaled. */
  rattle() {
    const f = this.data.follow;
    const ok = (v) => Number.isFinite(v) && v > 0;
    const err = ok(f?.errHit) ? f.errHit : ok(f?.errRatio) ? f.errRatio : 1;
    return {
      /** Its next first bullet's error, as many times wider; `errSoon` when that look comes within `soon` s. */
      err,
      errSoon: ok(f?.errHitSoon) ? f.errHitSoon : err,
      soon: ok(f?.soon) ? f.soon : 0.5,
      time: ok(f?.t1Ratio) ? f.t1Ratio : 1,
      /** Seconds it lasts. */
      within: 4
    };
  }


  /**
   * How it takes a corner. `pre` jiggles ('jiggle', a shot from the edge each
   * time) or shoulders ('shoulder', out and back, no shot) first, as many as
   * `count`; then the peek that stays: a wide swing (`final` 'wide') or a
   * tight one, and `past` units past the edge.
   */
  peekPlan(vsAwp = false, { known } = {}) {
    const pk = this.data.peek || {};
    const row = pk[`${this.cls}V${vsAwp ? 'awp' : 'rifle'}`] || pk.rifleVrifle || { pre: [1, 0, 0, 0], jiggle: 0.5, wide: 0.5 };
    const t = this.traits;
    const gs = this.data.globals?.style || {};
    // Its own taste, against everyone's; and whether you know about where it
    // is (PRE_KNOWN, PRE_DARK). Left out, the library's own mix.
    const preGlob = (gs.jiggle ?? 0.1) + (gs.shoulder ?? 0.2);
    const preOwn = t.jiggle + t.shoulder;
    const preScale = (preGlob > 0 ? preOwn / preGlob : 1) * (known === true ? PRE_KNOWN : known === false ? PRE_DARK : 1);
    const none = Math.max(0, Math.min(1, 1 - (1 - row.pre[0]) * preScale));
    let count = 0;
    const r = this.rand();
    if (r >= none) {
      // Among the ones that do jiggle first, how many, as in the library.
      const rest = row.pre.slice(1);
      const sum = rest.reduce((n, v) => n + v, 0) || 1;
      let u = this.rand() * sum;
      count = 1;
      for (let i = 0; i < rest.length; i++) {
        if (u < rest[i]) {
          count = i + 1;
          break;
        }
        u -= rest[i];
        count = i + 1;
      }
      if (count === 3 && this.rand() < 0.35) count = 4;
    }
    const jigOwn = preOwn > 0 ? t.jiggle / preOwn : row.jiggle;
    const jig = (row.jiggle + jigOwn) / 2;
    const pre = count ? (this.rand() < jig ? 'jiggle' : 'shoulder') : null;
    const wideOwn = t.wide + t.tight > 0 ? t.wide / (t.wide + t.tight) : row.wide;
    const wide = (row.wide + wideOwn) / 2;
    const final = this.rand() < wide ? 'wide' : 'tight';
    const past = Math.max(8, drawQuantile(pk.past?.[final], this.rand()) || (final === 'wide' ? 90 : 25));
    const out = pk.out?.[pre || 'shoulder'];
    return { pre, count, final, past, outFor: out ? drawQuantile(out, 0.15 + 0.7 * this.rand()) : 0.3 };
  }

  /** Bullets in a burst at this range: the library's mix, longer or shorter by its own habit. */
  burst(dist) {
    const b = this.data.bursts;
    const h = b?.len?.[bandOf(dist, b.dists || [])];
    if (!h) return 3;
    let u = this.rand() * (h.reduce((n, v) => n + v, 0) || 1);
    let len = h.length;
    for (let i = 0; i < h.length; i++) {
      if (u < h[i]) {
        len = i + 1;
        break;
      }
      u -= h[i];
    }
    // The last bin is "15 or more".
    if (len === h.length) len += Math.floor(this.rand() * 8);
    return Math.max(1, Math.round(len * (this.traits.burst || 1)));
  }

  /** Does it crouch for this burst? */
  crouch(dist) {
    const b = this.data.bursts;
    const p = b?.crouch?.[bandOf(dist, b.dists || [])];
    return this.rand() < (Number.isFinite(p) ? p : 0.2);
  }

  /** Seconds between one burst and the next. */
  burstGap() {
    const q = this.data.bursts?.gap;
    return q ? Math.max(0.05, drawQuantile(q, this.rand())) : 0.2;
  }

  /**
   * The chance a fight at this range is fought ADAD: a tap, a tap of the
   * strafe key across the line to you, the stop, the next tap, the strafe
   * back. The library's rate for the range (and, with only your head in
   * sight, its head-fight rate), its own habit on top, and never under the
   * floor the request set for the fights it pays in: range, and heads.
   */
  adadFight(dist, headOnly = false) {
    const a = this.data.adad;
    const b = bandOf(Math.max(0, dist || 0), a?.dists || ADAD_DISTS);
    let p = Number.isFinite(a?.fight?.[b]) ? a.fight[b] : ADAD_FALLBACK[b];
    if (headOnly && a?.body > 0 && a?.head > 0 && (a.headN || 0) >= 40) p *= a.head / a.body;
    p *= this.traits.adad || 1;
    const floor = Math.max(ADAD_FLOOR[b] ?? 0, headOnly ? ADAD_FLOOR_HEAD : 0) * Math.min(1.2, this.traits.adad || 1);
    return Math.max(0, Math.min(0.95, Math.max(p, floor)));
  }

  /** One ADAD strafe: how fast across it lets go of the key (share of run speed), and the chance it goes the other way from the last. */
  adadStrafe() {
    const a = this.data.adad;
    const peak = drawQuantile(a?.peak, 0.1 + 0.8 * this.rand());
    return {
      peak: Number.isFinite(peak) ? Math.max(0.3, Math.min(0.95, peak)) : 0.6,
      reverse: Math.max(ADAD_REVERSE_MIN, Number.isFinite(a?.reverse) ? a.reverse : 0)
    };
  }

  /** Bullets in one tap at this range: one, or two, as the library's 1-2 bullet bursts went. */
  tap(dist) {
    const b = this.data.bursts;
    const h = b?.len?.[bandOf(dist, b.dists || [])];
    const one = h && h[0] + h[1] > 0 ? h[0] / (h[0] + h[1]) : 0.75;
    return this.rand() < one ? 1 : 2;
  }
}
