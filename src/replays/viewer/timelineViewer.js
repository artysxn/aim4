// ---------------------------------------------------------------------------
// replays/viewer/timelineViewer.js
// One round on screen at a time. Round chips + a single scrub timeline sit
// over the bottom of the stage (higher z). Full tick data is loaded for the
// active round only; switching rounds loads that round's data next. Cached
// rounds stay in memory until the viewer closes.
// ---------------------------------------------------------------------------

import {
  NOTE_MAX,
  apiBase,
  countDemoView,
  fetchDemo3d,
  fetchPlaylists,
  fetchRoundMeta,
  fetchRoundPacks,
  fetchTeams,
  fetchZones,
  markTeamAutocoachDemo,
  saveRoundNotes,
  savePlaylist,
  fetchStats
} from '../api.js';
import { fetchRoster } from '../api.js';
import { demosForPlayer } from '../shared/rosterQuery.js';
import { teamNameKey } from '../shared/statsMath.js';
import { showUpgradeDialog, useMeteredFeature } from '../../lib/meteredFeature.js';
import { getEntitlements } from '../../lib/entitlements.js';
import { CAP } from '../../../shared/entitlements/keys.js';
import { aggregatePlayers, allRows, indexMaps } from '../shared/statsMath.js';
import {
  PLAYER_COLUMNS_WITH_DUELS,
  PLAYER_FIXED_BASE,
  attachTips,
  bindStatsHScroll,
  statsTableHtml
} from '../stats/statsTables.js';
import { RadarRenderer, SIDE_COLORS } from './radarRenderer.js';
import { Playback, RoundSequence } from './playback.js';
import { canSpectateSlot, specKeyForSeat } from './view3dFollow.js';
import { clockAt, formatClock, timingFor, totalSeconds, ROUND_SECONDS } from './roundClock.js';
import { economyLabel, winningSide } from '../shared/roundId.js';
import { iconImgHtml, iconSrc, inventoryAt } from './equipmentIcons.js';
import { DRAW_COLORS, DrawingLayer } from './drawing.js';
import { analyseRound, coachSampleStride, flagToNote } from '../coach/coach.js';
import { loadCoachSmokes } from '../coach/coachSmokes.js';
import { explainRoundLines } from '../rounds/roundExplain.js';
import { phaseBounds } from '../coach/roundPhases.js';
import {
  buildZonePresence,
  computeZonePaint,
  createConeCaster,
  createZoneVisionCache,
  hasControlField,
  prepareControlField,
  resetZoneVisionCache
} from '../zones/zoneOverlay.js';
import { mapControlSeriesSteps } from '../zones/mapControl.js';
import { RADAR_SIZE, worldToRadar } from './mapCalibration.js';
import helmetSvg from '../../icons/helmet.svg?url';
import kevlarSvg from '../../icons/kevlar.svg?url';
import nokevlarSvg from '../../icons/nokevlar.svg?url';
import { createGifCreator } from '../gif/gifCreator.js';
import { grenadeWords } from '../gif/gifSetpos.js';
import { makeUtilityPreviews, utilityWindows } from '../gif/utilityPreviews.js';
import { commsSidebarHtml, commsSidebarKey, createCommsController } from './commsOverlay.js';
import { createSimilarRounds } from './similarRounds.js';
import { desktopApp } from '../../site/desktopApp.js';
import { createPovVision, povDuelOverlay, povZonePaint } from './teamPov.js';
import { rememberRound } from '../../site/homeView.js';
import { createDuelOverlay } from '../duels/duelOverlay.js';
import { createDuelScanner, scanTickFor } from '../duels/duelScanner.js';
import {
  addRoundDuels,
  createDuelStats,
  summarizeDuelStats
} from '../duels/duelStats.js';
import { spinnerHtml } from '../../lib/spinner.js';
import { createRangeSlider } from '../../lib/rangeSlider.js';
import { getStatsPayload } from '../statsCache.js';
import { resolveSeats, saveStrategyFromRound, sidePlayers } from '../strategy/addStrategy.js';
import { eyeReady, writeNotesWithEye } from '../eye/eyeStrategyNotes.js';
import { enqueueEyeJob } from '../eye/eyeJobs.js';
import { publicOrigin } from '../../site/publicOrigin.js';
import { viewerHref, writeViewerLink } from '../shared/viewerLink.js';
import { nadeMarkColor } from '../strategy/utilityImport.js';
import { ROLE_SCAN_ROUNDS } from '../strategy/roundRoles.js';
import { cs3dMap } from '../../../shared/cs3d/maps.js';
import { buildFailureReport, copyText } from './view3dErrors.js';
import { soleDemoId } from '../shared/roundId.js';
import headshotIcon from '../../icons/headshot.png';
import { icon as dsIcon } from '../../ui/icons.js';
import { createSettings3d, CAMERAS } from './settings3d.js';
import { sharedSettings } from '../../core/SettingsManager.js';
import { createViewerKeys, primeLayout, KEY_ACTIONS } from './viewerKeys.js';
import {
  cutIndexAt,
  cutKind,
  cutTotals,
  nextCut,
  playerSlotIn,
  roundCuts,
  stepCutRound
} from '../shared/killCuts.js';
import { cutsPickerHtml, cutsTeams } from './killCutsPicker.js';

const SPEEDS = [0.25, 0.5, 1, 2, 4];
/** Seconds the two transport skip buttons jump. */
const SKIP_SECONDS = 10;
const MIN_ZOOM = 1;
const MAX_ZOOM = 5;
/** Mild map zoom when jumping to a coach mistake. */
const COACH_FOCUS_ZOOM = 2.15;
/** View travel duration (ms). Quick, but ease-out so it does not feel snapped. */
const COACH_FOCUS_MS = 300;

/** Same lists as the team stratbook. */
const STRAT_ECONOMY = ['Pistol', 'Full buy', 'Full buy + AWP', 'Antiforce', 'Force', 'Eco'];
const STRAT_SETPOS_KEY = 'aim4.strat.setposInNotes';
const STRAT_PREVIEWS_KEY = 'aim4.strat.utilityPreviews';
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

