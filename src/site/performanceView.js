// ---------------------------------------------------------------------------
// site/performanceView.js
// One player: Summary (rating, cards, roles, form, matches), Guns, and Maps.
// Maps is the roles grid over again, then a T and a CT round-type table for
// every map in the library.
//
// A team gets Summary and Maps. Same chapters, different subject: its Maps
// tables carry the team's own numbers per call (round win rate, the opening
// duel, 5v4 and 4v5) instead of one player's rating, and its Summary lists the
// roster. There is no Guns chapter for a team.
// ---------------------------------------------------------------------------

import { getStatsPayload, invalidateStatsCache } from '../replays/statsCache.js';
import {
  fetchAggregate,
  fetchAimProgress,
  fetchPeerAverages,
  fetchRoster,
  fetchVrsRanks,
  formatApiError
} from '../replays/api.js';
import {
  demosForPlayer,
  demosForTeam,
  rosterPlayers,
  rosterTeamPlayers,
  rosterTeams
} from '../replays/shared/rosterQuery.js';
import { ECONOMIES, MAPS, economyLabel, mapIcon } from '../replays/shared/roundId.js';
import { demoTimestamp, indexMaps, rowPasses, teamNameKey } from '../replays/shared/statsMath.js';
import { hasRoundLibrary, roundTypeRows } from '../replays/analytics/roundLibrary.js';
import {
  CARD_METRICS,
  LAST_MATCH_OPTS,
  PERF_MAPS,
  TEAM_CARD_METRICS,
  TEAM_HERO,
  TEAM_PEER_MIN_ROUNDS,
  curvePath,
  f1,
  f2,
  findPlayerByUsername,
  lastDemoIds,
  lastTeamDemoIds,
  matchCountsByMap,
  matchSeries,
  pct,
  playerDemos,
  playerRows,
  playerStats,
  roleGrid,
  signed,
  smoothSeries,
  statsFilterFrom,
  teamMatchSeries,
  teamSideOf,
  teamStats
} from '../replays/performance/performanceMath.js';
import { aggregateGuns, gunMapForPlayer } from '../replays/performance/gunStats.js';
import {
  aimChapterHtml,
  aimModel,
  aimScanningHtml
} from '../replays/performance/aimChapter.js';
import {
  MAP_ROUND_CODES,
  mapRoundGrid,
  teamMapRoundGrid
} from '../replays/performance/mapRoundStats.js';
import {
  mapRoundBlocksHtml,
  teamMapRoundBlocksHtml
} from '../replays/performance/mapRoundTables.js';
import { DELTA_BANDS, withDeltaHtml } from '../replays/performance/deltaMark.js';
import {
  attachTips,
  bindStatsHScroll,
  playerMatchColumns,
  statsTableHtml,
  teamMatchColumns
} from '../replays/stats/statsTables.js';
import { iconImgHtml } from '../replays/viewer/equipmentIcons.js';
import { setSpinnerLabel, spinnerHtml, statsProgressLabel } from '../lib/spinner.js';
import { getEntitlements } from '../lib/entitlements.js';
import { buildCalendar } from '../lib/activityCalendar.js';
import { fetchActivity } from '../lib/activityFeed.js';
import { activityPairHtml, attachActivityTips } from './activityCalendarView.js';
import { upgradePrompt } from './upgradeGate.js';
import { CAP } from '../../shared/entitlements/keys.js';
import { PLAN_NAMES } from '../../shared/entitlements/catalogue.js';
import { mbIcon, mbSummary, mbWrap } from '../icons/menubuttons.js';
import { buyMenuHtml, mapCountHtml, mapEmptyClass, placeFixedMenu } from '../ui/controls.js';
import { placeRankMenu, rankFilterHtml, syncRankSummary } from '../replays/shared/vrsRanks.js';
import { createZonesChapter } from './performanceZones.js';
import { kdMatrixHtml, kdMatrixModel, readPick, samePick } from '../replays/performance/kdMatrix.js';
import './performance.css';

const CHAPTERS = [
  { key: 'summary', label: 'Summary' },
  { key: 'aim', label: 'Aim' },
  { key: 'kd', label: 'KD Matrix' },
  { key: 'guns', label: 'Guns' },
  { key: 'maps', label: 'Maps' },
  { key: 'zones', label: 'Zones' }
];

/**
 * A team has no held-gun table, no aim and no KD Matrix: all are questions
 * about one pair of hands. Five people's flicks averaged together is not a
 * statistic.
 */
const TEAM_ONLY_CHAPTERS = new Set(['guns', 'aim', 'kd']);
const TEAM_CHAPTERS = CHAPTERS.filter((c) => !TEAM_ONLY_CHAPTERS.has(c.key));

/**
 * The chapters a subscription pays for. Summary is not one of them.
 *
 * /performance is the one stats page that stays open to everyone, signed out
 * included: it is what a shared link lands on and what a prospective customer
 * is shown. So the page has no route gate, and the two paid chapters carry the
 * gate themselves.
 */
const GATED_CHAPTERS = new Set(['aim', 'kd', 'guns', 'maps', 'zones']);

const PHASES = [
  { key: 'early', label: 'Early' },
  { key: 'mid', label: 'Mid' },
  { key: 'late', label: 'Late' }
];

/**
 * Is this chapter locked for the current account?
 *
 * No manager means the answer is unknown, and an unknown answer is treated as
 * locked, the same way the trainer's gates read it: opening a paid chapter on
 * a missing answer is the one failure worth avoiding, and the paint below
 * repeats once /api/me lands.
 */
function chapterLocked(key) {
  if (!GATED_CHAPTERS.has(key)) return false;
  return !getEntitlements()?.can(CAP.STATS_PERFORMANCE_CHAPTERS);
}

function fmtMetric(fmt, n) {
  if (fmt === 'pct') return pct(n);
  if (fmt === 'signed') return signed(n);
  if (fmt === 'num1') return f1(n);
  return f2(n);
}

