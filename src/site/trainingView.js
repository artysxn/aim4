// ---------------------------------------------------------------------------
// site/trainingView.js
// The Play page: the trainer's gamemodes, hosted on the aim4.io site shell.
// A row of category tabs with the search beside it, then one row per mode:
// its settings (tune), the launch choices (Training / Competitive / Adaptive)
// and a leaderboard shortcut. Launching a mode navigates to its deep link
// (/gridshot, /gridshot/competitive, /gridshot/adaptive) where the trainer
// boots straight into the run; leaving the run comes back here.
//
// The tune button opens the mode's settings under its row
// (modeSettingsView.js). They are the trainer's own and only Training runs
// read them, so the button turns red once any of them is off its default.
// ---------------------------------------------------------------------------

import {
  SCENARIO_META,
  TRAINING_CATEGORIES,
  trainingCategoryModes
} from '../lib/gamemodeCatalog.js';
import {
  SCENARIO_ICONS,
  PRECISION_ICON,
  SNIPING_ICON,
  ALL_MODES_ICON
} from '../aim4/icons.js';
import { icon as dsIcon } from '../ui/icons.js';
import { DEFAULT_ELO, eloFor } from '../lib/adaptiveElo.js';
import { sharedSettings } from '../core/SettingsManager.js';
import { hasModeSettings, isModeCustomized } from '../lib/modeSettings.js';
import { bindModeSettings, modeSettingsHtml } from './modeSettingsView.js';

const CATEGORY_ICONS = {
  precision: PRECISION_ICON,
  tracking: () => SCENARIO_ICONS.tracking,
  speed: () => SCENARIO_ICONS.gridshot,
  flicking: () => SCENARIO_ICONS.spidershot,
  sniping: SNIPING_ICON,
  general: () => SCENARIO_ICONS.range,
  challenges: () => SCENARIO_ICONS.waves,
  all: ALL_MODES_ICON
};

function categoryIcon(id) {
  const v = CATEGORY_ICONS[id];
  return typeof v === 'function' ? v() : v;
}

/** Every mode a search can find, challenges included. */
function searchableModes() {
  const seen = new Set();
  const out = [];
  for (const m of [...trainingCategoryModes('all'), ...trainingCategoryModes('challenges')]) {
    if (!seen.has(m)) {
      seen.add(m);
      out.push(m);
    }
  }
  return out.sort((a, b) => (SCENARIO_META[a]?.title || a).localeCompare(SCENARIO_META[b]?.title || b));
}