export function createTimelineViewer({
  store,
  rounds,
  escapeHtml,
  onRound,
  statsDemoId = '',
  coachTeamId = '',
  coachForceSide = 0,
  coachAutoEnable = false,
  /** When set, coach notes are generated for the team but only this player is shown. */
  coachReviewPlayerId = '',
  /** `{ tick, zoom, panX, panY }` from a shared moment link, or null. */
  startAt = null,
  /**
   * `{ who: { id, steamId, name }, kind: 'kills'|'deaths' }` from the skull
   * button on a match row: open on that player's kills or deaths only.
   */
  startCuts = null,
  /** Closes the viewer. The back arrow lives in this view's own side panel. */
  onBack = null,
  /**
   * Keep round + tick in the address bar (the shareable moment). Off when the
   * viewer is embedded in another page, whose URL is not the viewer's.
   */
  syncUrl = true,
  /** Called with `{ index, file, tick }` as the playhead moves. */
  onTick = null
}) {
  /**
   * True when the viewer was opened from the team's Autocoach page.
   *
   * The ok / x marks belong to that review: they are a team's record of which
   * flagged moments have been accepted and which were dismissed, and the team
   * page tallies them per player. Opening the same demo from the Demo Manager
   * is not that review, so the marks are neither shown nor settable there -
   * a stray red cross on someone else's library round says nothing useful and
   * would land in the team's tally if it could be clicked.
   */
  const teamReview = Boolean(coachTeamId);

  /**
   * The demo whose voice comms these rounds belong to.
   *
   * Not statsDemoId: that one deliberately marks a WHOLE unspliced match,
   * because the live scoreboard and Coach are wrong without every round. Comms
   * have no such requirement — ticks are absolute within a demo, so one round
   * opened from a share link aligns to the same recording the full match does.
   * All that is actually needed is that the rounds come from ONE demo, which
   * their file names say: every modern round carries a `~<demoId>` suffix.
   * A playlist spanning several demos has no answer here, and gets no button.
   */
  const commsDemoId = statsDemoId || soleDemoId(rounds);

  /**
   * Similar Rounds scans the map on the PC's own threads, in the desktop
   * app's server, so the button exists only inside the app.
   */
  const similarAvailable = Boolean(desktopApp());

  // Every key the viewer answers to, as the player has bound them (viewerKeys.js).
  const vkeys = createViewerKeys(sharedSettings());
  const SPECTATE_IDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 0].map((n) => `spectate${n}`);
  /** The F1 list: the bound keys, then the mouse. */
  function keysLegendHtml() {
    const row = (k, a) => `<span class="rv-keys-key">${escapeHtml(k)}</span><span class="rv-keys-action">${escapeHtml(a)}</span>`;
    const rows = [];
    for (const a of KEY_ACTIONS) {
      if (a.group === 'roam' || a.group === 'spectate') continue;
      rows.push(row(vkeys.hint(a.id), a.id === 'keys' ? 'Show / hide this list' : a.label));
    }
    const spec = SPECTATE_IDS.map((id) => vkeys.label(id));
    const asDefault = SPECTATE_IDS.every((id) => !vkeys.changed(id));
    rows.push(row(asDefault ? '1-5 6-0' : spec.join(' '), '3D spectate'));
    rows.push(row('Scroll', 'Zoom'));
    rows.push(row('Mouse3', 'Pan'));
    rows.push(row('Mouse2', '2D draw'));
    rows.push(row('Click', '3D next player'));
    rows.push(row('Right click', '3D previous player'));
    rows.push(row('Hold right', '3D free roam: look and move'));
    return rows.join('');
  }

  const el = document.createElement('div');
  el.className = 'rv-timeline';
  // The white source PNG is tinted with mask-image, so the kill feed can pick
  // the colour rather than shipping one baked-in version of the icon.
  el.style.setProperty('--rv-hs-icon', `url("${headshotIcon}")`);
  el.innerHTML = `
    <aside class="rv-side" id="rv-side">
      <div class="rv-side-head">
        <button type="button" class="rv-back" id="rv-side-back" aria-label="Back">${dsIcon('arrow-back')}</button>
        <span class="rv-side-title">Viewer</span>
        <button type="button" class="rv-side-toggle" id="rv-side-toggle"
          aria-label="Hide panel" title="Hide panel">${dsIcon('panel-close')}</button>
      </div>
      <div class="rv-side-body">
        <aside class="rv-charts" id="rv-charts" hidden>
          <section class="rv-wingraph" id="rv-wingraph">
            <div class="rv-wingraph-head">
              <span class="rv-sec-title">Predicted Winrate</span>
              <span class="rv-sec-val">
                <span class="rv-wingraph-label t" id="rv-wingraph-t">-</span>
                <span class="rv-wingraph-label ct" id="rv-wingraph-ct">-</span>
              </span>
            </div>
            <canvas class="rv-wingraph-canvas" id="rv-wingraph-canvas"></canvas>
            <div class="rv-wingraph-tip" id="rv-wingraph-tip" hidden></div>
          </section>
          <section class="rv-mapgraph">
            <div class="rv-wingraph-head">
              <span class="rv-sec-title">Map control %</span>
              <span class="rv-sec-val">
                <span class="rv-wingraph-label ct" id="rv-mapgraph-ct">CT</span>
                <span class="rv-wingraph-label neu" id="rv-mapgraph-neu">-</span>
                <span class="rv-wingraph-label t" id="rv-mapgraph-t">T</span>
              </span>
            </div>
            <canvas class="rv-wingraph-canvas" id="rv-mapgraph-canvas"></canvas>
            <div class="rv-wingraph-tip" id="rv-mapgraph-tip" hidden></div>
          </section>
        </aside>
        <aside class="rv-coach-pick" id="rv-coach-pick" hidden>
          <div class="rv-coach-pick-head">
            <span class="rv-coach-pick-title" id="rv-coach-pick-title">Coach which team?</span>
            <button type="button" class="rp-btn-icon" id="rv-coach-pick-close" title="Cancel" aria-label="Cancel">${dsIcon('close', { size: 16 })}</button>
          </div>
          <div id="rv-coach-pick-teams">
            <p class="rv-coach-pick-hint">Mistakes are noted for one side only.</p>
            <button type="button" class="rv-coach-pick-team" data-team="1" id="rv-coach-pick-t1">Team 1</button>
            <button type="button" class="rv-coach-pick-team" data-team="2" id="rv-coach-pick-t2">Team 2</button>
          </div>
          <div id="rv-coach-pick-players" hidden>
            <p class="rv-coach-pick-hint">Watch mistakes for</p>
            <div class="rv-coach-pick-player-list" id="rv-coach-pick-player-list"></div>
            <div class="rv-coach-pick-actions">
              <button type="button" class="btn btn-sm" id="rv-coach-pick-back">Back</button>
              <button type="button" class="btn btn-sm" id="rv-coach-pick-all">All</button>
              <button type="button" class="btn btn-sm primary" id="rv-coach-pick-go">Continue</button>
            </div>
          </div>
        </aside>
      </div>
      <div class="rv-side-dock" id="rv-side-dock">
        <aside class="rv-note-dock" id="rv-note-panel" hidden>
          <div class="rv-note-head" id="rv-note-head-list" hidden>
            <span class="rv-note-stamp">Notes</span>
            <button type="button" class="rp-btn-icon" id="rv-note-add" title="New note" aria-label="New note">${dsIcon('add', { size: 16 })}</button>
            <button type="button" class="rp-btn-icon rv-note-close" id="rv-note-close-list" title="Close" aria-label="Close">${dsIcon('close', { size: 16 })}</button>
          </div>
          <div class="rv-note-list" id="rv-note-list" hidden></div>
          <div class="rv-note-editor" id="rv-note-editor">
            <div class="rv-note-head">
              <button type="button" class="rp-btn-icon" id="rv-note-prev" title="Previous note" aria-label="Previous note">${dsIcon('chevron-left', { size: 18 })}</button>
              <span class="rv-note-stamp" id="rv-note-stamp">00:00</span>
              <span class="rv-note-pos" id="rv-note-pos"></span>
              <span class="rv-note-marks" id="rv-note-marks" hidden>
                <button type="button" class="rv-note-mark-btn ok" id="rv-note-mark-ok"
                  title="Accept this note" aria-label="Accept this note">${dsIcon('check', { size: 16 })}</button>
                <button type="button" class="rv-note-mark-btn x" id="rv-note-mark-x"
                  title="Dismiss this note" aria-label="Dismiss this note">${dsIcon('close', { size: 16 })}</button>
              </span>
              <button type="button" class="rp-btn-icon" id="rv-note-next" title="Next note" aria-label="Next note">${dsIcon('chevron-right', { size: 18 })}</button>
              <button type="button" class="rp-btn-icon" id="rv-note-add-edit" title="New note" aria-label="New note">${dsIcon('add', { size: 16 })}</button>
              <button type="button" class="rp-btn-icon rv-note-close" id="rv-note-close" title="Close" aria-label="Close">${dsIcon('close', { size: 16 })}</button>
            </div>
            <textarea id="rv-note-text" maxlength="${NOTE_MAX}" rows="6"
              placeholder="What happens here?"></textarea>
            <div class="rv-popover-foot">
              <span class="rv-note-count" id="rv-note-count">0 / ${NOTE_MAX}</span>
              <span class="rv-popover-msg" id="rv-note-msg"></span>
            </div>
          </div>
        </aside>
        <div class="rv-popover" id="rv-playlist-panel" hidden>
          <div class="rv-pop-head">
            <span class="rv-pop-ic" data-pop-ic="playlists">${dsIcon('bookmark-add', { size: 18 })}</span>
            <span class="rv-pop-ic" data-pop-ic="strategy" hidden>${dsIcon('team-strategies', { size: 18 })}</span>
            <span class="rv-pop-title" id="rv-playlist-label">Playlists</span>
            <button type="button" class="rv-pop-act" id="rv-strat-back" hidden title="Back to playlists" aria-label="Back to playlists">${dsIcon('arrow-back', { size: 18 })}</button>
          </div>
          <div class="rv-playlist-browse" id="rv-playlist-browse">
            <div class="rv-playlist-list" id="rv-playlist-list"></div>
            <div class="rv-popover-foot rv-playlist-foot">
              <div class="rv-playlist-newbox">
                <input type="text" id="rv-playlist-new" class="rv-pop-input" maxlength="60" placeholder="New playlist" aria-label="New playlist name" />
                <button type="button" class="rv-playlist-gear" id="rv-playlist-gear"
                  title="Who can see this playlist" aria-label="Who can see this playlist"
                  aria-expanded="false" aria-haspopup="true" aria-controls="rv-playlist-scope-menu">
                  ${dsIcon('settings')}
                </button>
                <div class="rv-playlist-scope-menu" id="rv-playlist-scope-menu" hidden role="listbox" aria-label="Playlist visibility">
                  <div class="rv-az-seg">
                    <button type="button" class="rv-az-seg-btn active" data-playlist-scope="private" role="option" aria-selected="true">Private</button>
                    <button type="button" class="rv-az-seg-btn" data-playlist-scope="team" role="option" aria-selected="false">Team</button>
                  </div>
                </div>
              </div>
              <button type="button" class="rv-pop-act rv-playlist-add" id="rv-playlist-add" title="Create playlist" aria-label="Create playlist">
                ${dsIcon('add', { size: 18 })}
              </button>
            </div>
            <button type="button" class="rv-pop-btn" id="rv-playlist-strategy">
              ${dsIcon('team-strategies', { size: 18 })}
              <span>Add strategy</span>
            </button>
          </div>
          <div class="rv-strat-form" id="rv-strat-form" hidden>
            <div class="rv-strat-top">
              <input type="text" id="rv-strat-name" class="rv-pop-input" maxlength="120" placeholder="Name" aria-label="Strategy name" />
              <div class="rp-seg rp-seg-side rv-strat-side" role="group" aria-label="Side">
                <button type="button" class="rp-seg-btn active" data-strat-side="T" aria-pressed="true" aria-label="T" title="T">
                  <img src="/icons/icon_t.png" alt="" width="16" height="16" draggable="false" />
                </button>
                <button type="button" class="rp-seg-btn" data-strat-side="CT" aria-pressed="false" aria-label="CT" title="CT">
                  <img src="/icons/icon_ct.png" alt="" width="16" height="16" draggable="false" />
                </button>
              </div>
            </div>
            <label class="rv-pop-field">${dsIcon('buy', { size: 18 })}<select class="rv-pop-select" id="rv-strat-econ" aria-label="Economy type"></select></label>
            <label class="rv-pop-field">${dsIcon('category', { size: 18 })}<select class="rv-pop-select" id="rv-strat-call" aria-label="Call type"></select></label>
            <div class="rv-strat-window">
              <div class="rv-strat-range" id="rv-strat-range"></div>
              <div class="rv-strat-range-read" id="rv-strat-range-read"></div>
            </div>
            <label class="rv-pop-opt" title="Write each grenade's setpos and setang into the notes instead of a link">
              <input type="checkbox" id="rv-strat-setpos" />${dsIcon('team-positions', { size: 18 })}<span>Setpos in notes</span>
            </label>
            <label class="rv-pop-opt" title="Make a clip of each player's grenades and link it from their note">
              <input type="checkbox" id="rv-strat-previews" />${dsIcon('team-utility-archive', { size: 18 })}<span>Utility previews</span>
            </label>
            <div class="rv-strat-previews" id="rv-strat-preview-list" hidden></div>
            <button type="button" class="rv-pop-btn rv-strat-confirm" id="rv-strat-confirm">
              ${dsIcon('team-strategies', { size: 18 })}
              <span>Save strategy</span>
            </button>
          </div>
          <span class="rv-popover-msg" id="rv-playlist-msg"></span>
        </div>
        <div class="rv-popover rv-cuts-panel" id="rv-cuts-panel" hidden>
          <div class="rv-pop-head">
            <span class="rv-pop-ic">${dsIcon('player-cuts', { size: 18 })}</span>
            <span class="rv-pop-title">Kills and deaths</span>
          </div>
          <div id="rv-cuts-pick"></div>
          <div class="rv-popover-foot">
            <span class="rv-popover-msg" id="rv-cuts-msg"></span>
            <button type="button" class="rv-pop-btn is-inline" id="rv-cuts-clear" hidden>
              ${dsIcon('close', { size: 16 })}<span>All rounds</span>
            </button>
          </div>
        </div>
        <div class="rv-popover rv-gif-panel" id="rv-gif-panel" hidden></div>
      </div>
      <div class="rv-tools" id="rv-tools">
        <button type="button" class="rv-tool" id="rv-zones"
          title="Map positions: active / controlled / contested">${dsIcon('zone')}</button>
        <button type="button" class="rv-tool" id="rv-coach" title="Coach: mistake notes for one team" ${
          statsDemoId ? '' : 'hidden'
        }>${dsIcon('team-autocoach')}</button>
        <button type="button" class="rv-tool" id="rv-bookmark" title="Save to a playlist">${dsIcon('bookmark-add')}</button>
        <button type="button" class="rv-tool" id="rv-gif" title="Create visual note">${dsIcon('add-photo')}</button>
        <button type="button" class="rv-tool" id="rv-note" title="Notes">${dsIcon('comment')}</button>
        <button type="button" class="rv-tool" id="rv-cuts" title="One player's kills or deaths">${dsIcon('player-cuts')}</button>
        <!-- Always in the bar. It is one of the nine tools, and a tool that
             comes and goes leaves a hole where the user learned a button was;
             when 3D is not available for a demo it says so instead. -->
        <button type="button" class="rv-tool rv-tool-3d" id="rv-toggle3d" title="Switch to 3D"
          ><span class="rv-3d-icon" id="rv-3d-icon">${dsIcon('3d')}</span
          ><span class="rv-3d-note" id="rv-3d-note" hidden></span></button>
        <!-- Starts inactive to match chartOn: the tiers that hold the chart
             outright switch it on below, and syncWinChart lights the button
             when they do. Hardcoding active here left every other tier with
             a lit button and no panel. -->
        <button type="button" class="rv-tool" id="rv-chart" title="Win chance chart">${dsIcon('performance')}</button>
        <button type="button" class="rv-tool" id="rv-similar" title="Similar rounds" ${
          similarAvailable ? '' : 'hidden'
        }>${dsIcon('pattern-inspector')}</button>
        <button type="button" class="rv-tool" id="rv-duels"
          title="Duel stats: xK beside fighters; hover a player or line for win %">${dsIcon('opening')}</button>
        <button type="button" class="rv-tool" id="rv-pov"
          title="Team POV: one team's map control and only the enemies they can see">${dsIcon('eye')}</button>
        <button type="button" class="rv-tool" id="rv-comms" title="Voice comms" ${
          commsDemoId ? '' : 'hidden'
        }>${dsIcon('team-comms')}</button>
      </div>
    </aside>
    <button type="button" class="rv-side-show" id="rv-side-show"
      aria-label="Show panel" title="Show panel" hidden>${dsIcon('panel-open')}</button>
    <div class="rv-main">
      <div class="rv-stage">
        <div class="rv-map">
          <canvas class="rv-canvas" id="rv-canvas"></canvas>
          <!-- 3D has no room above a player's head for a caption, so comms
               become a list down the side: who is talking, and what they said.
               DOM rather than drawn into the scene, because it is text. -->
          <div class="rv-comms-side" id="rv-comms-side" hidden></div>
          <div class="rv-clock-row" id="rv-clock-row">
            <div class="rv-clock-side is-left">
              <span class="rv-clock-odds" id="rv-odds-left" data-side="T" hidden></span>
              <span class="rv-clock-team" id="rv-clock-team-left" data-side="T"></span>
              <span class="rv-match-score" id="rv-score-left" data-side="T">0</span>
            </div>
            <div class="rv-clock" id="rv-clock" role="button" tabindex="0"
              title="Copy link to this moment">00:00</div>
            <div class="rv-clock-side is-right">
              <span class="rv-match-score" id="rv-score-right" data-side="CT">0</span>
              <span class="rv-clock-team" id="rv-clock-team-right" data-side="CT"></span>
              <span class="rv-clock-odds" id="rv-odds-right" data-side="CT" hidden></span>
            </div>
          </div>
          <div class="rv-feed-stack" id="rv-feed-stack">
            <div class="rv-killfeed" id="rv-killfeed" aria-live="polite"></div>
            <div class="rv-duel-feed" id="rv-duel-feed" hidden></div>
          </div>
          <div class="rv-team-col rv-team-col-1">
            <aside class="rv-team rv-team-1" data-team="1"></aside>
          </div>
          <div class="rv-team-col rv-team-col-2">
            <aside class="rv-team rv-team-2" data-team="2"></aside>
          </div>
          <div class="rv-loading" id="rv-loading"></div>
          <div class="rv-transport-anchor">
            <div class="rv-spectating" id="rv-spectating" hidden>
              <span class="rv-spectating-label">Spectating</span>
              <span class="rv-spectating-name" id="rv-spectating-name"></span>
            </div>
            <div class="rv-tools rv-tools-draw" id="rv-draw-tools" hidden>
              <button type="button" class="rv-tool" id="rv-erase" title="Eraser: drag over a line to remove it">${dsIcon('erase')}</button>
              <span class="rv-tool-sep"></span>
              ${DRAW_COLORS.map(
                (c) => `<button type="button" class="rv-swatch" data-color="${c.value}" title="${c.label}"
                  style="--swatch:${c.value}"><span></span></button>`
              ).join('')}
            </div>
            <div class="rv-transport">
              <div class="rv-transport-group">
                <button type="button" class="rv-tp rv-skip" id="rv-slow" data-hold-speed="0.25"
                  aria-label="Hold for 0.25x" title="Hold for 0.25x ([)"><span class="rv-tp-ic">${dsIcon('fast-rewind')}</span><span class="rv-kbd" aria-hidden="true">[</span></button>
                <button type="button" class="rv-tp rv-skip" id="rv-back"
                  aria-label="Rewind ${SKIP_SECONDS} seconds" title="Rewind ${SKIP_SECONDS}s (O)"><span class="rv-tp-ic">${dsIcon('replay-10')}</span><span class="rv-kbd" aria-hidden="true">O</span></button>
                <button type="button" class="rv-tp rv-play" id="rv-play" aria-label="Play" title="Play / pause (Space)"><span class="rv-tp-ic">${dsIcon('play', { size: 20 })}</span><span class="rv-kbd" aria-hidden="true">Space</span></button>
                <button type="button" class="rv-tp rv-skip" id="rv-fwd"
                  aria-label="Forward ${SKIP_SECONDS} seconds" title="Forward ${SKIP_SECONDS}s (P)"><span class="rv-tp-ic">${dsIcon('forward-10')}</span><span class="rv-kbd" aria-hidden="true">P</span></button>
                <button type="button" class="rv-tp rv-skip" id="rv-fast" data-hold-speed="8"
                  aria-label="Hold for 8x" title="Hold for 8x (])"><span class="rv-tp-ic">${dsIcon('fast-forward')}</span><span class="rv-kbd" aria-hidden="true">]</span></button>
                <button type="button" class="rv-tp rv-speed" id="rv-speed" title="Speed (M)"><span class="rv-tp-ic">1X</span><span class="rv-kbd" aria-hidden="true">M</span></button>
              </div>
              <div class="rv-transport-group">
                <button type="button" class="rv-tp rv-tool rv-draw-btn" id="rv-draw"
                  title="Draw (B)"><span class="rv-tp-ic">${dsIcon('paint')}</span><span class="rv-kbd" aria-hidden="true">B</span></button>
                <button type="button" class="rv-tp rv-tool" id="rv-cam" data-only3d hidden data-icon="eye-fill"
                  title="Camera: POV (Y)" aria-label="Camera: POV"><span class="rv-tp-ic">${dsIcon('eye-fill')}</span><span class="rv-kbd" aria-hidden="true">Y</span></button>
                <button type="button" class="rv-tp rv-tool rv-mech-btn" id="rv-mechanics" data-only3d hidden
                  title="Keypresses (H)"><span class="rv-tp-ic">${dsIcon('keyboard')}</span><span class="rv-kbd" aria-hidden="true">H</span></button>
                <button type="button" class="rv-tp rv-tool rv-aim-btn" id="rv-aim" data-only3d hidden
                  title="Aim analysis (I)"><span class="rv-tp-ic">${dsIcon('training')}</span><span class="rv-kbd" aria-hidden="true">I</span></button>
                <button type="button" class="rv-tp rv-tool" id="rv-flat" data-only3d hidden
                  title="Flat view (U)"><span class="rv-tp-ic">${dsIcon('public')}</span><span class="rv-kbd" aria-hidden="true">U</span></button>
                <button type="button" class="rv-tp rv-tool" id="rv-xray" data-only3d hidden
                  title="X-ray (X)"><span class="rv-tp-ic">${dsIcon('xray')}</span><span class="rv-kbd" aria-hidden="true">X</span></button>
                <button type="button" class="rv-tp rv-tool" id="rv-immerse" data-only3d hidden
                  title="Hide the sidebars (V)"><span class="rv-tp-ic">${dsIcon('zone-select')}</span><span class="rv-kbd" aria-hidden="true">V</span></button>
                <div class="rv-volume" data-only3d hidden>
                  <button type="button" class="rv-tp rv-tool rv-volume-btn" id="rv-volume-btn" aria-label="Sound"><span class="rv-tp-ic">${dsIcon('volume')}</span><span class="rv-kbd" aria-hidden="true">N</span></button>
                  <input type="range" class="rv-volume-range" id="rv-volume-range" min="0" max="100" step="1" aria-label="3D volume" />
                </div>
              </div>
            </div>
          </div>
          <!-- The 3D view's settings: camera, resolution, crosshair, viewmodel (settings3d.js). -->
          <div class="rv-viewmode" id="rv-viewmode" hidden>
            <button type="button" class="rv-tool rv-viewmode-btn" id="rv-settings3d" title="3D settings"
              aria-label="3D settings" aria-expanded="false">${dsIcon('settings')}</button>
          </div>
        </div>
      </div>
      <div class="rv-chrome">
        <div class="rv-scrub" id="rv-scrub">
          <div class="rv-scrub-track">
            <div class="rv-scrub-phases" id="rv-scrub-phases"></div>
            <div class="rv-scrub-fill" id="rv-scrub-fill"></div>
          </div>
          <div class="rv-scrub-marks" id="rv-scrub-marks"></div>
          <div class="rv-scrub-handle" id="rv-scrub-handle"></div>
        </div>
        <div class="rv-rounds" id="rv-rounds"></div>
      </div>
    </div>
    <div class="rv-scoreboard" id="rv-scoreboard" hidden>
      <div class="rv-scoreboard-head">
        <span id="rv-scoreboard-title">Match stats</span>
        <button type="button" class="rp-btn-icon" id="rv-scoreboard-close" aria-label="Close">${dsIcon('close', { size: 16 })}</button>
      </div>
      <div class="rv-scoreboard-body" id="rv-scoreboard-body"></div>
    </div>
    <button type="button" class="rv-keys" id="rv-keys" title="Click to hide" aria-label="Keyboard shortcuts. Click to hide">${keysLegendHtml()}
    </button>`;

  const canvas = el.querySelector('#rv-canvas');
  const mapEl = el.querySelector('.rv-map');
  const keysEl = el.querySelector('#rv-keys');
  const clockEl = el.querySelector('#rv-clock');
  const clockRowEl = el.querySelector('#rv-clock-row');
  const scoreLeftEl = el.querySelector('#rv-score-left');
  const scoreRightEl = el.querySelector('#rv-score-right');
  const oddsLeftEl = el.querySelector('#rv-odds-left');
  const oddsRightEl = el.querySelector('#rv-odds-right');
  const clockTeamLeftEl = el.querySelector('#rv-clock-team-left');
  const clockTeamRightEl = el.querySelector('#rv-clock-team-right');
  const killfeedEl = el.querySelector('#rv-killfeed');
  const duelFeedEl = el.querySelector('#rv-duel-feed');
  const loadingEl = el.querySelector('#rv-loading');
  const roundsEl = el.querySelector('#rv-rounds');
  const scrubEl = el.querySelector('#rv-scrub');
  const fillEl = el.querySelector('#rv-scrub-fill');
  const phasesEl = el.querySelector('#rv-scrub-phases');
  const marksEl = el.querySelector('#rv-scrub-marks');
  const handleEl = el.querySelector('#rv-scrub-handle');
  const playBtn = el.querySelector('#rv-play');
  const speedBtn = el.querySelector('#rv-speed');
  const spectatingEl = el.querySelector('#rv-spectating');
  const spectatingNameEl = el.querySelector('#rv-spectating-name');
  const fwdBtn = el.querySelector('#rv-fwd');
  const backBtn = el.querySelector('#rv-back');
  const team1El = el.querySelector('.rv-team-1');
  const team2El = el.querySelector('.rv-team-2');
  const chromeEl = el.querySelector('.rv-chrome');
  const sideEl = el.querySelector('#rv-side');
  const sideToggleBtn = el.querySelector('#rv-side-toggle');
  const sideShowBtn = el.querySelector('#rv-side-show');

  const drawToolsEl = el.querySelector('#rv-draw-tools');
  const toolsEl = el.querySelector('#rv-tools');
  const drawBtn = el.querySelector('#rv-draw');
  const eraseBtn = el.querySelector('#rv-erase');
  const noteBtn = el.querySelector('#rv-note');
  const notePanel = el.querySelector('#rv-note-panel');
  const noteListHead = el.querySelector('#rv-note-head-list');
  const noteListEl = el.querySelector('#rv-note-list');
  const noteEditorEl = el.querySelector('#rv-note-editor');
  const noteText = el.querySelector('#rv-note-text');
  const noteCount = el.querySelector('#rv-note-count');
  const noteMsg = el.querySelector('#rv-note-msg');
  const noteStampEl = el.querySelector('#rv-note-stamp');
  const notePosEl = el.querySelector('#rv-note-pos');
  const notePrevBtn = el.querySelector('#rv-note-prev');
  const noteNextBtn = el.querySelector('#rv-note-next');
  const noteMarksEl = el.querySelector('#rv-note-marks');
  const noteMarkOkBtn = el.querySelector('#rv-note-mark-ok');
  const noteMarkXBtn = el.querySelector('#rv-note-mark-x');
  const noteAddBtn = el.querySelector('#rv-note-add');
  const noteAddEditBtn = el.querySelector('#rv-note-add-edit');
  const chartBtn = el.querySelector('#rv-chart');
  const zonesBtn = el.querySelector('#rv-zones');
  const duelsBtn = el.querySelector('#rv-duels');
  const povBtn = el.querySelector('#rv-pov');
  const commsBtn = el.querySelector('#rv-comms');
  const coachBtn = el.querySelector('#rv-coach');
  const coachPick = el.querySelector('#rv-coach-pick');
  const coachPickTitle = el.querySelector('#rv-coach-pick-title');
  const coachPickTeams = el.querySelector('#rv-coach-pick-teams');
  const coachPickPlayers = el.querySelector('#rv-coach-pick-players');
  const coachPickPlayerList = el.querySelector('#rv-coach-pick-player-list');
  const coachPickT1 = el.querySelector('#rv-coach-pick-t1');
  const coachPickT2 = el.querySelector('#rv-coach-pick-t2');
  const coachPickBack = el.querySelector('#rv-coach-pick-back');
  const coachPickAll = el.querySelector('#rv-coach-pick-all');
  const coachPickGo = el.querySelector('#rv-coach-pick-go');
  const bookmarkBtn = el.querySelector('#rv-bookmark');
  const playlistPanel = el.querySelector('#rv-playlist-panel');
  const cutsBtn = el.querySelector('#rv-cuts');
  const cutsPanel = el.querySelector('#rv-cuts-panel');
  const cutsPickEl = el.querySelector('#rv-cuts-pick');
  const cutsMsgEl = el.querySelector('#rv-cuts-msg');
  const cutsClearBtn = el.querySelector('#rv-cuts-clear');
  const gifBtn = el.querySelector('#rv-gif');
  const gifPanel = el.querySelector('#rv-gif-panel');
  /** The GIF creator (gif/gifCreator.js), made once the viewer's own functions exist. */
  let gifCreator = null;
  /** A GIF is being captured: only its own frames draw, and they skip the chrome. */
  let gifCapturing = false;
  const playlistLabelEl = el.querySelector('#rv-playlist-label');
  const playlistBrowseEl = el.querySelector('#rv-playlist-browse');
  const playlistListEl = el.querySelector('#rv-playlist-list');
  const playlistNewEl = el.querySelector('#rv-playlist-new');
  const playlistGearBtn = el.querySelector('#rv-playlist-gear');
  const playlistScopeMenu = el.querySelector('#rv-playlist-scope-menu');
  const playlistMsg = el.querySelector('#rv-playlist-msg');
  const stratFormEl = el.querySelector('#rv-strat-form');
  /** Setpos in notes: remembered, because a team that keeps its book in a sheet always wants it. */
  const stratSetposEl = el.querySelector('#rv-strat-setpos');
  const stratPreviewsEl = el.querySelector('#rv-strat-previews');
  const stratPreviewListEl = el.querySelector('#rv-strat-preview-list');
  try {
    if (stratPreviewsEl) stratPreviewsEl.checked = localStorage.getItem(STRAT_PREVIEWS_KEY) === '1';
  } catch {
    /* storage blocked: off */
  }
  try {
    if (stratSetposEl) stratSetposEl.checked = localStorage.getItem(STRAT_SETPOS_KEY) === '1';
  } catch {
    /* private window: unchecked */
  }
  stratSetposEl?.addEventListener('change', () => {
    try {
      localStorage.setItem(STRAT_SETPOS_KEY, stratSetposEl.checked ? '1' : '0');
    } catch {
      /* not remembered */
    }
  });
  const stratNameEl = el.querySelector('#rv-strat-name');
  const stratEconEl = el.querySelector('#rv-strat-econ');
  const stratCallEl = el.querySelector('#rv-strat-call');
  let stratSide = '';
  /** @type {ReturnType<typeof createRangeSlider>|null} */
  let stratRange = null;

  // Hotkey legend: show on demo open, hide for later rounds / click.
  // The note and playlist docks used to float over the map and had to push it
  // out of the way; they live in the side panel now, so they no longer collide.
  let keysSessionActive = true;

  function syncKeysVisibility() {
    if (!keysEl) return;
    keysEl.hidden = !keysSessionActive;
    keysEl.setAttribute('aria-hidden', keysSessionActive ? 'false' : 'true');
  }

  keysEl?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    keysSessionActive = false;
    syncKeysVisibility();
  });

  // ---- side panel ---------------------------------------------------------
  // Collapsing it hands the whole window to the map. The reopen button is a
  // separate floating control rather than a sliver of the panel: a rail wide
  // enough to click is a rail wide enough to notice, which is the one thing
  // "fullscreen" is supposed to get rid of.
  let sideOpen = true;

  function syncSidePanel() {
    el.classList.toggle('side-collapsed', !sideOpen);
    if (sideShowBtn) sideShowBtn.hidden = sideOpen;
    if (sideToggleBtn) {
      sideToggleBtn.setAttribute('aria-expanded', sideOpen ? 'true' : 'false');
    }
    syncChromeInset();
    view3d?.resize();
    if (!destroyed) draw();
  }

  function setSideOpen(open) {
    if (open === sideOpen) return;
    sideOpen = open;
    syncSidePanel();
  }

  sideToggleBtn?.addEventListener('click', () => setSideOpen(false));
  sideShowBtn?.addEventListener('click', () => setSideOpen(true));
  el.querySelector('#rv-side-back')?.addEventListener('click', () => onBack?.());

  const renderer = new RadarRenderer(canvas);
  renderer.onIconLoad = () => {
    if (!destroyed) draw();
  };

  const drawing = new DrawingLayer();
  drawing.onChange = () => {
    if (!destroyed) draw();
  };
  // The pencil over the 3D view marks the world: each point keeps the world
  // point under the pointer (view3d.inkPoint) and is projected through the
  // camera every frame, so the line stays on the wall it was drawn on through
  // zoom, pan and camera moves. x/y are where it was last drawn, in units of
  // the view's height, which is what the eraser and the stroke thinning read.
  const ink3d = new DrawingLayer();
  ink3d.onChange = () => {
    if (!destroyed) paintInk3d();
  };
  /** The canvas the 3D ink is drawn on, made with the first line. */
  let ink3dCanvas = null;
  /** Pointer laying down (or rubbing out) 3D ink, or -1, and which it is doing. */
  let ink3dPointer = -1;
  let ink3dErasing = false;
  /** The view the 3D ink was last projected for (view3d.inkKey). */
  let ink3dKey = '';
  /** The middle button dragging a zoomed POV around, or null. */
  let pov3dPan = null;
  const metaCache = new Map();
  /** file -> resolved meta, so selectRound can tell resident rounds apart. */
  const metaReady = new Map();
  /**
   * Scoreboard rows by slot, rebuilt whenever the panels are (indexPlayerRows).
   *
   * syncScoreboard runs on every frame and used to reach for each row and its
   * three children with el.querySelector, which is ~40 tree walks a frame for
   * nodes that only change when renderScoreboards replaces the markup.
   *
   * Declared HERE, at the top of the factory, rather than beside the functions
   * that use it a thousand lines down. `const` has no hoisting: any path that
   * reaches syncScoreboard before that declaration has run — a `draw()` from a
   * callback, a round that resolves early, anything that gets reordered into
   * the setup — throws "can't access lexical declaration before initialization"
   * and takes the whole viewer with it. This factory is five thousand lines and
   * its statement order moves; the declaration should not be able to end up
   * behind its first use.
   *
   * @type {Map<number, {root: HTMLElement, hp: HTMLElement|null, inv: HTMLElement|null}>}
   */
  const playerRows = new Map();
  /** 3D spectate hotkey (1-9, 0) → demo slot. Rebuilt with the roster. */
  const specToSlot = new Map();
  /** The other way round, for the numbers on the 3D view's radar droplets. */
  const slotToSpec = new Map();
  const files = rounds.map((r) => r.file);
  // A list opened from a link or a playlist is already each round's full meta
  // (the opener fetched it to resolve the files); library rows are summaries
  // with no players or events. Full ones are resident from the start, so no
  // round waits on a second fetch of what it was handed.
  for (const r of rounds) {
    if (r?.file && r.events && r.players?.length && !metaReady.has(r.file)) {
      metaReady.set(r.file, r);
      metaCache.set(r.file, Promise.resolve(r));
    }
  }

  let sequence = new RoundSequence(rounds.map(() => ({})));
  let activeIndex = -1;
  let activeMeta = null;
  /**
   * The skull button: one player's kills or deaths, as the parts of each round
   * to play (shared/killCuts.js). `{ who, kind, byIndex, count, rounds }`, or
   * null when every round plays whole.
   */
  let cuts = null;
  /** What the picker is set to, before a player is picked. */
  let cutsKind = 'kills';
  /** Only the newest pick may land. */
  let cutsAsk = 0;
  /**
   * Playing outside a cut skips to the next one. A drag that lands outside one
   * says the user wants to look there, so it stops skipping until a cut or
   * another round is reached (the same deal as freezeSkip).
   */
  let cutsSkip = true;
  /** The last cut ran out and stopped play: play again starts from the first. */
  let cutsEnded = false;
  /** Round metas read for the cuts that the viewer has not loaded itself. */
  const cutMetas = new Map();
  /**
   * The moment ("round:cut") whose start put the picked player in the 3D
   * camera. Set once per moment, so a player picked by hand during it stays.
   */
  let cutsPovAt = '';
  let speedIndex = 2;
  let destroyed = false;
  /** Last rendered kill-feed signature (skip DOM work when unchanged). */
  let killFeedKey = '';
  /** Last rendered live-duel feed signature. */
  let duelFeedKey = '';
  /** @type {{ id: string, tick: number, text: string, updatedAt: number }[]} */
  let roundNotes = [];
  /** Index into roundNotes for the dock (one note visible at a time). */
  let noteIndex = 0;
  /** 'list' shows every note; 'editor' shows one note's text. */
  let noteView = 'editor';
  /**
   * Win% graph + side badges (independent of coach notes).
   *
   * This is the round win prediction, which the pricing matrix puts on Team
   * Premium and up. It used to be on by default for everyone. It now starts off
   * and is switched on automatically only for tiers that hold it outright;
   * metered tiers spend a use when they turn it on.
   */
  let chartOn = false;
  /**
   * Narrow layout: the rosters move under the map and the docked panels span
   * the width, so anything that opens on its own would land on top of the
   * rosters. Matches the breakpoint the stacked layout uses in replays.css.
   */
  const stackedQuery = window.matchMedia('(max-width: 860px)');
  let coachOn = false;
  /**
   * Under-map player sidebars on the stacked (phone) layout. On by default;
   * coach flips this off so the radar can fill, and the roster tool toggles it.
   */
  let rostersOn = true;
  /** Position overlay on the radar (control / contested). */
  let zonesOn = false;
  /** Duel network on the radar: xK beside fighters, win % on hover. */
  let duelsOn = false;
  let spentDuelStats = false;
  const duelOverlay = createDuelOverlay();
  /**
   * Feeds the win chart, not the radar: the round win chance has to know about
   * the fights that are open whether or not the Duels tool is switched on, so
   * it keeps its own trackers on its own cadence.
   */
  const winDuelScanner = createDuelScanner();
  /** @type {{aSlot:number,bSlot:number}|null} */
  let duelHover = null;
  /** Projected duel geometry in CSS pixels, rebuilt each paint for hit tests. */
  let duelHitLines = [];
  /**
   * Daily allowances are spent once per opened viewer, not once per toggle.
   * Otherwise turning an overlay off and on again would bill twice for what
   * the user experiences as one sitting with one demo.
   */
  let spentCoach = false;
  let spentMapControl = false;
  let spentRoundWin = false;
  /** @type {object | null} */
  let zoneNetwork = null;
  let zoneNetworkMap = '';
  /** @type {{ map: string, smokes: Array }|null} */
  let coachSmokesArchive = null;
  let coachSmokesMap = '';

  /** Bake vision / segments for the radar floor currently on screen (Nuke). */
  function prepareZones(network, mapCode, radarImage = renderer.image) {
    prepareControlField(network, mapCode, radarImage, renderer.radarLevel || 'default');
  }
  /** file -> presence { firstT, firstCT } */
  const zonePresenceCache = new Map();
  let zonePresence = null;
  /** Round-robin per-player LOS cache (one viewer recomputed per paint). */
  const zoneVisionCache = createZoneVisionCache();
  let zoneLoadId = 0;
  /**
   * Roster team (1|2) the viewer is restricted to, or 0 for the omniscient
   * default. Held as a team rather than a side because sides swap at half and
   * the choice is meant to follow the team across the whole demo.
   */
  let povTeam = 0;
  /** Side the eye tool is following across halves ('T'|'CT'|''). */
  let povFollowSide = '';
  const povVision = createPovVision();
  /** Roster team (1|2) whose mistakes coach notes; null until picked. */
  let coachTeam = null;
  /** Player ids whose coach notes are shown; null = no filter yet. */
  let coachFocusPlayers = null;
  /** Team chosen in the pick UI before Continue. */
  let pendingCoachTeam = null;
  /** True when the team step is skipped (already analyzed / forced side). */
  let coachPickTeamLocked = false;
  /** Team-picker dock is open; coach not enabled yet. */
  let coachPicking = false;
  /** Active view pan/zoom animation frame id. */
  let viewAnimRaf = 0;
  /** Round files that currently carry at least one coach note. */
  const coachNotedFiles = new Set();
  /** Bumps when a full-demo coach pass is superseded (toggle off / re-pick). */
  let coachPassId = 0;
  /**
   * True while the initial full-match load+analyse is running. Round clicks
   * must not trigger per-round coaching until this finishes — that was the
   * "click round 6, then coach speaks" bug.
   */
  let coachScanning = false;
  /**
   * Coach needs the whole unspliced match (same signal as the live scoreboard).
   * Pick-and-choose / playlist / deep-link subsets leave this empty.
   */
  const coachAvailable = Boolean(statsDemoId);
  const states = [];

  // ---- voice comms ---------------------------------------------------------
  // A recorded TeamSpeak session, aligned to this demo's ticks. Both views draw
  // from the one controller: captions above droplets in 2D, a sidebar in 3D.
  // Needs a demo id, same as Coach: comms belong to a match, not to a loose
  // handful of rounds someone assembled from a playlist.
  const comms = createCommsController({
    demoId: commsDemoId,
    rounds,
    players: () => activeMeta?.players || [],
    onChange: () => {
      syncCommsBtn();
      draw();
    }
  });
  let commsDialog = null;

  function syncCommsBtn() {
    if (!commsBtn) return;
    // Lit only when comms are actually being drawn. A recording that is
    // attached but has no sync point yet must not look switched on while the
    // map stays silent: that reads as broken rather than as one click away.
    const on = comms.placed && comms.state.enabled;
    commsBtn.classList.toggle('active', on);
    commsBtn.classList.toggle('needs-sync', comms.needsSync);
    commsBtn.title = !comms.attached
      ? 'Voice comms: attach a recording'
      : comms.needsSync
        ? 'Voice comms: pick a sync point'
        : on
          ? 'Voice comms on. Shift-click to edit the mapping'
          : 'Voice comms off. Shift-click to edit the mapping';
  }

  const commsSideEl = el.querySelector('#rv-comms-side');
  /** Last rendered row text, so the sidebar only touches the DOM on change. */
  let commsSideKey = '';

  /**
   * The 3D comms sidebar.
   *
   * Only in 3D: in 2D the words sit on the droplet that said them, which is
   * strictly better, and running both at once would say everything twice.
   */
  function syncCommsSidebar(tick) {
    if (!commsSideEl) return;
    const rows = mode3d ? comms.sidebarRows(tick) : null;
    if (!rows?.length) {
      if (!commsSideEl.hidden) {
        commsSideEl.hidden = true;
        commsSideEl.innerHTML = '';
        commsSideKey = '';
      }
      return;
    }
    // Rebuilding this HTML every frame at 128 ticks a second would be the most
    // expensive thing in the loop for no visible gain; the text changes when
    // someone speaks, not when the clock moves.
    const key = commsSidebarKey(rows);
    if (key === commsSideKey) return;
    commsSideKey = key;
    commsSideEl.hidden = false;
    commsSideEl.innerHTML = commsSidebarHtml(rows, escapeHtml, {
      1: activeMeta?.team1Side,
      2: activeMeta?.team2Side
    });
  }

  async function openComms() {
    if (commsDialog) {
      commsDialog.close();
      commsDialog = null;
      return;
    }
    const { openCommsDialog } = await import('./commsOverlay.js');
    commsDialog = openCommsDialog({
      host: el,
      controller: comms,
      demoId: commsDemoId,
      players: () => activeMeta?.players || [],
      onDone: () => {
        commsDialog = null;
        syncCommsBtn();
        draw();
      }
    });
  }

  // ---- 2D / 3D view switching ---------------------------------------------
  // The 3D scene replaces the radar canvas and nothing else: the timeline,
  // scoreboards, killfeed, charts and every tool keep working because they
  // read the same tick this does. It is created on first use and then kept
  // alive for the life of the viewer — flicking between the two views of one
  // moment is the point, and re-streaming a map pack would defeat it.
  // ONE control, four states. An earlier cut had two widgets stacked in the
  // same corner — a "request" chip and a mode toggle — which meant the thing
  // you needed was missing exactly when you needed it: a demo too old to view
  // in 3D showed no toggle, and the request chip was a separate object nobody
  // would connect to it. The button is now the single answer to "can I see
  // this in 3D", and it says which of the three gates is in the way.
  const viewmodeEl = el.querySelector('#rv-viewmode');
  const toggle3dBtn = el.querySelector('#rv-toggle3d');
  const icon3dEl = el.querySelector('#rv-3d-icon');
  const settings3dBtn = el.querySelector('#rv-settings3d');
  const mechBtn = el.querySelector('#rv-mechanics');
  // 3D only: the keypresses, the aim analysis, X-ray, the sidebars and the volume.
  const only3dEls = [...el.querySelectorAll('[data-only3d]')];
  const xrayBtn = el.querySelector('#rv-xray');
  const flatBtn = el.querySelector('#rv-flat');
  /** The camera button: the icon of the camera in use, and a press moves to the next (CAMERAS order). */
  const camBtn = el.querySelector('#rv-cam');
  const immerseBtn = el.querySelector('#rv-immerse');
  /** The gear's menu (settings3d.js), made the first time it opens. */
  let settings3d = null;
  const volumeBtn = el.querySelector('#rv-volume-btn');
  const volumeRange = el.querySelector('#rv-volume-range');
  const aimBtn = el.querySelector('#rv-aim');
  /** Keypress overlay over the followed 3D player. Off until asked for. */
  let mechanicsOn = false;
  const note3dEl = el.querySelector('#rv-3d-note');
  let view3d = null;
  let mode3d = false;
  let immerse3d = false;
  let radarOverview = false;
  let savedRadarView = null;
  let map3dSlug = cs3dMap(rounds[0]?.map || '')?.slug || null;
  /** Last /3d payload: dataReady, mapReady, upgradeable, job. */
  let avail3d = null;
  let poll3d = 0;
  /** The map the live 3D scene was built for. */
  let view3dSlug = null;
  /** Why the 3D view last gave up, for the button. Cleared by trying again. */
  let failed3d = '';
  /** Settles when the 3D scene being built is up or has given up; null otherwise. */
  let booting3d = null;

  function resolveMapSlug() {
    // The round on screen, not the first one: a selection can span maps.
    const code = rounds[activeIndex]?.map || activeMeta?.map || rounds[0]?.map || '';
    return avail3d?.mapSlug || cs3dMap(code)?.slug || (code ? null : map3dSlug);
  }

  function cs3dAssetBase() {
    const explicit = import.meta.env?.VITE_CS3D_ASSET_BASE;
    if (explicit) return String(explicit).replace(/\/$/, '');
    return `${apiBase()}/api/cs3d`;
  }

  async function probeClientPack(slug) {
    if (!slug) return false;
    try {
      const res = await fetch(`${cs3dAssetBase()}/${encodeURIComponent(slug)}/manifest.json`);
      return res.ok;
    } catch {
      return false;
    }
  }

  async function probe3d(method = 'GET') {
    if (!statsDemoId) return;
    try {
      // Same host + Bearer path as the rest of the library. Cookies plus
      // Access-Control-Allow-Origin: * is a CORS error in the browser, and
      // a bare `/api/...` path hits the site rewrite instead of the API.
      avail3d = await fetchDemo3d(statsDemoId, method);
      map3dSlug = avail3d.mapSlug || resolveMapSlug();
      // The API checks pack files on the API host. /nuke loads the same pack
      // from the asset base the explorer uses, which can be a different disk
      // or CDN — so a live map page does not mean this host said mapReady.
      if (map3dSlug && !avail3d.mapReady && (await probeClientPack(map3dSlug))) {
        avail3d = { ...avail3d, mapReady: true, mapSlug: map3dSlug };
      }
      sync3dButtons();
      const job = avail3d.job;
      const busy = job && ['queued', 'downloading', 'parsing'].includes(job.state);
      clearTimeout(poll3d);
      if (busy) poll3d = setTimeout(() => probe3d('GET'), 4000);
    } catch {
      /* offline or signed out: local slug still lets the button switch views */
    }
  }
  sync3dButtons();
  probe3d();

  function sync3dButtons() {
    const s = avail3d;
    const job = s?.job;
    const busy = job && ['queued', 'downloading', 'parsing'].includes(job.state);
    const slug = resolveMapSlug();
    // The in-viewer switch only needs a map slug. Jump/crouch quality and the
    // API host's pack folder are separate gates; they must not leave a live-
    // looking button that ignores clicks while /nuke already serves the map.
    const ready = !!slug;

    toggle3dBtn.classList.toggle('is-busy', !!busy);
    toggle3dBtn.classList.toggle('active', mode3d);
    toggle3dBtn.disabled = !ready && !s?.upgradeable;

    if (ready) {
      // The icon shows where you would GO, not where you are.
      icon3dEl.innerHTML = dsIcon(mode3d ? '2d' : '3d');
      toggle3dBtn.title = mode3d
        ? 'Switch to 2D radar'
        : failed3d
          ? `3D stopped: ${failed3d.replace(/\.+$/, '')}. Click to try again`
          : 'Switch to 3D';
      note3dEl.hidden = !failed3d;
      if (failed3d) note3dEl.textContent = '3D failed, retry';
    } else {
      icon3dEl.innerHTML = dsIcon('3d');
      note3dEl.hidden = false;
      if (busy) {
        toggle3dBtn.title = 'Preparing this demo for 3D';
        note3dEl.textContent =
          job.state === 'queued'
            ? job.position > 1
              ? `#${job.position} in queue`
              : 'next up'
            : job.state === 'downloading'
              ? 'downloading'
              : 'reparsing';
      } else if (job?.state === 'failed') {
        toggle3dBtn.title = 'Reparse failed. Click to try again';
        note3dEl.textContent = 'failed, retry';
      } else if (s?.upgradeable) {
        toggle3dBtn.title = 'Request 3D: this demo needs a reparse for jump & crouch';
        note3dEl.textContent = 'request 3D';
      } else if (s?.dataReady && !s?.mapReady) {
        toggle3dBtn.title = `${s.mapName || 'This map'} has no 3D map yet`;
        note3dEl.textContent = 'no 3D map';
      } else {
        toggle3dBtn.title = !statsDemoId
          ? '3D needs a full demo, not a round selection'
          : s
            ? 'No source demo on file to reparse'
            : 'Checking whether this demo can be viewed in 3D';
        note3dEl.hidden = true;
      }
    }

    viewmodeEl.hidden = !mode3d;
    if (!mode3d) setSettings3dOpen(false);
    mechBtn?.classList.toggle('active', mode3d && mechanicsOn);
    syncSoundAim();
    settings3d?.sync();
    paintInk3d();
    if (mode3d) set3dRadarFit(true);
    else set3dRadarFit(false);
    mapEl.classList.toggle('is-3d', mode3d);
    el.classList.toggle('is-3d', mode3d);
    el.classList.toggle('is-3d-immerse', mode3d && immerse3d);
    view3d?.setImmerse?.(mode3d && immerse3d);
    if (!mode3d) setRadarOverview(false);
    syncSpectating();
    syncPovHighlight();
    syncPovBtn();
    syncCamBtn();
  }

  function syncCamBtn() {
    const cur = view3d?.mode || 'pov';
    const [, label, icon] = CAMERAS.find(([m]) => m === cur) || CAMERAS[0];
    if (camBtn.dataset.icon !== icon) {
      camBtn.dataset.icon = icon;
      camBtn.querySelector('.rv-tp-ic').innerHTML = dsIcon(icon);
    }
    camBtn.title = `Camera: ${label} (${vkeys.label('camera')})`;
    camBtn.setAttribute('aria-label', `Camera: ${label}`);
  }

  /** POV, Third, Fly, Walk and round again: the camera button and Y. */
  function cycleCamera() {
    if (!mode3d || !view3d) return;
    const i = CAMERAS.findIndex(([m]) => m === view3d.mode);
    view3d.setMode(CAMERAS[(i + 1) % CAMERAS.length][0]);
    sync3dButtons();
    syncPovHighlight();
  }

  /**
   * Whose eyes the 3D view is borrowing, above the playback buttons. Immerse
   * (V) follow modes only: free roam is nobody's POV, the regular 3D chrome
   * already highlights the player in the roster, and 2D has its own highlight.
   */
  function syncSpectating() {
    const name = mode3d && immerse3d && view3d && !view3d.isFree ? view3d.povName : null;
    spectatingEl.hidden = !name;
    if (name) spectatingNameEl.textContent = name;
  }

  /** Let go of the 3D scene and everything it holds on the GPU. */
  function discardView3d() {
    const dead = view3d;
    view3d = null;
    view3dSlug = null;
    booting3d = null;
    dead?.hide();
    dead?.dispose();
  }

  let rebuild3dTimer = 0;
  let rebuilding3d = false;
  /**
   * Antialiasing or texture quality changed (the gear's Video page): both are
   * set when the scene is built, so it is built again, on the same camera and
   * the same player. Out of 3D the old scene is just dropped; the next one is
   * built with the new values.
   */
  async function rebuild3dIfStale() {
    if (destroyed || !view3d || rebuilding3d || booting3d || gifCapturing) return;
    if (!view3d.needsRebuild) return;
    if (!mode3d) {
      discardView3d();
      return;
    }
    rebuilding3d = true;
    const camMode = view3d.mode;
    const slot = view3d.povSlot;
    try {
      discardView3d();
      mode3d = false;
      await setMode3d(true);
      if (destroyed || !view3d || !mode3d) return;
      if (slot >= 0) view3d.spectateSlot(slot);
      if (camMode && camMode !== view3d.mode) view3d.setMode(camMode);
      sync3dButtons();
      syncPovHighlight();
    } finally {
      rebuilding3d = false;
    }
    // Changed again while it was building: once more, for that.
    if (!destroyed && view3d?.needsRebuild) void rebuild3dIfStale();
  }

  /** The scene cannot go on: back to the radar, and the button and a panel say why. */
  function leave3d(reason = '', report = null) {
    mode3d = false;
    immerse3d = false;
    failed3d = reason;
    discardView3d();
    sync3dButtons();
    gifCreator?.viewChanged();
    if (!destroyed) draw();
    if (report && !destroyed) showError3d(report);
  }

  /** Demo, map and round, for a 3D failure report. */
  function where3d(slug = view3dSlug || map3dSlug) {
    const r = rounds[activeIndex];
    return [
      ['Map', cs3dMap(slug || '')?.name || slug || r?.map || ''],
      ['Round', r?.round != null ? String(r.round) : ''],
      ['Demo', statsDemoId || ''],
      ['Round file', files[activeIndex] || '']
    ];
  }

  // ---- 3D failure panel ------------------------------------------------------
  //
  // Over the radar after the 3D view gives up: the step it was on, the error in
  // its own words, the likely cause, requests that failed and the GPU, with a
  // retry and the whole report to copy (view3dErrors.js).
  let error3dEl = null;
  let error3dReport = null;

  function showError3d(report) {
    error3dReport = report;
    if (!error3dEl) {
      error3dEl = document.createElement('div');
      error3dEl.className = 'rv-3d-error';
      error3dEl.setAttribute('role', 'alert');
      error3dEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (e.target.closest('[data-err3d-close]')) hideError3d();
        else if (e.target.closest('[data-err3d-retry]')) {
          hideError3d();
          void setMode3d(true);
        } else if (e.target.closest('[data-err3d-copy]')) {
          const btn = e.target.closest('[data-err3d-copy]');
          void copyText(error3dReport?.text || '').then((ok) => {
            btn.textContent = ok ? 'Copied' : 'Copy failed';
          });
        }
      });
      // Clicks and keys in the panel stay out of the radar under it.
      error3dEl.addEventListener('pointerdown', (e) => e.stopPropagation());
      mapEl.appendChild(error3dEl);
    }
    error3dEl.innerHTML = `
      <div class="rv-3d-error-head">
        <span class="rv-3d-error-title">${escapeHtml(report.title)}</span>
        <button type="button" class="rv-3d-error-close" data-err3d-close title="Close" aria-label="Close">${dsIcon('close', { size: 18 })}</button>
      </div>
      <dl class="rv-3d-error-rows">${report.rows
        .map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`)
        .join('')}</dl>
      <div class="rv-3d-error-actions">
        <button type="button" class="rv-3d-error-btn is-main" data-err3d-retry>${dsIcon('refresh', { size: 18 })}<span>Try again</span></button>
        <button type="button" class="rv-3d-error-btn" data-err3d-copy>Copy details</button>
      </div>`;
    error3dEl.hidden = false;
  }

  function hideError3d() {
    if (error3dEl) error3dEl.hidden = true;
  }

  async function build3d(slug) {
    // Loaded on demand: three.js and the map loader are a large chunk, and
    // most sessions never leave the radar.
    toggle3dBtn.classList.add('is-loading');
    try {
      await buildView3d(slug);
    } catch (err) {
      // Anything the view itself did not catch: the code would not load, or
      // the view could not be made. Same panel, without a boot trace.
      console.error('view3d: could not start', err);
      if (!destroyed && mode3d) {
        leave3d(String(err?.message || err), buildFailureReport({ title: '3D could not load', error: err, trace: null, where: where3d(slug) }));
      }
    } finally {
      toggle3dBtn.classList.remove('is-loading');
    }
  }

  async function buildView3d(slug) {
    const { createView3d } = await import('./view3d.js');
    if (destroyed || !mode3d) return;
    const created = createView3d({
      slug,
      sampleSlot: (slot, atTick, out) => {
        const tr = store.track(files[activeIndex]);
        if (!tr) return null;
        return tr.sample(slot, atTick, out || {});
      },
      tickRange: () => {
        const tr = store.track(files[activeIndex]);
        if (!tr) return null;
        return { first: tr.firstTick, last: tr.lastTick, stride: tr.stride };
      },
      onModeChange: () => {
        sync3dButtons();
        syncPovHighlight();
      },
      onSettingsChange: () => {
        syncSoundAim();
        // After the store's listeners have all run: a rebuild drops this view.
        clearTimeout(rebuild3dTimer);
        rebuild3dTimer = setTimeout(rebuild3dIfStale, 0);
      },
      // The camera moved: the 3D ink goes with the world.
      onFrame: () => {
        if (view3d === created && ink3d.hasAny()) paintInk3d(true);
      },
      onFailed: (reason) => {
        if (view3d === created) leave3d(reason, created.failureReport(where3d(slug)));
      }
    });
    view3d = created;
    view3dSlug = slug;
    const starting = created.start(mapEl);
    created.setKeypresses(mechanicsOn);
    created.show();
    sync3dButtons();
    // Paused, nothing else would hand it the moment on screen before it lifts its
    // boot screen, and it draws the players once behind that to get them compiled.
    draw();
    await starting;
    // Only if it is still the view in use: it may have been replaced or closed
    // while it loaded, and that one's failure is nobody's business now.
    if (created.failed && view3d === created) leave3d(created.failed, created.failureReport(where3d(slug)));
  }

  async function setMode3d(on) {
    if (on === mode3d) return;
    // A GIF being captured owns the view until it ends (Escape cancels one).
    if (gifCapturing) return;
    const slug = resolveMapSlug();
    if (on && !slug) return;
    map3dSlug = slug || map3dSlug;
    mode3d = on;
    if (on) {
      failed3d = '';
      hideError3d();
      if (view3d && view3dSlug !== slug) discardView3d();
      if (view3d) {
        view3d.show();
      } else {
        const building = build3d(slug);
        booting3d = building;
        await building;
        if (booting3d === building) booting3d = null;
        // It failed and leave3d has already put everything back.
        if (destroyed || !mode3d) return;
      }
    } else {
      immerse3d = false;
      view3d?.hide();
    }
    if (destroyed) return;
    sync3dButtons();
    gifCreator?.viewChanged();
    draw();
  }

  /**
   * A selection can span maps, and the 3D scene is one map's pack: without this
   * the next round's players walked around on the first round's map. Rebuilt for
   * the new map if 3D is showing, dropped until asked for if it is not. Nothing
   * to do for a whole match, whose rounds all share one.
   */
  function sync3dMap() {
    const slug = resolveMapSlug();
    if (!view3d || view3dSlug === slug) return;
    if (!mode3d) {
      discardView3d();
    } else if (!slug) {
      leave3d();
    } else {
      leave3d();
      void setMode3d(true);
    }
  }

  toggle3dBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const slug = resolveMapSlug();
    if (slug) {
      setMode3d(!mode3d);
      return;
    }
    if (avail3d?.upgradeable || avail3d?.job?.state === 'failed') probe3d('POST');
  });
  function setSettings3dOpen(on) {
    on = Boolean(on) && mode3d;
    if (on && !settings3d) {
      settings3d = createSettings3d({
        root: viewmodeEl,
        settings: sharedSettings(),
        getCamera: () => view3d?.mode || 'pov',
        setCamera: (next) => {
          if (!view3d) return;
          view3d.setMode(next);
          sync3dButtons();
          syncPovHighlight();
        },
        getAim: () => view3d?.aimAnalysis === true,
        toggleAim: () => toggleAim(),
        icon: dsIcon,
        keys: vkeys
      });
    }
    settings3d?.setOpen(on);
    settings3dBtn.classList.toggle('is-open', on);
    settings3dBtn.setAttribute('aria-expanded', String(on));
  }
  settings3dBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setSettings3dOpen(!settings3d?.open);
  });
  function onSettings3dOutside(e) {
    if (!settings3d?.open) return;
    if (viewmodeEl.contains(e.target)) return;
    setSettings3dOpen(false);
  }
  document.addEventListener('pointerdown', onSettings3dOutside, true);
  xrayBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!mode3d || !view3d) return;
    view3d.toggleXray();
    syncSoundAim();
  });
  camBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    cycleCamera();
    camBtn.blur();
  });
  flatBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!mode3d || !view3d) return;
    view3d.toggleFlat();
    syncSoundAim();
  });
  immerseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!mode3d) return;
    immerse3d = !immerse3d;
    sync3dButtons();
  });
  mechBtn?.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!mode3d) return;
    if (!mechanicsOn) {
      const ents = getEntitlements();
      await ents?.ready?.();
      if (destroyed) return;
      if (ents && !ents.can(CAP.DEMOS_KEYPRESS_OVERLAY)) {
        showUpgradeDialog(
          {
            error: 'upgrade_required',
            message: 'The keypress overlay is part of every subscription.',
            requiredTier: ents.requiredPlan(CAP.DEMOS_KEYPRESS_OVERLAY)
          },
          { host: el }
        );
        return;
      }
    }
    mechanicsOn = !mechanicsOn;
    view3d?.setKeypresses?.(mechanicsOn);
    sync3dButtons();
  });

  /** The volume and aim controls as the 3D view's settings stand. */
  function syncSoundAim() {
    for (const n of only3dEls) n.hidden = !mode3d;
    if (!mode3d || !view3d) return;
    const on = view3d.sound;
    const vol = view3d.volume;
    const name = !on || vol <= 0 ? 'volume-off' : vol < 50 ? 'volume-down' : 'volume';
    if (volumeBtn.dataset.icon !== name) {
      volumeBtn.dataset.icon = name;
      volumeBtn.querySelector('.rv-tp-ic').innerHTML = dsIcon(name);
    }
    const xrayOn = view3d.xray;
    const xrayIcon = xrayOn ? 'xray-on' : 'xray';
    xrayBtn.classList.toggle('active', xrayOn);
    if (xrayBtn.dataset.icon !== xrayIcon) {
      xrayBtn.dataset.icon = xrayIcon;
      xrayBtn.querySelector('.rv-tp-ic').innerHTML = dsIcon(xrayIcon);
    }
    flatBtn.classList.toggle('active', view3d.flatWanted === true);
    volumeBtn.title = `${on ? 'Mute' : 'Unmute'} (${vkeys.label('sound')})`;
    // Not while it is being dragged: the drag owns the value.
    if (document.activeElement !== volumeRange) volumeRange.value = String(vol);
    volumeRange.style.setProperty('--fill', `${on ? vol : 0}%`);
    const aim = view3d.aimAnalysis;
    aimBtn.classList.toggle('active', aim);
    // Its options are in the gear's menu (settings3d.js).
    settings3d?.sync();
  }

  /** The trainer's analysis is a paid feature there (aim.advanced_analytics), and so it is here. */
  async function aimAllowed() {
    const ents = getEntitlements();
    await ents?.ready?.();
    if (destroyed) return false;
    if (ents && !ents.can(CAP.AIM_ADVANCED_ANALYTICS)) {
      showUpgradeDialog(
        {
          error: 'upgrade_required',
          message: 'Aim analysis is part of every subscription.',
          requiredTier: ents.requiredPlan(CAP.AIM_ADVANCED_ANALYTICS)
        },
        { host: el }
      );
      return false;
    }
    return true;
  }

  async function toggleAim() {
    if (!mode3d || !view3d) return;
    const next = !view3d.aimAnalysis;
    if (next && !(await aimAllowed())) return;
    if (!mode3d || !view3d) return;
    view3d.setAimAnalysis(next);
    syncSoundAim();
  }

  volumeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!mode3d || !view3d) return;
    view3d.toggleSound();
    syncSoundAim();
  });
  volumeRange.addEventListener('input', () => {
    if (!mode3d || !view3d) return;
    view3d.setVolume(Number(volumeRange.value));
    syncSoundAim();
  });
  // Arrow keys belong to the timeline, not to a slider that kept the focus after a drag.
  volumeRange.addEventListener('change', () => volumeRange.blur());
  aimBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAim();
  });

  const playback = new Playback((pos) => onPosition(pos));
  playback.onStateChange = () => syncPlayButton();
  const pausePlayback = playback.pause.bind(playback);
  playback.pause = () => {
    pausePlayback();
    view3d?.cancelDeathFollow?.();
  };

  async function metaFor(file) {
    if (metaCache.has(file)) return metaCache.get(file);
    const p = fetchRoundMeta(file)
      .catch(() => null)
      .then((meta) => {
        if (meta) metaReady.set(file, meta);
        return meta;
      });
    metaCache.set(file, p);
    return p;
  }

  /**
   * A round's meta if it is already in hand, without awaiting.
   *
   * selectRound uses this to tell "everything for this round is resident" from
   * "some of it has to be fetched". The distinction is what lets a switch
   * between two rounds already loaded happen in one pass instead of painting
   * once from the summary and again from the real meta a microtask later.
   */
  function peekMeta(file) {
    return metaReady.get(file) || null;
  }

  /**
   * Is there a side swap *after* round number `n` (before n+1)?
   *
   * Half: 12→13. OT start: 24→25, then every 3 OT rounds. Used to be a
   * spacing multiplier; the strip now spreads itself and marks the break with
   * an arrow glyph instead, so all that is left is where the break falls.
   */
  function gapAfterRound(n) {
    const r = Number(n) || 0;
    if (r === 12) return 2;
    if (r === 24) return 4;
    if (r > 24) {
      const k = r - 24;
      if (k % 6 === 3) return 2;
      if (k % 6 === 0) return 4;
    }
    return 1;
  }

  /** Global timeline seconds at the end of freezetime for a round index. */
  function liveOffsetOf(index) {
    const item = sequence.at(index);
    if (!item) return sequence.offsetOf(index);
    const { timing } = item;
    const freezeSecs = Math.max(0, (timing.freezeEndTick - timing.startTick) / timing.tickRate);
    return sequence.offsetOf(index) + freezeSecs;
  }

  /** Global timeline seconds of a tick in one round, kept inside that round. */
  function cutSeconds(index, tick) {
    const item = sequence.at(index);
    if (!item) return sequence.offsetOf(index);
    const local = (tick - item.timing.startTick) / (item.timing.tickRate || 64);
    return sequence.offsetOf(index) + Math.max(0, Math.min(roundLocalMax(item), local));
  }

  /** Where entering a round lands: its first cut while a player is picked, else the end of the buy. */
  function entryOffsetOf(index) {
    const first = cuts?.byIndex[index]?.[0];
    return first ? cutSeconds(index, first.start) : liveOffsetOf(index);
  }

  async function buildSequence() {
    // Boot from the demo summary only — no N-round meta waterfall.
    sequence = new RoundSequence(rounds.map((r) => fallbackMeta(r)));
    playback.setDuration(sequence.duration);
    renderRoundStrip();
    // Opened from a match row's skull: start on the picked player's first kill or death.
    if (startCuts?.who) {
      cutsKind = cutKind(startCuts.kind);
      openCutsPanel();
      await applyCuts({ who: startCuts.who, kind: cutsKind, at: startCuts.at || null }, { jump: false });
      if (destroyed) return;
      const first = cuts ? nextCut(cuts.byIndex, -1, -Infinity) : null;
      if (first) {
        await selectRound(first.index, { seek: true });
        return;
      }
    }
    // A whole-match link names the round to start on; everything else starts at the first.
    const startIndex = startAt?.file ? Math.max(0, files.indexOf(startAt.file)) : 0;
    await selectRound(startIndex, { seek: true });
  }

  function fallbackMeta(round) {
    const tickRate = round.tickRate || 64;
    return {
      ...round,
      tickRate,
      startTick: round.startTick ?? 0,
      freezeEndTick: round.freezeEndTick ?? (round.startTick ?? 0) + 3 * tickRate,
      endTick: round.endTick ?? (round.freezeEndTick ?? 0) + 115 * tickRate,
      officialEndTick: round.officialEndTick ?? (round.endTick ?? 0) + 5 * tickRate,
      players: round.players || [],
      events: round.events || { kills: [], shots: [], grenades: [], bomb: [] }
    };
  }

  // ---- round chips --------------------------------------------------------

  function renderRoundStrip() {
    // A demo whose pistol round was missing from the file starts at round 2;
    // an inert chip says so, so the gap reads as a fact and not a bug.
    // With a player's kills or deaths picked, only the rounds that have one are on the strip.
    const missingLead = rounds[0]?.pistolMissingBefore && !cuts
      ? `<button type="button" class="rv-round is-missing" disabled title="${escapeHtml(
          'Round 1 was missing from this demo file'
        )}">01</button>`
      : '';
    roundsEl.innerHTML = missingLead + rounds
      .map((r, i) => {
        const side = winningSide(r);
        const sideClass = side === 'T' ? 'wt' : 'wct';
        const noted = coachOn && coachNotedFiles.has(r.file);
        const coachClass = noted ? ' has-coach' : '';
        // Sits on the left edge of this chip, which is the divider after the
        // last round of the previous half.
        const swap =
          i > 0 && gapAfterRound(rounds[i - 1].round) > 1
            ? `<span class="rv-round-swap" aria-hidden="true">${dsIcon('side', { size: 12 })}</span>`
            : '';
        const coachHint = noted ? ' · coach notes' : '';
        const cutList = cuts?.byIndex[i];
        const cutCount = cutList ? cutList.reduce((n, c) => n + c.ticks.length, 0) : 0;
        const cutHint = cutCount ? ` · ${cutCount} ${cutCount === 1 ? cuts.kind.replace(/s$/, '') : cuts.kind}` : '';
        return `<button type="button" class="rv-round ${sideClass}${coachClass}" data-index="${i}"${
          cuts && !cutCount ? ' hidden' : ''
        } title="${escapeHtml(
          `Round ${r.round} · ${side} win · ${economyLabel(r.econ1)} vs ${economyLabel(r.econ2)}${coachHint}${cutHint}`
        )}">${swap}${String(r.round).padStart(2, '0')}</button>`;
      })
      .join('');
    markActiveRound();
  }

  function syncCoachRoundChips() {
    roundsEl.querySelectorAll('.rv-round').forEach((b) => {
      const file = files[Number(b.dataset.index)];
      // Coach off means the notes are hidden, so the chips must not advertise
      // rounds the user cannot open anything on.
      const on = coachOn && coachNotedFiles.has(file);
      b.classList.toggle('has-coach', on);
      if (!file || !rounds[Number(b.dataset.index)]) return;
      const r = rounds[Number(b.dataset.index)];
      const side = winningSide(r);
      const coachHint = on ? ' · coach notes' : '';
      b.title = `Round ${r.round} · ${side} win · ${economyLabel(r.econ1)} vs ${economyLabel(r.econ2)}${coachHint}`;
    });
  }

  /** Normalize + expand focus ids (same display name on the roster shares focus). */
  function focusPlayerIdSet() {
    if (!coachFocusPlayers || !coachFocusPlayers.size) return null;
    const set = new Set([...coachFocusPlayers].map((id) => String(id || '')).filter(Boolean));
    if (!set.size) return null;
    const roster = activeMeta?.players || [];
    const names = new Set();
    for (const p of roster) {
      if (set.has(String(p.id || '')) && p.name) names.add(String(p.name));
    }
    if (names.size) {
      for (const p of roster) {
        if (p.id && names.has(String(p.name || ''))) set.add(String(p.id));
      }
    }
    return set;
  }

  /** Keep single-player Autocoach review pinned to that player. */
  function ensureReviewFocus() {
    const id = String(coachReviewPlayerId || '');
    if (!id) return;
    coachFocusPlayers = new Set([id]);
  }

  /** Coach notes that count for the green round chip under the current player filter. */
  function coachNoteVisibleOnChip(n) {
    if (!n || n.kind !== 'coach' || !String(n.text || '').trim()) return false;
    return noteInCoachFocus(n);
  }

  function setCoachNoted(file, notes) {
    if (!file) return;
    const has = (notes || []).some(coachNoteVisibleOnChip);
    if (has) coachNotedFiles.add(file);
    else coachNotedFiles.delete(file);
  }

  function markActiveRound() {
    let activeBtn = null;
    roundsEl.querySelectorAll('.rv-round').forEach((b) => {
      const on = Number(b.dataset.index) === activeIndex;
      b.classList.toggle('active', on);
      if (on) activeBtn = b;
    });
    const side = activeIndex >= 0 ? winningSide(rounds[activeIndex]) : null;
    chromeEl.classList.toggle('wt', side === 'T');
    chromeEl.classList.toggle('wct', side === 'CT');
    activeBtn?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
  }

  roundsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-index]');
    if (!btn) return;
    selectRound(Number(btn.dataset.index), { seek: true });
  });

  // ---- active round's scrubber --------------------------------------------

  function sideOfPlayer(playerId) {
    if (!playerId || !activeMeta?.players) return null;
    const p = activeMeta.players.find((x) => x.id === playerId);
    if (!p) return null;
    if (p.team === 1) return activeMeta.team1Side || 'T';
    if (p.team === 2) return activeMeta.team2Side || 'CT';
    return null;
  }

  function renderActiveMarks() {
    if (activeIndex < 0 || !sequence.at(activeIndex)) {
      marksEl.innerHTML = '';
      phasesEl.innerHTML = '';
      return;
    }
    const item = sequence.at(activeIndex);
    const timing = item.timing;
    const events = activeMeta?.events || item.round?.events || {};
    const span = Math.max(1, timing.officialEndTick - timing.startTick);
    const at = (tick) => Math.max(0, Math.min(1, (tick - timing.startTick) / span));

    // Track background: plant → end dark red; defuse → end greenish.
    const phaseParts = [];
    const plantTick =
      timing.plantTick ?? events.bomb?.find((b) => b.type === 'planted')?.tick ?? null;
    const defuseTick = events.bomb?.find((b) => b.type === 'defused')?.tick ?? null;
    if (plantTick != null) {
      const plantAt = at(plantTick);
      if (defuseTick != null) {
        const defuseAt = at(defuseTick);
        phaseParts.push(
          `<span class="rv-scrub-phase planted" style="left:${plantAt * 100}%;width:${(defuseAt - plantAt) * 100}%"></span>`,
          `<span class="rv-scrub-phase defused" style="left:${defuseAt * 100}%;width:${(1 - defuseAt) * 100}%"></span>`
        );
      } else {
        phaseParts.push(
          `<span class="rv-scrub-phase planted" style="left:${plantAt * 100}%;width:${(1 - plantAt) * 100}%"></span>`
        );
      }
    }
    // The parts of the round a picked player's kills or deaths play.
    for (const c of cuts?.byIndex[activeIndex] || []) {
      const from = at(c.start);
      phaseParts.push(
        `<span class="rv-scrub-phase cut" style="left:${from * 100}%;width:${(at(c.end) - from) * 100}%"></span>`
      );
    }
    phasesEl.innerHTML = phaseParts.join('');

    /** An equipment icon in one colour: the files are white, so the icon is a mask over the colour. */
    const iconMark = (cls, tick, name, color, title = '') => {
      const src = iconSrc(name);
      const mask = src ? `-webkit-mask-image:url(${src});mask-image:url(${src});` : '';
      return `<span class="rv-mark ${cls}" style="left:${at(tick) * 100}%;background:${color};${mask}"${title ? ` title="${title}"` : ''}></span>`;
    };
    const parts = [];
    if (plantTick != null) parts.push(iconMark('plant', plantTick, 'c4', SIDE_COLORS.T.base, 'Bomb planted'));
    if (defuseTick != null) {
      parts.push(
        `<span class="rv-mark defuse" style="left:${at(defuseTick) * 100}%" title="Bomb defused"></span>`
      );
    }
    for (const g of events.grenades || []) {
      const tick = Number(g.throwTick);
      if (!nadeMarkColor(g.type) || !Number.isFinite(tick)) continue;
      const side = sideOfPlayer(g.player);
      parts.push(iconMark('nade', tick, g.type, SIDE_COLORS[side]?.base || nadeMarkColor(g.type)));
    }
    // After the grenades, so a skull is never under one. In the colour of who died, whoever did it: a teamkill reads
    // the same as any other death on that side.
    for (const k of events.kills || []) {
      if (k.tick == null) continue;
      const side = sideOfPlayer(k.victim);
      if (side !== 'T' && side !== 'CT') continue;
      parts.push(
        `<span class="rv-mark kill" style="left:${at(k.tick) * 100}%;color:${SIDE_COLORS[side].base}" title="Kill">${dsIcon('lost', { size: 13 })}</span>`
      );
    }
    const noteList = roundNotes.length ? roundNotes : notesFromMeta(activeMeta);
    // Marks are the team review's record; outside it a note is just a note.
    const markClassFor = (n, coach) => {
      if (!teamReview || !coach) return '';
      return n.mark === 'ok' ? ' mark-ok' : n.mark === 'x' ? ' mark-x' : '';
    };
    for (const n of noteList) {
      if (n.tick == null) continue;
      if (!noteInCoachFocus(n)) continue;
      const label = noteClockLabel(n.tick);
      // Coach notes get the green diamond so they read apart from the round
      // marks around them at a glance.
      const coach = n.kind === 'coach';
      const markCls = markClassFor(n, coach);
      parts.push(
        `<span class="rv-mark ${coach ? 'coach' : 'note'}${markCls}" data-note="${escapeHtml(
          n.id
        )}" style="left:${at(n.tick) * 100}%" title="${
          coach ? 'Coach' : 'Note'
        } · ${escapeHtml(label)}"></span>`
      );
    }
    marksEl.innerHTML = parts.join('');
    syncStratRange();
  }

  let scrubbing = false;
  /** Round index locked for the active drag — scrub never crosses rounds mid-drag. */
  let scrubRoundIndex = -1;
  /** Transport was running when the drag started, so it can be put back. */
  let scrubResume = false;
  /**
   * Whether entering freezetime should still skip forward to the live tick.
   *
   * On by default — playing into a round is meant to land on the first live
   * moment rather than sit through the buy. A drag that deliberately lands in
   * freezetime disarms it for that round, otherwise the frame right after the
   * release would pull the position straight back out from under the user.
   */
  let freezeSkip = true;

  /** Last instant that still belongs to this round (not the next round's t=0). */
  function roundLocalMax(item) {
    if (!item) return 0;
    const tick = 1 / Math.max(1, item.timing?.tickRate || 64);
    return Math.max(0, item.seconds - tick);
  }

  const seekFromEvent = (e) => {
    const index = scrubbing && scrubRoundIndex >= 0 ? scrubRoundIndex : activeIndex;
    const item = sequence.at(index);
    if (!item) return;
    const rect = scrubEl.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    // Cap below the round boundary so locate() does not flip to the next round
    // while the pointer sits on the right edge (that used to cascade every move).
    const local = Math.min(roundLocalMax(item), f * item.seconds);
    // Landing in the buy means the user wants the buy, so stop skipping it.
    const timing = item.timing;
    const freezeSecs = Math.max(
      0,
      (timing.freezeEndTick - timing.startTick) / timing.tickRate
    );
    if (local < freezeSecs) freezeSkip = false;
    playback.seek(sequence.offsetOf(index) + local);
    // The GIF creator's part of the round moves with the timeline.
    gifCreator?.followPlayhead(local);
  };
  /** End a drag: put the transport back the way it was found. */
  const endScrub = () => {
    scrubbing = false;
    scrubRoundIndex = -1;
    view3d?.setScrubbing?.(false);
    if (cuts) {
      const loc = sequence.locate(playback.position);
      if (!nextCut(cuts.byIndex, loc.index, loc.tick)?.inside) cutsSkip = false;
    }
    if (scrubResume) {
      scrubResume = false;
      playback.play();
    }
  };
  scrubEl.addEventListener('pointerdown', (e) => {
    scrubbing = true;
    scrubRoundIndex = activeIndex;
    // The 3D view's sounds drop to 10% for the drag (view3d setScrubbing).
    view3d?.setScrubbing?.(true);
    // The transport is held for the drag. Without this the wall clock keeps
    // pushing the position forward between pointer moves, and a backwards drag
    // is a tug of war against it that the pointer loses.
    scrubResume = playback.playing;
    if (scrubResume) playback.pause();
    scrubEl.setPointerCapture(e.pointerId);
    seekFromEvent(e);
  });
  scrubEl.addEventListener('pointermove', (e) => {
    if (scrubbing) seekFromEvent(e);
  });
  scrubEl.addEventListener('pointerup', (e) => {
    const from = scrubRoundIndex;
    endScrub();
    try {
      scrubEl.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    // Released at the end of a round → enter the next at its start (once).
    const item = sequence.at(from);
    if (!item || from < 0) return;
    const loc = sequence.locate(playback.position);
    if (loc.index !== from) return;
    if (loc.local < roundLocalMax(item) - 1e-6) return;
    const next = cuts ? stepCutRound(cuts.byIndex, from, 1) : from + 1;
    if (next >= 0 && next < files.length) selectRound(next, { seek: true });
  });
  scrubEl.addEventListener('pointercancel', endScrub);

  // ---- round selection ----------------------------------------------------

  /** Rounds already counted this session, so a re-entry is not a second view. */
  const viewedFiles = new Set();

  /**
   * Report one round open.
   *
   * Counted per round rather than per demo: watching six rounds of a match is
   * six looks at it. Counted once per round per open viewer, so bouncing
   * between two rounds does not inflate the number.
   */
  function countRoundView(file) {
    // Home's Continue card reads this. Written for every round, counted once.
    if (file) {
      rememberRound({
        file,
        demoId: statsDemoId || '',
        map: rounds[activeIndex]?.map || '',
        title: `${rounds[activeIndex]?.team1 || 'Team 1'} vs ${
          rounds[activeIndex]?.team2 || 'Team 2'
        }`
      });
    }
    if (!statsDemoId || !file || viewedFiles.has(file)) return;
    viewedFiles.add(file);
    void countDemoView(statsDemoId);
  }

  async function selectRound(index, { seek = true } = {}) {
    if (index < 0 || index >= files.length) return;
    if (index === activeIndex && store.get(files[index])?.isFull) {
      if (seek) {
        if (coachOn) {
          if (!coachScanning) {
            await mergeCoachNotesFor(index);
            renderActiveMarks();
            syncCoachRoundChips();
          }
          enterCoachRoundMoment();
        } else {
          seekRoundEntry(index);
        }
        draw();
      }
      return;
    }

    const file = files[index];
    // A round whose meta AND ticks are both already in hand needs no waterfall:
    // the whole switch runs in one pass below. Without this the provisional
    // paint from fallbackMeta and the real one from meta a microtask later BOTH
    // run, which is two scoreboard rebuilds, two marks rebuilds and two canvas
    // draws on every visit to a round that was already loaded.
    const resident = store.get(file)?.isFull ? peekMeta(file) : null;

    // Legend only for the opening round of a demo session.
    if (activeIndex >= 0 && activeIndex !== index) {
      keysSessionActive = false;
    }

    activeIndex = index;
    syncKeysVisibility();
    // A new round arms the buy skip again — it is only ever disarmed for the
    // round the user dragged into.
    freezeSkip = true;
    cutsSkip = true;
    countRoundView(file);
    drawing.setRound(file);
    ink3d.setRound(file);
    onRound?.(rounds[index]);
    syncBookmark();
    renderer._prevHealth?.fill?.(-1);
    renderer._damageTick?.fill?.(-1);
    killFeedKey = '';
    duelFeedKey = '';
    if (killfeedEl) killfeedEl.innerHTML = '';
    if (duelFeedEl) {
      duelFeedEl.innerHTML = '';
      duelFeedEl.hidden = true;
    }
    // Drop previous-round presence immediately so the first draw after a skip
    // cannot soft-paint with another round's visit log.
    zonePresence = null;
    resetZoneVisionCache(zoneVisionCache);
    // Same class of sticky-cache bug as zone vision: a holding draw with
    // fallbackMeta can poison per-round duel windows under this file key.
    if (duelsOn) duelOverlay.reset();
    // The dock is a fixture of the side panel, not a popover that belongs to
    // one round: switching rounds refills it rather than closing it.
    if (coachPicking) hideCoachPick();
    syncKeysVisibility();
    // Pause early in coach mode so freezetime auto-skip can't race the seek.
    if (coachOn && seek) {
      playback.pause();
      syncPlayButton();
    }

    // Chrome from the real meta when it is resident, from the summary when it
    // is not. Coach still waits for the full pair — analysing earlier caches a
    // series built from the previous round's meta against this round's track.
    activeMeta = resident || fallbackMeta(rounds[index]);
    sync3dMap();
    if (resident) adoptRoundMeta(index, resident);
    else markActiveRound();
    realignPovToFollowSide();
    renderScoreboards();
    loadNotesFromMeta(true);
    renderActiveMarks();
    if (!boardEl.hidden) renderScoreboard();
    if (resident && !coachOn && cutsPanel.hidden) autoOpenNotesIfPresent();

    if (seek) playback.seek(entryOffsetOf(index), { emit: false });
    syncLoading();
    clearPlayerStates();
    if (chartOn) {
      chartsEl.hidden = false;
      syncSideWinrates(null);
    }
    // Only the not-yet-resident path needs a holding frame; the resident path
    // draws once at the end with everything already correct.
    if (!resident) draw();

    // Re-aim the background prefetch at where the user now is.
    store.warm(files, index);

    if (resident) {
      // Map is per-selection and normally already loaded, but a mixed-map
      // selection must not draw this round onto the previous round's radar.
      const want = rounds[index].map || activeMeta.map;
      if (want && renderer.mapCode !== want) {
        await renderer.setMap(want);
        if (destroyed || activeIndex !== index) return;
      }
    } else {
      const mapCode = rounds[index].map || activeMeta.map;
      const [meta] = await Promise.all([
        metaFor(file),
        store.loadFull(file),
        mapCode ? renderer.setMap(mapCode) : Promise.resolve()
      ]);
      if (destroyed || activeIndex !== index) return;

      if (meta) {
        activeMeta = meta;
        // The holding draw may have built a control sim from fallbackMeta (often
        // with empty players). That sim key can match the full meta's
        // ticks/sides, so soft control would stay empty until the zone overlay
        // is toggled. Drop it.
        resetZoneVisionCache(zoneVisionCache);
        // Same for duel fight windows cached under this round key.
        if (duelsOn) duelOverlay.reset();
        adoptRoundMeta(index, meta);
        realignPovToFollowSide();
        renderScoreboards();
        loadNotesFromMeta(true);
        renderActiveMarks();
        if (!coachOn && cutsPanel.hidden) autoOpenNotesIfPresent();
        if (!cutsPanel.hidden) renderCutsPanel();
      }
    }
    // The GIF range and its cameras belong to the round they were set on.
    gifCreator?.roundChanged();

    // Zones / chart / duels all need the map network; duels also need a clean
    // overlay pass once real meta is in place (flag stays on across rounds).
    if (zonesOn || chartOn) await refreshZonePresence();
    else if (duelsOn) await ensureZoneNetwork();
    if (chartOn) {
      // No cache purge here any more. It existed so a series built during the
      // holding paint (fallback meta) could not survive as this round's chart
      // — but coachFor / mapControlFor now refuse to CACHE such a build at
      // all, so the purge only did one thing in practice: throw away a good
      // series and recompute the win chart from the full track on every
      // revisit of a round already watched.
      syncWinChart();
    }
    if (coachOn) {
      // During the initial full-match scan, do not analyse on click — wait for
      // the preload→analyse pass to finish so every round is covered once.
      if (!coachScanning) {
        await mergeCoachNotesFor(index);
        renderActiveMarks();
        syncCoachRoundChips();
      } else {
        loadNotesFromMeta(true);
        renderActiveMarks();
        syncCoachRoundChips();
      }
      if (seek) enterCoachRoundMoment();
    } else if (seek) {
      seekRoundEntry(index);
    }
    draw();
    // Last, so nothing above can seek back over the moment the link asked for.
    applyStartAt();
  }

  /**
   * Fold a round's real meta into the strip and the timeline.
   *
   * Shared by both halves of selectRound so a resident round and a freshly
   * fetched one end up in exactly the same state.
   */
  function adoptRoundMeta(index, meta) {
    const sideChanged =
      (meta.winnerSide && meta.winnerSide !== rounds[index].winnerSide) ||
      (meta.team1Side && meta.team1Side !== rounds[index].team1Side);
    if (meta.winnerSide) rounds[index].winnerSide = meta.winnerSide;
    if (meta.team1Side) rounds[index].team1Side = meta.team1Side;
    if (meta.team2Side) rounds[index].team2Side = meta.team2Side;
    if (meta.winner === 1 || meta.winner === 2) rounds[index].winner = meta.winner;
    if (meta.freezeEndTick != null || meta.tickRate) syncSequenceTiming(index, meta);
    if (sideChanged) renderRoundStrip();
    else markActiveRound();
  }

  /**
   * Patch one round's timing into the sequence without refetching the others.
   *
   * Skipped when this round's timing is already what the sequence holds, which
   * is the case for every round visited a second time: rebuilding it there cost
   * a fresh RoundSequence over the whole match plus a re-seek, to arrive at
   * exactly the offsets already in place.
   */
  function syncSequenceTiming(index, meta) {
    const merged = { ...fallbackMeta(rounds[index]), ...meta };
    const held = sequence.at(index)?.round;
    if (held && sameTiming(timingFor(held), timingFor(merged))) return;
    const pos = playback.position;
    const list = rounds.map((r, i) =>
      i === index ? merged : sequence.at(i)?.round || fallbackMeta(r)
    );
    sequence = new RoundSequence(list);
    playback.setDuration(sequence.duration);
    playback.seek(Math.min(pos, playback.duration), { emit: false });
  }

  const sameTiming = (a, b) =>
    a.tickRate === b.tickRate &&
    a.startTick === b.startTick &&
    a.freezeEndTick === b.freezeEndTick &&
    a.plantTick === b.plantTick &&
    a.endTick === b.endTick &&
    a.officialEndTick === b.officialEndTick;

  function syncZonesBtn() {
    zonesBtn?.classList.toggle('active', zonesOn);
  }

  function syncDuelsBtn() {
    duelsBtn?.classList.toggle('active', duelsOn);
  }

  /**
   * The duel network for this tick, or null when the tool is off or the map
   * geometry it needs has not loaded.
   *
   * Also rebuilds the hit-test geometry in CSS pixels, because that is only
   * knowable once the view transform for this frame is known, and doing it here
   * means hovering never has to project anything itself.
   */
  function duelOverlayForTick(tick, pov = null) {
    duelHitLines = [];
    if (!duelsOn || !zoneNetwork || !activeMeta?.players?.length) return null;
    const mapCode = renderer.mapCode || activeMeta.map || '';
    prepareZones(zoneNetwork, mapCode);
    if (!hasControlField(zoneNetwork)) return null;
    const file = files[activeIndex];
    const entry = store.get(file);
    // Coarse tick data interpolates over a second and a half, which makes
    // movement speed and view angles meaningless. Better to draw nothing than
    // to draw confident numbers derived from them.
    if (!entry?.isFull) return null;
    const track = entry.full;
    if (!track) return null;

    const overlay = duelOverlay.compute({
      meta: activeMeta,
      track,
      tick,
      network: zoneNetwork,
      mapCode,
      roundKey: file,
      hover: duelHover,
      radarLevel: renderer.radarLevel || 'default'
    });
    if (!overlay) return null;
    // Team POV: a pair line to an enemy nobody can see is the position the
    // droplet was withheld to protect. Filtered here rather than at the
    // renderer so the hit test below inherits it and hovering cannot get it
    // back either.
    const shown = pov ? povDuelOverlay(overlay, pov.side, pov.seen) : overlay;

    const { w, h } = renderer.resize();
    const t = renderer.viewTransform(w, h);
    const toCss = (wx, wy) => {
      const p = renderer.project(t, wx, wy, {});
      return { x: p.x / renderer.dpr, y: p.y / renderer.dpr };
    };
    for (const line of shown.lines) {
      const a = toCss(line.ax, line.ay);
      const b = toCss(line.bx, line.by);
      duelHitLines.push({ aSlot: line.aSlot, bSlot: line.bSlot, ax: a.x, ay: a.y, bx: b.x, by: b.y });
    }
    return shown;
  }

  /** Distance from a point to a segment, in the same units as both. */
  function distToSegment(px, py, x0, y0, x1, y1) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - x0) * dx + (py - y0) * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return Math.hypot(px - (x0 + dx * t), py - (y0 + dy * t));
  }

  /**
   * Which duel the cursor is on, if any.
   *
   * A pair is hit either by its line or by sitting on one of its two players,
   * which is what makes "hover a player" work without a separate player hit
   * test: a player's own position is the endpoint of every line they are in,
   * and the nearest of those wins.
   */
  function duelAt(clientX, clientY) {
    if (!duelHitLines.length) return null;
    const rect = mapEl.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    let best = null;
    // Droplets are larger than a line stroke; give endpoints more reach so
    // "hover the player" reliably picks a fight without needing the line.
    let bestDist = 14;
    for (const line of duelHitLines) {
      const dLine = distToSegment(px, py, line.ax, line.ay, line.bx, line.by);
      const dA = Math.hypot(px - line.ax, py - line.ay);
      const dB = Math.hypot(px - line.bx, py - line.by);
      const d = Math.min(dLine, dA, dB);
      if (d < bestDist) {
        bestDist = d;
        best = line;
      }
    }
    return best ? { aSlot: best.aSlot, bSlot: best.bSlot } : null;
  }

  /** The zone network on its way, so every caller shares the one request. */
  let zoneLoading = null;

  /** Load map positions (shared zone network) when the overlay is on. */
  async function ensureZoneNetwork() {
    const map = activeMeta?.map || rounds[activeIndex]?.map || '';
    if (!map) {
      zoneNetwork = null;
      zoneNetworkMap = '';
      coachSmokesArchive = null;
      coachSmokesMap = '';
      return null;
    }
    if (zoneNetwork && zoneNetworkMap === map) {
      if (coachSmokesMap !== map) await ensureCoachSmokes(map);
      return zoneNetwork;
    }
    // The win chart asks every frame until this lands. Without this each ask was
    // another request, and each new request threw away the answer to the one
    // before: ~100 a second that kept going for as long as the demo played,
    // holding up everything else on the connection, the 3D map pack included.
    if (zoneLoading?.map === map) return zoneLoading.promise;
    const load = ++zoneLoadId;
    const loading = { map, promise: null };
    zoneLoading = loading;
    loading.promise = fetchZoneNetwork(map, load).finally(() => {
      if (zoneLoading === loading) zoneLoading = null;
    });
    return loading.promise;
  }

  async function fetchZoneNetwork(map, load) {
    try {
      const [net] = await Promise.all([fetchZones(map), ensureCoachSmokes(map)]);
      if (destroyed || load !== zoneLoadId) return zoneNetwork;
      zoneNetwork = net;
      zoneNetworkMap = map;
      zonePresenceCache.clear();
      mapControlCache.clear();
      mapControlJob = null;
      // Win% series may have been built without map-control; rebuild with it.
      coachCache.clear();
      return zoneNetwork;
    } catch {
      if (load === zoneLoadId) {
        // Still allow dynamic map control with an empty slim network.
        zoneNetwork = {
          map,
          visionBlocks: [],
          elevated: [],
          underpasses: [],
          ledges: [],
          bombSites: { a: [], b: [] },
          keyZones: { a: [], b: [] },
          updatedAt: 0
        };
        zoneNetworkMap = map;
        await ensureCoachSmokes(map);
      }
      return zoneNetwork;
    }
  }

  async function ensureCoachSmokes(map) {
    const code = String(map || '').toUpperCase();
    if (!code) {
      coachSmokesArchive = null;
      coachSmokesMap = '';
      return null;
    }
    if (coachSmokesArchive && coachSmokesMap === code) return coachSmokesArchive;
    try {
      coachSmokesArchive = await loadCoachSmokes(code);
      coachSmokesMap = code;
    } catch {
      coachSmokesArchive = { map: code, smokes: [] };
      coachSmokesMap = code;
    }
    return coachSmokesArchive;
  }

  /** Recompute first-visit ticks for the active round (cached once the round is full). */
  async function refreshZonePresence() {
    zonePresence = null;
    // Needed for the positions overlay and for map-control win% (chart / coach).
    if (!zonesOn && !chartOn) return;
    const net = await ensureZoneNetwork();
    if (!net || !activeMeta) return;
    const mapCode = renderer.mapCode || activeMeta.map || '';
    prepareZones(net, mapCode);
    if (!hasControlField(net)) return;
    const file = files[activeIndex];
    const entry = store.get(file);
    if (entry?.isFull && zonePresenceCache.has(file)) {
      zonePresence = zonePresenceCache.get(file);
      return;
    }
    const track = entry?.full || store.track(file);
    if (!track) return;
    const presence = buildZonePresence({
      meta: activeMeta,
      track,
      network: net,
      mapCode,
      radarImage: renderer.image
    });
    if (!presence) return;
    zonePresence = presence;
    // Only cache full-resolution presence so a coarse pass is not sticky.
    if (entry?.isFull) zonePresenceCache.set(file, presence);
  }

  function zoneOverlayForTick(tick) {
    if (!zonesOn || !zoneNetwork) return null;
    const mapCode = renderer.mapCode || activeMeta?.map || '';
    prepareZones(zoneNetwork, mapCode);
    if (!hasControlField(zoneNetwork)) return null;
    const file = files[activeIndex];
    const track = store.get(file)?.full || store.track(file) || null;
    const paint = computeZonePaint({
      meta: activeMeta,
      states,
      network: zoneNetwork,
      tick,
      presence: zonePresence,
      mapCode,
      radarImage: renderer.image,
      grenades: activeMeta.events?.grenades || [],
      visionCache: zoneVisionCache,
      track,
      level: renderer.radarLevel || 'default'
    });
    // Under POV, possession is only ever the chosen team's own. Ground the
    // other side is taking is not something this team can see happening.
    const side = povSideNow();
    return { network: zoneNetwork, paint: side ? povZonePaint(paint, side) : paint };
  }

  // ---- team POV -----------------------------------------------------------

  /** The chosen team's side in the active round, or '' when POV is off. */
  function povSideNow() {
    if (!povTeam || !activeMeta) return '';
    const side = povTeam === 1 ? activeMeta.team1Side : activeMeta.team2Side;
    return side === 'T' || side === 'CT' ? side : '';
  }

  /** The name of the team POV is following, for the button's tooltip. */
  function povTeamName() {
    if (!povTeam) return '';
    const info = povTeam === 1 ? activeMeta?.team1 : activeMeta?.team2;
    return info?.name || `Team ${povTeam}`;
  }

  /**
   * Enemy slots the chosen team can see right now, or null when POV is off.
   *
   * Needs the zone network for line of sight. Without it every line is clear,
   * which is a worse answer than none but not a wrong one: the field of view
   * and range tests still apply, and the network is normally in hand by the
   * time the first frame with a POV team is drawn.
   */
  function povFrameFor(tick) {
    const side = povSideNow();
    if (!side) return null;
    return {
      side,
      seen: povVision.seenAt({
        meta: activeMeta,
        states,
        network: zoneNetwork,
        mapCode: renderer.mapCode || activeMeta?.map || '',
        tick,
        tickRate: activeMeta?.tickRate || 64,
        povSide: side,
        roundKey: files[activeIndex] || ''
      })
    };
  }

  /** Team number (1|2) playing `side` this round, or 0 if unknown. */
  function teamForSide(side) {
    if (!activeMeta || (side !== 'T' && side !== 'CT')) return 0;
    if (activeMeta.team1Side === side) return 1;
    if (activeMeta.team2Side === side) return 2;
    return 0;
  }

  /**
   * Keep the eye on the same side through halftime. When T↔CT swap, the
   * selected team flips so T red stays T and CT blue stays CT.
   */
  function realignPovToFollowSide() {
    if (!povFollowSide) return;
    const next = teamForSide(povFollowSide);
    if (!next) return;
    if (next !== povTeam) {
      povTeam = next;
      povVision.reset();
    }
    syncPovBtn();
  }

  function syncPovBtn() {
    if (immerseBtn) {
      immerseBtn.classList.toggle('active', mode3d && immerse3d);
      immerseBtn.title = immerse3d ? 'Show the sidebars (V)' : 'Hide the sidebars (V)';
    }
    if (!povBtn) return;
    // In 3D the sidebars switch sits in the transport (V); this one is 2D's team POV.
    povBtn.hidden = mode3d;
    const side = povSideNow();
    povBtn.classList.toggle('active', mode3d ? immerse3d : Boolean(povTeam));
    povBtn.classList.toggle('pov-t', !mode3d && side === 'T');
    povBtn.classList.toggle('pov-ct', !mode3d && side === 'CT');
    povBtn.title = mode3d
      ? immerse3d
        ? 'View: sidebars hidden. V to show them'
        : 'View: hide both team sidebars'
      : povTeam
        ? `Team POV: ${povTeamName()} (${side}). Click for the other team, again to turn it off.`
        : 'Team POV: one team’s map control and only the enemies they can see';
  }

  /** Stacked (phone) layout: sidebars optional; when off the map fills. */
  /**
   * The rosters overlay the map now, so there is no layout to switch between:
   * what is left is coach mode's ability to clear them off a phone screen.
   */
  function syncRostersLayout() {
    const hideRosters = stackedQuery.matches && !rostersOn;
    el.classList.toggle('rosters-hidden', hideRosters);
    // Force the columns off in the DOM too: display:flex on .rv-team-col
    // outranks the UA [hidden] rule without an explicit [hidden] override.
    for (const col of el.querySelectorAll('.rv-team-col')) {
      col.hidden = hideRosters;
    }
    syncChromeInset();
    if (!destroyed) draw();
  }

  function clearPlayerStates() {
    for (let i = 0; i < 10; i++) states[i] = null;
  }

  // ---- scoreboards --------------------------------------------------------

  // playerRows is declared at the top of the factory; see the note there.
  function indexPlayerRows() {
    playerRows.clear();
    for (const root of el.querySelectorAll('.rv-player')) {
      const slot = Number(root.dataset.slot);
      if (!Number.isFinite(slot)) continue;
      playerRows.set(slot, {
        root,
        hp: root.querySelector('.rv-player-hp'),
        inv: root.querySelector('.rv-player-inv')
      });
    }
  }

  function renderScoreboards() {
    if (!activeMeta) return;
    const t1 = activeMeta.team1 || { name: 'Team 1' };
    const t2 = activeMeta.team2 || { name: 'Team 2' };
    const wins = countWins();
    // Panels follow live sides when known (T left / CT right like most 2D viewers).
    const s1 = activeMeta.team1Side;
    const s2 = activeMeta.team2Side;
    let leftScore;
    let rightScore;
    let leftSide;
    let rightSide;
    // Which roster team each panel ended up holding, so POV can hide the other
    // one. The panels swap with the sides, so the markup's data-team is not it.
    let leftTeam;
    let rightTeam;
    if (s1 === 'CT' && s2 === 'T') {
      specToSlot.clear();
      slotToSpec.clear();
      team1El.innerHTML = teamHtml(2, 'T', 'left');
      team2El.innerHTML = teamHtml(1, 'CT', 'right');
      leftScore = wins.team2;
      rightScore = wins.team1;
      leftSide = 'T';
      rightSide = 'CT';
      leftTeam = 2;
      rightTeam = 1;
    } else {
      specToSlot.clear();
      slotToSpec.clear();
      team1El.innerHTML = teamHtml(1, s1 || 'T', 'left');
      team2El.innerHTML = teamHtml(2, s2 || 'CT', 'right');
      leftScore = wins.team1;
      rightScore = wins.team2;
      leftSide = s1 || 'T';
      rightSide = s2 || 'CT';
      leftTeam = 1;
      rightTeam = 2;
    }
    scoreLeftEl.textContent = String(leftScore);
    scoreRightEl.textContent = String(rightScore);
    scoreLeftEl.dataset.side = leftSide;
    scoreRightEl.dataset.side = rightSide;
    // Team identity moved off the sidebars and onto the clock, so the two are
    // read together with the score and the odds they belong to.
    const leftInfo = leftTeam === 2 ? t2 : t1;
    const rightInfo = rightTeam === 2 ? t2 : t1;
    clockTeamLeftEl.textContent = leftInfo.name || `Team ${leftTeam}`;
    clockTeamRightEl.textContent = rightInfo.name || `Team ${rightTeam}`;
    clockTeamLeftEl.dataset.side = leftSide;
    clockTeamRightEl.dataset.side = rightSide;
    oddsLeftEl.dataset.side = leftSide;
    oddsRightEl.dataset.side = rightSide;
    // Team POV: one roster on the sidebar. The other side's HP, buy and
    // inventory are exactly the information the mode exists to withhold, so the
    // panel is emptied rather than hidden and syncScoreboard stops feeding it.
    // The grid column stays where it is: the map should not resize on a toggle.
    const hideLeft = Boolean(povTeam) && leftTeam !== povTeam;
    const hideRight = Boolean(povTeam) && rightTeam !== povTeam;
    if (hideLeft) team1El.innerHTML = '';
    if (hideRight) team2El.innerHTML = '';
    team1El.hidden = hideLeft;
    team2El.hidden = hideRight;
    // Team names arrive with the round, so the POV tooltip is refreshed here
    // rather than only when the button is clicked.
    syncPovBtn();
    indexPlayerRows();
    syncPovHighlight();
  }

  function countWins() {
    let team1 = 0;
    let team2 = 0;
    for (let i = 0; i < activeIndex; i++) {
      if (rounds[i].winner === 1) team1++;
      else team2++;
    }
    return { team1, team2 };
  }

  function teamHtml(team, side, column) {
    const players = (activeMeta.players || []).filter((p) => p.team === team);
    const rows = players
      .map((p, i) => {
        const st = activeMeta.stats?.[p.id] || {};
        const spec = specKeyForSeat(column, i);
        specToSlot.set(spec, p.slot);
        slotToSpec.set(p.slot, spec);
        return `
        <div class="rv-player" data-slot="${p.slot}" data-id="${escapeHtml(p.id)}" data-side="${escapeHtml(side || '')}" data-spec="${spec}">
          <div class="rv-player-hp-row">
            <div class="rv-player-pill">
              <span class="rv-player-hp" data-slot="${p.slot}"></span>
              <span class="rv-player-name"><span class="rv-player-num">${spec}. </span>${escapeHtml(p.name || p.id)}</span>
            </div>
            <button type="button" class="rv-player-gear" title="Utility preview" aria-label="Utility preview of ${escapeHtml(p.name || p.id)}">${dsIcon('settings')}</button>
            <span class="rv-player-money">$${st.money ?? 0}</span>
          </div>
          <div class="rv-player-inv" data-slot="${p.slot}"></div>
        </div>`;
      })
      .join('');
    // No name, no side badge, no score: the sidebar is HP, buy and inventory.
    // All three of those moved to the clock row, where they read as one line.
    return `<div class="rv-players">${rows}</div>`;
  }

  function armorIconSrc(inv) {
    if (inv?.helmet) return helmetSvg;
    if (inv?.armor) return kevlarSvg;
    return nokevlarSvg;
  }

  function armorIconKey(inv) {
    if (inv?.helmet) return 'helmet';
    if (inv?.armor) return 'kevlar';
    return 'nokevlar';
  }

  function invHtml(inv) {
    if (!inv) return '';
    const armorSrc = armorIconSrc(inv);
    const parts = [];
    parts.push(
      `<span class="rv-inv-armor"><img class="rv-inv-icon" src="${armorSrc}" alt="" data-item="${armorIconKey(inv)}" draggable="false" /></span>`
    );
    const gunClass = inv.holdingPrimary
      ? 'rv-inv-icon rv-inv-gun is-held'
      : 'rv-inv-icon rv-inv-gun is-dim';
    parts.push(
      `<span class="rv-inv-primary">${
        inv.primary ? iconImgHtml(inv.primary, gunClass) : ''
      }</span>`
    );
    let heldUtilMarked = false;
    const util = (inv.util || [])
      .map((u) => {
        const held = !heldUtilMarked && inv.holdingUtil && u === inv.holdingUtil;
        if (held) heldUtilMarked = true;
        return iconImgHtml(u, held ? 'rv-inv-icon rv-inv-nade is-held' : 'rv-inv-icon rv-inv-nade is-dim');
      })
      .join('');
    parts.push(`<span class="rv-inv-util">${util}</span>`);
    return parts.join('');
  }

  // ---- kill feed ----------------------------------------------------------

  const KILLFEED_MAX = 6;

  function playerRecord(id) {
    if (!id || !activeMeta?.players) return null;
    return activeMeta.players.find((p) => p.id === id) || null;
  }

  function killfeedNameClass(playerId) {
    const side = sideOfPlayer(playerId);
    if (side === 'T') return 'side-t';
    if (side === 'CT') return 'side-ct';
    return '';
  }

  function killRowHtml(k) {
    const attacker = playerRecord(k.attacker);
    const victim = playerRecord(k.victim);
    const attackerName = attacker?.name || k.attacker || '';
    const victimName = victim?.name || k.victim || '?';
    const gun = iconImgHtml(k.weapon || 'knife', 'rv-killfeed-gun');
    const hs = k.headshot
      ? '<span class="rv-killfeed-hs" role="img" aria-label="Headshot" title="Headshot"></span>'
      : '';
    const left = attackerName
      ? `<span class="rv-killfeed-name ${killfeedNameClass(k.attacker)}">${escapeHtml(
          attackerName
        )}</span>`
      : '';
    return `<div class="rv-killfeed-row">
      ${left}
      <span class="rv-killfeed-weapon">${gun}${hs}</span>
      <span class="rv-killfeed-name ${killfeedNameClass(k.victim)}">${escapeHtml(victimName)}</span>
    </div>`;
  }

  function syncKillFeed(tick = 0) {
    if (!killfeedEl || !activeMeta) return;
    const all = activeMeta.events?.kills || [];
    const happened = [];
    for (const k of all) {
      if (k.tick <= tick) happened.push(k);
    }
    // Oldest of the recent kills at the top; newest appears at the bottom.
    const recent = happened.slice(-KILLFEED_MAX);
    // Include sides so colors refresh when round meta lands (roster team ≠ live side).
    const key = `${activeMeta.team1Side}|${activeMeta.team2Side}|${recent
      .map((k) => `${k.tick}:${k.attacker}:${k.victim}:${k.weapon}`)
      .join('|')}`;
    if (key === killFeedKey) return;
    killFeedKey = key;
    killfeedEl.innerHTML = recent.map((k) => killRowHtml(k)).join('');
  }

  /**
   * Live engagements in their own panel below the kill-feed slot: each active
   * duel and the model's win chances, updating as the fight develops. Anchored
   * independently so kill rows do not shove this block up and down.
   */
  function syncDuelFeed(overlay) {
    if (!duelFeedEl) return;
    if (!duelsOn || !overlay || !activeMeta) {
      if (duelFeedKey !== '') {
        duelFeedKey = '';
        duelFeedEl.innerHTML = '';
        duelFeedEl.hidden = true;
      }
      return;
    }
    const active = (overlay.lines || []).filter((l) => l.active);
    const key = active
      .map(
        (l) =>
          `${l.aSlot}:${l.bSlot}:${Math.round(l.pa * 1000)}:${Math.round(l.pb * 1000)}`
      )
      .join('|');
    if (key === duelFeedKey) return;
    duelFeedKey = key;
    if (!active.length) {
      duelFeedEl.innerHTML = '';
      duelFeedEl.hidden = true;
      return;
    }
    const bySlot = new Map((activeMeta.players || []).map((p) => [p.slot, p]));
    const sideClass = (side) => (side === 'T' ? 'side-t' : side === 'CT' ? 'side-ct' : '');
    duelFeedEl.hidden = false;
    duelFeedEl.innerHTML = `<div class="rv-duel-feed-label">Engagements</div>${active
      .map((l) => {
        const a = bySlot.get(l.aSlot);
        const b = bySlot.get(l.bSlot);
        const aName = escapeHtml(a?.name || `P${l.aSlot}`);
        const bName = escapeHtml(b?.name || `P${l.bSlot}`);
        const pa = Math.round(l.pa * 100);
        const pb = Math.round(l.pb * 100);
        return `<div class="rv-duel-feed-row">
          <span class="rv-duel-feed-name ${sideClass(l.aSide)}">${aName}</span>
          <span class="rv-duel-feed-odds" title="Predicted win chance">
            <b class="${sideClass(l.aSide)}">${pa}%</b>
            <span class="rv-duel-feed-sep">–</span>
            <b class="${sideClass(l.bSide)}">${pb}%</b>
          </span>
          <span class="rv-duel-feed-name ${sideClass(l.bSide)}">${bName}</span>
        </div>`;
      })
      .join('')}`;
  }

  function syncScoreboard(tick = 0) {
    if (!activeMeta) return;
    const weapons = activeMeta.weapons || [];
    const grenades = activeMeta.events?.grenades || [];
    for (const p of activeMeta.players || []) {
      const s = states[p.slot];
      if (!s) continue;
      const row = playerRows.get(p.slot);
      if (!row) continue;
      const { root, hp, inv: invEl } = row;
      root.classList.toggle('dead', !s.alive);
      const side = s.side || root.dataset.side;
      if (side) root.dataset.side = side;
      if (hp) {
        const pct = s.alive ? Math.max(0, Math.min(100, s.health)) : 0;
        hp.style.width = `${pct}%`;
      }
      if (!invEl) continue;
      const st = activeMeta.stats?.[p.id] || {};
      const inv = inventoryAt({
        loadout: st.loadout || [],
        grenades,
        itemEvents: activeMeta.events?.items || [],
        playerId: p.id,
        tick,
        state: s,
        activeWeapon: weapons[s.weapon] || ''
      });
      const key = `${inv.primary}|${inv.holdingPrimary ? 1 : 0}|${inv.holdingUtil || ''}|${armorIconKey(inv)}|${(inv.util || []).join(',')}|${s.alive ? 1 : 0}`;
      if (invEl.dataset.key !== key) {
        invEl.dataset.key = key;
        invEl.innerHTML = s.alive ? invHtml(inv) : '';
      }
    }
    syncPovHighlight();
  }

  function syncPovHighlight() {
    const slot = mode3d && view3d ? view3d.povSlot : -1;
    playerRows.forEach((row, s) => {
      row.root.classList.toggle('is-pov', s === slot);
    });
  }

  // ---- zoom / pan ---------------------------------------------------------

  function cancelViewAnim() {
    if (viewAnimRaf) {
      cancelAnimationFrame(viewAnimRaf);
      viewAnimRaf = 0;
    }
  }

  function easeOutCubic(t) {
    return 1 - (1 - t) ** 3;
  }

  /** Pan offsets that place radar pixel (rx, ry) at the canvas center at `zoom`. */
  function panToCenterRadar(rx, ry, zoom) {
    const { w, h } = renderer.resize();
    const dpr = renderer.dpr;
    const top = (renderer.viewInset.top || 0) * dpr;
    const right = (renderer.viewInset.right || 0) * dpr;
    const bottom = (renderer.viewInset.bottom || 0) * dpr;
    const left = (renderer.viewInset.left || 0) * dpr;
    const boxW = Math.max(1, w - left - right);
    const boxH = Math.max(1, h - top - bottom);
    const scale = (Math.min(boxW, boxH) / RADAR_SIZE) * zoom;
    const ox = w / 2 - rx * scale;
    const oy = h / 2 - ry * scale;
    return {
      panX: (ox - left - (boxW - RADAR_SIZE * scale) / 2) / dpr,
      panY: (oy - top - (boxH - RADAR_SIZE * scale) / 2) / dpr
    };
  }

  function animateViewTo({ zoom, panX, panY }, ms = COACH_FOCUS_MS) {
    cancelViewAnim();
    const fromZ = renderer.zoom;
    const fromX = renderer.panX;
    const fromY = renderer.panY;
    const toZ = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
    const t0 = performance.now();
    const step = (now) => {
      const u = Math.min(1, (now - t0) / Math.max(1, ms));
      const e = easeOutCubic(u);
      renderer.zoom = fromZ + (toZ - fromZ) * e;
      renderer.panX = fromX + (panX - fromX) * e;
      renderer.panY = fromY + (panY - fromY) * e;
      syncPanCursor();
      draw();
      if (u < 1) viewAnimRaf = requestAnimationFrame(step);
      else viewAnimRaf = 0;
    };
    viewAnimRaf = requestAnimationFrame(step);
  }

  /**
   * Soft-zoom toward the given player ids at `tick` (radar centroid).
   * Used when opening a coach mistake so the map settles on the people involved.
   */
  function focusPlayersAtTick(playerIds, tick) {
    const ids = (playerIds || []).filter(Boolean);
    if (!ids.length || !activeMeta || activeIndex < 0) return;
    const file = files[activeIndex];
    const track = store.get(file)?.full || store.track(file);
    if (!track) return;
    const byId = new Map((activeMeta.players || []).map((p) => [p.id, p]));
    const scratch = [];
    track.sampleAll(tick, scratch);
    const radarPts = [];
    const tmp = {};
    const mapCode = renderer.mapCode || activeMeta.map || '';
    for (const id of ids) {
      const p = byId.get(id);
      if (!p || p.slot == null) continue;
      const s = scratch[p.slot];
      if (!s || !Number.isFinite(s.x) || !Number.isFinite(s.y)) continue;
      worldToRadar(mapCode, s.x, s.y, tmp);
      if (!Number.isFinite(tmp.x) || !Number.isFinite(tmp.y)) continue;
      radarPts.push({ x: tmp.x, y: tmp.y });
    }
    if (!radarPts.length) return;
    let cx = 0;
    let cy = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of radarPts) {
      cx += p.x;
      cy += p.y;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    cx /= radarPts.length;
    cy /= radarPts.length;
    const span = Math.max(maxX - minX, maxY - minY, 1);
    let zoom = COACH_FOCUS_ZOOM;
    if (radarPts.length > 1) {
      // Keep the group framed without crushing the mild single-player zoom.
      zoom = Math.max(1.45, Math.min(COACH_FOCUS_ZOOM, (0.42 * RADAR_SIZE) / span));
    }
    const pan = panToCenterRadar(cx, cy, zoom);
    animateViewTo({ zoom, panX: pan.panX, panY: pan.panY });
  }

  function setZoom(next, anchorX, anchorY) {
    cancelViewAnim();
    const prev = renderer.zoom;
    const z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
    if (z === prev) {
      if (z <= MIN_ZOOM) {
        renderer.panX = 0;
        renderer.panY = 0;
      }
      return;
    }

    if (z <= MIN_ZOOM) {
      renderer.zoom = MIN_ZOOM;
      renderer.panX = 0;
      renderer.panY = 0;
    } else if (Number.isFinite(anchorX) && Number.isFinite(anchorY)) {
      // Keep the world point under the cursor stable while zooming.
      const rect = canvas.getBoundingClientRect();
      const { w, h } = renderer.resize();
      const t0 = renderer.viewTransform(w, h);
      const cx = ((anchorX - rect.left) / rect.width) * w;
      const cy = ((anchorY - rect.top) / rect.height) * h;
      const worldX = (cx - t0.ox) / t0.scale;
      const worldY = (cy - t0.oy) / t0.scale;
      renderer.zoom = z;
      const t1 = renderer.viewTransform(w, h);
      renderer.panX += (cx - (worldX * t1.scale + t1.ox)) / renderer.dpr;
      renderer.panY += (cy - (worldY * t1.scale + t1.oy)) / renderer.dpr;
    } else {
      renderer.zoom = z;
    }
    syncPanCursor();
    draw();
    syncMomentUrl({ immediate: true });
  }

  function syncPanCursor() {
    const canPan = renderer.zoom > MIN_ZOOM && !drawing.enabled;
    mapEl.classList.toggle('can-pan', canPan);
    mapEl.classList.toggle('drawing', drawing.enabled && !drawing.erasing);
    mapEl.classList.toggle('erasing', drawing.enabled && drawing.erasing);
  }

  function wheelOn3dView(e) {
    const t = e.target;
    if (!t) return false;
    if (t === view3d?.canvas || t.classList?.contains('rv-3d-canvas')) return true;
    if (typeof t.closest === 'function' && t.closest('.c3-xray-labels, .c3-flash')) return true;
    return false;
  }

  function spectateBySpec(spec) {
    if (!mode3d || !view3d) return false;
    const slot = specToSlot.get(Number(spec));
    if (slot == null) return false;
    if (!canSpectateSlot(states, slot)) return false;
    view3d.spectateSlot(slot);
    syncPovHighlight();
    sync3dButtons();
    return true;
  }

  mapEl.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      if (mode3d && view3d) {
        // POV: towards the cursor and back out to the player's own view.
        // Third person: the camera in and out. Free roam: the FOV.
        if (wheelOn3dView(e)) view3d.wheel(e.clientX, e.clientY, e.deltaY);
        return;
      }
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      setZoom(renderer.zoom * factor, e.clientX, e.clientY);
    },
    { passive: false }
  );

  // ---- drawing / pan ------------------------------------------------------

  let panning = false;
  let panBtn = -1;
  let lastX = 0;
  let lastY = 0;
  /** Pointer id currently laying down (or rubbing out) ink, or -1. */
  let inkPointer = -1;

  function setDrawMode(on) {
    drawing.enabled = on;
    if (!on) {
      drawing.erasing = false;
      eraseBtn.classList.remove('active');
    }
    drawBtn.classList.toggle('active', on);
    drawToolsEl.hidden = !on;
    syncPanCursor();
  }

  function setColor(value) {
    drawing.color = value;
    drawToolsEl.querySelectorAll('.rv-swatch').forEach((b) => {
      b.classList.toggle('active', b.dataset.color === value);
    });
  }

  const radarAt = (e) => renderer.radarFromClient(e.clientX, e.clientY);

  /** A pointer over the 3D view: where on it, in units of its height, and the world point under it. */
  function inkAt3d(e) {
    const r = mapEl.getBoundingClientRect();
    const h = r.height || 1;
    const w = view3d?.inkPoint?.(e.clientX, e.clientY) || null;
    return { x: (e.clientX - r.left) / h, y: (e.clientY - r.top) / h, scale: h, w };
  }

  const _inkOut = { x: 0, y: 0 };
  /**
   * Draw the 3D ink for the camera as it is. With onlyIfMoved, nothing happens
   * unless the view has changed since the last time (the per-frame call).
   */
  function paintInk3d(onlyIfMoved = false) {
    if (!mode3d || !ink3d.hasAny()) {
      if (ink3dCanvas) ink3dCanvas.hidden = true;
      ink3dKey = '';
      return;
    }
    const key = view3d?.inkKey?.() || '';
    if (onlyIfMoved && key === ink3dKey) return;
    ink3dKey = key;
    if (!ink3dCanvas) {
      ink3dCanvas = document.createElement('canvas');
      ink3dCanvas.className = 'rv-ink3d';
      mapEl.appendChild(ink3dCanvas);
    }
    ink3dCanvas.hidden = false;
    const r = mapEl.getBoundingClientRect();
    const dpr = renderer.dpr || 1;
    const bw = Math.max(1, Math.round(r.width * dpr));
    const bh = Math.max(1, Math.round(r.height * dpr));
    if (ink3dCanvas.width !== bw || ink3dCanvas.height !== bh) {
      ink3dCanvas.width = bw;
      ink3dCanvas.height = bh;
    }
    const ctx = ink3dCanvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, bw, bh);
    // Each point to where its world point is now; a point behind the eye
    // breaks its line there.
    const project = view3d?.inkProjector?.() || null;
    const h = r.height || 1;
    const runs = [];
    for (const stroke of ink3d.visible()) {
      let run = null;
      for (const p of stroke.pts) {
        if (p.w && project) {
          const s = project(p.w, _inkOut);
          p.x = s ? (s.x - r.left) / h : NaN;
          p.y = s ? (s.y - r.top) / h : NaN;
        }
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
          run = null;
          continue;
        }
        if (!run) {
          run = { color: stroke.color, width: stroke.width, pts: [] };
          runs.push(run);
        }
        run.pts.push(p);
      }
    }
    renderer.drawStrokes(ctx, { scale: r.height * dpr, ox: 0, oy: 0 }, runs);
  }

  /** Left-click (no drag) toggles Nuke upper/lower radar. */
  let pendingClick = null;
  const CLICK_SLOP = 6;

  function startInk(e) {
    inkPointer = e.pointerId;
    mapEl.setPointerCapture(e.pointerId);
    const pt = radarAt(e);
    if (drawing.erasing) drawing.eraseAt(pt, pt.scale);
    else drawing.begin(pt);
    e.preventDefault();
  }

  mapEl.addEventListener('pointerdown', (e) => {
    // Everything docked on top of the map — the clock, the rosters, the
    // transport, the drawing palette — is a control, not somewhere to start a
    // pan or a stroke from. The 3D boot screen is not somewhere to click at all.
    if (
      e.target.closest?.(
        '.rv-clock-row, .rv-loading, .rv-team-col, .rv-transport, .rv-tools, .rv-viewmode, .rv-feed-stack, .c3-boot'
      )
    ) {
      return;
    }
    closePopovers();

    // The middle button over 3D drags a zoomed POV around (and is nothing
    // else there, zoomed out).
    if (mode3d && view3d && e.button === 1) {
      pendingClick = null;
      pov3dPan = { id: e.pointerId, x: e.clientX, y: e.clientY };
      mapEl.setPointerCapture(e.pointerId);
      if (view3d.povZoom > 1.0001) mapEl.classList.add('panning');
      e.preventDefault();
      return;
    }

    // The pencil over 3D: left draws on the world, and right rubs out what
    // it passes over, as on the strategy board (left too, with the eraser).
    if (mode3d && view3d && drawing.enabled && (e.button === 0 || e.button === 2)) {
      pendingClick = null;
      ink3dPointer = e.pointerId;
      ink3dErasing = e.button === 2 || drawing.erasing;
      mapEl.setPointerCapture(e.pointerId);
      const pt = inkAt3d(e);
      if (ink3dErasing) {
        ink3d.eraseAt(pt, pt.scale);
      } else {
        ink3d.color = drawing.color;
        ink3d.begin(pt);
      }
      e.preventDefault();
      return;
    }

    // In 3D: left click next player, right click previous. Free roam: the
    // right button held looks around. The pencil owns both when it is out.
    if (mode3d && view3d && !drawing.enabled) {
      if (e.button === 0 || e.button === 2) {
        pendingClick = null;
        view3d.pointerDown(e.button);
        sync3dButtons();
        syncPovHighlight();
        e.preventDefault();
        return;
      }
    }

    // Right click always draws, whatever mode the toolbar is in. Left click
    // only draws while drawing mode is on, so it stays a pan otherwise.
    if (e.button === 2 || (e.button === 0 && drawing.enabled)) {
      pendingClick = null;
      startInk(e);
      return;
    }

    if (e.button === 0) {
      pendingClick = { x: e.clientX, y: e.clientY, id: e.pointerId };
    } else {
      pendingClick = null;
    }

    const isPanBtn = e.button === 0 || e.button === 1;
    if (!isPanBtn || renderer.zoom <= MIN_ZOOM) {
      if (pendingClick) {
        mapEl.setPointerCapture(e.pointerId);
        e.preventDefault();
      }
      return;
    }
    cancelViewAnim();
    panning = true;
    panBtn = e.button;
    lastX = e.clientX;
    lastY = e.clientY;
    mapEl.classList.add('panning');
    mapEl.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  mapEl.addEventListener('pointermove', (e) => {
    if (pov3dPan && pov3dPan.id === e.pointerId) {
      const dx = e.clientX - pov3dPan.x;
      const dy = e.clientY - pov3dPan.y;
      pov3dPan.x = e.clientX;
      pov3dPan.y = e.clientY;
      if (view3d?.panPov?.(dx, dy)) mapEl.classList.add('panning');
      return;
    }
    if (ink3dPointer === e.pointerId) {
      const pt = inkAt3d(e);
      if (ink3dErasing) ink3d.eraseAt(pt, pt.scale);
      else ink3d.extend(pt, pt.scale);
      return;
    }
    if (inkPointer === e.pointerId) {
      const pt = radarAt(e);
      if (drawing.erasing) drawing.eraseAt(pt, pt.scale);
      else drawing.extend(pt, pt.scale);
      return;
    }
    if (
      pendingClick &&
      e.pointerId === pendingClick.id &&
      Math.hypot(e.clientX - pendingClick.x, e.clientY - pendingClick.y) > CLICK_SLOP
    ) {
      pendingClick = null;
    }
    if (!panning) {
      if (!duelsOn) return;
      const hit = duelAt(e.clientX, e.clientY);
      const same =
        (!hit && !duelHover) ||
        (hit && duelHover && hit.aSlot === duelHover.aSlot && hit.bSlot === duelHover.bSlot);
      if (same) return;
      duelHover = hit;
      draw();
      return;
    }
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    renderer.panX += dx;
    renderer.panY += dy;
    draw();
  });

  mapEl.addEventListener('pointerleave', () => {
    if (!duelHover) return;
    duelHover = null;
    draw();
  });

  const endStroke = (e) => {
    if (ink3dPointer === e.pointerId) {
      ink3dPointer = -1;
      if (!ink3dErasing) {
        if (e.type === 'pointercancel') ink3d.cancel();
        else ink3d.end();
      }
      try {
        mapEl.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      return true;
    }
    if (inkPointer !== e.pointerId) return false;
    inkPointer = -1;
    if (e.type === 'pointercancel') drawing.cancel();
    else drawing.end();
    try {
      mapEl.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    return true;
  };

  const endPan = (e) => {
    if (pov3dPan && pov3dPan.id === e.pointerId) {
      pov3dPan = null;
      pendingClick = null;
      mapEl.classList.remove('panning');
      try {
        mapEl.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      return;
    }
    if (endStroke(e)) {
      pendingClick = null;
      return;
    }
    if (
      pendingClick &&
      e.pointerId === pendingClick.id &&
      (e.button === undefined || e.button === 0) &&
      e.type === 'pointerup'
    ) {
      if (renderer.toggleRadarLevel()) draw();
    }
    pendingClick = null;
    if (!panning) {
      try {
        mapEl.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      return;
    }
    if (e.button !== undefined && e.button !== panBtn && e.type === 'pointerup') return;
    panning = false;
    panBtn = -1;
    mapEl.classList.remove('panning');
    try {
      mapEl.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
  };
  mapEl.addEventListener('pointerup', endPan);
  mapEl.addEventListener('pointercancel', endPan);
  mapEl.addEventListener('auxclick', (e) => {
    // Stop middle-click autofocus / autoscroll.
    if (e.button === 1) e.preventDefault();
  });
  // Always swallowed: right-drag is the draw gesture at every zoom level.
  mapEl.addEventListener('contextmenu', (e) => e.preventDefault());

  drawBtn.addEventListener('click', () => setDrawMode(!drawing.enabled));
  eraseBtn.addEventListener('click', () => {
    drawing.erasing = !drawing.erasing;
    eraseBtn.classList.toggle('active', drawing.erasing);
    syncPanCursor();
  });
  drawToolsEl.addEventListener('click', (e) => {
    const swatch = e.target.closest('[data-color]');
    if (!swatch) return;
    // Picking a pen is also the way out of erasing.
    drawing.erasing = false;
    eraseBtn.classList.remove('active');
    setColor(swatch.dataset.color);
    syncPanCursor();
  });
  setColor(DRAW_COLORS[0].value);

  // ---- notes (timestamped, many per round, one visible at a time) ---------

  function syncCoachBtn() {
    if (!coachBtn) return;
    coachBtn.hidden = !coachAvailable;
    coachBtn.classList.toggle('active', coachAvailable && (coachOn || coachPicking));
    coachBtn.title = coachAvailable
      ? 'Coach: mistake notes for one team'
      : 'Coach needs a full match — open a demo, not a round selection';
  }

  /**
   * The side dock holds one panel at a time: notes or the bookmark list.
   * The coach picker is no longer part of this — it is a section of its own
   * higher up the panel, so picking a team no longer costs you the notes.
   */
  function closePopovers(except = null) {
    if (notePanel !== except) notePanel.hidden = true;
    if (playlistPanel !== except) playlistPanel.hidden = true;
    if (cutsPanel !== except) cutsPanel.hidden = true;
    if (gifPanel !== except && gifCreator?.isOpen) gifCreator.close();
    if (playlistPanel.hidden) {
      closePlaylistScopeMenu();
      setPlaylistStratMode(false);
    }
    noteBtn.classList.toggle('active', !notePanel.hidden);
    bookmarkBtn.classList.toggle('open', !playlistPanel.hidden);
    syncCutsBtn();
    gifBtn.classList.toggle('open', Boolean(gifCreator?.isOpen));
    syncCoachBtn();
    syncKeysVisibility();
  }

  function revealNotePanel() {
    closePopovers(notePanel);
    notePanel.hidden = false;
    noteBtn.classList.add('active');
    syncKeysVisibility();
  }

  function newNoteId() {
    return `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }

  /** Legacy `meta.note` + `meta.notes` → sorted list. */
  function notesFromMeta(meta) {
    if (!meta) return [];
    if (Array.isArray(meta.notes) && meta.notes.length) {
      return [...meta.notes]
        .map((n) => ({
          id: String(n.id || newNoteId()),
          tick: Math.max(0, Math.round(Number(n.tick) || 0)),
          text: String(n.text ?? ''),
          kind: n.kind === 'coach' ? 'coach' : 'user',
          mark: n.mark === 'ok' || n.mark === 'x' ? n.mark : '',
          playerId: String(n.playerId || ''),
          rule: String(n.rule || ''),
          updatedAt: Number(n.updatedAt) || 0
        }))
        .sort((a, b) => a.tick - b.tick || a.updatedAt - b.updatedAt);
    }
    if (meta.note) {
      const tick = Number(meta.freezeEndTick);
      return [
        {
          id: 'legacy',
          tick: Number.isFinite(tick) ? tick : 0,
          text: String(meta.note),
          kind: 'user',
          mark: '',
          playerId: '',
          rule: '',
          updatedAt: Number(meta.noteUpdatedAt) || 0
        }
      ];
    }
    return [];
  }

  function currentNote() {
    return roundNotes[noteIndex] || null;
  }

  /** Same readout as the round clock above the map (countdown / bomb / etc.). */
  function noteClockLabel(tick) {
    if (!activeMeta) return formatClock(0);
    return clockAt(timingFor(activeMeta), tick).label;
  }

  function playheadTick() {
    const at = sequence.locate(playback.position);
    if (at.index !== activeIndex) {
      const timing = timingFor(activeMeta || {});
      return timing.freezeEndTick || timing.startTick || 0;
    }
    return Math.round(at.tick);
  }

  // ---- moment URL ---------------------------------------------------------
  //
  // Round + tick (+ camera when zoomed) live in the address bar, in the short
  // form viewerLink.js writes: d= when the viewer holds the whole match, so the
  // link reopens all of it, r= for anything else. Click the top clock to copy
  // that link. Throttled while playing so replaceState is not on every frame.

  let momentSyncTimer = 0;
  let clockCopyTimer = 0;

  function momentLink() {
    const file = files[activeIndex];
    if (!file) return null;
    return {
      file,
      demoId: statsDemoId,
      whole: Boolean(statsDemoId),
      tick: playheadTick(),
      zoom: renderer.zoom,
      panX: renderer.panX,
      panY: renderer.panY
    };
  }

  function momentHref() {
    const link = momentLink();
    return link ? new URL(viewerHref(link), publicOrigin()).toString() : '';
  }

  function syncMomentUrl({ immediate = false } = {}) {
    const file = files[activeIndex];
    if (!file || destroyed || !syncUrl) return;
    const run = () => {
      if (destroyed) return;
      try {
        const url = new URL(window.location.href);
        // Stay on /demos (or whatever opened the viewer); only rewrite query.
        const named = ['r', 'd', 'round', 'demo'].some((k) => url.searchParams.has(k));
        if (!named && url.pathname.replace(/\/+$/, '') !== '/demos') {
          url.pathname = '/demos';
        }
        const link = momentLink();
        if (!link) return;
        writeViewerLink(url.searchParams, link);
        const want = url.pathname + url.search;
        const cur = window.location.pathname + window.location.search;
        if (cur === want) return;
        window.history.replaceState(window.history.state, '', want);
      } catch {
        /* sandboxed frame */
      }
    };
    if (immediate) {
      if (momentSyncTimer) {
        clearTimeout(momentSyncTimer);
        momentSyncTimer = 0;
      }
      run();
      return;
    }
    if (momentSyncTimer) clearTimeout(momentSyncTimer);
    momentSyncTimer = window.setTimeout(() => {
      momentSyncTimer = 0;
      run();
    }, 450);
  }

  async function copyMomentLink() {
    syncMomentUrl({ immediate: true });
    const link = momentHref();
    if (!link || !clockEl) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(link);
      ok = true;
    } catch {
      ok = false;
    }
    clockEl.classList.toggle('copied', ok);
    clockEl.title = ok ? 'Link copied' : 'Could not copy. Check clipboard permissions.';
    if (clockCopyTimer) clearTimeout(clockCopyTimer);
    clockCopyTimer = window.setTimeout(() => {
      clockCopyTimer = 0;
      if (destroyed || !clockEl) return;
      clockEl.classList.remove('copied');
      clockEl.title = 'Copy link to this moment';
    }, 1600);
  }

  clockEl?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    void copyMomentLink();
  });
  clockEl?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    void copyMomentLink();
  });

  /**
   * Land on a shared moment, once the round it belongs to is loaded.
   *
   * Consumed on first use: a link opens the viewer where it says, and every
   * scrub afterwards is the user's own.
   */
  function applyStartAt() {
    if (!startAt || !activeMeta) return;
    const tick = Number(startAt.tick);
    const item = sequence.at(activeIndex);
    if (!item || !Number.isFinite(tick)) {
      startAt = null;
      return;
    }
    const timing = timingFor(activeMeta);
    const local = Math.max(0, (tick - timing.startTick) / (timing.tickRate || 64));
    playback.pause();
    syncPlayButton();
    // A link into the buy is a deliberate choice, same as dragging there.
    freezeSkip = false;
    playback.seek(sequence.offsetOf(activeIndex) + Math.min(local, roundLocalMax(item)));
    const zoom = Number(startAt.zoom);
    if (Number.isFinite(zoom) && zoom > 1) {
      renderer.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
      renderer.panX = Number(startAt.panX) || 0;
      renderer.panY = Number(startAt.panY) || 0;
    }
    // A link that names a body rather than a camera: frame him where he stands.
    // Pan offsets are canvas pixels, so a generated link can only say "who".
    const focusId = String(startAt.focus || '');
    startAt = null;
    draw();
    if (focusId) focusPlayersAtTick([focusId], tick);
    syncMomentUrl({ immediate: true });
  }

  function flushNoteText() {
    const n = currentNote();
    if (!n) return;
    n.text = noteText.value;
  }

  function syncNoteCount() {
    noteCount.textContent = `${noteText.value.length} / ${NOTE_MAX}`;
  }

  function syncNoteHasBadge() {
    const has = visibleNoteIndices().some((i) => String(roundNotes[i]?.text || '').trim());
    noteBtn.classList.toggle('has-note', has);
  }

  function syncNoteView() {
    const listing = noteView === 'list';
    if (noteListHead) noteListHead.hidden = !listing;
    if (noteListEl) noteListEl.hidden = !listing;
    if (noteEditorEl) noteEditorEl.hidden = listing;
  }

  function notePreview(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return 'Empty note';
    return t.length > 72 ? `${t.slice(0, 71)}…` : t;
  }

  function renderNoteList() {
    if (!noteListEl) return;
    if (!roundNotes.length) {
      noteListEl.innerHTML = '<p class="rv-popover-empty">No notes yet.</p>';
      return;
    }
    noteListEl.innerHTML = roundNotes
      .map((n, i) => {
        if (!noteInCoachFocus(n)) return '';
        const coach = n.kind === 'coach';
        // Same rule as the scrub markers: marks only read inside a team review.
        const markCls =
          !teamReview || !coach
            ? ''
            : n.mark === 'ok'
              ? ' mark-ok'
              : n.mark === 'x'
                ? ' mark-x'
                : '';
        return `<button type="button" class="rv-note-item${coach ? ' coach' : ''}${markCls}" data-note-index="${i}">
          <span class="rv-note-item-mark" aria-hidden="true"></span>
          <span class="rv-note-item-body">
            <span class="rv-note-item-time">${escapeHtml(noteClockLabel(n.tick))}</span>
            <span class="rv-note-item-text">${escapeHtml(notePreview(n.text))}</span>
          </span>
        </button>`;
      })
      .join('');
    if (!noteListEl.innerHTML) {
      noteListEl.innerHTML = '<p class="rv-popover-empty">No notes for selected players.</p>';
    }
  }

  /**
   * Coach notes for players outside the pick are hidden from marks / nav.
   * Autocoach "Review as" is strict: only that player's coach notes.
   */
  function noteInCoachFocus(n) {
    if (!n) return false;
    const reviewId = String(coachReviewPlayerId || '');
    // A user note is always a user note; the review view is coach-only.
    if (n.kind !== 'coach') return !reviewId;
    // Coach notes belong to coach mode. Turning it off puts them away along
    // with the round chips and scrub markers that point at them, rather than
    // leaving flags on the timeline with nothing behind them.
    if (!coachOn) return false;
    if (reviewId) {
      const focus = focusPlayerIdSet() || new Set([reviewId]);
      const pid = String(n.playerId || '');
      return Boolean(pid) && focus.has(pid);
    }
    if (!coachFocusPlayers || !coachFocusPlayers.size) return true;
    const focus = focusPlayerIdSet();
    if (!focus?.size) return true;
    const pid = String(n.playerId || '');
    return Boolean(pid) && focus.has(pid);
  }

  function visibleNoteIndices() {
    const out = [];
    for (let i = 0; i < roundNotes.length; i++) {
      if (noteInCoachFocus(roundNotes[i])) out.push(i);
    }
    return out;
  }

  function firstVisibleNoteIndex() {
    const vis = visibleNoteIndices();
    return vis.length ? vis[0] : -1;
  }

  function renderNoteDock({ forceText = false } = {}) {
    syncNoteView();
    if (noteView === 'list') {
      renderNoteList();
      syncNoteHasBadge();
      return;
    }
    const n = currentNote();
    const vis = visibleNoteIndices();
    const visPos = vis.indexOf(noteIndex);
    const total = vis.length || roundNotes.length;
    if (!n) {
      noteStampEl.textContent = '—';
      notePosEl.textContent = '';
      noteText.value = '';
      notePrevBtn.disabled = true;
      noteNextBtn.disabled = true;
      syncNoteCount();
      syncNoteHasBadge();
      return;
    }
    noteStampEl.textContent = noteClockLabel(n.tick);
    const pos = visPos >= 0 ? visPos + 1 : noteIndex + 1;
    notePosEl.textContent = total > 1 ? `${pos} / ${total}` : '';
    if (forceText || document.activeElement !== noteText) noteText.value = n.text || '';
    notePrevBtn.disabled = !vis.length || (visPos >= 0 ? visPos <= 0 : noteIndex <= vis[0]);
    noteNextBtn.disabled =
      !vis.length || (visPos >= 0 ? visPos >= vis.length - 1 : noteIndex >= vis[vis.length - 1]);
    syncNoteMarks(n);
    syncNoteCount();
    syncNoteHasBadge();
  }

  /** The accept / dismiss pair: team review only, and only on a coach note. */
  function syncNoteMarks(n) {
    if (!noteMarksEl) return;
    const show = teamReview && n?.kind === 'coach';
    noteMarksEl.hidden = !show;
    if (!show) return;
    noteMarkOkBtn?.classList.toggle('active', n.mark === 'ok');
    noteMarkXBtn?.classList.toggle('active', n.mark === 'x');
  }

  /** Toggle a coach note's mark and save. Clicking the set one clears it. */
  function setNoteMark(mark) {
    if (!teamReview) return;
    const n = currentNote();
    if (!n || n.kind !== 'coach') return;
    n.mark = n.mark === mark ? '' : mark;
    n.updatedAt = Date.now();
    syncNoteMarks(n);
    renderNoteList();
    renderActiveMarks();
    void persistNotes({ quiet: true });
  }

  function loadNotesFromMeta(force = false) {
    if (!force && document.activeElement === noteText) return;
    ensureReviewFocus();
    roundNotes = notesFromMeta(activeMeta);
    const vis = visibleNoteIndices();
    if (vis.length) {
      noteIndex = vis.includes(noteIndex) ? noteIndex : vis[0];
    } else {
      noteIndex = -1;
    }
    noteMsg.textContent = '';
    renderNoteDock();
    renderActiveMarks();
  }

  function seekToNoteTick(tick, { leadSeconds = 0, focusPlayerIds = null } = {}) {
    if (activeIndex < 0 || !activeMeta) return;
    const timing = timingFor(activeMeta);
    const item = sequence.at(activeIndex);
    if (!item) return;
    const rate = timing.tickRate || 64;
    const leadTicks = Math.max(0, Math.round(leadSeconds * rate));
    const floor = timing.freezeEndTick ?? timing.startTick;
    const seekTick = Math.max(floor, tick - leadTicks);
    const local = Math.max(0, (seekTick - timing.startTick) / rate);
    playback.seek(sequence.offsetOf(activeIndex) + Math.min(local, roundLocalMax(item)));
    if (focusPlayerIds?.length) {
      // Seek paints first; focus on the next frame so the canvas has size and
      // the tick sample matches the playhead.
      const ids = [...focusPlayerIds];
      const at = seekTick;
      requestAnimationFrame(() => {
        if (destroyed) return;
        focusPlayersAtTick(ids, at);
      });
    }
  }

  /** Land at freezetime end (coach entry uses enterCoachRoundMoment instead). */
  function seekRoundEntry(index = activeIndex) {
    playback.seek(entryOffsetOf(index), { emit: false });
  }

  /**
   * Coach mode round entry: open the earliest coach note, jump to 1s before,
   * and pause so the moment can be reviewed.
   */
  function enterCoachRoundMoment() {
    ensureReviewFocus();
    // Prefer the earliest focused coach note; otherwise the first visible note.
    let at = -1;
    for (let i = 0; i < roundNotes.length; i++) {
      const n = roundNotes[i];
      if (n?.kind === 'coach' && noteInCoachFocus(n)) {
        at = i;
        break;
      }
    }
    if (at < 0) at = firstVisibleNoteIndex();
    playback.pause();
    syncPlayButton();
    if (at < 0) {
      seekRoundEntry(activeIndex);
      return;
    }
    noteView = 'editor';
    revealNotePanel();
    showNoteAt(at, { seek: true });
  }

  function showNoteAt(index, { seek = false } = {}) {
    noteView = 'editor';
    if (!roundNotes.length) {
      noteIndex = -1;
      renderNoteDock({ forceText: true });
      return;
    }
    noteIndex = Math.max(0, Math.min(roundNotes.length - 1, index));
    renderNoteDock({ forceText: true });
    if (!seek) return;
    const n = roundNotes[noteIndex];
    const coach = n?.kind === 'coach';
    seekToNoteTick(n.tick, {
      leadSeconds: coach ? 1 : 0,
      focusPlayerIds: coach && n.playerId ? [n.playerId] : null
    });
  }

  function showAdjacentVisibleNote(dir) {
    flushNoteText();
    const vis = visibleNoteIndices();
    if (!vis.length) return;
    let at = vis.indexOf(noteIndex);
    if (at < 0) {
      // Current note filtered out: jump to nearest in the travel direction.
      if (dir > 0) {
        at = vis.findIndex((i) => i > noteIndex);
        if (at < 0) return;
        showNoteAt(vis[at], { seek: true });
        return;
      }
      for (let i = vis.length - 1; i >= 0; i--) {
        if (vis[i] < noteIndex) {
          showNoteAt(vis[i], { seek: true });
          return;
        }
      }
      return;
    }
    const next = at + dir;
    if (next < 0 || next >= vis.length) return;
    showNoteAt(vis[next], { seek: true });
  }

  /** Point the dock at the first chronological note when the round has any. */
  function autoOpenNotesIfPresent() {
    loadNotesFromMeta(true);
    const vis = visibleNoteIndices();
    if (!vis.length) return;
    noteView = 'editor';
    // Don't take the dock back off a bookmark list the user opened themselves.
    if (playlistPanel.hidden) revealNotePanel();
    showNoteAt(vis[0], { seek: false });
  }

  /** Comment button with existing notes: list first, + to create another. */
  function openNoteList() {
    flushNoteText();
    noteView = 'list';
    revealNotePanel();
    renderNoteDock();
  }

  /** Clicking a mark on the scrub jumps to it and opens what it is about. */
  marksEl.addEventListener('click', (e) => {
    const mark = e.target.closest('[data-note]');
    if (!mark) return;
    const index = roundNotes.findIndex((n) => n.id === mark.dataset.note);
    if (index < 0) return;
    revealNotePanel();
    showNoteAt(index, { seek: true });
  });

  noteListEl?.addEventListener('click', (e) => {
    const item = e.target.closest('[data-note-index]');
    if (!item) return;
    const index = Number(item.dataset.noteIndex);
    if (!Number.isFinite(index)) return;
    showNoteAt(index, { seek: true });
  });

  /**
   * `focus` is off for the openings the user did not ask for (arriving in the
   * viewer, coming back from the bookmark list). A focused textarea swallows
   * space, and space is the pause key.
   */
  function setNoteOpen(open, { focus = true } = {}) {
    closePopovers(open ? notePanel : null);
    notePanel.hidden = !open;
    noteBtn.classList.toggle('active', open);
    if (open) {
      if (noteView !== 'list') noteView = 'editor';
      renderNoteDock();
      if (focus && noteView === 'editor') noteText.focus();
    }
    syncKeysVisibility();
  }

  /** Stamp a new note at the scrubber time and show it. */
  function createNoteAtPlayhead() {
    // Don't flush while the list is showing — the textarea still holds the
    // previously edited note and would overwrite it with stale text.
    if (noteView === 'editor' && !notePanel.hidden) flushNoteText();
    const tick = playheadTick();
    const note = {
      id: newNoteId(),
      tick,
      text: '',
      kind: 'user',
      mark: '',
      playerId: '',
      rule: '',
      updatedAt: Date.now()
    };
    roundNotes.push(note);
    roundNotes.sort((a, b) => a.tick - b.tick || a.updatedAt - b.updatedAt);
    noteIndex = roundNotes.findIndex((n) => n.id === note.id);
    noteMsg.textContent = '';
    noteView = 'editor';
    setNoteOpen(true);
    renderNoteDock({ forceText: true });
    renderActiveMarks();
    noteText.focus();
  }

  async function persistNotes({ quiet = false } = {}) {
    const file = files[activeIndex];
    if (!file) return;
    flushNoteText();
    // Empty drafts stay local until they have text; do not wipe them on autosave.
    const emptyDrafts = roundNotes.filter(
      (n) => n.kind !== 'coach' && !String(n.text || '').trim()
    );
    const payload = roundNotes
      .map((n) => ({
        id: n.id,
        tick: n.tick,
        text: String(n.text || '').trim(),
        kind: n.kind === 'coach' ? 'coach' : 'user',
        mark: n.mark || '',
        playerId: n.playerId || '',
        rule: n.rule || '',
        updatedAt: n.updatedAt || Date.now()
      }))
      .filter((n) => n.text);
    if (!quiet) noteMsg.textContent = 'Saving…';
    try {
      const res = await saveRoundNotes(file, payload);
      const saved = Array.isArray(res.notes) ? res.notes : payload;
      const curId = currentNote()?.id;
      roundNotes = notesFromMeta({ notes: saved });
      for (const n of emptyDrafts) {
        if (!roundNotes.some((x) => x.id === n.id)) roundNotes.push(n);
      }
      roundNotes.sort((a, b) => a.tick - b.tick || a.updatedAt - b.updatedAt);
      if (curId) {
        const idx = roundNotes.findIndex((n) => n.id === curId);
        if (idx >= 0) noteIndex = idx;
      }
      if (activeMeta) {
        activeMeta.notes = roundNotes;
        delete activeMeta.note;
        delete activeMeta.noteUpdatedAt;
      }
      const cached = await metaCache.get(file);
      if (cached) {
        cached.notes = roundNotes;
        delete cached.note;
        delete cached.noteUpdatedAt;
      }
      if (!roundNotes.length) {
        noteIndex = -1;
        if (!quiet) noteMsg.textContent = 'Notes cleared.';
        renderNoteDock({ forceText: true });
      } else {
        if (noteIndex < 0 || noteIndex >= roundNotes.length) noteIndex = 0;
        if (!quiet) noteMsg.textContent = 'Saved.';
        else if (noteMsg.textContent === 'Saving…') noteMsg.textContent = '';
        renderNoteDock();
      }
      setCoachNoted(file, roundNotes);
      syncCoachRoundChips();
      syncNoteHasBadge();
      renderActiveMarks();
    } catch (err) {
      noteMsg.textContent = err.message || 'Could not save.';
    }
  }

  let noteSaveTimer = 0;
  function schedulePersistNotes() {
    if (noteSaveTimer) clearTimeout(noteSaveTimer);
    noteSaveTimer = setTimeout(() => {
      noteSaveTimer = 0;
      void persistNotes({ quiet: true });
    }, 450);
  }

  noteText.addEventListener('input', () => {
    flushNoteText();
    syncNoteCount();
    syncNoteHasBadge();
    schedulePersistNotes();
  });
  noteText.addEventListener('blur', () => {
    if (noteSaveTimer) {
      clearTimeout(noteSaveTimer);
      noteSaveTimer = 0;
    }
    void persistNotes({ quiet: true });
  });
  noteBtn.addEventListener('click', () => {
    if (!notePanel.hidden) {
      setNoteOpen(false);
      return;
    }
    if (visibleNoteIndices().length) openNoteList();
    else createNoteAtPlayhead();
  });
  const onAddNote = () => createNoteAtPlayhead();
  noteAddBtn?.addEventListener('click', onAddNote);
  noteAddEditBtn?.addEventListener('click', onAddNote);
  notePrevBtn.addEventListener('click', () => showAdjacentVisibleNote(-1));
  noteNextBtn.addEventListener('click', () => showAdjacentVisibleNote(1));
  noteMarkOkBtn?.addEventListener('click', () => setNoteMark('ok'));
  noteMarkXBtn?.addEventListener('click', () => setNoteMark('x'));
  el.querySelector('#rv-note-close').addEventListener('click', () => setNoteOpen(false));
  el.querySelector('#rv-note-close-list')?.addEventListener('click', () => setNoteOpen(false));
  // ---- playlists ----------------------------------------------------------

  let playlists = null;

  function inPlaylists(file) {
    if (!playlists || !file) return [];
    return playlists.filter((p) => (p.rounds || []).includes(file));
  }

  function syncBookmark() {
    const on = inPlaylists(files[activeIndex]).length > 0;
    bookmarkBtn.innerHTML = dsIcon(on ? 'bookmark-check' : 'bookmark-add');
    bookmarkBtn.classList.toggle('has-note', on);
    bookmarkBtn.title = on ? 'In a playlist' : 'Save to a playlist';
  }

  function renderPlaylists() {
    const file = files[activeIndex];
    if (!playlists) {
      playlistListEl.innerHTML = spinnerHtml('Loading playlists…', { size: 'sm' });
      return;
    }
    if (!playlists.length) {
      playlistListEl.innerHTML = '<p class="rv-popover-empty">No playlists yet.</p>';
      return;
    }
    playlistListEl.innerHTML = playlists
      .map((p) => {
        const has = (p.rounds || []).includes(file);
        return `<button type="button" class="rv-playlist-item${has ? ' on' : ''}" data-playlist="${escapeHtml(p.id)}">
          <span class="rv-playlist-name">${escapeHtml(p.name)}</span>
          <span class="rv-playlist-count">${(p.rounds || []).length}</span>
        </button>`;
      })
      .join('');
  }

  async function loadPlaylists() {
    try {
      playlists = await fetchPlaylists();
    } catch {
      playlists = [];
    }
    if (destroyed) return;
    renderPlaylists();
    syncBookmark();
  }

  async function togglePlaylist(id) {
    const file = files[activeIndex];
    const target = playlists?.find((p) => p.id === id);
    if (!file || !target) return;
    const has = (target.rounds || []).includes(file);
    const next = has
      ? (target.rounds || []).filter((r) => r !== file)
      : [...(target.rounds || []), file];
    playlistMsg.textContent = '';
    try {
      playlists = await savePlaylist({ id, rounds: next });
      renderPlaylists();
      syncBookmark();
    } catch (err) {
      playlistMsg.textContent = err.message || 'Could not save.';
    }
  }

  playlistListEl.addEventListener('click', (e) => {
    const item = e.target.closest('[data-playlist]');
    if (item) togglePlaylist(item.dataset.playlist);
  });

  let playlistScope = 'private';

  function closePlaylistScopeMenu() {
    if (!playlistScopeMenu || !playlistGearBtn) return;
    playlistScopeMenu.hidden = true;
    playlistGearBtn.setAttribute('aria-expanded', 'false');
  }

  function setPlaylistScope(scope) {
    playlistScope = scope === 'team' ? 'team' : 'private';
    playlistScopeMenu?.querySelectorAll('[data-playlist-scope]').forEach((btn) => {
      const on = btn.dataset.playlistScope === playlistScope;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    closePlaylistScopeMenu();
  }

  async function createPlaylist() {
    const name = playlistNewEl.value.trim();
    const file = files[activeIndex];
    if (!name || !file) return;
    playlistMsg.textContent = '';
    closePlaylistScopeMenu();
    try {
      playlists = await savePlaylist({ name, rounds: [file], scope: playlistScope });
      playlistNewEl.value = '';
      renderPlaylists();
      syncBookmark();
    } catch (err) {
      playlistMsg.textContent = err.message || 'Could not create the playlist.';
    }
  }

  el.querySelector('#rv-playlist-add').addEventListener('click', createPlaylist);
  playlistNewEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') createPlaylist();
  });
  playlistGearBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = playlistScopeMenu.hidden;
    playlistScopeMenu.hidden = !open;
    playlistGearBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  playlistScopeMenu?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-playlist-scope]');
    if (btn) setPlaylistScope(btn.dataset.playlistScope);
  });
  playlistPanel.addEventListener('click', (e) => {
    if (playlistScopeMenu.hidden) return;
    if (e.target.closest('#rv-playlist-gear') || e.target.closest('#rv-playlist-scope-menu')) return;
    closePlaylistScopeMenu();
  });

  function stratClockLabel(seconds) {
    const left = Math.max(0, Math.round(ROUND_SECONDS - seconds));
    return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  }

  function paintStratRangeRead() {
    const read = el.querySelector('#rv-strat-range-read');
    if (!read || !stratRange) return;
    const { from, to } = stratRange.get();
    read.textContent = `${stratClockLabel(from)} to ${stratClockLabel(to)}`;
  }

  function stratNadeMarks() {
    const meta = activeMeta;
    if (!meta) return [];
    const timing = timingFor(meta);
    const t0 = timing.freezeEndTick;
    const rate = timing.tickRate || 64;
    const marks = [];
    for (const g of meta.events?.grenades || []) {
      const color = nadeMarkColor(g.type);
      if (!color) continue;
      if (stratSide) {
        const side = sideOfPlayer(g.player);
        if (side !== stratSide) continue;
      }
      const sec = (Number(g.throwTick) - t0) / rate;
      if (!Number.isFinite(sec) || sec < 0 || sec > ROUND_SECONDS) continue;
      marks.push({ at: sec, color });
    }
    return marks;
  }

  function syncStratRange() {
    if (!stratFormEl || stratFormEl.hidden) return;
    const slot = el.querySelector('#rv-strat-range');
    if (!slot) return;
    if (!stratRange) {
      stratRange = createRangeSlider({
        min: 0,
        max: ROUND_SECONDS,
        from: 0,
        to: ROUND_SECONDS,
        step: 1,
        label: 'Part of the round',
        onChange: () => {
          paintStratRangeRead();
          renderStratPreviews();
        }
      });
      slot.replaceChildren(stratRange.el);
    }
    stratRange.setMarks(stratNadeMarks());
    paintStratRangeRead();
    renderStratPreviews();
  }

  // ---- utility previews ---------------------------------------------------------
  //
  // With the switch on, the strategy makes a clip of every grenade its players
  // throw in the part of the round chosen above: all of them unless some are
  // ticked off, and each clip's part of the round can be moved by hand. The gear
  // beside a player's name, in the form or on the roster, opens theirs.

  /** What was changed by hand, for the round on screen. */
  const stratPreviewPicks = { file: '', off: new Set(), clips: new Map(), openId: '' };

  const stratPreviewsShown = () => Boolean(stratPreviewsEl?.checked && stratFormEl && !stratFormEl.hidden && stratSide && activeMeta);

  /** One player's clips, as the rules make them with what was changed by hand on top. */
  function stratPreviewClips(id) {
    const timing = timingFor(activeMeta);
    const rate = timing.tickRate || 64;
    const part = stratRange?.get() || { from: 0, to: ROUND_SECONDS };
    return utilityWindows(activeMeta, id, {
      fromTick: timing.freezeEndTick + part.from * rate,
      toTick: timing.freezeEndTick + part.to * rate
    }).map((w) => {
      const key = `${id}:${w.grenades[0].throwTick}`;
      const pick = stratPreviewPicks.clips.get(key);
      return { ...w, key, on: pick?.on !== false, fromTick: pick?.fromTick ?? w.fromTick, toTick: pick?.toTick ?? w.toTick };
    });
  }

  /** What confirming makes: the players left in, with their clips left in. */
  function stratPreviewPlan() {
    if (!stratPreviewsShown()) return [];
    const roster = new Map((activeMeta.players || []).map((p) => [p.id, p]));
    return sidePlayers(activeMeta, stratSide)
      .filter((id) => !stratPreviewPicks.off.has(id))
      .map((id) => {
        const p = roster.get(id);
        return { id, slot: p?.slot, name: p?.name || id, windows: stratPreviewClips(id).filter((c) => c.on) };
      })
      .filter((p) => Number.isInteger(p.slot) && p.windows.length);
  }

  function renderStratPreviews() {
    const shown = stratPreviewsShown();
    el.classList.toggle('strat-previews-T', shown && stratSide === 'T');
    el.classList.toggle('strat-previews-CT', shown && stratSide === 'CT');
    if (!stratPreviewListEl) return;
    stratPreviewListEl.hidden = !shown;
    if (!shown) {
      stratPreviewListEl.replaceChildren();
      return;
    }
    const file = files[activeIndex] || '';
    if (file !== stratPreviewPicks.file) {
      stratPreviewPicks.file = file;
      stratPreviewPicks.off.clear();
      stratPreviewPicks.clips.clear();
      stratPreviewPicks.openId = '';
    }
    const timing = timingFor(activeMeta);
    const rate = timing.tickRate || 64;
    const secs = (tick) => (tick - timing.startTick) / rate;
    const roster = new Map((activeMeta.players || []).map((p) => [p.id, p]));
    stratPreviewListEl.innerHTML = sidePlayers(activeMeta, stratSide)
      .map((id) => {
        const name = roster.get(id)?.name || id;
        const clips = stratPreviewClips(id).length;
        const opened = clips > 0 && stratPreviewPicks.openId === id;
        return `
          <div class="rv-strat-pv" data-pv="${escapeHtml(id)}">
            <div class="rv-strat-pv-row">
              <label class="rv-pop-opt">
                <input type="checkbox" data-pv-player${clips && !stratPreviewPicks.off.has(id) ? ' checked' : ''}${clips ? '' : ' disabled'} />${dsIcon('person', { size: 18 })}<span>${escapeHtml(name)}</span>
              </label>
              <span class="rv-strat-pv-count">${clips || 'No grenades'}</span>
              <button type="button" class="rv-pop-act" data-pv-gear${clips ? '' : ' hidden'} aria-expanded="${opened}"
                title="Clips of ${escapeHtml(name)}" aria-label="Clips of ${escapeHtml(name)}">${dsIcon('settings')}</button>
            </div>
            ${opened ? '<div class="rv-strat-pv-clips" data-pv-clips></div>' : ''}
          </div>`;
      })
      .join('');
    const openId = stratPreviewPicks.openId;
    const clipsEl = openId ? stratPreviewListEl.querySelector(`[data-pv="${CSS.escape(openId)}"] [data-pv-clips]`) : null;
    if (!clipsEl) return;
    for (const clip of stratPreviewClips(openId)) {
      const row = document.createElement('div');
      row.className = 'rv-strat-pv-clip';
      row.dataset.pvClip = clip.key;
      row.innerHTML = `
        <label class="rv-pop-opt">
          <input type="checkbox" data-pv-clip-on${clip.on ? ' checked' : ''} />${dsIcon('team-utility-archive', { size: 18 })}<span>${escapeHtml(grenadeWords(clip.grenades))}</span>
        </label>
        <div class="rv-strat-range"></div>
        <div class="rv-strat-range-read"></div>`;
      const read = row.querySelector('.rv-strat-range-read');
      const paintRead = (from, to) => {
        read.textContent = `${clockAt(timing, timing.startTick + from * rate).label} to ${clockAt(timing, timing.startTick + to * rate).label}`;
      };
      const slider = createRangeSlider({
        min: 0,
        max: totalSeconds(timing),
        from: secs(clip.fromTick),
        to: secs(clip.toTick),
        step: 0.5,
        label: 'Part of the round in this clip',
        onChange: (from, to, moved) => {
          const pick = stratPreviewPicks.clips.get(clip.key) || {};
          stratPreviewPicks.clips.set(clip.key, { ...pick, fromTick: timing.startTick + from * rate, toTick: timing.startTick + to * rate });
          paintRead(from, to);
          seekRoundLocal(moved === 'from' ? from : to);
        }
      });
      slider.setMarks(clip.grenades.map((g) => ({ at: secs(Number(g.throwTick)), color: nadeMarkColor(g.type) || '#e9e9ea' })));
      row.querySelector('.rv-strat-range').replaceChildren(slider.el);
      paintRead(secs(clip.fromTick), secs(clip.toTick));
      clipsEl.appendChild(row);
    }
  }

  /** The gear on the roster: this player's clips, in the form. */
  function openStratPreview(id) {
    if (!id || !stratPreviewsShown()) return;
    stratPreviewPicks.openId = id;
    renderStratPreviews();
    stratPreviewListEl?.querySelector(`[data-pv="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  stratPreviewsEl?.addEventListener('change', () => {
    try {
      localStorage.setItem(STRAT_PREVIEWS_KEY, stratPreviewsEl.checked ? '1' : '0');
    } catch {
      /* storage blocked: this session only */
    }
    renderStratPreviews();
  });
  stratPreviewListEl?.addEventListener('click', (e) => {
    const gear = e.target.closest('[data-pv-gear]');
    if (!gear) return;
    const id = gear.closest('[data-pv]').dataset.pv;
    stratPreviewPicks.openId = stratPreviewPicks.openId === id ? '' : id;
    renderStratPreviews();
  });
  stratPreviewListEl?.addEventListener('change', (e) => {
    const id = e.target.closest('[data-pv]')?.dataset.pv;
    if (!id) return;
    if (e.target.matches('[data-pv-player]')) {
      if (e.target.checked) stratPreviewPicks.off.delete(id);
      else stratPreviewPicks.off.add(id);
    } else if (e.target.matches('[data-pv-clip-on]')) {
      const key = e.target.closest('[data-pv-clip]').dataset.pvClip;
      stratPreviewPicks.clips.set(key, { ...stratPreviewPicks.clips.get(key), on: e.target.checked });
    }
  });

  function fillStratSelect(select, options, placeholder, keep) {
    if (!select) return;
    const valid = keep && options.includes(keep) ? keep : '';
    select.innerHTML =
      `<option value="" disabled${valid ? '' : ' selected'}>${escapeHtml(placeholder)}</option>` +
      options
        .map(
          (o) =>
            `<option value="${escapeHtml(o)}"${o === valid ? ' selected' : ''}>${escapeHtml(o)}</option>`
        )
        .join('');
  }

  function setStratSide(side, keepCall) {
    stratSide = side === 'CT' ? 'CT' : side === 'T' ? 'T' : '';
    stratFormEl?.querySelectorAll('[data-strat-side]').forEach((btn) => {
      const on = Boolean(stratSide) && btn.dataset.stratSide === stratSide;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    fillStratSelect(
      stratCallEl,
      stratSide === 'CT' ? STRAT_CATEGORY_CT : STRAT_CATEGORY_T,
      'Select call type',
      keepCall !== undefined ? keepCall : stratCallEl?.value
    );
    syncStratRange();
  }

  function setPlaylistStratMode(on) {
    if (playlistLabelEl) playlistLabelEl.textContent = on ? 'Add strategy' : 'Playlists';
    el.querySelector('[data-pop-ic="playlists"]')?.toggleAttribute('hidden', on);
    el.querySelector('[data-pop-ic="strategy"]')?.toggleAttribute('hidden', !on);
    const back = el.querySelector('#rv-strat-back');
    if (back) back.hidden = !on;
    if (playlistBrowseEl) playlistBrowseEl.hidden = on;
    if (stratFormEl) stratFormEl.hidden = !on;
    if (on) {
      closePlaylistScopeMenu();
      if (stratNameEl) stratNameEl.value = '';
      fillStratSelect(stratEconEl, STRAT_ECONOMY, 'Select economy type', '');
      stratPreviewPicks.file = '';
      setStratSide('', '');
      stratRange?.set(0, ROUND_SECONDS);
      syncStratRange();
      stratNameEl?.focus();
    } else {
      renderStratPreviews();
    }
  }

  el.querySelector('#rv-playlist-strategy')?.addEventListener('click', () => {
    setPlaylistStratMode(true);
  });
  el.querySelector('#rv-strat-back')?.addEventListener('click', () => {
    setPlaylistStratMode(false);
  });
  stratFormEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-strat-side]');
    if (btn) setStratSide(btn.dataset.stratSide);
  });

  // ---- the round as a stratbook row ---------------------------------------
  //
  // Confirm reads the round the way a coach would and writes what it finds:
  // who played which position, what each of them did in sequence, and every
  // grenade they threw — the grenades saved into the team's utility archive
  // first, so the notes can link the throws that come back.
  //
  // The whole thing needs a team and the stratbook entitlement, so the button
  // that opens the form is dead without them rather than failing at the end of
  // a scan.

  const stratOpenBtn = el.querySelector('#rv-playlist-strategy');
  const stratConfirmBtn = el.querySelector('#rv-strat-confirm');
  /** @type {object|null} the team this viewer writes strategies into */
  let stratTeam = null;
  let stratTeamPromise = null;
  let stratBusy = false;

  const stratMsg = (text, bad = false) => {
    if (!playlistMsg) return;
    playlistMsg.textContent = text || '';
    playlistMsg.classList.toggle('bad', Boolean(bad));
  };

  function syncStratButtons() {
    if (stratOpenBtn) {
      const ok = Boolean(stratTeam);
      stratOpenBtn.disabled = !ok;
      stratOpenBtn.title = ok
        ? 'Turn this round into a strategy'
        : 'Needs a team on a plan with the stratbook';
    }
    if (stratConfirmBtn) stratConfirmBtn.disabled = stratBusy || !stratTeam;
  }

  /**
   * The team a generated strategy belongs to.
   *
   * A member of several teams gets the one playing in this demo when a name
   * matches, because that is the team whose call this round is. Otherwise the
   * first team that may edit a stratbook at all, since a non-admin's save
   * would be rejected by the server anyway.
   */
  function ensureStratTeam() {
    if (stratTeamPromise) return stratTeamPromise;
    stratTeamPromise = (async () => {
      try {
        const ents = getEntitlements();
        if (ents) {
          await ents.ready();
          if (!ents.can(CAP.TEAM_STRATBOOK_ACCESS)) return null;
        }
        const res = await fetchTeams().catch(() => []);
        const list = Array.isArray(res) ? res : res?.teams || [];
        const editable = list.filter((t) => t.isAdmin || t.isOwner);
        if (!editable.length) return null;
        const meta = activeMeta || rounds[0] || {};
        const n1 = teamNameKey(meta.team1?.name || '');
        const n2 = teamNameKey(meta.team2?.name || '');
        const named = editable.find((t) => {
          const key = teamNameKey(t.name);
          return key && (key === n1 || key === n2);
        });
        return named || editable[0];
      } catch {
        return null;
      }
    })().then((team) => {
      stratTeam = team;
      if (!destroyed) syncStratButtons();
      return team;
    });
    return stratTeamPromise;
  }

  /** Roles the Statistics database already computed for this whole match. */
  async function stratDemoRoles() {
    const fromCache = statsPayload?.demos?.find((d) => d.id === statsDemoId)?.roles;
    if (fromCache) return fromCache;
    if (!statsDemoId) return null;
    try {
      const res = await fetchStats([statsDemoId]);
      if (!statsPayload) statsPayload = res;
      return res?.demos?.find((d) => d.id === statsDemoId)?.roles || res?.demos?.[0]?.roles || null;
    } catch {
      return null;
    }
  }

  /**
   * Rounds this same five played on this side, with tick data, for the local
   * role walk. Capped at twelve: that is a half, and the ruleset needs no more.
   */
  async function stratScanRounds(mapCode, side, playerIds) {
    const want = new Set(playerIds);
    const out = [];
    for (const r of rounds) {
      if (out.length >= ROLE_SCAN_ROUNDS) break;
      const meta = peekMeta(r.file) || (await metaFor(r.file));
      if (!meta || String(meta.map || '').toUpperCase() !== mapCode) continue;
      const ids = sidePlayers(meta, side);
      if (ids.length !== want.size || !ids.every((id) => want.has(id))) continue;
      const track = store.get(r.file)?.full || (await store.loadFull(r.file));
      if (!track) continue;
      out.push({ meta, track });
      // Hand the frame back: this is a dozen full round loads back to back.
      await new Promise((done) => setTimeout(done, 0));
    }
    return out;
  }

  async function confirmStrategy() {
    if (stratBusy) return;
    const team = stratTeam || (await ensureStratTeam());
    if (!team) {
      stratMsg('No team with a stratbook on this account.', true);
      return;
    }
    const name = (stratNameEl?.value || '').trim();
    const economy = stratEconEl?.value || '';
    const category = stratCallEl?.value || '';
    if (!name) {
      stratMsg('Name this strategy first.', true);
      stratNameEl?.focus();
      return;
    }
    if (!stratSide) {
      stratMsg('Pick T or CT.', true);
      return;
    }
    if (!economy) {
      stratMsg('Pick an economy type.', true);
      return;
    }
    if (!category) {
      stratMsg('Pick a call type.', true);
      return;
    }

    const file = files[activeIndex];
    const meta = activeMeta;
    const mapCode = String(meta?.map || renderer.mapCode || '').toUpperCase();
    if (!file || !meta || !mapCode) {
      stratMsg('This round is still loading.', true);
      return;
    }
    const playerIds = sidePlayers(meta, stratSide);
    if (playerIds.length < 2) {
      stratMsg(`No ${stratSide} side in this round.`, true);
      return;
    }

    stratBusy = true;
    syncStratButtons();
    try {
      stratMsg('Reading the round…');
      const track = store.get(file)?.full || (await store.loadFull(file));
      if (!track) throw new Error('Could not load this round.');
      const network = await ensureZoneNetwork();

      stratMsg('Working out positions…');
      const { columns, seats } = await resolveSeats({
        mapCode,
        side: stratSide,
        playerIds,
        demoRoles: await stratDemoRoles(),
        // Identity plus roles. Not identity alone: mergeRolesAcrossDemos reads
        // `demo.roles.maps[map][side]`, and without it every demo looks
        // role-less, so the library vote silently returns nothing and seating
        // falls back to a coin flip.
        //
        // Scoped, not library-wide: the vote only ever counts demos where all
        // five of these players appear together, and every such demo features
        // the first of them — so the first player's demo list from the roster
        // catalogue bounds the pull to one team's history instead of streaming
        // the identity row of every round in the library.
        libraryDemos: async () => {
          try {
            const roster = await fetchRoster();
            const ids = demosForPlayer(roster, playerIds.find(Boolean));
            if (!ids.length) return [];
            const p = await getStatsPayload(ids, { columns: 'roles' });
            return p?.demos || [];
          } catch {
            return [];
          }
        },
        loadRounds: () => stratScanRounds(mapCode, stratSide, playerIds),
        network
      });
      if (!columns.length) {
        throw new Error(`The stratbook has no ${stratSide} columns for this map.`);
      }

      // With the user's own model running (the desktop app), aim4 eye words the
      // notes from what the rules measured; the rules' notes stay as the fallback.
      const eye = await eyeReady();
      const previewPlan = stratPreviewPlan();
      // Everything the job needs is taken now: the job runs in the background,
      // after this form has closed and while the viewer moves on (or closes).
      const job = {
        teamId: team.id,
        mapCode,
        side: stratSide,
        name,
        category,
        economy,
        roundFile: file,
        roundUrl: new URL(
          viewerHref({ file }),
          // Saved into the team's stratbook: teammates open it on aim4.io.
          publicOrigin()
        ).toString(),
        meta,
        track,
        network,
        seats,
        columns,
        windowFrom: stratRange?.get().from ?? 0,
        windowTo: stratRange?.get().to ?? ROUND_SECONDS,
        writer: eye.usable ? (input) => writeNotesWithEye(input) : null,
        setposInNotes: Boolean(stratSetposEl?.checked),
        makePreviews: previewPlan.length
          ? ({ onStatus }) => makeUtilityPreviews({ file, meta, track, plan: previewPlan, strategyName: name, onStatus })
          : null
      };
      const teamName = team.name;
      const queued = enqueueEyeJob({
        label: `"${name}"`,
        run: async (task) => {
          const res = await saveStrategyFromRound({ ...job, onStatus: (text) => task.setStatus(text) });
          const bits = [`Added to ${teamName}.`];
          const w = res.written;
          if (w?.error) bits.push(`Notes from the rules: ${w.error}`);
          else if (w?.fromEye) {
            const kept = w.fellBack?.length || 0;
            bits.push(kept ? `Notes by aim4 eye, ${kept} from the rules.` : 'Notes by aim4 eye.');
          }
          if (res.utilityAdded) bits.push(`${res.utilityAdded} grenade${res.utilityAdded === 1 ? '' : 's'} archived.`);
          if (res.utilityDropped) bits.push(`${res.utilityDropped} left out: the archive for this map is full.`);
          const pv = res.previews;
          if (pv?.made) bits.push(`${pv.made} preview${pv.made === 1 ? '' : 's'} linked${pv.unlinked ? `, ${pv.unlinked} did not fit in the notes` : ''}.`);
          if (pv?.failed || (pv && !pv.made && pv.firstError)) bits.push(`${pv.failed || 'The'} preview${pv.failed === 1 ? '' : 's'} failed: ${pv.firstError}`);
          return { title: `Strategy saved: ${name}`, body: bits.join(' ') };
        }
      });
      stratMsg(
        queued.position
          ? `Queued "${name}" behind ${queued.position} other${queued.position === 1 ? '' : 's'}. You get a notice when it is saved.`
          : `Writing "${name}" in the background. You get a notice when it is saved.`
      );
      setPlaylistStratMode(false);
    } catch (err) {
      if (!destroyed) stratMsg(err?.message || 'Could not build that strategy.', true);
    } finally {
      stratBusy = false;
      if (!destroyed) syncStratButtons();
    }
  }

  stratConfirmBtn?.addEventListener('click', confirmStrategy);
  syncStratButtons();

  // The dock holds one panel at a time: bookmarks take it over, and closing
  // them hands it back to the notes rather than leaving an empty column.
  bookmarkBtn.addEventListener('click', () => {
    const open = playlistPanel.hidden;
    closePopovers(open ? playlistPanel : null);
    playlistPanel.hidden = !open;
    bookmarkBtn.classList.toggle('open', open);
    if (open) {
      renderPlaylists();
      if (!playlists) loadPlaylists();
      void ensureStratTeam();
    } else {
      setPlaylistStratMode(false);
      setNoteOpen(true, { focus: false });
    }
    syncKeysVisibility();
  });

  // ---- skull: one player's kills or deaths ----------------------------------

  /**
   * Every round's meta, for finding the picked player's kills. The viewer's
   * own where it has one; the rest come in one request in the light form the
   * search reads (kills stay, shots go), one at a time from an older server.
   */
  async function metasForCuts() {
    const missing = files.filter((f) => f && !peekMeta(f) && !cutMetas.has(f));
    if (missing.length) {
      try {
        const packs = await fetchRoundPacks(missing, { ticks: false, meta: 'match' });
        for (const [f, p] of packs) if (p?.meta) cutMetas.set(f, p.meta);
      } catch {
        /* an older server: one round at a time below */
      }
      const left = missing.filter((f) => !cutMetas.has(f));
      for (let i = 0; i < left.length && !destroyed; i += 6) {
        const got = await Promise.all(left.slice(i, i + 6).map((f) => metaFor(f)));
        got.forEach((m, j) => {
          if (m) cutMetas.set(left[i + j], m);
        });
      }
    }
    return files.map((f) => peekMeta(f) || cutMetas.get(f) || null);
  }

  /** A round with the roster to pick from: the one on screen, else any read so far. */
  function cutsRosterMeta() {
    if (activeMeta?.players?.length) return activeMeta;
    for (const f of files) {
      const m = peekMeta(f) || cutMetas.get(f);
      if (m?.players?.length) return m;
    }
    return null;
  }

  const teamNameOf = (t) => (t && typeof t === 'object' ? t.name || '' : '');
  const cutsNoun = (kind, n) => (n === 1 ? kind.replace(/s$/, '') : kind);

  function renderCutsPanel(msg = null, bad = false) {
    const meta = cutsRosterMeta();
    const teams = cutsTeams(meta?.players || [], teamNameOf(meta?.team1), teamNameOf(meta?.team2));
    cutsPickEl.innerHTML = teams.length
      ? cutsPickerHtml({ teams, kind: cutsKind, picked: cuts?.who?.id || '', escapeHtml })
      : '<p class="rv-popover-empty">Loading players</p>';
    const text =
      msg ??
      (cuts
        ? `${cuts.count} ${cutsNoun(cuts.kind, cuts.count)} in ${cuts.rounds} ${cuts.rounds === 1 ? 'round' : 'rounds'}`
        : '');
    cutsMsgEl.textContent = text;
    cutsMsgEl.classList.toggle('bad', Boolean(bad));
    cutsClearBtn.hidden = !cuts;
  }

  function syncCutsBtn() {
    // Red while a pick is playing, whether or not its panel is open.
    cutsBtn.classList.toggle('active', Boolean(cuts));
    cutsBtn.classList.toggle('open', !cutsPanel.hidden && !cuts);
    cutsBtn.title = cuts
      ? `${cuts.who.name || 'One player'}: ${cuts.kind} only`
      : "One player's kills or deaths";
  }

  function openCutsPanel() {
    closePopovers(cutsPanel);
    cutsPanel.hidden = false;
    renderCutsPanel();
    syncCutsBtn();
    syncKeysVisibility();
  }

  /**
   * Pick a player's kills or deaths (null: every round whole again). Rounds
   * without one leave the strip, and the playhead goes straight to the next
   * part to play unless `jump` is off.
   */
  /**
   * Each moment of the skull's cuts starts on the picked player in 3D, not on
   * whoever the camera happened to hold. Once per moment: picking someone
   * else by hand during it sticks until the next one. From fly or walk this
   * goes to first person; third person stays third person, on that player.
   * Runs after setFrame, so the 3D view already has this tick's players.
   */
  function syncCutsPov(index, tick) {
    if (!cuts) return;
    const at = cutIndexAt(cuts.byIndex, index, tick);
    if (at < 0) {
      // Out of every moment: coming back into one (even the same) starts on the player again.
      cutsPovAt = '';
      return;
    }
    if (!mode3d || !view3d || gifCapturing) return;
    const key = `${index}:${at}`;
    if (key === cutsPovAt) return;
    const slot = playerSlotIn(activeMeta?.players, cuts.who);
    // Not in this round's roster: nothing to watch, so stop asking every frame.
    if (slot < 0) {
      cutsPovAt = key;
      return;
    }
    // Not alive in this frame (or the round's ticks are still loading): try again on the next one.
    if (!canSpectateSlot(states, slot)) return;
    view3d.spectateSlot(slot);
    cutsPovAt = key;
  }

  async function applyCuts(pick, { jump = true } = {}) {
    const ask = ++cutsAsk;
    if (!pick?.who) {
      cuts = null;
      cutsEnded = false;
      cutsSkip = true;
      renderRoundStrip();
      renderActiveMarks();
      renderCutsPanel();
      syncCutsBtn();
      return;
    }
    renderCutsPanel('Reading rounds');
    const metas = await metasForCuts();
    if (destroyed || ask !== cutsAsk) return;
    // `at`: some moments per round file (a KD Matrix category), not every kill.
    const byIndex = metas.map((m, i) =>
      m ? roundCuts(m, pick.who, pick.kind, sequence.at(i)?.timing, pick.at ? pick.at[files[i]] || [] : null) : []
    );
    const { count, rounds: withCuts } = cutTotals(byIndex);
    if (!count) {
      cuts = null;
      renderRoundStrip();
      renderActiveMarks();
      renderCutsPanel(`${pick.who.name || 'This player'} has no ${pick.kind} here`, true);
      syncCutsBtn();
      return;
    }
    cuts = { who: pick.who, kind: pick.kind, at: pick.at || null, byIndex, count, rounds: withCuts };
    cutsSkip = true;
    cutsEnded = false;
    // A new pick watches its player at once, even inside the same moment.
    cutsPovAt = '';
    renderRoundStrip();
    renderActiveMarks();
    renderCutsPanel();
    syncCutsBtn();
    if (jump) jumpToCut();
  }

  /** Straight to the next part to play from the playhead, or the first one past the last. */
  function jumpToCut() {
    if (!cuts) return;
    const loc = sequence.locate(playback.position);
    let to = activeIndex >= 0 ? nextCut(cuts.byIndex, loc.index, loc.tick) : null;
    if (to?.inside) return;
    if (!to) to = nextCut(cuts.byIndex, -1, -Infinity);
    if (!to) return;
    // A round entered with a pick lands on its first cut, which is this one.
    if (to.index !== activeIndex) void selectRound(to.index, { seek: true });
    else playback.seek(cutSeconds(to.index, to.tick));
  }

  // The dock holds one panel at a time, so this one takes it over like the
  // bookmarks do, and closing it hands it back to the notes.
  cutsBtn.addEventListener('click', () => {
    if (cutsPanel.hidden) {
      openCutsPanel();
      return;
    }
    cutsPanel.hidden = true;
    setNoteOpen(true, { focus: false });
    syncCutsBtn();
    syncKeysVisibility();
  });

  cutsPanel.addEventListener('click', (e) => {
    const kindBtn = e.target.closest('[data-kc-kind]');
    if (kindBtn) {
      const kind = cutKind(kindBtn.dataset.kcKind);
      if (kind === cutsKind) return;
      cutsKind = kind;
      if (cuts) void applyCuts({ who: cuts.who, kind });
      else renderCutsPanel();
      return;
    }
    const playerBtn = e.target.closest('[data-kc-player]');
    if (playerBtn) {
      const id = playerBtn.dataset.kcPlayer;
      // The picked player again: back to every round.
      if (cuts && cuts.who.id === id && cuts.kind === cutsKind) {
        void applyCuts(null);
        return;
      }
      const p = (cutsRosterMeta()?.players || []).find((x) => x.id === id);
      void applyCuts({ who: { id, steamId: p?.steamId || '', name: p?.name || '' }, kind: cutsKind });
      return;
    }
    if (e.target.closest('#rv-cuts-clear')) void applyCuts(null);
  });

  /** A part of the round was dragged: stop and show the round there. */
  function seekRoundLocal(seconds) {
    const item = sequence.at(activeIndex);
    if (!item || !Number.isFinite(seconds)) return;
    if (playback.playing) {
      playback.pause();
      syncPlayButton();
    }
    const local = Math.max(0, Math.min(roundLocalMax(item), seconds));
    // A part that starts in the buy is a deliberate choice, same as dragging there.
    const timing = item.timing;
    if (local < Math.max(0, (timing.freezeEndTick - timing.startTick) / timing.tickRate)) freezeSkip = false;
    playback.seek(sequence.offsetOf(activeIndex) + local);
  }

  // ---- GIF creator ----------------------------------------------------------
  //
  // Same dock as the bookmarks. Frames are this viewer's own draws at chosen
  // ticks: the radar as it is on screen in 2D, the 3D scene in 3D.

  gifCreator = createGifCreator({
    panel: gifPanel,
    mapEl,
    canvas,
    photoIcon: dsIcon('add-photo', { size: 18 }),
    escapeHtml,
    viewer: {
      round: () => (activeMeta && files[activeIndex] ? { file: files[activeIndex], meta: activeMeta } : null),
      playheadTick: () => sequence.locate(playback.position).tick,
      can3d: () => Boolean(resolveMapSlug()),
      is3d: () => mode3d && Boolean(view3d),
      view3d: () => (mode3d ? view3d : null),
      async openCamera() {
        await setMode3d(true);
        if (destroyed || !mode3d || !view3d) return false;
        view3d.setMode('fly');
        sync3dButtons();
        return true;
      },
      /** Every tick of the round on screen, for the setpos of each grenade. Never the coarse track. */
      fullTrack: () => (files[activeIndex] ? store.get(files[activeIndex])?.full || store.loadFull(files[activeIndex]) : null),
      drawAt(tick) {
        const item = sequence.at(activeIndex);
        if (!item) return;
        draw({ index: activeIndex, tick, local: (tick - item.timing.startTick) / item.timing.tickRate });
      },
      beginCapture() {
        const state = { position: playback.position, playing: playback.playing };
        playback.pause();
        syncPlayButton();
        gifCapturing = true;
        return state;
      },
      endCapture(state) {
        gifCapturing = false;
        playback.seek(state.position);
        if (state.playing) playback.play();
        syncPlayButton();
        draw();
      },
      /** An end of the GIF's part was dragged: stop and show the round there. */
      seekLocal: seekRoundLocal
    }
  });

  gifBtn.addEventListener('click', () => {
    const opening = !gifCreator.isOpen;
    closePopovers(opening ? gifPanel : null);
    if (opening) gifCreator.open();
    else {
      gifCreator.close();
      setNoteOpen(true, { focus: false });
    }
    gifBtn.classList.toggle('open', opening);
    syncKeysVisibility();
  });

  // ---- live scoreboard ----------------------------------------------------
  //
  // Everything up to the round on screen, as two boards. The index is fetched
  // once for this demo and re-aggregated locally on every open, so stepping
  // from round 14 to round 20 costs no request.

  // Reached by holding Tab (and closed with its own ✕). The tool bar is the
  // eight overlay toggles and nothing else, so there is no button for it.
  const boardEl = el.querySelector('#rv-scoreboard');
  const boardBody = el.querySelector('#rv-scoreboard-body');
  const boardTitle = el.querySelector('#rv-scoreboard-title');
  let statsPayload = null;
  let statsPending = null;
  const detachBoardTips = attachTips(boardEl);

  function renderScoreboard() {
    if (!statsPayload) {
      boardBody.innerHTML = spinnerHtml('Loading match stats…');
      return;
    }
    const demo = statsPayload.demos?.[0];
    if (!demo) {
      boardBody.innerHTML = '<p class="view-empty">No stats for this match yet.</p>';
      return;
    }
    const upTo = rounds[activeIndex]?.round ?? 0;
    const rows = allRows(statsPayload).filter((r) => r.n <= upTo);
    const { players, demos } = indexMaps(statsPayload);
    const all = aggregatePlayers(rows, players, {}, demos);
    const teamOf = new Map(demo.players.map((p) => [p.id, p.team]));

    // Duel numbers are merged in by player id when they are ready. Until then
    // the columns render as dashes rather than zeroes, so a match still loading
    // never reads as a team that lost every fight.
    const duels = duelSummary;
    for (const p of all) {
      const d = duels?.get(p.id);
      if (d) {
        p.pfw = d.pfw;
        p.pfo = d.pfo;
        p.duels = d.duels;
        p.pfoBuckets = d.buckets;
      }
      const fights = (p.kills || 0) + (p.deaths || 0);
      p.tfw = fights > 0 ? ((p.kills || 0) / fights) * 100 : NaN;
    }

    boardTitle.textContent = `Rounds 1-${upTo}${duelStatsPending ? ' · computing duels…' : ''}`;
    const board = (team, name) => {
      const list = all.filter((p) => teamOf.get(p.id) === team);
      return `<div class="rv-board">
        <h4 class="rv-board-name team${team}">${escapeHtml(name)}</h4>
        ${statsTableHtml(list, {
          columns: PLAYER_COLUMNS_WITH_DUELS,
          fixedCount: PLAYER_FIXED_BASE.length,
          escapeHtml,
          sortKey: 'rating',
          sortDir: 'desc'
        })}
      </div>`;
    };
    boardBody.innerHTML = board(1, demo.name1) + board(2, demo.name2);
    bindStatsHScroll(boardBody);
  }

  /** @type {Map<string, object> | null} per-player duel numbers, once computed */
  let duelSummary = null;
  /** Retires an in-flight pass when the selection changes underneath it. */
  let duelStatsPass = 0;
  let duelStatsPending = false;
  let duelStatsDone = false;

  /**
   * Run the duel model over every round of this match, once.
   *
   * The scoreboard is a whole-match view, so the numbers behind it have to come
   * from every round rather than the one on screen. Rounds are pulled at full
   * detail through the same store the timeline uses, so anything already warmed
   * in the background costs nothing, and the work is yielded between rounds to
   * keep the transport responsive while it runs.
   */
  async function ensureDuelStats() {
    if (duelStatsDone || duelStatsPending) return;
    if (!activeMeta || !files.length) return;
    duelStatsPending = true;
    const pass = ++duelStatsPass;
    try {
      const network = await ensureZoneNetwork();
      const mapCode = renderer.mapCode || activeMeta.map || '';
      if (!network || !mapCode) return;
      prepareZones(network, mapCode);
      if (!hasControlField(network)) return;

      const stats = createDuelStats();
      for (const file of files) {
        if (destroyed || pass !== duelStatsPass) return;
        const track = store.get(file)?.full || (await store.loadFull(file));
        if (!track) continue;
        const meta = await metaFor(file);
        if (!meta?.players?.length) continue;
        addRoundDuels(stats, { meta, track, network, mapCode });
        // Hand the frame back between rounds; a full match is a second or so of
        // work and blocking straight through it would stall playback.
        await new Promise((r) => setTimeout(r, 0));
      }
      if (destroyed || pass !== duelStatsPass) return;
      duelSummary = summarizeDuelStats(stats);
      duelStatsDone = true;
    } catch {
      // Leave the columns as dashes; nothing else on the board depends on this.
    } finally {
      if (pass === duelStatsPass) duelStatsPending = false;
      if (!destroyed && !boardEl.hidden) renderScoreboard();
    }
  }

  /** When true, Tab is holding the board open; release always closes it. */
  let tabHoldingStats = false;

  function setScoreboardOpen(open) {
    const next = Boolean(open);
    boardEl.hidden = !next;
    if (!next) return;
    if (!statsDemoId) {
      boardBody.innerHTML = '<p class="view-empty">Load a full match to see live stats.</p>';
      return;
    }
    renderScoreboard();
    // Duel numbers are the viewer's own work rather than the stats API's, so
    // they start as soon as the board is opened and fill in when they land.
    ensureDuelStats();
    if (statsPayload || statsPending) return;
    statsPending = fetchStats([statsDemoId])
      .then((res) => {
        statsPayload = res;
        if (!destroyed && !boardEl.hidden) renderScoreboard();
      })
      .catch(() => {
        if (!destroyed) boardBody.innerHTML = '<p class="view-empty">Could not load stats.</p>';
      })
      .finally(() => {
        statsPending = null;
      });
  }

  function toggleScoreboard(force = null) {
    const open = force === null ? boardEl.hidden : force;
    // Clicking the tool button cancels a Tab-hold claim.
    if (force === null) tabHoldingStats = false;
    setScoreboardOpen(open);
  }

  el.querySelector('#rv-scoreboard-close').addEventListener('click', () => {
    tabHoldingStats = false;
    setScoreboardOpen(false);
  });

  function onTabDown(e) {
    if (!vkeys.is(e, 'stats')) return;
    if (e.target.matches?.('input, textarea, select')) return;
    if (!statsDemoId) return;
    e.preventDefault();
    if (e.repeat) return;
    // Hold Tab shows the board; overrides a click-opened sticky board.
    tabHoldingStats = true;
    setScoreboardOpen(true);
  }

  function onTabUp(e) {
    if (!vkeys.released(e, 'stats')) return;
    if (!tabHoldingStats) return;
    e.preventDefault();
    tabHoldingStats = false;
    setScoreboardOpen(false);
  }

  function onTabCancel() {
    if (!tabHoldingStats) return;
    tabHoldingStats = false;
    setScoreboardOpen(false);
  }

  function set3dRadarFit(on) {
    if (on) {
      if (!savedRadarView) {
        savedRadarView = {
          zoom: renderer.zoom,
          panX: renderer.panX,
          panY: renderer.panY,
          viewInset: { ...renderer.viewInset }
        };
        renderer.zoom = 1;
        renderer.panX = 0;
        renderer.panY = 0;
        renderer.viewInset = { top: 0, right: 0, bottom: 0, left: 0 };
        renderer.invalidateMapCache();
      }
      return;
    }
    if (!savedRadarView) return;
    renderer.zoom = savedRadarView.zoom;
    renderer.panX = savedRadarView.panX;
    renderer.panY = savedRadarView.panY;
    if (savedRadarView.viewInset) renderer.viewInset = savedRadarView.viewInset;
    savedRadarView = null;
    renderer.invalidateMapCache();
  }

  function setRadarOverview(on) {
    const next = Boolean(on) && mode3d;
    if (next === radarOverview) return;
    radarOverview = next;
    mapEl.classList.toggle('is-radar-overview', next);
    if (!destroyed) draw();
  }

  let qHoldingRadar = false;

  // ---- Q in 2D: a visual note from three presses ------------------------------
  //
  // Over a player, on the radar or on his row: the first press marks where the clip starts, the second where it ends,
  // and the third, within a few seconds of seeing that part on the timeline, queues it. Letting the time run out, or
  // Escape, drops it. The round keeps playing through all of it, which is how the two ends get to be different.

  const QUICK_CONFIRM_MS = 5000;
  /** How far from the droplet's centre, in screen pixels, still counts as over it. */
  const QUICK_HIT_PX = 18;
  /** @type {null | { slot: number, name: string, index: number, fromTick: number, toTick: number, confirming: boolean, deadline: number }} */
  let quickNote = null;
  let quickTimer = 0;
  let quickFadeTimer = 0;
  /** Where the pointer is over the map, or null when it is not. */
  let mapPointer = null;
  const quickRangeEl = document.createElement('div');
  quickRangeEl.className = 'rv-qnote-range';
  quickRangeEl.hidden = true;
  scrubEl.appendChild(quickRangeEl);
  const quickBannerEl = document.createElement('div');
  quickBannerEl.className = 'rv-qnote';
  quickBannerEl.setAttribute('role', 'status');
  quickBannerEl.hidden = true;
  mapEl.appendChild(quickBannerEl);
  mapEl.addEventListener('pointermove', (e) => {
    mapPointer = { x: e.clientX, y: e.clientY };
  });
  mapEl.addEventListener('pointerleave', () => {
    mapPointer = null;
  });

  /** The living player under the pointer: a row in the side panels, or a droplet on the radar. */
  function quickSlotUnderPointer() {
    if (hoverSlot >= 0) return hoverSlot;
    if (!mapPointer || !activeMeta) return -1;
    const at = renderer.radarFromClient(mapPointer.x, mapPointer.y);
    let best = -1;
    let bestDist = QUICK_HIT_PX;
    const pt = {};
    for (const p of activeMeta.players || []) {
      const s = states[p.slot];
      if (!s?.alive) continue;
      worldToRadar(renderer.mapCode, s.x, s.y, pt);
      const d = Math.hypot(pt.x - at.x, pt.y - at.y) * at.scale;
      if (d < bestDist) {
        bestDist = d;
        best = p.slot;
      }
    }
    return best;
  }

  function quickSay(text, { fade = false } = {}) {
    clearTimeout(quickFadeTimer);
    quickBannerEl.textContent = text;
    quickBannerEl.hidden = !text;
    if (fade) quickFadeTimer = setTimeout(() => (quickBannerEl.hidden = true), 3000);
  }

  function endQuickNote(text = '') {
    quickNote = null;
    clearInterval(quickTimer);
    quickTimer = 0;
    quickRangeEl.hidden = true;
    quickSay(text, { fade: Boolean(text) });
  }

  /** The part on the timeline, and what the next press does. Runs while there is one, so the part grows with the round. */
  function paintQuickNote() {
    const n = quickNote;
    if (!n) return;
    const at = sequence.locate(playback.position);
    const item = sequence.at(n.index);
    if (at.index !== n.index || !item) {
      endQuickNote('The end has to be in the same round.');
      return;
    }
    const to = n.confirming ? n.toTick : at.tick;
    const a = Math.min(n.fromTick, to);
    const b = Math.max(n.fromTick, to);
    const span = Math.max(1, item.timing.officialEndTick - item.timing.startTick);
    quickRangeEl.style.left = `${((a - item.timing.startTick) / span) * 100}%`;
    quickRangeEl.style.width = `${(Math.max(0, b - a) / span) * 100}%`;
    quickRangeEl.hidden = false;
    const clock = (tick) => clockAt(item.timing, tick).label;
    if (!n.confirming) {
      quickSay(`${n.name} from ${clock(n.fromTick)}. Q sets the end, Esc cancels.`);
      return;
    }
    const left = n.deadline - performance.now();
    if (left <= 0) {
      endQuickNote('Cancelled.');
      return;
    }
    quickSay(`${n.name} ${clock(a)} to ${clock(b)}. Q to queue it (${Math.ceil(left / 1000)}), Esc cancels.`);
  }

  /** One press of Q in 2D. @returns {boolean} whether it was taken */
  function onQuickNoteKey() {
    const here = sequence.locate(playback.position);
    if (!quickNote) {
      const slot = quickSlotUnderPointer();
      if (slot < 0) return false;
      const who = (activeMeta?.players || []).find((p) => p.slot === slot);
      if (!who) return false;
      if (!states[slot]?.alive) {
        quickSay(`${who.name} is dead here.`, { fade: true });
        return true;
      }
      if (!gifCreator) return false;
      quickNote = { slot, name: who.name || `Player ${slot}`, index: here.index, fromTick: here.tick, toTick: here.tick, confirming: false, deadline: 0 };
      clearInterval(quickTimer);
      quickTimer = setInterval(paintQuickNote, 100);
      paintQuickNote();
      return true;
    }
    if (!quickNote.confirming) {
      if (here.index !== quickNote.index) {
        endQuickNote('The end has to be in the same round.');
        return true;
      }
      const rate = sequence.at(here.index)?.timing?.tickRate || 64;
      if (Math.abs(here.tick - quickNote.fromTick) < rate / 2) {
        quickSay('Let the round move on first, then press Q again.');
        return true;
      }
      quickNote.toTick = here.tick;
      quickNote.confirming = true;
      quickNote.deadline = performance.now() + QUICK_CONFIRM_MS;
      paintQuickNote();
      return true;
    }
    const n = quickNote;
    const fromTick = Math.min(n.fromTick, n.toTick);
    const toTick = Math.max(n.fromTick, n.toTick);
    endQuickNote();
    gifCreator.queueQuick({ slot: n.slot, fromTick, toTick }).then(
      (queued) => quickSay(queued.position ? `Queued behind ${queued.position} other${queued.position === 1 ? '' : 's'}.` : 'Queued.', { fade: true }),
      (err) => quickSay(err?.message || 'It could not be queued.', { fade: true })
    );
    return true;
  }

  function onQuickNoteEscape(e) {
    if (e.key !== 'Escape' || !quickNote) return;
    e.preventDefault();
    e.stopPropagation();
    endQuickNote('Cancelled.');
  }
  window.addEventListener('keydown', onQuickNoteEscape, true);

  function onQDown(e) {
    // One key or two: 3D holds the radar overview, 2D drops a note on the hovered spot.
    if (!vkeys.is(e, mode3d ? 'overview' : 'note')) return;
    if (e.target.matches?.('input, textarea, select')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!mode3d) {
      if (e.repeat) return;
      if (onQuickNoteKey()) e.preventDefault();
      return;
    }
    e.preventDefault();
    if (e.repeat) return;
    qHoldingRadar = true;
    setRadarOverview(true);
  }

  function onQUp(e) {
    if (!vkeys.released(e, 'overview')) return;
    if (!qHoldingRadar) return;
    e.preventDefault();
    qHoldingRadar = false;
    setRadarOverview(false);
  }

  function onQCancel() {
    if (!qHoldingRadar) return;
    qHoldingRadar = false;
    setRadarOverview(false);
  }

  // Hold R in the 3D view: the demo runs backwards at 1x until it is let go.
  function onRDown(e) {
    if (!vkeys.is(e, 'rewind')) return;
    if (e.target.matches?.('input, textarea, select')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!mode3d) return;
    e.preventDefault();
    if (e.repeat) return;
    playback.rewind(true);
    syncPlayButton();
  }

  function onRUp(e) {
    if (!vkeys.released(e, 'rewind') || !playback.rewinding) return;
    e.preventDefault();
    playback.rewind(false);
    syncPlayButton();
  }

  function onRCancel() {
    if (!playback.rewinding) return;
    playback.rewind(false);
    syncPlayButton();
  }

  function onXDown(e) {
    if (!vkeys.is(e, 'xray')) return;
    if (e.target.matches?.('input, textarea, select')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!mode3d || !view3d) return;
    e.preventDefault();
    if (e.repeat) return;
    view3d.toggleXray();
    syncSoundAim();
  }

  // U, for the flat view: V (the explorer's key for it) hides the sidebars here.
  function onFlatKey(e) {
    if (!vkeys.is(e, 'flat')) return;
    if (e.target.matches?.('input, textarea, select')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!mode3d || !view3d) return;
    e.preventDefault();
    if (e.repeat) return;
    view3d.toggleFlat();
    syncSoundAim();
  }

  // N, not M: M already cycles the playback speed.
  function onSoundKey(e) {
    if (!vkeys.is(e, 'sound')) return;
    if (e.target.matches?.('input, textarea, select')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!mode3d || !view3d) return;
    e.preventDefault();
    if (e.repeat) return;
    view3d.toggleSound();
    syncSoundAim();
  }

  // I, for the aim analysis: A is a movement key in free roam.
  function onAimKey(e) {
    if (!vkeys.is(e, 'aim')) return;
    if (e.target.matches?.('input, textarea, select')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!mode3d || !view3d) return;
    e.preventDefault();
    if (e.repeat) return;
    toggleAim();
  }

  window.addEventListener('keydown', onTabDown, true);
  window.addEventListener('keyup', onTabUp, true);
  window.addEventListener('blur', onTabCancel);
  window.addEventListener('keydown', onQDown, true);
  window.addEventListener('keyup', onQUp, true);
  window.addEventListener('blur', onQCancel);
  window.addEventListener('keydown', onXDown, true);
  window.addEventListener('keydown', onFlatKey, true);
  window.addEventListener('keydown', onSoundKey, true);
  window.addEventListener('keydown', onAimKey, true);
  window.addEventListener('keydown', onRDown, true);
  window.addEventListener('keyup', onRUp, true);
  window.addEventListener('blur', onRCancel);

  // ---- coach --------------------------------------------------------------
  //
  // The analysis is pure and cheap (a couple of milliseconds a round), so it is
  // run once per round on demand and cached. Everything the coach shows — the
  // graph, the readout, the diamonds — reads off that one result.

  const chartsEl = el.querySelector('#rv-charts');
  const graphEl = el.querySelector('#rv-wingraph');
  const graphCanvas = el.querySelector('#rv-wingraph-canvas');
  const graphCtLabel = el.querySelector('#rv-wingraph-ct');
  const graphTLabel = el.querySelector('#rv-wingraph-t');
  const graphTip = el.querySelector('#rv-wingraph-tip');
  const mapGraphEl = el.querySelector('.rv-mapgraph');
  const mapCanvas = el.querySelector('#rv-mapgraph-canvas');
  const mapCtLabel = el.querySelector('#rv-mapgraph-ct');
  const mapTLabel = el.querySelector('#rv-mapgraph-t');
  const mapNeuLabel = el.querySelector('#rv-mapgraph-neu');
  const mapTip = el.querySelector('#rv-mapgraph-tip');
  /** CSS-pixel playhead on the canvas (for hit-testing + tip anchor). */
  let graphPlayhead = null;
  let graphHoverDot = false;
  let graphShift = false;
  let mapPlayhead = null;
  let mapHoverDot = false;
  /** round file -> { series, flags, gate } */
  const coachCache = new Map();
  /** round file -> map control series [{tick,t,ct,neu}] */
  const mapControlCache = new Map();

  /**
   * A duel lookup for one round's analysis pass, or null when the model has
   * nothing to work with.
   *
   * Stride matches `coachSampleStride` so each series point gets a duel scan
   * at the same tick rather than inheriting a stale answer from a coarser grid.
   */
  function seriesDuelsAt(index, roundMeta, track) {
    const file = files[index];
    if (!zoneNetwork || !file || !store.get(file)?.isFull) return null;
    const mapCode = renderer.mapCode || roundMeta.map || '';
    prepareZones(zoneNetwork, mapCode);
    if (!hasControlField(zoneNetwork)) return null;
    // Same baseline stride as the coach series (event ticks still sample
    // exactly; the scanner walks up to that tick).
    const scanner = createDuelScanner({
      stride: coachSampleStride(roundMeta.tickRate || 64)
    });
    return (tick) =>
      scanner.at({
        meta: roundMeta,
        track,
        tick,
        network: zoneNetwork,
        mapCode,
        roundKey: file
      });
  }

  /**
   * Analyse one round. `meta` must be that round's own full meta (never reuse
   * another round's). Results are cached per file for the session.
   */
  function coachFor(index, meta = null) {
    const file = files[index];
    if (!file) return null;
    if (coachCache.has(file)) return coachCache.get(file);
    // The caller's meta or the resolved one from metaFor, never activeMeta:
    // during a first visit that can still be fallbackMeta (summary fields,
    // maybe players) while the full track is already warm. An analysis built
    // from it could not be cached, so the draw loop asked for it again every
    // frame until the real meta landed: hundreds of ms a frame, which froze
    // the page a few seconds into each round of a list opened from a link
    // (whose fallback metas carry players, so the build ran; library rows
    // have none and it bailed).
    const real = peekMeta(file);
    const roundMeta = meta || real;
    if (!roundMeta?.players?.length) return null;
    // Full ticks only — never analyse against a missing / coarse buffer.
    const track = store.get(file)?.full || null;
    if (!track) return null;
    const scratch = [];
    let result;
    try {
      // Pass zones for bombsites and/or dynamic map-control.
      result = analyseRound({
        meta: roundMeta,
        track,
        network: zoneNetwork,
        coachSmokes: coachSmokesArchive,
        sampleAt: (tick) => {
          track.sampleAll(tick, scratch);
          return scratch;
        },
        duelsAt: seriesDuelsAt(index, roundMeta, track)
      });
    } catch {
      return null;
    }
    // Cache only an analysis built from authoritative meta (the caller's, per
    // the contract above, or the resolved one). This is what lets selectRound
    // KEEP the cache across revisits — the win chart used to be recomputed
    // from the full track on every switch back to a round already watched.
    coachCache.set(file, result);
    return result;
  }

  /**
   * A series point as the chart shows it.
   *
   * Each point carries two readings: the body-count win chance the coach
   * measures deaths against, and the same moment with the fights that were open
   * in it resolved forward. Everything on screen wants the second one, so the
   * promotion happens once, here, rather than at every label and tip.
   */
  function displaySample(point) {
    if (!point || !Number.isFinite(point.ctDuel)) return point;
    return {
      ...point,
      ct: point.ctDuel,
      t: point.tDuel,
      parts: point.duelParts || point.parts
    };
  }

  /** Win chance sample at (or just before) a tick from the cached series. */
  function coachSampleAt(result, tick) {
    if (!result?.series?.length) return null;
    let best = result.series[0];
    for (const s of result.series) {
      if (s.tick <= tick) best = s;
      else break;
    }
    return displaySample(best);
  }

  /**
   * The fights open at (or just before) `tick`, for the win chance.
   *
   * The tick is snapped to the scan grid so playback asks for the same answer
   * for several ticks running and pays for one scan, rather than recomputing
   * every pairing on the map on every rendered frame.
   *
   * Requires the same things the Duels tool does: map geometry, and full tick
   * data. Coarse data interpolates over a second and a half, which makes view
   * angles and movement speed meaningless — and a duel model reading those is
   * not conservative about it, it is confidently wrong.
   */
  function liveDuelsAt(tick) {
    if (!zoneNetwork || !activeMeta) return null;
    const file = files[activeIndex];
    const entry = store.get(file);
    if (!entry?.isFull || !entry.full) return null;
    const mapCode = renderer.mapCode || activeMeta.map || '';
    prepareZones(zoneNetwork, mapCode);
    if (!hasControlField(zoneNetwork)) return null;
    return winDuelScanner.at({
      meta: activeMeta,
      track: entry.full,
      tick: scanTickFor(tick),
      network: zoneNetwork,
      mapCode,
      roundKey: file
    });
  }

  /** Win chance for the side each roster team is playing this round. */
  function coachProbabilityAt(sample) {
    if (!sample) return null;
    const s1 = activeMeta?.team1Side === 'CT' ? sample.ct : sample.t;
    return { team1: s1, team2: 100 - s1, t: sample.t, ct: sample.ct };
  }

  /**
   * The round win chance, on the outer edges of the clock row and in the
   * Predicted Winrate header. Both are blanked when the chart is off — an odds
   * number with no graph behind it is a claim the user has not asked for and
   * cannot check.
   */
  function syncSideWinrates(now) {
    const pctFor = (side) =>
      side === 'CT' ? Math.round(now.ct) : side === 'T' ? Math.round(now.t) : null;
    for (const badge of [oddsLeftEl, oddsRightEl]) {
      if (!badge) continue;
      const pct = chartOn && now ? pctFor(badge.dataset.side) : null;
      badge.hidden = pct == null;
      badge.textContent = pct == null ? '' : `${pct}%`;
    }
    const t = chartOn && now ? pctFor('T') : null;
    const ct = chartOn && now ? pctFor('CT') : null;
    if (graphTLabel) graphTLabel.textContent = t == null ? '-' : `${t}%`;
    if (graphCtLabel) graphCtLabel.textContent = ct == null ? '-' : `${ct}%`;
  }

  /**
   * The CSS size of a chart canvas, kept by a ResizeObserver rather than read
   * off the layout every frame: getBoundingClientRect forces a layout, and
   * with the 3D view's overlays changing the DOM each frame that layout is
   * never clean, so the two charts cost a full layout apiece per frame.
   */
  const chartBoxes = new WeakMap();
  let chartObserver = null;
  function chartBox(canvas) {
    let box = chartBoxes.get(canvas);
    if (box) return box;
    const r = canvas.getBoundingClientRect();
    box = { width: r.width, height: r.height };
    if (typeof ResizeObserver !== 'function') return box;
    chartBoxes.set(canvas, box);
    chartObserver ??= new ResizeObserver((entries) => {
      for (const e of entries) {
        const b = chartBoxes.get(e.target);
        if (!b) continue;
        b.width = e.contentRect.width;
        b.height = e.contentRect.height;
      }
      lastWinDraw = '';
      lastMapDraw = '';
    });
    chartObserver.observe(canvas);
    return box;
  }
  /** What each chart last drew, so an unchanged frame is skipped. */
  let lastWinResult = null;
  let lastWinDraw = '';
  let lastMapSeries = null;
  let lastMapDraw = '';

  /** drawWinGraph's picture without its dot: one per round and size. */
  let winLayer = null;
  let winLayerKey = '';
  let winLayerResult = null;
  let winLayerMeta = null;

  function winGraphLayer(result, w, h, dpr, xAt, yAt) {
    const key = `${w}x${h}|${result.series.length}`;
    if (winLayer && key === winLayerKey && result === winLayerResult && activeMeta === winLayerMeta) return winLayer;
    winLayer ??= document.createElement('canvas');
    winLayer.width = w;
    winLayer.height = h;
    winLayerKey = key;
    winLayerResult = result;
    winLayerMeta = activeMeta;
    const series = result.series;
    const ctx = winLayer.getContext('2d');
    ctx.clearRect(0, 0, w, h);

    // Early / mid / late bands (freeze-end → end), behind the win% fill.
    const meta = activeMeta;
    if (meta && series.length > 1) {
      const bounds = phaseBounds(meta);
      const t0 = series[0].tick;
      const t1 = series[series.length - 1].tick;
      const xOfTick = (t) => {
        const f = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
        return Math.max(0, Math.min(1, f)) * w;
      };
      const midX = xOfTick(bounds.midStartTick);
      const lateX = xOfTick(bounds.lateStartTick);
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
      ctx.lineWidth = 1 * dpr;
      for (const x of [midX, lateX]) {
        if (x <= 0 || x >= w) continue;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
      const labels = [
        { x0: 0, x1: midX, label: 'Early' },
        { x0: midX, x1: lateX, label: 'Mid' },
        { x0: lateX, x1: w, label: 'Late' }
      ];
      ctx.fillStyle = 'rgba(180, 186, 196, 0.7)';
      ctx.font = `${10 * dpr}px system-ui, sans-serif`;
      ctx.textBaseline = 'top';
      for (const b of labels) {
        if (b.x1 - b.x0 < 28 * dpr) continue;
        ctx.fillText(b.label, b.x0 + 4 * dpr, 3 * dpr);
      }
      ctx.restore();
    }

    const fillTo = (baseline, above) => {
      ctx.beginPath();
      ctx.moveTo(0, baseline);
      for (let i = 0; i < series.length; i++) {
        const y = yAt(i);
        ctx.lineTo(xAt(i), above ? Math.min(y, baseline) : Math.max(y, baseline));
      }
      ctx.lineTo(w, baseline);
      ctx.closePath();
      ctx.fill();
    };

    const mid = h / 2;
    ctx.fillStyle = 'rgba(91, 159, 212, 0.42)'; // CT
    fillTo(mid, true);
    ctx.fillStyle = 'rgba(230, 6, 17, 0.42)'; // T
    fillTo(mid, false);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 1 * dpr;
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(w, mid);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(180, 186, 196, 0.95)';
    ctx.lineWidth = 1.6 * dpr;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (let i = 0; i < series.length; i++) {
      const x = xAt(i);
      const y = yAt(i);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    return winLayer;
  }

  function drawWinGraph(result, tick) {
    if (!graphCanvas || !result?.series?.length) {
      graphPlayhead = null;
      lastWinDraw = '';
      return;
    }
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const box = chartBox(graphCanvas);
    const w = Math.max(1, Math.round(box.width * dpr));
    const h = Math.max(1, Math.round(box.height * dpr));

    const series = result.series;
    const span = Math.max(1, series.length - 1);
    // Always CT share on Y: top = CT 100% (blue), bottom = T 100% (red).
    // `ctDuel` is the same moment with the fights that were open in it resolved
    // forward; it is what the badges and the playhead read, so the line has to
    // read it too or the dot would sit off its own curve during every fight.
    const ctShare = (p) => (Number(p?.ctDuel ?? p?.ct) || 0) / 100;
    const xAt = (i) => (i / span) * w;
    const yAt = (i) => h - ctShare(series[i]) * h;

    // Playhead follows the series curve (half-second / event samples), not a
    // per-tick recompute.
    let i0 = 0;
    for (let i = 0; i < series.length; i++) if (series[i].tick <= tick) i0 = i;
    const i1 = Math.min(series.length - 1, i0 + 1);
    let f = 0;
    if (i1 > i0) {
      const t0 = series[i0].tick;
      const t1 = series[i1].tick;
      f = t1 > t0 ? Math.min(1, Math.max(0, (tick - t0) / (t1 - t0))) : 0;
    }
    const px = xAt(i0) * (1 - f) + xAt(i1) * f;
    const py = yAt(i0) * (1 - f) + yAt(i1) * f;
    // Badge / tip text steps on series points; playhead Y lerps between them.
    const sample = coachSampleAt(result, tick);
    graphPlayhead = { x: px / dpr, y: py / dpr, tick, sample };
    if (sample) {
      const ctText = `${Math.round(sample.ct)}%`;
      const tText = `${Math.round(sample.t)}%`;
      // Only on a change: every write is a DOM change, and the radar reads its
      // size right after this, which would lay the page out again every frame.
      if (graphCtLabel && graphCtLabel.textContent !== ctText) graphCtLabel.textContent = ctText;
      if (graphTLabel && graphTLabel.textContent !== tText) graphTLabel.textContent = tText;
    }
    // The picture only changes when the dot moves a pixel. Playing, that is a
    // few times a second, not every frame: the graph is a few hundred pixels
    // wide and a round lasts minutes.
    const key = `${w}x${h}|${Math.round(px)}|${Math.round(py)}`;
    if (result === lastWinResult && key === lastWinDraw) {
      updateWinGraphTip();
      return;
    }
    lastWinResult = result;
    lastWinDraw = key;
    if (graphCanvas.width !== w || graphCanvas.height !== h) {
      graphCanvas.width = w;
      graphCanvas.height = h;
    }
    const ctx = graphCanvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    // The bands, the fills and the curve do not move while the round plays; only
    // the dot does. Drawn once per round and size, then blitted under the dot.
    ctx.drawImage(winGraphLayer(result, w, h, dpr, xAt, yAt), 0, 0);

    const r = 4 * dpr;
    ctx.beginPath();
    ctx.arc(px, py, r + 1.2 * dpr, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fillStyle = '#b5b5b5';
    ctx.fill();

    updateWinGraphTip();
  }

  function escapeTip(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function updateWinGraphTip() {
    if (!graphTip) return;
    if (!chartOn || !graphHoverDot || !graphPlayhead) {
      graphTip.hidden = true;
      return;
    }
    const sample =
      graphPlayhead.sample ||
      coachSampleAt(coachFor(activeIndex), graphPlayhead.tick);
    if (!sample) {
      graphTip.hidden = true;
      return;
    }
    const map = activeMeta?.map || '';
    const ctPct = Number.isFinite(sample.ct) ? sample.ct : 50;
    const summary = `CT ${ctPct.toFixed(0)}%  T ${(100 - ctPct).toFixed(0)}%`;
    const detail = explainRoundLines(sample, map);
    if (graphShift && detail.length) {
      graphTip.innerHTML = `<strong>${escapeTip(summary)}</strong><br>${detail
        .map(escapeTip)
        .join('<br>')}`;
    } else {
      graphTip.textContent = summary;
    }
    graphTip.hidden = false;
    const canvasRect = graphCanvas.getBoundingClientRect();
    const hostRect = graphEl.getBoundingClientRect();
    const left = canvasRect.left - hostRect.left + graphPlayhead.x;
    const top = canvasRect.top - hostRect.top + graphPlayhead.y;
    graphTip.style.left = `${left}px`;
    graphTip.style.top = `${top}px`;
  }

  function onGraphPointerMove(e) {
    if (!graphPlayhead || !graphCanvas) {
      graphHoverDot = false;
      updateWinGraphTip();
      return;
    }
    const rect = graphCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const near =
      Math.hypot(x - graphPlayhead.x, y - graphPlayhead.y) <= 16;
    if (near !== graphHoverDot) {
      graphHoverDot = near;
      graphCanvas.classList.toggle('is-dot-hover', near);
    }
    updateWinGraphTip();
  }

  function onGraphPointerLeave() {
    graphHoverDot = false;
    graphCanvas?.classList.remove('is-dot-hover');
    updateWinGraphTip();
  }

  function onGraphShiftKey(e) {
    if (e.key !== 'Shift') return;
    graphShift = e.type === 'keydown';
    if (graphHoverDot) updateWinGraphTip();
  }

  graphCanvas?.addEventListener('pointermove', onGraphPointerMove);
  graphCanvas?.addEventListener('pointerleave', onGraphPointerLeave);
  window.addEventListener('keydown', onGraphShiftKey);
  window.addEventListener('keyup', onGraphShiftKey);

  function updateMapControlTip() {
    if (!mapTip) return;
    if (!chartOn || !mapHoverDot || !mapPlayhead?.sample) {
      mapTip.hidden = true;
      return;
    }
    const s = mapPlayhead.sample;
    mapTip.innerHTML =
      `<strong>Map control</strong><br>` +
      `T ${Math.round(s.t)}% · Neutral ${Math.round(s.neu)}% · CT ${Math.round(s.ct)}%`;
    mapTip.hidden = false;
    if (!mapCanvas || !mapGraphEl) return;
    const canvasRect = mapCanvas.getBoundingClientRect();
    const hostRect = mapGraphEl.getBoundingClientRect();
    mapTip.style.left = `${canvasRect.left - hostRect.left + mapPlayhead.x}px`;
    mapTip.style.top = `${canvasRect.top - hostRect.top + mapPlayhead.y}px`;
  }

  function onMapGraphPointerMove(e) {
    if (!mapPlayhead || !mapCanvas) {
      mapHoverDot = false;
      updateMapControlTip();
      return;
    }
    const rect = mapCanvas.getBoundingClientRect();
    const near =
      Math.hypot(e.clientX - rect.left - mapPlayhead.x, e.clientY - rect.top - mapPlayhead.y) <=
      16;
    if (near !== mapHoverDot) {
      mapHoverDot = near;
      mapCanvas.classList.toggle('is-dot-hover', near);
    }
    updateMapControlTip();
  }

  function onMapGraphPointerLeave() {
    mapHoverDot = false;
    mapCanvas?.classList.remove('is-dot-hover');
    updateMapControlTip();
  }

  mapCanvas?.addEventListener('pointermove', onMapGraphPointerMove);
  mapCanvas?.addEventListener('pointerleave', onMapGraphPointerLeave);

  function syncChartBtn() {
    chartBtn?.classList.toggle('active', chartOn);
  }

  /** Win% + map-control graphs — driven by the Chart tool, not coach mode. */
  function syncWinChart(tick = null) {
    if (chartsEl) chartsEl.hidden = !chartOn;
    syncChartBtn();
    if (!chartOn) {
      syncSideWinrates(null);
      graphPlayhead = null;
      mapPlayhead = null;
      graphHoverDot = false;
      mapHoverDot = false;
      if (graphTip) graphTip.hidden = true;
      if (mapTip) mapTip.hidden = true;
      return;
    }
    const at = tick ?? sequence.locate(playback.position).tick;
    const result = coachFor(activeIndex);
    if (result) drawWinGraph(result, at);
    syncSideWinrates(coachProbabilityAt(coachSampleAt(result, at)));
    syncMapControlChart(at);
  }

  /**
   * The series being built, at most one, for the round on screen. Done in one go
   * this froze playback for up to a second on the first visit to every round;
   * in slices between frames, the chart simply fills in when it is ready.
   */
  let mapControlJob = null;
  const MAP_CONTROL_SLICE_MS = 5;
  /** The chart is waiting on the zone network. */
  let mapControlWaiting = false;

  function buildMapControlInSlices(file, args) {
    const job = { file, steps: mapControlSeriesSteps(args) };
    mapControlJob = job;
    const slice = () => {
      if (destroyed || mapControlJob !== job) return;
      if (!chartOn) {
        mapControlJob = null;
        return;
      }
      const until = performance.now() + MAP_CONTROL_SLICE_MS;
      let at;
      try {
        do at = job.steps.next();
        while (!at.done && performance.now() < until);
      } catch {
        mapControlJob = null;
        return;
      }
      if (!at.done) {
        requestAnimationFrame(slice);
        return;
      }
      mapControlJob = null;
      mapControlCache.set(file, at.value);
      if (files[activeIndex] === file) syncMapControlChart(sequence.locate(playback.position).tick);
    };
    requestAnimationFrame(slice);
  }

  function mapControlFor(index) {
    const file = files[index];
    if (!file) return null;
    if (mapControlCache.has(file)) return mapControlCache.get(file);
    if (mapControlJob?.file === file) return null;
    // Same trust rule as coachFor: the resolved meta only. Cone-casting the
    // whole track is the most expensive thing a round switch can trigger, so
    // it runs once, from the real meta, and the cache survives revisits.
    const roundMeta = peekMeta(file);
    if (!roundMeta?.players?.length) return null;
    const track = store.get(file)?.full || null;
    if (!track) return null;
    const net = zoneNetwork;
    if (!net) return null;
    const mapCode = renderer.mapCode || roundMeta.map || '';
    if (!renderer.image || !mapCode) return null;
    prepareZones(net, mapCode);
    if (!hasControlField(net)) return null;
    try {
      buildMapControlInSlices(file, {
        meta: roundMeta,
        track,
        geom: net._fieldGeom,
        castCone: createConeCaster({
          meta: roundMeta,
          network: net,
          mapCode,
          radarImage: renderer.image
        })
      });
    } catch {
      /* no chart for this round */
    }
    return null;
  }

  function mapSampleAt(series, tick) {
    if (!series?.length) return null;
    let best = series[0];
    for (const s of series) {
      if (s.tick <= tick) best = s;
      else break;
    }
    return best;
  }

  function drawMapControlGraph(series, tick) {
    if (!mapCanvas || !series?.length) {
      mapPlayhead = null;
      lastMapDraw = '';
      return;
    }
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const box = chartBox(mapCanvas);
    const w = Math.max(1, Math.round(box.width * dpr));
    const h = Math.max(1, Math.round(box.height * dpr));
    // Same rule as the win graph: draw again when the dot has moved a pixel.
    {
      const sp = Math.max(1, series.length - 1);
      let j = 0;
      for (let i = 0; i < series.length; i++) if (series[i].tick <= tick) j = i;
      const a = series[j];
      const b = series[Math.min(series.length - 1, j + 1)];
      const f = b.tick > a.tick ? Math.min(1, Math.max(0, (tick - a.tick) / (b.tick - a.tick))) : 0;
      const key = `${w}x${h}|${Math.round(((j + f) / sp) * w)}|${a.ct}|${a.neu}`;
      if (series === lastMapSeries && key === lastMapDraw) return;
      lastMapSeries = series;
      lastMapDraw = key;
    }
    if (mapCanvas.width !== w || mapCanvas.height !== h) {
      mapCanvas.width = w;
      mapCanvas.height = h;
    }
    const ctx = mapCanvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);

    const span = Math.max(1, series.length - 1);
    const xAt = (i) => (i / span) * w;
    // Stacked: bottom CT, middle neutral, top T (y=0 is top of canvas).
    const yCt = (i) => h - (series[i].ct / 100) * h;
    const yNeuTop = (i) => h - ((series[i].ct + series[i].neu) / 100) * h;

    const fillBand = (yBottomFn, yTopFn, color) => {
      ctx.beginPath();
      ctx.moveTo(0, yBottomFn(0));
      for (let i = 0; i < series.length; i++) ctx.lineTo(xAt(i), yBottomFn(i));
      for (let i = series.length - 1; i >= 0; i--) ctx.lineTo(xAt(i), yTopFn(i));
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.fill();
    };

    // Bottom band = CT (up from canvas bottom).
    fillBand(
      () => h,
      yCt,
      'rgba(91, 159, 212, 0.72)'
    );
    // Middle = neutral.
    fillBand(
      yCt,
      yNeuTop,
      'rgba(150, 156, 168, 0.38)'
    );
    // Top = T.
    fillBand(
      yNeuTop,
      () => 0,
      'rgba(230, 6, 17, 0.72)'
    );

    // Jagged separators.
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.25)';
    ctx.lineWidth = 1 * dpr;
    ctx.beginPath();
    for (let i = 0; i < series.length; i++) {
      const x = xAt(i);
      const y = yCt(i);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.beginPath();
    for (let i = 0; i < series.length; i++) {
      const x = xAt(i);
      const y = yNeuTop(i);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    let i0 = 0;
    for (let i = 0; i < series.length; i++) if (series[i].tick <= tick) i0 = i;
    const i1 = Math.min(series.length - 1, i0 + 1);
    let f = 0;
    if (i1 > i0) {
      const t0 = series[i0].tick;
      const t1 = series[i1].tick;
      f = t1 > t0 ? Math.min(1, Math.max(0, (tick - t0) / (t1 - t0))) : 0;
    }
    const px = xAt(i0) * (1 - f) + xAt(i1) * f;
    const sample = mapSampleAt(series, tick);
    const ct = sample?.ct ?? 0;
    const neu = sample?.neu ?? 0;
    const tShare = sample?.t ?? 0;
    const py = h - ((ct + neu / 2) / 100) * h;
    const r = 3.5 * dpr;
    ctx.beginPath();
    ctx.arc(px, py, r + 1.2 * dpr, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fillStyle = '#b5b5b5';
    ctx.fill();

    mapPlayhead = { x: px / dpr, y: py / dpr, tick, sample };
    // Numbers only: the header is a title plus a readout now, and the colours
    // (blue / grey / red) already say which share is which. The hover tip
    // still spells out CT, neutral and T in words.
    if (mapCtLabel) mapCtLabel.textContent = `${Math.round(ct)}%`;
    if (mapTLabel) mapTLabel.textContent = `${Math.round(tShare)}%`;
    if (mapNeuLabel) mapNeuLabel.textContent = `${Math.round(neu)}%`;
  }

  function syncMapControlChart(tick) {
    if (!chartOn || !mapCanvas) return;
    const series = mapControlFor(activeIndex);
    if (series) {
      drawMapControlGraph(series, tick);
      return;
    }
    mapPlayhead = null;
    if (mapCtLabel) mapCtLabel.textContent = '-';
    if (mapTLabel) mapTLabel.textContent = '-';
    if (mapNeuLabel) mapNeuLabel.textContent = '-';
    // Not the last round's picture while this one's is on its way.
    if (lastMapSeries) {
      mapCanvas.getContext('2d').clearRect(0, 0, mapCanvas.width, mapCanvas.height);
      lastMapSeries = null;
      lastMapDraw = '';
    }
    const file = files[activeIndex];
    // Under way: its last slice paints it.
    if (mapControlJob?.file === file) return;
    // Chart works without the positions overlay — load the zone network on demand.
    // Once: this runs every frame, and one answer is all it needs.
    if (mapControlWaiting) return;
    mapControlWaiting = true;
    const wantTick = tick;
    ensureZoneNetwork().then(() => {
      mapControlWaiting = false;
      if (destroyed || !chartOn || files[activeIndex] !== file) return;
      mapControlCache.delete(file);
      const built = mapControlFor(activeIndex);
      if (built) drawMapControlGraph(built, wantTick);
    });
  }

  function hideCoachPick() {
    if (coachPick) coachPick.hidden = true;
    coachPicking = false;
    pendingCoachTeam = null;
    coachPickTeamLocked = false;
    syncCoachBtn();
  }

  function rosterForCoachTeam(team) {
    const byId = new Map();
    const add = (meta) => {
      for (const p of meta?.players || []) {
        if (p.team === team && p.id) byId.set(p.id, p);
      }
    };
    add(activeMeta);
    for (const r of rounds || []) add(r);
    return [...byId.values()].sort((a, b) =>
      String(a.name || '').localeCompare(String(b.name || ''))
    );
  }

  function showCoachTeamStep() {
    if (!coachAvailable) return;
    coachPickTeamLocked = false;
    pendingCoachTeam = null;
    const t1 = activeMeta?.team1?.name || rounds[activeIndex]?.team1?.name || 'Team 1';
    const t2 = activeMeta?.team2?.name || rounds[activeIndex]?.team2?.name || 'Team 2';
    if (coachPickTitle) coachPickTitle.textContent = 'Coach which team?';
    if (coachPickT1) coachPickT1.textContent = t1;
    if (coachPickT2) coachPickT2.textContent = t2;
    if (coachPickTeams) coachPickTeams.hidden = false;
    if (coachPickPlayers) coachPickPlayers.hidden = true;
    if (coachPickBack) coachPickBack.hidden = true;
    coachPicking = true;
    if (coachPick) coachPick.hidden = false;
    syncCoachBtn();
  }

  function showCoachPick() {
    showCoachTeamStep();
  }

  function showCoachPlayerStep(team, { lockedTeam = false } = {}) {
    if (!coachAvailable) return;
    if (team !== 1 && team !== 2) return;
    pendingCoachTeam = team;
    coachPickTeamLocked = lockedTeam;
    const roster = rosterForCoachTeam(team);
    if (coachPickTitle) coachPickTitle.textContent = 'Which players?';
    if (coachPickTeams) coachPickTeams.hidden = true;
    if (coachPickPlayers) coachPickPlayers.hidden = false;
    if (coachPickBack) coachPickBack.hidden = lockedTeam;
    if (coachPickPlayerList) {
      if (!roster.length) {
        coachPickPlayerList.innerHTML =
          '<p class="rv-popover-empty">No players found for this team.</p>';
      } else {
        coachPickPlayerList.innerHTML = roster
          .map(
            (p) => `<label class="rv-coach-pick-player">
              <input type="checkbox" data-player-id="${escapeHtml(p.id)}" checked />
              <span>${escapeHtml(p.name || p.id)}</span>
            </label>`
          )
          .join('');
      }
    }
    coachPicking = true;
    if (coachPick) coachPick.hidden = false;
    syncCoachBtn();
  }

  function selectedCoachPlayerIds() {
    if (!coachPickPlayerList) return [];
    return [...coachPickPlayerList.querySelectorAll('input[type="checkbox"][data-player-id]')]
      .filter((el) => el.checked)
      .map((el) => el.dataset.playerId)
      .filter(Boolean);
  }

  async function demoAlreadyCoached() {
    // Any persisted coach note locks the demo: notes stay and never regenerate.
    for (const file of files) {
      try {
        let meta = null;
        if (file === files[activeIndex] && activeMeta) meta = activeMeta;
        else if (metaCache.has(file)) meta = await metaCache.get(file);
        else meta = await metaFor(file);
        if (notesFromMeta(meta).some((n) => n.kind === 'coach')) return true;
      } catch {
        /* keep scanning */
      }
    }
    return false;
  }

  async function hydrateCoachNotedFromDisk() {
    coachNotedFiles.clear();
    for (const file of files) {
      try {
        let meta = null;
        if (file === files[activeIndex] && activeMeta) meta = activeMeta;
        else if (metaCache.has(file)) meta = await metaCache.get(file);
        else meta = await metaFor(file);
        setCoachNoted(file, notesFromMeta(meta));
      } catch {
        /* skip */
      }
    }
    syncCoachRoundChips();
  }

  async function registerTeamAutocoach(side) {
    const demoId = String(statsDemoId || '');
    if (!demoId) return;
    try {
      let teamId = String(coachTeamId || '');
      if (!teamId) {
        const teams = await fetchTeams().catch(() => []);
        const list = Array.isArray(teams) ? teams : teams?.teams || [];
        const meta = activeMeta || rounds[0] || {};
        const n1 = teamNameKey(meta.team1?.name || meta.name1 || '');
        const n2 = teamNameKey(meta.team2?.name || meta.name2 || '');
        const hit = list.find((t) => {
          const key = teamNameKey(t.name);
          return key && (key === n1 || key === n2);
        });
        teamId = hit?.id || '';
      }
      if (!teamId) return;
      await markTeamAutocoachDemo(teamId, demoId, side);
    } catch {
      /* team registry is best-effort; notes already persist on the rounds */
    }
  }

  function defaultCoachFocusPlayers(team) {
    const reviewId = String(coachReviewPlayerId || '');
    if (reviewId) return new Set([reviewId]);
    return new Set(
      rosterForCoachTeam(team)
        .map((p) => String(p.id || ''))
        .filter(Boolean)
    );
  }

  async function enableCoachForTeam(team, { force = false, players = null } = {}) {
    if (!coachAvailable) return;
    if (team !== 1 && team !== 2) return;
    const locked = !force && (await demoAlreadyCoached());
    // Metered only when generating fresh notes — restoring an analyzed demo is free.
    if (!locked && !spentCoach) {
      if (!(await useMeteredFeature(CAP.DEMOS_AUTO_COACH, { host: el }))) {
        hideCoachPick();
        return;
      }
      spentCoach = true;
    }
    coachTeam = team;
    const reviewId = String(coachReviewPlayerId || '');
    if (reviewId) {
      coachFocusPlayers = new Set([reviewId]);
    } else if (players instanceof Set) {
      coachFocusPlayers = new Set([...players].map((id) => String(id || '')).filter(Boolean));
    } else if (Array.isArray(players)) {
      coachFocusPlayers = new Set(players.map((id) => String(id || '')).filter(Boolean));
    } else {
      coachFocusPlayers = defaultCoachFocusPlayers(team);
    }
    hideCoachPick();
    coachOn = true;
    // Phone coach starts map-first; the roster tool brings the sidebars back.
    if (stackedQuery.matches) rostersOn = false;
    syncCoachBtn();
    syncRostersLayout();
    if (locked) {
      spentCoach = true;
      await hydrateCoachNotedFromDisk();
      renderActiveMarks();
      enterCoachRoundMoment();
      return;
    }
    coachScanning = true;
    try {
      await ensureZoneNetwork();
      const mapCode = renderer.mapCode || activeMeta?.map || '';
      if (zoneNetwork && mapCode && renderer.image) {
        prepareZones(zoneNetwork, mapCode);
      }
      await analyseAllCoachRounds();
      await registerTeamAutocoach(team);
    } finally {
      coachScanning = false;
    }
    renderActiveMarks();
    syncCoachRoundChips();
    enterCoachRoundMoment();
  }

  // ---- similar rounds -----------------------------------------------------
  // The panel reads the viewer when Scan is pressed: this round, the moment on
  // the clock, and the strokes drawn on it (similarRounds.js).
  const similarBtn = el.querySelector('#rv-similar');
  const similar = similarAvailable
    ? createSimilarRounds({
        escapeHtml,
        getContext: () => {
          const file = files[activeIndex];
          const meta = (file && peekMeta(file)) || activeMeta;
          if (!file || !meta) return null;
          return {
            file,
            meta,
            tick: playheadTick(),
            mapCode: renderer.mapCode || meta.map || '',
            strokes: drawing.strokes()
          };
        }
      })
    : null;
  if (similar) {
    el.querySelector('.rv-side-body')?.prepend(similar.el);
    similar.onToggle((open) => similarBtn?.classList.toggle('active', open));
    similarBtn?.addEventListener('click', () => {
      const open = similar.toggle();
      similarBtn.classList.toggle('active', open);
      if (open) setSideOpen(true);
    });
  }

  chartBtn?.addEventListener('click', async () => {
    if (!chartOn && !spentRoundWin) {
      if (!(await useMeteredFeature(CAP.DEMOS_ROUND_WIN_PREDICTION, { host: el }))) return;
      spentRoundWin = true;
    }
    chartOn = !chartOn;
    if (chartOn) {
      coachCache.clear();
      await refreshZonePresence();
    }
    syncWinChart();
    draw();
  });

  /**
   * Turn the win chart on without spending anything for tiers that hold the
   * capability outright (unlimited). A metered tier is left to ask for it, so a
   * Solo Lite or Team Tier 3 account does not silently burn its one daily use
   * by opening a demo.
   */
  void (async () => {
    const ents = getEntitlements();
    if (!ents) return;
    await ents.ready();
    if (destroyed || chartOn) return;
    // On the stacked layout the chart dock covers the rosters, so it waits to
    // be asked for rather than opening over them on arrival.
    if (stackedQuery.matches) return;
    if (!ents.quota(CAP.DEMOS_ROUND_WIN_PREDICTION).unlimited) return;
    spentRoundWin = true;
    chartOn = true;
    coachCache.clear();
    await refreshZonePresence();
    syncWinChart();
    draw();
  })();

  // Comms load themselves if this demo has any: the point of attaching a
  // recording is that it is simply there next time, not that it has to be
  // switched on again. One small request when nothing is attached.
  void (async () => {
    if (!commsDemoId) return;
    await comms.load();
    if (destroyed) return;
    syncCommsBtn();
    if (comms.attached) draw();
  })();

  zonesBtn?.addEventListener('click', async () => {
    // Map control is metered at one a day on the low band and unlimited on the
    // high band. Only charged on the way on, never on the way off.
    if (!zonesOn && !spentMapControl) {
      if (!(await useMeteredFeature(CAP.DEMOS_MAP_CONTROL, { host: el }))) return;
      spentMapControl = true;
    }
    zonesOn = !zonesOn;
    syncZonesBtn();
    if (zonesOn) {
      await refreshZonePresence();
      coachCache.clear();
    } else {
      if (!chartOn) zonePresence = null;
      resetZoneVisionCache(zoneVisionCache);
    }
    draw();
  });

  // Off → team 1 → team 2 → off. A cycle rather than a picker: there are only
  // ever two answers, and the tooltip names the one currently in force.
  povBtn?.addEventListener('click', async () => {
    if (mode3d) {
      immerse3d = !immerse3d;
      sync3dButtons();
      return;
    }
    povTeam = povTeam === 0 ? 1 : povTeam === 1 ? 2 : 0;
    povFollowSide = povSideNow();
    povVision.reset();
    syncPovBtn();
    // Line of sight is what the mode is built on, same as the duels tool.
    if (povTeam) await ensureZoneNetwork();
    renderScoreboards();
    draw();
  });

  // The mic button is a toggle once comms are attached and a way in to the
  // attach dialog before that. Shift-click always opens the dialog, so a
  // mapping can be fixed without detaching first.
  commsBtn?.addEventListener('click', async (e) => {
    // Toggling only makes sense once there is something to toggle. Before
    // that — nothing attached, or attached with no sync point — a click opens
    // the dialog, which is where both of those get fixed.
    if (comms.placed && !e.shiftKey) {
      comms.setEnabled(!comms.state.enabled);
      syncCommsBtn();
      draw();
      return;
    }
    await openComms();
  });

  duelsBtn?.addEventListener('click', async () => {
    // Same metering shape as map control: charged once per opened viewer, on
    // the way on only, never again when it is toggled back off and on.
    if (!duelsOn && !spentDuelStats) {
      if (!(await useMeteredFeature(CAP.DEMOS_DUEL_WIN_PREDICTION, { host: el }))) return;
      spentDuelStats = true;
    }
    duelsOn = !duelsOn;
    syncDuelsBtn();
    if (duelsOn) {
      // The duel sight test needs the painted geometry, same as the zones tool.
      await ensureZoneNetwork();
    } else {
      duelOverlay.reset();
      duelHover = null;
      duelHitLines = [];
      duelFeedKey = '';
      if (duelFeedEl) {
        duelFeedEl.innerHTML = '';
        duelFeedEl.hidden = true;
      }
    }
    draw();
  });

  coachBtn?.addEventListener('click', async () => {
    if (!coachAvailable) return;
    if (coachOn) {
      // Notes stay on disk; what goes away is every trace of them on screen -
      // the notes themselves, the scrub markers, and the round chips that said
      // a round had something to look at.
      coachOn = false;
      coachScanning = false;
      coachPassId += 1;
      coachFocusPlayers = null;
      cancelViewAnim();
      hideCoachPick();
      // Leaving coach restores the under-map rosters on phones.
      if (stackedQuery.matches) rostersOn = true;
      syncCoachBtn();
      syncRostersLayout();
      const vis = visibleNoteIndices();
      noteIndex = vis.includes(noteIndex) ? noteIndex : (vis[0] ?? -1);
      renderNoteDock({ forceText: true });
      renderActiveMarks();
      syncCoachRoundChips();
      return;
    }
    if (coachPicking) {
      hideCoachPick();
      return;
    }
    // Reviewing one player: skip the pickers and show only their notes.
    if (coachReviewPlayerId) {
      const side =
        coachForceSide === 1 || coachForceSide === 2
          ? coachForceSide
          : coachTeam === 1 || coachTeam === 2
            ? coachTeam
            : 1;
      await enableCoachForTeam(side || 1, { players: [coachReviewPlayerId] });
      return;
    }
    // Already analyzed: skip team pick, still choose which players to watch.
    if (await demoAlreadyCoached()) {
      const side =
        coachForceSide === 1 || coachForceSide === 2
          ? coachForceSide
          : coachTeam === 1 || coachTeam === 2
            ? coachTeam
            : 1;
      showCoachPlayerStep(side, { lockedTeam: true });
      return;
    }
    showCoachPick();
  });

  coachPickT1?.addEventListener('click', () => showCoachPlayerStep(1));
  coachPickT2?.addEventListener('click', () => showCoachPlayerStep(2));
  coachPickBack?.addEventListener('click', () => {
    if (coachPickTeamLocked) {
      hideCoachPick();
      return;
    }
    showCoachTeamStep();
  });
  coachPickAll?.addEventListener('click', () => {
    coachPickPlayerList
      ?.querySelectorAll('input[type="checkbox"][data-player-id]')
      .forEach((el) => {
        el.checked = true;
      });
  });
  coachPickGo?.addEventListener('click', async () => {
    const team = pendingCoachTeam;
    if (team !== 1 && team !== 2) return;
    let players = selectedCoachPlayerIds();
    if (!players.length) {
      players = rosterForCoachTeam(team).map((p) => p.id);
    }
    await enableCoachForTeam(team, { players });
  });
  el.querySelector('#rv-coach-pick-close')?.addEventListener('click', () => hideCoachPick());

  /**
   * Coach flags become notes in the round's own list, so they persist and can
   * be marked exactly like anything a person wrote. Existing coach notes are
   * left alone: a flag that has already been reviewed keeps its verdict.
   * Only the selected roster team's mistakes are written.
   */
  async function mergeCoachNotesFor(index) {
    if (!coachAvailable) return;
    if (coachTeam !== 1 && coachTeam !== 2) return;
    if (index < 0 || index >= files.length) return;
    const file = files[index];
    if (!file) return;

    try {
      let meta =
        index === activeIndex && activeMeta?.players?.length ? activeMeta : await metaFor(file);
      if (!store.get(file)?.full) await store.loadFull(file);
      if (destroyed || !coachOn) return;
      if (!meta?.players?.length) return;
      if (!store.get(file)?.full) return;

      const mapCode = String(meta.map || '').toUpperCase();
      if (mapCode && coachSmokesMap !== mapCode) {
        await ensureCoachSmokes(mapCode);
        coachCache.delete(file);
      }

      const result = coachFor(index, meta);
      if (!result) return;

      const teamOf = new Map((meta.players || []).map((p) => [p.id, p.team]));
      const existing =
        index === activeIndex && roundNotes.length ? roundNotes : notesFromMeta(meta);
      const have = new Set(existing.filter((n) => n.kind === 'coach').map((n) => n.id));
      // Only the selected roster team's mistakes are written.
      const fresh = result.flags
        .filter((f) => teamOf.get(f.playerId) === coachTeam)
        .map(flagToNote)
        .filter((n) => !have.has(n.id));

      const next = fresh.length
        ? [...existing, ...fresh].sort((a, b) => a.tick - b.tick || a.updatedAt - b.updatedAt)
        : existing;

      meta.notes = next;
      delete meta.note;
      delete meta.noteUpdatedAt;
      setCoachNoted(file, next);

      if (index === activeIndex) {
        roundNotes = next;
        activeMeta = meta;
        ensureReviewFocus();
        const vis = visibleNoteIndices();
        if (!vis.length) noteIndex = -1;
        else if (!vis.includes(noteIndex)) noteIndex = vis[0];
        renderNoteDock();
        renderActiveMarks();
        if (fresh.length) {
          try {
            await persistNotes();
          } catch {
            /* notes still show for this session even if the save failed */
          }
        } else {
          syncCoachRoundChips();
        }
        return;
      }

      if (!fresh.length) {
        syncCoachRoundChips();
        return;
      }

      const payload = next
        .map((n) => ({
          id: n.id,
          tick: n.tick,
          text: String(n.text || '').trim(),
          kind: n.kind === 'coach' ? 'coach' : 'user',
          mark: n.mark || '',
          playerId: n.playerId || '',
          rule: n.rule || '',
          updatedAt: n.updatedAt || Date.now()
        }))
        .filter((n) => n.text);
      try {
        const res = await saveRoundNotes(file, payload);
        const saved = Array.isArray(res.notes)
          ? notesFromMeta({ notes: res.notes })
          : notesFromMeta({ notes: payload });
        meta.notes = saved;
        setCoachNoted(file, saved);
      } catch {
        /* keep local merge for strip marking */
      }
      syncCoachRoundChips();
    } catch {
      /* one bad round must not abort the full-match scan */
    }
  }

  /**
   * When coach turns on: load EVERY round's full ticks first, then analyse.
   * Never interleave those phases — analysing before the match is resident is
   * what left later rounds unmarked until you clicked them.
   */
  async function analyseAllCoachRounds() {
    if (!coachAvailable) return;
    const pass = ++coachPassId;
    const total = files.length;

    // Phase 1 — preload only.
    for (let i = 0; i < total; i++) {
      if (destroyed || !coachOn || pass !== coachPassId) return;
      if (loadingEl) {
        loadingEl.hidden = false;
        loadingEl.textContent = `Coach loading ${i + 1}/${total}…`;
      }
      try {
        await store.loadFull(files[i]);
      } catch {
        /* retry once below */
      }
      if (!store.get(files[i])?.full) {
        try {
          await store.loadFull(files[i]);
        } catch {
          /* analysed phase will skip if still missing */
        }
      }
    }
    if (destroyed || !coachOn || pass !== coachPassId) return;

    // Phase 2 — analyse only after every load attempt finished.
    for (let i = 0; i < total; i++) {
      if (destroyed || !coachOn || pass !== coachPassId) return;
      if (loadingEl) {
        loadingEl.hidden = false;
        loadingEl.textContent = `Coach analysing ${i + 1}/${total}…`;
      }
      await mergeCoachNotesFor(i);
    }
    if (pass !== coachPassId) return;
    syncCoachRoundChips();
    syncLoading();
  }

  /**
   * Turning coach off drops every coach note in this demo. User notes stay.
   */
  async function clearAllCoachNotes() {
    flushNoteText();
    coachCache.clear();
    coachTeam = null;
    coachFocusPlayers = null;
    cancelViewAnim();
    coachNotedFiles.clear();
    syncCoachRoundChips();

    const strip = (list) => list.filter((n) => n.kind !== 'coach');

    // Active round first so diamonds / dock update immediately.
    roundNotes = strip(roundNotes);
    if (activeMeta) activeMeta.notes = roundNotes;
    if (!roundNotes.length) {
      noteIndex = -1;
    } else if (noteIndex < 0 || noteIndex >= roundNotes.length) {
      noteIndex = 0;
    }
    renderNoteDock({ forceText: true });
    renderActiveMarks();

    for (const file of files) {
      let meta = null;
      if (file === files[activeIndex] && activeMeta) meta = activeMeta;
      else if (metaCache.has(file)) {
        try {
          meta = await metaCache.get(file);
        } catch {
          meta = null;
        }
      } else {
        try {
          meta = await metaFor(file);
        } catch {
          continue;
        }
      }
      if (!meta) continue;
      const before = notesFromMeta(meta);
      if (!before.some((n) => n.kind === 'coach')) {
        // Still persist the active round if we already stripped it locally.
        if (file === files[activeIndex]) {
          try {
            await saveRoundNotes(file, roundNotes);
          } catch {
            /* ignore */
          }
        }
        continue;
      }
      const next = strip(before);
      meta.notes = next;
      delete meta.note;
      delete meta.noteUpdatedAt;
      setCoachNoted(file, next);
      if (file === files[activeIndex]) {
        roundNotes = next;
        if (!roundNotes.length) noteIndex = -1;
        else if (noteIndex >= roundNotes.length) noteIndex = 0;
        renderNoteDock({ forceText: true });
        renderActiveMarks();
      }
      try {
        await saveRoundNotes(file, next);
        if (metaCache.has(file)) {
          const cached = await metaCache.get(file);
          if (cached) {
            cached.notes = next;
            delete cached.note;
            delete cached.noteUpdatedAt;
          }
        }
      } catch {
        /* local strip still stands for this session */
      }
    }
    coachNotedFiles.clear();
    syncCoachRoundChips();
  }

  // ---- frame --------------------------------------------------------------

  function onPosition(pos) {
    let at = pos;
    let loc = sequence.locate(at);
    // Scrub is clamped to one round; ignore any stray cross-round position.
    if (scrubbing && scrubRoundIndex >= 0 && loc.index !== scrubRoundIndex) {
      const item = sequence.at(scrubRoundIndex);
      if (item) {
        at = sequence.offsetOf(scrubRoundIndex) + roundLocalMax(item);
        playback.seek(at, { emit: false });
        loc = sequence.locate(at);
      }
    }
    const live = liveOffsetOf(loc.index);
    // Entering a round (or playing through freezetime) jumps to live, unless a
    // drag put the position in the buy on purpose.
    if (playback.playing && freezeSkip && at < live) {
      playback.seek(live, { emit: false });
      at = live;
      loc = sequence.locate(live);
    }
    // A player's kills or deaths picked: play only those parts. Outside one,
    // go straight to the next, in this round or a later one; past the last,
    // stop, and start over from the first on the next play.
    if (cuts && playback.playing && !scrubbing) {
      let to = nextCut(cuts.byIndex, loc.index, loc.tick);
      if (to?.inside) {
        cutsSkip = true;
        cutsEnded = false;
      } else if (cutsSkip || cutsEnded) {
        if (!to && cutsEnded) to = nextCut(cuts.byIndex, -1, -Infinity);
        if (to) {
          cutsEnded = false;
          at = cutSeconds(to.index, to.tick);
          playback.seek(at, { emit: false });
          loc = sequence.locate(at);
        } else {
          cutsEnded = true;
          playback.pause();
        }
      }
    }
    if (loc.index !== activeIndex) {
      // Playing: keep wall-clock position (freezetime skip above). Paused seek
      // across a boundary (e.g. nudge) lands at the next round's entry instead
      // of leaving the scrubber pinned at 100% and chaining advances.
      // A rewind crossing back into the previous round keeps its position too.
      selectRound(loc.index, { seek: !playback.playing && !playback.rewinding });
      return;
    }
    draw(loc);
    onTick?.({ index: loc.index, file: files[loc.index], tick: loc.tick });
  }

  function freezeKillPositions(meta, track) {
    const kills = meta?.events?.kills;
    if (!track || !kills?.length) return;
    const tmp = [];
    for (const k of kills) {
      if (Number.isFinite(k._wx) && Number.isFinite(k._wy)) continue;
      track.sampleAll(k.tick, tmp);
      const victim = (meta.players || []).find((p) => p.id === k.victim);
      const s = victim ? tmp[victim.slot] : null;
      if (s && Number.isFinite(s.x) && Number.isFinite(s.y)) {
        k._wx = s.x;
        k._wy = s.y;
      }
    }
  }

  function draw(loc = null) {
    if (!activeMeta) return;
    // While a GIF is captured only its frames draw. Anything else (an icon
    // landing, the store filling in) would move the 3D scene's clock between them.
    if (gifCapturing && !loc) return;
    const at = loc || sequence.locate(playback.position);
    if (at.index !== activeIndex) return;
    const timing = timingFor(activeMeta);
    const tick = at.tick;

    const track = store.track(files[activeIndex]);
    if (track) {
      freezeKillPositions(activeMeta, track);
      track.sampleAll(tick, states);
    } else clearPlayerStates();

    const pov = povFrameFor(tick);
    const zoneOverlay = zoneOverlayForTick(tick);
    const duelOverlayFrame = duelOverlayForTick(tick, pov);

    // The 3D view reads the same sampled tick the radar does, so the two can
    // never drift apart — they are one set of numbers drawn twice.
    if (mode3d && view3d) {
      const wins = countWins();
      const s1 = activeMeta.team1Side;
      view3d.setFrame({
        tick,
        tickRate: timing.tickRate,
        states,
        players: track ? activeMeta.players || [] : [],
        events: track ? activeMeta.events || {} : {},
        // The round's weapon dictionary: the agent bodies pick their clip set
        // (rifle / pistol / knife) from the held weapon's name.
        weapons: activeMeta.weapons || [],
        teamSides: { 1: activeMeta.team1Side, 2: activeMeta.team2Side },
        roundKey: files[activeIndex] || '',
        stats: track ? activeMeta.stats || {} : {},
        clock: clockAt(timing, tick).seconds,
        scoreT: s1 === 'CT' ? wins.team2 : wins.team1,
        scoreCt: s1 === 'CT' ? wins.team1 : wins.team2
      });
    }
    syncCutsPov(at.index, tick);

    // Captions ride on the renderer rather than the frame: they are a property
    // of the view (on or off, faded or not), not of the tick data.
    renderer.commsLines = comms.linesAt(tick);
    syncCommsSidebar(tick);

    renderer.render({
      tick,
      tickRate: timing.tickRate,
      states,
      players: track ? activeMeta.players || [] : [],
      allPlayers: track ? activeMeta.players || [] : [],
      events: track ? activeMeta.events || {} : { kills: [], shots: [], grenades: [], bomb: [] },
      weapons: activeMeta.weapons || [],
      teamSides: { 1: activeMeta.team1Side, 2: activeMeta.team2Side },
      drawings: drawing.visible(),
      marksKey: files[activeIndex] || '',
      hideDeaths: false,
      zoneOverlay,
      duelOverlay: duelOverlayFrame,
      pov,
      compact: mode3d && !radarOverview,
      // In 3D each droplet carries its player's spectate key, so the radar says
      // which number to press for whom.
      slotKeys: mode3d ? slotToSpec : null
    });

    const clock = clockAt(timing, tick);
    clockEl.textContent = clock.label;
    clockEl.dataset.phase = clock.phase;
    // A GIF frame needs the picture only: the scrubber, feeds and the address
    // bar (hundreds of replaceState calls a clip) are put back when it ends.
    if (gifCapturing) return;

    const item = sequence.at(activeIndex);
    const local = at.local;
    const pct = item?.seconds ? (local / item.seconds) * 100 : 0;
    fillEl.style.width = `${pct}%`;
    handleEl.style.left = `${pct}%`;
    gifCreator?.playhead(local);

    syncScoreboard(tick);
    syncKillFeed(tick);
    syncDuelFeed(duelOverlayFrame);
    if (chartOn) syncWinChart(tick);
    syncLoading();
    syncMomentUrl({ immediate: !playback.playing });
  }

  function syncLoading() {
    const entry = store.get(files[activeIndex]);
    if (entry?.isFull) {
      loadingEl.hidden = true;
      return;
    }
    loadingEl.hidden = false;
    loadingEl.textContent = 'Loading round…';
  }

  // ---- transport ----------------------------------------------------------

  /** Play or pause: the button and the Space bar are one action. */
  function togglePlayback() {
    if (!playback.playing && !playback.rewinding) {
      const live = liveOffsetOf(activeIndex);
      // Stopped at the very end of the selection, where play would have nothing
      // to do and stop again on its first frame: watch that round again instead.
      if (playback.position >= playback.duration) {
        playback.seek(live, { emit: false });
      } else if (freezeSkip && playback.position < live) {
        playback.seek(live, { emit: false });
      }
    }
    playback.toggle();
    syncPlayButton();
  }

  playBtn.addEventListener('click', togglePlayback);

  function syncPlayButton() {
    playBtn.classList.toggle('playing', playback.playing);
    playBtn.setAttribute('aria-label', playback.playing ? 'Pause' : 'Play');
    playBtn.querySelector('.rv-tp-ic').innerHTML = dsIcon(playback.playing ? 'pause' : 'play', { size: 20 });
  }

  function cycleSpeed() {
    speedIndex = (speedIndex + 1) % SPEEDS.length;
    playback.setSpeed(SPEEDS[speedIndex]);
    speedBtn.querySelector('.rv-tp-ic').textContent = `${SPEEDS[speedIndex]}X`;
  }

  speedBtn.addEventListener('click', () => {
    cycleSpeed();
  });

  // ---- held speed -----------------------------------------------------------
  //
  // The fast-forward and slow-motion buttons (and ] / [) play at their speed
  // only while held, and let go it is 1x again. A demo that was paused plays
  // for as long as the hold lasts and stops again after it.

  /** The hold in progress: its button, the key or pointer holding it, and whether play was paused. */
  let speedHold = null;

  function startSpeedHold(btn, by) {
    if (speedHold) endSpeedHold();
    const speed = Number(btn.dataset.holdSpeed);
    if (!Number.isFinite(speed)) return;
    speedHold = { btn, by, paused: !playback.playing };
    playback.setSpeed(speed);
    speedBtn.querySelector('.rv-tp-ic').textContent = `${speed}X`;
    btn.classList.add('active');
    if (!playback.playing) togglePlayback();
  }

  function endSpeedHold(by = null) {
    if (!speedHold || (by !== null && speedHold.by !== by)) return;
    const { btn, paused } = speedHold;
    speedHold = null;
    btn.classList.remove('active');
    speedIndex = SPEEDS.indexOf(1);
    playback.setSpeed(1);
    speedBtn.querySelector('.rv-tp-ic').textContent = '1X';
    if (paused && playback.playing) togglePlayback();
  }

  const holdSpeedBtns = [...el.querySelectorAll('[data-hold-speed]')];
  for (const btn of holdSpeedBtns) {
    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      btn.setPointerCapture?.(e.pointerId);
      startSpeedHold(btn, `p${e.pointerId}`);
    });
    const release = (e) => endSpeedHold(`p${e.pointerId}`);
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('lostpointercapture', release);
  }

  /** ] is 8x and [ is 0.25x while held (as bound), beside O and P. */
  const HOLD_KEYS = { slow: '#rv-slow', fast: '#rv-fast' };
  function onHoldSpeedDown(e) {
    const id = vkeys.which(e, ['slow', 'fast']);
    if (!id) return;
    if (e.target.matches?.('input, textarea, select')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    if (e.repeat) return;
    startSpeedHold(el.querySelector(HOLD_KEYS[id]), id);
  }
  function onHoldSpeedUp(e) {
    for (const id of Object.keys(HOLD_KEYS)) if (vkeys.released(e, id)) endSpeedHold(id);
  }
  function onHoldSpeedCancel() {
    endSpeedHold();
  }
  window.addEventListener('keydown', onHoldSpeedDown, true);
  window.addEventListener('keyup', onHoldSpeedUp, true);
  window.addEventListener('blur', onHoldSpeedCancel);

  /**
   * Skip inside the round on screen. `nudge` alone would roll into the next
   * round at the edges, which is not what a 10-second step is asking for —
   * it is a step within the moment being watched.
   */
  function skipBy(seconds) {
    const item = sequence.at(activeIndex);
    if (!item) return;
    const base = sequence.offsetOf(activeIndex);
    const local = Math.max(
      0,
      Math.min(roundLocalMax(item), playback.position - base + seconds)
    );
    // Landing in the buy on purpose disarms the freezetime skip, same as a drag.
    const timing = item.timing;
    const freezeSecs = Math.max(0, (timing.freezeEndTick - timing.startTick) / timing.tickRate);
    if (local < freezeSecs) freezeSkip = false;
    playback.seek(base + local);
    gifCreator?.followPlayhead(local);
  }

  fwdBtn?.addEventListener('click', () => skipBy(SKIP_SECONDS));
  backBtn?.addEventListener('click', () => skipBy(-SKIP_SECONDS));

  /** Slot currently under the pointer in a side panel, or -1. */
  let hoverSlot = -1;

  team1El.addEventListener('pointerover', (e) => {
    const row = e.target.closest('.rv-player[data-slot]');
    if (row) hoverSlot = Number(row.dataset.slot);
  });
  team1El.addEventListener('pointerout', (e) => {
    if (!e.relatedTarget || !team1El.contains(e.relatedTarget)) hoverSlot = -1;
  });
  team2El.addEventListener('pointerover', (e) => {
    const row = e.target.closest('.rv-player[data-slot]');
    if (row) hoverSlot = Number(row.dataset.slot);
  });
  team2El.addEventListener('pointerout', (e) => {
    if (!e.relatedTarget || !team2El.contains(e.relatedTarget)) hoverSlot = -1;
  });

  function onSpecClick(e) {
    const gear = e.target.closest('.rv-player-gear');
    if (gear) {
      e.preventDefault();
      e.stopPropagation();
      openStratPreview(gear.closest('.rv-player')?.dataset.id || '');
      return;
    }
    if (!mode3d) return;
    const row = e.target.closest('.rv-player[data-spec]');
    if (!row) return;
    e.preventDefault();
    e.stopPropagation();
    spectateBySpec(row.dataset.spec);
  }
  team1El.addEventListener('click', onSpecClick);
  team2El.addEventListener('click', onSpecClick);

  function fmtCoord(n) {
    return (Math.round(n * 1e6) / 1e6).toFixed(6);
  }

  /** getpos-style string: setpos x y z; setang pitch yaw 0 */
  function setposForSlot(slot) {
    const s = states[slot];
    if (!s || !Number.isFinite(s.x)) return '';
    return `setpos ${fmtCoord(s.x)} ${fmtCoord(s.y)} ${fmtCoord(s.z)}; setang ${fmtCoord(s.pitch)} ${fmtCoord(s.yaw)} 0`;
  }

  async function copySetpos(slot) {
    const cmd = setposForSlot(slot);
    if (!cmd) return;
    try {
      await navigator.clipboard.writeText(cmd);
      flashPlayerCopied(slot);
    } catch {
      // Fallback for non-secure contexts.
      window.prompt('Copy setpos:', cmd);
    }
  }

  function flashPlayerCopied(slot) {
    const row = el.querySelector(`.rv-player[data-slot="${slot}"]`);
    if (!row) return;
    row.classList.add('copied');
    window.setTimeout(() => row.classList.remove('copied'), 700);
  }

  function onKey(e) {
    // Ahead of the check for a field: the browser's own help opens from any of them otherwise.
    if (vkeys.is(e, 'keys')) {
      e.preventDefault();
      if (e.repeat) return;
      keysSessionActive = !keysSessionActive;
      syncKeysVisibility();
      return;
    }
    if (e.target.matches?.('input, textarea, select')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (vkeys.is(e, 'play')) {
      if (mode3d && view3d?.isFree && document.pointerLockElement) return;
      e.preventDefault();
      // A press held a moment too long repeats, and flipped play and pause at the
      // keyboard's repeat rate: it landed on whichever one the release caught.
      if (e.repeat) return;
      togglePlayback();
      return;
    }
    if (vkeys.is(e, 'follow')) {
      if (!mode3d || !view3d) return;
      e.preventDefault();
      view3d.toggleFollow();
      sync3dButtons();
      return;
    }
    if (vkeys.is(e, 'free')) {
      if (!mode3d || !view3d) return;
      e.preventDefault();
      view3d.toggleFree();
      sync3dButtons();
      return;
    }
    if (vkeys.is(e, 'camera')) {
      if (!mode3d || !view3d || e.repeat) return;
      e.preventDefault();
      cycleCamera();
      return;
    }
    if (vkeys.is(e, 'shot')) {
      if (e.repeat || !gifCreator?.takeShot()) return;
      e.preventDefault();
      return;
    }
    {
      const spec = vkeys.which(e, SPECTATE_IDS);
      if (spec && spectateBySpec(spec.slice('spectate'.length))) {
        e.preventDefault();
        return;
      }
    }
    if (vkeys.is(e, 'view')) {
      e.preventDefault();
      if (mode3d) {
        immerse3d = !immerse3d;
        sync3dButtons();
        return;
      }
      povBtn?.click();
      return;
    }
    if (vkeys.is(e, 'stepBack')) {
      playback.nudge(e.shiftKey ? -10 : -2);
      return;
    }
    if (vkeys.is(e, 'stepFwd')) {
      playback.nudge(e.shiftKey ? 10 : 2);
      return;
    }
    if (vkeys.is(e, 'pencil')) {
      e.preventDefault();
      setDrawMode(!drawing.enabled);
      return;
    }
    if (vkeys.is(e, 'keypresses')) {
      if (!mode3d || !mechBtn) return;
      e.preventDefault();
      mechBtn.click();
      return;
    }
    if (vkeys.is(e, 'erase')) {
      e.preventDefault();
      if (mode3d) {
        ink3d.clear();
        return;
      }
      drawing.clear();
      draw();
      return;
    }
    // With a player's kills or deaths picked, the rounds without any are skipped.
    if (vkeys.is(e, 'prevRound')) {
      e.preventDefault();
      const prev = cuts ? stepCutRound(cuts.byIndex, activeIndex, -1) : activeIndex - 1;
      if (prev >= 0) selectRound(prev, { seek: true });
      return;
    }
    if (vkeys.is(e, 'nextRound')) {
      e.preventDefault();
      const next = cuts ? stepCutRound(cuts.byIndex, activeIndex, 1) : activeIndex + 1;
      if (next >= 0 && next < files.length) selectRound(next, { seek: true });
      return;
    }
    // The same jump as the buttons they are printed under.
    if (vkeys.is(e, 'back10')) {
      e.preventDefault();
      playback.nudge(-SKIP_SECONDS);
      return;
    }
    if (vkeys.is(e, 'fwd10')) {
      e.preventDefault();
      playback.nudge(SKIP_SECONDS);
      return;
    }
    if (vkeys.is(e, 'speed')) {
      e.preventDefault();
      cycleSpeed();
      return;
    }
    if (vkeys.is(e, 'setpos')) {
      if (hoverSlot < 0) return;
      e.preventDefault();
      copySetpos(hoverSlot);
    }
  }
  window.addEventListener('keydown', onKey);

  /** The transport buttons and the key each one prints under it. */
  const KEY_BUTTONS = [
    ['#rv-slow', 'slow'],
    ['#rv-back', 'back10'],
    ['#rv-play', 'play'],
    ['#rv-fwd', 'fwd10'],
    ['#rv-fast', 'fast'],
    ['#rv-speed', 'speed'],
    ['#rv-draw', 'pencil'],
    ['#rv-cam', 'camera'],
    ['#rv-mechanics', 'keypresses'],
    ['#rv-aim', 'aim'],
    ['#rv-flat', 'flat'],
    ['#rv-xray', 'xray'],
    ['#rv-immerse', 'view'],
    ['#rv-volume-btn', 'sound']
  ];
  /** The keys printed on the transport, the button titles and the F1 list, as bound. */
  function syncKeyHints() {
    for (const [sel, id] of KEY_BUTTONS) {
      const b = el.querySelector(sel);
      if (!b) continue;
      const name = vkeys.label(id);
      const kbd = b.querySelector('.rv-kbd');
      if (kbd && kbd.textContent !== name) kbd.textContent = name;
      if (b.title) b.title = `${b.title.replace(/\s*\([^()]*\)$/, '')} (${name})`;
    }
    keysEl.innerHTML = keysLegendHtml();
    syncCamBtn();
    syncSoundAim();
    settings3d?.sync();
  }
  let keysStamp = JSON.stringify(sharedSettings().data.replayKeys || {});
  sharedSettings().onChange((d) => {
    if (destroyed) return;
    const next = JSON.stringify(d?.replayKeys || {});
    if (next === keysStamp) return;
    keysStamp = next;
    syncKeyHints();
  });
  // The layout's own names for the keys (AZERTY's A where QWERTY has Q), once the browser says.
  primeLayout(() => {
    if (!destroyed) syncKeyHints();
  });
  syncKeyHints();

  // The round strip and scrubber own their own row under the map now, so the
  // chrome no longer eats into the radar. What still floats OVER it is the
  // transport cluster in the bottom-left corner and the score/clock bar across
  // the top, and the radar is inset by both so a player standing at either
  // edge is never under them.
  //
  // Both, not just the bottom: the map is centred in what the insets leave, so
  // reserving the transport's band alone centred it in the upper part of the
  // stage — the whole map rode too high and its top edge ran under the score
  // bar. The top band restores the symmetry, which is what puts the map back
  // in the middle of the space that is actually clear.
  //
  // The height is still published as --rv-chrome-h: the stacked layout puts
  // the rosters under the map and sizes the docked panels off it.
  function syncChromeInset() {
    const chromeH = chromeEl.offsetHeight;
    el.style.setProperty('--rv-chrome-h', `${chromeH}px`);
    const transportH = el.querySelector('.rv-transport')?.offsetHeight || 0;
    const overlap = transportH ? transportH + 20 : 0;
    // The score bar is absolutely placed inside .rv-map, so its distance from
    // the top of the stage is part of the band it occupies — measured rather
    // than assumed, because team names wrap it to a second line on narrow
    // windows and it is hidden entirely in immersive 3D.
    const clockH = clockRowEl && !clockRowEl.hidden ? clockRowEl.offsetHeight : 0;
    const topBand = clockH ? clockRowEl.offsetTop + clockH + 8 : 0;
    // Keep the hotkey legend clear of the floating transport and the 3D
    // free-look button, both of which sit on that bottom band of the map.
    el.style.setProperty('--rv-keys-inset', `${overlap + 12}px`);
    if (mode3d) return false;
    let changed = false;
    if (renderer.viewInset.bottom !== overlap) {
      renderer.viewInset.bottom = overlap;
      changed = true;
    }
    if (renderer.viewInset.top !== topBand) {
      renderer.viewInset.top = topBand;
      changed = true;
    }
    return changed;
  }

  const onStackedChange = () => {
    syncRostersLayout();
  };
  if (typeof stackedQuery.addEventListener === 'function') {
    stackedQuery.addEventListener('change', onStackedChange);
  } else {
    stackedQuery.addListener?.(onStackedChange);
  }

  const chromeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          if (syncChromeInset() && !destroyed) draw();
        })
      : null;
  chromeObserver?.observe(chromeEl);
  // The score bar too: it is the map's top inset, and it grows a line taller
  // when long team names wrap. Measured at boot it is still empty, so without
  // this the map keeps a stale band until the next window resize.
  if (clockRowEl) chromeObserver?.observe(clockRowEl);

  const onResize = () => {
    syncChromeInset();
    view3d?.resize();
    paintInk3d();
    gifCreator?.relayout();
    draw();
  };
  window.addEventListener('resize', onResize);

  // The map pane resizes on its own too — sidebars collapsing, charts opening
  // — and the 3D canvas has to follow it, not just the window.
  const mapObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          view3d?.resize();
          paintInk3d();
        })
      : null;
  mapObserver?.observe(mapEl);

  const offStore = store.onChange((event) => {
    if (event.type === 'full' && event.file === files[activeIndex]) draw();
  });

  async function restorePersistedCoach() {
    if (!coachAvailable || destroyed) return;
    let side = coachForceSide === 1 || coachForceSide === 2 ? coachForceSide : 0;
    let should = Boolean(coachAutoEnable);
    if (!should || !side) {
      try {
        const teams = await fetchTeams().catch(() => []);
        const list = Array.isArray(teams) ? teams : teams?.teams || [];
        const meta = activeMeta || rounds[0] || {};
        const n1 = teamNameKey(meta.team1?.name || '');
        const n2 = teamNameKey(meta.team2?.name || '');
        for (const t of list) {
          const key = teamNameKey(t.name);
          if (!key) continue;
          const entry = t.autocoach?.demos?.[statsDemoId];
          if (entry && (key === n1 || key === n2)) {
            should = true;
            side = entry.side === 2 ? 2 : 1;
            break;
          }
          if (coachTeamId && t.id === coachTeamId && (key === n1 || key === n2)) {
            should = true;
            side = key === n1 ? 1 : 2;
          }
        }
      } catch {
        /* ignore */
      }
    }
    if (!should && (await demoAlreadyCoached())) {
      should = true;
      side = side || 1;
    }
    if (!should || destroyed) return;
    const players = coachReviewPlayerId ? [coachReviewPlayerId] : null;
    await enableCoachForTeam(side || 1, { players });
  }

  (async () => {
    // buildSequence → selectRound(0) full-loads round 1 and starts the
    // background prefetch of the rest behind it.
    syncRostersLayout();
    syncChromeInset();
    syncKeysVisibility();
    // Notes are the dock's resting state, so the panel opens with them showing
    // whether or not this round has any written yet.
    setNoteOpen(true, { focus: false });
    loadPlaylists();
    await buildSequence();
    await restorePersistedCoach();
  })();

  return {
    el,
    /** Escape ends a GIF area pick or a capture before it closes the viewer. */
    handleEscape() {
      // With the mouse captured in free roam, Escape is how it comes back.
      if (document.pointerLockElement) return true;
      return Boolean(gifCreator?.handleEscape());
    },
    /** Jump to a tick of one round of the list, paused there. */
    async seekTo(index, tick) {
      if (destroyed || index < 0 || index >= files.length) return;
      if (index !== activeIndex) await selectRound(index, { seek: true });
      const item = sequence.at(index);
      if (destroyed || !item || !Number.isFinite(tick)) return;
      const local = Math.max(0, (tick - item.timing.startTick) / (item.timing.tickRate || 64));
      // A jump into the buy is deliberate, same as dragging there.
      freezeSkip = false;
      playback.seek(sequence.offsetOf(index) + Math.min(local, roundLocalMax(item)));
    },
    destroy() {
      destroyed = true;
      if (momentSyncTimer) {
        clearTimeout(momentSyncTimer);
        momentSyncTimer = 0;
      }
      if (clockCopyTimer) {
        clearTimeout(clockCopyTimer);
        clockCopyTimer = 0;
      }
      if (noteSaveTimer) {
        clearTimeout(noteSaveTimer);
        noteSaveTimer = 0;
      }
      cancelViewAnim();
      similar?.destroy();
      gifCreator?.destroy();
      playback.destroy();
      // The store outlives this view (the mode switch reuses it), so retire the
      // prefetch rather than clearing what it loaded.
      store.stopWarm();
      detachBoardTips();
      offStore();
      chromeObserver?.disconnect();
      mapObserver?.disconnect();
      chartObserver?.disconnect();
      // The document holds a media query with a listener for as long as the page
      // lives, and through this one it held the whole closed viewer: every round's
      // meta, the radar, the DOM.
      if (typeof stackedQuery.removeEventListener === 'function') {
        stackedQuery.removeEventListener('change', onStackedChange);
      } else {
        stackedQuery.removeListener?.(onStackedChange);
      }
      clearTimeout(poll3d);
      // Releases the WebGPU device and the map pack; nothing else will.
      view3d?.dispose();
      view3d = null;
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keydown', onTabDown, true);
      window.removeEventListener('keyup', onTabUp, true);
      window.removeEventListener('blur', onTabCancel);
      endQuickNote();
      window.removeEventListener('keydown', onQuickNoteEscape, true);
      window.removeEventListener('keydown', onQDown, true);
      window.removeEventListener('keyup', onQUp, true);
      window.removeEventListener('blur', onQCancel);
      window.removeEventListener('keydown', onXDown, true);
      window.removeEventListener('keydown', onFlatKey, true);
    window.removeEventListener('keydown', onSoundKey, true);
    window.removeEventListener('keydown', onAimKey, true);
    document.removeEventListener('pointerdown', onSettings3dOutside, true);
    settings3d?.dispose();
    ink3dCanvas?.remove();
      window.removeEventListener('keydown', onRDown, true);
      window.removeEventListener('keyup', onRUp, true);
      window.removeEventListener('blur', onRCancel);
      window.removeEventListener('keydown', onHoldSpeedDown, true);
      window.removeEventListener('keyup', onHoldSpeedUp, true);
      window.removeEventListener('blur', onHoldSpeedCancel);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onGraphShiftKey);
      window.removeEventListener('keyup', onGraphShiftKey);
      graphCanvas?.removeEventListener('pointermove', onGraphPointerMove);
      graphCanvas?.removeEventListener('pointerleave', onGraphPointerLeave);
      mapCanvas?.removeEventListener('pointermove', onMapGraphPointerMove);
      mapCanvas?.removeEventListener('pointerleave', onMapGraphPointerLeave);
    }
  };
}
