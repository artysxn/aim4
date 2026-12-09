// ---------------------------------------------------------------------------
// index.js — AIM4 backend
//   REST  /api/configs     → settings share codes
//   WS    /ws              → multiplayer duels (128 tick)
//   GET   /*               → static client (when AIM4_SERVE_STATIC=1)
//
// Dev:  npm run dev          (build dist/ without minifying, then serve it)
// Host: npm start            (serves dist/ + API + WS on 0.0.0.0 for LAN)
// API:  npm run server       (API + WS only on 127.0.0.1, no static files)
// ---------------------------------------------------------------------------

// First, so every module below sees SUPABASE_* and friends from .env.
import './env.js';
import { ANSWER_HERE, UPSTREAM, goesUpstream, proxyUpstream } from './upstream.js';
import { isOnline, offlineMe, offlineStatus, offlineUser, queueUpload } from './offline.js';
import http from 'http';
import { WebSocketServer } from 'ws';
import { saveConfig, getConfig } from './store.js';
import { getBaselines, saveBaselines } from './baselinesStore.js';
import { isValidCodeFormat, normalizeCode } from './configCodes.js';
import { MultiplayerServer } from './lobby.js';
import { FootballServer } from './football.js';
import { tryServeStatic, distExists } from './static.js';
import { handleReplayRequest } from './replays/routes.js';
import { handleGifShare } from './replays/gifShare.js';
import { convertSavedGifs } from './replays/gifStore.js';
import { handleRecorderRequest } from './recorder/routes.js';
import { handleEyeRequest } from './eye/routes.js';
import { handleSimilarRequest } from './similar/routes.js';
import { eyeRelay } from './eye/relay.js';
import { handleSampleDemoRequest } from './replays/sampleDemos.js';
import { handlePracticeDemoRequest, sweepPracticeTmp } from './replays/practiceDemos.js';
import { handleTeamRequest } from './replays/teamRoutes.js';
import { handleAdminRequest } from './admin/routes.js';
import { handleAccountRequest } from './account/routes.js';
import { handleSupportRequest } from './support/routes.js';
import { handlePitchRequest } from './pitchRoutes.js';
import { handleBillingRequest } from './billing/routes.js';
import { handleFaceitWebhookRequest } from './ingest/faceit/webhookRoutes.js';
import { handleCs3dRequest } from './cs3d/routes.js';
import { handleLocalRequest } from './local/routes.js';
import { handleInsightsRequest } from './insights/routes.js';
import { handleInsightsLocalRequest, maybeStartExecutor } from './insights/executor.js';
import { checkCaseSensitivity, sweepStaleUploads } from './replays/demoStore.js';
import { resumeInterruptedParses, sweepBatchFiles } from './replays/jobs.js';
import { printHostBanner, fetchPublicIp } from './network.js';
import { localMode, OWNER_NAME } from './local/mode.js';
// Hosted-only boot jobs, started below only when local mode is off.
import { seedAdmins } from './entitlements/service.js';
import { startGeoUpdater } from './account/geo.js';
import { backfillEffectiveEntitlements } from './entitlements/load.js';
import { startSweep } from './entitlements/sweep.js';
import { startVrsSync } from './replays/vrsSync.js';
import { warmCloakBrowserCache } from './ingest/hltv/cloakBrowser.js';
import { loadConfig as loadIngestConfig } from './ingest/hltv/config.js';
import { startSupervisor as startIngestSupervisor } from './ingest/hltv/service.js';

import { recordRequest } from './perf.js';

// Everything below the boot scramble is a hosted-deployment job: a database, a
// scheduled walk of somebody else's demos, a browser to prefetch. None of it
// belongs on a single machine, and each one is a boot-time stall or a failed
// fetch when the network is not there. AIM4_LOCAL=0 puts all of it back.
const LOCAL = localMode();

// PORT (no prefix) is the convention most hosts inject; AIM4_API_PORT still
// wins so existing local/host scripts are unaffected.
const PORT = Number(process.env.AIM4_API_PORT || process.env.PORT || 3784);
const HOST = process.env.AIM4_HOST || '127.0.0.1';
const SERVE_STATIC =
  process.env.AIM4_SERVE_STATIC === '1' || process.env.AIM4_SERVE_STATIC === 'true';
