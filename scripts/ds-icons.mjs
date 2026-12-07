#!/usr/bin/env node
// ---------------------------------------------------------------------------
// scripts/ds-icons.mjs
// Builds src/ui/iconPaths.js, the design library's icon set.
//
// Two sources, in order:
//   1. src/newicons/*.svg, the hand-picked pack (Google Material Symbols
//      exports, 24 px, weight 400). PACK maps our names onto those files and
//      always wins; an ICONS entry whose Material name is in the pack also
//      takes the pack's file.
//   2. Material Symbols Rounded, weight 400, outlined (npm
//      @material-symbols/svg-400) for everything else in ICONS, so the strokes
//      match the pack.
// Only the icons named below are kept, so the site ships a few kilobytes of
// path data instead of an icon font, and every icon is inline SVG: offline in
// the exe, tintable with currentColor, no flash of ligature text.
//
// To add an icon: drop the SVG into src/newicons and add it to PACK (or to
// ICONS under its Google name), then run
//
//   node scripts/ds-icons.mjs
//
// Today every icon comes from the pack. Only a name missing from it needs the
// Material package as a fallback:
//   npm pack @material-symbols/svg-400@0.50.0   (anywhere, then untar it)
//   node scripts/ds-icons.mjs <path to the untarred package>
//
// Browse names at https://fonts.google.com/icons (style Rounded, weight 400).
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'src/ui/iconPaths.js');
const OUT_CSS = path.join(ROOT, 'src/ui/iconMasks.css');
const PACK_DIR = path.join(ROOT, 'src/newicons');

/**
 * Our name -> file stem in src/newicons (the part before _24dp_). A stem that
 * exists in both fills takes FILL1 unless it ends in ':outline'. ':mirror'
 * flips it left to right (the pack's right-panel icons serve the left sidebar).
 */
export const PACK = {
  '2d': '2d_2',
  '3d': '3d_2',
  zone: 'activity_zone',
  'add-photo': 'add_photo_alternate',
  signals: 'airwave',
  apps: 'apps',
  'team-utility-archive': 'archive',
  performance: 'area_chart',
  range: 'arrow_range',
  charts: 'bar_chart',
  'team-stratbook': 'book_5',
  bookmarks: 'bookmark',
  'bookmark-add': 'bookmark_add',
  'bookmark-check': 'bookmark_check',
  box: 'box',
  'pattern-inspector': 'content_paste_search',
  database: 'database_search',
  delete: 'delete',
  edit: 'edit',
  paint: 'edit',
  'play-circle': 'play_circle',
  // The replay viewer's left panel: the pack's right-panel icons, mirrored.
  'panel-close': 'right_panel_close:mirror',
  'panel-open': 'right_panel_open:mirror',
  erase: 'ink_eraser',
  undo: 'undo',
  save: 'save',
  'team-docs': 'edit_document',
  routines: 'exercise',
  insights: 'finance_mode',
  'forward-10': 'forward_10',
  'fast-forward': 'fast_forward',
  'fast-rewind': 'fast_rewind',
  groups: 'group',
  'team-comms': 'headset_mic',
  uploads: 'input_circle',
  bets: 'list_alt',
  map: 'map',
  'map-practice': 'map',
  comment: 'mode_comment:outline',
  'comment-fill': 'mode_comment',
  buy: 'money_bag',
  expand: 'open_in_full',
  'team-drawing-board': 'palette',
  person: 'person',
  'pf-players': 'person',
  play: 'play_arrow',
  'demo-manager': 'play_circle',
  'replay-10': 'replay_10',
  'replay-viewer': 'replay',
  lost: 'skull',
  // The skull button: one player's kills or deaths.
  'player-cuts': 'skull_list',
  bots: 'smart_toy',
  'team-autocoach': 'sports',
  football: 'sports_soccer',
  // Names whose own icon was left out of the pack on purpose: these fit better.
  gamemodes: 'play_arrow',
  'team-positions': 'activity_zone',
  'pf-explore': 'arrow_range',
  tools: 'edit',
  phase: 'hourglass_empty',
  everyone: 'group',
  team: 'group',
  public: 'globe',
  home: 'apps',
  matches: 'view_list',
  add: 'add_circle',
  remove: 'do_not_disturb_on',
  eye: 'visibility:outline',
  'eye-fill': 'visibility',
  'eye-off': 'visibility_off',
  cloud: 'cloud:outline',
  'cloud-fill': 'cloud',
  'cloud-sync': 'cloud_sync',
  'cloud-done': 'cloud_done',
  'cloud-off': 'cloud_off',
  'cloud-download': 'cloud_download',
  'hourglass-off': 'hourglass_disabled',
  star: 'star',
  'star-outline': 'star:outline',
  'star-half': 'star_half',
  'team-strategies': 'strategy',
  opening: 'swords',
  side: 'sync_alt',
  table: 'table',
  'pf-antistrat': 'tactic',
  training: 'track_changes',
  'team-creator': 'track_changes',
  won: 'trophy',
  leaderboards: 'trophy',
  private: 'visibility_lock',
  volume: 'volume_up',
  'volume-down': 'volume_down',
  'volume-off': 'volume_off',
  xray: 'radiology:outline',
  'xray-on': 'radiology',
  crosshair: 'center_focus_weak',
  viewmodel: 'wrist',
  'cam-third': 'person_eye',
  'cam-fly': 'raven',
  'cam-walk': 'directions_run',
  resolution: 'desktop_windows',
  camera: 'photo_camera', video: 'landscape', keys: 'keyboard_keys',
  rank: 'workspace_premium',
  achievements: 'workspace_premium',
  'zone-select': 'ink_selection'
};


