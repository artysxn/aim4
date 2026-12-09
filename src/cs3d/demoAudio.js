// ---------------------------------------------------------------------------
// src/cs3d/demoAudio.js
// Sound for a replay in the 3D viewer: gunshots, bullet impacts, scopes,
// grenades, the bomb and footsteps, placed in the world and heard from
// wherever the camera is.
//
// Every sound is the game's own. `npm run cs3d:sounds` pulls the samples and
// the sound-event tables out of the CS2 install into the `sounds` pack, and
// this plays them the way those tables say to: a random sample from the
// event's list, at its volume and pitch range, with loudness read off its
// distance curve, together with its child events (a rifle's distant layer is
// a separate sample that fades IN as the near one fades out). The arithmetic
// is in soundEvents.js; this file is loading, decoding and Web Audio.
//
// With no pack there is no sound. Nothing is synthesised to stand in for it.
//
// A demo is not played in real time, so every call is "this happened now",
// optionally with a delay: the viewer learns of an event on the frame after it
// happened, and passes how far into that frame it fell, so two footsteps a few
// milliseconds apart stay a few milliseconds apart instead of landing together
// on the frame clock. The viewer only reports events it crossed going forward
// at a watchable speed; a seek or a rewind makes no sound.
//
// While the timeline is being dragged everything plays at SCRUB_LEVEL: what is
// already ringing is turned down, and what starts during the drag stays down.
//
// Positions are in the viewer's scene space: game units, y up. An event's
// height offset (60 for a muzzle, 20 for a footstep) is added here, so callers
// pass the player's feet.
// ---------------------------------------------------------------------------

import { assetBase } from './mapLoader.js';
import { packFetch } from './packFetch.js';
import { airAbsorption, curveGain, eventFiles, hurtEvent, impactEvent, occlusionBands, resolveVoices, shotEvent } from './soundEvents.js';

/**
 * Overall level before the user's volume. The game's own mix groups already
 * sit well under 1 (weapons 0.6), so this is headroom for a limiter, not a
 * balance between sounds: that comes from the pack.
 */
const MASTER = 0.9;
/**
 * Voices alive at once. A shot is two (near and distant), each rings for a
 * second or two, and a rifle fires ten a second: two players spraying at 1x
 * fill 40. Past this a new sound takes the place of the faintest one already
 * playing (see _makeRoom) rather than being dropped, which is what used to
 * happen to every shot and step after the first few in a firefight.
 */
export const MAX_VOICES = 128;
/**
 * How much more a placed gunshot (someone else's gun) claims its place than
 * its level alone says. Your own spray is at the ear and loud, so a bot's shot
 * across the map lost every contest for a voice to the tails of your own
 * bullets and was not heard at all while you fired. A shot you did not fire is
 * the one sound that must get through, so it is weighed as this many times
 * louder both when it asks for a place and when it is asked to give one up.
 */
export const OTHER_SHOT_PRIORITY = 6;
/**
 * How fast a ringing voice loses its claim to its place, per second of age:
 * a tail a second old counts as a third of its starting level. The samples
 * decay about that fast, and the start of a sound is what the ear follows.
 */
const VOICE_AGE_FADE = 2;
/** Seconds a voice that gives up its place takes to fade out (no click). */
const STEAL_FADE = 0.015;
/** Level of every sound while the timeline is dragged, relative to normal. */
export const SCRUB_LEVEL = 0.1;
/** Seconds the level takes to settle when a drag starts or ends. */
const SCRUB_RAMP = 0.03;