const MAX_BODY = 64 * 1024;

// Public host (e.g. "203.0.113.5:3784") shared with clients so the host can
// build an invite link that works for friends over the internet. Filled in
// asynchronously at startup when serving statically (host mode).
let publicHost = null;

// Basic, low-risk hardening applied to every HTTP response. Intentionally no
// CSP here — a strict policy can break Three.js / WebSocket without care.
function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(json);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  setSecurityHeaders(res);

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  // Timed on 'close' rather than 'finish': a client that disconnects mid-stream
  // still cost the server the work, and a route that only ever gets abandoned
  // is exactly the one worth seeing in the panel.
  const startedNs = process.hrtime.bigint();
  res.once('close', () => {
    recordRequest(
      req.method || 'GET',
      url.pathname,
      Number(process.hrtime.bigint() - startedNs) / 1e6,
      res.statusCode || 0
    );
  });

  try {
    // With AIM4_UPSTREAM set, the data comes from the online aim4 (server/upstream.js).
    if (goesUpstream(url.pathname)) {
      if ((await proxyUpstream(req, res, url)) !== ANSWER_HERE) return;
    }

    // The desktop app's server while the online aim4 is out of reach (server/offline.js).
    if (UPSTREAM && url.pathname === '/api/offline/status') {
      const body = JSON.stringify(offlineStatus(req));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    if (UPSTREAM && !isOnline() && url.pathname.startsWith('/api/')) {
      const reply = (status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(value));
      };
      // The last account that signed in here, as the online aim4 last described it.
      if (req.method === 'GET' && url.pathname === '/api/me') {
        const me = offlineMe(req);
        reply(me ? 200 : 401, me || { error: 'You are offline, and this account has not signed in on this PC before.' });
        return;
      }
      // A demo added offline goes into the library here and into the queue for the cloud.
      if (req.method === 'POST' && url.pathname === '/api/replays/demos') {
        const user = offlineUser(req);
        if (!user) {
          reply(401, { error: 'You are offline: sign in on this PC while online once, then demos can be added offline.' });
          return;
        }
        const copy = await queueUpload(req, user);
        if (!(await handleReplayRequest(copy, res, url))) reply(404, { error: 'Not found.' });
        return;
      }
      // What needs the online account (billing, plans, sessions, admin) waits for the connection.
      if (/^\/api\/(account|billing|entitlements|admin|support|affiliates|referrals|ingest)\b/.test(url.pathname) && req.method !== 'GET') {
        reply(503, { error: 'You are offline. This needs the online aim4; it will work again when the connection is back.' });
        return;
      }
    }

    // Local mode's own profile mirror. Ahead of everything else because it is
    // the only route that exists purely because there is no database.
    if (await handleLocalRequest(req, res, url)) {
      return;
    }

    // Replays own their transport: a .dem upload streams to disk and a tick
    // buffer comes back as binary, so this runs ahead of the JSON body reader
    // and its 64 KB cap. It must also run ahead of the generic OPTIONS reply
    // below, which allows neither Authorization nor the upload's own headers —
    // answering a replay preflight there makes the browser refuse the upload.
    if (url.pathname.startsWith('/api/sampledemos') && (await handleSampleDemoRequest(req, res, url))) {
      return;
    }

    // Map Practice duel matches (replays/practiceDemos.js): their own folder,
    // never the library. Binary both ways, so ahead of the JSON body reader too.
    if (url.pathname.startsWith('/api/practicedemos') && (await handlePracticeDemoRequest(req, res, url))) {
      return;
    }

    if (url.pathname.startsWith('/api/replays') && (await handleReplayRequest(req, res, url))) {
      return;
    }

    // The desktop recorder's download and update feed. Ahead of the JSON body
    // reader for the same reason replays are: publishing a build streams an
    // executable through, and serving one sends binary back.
    if (url.pathname.startsWith('/api/recorder') && (await handleRecorderRequest(req, res, url))) {
      return;
    }

    // aim4 eye: linking the desktop app, and chats relayed to it. Streams its
    // answers back as server-sent events, so it reads its own bodies.
    if (url.pathname.startsWith('/api/eye/') && (await handleEyeRequest(req, res, url))) {
      return;
    }

    // Similar Rounds: the desktop app's own scan over the library, on this
    // PC's threads. Streams its progress, so it reads its own body.
    if (url.pathname.startsWith('/api/similar/') && (await handleSimilarRequest(req, res, url))) {
      return;
    }

    // Same reasoning as replays: teams answer their own preflight, because the
    // generic OPTIONS reply below does not allow the Authorization header.
    if (url.pathname.startsWith('/api/teams') && (await handleTeamRequest(req, res, url))) {
      return;
    }

    // Admin owns its own CORS and cache headers: the generic send() below
    // answers with Access-Control-Allow-Origin: *, which is right for a public
    // demo library and wrong for an endpoint that can grant subscriptions.
    if (url.pathname.startsWith('/api/admin') && (await handleAdminRequest(req, res, url))) {
      return;
    }

    // Billing runs before the JSON reader below: webhook signatures are
    // computed over the exact bytes a provider sent, so the raw body has to
    // survive, and MAX_BODY / JSON.parse would consume it.
    if (url.pathname.startsWith('/api/billing') && (await handleBillingRequest(req, res, url))) {
      return;
    }

    // Same raw-body reasoning as billing, plus one of its own: FACEIT retries
    // any non-2xx, so this must answer fast and must not sit behind the JSON
    // reader's 64 KB cap and parse.
    if (
      url.pathname.startsWith('/api/ingest/faceit') &&
      (await handleFaceitWebhookRequest(req, res, url))
    ) {
      return;
    }

    if (await handleAccountRequest(req, res, url)) {
      return;
    }

    // Tickets from /contact and the notification feed. Reads its own JSON
    // bodies like account does, so it runs ahead of the generic reader too.
    if (await handleSupportRequest(req, res, url)) {
      return;
    }

    // The pitch deck's live wording. Public, read-only, and cacheable, which is
    // none of the things the generic no-store JSON reply below is.
    if (await handlePitchRequest(req, res, url)) {
      return;
    }

    // 3D map packs: static, public, long-cached binaries with their own CORS.
    if (url.pathname.startsWith('/api/cs3d/') && (await handleCs3dRequest(req, res, url))) {
      return;
    }

    // Insights (the owner's Polymarket tracker). Reads its own bodies; answers
    // 404 to everyone but the owner and the owner's linked PC executor.
    if (url.pathname.startsWith('/api/insights/') && (await handleInsightsRequest(req, res, url))) {
      return;
    }
    // The executor's settings on this PC (key, wallet). Never proxied upstream.
    if (url.pathname.startsWith('/api/insights-local/') && (await handleInsightsLocalRequest(req, res, url))) {
      return;
    }

    if (req.method === 'OPTIONS') {
      send(res, 204, {});
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/configs') {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        send(res, 400, { error: 'Invalid JSON body' });
        return;
      }
      const { code, created } = saveConfig(body.settings);
      send(res, 201, { code, created });
      return;
    }

    const match = url.pathname.match(/^\/api\/configs\/([^/]+)$/);
    if (req.method === 'GET' && match) {
      const code = normalizeCode(decodeURIComponent(match[1]));
      if (!isValidCodeFormat(code)) {
        send(res, 400, { error: 'Invalid code format' });
        return;
      }
      const settings = getConfig(code);
      if (!settings) {
        send(res, 404, { error: 'Code not found' });
        return;
      }
      send(res, 200, { code, settings });
      return;
    }

    // Aim4 rating baselines — read by the game, written by /tools/editvalues.
    if (req.method === 'GET' && url.pathname === '/api/baselines') {
      send(res, 200, { baselines: getBaselines() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/baselines') {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        send(res, 400, { error: 'Invalid JSON body' });
        return;
      }
      try {
        const saved = saveBaselines(body.baselines ?? body);
        send(res, 200, { ok: true, baselines: saved });
      } catch (err) {
        send(res, 400, { error: err.message || 'Invalid baselines payload' });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mp/status') {
      send(res, 200, {
        ok: true,
        ws: '/ws',
        publicHost,
        region: process.env.AIM4_REGION || null,
        machineId: process.env.AIM4_INSTANCE_ID || null
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      send(res, 200, {
        ok: true,
        region: process.env.AIM4_REGION || null,
        machineId: process.env.AIM4_INSTANCE_ID || null
      });
      return;
    }

    // A saved GIF's share link (/g/<id> and /g/<id>.gif): public, ahead of the
    // SPA fallback that would otherwise answer it with the trainer.
    if (url.pathname.startsWith('/g/') && (await handleGifShare(req, res, url))) {
      return;
    }

    if (SERVE_STATIC && !url.pathname.startsWith('/api') && tryServeStatic(req, res, url)) {
      return;
    }

    send(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: err.message || 'Server error' });
  }
});

