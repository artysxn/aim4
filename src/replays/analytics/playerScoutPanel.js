// ---------------------------------------------------------------------------
// Players scout: pick one body on one map and write the findings into a team
// document.
//
// The same flow as the Teams chapter, one step at a time: player (a
// searchable list, most maps first) → map (warns under PLAYER_MIN_MATCHES) →
// included matches →
// categories → generate. Generate runs the scan (playerScoutScan.js), writes
// the rounds it picked out as strategies (playerScoutNotes.js) and saves the
// rendered report into the destination team's Documents tab.
//
// It spends from the same anti-strat allowance the Teams chapter does, and
// that allowance belongs to the subscription: every seat on a team draws from
// one pot. Generate spends a use with the server before it scans anything.
// ---------------------------------------------------------------------------

import { fetchAggregate, fetchRoster, fetchTeams, saveTeamDocument, formatApiError } from '../api.js';
import { CT_TACTICAL, T_TACTICAL, positionRoleOptions } from '../roles/regionKeys.js';
import { getStatsPayload } from '../statsCache.js';
import { CAP } from '../../../shared/entitlements/keys.js';
import { PLAN_NAMES } from '../../../shared/entitlements/catalogue.js';
import { getEntitlements } from '../../lib/entitlements.js';
import { useMeteredFeature } from '../../lib/meteredFeature.js';
import { quotaBadge } from '../../site/upgradeGate.js';
import { MAPS } from '../shared/roundId.js';
import { listPlayers } from './analyticsMath.js';
import {
  PLAYER_CATEGORIES,
  PLAYER_GROUPS,
  PLAYER_MIN_MATCHES,
  buildPlayerDocHtml,
  notePicks,
  shortDate
} from './playerScoutConfig.js';
import { runPlayerScan } from './playerScoutScan.js';
import { writeScoutNotes } from './playerScoutNotes.js';
import {
  PLAYER_INTERNAL_CATEGORIES,
  PLAYER_MODE_GROUPS,
  PLAYER_SUMMARY_CATEGORIES,
  buildPlayerInternalDocHtml,
  buildPlayerInternalReport,
  buildPlayerSummaryDocHtml,
  buildPlayerSummaryReport,
  playerCoachFiles
} from './playerScoutModes.js';
import { INTERNAL_COLUMNS, coachRounds } from './antistratInternal.js';
import { REPORT_MODES } from './reportModes.js';

const MODE_CATALOGUE = {
  detailed: { categories: PLAYER_CATEGORIES, groups: PLAYER_GROUPS },
  summary: { categories: PLAYER_SUMMARY_CATEGORIES, groups: PLAYER_MODE_GROUPS },
  internal: { categories: PLAYER_INTERNAL_CATEGORIES, groups: PLAYER_MODE_GROUPS }
};
import { spinnerHtml, statsProgressLabel } from '../../lib/spinner.js';
import { crestHtml, teamCrestKey } from '../../ui/crest.js';
import { createLibraryBrowser, gameFor } from './libraryBrowser.js';
import { stepMenuHtml, stepOptionHtml, stepPickHtml } from './stepMenus.js';

/**
 * @param {{ escapeHtml: (s: string) => string }} deps
 */
