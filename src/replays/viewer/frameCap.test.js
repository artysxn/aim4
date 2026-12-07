// Run: node src/replays/viewer/frameCap.test.js
//
// The 3D view's FPS cap: drawn frames per second against the display's rate,
// with the jitter real frame times have.

import assert from 'node:assert/strict';
import { FPS_CAPS, capOf, createFrameCap } from './frameCap.js';

assert.equal(capOf(undefined), 0);
assert.equal(capOf('0'), 0);
assert.equal(capOf(-5), 0);
assert.equal(capOf('abc'), 0);
assert.equal(capOf(60), 60);
assert.equal(capOf('144'), 144);
assert.equal(capOf(70), 60, 'snapped to the nearest choice');
assert.equal(capOf(1000), 240);
assert.equal(capOf(5), 30);
for (const c of FPS_CAPS) assert.equal(capOf(c), c);

/** Drawn frames per second over `seconds` on a `hz` display, frame times off by up to `jitter` ms. */
function drawnFps(hz, cap, { seconds = 10, jitter = 0, seed = 1 } = {}) {
  const fc = createFrameCap();
  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const frames = Math.round(hz * seconds);
  let drawn = 0;
  for (let i = 0; i < frames; i++) {
    const now = 1000 + (i * 1000) / hz + rand() * jitter;
    if (fc.due(now, cap)) drawn++;
  }
  return drawn / seconds;
}

const near = (got, want, tol, msg) => assert.ok(Math.abs(got - want) <= tol, `${msg}: ${got} vs ${want}`);

near(drawnFps(144, 0), 144, 0.2, 'no cap draws every frame');
near(drawnFps(144, 60), 60, 0.5, '60 on a 144 Hz display');
near(drawnFps(144, 120), 120, 0.5, '120 on a 144 Hz display');
near(drawnFps(240, 144), 144, 0.5, '144 on a 240 Hz display');
near(drawnFps(60, 30), 30, 0.2, '30 on a 60 Hz display');
near(drawnFps(60, 60, { jitter: 1.5 }), 60, 0.2, 'a cap at the display rate keeps every frame through jitter');
near(drawnFps(144, 144, { jitter: 0.8 }), 144, 0.3, '144 at 144 Hz through jitter');
near(drawnFps(165, 60, { jitter: 1 }), 60, 0.5, '60 on a 165 Hz display with jitter');
near(drawnFps(60, 240), 60, 0.2, 'a cap above the display rate changes nothing');

// After a stall (tab hidden, a long frame) the beat starts from now, not a burst of catch-up frames.
{
  const fc = createFrameCap();
  let drawn = 0;
  for (let i = 0; i < 144; i++) if (fc.due(i * (1000 / 144), 60)) drawn++;
  const after = [];
  for (let i = 0; i < 10; i++) after.push(fc.due(5000 + i * (1000 / 144), 60));
  assert.deepEqual(after.slice(0, 4), [true, false, false, true], 'one frame, then the beat again');
  near(drawn, 60, 1, 'first second');
}

console.log('frameCap: all assertions passed');
