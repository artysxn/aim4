#!/usr/bin/env node
// ---------------------------------------------------------------------------
// scripts/mode-settings-schema.mjs
// Builds src/lib/modeSettingsSchema.js: every gamemode's practice settings as
// data, read off the trainer's own settings drawer (UIOverlay.js
// `_scenarioSettingsSections` for the fields, its `_bindRange` / change
// handlers for where each one is stored). The site's Play page draws its gear
// menus from it, so the two can never offer different settings.
//
//   node scripts/mode-settings-schema.mjs          write it
//   node scripts/mode-settings-schema.mjs --check  exit 1 if it would change
//
// A field whose handler does more than store the value (a conversion, two
// keys at once) is left out and listed, so it is never written wrongly.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src/components/UIOverlay.js');
const OUT = path.join(ROOT, 'src/lib/modeSettingsSchema.js');

const src = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');

/** Option lists drawn by a helper rather than written out. */
async function dynamicOptions(call) {
  if (/^duelsArenaSelectOptions\(/.test(call)) {
    const { ARENAS } = await import('../src/scenarios/DuelsScenario.js');
    const { duelsArenaSelectOptions } = await import('../src/scenarios/duelsArenas.js');
    return duelsArenaSelectOptions(ARENAS);
  }
  if (/^dmMapSelectOptions\(/.test(call)) {
    const { dmMapSelectOptions } = await import('../src/maps/dmMaps.js');
    return dmMapSelectOptions();
  }
  throw new Error(`unknown option helper ${call}`);
}

const unescape = (s) => s.replace(/\\(.)/g, '$1');
const decode = (s) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();

function optionsOf(html) {
  const out = [];
  const re = /<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g;
  let m;
  while ((m = re.exec(html))) out.push([decode(m[1]), decode(m[2])]);
  return out;
}

/** The sections: `{ id, label, body }` in the order the drawer has them. */
function sections() {
  const start = src.indexOf('  _scenarioSettingsSections() {');
  const end = src.indexOf('\n  _template() {', start);
  if (start < 0 || end < 0) throw new Error('UIOverlay: _scenarioSettingsSections not found');
  const block = src.slice(start, end);
  const re = /\{\s*id:\s*'([^']+)',\s*label:\s*'([^']+)',\s*body:\s*`([\s\S]*?)`\s*\}/g;
  const out = [];
  let m;
  while ((m = re.exec(block))) out.push({ id: m[1], label: m[2], body: m[3] });
  return out;
}

/** The fields of one section's markup, in order. */
async function fieldsOf(body) {
  const tokens = [
    ['range', /\$\{rf\('([^']+)',\s*'((?:[^'\\]|\\.)*)',\s*([-\d.]+),\s*([-\d.]+),\s*([-\d.]+)\)\}/g],
    ['bot', /\$\{botDifficultyField\('([^']+)'\)\}/g],
    ['switch', /<label class="field-check"><input type="checkbox" id="([^"]+)"[^>]*\/>\s*([^<]*)<\/label>/g],
    ['select', /<span class="field-label">([^<]*)<\/span>\s*(?:<\/div>)?\s*<select id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g],
    ['text', /<span class="field-label">([^<]*)<\/span>\s*(?:<\/div>)?\s*<input type="text" id="([^"]+)"[^>]*placeholder="([^"]*)"/g]
  ];
  const found = [];
  for (const [kind, re] of tokens) {
    let m;
    while ((m = re.exec(body))) found.push({ at: m.index, kind, m });
  }
  found.sort((a, b) => a.at - b.at);
  const out = [];
  for (const { kind, m } of found) {
    if (kind === 'range') out.push({ id: m[1], type: 'range', label: unescape(m[2]), min: +m[3], max: +m[4], step: +m[5] });
    else if (kind === 'bot') out.push({ id: m[1], type: 'select', label: 'Bot difficulty', options: [['hard', 'Hard'], ['medium', 'Medium'], ['easy', 'Easy']] });
    else if (kind === 'switch') out.push({ id: m[1], type: 'switch', label: decode(m[2]) });
    else if (kind === 'select') {
      const inner = m[3];
      const call = /\$\{(\w+\([^}]*\))\}/.exec(inner);
      const options = optionsOf(call ? await dynamicOptions(call[1]) : inner);
      out.push({ id: m[2], type: 'select', label: decode(m[1]), options });
    } else if (kind === 'text') out.push({ id: m[2], type: 'text', label: decode(m[1]), placeholder: decode(m[3]) });
  }
  return out;
}

/**
 * Where a field is stored and how: `{ path, int, scale, bool }`, or null when
 * its handler does more than store the value.
 *   int    the value is a whole number
 *   scale  stored = shown / scale (a percent kept as a fraction)
 *   bool   a select kept as true/false: `{ eq: v }` true when v is picked,
 *          `{ ne: v }` true when anything else is
 */
function bindingOf(id) {
  const esc = id.replace(/[-]/g, '\\-');
  const range = new RegExp(
    `this\\._bindRange\\('${esc}',\\s*\\(v, d\\) => \\{ d\\.([\\w.]+) = v(?: / (\\d+))?; \\}(,\\s*\\{ parse: \\(v\\) => parseInt\\(v, 10\\) \\})?\\);`
  ).exec(src);
  if (range) return { path: range[1], int: Boolean(range[3]), scale: range[2] ? Number(range[2]) : 0 };
  const change = new RegExp(
    `\\$\\('#${esc}'\\)\\??\\.addEventListener\\('(?:change|input)', \\(e\\) => \\{\\s*` +
      `(?:draft|this\\.settings\\.mutateDraft)\\(\\(d\\) => \\{ d\\.([\\w.]+) = ([^;]+); \\}\\);\\s*` +
      `(?:if \\(this\\._scenarioSettingsLive\\) this\\._applyScenarioSettingsLive\\(\\);\\s*)?\\}\\);`
  ).exec(src);
  if (!change) return null;
  const [, path, value] = change;
  if (/^e\.target\.(value|checked)(\.trim\(\))?$/.test(value)) return { path };
  if (/^parseInt\(e\.target\.value, 10\)$/.test(value)) return { path, int: true };
  const pick = /^e\.target\.value === '(\w+)' \? '\1' : '\w+'$/.exec(value);
  if (pick) return { path };
  const bool = /^e\.target\.value (===|!==) '(\w+)'$/.exec(value);
  if (bool) return { path, bool: bool[1] === '===' ? { eq: bool[2] } : { ne: bool[2] } };
  return null;
}

async function build() {
  const modes = {};
  const skipped = [];
  for (const s of sections()) {
    const fields = [];
    for (const f of await fieldsOf(s.body)) {
      const b = bindingOf(f.id);
      if (!b) {
        skipped.push(`${s.id}: ${f.id} (${f.label})`);
        continue;
      }
      const { id, ...rest } = f;
      const field = { key: b.path, ...rest };
      if (b.int) field.int = true;
      if (b.scale) field.scale = b.scale;
      if (b.bool) field.bool = b.bool;
      fields.push(field);
    }
    modes[s.id] = fields;
  }
  return { modes, skipped };
}

function render(modes) {
  const lines = [
    '// Generated by scripts/mode-settings-schema.mjs from the trainer\'s settings',
    '// drawer (src/components/UIOverlay.js). Do not edit by hand: change the',
    '// drawer and rerun. `key` is the path under the settings blob.',
    '',
    '/** @type {Record<string, Array<{ key: string, type: string, label: string, min?: number, max?: number, step?: number, int?: boolean, options?: string[][], placeholder?: string, scale?: number, bool?: { eq?: string, ne?: string } }>>} */',
    'export const MODE_SETTINGS = {'
  ];
  const ids = Object.keys(modes);
  ids.forEach((id, i) => {
    lines.push(`  ${/^[a-z_$][\w$]*$/i.test(id) ? id : JSON.stringify(id)}: [`);
    modes[id].forEach((f, j) => {
      const body = Object.entries(f)
        .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
        .join(', ');
      lines.push(`    { ${body} }${j < modes[id].length - 1 ? ',' : ''}`);
    });
    lines.push(`  ]${i < ids.length - 1 ? ',' : ''}`);
  });
  lines.push('};', '');
  return lines.join('\n');
}

const { modes, skipped } = await build();
const text = render(modes);
const check = process.argv.includes('--check');
const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : '';
if (check) {
  if (current !== text) {
    console.error('src/lib/modeSettingsSchema.js is out of date: run node scripts/mode-settings-schema.mjs');
    process.exit(1);
  }
  console.log('mode settings schema is up to date.');
} else {
  fs.writeFileSync(OUT, text);
  const count = Object.values(modes).reduce((n, f) => n + f.length, 0);
  console.log(`wrote ${path.relative(ROOT, OUT)}: ${Object.keys(modes).length} modes, ${count} fields`);
  if (skipped.length) console.log(`left out (handler does more than store the value):\n  ${skipped.join('\n  ')}`);
}
