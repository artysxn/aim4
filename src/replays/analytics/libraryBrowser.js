// ---------------------------------------------------------------------------
// The Teams and Players chapters' library browser.
//
//   filters | every team (or player) in the library | the picked one
//
// A row is the Demo Manager's crest, the name, one cell per map (the seven
// maps, alphabetical) with the maps played there, "N total" and the overall
// win rate. Hovering a map cell lists those games: who, the score, won or
// lost. Picking a row slides the filters out to the left and a panel in on
// the right with that team's maps as cards; a card picks the map, and the
// chapter's own steps (matches, categories, document) follow under them.
//
// Players add a rating next to the name. With a map filter on, a player's
// row is that map's figures instead of the seven cells: rating, T role and
// rating, CT role and rating, opening duel win rate and attempts, matches,
// win rate, and the role filters offer
// that map's positions. The chapter supplies those figures (statsOf) and
// fetches a map's when the filter asks for it (onMapFilter).
//
// The browser owns the list, the filters and the panel's top; the chapter
// owns what a team or a player is (setEntities) and the steps under the maps
// (setDetailBody). The whole thing is as high as what is left of the window,
// and the list, the filters and the panel each scroll on their own.
// ---------------------------------------------------------------------------

import { fetchVrsRanks } from '../api.js';
import { MAPS, mapIcon } from '../shared/roundId.js';
import { getVrsRankTable, parseRankSpec, rankInSpec, rankOfName } from '../shared/vrsRanks.js';
import { mbIcon, mbSummary, mbWrap } from '../../icons/menubuttons.js';
import { bindMapMenus, mapMenuHtml, placeFixedMenu } from '../../ui/controls.js';
import { crestHtml, teamCrestKey } from '../../ui/crest.js';

/** The seven maps, alphabetical by name: one cell each. */
export const LIB_MAPS = Object.keys(MAPS).sort((a, b) => MAPS[a].name.localeCompare(MAPS[b].name));

/** Rows go in a batch at a time as the list scrolls. */
const BATCH = 100;
const REFILL_AT = 600;
/** Games listed in a map's hover card before "+N more". */
const TIP_ROWS = 12;

const DAY_MS = 86_400_000;
const PERIOD_DAYS = { '30d': 30, '3m': 91, '6m': 182, '1y': 365 };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * @typedef {{ demoId: string, map: string, when: number, opp: string,
 *   own: number|null, oppScore: number|null, won: boolean|null }} LibGame
 * @typedef {{ key: string, name: string, rankName: string, games: LibGame[] }} LibEntity
 * @typedef {{ rating: number|null, ratingT: number|null, ratingCT: number|null,
 *   roleT: string, roleCT: string, opkRate?: number|null, opatt?: number|null }} LibStats
 *   one player's figures, all maps or one; opkRate is the opening duel win
 *   rate in percent (null without a duel), opatt opening duels per round
 * @typedef {{ n: number, w: number, d: number }} Tally  maps, wins, maps with a result
 */

/**
 * One side's game out of a catalogue demo. The score is the catalogue's
 * (s1 / s2, rounds won by team1 / team2); without one, a stats payload's
 * `winner` still says who won. A draw or a missing result is `won: null` and
 * stays out of the win rate.
 * @param {object} demo
 * @param {1|2} side
 * @returns {LibGame}
 */
export function gameFor(demo, side) {
  const s1 = Number.isFinite(demo?.s1) ? demo.s1 : null;
  const s2 = Number.isFinite(demo?.s2) ? demo.s2 : null;
  const own = side === 1 ? s1 : s2;
  const opp = side === 1 ? s2 : s1;
  let won = null;
  if (own !== null && opp !== null) {
    if (own !== opp) won = own > opp;
  } else if (demo?.winner === 1 || demo?.winner === 2) {
    won = demo.winner === side;
  }
  const oppName = side === 1 ? demo?.name2 || demo?.t2 : demo?.name1 || demo?.t1;
  return {
    demoId: String(demo?.id || ''),
    map: demo?.map || '',
    when: Number(demo?.uploadedAt) || 0,
    opp: String(oppName || '').trim() || 'Unknown',
    own,
    oppScore: opp,
    won
  };
}

function tally() {
  return { n: 0, w: 0, d: 0 };
}

function winRate(t) {
  return t && t.d ? `${Math.round((t.w / t.d) * 100)}%` : '-';
}

function shortDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

function mapShot(code) {
  const name = MAPS[code]?.name;
  return name ? `/maps/loading/${encodeURIComponent(name.toLowerCase())}.jpg` : '';
}

/** "1 map", "42 maps". */
function mapsWord(n) {
  return `${n.toLocaleString()} ${n === 1 ? 'map' : 'maps'}`;
}

/**
 * The rating filter: "1.1" is 1.1 and up, "0.9-1.1" a range. Null when empty
 * or unreadable, so a half-typed value filters nothing.
 * @param {string} raw
 * @returns {{ min: number, max: number } | null}
 */