/**
 * Icons CSS draws by itself (a ::before on markup the library did not write),
 * emitted as custom properties: mask: var(--ds-i-chevron-down) center / contain.
 */
export const CSS_ICONS = ['chevron-down', 'dominance', 'person', 'groups', 'check', 'close', 'filter-off', 'search'];

/**
 * Icons the pack has no file for, drawn here in the same 960 box and in the
 * pack's style (rounded, weight 400). Dropping a matching file into
 * src/newicons and naming it in PACK replaces the drawing.
 */
export const DRAWN = {
  // Two round-ended bars, the partner of the pack's play_arrow.
  // The pack's chevrons with a bar at the far end, for a pager's first and last page.
  'first-page':
    'M315-260q-14.6 0-24.8-10.2T280-295v-370q0-14.6 10.2-24.8T315-700t24.8 10.2T350-665v370q0 14.6-10.2 24.8T315-260Zm199-220l155.2 155.2q10.4 10.4 10.4 25.6t-10.4 26.4t-26 11.2t-26.4-10.8L435.6-453.6q-5.6-5.6-8.4-12.4T424.4-480t2.8-14.4q2.8-6.8 8.4-12.4l181.2-180.8q11.2-11.2 26.4-10.8t26 11.2t10.4 26.4T669.2-634.8L514-480Z',
  'last-page':
    'M446-480L291.2-634.8Q280.4-645.6 280.4-660.8T291.2-687.2T317.2-698.4t26.4 10.8l181.2 180.8q5.6 5.6 8.4 12.4T535.6-480t-2.8 14.4t-8.4 12.4l-181.2 181.2q-11.2 10.8-26.4 10.8T291.2-272.8T280.4-299.2t10.4-25.6L446-480Zm199 220q-14.6 0-24.8-10.2T610-295v-370q0-14.6 10.2-24.8T645-700t24.8 10.2T680-665v370q0 14.6-10.2 24.8T645-260Z',
  pause:
    'M640-200q-33 0-56.5-23.5T560-280v-400q0-33 23.5-56.5T640-760q33 0 56.5 23.5T720-680v400q0 33-23.5 56.5T640-200Zm-320 0q-33 0-56.5-23.5T240-280v-400q0-33 23.5-56.5T320-760q33 0 56.5 23.5T400-680v400q0 33-23.5 56.5T320-200Z',
  // A rounded keyboard: two rows of five keys and a space bar.
  keyboard:
    'M160-200q-33 0-56.5-23.5T80-280v-400q0-33 23.5-56.5T160-760h640q33 0 56.5 23.5T880-680v400q0 33-23.5 56.5T800-200H160Zm0-80h640v-400H160v400Zm160-40h320v-80H320v80ZM200-440h80v-80h-80v80Zm120 0h80v-80h-80v80Zm120 0h80v-80h-80v80Zm120 0h80v-80h-80v80Zm120 0h80v-80h-80v80ZM200-560h80v-80h-80v80Zm120 0h80v-80h-80v80Zm120 0h80v-80h-80v80Zm120 0h80v-80h-80v80Zm120 0h80v-80h-80v80Z'
};

