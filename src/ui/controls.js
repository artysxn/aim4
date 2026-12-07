// ---------------------------------------------------------------------------
// ui/controls.js
// Markup helpers for the design library's controls (see ds.css). Every filter
// panel on the site builds its HTML as strings, so these return strings too.
//
// The classes they emit are the library's (ds-*) plus the older names the
// panels' scripts already query (rp-awp-toggle, rp-seg-btn, ...), so a panel
// can switch to a helper without touching its event wiring.
// ---------------------------------------------------------------------------

import { icon } from './icons.js';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * An on/off chip with an icon: AWP held, afterplant, and the like. The input
 * is a real checkbox laid over the chip, so `change` events work as before.
 *
 * @param {{ inputAttrs: string, on?: boolean, icon?: string, label?: string, cls?: string, showLabel?: boolean }} o
 *   inputAttrs: raw attributes for the <input> (id, data-*), already escaped.
 */
export function toggleChipHtml({ inputAttrs, on = false, icon: name = 'awp', label = 'AWP', cls = '', showLabel = false }) {
  return `<label class="ds-chip ds-toggle rp-awp-toggle${cls ? ` ${cls}` : ''}${on ? ' active' : ''}" title="${esc(label)}">
    <input type="checkbox" ${inputAttrs} ${on ? 'checked' : ''} aria-label="${esc(label)}" />
    ${icon(name, { size: 16 })}<span class="${showLabel ? 'ds-chip-label' : 'ds-sr'}">${esc(label)}</span>
  </label>`;
}

/** The "has an AWP" chip every buy filter sits next to. */
export function awpToggleHtml(inputAttrs, on, { cls = '' } = {}) {
  return toggleChipHtml({ inputAttrs, on, icon: 'awp', label: 'AWP', cls });
}

/** A text button with a leading icon. */
export function iconButtonHtml({ icon: name, label, attrs = '', cls = '', iconOnly = false }) {
  return `<button type="button" class="ds-btn${iconOnly ? ' ds-btn-icon' : ''}${cls ? ` ${cls}` : ''}" ${attrs}${
    iconOnly ? ` aria-label="${esc(label)}" title="${esc(label)}"` : ''
  }>${icon(name, { size: 18 })}${iconOnly ? '' : `<span>${esc(label)}</span>`}</button>`;
}

/** Icon then text, for inside a segmented button or a summary. */
export function iconLabelHtml(name, label, { size = 16 } = {}) {
  return `${icon(name, { size })}<span class="ds-label">${esc(label)}</span>`;
}

/** What a buy filter's closed field reads: the buy, then the AWP mark when on. */
export function buySummaryInner(label, awpOn) {
  return `${esc(label)}${
    awpOn ? `<span class="st-buy-awp-mark" title="Has AWP">${icon('awp', { size: 16, cls: 'mb-icon' })}</span>` : ''
  }`;
}

/**
 * A buy filter as one menu: the buy types, then "Has AWP" at its foot. Used by
 * every filter bar so the Database and Performance read the same.
 *
 * @param {{
 *   field: string, value: number|string|null|undefined, placeholder: string,
 *   iconKind: string, options: Array<[string|number, string]>, awpOn: boolean,
 *   pickAttr: string, awpInputAttrs: string
 * }} o
 *   pickAttr: the data attribute each buy row carries, set to `field`.
 *   awpInputAttrs: raw attributes for the AWP checkbox, already escaped.
 *   cls: extra classes on the <details> (a panel's own menu hooks).
 */
export function buyMenuHtml({ field, value, placeholder, iconKind, options, awpOn, pickAttr, awpInputAttrs, cls = '' }) {
  const current = value === null || value === undefined ? '' : String(value);
  const label = current === '' ? placeholder : options.find(([c]) => String(c) === current)?.[1] ?? placeholder;
  const rows = [['', placeholder], ...options]
    .map(
      ([code, text]) =>
        `<button type="button" class="st-buy-opt${String(code) === current ? ' active' : ''}" ${pickAttr}="${esc(
          field
        )}" data-value="${esc(code)}">${esc(text)}</button>`
    )
    .join('');
  return `<details class="st-round-multi st-buy-dd${cls ? ` ${cls}` : ''}" data-buy-menu="${esc(field)}">
    <summary class="site-select st-round-select" aria-label="${esc(placeholder)}"><span class="mb-summary">${icon(iconKind, {
      size: 18,
      cls: 'mb-icon'
    })}<span class="mb-label">${buySummaryInner(label, awpOn)}</span></span></summary>
    <div class="st-round-menu st-buy-menu" role="group" aria-label="${esc(placeholder)}">
      ${rows}
      <label class="st-buy-opt st-buy-awp${awpOn ? ' active' : ''}">
        <input type="checkbox" ${awpInputAttrs} ${awpOn ? 'checked' : ''} />
        ${icon('awp', { size: 18, cls: 'mb-icon' })}<span>Has AWP</span>
      </label>
    </div>
  </details>`;
}

