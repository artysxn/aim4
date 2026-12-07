// ---------------------------------------------------------------------------
// site/teamView.js
// The TEAM shell: Overview, Documents, Roles & Positions, Stratbook Editor,
// and My Strategies.
//
// One controller owns all five pages because they share the same roster fetch:
// Overview and Roles re-render that snapshot. Documents, Stratbook Editor, and
// My Strategies refetch on show so items created elsewhere (antistrat, Add
// strategy from a round) appear without a full reload. Team pages are
// signed-in only, except /d/<shareId> document links which open view-only for
// anyone. The server rejects anything the account may not do, so the UI hides
// controls rather than enforcing rules.
// ---------------------------------------------------------------------------

import {
  createTeam,
  createTeamDummy,
  deleteTeamDocument,
  deleteTeamStrategy,
  moveTeamStrategy,
  fetchDemo,
  fetchDemos,
  fetchInvite,
  fetchStatus,
  fetchTeamAutocoach,
  fetchTeamDocument,
  fetchSharedDocument,
  fetchTeams,
  fetchPeerAverages,
  fetchUtilityIndex,
  joinTeam,
  leaveTeam,
  markTeamAutocoachDemo,
  mergeTeamMember,
  resetTeamAutocoachDemos,
  rollTeamInvite,
  savePlaylist,
  saveTeamDocument,
  saveTeamStrategy,
  setTeamPosition,
  teamMemberAction
} from '../replays/api.js';
import { getEntitlements } from '../lib/entitlements.js';
import { useMeteredFeature } from '../lib/meteredFeature.js';
import { CAP } from '../../shared/entitlements/keys.js';
import { PLAN_NAMES } from '../../shared/entitlements/catalogue.js';
import { MAPS, mapIcon } from '../replays/shared/roundId.js';
import { icon as dsIcon } from '../ui/icons.js';
import { teamNameKey } from '../replays/shared/statsMath.js';
import { createStatsPanel } from '../replays/stats/statsPanel.js';
import { getStatsPayload } from '../replays/statsCache.js';
import { createRoundListPanel } from '../replays/analytics/roundListPanel.js';
import { analyzeDemoCoach } from '../replays/coach/analyzeDemo.js';
import { COACH_CATEGORY_LABELS } from '../replays/coach/coachMessages.js';
import { POSITION_MAPS, positionsFor } from '../replays/roles/teamPositions.js';
import { moveStrategyInList } from '../../shared/stratbookOrder.js';
import { playerStratsTsv, stratbookTsv } from './stratbookCopy.js';
import { publicOrigin } from './publicOrigin.js';
import {
  mapWinrateCompareKind,
  mapWinrateFillWidth,
  mapWinrateGapSpan,
  mapWinrateHint
} from '../replays/analytics/mapWinrateHint.js';
import { DELTA_BANDS, deltaLevel, deltaMarkHtml } from '../replays/performance/deltaMark.js';
import { createDocsEditor } from './docsEditor.js';
import { mountDrawingBoard } from './drawingBoard.js';
import { mountTeamComms } from './teamComms/commsPage.js';
import { mountUtilityArchive } from './utilityArchive.js';
import { spinnerHtml } from '../lib/spinner.js';
import { renderStratNoteLinks, safeHref } from './stratNoteLinks.js';
import { viewerHref } from '../replays/shared/viewerLink.js';

/** Below this a per-side winrate is noise, so the bar stays empty. */
const MIN_SIDE_ROUNDS = 12;
/** Overview map pool: Overpass is out of the active pool. */
const OVERVIEW_MAPS = POSITION_MAPS.filter((m) => m.code !== 'OVP');

const PAGES = [
  'team-overview',
  'team-docs',
  'team-roles',
  'team-stratbook',
  'team-strategies',
  'team-drawing-board',
  'team-utility-archive',
  'team-autocoach',
  'team-comms'
];

/** Lists that other shells write to. Refetch the roster when these pages show. */
const REFETCH_ON_SHOW = new Set(['team-docs', 'team-stratbook', 'team-strategies']);

const STRAT_ECONOMY = [
  'Pistol',
  'Full buy',
  'Full buy + AWP',
  'Antiforce',
  'Force',
  'Eco'
];
const STRAT_CATEGORY_T = [
  'Pistol',
  'Set call',
  'Default',
  'Opener',
  'Midround',
  'Lateround',
  'Cheap exec'
];
const STRAT_CATEGORY_CT = [
  'Pistol',
  'Set call',
  'Default',
  'Opener',
  'Midround',
  'Setup',
  'Retake'
];
/** Both sides' categories, for the view filter (the page shows T and CT together). */
const STRAT_CATEGORY_ALL = [...new Set([...STRAT_CATEGORY_T, ...STRAT_CATEGORY_CT])];
/** Maps A to Z by name: a strategy's first number is its map's place here, T then CT. */
const STRAT_MAP_ORDER = [...POSITION_MAPS]
  .sort((a, b) => a.name.localeCompare(b.name))
  .map((m) => m.code);

/**
 * Number each strategy of one map side as "<side>.<n>": the side is 1 for the
 * first map's T side, 2 for its CT side, 3 for the next map's T side and so
 * on; n counts down that side's list in the team's order (new strategies
 * last, rows moved by dragging), the whole side and not just what the view
 * filter shows.
 */
function stratNumbers(list, mapCode, side) {
  const at = STRAT_MAP_ORDER.indexOf(mapCode);
  const first = (at < 0 ? STRAT_MAP_ORDER.length : at) * 2 + (side === 'CT' ? 2 : 1);
  return new Map(list.map((s, i) => [s.id, `${first}.${i + 1}`]));
}

const SB_COLOR_DEFAULTS = {
  'econ-pistol': '#7a7a7a',
  'econ-full-buy': '#3db8b0',
  'econ-full-buy-awp': '#2a9d96',
  'econ-antiforce': '#8b8fd4',
  'econ-force': '#d4a05a',
  'econ-eco': '#5a5a5a',
  'cat-pistol': '#7a7a7a',
  'cat-set-call': '#3f8f4a',
  'cat-default': '#2a5c45',
  'cat-opener': '#b56a3a',
  'cat-midround': '#7a4ea8',
  'cat-lateround': '#8a3a5c',
  'cat-cheap-exec': '#a87830',
  'cat-setup': '#3a6f8f',
  'cat-retake': '#8f3a4a'
};

const SB_ECON_COLOR_LABELS = STRAT_ECONOMY;
const SB_CAT_COLOR_LABELS = [
  ...new Set([...STRAT_CATEGORY_T, ...STRAT_CATEGORY_CT])
];

