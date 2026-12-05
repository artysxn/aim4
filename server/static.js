// ---------------------------------------------------------------------------
// server/static.js
// Minimal static file server for the built `dist/` (build/build.mjs). Binds the
// same origin as the API and the WebSocket, so http://<your-lan-ip>:<port> in a
// browser is the whole deployment.
// ---------------------------------------------------------------------------

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { cs3dMapForPath } from '../shared/cs3d/maps.js';
import { isGamemodePath } from '../shared/gamemodeIds.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// AIM4_DIST_DIR serves another build of the client, e.g. dist-account/, the
// signed-in build server/run-account.js serves beside the local-owner one.
export const DIST_DIR = process.env.AIM4_DIST_DIR
  ? path.resolve(__dirname, '..', process.env.AIM4_DIST_DIR)
  : path.join(__dirname, '..', 'dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  // Ported maps (public/maps/<slug>/<slug>.glb, scripts/gen-trainer-map.mjs).
  '.glb': 'model/gltf-binary'
};

export function distExists() {
  return fs.existsSync(path.join(DIST_DIR, 'index.html'));
}

// Extension-less page aliases: a deep link that reads better than its file.
const PAGE_ALIASES = {
  '/train': '/train.html',
  '/tools/editvalues': '/tools/editvalues.html',
  '/tools/level-editor': '/tools/level-editor.html',
  '/tools/zone-editor': '/tools/zone-editor.html'
};

// Paths owned by the site shell (index.html): its menu views live here.
//
// This is the only routing table in the deployment. It used to have to be kept
// in step with vercel.json and a skip regex in vite.config.js; staticRoutes
// test.js now checks this list against the pages the build actually emits.
export const SITE_VIEW_PATHS = new Set([
  '/tools',
  // Admin-only deck; the view refuses everyone else. Without this entry the
  // deep link serves the trainer shell instead of the SPA.
  '/tools/pitchdeck',
  '/tools/pitchtalk',
  // The public, shareable copies of both decks. Open to anyone with the link.
  '/public-pitch',
  '/public-talk',
  '/training',
  '/leaderboards',
  '/football',
  '/routines',
  '/achievements',
  '/map-practice',
  '/replay-viewer',
  '/demos',
  '/bookmarks',
  // The old name of Bookmarks; the client sends it on.
  '/playlists',
  '/database',
  '/charts',
  '/patterns',
  '/eye',
  '/performance',
  '/changelog',
  '/docs',
  '/contact',
  '/terms',
  '/privacy',
  '/refunds',
  // The shell's own error pages. Linked to directly from inside the app.
  '/404',
  '/403',
  // A player page is shared as /player/<id>; without these two entries the
  // link works only as an in-app navigation and a cold load falls through to
  // the trainer.
  '/player',
  '/uploads',
  '/team',
  '/account',
  '/admin',
  // The owner's Polymarket tracker; its sub pages are under /insights/.
  '/insights',
  // Legacy bookmarks still land on the SPA shell (client redirects).
  '/replays',
  '/replays/playlists',
  '/replays/upload',
  '/replays/stats',
  '/replays/analytics',
  '/replays/charts'
]);

// Shell-owned subtrees: /team/*, /account/* (sub-pages), /admin/* (training pages), /i/* (invites),
// /s2/* (shared 2D rounds), /d/* (shared documents).
export const SITE_VIEW_PREFIXES = ['/team/', '/account/', '/admin/', '/insights/', '/i/', '/s2/', '/d/', '/player/'];

function isSiteViewPath(rel) {
  return SITE_VIEW_PATHS.has(rel) || SITE_VIEW_PREFIXES.some((p) => rel.startsWith(p));
}

/**
 * Which page a path with no file behind it gets.
 *
 *   "/" and the site view paths   index.html, the site shell
 *   game-mode deep links          train.html (/gridshot, /gridshot/competitive)
 *   anything else                 index.html, answered 404: the shell sees a
 *                                 path it has no route for and shows its own
 *                                 "Page not found"
 *
 * The last line used to be train.html, so every dead or mistyped link opened
 * the old aim trainer UI instead of saying it was not found. /train and the
 * 3D map routes are resolved before this, by PAGE_ALIASES and cs3dMapForPath.
 *
 * @returns {{ page: string, status: number }}
 */
export function fallbackFor(rel) {
  if (rel === '/index.html' || isSiteViewPath(rel)) return { page: 'index.html', status: 200 };
  if (isGamemodePath(rel)) return { page: 'train.html', status: 200 };
  return { page: 'index.html', status: 404 };
}

/**
 * Try to serve a file from dist/. Returns true if handled.
 * SPA fallback: see fallbackFor(). The 3D map routes (/dust2, /de_nuke, ...)
 * are cs3d.html.
 */
export function tryServeStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  if (PAGE_ALIASES[rel]) rel = PAGE_ALIASES[rel];
  else if (!rel.includes('.') && cs3dMapForPath(rel)) rel = '/cs3d.html';

  const filePath = path.normalize(path.join(DIST_DIR, rel));
  if (!filePath.startsWith(DIST_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return true;
  }

  let target = filePath;
  let status = 200;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    // A missing asset (a path with an extension) is a plain 404, not a page:
    // a script or image request answered with HTML only hides what is missing.
    if (path.extname(rel) && path.extname(rel) !== '.html') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end('Not found');
      return true;
    }
    const fallback = fallbackFor(rel);
    status = fallback.status;
    target = path.join(DIST_DIR, fallback.page);
    if (!fs.existsSync(target)) target = path.join(DIST_DIR, 'index.html');
    if (!fs.existsSync(target)) return false;
  }

  const ext = path.extname(target).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const stat = fs.statSync(target);

  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': stat.size,
    // A userscript's name never changes and its update check reads this same URL,
    // so a day's cache would hide a new version behind the old one for a day.
    'Cache-Control': ext === '.html' || target.endsWith('.user.js') ? 'no-cache' : 'public, max-age=86400'
  });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  fs.createReadStream(target).pipe(res);
  return true;
}
