// ---------------------------------------------------------------------------
// replays/viewer/killCutsPicker.js
// The skull button's picker: kills, deaths or all duels (either), then a
// player of the match.
// Shared by the Demo Manager's match row and the viewer's side panel.
// ---------------------------------------------------------------------------

import { icon as dsIcon } from '../../ui/icons.js';

/**
 * A roster split into its two teams, each in slot order.
 *
 * @param {Array<{ id: string, steamId?: string, name?: string, team?: number, slot?: number }>} players
 * @param {string} [team1Name]
 * @param {string} [team2Name]
 * @returns {Array<{ name: string, players: object[] }>}
 */
export function cutsTeams(players, team1Name = '', team2Name = '') {
  const list = (Array.isArray(players) ? players : []).filter((p) => p?.id);
  const bySlot = (a, b) => (Number(a.slot) || 0) - (Number(b.slot) || 0);
  const one = list.filter((p) => p.team === 1).sort(bySlot);
  const two = list.filter((p) => p.team === 2).sort(bySlot);
  const rest = list.filter((p) => p.team !== 1 && p.team !== 2);
  const teams = [];
  if (one.length) teams.push({ name: team1Name || 'Team 1', players: one });
  if (two.length) teams.push({ name: team2Name || 'Team 2', players: two });
  if (rest.length) teams.push({ name: 'Players', players: rest });
  return teams;
}

/**
 * @param {object} o
 * @param {Array<{ name: string, players: object[] }>} o.teams
 * @param {'kills'|'deaths'|'duels'} o.kind
 * @param {string} [o.picked]  id of the player whose cuts are playing
 * @param {(s: string) => string} o.escapeHtml
 */
export function cutsPickerHtml({ teams, kind, picked = '', escapeHtml }) {
  const seg = (k, ic, label) =>
    `<button type="button" data-kc-kind="${k}" aria-pressed="${kind === k ? 'true' : 'false'}">${dsIcon(ic, {
      size: 16
    })}<span>${label}</span></button>`;
  const player = (p) => {
    const on = Boolean(picked) && p.id === picked;
    return `<button type="button" class="kc-player${on ? ' is-on' : ''}" data-kc-player="${escapeHtml(
      p.id
    )}" aria-pressed="${on ? 'true' : 'false'}">${escapeHtml(p.name || p.id)}</button>`;
  };
  const team = (t) =>
    `<div class="kc-team"><span class="kc-team-name">${escapeHtml(t.name)}</span>${t.players
      .map(player)
      .join('')}</div>`;
  return `<div class="kc-pick">
      <div class="ds-seg is-pill kc-kind" role="group" aria-label="Kills, deaths or all duels">${seg(
        'kills',
        'training',
        'Kills'
      )}${seg('deaths', 'lost', 'Deaths')}${seg('duels', 'opening', 'All duels')}</div>
      <div class="kc-teams">${teams.map(team).join('')}</div>
    </div>`;
}