export function parseRatingSpec(raw) {
  const s = String(raw || '').trim().replace(/,/g, '.');
  if (!s) return null;
  const range = /^(\d*\.?\d+)\s*-\s*(\d*\.?\d+)$/.exec(s);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    return Number.isFinite(a) && Number.isFinite(b) ? { min: Math.min(a, b), max: Math.max(a, b) } : null;
  }
  const n = Number(s);
  return /^\d*\.?\d+$/.test(s) && Number.isFinite(n) ? { min: n, max: Infinity } : null;
}

/** "9W - 2L"; draws and games without a result count in neither. */
function recordText(t) {
  return t.d ? `${t.w}W - ${t.d - t.w}L` : '-';
}

function ratingText(v) {
  return Number.isFinite(v) ? v.toFixed(2) : '-';
}

function pctText(v) {
  return Number.isFinite(v) ? `${Math.round(v)}%` : '-';
}

/**
 * @param {{
 *   escapeHtml: (s: string) => string,
 *   kind: 'team' | 'player',
 *   nameLabel: string,
 *   searchInputHtml: string,
 *   emptyHtml: string,
 *   crest: (entity: LibEntity) => string,
 *   onSelect: (key: string) => void,
 *   onMap: (code: string) => void,
 *   onPeriod?: () => void,
 *   rating?: boolean,
 *   roleOptions?: ((side: 'T'|'CT', map: string) => string[]) | null,
 *   statsOf?: ((key: string, map: string) => LibStats | null) | null,
 *   onMapFilter?: (map: string) => void
 * }} o  `rating` is the players' list: the rating column and filter, and the
 *   one-map columns under a map filter. `roleOptions` adds the T and CT role
 *   filters ('' map = every map). `statsOf` answers null until a map's
 *   figures arrive; call statsChanged() then.
 */
