// ---------------------------------------------------------------------------
// Teams antistrat: scout a library team on one map and write the findings
// into a team document.
//
// Flow: team (a searchable list, most maps first) → map (warns under
// ANTISTRAT_MIN_MATCHES) →
// included matches → categories → generate. Generate runs the scan engine
// over the selected demos (antistratScan.js) and saves the rendered report
// into the destination team's Documents tab.
//
// Anti-strat is a daily allowance rather than a switch, and the allowance
// belongs to the subscription: every seat on a team draws from the same pot.
// Generate therefore spends a use with the server before it scans anything,
// the same way the viewer spends one for auto coach.
// ---------------------------------------------------------------------------

import { fetchRoster, fetchRoundMeta, fetchTeams, saveTeamDocument, formatApiError } from '../api.js';
import { buildHighlights } from '../gif/gifHighlights.js';

/** GIF highlights per map when the summary asks for them. */
const HIGHLIGHTS_PER_MAP = 4;
import { getStatsPayload } from '../statsCache.js';
import { CAP } from '../../../shared/entitlements/keys.js';
import { PLAN_NAMES } from '../../../shared/entitlements/catalogue.js';
import { getEntitlements } from '../../lib/entitlements.js';
import { useMeteredFeature } from '../../lib/meteredFeature.js';
import { quotaBadge } from '../../site/upgradeGate.js';
import { MAPS } from '../shared/roundId.js';
import { teamNameKey } from '../shared/statsMath.js';
import { listTeams } from './analyticsMath.js';
import {
  ANTISTRAT_CATEGORIES,
  ANTISTRAT_GROUPS,
  ANTISTRAT_MIN_MATCHES,
  buildAntistratDocHtml,
  shortDate
} from './antistratConfig.js';
import { runAntistratScan } from './antistratScan.js';
import { REPORT_MODES } from './reportModes.js';
import {
  SUMMARY_CATEGORIES,
  buildSixpackDocHtml,
  SUMMARY_GROUPS,
  buildOutlineDocHtml,
  buildSummaryDocHtml,
  buildSummaryReport
} from './antistratSummary.js';
import {
  INTERNAL_CATEGORIES,
  INTERNAL_COLUMNS,
  INTERNAL_GROUPS,
  buildInternalDocHtml,
  buildInternalReport,
  coachRounds,
  internalCoachFiles
} from './antistratInternal.js';
import { PACE_TYPES } from './patternDefs.js';
import { joinList } from './reportProse.js';
import { setSpinnerLabel, spinnerHtml, statsProgressLabel } from '../../lib/spinner.js';
import { crestHtml, teamCrestKey } from '../../ui/crest.js';
import { createLibraryBrowser, gameFor } from './libraryBrowser.js';
import { stepMenuHtml, stepOptionHtml, stepPickHtml } from './stepMenus.js';

const MODE_CATALOGUE = {
  detailed: { categories: ANTISTRAT_CATEGORIES, groups: ANTISTRAT_GROUPS },
  summary: { categories: SUMMARY_CATEGORIES, groups: SUMMARY_GROUPS },
  internal: { categories: INTERNAL_CATEGORIES, groups: INTERNAL_GROUPS }
};

/** Summary mode document styles. `title` starts the saved document's name. */
const SUMMARY_STYLES = [
  { key: 'full', label: 'Full summary', title: 'Summary' },
  { key: 'outline', label: 'Simple outline', title: 'Outline' },
  { key: 'sixpack', label: 'Sixpack', title: 'Sixpack' }
];

/**
 * @param {{ escapeHtml: (s: string) => string }} deps
 */