function stratToneSlug(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

function econToneKey(value) {
  return `econ-${stratToneSlug(value)}`;
}

function catToneKey(value) {
  return `cat-${stratToneSlug(value)}`;
}

function formatWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${String(d.getFullYear()).slice(-2)}`;
}

/**
 * @param {{auth: object, escapeHtml: (s: string) => string}} deps
 */
export function initTeamView({ auth, escapeHtml }) {
  const shellEl = document.getElementById('tm-shell');
  if (!shellEl) return { onShow() {}, onHide() {} };

  const ents = getEntitlements(auth);

  /** @type {object[]} */
  let teams = [];
  /** @type {object|null} */
  let team = null;
  let demos = [];
  let page = 'team-overview';
  let loadToken = 0;
  let loaded = false;
  let status = '';
  let statusBad = false;
  /** @type {ReturnType<typeof createDocsEditor>|null} */
  let editor = null;
  /** Doc id currently mounted in `editor` (survives soft re-renders). */
  let mountedDocId = '';
  /** @type {{ destroy: () => void }|null} */
  let boardMount = null;
  let boardMountKey = '';
  /** @type {{ destroy: () => void }|null} */
  let commsMount = null;
  let commsMountKey = '';
  /** `{ map, throwId }` from `/team/utility-archive?map=&u=`. */
  let pendingUtilityFocus = { map: '', throwId: '' };
  /** @type {ReturnType<typeof createStatsPanel>|null} */
  let overviewStatsPanel = null;
  /** @type {ReturnType<typeof createRoundListPanel>|null} */
  let overviewRoundList = null;
  let overviewStatsKey = '';
  let overviewMapsKey = '';
  /** Selected map code on Overview, or '' for all. */
  let overviewMapFilter = '';
  /** @type {Array<{code: string, name: string, matches: number, wins: number, losses: number, roundWinrate: number|null, prw: number|null}>} */
  let overviewMaps = [];
  let overviewMapsLoading = false;
  let overviewMapsToken = 0;
  /** Library T/CT round winrate per map, from peer averages. */
  let overviewLeagueSides = {};
  /** Lazy-loaded timeline viewer module. */
  let viewerModule = null;
  let openDocId = '';
  /** Filter on the Documents page search box. */
  let docsQuery = '';
  /** Public /d/<code> landings — view-only, signed in or not. */
  let pendingShare = '';
  let openingShare = false;
  let shareView = false;
  /** @type {object|null} */
  let sharedDoc = null;
  let rolesSide = 'T';
  /** @type {{ players: object[], demos: object[], unanalyzedCount: number }|null} */
  let autocoachSummary = null;
  let autocoachLoading = false;
  let autocoachBusy = '';
  let autocoachSelectedPlayer = '';
  let autocoachReviewDemoId = '';
  /** @type {Set<string>} */
  let autocoachSelectedDemos = new Set();
  /** @type {Array<{id: string, map: string, type: string, name: string, throws: object[]}>} */
  let utilityIndex = [];
  let utilityIndexTeamId = '';
  let loadInFlight = false;
  let demosLoaded = false;

  /**
   * A strategy's links, oldest field shape included.
   *
   * The server already folds `link3d` / `link2d` into `links`, but a payload
   * cached from before that lands would not have, so the same fallback is here.
   */
  /** Prompt for a URL and append it to a strategy's list. */
  async function addStratLink(id, list) {
    const url = window.prompt('Link URL (https://…)', '');
    if (url === null) return;
    const trimmed = url.trim();
    if (!trimmed) return;
    const label = (window.prompt('Label (optional)', '') || '').trim();
    await patchStrategy(id, { links: [...list, { url: trimmed, label }] });
    render();
  }

  function stratLinks(s) {
    if (Array.isArray(s?.links)) return s.links.filter((l) => l && l.url);
    const out = [];
    if (s?.link3d) out.push({ url: s.link3d, label: '3D' });
    if (s?.link2d) out.push({ url: s.link2d, label: '2D' });
    return out;
  }

  /** A short name for a link with no label of its own. */
  function linkHostLabel(url) {
    try {
      const u = new URL(url);
      return u.host.replace(/^www\./, '') || 'Link';
    } catch {
      return 'Link';
    }
  }

  /** The strategy whose settings popover is open (its id), or ''. */
  let openRowMenu = '';
  /** The Stratbook dropdown left open across a redraw (Players takes several picks), or ''. */
  let openSbDropdown = '';
  /** Member whose My Strategies view is shown. */
  let strategiesPlayerId = '';
  const SB_ZOOM_KEY = 'aim4.stratbookZoom';
  const SB_ZOOM_STEPS = [50, 75, 100, 125, 150, 175, 200];
  let stratbookZoom = 100;
  try {
    const saved = Number(localStorage.getItem(SB_ZOOM_KEY));
    if (SB_ZOOM_STEPS.includes(saved)) stratbookZoom = saved;
  } catch {
    /* ignore */
  }
  /**
   * My Strategies row height, in px.
   *
   * A row was a fixed 34px: one 17.4px line of note with 8px of padding above
   * and below. That is a lot of air for a table read as a list, so the default
   * is 22 and the padding is derived from it. 18 is the floor, where the line
   * of text IS the row.
   */
  const SB_ROW_KEY = 'aim4.stratbookRowHeight';
  const SB_ROW_STEPS = [18, 22, 26, 30, 34, 38];
  const SB_ROW_DEFAULT = 22;
  /** The line box a row is built around; padding is whatever is left over. */
  const SB_ROW_LINE = 18;
  let stratbookRowHeight = SB_ROW_DEFAULT;
  try {
    const savedRow = Number(localStorage.getItem(SB_ROW_KEY));
    if (SB_ROW_STEPS.includes(savedRow)) stratbookRowHeight = savedRow;
  } catch {
    /* ignore */
  }

  const SB_VIEW_KEY = 'aim4.stratbookView';
  /** @type {'compact'|'full'} */
  let stratbookView = 'compact';
  try {
    const savedView = localStorage.getItem(SB_VIEW_KEY);
    if (savedView === 'compact' || savedView === 'full') stratbookView = savedView;
  } catch {
    /* ignore */
  }
  /** The Stratbook shows one map at a time; the last one picked comes back. */
  const SB_MAP_KEY = 'aim4.stratbookMap';
  let stratbookMap = '';
  try {
    stratbookMap = localStorage.getItem(SB_MAP_KEY) || '';
  } catch {
    /* ignore */
  }
  const SB_COLORS_KEY = 'aim4.stratbookColors';
  /** @type {Record<string, string>} */
  let stratbookColors = { ...SB_COLOR_DEFAULTS };
  try {
    const raw = JSON.parse(localStorage.getItem(SB_COLORS_KEY) || '{}');
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) && k in SB_COLOR_DEFAULTS) {
          stratbookColors[k] = v;
        }
      }
    }
  } catch {
    /* ignore */
  }
  let stratbookSettingsOpen = false;
  /** The Stratbook's view filter: one economy, one category, or both ('' is any). */
  const SB_FILTER_KEY = 'aim4.stratbookFilter';
  let stratbookFilter = { economy: '', category: '' };
  try {
    const raw = JSON.parse(localStorage.getItem(SB_FILTER_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      stratbookFilter = {
        economy: STRAT_ECONOMY.includes(raw.economy) ? raw.economy : '',
        category: STRAT_CATEGORY_ALL.includes(raw.category) ? raw.category : ''
      };
    }
  } catch {
    /* ignore */
  }
  let stratbookFilterOpen = false;
  let pendingInvite = '';
  /**
   * Who the backend says is calling. The client's own Supabase session is not
   * the authority here: if the backend cannot verify it, every team call would
   * fail, and a page full of dead controls is worse than an honest prompt.
   */
  let account = { signedIn: false, id: '', username: '', admin: false, verifies: true };
  /** Set on an /i/<code> landing so the page can name the team before sign-in. */
  let invitePreview = null;

  const signedIn = () => account.signedIn;
  const myId = () => account.id;

  function setStatus(text, bad = false) {
    status = text || '';
    statusBad = Boolean(bad);
    // Success toasts are hidden; surface failures so actions aren't silent.
    if (bad && text) window.alert(text);
  }

  async function run(fn, _okText = '') {
    try {
      return await fn();
    } catch (err) {
      setStatus(err?.message || 'That did not work.', true);
      return null;
    }
  }

  // ---- data ---------------------------------------------------------------

  async function ensureDemos() {
    if (!signedIn() || demosLoaded) return;
    demosLoaded = true;
    try {
      // Prefer a team-name filter so Overview does not download the whole library.
      const teamName = String(team?.name || '').trim();
      const r = teamName
        ? await fetchDemos({ team: teamName })
        : await fetchDemos({ limit: 200 });
      demos = (r.demos || []).filter((d) => (d.status || 'ready') === 'ready');
    } catch {
      demos = [];
      demosLoaded = false;
    }
    if (page === 'team-overview') render();
  }

  async function load() {
    if (loadInFlight) return;
    loadInFlight = true;
    const token = ++loadToken;
    try {
      // Share links are public: open the document without waiting on account status.
      const share = pendingShare;
      if (share) {
        if (openingShare) return;
        openingShare = true;
        loaded = false;
        render();
        try {
          await openSharedDoc(share);
          if (token !== loadToken) return;
          pendingShare = '';
          loaded = true;
        } finally {
          openingShare = false;
        }
        return;
      }

      const status = await fetchStatus().catch(() => null);
      if (token !== loadToken) return;
      account = { ...account, ...(status?.account || { signedIn: false }) };
      if (!signedIn()) {
        // An invite is readable signed out, so the visitor at least learns who
        // invited them and to what before being asked to sign in.
        invitePreview = pendingInvite
          ? (await fetchInvite(pendingInvite).catch(() => null))?.invite || null
          : null;
        teams = [];
        team = null;
        demos = [];
        demosLoaded = false;
        loaded = true;
        render();
        return;
      }
      // Teams only here — the full demo library is heavy and only needed on Overview.
      const teamList = await fetchTeams().catch(() => []);
      if (token !== loadToken) return;
      adoptTeams(teamList);
      loaded = true;
      if (pendingInvite) {
        const code = pendingInvite;
        pendingInvite = '';
        await run(async () => {
          const res = await joinTeam(code);
          teams = res.teams || teams;
          team = teams.find((t) => t.id === res.team?.id) || team;
        }, 'You joined the team.');
      }
      render();
      if (page === 'team-overview') void ensureDemos();
    } finally {
      if (token === loadToken) loadInFlight = false;
    }
  }

  /** Keep the selected team across reloads when it still exists. */
  function adoptTeams(teamList) {
    teams = teamList || [];
    const nextTeam = teams.find((t) => t.id === team?.id) || teams[0] || null;
    if (nextTeam?.id !== team?.id) {
      autocoachSummary = null;
      autocoachSelectedPlayer = '';
      autocoachReviewDemoId = '';
      demos = [];
      demosLoaded = false;
    }
    team = nextTeam;
  }

  /**
   * Documents / stratbook can change outside this shell. Paint the current
   * snapshot first, then replace it when GET /api/teams returns.
   */
  async function refreshTeam() {
    if (!signedIn() || loadInFlight) return;
    const token = ++loadToken;
    const teamList = await fetchTeams().catch(() => null);
    if (token !== loadToken || !teamList) return;
    adoptTeams(teamList);
    if (page === 'team-stratbook' || page === 'team-strategies') {
      utilityIndexTeamId = '';
    }
    render();
  }

  // ---- shared chrome ------------------------------------------------------

  function destroyBoardMount() {
    boardMount?.destroy?.();
    boardMount = null;
    boardMountKey = '';
  }

  function mountBoardPage(kind) {
    const key = `${kind}:${team.id}`;
    if (boardMount && boardMountKey === key) {
      if (kind === 'utility' && (pendingUtilityFocus.map || pendingUtilityFocus.throwId)) {
        boardMount.focusThrow?.(pendingUtilityFocus);
      }
      return;
    }
    destroyBoardMount();
    boardMountKey = key;
    const deps = { host: shellEl, teamId: team.id, escapeHtml, headerHtml };
    boardMount =
      kind === 'drawing'
        ? mountDrawingBoard(deps)
        : mountUtilityArchive({ ...deps, initialFocus: pendingUtilityFocus });
  }

  async function ensureUtilityIndex(force = false) {
    if (!team?.id) {
      utilityIndex = [];
      utilityIndexTeamId = '';
      return;
    }
    if (!force && utilityIndexTeamId === team.id) return;
    try {
      utilityIndex = await fetchUtilityIndex(team.id);
      utilityIndexTeamId = team.id;
    } catch {
      utilityIndex = [];
      utilityIndexTeamId = team.id;
    }
  }

  /** Escape note text, then turn `<label><!id><URL=…>` into links. */
  function noteWithUtilityLinks(raw) {
    return renderStratNoteLinks(raw, { escapeHtml });
  }

  /**
   * The round a throw came from, framed on the thrower half a second before he
   * lets go. Only throws imported from a demo carry this; hand-placed lineups
   * have no round to open and just copy.
   */
  function throwMomentHref(th) {
    if (!th?.round || !th?.tick) return '';
    return viewerHref({ file: th.round, tick: th.tick, focus: th.player || '' });
  }

  /** Stratbook 2D field: same-origin paths stay in the app, anything else is a tab. */
  function strat2dHref(raw) {
    const href = safeHref(raw);
    if (!href) return '';
    try {
      const u = new URL(href, window.location.origin);
      if (u.origin === window.location.origin) return `${u.pathname}${u.search}${u.hash}`;
    } catch {
      /* keep the sanitized href */
    }
    return href;
  }

  async function copyUtilityById(id) {
    if (utilityIndexTeamId !== team?.id) await ensureUtilityIndex();
    let th = null;
    for (const g of utilityIndex) {
      const hit = (g.throws || []).find((t) => t.id === id);
      if (hit) {
        th = hit;
        break;
      }
    }
    if (!th) {
      const entry = utilityIndex.find((g) => g.id === id);
      const throws = Array.isArray(entry?.throws) ? entry.throws : [];
      if (throws.length === 1) th = throws[0];
    }
    if (!th) {
      setStatus(`No throw ${id} in the archive.`, true);
      return;
    }
    // Opened before the clipboard await: a tab opened after one is a popup as
    // far as the browser is concerned, and gets blocked.
    const href = throwMomentHref(th);
    const opened = href ? window.open(href, '_blank', 'noopener') : null;

    const text = [th.setpos, th.setang].filter(Boolean).join('\n');
    if (!text) {
      setStatus(
        opened ? 'Opened the round. That throw has no setpos / setang yet.' : 'That throw has no setpos / setang yet.',
        !opened
      );
      return;
    }
    const where = opened ? ' Round opened.' : '';
    try {
      await navigator.clipboard.writeText(text);
      setStatus(th.comment ? `Copied. ${th.comment}${where}` : `Copied ${id}.${where}`);
    } catch {
      setStatus('Could not copy to clipboard.', true);
    }
  }

  /**
   * "Creating a team is available on Team Tier 3."
   *
   * The plan name comes from the catalogue, through the cheapest plan that
   * unlocks the key, so renaming the ladder cannot leave this page offering a
   * tier that no longer exists. There is no typed-in fallback for the same
   * reason: if nothing on the ladder offers the capability, say that instead of
   * naming a plan nobody can buy.
   */
  function planGateMessage(what, key) {
    const plan = ents.requiredPlan(key);
    return plan
      ? `${what} is available on ${PLAN_NAMES[plan] || plan}.`
      : `${what} is not available on your plan.`;
  }

  function headerHtml(title = '', actions = '') {
    const picker =
      teams.length > 1
        ? `<select class="site-select tm-team-picker" data-team-picker>${teams
            .map(
              (t) =>
                `<option value="${escapeHtml(t.id)}"${t.id === team?.id ? ' selected' : ''}>${escapeHtml(
                  t.name
                )}${t.isOwner ? ' (owner)' : ''}</option>`
            )
            .join('')}</select>`
        : '';
    if (!title && !picker && !actions) return '';
    return `
      <div class="tm-head">
        ${title ? `<h2 class="tm-title">${escapeHtml(title)}</h2>` : ''}
        <div class="tm-head-actions">${picker}${actions}</div>
      </div>`;
  }

  function signedOutHtml(what) {
    if (invitePreview) {
      return `<div class="tm-empty">
        <h2 class="tm-title">${escapeHtml(invitePreview.name)}</h2>
        <div class="tm-setup-card tm-invite-card">
          <h3>@${escapeHtml(invitePreview.ownerName)} invited you</h3>
          <p class="tm-note">${escapeHtml(
            `${invitePreview.members} of ${invitePreview.maxMembers} places taken.`
          )}</p>
          <p class="tm-note">Sign in and you join automatically.</p>
        </div>
      </div>`;
    }
    const sessionButNoServer = Boolean(auth?.isLoggedIn);
    const message = !sessionButNoServer
      ? 'Sign in to use your team pages.'
      : account.verifies === false
        ? 'The backend cannot verify sign-ins yet. Set SUPABASE_URL and SUPABASE_ANON_KEY on the server, then reload.'
        : 'Your session did not reach the backend. Reload the page, and sign in again if that does not help.';
    return `<div class="tm-empty">
      <h2 class="tm-title">${escapeHtml(what)}</h2>
      <p class="view-empty">${escapeHtml(message)}</p>
    </div>`;
  }

  function noTeamHtml() {
    const canCreate = ents.can(CAP.TEAM_CREATE_LIMIT);
    const canJoin = ents.can(CAP.TEAM_JOIN);
    return `
      ${headerHtml('Team')}
      <div class="tm-setup">
        <div class="tm-setup-card">
          <h3>Create a team</h3>
          <p class="tm-note">${
            canCreate
              ? `You can own a team. Invite members with a link.`
              : escapeHtml(planGateMessage('Creating a team', CAP.TEAM_CREATE_LIMIT))
          }</p>
          <div class="tm-row">
            <input class="site-input" id="tm-new-name" type="text" maxlength="40" placeholder="Team name"${
              canCreate ? '' : ' disabled'
            } />
            <button type="button" class="btn primary" data-create${canCreate ? '' : ' disabled'}>Create</button>
          </div>
        </div>
        <div class="tm-setup-card">
          <h3>Join with an invite</h3>
          <p class="tm-note">${
            canJoin
              ? `Paste the code or the whole aim4.io/i/ link.`
              : escapeHtml(planGateMessage('Joining a team', CAP.TEAM_JOIN))
          }</p>
          <div class="tm-row">
            <input class="site-input" id="tm-join-code" type="text" maxlength="80" placeholder="dNfrkEs"${
              canJoin ? '' : ' disabled'
            } />
            <button type="button" class="btn" data-join${canJoin ? '' : ' disabled'}>Join</button>
          </div>
        </div>
      </div>`;
  }

  // ---- overview -----------------------------------------------------------

  function memberLabel(m) {
    if (m.dummy) return escapeHtml(m.username);
    return `@${escapeHtml(m.username)}`;
  }

  function memberRowHtml(m) {
    const me = !m.dummy && m.id === myId();
    const dummy = Boolean(m.dummy);
    const canMerge = team.isAdmin;
    const canManageReal = team.isOwner && !me && !dummy;
    const canRemoveDummy = dummy && team.isAdmin;
    const dragAttrs =
      canMerge && !dummy
        ? `draggable="true" data-drag-member="${escapeHtml(m.id)}"`
        : dummy && canMerge
          ? `data-drop-dummy="${escapeHtml(m.id)}"`
          : '';
    const actions = canManageReal
      ? `<span class="tm-member-actions">
            <button type="button" class="btn btn-sm" data-kick="${escapeHtml(m.id)}">Kick</button>
            <button type="button" class="btn btn-sm danger" data-ban="${escapeHtml(m.id)}">Ban</button>
          </span>`
      : canRemoveDummy
        ? `<span class="tm-member-actions">
            <button type="button" class="btn btn-sm danger" data-kick="${escapeHtml(
              m.id
            )}" title="Remove placeholder">Remove</button>
          </span>`
        : '<span class="tm-member-actions" aria-hidden="true"></span>';
    return `
      <li class="tm-member${me ? ' me' : ''}${dummy ? ' is-dummy' : ''}" ${dragAttrs}>
        <span class="tm-member-name">${memberLabel(m)}${me ? ' (you)' : ''}</span>
        ${actions}
      </li>`;
  }

  /** Demos where either side's display name matches the current team. */
  function demosForTeam() {
    const want = teamNameKey(team?.name || '');
    if (!want) return [];
    return demos.filter((d) => {
      const a = teamNameKey(d.team1?.name);
      const b = teamNameKey(d.team2?.name);
      return a === want || b === want;
    });
  }

  function pct1(n) {
    return Number.isFinite(n) ? `${n.toFixed(1)}%` : '—';
  }

  function emptyMapStats() {
    return OVERVIEW_MAPS.map((m) => ({
      code: m.code,
      name: m.name,
      matches: 0,
      wins: 0,
      losses: 0,
      rounds: 0,
      roundWinrate: null,
      tWinrate: null,
      tRounds: 0,
      tPrw: null,
      ctWinrate: null,
      ctRounds: 0,
      ctPrw: null,
      pistolWinrate: null,
      pistols: 0,
      prw: null
    }));
  }

  function mapsBodyHtml() {
    if (overviewMapsLoading && !overviewMaps.length) {
      return `<div class="is-loading" role="status" aria-live="polite">${spinnerHtml('Loading map stats…')}</div>`;
    }
    const rows = overviewMaps.length ? overviewMaps : emptyMapStats();
    /**
     * A round winrate as a bar grown from the left. The 50% mark is a reference
     * line, not an origin. Predicted vs actual is a hatch on the gap: thin
     * dashes past the solid (under), thick dashes as the extra tip (over).
     */
    const sideBar = (side, rate, rounds, prw, league) => {
      const known = Number.isFinite(rate) && rounds >= MIN_SIDE_ROUNDS;
      const fill = known ? mapWinrateFillWidth(rate, prw) : 0;
      const kind = known ? mapWinrateCompareKind(rate, prw) : '';
      const gap = kind ? mapWinrateGapSpan(rate, prw) : null;
      const overlay =
        gap && kind
          ? `<span class="tm-map-bar-prw is-${kind}" style="left:${gap.left}%;width:${gap.width}%"></span>`
          : '';
      const hint = kind ? mapWinrateHint(rate, prw) : '';
      const mark = deltaMarkHtml(known ? deltaLevel(rate, league, DELTA_BANDS.winrate) : 0);
      const title = hint
        ? hint
        : `${side} round winrate${known ? ` ${pct1(rate)} over ${rounds} rounds` : ', not enough rounds yet'}${
            known && Number.isFinite(league) ? `. Library ${league.toFixed(1)}%.` : ''
          }`;
      return `<span class="tm-map-bar" data-side="${side}" title="${escapeHtml(title)}">
        <span class="tm-map-bar-track">
          <span class="tm-map-bar-fill" style="width:${fill}%"></span>
          ${overlay}
        </span>
        <span class="tm-map-bar-label"><span class="tm-map-bar-side">${side}</span>${mark}</span>
      </span>`;
    };
    return `<ul class="tm-maps-list">${rows
      .map((m) => {
        const active = overviewMapFilter === m.code ? ' is-active' : '';
        const logo = mapIcon(m.code);
        const name = `${
          logo
            ? `<img class="tm-map-logo" src="${escapeHtml(logo)}" alt="" width="22" height="22" loading="lazy" draggable="false" />`
            : ''
        }<span class="tm-map-label">${escapeHtml(m.name)}</span>${
          m.matches > 0 ? `<span class="tm-map-record">${m.wins}W ${m.losses}L</span>` : ''
        }`;
        return `
      <li class="tm-map-row${active}" data-tm-map="${escapeHtml(m.code)}" role="button" tabindex="0">
        <span class="tm-map-name">${name}</span>
        <span class="tm-map-bars">
          ${sideBar('T', m.tWinrate, m.tRounds, m.tPrw, overviewLeagueSides[m.code]?.T)}
          ${sideBar('CT', m.ctWinrate, m.ctRounds, m.ctPrw, overviewLeagueSides[m.code]?.CT)}
        </span>
      </li>`;
      })
      .join('')}</ul>`;
  }

  function paintOverviewMaps() {
    const el = document.getElementById('tm-overview-maps');
    if (el) el.innerHTML = mapsBodyHtml();
  }

  function destroyOverviewStats() {
    if (overviewStatsPanel) {
      overviewStatsPanel.destroy();
      overviewStatsPanel = null;
    }
    if (overviewRoundList) {
      overviewRoundList.destroy();
      overviewRoundList = null;
    }
    overviewStatsKey = '';
    overviewMapsKey = '';
    overviewMapFilter = '';
    overviewMaps = [];
    overviewLeagueSides = {};
    overviewMapsLoading = false;
    overviewMapsToken++;
  }

  /**
   * Per-map W/L, round winrate, and predicted round winrate for our team name.
   */
  async function refreshOverviewMaps(teamDemos) {
    const token = ++overviewMapsToken;
    const ids = teamDemos.map((d) => d.id).filter(Boolean);
    overviewMapsLoading = true;
    paintOverviewMaps();
    if (!ids.length) {
      overviewMaps = emptyMapStats();
      overviewMapsLoading = false;
      paintOverviewMaps();
      return;
    }
    try {
      // Map record + team PRW only. The per-player rating columns (aim, duels)
      // are four fifths of the payload and nothing here reads them.
      const peersP = fetchPeerAverages()
        .then((peers) => {
          if (token !== overviewMapsToken) return;
          if (peers?.mapSides) {
            overviewLeagueSides = peers.mapSides;
            paintOverviewMaps();
          }
        })
        .catch(() => {});
      const payload = await getStatsPayload(ids, { columns: 'team' });
      if (token !== overviewMapsToken) return;
      const want = teamNameKey(team?.name || '');
      /** @type {Map<string, {matches: number, wins: number, losses: number, rounds: number, won: number, prwSum: number, prwN: number}>} */
      const acc = new Map();
      for (const m of OVERVIEW_MAPS) {
        acc.set(m.code, {
          matches: 0,
          wins: 0,
          losses: 0,
          rounds: 0,
          won: 0,
          prwSum: 0,
          prwN: 0,
          // Per side, because a map is two different games and a single
          // winrate hides which half of it is the problem.
          T: { rounds: 0, won: 0, prwSum: 0, prwN: 0 },
          CT: { rounds: 0, won: 0, prwSum: 0, prwN: 0 },
          pistols: 0,
          pistolsWon: 0
        });
      }
      for (const d of payload.demos || []) {
        const code = String(d.map || '').toUpperCase();
        if (!acc.has(code)) continue;
        const side =
          teamNameKey(d.name1) === want ? 1 : teamNameKey(d.name2) === want ? 2 : 0;
        if (!side) continue;
        const s = acc.get(code);
        s.matches += 1;
        if (d.winner === side) s.wins += 1;
        else if (d.winner === 1 || d.winner === 2) s.losses += 1;
        for (const row of d.rounds || []) {
          s.rounds += 1;
          const won = row.w === side;
          if (won) s.won += 1;
          const ourSide = side === 1 ? row.s1 : row.s2;
          const bag = ourSide === 'T' ? s.T : ourSide === 'CT' ? s.CT : null;
          if (bag) {
            bag.rounds += 1;
            if (won) bag.won += 1;
          }
          // MR12: rounds 1 and 13 open each half on pistols.
          if (row.n === 1 || row.n === 13) {
            s.pistols += 1;
            if (won) s.pistolsWon += 1;
          }
          const prw = side === 1 ? row.prw1 : row.prw2;
          if (Number.isFinite(prw)) {
            s.prwSum += prw;
            s.prwN += 1;
            if (bag) {
              bag.prwSum += prw;
              bag.prwN += 1;
            }
          }
        }
      }
      const rate = (bag) => (bag.rounds ? (bag.won / bag.rounds) * 100 : null);
      const sidePrw = (bag) => (bag.prwN ? bag.prwSum / bag.prwN : null);
      overviewMaps = OVERVIEW_MAPS.map((m) => {
        const s = acc.get(m.code);
        return {
          code: m.code,
          name: m.name,
          matches: s.matches,
          wins: s.wins,
          losses: s.losses,
          rounds: s.rounds,
          roundWinrate: s.rounds ? (s.won / s.rounds) * 100 : null,
          tWinrate: rate(s.T),
          tRounds: s.T.rounds,
          tPrw: sidePrw(s.T),
          ctWinrate: rate(s.CT),
          ctRounds: s.CT.rounds,
          ctPrw: sidePrw(s.CT),
          pistolWinrate: s.pistols ? (s.pistolsWon / s.pistols) * 100 : null,
          pistols: s.pistols,
          prw: s.prwN ? s.prwSum / s.prwN : null
        };
      }).sort(
        (a, b) =>
          b.matches - a.matches || a.name.localeCompare(b.name)
      );
    } catch {
      if (token !== overviewMapsToken) return;
      overviewMaps = emptyMapStats();
    }
    overviewMapsLoading = false;
    paintOverviewMaps();
  }

  /** Lean payload for the overview round list, keyed by the team demo set. */
  let overviewRoundListPayload = null;
  let overviewRoundListFor = '';

  /**
   * The round library panel needs each round's `rl` tag, and used to read the
   * stats panel's payload for it. The stats panel is served by the aggregate
   * endpoint now and holds no rounds, so the list fetches its own — under the
   * `roundLibrary` contract (81 bytes a round), scoped to this team's demos,
   * and cached by statsCache like every other scoped pull.
   */
  function paintRoundList() {
    if (!overviewRoundList) return;
    const ids = demosForTeam().map((d) => d.id).filter(Boolean);
    const key = ids.join(',');
    const paint = () =>
      overviewRoundList.update({
        preferredMap: overviewMapFilter,
        teamName: team?.name || '',
        payload: overviewRoundListFor === key ? overviewRoundListPayload : null
      });
    paint();
    if (!ids.length || overviewRoundListFor === key) return;
    void getStatsPayload(ids, { columns: 'roundLibrary' })
      .then((payload) => {
        const now = demosForTeam().map((d) => d.id).filter(Boolean).join(',');
        if (now !== key) return;
        overviewRoundListPayload = payload;
        overviewRoundListFor = key;
        paint();
      })
      .catch(() => {});
  }

  function applyOverviewMapToStats() {
    if (!overviewStatsPanel?.applyView) return;
    const maps = overviewMapFilter ? [overviewMapFilter] : [];
    overviewStatsPanel.applyView({ maps });
    paintRoundList();
  }

  function selectOverviewMap(code) {
    const next = overviewMapFilter === code ? '' : code;
    overviewMapFilter = next;
    paintOverviewMaps();
    // Single-demo stats leave the middle panel scoped to one match; a map pick
    // should return to the full team library with that map filter.
    if (String(overviewStatsKey).startsWith('single:')) {
      overviewStatsKey = '';
      mountOverviewExtras();
      return;
    }
    applyOverviewMapToStats();
  }

  function mountOverviewExtras() {
    const teamDemos = demosForTeam();
    const listMount = document.getElementById('tm-overview-roundlist');
    if (listMount) {
      if (!overviewRoundList) overviewRoundList = createRoundListPanel({ escapeHtml });
      if (overviewRoundList.el.parentElement !== listMount) {
        listMount.replaceChildren(overviewRoundList.el);
      }
    }
    const mount = document.getElementById('tm-overview-stats');
    if (mount) {
      const ids = teamDemos.map((d) => d.id).filter(Boolean);
      // Team-scoped stats. Map picks filter those same demos; they do not
      // expand to the full database.
      const key = `${team.id}|${teamNameKey(team.name)}|${ids.join(',')}`;
      if (!overviewStatsPanel) overviewStatsPanel = createStatsPanel({
        escapeHtml,
        omitTeamColumn: true,
        syncUrl: false
      });
      if (overviewStatsPanel.el.parentElement !== mount) {
        mount.replaceChildren(overviewStatsPanel.el);
      }
      if (overviewStatsKey !== key) {
        overviewStatsKey = key;
        if (!ids.length) {
          const filtersEl = overviewStatsPanel.el.querySelector('#st-filters');
          const body = overviewStatsPanel.el.querySelector('#st-body');
          const scope = overviewStatsPanel.el.querySelector('#st-scope');
          if (filtersEl) filtersEl.innerHTML = '';
          if (scope) scope.textContent = team.name || '';
          if (body) {
            body.innerHTML =
              '<p class="view-empty">No replays with this team name yet. Rename demo teams to match, or upload matches.</p>';
          }
          paintRoundList();
        } else {
          void overviewStatsPanel
            .load({
              demos: ids,
              title: team.name || '',
              teamName: team.name || '',
              tab: 'teams',
              maps: overviewMapFilter ? [overviewMapFilter] : []
            })
            .then(() => applyOverviewMapToStats());
        }
      } else {
        applyOverviewMapToStats();
      }
    }
    const mapsKey = `${team.id}|${teamNameKey(team.name)}|${idsKey(teamDemos)}`;
    if (overviewMapsKey !== mapsKey) {
      overviewMapsKey = mapsKey;
      void refreshOverviewMaps(teamDemos);
    } else {
      paintOverviewMaps();
    }
  }

  function idsKey(list) {
    return list
      .map((d) => d.id)
      .filter(Boolean)
      .join(',');
  }

  function formatInviteCooldown(readyAt) {
    const ms = Math.max(0, (Number(readyAt) || 0) - Date.now());
    if (ms <= 0) return '';
    const totalMin = Math.ceil(ms / 60000);
    if (totalMin < 60) return `${totalMin}m`;
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }

  function rollInviteButtonHtml() {
    if (!team?.isOwner) return '';
    const readyAt = Number(team.inviteRollReadyAt) || 0;
    const left = formatInviteCooldown(readyAt);
    if (left) {
      return `<button type="button" class="btn btn-sm" data-roll disabled title="New invite available in ${escapeHtml(
        left
      )}">New invite in ${escapeHtml(left)}</button>`;
    }
    return `<button type="button" class="btn btn-sm" data-roll title="Invalidate the current link and mint a new one (24h cooldown)">New invite link</button>`;
  }

  function membersCardHtml() {
    const members = team.members || [];
    const banned = team.banned || [];
    const realCount = team.realMembers ?? members.filter((m) => !m.dummy).length;
    return `
      <section class="tm-card tm-members-card">
        <div class="tm-card-head">
          <h3 class="tm-card-title">Members</h3>
          <span class="tm-count">${realCount} / ${team.maxMembers || 7}</span>
        </div>
        <ul class="tm-members">${members.map(memberRowHtml).join('')}</ul>
        ${
          team.isOwner
            ? `<div class="tm-row tm-placeholder-add">
                <button type="button" class="btn btn-sm" data-add-dummy>Add placeholder</button>
              </div>`
            : ''
        }
        ${
          team.isOwner
            ? `<div class="tm-invite">
                <div class="tm-row">
                  <input class="site-input" id="tm-invite-url" readonly value="${escapeHtml(
                    inviteUrl()
                  )}" aria-label="Invite link" />
                  <button type="button" class="btn btn-sm" data-copy>Copy</button>
                  ${rollInviteButtonHtml()}
                </div>
              </div>`
            : '<p class="tm-note">Only the team owner can share the invite link.</p>'
        }
        ${
          banned.length
            ? `<div class="tm-banned">
                <h4 class="tm-sub">Banned</h4>
                <ul class="tm-members">${banned
                  .map(
                    (b) =>
                      `<li class="tm-member"><span class="tm-member-name">@${escapeHtml(
                        b.username
                      )}</span><span class="tm-member-actions"><button type="button" class="btn btn-sm" data-unban="${escapeHtml(
                        b.id
                      )}">Lift ban</button></span></li>`
                  )
                  .join('')}</ul>
              </div>`
            : ''
        }
        ${
          team.isOwner
            ? ''
            : '<div class="tm-row tm-leave"><button type="button" class="btn btn-sm danger" data-leave>Leave team</button></div>'
        }
      </section>`;
  }

  function overviewHtml() {
    return `
      ${headerHtml('')}
      <div class="tm-grid tm-grid-overview">
        <div class="tm-overview-left">
          <section class="tm-card">
            <div class="tm-card-head">
              <h3 class="tm-card-title">Map winrate</h3>
            </div>
            <div id="tm-overview-maps">${mapsBodyHtml()}</div>
          </section>
        </div>

        <div class="tm-overview-main">
          <section class="tm-card tm-overview-stats">
            <div class="tm-card-head">
              <h3 class="tm-card-title">Statistics</h3>
            </div>
            <div id="tm-overview-stats" class="tm-overview-stats-mount"></div>
          </section>
          <div id="tm-overview-roundlist"></div>
        </div>
      </div>`;
  }

  function inviteUrl() {
    return `${publicOrigin()}/i/${team?.invite || ''}`;
  }

  // ---- documents ----------------------------------------------------------

  function documentShareUrl(shareId) {
    if (!shareId) return '';
    return `${publicOrigin()}/d/${shareId}`;
  }

  function sharedDocHtml(doc) {
    return `
      <div class="tm-docs tm-docs-shared">
        <aside class="tm-docs-side">
          <nav class="tm-doc-outline" data-doc-outline hidden></nav>
        </aside>
        <div class="tm-doc-main" id="tm-doc-main">
          <div class="tm-doc-head">
            <h1 class="tm-doc-title-static">${escapeHtml(doc.title || 'Untitled')}</h1>
            <span class="tm-note">View only</span>
          </div>
          <div id="tm-doc-editor"></div>
        </div>
      </div>`;
  }

  function mountSharedEditor(doc) {
    destroyBoardMount();
    destroyOverviewStats();
    editor?.destroy();
    editor = null;
    mountedDocId = '';
    shellEl.innerHTML = sharedDocHtml(doc);
    const host = shellEl.querySelector('#tm-doc-editor');
    if (!host) return;
    editor = createDocsEditor({
      escapeHtml,
      onSave: async () => {
        throw new Error('This shared link is view only.');
      }
    });
    mountedDocId = doc.id || doc.shareId || 'shared';
    host.appendChild(editor.el);
    editor.load({ html: doc.html || '' });
    editor.el.querySelector('#doc-surface')?.setAttribute('contenteditable', 'false');
    editor.el.querySelector('#doc-toolbar')?.setAttribute('hidden', 'hidden');
  }

  async function openSharedDoc(shareId) {
    shareView = true;
    page = 'team-docs';
    try {
      const doc = await fetchSharedDocument(shareId);
      if (!doc) throw new Error('That document link is not valid.');
      sharedDoc = doc;
      mountSharedEditor(doc);
    } catch (err) {
      sharedDoc = null;
      editor?.destroy();
      editor = null;
      mountedDocId = '';
      shellEl.innerHTML = `<div class="tm-empty">
        <p class="view-empty">${escapeHtml(err.message || 'That document link is not valid.')}</p>
      </div>`;
    }
  }

  function documentsHtml() {
    const open = (team.documents || []).find((d) => d.id === openDocId);
    return `
      ${headerHtml('')}
      <div class="tm-docs">
        <aside class="tm-docs-side">
        <div class="rp-filters-head tm-side-head">
          <h2 class="rp-filters-title">${dsIcon('team-docs', { size: 18 })}<span>Documents</span></h2>
        </div>
        <div class="tm-doc-list rp-fbox">
          ${docsListInnerHtml()}
        </div>
        <nav class="tm-doc-outline" data-doc-outline hidden></nav>
        </aside>
        <div class="tm-doc-main" id="tm-doc-main">
          ${
            open
              ? `<div id="tm-doc-editor"></div>`
              : '<p class="view-empty">Pick a document, or start a new one.</p>'
          }
        </div>
      </div>`;
  }

  function sortedDocs() {
    return [...(team.documents || [])].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function filteredDocs() {
    const q = docsQuery.trim().toLowerCase();
    const docs = sortedDocs();
    if (!q) return docs;
    return docs.filter((d) => {
      const title = String(d.title || '').toLowerCase();
      const author = String(d.authorName || '').toLowerCase();
      return title.includes(q) || author.includes(q);
    });
  }

  function docItemHtml(d) {
    return `
              <div class="tm-doc-item${d.id === openDocId ? ' active' : ''}" data-open-doc="${escapeHtml(
                d.id
              )}" title="@${escapeHtml(d.authorName || '')} · ${escapeHtml(formatWhen(d.updatedAt))}">
                <span class="tm-doc-name">${escapeHtml(d.title)}</span>
                ${
                  d.canEdit
                    ? `<button type="button" class="rp-btn-icon tm-doc-del" data-del-doc="${escapeHtml(
                        d.id
                      )}" title="Delete" aria-label="Delete">${dsIcon('delete', { size: 16 })}</button>`
                    : ''
                }
              </div>`;
  }

  function docsListInnerHtml() {
    const docs = filteredDocs();
    if (!docs.length) {
      return docsQuery.trim()
        ? '<p class="tm-side-empty">No matches.</p>'
        : '<p class="tm-side-empty">No documents yet.</p>';
    }
    return docs.map(docItemHtml).join('');
  }

  function paintDocsList() {
    const list = shellEl.querySelector('.tm-doc-list');
    if (list) list.innerHTML = docsListInnerHtml();
  }

  function mountDocsHeadActions() {
    const slot = document.getElementById('page-head-actions');
    if (!slot) return;
    if (page !== 'team-docs' || shareView) return;
    if (slot.querySelector('[data-doc-search]')) {
      const input = slot.querySelector('[data-doc-search]');
      if (input && document.activeElement !== input) input.value = docsQuery;
      return;
    }
    slot.innerHTML = `
      <input type="search" class="tm-doc-search" data-doc-search placeholder="Search" spellcheck="false" autocomplete="off" aria-label="Search documents" />
      <button type="button" class="btn btn-sm primary" data-new-doc>New document</button>`;
    const input = slot.querySelector('[data-doc-search]');
    if (input) input.value = docsQuery;
  }

  function clearDocsHeadActions() {
    const slot = document.getElementById('page-head-actions');
    if (slot?.querySelector('[data-doc-search]')) slot.replaceChildren();
  }

  async function createDocument() {
    const res = await run(
      () => saveTeamDocument(team.id, { title: 'Untitled', html: '' }),
      'Document created.'
    );
    if (res?.document) {
      team = res.team || team;
      teams = teams.map((x) => (x.id === team.id ? team : x));
      openDocId = res.document.id;
      render();
    }
  }

  function syncCopyLink() {
    const open = (team?.documents || []).find((d) => d.id === openDocId);
    const url = open ? documentShareUrl(open.shareId) : '';
    const btn = editor?.el?.querySelector('[data-copy-doc-link]');
    if (!btn) return;
    if (url) {
      btn.hidden = false;
      btn.title = url;
    } else {
      btn.hidden = true;
      btn.title = '';
    }
  }

  /** Patch the docs sidebar without tearing down the live editor. */
  function refreshDocsChrome() {
    paintDocsList();
    syncCopyLink();
    editor?.refreshOutline?.();
  }

  async function mountEditor() {
    const host = shellEl.querySelector('#tm-doc-editor');
    if (!host || !openDocId) return;
    // Keep the live surface when the open doc has not changed.
    if (editor && mountedDocId === openDocId && host.contains(editor.el)) {
      refreshDocsChrome();
      return;
    }
    const wantId = openDocId;
    const doc = await fetchTeamDocument(team.id, wantId).catch(() => null);
    if (!doc || openDocId !== wantId) return;
    const hostNow = shellEl.querySelector('#tm-doc-editor');
    if (!hostNow) return;
    const meta = (team.documents || []).find((d) => d.id === wantId);
    if (meta && doc.shareId && meta.shareId !== doc.shareId) {
      meta.shareId = doc.shareId;
    }
    editor?.destroy();
    editor = createDocsEditor({
      escapeHtml,
      onSave: async (html) => {
        if (!meta?.canEdit) throw new Error('You can only edit your own documents.');
        const res = await saveTeamDocument(team.id, { id: wantId, html });
        if (res?.team) {
          team = res.team;
          teams = teams.map((t) => (t.id === team.id ? team : t));
          // Sidebar timestamps only. Never re-render the shell while typing.
          if (page === 'team-docs' && openDocId === wantId) refreshDocsChrome();
        }
      }
    });
    mountedDocId = wantId;
    hostNow.appendChild(editor.el);
    editor.load({ html: doc.html });
    if (!meta?.canEdit) {
      editor.el.querySelector('#doc-surface')?.setAttribute('contenteditable', 'false');
      editor.el.querySelector('#doc-toolbar')?.classList.add('is-readonly');
    }
    refreshDocsChrome();
  }

  // ---- roles & positions --------------------------------------------------

  function rolesHtml() {
    const members = team.members || [];
    const canEdit = team.isAdmin;
    const positions = team.positions || {};

    const rosterRows = members
      .map((m) => {
        const owner = m.role === 'owner';
        const dummy = Boolean(m.dummy);
        const dragAttrs =
          canEdit && !dummy
            ? `draggable="true" data-drag-member="${escapeHtml(m.id)}"`
            : dummy && canEdit
              ? `data-drop-dummy="${escapeHtml(m.id)}"`
              : '';
        const kindSelect = canEdit
          ? `<select class="site-select" data-kind="${escapeHtml(m.id)}"${
              owner ? ' disabled' : ''
            }>
                <option value="player"${m.kind !== 'coach' ? ' selected' : ''}>Player</option>
                <option value="coach"${m.kind === 'coach' ? ' selected' : ''}>Coach</option>
              </select>`
          : m.kind === 'coach'
            ? 'Coach'
            : 'Player';
        const roleSelect = canEdit
          ? owner
            ? `<select class="site-select" disabled>
                  <option value="owner" selected>Owner</option>
                </select>`
            : team.isOwner
              ? `<select class="site-select" data-role="${escapeHtml(m.id)}">
                  <option value="player"${
                    m.role === 'player' || m.role === 'coach' ? ' selected' : ''
                  }>Member</option>
                  <option value="admin"${m.role === 'admin' ? ' selected' : ''}>Admin</option>
                </select>`
              : `<select class="site-select" disabled>
                  <option value="${m.role === 'admin' ? 'admin' : 'player'}" selected>${
                    m.role === 'admin' ? 'Admin' : 'Member'
                  }</option>
                </select>`
          : owner
            ? 'Owner'
            : m.role === 'admin'
              ? 'Admin'
              : 'Member';
        const actions =
          team.isOwner && !owner && !dummy
            ? `<button type="button" class="btn btn-sm" data-transfer="${escapeHtml(
                m.id
              )}">Make owner</button>`
            : dummy && canEdit
              ? `<button type="button" class="btn btn-sm danger" data-kick="${escapeHtml(
                  m.id
                )}">Remove</button>`
              : '';
        return `
        <tr class="${dummy ? 'is-dummy' : ''}" ${dragAttrs}>
          <td class="tm-cell-name">${memberLabel(m)}</td>
          <td>${kindSelect}</td>
          <td>${roleSelect}</td>
          <td class="tm-cell-actions">${actions}</td>
        </tr>`;
      })
      .join('');

    const positionRows = members
      .map((m) => {
        const bag = positions[m.id]?.[rolesSide] || {};
        const dummy = Boolean(m.dummy);
        const dragAttrs =
          canEdit && !dummy
            ? `draggable="true" data-drag-member="${escapeHtml(m.id)}"`
            : dummy && canEdit
              ? `data-drop-dummy="${escapeHtml(m.id)}"`
              : '';
        const cells = POSITION_MAPS.map((map) => {
          const value = bag[map.code] || '';
          const options = positionsFor(rolesSide, map.code)
            .map(
              (pos) =>
                `<option value="${escapeHtml(pos)}"${pos === value ? ' selected' : ''}>${escapeHtml(
                  pos
                )}</option>`
            )
            .join('');
          return `<td>${
            canEdit
              ? `<select class="site-select tm-pos" data-pos="${escapeHtml(m.id)}|${escapeHtml(
                  map.code
                )}"><option value="">-</option>${options}</select>`
              : escapeHtml(value || '-')
          }</td>`;
        }).join('');
        return `<tr class="${dummy ? 'is-dummy' : ''}" ${dragAttrs}><td class="tm-cell-name">${memberLabel(
          m
        )}</td>${cells}</tr>`;
      })
      .join('');

    return `
      ${headerHtml('')}
      <div class="tm-grid tm-grid-roles-top">
        <section class="tm-card">
          <h3 class="tm-card-title">Roster</h3>
          ${
            canEdit
              ? '<p class="tm-note">Drag a member onto a placeholder to merge seats and positions.</p>'
              : ''
          }
          <table class="tm-table">
            <thead><tr><th>Member</th><th>Kind</th><th>Permissions</th><th></th></tr></thead>
            <tbody>${rosterRows}</tbody>
          </table>
          ${canEdit ? '' : '<p class="tm-note">Only team admins can change this.</p>'}
        </section>

        ${membersCardHtml()}
      </div>

      <section class="tm-card">
        <div class="tm-card-head">
          <h3 class="tm-card-title">Positions</h3>
          <div class="rp-seg rp-seg-side" role="group" aria-label="Side">
            <button type="button" class="rp-seg-btn${
              rolesSide === 'T' ? ' active' : ''
            }" data-side="T" aria-label="T" title="T">
              <img src="/icons/icon_t.png" alt="" width="16" height="16" draggable="false" />
            </button>
            <button type="button" class="rp-seg-btn${
              rolesSide === 'CT' ? ' active' : ''
            }" data-side="CT" aria-label="CT" title="CT">
              <img src="/icons/icon_ct.png" alt="" width="16" height="16" draggable="false" />
            </button>
          </div>
        </div>
        <div class="tm-table-scroll">
          <table class="tm-table tm-pos-table ${rolesSide === 'CT' ? 'ct' : 't'}">
            <thead>
              <tr><th>${rolesSide} side</th>${POSITION_MAPS.map((m) => {
                const logo = mapIcon(m.code);
                return `<th><span class="tm-pos-map">${
                  logo
                    ? `<img class="tm-map-logo" src="${escapeHtml(logo)}" alt="" width="18" height="18" loading="lazy" draggable="false" />`
                    : ''
                }${escapeHtml(m.name)}</span></th>`;
              }).join('')}</tr>
            </thead>
            <tbody>${positionRows}</tbody>
          </table>
        </div>
      </section>`;
  }

  function wipHtml() {
    return `
      ${headerHtml('')}
      <div class="tm-wip"><p>Work in progress...</p></div>`;
  }

  function mapLabel(code) {
    return MAPS[code]?.name || code || '—';
  }

  function formatWhen(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '—';
    try {
      return new Date(n).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      });
    } catch {
      return '—';
    }
  }

  async function refreshAutocoach() {
    if (!team?.id) {
      autocoachSummary = null;
      return;
    }
    autocoachLoading = true;
    try {
      const res = await fetchTeamAutocoach(team.id);
      autocoachSummary = {
        players: res.players || [],
        demos: res.demos || [],
        unanalyzedCount: Number(res.unanalyzedCount) || 0
      };
      if (res.team) team = res.team;
    } catch (err) {
      autocoachSummary = { players: [], demos: [], unanalyzedCount: 0 };
      setStatus(err.message || 'Could not load Autocoach.', true);
    } finally {
      autocoachLoading = false;
    }
  }

  /**
   * One player's mistakes, broken out.
   *
   * A running total reads as an accusation and offers nothing to do about it.
   * Two things fix that: which kind of mistake it is, and whether it is getting
   * better. Both come out of the payload already in hand; the categories are
   * counted server-side and the trend is the per-demo rate over time.
   */
  function playerFocusHtml(p, demos) {
    const cats = Object.entries(p.cats || {})
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1]);
    const worst = cats[0]?.[1] || 1;

    // Per demo, oldest first. Rate rather than count, so a long match does not
    // look worse than a short one.
    const points = (demos || [])
      .filter((d) => d.analyzed)
      .map((d) => {
        const seat = (d.players || []).find((x) => x.id === p.id);
        if (!seat || !seat.rounds) return null;
        return { at: d.uploadedAt || 0, rate: seat.total / seat.rounds, label: `${d.name1} vs ${d.name2}` };
      })
      .filter(Boolean)
      .sort((a, b) => a.at - b.at);

    let trend = '';
    if (points.length >= 4) {
      const half = Math.floor(points.length / 2);
      const mean = (list) => list.reduce((s, x) => s + x.rate, 0) / list.length;
      const before = mean(points.slice(0, half));
      const after = mean(points.slice(half));
      const delta = after - before;
      // Down is better here: fewer flagged moments per round.
      trend = `<span class="tm-ac-trend ${delta <= 0 ? 'good' : 'bad'}">${
        delta <= 0 ? '↓' : '↑'
      } ${Math.abs(delta).toFixed(2)} per round vs earlier</span>`;
    }

    const bars = cats.length
      ? cats
          .map(
            ([key, n]) => `<li class="tm-ac-cat">
              <span class="tm-ac-cat-label">${escapeHtml(
                COACH_CATEGORY_LABELS[key] || key
              )}</span>
              <span class="tm-ac-cat-track"><span style="width:${Math.round(
                (n / worst) * 100
              )}%"></span></span>
              <span class="tm-ac-cat-count">${n}</span>
            </li>`
          )
          .join('')
      : '<li class="tm-note">Nothing flagged yet.</li>';

    return `
      <section class="tm-card tm-ac-focus">
        <div class="tm-card-head">
          <h3 class="tm-card-title">${escapeHtml(p.name)}</h3>
          ${trend}
        </div>
        <ul class="tm-ac-cats">${bars}</ul>
        <div class="tm-ac-focus-actions">
          <button type="button" class="btn btn-sm" data-ac-playlist="${escapeHtml(p.id)}"
            ${p.total > 0 ? '' : 'disabled'}>Playlist of this week</button>
          <button type="button" class="btn btn-sm" data-ac-digest>Write weekly digest</button>
        </div>
      </section>`;
  }

  /** A week back from now, for the digest and the per-player playlist. */
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

  /** Demos analyzed in the last week, newest first. */
  function recentAnalyzedDemos() {
    const cutoff = Date.now() - WEEK_MS;
    return (autocoachSummary?.demos || [])
      .filter((d) => d.analyzed && (d.uploadedAt || 0) >= cutoff)
      .sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));
  }

  /**
   * One player's flagged rounds from the last week, as a playlist.
   *
   * This is the link the whole team side was missing: a tally is an argument,
   * a playlist is twelve minutes of watching the actual moments.
   */
  async function buildMistakePlaylist(playerId) {
    const player = (autocoachSummary?.players || []).find((p) => p.id === playerId);
    if (!player) return;
    let recent = recentAnalyzedDemos();
    // Nothing this week is common on a quiet roster; fall back to everything
    // analyzed rather than handing back an empty playlist with no explanation.
    let windowed = true;
    if (!recent.length) {
      recent = (autocoachSummary?.demos || []).filter((d) => d.analyzed);
      windowed = false;
    }
    const files = [];
    for (const d of recent) {
      const seat = (d.players || []).find((p) => p.id === playerId);
      for (const f of seat?.files || []) if (!files.includes(f)) files.push(f);
    }
    if (!files.length) {
      setStatus(`No flagged rounds for ${player.name} yet.`, true);
      return;
    }
    const name = `${player.name} mistakes${windowed ? ' this week' : ''}`;
    await run(
      () => savePlaylist({ name, rounds: files, scope: 'team' }),
      `Saved "${name}" with ${files.length} round${files.length === 1 ? '' : 's'}.`
    );
  }

  /**
   * The week, written into a team document.
   *
   * Top categories across the roster, who improved most, and one linked example
   * per category. Written as a document rather than shown here because the
   * point is that it survives the week it describes.
   */
  async function writeWeeklyDigest() {
    const recent = recentAnalyzedDemos();
    if (!recent.length) {
      setStatus('No demos analyzed in the last week.', true);
      return;
    }
    /** category -> count, and category -> one round to watch. */
    const cats = new Map();
    const example = new Map();
    /** playerId -> { name, total, rounds } over the window. */
    const perPlayer = new Map();
    for (const d of recent) {
      for (const seat of d.players || []) {
        const bag = perPlayer.get(seat.id) || { name: seat.name, total: 0, rounds: 0 };
        bag.total += seat.total || 0;
        bag.rounds += seat.rounds || 0;
        perPlayer.set(seat.id, bag);
        for (const [key, n] of Object.entries(seat.cats || {})) {
          cats.set(key, (cats.get(key) || 0) + n);
          if (!example.has(key) && seat.files?.length) {
            example.set(key, { file: seat.files[0], who: seat.name });
          }
        }
      }
    }
    const top = [...cats.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (!top.length) {
      setStatus('Nothing was flagged in the last week.', true);
      return;
    }

    // Biggest improver: lowest rate this week against their rate before it.
    const older = (autocoachSummary?.demos || []).filter(
      (d) => d.analyzed && !recent.includes(d)
    );
    const before = new Map();
    for (const d of older) {
      for (const seat of d.players || []) {
        const bag = before.get(seat.id) || { total: 0, rounds: 0 };
        bag.total += seat.total || 0;
        bag.rounds += seat.rounds || 0;
        before.set(seat.id, bag);
      }
    }
    let improver = null;
    for (const [id, now] of perPlayer) {
      const was = before.get(id);
      if (!was?.rounds || !now.rounds) continue;
      const delta = now.total / now.rounds - was.total / was.rounds;
      if (!improver || delta < improver.delta) improver = { name: now.name, delta };
    }

    const esc = escapeHtml;
    const lines = [
      `<h2>Autocoach week to ${esc(new Date().toLocaleDateString())}</h2>`,
      `<p>${recent.length} match${recent.length === 1 ? '' : 'es'} analyzed.</p>`,
      '<h3>Most common</h3>',
      '<ul>',
      ...top.map(([key, n]) => {
        const ex = example.get(key);
        const label = esc(COACH_CATEGORY_LABELS[key] || key);
        const link = ex
          ? ` <a href="${esc(viewerHref({ file: ex.file }))}">watch ${esc(ex.who)}</a>`
          : '';
        return `<li>${label}: ${n}${link}</li>`;
      }),
      '</ul>'
    ];
    if (improver && improver.delta < 0) {
      lines.push(
        `<h3>Biggest improver</h3><p>${esc(improver.name)}, ${Math.abs(
          improver.delta
        ).toFixed(2)} fewer flagged moments per round.</p>`
      );
    }
    await run(
      () =>
        saveTeamDocument(team.id, {
          title: `Autocoach week to ${new Date().toLocaleDateString()}`,
          html: lines.join('\n')
        }),
      'Digest written to Documents.'
    );
  }

  function autocoachHtml() {
    const players = autocoachSummary?.players || [];
    const demos = autocoachSummary?.demos || [];
    const n = Number(autocoachSummary?.unanalyzedCount) || 0;
    const selectedCount = autocoachSelectedDemos.size;
    const analyzedCount = demos.filter((d) => d.analyzed).length;
    const reviewDemo = demos.find((d) => d.id === autocoachReviewDemoId) || null;
    const reviewPlayers = reviewDemo?.players?.length
      ? reviewDemo.players
      : players;

    const playerRows = players.length
      ? players
          .map((p) => {
            const active = autocoachSelectedPlayer === p.id ? ' active' : '';
            const avg = Number(p.avg);
            const avgLabel = Number.isFinite(avg) ? avg.toFixed(2) : '0.00';
            return `<button type="button" class="tm-ac-player${active}" data-ac-player="${escapeHtml(
              p.id
            )}">
              <span class="tm-ac-player-name">${escapeHtml(p.name)}</span>
              <span class="tm-ac-player-stats">
                <span title="Mistakes">${p.total}</span>
                <span class="avg" title="Mistakes per round">${escapeHtml(avgLabel)}</span>
                <span class="ok" title="Acknowledged">${dsIcon('check', { size: 14 })}${p.ok}</span>
                <span class="deny" title="Disagreed">${dsIcon('close', { size: 14 })}${p.x}</span>
              </span>
            </button>`;
          })
          .join('')
      : '<p class="tm-side-empty">No players yet.</p>';

    const focus = autocoachSelectedPlayer
      ? players.find((p) => p.id === autocoachSelectedPlayer)
      : null;
    const focusPanel = focus ? playerFocusHtml(focus, demos) : '';

    const visibleDemos = autocoachSelectedPlayer
      ? demos.filter((d) => (d.players || []).some((p) => p.id === autocoachSelectedPlayer))
      : demos;

    const demoRows = visibleDemos.length
      ? visibleDemos
          .map((d) => {
            const title = `${d.name1} vs ${d.name2}`;
            const score = `${d.score1}-${d.score2}`;
            const badge = d.analyzed
              ? '<span class="tm-ac-badge done">Analyzed</span>'
              : '<span class="tm-ac-badge">Pending</span>';
            const checked = autocoachSelectedDemos.has(d.id) ? ' checked' : '';
            return `<div class="tm-ac-demo" data-ac-demo="${escapeHtml(d.id)}">
              <label class="tm-ac-demo-check">
                <input type="checkbox" data-ac-select="${escapeHtml(d.id)}"${checked} />
              </label>
              <div class="tm-ac-demo-main">
                <strong>${escapeHtml(title)}</strong>
                <span class="tm-ac-demo-meta">${escapeHtml(mapLabel(d.map))} · ${escapeHtml(
                  score
                )} · ${escapeHtml(formatWhen(d.uploadedAt))}</span>
                ${badge}
                ${
                  d.analyzed
                    ? `<span class="tm-ac-demo-meta">${d.mistakeCount} mistake${
                        d.mistakeCount === 1 ? '' : 's'
                      }</span>`
                    : ''
                }
              </div>
              <div class="tm-ac-demo-actions">
                ${
                  d.analyzed
                    ? `<button type="button" class="btn btn-sm" data-ac-review="${escapeHtml(
                        d.id
                      )}">Review</button>`
                    : ''
                }
              </div>
            </div>`;
          })
          .join('')
      : '<p class="tm-note">No demos with this team name yet.</p>';

    const reviewPicker = reviewDemo
      ? `<div class="tm-ac-review-pick">
          <p>Review as</p>
          <div class="tm-ac-review-players">
            ${
              reviewPlayers
                .map((p) => {
                  const nMistakes = Number(p.total) || 0;
                  const label = nMistakes > 0 ? `${p.name} (${nMistakes})` : p.name;
                  return `<button type="button" class="btn btn-sm${
                    autocoachSelectedPlayer === p.id ? ' primary' : ''
                  }" data-ac-review-as="${escapeHtml(p.id)}" data-ac-review-demo="${escapeHtml(
                    reviewDemo.id
                  )}">${escapeHtml(label)}</button>`;
                })
                .join('') ||
              '<span class="tm-note">No players on this team in that demo.</span>'
            }
          </div>
          <button type="button" class="btn btn-sm" data-ac-review-cancel>Cancel</button>
        </div>`
      : '';

    return `
      ${headerHtml('')}
      <div class="tm-ac-layout">
        <section class="tm-card tm-ac-players">
          <div class="tm-card-head">
            <h3 class="tm-card-title">${dsIcon('groups', { size: 18 })}<span>Players</span></h3>
          </div>
          <div class="tm-ac-player-list">${
            autocoachLoading ? spinnerHtml('Loading AutoCoach…') : playerRows
          }</div>
        </section>
        ${focusPanel}
        <section class="tm-card tm-ac-demos">
          <div class="tm-card-head tm-ac-demos-head">
            <h3 class="tm-card-title">${dsIcon('matches', { size: 18 })}<span>Games</span></h3>
            <div class="tm-ac-demo-toolbar">
              <button type="button" class="btn btn-sm primary" data-ac-analyze ${
                n <= 0 || autocoachBusy ? ' disabled' : ''
              }>Analyze ${n}</button>
              <button type="button" class="btn btn-sm" data-ac-reset-selected ${
                selectedCount <= 0 || autocoachBusy ? ' disabled' : ''
              }>Reset ${selectedCount}</button>
              <button type="button" class="btn btn-sm" data-ac-reset-all ${
                analyzedCount <= 0 || autocoachBusy ? ' disabled' : ''
              }>Reset all</button>
            </div>
          </div>
          ${
            autocoachBusy
              ? `<p class="tm-note tm-ac-busy">${escapeHtml(autocoachBusy)}</p>`
              : ''
          }
          ${reviewPicker}
          <div class="tm-ac-demo-list">${autocoachLoading ? spinnerHtml('Loading AutoCoach…') : demoRows}</div>
        </section>
      </div>`;
  }

  async function runAnalyzePending() {
    const pending = (autocoachSummary?.demos || []).filter((d) => !d.analyzed);
    if (!pending.length) return;
    for (let i = 0; i < pending.length; i++) {
      const d = pending[i];
      // One metered use per demo, same as enabling coach in the viewer.
      if (!(await useMeteredFeature(CAP.DEMOS_AUTO_COACH, { host: shellEl }))) {
        if (i === 0) return;
        break;
      }
      autocoachBusy = `Analyzing ${i + 1}/${pending.length}: ${d.name1} vs ${d.name2}`;
      render();
      try {
        const wrapped = await fetchDemo(d.id);
        const demo = wrapped?.demo || wrapped;
        const list = (demo?.rounds || []).map((r) => ({
          ...r,
          map: demo.map,
          tickRate: r.tickRate || demo.tickRate
        }));
        if (!list.length) {
          setStatus(`No rounds in ${d.name1} vs ${d.name2}.`, true);
          continue;
        }
        await analyzeDemoCoach({
          demoId: d.id,
          side: d.side === 2 ? 2 : 1,
          rounds: list,
          onProgress: (msg) => {
            if (msg) {
              autocoachBusy = `${i + 1}/${pending.length}: ${msg}`;
              const el = shellEl.querySelector('.tm-ac-busy');
              if (el) el.textContent = autocoachBusy;
            }
          }
        });
        await markTeamAutocoachDemo(team.id, d.id, d.side === 2 ? 2 : 1);
      } catch (err) {
        setStatus(err.message || `Failed on ${d.id}`, true);
      }
    }
    autocoachBusy = '';
    await refreshAutocoach();
    render();
    setStatus('Autocoach analysis finished.');
  }

  async function runResetAutocoach({ all = false } = {}) {
    if (!team?.id || autocoachBusy) return;
    const demoIds = all ? [] : [...autocoachSelectedDemos];
    if (!all && !demoIds.length) return;
    const label = all
      ? 'Reset Autocoach on all analyzed demos? Coach notes for this team will be cleared.'
      : `Reset Autocoach on ${demoIds.length} selected demo${
          demoIds.length === 1 ? '' : 's'
        }? Coach notes will be cleared.`;
    if (!window.confirm(label)) return;
    autocoachBusy = all ? 'Resetting all analyses…' : `Resetting ${demoIds.length} demos…`;
    render();
    try {
      const res = await resetTeamAutocoachDemos(team.id, { demoIds, all });
      autocoachSummary = {
        players: res.players || [],
        demos: res.demos || [],
        unanalyzedCount: Number(res.unanalyzedCount) || 0
      };
      if (res.team) team = res.team;
      autocoachSelectedDemos = new Set();
      autocoachReviewDemoId = '';
      setStatus(
        `Reset ${res.reset || 0} demo${res.reset === 1 ? '' : 's'} (${res.cleared || 0} rounds cleared).`
      );
    } catch (err) {
      setStatus(err.message || 'Could not reset Autocoach.', true);
    } finally {
      autocoachBusy = '';
      render();
    }
  }

  async function openAutocoachReview(demoId, playerId) {
    const row = (autocoachSummary?.demos || []).find((d) => d.id === demoId);
    if (!row || !playerId) return;
    setStatus('Loading review…');
    try {
      const wrapped = await fetchDemo(demoId);
      const demo = wrapped?.demo || wrapped;
      const rounds = (demo?.rounds || []).map((r) => ({
        ...r,
        map: demo.map,
        tickRate: r.tickRate || demo.tickRate
      }));
      if (!rounds.length) {
        setStatus('That replay has no rounds yet.', true);
        return;
      }
      if (!viewerModule) {
        viewerModule = await import('../replays/viewer/viewerApp.js');
      }
      const playerName =
        (row.players || []).find((p) => p.id === playerId)?.name ||
        (autocoachSummary?.players || []).find((p) => p.id === playerId)?.name ||
        playerId;
      // Full match: notes are generated for the whole team, but the viewer
      // only shows the selected player's mistakes.
      viewerModule.openViewer({
        rounds,
        mode: 'timeline',
        title: `Autocoach · ${playerName}`,
        escapeHtml,
        statsDemoId: demoId,
        coachTeamId: team.id,
        coachForceSide: row.side === 2 ? 2 : 1,
        coachAutoEnable: true,
        coachReviewPlayerId: playerId
      });
      setStatus('');
    } catch (err) {
      setStatus(err.message || 'Could not open review.', true);
    }
  }

  // ---- Stratbook Editor ---------------------------------------------------

  /** Player assigned to a map position, if any. */
  function assigneeFor(side, mapCode, position) {
    const bag = team?.positions || {};
    for (const m of team?.members || []) {
      if (bag[m.id]?.[side]?.[mapCode] === position) return m.username || '';
    }
    return '';
  }

  function roleColumnTitle(side, mapCode, position) {
    const who = assigneeFor(side, mapCode, position);
    return who ? `${position} (${who})` : position;
  }

  /**
   * The team's own order, as the stratbook is stored: new strategies last,
   * rows moved by dragging in the editor. For the copy-out, which sorts.
   */
  function compareStrats(a, b) {
    const list = team?.stratbook || [];
    return list.indexOf(a) - list.indexOf(b);
  }

  /** What the view filter shows, for its button. */
  function stratFilterLabel() {
    const parts = [stratbookFilter.economy, stratbookFilter.category].filter(Boolean);
    return parts.length ? `Viewing ${parts.join(', ')}` : 'Viewing all strategies';
  }

  function stratFilterActive() {
    return Boolean(stratbookFilter.economy || stratbookFilter.category);
  }

  /** Kept by the view filter: the economy and the category both match what is picked. */
  function stratInFilter(s) {
    if (stratbookFilter.economy && s.economy !== stratbookFilter.economy) return false;
    if (stratbookFilter.category && s.category !== stratbookFilter.category) return false;
    return true;
  }

  function saveStratFilter() {
    try {
      localStorage.setItem(SB_FILTER_KEY, JSON.stringify(stratbookFilter));
    } catch {
      /* ignore */
    }
  }

  /**
   * A dropdown in the library's style (the Database's <details> menus): the
   * pick on a pill, the choices as rows under it. `rowAttrs(v)` gives each
   * row's data attributes and `on(v)` says which rows are picked. Read only,
   * it is the pill alone.
   */
  function sbDropdownHtml({ key, label, title, options, rowAttrs, on, readOnly = false }) {
    if (readOnly) return `<span class="site-select st-round-select sb-dd-static">${escapeHtml(label)}</span>`;
    const rows = options
      .map(
        ([v, text]) =>
          `<button type="button" class="st-buy-opt${on(v) ? ' active' : ''}" ${rowAttrs(v)} aria-pressed="${on(v)}">${escapeHtml(
            text
          )}</button>`
      )
      .join('');
    return `<details class="st-round-multi sb-dd" data-sb-dd="${escapeHtml(key)}"${openSbDropdown === key ? ' open' : ''}>
      <summary class="site-select st-round-select" aria-label="${escapeHtml(title)}"><span class="mb-label">${escapeHtml(
        label
      )}</span></summary>
      <div class="st-round-menu sb-dd-menu" role="listbox" aria-label="${escapeHtml(title)}">${rows}</div>
    </details>`;
  }

  /** The view filter beside Copy map: one economy, one category, or both. */
  function stratFilterHtml() {
    const set = stratFilterActive();
    return `
      <div class="sb-filter${stratbookFilterOpen ? ' is-open' : ''}" data-sb-filter>
        <button type="button" class="sb-filter-btn${set ? ' is-set' : ''}" data-sb-filter-toggle aria-expanded="${stratbookFilterOpen}">${dsIcon(
          'filter',
          { size: 16 }
        )}<span>${escapeHtml(stratFilterLabel())}</span>${dsIcon('chevron-down', { size: 16 })}</button>
        <div class="sb-filter-panel ds-pop">
          <div class="sb-pop-row">
            <span class="sb-pop-title">Economy</span>
            ${sbDropdownHtml({
              key: 'filter-economy',
              label: stratbookFilter.economy || 'Any',
              title: 'Economy',
              options: [['', 'Any'], ...STRAT_ECONOMY.map((v) => [v, v])],
              rowAttrs: (v) => `data-sb-filter-econ="${escapeHtml(v)}"`,
              on: (v) => v === stratbookFilter.economy
            })}
          </div>
          <div class="sb-pop-row">
            <span class="sb-pop-title">Category</span>
            ${sbDropdownHtml({
              key: 'filter-category',
              label: stratbookFilter.category || 'Any',
              title: 'Category',
              options: [['', 'Any'], ...STRAT_CATEGORY_ALL.map((v) => [v, v])],
              rowAttrs: (v) => `data-sb-filter-cat="${escapeHtml(v)}"`,
              on: (v) => v === stratbookFilter.category
            })}
          </div>
          <button type="button" class="sb-pop-btn" data-sb-filter-clear${set ? '' : ' disabled'}>Show all</button>
        </div>
      </div>`;
  }

  /**
   * A strategy's settings, behind the gear on its row: economy, category,
   * the players it is shown to, and its links. Portaled to the body when open
   * (placeSbFloatingMenus), so the table's scroll cannot clip it.
   */
  function stratRowMenuHtml(s, side, canEdit) {
    const id = escapeHtml(s.id);
    const categories = side === 'CT' ? STRAT_CATEGORY_CT : STRAT_CATEGORY_T;
    const links = stratLinks(s);
    const linkRows = links
      .map(
        (l, li) => `<div class="sb-link-row">
          <button type="button" class="sb-link-open" data-sb-link-open="${li}" data-sb-id="${id}" title="${escapeHtml(
            l.url
          )}">${dsIcon('open-new', { size: 14 })}<span>${escapeHtml(l.label || linkHostLabel(l.url))}</span></button>
          ${
            canEdit
              ? `<button type="button" class="sb-link-del" data-sb-link-del="${li}" data-sb-id="${id}" title="Remove link" aria-label="Remove link">${dsIcon(
                  'close',
                  { size: 14 }
                )}</button>`
              : ''
          }
        </div>`
      )
      .join('');
    const visibleTo = new Set(Array.isArray(s.visibleTo) ? s.visibleTo : []);
    const members = team.members || [];
    const playersLabel = s.visibleAll
      ? 'All'
      : members
          .filter((m) => visibleTo.has(m.id))
          .map((m) => m.username)
          .join(', ') || 'None';
    return `
      <div class="sb-row-menu ds-pop" data-sb-row-menu="${id}">
        <div class="sb-pop-row">
          <span class="sb-pop-title">Economy</span>
          ${sbDropdownHtml({
            key: 'economy',
            label: s.economy || STRAT_ECONOMY[0],
            title: 'Economy',
            options: STRAT_ECONOMY.map((v) => [v, v]),
            rowAttrs: (v) => `data-sb-set="economy" data-sb-value="${escapeHtml(v)}" data-sb-id="${id}"`,
            on: (v) => v === s.economy,
            readOnly: !canEdit
          })}
        </div>
        <div class="sb-pop-row">
          <span class="sb-pop-title">Category</span>
          ${sbDropdownHtml({
            key: 'category',
            label: s.category || categories[0],
            title: 'Category',
            options: categories.map((v) => [v, v]),
            rowAttrs: (v) => `data-sb-set="category" data-sb-value="${escapeHtml(v)}" data-sb-id="${id}"`,
            on: (v) => v === s.category,
            readOnly: !canEdit
          })}
        </div>
        <div class="sb-pop-row">
          <span class="sb-pop-title">Players</span>
          ${sbDropdownHtml({
            key: 'players',
            label: playersLabel,
            title: 'Players',
            options: [['', 'All'], ...members.map((m) => [m.id, m.username])],
            rowAttrs: (v) => (v ? `data-sb-vis-player="${escapeHtml(v)}" data-sb-id="${id}"` : `data-sb-vis-all data-sb-id="${id}"`),
            on: (v) => (v ? !s.visibleAll && visibleTo.has(v) : Boolean(s.visibleAll)),
            readOnly: !canEdit
          })}
        </div>
        <div class="sb-pop-block">
          <div class="sb-pop-title">Links</div>
          ${linkRows || (canEdit ? '' : '<div class="sb-pop-empty">None</div>')}
          ${
            canEdit
              ? `<button type="button" class="sb-pop-btn" data-sb-link-add="${id}">${dsIcon('add', { size: 16 })}<span>Add link</span></button>`
              : ''
          }
        </div>
      </div>`;
  }

  /**
   * One map side's strategies as rows of fields: name, description, one note
   * per role and the row's settings and delete buttons. Economy, category,
   * links and players are in the settings popover, and the view filter picks
   * which rows show.
   */
  function stratRows(mapCode, side) {
    const canEdit = Boolean(team?.isAdmin);
    const roles = positionsFor(side, mapCode);
    const colCount = 3 + roles.length;
    const all = (team.stratbook || []).filter((s) => s.map === mapCode && s.side === side);
    const rows = all.filter(stratInFilter);
    // Counted over the whole side, so the view filter never changes a number.
    const numbers = stratNumbers(all, mapCode, side);

    if (!all.length) {
      // An editor gets the way in on the same line; the add row below is only
      // there once the table has strategies.
      const create = canEdit
        ? ` <button type="button" class="sb-create-link" data-sb-add="${escapeHtml(mapCode)}|${side}">Create one</button>`
        : '';
      return `<tr class="sb-empty sb-${side.toLowerCase()}"><td colspan="${colCount}">No strategies yet.${create}</td></tr>`;
    }
    if (!rows.length) {
      return `<tr class="sb-empty sb-${side.toLowerCase()}"><td colspan="${colCount}">None in this view. <button type="button" class="sb-create-link" data-sb-filter-clear>Show all</button></td></tr>`;
    }

    return rows
      .map((s) => {
        const id = escapeHtml(s.id);
        const notes = Array.isArray(s.roleNotes) ? s.roleNotes : [];
        const open = openRowMenu === s.id;

        const roleCells = roles
          .map((_, i) => {
            const note = notes[i] || '';
            if (!canEdit) {
              const html = noteWithUtilityLinks(note).replace(/\n/g, '<br />');
              return `<td class="sb-cell-role"><div class="sb-role-text">${html || '<span class="sb-note-empty">-</span>'}</div></td>`;
            }
            return `<td class="sb-cell-role"><div class="sb-role-wrap" data-sb-role-drag data-sb-id="${id}" data-sb-idx="${i}"><textarea class="sb-input sb-role-note" data-sb-field="roleNotes" data-sb-idx="${i}" data-sb-id="${id}" rows="1" maxlength="1600" placeholder="Role" draggable="false">${escapeHtml(
              note
            )}</textarea></div></td>`;
          })
          .join('');

        return `
        <tr class="sb-row sb-${side.toLowerCase()}" data-sb-row="${id}">
          <td class="sb-cell-name"><div class="sb-name-line"><span class="sb-num">${escapeHtml(
            numbers.get(s.id) || ''
          )}</span>${
            canEdit
              ? `<input class="sb-input" type="text" data-sb-field="name" data-sb-id="${id}" value="${escapeHtml(
                  s.name || ''
                )}" maxlength="120" placeholder="Name" />`
              : `<div class="sb-text">${escapeHtml(s.name || '')}</div>`
          }</div></td>
          <td class="sb-cell-desc">${
            canEdit
              ? `<input class="sb-input" type="text" data-sb-field="description" data-sb-id="${id}" value="${escapeHtml(
                  s.description || ''
                )}" maxlength="500" placeholder="Description" />`
              : `<div class="sb-text">${noteWithUtilityLinks(s.description || '')}</div>`
          }</td>
          ${roleCells}
          <td class="sb-cell-actions">
            <div class="sb-actions">
              <button type="button" class="sb-icon-btn${open ? ' is-open' : ''}" data-sb-row-settings="${id}" title="Strategy settings" aria-label="Strategy settings" aria-expanded="${open}">${dsIcon(
                'settings',
                { size: 16 }
              )}</button>
              ${
                canEdit
                  ? `<button type="button" class="sb-icon-btn sb-del-btn" data-sb-del="${id}" title="Delete strategy" aria-label="Delete strategy">${dsIcon(
                      'delete',
                      { size: 16 }
                    )}</button>`
                  : ''
              }
            </div>
            ${open ? stratRowMenuHtml(s, side, canEdit) : ''}
          </td>
        </tr>`;
      })
      .join('');
  }

  function stratSection(mapCode, side) {
    const canEdit = Boolean(team?.isAdmin);
    const roles = positionsFor(side, mapCode);
    const colCount = 3 + roles.length;
    // Only the roles are named: each name centred over its column of notes.
    const roleHeads = roles
      .map(
        (pos) =>
          `<th class="sb-role-h"><span class="sb-role-h-text">${escapeHtml(
            roleColumnTitle(side, mapCode, pos)
          )}</span></th>`
      )
      .join('');
    const hasRows = (team?.stratbook || []).some((s) => s.map === mapCode && s.side === side);
    const addRow = canEdit && hasRows
      ? `<tr class="sb-add-row sb-${side.toLowerCase()}"><td colspan="${colCount}"><button type="button" class="sb-add" data-sb-add="${escapeHtml(
          mapCode
        )}|${side}" title="Add ${side} strategy">${dsIcon('add', { size: 16 })}<span>New strategy</span></button></td></tr>`
      : '';
    // Name, description and the buttons are sized to what they hold; the role
    // columns share the rest equally. See `.sb-col-*` in replays.css.
    const cols = [
      '<col class="sb-col-name" />',
      '<col class="sb-col-desc" />',
      ...roles.map(() => '<col class="sb-col-role" />'),
      '<col class="sb-col-actions" />'
    ].join('');
    return `
      <div class="sb-section sb-${side.toLowerCase()}">
        <div class="sb-table-scroll">
          <table class="sb-table${canEdit ? ' is-editable' : ''}" style="--sb-cols: ${colCount}">
            <colgroup>${cols}</colgroup>
            <thead>
              <tr class="sb-head">
                <th class="sb-side-th" colspan="2"><div class="sb-side-head"><img src="/icons/icon_${side.toLowerCase()}.png" alt="" width="16" height="16" draggable="false" /><span>${side} side</span></div></th>
                ${roleHeads}
                <th aria-label="Settings"></th>
              </tr>
            </thead>
            <tbody>
              ${stratRows(mapCode, side)}
              ${addRow}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  /**
   * Commit a zoom step from the slider.
   *
   * Wired to both `input` (live while dragging) and `change` (the release, and
   * keyboard steps). Writes `--sb-zoom` onto every zoom root on the page —
   * Stratbook's `.sb-maps` and My Strategies' `.ms-maps` — rather than
   * re-rendering, so dragging the slider does not rebuild the tables.
   */
  function applyStratZoom(rangeEl) {
    const next = SB_ZOOM_STEPS[Number(rangeEl.value)] ?? 100;
    stratbookZoom = next;
    try {
      localStorage.setItem(SB_ZOOM_KEY, String(next));
    } catch {
      /* ignore */
    }
    shellEl.querySelectorAll('[data-sb-zoom-root]').forEach((root) => {
      root.style.setProperty('--sb-zoom', String(next / 100));
    });
    const label = shellEl.querySelector('[data-sb-zoom-label]');
    if (label) label.textContent = `${next}%`;
  }

  /** Vertical cell padding that lands a single-line row on `h`. */
  function stratRowPad(h) {
    return Math.max(0, Math.round((h - SB_ROW_LINE) / 2));
  }

  function applyStratRowHeight(rangeEl) {
    const next = SB_ROW_STEPS[Number(rangeEl.value)] ?? SB_ROW_DEFAULT;
    stratbookRowHeight = next;
    try {
      localStorage.setItem(SB_ROW_KEY, String(next));
    } catch {
      /* ignore */
    }
    shellEl.querySelectorAll('[data-sb-zoom-root]').forEach((root) => {
      root.style.setProperty('--ms-row-pad', `${stratRowPad(next)}px`);
    });
    const label = shellEl.querySelector('[data-sb-row-label]');
    if (label) label.textContent = `${next}px`;
  }

  function stratbookRowIndex() {
    const i = SB_ROW_STEPS.indexOf(stratbookRowHeight);
    return i >= 0 ? i : SB_ROW_STEPS.indexOf(SB_ROW_DEFAULT);
  }

  function stratbookZoomIndex() {
    const i = SB_ZOOM_STEPS.indexOf(stratbookZoom);
    return i >= 0 ? i : SB_ZOOM_STEPS.indexOf(100);
  }

  function stratbookActiveMap() {
    return POSITION_MAPS.some((m) => m.code === stratbookMap) ? stratbookMap : POSITION_MAPS[0]?.code || '';
  }

  /** Map tabs for the top bar, right of the page title. */
  function stratbookTabsHtml() {
    const active = stratbookActiveMap();
    const counts = new Map();
    for (const st of team?.stratbook || []) counts.set(st.map, (counts.get(st.map) || 0) + 1);
    const tabs = POSITION_MAPS.map((m) => {
      const logo = mapIcon(m.code);
      const n = counts.get(m.code) || 0;
      return `<button type="button" class="sb-map-tab${m.code === active ? ' active' : ''}" data-sb-tab="${escapeHtml(
        m.code
      )}" aria-pressed="${m.code === active ? 'true' : 'false'}">${
        logo ? `<img class="tm-map-logo" src="${escapeHtml(logo)}" alt="" width="20" height="20" loading="lazy" draggable="false" />` : ''
      }<span>${escapeHtml(m.name)}</span>${n ? `<span class="sb-map-tab-count">${n}</span>` : ''}</button>`;
    }).join('');
    return `<nav class="sb-map-tabs" aria-label="Map">${tabs}</nav>`;
  }

  /**
   * #page-head-actions is shared by every page (see performanceView): write
   * only while the Stratbook is the page on screen.
   */
  function mountStratbookTabs() {
    const slot = document.getElementById('page-head-actions');
    if (!slot || page !== 'team-stratbook' || !shellEl.closest('.view.active')) return;
    slot.innerHTML = stratbookTabsHtml();
  }

  function stratbookHtml() {
    const active = stratbookActiveMap();
    const maps = POSITION_MAPS.filter((m) => m.code === active)
      .map(
        (m) => `
      <section class="tm-card sb-map" data-sb-map="${escapeHtml(m.code)}">
        ${stratSection(m.code, 'T')}
        ${stratSection(m.code, 'CT')}
      </section>`
      )
      .join('');

    const colorVars = stratColorVarsStyle();
    return `
      ${headerHtml(
        '',
        `${stratFilterHtml()}<button type="button" class="btn btn-sm sb-copy" data-sb-copy="${escapeHtml(active)}" title="Copy this map's strategies as spreadsheet rows">Copy map</button><button type="button" class="btn btn-sm" data-sb-copy="all" title="Copy every strategy as spreadsheet rows">Copy all</button>${stratSettingsPanelHtml({ showZoom: true, showView: true })}`
      )}
      ${
        team?.isAdmin
          ? ''
          : '<p class="tm-note">Only team admins can edit the stratbook.</p>'
      }
      <div class="sb-maps is-${stratbookView}" data-sb-color-root data-sb-zoom-root style="--sb-zoom: ${
        stratbookZoom / 100
      };${colorVars}">${maps}</div>`;
  }

  function applyTeam(next) {
    if (!next) return;
    team = next;
    teams = teams.map((x) => (x.id === team.id ? team : x));
  }

  /** A Stratbook field's height on one line (`.sb-input`, `.sb-role-note`). */
  const SB_FIELD_H = 32;

  function expandStratRow(row) {
    if (!row) return;
    const tas = [...row.querySelectorAll('textarea.sb-role-note')];
    tas.forEach((ta) => {
      ta.style.height = 'auto';
    });
    let maxH = SB_FIELD_H;
    for (const ta of tas) maxH = Math.max(maxH, ta.scrollHeight);
    tas.forEach((ta) => {
      ta.style.height = `${maxH}px`;
    });
  }

  function collapseStratRow(row) {
    if (!row || stratbookView === 'full') return;
    row.querySelectorAll('textarea.sb-role-note').forEach((ta) => {
      if (ta === document.activeElement) return;
      ta.style.height = `${SB_FIELD_H}px`;
    });
  }

  function applyStratbookViewHeights() {
    const rows = shellEl.querySelectorAll('tr.sb-row');
    if (stratbookView === 'full') {
      rows.forEach(expandStratRow);
    } else {
      rows.forEach((row) => {
        if (row.matches(':hover') || row.contains(document.activeElement)) expandStratRow(row);
        else collapseStratRow(row);
      });
    }
  }

  /** Portaled to body so `.sb-section` zoom / table overflow cannot clip them. */
  function clearSbFloatingMenus() {
    document.querySelectorAll('body > .sb-row-menu').forEach((el) => {
      el.remove();
    });
  }

  /**
   * Pin an open Stratbook dropdown's rows under its pill. The pills sit at the
   * right of their popover, so the rows hang from the pill's right edge, and
   * they go above it when there is no room below. Always inside the window.
   */
  function placeSbDropdown(d) {
    const panel = d?.querySelector('.sb-dd-menu');
    const summary = d?.querySelector('summary');
    if (!panel || !summary) return;
    const r = summary.getBoundingClientRect();
    panel.style.minWidth = `${Math.round(Math.max(r.width, 160))}px`;
    const w = panel.offsetWidth;
    const h = panel.offsetHeight;
    let top = r.bottom + 4;
    if (top + h > window.innerHeight - 8 && r.top - h - 4 >= 8) top = r.top - h - 4;
    const left = Math.max(8, Math.min(r.right - w, window.innerWidth - 8 - w));
    panel.style.top = `${Math.round(top)}px`;
    panel.style.left = `${Math.round(left)}px`;
  }

  /** Close the row settings popover without drawing the page again (focus stays where it went). */
  function closeSbRowMenu() {
    openRowMenu = '';
    openSbDropdown = '';
    clearSbFloatingMenus();
    shellEl.querySelectorAll('[data-sb-row-settings].is-open').forEach((b) => {
      b.classList.remove('is-open');
      b.setAttribute('aria-expanded', 'false');
    });
  }

  function placeSbFloatingMenus() {
    clearSbFloatingMenus();
    const place = (menuAttr, toggleAttr, id) => {
      if (!id) return;
      const menu = shellEl.querySelector(`[${menuAttr}="${CSS.escape(id)}"]`);
      const btn = shellEl.querySelector(`[${toggleAttr}="${CSS.escape(id)}"]`);
      if (!menu || !btn) return;
      document.body.appendChild(menu);
      menu.style.visibility = 'hidden';
      const r = btn.getBoundingClientRect();
      const mw = menu.offsetWidth || 160;
      const mh = menu.offsetHeight || 0;
      let top = r.bottom + 6;
      // Under the button, its right edge on the button's: the gear is the row's last control.
      let left = r.right - mw;
      if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 4);
      if (left + mw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - mw - 8);
      if (left < 8) left = 8;
      menu.style.top = `${top}px`;
      menu.style.left = `${left}px`;
      menu.style.visibility = '';
    };
    place('data-sb-row-menu', 'data-sb-row-settings', openRowMenu);
    const dd = document.querySelector('body > .sb-row-menu details.sb-dd[open]');
    if (dd) placeSbDropdown(dd);
  }

  document.addEventListener('click', (e) => {
    const tab = e.target.closest?.('#page-head-actions [data-sb-tab]');
    if (!tab || page !== 'team-stratbook') return;
    stratbookMap = tab.dataset.sbTab || '';
    try {
      localStorage.setItem(SB_MAP_KEY, stratbookMap);
    } catch {
      /* ignore */
    }
    renderStratbook();
  });

  function renderStratbook() {
    const top = shellEl.scrollTop;
    const left = shellEl.scrollLeft;
    clearSbFloatingMenus();
    shellEl.innerHTML = stratbookHtml();
    mountStratbookTabs();
    applyStratbookViewHeights();
    shellEl.scrollTop = top;
    shellEl.scrollLeft = left;
    placeSbFloatingMenus();
    void ensureUtilityIndex();
  }

  /** Patch one strategy without a full re-render (keeps focus). */
  /**
   * Stratbook writes go one at a time. The server rewrites the whole team on
   * every write, so two at once can lose one: a name saved as the field loses
   * focus, then the row dragged straight after, for one.
   */
  let stratWrites = Promise.resolve();
  function queueStratWrite(fn) {
    const next = stratWrites.then(fn, fn);
    stratWrites = next.catch(() => {});
    return next;
  }

  async function patchStrategy(id, patch) {
    if (!(team.stratbook || []).some((s) => s.id === id)) return null;
    return queueStratWrite(async () => {
      // Read when its turn comes, so a save queued behind another keeps that one's change.
      const existing = (team.stratbook || []).find((s) => s.id === id);
      if (!existing) return null;
      const res = await run(() => saveTeamStrategy(team.id, { ...existing, ...patch, id }), '');
      if (res?.team) applyTeam(res.team);
      return res;
    });
  }

  function roleNotesCopy(s, minLen) {
    const notes = [...(s.roleNotes || [])].map((n) => String(n ?? ''));
    const need = Math.max(minLen, notes.length, 5);
    while (notes.length < need) notes.push('');
    return notes;
  }

  function roleNoteEl(id, idx) {
    return shellEl.querySelector(
      `textarea.sb-role-note[data-sb-id="${CSS.escape(id)}"][data-sb-idx="${idx}"]`
    );
  }

  function readRoleNote(id, idx, fallbackStrat) {
    const ta = roleNoteEl(id, idx);
    if (ta) return ta.value;
    return roleNotesCopy(fallbackStrat, idx + 1)[idx] || '';
  }

  function writeRoleNote(id, idx, value) {
    const ta = roleNoteEl(id, idx);
    if (!ta) return;
    ta.value = value;
    const row = ta.closest('tr.sb-row');
    if (row) expandStratRow(row);
  }

  function roleNoteFromWrap(wrap) {
    if (!wrap) return null;
    const id = wrap.dataset.sbId || '';
    const idx = Number(wrap.dataset.sbIdx);
    if (!id || Number.isNaN(idx)) return null;
    return { id, idx, wrap };
  }

  function roleDropWrapAt(x, y, sourceWrap) {
    const prev = sourceWrap.style.pointerEvents;
    sourceWrap.style.pointerEvents = 'none';
    const hit = document.elementFromPoint(x, y);
    sourceWrap.style.pointerEvents = prev;
    const drop =
      hit?.closest?.('[data-sb-role-drag]') ||
      hit?.closest?.('.sb-cell-role')?.querySelector('[data-sb-role-drag]');
    if (!drop || drop === sourceWrap) return null;
    if (drop.closest('table') !== sourceWrap.closest('table')) return null;
    return drop;
  }

  function setRoleDropTarget(drop) {
    shellEl.querySelectorAll('[data-sb-role-drag].is-drop-target').forEach((el) => {
      if (el !== drop) el.classList.remove('is-drop-target');
    });
    drop?.classList.add('is-drop-target');
  }

  async function applyRoleNoteDrag(from, to, duplicate) {
    if (!from || !to || !team?.isAdmin) return;
    if (from.id === to.id && from.idx === to.idx) return;
    const srcStrat = (team.stratbook || []).find((s) => s.id === from.id);
    const dstStrat = (team.stratbook || []).find((s) => s.id === to.id);
    if (!srcStrat || !dstStrat) return;
    const srcVal = readRoleNote(from.id, from.idx, srcStrat);
    const dstVal = readRoleNote(to.id, to.idx, dstStrat);
    const minLen = Math.max(from.idx, to.idx) + 1;

    if (from.id === to.id) {
      const notes = roleNotesCopy(srcStrat, minLen);
      notes[to.idx] = srcVal;
      if (!duplicate) notes[from.idx] = dstVal;
      writeRoleNote(to.id, to.idx, notes[to.idx]);
      if (!duplicate) writeRoleNote(from.id, from.idx, notes[from.idx]);
      await patchStrategy(from.id, { roleNotes: notes });
      return;
    }

    const srcNotes = roleNotesCopy(srcStrat, minLen);
    const dstNotes = roleNotesCopy(dstStrat, minLen);
    dstNotes[to.idx] = srcVal;
    writeRoleNote(to.id, to.idx, srcVal);
    if (!duplicate) {
      srcNotes[from.idx] = dstVal;
      writeRoleNote(from.id, from.idx, dstVal);
      await patchStrategy(from.id, { roleNotes: srcNotes });
    }
    await patchStrategy(to.id, { roleNotes: dstNotes });
  }

  // ---- My Strategies ------------------------------------------------------

  function ensureStrategiesPlayer() {
    const members = team?.members || [];
    if (!members.length) {
      strategiesPlayerId = '';
      return;
    }
    if (strategiesPlayerId && members.some((m) => m.id === strategiesPlayerId)) return;
    const me = members.find((m) => !m.dummy && m.id === myId());
    strategiesPlayerId = me?.id || members[0].id;
  }

  function stratVisibleToPlayer(s, playerId) {
    if (s.visibleAll) return true;
    return (s.visibleTo || []).includes(playerId);
  }

  /** Index of this player's assigned position on a map/side, or -1. */
  function playerRoleIndex(playerId, side, mapCode) {
    const position = team?.positions?.[playerId]?.[side]?.[mapCode] || '';
    if (!position) return -1;
    return positionsFor(side, mapCode).indexOf(position);
  }

  function playerRoleNote(s, playerId) {
    const idx = playerRoleIndex(playerId, s.side, s.map);
    if (idx < 0) return '';
    const notes = Array.isArray(s.roleNotes) ? s.roleNotes : [];
    return String(notes[idx] || '');
  }

  function econClass(value) {
    return `ms-econ ms-econ-${stratToneSlug(value)}`;
  }

  function catClass(value) {
    return `ms-cat ms-cat-${stratToneSlug(value)}`;
  }

  function stratColorVarsStyle() {
    return Object.entries(stratbookColors)
      .map(([k, v]) => `--sb-${k}:${v}`)
      .join(';');
  }

  function saveStratbookColors() {
    try {
      localStorage.setItem(SB_COLORS_KEY, JSON.stringify(stratbookColors));
    } catch {
      /* ignore */
    }
  }

  function applyStratColorVars() {
    shellEl.querySelectorAll('[data-sb-color-root]').forEach((el) => {
      for (const [k, v] of Object.entries(stratbookColors)) {
        el.style.setProperty(`--sb-${k}`, v);
      }
    });
  }

  function colorRowHtml(kind, label) {
    const key = kind === 'econ' ? econToneKey(label) : catToneKey(label);
    const value = stratbookColors[key] || SB_COLOR_DEFAULTS[key] || '#888888';
    return `<label class="sb-color-row">
      <span class="sb-color-name">${escapeHtml(label)}</span>
      <input type="color" class="sb-color-input" data-sb-color="${escapeHtml(key)}" value="${escapeHtml(
        value
      )}" />
    </label>`;
  }

  /**
   * The gear panel shared by Stratbook and My Strategies.
   *
   * Zoom is on both — the tables are the same wall of rows either way, and the
   * setting is one number under one key, so a zoom picked on one page is the
   * zoom the other opens at. Compact/Full is Stratbook-only: it drives
   * `.sb-maps.is-full`, and My Strategies has no such layout to switch.
   */
  function stratSettingsPanelHtml({ showZoom = false, showView = false, showRow = false } = {}) {
    const rowBlock = showRow
      ? `<div class="sb-settings-block">
          <div class="sb-settings-title">Row height</div>
          <div class="sb-zoom">
            <input class="sb-zoom-range" type="range" min="0" max="${
              SB_ROW_STEPS.length - 1
            }" step="1" value="${stratbookRowIndex()}" data-sb-row />
            <span class="sb-zoom-value" data-sb-row-label>${stratbookRowHeight}px</span>
          </div>
        </div>`
      : '';
    const zoomBlock = showZoom
      ? `<div class="sb-settings-block">
          <div class="sb-settings-title">Zoom</div>
          <div class="sb-zoom">
            <input class="sb-zoom-range" type="range" min="0" max="${
              SB_ZOOM_STEPS.length - 1
            }" step="1" value="${stratbookZoomIndex()}" data-sb-zoom />
            <span class="sb-zoom-value" data-sb-zoom-label>${stratbookZoom}%</span>
          </div>
        </div>`
      : '';
    const viewBlock = showView
      ? `<div class="sb-settings-block">
          <div class="sb-settings-title">View</div>
          <select class="site-select sb-view-select" data-sb-view>
            <option value="compact"${stratbookView === 'compact' ? ' selected' : ''}>Compact view</option>
            <option value="full"${stratbookView === 'full' ? ' selected' : ''}>Full view</option>
          </select>
        </div>`
      : '';
    return `
      <div class="sb-settings${stratbookSettingsOpen ? ' is-open' : ''}" data-sb-settings>
        <button type="button" class="sb-settings-btn" data-sb-settings-toggle title="Stratbook settings" aria-label="Stratbook settings">
          ${dsIcon('settings', { size: 18 })}
        </button>
        <div class="sb-settings-panel" data-sb-settings-panel>
          ${rowBlock}
          ${zoomBlock}
          ${viewBlock}
          <div class="sb-settings-block">
            <div class="sb-settings-head">
              <div class="sb-settings-title">Economy colors</div>
              <button type="button" class="btn btn-sm" data-sb-colors-reset>Reset</button>
            </div>
            <div class="sb-color-list">${SB_ECON_COLOR_LABELS.map((l) => colorRowHtml('econ', l)).join('')}</div>
          </div>
          <div class="sb-settings-block">
            <div class="sb-settings-title">Category colors</div>
            <div class="sb-color-list">${SB_CAT_COLOR_LABELS.map((l) => colorRowHtml('cat', l)).join('')}</div>
          </div>
        </div>
      </div>`;
  }

  function myStratRows(mapCode, side, playerId) {
    const rows = (team.stratbook || [])
      .filter(
        (s) => s.map === mapCode && s.side === side && stratVisibleToPlayer(s, playerId)
      );

    return rows
      .map((s) => {
        const note = playerRoleNote(s, playerId);
        const name = (s.name || 'Untitled').toUpperCase();
        const href = strat2dHref(s.link2d);
        const nameHtml = href
          ? `<a class="ms-name-link" href="${escapeHtml(href)}"${
              href.startsWith('/') ? '' : ' target="_blank" rel="noopener noreferrer"'
            } title="Open 2D">${escapeHtml(name)}</a>`
          : escapeHtml(name);
        const noteHtml = noteWithUtilityLinks(note).replace(/\n/g, '<br />');
        return `
        <tr class="ms-row ms-${side.toLowerCase()}">
          <td class="ms-cell-name">${nameHtml}</td>
          <td class="ms-cell-econ ${econClass(s.economy)}">${escapeHtml(s.economy || '')}</td>
          <td class="ms-cell-cat ${catClass(s.category)}">${escapeHtml(s.category || '')}</td>
          <td class="ms-cell-note">${noteHtml || '<span class="ms-note-empty">—</span>'}</td>
        </tr>`;
      })
      .join('');
  }

  function myStratMapHtml(map, playerId) {
    const tBody = myStratRows(map.code, 'T', playerId);
    const ctBody = myStratRows(map.code, 'CT', playerId);
    if (!tBody && !ctBody) return '';
    return `
      <section class="tm-card ms-map">
        <h3 class="ms-map-title">${escapeHtml(map.name.toUpperCase())}</h3>
        <div class="ms-table-scroll">
          <table class="ms-table">
            <tbody>
              ${tBody}
              ${ctBody}
            </tbody>
          </table>
        </div>
      </section>`;
  }

  function myStrategiesHtml() {
    ensureStrategiesPlayer();
    const members = team.members || [];
    const playerChips = members
      .map((m) => {
        const active = m.id === strategiesPlayerId ? ' active' : '';
        const label = m.dummy ? m.username : `@${m.username}`;
        return `<button type="button" class="rp-chip${active}" data-ms-player="${escapeHtml(
          m.id
        )}">${escapeHtml(label)}</button>`;
      })
      .join('');

    const selected = members.find((m) => m.id === strategiesPlayerId);
    const mapsHtml = POSITION_MAPS.map((m) => myStratMapHtml(m, strategiesPlayerId)).join('');

    return `
      ${headerHtml(
        '',
        `<button type="button" class="btn btn-sm" data-ms-copy title="Copy this player's strategies as spreadsheet rows">Copy all</button>${stratSettingsPanelHtml({ showZoom: true, showRow: true })}`
      )}
      <div class="ms-maps" data-sb-color-root data-sb-zoom-root style="--sb-zoom: ${
        stratbookZoom / 100
      };--ms-row-pad: ${stratRowPad(stratbookRowHeight)}px;${stratColorVarsStyle()}">
      <section class="tm-card">
        <div class="tm-card-head">
          <h3 class="tm-card-title">Player</h3>
        </div>
        <div class="rp-chips ms-player-chips">${playerChips || '<span class="tm-note">No members.</span>'}</div>
      </section>
      ${
        selected
          ? mapsHtml ||
            `<section class="tm-card"><p class="tm-note">No strategies visible for ${escapeHtml(
              selected.dummy ? selected.username : `@${selected.username}`
            )} yet.</p></section>`
          : ''
      }
      </div>`;
  }

  // ---- render -------------------------------------------------------------

  function syncTeamChrome() {
    const sideLabel = document.getElementById('side-team-label');
    if (sideLabel) sideLabel.textContent = team?.name || 'Team';
  }

  function destroyCommsMount() {
    commsMount?.destroy();
    commsMount = null;
    commsMountKey = '';
  }

  function render() {
    syncTeamChrome();
    if (page !== 'team-docs' || shareView || !team) clearDocsHeadActions();
    const onBoard = page === 'team-drawing-board' || page === 'team-utility-archive';
    const onOverview = page === 'team-overview';
    if (!onBoard) destroyBoardMount();
    if (!onOverview) destroyOverviewStats();
    if (page !== 'team-comms') destroyCommsMount();
    if (page !== 'team-docs' && editor) {
      void editor.flush();
      editor.destroy();
      editor = null;
      mountedDocId = '';
    }
    if (!loaded) {
      if (editor && !shareView) {
        void editor.flush();
        editor.destroy();
        editor = null;
        mountedDocId = '';
      }
      shellEl.innerHTML = spinnerHtml('Loading team…');
      return;
    }
    // Guest (or member) viewing a /d/<code> link: keep the read-only surface.
    if (shareView) {
      if (sharedDoc && editor && editor.el?.isConnected) return;
      if (sharedDoc) {
        mountSharedEditor(sharedDoc);
        return;
      }
      return;
    }
    if (!signedIn()) {
      destroyBoardMount();
      destroyOverviewStats();
      if (editor) {
        editor.destroy();
        editor = null;
        mountedDocId = '';
      }
      shellEl.innerHTML = signedOutHtml(titleFor(page));
      return;
    }
    if (!team) {
      destroyBoardMount();
      destroyOverviewStats();
      if (editor) {
        editor.destroy();
        editor = null;
        mountedDocId = '';
      }
      shellEl.innerHTML = noTeamHtml();
      return;
    }
    if (page === 'team-docs') {
      // Re-homing the live editor avoids a blank flash (and caret loss) when
      // auth token refresh or another chrome update calls render() mid-edit.
      const live =
        editor && mountedDocId === openDocId && editor.el?.isConnected ? editor.el : null;
      let savedRange = null;
      const hadFocus = Boolean(live && live.contains(document.activeElement));
      if (live) {
        const sel = window.getSelection?.();
        if (sel?.rangeCount && live.contains(sel.anchorNode)) {
          try {
            savedRange = sel.getRangeAt(0).cloneRange();
          } catch {
            savedRange = null;
          }
        }
        live.remove();
      } else {
        editor?.destroy();
        editor = null;
        mountedDocId = '';
      }
      shellEl.innerHTML = documentsHtml();
      mountDocsHeadActions();
      if (live) {
        const host = shellEl.querySelector('#tm-doc-editor');
        if (host) {
          host.appendChild(live);
          refreshDocsChrome();
          if (hadFocus) {
            const surface = live.querySelector('#doc-surface');
            surface?.focus();
            if (savedRange) {
              const sel = window.getSelection?.();
              try {
                sel?.removeAllRanges();
                sel?.addRange(savedRange);
              } catch {
                /* range may be stale after a rare DOM rewrite */
              }
            }
          }
          return;
        }
        editor?.destroy();
        editor = null;
        mountedDocId = '';
      }
      void mountEditor();
      return;
    }
    if (page === 'team-roles') {
      shellEl.innerHTML = rolesHtml();
      return;
    }
    if (page === 'team-stratbook') {
      renderStratbook();
      return;
    }
    clearSbFloatingMenus();
    if (page === 'team-strategies') {
      shellEl.innerHTML = myStrategiesHtml();
      void ensureUtilityIndex();
      return;
    }
    if (page === 'team-drawing-board') {
      if (!boardMount || boardMountKey !== `drawing:${team.id}`) shellEl.innerHTML = '';
      mountBoardPage('drawing');
      return;
    }
    if (page === 'team-utility-archive') {
      // Archive edits should refresh stratbook `<!####>` lookups next visit.
      if (!boardMount || boardMountKey !== `utility:${team.id}`) {
        utilityIndexTeamId = '';
        shellEl.innerHTML = '';
      }
      mountBoardPage('utility');
      return;
    }
    if (page === 'team-autocoach') {
      shellEl.innerHTML = autocoachHtml();
      if (!autocoachSummary && !autocoachLoading) {
        void refreshAutocoach().then(() => {
          if (page === 'team-autocoach') render();
        });
      }
      return;
    }
    if (page === 'team-comms') {
      // The mount owns its own fetching and state; re-renders from chrome
      // updates must not restart it mid-load.
      const key = `comms:${team.id}`;
      if (commsMount && commsMountKey === key && shellEl.querySelector('#tm-comms-host')) {
        return;
      }
      destroyCommsMount();
      shellEl.innerHTML = `${headerHtml('')}<div id="tm-comms-host"></div>`;
      commsMount = mountTeamComms({
        host: shellEl.querySelector('#tm-comms-host'),
        team,
        getTeamDemos: async () => {
          await ensureDemos();
          return demosForTeam();
        }
      });
      commsMountKey = key;
      return;
    }
    shellEl.innerHTML = overviewHtml();
    mountOverviewExtras();
  }

  function titleFor(name) {
    return (
      {
        'team-overview': 'Team',
        'team-docs': 'Documents',
        'team-roles': 'Roles & Positions',
        'team-stratbook': 'Stratbook Editor',
        'team-strategies': 'My Strategies',
        'team-drawing-board': 'Drawing Board',
        'team-utility-archive': 'Utility Archive',
        'team-autocoach': 'Matches',
        'team-comms': 'Communication'
      }[name] || 'Team'
    );
  }

  // ---- events -------------------------------------------------------------

  document.getElementById('page-head-actions')?.addEventListener('click', (e) => {
    if (page !== 'team-docs' || shareView) return;
    if (e.target.closest('[data-new-doc]')) void createDocument();
  });
  document.getElementById('page-head-actions')?.addEventListener('input', (e) => {
    const search = e.target.closest?.('[data-doc-search]');
    if (!search || page !== 'team-docs') return;
    docsQuery = search.value;
    paintDocsList();
  });

  // Keep focus from scrolling the shell when opening stratbook popovers.
  shellEl.addEventListener('mousedown', (e) => {
    if (page !== 'team-stratbook') return;
    if (e.target.closest?.('[data-sb-row-settings]')) {
      e.preventDefault();
    }
  });

  shellEl.addEventListener(
    'scroll',
    () => {
      if (page !== 'team-stratbook') return;
      if (openRowMenu) placeSbFloatingMenus();
    },
    { passive: true }
  );

  window.addEventListener('resize', () => {
    if (page !== 'team-stratbook') return;
    if (openRowMenu) placeSbFloatingMenus();
  });

  shellEl.addEventListener('click', async (e) => {
    const t = e.target;

    if (t.closest('[data-ac-analyze]')) {
      void runAnalyzePending();
      return;
    }
    if (t.closest('[data-ac-reset-selected]')) {
      void runResetAutocoach({ all: false });
      return;
    }
    if (t.closest('[data-ac-reset-all]')) {
      void runResetAutocoach({ all: true });
      return;
    }
    const acSelect = t.closest('[data-ac-select]');
    if (acSelect) {
      const id = acSelect.dataset.acSelect || '';
      if (!id) return;
      // Checkbox state is already toggled when this click handler runs.
      if (acSelect.checked) autocoachSelectedDemos.add(id);
      else autocoachSelectedDemos.delete(id);
      const btn = shellEl.querySelector('[data-ac-reset-selected]');
      if (btn) {
        const count = autocoachSelectedDemos.size;
        btn.textContent = `Reset selected (${count})`;
        btn.disabled = count <= 0 || Boolean(autocoachBusy);
      }
      return;
    }
    const acPlayer = t.closest('[data-ac-player]');
    if (acPlayer) {
      const id = acPlayer.dataset.acPlayer || '';
      autocoachSelectedPlayer = autocoachSelectedPlayer === id ? '' : id;
      render();
      return;
    }
    const acReview = t.closest('[data-ac-review]');
    if (acReview) {
      autocoachReviewDemoId = acReview.dataset.acReview || '';
      render();
      return;
    }
    if (t.closest('[data-ac-review-cancel]')) {
      autocoachReviewDemoId = '';
      render();
      return;
    }
    const acReviewAs = t.closest('[data-ac-review-as]');
    if (acReviewAs) {
      const demoId = acReviewAs.dataset.acReviewDemo || '';
      const playerId = acReviewAs.dataset.acReviewAs || '';
      autocoachReviewDemoId = '';
      render();
      void openAutocoachReview(demoId, playerId);
      return;
    }

    const acPlaylist = t.closest('[data-ac-playlist]');
    if (acPlaylist) {
      await buildMistakePlaylist(acPlaylist.dataset.acPlaylist || '');
      return;
    }
    if (t.closest('[data-ac-digest]')) {
      await writeWeeklyDigest();
      return;
    }

    const uaCopy = t.closest('[data-ua-copy]');
    if (uaCopy) {
      if (uaCopy.tagName === 'BUTTON') e.preventDefault();
      void copyUtilityById(uaCopy.dataset.uaCopy || '');
      return;
    }

    const mapRow = t.closest('[data-tm-map]');
    if (mapRow) {
      selectOverviewMap(mapRow.dataset.tmMap || '');
      return;
    }

    if (t.closest('[data-create]')) {
      if (!ents.can(CAP.TEAM_CREATE_LIMIT)) {
        setStatus(planGateMessage('Creating a team', CAP.TEAM_CREATE_LIMIT), true);
        return;
      }
      const name = shellEl.querySelector('#tm-new-name')?.value || '';
      const list = await run(() => createTeam(name), 'Team created.');
      if (list) {
        teams = list;
        team = teams[0] || null;
        render();
      }
      return;
    }
    if (t.closest('[data-join]')) {
      if (!ents.can(CAP.TEAM_JOIN)) {
        setStatus(planGateMessage('Joining a team', CAP.TEAM_JOIN), true);
        return;
      }
      const raw = shellEl.querySelector('#tm-join-code')?.value || '';
      const code = raw.trim().split('/').filter(Boolean).pop() || '';
      const res = await run(() => joinTeam(code), 'You joined the team.');
      if (res) {
        teams = res.teams || [];
        team = teams.find((x) => x.id === res.team?.id) || teams[0] || null;
        await load();
      }
      return;
    }
    if (t.closest('[data-roll]')) {
      const btn = t.closest('[data-roll]');
      if (btn?.disabled) return;
      const res = await run(() => rollTeamInvite(team.id), 'New invite link created.');
      if (res?.team) {
        team = res.team;
        teams = (res.teams || teams).map((x) => (x.id === team.id ? team : x));
        render();
      }
      return;
    }
    if (t.closest('[data-copy]')) {
      const field = shellEl.querySelector('#tm-invite-url');
      if (field) {
        field.select();
        try {
          await navigator.clipboard.writeText(field.value);
        } catch {
          setStatus('Copy the link from the field.', true);
        }
      }
      return;
    }
    const sbCopy = t.closest('[data-sb-copy], [data-ms-copy]');
    if (sbCopy) {
      // Rows a spreadsheet pastes back as the stratbook: one per strategy, a cell per column.
      const code = sbCopy.dataset.sbCopy;
      const maps = code && code !== 'all' ? POSITION_MAPS.filter((m) => m.code === code) : POSITION_MAPS;
      const text = sbCopy.hasAttribute('data-ms-copy')
        ? playerStratsTsv({
            strategies: team?.stratbook || [],
            maps: POSITION_MAPS,
            noteOf: (s) => playerRoleNote(s, strategiesPlayerId),
            visible: (s) => stratVisibleToPlayer(s, strategiesPlayerId),
            compare: compareStrats
          })
        : stratbookTsv({
            strategies: team?.stratbook || [],
            maps,
            columns: (side, mapCode) => positionsFor(side, mapCode),
            columnTitle: roleColumnTitle,
            compare: compareStrats
          });
      if (!text) {
        setStatus('No strategies to copy.', true);
        return;
      }
      const codes = new Set(maps.map((m) => m.code));
      const count = (team?.stratbook || []).filter((s) =>
        sbCopy.hasAttribute('data-ms-copy') ? stratVisibleToPlayer(s, strategiesPlayerId) : codes.has(s.map)
      ).length;
      try {
        await navigator.clipboard.writeText(text);
        setStatus(`Copied ${count} strateg${count === 1 ? 'y' : 'ies'}. Paste into a spreadsheet.`);
      } catch {
        setStatus('Could not copy to clipboard.', true);
      }
      return;
    }
    if (t.closest('[data-copy-doc-link]')) {
      const open = (team?.documents || []).find((d) => d.id === openDocId);
      const url = documentShareUrl(open?.shareId);
      if (!url) return;
      try {
        await navigator.clipboard.writeText(url);
        setStatus('Document link copied.');
      } catch {
        setStatus(url, true);
      }
      return;
    }
    if (t.closest('[data-leave]')) {
      if (!window.confirm(`Leave ${team.name}?`)) return;
      const res = await run(() => leaveTeam(team.id), 'You left the team.');
      if (res) {
        teams = res.teams || [];
        team = teams[0] || null;
        render();
      }
      return;
    }

    if (t.closest('[data-add-dummy]')) {
      const name = window.prompt('Placeholder name');
      if (name == null) return;
      const res = await run(() => createTeamDummy(team.id, name), 'Placeholder added.');
      if (res?.team) {
        team = res.team;
        teams = res.teams || teams;
        render();
      }
      return;
    }

    const kick = t.closest('[data-kick]');
    const ban = t.closest('[data-ban]');
    const unban = t.closest('[data-unban]');
    const transfer = t.closest('[data-transfer]');
    if (kick || ban || unban || transfer) {
      const id = (kick || ban || unban || transfer).dataset[
        kick ? 'kick' : ban ? 'ban' : unban ? 'unban' : 'transfer'
      ];
      const target = (team.members || []).find((m) => m.id === id);
      const action = kick ? 'kick' : ban ? 'ban' : unban ? 'unban' : 'transfer';
      if (action === 'ban' && !window.confirm('Ban that member? They cannot rejoin.')) return;
      if (action === 'transfer' && !window.confirm('Hand the team over to that member?')) return;
      if (
        action === 'kick' &&
        target?.dummy &&
        !window.confirm(`Remove placeholder ${target.username}?`)
      ) {
        return;
      }
      const res = await run(() => teamMemberAction(team.id, id, action), 'Done.');
      if (res?.team) {
        team = res.team;
        teams = res.teams || teams;
        render();
      }
      return;
    }

    // Roles page only — stats Side chips also use data-side and must not remount Overview.
    const side = page === 'team-roles' ? t.closest('[data-side]') : null;
    if (side) {
      rolesSide = side.dataset.side === 'CT' ? 'CT' : 'T';
      render();
      return;
    }

    const msPlayer = t.closest('[data-ms-player]');
    if (msPlayer) {
      strategiesPlayerId = msPlayer.dataset.msPlayer || '';
      render();
      return;
    }

    const settingsToggle = t.closest('[data-sb-settings-toggle]');
    if (settingsToggle) {
      stratbookSettingsOpen = !stratbookSettingsOpen;
      shellEl.querySelector('[data-sb-settings]')?.classList.toggle('is-open', stratbookSettingsOpen);
      return;
    }

    if (t.closest('[data-sb-colors-reset]')) {
      stratbookColors = { ...SB_COLOR_DEFAULTS };
      saveStratbookColors();
      applyStratColorVars();
      shellEl.querySelectorAll('[data-sb-color]').forEach((input) => {
        const key = input.dataset.sbColor;
        if (key && SB_COLOR_DEFAULTS[key]) input.value = SB_COLOR_DEFAULTS[key];
      });
      return;
    }

    if (stratbookSettingsOpen && !t.closest('[data-sb-settings]')) {
      stratbookSettingsOpen = false;
      shellEl.querySelector('[data-sb-settings]')?.classList.remove('is-open');
    }

    // ---- stratbook view filter ---------------------------------------------
    if (t.closest('[data-sb-filter-toggle]')) {
      stratbookFilterOpen = !stratbookFilterOpen;
      const wrap = shellEl.querySelector('[data-sb-filter]');
      wrap?.classList.toggle('is-open', stratbookFilterOpen);
      wrap?.querySelector('[data-sb-filter-toggle]')?.setAttribute('aria-expanded', String(stratbookFilterOpen));
      return;
    }
    const filterEcon = t.closest('[data-sb-filter-econ]');
    const filterCat = t.closest('[data-sb-filter-cat]');
    if (filterEcon || filterCat || t.closest('[data-sb-filter-clear]')) {
      // One of each at most: the picked one again clears it.
      if (filterEcon) {
        stratbookFilter = { ...stratbookFilter, economy: filterEcon.dataset.sbFilterEcon || '' };
      } else if (filterCat) {
        stratbookFilter = { ...stratbookFilter, category: filterCat.dataset.sbFilterCat || '' };
      } else {
        stratbookFilter = { economy: '', category: '' };
      }
      saveStratFilter();
      closeSbRowMenu();
      openSbDropdown = '';
      render();
      return;
    }
    if (stratbookFilterOpen && !t.closest('[data-sb-filter]')) {
      stratbookFilterOpen = false;
      shellEl.querySelector('[data-sb-filter]')?.classList.remove('is-open');
    }

    // ---- documents --------------------------------------------------------
    if (t.closest('[data-new-doc]')) {
      void createDocument();
      return;
    }
    const delDoc = t.closest('[data-del-doc]');
    if (delDoc) {
      e.stopPropagation();
      const id = delDoc.dataset.delDoc;
      if (!window.confirm('Delete that document?')) return;
      const res = await run(() => deleteTeamDocument(team.id, id), 'Document deleted.');
      if (res) {
        team = res.team || team;
        teams = teams.map((x) => (x.id === team.id ? team : x));
        if (openDocId === id) openDocId = '';
        render();
      }
      return;
    }
    const openDoc = t.closest('[data-open-doc]');
    if (openDoc) {
      await editor?.flush();
      openDocId = openDoc.dataset.openDoc;
      render();
      return;
    }

    // ---- stratbook --------------------------------------------------------
    const addStrat = t.closest('[data-sb-add]');
    if (addStrat) {
      const [mapCode, side] = (addStrat.dataset.sbAdd || '').split('|');
      if (!mapCode || !side) return;
      const cats = side === 'CT' ? STRAT_CATEGORY_CT : STRAT_CATEGORY_T;
      // Made inside the view the filter shows, so it does not vanish on creation.
      const res = await run(
        () =>
          saveTeamStrategy(team.id, {
            map: mapCode,
            side,
            economy: stratbookFilter.economy || STRAT_ECONOMY[0],
            category: cats.includes(stratbookFilter.category) ? stratbookFilter.category : cats[0],
            name: '',
            description: '',
            visibleAll: false,
            visibleTo: [],
            roleNotes: ['', '', '', '', '']
          }),
        'Strategy added.'
      );
      if (res?.team) {
        applyTeam(res.team);
        render();
      }
      return;
    }

    const delStrat = t.closest('[data-sb-del]');
    if (delStrat) {
      const id = delStrat.dataset.sbDel;
      if (!window.confirm('Delete this strategy?')) return;
      const res = await run(() => deleteTeamStrategy(team.id, id), 'Strategy deleted.');
      if (res?.team) {
        applyTeam(res.team);
        if (openRowMenu === id) openRowMenu = '';
        render();
      }
      return;
    }

    const rowSettings = t.closest('[data-sb-row-settings]');
    if (rowSettings) {
      const id = rowSettings.dataset.sbRowSettings;
      if (openRowMenu === id) {
        closeSbRowMenu();
        return;
      }
      openRowMenu = id;
      openSbDropdown = '';
      render();
      return;
    }
  });

  // The row settings popover lives on document.body (escapes zoom/overflow clip).
  document.addEventListener('click', async (e) => {
    if (page !== 'team-stratbook' || !team) return;
    const t = e.target;
    if (!(t instanceof Element)) return;
    const find = (id) => (team.stratbook || []).find((s) => s.id === id);

    const linkOpen = t.closest('[data-sb-link-open]');
    if (linkOpen) {
      const link = stratLinks(find(linkOpen.dataset.sbId))[Number(linkOpen.dataset.sbLinkOpen)];
      if (link) window.open(link.url, '_blank', 'noopener');
      closeSbRowMenu();
      return;
    }

    const linkDel = t.closest('[data-sb-link-del]');
    if (linkDel) {
      if (!team.isAdmin) return;
      const id = linkDel.dataset.sbId;
      const existing = find(id);
      if (!existing) return;
      const list = stratLinks(existing).slice();
      list.splice(Number(linkDel.dataset.sbLinkDel), 1);
      await patchStrategy(id, { links: list });
      render();
      return;
    }

    const linkAdd = t.closest('[data-sb-link-add]');
    if (linkAdd) {
      if (!team.isAdmin) return;
      const id = linkAdd.dataset.sbLinkAdd;
      const existing = find(id);
      if (!existing) return;
      await addStratLink(id, stratLinks(existing));
      return;
    }

    // Economy and category: the table is sorted by them, so it is drawn again.
    const setField = t.closest('[data-sb-set]');
    if (setField) {
      if (!team.isAdmin) return;
      const id = setField.dataset.sbId;
      const field = setField.dataset.sbSet;
      const value = setField.dataset.sbValue || '';
      const existing = find(id);
      openSbDropdown = '';
      if (!existing || (field !== 'economy' && field !== 'category') || existing[field] === value) {
        setField.closest('details')?.removeAttribute('open');
        return;
      }
      await patchStrategy(id, { [field]: value });
      render();
      return;
    }

    const visAll = t.closest('[data-sb-vis-all]');
    if (visAll) {
      if (!team.isAdmin) return;
      const id = visAll.dataset.sbId;
      const existing = find(id);
      if (!existing) return;
      // Several picks: the menu stays open through the redraw.
      openSbDropdown = 'players';
      await patchStrategy(id, { visibleAll: !existing.visibleAll });
      render();
      return;
    }

    const visPlayer = t.closest('[data-sb-vis-player]');
    if (visPlayer) {
      if (!team.isAdmin) return;
      const id = visPlayer.dataset.sbId;
      const playerId = visPlayer.dataset.sbVisPlayer;
      const existing = find(id);
      if (!existing) return;
      openSbDropdown = 'players';
      // Picked while All is on: that player alone instead of everyone.
      if (existing.visibleAll) {
        await patchStrategy(id, { visibleAll: false, visibleTo: [playerId] });
        render();
        return;
      }
      const set = new Set(existing.visibleTo || []);
      if (set.has(playerId)) set.delete(playerId);
      else set.add(playerId);
      await patchStrategy(id, { visibleTo: [...set] });
      render();
      return;
    }

    if (openRowMenu && !t.closest('[data-sb-row-menu], [data-sb-row-settings]')) closeSbRowMenu();
  });

  // The Stratbook's dropdowns (sbDropdownHtml): one open at a time, its rows
  // pinned under its pill, closed by a press anywhere else.
  document.addEventListener(
    'toggle',
    (e) => {
      const d = e.target;
      if (!(d instanceof HTMLDetailsElement) || !d.classList.contains('sb-dd')) return;
      if (d.open) {
        openSbDropdown = d.dataset.sbDd || '';
        for (const other of document.querySelectorAll('details.sb-dd[open]')) {
          if (other !== d) other.removeAttribute('open');
        }
        placeSbDropdown(d);
      } else if (openSbDropdown === d.dataset.sbDd && d.isConnected) {
        openSbDropdown = '';
      }
    },
    true
  );
  document.addEventListener('pointerdown', (e) => {
    for (const d of document.querySelectorAll('details.sb-dd[open]')) {
      if (!d.contains(e.target)) {
        d.removeAttribute('open');
        if (openSbDropdown === d.dataset.sbDd) openSbDropdown = '';
      }
    }
  });

  shellEl.addEventListener('change', async (e) => {
    const t = e.target;

    const zoom = t.closest?.('[data-sb-zoom]');
    if (zoom) {
      applyStratZoom(zoom);
      return;
    }

    // Both listeners, like zoom: a range fires `input` while it is dragged and
    // `change` when it is released or moved by keyboard.
    const rowH = t.closest?.('input[data-sb-row]');
    if (rowH) {
      applyStratRowHeight(rowH);
      return;
    }

    const viewSel = t.closest?.('[data-sb-view]');
    if (viewSel) {
      const next = viewSel.value === 'full' ? 'full' : 'compact';
      stratbookView = next;
      try {
        localStorage.setItem(SB_VIEW_KEY, next);
      } catch {
        /* ignore */
      }
      const maps = shellEl.querySelector('.sb-maps');
      if (maps) {
        maps.classList.toggle('is-full', next === 'full');
        maps.classList.toggle('is-compact', next === 'compact');
      }
      applyStratbookViewHeights();
      return;
    }

    const picker = t.closest('[data-team-picker]');
    if (picker) {
      team = teams.find((x) => x.id === picker.value) || team;
      openDocId = '';
      openRowMenu = '';
      strategiesPlayerId = '';
      utilityIndex = [];
      utilityIndexTeamId = '';
      autocoachSummary = null;
      autocoachSelectedPlayer = '';
      autocoachReviewDemoId = '';
      render();
      return;
    }

    // Scoped to the select itself: a document widget mounts a
    // <div data-kind="util-map"> whose own controls would otherwise walk up
    // into this handler and be read as a member id.
    const kind = t.closest('select[data-kind]');
    if (kind) {
      const res = await run(
        () => teamMemberAction(team.id, kind.dataset.kind, 'role', { kind: kind.value }),
        'Saved.'
      );
      if (res?.team) {
        team = res.team;
        render();
      }
      return;
    }

    const role = t.closest('select[data-role]');
    if (role) {
      const res = await run(
        () => teamMemberAction(team.id, role.dataset.role, 'role', { role: role.value }),
        'Saved.'
      );
      if (res?.team) {
        team = res.team;
        render();
      }
      return;
    }

    const pos = t.closest('select[data-pos]');
    if (pos) {
      const [memberId, map] = pos.dataset.pos.split('|');
      const res = await run(
        () => setTeamPosition(team.id, memberId, rolesSide, map, pos.value),
        'Position saved.'
      );
      if (res?.team) {
        team = res.team;
        teams = teams.map((x) => (x.id === team.id ? team : x));
      }
      return;
    }

  });

  shellEl.addEventListener('focusout', async (e) => {
    const leaving = e.target.closest?.('textarea.sb-role-note');
    if (leaving) {
      const row = leaving.closest('.sb-row');
      queueMicrotask(() => {
        if (!row || row.matches(':hover') || row.contains(document.activeElement)) return;
        collapseStratRow(row);
      });
    }

    const t = e.target;
    const sbField = t.closest?.('[data-sb-field]');
    if (!sbField || !team) return;
    const field = sbField.dataset.sbField;
    const id = sbField.dataset.sbId;
    if (!id || !field) return;
    if (field === 'name' || field === 'description') {
      const existing = (team.stratbook || []).find((s) => s.id === id);
      if (!existing || existing[field] === sbField.value) return;
      await patchStrategy(id, { [field]: sbField.value });
      return;
    }
    if (field === 'roleNotes') {
      const idx = Number(sbField.dataset.sbIdx);
      const existing = (team.stratbook || []).find((s) => s.id === id);
      if (!existing || Number.isNaN(idx)) return;
      const notes = [...(existing.roleNotes || ['', '', '', '', ''])];
      while (notes.length < 5) notes.push('');
      if (notes[idx] === sbField.value) return;
      notes[idx] = sbField.value;
      await patchStrategy(id, { roleNotes: notes });
    }
  });

  shellEl.addEventListener('focusin', (e) => {
    const row = e.target.closest?.('tr.sb-row');
    if (row) expandStratRow(row);
  });

  // Role notes: Ctrl/Cmd+Enter inserts a newline; plain Enter does not.
  shellEl.addEventListener('keydown', (e) => {
    const ta = e.target.closest?.('textarea.sb-role-note');
    if (!ta) return;
    if (e.key !== 'Enter') return;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? start;
      const v = ta.value;
      ta.value = `${v.slice(0, start)}\n${v.slice(end)}`;
      ta.selectionStart = ta.selectionEnd = start + 1;
      const row = ta.closest('tr.sb-row');
      if (row) expandStratRow(row);
      return;
    }
    e.preventDefault();
  });

  shellEl.addEventListener('input', (e) => {
    const color = e.target.closest?.('[data-sb-color]');
    if (color) {
      const key = color.dataset.sbColor;
      if (key && key in SB_COLOR_DEFAULTS) {
        stratbookColors[key] = color.value;
        saveStratbookColors();
        applyStratColorVars();
      }
      return;
    }
    const zoom = e.target.closest?.('[data-sb-zoom]');
    if (zoom) {
      applyStratZoom(zoom);
      return;
    }
    const rowH = e.target.closest?.('input[data-sb-row]');
    if (rowH) {
      applyStratRowHeight(rowH);
      return;
    }
    const ta = e.target.closest?.('textarea.sb-role-note');
    if (ta) {
      const row = ta.closest('tr.sb-row');
      if (row) expandStratRow(row);
    }
  });

  shellEl.addEventListener('mouseover', (e) => {
    if (stratbookView === 'full' || rowDrag?.active) return;
    const row = e.target.closest?.('tr.sb-row');
    if (!row || !shellEl.contains(row)) return;
    const from = e.relatedTarget;
    if (from instanceof Node && row.contains(from)) return;
    expandStratRow(row);
  });

  shellEl.addEventListener('mouseout', (e) => {
    if (stratbookView === 'full' || rowDrag?.active) return;
    const row = e.target.closest?.('tr.sb-row');
    if (!row || !shellEl.contains(row)) return;
    const to = e.relatedTarget;
    if (to instanceof Node && row.contains(to)) return;
    if (row.contains(document.activeElement)) return;
    collapseStratRow(row);
  });

  // Drag a real member onto a placeholder to merge seats / positions.
  // Role-note tiles: drag the box to swap, Shift+drop to copy.
  const ROLE_DRAG_PX = 6;
  let roleDragFrom = null;
  let roleDragCopy = false;
  let roleDragActive = false;
  let roleDragStart = null;

  function onRolePointerMove(e) {
    if (!roleDragStart || !roleDragFrom) return;
    if (!roleDragActive) {
      const dx = e.clientX - roleDragStart.x;
      const dy = e.clientY - roleDragStart.y;
      if (dx * dx + dy * dy < ROLE_DRAG_PX * ROLE_DRAG_PX) return;
      roleDragActive = true;
      roleDragFrom.wrap.classList.add('is-dragging');
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      window.getSelection()?.removeAllRanges?.();
    }
    e.preventDefault();
    roleDragCopy = Boolean(e.shiftKey);
    setRoleDropTarget(roleDropWrapAt(e.clientX, e.clientY, roleDragFrom.wrap));
  }

  function onRolePointerUp(e) {
    window.removeEventListener('pointermove', onRolePointerMove);
    window.removeEventListener('pointerup', onRolePointerUp);
    window.removeEventListener('pointercancel', onRolePointerCancel);
    if (!roleDragStart || !roleDragFrom) return;
    const from = roleDragFrom;
    const active = roleDragActive;
    const duplicate = Boolean(e.shiftKey || roleDragCopy);
    const drop = active ? roleDropWrapAt(e.clientX, e.clientY, from.wrap) : null;
    const to = drop ? roleNoteFromWrap(drop) : null;
    from.wrap.classList.remove('is-dragging');
    shellEl.querySelectorAll('[data-sb-role-drag].is-drop-target').forEach((el) => {
      el.classList.remove('is-drop-target');
    });
    roleDragFrom = null;
    roleDragCopy = false;
    roleDragActive = false;
    roleDragStart = null;
    if (!active || !to) return;
    void applyRoleNoteDrag(from, to, duplicate);
  }

  function onRolePointerCancel() {
    window.removeEventListener('pointermove', onRolePointerMove);
    window.removeEventListener('pointerup', onRolePointerUp);
    window.removeEventListener('pointercancel', onRolePointerCancel);
    roleDragFrom?.wrap?.classList.remove('is-dragging');
    shellEl.querySelectorAll('[data-sb-role-drag].is-drop-target').forEach((el) => {
      el.classList.remove('is-drop-target');
    });
    roleDragFrom = null;
    roleDragCopy = false;
    roleDragActive = false;
    roleDragStart = null;
  }

  shellEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !team?.isAdmin) return;
    const wrap = e.target.closest?.('[data-sb-role-drag]');
    if (!wrap) return;
    const from = roleNoteFromWrap(wrap);
    if (!from) return;
    roleDragStart = { x: e.clientX, y: e.clientY };
    roleDragFrom = from;
    roleDragActive = false;
    roleDragCopy = false;
    window.addEventListener('pointermove', onRolePointerMove, { passive: false });
    window.addEventListener('pointerup', onRolePointerUp);
    window.addEventListener('pointercancel', onRolePointerCancel);
  });

  // Strategy rows: drag a row by its number, name, description or the band
  // around them to move it up or down its side. Notes keep their own drag
  // (above), and a sideways drag inside the name or description still
  // selects text. The row moves through the table under the pointer; the
  // drop is stored as "before the next row" (or after the one above it, for
  // the last), so a filtered view places it among the rows it shows.
  const ROW_DRAG_PX = 6;
  /** @type {{ row: HTMLTableRowElement, id: string, x: number, y: number, next: Element | null, fromField: boolean, active: boolean } | null} */
  let rowDrag = null;

  function stopRowDrag() {
    window.removeEventListener('pointermove', onRowDragMove);
    window.removeEventListener('pointerup', onRowDragEnd);
    window.removeEventListener('pointercancel', stopRowDrag);
    rowDrag?.row.classList.remove('is-row-dragging');
    document.documentElement.classList.remove('sb-row-dragging');
    const d = rowDrag;
    rowDrag = null;
    return d;
  }

  function onRowDragMove(e) {
    const d = rowDrag;
    if (!d) return;
    if (!d.active) {
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (dx * dx + dy * dy < ROW_DRAG_PX * ROW_DRAG_PX) return;
      if (d.fromField && Math.abs(dx) >= Math.abs(dy)) {
        stopRowDrag();
        return;
      }
      d.active = true;
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      window.getSelection()?.removeAllRanges?.();
      d.row.classList.add('is-row-dragging');
      document.documentElement.classList.add('sb-row-dragging');
    }
    e.preventDefault();
    if (!d.row.isConnected) return;
    // Before the first other row whose middle is below the pointer, else last.
    const others = [...d.row.parentElement.querySelectorAll(':scope > tr.sb-row')].filter(
      (r) => r !== d.row
    );
    const below = others.find((r) => {
      const b = r.getBoundingClientRect();
      return e.clientY < b.top + b.height / 2;
    });
    if (below) {
      if (d.row.nextElementSibling !== below) below.before(d.row);
    } else if (others.length) {
      const last = others[others.length - 1];
      if (last.nextElementSibling !== d.row) last.after(d.row);
    }
  }

  async function onRowDragEnd() {
    const d = stopRowDrag();
    if (!d?.active || !d.row.isConnected || !team) return;
    if (d.row.nextElementSibling === d.next) return;
    const isRow = (el) => (el?.matches?.('tr.sb-row') ? el : null);
    const before = isRow(d.row.nextElementSibling)?.dataset.sbRow || '';
    const after = before ? '' : isRow(d.row.previousElementSibling)?.dataset.sbRow || '';
    const moved = moveStrategyInList(team.stratbook || [], d.id, { before, after });
    if (!moved) {
      render();
      return;
    }
    // Shown at once (numbers too); the server's copy replaces it when it answers.
    const prev = team.stratbook;
    team.stratbook = moved;
    render();
    const res = await queueStratWrite(() =>
      run(() => moveTeamStrategy(team.id, d.id, { before, after }))
    );
    if (res?.team) applyTeam(res.team);
    else team.stratbook = prev;
    render();
  }

  shellEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !team?.isAdmin || rowDrag) return;
    const t = e.target;
    if (!(t instanceof Element)) return;
    const row = t.closest('tr.sb-row');
    if (!row || !row.dataset.sbRow || !shellEl.contains(row)) return;
    if (t.closest('[data-sb-role-drag], .sb-cell-actions, button, a, select')) return;
    rowDrag = {
      row,
      id: row.dataset.sbRow,
      x: e.clientX,
      y: e.clientY,
      next: row.nextElementSibling,
      fromField: Boolean(t.closest('input, textarea')),
      active: false
    };
    window.addEventListener('pointermove', onRowDragMove, { passive: false });
    window.addEventListener('pointerup', onRowDragEnd);
    window.addEventListener('pointercancel', stopRowDrag);
  });

  shellEl.addEventListener('dragstart', (e) => {
    if (e.target.closest('[data-sb-role-drag]')) {
      e.preventDefault();
      return;
    }
    const row = e.target.closest('[data-drag-member]');
    if (!row || !team?.isAdmin) return;
    const id = row.dataset.dragMember;
    e.dataTransfer?.setData('text/aim4-member', id);
    e.dataTransfer?.setData('text/plain', id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    row.classList.add('is-dragging');
  });
  shellEl.addEventListener('dragend', (e) => {
    e.target.closest('[data-drag-member]')?.classList.remove('is-dragging');
    shellEl.querySelectorAll('.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'));
  });
  shellEl.addEventListener('dragover', (e) => {
    const drop = e.target.closest('[data-drop-dummy]');
    if (!drop || !team?.isAdmin) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    drop.classList.add('is-drop-target');
  });
  shellEl.addEventListener('dragleave', (e) => {
    const drop = e.target.closest('[data-drop-dummy]');
    if (!drop) return;
    if (drop.contains(e.relatedTarget)) return;
    drop.classList.remove('is-drop-target');
  });
  shellEl.addEventListener('drop', async (e) => {
    const drop = e.target.closest('[data-drop-dummy]');
    if (!drop || !team?.isAdmin) return;
    e.preventDefault();
    drop.classList.remove('is-drop-target');
    const realId =
      e.dataTransfer?.getData('text/aim4-member') || e.dataTransfer?.getData('text/plain') || '';
    const dummyId = drop.dataset.dropDummy;
    if (!realId || !dummyId || realId === dummyId) return;
    const real = (team.members || []).find((m) => m.id === realId);
    const dummy = (team.members || []).find((m) => m.id === dummyId);
    if (!real || real.dummy || !dummy?.dummy) return;
    if (
      !window.confirm(
        `Merge @${real.username} onto placeholder ${dummy.username}? The placeholder’s positions, kind, and permissions replace theirs.`
      )
    ) {
      return;
    }
    const res = await run(
      () => mergeTeamMember(team.id, realId, dummyId),
      `@${real.username} took ${dummy.username}’s seat.`
    );
    if (res?.team) {
      team = res.team;
      teams = res.teams || teams;
      render();
    }
  });

  auth?.onChange?.(() => {
    // Same signed-in user (e.g. JWT refresh while a doc autosaves): keep the
    // page mounted. A full reload remounts the docs editor and flashes blank.
    if (auth?.isLoggedIn && account.signedIn && auth.user?.id && auth.user.id === account.id) {
      return;
    }
    if (!auth?.isLoggedIn && !account.signedIn) return;
    // A public document link stays up across auth changes.
    if (openingShare || pendingShare || shareView) return;
    loaded = false;
    demosLoaded = false;
    loadInFlight = false;
    void load();
  });

  return {
    /** @param {{page?: string, invite?: string, share?: string}} params */
    onShow(params = {}) {
      const share = String(params.share || '').trim();
      if (share) {
        pendingShare = share;
        page = 'team-docs';
        if (openingShare) return;
        loaded = false;
        void load();
        return;
      }
      // Leaving a share landing for normal team pages.
      if (shareView && !share) {
        shareView = false;
        sharedDoc = null;
        editor?.destroy();
        editor = null;
        mountedDocId = '';
      }
      const next = PAGES.includes(params.page) ? params.page : 'team-overview';
      if (next !== page) {
        openRowMenu = '';
        clearSbFloatingMenus();
        stratbookSettingsOpen = false;
        stratbookFilterOpen = false;
        if (page === 'team-docs' && next !== 'team-docs' && editor) {
          void editor.flush();
          editor.destroy();
          editor = null;
          mountedDocId = '';
        }
      }
      page = next;
      pendingUtilityFocus = {
        map: String(params.map || '').trim().toUpperCase(),
        throwId: String(params.u || params.throw || '')
          .replace(/[^A-Za-z0-9]/g, '')
          .slice(0, 4)
      };
      if (params.invite) pendingInvite = params.invite;
      void ents.ready();
      // Page switches must paint immediately. Overview keeps the first roster
      // fetch so nav never waits on the demo library. Documents / Stratbook /
      // My Strategies refetch so outside creates show up on enter.
      if (params.invite) {
        void load();
        return;
      }
      if (!loaded) {
        render();
        if (!loadInFlight) void load();
        return;
      }
      render();
      if (page === 'team-overview') void ensureDemos();
      if (REFETCH_ON_SHOW.has(page)) void refreshTeam();
    },
    onHide() {
      if (shareView) return;
      clearDocsHeadActions();
      editor?.flush();
      editor?.destroy();
      editor = null;
      mountedDocId = '';
      destroyBoardMount();
      destroyCommsMount();
    },
    /** Called by the router for /i/<code> landings. */
    setInvite(code) {
      pendingInvite = code;
    },
    /** Called by the router for /d/<code> landings. */
    setShare(code) {
      pendingShare = code;
    }
  };
}
