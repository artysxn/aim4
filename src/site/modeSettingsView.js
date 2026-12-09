// ---------------------------------------------------------------------------
// site/modeSettingsView.js
// The Play page's settings for one gamemode: the row's tune button opens them
// under the row. The fields are the trainer's own (lib/modeSettings.js), so
// what is set here is what the next Training run of the mode plays with.
//
// Every control writes on commit (a slider let go, a number typed, a switch
// flipped), not while dragging, so a drag is one save rather than a hundred.
// ---------------------------------------------------------------------------

import { icon as dsIcon } from '../ui/icons.js';
import {
  DURATION_DEFAULT,
  durationCanUseKills,
  durationOf,
  hasModeDuration,
  isModeCustomized,
  modeFields,
  resetMode,
  setDuration,
  setPath,
  shownValue,
  storedOf,
  storedValue
} from '../lib/modeSettings.js';

/** A select with this many options or fewer, all short, is a switch track instead. */
const SEG_MAX = 3;
const SEG_LABEL_MAX = 12;

function fieldHtml(f, i, shown, esc) {
  const label = `<span class="tset-label">${esc(f.label)}</span>`;
  const at = `data-set-i="${i}"`;
  switch (f.type) {
    case 'range':
      return `<div class="tset-row">${label}
        <input type="range" class="tset-range" ${at} min="${f.min}" max="${f.max}" step="${f.step}" value="${shown}" aria-label="${esc(f.label)}" />
        <input type="number" class="tset-num" ${at} step="${f.step}" value="${shown}" aria-label="${esc(f.label)}" />
      </div>`;
    case 'switch':
      return `<button type="button" class="tset-row tset-switch" ${at} role="switch" aria-checked="${shown}">${label}<span class="tset-toggle" aria-hidden="true"></span></button>`;
    case 'select': {
      const seg = f.options.length <= SEG_MAX && f.options.every(([, t]) => t.length <= SEG_LABEL_MAX);
      if (seg) {
        const btns = f.options
          .map(([v, t]) => `<button type="button" class="tset-seg-btn" ${at} data-v="${esc(v)}" aria-pressed="${v === shown}">${esc(t)}</button>`)
          .join('');
        return `<div class="tset-row">${label}<div class="tset-seg" role="group" aria-label="${esc(f.label)}">${btns}</div></div>`;
      }
      const opts = f.options.map(([v, t]) => `<option value="${esc(v)}"${v === shown ? ' selected' : ''}>${esc(t)}</option>`).join('');
      return `<div class="tset-row">${label}<select class="tset-select" ${at} aria-label="${esc(f.label)}">${opts}</select></div>`;
    }
    case 'text':
      return `<div class="tset-row">${label}<input type="text" class="tset-text" ${at} value="${esc(shown)}" placeholder="${esc(f.placeholder || '')}" spellcheck="false" autocomplete="off" aria-label="${esc(f.label)}" /></div>`;
    default:
      return '';
  }
}

function durationHtml(mode, dur, esc) {
  const kills = durationCanUseKills(mode);
  const seg = kills
    ? `<div class="tset-seg" role="group" aria-label="Ends on">${['time', 'kills']
        .map((t) => `<button type="button" class="tset-seg-btn" data-set-dur-type="${t}" aria-pressed="${dur.type === t}">${t === 'time' ? 'Time' : 'Kills'}</button>`)
        .join('')}</div>`
    : '';
  return `<div class="tset-row tset-row-dur"><span class="tset-label">Length</span>${seg}
    <input type="number" class="tset-num" data-set-dur min="1" step="1" value="${esc(String(dur.value))}" aria-label="Length" />
    <span class="tset-unit">${dur.type === 'kills' ? 'kills' : 's'}</span></div>`;
}

/**
 * The settings under a mode's row.
 *
 * @param {string} mode
 * @param {object} data  the settings blob
 * @param {(s: string) => string} esc
 */
export function modeSettingsHtml(mode, data, esc) {
  const rows = modeFields(mode).map((f, i) => fieldHtml(f, i, shownValue(f, storedOf(f, data)), esc));
  if (hasModeDuration(mode)) rows.unshift(durationHtml(mode, durationOf(mode, data), esc));
  const custom = isModeCustomized(mode, data);
  return `<div class="tset" data-set-panel="${esc(mode)}">
    <div class="tset-grid">${rows.join('')}</div>
    <div class="tset-foot">
      <span class="tset-note">Training runs only</span>
      <button type="button" class="tset-reset" data-set-reset${custom ? '' : ' disabled'}>${dsIcon('undo', { size: 16 })}<span>Reset</span></button>
    </div>
  </div>`;
}