function sparkline(values) {
  const pts = (values || []).filter((n) => Number.isFinite(n));
  if (pts.length < 2) return '';
  const w = 88;
  const h = 28;
  const pad = 2;
  const lo = Math.min(...pts);
  const hi = Math.max(...pts);
  const span = hi - lo || 1;
  const d = pts
    .map((v, i) => {
      const x = pad + (i / (pts.length - 1)) * (w - pad * 2);
      const y = h - pad - ((v - lo) / span) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return `<svg class="pf-spark" viewBox="0 0 ${w} ${h}" aria-hidden="true">
    <polyline points="${d}" fill="none" stroke="currentColor" stroke-width="1.5"
      stroke-linejoin="round" stroke-linecap="round" /></svg>`;
}

/**
 * Match-by-match trend: the raw line plus a 5-match moving average.
 *
 * `read` picks the metric off a series point, so the same chart serves the
 * player page (rating) and the team page (round win rate) rather than each
 * growing its own copy.
 */
function trendChart(points, { read = (p) => p.rating, label = 'Rating' } = {}) {
  if (points.length < 2) return '<p class="view-empty">Not enough matches for a trend.</p>';
  const raw = points.map(read);
  const values = raw.filter((n) => Number.isFinite(n));
  if (values.length < 2) return '<p class="view-empty">Not enough matches for a trend.</p>';
  const smooth = smoothSeries(raw, 5);
  const w = Math.max(1, points.length) * 40;
  const h = 180;
  const padL = 36;
  const padR = 12;
  const padT = 12;
  const padB = 28;
  const lo = Math.min(...values, ...smooth.filter((n) => Number.isFinite(n)));
  const hi = Math.max(...values, ...smooth.filter((n) => Number.isFinite(n)));
  const span = hi - lo || 0.2;
  const xAt = (i) => padL + (i / (points.length - 1)) * (w - padL - padR);
  const yAt = (v) => padT + (1 - (v - lo) / span) * (h - padT - padB);
  const line = (arr) =>
    arr
      .map((v, i) => (Number.isFinite(v) ? `${i ? 'L' : 'M'}${xAt(i).toFixed(1)} ${yAt(v).toFixed(1)}` : ''))
      .filter(Boolean)
      .join(' ');
  const trendPts = smooth
    .map((v, i) => (Number.isFinite(v) ? { x: xAt(i), y: yAt(v) } : null))
    .filter(Boolean);
  const ticks = [];
  const step = points.length > 40 ? 10 : points.length > 20 ? 5 : 4;
  for (let i = 0; i < points.length; i += step) {
    ticks.push(
      `<text x="${xAt(i).toFixed(1)}" y="${h - 8}" text-anchor="middle">${i + 1}</text>`
    );
  }
  return `<div class="pf-chart-scroll" style="--pf-n:${points.length}">
    <svg class="pf-chart" viewBox="0 0 ${w} ${h}" role="img"
      aria-label="${label} over ${points.length} matches">
      <path d="${line(raw)}" fill="none" class="pf-chart-raw" />
      <path d="${curvePath(trendPts)}" fill="none" class="pf-chart-trend" />
      ${ticks.join('')}
    </svg>
  </div>`;
}

export function initPerformanceView({ auth, escapeHtml }) {
  const host = document.querySelector('.view[data-view="performance"] .view-pad');
  if (!host) return {};

  let payload = null;
  let loading = null;
  /** Roster catalogue: who is in which demo, without any stats index. */
  let roster = null;
  let rosterLoading = null;
  /** Demo ids the current payload was scoped to, so we refetch only on change. */
  let scopedTo = '';
  /** Server-computed library averages for the summary cards. */
  let peers = { metrics: {}, sample: 0 };
  /**
   * Library averages across TEAMS, for the team cards.
   *
   * Not the player peers endpoint and not derivable from `payload`: the payload
   * is scoped to this team's own matches, so averaging it would compare a team
   * against the handful of opponents it happened to play. The aggregate
   * endpoint already computes every team's row library-wide for the Database.
   */
  let teamPeers = { metrics: {}, sample: 0 };
  /** Filter stamp the team peers were fetched for. */
  let teamPeersFor = '';
  let playerId = '';
  let playerName = '';
  let teamKey = '';
  let chapter = 'summary';
  /**
   * What the chapter gate said at the last paint.
   *
   * On a cold load the page can render before /api/me has answered, and the
   * manager reports the free tier's value until it does. Remembering the answer
   * that was painted is what lets the arriving one repaint exactly once,
   * instead of every visit repainting on the off chance it changed.
   */
  let paintedLock = null;
  let calendarOpen = false;
  let searchOpen = false;
  let searchQuery = '';
  let matchSort = { key: 'date', dir: 'desc' };
  /** KD Matrix: which side is drawn, and the category whose kills or deaths are listed. */
  const kd = { side: 'deaths', pick: null };
  let gunSort = { key: 'used', dir: 'desc' };
  const ui = {
    last: 0,
    map: '',
    side: '',
    econ: null,
    oppEcon: null,
    hasAwp: false,
    oppHasAwp: false,
    result: '',
    opening: '',
    dateFrom: '',
    dateTo: '',
    rankOwn: '',
    rankOpp: '',
    // Zones only: a phase of the round, and the calls (which need a side).
    phase: '',
    callOwn: '',
    callOpp: ''
  };

  /**
   * Dropdowns the reader opened or closed, by key. A key that is not here
   * takes its default, which is closed for everything but a chapter whose
   * only content is the one table.
   */
  const ddState = new Map();
  const ddOpen = (key, fallback = false) => (ddState.has(key) ? ddState.get(key) : fallback);

  /** A table behind its title. */
  function dd(key, title, body, { open = false, extra = '' } = {}) {
    return `<details class="pf-dd" data-pf-dd="${escapeHtml(key)}"${ddOpen(key, open) ? ' open' : ''}>
      <summary class="pf-dd-summary"><span class="pf-dd-title">${escapeHtml(title)}</span>${extra}</summary>
      <div class="pf-dd-body">${body}</div>
    </details>`;
  }

  const zones = createZonesChapter({ host, escapeHtml, ddOpen });

  const maps = () => indexMaps(payload || { demos: [] });

  /**
   * The catalogue, not the library. A few hundred KB, and it is all the search
   * box and the "which matches" question ever needed.
   */
  async function ensureRoster() {
    if (roster) return roster;
    if (!rosterLoading) {
      rosterLoading = fetchRoster()
        .then((res) => {
          roster = res;
          return res;
        })
        .finally(() => {
          rosterLoading = null;
        });
    }
    return rosterLoading;
  }

  /**
   * Stats for the selected player only.
   *
   * Was `getStatsPayload(null)` — every column of every round of all 4100
   * demos, to draw six cards for one person. The roster resolves the matches
   * first, and the `rating` contract drops the columns this page never reads.
   */
  /**
   * Cache key for the scoped payload.
   *
   * The column contract belongs in it, not just the demo ids: a team and one of
   * its players can resolve to the same matches, and reusing a payload fetched
   * under the other contract would silently leave half the page's metrics blank.
   */
  function scopeStamp(ids) {
    return `${playerId ? 'rating' : 'teamRating'}:${ids.join(',')}`;
  }

  async function ensurePayload() {
    await Promise.all([ensureRoster(), fetchVrsRanks().catch(() => {})]);
    const ids = playerId
      ? demosForPlayer(roster, playerId)
      : teamKey
        ? demosForTeam(roster, teamKey)
        : [];
    // Nothing selected yet: the search box runs off the catalogue, so there is
    // no reason to fetch a single index.
    if (!ids.length) {
      payload = { demos: [] };
      scopedTo = '';
      return payload;
    }
    const stamp = scopeStamp(ids);
    if (payload && scopedTo === stamp) return payload;
    if (!loading) {
      loading = getStatsPayload(ids, {
        // A team's page reads team rates (PRW, AC%, utility damage) that the
        // player contract does not carry; a player's page reads roles and held
        // guns that the team contract does not.
        columns: playerId ? 'rating' : 'teamRating',
        onProgress: (p) => {
          if (host) setSpinnerLabel(host, statsProgressLabel(p));
        }
      })
        .then((res) => {
          payload = res;
          scopedTo = stamp;
          return res;
        })
        .finally(() => {
          loading = null;
        });
    }
    return loading;
  }

  /** Library averages, computed server-side. Silent failure leaves the cards bare. */
  async function ensurePeers() {
    try {
      peers = await fetchPeerAverages({
        map: ui.map,
        dateFrom: ui.dateFrom,
        dateTo: ui.dateTo
      });
    } catch {
      peers = { metrics: {}, sample: 0 };
    }
    return peers;
  }

  /**
   * Library averages across teams, one request, cached per filter stamp.
   *
   * Only the filters the endpoint understands are sent. `last` (last-N matches)
   * is deliberately not among them: it scopes THIS team's history, and applying
   * it to the comparison line would move the baseline every time the reader
   * changed how far back they were looking.
   */
  async function ensureTeamPeers() {
    const stamp = [ui.map || '', ui.side || '', ui.dateFrom || '', ui.dateTo || ''].join('|');
    if (teamPeersFor === stamp) return false;
    try {
      const res = await fetchAggregate(
        {
          maps: ui.map ? [ui.map] : [],
          side: ui.side || '',
          dateFrom: ui.dateFrom || '',
          dateTo: ui.dateTo || ''
        },
        { tables: 'teams' }
      );
      const list = (res?.teams || []).filter((t) => (t.rounds || 0) >= TEAM_PEER_MIN_ROUNDS);
      const metrics = {};
      for (const m of [TEAM_HERO, ...TEAM_CARD_METRICS]) {
        const vals = list.map(m.read).filter((n) => Number.isFinite(n));
        metrics[m.key] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
      }
      teamPeers = { metrics, sample: list.length };
      teamPeersFor = stamp;
    } catch (err) {
      teamPeers = { metrics: {}, sample: 0 };
      // A cold statistics store heals on its own. Ask again once it should be
      // warmer, so the comparison line fills in without the reader having to
      // touch a filter. Anything else stays what it was: cards without the
      // library line, retried on the next filter change.
      const body = err?.status === 503 ? err.body : null;
      if (body?.building && !body?.disabled) {
        setTimeout(() => {
          if (!visible || !teamKey || teamPeersFor === stamp) return;
          void ensureTeamPeers().then((fetched) => {
            if (fetched && visible && teamKey) render();
          });
        }, 4000);
      }
    }
    return true;
  }

  /**
   * Re-render after a filter change, then again if the team comparison line
   * had to be refetched for the new filter. Two paints rather than one, but the
   * team's own numbers appear immediately instead of waiting on the library.
   */
  function renderAfterFilterChange() {
    render();
    if (playerId || !teamKey) return;
    const before = teamKey;
    void ensureTeamPeers().then((fetched) => {
      if (fetched && teamKey === before) render();
    });
  }

  function writeUrl() {
    const q = new URLSearchParams();
    if (playerId) q.set('player', playerId);
    if (playerName) q.set('name', playerName);
    if (teamKey && !playerId) q.set('team', teamKey);
    if (chapter && chapter !== 'summary') q.set('chapter', chapter);
    const search = q.toString() ? `?${q}` : '';
    const target = `/performance${search}`;
    if (window.location.pathname + window.location.search !== target) {
      window.history.replaceState({ route: 'performance' }, '', target);
    }
  }

  /**
   * Whether this page is the one on screen.
   *
   * `#page-head-actions` is a SINGLE element shared by every page, and this one
   * writes its search box into it. Several paints here are deferred — peer
   * averages landing, an auth change, the roster fetch that `show` awaits — and
   * they guarded only on the SELECTION still matching, never on the page still
   * being visible. Navigate away while one is in flight and it repainted the
   * search under somebody else's title, most visibly over the demo viewer.
   * The router and `onHide` both clear the slot; neither can help against a
   * write that arrives afterwards, so the write is what has to check.
   */
  let visible = false;

  function mountHead() {
    const slot = document.getElementById('page-head-actions');
    if (!slot || !visible) return;
    const list = playerId ? CHAPTERS : teamKey ? TEAM_CHAPTERS : null;
    const chapters = list
      ? `<nav class="an-chapters" aria-label="Performance">
        ${list
          .map(
            (c) =>
              `<button type="button" class="an-chapter-btn${c.key === chapter ? ' active' : ''}" data-pf-chapter="${c.key}">${escapeHtml(c.label)}</button>`
          )
          .join('')}
      </nav>`
      : '';
    slot.innerHTML = `
      <div class="pf-search-wrap">
        <input class="site-input pf-search" data-pf-search type="search" placeholder="Player or team"
          spellcheck="false" autocomplete="off" aria-label="Search player or team" value="${escapeHtml(searchQuery)}">
        <div class="pf-suggest rp-typeahead" data-pf-suggest hidden></div>
      </div>
      ${chapters}`;
  }

  function suggestions() {
    const needle = searchQuery.trim().toLowerCase();
    const players = rosterPlayers(roster, '', Infinity);
    const teams = rosterTeams(roster, '', Infinity);
    const out = [];
    if (!needle) {
      for (const t of teams.slice(0, 8)) {
        out.push({ kind: 'team', key: t.key, label: t.name, sub: `${t.playerIds?.length || 0}` });
      }
      return out;
    }
    for (const t of teams) {
      if (t.name.toLowerCase().includes(needle) || String(t.key).toLowerCase().includes(needle)) {
        out.push({ kind: 'team', key: t.key, label: t.name, sub: `${t.playerIds?.length || 0}` });
        if (out.filter((x) => x.kind === 'team').length >= 8) break;
      }
    }
    for (const p of players) {
      if (p.name.toLowerCase().includes(needle) || String(p.id).toLowerCase().includes(needle)) {
        out.push({ kind: 'player', key: p.id, label: p.name });
        if (out.filter((x) => x.kind === 'player').length >= 12) break;
      }
    }
    return out;
  }

  function paintSuggest() {
    const menu = document.querySelector('[data-pf-suggest]');
    if (!menu) return;
    const opts = suggestions();
    menu.hidden = !searchOpen;
    if (!searchOpen) return;
    if (!opts.length) {
      menu.innerHTML = '<p class="rp-typeahead-empty">No matches</p>';
      return;
    }
    menu.innerHTML = opts
      .map((o) => {
        const kind = o.kind === 'team' ? 'Team' : 'Player';
        const sub = o.sub ? `<span class="an-muted">${escapeHtml(o.sub)}</span>` : '';
        return `<button type="button" class="an-suggest" data-pf-pick="${o.kind}|${escapeHtml(o.key)}">
          <span class="an-suggest-kind">${kind}</span>
          <span class="an-suggest-main"><strong>${escapeHtml(o.label)}</strong>${sub}</span>
        </button>`;
      })
      .join('');
  }

  function dateRangeHtml() {
    const active = Boolean(ui.dateFrom || ui.dateTo);
    return `<div class="st-filter-group st-date-wrap${calendarOpen ? ' open' : ''}${
      active ? ' has-range' : ''
    }">
      <button type="button" class="st-date-toggle${active || calendarOpen ? ' active' : ''}" data-pf-calendar
        aria-expanded="${calendarOpen ? 'true' : 'false'}" aria-label="Date range">
        ${mbIcon('calendar', 20)}
      </button>
      <div class="st-date-popover" ${calendarOpen ? '' : 'hidden'}>
        <label class="st-date-field">
          <span>From</span>
          <input class="site-input st-date" type="date" data-pf-filter="dateFrom" value="${escapeHtml(ui.dateFrom)}" aria-label="From date">
        </label>
        <label class="st-date-field">
          <span>To</span>
          <input class="site-input st-date" type="date" data-pf-filter="dateTo" value="${escapeHtml(ui.dateTo)}" aria-label="To date">
        </label>
      </div>
    </div>`;
  }

  const SELECT_ICONS = { result: 'result', opening: 'opening', phase: 'phase', callOwn: 'category', callOpp: 'category' };

  function plainSelect(key, label, options, value) {
    const select = `<select class="site-select" data-pf-filter="${key}" aria-label="${escapeHtml(label)}">
        <option value=""${!value ? ' selected' : ''}>${escapeHtml(label)}</option>${options
          .map(
            (o) =>
              `<option value="${escapeHtml(o.key)}"${String(value) === String(o.key) ? ' selected' : ''}>${escapeHtml(o.label)}</option>`
          )
          .join('')}
      </select>`;
    return `<div class="st-filter-group">${SELECT_ICONS[key] ? mbWrap(SELECT_ICONS[key], select) : select}</div>`;
  }

  const BUY_OPTIONS = Object.entries(ECONOMIES).map(([code, e]) => [code, e.label || economyLabel(Number(code))]);

  /** The buy filters: one menu each, "Has AWP" at the foot (as the Database). */
  function buyHtml(field, awpField, placeholder, iconKind) {
    return buyMenuHtml({
      field,
      value: ui[field],
      placeholder,
      iconKind,
      options: BUY_OPTIONS,
      awpOn: Boolean(ui[awpField]),
      pickAttr: 'data-pf-buy',
      awpInputAttrs: `data-pf-awp="${awpField}"`
    });
  }

  /** A two-option switch; clicking the lit option again clears it. */
  function switchHtml(attr, current, options, label) {
    return `<div class="rp-seg st-switch" role="group" aria-label="${escapeHtml(label)}">${options
      .map(
        (o) =>
          `<button type="button" class="rp-seg-btn${current === o ? ' active' : ''}" ${attr}="${o}">${escapeHtml(
            o === 'won' ? 'Won' : o === 'lost' ? 'Lost' : o
          )}</button>`
      )
      .join('')}</div>`;
  }

  /** Matches on each map under the other filters, for the map menu; null with no one picked. */
  function mapCounts() {
    if ((!playerId && !teamKey) || !payload?.demos?.length) return null;
    const { players, demos } = maps();
    return playerId
      ? matchCountsByMap(payload, playerId, ui, players, demos)
      : matchCountsByMap(payload, teamKey, ui, players, demos, { team: true });
  }

  /** The map menu: each map's logo and name, as the Database and Demo Manager. */
  function mapMenuHtml(mapValue, allowAny) {
    const label = mapValue ? MAPS[mapValue]?.name || mapValue : 'Any map';
    const counts = mapCounts();
    const rows = [
      ...(allowAny ? [['', 'Any map']] : []),
      ...PERF_MAPS.map((m) => [m.code, m.name])
    ]
      .map(([code, name]) => {
        const src = code ? mapIcon(code) : null;
        return `<button type="button" class="st-buy-opt st-map-opt${code === (mapValue || '') ? ' active' : ''}${mapEmptyClass(
          counts,
          code
        )}" data-pf-map="${escapeHtml(code)}">${
          src
            ? `<img class="rp-check-map" src="${escapeHtml(src)}" alt="" width="20" height="20" loading="lazy" draggable="false" />`
            : '<span class="rp-check-map"></span>'
        }<span>${escapeHtml(name)}</span>${mapCountHtml(counts, code)}</button>`;
      })
      .join('');
    return `<details class="st-round-multi st-map-dd" data-map-menu>
      <summary class="site-select st-round-select" aria-label="Map">${mbSummary('map', escapeHtml(label))}</summary>
      <div class="st-round-menu st-map-menu" role="group" aria-label="Map">${rows}</div>
    </details>`;
  }

  /**
   * @param {{ withSide?: boolean, zones?: boolean }} [opts]
   *   Maps drops the side switch: every table on that chapter already is one
   *   side, and half of each is deliberately the rounds spent on the other.
   *   Zones always has a map (the map is the chapter), and adds the phase of
   *   the round and, once a side is picked, the calls on that map.
   */
  function filtersHtml({ withSide = true, zones: zoneBar = false } = {}) {
    const mapValue = zoneBar ? zoneMapCode() : ui.map;
    const lastOpts = LAST_MATCH_OPTS.map(
      (o) =>
        `<option value="${o.value}"${o.value === 0 ? ' data-default' : ''}${Number(ui.last) === o.value ? ' selected' : ''}>${escapeHtml(o.label)}</option>`
    ).join('');
    let calls = '';
    if (zoneBar && ui.side && hasRoundLibrary(mapValue)) {
      const other = ui.side === 'T' ? 'CT' : 'T';
      const opts = (side) => roundTypeRows(mapValue, side).map((r) => ({ key: r.key, label: r.label }));
      calls = `${plainSelect('callOwn', 'Our call', opts(ui.side), ui.callOwn)}${plainSelect(
        'callOpp',
        'Their call',
        opts(other),
        ui.callOpp
      )}`;
    }
    return `<div class="st-filters pf-filters">
      <div class="st-filter-group st-filter-solo">${mapMenuHtml(mapValue, !zoneBar)}</div>
      <div class="st-filter-group st-filter-solo">${rankFilterHtml({
        own: ui.rankOwn,
        opp: ui.rankOpp
      })}</div>
      <div class="st-fbox">
      ${dateRangeHtml()}
      <div class="st-filter-group">${mbWrap(
        'history',
        `<select class="site-select" data-pf-filter="last" aria-label="Last matches">${lastOpts}</select>`
      )}</div>
      </div>
      <div class="st-fbox">
      ${
        withSide
          ? `<div class="rp-seg rp-seg-side" role="group" aria-label="Side">
        <button type="button" class="rp-seg-btn${ui.side === 'T' ? ' active' : ''}" data-pf-side="T" aria-label="T">
          <img src="/icons/icon_t.png" alt="" width="16" height="16" draggable="false" />
        </button>
        <button type="button" class="rp-seg-btn${ui.side === 'CT' ? ' active' : ''}" data-pf-side="CT" aria-label="CT">
          <img src="/icons/icon_ct.png" alt="" width="16" height="16" draggable="false" />
        </button>
      </div>`
          : ''
      }
      </div>
      <div class="st-fbox st-buy-pair">
        ${buyHtml('econ', 'hasAwp', 'Buy', 'buy')}
        <button type="button" class="st-econ-swap" data-pf-econ-swap title="Swap" aria-label="Swap">${mbIcon('swap', 18)}</button>
        ${buyHtml('oppEcon', 'oppHasAwp', 'Enemy buy', 'enemy-buy')}
      </div>
      <div class="st-fbox">${switchHtml('data-pf-result', ui.result, ['won', 'lost'], 'Result')}</div>
      <div class="st-fbox">${switchHtml('data-pf-opening', ui.opening, ['5v4', '4v5'], 'Opening')}</div>
      <div class="st-fbox">
      ${zoneBar ? plainSelect('phase', 'Phase', PHASES, ui.phase) : ''}
      ${calls}
      </div>
    </div>`;
  }

  function cardsHtml(stats, series, peerMetrics) {
    return `<div class="pf-cards">
      ${CARD_METRICS.map((m) => {
        const value = m.read(stats);
        const comp = peerMetrics?.[m.key];
        const spark = sparkline(series.map((p) => p[m.key]));
        const max = Math.max(Math.abs(Number(value) || 0), Math.abs(Number(comp) || 0), 0.01) * 1.25;
        const fill = Number.isFinite(value) ? Math.max(0, Math.min(100, (Math.abs(value) / max) * 100)) : 0;
        const notch = Number.isFinite(comp) ? Math.max(0, Math.min(100, (Math.abs(comp) / max) * 100)) : null;
        const above = Number.isFinite(value) && Number.isFinite(comp) ? value >= comp : true;
        return `<article class="pf-card">
          <div class="pf-card-top">
            <span class="pf-card-label">${escapeHtml(m.label)}</span>
            ${spark}
          </div>
          <div class="pf-card-value">${withDeltaHtml(
            fmtMetric(m.fmt, value),
            value,
            comp,
            DELTA_BANDS[m.band]
          )}</div>
          <div class="pf-bar ${above ? 'is-up' : 'is-down'}">
            <span class="pf-bar-fill" style="width:${fill.toFixed(1)}%"></span>
            ${notch != null ? `<i class="pf-bar-notch" style="left:${notch.toFixed(1)}%"></i>` : ''}
          </div>
          <div class="pf-card-comp">Comp. ${fmtMetric(m.fmt, comp)}</div>
        </article>`;
      }).join('')}
    </div>`;
  }

  function rolesHtml(grid) {
    const lib = peers?.roles || {};
    const table = (side) => {
      const roleCls = side === 'CT' ? 'st-role-ct' : 'st-role-t';
      const rows = (grid[side] || [])
        .map((r) => {
          const libPeer = r.position ? lib[r.map]?.[side]?.[r.position] : null;
          const ratingPeer = Number.isFinite(libPeer?.rating) ? libPeer.rating : r.peer;
          const swingPeer = Number.isFinite(libPeer?.swing) ? libPeer.swing : r.peerSwing;
          const ratingTip =
            Number.isFinite(r.rating) && Number.isFinite(ratingPeer)
              ? `${f2(r.rating)} vs ${f2(ratingPeer)} avg`
              : '';
          const swingTip =
            Number.isFinite(r.swing) && Number.isFinite(swingPeer)
              ? `${signed(r.swing)} vs ${signed(swingPeer)} avg`
              : '';
          return `<tr>
            <td class="left">${escapeHtml(r.mapName)}</td>
            <td class="left ${roleCls}">${escapeHtml(r.position || '—')}</td>
            <td class="${ratingTip ? 'has-tip' : ''}"${ratingTip ? ` data-tip="${escapeHtml(ratingTip)}"` : ''}>${withDeltaHtml(f2(r.rating), r.rating, ratingPeer, DELTA_BANDS.rating)}</td>
            <td class="${swingTip ? 'has-tip' : ''}"${swingTip ? ` data-tip="${escapeHtml(swingTip)}"` : ''}>${withDeltaHtml(signed(r.swing), r.swing, swingPeer, DELTA_BANDS.swing)}</td>
          </tr>`;
        })
        .join('');
      return `<div class="pf-roles-col">
        <table class="st-table pf-roles-table">
          <thead><tr><th class="left">Map</th><th class="left">Role</th><th>Rating</th><th>Swing</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
    };
    return `<div class="pf-roles">${table('T')}${table('CT')}</div>`;
  }

  // ---- Maps -----------------------------------------------------------------

  /**
   * Each map's pair of tables behind the map's name. With one map picked in
   * the toolbar there is nothing to choose between, so that one starts open.
   */
  function mapBlockWrap(codes) {
    return (code, head, body) =>
      `<details class="pf-dd pf-map-block" data-pf-dd="map-${escapeHtml(code)}"${
        ddOpen(`map-${code}`, codes.length === 1) ? ' open' : ''
      }>
        <summary class="pf-dd-summary">${head}</summary>
        <div class="pf-dd-body">${body}</div>
      </details>`;
  }

  function mapsStatsHtml() {
    const { players, demos } = maps();
    const codes = ui.map ? MAP_ROUND_CODES.filter((c) => c === ui.map) : MAP_ROUND_CODES;
    const keep = new Set(codes);
    const full = roleGrid(payload, playerId, ui, players, demos);
    const grid = {
      T: (full.T || []).filter((r) => keep.has(r.map)),
      CT: (full.CT || []).filter((r) => keep.has(r.map))
    };
    const byMap = mapRoundGrid(payload, playerId, ui, players, demos);
    return `${dd('maps-roles', 'Roles', rolesHtml(grid))}${mapRoundBlocksHtml(byMap, codes, escapeHtml, {
      wrap: mapBlockWrap(codes)
    })}`;
  }

  function matchesHtml(series) {
    const rows = series.map((p) => ({
      ...p.stats,
      demoId: p.demoId,
      map: p.map,
      mapName: MAPS[p.map]?.name || p.map,
      opponent: p.opponent || '—',
      result: p.result || '—',
      uploadedAt: p.when,
      scoreLabel: p.scoreLabel || '',
      scoreSort: p.scoreSort ?? 0
    }));
    const cols = playerMatchColumns();
    return statsTableHtml(rows, {
      columns: cols.columns.filter((c) => c.key !== 'a4r'),
      fixedCount: cols.fixedCount,
      escapeHtml,
      sortKey: matchSort.key,
      sortDir: matchSort.dir,
      showAverage: true
    });
  }

  function gunsHtml(rows) {
    if (!rows.length) return '<p class="view-empty">No gun rounds in this selection.</p>';
    const sorted = [...rows].sort((a, b) => {
      const dir = gunSort.dir === 'asc' ? 1 : -1;
      const av = a[gunSort.key];
      const bv = b[gunSort.key];
      const an = Number.isFinite(av) ? av : gunSort.dir === 'asc' ? Infinity : -Infinity;
      const bn = Number.isFinite(bv) ? bv : gunSort.dir === 'asc' ? Infinity : -Infinity;
      if (gunSort.key === 'label') return dir * String(a.label).localeCompare(String(b.label));
      return dir * (an - bn);
    });
    const th = (key, label, cls = '') => {
      const on = gunSort.key === key;
      const arrow = on ? (gunSort.dir === 'asc' ? ' ▲' : ' ▼') : '';
      return `<th class="${cls}${on ? ' sorted' : ''}" data-pf-gun-sort="${key}">${escapeHtml(label)}${arrow}</th>`;
    };
    const body = sorted
      .map(
        (r) => `<tr>
          <td class="left pf-gun-name">${iconImgHtml(r.gun, 'pf-gun-icon')} ${escapeHtml(r.label)}</td>
          <td>${pct(r.used * 100)}</td>
          <td>${f2(r.rating)}</td>
          <td>${signed(r.swing)}</td>
          <td>${Number.isFinite(r.accuracy) ? pct(r.accuracy) : '—'}</td>
          <td>${f2(r.kpr)}</td>
          <td>${f2(r.xk)}</td>
          <td class="${r.openKills + r.openDeaths > 0 ? 'has-tip' : ''}"${
            r.openKills + r.openDeaths > 0
              ? ` data-tip="${escapeHtml(`${r.openKills} opening kills, ${r.openDeaths} opening deaths`)}"`
              : ''
          }>${Number.isFinite(r.opkRate) ? pct(r.opkRate) : '—'}</td>
        </tr>`
      )
      .join('');
    return `<table class="st-table pf-guns-table">
      <thead><tr>
        ${th('label', 'Weapon', 'left ')}${th('used', 'Used')}${th('rating', 'Rating')}
        ${th('swing', 'Swing')}${th('accuracy', 'Acc')}${th('kpr', 'KPR')}${th('xk', 'xK')}
        ${th('opkRate', 'OPK')}
      </tr></thead>
      <tbody>${body}</tbody>
    </table>`;
  }

  /** The roster strip, kept from the old team page: every name opens that player. */
  function teamRosterHtml() {
    const people = rosterTeamPlayers(roster, teamKey);
    if (!people.length) return '';
    return `<section class="pf-team-roster">
      <h3 class="pf-section-title">Roster</h3>
      <div class="pf-team-list">
        ${people
          .map(
            (p) =>
              `<button type="button" class="pf-team-player" data-pf-pick="player|${escapeHtml(p.id)}">${escapeHtml(p.name)}</button>`
          )
          .join('')}
      </div>
    </section>`;
  }

  /**
   * Cards for a team.
   *
   * Same shape as the player cards — value, sparkline, comparison notch — over
   * a different metric list. Kept as its own function rather than a parameter
   * on cardsHtml because the two differ in what "comp" means: a player is
   * measured against other players, a team against other teams.
   */
  function teamCardsHtml(stats, series, peerMetrics) {
    return `<div class="pf-cards">
      ${TEAM_CARD_METRICS.map((m) => {
        const value = m.read(stats);
        const comp = peerMetrics?.[m.key];
        const spark = sparkline(series.map((p) => p[m.key]));
        const max = Math.max(Math.abs(Number(value) || 0), Math.abs(Number(comp) || 0), 0.01) * 1.25;
        const fill = Number.isFinite(value) ? Math.max(0, Math.min(100, (Math.abs(value) / max) * 100)) : 0;
        const notch = Number.isFinite(comp) ? Math.max(0, Math.min(100, (Math.abs(comp) / max) * 100)) : null;
        const above = Number.isFinite(value) && Number.isFinite(comp) ? value >= comp : true;
        return `<article class="pf-card">
          <div class="pf-card-top">
            <span class="pf-card-label">${escapeHtml(m.label)}</span>
            ${spark}
          </div>
          <div class="pf-card-value">${withDeltaHtml(
            fmtMetric(m.fmt, value),
            value,
            comp,
            DELTA_BANDS[m.band]
          )}</div>
          <div class="pf-bar ${above ? 'is-up' : 'is-down'}">
            <span class="pf-bar-fill" style="width:${fill.toFixed(1)}%"></span>
            ${notch != null ? `<i class="pf-bar-notch" style="left:${notch.toFixed(1)}%"></i>` : ''}
          </div>
          <div class="pf-card-comp">Comp. ${fmtMetric(m.fmt, comp)}</div>
        </article>`;
      }).join('')}
    </div>`;
  }

  /** Per-match table for a team: the Database's team match columns. */
  function teamMatchesHtml(series) {
    const rows = series.map((p) => ({
      ...p.stats,
      demoId: p.demoId,
      map: p.map,
      mapName: MAPS[p.map]?.name || p.map,
      opponent: p.opponent || '\u2014',
      result: p.result || '\u2014',
      uploadedAt: p.when,
      scoreLabel: p.scoreLabel || '',
      scoreSort: p.scoreSort ?? 0
    }));
    const cols = teamMatchColumns();
    return statsTableHtml(rows, {
      columns: cols.columns,
      fixedCount: cols.fixedCount,
      escapeHtml,
      sortKey: matchSort.key,
      sortDir: matchSort.dir,
      showAverage: true
    });
  }

  /**
   * The team Summary chapter, without the toolbar around it.
   *
   * Its own function because a filter change repaints exactly this \u2014 see
   * refreshStats. The player summary still inlines its twin in two places;
   * that duplication is not worth copying into a third.
   */
  function teamStatsHtml() {
    const team = rosterTeams(roster, '', Infinity).find((t) => t.key === teamKey);
    if (!team) return `<p class="view-empty">That team is not in the library.</p>`;
    const { players, demos } = maps();
    const stats = teamStats(payload, teamKey, ui, players, demos);
    const series = teamMatchSeries(payload, teamKey, ui, players, demos);
    if (!stats) {
      return `
        <div class="pf-hero">
          <div class="pf-identity"><h2 class="pf-name">${escapeHtml(team.name)}</h2></div>
        </div>
        <p class="view-empty">No rounds for ${escapeHtml(team.name)} in this selection.</p>
        ${teamRosterHtml()}`;
    }
    const peerMetrics = teamPeers?.metrics || {};
    const record =
      stats.maps > 0 ? `${stats.mapWins}\u2013${stats.mapLosses} in ${stats.maps} maps` : '';
    return `
      <div class="pf-hero">
        <div class="pf-identity">
          <h2 class="pf-name">${escapeHtml(team.name)}</h2>
          ${record ? `<span class="pf-team">${escapeHtml(record)}</span>` : ''}
        </div>
        <div class="pf-hero-rating">
          <span class="pf-hero-value">${pct(TEAM_HERO.read(stats))}</span>
          <span class="pf-hero-label">${escapeHtml(TEAM_HERO.label)}</span>
        </div>
      </div>
      ${teamCardsHtml(stats, series, peerMetrics)}
      ${teamRosterHtml()}
      <div class="pf-chart-wrap">${trendChart(series, {
        read: (p) => p.roundWinrate,
        label: 'Round win rate'
      })}</div>
      ${dd('team-matches', 'Matches', `<div class="pf-matches">${teamMatchesHtml(series)}</div>`, {
        extra: `<span class="pf-dd-count">${series.length}</span>`
      })}`;
  }

  function teamSummaryHtml() {
    return `${filtersHtml()}<div id="pf-stats">${teamStatsHtml()}</div>`;
  }

  /**
   * Maps, for a team.
   *
   * The player's version of this chapter opens with the roles grid, which is a
   * question about one person. A team's opens straight into the round-type
   * tables: its record on the map, then every call it makes or faces there with
   * the round win rate, the opening duel, and both man-advantage conversions.
   */
  function teamMapsStatsHtml() {
    const { players, demos } = maps();
    const codes = ui.map ? MAP_ROUND_CODES.filter((c) => c === ui.map) : MAP_ROUND_CODES;
    const byMap = teamMapRoundGrid(payload, teamKey, ui, players, demos);
    return teamMapRoundBlocksHtml(byMap, codes, escapeHtml, { wrap: mapBlockWrap(codes) });
  }

  function teamMapsBodyHtml() {
    return `${filtersHtml({ withSide: false })}<div id="pf-stats">${teamMapsStatsHtml()}</div>`;
  }

  /** The player Summary chapter, without the toolbar around it. */
  function summaryStatsHtml() {
    const { players, demos } = maps();
    const stats = playerStats(payload, playerId, ui, players, demos);
    const series = matchSeries(payload, playerId, ui, players, demos);
    const grid = roleGrid(payload, playerId, ui, players, demos);
    const peerMetrics = peers?.metrics || {};
    const rating = stats?.rating;
    return `
      <div class="pf-hero">
        <div class="pf-identity">
          <h2 class="pf-name">${escapeHtml(playerName || playerId)}</h2>
          ${stats?.teamLabel ? `<span class="pf-team">${escapeHtml(stats.teamLabel)}</span>` : ''}
        </div>
        <div class="pf-hero-rating">
          <span class="pf-hero-value">${f2(rating)}</span>
          <span class="pf-hero-label">Rating</span>
        </div>
      </div>
      ${cardsHtml(stats, series, peerMetrics)}
      <div class="pf-chart-wrap">${trendChart(series)}</div>
      ${dd('roles', 'Roles', rolesHtml(grid))}
      ${dd('matches', 'Matches', `<div class="pf-matches">${matchesHtml(series)}</div>`, {
        extra: `<span class="pf-dd-count">${series.length}</span>`
      })}`;
  }

  function summaryHtml() {
    return `${filtersHtml()}<div id="pf-stats">${summaryStatsHtml()}</div>`;
  }

  // ---- Aim chapter ---------------------------------------------------------
  //
  // The only chapter that can be waiting on the server for something other
  // than a fetch. The motion half of the Aim rating is measured by a background
  // pass over the demo files (server/replays/aimScan.js), and a player whose
  // matches it has not reached has an outcome-only rating and no radar.
  //
  // So opening Performance asks the server to measure that player's pending
  // matches even if no site-wide rescan is running, and the Aim chapter shows
  // the count while it happens. A player who is already measured never sees
  // any of it: `aimHasMotion` is true on the row the page already holds, and
  // the chapter paints on the first frame.

  /** @type {{ player: string, total: number, pending: number, ready: boolean }|null} */
  let aimProgress = null;
  /** Polling handle, and whether a request is in flight right now. */
  let aimPollTimer = 0;
  let aimPollBusy = false;
  /** Player id we have already asked the scan about, so filters do not re-GET. */
  let aimTrackedFor = '';
  /**
   * True between opening the chapter and the first answer.
   *
   * Without it the chapter paints its empty tables for the length of one
   * request and then replaces them with a progress bar, which reads as a bug
   * rather than as loading.
   */
  let aimChecking = false;
  /** How often to ask again while matches are still being measured. */
  const AIM_POLL_MS = 3000;

  function stopAimPoll() {
    if (aimPollTimer) clearTimeout(aimPollTimer);
    aimPollTimer = 0;
  }

  function aimStats() {
    const { players, demos } = maps();
    return playerStats(payload, playerId, ui, players, demos);
  }

  /**
   * Is this chapter waiting on the scan?
   *
   * Only when the player has NO motion at all. A player with some measured
   * matches is shown what is measured rather than a progress bar over numbers
   * they can already read, and the rest arrives on a later visit.
   */
  function aimWaiting(stats) {
    if (stats?.aimHasMotion) return false;
    if (aimChecking) return true;
    return Boolean(aimProgress && aimProgress.pending > 0);
  }

  function aimBodyHtml() {
    const stats = aimStats();
    if (aimWaiting(stats)) {
      return `${filtersHtml()}<div id="pf-stats">${aimScanningHtml(aimProgress, spinnerHtml)}</div>`;
    }
    // The `#pf-activity` slot is inside the chapter now (aimChapter.js puts it
    // at the foot of the right column). paintActivity fills it once the feeds
    // answer; the chapter paints on the data it already has and never waits on
    // a calendar.
    return `${filtersHtml()}<div id="pf-stats">${aimChapterHtml(aimModel(stats), escapeHtml)}</div>`;
  }

  /**
   * The activity calendar under the Aim chapter.
   *
   * Public per account by construction: trainer runs come from a publicly
   * readable table and demo matches from the replay API under the same
   * visibility the library uses, so opening someone else's Performance page
   * shows their calendar, not an empty one.
   */
  /** The days last fetched, and who for. */
  let activityDays = null;
  let activityFor = '';

  /**
   * The demo-side player that IS the signed-in viewer, or '' if the roster does
   * not have them. Same lookup resolveDefault() uses to land a signed-in
   * visitor on their own page, so the two cannot disagree about who "you" are.
   */
  function ownPlayerId() {
    const uname = auth?.username || auth?.displayName || '';
    if (!uname) return '';
    return findPlayerByUsername(rosterPlayers(roster, '', Infinity), uname)?.id || '';
  }

  function drawActivity(days) {
    const slot = document.getElementById('pf-activity');
    if (!slot || !days) return;
    slot.innerHTML = activityPairHtml(
      days,
      (args) => buildCalendar({ window: 90, ...args }),
      escapeHtml,
      { heading: 'Recent activity' }
    );
    attachActivityTips(slot);
  }

  async function paintActivity(who) {
    const slot = document.getElementById('pf-activity');
    if (!slot || !who) return;
    // Held between paints. The slot is inside #pf-stats, so every filter change
    // and every scan poll wipes it, and a calendar of the last 90 days does not
    // depend on any filter: refetching it on each of those would be two round
    // trips to redraw the same squares.
    // The trainer and demo-watch halves are keyed by ACCOUNT, and only the
    // viewer's own account is readable here. So they belong on exactly one
    // page: the viewer's own. The old condition compared `who` against
    // `playerId`, which is what `who` was just set from, so it was always true
    // and every signed-in visitor saw their own training drawn under whichever
    // pro they were looking at.
    const mine = who === ownPlayerId();
    const userId = mine && auth?.user?.id ? auth.user.id : null;
    const cacheKey = `${who}|${userId || ''}`;
    if (activityFor === cacheKey && activityDays) {
      drawActivity(activityDays);
      return;
    }
    try {
      const days = await fetchActivity({ playerId: who, userId, days: 90 });
      // The chapter may have been swapped while the fetch was in flight.
      if (playerId !== who) return;
      activityDays = days;
      activityFor = cacheKey;
      drawActivity(days);
    } catch {
      /* a calendar that will not load is not worth breaking the chapter for */
    }
  }

  /**
   * Ask how much of this player's aim is measured, and keep asking while it is
   * being worked on.
   *
   * The first call promotes their matches to the front of the queue; the polls
   * after it do not, so leaving the tab open does not reshuffle the queue every
   * three seconds. When the last one lands, the client's cached payload is one
   * version behind the server's, so it is dropped and refetched: that is the
   * moment the radar appears.
   */
  function trackAimProgress({ promote = true } = {}) {
    const who = playerId;
    if (!who) return;
    aimPollBusy = true;
    void fetchAimProgress(who, { promote })
      .then(async (res) => {
        aimPollBusy = false;
        aimChecking = false;
        if (playerId !== who || !visible) return;
        aimProgress = res;
        if (res.pending > 0) {
          // Only the table slot, not the whole page: this runs every few
          // seconds for as long as the reader watches the count come down.
          if (chapter === 'aim' || chapter === 'kd') refreshStats();
          // If the scan is not actually running (boot wiring lag, or a
          // previous promote that landed before the scanner existed), keep
          // asking it to start. Polls after it is running only want the count.
          const retryPromote = res.scanning !== true;
          aimPollTimer = window.setTimeout(
            () => trackAimProgress({ promote: retryPromote }),
            AIM_POLL_MS
          );
          return;
        }
        stopAimPoll();
        // Everything this player has is measured. The payload in hand was
        // fetched before that was true, so it still carries the outcome-only
        // rating; nothing short of refetching it will show the new one.
        // The same scan classifies kills for the KD Matrix: rounds still without
        // a classification also mean the payload predates it.
        if (!aimStats()?.aimHasMotion || kdUnscanned() > 0) {
          // Clearing the SCOPE stamp, not the payload: ensurePayload overwrites
          // `payload` only once the new one has landed, so a failed refetch
          // leaves the page showing the numbers it already had rather than
          // rendering against nothing.
          invalidateStatsCache();
          scopedTo = '';
          try {
            await ensurePayload();
          } catch {
            /* leave the previous paint alone; the filters still work */
          }
        }
        if (playerId === who && visible) render();
      })
      .catch(() => {
        // The endpoint is optional to the page: without it the chapter simply
        // shows whatever is measured, which is what it would show anyway.
        aimPollBusy = false;
        aimChecking = false;
        stopAimPoll();
        if (playerId === who && visible && (chapter === 'aim' || chapter === 'kd')) render();
      });
  }

  /**
   * Ask the server to measure this player's pending matches.
   *
   * Independent of the Aim chapter: Summary shows the same rating, and a
   * library-wide rescan does not have to be running for this to start. Their
   * demos are the whole of that run; the rest of the library waits for admin.
   */
  function ensureAimScanForPlayer() {
    if (!playerId) return;
    if (aimTrackedFor === playerId && (aimPollTimer || aimPollBusy || aimProgress)) return;
    if (aimPollTimer || aimPollBusy) return;
    aimTrackedFor = playerId;
    trackAimProgress({ promote: true });
  }

  /** Called when the Aim chapter becomes the visible one. */
  function enterAimChapter() {
    if (!playerId || chapterLocked('aim')) return;
    if (!aimStats()?.aimHasMotion) {
      aimChecking = true;
      render();
    }
    ensureAimScanForPlayer();
  }

  function gunsBodyHtml() {
    const { players, demos } = maps();
    const careerRows = [];
    for (const demo of playerDemos(payload, playerId, {})) {
      for (const row of demo.rounds || []) {
        if (row.p?.[playerId]) careerRows.push(row);
      }
    }
    const allIds = playerDemos(payload, playerId, {}).map((d) => d.id);
    const gunByFile = gunMapForPlayer(careerRows, playerId, allIds);
    const rows = playerRows(payload, playerId, ui, players, demos);
    const guns = aggregateGuns(rows, playerId, players, demos, gunByFile);
    return `${filtersHtml()}<div id="pf-stats">${dd('guns', 'Weapons', gunsHtml(guns), { open: true })}</div>`;
  }

  // ---- KD Matrix ---------------------------------------------------------------

  function kdModel() {
    const { players, demos } = maps();
    return kdMatrixModel(playerRows(payload, playerId, ui, players, demos), playerId);
  }

  /** Rounds of this player the scan has not classified yet (under the filters). */
  function kdUnscanned() {
    return playerId && payload ? kdModel().unscanned : 0;
  }

  function kdStatsHtml() {
    const { players, demos } = maps();
    return kdMatrixHtml(kdModel(), kd, { playerId, playerName, demos, players, escapeHtml, scan: aimProgress });
  }

  /**
   * Called when the KD Matrix becomes the visible chapter. Kills are
   * classified by the same per-player scan the Aim chapter starts, so a
   * player whose matches predate it gets them measured on the first visit.
   */
  function enterKdChapter() {
    if (!playerId || chapterLocked('kd')) return;
    if (kdUnscanned() > 0) ensureAimScanForPlayer();
  }

  function kdBodyHtml() {
    return `${filtersHtml()}<div id="pf-stats">${kdStatsHtml()}</div>`;
  }

  function mapsBodyHtml() {
    return `${filtersHtml({ withSide: false })}<div id="pf-stats">${mapsStatsHtml()}</div>`;
  }

  // ---- Zones ----------------------------------------------------------------

  /**
   * The map the Zones chapter shows: the toolbar's, or with none picked the
   * one this player or team has the most rounds on.
   */
  function zoneMapCode() {
    if (ui.map) return ui.map;
    const key = teamKey ? teamNameKey(teamKey) : '';
    const counts = new Map();
    for (const demo of payload?.demos || []) {
      const mine = playerId
        ? (demo.players || []).some((p) => p.id === playerId)
        : teamSideOf(demo, key) !== 0;
      if (!mine) continue;
      const code = String(demo.map || '').toUpperCase();
      counts.set(code, (counts.get(code) || 0) + (demo.rounds?.length || 0));
    }
    const ranked = PERF_MAPS.map((m) => [m.code, counts.get(m.code) || 0]).sort((a, b) => b[1] - a[1]);
    return ranked[0]?.[1] ? ranked[0][0] : '';
  }

  /**
   * Every round of the subject on the zone map (what to load), and the ones
   * the toolbar keeps (what to count), with the subject's players in each:
   * one for a player, the five who played for a team that match.
   */
  function zoneContext() {
    const code = zoneMapCode();
    const { players, demos } = maps();
    const filter = {
      ...statsFilterFrom({ ...ui, map: code }),
      roundOwn: ui.side && ui.callOwn ? [ui.callOwn] : [],
      roundOpp: ui.side && ui.callOpp ? [ui.callOpp] : []
    };
    const last = Number(ui.last) || 0;
    const key = teamKey ? teamNameKey(teamKey) : '';
    const allowed = playerId
      ? lastDemoIds(payload, playerId, last, filter, players, demos)
      : lastTeamDemoIds(payload, teamKey, last, filter, players, demos);
    const jobs = [];
    const rounds = [];
    const names = new Map();
    for (const demo of payload?.demos || []) {
      if (String(demo.map || '').toUpperCase() !== code) continue;
      let team = 0;
      let ids = [];
      if (playerId) {
        const seat = (demo.players || []).find((p) => p.id === playerId);
        if (!seat) continue;
        team = seat.team === 2 ? 2 : 1;
        ids = [playerId];
      } else {
        team = teamSideOf(demo, key);
        if (!team) continue;
        ids = (demo.players || []).filter((p) => p.team === team).map((p) => p.id);
      }
      for (const p of demo.players || []) if (!names.has(p.id)) names.set(p.id, p.name || p.id);
      const at = demoTimestamp(demo);
      const passes = allowed.has(demo.id);
      for (const row of demo.rounds || []) {
        const file = String(row.f || '').trim();
        if (!file) continue;
        const here = ids.filter((id) => row.p?.[id]);
        if (!here.length) continue;
        jobs.push({ file, ids: here });
        if (passes && rowPasses(row, filter, team, players, demos)) rounds.push({ file, ids: here, at, row });
      }
    }
    return {
      subject: playerId ? `p:${playerId}` : `t:${key}`,
      mapCode: code,
      jobs,
      rounds,
      phase: ui.phase || '',
      perPlayer: !playerId,
      nameOf: (id) => names.get(id) || id
    };
  }

  function zonesBodyHtml() {
    return `${filtersHtml({ zones: true })}<div id="pf-stats">${zones.html()}</div>`;
  }

  function bodyHtml() {
    // A locked chapter keeps its tab and loses its tables. The prompt takes the
    // place of the body, not of the page: the filters above a table nobody may
    // read are noise, and the tab has to stay clickable for the lock to be the
    // thing that sells the plan.
    if ((playerId || teamKey) && chapterLocked(chapter)) return '<div data-pf-gate></div>';
    if (chapter === 'zones' && (playerId || teamKey)) return zonesBodyHtml();
    if (!playerId && teamKey) {
      return chapter === 'maps' ? teamMapsBodyHtml() : teamSummaryHtml();
    }
    if (!playerId) {
      return '';
    }
    if (chapter === 'maps') return mapsBodyHtml();
    if (chapter === 'guns') return gunsBodyHtml();
    if (chapter === 'aim') return aimBodyHtml();
    if (chapter === 'kd') return kdBodyHtml();
    return summaryHtml();
  }

  /**
   * Fill the slot `bodyHtml` left with the shared upgrade prompt.
   *
   * Built as a node rather than as markup because upgradeGate.js owns both the
   * copy and the button, and there is one of each in the app.
   */
  function mountChapterGate() {
    const slot = host.querySelector('[data-pf-gate]');
    if (!slot) return;
    const ents = getEntitlements();
    const key = CAP.STATS_PERFORMANCE_CHAPTERS;
    const tier = ents?.requiredPlan(key) || null;
    const label = ents?.label(key) || 'Maps and Guns';
    slot.appendChild(
      upgradePrompt({
        message: tier
          ? `${label} is available on ${PLAN_NAMES[tier] || tier}.`
          : `${label} is not available.`,
        requiredTier: tier
      })
    );
  }

  function bindChrome() {
    attachTips(host);
    bindStatsHScroll(host);
    const chart = host.querySelector('.pf-chart-scroll');
    if (chart) chart.scrollLeft = chart.scrollWidth;
  }

  function refreshStats() {
    const slot = host.querySelector('#pf-stats');
    if (!slot) return;
    if (chapter === 'zones') {
      if (playerId || teamKey) zones.update(zoneContext());
      return;
    }
    if (!playerId) {
      // A team. The comparison line is fetched per map / date window, and this
      // path is only reached by filters that are not in that stamp, so the
      // cards keep the peers they already have.
      if (!teamKey) return;
      slot.innerHTML = chapter === 'maps' ? teamMapsStatsHtml() : teamStatsHtml();
      bindChrome();
      return;
    }
    if (chapter === 'guns') {
      const { players, demos } = maps();
      const careerRows = [];
      for (const demo of playerDemos(payload, playerId, {})) {
        for (const row of demo.rounds || []) {
          if (row.p?.[playerId]) careerRows.push(row);
        }
      }
      const allIds = playerDemos(payload, playerId, {}).map((d) => d.id);
      const gunByFile = gunMapForPlayer(careerRows, playerId, allIds);
      const rows = playerRows(payload, playerId, ui, players, demos);
      slot.innerHTML = dd('guns', 'Weapons', gunsHtml(aggregateGuns(rows, playerId, players, demos, gunByFile)), {
        open: true
      });
    } else if (chapter === 'maps') {
      slot.innerHTML = mapsStatsHtml();
    } else if (chapter === 'kd') {
      slot.innerHTML = kdStatsHtml();
    } else if (chapter === 'aim') {
      const stats = aimStats();
      slot.innerHTML = aimWaiting(stats)
        ? aimScanningHtml(aimProgress, spinnerHtml)
        : aimChapterHtml(aimModel(stats), escapeHtml);
      // The chapter carries the calendar slot, so repainting it empties one.
      if (playerId && !chapterLocked('aim')) paintActivity(playerId);
    } else if (chapter === 'zones') {
      zones.update(zoneContext());
      return;
    } else if (chapter === 'summary') {
      slot.innerHTML = summaryStatsHtml();
    }
    bindChrome();
  }

  function render() {
    if (!host) return;
    mountHead();
    host.innerHTML = bodyHtml();
    paintedLock = chapterLocked(chapter);
    mountChapterGate();
    bindChrome();
    paintSuggest();
    writeUrl();
    // Not awaited: the calendar is two network round trips and the chapter has
    // already painted everything it holds.
    if (chapter === 'aim' && playerId && !paintedLock) paintActivity(playerId);
    if (chapter === 'zones' && (playerId || teamKey) && !paintedLock) zones.update(zoneContext());
    else zones.detach();
    if (!playerId && !teamKey) {
      document.querySelector('[data-pf-search]')?.focus();
    }
  }

  /**
   * Paint for the current selection. The payload is scoped to whoever is
   * selected, so changing that selection is a fetch, not just a re-render.
   */
  async function renderScoped() {
    if (!host) return;
    mountHead();
    const ids = playerId
      ? demosForPlayer(roster, playerId)
      : teamKey
        ? demosForTeam(roster, teamKey)
        : [];
    if (ids.length && scopedTo !== scopeStamp(ids)) {
      host.innerHTML = `<div class="is-loading" role="status">${spinnerHtml('Loading matches…')}</div>`;
      try {
        await ensurePayload();
      } catch (err) {
        host.innerHTML = `<p class="view-empty">${escapeHtml(
          formatApiError(err).message || 'Could not load stats.'
        )}</p>`;
        return;
      }
    }
    render();
    if (playerId) ensureAimScanForPlayer();
    // Peer averages land separately: the cards render immediately with the
    // player's own numbers and gain their comparison notch a moment later.
    if (playerId) {
      const before = playerId;
      ensurePeers().then(() => {
        if (playerId === before) render();
      });
    } else if (teamKey) {
      const before = teamKey;
      ensureTeamPeers().then((fetched) => {
        if (fetched && teamKey === before) render();
      });
    }
  }

  function pickPlayer(id) {
    const p = rosterPlayers(roster, '', Infinity).find((x) => x.id === id);
    playerId = id;
    playerName = p?.name || id;
    teamKey = '';
    chapter = 'summary';
    kd.pick = null;
    searchQuery = '';
    searchOpen = false;
    // A different subject: the previous one's scan progress is not this one's.
    stopAimPoll();
    aimProgress = null;
    aimChecking = false;
    aimPollBusy = false;
    aimTrackedFor = '';
    renderScoped();
  }

  function pickTeam(key) {
    teamKey = key;
    playerId = '';
    playerName = '';
    chapter = 'summary';
    searchQuery = '';
    searchOpen = false;
    // A different subject: the previous one's scan progress is not this one's.
    stopAimPoll();
    aimProgress = null;
    aimChecking = false;
    aimPollBusy = false;
    aimTrackedFor = '';
    renderScoped();
  }

  function resolveDefault() {
    if (playerId) {
      const p = rosterPlayers(roster, '', Infinity).find((x) => x.id === playerId);
      if (p) playerName = p.name;
      return;
    }
    if (teamKey) return;
    const uname = auth?.username || auth?.displayName || '';
    const hit = findPlayerByUsername(rosterPlayers(roster, '', Infinity), uname);
    if (hit) {
      playerId = hit.id;
      playerName = hit.name;
    }
  }

  host.addEventListener('click', (e) => {
    const chapterBtn = e.target.closest('[data-pf-chapter]');
    if (chapterBtn) {
      chapter = chapterBtn.dataset.pfChapter || 'summary';
      render();
      if (chapter === 'aim') enterAimChapter();
      if (chapter === 'kd') enterKdChapter();
      return;
    }
    const kdSide = e.target.closest('[data-pf-kd-side]');
    if (kdSide) {
      kd.side = kdSide.dataset.pfKdSide === 'kills' ? 'kills' : 'deaths';
      refreshStats();
      return;
    }
    const kdPick = e.target.closest('[data-pf-kd-pick]');
    if (kdPick) {
      const next = readPick(kdPick.dataset.pfKdPick);
      // The lit category again closes its list.
      kd.pick = samePick(kd.pick, next) ? null : next;
      refreshStats();
      if (kd.pick) host.querySelector('.pf-kd-list')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }
    if (e.target.closest('[data-pf-kd-clear]')) {
      kd.pick = null;
      refreshStats();
      return;
    }
    const pick = e.target.closest('[data-pf-pick]');
    if (pick) {
      const [kind, ...rest] = String(pick.dataset.pfPick || '').split('|');
      const key = rest.join('|');
      if (kind === 'player') pickPlayer(key);
      else if (kind === 'team') pickTeam(key);
      return;
    }
    const buyPick = e.target.closest('[data-pf-buy]');
    if (buyPick) {
      const key = buyPick.dataset.pfBuy === 'oppEcon' ? 'oppEcon' : 'econ';
      ui[key] = buyPick.dataset.value === '' ? null : Number(buyPick.dataset.value);
      renderAfterFilterChange();
      return;
    }
    if (e.target.closest('[data-pf-econ-swap]')) {
      [ui.econ, ui.oppEcon] = [ui.oppEcon, ui.econ];
      [ui.hasAwp, ui.oppHasAwp] = [ui.oppHasAwp, ui.hasAwp];
      renderAfterFilterChange();
      return;
    }
    const mapPick = e.target.closest('[data-pf-map]');
    if (mapPick) {
      const code = mapPick.dataset.pfMap || '';
      // Zones always shows a map, so it offers no "Any map" row.
      ui.map = code;
      // A call belongs to a map.
      ui.callOwn = '';
      ui.callOpp = '';
      renderAfterFilterChange();
      return;
    }
    const resultBtn = e.target.closest('[data-pf-result]');
    if (resultBtn) {
      ui.result = ui.result === resultBtn.dataset.pfResult ? '' : resultBtn.dataset.pfResult;
      renderAfterFilterChange();
      return;
    }
    const openingBtn = e.target.closest('[data-pf-opening]');
    if (openingBtn) {
      ui.opening = ui.opening === openingBtn.dataset.pfOpening ? '' : openingBtn.dataset.pfOpening;
      renderAfterFilterChange();
      return;
    }
    const side = e.target.closest('[data-pf-side]');
    if (side) {
      ui.side = ui.side === side.dataset.pfSide ? '' : side.dataset.pfSide;
      // Calls are named per side.
      ui.callOwn = '';
      ui.callOpp = '';
      renderAfterFilterChange();
      return;
    }
    const cal = e.target.closest('[data-pf-calendar]');
    if (cal) {
      e.preventDefault();
      calendarOpen = !calendarOpen;
      render();
      return;
    }
    const matchTh = e.target.closest('.pf-matches [data-sort]');
    if (matchTh) {
      const key = matchTh.dataset.sort;
      if (matchSort.key === key) matchSort.dir = matchSort.dir === 'desc' ? 'asc' : 'desc';
      else {
        matchSort.key = key;
        matchSort.dir = 'desc';
      }
      render();
      return;
    }
    const gunTh = e.target.closest('[data-pf-gun-sort]');
    if (gunTh) {
      const key = gunTh.dataset.pfGunSort;
      if (gunSort.key === key) gunSort.dir = gunSort.dir === 'asc' ? 'desc' : 'asc';
      else {
        gunSort.key = key;
        gunSort.dir = key === 'label' ? 'asc' : 'desc';
      }
      render();
    }
  });

  host.addEventListener(
    'toggle',
    (e) => {
      const details = e.target;
      if (details instanceof HTMLDetailsElement && details.dataset.pfDd) {
        ddState.set(details.dataset.pfDd, details.open);
        // A table measured while it was closed has no size to scroll by.
        if (details.open) bindStatsHScroll(details);
        return;
      }
      if (details instanceof HTMLDetailsElement && details.classList.contains('st-round-multi')) {
        if (details.open) {
          for (const d of host.querySelectorAll('details.st-round-multi[open], details.st-rank-dd[open]')) {
            if (d !== details) d.removeAttribute('open');
          }
          placeFixedMenu(details);
          requestAnimationFrame(() => placeFixedMenu(details));
        }
        return;
      }
      if (!(details instanceof HTMLDetailsElement) || !details.classList.contains('st-rank-dd')) {
        return;
      }
      if (details.open) {
        placeRankMenu(details);
        requestAnimationFrame(() => placeRankMenu(details));
      }
    },
    true
  );

  host.addEventListener('input', (e) => {
    const rank = e.target.closest('[data-rank]');
    if (!rank) return;
    const field = String(rank.dataset.rank || '').split('|').pop();
    if (field !== 'rankOwn' && field !== 'rankOpp') return;
    ui[field] = rank.value || '';
    syncRankSummary(rank.closest('details'), ui.rankOwn, ui.rankOpp);
    refreshStats();
  });

  host.addEventListener('change', (e) => {
    const awp = e.target.closest('[data-pf-awp]');
    if (awp) {
      const key = awp.dataset.pfAwp === 'oppHasAwp' ? 'oppHasAwp' : 'hasAwp';
      ui[key] = Boolean(awp.checked);
      const keep = awp.closest('details')?.dataset.buyMenu;
      renderAfterFilterChange();
      if (keep) {
        const reopen = host.querySelector(`details[data-buy-menu="${keep}"]`);
        if (reopen) {
          reopen.setAttribute('open', '');
          placeFixedMenu(reopen);
        }
      }
      return;
    }
    const field = e.target.closest('[data-pf-filter]');
    if (!field) return;
    const key = field.dataset.pfFilter;
    if (key === 'last') ui.last = Number(field.value) || 0;
    else if (key === 'map') {
      ui.map = field.value || '';
      // A call belongs to a map.
      ui.callOwn = '';
      ui.callOpp = '';
    } else if (key === 'econ' || key === 'oppEcon') {
      ui[key] = field.value === '' ? null : Number(field.value);
    } else if (key === 'result') ui.result = field.value === 'won' || field.value === 'lost' ? field.value : '';
    else if (key === 'opening') ui.opening = field.value === '5v4' || field.value === '4v5' ? field.value : '';
    else if (key === 'phase') ui.phase = PHASES.some((p) => p.key === field.value) ? field.value : '';
    else if (key === 'callOwn' || key === 'callOpp') ui[key] = field.value || '';
    else if (key === 'dateFrom' || key === 'dateTo') {
      ui[key] = field.value || '';
      if (ui.dateFrom && ui.dateTo && ui.dateFrom > ui.dateTo) {
        if (key === 'dateFrom') ui.dateTo = ui.dateFrom;
        else ui.dateFrom = ui.dateTo;
      }
      calendarOpen = true;
    }
    renderAfterFilterChange();
  });

  document.getElementById('page-head-actions')?.addEventListener('input', (e) => {
    const input = e.target.closest('[data-pf-search]');
    if (!input) return;
    searchQuery = input.value;
    searchOpen = true;
    paintSuggest();
  });

  document.getElementById('page-head-actions')?.addEventListener('focusin', (e) => {
    if (e.target.closest('[data-pf-search]')) {
      searchOpen = true;
      paintSuggest();
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.pf-search-wrap')) {
      if (searchOpen) {
        searchOpen = false;
        paintSuggest();
      }
    }
    if (!e.target.closest('.st-date-wrap') && calendarOpen) {
      calendarOpen = false;
      const pop = host.querySelector('.st-date-popover');
      const wrap = host.querySelector('.st-date-wrap');
      if (pop) pop.hidden = true;
      wrap?.classList.remove('open');
    }
    if (!e.target.closest('details.st-rank-dd, details.st-round-multi')) {
      for (const d of host.querySelectorAll('details.st-rank-dd[open], details.st-round-multi[open]')) {
        d.removeAttribute('open');
      }
    }
  });

  document.getElementById('page-head-actions')?.addEventListener('click', (e) => {
    const chapterBtn = e.target.closest('[data-pf-chapter]');
    if (chapterBtn) {
      chapter = chapterBtn.dataset.pfChapter || 'summary';
      render();
      if (chapter === 'aim') enterAimChapter();
      if (chapter === 'kd') enterKdChapter();
      return;
    }
    const pick = e.target.closest('[data-pf-pick]');
    if (!pick) return;
    const [kind, ...rest] = String(pick.dataset.pfPick || '').split('|');
    const key = rest.join('|');
    if (kind === 'player') pickPlayer(key);
    else if (kind === 'team') pickTeam(key);
  });

  async function show(params = {}) {
    visible = true;
    host.innerHTML = `<div class="is-loading" role="status">${spinnerHtml('Loading player list…')}</div>`;
    // The catalogue first: the selection has to be known before there is
    // anything worth fetching stats for.
    try {
      await ensureRoster();
    } catch (err) {
      host.innerHTML = `<p class="view-empty">${escapeHtml(formatApiError(err).message || 'Could not load stats.')}</p>`;
      return;
    }
    const before = playerId;
    playerId = String(params.player || playerId || '').trim();
    if (playerId !== before) kd.pick = null;
    playerName = String(params.name || playerName || '').trim();
    teamKey = String(params.team || teamKey || '').trim();
    const ch = String(params.chapter || chapter || 'summary');
    const chapters = teamKey && !playerId ? TEAM_CHAPTERS : CHAPTERS;
    chapter = chapters.some((c) => c.key === ch) ? ch : 'summary';
    resolveDefault();
    await renderScoped();
    if (chapter === 'aim') enterAimChapter();
    if (chapter === 'kd') enterKdChapter();
    // The gate may have been painted against the pre-/api/me answer.
    void getEntitlements()
      ?.ready()
      .then(() => {
        if (visible && chapterLocked(chapter) !== paintedLock) render();
      });
  }

  auth?.onChange?.(() => {
    if (!playerId && roster) {
      resolveDefault();
      renderScoped();
    }
  });

  return {
    onShow: show,
    onHide() {
      visible = false;
      // A poll that outlives the page repaints somebody else's screen, which
      // is the same failure `visible` exists to prevent for the search box.
      stopAimPoll();
      document.getElementById('page-head-actions')?.replaceChildren();
    }
  };
}
