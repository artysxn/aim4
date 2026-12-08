// ---------------------------------------------------------------------------
// The Teams and Players panels' steps as drop-downs: which matches, which
// categories, the extras. The filter column's look: a field with an icon and
// a count, a menu of rows, a check on the picked ones (no tick boxes).
//
// `data-dd` names a menu so the panel can open it again after a re-render:
// every pick repaints the panel, and a menu that shut on each tick would be
// useless for picking several (libraryBrowser.js setDetailBody does that).
//
// Callers escape what they pass in.
// ---------------------------------------------------------------------------

import { mbSummary } from '../../icons/menubuttons.js';
import { icon } from '../../ui/icons.js';

/**
 * @param {{ key: string, kind: string, label: string, count?: string, rows: string }} o
 *   `kind` is the leading icon, `count` the figure at the field's right.
 */
export function stepMenuHtml({ key, kind, label, count = '', rows }) {
  return `<details class="st-round-multi as-dd" data-dd="${key}">
    <summary class="site-select st-round-select">${mbSummary(kind, label)}${
      count ? `<span class="as-dd-count">${count}</span>` : ''
    }</summary>
    <div class="st-round-menu as-dd-menu" role="group" aria-label="${label}">${rows}</div>
  </details>`;
}

/**
 * One row: the label, an optional figure on the right, a check when picked.
 * @param {{ attrs: string, checked: boolean, label: string, meta?: string, title?: string, all?: boolean }} o
 *   `all` is the "All" row that picks or clears the whole menu.
 */
export function stepOptionHtml({ attrs, checked, label, meta = '', title = '', all = false }) {
  return `<label class="st-round-opt as-dd-opt${all ? ' as-dd-all' : ''}"${title ? ` title="${title}"` : ''}>
    <input type="checkbox" ${attrs} ${checked ? 'checked' : ''} />
    <span class="as-dd-label">${label}</span>${meta ? `<span class="as-dd-meta">${meta}</span>` : ''}${icon('check', {
      size: 16,
      cls: 'as-dd-tick'
    })}
  </label>`;
}

/**
 * A pick-one menu in the same look: the picked row has the check, a hidden
 * input carries `attrs` and the value, and a pick fires a bubbling `change`
 * from it (libraryBrowser.js wires `[data-pick]` rows), so a panel's
 * `change` handlers read `t.value` as they did from a <select>.
 * @param {{ key: string, kind: string, attrs: string, value: string,
 *   options: Array<{ value: string, label: string }>, label: string, disabled?: boolean }} o
 *   `label` names the menu for screen readers; values and labels come escaped.
 */
export function stepPickHtml({ key, kind, attrs, value, options, label, disabled = false }) {
  const hit = options.find((op) => op.value === value) || options[0];
  const rows = options
    .map(
      (op) => `<button type="button" class="st-round-opt as-dd-opt as-dd-pick${op === hit ? ' is-on' : ''}" data-pick="${op.value}">
        <span class="as-dd-label">${op.label}</span>${icon('check', { size: 16, cls: 'as-dd-tick' })}
      </button>`
    )
    .join('');
  return `<details class="st-round-multi as-dd as-dd-single" data-dd="${key}" data-pick-menu${disabled ? ' data-disabled' : ''}>
    <summary class="site-select st-round-select" aria-label="${label}">${mbSummary(kind, hit ? hit.label : label)}</summary>
    <div class="st-round-menu as-dd-menu" role="listbox" aria-label="${label}">${rows}</div>
    <input type="hidden" ${attrs} value="${hit ? hit.value : ''}" />
  </details>`;
}
