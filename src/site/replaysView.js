// ---------------------------------------------------------------------------
// site/replaysView.js
// The Replays library: upload demos, watch them parse, filter the rounds they
// produced, and open a selection in the viewer.
//
// Filtering runs against round names, never round contents, so the result
// count updates over a full library as fast as a directory listing.
// ---------------------------------------------------------------------------

import { icon as dsIcon } from '../ui/icons.js';
import { mapCountHtml, mapEmptyClass, pagerNavHtml } from '../ui/controls.js';
import { selectionActive, selectionFromParams, selectionToParams } from '../replays/stats/zoneSelection.js';
import { rosterMapCounts } from '../replays/shared/rosterQuery.js';
import { fileForRound, readViewerLink, viewerHref } from '../replays/shared/viewerLink.js';
import {
  deleteDemo,
  deletePlaylist,
  fetchDemo,
  fetchDemos,
  fetchDemosByIds,
  fetchPlaylists,
  fetchRoundDominance,
  fetchRoundMeta,
  fetchStatus,
  fetchUploadBatch,
  findRounds,
  formatApiError,
  renameDemoTeams,
  reparseDemo,
  savePlaylist,
  setDemoTags,
  setDemoVisibility,
  uploadDemo,
  uploadImport,
  fetchRoster,
  fetchVrsRanks
} from '../replays/api.js';
import {
  ECONOMIES,
  MAPS,
  economyLabel,
  mapIcon,
  parseRoundId,
  winningSide
} from '../replays/shared/roundId.js';
import { collectRounds, compileQuery, splitStoredName } from '../replays/shared/roundFilter.js';
import { clusterTeams } from '../replays/shared/teamClusters.js';
import { formatMatchScore, orientMatchSides } from '../replays/shared/matchSides.js';
import {
  demoPassesRank,
  hasRankFilter,
  getVrsRankTable,
  placeRankMenu,
  rankFilterHtml,
  rankNameKey,
  rankOfName,
  syncRankSummary,
  UNRANKED_RANK
} from '../replays/shared/vrsRanks.js';
import { openingSituation, SITUATION_OPTIONS } from '../replays/shared/openingSituation.js';
import { findRoundDecided } from '../replays/coach/roundDecided.js';
import { hasRoundLibrary, roundTypeRows } from '../replays/analytics/roundLibrary.js';
import { PACKAGE_EXT } from '../replays/shared/replayPackage.js';
import { formatBytes } from '../replays/tickStore.js';
import { createStatsPanel, defaultMinRounds } from '../replays/stats/statsPanel.js';
import { createAnalyticsPanel } from '../replays/analytics/analyticsPanel.js';
import {
  invalidateScopedStatsCache,
  invalidateStatsCache,
  getStatsPayload
} from '../replays/statsCache.js';
import commentsIcon from '../icons/demos_comments.svg?raw';
import bookmarkIcon from '../icons/demos_bookmarks_added.svg?raw';
import { mbIcon, mbWrap } from '../icons/menubuttons.js';
import { cutsPickerHtml, cutsTeams } from '../replays/viewer/killCutsPicker.js';
import { spinnerHtml, watchSlowLoad } from '../lib/spinner.js';
import { yieldToPaint } from '../lib/frameBudget.js';
import { createRangeSlider } from '../lib/rangeSlider.js';
import { capabilityDef } from '../../shared/entitlements/catalogue.js';
import { CAP } from '../../shared/entitlements/keys.js';

const POLL_MS = 1500;

/**
 * What an account holds before it has told us anything. The catalogue is the
 * one place the number lives, so a change to the Free tier moves this with it.
 * It used to be a hard-coded 5, which is not the free cap and never was: a
 * signed-in user whose /status had not landed yet was shown "0 / 5" and a
 * limit nobody has.
 */
const FREE_DEMO_CAP = capabilityDef(CAP.DEMOS_UPLOAD_LIMIT).values.free;

function svgIcon(raw) {
  return raw.replace('<svg', '<svg class="rp-mark-svg" aria-hidden="true"');
}

