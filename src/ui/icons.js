// ---------------------------------------------------------------------------
// ui/icons.js
// The design library's icons. One set for the whole site: the hand-picked
// pack in src/newicons plus Material Symbols Rounded (weight 400) for the
// rest, drawn as inline SVG so they take the colour of the text around them
// (fill: currentColor) and need no font or request.
//
//   icon('map')                       -> '<svg class="ds-ic" ...>'
//   icon('map', { size: 16, cls: 'mb-icon' })
//   <span data-ds-icon="map"></span>  + hydrateIcons(root)
//
// The few CS2 glyphs (AWP, T, CT) are images from public/, drawn through a CSS
// mask so they tint the same way.
//
// Plain JS with no bundler imports, so Node tests can import it too. To add an
// icon, see scripts/ds-icons.mjs.
// ---------------------------------------------------------------------------

import { ICON_PATHS } from './iconPaths.js';

/**
 * CS2 glyphs, tinted through a mask: [public/ URL, width / height]. Guns are
 * long, so they get a wider box at the same height as the round icons.
 */
const MASKS = {
  awp: ['/icons/equipment/awp.svg', 2.4],
  ak47: ['/icons/equipment/ak47.svg', 2.4],
  c4: ['/icons/equipment/c4.svg', 1],
  smoke: ['/icons/equipment/smokegrenade.svg', 1],
  flash: ['/icons/equipment/flashbang.svg', 1],
  he: ['/icons/equipment/hegrenade.svg', 1],
  molotov: ['/icons/equipment/molotov.svg', 1],
  defuser: ['/icons/equipment/defuser.svg', 1],
  armor: ['/icons/equipment/armor_helmet.svg', 1]
};

/** Older names still used around the site, mapped onto the set. */
const ALIASES = {
  player: 'person',
  team: 'groups',
  menu: 'category',
  'round-type': 'category'
};

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** True when `name` draws something. */
export function hasIcon(name) {
  const key = ALIASES[name] || name;
  return Boolean(ICON_PATHS[key] || MASKS[key]);
}

/**
 * One icon as markup.
 * @param {string} name
 * @param {{ size?: number, cls?: string, title?: string }} [opts]
 */
export function icon(name, { size = 20, cls = '', title = '' } = {}) {
  const key = ALIASES[name] || name;
  const klass = `ds-ic${cls ? ` ${cls}` : ''}`;
  const a11y = title ? `role="img" aria-label="${esc(title)}"` : 'aria-hidden="true"';
  const mask = MASKS[key];
  if (mask) {
    const [url, aspect] = mask;
    const w = Math.round(size * aspect);
    return `<span class="${klass} ds-ic-mask" style="--ds-mask:url('${url}');width:${w}px;height:${size}px" ${a11y}></span>`;
  }
  const d = ICON_PATHS[key];
  if (!d) return '';
  return `<svg class="${klass}" viewBox="0 -960 960 960" width="${size}" height="${size}" ${a11y} focusable="false"><path d="${d}"/></svg>`;
}

/** Fill every `[data-ds-icon]` under `root` (and the legacy sidebar `[data-icon]` slots). */
export function hydrateIcons(root = document, { legacy = false } = {}) {
  const sel = legacy ? '[data-ds-icon], [data-icon]' : '[data-ds-icon]';
  for (const el of root.querySelectorAll(sel)) {
    const name = el.dataset.dsIcon || el.dataset.icon;
    const size = Number(el.dataset.dsSize) || 20;
    const html = icon(name, { size });
    if (html) el.innerHTML = html;
  }
}