/**
 * Wire every panel inside `host` (delegated, so panels can be redrawn freely).
 *
 * @param {HTMLElement} host
 * @param {object} o
 * @param {{ data: object, update: (fn: (d: object) => void) => void }} o.settings  sharedSettings()
 * @param {(mode: string, opts: { redraw: boolean }) => void} o.onChange  after a write; redraw when every value may have moved
 */
export function bindModeSettings(host, { settings, onChange }) {
  const panelOf = (el) => el.closest('[data-set-panel]');
  const fieldOf = (el) => {
    const panel = panelOf(el);
    const i = Number(el.dataset.setI);
    return panel && Number.isInteger(i) ? { mode: panel.dataset.setPanel, f: modeFields(panel.dataset.setPanel)[i], panel } : null;
  };

  /** Store a value and show what was stored (a typed 3.6 for a whole number reads back as 4). */
  function commit(el, raw) {
    const at = fieldOf(el);
    if (!at?.f) return;
    const v = storedValue(at.f, raw);
    if (v !== undefined) settings.update((d) => setPath(d, at.f.key, v));
    const shown = shownValue(at.f, storedOf(at.f, settings.data));
    for (const node of at.panel.querySelectorAll(`[data-set-i="${el.dataset.setI}"]`)) {
      if (node.matches('.tset-range, .tset-num, .tset-select, .tset-text')) node.value = String(shown);
      else if (node.matches('.tset-switch')) node.setAttribute('aria-checked', String(shown));
      else if (node.matches('.tset-seg-btn')) node.setAttribute('aria-pressed', String(node.dataset.v === shown));
    }
    onChange(at.mode, { redraw: false });
  }

  function commitDuration(panel, patch) {
    const mode = panel.dataset.setPanel;
    const cur = durationOf(mode, settings.data);
    settings.update((d) => setDuration(d, mode, { ...cur, ...patch }));
    const dur = durationOf(mode, settings.data);
    const num = panel.querySelector('[data-set-dur]');
    if (num) num.value = String(dur.value);
    const unit = panel.querySelector('.tset-row-dur .tset-unit');
    if (unit) unit.textContent = dur.type === 'kills' ? 'kills' : 's';
    for (const b of panel.querySelectorAll('[data-set-dur-type]')) b.setAttribute('aria-pressed', String(b.dataset.setDurType === dur.type));
    onChange(mode, { redraw: false });
  }

  host.addEventListener('input', (e) => {
    const el = e.target;
    // The number follows the slider while it moves; nothing is saved until it is let go.
    if (el.matches('.tset-range')) {
      const num = panelOf(el)?.querySelector(`.tset-num[data-set-i="${el.dataset.setI}"]`);
      if (num) num.value = el.value;
    }
  });

  host.addEventListener('change', (e) => {
    const el = e.target;
    if (el.matches('[data-set-dur]')) commitDuration(panelOf(el), { value: el.value });
    else if (el.matches('.tset-range, .tset-num, .tset-select, .tset-text')) commit(el, el.value);
  });

  host.addEventListener('keydown', (e) => {
    // Enter in a box keeps what was typed, the same as leaving it.
    if (e.key === 'Enter' && e.target.matches('.tset-num, .tset-text')) e.target.blur();
  });

  host.addEventListener('click', (e) => {
    const el = e.target.closest('.tset-switch, .tset-seg-btn, [data-set-dur-type], [data-set-reset]');
    if (!el || !host.contains(el)) return;
    const panel = panelOf(el);
    if (!panel) return;
    if (el.matches('[data-set-reset]')) {
      const mode = panel.dataset.setPanel;
      settings.update((d) => resetMode(d, mode));
      onChange(mode, { redraw: true });
    } else if (el.matches('[data-set-dur-type]')) {
      // 60 seconds is not 60 kills: a new type starts from its own default.
      const type = el.dataset.setDurType;
      if (durationOf(panel.dataset.setPanel, settings.data).type !== type) commitDuration(panel, { type, value: DURATION_DEFAULT[type] });
    }
    else if (el.matches('.tset-switch')) commit(el, el.getAttribute('aria-checked') !== 'true');
    else commit(el, el.dataset.v);
  });
}
