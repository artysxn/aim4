// ---------------------------------------------------------------------------
// replays/eye/eyeTools.js
// What aim4 eye can do: the tools the model calls, and the code behind them.
//
// Every tool runs here, in the page, on the same code the rest of the site
// runs (the roster catalogue, the stats payload, the antistrat scan and
// summary, the document store). The model only decides which to call and with
// what; it never sees a number that did not come back from one of these.
//
//   list_teams                 teams in the library and the maps they have demos on
//   map_zones                  the callout names a map knows (positions, zones, areas)
//   query_rounds               count rounds of a team on a map that match conditions
//   antistrat_summary          the antistrat sheet for a team on a map, as points
//   create_antistrat_document  write antistrat documents into the user's team docs
//                              (asks the user first)
//   database_query             the Database: players and teams, pooled over any filter
//   list_matches               the matches (one per demo), newest first or at random
//   match_summary              one match: score, halves, completeness, players' stats in it
//   find_rounds                search the library's rounds (match, teams, players, map, buys)
//   round_details              one round's record: kills, grenades, bomb, score
//   team_documents             list and read the user's team documents
//   team_rankings              the VRS world ranking
//   site_map                   every page of the site, with links to cite
//   find_weaknesses            where a team loses on a map and side, measured and ranked
//   review_antistrat_document  check a document against the data and itself
//   rewrite_antistrat_document save an edited or reorganised version (asks the user first)
//   queue_antistrat_documents  several teams and maps, one document each, in a row
//                              (asks the user once)
//   round_value                what each kill and plant of a round was worth: round win
//                              chance before and after, the gunfight's xK, who gained
//   moment_value               one clock time of a round: win chance, what makes it up,
//                              the open gunfights and each fighter's xK at that tick
//   refresh_library            read the library again (demos uploaded since the chat began)
//   list_playlists             the user's round playlists, or one playlist's rounds
//   save_playlist              create or edit a playlist (asks the user first)
//   delete_playlist            delete a playlist (asks the user first)
//   scout_rounds               find rounds by anything: buys, enemy, dominance, players alive,
//                              the plant, the kind of hit, positions (roundScout.js)
//   round_briefs               what one side did in several rounds, a coach's line on each
//   write_round_notes          a note on each round (roundDescribe.js starts it)
//   make_gif                   part of a round as a 2D or 3D GIF, saved to Bookmarks and
//                              shown in the chat with its share link
//   screenshot_round           (vision only) one moment of a round, as a picture
// ---------------------------------------------------------------------------

import {
  fetchAggregate,
  fetchAggregateForRounds,
  fetchRoster,
  fetchRoundDominance,
  fetchRoundMeta,
  fetchRoundPacks,
  fetchRoundTicks,
  fetchTeamDocument,
  fetchTeams,
  fetchUtilityArchive,
  saveTeamStrategy,
  saveUtilityArchive,
  fetchVrsRanks,
  findRounds,
  saveTeamDocument,
  fetchPlaylists,
  savePlaylist,
  deletePlaylist,
  NOTE_MAX,
  saveRoundNotes
} from '../api.js';
import { gapWords, sideOfTeam, winnerSide } from './roundSample.js';
import { aliveWords, askedWords, buyWord, grenadesOf, needsPositions, needsRecord, needsSides, noteProblem, parseScout, recordFacts, recordFits, regionHits, ScoutError, subjectSeat } from './roundScout.js';
import { chatRegions, placesIn } from './mapRegions.js';
import { describeRound } from './roundDescribe.js';
import { screenshotRound } from './eyeVision.js';
import { parseClock } from './eyeImages.js';
import { gifDisplayTitle } from '../gif/gifMeta.js';
import { momentValueTool, roundValueTool } from './eyeValue.js';
import { playReviewTool, roundMovesTool, roundPlaysTool } from './eyePlays.js';
import { KINDS as PLAY_KINDS } from '../plays/findPlays.js';
import { noteRounds, roundIdsIn } from './roundRefs.js';
import { getStatsPayload } from '../statsCache.js';
import { buyBucket, econHasAwp, MAPS } from '../shared/roundId.js';
import { splitStoredName } from '../shared/roundFilter.js';
import { teamNameKey } from '../shared/statsMath.js';
import { DEATH_REASONS } from '../shared/killReasons.js';
import { sidesPassRank } from '../shared/vrsRanks.js';
import { PLAYER_COLUMN_INFO, TEAM_COLUMN_INFO } from '../stats/columnCatalog.js';
import { listTeams } from '../analytics/analyticsMath.js';
import { loadMapContext, plantSiteAt, roundFeatures, runAntistratScan } from '../analytics/antistratScan.js';
import { PACE_TYPES } from '../analytics/patternDefs.js';
import {
  SUMMARY_CATEGORIES,
  buildOutlineDocHtml,
  buildSixpackDocHtml,
  buildSummaryDocHtml,
  buildSummaryReport
} from '../analytics/antistratSummary.js';
import { opinionsFrom } from '../training/opinions.js';
import { pointsFromSummaryHtml } from '../training/trainingSources.js';
import { publicOrigin } from '../../site/publicOrigin.js';
import { QueryError, regionMap, regionsNamed, runRoundQuery, zoneNames } from './roundQuery.js';
import { positionsAtPoint } from '../zones/pointInZone.js';
import { buildRewrite, editDocument, editKey, outlineOfHtml, reviewOutline, sectionName, sectionsOfOutline } from './docReview.js';
import { findWeaknesses } from './weaknesses.js';
import { findExecute, roundStory } from './roundStory.js';
import { ROUND_KINDS, classifyRound } from './roundTypes.js';
import { playerPatterns } from './playerPatterns.js';
import { loadRound } from './eyeRound.js';
import { relinkAgainst, resolveSeats, sidePlayers } from '../strategy/addStrategy.js';
import { foldRoundUtility } from '../strategy/utilityImport.js';
import { createNamer } from '../strategy/regionNames.js';
import { loadCoachSmokes } from '../coach/coachSmokes.js';
import { demosForPlayer } from '../shared/rosterQuery.js';
import { TickTrack } from '../tickStore.js';
import { timingFor } from '../viewer/roundClock.js';
import { viewerHref } from '../shared/viewerLink.js';

/** A tool's answer is cut to this many characters before the model reads it. */
export const MAX_RESULT_CHARS = 12000;

const escapeHtml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

// ---- the library -------------------------------------------------------------

let catalogue = null;
let catalogueAt = 0;
/**
 * How long the library list is trusted before it is fetched again. It used to be fetched once a
 * session: demos uploaded after the page opened were not there ("BC.Game has no Dust2 demos"
 * while the site's own sheet had two), and "refresh the library" could not change that.
 */
export const LIBRARY_TTL_MS = 60_000;

/** Forget the library and everything read from it, so the next tool reads the demos as they are now. */
export function forgetLibrary() {
  catalogue = null;
  catalogueAt = 0;
  matchRounds.clear();
  roundReads.clear();
}

/** The roster catalogue as teams and their demos, fetched again once it is LIBRARY_TTL_MS old. */
async function library() {
  if (catalogue && Date.now() - catalogueAt > LIBRARY_TTL_MS) forgetLibrary();
  if (!catalogue) {
    catalogueAt = Date.now();
    catalogue = (async () => {
      const roster = await fetchRoster();
      const players = roster?.players || [];
      const demos = (roster?.demos || []).map((d) => {
        const seats = [];
        const pairs = d.p || [];
        for (let i = 0; i < pairs.length; i += 2) {
          const p = players[pairs[i]];
          if (p?.i) seats.push({ id: p.i, name: p.n || p.i, team: pairs[i + 1] === 2 ? 2 : 1 });
        }
        return { id: d.id, map: d.m || '', t1: d.t1 || '', t2: d.t2 || '', name1: d.n1 || '', name2: d.n2 || '', uploadedAt: d.u || 0, players: seats, rounds: [] };
      });
      // Two matches with the same teams, map and day had the same name ("Phantom vs fnatic, Inferno,
      // 17 Oct"), and the model wrote up round 3 of the wrong one. Such matches get "(game 1)",
      // "(game 2)" in upload order, so every match's name says which one it is.
      const sameName = new Map();
      for (const d of demos) {
        const key = [[d.name1 || d.t1, d.name2 || d.t2].map((n) => String(n).toLowerCase()).sort().join('|'), d.map, shortDate(d.uploadedAt, false)].join('|');
        if (!sameName.has(key)) sameName.set(key, []);
        sameName.get(key).push(d);
      }
      for (const group of sameName.values()) {
        if (group.length < 2) continue;
        group.sort((a, b) => (a.uploadedAt || 0) - (b.uploadedAt || 0) || String(a.id).localeCompare(String(b.id)));
        group.forEach((d, i) => (d.game = i + 1));
      }
      const payload = { demos, identityOnly: true };
      const names = new Map(players.filter((p) => p.i).map((p) => [p.i, p.k || p.n || p.i]));
      return { payload, teams: listTeams(payload), names };
    })().catch((err) => {
      catalogue = null;
      throw err;
    });
  }
  return catalogue;
}

/** "Nuke", "de_nuke", "nuk" -> "NUK". */
export function mapCodeOf(value) {
  // "Nuke T" / "Nuke CT side": a side slipped into the map name.
  const v = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^de_/, '')
    .replace(/\s+(t|ct)(\s+side)?$/, '');
  for (const [code, m] of Object.entries(MAPS)) {
    if (code.toLowerCase() === v || String(m.name || '').toLowerCase() === v || String(m.file || '').toLowerCase().replace(/^de_/, '') === v) return code;
  }
  throw new ToolError(`Unknown map "${value}". Maps: ${Object.values(MAPS).map((m) => m.name).join(', ')}.`);
}

export class ToolError extends Error {}

/** A team by name: exact first, then the only one whose name contains it. */
async function teamOf(name) {
  const { teams } = await library();
  const q = String(name || '').trim().toLowerCase();
  if (!q) throw new ToolError('Name a team.');
  const exact = teams.filter((t) => t.name.toLowerCase() === q || t.key === q);
  if (exact.length === 1) return exact[0];
  const near = teams.filter((t) => t.name.toLowerCase().includes(q));
  if (near.length === 1) return near[0];
  if (!near.length) throw new ToolError(`No team called "${name}" in the library. Call list_teams to see the names.`);
  throw new ToolError(`"${name}" could be ${near.slice(0, 8).map((t) => t.name).join(', ')}. Use the exact name.`);
}

/** The ids a team plays under across the library's demos. */
function idsOfTeam(payload, team) {
  return new Set(
    payload.demos.flatMap((d) => [
      teamNameKey(d.name1, d.t1) === team.key ? d.t1 : '',
      teamNameKey(d.name2, d.t2) === team.key ? d.t2 : ''
    ]).filter(Boolean)
  );
}

/**
 * Team id -> team name across the library. A round file names its teams by
 * short per-demo ids ("AVg", "52C"); the model and the user need the name.
 */
function teamNames(payload) {
  const names = new Map();
  for (const d of payload.demos) {
    if (d.t1 && d.name1 && !names.has(d.t1)) names.set(d.t1, d.name1);
    if (d.t2 && d.name2 && !names.has(d.t2)) names.set(d.t2, d.name2);
  }
  return names;
}

/** The match (demo) a round file belongs to: its "~<demoId>" suffix, or '' for an old name without one. */
export const matchOfFile = (file) => splitStoredName(String(file || '')).demoId;

/** "Phantom vs fnatic, Ancient, 12 Oct" */
function matchLabel(d) {
  const date = shortDate(d.uploadedAt, false);
  return `${d.name1 || d.t1 || 'Team 1'} vs ${d.name2 || d.t2 || 'Team 2'}, ${MAPS[d.map]?.name || d.map}${date ? `, ${date}` : ''}${d.game ? ` (game ${d.game})` : ''}`;
}

/** A library match by id. */
async function matchById(id) {
  const { payload } = await library();
  const d = payload.demos.find((x) => String(x.id) === String(id || '').trim());
  if (!d) throw new ToolError(`No match with id "${id}". Use an id from list_matches.`);
  return d;
}

/**
 * Every round of one match the library has, in order. The match is the
 * "~<demoId>" on each round file; rounds from before that suffix existed
 * cannot be told apart from a rematch and are left out.
 */
const matchRounds = new Map();
async function roundsOfMatch(d) {
  const key = String(d.id);
  if (!matchRounds.has(key)) {
    matchRounds.set(
      key,
      findRounds({ maps: [d.map], teams: [d.t1, d.t2].filter(Boolean) }, 2000)
        .then((res) => (res.rounds || []).filter((r) => matchOfFile(r.file) === key).sort((a, b) => a.round - b.round))
        .catch((err) => {
          matchRounds.delete(key);
          throw err;
        })
    );
  }
  return matchRounds.get(key);
}

/** The stratbook's lists, the same the round viewer offers (timelineViewer.js). */
export const STRAT_ECONOMY = ['Pistol', 'Full buy', 'Full buy + AWP', 'Antiforce', 'Force', 'Eco'];
export const STRAT_CATEGORY_T = ['Pistol', 'Set call', 'Default', 'Opener', 'Midround', 'Lateround', 'Cheap exec'];
export const STRAT_CATEGORY_CT = ['Pistol', 'Set call', 'Default', 'Opener', 'Midround', 'Setup', 'Retake'];

/**
 * A note's grenade links, from the draft's tags to the archive's ids:
 * "<Window smoke><!t3>" becomes "<Window smoke><!ab12>". A tag with no stored
 * throw (or one the model made up) becomes the plain label, so a note never
 * links a throw that does not exist.
 */
export function linkStrategyTags(text, idOfTag) {
  let linked = 0;
  const out = String(text || '').replace(/<([^<>]+)><!([A-Za-z0-9_-]+)>/g, (_, label, tag) => {
    const real = idOfTag.get(tag);
    if (!real) return label;
    linked++;
    return `<${label}><!${real}>`;
  });
  return { text: out, linked };
}

/**
 * Link grenades a note names in plain words: the first "Long smoke" in a note
 * of the player who threw it becomes "<Long smoke><!t2>". Text already inside a
 * link is left alone, and each grenade is linked once.
 *
 * @param {string} text
 * @param {Array<{ tag: string, what: string }>} throws  the column player's own grenades
 */
export function autoLinkGrenades(text, throws) {
  let out = String(text || '');
  for (const t of throws) {
    if (!t.what || out.includes(`<!${t.tag}>`)) continue;
    const esc = t.what.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Not inside an existing <...> label.
    const re = new RegExp(`(^|[^<\\w])(${esc})(?![^<]*>)`, 'i');
    out = out.replace(re, (_, pre, words) => `${pre}<${words}><!${t.tag}>`);
  }
  return out;
}

/** Strategies being written: draft id -> the round, columns, seats and grenades. */
const drafts = new Map();
let draftSeq = 0;

