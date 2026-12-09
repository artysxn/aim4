// ---------------------------------------------------------------------------
// Pattern finder, three chapters:
//   Search   opens on Dust2. Filters on the left; the selection radar with
//            the statistics (players / teams switch) under it in the middle;
//            the matching rounds on the right. Middle and right scroll on
//            their own. Chapter key stays `players` so old links and saved
//            views keep resolving.
//   Teams    pick a library team from a list sorted by maps played, scout
//            it, write a team document (antistratPanel).
//            Chapter key stays `antistrat` for the same reason.
//   Players  the same, for one body: what he repeats and what he does
//            instead (playerScoutPanel).
//   Charts   scatter builder over the stats index (chartsPanel).
// ---------------------------------------------------------------------------

import { consumeCapability, fetchVrsRanks, formatApiError } from '../api.js';
import { getStatsPayload, peekStatsCache, statsCacheGeneration } from '../statsCache.js';
import { fetchRoster, fetchAggregateForRounds, fetchZones } from '../api.js';
import { TickTrack } from '../tickStore.js';
import { loadRadar } from '../viewer/radarRenderer.js';
import { hasControlField, prepareControlField } from '../zones/zoneOverlay.js';
import {
  MAP_CONTROL_MAX_SECONDS,
  cellsInShape,
  controlOfCells,
  controlShapes,
  controlTeamRows,
  controlWindow,
  controlWinrates
} from './zoneControl.js';
import { demosForMap, rosterMapCounts, rosterMaps } from '../shared/rosterQuery.js';
import { CAP } from '../../../shared/entitlements/keys.js';
import { ECONOMIES, MAPS, economyLabel, mapIcon } from '../shared/roundId.js';
import { buyMenuHtml, mapCountHtml, mapEmptyClass, placeFixedMenu } from '../../ui/controls.js';
import { crestHtml, teamCrestKey } from '../../ui/crest.js';
import { icon } from '../../ui/icons.js';
import { attachTips } from '../stats/statsTables.js';
import { listMaps, listPlayers, listTeams, phaseNames, searchRoundsAsync } from './analyticsMath.js';
import { createPresenceRadar } from './presenceRadar.js';
import {
  SHAPE_FEATURES,
  SHAPE_WINDOW_MAX_SECONDS,
  UTIL_KEYS,
  loadShapes,
  saveShapes,
  newShapeId,
  sanitizeQuery,
  sanitizeTimeWindow,
  shapeUtilityKeys
} from './shapeFilters.js';
import { createRangeSlider } from '../../lib/rangeSlider.js';
import { hasRoundLibrary, roundTypeRows } from './roundLibrary.js';
import { QUERY_ROLES_MAX, parseRoleKey, queryRoleOptions, roleKeyName, sanitizeRoleKeys } from '../roles/queryRoles.js';
import { payloadHasRoles } from '../roles/assignRoles.js';
import { mbIcon, mbSummary, mbWrap } from '../../icons/menubuttons.js';
import {
  etaLabel,
  setSpinnerLabel,
  spinnerHtml,
  statsProgressLabel,
  watchSlowLoad
} from '../../lib/spinner.js';
import { renderUpgradeError } from '../../site/upgradeGate.js';
import { createSavedViews } from '../savedViews.js';
import { createAntistratPanel } from './antistratPanel.js';
import { createPlayerScoutPanel } from './playerScoutPanel.js';
import { createChartsPanel } from '../charts/chartsPanel.js';
import { placeRankMenu, rankFilterHtml, syncRankSummary } from '../shared/vrsRanks.js';
import sideCharts from '../../icons/sideicons/sideicon_charts.svg?raw';

const PHASE_OPTS = [
  { key: 'early', label: 'Early' },
  { key: 'mid', label: 'Mid' },
  { key: 'late', label: 'Late' }
];

const UTIL_ICONS = [
  { key: 'smoke', title: 'Smokes', label: 'Smoke', threw: 'Threw a smoke' },
  { key: 'molotov', title: 'Molotovs', label: 'Molotov', threw: 'Threw a molotov' },
  { key: 'flash', title: 'Flashes', label: 'Flash', threw: 'Threw a flash' },
  { key: 'he', title: 'HE grenades', label: 'HE', threw: 'Threw an HE' }
];

function defaultUtility() {
  return { smoke: true, molotov: true, flash: true, he: true };
}

/** The utility types a switch set narrows to; none means any (all four on). */
function utilPicked(u) {
  const on = UTIL_KEYS.filter((k) => u?.[k] !== false);
  return on.length === UTIL_KEYS.length ? [] : on;
}

/**
 * Click one utility type. Nothing lit means any type, so the first click
 * narrows to that type and turning the last one off goes back to any.
 */
function toggleUtil(u, key) {
  const picked = new Set(utilPicked(u));
  if (picked.has(key)) picked.delete(key);
  else picked.add(key);
  const out = {};
  for (const k of UTIL_KEYS) out[k] = picked.size ? picked.has(k) : true;
  return out;
}

/** The questions an area on the map can ask, each with its icon. */
const RULE_ICONS = {
  player_in: 'person',
  duel_in: 'crosshair',
  first_duel_in: 'opening',
  grenade_in: 'smoke',
  map_control: 'team-positions'
};

const DRAW_TOOLS = [
  { key: 'rect', label: 'Rectangle', hint: 'Drag a box on the map' },
  { key: 'poly', label: 'Polygon', hint: 'Click the corners on the map, then Finish' },
  { key: 'lasso', label: 'Lasso', hint: 'Draw around the area on the map' }
];

/** The map Search opens on. */
const DEFAULT_MAP = 'DD2';

/** Chapters. Keys are load-bearing (URLs, saved views); labels are not. */
const CHAPTERS = [
  { key: 'players', label: 'Search' },
  { key: 'antistrat', label: 'Teams' },
  { key: 'scout', label: 'Players' },
  { key: 'charts', label: 'Charts', icon: sideCharts }
];

/** Format a finite number for leaderboard cells; `digits` = decimal places. */
function fmt(n, digits = 2) {
  return Number.isFinite(n) ? Number(n).toFixed(digits) : '—';
}