export function createLibraryBrowser(o) {
  const { escapeHtml } = o;
  const el = document.createElement('div');
  el.className = 'lib';
  el.dataset.kind = o.kind;
  if (o.rating) el.classList.add('has-rating');
  el.innerHTML = `
    <aside class="lib-filters"><div class="lib-filters-inner rp-filters"></div></aside>
    <section class="lib-main">
      <div class="lib-rows">
        <div class="lib-cols"></div>
        <div class="lib-rows-list" role="list"></div>
      </div>
    </section>
    <aside class="lib-detail"><div class="lib-detail-inner">
      <div class="lib-detail-top"></div>
      <div class="lib-detail-body"></div>
    </div></aside>`;

  const filtersEl = el.querySelector('.lib-filters-inner');
  const scrollEl = el.querySelector('.lib-rows');
  const colsEl = el.querySelector('.lib-cols');
  const listEl = el.querySelector('.lib-rows-list');
  const detailEl = el.querySelector('.lib-detail-inner');
  const detailTopEl = el.querySelector('.lib-detail-top');
  const detailBodyEl = el.querySelector('.lib-detail-body');

  const tipEl = document.createElement('div');
  tipEl.className = 'lib-tip';
  tipEl.hidden = true;
  document.body.appendChild(tipEl);

  /** Players under a map filter: that map's figures instead of the cells. */
  function mapCols() {
    return Boolean(o.rating && f.map);
  }

  /** @returns {LibStats | null} */
  function statOf(key, map = f.map) {
    return o.statsOf?.(key, map) || null;
  }

  const EMPTY_FILTERS = { q: '', map: '', period: '', rank: '', min: '', roleT: '', roleCT: '', rating: '' };
  const f = { ...EMPTY_FILTERS };
  /** @type {LibEntity[]} */
  let entities = [];
  /** @type {Map<string, LibEntity>} */
  let byKey = new Map();
  /** key → { all: Tally, per: Map<code, Tally> } over the period in force */
  let tallies = new Map();
  /** The filtered, sorted rows and how many are on the page. */
  let rows = [];
  let shown = 0;
  let selectedKey = '';
  let selectedMap = '';
  /** A repaint reopening a step menu is not the reader opening it. */
  let reopenQuietUntil = 0;

  // ---- numbers -------------------------------------------------------------

  /** Earliest timestamp the period lets in; 0 = any time. */
  function periodFrom() {
    const days = PERIOD_DAYS[f.period];
    return days ? Date.now() - days * DAY_MS : 0;
  }

  function inPeriod(g, from) {
    return !from || g.when >= from;
  }

  function recount() {
    const from = periodFrom();
    tallies = new Map();
    for (const e of entities) {
      const all = tally();
      const per = new Map(LIB_MAPS.map((c) => [c, tally()]));
      for (const g of e.games) {
        if (!inPeriod(g, from)) continue;
        all.n += 1;
        let t = per.get(g.map);
        if (!t) {
          t = tally();
          per.set(g.map, t);
        }
        t.n += 1;
        if (g.won !== null) {
          all.d += 1;
          t.d += 1;
          if (g.won) {
            all.w += 1;
            t.w += 1;
          }
        }
      }
      tallies.set(e.key, { all, per });
    }
  }

  function tallyOf(key, code = '') {
    const t = tallies.get(key);
    if (!t) return tally();
    return code ? t.per.get(code) || tally() : t.all;
  }

  // ---- sorting ---------------------------------------------------------------
  //
  // Any column header sorts; the same header again turns the order round.
  // Without one the list is most maps first (on the filtered map, when there
  // is one). Rows without the figure (no rating yet, no opening duel) go last
  // either way.

  let sortKey = '';
  /** 1 ascending, -1 descending */
  let sortDir = -1;
  const TEXT_SORT = new Set(['name', 'roleT', 'roleCT']);

  /** The sort keys of the columns on the page. */
  function sortKeys() {
    if (mapCols()) return ['name', 'rating', 'roleT', 'ratingT', 'roleCT', 'ratingCT', 'opkRate', 'opatt', 'matches', 'wr'];
    return ['name', ...(o.rating ? ['rating'] : []), ...LIB_MAPS, 'total', 'wr'];
  }

  function finiteOrNull(v) {
    return Number.isFinite(v) ? v : null;
  }

  /** What a row sorts by under `key`; null sorts last. */
  function sortValue(e, key) {
    switch (key) {
      case 'name':
        return e.name.toLowerCase();
      case 'rating':
        return finiteOrNull(statOf(e.key, mapCols() ? f.map : '')?.rating);
      case 'ratingT':
      case 'ratingCT':
      case 'opkRate':
      case 'opatt':
        return finiteOrNull(statOf(e.key)?.[key]);
      case 'roleT':
      case 'roleCT':
        return statOf(e.key)?.[key]?.toLowerCase() || null;
      case 'total':
        return tallyOf(e.key).n;
      case 'matches':
        return tallyOf(e.key, f.map).n;
      case 'wr': {
        const t = tallyOf(e.key, mapCols() ? f.map : '');
        return t.d ? t.w / t.d : null;
      }
      default:
        return MAPS[key] ? tallyOf(e.key, key).n : null;
    }
  }

  /** The filters applied, sorted. */
  function filteredRows() {
    const q = f.q.trim().toLowerCase();
    // The ladder loads on the first rank typed; until it lands the rank
    // filter waits rather than reading every team as unranked.
    const table = getVrsRankTable();
    const spec = table ? parseRankSpec(f.rank) : null;
    const min = Math.max(0, Math.floor(Number(f.min) || 0));
    const rating = o.rating ? parseRatingSpec(f.rating) : null;
    const out = [];
    for (const e of entities) {
      const count = tallyOf(e.key, f.map).n;
      if (!count) continue;
      if (min && count < min) continue;
      if (q && !e.name.toLowerCase().includes(q) && !e.key.toLowerCase().includes(q)) continue;
      if (spec && !rankInSpec(rankOfName(e.rankName, table), spec)) continue;
      if (f.roleT || f.roleCT || rating) {
        const st = statOf(e.key);
        if (f.roleT && st?.roleT !== f.roleT) continue;
        if (f.roleCT && st?.roleCT !== f.roleCT) continue;
        if (rating && !(Number.isFinite(st?.rating) && st.rating >= rating.min && st.rating <= rating.max)) continue;
      }
      out.push({ e, count });
    }
    const byCount = (a, b) =>
      b.count - a.count || tallyOf(b.e.key).n - tallyOf(a.e.key).n || a.e.name.localeCompare(b.e.name);
    if (sortKey && sortKeys().includes(sortKey)) {
      for (const r of out) r.v = sortValue(r.e, sortKey);
      out.sort((a, b) => {
        if (a.v === null) return b.v === null ? byCount(a, b) : 1;
        if (b.v === null) return -1;
        const c = typeof a.v === 'string' ? a.v.localeCompare(b.v) : a.v - b.v;
        return c ? c * sortDir : byCount(a, b);
      });
    } else {
      out.sort(byCount);
    }
    return out.map((r) => r.e);
  }

  // ---- markup --------------------------------------------------------------

  function mapLogo(code, cls, size = 18) {
    const src = mapIcon(code);
    return src
      ? `<img class="${cls}" src="${escapeHtml(src)}" alt="" width="${size}" height="${size}" loading="lazy" draggable="false" />`
      : `<span class="${cls}"></span>`;
  }

  /** A column header: a button that sorts by it, marked when it does. */
  function sortHead(key, label, cls) {
    const on = sortKey === key;
    return `<button type="button" class="lib-sort ${cls}${on ? ` is-sorted${sortDir > 0 ? ' is-asc' : ''}` : ''}" data-lib-sort="${key}">${escapeHtml(
      label
    )}</button>`;
  }

  function colsHtml() {
    const name = `<span></span>${sortHead('name', o.nameLabel, 'lib-col-name')}`;
    const rating = o.rating ? sortHead('rating', 'Rating', 'lib-col-num') : '';
    if (mapCols()) {
      // Each side's role and rating, and the two opening figures, read as
      // pairs: one cell each, close inside, apart from the next.
      const pair = (cls, a, b) => `<span class="lib-pair ${cls}">${sortHead(a[0], a[1], 'lib-col-num')}${sortHead(b[0], b[1], 'lib-col-num')}</span>`;
      return `${name}${rating}${pair('is-side', ['roleT', 'T Role'], ['ratingT', 'T Rating'])}${pair('is-side', [
        'roleCT',
        'CT Role'
      ], ['ratingCT', 'CT Rating'])}${pair('is-open', ['opkRate', 'Opening WR'], ['opatt', 'Opening Att'])}${sortHead(
        'matches',
        'Matches',
        'lib-col-num'
      )}${sortHead('wr', 'Win rate', 'lib-col-num')}`;
    }
    return `${name}${rating}${LIB_MAPS.map((code) => sortHead(code, MAPS[code].name, 'lib-col-map')).join('')}${sortHead(
      'total',
      'Total',
      'lib-col-wr'
    )}${sortHead('wr', 'Win rate', 'lib-col-wr')}`;
  }

  function paintCols() {
    el.classList.toggle('is-map-cols', mapCols());
    colsEl.innerHTML = colsHtml();
  }

  function roleText(v) {
    return v ? escapeHtml(v) : '-';
  }

  /** A player's row on the filtered map: its figures, its games, its win rate. */
  function mapRowHtml(e) {
    const st = statOf(e.key);
    const t = tallyOf(e.key, f.map);
    return `<button type="button" class="lib-row${e.key === selectedKey ? ' is-selected' : ''}" data-lib-row="${escapeHtml(
      e.key
    )}" role="listitem">${o.crest(e)}<span class="lib-name">${escapeHtml(e.name)}</span><span class="lib-rating">${ratingText(
      st?.rating
    )}</span><span class="lib-pair is-side"><span class="lib-role">${roleText(st?.roleT)}</span><span class="lib-rating is-side">${ratingText(
      st?.ratingT
    )}</span></span><span class="lib-pair is-side"><span class="lib-role">${roleText(
      st?.roleCT
    )}</span><span class="lib-rating is-side">${ratingText(
      st?.ratingCT
    )}</span></span><span class="lib-pair is-open"><span class="lib-rating is-side">${pctText(
      st?.opkRate
    )}</span><span class="lib-rating is-side">${
      Number.isFinite(st?.opatt) ? st.opatt.toFixed(2) : '-'
    }</span></span><span class="lib-cell" data-lib-tip-map="${f.map}">${mapLogo(f.map, 'lib-cell-logo')}<span class="lib-cell-n">${
      t.n
    }</span></span><span class="lib-wr">${winRate(t)}</span></button>`;
  }

  function rowHtml(e) {
    if (mapCols()) return mapRowHtml(e);
    const t = tallies.get(e.key);
    const cells = LIB_MAPS.map((code) => {
      const n = t?.per.get(code)?.n || 0;
      return `<span class="lib-cell${n ? '' : ' is-empty'}${f.map === code ? ' is-focus' : ''}" data-lib-tip-map="${code}">${mapLogo(
        code,
        'lib-cell-logo'
      )}<span class="lib-cell-n">${n || '-'}</span></span>`;
    }).join('');
    const all = t?.all || tally();
    return `<button type="button" class="lib-row${e.key === selectedKey ? ' is-selected' : ''}" data-lib-row="${escapeHtml(
      e.key
    )}" role="listitem">${o.crest(e)}<span class="lib-name">${escapeHtml(e.name)}</span>${
      o.rating ? `<span class="lib-rating">${ratingText(statOf(e.key, '')?.rating)}</span>` : ''
    }${cells}<span class="lib-total">${totalLabel(all.n)}</span><span class="lib-wr">${winRate(all)}</span></button>`;
  }

  function totalLabel(n) {
    return `${n.toLocaleString()} total`;
  }

  /**
   * A filter that picks one: the Database's buy-menu look, floating like the
   * map menu beside it, icon red once something other than the first row is
   * picked. `options` values and labels come escaped.
   */
  function filterPickHtml({ kind, attrs, value, placeholder, options }) {
    const all = [{ value: '', label: placeholder }, ...options];
    const hit = all.find((op) => op.value === value) || all[0];
    const rows = all
      .map(
        (op) =>
          `<button type="button" class="st-buy-opt${op === hit ? ' active' : ''}" data-pick="${op.value}" data-value="${op.value}">${op.label}</button>`
      )
      .join('');
    return `<details class="st-round-multi st-buy-dd lib-pick" data-pick-menu>
      <summary class="site-select st-round-select" aria-label="${placeholder}">${mbSummary(kind, hit.label)}</summary>
      <div class="st-round-menu st-buy-menu" role="listbox" aria-label="${placeholder}">${rows}</div>
      <input type="hidden" ${attrs} value="${hit.value}" />
    </details>`;
  }

  function filtersHtml() {
    const maps = LIB_MAPS.map((code) => ({ code, name: MAPS[code].name, logo: mapIcon(code) }));
    return `
      <div class="rp-filters-head">
        <h2 class="rp-filters-title">${mbIcon('filter', 18)}<span>Filters</span></h2>
        <button type="button" class="rp-filters-clear" data-lib-clear aria-label="Clear filters">${mbIcon(
          'filter-off'
        )}<span>Clear</span></button>
      </div>
      <div class="rp-fbox">${mbWrap('search', o.searchInputHtml)}</div>
      <div class="rp-fbox">
        ${mapMenuHtml({
          value: f.map,
          maps,
          inputAttrs: 'data-lib-map-filter',
          placeholder: 'Map',
          clearLabel: 'All maps'
        })}
        ${filterPickHtml({
          kind: 'calendar',
          attrs: 'data-lib-period',
          value: f.period,
          placeholder: 'Any time',
          options: [
            { value: '30d', label: 'Last 30 days' },
            { value: '3m', label: 'Last 3 months' },
            { value: '6m', label: 'Last 6 months' },
            { value: '1y', label: 'Last year' }
          ]
        })}
      </div>
      <div class="rp-fbox">
        ${mbWrap(
          'rank',
          `<input type="text" class="site-input" data-lib-rank inputmode="numeric" autocomplete="off" spellcheck="false"
            placeholder="Rank" aria-label="Rank" title="VRS rank: 20 for the top 20, 10-50 for a range" />`
        )}
        ${mbWrap(
          'matches',
          `<input type="text" class="site-input" data-lib-min inputmode="numeric" autocomplete="off" spellcheck="false"
            placeholder="Min maps" aria-label="Min maps" />`
        )}
      </div>${playerFiltersHtml()}`;
  }

  /** Players only: the role on each side (the map's positions under a map
   *  filter) and the rating. */
  function playerFiltersHtml() {
    if (!o.roleOptions && !o.rating) return '';
    const roleSelect = (side, label) =>
      filterPickHtml({
        kind: 'team-positions',
        attrs: `data-lib-role="${side}"`,
        value: escapeHtml(side === 'T' ? f.roleT : f.roleCT),
        placeholder: label,
        options: (o.roleOptions?.(side, f.map) || []).map((r) => ({ value: escapeHtml(r), label: escapeHtml(r) }))
      });
    const roles = o.roleOptions ? `${roleSelect('T', 'T Role')}${roleSelect('CT', 'CT Role')}` : '';
    const rating = o.rating
      ? mbWrap(
          'performance',
          `<input type="text" class="site-input" data-lib-rating inputmode="decimal" autocomplete="off" spellcheck="false"
            placeholder="Rating" aria-label="Rating" title="1.1 for 1.10 and up, 0.9-1.1 for a range" />`
        )
      : '';
    return `<div class="rp-fbox">${roles}${rating}</div>`;
  }

  function paintFilters() {
    filtersEl.innerHTML = filtersHtml();
    const search = filtersEl.querySelector('input[type="search"]');
    if (search) search.value = f.q;
    const rank = filtersEl.querySelector('[data-lib-rank]');
    if (rank) rank.value = f.rank;
    const min = filtersEl.querySelector('[data-lib-min]');
    if (min) min.value = f.min;
    const rating = filtersEl.querySelector('[data-lib-rating]');
    if (rating) rating.value = f.rating;
  }

  function detailTopHtml() {
    const e = byKey.get(selectedKey);
    if (!e) return '';
    const all = tallyOf(e.key);
    // Played maps first, then the rest greyed; each group alphabetical.
    const played = LIB_MAPS.filter((code) => tallyOf(e.key, code).n);
    const unplayed = LIB_MAPS.filter((code) => !tallyOf(e.key, code).n);
    const cards = [...played, ...unplayed].map((code) => {
      const t = tallyOf(e.key, code);
      const on = code === selectedMap;
      // The games list opens on the count only: over the whole card it
      // covered the cards under it while the pointer crossed them.
      return `<button type="button" class="lib-map-card${on ? ' is-active' : ''}${t.n ? '' : ' is-empty'}" data-lib-map="${code}"${
        t.n ? '' : ' disabled'
      } aria-pressed="${on ? 'true' : 'false'}" style="--shot:url('${escapeHtml(mapShot(code))}')">
        ${mapLogo(code, 'lib-map-logo', 36)}
        <span class="lib-map-text"><span class="lib-map-name">${escapeHtml(MAPS[code].name)}</span>${
          t.n ? `<span class="lib-map-record">${recordText(t)}</span>` : ''
        }</span><span class="lib-map-count"${t.n ? ` data-lib-tip-map="${code}"` : ''}>${t.n ? `${t.n}x` : ''}</span>
      </button>`;
    }).join('');
    return `<header class="lib-detail-head">
        ${o.crest(e)}
        <div class="lib-detail-title">
          <h3>${escapeHtml(e.name)}</h3>
          <p>${totalLabel(all.n)} · ${winRate(all)}${
            o.rating && Number.isFinite(statOf(e.key, '')?.rating) ? ` · ${ratingText(statOf(e.key, '').rating)}` : ''
          }</p>
        </div>
        <button type="button" class="lib-detail-close" data-lib-close aria-label="Close">${mbIcon('close', 18)}</button>
      </header>
      <div class="lib-maps">${cards}</div>`;
  }

  // ---- list ----------------------------------------------------------------

  function appendBatch() {
    if (shown >= rows.length) return;
    const next = rows.slice(shown, shown + BATCH);
    shown += next.length;
    listEl.insertAdjacentHTML('beforeend', next.map(rowHtml).join(''));
  }

  function topUp() {
    if (!el.isConnected || !el.getClientRects().length) return;
    let guard = 50;
    while (guard-- > 0 && shown < rows.length && scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - REFILL_AT) {
      appendBatch();
    }
  }

  /**
   * Rows from the top, after a filter changed. `keepScroll` repaints in place
   * instead: numbers that arrived later must not throw the reader back up.
   */
  function refill(keepScroll = false) {
    hideTip();
    const top = keepScroll ? scrollEl.scrollTop : 0;
    const had = keepScroll ? shown : 0;
    rows = filteredRows();
    shown = 0;
    listEl.innerHTML = rows.length ? '' : o.emptyHtml;
    appendBatch();
    while (shown < Math.min(had, rows.length)) appendBatch();
    scrollEl.scrollTop = top;
    topUp();
  }

  scrollEl.addEventListener(
    'scroll',
    () => {
      hideTip();
      topUp();
    },
    { passive: true }
  );

  function paintSelection() {
    for (const r of listEl.querySelectorAll('.lib-row.is-selected')) r.classList.remove('is-selected');
    if (selectedKey) {
      for (const r of listEl.querySelectorAll('[data-lib-row]')) {
        if (r.dataset.libRow === selectedKey) r.classList.add('is-selected');
      }
    }
  }

  function paintDetailTop() {
    detailTopEl.innerHTML = detailTopHtml();
  }

  // ---- hover card ------------------------------------------------------------

  let tipFor = null;
  /** No hover card while the list slides, or the cell that lands under a
   *  still cursor would open one. */
  let tipQuietUntil = 0;

  function hideTip() {
    tipFor = null;
    tipEl.hidden = true;
  }

  function tipHtml(e, code) {
    const from = periodFrom();
    const games = e.games
      .filter((g) => g.map === code && inPeriod(g, from))
      .sort((a, b) => b.when - a.when);
    const t = tallyOf(e.key, code);
    const list = games
      .slice(0, TIP_ROWS)
      .map((g) => {
        const score = g.own !== null && g.oppScore !== null ? `${g.own} - ${g.oppScore}` : '-';
        const mark = g.won === true ? 'W' : g.won === false ? 'L' : '';
        return `<li class="lib-tip-row">
          ${crestHtml(g.opp, teamCrestKey(g.opp), escapeHtml)}
          <span class="lib-tip-opp"><span class="lib-tip-vs">vs</span> ${escapeHtml(g.opp)}</span>
          <span class="lib-tip-score">${escapeHtml(score)}</span>
          <span class="lib-tip-mark${g.won === true ? ' is-won' : g.won === false ? ' is-lost' : ''}">${mark}</span>
          <span class="lib-tip-when">${escapeHtml(shortDate(g.when))}</span>
        </li>`;
      })
      .join('');
    const more = games.length > TIP_ROWS ? `<p class="lib-tip-more">+${games.length - TIP_ROWS} more</p>` : '';
    return `<div class="lib-tip-head">
        ${mapLogo(code, 'lib-tip-logo', 22)}
        <strong>${escapeHtml(MAPS[code]?.name || code)}</strong>
        <span class="lib-tip-sum">${mapsWord(t.n)} · ${winRate(t)}</span>
      </div>
      <ul class="lib-tip-list">${list}</ul>${more}`;
  }

  function showTip(target) {
    if (performance.now() < tipQuietUntil) return;
    const code = target.dataset.libTipMap;
    const key = target.closest('[data-lib-row]')?.dataset.libRow || selectedKey;
    const e = byKey.get(key);
    if (!e || !code || !tallyOf(key, code).n) {
      hideTip();
      return;
    }
    if (tipFor === target && !tipEl.hidden) return;
    tipFor = target;
    tipEl.innerHTML = tipHtml(e, code);
    // A map card's games sit right under the card, as wide as it.
    const card = target.closest('.lib-map-card');
    const onCard = Boolean(card);
    const r = (card || target).getBoundingClientRect();
    tipEl.classList.toggle('is-card', onCard);
    tipEl.style.width = onCard ? `${Math.round(r.width)}px` : '';
    tipEl.hidden = false;
    const w = tipEl.offsetWidth;
    const h = tipEl.offsetHeight;
    const pad = 8;
    const gap = onCard ? 4 : 8;
    let left = onCard ? r.left : r.left + r.width / 2 - w / 2;
    left = Math.max(pad, Math.min(window.innerWidth - w - pad, left));
    let top = r.bottom + gap;
    if (top + h > window.innerHeight - pad) top = Math.max(pad, r.top - h - gap);
    tipEl.style.left = `${Math.round(left)}px`;
    tipEl.style.top = `${Math.round(top)}px`;
  }

  el.addEventListener('mouseover', (e) => {
    const cell = e.target.closest?.('[data-lib-tip-map]');
    if (cell && el.contains(cell)) showTip(cell);
    else if (tipFor) hideTip();
  });
  el.addEventListener('mouseleave', hideTip);
  detailEl.addEventListener('scroll', hideTip, { passive: true });

  // ---- events --------------------------------------------------------------

  bindMapMenus(filtersEl);

  let typeTimer = 0;
  function refillSoon() {
    clearTimeout(typeTimer);
    typeTimer = setTimeout(refill, 120);
  }

  filtersEl.addEventListener('input', (e) => {
    const t = e.target;
    if (t.matches('input[type="search"]')) {
      f.q = t.value;
      refillSoon();
    } else if (t.matches('[data-lib-rank]')) {
      f.rank = t.value;
      // The ladder loads once per session; filter again when it lands.
      if (parseRankSpec(f.rank) && !getVrsRankTable()) {
        void fetchVrsRanks()
          .then(refill)
          .catch(() => {});
      }
      refillSoon();
    } else if (t.matches('[data-lib-min]')) {
      f.min = t.value.replace(/\D+/g, '');
      if (t.value !== f.min) t.value = f.min;
      refillSoon();
    } else if (t.matches('[data-lib-rating]')) {
      f.rating = t.value;
      refillSoon();
    }
  });

  filtersEl.addEventListener('change', (e) => {
    const t = e.target;
    if (t.matches('[data-lib-map-filter]')) {
      setMapFilter(t.value || '');
    } else if (t.matches('[data-lib-role]')) {
      if (t.dataset.libRole === 'T') f.roleT = t.value || '';
      else f.roleCT = t.value || '';
      refill();
    } else if (t.matches('[data-lib-period]')) {
      f.period = t.value || '';
      recount();
      refill();
      paintDetailTop();
      o.onPeriod?.();
    }
  });

  /**
   * A map filter changes the role filters' positions (a role that map has no
   * such position for is dropped) and, for players, the columns.
   */
  function setMapFilter(map) {
    if (map === f.map) return;
    f.map = map;
    // A column the new layout does not have cannot sort it.
    if (sortKey && !sortKeys().includes(sortKey)) sortKey = '';
    if (o.roleOptions) {
      if (f.roleT && !o.roleOptions('T', map).includes(f.roleT)) f.roleT = '';
      if (f.roleCT && !o.roleOptions('CT', map).includes(f.roleCT)) f.roleCT = '';
      paintFilters();
    }
    paintCols();
    refill();
    o.onMapFilter?.(map);
  }

  filtersEl.addEventListener('click', (e) => {
    if (!e.target.closest('[data-lib-clear]')) return;
    const periodChanged = Boolean(f.period);
    const mapChanged = Boolean(f.map);
    Object.assign(f, EMPTY_FILTERS);
    paintFilters();
    if (mapChanged) {
      if (sortKey && !sortKeys().includes(sortKey)) sortKey = '';
      paintCols();
      o.onMapFilter?.('');
    }
    if (periodChanged) {
      recount();
      paintDetailTop();
      o.onPeriod?.();
    }
    refill();
  });

  colsEl.addEventListener('click', (e) => {
    const head = e.target.closest('[data-lib-sort]');
    if (!head) return;
    const key = head.dataset.libSort;
    if (key === sortKey) sortDir = -sortDir;
    else {
      sortKey = key;
      sortDir = TEXT_SORT.has(key) ? 1 : -1;
    }
    paintCols();
    refill();
  });

  listEl.addEventListener('click', (e) => {
    const row = e.target.closest('[data-lib-row]');
    if (row) o.onSelect(row.dataset.libRow);
  });

  detailTopEl.addEventListener('click', (e) => {
    if (e.target.closest('[data-lib-close]')) {
      o.onSelect('');
      return;
    }
    const card = e.target.closest('[data-lib-map]');
    if (card && !card.disabled) o.onMap(card.dataset.libMap === selectedMap ? '' : card.dataset.libMap);
  });

  // ---- menus ---------------------------------------------------------------
  //
  // The panel's step menus (stepMenus.js) open in place under their field and
  // push what follows down, so they scroll with the panel. The filter
  // column's pick menus float like its map menu. Pick-one menus of both kinds
  // carry `[data-pick]` rows and a hidden input that fires `change`.

  function closeMenus(root, sel, except = null) {
    for (const d of root.querySelectorAll(sel)) {
      if (d !== except) d.open = false;
    }
  }

  detailBodyEl.addEventListener(
    'toggle',
    (e) => {
      const d = e.target;
      if (!(d instanceof HTMLDetailsElement) || !d.classList.contains('as-dd') || !d.open) return;
      if (d.hasAttribute('data-disabled')) {
        d.open = false;
        return;
      }
      closeMenus(detailBodyEl, 'details.as-dd[open]', d);
      // A repaint reopening the same menu leaves the panel where it was.
      if (performance.now() < reopenQuietUntil) return;
      const menu = d.querySelector('.as-dd-menu');
      requestAnimationFrame(() => menu?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    },
    true
  );

  filtersEl.addEventListener(
    'toggle',
    (e) => {
      const d = e.target;
      if (!(d instanceof HTMLDetailsElement) || !d.classList.contains('lib-pick') || !d.open) return;
      closeMenus(filtersEl, 'details.lib-pick[open]', d);
      placeFixedMenu(d, { menu: '.st-round-menu' });
    },
    true
  );
  // The filter menus are fixed to the window: a scrolled column would leave
  // one hanging where its field was.
  filtersEl.addEventListener('scroll', () => closeMenus(filtersEl, 'details.lib-pick[open]'), { passive: true });

  el.addEventListener('click', (e) => {
    const pick = e.target.closest?.('[data-pick]');
    if (!pick || !el.contains(pick)) return;
    const d = pick.closest('details[data-pick-menu]');
    const input = d?.querySelector(':scope > input[type="hidden"]');
    if (!input) return;
    d.open = false;
    if (input.value === pick.dataset.pick) return;
    input.value = pick.dataset.pick;
    input.setAttribute('value', input.value);
    // The closed field reads the pick, for panels that do not repaint on it.
    for (const row of d.querySelectorAll('[data-pick]')) {
      row.classList.toggle(row.classList.contains('st-buy-opt') ? 'active' : 'is-on', row === pick);
    }
    const label = d.querySelector('summary .mb-label');
    const text = pick.querySelector('.as-dd-label')?.textContent ?? pick.textContent;
    if (label) label.textContent = text.trim();
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });

  const onDocPointer = (e) => {
    for (const d of el.querySelectorAll('details.as-dd[open], details.lib-pick[open]')) {
      if (!d.contains(e.target)) d.open = false;
    }
  };
  const onDocKey = (e) => {
    if (e.key === 'Escape') closeMenus(el, 'details.as-dd[open], details.lib-pick[open]');
  };
  document.addEventListener('pointerdown', onDocPointer, true);
  document.addEventListener('keydown', onDocKey);

  // ---- size ----------------------------------------------------------------

  let fitRaf = 0;
  function fitNow() {
    fitRaf = 0;
    if (!el.isConnected || !el.getClientRects().length) return;
    const top = el.getBoundingClientRect().top + window.scrollY;
    el.style.setProperty('--lib-fit-h', `${Math.max(420, Math.floor(window.innerHeight - top - 16))}px`);
    topUp();
  }
  function fit() {
    if (fitRaf) return;
    fitRaf = requestAnimationFrame(fitNow);
    setTimeout(() => {
      if (!fitRaf) return;
      cancelAnimationFrame(fitRaf);
      fitNow();
    }, 150);
  }
  window.addEventListener('resize', fit);

  paintCols();
  paintFilters();

  return {
    el,
    /** Earliest timestamp the period filter lets in; 0 = any time. */
    periodFrom,
    /**
     * @param {LibEntity[]} list
     * @param {{ keepScroll?: boolean }} [opts]  keepScroll for figures that
     *   arrive after the list is up (ratings, roles)
     */
    setEntities(list, { keepScroll = false } = {}) {
      entities = Array.isArray(list) ? list : [];
      byKey = new Map(entities.map((e) => [e.key, e]));
      recount();
      refill(keepScroll);
      paintDetailTop();
      fit();
    },
    /** statsOf answers differently now (a map's figures arrived). */
    statsChanged() {
      refill(true);
      paintDetailTop();
    },
    /** Open the panel on one entity (and map), or close it with ''. */
    select(key, map = '') {
      const nextKey = byKey.has(key) ? key : '';
      const nextMap = nextKey ? map || '' : '';
      if (nextKey === selectedKey && nextMap === selectedMap) {
        fit();
        return;
      }
      if (nextKey !== selectedKey) detailEl.scrollTop = 0;
      if (Boolean(nextKey) !== Boolean(selectedKey)) tipQuietUntil = performance.now() + 500;
      selectedKey = nextKey;
      selectedMap = nextMap;
      hideTip();
      el.classList.toggle('has-detail', Boolean(selectedKey));
      paintSelection();
      paintDetailTop();
      fit();
    },
    /**
     * The chapter's steps under the map cards. Keeps the panel's scroll, and
     * a step menu that was open stays open (each tick repaints the panel).
     */
    setDetailBody(html) {
      const keep = detailEl.scrollTop;
      const open = detailBodyEl.querySelector('details.as-dd[open]');
      const openKey = open?.dataset.dd || '';
      const menuScroll = open?.querySelector('.st-round-menu')?.scrollTop || 0;
      reopenQuietUntil = performance.now() + 150;
      detailBodyEl.innerHTML = html || '';
      if (openKey) {
        const again = [...detailBodyEl.querySelectorAll('details.as-dd')].find((d) => d.dataset.dd === openKey);
        if (again && !again.hasAttribute('data-disabled')) {
          again.open = true;
          const menu = again.querySelector('.st-round-menu');
          if (menu) menu.scrollTop = menuScroll;
        }
      }
      detailEl.scrollTop = keep;
    },
    refit: fit,
    destroy() {
      window.removeEventListener('resize', fit);
      document.removeEventListener('pointerdown', onDocPointer, true);
      document.removeEventListener('keydown', onDocKey);
      if (fitRaf) cancelAnimationFrame(fitRaf);
      clearTimeout(typeTimer);
      tipEl.remove();
      el.remove();
    }
  };
}