/** "1:35" from seconds left on the round clock. */
const clockText = (secondsLeft) => {
  const s = Math.max(0, Math.round(secondsLeft));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** "The Golden Horde vs ynkesu, Cache, 14 Oct, round 4", or '' when the round's match is unknown. */
async function roundLabelOf(file) {
  try {
    const demoId = matchOfFile(file);
    if (!demoId) return '';
    const d = await matchById(demoId);
    const row = (await roundsOfMatch(d)).find((r) => r.file === file);
    return `${matchLabel(d)}${row ? `, round ${row.round}` : ''}`;
  } catch {
    return '';
  }
}

/** "1:30" (or 90) as seconds since the round went live; `fallback` when not given. */
function clockArg(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(String(value));
  const left = m ? Number(m[1]) * 60 + Number(m[2]) : Number(value);
  if (!Number.isFinite(left)) throw new ToolError(`"${value}" is not a round clock. Use for example 1:30.`);
  return 115 - left;
}

/** "first half" (rounds 1-12), "second half" (13-24), "overtime 1" (25-30) ... */
export const halfOf = (n) => (n <= 12 ? 'first half' : n <= 24 ? 'second half' : `overtime ${Math.ceil((n - 24) / 6)}`);

/** A match round's winner by team name; round files seat the teams either way round. */
const winnerNameIn = (d) => (r) => {
  const id = r.winner === 1 ? r.team1 : r.team2;
  return id === d.t1 ? d.name1 || d.t1 : id === d.t2 ? d.name2 || d.t2 : id;
};

/** The score going into each round of a match, from the rounds the library has. */
function scoresBefore(d, rounds) {
  const winner = winnerNameIn(d);
  const n1 = d.name1 || d.t1;
  const n2 = d.name2 || d.t2;
  const score = { [n1]: 0, [n2]: 0 };
  const out = new Map();
  const missing = rounds.length ? rounds[0].round - 1 : 0;
  for (const r of rounds) {
    out.set(r.file, `${n1} ${score[n1]} - ${score[n2]} ${n2}${missing ? ` (round${missing === 1 ? '' : 's'} 1${missing > 1 ? `-${missing}` : ''} not in the library)` : ''}`);
    const w = winner(r);
    score[w] = (score[w] || 0) + 1;
  }
  return out;
}

/** A round file from match + number, so the model never has to write one. */
async function fileOfMatchRound(match, number) {
  const d = await matchById(match);
  const rounds = await roundsOfMatch(d);
  const n = Math.round(Number(number));
  const hit = rounds.find((r) => r.round === n);
  if (!hit) {
    const have = rounds.map((r) => r.round);
    throw new ToolError(
      `${matchLabel(d)} has no round ${n} in the library. It has ${have.length} rounds: ${have.length ? `${have[0]} to ${have.at(-1)}` : 'none'}${have.length && have.at(-1) - have[0] + 1 !== have.length ? ' (some missing)' : ''}.`
    );
  }
  return hit.file;
}

/**
 * Is a CS2 score the end of a match? Regulation is MR12: first to 13, and 12-12
 * goes to overtime, played in blocks of 6 rounds (first to 4 of a block wins).
 */
export function matchComplete(a, b) {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  if (hi === 13 && lo <= 11) return true;
  if (lo < 12) return false;
  // Overtime: after 12-12, each block of 6 is won at 4 (16-x, 19-x ...) unless it ties at 3-3.
  const over = hi - 12;
  return over % 3 === 1 && hi - lo >= 2;
}

/** What the composer's + menu can attach: team names and players of the library. */
export async function attachChoices() {
  const { teams } = await library();
  const roster = await fetchRoster();
  return {
    teams: teams.map((t) => t.name).sort((a, b) => a.localeCompare(b)),
    players: (roster?.players || []).filter((p) => p.i).map((p) => ({ id: p.i, name: p.k || p.n || p.i })).sort((a, b) => a.name.localeCompare(b.name))
  };
}

/** The newest rounds a team played, for the + menu's round picker. */
export async function roundsOfTeam(teamName, limit = 30) {
  const { payload } = await library();
  const team = await teamOf(teamName);
  const res = await findRounds({ teams: [...idsOfTeam(payload, team)] }, 400);
  const names = teamNames(payload);
  return (res.rounds || []).slice(0, limit).map((r) => ({
    file: r.file,
    label: `${r.mapName} round ${r.round}, ${names.get(r.team1) || r.team1} vs ${names.get(r.team2) || r.team2}`
  }));
}

async function demosOf(team, mapCode) {
  const { payload } = await library();
  return payload.demos
    .filter((d) => d.map === mapCode && (teamNameKey(d.name1, d.t1) === team.key || teamNameKey(d.name2, d.t2) === team.key))
    .map((d) => d.id);
}

/** Scans are the slow part (seconds per map); one per team and map a session. */
const scans = new Map();
async function teamScan(teamName, map, onProgress) {
  const team = await teamOf(teamName);
  const mapCode = mapCodeOf(map);
  const ids = await demosOf(team, mapCode);
  // The demo set is part of the key: a demo uploaded since the last scan makes a new one.
  const key = `${team.key}|${mapCode}|${[...ids].sort().join(',')}`;
  if (!scans.has(key)) {
    for (const k of scans.keys()) if (k.startsWith(`${team.key}|${mapCode}|`)) scans.delete(k);
    scans.set(
      key,
      (async () => {
        const demoIds = ids;
        if (!demoIds.length) throw new ToolError(`${team.name} has no demos on ${MAPS[mapCode]?.name || mapCode}.`);
        const { names } = await library();
        onProgress?.(`Loading ${team.name} on ${MAPS[mapCode]?.name || mapCode}…`);
        const payload = await getStatsPayload(demoIds, { columns: ['roundLibrary', 'roles'] });
        const results = await runAntistratScan({
          properNames: names,
          payload,
          teamKey: team.key,
          mapCode,
          demoIds,
          paceKeys: PACE_TYPES.map((p) => p.key),
          keepRounds: true,
          onProgress: (done, total) => onProgress?.(`Reading ${team.name} on ${MAPS[mapCode]?.name || mapCode}: round ${done} of ${total}…`)
        });
        let report = null;
        return {
          team,
          mapCode,
          demoIds,
          results,
          report() {
            report ||= buildSummaryReport({ extract: results.extract, sections: results.sections, mapCode, teamName: team.name });
            return report;
          }
        };
      })().catch((err) => {
        scans.delete(key);
        throw err;
      })
    );
  }
  return scans.get(key);
}

// ---- the tools -----------------------------------------------------------------

const CONDITION_HELP =
  'Conditions (times are the round clock from "1:55" down to "0:00"): ' +
  '{"players_in":{"zone":"Silo","who":"team"|"opponent","min":1,"max":5,"from":"1:55","to":"1:20"}} (at one moment; a zone list counts together, so "exactly 4 on B and the fifth elsewhere" is one condition: "zone":["B Ramp","B Street"],"min":4,"max":4; "dead":true also counts those killed, where they died), ' +
  '{"utility":{"who":"team"|"opponent","type":"smoke"|"molotov"|"flash"|"he"|"any","zone":"Heaven","from":"1:55","to":"0:00","min":1}}, ' +
  '{"kill":{"by":"team"|"opponent","zone":"...","from":"...","to":"...","min":1}}, {"first_kill":{"by":"team"|"opponent","zone":"..."}}, ' +
  '{"site":"A"|"B"|"none"}, {"plant":true|false}, {"won":true|false}, {"pace":"rush"|"pop"|"contact"|"full-exec"|"default"|"slow-default"|"other"}, {"not":<condition>}, {"any":[<condition>]}. ' +
  'A region the user drew: "region":1 for "zone", who or by "T"|"CT". ' +
  'players_in, utility and kill can time their window from the moment the team got onto a site instead of the clock: "around":"entry","before":15,"after":15 (seconds; "entry_site":"A"|"B" for one site). ' +
  'Example, an A lurk while they hit B: [{"site":"B"},{"players_in":{"zone":"A","who":"team","min":1,"around":"entry","before":15,"after":15}}].';

/** OpenAI-style tool definitions, as the model sees them. */
export const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_teams',
      description: 'Teams in the demo library and the maps each has demos on. Use it to find the exact team name.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Part of a team name; omit for the biggest teams.' } } }
    }
  },
  {
    type: 'function',
    function: {
      name: 'map_zones',
      description: 'The callout names a map knows (positions, the zones that group them, areas). Use these names in query_rounds.',
      parameters: { type: 'object', properties: { map: { type: 'string' } }, required: ['map'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'query_rounds',
      description:
        'Count one team\'s rounds on one map that match conditions, optionally grouped. Returns which rounds were counted, how many were considered, how many matched, the groups with win counts, and a few matching rounds by match and number (to open or show one). ' +
        'team "all" asks every team with 2+ demos on the map the same question at once and ranks them by win rate: use it for "which team is best (or worst) at ...", never one call per team and never antistrat_summary for each team. ' +
        'Example: best B executes on Inferno -> {"team":"all","map":"Inferno","side":"T","buy":"full","where":[{"pace":"full-exec"},{"site":"B"}]}. ' +
        'The antistrat documents count over these pools, so a check of a document number must use the same one or it will differ without being wrong: ' +
        'pace ("Rush 11% (12 rounds)"): side T, buy "bought", vs_buy any, group_by pace; ' +
        'T site rounds ("Win 76% of B rounds"): side T, buy full, vs_buy any, group_by site; ' +
        'CT against hits ("Win 45% against A hits (9 of 20)"): side CT, buy full, vs_buy full, group_by site; ' +
        'baselines and weaknesses: buy full, vs_buy full. ' +
        'To check a whole document, call review_antistrat_document instead: it recounts every point with the pool that point was written from. ' +
        CONDITION_HELP,
      parameters: {
        type: 'object',
        properties: {
          team: { type: 'string', description: 'A team, or "all" to rank every team on the map.' },
          map: { type: 'string' },
          min_demos: { type: 'number', description: 'With team "all": only teams with at least this many demos on the map (default 2).' },
          side: { type: 'string', enum: ['T', 'CT', 'any'] },
          buy: { type: 'string', enum: ['full', 'force', 'half', 'eco', 'pistol', 'bought', 'any'], description: "The team's buy. bought = half, force or full." },
          vs_buy: { type: 'string', enum: ['full', 'force', 'half', 'eco', 'pistol', 'any'], description: "The other team's buy." },
          where: { type: 'array', items: { type: 'object' }, description: 'Conditions that must all hold.' },
          group_by: { type: 'string', enum: ['site', 'won', 'pace', 'plant', 'first_kill', 'buy', 'side'] }
        },
        required: ['team', 'map']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'antistrat_summary',
      description:
        "The antistrat sheet for a team on a map: positions, pace, tells, default utility, dangerous rounds, buys, site rounds, lurks, players, and opinions built from them. Each point says how many rounds back it. Slow the first time (it reads every round).",
      parameters: {
        type: 'object',
        properties: { team: { type: 'string' }, map: { type: 'string' }, side: { type: 'string', enum: ['T', 'CT', 'both'] } },
        required: ['team', 'map']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_antistrat_document',
      description: "Write one antistrat document for a team on one or more maps into your team's Documents. The title carries the date. It only saves; reviewing it is a separate step the user must ask for.",
      parameters: {
        type: 'object',
        properties: {
          team: { type: 'string' },
          maps: { type: 'array', items: { type: 'string' } },
          style: { type: 'string', enum: ['full', 'outline', 'sixpack'] },
          side: { type: 'string', enum: ['T', 'CT', 'both'], description: 'Only one side when the user asks for one (default both).' },
          gifs: { type: 'number', description: 'GIF highlights per map, 0 to 6. Only if asked.' }
        },
        required: ['team', 'maps']
      }
    }
  }
];

const BUYS = ['full', 'force', 'half', 'eco', 'pistol', 'any'];
// The stored economy digit: 0 pistol, 1 eco (shared/roundId.js ECONOMIES).
const BUY_CODE = { pistol: 0, eco: 1, half: 2, force: 3, full: 4 };

/** The Database's columns an answer usually needs; others can be named in `columns`. */
const PLAYER_COLUMNS = ['name', 'teamLabel', 'rounds', 'rating', 'kast', 'adr', 'kills', 'deaths', 'kd', 'impact', 'openKills', 'openDeaths', 'a4r', 'a4aim', 'utilDmgPerRound', 'flashHitRate', 'awpAccuracy'];
const TEAM_COLUMNS = ['name', 'rounds', 'matches', 'avgRating', 'winrate', 'ctWinrate', 'tWinrate'];

/** Every Database column the site's catalogue knows, by key, with what it means. */
const columnInfo = (table) => {
  const out = new Map();
  for (const c of table === 'teams' ? TEAM_COLUMN_INFO : PLAYER_COLUMN_INFO) {
    for (const key of c.keys || [c.key]) out.set(key, { label: c.label, about: c.about, family: c.family });
  }
  return out;
};
/** The 20 kill and 20 death type shares are one line, not 40 names, to keep the prompt short. */
const columnList = (table) => {
  const plain = [...columnInfo(table)]
    .filter(([, c]) => !c.family)
    .map(([key, c]) => (c.label && c.label !== key ? `${key} (${c.label})` : key))
    .join(', ');
  if (table === 'teams') return plain;
  const reasons = DEATH_REASONS.map((r) => r.id).join(', ');
  return `${plain}; deathType_<reason> (% of deaths that were that type) and killType_<reason> (% of kills where the victim died that way), reason one of: ${reasons}`;
};
/** Columns that only make sense next to the counts behind them. */
const COLUMN_SAMPLES = {
  akpr: ['akprKills', 'akprRounds'],
  killRating: ['kqN'],
  deathRating: ['dqN'],
  apm: ['apmT'],
  apmKill: ['apmKillT'],
  apmDeath: ['apmDeathT'],
  apmDuel: ['apmDuelT'],
  apmKey: ['apmT'],
  apmMouse: ['apmT']
};
const columnSamples = (key) =>
  COLUMN_SAMPLES[key] ||
  (key.startsWith('deathType_') ? ['deathTypedN'] : key.startsWith('killType_') ? ['killTypedN'] : []);

TOOLS.push(
  {
    type: 'function',
    function: {
      name: 'database_query',
      description:
        "The Database page: one row per player or per team, pooled over every match that fits the filters. Use it for ratings, ADR, KAST, opening duels, utility damage, AWP accuracy and the like. " +
        `Default player columns: ${PLAYER_COLUMNS.join(', ')}. Default team columns: ${TEAM_COLUMNS.join(', ')}. ` +
        `Every other column is asked for by key in "columns" and can be sorted on with "sort_by". Player columns: ${columnList('players')}. Team columns: ${columnList('teams')}. ` +
        'There is no per-map column: to compare maps, call once per map with the "map" filter. The answer explains each extra column. Before saying a statistic does not exist, look for it in these lists.',
      parameters: {
        type: 'object',
        properties: {
          table: { type: 'string', enum: ['players', 'teams'] },
          map: { type: 'string', description: 'One map, or omit for all maps.' },
          side: { type: 'string', enum: ['T', 'CT', 'any'] },
          buy: { type: 'string', enum: BUYS, description: "The subject's buy." },
          vs_buy: { type: 'string', enum: BUYS, description: "The other team's buy." },
          result: { type: 'string', enum: ['won', 'lost', 'any'], description: 'Only rounds the subject won or lost.' },
          team: { type: 'string', description: "Only this team's rounds (players: their stats while playing for it)." },
          date_from: { type: 'string', description: 'YYYY-MM-DD' },
          date_to: { type: 'string', description: 'YYYY-MM-DD' },
          rank_own: { type: 'string', description: 'World rank of the subject team, for example "20" or "10-30".' },
          rank_opp: { type: 'string', description: 'World rank of the other team.' },
          min_rounds: { type: 'number' },
          columns: { type: 'array', items: { type: 'string' } },
          sort_by: { type: 'string' },
          limit: { type: 'number', description: 'Rows to return, at most 40.' }
        },
        required: ['table']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_matches',
      description:
        'The matches (games) in the library: one per demo, a team against a team on one map. Each has an id for match_summary and find_rounds. Newest first, or random: true for a random pick. Use this, not find_rounds, for anything about a game or match.',
      parameters: {
        type: 'object',
        properties: {
          team: { type: 'string' },
          opponent: { type: 'string', description: 'Only matches against this team (needs team).' },
          map: { type: 'string' },
          random: { type: 'boolean', description: 'Pick at random from the matches that fit.' },
          limit: { type: 'number', description: 'How many, default 10, at most 30.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'match_summary',
      description:
        "One match: the score, the score at half time, how many of its rounds the library has and whether that looks like the whole match, who won each round, and every player's stats over this match only (rating, kills, deaths, ADR, KAST), best first. Use it for a game's scoreline, top performer or length.",
      parameters: { type: 'object', properties: { match: { type: 'string', description: 'A match id from list_matches or find_rounds.' } }, required: ['match'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'find_rounds',
      description:
        'Search the round library. Returns rounds with their file (for screenshot_round and round_details), the match they belong to, map, round number, teams, buys and who won. Filter by match, team, opponent, player, map, who won and buys. Rounds with the same team names can come from different matches: only the match id says which game a round is from.',
      parameters: {
        type: 'object',
        properties: {
          match: { type: 'string', description: 'Only the rounds of this match (an id from list_matches), in order.' },
          team: { type: 'string' },
          opponent: { type: 'string', description: 'Only rounds against this team (needs team).' },
          player: { type: 'string', description: 'A player name (any team).' },
          map: { type: 'string' },
          won_by: { type: 'string', enum: ['team', 'opponent', 'any'], description: 'Relative to "team".' },
          buy: { type: 'string', enum: BUYS, description: "The team's buy." },
          limit: { type: 'number', description: 'At most 30.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'round_details',
      description: "One round's record: the score going into it and which half, each player, kills with weapons and clock times, grenades thrown, the bomb. No positions: for who went where, use round_timeline.",
      parameters: { type: 'object', properties: { round: { type: 'string' } }, required: ['round'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'show_round',
      description:
        "Put a round in the chat for the user to watch: a small radar player they can play, pause and scrub, opening at from (or paused at at, as a still picture of that moment). Use it whenever you talk about a round or a moment the user would want to see: the rounds you compare, the play you describe, the setup you point at. You do not see it; it is for the user.",
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Clock to start from, for example 1:30 (default the start).' },
          to: { type: 'string', description: 'Clock to stop at, for example 0:50 (default the end).' },
          at: { type: 'string', description: 'Open paused at this clock instead, as a still of that moment.' },
          caption: { type: 'string', description: 'One short line on what to look at.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'strategy_draft',
      description:
        "Start writing a round's execute into the team's stratbook as a strategy, the way a coach would. Finds the execute (the burst of utility that starts it, call_at) unless you give from, and returns: the stratbook's columns with the player in each and where he waits at the call, the side's grenades from the call on with their clock time, where each is thrown from and a tag to link it, the call and economy types allowed, and how to write the notes. Then read the round from call_at (round_timeline), write one note per column, and call save_strategy.",
      parameters: {
        type: 'object',
        properties: {
          side: { type: 'string', enum: ['T', 'CT'], description: 'Which side of the round to write up.' },
          from: { type: 'string', description: 'Where the strategy starts, when the user says ("the execute begins around 0:30" -> "0:30"). Leave out to find the execute.' },
          to: { type: 'string', description: '...to this clock.' }
        },
        required: ['side']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'save_strategy',
      description:
        "Save the strategy you wrote from a strategy_draft into the team's stratbook. Each note is that column's player's part of the round as a sequence a player can follow during a round: what they buy or carry if it matters, where they go and when (round clock), what they hold, what they throw (link each grenade with its tag, written <label><!tag>, for example <Window smoke><!t3>), and what they do on the call. One to four short sentences per column.",
      parameters: {
        type: 'object',
        properties: {
          draft: { type: 'string', description: 'The draft id from strategy_draft.' },
          name: { type: 'string', description: 'A short strategy name, as a coach would call it (for example "B split with mid smoke").' },
          category: { type: 'string', description: 'One of the call types strategy_draft listed.' },
          economy: { type: 'string', description: 'One of the economy types strategy_draft listed.' },
          description: { type: 'string', description: 'One or two sentences: the idea of the strategy and when to call it.' },
          notes: {
            type: 'array',
            items: { type: 'object', properties: { column: { type: 'string' }, text: { type: 'string' } }, required: ['column', 'text'] },
            description: 'One per stratbook column, by the column names strategy_draft gave.'
          }
        },
        required: ['draft', 'name', 'category', 'economy', 'notes']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'round_timeline',
      description:
        "Watch one round: where every player of both teams went and when (each move to a new place, with the clock), both teams' shape every 10 seconds (how many players where, and who is alone), every grenade with where it landed, every kill with where both players stood, the plant, the score going in, and the round's pace compared with the same team's other rounds with the same buys (when they got onto a site, first kill, utility by 1:20, against their usual). Use it for what happened in a round, what a team did, how two rounds differ, and whether a round was fast or slow. Give match and number (or a round file). team picks whose view (default: the first team of the match; both teams' players are in it either way).",
      parameters: {
        type: 'object',
        properties: {
          team: { type: 'string', description: 'The team to read the round for (its pace is compared with its own rounds).' },
          from: { type: 'string', description: 'Only events from this clock (for example 1:30)...' },
          to: { type: 'string', description: '...to this clock (for example 0:50).' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'round_value',
      description:
        "Price a round: which kills, plants and defuses moved the round most, by how many points of win chance, and why (players alive, health, equipment, bomb...). For each kill it gives both players' win chance in that gunfight as it turned (xK in the moment) and whether it was an upset, even or expected. Also each player's net gain and the costliest mistakes the coach flagged. Use it to judge what was good or bad in a round, and to find the moments worth looking at. Use a file from find_rounds.",
      parameters: {
        type: 'object',
        properties: {
          round: { type: 'string', description: 'A round file from find_rounds.' },
          moments: { type: 'number', description: 'How many of the biggest swings to list (default 8, at most 25).' }
        },
        required: ['round']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'moment_value',
      description:
        "One clock time of a round, priced: each side's win chance, what is separating the sides, every gunfight open at that tick with each player's win chance in it, and each fighter's xK (their win chances summed over the fights they are in; in a 1v1 it is the win chance). Call it at two clock times to see how a fight or a position changed. Use a file from find_rounds.",
      parameters: {
        type: 'object',
        properties: {
          round: { type: 'string', description: 'A round file from find_rounds.' },
          clock: { type: 'string', description: 'Round clock, for example 1:20. 1:55 is the start of the live round.' }
        },
        required: ['round', 'clock']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'round_moves',
      description:
        "A round as it happened, with no labels: each player's path (the places he held, with the clock), both sides' shape every 10 seconds, every grenade and where it landed, every kill and where, the plant. Read it to make your own reading of each side's plays before round_plays checks it. Desktop app only.",
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'round_plays',
      description:
        "What each side did in a round, as plays: which parts were the side's default and which were plays (an execute, split, rush or contact hit, a fake, a lurk, a rotation, a stack, a push, a retake, a save, the post-plant), when, by whom, how common each is on the map, and what each did to the side's round win chance, with a summary in plain words. Send your own reading from round_moves as guess: the result checks it (right, wrong, missed, and the definitions of what you missed). Each play has an id (T1, CT2) for play_review. Desktop app only.",
      parameters: {
        type: 'object',
        properties: {
          guess: {
            type: 'array',
            description: 'Your reading of the plays before you see them: one item per play.',
            items: {
              type: 'object',
              properties: {
                side: { type: 'string', enum: ['T', 'CT'] },
                kind: { type: 'string', enum: PLAY_KINDS },
                site: { type: 'string', enum: ['A', 'B'], description: 'For hits, stacks and retakes.' },
                clock: { type: 'string', description: 'When it started, for example 1:05.' }
              },
              required: ['side', 'kind']
            }
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'play_review',
      description:
        "Was one play good or bad, and how could it have gone better: the rounds most like this one when the play started (Similar Rounds: same map and buys, players where these stood, holding what these held, having thrown what these threw), what the same side chose from there and how each choice went (rounds won, win-chance change), how this play went against the rounds that chose the same, which grenades and timings went with winning (with counts), a verdict and improvements. Name the play by its id from round_plays. Send your own verdict first as guess: the result checks it. Desktop app only.",
      parameters: {
        type: 'object',
        properties: {
          play: { type: 'string', description: 'The play id from round_plays, for example T2.' },
          guess: {
            type: 'object',
            description: 'Your verdict before you see the numbers.',
            properties: {
              verdict: { type: 'string', enum: ['good', 'bad', 'mixed'] },
              why: { type: 'string', description: 'One line: what you expect the numbers to show.' }
            },
            required: ['verdict']
          }
        },
        required: ['play']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'team_documents',
      description:
        "The user's team documents (antistrat sheets, notes). Without \"title\" or \"id\" lists them, newest first, each with its id and date; with one of them reads that document as text. Documents can share a title: the newest is used unless you pass an id.",
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          id: { type: 'string', description: 'A document id from the list.' },
          part: { type: 'number', description: 'A long document comes in parts: 1 (default), then the next part the answer names.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'team_rankings',
      description: 'The VRS world ranking (rank, team, points). Use it for who is a top 10 or top 30 team.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Part of a team name.' }, top: { type: 'number', description: 'How many to list, default 20.' } } }
    }
  },
  {
    type: 'function',
    function: {
      name: 'recall_earlier',
      description: 'Read an earlier question of this chat that was folded into the summary to make room. No arguments: lists the folded questions by number. question: n returns that question, its whole answer and its tool calls.',
      parameters: { type: 'object', properties: { question: { type: 'number', description: 'Number from the list (1 = the oldest folded question).' } } }
    }
  },
  {
    type: 'function',
    function: {
      name: 'site_map',
      description: 'Every page of aim4 and what it shows, with links. Use it to point the user to the right page, or to find which tool covers a question.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'classify_rounds',
      description:
        "What kind of hit each of a team's T rounds on a map was, read from where the players walked: execute (one lane, 3+ grenades onto the site before the entry), split (the entry came from 2+ lanes at once), rush, contact (one lane, little utility) or no hit. Players who arrive late are joiners, not a lane. Returns counts and win rates per kind and site, and the best rounds of each kind (won, planted, players kept, speed) with match and number to show. Use it for 'B execute vs B split', 'their best A splits', or 'which team has the best B executes' (team: \"all\").",
      parameters: {
        type: 'object',
        properties: {
          team: { type: 'string', description: 'A team, or "all" to compare every team with 2+ demos on the map.' },
          map: { type: 'string' },
          kind: { type: 'string', enum: ROUND_KINDS, description: 'Only this kind.' },
          site: { type: 'string', enum: ['A', 'B'] },
          full_buy: { type: 'boolean', description: 'Only rounds where both teams had a full buy.' },
          best: { type: 'number', description: 'Best rounds listed per kind and site, default 3.' }
        },
        required: ['team', 'map']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'player_patterns',
      description:
        "How each player of a team plays one map (or map \"all\": every map the team has demos on), read from the rounds: where he starts, whether he looks for early fights and where, whether he plays alone, his opening duels, whether his deaths get traded and whether he trades, the utility he throws and when, CT rotations and T lurks, each with 'in X of N rounds', and what to do against him. Use it to write player notes in a coach's words instead of a most-played position.",
      parameters: {
        type: 'object',
        properties: {
          team: { type: 'string' },
          map: { type: 'string' },
          side: { type: 'string', enum: ['T', 'CT', 'both'] },
          player: { type: 'string', description: 'Only this player (part of the name).' },
          all_buys: { type: 'boolean', description: 'Count every buy; by default only full-buy rounds.' },
          brief: { type: 'boolean', description: 'Only where each player starts. Use it with map "all" for "where do their players play" over every map: one call, small answer.' }
        },
        required: ['team', 'map']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'find_weaknesses',
      description:
        "Where a team loses on one map and side, measured from its rounds: sites or paces they lose more than their usual, spots where they lose their fights, where their opening deaths pile up, ranked. Also their numbers in retakes or post-plants, after losing the opening duel, anti-ecos and forces, and the exploitable tells from the antistrat. Use it for any question about weaknesses or how to beat a team.",
      parameters: {
        type: 'object',
        properties: { team: { type: 'string' }, map: { type: 'string' }, side: { type: 'string', enum: ['T', 'CT', 'both'] } },
        required: ['team', 'map']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'review_antistrat_document',
      description:
        "Check one of the user's antistrat documents: wrong arithmetic, impossible counts, points on too few rounds, duplicates, numbers that changed or are not in the current data, strong points it is missing, empty sections. Returns the document's outline (numbered points) and the issues.",
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'The document title, or part of it (team_documents lists them). Several with one title: the newest is used.' },
          id: { type: 'string', description: 'A document id from team_documents, instead of the title.' },
          team: { type: 'string', description: 'Only when the title does not say which team it is about.' },
          maps: { type: 'array', items: { type: 'string' }, description: 'Only when the title does not say the maps.' },
          part: { type: 'number', description: 'A long review comes in parts (issues, then the outline): 1 (default), then the next part the answer names. Later parts reuse the review, nothing is counted again.' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'rewrite_antistrat_document',
      description:
        'Save a changed version of a document you reviewed. To change part of it (fill a section, fix, drop or add points), send edits, which name points by the review\'s numbers and sections by its "## " headings; everything else is kept as it is, links and layout included. To reorganise the whole document, send every section instead, with its points, in the order they should read. ' +
        'Numbers must be copied from the review (the document or its "current data" lines) or from a query you ran this turn; any other number is refused, and the refusal names the point. New points get the round links of the point they read like. ' +
        'Every call for the same reviewed document adds to one "Reviewed:" copy: edits add to the earlier edits, and a section sent again with the same heading replaces the old one. A long document\'s sections go in parts of about 3 to 5 per call. final false keeps what is sent without saving until a later call.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'The reviewed document.' },
          id: { type: 'string', description: 'The reviewed document id, instead of the title.' },
          final: { type: 'boolean', description: 'false: keep what is sent and wait for more. true or omitted: join everything sent so far and save.' },
          mode: { type: 'string', enum: ['copy', 'replace'], description: 'copy (default) saves a new document next to it; replace overwrites it.' },
          edits: {
            type: 'array',
            description:
              'Changes, by the review\'s outline. set_section {section, points}: the section holds these points (fills an empty one, replaces all of a full one). replace_point {point, text}. delete_point {point}. add_points {after, points} after a point, or {section, points} at the end of a section. rename_section {section, heading}. add_section {side, heading, points}: a new section at the end of that side, or after the section "after" names.',
            items: {
              type: 'object',
              properties: {
                op: { type: 'string', enum: ['set_section', 'replace_point', 'delete_point', 'add_points', 'rename_section', 'add_section'] },
                section: { type: 'string', description: 'A heading as the review writes it after "## ", for example "Nuke T side / Notes".' },
                point: { type: 'number', description: 'A point number from the review.' },
                side: { type: 'string', description: 'A side heading, for example "Nuke T side".' },
                after: { type: ['number', 'string'], description: 'add_points: the point number to add after. add_section: the section to add after.' },
                text: { type: 'string' },
                points: { type: 'array', items: { type: 'string' } },
                heading: { type: 'string', description: 'The new heading.' }
              },
              required: ['op']
            }
          },
          sections: {
            type: 'array',
            items: {
              type: 'object',
              properties: { side: { type: 'string', description: 'For example "Nuke T side".' }, heading: { type: 'string' }, points: { type: 'array', items: { type: 'string' } } },
              required: ['heading', 'points']
            }
          }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'queue_antistrat_documents',
      description:
        "Create several antistrat documents in a row: one document per job, each a team on one or more maps. maps can be [\"all\"] for every map the team has at least 3 demos on.  a job that fails does not stop the rest.",
      parameters: {
        type: 'object',
        properties: {
          jobs: {
            type: 'array',
            items: {
              type: 'object',
              properties: { team: { type: 'string' }, maps: { type: 'array', items: { type: 'string' } }, style: { type: 'string', enum: ['full', 'outline', 'sixpack'] }, side: { type: 'string', enum: ['T', 'CT', 'both'] }, gifs: { type: 'number' } },
              required: ['team', 'maps']
            }
          }
        },
        required: ['jobs']
      }
    }
  }
);

TOOLS.push(
  {
    type: 'function',
    function: {
      name: 'refresh_library',
      description:
        'Read the demo library again, now: demos uploaded since the chat started appear, and every team read is redone on its next use. Use it when the user says they uploaded demos, asks to refresh or reload the library, or says a team has demos the tools did not find. Returns the totals and the newest matches.',
      parameters: { type: 'object', properties: { team: { type: 'string', description: 'Optional: also list this team (part of a name) and its maps.' } } }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_playlists',
      description:
        "The user's round playlists (their own, and their team's shared ones): id, name, how many rounds, private or team. With id or name, that playlist's rounds by match and number.",
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, name: { type: 'string', description: 'A playlist name, or part of it.' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'save_playlist',
      description:
        'Create a round playlist (no id or name of an existing one) or edit one (id, or its exact name): rename it, share it with the team or make it private, add rounds, remove rounds, or replace them all. ' +
        'Rounds are given by match and number ({"match":"<id>","number":7}) or as round files from find_rounds. add_from "last_result" adds every round the last tool you ran matched (a scout_rounds search with all its "more" parts, or a query_rounds, classify_rounds, find_rounds or player_patterns answer), so "make a playlist of those rounds" is one call after the query.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The playlist to edit (list_playlists). Leave out to create one.' },
          name: { type: 'string', description: 'The name for a new playlist, or the new name when editing.' },
          scope: { type: 'string', enum: ['private', 'team'], description: 'team shares it with everyone on the team.' },
          add: { type: 'array', items: { type: 'object', properties: { match: { type: 'string' }, number: { type: 'number' }, round: { type: 'string' } } }, description: 'Rounds to add.' },
          add_from: { type: 'string', enum: ['last_result'], description: 'Also add every round the last tool answer matched.' },
          remove: { type: 'array', items: { type: 'object', properties: { match: { type: 'string' }, number: { type: 'number' }, round: { type: 'string' } } }, description: 'Rounds to take out.' },
          replace: { type: 'boolean', description: 'The playlist becomes exactly the added rounds (the old ones go).' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'delete_playlist',
      description: "Delete one of the user's round playlists, by id (list_playlists) or exact name. The rounds themselves stay in the library.",
      parameters: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } }
    }
  }
);

TOOLS.push(
  {
    type: 'function',
    function: {
      name: 'scout_rounds',
      description:
        'Find rounds by anything, across the library or one team, in one call: buys, the enemy, who won, how cleanly, players alive, the first kill, the plant, how it ended, the kind of hit, positions and utility. Returns rounds by match and number with a line on what the side did; they are the "last_result" for save_playlist. ' +
        'The round is read for team, else side, else the winner: buy, result, dominance and gap are that one\'s. ' +
        'Dominance is how cleanly a side won: 100 gave up no win chance, 75 about one player lost, a lost round reads 0. gap counts players alive after every kill: never_below 0 never fewer than the other side (never 4v5), -1 never two fewer, reaches 2 two more at some point (5v3); a count undone within grace seconds (default 2: a trade) does not count. ' +
        'Examples. HAVU\'s cleanest T wins on Dust2 against the top 20: {"team":"HAVU","map":"Dust2","side":"T","result":"won","dominance":{"min":75},"rank_opp":"20","sort":"dominance"}. CT anti-eco wins: {"map":"Anubis","side":"CT","result":"won","buy":"full","vs_buy":"low","count":10}. Full B executes with nobody mid: {"map":"Dust2","side":"T","hit":"execute","site":"B","where":[{"not":{"players_in":{"zone":"T Mid","who":"team","around":"entry","before":20,"after":10}}}]}.',
      parameters: {
        type: 'object',
        properties: {
          map: { type: 'string' },
          team: { type: 'string' },
          opponent: { type: 'string', description: 'The enemy.' },
          player: { type: 'string' },
          side: { type: 'string', enum: ['T', 'CT'] },
          buy: { type: 'string', description: 'full, force, half, eco, pistol, low (eco, half or force), bought (half, force or full), or several joined by commas.' },
          vs_buy: { type: 'string', description: 'The other side\'s buy.' },
          awp: { type: 'string', enum: ['team', 'opponent', 'both', 'none'] },
          result: { type: 'string', enum: ['won', 'lost'] },
          winner: { type: 'string', enum: ['T', 'CT'] },
          dominance: { type: 'object', properties: { min: { type: 'number' }, max: { type: 'number' } } },
          gap: { type: 'object', properties: { never_below: { type: 'number' }, reaches: { type: 'number' }, grace: { type: 'number' } } },
          prefer: { type: 'boolean', description: 'The gap is a preference: fill up with rounds that pass the rest, marked.' },
          first_kill: { type: 'string', enum: ['team', 'opponent'] },
          first_kill_by: { type: 'string', description: 'At this clock or earlier, for example 1:30.' },
          plant: { type: 'string', description: 'true, false, "A" or "B".' },
          plant_by: { type: 'string', description: 'At this clock or earlier.' },
          ended_by: { type: 'string', enum: ['elimination', 'bomb', 'defuse', 'time'] },
          kills: { type: 'object', properties: { player: { type: 'string' }, min: { type: 'number' } }, description: 'A player with at least min kills (no player: anyone on the side).' },
          round_from: { type: 'number' },
          round_to: { type: 'number' },
          date_from: { type: 'string', description: 'YYYY-MM-DD' },
          date_to: { type: 'string' },
          rank_own: { type: 'string', description: 'World rank, for example "20" or "10-30".' },
          rank_opp: { type: 'string' },
          not_in_playlist: { type: 'string', description: 'Leave out this playlist\'s rounds, to find more.' },
          hit: { type: 'string', enum: ['execute', 'split', 'rush', 'contact', 'no-hit'], description: 'The T hit (for a CT side, the hit faced).' },
          site: { type: 'string', enum: ['A', 'B'], description: 'The site the Ts went for.' },
          where: { type: 'array', items: { type: 'object' }, description: 'The conditions of query_rounds ("team" is the side read).' },
          sort: { type: 'string', enum: ['random', 'dominance', 'newest'] },
          count: { type: 'number', description: 'Default 8, at most 30.' },
          all: { type: 'boolean', description: 'Every round that fits, not a pick ("all rounds where..."): reads the whole pool, shows a few and keeps all of them as the last result.' },
          more: { type: 'number', description: 'The next rounds of the same search: 1, then 2.' },
          describe: { type: 'boolean', description: 'The line on what the side did: on by default up to 12 rounds.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'round_briefs',
      description:
        "What one side did in each of several rounds: draft, a coach's line worked out from the round, then where its players stood and the grenades it threw, to check it against. " +
        'Give a playlist (id or name) or rounds by match and number. Use it to write a note per round (write_round_notes); for one round in depth use round_timeline. Rounds come in parts, and note_now is the note a round already has.',
      parameters: {
        type: 'object',
        properties: {
          playlist: { type: 'string', description: 'A playlist id or name (list_playlists).' },
          rounds: { type: 'array', items: { type: 'object', properties: { match: { type: 'string' }, number: { type: 'number' }, round: { type: 'string' } } } },
          side: { type: 'string', enum: ['T', 'CT'], description: 'Whose play to describe (default T).' },
          missing_only: { type: 'boolean', description: 'Only the rounds with no note yet.' },
          part: { type: 'number', description: 'Rounds come 8 at a time: 1 (default), then the next part the answer names.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_round_notes',
      description:
        "Write a note on rounds, at a clock time (default 1:55, the start of the round), where the round viewer shows it. One note per round: one line in a coach's words naming the call, for example \"Full 5B execute with smoke door + molotov backsite\" or \"Slow default into short pop with 2 smokes & 1 late long lurk\". A note with kills, a result or the other team is sent back to rewrite. " +
        'A note this tool wrote earlier on the same round is replaced, so writing again corrects it. delete: true (no text) removes this tool\'s note from that round. The user\'s own notes are never changed or removed. Several rounds in one call.',
      parameters: {
        type: 'object',
        properties: {
          notes: {
            type: 'array',
            items: {
              type: 'object',
              properties: { match: { type: 'string' }, number: { type: 'number' }, round: { type: 'string' }, text: { type: 'string' }, at: { type: 'string', description: 'Round clock, default 1:55.' }, delete: { type: 'boolean', description: 'Remove the note this tool wrote on the round instead of writing one.' } }
            }
          }
        },
        required: ['notes']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'make_gif',
      description:
        "A GIF of part of a round, saved to the user's Bookmarks and shown in the chat with a share link. 2d (default) is the radar; 3d follows one player. 3 to 12 seconds; from and to are round clock times.",
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string' },
          to: { type: 'string' },
          view: { type: 'string', enum: ['2d', '3d'] },
          player: { type: 'string', description: '3d: who to follow.' },
          camera: { type: 'string', enum: ['first_person', 'third_person'] },
          quality: { type: 'number', description: '1 to 3 (default).' },
          title: { type: 'string' },
          description: { type: 'string' }
        },
        required: ['from', 'to']
      }
    }
  }
);

/** Offered only when the running model can read pictures. */
export const VISION_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'screenshot_round',
      description:
        'Look at one moment of a round: a picture of the radar with every player, their facing, weapons, grenades and the bomb, and the same moment as text. Use a file from find_rounds and a round clock time (1:55 is the start of the live round). Use it to check positions, setups and what a utility lineup did. Take a second picture at another clock to see what changed.',
      parameters: {
        type: 'object',
        properties: {
          round: { type: 'string', description: 'A round file from find_rounds.' },
          clock: { type: 'string', description: 'Round clock, for example 1:20.' },
          view: { type: 'string', enum: ['players', 'map'], description: 'players (default) zooms onto where the players are; map shows the whole radar.' },
          show: { type: 'boolean', description: 'Also show this moment to the user in the chat (as a still they can play on from).' }
        },
        required: ['round', 'clock']
      }
    }
  }
];

/**
 * Tools that read one round take it by match and round number as well as by
 * file. The model used to build file names itself ("...-155-CCH-15_...") from
 * the pattern of other files and got "Round not found"; a number cannot be
 * guessed wrong that way.
 */
const ROUND_TOOLS = new Set(['round_details', 'round_timeline', 'round_value', 'moment_value', 'round_moves', 'round_plays', 'play_review', 'screenshot_round', 'show_round', 'strategy_draft', 'make_gif']);
for (const t of [...TOOLS, ...VISION_TOOLS]) {
  if (!ROUND_TOOLS.has(t.function.name)) continue;
  const p = t.function.parameters;
  p.properties = {
    match: { type: 'string', description: 'A match id (list_matches).' },
    number: { type: 'number', description: 'The round number in that match.' },
    ...p.properties,
    round: { type: 'string', description: 'Or a round file from find_rounds, copied exactly. Never write one yourself.' }
  };
  p.required = (p.required || []).filter((k) => k !== 'round');
}

/** The tool definitions for a model, with or without vision. */
export const toolsFor = ({ vision = false } = {}) => (vision ? [...TOOLS, ...VISION_TOOLS] : TOOLS);

const SITE_PAGES = [
  { page: 'Demo library', link: '/demos', about: 'Every uploaded match and round, with the round viewer (2D and 3D).' },
  { page: 'Database', link: '/database', about: 'Player and team tables with filters and columns (database_query reads this).' },
  { page: 'Pattern Finder', link: '/patterns', about: 'Search rounds by position, utility and timing.' },
  { page: 'Antistrat', link: '/patterns?chapter=antistrat', about: 'Team scouting sheets per map (antistrat_summary reads this).' },
  { page: 'Player scouting', link: '/patterns?chapter=scout', about: 'One player at a time: roles, positions, habits.' },
  { page: 'Charts', link: '/patterns?chapter=charts', about: 'Scatter and bar charts over the Database columns.' },
  { page: 'Team documents', link: '/team/documents', about: "The team's written notes and generated sheets (team_documents reads these)." },
  { page: 'Bookmarks', link: '/bookmarks', about: 'Playlists, and Visual Notes (?tab=gifs).' },
  { page: 'Aim trainer', link: '/trainer', about: 'Aim scenarios and routines.' }
];

/** Cut a result to what fits the model's context, saying so when it was cut. */
function fit(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}… [cut: the rest did not fit]`;
}

const STYLES = ['full', 'outline', 'sixpack'];
const styleTitle = (style) => (style === 'sixpack' ? 'Sixpack' : style === 'outline' ? 'Outline' : 'Summary');
const mapName = (code) => MAPS[code]?.name || code;

/** The team the user's documents go to. */
async function myTeam() {
  const myTeams = await fetchTeams();
  const dest = myTeams?.[0];
  if (!dest) throw new ToolError('The user is not in a team, so there is nowhere to save documents.');
  return dest;
}

/**
 * The sheet for a team on a map as the review compares points: fresh, with rounds, written in the
 * given styles. A sixpack or outline words its points its own way ("B flash and B Doors smoke →
 * most likely B (14 of 17)"); checked only against the full sheet's wording, a sixpack made a
 * minute earlier came back with 18 "unbacked" points.
 */
function freshPoints(scan, styles = ['full']) {
  const seen = new Set();
  const out = [];
  for (const style of styles) {
    const spec = { teamName: scan.team.name, mapCode: scan.mapCode, categories: SUMMARY_CATEGORIES.map((c) => c.key), report: scan.report(), links: true };
    const html = style === 'sixpack' ? buildSixpackDocHtml([spec], escapeHtml) : style === 'outline' ? buildOutlineDocHtml(spec, escapeHtml) : buildSummaryDocHtml(spec, escapeHtml);
    for (const p of pointsFromSummaryHtml(html)) {
      const key = `${p.side}|${p.section}|${p.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...p, side: `${mapName(scan.mapCode)} ${p.side}`.trim() });
    }
  }
  return out;
}

/** The style a generated document was written in, from its title ("Sixpack: ...", "Reviewed: Outline: ..."). */
export function styleOfTitle(title) {
  const t = String(title || '').replace(/^\s*reviewed:\s*/i, '');
  return /^\s*sixpack:/i.test(t) ? 'sixpack' : /^\s*outline:/i.test(t) ? 'outline' : 'full';
}

/** Characters of one part of a long answer (a document, a review): the rest comes with part 2, 3 ... */
export const PART_CHARS = 9000;

/** Lines cut into parts of about PART_CHARS on line ends; the asked part (1-based) and how many there are. */
export function partOf(lines, part = 1, size = PART_CHARS) {
  const parts = [[]];
  let used = 0;
  for (const line of lines) {
    const len = String(line).length + 1;
    if (used + len > size && parts.at(-1).length) {
      parts.push([]);
      used = 0;
    }
    parts.at(-1).push(line);
    used += len;
  }
  const n = Math.max(1, Math.min(parts.length, Math.round(Number(part)) || 1));
  return { lines: parts[n - 1], part: n, parts: parts.length };
}

/** "part 1 of 3" and how to get the next one, for a result that comes in parts. */
const partNote = (p) => (p.parts > 1 ? { part: `${p.part} of ${p.parts}`, ...(p.part < p.parts ? { next: `Call again with part ${p.part + 1} for the rest.` } : {}) } : {});

/** Build one antistrat document and save it. */
/** "T", "CT" or "both" from what the model passed. */
const sideOf = (side) => (String(side || '').toUpperCase() === 'T' ? 'T' : String(side || '').toUpperCase() === 'CT' ? 'CT' : 'both');

/** @returns {Promise<{ title: string, id: string }>} */
async function writeAntistratDoc(team, maps, style, dest, onProgress, side = 'both', gifs = 0) {
  const drop = side === 'T' ? 'sideCT' : side === 'CT' ? 'sideT' : '';
  const categories = SUMMARY_CATEGORIES.map((c) => c.key).filter((k) => k !== drop);
  const specs = [];
  for (const m of maps) {
    const scan = await teamScan(team.name, m, onProgress);
    specs.push({ teamName: team.name, mapCode: m, categories, report: scan.report(), links: false });
  }
  let html =
    style === 'sixpack'
      ? buildSixpackDocHtml(specs, escapeHtml)
      : specs.map((sp) => (style === 'outline' ? buildOutlineDocHtml(sp, escapeHtml) : buildSummaryDocHtml(sp, escapeHtml))).join('<hr>');
  // GIF highlights: a few rounds the sheet was written from, saved to Bookmarks and embedded at the end.
  let highlights = null;
  const perMap = Math.max(0, Math.min(6, Math.round(Number(gifs) || 0)));
  if (perMap) {
    const { buildHighlights } = await import('../gif/gifHighlights.js');
    highlights = await buildHighlights({ specs, count: perMap, esc: escapeHtml, metaOf: fetchRoundMeta, onProgress });
    html += highlights.html;
  }
  // Dated, so a second sheet for the same team and maps can be told from the first.
  const sideWords = side === 'both' ? '' : ` ${side} side`;
  const title = `${styleTitle(style)}: ${team.name} on ${maps.map(mapName).join(', ')}${sideWords} (${shortDate(Date.now(), false)})`;
  const saved = await saveTeamDocument(dest.id, { title, html });
  return { title, id: saved?.document?.id || '', gifs: highlights?.made || 0, gifFailures: highlights?.failed || [] };
}

/** A team's maps: named ones, or "all" for every map with at least `min` demos. */
async function mapsOf(team, maps, min = 3) {
  const list = (Array.isArray(maps) ? maps : [maps]).filter(Boolean);
  if (list.some((m) => String(m).toLowerCase() === 'all')) {
    const { payload } = await library();
    const counts = new Map();
    for (const d of payload.demos) {
      if (teamNameKey(d.name1, d.t1) === team.key || teamNameKey(d.name2, d.t2) === team.key) counts.set(d.map, (counts.get(d.map) || 0) + 1);
    }
    const all = [...counts].filter(([code, n]) => n >= min && MAPS[code]).sort((a, b) => b[1] - a[1]).map(([code]) => code);
    if (!all.length) throw new ToolError(`${team.name} has no map with ${min}+ demos.`);
    return all;
  }
  if (!list.length) throw new ToolError('Name at least one map.');
  return [...new Set(list.map(mapCodeOf))];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A document's last-saved time in milliseconds, or 0. */
const updatedOf = (d) => {
  const v = d?.updatedAt ?? d?.updated;
  const n = typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(n) ? n : 0;
};

/** 1792264605162 -> "17 Oct 21:30" (no time of day when `withTime` is false). */
export function shortDate(ms, withTime = true) {
  if (!ms) return '';
  const d = new Date(ms);
  const date = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return withTime ? `${date} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : date;
}

/** Words a user puts around a document's name that are not in its title. */
const TITLE_FILLER = new Set(['on', 'the', 'doc', 'document', 'sheet', 'antistrat', 'and', 'for', 'of', 'review', 'this']);

/** A title compared without case or the generator's date: "Outline: X on Nuke (17 Oct)" -> "outline: x on nuke". */
const undatedTitle = (t) =>
  String(t || '')
    .trim()
    .replace(/\s*\(\d{1,2} [A-Za-z]{3}\)\s*$/, '')
    .toLowerCase();

/**
 * A document of the user's team: by id, else by title (exact, then containing it).
 * Several documents with the same title (the generator writes a new one each
 * time) resolve to the newest, and `note` says so. Different titles that all
 * contain the words are refused, listed with their dates and ids.
 */
async function documentOf(title, id) {
  const dest = await myTeam();
  const docs = dest.documents || [];
  let near;
  if (id) {
    near = docs.filter((d) => String(d.id) === String(id));
    if (!near.length) throw new ToolError(`No document with id "${id}". Call team_documents to list them.`);
  } else {
    const want = undatedTitle(title);
    if (!want) throw new ToolError('Name the document (team_documents lists them).');
    // The date the generator adds ("... on Cache (18 Oct)") is left out on both sides, so the
    // title without it finds the newest copy, not an older undated one that matches exactly.
    const exact = docs.filter((d) => undatedTitle(d.title) === want);
    near = exact.length ? exact : docs.filter((d) => undatedTitle(d.title).includes(want));
    // "BC.Game: Cache" for "Outline: BC.Game on Cache, Mirage (19 Oct)": every word of the ask in the title.
    if (!near.length) {
      const tokens = (t) => String(t || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !TITLE_FILLER.has(w));
      const asked = tokens(want);
      if (asked.length) near = docs.filter((d) => {
        const have = new Set(tokens(d.title));
        return asked.every((w) => have.has(w));
      });
    }
    if (!near.length) throw new ToolError(`No document called "${title}". Call team_documents to list them.`);
    const titles = new Set(near.map((d) => undatedTitle(d.title)));
    if (titles.size > 1) {
      const list = near
        .sort((a, b) => updatedOf(b) - updatedOf(a))
        .slice(0, 6)
        .map((d) => `"${d.title}" (${shortDate(updatedOf(d)) || 'no date'}, id ${d.id})`);
      throw new ToolError(`"${title}" matches different documents: ${list.join('; ')}. Call again with the id of the one you mean.`);
    }
  }
  const sorted = [...near].sort((a, b) => updatedOf(b) - updatedOf(a));
  const pick = sorted[0];
  const note =
    !id && sorted.length > 1
      ? `${sorted.length} documents have this title (dates aside); used the newest, "${pick.title}" (${shortDate(updatedOf(pick)) || 'undated'}, id ${pick.id}).`
      : '';
  const full = (await fetchTeamDocument(dest.id, pick.id)) || pick;
  return { dest, doc: full, note };
}

/** "Summary: NAVI on Nuke, Mirage" -> the team and maps a generated title names. */
function subjectOfTitle(rawTitle) {
  // The date the generator adds to a title ("... on Nuke (17 Oct)") is not part of the maps.
  const title = String(rawTitle || '').replace(/\s*\(\d{1,2} [A-Z][a-z]{2}\)\s*$/, '');
  const m = String(title || '').match(/^(?:summary|outline|sixpack|reviewed)?:?\s*(.+?)\s+on\s+(.+)$/i);
  if (!m) return null;
  return { team: m[1].replace(/^(summary|outline|sixpack|reviewed):\s*/i, ''), maps: m[2].split(/\s*,\s*|\s+and\s+/) };
}

/** The last review per document: what a rewrite is checked against. */
const reviews = new Map();

/** Numbers from this turn's data tools: a rewrite may quote what the model measured, not only what the review listed. */
const turnNumbers = new Set();
/** Sections sent with final false, per document, until the final call joins and saves them. */
const pendingRewrites = new Map();
/** Edits kept without saving (final false, or the rest of a call that had an edit refused), per document. */
const pendingEdits = new Map();
/**
 * Reviewed document id -> the "Reviewed:" copy a rewrite saved, so later calls add to that copy:
 * { copyId, sections } when it was built from sections, { copyId, edits, html, outline } when edited.
 */
const rewriteCopies = new Map();
const DATA_TOOLS = new Set(['query_rounds', 'find_weaknesses', 'antistrat_summary', 'database_query', 'review_antistrat_document']);

/** Call at the start of each question: its tool results are the only ones a rewrite may draw numbers from. */
export function resetTurnFacts() {
  turnNumbers.clear();
  pendingRewrites.clear();
  pendingEdits.clear();
  lastMatched = null;
  noteJob.read.clear();
  noteJob.written.clear();
  noteJob.total = null;
}

/**
 * The rounds round_briefs read this turn and the ones write_round_notes wrote: what lets a turn be
 * told what it has left. On 21 Oct a reply said "notes written on all 10" four times over with no
 * write in that turn at all, and the user found out from the empty rounds.
 */
const noteJob = { read: new Map(), written: new Set(), total: null };

/** What a turn that read rounds to note them has not written, or null when nothing is left. */
export function notesLeft() {
  const left = [...noteJob.read.keys()].filter((f) => !noteJob.written.has(f));
  const unread = (noteJob.total?.files || []).filter((f) => !noteJob.read.has(f)).length;
  if (!left.length && !unread) return null;
  return { read: noteJob.read.size, written: noteJob.written.size, left: left.length, unread, from: noteJob.total?.from || '' };
}

const PLAYLIST_TOOLS = new Set(['list_playlists', 'save_playlist', 'delete_playlist']);
/** The rounds the last tool answer matched this turn: { tool, files }. */
let lastMatched = null;

/** Round files from {match, number} or {round} items. */
async function roundFilesOf(items) {
  const out = [];
  for (const x of Array.isArray(items) ? items : []) {
    if (typeof x === 'string' && x.trim()) out.push(x.trim());
    else if (x?.round) out.push(String(x.round).trim());
    else if (x?.match && x?.number != null) out.push(await fileOfMatchRound(x.match, x.number));
    else throw new ToolError('Give each round as {"match": "<id>", "number": 7} or {"round": "<file from find_rounds>"}.');
  }
  return out;
}

/** One playlist by id or by name (exact, else the only one containing it). */
function playlistIn(list, { id, name } = {}) {
  if (id) {
    const hit = list.find((p) => String(p.id) === String(id).trim());
    if (!hit) throw new ToolError(`No playlist with id "${id}". Call list_playlists to see them.`);
    return hit;
  }
  const q = String(name || '').trim().toLowerCase();
  if (!q) return null;
  const exact = list.filter((p) => String(p.name || '').toLowerCase() === q);
  if (exact.length === 1) return exact[0];
  const near = exact.length ? exact : list.filter((p) => String(p.name || '').toLowerCase().includes(q));
  if (near.length === 1) return near[0];
  if (!near.length) return null;
  throw new ToolError(`"${name}" could be ${near.slice(0, 8).map((p) => `"${p.name}" (id ${p.id})`).join(', ')}. Pass the id.`);
}

/** Marks the notes the eye wrote on a round, so writing again replaces them and leaves the user's own. */
const EYE_NOTE_RULE = 'eye';

/** A round file as the model names it: label, match and number (empty fields for a round of an old upload). */
async function roundRefOf(file) {
  try {
    const d = await matchById(matchOfFile(file));
    const row = (await roundsOfMatch(d)).find((r) => r.file === file);
    return { label: `${matchLabel(d)}${row ? `, round ${row.round}` : ''}`, match: d.id, ...(row ? { number: row.round } : {}) };
  } catch {
    return { label: 'a round from an older upload' };
  }
}

/** A map's zones and utility names, read once a session. */
const mapContexts = new Map();
function mapContext(mapCode) {
  if (!mapContexts.has(mapCode)) {
    mapContexts.set(mapCode, loadMapContext(mapCode).catch((err) => {
      mapContexts.delete(mapCode);
      throw err;
    }));
  }
  return mapContexts.get(mapCode);
}

/** The callouts a drawn region mostly covers, '' when the map's zones cannot be read. */
export async function placesOfRegion(region) {
  try {
    const { network } = await mapContext(region.map);
    return placesIn(region, (x, y) => positionsAtPoint(x, y, network).map((z) => z.name));
  } catch {
    return '';
  }
}

/** The newest rounds read: a note job or a scout asks for the same round's two sides. */
const roundReads = new Map();
const READS_KEPT = 24;
function readOf(file) {
  let read = roundReads.get(file);
  if (!read) {
    read = { meta: null, track: null };
    roundReads.set(file, read);
    while (roundReads.size > READS_KEPT) roundReads.delete(roundReads.keys().next().value);
  }
  return read;
}
/** A round's record: one request. */
function recordOf(file) {
  const read = readOf(file);
  read.meta ||= fetchRoundMeta(file).then((meta) => {
    if (!meta) throw new ToolError('That round could not be read.');
    return meta;
  }).catch((err) => {
    read.meta = null;
    throw err;
  });
  return read.meta;
}
/** A round's movement: a second request, only for a question about where they stood. */
function movementOf(file) {
  const read = readOf(file);
  read.track ||= fetchRoundTicks(file, 16).then((ticks) => new TickTrack(ticks)).catch(() => null);
  return read.track;
}

/** A team's name in one round, from the match when it knows it (a renamed team). */
function teamNameIn(meta, teamIdx, d) {
  const id = meta[`team${teamIdx}`]?.id;
  if (d && id === d.t1 && d.name1) return d.name1;
  if (d && id === d.t2 && d.name2) return d.name2;
  return meta[`team${teamIdx}`]?.name || id || `Team ${teamIdx}`;
}

/**
 * One side's read of one round (antistratScan's record, with positions), from that round alone: its
 * record, its movement and the map. A team scan reads every round the team played on the map to
 * answer for one, so notes on a playlist of 10 rounds from 10 matches read about 2,000 rounds.
 */
async function sideReadOf(file, side) {
  const [meta, track] = await Promise.all([recordOf(file), movementOf(file)]);
  const mapCode = meta.map;
  const { network, utilDb } = await mapContext(mapCode);
  const teamIdx = sideOfTeam(meta, 1) === side ? 1 : 2;
  const row = { f: file, d: matchOfFile(file), n: meta.round, e1: meta.econ1, e2: meta.econ2, w: meta.winner, m: mapCode };
  const r = roundFeatures({ meta, track, row, teamIdx, opponent: '', context: {}, network, utilDb, mapCode });
  if (!r) throw new ToolError(`Round ${meta.round}: no ${side} read of it.`);
  const { payload, names } = await library();
  const d = payload.demos.find((x) => String(x.id) === String(row.d)) || null;
  const nameOf = new Map((meta.players || []).map((p) => [p.id, names.get(p.id) || p.name || p.id]));
  return { meta, r, network, mapCode, nameOf, names, d, teamIdx, ours: teamNameIn(meta, teamIdx, d), theirs: teamNameIn(meta, teamIdx === 1 ? 2 : 1, d) };
}

/** Where a round's bomb went down, 'A' or 'B', or null: from where it landed, as the demo's own word reads the other site on Dust2. */
async function plantedSiteOf(meta) {
  const planted = (meta.events?.bomb || []).find((b) => b.type === 'planted');
  if (!planted) return null;
  const { network } = await mapContext(meta.map);
  return plantSiteAt(planted.x, planted.y, network, meta.map)?.toUpperCase() ?? null;
}

/** Every round file that has a note: the library's own index, sent with any round list. */
async function notedFiles() {
  return new Set((await findRounds({}, 1))?.noted || []);
}

const playlistRow = (p, noted) => ({ id: p.id, name: p.name, rounds: (p.rounds || []).length, ...(noted ? { with_notes: (p.rounds || []).filter((f) => noted.has(f)).length } : {}), scope: p.scope === 'team' ? 'team' : 'private', ...(p.mine === false ? { owner: p.ownerName || 'a teammate', yours: false } : {}), updated: shortDate(p.updatedAt) });

/** What a round's note list says now: the user's own first. */
function noteNow(meta) {
  const notes = Array.isArray(meta?.notes) ? meta.notes : meta?.note ? [{ text: String(meta.note), kind: 'user' }] : [];
  const mine = notes.find((n) => n.rule !== EYE_NOTE_RULE && String(n.text || '').trim());
  if (mine) return { note_now: String(mine.text).slice(0, 120), note_by: 'the user' };
  const eye = notes.find((n) => n.rule === EYE_NOTE_RULE);
  return eye ? { note_now: String(eye.text).slice(0, 120), note_by: 'the eye' } : {};
}

const NADE_SHORT = { smokegrenade: 'smoke', molotov: 'molotov', flashbang: 'flash', hegrenade: 'HE', decoy: 'decoy' };
/** Rounds in one part of round_briefs. */
const BRIEFS_PER_PART = 8;

/** Rounds read at most by one scout, per kind of read: each round is one or two requests. */
const SCOUT_SIDE_BATCH = 200;
const SCOUT_SIDES_MAX = 4000;
/** Grenade landings for this many rounds is about a megabyte over the wire. */
const SCOUT_GRENADES_MAX = 4000;
const SCOUT_RECORDS_MAX = 400;
const SCOUT_POSITIONS_MAX = 120;
/** "all": the whole pool in one call. Its answer stays small, so only the wait grows. */
const SCOUT_ALL_MAX = 2000;
const SCOUT_ALL_SHOWN = 5;
const SCOUT_LIST_CAP = 8000;
/** A search's rounds already read and how many fit so far, for "more" to go on from. */
const scoutSeen = new Map();

/** Run `work` over items, a few at a time, stopping once `done()` says so. */
async function eachFew(items, few, work, done = () => false) {
  for (let i = 0; i < items.length && !done(); i += few) await Promise.all(items.slice(i, i + few).map(work));
}

/**
 * The scout: the question from roundScout.js against the library, cheapest read first. A round that
 * fails a cheap test is never read deeper.
 */
async function scoutRounds(args, ctx) {
  const a = parseScout(args);
  const { payload } = await library();
  const demoById = new Map(payload.demos.map((d) => [String(d.id), d]));
  const regions = chatRegions();
  const namedMap = a.map ? mapCodeOf(a.map) : '';
  // A region says its map, so naming the map as well is optional, and naming another one is a mistake.
  const mapCode = regionMap(args.where, regions, namedMap) || namedMap;
  if (!mapCode && !a.team && !a.player) throw new ToolError('Name a map, a team or a player.');
  const query = {};
  if (mapCode) query.maps = [mapCode];
  let mine = null;
  let theirs = null;
  if (a.team) {
    mine = idsOfTeam(payload, await teamOf(a.team));
    query.teams = [...mine];
  }
  if (a.opponent) {
    theirs = idsOfTeam(payload, await teamOf(a.opponent));
    if (!mine) query.teams = [...theirs];
  }
  if (a.player) {
    const roster = await fetchRoster();
    const q = a.player.trim().toLowerCase();
    const hit = (roster?.players || []).find((p) => String(p.n || '').toLowerCase() === q || String(p.k || '').toLowerCase() === q);
    if (!hit) throw new ToolError(`No player called "${a.player}" in the library.`);
    query.players = [hit.i];
  }
  if (a.roundFrom !== null) query.roundMin = a.roundFrom;
  if (a.roundTo !== null) query.roundMax = a.roundTo;
  // One buy on either side narrows the list on the server, whichever way round the teams sit.
  const single = (set) => (set?.size === 1 ? [...set][0] : undefined);
  if (single(a.buy) !== undefined) query.econA = single(a.buy);
  if (single(a.vsBuy) !== undefined) query.econB = single(a.vsBuy);
  ctx.onProgress?.('Searching the rounds…');
  const found = await findRounds(query, SCOUT_LIST_CAP);
  let list = found.rounds || [];
  const noted = new Set(found.noted || []);
  const capped = list.length >= SCOUT_LIST_CAP;
  const funnel = [`${list.length}${capped ? '+' : ''} rounds${mapCode ? ` on ${mapName(mapCode)}` : ''}`];
  const narrow = (label, keep) => {
    const before = list.length;
    list = list.filter(keep);
    if (list.length !== before) funnel.push(`${list.length} ${label}`);
  };

  // ---- what the file name and the match say ----
  if (mine && theirs) narrow(`against ${a.opponent}`, (r) => (mine.has(r.team1) && theirs.has(r.team2)) || (mine.has(r.team2) && theirs.has(r.team1)));
  if (a.dateFrom || a.dateTo) {
    const from = a.dateFrom ? Date.parse(a.dateFrom) : -Infinity;
    const to = a.dateTo ? Date.parse(a.dateTo) + 86_400_000 : Infinity;
    narrow('in those dates', (r) => {
      const at = demoById.get(String(matchOfFile(r.file)))?.uploadedAt;
      return at != null && at >= from && at < to;
    });
  }
  if (a.notInPlaylist) {
    const playlists = await fetchPlaylists();
    const pl = playlists.find((p) => String(p.id) === a.notInPlaylist.trim()) || playlistIn(playlists, { name: a.notInPlaylist });
    if (!pl) throw new ToolError(`No playlist "${a.notInPlaylist}". Call list_playlists to see them.`);
    const out = new Set(pl.rounds || []);
    narrow(`outside ${pl.name}`, (r) => !out.has(r.file));
  }
  const ranks = a.rankOwn || a.rankOpp ? await fetchVrsRanks() : null;
  const nameInMatch = (row, teamId) => {
    const d = demoById.get(String(matchOfFile(row.file)));
    return d ? (d.t1 === teamId ? d.name1 : d.name2) || teamId : teamId;
  };
  /** The tests that only need to know which seat the round is read for. */
  const seatFits = (row, seat) => {
    const own = seat === 1 ? row.econ1 : row.econ2;
    const opp = seat === 1 ? row.econ2 : row.econ1;
    if (a.buy && !a.buy.has(buyBucket(own))) return false;
    if (a.vsBuy && !a.vsBuy.has(buyBucket(opp))) return false;
    if (a.result && (row.winner === seat) !== (a.result === 'won')) return false;
    if (a.awp) {
      const us = econHasAwp(own);
      const them = econHasAwp(opp);
      if (a.awp === 'team' ? !us : a.awp === 'opponent' ? !them : a.awp === 'both' ? !(us && them) : us || them) return false;
    }
    if (ranks) {
      const us = nameInMatch(row, seat === 1 ? row.team1 : row.team2);
      const them = nameInMatch(row, seat === 1 ? row.team2 : row.team1);
      if (!sidesPassRank(us, them, a.rankOwn, a.rankOpp, ranks)) return false;
    }
    return true;
  };
  const useSides = needsSides(a);
  if (!useSides) {
    const before = list.length;
    list = list.filter((row) => {
      const seat = subjectSeat(row, { mine, theirs });
      return seat && seatFits(row, seat);
    });
    if (list.length !== before) funnel.push(`${list.length} with those buys and result`);
  }

  // ---- the order, and what an earlier call of the same search already read ----
  const key = JSON.stringify({ ...args, count: undefined, more: undefined });
  if (!a.more || !scoutSeen.has(key)) scoutSeen.set(key, { files: new Set(), found: [] });
  while (scoutSeen.size > 8) scoutSeen.delete(scoutSeen.keys().next().value);
  const search = scoutSeen.get(key);
  const seen = search.files;
  if (a.more) list = list.filter((r) => !seen.has(r.file));
  if (a.sort === 'newest') list.sort((x, y) => (demoById.get(String(matchOfFile(y.file)))?.uploadedAt || 0) - (demoById.get(String(matchOfFile(x.file)))?.uploadedAt || 0) || x.round - y.round);
  else {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
  }

  // ---- the deep reads: the record, then the positions, until enough fit ----
  const useRecord = needsRecord(a);
  const usePositions = needsPositions(a);
  // A zone the map does not have is said before anything is read, not after 80 rounds of nothing.
  if (a.where.length && mapCode) {
    const { network } = await mapContext(mapCode);
    const { unknownZones } = runRoundQuery([], network, { where: a.where, regions });
    if (unknownZones.length) throw new QueryError(`${mapName(mapCode)} has no zone called ${unknownZones.map((z) => `"${z}"`).join(', ')}. Call map_zones for its names, or leave that condition out.`);
  }
  const fits = [];
  const others = [];
  let records = 0;
  let positions = 0;
  let grenadesRead = 0;
  let landedCount = 0;
  let stoppedShort = false;
  const positionsMax = a.all ? SCOUT_ALL_MAX : SCOUT_POSITIONS_MAX;
  const recordsMax = a.all ? SCOUT_ALL_MAX : SCOUT_RECORDS_MAX;
  const atLimit = () => (usePositions && positions >= positionsMax) || ((useRecord || usePositions) && records >= recordsMax) || grenadesRead >= SCOUT_GRENADES_MAX;
  const full = () => fits.length >= a.count || atLimit();
  /**
   * The rounds whose grenades landed where the question says. One request for a few hundred rounds,
   * about 500 bytes each: the record of each would be 8 KB and a request per round. A server older
   * than the 'nades' projection sends the whole record in the same answer, which reads the same.
   */
  const landedFit = async (cands) => {
    let packs = null;
    try {
      packs = await fetchRoundPacks(cands.map((c) => c.row.file), { ticks: false, meta: 'nades' });
    } catch {
      /* no batch route: the records say the same, a request per round */
    }
    grenadesRead += cands.length;
    ctx.onProgress?.(`Reading where the grenades landed: ${grenadesRead} rounds, ${fits.length} of ${a.count} found…`);
    const kept = [];
    await eachFew(cands, packs ? cands.length : 8, async (c) => {
      const meta = packs ? packs.get(c.row.file)?.meta : await recordOf(c.row.file).catch(() => null);
      if (!meta) return;
      c.side ||= sideOfTeam(meta, c.seat);
      const read = grenadesOf(meta, c.side);
      if (!runRoundQuery([read], null, { where: a.grenadeWhere, regions }).matched) return void seen.add(c.row.file);
      c.landed = regionHits(read, a.grenadeWhere, regions);
      landedCount++;
      kept.push(c);
    });
    return kept;
  };
  /** One stretch of candidates through the landings, then what is left through the deep reads. */
  const through = async (cands) => {
    const kept = a.grenadeWhere.length ? await landedFit(cands) : cands;
    await eachFew(kept, usePositions ? 4 : 8, deep, full);
  };
  const deep = async (c) => {
    if (fits.length >= a.count) return;
    if (atLimit()) return void (stoppedShort = true);
    seen.add(c.row.file);
    let meta = null;
    if (useRecord || usePositions) {
      records++;
      try {
        meta = await recordOf(c.row.file);
      } catch {
        return;
      }
      const side = c.side || sideOfTeam(meta, c.seat);
      const facts = recordFacts(meta, side, a.grace);
      const plantSite = facts.planted && (a.site || typeof a.plant === 'string') ? await plantedSiteOf(meta) : null;
      const check = recordFits(facts, a, plantSite);
      if (!check.rest) return;
      if (!check.fits && !a.prefer) return;
      // A plant on the other site settles where the Ts went, without reading how they got there.
      if (a.site && plantSite && plantSite !== a.site) return;
      c.side = side;
      c.meta = meta;
      c.fitsGap = check.gapFits;
    }
    if (usePositions) {
      positions++;
      try {
        const read = await sideReadOf(c.row.file, c.side);
        if (a.where.length) {
          const asked = runRoundQuery([read.r], read.network, { where: a.where, regions });
          if (asked.unknownZones.length) throw new QueryError(`${mapName(read.mapCode)} has no zone called ${asked.unknownZones.map((z) => `"${z}"`).join(', ')}. Call map_zones for its names, or leave that condition out.`);
          if (!asked.matched) return;
        }
        if (a.hit || a.site) {
          const tRead = c.side === 'T' ? read : await sideReadOf(c.row.file, 'T');
          const kind = classifyRound(tRead.r, tRead.network, { nameOf: tRead.nameOf, mapCode: tRead.mapCode });
          if (a.hit && kind?.kind !== a.hit) return;
          if (a.site && kind?.site !== a.site) return;
        }
      } catch (err) {
        if (err instanceof QueryError) throw err;
        return;
      }
    }
    (c.fitsGap === false ? others : fits).push(c);
  };

  const candidates = [];
  let sidesRead = 0;
  let noSidesRoute = false;
  if (useSides) {
    const sorted = a.sort === 'dominance';
    for (let i = 0; i < list.length && i < SCOUT_SIDES_MAX && !full(); i += SCOUT_SIDE_BATCH) {
      const batch = list.slice(i, i + SCOUT_SIDE_BATCH);
      ctx.onProgress?.(`Reading rounds: ${sidesRead} checked, ${fits.length} of ${a.count} found…`);
      const got = await fetchRoundDominance(batch.map((r) => r.file));
      if (!got) {
        noSidesRoute = true;
        break;
      }
      sidesRead += batch.length;
      const passed = [];
      for (const row of batch) {
        const d = got.get(row.file);
        if (!d) continue;
        const seat1Side = d.teams?.T === row.team1 ? 'T' : d.teams?.CT === row.team1 ? 'CT' : null;
        if (!seat1Side) continue;
        const seat = subjectSeat(row, { mine, theirs, side: a.side, seat1Side });
        if (!seat) continue;
        const side = seat === 1 ? seat1Side : seat1Side === 'T' ? 'CT' : 'T';
        if (a.side && side !== a.side) continue;
        if (a.winner && d.winner !== a.winner) continue;
        if (!seatFits(row, seat)) continue;
        const dominance = d[side];
        if (a.dominance && !(dominance >= a.dominance.min && dominance <= a.dominance.max)) continue;
        passed.push({ row, seat, side, dominance });
      }
      candidates.push(...passed);
      if (!sorted) await through(passed);
    }
    if (noSidesRoute && (a.dominance || a.sort === 'dominance')) throw new ToolError('Dominance could not be read: the server this page talks to does not have it yet.');
    if (sorted) {
      candidates.sort((x, y) => (y.dominance ?? -1) - (x.dominance ?? -1));
      if (a.grenadeWhere.length) {
        // Every candidate's landings, not only as far as the first few: they cost a request per few
        // hundred rounds, and "8 of 209" is a different answer from "8 fit" (30 Oct: the model said the latter).
        const kept = [];
        for (let i = 0; i < candidates.length && grenadesRead < SCOUT_GRENADES_MAX; i += SCOUT_SIDE_BATCH) kept.push(...(await landedFit(candidates.slice(i, i + SCOUT_SIDE_BATCH))));
        await eachFew(kept, usePositions ? 4 : 8, deep, full);
      } else {
        for (let i = 0; i < candidates.length && !full(); i += SCOUT_SIDE_BATCH) await through(candidates.slice(i, i + SCOUT_SIDE_BATCH));
      }
    }
    if (sidesRead && candidates.length !== sidesRead) funnel.push(`${candidates.length} of the ${sidesRead} read fit the side, buys, result${a.dominance ? ' and dominance' : ''}`);
  }
  if (noSidesRoute) {
    // A server without the quick way to say who was T: the record says, a request per round.
    await eachFew(list, 8, async (row) => {
      if (full()) return;
      records++;
      const meta = await recordOf(row.file).catch(() => null);
      if (!meta) return;
      const seat1Side = sideOfTeam(meta, 1);
      const seat = subjectSeat(row, { mine, theirs, side: a.side, seat1Side });
      const side = seat === 1 ? seat1Side : seat1Side === 'T' ? 'CT' : 'T';
      if (!seat || (a.side && side !== a.side) || (a.winner && winnerSide(meta) !== a.winner) || !seatFits(row, seat)) return;
      candidates.push({ row, seat, side });
      await through(candidates.slice(-1));
    }, full);
  } else if (!useSides) {
    const pool = list.map((row) => ({ row, seat: subjectSeat(row, { mine, theirs }) || (row.winner === 2 ? 2 : 1) }));
    candidates.push(...pool);
    for (let i = 0; i < pool.length && !full(); i += SCOUT_SIDE_BATCH) await through(pool.slice(i, i + SCOUT_SIDE_BATCH));
  }
  if (atLimit() && fits.length < a.count) stoppedShort = true;
  if (grenadesRead) {
    // A search that stopped once enough fit has not counted the pool, and must not read as if it had (30 Oct: "11 fit").
    const whole = useSides ? sidesRead >= list.length : grenadesRead >= list.length;
    funnel.push(`${landedCount} of the ${whole ? '' : 'first '}${grenadesRead} whose grenades were read have them there${whole ? '' : ', not a total: the search stopped once enough fit'}`);
  }
  if (useRecord && !usePositions) funnel.push(`${fits.length + others.length} of the ${records} records read fit`);
  if (usePositions) funnel.push(`${fits.length + others.length} of the ${positions} read in full fit`);

  // ---- the answer ----
  const picked = fits.slice(0, a.count).map((c) => ({ ...c, fit: true }));
  if (a.prefer && picked.length < a.count) picked.push(...others.slice(0, a.count - picked.length).map((c) => ({ ...c, fit: false })));
  // "all" can be hundreds: the answer shows a few, the last result keeps every one.
  const shown = a.all ? picked.slice(0, SCOUT_ALL_SHOWN) : picked;
  const describe = a.describe ?? shown.length <= 12;
  ctx.onProgress?.(`Reading the ${shown.length} rounds found…`);
  const rows = new Array(shown.length);
  await eachFew(shown.map((c, i) => ({ c, i })), 4, async ({ c, i }) => {
    const { row } = c;
    let meta = c.meta;
    let did = '';
    try {
      meta ||= await recordOf(row.file);
      c.side ||= sideOfTeam(meta, c.seat);
      if (describe) {
        const read = await sideReadOf(row.file, c.side);
        did = describeRound(read.r, read.network, { mapCode: read.mapCode, nameOf: read.nameOf }).note;
      }
    } catch {
      /* the row still says what the list knows */
    }
    const d = demoById.get(String(matchOfFile(row.file)));
    const facts = meta ? recordFacts(meta, c.side, a.grace) : null;
    let plant = '';
    if (facts?.planted) {
      const site = await plantedSiteOf(meta).catch(() => null);
      plant = `${site ? `${site} ` : ''}${clockText(facts.plantClock)}`;
    }
    rows[i] = {
      label: d ? `${matchLabel(d)}, round ${row.round}` : `${row.mapName} round ${row.round}`,
      match: d?.id || 'unknown (an old round name)',
      number: row.round,
      team: nameInMatch(row, c.seat === 1 ? row.team1 : row.team2),
      ...(c.side ? { side: c.side } : {}),
      buys: `${buyWord(buyBucket(c.seat === 1 ? row.econ1 : row.econ2))} vs ${buyWord(buyBucket(c.seat === 1 ? row.econ2 : row.econ1))}`,
      won: row.winner === c.seat,
      ...(c.dominance != null ? { dominance: c.dominance } : {}),
      ...(facts ? { alive: aliveWords(gapWords(facts.gaps)) } : {}),
      ...(plant ? { plant } : {}),
      ...(facts ? { ended_by: facts.ending } : {}),
      ...(c.landed ? { in_regions: c.landed } : {}),
      ...(did ? { did } : {}),
      ...(noted.has(row.file) ? { has_note: true } : {}),
      ...(a.gap && a.prefer ? { fits_gap: c.fit } : {})
    };
  });
  const allRead = !stoppedShort && !capped && (useSides ? sidesRead >= list.length : true);
  const stoppedAt = stoppedShort ? ` (the search stops at ${usePositions ? `${positionsMax} rounds read in full` : a.grenadeWhere.length && !useRecord ? `${SCOUT_GRENADES_MAX} rounds` : `${recordsMax} records`}: "more": ${a.more + 1} goes on from there)` : capped ? ` (the list stops at ${SCOUT_LIST_CAP} rounds: narrow it)` : ` (${sidesRead} of ${list.length} read)`;
  const short = fits.length < a.count;
  const asked = askedWords(a);
  // Over several calls of one search the running total is what a count is taken from (30 Oct: 12 rounds over 3 calls were reported as 8).
  // It is also what save_playlist adds: the rounds of earlier parts are folded away by then, and typed
  // back from memory 15 of 31 went missing (2 Nov).
  search.found.push(...picked.map((c) => c.row.file));
  const wholeSearch = [...new Set(search.found)];
  const noteHead = a.all
    ? `${fits.length} fit everything${allRead ? ' in the whole pool' : stoppedAt}. ${rows.length < fits.length ? `The first ${rows.length} are shown. ` : ''}`
    : a.more && !fits.length && allRead
      ? `Nothing more: the whole pool is read, ${wholeSearch.length} in all. `
      : short
        ? `Only ${fits.length} fit everything${allRead ? ' in the whole pool' : stoppedAt}${a.prefer && rows.length > fits.length ? `; the other ${rows.length - fits.length} pass everything but the gap` : ''}. `
        : '';
  return {
    content: fit({
      ...(asked ? { asked } : {}),
      filters_left: funnel.join(' → '),
      ...(a.all ? { fit: fits.length } : { picked: rows.length }),
      ...(a.more ? { found_in_this_search_so_far: wholeSearch.length } : {}),
      rounds: rows.filter(Boolean),
      note: `${noteHead}${a.sort === 'random' && !a.all ? 'Picked at random. ' : ''}${a.more ? `All ${wholeSearch.length} rounds of this search are` : a.all ? `All ${wholeSearch.length} are` : 'These rounds are'} the last result for save_playlist: add_from "last_result", do not type them out.`
    }),
    display: `Scouted ${picked.length} round${picked.length === 1 ? '' : 's'}${mapCode ? ` on ${mapName(mapCode)}` : ''} (${funnel.at(-1)})`,
    link: roundsLink(picked.map((c) => c.row.file)),
    files: wholeSearch
  };
}


const roundsLink = (files) => (files?.length ? `/demos?rounds=${files.slice(0, 150).map(encodeURIComponent).join(',')}` : '');

/**
 * Run one tool call.
 *
 * @param {string} name
 * @param {object} args
 * @param {{ onProgress?: (label: string) => void, confirm?: (question: string) => Promise<boolean> }} ctx
 * @returns {Promise<{ content: string, display: string, link?: string }>}
 *   `content` goes to the model, `display` and `link` to the person
 */
/**
 * Run one tool. Every round id a result shows is remembered, so a slightly
 * mangled copy of it can be read back later (roundRefs.js).
 */
export async function runTool(name, args = {}, ctx = {}) {
  const result = await runToolInner(name, args, ctx);
  // The rounds an answer matched, for save_playlist's add_from "last_result".
  const linked = /^\/demos\?rounds=([^&#]+)/.exec(String(result?.link || ''));
  if (Array.isArray(result?.files)) lastMatched = { tool: name, files: result.files };
  else if (linked && !PLAYLIST_TOOLS.has(name)) lastMatched = { tool: name, files: linked[1].split(',').map(decodeURIComponent).filter(Boolean) };
  noteRounds(roundIdsIn(result?.content));
  if (DATA_TOOLS.has(name) && typeof result?.content === 'string' && !result.content.startsWith('Error:')) {
    for (const n of result.content.match(/\d+(?:\.\d+)?/g) || []) turnNumbers.add(n);
  }
  return result;
}

async function runToolInner(name, args = {}, ctx = {}) {
  try {
    // A round named by match and number becomes its file before any tool reads it.
    if (ROUND_TOOLS.has(name) && args.match && args.number != null && !args.round) {
      args = { ...args, round: await fileOfMatchRound(args.match, args.number) };
    }
    switch (name) {
      case 'round_timeline': {
        const file = String(args.round || '').trim();
        if (!file) throw new ToolError('Give match and number (or a round file from find_rounds).');
        const demoId = matchOfFile(file);
        if (!demoId) throw new ToolError('That round has no match id (an old round name). Find it with find_rounds by match.');
        const d = await matchById(demoId);
        const rounds = await roundsOfMatch(d);
        const row = rounds.find((x) => x.file === file);
        if (!row) throw new ToolError(`No round with that file in ${matchLabel(d)}. Never write a file yourself: give match and number.`);
        // Whose view: the team asked for, else the first team of the match.
        const team = await teamOf(args.team || d.name1 || d.t1);
        const scan = await teamScan(team.name, d.map, ctx.onProgress);
        const all = scan.results.extract.rounds || [];
        const r = all.find((x) => String(x.demoId) === String(d.id) && x.round === row.round);
        if (!r) throw new ToolError(`${team.name} has no read of round ${row.round} of ${matchLabel(d)}: the round is in the library but its positions could not be read.`);
        const ours = scan.team.name;
        const theirs = teamNameKey(d.name1, d.t1) === scan.team.key ? d.name2 || d.t2 : d.name1 || d.t1;
        const { names } = await library();
        const story = roundStory(r, { names, network: scan.results.extract.network, ours, theirs, pool: all, window: [clockArg(args.from, 0), clockArg(args.to, 115)] });
        const label = `${matchLabel(d)}, round ${row.round}`;
        // The round in a line per side, before the detail: what a coach would call what each side did.
        let in_short = null;
        try {
          in_short = {};
          for (const side of ['T', 'CT']) {
            const read = await sideReadOf(file, side);
            in_short[side] = describeRound(read.r, read.network, { mapCode: read.mapCode, nameOf: read.nameOf }).note;
          }
        } catch {
          in_short = null;
        }
        return {
          content: fit({ round: label, match: d.id, number: row.round, half: halfOf(row.round), score_before: scoresBefore(d, rounds).get(file), ...(in_short ? { in_short } : {}), ...story }),
          display: `Watched ${label}`,
          link: roundsLink([file])
        };
      }
      case 'list_teams': {
        const { teams, payload } = await library();
        const q = String(args.query || '').trim().toLowerCase();
        const counts = new Map();
        for (const d of payload.demos) {
          for (const [n, t] of [[d.name1, d.t1], [d.name2, d.t2]]) {
            const key = `${teamNameKey(n, t)}|${d.map}`;
            counts.set(key, (counts.get(key) || 0) + 1);
          }
        }
        const rows = teams
          .filter((t) => !q || t.name.toLowerCase().includes(q))
          .map((t) => ({
            team: t.name,
            maps: [...t.maps].map((m) => ({ map: MAPS[m]?.name || m, demos: counts.get(`${t.key}|${m}`) || 0 })).filter((m) => m.demos).sort((a, b) => b.demos - a.demos)
          }))
          .filter((t) => t.maps.length)
          .sort((a, b) => b.maps.reduce((n, m) => n + m.demos, 0) - a.maps.reduce((n, m) => n + m.demos, 0))
          .slice(0, 20);
        return { content: fit(rows), display: `Found ${rows.length} team${rows.length === 1 ? '' : 's'}${q ? ` matching "${args.query}"` : ''}` };
      }
      case 'map_zones': {
        const code = mapCodeOf(args.map);
        const { network } = await loadMapContext(code);
        if (!network) throw new ToolError(`${MAPS[code]?.name || code} has no zone network yet.`);
        return { content: fit(zoneNames(network)), display: `Read the callouts of ${MAPS[code]?.name || code}` };
      }
      case 'query_rounds': {
        const { payload } = await library();
        const byId = new Map(payload.demos.map((d) => [String(d.id), d]));
        const regions = chatRegions();
        if (regionsNamed(args.where).length) regionMap(args.where, regions, mapCodeOf(args.map));
        /** A few matched rounds by name, match and number: enough to open one, small enough to keep. */
        const examples = (refs, n) =>
          [...refs]
            .sort(() => Math.random() - 0.5)
            .slice(0, n)
            .map((x) => {
              const d = byId.get(String(x.demoId));
              return { label: d ? `${matchLabel(d)}, round ${x.round}` : `round ${x.round}`, match: x.demoId, number: x.round, won: x.won };
            });
        // Every team at once: one row per team, so "which team is best at" is one call.
        if (String(args.team || '').trim().toLowerCase() === 'all') {
          const mapCode = mapCodeOf(args.map);
          const minDemos = Math.max(1, Math.round(args.min_demos) || 2);
          const teams = (await library()).teams.filter((t) => {
            const n = payload.demos.filter((d) => d.map === mapCode && (teamNameKey(d.name1, d.t1) === t.key || teamNameKey(d.name2, d.t2) === t.key)).length;
            return n >= minDemos;
          });
          if (!teams.length) throw new ToolError(`No team has ${minDemos}+ demos on ${mapName(mapCode)}.`);
          const rows = [];
          const failed = [];
          let counted = '';
          for (const [i, t] of teams.entries()) {
            try {
              const scan = await teamScan(t.name, mapCode, (label) => ctx.onProgress?.(`Team ${i + 1} of ${teams.length}: ${label}`));
              // The teams are the grouping here; a group_by ("team", or any other) is left out rather than failing every team.
              const r = runRoundQuery(scan.results.extract.rounds, scan.results.extract.network, { ...args, group_by: undefined, regions });
              counted ||= r.counted;
              rows.push({ team: scan.team.name, considered: r.considered, matched: r.matched, won: r.won, win_pct: r.matched ? Math.round((r.won / r.matched) * 100) : null, share_pct: r.share, examples: examples(r.refs, 2) });
            } catch (err) {
              failed.push(`${t.name}: ${err.message}`);
            }
          }
          const MIN_MATCHED = 3;
          const ranked = rows.filter((r) => r.matched >= MIN_MATCHED).sort((a, b) => b.win_pct - a.win_pct || b.matched - a.matched);
          const thin = rows.filter((r) => r.matched < MIN_MATCHED).map((r) => `${r.team} ${r.won} of ${r.matched}`);
          return {
            content: fit({
              map: mapName(mapCode),
              counted,
              teams_checked: rows.length,
              ranked_by_win_rate: ranked,
              ...(thin.length ? { too_few_rounds_to_rank: thin.join(', ') } : {}),
              ...(failed.length ? { failed } : {}),
              note: `Teams with ${minDemos}+ demos on this map. Ranked only with ${MIN_MATCHED}+ matching rounds; under about 8 is thin.`
            }),
            display: `Compared ${rows.length} teams on ${mapName(mapCode)}`
          };
        }
        const scan = await teamScan(args.team, args.map, ctx.onProgress);
        const r = runRoundQuery(scan.results.extract.rounds, scan.results.extract.network, { ...args, regions });
        const { files, refs, ...rest } = r;
        const head = `${scan.team.name} on ${MAPS[scan.mapCode]?.name || scan.mapCode}: ${r.matched} of ${r.considered} rounds`;
        return { content: fit({ team: scan.team.name, map: MAPS[scan.mapCode]?.name, ...rest, examples: examples(refs, 5) }), display: head, link: roundsLink(files) };
      }
      case 'antistrat_summary': {
        const scan = await teamScan(args.team, args.map, ctx.onProgress);
        const report = scan.report();
        const side = args.side === 'T' || args.side === 'CT' ? args.side : 'both';
        const cats = SUMMARY_CATEGORIES.map((c) => c.key).filter((k) => side === 'both' || k !== (side === 'T' ? 'sideCT' : 'sideT'));
        const html = buildSummaryDocHtml({ teamName: scan.team.name, mapCode: scan.mapCode, categories: cats, report, links: true }, escapeHtml);
        const points = pointsFromSummaryHtml(html);
        const bySection = [];
        for (const p of points) {
          // Section names often carry the side already ("T Pace"): no "T T Pace".
          const head = (p.side && !String(p.section || '').startsWith(`${p.side} `) ? `${p.side} ${p.section}` : String(p.section || p.side)).trim();
          let block = bySection.find((b) => b.section === head);
          if (!block) bySection.push((block = { section: head, points: [] }));
          block.points.push(`${p.text} [${p.files.length} rounds]`);
        }
        const opinions = opinionsFrom(report).map((o) => o.text);
        return {
          content: fit({ team: scan.team.name, map: MAPS[scan.mapCode]?.name, rounds: scan.results.rounds, sheet: bySection, opinions }),
          display: `Read the antistrat for ${scan.team.name} on ${MAPS[scan.mapCode]?.name || scan.mapCode} (${points.length} points)`
        };
      }
      case 'create_antistrat_document': {
        const team = await teamOf(args.team);
        const maps = await mapsOf(team, args.maps);
        const style = STYLES.includes(args.style) ? args.style : 'full';
        const side = sideOf(args.side);
        const dest = await myTeam();
        const gifs = Math.max(0, Math.min(6, Math.round(Number(args.gifs) || 0)));
        const ok = (await ctx.confirm?.(`Create a ${style} antistrat document for ${team.name} on ${maps.map(mapName).join(', ')}${side === 'both' ? '' : `, ${side} side`}${gifs ? `, with up to ${gifs} GIF highlights per map` : ''} in your team's Documents (${dest.name})?`)) ?? true;
        if (!ok) return { content: 'The user declined. Nothing was created.', display: 'Document not created (declined)' };
        const { title, id, gifs: made, gifFailures } = await writeAntistratDoc(team, maps, style, dest, ctx.onProgress, side, gifs);
        const gifWords = gifs ? ` ${made} GIF highlight${made === 1 ? ' was' : 's were'} added at the end and saved to Bookmarks${gifFailures.length ? `; ${gifFailures.length} could not be made (${gifFailures[0]})` : ''}.` : '';
        return {
          content: `Saved "${title}" to your team's Documents (${dest.name})${id ? `, id ${id}` : ''}. It was built from the current data just now, so its numbers are current; pass this id to review or rewrite it.${gifWords}`,
          display: `Saved "${title}"`,
          link: '/team/documents'
        };
      }
      case 'queue_antistrat_documents': {
        const raw = (Array.isArray(args.jobs) ? args.jobs : []).slice(0, 20);
        if (!raw.length) throw new ToolError('Give at least one job: a team and its maps.');
        const jobs = [];
        for (const j of raw) {
          const team = await teamOf(j.team);
          jobs.push({ team, maps: await mapsOf(team, j.maps), style: STYLES.includes(j.style) ? j.style : 'full', side: sideOf(j.side), gifs: Math.max(0, Math.min(6, Math.round(Number(j.gifs) || 0))) });
        }
        const dest = await myTeam();
        const list = jobs.map((j, i) => `${i + 1}. ${j.team.name} on ${j.maps.map(mapName).join(', ')} (${j.style})`).join('\n');
        const ok = (await ctx.confirm?.(`Create ${jobs.length} antistrat document${jobs.length === 1 ? '' : 's'} in your team's Documents (${dest.name})?\n${list}`)) ?? true;
        if (!ok) return { content: 'The user declined. Nothing was created.', display: 'Queue not run (declined)' };
        const done = [];
        const failed = [];
        for (const [i, j] of jobs.entries()) {
          const before = new Set(scans.keys());
          try {
            const { title, id } = await writeAntistratDoc(j.team, j.maps, j.style, dest, (label) => ctx.onProgress?.(`Document ${i + 1} of ${jobs.length}: ${label}`), j.side, j.gifs);
            done.push(id ? `${title} (id ${id})` : title);
          } catch (err) {
            failed.push(`${j.team.name}: ${err.message}`);
          }
          // A long queue would otherwise hold every scan's rounds in memory.
          for (const k of scans.keys()) if (!before.has(k)) scans.delete(k);
        }
        return {
          content: fit({ saved: done, failed, saved_to: `your team's Documents (${dest.name})` }),
          display: `Saved ${done.length} of ${jobs.length} document${jobs.length === 1 ? '' : 's'}${failed.length ? `, ${failed.length} failed` : ''}`,
          link: '/team/documents'
        };
      }
      case 'classify_rounds': {
        const { payload } = await library();
        const byId = new Map(payload.demos.map((d) => [String(d.id), d]));
        const mapCode = mapCodeOf(args.map);
        const want = (c) =>
          c.kind !== 'no-hit' || args.kind === 'no-hit'
            ? (!args.kind || c.kind === args.kind) && (!args.site || c.site === String(args.site).toUpperCase())
            : false;
        const best = Math.max(1, Math.min(8, Math.round(args.best) || 3));
        /** One team's T rounds on the map, classified, filtered. */
        const classified = (scan) => {
          const { rounds, network, nameOf } = scan.results.extract;
          return rounds
            .filter((r) => r.side === 'T' && (!args.full_buy || (r.ownEcon === 4 && r.oppEcon === 4)))
            .map((r) => ({ r, c: classifyRound(r, network, { nameOf, mapCode: scan.mapCode }) }))
            .filter((x) => x.c);
        };
        const ref = (x, team) => {
          const d = byId.get(String(x.r.demoId));
          const { score, pace, ...c } = x.c;
          return { ...(team ? { team } : {}), round: d ? `${matchLabel(d)}, round ${x.r.round}` : `round ${x.r.round}`, match: x.r.demoId, number: x.r.round, ...c };
        };
        if (String(args.team || '').trim().toLowerCase() === 'all') {
          const teams = (await library()).teams.filter((t) => payload.demos.filter((d) => d.map === mapCode && (teamNameKey(d.name1, d.t1) === t.key || teamNameKey(d.name2, d.t2) === t.key)).length >= 2);
          if (!teams.length) throw new ToolError(`No team has 2+ demos on ${mapName(mapCode)}.`);
          const rows = [];
          const top = [];
          const failed = [];
          for (const [i, t] of teams.entries()) {
            try {
              const scan = await teamScan(t.name, mapCode, (label) => ctx.onProgress?.(`Team ${i + 1} of ${teams.length}: ${label}`));
              const all = classified(scan);
              const hit = all.filter((x) => want(x.c));
              const won = hit.filter((x) => x.c.won).length;
              rows.push({ team: scan.team.name, t_rounds: all.length, matched: hit.length, won, win_pct: hit.length ? Math.round((won / hit.length) * 100) : null });
              top.push(...hit.map((x) => ({ x, team: scan.team.name })));
            } catch (err) {
              failed.push(`${t.name}: ${err.message}`);
            }
          }
          const ranked = rows.filter((r) => r.matched >= 3).sort((a, b) => b.win_pct - a.win_pct || b.matched - a.matched);
          const thin = rows.filter((r) => r.matched && r.matched < 3).map((r) => `${r.team} ${r.won} of ${r.matched}`);
          const bestRounds = top.sort((a, b) => b.x.c.score - a.x.c.score).slice(0, best * 2).map(({ x, team }) => ref(x, team));
          return {
            content: fit({ map: mapName(mapCode), kind: args.kind || 'any', site: args.site || 'any', ranked_by_win_rate: ranked, ...(thin.length ? { too_few_to_rank: thin.join(', ') } : {}), best_rounds: bestRounds, ...(failed.length ? { failed } : {}), note: 'Ranked with 3+ matching rounds; under about 8 is thin.' }),
            display: `Classified T rounds of ${rows.length} teams on ${mapName(mapCode)}`
          };
        }
        const scan = await teamScan(args.team, args.map, ctx.onProgress);
        const all = classified(scan);
        const hit = all.filter((x) => want(x.c));
        const groups = new Map();
        for (const x of hit) {
          const key = x.c.kind === 'no-hit' ? 'no hit' : `${x.c.site} ${x.c.kind}`;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(x);
        }
        const kinds = [...groups.entries()]
          .sort((a, b) => b[1].length - a[1].length)
          .map(([key, list]) => {
            const won = list.filter((x) => x.c.won).length;
            const splits = list.filter((x) => x.c.kind === 'split');
            const laneMix = splits.length ? Object.entries(splits.reduce((m, x) => ((m[x.c.lanes.map((l) => l.from).sort().join(' + ')] = (m[x.c.lanes.map((l) => l.from).sort().join(' + ')] || 0) + 1), m), {})).map(([k, n]) => `${k}: ${n}`) : undefined;
            return {
              kind: key,
              rounds: list.length,
              won,
              win_pct: Math.round((won / list.length) * 100),
              after_a_fake: list.filter((x) => x.c.fake).length,
              ...(laneMix ? { lanes: laneMix } : {}),
              best: [...list].sort((a, b) => b.c.score - a.c.score).slice(0, best).map((x) => ref(x))
            };
          });
        return {
          content: fit({ team: scan.team.name, map: mapName(scan.mapCode), t_rounds: all.length, matched: hit.length, ...(args.full_buy ? { buys: 'full vs full only' } : {}), kinds, how: 'execute = one lane with 3+ grenades onto the site before the entry; split = 2+ lanes on the site within 12 s; joiners arrived later and are not a lane.' }),
          display: `Classified ${all.length} T rounds of ${scan.team.name} on ${mapName(scan.mapCode)}`,
          link: roundsLink(hit.map((x) => x.r.file))
        };
      }
      case 'player_patterns': {
        // Where each player starts, on one map or every map at once: the 19 Oct Nexus question read
        // six whole antistrat sheets and six full pattern lists for this and never fit them all.
        if (String(args.map || '').trim().toLowerCase() === 'all' || args.brief) {
          const team = await teamOf(args.team);
          const maps = String(args.map || '').trim().toLowerCase() === 'all' ? await mapsOf(team, ['all'], 1) : [mapCodeOf(args.map)];
          const side = args.side === 'T' || args.side === 'CT' ? args.side : 'both';
          const out = [];
          const files = [];
          for (const [i, m] of maps.entries()) {
            try {
              const scan = await teamScan(team.name, m, (label) => ctx.onProgress?.(`Map ${i + 1} of ${maps.length}: ${label}`));
              const { rounds, network, nameOf } = scan.results.extract;
              const found = playerPatterns(rounds, network, { nameOf, side, player: args.player, fullBuyOnly: !args.all_buys });
              files.push(...found.flatMap((x) => x.files));
              out.push({
                map: mapName(m),
                demos: scan.demoIds.length,
                players: found.map((x) => ({ player: x.player, side: x.side, rounds: x.rounds, starts: (x.how_he_plays || []).find((l) => /^Starts\b/.test(l)) || 'no usual start' }))
              });
            } catch (err) {
              out.push({ map: mapName(m), error: err.message });
            }
          }
          return {
            content: fit({ team: team.name, buys: args.all_buys ? 'all' : 'full buys', maps: out, how: 'Where each player starts, per map and side, with the rounds it is counted over. Ask player_patterns for one map for how they play.' }),
            display: `Read where ${team.name}'s players start on ${maps.length} map${maps.length === 1 ? '' : 's'}`,
            link: roundsLink([...new Set(files)])
          };
        }
        const scan = await teamScan(args.team, args.map, ctx.onProgress);
        const { rounds, network, nameOf } = scan.results.extract;
        const side = args.side === 'T' || args.side === 'CT' ? args.side : 'both';
        const found = playerPatterns(rounds, network, { nameOf, side, player: args.player, fullBuyOnly: !args.all_buys });
        if (!found.length) throw new ToolError(args.player ? `No player matching "${args.player}" with 3+ rounds for ${scan.team.name} on ${mapName(scan.mapCode)}.` : `Too few rounds for ${scan.team.name} on ${mapName(scan.mapCode)}.`);
        return {
          content: fit({
            team: scan.team.name,
            map: mapName(scan.mapCode),
            buys: args.all_buys ? 'all' : 'full buys',
            players: found.map(({ files, ...x }) => x),
            how: 'Each line counts rounds. Write it as habits and what to do about them; keep the counts.'
          }),
          display: `Read how ${found.length === 1 ? found[0].player : `${new Set(found.map((x) => x.player)).size} players`} play ${mapName(scan.mapCode)}`,
          link: roundsLink([...new Set(found.flatMap((x) => x.files))])
        };
      }
      case 'find_weaknesses': {
        const scan = await teamScan(args.team, args.map, ctx.onProgress);
        const sides = args.side === 'T' || args.side === 'CT' ? [args.side] : ['T', 'CT'];
        const { rounds, network } = scan.results.extract;
        const found = sides.map((side) => findWeaknesses(rounds, network, { side }));
        const out = found.map((w) => ({
          side: w.side,
          baseline: w.baseline.text,
          weaknesses: w.weaknesses.slice(0, 10).map((x) => `${x.text} [${x.kind}, ${x.rounds} rounds]`),
          situations: w.situations.map((x) => x.text)
        }));
        const exploits = opinionsFrom(scan.report()).slice(0, 10).map((o) => o.text);
        const files = found.flatMap((w) => w.weaknesses.slice(0, 3).flatMap((x) => x.files));
        const n = out.reduce((a, o) => a + o.weaknesses.length, 0);
        return {
          content: fit({ team: scan.team.name, map: mapName(scan.mapCode), sides: out, exploits }),
          display: `Found ${n} weakness${n === 1 ? '' : 'es'} for ${scan.team.name} on ${mapName(scan.mapCode)}`,
          link: roundsLink([...new Set(files)])
        };
      }
      case 'review_antistrat_document': {
        const { doc, note: docNote } = await documentOf(args.title, args.id);
        // Part 2, 3 ... of a review already made this session: read from it, nothing is counted again.
        const earlier = reviews.get(doc.id);
        if (Number(args.part) > 1 && earlier?.lines) {
          const page = partOf(earlier.lines, args.part);
          return {
            content: fit({ title: doc.title, id: doc.id, ...partNote(page), lines: page.lines }),
            display: `Review of "${doc.title}", part ${page.part} of ${page.parts}`,
            link: '/team/documents'
          };
        }
        const outline = outlineOfHtml(doc.html || '');
        const style = styleOfTitle(doc.title);
        /** The points a document in this style would carry: what "missing" is judged against. */
        const sameStyle = [];
        const subject = args.team ? { team: args.team, maps: args.maps || [] } : subjectOfTitle(doc.title);
        let fresh = [];
        const findings = [];
        let note = '';
        if (subject?.team) {
          try {
            const team = await teamOf(subject.team);
            const maps = await mapsOf(team, subject.maps?.length ? subject.maps : ['all']);
            for (const m of maps) {
              const scan = await teamScan(team.name, m, ctx.onProgress);
              fresh.push(...freshPoints(scan, ['full', 'outline', 'sixpack']));
              sameStyle.push(...freshPoints(scan, [style]));
              // What "Notes and preparation" may draw on: measured weaknesses and the rule-bot's exploits.
              const { rounds, network } = scan.results.extract;
              for (const side of ['T', 'CT']) {
                for (const x of findWeaknesses(rounds, network, { side }).weaknesses.slice(0, 5)) {
                  findings.push({ side: `${mapName(m)} ${side}`, section: 'Weaknesses', text: x.text, files: x.files });
                }
              }
              for (const o of opinionsFrom(scan.report()).slice(0, 8)) findings.push({ side: mapName(m), section: 'Exploits', text: o.text, files: o.files || [] });
            }
          } catch (err) {
            note = `Not compared with the data: ${err.message}`;
          }
        } else {
          note = 'Not compared with the data: the title does not name a team and maps. Call again with team and maps.';
        }
        const review = reviewOutline(outline, fresh, { missingFrom: sameStyle });
        // A new review starts a new rewrite: the next one is a fresh "Reviewed:" copy.
        rewriteCopies.delete(doc.id);
        pendingRewrites.delete(doc.id);
        pendingEdits.delete(doc.id);
        let n = 0;
        // Edits name points by these numbers and sections by these headings (editDocument reads them the same way).
        const numbered = outline.map((p) => (p.heading ? `## ${sectionName(p)}` : `${n++}. ${p.text}`));
        // A long document's review comes in parts (the 417-point Drama sheet was cut after the first
        // stretch and the model fetched it again and again): issues first, then what the notes may
        // draw on, then the outline.
        const lines = [
          'ISSUES:',
          ...review.issues.map((x) => `[${x.kind}] ${x.text}`),
          'FOR NOTES (their weaknesses and exploits):',
          ...findings.map((f) => `${f.side} ${f.section}: ${f.text}`),
          'OUTLINE (numbered points):',
          ...numbered
        ];
        // The html as reviewed: edits are made in it, by the review's numbers.
        reviews.set(doc.id, { outline, fresh, findings, issues: review.issues.map((x) => x.text), lines, html: String(doc.html || '') });
        const page = partOf(lines, 1);
        return {
          content: fit({ title: doc.title, id: doc.id, note: [docNote, note].filter(Boolean).join(' '), points: review.points, issue_counts: review.counts, ...partNote(page), lines: page.lines }),
          display: `Reviewed "${doc.title}": ${review.issues.length} issue${review.issues.length === 1 ? '' : 's'}`,
          link: '/team/documents'
        };
      }
      case 'rewrite_antistrat_document': {
        const { dest, doc } = await documentOf(args.title, args.id);
        const seen = reviews.get(doc.id);
        if (!seen) throw new ToolError('Review the document first with review_antistrat_document.');
        const replace = args.mode === 'replace';
        const title = replace ? doc.title : `Reviewed: ${String(doc.title).replace(/^reviewed:\s*/i, '')}`;
        const sent = Array.isArray(args.sections) ? args.sections : [];
        const edits = Array.isArray(args.edits) ? args.edits : [];
        if (sent.length && edits.length) throw new ToolError('Send edits or sections, not both: edits change parts of the document, sections rebuild all of it.');
        const copy = rewriteCopies.get(doc.id);
        const target = replace ? doc.id : copy?.copyId || '';
        // Numbers new text may use: the review's points, the fresh sheet and findings, this turn's data
        // tools, the review's own issues (its corrected numbers), and what an earlier call for this review
        // saved (checked then, perhaps against an earlier question's queries).
        const savedTexts = copy?.outline ? copy.outline.filter((p) => !p.heading).map((p) => p.text) : (copy?.sections || []).flatMap((s) => s?.points || []);
        const numbers = { text: [...turnNumbers, ...(seen.issues || []), ...savedTexts].join(' '), files: [] };
        const known = [...seen.outline.filter((p) => !p.heading), ...seen.fresh, ...seen.findings, numbers];

        // Edits: made in the document as reviewed, by the review's numbers; the rest of it stays as it was.
        // Every call replays the edits saved before it, so later calls grow the same copy.
        if (edits.length || (!sent.length && pendingEdits.has(doc.id))) {
          if (copy?.sections) {
            throw new ToolError(`"${title}" was rebuilt from whole sections, so the review's point numbers no longer fit it. Send the sections to change again: a section sent with the same heading replaces it.`);
          }
          if (pendingRewrites.has(doc.id)) throw new ToolError('Sections sent for this document are waiting to be saved: call again with final true and no edits to save them first.');
          const now = String(doc.html || '');
          if (now !== seen.html && now !== copy?.html) throw new ToolError('The document changed after the review: review it again, then edit by its new numbers.');
          const before = copy?.edits || [];
          const kept = pendingEdits.get(doc.id) || [];
          // An edit sent again (after a refusal, or already saved) is made once.
          const keys = new Set([...before, ...kept].map(editKey));
          const fresh = [];
          for (const e of edits) {
            const key = editKey(e);
            if (!keys.has(key)) fresh.push(e);
            keys.add(key);
          }
          const all = [...before, ...kept, ...fresh];
          const out = editDocument(seen.html, all, known, escapeHtml, { checkFrom: before.length });
          const refused = new Set(out.refused.map((r) => r.index));
          const good = all.filter((_, i) => i >= before.length && !refused.has(i));
          const edit = (n) => `${n} edit${n === 1 ? '' : 's'}`;
          if (out.refused.length) {
            if (good.length) pendingEdits.set(doc.id, good);
            else pendingEdits.delete(doc.id);
            throw new ToolError(
              `Not made: ${out.refused.map((r) => r.why).join(' ')} ${
                good.length
                  ? `The other ${edit(good.length)} ${good.length === 1 ? 'is' : 'are'} kept and nothing is saved yet: send only the fixed edits (not the kept ones again), or call again with no edits to save the kept ones without them.`
                  : 'Nothing is saved.'
              }`
            );
          }
          if (args.final === false) {
            pendingEdits.set(doc.id, good);
            return {
              content: `Kept ${edit(fresh.length)} (${good.length} so far). Send the rest, then call again with final true. Nothing is saved yet.`,
              display: `Kept ${edit(good.length)} to the document`
            };
          }
          pendingEdits.delete(doc.id);
          if (!good.length) return { content: `Nothing new: ${edits.length === 1 ? 'that edit is' : 'those edits are'} already in "${title}".`, display: 'No new edits' };
          const what = out.done.join('; ');
          const q = replace
            ? `Overwrite "${doc.title}" with these changes: ${what}? The old text is not kept.`
            : `${target ? 'Update the edited copy' : 'Save an edited copy'} "${title}" in your team's Documents (${dest.name})? Changes: ${what}.`;
          const ok = (await ctx.confirm?.(q)) ?? true;
          if (!ok) return { content: 'The user declined. Nothing was saved.', display: 'Edits not saved (declined)' };
          const saved = await saveTeamDocument(dest.id, target ? { id: target, title, html: out.html } : { title, html: out.html });
          const copyId = target || saved?.document?.id || '';
          rewriteCopies.set(doc.id, { copyId, edits: [...before, ...good], html: out.html, outline: out.outline });
          const verb = target && !replace ? 'Updated' : 'Saved';
          const points = out.outline.filter((p) => !p.heading).length;
          return {
            content: `${verb} "${title}"${copyId ? ` (id ${copyId})` : ''}: ${what}. ${points} point${points === 1 ? '' : 's'} in all, the rest as it was. Later edits for this document are added to it.`,
            display: `${verb} "${title}"`,
            link: '/team/documents'
          };
        }

        // Sections: parts of a long document are sent a few sections at a time and saved by the final call.
        // A section sent again (same side and heading) replaces the earlier one in its place.
        // Sections already saved by an earlier call for this review come first (an edited copy's, read
        // from its outline), so a rewrite sent in several calls (with or without final false) grows one document.
        if (pendingEdits.has(doc.id)) throw new ToolError('Edits sent for this document are waiting to be saved: call again with no sections to save them first.');
        if (copy?.outline && !sent.length && !pendingRewrites.has(doc.id)) throw new ToolError(`Nothing to save: "${title}" already has the earlier edits. Send edits or sections to change it.`);
        const merged = new Map();
        const base = copy?.outline ? sectionsOfOutline(copy.outline) : copy?.sections || [];
        for (const s of [...base, ...(pendingRewrites.get(doc.id) || []), ...sent]) merged.set(`${s?.side || ''}|${s?.heading || ''}`, s);
        const sections = [...merged.values()];
        if (args.final === false) {
          if (!sent.length) throw new ToolError('Send at least one section, or call with final true to save what was sent.');
          pendingRewrites.set(doc.id, sections);
          return {
            content: `Kept ${sent.length} section${sent.length === 1 ? '' : 's'} (${sections.length} so far). Send the next sections, then call again with final true. Nothing is saved yet.`,
            display: `Kept ${sections.length} section${sections.length === 1 ? '' : 's'} of the rewrite`
          };
        }
        let built;
        try {
          built = buildRewrite({ title, sections }, known, escapeHtml);
        } catch (err) {
          // Kept, so the model corrects the one point and sends the final call again, not the whole document.
          if (sections.length) pendingRewrites.set(doc.id, sections);
          throw new ToolError(`${err.message}${sent.length ? ' The sections you sent are kept: fix that point in a section sent again with the same heading, or leave it out.' : ''}`);
        }
        pendingRewrites.delete(doc.id);
        const q = replace
          ? `Overwrite "${doc.title}" with the rewritten version (${built.points} points)? The old text is not kept.`
          : `${target ? 'Update' : 'Save'} the rewritten version (${built.points} points) as "${title}" in your team's Documents (${dest.name})?`;
        const ok = (await ctx.confirm?.(q)) ?? true;
        if (!ok) return { content: 'The user declined. Nothing was saved.', display: 'Rewrite not saved (declined)' };
        const saved = await saveTeamDocument(dest.id, target ? { id: target, title, html: built.html } : { title, html: built.html });
        const copyId = target || saved?.document?.id || '';
        rewriteCopies.set(doc.id, { copyId, sections });
        return {
          content: `${target && !replace ? 'Updated' : 'Saved'} "${title}"${copyId ? ` (id ${copyId})` : ''}: ${sections.length} section${sections.length === 1 ? '' : 's'}, ${built.points} points. More sections sent for this document are added to it.`,
          display: `Saved "${title}"`,
          link: '/team/documents'
        };
      }
      case 'database_query': {
        const table = args.table === 'teams' ? 'teams' : 'players';
        const filter = {};
        if (args.map) filter.maps = [mapCodeOf(args.map)];
        if (args.side === 'T' || args.side === 'CT') filter.side = args.side;
        if (args.buy && args.buy !== 'any') filter.econ = BUY_CODE[args.buy];
        if (args.vs_buy && args.vs_buy !== 'any') filter.oppEcon = BUY_CODE[args.vs_buy];
        if (args.result === 'won' || args.result === 'lost') filter.result = args.result;
        if (args.team) filter.teamName = (await teamOf(args.team)).name;
        if (args.date_from) filter.dateFrom = String(args.date_from);
        if (args.date_to) filter.dateTo = String(args.date_to);
        if (args.rank_own) filter.rankOwn = String(args.rank_own);
        if (args.rank_opp) filter.rankOpp = String(args.rank_opp);
        if (Number.isFinite(args.min_rounds) && args.min_rounds > 0) filter.minRounds = args.min_rounds;
        ctx.onProgress?.('Reading the Database…');
        // Sorted on the server before the 400 are cut, so "best by ADR" is the
        // best of the whole table, not of the 400 best rated. A server that
        // predates `sort` ignores it and the sort below still runs.
        const res = await fetchAggregate(filter, {
          tables: table,
          limit: 400,
          sort: args.sort_by || (table === 'players' ? 'rating' : 'avgRating')
        });
        let rows = res[table] || [];
        if (!rows.length) {
          return { content: `No ${table} match these filters.`, display: `Database: no ${table} match` };
        }
        const sortKey = args.sort_by && args.sort_by in rows[0] ? args.sort_by : table === 'players' ? 'rating' : 'avgRating';
        rows = [...rows].sort((a, b) => (Number(b[sortKey]) || 0) - (Number(a[sortKey]) || 0));
        const served = res[table === 'players' ? 'playersTotal' : 'teamsTotal'];
        const total = Number.isFinite(served) ? served : rows.length;
        rows = rows.slice(0, Math.max(1, Math.min(40, Math.round(args.limit) || 15)));
        const base = table === 'players' ? PLAYER_COLUMNS : TEAM_COLUMNS;
        const asked = [...new Set([...(Array.isArray(args.columns) ? args.columns : []), ...(args.sort_by ? [args.sort_by] : [])])];
        const extra = asked.flatMap((c) => [c, ...columnSamples(c)]);
        const wanted = [...new Set([...base, ...extra])].filter((c) => c in rows[0]);
        const unknown = asked.filter((c) => !(c in rows[0]));
        const info = columnInfo(table);
        const notes = Object.fromEntries(asked.filter((c) => info.has(c) && c in rows[0]).map((c) => [c, info.get(c).about]));
        const round = (v) => (typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 1000) / 1000 : v);
        const out = rows.map((r) => Object.fromEntries(wanted.map((c) => [c, round(r[c])])));
        return {
          content: fit({
            table,
            filters: filter,
            sorted_by: sortKey,
            ...(sortKey !== args.sort_by && args.sort_by ? { note: `"${args.sort_by}" is not a column here, so the rows are sorted by ${sortKey}.` } : {}),
            ...(Object.keys(notes).length ? { columns_meaning: notes } : {}),
            ...(unknown.length ? { unknown_columns: unknown, available_columns: [...info.keys()] } : {}),
            rows_total: total,
            ...(total <= rows.length ? { note_complete: `These are all ${total} rows. A larger limit returns the same rows. There is no per-map column: for a best map, call once per map with the "map" filter and compare.` } : {}),
            rows: out
          }),
          display: `Database: ${out.length} of ${total} ${table}, by ${sortKey}`,
          link: '/database'
        };
      }
      case 'list_matches': {
        const { payload } = await library();
        let list = [...payload.demos];
        if (args.map) {
          const code = mapCodeOf(args.map);
          list = list.filter((d) => d.map === code);
        }
        if (args.team) {
          const team = await teamOf(args.team);
          const side = (d) => (teamNameKey(d.name1, d.t1) === team.key ? 1 : teamNameKey(d.name2, d.t2) === team.key ? 2 : 0);
          list = list.filter((d) => side(d));
          if (args.opponent) {
            const opp = await teamOf(args.opponent);
            list = list.filter((d) => (side(d) === 1 ? teamNameKey(d.name2, d.t2) : teamNameKey(d.name1, d.t1)) === opp.key);
          }
        } else if (args.opponent) {
          // "matches against X" without a team: every match X played.
          const opp = await teamOf(args.opponent);
          list = list.filter((d) => teamNameKey(d.name1, d.t1) === opp.key || teamNameKey(d.name2, d.t2) === opp.key);
        }
        const total = list.length;
        if (!total) return { content: fit({ total: 0, matches: [], note: 'No match in the library fits. list_teams shows the teams and their maps.' }), display: 'No matches found' };
        const limit = Math.max(1, Math.min(30, Math.round(args.limit) || 10));
        if (args.random) {
          for (let i = list.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [list[i], list[j]] = [list[j], list[i]];
          }
        } else list.sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));
        const rows = list.slice(0, limit).map((d) => ({ match: d.id, label: matchLabel(d), map: MAPS[d.map]?.name || d.map, team1: d.name1 || d.t1, team2: d.name2 || d.t2, date: shortDate(d.uploadedAt, false) }));
        return {
          content: fit({ total, shown: rows.length, ...(args.random ? { picked: 'at random' } : { order: 'newest first' }), matches: rows }),
          display: args.random ? `Picked ${rows[0].label}` : `Found ${total} match${total === 1 ? '' : 'es'}`
        };
      }
      case 'match_summary': {
        const d = await matchById(args.match);
        ctx.onProgress?.('Reading the match…');
        const rounds = await roundsOfMatch(d);
        const label = matchLabel(d);
        if (!rounds.length) {
          return {
            content: fit({ match: d.id, label, note: 'The library has no rounds it can tie to this match (old round names carry no match id). Its rounds can still be found with find_rounds by team and map, but they may mix in other matches between the same teams.' }),
            display: `No rounds for ${label}`
          };
        }
        const name1 = d.name1 || d.t1;
        const name2 = d.name2 || d.t2;
        // Round files name the teams by the per-demo ids; team1 of a round is not always the demo's team 1.
        const winnerName = (r) => {
          const id = r.winner === 1 ? r.team1 : r.team2;
          return id === d.t1 ? name1 : id === d.t2 ? name2 : id;
        };
        const score = { [name1]: 0, [name2]: 0 };
        const half = { [name1]: 0, [name2]: 0 };
        for (const r of rounds) {
          const w = winnerName(r);
          score[w] = (score[w] || 0) + 1;
          if (r.round <= 12) half[w] = (half[w] || 0) + 1;
        }
        const numbers = rounds.map((r) => r.round);
        const missing = [];
        for (let n = 1; n <= Math.max(...numbers); n++) if (!numbers.includes(n)) missing.push(n);
        const a = score[name1];
        const b = score[name2];
        const complete = matchComplete(a, b) && !missing.length;
        let players = [];
        try {
          const agg = await fetchAggregateForRounds(rounds.map((r) => r.file), { tables: 'players', demos: [d.id], limit: 20 });
          const round3 = (v) => (typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 100) / 100 : v);
          players = (agg.players || [])
            .sort((x, y) => (Number(y.rating) || 0) - (Number(x.rating) || 0))
            .map((p) => ({ name: p.name, team: p.teamLabel, rating: round3(p.rating), kills: p.kills, deaths: p.deaths, adr: round3(p.adr), kast: round3(p.kast), rounds: p.rounds }));
        } catch (err) {
          players = [];
          ctx.onProgress?.(`Player stats failed: ${err.message}`);
        }
        const out = {
          match: d.id,
          label,
          map: MAPS[d.map]?.name || d.map,
          date: shortDate(d.uploadedAt, false),
          score: `${name1} ${a} - ${b} ${name2}`,
          winner: a === b ? 'level' : a > b ? name1 : name2,
          first_half: `${name1} ${half[name1]} - ${half[name2]} ${name2}`,
          rounds_in_library: rounds.length,
          ...(missing.length ? { missing_rounds: missing } : {}),
          complete,
          complete_note: complete
            ? 'A finished match (MR12: first to 13, overtime in blocks of 6 rounds).'
            : `Not a finished score under MR12 (first to 13; 12-12 goes to overtime)${missing.length ? ' and rounds are missing' : ''}: the library may not have the whole match.`,
          round_winners: rounds.map((r) => `${r.round} ${winnerName(r)}`).join(', '),
          players: players.length ? players : 'Player stats could not be read for this match.',
          top_performer: players[0] ? `${players[0].name} (${players[0].team}), rating ${players[0].rating}` : undefined
        };
        return { content: fit(out), display: `${label}: ${out.score}`, link: roundsLink(rounds.map((r) => r.file)) };
      }
      case 'find_rounds': {
        // "rounds against X" without a team is every round X played.
        if (args.opponent && !args.team) args = { ...args, team: args.opponent, opponent: undefined };
        const { payload } = await library();
        const idsOf = (team) => idsOfTeam(payload, team);
        const query = {};
        if (args.map) query.maps = [mapCodeOf(args.map)];
        let team = null;
        let opp = null;
        /** The team's own buy, checked here: a team plays under a different id in each demo, and the server's teamEconomyOf takes one. */
        let teamBuy = null;
        if (args.team) {
          team = await teamOf(args.team);
          query.teams = [...idsOf(team)];
          // The opponent narrows the search; it is checked below, since the server's
          // teams filter keeps a round when either side is in it.
          if (args.opponent) opp = await teamOf(args.opponent);
          if (args.won_by === 'team') query.wonBy = [...idsOf(team)];
          if (args.buy && args.buy !== 'any') teamBuy = BUY_CODE[args.buy];
        } else if (args.opponent) {
          throw new ToolError('opponent needs team: name both teams.');
        }
        if (args.player) {
          const roster = await fetchRoster();
          const q = String(args.player).trim().toLowerCase();
          const hit = (roster?.players || []).find((p) => String(p.n || '').toLowerCase() === q || String(p.k || '').toLowerCase() === q);
          if (!hit) throw new ToolError(`No player called "${args.player}" in the library.`);
          query.players = [hit.i];
        }
        // One match lists all its rounds (a match has at most ~30 plus overtime); a search shows 12 unless asked.
        const limit = args.match ? Math.max(1, Math.min(40, Math.round(args.limit) || 40)) : Math.max(1, Math.min(30, Math.round(args.limit) || 12));
        let list;
        let cap = 0;
        let capped = false;
        let matchDemo = null;
        if (args.match) {
          matchDemo = await matchById(args.match);
          list = await roundsOfMatch(matchDemo);
        } else {
          cap = teamBuy === null && !opp ? 400 : 2000;
          const res = await findRounds(query, cap);
          list = res.rounds || [];
          capped = list.length >= cap;
        }
        if (team) {
          const mine = idsOf(team);
          if (opp) {
            const theirs = idsOf(opp);
            list = list.filter((r) => (mine.has(r.team1) && theirs.has(r.team2)) || (mine.has(r.team2) && theirs.has(r.team1)));
          }
          if (args.won_by === 'opponent') list = list.filter((r) => !mine.has(r.winner === 1 ? r.team1 : r.team2));
          if (teamBuy !== null) list = list.filter((r) => buyBucket(mine.has(r.team1) ? r.econ1 : r.econ2) === teamBuy);
        }
        const names = teamNames(payload);
        const nameOf = (id) => names.get(id) || id;
        const matches = new Map(payload.demos.map((d) => [String(d.id), matchLabel(d)]));
        const total = list.length;
        if (matchDemo) {
          // One match: its rounds in order, each with its half and the score going in.
          const before = scoresBefore(matchDemo, list);
          const winner = winnerNameIn(matchDemo);
          const rows = list.slice(0, limit).map((r) => ({ number: r.round, round: r.file, half: halfOf(r.round), score_before: before.get(r.file), winner: winner(r), buys: `${r.econ1}-${r.econ2}` }));
          return {
            content: fit({
              match: matchDemo.id,
              label: matchLabel(matchDemo),
              total_matching: total,
              shown: rows.length,
              ...(rows.length < total ? { more: `${total - rows.length} more rounds: call again with a larger limit, or read one round by match and number.` } : {}),
              rounds: rows,
              buys: '0 pistol, 1 eco, 2 half, 3 force, 4 full, 5 full with AWP (team 1 of the round file first)'
            }),
            display: `${matchLabel(matchDemo)}: ${total} round${total === 1 ? '' : 's'}`,
            link: roundsLink(list.map((r) => r.file))
          };
        }
        const rows = list.slice(0, limit).map((r) => {
          const match = matchOfFile(r.file);
          return {
            round: r.file,
            label: `${matches.get(match) || `${nameOf(r.team1)} vs ${nameOf(r.team2)}, ${r.mapName}`}, round ${r.round}`,
            match: match || 'unknown (an old round name)',
            map: r.mapName,
            number: r.round,
            team1: nameOf(r.team1),
            team2: nameOf(r.team2),
            winner: nameOf(r.winner === 1 ? r.team1 : r.team2),
            buys: `${r.econ1}-${r.econ2}`
          };
        });
        const distinct = new Set(list.map((r) => matchOfFile(r.file))).size;
        return {
          content: fit({
            total_matching: capped ? `${total}+ (the search stops at ${cap} rounds)` : total,
            from_matches: distinct,
            shown: rows.length,
            ...(rows.length < total ? { more: `${total - rows.length} more: call again with a larger limit (at most 30) or a narrower filter.` } : {}),
            rounds: rows,
            buys: '0 pistol, 1 eco, 2 half, 3 force, 4 full, 5 full with AWP'
          }),
          display: `Found ${total} round${total === 1 ? '' : 's'}${total > rows.length ? `, showing ${rows.length}` : ''}`,
          link: roundsLink(list.map((r) => r.file))
        };
      }
      case 'round_details': {
        const notFound = 'No round with that file. Never write a round file yourself: give match and number, or copy a file from find_rounds exactly.';
        const meta = await fetchRoundMeta(String(args.round || '')).catch((err) => {
          if (/not found/i.test(err?.message || '')) throw new ToolError(notFound);
          throw err;
        });
        if (!meta) throw new ToolError(notFound);
        // Where the round sits in its match: the half and the score going in.
        let place = {};
        const demoId = matchOfFile(args.round);
        if (demoId) {
          try {
            const d = await matchById(demoId);
            place = { match: d.id, half: halfOf(meta.round), score_before: scoresBefore(d, await roundsOfMatch(d)).get(String(args.round)) };
          } catch {
            /* the round still reads without its place in the match */
          }
        }
        const name = new Map((meta.players || []).map((p) => [p.id, p.name]));
        const tickRate = meta.tickRate || 64;
        const clock = (tick) => {
          const left = 115 - (tick - meta.freezeEndTick) / tickRate;
          const s = Math.max(0, Math.round(left));
          return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
        };
        const weapons = meta.weapons || [];
        const out = {
          map: meta.mapName,
          round: meta.round,
          ...place,
          team1: `${meta.team1?.name} (${meta.team1Side})`,
          team2: `${meta.team2?.name} (${meta.team2Side})`,
          winner: meta.winner === 1 ? meta.team1?.name : meta.team2?.name,
          buys: { team1: meta.econ1, team2: meta.econ2 },
          players: (meta.players || []).map((p) => `${p.name} (team ${p.team})`),
          kills: (meta.events?.kills || []).map((k) => `${clock(k.tick)} ${name.get(k.attacker) || k.attacker} > ${name.get(k.victim) || k.victim} ${k.weapon}${k.headshot ? ' hs' : ''}`),
          grenades: (meta.events?.grenades || []).slice(0, 60).map((g) => `${clock(g.tick ?? g.throwTick ?? meta.freezeEndTick)} ${name.get(g.player || g.thrower) || g.player || ''} ${weapons[g.weapon] || g.type || g.kind || ''}`.trim()),
          bomb: (meta.events?.bomb || []).map((b) => `${clock(b.tick)} ${b.type || b.event || ''}`.trim())
        };
        return { content: fit(out), display: `Round ${meta.round} on ${meta.mapName}`, link: `/demos?rounds=${encodeURIComponent(String(args.round))}` };
      }
      case 'team_documents': {
        const myTeams = await fetchTeams();
        const team = myTeams?.[0];
        if (!team) throw new ToolError('The user is not in a team, so there are no team documents.');
        const docs = team.documents || [];
        if (!String(args.title || '').trim() && !args.id) {
          const newest = [...docs].sort((a, b) => updatedOf(b) - updatedOf(a));
          return {
            content: fit({
              team: team.name,
              total: docs.length,
              documents: newest.slice(0, 40).map((d) => ({ id: d.id, title: d.title, updated: shortDate(updatedOf(d)) })),
              ...(docs.length > 40 ? { note: `Newest 40 of ${docs.length}. Pass a title to find an older one.` } : {})
            }),
            display: `${docs.length} document${docs.length === 1 ? '' : 's'} in ${team.name}`,
            link: '/team/documents'
          };
        }
        const { doc: full, note: docNote } = await documentOf(args.title, args.id);
        const text = String(full.html || '')
          .replace(/<(br|\/p|\/li|\/h[1-6]|\/tr)[^>]*>/gi, '\n')
          .replace(/<[^>]+>/g, '')
          .replace(/&nbsp;/g, ' ')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        const page = partOf(text.split('\n'), args.part);
        return {
          content: fit({ title: full.title, id: full.id, ...(docNote ? { note: docNote } : {}), ...partNote(page), text: page.lines.join('\n') }),
          display: `Read "${full.title}"${page.parts > 1 ? ` (part ${page.part} of ${page.parts})` : ''}`,
          link: '/team/documents'
        };
      }
      case 'team_rankings': {
        const table = await fetchVrsRanks();
        const rows = table instanceof Map ? [...table.values()] : [];
        const q = String(args.query || '').trim().toLowerCase();
        const list = rows
          .filter((r) => !q || String(r.name || '').toLowerCase().includes(q))
          .sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9))
          .slice(0, Math.max(1, Math.min(50, Math.round(args.top) || 20)));
        return { content: fit(list.map((r) => ({ rank: r.rank, team: r.name, points: r.points, region: r.region }))), display: `World ranking: ${list.length} team${list.length === 1 ? '' : 's'}` };
      }
      case 'site_map':
        return { content: fit(SITE_PAGES), display: 'Read the site map' };
      case 'round_value': {
        ctx.onProgress?.('Pricing the round…');
        const r = await roundValueTool({ round: args.round, moments: args.moments });
        return { content: fit(r.out), display: r.display, link: `/demos?rounds=${encodeURIComponent(r.file)}` };
      }
      case 'round_moves':
      case 'round_plays':
      case 'play_review': {
        const run = { round_moves: roundMovesTool, round_plays: roundPlaysTool, play_review: playReviewTool }[name];
        const r = await run(args, { onProgress: ctx.onProgress, signal: ctx.signal });
        return { content: fit(r.out), display: r.display, link: `/demos?rounds=${encodeURIComponent(r.file)}` };
      }
      case 'moment_value': {
        ctx.onProgress?.('Reading the moment…');
        const r = await momentValueTool({ round: args.round, clock: args.clock });
        return { content: fit(r.out), display: r.display, link: `/demos?rounds=${encodeURIComponent(r.file)}` };
      }
      case 'screenshot_round': {
        ctx.onProgress?.('Drawing the round…');
        const shot = await screenshotRound({ round: args.round, clock: args.clock, view: args.view });
        if (!args.show) return shot;
        // Shown to the user as a still they can play on from, which a saved chat can draw again.
        return { ...shot, content: `${shot.content}\n(Shown to the user in the chat.)`, widget: { file: args.round, label: await roundLabelOf(args.round), at: String(args.clock || '1:55') } };
      }
      case 'make_gif': {
        const file = String(args.round || '').trim();
        if (!file) throw new ToolError('Give match and number (or a round file from find_rounds).');
        if (parseClock(args.from) == null || parseClock(args.to) == null) throw new ToolError('Give from and to as round clock times, for example 1:30 and 1:20.');
        const kind = args.view === '3d' ? '3d' : '2d';
        const [{ makeRoundGif }, { gifPageUrl, gifShareUrl }] = await Promise.all([import('../gif/roundGif.js'), import('../gif/gifCapture.js')]);
        ctx.onProgress?.(kind === '3d' ? 'Making a 3D GIF…' : 'Making a GIF…');
        let res;
        try {
          res = await makeRoundGif({
            file,
            kind,
            from: args.from,
            to: args.to,
            quality: args.quality,
            camera: { player: args.player, mode: args.camera === 'third_person' ? 'third' : 'pov' },
            title: args.title,
            description: args.description,
            source: 'eye',
            onProgress: (text) => ctx.onProgress?.(text)
          });
        } catch (err) {
          throw new ToolError(err?.message || 'The GIF could not be made.');
        }
        const m = res.meta;
        const what = `${kind.toUpperCase()} GIF of ${m.mapName} round ${m.round}, ${m.clockFrom} to ${m.clockTo}${m.player ? `, following ${m.player}` : ''} (${res.frames} frames, ${res.size.width}x${res.size.height})`;
        if (!res.gif) {
          return {
            content: `Made a ${what}, but it could not be saved to Bookmarks: ${res.saveError?.message || 'the upload failed'}. Tell the user it was not kept.`,
            display: 'GIF made but not saved'
          };
        }
        return {
          content: `Saved a ${what} to the user's Bookmarks (Visual Notes) and showed it in the chat. Page link (the GIF with its title and description): ${gifPageUrl(res.gif.id)}. Image link (the GIF file itself): ${gifShareUrl(res.gif.id)}${res.capped ? `. It was cut to the longest a ${kind.toUpperCase()} GIF can be.` : ''}`,
          display: `GIF saved: ${gifDisplayTitle(m)}`,
          widget: { gif: { id: res.gif.id, title: gifDisplayTitle(m), width: res.gif.width, height: res.gif.height } }
        };
      }
      case 'show_round': {
        const file = String(args.round || '').trim();
        if (!file) throw new ToolError('Give match and number (or a round file from find_rounds).');
        const label = await roundLabelOf(file);
        const widget = { file, label, ...(args.at ? { at: String(args.at) } : {}), ...(args.from ? { from: String(args.from) } : {}), ...(args.to ? { to: String(args.to) } : {}), ...(args.caption ? { caption: String(args.caption).slice(0, 200) } : {}) };
        return {
          content: `Shown to the user: ${label || 'the round'} (match ${matchOfFile(file) || '?'}, number ${Number(args.number) || '?'}; when the user picks this round, use exactly this match and number)${args.at ? `, paused at ${args.at}` : args.from || args.to ? `, ${args.from || '1:55'} to ${args.to || 'the end'}` : ''}. They can play and scrub it. Do not describe the player itself.`,
          display: `Showing ${label || 'a round'}`,
          widget
        };
      }
      case 'strategy_draft': {
        const file = String(args.round || '').trim();
        if (!file) throw new ToolError('Give match and number (or a round file from find_rounds).');
        const side = String(args.side || '').toUpperCase() === 'CT' ? 'CT' : 'T';
        ctx.onProgress?.('Reading the round…');
        const { meta } = await loadRound(file);
        const mapCode = String(meta.map || '').toUpperCase();
        const playerIds = sidePlayers(meta, side);
        if (playerIds.length < 2) throw new ToolError(`No ${side} side in this round.`);
        // Full ticks: a grenade's setpos is where the thrower stood at release.
        const track = new TickTrack(await fetchRoundTicks(file, 1));
        const { network } = await loadMapContext(mapCode);
        const demoId = matchOfFile(file);
        ctx.onProgress?.('Working out who plays which position…');
        const demoRoles = demoId ? ((await getStatsPayload([demoId], { columns: 'roles' }).catch(() => null))?.demos || []).find((x) => String(x.id) === demoId)?.roles || null : null;
        const { columns, seats } = await resolveSeats({
          mapCode,
          side,
          playerIds,
          demoRoles,
          libraryDemos: async () => {
            try {
              const ids = demosForPlayer(await fetchRoster(), playerIds.find(Boolean));
              return ids.length ? (await getStatsPayload(ids, { columns: 'roles' }))?.demos || [] : [];
            } catch {
              return [];
            }
          },
          network
        });
        if (!columns.length) throw new ToolError(`The stratbook has no ${side} columns for ${mapName(mapCode)}.`);
        const timing = timingFor(meta);
        const elapsedOf = (tick) => (Number(tick) - timing.freezeEndTick) / timing.tickRate;
        const ids = new Set(seats.filter(Boolean));
        const sideGrenades = (meta.events?.grenades || []).filter((g) => ids.has(g.player) && Number.isFinite(Number(g.throwTick))).sort((a, b) => Number(a.throwTick) - Number(b.throwTick));
        // The execute: the densest burst of this side's utility (from the clock the user gave, if any).
        // A strategy is that execute, written from the call; how the players walked to their spots
        // before it is not the strategy. The window opens a few seconds before the first grenade.
        const asked = args.from != null && args.from !== '' ? clockArg(args.from, 0) : null;
        const execute = findExecute(sideGrenades.filter((g) => asked == null || elapsedOf(g.throwTick) >= asked - 2).map((g) => ({ t: elapsedOf(g.throwTick), player: g.player })));
        const SETUP_LEAD = 4;
        const windowFrom = asked ?? (execute ? Math.max(0, execute.start - SETUP_LEAD) : 0);
        const windowTo = clockArg(args.to, 115 + 40);
        const callAt = execute ? execute.start : windowFrom;
        const grenades = sideGrenades.filter((g) => elapsedOf(g.throwTick) >= windowFrom - 0.5 && elapsedOf(g.throwTick) <= windowTo);
        const before = sideGrenades.length - grenades.length;
        const nameOf = new Map((meta.players || []).map((p) => [p.id, p.name]));
        const slotOf = new Map((meta.players || []).map((p) => [p.id, p.slot]));
        const scratch = {};
        const namer = createNamer(network, mapCode);
        /** A player's spot at a moment: the painted position he stands on, or '' when dead or unknown. */
        const spotAt = (id, elapsed) => {
          const slot = slotOf.get(id);
          if (slot == null || slot < 0) return '';
          const s = track.sample(slot, timing.freezeEndTick + elapsed * timing.tickRate, scratch);
          if (!s || !Number.isFinite(s.x) || s.alive === false) return '';
          return namer.positionName(s.x, s.y, s.z) || '';
        };
        const originOf = (g) => {
          const slot = slotOf.get(g.player);
          if (slot == null || slot < 0) return null;
          const s = track.sample(slot, Number(g.throwTick), scratch);
          return s && Number.isFinite(s.x) ? { x: s.x, y: s.y, z: s.z, yaw: s.yaw, pitch: s.pitch } : null;
        };
        const viewTickOf = (g) => Math.max(timing.startTick, Number(g.throwTick) - 0.5 * timing.tickRate);
        const coach = await loadCoachSmokes(mapCode).catch(() => ({ utilities: [] }));
        // A dry run of the archive fold, on an empty archive, only to name each grenade's landing.
        const named = foldRoundUtility({ archive: { map: mapCode, updatedAt: 0, grenades: [] }, grenades, originOf, namer: createNamer(network, mapCode), coachUtilities: coach?.utilities || [], side, roundFile: file, viewTickOf });
        const linkOf = new Map(named.links.map((l) => [l.grenade, l]));
        const clockOfTick = (t) => clockText(115 - (Number(t) - timing.freezeEndTick) / timing.tickRate);
        const throws = grenades.map((g, i) => {
          const l = linkOf.get(g);
          const from = spotAt(g.player, elapsedOf(g.throwTick));
          return { tag: `t${i + 1}`, clock: clockOfTick(g.throwTick), player: nameOf.get(g.player) || g.player, what: [l?.spot, l?.word || g.type].filter(Boolean).join(' '), ...(from ? { thrown_from: from } : {}), linkable: Boolean(l) };
        });
        // Where each column's player waits when the execute is called (a second before the first grenade).
        const setup = columns.map((c, i) => ({ column: c, player: nameOf.get(seats[i]) || '', at: seats[i] ? spotAt(seats[i], Math.max(0, callAt - 1)) || 'dead or unknown' : '' }));
        const dest = await myTeam();
        const ownTeam = side === (meta.team1Side === 'CT' ? 'CT' : 'T') ? 1 : 2;
        const own = buyBucket(ownTeam === 1 ? meta.econ1 : meta.econ2);
        const opp = buyBucket(ownTeam === 1 ? meta.econ2 : meta.econ1);
        const awp = Number(ownTeam === 1 ? meta.econ1 : meta.econ2) === 5;
        const suggested = own === 0 ? 'Pistol' : own === 1 ? 'Eco' : own <= 3 ? 'Force' : opp <= 3 && opp >= 1 ? 'Antiforce' : awp ? 'Full buy + AWP' : 'Full buy';
        const id = `s${(++draftSeq).toString(36)}${Date.now().toString(36).slice(-4)}`;
        drafts.set(id, { file, meta, side, mapCode, network, columns, seats, grenades, throws, originOf, viewTickOf, coach, team: dest });
        while (drafts.size > 6) drafts.delete(drafts.keys().next().value);
        const label = await roundLabelOf(file);
        return {
          content: fit({
            draft: id,
            round: label,
            map: mapName(mapCode),
            side,
            execute: execute
              ? {
                  call_at: clockText(115 - callAt),
                  utility: `${execute.count} grenades from ${execute.throwers} players, ${clockText(115 - execute.start)} to ${clockText(115 - execute.end)}`,
                  window: `${clockText(115 - windowFrom)} to the end`,
                  before_the_call: `${before} grenade${before === 1 ? '' : 's'} thrown earlier, on the way to the setup: not part of this strategy`
                }
              : { call_at: clockText(115 - callAt), note: asked != null ? 'From the clock you gave.' : 'No burst of utility found: the whole round is the window. Ask the user from what clock the strategy starts if it is not clear.' },
            saving_to: `your team's stratbook (${dest.name})`,
            setup_at_call: setup,
            grenades: throws,
            how_to_write:
              'The strategy is the execute, from call_at. Each note: first where the player waits at the call (setup_at_call), then what he does from the call in order, each step with its clock time: every grenade he throws (its time, where he throws it from, linked as <label><!tag>), when he moves and to where, his entry or the angle he holds. Nothing from before call_at (how he got to the setup), no deaths or kills, no "die at".',
            link_format: 'Link every grenade you mention as <label><!tag>, for example <Long smoke><!t2>. Only grenades with linkable true can be linked.',
            call_types: side === 'CT' ? STRAT_CATEGORY_CT : STRAT_CATEGORY_T,
            economy_types: STRAT_ECONOMY,
            suggested_economy: suggested,
            next: `Read the round with round_timeline (same match and number, from ${clockText(115 - windowFrom)}) to see the movement and entry, write one note per column, then call save_strategy.`
          }),
          display: `Drafting a ${side} strategy from ${label || 'the round'}`
        };
      }
      case 'save_strategy': {
        const d = drafts.get(String(args.draft || ''));
        if (!d) throw new ToolError('No such draft. Call strategy_draft first (drafts are kept for this session).');
        const name = String(args.name || '').trim().slice(0, 80);
        if (!name) throw new ToolError('Give the strategy a name.');
        const pick = (list, v, what) => {
          const hit = list.find((x) => x.toLowerCase() === String(v || '').trim().toLowerCase());
          if (!hit) throw new ToolError(`"${v}" is not a ${what}. Use one of: ${list.join(', ')}.`);
          return hit;
        };
        const category = pick(d.side === 'CT' ? STRAT_CATEGORY_CT : STRAT_CATEGORY_T, args.category, 'call type');
        const economy = pick(STRAT_ECONOMY, args.economy, 'economy type');
        const notes = Array.isArray(args.notes) ? args.notes : [];
        const byColumn = new Map();
        for (const n of notes) {
          const col = d.columns.find((c) => c.toLowerCase() === String(n?.column || '').trim().toLowerCase());
          if (!col) throw new ToolError(`"${n?.column}" is not a column. The columns are: ${d.columns.join(', ')}.`);
          byColumn.set(col, String(n.text || '').trim());
        }
        if (![...byColumn.values()].some(Boolean)) throw new ToolError('Write at least one note.');
        const ok = (await ctx.confirm?.(`Save the ${d.side} strategy "${name}" (${category}, ${economy}) to ${d.team.name}'s stratbook?`)) ?? true;
        if (!ok) return { content: 'The user declined. Nothing was saved.', display: 'Strategy not saved (declined)' };
        // The order addStrategy.js keeps: the archive first (it mints the ids the notes link), then the notes.
        ctx.onProgress?.('Saving utility…');
        const stored = await fetchUtilityArchive(d.team.id, d.mapCode).catch(() => null);
        const folded = foldRoundUtility({
          archive: stored || { map: d.mapCode, updatedAt: 0, grenades: [] },
          grenades: d.grenades,
          originOf: d.originOf,
          namer: createNamer(d.network, d.mapCode),
          coachUtilities: d.coach?.utilities || [],
          strategyName: name,
          side: d.side,
          roundFile: d.file,
          viewTickOf: d.viewTickOf
        });
        let links = folded.links;
        if (folded.changed) {
          const saved = await saveUtilityArchive(d.team.id, d.mapCode, folded.archive);
          if (saved?.grenades) links = relinkAgainst(saved, folded, links);
        }
        const idOfTag = new Map();
        d.grenades.forEach((g, i) => {
          const l = links.find((x) => x.grenade === g);
          if (l?.throwId) idOfTag.set(`t${i + 1}`, l.throwId);
        });
        let linked = 0;
        const roleNotes = d.columns.map((c, i) => {
          // A grenade of this column's player named in plain words ("Long smoke") is linked too.
          const own = (d.throws || []).filter((t) => t.linkable && t.player === (d.meta.players || []).find((p) => p.id === d.seats[i])?.name);
          const out = linkStrategyTags(autoLinkGrenades(byColumn.get(c) || '', own), idOfTag);
          linked += out.linked;
          return out.text;
        });
        ctx.onProgress?.('Saving strategy…');
        // The stratbook is shared: its 2D link opens on aim4.io, not the desktop app's localhost.
        const origin = typeof location !== 'undefined' ? publicOrigin() : '';
        await saveTeamStrategy(d.team.id, {
          map: d.mapCode,
          side: d.side,
          name,
          category,
          economy,
          description: String(args.description || '').trim().slice(0, 600),
          link2d: origin ? viewerHref({ file: d.file }, origin) : '',
          roleNotes,
          visibleAll: true
        });
        drafts.delete(String(args.draft));
        const empty = d.columns.filter((c) => !byColumn.get(c));
        return {
          content: `Saved the ${d.side} strategy "${name}" (${category}, ${economy}) to your team's stratbook (${d.team.name}), ${mapName(d.mapCode)}. ${linked} grenade link${linked === 1 ? '' : 's'} in the notes${folded.dropped ? `; ${folded.dropped} grenade${folded.dropped === 1 ? '' : 's'} left out because the utility archive for this map is full` : ''}.${empty.length ? ` Empty columns: ${empty.join(', ')}.` : ''}`,
          display: `Saved strategy "${name}"`,
          link: '/team/stratbook'
        };
      }
      case 'refresh_library': {
        ctx.onProgress?.('Reading the library again…');
        forgetLibrary();
        scans.clear();
        const { payload, teams } = await library();
        const newest = [...payload.demos].sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0)).slice(0, 8).map((d) => ({ match: d.id, label: matchLabel(d) }));
        let team;
        if (args.team) {
          try {
            const t = await teamOf(args.team);
            const counts = new Map();
            for (const d of payload.demos) if (teamNameKey(d.name1, d.t1) === t.key || teamNameKey(d.name2, d.t2) === t.key) counts.set(d.map, (counts.get(d.map) || 0) + 1);
            team = { team: t.name, maps: [...counts].sort((a, b) => b[1] - a[1]).map(([m, n]) => ({ map: mapName(m), demos: n })) };
          } catch (err) {
            team = { error: err.message };
          }
        }
        return {
          content: fit({ matches: payload.demos.length, teams: teams.length, newest, ...(team ? { team } : {}), note: 'Read just now. A demo still being processed after upload is not in the library until it finishes.' }),
          display: `Library read again: ${payload.demos.length} matches`
        };
      }
      case 'list_playlists': {
        const list = await fetchPlaylists();
        const one = args.id || args.name ? playlistIn(list, args) : null;
        if (args.name && !one) throw new ToolError(`No playlist called "${args.name}". Call list_playlists to see them.`);
        // Which rounds have notes costs one request, and answers "some of the rounds have no notes" before anything is read.
        const noted = await notedFiles().catch(() => null);
        if (!one) {
          return {
            content: fit({ total: list.length, playlists: list.slice(0, 40).map((p) => playlistRow(p, noted)), ...(list.length > 40 ? { note: `Newest 40 of ${list.length}.` } : {}) }),
            display: `${list.length} playlist${list.length === 1 ? '' : 's'}`,
            link: '/demos'
          };
        }
        const files = one.rounds || [];
        const rounds = [];
        for (const f of files.slice(0, 40)) rounds.push({ ...(await roundRefOf(f)), ...(noted?.has(f) ? { has_note: true } : {}) });
        return {
          content: fit({ ...playlistRow(one, noted), shown: rounds.length, rounds, ...(files.length > 40 ? { note: `First 40 of ${files.length} rounds.` } : {}) }),
          display: `Read playlist "${one.name}"`,
          link: roundsLink(files)
        };
      }
      case 'save_playlist': {
        const list = await fetchPlaylists();
        // An id edits; a name that is already a playlist edits it too; anything else creates.
        let target = args.id ? playlistIn(list, { id: args.id }) : null;
        if (!target && args.name) target = list.find((p) => String(p.name || '').toLowerCase() === String(args.name).trim().toLowerCase()) || null;
        if (target && target.mine === false) throw new ToolError(`"${target.name}" belongs to ${target.ownerName || 'a teammate'}; only they can change it. Create a new playlist instead.`);
        const add = await roundFilesOf(args.add);
        if (args.add_from === 'last_result') {
          if (!lastMatched?.files?.length) throw new ToolError('No earlier tool answer this turn matched any rounds. Run the query first, or give the rounds in add.');
          add.push(...lastMatched.files);
        }
        const drop = new Set(await roundFilesOf(args.remove));
        const before = target?.rounds || [];
        const rounds = [...new Set([...(args.replace ? [] : before), ...add])].filter((f) => !drop.has(f));
        const newName = String(args.name || '').trim();
        if (!target && !newName) throw new ToolError('Give the new playlist a name.');
        if (!target && !rounds.length) throw new ToolError('A new playlist needs rounds: give them in add, or add_from "last_result" after a query.');
        const scope = args.scope === 'team' || args.scope === 'private' ? args.scope : undefined;
        const added = rounds.filter((f) => !before.includes(f)).length;
        const removed = before.filter((f) => !rounds.includes(f)).length;
        const what = target
          ? `Change the playlist "${target.name}"${newName && newName !== target.name ? ` (rename to "${newName}")` : ''}: ${added} round${added === 1 ? '' : 's'} added, ${removed} removed${scope ? `, ${scope}` : ''}?`
          : `Create the playlist "${newName}" with ${rounds.length} round${rounds.length === 1 ? '' : 's'}${scope === 'team' ? ', shared with your team' : ''}?`;
        const ok = (await ctx.confirm?.(what)) ?? true;
        if (!ok) return { content: 'The user declined. Nothing was saved.', display: 'Playlist not saved (declined)' };
        const saved = await savePlaylist({ ...(target ? { id: target.id } : {}), ...(newName ? { name: newName } : {}), rounds, ...(scope ? { scope } : {}) });
        // The server answers with the whole list; a new playlist is the one that was not there before.
        const now = target ? saved.find((p) => p.id === target.id) : saved.find((p) => !list.some((o) => o.id === p.id));
        const kept = now?.rounds?.length ?? rounds.length;
        const label = now?.name || newName || target?.name;
        // Rounds typed out by hand can fall short of the search they came from: said here, not found later by the user.
        const typedFromSearch = args.add_from !== 'last_result' && lastMatched?.tool === 'scout_rounds' && lastMatched.files.some((f) => add.includes(f));
        const leftOut = typedFromSearch ? lastMatched.files.filter((f) => !rounds.includes(f)).length : 0;
        return {
          content: `${target ? 'Updated' : 'Created'} the playlist "${label}"${now?.id ? ` (id ${now.id})` : ''}: ${kept} round${kept === 1 ? '' : 's'}${target ? ` (${added} added, ${removed} removed)` : ''}, ${now?.scope === 'team' ? 'shared with the team' : 'private'}.${kept < rounds.length ? ` ${rounds.length - kept} rounds were not kept (a playlist holds at most 400).` : ''}${leftOut ? ` ${leftOut} rounds of the search are not in it: save again with add_from "last_result" to add them.` : ''}`,
          display: `${target ? 'Updated' : 'Created'} playlist "${label}"`,
          link: roundsLink(now?.rounds || rounds)
        };
      }
      case 'delete_playlist': {
        if (!args.id && !args.name) throw new ToolError('Name the playlist to delete (id or name).');
        const list = await fetchPlaylists();
        const target = playlistIn(list, args);
        if (!target) throw new ToolError(`No playlist called "${args.name}". Call list_playlists to see them.`);
        if (target.mine === false) throw new ToolError(`"${target.name}" belongs to ${target.ownerName || 'a teammate'}; only they can delete it.`);
        const ok = (await ctx.confirm?.(`Delete the playlist "${target.name}" (${(target.rounds || []).length} rounds)? The rounds stay in the library.`)) ?? true;
        if (!ok) return { content: 'The user declined. Nothing was deleted.', display: 'Playlist not deleted (declined)' };
        await deletePlaylist(target.id);
        return { content: `Deleted the playlist "${target.name}". Its rounds are still in the library.`, display: `Deleted playlist "${target.name}"`, link: '/demos' };
      }
      case 'scout_rounds':
        return await scoutRounds(args, ctx);
      case 'round_briefs': {
        const side = String(args.side || 'T').toUpperCase() === 'CT' ? 'CT' : 'T';
        let files;
        let from = '';
        if (args.playlist) {
          const list = await fetchPlaylists();
          const pl = list.find((p) => String(p.id) === String(args.playlist).trim()) || playlistIn(list, { name: args.playlist });
          if (!pl) throw new ToolError(`No playlist "${args.playlist}". Call list_playlists to see them.`);
          files = pl.rounds || [];
          from = `playlist "${pl.name}"`;
        } else files = await roundFilesOf(args.rounds);
        if (!files.length) throw new ToolError('Give a playlist or rounds by match and number.');
        const all = files.length;
        // "Add notes to the rounds that have none": the model could not tell which those were, and wrote over all of them.
        if (args.missing_only) {
          const noted = await notedFiles();
          files = files.filter((f) => !noted.has(f));
          if (!files.length) return { content: fit({ side, ...(from ? { from } : {}), rounds_total: all, without_a_note: 0, note: 'Every one of these rounds already has a note.' }), display: `All ${all} rounds already have notes` };
        }
        const parts = Math.ceil(files.length / BRIEFS_PER_PART);
        const part = Math.max(1, Math.min(parts, Math.round(Number(args.part)) || 1));
        const slice = files.slice((part - 1) * BRIEFS_PER_PART, part * BRIEFS_PER_PART);
        noteJob.total = { files, from: from || 'those rounds' };
        const out = new Array(slice.length);
        await eachFew(slice.map((file, i) => ({ file, i })), 4, async ({ file, i }) => {
          const ref = await roundRefOf(file);
          ctx.onProgress?.(`Round ${(part - 1) * BRIEFS_PER_PART + i + 1} of ${files.length}: ${ref.label}`);
          try {
            // Read fresh: note_now says what the round has now, and the user may have just written one.
            roundReads.delete(file);
            const { meta, r, network, mapCode, nameOf, names, ours, theirs } = await sideReadOf(file, side);
            const said = describeRound(r, network, { mapCode, nameOf });
            const story = roundStory(r, { names, network, ours, theirs });
            // Only this side's shape, half a minute apart, without the names a note leaves out: "1:45 T Mid 3, B Main 2".
            const shape = story.formations.filter((_, k) => k % 3 === 1).slice(0, 3).map((l) => l.split(' | ')[0].replace(` ${ours}:`, '').replace(/ \([^)]*\)/g, ''));
            noteJob.read.set(file, side);
            out[i] = {
              ...ref,
              team: ours,
              buys: `${buyWord(r.ownEcon)} vs ${buyWord(r.oppEcon)}`,
              draft: said.note,
              ...(said.on_site ? { on_site: said.on_site } : {}),
              ...(said.plant ? { plant: said.plant } : {}),
              ...(said.utility_before_the_hit ? { utility_before_the_hit: said.utility_before_the_hit } : {}),
              ...noteNow(meta),
              shape,
              utility: r.nades.slice(0, 16).map((n) => `${clockText(n.clock)} ${NADE_SHORT[n.type] || n.type}${n.label || n.zone ? ` ${n.label || n.zone}` : ''}`).join(', ')
            };
          } catch (err) {
            out[i] = { ...ref, error: err.message };
          }
        });
        const nextPart = part < parts ? part + 1 : 0;
        return {
          content: fit({
            side,
            ...(from ? { from } : {}),
            rounds_total: all,
            ...(args.missing_only ? { without_a_note: files.length } : {}),
            ...(parts > 1 ? { part: `${part} of ${parts}` } : {}),
            rounds: out,
            next: `Write this part's notes now (write_round_notes), one line each${nextPart ? `, then call again with part ${nextPart}. Older parts fold away, so do not read ahead` : ''}.`
          }),
          display: `Read ${out.length} round${out.length === 1 ? '' : 's'}${from ? ` of ${from}` : ''}${parts > 1 ? ` (part ${part} of ${parts})` : ''}`,
          link: roundsLink(files)
        };
      }
      case 'write_round_notes': {
        const items = (Array.isArray(args.notes) ? args.notes : []).slice(0, 40);
        if (!items.length) throw new ToolError('Give at least one note: a round (match and number) and its text.');
        const jobs = [];
        for (const n of items) {
          const remove = n?.delete === true;
          const text = String(n?.text || '').trim().slice(0, NOTE_MAX);
          if (!text && !remove) throw new ToolError('Every note needs its text (or delete: true to remove one).');
          const [file] = await roundFilesOf([n]);
          jobs.push({ file, text, at: n.at, remove });
        }
        // Sent back before the user is asked anything: a note that says kills or results, runs long or is the same as another.
        const refused = [];
        const sameText = new Map();
        for (const j of jobs) {
          if (j.remove) continue;
          const meta = await fetchRoundMeta(j.file).catch(() => null);
          const side = noteJob.read.get(j.file);
          let otherNames = [];
          if (meta && side) {
            const otherTeam = sideOfTeam(meta, 1) === side ? 2 : 1;
            otherNames = [meta[`team${otherTeam}`]?.name, ...(meta.players || []).filter((p) => p.team === otherTeam).map((p) => p.name)];
          }
          const key = j.text.toLowerCase();
          const problem = noteProblem(j.text, { otherNames }) || (sameText.has(key) ? 'it is word for word the note of another round in this call: say what this round did' : '');
          sameText.set(key, true);
          if (problem) refused.push({ job: j, problem });
        }
        const refusedJobs = new Set(refused.map((x) => x.job));
        const accepted = jobs.filter((j) => !refusedJobs.has(j));
        const refusedLines = await Promise.all(refused.map(async ({ job, problem }) => `${(await roundRefOf(job.file)).label}: ${problem}`));
        const backText = refused.length ? `Not written, ${refused.length} to rewrite and send again: ${refusedLines.join('; ')}.` : '';
        if (!accepted.length) return { content: backText, display: `${refused.length} round note${refused.length === 1 ? '' : 's'} sent back to rewrite` };
        const writes = accepted.filter((j) => !j.remove).length;
        const removes = accepted.length - writes;
        const asked = [writes ? `write ${writes} round note${writes === 1 ? '' : 's'}` : '', removes ? `remove ${removes} of the eye's round note${removes === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ');
        const ok = (await ctx.confirm?.(`${asked[0].toUpperCase()}${asked.slice(1)} (shown in the round viewer)?\n${accepted.map((j) => `- ${j.remove ? '(remove)' : j.text.slice(0, 90)}`).join('\n')}`)) ?? true;
        if (!ok) return { content: 'The user declined. No notes were changed.', display: 'Round notes not changed (declined)' };
        const done = [];
        const removed = [];
        const absent = [];
        const failed = [];
        for (const [i, j] of accepted.entries()) {
          ctx.onProgress?.(`${j.remove ? 'Removing' : 'Writing'} note ${i + 1} of ${accepted.length}…`);
          try {
            const meta = await fetchRoundMeta(j.file);
            if (!meta) throw new ToolError('round not found');
            const timing = timingFor(meta);
            const existing = Array.isArray(meta.notes) ? meta.notes : meta.note ? [{ id: 'legacy', tick: timing.freezeEndTick, text: String(meta.note), kind: 'user' }] : [];
            // The eye's own earlier note on this round is replaced (or removed); the user's notes stay.
            const keep = existing.filter((x) => x.rule !== EYE_NOTE_RULE);
            if (j.remove) {
              if (keep.length === existing.length) {
                absent.push(j.file);
                continue;
              }
              await saveRoundNotes(j.file, keep);
              removed.push(j.file);
              continue;
            }
            const tick = Math.round(timing.freezeEndTick + clockArg(j.at, 0) * timing.tickRate);
            await saveRoundNotes(j.file, [...keep, { id: `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`, tick, text: j.text, kind: 'user', rule: EYE_NOTE_RULE, updatedAt: Date.now() }]);
            done.push(j.file);
            noteJob.written.add(j.file);
          } catch (err) {
            failed.push(`${(await roundRefOf(j.file)).label}: ${err.message}`);
          }
        }
        const absentLabels = await Promise.all(absent.map(async (f) => (await roundRefOf(f)).label));
        const said = [
          writes ? `Wrote ${done.length} of ${writes} round note${writes === 1 ? '' : 's'}` : '',
          removes ? `removed ${removed.length} of ${removes}` : '',
          absent.length ? `no eye note to remove on ${absentLabels.join(', ')} (the user's own notes are never removed)` : '',
          failed.length ? `failed: ${failed.join('; ')}` : ''
        ].filter(Boolean).join('; ');
        // Where the job stands, so "done" is not a guess.
        const job = notesLeft();
        const stands = job ? ` ${job.left ? `${job.left} of the rounds read still have no note. ` : ''}${job.unread ? `${job.unread} of ${job.from} are not read yet: call round_briefs for the next part.` : ''}`.trimEnd() : '';
        return {
          content: `${said[0].toUpperCase()}${said.slice(1)}.${done.length ? ' They show in the round viewer at their clock time.' : ''}${stands}${backText ? ` ${backText}` : ''}`,
          display: [done.length ? `Wrote ${done.length} round note${done.length === 1 ? '' : 's'}` : '', removed.length ? `Removed ${removed.length}` : '', refused.length ? `${refused.length} sent back` : ''].filter(Boolean).join(', ') || 'No round notes changed',
          link: roundsLink([...done, ...removed])
        };
      }
      default:
        throw new ToolError(`There is no tool called "${name}".`);
    }
  } catch (err) {
    const known = err instanceof ToolError || err instanceof QueryError || err instanceof ScoutError;
    return { content: `Error: ${err.message}`, display: `${name} failed: ${err.message}`, error: !known };
  }
}
