// ---------------------------------------------------------------------------
// src/cs3d/duelBrain.fixture.js
// A brain table for tests, shaped like src/cs3d/duelBrainData.js but with
// plain numbers, so a test of how the bot USES its brain does not move every
// time the library is walked again. Tests of what the library says read the
// real table.
// ---------------------------------------------------------------------------

/** 21 quantiles evenly from `a` to `b`. */
export function evenQuantiles(a, b) {
  return Array.from({ length: 21 }, (_, i) => Math.round((a + ((b - a) * i) / 20) * 1000) / 1000);
}

/** A first-shot crosshair cell: `n` real-looking shots spread `w` units around (0, `up`). */
function cell(n, w, up, seed) {
  let a = seed;
  const r = () => {
    a = (a * 16807) % 2147483647;
    return a / 2147483647;
  };
  const out = [];
  for (let i = 0; i < n; i++) out.push([Math.round((r() - 0.5) * 2 * w * 10) / 10, Math.round((up + (r() - 0.5) * 2 * w) * 10) / 10]);
  return out;
}

export function testBrainData(over = {}) {
  return {
    version: 1,
    reaction: {
      angles: [3, 8, 20],
      rifle: [evenQuantiles(0.12, 0.6), evenQuantiles(0.18, 0.7), evenQuantiles(0.25, 0.85), evenQuantiles(0.35, 1.1)],
      awp: [evenQuantiles(0.15, 0.7), evenQuantiles(0.2, 0.8), evenQuantiles(0.3, 0.95), evenQuantiles(0.4, 1.2)]
    },
    aim: {
      // Per angle band [quick, normal]: a shot inside `quick` lands wider.
      angles: [3, 8, 20],
      quick: 0.22,
      cells: [
        [cell(80, 14, -6, 7), cell(80, 9, -5, 37)],
        [cell(80, 18, -6, 11), cell(80, 11, -5, 41)],
        [cell(80, 26, -6, 13), cell(80, 14, -5, 43)],
        [cell(80, 30, -6, 17), cell(80, 18, -5, 47)]
      ],
      awp: [cell(40, 12, 0, 19), cell(40, 10, 0, 23), cell(40, 7, 0, 29), cell(40, 5, 0, 31)]
    },
    move: {
      peeker: evenQuantiles(0, 0.8),
      holder: evenQuantiles(0, 0.5),
      both: evenQuantiles(0, 0.7),
      none: evenQuantiles(0, 0.4)
    },
    glimpse: { durs: [0.1, 0.2, 0.3], n: [100, 100, 100, 100], fire: [0.2, 0.3, 0.4, 0.5], after: [0.7, 0.5, 0.35, 0.25], hit: [0.1, 0.15, 0.2, 0.25], shoulder: { n: 50, fire: 0.25 } },
    follow: { errRatio: 1.1, t1Ratio: 1.15, errHit: 1.6, errHitSoon: 2.2, soon: 0.5 },
    peek: {
      rifleVrifle: { n: 1000, pre: [0.55, 0.3, 0.1, 0.05], jiggle: 0.4, wide: 0.5 },
      rifleVawp: { n: 200, pre: [0.4, 0.35, 0.15, 0.1], jiggle: 0.2, wide: 0.3 },
      awpVrifle: { n: 200, pre: [0.5, 0.3, 0.15, 0.05], jiggle: 0.5, wide: 0.3 },
      awpVawp: { n: 50, pre: [0.4, 0.4, 0.15, 0.05], jiggle: 0.5, wide: 0.2 },
      past: { wide: evenQuantiles(48, 200), tight: evenQuantiles(4, 46) },
      out: { jiggle: evenQuantiles(0.15, 0.8), shoulder: evenQuantiles(0.08, 0.5) }
    },
    bursts: {
      dists: [500, 1000, 1600],
      len: [
        [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.05, 0.05, 0.05, 0.05, 0.0, 0.0, 0.0],
        [0.2, 0.2, 0.2, 0.15, 0.1, 0.1, 0.05, 0, 0, 0, 0, 0, 0, 0, 0],
        [0.45, 0.35, 0.15, 0.05, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        [0.7, 0.3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
      ],
      crouch: [0.4, 0.25, 0.15, 0.1],
      gap: evenQuantiles(0.2, 0.6)
    },
    adad: {
      dists: [500, 1000, 1600],
      gap: [0.2, 0.45, 0.55, 0.5],
      gapN: [100, 400, 300, 200],
      fight: [0.05, 0.25, 0.45, 0.6],
      fightN: [40, 160, 120, 80],
      head: 0.6,
      body: 0.4,
      headN: 120,
      reverse: 0.85,
      peak: evenQuantiles(0.4, 0.8),
      time: evenQuantiles(0.2, 0.5),
      tapShare: 0.45
    },
    globals: { t1: 0.3, err: 10, moving: 0.3, burst: 2.5, style: { wide: 0.3, tight: 0.3, jiggle: 0.15, shoulder: 0.25 } },
    profileFields: ['react', 'err', 'moving', 'wide', 'tight', 'jiggle', 'shoulder', 'burst', 'adad', 'n'],
    profiles: {},
    ...over
  };
}