export function initReplaysView({ auth = null, escapeHtml, pathForPage = null, onNavigate = null }) {
  const uploadInput = document.getElementById('rp-file');
  const dropEl = document.getElementById('rp-drop');
  const quotaEl = document.getElementById('rp-quota');
  const progressEl = document.getElementById('rp-upload-progress');
  const statusEl = document.getElementById('rp-status');
  const filtersEl = document.getElementById('rp-filters');
  const resultEl = document.getElementById('rp-result');
  const parserEl = document.getElementById('rp-parser');
  const libraryEl = document.getElementById('rp-library');
  const uploadPageEl = document.getElementById('rp-upload-page');
  const playlistsPageEl = document.getElementById('rp-playlists-page');
  const playlistsBody = document.getElementById('rp-pl-body');
  const playlistStatusEl = document.getElementById('rp-pl-status');
  const statsPageEl = document.getElementById('rp-stats-page');
  const statsBodyEl = document.getElementById('rp-stats-body');
  const analyticsPageEl = document.getElementById('rp-analytics-page');
  const analyticsBodyEl = document.getElementById('rp-analytics-body');

  const plPanelEl = document.getElementById('rp-pl-panel');
  const gifsPanelEl = document.getElementById('rp-gifs-panel');
  const storagePanelEl = document.getElementById('rp-storage-panel');
  let bookmarksStorage = null;

  const PAGE_PATHS = {
    library: '/demos',
    playlists: '/bookmarks',
    stats: '/database',
    analytics: '/patterns',
    upload: '/uploads'
  };

  function pagePath(page) {
    return pathForPage?.(page) || PAGE_PATHS[page] || '/demos';
  }

  /** Page size for the /demos library browser (not stats/charts/analytics). */
  const LIBRARY_PAGE = 50;
  /** How many stored demos the library page currently requests (grows via Load more). */
  let libraryLimit = LIBRARY_PAGE;
  /**
   * How many STORED records the loaded pages cover — the offset for the next
   * Load more. Distinct from demos.length: page one also carries the pending
   * parse overlay, which is not part of the server's record window.
   */
  let libraryOffset = 0;
  /** Total stored demos on the server (from the last library fetch). */
  let demoTotal = 0;
  let demoHasMore = false;
  /**
   * The last listing fetch was unpaginated because filters were on.
   * Filter-clear restores a first page; Load more is hidden while this is true.
   */
  let libraryFull = false;
  /** A listing has landed at least once (empty library still counts). */
  let libraryReady = false;
  let listingToken = 0;
  /**
   * A Load more page is in flight.
   *
   * Two jobs: it makes the button say so, and it tells runQuery to leave the
   * current rows on screen. Growing the page only ever adds demos to the
   * bottom, so blanking the list to a spinner for the round of it throws away
   * what the reader was looking at to show them the same thing plus fifty.
   */
  let loadingMoreDemos = false;

  let demos = [];
  /**
   * Demo records fetched for library-wide team/player filters when those demos
   * are not on the current library page (pagination).
   * @type {Map<string, object>}
   */
  let extraDemos = new Map();
  let rounds = [];
  /** @type {Set<string>} */
  let notedFiles = new Set();
  /** @type {Set<string>} rounds that appear in any playlist */
  let bookmarkedFiles = new Set();
  /** @type {Set<string>} selected round files */
  let selectedFiles = new Set();
  /** @type {Set<string>} collapsed demo ids */
  /** Demo ids the user has expanded; everything else stays closed. */
  let expandedDemos = new Set();
  let pollTimer = 0;
  let visible = false;
  let viewerModule = null;
  /** Round name already opened from the URL, so it opens once per link. */
  let openedRound = '';
  /** @type {'library' | 'upload' | 'playlists' | 'stats' | 'analytics'} */
  let subpage = 'library';
  /** Built on first use; payloads reused across visits. */
  let analyticsPanel = null;
  let statsPanel = null;
  /** @type {{demos?: string[], files?: string[], title?: string}} */
  let statsScope = {};
  /**
   * The library scope statsPanel currently holds, as a comparable key.
   *
   * Kept separately from statsScope because statsScope is written by callers
   * before navigation and rewritten again on arrival, so it never describes
   * what the panel actually has. This does.
   */
  let loadedStatsKey = '';
  /** Library key of an in-flight statsPanel.load, so a second open does not stack fetches. */
  let inflightStatsKey = '';
  const libraryKeyOf = (s) =>
    JSON.stringify([s?.demos || null, s?.files || null, String(s?.teamName || '')]);
  /** From /status: who the backend thinks is calling, and what they may do. */
  let account = {
    signedIn: false,
    id: '',
    username: '',
    admin: false,
    maxDemos: 5,
    verifies: true
  };
  /** Selected demo ids on My Uploads (bulk visibility / click-to-select). */
  const selectedMine = new Set();
  /** Serializes team-name saves per demo so two blurs cannot race. */
  const teamSaveTail = new Map();
  /** Serializes visibility saves per demo so click-throughs cannot race. */
  const visSaveTail = new Map();
  const MINE_PAGE_SIZE = 100;
  let minePage = 1;
  const uploadVisEl = document.getElementById('rp-upload-vis');
  const UPLOAD_VIS_KEY = 'aim4.uploadVisibility';
  /**
   * Full list of demos for My Uploads (not capped by the library’s 50-page fetch).
   * @type {object[]}
   */
  let mineDemos = [];
  let mineDemosLoaded = false;
  /**
   * Owned-demo count as counted by the server. The quota meter reads this
   * rather than `myDemos().length`, which is only correct once the full owned
   * list has landed and reported "50 / 50" against the library page before it.
   * @type {number|null}
   */
  let mineOwnedCount = null;
  const mineEl = document.getElementById('rp-mine');
  let teamSearch = '';
  let playerSearch = '';
  let roundOwnSearch = '';
  let roundOppSearch = '';
  let roundOwnMenuOpen = false;
  let roundOppMenuOpen = false;
  let mapMenuOpen = false;
  let rankQueryTimer = 0;
  /** @type {{ key: string, name: string, shortIds: string[] }[]} */
  let teamClusters = [];
  /** @type {Map<string, { key: string, name: string, shortIds: string[] }>} */
  let teamClustersByKey = new Map();
  let playlistLists = [];

  const filters = {
    maps: new Set(),
    teams: new Set(),
    players: new Set(),
    /** @type {''|'selected'|'opponent'} */
    wonByMode: '',
    /** Which side won the round, read from the round itself (not its name). */
    /** @type {''|'T'|'CT'} */
    winnerSide: '',
    /**
     * Dominance a round must fall between (0-100): how little win chance the
     * side gave up on the way. Whose: the picked team's side, else the Side
     * filter, else the side that won. 0 to 100 is off.
     */
    dominanceMin: 0,
    dominanceMax: 100,
    /** @type {number|null} */
    econA: null,
    /** @type {number|null} */
    econB: null,
    hasAwpA: false,
    hasAwpB: false,
    /** Advanced (meta) filters */
    /** @type {''|'T'|'CT'} */
    side: '',
    /** @type {Set<string>} */
    situations: new Set(),
    afterplant: false,
    /** @type {Set<string>} early|mid|late */
    decidedPhases: new Set(),
    /**
     * Round-library keys the selected side ran / faced (any match).
     * Requires one map with a library and a side.
     * @type {Set<string>}
     */
    roundOwn: new Set(),
    /** @type {Set<string>} */
    roundOpp: new Set(),
    /** Library visibility scope: public catalog vs own + team-unlisted. */
    /** @type {'public'|'mine'} */
    libraryScope: 'public',
    /** Demo tags, lowercased. A demo must carry every one that is picked. */
    /** @type {Set<string>} */
    tags: new Set(),
    rankOwn: '',
    rankOpp: ''
  };
  /** Why the last Dominance read failed, shown in place of the list; '' when it worked. */
  let dominanceError = '';
  /** Round file -> its dominance for both sides, as the server worked it out (null: none). */
  const dominanceByFile = new Map();
  /** Demo record -> its rounds by stem, for the filters a record answers on its own. */
  const recordRoundIndex = new WeakMap();

  /** @type {Map<string, object|null>} */
  const roundMetaCache = new Map();
  /** Round-library tags from the stats index, keyed by round file. */
  /** @type {Map<string, { t: string[], ct: string[] }>|null} */
  let roundTagByFile = null;
  let roundTagToken = 0;

  /**
   * The status line is shared between uploading and filtering, and an upload
   * refreshes the library as it goes. Without this the filter's "nothing to
   * report" would wipe the upload's progress on every poll.
   */
  let uploadOwnsStatus = false;

  function setStatus(msg, isError = false) {
    if (!statusEl) return;
    statusEl.textContent = msg || '';
    statusEl.classList.toggle('is-error', isError);
  }

  /** setStatus for the filter, which yields to an upload in progress. */
  function setQueryStatus(msg, isError = false) {
    if (uploadOwnsStatus) return;
    setStatus(msg, isError);
  }

  // ---- quota + parser -----------------------------------------------------

  /**
   * How many demos this account may hold. `/status` sends 0 for unlimited
   * (catalogue -1). `maxDemos || 5` used to treat that 0 as missing and cap
   * an unlimited plan at five.
   */
  function uploadDemoCap() {
    if (account.admin) return 0;
    const n = Number(account.maxDemos);
    return Number.isFinite(n) ? n : FREE_DEMO_CAP;
  }

  /**
   * How many more demos this account can take, or Infinity when it has no cap.
   *
   * Counted from the server's own owned count where we have it, because the
   * paged library list only knows about the page it fetched.
   */
  function uploadsLeft() {
    const cap = uploadDemoCap();
    if (cap <= 0) return Infinity;
    return Math.max(0, cap - (mineOwnedCount ?? myDemos().length));
  }

  /**
   * Was an upload refused because of the plan rather than because of the file?
   *
   * Every entitlement refusal on this backend is a 402 whose body carries
   * `error: 'upgrade_required'`, and the upload helper rejects with that field
   * as the message. Matching the string is what there is to work with until the
   * helper carries the rest of the body through.
   */
  function isCapRefusal(err) {
    return String(err?.message || '') === 'upgrade_required';
  }

  function isDuplicateRefusal(err) {
    return err?.status === 409 || err?.duplicate === true;
  }

  function renderQuota(usage) {
    if (!usage || !quotaEl) return;
    const demoCount = mineOwnedCount ?? myDemos().length;
    const demoCap = uploadDemoCap();
    const pctDemos = demoCap > 0 ? (demoCount / demoCap) * 100 : 0;
    // What the library could reach, as in Bookmarks' Storage tab: the disk can run out before maxBytes.
    const roomBytes = usage.bytes + usage.bytesLeft;
    const pctBytes = roomBytes ? (usage.bytes / roomBytes) * 100 : 0;
    const demosLine = demoCap
      ? `${demoCount} / ${demoCap} demos`
      : `${demoCount} demos`;
    quotaEl.innerHTML = `
      <div class="rp-quota-row">
        <span class="rp-quota-label">Demos</span>
        <span class="rp-quota-value">${escapeHtml(demosLine)}</span>
      </div>
      <div class="rp-meter"><span style="width:${Math.min(100, pctDemos)}%"></span></div>
      <div class="rp-quota-row">
        <span class="rp-quota-label">Storage</span>
        <span class="rp-quota-value">${formatBytes(usage.bytes)} / ${formatBytes(roomBytes)}</span>
      </div>
      <div class="rp-meter"><span style="width:${Math.min(100, pctBytes)}%"></span></div>`;
  }

  /**
   * Warn about anything this host cannot do, before it is attempted.
   *
   * Both of these are properties of the machine rather than of the site, so
   * they are worth saying up front. Finding out that .rar is unsupported only
   * after transferring a few gigabytes is the worst possible moment.
   */
  function renderCapabilities(status) {
    if (status?.account) account = { ...account, ...status.account };
    if (!parserEl) return;
    const notes = [];
    const parser = status?.parser;
    if (parser && !parser.available) {
      notes.push(
        `Server-side .dem parsing is offline (${parser.name}). ` +
          `Run tools\\parse-demo.bat on your PC (drag-and-drop GUI), then upload the ${PACKAGE_EXT} package.`
      );
    }
    parserEl.hidden = notes.length === 0;
    parserEl.textContent = notes.join(' ');
  }

  // ---- demo list helpers --------------------------------------------------

  const TEAM_COLOR_KEY = 'aim4.teamColors';

  /** @type {Record<string, { h: number, s: number, v: number }> | null} */
  let teamColorCache = null;

  function loadTeamColors() {
    if (teamColorCache) return teamColorCache;
    try {
      const raw = localStorage.getItem(TEAM_COLOR_KEY);
      teamColorCache = raw ? JSON.parse(raw) : {};
      if (!teamColorCache || typeof teamColorCache !== 'object') teamColorCache = {};
    } catch {
      teamColorCache = {};
    }
    return teamColorCache;
  }

  function saveTeamColors() {
    try {
      localStorage.setItem(TEAM_COLOR_KEY, JSON.stringify(loadTeamColors()));
    } catch {
      /* quota / private mode */
    }
  }

  /**
   * Stable id for a team's crest colors — preferred by display name so the
   * palette survives cluster-key reshuffles as the library grows.
   * @param {string} [teamId]
   * @param {string} [teamName]
   */
  function teamColorKey(teamId, teamName) {
    const id = String(teamId || '').trim().toLowerCase();
    let name = String(teamName || '').trim().toLowerCase();
    if (id) {
      for (const c of teamClusters) {
        if (c.shortIds.some((s) => String(s).toLowerCase() === id)) {
          name = c.name.trim().toLowerCase() || name;
          break;
        }
      }
    } else if (name) {
      for (const c of teamClusters) {
        if (c.name.trim().toLowerCase() === name) {
          name = c.name.trim().toLowerCase();
          break;
        }
      }
    }
    if (name) return `name:${name}`;
    if (id) return `id:${id}`;
    return 'unknown';
  }

  /** HSV → CSS hsl(); s/v are 0–100. */
  function hslCss(h, s, v) {
    return `hsl(${Math.round(h)} ${Math.round(s)}% ${Math.round(v)}%)`;
  }

  /**
   * Persistent random crest palette per team.
   * BG: H 0–360, S 25–90%, V 15–30%. Text: same H, S 30%, V 90%.
   */
  function teamCrestColors(key) {
    const store = loadTeamColors();
    let c = store[key];
    if (!c || !Number.isFinite(c.h)) {
      c = {
        h: Math.random() * 360,
        s: 25 + Math.random() * 65,
        v: 15 + Math.random() * 15
      };
      store[key] = c;
      saveTeamColors();
    }
    return {
      bg: hslCss(c.h, c.s, c.v),
      fg: hslCss(c.h, 30, 90)
    };
  }

  function initials(name) {
    const s = String(name || '?').trim();
    const parts = s.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return s.slice(0, 2).toUpperCase() || '?';
  }

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  /** "Oct 5th, 2026". */
  function formatWhen(ts) {
    if (!ts) return '-';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '-';
    const day = d.getDate();
    const teen = day % 100 >= 11 && day % 100 <= 13;
    const ord = teen ? 'th' : ['th', 'st', 'nd', 'rd'][day % 10] || 'th';
    return `${MONTHS[d.getMonth()]} ${day}${ord}, ${d.getFullYear()}`;
  }

  /**
   * @param {string} t1
   * @param {string} t2
   * @param {string} score
   * @param {{ id1?: string, id2?: string }} [ids]
   */
  function matchBlockHtml(t1, t2, score, ids = {}) {
    const resolveFilterKey = (teamId, teamName) => {
      const colorKey = teamColorKey(teamId, teamName);
      if (teamClustersByKey.has(colorKey)) return colorKey;
      const id = String(teamId || '').trim().toLowerCase();
      if (id) {
        const hit = teamClusters.find((c) =>
          c.shortIds.some((s) => String(s).toLowerCase() === id)
        );
        if (hit) return hit.key;
      }
      const name = String(teamName || '').trim().toLowerCase();
      if (name) {
        const hit = teamClusters.find((c) => c.name.trim().toLowerCase() === name);
        if (hit) return hit.key;
      }
      return colorKey;
    };
    const key1 = teamColorKey(ids.id1, t1);
    const key2 = teamColorKey(ids.id2, t2);
    const c1 = teamCrestColors(key1);
    const c2 = teamCrestColors(key2);
    const fk1 = resolveFilterKey(ids.id1, t1);
    const fk2 = resolveFilterKey(ids.id2, t2);
    // VRS rank in quiet gray beside the name; nothing for a team off the ladder.
    const rankHtml = (name) => {
      const rank = rankOfName(name, getVrsRankTable());
      return rank && rank < UNRANKED_RANK ? `<span class="rp-side-rank" title="VRS rank">#${rank}</span>` : '';
    };
    return `
      <div class="rp-row-match">
        <div class="rp-side home">
          <span class="rp-crest" style="background:${c1.bg};color:${c1.fg}">${escapeHtml(
            initials(t1)
          )}</span>
          <button type="button" class="rp-side-name" data-filter-team="${escapeHtml(
            fk1
          )}" title="Filter by ${escapeHtml(t1)}">${escapeHtml(t1)}</button>
          ${rankHtml(t1)}
        </div>
        <div class="rp-score">${escapeHtml(score)}</div>
        <div class="rp-side away">
          <span class="rp-crest" style="background:${c2.bg};color:${c2.fg}">${escapeHtml(
            initials(t2)
          )}</span>
          <button type="button" class="rp-side-name" data-filter-team="${escapeHtml(
            fk2
          )}" title="Filter by ${escapeHtml(t2)}">${escapeHtml(t2)}</button>
          ${rankHtml(t2)}
        </div>
      </div>`;
  }

  function deleteIconHtml() {
    return dsIcon('delete', { size: 18 });
  }

  function statsIconHtml() {
    return `<svg viewBox="0 -960 960 960" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M640-160v-280h120v280H640Zm-220 0v-640h120v640H420Zm-220 0v-440h120v440H200Z"/></svg>`;
  }

  /** The play control is a real link, so Ctrl/middle-click or "open in new tab" gives the match its own tab. */
  function demoHref(escapedId) {
    return viewerHref({ demoId: escapedId, whole: true }) || `/demos?demo=${escapedId}`;
  }

  /** A click on a play link that the browser (or the desktop app) should open in a new tab instead. */
  function opensNewTab(e) {
    return Boolean(e.target.closest('a[data-open]')) && (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey);
  }

  function playIconHtml() {
    return `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7L8 5z"/></svg>`;
  }

  function mapIconHtml(mapCode, mapName) {
    const src = mapIcon(mapCode);
    const label = mapName || MAPS[mapCode]?.name || mapCode || 'Map';
    if (!src) {
      return mapCode
        ? `<button type="button" class="rp-map-filter rp-map-fallback" data-filter-map="${escapeHtml(
            mapCode
          )}" title="Filter by ${escapeHtml(label)}">${escapeHtml(label)}</button>`
        : '';
    }
    return `<button type="button" class="rp-map-filter rp-map-pill" data-filter-map="${escapeHtml(
      mapCode
    )}" title="Filter by ${escapeHtml(label)}">
      <img class="rp-map-icon" src="${escapeHtml(src)}" alt="" width="22" height="22" loading="lazy" draggable="false" />
      <span class="rp-map-name">${escapeHtml(label)}</span>
    </button>`;
  }

  function rowMetaHtml(when, mapCode, mapName) {
    return `
      <div class="rp-row-meta">
        <span class="rp-row-when-block">
          <span class="rp-row-when">${escapeHtml(when)}</span>
        </span>
        ${mapIconHtml(mapCode, mapName)}
      </div>`;
  }

  /**
   * The two facts that ride on a demo row: who played best, and how much this
   * match has been looked at.
   *
   * Deliberately short. A card is for picking a match out of a list, and every
   * extra number on it makes that harder rather than easier.
   */
  function demoFactsHtml(d) {
    const parts = [];
    const top = d?.topPlayer;
    if (top?.name && Number.isFinite(top.rating)) {
      parts.push(
        `<span class="rp-demo-fact top" title="Best rating in this match">
          ${mbIcon('won', 14)}
          <span class="rp-demo-fact-name">${escapeHtml(top.name)}</span>
          <span class="rp-demo-fact-value">${top.rating.toFixed(2)}</span>
        </span>`
      );
    }
    const tags = Array.isArray(d?.tags) ? d.tags : [];
    for (const t of tags) {
      parts.push(`<span class="rp-demo-tag">${escapeHtml(t)}</span>`);
    }
    if (!parts.length) return '<div class="rp-demo-facts"></div>';
    return `<div class="rp-demo-facts">${parts.join('')}</div>`;
  }

  const VISIBILITY_OPTIONS = [
    { key: 'public', label: 'Public', icon: 'public', note: 'Anyone on the site can watch it.' },
    { key: 'unlisted', label: 'Unlisted', icon: 'eye-off', note: 'Your team, and anyone with the link.' },
    { key: 'private', label: 'Private', icon: 'private', note: 'Only you, link or not.' }
  ];

  function readUploadVisibility() {
    try {
      const v = localStorage.getItem(UPLOAD_VIS_KEY);
      if (VISIBILITY_OPTIONS.some((o) => o.key === v)) return v;
    } catch {
      /* private is the safe default */
    }
    return 'private';
  }

  let uploadVisibility = readUploadVisibility();

  function visSegHtml(current, { demoId = '', aria = 'Visibility', labels = false } = {}) {
    return `<div class="rp-seg rp-mine-vis-seg${labels ? '' : ' is-icons'}" role="group" aria-label="${escapeHtml(aria)}">
      ${VISIBILITY_OPTIONS.map((o) => {
        const on = current === o.key;
        const bind = demoId
          ? `data-set-visibility="${escapeHtml(demoId)}" data-vis="${o.key}"`
          : `data-upload-visibility="${o.key}"`;
        const tip = `${o.label}: ${o.note}`;
        return `<button type="button" class="rp-seg-btn vis-${o.key}${on ? ' active' : ''}" ${bind} title="${escapeHtml(
          tip
        )}" aria-label="${escapeHtml(o.label)}" aria-pressed="${on ? 'true' : 'false'}">${dsIcon(o.icon, { size: 18 })}${
          labels ? `<span>${escapeHtml(o.label)}</span>` : ''
        }</button>`;
      }).join('')}
    </div>`;
  }

  function renderUploadVis() {
    if (!uploadVisEl) return;
    uploadVisEl.innerHTML = visSegHtml(uploadVisibility, {
      aria: 'Visibility for new uploads',
      labels: true
    });
  }

  function mineRow(id) {
    return mineEl?.querySelector(`tr[data-id="${CSS.escape(id)}"]`) || null;
  }

  function forDemoLists(id, fn) {
    for (const arr of [demos, mineDemos]) {
      const i = arr.findIndex((d) => d.id === id);
      if (i >= 0) fn(arr[i]);
    }
    const extra = extraDemos.get(id);
    if (extra) fn(extra);
  }

  function applyVisibilityLocal(id, visibility) {
    forDemoLists(id, (d) => {
      d.visibility = visibility;
      d.owner = { ...(d.owner || {}), visibility };
    });
  }

  function applyTeamNamesLocal(id, team1, team2) {
    forDemoLists(id, (d) => {
      d.team1 = { ...(d.team1 || {}), name: team1 };
      d.team2 = { ...(d.team2 || {}), name: team2 };
    });
  }

  function paintMineRowVis(id, visibility) {
    const row = mineRow(id);
    if (!row) return;
    row.querySelectorAll('[data-vis]').forEach((btn) => {
      const on = btn.dataset.vis === visibility;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function paintMineTeamInputs(id, t1, t2) {
    const row = mineRow(id);
    if (!row) return;
    const a = row.querySelector('[data-set-team="1"]');
    const b = row.querySelector('[data-set-team="2"]');
    if (a && a !== document.activeElement) a.value = t1;
    if (b && b !== document.activeElement) b.value = t2;
  }

  /**
   * A save that named one demo may have named others with the same roster.
   * Paint those rows too, and say how far it reached.
   */
  function applyPropagatedTeamNames(res) {
    for (const o of res?.others || []) {
      const a = o.team1?.name;
      const b = o.team2?.name;
      if (!o.id || !a) continue;
      applyTeamNamesLocal(o.id, a, b || '');
      paintMineTeamInputs(o.id, a, b || '');
    }
    const extra = Number(res?.alsoRenamed) || 0;
    if (res?.capped) {
      setStatus('Too many demos shared that roster, so only this one was renamed.', true);
    } else if (extra) {
      setStatus(
        extra === 1
          ? '1 more demo with the same roster renamed.'
          : `${extra} more demos with the same roster renamed.`
      );
    }
  }

  function mineBulkHtml() {
    const selCount = selectedMine.size;
    if (!selCount) return '';
    return `<div class="rp-mine-bulk">
            <span class="rp-mine-bulk-count">${selCount} selected</span>
            <div class="rp-chips">
              ${VISIBILITY_OPTIONS.map(
                (o) =>
                  `<button type="button" class="rp-chip vis-${o.key}" data-bulk-visibility="${o.key}" title="${escapeHtml(
                    o.note
                  )}">${escapeHtml(o.label)}</button>`
              ).join('')}
            </div>
            <button type="button" class="btn btn-sm" data-mine-deselect>Deselect</button>
          </div>`;
  }

  function syncMineChrome() {
    if (!mineEl) return;
    const head = mineEl.querySelector('.rp-mine-head');
    if (!head) return;
    const html = mineBulkHtml();
    const bulk = mineEl.querySelector('.rp-mine-bulk');
    if (html) {
      if (bulk) bulk.outerHTML = html;
      else head.insertAdjacentHTML('afterend', html);
    } else {
      bulk?.remove();
    }
    const rows = [...mineEl.querySelectorAll('tr[data-id]')];
    for (const row of rows) {
      const id = row.dataset.id;
      const on = selectedMine.has(id);
      row.classList.toggle('is-selected', on);
      const cb = row.querySelector('[data-mine-check]');
      if (cb) cb.checked = on;
    }
    const all = mineEl.querySelector('[data-mine-select-all]');
    if (all) {
      const pageIds = rows.map((r) => r.dataset.id);
      const allOn = pageIds.length > 0 && pageIds.every((id) => selectedMine.has(id));
      all.checked = allOn;
      all.title = allOn ? 'Deselect page' : 'Select page';
      all.setAttribute('aria-label', allOn ? 'Deselect page' : 'Select page');
    }
  }

  /** Demos this account uploaded. Admins see the whole library here. */
  function myDemos() {
    if (!account.signedIn) return [];
    // Already filtered by the server, and re-filtering would empty the list
    // whenever this runs before /status has told us our own account id.
    if (mineDemosLoaded) return mineDemos;
    if (account.admin) return demos;
    return demos.filter((d) => (d.owner?.id || '') === account.id);
  }

  /**
   * Load every demo the uploads page needs.
   *
   * `mine=1` is resolved server-side, so this no longer depends on the library
   * page size, and no longer re-downloads the whole shared library to throw
   * most of it away.
   *
   * Coalesced: onShow fires this from setSubpage and again from refresh(), and
   * two full listings racing is both wasted work and a way for the older
   * response to overwrite the newer one.
   */
  let mineInFlight = null;
  async function refreshMineDemos() {
    if (!auth?.isLoggedIn && !account.signedIn) {
      mineDemos = [];
      mineDemosLoaded = false;
      return;
    }
    if (mineInFlight) return mineInFlight;
    mineInFlight = (async () => {
      try {
        const list = await fetchDemos({ mine: true });
        mineDemos = list.demos || [];
        if (Number.isFinite(list.owned)) mineOwnedCount = Number(list.owned);
        mineDemosLoaded = true;
      } catch {
        // Keep whatever we had; fall back to the paged library list in myDemos().
        mineDemosLoaded = mineDemos.length > 0;
      } finally {
        mineInFlight = null;
      }
    })();
    return mineInFlight;
  }

  /**
   * The parse's version, as plain numbers: our adapter revision, then the
   * parser package it ran on.
   *
   * Round files are only as current as the parse that produced them. When the
   * adapter is fixed, everything already on disk keeps the old answer until it
   * is parsed again, and without this stamp there is nothing on the page that
   * says so.
   */
  function parserStampTitle(d) {
    const rev = Number(d?.parser?.revision);
    const ver = String(d?.parser?.version || '').trim();
    const parts = [];
    if (Number.isFinite(rev) && rev > 0) parts.push(String(rev));
    if (ver && ver !== 'unknown') parts.push(ver);
    return parts.length ? `Parser ${parts.join(' · ')}` : '';
  }

  function mineCrestHtml(id, name) {
    const c = teamCrestColors(teamColorKey(id, name));
    return `<span class="rp-crest" style="background:${c.bg};color:${c.fg}">${escapeHtml(initials(name))}</span>`;
  }

  function mineMapHtml(code, name) {
    const src = mapIcon(code);
    if (!name && !src) return '';
    return `<span class="rp-map-pill rp-mine-map-pill">${
      src ? `<img class="rp-map-icon" src="${escapeHtml(src)}" alt="" width="22" height="22" loading="lazy" draggable="false" />` : ''
    }<span class="rp-map-name">${escapeHtml(name || code)}</span></span>`;
  }

  function renderMine() {
    if (!mineEl) return;
    if (!account.signedIn) {
      // Being signed in here but not there is a server configuration problem,
      // not something the user can fix by signing in again.
      const sessionButNoServer = Boolean(auth?.isLoggedIn);
      mineEl.innerHTML = sessionButNoServer
        ? `<p class="view-empty">${escapeHtml(
            account.verifies === false
              ? 'The replay backend cannot verify sign-ins yet. Set SUPABASE_URL and SUPABASE_ANON_KEY on the server, then reload.'
              : 'Your session did not reach the replay backend. Reload the page, and sign in again if that does not help.'
          )}</p>`
        : '<p class="view-empty">Sign in to upload demos and manage your own uploads.</p>';
      return;
    }
    const mine = myDemos();
    const mineIds = new Set(mine.map((d) => d.id));
    for (const id of [...selectedMine]) {
      if (!mineIds.has(id)) selectedMine.delete(id);
    }

    const sorted = mine
      .slice()
      .sort((a, b) => (b.uploadedAt || b.parsedAt || 0) - (a.uploadedAt || a.parsedAt || 0));
    const total = sorted.length;
    const pages = Math.max(1, Math.ceil(total / MINE_PAGE_SIZE) || 1);
    if (minePage > pages) minePage = pages;
    if (minePage < 1) minePage = 1;
    const usePages = total > MINE_PAGE_SIZE;
    const pageItems = usePages
      ? sorted.slice((minePage - 1) * MINE_PAGE_SIZE, minePage * MINE_PAGE_SIZE)
      : sorted;
    const allSelected =
      pageItems.length > 0 && pageItems.every((d) => selectedMine.has(d.id));

    const rows = pageItems
      .map((d) => {
        const id = escapeHtml(d.id);
        const mapName = d.mapName || (d.map ? MAPS[d.map]?.name : '') || '';
        const visibility = demoVisibility(d);
        const checked = selectedMine.has(d.id);
        const sides = demoMatchSides(d);
        const stamp = parserStampTitle(d);
        return `
        <tr data-id="${id}" class="${checked ? 'is-selected' : ''}" tabindex="0">
          <td class="rp-mine-check">
            <input type="checkbox" data-mine-check="${id}" ${checked ? 'checked' : ''} aria-label="Select demo" />
          </td>
          <td class="rp-mine-when"${stamp ? ` title="${escapeHtml(stamp)}"` : ''}>
            ${escapeHtml(formatWhen(d.uploadedAt || d.parsedAt))}
          </td>
          <td class="rp-mine-map">${mineMapHtml(d.map, mapName)}</td>
          <td class="rp-mine-match">
            <div class="rp-mine-teams">
              ${mineCrestHtml(sides.id1, d.team1?.name || sides.t1)}
              <input class="site-input rp-mine-team-input" data-set-team="1" data-demo="${id}"
                maxlength="48" value="${escapeHtml(d.team1?.name || '')}" aria-label="Team 1" />
              <span class="rp-mine-vs">vs</span>
              ${mineCrestHtml(sides.id2, d.team2?.name || sides.t2)}
              <input class="site-input rp-mine-team-input" data-set-team="2" data-demo="${id}"
                maxlength="48" value="${escapeHtml(d.team2?.name || '')}" aria-label="Team 2" />
            </div>
          </td>
          <td class="rp-mine-tags">
            <label class="rp-mine-tag-field">${dsIcon('category', { size: 16 })}<input class="site-input rp-mine-tag-input" data-set-tags="${id}"
              value="${escapeHtml((d.tags || []).join(', '))}"
              placeholder="Tags" title="Comma separated. Your own labels." /></label>
          </td>
          <td class="rp-mine-vis">${visSegHtml(visibility, { demoId: d.id })}</td>
          <td class="rp-mine-actions">
            <button type="button" class="rp-btn-icon danger" data-delete="${id}" title="Delete">${deleteIconHtml()}</button>
          </td>
        </tr>`;
      })
      .join('');

    const bulk = mineBulkHtml();

    const from = total ? (minePage - 1) * MINE_PAGE_SIZE + 1 : 0;
    const to = Math.min(minePage * MINE_PAGE_SIZE, total);
    const pager = usePages
      ? `<div class="rp-mine-pager">
          <span class="rp-mine-pager-meta">${from}–${to} of ${total}</span>
          ${pagerNavHtml({ page: minePage, pages, attr: 'data-mine-page' })}
        </div>`
      : '';

    mineEl.innerHTML = `
      <div class="rp-mine-head">
        <h3 class="rp-mine-title">My uploads</h3>
      </div>
      ${bulk}
      ${
        rows
          ? `<table class="rp-mine-table">
              <thead><tr>
                <th class="rp-mine-check">
                  <input type="checkbox" data-mine-select-all ${allSelected ? 'checked' : ''} title="${
                    allSelected ? 'Deselect page' : 'Select page'
                  }" aria-label="${allSelected ? 'Deselect page' : 'Select page'}" />
                </th>
                <th>Uploaded</th><th>Map</th><th>Match</th><th>Tags</th><th>Visibility</th><th></th>
              </tr></thead>
              <tbody>${rows}</tbody>
            </table>${pager}`
          : '<p class="view-empty">You have not uploaded anything yet.</p>'
      }`;
  }

  function lookupMineDemo(id) {
    return mineDemos.find((d) => d.id === id) || demos.find((d) => d.id === id) || extraDemos.get(id) || null;
  }

  function queueMineVisibility(id, visibility) {
    const prev = visSaveTail.get(id) || Promise.resolve();
    const next = prev.then(
      () => setOneMineVisibility(id, visibility),
      () => setOneMineVisibility(id, visibility)
    );
    visSaveTail.set(id, next);
    return next;
  }

  async function setOneMineVisibility(id, visibility) {
    const current = demoVisibility(lookupMineDemo(id));
    if (current === visibility) return;
    applyVisibilityLocal(id, visibility);
    paintMineRowVis(id, visibility);
    try {
      const res = await setDemoVisibility(id, visibility);
      const vis = res?.demo?.owner?.visibility || res?.demo?.visibility || visibility;
      applyVisibilityLocal(id, vis);
      paintMineRowVis(id, vis);
    } catch (err) {
      applyVisibilityLocal(id, current);
      paintMineRowVis(id, current);
      throw err;
    }
  }

  async function applyMineVisibility(ids, visibility) {
    const list = [...new Set(ids)].filter(
      (id) => id && demoVisibility(lookupMineDemo(id)) !== visibility
    );
    if (!list.length) return;
    const results = await Promise.allSettled(list.map((id) => queueMineVisibility(id, visibility)));
    let ok = 0;
    let lastErr = '';
    for (const result of results) {
      if (result.status === 'fulfilled') ok++;
      else lastErr = result.reason?.message || 'Failed to update visibility.';
    }
    if (ok) {
      setStatus(
        ok === 1
          ? `Visibility set to ${visibility}.`
          : `Set ${ok} demos to ${visibility}.${lastErr ? ` (${list.length - ok} failed)` : ''}`
      );
    } else if (lastErr) {
      setStatus(lastErr, true);
    }
  }

  /**
   * Who may rename or delete a demo. The server enforces uploader-or-admin;
   * this is the narrower UI rule.
   *
   * @param {object} d
   * @param {boolean} [own]  true on the My Uploads page, where the uploader's
   *   own rows carry the controls. The library list keeps them for site admins
   *   only, so a shared library does not sprout a delete button on every row.
   */
  function canManageDemo(d, own = false) {
    if (account.admin) return true;
    if (!own) return false;
    return Boolean(account.id) && (d?.owner?.id || '') === account.id;
  }

  function demoActionsHtml(d) {
    const status = d.status || 'ready';
    const id = escapeHtml(d.id);
    const mine = canManageDemo(d);
    return `
      <div class="rp-row-actions">
        ${status === 'error' ? `<button type="button" class="btn btn-sm" data-retry="${id}">Retry</button>` : ''}
        ${
          status === 'ready' && mine
            ? `<button type="button" class="rp-btn-icon" data-rename="${id}" title="Rename teams">Aa</button>`
            : ''
        }
        ${
          mine
            ? `<button type="button" class="rp-btn-icon danger" data-delete="${id}" title="Delete">
          ${deleteIconHtml()}
        </button>`
            : ''
        }
        ${
          status === 'ready'
            ? `<a class="rp-btn-play" data-open="${id}" href="${demoHref(id)}" title="Replay">${playIconHtml()}</a>`
            : ''
        }
      </div>`;
  }

  function demoRow(d) {
    const status = d.status || 'ready';
    const { t1, t2, id1, id2, score } = demoMatchSides(d);
    const mapName = d.mapName || (d.map ? MAPS[d.map]?.name : '') || '';

    let state = '';
    if (status === 'parsing') {
      const p = d.progress || {};
      state =
        p.stage === 'round' && p.total
          ? `Parsing round ${p.round} of ${p.total}`
          : p.stage === 'store'
            ? 'Writing rounds'
            : 'Parsing';
    } else if (status === 'error') {
      state = d.error || 'Parsing failed';
    }

    const pct =
      status === 'parsing' && d.progress?.total
        ? Math.round((d.progress.round / d.progress.total) * 100)
        : 0;

    return `
      <div class="rp-row ${status}" data-id="${escapeHtml(d.id)}">
        ${rowMetaHtml(formatWhen(d.uploadedAt || d.parsedAt), d.map, mapName)}
        ${matchBlockHtml(t1, t2, score, {
          id1,
          id2
        })}
        ${demoActionsHtml(d)}
        ${
          state
            ? `<div class="rp-row-state">${escapeHtml(state)}${
                status === 'parsing' ? `<span class="rp-progress"><span style="width:${pct}%"></span></span>` : ''
              }</div>`
            : ''
        }
      </div>`;
  }

  function renderDemos() {
    // Demos live in the results column (expandable groups + parsing rows).
    renderResults();
  }

  /**
   * Open one whole match in the timeline: the library's play button, and the
   * whole-match link (`/demos?d=`, or the old `?demo=`) every per-match table
   * row carries on its date.
   *
   * Its own function because the two entry points must not drift. Whether the
   * viewer gets the WHOLE match matters beyond the round list: statsDemoId is
   * what turns the live scoreboard and the coach on, and a link that opened the
   * same rounds without it would look identical and quietly lack both.
   */
  async function openDemoById(id, { announce = false, round = 0, moment = null, cuts = null } = {}) {
    const demo = await findDemo(id);
    if (!demo) {
      // A click in the library can only miss on a demo that just went away; a
      // link can arrive for anything, so that case gets told.
      if (announce) setStatus('That match is not in this library.', true);
      return false;
    }
    const list = (demo.rounds || []).map((r) => ({
      ...r,
      map: demo.map,
      tickRate: r.tickRate || demo.tickRate
    }));
    // A d= link names the round to start on, and maybe a moment in it.
    const startFile = fileForRound(list, round);
    // statsDemoId marks a full unspliced match: live scoreboard + coach.
    // Round picks / playlists omit it so those tools stay unavailable.
    launchViewer(
      list,
      'timeline',
      `${demo.team1?.name || 'Team 1'} vs ${demo.team2?.name || 'Team 2'}`,
      { statsDemoId: demo.id, startAt: startFile ? { ...(moment || {}), file: startFile } : null, cuts }
    );
    return true;
  }

  /** A demo record by id: the loaded library first, then the server. Null when it cannot be read. */
  async function findDemo(id) {
    const key = String(id || '').trim();
    if (!key) return null;
    const loaded = demos.find((d) => d.id === key);
    if (loaded) return loaded;
    try {
      return (await fetchDemo(key))?.demo || null;
    } catch {
      return null;
    }
  }

  // ---- skull: one player's kills or deaths --------------------------------

  /**
   * The skull's pop-up on a match row: kills or deaths, then a player. Picking
   * one opens the match on that player's kills (or deaths) only.
   * `{ el, btn, demoId, demo, kind }` while open.
   */
  let cutsPop = null;

  function closeCutsPop() {
    if (!cutsPop) return;
    cutsPop.el.remove();
    cutsPop.btn.classList.remove('active');
    cutsPop.btn.setAttribute('aria-expanded', 'false');
    cutsPop = null;
    document.removeEventListener('pointerdown', onCutsPopOutside, true);
    document.removeEventListener('keydown', onCutsPopKey, true);
    window.removeEventListener('resize', closeCutsPop);
    window.removeEventListener('scroll', onCutsPopScroll, true);
  }

  function onCutsPopOutside(e) {
    if (!cutsPop || cutsPop.el.contains(e.target) || cutsPop.btn.contains(e.target)) return;
    closeCutsPop();
  }

  function onCutsPopKey(e) {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    closeCutsPop();
  }

  /** It is pinned to the button, so a scroll of the list would leave it behind. */
  function onCutsPopScroll(e) {
    if (cutsPop && !cutsPop.el.contains(e.target)) closeCutsPop();
  }

  /** Under the button, right edges lined up; above it when there is no room below. */
  function placeCutsPop() {
    if (!cutsPop) return;
    const { el, btn } = cutsPop;
    const r = btn.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }

  function renderCutsPop() {
    if (!cutsPop) return;
    const { el, demo, kind } = cutsPop;
    const teams = cutsTeams(demo?.players || [], demo?.team1?.name, demo?.team2?.name);
    el.innerHTML = !demo
      ? spinnerHtml('Loading players', { size: 'sm' })
      : teams.length
        ? cutsPickerHtml({ teams, kind, escapeHtml })
        : '<p class="kc-pop-msg">No players in this match</p>';
    placeCutsPop();
  }

  function onCutsPopClick(e) {
    if (!cutsPop) return;
    const kindBtn = e.target.closest('[data-kc-kind]');
    if (kindBtn) {
      cutsPop.kind = kindBtn.dataset.kcKind === 'deaths' ? 'deaths' : 'kills';
      renderCutsPop();
      return;
    }
    const playerBtn = e.target.closest('[data-kc-player]');
    const p = playerBtn && (cutsPop.demo?.players || []).find((x) => x.id === playerBtn.dataset.kcPlayer);
    if (!p) return;
    const { demoId, kind } = cutsPop;
    closeCutsPop();
    void openDemoById(demoId, {
      cuts: { who: { id: p.id, steamId: p.steamId || '', name: p.name || '' }, kind }
    });
  }

  async function toggleCutsPop(btn) {
    const id = btn.dataset.demoCuts;
    const same = cutsPop?.demoId === id;
    closeCutsPop();
    if (same || !id) return;
    const el = document.createElement('div');
    el.className = 'ds-pop kc-pop';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', "One player's kills or deaths");
    el.addEventListener('click', onCutsPopClick);
    cutsPop = { el, btn, demoId: id, demo: null, kind: 'kills' };
    btn.classList.add('active');
    btn.setAttribute('aria-expanded', 'true');
    document.body.appendChild(el);
    renderCutsPop();
    document.addEventListener('pointerdown', onCutsPopOutside, true);
    document.addEventListener('keydown', onCutsPopKey, true);
    window.addEventListener('resize', closeCutsPop);
    window.addEventListener('scroll', onCutsPopScroll, true);
    // A listing row may come without its roster: the full record has it.
    let demo = await findDemo(id);
    if (!demo?.players?.length) {
      try {
        demo = (await fetchDemo(id))?.demo || demo;
      } catch {
        /* the pop-up says there is no one to pick */
      }
    }
    if (cutsPop?.el !== el) return;
    cutsPop.demo = demo || { players: [] };
    renderCutsPop();
  }

  async function handleDemoAction(target) {
    const open = target.closest('[data-open]');
    const del = target.closest('[data-delete]');
    const retry = target.closest('[data-retry]');
    const rename = target.closest('[data-rename]');
    const demoStats = target.closest('[data-demo-stats]');
    const demoCuts = target.closest('[data-demo-cuts]');

    if (demoCuts) {
      await toggleCutsPop(demoCuts);
      return true;
    }
    if (open) {
      await openDemoById(open.dataset.open);
      return true;
    }
    if (demoStats) {
      const id = demoStats.dataset.demoStats;
      let demo = demos.find((d) => d.id === id);
      if (!demo) {
        try {
          demo = (await fetchDemo(id))?.demo || null;
        } catch {
          demo = null;
        }
      }
      if (demo) {
        showStats({
          demos: [demo.id],
          title: `${demo.team1?.name || 'Team 1'} vs ${demo.team2?.name || 'Team 2'}`
        });
      }
      return true;
    }
    if (rename) {
      const id = rename.dataset.rename;
      let demo = demos.find((d) => d.id === id);
      if (!demo) {
        try {
          demo = (await fetchDemo(id))?.demo || null;
        } catch {
          demo = null;
        }
      }
      if (demo) await promptTeamNames(demo);
      return true;
    }
    if (retry) {
      await reparseDemo(retry.dataset.retry).catch((err) => setStatus(err.message, true));
      refresh();
      return true;
    }
    if (del) {
      const id = del.dataset.delete;
      const demo = demoById(id);
      const label =
        demo?.team1 && demo?.team2
          ? `${demo.team1.name} vs ${demo.team2.name}`
          : demo?.filename || 'this replay';
      if (!window.confirm(`Delete ${label} and every round parsed from it?`)) return true;
      try {
        const res = await deleteDemo(id);
        extraDemos.delete(id);
        mineDemos = mineDemos.filter((d) => d.id !== id);
        demos = demos.filter((d) => d.id !== id);
        renderQuota(res.usage);
        setStatus('Replay deleted.');
      } catch (err) {
        setStatus(err.message, true);
      }
      refresh();
      return true;
    }
    return false;
  }

  // ---- team naming --------------------------------------------------------

  function promptTeamNames(demo) {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'rp-name-dialog';
      overlay.innerHTML = `
        <div class="rp-name-card" role="dialog" aria-label="Name teams">
          <h3>Name the teams</h3>
          <div class="rp-name-fields">
            <label>Team 1
              <input type="text" id="rp-name-t1" maxlength="48" value="${escapeHtml(demo.team1?.name || '')}" />
            </label>
            <label>Team 2
              <input type="text" id="rp-name-t2" maxlength="48" value="${escapeHtml(demo.team2?.name || '')}" />
            </label>
          </div>
          <div class="rp-name-actions">
            <button type="button" class="btn btn-sm" data-skip>Cancel</button>
            <button type="button" class="btn btn-sm primary" data-save>Save</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);
      const t1 = overlay.querySelector('#rp-name-t1');
      const t2 = overlay.querySelector('#rp-name-t2');
      t1.focus();
      t1.select();

      const close = () => {
        overlay.remove();
        resolve();
      };

      overlay.querySelector('[data-skip]').addEventListener('click', close);
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) close();
      });
      overlay.querySelector('[data-save]').addEventListener('click', async () => {
        const n1 = String(t1.value || '').trim().slice(0, 48) || demo.team1?.name || 'Team 1';
        const n2 = String(t2.value || '').trim().slice(0, 48) || demo.team2?.name || 'Team 2';
        const prev1 = demo.team1?.name || '';
        const prev2 = demo.team2?.name || '';
        applyTeamNamesLocal(demo.id, n1, n2);
        paintMineTeamInputs(demo.id, n1, n2);
        close();
        try {
          const res = await renameDemoTeams(demo.id, n1, n2);
          const next = res?.demo;
          if (next?.team1) {
            applyTeamNamesLocal(demo.id, next.team1.name, next.team2?.name || n2);
            paintMineTeamInputs(demo.id, next.team1.name, next.team2?.name || n2);
          }
          applyPropagatedTeamNames(res);
          if (res?.usage) renderQuota(res.usage);
          invalidateStatsCache();
          if (subpage === 'library' || !subpage) {
            renderDemos();
            renderResults();
          }
        } catch (err) {
          applyTeamNamesLocal(demo.id, prev1, prev2);
          paintMineTeamInputs(demo.id, prev1, prev2);
          setStatus(err.message, true);
        }
      });
    });
  }

  // ---- upload -------------------------------------------------------------

  /**
   * What the server will accept. Archives may hold several demos each; .gz and
   * .zst are single-stream compressors and can only ever carry one.
   */
  const UPLOAD_RE = /\.(dem|zip|rar|tar|tar\.gz|tgz|tar\.zst|tzst|gz|zst)$/i;

  /** Overwritten from /api/replays/status; this is only the pre-first-load guess. */
  let maxUploadBytes = 5 * 1024 ** 3;

  function pickUploadFiles(fileList) {
    const files = [...(fileList || [])];
    const ok = [];
    const skipped = [];
    const tooBig = [];
    for (const file of files) {
      const name = file.name || '';
      const lower = name.toLowerCase();
      if (!lower.endsWith(PACKAGE_EXT) && !UPLOAD_RE.test(name)) {
        skipped.push(name || 'unnamed');
      } else if (file.size > maxUploadBytes) {
        // Caught here so a rejection does not cost the user the whole transfer
        // first. The server enforces the same limit regardless.
        tooBig.push(name || 'unnamed');
      } else {
        ok.push(file);
      }
    }
    return { ok, skipped, tooBig };
  }

  // ---- upload progress ----------------------------------------------------

  /**
   * The four phases the backend moves each demo through. An archive can hold
   * several, so these are counts, not steps.
   */
  const PHASE_LABELS = [
    ['unpacked', 'Unpacked'],
    ['parsed', 'Parsed'],
    ['analyzed', 'Analyzed']
  ];

  function clearProgress() {
    if (!progressEl) return;
    progressEl.hidden = true;
    progressEl.innerHTML = '';
  }

  /**
   * @param {number} uploadPct  0-100 for the transfer itself
   * @param {object|null} batch  server-side batch status, once there is one
   */
  function renderProgress(uploadPct, batch) {
    if (!progressEl) return;
    const files = batch?.totals?.files || 0;
    // Before unpacking finishes there is no file count, so the transfer is the
    // only honest thing to show. Weight it as a quarter of the whole job.
    const done = files
      ? batch.totals.unpacked + batch.totals.parsed + batch.totals.analyzed
      : 0;
    const backendPct = files ? (done / (files * 3)) * 100 : 0;
    const pct = files ? 25 + backendPct * 0.75 : Math.min(25, uploadPct * 0.25);

    const counts = files
      ? PHASE_LABELS.map(
          ([key, label]) =>
            `<span class="rp-phase${batch.totals[key] === files ? ' is-done' : ''}">
               ${label} ${batch.totals[key]}/${files}
             </span>`
        ).join('')
      : `<span class="rp-phase">Uploaded ${uploadPct}%</span>`;

    const failed = batch?.totals?.failed
      ? `<span class="rp-phase is-error">Failed ${batch.totals.failed}</span>`
      : '';

    progressEl.hidden = false;
    progressEl.innerHTML = `
      <div class="rp-meter"><span style="width:${Math.min(100, Math.max(0, pct))}%"></span></div>
      <div class="rp-phases">${counts}${failed}</div>`;
  }

  /**
   * Follow one upload until the server is finished with it.
   *
   * The batch is polled rather than pushed: a parse takes minutes and waits
   * its turn in the backend's queue, which is far too long to hold a
   * connection open for on a host that will time it out.
   *
   * Several of these run at once during a multi-file drop, because a file
   * starts unpacking and parsing the moment it lands and the rest of the drop
   * is still going up behind it. Only one of them may write the status line and
   * the meter, or the two things the user is waiting on would overwrite each
   * other: while bytes are still moving the transfer owns both, and after that
   * the batch pass two is currently waiting on does. Everything else still
   * polls, which is what keeps the parsing rows in the library moving.
   */
  async function followBatch(batchId, label) {
    for (;;) {
      let batch;
      try {
        ({ batch } = await fetchUploadBatch(batchId));
      } catch (err) {
        // The batch is dropped some time after it settles, so a 404 here means
        // it finished rather than that anything went wrong.
        if (err.status === 404) return null;
        throw err;
      }
      const loud = !transferring && (statusOwner === '*' || statusOwner === batchId);
      if (loud) {
        renderProgress(100, batch);

        const t = batch.totals;
        if (batch.stage === 'unpacking') setStatus(`${label}Unpacking…`);
        else if (batch.stage === 'error' && !t.files) setStatus(batch.error, true);
        else {
          const current = batch.files.find((f) => !f.failed && f.phase === 'unpacked');
          const where = current?.total
            ? ` (${current.name}, round ${current.round}/${current.total})`
            : current
              ? ` (${current.name})`
              : '';
          setStatus(
            `${label}Parsed ${t.parsed}/${t.files}, analyzed ${t.analyzed}/${t.files}${where}`
          );
        }
      }

      if (batch.stage === 'done' || batch.stage === 'error') return batch;
      await refresh();
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  // ---- surviving a page leave ---------------------------------------------
  // Once the bytes have landed the server is on its own: unpacking, parsing and
  // indexing all run detached from the request that started them, and the batch
  // is snapshotted to the volume as it goes. So the only thing a reload used to
  // cost was the WATCHING — and, worse, a multi-file drop would abandon the
  // files it had not sent yet, because it waited for each parse before
  // uploading the next. Both are fixed here: every file is uploaded up front,
  // and the batch ids are remembered so a returning tab picks them back up.

  const PENDING_KEY = 'aim4.replays.pendingUploads';
  /** True while bytes are actually moving — the one thing a reload really kills. */
  let transferring = false;
  /**
   * Which follower owns the status line and the meter when several run at once:
   * a batch id names one, '*' means whoever asks (a resumed upload follows on
   * its own), and '' means nobody. A drop that failed partway leaves '': the
   * files that did land are still being followed, and their progress must not
   * paint over the error that stopped the rest.
   */
  let statusOwner = '*';
  /** True while resumePendingUploads is already following what it found. */
  let resuming = false;

  function readPending() {
    try {
      const raw = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter((b) => b && typeof b.id === 'string') : [];
    } catch {
      return [];
    }
  }

  function writePending(list) {
    try {
      if (list.length) localStorage.setItem(PENDING_KEY, JSON.stringify(list));
      else localStorage.removeItem(PENDING_KEY);
    } catch {
      /* private mode / full quota: following still works for this tab */
    }
  }

  function rememberBatch(id, name) {
    const list = readPending().filter((b) => b.id !== id);
    list.push({ id, name, at: Date.now() });
    writePending(list);
  }

  function forgetBatch(id) {
    writePending(readPending().filter((b) => b.id !== id));
  }

  /**
   * Re-attach to uploads that were still running when the page went away.
   *
   * A batch the server no longer knows about is dropped quietly rather than
   * reported: it finished, and the library listing is where its result lives.
   */
  async function resumePendingUploads() {
    // onShow fires on every navigation back into the view; one follower is
    // enough, and a running upload pump is already following its own batches.
    if (resuming || runActive) return;
    const pending = readPending();
    if (!pending.length) return;
    // Older than the server's snapshot window is not worth asking about.
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const live = pending.filter((b) => (b.at || 0) > cutoff);
    if (live.length !== pending.length) writePending(live);
    if (!live.length) return;

    // Set only once there is something to follow, and released in the finally
    // below: an early return that left this true would disable resume for the
    // rest of the session.
    resuming = true;
    uploadOwnsStatus = true;
    // Followed one at a time here, and nothing else is running: whoever is
    // being followed may speak.
    statusOwner = '*';
    try {
      for (const entry of live) {
        let batch;
        try {
          ({ batch } = await fetchUploadBatch(entry.id));
        } catch {
          forgetBatch(entry.id);
          continue;
        }
        if (batch.stage === 'done' || batch.stage === 'error') {
          forgetBatch(entry.id);
          continue;
        }
        setStatus(`Still working on ${entry.name || 'your upload'}…`);
        await followBatch(entry.id, '');
        forgetBatch(entry.id);
      }
      await refresh();
    } finally {
      resuming = false;
      uploadOwnsStatus = false;
      statusOwner = '';
      clearProgress();
    }
  }

  // Only bytes still to move are worth interrupting someone for: a file on
  // the wire, or accepted files the pump has not sent yet. Anything past that
  // finishes on the server whether the tab is open or not.
  window.addEventListener('beforeunload', (e) => {
    if (!transferring && !fileQueue.length) return;
    e.preventDefault();
    e.returnValue = '';
  });

  mineEl?.addEventListener('click', async (e) => {
    const pageBtn = e.target.closest('[data-mine-page]');
    if (pageBtn) {
      const next = Number(pageBtn.dataset.minePage);
      if (Number.isFinite(next) && next >= 1) {
        minePage = next;
        renderMine();
        mineEl.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
      return;
    }
    const bulkVis = e.target.closest('[data-bulk-visibility]');
    if (bulkVis) {
      await applyMineVisibility([...selectedMine], bulkVis.dataset.bulkVisibility);
      return;
    }
    if (e.target.closest('[data-mine-deselect]')) {
      selectedMine.clear();
      syncMineChrome();
      return;
    }
    const selectAll = e.target.closest('[data-mine-select-all]');
    if (selectAll) {
      const sorted = myDemos()
        .slice()
        .sort((a, b) => (b.uploadedAt || b.parsedAt || 0) - (a.uploadedAt || a.parsedAt || 0));
      const usePages = sorted.length > MINE_PAGE_SIZE;
      const pageItems = usePages
        ? sorted.slice((minePage - 1) * MINE_PAGE_SIZE, minePage * MINE_PAGE_SIZE)
        : sorted;
      const allOn = pageItems.length > 0 && pageItems.every((d) => selectedMine.has(d.id));
      if (allOn) for (const d of pageItems) selectedMine.delete(d.id);
      else for (const d of pageItems) selectedMine.add(d.id);
      syncMineChrome();
      return;
    }
    const check = e.target.closest('[data-mine-check]');
    if (check) {
      const id = check.dataset.mineCheck;
      if (check.checked) selectedMine.add(id);
      else selectedMine.delete(id);
      syncMineChrome();
      return;
    }
    const visBtn = e.target.closest('[data-set-visibility]');
    if (visBtn) {
      const id = visBtn.dataset.setVisibility;
      const visibility = visBtn.dataset.vis;
      if (id && visibility) void applyMineVisibility([id], visibility);
      return;
    }
    if (opensNewTab(e)) return;
    if (e.target.closest('[data-rename], [data-delete], [data-retry], [data-open], [data-demo-stats]')) {
      if (e.target.closest('a[data-open]')) e.preventDefault();
      await handleDemoAction(e.target);
      return;
    }
    // Clicking the row (not controls) toggles selection.
    if (e.target.closest('select, button, a, input, label')) return;
    const row = e.target.closest('tr[data-id]');
    if (row?.dataset.id) {
      const id = row.dataset.id;
      if (selectedMine.has(id)) selectedMine.delete(id);
      else selectedMine.add(id);
      syncMineChrome();
    }
  });

  mineEl?.addEventListener('change', (e) => {
    const tagInput = e.target.closest('[data-set-tags]');
    if (tagInput) {
      void applyDemoTags(tagInput.dataset.setTags, tagInput.value);
      return;
    }
    const teamInput = e.target.closest('[data-set-team]');
    if (teamInput?.dataset.demo) void applyMineTeams(teamInput.dataset.demo);
  });

  mineEl?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const field = e.target.closest('[data-set-tags], [data-set-team]');
    if (field) field.blur();
  });

  /**
   * Save one demo's tags from the comma-separated field.
   *
   * The server normalizes (trim, dedupe, cap), so what comes back is what is
   * stored and the field is repainted from it rather than from what was typed.
   */
  async function applyDemoTags(id, raw) {
    const tags = String(raw || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    try {
      const res = await setDemoTags(id, tags);
      const next = res?.demo;
      if (!next) return;
      forDemoLists(id, (d) => {
        d.tags = next.tags || [];
      });
      const input = mineRow(id)?.querySelector('[data-set-tags]');
      if (input && input !== document.activeElement) {
        input.value = (next.tags || []).join(', ');
      }
    } catch (err) {
      setStatus(err?.message || 'Could not save tags.', true);
    }
  }

  function applyMineTeams(id) {
    const prev = teamSaveTail.get(id) || Promise.resolve();
    const next = prev.then(
      () => saveMineTeams(id),
      () => saveMineTeams(id)
    );
    teamSaveTail.set(id, next);
    return next;
  }

  async function saveMineTeams(id) {
    const row = mineRow(id);
    if (!row) return;
    const n1 = String(row.querySelector('[data-set-team="1"]')?.value || '')
      .trim()
      .slice(0, 48);
    const n2 = String(row.querySelector('[data-set-team="2"]')?.value || '')
      .trim()
      .slice(0, 48);
    const demo = lookupMineDemo(id);
    const cur1 = demo?.team1?.name || '';
    const cur2 = demo?.team2?.name || '';
    const next1 = n1 || cur1 || 'Team 1';
    const next2 = n2 || cur2 || 'Team 2';
    if (next1 === cur1 && next2 === cur2) return;
    applyTeamNamesLocal(id, next1, next2);
    try {
      const res = await renameDemoTeams(id, next1, next2);
      const saved = res?.demo;
      if (saved?.team1) {
        applyTeamNamesLocal(id, saved.team1.name, saved.team2?.name || next2);
        paintMineTeamInputs(id, saved.team1.name, saved.team2?.name || next2);
      }
      applyPropagatedTeamNames(res);
      if (res?.usage) renderQuota(res.usage);
      invalidateStatsCache();
    } catch (err) {
      applyTeamNamesLocal(id, cur1, cur2);
      paintMineTeamInputs(id, cur1, cur2);
      setStatus(err?.message || 'Could not save team names.', true);
    }
  }

  // ---- the upload queue -----------------------------------------------------
  // Files move through three stages (upload, parse, analyze) and every stage
  // runs the moment its input exists: the first demo is parsing on the server
  // while the second is still on the wire. The queue here is what makes the
  // client match that: a drop APPENDS, always. Forgetting two demos no longer
  // means waiting for twenty to finish all three stages before sending them —
  // they join the same run and go up as soon as the wire is free.

  /** Files accepted but not yet on the wire. Drops during a run land here. */
  const fileQueue = [];
  /** True from the first byte of a run to its summary. One pump, ever. */
  let runActive = false;
  /** Accepted into this run / sent so far, for the "(n/m)" upload label. */
  let runTotal = 0;
  let runSent = 0;
  /**
   * What this run may still send before the demo cap. Spent as files go up,
   * because the server's own count lags a send by the seconds it takes the
   * record to land — checking uploadsLeft() per file would happily admit the
   * same allowance twice.
   */
  let runAllowance = 0;
  /** Wakes the pump out of watching a parse when more files arrive. */
  let moreFilesArrived = null;

  function startUpload(fileList) {
    if (!account.signedIn) {
      setStatus(
        auth?.isLoggedIn
          ? 'The replay backend did not accept your session, so uploading is blocked. Reload the page and try again.'
          : 'Sign in to upload demos.',
        true
      );
      return;
    }
    const { ok, skipped, tooBig } = pickUploadFiles(fileList);
    // Cleared now rather than after the run, so picking the same file again
    // still fires a change event while a long run is in flight.
    if (uploadInput) uploadInput.value = '';
    const cap = `${Math.round(maxUploadBytes / 1024 ** 3)} GB`;
    if (!ok.length) {
      setStatus(
        tooBig.length
          ? `One upload can be up to ${cap}, however many demos it holds. Split the archive and try again.`
          : `Upload .dem files, .zip / .rar / .tar.gz / .gz / .zst archives, or ${PACKAGE_EXT} packages.`,
        true
      );
      return;
    }

    // The cap is checked against the whole selection before anything is
    // queued, and against what the running pump has not already claimed:
    // runAllowance is spent at send time, and files queued ahead of these
    // will spend theirs.
    //
    // Refused as a set rather than partially: what lands should be what the
    // user chose.
    const demoCap = uploadDemoCap();
    const available = runActive ? runAllowance - fileQueue.length : uploadsLeft();
    if (available <= 0) {
      setStatus(`You are at your limit of ${demoCap} demos. Delete one first.`, true);
      return;
    }
    if (ok.length > available) {
      setStatus(
        `You picked ${ok.length} files and can upload ${available} more of a limit of ${demoCap}. ` +
          'Pick fewer, or delete some of what you have.',
        true
      );
      return;
    }
    const notes = [];
    if (skipped.length) {
      notes.push(`Skipped ${skipped.length} unsupported file${skipped.length === 1 ? '' : 's'}.`);
    }
    if (tooBig.length) {
      notes.push(`Skipped ${tooBig.length} over ${cap}.`);
    }

    for (let i = 0; i < ok.length; i++) {
      fileQueue.push({ file: ok[i], name: ok[i].name || `file ${i + 1}` });
    }

    if (runActive) {
      runTotal += ok.length;
      setStatus(
        notes.length
          ? notes.join(' ')
          : ok.length === 1
            ? 'Added 1 more file to this upload.'
            : `Added ${ok.length} more files to this upload.`,
        notes.length > 0
      );
      // If the pump is watching a parse, pull it back to moving bytes.
      moreFilesArrived?.();
      return;
    }
    if (notes.length) setStatus(notes.join(' '), true);
    void runUploadQueue();
  }

  /**
   * The pump. Everything the run needs to say at the end (counts, failures)
   * is gathered per LAP, and a lap only ends when both the file queue and the
   * followers have drained. Files dropped during the summary start the next
   * lap instead of being lost to a pump that already returned.
   */
  async function runUploadQueue() {
    if (runActive) return;
    runActive = true;
    uploadOwnsStatus = true;
    statusOwner = '';
    dropEl?.classList.add('busy');
    try {
      while (fileQueue.length) {
        runTotal = fileQueue.length;
        runSent = 0;
        runAllowance = uploadsLeft();
        await runUploadLap();
      }
    } finally {
      runActive = false;
      transferring = false;
      statusOwner = '';
      uploadOwnsStatus = false;
      dropEl?.classList.remove('busy');
    }
  }

  async function runUploadLap() {
    let imported = 0;
    let parsed = 0;
    let failed = 0;
    /**
     * Reasons an upload died before it produced a single demo. These live on
     * the batch rather than on any file, because there were no files.
     */
    const batchErrors = [];
    /** @type {string[]} */
    const alreadyExists = [];
    /** @type {{id: string, name: string, label: string, watch: Promise<any>}[]} */
    const watchers = [];
    let folded = 0;

    for (;;) {
      // Bytes first: a file only starts its server-side work once it lands,
      // so nothing queued ever waits behind the watching.
      if (fileQueue.length) {
        if (runAllowance <= 0) {
          const rest = fileQueue.splice(0, fileQueue.length).length;
          batchErrors.push(
            `Stopped at your limit of ${uploadDemoCap()} demos. ${rest} ${
              rest === 1 ? 'file was' : 'files were'
            } not uploaded.`
          );
          continue;
        }
        const next = fileQueue.shift();
        const name = next.name;
        const isPackage = name.toLowerCase().endsWith(PACKAGE_EXT);
        const label = runTotal > 1 ? `(${Math.min(runSent + 1, runTotal)}/${runTotal}) ` : '';
        setStatus(`Uploading ${label}${name}…`);
        renderProgress(0, null);
        const onProgress = (pct) => {
          setStatus(`Uploading ${label}${name}: ${pct}%`);
          renderProgress(pct, null);
        };
        transferring = true;
        try {
          if (isPackage) {
            // A package is already parsed, so it lands ready and skips the queue.
            const res = await uploadImport(next.file, onProgress, uploadVisibility);
            renderQuota(res.usage);
            imported++;
            // Not awaited: the next file should start going up now, not after a
            // library listing. It is only here to put the row on screen while
            // the rest of the queue uploads.
            void refresh();
          } else {
            // Visibility comes from the upload-page control. If the tab is
            // gone when parsing finishes, the header on the batch still applies.
            const res = await uploadDemo(next.file, onProgress, uploadVisibility);
            renderQuota(res.usage);
            rememberBatch(res.batch.id, name);
            const item = { id: res.batch.id, name, label, watch: null };
            // Watched from the moment it lands: the server unpacks and parses
            // it now, so its rows appear and its rounds tick over while the
            // rest of the queue is still going up.
            item.watch = followBatch(item.id, item.label).then(
              (batch) => ({ batch }),
              (err) => ({ err })
            );
            watchers.push(item);
          }
          runSent += 1;
          runAllowance -= 1;
        } catch (err) {
          runSent += 1;
          // A duplicate is this file only. Keep sending the rest of the queue.
          if (isDuplicateRefusal(err)) {
            alreadyExists.push(err.message || `${name} already exists.`);
          } else if (isCapRefusal(err)) {
            // The server refusing on the cap ends the queue rather than the
            // request: the files after this one would be refused too, and
            // each would cost its whole body on the wire to find that out.
            const rest = fileQueue.splice(0, fileQueue.length).length + 1;
            runAllowance = 0;
            batchErrors.push(
              `Stopped at your limit of ${uploadDemoCap()} demos. ${rest} ${
                rest === 1 ? 'file was' : 'files were'
              } not uploaded.`
            );
          } else {
            // Anything else means the connection itself is the suspect, so
            // the rest of the queue is not fed to it one failure at a time.
            const rest = fileQueue.splice(0, fileQueue.length).length;
            batchErrors.push(err.message || `Could not upload ${name}.`);
            if (rest) {
              batchErrors.push(
                `${rest} ${rest === 1 ? 'file was' : 'files were'} not uploaded.`
              );
            }
          }
        } finally {
          transferring = false;
        }
        continue;
      }

      // Then fold in what the server has finished, in the order sent, so the
      // summary reads that way and exactly one follower owns the status line.
      if (folded < watchers.length) {
        const item = watchers[folded];
        statusOwner = item.id;
        // Race the watch against new files arriving: two demos remembered
        // late must not wait for a parse to finish before going up.
        const arrival = new Promise((resolve) => {
          moreFilesArrived = () => resolve('files');
        });
        const first = await Promise.race([item.watch, arrival]);
        moreFilesArrived = null;
        statusOwner = '';
        if (first === 'files') continue;

        folded += 1;
        forgetBatch(item.id);
        const settled = first;
        if (settled.err) {
          batchErrors.push(settled.err.message || `Lost track of ${item.name}.`);
          continue;
        }
        const batch = settled.batch;
        if (batch) {
          parsed += batch.totals.parsed;
          for (const f of batch.files || []) {
            if (f.duplicate) {
              alreadyExists.push(f.error || `${f.name} already exists.`);
            } else if (f.failed) {
              failed += 1;
            }
          }
          if (batch.stage === 'error' && !batch.totals.files) {
            batchErrors.push(batch.error || `Could not unpack ${item.name}.`);
          } else if (batch.error) {
            // A batch can carry an error and still have landed demos, which is
            // what an archive refused partway through the cap looks like.
            batchErrors.push(batch.error);
          }
        } else {
          // The batch is dropped once it settles, so losing track of it is
          // not proof of success either.
          batchErrors.push(`Lost track of ${item.name} before it finished.`);
        }
        continue;
      }

      break;
    }

    const parts = [];
    if (imported) parts.push(imported === 1 ? '1 package imported.' : `${imported} packages imported.`);
    if (parsed) parts.push(parsed === 1 ? '1 demo parsed.' : `${parsed} demos parsed.`);
    if (failed) parts.push(failed === 1 ? '1 demo failed.' : `${failed} demos failed.`);
    parts.push(...alreadyExists);
    parts.push(...batchErrors);

    const nothingLanded = !imported && !parsed;
    setStatus(
      parts.join(' ') || 'Upload complete.',
      nothingLanded && (failed > 0 || alreadyExists.length > 0 || batchErrors.length > 0)
    );
    await refresh();
    if (!failed && !alreadyExists.length && !batchErrors.length) clearProgress();
  }

  uploadInput?.addEventListener('change', () => startUpload(uploadInput.files));
  dropEl?.addEventListener('click', () => uploadInput?.click());
  dropEl?.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropEl.classList.add('over');
  });
  dropEl?.addEventListener('dragleave', () => dropEl.classList.remove('over'));
  dropEl?.addEventListener('drop', (e) => {
    e.preventDefault();
    dropEl.classList.remove('over');
    startUpload(e.dataTransfer?.files);
  });

  uploadVisEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-upload-visibility]');
    if (!btn) return;
    const v = btn.dataset.uploadVisibility;
    if (!VISIBILITY_OPTIONS.some((o) => o.key === v)) return;
    uploadVisibility = v;
    try {
      localStorage.setItem(UPLOAD_VIS_KEY, v);
    } catch {
      /* ignore quota / private mode */
    }
    renderUploadVis();
  });
  renderUploadVis();

  // ---- team clustering ----------------------------------------------------

  /** Full-library clusters from the last demos fetch (not just the current page). */
  let libraryTeamClusters = [];

  function rebuildTeamClusters() {
    teamClusters = libraryTeamClusters.length
      ? libraryTeamClusters
      : clusterTeams(demos.filter((d) => (d.status || 'ready') === 'ready'));
    teamClustersByKey = new Map(teamClusters.map((c) => [c.key, c]));
    for (const key of [...filters.teams]) {
      if (!teamClustersByKey.has(key)) filters.teams.delete(key);
    }
    if (!filters.teams.size) filters.wonByMode = '';
  }

  /** Team / player filters must search the whole library, not the demo page. */
  function libraryWideFilters() {
    return Boolean(filters.teams.size || filters.players.size || hasRankFilter(filters));
  }

  function knownPlayers() {
    const out = new Map();
    for (const d of demos) {
      for (const p of d.players || []) {
        if (p.id) out.set(p.id, p.name || p.id);
      }
    }
    return [...out.entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1])));
  }

  function econSelectHtml(id, selected, placeholder) {
    const opts = [
      `<option value=""${selected == null ? ' selected' : ''}>${escapeHtml(placeholder)}</option>`,
      ...Object.entries(ECONOMIES).map(
        ([code, e]) =>
          `<option value="${code}"${selected === Number(code) ? ' selected' : ''}>${escapeHtml(
            e.label
          )}</option>`
      )
    ];
    return `<select id="${id}" class="site-input rp-econ-select" aria-label="${escapeHtml(
      placeholder
    )}">${opts.join('')}</select>`;
  }

  function hasAwpCheckHtml(id, checked) {
    return `<label class="rp-awp-toggle${checked ? ' active' : ''}" title="Has AWP">
      <input type="checkbox" id="${id}" ${checked ? 'checked' : ''} aria-label="Has AWP" />
      <span>AWP</span>
    </label>`;
  }

  /** Opening situations shown in the library filter (no 5v5). */
  const FILTER_SITUATIONS = [
    { key: '4v4', label: '4v4' },
    { key: '5v4', label: '5v4' },
    { key: '5v3', label: '5v3' },
    { key: '4v5', label: '4v5' },
    { key: '3v5', label: '3v5' }
  ];

  function demoVisibility(d) {
    return String(d?.owner?.visibility || d?.visibility || 'public').toLowerCase();
  }

  function demoOwnerId(d) {
    return d?.owner?.id || d?.uploaderId || '';
  }

  function isOwnDemo(d) {
    return Boolean(account.signedIn && account.id && demoOwnerId(d) === account.id);
  }

  /**
   * Public: every public demo, plus everything you uploaded, plus the unlisted
   * demos you have been given access to.
   * My Uploads: only your uploads and team-visible unlisted demos.
   *
   * An unlisted demo only ever reaches the client when the server decided the
   * caller may browse it, which means it is theirs or a teammate's. Dropping it
   * here was the whole reason "unlisted" looked broken to a teammate: the demo
   * arrived, the default scope threw it away, and nothing said so.
   */
  function rankSubjectKey() {
    if (filters.teams.size !== 1) return '';
    const cluster = teamClustersByKey.get([...filters.teams][0]);
    return rankNameKey(cluster?.name);
  }

  function demoMatchesScope(d) {
    if (!d) return false;
    if (!demoMatchesTags(d)) return false;
    if (!demoPassesRank(d, filters.rankOwn, filters.rankOpp, rankSubjectKey())) return false;
    const mine = isOwnDemo(d);
    const vis = demoVisibility(d);
    if (filters.libraryScope === 'mine') return mine || vis === 'unlisted';
    return vis === 'public' || vis === 'unlisted' || mine;
  }

  /** Picked tags are ANDed: narrowing is the only thing a tag filter is for. */
  function demoMatchesTags(d) {
    if (!filters.tags.size) return true;
    const held = new Set((d?.tags || []).map((t) => String(t).toLowerCase()));
    for (const want of filters.tags) if (!held.has(want)) return false;
    return true;
  }

  /** Every tag in the library, with how many demos carry it. */
  function tagCounts() {
    const out = new Map();
    for (const d of demos) {
      for (const raw of d?.tags || []) {
        const key = String(raw).toLowerCase();
        const held = out.get(key);
        if (held) held.count += 1;
        else out.set(key, { key, label: String(raw), count: 1 });
      }
    }
    return [...out.values()].sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label)
    );
  }

  function tagFilterHtml() {
    const all = tagCounts();
    if (!all.length) return '';
    return `<div class="rp-filter-group">
      <div class="rp-tag-filter">
        ${all
          .map(
            (t) =>
              `<button type="button" class="rp-chip rp-tag-chip${
                filters.tags.has(t.key) ? ' active' : ''
              }" data-tag-filter="${escapeHtml(t.key)}">${escapeHtml(t.label)}<span class="rp-tag-count">${
                t.count
              }</span></button>`
          )
          .join('')}
      </div>
    </div>`;
  }

  function scopedDemos(list = demos) {
    return list.filter(demoMatchesScope);
  }

  function roundMatchesScope(r) {
    const id = r?.demoId || splitStoredName(r?.file)?.demoId;
    if (!id) return false;
    const d = demoById(id);
    if (!d) return false;
    return demoMatchesScope(d);
  }

  function libraryScopeHtml() {
    const btn = (key, label) =>
      `<button type="button" class="rp-seg-btn${
        filters.libraryScope === key ? ' active' : ''
      }" data-library-scope="${key}">${label}</button>`;
    return `<div class="rp-filter-group">
      <div class="rp-seg rp-seg-scope" role="group" aria-label="Library scope">
        ${btn('public', 'Public')}
        ${btn('mine', 'My Uploads')}
      </div>
    </div>`;
  }

  function sideSegHtml(enabled) {
    const btn = (side, src, label) =>
      `<button type="button" class="rp-seg-btn${
        enabled && filters.side === side ? ' active' : ''
      }" data-adv-side="${side}" aria-label="${label}" title="${label}"${enabled ? '' : ' disabled'}>
        <img src="${src}" alt="" width="18" height="18" draggable="false" />
      </button>`;
    return `<div class="rp-filter-group">
      <div class="rp-seg rp-seg-side" role="group" aria-label="Side">
        ${btn('T', '/icons/icon_t.png', 'T')}
        ${btn('CT', '/icons/icon_ct.png', 'CT')}
      </div>
    </div>`;
  }

  /** When the round was decided: midround or late. */
  function decidedSegHtml() {
    const btn = (p, label) =>
      `<button type="button" class="rp-seg-btn${
        filters.decidedPhases.has(p) ? ' active' : ''
      }" data-adv-decided="${p}">${label}</button>`;
    return `<div class="rp-filter-group">
      <div class="rp-seg rp-seg-decided" role="group" aria-label="Round decided phase">
        ${btn('mid', 'Decided Midround')}
        ${btn('late', 'Decided Lateround')}
      </div>
    </div>`;
  }

  function situationSegHtml(enabled) {
    if (!enabled) return '';
    return `<div class="rp-filter-group">
      <div class="rp-seg rp-seg-sit" role="group" aria-label="Situation">
        ${FILTER_SITUATIONS.map(
          (s) =>
            `<button type="button" class="rp-seg-btn${
              filters.situations.has(s.key) ? ' active' : ''
            }" data-adv-sit="${s.key}">${escapeHtml(s.label)}</button>`
        ).join('')}
      </div>
    </div>`;
  }

  /** One map with a round library + a side → round-type search is available. */
  function roundFilterMap() {
    if (filters.maps.size !== 1) return '';
    const code = [...filters.maps][0];
    return hasRoundLibrary(code) ? code : '';
  }

  function roundFiltersEnabled() {
    return Boolean(roundFilterMap() && (filters.side === 'T' || filters.side === 'CT'));
  }

  function clearRoundTypeFilters() {
    filters.roundOwn.clear();
    filters.roundOpp.clear();
    roundOwnSearch = '';
    roundOppSearch = '';
    roundOwnMenuOpen = false;
    roundOppMenuOpen = false;
  }

  function closeRoundTypeMenus(except = null) {
    if (except !== 'roundOwn' && roundOwnMenuOpen) {
      roundOwnMenuOpen = false;
      refreshTypeaheadMenu('roundOwn');
    }
    if (except !== 'roundOpp' && roundOppMenuOpen) {
      roundOppMenuOpen = false;
      refreshTypeaheadMenu('roundOpp');
    }
  }

  /** Drop round-type picks that no longer apply (map/side changed). */
  function pruneRoundTypeFilters() {
    if (!roundFiltersEnabled()) {
      clearRoundTypeFilters();
      if (!filters.teams.size) filters.side = '';
      return;
    }
    const map = roundFilterMap();
    const ownSide = filters.side;
    const oppSide = ownSide === 'T' ? 'CT' : 'T';
    const ownKeys = new Set(roundTypeRows(map, ownSide).map((r) => r.key));
    const oppKeys = new Set(roundTypeRows(map, oppSide).map((r) => r.key));
    for (const k of [...filters.roundOwn]) if (!ownKeys.has(k)) filters.roundOwn.delete(k);
    for (const k of [...filters.roundOpp]) if (!oppKeys.has(k)) filters.roundOpp.delete(k);
  }

  function roundTypeFilterHtml() {
    if (filters.side !== 'T' && filters.side !== 'CT') return '';
    if (!roundFiltersEnabled()) {
      const off = (label) => `<div class="rp-filter-group">
        <div class="rp-typeahead">
          ${mbWrap(
            'menu',
            `<input type="search" class="site-input rp-filter-search" placeholder="${label}"
            disabled title="Pick one map first" aria-label="${label}" />`
          )}
        </div>
      </div>`;
      return off('Round type') + off('Enemy round type');
    }
    const map = roundFilterMap();
    const ownSide = filters.side;
    const oppSide = ownSide === 'T' ? 'CT' : 'T';
    const ownRows = roundTypeRows(map, ownSide);
    const oppRows = roundTypeRows(map, oppSide);
    if (!ownRows.length && !oppRows.length) return '';

    const ownOptions = ownRows
      .filter((r) => !filters.roundOwn.has(r.key))
      .map((r) => [r.key, r.label]);
    const oppOptions = oppRows
      .filter((r) => !filters.roundOpp.has(r.key))
      .map((r) => [r.key, r.label]);
    const ownSelected = ownRows
      .filter((r) => filters.roundOwn.has(r.key))
      .map((r) => [r.key, r.label]);
    const oppSelected = oppRows
      .filter((r) => filters.roundOpp.has(r.key))
      .map((r) => [r.key, r.label]);
    const ownOpen = roundOwnMenuOpen || Boolean(roundOwnSearch.trim());
    const oppOpen = roundOppMenuOpen || Boolean(roundOppSearch.trim());

    return `
      <div class="rp-filter-group${ownOpen ? ' menu-open' : ''}">
        <div class="rp-typeahead" id="rp-round-own-typeahead">
          ${pickFieldHtml(
            'menu',
            'roundOwn',
            ownSelected,
            `<input type="search" class="site-input rp-filter-search" id="rp-round-own-search"
            placeholder="Round type" spellcheck="false" autocomplete="off"
            value="${escapeHtml(roundOwnSearch)}" aria-label="Round type"
            aria-expanded="${ownOpen ? 'true' : 'false'}" aria-haspopup="listbox" />`
          )}
          ${typeaheadMenuHtml('roundOwn', ownOptions, roundOwnSearch, { openOnEmpty: ownOpen })}
        </div>
      </div>
      <div class="rp-filter-group${oppOpen ? ' menu-open' : ''}">
        <div class="rp-typeahead" id="rp-round-opp-typeahead">
          ${pickFieldHtml(
            'menu',
            'roundOpp',
            oppSelected,
            `<input type="search" class="site-input rp-filter-search" id="rp-round-opp-search"
            placeholder="Enemy round type" spellcheck="false" autocomplete="off"
            value="${escapeHtml(roundOppSearch)}" aria-label="Enemy round type"
            aria-expanded="${oppOpen ? 'true' : 'false'}" aria-haspopup="listbox" />`
          )}
          ${typeaheadMenuHtml('roundOpp', oppOptions, roundOppSearch, { openOnEmpty: oppOpen })}
        </div>
      </div>`;
  }

  /** A search field whose picked values sit inside it as plain text, before the
   *  caret. Click a name to drop it; Backspace on an empty field drops the last. */
  function pickFieldHtml(kind, group, picks, inputHtml) {
    if (!picks.length) return mbWrap(kind, inputHtml);
    const names = picks
      .map(
        ([value, label]) =>
          `<button type="button" class="rp-pick" data-group="${group}" data-value="${escapeHtml(
            String(value)
          )}" title="Remove">${escapeHtml(label)}${mbIcon('close', 14)}</button>`
      )
      .join('');
    const input = inputHtml.replace(/\splaceholder="[^"]*"/, ' placeholder=""');
    return `<div class="mb-control mb-control--${kind} rp-pick-field">${mbIcon(kind)}${names}${input}</div>`;
  }

  function typeaheadMenuHtml(group, options, query, { openOnEmpty = false } = {}) {
    const needle = String(query || '')
      .trim()
      .toLowerCase();
    if (!needle && !openOnEmpty) return '';
    const hits = needle
      ? options.filter(([, label]) => String(label).toLowerCase().includes(needle))
      : options;
    if (!hits.length) {
      return `<div class="rp-typeahead-menu"><p class="rp-typeahead-empty">${
        needle ? 'No matches' : 'No rounds left'
      }</p></div>`;
    }
    return `<div class="rp-typeahead-menu" role="listbox">${hits
      .map(
        ([value, label]) =>
          `<button type="button" class="rp-typeahead-option" data-group="${group}" data-value="${escapeHtml(
            String(value)
          )}">${escapeHtml(label)}</button>`
      )
      .join('')}</div>`;
  }

  function mapToggleLabel() {
    const n = filters.maps.size;
    if (!n) return 'Any map';
    if (n === 1) {
      const code = [...filters.maps][0];
      return MAPS[code]?.name || code;
    }
    return `${n} maps`;
  }

  /** The catalogue, for the map menu's counts while only the first page of demos is loaded. */
  let mapRoster = null;
  let mapRosterLoading = null;

  /**
   * Demos on each map, for the map menu. With the whole library loaded (any
   * filter on), the demos the page's scope, tags, rank, teams and players keep;
   * with only the first page, nothing is filtered, so the catalogue's count of
   * the library is the answer. Null until that catalogue is in.
   */
  function mapCounts() {
    if (libraryFull) {
      const teamIds = filters.teams.size ? new Set(expandClusterKeys(filters.teams).map(String)) : null;
      const counts = new Map([['', 0]]);
      for (const d of scopedDemos()) {
        if (teamIds && !teamIds.has(String(d.team1?.id || '')) && !teamIds.has(String(d.team2?.id || ''))) continue;
        if (filters.players.size && !(d.players || []).some((p) => filters.players.has(p.id))) continue;
        counts.set('', counts.get('') + 1);
        if (d.map) counts.set(d.map, (counts.get(d.map) || 0) + 1);
      }
      return counts;
    }
    if (!mapRoster && !mapRosterLoading) {
      mapRosterLoading = fetchRoster()
        .then((res) => {
          mapRoster = res;
          const menu = filtersEl?.querySelector('#rp-map-multi .rp-multi-menu');
          if (menu) menu.innerHTML = mapRowsHtml();
        })
        .catch(() => {})
        .finally(() => {
          mapRosterLoading = null;
        });
    }
    return rosterMapCounts(mapRoster);
  }

  function mapRowsHtml() {
    const counts = mapCounts();
    return Object.entries(MAPS)
      .map(
        ([code, m]) => `
      <label class="rp-check-option${mapEmptyClass(counts, code)}">
        <input type="checkbox" data-map="${escapeHtml(code)}" ${
          filters.maps.has(code) ? 'checked' : ''
        } />
        ${
          mapIcon(code)
            ? `<img class="rp-check-map" src="${escapeHtml(mapIcon(code))}" alt="" width="20" height="20" loading="lazy" draggable="false" />`
            : '<span class="rp-check-map"></span>'
        }
        <span>${escapeHtml(m.name)}</span>${mapCountHtml(counts, code)}
      </label>`
      )
      .join('');
  }

  function mapMenuHtml() {
    const items = mapRowsHtml();
    return `
      <div class="rp-multi${mapMenuOpen ? ' open' : ''}" id="rp-map-multi">
        ${mbWrap(
          'map',
          `<button type="button" class="site-input rp-multi-toggle" id="rp-map-toggle"
          aria-expanded="${mapMenuOpen ? 'true' : 'false'}">${escapeHtml(mapToggleLabel())}</button>`
        )}
        <div class="rp-multi-menu" ${mapMenuOpen ? '' : 'hidden'}>${items}</div>
      </div>`;
  }

  /** Two-way switch: clicking the lit button again turns it off. */
  function resultSegHtml(attr, current, options, { disabled = false, title = '', label = '' } = {}) {
    return `<div class="rp-seg rp-seg-result" role="group" aria-label="${label}"${title ? ` title="${title}"` : ''}>
      ${options
        .map(
          ([value, text, tip]) =>
            `<button type="button" class="rp-seg-btn${current === value ? ' active' : ''}" ${attr}="${value}"${
              tip ? ` title="${tip}"` : ''
            }${disabled ? ' disabled' : ''}>${text}</button>`
        )
        .join('')}
    </div>`;
  }

  /**
   * What the won/lost buttons call the picked team: its name when it is one
   * word under 8 letters, the initials when it is two words or more (The Golden
   * Horde: TGH), else "Team". Several teams picked: "Team".
   */
  function teamShortName() {
    if (filters.teams.size !== 1) return 'Team';
    const key = [...filters.teams][0];
    // 'ex-' marks a former roster; it is not part of the name (ex-Zero Tenacity: ZT).
    const name = String(teamClustersByKey.get(key)?.name || '')
      .trim()
      .replace(/^ex[-\s]+/i, '');
    const words = name.split(/\s+/).filter(Boolean);
    if (words.length >= 2) return words.map((w) => w[0].toUpperCase()).join('');
    return name && name.length < 8 ? name : 'Team';
  }

  /** Did the picked team win or lose the round. Only there once a team is picked. */
  function wonBySegHtml() {
    if (!filters.teams.size) return '';
    const who = escapeHtml(teamShortName());
    const btn = (value, iconName, text) =>
      `<button type="button" class="rp-seg-btn rp-seg-btn--icon${
        filters.wonByMode === value ? ' active' : ''
      }" data-won-by="${value}">${mbIcon(iconName, 16)}<span>${who} ${text}</span></button>`;
    return `<div class="rp-filter-group">
      <div class="rp-seg rp-seg-result" role="group" aria-label="Round winner">
        ${btn('selected', 'check', 'won')}
        ${btn('opponent', 'close', 'lost')}
      </div>
    </div>`;
  }

  /** Side, opening situation and round types: all read from the picked team. */
  function teamRoundBoxHtml() {
    if (!filters.teams.size) return '';
    return `${sideSegHtml(true)}${situationSegHtml(filters.teams.size === 1)}${roundTypeFilterHtml()}`;
  }

  /** Which side won the round, read from the round itself. */
  function winnerSideSegHtml() {
    return resultSegHtml(
      'data-winner-side',
      filters.winnerSide,
      [
        ['T', 'T won', ''],
        ['CT', 'CT won', '']
      ],
      { label: 'Winner side' }
    );
  }

  function dominanceActive() {
    return filters.dominanceMin > 0 || filters.dominanceMax < 100;
  }

  function dominanceReadout() {
    if (!dominanceActive()) return 'Any';
    if (filters.dominanceMin === filters.dominanceMax) return String(filters.dominanceMin);
    return `${filters.dominanceMin} to ${filters.dominanceMax}`;
  }

  /** A flat field with its name and value, and a two-handle slider under them; mounted by mountDominanceRange. */
  function dominanceRangeHtml() {
    return `<div class="rp-dom-field${dominanceActive() ? ' is-on' : ''}"
      title="Read for the selected team, else the side in the Side filter, else the side that won">
      <div class="rp-dom-head">
        <span>Dominance</span>
        <span class="rp-dom-read" id="rp-dom-read">${dominanceReadout()}</span>
      </div>
      <div class="rp-dom-range" id="rp-dom-range"></div>
    </div>`;
  }

  /** The slider is an element, not markup: mounted into its slot each time the sidebar is drawn. */
  function mountDominanceRange() {
    const slot = filtersEl?.querySelector('#rp-dom-range');
    if (!slot) return;
    const read = filtersEl.querySelector('#rp-dom-read');
    const field = slot.closest('.rp-dom-field');
    const range = createRangeSlider({
      min: 0,
      max: 100,
      from: filters.dominanceMin,
      to: filters.dominanceMax,
      step: 5,
      label: 'Dominance',
      onChange(from, to) {
        filters.dominanceMin = Math.round(from);
        filters.dominanceMax = Math.round(to);
        if (read) read.textContent = dominanceReadout();
        field?.classList.toggle('is-on', dominanceActive());
      }
    });
    slot.replaceChildren(range.el);
    // The list is asked again when a handle is let go, not on every step of a drag.
    range.el.addEventListener('change', () => runQuery());
  }

  function renderFilters() {
    if (!filtersEl) return;

    const teamOptions = teamClusters
      .filter((c) => !filters.teams.has(c.key))
      .map((c) => [c.key, c.name]);
    const selectedTeams = teamClusters
      .filter((c) => filters.teams.has(c.key))
      .map((c) => [c.key, c.name]);

    const teamMenuOpen = Boolean(teamSearch.trim());
    const hasTeams = filters.teams.size > 0;
    // Side, situations and round types only exist with a picked team now.
    if (!hasTeams && (filters.side || filters.roundOwn.size || filters.roundOpp.size)) {
      filters.side = '';
      clearRoundTypeFilters();
    }

    // One outlined box per kind of filter; a box whose filter is hidden is dropped.
    const box = (html) => (html.trim() ? `<div class="rp-fbox">${html}</div>` : '');
    filtersEl.innerHTML = `
      <div class="rp-filters-head">
        <h2 class="rp-filters-title">${mbIcon('filter', 18)}<span>Filters</span></h2>
        <button type="button" class="rp-filters-clear" id="rp-clear" aria-label="Clear filters">${mbIcon(
          'filter-off'
        )}<span>Clear</span></button>
      </div>
      ${box(`${
        teamClusters.length
          ? `<div class="rp-filter-group${teamMenuOpen ? ' menu-open' : ''}">
              <div class="rp-typeahead" id="rp-team-typeahead">
                ${pickFieldHtml(
                  'search',
                  'teams',
                  selectedTeams,
                  `<input type="search" class="site-input rp-filter-search" id="rp-team-search"
                  placeholder="Search teams" spellcheck="false" autocomplete="off"
                  value="${escapeHtml(teamSearch)}" aria-label="Search teams" />`
                )}
                ${typeaheadMenuHtml('teams', teamOptions, teamSearch)}
              </div>
            </div>
            ${wonBySegHtml()}`
          : ''
      }
      <div class="rp-filter-group${mapMenuOpen ? ' menu-open' : ''}">
        ${mapMenuHtml()}
      </div>
      <div class="rp-filter-group">
        ${rankFilterHtml({
          own: filters.rankOwn,
          opp: filters.rankOpp,
          summaryClass: 'site-select st-rank-summary'
        })}
      </div>`)}
      ${box(`<div class="rp-filter-group">
        <div class="rp-econ-pair">
          <div class="rp-econ-side">
            ${econSelectHtml('rp-econ-a', filters.econA, hasTeams ? "Team's buy" : "Team 1's buy")}
            ${hasAwpCheckHtml('rp-awp-a', filters.hasAwpA)}
          </div>
          <button type="button" class="rp-econ-swap" id="rp-econ-swap" title="Swap" aria-label="Swap">${mbIcon(
            'swap',
            18
          )}</button>
          <div class="rp-econ-side">
            ${econSelectHtml('rp-econ-b', filters.econB, hasTeams ? 'Enemy buy' : "Team 2's buy")}
            ${hasAwpCheckHtml('rp-awp-b', filters.hasAwpB)}
          </div>
        </div>
      </div>`)}
      ${box(teamRoundBoxHtml())}
      ${box(`<div class="rp-filter-group">${dominanceRangeHtml()}</div>${decidedSegHtml()}<div class="rp-filter-group">${winnerSideSegHtml()}</div>`)}
      ${box(tagFilterHtml())}
      ${box(libraryScopeHtml())}`;

    const bindEcon = (id, key) => {
      filtersEl.querySelector(`#${id}`)?.addEventListener('change', (e) => {
        const raw = e.target.value;
        filters[key] = raw === '' ? null : Number(raw);
        runQuery();
      });
    };
    bindEcon('rp-econ-a', 'econA');
    bindEcon('rp-econ-b', 'econB');

    const bindAwp = (id, key) => {
      filtersEl.querySelector(`#${id}`)?.addEventListener('change', (e) => {
        filters[key] = Boolean(e.target.checked);
        e.target.closest('.rp-awp-toggle')?.classList.toggle('active', e.target.checked);
        runQuery();
      });
    };
    bindAwp('rp-awp-a', 'hasAwpA');
    bindAwp('rp-awp-b', 'hasAwpB');

    filtersEl.querySelectorAll('details.st-rank-dd').forEach((details) => {
      details.addEventListener('toggle', () => {
        details.closest('.rp-filter-group')?.classList.toggle('menu-open', details.open);
        if (!details.open) return;
        placeRankMenu(details);
        requestAnimationFrame(() => placeRankMenu(details));
      });
    });

    mountDominanceRange();

    filtersEl.querySelector('#rp-map-toggle')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      mapMenuOpen = !mapMenuOpen;
      const multi = filtersEl.querySelector('#rp-map-multi');
      multi?.classList.toggle('open', mapMenuOpen);
      const menu = multi?.querySelector('.rp-multi-menu');
      if (menu) menu.hidden = !mapMenuOpen;
      multi?.querySelector('#rp-map-toggle')?.setAttribute('aria-expanded', mapMenuOpen ? 'true' : 'false');
      multi?.closest('.rp-filter-group')?.classList.toggle('menu-open', mapMenuOpen);
    });

    filtersEl.querySelector('#rp-clear')?.addEventListener('click', () => {
      filters.maps.clear();
      filters.teams.clear();
      filters.players.clear();
      filters.wonByMode = '';
      filters.winnerSide = '';
      filters.dominanceMin = 0;
      filters.dominanceMax = 100;
      filters.econA = null;
      filters.econB = null;
      filters.hasAwpA = false;
      filters.hasAwpB = false;
      filters.side = '';
      filters.situations.clear();
      filters.afterplant = false;
      filters.decidedPhases.clear();
      clearRoundTypeFilters();
      filters.libraryScope = 'public';
      filters.tags.clear();
      filters.rankOwn = '';
      filters.rankOpp = '';
      // Early is not a valid decided filter anymore.
      teamSearch = '';
      playerSearch = '';
      mapMenuOpen = false;
      renderFilters();
      runQuery();
    });
  }

  function refreshTypeaheadMenu(kind) {
    if (!filtersEl) return;
    if (kind === 'teams') {
      const group = filtersEl.querySelector('#rp-team-typeahead')?.closest('.rp-filter-group');
      const wrap = filtersEl.querySelector('#rp-team-typeahead');
      if (!wrap) return;
      wrap.querySelector('.rp-typeahead-menu')?.remove();
      const options = teamClusters
        .filter((c) => !filters.teams.has(c.key))
        .map((c) => [c.key, c.name]);
      wrap.insertAdjacentHTML('beforeend', typeaheadMenuHtml('teams', options, teamSearch));
      group?.classList.toggle('menu-open', Boolean(teamSearch.trim()));
      return;
    }
    if (kind === 'roundOwn' || kind === 'roundOpp') {
      const map = roundFilterMap();
      if (!map || (filters.side !== 'T' && filters.side !== 'CT')) return;
      const ownSide = filters.side;
      const forSide = kind === 'roundOpp' ? (ownSide === 'T' ? 'CT' : 'T') : ownSide;
      const selected = kind === 'roundOpp' ? filters.roundOpp : filters.roundOwn;
      const query = kind === 'roundOpp' ? roundOppSearch : roundOwnSearch;
      const menuOpen = kind === 'roundOpp' ? roundOppMenuOpen : roundOwnMenuOpen;
      const open = menuOpen || Boolean(query.trim());
      const wrapId = kind === 'roundOpp' ? 'rp-round-opp-typeahead' : 'rp-round-own-typeahead';
      const wrap = filtersEl.querySelector(`#${wrapId}`);
      const group = wrap?.closest('.rp-filter-group');
      const input = wrap?.querySelector(
        kind === 'roundOpp' ? '#rp-round-opp-search' : '#rp-round-own-search'
      );
      if (!wrap) return;
      wrap.querySelector('.rp-typeahead-menu')?.remove();
      const options = roundTypeRows(map, forSide)
        .filter((r) => !selected.has(r.key))
        .map((r) => [r.key, r.label]);
      wrap.insertAdjacentHTML(
        'beforeend',
        typeaheadMenuHtml(kind, options, query, { openOnEmpty: open })
      );
      group?.classList.toggle('menu-open', open);
      input?.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
  }

  window.addEventListener(
    'scroll',
    () => {
      for (const d of filtersEl?.querySelectorAll('details.st-rank-dd[open]') || []) {
        placeRankMenu(d);
      }
    },
    true
  );

  document.addEventListener('pointerdown', (e) => {
    if (e.target.closest?.('details.st-rank-dd')) return;
    for (const d of filtersEl?.querySelectorAll('details.st-rank-dd[open]') || []) {
      d.removeAttribute('open');
    }
  });

  filtersEl?.addEventListener('focusin', (e) => {
    const ownInput = e.target.closest('#rp-round-own-search');
    if (ownInput) {
      roundOwnMenuOpen = true;
      closeRoundTypeMenus('roundOwn');
      refreshTypeaheadMenu('roundOwn');
      return;
    }
    const oppInput = e.target.closest('#rp-round-opp-search');
    if (oppInput) {
      roundOppMenuOpen = true;
      closeRoundTypeMenus('roundOpp');
      refreshTypeaheadMenu('roundOpp');
    }
  });

  filtersEl?.addEventListener('keydown', (e) => {
    if (e.key !== 'Backspace') return;
    const input = e.target.closest('.rp-pick-field > input');
    if (!input || input.value) return;
    const last = [...input.parentElement.querySelectorAll('.rp-pick')].pop();
    if (!last) return;
    e.preventDefault();
    last.click();
    requestAnimationFrame(() => filtersEl.querySelector('#' + input.id)?.focus());
  });

  filtersEl?.addEventListener('mousedown', (e) => {
    const field = e.target.closest('.rp-pick-field');
    if (!field || e.target.closest('.rp-pick, input')) return;
    e.preventDefault();
    field.querySelector('input')?.focus();
  });

  filtersEl?.addEventListener('input', (e) => {
    const rank = e.target.closest('[data-rank]');
    if (rank) {
      const field = String(rank.dataset.rank || '').split('|').pop();
      if (field === 'rankOwn' || field === 'rankOpp') {
        filters[field] = rank.value || '';
        syncRankSummary(rank.closest('details'), filters.rankOwn, filters.rankOpp);
        clearTimeout(rankQueryTimer);
        rankQueryTimer = setTimeout(() => runQuery(), 250);
      }
      return;
    }
    const teamInput = e.target.closest('#rp-team-search');
    if (teamInput) {
      teamSearch = teamInput.value;
      refreshTypeaheadMenu('teams');
      return;
    }
    const ownInput = e.target.closest('#rp-round-own-search');
    if (ownInput) {
      roundOwnSearch = ownInput.value;
      roundOwnMenuOpen = true;
      closeRoundTypeMenus('roundOwn');
      refreshTypeaheadMenu('roundOwn');
      return;
    }
    const oppInput = e.target.closest('#rp-round-opp-search');
    if (oppInput) {
      roundOppSearch = oppInput.value;
      roundOppMenuOpen = true;
      closeRoundTypeMenus('roundOpp');
      refreshTypeaheadMenu('roundOpp');
    }
  });

  filtersEl?.addEventListener('change', (e) => {
    const mapBox = e.target.closest('[data-map]');
    if (!mapBox) return;
    const code = mapBox.dataset.map;
    if (mapBox.checked) filters.maps.add(code);
    else filters.maps.delete(code);
    pruneRoundTypeFilters();
    const toggle = filtersEl.querySelector('#rp-map-toggle');
    if (toggle) toggle.textContent = mapToggleLabel();
    renderFilters();
    runQuery();
  });

  filtersEl?.addEventListener('click', (e) => {
    const tagBtn = e.target.closest('[data-tag-filter]');
    if (tagBtn) {
      const key = tagBtn.dataset.tagFilter;
      if (filters.tags.has(key)) filters.tags.delete(key);
      else filters.tags.add(key);
      renderFilters();
      runQuery();
      return;
    }
    const scopeBtn = e.target.closest('[data-library-scope]');
    if (scopeBtn) {
      const next = scopeBtn.dataset.libraryScope === 'mine' ? 'mine' : 'public';
      if (filters.libraryScope === next) return;
      filters.libraryScope = next;
      renderFilters();
      runQuery();
      return;
    }
    if (e.target.closest('#rp-econ-swap')) {
      [filters.econA, filters.econB] = [filters.econB, filters.econA];
      [filters.hasAwpA, filters.hasAwpB] = [filters.hasAwpB, filters.hasAwpA];
      renderFilters();
      runQuery();
      return;
    }
    const wonBtn = e.target.closest('[data-won-by]');
    if (wonBtn && !wonBtn.disabled) {
      const v = wonBtn.dataset.wonBy === 'opponent' ? 'opponent' : 'selected';
      filters.wonByMode = filters.wonByMode === v ? '' : v;
      renderFilters();
      runQuery();
      return;
    }
    const winSideBtn = e.target.closest('[data-winner-side]');
    if (winSideBtn) {
      const v = winSideBtn.dataset.winnerSide === 'CT' ? 'CT' : 'T';
      filters.winnerSide = filters.winnerSide === v ? '' : v;
      renderFilters();
      runQuery();
      return;
    }
    const sideBtn = e.target.closest('[data-adv-side]');
    if (sideBtn && !sideBtn.disabled) {
      const side = sideBtn.dataset.advSide === 'CT' ? 'CT' : 'T';
      filters.side = filters.side === side ? '' : side;
      pruneRoundTypeFilters();
      renderFilters();
      runQuery();
      return;
    }
    const sitBtn = e.target.closest('[data-adv-sit]');
    if (sitBtn && !sitBtn.disabled) {
      const key = sitBtn.dataset.advSit;
      if (filters.situations.has(key)) filters.situations.delete(key);
      else filters.situations.add(key);
      // Drop legacy 5v5 picks — that option is no longer in the filter UI.
      filters.situations.delete('5v5');
      renderFilters();
      runQuery();
      return;
    }
    const plantBtn = e.target.closest('[data-adv-afterplant]');
    if (plantBtn) {
      filters.afterplant = !filters.afterplant;
      renderFilters();
      runQuery();
      return;
    }
    const decidedBtn = e.target.closest('[data-adv-decided]');
    if (decidedBtn) {
      const key = decidedBtn.dataset.advDecided;
      if (key !== 'mid' && key !== 'late') return;
      filters.decidedPhases.delete('early');
      if (filters.decidedPhases.has(key)) filters.decidedPhases.delete(key);
      else filters.decidedPhases.add(key);
      renderFilters();
      runQuery();
      return;
    }

    const chipEl = e.target.closest('[data-group]');
    if (!chipEl) return;
    const { group, value } = chipEl.dataset;
    if (group === 'teams' || group === 'players') {
      const set = filters[group];
      if (set.has(value)) set.delete(value);
      else set.add(value);
      if (group === 'teams') {
        teamSearch = '';
        if (!filters.teams.size) filters.wonByMode = '';
        // Situations need a single subject team; side and round types need one or more.
        if (filters.teams.size !== 1) filters.situations.clear();
        if (!filters.teams.size) {
          filters.side = '';
          clearRoundTypeFilters();
        }
      }
      if (group === 'players') playerSearch = '';
      renderFilters();
      runQuery();
      return;
    }
    if (group === 'roundOwn' || group === 'roundOpp') {
      const set = filters[group];
      if (set.has(value)) set.delete(value);
      else set.add(value);
      if (group === 'roundOwn') {
        roundOwnSearch = '';
        roundOwnMenuOpen = false;
      } else {
        roundOppSearch = '';
        roundOppMenuOpen = false;
      }
      renderFilters();
      runQuery();
    }
  });

  document.addEventListener('click', (e) => {
    const inRoundOwn = e.target.closest?.('#rp-round-own-typeahead');
    const inRoundOpp = e.target.closest?.('#rp-round-opp-typeahead');
    if (!inRoundOwn && (roundOwnMenuOpen || roundOwnSearch.trim())) {
      roundOwnMenuOpen = false;
      roundOwnSearch = '';
      const ownInput = filtersEl?.querySelector('#rp-round-own-search');
      if (ownInput) ownInput.value = '';
      refreshTypeaheadMenu('roundOwn');
    }
    if (!inRoundOpp && (roundOppMenuOpen || roundOppSearch.trim())) {
      roundOppMenuOpen = false;
      roundOppSearch = '';
      const oppInput = filtersEl?.querySelector('#rp-round-opp-search');
      if (oppInput) oppInput.value = '';
      refreshTypeaheadMenu('roundOpp');
    }

    if (!mapMenuOpen) return;
    if (e.target.closest?.('#rp-map-multi')) return;
    mapMenuOpen = false;
    const multi = filtersEl?.querySelector('#rp-map-multi');
    if (!multi) return;
    multi.classList.remove('open');
    const menu = multi.querySelector('.rp-multi-menu');
    if (menu) menu.hidden = true;
    multi.querySelector('#rp-map-toggle')?.setAttribute('aria-expanded', 'false');
    multi.closest('.rp-filter-group')?.classList.remove('menu-open');
  });

  // ---- query + results ----------------------------------------------------

  function expandClusterKeys(keys) {
    const out = new Set();
    for (const key of keys) {
      const cluster = teamClustersByKey.get(key);
      if (cluster) for (const id of cluster.shortIds) out.add(id);
      else out.add(key);
    }
    return [...out];
  }

  function currentQuery() {
    const teams = expandClusterKeys(filters.teams);
    return {
      maps: [...filters.maps],
      teams,
      players: [...filters.players],
      wonByMode: teams.length && filters.wonByMode ? filters.wonByMode : undefined,
      econA: Number.isFinite(filters.econA) ? filters.econA : undefined,
      econB: Number.isFinite(filters.econB) ? filters.econB : undefined,
      hasAwpA: filters.hasAwpA || undefined,
      hasAwpB: filters.hasAwpB || undefined,
      econOrdered: teams.length ? true : undefined
    };
  }

  /**
   * Filters only a round's full meta can answer, one download per round.
   * Winner side and Side are not among them: the demo record already says
   * which side won each round and where both teams stood (applyRecordFilters).
   */
  function needsMetaFilters() {
    return Boolean(
      filters.situations.size ||
        filters.afterplant ||
        filters.decidedPhases.size ||
        filters.roundOwn.size ||
        filters.roundOpp.size
    );
  }

  function needsRoundTypeFilters() {
    return Boolean(filters.roundOwn.size || filters.roundOpp.size);
  }

  function hasActiveFilters() {
    return Boolean(
      filters.libraryScope !== 'public' ||
        filters.tags.size ||
        filters.maps.size ||
        filters.teams.size ||
        filters.players.size ||
        filters.wonByMode ||
        filters.winnerSide ||
        dominanceActive() ||
        Number.isFinite(filters.econA) ||
        Number.isFinite(filters.econB) ||
        filters.hasAwpA ||
        filters.hasAwpB ||
        filters.side ||
        filters.situations.size ||
        filters.afterplant ||
        filters.decidedPhases.size ||
        filters.roundOwn.size ||
        filters.roundOpp.size ||
        hasRankFilter(filters)
    );
  }

  /**
   * Load round-library tags from the stats index for the demos in `list`.
   * Tags are not on round meta — they ride on the compact stats rows.
   */
  async function ensureRoundTags(list) {
    if (!needsRoundTypeFilters()) return;
    const demoIds = [
      ...new Set(
        (list || [])
          .map((r) => r.demoId || splitStoredName(r.file)?.demoId)
          .filter(Boolean)
      )
    ];
    if (!demoIds.length) {
      roundTagByFile = new Map();
      return;
    }
    const token = ++roundTagToken;
    try {
      // Round tags only (row.rl), for the library's round chips.
      const payload = await getStatsPayload(demoIds, { columns: 'roundLibrary' });
      if (token !== roundTagToken) return;
      const next = new Map();
      for (const d of payload?.demos || []) {
        for (const row of d.rounds || []) {
          if (!row?.f || !row.rl) continue;
          next.set(row.f, {
            t: (row.rl.t || []).map((x) => x.k).filter(Boolean),
            ct: (row.rl.ct || []).map((x) => x.k).filter(Boolean)
          });
        }
      }
      roundTagByFile = next;
    } catch {
      if (token === roundTagToken) roundTagByFile = new Map();
    }
  }

  function roundKeysOnSide(tags, side) {
    if (!tags) return [];
    return side === 'CT' ? tags.ct || [] : tags.t || [];
  }

  function roundHasAnyKey(keys, wanted) {
    if (!wanted.size) return true;
    for (const k of wanted) if (keys.includes(k)) return true;
    return false;
  }

  function shortTeamId(value) {
    if (!value) return '';
    if (typeof value === 'string') return value.toLowerCase();
    return String(value.id || value.shortId || '').toLowerCase();
  }

  /** Selected cluster short-ids when exactly one team is picked (for side/situation). */
  function focusTeamIds() {
    if (filters.teams.size !== 1) return new Set();
    const key = [...filters.teams][0];
    const cluster = teamClustersByKey.get(key);
    if (cluster) return new Set([...cluster.shortIds].map((id) => String(id).toLowerCase()));
    return new Set([String(key).toLowerCase()]);
  }

  function focusTeamIndex(meta, listRound, focusIds) {
    if (!focusIds.size || !meta) return 0;
    const t1 = String(listRound?.team1 || shortTeamId(meta.team1) || '').toLowerCase();
    const t2 = String(listRound?.team2 || shortTeamId(meta.team2) || '').toLowerCase();
    if (focusIds.has(t1)) return 1;
    if (focusIds.has(t2)) return 2;
    return 0;
  }

  function sideForIndex(meta, idx) {
    if (idx === 1 && (meta.team1Side === 'T' || meta.team1Side === 'CT')) return meta.team1Side;
    if (idx === 2 && (meta.team2Side === 'T' || meta.team2Side === 'CT')) return meta.team2Side;
    if (idx === 1 && (meta.team2Side === 'T' || meta.team2Side === 'CT')) {
      return meta.team2Side === 'T' ? 'CT' : 'T';
    }
    if (idx === 2 && (meta.team1Side === 'T' || meta.team1Side === 'CT')) {
      return meta.team1Side === 'T' ? 'CT' : 'T';
    }
    const round = Number(meta.round) || Number(meta.roundNum) || 1;
    const team1IsT = round <= 12;
    if (idx === 1) return team1IsT ? 'T' : 'CT';
    if (idx === 2) return team1IsT ? 'CT' : 'T';
    return '';
  }

  function isAfterplantMeta(meta) {
    if (!meta) return false;
    if (meta.plantTick != null && Number.isFinite(meta.plantTick)) return true;
    return (meta.events?.bomb || []).some((b) => b.type === 'planted');
  }

  /** A round's own entry in its demo's record, or null when the record is not loaded. */
  function recordRound(r) {
    const { stem, demoId } = splitStoredName(r?.file || '');
    const d = demoById(r?.demoId || demoId);
    if (!d) return null;
    let byStem = recordRoundIndex.get(d);
    if (!byStem) {
      byStem = new Map();
      for (const x of d.rounds || []) {
        const key = splitStoredName(x.file || x.id || '').stem;
        if (key) byStem.set(key, x);
      }
      recordRoundIndex.set(d, byStem);
    }
    return byStem.get(stem) || null;
  }

  /**
   * Winner side, and Side for a picked team, as one round answers them:
   * true, false, or null when what it carries cannot tell (a record from
   * before those fields, or a round's meta that lacks them).
   */
  function sideFiltersPass(src, listRound) {
    if (!src) return null;
    if (filters.winnerSide) {
      let won = src.winnerSide === 'T' || src.winnerSide === 'CT' ? src.winnerSide : '';
      if (!won && (src.team1Side === 'T' || src.team1Side === 'CT') && (src.winner === 1 || src.winner === 2)) {
        won = src.winner === 1 ? src.team1Side : src.team1Side === 'T' ? 'CT' : 'T';
      }
      if (!won) return null;
      if (won !== filters.winnerSide) return false;
    }
    const focus = focusTeamIds();
    if (filters.side && focus.size) {
      const idx = focusTeamIndex(src, listRound, focus);
      if (idx) {
        const side = idx === 1 ? src.team1Side : src.team2Side;
        if (side !== 'T' && side !== 'CT') return null;
        if (side !== filters.side) return false;
      }
    }
    return true;
  }

  /** Rounds that pass Winner side and Side by their records alone, and the ones a record cannot answer. */
  function recordFilter(list) {
    const kept = [];
    const unknown = [];
    if (!filters.winnerSide && !filters.side) return { kept: list, unknown };
    for (const r of list) {
      const pass = sideFiltersPass(recordRound(r), r);
      if (pass === true) kept.push(r);
      else if (pass === null) unknown.push(r);
    }
    return { kept, unknown };
  }

  /**
   * Winner side and Side, answered by the demo records with no download. Only
   * rounds whose record predates those fields fetch their meta.
   */
  async function applyRecordFilters(list, token) {
    const { kept, unknown } = recordFilter(list);
    if (!unknown.length) return kept;
    const extra = new Set();
    let i = 0;
    let done = 0;
    setQueryStatus(`Reading round sides: 0 of ${unknown.length}`);
    async function worker() {
      while (i < unknown.length) {
        if (token !== queryToken) return;
        const r = unknown[i++];
        const meta = await getCachedRoundMeta(r.file);
        if (token !== queryToken) return;
        if (sideFiltersPass(meta, r) === true) extra.add(r.file);
        done++;
        setQueryStatus(`Reading round sides: ${done} of ${unknown.length}`);
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, unknown.length) }, () => worker()));
    setQueryStatus('');
    const keep = new Set([...kept.map((r) => r.file), ...extra]);
    return list.filter((r) => keep.has(r.file));
  }

  /**
   * What can be shown before the server phase. Null while any filter still
   * waits on a download: showing those rounds now would list rounds the
   * filter is about to drop, under a count that has not moved.
   */
  function paintableNow(list) {
    if (needsMetaFilters()) return null;
    const { kept, unknown } = recordFilter(list);
    if (unknown.length) return null;
    return knownDominance(kept);
  }

  function matchesAdvancedMeta(meta, listRound) {
    if (!needsMetaFilters()) return true;
    if (!meta) return false;

    const focusIds = focusTeamIds();
    const idx = focusTeamIndex(meta, listRound, focusIds);

    if (filters.side && idx) {
      // With a focused team, side means "that team is T/CT this round".
      // Without a team, side only names which absolute tags round-types use.
      if (sideForIndex(meta, idx) !== filters.side) return false;
    }
    if (filters.situations.size) {
      if (!idx) return false;
      const sit = openingSituation(meta, idx);
      if (!sit || !filters.situations.has(sit)) return false;
    }
    if (filters.afterplant && !isAfterplantMeta(meta)) return false;
    // The round's own winner side (round_end + team sides), not the half rule
    // the name implies: that misreads about one second-half round in twenty.
    if (filters.winnerSide && winningSide(meta) !== filters.winnerSide) return false;
    if (filters.decidedPhases.size) {
      const d = findRoundDecided(meta);
      if (!d || !filters.decidedPhases.has(d.phase)) return false;
    }
    if (needsRoundTypeFilters()) {
      // Absolute T/CT tags on the stats row. Subject side is the filter side.
      // No team required: "T rounds: Long pop" matches any round whose T side
      // ran that call.
      const ownSide = filters.side === 'CT' ? 'CT' : filters.side === 'T' ? 'T' : '';
      if (ownSide !== 'T' && ownSide !== 'CT') return false;
      const oppSide = ownSide === 'T' ? 'CT' : 'T';
      const tags = roundTagByFile?.get(listRound?.file) || null;
      if (!tags) return false;
      if (!roundHasAnyKey(roundKeysOnSide(tags, ownSide), filters.roundOwn)) return false;
      if (!roundHasAnyKey(roundKeysOnSide(tags, oppSide), filters.roundOpp)) return false;
    }
    return true;
  }

  async function getCachedRoundMeta(file) {
    if (!file) return null;
    if (roundMetaCache.has(file)) return roundMetaCache.get(file);
    try {
      const meta = await fetchRoundMeta(file);
      roundMetaCache.set(file, meta || null);
      return meta || null;
    } catch {
      roundMetaCache.set(file, null);
      return null;
    }
  }


  /** Whose dominance a round is read by: the picked team's side, else the Side filter, else the winner. */
  function dominanceOf(file) {
    const d = dominanceByFile.get(file);
    if (!d) return null;
    const focus = focusTeamIds();
    let side = '';
    if (focus.size) {
      if (focus.has(String(d.teams?.T || '').toLowerCase())) side = 'T';
      else if (focus.has(String(d.teams?.CT || '').toLowerCase())) side = 'CT';
    }
    if (!side) side = filters.side === 'T' || filters.side === 'CT' ? filters.side : d.winner;
    const v = d[side];
    return Number.isFinite(v) ? v : null;
  }

  function withinDominance(file) {
    const v = dominanceOf(file);
    return v != null && v >= filters.dominanceMin && v <= filters.dominanceMax;
  }

  /** With Dominance on, the rounds already read can be shown; null while any is still unread. */
  function knownDominance(list) {
    if (!dominanceActive()) return list;
    if (list.some((r) => r.file && !dominanceByFile.has(r.file))) return null;
    return list.filter((r) => withinDominance(r.file));
  }

  /**
   * Keep rounds inside the Dominance range, asking the server for the ones not
   * read yet. A read that fails keeps nothing and says why: letting every round
   * through would look exactly like a filter that matched them all.
   */
  async function applyDominanceFilter(list, token) {
    dominanceError = '';
    const missing = list.map((r) => r.file).filter((f) => f && !dominanceByFile.has(f));
    if (missing.length) {
      setQueryStatus(`Reading dominance: 0 of ${missing.length} rounds`);
      let got;
      try {
        got = await fetchRoundDominance(missing, {
          onProgress: (done, total) => {
            if (token === queryToken) setQueryStatus(`Reading dominance: ${done} of ${total} rounds`);
          }
        });
      } catch (err) {
        dominanceError = `Dominance could not be read: ${err.message || 'the server did not answer'}.`;
        setQueryStatus('');
        return [];
      }
      if (token !== queryToken) return list;
      if (!got) {
        dominanceError =
          'Dominance could not be read: the aim4 server this page talks to does not have it yet (it runs an older version than the page). It works once that server runs the latest update.';
        setQueryStatus('');
        return [];
      }
      for (const f of missing) dominanceByFile.set(f, got.get(f) || null);
    }
    setQueryStatus('');
    return list.filter((r) => withinDominance(r.file));
  }

  /** Load metas with limited concurrency, then keep rounds that pass advanced filters. */
  async function applyAdvancedMetaFilters(list, token) {
    if (!needsMetaFilters()) return list;
    const out = [];
    const concurrency = 6;
    let i = 0;
    let done = 0;
    async function worker() {
      while (i < list.length) {
        if (token !== queryToken) return;
        const idx = i++;
        const r = list[idx];
        const meta = await getCachedRoundMeta(r.file);
        if (token !== queryToken) return;
        if (matchesAdvancedMeta(meta, r)) out.push(r);
        done++;
        setQueryStatus(`Applying advanced filters: ${done} of ${list.length} rounds`);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, () => worker()));
    if (token !== queryToken) return list;
    // Preserve original order
    const keep = new Set(out.map((r) => r.file));
    return list.filter((r) => keep.has(r.file));
  }

  /**
   * Filter rounds from demo records. Empty query ⇒ every round. demoId is taken
   * from the parent demo so rows never orphan when the "~id" suffix is missing.
   */
  function filterLibraryRounds(query) {
    const out = [];
    const matches = compileQuery(query);
    for (const d of scopedDemos()) {
      for (const r of d.rounds || []) {
        const file = r.file || (r.id && d.id ? `${r.id}~${d.id}` : '');
        if (!file && !r.id) continue;
        const stem = file ? splitStoredName(file).stem : r.id;
        const parsed = parseRoundId(stem) || parseRoundId(r.id);
        const meta = parsed || {
          id: r.id || stem,
          team1: d.team1?.id,
          team2: d.team2?.id,
          winner: r.winner,
          econ1: r.econ1,
          econ2: r.econ2,
          map: d.map,
          round: r.round,
          players: []
        };
        if (!matches(meta)) continue;
        out.push({ ...meta, demoId: d.id, file: file || meta.id });
      }
    }
    return out;
  }

  let queryToken = 0;
  /** How long a filter burst may keep coalescing before the server is asked. */
  const QUERY_DEBOUNCE_MS = 250;
  async function runQuery() {
    const token = ++queryToken;
    if (hasRankFilter(filters)) await fetchVrsRanks().catch(() => {});
    const query = currentQuery();
    const switchingWindow = hasActiveFilters() !== libraryFull;
    // Spinner first so the sidebar can take a click while the library scan runs.
    // Load more is the exception: it only appends, so the rows already on
    // screen stay correct and are worth more than a spinner.
    // A filter that still needs the full library (or a clear that needs the
    // first page back) must not paint the incomplete window.
    if (resultEl) {
      resultEl.setAttribute('aria-busy', 'true');
      if (!loadingMoreDemos) resultEl.innerHTML = spinnerHtml('Updating…');
    }
    await yieldToPaint();
    if (token !== queryToken) return;
    if (!switchingWindow) {
      // Filter against the demo index immediately so an empty filter always
      // shows every round, even if the rounds API is slow or empty. With
      // Dominance on, rounds not read yet wait for the server phase below
      // rather than showing as matches.
      const now = paintableNow(filterLibraryRounds(query));
      if (now) {
        rounds = now;
        setQueryStatus('');
        renderResults();
        resultEl?.removeAttribute('aria-busy');
      }
    }

    // Coalesce filter bursts. The paint above already reflects the new filter
    // against the loaded page; the server phase below is the expensive half
    // (a library-wide rounds collector plus record fetches), and every
    // sidebar toggle lands here undebounced. Wait a beat and let a newer
    // call take over before going to the network.
    await new Promise((resolve) => setTimeout(resolve, QUERY_DEBOUNCE_MS));
    if (token !== queryToken) return;

    try {
      if (hasActiveFilters() !== libraryFull) {
        setQueryStatus('Loading demos…');
        await loadLibraryWindow();
        if (token !== queryToken) return;
        if (hasActiveFilters() !== libraryFull) return;
        setQueryStatus('');
      }
      rounds = filterLibraryRounds(query);
      const now = switchingWindow ? paintableNow(rounds) : null;
      if (now) {
        rounds = now;
        setQueryStatus('');
        renderResults();
        resultEl?.removeAttribute('aria-busy');
      }

      const [res, playlists] = await Promise.all([
        findRounds(query).catch(() => null),
        fetchPlaylists().catch(() => [])
      ]);
      if (token !== queryToken) return;
      const wide = libraryWideFilters();
      // Default: keep results on the loaded demo page. Team/player filters
      // search the whole library via the rounds collector.
      const loadedIds = new Set(demos.map((d) => d.id));
      const fromApi = (res?.rounds || []).filter((r) => {
        if (wide) return true;
        const id = r.demoId || splitStoredName(r.file)?.demoId;
        return id && loadedIds.has(id);
      });
      if (wide && fromApi.length) {
        rounds = fromApi;
      } else if (fromApi.length > rounds.length) {
        rounds = fromApi;
      } else if (!rounds.length && fromApi.length) {
        rounds = fromApi;
      } else if (!rounds.length) {
        const names = scopedDemos().flatMap((d) => (d.rounds || []).map((r) => r.file).filter(Boolean));
        rounds = collectRounds(names, query);
      }

      // Wide filters can surface demos outside the loaded page — pull their
      // records so heads show real names / scores / dates instead of short ids.
      // Scope filtering also needs owner/visibility on every round's demo.
      if (rounds.length) {
        await ensureDemosForRounds(rounds);
        if (token !== queryToken) return;
      }
      rounds = rounds.filter(roundMatchesScope);
      if (token !== queryToken) return;

      rounds = await applyRecordFilters(rounds, token);
      if (token !== queryToken) return;

      if (needsMetaFilters()) {
        if (needsRoundTypeFilters()) {
          setQueryStatus('Loading round types…');
          await ensureRoundTags(rounds);
          if (token !== queryToken) return;
        }
        setQueryStatus('Applying advanced filters…');
        rounds = await applyAdvancedMetaFilters(rounds, token);
        if (token !== queryToken) return;
        setQueryStatus('');
      }

      dominanceError = '';
      if (dominanceActive()) {
        const kept = await applyDominanceFilter(rounds, token);
        if (token !== queryToken) return;
        rounds = kept;
      }

      notedFiles = new Set(res?.noted || []);
      bookmarkedFiles = new Set();
      for (const pl of playlists || []) {
        for (const f of pl.rounds || []) bookmarkedFiles.add(f);
      }
      // Drop selections that filters removed from the current result set.
      const visibleFiles = new Set(rounds.map((r) => r.file));
      selectedFiles = new Set([...selectedFiles].filter((f) => visibleFiles.has(f)));
      renderResults();
    } catch (err) {
      const msg = formatApiError(err).message || err.message || 'Could not load demos.';
      setStatus(msg, true);
      if (resultEl && resultEl.getAttribute('aria-busy') === 'true') {
        resultEl.innerHTML = `<p class="view-empty">Could not load demos. ${escapeHtml(msg)}</p>
          <button type="button" class="btn btn-sm" data-rp-retry-load>Retry</button>`;
        resultEl.querySelector('[data-rp-retry-load]')?.addEventListener('click', () => refresh());
        resultEl.removeAttribute('aria-busy');
      }
    }
  }

  // Indexed lazily off the current `demos` array. Scope filtering asks for a
  // demo per round in the result set, and a linear scan of a few thousand
  // loaded records per round was millions of compares per filter change. The
  // array is replaced (never mutated in place) whenever the listing changes,
  // so identity is the cache key.
  let demoIndexSource = null;
  let demoIndexMap = new Map();
  function demoById(id) {
    if (!id) return null;
    if (demoIndexSource !== demos) {
      demoIndexMap = new Map(demos.map((d) => [d.id, d]));
      demoIndexSource = demos;
    }
    return demoIndexMap.get(id) || extraDemos.get(id) || null;
  }

  /** Fetch demo records missing from the current page (and extra cache). */
  async function ensureDemosForRounds(list) {
    const missing = [];
    const seen = new Set();
    for (const r of list || []) {
      const id = r.demoId || splitStoredName(r.file)?.demoId;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (!demoById(id)) missing.push(id);
    }
    if (!missing.length) return;
    // One batched request. A library-wide filter surfaces rounds from up to a
    // couple of hundred demos outside the loaded page; fetching each record
    // individually saturated the browser's six connections and nothing
    // rendered until the last one landed.
    try {
      for (const demo of await fetchDemosByIds(missing)) {
        if (demo?.id) extraDemos.set(demo.id, demo);
      }
      return;
    } catch {
      /* older server without ?ids= — fall through to per-demo below */
    }
    await Promise.all(
      missing.map(async (id) => {
        try {
          const res = await fetchDemo(id);
          if (res?.demo?.id) extraDemos.set(res.demo.id, res.demo);
        } catch {
          /* header stays degraded for that demo */
        }
      })
    );
  }

  function teamName(demo, team, shortId) {
    if (team === 1) return demo?.team1?.name || shortId || 'Team 1';
    return demo?.team2?.name || shortId || 'Team 2';
  }

  /**
   * Names + score for a demo row. One team in the filter pins that team to
   * the left and flips the score with it; otherwise home/away stays as stored.
   */
  function demoMatchSides(d, sample) {
    const left = {
      id: d?.team1?.id || sample?.team1,
      name: teamName(d, 1, sample?.team1)
    };
    const right = {
      id: d?.team2?.id || sample?.team2,
      name: teamName(d, 2, sample?.team2)
    };
    const ready = Boolean(d) && (d.status || 'ready') === 'ready';
    const scoreLeft = ready ? Number(d?.score?.team1) || 0 : NaN;
    const scoreRight = ready ? Number(d?.score?.team2) || 0 : NaN;
    let focusIds = [];
    let focusName = '';
    if (filters.teams.size === 1) {
      const key = [...filters.teams][0];
      const cluster = teamClustersByKey.get(key);
      focusIds = cluster?.shortIds || [key];
      focusName = cluster?.name || '';
    }
    const oriented = orientMatchSides({
      left,
      right,
      scoreLeft,
      scoreRight,
      focusIds,
      focusName
    });
    return {
      t1: oriented.left.name || 'Team 1',
      t2: oriented.right.name || 'Team 2',
      id1: oriented.left.id,
      id2: oriented.right.id,
      score: ready ? formatMatchScore(oriented.scoreLeft, oriented.scoreRight, '0 - 0') : '…'
    };
  }

  function groupRoundsByDemo(list) {
    const groups = new Map();
    for (const r of list) {
      const key = r.demoId || '_';
      let g = groups.get(key);
      if (!g) {
        g = { demoId: key, demo: demoById(key), rounds: [] };
        groups.set(key, g);
      }
      g.rounds.push(r);
    }
    for (const g of groups.values()) {
      g.rounds.sort((a, b) => (a.round || 0) - (b.round || 0));
    }
    // Newest demos first when we know upload time.
    return [...groups.values()].sort((a, b) => {
      const ta = a.demo?.uploadedAt || a.demo?.parsedAt || 0;
      const tb = b.demo?.uploadedAt || b.demo?.parsedAt || 0;
      return tb - ta;
    });
  }

  /**
   * Which of a match's two teams the table reads as "the team": the picked
   * team when one is picked and plays in it, else team 1.
   */
  function tableTeamIndex(sample) {
    const focus = focusTeamIds();
    return sample && focus.size && focusTeamIndex(sample, sample, focus) === 2 ? 2 : 1;
  }

  /** Column heads of a match's round table. */
  function roundTableHeadHtml(demo, sample) {
    const own = tableTeamIndex(sample);
    const opp = own === 1 ? 2 : 1;
    const ownName = teamName(demo, own, own === 1 ? sample?.team1 : sample?.team2);
    const oppName = teamName(demo, opp, opp === 1 ? sample?.team1 : sample?.team2);
    return `<div class="rp-round-thead" aria-hidden="true">
      <span></span>
      <span>Round</span>
      <span>Winner</span>
      <span>Dominance</span>
      <span class="rp-th-team" title="${escapeHtml(ownName)}">${escapeHtml(ownName)}</span>
      <span class="rp-th-team" title="${escapeHtml(oppName)}">${escapeHtml(oppName)}</span>
      <span>Round type</span>
      <span></span>
      <span></span>
    </div>`;
  }

  /** Dominance as a bolt and a number; empty while it is read. */
  function roundDomCellHtml(file) {
    if (!dominanceByFile.has(file)) return '<span class="rp-round-dom-cell is-loading"></span>';
    const v = dominanceOf(file);
    if (v == null) return '<span class="rp-round-dom-cell is-none">-</span>';
    return `<span class="rp-round-dom-cell" title="Dominance">${mbIcon('dominance', 16)}<span class="rp-dom-val">${Math.round(
      v
    )}</span></span>`;
  }

  /**
   * Every round type a round earned. A call both sides carry ("All B hits")
   * is written once in plain text; the rest are coloured by the side that ran
   * them, T first. "Default / Other" is left out: it only says nothing else
   * matched.
   */
  function roundTypesCellHtml(r, demo) {
    const file = r.file;
    const map = demo?.map || r.map || '';
    if (!roundTypesByFile.has(file)) {
      return hasRoundLibrary(map)
        ? '<span class="rp-round-types is-loading"></span>'
        : '<span class="rp-round-types is-none">-</span>';
    }
    const tags = roundTypesByFile.get(file);
    const labelsOf = (side) => {
      const names = new Map(roundTypeRows(map, side).map((row) => [row.key, row.label]));
      const out = [];
      for (const k of roundKeysOnSide(tags, side)) {
        if (!k || k === 'default') continue;
        const label = names.get(k) || k;
        if (!out.includes(label)) out.push(label);
      }
      return out;
    };
    const t = labelsOf('T');
    const ct = labelsOf('CT');
    const items = [
      ...t.map((label) => [label, ct.includes(label) ? 'both' : 't']),
      ...ct.filter((label) => !t.includes(label)).map((label) => [label, 'ct'])
    ];
    if (!items.length) return '<span class="rp-round-types is-none">-</span>';
    const html = items
      .map(([label, side]) => `<span class="rp-round-type side-${side}">${escapeHtml(label)}</span>`)
      .join('');
    return `<span class="rp-round-types" title="${escapeHtml(items.map(([label]) => label).join(', '))}">${html}</span>`;
  }

  function roundRowHtml(r, demo) {
    const selected = selectedFiles.has(r.file);
    const side = winningSide(r);
    const winTeam = r.winner === 1 ? 1 : 2;
    const winnerName = teamName(demo, winTeam, winTeam === 1 ? r.team1 : r.team2);
    const own = tableTeamIndex(r);
    const ownEcon = own === 1 ? r.econ1 : r.econ2;
    const oppEcon = own === 1 ? r.econ2 : r.econ1;
    const file = escapeHtml(r.file);
    const marks = [];
    if (notedFiles.has(r.file)) {
      marks.push(
        `<span class="rp-round-mark note" title="Has a note">${svgIcon(commentsIcon)}</span>`
      );
    }
    if (bookmarkedFiles.has(r.file)) {
      marks.push(
        `<span class="rp-round-mark bookmark" title="In a playlist">${svgIcon(bookmarkIcon)}</span>`
      );
    }
    return `
      <div class="rp-round-row${selected ? ' selected' : ''} side-${side.toLowerCase()}" role="button" tabindex="0"
        data-file="${file}" aria-pressed="${selected ? 'true' : 'false'}">
        <span class="rp-round-check">${mbIcon(selected ? 'check-circle' : 'add', 18)}</span>
        <span class="rp-round-num">${r.round}</span>
        <span class="rp-round-winner" title="Winner">
          <span class="rp-winner-side side-${side.toLowerCase()}">${side}</span>
          <span class="rp-winner-name">${escapeHtml(winnerName)}</span>
        </span>
        ${roundDomCellHtml(r.file)}
        <span class="rp-econ">${escapeHtml(economyLabel(ownEcon))}</span>
        <span class="rp-econ">${escapeHtml(economyLabel(oppEcon))}</span>
        ${roundTypesCellHtml(r, demo)}
        <span class="rp-round-marks">${marks.join('')}</span>
        <a class="rp-round-play" data-open-round="${file}" href="${escapeHtml(
          viewerHref({ file: r.file })
        )}" title="Play this round" aria-label="Play round ${r.round}">${playIconHtml()}</a>
      </div>`;
  }

  /**
   * Round types of the open matches, read from the stats rows (row.rl), one
   * request per match not read yet; the list is drawn again when they arrive.
   */
  const roundTypesByFile = new Map();
  const roundTypesDemos = new Set();
  function fillOpenRoundTypes(groups) {
    const want = [];
    for (const g of groups) {
      if (!expandedDemos.has(g.demoId) || roundTypesDemos.has(g.demoId)) continue;
      const map = g.demo?.map || g.rounds?.[0]?.map || '';
      if (!hasRoundLibrary(map)) continue;
      want.push(g);
    }
    if (!want.length) return;
    for (const g of want) roundTypesDemos.add(g.demoId);
    getStatsPayload(
      want.map((g) => g.demoId),
      { columns: 'roundLibrary' }
    )
      .then((payload) => {
        for (const d of payload?.demos || []) {
          for (const row of d.rounds || []) {
            if (!row?.f) continue;
            roundTypesByFile.set(row.f, {
              t: (row.rl?.t || []).map((x) => x.k).filter(Boolean),
              ct: (row.rl?.ct || []).map((x) => x.k).filter(Boolean)
            });
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        // Rounds the payload did not carry read as "no type", not "loading".
        for (const g of want) {
          for (const r of g.rounds || []) {
            if (r.file && !roundTypesByFile.has(r.file)) roundTypesByFile.set(r.file, null);
          }
        }
        renderResults();
      });
  }

  /**
   * An open match shows every round's dominance, so read the ones not known
   * yet for the open matches and draw the list again once they arrive.
   */
  const dominancePending = new Set();
  function fillOpenDominance(groups) {
    const want = [];
    for (const g of groups) {
      if (!expandedDemos.has(g.demoId)) continue;
      for (const r of g.rounds || []) {
        if (r.file && !dominanceByFile.has(r.file) && !dominancePending.has(r.file)) want.push(r.file);
      }
    }
    if (!want.length) return;
    for (const f of want) dominancePending.add(f);
    fetchRoundDominance(want)
      .then((got) => {
        for (const f of want) dominanceByFile.set(f, got?.get(f) || null);
      })
      .catch(() => {
        for (const f of want) dominanceByFile.set(f, null);
      })
      .finally(() => {
        for (const f of want) dominancePending.delete(f);
        renderResults();
      });
  }

  function demoGroupHeadHtml(g) {
    const d = g.demo;
    const sample = g.rounds[0];
    const open = expandedDemos.has(g.demoId);
    const { t1, t2, id1, id2, score } = demoMatchSides(d, sample);
    const when = formatWhen(d?.uploadedAt || d?.parsedAt);
    const mapCode = d?.map || sample?.map || '';
    const mapName =
      d?.mapName || (mapCode ? MAPS[mapCode]?.name : '') || mapCode || '';
    const id = escapeHtml(g.demoId);

    return `
      <div class="rp-row rp-demo-head" data-toggle-demo="${id}" role="button" tabindex="0"
        aria-expanded="${open ? 'true' : 'false'}">
        ${rowMetaHtml(when, mapCode, mapName)}
        ${matchBlockHtml(t1, t2, score, { id1, id2 })}
        ${demoFactsHtml(d)}
        <div class="rp-row-actions">
          <button type="button" class="rp-btn-icon" data-demo-stats="${id}" title="Database for this match">${statsIconHtml()}</button>
          <button type="button" class="rp-btn-icon" data-demo-cuts="${id}" title="One player's kills or deaths"
            aria-haspopup="true">${dsIcon('player-cuts', { size: 18 })}</button>
          ${
            canManageDemo(d)
              ? `<button type="button" class="rp-btn-icon" data-rename="${id}" title="Rename teams">Aa</button>
          <button type="button" class="rp-btn-icon danger" data-delete="${id}" title="Delete">
            ${deleteIconHtml()}
          </button>`
              : ''
          }
          <a class="rp-btn-play" data-open="${id}" href="${demoHref(id)}" title="Replay">${playIconHtml()}</a>
        </div>
      </div>`;
  }

  function renderResults() {
    if (!resultEl) return;
    if (!demos.length && !demoTotal) {
      resultEl.innerHTML = `<p class="view-empty">No replays yet. Upload a ${PACKAGE_EXT} package (or a .dem).</p>`;
      return;
    }

    const roundsByFile = new Map(rounds.map((r) => [r.file, r]));
    const sortedDemos = scopedDemos().sort((a, b) => {
      const ta = a.uploadedAt || a.parsedAt || 0;
      const tb = b.uploadedAt || b.parsedAt || 0;
      return tb - ta;
    });

    /** Prefer the demo record's own file list so rounds never orphan by demoId. */
    function roundsForDemo(d) {
      const files = (d.rounds || []).map((r) => r.file).filter(Boolean);
      if (files.length) {
        return files.map((f) => roundsByFile.get(f)).filter(Boolean);
      }
      return rounds.filter((r) => r.demoId === d.id || r.file?.endsWith(`~${d.id}`));
    }

    function demoGroupBlock(g) {
      const d = g.demo;
      const demoRounds = g.rounds || [];
      if (!demoRounds.length) return '';
      const open = expandedDemos.has(g.demoId);
      const allSelected =
        demoRounds.length > 0 && demoRounds.every((r) => selectedFiles.has(r.file));
      return `
        <section class="rp-demo-group${open ? ' open' : ''}" data-demo="${escapeHtml(g.demoId)}">
          ${demoGroupHeadHtml(g)}
          <div class="rp-demo-rounds" ${open ? '' : 'hidden'}>
            <div class="rp-demo-rounds-tools">
              <button type="button" class="btn btn-sm rp-select-demo-rounds" data-select-demo="${escapeHtml(
                g.demoId
              )}">${mbIcon(allSelected ? 'cancel' : 'check-circle', 16)}<span>${
                allSelected ? 'Deselect all' : 'Select all'
              }</span></button>
              <span class="rp-demo-rounds-meta">${demoRounds.length} round${
                demoRounds.length === 1 ? '' : 's'
              }</span>
            </div>
            ${roundTableHeadHtml(d, demoRounds[0])}
            ${demoRounds.map((r) => roundRowHtml(r, d)).join('')}
          </div>
        </section>`;
    }

    const selCount = selectedFiles.size;
    const picked = rounds.filter((r) => selectedFiles.has(r.file));
    const analyze = analyzerGate(picked);
    const loadLabel = selCount ? `Load rounds (${selCount})` : 'Load rounds';
    const analyzeLabel = selCount ? `Analyzer (${selCount})` : 'Analyzer';
    const analyzeTitle = analyze.ok
      ? analyze.needsTeamPick
        ? 'Open Analyzer (pick a team inside)'
        : 'Open Analyzer overlay'
      : analyze.reason || 'Select rounds from one map that share a team';
    const allMatchingSelected =
      rounds.length > 0 && rounds.every((r) => selectedFiles.has(r.file));
    const selectAllBtn =
      rounds.length && !allMatchingSelected
        ? `<button type="button" class="btn btn-sm" id="rp-select-all" title="Select every round that matches these filters">${mbIcon('check-circle', 16)}<span>Select all</span></button>`
        : '';
    const deselectBtn = selCount
      ? `<button type="button" class="btn btn-sm" id="rp-deselect-all" title="Clear the current selection">${mbIcon('cancel', 16)}<span>Deselect all</span></button>`
      : '';
    const filtered = hasActiveFilters();
    const shownStored = Math.min(libraryLimit, demoTotal);
    const loadMoreBtn =
      !filtered && demoHasMore
        ? `<button type="button" class="btn btn-sm rp-load-more" data-load-more-demos${
            loadingMoreDemos ? ' disabled' : ''
          }>${mbIcon('add', 16)}<span class="rp-load-more-label">${loadingMoreDemos ? 'Loading…' : 'Load more'}</span></button>`
        : '';
    const head =
      rounds.length || selCount
        ? `<div class="rp-result-head">
        <span class="rp-result-count">${rounds.length} round${rounds.length === 1 ? '' : 's'} match</span>
        <span class="rp-result-bulk">${selectAllBtn}${deselectBtn}</span>
        <div class="rp-result-actions">
          <button type="button" class="btn btn-sm" id="rp-stats-selected" title="${escapeHtml(
            selCount ? `Database for the ${selCount} selected round${selCount === 1 ? '' : 's'}` : 'Open Database for every round that matches these filters'
          )}">${mbIcon('database', 16)}<span>Database${selCount ? ` (${selCount})` : ''}</span></button>
          <button type="button" class="btn btn-sm primary" id="rp-load-rounds" ${
            selCount ? '' : 'disabled'
          }>${mbIcon('play', 16)}<span>${loadLabel}</span></button>
          <button type="button" class="btn btn-sm rp-btn-analyzer" id="rp-analyzer" ${
            analyze.ok ? '' : 'disabled'
          } title="${escapeHtml(analyzeTitle)}">${mbIcon('pf-antistrat', 16)}<span>${analyzeLabel}</span></button>
          ${loadMoreBtn}
        </div>
      </div>`
        : '';

    const wide = libraryWideFilters();
    const shownGroups = [];
    const demoBlocks = wide
      ? groupRoundsByDemo(rounds)
          .map((g) => (shownGroups.push(g), demoGroupBlock(g)))
          .filter(Boolean)
          .join('')
      : sortedDemos
          .map((d) => {
            const status = d.status || 'ready';
            if (status !== 'ready') return filtered ? '' : demoRow(d);
            const demoRounds = roundsForDemo(d);
            if (!demoRounds.length) return '';
            const g = { demoId: d.id, demo: d, rounds: demoRounds };
            shownGroups.push(g);
            return demoGroupBlock(g);
          })
          .filter(Boolean)
          .join('');

    const pageFoot =
      !filtered && demoTotal > 0
        ? `<div class="rp-library-page">
        <span class="rp-library-page-count">Showing ${shownStored} of ${demoTotal} demo${
          demoTotal === 1 ? '' : 's'
        }</span>
        ${loadMoreBtn}
      </div>`
        : '';

    resultEl.innerHTML = `
      ${head}
      <div class="rp-demo-groups rp-list">
        ${
          demoBlocks ||
          `<p class="view-empty">${
            dominanceError
              ? escapeHtml(dominanceError)
              : hasActiveFilters()
                ? 'No demos match these filters.'
                : 'No replays yet. Upload a package (or a .dem).'
          }</p>`
        }
      </div>
      ${demoBlocks ? pageFoot : ''}`;

    fillOpenDominance(shownGroups);
    fillOpenRoundTypes(shownGroups);

    resultEl.querySelectorAll('[data-load-more-demos]').forEach((btn) => {
      btn.addEventListener('click', () => loadMoreDemos());
    });

    resultEl.querySelector('#rp-select-all')?.addEventListener('click', () => {
      selectedFiles = new Set(rounds.map((r) => r.file).filter(Boolean));
      renderResults();
    });
    resultEl.querySelector('#rp-deselect-all')?.addEventListener('click', () => {
      selectedFiles = new Set();
      renderResults();
    });
    resultEl.querySelector('#rp-stats-selected')?.addEventListener('click', () => {
      // Selected rounds when there are any, otherwise whatever the filters left.
      const list = picked.length ? picked : rounds;
      const files = list.map((r) => r.file);
      const demoIds = [...new Set(list.map((r) => r.demoId || splitStoredName(r.file)?.demoId).filter(Boolean))];
      showStats({
        files,
        demos: demoIds.length ? demoIds : null,
        title: `${files.length} round${files.length === 1 ? '' : 's'}`
      });
    });
    resultEl.querySelector('#rp-load-rounds')?.addEventListener('click', () => {
      const ordered = groupRoundsByDemo(picked).flatMap((g) => g.rounds);
      launchViewer(ordered, 'timeline', queryTitle(ordered));
    });
    resultEl.querySelector('#rp-analyzer')?.addEventListener('click', () => {
      const gate = analyzerGate(picked);
      if (!gate.ok) return;
      const ordered = groupRoundsByDemo(picked).flatMap((g) => g.rounds);
      const mapName = MAPS[ordered[0]?.map]?.name || ordered[0]?.map || 'Map';
      const title = gate.focusName ? `${gate.focusName} · ${mapName}` : mapName;
      launchViewer(ordered, 'analyzer', title, {
        focusTeam: gate.focusTeam,
        focusTeamIds: gate.focusTeamIds,
        focusName: gate.focusName || '',
        teamOptions: gate.teamOptions || []
      });
    });
  }

  /** Team short-ids present in every selected round. */
  function commonTeamIds(picked) {
    let common = null;
    for (const r of picked) {
      const ids = new Set([r.team1, r.team2].filter(Boolean));
      if (!ids.size) continue;
      if (!common) common = ids;
      else common = new Set([...common].filter((id) => ids.has(id)));
    }
    return [...(common || [])];
  }

  /**
   * Build pickable focus options from short-ids (cluster-aware, deduped).
   * @param {string[]} shortIds
   */
  function teamOptionsFromIds(shortIds) {
    /** @type {Map<string, {key:string, focusTeam:string, focusTeamIds:string[], name:string}>} */
    const byKey = new Map();
    for (const id of shortIds) {
      const cover = teamClusters.find((c) => c.shortIds.includes(id));
      const key = cover?.key || id;
      if (byKey.has(key)) continue;
      byKey.set(key, {
        key,
        focusTeam: id,
        focusTeamIds: cover?.shortIds ? [...cover.shortIds] : [id],
        name: cover?.name || id
      });
    }
    return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Analyzer needs: ≥1 selected round, one map, and at least one team shared
   * by every round. Prefer the Team filter when set; otherwise open Analyzer
   * and let the user pick when more than one shared team exists.
   */
  function analyzerGate(picked) {
    if (!picked.length) return { ok: false, reason: 'Select at least one round' };
    const maps = new Set(picked.map((r) => r.map).filter(Boolean));
    if (maps.size !== 1) return { ok: false, reason: 'All rounds must share one map' };

    if (filters.teams.size === 1) {
      const clusterKey = [...filters.teams][0];
      const shortIds = expandClusterKeys([clusterKey]);
      if (!shortIds.length) return { ok: false, reason: 'No shared team across selected rounds' };
      const inFocus = (r) => shortIds.some((id) => r.team1 === id || r.team2 === id);
      if (!picked.every(inFocus)) {
        return { ok: false, reason: 'Selected team must be in every round' };
      }
      const counts = new Map(shortIds.map((id) => [id, 0]));
      for (const r of picked) {
        for (const id of shortIds) {
          if (r.team1 === id || r.team2 === id) counts.set(id, (counts.get(id) || 0) + 1);
        }
      }
      const focusTeam = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      return {
        ok: true,
        focusTeam,
        focusTeamIds: shortIds,
        clusterKey,
        focusName: teamClustersByKey.get(clusterKey)?.name || '',
        teamOptions: [],
        needsTeamPick: false
      };
    }

    if (filters.teams.size > 1) {
      return { ok: false, reason: 'Filter exactly one team (or clear Team)' };
    }

    const common = commonTeamIds(picked);
    if (!common.length) return { ok: false, reason: 'No shared team across selected rounds' };

    const teamOptions = teamOptionsFromIds(common);
    if (teamOptions.length === 1) {
      const only = teamOptions[0];
      return {
        ok: true,
        focusTeam: only.focusTeam,
        focusTeamIds: only.focusTeamIds,
        clusterKey: only.key,
        focusName: only.name,
        teamOptions: [],
        needsTeamPick: false
      };
    }

    // Multiple shared teams (typical match) — Analyzer will ask which one.
    return {
      ok: true,
      focusTeam: '',
      focusTeamIds: [],
      clusterKey: '',
      focusName: '',
      teamOptions,
      needsTeamPick: true
    };
  }

  // ---- round rows: click toggles one, drag paints a range ---------------
  /** @type {{ startEl: HTMLElement, on: boolean, before: Set<string>, moved: boolean } | null} */
  let roundDrag = null;
  let swallowRoundClick = false;

  function paintRoundRow(row, on) {
    row.classList.toggle('selected', on);
    row.setAttribute('aria-pressed', on ? 'true' : 'false');
    const check = row.querySelector('.rp-round-check');
    if (check) check.innerHTML = mbIcon(on ? 'check-circle' : 'add', 18);
  }

  resultEl?.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.pointerType === 'touch') return;
    const row = e.target.closest('.rp-round-row[data-file]');
    if (!row || e.target.closest('a, button')) return;
    roundDrag = {
      startEl: row,
      on: !selectedFiles.has(row.dataset.file),
      before: new Set(selectedFiles),
      moved: false
    };
  });

  resultEl?.addEventListener('pointerover', (e) => {
    if (!roundDrag) return;
    const row = e.target.closest('.rp-round-row[data-file]');
    if (!row || (!roundDrag.moved && row === roundDrag.startEl)) return;
    roundDrag.moved = true;
    document.body.classList.add('rp-round-dragging');
    // The range between the first row and this one takes the first row's new
    // state; every other row goes back to what it was when the drag began.
    const rows = [...resultEl.querySelectorAll('.rp-round-row[data-file]')];
    const a = rows.indexOf(roundDrag.startEl);
    const b = rows.indexOf(row);
    if (a < 0 || b < 0) return;
    const [lo, hi] = a < b ? [a, b] : [b, a];
    rows.forEach((el, i) => {
      const file = el.dataset.file;
      const on = i >= lo && i <= hi ? roundDrag.on : roundDrag.before.has(file);
      if (on) selectedFiles.add(file);
      else selectedFiles.delete(file);
      paintRoundRow(el, on);
    });
  });

  window.addEventListener('pointerup', () => {
    if (!roundDrag) return;
    const moved = roundDrag.moved;
    roundDrag = null;
    document.body.classList.remove('rp-round-dragging');
    if (!moved) return;
    // A drag that ends on its first row still fires a click there.
    swallowRoundClick = true;
    setTimeout(() => (swallowRoundClick = false), 0);
    renderResults();
  });

  resultEl?.addEventListener('click', async (e) => {
    const playRound = e.target.closest('a[data-open-round]');
    if (playRound) {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      openSharedRound(playRound.dataset.openRound);
      return;
    }
    if (opensNewTab(e)) return;
    if (e.target.closest('a[data-open]')) e.preventDefault();
    if (await handleDemoAction(e.target)) return;

    const filterTeam = e.target.closest('[data-filter-team]');
    if (filterTeam) {
      e.preventDefault();
      e.stopPropagation();
      let key = filterTeam.dataset.filterTeam || '';
      if (!key || key === 'unknown') return;
      if (key.startsWith('id:')) {
        const shortId = key.slice(3);
        key =
          teamClusters.find((c) =>
            c.shortIds.some((s) => String(s).toLowerCase() === shortId)
          )?.key || shortId;
      } else if (key.startsWith('name:')) {
        const name = key.slice(5);
        const hit = teamClusters.find((c) => c.name.trim().toLowerCase() === name);
        if (!hit) return;
        key = hit.key;
      }
      filters.teams.clear();
      filters.teams.add(key);
      filters.side = '';
      filters.situations.clear();
      teamSearch = '';
      renderFilters();
      runQuery();
      return;
    }

    const filterMap = e.target.closest('[data-filter-map]');
    if (filterMap) {
      e.preventDefault();
      e.stopPropagation();
      const code = filterMap.dataset.filterMap;
      if (!code || !MAPS[code]) return;
      filters.maps.clear();
      filters.maps.add(code);
      mapMenuOpen = false;
      renderFilters();
      runQuery();
      return;
    }

    const selectDemo = e.target.closest('[data-select-demo]');
    if (selectDemo) {
      e.preventDefault();
      e.stopPropagation();
      const demoId = selectDemo.dataset.selectDemo;
      // Use the rounds currently shown for this demo (query results), not the
      // paged library record — that miss is why Select all often did nothing.
      let files = rounds
        .filter((r) => (r.demoId || splitStoredName(r.file)?.demoId) === demoId)
        .map((r) => r.file)
        .filter(Boolean);
      if (!files.length) {
        const demo = demoById(demoId);
        files = (demo?.rounds || []).map((r) => r.file).filter(Boolean);
      }
      if (!files.length) return;
      const allOn = files.every((f) => selectedFiles.has(f));
      if (allOn) for (const f of files) selectedFiles.delete(f);
      else for (const f of files) selectedFiles.add(f);
      renderResults();
      return;
    }

    const toggle = e.target.closest('[data-toggle-demo]');
    if (toggle && !e.target.closest('.rp-row-actions, button, a')) {
      const id = toggle.dataset.toggleDemo;
      if (expandedDemos.has(id)) expandedDemos.delete(id);
      else expandedDemos.add(id);
      renderResults();
      return;
    }

    const row = e.target.closest('.rp-round-row[data-file]');
    if (!row) return;
    if (swallowRoundClick) return;
    const file = row.dataset.file;
    if (selectedFiles.has(file)) selectedFiles.delete(file);
    else selectedFiles.add(file);
    renderResults();
  });

  resultEl?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const roundRow = e.target.closest('.rp-round-row[data-file]');
    if (roundRow && e.target === roundRow) {
      e.preventDefault();
      roundRow.click();
      return;
    }
    const toggle = e.target.closest('[data-toggle-demo]');
    if (!toggle || e.target.closest('.rp-row-actions, button, a')) return;
    e.preventDefault();
    const id = toggle.dataset.toggleDemo;
    if (expandedDemos.has(id)) expandedDemos.delete(id);
    else expandedDemos.add(id);
    renderResults();
  });

  function queryTitle(list = rounds) {
    const parts = [];
    if (filters.maps.size) parts.push([...filters.maps].map((c) => MAPS[c]?.name || c).join(', '));
    if (
      filters.econA != null ||
      filters.econB != null ||
      filters.hasAwpA ||
      filters.hasAwpB
    ) {
      const a =
        (filters.econA != null ? economyLabel(filters.econA) : 'Any') +
        (filters.hasAwpA ? ' +AWP' : '');
      const b =
        (filters.econB != null ? economyLabel(filters.econB) : 'Any') +
        (filters.hasAwpB ? ' +AWP' : '');
      parts.push(`${a} / ${b}`);
    }
    if (list?.length && list.length <= 3) {
      parts.push(list.map((r) => `R${r.round}`).join(', '));
    } else if (selectedFiles.size) {
      parts.push(`${selectedFiles.size} rounds`);
    }
    return parts.join(' · ') || 'Selected rounds';
  }

  /** The viewer is a heavy module: it loads the first time one is opened. */
  async function launchViewer(list, mode, title, opts = {}) {
    if (!list.length) return;
    setStatus('');
    if (!viewerModule) {
      viewerModule = await import('../replays/viewer/viewerApp.js');
    }
    const focus =
      typeof opts === 'string' ? { focusTeam: opts } : opts && typeof opts === 'object' ? opts : {};
    viewerModule.openViewer({
      rounds: list,
      mode,
      title,
      escapeHtml,
      focusTeam: focus.focusTeam || '',
      focusTeamIds: focus.focusTeamIds || [],
      focusName: focus.focusName || '',
      teamOptions: focus.teamOptions || [],
      statsDemoId: focus.statsDemoId || '',
      startAt: focus.startAt || null,
      startCuts: focus.cuts || null
    });
  }

  // ---- playlists page -----------------------------------------------------

  /** Status line on the playlists page (upload-page #rp-status is hidden here). */
  function setPlaylistStatus(msg, isError = false) {
    if (playlistStatusEl) {
      playlistStatusEl.textContent = msg || '';
      playlistStatusEl.classList.toggle('is-error', isError);
    }
    // Keep the shared status in sync for anywhere else that reads it.
    setStatus(msg, isError);
  }

  /**
   * A playlist stores round file stems only. Resolve each one with meta fetch
   * (same path Analytics uses) so a large library or a visibility-filtered
   * collector listing cannot drop rounds the playlist still names.
   */
  async function roundsForPlaylist(playlist) {
    const wanted = [...new Set((playlist.rounds || []).map((f) => String(f || '').trim()).filter(Boolean))];
    if (!wanted.length) return [];
    const rounds = [];
    const concurrency = 6;
    let i = 0;
    async function worker() {
      while (i < wanted.length) {
        const idx = i++;
        const file = wanted[idx];
        const meta = await fetchRoundMeta(file).catch(() => null);
        if (!meta) continue;
        rounds[idx] = { ...meta, file: meta.file || file };
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, wanted.length) }, () => worker()));
    return rounds.filter(Boolean);
  }

  function renderPlaylistsPage() {
    if (!playlistsBody) return;
    if (!playlistLists.length) {
      playlistsBody.innerHTML =
        '<p class="view-empty">No playlists yet. Open a round and use the bookmark button to start one.</p>';
      return;
    }
    const query = playlistQuery.trim().toLowerCase();
    const shown = query
      ? playlistLists.filter((p) => String(p.name || '').toLowerCase().includes(query))
      : playlistLists;
    if (!shown.length) {
      playlistsBody.innerHTML = `<p class="view-empty">No playlist name has "${escapeHtml(playlistQuery.trim())}" in it.</p>`;
      return;
    }
    playlistsBody.innerHTML = `
      <table class="rp-playlist-table">
        <thead>
          <tr><th>Playlist</th><th>Owner</th><th>Shared with</th><th>Last modified</th><th>Rounds</th><th></th></tr>
        </thead>
        <tbody>
          ${shown
            .map((p) => {
              const scope = p.scope === 'team' ? 'team' : 'private';
              // The server already decided this (owner or site admin); it also
              // answers before /status has necessarily been read on this page.
              const mine =
                p.mine === undefined
                  ? !p.ownerId || p.ownerId === account.id || account.admin
                  : Boolean(p.mine);
              return `
            <tr data-id="${escapeHtml(p.id)}">
              <td class="rp-pl-name">${escapeHtml(p.name)}</td>
              <td class="rp-pl-owner">@${escapeHtml(p.ownerName || 'artysan')}</td>
              <td class="rp-pl-scope">
                ${
                  mine
                    ? `<select class="site-select rp-pl-scope-select" data-scope="${escapeHtml(p.id)}">
                        <option value="private"${scope === 'private' ? ' selected' : ''}>Only me</option>
                        <option value="team"${scope === 'team' ? ' selected' : ''}>My team</option>
                      </select>`
                    : scope === 'team'
                      ? 'My team'
                      : 'Only me'
                }
              </td>
              <td class="rp-pl-when">${escapeHtml(formatWhen(p.updatedAt || p.createdAt))}</td>
              <td class="rp-pl-count">${(p.rounds || []).length}</td>
              <td class="rp-pl-actions">
                <button type="button" class="rp-btn-replay" data-play="${escapeHtml(p.id)}">${dsIcon('play', { size: 16 })}<span>Replay</span></button>
                ${
                  mine
                    ? `<button type="button" class="rp-btn-icon danger" data-drop="${escapeHtml(
                        p.id
                      )}" title="Delete playlist">${deleteIconHtml()}</button>`
                    : ''
                }
              </td>
            </tr>`;
            })
            .join('')}
        </tbody>
      </table>`;
  }

  async function loadPlaylistsPage() {
    if (!playlistsBody) return;
    setPlaylistStatus('');
    playlistsBody.innerHTML = spinnerHtml('Loading playlists…');
    try {
      playlistLists = await fetchPlaylists();
      renderPlaylistsPage();
    } catch (err) {
      playlistsBody.innerHTML = `<p class="view-empty">${escapeHtml(err.message)}</p>`;
    }
  }

  // ---- bookmarks: playlists and saved GIFs ---------------------------------
  //
  // One page, two tabs in the top right like the other pages' chapters. The
  // tab rides in the address (?tab=gifs) so a link to the GIFs opens on them.

  /** @type {'playlists' | 'gifs'} */
  let bookmarksTab = 'playlists';
  let playlistQuery = '';
  /** The Saved GIFs library, built on first visit. */
  let savedGifs = null;

  const BOOKMARKS_TABS = [
    ['playlists', 'Playlists'],
    ['gifs', 'Visual Notes'],
    ['storage', 'Storage']
  ];
  const bookmarksTabOf = (tab) => (BOOKMARKS_TABS.some(([id]) => id === tab) ? tab : 'playlists');

  function tabFromUrl() {
    return bookmarksTabOf(new URLSearchParams(window.location.search).get('tab'));
  }

  function mountBookmarksHead() {
    const slot = document.getElementById('page-head-actions');
    if (!slot || !visible || subpage !== 'playlists') return;
    const nodes = [];
    if (bookmarksTab === 'playlists') {
      const search = document.createElement('input');
      search.type = 'search';
      search.className = 'tm-doc-search';
      search.placeholder = 'Search playlists';
      search.setAttribute('aria-label', 'Search playlists');
      search.value = playlistQuery;
      search.addEventListener('input', () => {
        playlistQuery = search.value;
        renderPlaylistsPage();
      });
      nodes.push(search);
    }
    const nav = document.createElement('nav');
    nav.className = 'an-chapters';
    nav.setAttribute('aria-label', 'Bookmarks');
    for (const [id, label] of BOOKMARKS_TABS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `an-chapter-btn${id === bookmarksTab ? ' active' : ''}`;
      btn.textContent = label;
      btn.addEventListener('click', () => setBookmarksTab(id, { push: true }));
      nav.appendChild(btn);
    }
    nodes.push(nav);
    slot.replaceChildren(...nodes);
  }

  async function setBookmarksTab(tab, { push = false } = {}) {
    bookmarksTab = bookmarksTabOf(tab);
    if (push) {
      const url = new URL(window.location.href);
      if (bookmarksTab === 'playlists') url.searchParams.delete('tab');
      else url.searchParams.set('tab', bookmarksTab);
      if (bookmarksTab !== 'gifs') url.searchParams.delete('gif');
      if (url.pathname + url.search !== window.location.pathname + window.location.search) {
        window.history.pushState(window.history.state, '', url.pathname + url.search);
      }
    }
    if (plPanelEl) plPanelEl.hidden = bookmarksTab !== 'playlists';
    if (gifsPanelEl) gifsPanelEl.hidden = bookmarksTab !== 'gifs';
    if (storagePanelEl) storagePanelEl.hidden = bookmarksTab !== 'storage';
    mountBookmarksHead();
    if (bookmarksTab === 'playlists') {
      savedGifs?.hide();
      loadPlaylistsPage();
      return;
    }
    if (bookmarksTab === 'storage') {
      savedGifs?.hide();
      if (!bookmarksStorage && storagePanelEl) {
        const { createBookmarksStorage } = await import('./bookmarksStorage.js');
        bookmarksStorage ||= createBookmarksStorage({ host: storagePanelEl, escapeHtml });
      }
      if (bookmarksTab === 'storage') void bookmarksStorage?.show();
      return;
    }
    if (!savedGifs && gifsPanelEl) {
      gifsPanelEl.innerHTML = spinnerHtml('Loading visual notes…');
      const { createSavedGifs } = await import('./savedGifs.js');
      if (savedGifs) return;
      savedGifs = createSavedGifs({
        host: gifsPanelEl,
        escapeHtml,
        openRound: (file, tick) =>
          openSharedRound(file, Number.isFinite(tick) && tick > 0 ? { tick, zoom: 0, panX: 0, panY: 0 } : null)
      });
    }
    if (subpage === 'playlists' && bookmarksTab === 'gifs') savedGifs?.show();
  }

  function setSubpage(name, { push = false } = {}) {
    const next =
      name === 'upload' ||
      name === 'playlists' ||
      name === 'stats' ||
      name === 'analytics'
        ? name
        : 'library';
    subpage = next;
    if (libraryEl) libraryEl.hidden = next !== 'library';
    if (uploadPageEl) uploadPageEl.hidden = next !== 'upload';
    if (playlistsPageEl) playlistsPageEl.hidden = next !== 'playlists';
    if (statsPageEl) statsPageEl.hidden = next !== 'stats';
    if (analyticsPageEl) analyticsPageEl.hidden = next !== 'analytics';

    if (push) {
      if (onNavigate) {
        onNavigate(next);
        return;
      }
      const path = pagePath(next);
      if (window.location.pathname.replace(/\/+$/, '') !== path) {
        window.history.pushState({ page: next }, '', path);
      }
    }

    if (next !== 'playlists') savedGifs?.hide();
    if (next === 'playlists') {
      stopPolling();
      void setBookmarksTab(tabFromUrl());
    } else if (next === 'stats') {
      stopPolling();
      openStatsPage(statsScope, Object.fromEntries(new URLSearchParams(window.location.search)));
    } else if (next === 'analytics') {
      stopPolling();
      openAnalyticsPage();
    } else if (next === 'upload') {
      void refreshMineDemos().then(() => renderMine());
      if (visible) startPolling();
    } else if (visible) {
      startPolling();
    }
  }
  playlistsBody?.addEventListener('change', async (e) => {
    const scope = e.target.closest('[data-scope]');
    if (!scope) return;
    try {
      playlistLists = await savePlaylist({ id: scope.dataset.scope, scope: scope.value });
      renderPlaylistsPage();
      setStatus(scope.value === 'team' ? 'Playlist shared with your team.' : 'Playlist is private.');
    } catch (err) {
      setStatus(err.message, true);
      renderPlaylistsPage();
    }
  });

  playlistsBody?.addEventListener('click', async (e) => {
    const play = e.target.closest('[data-play]');
    const drop = e.target.closest('[data-drop]');
    if (play) {
      const pl = playlistLists.find((p) => p.id === play.dataset.play);
      if (!pl) return;
      play.disabled = true;
      setPlaylistStatus('Opening playlist…');
      try {
        const list = await roundsForPlaylist(pl);
        if (!list.length) {
          setPlaylistStatus('That playlist has no rounds left to play.', true);
          return;
        }
        await launchViewer(list, 'timeline', pl.name);
        setPlaylistStatus('');
      } catch (err) {
        setPlaylistStatus(err?.message || 'Could not open the playlist.', true);
      } finally {
        play.disabled = false;
      }
      return;
    }
    if (drop) {
      const pl = playlistLists.find((p) => p.id === drop.dataset.drop);
      if (!pl || !window.confirm(`Delete the playlist "${pl.name}"?`)) return;
      try {
        playlistLists = await deletePlaylist(pl.id);
        renderPlaylistsPage();
        setPlaylistStatus('Playlist deleted.');
      } catch (err) {
        setPlaylistStatus(err.message, true);
      }
    }
  });

  // ---- statistics ---------------------------------------------------------

  /** Last player/team detail key written to the URL (for push vs replace). */
  let lastStatsDetailKey = '';

  /** Encode database view state into query params (shareable). */
  function statsViewToParams(state = {}) {
    const q = new URLSearchParams();
    if (state.tab === 'teams' || state.tab === 'players') q.set('tab', state.tab);
    // Several maps travel as one comma list: map=ANC,MIR.
    const maps = Array.isArray(state.maps) ? state.maps.filter(Boolean) : [];
    const map = maps.length ? maps.join(',') : state.map;
    if (map) q.set('map', String(map));
    if (state.side === 'T' || state.side === 'CT') q.set('side', state.side);
    if (state.result === 'won' || state.result === 'lost') q.set('result', state.result);
    if (state.advantage) q.set('adv', String(state.advantage));
    if (state.econ != null && Number.isFinite(Number(state.econ))) q.set('econ', String(state.econ));
    if (state.oppEcon != null && Number.isFinite(Number(state.oppEcon))) {
      q.set('oppEcon', String(state.oppEcon));
    }
    if (state.hasAwp) q.set('awp', '1');
    if (state.oppHasAwp) q.set('oppAwp', '1');
    // Always write minR when it differs from this view's default, including 0
    // on a match scope, 80 on clean Any-map Database, or 5 with a map selected.
    const minR = Math.max(0, Math.floor(Number(state.minRounds) || 0));
    if (minR !== defaultMinRounds(state)) q.set('minR', String(minR));
    if (state.dateFrom) q.set('from', String(state.dateFrom));
    if (state.dateTo) q.set('to', String(state.dateTo));
    if (state.role?.side && state.role?.value) {
      q.set('role', `${state.role.side}:${state.role.value}`);
    }
    if (state.roundOwn) q.set('round', String(state.roundOwn));
    if (state.roundOpp) q.set('vsRound', String(state.roundOpp));
    // Advanced Filters of the one map: zone ids, drawn shapes as short point
    // lists, and the round-time window.
    if (maps.length === 1 && selectionActive(state.zones)) {
      const z = selectionToParams({ ...state.zones, map: maps[0] });
      if (z.zones) q.set('zones', z.zones);
      if (z.zshapes) q.set('zshapes', z.zshapes);
      if (z.ztime) q.set('ztime', z.ztime);
    }
    if (state.sortKey) q.set('sort', String(state.sortKey));
    if (state.sortDir === 'asc' || state.sortDir === 'desc') q.set('dir', state.sortDir);
    if (Number(state.page) > 1) q.set('page', String(Math.floor(Number(state.page))));
    if (state.player) {
      q.set('player', String(state.player));
      if (state.playerLabel && state.playerLabel !== state.player) {
        q.set('label', String(state.playerLabel));
      }
    } else if (state.team) {
      q.set('team', String(state.team));
      if (state.teamLabel && state.teamLabel !== state.team) {
        q.set('label', String(state.teamLabel));
      }
    }
    if (state.teamName) q.set('teamName', String(state.teamName));
    if (state.title) q.set('title', String(state.title));
    if (Array.isArray(state.demos) && state.demos.length) {
      q.set('demos', state.demos.map(String).join(','));
    }
    if (Array.isArray(state.files) && state.files.length) {
      q.set('files', state.files.map(String).join(','));
    }
    return q;
  }

  /** Parse /database query params into a statsPanel view object. */
  function statsViewFromParams(params = {}) {
    const out = {};
    if (params.tab === 'players' || params.tab === 'teams') out.tab = params.tab;
    if (params.map) out.maps = String(params.map).split(',').map((m) => m.trim()).filter(Boolean);
    if (params.side === 'T' || params.side === 'CT') out.side = params.side;
    if (params.result === 'won' || params.result === 'lost') out.result = params.result;
    if (params.adv) out.advantage = String(params.adv);
    if (params.advantage) out.advantage = String(params.advantage);
    if (params.econ !== undefined && params.econ !== '') {
      const n = Number(params.econ);
      if (Number.isFinite(n)) out.econ = n;
    }
    if (params.oppEcon !== undefined && params.oppEcon !== '') {
      const n = Number(params.oppEcon);
      if (Number.isFinite(n)) out.oppEcon = n;
    }
    if (params.awp === '1' || params.awp === 'true') out.hasAwp = true;
    if (params.oppAwp === '1' || params.oppAwp === 'true') out.oppHasAwp = true;
    if (params.minR !== undefined && params.minR !== '') {
      out.minRounds = Math.max(0, Math.floor(Number(params.minR) || 0));
    }
    if (params.from && /^\d{4}-\d{2}-\d{2}$/.test(String(params.from))) {
      out.dateFrom = String(params.from);
    }
    if (params.to && /^\d{4}-\d{2}-\d{2}$/.test(String(params.to))) {
      out.dateTo = String(params.to);
    }
    if (params.role) {
      const raw = String(params.role);
      const i = raw.indexOf(':');
      if (i > 0) {
        const side = raw.slice(0, i);
        const value = raw.slice(i + 1);
        if ((side === 'T' || side === 'CT') && value) out.role = { side, value };
      }
    }
    if (params.round) out.roundOwn = String(params.round);
    if (params.vsRound) out.roundOpp = String(params.vsRound);
    if (params.roundOwn) out.roundOwn = String(params.roundOwn);
    if (params.roundOpp) out.roundOpp = String(params.roundOpp);
    // Always set, so Back to a URL without zones drops them.
    out.zones =
      out.maps?.length === 1 && (params.zones || params.zshapes || params.ztime)
        ? selectionFromParams(out.maps[0], params.zones, params.zshapes, params.ztime)
        : null;
    if (params.sort) out.sortKey = String(params.sort);
    if (params.dir === 'asc' || params.dir === 'desc') out.sortDir = params.dir;
    if (params.page) out.page = Math.max(1, Math.floor(Number(params.page) || 1));
    if (params.player) {
      out.player = String(params.player);
      if (params.label) out.playerLabel = String(params.label);
    } else if (params.team) {
      out.team = String(params.team);
      if (params.label) out.teamLabel = String(params.label);
    } else {
      out.player = '';
      out.team = '';
    }
    if (params.teamName) out.teamName = String(params.teamName);
    if (params.title) out.title = String(params.title);
    if (params.demos) {
      out.demos = String(params.demos)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (params.files) {
      out.files = String(params.files)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return out;
  }

  function syncStatsUrl(state, { push = false } = {}) {
    if (subpage !== 'stats') return;
    const path = pagePath('stats');
    const here = window.location.pathname.replace(/\/+$/, '') || '/';
    if (here !== path) return;
    const q = statsViewToParams(state);
    const search = q.toString();
    const target = path + (search ? `?${search}` : '');
    const current = window.location.pathname.replace(/\/+$/, '') + window.location.search;
    if (current === target) {
      const detailKey =
        state.player ? `p:${state.player}` : state.team ? `t:${state.team}` : '';
      lastStatsDetailKey = detailKey;
      return;
    }
    const detailKey = state.player ? `p:${state.player}` : state.team ? `t:${state.team}` : '';
    const enteringDetail = Boolean(detailKey) && detailKey !== lastStatsDetailKey;
    const leavingDetail = !detailKey && Boolean(lastStatsDetailKey);
    lastStatsDetailKey = detailKey;
    // Entering a player/team pushes so Back can pop. Leaving or filter-only
    // edits replace so we do not stack a duplicate list entry on top of detail.
    const usePush = push || enteringDetail;
    if (leavingDetail && !push) {
      window.history.replaceState({ page: 'stats' }, '', target);
      return;
    }
    if (usePush) window.history.pushState({ page: 'stats' }, '', target);
    else window.history.replaceState({ page: 'stats' }, '', target);
  }

  /** Mount the panel on first use and point it at a scope. */
  function openStatsPage(scope = {}, urlParams = null) {
    if (!statsBodyEl) return;
    const rawParams = urlParams || Object.fromEntries(new URLSearchParams(window.location.search));
    const fromUrl = scope.__fresh ? {} : statsViewFromParams(rawParams);
    const merged = { ...scope, ...fromUrl };
    delete merged.__fresh;
    // Scope demos/files from the caller win over a stale URL when opening from
    // a selection; otherwise URL demos keep a shared link intact.
    if (Array.isArray(scope.demos)) merged.demos = scope.demos;
    if (Array.isArray(scope.files)) merged.files = scope.files;
    if (scope.title) merged.title = scope.title;
    if (scope.teamName) merged.teamName = scope.teamName;
    // Fresh sidebar Database: drop sticky match/team scope and URL filters.
    if (scope.__fresh) {
      delete merged.demos;
      delete merged.files;
      delete merged.teamName;
      delete merged.title;
      delete merged.maps;
      delete merged.map;
      delete merged.side;
      delete merged.result;
      delete merged.advantage;
      delete merged.econ;
      delete merged.oppEcon;
      delete merged.hasAwp;
      delete merged.oppHasAwp;
      delete merged.role;
      delete merged.roundOwn;
      delete merged.roundOpp;
      delete merged.player;
      delete merged.team;
      delete merged.minRounds;
      delete merged.dateFrom;
      delete merged.dateTo;
      lastStatsDetailKey = '';
    }
    statsScope = merged;

    let created = false;
    if (!statsPanel) {
      created = true;
      statsPanel = createStatsPanel({
        escapeHtml,
        usePageHead: true,
        onViewChange(state) {
          if (subpage !== 'stats') return;
          syncStatsUrl(state);
        },
        onPlayRounds: playAnalyticsRounds
      });
      statsBodyEl.appendChild(statsPanel.el);
    }
    statsPanel.mountPageHead?.();

    // Same library scope + only the view (detail/filters) changed: apply without
    // refetching. Needed so Back (history.back) is instant and reliable.
    //
    // Compared against what the panel actually holds, NOT against the previous
    // `statsScope`. Every caller that opens a scoped Database assigns statsScope
    // before navigating, and onShow assigns it again, so by the time this runs
    // `prevScope` is already the incoming scope and this test was comparing the
    // new scope with itself. It answered "same library" for every match, the
    // load was skipped, and the Database went on showing whichever match the
    // session had cached first.
    //
    // `__fresh` (sidebar Database) still wins on filter reset via applyViewState
    // below — it must NOT force another full-library download. With ~450 demos
    // that re-fetch left the UI stuck on the post-index stream for a long time.
    const key = libraryKeyOf(merged);
    // hasData covers the server-aggregate path, which never sets a payload;
    // getPayload alone made every re-entry to /database a full reload.
    const havePayload = Boolean(statsPanel.hasData?.() ?? statsPanel.getPayload?.());
    const sameLibrary = !created && havePayload && loadedStatsKey === key;
    if (sameLibrary) {
      if (scope.__fresh) {
        // Sidebar Database: clear sticky filters without re-downloading the library.
        statsPanel.applyViewState({
          tab: 'players',
          maps: [],
          side: '',
          result: '',
          advantage: '',
          econ: null,
          oppEcon: null,
          hasAwp: false,
          oppHasAwp: false,
          role: null,
          roundOwn: [],
          roundOpp: [],
          fromSec: null,
          toSec: null,
          dateFrom: '',
          dateTo: '',
          minRounds: defaultMinRounds({}),
          player: '',
          team: '',
          page: 1
        });
      } else {
        statsPanel.applyViewState(merged);
      }
      syncStatsUrl(statsPanel.viewState());
      return;
    }
    if (inflightStatsKey === key) return;
    loadedStatsKey = key;
    inflightStatsKey = key;
    void Promise.resolve(statsPanel.load(merged))
      .catch(() => {
        // A failed load holds nothing, so the next visit must fetch again rather
        // than trust this key.
        if (loadedStatsKey === key) loadedStatsKey = '';
      })
      .finally(() => {
        if (inflightStatsKey === key) inflightStatsKey = '';
      });
  }

  /**
   * @param {{demos?: string[], files?: string[], title?: string, teamName?: string}} scope
   */
  function showStats(scope) {
    // Mark so onShow keeps this scope even though the pushed URL is clean /database
    // until syncStatsUrl runs — without the mark, a bare Database sidebar click
    // would correctly clear sticky match demos.
    statsScope = { ...(scope || {}), __open: true };
    lastStatsDetailKey = '';
    setSubpage('stats', { push: true });
  }

  async function playAnalyticsRounds(files, title) {
    const list = [...new Set((files || []).map((f) => String(f || '').trim()).filter(Boolean))];
    if (!list.length) return;
    const rounds = [];
    for (const file of list) {
      const meta = await fetchRoundMeta(file).catch(() => null);
      if (!meta) continue;
      rounds.push({ ...meta, file });
    }
    if (!rounds.length) {
      setStatus('Those rounds are not in this library.', true);
      return;
    }
    launchViewer(rounds, 'timeline', title || `${rounds.length} rounds`);
  }

  function openAnalyticsPage() {
    if (!analyticsBodyEl) return;
    if (!analyticsPanel) {
      analyticsPanel = createAnalyticsPanel({
        escapeHtml,
        onPlayRounds: playAnalyticsRounds
      });
      analyticsBodyEl.appendChild(analyticsPanel.el);
    }
    analyticsPanel.load();
  }

  // ---- deep links ---------------------------------------------------------

  /**
   * Open what a viewer link names (viewerLink.js): one round, or the whole
   * match from a round on, either with a moment. Short links name the round
   * by number, which the match's round list turns into the file; old round=
   * links name the file itself.
   */
  async function openViewerLink(link) {
    if (link.kind === 'demo') {
      await openDemoById(link.demoId, { announce: true, round: link.round, moment: link.moment });
      return;
    }
    let file = link.file;
    if (!file) {
      const demo = await findDemo(link.demoId);
      file = fileForRound(demo?.rounds, link.round);
      if (!file) {
        setStatus(demo ? 'That round is not in this match.' : 'That match is not in this library.', true);
        return;
      }
    }
    await openSharedRound(file, link.moment);
  }

  /** One round by file name, optionally at a moment. */
  async function openSharedRound(file, startAt = null) {
    if (!file) return;
    return openSharedRounds([file], startAt);
  }

  /** /demos?rounds=a,b,c opens those rounds in Timeline. */
  /**
   * @param {string[]} files
   * @param {object|null} [startAt]
   * @param {{ mode?: string, focusTeamIds?: string[], focusName?: string }} [opts]
   *   mode 'analyzer' opens the macro analyzer instead of the timeline
   *   (antistrat documents link full-buy sets this way, with the scouted
   *   team's short ids as focus).
   */
  async function openSharedRounds(files, startAt = null, opts = {}) {
    const list = [...new Set((files || []).map((f) => String(f || '').trim()).filter(Boolean))];
    if (!list.length) return;
    try {
      const rounds = [];
      for (const file of list) {
        const meta = await fetchRoundMeta(file);
        if (!meta) continue;
        rounds.push({ ...meta, file });
      }
      if (!rounds.length) throw new Error('Those rounds are not in this library.');
      const title =
        rounds.length === 1
          ? `${rounds[0].team1?.name || 'Team 1'} vs ${rounds[0].team2?.name || 'Team 2'}`
          : `${rounds.length} rounds`;
      const analyzer = opts.mode === 'analyzer';
      const focusIds = (opts.focusTeamIds || []).filter(Boolean);
      // The analyzer resolves its focus against round.team1/team2 as SHORT
      // IDS (library rows carry them that way); a meta carries team objects,
      // so flatten them before handing the list over.
      const shortId = (t) => (typeof t === 'string' ? t : t?.id || '');
      const list2 = analyzer
        ? rounds.map((r) => ({ ...r, team1: shortId(r.team1), team2: shortId(r.team2) }))
        : rounds;
      // A moment names one round, so it only rides along on a single-round open.
      launchViewer(list2, analyzer ? 'analyzer' : 'timeline', opts.focusName || title, {
        startAt: !analyzer && rounds.length === 1 ? startAt : null,
        focusTeam: analyzer ? focusIds[0] || '' : '',
        focusTeamIds: analyzer ? focusIds : [],
        focusName: analyzer ? opts.focusName || '' : ''
      });
    } catch (err) {
      setStatus(`Could not open that round. ${err.message}`, true);
    }
  }

  // ---- polling ------------------------------------------------------------

  /**
   * Single-flight guard.
   *
   * refresh() is fired by the 1.5s parse poll, by every mutation, and by every
   * arrival on the view. Each call is several requests, and none of them was
   * cancelled or awaited by the next one, so on a slow backend the poll stacked
   * refreshes faster than they completed. That saturates the browser's six
   * connections per host, and once it does, nothing else on the site can load:
   * navigating away appears to hang because the new page's requests are queued
   * behind a backlog of stale library listings.
   *
   * A refresh already in flight is returned as-is. A request that arrives while
   * one is running sets a flag so exactly one more runs afterwards, which keeps
   * "reload after upload" correct without letting the queue grow.
   */
  let refreshInFlight = null;
  let refreshAgain = false;
  /** Last listing `usage` payload, so a filter-driven refetch still feeds the quota meter. */
  let lastLibraryUsage = null;

  function listingStatsSig(list) {
    return (list || [])
      .map((d) => `${d.id}:${d.status || ''}:${d.updatedAt || d.uploadedAt || ''}`)
      .join('|');
  }

  /**
   * Apply a /demos listing. `page` is the unfiltered browser window, `full`
   * is every record (filters on), `append` is Load more.
   */
  function absorbDemoListing(list, mode) {
    const nextDemos = list.demos || [];
    const prevSig = listingStatsSig(demos);
    demoTotal = Number(list.total) || list.usage?.demos || demoTotal || 0;
    if (Number.isFinite(list.owned)) mineOwnedCount = Number(list.owned);
    if (list.usage) lastLibraryUsage = list.usage;
    if (mode === 'full') {
      libraryFull = true;
      demoHasMore = false;
      demos = nextDemos;
      const stored = Math.max(0, Number(list.total) || nextDemos.length);
      libraryOffset = stored;
      libraryLimit = Math.max(LIBRARY_PAGE, stored);
    } else if (mode === 'append') {
      demoHasMore = Boolean(list.hasMore);
      const seen = new Set(demos.map((d) => d.id));
      const fresh = nextDemos.filter((d) => d.id && !seen.has(d.id));
      for (const d of fresh) extraDemos.delete(d.id);
      demos = [...demos, ...fresh];
      libraryOffset += nextDemos.length;
      libraryLimit = Math.max(libraryLimit, libraryOffset);
    } else {
      libraryFull = false;
      demoHasMore = Boolean(list.hasMore);
      demos = nextDemos;
      const pending = Number(list.pending) || 0;
      const stored = Math.max(0, nextDemos.length - pending);
      libraryOffset = stored;
      libraryLimit = Math.max(libraryLimit, stored);
    }
    for (const d of demos) extraDemos.delete(d.id);
    if (Array.isArray(list.teams)) libraryTeamClusters = list.teams;
    rebuildTeamClusters();
    libraryReady = true;
    if (listingStatsSig(demos) !== prevSig) {
      // Scoped only. This fires on every listing change — one upload landing
      // was enough — and dropping the LIBRARY slot here made every open
      // Charts or Pattern Finder tab re-download the whole library. The
      // server heals a new demo into the aggregate in place; the paged
      // payload catches up on its next natural pull.
      invalidateScopedStatsCache();
      if (!inflightStatsKey) loadedStatsKey = '';
    }
  }

  /**
   * Keep the listing window in sync with filter state: first page when
   * unfiltered, the whole library when any filter is on.
   */
  async function loadLibraryWindow({ force = false } = {}) {
    const wantFull = hasActiveFilters();
    if (!force && libraryReady && wantFull === libraryFull) return;
    if (!wantFull && libraryFull) {
      libraryLimit = LIBRARY_PAGE;
      libraryOffset = 0;
    }
    const token = ++listingToken;
    const list = wantFull
      ? await fetchDemos()
      : await fetchDemos({ limit: libraryLimit, offset: 0 });
    if (token !== listingToken) return;
    absorbDemoListing(list, wantFull ? 'full' : 'page');
    return list;
  }

  async function refresh() {
    if (refreshInFlight) {
      refreshAgain = true;
      return refreshInFlight;
    }
    refreshInFlight = refreshOnce().finally(() => {
      refreshInFlight = null;
      if (refreshAgain) {
        refreshAgain = false;
        refresh();
      }
    });
    return refreshInFlight;
  }

  async function refreshOnce() {
    const showLibraryChrome = subpage === 'library' || !subpage;
    const cancelSlow =
      showLibraryChrome && filtersEl && resultEl
        ? (() => {
            if (!filtersEl.innerHTML.trim()) filtersEl.innerHTML = spinnerHtml('Loading filters…');
            if (!resultEl.innerHTML.trim()) resultEl.innerHTML = spinnerHtml('Loading demos…');
            const a = watchSlowLoad(filtersEl);
            const b = watchSlowLoad(resultEl, {
              message:
                'Still loading demos after 4s. The API may be down, starting, or blocked. Check the server console and retry.'
            });
            return () => {
              a();
              b();
            };
          })()
        : () => {};
    try {
      const [status] = await Promise.all([
        fetchStatus(),
        loadLibraryWindow({ force: true })
      ]);
      cancelSlow();
      setLocked(false);
      if (status.limits?.maxUploadBytes) maxUploadBytes = status.limits.maxUploadBytes;
      renderCapabilities(status);
      renderQuota(lastLibraryUsage || status.usage);
      renderDemos();
      renderFilters();
      void fetchVrsRanks()
        .then(() => renderResults())
        .catch(() => {});
      // My Uploads needs the full owned list — libraryLimit is only for /demos paging.
      if (subpage === 'upload' || mineDemosLoaded) {
        await refreshMineDemos();
      }
      renderMine();
      await runQuery();
    } catch (err) {
      cancelSlow();
      setLocked(false);
      const msg = formatApiError(err).message || 'Could not reach the replay service.';
      setStatus(msg, true);
      // First paint / empty library: surface the error in the panels. A later
      // poll failure keeps the last good list and only updates the status line.
      const blank = !demos.length;
      if (blank && filtersEl) {
        filtersEl.innerHTML = `<p class="view-empty">${escapeHtml(msg)}</p>
          <button type="button" class="btn btn-sm" data-rp-retry-load>Retry</button>`;
        filtersEl.querySelector('[data-rp-retry-load]')?.addEventListener('click', () => refresh());
      }
      if (blank && resultEl) {
        resultEl.innerHTML = `<p class="view-empty">Could not load demos. ${escapeHtml(msg)}</p>
          <button type="button" class="btn btn-sm" data-rp-retry-load>Retry</button>`;
        resultEl.querySelector('[data-rp-retry-load]')?.addEventListener('click', () => refresh());
      }
    }
  }

  /**
   * Grow the library page.
   *
   * The button is marked busy synchronously, before anything is awaited: a
   * click that only bumps a counter and calls refresh() lands on a list that
   * looks exactly as it did, and the honest reading of that is that nothing
   * happened. The re-entry guard is the other half — a second click while the
   * first page is still arriving used to queue a whole extra refresh through
   * refreshAgain rather than being ignored.
   */
  async function loadMoreDemos() {
    if (!demoHasMore || loadingMoreDemos || hasActiveFilters() || libraryFull) return;
    loadingMoreDemos = true;
    paintLoadMoreState();
    try {
      // Fetch only the next page and append. Growing libraryLimit and
      // re-running the whole refresh re-downloaded every page already on
      // screen — page ten re-fetched pages one through nine.
      const list = await fetchDemos({ limit: LIBRARY_PAGE, offset: libraryOffset });
      absorbDemoListing(list, 'append');
      renderDemos();
      renderFilters();
      await runQuery();
    } catch (err) {
      setStatus(formatApiError(err).message || 'Could not load more demos.', true);
    } finally {
      loadingMoreDemos = false;
      // The refresh repainted the buttons while the flag was still set, so
      // clearing it is not enough on its own — without this they stay disabled
      // on "Loading…" and the next page can never be asked for.
      paintLoadMoreState();
    }
  }

  /** Write the current busy state onto whatever Load more buttons are on screen. */
  function paintLoadMoreState() {
    resultEl?.querySelectorAll('[data-load-more-demos]').forEach((btn) => {
      btn.disabled = loadingMoreDemos;
      const label = btn.querySelector('.rp-load-more-label') || btn;
      label.textContent = loadingMoreDemos ? 'Loading…' : 'Load more';
    });
  }

  function setLocked(locked) {
    if (dropEl) dropEl.hidden = locked;
    if (locked) setStatus('');
  }

  function startPolling() {
    stopPolling();
    // Only poll while something is actually mid-parse.
    pollTimer = window.setInterval(() => {
      if (
        !visible ||
        subpage === 'playlists' ||
        subpage === 'stats' ||
        subpage === 'analytics'
      )
        return;
      // A poll tick is skippable by definition: if one is still running, the
      // answer it is about to deliver is the one this tick wanted.
      if (refreshInFlight) return;
      if (demos.some((d) => d.status === 'parsing')) refresh();
    }, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) window.clearInterval(pollTimer);
    pollTimer = 0;
  }

  // Signing in (or out) changes what the library contains, whether uploading is
  // allowed, and which rows carry a rename button. Re-read rather than leaving
  // the page showing the previous session's answer.
  //
  // Only when the IDENTITY changed. Supabase re-emits SIGNED_IN from its own
  // visibilitychange handler every time the tab is refocused, and each of those
  // used to run a full refresh: with the ingest pipeline having grown the
  // listing in the meantime, that invalidated the shared stats cache and an
  // open Database/Charts page re-downloaded a library it already had, just for
  // switching back to the tab.
  let lastAuthIdentity = null;
  auth?.onChange?.(() => {
    const identity = `${auth.user?.id || ''}:${auth.isLoggedIn ? 1 : 0}`;
    if (identity === lastAuthIdentity) return;
    lastAuthIdentity = identity;
    if (visible) refresh();
  });

  return {
    onShow(params = {}) {
      visible = true;
      // Prefer the explicit page from the router. Never re-derive from the
      // previous pathname — that is what stuck Playlists/Database/Charts.
      const page =
        params.page === 'upload' ||
        params.page === 'playlists' ||
        params.page === 'stats' ||
        params.page === 'analytics' ||
        params.page === 'library'
          ? params.page
          : 'library';
      if (page === 'stats') {
        const fromUrl = statsViewFromParams(params);
        const urlScoped =
          (Array.isArray(fromUrl.demos) && fromUrl.demos.length > 0) ||
          (Array.isArray(fromUrl.files) && fromUrl.files.length > 0) ||
          Boolean(fromUrl.teamName);
        if (statsScope?.__open) {
          // Explicit open from match / selection — keep caller scope, fold URL filters.
          const { __open: _mark, ...kept } = statsScope;
          statsScope = { ...kept, ...fromUrl };
          if (Array.isArray(kept.demos)) statsScope.demos = kept.demos;
          if (Array.isArray(kept.files)) statsScope.files = kept.files;
          if (kept.title) statsScope.title = kept.title;
          if (kept.teamName) statsScope.teamName = kept.teamName;
        } else if (urlScoped) {
          statsScope = { ...fromUrl };
        } else {
          const hasViewFilters = Boolean(
            fromUrl.maps?.length ||
              fromUrl.side ||
              fromUrl.result ||
              fromUrl.advantage ||
              fromUrl.econ != null ||
              fromUrl.oppEcon != null ||
              fromUrl.hasAwp ||
              fromUrl.oppHasAwp ||
              fromUrl.role ||
              fromUrl.roundOwn ||
              fromUrl.roundOpp ||
              fromUrl.player ||
              fromUrl.team ||
              (fromUrl.minRounds != null && fromUrl.minRounds !== '')
          );
          if (hasViewFilters) {
            // Browser Back / shared link — restore list filters, do not wipe.
            statsScope = { ...fromUrl };
          } else {
            // Bare sidebar Database — reset sticky filters from the prior visit.
            statsScope = { __fresh: true };
            lastStatsDetailKey = '';
          }
        }
      }
      setSubpage(page, { push: false });
      if (
        page === 'playlists' ||
        page === 'stats' ||
        page === 'analytics'
      ) {
        stopPolling();
      } else {
        // Paint loaders before the network wait so the page never sits blank.
        if (page === 'library') {
          if (filtersEl && !filtersEl.innerHTML.trim()) filtersEl.innerHTML = spinnerHtml('Loading filters…');
          if (resultEl && !resultEl.innerHTML.trim()) {
            resultEl.innerHTML = spinnerHtml('Loading demos…');
          }
        }
        refresh();
        startPolling();
        // Uploads that were still parsing when the page went away: pick the
        // progress back up rather than leaving the user guessing.
        resumePendingUploads().catch(() => {});
      }
      // Only on the first arrival: a viewer close rewrites the URL back to
      // /demos, and re-entering the view must not reopen what was closed.
      if (page === 'library') {
        if (params.rounds) {
          const key = `rounds:${params.rounds}:${params.mode || ''}`;
          if (key !== openedRound) {
            openedRound = key;
            const files = String(params.rounds)
              .split(',')
              .map((s) => {
                try {
                  return decodeURIComponent(s.trim());
                } catch {
                  return s.trim();
                }
              })
              .filter(Boolean);
            openSharedRounds(files, null, {
              mode: params.mode === 'analyzer' ? 'analyzer' : '',
              focusTeamIds: String(params.team || '')
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
              focusName: params.name || ''
            });
          }
        } else {
          // One round (r=, or the old round=) or one whole match (d=, or the
          // old demo=). Keyed in the same guard as the lists so closing the
          // viewer rewrites the URL and re-entering the view does not reopen
          // what was closed.
          const link = readViewerLink(params);
          if (link && link.key !== openedRound) {
            openedRound = link.key;
            void openViewerLink(link);
          }
        }
      }
    },
    onHide() {
      visible = false;
      stopPolling();
      savedGifs?.hide();
    }
  };
}