export function initTrainingView({ escapeHtml, openLeaderboards }) {
  const catsEl = document.getElementById('training-cats');
  const listEl = document.getElementById('training-list');
  const searchInput = document.getElementById('training-search');
  const settings = sharedSettings();

  let category = 'all';
  let query = '';
  /** The mode whose settings are open under its row, or ''. */
  let openMode = '';

  function matchesSearch(key) {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const meta = SCENARIO_META[key] || { title: key, tags: [] };
    if (meta.title.toLowerCase().includes(q)) return true;
    return (meta.tags || []).some((tag) => tag.toLowerCase().includes(q));
  }

  /** The per-mode level, shown only once it has moved off the default. */
  function adaptiveEloHtml(key) {
    const elo = eloFor(key);
    return elo === DEFAULT_ELO ? '' : `<span class="training-cell-elo">${elo}</span>`;
  }

  function tuneHtml(key, title) {
    if (!hasModeSettings(key)) return '<span class="training-cell-icon training-tune-gap" aria-hidden="true"></span>';
    const open = openMode === key;
    const set = isModeCustomized(key, settings.data);
    return `<button type="button" class="training-cell training-cell-icon training-tune${set ? ' is-set' : ''}${open ? ' is-open' : ''}" data-tune-mode="${key}"
      aria-expanded="${open}" title="${escapeHtml(title)} settings" aria-label="${escapeHtml(title)} settings">${dsIcon('tune', { size: 18 })}</button>`;
  }

  function rowHtml(key) {
    const meta = SCENARIO_META[key] || { title: key, tags: [] };
    const icon = SCENARIO_ICONS[key];
    const playCells = meta.dualPlay
      ? `<a class="training-cell" href="/${key}">Training</a>
         <a class="training-cell comp" href="/${key}/competitive">Competitive</a>
         <a class="training-cell adaptive" href="/${key}/adaptive" title="Competitive rules at your level">Adaptive${adaptiveEloHtml(key)}</a>`
      : `<a class="training-cell comp" href="/${key}">Play</a>`;
    const open = openMode === key;
    return `
    <div class="training-item${open ? ' is-open' : ''}" data-mode="${key}">
      <div class="training-row">
        <div class="training-row-main">
          <span class="training-row-icon">${icon ? `<img src="${icon}" alt="" width="22" height="22" />` : ''}</span>
          <span class="training-row-title">${escapeHtml(meta.title)}</span>
        </div>
        <div class="training-row-actions">
          ${tuneHtml(key, meta.title)}
          ${playCells}
          <button type="button" class="training-cell training-cell-icon" data-lb-mode="${key}" title="${escapeHtml(meta.title)} leaderboard" aria-label="${escapeHtml(meta.title)} leaderboard">
            ${dsIcon('leaderboards', { size: 18 })}
          </button>
        </div>
      </div>
      ${open ? modeSettingsHtml(key, settings.data, escapeHtml) : ''}
    </div>`;
  }

  function renderCats() {
    catsEl.innerHTML = TRAINING_CATEGORIES.map((cat) => {
      const active = cat.id === category && !query.trim() ? ' active' : '';
      return `
      <button type="button" class="cat-tile${active}" data-cat="${cat.id}" aria-pressed="${Boolean(active)}">
        <img src="${categoryIcon(cat.id)}" alt="" width="18" height="18" />
        <span class="cat-tile-title">${cat.title}</span>
      </button>`;
    }).join('');
  }

  function renderList() {
    // A search looks through every mode, whichever tab is open.
    const modes = query.trim() ? searchableModes().filter(matchesSearch) : trainingCategoryModes(category);
    listEl.innerHTML = modes.length
      ? modes.map(rowHtml).join('')
      : '<p class="view-empty">No gamemodes match your search.</p>';
  }

  /** After a settings write: the tune button's colour and Reset follow the values. */
  function settingsChanged(mode, { redraw }) {
    const item = listEl.querySelector(`.training-item[data-mode="${mode}"]`);
    if (!item) return;
    if (redraw) {
      const panel = item.querySelector('[data-set-panel]');
      if (panel) panel.outerHTML = modeSettingsHtml(mode, settings.data, escapeHtml);
    }
    const set = isModeCustomized(mode, settings.data);
    item.querySelector('[data-tune-mode]')?.classList.toggle('is-set', set);
    const reset = item.querySelector('[data-set-reset]');
    if (reset) reset.disabled = !set;
  }

  catsEl.addEventListener('click', (e) => {
    const tile = e.target.closest('[data-cat]');
    if (!tile) return;
    category = tile.dataset.cat;
    query = '';
    if (searchInput) searchInput.value = '';
    renderCats();
    renderList();
  });

  listEl.addEventListener('click', (e) => {
    const lb = e.target.closest('[data-lb-mode]');
    if (lb) {
      openLeaderboards(lb.dataset.lbMode);
      return;
    }
    const tune = e.target.closest('[data-tune-mode]');
    if (tune) {
      openMode = openMode === tune.dataset.tuneMode ? '' : tune.dataset.tuneMode;
      renderList();
    }
  });

  bindModeSettings(listEl, { settings, onChange: settingsChanged });

  searchInput?.addEventListener('input', () => {
    query = searchInput.value;
    renderCats();
    renderList();
  });

  renderCats();
  renderList();

  return {
    onShow() {
      renderCats();
      renderList();
    }
  };
}
