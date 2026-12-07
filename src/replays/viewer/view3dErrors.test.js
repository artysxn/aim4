// Run: node src/replays/viewer/view3dErrors.test.js
//
// The 3D failure report: the step, the error in its own words, the likely
// cause, and the copyable text.

import assert from 'node:assert/strict';
import { buildFailureReport, createBootTrace, errorText, gpuSummary, likelyCause } from './view3dErrors.js';

assert.equal(errorText(new TypeError('Failed to fetch')), 'TypeError: Failed to fetch');
assert.equal(errorText(new Error('No pack for "ancient"')), 'No pack for "ancient"', 'a plain Error has no name prefix');
assert.equal(errorText('GPU device lost (unknown): no message'), 'GPU device lost (unknown): no message');
assert.equal(errorText(null), 'Unknown error');

assert.match(likelyCause('TypeError: Failed to fetch'), /did not download/);
assert.match(likelyCause('GPU device lost (unknown): x'), /GPU stopped/);
assert.match(likelyCause('No pack for "ancient" (404 from /api/cs3d/ancient/manifest.json)'), /no 3D files/);
assert.match(likelyCause('RangeError: Array buffer allocation failed'), /out of memory/);
assert.match(likelyCause('No progress for 45 s'), /stopped moving/);
assert.match(likelyCause('something odd', ['500 /api/cs3d/ancient/tex.bin']), /server returned an error/);
assert.equal(likelyCause('something odd', ['404 /api/cs3d/ancient/interactives.json']), '');

assert.match(gpuSummary({ backend: { isWebGLBackend: true } }), /WebGL 2/);
assert.equal(
  gpuSummary({ backend: { isWebGPUBackend: true, adapter: { info: { vendor: 'nvidia', architecture: 'lovelace' } } } }),
  'WebGPU, nvidia lovelace'
);

const trace = createBootTrace();
trace.step('Starting the GPU');
trace.step('Downloading the map');
trace.detail('46%, 90 / 193 MB');
assert.equal(trace.current, 'Downloading the map (46%, 90 / 193 MB)');
assert.equal(trace.steps.length, 2);
assert.ok(trace.idleMs < 1000);
trace.stop();

const err = new TypeError('Failed to fetch');
const report = buildFailureReport({
  title: '3D could not load',
  error: err,
  trace,
  renderer: null,
  where: [
    ['Map', 'Ancient'],
    ['Round', '1'],
    ['Demo', '']
  ]
});
const rows = Object.fromEntries(report.rows);
assert.equal(rows.Step, 'Downloading the map (46%, 90 / 193 MB)');
assert.equal(rows.Error, 'TypeError: Failed to fetch');
assert.match(rows['Likely cause'], /did not download/);
assert.equal(rows.Map, 'Ancient');
assert.equal('Demo' in rows, false, 'empty rows are left out');
assert.ok(report.text.startsWith('3D could not load\nStep: Downloading the map'));
assert.match(report.text, /Steps: Starting the GPU at \d/);
assert.match(report.text, /TypeError: Failed to fetch\n {4}at /, 'the stack is in the copied text');
assert.equal(report.message, 'TypeError: Failed to fetch');

// No trace (the code itself would not load): still a report.
const bare = buildFailureReport({ title: '3D could not load', error: new Error('boom'), trace: null });
assert.deepEqual(bare.rows[0], ['Error', 'boom']);

console.log('view3dErrors: all assertions passed');