/** Pin a <details> menu's fixed panel under its summary. */
export function placeFixedMenu(details, { menu = '.st-round-menu', minWidth = 180 } = {}) {
  const panel = details?.querySelector?.(menu);
  const summary = details?.querySelector?.('summary');
  if (!panel || !summary) return;
  const r = summary.getBoundingClientRect();
  panel.style.top = `${Math.round(r.bottom + 4)}px`;
  panel.style.left = `${Math.round(r.left)}px`;
  panel.style.minWidth = `${Math.round(Math.max(r.width, minWidth))}px`;
}

/**
 * How many of something a map row stands for, from `counts` (a Map or a
 * plain object keyed by map code; '' is the "any map" row). Null when the page
 * has no counts, so the row shows neither a number nor a dimmed map.
 * @param {Map<string, number> | Record<string, number> | null | undefined} counts
 * @param {string} code
 * @returns {number | null}
 */
export function mapCountOf(counts, code) {
  if (!counts) return null;
  const key = String(code ?? '');
  if (counts instanceof Map) return counts.has(key) || key ? Number(counts.get(key)) || 0 : null;
  return key in counts || key ? Number(counts[key]) || 0 : null;
}

/** A map row's count at its right ("42x"); none for zero, where the row dims instead. */
export function mapCountHtml(counts, code) {
  const n = mapCountOf(counts, code);
  return n ? `<span class="ds-map-count">${n}x</span>` : '';
}

/** ' is-empty' for a map row the counts say has nothing behind it. */
export function mapEmptyClass(counts, code) {
  return mapCountOf(counts, code) === 0 ? ' is-empty' : '';
}

/**
 * A single-pick map menu: the Demo Manager's rows (logo and name) in a
 * <details>, driving a hidden input. The input carries `inputAttrs`, and a pick
 * sets its value and fires a bubbling `change` from it, so a panel that used to
 * listen for `change` on a <select data-map> keeps its wiring as it was.
 * Call bindMapMenus(root) once on a container that outlives its re-renders.
 *
 * @param {{ value?: string, maps: Array<{ code: string, name: string, logo?: string }>,
 *   inputAttrs?: string, placeholder?: string, cls?: string, clearLabel?: string,
 *   counts?: Map<string, number> | Record<string, number> | null }} o
 *   clearLabel adds a first row that picks no map (value '').
 *   counts puts each map's number at its row's right and dims the maps with
 *   none (mapCountOf); key '' is the clear row's.
 */
/**
 * Page arrows round the page number: first, previous, "3 / 9", next, last.
 *
 * Icon circles and a bare number, no boxes. `attr` is the data attribute the
 * buttons carry (data-page="4"); `inputAttrs`, when given, makes the current
 * page an editable number with those attributes.
 *
 * @param {{ page: number, pages: number, attr?: string, inputAttrs?: string }} opts
 */
export function pagerNavHtml({ page, pages, attr = 'data-page', inputAttrs = '' }) {
  const btn = (to, name, label, off) =>
    `<button type="button" class="ds-pager-btn" ${attr}="${to}" title="${label}" aria-label="${label}"${
      off ? ' disabled' : ''
    }>${icon(name, { size: 20 })}</button>`;
  const digits = String(pages).length;
  const current = inputAttrs
    ? `<input class="ds-pager-input" type="number" inputmode="numeric" min="1" max="${pages}" step="1" value="${page}" style="width:${digits + 1.4}ch" ${inputAttrs} aria-label="Page number" title="Go to page" />`
    : `<span class="ds-pager-current">${page}</span>`;
  return `<div class="ds-pager-nav">${btn(1, 'first-page', 'First page', page <= 1)}${btn(
    page - 1,
    'chevron-left',
    'Previous page',
    page <= 1
  )}<span class="ds-pager-page">${current}<span class="ds-pager-of">/ ${pages}</span></span>${btn(
    page + 1,
    'chevron-right',
    'Next page',
    page >= pages
  )}${btn(pages, 'last-page', 'Last page', page >= pages)}</div>`;
}