/** Our name -> Material Symbols Rounded name. Grouped by where they are used. */
export const ICONS = {
  // ---- generic
  search: 'search',
  close: 'close',
  check: 'check',
  'check-circle': 'check_circle',
  cancel: 'cancel',
  'chevron-down': 'keyboard_arrow_down',
  'chevron-up': 'keyboard_arrow_up',
  'chevron-left': 'chevron_left',
  'chevron-right': 'chevron_right',
  'arrow-forward': 'arrow_forward',
  'arrow-back': 'arrow_back',
  swap: 'swap_horiz',
  'more-horiz': 'more_horiz',
  menu: 'menu',
  tune: 'tune',
  filter: 'filter_alt',
  columns: 'view_column',
  'filter-off': 'filter_alt_off',
  settings: 'settings',
  info: 'info',
  help: 'help',
  star: 'star',
  sort: 'sort',
  refresh: 'refresh',
  'open-new': 'open_in_new',
  logout: 'logout',
  // ---- filters
  map: 'map',
  person: 'person',
  groups: 'groups',
  category: 'category',
  rank: 'military_tech',
  buy: 'payments',
  'enemy-buy': 'account_balance_wallet',
  won: 'trophy',
  lost: 'heart_broken',
  side: 'flag',
  dominance: 'bolt',
  calendar: 'calendar_month',
  history: 'history',
  result: 'scoreboard',
  opening: 'swords',
  'decided-mid': 'hourglass_top',
  'decided-late': 'hourglass_bottom',
  public: 'public',
  mine: 'cloud_upload',
  zone: 'pin_drop',
  // ---- sidebar
  'demo-manager': 'video_library',
  database: 'database',
  'pattern-inspector': 'manage_search',
  'pf-search': 'search',
  'pf-antistrat': 'shield',
  'pf-players': 'person',
  'pf-meta': 'tune',
  charts: 'bar_chart',
  performance: 'monitoring',
  bookmarks: 'bookmark',
  uploads: 'cloud_upload',
  insights: 'query_stats',
  'map-practice': 'map',
  routines: 'event_repeat',
  achievements: 'workspace_premium',
  leaderboards: 'leaderboard',
  'replay-viewer': 'replay',
  team: 'groups',
  'team-docs': 'description',
  'team-stratbook': 'menu_book',
  'team-strategies': 'chess',
  'team-drawing-board': 'draw',
  'team-utility-archive': 'inventory_2',
  'team-autocoach': 'scoreboard',
  'team-comms': 'headset_mic',
  'team-creator': 'stylus',
  account: 'account_circle',
  football: 'sports_soccer',
  training: 'target',
  bots: 'smart_toy',
  bets: 'receipt_long',
  signals: 'sensors'
};

/** One decimal is plenty in a 960 unit box (40 units a pixel at 24 px). */
function tidy(d) {
  return d.replace(/(\d+\.\d)\d+/g, '$1').replace(/(\d)\.0(?!\d)/g, '$1');
}

/**
 * Rescale a path drawn in `box` (e.g. 0 0 24 24) into the library's
 * 0 -960 960 960 box, so every icon shares one viewBox. Absolute coordinates
 * are scaled and shifted, relative ones only scaled. Arcs are refused: the
 * pack has none, and their radii/flags would need separate handling.
 * `mirror` flips the icon left to right.
 */
function toBox960(d, box, mirror = false) {
  const [bx, by, bw, bh] = box || [0, 0, 24, 24];
  if (!mirror && bx === 0 && by === -960 && bw === 960 && bh === 960) return tidy(d);
  const k = 960 / bw;
  const X = (v, rel) => (rel ? (mirror ? -v : v) * k : mirror ? 960 - (v - bx) * k : (v - bx) * k);
  const Y = (v, rel) => (rel ? v * (960 / bh) : (v - by) * (960 / bh) - 960);
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/g) || [];
  const ARGS = { m: 2, l: 2, t: 2, h: 1, v: 1, c: 6, s: 4, q: 4, z: 0 };
  const outp = [];
  let cmd = '';
  let i = 0;
  const fmt = (n) => String(Math.round(n * 10) / 10);
  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i])) {
      cmd = tokens[i++];
      outp.push(cmd);
      if (cmd.toLowerCase() === 'z') continue;
    }
    const lc = cmd.toLowerCase();
    if (lc === 'a') throw new Error('arc commands are not supported in src/newicons paths');
    const n = ARGS[lc];
    if (n === undefined) throw new Error(`unknown path command ${cmd}`);
    if (n === 0) continue;
    const rel = cmd === lc;
    const nums = tokens.slice(i, i + n).map(Number);
    i += n;
    if (lc === 'h') outp.push(fmt(X(nums[0], rel)));
    else if (lc === 'v') outp.push(fmt(Y(nums[0], rel)));
    else for (let j = 0; j < n; j += 2) outp.push(`${fmt(X(nums[j], rel))} ${fmt(Y(nums[j + 1], rel))}`);
    // A moveto's extra pairs are linetos of the same kind.
    if (lc === 'm') cmd = rel ? 'l' : 'L';
  }
  return outp.join(' ').replace(/ ([a-zA-Z])/g, '$1').replace(/([a-zA-Z]) /g, '$1').replace(/ -/g, '-');
}