export class DemoAudio {
  /** @param {{ base?: string }} [opts]  where the pack is; defaults to the shared `sounds` pack */
  constructor({ base } = {}) {
    this.base = base || `${assetBase()}/sounds`;
    this.ctx = null;
    this.master = null;
    this.enabled = true;
    this.voices = 0;
    /** The voices playing or waiting to: { src, gain, level, t0, released }. */
    this._active = [];
    this.manifest = null;
    /** 'idle' | 'loading' | 'ready' | 'missing' */
    this.state = 'idle';
    /** file -> AudioBuffer, or a Promise while it decodes, or null when it failed. */
    this.buffers = new Map();
    this._ear = { x: 0, y: 0, z: 0 };
    this._wanted = null;
    /** 0..1 from settings: master volume times the replays volume. */
    this.volume = 1;
    /** Line-of-sight test for walls; see setOcclusionTest(). */
    this._occluded = null;
    /** True while the timeline is being dragged; see setScrubbing(). */
    this.scrubbing = false;
    /** Where normal voices go: turned down to SCRUB_LEVEL during a drag. */
    this._live = null;
    /** Where voices started during a drag go: SCRUB_LEVEL for their whole life. */
    this._scrubBus = null;
    /** Surface names the map is made of, for preloading their impact sounds. */
    this._surfaces = null;
    /** Recent starts of events that block repeats: { event, x, y, z, until }. */
    this._blocks = [];
  }

  /** Loudness 0..1 (settings' master x replays). Takes effect at once, on what is already ringing too. */
  setVolume(v) {
    const n = Number(v);
    this.volume = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
    if (this.master) this.master.gain.value = MASTER * this.volume;
  }

