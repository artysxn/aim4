// node src/lib/modeSettings.test.js
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DEFAULTS } from '../core/SettingsManager.js';
import { MODE_SETTINGS } from './modeSettingsSchema.js';
import {
  durationCanUseKills,
  durationOf,
  getPath,
  hasModeSettings,
  isModeCustomized,
  modeFields,
  resetMode,
  setDuration,
  setPath,
  shownValue,
  storedOf,
  storedValue
} from './modeSettings.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// The schema is the trainer's drawer: regenerating it changes nothing.
execFileSync(process.execPath, [path.join(ROOT, 'scripts/mode-settings-schema.mjs'), '--check'], { stdio: 'pipe' });

// Every field is stored under its own mode and has a default to reset to.
for (const [mode, fields] of Object.entries(MODE_SETTINGS)) {
  assert.ok(fields.length, `${mode} has fields`);
  for (const f of fields) {
    assert.ok(f.key.startsWith(`${mode}.`), `${f.key} is under ${mode}`);
    assert.notEqual(getPath(DEFAULTS, f.key), undefined, `${f.key} has a default`);
    if (f.type === 'range') assert.ok(f.min < f.max && f.step > 0, `${f.key} range`);
    if (f.type === 'select') assert.ok(f.options.length >= 2, `${f.key} options`);
  }
}
assert.ok(hasModeSettings('gridshot'));
assert.ok(hasModeSettings('ball'));
assert.equal(hasModeSettings('not-a-mode'), false);

const field = (key) => Object.values(MODE_SETTINGS).flat().find((f) => f.key === key);

// A percent kept as a fraction shows as the percent and stores the fraction back.
const streak = field('spidershot.streakChance');
assert.equal(streak.scale, 100);
assert.equal(shownValue(streak, 0.35), 35);
assert.equal(storedValue(streak, '35'), 0.35);
assert.equal(shownValue(field('deathmatch.botBodyHit'), 0.07), 7, 'no float noise');

// Whole numbers stay whole; an empty box stores nothing.
const count = field('gridshot.targetCount');
assert.equal(storedValue(count, '3.6'), 4);
assert.equal(storedValue(count, ''), undefined);
assert.equal(storedValue(count, 'x'), undefined);

// A select kept as true/false reads and writes through its options.
const strafe = field('range.botStrafe');
assert.deepEqual(strafe.bool, { eq: 'strafe' });
assert.equal(shownValue(strafe, true), 'strafe');
assert.notEqual(shownValue(strafe, false), 'strafe');
assert.equal(storedValue(strafe, 'strafe'), true);
assert.equal(storedValue(strafe, shownValue(strafe, false)), false);
const crouch = field('snipertracking.botCrouchTap');
assert.deepEqual(crouch.bool, { ne: 'off' });
assert.equal(shownValue(crouch, false), 'off');
assert.equal(storedValue(crouch, 'off'), false);
assert.equal(storedValue(crouch, shownValue(crouch, true)), true);

// An arena list stores the number it was picked by.
const arena = field('duels.arena');
assert.equal(arena.int, true);
assert.equal(storedValue(arena, arena.options[1][0]), Number(arena.options[1][0]));

// Defaults fill in what the blob does not have; a change shows as customized.
const data = structuredClone(DEFAULTS);
assert.equal(isModeCustomized('ball', data), false);
delete data.ball.targetSize;
assert.equal(storedOf(field('ball.targetSize'), data), DEFAULTS.ball.targetSize);
setPath(data, 'ball.targetSize', DEFAULTS.ball.targetSize + 0.1);
assert.equal(isModeCustomized('ball', data), true);
data.ball.extra = 'kept';
resetMode(data, 'ball');
assert.equal(isModeCustomized('ball', data), false);
assert.equal(data.ball.extra, 'kept', 'reset touches only the drawer fields');

// Length: its own once set, the global one until then, kills only where they count.
assert.deepEqual(durationOf('ball', data), { type: 'time', value: Number(data.runDuration) || 60 });
setDuration(data, 'ball', { type: 'time', value: 45.4 });
assert.deepEqual(data.ball.duration, { type: 'time', value: 45 });
assert.equal(isModeCustomized('ball', data), true);
resetMode(data, 'ball');
assert.equal('duration' in data.ball, false);
const killable = Object.keys(MODE_SETTINGS).find((m) => durationCanUseKills(m));
const timeOnly = Object.keys(MODE_SETTINGS).find((m) => !durationCanUseKills(m));
if (killable) {
  setDuration(data, killable, { type: 'kills', value: 50 });
  assert.equal(data[killable].duration.type, 'kills');
}
setDuration(data, timeOnly, { type: 'kills', value: 0 });
assert.deepEqual(data[timeOnly].duration, { type: 'time', value: 60 }, 'kills refused, bad value replaced');

assert.ok(modeFields('gridshot').some((f) => f.type === 'switch'));
console.log('modeSettings.test.js ok');
