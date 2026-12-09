// ---------------------------------------------------------------------------
// lib/modeSettings.js
// One gamemode's practice settings, read and written for the site's Play page
// (site/modeSettingsView.js). The fields are the trainer's own
// (modeSettingsSchema.js, generated from its settings drawer) and the values
// live in the same settings blob, so a change here is what the next Training
// run of that mode plays with. Competitive and Adaptive runs use fixed rules
// and never read them.
//
// DOM-free, so Node tests can import it.
// ---------------------------------------------------------------------------

import { MODE_SETTINGS } from './modeSettingsSchema.js';
import { DEFAULTS, DURATION_MODES, resolveModeDuration } from '../core/SettingsManager.js';
import { isKillLeaderboardScenario } from '../scenarios/leaderboardConfig.js';

/** The fields a mode's gear shows, in the trainer's order. */
export function modeFields(mode) {
  return MODE_SETTINGS[mode] || [];
}

/** Does the mode have its own length (time or kills)? */
export function hasModeDuration(mode) {
  return DURATION_MODES.includes(mode);
}

/** Can the mode end on kills as well as the clock? */
export function durationCanUseKills(mode) {
  return isKillLeaderboardScenario(mode);
}

/** Is there anything for the mode's gear to show? */
export function hasModeSettings(mode) {
  return modeFields(mode).length > 0 || hasModeDuration(mode);
}

export function getPath(obj, path) {
  return String(path)
    .split('.')
    .reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

export function setPath(obj, path, value) {
  const keys = String(path).split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
}

/** Decimal places of a step, so a scaled value shows as 20, not 20.000000000000004. */
function decimals(step) {
  const s = String(step);
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : s.length - dot - 1;
}

/** The first option that is not `value`. */
function otherOption(field, value) {
  return (field.options || []).find(([v]) => v !== value)?.[0] ?? '';
}

/** The stored value, or the default when the blob has none. */
export function storedOf(field, data) {
  const v = getPath(data, field.key);
  return v === undefined ? getPath(DEFAULTS, field.key) : v;
}

/** What the control shows for a stored value. */
export function shownValue(field, stored) {
  switch (field.type) {
    case 'range': {
      const n = Number(stored);
      if (!Number.isFinite(n)) return '';
      return field.scale ? Number((n * field.scale).toFixed(decimals(field.step))) : n;
    }
    case 'switch':
      return Boolean(stored);
    case 'select':
      if (field.bool?.eq != null) return stored ? field.bool.eq : otherOption(field, field.bool.eq);
      if (field.bool?.ne != null) return stored ? otherOption(field, field.bool.ne) : field.bool.ne;
      return String(stored ?? '');
    default:
      return String(stored ?? '');
  }
}

/** What to store for a value read off a control, or undefined when it is not one. */
export function storedValue(field, shown) {
  switch (field.type) {
    case 'range': {
      let n = Number(shown);
      if (shown === '' || !Number.isFinite(n)) return undefined;
      if (field.int) n = Math.round(n);
      return field.scale ? n / field.scale : n;
    }
    case 'switch':
      return Boolean(shown);
    case 'select':
      if (field.bool?.eq != null) return shown === field.bool.eq;
      if (field.bool?.ne != null) return shown !== field.bool.ne;
      if (field.int) {
        const n = parseInt(shown, 10);
        return Number.isFinite(n) ? n : undefined;
      }
      return String(shown);
    default:
      return String(shown ?? '');
  }
}

function same(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-9;
  return a === b;
}

/** The mode's length: `{ type: 'time'|'kills', value }`, the global run length when it has none of its own. */
export function durationOf(mode, data) {
  return resolveModeDuration(data?.[mode], data?.runDuration);
}

/** Has the player moved any of the mode's settings off the defaults? */
export function isModeCustomized(mode, data) {
  for (const f of modeFields(mode)) {
    if (!same(storedOf(f, data), getPath(DEFAULTS, f.key))) return true;
  }
  return hasModeDuration(mode) && data?.[mode]?.duration != null;
}

/** Put the mode's settings back as they ship, length included. Other keys under the mode are left alone. */
export function resetMode(d, mode) {
  for (const f of modeFields(mode)) setPath(d, f.key, structuredClone(getPath(DEFAULTS, f.key)));
  if (d?.[mode] && 'duration' in d[mode]) delete d[mode].duration;
}

/** A length's starting value for each type: 60 seconds, 100 kills (the trainer's own). */
export const DURATION_DEFAULT = Object.freeze({ time: 60, kills: 100 });

/** Store a length: the type kept to what the mode allows, the value a whole number of at least 1. */
export function setDuration(d, mode, { type, value }) {
  const t = type === 'kills' && durationCanUseKills(mode) ? 'kills' : 'time';
  let v = Math.round(Number(value));
  if (!Number.isFinite(v) || v < 1) v = DURATION_DEFAULT[t];
  if (!d[mode] || typeof d[mode] !== 'object') d[mode] = {};
  d[mode].duration = { type: t, value: v };
}
