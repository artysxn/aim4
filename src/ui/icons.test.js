// Run: node src/ui/icons.test.js

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { hasIcon, icon } from './icons.js';
import { ICON_PATHS } from './iconPaths.js';
import { mbIcon, mbWrap } from '../icons/menubuttons.js';

// Every icon draws: a path in the 960 box, tinted by the text colour.
for (const [name, d] of Object.entries(ICON_PATHS)) {
  assert.match(d, /^[Mm][-\d.]/, `${name} starts a path`);
  assert.ok(d.length > 20, `${name} has a shape`);
}
const svg = icon('map', { size: 16, cls: 'mb-icon' });
assert.match(svg, /^<svg class="ds-ic mb-icon" viewBox="0 -960 960 960" width="16" height="16" aria-hidden="true"/);

// CS2 glyphs are masks, wider for guns, and point at files that exist.
const awp = icon('awp', { size: 16 });
assert.match(awp, /ds-ic-mask/);
assert.match(awp, /width:38px;height:16px/);
for (const m of awp.matchAll(/url\('([^']+)'\)/g)) {
  assert.ok(fs.existsSync(new URL(`../../public${m[1]}`, import.meta.url)), `${m[1]} is in public/`);
}

// Unknown names draw nothing rather than a broken element; old names still work.
assert.equal(icon('no-such-icon'), '');
assert.ok(hasIcon('player') && hasIcon('team') && hasIcon('menu'));

// The filter helper takes any library name.
assert.match(mbIcon('rank'), /class="ds-ic mb-icon"/);
assert.match(mbWrap('buy', '<select></select>'), /^<div class="mb-control mb-control--buy"><svg/);

// Every icon the sidebar asks for exists.
const html = fs.readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const wanted = [...html.matchAll(/data-(?:ds-)?icon="([^"]+)"/g)].map((m) => m[1]);
assert.ok(wanted.length > 20);
for (const name of wanted) assert.ok(hasIcon(name), `index.html asks for "${name}"`);

console.log(`icons.test: ok (${Object.keys(ICON_PATHS).length} icons, ${new Set(wanted).size} used by the shell)`);
