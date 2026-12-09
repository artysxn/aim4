// node src/cs3d/duelBrain.test.js
import assert from 'node:assert/strict';
import { DuelBrain, brainKey, drawQuantile, cdfQuantile, ADAD_FLOOR, ADAD_FLOOR_HEAD, PRE_KNOWN, PRE_DARK } from './duelBrain.js';
import { DUEL_BRAIN_DATA } from './duelBrainData.js';
import { testBrainData, evenQuantiles } from './duelBrain.fixture.js';

function rng(seed = 7) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sorted = (a) => a.slice().sort((x, y) => x - y);
const at = (a, p) => sorted(a)[Math.floor(p * (a.length - 1))];

// ---- quantile tables ------------------------------------------------------------
{
  const q = evenQuantiles(0, 1);
  assert.equal(drawQuantile(q, 0), 0);
  assert.equal(drawQuantile(q, 1), 1);
  assert.ok(Math.abs(drawQuantile(q, 0.37) - 0.37) < 1e-9, 'in between points');
  assert.ok(Math.abs(cdfQuantile(q, 0.37) - 0.37) < 1e-9, 'and back');
  assert.equal(cdfQuantile(q, -1), 0);
  assert.equal(cdfQuantile(q, 2), 1);
  const steps = [0, 0, 0.1, 0.2, 0.2, 0.2, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
  for (const v of [0.05, 0.2, 0.55, 0.95]) assert.ok(Math.abs(drawQuantile(steps, cdfQuantile(steps, v)) - v) < 1e-9, `round trip at ${v}`);
}

// ---- names are never stored -----------------------------------------------------------
{
  assert.equal(brainKey('s1mple'), brainKey('  S1MPLE '), 'case and spaces do not matter');
  assert.notEqual(brainKey('s1mple'), brainKey('s1mpIe'));
  assert.match(brainKey('anyone'), /^\d+$/, 'decimal: a number to the i18n extractor, not a word');
  for (const k of Object.keys(DUEL_BRAIN_DATA.profiles || {})) assert.match(k, /^\d{1,10}$/, `profile keys are hashes (${k})`);
}

// ---- the reaction delay: a distribution, by how far off the crosshair was -----------------
{
  const data = testBrainData();
  const b = new DuelBrain({ data, rand: rng(1) });
  for (let band = 0; band < 4; band++) {
    const angle = [1, 5, 12, 40][band];
    const draws = Array.from({ length: 4000 }, () => b.firstShot(angle));
    const q = data.reaction.rifle[band];
    for (const p of [0.1, 0.5, 0.9]) {
      const want = drawQuantile(q, p);
      assert.ok(Math.abs(at(draws, p) - want) < 0.03, `band ${band} p${p * 100}: ${at(draws, p).toFixed(3)} vs ${want}`);
    }
  }
  // Not one number: a spread, like people.
  const draws = Array.from({ length: 2000 }, () => b.firstShot(1));
  assert.ok(at(draws, 0.9) - at(draws, 0.1) > 0.3, 'answers vary from one sight to the next');
  // A slower player's brain is slower all the way through.
  const slow = new DuelBrain({ data, rand: rng(2), profile: [1.3, 1, 0.3, 0.3, 0.3, 0.15, 0.25, 1, 1, 50] });
  const slowDraws = Array.from({ length: 2000 }, () => slow.firstShot(1));
  assert.ok(Math.abs(at(slowDraws, 0.5) / at(draws, 0.5) - 1.3) < 0.08, 'a profile scales it');
  // An AWP's own table.
  const awp = new DuelBrain({ data, awp: true, rand: rng(3) });
  const awpDraws = Array.from({ length: 2000 }, () => awp.firstShot(1));
  assert.ok(at(awpDraws, 0.5) > at(draws, 0.5) + 0.02, 'the AWP table is read for an AWP');
}

// ---- the first bullet: quicker is wider --------------------------------------------------
{
  const data = testBrainData();
  const b = new DuelBrain({ data, rand: rng(4) });
  // Spread around the cell's own height, so it is the scatter that is compared.
  const spread = (t1, angle = 0) => at(Array.from({ length: 2000 }, () => {
    const a = b.firstAim(t1, angle);
    return Math.hypot(a.lead, a.up + 5.5);
  }), 0.5);
  const quick = spread(0.15);
  const slow = spread(0.6);
  assert.ok(quick > slow * 1.3, `a quick first bullet is wider (${quick.toFixed(1)} u against ${slow.toFixed(1)} u)`);
  assert.ok(spread(0.6, 30) > slow * 1.5, 'a long flick lands wider');
  const wide = new DuelBrain({ data, rand: rng(5), profile: [1, 1.5, 0.3, 0.3, 0.3, 0.15, 0.25, 1, 1, 50] });
  const w = at(Array.from({ length: 2000 }, () => {
    const a = wide.firstAim(0.6);
    return Math.hypot(a.lead, a.up);
  }), 0.5);
  const plainW = at(Array.from({ length: 2000 }, () => {
    const a = b.firstAim(0.6);
    return Math.hypot(a.lead, a.up);
  }), 0.5);
  assert.ok(Math.abs(w / plainW - 1.5) < 0.2, `a looser player's are wider by their own (${(w / plainW).toFixed(2)})`);
}

// ---- firing while moving: how often, per player ---------------------------------------------
{
  const data = testBrainData();
  const share = (brain, role) => {
    let n = 0;
    for (let i = 0; i < 4000; i++) if (brain.shootSpeed(role) > 0.34) n++;
    return n / 4000;
  };
  const plain = new DuelBrain({ data, rand: rng(6) });
  // The table: a peeker shoots over 0.34 of run speed 57% of the time (even 0..0.8).
  assert.ok(Math.abs(share(plain, 'peeker') - (1 - 0.34 / 0.8)) < 0.03, 'as often as the table');
  assert.ok(share(plain, 'peeker') > share(plain, 'none'), 'more on the move when it is the one moving');
  const runner = new DuelBrain({ data, rand: rng(7), profile: [1, 1, 0.6, 0.3, 0.3, 0.15, 0.25, 1, 1, 50] });
  const stopper = new DuelBrain({ data, rand: rng(8), profile: [1, 1, 0.08, 0.3, 0.3, 0.15, 0.25, 1, 1, 50] });
  assert.ok(share(runner, 'peeker') > share(plain, 'peeker') + 0.1, 'a player who shoots moving does it more');
  assert.ok(share(stopper, 'peeker') < share(plain, 'peeker') - 0.2, 'one who stops first does it less');
}

// ---- glimpses: it fires at one as often as people, after it is gone as often ----------------
{
  const data = testBrainData();
  const b = new DuelBrain({ data, rand: rng(9) });
  const rand = rng(10);
  for (const [band, seen] of [[0, 0.06], [1, 0.15], [2, 0.25], [3, 0.35]]) {
    let after = 0;
    const N = 6000;
    for (let i = 0; i < N; i++) {
      const t1 = b.firstShot(2);
      if (t1 <= seen) continue;
      if (rand() < b.commitChance(seen, t1, 2)) after++;
    }
    const want = data.glimpse.fire[band] * data.glimpse.after[band];
    assert.ok(Math.abs(after / N - want) < want * 0.15 + 0.01, `fired after a ${seen} s glimpse had gone: ${(after / N).toFixed(3)} vs ${want.toFixed(3)}`);
  }
  assert.equal(b.commitChance(1.2, 1.5, 2), 0, 'a long look is not a glimpse');
  assert.equal(b.commitChance(0.1, 0.9, 2), 0, 'a shot planned long after you went is let go');
  const r = b.rattle();
  assert.equal(r.err, 1.6, 'rattled: wider by the table (the hits it loses, not its crosshair)');
  assert.equal(r.errSoon, 2.2, 'wider still when the next look comes soon');
  assert.equal(r.soon, 0.5);
  assert.equal(r.time, 1.15, 'and slower');
}

// ---- peeks: the mix ----------------------------------------------------------------------------
{
  const data = testBrainData();
  const b = new DuelBrain({ data, rand: rng(11) });
  const N = 6000;
  const count = [0, 0, 0, 0, 0];
  let jig = 0;
  let pre = 0;
  let wide = 0;
  for (let i = 0; i < N; i++) {
    const p = b.peekPlan(false);
    count[p.count]++;
    if (p.count) {
      pre++;
      if (p.pre === 'jiggle') jig++;
    }
    if (p.final === 'wide') wide++;
    assert.ok(p.past > 0 && p.past <= 200, 'past the edge, within the table');
  }
  // A brain with the table's own taste (no profile, globals) does the table.
  const row = data.peek.rifleVrifle;
  assert.ok(Math.abs(count[0] / N - row.pre[0]) < 0.03, `straight in: ${(count[0] / N).toFixed(3)} vs ${row.pre[0]}`);
  assert.ok(Math.abs(jig / pre - (row.jiggle + 0.15 / 0.4) / 2) < 0.04, `jiggle shots among the first peeks: ${(jig / pre).toFixed(3)}`);
  assert.ok(Math.abs(wide / N - (row.wide + 0.5) / 2) < 0.03, `wide swings: ${(wide / N).toFixed(3)}`);
  // Against an AWP the table says more jiggling first.
  let preAwp = 0;
  for (let i = 0; i < N; i++) if (b.peekPlan(true).count) preAwp++;
  assert.ok(preAwp / N > pre / N + 0.08, `more jiggles against an AWP (${(preAwp / N).toFixed(2)} vs ${(pre / N).toFixed(2)})`);
  // A player who loves a wide swing does more of them.
  const swinger = new DuelBrain({ data, rand: rng(12), profile: [1, 1, 0.3, 0.7, 0.1, 0.1, 0.1, 1, 1, 50] });
  let sw = 0;
  let swPre = 0;
  for (let i = 0; i < N; i++) {
    const p = swinger.peekPlan(false);
    if (p.final === 'wide') sw++;
    if (p.count) swPre++;
  }
  assert.ok(sw / N > wide / N + 0.15, 'a swinger swings wide more');
  assert.ok(swPre / N < pre / N, 'and jiggles first less');
}

// ---- bursts by range -----------------------------------------------------------------------------
{
  const data = testBrainData();
  const b = new DuelBrain({ data, rand: rng(13) });
  const mean = (d) => Array.from({ length: 3000 }, () => b.burst(d)).reduce((n, v) => n + v, 0) / 3000;
  assert.ok(mean(300) > mean(800) && mean(800) > mean(1300) && mean(1300) >= mean(2000), 'longer bursts up close');
  assert.ok(Math.max(...Array.from({ length: 2000 }, () => b.burst(2000))) <= 2, 'far away it taps');
}

// ---- ADAD: how often a fight is taps with a strafe between, how hard, which way ---------------------------
{
  const data = testBrainData();
  const a = data.adad;
  const b = new DuelBrain({ data, rand: rng(16), profile: [1, 1, 0.3, 0.3, 0.3, 0.15, 0.25, 1, 1, 50] });
  // The table's rate for the range, and never under the floor asked for at range and on heads.
  for (const [dist, band] of [[300, 0], [700, 1], [1300, 2], [2000, 3]]) {
    const want = Math.max(a.fight[band], ADAD_FLOOR[band]);
    assert.ok(Math.abs(b.adadFight(dist) - want) < 1e-9, `${dist} u: ${b.adadFight(dist)} against ${want}`);
  }
  assert.ok(b.adadFight(2000) > b.adadFight(700) && b.adadFight(700) > b.adadFight(300), 'more of it the further off');
  // Only your head in sight: the table's head-fight rate (x head/body), at least the head floor.
  const head = b.adadFight(700, true);
  assert.ok(Math.abs(head - Math.max(a.fight[1] * (a.head / a.body), ADAD_FLOOR[1], ADAD_FLOOR_HEAD)) < 1e-9, `a head fight: ${head}`);
  assert.ok(head > b.adadFight(700), 'more of it in a head fight');
  // Its own habit: a player who strafes between taps twice as much as everyone.
  const adader = new DuelBrain({ data, rand: rng(17), profile: [1, 1, 0.3, 0.3, 0.3, 0.15, 0.25, 1, 2, 50] });
  assert.ok(adader.adadFight(700) > b.adadFight(700) * 1.5, 'an ADAD player does more of it');
  // Without a table (an older brain file) it still has rates, the floors included.
  const bare = new DuelBrain({ data: testBrainData({ adad: undefined }), rand: rng(18) });
  assert.ok(bare.adadFight(1300) >= ADAD_FLOOR[2] && bare.adadFight(300) < bare.adadFight(1300), 'fallback rates');
  // The strafe: as hard as the table's (the middle 80% of it), the other way as often.
  const st = Array.from({ length: 2000 }, () => b.adadStrafe());
  const peaks = st.map((s) => s.peak);
  assert.ok(at(peaks, 0.02) >= drawQuantile(a.peak, 0.1) - 1e-9 && at(peaks, 0.98) <= drawQuantile(a.peak, 0.9) + 1e-9, 'peak speeds from the table');
  assert.equal(st[0].reverse, a.reverse);
  // A tap is one bullet or two, as the 1-2 bullet bursts were at that range.
  const ones = (d) => Array.from({ length: 4000 }, () => b.tap(d)).filter((n) => n === 1).length / 4000;
  const h = data.bursts.len[2];
  assert.ok(Math.abs(ones(1300) - h[0] / (h[0] + h[1])) < 0.03, `one-bullet taps at 1300: ${ones(1300).toFixed(3)}`);
  assert.ok(Array.from({ length: 500 }, () => b.tap(300)).every((n) => n === 1 || n === 2), 'a tap is one or two');
}

// ---- jiggles first: more when you know about where it is, fewer when you have lost it -----------------------
{
  const data = testBrainData();
  const b = new DuelBrain({ data, rand: rng(19) });
  const N = 6000;
  const share = (known) => Array.from({ length: N }, () => b.peekPlan(false, { known })).filter((p) => p.count).length / N;
  const lib = share(undefined);
  const known = share(true);
  const dark = share(false);
  assert.ok(Math.abs(known - Math.min(1, lib * PRE_KNOWN)) < 0.03, `known: ${known.toFixed(3)} against ${(lib * PRE_KNOWN).toFixed(3)}`);
  assert.ok(Math.abs(dark - lib * PRE_DARK) < 0.03, `unseen: ${dark.toFixed(3)} against ${(lib * PRE_DARK).toFixed(3)}`);
}

// ---- the real table, as written by scripts/duel-brains.mjs -------------------------------------------
if ((DUEL_BRAIN_DATA.version || 0) >= 1) {
  const d = DUEL_BRAIN_DATA;
  for (const cls of ['rifle', 'awp']) {
    assert.equal(d.reaction[cls].length, d.reaction.angles.length + 1, `${cls}: a row per angle band`);
    for (const row of d.reaction[cls]) {
      assert.equal(row.length, 21);
      for (let i = 1; i < 21; i++) assert.ok(row[i] >= row[i - 1], 'quantiles never go down');
    }
  }
  // The further off the crosshair, the later the first shot, as people are.
  const med = d.reaction.rifle.map((r) => r[10]);
  assert.ok(med[0] < med[med.length - 1], `slower from further off (${med.join(' ')})`);
  for (const band of d.aim.cells) for (const c of band) assert.ok(c.length >= 20, 'every first-bullet cell has real shots in it');
  for (const c of d.aim.awp) assert.ok(c.length >= 10, 'every AWP cell has real shots in it');
  assert.ok(Object.keys(d.profiles).length >= 20, 'enough players for bots to differ');
  // Bots differ: two random brains answer at different paces.
  const a = new DuelBrain({ rand: rng(14) });
  const b = new DuelBrain({ rand: rng(15) });
  const pace = (br) => at(Array.from({ length: 1500 }, () => br.firstShot(1)), 0.5);
  assert.notEqual(pace(a).toFixed(3), pace(b).toFixed(3), 'two bots, two paces');
} else {
  console.log('duelBrain.test.js: no brain data written yet, the library checks skipped');
}

console.log('duelBrain.test.js ok');
