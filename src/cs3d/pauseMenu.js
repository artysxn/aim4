// ---------------------------------------------------------------------------
// src/cs3d/pauseMenu.js
// Esc on a practice map: pause overlay with Resume, Settings, and a way back
// to Map Practice. Settings write the same store the trainer uses.
// ---------------------------------------------------------------------------

import { RESOLUTIONS, clampResolutionDim, DEFAULTS, VOLUME_MIN, VOLUME_MAX } from '../core/SettingsManager.js';
import { SENSITIVITY_DEFAULT } from '../utils/MathUtils.js';
import { icon } from '../ui/icons.js';

export const PAUSE_MENUS_HREF = '/map-practice';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function resolutionSelectHtml() {
  const presets = Object.entries(RESOLUTIONS)
    .map(([key, spec]) => `<option value="${esc(key)}">${esc(spec.label)}</option>`)
    .join('');
  return `${presets}<option value="custom">Custom</option>`;
}

function row(id, label, min, max, step) {
  return `<label class="c3-pause-row"><span>${esc(label)}</span>` +
    `<input type="range" data-set="${id}" min="${min}" max="${max}" step="${step}">` +
    `<b data-out="${id}"></b></label>`;
}

/**
 * @param {object} o
 * @param {HTMLElement} o.root
 * @param {import('../core/SettingsManager.js').SettingsManager} o.settings
 * @param {import('../components/Crosshair.js').Crosshair} [o.crosshair]
 * @param {(open: boolean) => void} [o.onToggle]
 * @param {() => void} [o.onResume]
 * @param {() => void} [o.onLookSync]
 * @param {() => object|null} [o.getDuel]  the DuelMode, for its state and status
 * @param {(act: 'start'|'next'|'stop', size: number) => void} [o.onDuels]
 */
