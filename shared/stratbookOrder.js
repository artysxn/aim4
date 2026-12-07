/**
 * A team's stratbook is listed in the order the team keeps it: a new strategy
 * goes last, and a row dragged in the Stratbook Editor moves up or down its
 * own map side. One list holds every map side, so a move only ever places a
 * strategy next to another of the same map and side.
 *
 * Shared by the server (teamsStore.js stores the move) and the editor (which
 * shows the move before the server answers).
 */

/**
 * `list` with strategy `id` moved to just before `before`, else just after
 * `after`, else to the end. Null when the strategy or the neighbour is not in
 * the list, or the neighbour is on another map side.
 *
 * @template {{ id: string, map: string, side: string }} S
 * @param {S[]} list
 * @param {string} id
 * @param {{ before?: string, after?: string }} [to]
 * @returns {S[] | null}
 */
export function moveStrategyInList(list, id, { before = '', after = '' } = {}) {
  const from = list.findIndex((s) => s.id === id);
  if (from < 0) return null;
  const moving = list[from];
  const rest = list.filter((_, i) => i !== from);
  const anchor = String(before || after || '');
  if (!anchor) return [...rest, moving];
  const at = rest.findIndex((s) => s.id === anchor);
  if (at < 0) return null;
  if (rest[at].map !== moving.map || rest[at].side !== moving.side) return null;
  const i = before ? at : at + 1;
  return [...rest.slice(0, i), moving, ...rest.slice(i)];
}