export function createPlayerScoutPanel({ escapeHtml }) {
  const el = document.createElement('div');
  el.className = 'as-panel';
  /** Loading, errors and an empty library; the browser is hidden meanwhile. */
  const statusEl = document.createElement('div');
  statusEl.className = 'as-status-host';
  statusEl.innerHTML = spinnerHtml('Loading players…');

  let payload = null;
  let loadError = '';
  let loadToken = 0;
  let fetching = false;
  /** @type {ReturnType<typeof listPlayers>} */
  let players = [];
  /** @type {Array<{id: string, name: string}>|null} own teams; null until fetched */
  let myTeams = null;
  let myTeamsError = '';
  /**
   * Map code ('' = every map) → player id → rating, side ratings and roles,
   * from the Database's store. Arrives after the list is up (the store can
   * still be warming); a map's on its first use as the list's map filter.
   * @type {Map<string, Map<string, import('./libraryBrowser.js').LibStats>>}
   */
  const statsByMap = new Map();
  /** @type {Map<string, number>} */
  const statsTimers = new Map();
  /** @type {Map<string, number>} */
  const statsTries = new Map();
  /** @type {Set<string>} */
  const statsLoading = new Set();
  let destroyed = false;

  const state = {
    playerId: '',
    mapCode: '',
    /** @type {Set<string>} demo ids dropped from the run */
    excluded: new Set(),
    /** 'detailed' | 'summary' | 'internal' */
    mode: 'detailed',
    /** @type {Record<string, Set<string>>} selected category keys, per mode */
    cats: Object.fromEntries(
      Object.entries(MODE_CATALOGUE).map(([mode, cat]) => [mode, new Set(cat.categories.map((c) => c.key))])
    ),
    destTeamId: '',
    busy: false,
    progress: '',
    /** '' | 'ok' | 'error' */
    outcome: '',
    outcomeMsg: ''
  };

  const browser = createLibraryBrowser({
    escapeHtml,
    kind: 'player',
    nameLabel: 'Player',
    searchInputHtml: playerSearchHtml(),
    emptyHtml: noPlayersHtml(),
    // Player crests are hashed from the id, not stored: a library has
    // thousands of players.
    crest: (p) => crestHtml(p.name, `player:${p.key}`, escapeHtml, { stored: false }),
    onSelect: pickPlayer,
    onMap: pickMap,
    rating: true,
    // Every map: the tactical roles. One map: that map's positions, which is
    // what the store names a player's role on a single map.
    roleOptions: (side, map) =>
      map
        ? positionRoleOptions(side, map).map((r) => r.label)
        : (side === 'CT' ? CT_TACTICAL : T_TACTICAL).map((r) => r.label),
    statsOf: (id, map) => statsByMap.get(map || '')?.get(id) || null,
    onMapFilter: (map) => void loadPlayerStats(map),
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

  /** The cheapest plan that includes the scout, read off the catalogue. */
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

  function selectedPlayer() {
    return players.find((p) => p.id === state.playerId) || null;
  }

  /** Library demos this player appears in, newest first. */
  function playerDemos(id) {
    const out = [];
    for (const demo of payload?.demos || []) {
      const seat = (demo.players || []).find((p) => p.id === id);
      const team = seat?.team === 1 ? 1 : seat?.team === 2 ? 2 : 0;
      if (!team) continue;
      out.push({
        id: demo.id,
        map: demo.map || '',
        team: (team === 1 ? demo.name1 : demo.name2) || 'Unknown',
        opponent: (team === 1 ? demo.name2 : demo.name1) || 'Unknown',
        uploadedAt: demo.uploadedAt || 0
      });
    }
    return out.sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));
  }

  /** The picked player's matches on the picked map, inside the list's period. */
  function matches() {
    if (!state.playerId || !state.mapCode) return [];
    const from = browser.periodFrom();
    return playerDemos(state.playerId).filter((d) => d.map === state.mapCode && (!from || d.uploadedAt >= from));
  }

  function includedMatches() {
    return matches().filter((d) => !state.excluded.has(d.id));
  }

  function matchLabel(d) {
    const when = shortDate(d.uploadedAt);
    return `${d.team} vs ${d.opponent}${when ? ` (${when})` : ''}`;
  }

  function canGenerate() {
    return (
      !locked() &&
      !state.busy &&
      Boolean(state.playerId && state.mapCode && state.destTeamId) &&
      includedMatches().length > 0 &&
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
        ? `Player scout is available on ${escapeHtml(plan)}.`
        : 'Player scout is not available on your plan.'
    }</div>`;
  }

  /**
   * Every player with their games, for the browser's rows and hover cards. The
   * rank filter reads the team they played for last.
   */
  function playerEntities() {
    const byId = new Map(players.map((p) => [p.id, { key: p.id, name: p.name, rankName: '', games: [], last: -1 }]));
    for (const demo of payload?.demos || []) {
      const seen = new Set();
      for (const seat of demo.players || []) {
        if (!seat?.id || seen.has(seat.id) || !(seat.team === 1 || seat.team === 2)) continue;
        seen.add(seat.id);
        const e = byId.get(seat.id);
        if (!e) continue;
        e.games.push(gameFor(demo, seat.team));
        const when = Number(demo.uploadedAt) || 0;
        if (when >= e.last) {
          e.last = when;
          e.rankName = (seat.team === 1 ? demo.name1 : demo.name2) || '';
        }
      }
    }
    return [...byId.values()];
  }

  /** The list's search field. */
  function playerSearchHtml() {
    return `<input type="search" class="site-input" id="ps-player-search" placeholder="Search players"
      spellcheck="false" autocomplete="off" aria-label="Search players" />`;
  }

  function noPlayersHtml() {
    return `<p class="lib-empty">No players found</p>`;
  }

  /** Under the map cards: too few matches on the picked map. */
  function mapWarnHtml() {
    const n = state.mapCode ? matches().length : 0;
    return state.mapCode && n < PLAYER_MIN_MATCHES
      ? `<p class="an-warn">Only ${n} ${n === 1 ? 'match' : 'matches'} on this map. At least ${PLAYER_MIN_MATCHES} are recommended.</p>`
      : '';
  }

  // ---- the panel's steps: drop-downs ---------------------------------------

  /** The picked map's matches: all of them are in until unticked. */
  function matchesMenuHtml() {
    const list = matches();
    const on = list.filter((d) => !state.excluded.has(d.id)).length;
    const rows = [
      stepOptionHtml({ attrs: 'data-ps-match-all', checked: on === list.length, label: 'All', all: true }),
      ...list.map((d) =>
        stepOptionHtml({
          attrs: `data-ps-match="${escapeHtml(d.id)}"`,
          checked: !state.excluded.has(d.id),
          label: `${crestHtml(d.team, teamCrestKey(d.team), escapeHtml)}<span class="as-dd-name">${escapeHtml(
            d.team
          )}</span><span class="as-dd-vs">vs</span>${crestHtml(d.opponent, teamCrestKey(d.opponent), escapeHtml)}<span class="as-dd-name">${escapeHtml(
            d.opponent
          )}</span>`,
          title: escapeHtml(`${d.team} vs ${d.opponent}`),
          meta: escapeHtml(shortDate(d.uploadedAt))
        })
      )
    ].join('');
    return stepMenuHtml({ key: 'matches', kind: 'matches', label: 'Matches', count: `${on} of ${list.length}`, rows });
  }

  function reportSelectHtml() {
    return stepPickHtml({
      key: 'report',
      kind: 'team-docs',
      attrs: 'data-ps-mode',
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
          stepOptionHtml({ attrs: `data-ps-cat-all="${escapeHtml(group)}"`, checked: on === list.length, label: 'All', all: true }),
          ...list.map((c) =>
            stepOptionHtml({ attrs: `data-ps-cat="${escapeHtml(c.key)}"`, checked: picked.has(c.key), label: escapeHtml(c.label) })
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

  function destHtml() {
    if (myTeams === null) {
      return `<p class="an-muted as-setup-note">${myTeamsError ? escapeHtml(myTeamsError) : 'Loading your teams…'}</p>`;
    }
    if (!myTeams.length) return `<p class="an-muted as-setup-note">You are not in a team.</p>`;
    return stepPickHtml({
      key: 'dest',
      kind: 'team',
      attrs: 'data-ps-dest',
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
    if (!state.playerId || !state.mapCode) return '';
    return `<div class="as-setup as-controls">
      <div class="rp-fbox">${matchesMenuHtml()}</div>
      <div class="rp-fbox">${reportSelectHtml()}${categoryMenusHtml()}</div>
      <div class="rp-fbox">${destHtml()}</div>
      <div class="as-go">
        <button type="button" class="btn primary as-go-btn" data-ps-generate ${canGenerate() ? '' : 'disabled'}>${
          state.busy ? 'Analyzing…' : 'Analyze and save'
        }</button>
        ${allowanceHtml()}
      </div>
      ${statusHtml()}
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
          <button type="button" class="btn btn-sm" data-ps-retry>Retry</button>`
          : spinnerHtml('Loading players…')
      );
      return;
    }
    if (!players.length) {
      showStatus(`<p class="view-empty">No players in the library yet.</p>`);
      return;
    }
    statusEl.hidden = true;
    statusEl.innerHTML = '';
    browser.el.hidden = false;
    browser.select(state.playerId, state.mapCode);
    // The panel: the player's maps (the browser's), then the steps for the map.
    browser.setDetailBody(
      state.playerId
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

  function setProgress(text) {
    state.progress = text;
    renderProgress();
  }

  // ---- generate -----------------------------------------------------------

  async function generate() {
    if (!canGenerate()) return;
    const player = selectedPlayer();
    const dest = (myTeams || []).find((t) => t.id === state.destTeamId);
    if (!player || !dest) return;

    state.busy = true;
    state.progress = 'Checking the allowance…';
    state.outcome = '';
    state.outcomeMsg = '';
    render();

    // Spend the use here, not when the panel opens: picking a player and
    // reading the match list is free, running the report is what costs. A
    // refusal puts the shared upgrade dialog up and nothing is scanned. Re-read
    // /api/me either way, so the badge above shows what is actually left,
    // including what a teammate spent while this page was open.
    const granted = await useMeteredFeature(CAP.ANALYTICS_ANTISTRAT);
    await ent()?.refresh?.();
    if (!granted) {
      state.busy = false;
      state.progress = '';
      render();
      return;
    }

    setProgress('Preparing scan…');

    const included = includedMatches();
    const mode = state.mode;
    const mapName = MAPS[state.mapCode]?.name || state.mapCode;
    const title =
      mode === 'summary'
        ? `Summary: ${player.name} on ${mapName}`
        : mode === 'internal'
          ? `Internal: ${player.name} on ${mapName}`
          : `Player: ${player.name} on ${mapName}`;
    const categories = [...state.cats[mode]];
    try {
      // The picker runs on the catalogue, which carries no rounds. Fetch them
      // now, scoped to the matches this run actually covers. The internal
      // report always fetches its own: it prints ratings, and those need the
      // whole rating bundle or they are quietly a different number.
      let scanPayload = payload;
      if (payload?.identityOnly || mode === 'internal') {
        setProgress('Loading rounds for these matches…');
        scanPayload = await getStatsPayload(
          included.map((d) => d.id),
          {
            // Round-library tags name what the team ran; roles name the four
            // bodies around him.
            columns: mode === 'internal' ? INTERNAL_COLUMNS : ['roundLibrary', 'roles'],
            onProgress: (p) => setProgress(statsProgressLabel(p))
          }
        );
      }
      const results = await runPlayerScan({
        payload: scanPayload,
        playerId: state.playerId,
        mapCode: state.mapCode,
        demoIds: included.map((d) => d.id),
        keepRounds: mode !== 'detailed',
        onProgress: (done, total) => setProgress(`Scanning round ${done} of ${total}…`)
      });

      if (mode !== 'detailed') {
        let html;
        if (mode === 'summary') {
          setProgress('Writing the summary…');
          const report = buildPlayerSummaryReport({ results, mapCode: state.mapCode });
          html = buildPlayerSummaryDocHtml({ mapCode: state.mapCode, categories, report }, escapeHtml);
        } else {
          const coached = await coachRounds({
            files: playerCoachFiles(results),
            mapCode: state.mapCode,
            network: results.extract.network,
            onProgress: (done, total) => setProgress(`Coaching round ${done} of ${total}…`)
          });
          setProgress('Writing the report…');
          const report = buildPlayerInternalReport({
            results,
            payload: scanPayload,
            coached,
            mapCode: state.mapCode
          });
          html = buildPlayerInternalDocHtml({ mapCode: state.mapCode, categories, report }, escapeHtml);
        }
        await saveTeamDocument(dest.id, { title, html });
        state.outcome = 'ok';
        state.outcomeMsg = `Saved "${title}" to ${dest.name}. ${results.rounds} rounds scanned.`;
        state.busy = false;
        state.progress = '';
        render();
        return;
      }

      // Second pass: the rounds the scan picked out, written the way a
      // strategy is written. Its failure is not the report's failure.
      let notes = new Map();
      let utilityNote = '';
      const picks = notePicks(results);
      if (picks.length) {
        setProgress('Writing strategies…');
        const written = await writeScoutNotes({
          mapCode: state.mapCode,
          playerId: state.playerId,
          playerName: results.playerName,
          teamId: dest.id,
          picks,
          onProgress: setProgress
        }).catch((err) => ({
          notes: new Map(),
          utilityError: formatApiError(err).message || String(err)
        }));
        notes = written.notes || new Map();
        if (written.utilityError) {
          utilityNote = `Utility is not linked in this report: ${written.utilityError}`;
        } else if (written.utilityDropped) {
          utilityNote = `${written.utilityDropped} throws did not fit the utility archive and are unlinked.`;
        }
      }

      setProgress('Writing document…');
      await saveTeamDocument(dest.id, {
        title,
        html: buildPlayerDocHtml(
          {
            playerName: results.playerName,
            playerId: state.playerId,
            teamName: results.teamName,
            mapCode: state.mapCode,
            roles: results.roles,
            mates: results.mates,
            matches: included.map((d) => ({ label: matchLabel(d) })),
            categories,
            results,
            notes,
            utilityNote
          },
          escapeHtml
        )
      });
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

  // ---- events -------------------------------------------------------------

  /** A row picked in the list (or '' from the panel's close). */
  function pickPlayer(id) {
    if (id === state.playerId) return;
    state.playerId = id;
    state.mapCode = '';
    state.excluded.clear();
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
    if (t.matches('[data-ps-mode]')) {
      if (state.busy) {
        t.value = state.mode;
        return;
      }
      state.mode = MODE_CATALOGUE[t.value] ? t.value : 'detailed';
      state.outcome = '';
      render();
      return;
    }
    if (t.matches('[data-ps-match-all]')) {
      const list = matches();
      const allOn = list.every((d) => !state.excluded.has(d.id));
      for (const d of list) {
        if (allOn) state.excluded.add(d.id);
        else state.excluded.delete(d.id);
      }
      render();
      return;
    }
    if (t.matches('[data-ps-cat-all]')) {
      const group = t.dataset.psCatAll;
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
    const match = t.closest('[data-ps-match]');
    if (match) {
      const id = match.dataset.psMatch;
      if (match.checked) state.excluded.delete(id);
      else state.excluded.add(id);
      render();
      return;
    }
    const cat = t.closest('[data-ps-cat]');
    if (cat) {
      const key = cat.dataset.psCat;
      if (cat.checked) state.cats[state.mode].add(key);
      else state.cats[state.mode].delete(key);
      render();
      return;
    }
    if (t.matches('[data-ps-dest]')) {
      state.destTeamId = t.value || '';
      render();
    }
  });

  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-ps-retry]')) {
      void load(null);
      return;
    }
    if (e.target.closest('[data-ps-generate]')) void generate();
  });

  // ---- load ---------------------------------------------------------------

  /**
   * Ratings and roles for the list, a few fields per player, over every map
   * ('') or one. On one map the store's role is the map position (posT /
   * posCT, "A Lurk", "B Cave"); over every map it is the tactical role. The
   * store answers 503 while it builds; ask again shortly rather than leaving
   * the columns empty.
   * @param {string} [map]
   */
  async function loadPlayerStats(map = '') {
    if (destroyed || statsLoading.has(map) || statsByMap.has(map)) return;
    statsLoading.add(map);
    clearTimeout(statsTimers.get(map));
    try {
      const res = await fetchAggregate(
        { roles: true, ...(map ? { maps: [map] } : {}) },
        { tables: 'players', fields: 'rating,ratingT,ratingCT,roleT,roleCT,posT,posCT,opkRate,opatt,openKills,openDeaths' }
      );
      if (destroyed) return;
      const num = (v) => (Number.isFinite(v) ? v : null);
      statsByMap.set(
        map,
        new Map(
          (res?.players || [])
            .filter((p) => p?.id)
            .map((p) => [
              p.id,
              {
                rating: num(p.rating),
                ratingT: num(p.ratingT),
                ratingCT: num(p.ratingCT),
                roleT: (map && p.posT) || p.roleT || '',
                roleCT: (map && p.posCT) || p.roleCT || '',
                // No opening duel at all is no rate, not 0%.
                opkRate: (p.openKills || 0) + (p.openDeaths || 0) > 0 ? num(p.opkRate) : null,
                opatt: num(p.opatt)
              }
            ])
        )
      );
      if (payload) browser.statsChanged();
    } catch (err) {
      // Only "still building" (or a dropped connection) is worth a retry; a
      // refusal stays a refusal and the columns stay empty.
      const status = Number(err?.status) || 0;
      const tries = statsTries.get(map) || 0;
      if (!destroyed && (status === 503 || !status) && tries < 36) {
        statsTries.set(map, tries + 1);
        statsTimers.set(map, setTimeout(() => void loadPlayerStats(map), 5000));
      }
    } finally {
      statsLoading.delete(map);
    }
  }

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
   * The roster catalogue in the shape the picker already reads. Identity only,
   * and `rounds` is deliberately empty: `identityOnly` marks it so generate()
   * knows to fetch the real rounds for the demos it is about to scan.
   */
  function catalogFromRoster(roster) {
    const rosterPlayers = roster?.players || [];
    const demos = (roster?.demos || []).map((d) => {
      const seats = [];
      const pairs = d.p || [];
      for (let i = 0; i < pairs.length; i += 2) {
        const p = rosterPlayers[pairs[i]];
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
    players = payload ? listPlayers(payload) : [];
    if (state.playerId && !players.some((p) => p.id === state.playerId)) {
      state.playerId = '';
      state.mapCode = '';
      state.excluded.clear();
    }
    browser.setEntities(playerEntities());
    render();
    ensureMyTeams();
    void loadPlayerStats();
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
    showStatus(spinnerHtml('Loading players…'));
    try {
      // The roster catalogue, NOT the library's stats payload: this step picks
      // a player and then a match, and all of that is identity.
      const roster = await fetchRoster();
      if (token !== loadToken) return;
      applyPayload(catalogFromRoster(roster));
    } catch (err) {
      if (token !== loadToken) return;
      loadError = formatApiError(err).message || 'Could not load players.';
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
      destroyed = true;
      for (const t of statsTimers.values()) clearTimeout(t);
      browser.destroy();
      el.remove();
    }
  };
}
