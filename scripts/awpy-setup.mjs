#!/usr/bin/env node
// ---------------------------------------------------------------------------
// scripts/awpy-setup.mjs
// Install the Python half of the demo parser: a private virtualenv with Awpy 3
// in it, where server/demoparser/adapters/awpy.js looks for one.
//
//   npm run awpy:setup                  ~/.aim4/awpy, from a Python on this PC
//   node scripts/awpy-setup.mjs --venv /opt/awpy --fetch-uv     (image builds)
//
// Awpy needs Python 3.11 or newer. Three ways to get one, tried in order:
//
//   1. An interpreter already here (py -3.x on Windows, python3.x elsewhere).
//   2. `uv` on PATH, which downloads a self-contained Python of its own.
//   3. With --fetch-uv, the uv release binary is downloaded first and then
//      used as in 2. This is for build images whose system Python is too old
//      (the nixpacks base ships 3.10).
//
// It is safe to run again: an existing virtualenv is reused and pip only
// installs what is missing. Nothing outside the virtualenv is touched, so a
// system-wide awpy 2 used by other projects keeps working.
//
// The site does not need this to boot. Without it the parser registry falls
// back to demoparser2 and logs which one it is using.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REQUIREMENTS = path.join(ROOT, 'server', 'demoparser', 'requirements-awpy.txt');
const WIN = process.platform === 'win32';

/** Python uv is asked for when it has to bring its own. */
const UV_PYTHON = '3.12';
/** uv release fetched by --fetch-uv. Pinned so a rebuild gets the same tool. */
const UV_VERSION = process.env.AIM4_UV_VERSION || '0.5.11';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

if (flag('-h') || flag('--help')) {
  console.log(
    [
      'Usage: node scripts/awpy-setup.mjs [--venv DIR] [--python EXE] [--uv] [--fetch-uv]',
      '',
      '  --venv DIR     where to build the virtualenv (default ~/.aim4/awpy,',
      '                 or AIM4_AWPY_VENV)',
      '  --python EXE   base interpreter to build it from (3.11+)',
      '  --uv           use uv even when a suitable Python is installed',
      '  --fetch-uv     download uv when it is needed and not on PATH'
    ].join('\n')
  );
  process.exit(0);
}

const venv = path.resolve(
  option('--venv') || process.env.AIM4_AWPY_VENV || path.join(os.homedir(), '.aim4', 'awpy')
);
const venvPython = WIN ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python');

function run(cmd, cmdArgs, { quiet = false } = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    windowsHide: true
  });
  return { ok: res.status === 0 && !res.error, out: String(res.stdout || '').trim(), res };
}

function fail(message) {
  console.error(`awpy-setup: ${message}`);
  process.exit(1);
}

/** [major, minor] of an interpreter, or null when it cannot be run. */
function pythonVersion(cmd, pre = []) {
  const { ok, out } = run(
    cmd,
    [...pre, '-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'],
    { quiet: true }
  );
  if (!ok) return null;
  const [major, minor] = out.split(/\s+/).map(Number);
  return Number.isFinite(major) && Number.isFinite(minor) ? [major, minor] : null;
}

const usable = (v) => v && (v[0] > 3 || (v[0] === 3 && v[1] >= 11));

/** A Python 3.11+ already on this machine, as [command, ...leading args]. */
function findPython() {
  const explicit = option('--python') || process.env.AIM4_AWPY_BASE_PYTHON;
  if (explicit) {
    if (!usable(pythonVersion(explicit))) fail(`${explicit} is not a Python 3.11+ interpreter`);
    return [explicit];
  }
  const tries = [];
  // Newest first, stopping short of versions too new to have wheels yet.
  for (const minor of [13, 12, 11]) {
    if (WIN) tries.push(['py', `-3.${minor}`]);
    else tries.push([`python3.${minor}`]);
  }
  tries.push(WIN ? ['python'] : ['python3']);
  for (const [cmd, ...pre] of tries) {
    if (usable(pythonVersion(cmd, pre))) return [cmd, ...pre];
  }
  return null;
}

function haveUv() {
  return run('uv', ['--version'], { quiet: true }).ok ? 'uv' : null;
}

/** Download the pinned uv release next to the virtualenv and return its path. */
async function fetchUv() {
  const triples = {
    'linux-x64': 'x86_64-unknown-linux-gnu',
    'linux-arm64': 'aarch64-unknown-linux-gnu',
    'darwin-x64': 'x86_64-apple-darwin',
    'darwin-arm64': 'aarch64-apple-darwin'
  };
  const triple = triples[`${process.platform}-${process.arch}`];
  if (!triple) fail(`--fetch-uv has no build for ${process.platform}-${process.arch}; install uv by hand`);

  const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${triple}.tar.gz`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim4-uv-'));
  const archive = path.join(dir, 'uv.tar.gz');
  console.log(`awpy-setup: downloading uv ${UV_VERSION}`);
  const res = await fetch(url);
  if (!res.ok) fail(`could not download ${url}: HTTP ${res.status}`);
  fs.writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
  if (!run('tar', ['-xzf', archive, '-C', dir]).ok) fail('could not unpack the uv archive');
  const uv = path.join(dir, `uv-${triple}`, 'uv');
  if (!fs.existsSync(uv)) fail('the uv archive did not contain a uv binary');
  return uv;
}

async function main() {
  if (!fs.existsSync(REQUIREMENTS)) fail(`missing ${REQUIREMENTS}`);
  fs.mkdirSync(path.dirname(venv), { recursive: true });

  const python = flag('--uv') ? null : findPython();
  let uv = null;
  if (!python) {
    uv = haveUv() || (flag('--fetch-uv') ? await fetchUv() : null);
    if (!uv) {
      fail(
        'no Python 3.11+ found. Install one (python.org, or `winget install Python.Python.3.13`), ' +
          'or install uv (https://docs.astral.sh/uv/), then run this again.'
      );
    }
  }

  if (fs.existsSync(venvPython)) {
    console.log(`awpy-setup: reusing ${venv}`);
  } else if (python) {
    console.log(`awpy-setup: creating ${venv} with ${python.join(' ')}`);
    const [cmd, ...pre] = python;
    if (!run(cmd, [...pre, '-m', 'venv', venv]).ok) fail('could not create the virtualenv');
  } else {
    console.log(`awpy-setup: creating ${venv} with uv (Python ${UV_PYTHON})`);
    if (!run(uv, ['venv', '--python', UV_PYTHON, venv]).ok) fail('uv could not create the virtualenv');
  }

  console.log('awpy-setup: installing awpy');
  const installed = uv
    ? run(uv, ['pip', 'install', '--python', venvPython, '-r', REQUIREMENTS])
    : run(venvPython, [
        '-m',
        'pip',
        'install',
        '--disable-pip-version-check',
        '--quiet',
        '-r',
        REQUIREMENTS
      ]);
  if (!installed.ok) fail('pip could not install the requirements');

  const check = run(
    venvPython,
    ['-c', 'import awpy, numpy, polars; print(awpy.__version__, polars.__version__)'],
    { quiet: true }
  );
  if (!check.ok) fail(`the virtualenv does not import awpy: ${check.res.stderr || ''}`);
  const [awpyVersion, polarsVersion] = check.out.split(/\s+/);
  console.log(`awpy-setup: ready. awpy ${awpyVersion}, polars ${polarsVersion}, at ${venvPython}`);
}

main().catch((err) => fail(err.message));
