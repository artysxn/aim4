// ---------------------------------------------------------------------------
// replays/viewer/settings3d.js
// The 3D view's settings menu, behind the gear in the map's bottom right
// corner: the camera, the resolution, the picture (antialiasing, texture
// quality, brightness, FPS cap), the crosshair, the viewmodel, what the aim analysis
// draws, and the viewer's keys.
//
// Everything but the camera and the analysis switch is the trainer's own
// setting in the one shared store, so a change here is a change there too, and
// the 3D view, the crosshair and the viewmodel all follow it through the
// store's onChange.
// ---------------------------------------------------------------------------

import { RESOLUTIONS, clampResolutionDim, VIEWMODEL_FOV_MIN, VIEWMODEL_FOV_MAX } from '../../core/SettingsManager.js';
import { AIM_TOGGLES } from './aimOverlay.js';
import { KEY_ACTIONS, KEY_GROUPS, canBind } from './viewerKeys.js';
import { FPS_CAPS, capOf } from './frameCap.js';

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** [tab, label, icon], in the order the chevrons step through them. */
const TABS = [
  ['view', 'View', 'eye-fill'],
  ['video', 'Video', 'video'],
  ['crosshair', 'Crosshair', 'crosshair'],
  ['viewmodel', 'Viewmodel', 'viewmodel'],
  ['aim', 'Aim analysis', 'training'],
  ['keys', 'Keys', 'keys']
];

/** [mode, label, icon, key hint] in the order of the switch (and the transport's camera button). */
export const CAMERAS = [
  ['pov', 'POV', 'eye-fill', 'F'],
  ['third', 'Third', 'cam-third', 'F'],
  ['fly', 'Fly', 'cam-fly', 'G'],
  ['walk', 'Walk', 'cam-walk', 'G']
];

/** [key, label, min, max, step] */
const CROSSHAIR_RANGES = [
  ['innerGap', 'Gap', 0, 30, 1],
  ['length', 'Length', 0, 30, 1],
  ['thickness', 'Thickness', 1, 8, 1],
  ['dotPercentage', 'Dot', 0, 100, 5],
  ['outlineThickness', 'Outline', 0, 4, 0.5]
];

/** [setting, value, label] for the picture's switches (graphics3d). */
const AA_CHOICES = [
  ['off', 'Off'],
  ['msaa', 'MSAA']
];
const TEXTURE_CHOICES = [
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High']
];
const BRIGHTNESS_RANGE = ['gfx.brightness', 'Brightness', 50, 150, 5];

const VIEWMODEL_RANGES = [
  ['fov', 'FOV', VIEWMODEL_FOV_MIN, VIEWMODEL_FOV_MAX, 1],
  ['offsetX', 'Right', -0.5, 0.5, 0.01],
  ['offsetY', 'Up', -0.5, 0.5, 0.01],
  ['offsetZ', 'Forward', -0.5, 1, 0.01]
];

/** A slider, and its value as a field that takes a typed number too. */
const range = (set, label, min, max, step) =>
  `<div class="rv-set3d-row"><span>${esc(label)}</span>` +
  `<input type="range" class="rv-set3d-range" data-set="${set}" min="${min}" max="${max}" step="${step}" aria-label="${esc(label)}" />` +
  `<input type="text" class="rv-set3d-val" data-val="${set}" inputmode="decimal" spellcheck="false" autocomplete="off" aria-label="${esc(label)}" /></div>`;

const fmt = (v, step) => (step < 1 ? Number(v).toFixed(step < 0.1 ? 2 : 1) : String(Math.round(Number(v))));

/**
 * @param {object} o
 * @param {HTMLElement} o.root          where the menu is mounted
 * @param {object} o.settings           sharedSettings()
 * @param {() => string} o.getCamera    'pov' | 'third' | 'fly' | 'walk'
 * @param {(mode: string) => void} o.setCamera
 * @param {() => boolean} o.getAim      the analysis is on
 * @param {() => void} o.toggleAim      the I key's switch (it checks the plan first)
 * @param {(name: string, opts?: object) => string} o.icon  the library's icon()
 * @param {ReturnType<import('./viewerKeys.js').createViewerKeys>} o.keys  the viewer's key bindings
 */
