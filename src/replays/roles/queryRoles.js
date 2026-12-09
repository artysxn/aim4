// ---------------------------------------------------------------------------
// replays/roles/queryRoles.js
// A Pattern Finder query's WHO by role: "the T AWPer", "the CT Anchor". A
// role is the one the stats index gave a player in that match, on that map,
// on the side they were playing in the round (computeRoles.js), so the same
// pick names different players in different rounds.
//
// A key is `<side>:<label>`, side T, CT or * (either side). The label is a
// position of the map ("A Lurk", "B Anchor") or a tactical role ("Lurk",
// "Anchor"); a stored role answers to either name.
//
// DOM-free: the page and its tests read it.
// ---------------------------------------------------------------------------

import { CT_TACTICAL, T_TACTICAL, positionRoleOptions } from './regionKeys.js';

/** Roles one query may name. */
export const QUERY_ROLES_MAX = 8;

const SIDES = ['T', 'CT'];

/** A role key. */
const keyOf = (side, label) => `${side}:${label}`;

/** `{ side, label }` of a key, or null when it is not one. */
export function parseRoleKey(key) {
  const m = /^(T|CT|\*):(.+)$/.exec(String(key || ''));
  return m ? { side: m[1], label: m[2].trim() } : null;
}

/** A stored list made safe: real keys, no repeats, none of the other side. */
export function sanitizeRoleKeys(list, side = '') {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const k = parseRoleKey(raw);
    if (!k || !k.label) continue;
    if (side && k.side !== '*' && k.side !== side) continue;
    const key = keyOf(k.side, k.label);
    if (!out.includes(key)) out.push(key);
  }
  return out.slice(0, QUERY_ROLES_MAX);
}

/**
 * One side's roles on a map: the tactical ones (AWPer, Lurk, Pack / Anchor,
 * Rotation), then the map's positions.
 * @returns {{ label: string, tactical: boolean }[]}
 */
function sideRoles(side, map) {
  const out = [];
  const add = (label, tactical) => {
    if (!out.some((r) => r.label === label)) out.push({ label, tactical });
  };
  for (const r of side === 'CT' ? CT_TACTICAL : T_TACTICAL) add(r.label, true);
  for (const r of positionRoleOptions(side, map)) add(r.label, false);
  return out;
}

/**
 * The roles a query on `map` can pick. With its side set, that side's. With
 * none, the AWPer of either side first (the one role both sides have), then
 * each side's own.
 *
 * @param {string} map  map code (DD2, MIR…)
 * @param {''|'T'|'CT'} side  the query's side
 * @returns {{ key: string, side: 'T'|'CT'|'*', label: string, tactical: boolean }[]}
 */
export function queryRoleOptions(map, side = '') {
  if (side === 'T' || side === 'CT') {
    return sideRoles(side, map).map((r) => ({ key: keyOf(side, r.label), side, ...r }));
  }
  const out = [{ key: keyOf('*', 'AWPer'), side: '*', label: 'AWPer', tactical: true }];
  for (const s of SIDES) {
    for (const r of sideRoles(s, map)) {
      if (r.label !== 'AWPer') out.push({ key: keyOf(s, r.label), side: s, ...r });
    }
  }
  return out;
}

/** What a picked role reads as: "AWPer", "Lurk (T)", "B Anchor (CT)". */
export function roleKeyName(key) {
  const k = parseRoleKey(key);
  if (!k) return String(key || '');
  return k.side === '*' ? k.label : `${k.label} (${k.side})`;
}

/** Does a stored role (computeRoles setRole) answer to one of the keys? */
export function roleMatchesKeys(keys, side, role) {
  if (!role) return false;
  for (const key of keys || []) {
    const k = parseRoleKey(key);
    if (!k || (k.side !== '*' && k.side !== side)) continue;
    if (role.label === k.label || role.tactical === k.label) return true;
  }
  return false;
}

/**
 * The players who held one of the roles in this round: each player's role in
 * the match on this map, on the side their seat played this round. Empty
 * when the match has no roles (the index has not reached it).
 *
 * @param {string[]} keys  the query's role keys
 * @param {{ roles?: object, players?: Array<{ id: string, team: number }> }} demo  stats payload demo
 * @param {{ m: string, s1?: string, s2?: string }} row  the round row
 * @returns {string[]}
 */
export function roundRoleHolders(keys, demo, row) {
  const byMap = demo?.roles?.maps?.[row?.m];
  if (!byMap || !keys?.length) return [];
  const out = [];
  for (const p of demo.players || []) {
    const seat = Number(p?.team);
    const side = seat === 1 ? row.s1 : seat === 2 ? row.s2 : '';
    if (side !== 'T' && side !== 'CT') continue;
    if (roleMatchesKeys(keys, side, byMap[side]?.[p.id])) out.push(p.id);
  }
  return out;
}