function main() {
  // The Material package is only read for names the pack does not cover.
  const pkg = process.argv[2];
  const dir = pkg ? path.join(pkg, 'rounded') : null;
  const out = {};
  const missing = [];
  const packFiles = fs.readdirSync(PACK_DIR).filter((f) => f.endsWith('.svg'));
  // Paths already generated, for Material-only names when the package is not
  // at hand: adding a pack icon should not need the npm download again.
  const previous = {};
  if (fs.existsSync(OUT)) {
    for (const m of fs.readFileSync(OUT, 'utf8').matchAll(/^ {2}("[^"]+"): ("[^"]*")/gm)) {
      previous[JSON.parse(m[1])] = JSON.parse(m[2]);
    }
  }
  const fromPack = (spec) => {
    const [stem, ...flags] = spec.split(':');
    const mine = packFiles.filter((f) => f.startsWith(`${stem}_24dp_`));
    const pick =
      mine.find((f) => f.includes(flags.includes('outline') ? '_FILL0_' : '_FILL1_')) ||
      mine.find((f) => !f.includes('('));
    if (!pick) return null;
    const svg = fs.readFileSync(path.join(PACK_DIR, pick), 'utf8');
    const box = svg.match(/viewBox="([^"]+)"/)?.[1].split(/[\s,]+/).map(Number);
    const d = [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map((m) => m[1]).join(' ');
    return toBox960(d, box, flags.includes('mirror'));
  };
  for (const [ours, spec] of Object.entries(PACK)) {
    const d = fromPack(spec);
    if (d) out[ours] = d;
    else missing.push(`${ours} -> src/newicons/${spec}`);
  }
  for (const [ours, theirs] of Object.entries(ICONS)) {
    if (out[ours]) continue;
    const packed = fromPack(theirs);
    if (packed) {
      out[ours] = packed;
      continue;
    }
    const file = dir && path.join(dir, `${theirs}.svg`);
    const alt = dir && path.join(dir, `${theirs}-fill.svg`);
    const src = dir && fs.existsSync(file) ? file : dir && fs.existsSync(alt) ? alt : null;
    if (!src) {
      if (!dir && previous[ours]) out[ours] = previous[ours];
      else missing.push(`${ours} -> ${theirs}`);
      continue;
    }
    const svg = fs.readFileSync(src, 'utf8');
    const d = [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map((m) => m[1]);
    if (!d.length) {
      missing.push(`${ours} -> ${theirs} (no path)`);
      continue;
    }
    // One decimal is plenty in a 960 unit box (a 24 px icon is 40 units a
    // pixel), and with relative commands the error still never adds up to
    // anything visible. Halves the file.
    out[ours] = tidy(d.join(' '));
  }
  for (const [ours, d] of Object.entries(DRAWN)) {
    if (!out[ours]) out[ours] = tidy(d);
  }
  if (missing.length) {
    console.error(`missing:\n  ${missing.join('\n  ')}`);
    process.exit(1);
  }
  const body = Object.entries(out)
    .map(([k, d]) => `  ${JSON.stringify(k)}: ${JSON.stringify(d)}`)
    .join(',\n');
  const text = `// Generated by scripts/ds-icons.mjs from src/newicons, the few icons drawn in
// its DRAWN map, and Material Symbols Rounded (weight 400, Apache 2.0). Do not
// edit by hand: add the icon there and rerun.
// Every path is in a 960 unit box at viewBox="0 -960 960 960".

export const ICON_PATHS = {
${body}
};
`;
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, text);
  const vars = CSS_ICONS.map((k) => {
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 -960 960 960'><path d='${out[k]}'/></svg>`;
    return `  --ds-i-${k}: url("data:image/svg+xml,${encodeURIComponent(svg).replace(/%20/g, ' ').replace(/%2C/g, ',')}");`;
  }).join('\n');
  fs.writeFileSync(
    OUT_CSS,
    `/* Generated by scripts/ds-icons.mjs. Icons as CSS masks, for rules that draw
   an icon on markup they do not own: mask: var(--ds-i-NAME) center / contain. */
:root {
${vars}
}
`
  );
  console.log(`${Object.keys(out).length} icons -> ${path.relative(ROOT, OUT)} (${(text.length / 1024).toFixed(1)} kB)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
