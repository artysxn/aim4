// ---------------------------------------------------------------------------
// replays/performance/kdMatrix.js
// The Performance page's KD Matrix chapter: one player's kills and deaths on
// the two axes of killMatrix.js (value: good or bad; cause: mechanical,
// gamesense, luck), by reason, and the Kill and Death ratings built from them.
//
// Every category is clickable. The pick lists those kills or deaths, each one
// a viewer link to that moment, and one link plays them all: the viewer cuts
// each round down to the picked moments (killCuts.js `at`).
//
// Model and markup only: performanceView.js owns the state and the clicks.
// ---------------------------------------------------------------------------

import {
  CAUSES,
  CAUSE_LABELS,
  deathAxes,
  eachClassifiedKill,
  killAxes,
  qualityRating,
  qualitySums
} from '../shared/killMatrix.js';
import { DEATH_REASONS } from '../shared/killReasons.js';
import { cutsListHref } from '../shared/killCuts.js';
import { MAPS } from '../shared/roundId.js';
import { roundNumberOf } from '../shared/viewerLink.js';
import { BOMB_SECONDS, ROUND_SECONDS } from '../viewer/roundClock.js';
import { iconImgHtml } from '../viewer/equipmentIcons.js';
import { icon } from '../../ui/icons.js';

export const KD_SIDES = Object.freeze(['deaths', 'kills']);
/** The cause columns: the three causes, then the kills no cause could be named for. */
export const KD_CAUSES = Object.freeze([...CAUSES, 'unknown']);
export const KD_CAUSE_LABELS = Object.freeze({ ...CAUSE_LABELS, unknown: 'Unclear' });
const VALUES = ['good', 'bad'];
const VALUE_LABELS = {
  deaths: { good: 'Good deaths', bad: 'Bad deaths' },
  kills: { good: 'Good kills', bad: 'Bad kills' }
};
/** What the cause columns measure, per side. */
const CAUSE_TITLES = { deaths: 'What lost the fight', kills: 'What won the fight' };
/** Rows listed under a pick; the rest are counted, not drawn. */
export const KD_LIST_MAX = 150;
/** Rounds one Watch link plays: a link past this gets long, and so does the watching. */
export const KD_WATCH_ROUNDS = 60;

const REASON_LABEL = Object.fromEntries(DEATH_REASONS.map((r) => [r.id, r]));

/** A reason's name on this side: "Crossfire" either way, "Off a flash" for the killer of "Blinded". */
export function reasonLabel(id, side) {
  const r = REASON_LABEL[id];
  if (!r) return id;
  return side === 'kills' ? r.kill || r.label : r.label;
}

/**
 * Every classified kill and death of one player in these rows.
 *
 * @param {object[]} rows  the player's rounds after the page's filters
 * @param {string} playerId
 */
export function kdMatrixModel(rows, playerId) {
  const deaths = [];
  const kills = [];
  let unscanned = 0;
  for (const row of rows || []) {
    if (!Array.isArray(row?.kr)) {
      // A round the background scan has not reached: counted, so an empty
      // chapter says why instead of looking like a player who never died.
      if (Array.isArray(row?.kt) && row.kt.some((k) => k?.a === playerId || k?.v === playerId)) unscanned++;
      continue;
    }
    eachClassifiedKill(row, ({ i, a, v, t, code }) => {
      const k = row.kt[i] || {};
      const base = { demoId: row.d, file: row.f, t, weapon: k.w || '', hs: k.h === 1, pt: row.pt };
      if (v === playerId) {
        const ax = deathAxes(code);
        if (ax) deaths.push({ ...base, reason: ax.reason, value: ax.value, cause: ax.cause || 'unknown', other: a });
      } else if (a === playerId) {
        const ax = killAxes(code);
        if (ax) kills.push({ ...base, reason: ax.reason, value: ax.value, cause: ax.cause || 'unknown', other: v });
      }
    });
  }
  const s = qualitySums(rows, playerId);
  return {
    deaths,
    kills,
    killRating: qualityRating(s.kqSum, s.kqN),
    deathRating: qualityRating(s.dqSum, s.dqN),
    kqN: s.kqN,
    dqN: s.dqN,
    unscanned
  };
}