export function mapMenuHtml({ value = '', maps, inputAttrs = 'data-map', placeholder = 'Map', cls = '', clearLabel = '', counts = null }) {
  const current = String(value || '');
  const hit = maps.find((m) => m.code === current);
  const clearRow = clearLabel
    ? `<button type="button" class="st-buy-opt st-map-opt${current ? '' : ' active'}${mapEmptyClass(counts, '')}" data-map-value="">${icon('map', { size: 18, cls: 'mb-icon' })}<span>${esc(clearLabel)}</span>${mapCountHtml(counts, '')}</button>`
    : '';
  const rows = clearRow + maps
    .map(
      (m) =>
        `<button type="button" class="st-buy-opt st-map-opt${m.code === current ? ' active' : ''}${mapEmptyClass(counts, m.code)}" data-map-value="${esc(
          m.code
        )}">${
          m.logo ? `<img class="rp-check-map" src="${esc(m.logo)}" alt="" width="20" height="20" draggable="false" />` : ''
        }<span>${esc(m.name)}</span>${mapCountHtml(counts, m.code)}</button>`
    )
    .join('');
  const summaryLogo = hit?.logo
    ? `<img class="rp-check-map" src="${esc(hit.logo)}" alt="" width="20" height="20" draggable="false" />`
    : icon('map', { size: 18, cls: 'mb-icon' });
  return `<details class="st-round-multi st-map-dd ds-map-menu${cls ? ` ${cls}` : ''}">
    <summary class="site-select st-round-select" aria-label="${esc(placeholder)}"><span class="mb-summary">${summaryLogo}<span class="mb-label">${esc(
      hit ? hit.name : placeholder
    )}</span></span></summary>
    <div class="st-round-menu st-map-menu" role="listbox" aria-label="${esc(placeholder)}">${rows}</div>
    <input type="hidden" ${inputAttrs} value="${esc(current)}" />
  </details>`;
}

/** Wire every mapMenuHtml menu under `root` (delegated; safe across re-renders). */
export function bindMapMenus(root) {
  if (!root || root.__dsMapMenus) return;
  root.__dsMapMenus = true;
  root.addEventListener(
    'toggle',
    (e) => {
      const d = e.target;
      if (!(d instanceof HTMLDetailsElement) || !d.classList.contains('ds-map-menu') || !d.open) return;
      placeFixedMenu(d);
    },
    true
  );
  root.addEventListener('click', (e) => {
    const pick = e.target.closest?.('[data-map-value]');
    if (!pick || !root.contains(pick)) return;
    const d = pick.closest('details.ds-map-menu');
    const input = d?.querySelector('input[type="hidden"]');
    if (!input) return;
    d.removeAttribute('open');
    if (input.value === pick.dataset.mapValue) return;
    input.value = pick.dataset.mapValue;
    input.setAttribute('value', input.value);
    // Repaint the closed label for pages that do not re-render on change.
    for (const row of d.querySelectorAll('[data-map-value]')) row.classList.toggle('active', row === pick);
    const sum = d.querySelector('.mb-summary');
    if (sum) {
      const logo = pick.querySelector('img');
      const name = input.value
        ? (pick.querySelector('span:not(.ds-map-count)')?.textContent || pick.textContent).trim()
        : d.querySelector('summary')?.getAttribute('aria-label') || '';
      sum.innerHTML = `${logo ? logo.outerHTML : icon('map', { size: 18, cls: 'mb-icon' })}<span class="mb-label">${esc(name)}</span>`;
    }
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  document.addEventListener('pointerdown', (e) => {
    for (const d of root.querySelectorAll('details.ds-map-menu[open]')) {
      if (!d.contains(e.target)) d.removeAttribute('open');
    }
  });
}