  /**
   * Start the audio clock and fetch the pack. Browsers only allow the first
   * from a click or a key press, so the viewer calls this from its own input
   * handlers; until then every sound is silently skipped.
   */
  resume() {
    if (!this.enabled) return;
    try {
      if (!this.ctx) {
        const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!AC) return;
        this.ctx = new AC();
        // A limiter rather than a hope: five rifles and an HE in one frame sum
        // well past full scale.
        const limiter = this.ctx.createDynamicsCompressor();
        limiter.threshold.value = -8;
        limiter.knee.value = 6;
        limiter.ratio.value = 12;
        limiter.attack.value = 0.002;
        limiter.release.value = 0.12;
        this.master = this.ctx.createGain();
        this.master.gain.value = MASTER * this.volume;
        this.master.connect(limiter);
        limiter.connect(this.ctx.destination);
        this._live = this.ctx.createGain();
        this._live.gain.value = this.scrubbing ? SCRUB_LEVEL : 1;
        this._live.connect(this.master);
        this._scrubBus = this.ctx.createGain();
        this._scrubBus.gain.value = SCRUB_LEVEL;
        this._scrubBus.connect(this.master);
      }
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    } catch {
      this.ctx = null;
      return;
    }
    if (this.state === 'idle') this._loadManifest();
  }

  async _loadManifest() {
    this.state = 'loading';
    try {
      const res = await packFetch(`${this.base}/manifest.json`, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`${res.status}`);
      this.manifest = await res.json();
      this.state = 'ready';
      const m = this.manifest;
      console.log(`cs3d: sounds ready (${Object.keys(m.weapons || {}).length} weapons, ${Object.keys(m.events || {}).length} events)`);
      // The few everything needs, whatever the round holds.
      for (const name of [
        ...Object.values(m.steps || {}),
        ...Object.values(m.grenades || {}),
        ...Object.values(m.bomb || {}),
        ...Object.values(m.bounces || {}),
        ...Object.values(m.throws || {}),
        m.land,
        m.impacts?.default,
        // Bullets on players: a hit has to sound on the frame it lands.
        ...Object.values(m.hurt || {}).flatMap((t) => Object.values(t || {}))
      ]) {
        this._preloadEvent(name);
      }
      if (this._wanted) this.preload(this._wanted);
      if (this._surfaces) this.preloadSurfaces(this._surfaces);
    } catch (err) {
      this.state = 'missing';
      console.warn(`cs3d: no sounds pack at ${this.base} (${err?.message || err}). Run \`npm run cs3d:sounds\`.`);
    }
  }

  get running() {
    return Boolean(
      this.enabled && this.volume > 0 && this.ctx && this.ctx.state === 'running' && this.state === 'ready'
    );
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    if (!this.enabled) this.pause();
  }

  /**
   * The timeline is being dragged (or no longer is). Sounds already ringing
   * are turned down with it; ones that start during the drag play at
   * SCRUB_LEVEL to the end, so letting go does not bring a tail back up.
   */
  setScrubbing(on) {
    const next = Boolean(on);
    if (next === this.scrubbing) return;
    this.scrubbing = next;
    if (!this._live || !this.ctx) return;
    const g = this._live.gain;
    const now = this.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.setTargetAtTime(next ? SCRUB_LEVEL : 1, now, SCRUB_RAMP);
  }

  /** Stop the clock while the viewer is hidden. */
  pause() {
    if (this.ctx && this.ctx.state === 'running') this.ctx.suspend().catch(() => {});
  }

  dispose() {
    const ctx = this.ctx;
    this.ctx = null;
    this.master = null;
    this._live = null;
    this._scrubBus = null;
    this.buffers.clear();
    this._active.length = 0;
    this.voices = 0;
    ctx?.close?.().catch(() => {});
  }

  /**
   * Have these weapons' samples decoded before they fire. The viewer passes a
   * round's weapon dictionary when the round changes; a sample that is not
   * ready when its shot comes is skipped rather than played late.
   */
  preload(weapons) {
    this._wanted = weapons || null;
    if (this.state !== 'ready' || !weapons) return;
    for (const name of weapons) {
      const w = this.manifest.weapons?.[name];
      if (w) for (const event of Object.values(w)) this._preloadEvent(event);
      for (const [, event] of this.manifest.draws?.[name]?.cues || []) this._preloadEvent(event);
    }
  }

  /**
   * Have the impact sounds of these surfaces decoded: the map's own, passed
   * once its collision has loaded. A pack has some 50 impact events in all;
   * a map uses a dozen or two.
   */
  preloadSurfaces(names) {
    this._surfaces = names || null;
    if (this.state !== 'ready' || !names) return;
    const events = new Set();
    for (const s of names) events.add(impactEvent(this.manifest, s));
    for (const e of events) if (e) this._preloadEvent(e);
  }

  _preloadEvent(name) {
    for (const file of eventFiles(this.manifest, name)) this._buffer(file);
  }

  /** The decoded sample, or null while it is still on its way (which starts it). */
  _buffer(file) {
    const have = this.buffers.get(file);
    if (have !== undefined) return have instanceof Promise ? null : have;
    if (!this.ctx) return null;
    const ctx = this.ctx;
    const job = packFetch(`${this.base}/${file}`)
      .then((res) => {
        if (!res.ok) throw new Error(`${res.status}`);
        return res.arrayBuffer();
      })
      .then((bytes) => ctx.decodeAudioData(bytes))
      .then((buffer) => {
        if (this.ctx === ctx) this.buffers.set(file, buffer);
        return buffer;
      })
      .catch(() => {
        // Remembered as failed, so a missing file is asked for once.
        if (this.ctx === ctx) this.buffers.set(file, null);
        return null;
      });
    this.buffers.set(file, job);
    return null;
  }

  /** Put the ears where the camera is. Once per drawn frame. */
  syncListener(camera) {
    if (!this.running || !camera) return;
    const e = camera.matrixWorld.elements;
    // Column 3 is the position; column 2 is the camera's +z, which points
    // backwards, so forward is its negative. Column 1 is up.
    const px = e[12];
    const py = e[13];
    const pz = e[14];
    this._ear.x = px;
    this._ear.y = py;
    this._ear.z = pz;
    const l = this.ctx.listener;
    if (l.positionX) {
      l.positionX.value = px;
      l.positionY.value = py;
      l.positionZ.value = pz;
      l.forwardX.value = -e[8];
      l.forwardY.value = -e[9];
      l.forwardZ.value = -e[10];
      l.upX.value = e[4];
      l.upY.value = e[5];
      l.upZ.value = e[6];
    } else {
      l.setPosition(px, py, pz);
      l.setOrientation(-e[8], -e[9], -e[10], e[4], e[5], e[6]);
    }
  }

  // ---- what the viewer reports ---------------------------------------------

  /**
   * A gun fired.
   * @param {string} weapon  bare name
   * @param {{x:number,y:number,z:number}|null} at  the shooter's feet; null for
   *   the player being watched in first person, whose gun is at the ear
   * @param {number} [delay]  seconds from now (see the header)
   */
  shot(weapon, at = null, delay = 0) {
    if (!this.running) return;
    this.play(shotEvent(this.manifest, weapon), at, delay, 1, at ? OTHER_SHOT_PRIORITY : 1);
  }

  /** The watched player's scope going up or coming down. Heard only by them. */
  zoom(weapon, zoomingIn) {
    if (!this.running) return;
    const w = this.manifest.weapons?.[weapon];
    this.play(zoomingIn ? w?.zoomIn : w?.zoomOut, null);
  }

  /** A grenade went off. A type the pack has no event for (a decoy) is silent. */
  blast(type, at, delay = 0) {
    if (!this.running) return;
    this.play(this.manifest.grenades?.[type], at, delay);
  }

  /** The bomb: 'planted', 'defused' or 'exploded'. */
  bomb(what, at, delay = 0) {
    if (!this.running) return;
    this.play(this.manifest.bomb?.[what], at, delay);
  }

  /** One footfall. `at` null for the player being watched in first person. */
  step(side, at = null, delay = 0) {
    if (!this.running) return;
    const steps = this.manifest.steps || {};
    this.play(steps[side] || steps.CT, at, delay);
  }

  /** A jump's take-off: the game plays the surface's footstep for it. */
  jump(side, at = null, delay = 0) {
    this.step(side, at, delay);
  }

  /**
   * Coming down from a jump or a drop.
   * @param {number} volume  0..1 by how hard (footsteps.js landVolume)
   */
  land(at = null, delay = 0, volume = 1) {
    if (!this.running || !(volume > 0)) return;
    this.play(this.manifest.land, at, delay, volume);
  }

  /** A grenade of this type hitting a wall or the floor in flight. */
  bounce(type, at, delay = 0) {
    if (!this.running) return;
    this.play(this.manifest.bounces?.[type], at, delay);
  }

  /** A grenade of this type leaving the thrower's hand. `at` null for the player being watched. */
  thrown(type, at = null, delay = 0) {
    if (!this.running) return;
    this.play(this.manifest.throws?.[type], at, delay);
  }

  /**
   * A bullet stopping on (or going into) a surface: that surface's impact
   * event, at the point it hit. Heard within about 600 units, by the event's
   * own curve, and muffled by walls like any placed sound.
   *
   * The event's block window is kept: a second impact of the same event
   * within its `block` seconds and units of the last is not played, which is
   * how the game keeps a spray into one wall from stacking ten cracks.
   *
   * @param {string} surface  the collision surface name the bullet trace reported
   * @param {{x:number,y:number,z:number}} at  the hit point, scene space
   * @param {number} [delay]  seconds from now (see the header)
   */
  impact(surface, at, delay = 0) {
    if (!this.running || !at) return;
    const event = impactEvent(this.manifest, surface);
    if (!event || this._blocked(event, at, delay)) return;
    this.play(event, at, delay);
  }

  /**
   * A bullet landing on a player, as one listener hears it: the shooter's
   * own feedback ('attacker'), the hit as the one taking it hears it
   * ('victim'), or as a bystander does ('onlooker'). The game's own events,
   * with their own block windows (see impact()).
   *
   * @param {'attacker'|'victim'|'onlooker'} who
   * @param {{ head?: boolean, armor?: boolean, kill?: boolean }} what
   * @param {{x:number,y:number,z:number}|null} [at]  the feet of the player
   *   hit, scene space (the events sit 60 up by themselves); null = at the ear
   * @param {number} [delay]  seconds from now
   */
  hurt(who, what, at = null, delay = 0) {
    if (!this.running) return;
    const event = hurtEvent(this.manifest, who, what);
    if (!event || this._blocked(event, at || this._ear, delay)) return;
    this.play(event, at, delay);
  }

  /**
   * The event's block window: true when the same event started within its
   * `block` seconds and units of this one. Otherwise this start is noted.
   */
  _blocked(event, at, delay = 0) {
    const block = this.manifest?.events?.[event]?.block;
    if (!block) return false;
    const now = this.ctx.currentTime + (Number.isFinite(delay) && delay > 0 ? delay : 0);
    this._blocks = this._blocks.filter((b) => b.until > now);
    const [seconds, units] = block;
    if (this._blocks.some((b) => b.event === event && Math.hypot(b.x - at.x, b.y - at.y, b.z - at.z) <= units)) {
      return true;
    }
    this._blocks.push({ event, x: at.x, y: at.y, z: at.z, until: now + seconds });
    return false;
  }

  /**
   * A weapon's pull-out, as its draw clip times it: `{ duration, cues }` with
   * cues `[seconds into the game's clip, event]`, or null when the pack has
   * none. The viewer plays each cue as the clip on screen passes its time,
   * through draw().
   */
  drawCues(weapon) {
    return this.manifest?.draws?.[weapon] || null;
  }

  /**
   * One cue of a pull-out. Heard only by the player holding the gun, the way
   * the game plays it (the clip's events are ClientOnly, at the eye).
   */
  draw(event) {
    if (!this.running) return;
    this.play(event, null);
  }

  /**
   * How to tell whether the map stands between the listener and a sound:
   * `fn(ear, source)` in scene coordinates, returning the share of paths that
   * are blocked, 0..1. The viewer supplies it once the map's collision has
   * loaded; until then nothing is muffled.
   */
  setOcclusionTest(fn) {
    this._occluded = typeof fn === 'function' ? fn : null;
  }

  /**
   * Play one event: itself and its children, each as loud as its own curve
   * and its mix group make it at this distance, placed the way its stereo
   * curve says, thinned by distance and muffled by walls as it asks.
   */
  play(event, at = null, delay = 0, volume = 1, priority = 1) {
    if (!event || !this.running) return;
    const late = Number.isFinite(delay) && delay > 0 ? Math.min(delay, 0.25) : 0;
    const distance = at ? Math.hypot(at.x - this._ear.x, at.y - this._ear.y, at.z - this._ear.z) : 0;
    const voices = resolveVoices(this.manifest, event, distance);
    if (!voices.length) return;
    if (volume !== 1) for (const v of voices) v.gain *= Math.max(0, volume);
    // One line-of-sight test per event, not per voice, and only when some
    // voice in it cares about walls. Taken at the sound's own height.
    let blocked = 0;
    if (at && this._occluded && voices.some((v) => v.occlusion > 0)) {
      const src = { x: at.x, y: at.y + (voices[0].offsetZ || 0), z: at.z };
      try {
        blocked = Number(this._occluded(this._ear, src)) || 0;
      } catch {
        blocked = 0;
      }
    }
    for (const v of voices) {
      const buffer = this._buffer(v.file);
      if (buffer) this._voice(buffer, v, at, distance, blocked, late, priority);
    }
  }

  /**
   * Make a place for a voice this loud, if one has to go. The voice that
   * gives way is the one with the least left to say: its level discounted by
   * how long it has been ringing. When even that is louder than the newcomer,
   * the newcomer is the one not heard. Returns whether it may start.
   */
  _makeRoom(level) {
    if (this.voices < MAX_VOICES) return true;
    const now = this.ctx.currentTime;
    let victim = null;
    let least = Infinity;
    for (const a of this._active) {
      if (a.released) continue;
      const claim = (a.level * (a.priority || 1)) / (1 + Math.max(0, now - a.t0) * VOICE_AGE_FADE);
      if (claim < least) {
        least = claim;
        victim = a;
      }
    }
    if (!victim || least > level) return false;
    victim.released = true;
    this.voices = Math.max(0, this.voices - 1);
    const g = victim.gain.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(0, now + STEAL_FADE);
    try {
      victim.src.stop(now + STEAL_FADE + 0.005);
    } catch {
      // Already stopped.
    }
    return true;
  }

  /**
   * One sample through its own small graph:
   *
   *   source -> gain -> [band shaping: air + walls] -+-> stereo share -----------> out
   *                                                  +-> mono -> HRTF panner ---> out
   *
   * The stereo branch is the file as authored (most CS2 gun samples are
   * stereo) and is what the player holding the gun hears. The other branch is
   * the sound placed in the world: folded to mono first, because a spatialiser
   * places a point, and a stereo file fed to one keeps its width and loses its
   * direction. The event's stereo curve sets the split by distance, and for
   * the AWP-style events its time curve opens the tail out as it rings.
   *
   * HRTF is the closest the browser has to Steam Audio's binaural renderer,
   * which is what CS2 places sounds with. The panner does no distance
   * attenuation of its own: loudness has already come off the event's curve.
   */
  _voice(buffer, v, at, distance, blocked, late = 0, priority = 1) {
    const ctx = this.ctx;
    const t0 = ctx.currentTime + v.delay + late;
    // Band gains: air absorption times walls. The mid band is a plain gain,
    // the other two are shelves relative to it.
    const air = at ? airAbsorption(distance, v.air) : { low: 1, mid: 1, high: 1 };
    const wall = at && blocked > 0 ? occlusionBands(blocked, v.occlusion, v.occlusionFreq) : { low: 1, mid: 1, high: 1 };
    const low = air.low * wall.low;
    const mid = air.mid * wall.mid;
    const high = air.high * wall.high;
    const level = v.gain * mid;
    if (!this._makeRoom(level * priority)) return;

    // Normal voices go through the bus a drag turns down; ones that start
    // during a drag stay at the drag's level for good.
    const out = this.scrubbing ? this._scrubBus || this.master : this._live || this.master;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = v.rate;

    const gain = ctx.createGain();
    gain.gain.value = level;
    src.connect(gain);
    let tail = gain;
    const db = (x) => 20 * Math.log10(Math.max(1e-4, x));
    if (Math.abs(db(low / mid)) > 0.1) {
      const shelf = ctx.createBiquadFilter();
      shelf.type = 'lowshelf';
      shelf.frequency.value = 800;
      shelf.gain.value = db(low / mid);
      tail.connect(shelf);
      tail = shelf;
    }
    if (Math.abs(db(high / mid)) > 0.1) {
      const shelf = ctx.createBiquadFilter();
      shelf.type = 'highshelf';
      shelf.frequency.value = 8000;
      shelf.gain.value = db(high / mid);
      tail.connect(shelf);
      tail = shelf;
    }

    if (!at) {
      // At the listener: the file as authored, nothing to place.
      tail.connect(out);
    } else {
      const stereo = ctx.createGain();
      tail.connect(stereo);
      stereo.connect(out);

      const mono = ctx.createGain();
      mono.channelCount = 1;
      mono.channelCountMode = 'explicit';
      mono.channelInterpretation = 'speakers';
      const panner = ctx.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'linear';
      panner.rolloffFactor = 0;
      const y = at.y + v.offsetZ;
      if (panner.positionX) {
        panner.positionX.value = at.x;
        panner.positionY.value = y;
        panner.positionZ.value = at.z;
      } else {
        panner.setPosition(at.x, y, at.z);
      }
      tail.connect(mono);
      mono.connect(panner);
      panner.connect(out);

      // The split, and its course over the sound's life where the event has one.
      const s0 = v.stereo;
      const share = (st) => Math.min(1, Math.max(0, s0 + (1 - s0) * st));
      const first = v.stereoTime ? share(curveGain(v.stereoTime, 0)) : s0;
      stereo.gain.setValueAtTime(first, t0);
      mono.gain.setValueAtTime(1 - first, t0);
      for (const [sec, value] of v.stereoTime || []) {
        if (!(sec > 0)) continue;
        const s = share(value);
        stereo.gain.linearRampToValueAtTime(s, t0 + sec / v.rate);
        mono.gain.linearRampToValueAtTime(1 - s, t0 + sec / v.rate);
      }
    }

    const entry = { src, gain, level, priority, t0, released: false };
    this._active.push(entry);
    this.voices++;
    src.onended = () => {
      const i = this._active.indexOf(entry);
      if (i >= 0) this._active.splice(i, 1);
      if (!entry.released) this.voices = Math.max(0, this.voices - 1);
    };
    src.start(t0);
  }
}