/** Does one kill or death belong to the pick? An empty pick takes everything. */
export function inPick(item, pick) {
  if (!pick) return true;
  if (pick.value && item.value !== pick.value) return false;
  if (pick.cause && item.cause !== pick.cause) return false;
  if (pick.reason && item.reason !== pick.reason) return false;
  return true;
}

export function samePick(a, b) {
  return (
    Boolean(a) &&
    Boolean(b) &&
    a.side === b.side &&
    (a.value || '') === (b.value || '') &&
    (a.cause || '') === (b.cause || '') &&
    (a.reason || '') === (b.reason || '')
  );
}

/** Counts per value and cause, and per reason, for one side. */
export function kdCounts(items) {
  const grid = Object.fromEntries(VALUES.map((v) => [v, Object.fromEntries(KD_CAUSES.map((c) => [c, 0]))]));
  const reasons = new Map();
  for (const it of items) {
    grid[it.value][it.cause] += 1;
    const r = reasons.get(it.reason) || { id: it.reason, n: 0, good: 0 };
    r.n += 1;
    if (it.value === 'good') r.good += 1;
    reasons.set(it.reason, r);
  }
  const byReason = [...reasons.values()].sort(
    (a, b) => b.n - a.n || DEATH_REASONS.findIndex((r) => r.id === a.id) - DEATH_REASONS.findIndex((r) => r.id === b.id)
  );
  return { grid, byReason, total: items.length };
}

/** The pick in words: "Bad deaths, gamesense", "Crossfire". */
export function pickLabel(pick) {
  if (!pick) return '';
  const parts = [];
  if (pick.reason) parts.push(reasonLabel(pick.reason, pick.side));
  if (pick.value) parts.push(VALUE_LABELS[pick.side][pick.value]);
  if (pick.cause) parts.push(parts.length ? KD_CAUSE_LABELS[pick.cause].toLowerCase() : KD_CAUSE_LABELS[pick.cause]);
  return parts.join(', ') || (pick.side === 'kills' ? 'All kills' : 'All deaths');
}

// --- markup -------------------------------------------------------------------

const f1 = (n) => (Number.isFinite(n) ? n.toFixed(1) : '-');
const share = (n, of) => (of > 0 ? `${Math.round((n / of) * 100)}%` : '-');
const noun = (side, n) => (side === 'kills' ? (n === 1 ? 'kill' : 'kills') : n === 1 ? 'death' : 'deaths');

/** One category as a button attribute: side|value|cause|reason (see readPick). */
function pickAttrs(side, { value = '', cause = '', reason = '' } = {}) {
  return `data-pf-kd-pick="${[side, value, cause, reason].join('|')}"`;
}

/** The category a `data-pf-kd-pick` value names. */
export function readPick(attr) {
  const [side, value = '', cause = '', reason = ''] = String(attr || '').split('|');
  return { side: side === 'kills' ? 'kills' : 'deaths', value, cause, reason };
}

function isPicked(pick, side, value = '', cause = '', reason = '') {
  return samePick(pick, { side, value, cause, reason });
}

