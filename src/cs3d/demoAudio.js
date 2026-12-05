// ---------------------------------------------------------------------------
// src/cs3d/demoAudio.js
// Sound for a replay in the 3D viewer: gunshots, scopes, grenades, the bomb
// and footsteps, placed in the world and heard from wherever the camera is.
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
// A demo is not played in real time, so every call is "this happened now".
// The viewer only reports events it crossed going forward at a watchable
// speed; a seek or a rewind makes no sound.
//
// Positions are in the viewer's scene space: game units, y up. An event's
// height offset (60 for a muzzle, 20 for a footstep) is added here, so callers
// pass the player's feet.
// ---------------------------------------------------------------------------

import { assetBase } from './mapLoader.js';
import { packFetch } from './packFetch.js';
import { eventFiles, resolveVoices, shotEvent } from './soundEvents.js';

/** Everything at once is loud; the game mixes into headroom as well. */
const MASTER = 0.55;
/** Voices alive at once. At 4x a firefight asks for far more than is audible. */
const MAX_VOICES = 40;

export class DemoAudio {
  /** @param {{ base?: string }} [opts]  where the pack is; defaults to the shared `sounds` pack */
  constructor({ base } = {}) {
    this.base = base || `${assetBase()}/sounds`;
    this.ctx = null;
    this.master = null;
    this.enabled = true;
    this.voices = 0;
    this.manifest = null;
    /** 'idle' | 'loading' | 'ready' | 'missing' */
    this.state = 'idle';
    /** file -> AudioBuffer, or a Promise while it decodes, or null when it failed. */
    this.buffers = new Map();
    this._ear = { x: 0, y: 0, z: 0 };
    this._wanted = null;
    /** 0..1 from settings: master volume times the replays volume. */
    this.volume = 1;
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
      for (const name of [...Object.values(m.steps || {}), ...Object.values(m.grenades || {}), ...Object.values(m.bomb || {})]) {
        this._preloadEvent(name);
      }
      if (this._wanted) this.preload(this._wanted);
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

  /** Stop the clock while the viewer is hidden. */
  pause() {
    if (this.ctx && this.ctx.state === 'running') this.ctx.suspend().catch(() => {});
  }

  dispose() {
    const ctx = this.ctx;
    this.ctx = null;
    this.master = null;
    this.buffers.clear();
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
      if (!w) continue;
      for (const event of Object.values(w)) this._preloadEvent(event);
    }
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
   */
  shot(weapon, at = null) {
    if (!this.running) return;
    this.play(shotEvent(this.manifest, weapon), at);
  }

  /** The watched player's scope going up or coming down. Heard only by them. */
  zoom(weapon, zoomingIn) {
    if (!this.running) return;
    const w = this.manifest.weapons?.[weapon];
    this.play(zoomingIn ? w?.zoomIn : w?.zoomOut, null);
  }

  /** A grenade went off. A type the pack has no event for (a decoy) is silent. */
  blast(type, at) {
    if (!this.running) return;
    this.play(this.manifest.grenades?.[type], at);
  }

  /** The bomb: 'planted', 'defused' or 'exploded'. */
  bomb(what, at) {
    if (!this.running) return;
    this.play(this.manifest.bomb?.[what], at);
  }

  /** One footfall. `at` null for the player being watched in first person. */
  step(side, at = null) {
    if (!this.running) return;
    const steps = this.manifest.steps || {};
    this.play(steps[side] || steps.CT, at);
  }

  /**
   * Play one event: itself and its children, each as loud as its own curve
   * makes it at this distance.
   */
  play(event, at = null) {
    if (!event || !this.running) return;
    const distance = at ? Math.hypot(at.x - this._ear.x, at.y - this._ear.y, at.z - this._ear.z) : 0;
    for (const v of resolveVoices(this.manifest, event, distance)) {
      if (this.voices >= MAX_VOICES) return;
      const buffer = this._buffer(v.file);
      if (buffer) this._voice(buffer, v, at);
    }
  }

  _voice(buffer, v, at) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = v.rate;
    const gain = ctx.createGain();
    gain.gain.value = v.gain;
    src.connect(gain);
    if (at) {
      // The panner only places the sound. How loud it is at this distance has
      // already been read off the event's curve, so its own rolloff is off.
      const panner = ctx.createPanner();
      panner.panningModel = 'equalpower';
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
      gain.connect(panner);
      panner.connect(this.master);
    } else {
      gain.connect(this.master);
    }
    this.voices++;
    src.onended = () => {
      this.voices = Math.max(0, this.voices - 1);
    };
    src.start(ctx.currentTime + v.delay);
  }
}