/** Elapsed seconds → the round clock counting down from 1:55. */
function clockLeft(elapsed) {
  const left = Math.max(0, SHAPE_WINDOW_MAX_SECONDS - Math.round(elapsed));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

/** A shape's clock window as words: "1:55 to 1:20", or '' for whole round. */
function windowLabel(shape) {
  if (!shape?.window) return '';
  return `${clockLeft(shape.window.from)} to ${clockLeft(shape.window.to)}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Oct 5, 2026", the date a round row carries; '' without one. */
function shortWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

/**
 * @param {{
 *   escapeHtml: (s: string) => string,
 *   onPlayRounds?: (files: string[], title: string) => void | Promise<void>
 * }} deps
 */
export function createAnalyticsPanel({ escapeHtml, onPlayRounds }) {
  const el = document.createElement('div');
  el.className = 'an-panel';
  el.innerHTML = `
    <div class="an-chapter" data-chapter="players">
      <div class="an-layout" id="an-layout">
        <aside class="an-sidebar" id="an-sidebar"></aside>
        <div class="an-main" id="an-main"><p class="view-empty">Select a map to begin.</p></div>
        <div class="an-rounds-col" id="an-rounds"></div>
      </div>
    </div>
    <div class="an-chapter" data-chapter="antistrat" hidden></div>
    <div class="an-chapter" data-chapter="scout" hidden></div>
    <div class="an-chapter" data-chapter="charts" hidden></div>`;

  const sidebarEl = el.querySelector('#an-sidebar');
  const mainEl = el.querySelector('#an-main');
  // Three columns: filters, then the map and its statistics, then the rounds.
  // On a wide window each scrolls on its own inside a window-high frame.
  const layoutEl = el.querySelector('#an-layout');
  const roundsEl = el.querySelector('#an-rounds');
  // The chapter tabs live in the page title row, not inside the panel; the
  // slot is cleared on every route change, so load() re-mounts them.
  const chaptersEl = document.createElement('nav');
  chaptersEl.className = 'an-chapters';
  chaptersEl.setAttribute('aria-label', 'Pattern finder chapters');

  function mountChapterNav() {
    document.getElementById('page-head-actions')?.replaceChildren(chaptersEl);
  }

  let chapter = 'players';
  /** @type {ReturnType<typeof createAntistratPanel> | null} */
  let antistrat = null;
  /** @type {ReturnType<typeof createPlayerScoutPanel> | null} */
  let scout = null;
  /** @type {ReturnType<typeof createChartsPanel> | null} */
  let charts = null;

  function chapterEl(key) {
    return el.querySelector(`.an-chapter[data-chapter="${key}"]`);
  }

  function renderChapterNav() {
    // Text only: the underline tab style carries no icons, and the Charts
    // icon in particular was asked off by name.
    chaptersEl.innerHTML = CHAPTERS.map(
      (c) => `<button type="button" class="an-chapter-btn${c.key === chapter ? ' active' : ''}"
        data-an-chapter="${c.key}">${escapeHtml(c.label)}</button>`
    ).join('');
  }

  function shareParams() {
    return Object.fromEntries(new URLSearchParams(window.location.search));
  }

  function applyChapterChrome({ resetShare = false } = {}) {
    for (const c of CHAPTERS) {
      const host = chapterEl(c.key);
      if (host) host.hidden = c.key !== chapter;
    }
    renderChapterNav();

    // Sidebar sub-links and the URL mirror the active chapter.
    document.querySelectorAll('[data-pf-chapter]').forEach((a) => {
      a.classList.toggle('active', a.dataset.pfChapter === chapter);
    });
    if (window.location.pathname.replace(/\/+$/, '') === '/patterns') {
      const params = new URLSearchParams(window.location.search);
      if (resetShare) {
        params.delete('v');
        params.delete('view');
      }
      if (chapter === 'players') params.delete('chapter');
      else params.set('chapter', chapter);
      const q = params.toString();
      window.history.replaceState(
        window.history.state,
        '',
        `/patterns${q ? `?${q}` : ''}`
      );
    }
  }

  function ensureCharts() {
    const host = chapterEl('charts');
    if (!charts && host) {
      charts = createChartsPanel({ escapeHtml });
      host.appendChild(charts.el);
    }
  }

  function ensureAntistrat() {
    const host = chapterEl('antistrat');
    if (!antistrat && host) {
      antistrat = createAntistratPanel({ escapeHtml });
      host.appendChild(antistrat.el);
    }
  }

  function ensureScout() {
    const host = chapterEl('scout');
    if (!scout && host) {
      scout = createPlayerScoutPanel({ escapeHtml });
      host.appendChild(scout.el);
    }
  }

  function loadCharts() {
    ensureCharts();
    charts?.load({ params: shareParams() });
  }

  function setChapter(next) {
    if (!CHAPTERS.some((c) => c.key === next)) return;
    const switching = chapter !== next;
    chapter = next;
    applyChapterChrome({ resetShare: switching });

    if (chapter === 'charts') {
      loadCharts();
      return;
    }
    if (chapter === 'antistrat') {
      // Antistrat fetches for itself. It picks a team and then a map, so its
      // team list has to span the library — handing it Pattern Finder's payload
      // would quietly limit it to whatever map that panel is showing.
      ensureAntistrat();
      // Prefer the shared payload; if it is not ready yet, antistrat self-fetches
      // so a failed / skipped Players spend cannot leave "Loading teams…" forever.
      antistrat?.load();
      return;
    }
    if (chapter === 'scout') {
      // Same reasoning: its player list spans the library, not one map.
      ensureScout();
      scout?.load();
      return;
    }
    if (payload) {
      render();
      mountSavedViews();
    } else if (switching) {
      void load();
    }
  }

  renderChapterNav();
  chaptersEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-an-chapter]');
    if (btn) setChapter(btn.dataset.anChapter);
  });

  let payload = null;
  /** Matches `statsCacheGeneration()` when `payload` was taken from the cache. */
  let payloadGeneration = -1;
  /** @type {Array<{id:string,name:string,maps:string[],teamKeys:string[]}>} */
  let players = [];
  /** @type {Array<{key:string,name:string,playerIds:string[],maps:string[]}>} */
  let teams = [];
  /** @type {string[]} */
  let maps = [];
  let loadToken = 0;
  let renderToken = 0;
  /**
   * What the results on screen answer. Filters wait for the Search button;
   * these say whether the sidebar has moved on from the last search, and
   * whether the map or the library under it changed (which searches at once).
   */
  let searchedKey = '';
  let searchedMap = '';
  /** @type {object | null} */
  let searchedPayload = null;
  /** Set when a saved view / shared link changed the page (and so painted it). */
  let viewApplied = false;
  let subjectSearch = '';
  let subjectMenuOpen = false;
  /** @type {Map<string, { meta: object|null, ticks: ArrayBuffer|null }>} */
  const tickCache = new Map();

  const state = {
    // Search opens on Dust2, already loaded; the map menu changes it.
    map: DEFAULT_MAP,
    rankOwn: '',
    rankOpp: '',
    /**
     * The queries: each asks WHAT happened WHERE (a drawn area), WHO did it,
     * WHEN, and in which rounds (won, the opening, the buys). Stored per map
     * by shapeFilters.js; answered by patternRecord.js.
     * @type {Array<object>}
     */
    shapes: [],
    /** @type {'all'|'any'|''} */
    shapeMatch: '',
    /**
     * The query builder under the list: '' is the New query button, 'what'
     * the questions to pick from, 'edit' a query's filters open (a new one in
     * `draft`, or a ready one named by `editingId`).
     * @type {''|'what'|'edit'}
     */
    builder: '',
    /** @type {object|null} a query being made: its filters, not yet its area */
    draft: null,
    editingId: '',
    /** @type {''|'rect'|'poly'|'lasso'} the map is drawing an area */
    drawMode: '',
    /**
     * Map-control drill-down. `controlSide` is the bucket whose teams the
     * leaderboard is showing ('' = the ordinary leaderboard); `controlTeam` is
     * one team inside it, which narrows the rounds list. Both are cleared
     * whenever the search itself changes, because they name a slice of a
     * result that no longer exists.
     */
    controlSide: '',
    controlTeam: '',
    /** @type {'players'|'teams'} which leaderboard the stats card shows */
    lbMode: 'players',
    /** Each statistics table's sort; no key is the server's order. */
    lbSort: {
      players: { key: '', dir: 'desc' },
      teams: { key: '', dir: 'desc' }
    }
  };

  /** Named players one query's WHO holds. */
  const WHO_PLAYERS_MAX = 10;

  /** The drawing tool an area starts with: the last one used. */
  let lastDrawTool = 'rect';
  /** Pending frame for fitLayout(), or 0. */
  let fitRaf = 0;

  /** @type {ReturnType<typeof createPresenceRadar> | null} */
  let radar = null;
  /** Survive main re-renders so wheel-zoom is not wiped every aggregate. */
  let radarView = { zoom: 1, panX: 0, panY: 0 };

  function playerById(id) {
    return players.find((p) => p.id === id) || null;
  }

  function teamByKey(key) {
    return teams.find((t) => t.key === key) || null;
  }

  /** The search in a few words, for the viewer's playlist title. */
  function subjectLabel() {
    const live = state.shapes.filter((q) => q.enabled !== false && q.geometry);
    if (!live.length) return 'All rounds';
    return live.map((q) => shapeLabel(q, state.shapes.indexOf(q))).join(' + ');
  }

  function persistShapes() {
    if (!state.map) return;
    saveShapes(state.map, state.shapes);
  }

  // ---- saved views --------------------------------------------------------
  //
  // A pattern query is a finding waiting to be written down. Saving it keeps
  // the map, the ranks and the queries together, which is the only form in
  // which any of them mean anything. Queries go through sanitizeQuery, one
  // spelling each, so a filter switched on and off compares equal to never
  // touched and a reload's share link equals the state it came from.

  const readView = () => ({
    v: 2,
    map: state.map,
    rankOwn: state.rankOwn || '',
    rankOpp: state.rankOpp || '',
    queries: state.shapes.map((q) => sanitizeQuery(q)).filter(Boolean),
    match: state.shapeMatch === 'any' ? 'any' : 'all'
  });

  /**
   * The queries of a saved view or link. One saved before queries carried
   * their own filters had them in the sidebar, applied to every area; each
   * area takes them, so the view still asks what it asked.
   */
  function viewQueries(spec) {
    if (Array.isArray(spec.queries)) return spec.queries.map((q) => sanitizeQuery(q)).filter(Boolean);
    const phases = Array.isArray(spec.phases) ? spec.phases : [];
    const shared = {
      players: Array.isArray(spec.playerIds) ? spec.playerIds : [],
      side: spec.side,
      econ: spec.econ,
      oppEcon: spec.oppEcon,
      hasAwp: spec.hasAwp,
      oppHasAwp: spec.oppHasAwp,
      result: spec.result,
      opening: spec.opening,
      roundOwn: spec.roundOwn,
      roundOpp: spec.roundOpp,
      phase: phases.length === 1 ? phases[0] : ''
    };
    const win = sanitizeTimeWindow(spec.timeWindow);
    return (Array.isArray(spec.shapes) ? spec.shapes : [])
      .map((s) => sanitizeQuery({ ...shared, ...s, window: s?.window || win }))
      .filter(Boolean);
  }

  const savedViews = createSavedViews({
    page: 'patterns',
    escapeHtml,
    read: readView,
    apply(spec) {
      if (!spec || typeof spec !== 'object') return;
      // The address bar mirrors the live state, so a reload hands back the
      // state already on screen. Re-rendering it would start a second, identical
      // search over every round.
      const before = JSON.stringify(readView());
      const mapBefore = state.map;
      state.map = String(spec.map || '');
      state.rankOwn = String(spec.rankOwn || '');
      state.rankOpp = String(spec.rankOpp || '');
      state.shapes = viewQueries(spec);
      state.shapeMatch = (spec.match ?? spec.shapeMatch) === 'any' ? 'any' : 'all';
      if (JSON.stringify(readView()) === before) return;
      closeBuilder();
      viewApplied = true;
      if (state.map !== mapBefore) {
        // Another map's view: its rounds are not the ones held, so load them
        // first, as picking the map does. The view's own queries stay.
        radarView = { zoom: 1, panX: 0, panY: 0 };
        renderSidebar();
        mountSavedViews();
        const token = loadToken;
        mainEl.innerHTML = spinnerHtml('Loading map…');
        const done = () => {
          if (token !== loadToken) return;
          render({ search: true });
          mountSavedViews();
        };
        void loadMapPayload(token).then(done, done);
        return;
      }
      render({ search: true });
      mountSavedViews();
    }
  });

  /** renderSidebar() rewrites the aside, so the strip is re-attached after it. */
  function mountSavedViews() {
    const slot = el.querySelector('#an-saved');
    if (slot && !slot.contains(savedViews.el)) slot.replaceChildren(savedViews.el);
  }

  /** The search as searchRoundsAsync() takes it. */
  function searchObj() {
    return {
      map: state.map,
      rankOwn: state.rankOwn || '',
      rankOpp: state.rankOpp || '',
      queries: state.shapes,
      match: state.shapeMatch === 'any' ? 'any' : 'all'
    };
  }

  /** Players any switched-on query names, lit in the statistics table. */
  function focusIds() {
    const out = new Set();
    for (const q of state.shapes) {
      if (q.enabled === false) continue;
      for (const id of q.players || []) out.add(id);
    }
    return [...out];
  }

  function roundSummaryLabel(rows, selected, emptyLabel) {
    if (!selected.length) return emptyLabel;
    if (selected.length === 1) {
      return rows.find((r) => r.key === selected[0])?.label || selected[0];
    }
    return `${selected.length} selected`;
  }

  /** Round-library multi-select of a query: For = its side's call, Against = theirs. */
  function roundSelectHtml(q, which) {
    const map = state.map;
    const side = q.side === 'T' || q.side === 'CT' ? q.side : '';
    if (!map || !side || !hasRoundLibrary(map)) return '';
    const oppSide = side === 'T' ? 'CT' : 'T';
    const forSide = which === 'opp' ? oppSide : side;
    const field = which === 'opp' ? 'roundOpp' : 'roundOwn';
    const selected = q[field] || [];
    const selectedSet = new Set(selected);
    const rows = roundTypeRows(map, forSide);
    if (!rows.length) return '';
    const emptyLabel = which === 'opp' ? 'Against' : 'For';
    const ariaLabel = which === 'opp' ? 'Round against' : 'Round for';
    const summary = roundSummaryLabel(rows, selected, emptyLabel);
    const checks = [
      `<label class="st-round-opt">
        <input type="checkbox" data-an-round="${field}" value="" ${selected.length ? '' : 'checked'} />
        <span>${escapeHtml(emptyLabel)}</span>
      </label>`,
      ...rows.map(
        (r) => `<label class="st-round-opt" title="${escapeHtml(r.desc || '')}">
          <input type="checkbox" data-an-round="${field}" value="${escapeHtml(r.key)}" ${
            selectedSet.has(r.key) ? 'checked' : ''
          } />
          <span>${escapeHtml(r.label)}</span>
        </label>`
      )
    ].join('');
    return `<div class="an-field">
      <details class="st-round-multi an-round-multi" data-an-round-menu="${field}">
        <summary class="site-select an-select st-round-select" aria-label="${escapeHtml(
          ariaLabel
        )}">${mbSummary('menu', escapeHtml(summary))}</summary>
        <div class="st-round-menu" role="group" aria-label="${escapeHtml(ariaLabel)}">${checks}</div>
      </details>
    </div>`;
  }

  function placeRoundMenu(details) {
    const menu = details?.querySelector?.('.st-round-menu');
    const summary = details?.querySelector?.('summary');
    if (!menu || !summary) return;
    const r = summary.getBoundingClientRect();
    menu.style.top = `${Math.round(r.bottom + 4)}px`;
    menu.style.left = `${Math.round(r.left)}px`;
    menu.style.minWidth = `${Math.round(Math.max(r.width, 180))}px`;
  }

  function closeRoundMenus(except = null) {
    for (const d of sidebarEl.querySelectorAll('details.an-round-multi[open], details.st-rank-dd[open]')) {
      if (except && d === except) continue;
      d.removeAttribute('open');
    }
  }

  function featureLabel(key) {
    return SHAPE_FEATURES.find((f) => f.key === key)?.label || key;
  }

  /**
   * What a query asks, in words: "Kill in", "Smoke + HE in", "Opening death
   * in". The utility and the duel are part of the question, so they say so.
   */
  function queryWhat(q) {
    if (q.feature === 'duel_in') return q.duel === 'kill' ? 'Kill in' : q.duel === 'death' ? 'Death in' : 'Duel in';
    if (q.feature === 'first_duel_in') {
      return q.duel === 'kill' ? 'Opening kill in' : q.duel === 'death' ? 'Opening death in' : 'First duel in';
    }
    const keys = q.feature === 'grenade_in' ? shapeUtilityKeys(q) : null;
    if (keys) return `${keys.map((k) => UTIL_ICONS.find((u) => u.key === k)?.label || k).join(' + ')} in`;
    return featureLabel(q.feature);
  }

  /** What a query is called on the map and in the playlist title: "Kill in area 2". */
  function shapeLabel(s, i) {
    return `${queryWhat(s)} area ${i + 1}`;
  }

  /** The query whose filters are open, or null. */
  function openQuery() {
    if (state.builder !== 'edit') return null;
    return state.draft || state.shapes.find((q) => q.id === state.editingId) || null;
  }

  /** Back to the New query button: nothing open, the map not drawing. */
  function closeBuilder() {
    state.builder = '';
    state.draft = null;
    state.editingId = '';
    state.drawMode = '';
    radar?.setDrawMode('');
    subjectSearch = '';
    subjectMenuOpen = false;
  }

  /** Arm the map to draw (a tool key) or put it back to panning (''). */
  function armDraw(tool) {
    state.drawMode = tool || '';
    radar?.setDrawMode(state.drawMode);
    renderSidebar();
    paintRadar();
  }

  /**
   * A change to the open query. A ready one is stored and waits for Search
   * like any other change; a new one has no area yet and is not searched.
   */
  function queryChanged(q) {
    if (q && q !== state.draft) persistShapes();
    render();
  }

  // ---- who: one field of names, per query ---------------------------------
  //
  // It reads "NAVI" or "jcobbb, frozen & 2 more" (as many names as fit). It
  // opens into what is picked, each a click away from leaving, and a search
  // that adds a team, players or roles. The open query is the one it edits.
  // A role names whoever held it in each match (queryRoles.js); with the
  // team, that team's player in the role.

  /** A role as the open query reads it: no side when the query has one. */
  function roleName(key, q) {
    const k = parseRoleKey(key);
    return k && q?.side && k.side === q.side ? k.label : roleKeyName(key);
  }

  /** What the open query's WHO names: its team first, then roles, then players. */
  function whoPicks(q) {
    const out = [];
    if (q?.team) out.push({ kind: 'team', key: q.team, label: teamByKey(q.team)?.name || q.team });
    for (const key of q?.roles || []) out.push({ kind: 'role', key, label: roleName(key, q) });
    for (const id of q?.players || []) out.push({ kind: 'player', key: id, label: playerById(id)?.name || id });
    return out;
  }

  /** The icon of a WHO pick. */
  function whoIcon(kind) {
    return kind === 'team' ? 'groups' : kind === 'role' ? 'team-positions' : 'person';
  }

  /** "a, b & c", or "a, b & 2 more" once the rest no longer fit. */
  function namesText(names, shown) {
    const rest = names.length - shown;
    const head = names.slice(0, shown);
    if (rest > 0) return `${head.join(', ')} & ${rest} more`;
    if (head.length < 2) return head[0] || '';
    return `${head.slice(0, -1).join(', ')} & ${head[head.length - 1]}`;
  }

  let fitCtx = null;
  /** Write as many names into the field as its width holds. */
  function fitWho() {
    const label = sidebarEl.querySelector('.an-who-text');
    if (!label) return;
    const names = whoPicks(openQuery()).map((p) => p.label);
    if (!names.length) {
      label.textContent = 'Anyone';
      return;
    }
    const width = label.clientWidth;
    if (!width) return;
    fitCtx ||= document.createElement('canvas').getContext('2d');
    const cs = getComputedStyle(label);
    fitCtx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    for (let shown = names.length; shown >= 1; shown--) {
      const text = namesText(names, shown);
      if (shown === 1 || fitCtx.measureText(text).width <= width) {
        label.textContent = text;
        return;
      }
    }
  }

  function whoHtml(q) {
    const picks = whoPicks(q);
    const n = picks.length;
    const kind = !n ? 'everyone' : n === 1 ? whoIcon(picks[0].kind) : 'groups';
    const rows = picks
      .map(
        (p) => `<button type="button" class="an-who-row" data-remove-who="${escapeHtml(`${p.kind}|${p.key}`)}" title="Remove">
          ${icon(whoIcon(p.kind), { size: 16, cls: 'an-who-kind' })}<span>${escapeHtml(
            p.label
          )}</span>${icon('close', { size: 16, cls: 'an-who-x' })}
        </button>`
      )
      .join('');
    const full = (q.players?.length || 0) >= WHO_PLAYERS_MAX && q.team;
    return `<div class="an-who${subjectMenuOpen ? ' is-open' : ''}${n ? ' has-value' : ''}" id="an-subject-typeahead">
      <button type="button" class="an-who-field" data-an-who aria-expanded="${subjectMenuOpen ? 'true' : 'false'}" aria-label="Who"${
        n ? ` title="${escapeHtml(picks.map((p) => p.label).join(', '))}"` : ''
      }>${mbSummary(kind, `<span class="an-who-text">${escapeHtml(n ? picks.map((p) => p.label).join(', ') : 'Anyone')}</span>`)}</button>
      <div class="an-who-panel"${subjectMenuOpen ? '' : ' hidden'}>
        ${n ? `<div class="an-who-list" role="list" aria-label="Picked">${rows}</div>` : ''}
        ${
          full
            ? `<p class="an-who-limit">Limit ${WHO_PLAYERS_MAX} players</p>`
            : mbWrap(
                'search',
                `<input type="search" class="site-input" id="an-subject-search"
                placeholder="Add a team, players or roles" spellcheck="false" autocomplete="off"
                value="${escapeHtml(subjectSearch)}" aria-label="Add a team, players or roles" />`
              )
        }
        <div class="an-who-suggest" id="an-subject-menu" hidden></div>
      </div>
    </div>`;
  }

  /** Open or close the who field without redrawing the sidebar. */
  function setWhoOpen(open) {
    subjectMenuOpen = Boolean(open);
    const who = sidebarEl.querySelector('#an-subject-typeahead');
    if (!who) return;
    who.classList.toggle('is-open', subjectMenuOpen);
    who.querySelector('[data-an-who]')?.setAttribute('aria-expanded', subjectMenuOpen ? 'true' : 'false');
    const panel = who.querySelector('.an-who-panel');
    if (panel) panel.hidden = !subjectMenuOpen;
    if (!subjectMenuOpen) {
      subjectSearch = '';
      const input = who.querySelector('#an-subject-search');
      if (input) input.value = '';
    }
    refreshSubjectMenu();
    if (subjectMenuOpen) who.querySelector('#an-subject-search')?.focus();
  }

  /**
   * Suggestions under the search: teams, roles and players matching what was
   * typed, or the teams and roles while nothing is picked yet. A team names
   * the side of the round the query is about; roles and players name who in it.
   * Roles only once the library has them, and those of the query's side.
   * @returns {{ kind: 'team'|'role'|'player', key: string, label: string, sub?: string }[]}
   */
  function subjectSuggestions(q) {
    const typed = subjectSearch.trim().toLowerCase();
    const picked = new Set(q?.players || []);
    const out = [];
    if (typed || !whoPicks(q).length) {
      // Roles first: a handful, where twelve teams would push them out of
      // sight. With no side, the five tactical ones until something is typed.
      if (state.map && payloadHasRoles(payload) && (q?.roles?.length || 0) < QUERY_ROLES_MAX) {
        const pickedRoles = new Set(q?.roles || []);
        for (const r of queryRoleOptions(state.map, q?.side || '')) {
          const label = roleName(r.key, q);
          if (pickedRoles.has(r.key)) continue;
          if (typed ? !label.toLowerCase().includes(typed) : !q?.side && !r.tactical) continue;
          out.push({ kind: 'role', key: r.key, label });
        }
      }
      const teamHits = teams
        .filter((t) => t.key !== q?.team)
        .filter((t) => !typed || t.name.toLowerCase().includes(typed) || t.key.includes(typed))
        .slice(0, typed ? 8 : 12);
      for (const t of teamHits) {
        out.push({ kind: 'team', key: t.key, label: t.name, sub: `${t.playerIds.length}` });
      }
    }
    if (typed && (q?.players?.length || 0) < WHO_PLAYERS_MAX) {
      const playerHits = players
        .filter((p) => !picked.has(p.id))
        .filter((p) => p.name.toLowerCase().includes(typed) || p.id.toLowerCase().includes(typed))
        .slice(0, 20);
      for (const p of playerHits) out.push({ kind: 'player', key: p.id, label: p.name });
    }
    return out;
  }

  /** The suggestion list, without redrawing the field around it. */
  function refreshSubjectMenu() {
    const menu = sidebarEl.querySelector('#an-subject-menu');
    if (!menu) return;
    const q = openQuery();
    const show = Boolean(q) && subjectMenuOpen && (subjectSearch.trim().length >= 1 || !whoPicks(q).length);
    menu.hidden = !show;
    if (!show) return;
    const opts = subjectSuggestions(q);
    if (!opts.length) {
      menu.innerHTML = `<p class="an-who-empty">No matches</p>`;
      return;
    }
    const row = (o) => `<button type="button" class="an-who-add" data-pick-who="${escapeHtml(`${o.kind}|${o.key}`)}">
        ${icon(whoIcon(o.kind), { size: 18, cls: 'mb-icon' })}
        <span class="an-who-add-name">${escapeHtml(o.label)}</span>
        ${o.sub ? `<span class="an-who-add-sub">${escapeHtml(o.sub)}</span>` : ''}
        ${icon('add', { size: 18, cls: 'an-who-plus' })}
      </button>`;
    const teamRows = opts.filter((o) => o.kind === 'team').map(row).join('');
    const roleRows = opts.filter((o) => o.kind === 'role').map(row).join('');
    const playerRows = opts.filter((o) => o.kind === 'player').map(row).join('');
    menu.innerHTML = `${roleRows ? `<p class="an-who-group">Roles</p>${roleRows}` : ''}${
      teamRows ? `<p class="an-who-group">Teams</p>${teamRows}` : ''
    }${playerRows ? `<p class="an-who-group">Players</p>${playerRows}` : ''}`;
  }

  const BUY_OPTIONS = Object.entries(ECONOMIES).map(([code, e]) => [code, e.label || economyLabel(Number(code))]);

  /** A buy filter of the open query: one menu, "Has AWP" at its foot (as the Database). */
  function buyHtml(q, field, awpField, placeholder, iconKind) {
    const v = q[field];
    return buyMenuHtml({
      field,
      value: typeof v === 'number' ? v : null,
      placeholder,
      iconKind,
      options: BUY_OPTIONS,
      awpOn: Boolean(q[awpField]),
      pickAttr: 'data-q-buy',
      awpInputAttrs: `data-q-awp="${awpField}"`,
      cls: 'an-round-multi'
    });
  }

  /** Joined options; clicking the lit one again clears it. */
  function switchHtml(attr, current, options, label) {
    return `<div class="rp-seg st-switch" role="group" aria-label="${escapeHtml(label)}">${options
      .map(
        (o) =>
          `<button type="button" class="rp-seg-btn${current === o.key ? ' active' : ''}" ${attr}="${o.key}">${escapeHtml(
            o.label
          )}</button>`
      )
      .join('')}</div>`;
  }

  /** The map menu: each map's logo and name, as the Database and Demo Manager. */
  function mapMenuHtml() {
    const label = state.map ? MAPS[state.map]?.name || state.map : 'Map';
    const counts = rosterMapCounts(roster, { players: [] });
    const rows = maps
      .map((code) => {
        const src = mapIcon(code);
        return `<button type="button" class="st-buy-opt st-map-opt${code === state.map ? ' active' : ''}${mapEmptyClass(
          counts,
          code
        )}" data-an-map-pick="${escapeHtml(code)}">${
          src
            ? `<img class="rp-check-map" src="${escapeHtml(src)}" alt="" width="20" height="20" loading="lazy" draggable="false" />`
            : '<span class="rp-check-map"></span>'
        }<span>${escapeHtml(MAPS[code]?.name || code)}</span>${mapCountHtml(counts, code)}</button>`;
      })
      .join('');
    return `<details class="st-round-multi an-round-multi st-map-dd" data-map-menu>
      <summary class="site-select an-select st-round-select" aria-label="Map">${mbSummary('map', escapeHtml(label))}</summary>
      <div class="st-round-menu st-map-menu" role="group" aria-label="Map">${rows}</div>
    </details>`;
  }

  // ---- when: phase, round time, alive ------------------------------------

  /** The ends of a clock window as the Database timeline writes them. */
  function clockEdges(win) {
    const w = sanitizeTimeWindow(win);
    if (!w) return ['Start', 'End'];
    return [
      w.from <= 0 ? 'Start' : clockLeft(w.from),
      w.to >= SHAPE_WINDOW_MAX_SECONDS ? 'End' : clockLeft(w.to)
    ];
  }

  /** The Database's round timeline: Start, two handles, End. Red once narrowed. */
  function clockHtml(key, win) {
    const [a, b] = clockEdges(win);
    return `<div class="st-zone-time an-clock${sanitizeTimeWindow(win) ? ' is-set' : ''}" data-an-clock="${escapeHtml(key)}">
      <span class="st-zone-time-edge" data-clock-from>${a}</span>
      <div class="st-zone-time-slot"></div>
      <span class="st-zone-time-edge" data-clock-to>${b}</span>
    </div>`;
  }

  /** Four utility chips; none lit means any type. */
  function utilChipsHtml(attr, u, { prefix = '', titleKey = 'title' } = {}) {
    const picked = new Set(utilPicked(u));
    return `<div class="an-util-chips" role="group" aria-label="Utility">${UTIL_ICONS.map(
      (x) => `<button type="button" class="ds-chip an-util-chip${picked.has(x.key) ? ' active' : ''}" ${attr}="${escapeHtml(
        prefix + x.key
      )}" title="${escapeHtml(x[titleKey])}" aria-label="${escapeHtml(x[titleKey])}" aria-pressed="${
        picked.has(x.key) ? 'true' : 'false'
      }">${icon(x.key, { size: 18 })}</button>`
    ).join('')}</div>`;
  }

  /** How many of one team were alive: a small menu, Any or 5 down to 1. */
  function aliveMenuHtml(q, which) {
    const cur = Number(q.alive?.[which]) || 0;
    const label = which === 'own' ? 'Team alive' : 'Enemy alive';
    // Text, like the buy pair under it: the set has no icon for the enemy.
    const name = which === 'own' ? 'Team' : 'Enemy';
    const rows = [0, 5, 4, 3, 2, 1]
      .map(
        (n) => `<button type="button" class="st-buy-opt${n === cur ? ' active' : ''}" data-q-alive="${which}|${n}">${
          n ? n : 'Any'
        }</button>`
      )
      .join('');
    return `<details class="st-round-multi an-round-multi an-alive-dd" data-alive-menu="${which}">
      <summary class="site-select an-select st-round-select${cur ? ' is-set' : ''}" aria-label="${label}" title="${label}"><span class="mb-summary"><span class="mb-label">${name}${
        cur ? ` ${cur}` : ''
      }</span></span></summary>
      <div class="st-round-menu st-buy-menu" role="group" aria-label="${label}">${rows}</div>
    </details>`;
  }

  // ---- queries: New query, then what, then its filters and area -----------
  //
  // 1. New query.  2. What to ask.  3. Its filters (who, when, which rounds)
  // and the drawing tool, with the map already drawing.  4. Drawn, it is ready:
  // a card that reads the question back, ticked on or off, opened to edit.

  /** The question's icon. */
  function queryIcon(q) {
    if (q.feature === 'duel_in') return q.duel === 'death' ? 'lost' : 'crosshair';
    return RULE_ICONS[q.feature] || 'person';
  }

  /** "Full buy v Eco", "Full buy", "v Eco", with AWP marks; '' for any. */
  function buysText(q) {
    const name = (v) => (typeof v === 'number' ? economyLabel(v) : '');
    const own = `${name(q.econ)}${q.hasAwp ? ' + AWP' : ''}`.trim();
    const opp = `${name(q.oppEcon)}${q.oppHasAwp ? ' + AWP' : ''}`.trim();
    if (own && opp) return `${own} v ${opp}`;
    if (own) return own;
    if (opp) return `v ${opp}`;
    return '';
  }

  /** The card's second line: who, when and which rounds, in a few words. */
  function querySummary(q) {
    const parts = [];
    const names = whoPicks(q).map((p) => p.label);
    let who = names.length ? namesText(names, 2) : '';
    if (q.side) who = who ? `${who} (${q.side})` : q.side;
    if (q.count) who = `${who ? `${who}, ` : ''}${q.count}+ at once`;
    if (who) parts.push(who);
    if (q.phase) parts.push(PHASE_OPTS.find((p) => p.key === q.phase)?.label || q.phase);
    if (q.window) parts.push(windowLabel(q));
    const own = Number(q.alive?.own) || 0;
    const opp = Number(q.alive?.opp) || 0;
    if (own && opp) parts.push(`${own}v${opp} alive`);
    else if (own) parts.push(`${own} alive`);
    else if (opp) parts.push(`${opp} enemies alive`);
    if (q.result) parts.push(q.result === 'won' ? 'Won' : 'Lost');
    if (q.opening) parts.push(q.opening === 'won' ? '5v4' : '4v5');
    const buys = buysText(q);
    if (buys) parts.push(buys);
    return parts.length ? parts.join(' · ') : 'Anyone, any round';
  }

  /**
   * How many filters a query holds: one per control set (team, players, side,
   * at once, phase, clock, each alive count, result, opening, each buy, each
   * AWP, each round call). What it asks (kill or death, which utility) is in
   * its name, not counted. Map control's clock is part of the question.
   */
  function queryFilterCount(q) {
    if (q.feature === 'map_control') return 0;
    const set = [
      q.team,
      q.roles?.length,
      q.players?.length,
      q.side,
      q.feature === 'player_in' && q.count >= 2,
      q.phase,
      sanitizeTimeWindow(q.window),
      Number(q.alive?.own) > 0,
      Number(q.alive?.opp) > 0,
      q.result,
      q.opening,
      typeof q.econ === 'number',
      q.hasAwp,
      typeof q.oppEcon === 'number',
      q.oppHasAwp,
      q.side && q.roundOwn?.length,
      q.side && q.roundOpp?.length
    ];
    return set.filter(Boolean).length;
  }

  /** A ready query: tick, the question and its area, how many filters, edit, remove. */
  function queryCardHtml(q, i) {
    const off = q.enabled === false;
    const id = escapeHtml(q.id);
    const n = queryFilterCount(q);
    return `<div class="an-q${off ? ' is-off' : ''}" data-q="${id}">
      <button type="button" class="an-q-tick${off ? '' : ' is-on'}" data-q-toggle="${id}" role="switch" aria-checked="${
        off ? 'false' : 'true'
      }" title="${off ? 'Turn on' : 'Turn off'}" aria-label="${off ? 'Turn on' : 'Turn off'}"><span class="an-q-dot">${icon('check', { size: 14 })}</span></button>
      <button type="button" class="an-q-body" data-q-edit="${id}" title="Edit">
        ${icon(queryIcon(q), { size: 18, cls: 'mb-icon' })}
        <span class="an-q-text">
          <span class="an-q-what">${escapeHtml(queryWhat(q))}</span>
          <span class="an-q-area">Area ${i + 1}</span>
        </span>
        ${
          n
            ? `<span class="an-q-more" title="${escapeHtml(querySummary(q))}" aria-label="${n} filter${
                n === 1 ? '' : 's'
              }">+${n}</span>`
            : ''
        }
      </button>
      <button type="button" class="an-rule-btn" data-q-edit="${id}" title="Edit" aria-label="Edit">${icon('edit', {
        size: 16
      })}</button>
      <button type="button" class="an-rule-btn" data-q-del="${id}" title="Remove" aria-label="Remove">${icon('close', {
        size: 18
      })}</button>
    </div>`;
  }

  /** The drawing tools, and what the armed one wants from the map. */
  function whereHtml(q) {
    const fresh = q === state.draft;
    const tool = DRAW_TOOLS.find((t) => t.key === state.drawMode) || null;
    const hint = tool ? tool.hint : fresh ? 'Pick a tool, then draw the area on the map' : 'Pick a tool to redraw the area';
    return `<div class="an-rule-tools">
        ${switchHtml('data-an-draw-tool', state.drawMode, DRAW_TOOLS, 'Drawing tool')}
        ${
          state.drawMode === 'poly'
            ? `<button type="button" class="ds-chip an-rule-finish" data-an-poly-done>${icon('check', {
                size: 16
              })}<span class="ds-chip-label">Finish</span></button>`
            : ''
        }
      </div>
      <p class="an-rule-hint">${escapeHtml(hint)}</p>`;
  }

  /** Step 3: the open query's filters, and the area. */
  function queryEditorHtml(q) {
    const fresh = q === state.draft;
    const i = state.shapes.indexOf(q);
    const head = `<div class="an-q-head">
        <span class="an-rule-what">${icon(queryIcon(q), { size: 18, cls: 'mb-icon' })}<span>${escapeHtml(queryWhat(q))}</span></span>
        ${fresh ? '' : `<span class="an-rule-area">${icon('zone-select', { size: 16 })}<span>Area ${i + 1}</span></span>`}
        <button type="button" class="an-rule-btn" data-q-close title="${fresh ? 'Cancel' : 'Done'}" aria-label="${
          fresh ? 'Cancel' : 'Done'
        }">${icon(fresh ? 'close' : 'check', { size: 18 })}</button>
      </div>`;
    if (q.feature === 'map_control') {
      return `<div class="an-q-editor" data-q-open="${escapeHtml(q.id)}">
        ${head}
        <p class="an-q-sec">When</p>
        ${clockHtml(q.id, q.window)}
        <p class="an-q-sec">Where</p>
        ${whereHtml(q)}
      </div>`;
    }
    const duel =
      q.feature === 'duel_in' || q.feature === 'first_duel_in'
        ? switchHtml(
            'data-q-duel',
            q.duel || '',
            [
              { key: 'kill', label: 'Kill' },
              { key: 'death', label: 'Death' }
            ],
            'Kill or death'
          )
        : '';
    const util = q.feature === 'grenade_in' ? utilChipsHtml('data-q-util', q.utility || defaultUtility()) : '';
    const sideSeg = `<div class="rp-seg rp-seg-side" role="group" aria-label="Side">
        <button type="button" class="rp-seg-btn${q.side === 'T' ? ' active' : ''}" data-q-side="T" aria-label="T" title="T">
          <img src="/icons/icon_t.png" alt="" width="16" height="16" draggable="false" />
        </button>
        <button type="button" class="rp-seg-btn${q.side === 'CT' ? ' active' : ''}" data-q-side="CT" aria-label="CT" title="CT">
          <img src="/icons/icon_ct.png" alt="" width="16" height="16" draggable="false" />
        </button>
      </div>`;
    const count =
      q.feature === 'player_in'
        ? `<div class="an-q-count" role="group" aria-label="Players at once" title="Players at once">${[2, 3, 4, 5]
            .map(
              (n) =>
                `<button type="button" class="ds-chip an-q-count-chip${q.count === n ? ' active' : ''}" data-q-count="${n}" aria-pressed="${
                  q.count === n ? 'true' : 'false'
                }">${n === 5 ? '5' : `${n}+`}</button>`
            )
            .join('')}</div>`
        : '';
    return `<div class="an-q-editor" data-q-open="${escapeHtml(q.id)}">
      ${head}
      ${duel || util ? `<div class="an-q-what-opts">${duel}${util}</div>` : ''}
      <p class="an-q-sec">Who</p>
      ${whoHtml(q)}
      <div class="an-q-row">${sideSeg}${count}</div>
      <p class="an-q-sec">When</p>
      ${switchHtml('data-q-phase', q.phase || '', PHASE_OPTS, 'Phase')}
      ${clockHtml(q.id, q.window)}
      <div class="an-q-alive">
        <span class="an-q-label">Alive</span>
        ${aliveMenuHtml(q, 'own')}
        <span class="an-q-vs">v</span>
        ${aliveMenuHtml(q, 'opp')}
      </div>
      <p class="an-q-sec">Rounds</p>
      <div class="an-q-pair">
        ${switchHtml(
          'data-q-result',
          q.result || '',
          [
            { key: 'won', label: 'Won' },
            { key: 'lost', label: 'Lost' }
          ],
          'Result'
        )}
        ${switchHtml(
          'data-q-opening',
          q.opening || '',
          [
            { key: 'won', label: '5v4' },
            { key: 'lost', label: '4v5' }
          ],
          'Opening'
        )}
      </div>
      <div class="an-buy-pair">
        ${buyHtml(q, 'econ', 'hasAwp', "Team's buy", 'buy')}
        <button type="button" class="st-econ-swap" data-q-econ-swap title="Swap" aria-label="Swap">${mbIcon('swap', 18)}</button>
        ${buyHtml(q, 'oppEcon', 'oppHasAwp', 'Enemy buy', 'enemy-buy')}
      </div>
      ${roundSelectHtml(q, 'own')}
      ${roundSelectHtml(q, 'opp')}
      <p class="an-q-sec">Where</p>
      ${whereHtml(q)}
    </div>`;
  }

  /** Steps 1 and 2: New query, then the questions to pick from. */
  function builderHtml() {
    if (state.builder === 'what') {
      return `<div class="an-q-pick">
        <div class="an-q-head">
          <span class="an-rule-what">${icon('add', { size: 18, cls: 'mb-icon' })}<span>New query</span></span>
          <button type="button" class="an-rule-btn" data-q-close title="Cancel" aria-label="Cancel">${icon('close', {
            size: 18
          })}</button>
        </div>
        <div class="an-rule-add" role="group" aria-label="What">${SHAPE_FEATURES.map(
          (f) => `<button type="button" class="an-rule-add-btn" data-q-what="${f.key}">${icon(
            f.key === 'duel_in' ? 'crosshair' : RULE_ICONS[f.key],
            { size: 18, cls: 'mb-icon' }
          )}<span>${escapeHtml(f.label)}</span></button>`
        ).join('')}</div>
      </div>`;
    }
    if (state.builder === 'edit' && state.draft) return queryEditorHtml(state.draft);
    if (state.builder === 'edit') return '';
    return `<button type="button" class="an-q-new" data-q-new>${icon('add', { size: 18 })}<span>New query</span></button>`;
  }

  /** The Queries box: every query, how they combine, and the builder. */
  function queriesHtml() {
    const live = state.shapes.filter((s) => s.enabled !== false).length;
    const open = openQuery();
    const match =
      live >= 2
        ? switchHtml(
            'data-an-match-btn',
            state.shapeMatch === 'any' ? 'any' : 'all',
            [
              { key: 'all', label: 'Match all' },
              { key: 'any', label: 'Match any' }
            ],
            'Match'
          )
        : '';
    const cards = state.shapes
      .map((q, i) => (open === q ? queryEditorHtml(q) : queryCardHtml(q, i)))
      .join('');
    return `<div class="rp-fbox an-fbox an-queries" role="group" aria-label="Queries">
      <p class="an-side-title">Queries${
        state.shapes.length
          ? `<span class="an-side-count">${live}${live !== state.shapes.length ? ` / ${state.shapes.length}` : ''}</span>`
          : ''
      }</p>
      ${match}
      ${cards ? `<div class="an-query-list">${cards}</div>` : ''}
      ${builderHtml()}
    </div>`;
  }

  function renderSidebar() {
    const ready = Boolean(state.map);

    sidebarEl.classList.toggle('an-sidebar--pick', !state.map);
    sidebarEl.innerHTML = `
      <div class="an-field an-saved" id="an-saved"></div>
      <div class="rp-fbox an-fbox">
        <div class="an-field">${mapMenuHtml()}</div>
        <div class="an-field">
          ${rankFilterHtml({
            own: state.rankOwn,
            opp: state.rankOpp,
            summaryClass: 'site-select an-select st-rank-summary'
          })}
        </div>
      </div>

      <div class="an-side-block" ${ready ? '' : 'hidden'}>
        ${queriesHtml()}

        <div class="an-actions">
          <button type="button" class="rp-filters-clear an-clear" data-an-clear>${mbIcon('filter-off')}<span>Clear</span></button>
          <button type="button" class="an-search${searchPending() ? ' is-pending' : ''}" data-an-search>${mbIcon('search', 16)}<span>Search</span></button>
        </div>
      </div>`;

    refreshSubjectMenu();
    fitWho();
    mountClocks();
  }

  /** Mount the open query's round timeline. */
  function mountClocks() {
    for (const host of sidebarEl.querySelectorAll('[data-an-clock]')) {
      const key = host.dataset.anClock;
      const shape = state.draft?.id === key ? state.draft : state.shapes.find((s) => s.id === key);
      if (!shape) continue;
      const cur = shape.window;
      const from = cur?.from ?? 0;
      const to = cur?.to ?? SHAPE_WINDOW_MAX_SECONDS;
      const fromEl = host.querySelector('[data-clock-from]');
      const toEl = host.querySelector('[data-clock-to]');
      const paint = (a, b) => {
        const [x, y] = clockEdges({ from: a, to: b });
        if (fromEl) fromEl.textContent = x;
        if (toEl) toEl.textContent = y;
        host.classList.toggle('is-set', Boolean(sanitizeTimeWindow({ from: a, to: b })));
      };
      /** Which handle moved, deduced by comparing against the last report. */
      let last = { from, to };
      const slider = createRangeSlider({
        min: 0,
        max: SHAPE_WINDOW_MAX_SECONDS,
        from,
        to,
        step: 1,
        label: 'Round time',
        onChange: (a, b) => {
          // A control area may not span more than twenty seconds: the handles
          // are held apart rather than allowed into a state the search then
          // refuses. The handle that moved keeps its place.
          if (shape.feature === 'map_control' && b - a > MAP_CONTROL_MAX_SECONDS) {
            if (a !== last.from) b = a + MAP_CONTROL_MAX_SECONDS;
            else a = b - MAP_CONTROL_MAX_SECONDS;
            a = Math.max(0, a);
            b = Math.min(SHAPE_WINDOW_MAX_SECONDS, b);
            slider.set(a, b);
          }
          last = { from: a, to: b };
          paint(a, b);
          // Full span means "no window" so the stored query stays clean.
          // Control always keeps one.
          if (shape.feature !== 'map_control' && a <= 0 && b >= SHAPE_WINDOW_MAX_SECONDS) delete shape.window;
          else shape.window = { from: a, to: b };
          if (shape !== state.draft) persistShapes();
          scheduleWindowRerender();
        }
      });
      host.querySelector('.st-zone-time-slot')?.replaceChildren(slider.el);
    }
  }

  /** The stretch a new control query starts on: 1:20 to 1:00, where most calls are judged. */
  function defaultControlWindow() {
    const to = SHAPE_WINDOW_MAX_SECONDS - 60;
    return { from: to - MAP_CONTROL_MAX_SECONDS, to };
  }

  /** A timeline moved: the search waits for Search; the link a beat later. */
  let windowRerenderTimer = 0;
  function scheduleWindowRerender() {
    syncSearchButton();
    clearTimeout(windowRerenderTimer);
    windowRerenderTimer = setTimeout(() => savedViews.touch(), 350);
  }

  function renderRadarCard() {
    return `<section class="an-card an-breakdown">
      <header class="an-card-head an-break-head">
        <h3 class="an-section-title">Map selections</h3>
        <span class="an-radar-hint">Scroll to zoom · drag to pan · double-click to reset</span>
      </header>
      <div class="an-break-body">
        <div class="an-radar-wrap" id="an-radar-wrap">
          <canvas class="an-radar" id="an-radar" aria-label="Selection radar"></canvas>
        </div>
      </div>
    </section>`;
  }

  /** The Players | Teams switch in the statistics card head. */
  function lbModeSwitchHtml() {
    const btn = (key, label, icon) =>
      `<button type="button" class="seg-tab${
        state.lbMode === key ? ' active' : ''
      }" data-an-lb-mode="${key}">${mbIcon(icon)}${label}</button>`;
    return `<div class="st-tabs an-lb-tabs">${btn('players', 'Players', 'player')}${btn(
      'teams',
      'Teams',
      'team'
    )}</div>`;
  }

  /**
   * The whole leaderboard, not a window onto it.
   *
   * Both tables used to be sliced to the first 40 rows. There was no marker of
   * any kind — the table simply stopped, inside a scroller, which reads as the
   * end of the data rather than the end of the page. On a library with
   * thousands of players that is the top 40 by rating being presented as the
   * league. The card scrolls; the rows are the answer to the search; show them.
   */
  /** Sortable columns of the two statistics tables, in table order. */
  const LB_COLUMNS = {
    players: [
      { key: 'rank', label: '#', text: true },
      { key: 'name', label: 'Player', text: true },
      { key: 'rounds', label: 'R' },
      { key: 'rating', label: 'Rating' },
      { key: 'kd', label: 'K/D' },
      { key: 'adr', label: 'ADR' },
      { key: 'kast', label: 'KAST' }
    ],
    teams: [
      { key: 'rank', label: '#', text: true },
      { key: 'name', label: 'Team', text: true },
      { key: 'rounds', label: 'R' },
      { key: 'roundsWon', label: 'W' },
      { key: 'roundWinrate', label: 'Round WR' },
      { key: 'avgRating', label: 'Avg rating' }
    ]
  };

  /**
   * Rows in the order the open table is sorted by. '#' is the order the server
   * ranked them in; numbers start high, names A to Z; a missing value sorts
   * last either way, and ties keep the server's order.
   */
  function sortLbRows(rows, mode) {
    const sort = state.lbSort[mode];
    const indexed = rows.map((r, i) => ({ r, i }));
    if (!sort?.key) return indexed;
    const dir = sort.dir === 'asc' ? 1 : -1;
    const value = (x) => {
      if (sort.key === 'rank') return x.i;
      if (sort.key === 'name') return String(x.r.name || x.r.key || x.r.id || '').toLowerCase();
      const v = Number(x.r[sort.key]);
      return Number.isFinite(v) ? v : null;
    };
    return indexed.sort((a, b) => {
      const va = value(a);
      const vb = value(b);
      if (va === null || vb === null) return va === vb ? a.i - b.i : va === null ? 1 : -1;
      const c = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
      return c ? c * dir : a.i - b.i;
    });
  }

  function lbHeadHtml(mode) {
    const sort = state.lbSort[mode];
    return LB_COLUMNS[mode]
      .map((c) => {
        const on = sort.key === c.key;
        const arrow = on ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '';
        return `<th class="an-lb-th${on ? ' sorted' : ''}" data-an-lb-sort="${c.key}" aria-sort="${
          on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'
        }" title="Sort by ${escapeHtml(c.label)}">${escapeHtml(c.label)}${arrow}</th>`;
      })
      .join('');
  }

  /** A header click: the same column flips, another starts at its natural end. */
  function setLbSort(key) {
    const mode = state.lbMode === 'teams' ? 'teams' : 'players';
    const col = LB_COLUMNS[mode].find((c) => c.key === key);
    if (!col) return;
    const cur = state.lbSort[mode];
    state.lbSort[mode] =
      cur.key === key
        ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: col.text ? 'asc' : 'desc' };
  }

  function renderLeaderboard(rows, teamRows, focusIds, roundCount) {
    const n = state.lbMode === 'teams' ? teamRows.length : rows.length;
    const what = state.lbMode === 'teams' ? 'team' : 'player';
    const head = `<header class="an-card-head an-lb-head">
        <h3 class="an-section-title">Statistics <small>${roundCount.toLocaleString()} rounds${
          n ? ` · ${n.toLocaleString()} ${what}${n === 1 ? '' : 's'}` : ''
        }</small></h3>
        ${lbModeSwitchHtml()}
      </header>`;

    if (state.lbMode === 'teams') {
      if (!teamRows.length) {
        return `<section class="an-card an-lb">${head}<p class="view-empty">No teams on matching rounds.</p></section>`;
      }
      return `<section class="an-card an-lb">
        ${head}
        <div class="an-lb-scroll">
          <table class="an-lb-table">
            <thead>
              <tr>${lbHeadHtml('teams')}</tr>
            </thead>
            <tbody>
              ${sortLbRows(teamRows, 'teams')
                .map(
                  ({ r: t }, i) => `<tr class="an-lb-row">
                    <td>${i + 1}</td>
                    <td class="an-lb-name">${escapeHtml(t.name || t.key)}</td>
                    <td>${t.rounds}</td>
                    <td>${t.roundsWon}</td>
                    <td>${fmt(t.roundWinrate, 1)}%</td>
                    <td>${fmt(t.avgRating)}</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>`;
    }

    if (!rows.length) {
      return `<section class="an-card an-lb">${head}<p class="view-empty">No players on matching rounds.</p></section>`;
    }
    const focus = new Set(focusIds || []);
    return `<section class="an-card an-lb">
      ${head}
      <div class="an-lb-scroll">
        <table class="an-lb-table">
          <thead>
            <tr>${lbHeadHtml('players')}</tr>
          </thead>
          <tbody>
            ${sortLbRows(rows, 'players')
              .map(({ r: p }, i) => {
                const on = focus.has(p.id) ? ' focus' : '';
                return `<tr class="an-lb-row${on}">
                  <td>${i + 1}</td>
                  <td class="an-lb-name">${escapeHtml(p.name || p.id)}</td>
                  <td>${p.rounds}</td>
                  <td>${fmt(p.rating)}</td>
                  <td>${fmt(p.kd)}</td>
                  <td>${fmt(p.adr, 1)}</td>
                  <td>${fmt(p.kast, 1)}%</td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>
    </section>`;
  }

  /** file -> { demo, row } over the payload in hand, rebuilt when it changes. */
  let fileIndex = new Map();
  let fileIndexFor = null;
  function roundOf(file) {
    if (fileIndexFor !== payload) {
      fileIndex = new Map();
      fileIndexFor = payload;
      for (const demo of payload?.demos || []) {
        for (const row of demo.rounds || []) {
          if (row?.f && !fileIndex.has(row.f)) fileIndex.set(row.f, { demo, row });
        }
      }
    }
    return fileIndex.get(file) || null;
  }

  /** One side of a round row: the Demo Manager's crest and the team name. */
  function roundTeamHtml(name) {
    const label = String(name || '').trim() || 'Unknown';
    return `<span class="an-round-team">${crestHtml(label, teamCrestKey(label), escapeHtml)}<span class="an-round-team-name">${escapeHtml(
      label
    )}</span></span>`;
  }

  /**
   * The rounds the search matched, in their own column: newest match first,
   * its rounds in order, each with the two teams and a Play button.
   *
   * @param {object} agg
   * @param {Set<string>|null} [only]  map-control drill-down, when one is open
   */
  function renderRounds(agg, only = null) {
    const phaseLabel = (p) => PHASE_OPTS.find((o) => o.key === p)?.label || p;
    const list = (agg.files || [])
      .filter((file) => !only || only.has(file))
      .map((file) => {
        const hit = roundOf(file);
        return {
          file,
          // The phases the queries matched in, as the row's note: "Early, Late".
          phases: phaseNames(agg.phases?.get(file) || 0).map(phaseLabel),
          demo: hit?.demo || null,
          round: Number(hit?.row?.n) || 0,
          when: Number(hit?.demo?.uploadedAt) || 0
        };
      });
    list.sort(
      (a, b) =>
        b.when - a.when ||
        String(a.demo?.id || '').localeCompare(String(b.demo?.id || '')) ||
        a.round - b.round ||
        a.file.localeCompare(b.file)
    );
    if (!list.length) {
      return `<section class="an-card an-rounds"><p class="view-empty">No rounds to play.</p></section>`;
    }
    return `<section class="an-card an-rounds">
      <header class="an-card-head an-rounds-head">
        <h3 class="an-section-title">Rounds <small>${list.length.toLocaleString()}</small></h3>
        <button type="button" class="btn primary btn-sm" id="an-play-all">Play in Timeline</button>
      </header>
      <ul class="an-round-list">
        ${list
          .map((r) => {
            const phases = r.phases.join(', ');
            const when = shortWhen(r.when);
            const meta = [phases, when].filter(Boolean).join(' · ');
            return `<li class="an-round-row">
                <span class="an-round-num">${r.round ? `R${r.round}` : ''}</span>
                ${
                  r.demo
                    ? `<span class="an-round-match">${roundTeamHtml(r.demo.name1 || r.demo.t1)}<span class="an-round-vs">vs</span>${roundTeamHtml(
                        r.demo.name2 || r.demo.t2
                      )}</span>`
                    : `<span class="an-round-match an-round-file">${escapeHtml(r.file)}</span>`
                }
                <span class="an-round-when">${escapeHtml(meta)}</span>
                <button type="button" class="btn btn-sm" data-an-play="${escapeHtml(r.file)}">Play</button>
              </li>`;
          })
          .join('')}
      </ul>
    </section>`;
  }

  function rememberRadarView() {
    if (radar?.getView) radarView = radar.getView();
  }

  function ensureRadar() {
    const canvas = mainEl.querySelector('#an-radar');
    const wrap = mainEl.querySelector('#an-radar-wrap');
    if (!canvas) {
      rememberRadarView();
      radar?.destroy();
      radar = null;
      return null;
    }
    if (!radar || radar._canvas !== canvas) {
      rememberRadarView();
      radar?.destroy();
      radar = createPresenceRadar({
        canvas,
        wrap,
        onShapeComplete: (geometry) => {
          rememberRadarView();
          const q = openQuery();
          if (!q) {
            armDraw('');
            return;
          }
          if (q === state.draft) {
            // Drawn: the query is ready. It joins the list as a card, ticked
            // on, and waits for Search; the builder is a New query button again.
            state.shapes.push({ ...q, geometry, enabled: true });
            closeBuilder();
          } else {
            // A ready query redrawn: same filters, new ground. Its editor stays.
            q.geometry = geometry;
            state.drawMode = '';
            radar?.setDrawMode('');
          }
          persistShapes();
          render();
        },
        // What the canvas needs from the panel to make a selection editable in
        // place: its name, and somewhere to put the two edits.
        shapeLabel: (s, i) => {
          const base = s.name || shapeLabel(s, i);
          const win = windowLabel(s);
          const head = win ? `${base} · ${win}` : base;
          // A control selection reads out its answer where the question was
          // asked: hover the ground and see what holding it is worth.
          const sum = s.feature === 'map_control' ? lastResults?.controlSummary : null;
          if (!sum) return head;
          const line = (side) => ({
            text: sum[side].rounds
              ? `${side} control: ${fmt(sum[side].winrate, 1)}% winrate (${sum[
                  side
                ].rounds.toLocaleString()} rounds)`
              : `${side} control: no rounds`,
            color: sideColor(side)
          });
          return [{ text: head }, line('T'), line('CT')];
        },
        onShapeEdit: (id, geometry) => {
          const s = state.shapes.find((x) => x.id === id);
          if (!s) return;
          s.geometry = geometry;
          rememberRadarView();
          persistShapes();
          // A reshaped selection is a different question: the search waits
          // for Search like any other change.
          render();
        },
        onShapeDelete: (id) => {
          state.shapes = state.shapes.filter((x) => x.id !== id);
          rememberRadarView();
          persistShapes();
          render();
        }
      });
      radar._canvas = canvas;
      radar.setView?.(radarView);
    }
    return radar;
  }

  function paintRadar() {
    const ctl = ensureRadar();
    if (!ctl || !state.map) return;
    ctl.setData(state.map, state.shapes, state.drawMode).catch(() => {});
  }

  /**
   * The side colours, read off the stylesheet rather than restated here: T red
   * and CT blue are already what the killfeed, the duel feed and the round list
   * use, and a second copy in JS is a second thing to forget to change.
   */
  function sideColor(side) {
    const name = side === 'CT' ? '--rv-ct' : '--rv-t';
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || (side === 'CT' ? '#5b9fd4' : '#e60611');
  }

  // ---- map control ---------------------------------------------------------
  //
  // Possession needs two things the rest of the finder does not: the map's zone
  // network and its radar image, from which the walkable cell lattice is baked.
  // Both are per-map and cached, so a search pays for them once.

  /** @type {object | null} */
  let controlNetwork = null;
  let controlNetworkMap = '';
  /** @type {Promise<object|null> | null} */
  let controlNetworkLoad = null;

  async function ensureControlField(map) {
    if (!map) return null;
    if (controlNetworkMap === map && controlNetworkLoad) return controlNetworkLoad;
    controlNetworkMap = map;
    controlNetwork = null;
    controlNetworkLoad = (async () => {
      try {
        const [network, image] = await Promise.all([fetchZones(map), loadRadar(map)]);
        prepareControlField(network, map, image);
        controlNetwork = hasControlField(network) ? network : null;
      } catch {
        controlNetwork = null;
      }
      return controlNetwork;
    })();
    return controlNetworkLoad;
  }

  /**
   * What each enabled control selection asks, ready to run per round: the cells
   * it covers and the stretch of clock it covers them over.
   *
   * With more than one, a side has to hold ALL of them to count as holding the
   * ground — "T control" of two boxes means the Ts had both, which is the only
   * reading under which the win rate beside it means anything.
   */
  function controlPlanFor(network, shapes) {
    const geom = network?._fieldGeom;
    if (!geom) return [];
    return controlShapes(shapes)
      .map((shape) => ({
        shape,
        window: controlWindow(shape),
        cells: cellsInShape(geom, shape.geometry)
      }))
      .filter((p) => p.window && p.cells.length);
  }

  /** The side holding every selection in the plan, for one round. */
  function controlSideForPack(plan, network, pack) {
    if (!pack?.meta || !pack?.ticks) return '';
    let track;
    try {
      track = new TickTrack(pack.ticks);
    } catch {
      return '';
    }
    let side = '';
    for (const p of plan) {
      const got = controlOfCells({
        meta: pack.meta,
        track,
        network,
        cells: p.cells,
        window: p.window
      });
      if (!got.side) return '';
      if (!side) side = got.side;
      else if (side !== got.side) return '';
    }
    return side;
  }

  /** Round rows for a set of files, and the demo each one came from. */
  function rowsForFiles(files) {
    const want = new Set(files || []);
    const rows = new Map();
    const demos = new Map();
    for (const demo of payload?.demos || []) {
      for (const row of demo.rounds || []) {
        if (!row?.f || !want.has(row.f) || rows.has(row.f)) continue;
        rows.set(row.f, row);
        demos.set(row.f, demo);
      }
    }
    return { rows, demos };
  }

  /**
   * The control read-out: how the matched rounds split by who held the ground,
   * and what each side's win rate was while holding it.
   *
   * Both rows are buttons. Reading "Ts win 60% here" is the first question;
   * "which teams" is always the second, and it is one click rather than a new
   * search.
   */
  function renderControlCard() {
    const res = lastResults;
    const sum = res?.controlSummary;
    if (!sum) return '';
    const plan = res.controlPlan || [];
    const names = plan
      .map((pl) => {
        const i = state.shapes.indexOf(pl.shape);
        const win = windowLabel(pl.shape);
        return `${pl.shape.name || shapeLabel(pl.shape, i)}${win ? ` · ${win}` : ''}`;
      })
      .join(' + ');

    const row = (side) => {
      const b = sum[side];
      const on = state.controlSide === side;
      const pct = b.rounds ? `${fmt(b.winrate, 1)}%` : '—';
      return `<button type="button" class="an-ctl-row${on ? ' active' : ''}" data-an-ctl-side="${side}"${
        b.rounds ? '' : ' disabled'
      }>
        <span class="an-ctl-side">${side} control</span>
        <span class="an-ctl-pct">${pct}</span>
        <span class="an-ctl-sub">${b.wins.toLocaleString()} of ${b.rounds.toLocaleString()} rounds won</span>
      </button>`;
    };

    return `<section class="an-card an-ctl">
      <header class="an-card-head">
        <h3 class="an-section-title">Map control <small>${escapeHtml(names)}</small></h3>
        ${
          state.controlSide
            ? `<button type="button" class="btn btn-sm" data-an-ctl-side="">Clear</button>`
            : ''
        }
      </header>
      <div class="an-ctl-rows">${row('T')}${row('CT')}</div>
      <p class="an-muted an-ctl-foot">${
        sum.neither
          ? `${sum.neither.toLocaleString()} of ${sum.total.toLocaleString()} rounds went to neither side.`
          : `${sum.total.toLocaleString()} rounds.`
      } Win rate is the holding side's own.</p>
    </section>`;
  }

  /**
   * Teams inside one control bucket. Players are not offered: the question
   * "who wins when they hold this" is about a side, and a side is a team.
   */
  function renderControlTeams() {
    const res = lastResults;
    const rows = res?.controlTeams || [];
    const side = state.controlSide;
    const head = `<header class="an-card-head an-lb-head">
        <h3 class="an-section-title">Teams holding it as <span class="an-ctl-side" style="--ctl: ${
          side === 'CT' ? 'var(--rv-ct)' : 'var(--rv-t)'
        }">${escapeHtml(side)}</span>
          <small>${rows.length.toLocaleString()} team${rows.length === 1 ? '' : 's'}</small></h3>
      </header>`;
    if (!rows.length) {
      return `<section class="an-card an-lb">${head}<p class="view-empty">No teams held it on that side.</p></section>`;
    }
    return `<section class="an-card an-lb">
      ${head}
      <div class="an-lb-scroll">
        <table class="an-lb-table">
          <thead>
            <tr><th>#</th><th>Team</th><th>R</th><th>W</th><th>Round WR</th></tr>
          </thead>
          <tbody>
            ${rows
              .map(
                (t, i) => `<tr class="an-lb-row an-ctl-team${
                  state.controlTeam === t.key ? ' focus' : ''
                }" data-an-ctl-team="${escapeHtml(t.key)}">
                  <td>${i + 1}</td>
                  <td class="an-lb-name">${escapeHtml(t.name)}</td>
                  <td>${t.rounds}</td>
                  <td>${t.wins}</td>
                  <td>${fmt(t.winrate, 1)}%</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </section>`;
  }

  /** Files the rounds list should show once a control bucket is open. */
  function controlOnlyFiles() {
    const res = lastResults;
    if (!res?.control || !state.controlSide) return null;
    if (state.controlTeam) {
      const team = (res.controlTeams || []).find((t) => t.key === state.controlTeam);
      return new Set(team?.files || []);
    }
    const out = new Set();
    for (const [file, side] of res.control) {
      if (side === state.controlSide) out.add(file);
    }
    return out;
  }

  /** Last computed results, so the Players | Teams switch repaints for free. */
  let lastResults = null;

  function sideRoundsEl() {
    return roundsEl;
  }

  /** While a search runs the rounds column holds a spinner, not an old list. */
  function roundsLoadingHtml() {
    return `<div class="is-loading" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span><span class="sr-only">Loading</span></div>`;
  }

  /** Paint the map and statistics column, and the rounds column beside it. */
  function paintResults() {
    if (!lastResults) return;
    const { agg, lb, teamLb, roundCount, needsPh, lbError, controlNote } = lastResults;
    // The team table for the open bucket, recomputed here rather than in the
    // search: picking a side is a question about a result already in hand.
    lastResults.controlTeams = state.controlSide
      ? controlTeamRows(
          lastResults.control,
          lastResults.controlRows,
          lastResults.controlDemos,
          state.controlSide
        )
      : [];
    rememberRadarView();
    mainEl.innerHTML = `
      ${
        needsPh
          ? `<p class="an-warn">Some rounds are still building phase data. Refresh shortly if numbers look incomplete.</p>`
          : ''
      }
      ${lbError ? `<p class="an-warn">Could not build the leaderboard: ${escapeHtml(lbError)}</p>` : ''}
      ${controlNote ? `<p class="an-warn">${escapeHtml(controlNote)}</p>` : ''}
      ${renderRadarCard()}
      ${renderControlCard()}
      ${
        state.controlSide
          ? renderControlTeams()
          : renderLeaderboard(lb, teamLb, focusIds(), roundCount)
      }`;
    const slot = sideRoundsEl();
    if (slot) slot.innerHTML = renderRounds(agg, controlOnlyFiles());
    paintRadar();
    fitLayout();
  }

  /**
   * What the antistrat chapter reads: round tags and the round's own identity.
   *
   * Its own contract rather than the Pattern Finder's, because the two used to
   * share `patterns` and no longer want the same thing — antistratScan.js reads
   * `row.rl` and the baseline fields, and the finder does not fetch `rl` at all
   * any more.
   */
  const ANTISTRAT_COLUMNS = 'shapes';

  /** Write the in-progress line, if this render is still the current one. */
  function setMatchingLabel(token, text) {
    if (token !== renderToken) return;
    const el = mainEl.querySelector('#an-matching');
    if (!el) return;
    el.hidden = false;
    el.textContent = text;
  }

  async function renderMain() {
    if (!state.map) {
      rememberRadarView();
      lastResults = null;
      roundsEl.innerHTML = '';
      mainEl.innerHTML = `<p class="view-empty">Select a map in the sidebar. Subjects are optional: leave empty to search anyone.</p>`;
      return;
    }
    if (!payload) {
      rememberRadarView();
      roundsEl.innerHTML = '';
      mainEl.innerHTML = spinnerHtml('Loading rounds…');
      return;
    }
    const token = ++renderToken;
    // A drill-down names a slice of a result that is about to be replaced.
    state.controlSide = '';
    state.controlTeam = '';
    const hasShapes = state.shapes.some((s) => s.enabled !== false);
    // Always replace the empty-map prompt as soon as a map is chosen; otherwise
    // it sticks around for the whole aggregate await (or forever on error).
    rememberRadarView();
    // Both branches carry the counter: a clock or utility filter with no shape
    // drawn still walks every round off the network, and used to show a bare
    // spinner while it did.
    mainEl.innerHTML = hasShapes
      ? `<p class="view-empty" id="an-matching">Matching selections…</p>${renderRadarCard()}`
      : `<div class="is-loading" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span><span class="sr-only">Loading</span></div><p class="view-empty" id="an-matching" hidden></p>${renderRadarCard()}`;
    roundsEl.innerHTML = roundsLoadingHtml();
    paintRadar();
    fitLayout();

    try {
      const search = searchObj();

      // Map control, if any selection asks for it. It filters nothing — it
      // rides along on the packs the match is already opening and records who
      // held the ground in each round, which is read out afterwards.
      const wanted = controlShapes(state.shapes);
      let controlNote = '';
      let controlPlan = [];
      /** @type {Map<string, string> | null} file → 'T' | 'CT' | '' */
      let control = null;
      if (wanted.length) {
        const unwindowed = wanted.filter((sh) => !controlWindow(sh));
        if (unwindowed.length) {
          controlNote =
            `Map control needs a stretch of the round clock of ${MAP_CONTROL_MAX_SECONDS} ` +
            `seconds or less. Set one with the clock button on ` +
            `${unwindowed.map((sh) => shapeLabel(sh, state.shapes.indexOf(sh))).join(', ')}.`;
        } else {
          setMatchingLabel(token, 'Loading map control…');
          const network = await ensureControlField(state.map);
          if (token !== renderToken) return;
          controlPlan = controlPlanFor(network, state.shapes);
          if (!network) {
            controlNote =
              'Map control needs this map’s zones and radar, and they could not be loaded.';
          } else if (!controlPlan.length) {
            controlNote = 'That selection covers no walkable ground, so nobody can hold it.';
          } else {
            control = new Map();
          }
        }
      }
      const network = controlNetwork;

      // The match walks every round the subjects appear in and pulls each one's
      // meta (and, for the shapes that need a position, its ticks) off the
      // network. That is the whole cost of this phase, and it is countable —
      // so count it, rather than leaving a sentence on screen for a minute.
      const agg = await searchRoundsAsync(payload, search, tickCache, {
        // A newer search has started: stop asking for rounds this one's
        // answer will never be shown for.
        isStale: () => token !== renderToken,
        onProgress: ({ done, total }) => {
          if (token !== renderToken || !total) return;
          setMatchingLabel(
            token,
            `Matching selections… ${done.toLocaleString()}/${total.toLocaleString()} rounds`
          );
        },
        onPack: control
          ? (file, pack) => control.set(file, controlSideForPack(controlPlan, network, pack))
          : null
      });
      if (token !== renderToken) return;

      // The leaderboard is computed on the server, over the rounds the search
      // just matched.
      //
      // It used to be computed here, which is why this page downloaded the
      // per-round rating inputs for the whole map: `aim` and `duels` alone are
      // 4,227 bytes a round and exist for nothing else, 55% of a payload the
      // search itself never reads. Sending the matched round ids and getting
      // the finished rows back is the same numbers — the server runs the same
      // `derivePlayers` / `deriveTeams` this file used to — for a request
      // instead of a download.
      //
      // If it fails, the card says so rather than showing a table quietly
      // aggregated from columns that are no longer fetched.
      let lb = [];
      let teamLb = [];
      let lbError = null;
      if (agg.files.length) {
        // How many rounds are being added up, and a clock, because the server
        // answers this in one shot: there is no honest fraction to show, but
        // "7,005 rounds, 4s" is the size of the job and proof it is alive —
        // which is what a bare "Building the leaderboard…" left the reader to
        // guess at while a cold aggregate store built itself.
        const scanned = agg.files.length.toLocaleString();
        const startedAt = Date.now();
        // While the statistics store is cold the server answers 503 with the
        // build's position; `prep` carries that into the ticking label so the
        // reader watches the build move instead of reading a failure.
        let prep = null;
        const tick = () => {
          const secs = Math.round((Date.now() - startedAt) / 1000);
          if (prep) {
            const n = Number(prep.total)
              ? ` ${(Number(prep.done) || 0).toLocaleString()}/${Number(prep.total).toLocaleString()}`
              : '…';
            const eta = etaLabel(prep.etaSeconds);
            setMatchingLabel(
              token,
              `Server preparing statistics${n}${eta ? ` · ${eta}` : ''}${secs >= 1 ? ` · ${secs}s` : ''}`
            );
            return;
          }
          setMatchingLabel(
            token,
            `Building the leaderboard… ${scanned} rounds${secs >= 1 ? ` · ${secs}s` : ''}`
          );
        };
        tick();
        const timer = setInterval(tick, 1000);
        try {
          // A cold store is a WAIT, not a failure: it heals by itself and says
          // where it is. Retry until it is warm. Only errors that will not
          // heal on their own — the store switched off, anything else — reach
          // the card as text.
          for (;;) {
            try {
              const tables = await fetchAggregateForRounds(agg.files, { tables: 'players,teams' });
              lb = tables.players || [];
              teamLb = tables.teams || [];
              break;
            } catch (err) {
              const body = err?.status === 503 ? err.body : null;
              if (!body?.building || body?.disabled) throw err;
              prep = body.progress || {};
              tick();
              await new Promise((r) => setTimeout(r, 3000));
              if (token !== renderToken) return;
            }
          }
        } catch (err) {
          lbError = err?.message || String(err);
        } finally {
          clearInterval(timer);
        }
      }
      if (token !== renderToken) return;

      const needsPh = (payload.demos || []).some((d) =>
        (d.rounds || []).some((r) => r.m === state.map && !r.ph)
      );
      const roundCount = agg.files.length;
      const { rows: controlRows, demos: controlDemos } = control
        ? rowsForFiles(agg.files)
        : { rows: null, demos: null };
      lastResults = {
        agg,
        lb,
        teamLb,
        roundCount,
        needsPh,
        lbError,
        controlNote,
        controlPlan,
        control,
        controlRows,
        controlDemos,
        controlSummary: control ? controlWinrates(control, controlRows) : null,
        controlTeams: []
      };
      paintResults();
    } catch (err) {
      if (token !== renderToken) return;
      rememberRadarView();
      lastResults = null;
      const slot = sideRoundsEl();
      if (slot) slot.innerHTML = '';
      mainEl.innerHTML = `<p class="view-empty">Could not run filters. ${escapeHtml(
        err?.message || String(err)
      )}</p>${renderRadarCard()}`;
      paintRadar();
    }
  }

  /** The sidebar's query as a key, to tell an unsearched change. */
  function searchKey() {
    return JSON.stringify(readView());
  }

  /** Has the sidebar changed since the results on screen were searched? */
  function searchPending() {
    return Boolean(state.map) && searchKey() !== searchedKey;
  }

  function syncSearchButton() {
    sidebarEl.querySelector('[data-an-search]')?.classList.toggle('is-pending', searchPending());
  }

  /** Run the search for the sidebar as it stands. */
  function runSearch() {
    if (state.map && payload) {
      searchedKey = searchKey();
      searchedMap = state.map;
      searchedPayload = payload;
    }
    renderMain();
    syncSearchButton();
  }

  /**
   * Redraw the sidebar and the map. A filter change only marks the search as
   * waiting: it runs on Search, or at once (`search`) for a saved view, a new
   * map, or a library that has changed under the results.
   */
  function render({ search = false } = {}) {
    renderSidebar();
    if (search || state.map !== searchedMap || payload !== searchedPayload) runSearch();
    else paintRadar();
    savedViews.touch();
  }

  /**
   * The catalogue: which demos are on which map. A few hundred KB, and it is
   * what lets this panel ask for one map instead of the whole library.
   */
  let roster = null;
  /** Demo ids the current payload covers, so revisiting a map is free. */
  let payloadScope = '';

  async function ensureRoster() {
    if (!roster) roster = await fetchRoster();
    return roster;
  }

  /**
   * Demo ids to fetch shapes for.
   *
   * Pattern Finder draws nothing until a map is picked, and then only ever
   * works on that map — so the other six sevenths of the library were being
   * downloaded to be ignored. Without a map yet, nothing is fetched at all.
   */
  function scopeDemos() {
    if (!state.map || !roster) return null;
    return demosForMap(roster, state.map);
  }

  /** Dust2 when the library has it, else its first map, else none. */
  function startMap() {
    if (maps.includes(DEFAULT_MAP)) return DEFAULT_MAP;
    return maps[0] || '';
  }

  function loadShapesForMap() {
    state.shapes = state.map ? loadShapes(state.map) : [];
    tickCache.clear();
  }

  /**
   * Fetch this map's rounds, if they are not already what we hold.
   *
   * Changing map is now a fetch rather than a filter over data already in
   * memory — which is the trade that makes the first load a seventh of the size.
   * The statsCache keys on the demo set, so going back to a map visited earlier
   * in the session is served from memory.
   */
  async function loadMapPayload(token) {
    const scoped = scopeDemos();
    if (!scoped?.length) {
      payload = { demos: [] };
      players = [];
      teams = [];
      return;
    }
    const stamp = scoped.join(',');
    if (payload && payloadScope === stamp && payloadGeneration === statsCacheGeneration()) return;
    setSpinnerLabel(mainEl, 'Loading map…');
    const data = await getStatsPayload(scoped, {
      columns: 'patterns',
      onProgress: (p) => {
        if (token !== loadToken) return;
        setSpinnerLabel(mainEl, statsProgressLabel(p));
      }
    });
    if (token !== loadToken) return;
    payload = data;
    payloadScope = stamp;
    payloadGeneration = statsCacheGeneration();
    players = listPlayers(payload);
    teams = listTeams(payload);
  }

  /**
   * The search page's first paint. A shared link (`?v=`) goes on before
   * anything renders: render() mirrors the live state into the address bar, so
   * rendering first replaced the link with this browser's own stored filters
   * and the link was then read back as a no-op.
   */
  function firstPaint(share) {
    loadShapesForMap();
    viewApplied = false;
    const shared = savedViews.applyShareParam(share); // `?v=` applies at once
    if (!viewApplied) {
      render();
      mountSavedViews();
    }
    antistrat?.load();
    void savedViews.refresh().then(mountSavedViews);
    void shared.then((hit) => {
      if (!hit) savedViews.touch();
    });
  }

  async function load() {
    const token = ++loadToken;
    // Read before anything renders and rewrites the address bar.
    const share = shareParams();
    const fromUrl = new URLSearchParams(window.location.search).get('chapter');
    chapter = CHAPTERS.some((c) => c.key === fromUrl) ? fromUrl : 'players';
    mountChapterNav();
    applyChapterChrome();
    if (chapter !== 'charts') void fetchVrsRanks().catch(() => {});

    // Charts spends its own quota; skip the pattern-finder fetch.
    if (chapter === 'charts') {
      loadCharts();
      return;
    }

    // The document chapters need the stats library, not a pattern-finder spend.
    // Fetch the shared payload without consuming, and hand it to the chapter.
    const cacheFresh = () => payloadGeneration === statsCacheGeneration();

    if (chapter === 'antistrat' || chapter === 'scout') {
      // Both write a document off the library and pick their subject from the
      // roster catalogue, so they boot the same way.
      if (chapter === 'antistrat') ensureAntistrat();
      else ensureScout();
      const loadChapter = () =>
        chapter === 'antistrat' ? antistrat?.load() : scout?.load();
      const adopt = (data) => {
        payload = data;
        payloadGeneration = statsCacheGeneration();
        players = listPlayers(payload);
        teams = listTeams(payload);
        maps = listMaps(payload);
      };
      if (payload && cacheFresh()) {
        loadChapter();
        return;
      }
      const cached = peekStatsCache(null, ANTISTRAT_COLUMNS);
      if (cached) {
        adopt(cached);
        loadChapter();
        return;
      }
      mainEl.innerHTML = spinnerHtml('Loading stats…');
      try {
        const data = await getStatsPayload(null, {
          columns: ANTISTRAT_COLUMNS,
          onProgress: (p) => {
            if (token !== loadToken) return;
            setSpinnerLabel(mainEl, statsProgressLabel(p));
          }
        });
        if (token !== loadToken) return;
        adopt(data);
        loadChapter();
      } catch (err) {
        if (token !== loadToken) return;
        // The chapter's own self-fetch surfaces the same error (or succeeds if
        // this was a transient failure). Calling load() without a payload keeps
        // the chapter off an orphan spinner when the parent fetch failed.
        loadChapter();
      }
      return;
    }

    // Revisit: reuse the shared library payload without another fetch/spend.
    if (payload && cacheFresh()) {
      render();
      mountSavedViews();
      antistrat?.load();
      return;
    }
    const cached = peekStatsCache(null, ANTISTRAT_COLUMNS);
    if (cached) {
      payload = cached;
      payloadGeneration = statsCacheGeneration();
      players = listPlayers(payload);
      teams = listTeams(payload);
      maps = listMaps(payload);
      if (!maps.includes(state.map)) state.map = startMap();
      firstPaint(share);
      return;
    }

    mainEl.innerHTML = spinnerHtml('Loading pattern finder…');
    const cancelSlow = watchSlowLoad(mainEl);
    try {
      await consumeCapability(CAP.ANALYTICS_PATTERN_FINDER);
      if (token !== loadToken) {
        cancelSlow();
        return;
      }
      // The map list comes from the catalogue, so the map picker works before a
      // single round has been fetched.
      await ensureRoster();
      if (token !== loadToken) {
        cancelSlow();
        return;
      }
      maps = rosterMaps(roster);
      if (!maps.includes(state.map)) state.map = startMap();

      await loadMapPayload(token);
      cancelSlow();
      if (token !== loadToken) return;
      firstPaint(share);
    } catch (err) {
      cancelSlow();
      if (token !== loadToken) return;
      // A spent allowance gets the real upgrade prompt, with a button. Telling
      // someone they are out of uses and giving them nothing to click is the
      // one moment where an Upgrade button is actually wanted.
      const prompt = err.status === 402 ? renderUpgradeError(err.body) : null;
      mainEl.innerHTML = '';
      if (prompt) {
        mainEl.appendChild(prompt);
      } else {
        const msg = formatApiError(err).message || String(err);
        mainEl.innerHTML = `<p class="view-empty">${escapeHtml(msg)}</p>
          <button type="button" class="btn btn-sm" data-an-retry>Retry</button>`;
        mainEl.querySelector('[data-an-retry]')?.addEventListener('click', () => load());
      }
    }
  }

  sidebarEl.addEventListener('input', (e) => {
    if (e.target.id === 'an-subject-search') {
      subjectSearch = e.target.value;
      subjectMenuOpen = true;
      refreshSubjectMenu();
    }
  });

  sidebarEl.addEventListener('focusin', (e) => {
    if (e.target.id === 'an-subject-search') {
      subjectMenuOpen = true;
      refreshSubjectMenu();
    }
  });

  sidebarEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && e.target.id === 'an-subject-search') {
      setWhoOpen(false);
      sidebarEl.querySelector('[data-an-who]')?.focus();
    }
  });

  sidebarEl.addEventListener('click', (e) => {
    if (e.target.closest('[data-an-search]')) {
      setWhoOpen(false);
      runSearch();
      savedViews.touch();
      return;
    }
    if (e.target.closest('[data-an-who]')) {
      setWhoOpen(!subjectMenuOpen);
      return;
    }
    const mapPick = e.target.closest('[data-an-map-pick]');
    if (mapPick) {
      mapPick.closest('details')?.removeAttribute('open');
      if (mapPick.dataset.anMapPick !== state.map) setMap(mapPick.dataset.anMapPick);
      return;
    }
    if (e.target.closest('[data-an-poly-done]')) {
      radar?.finishPoly();
      return;
    }
    const matchBtn = e.target.closest('[data-an-match-btn]');
    if (matchBtn) {
      const next = matchBtn.dataset.anMatchBtn === 'any' ? 'any' : 'all';
      if (next !== (state.shapeMatch === 'any' ? 'any' : 'all')) {
        state.shapeMatch = next;
        render();
      }
      return;
    }
    if (e.target.closest('[data-an-clear]')) {
      // Every query is kept, ticked off, so one click brings any back.
      state.rankOwn = '';
      state.rankOpp = '';
      state.shapeMatch = '';
      closeBuilder();
      for (const s of state.shapes) s.enabled = false;
      persistShapes();
      render();
      return;
    }

    // 1. New query: the button turns into the questions.
    if (e.target.closest('[data-q-new]')) {
      closeBuilder();
      state.builder = 'what';
      armDraw('');
      return;
    }
    // 2. A question picked: its filters open and the map is drawing at once.
    const what = e.target.closest('[data-q-what]');
    if (what) {
      const key = what.dataset.qWhat;
      if (!SHAPE_FEATURES.some((f) => f.key === key)) return;
      state.draft = {
        id: newShapeId(),
        map: state.map,
        feature: key,
        enabled: true,
        // Control is asked about a moment, so it is born with one.
        ...(key === 'map_control' ? { window: defaultControlWindow() } : {})
      };
      state.builder = 'edit';
      state.editingId = '';
      armDraw(lastDrawTool);
      return;
    }
    if (e.target.closest('[data-q-close]')) {
      closeBuilder();
      armDraw('');
      return;
    }
    // 4. Ready queries: tick on or off, open to edit, remove.
    const toggle = e.target.closest('[data-q-toggle]');
    if (toggle) {
      const s = state.shapes.find((x) => x.id === toggle.dataset.qToggle);
      if (s) {
        s.enabled = s.enabled === false;
        persistShapes();
        render();
      }
      return;
    }
    const edit = e.target.closest('[data-q-edit]');
    if (edit) {
      const id = edit.dataset.qEdit;
      const again = state.editingId === id;
      closeBuilder();
      if (!again && state.shapes.some((x) => x.id === id)) {
        state.builder = 'edit';
        state.editingId = id;
      }
      armDraw('');
      return;
    }
    const del = e.target.closest('[data-q-del]');
    if (del) {
      const id = del.dataset.qDel;
      if (state.editingId === id) closeBuilder();
      state.shapes = state.shapes.filter((x) => x.id !== id);
      persistShapes();
      render();
      return;
    }

    // 3. The open query's filters and its area.
    const q = openQuery();
    if (!q) return;
    const tool = e.target.closest('[data-an-draw-tool]');
    if (tool) {
      const key = tool.dataset.anDrawTool;
      if (!DRAW_TOOLS.some((t) => t.key === key)) return;
      if (key === state.drawMode) {
        armDraw('');
      } else {
        lastDrawTool = key;
        armDraw(key);
      }
      return;
    }
    /** A joined switch: the lit option clicked again clears it. */
    const flip = (attr, field) => {
      const btn = e.target.closest(`[${attr}]`);
      if (!btn) return false;
      const v = btn.getAttribute(attr);
      q[field] = q[field] === v ? '' : v;
      queryChanged(q);
      return true;
    };
    if (flip('data-q-duel', 'duel')) return;
    if (flip('data-q-phase', 'phase')) return;
    if (flip('data-q-result', 'result')) return;
    if (flip('data-q-opening', 'opening')) return;
    const sideBtn = e.target.closest('[data-q-side]');
    if (sideBtn) {
      const v = sideBtn.dataset.qSide;
      q.side = q.side === v ? '' : v;
      // Round calls are named per side, and so are roles but the AWPer's.
      q.roundOwn = [];
      q.roundOpp = [];
      if (q.roles) q.roles = sanitizeRoleKeys(q.roles, q.side);
      queryChanged(q);
      return;
    }
    const util = e.target.closest('[data-q-util]');
    if (util) {
      const key = util.dataset.qUtil;
      if (UTIL_KEYS.includes(key)) {
        q.utility = toggleUtil(q.utility || defaultUtility(), key);
        queryChanged(q);
      }
      return;
    }
    const countBtn = e.target.closest('[data-q-count]');
    if (countBtn) {
      const n = Number(countBtn.dataset.qCount) || 0;
      q.count = q.count === n ? 0 : n;
      queryChanged(q);
      return;
    }
    const alivePick = e.target.closest('[data-q-alive]');
    if (alivePick) {
      const [which, n] = String(alivePick.dataset.qAlive || '').split('|');
      if (which !== 'own' && which !== 'opp') return;
      q.alive = { ...(q.alive || {}), [which]: Number(n) || 0 };
      alivePick.closest('details')?.removeAttribute('open');
      queryChanged(q);
      return;
    }
    const buyPick = e.target.closest('[data-q-buy]');
    if (buyPick) {
      const key = buyPick.dataset.qBuy === 'oppEcon' ? 'oppEcon' : 'econ';
      q[key] = buyPick.dataset.value === '' ? null : Number(buyPick.dataset.value);
      queryChanged(q);
      return;
    }
    if (e.target.closest('[data-q-econ-swap]')) {
      [q.econ, q.oppEcon] = [q.oppEcon, q.econ];
      [q.hasAwp, q.oppHasAwp] = [q.oppHasAwp, q.hasAwp];
      queryChanged(q);
      return;
    }
    // Who: adding or removing keeps the field open for the next one.
    const pick = e.target.closest('[data-pick-who]');
    if (pick) {
      const [kind, key] = String(pick.dataset.pickWho || '').split('|');
      if (kind === 'team' && key) q.team = key;
      else if (kind === 'role' && key) {
        const list = q.roles || [];
        if (!list.includes(key) && list.length < QUERY_ROLES_MAX) q.roles = [...list, key];
      } else if (kind === 'player' && key) {
        const list = q.players || [];
        if (!list.includes(key) && list.length < WHO_PLAYERS_MAX) q.players = [...list, key];
      }
      subjectSearch = '';
      subjectMenuOpen = true;
      queryChanged(q);
      sidebarEl.querySelector('#an-subject-search')?.focus();
      return;
    }
    const remove = e.target.closest('[data-remove-who]');
    if (remove) {
      const [kind, key] = String(remove.dataset.removeWho || '').split('|');
      if (kind === 'team') delete q.team;
      else if (kind === 'role') q.roles = (q.roles || []).filter((r) => r !== key);
      else q.players = (q.players || []).filter((id) => id !== key);
      subjectMenuOpen = true;
      queryChanged(q);
    }
  });

  // Fixed menus under the summary (same pattern as Database).
  sidebarEl.addEventListener(
    'toggle',
    (e) => {
      const details = e.target;
      if (!(details instanceof HTMLDetailsElement)) return;
      if (!details.classList.contains('an-round-multi') && !details.classList.contains('st-rank-dd')) {
        return;
      }
      if (details.open) {
        closeRoundMenus(details);
        if (details.classList.contains('st-rank-dd')) {
          placeRankMenu(details);
          requestAnimationFrame(() => placeRankMenu(details));
        } else {
          placeRoundMenu(details);
          requestAnimationFrame(() => placeRoundMenu(details));
        }
      }
    },
    true
  );

  let rankRerenderTimer = 0;
  sidebarEl.addEventListener('input', (e) => {
    const rank = e.target.closest('[data-rank]');
    if (!rank) return;
    const field = String(rank.dataset.rank || '').split('|').pop();
    if (field !== 'rankOwn' && field !== 'rankOpp') return;
    state[field] = rank.value || '';
    syncRankSummary(rank.closest('details'), state.rankOwn, state.rankOpp);
    syncSearchButton();
    clearTimeout(rankRerenderTimer);
    rankRerenderTimer = setTimeout(() => savedViews.touch(), 250);
  });

  window.addEventListener(
    'scroll',
    () => {
      for (const d of sidebarEl.querySelectorAll('details.an-round-multi[open]')) {
        placeRoundMenu(d);
      }
      for (const d of sidebarEl.querySelectorAll('details.st-rank-dd[open]')) {
        placeRankMenu(d);
      }
    },
    true
  );

  /** Pick the map: everything drawn or called belongs to one map. */
  function setMap(code) {
    state.map = code || '';
    closeBuilder();
    radarView = { zoom: 1, panX: 0, panY: 0 };
    loadShapesForMap();
    // The rounds for this map may not be loaded yet.
    const token = loadToken;
    mainEl.innerHTML = spinnerHtml('Loading map…');
    void loadMapPayload(token)
      .then(() => {
        if (token === loadToken) render();
      })
      .catch(() => {
        if (token === loadToken) render();
      });
  }

  sidebarEl.addEventListener('change', (e) => {
    const t = e.target;
    const q = openQuery();
    const roundBox = t.closest?.('[data-an-round]');
    if (roundBox && q) {
      const field = roundBox.dataset.anRound === 'roundOpp' ? 'roundOpp' : 'roundOwn';
      const key = String(roundBox.value || '').trim();
      if (!key) {
        q[field] = [];
      } else {
        const set = new Set(q[field] || []);
        if (roundBox.checked) set.add(key);
        else set.delete(key);
        q[field] = [...set];
      }
      const keepOpen = field;
      queryChanged(q);
      const kept = sidebarEl.querySelector(`details[data-an-round-menu="${keepOpen}"]`);
      if (kept) {
        kept.setAttribute('open', '');
        placeRoundMenu(kept);
      }
      return;
    }
    const awp = t.closest('[data-q-awp]');
    if (awp && q) {
      q[awp.dataset.qAwp === 'oppHasAwp' ? 'oppHasAwp' : 'hasAwp'] = Boolean(awp.checked);
      const keep = awp.closest('details')?.dataset.buyMenu;
      queryChanged(q);
      const reopen = keep && sidebarEl.querySelector(`details[data-buy-menu="${keep}"]`);
      if (reopen) {
        reopen.setAttribute('open', '');
        placeFixedMenu(reopen);
      }
      return;
    }
  });

  document.addEventListener('click', (e) => {
    // A click that redrew the sidebar leaves its target detached; it was
    // inside the field, so the field stays open.
    if (!e.target.isConnected) return;
    const inSubject = e.target.closest?.('#an-subject-typeahead');
    if (!inSubject && subjectMenuOpen) setWhoOpen(false);
  });

  // Escape puts an armed map back to panning, as Cancel does.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !state.drawMode || !sidebarEl.isConnected) return;
    if (e.target.closest?.('input, textarea, [contenteditable]')) return;
    armDraw('');
  });

  // The players field writes as many names as its width holds.
  if (typeof ResizeObserver !== 'undefined') {
    let lastWidth = 0;
    new ResizeObserver(() => {
      const w = sidebarEl.clientWidth;
      if (w === lastWidth) return;
      lastWidth = w;
      fitWho();
    }).observe(sidebarEl);
  }
  document.fonts?.ready?.then(() => fitWho());

  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest?.('details.an-round-multi, details.st-rank-dd')) closeRoundMenus();
  });

  // Play buttons live in the rounds column; the statistics card keeps its own
  // clicks (the Players | Teams switch). One handler serves both columns.
  async function handleResultClicks(e) {
    const sortTh = e.target.closest('[data-an-lb-sort]');
    if (sortTh) {
      setLbSort(sortTh.dataset.anLbSort);
      paintResults();
      return;
    }
    const mode = e.target.closest('[data-an-lb-mode]');
    if (mode) {
      const next = mode.dataset.anLbMode === 'teams' ? 'teams' : 'players';
      if (next !== state.lbMode) {
        state.lbMode = next;
        paintResults();
      }
      return;
    }
    const ctlSide = e.target.closest('[data-an-ctl-side]');
    if (ctlSide) {
      const next = ctlSide.dataset.anCtlSide || '';
      // Clicking the open side again closes it, so the ordinary leaderboard is
      // always one click away.
      state.controlSide = next === state.controlSide ? '' : next;
      state.controlTeam = '';
      paintResults();
      return;
    }
    const ctlTeam = e.target.closest('[data-an-ctl-team]');
    if (ctlTeam) {
      const key = ctlTeam.dataset.anCtlTeam || '';
      state.controlTeam = key === state.controlTeam ? '' : key;
      paintResults();
      return;
    }
    const playOne = e.target.closest('[data-an-play]');
    if (playOne && onPlayRounds) {
      playOne.disabled = true;
      try {
        await onPlayRounds([playOne.dataset.anPlay], subjectLabel());
      } finally {
        playOne.disabled = false;
      }
      return;
    }
    if (e.target.closest('#an-play-all') && onPlayRounds) {
      // The rounds on screen, in the order they are listed.
      const files = [...roundsEl.querySelectorAll('[data-an-play]')].map((b) => b.dataset.anPlay);
      if (!files.length) return;
      const btn = e.target.closest('#an-play-all');
      btn.disabled = true;
      try {
        await onPlayRounds(
          files,
          `${subjectLabel()} · ${MAPS[state.map]?.name || state.map}`
        );
      } finally {
        btn.disabled = false;
      }
    }
  }
  mainEl.addEventListener('click', handleResultClicks);
  roundsEl.addEventListener('click', handleResultClicks);

  // ---- window-high columns ------------------------------------------------
  //
  // On a wide window the three columns sit in one frame the height of what is
  // left of the window under the page head, and each scrolls on its own: the
  // filters, the map with its statistics, and the rounds. The CSS reads the
  // height off --an-fit-h and only uses it where the columns sit side by side.
  function fitNow() {
    fitRaf = 0;
    if (!layoutEl.isConnected || !layoutEl.getClientRects().length) return;
    const top = layoutEl.getBoundingClientRect().top + window.scrollY;
    layoutEl.style.setProperty(
      '--an-fit-h',
      `${Math.max(420, Math.floor(window.innerHeight - top - 16))}px`
    );
  }
  function fitLayout() {
    if (fitRaf) return;
    fitRaf = requestAnimationFrame(fitNow);
    // Frames pause in a background tab; fit anyway so the first view is right.
    setTimeout(() => {
      if (!fitRaf) return;
      cancelAnimationFrame(fitRaf);
      fitNow();
    }, 150);
  }
  window.addEventListener('resize', fitLayout);

  const detachTips = attachTips(el);

  return {
    el,
    load,
    setChapter,
    destroy() {
      window.removeEventListener('resize', fitLayout);
      if (fitRaf) cancelAnimationFrame(fitRaf);
      detachTips();
      radar?.destroy();
      radar = null;
      antistrat?.destroy();
      antistrat = null;
      scout?.destroy();
      scout = null;
      charts?.destroy();
      charts = null;
      chaptersEl.remove();
      el.remove();
    }
  };
}