/** The round clock at a kill: the countdown, or the bomb's once it is down. */
function clockText(item) {
  const t = Number(item.t) || 0;
  const pt = Number.isFinite(item.pt) ? item.pt : null;
  const left = pt != null && t >= pt ? BOMB_SECONDS - (t - pt) : ROUND_SECONDS - t;
  const s = Math.max(0, Math.round(left));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function dateText(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '-';
  try {
    return new Date(n).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  } catch {
    return '-';
  }
}

function ratingHtml(label, value, n, side) {
  return `<div class="pf-kd-score">
    <span class="pf-kd-score-value">${f1(value)}</span>
    <span class="pf-kd-score-label">${label}</span>
    <span class="pf-kd-score-n">${n} ${noun(side, n)}</span>
  </div>`;
}

function gridHtml(side, counts, pick, escapeHtml) {
  const { grid, total } = counts;
  let max = 0;
  for (const v of VALUES) for (const c of KD_CAUSES) max = Math.max(max, grid[v][c]);
  const colTotal = (c) => VALUES.reduce((s, v) => s + grid[v][c], 0);
  const rowTotal = (v) => KD_CAUSES.reduce((s, c) => s + grid[v][c], 0);
  const head = KD_CAUSES.map((c) => {
    const on = isPicked(pick, side, '', c);
    return `<th scope="col"><button type="button" class="pf-kd-axis${on ? ' active' : ''}" ${pickAttrs(side, { cause: c })}>${escapeHtml(
      KD_CAUSE_LABELS[c]
    )}</button></th>`;
  }).join('');
  const body = VALUES.map((v) => {
    const cells = KD_CAUSES.map((c) => {
      const n = grid[v][c];
      const on = isPicked(pick, side, v, c);
      // One hue, light to strong with the count: the cell's share of the side.
      const a = max > 0 ? n / max : 0;
      const tip = `${n} ${noun(side, n)}, ${share(n, total)} of ${total}`;
      return `<td><button type="button" class="pf-kd-cell${on ? ' active' : ''}${n ? '' : ' empty'}" style="--kd-a:${a.toFixed(
        3
      )}" ${pickAttrs(side, { value: v, cause: c })} data-tip="${escapeHtml(tip)}"${n ? '' : ' disabled'}>
        <span class="pf-kd-cell-n">${n}</span><span class="pf-kd-cell-share">${share(n, total)}</span>
      </button></td>`;
    }).join('');
    const on = isPicked(pick, side, v);
    const n = rowTotal(v);
    return `<tr>
      <th scope="row"><button type="button" class="pf-kd-axis${on ? ' active' : ''}" ${pickAttrs(side, { value: v })}>${escapeHtml(
        VALUE_LABELS[side][v]
      )}</button></th>
      ${cells}
      <td class="pf-kd-total">${n}<span class="pf-kd-cell-share">${share(n, total)}</span></td>
    </tr>`;
  }).join('');
  const foot = KD_CAUSES.map((c) => {
    const n = colTotal(c);
    return `<td class="pf-kd-total">${n}<span class="pf-kd-cell-share">${share(n, total)}</span></td>`;
  }).join('');
  const allOn = isPicked(pick, side);
  return `<section class="pf-kd-block">
    <h3 class="pf-kd-title">${escapeHtml(CAUSE_TITLES[side])}</h3>
    <table class="pf-kd-grid">
      <thead><tr><th scope="col"></th>${head}<th scope="col" class="pf-kd-total">Total</th></tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr><th scope="row" class="pf-kd-total">Total</th>${foot}<td class="pf-kd-total"><button type="button" class="pf-kd-axis${
        allOn ? ' active' : ''
      }" ${pickAttrs(side)}>${total}</button></td></tr></tfoot>
    </table>
  </section>`;
}

function reasonsHtml(side, counts, pick, escapeHtml) {
  const { byReason, total } = counts;
  const max = byReason[0]?.n || 0;
  const rows = byReason
    .map((r) => {
      const on = isPicked(pick, side, '', '', r.id);
      const w = max > 0 ? Math.max(1, (r.n / max) * 100) : 0;
      const label = reasonLabel(r.id, side);
      const tip = `${r.n} ${noun(side, r.n)}: ${r.good} good, ${r.n - r.good} bad`;
      return `<li><button type="button" class="pf-kd-reason${on ? ' active' : ''}" ${pickAttrs(side, { reason: r.id })} data-tip="${escapeHtml(
        tip
      )}">
        <span class="pf-kd-reason-name">${escapeHtml(label)}</span>
        <span class="pf-kd-reason-bar"><span style="width:${w.toFixed(1)}%"></span></span>
        <span class="pf-kd-reason-n">${r.n}</span>
        <span class="pf-kd-reason-share">${share(r.n, total)}</span>
      </button></li>`;
    })
    .join('');
  return `<section class="pf-kd-block">
    <h3 class="pf-kd-title">${side === 'kills' ? 'Kills by reason' : 'Deaths by reason'}</h3>
    <ol class="pf-kd-reasons">${rows}</ol>
  </section>`;
}

/**
 * The picked kills or deaths, newest first, each linked to its moment, and
 * one link that plays them all.
 *
 * @param {{ side: string }} pick
 * @param {object[]} items  that side's kills or deaths
 * @param {{ playerId: string, playerName: string, demos: Map, players: Map, escapeHtml: Function }} ctx
 */
function listHtml(pick, items, ctx) {
  const { playerId, playerName, demos, players, escapeHtml } = ctx;
  const when = (it) => Number(demos.get(it.demoId)?.uploadedAt || demos.get(it.demoId)?.parsedAt || 0);
  const picked = items
    .filter((it) => inPick(it, pick))
    .sort(
      (a, b) =>
        when(b) - when(a) ||
        String(a.demoId).localeCompare(String(b.demoId)) ||
        roundNumberOf(a.file) - roundNumberOf(b.file) ||
        a.t - b.t
    );
  const side = pick.side;
  const who = { id: playerId, name: playerName };
  const kind = side === 'kills' ? 'kills' : 'deaths';
  // Watch: the newest rounds first, at most KD_WATCH_ROUNDS of them.
  const rounds = [];
  const seen = new Set();
  for (const it of picked) {
    if (!it.file || seen.has(it.file)) continue;
    if (rounds.length >= KD_WATCH_ROUNDS) break;
    seen.add(it.file);
    rounds.push(it.file);
  }
  const keep = new Set(rounds);
  const watchHref = cutsListHref({
    who,
    kind,
    moments: picked.filter((it) => keep.has(it.file)).map((it) => ({ file: it.file, t: it.t }))
  });
  const roundCount = new Set(picked.map((it) => it.file)).size;
  const capped = roundCount > rounds.length;
  const otherHead = side === 'kills' ? 'Victim' : 'Killer';
  const body = picked
    .slice(0, KD_LIST_MAX)
    .map((it) => {
      const demo = demos.get(it.demoId);
      const map = MAPS[String(demo?.map || '').toUpperCase()]?.name || demo?.map || '';
      const other = it.other ? players.get(`${it.demoId}:${it.other}`)?.name || it.other : 'World';
      const href = cutsListHref({ who, kind, moments: [{ file: it.file, t: it.t }] });
      const gun = iconImgHtml(it.weapon, 'pf-gun-icon');
      return `<tr>
        <td class="left">${escapeHtml(dateText(when(it)))}</td>
        <td class="left">${escapeHtml(map)}</td>
        <td>${roundNumberOf(it.file) || '-'}</td>
        <td>${clockText(it)}</td>
        <td class="left">${escapeHtml(other)}</td>
        <td class="left pf-kd-gun">${gun || escapeHtml(it.weapon || '-')}${it.hs ? '<span class="pf-kd-hs">HS</span>' : ''}</td>
        <td class="left">${escapeHtml(reasonLabel(it.reason, side))}</td>
        <td class="left">${escapeHtml(VALUE_LABELS[side][it.value].replace(/s$/, ''))}</td>
        <td class="left">${escapeHtml(KD_CAUSE_LABELS[it.cause])}</td>
        <td>${href ? `<a class="pf-kd-play" href="${escapeHtml(href)}" title="Watch this ${noun(side, 1)}" aria-label="Watch this ${noun(side, 1)}">${icon('play', { size: 18 })}</a>` : ''}</td>
      </tr>`;
    })
    .join('');
  const more = picked.length > KD_LIST_MAX ? `<p class="pf-kd-more">${KD_LIST_MAX} of ${picked.length} listed, newest first</p>` : '';
  return `<section class="pf-kd-block pf-kd-list">
    <div class="pf-kd-list-head">
      <h3 class="pf-kd-title">${escapeHtml(pickLabel(pick))}</h3>
      <span class="pf-kd-list-n">${picked.length} ${noun(side, picked.length)} in ${roundCount} ${roundCount === 1 ? 'round' : 'rounds'}</span>
      ${
        watchHref
          ? `<a class="pf-kd-watch" href="${escapeHtml(watchHref)}"${
              capped ? ` data-tip="${escapeHtml(`The ${rounds.length} newest rounds`)}"` : ''
            }>${icon('play', { size: 18 })}<span>Watch${capped ? ` ${rounds.length} rounds` : ''}</span></a>`
          : ''
      }
      <button type="button" class="pf-kd-close" data-pf-kd-clear title="Close" aria-label="Close">${icon('close', { size: 18 })}</button>
    </div>
    ${
      picked.length
        ? `<div class="pf-kd-table-wrap"><table class="st-table pf-kd-table">
      <thead><tr>
        <th class="left">Date</th><th class="left">Map</th><th>Round</th><th>Clock</th>
        <th class="left">${otherHead}</th><th class="left">Weapon</th><th class="left">Reason</th>
        <th class="left">Value</th><th class="left">Cause</th><th></th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table></div>${more}`
        : `<p class="view-empty">No ${noun(side, 2)} here.</p>`
    }
  </section>`;
}

/**
 * The chapter's stats block (below the filters).
 *
 * @param {ReturnType<typeof kdMatrixModel>} model
 * @param {{ side: 'deaths'|'kills', pick: object|null }} state
 * @param {{ playerId: string, playerName: string, demos: Map, players: Map, escapeHtml: Function,
 *   scan?: { pending?: number }|null }} ctx  `scan`: the per-player scan's progress, when one runs
 */
export function kdMatrixHtml(model, state, ctx) {
  const { escapeHtml } = ctx;
  const side = state.side === 'kills' ? 'kills' : 'deaths';
  const items = model[side];
  const counts = kdCounts(items);
  // Rounds the scan has not reached, and how many matches it still has to go.
  const left = Number(ctx.scan?.pending) || 0;
  const pending = model.unscanned
    ? `<p class="pf-kd-pending" role="status">${model.unscanned} ${model.unscanned === 1 ? 'round' : 'rounds'} not classified yet${
        left > 0 ? `, ${left} ${left === 1 ? 'match' : 'matches'} left to scan` : ''
      }</p>`
    : '';
  const sideSwitch = `<div class="rp-seg st-switch pf-kd-side" role="group" aria-label="Kills or deaths">${KD_SIDES.map(
    (s) =>
      `<button type="button" class="rp-seg-btn${s === side ? ' active' : ''}" data-pf-kd-side="${s}">${s === 'kills' ? 'Kills' : 'Deaths'}</button>`
  ).join('')}</div>`;
  const head = `<div class="pf-kd-hero">
    ${ratingHtml('Kill rating', model.killRating, model.kqN, 'kills')}
    ${ratingHtml('Death rating', model.deathRating, model.dqN, 'deaths')}
    ${pending}
  </div>`;
  if (!model.deaths.length && !model.kills.length) {
    return `${head}<p class="view-empty">${
      model.unscanned ? 'These rounds are not classified yet. The background scan adds them demo by demo.' : 'No kills or deaths in this selection.'
    }</p>`;
  }
  const pick = state.pick && state.pick.side === side ? state.pick : null;
  return `${head}
    <div class="pf-kd-bar">${sideSwitch}</div>
    <div class="pf-kd-charts">
      ${gridHtml(side, counts, pick, escapeHtml)}
      ${reasonsHtml(side, counts, pick, escapeHtml)}
    </div>
    ${pick ? listHtml(pick, items, ctx) : ''}`;
}
