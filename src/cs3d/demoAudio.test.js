// Run: node src/cs3d/demoAudio.test.js
//
// When the voices run out, a new sound takes the place of the faintest one
// already ringing instead of being dropped. Before, the 41st voice and every
// one after it were skipped until something finished, so in a firefight (a
// rifle is ten shots a second, two voices each, each ringing a second or two)
// shots and steps went missing.

// three/webgpu (pulled in through mapLoader.js) reads `self` at module scope.
globalThis.self ??= globalThis;
globalThis.window ??= globalThis;

const assert = (await import('node:assert/strict')).default;
const { DemoAudio } = await import('./demoAudio.js');

// ---- a fake audio graph: enough for _voice to build and start a voice ------

class Param {
  constructor(v = 0) {
    this.value = v;
    this.ramps = [];
  }
  setValueAtTime(v) {
    this.value = v;
  }
  linearRampToValueAtTime(v, t) {
    this.ramps.push([v, t]);
  }
  setTargetAtTime() {}
  cancelScheduledValues() {}
}
class Node {
  constructor(ctx) {
    this.ctx = ctx;
    this.gain = new Param(1);
  }
  connect(n) {
    return n;
  }
}
class Source extends Node {
  constructor(ctx) {
    super(ctx);
    this.playbackRate = new Param(1);
    this.stopAt = null;
    this.onended = null;
  }
  start(t) {
    this.startAt = t;
    this.ctx.started.push(this);
  }
  stop(t) {
    this.stopAt = t;
  }
}
class FakeContext {
  constructor() {
    this.currentTime = 0;
    this.started = [];
  }
  createBufferSource() {
    return new Source(this);
  }
  createGain() {
    return new Node(this);
  }
  createBiquadFilter() {
    return Object.assign(new Node(this), { frequency: new Param(), gain: new Param() });
  }
  createPanner() {
    return Object.assign(new Node(this), { positionX: new Param(), positionY: new Param(), positionZ: new Param() });
  }
}

function setup() {
  const a = new DemoAudio({ base: '/x' });
  a.ctx = new FakeContext();
  a.master = a.ctx.createGain();
  return a;
}
const voice = (gain) => ({ gain, rate: 1, delay: 0, offsetZ: 0, stereo: 1, stereoTime: null, occlusion: 0, occlusionFreq: 1, air: 0 });
const BUF = {};
/** Play `n` voices of this level at the listener, `dt` seconds apart. */
function playMany(a, n, level, dt = 0) {
  for (let i = 0; i < n; i++) {
    a._voice(BUF, voice(level), null, 0, 0);
    a.ctx.currentTime += dt;
  }
}

// Up to the limit nothing is touched.
{
  const a = setup();
  playMany(a, 64, 0.5, 0.01);
  assert.equal(a.voices, 64);
  assert.equal(a.ctx.started.filter((s) => s.stopAt != null).length, 0, 'nothing cut short below the limit');
}

// Past it, the newcomer plays and the oldest of equals gives way, faded, not cut.
{
  const a = setup();
  playMany(a, 64, 0.5, 0.01);
  const first = a.ctx.started[0];
  playMany(a, 1, 0.5);
  assert.equal(a.ctx.started.length, 65, 'the new voice started');
  assert.equal(a.voices, 64, 'still at the limit');
  assert.ok(first.stopAt != null, 'the oldest was stopped');
  assert.ok(first.stopAt > a.ctx.currentTime, 'after a fade, not on the spot');
  // Its fade is on its own gain, to zero.
  const fading = a._active.find((e) => e.src === first);
  assert.deepEqual(fading.gain.gain.ramps.at(-1)[0], 0);
}