const mp = new MultiplayerServer();
const football = new FootballServer();
const wss = new WebSocketServer({ noServer: true });
const footballWss = new WebSocketServer({ noServer: true });
// The aim4 desktop app's line home: chats for its model come down it.
const eyeWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
wss.on('connection', (ws) => mp.addConnection(ws));
footballWss.on('connection', (ws) => football.addConnection(ws));

// Route WS upgrades by path: /ws → duels, /football → the easter-egg pitch,
// /eye/agent → a user's aim4 desktop app (device token required).
server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    /* fall through to destroy */
  }
  if (pathname === '/ws') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  } else if (pathname === '/football') {
    footballWss.handleUpgrade(req, socket, head, (ws) => footballWss.emit('connection', ws, req));
  } else if (pathname === '/eye/agent') {
    void eyeRelay.handleUpgrade(eyeWss, req, socket, head);
  } else {
    socket.destroy();
  }
});

// A hosted production server with no Supabase project verifies nobody: every
// request is anonymous, so the deploy is up but nobody can sign in, upload or
// reach admin. Refuse to come up instead, so the host keeps the previous
// container rather than swapping in one that cannot work. The service-role key
// only degrades things (free tier for everyone, no admin), so it is a warning.
if (!LOCAL && process.env.NODE_ENV === 'production') {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const anon = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !anon) {
    console.error('');
    console.error('ERROR: hosted mode needs SUPABASE_URL and SUPABASE_ANON_KEY.');
    console.error('Without them every request is anonymous. Set both, or AIM4_LOCAL=1 for a private box.');
    console.error('');
    process.exit(1);
  }
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.warn('[boot] SUPABASE_SERVICE_ROLE_KEY is not set: every account resolves to the free tier and admin is unavailable');
  }
}

