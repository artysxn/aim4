// ---------------------------------------------------------------------------
// site/mapPracticeView.js
// Map Practice: the front door to the 3D map explorer. One column per map on
// the roster; opening one navigates to /<slug>, which is a separate document
// (cs3d.html) rather than a view in this shell — the explorer owns the whole
// window, its own pointer lock and its own WebGPU context, so it is a real
// navigation and not a data-nav swap.
//
// Map practice is a paid feature, so the list is locked rather than hidden: the
// cards are what somebody upgrades for. The explorer document carries the same
// check at its own entry point, because a card that cannot be clicked is not a
// gate on a URL anyone can type.
// ---------------------------------------------------------------------------

import { CS3D_MAPS } from '../../shared/cs3d/maps.js';
import { getEntitlements } from '../lib/entitlements.js';
import { lock } from './upgradeGate.js';
import { CAP } from '../../shared/entitlements/keys.js';
import { PLAN_NAMES } from '../../shared/entitlements/catalogue.js';
import { icon as dsIcon } from '../ui/icons.js';

/** The explorer answers to /de_<name> for every map; bare /<slug> is opt-out. */
function hrefFor(map) {
  return map.bareRoute === false ? `/de_${map.slug}` : `/${map.slug}`;
}

export function initMapPracticeView({ escapeHtml }) {
  const listEl = document.getElementById('map-practice-list');
  if (!listEl) return { onShow() {}, onHide() {} };

  let painted = false;
  /** The column that is open (widened). Set from real pointer movement only. */
  let activeCol = null;

  function setActive(col) {
    if (col === activeCol) return;
    activeCol?.classList.remove('is-active');
    activeCol = col;
    activeCol?.classList.add('is-active');
    listEl.classList.toggle('has-active', Boolean(activeCol));
  }

  // Columns change width as one opens, so the edge under a still or slightly
  // shaking pointer moves. :hover would flip back and forth there. Instead the
  // open column only changes on real pointer movement, and only once the
  // pointer is a few pixels inside the next column.
  const EDGE_SLACK = 14;
  listEl.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return;
    const col = e.target.closest?.('.mp-col');
    if (!col || col === activeCol) return;
    if (activeCol) {
      const r = col.getBoundingClientRect();
      if (e.clientX < r.left + EDGE_SLACK || e.clientX > r.right - EDGE_SLACK) return;
    }
    setActive(col);
  });
  listEl.addEventListener('pointerleave', () => setActive(null));
  listEl.addEventListener('focusin', (e) => setActive(e.target.closest?.('.mp-col') || null));
  listEl.addEventListener('focusout', (e) => {
    if (!listEl.contains(e.relatedTarget)) setActive(null);
  });
  /** Undoes the lock from the last visit, or null when the list was open. */
  let unlock = null;

  function render() {
    // One tall column per map: its loading shot behind, logo and name at the
    // bottom. The column under the pointer widens, brightens and shows Play.
    listEl.innerHTML = CS3D_MAPS.map((m) => {
      const href = escapeHtml(hrefFor(m));
      const name = escapeHtml(m.name);
      const shot = `/maps/loading/${encodeURIComponent(m.slug)}.jpg`;
      return `<a class="mp-col" href="${href}" aria-label="${name}" style="--mp-shot:url('${shot}')">
        <span class="mp-col-bg" aria-hidden="true"></span>
        <span class="mp-col-body">
          <img class="mp-col-logo" src="/maps/icons/${escapeHtml(m.file)}.png" alt="" width="72" height="72" draggable="false" />
          <span class="mp-col-name">${name}</span>
          <span class="mp-col-play">${dsIcon('play-circle', { size: 20 })}<span>Play</span></span>
        </span>
      </a>`;
    }).join('');
  }

  /**
   * Dim the list and put the upgrade prompt under it, or take both away again.
   *
   * Re-entrant on purpose: it runs once on show against whatever /api/me has
   * already said, and again when a late answer arrives, so a paying account
   * that opened the page on a cold load does not sit behind a lock.
   */
  function applyGate() {
    unlock?.();
    unlock = null;
    const ents = getEntitlements();
    if (ents?.can(CAP.AIM_MAP_PRACTICE)) return;
    const tier = ents?.requiredPlan(CAP.AIM_MAP_PRACTICE) || null;
    const label = ents?.label(CAP.AIM_MAP_PRACTICE) || 'Map practice';
    unlock = lock(listEl, {
      message: tier
        ? `${label} is available on ${PLAN_NAMES[tier] || tier}.`
        : `${label} is not available.`,
      requiredTier: tier
    });
  }

  return {
    onShow() {
      // The roster is a compile-time constant, so one paint is enough.
      if (!painted) {
        painted = true;
        render();
      }
      setActive(null);
      applyGate();
      void getEntitlements()
        ?.ready()
        .then(() => applyGate());
    },
    onHide() {}
  };
}