export function createAntistratPanel({ escapeHtml }) {
  const el = document.createElement('div');
  el.className = 'as-panel';
  /** Loading, errors and an empty library; the browser is hidden meanwhile. */
  const statusEl = document.createElement('div');
  statusEl.className = 'as-status-host';
  statusEl.innerHTML = spinnerHtml('Loading teams…');

  let payload = null;
  let loadError = '';
  let loadToken = 0;
  let fetching = false;
  /** @type {ReturnType<typeof listTeams>} */
  let teams = [];
  /** @type {Array<{id: string, name: string}>|null} own teams; null until fetched */
  let myTeams = null;
  let myTeamsError = '';

  const state = {
    teamKey: '',
    mapCode: '',
    /** @type {Set<string>} demo ids dropped from the run */
    excluded: new Set(),
    /** 'detailed' | 'summary' | 'internal' */
    mode: 'detailed',
    /** @type {Record<string, Set<string>>} selected category keys, per mode */
    cats: Object.fromEntries(
      Object.entries(MODE_CATALOGUE).map(([mode, cat]) => [mode, new Set(cat.categories.map((c) => c.key))])
    ),
    /** @type {Set<string>} demo ids marked as official games (internal mode) */
    official: new Set(),
    /**
     * Summary mode: every heading and line opens the rounds it was written
     * from. Off by default: the sheet is printed for players, the links are
     * for whoever checks it.
     */
    summaryLinks: false,
    /**
     * Summary mode: radar GIFs of a few rounds the sheet was written from
     * (executes, openings, retakes), saved to Bookmarks and embedded at the
     * end. Off by default: each one is seconds of drawing and encoding.
     */
    summaryGifs: false,
    /**
     * Summary mode, what the document looks like:
     *   'full'     the whole sheet
     *   'outline'  the bare outline (positions, pistols, tells, buys) with
     *              empty notes sections
     *   'sixpack'  one page per side of a map in six boxes
     */
    summaryStyle: 'full',
    /**
     * Summary mode: team and map pairs waiting to go into one document, in
     * order. Each keeps the matches that were ticked when it was added.
     * @type {Array<{ teamKey: string, teamName: string, mapCode: string, demoIds: string[] }>}
     */
    queue: [],
    destTeamId: '',
    busy: false,
    progress: '',
    /** '' | 'ok' | 'error' */
    outcome: '',
    outcomeMsg: ''
  };

  const browser = createLibraryBrowser({
    escapeHtml,
    kind: 'team',
    nameLabel: 'Team',
    searchInputHtml: teamSearchHtml(),
    emptyHtml: noTeamsHtml(),
    crest: (t) => crestHtml(t.name, teamCrestKey(t.name), escapeHtml),
    onSelect: pickTeam,
    onMap: pickMap,
    // The period also narrows the matches a run covers.
    onPeriod: () => {
      state.excluded.clear();
      render();
    }
  });
  browser.el.hidden = true;
  el.append(statusEl, browser.el);

  function ent() {
    return getEntitlements();
  }

  /**
   * No allowance at all on this plan. A tier that has one but has spent it is
   * NOT locked: the button stays live and the server's 402 explains itself,
   * which is also the only way a seat finds out a teammate spent today's run.
   */
  function locked() {
    const e = ent();
    return e ? !e.can(CAP.ANALYTICS_ANTISTRAT) : false;
  }

  /** The cheapest plan that includes anti-strat, read off the catalogue. */
  function requiredPlanName() {
    const e = ent();
    const plan = e?.requiredPlan?.(CAP.ANALYTICS_ANTISTRAT);
    return (plan && PLAN_NAMES[plan]) || '';
  }

  /**
   * Runs left today, next to the button that spends one.
   *
   * The allowance is metered against the subscription, so on a team the number
   * is the roster's, not the reader's: the first player to click spends it for
   * everybody. /api/me marks which quotas work that way, so the wording follows
   * the server rather than a list of keys kept here.
   */
  function allowanceHtml() {
    const e = ent();
    if (!e || locked()) return '';
    const badge = quotaBadge(e, CAP.ANALYTICS_ANTISTRAT);
    if (!badge) return '';
    const text = e.quota(CAP.ANALYTICS_ANTISTRAT).shared
      ? `${badge}, shared across the team`
      : badge;
    return `<span class="an-muted as-allowance">${escapeHtml(text)}</span>`;
  }

  function selectedTeam() {
    return teams.find((t) => t.key === state.teamKey) || null;
  }

  /** Library demos where the scouted team plays, newest first. */
  function teamDemos(key) {
    const out = [];
    for (const demo of payload?.demos || []) {
      const k1 = teamNameKey(demo.name1, demo.t1);
      const k2 = teamNameKey(demo.name2, demo.t2);
      if (k1 !== key && k2 !== key) continue;
      const opponent = k1 === key ? demo.name2 : demo.name1;
      out.push({
        id: demo.id,
        map: demo.map || '',
        opponent: opponent || 'Unknown',
        uploadedAt: demo.uploadedAt || 0
      });
    }
    return out.sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));
  }

  /** The picked team's matches on the picked map, inside the list's period. */
  function matches() {
    if (!state.teamKey || !state.mapCode) return [];
    const from = browser.periodFrom();
    return teamDemos(state.teamKey).filter((d) => d.map === state.mapCode && (!from || d.uploadedAt >= from));
  }

  function includedMatches() {
    return matches().filter((d) => !state.excluded.has(d.id));
  }

  function matchLabel(d) {
    const when = shortDate(d.uploadedAt);
    return `vs ${d.opponent}${when ? ` (${when})` : ''}`;
  }

  /** The team and map on screen, with its ticked matches, as a queue entry. */
  function currentJob() {
    const team = selectedTeam();
    const ids = includedMatches().map((d) => d.id);
    if (!team || !state.mapCode || !ids.length) return null;
    return { teamKey: state.teamKey, teamName: team.name, mapCode: state.mapCode, demoIds: ids };
  }

  /** The summary can run off its queue even with nothing picked on screen. */
  const queueing = () => state.mode === 'summary' && state.queue.length > 0;

  function canGenerate() {
    return (
      !locked() &&
      !state.busy &&
      Boolean(state.destTeamId) &&
      (queueing() || Boolean(currentJob())) &&
      [...state.cats[state.mode]].some((k) => catalogue().categories.some((c) => c.key === k))
    );
  }

  function catalogue() {
    return MODE_CATALOGUE[state.mode] || MODE_CATALOGUE.detailed;
  }

  // ---- render -------------------------------------------------------------

  function lockedHtml() {
    if (!locked()) return '';
    const plan = requiredPlanName();
    return `<div class="an-warn as-locked">${
      plan
        ? `Teams antistrat is available on ${escapeHtml(plan)}.`
        : 'Teams antistrat is not available on your plan.'
    }</div>`;
  }

  /** Every team with its games, for the browser's rows and hover cards. */
  function teamEntities() {
    const byKey = new Map(teams.map((t) => [t.key, { key: t.key, name: t.name, rankName: t.name, games: [] }]));
    for (const demo of payload?.demos || []) {
      const k1 = teamNameKey(demo.name1, demo.t1);
      const k2 = teamNameKey(demo.name2, demo.t2);
      byKey.get(k1)?.games.push(gameFor(demo, 1));
      if (k2 !== k1) byKey.get(k2)?.games.push(gameFor(demo, 2));
    }
    return [...byKey.values()];
  }

  /** The list's search field. */
  function teamSearchHtml() {
    return `<input type="search" class="site-input" id="as-team-search" placeholder="Search teams"
      spellcheck="false" autocomplete="off" aria-label="Search teams" />`;
  }

  function noTeamsHtml() {
    return `<p class="lib-empty">No teams found</p>`;
  }

  /** Under the map cards: too few matches on the picked map. */
  function mapWarnHtml() {
    const n = state.mapCode ? matches().length : 0;
    return state.mapCode && n < ANTISTRAT_MIN_MATCHES
      ? `<p class="an-warn">Only ${n} ${n === 1 ? 'match' : 'matches'} on this map. At least ${ANTISTRAT_MIN_MATCHES} are recommended.</p>`
      : '';
  }

  // ---- the panel's steps: drop-downs ---------------------------------------

  /** The picked map's matches: all of them are in until unticked. */
  function matchesMenuHtml() {
    const list = matches();
    const on = list.filter((d) => !state.excluded.has(d.id)).length;
    const rows = [
      stepOptionHtml({ attrs: 'data-as-match-all', checked: on === list.length, label: 'All', all: true }),
      ...list.map((d) =>
        stepOptionHtml({
          attrs: `data-as-match="${escapeHtml(d.id)}"`,
          checked: !state.excluded.has(d.id),
          label: `${crestHtml(d.opponent, teamCrestKey(d.opponent), escapeHtml)}<span class="as-dd-name"><span class="as-dd-vs">vs</span> ${escapeHtml(
            d.opponent
          )}</span>`,
          title: escapeHtml(`vs ${d.opponent}`),
          meta: escapeHtml(shortDate(d.uploadedAt))
        })
      )
    ].join('');
    return stepMenuHtml({ key: 'matches', kind: 'matches', label: 'Matches', count: `${on} of ${list.length}`, rows });
  }

  /**
   * Internal reports compare practice with official games; which is which is
   * the reader's to say, because nothing in a demo knows.
   */
  function officialMenuHtml() {
    const list = matches();
    const n = list.filter((d) => state.official.has(d.id)).length;
    const rows = list
      .map((d) =>
        stepOptionHtml({
          attrs: `data-as-official="${escapeHtml(d.id)}"`,
          checked: state.official.has(d.id),
          label: `${crestHtml(d.opponent, teamCrestKey(d.opponent), escapeHtml)}<span class="as-dd-name"><span class="as-dd-vs">vs</span> ${escapeHtml(
            d.opponent
          )}</span>`,
          title: escapeHtml(`vs ${d.opponent}`),
          meta: escapeHtml(shortDate(d.uploadedAt))
        })
      )
      .join('');
    return stepMenuHtml({ key: 'official', kind: 'star', label: 'Official games', count: n ? String(n) : '', rows });
  }

  function reportSelectHtml() {
    return stepPickHtml({
      key: 'report',
      kind: 'team-docs',
      attrs: 'data-as-mode',
      value: state.mode,
      options: REPORT_MODES.map((m) => ({ value: m.key, label: escapeHtml(m.label) })),
      label: 'Report',
      disabled: state.busy
    });
  }

  /** One menu per category group, each with its own "All". */
  function categoryMenusHtml() {
    const { categories, groups } = catalogue();
    const picked = state.cats[state.mode];
    return groups
      .map((group) => {
        const list = categories.filter((c) => c.group === group);
        if (!list.length) return '';
        const on = list.filter((c) => picked.has(c.key)).length;
        const rows = [
          stepOptionHtml({ attrs: `data-as-cat-all="${escapeHtml(group)}"`, checked: on === list.length, label: 'All', all: true }),
          ...list.map((c) =>
            stepOptionHtml({ attrs: `data-as-cat="${escapeHtml(c.key)}"`, checked: picked.has(c.key), label: escapeHtml(c.label) })
          )
        ].join('');
        return stepMenuHtml({
          key: escapeHtml(`cat:${group}`),
          kind: 'category',
          label: escapeHtml(group),
          count: `${on} of ${list.length}`,
          rows
        });
      })
      .join('');
  }

  /** Summary mode: what the sheet looks like, and the extras it carries. */
  function summaryOptionsHtml() {
    const style = stepPickHtml({
      key: 'style',
      kind: 'edit',
      attrs: 'data-as-summary-style',
      value: state.summaryStyle,
      options: SUMMARY_STYLES.map((st) => ({ value: st.key, label: escapeHtml(st.label) })),
      label: 'Style'
    });
    const on = (state.summaryLinks ? 1 : 0) + (state.summaryGifs ? 1 : 0);
    const extras = stepMenuHtml({
      key: 'extras',
      kind: 'tune',
      label: 'Extras',
      count: on ? String(on) : '',
      rows: `${stepOptionHtml({
        attrs: 'data-as-summary-links',
        checked: state.summaryLinks,
        label: 'Open rounds from the summary',
        title: 'Every heading and line links to the rounds it was written from.'
      })}${stepOptionHtml({
        attrs: 'data-as-summary-gifs',
        checked: state.summaryGifs,
        label: 'GIF highlights',
        title: `Up to ${HIGHLIGHTS_PER_MAP} radar GIFs per map of executes, openings and retakes, also saved to Bookmarks.`
      })}`
    });
    return `${style}${extras}`;
  }

  function destHtml() {
    if (myTeams === null) {
      return `<p class="an-muted as-setup-note">${myTeamsError ? escapeHtml(myTeamsError) : 'Loading your teams…'}</p>`;
    }
    if (!myTeams.length) return `<p class="an-muted as-setup-note">You are not in a team.</p>`;
    return stepPickHtml({
      key: 'dest',
      kind: 'team',
      attrs: 'data-as-dest',
      value: state.destTeamId,
      options: myTeams.map((t) => ({ value: escapeHtml(t.id), label: escapeHtml(t.name) })),
      label: 'Destination team'
    });
  }

  function statusHtml() {
    if (state.busy) return `<p class="as-status">${escapeHtml(state.progress || 'Scanning…')}</p>`;
    if (state.outcome === 'ok') {
      return `<p class="as-status ok">${escapeHtml(state.outcomeMsg)} <a href="/team/documents">Open Documents</a></p>`;
    }
    if (state.outcome === 'error') return `<p class="as-status error">${escapeHtml(state.outcomeMsg)}</p>`;
    return '';
  }

  /** Matches, report and categories, where it goes, and the button. */
  function setupHtml() {
    const picked = Boolean(state.teamKey && state.mapCode);
    if (!picked && !queueing()) return '';
    const label = state.busy ? 'Analyzing…' : queueing() ? `Analyze ${state.queue.length} and save` : 'Analyze and save';
    return `<div class="as-setup as-controls">
      ${picked ? `<div class="rp-fbox">${matchesMenuHtml()}${state.mode === 'internal' ? officialMenuHtml() : ''}</div>` : ''}
      <div class="rp-fbox">${reportSelectHtml()}${categoryMenusHtml()}</div>
      ${state.mode === 'summary' ? `<div class="rp-fbox">${summaryOptionsHtml()}</div>` : ''}
      <div class="rp-fbox">${destHtml()}</div>
      <div class="as-go">
        <button type="button" class="btn primary as-go-btn" data-as-generate ${canGenerate() ? '' : 'disabled'}>${label}</button>
        ${allowanceHtml()}
      </div>
      ${queueHtml()}
      ${statusHtml()}
    </div>`;
  }

  /** Summary mode: the queue of teams and maps that go into one document. */
  function queueHtml() {
    if (state.mode !== 'summary') return '';
    const job = currentJob();
    const queued = job && state.queue.some((q) => q.teamKey === job.teamKey && q.mapCode === job.mapCode);
    const rows = state.queue
      .map(
        (q, i) => `<div class="as-queue-row">
          <span>${i + 1}. ${escapeHtml(q.teamName)} on ${escapeHtml(MAPS[q.mapCode]?.name || q.mapCode)}
            <span class="an-muted">(${q.demoIds.length} ${q.demoIds.length === 1 ? 'match' : 'matches'})</span></span>
          <button type="button" class="as-queue-x" data-as-unqueue="${i}" aria-label="Remove from the queue" ${
            state.busy ? 'disabled' : ''
          }>×</button>
        </div>`
      )
      .join('');
    const add = job
      ? `<button type="button" class="btn btn-sm" data-as-queue ${state.busy ? 'disabled' : ''}>${
          queued ? 'Update in the queue' : `Add ${escapeHtml(job.teamName)} on ${escapeHtml(MAPS[job.mapCode]?.name || job.mapCode)} to the queue`
        }</button>`
      : '';
    return `<div class="as-queue">
      <p class="an-side-title">Queue${state.queue.length ? ` <small>${state.queue.length}</small>` : ''}</p>
      ${rows}
      <div class="as-controls">${add}${
        state.queue.length ? `<button type="button" class="btn btn-sm" data-as-queue-clear ${state.busy ? 'disabled' : ''}>Clear queue</button>` : ''
      }</div>
    </div>`;
  }

  function showStatus(html) {
    statusEl.innerHTML = html;
    statusEl.hidden = false;
    browser.el.hidden = true;
  }

  function render() {
    if (!payload) {
      showStatus(
        loadError
          ? `<p class="view-empty">${escapeHtml(loadError)}</p>
          <button type="button" class="btn btn-sm" data-as-retry>Retry</button>`
          : spinnerHtml('Loading teams…')
      );
      return;
    }
    if (!teams.length) {
      showStatus(`<p class="view-empty">No teams in the library yet.</p>`);
      return;
    }
    statusEl.hidden = true;
    statusEl.innerHTML = '';
    browser.el.hidden = false;
    browser.select(state.teamKey, state.mapCode);
    // The panel: the team's maps (the browser's), then the steps for the map.
    browser.setDetailBody(
      state.teamKey
        ? `${lockedHtml()}${mapWarnHtml()}${setupHtml()}`
        : ''
    );
  }

  /** Update only the status line while a scan runs; a full render would drop focus. */
  function renderProgress() {
    const line = el.querySelector('.as-status');
    if (line) line.textContent = state.progress;
    else render();
  }

  // ---- generate -----------------------------------------------------------

  async function generate() {
    if (!canGenerate()) return;
    if (state.mode === 'summary') return generateSummary();
    const team = selectedTeam();
    const dest = (myTeams || []).find((t) => t.id === state.destTeamId);
    if (!team || !dest) return;

    state.busy = true;
    state.progress = 'Checking the allowance…';
    state.outcome = '';
    state.outcomeMsg = '';
    render();

    // Spend the use here, not when the panel opens: picking a team and reading
    // the match list is free, running the report is what costs. A refusal puts
    // the shared upgrade dialog up and nothing is scanned. Re-read /api/me
    // either way, so the badge above shows what is actually left, including
    // what a teammate spent while this page was open.
    const granted = await useMeteredFeature(CAP.ANALYTICS_ANTISTRAT);
    await ent()?.refresh?.();
    if (!granted) {
      state.busy = false;
      state.progress = '';
      render();
      return;
    }

    state.progress = 'Preparing scan…';
    renderProgress();

    const included = includedMatches();
    const mode = state.mode;
    const mapName = MAPS[state.mapCode]?.name || state.mapCode;
    const title = mode === 'internal' ? `Internal: ${team.name} on ${mapName}` : `Antistrat: ${team.name} on ${mapName}`;
    const categories = [...state.cats[mode]];
    try {
      // The picker runs on the catalogue, which carries no rounds. Fetch them
      // now, scoped to the matches this run actually covers — a handful of
      // demos rather than the library. The internal report always fetches its
      // own: its tables carry ratings, and a payload without the full rating
      // bundle would produce plausible numbers that are not this team's.
      let scanPayload = payload;
      if (payload?.identityOnly || mode === 'internal') {
        state.progress = 'Loading rounds for these matches…';
        renderProgress();
        scanPayload = await getStatsPayload(
          included.map((d) => d.id),
          {
            // Round-library tags and match identity, plus the roles the
            // Positions section names. This scan never reads the phase bags,
            // which are two thirds of "shapes".
            //
            // `roles` is 55 bytes a round and is NOT implied by anything else:
            // without it every `roleForPlayer` lookup returns null and the
            // report prints "T unknown, CT unknown" for all five players.
            columns: mode === 'internal' ? INTERNAL_COLUMNS : ['roundLibrary', 'roles'],
            onProgress: (p) => {
              state.progress = statsProgressLabel(p);
              renderProgress();
            }
          }
        );
      }
      const results = await runAntistratScan({
        properNames: await loadProperNames(),
        payload: scanPayload,
        teamKey: state.teamKey,
        mapCode: state.mapCode,
        demoIds: included.map((d) => d.id),
        paceKeys: PACE_TYPES.map((p) => p.key),
        keepRounds: mode !== 'detailed',
        onProgress: (done, total) => {
          state.progress = `Scanning round ${done} of ${total}…`;
          renderProgress();
        }
      });
      let html;
      if (mode === 'internal') {
        // Every full buy goes through the autocoach, the same pass the viewer
        // runs, and the round notes are written from its flags.
        const coached = await coachRounds({
          files: internalCoachFiles(results),
          mapCode: state.mapCode,
          network: results.extract.network,
          onProgress: (done, total) => {
            state.progress = `Coaching round ${done} of ${total}…`;
            renderProgress();
          }
        });
        state.progress = 'Writing the report…';
        renderProgress();
        const officialIds = new Set(included.map((d) => d.id).filter((id) => state.official.has(id)));
        const report = buildInternalReport({
          results,
          payload: scanPayload,
          teamKey: state.teamKey,
          teamName: team.name,
          mapCode: state.mapCode,
          coached,
          officialIds
        });
        html = buildInternalDocHtml({ teamName: team.name, mapCode: state.mapCode, categories, report }, escapeHtml);
      } else {
        // Nothing in the report is a picture any more: every map carries its
        // own rounds and draws them, so there is nothing to render here.
        state.progress = 'Writing document…';
        renderProgress();
        html = buildAntistratDocHtml(
          {
            teamName: team.name,
            mapCode: state.mapCode,
            matches: included.map((d) => ({ label: matchLabel(d) })),
            categories,
            results
          },
          escapeHtml
        );
      }
      await saveTeamDocument(dest.id, { title, html });
      state.outcome = 'ok';
      state.outcomeMsg = `Saved "${title}" to ${dest.name}. ${results.rounds} rounds scanned.`;
    } catch (err) {
      state.outcome = 'error';
      state.outcomeMsg = formatApiError(err).message || String(err);
    }
    state.busy = false;
    state.progress = '';
    render();
  }

  /**
   * Summary mode: every queued team and map (or the one on screen), each
   * scanned and summarised, written into ONE document in the chosen style.
   * Each one spends a run of the allowance; running out stops the queue and
   * saves what was done.
   */
  async function generateSummary() {
    const dest = (myTeams || []).find((t) => t.id === state.destTeamId);
    const jobs = state.queue.length ? [...state.queue] : [currentJob()].filter(Boolean);
    if (!dest || !jobs.length) return;
    const style = SUMMARY_STYLES.find((s) => s.key === state.summaryStyle) || SUMMARY_STYLES[0];
    const categories = [...state.cats.summary];
    const mapName = (code) => MAPS[code]?.name || code;

    state.busy = true;
    state.outcome = '';
    state.outcomeMsg = '';
    state.progress = 'Checking the allowance…';
    render();

    const specs = [];
    let stopped = '';
    let rounds = 0;
    try {
      for (const [i, job] of jobs.entries()) {
        const tag = jobs.length > 1 ? `${job.teamName} on ${mapName(job.mapCode)} (${i + 1} of ${jobs.length}): ` : '';
        state.progress = `${tag}checking the allowance…`;
        renderProgress();
        const granted = await useMeteredFeature(CAP.ANALYTICS_ANTISTRAT);
        await ent()?.refresh?.();
        if (!granted) {
          stopped = `${job.teamName} on ${mapName(job.mapCode)} and after were not run: no analyses left.`;
          break;
        }
        let scanPayload = payload;
        if (payload?.identityOnly) {
          state.progress = `${tag}loading rounds…`;
          renderProgress();
          // Round-library tags and the roles the Positions section names.
          scanPayload = await getStatsPayload(job.demoIds, {
            columns: ['roundLibrary', 'roles'],
            onProgress: (p) => {
              state.progress = `${tag}${statsProgressLabel(p)}`;
              renderProgress();
            }
          });
        }
        const results = await runAntistratScan({
          properNames: await loadProperNames(),
          payload: scanPayload,
          teamKey: job.teamKey,
          mapCode: job.mapCode,
          demoIds: job.demoIds,
          paceKeys: PACE_TYPES.map((p) => p.key),
          keepRounds: true,
          onProgress: (done, total) => {
            state.progress = `${tag}scanning round ${done} of ${total}…`;
            renderProgress();
          }
        });
        rounds += results.rounds;
        state.progress = `${tag}writing…`;
        renderProgress();
        const report = buildSummaryReport({
          extract: results.extract,
          sections: results.sections,
          mapCode: job.mapCode,
          teamName: job.teamName
        });
        specs.push({ teamName: job.teamName, mapCode: job.mapCode, categories, report, links: state.summaryLinks });
      }
      if (!specs.length) throw new Error(stopped || 'Nothing was analysed.');
      let html =
        style.key === 'sixpack'
          ? buildSixpackDocHtml(specs, escapeHtml)
          : specs
              .map((spec) => (style.key === 'outline' ? buildOutlineDocHtml(spec, escapeHtml) : buildSummaryDocHtml(spec, escapeHtml)))
              .join('<hr>');
      // "Sixpack: NAVI Junior on Mirage and Dust2; WBT on Cache"
      const byTeam = new Map();
      for (const s of specs) {
        if (!byTeam.has(s.teamName)) byTeam.set(s.teamName, []);
        byTeam.get(s.teamName).push(mapName(s.mapCode));
      }
      const what = [...byTeam].map(([team, maps]) => `${team} on ${joinList(maps)}`).join('; ');
      const title = `${style.title}: ${what}`;
      let gifNote = '';
      if (state.summaryGifs) {
        const extra = await buildHighlights({
          specs,
          count: HIGHLIGHTS_PER_MAP,
          esc: escapeHtml,
          metaOf: fetchRoundMeta,
          onProgress: (text) => {
            state.progress = text;
            renderProgress();
          }
        });
        html += extra.html;
        gifNote = ` ${extra.made} GIF${extra.made === 1 ? '' : 's'} added${
          extra.failed.length ? `, ${extra.failed.length} could not be made (${extra.failed[0]})` : ''
        }.`;
      }
      await saveTeamDocument(dest.id, { title, html });
      state.outcome = 'ok';
      state.outcomeMsg = `Saved "${title}" to ${dest.name}. ${rounds} rounds scanned.${gifNote}${stopped ? ` ${stopped}` : ''}`;
      // What was written is done; anything the allowance stopped stays queued.
      state.queue = state.queue.slice(specs.length);
    } catch (err) {
      state.outcome = 'error';
      state.outcomeMsg = formatApiError(err).message || String(err);
    }
    state.busy = false;
    state.progress = '';
    render();
  }

  // ---- events -------------------------------------------------------------

  /** A row picked in the list (or '' from the panel's close). */
  function pickTeam(key) {
    if (key === state.teamKey) return;
    state.teamKey = key;
    state.mapCode = '';
    state.excluded.clear();
    state.official.clear();
    state.outcome = '';
    render();
  }

  /** A map card picked in the panel ('' when the picked one is clicked again). */
  function pickMap(code) {
    state.mapCode = code;
    state.excluded.clear();
    state.outcome = '';
    render();
  }

  el.addEventListener('change', (e) => {
    const t = e.target;
    if (t.matches('[data-as-mode]')) {
      if (state.busy) {
        t.value = state.mode;
        return;
      }
      state.mode = MODE_CATALOGUE[t.value] ? t.value : 'detailed';
      state.outcome = '';
      render();
      return;
    }
    if (t.matches('[data-as-match-all]')) {
      const list = matches();
      const allOn = list.every((d) => !state.excluded.has(d.id));
      for (const d of list) {
        if (allOn) state.excluded.add(d.id);
        else state.excluded.delete(d.id);
      }
      render();
      return;
    }
    if (t.matches('[data-as-official]')) {
      const id = t.dataset.asOfficial;
      if (t.checked) state.official.add(id);
      else state.official.delete(id);
      render();
      return;
    }
    if (t.matches('[data-as-cat-all]')) {
      const group = t.dataset.asCatAll;
      const keys = catalogue().categories.filter((c) => c.group === group).map((c) => c.key);
      const set = state.cats[state.mode];
      const allOn = keys.every((k) => set.has(k));
      for (const k of keys) {
        if (allOn) set.delete(k);
        else set.add(k);
      }
      render();
      return;
    }
    const match = t.closest('[data-as-match]');
    if (match) {
      const id = match.dataset.asMatch;
      if (match.checked) state.excluded.delete(id);
      else state.excluded.add(id);
      render();
      return;
    }
    if (t.matches('[data-as-summary-style]')) {
      state.summaryStyle = SUMMARY_STYLES.some((st) => st.key === t.value) ? t.value : 'full';
      return;
    }
    if (t.matches('[data-as-summary-links]')) {
      state.summaryLinks = t.checked;
      render();
      return;
    }
    if (t.matches('[data-as-summary-gifs]')) {
      state.summaryGifs = t.checked;
      render();
      return;
    }
    const cat = t.closest('[data-as-cat]');
    if (cat) {
      const key = cat.dataset.asCat;
      if (cat.checked) state.cats[state.mode].add(key);
      else state.cats[state.mode].delete(key);
      render();
      return;
    }
    if (t.matches('[data-as-dest]')) {
      state.destTeamId = t.value || '';
      render();
    }
  });

  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-as-retry]')) {
      void load(null);
      return;
    }
    if (e.target.closest('[data-as-queue]')) {
      const job = currentJob();
      if (!job || state.busy) return;
      const at = state.queue.findIndex((q) => q.teamKey === job.teamKey && q.mapCode === job.mapCode);
      if (at >= 0) state.queue[at] = job;
      else state.queue.push(job);
      state.outcome = '';
      render();
      return;
    }
    const unqueue = e.target.closest('[data-as-unqueue]');
    if (unqueue) {
      if (state.busy) return;
      state.queue.splice(Number(unqueue.dataset.asUnqueue), 1);
      render();
      return;
    }
    if (e.target.closest('[data-as-queue-clear]')) {
      if (state.busy) return;
      state.queue = [];
      render();
      return;
    }
    if (e.target.closest('[data-as-generate]')) void generate();
  });

  // ---- load ---------------------------------------------------------------

  function ensureMyTeams() {
    if (myTeams !== null || myTeamsError) return;
    void fetchTeams()
      .then((list) => {
        myTeams = (list || []).map((t) => ({ id: t.id, name: t.name }));
        if (!state.destTeamId && myTeams.length) state.destTeamId = myTeams[0].id;
        render();
      })
      .catch((err) => {
        myTeamsError = formatApiError(err).message || 'Could not load your teams.';
        render();
      });
  }

  /**
   * The roster catalogue in the shape the picker already reads.
   *
   * Identity only, and `rounds` is deliberately empty: `identityOnly` marks it
   * so generate() knows to fetch the real rounds for the demos it is about to
   * scan, rather than scanning nothing and reporting no patterns.
   */
  /** Player id → the name they go by across the library, from the roster. */
  let properNames = null;
  async function loadProperNames() {
    if (properNames) return properNames;
    try {
      const roster = await fetchRoster();
      properNames = new Map((roster?.players || []).filter((p) => p.i).map((p) => [p.i, p.k || p.n || p.i]));
    } catch {
      properNames = new Map();
    }
    return properNames;
  }

  function catalogFromRoster(roster) {
    const players = roster?.players || [];
    const demos = (roster?.demos || []).map((d) => {
      const seats = [];
      const pairs = d.p || [];
      for (let i = 0; i < pairs.length; i += 2) {
        const p = players[pairs[i]];
        if (p?.i) seats.push({ id: p.i, name: p.n || p.i, team: pairs[i + 1] === 2 ? 2 : 1 });
      }
      return {
        id: d.id,
        map: d.m || '',
        t1: d.t1 || '',
        t2: d.t2 || '',
        name1: d.n1 || '',
        name2: d.n2 || '',
        // Rounds won by each side, when the catalogue has the score.
        ...(Number.isFinite(d.s1) && Number.isFinite(d.s2) ? { s1: d.s1, s2: d.s2 } : {}),
        uploadedAt: d.u || 0,
        players: seats,
        rounds: []
      };
    });
    return { demos, identityOnly: true };
  }

  function applyPayload(statsPayload) {
    payload = statsPayload;
    loadError = '';
    teams = payload ? listTeams(payload) : [];
    if (state.teamKey && !teams.some((t) => t.key === state.teamKey)) {
      state.teamKey = '';
      state.mapCode = '';
      state.excluded.clear();
    }
    browser.setEntities(teamEntities());
    render();
    ensureMyTeams();
  }

  /**
   * @param {object|null|undefined} statsPayload  shared pattern-finder payload, or
   *   null/undefined to keep the current one / self-fetch when still empty
   */
  async function load(statsPayload) {
    if (statsPayload) {
      loadToken += 1;
      fetching = false;
      applyPayload(statsPayload);
      return;
    }
    if (payload) {
      render();
      ensureMyTeams();
      return;
    }
    if (fetching) return;
    const token = ++loadToken;
    loadError = '';
    fetching = true;
    showStatus(spinnerHtml('Loading teams…'));
    try {
      // The roster catalogue, NOT the library's stats payload.
      //
      // This step picks a team and then a match, and everything it draws is
      // identity: who played whom, on what map, when. That is precisely what
      // the catalogue carries, in a few hundred KB. It used to download every
      // round of every demo — hundreds of megabytes, minutes of waiting — to
      // read the team names off the top of it, which is what left this panel
      // sitting on "Loading teams…".
      //
      // The rounds are still needed to actually scan, and are fetched then,
      // scoped to the handful of demos the run covers.
      const roster = await fetchRoster();
      if (token !== loadToken) return;
      properNames = new Map((roster?.players || []).filter((p) => p.i).map((p) => [p.i, p.k || p.n || p.i]));
      applyPayload(catalogFromRoster(roster));
    } catch (err) {
      if (token !== loadToken) return;
      loadError = formatApiError(err).message || 'Could not load teams.';
      render();
    } finally {
      if (token === loadToken) fetching = false;
    }
  }

  return {
    el,
    load,
    destroy() {
      loadToken += 1;
      browser.destroy();
      el.remove();
    }
  };
}
