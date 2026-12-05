// Run: node src/core/SettingsManager.test.js
//
// The settings store as one store: one instance per page, saves seen by other
// tabs, the account copy only winning when it is newer, the loose keys that
// used to live outside the blob taken in, and the volume arithmetic.

import assert from 'node:assert/strict';

// ---- a browser, as far as SettingsManager can tell -----------------------------
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
};
globalThis.window = new EventTarget();

const { SettingsManager, sharedSettings, volumeFor, DEFAULTS } = await import('./SettingsManager.js');

// ---- one store per page ---------------------------------------------------------
{
  const a = sharedSettings();
  const b = sharedSettings();
  assert.equal(a, b, 'every caller gets the same instance');
}

// ---- volume ---------------------------------------------------------------------
assert.equal(DEFAULTS.audio.master, 80);
assert.equal(volumeFor({ audio: { master: 50, game: 50 } }, 'game'), 0.25);
assert.equal(volumeFor({ audio: { master: 100, replays: 0 } }, 'replays'), 0);
assert.equal(volumeFor({ audio: { master: 300, game: -5 } }, 'game'), 0, 'clamped to 0..100');
assert.equal(volumeFor({}, 'game'), 1, 'no audio block reads as full');
assert.equal(volumeFor(null, 'replays'), 1);

// ---- saving stamps a time, update() edits and saves ----------------------------
{
  store.clear();
  const s = new SettingsManager();
  assert.equal(s.savedAt, 0, 'never saved');
  const before = Date.now();
  s.update((d) => {
    d.audio.master = 42.6;
  });
  assert.ok(s.savedAt >= before);
  assert.equal(s.data.audio.master, 43, 'volumes are whole percents');
  assert.equal(JSON.parse(store.get('aimtrainer:settings')).audio.master, 43);
}

// ---- another tab's save arrives ----------------------------------------------------
{
  store.clear();
  const here = new SettingsManager();
  let heard = 0;
  here.onChange(() => heard++);

  // The other tab writes the shared key...
  const elsewhere = { ...structuredClone(here.data), sensitivity: 2.5, audio: { ...here.data.audio, replays: 30 } };
  store.set('aimtrainer:settings', JSON.stringify(elsewhere));
  // ...and the browser tells this one.
  const e = new Event('storage');
  e.key = 'aimtrainer:settings';
  e.newValue = store.get('aimtrainer:settings');
  window.dispatchEvent(e);

  assert.equal(here.data.sensitivity, 2.5);
  assert.equal(here.data.audio.replays, 30);
  assert.ok(heard >= 1, 'listeners are told');

  // Other keys are not settings.
  const other = new Event('storage');
  other.key = 'aimtrainer:lb:gridshot:x';
  other.newValue = '[]';
  heard = 0;
  window.dispatchEvent(other);
  assert.equal(heard, 0);
}

// ---- legacy keys are taken in once ---------------------------------------------------
{
  store.clear();
  store.set('aim4.replay3d.sound', '0');
  store.set('cs3d_aa', '1');
  store.set('cs3d_shadows', '0');
  const s = new SettingsManager();
  assert.equal(s.data.audio.replaySound, false);
  assert.equal(s.data.graphics3d.msaa, true);
  assert.equal(s.data.graphics3d.shadows, false);
  // Once the blob has its own values, the old keys no longer decide anything.
  s.update((d) => {
    d.audio.replaySound = true;
    d.graphics3d.msaa = false;
  });
  const again = new SettingsManager();
  assert.equal(again.data.audio.replaySound, true);
  assert.equal(again.data.graphics3d.msaa, false);
}

// ---- an account copy carries its own time ---------------------------------------------
{
  store.clear();
  const s = new SettingsManager();
  const cloudAt = Date.parse('2026-11-01T10:00:00Z');
  s.applyPayload({ sensitivity: 1.1, audio: { master: 10 } }, { savedAt: cloudAt });
  assert.equal(s.savedAt, cloudAt, 'applying the account copy does not make this browser look newer');
  assert.equal(s.data.audio.master, 10);
  assert.equal(s.data.audio.game, 100, 'missing fields come from the defaults');
}

console.log('SettingsManager.test: ok');
