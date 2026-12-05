// Run: node shared/gamemodeIds.test.js

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GAMEMODE_IDS, isGamemodePath } from './gamemodeIds.js';

// The list must be SceneManager's SCENARIOS, key for key. Read from the source
// rather than imported: SceneManager pulls in every scenario and three.js.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const src = fs.readFileSync(path.join(root, 'src', 'core', 'SceneManager.js'), 'utf8');
const block = src.slice(src.indexOf('export const SCENARIOS = {'), src.indexOf('};', src.indexOf('export const SCENARIOS = {')));
const scenarioKeys = [...block.matchAll(/^\s+([a-z0-9]+):\s*[A-Z]\w+Scenario,?$/gm)].map((m) => m[1]);
assert.ok(scenarioKeys.length > 30, `read ${scenarioKeys.length} scenario keys from SceneManager.js`);
assert.deepEqual(
  [...GAMEMODE_IDS].sort(),
  [...scenarioKeys].sort(),
  'shared/gamemodeIds.js is out of step with SCENARIOS in src/core/SceneManager.js'
);

// Game-mode links reach the trainer.
for (const p of ['/gridshot', '/gridshot/', '/gridshot/competitive', '/spidershot/adaptive', '/Gridshot']) {
  assert.equal(isGamemodePath(p), true, p);
}

// Everything else does not.
for (const p of [
  '/',
  '',
  '/nope',
  '/gridshotz',
  '/gridshot/practice',
  '/gridshot/competitive/extra',
  '/app/gridshot',
  '/competitive',
  '/train',
  '/demos',
  '/api/gridshot'
]) {
  assert.equal(isGamemodePath(p), false, p);
}

console.log('gamemodeIds.test: ok');