if (SERVE_STATIC && !distExists()) {
  console.error('');
  console.error('ERROR: dist/ not found. Run "npm run build" first, or use npm run host');
  console.error('');
  process.exit(1);
}

// A demo upload is hundreds of megabytes and can legitimately spend many
// minutes on the wire. Node's default 5 minute requestTimeout would destroy
// the socket mid-transfer, which a browser reports as a generic network error
// rather than as a timeout. headersTimeout stays short: only the body is slow.
server.requestTimeout = Number(process.env.AIM4_REQUEST_TIMEOUT_MS || 30 * 60 * 1000);
server.headersTimeout = 65_000;

// Round names are the replay database's keys and they are case-sensitive.
checkCaseSensitivity();

// An upload interrupted by a restart leaves a temp file with nothing tracking
// it. Best-effort, and never a reason to fail startup.
sweepStaleUploads().catch(() => {});
// Practice demos nobody saved belong to a run that is over.
sweepPracticeTmp({ all: true }).catch(() => {});
// The parse queue is in memory, so a demo left mid-parse by a restart has
// nothing working on it. Its .dem is still on the volume, so requeue rather
// than making someone re-upload hundreds of megabytes. Not awaited: several
// interrupted parses must not hold the port closed.
resumeInterruptedParses().catch(() => {});
sweepBatchFiles().catch(() => {});
// Admins are a table, not an env list. AIM4_ADMIN_USER_IDS only bootstraps it,
// so a fresh project has someone who can reach the panel. Never awaited and
// never fatal: no admins configured is a normal state for a local run. Skipped
// locally, where the owner is the admin by definition and there is no table.
if (!LOCAL) {
  seedAdmins().catch(() => {});
  // Profiles that predate entitlements still have empty effective_capabilities;
  // RLS reads that column, so fill it once after boot.
  backfillEffectiveEntitlements().then((r) => {
    if (r?.updated) console.log(`[entitlements] backfilled effective_* for ${r.updated} profiles`);
  }).catch(() => {});
  // Keeps the GeoIP country database at AIM4_GEOIP_DB downloaded and fresh, so
  // sharing detection needs no host-side cron and survives redeploys. First
  // check is deferred past the boot scramble; no-op when the env var is unset.
  startGeoUpdater();
  // Converts or expires trials, lapses ended subscriptions, sends the 48 hour
  // warning, and tidies quota counters. Entitlement resolution is time-aware on
  // its own, so a sweep that has not run is a reporting gap, not an access one.
  startSweep();
  // Valve regional standings: bundled snapshot at boot, then a daily GitHub
  // scan copies a newer live/<year> table when one is published.
  startVrsSync();
  // Demo ingest starts Off on every API boot. Ledger/cursor keep progress so an
  // admin turning On resumes the walk. While On, the supervisor restarts a
  // crashed child with backoff; it does not auto-enable after a deploy.
  startIngestSupervisor();
  // Prefetch CloakBrowser into the state volume so Hard Restart / On does not
  // race a 214 MB extract (spawn ETXTBSY) while Chromium is still being written.
  //
  // DEFERRED, not at boot. Every deploy cold-starts the container with empty
  // listing and stats caches, so the first minute is already the most expensive
  // of the process's life; unpacking 214 MB of Chromium in the middle of it was
  // part of why a fresh deploy answered "API may be down". Ingest starts Off on
  // every boot, so nothing needs this binary for at least as long as it takes an
  // admin to reach the panel -- and Hard Restart / On still awaits its own
  // warm, exactly as before. The delay only moves the prefetch out of the
  // window where real requests are fighting for the box.
  setTimeout(() => warmCloakBrowserCache(loadIngestConfig()).catch(() => {}), 90 * 1000);
}
// GIFs saved before clips were kept as videos. After the boot's own rush, one at a time.
if (!process.env.AIM4_UPSTREAM) {
  setTimeout(async () => {
    const { SHARED_LIBRARY } = await import('./replays/auth.js');
    convertSavedGifs(SHARED_LIBRARY)
      .then(({ converted, failed }) => {
        if (converted || failed) console.log(`[gifs] saved GIFs to video: ${converted} converted, ${failed} failed`);
      })
      .catch((err) => console.warn(`[gifs] conversion stopped: ${err.message}`));
  }, 120 * 1000);
}
// Load the aggregate-store SNAPSHOT shortly after boot — a load, never a
// build (see the essay below before touching this). With the file present the
// first Database visitor after a deploy is warm instead of eating the one
// remaining 503-and-fallback window; without one, this does nothing and the
// first visitor kicks the background build exactly as before.
setTimeout(async () => {
  try {
    const { listDemos, userDir } = await import('./replays/demoStore.js');
    const { SHARED_LIBRARY } = await import('./replays/auth.js');
    const { warmHotStoreFromSnapshot } = await import('./replays/statsHotService.js');
    const records = (await listDemos(SHARED_LIBRARY)).filter(
      (r) => (r.status || 'ready') === 'ready'
    );
    await warmHotStoreFromSnapshot({ userDir }, SHARED_LIBRARY, records);
  } catch (err) {
    console.warn('[stats] boot snapshot load skipped:', err?.message || err);
  }
}, 5 * 1000);
// Wire the aim rescan to the shared library, then let it work through whatever
// the library still lacks (aim motion, kill reasons, APM, dominance). It runs
// one demo at a time beside traffic and only starts a minute after boot, out
// of the way of the boot scramble. It builds no aggregate store (see below).
setTimeout(async () => {
  try {
    const { listDemos, readRoundMeta, readRoundTicks, userDir } = await import(
      './replays/demoStore.js'
    );
    const { SHARED_LIBRARY } = await import('./replays/auth.js');
    const { getZones } = await import('./zonesStore.js');
    const { initAimScan, ensureAimScanLedger, autoStartAimScan } = await import(
      './replays/aimScan.js'
    );
    await initAimScan({
      io: { userDir, readRoundMeta, readRoundTicks, getZones },
      user: SHARED_LIBRARY,
      listRecords: () => listDemos(SHARED_LIBRARY)
    });
    // One small JSON file, so the first reader is answered from memory.
    await ensureAimScanLedger();
    const autoStart = setTimeout(() => {
      autoStartAimScan().catch((err) =>
        console.warn('[aim] library scan did not start:', err?.message || err)
      );
    }, 60 * 1000);
    autoStart.unref?.();
  } catch (err) {
    console.warn('[aim] rescan wiring skipped:', err?.message || err);
  }
}, 6 * 1000);
// NO boot-time warm of the aggregate store. There was one here; it made things
// worse, not better, and the way it failed is worth keeping written down.
//
// Building the store reads every stats index in the library. At ~4,900 demos
// that is hundreds of MB of JSON parsed against a 1 GB heap, so it does not
// finish in seconds — it grinds. getHotStore() dedupes concurrent builds by
// handing every caller the SAME in-flight promise, which is correct and is
// exactly what turned a slow build into a dead endpoint: the warm started at
// boot, and every /aggregate request after it waited on that one promise. The
// Database sat on "Loading database…" for as long as the build took, on every
// single deploy.
//
// The request path no longer waits on a build at all — it passes requireWarm,
// gets null while the store is cold, and answers 503 so the browser can take
// the paged path. That removes the hang but not the cost: the build is still
// CPU the box does not have to spare during the first minute of a deploy, and
// it would be competing with the paged fallback it just sent everyone to. So
// it stays visitor-triggered, starting after the boot scramble rather than in
// the middle of it. Warming is worth revisiting once the build itself is cheap
// (reading the columnar sidecars instead of whole indexes); until then it is a
// liability.