// A firefight: a minute of rifles and steps never drops a fresh loud shot.
{
  const a = setup();
  let dropped = 0;
  for (let i = 0; i < 600; i++) {
    const before = a.ctx.started.length;
    a._voice(BUF, voice(0.6), null, 0, 0); // a near shot
    a._voice(BUF, voice(0.2), { x: 900, y: 0, z: 0 }, 900, 0); // its distant layer
    if (i % 3 === 0) a._voice(BUF, voice(0.3), { x: 200, y: 0, z: 0 }, 200, 0); // a step
    if (a.ctx.started.length === before) dropped++;
    a.ctx.currentTime += 0.05;
    // Nothing ends by itself in the fake; that is the worst case for the limit.
  }
  assert.equal(dropped, 0, 'every shot got a voice');
  assert.ok(a.voices <= 64);
}

// A sound fainter than everything still ringing is the one left out.
{
  const a = setup();
  playMany(a, 64, 0.8);
  const before = a.ctx.started.length;
  a._voice(BUF, voice(0.01), null, 0, 0);
  assert.equal(a.ctx.started.length, before, 'a faint sound does not cut a loud fresh one');
  // ...but once those have rung for a while, it gets a place.
  a.ctx.currentTime += 60;
  a._voice(BUF, voice(0.05), null, 0, 0);
  assert.equal(a.ctx.started.length, before + 1);
}

// The count follows voices that end by themselves, and ignores ones already stolen.
{
  const a = setup();
  playMany(a, 65, 0.5, 0.01);
  const stolen = a._active.find((e) => e.released);
  const live = a._active.find((e) => !e.released);
  stolen.src.onended();
  assert.equal(a.voices, 64, 'a stolen voice ending does not count twice');
  live.src.onended();
  assert.equal(a.voices, 63);
  assert.ok(!a._active.includes(stolen) && !a._active.includes(live));
}

// Bullet impacts: the surface's own event, at the hit, with the event's block
// window (Concrete.BulletImpact: 0.1 s, 20 units).
{
  const a = setup();
  a.ctx.state = 'running';
  a.state = 'ready';
  const impact = (files) => ({ files, children: [], volume: 1, pitch: 1, mixgroup: 'BulletImpacts', block: [0.1, 20], curve: [[40, 1], [219.4, 0.332], [600, 0]] });
  a.manifest = {
    mix: { BulletImpacts: 0.3 },
    impacts: { default: 'Default.BulletImpact', concrete: 'Concrete.BulletImpact', audioblocker: '' },
    events: {
      'Default.BulletImpact': impact(['physics/default.m4a']),
      'Concrete.BulletImpact': impact(['physics/concrete.m4a'])
    }
  };
  a.buffers.set('physics/default.m4a', BUF);
  a.buffers.set('physics/concrete.m4a', BUF);
  const near = { x: 100, y: 0, z: 0 };

  a.impact('concrete', near);
  assert.equal(a.ctx.started.length, 1, 'an impact 100 units off is heard');
  a.impact('concrete', { x: 110, y: 0, z: 0 });
  assert.equal(a.ctx.started.length, 1, 'a second crack 10 units away inside 0.1 s is blocked');
  a.impact('concrete', { x: 160, y: 0, z: 0 });
  assert.equal(a.ctx.started.length, 2, 'one 60 units away is its own sound');
  a.impact('wood_crate_unknown', { x: 110, y: 0, z: 0 });
  assert.equal(a.ctx.started.length, 3, 'a different event is not blocked, and an unknown surface plays the default');
  a.ctx.currentTime += 0.11;
  a.impact('concrete', near);
  assert.equal(a.ctx.started.length, 4, 'after the block window the same spot plays again');
  a.impact('audioblocker', near);
  assert.equal(a.ctx.started.length, 4, 'a surface the game leaves silent stays silent');
  a.impact('concrete', { x: 700, y: 0, z: 0 });
  assert.equal(a.ctx.started.length, 4, 'past 600 units the curve is at zero');
  a.manifest.impacts = undefined;
  a.impact('concrete', { x: 300, y: 0, z: 0 });
  assert.equal(a.ctx.started.length, 4, 'an older pack has no impacts and plays nothing');
}

console.log('demoAudio: ok');