export function createSettings3d({ root, settings, getCamera, setCamera, getAim, toggleAim, icon, keys }) {
  const el = document.createElement('div');
  el.className = 'ds-pop rv-set3d';
  el.hidden = true;
  const presets = Object.entries(RESOLUTIONS)
    .map(([key, spec]) => `<option value="${esc(key)}">${esc(spec.label)}</option>`)
    .join('');
  // The camera: the icon alone until chosen, then the icon and its name on a fill.
  const mode = (cam, label, ic, key) =>
    `<button type="button" class="rv-set3d-mode" data-cam="${cam}" title="${esc(label)} (${key})" aria-label="${esc(label)}">` +
    `${icon(ic, { size: 18 })}<span class="rv-set3d-mode-lbl">${esc(label)}</span></button>`;
  // The body holds the pages and the header under them. While the menu
  // changes size it is pinned at the new page's size in the bottom right, so
  // only the panel's box moves and nothing inside is laid out again.
  el.innerHTML = `
    <div class="rv-set3d-body"><div class="rv-set3d-scroll">
    <div class="rv-set3d-pane" data-pane="view">
      <div class="rv-set3d-row is-stack">
        <div class="rv-set3d-modes">
          ${CAMERAS.map(([cam, label, ic, key]) => mode(cam, label, ic, key)).join('')}
        </div>
      </div>
      <label class="rv-set3d-row"><span class="rv-set3d-lbl">${icon('resolution', { size: 16 })}Resolution</span>
        <select class="ds-input rv-set3d-select" data-set="resolution" aria-label="Resolution">${presets}<option value="custom">Custom</option></select>
      </label>
      <div class="rv-set3d-custom" data-custom hidden>
        <label class="rv-set3d-row"><span>Width</span>
          <input type="number" class="ds-input rv-set3d-num" data-set="resolutionWidth" min="320" max="7680" step="1" aria-label="Width" />
        </label>
        <label class="rv-set3d-row"><span>Height</span>
          <input type="number" class="ds-input rv-set3d-num" data-set="resolutionHeight" min="320" max="7680" step="1" aria-label="Height" />
        </label>
      </div>
    </div>
    <div class="rv-set3d-pane" data-pane="video" hidden>
      <div class="rv-set3d-row"><span>Antialiasing</span>
        <div class="ds-seg is-pill rv-set3d-choice" role="group" aria-label="Antialiasing">
          ${AA_CHOICES.map(([v, label]) => `<button type="button" data-gfx="aa" data-v="${v}">${esc(label)}</button>`).join('')}
        </div>
      </div>
      <div class="rv-set3d-row"><span>Textures</span>
        <div class="ds-seg is-pill rv-set3d-choice" role="group" aria-label="Textures">
          ${TEXTURE_CHOICES.map(([v, label]) => `<button type="button" data-gfx="textures" data-v="${v}">${esc(label)}</button>`).join('')}
        </div>
      </div>
      ${range(...BRIGHTNESS_RANGE)}
      <label class="rv-set3d-row"><span>FPS cap</span>
        <select class="ds-input rv-set3d-select" data-set="gfx.fpsCap" aria-label="FPS cap">${FPS_CAPS.map((c) => `<option value="${c}">${c ? c : 'Off'}</option>`).join('')}</select>
      </label>
    </div>
    <div class="rv-set3d-pane" data-pane="crosshair" hidden>
      <label class="rv-set3d-row"><span>Colour</span><input type="color" class="rv-set3d-color" data-set="xh.color" aria-label="Colour" /></label>
      ${CROSSHAIR_RANGES.map(([k, label, min, max, step]) => range(`xh.${k}`, label, min, max, step)).join('')}
      <label class="rv-set3d-row"><span>Outline colour</span><input type="color" class="rv-set3d-color" data-set="xh.outlineColor" aria-label="Outline colour" /></label>
    </div>
    <div class="rv-set3d-pane" data-pane="viewmodel" hidden>
      <div class="rv-set3d-row">
        <div class="ds-seg is-pill rv-set3d-hand" role="group" aria-label="Hand">
          <button type="button" data-hand="left">Left hand</button>
          <button type="button" data-hand="right">Right hand</button>
        </div>
      </div>
      ${VIEWMODEL_RANGES.map(([k, label, min, max, step]) => range(`vm.${k}`, label, min, max, step)).join('')}
      <label class="ds-chip ds-toggle rv-set3d-chip"><input type="checkbox" data-set="vm.bob" />${icon('check', { size: 16 })}<span>Weapon bob</span></label>
    </div>
    <div class="rv-set3d-pane" data-pane="aim" hidden>
      <button type="button" class="rv-set3d-opt is-icon is-master" data-aim-on aria-pressed="false" title="Aim analysis (I)">
        ${icon('training', { size: 18 })}<span>Aim analysis</span><kbd class="rv-set3d-kbd">I</kbd>
      </button>
      ${AIM_TOGGLES.map(
        ([key, label]) =>
          `<label class="rv-set3d-opt"><input type="checkbox" data-set="aim.${key}" />${icon('check', { size: 16 })}<span>${esc(label)}</span></label>`
      ).join('')}
    </div>
    <div class="rv-set3d-pane" data-pane="keys" hidden>
      ${KEY_GROUPS.map(
        ([group, title]) =>
          `<div class="rv-set3d-group">${esc(title)}</div>` +
          KEY_ACTIONS.filter((a) => a.group === group)
            .map(
              (a) =>
                `<div class="rv-set3d-row"><span>${esc(group === '3d' ? a.label.replace(/^3D /, '') : a.label)}</span>` +
                `<button type="button" class="rv-set3d-key" data-bind="${a.id}" aria-label="${esc(a.label)}"></button></div>`
            )
            .join('')
      ).join('')}
      <button type="button" class="rv-set3d-reset" data-keys-reset>Reset keys</button>
    </div>
    </div>
    <div class="rv-set3d-nav">
      <button type="button" class="rv-set3d-step" data-step="-1" title="Previous" aria-label="Previous">${icon('chevron-left', { size: 20 })}</button>
      <div class="rv-set3d-title" aria-live="polite">
        ${TABS.map(([tab, label, ic]) => `<span class="rv-set3d-name" data-name="${tab}" hidden>${icon(ic, { size: 18 })}<span>${esc(label)}</span></span>`).join('')}
      </div>
      <button type="button" class="rv-set3d-step" data-step="1" title="Next" aria-label="Next">${icon('chevron-right', { size: 20 })}</button>
    </div>
    </div>`;
  root.appendChild(el);

  const $ = (sel) => el.querySelector(sel);
  /** set -> [min, max, step] for every slider. */
  const limits = new Map([
    ...CROSSHAIR_RANGES.map((r) => [`xh.${r[0]}`, [r[2], r[3], r[4]]]),
    ...VIEWMODEL_RANGES.map((r) => [`vm.${r[0]}`, [r[2], r[3], r[4]]]),
    [BRIGHTNESS_RANGE[0], BRIGHTNESS_RANGE.slice(2)]
  ]);
  let tab = 'view';

  const body = el.querySelector('.rv-set3d-body');
  let sizing = 0;
  /** Back to sizing by its contents. */
  function endSizing() {
    clearTimeout(sizing);
    sizing = 0;
    el.classList.remove('is-sizing');
    el.style.width = '';
    el.style.height = '';
    body.style.cssText = '';
  }
  /**
   * Show one page. Stepped to with the menu open, the panel eases from the old
   * page's size to the new one's (anchored at the bottom right, it grows up
   * and left) while the new page slides in from the side it was stepped to.
   * The new page is laid out once, at its own size, and held there: the
   * panel's box is all that moves, so nothing inside reflows frame by frame.
   */
  function setTab(next, by = 0) {
    const from = by && !el.hidden ? el.getBoundingClientRect() : null;
    endSizing();
    tab = next;
    for (const n of el.querySelectorAll('[data-name]')) n.hidden = n.dataset.name !== next;
    let shown = null;
    for (const p of el.querySelectorAll('[data-pane]')) {
      p.hidden = p.dataset.pane !== next;
      if (!p.hidden) shown = p;
    }
    if (!from) return;
    const to = el.getBoundingClientRect();
    if (shown) {
      shown.style.setProperty('--rv-set3d-from', `${by > 0 ? 14 : -14}px`);
      shown.classList.remove('is-entering');
      void shown.offsetWidth;
      shown.classList.add('is-entering');
    }
    if (Math.abs(from.width - to.width) < 1 && Math.abs(from.height - to.height) < 1) return;
    const b = body.getBoundingClientRect();
    const cs = getComputedStyle(el);
    body.style.cssText = `position:absolute;right:${cs.paddingRight};bottom:${cs.paddingBottom};width:${b.width}px;height:${b.height}px`;
    el.style.width = `${from.width}px`;
    el.style.height = `${from.height}px`;
    void el.offsetWidth;
    el.classList.add('is-sizing');
    el.style.width = `${to.width}px`;
    el.style.height = `${to.height}px`;
    sizing = setTimeout(endSizing, 280);
  }

  /** One along, round the ends. */
  function step(by) {
    stopBinding();
    const i = TABS.findIndex(([t]) => t === tab);
    setTab(TABS[(i + by + TABS.length) % TABS.length][0], by);
  }

  /** A slider's value into its field, unless that field is being typed in. */
  function out(set, v) {
    const o = el.querySelector(`[data-val="${set}"]`);
    if (o && o !== document.activeElement) o.value = fmt(v, limits.get(set)?.[2] ?? 1);
  }

  /**
   * A typed value: kept inside the slider's range and on its step, then applied
   * as if the slider had been moved there. Anything that is not a number puts
   * the field back to what is stored.
   */
  function commitTyped(f) {
    const set = f.dataset.val;
    const [min, max, stepBy] = limits.get(set) || [0, 1, 1];
    const n = parseFloat(String(f.value).replace(',', '.'));
    const slider = el.querySelector(`[data-set="${set}"]`);
    if (!Number.isFinite(n)) {
      f.value = fmt(slider?.value ?? min, stepBy);
      return;
    }
    const snapped = Math.min(max, Math.max(min, Math.round(n / stepBy) * stepBy));
    const v = Number(snapped.toFixed(stepBy < 1 ? 2 : 0));
    if (slider) slider.value = String(v);
    f.value = fmt(v, stepBy);
    apply(set, v);
  }

  /** The menu as the store and the camera stand. Fields being edited keep what is typed. */
  function populate() {
    const s = settings.data;
    const xh = s.crosshair || {};
    const vm = s.viewmodel || {};
    const cam = getCamera();
    for (const b of el.querySelectorAll('[data-cam]')) {
      b.classList.toggle('active', b.dataset.cam === cam);
      const label = CAMERAS.find(([m]) => m === b.dataset.cam)?.[1] || '';
      if (keys) b.title = `${label} (${keys.label(b.dataset.cam === 'pov' || b.dataset.cam === 'third' ? 'follow' : 'free')})`;
    }
    if (keys) {
      const kbd = $('[data-aim-on] .rv-set3d-kbd');
      if (kbd) kbd.textContent = keys.label('aim');
      $('[data-aim-on]').title = `Aim analysis (${keys.label('aim')})`;
      syncKeys();
    }
    const resKey = s.resolution === 'custom' ? 'custom' : RESOLUTIONS[s.resolution] ? s.resolution : 'native';
    const focused = document.activeElement;
    const put = (sel, v) => {
      const n = $(sel);
      if (n && n !== focused) n.value = String(v);
    };
    put('[data-set="resolution"]', resKey);
    put('[data-set="resolutionWidth"]', s.resolutionWidth ?? 1920);
    put('[data-set="resolutionHeight"]', s.resolutionHeight ?? 1080);
    $('[data-custom]').hidden = resKey !== 'custom';
    put('[data-set="xh.color"]', xh.color || '#f52525');
    put('[data-set="xh.outlineColor"]', xh.outlineColor || '#000000');
    for (const [k] of CROSSHAIR_RANGES) {
      const v = Number(xh[k] ?? 0);
      put(`[data-set="xh.${k}"]`, v);
      out(`xh.${k}`, v);
    }
    for (const [k, , min] of VIEWMODEL_RANGES) {
      const v = Number(vm[k] ?? min);
      put(`[data-set="vm.${k}"]`, v);
      out(`vm.${k}`, v);
    }
    const g = s.graphics3d || {};
    const pick = { aa: g.msaa === true ? 'msaa' : 'off', textures: TEXTURE_CHOICES.some(([v]) => v === g.textures) ? g.textures : 'high' };
    for (const b of el.querySelectorAll('[data-gfx]')) b.classList.toggle('active', pick[b.dataset.gfx] === b.dataset.v);
    const bright = Number.isFinite(Number(g.brightness)) ? Number(g.brightness) : 100;
    put('[data-set="gfx.brightness"]', bright);
    out('gfx.brightness', bright);
    put('[data-set="gfx.fpsCap"]', capOf(g.fpsCap));
    const hand = vm.hand === 'left' ? 'left' : 'right';
    for (const b of el.querySelectorAll('[data-hand]')) b.classList.toggle('active', b.dataset.hand === hand);
    $('[data-set="vm.bob"]').checked = vm.bob !== false;
    const aimOn = getAim() === true;
    const master = $('[data-aim-on]');
    master.classList.toggle('is-on', aimOn);
    master.setAttribute('aria-pressed', String(aimOn));
    $('[data-pane="aim"]').classList.toggle('is-off', !aimOn);
    const aim = s.replayAim3d || {};
    for (const [k] of AIM_TOGGLES) $(`[data-set="aim.${k}"]`).checked = aim[k] !== false;
  }

  // ---- keys ----------------------------------------------------------------

  /** The key being chosen: its action, or null. */
  let binding = null;

  /** Each action's key as bound; a changed one reads brighter. */
  function syncKeys() {
    if (!keys) return;
    for (const b of el.querySelectorAll('[data-bind]')) {
      const id = b.dataset.bind;
      const on = binding === id;
      b.classList.toggle('is-listening', on);
      b.classList.toggle('is-changed', !on && keys.changed(id));
      b.textContent = on ? 'Press a key' : keys.hint(id);
    }
    const reset = $('[data-keys-reset]');
    if (reset) reset.disabled = !KEY_ACTIONS.some((a) => keys.changed(a.id));
  }

  /** Choose a key for an action: the next press, Escape to keep the old one. */
  function startBinding(id) {
    stopBinding();
    binding = id;
    keys.listening = true;
    window.addEventListener('keydown', onBindKey, true);
    document.addEventListener('pointerdown', onBindOutside, true);
    syncKeys();
  }

  function stopBinding() {
    if (!binding) return;
    binding = null;
    if (keys) keys.listening = false;
    window.removeEventListener('keydown', onBindKey, true);
    document.removeEventListener('pointerdown', onBindOutside, true);
    syncKeys();
  }

  function onBindKey(e) {
    if (!binding) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    if (e.code === 'Escape') {
      stopBinding();
      return;
    }
    // Alt, the OS key, and Ctrl outside free roam: wait for another.
    if (!canBind(binding, e.code)) return;
    const id = binding;
    const changed = keys.set(id, e.code);
    stopBinding();
    // The action that had the key now has this one's old key: show where it went.
    for (const other of changed) {
      if (other === id) continue;
      const b = el.querySelector(`[data-bind="${other}"]`);
      if (!b) continue;
      b.classList.remove('is-swapped');
      void b.offsetWidth;
      b.classList.add('is-swapped');
      // Gone once played, or the page coming back into view would play it again.
      b.addEventListener('animationend', () => b.classList.remove('is-swapped'), { once: true });
    }
  }

  function onBindOutside(e) {
    if (e.target.closest?.('[data-bind]')) return;
    stopBinding();
  }

  function patch(fn) {
    fn(settings.data);
    settings.save();
  }

  function apply(key, raw) {
    if (key === 'resolution') {
      patch((d) => {
        d.resolution = raw;
        if (raw === 'custom') {
          d.resolutionWidth = clampResolutionDim(d.resolutionWidth, 1920);
          d.resolutionHeight = clampResolutionDim(d.resolutionHeight, 1080);
        } else if (RESOLUTIONS[raw]?.size) {
          [d.resolutionWidth, d.resolutionHeight] = RESOLUTIONS[raw].size;
        }
      });
      $('[data-custom]').hidden = raw !== 'custom';
      return;
    }
    if (key === 'resolutionWidth' || key === 'resolutionHeight') {
      const n = parseInt(raw, 10);
      if (!Number.isFinite(n) || n < 320) return;
      patch((d) => {
        d.resolution = 'custom';
        d[key] = clampResolutionDim(n, key === 'resolutionWidth' ? 1920 : 1080);
      });
      return;
    }
    if (key.startsWith('aim.')) {
      const field = key.slice(4);
      patch((d) => {
        d.replayAim3d = { ...(d.replayAim3d || {}), [field]: Boolean(raw) };
      });
      return;
    }
    if (key.startsWith('xh.')) {
      const field = key.slice(3);
      patch((d) => {
        d.crosshair ||= {};
        d.crosshair[field] = field === 'color' || field === 'outlineColor' ? String(raw) : Number(raw);
      });
      out(key, raw);
      return;
    }
    if (key === 'gfx.brightness') {
      patch((d) => {
        d.graphics3d = { ...(d.graphics3d || {}), brightness: Number(raw) };
      });
      out(key, raw);
      return;
    }
    if (key === 'gfx.fpsCap') {
      // Read by the 3D view every frame: no rebuild.
      patch((d) => {
        d.graphics3d = { ...(d.graphics3d || {}), fpsCap: capOf(raw) };
      });
      return;
    }
    if (key.startsWith('vm.')) {
      const field = key.slice(3);
      patch((d) => {
        d.viewmodel ||= {};
        d.viewmodel[field] = field === 'bob' ? Boolean(raw) : field === 'fov' ? parseInt(raw, 10) : Number(raw);
      });
      out(key, raw);
    }
  }

  el.addEventListener('click', (e) => {
    const t = e.target.closest?.('[data-step], [data-cam], [data-hand], [data-aim-on], [data-gfx], [data-bind], [data-keys-reset]');
    if (!t) return;
    if (t.dataset.step) step(Number(t.dataset.step));
    else if (t.dataset.bind) {
      // Again on the one being chosen: keep its key.
      if (binding === t.dataset.bind) stopBinding();
      else if (keys) startBinding(t.dataset.bind);
    } else if (t.hasAttribute('data-keys-reset')) {
      stopBinding();
      keys?.reset();
      syncKeys();
    }
    else if (t.dataset.gfx) {
      // Antialiasing and textures are set when the scene is built: the host
      // builds it again for the new value (timelineViewer's rebuild3dIfStale).
      const v = t.dataset.v;
      patch((d) => {
        const g = { ...(d.graphics3d || {}) };
        if (t.dataset.gfx === 'aa') g.msaa = v === 'msaa';
        else g.textures = v;
        d.graphics3d = g;
      });
      populate();
    }
    else if (t.dataset.cam) {
      setCamera(t.dataset.cam);
      populate();
    } else if (t.dataset.hand) {
      patch((d) => {
        d.viewmodel ||= {};
        d.viewmodel.hand = t.dataset.hand;
      });
      populate();
    } else if (t.hasAttribute('data-aim-on')) {
      // The host syncs the menu once the switch has gone through (it may ask for a plan first).
      toggleAim();
    }
    t.blur();
  });
  el.addEventListener('input', (e) => {
    const f = e.target.closest?.('[data-set]');
    if (!f || f.type === 'number') return;
    apply(f.dataset.set, f.type === 'checkbox' ? f.checked : f.value);
  });
  // Numbers on commit, so typing 1600 does not pass through 1, 16 and 160.
  el.addEventListener('change', (e) => {
    if (e.target.dataset?.val) {
      commitTyped(e.target);
      return;
    }
    const f = e.target.closest?.('[data-set]');
    if (!f) return;
    if (f.type === 'number') apply(f.dataset.set, f.value);
    // A slider or box keeps focus after a change, and then eats the viewer's keys.
    if (f.type !== 'number') f.blur();
  });
  // The viewer's shortcuts stay off while a field is being typed in.
  el.addEventListener('keydown', (e) => {
    if (!e.target.matches?.('input[type="number"], input[type="text"], select')) return;
    e.stopPropagation();
    // A value field: Enter keeps what was typed, Escape drops it.
    if (!e.target.dataset?.val) return;
    if (e.key === 'Enter') e.target.blur();
    else if (e.key === 'Escape') {
      const set = e.target.dataset.val;
      e.target.value = fmt(el.querySelector(`[data-set="${set}"]`)?.value ?? 0, limits.get(set)?.[2] ?? 1);
      e.target.blur();
    }
  });
  // The whole value is selected on focus, so a new one is typed over it.
  el.addEventListener('focusin', (e) => {
    if (e.target.dataset?.val) e.target.select();
  });

  return {
    el,
    get open() {
      return !el.hidden;
    },
    setOpen(on) {
      endSizing();
      if (!on) stopBinding();
      el.hidden = !on;
      if (on) {
        setTab(tab);
        populate();
      }
    },
    /** Open on one tab ('view', 'video', 'crosshair', 'viewmodel', 'aim', 'keys'). */
    show(name) {
      if (TABS.some(([t]) => t === name)) tab = name;
      this.setOpen(true);
    },
    /** The camera or the store moved under it. */
    sync() {
      if (!el.hidden) populate();
    },
    dispose() {
      stopBinding();
      el.remove();
    }
  };
}
