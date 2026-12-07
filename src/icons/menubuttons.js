// ---------------------------------------------------------------------------
// icons/menubuttons.js
// Leading icons for filter controls (map, players, teams, search, rank, buy...).
// The glyphs come from the design library (src/ui/icons.js); any icon name it
// knows works as a `kind` here.
// ---------------------------------------------------------------------------

import { icon } from '../ui/icons.js';

/** The kinds the panels have always used. Kept so callers can list them. */
export const MENU_BTN = {
  map: 'map',
  player: 'person',
  team: 'groups',
  search: 'search',
  star: 'star',
  menu: 'category'
};

/** Leading icon for buttons, tabs, and summary labels. */
export function mbIcon(kind, size = 18) {
  return icon(MENU_BTN[kind] || kind, { size, cls: 'mb-icon' });
}

/** Wrap a select / input / toggle so the icon sits left of the text. */
export function mbWrap(kind, controlHtml) {
  return `<div class="mb-control mb-control--${kind}">${mbIcon(kind)}${controlHtml}</div>`;
}

/** Icon + label for flex summaries that already own a chevron. */
export function mbSummary(kind, labelHtml) {
  return `<span class="mb-summary">${mbIcon(kind)}<span class="mb-label">${labelHtml}</span></span>`;
}
