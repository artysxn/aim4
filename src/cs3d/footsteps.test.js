// Run: node src/cs3d/footsteps.test.js

import assert from 'node:assert/strict';
import { StepClock, STEP_MIN_SPEED, STEP_UNITS, STRIDE_JITTER, seedOf, unit, landVolume } from './footsteps.js';

const DT = 1 / 64;

/** Footfall times (demo seconds) for one clock run at `speed` for `seconds`. */
function run(clock, speed, seconds, start = 0) {
  const times = [];
  const out = [];
  let t = start;
  const frames = Math.round(seconds / DT);
  for (let i = 0; i < frames; i++) {
    t += DT;
    for (const back of clock.advance(speed, DT, false, out)) times.push(t - back);
  }
  return times;
}

// unit() is in [0, 1) and spreads.
{
  let lo = 1;
  let hi = 0;
  for (let n = 0; n < 2000; n++) {
    const u = unit(12345, n);
    assert.ok(u >= 0 && u < 1);
    lo = Math.min(lo, u);
    hi = Math.max(hi, u);
  }
  assert.ok(lo < 0.01 && hi > 0.99, 'covers the range');
}

// Cadence follows the ground covered: 250 u/s for 10 s is about 2500/95 steps.
{
  const times = run(new StepClock(seedOf('a')), 250, 10);
  const expected = (250 * 10) / STEP_UNITS;
  assert.ok(Math.abs(times.length - expected) <= 2, `${times.length} steps, ~${expected.toFixed(1)} expected`);
  // Every gap is one stride at this speed, within the jitter.
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    assert.ok(gap >= (STEP_UNITS * (1 - STRIDE_JITTER)) / 250 - 1e-9, `gap ${gap}`);
    assert.ok(gap <= (STEP_UNITS * (1 + STRIDE_JITTER)) / 250 + 1e-9, `gap ${gap}`);
  }
}

// A step lands at its own moment inside the frame, not on the frame boundary.
{
  const times = run(new StepClock(seedOf('b')), 250, 5);
  const offGrid = times.filter((t) => Math.abs(t / DT - Math.round(t / DT)) > 0.05).length;
  assert.ok(offGrid > times.length / 2, 'most steps fall between frames');
}

// Walking, crouching or standing makes no steps, and stopping resets the phase.
{
  const c = new StepClock(seedOf('c'));
  assert.equal(run(c, STEP_MIN_SPEED - 1, 3).length, 0, 'a walk is silent');
  const out = [];
  c.advance(250, DT, true, out);
  assert.equal(out.length, 0, 'quiet is silent');
  assert.equal(c.left, null, 'quiet stops the clock');
}

// The point of it: four players leaving spawn on the same tick at the same
// speed do not step together. Count footfalls of different players that land
// within 15 ms of each other (what the ear hears as one stomp).
{
  const clocks = ['p1', 'p2', 'p3', 'p4'].map((id) => new StepClock(seedOf(`${id}|round`)));
  const all = clocks.map((c) => run(c, 250, 4));
  let together = 0;
  let total = 0;
  for (let a = 0; a < all.length; a++) {
    for (const t of all[a]) {
      total++;
      for (let b = 0; b < all.length; b++) {
        if (b !== a && all[b].some((u) => Math.abs(u - t) < 0.015)) {
          together++;
          break;
        }
      }
    }
  }
  assert.ok(together / total < 0.3, `${together} of ${total} steps coincide`);
  // And the first steps after setting off are spread, not one instant.
  const firsts = all.map((t) => t[0]).sort((x, y) => x - y);
  assert.ok(firsts[3] - firsts[0] > 0.05, `first steps spread over ${(firsts[3] - firsts[0]).toFixed(3)} s`);
}

// Same seed, same steps: a replay sounds the same every time.
{
  const a = run(new StepClock(seedOf('same')), 240, 3);
  const b = run(new StepClock(seedOf('same')), 240, 3);
  assert.deepEqual(a, b);
}

// Landings: the game's volume steps.
{
  assert.equal(landVolume(150), 0, 'a small drop is silent');
  assert.equal(landVolume(NaN), 0);
  assert.equal(landVolume(250), 0.5);
  assert.equal(landVolume(301), 0.85, 'a standing jump');
  assert.equal(landVolume(700), 1, 'a long fall');
}

console.log('footsteps: ok');
