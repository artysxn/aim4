// ---------------------------------------------------------------------------
// replays/stats/typeGroups.js
// Kill or death types counted together as one Database column. "Choke + Out
// of pos" is the share of a player's typed deaths that were either one.
//
// Every typed death (and every typed kill) has exactly one type, so a group's
// share is the sum of its members' shares (`deathType_<id>` / `killType_<id>`,
// statsMath typeFields): no new field on the rows, no new download.
//
// DOM-free. The list itself is stored by columnPrefs.js.
// ---------------------------------------------------------------------------

import { REASON_IDS } from '../shared/killMatrix.js';
import { DEATH_REASONS, REASON_TEXT } from '../shared/killReasons.js';

/** Groups one person keeps; past this the oldest go. */
export const TYPE_GROUP_MAX = 12;
/** The fewest types a group holds: one alone is that type's own column. */
export const TYPE_GROUP_MIN = 2;

const SIDES = ['death', 'kill'];
const REASON_BY_ID = new Map(DEATH_REASONS.map((r) => [r.id, r]));

/**
 * A group's column key: `deathGroup_choke-utility`. Reason ids never hold a
 * '-', and the members are kept in DEATH_REASONS order, so one set of types
 * always has one key.
 *
 * @param {{ side: 'death'|'kill', reasons: string[] }} group
 */
export function typeGroupKey(group) {
  return `${group.side === 'kill' ? 'kill' : 'death'}Group_${group.reasons.join('-')}`;
}

/** A stored list made safe: known sides and types, in order, no repeats. */
export function normalizeTypeGroups(list) {
  const out = [];
  const seen = new Set();
  for (const g of Array.isArray(list) ? list : []) {
    const side = SIDES.includes(g?.side) ? g.side : null;
    if (!side) continue;
    const want = new Set((Array.isArray(g.reasons) ? g.reasons : []).map(String));
    const reasons = REASON_IDS.filter((id) => want.has(id));
    if (reasons.length < TYPE_GROUP_MIN) continue;
    const key = typeGroupKey({ side, reasons });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ side, reasons });
  }
  return out.slice(-TYPE_GROUP_MAX);
}

/**
 * The group's share of a player row's typed kills or deaths, in percent, or
 * null when the row has no typed ones.
 *
 * @param {object} row  a Database player row (statsMath typeFields)
 * @param {'death'|'kill'} side
 * @param {string[]} reasons
 */
export function typeGroupShare(row, side, reasons) {
  let sum = 0;
  let any = false;
  for (const id of reasons || []) {
    const v = row?.[`${side}Type_${id}`];
    if (!Number.isFinite(v)) continue;
    sum += v;
    any = true;
  }
  return any ? sum : null;
}

/** One type's name on a side: "Choke" for a death, "Outplayed from behind" for the kill. */
export function reasonName(id, side) {
  const r = REASON_BY_ID.get(id);
  if (!r) return id;
  return side === 'kill' ? r.kill || r.label : r.label;
}

/** The column's header: `D% Choke + Out of pos`, the short names, three at most. */
export function typeGroupLabel(group) {
  const names = group.reasons.map((id) => REASON_TEXT[id]?.short || id);
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;
  return `${group.side === 'kill' ? 'K' : 'D'}% ${shown.join(' + ')}`;
}

/** Every member's full name, joined: the header's title and the tooltip. */
export function typeGroupName(group) {
  return group.reasons.map((id) => reasonName(id, group.side)).join(' + ');
}
