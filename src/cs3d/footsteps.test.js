// Run: node src/cs3d/footsteps.test.js

import assert from 'node:assert/strict';
import { StepClock, GameStepTimer, STEP_MIN_SPEED, STEP_UNITS, STRIDE_JITTER, seedOf, unit, landVolume } from './footsteps.js';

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

// ---- the game's own timer (GameStepTimer) --------------------------------------
{
  /** Footfall times for a list of [seconds, state] stretches, at any frame rate. */
  const play = (timer, stretches, hz = 64) => {
    const times = [];
    const out = [];
    const dt = 1 / hz;
    let t = 0;
    for (const [seconds, state] of stretches) {
      const frames = Math.round(seconds * hz);
      for (let i = 0; i < frames; i++) {
        t += dt;
        for (const back of timer.advance({ ...state, dt }, out)) times.push(t - back);
      }
    }
    return times;
  };
  const gaps = (times) => times.slice(1).map((t, i) => t - times[i]);
  const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;
  const still = { speed: 0, onGround: true };

  // A knife run (250): 300 ms, which is 20 ticks. An AK run (215) is under
  // run speed: 400 ms, 26 ticks.
  const knife = play(new GameStepTimer(), [[0.2, still], [3, { speed: 250, onGround: true }]]);
  assert.ok(gaps(knife).every((g) => near(g, 20 / 64)), `knife gaps ${gaps(knife).slice(0, 3)}`);
  const ak = play(new GameStepTimer(), [[0.2, still], [3, { speed: 215, onGround: true }]]);
  assert.ok(gaps(ak).every((g) => near(g, 26 / 64)), `ak gaps ${gaps(ak).slice(0, 3)}`);
  // From a standstill the first step is a full beat after you get going.
  assert.ok(near(knife[0], 0.2 + 20 / 64, 1 / 64 + 1e-6), `first step at ${knife[0]}`);

  // The beat does not depend on the frame rate.
  for (const hz of [60, 144, 240]) {
    const g = gaps(play(new GameStepTimer(), [[0.2, still], [3, { speed: 250, onGround: true }]], hz));
    assert.ok(g.every((x) => near(x, 20 / 64, 1e-6)), `${hz} Hz gaps ${g.slice(0, 3)}`);
  }

  // Walking and crouch-walking are silent, whatever the speed.
  assert.equal(play(new GameStepTimer(), [[2, { speed: 130, onGround: true }]]).length, 0);
  assert.equal(play(new GameStepTimer(), [[2, { speed: 250, onGround: true, walking: true }]]).length, 0);

  // A counter-strafe does not start the beat over: slowing under the limit
  // only holds the timer, so the next step is 300 ms of RUNNING after the last.
  const strafe = play(new GameStepTimer(), [
    [0.2, still],
    [0.5, { speed: 250, onGround: true }],
    [0.1, { speed: 60, onGround: true }],
    [1, { speed: 250, onGround: true }]
  ]);
  const hold = gaps(strafe).find((g) => g > 0.35);
  assert.ok(near(hold, 20 / 64 + 0.1, 1 / 64 + 1e-6), `gap over the pause ${hold}`);
  // A full stop does.
  const stop = play(new GameStepTimer(), [
    [0.2, still],
    [0.5, { speed: 250, onGround: true }],
    [0.1, still],
    [1, { speed: 250, onGround: true }]
  ]);
  const afterStop = stop.find((t) => t > 0.8);
  assert.ok(near(afterStop, 0.8 + 20 / 64, 1 / 64 + 1e-6), `after a stop ${afterStop}`);

  // In the air the timer runs but nothing plays; the step comes on the ground.
  const air = play(new GameStepTimer(), [[0.2, still], [1, { speed: 250, onGround: false }], [0.2, { speed: 250, onGround: true }]]);
  // (0.2 s is 13 frames here, so the ground comes back on frame 78.)
  assert.ok(air.length >= 1 && near(air[0], 78 / 64, 1e-6), `air ${air}`);
  // A heard landing pushes the next one 400 ms out.
  const t = new GameStepTimer();
  play(t, [[0.2, still], [1, { speed: 250, onGround: false }]]);
  t.landed();
  const landed = play(t, [[1, { speed: 250, onGround: true }]]);
  assert.ok(near(landed[0], 26 / 64, 1e-6), `after landing ${landed[0]}`);

  // Crouched adds 100 ms; dead or frozen runs nothing.
  const duck = gaps(play(new GameStepTimer(), [[0.2, still], [3, { speed: 250, onGround: true, ducking: true }]]));
  assert.ok(duck.every((g) => near(g, 26 / 64)), `duck gaps ${duck.slice(0, 3)}`);
  assert.equal(play(new GameStepTimer(), [[2, { speed: 250, onGround: true, off: true }]]).length, 0);
}

console.log('footsteps: ok');
