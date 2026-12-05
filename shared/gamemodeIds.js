// ---------------------------------------------------------------------------
// shared/gamemodeIds.js
// The aim trainer's game modes by URL id, without the scenario classes, so the
// server can tell a game-mode deep link (/gridshot, /gridshot/competitive)
// from a path nobody owns.
//
// The server used to send EVERY unknown path to the trainer, so a mistyped or
// dead link opened the old aim trainer UI instead of the site's "Page not
// found". Now it sends only these to the trainer and the rest to the site
// shell, which shows its own 404.
//
// Must match the keys of SCENARIOS in src/core/SceneManager.js;
// gamemodeIds.test.js checks that it does.
// ---------------------------------------------------------------------------

export const GAMEMODE_IDS = Object.freeze([
  'gridshot',
  'stars',
  'bounce',
  'microflicks',
  'pasu',
  'spidershot',
  'survival',
  'arena',
  'snipercrossfire',
  'duels',
  'range',
  'tracking',
  'deathmatch',
  'sequence',
  'sequencespeed',
  'sequencetracking',
  'double',
  'doubletracking',
  'ball',
  'bouncetracking',
  'pasutracking',
  'turn',
  'box',
  'circle',
  'threeshot',
  'cover',
  'drone',
  'line',
  'loops',
  'loopstracking',
  'expand',
  'galaxy',
  'waves',
  'sequenceultra',
  'reactiontime',
  'sniperholds',
  'sniperquickscopes',
  'pitrifle',
  'coverawp',
  'sniperflicks',
  'snipertracking',
  'rapidtrack',
  'doorsawp',
  'peekswitch',
  'peekswitchbots'
]);

const IDS = new Set(GAMEMODE_IDS);
const VARIANTS = new Set(['competitive', 'adaptive']);

/**
 * True for exactly the paths the trainer serves as a game mode: /<id> and
 * /<id>/<competitive|adaptive>. Strict on purpose. The trainer's own parser
 * (src/lib/gamemodeRoutes.js) is looser because it runs on a page that is
 * already the trainer; this one decides whether a page is the trainer at all.
 */
export function isGamemodePath(pathname) {
  const parts = String(pathname || '')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean)
    .map((p) => p.toLowerCase());
  if (parts.length === 1) return IDS.has(parts[0]);
  if (parts.length === 2) return IDS.has(parts[0]) && VARIANTS.has(parts[1]);
  return false;
}