server.listen(PORT, HOST, async () => {
  // Insights: the engine runs where the data lives (not in the desktop app's
  // proxy server, which forwards /api/insights to aim4.io); the executor runs
  // wherever this PC has been linked with a wallet. AIM4_INSIGHTS=0 turns both off.
  if (process.env.AIM4_INSIGHTS !== '0') {
    if (!process.env.AIM4_UPSTREAM) {
      import('./insights/engine.js')
        .then((m) => m.startEngine())
        // Telegram pushes and commands, only where ~/.aim4/telegram.json exists.
        .then(() => import('./insights/telegram.js'))
        .then((t) => t.startTelegram())
        // Lower-tier football: suspicious money and a paper copy bot.
        .then(() => import('./insights/football.js'))
        .then((f) => f.startFootball())
        .catch((err) => console.warn(`[insights] engine did not start: ${err.message}`));
    }
    maybeStartExecutor();
  }
  if (LOCAL) {
    // No public IP lookup: this box is not published, and asking an outside
    // service where it is would be the one network call local mode exists to
    // avoid.
    console.log('');
    console.log(`  AIM4 local — http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    console.log(`  signed in as @${OWNER_NAME}, everything unlocked`);
    console.log('');
  } else if (SERVE_STATIC && process.env.NODE_ENV === 'production') {
    // The hosted container. The router/firewall banner below is for someone
    // sharing their own PC, and is wrong advice behind the host's proxy.
    console.log(`AIM4 hosted — site + API + /ws on ${HOST}:${PORT}`);
  } else if (SERVE_STATIC) {
    // Resolve the public IP first so the banner and /api/mp/status agree.
    const ip = await fetchPublicIp();
    if (ip) publicHost = `${ip}:${PORT}`;
    await printHostBanner(PORT, ip);
  } else {
    console.log(`AIM4 config API on http://${HOST}:${PORT}`);
    console.log(`AIM4 multiplayer (128 tick) on ws://${HOST}:${PORT}/ws`);
    console.log('(Run "npm run host" to serve the game for others.)');
  }
});