export function createPauseMenu({
  root,
  settings,
  crosshair,
  onToggle,
  onResume,
  onLookSync,
  onFlatView,
  onThirdPerson,
  getFlatView,
  getThirdPerson,
  onImportMount,
  getDuel,
  onDuels
}) {
  const el = document.createElement('div');
  el.className = 'c3-pause';
  el.hidden = true;
  el.innerHTML = `
    <div class="c3-pause-stack">
    <div class="c3-pause-panel" data-view="root">
      <div class="c3-pause-title">Paused</div>
      <div class="c3-pause-actions">
        <button type="button" class="c3-pause-btn is-primary" data-act="resume">${icon('play', { size: 18 })}<span>Resume</span></button>
        <button type="button" class="c3-pause-btn" data-act="duels">${icon('crosshair', { size: 18 })}<span>Duels</span></button>
        <button type="button" class="c3-pause-btn" data-act="settings">${icon('settings', { size: 18 })}<span>Settings</span></button>
        <button type="button" class="c3-pause-btn" data-act="import">${icon('uploads', { size: 18 })}<span>Import round</span></button>
        <a class="c3-pause-btn" data-act="menus" href="${PAUSE_MENUS_HREF}">${icon('map-practice', { size: 18 })}<span>Return to menus</span></a>
      </div>
    </div>
    <div class="c3-pause-panel c3-pause-import" data-view="import" hidden>
      <div class="c3-pause-title">Import round</div>
      <div class="c3-import" data-import data-embed="1"></div>
      <button type="button" class="c3-pause-btn" data-act="back">${icon('arrow-back', { size: 18 })}<span>Back</span></button>
    </div>
    <div class="c3-pause-panel c3-pause-duels" data-view="duels" hidden>
      <div class="c3-pause-title">Duels</div>
      <div class="c3-pause-seg" role="tablist" data-duel-size>
        <button type="button" class="is-on" data-size="1">1 bot</button>
        <button type="button" data-size="2">2 bots</button>
        <button type="button" data-size="3">3 bots</button>
      </div>
      <div class="c3-pause-duel-status" data-duel-status hidden></div>
      <div class="c3-pause-actions">
        <button type="button" class="c3-pause-btn is-primary" data-act="duel-start">${icon('play', { size: 18 })}<span>Start</span></button>
        <button type="button" class="c3-pause-btn" data-act="duel-next" hidden>${icon('arrow-forward', { size: 18 })}<span>Next duel</span></button>
        <button type="button" class="c3-pause-btn" data-act="duel-stop" hidden>${icon('close', { size: 18 })}<span>Stop</span></button>
      </div>
      <button type="button" class="c3-pause-btn" data-act="back">${icon('arrow-back', { size: 18 })}<span>Back</span></button>
    </div>
    <div class="c3-pause-panel c3-pause-settings" data-view="settings" hidden>
      <div class="c3-pause-seg" role="tablist">
        <button type="button" class="is-on" data-tab="game">Game</button>
        <button type="button" data-tab="crosshair">Crosshair</button>
        <button type="button" data-tab="audio">Audio</button>
      </div>
      <div class="c3-pause-pane" data-pane="game">
        <label class="c3-pause-row"><span>Sensitivity</span>
          <input type="number" data-set="sensitivity" step="0.001" min="0.001">
        </label>
        ${row('hFov', 'Horizontal FOV', 60, 130, 1)}
        <label class="c3-pause-row"><span>Resolution</span>
          <select data-set="resolution">${resolutionSelectHtml()}</select>
        </label>
        <div class="c3-pause-custom" data-custom-res hidden>
          <label class="c3-pause-row"><span>Width</span>
            <input type="number" data-set="resolutionWidth" min="320" max="7680" step="1">
          </label>
          <label class="c3-pause-row"><span>Height</span>
            <input type="number" data-set="resolutionHeight" min="320" max="7680" step="1">
          </label>
        </div>
        <label class="c3-pause-check"><input type="checkbox" data-set="rawInput"> Raw input</label>
      </div>
      <div class="c3-pause-pane" data-pane="audio" hidden>
        ${row('vol.master', 'Master', VOLUME_MIN, VOLUME_MAX, 1)}
        ${row('vol.game', 'Game', VOLUME_MIN, VOLUME_MAX, 1)}
      </div>
      <div class="c3-pause-pane" data-pane="crosshair" hidden>
        <div class="c3-pause-xh">
          <canvas id="xh-preview-canvas" width="216" height="216"></canvas>
        </div>
        <label class="c3-pause-row"><span>Color</span>
          <input type="color" data-set="xh.color">
        </label>
        ${row('xh.innerGap', 'Gap', 0, 30, 1)}
        ${row('xh.length', 'Length', 0, 30, 1)}
        ${row('xh.thickness', 'Thickness', 1, 8, 1)}
        ${row('xh.dotPercentage', 'Dot %', 0, 100, 5)}
        ${row('xh.outlineThickness', 'Outline', 0, 4, 0.5)}
        <label class="c3-pause-row"><span>Outline color</span>
          <input type="color" data-set="xh.outlineColor">
        </label>
      </div>
      <button type="button" class="c3-pause-btn" data-act="back">${icon('arrow-back', { size: 18 })}<span>Back</span></button>
    </div>
    <div class="c3-pause-tools" data-tools>
      <button type="button" class="c3-pause-icon" data-act="flat" aria-label="Flat view" title="Flat view">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M4 8.5L12 4l8 4.5-8 4.5z"/><path fill="currentColor" opacity=".75" d="M4 13.2l8 4.5 8-4.5M4 17.8l8 4.5 8-4.5"/></svg>
      </button>
      <button type="button" class="c3-pause-icon" data-act="third" aria-label="Third person" title="Third person">
        ${icon('person', { size: 20 })}
      </button>
    </div>
    </div>
  `;
  root.appendChild(el);
  onImportMount?.(el.querySelector('[data-import]'));

  let open = false;
  let view = 'root';

  const $ = (sel) => el.querySelector(sel);
  const setView = (next) => {
    view = next;
    el.querySelectorAll('[data-view]').forEach((n) => {
      n.hidden = n.dataset.view !== next;
    });
    if (next === 'settings') {
      populate();
      crosshair?.drawPreview();
    }
    if (next === 'import') {
      $('[data-import]')?._aim4Import?.show?.();
    }
    if (next === 'duels') {
      // Opening the window shows the size that is running. After that the
      // choice is yours: taking it from the duel on every refresh put the
      // highlight straight back on "1 bot" whatever was clicked.
      const d = getDuel?.() || null;
      if (d?.active) duelSize = d.size;
      syncDuels();
    }
    const tools = $('[data-tools]');
    if (tools) tools.hidden = next !== 'root';
    syncTools();
  };

  function syncTools() {
    $('[data-act="flat"]')?.classList.toggle('is-on', !!getFlatView?.());
    $('[data-act="third"]')?.classList.toggle('is-on', !!getThirdPerson?.());
  }

  let duelSize = 1;

  /** The Duels window, from the duel's own state. */
  function syncDuels() {
    const d = getDuel?.() || null;
    el.querySelectorAll('[data-size]').forEach((n) => n.classList.toggle('is-on', Number(n.dataset.size) === duelSize));
    const status = $('[data-duel-status]');
    if (status) {
      const text = d
        ? [d.active ? `Won ${d.score.won}, lost ${d.score.lost}. First to ${d.firstTo || 21}` : '', d.status].filter(Boolean).join('. ')
        : '';
      status.textContent = text;
      status.hidden = !text;
    }
    const running = !!d?.active;
    // Running: Next duel and Stop; the start button only to change the size.
    const startBtn = $('[data-act="duel-start"]');
    if (startBtn) startBtn.hidden = running && d.size === duelSize;
    const start = $('[data-act="duel-start"] span');
    if (start) start.textContent = running ? `Play 1v${duelSize}` : 'Start';
    const next = $('[data-act="duel-next"]');
    if (next) next.hidden = !running;
    const stop = $('[data-act="duel-stop"]');
    if (stop) stop.hidden = !running;
  }

  const setTab = (tab) => {
    el.querySelectorAll('[data-tab]').forEach((n) => n.classList.toggle('is-on', n.dataset.tab === tab));
    el.querySelectorAll('[data-pane]').forEach((n) => {
      n.hidden = n.dataset.pane !== tab;
    });
    if (tab === 'crosshair') crosshair?.drawPreview();
  };

  const customRow = () => $('[data-custom-res]');

  function populate() {
    const s = settings.activeSettings();
    const xh = s.crosshair || {};
    const resKey = s.resolution === 'custom' || !RESOLUTIONS[s.resolution] ? (s.resolution === 'custom' ? 'custom' : 'native') : s.resolution;
    $('[data-set="sensitivity"]').value = s.sensitivity;
    $('[data-set="hFov"]').value = s.hFov;
    $('[data-out="hFov"]').textContent = String(s.hFov);
    $('[data-set="resolution"]').value = resKey;
    $('[data-set="resolutionWidth"]').value = s.resolutionWidth ?? RESOLUTIONS[s.resolution]?.size?.[0] ?? 1920;
    $('[data-set="resolutionHeight"]').value = s.resolutionHeight ?? RESOLUTIONS[s.resolution]?.size?.[1] ?? 1080;
    customRow().hidden = resKey !== 'custom';
    $('[data-set="rawInput"]').checked = s.rawInput !== false;
    const audio = s.audio || {};
    for (const k of ['master', 'game']) {
      const v = Number.isFinite(Number(audio[k])) ? Number(audio[k]) : DEFAULTS.audio[k];
      $(`[data-set="vol.${k}"]`).value = v;
      $(`[data-out="vol.${k}"]`).textContent = String(v);
    }
    $('[data-set="xh.color"]').value = xh.color || '#f52525';
    $('[data-set="xh.innerGap"]').value = xh.innerGap;
    $('[data-out="xh.innerGap"]').textContent = String(xh.innerGap);
    $('[data-set="xh.length"]').value = xh.length;
    $('[data-out="xh.length"]').textContent = String(xh.length);
    $('[data-set="xh.thickness"]').value = xh.thickness;
    $('[data-out="xh.thickness"]').textContent = String(xh.thickness);
    $('[data-set="xh.dotPercentage"]').value = xh.dotPercentage;
    $('[data-out="xh.dotPercentage"]').textContent = String(xh.dotPercentage);
    $('[data-set="xh.outlineThickness"]').value = xh.outlineThickness ?? 0;
    $('[data-out="xh.outlineThickness"]').textContent = String(xh.outlineThickness ?? 0);
    $('[data-set="xh.outlineColor"]').value = xh.outlineColor || '#000000';
  }

  function patch(fn) {
    fn(settings.data);
    settings.save();
    onLookSync?.();
    crosshair?.drawPreview();
  }

  function applyField(key, raw) {
    if (key === 'sensitivity') {
      const n = Number(raw);
      patch((d) => {
        d.sensitivity = Number.isFinite(n) && n > 0 ? n : SENSITIVITY_DEFAULT;
      });
      return;
    }
    if (key === 'hFov') {
      const n = Number(raw);
      if (!Number.isFinite(n)) return;
      patch((d) => { d.hFov = n; });
      $('[data-out="hFov"]').textContent = String(n);
      return;
    }
    if (key === 'resolution') {
      patch((d) => {
        if (raw === 'custom') {
          d.resolution = 'custom';
          d.resolutionWidth = clampResolutionDim(d.resolutionWidth, 1920);
          d.resolutionHeight = clampResolutionDim(d.resolutionHeight, 1080);
        } else {
          d.resolution = raw;
          const preset = RESOLUTIONS[raw];
          if (preset?.size) {
            d.resolutionWidth = preset.size[0];
            d.resolutionHeight = preset.size[1];
          }
        }
      });
      customRow().hidden = raw !== 'custom';
      return;
    }
    if (key === 'resolutionWidth' || key === 'resolutionHeight') {
      const n = parseInt(raw, 10);
      patch((d) => {
        d.resolution = 'custom';
        if (key === 'resolutionWidth') d.resolutionWidth = clampResolutionDim(n, 1920);
        else d.resolutionHeight = clampResolutionDim(n, 1080);
      });
      $('[data-set="resolution"]').value = 'custom';
      customRow().hidden = false;
      return;
    }
    if (key === 'rawInput') {
      patch((d) => { d.rawInput = !!raw; });
      return;
    }
    if (key.startsWith('vol.')) {
      // The same store and keys as the site's Audio tab: master scales
      // everything, game is Map Practice (and the aim trainer). The page
      // follows the change through settings' onChange (main.js).
      const field = key.slice(4);
      const n = Number(raw);
      if (!Number.isFinite(n)) return;
      const v = Math.min(VOLUME_MAX, Math.max(VOLUME_MIN, Math.round(n)));
      patch((d) => {
        d.audio = { ...(d.audio || {}), [field]: v };
      });
      const out = $(`[data-out="${key}"]`);
      if (out) out.textContent = String(v);
      return;
    }
    if (key.startsWith('xh.')) {
      const field = key.slice(3);
      patch((d) => {
        if (!d.crosshair) d.crosshair = {};
        if (field === 'color' || field === 'outlineColor') d.crosshair[field] = String(raw);
        else d.crosshair[field] = Number(raw);
      });
      const out = $(`[data-out="${key}"]`);
      if (out) out.textContent = String(raw);
    }
  }

  el.addEventListener('mousedown', (e) => e.stopPropagation());
  el.addEventListener('click', (e) => {
    const tab = e.target.closest?.('[data-tab]');
    if (tab) {
      setTab(tab.dataset.tab);
      return;
    }
    const size = e.target.closest?.('[data-size]');
    if (size) {
      duelSize = Number(size.dataset.size) || 1;
      syncDuels();
      return;
    }
    const act = e.target.closest?.('[data-act]')?.dataset.act;
    if (act === 'resume') {
      onResume?.();
      return;
    }
    if (act === 'settings') {
      setView('settings');
      return;
    }
    if (act === 'import') {
      setView('import');
      return;
    }
    if (act === 'duels') {
      setView('duels');
      return;
    }
    if (act === 'duel-start' || act === 'duel-next' || act === 'duel-stop') {
      onDuels?.(act.slice(5), duelSize);
      syncDuels();
      return;
    }
    if (act === 'back') {
      setView('root');
      return;
    }
    if (act === 'flat') {
      onFlatView?.();
      syncTools();
      return;
    }
    if (act === 'third') {
      onThirdPerson?.();
      syncTools();
      return;
    }
  });
  el.addEventListener('input', (e) => {
    const field = e.target.closest?.('[data-set]');
    if (!field) return;
    const key = field.dataset.set;
    if (field.type === 'checkbox') applyField(key, field.checked);
    else applyField(key, field.value);
  });
  el.querySelectorAll('input, select').forEach((n) => {
    n.addEventListener('keydown', (e) => e.stopPropagation());
  });

  const api = {
    el,
    get open() {
      return open;
    },
    get view() {
      return view;
    },
    setOpen(next) {
      next = !!next;
      if (next === open) return;
      open = next;
      if (open) setView('root');
      else view = 'root';
      el.hidden = !open;
      if (open) syncTools();
      onToggle?.(open);
    },
    openMenu() {
      api.setOpen(true);
    },
    close() {
      api.setOpen(false);
    },
    syncTools,
    /** The duel's state or status changed: refresh the Duels window if it is up. */
    syncDuels() {
      if (open && view === 'duels') syncDuels();
    },
    /** Esc: open if shut, settings/import/duels back to pause, pause root stays up. */
    handleEsc() {
      if (!open) {
        api.setOpen(true);
        return;
      }
      if (view === 'settings' || view === 'import' || view === 'duels') setView('root');
    }
  };
  return api;
}
