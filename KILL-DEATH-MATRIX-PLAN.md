# Kill and death matrix

Plan, 2026-12-07. Nothing built yet.

Every kill in the library gets one classification, read from the victim's side:
why did this player die. The killer's kill reason is the mirror of the same
event, plus overlays that only exist on the kill side (Traded). Per player (and
per team) that gives two tables:

- **Death matrix**: rows are death reasons. Columns: deaths, share of deaths,
  per 100 rounds, traded share, round won share, peer share, delta to peers.
- **Kill matrix**: the same for kill reasons.
- **Second axis** (optional): any row can be split by killer gun class, range
  band, round phase, side, man advantage or buy, which is what makes it a matrix
  rather than a list.

Every cell is clickable and plays exactly those kills in the viewer.

---

## 1. Principles

1. **Measure once, judge cheaply.** A tick walk produces raw *facts* per kill
   (milliseconds, degrees, win chances, damage), with no thresholds in it. The
   reasons are a pure function `classify(facts, RULES)`. Changing a threshold
   re-derives every reason in the library without touching a tick buffer. This
   is the same split the repo already uses: `duelFeatures.js` measures,
   `duelModel.js` judges; `row.a2` stores packed measurements, the rating is
   computed at query time.
2. **Multi-label plus one primary.** Each kill stores a bitmask of every reason
   that fired and one primary reason picked by a fixed priority order (section
   3). The matrix shows primaries by default, so the rows add up to 100% of
   deaths. An "Any" toggle shows how often each reason was present at all (Gun
   and Range disadvantage overlap a lot, which only the Any view shows).
3. **Unknown is not false.** Reasons that need line of sight need the map's zone
   network. Without one, those bits are stored as *unknown*. The residual
   bucket "Unclear" is kept on purpose and its share is the classifier's
   coverage number.
4. **One duel engine.** Vision, crosshair offsets, the duel win chance and the
   reload estimate already run server-side for the Duels columns
   (`statsIndex.applyDuelFields` -> `roundDuelBag` -> `extractEpisodes`). The
   classifier reuses `computeDuelSnapshot`, `pairFeatures`, `predictDuel` and
   `createReloadTracker`. No second vision path, so a reason and the Duels
   overlay can never disagree about who could see whom.

---

## 2. What a fight looks like in the data

For a kill with killer **K**, victim **V**, at tick **t_d**:

| Moment | Definition | Source |
|---|---|---|
| Window W | From the start of the K/V episode (first clear line, 3 s grace, as `episodes.js` defines it) to t_d, clamped to at most 5 s. No episode: the 2 s fine rescan window `episodes.js` already uses for orphan kills. | episodes / visionState |
| t_see | First tick in W with K on V's screen: clear line and inside V's 53 degree half FOV. | `pairVision` |
| t_seen | First tick in W with V on K's screen. | `pairVision` |
| t_k1 | K's first shot at V in W: first shot whose yaw is within 25 degrees of V, or the first shot of the burst that produced K's first damage on V. | `events.shots`, `events.damage` |
| t_v1 | V's first shot in W aimed within 45 degrees of K. Null if V never fired. | `events.shots` |
| P(win) | V's duel win chance from `predictDuel` at t_see, at t_v1, and min/max over W. This is the "xK / chance to win" the rules below refer to. | duelModel |

**Sampling.** W is walked at 2-tick stride for the K/V pair only (two sight
rays plus both players' features, no other pairs). Full snapshots, with the
other enemies watching V, are taken only at t_see, t_v1 and t_k1. Per round
that is roughly 8 kills x 160 pair evaluations plus 24 snapshots, which is well
under the ~440 all-pairs snapshots the Duels pass already pays for, and it runs
in the same pass on the same loaded TickTrack.

**Debuffs**, used by Clean duel, Choke, Gun and Damaged. Counted for both V and
K at t_see / t_k1:

- flashed: blind at any tick in the last 1 s
- utility hurt: any burn tick, or HE damage of 20+, in the last 2 s
- reloading (estimate, see section 8)
- shooting inaccurately at the first shot (section 3, Inaccurate)
- low health: HP under 70 at fight start
- outnumbered: another enemy has the player on screen (`threatsOn*` in `duelContext`)
- unaware: crosshair more than 45 degrees off the opponent at the opponent's first shot

Buffs for K: scoped AWP hold, saw V first by 300 ms or more.

---

## 3. Death reasons

Priority order. The first rule that matches is the primary; every rule that
matches sets its bit. Three rows marked *new* are not in the original list and
are recommended (reasoning under the table). Thresholds are the defaults in
section 5.

| # | id | Label | Rule (victim V, killer K) |
|---|---|---|---|
| 1 | `teamkill` | Teamkill | K is on V's team. Any weapon, fire and HE included. No further analysis. |
| 2 | `bomb` | Bomb or bad save | Killed by the bomb (no attacker, at the explosion tick), or killed by an enemy after the bomb exploded (more generally: after the round was decided, `meta.endTick`) while carrying a primary gun or armor. |
| 3 | `spam` | Random spam | Kill flags `throughSmoke` or `penetrated`. |
| 4 | `blind` | Blinded | V blind at any tick in the last 1 s before death. Flashes whose peak was under 0.5 s (edge of screen) are ignored. |
| 5 | `noweapon` | Caught without weapon | V's active weapon at t_see or t_k1 is a knife, a grenade or the bomb (a mid-switch to a gun still counts). |
| 6 | `reload` | Caught while reloading | V reloading at t_k1 or at death. Estimate today, exact after a parser revision (section 8). |
| 7 | `awphold` | AWP holding the angle | K holds the AWP, is scoped before V appears on K's screen (t_seen), stays scoped every tick to the kill, and the kill shot is K's first shot in W. K stationary at the shot. |
| 8 | `crossfire` | Crossfire *(new)* | At t_k1 another enemy also had V on screen and V's crosshair was closer to that enemy than to K: V was committed to the other fight. |
| 9 | `surprise` | Caught by surprise | K never came within 45 degrees of V's crosshair between t_seen and death. |
| 10 | `utility` | Out of position | V burned at least once or took 20+ HE damage in the last 2 s; or K entered and left V's line of sight 3+ times in the last 8 s while V stayed within 96 units of one spot (V was holding a known spot and got jiggled). |
| 11 | `choke` | Choke | V shot first (t_v1 before t_k1), and either V's P(win) at t_v1 was 0.6+ with K debuffed, or K had more debuffs than V. V still died. |
| 12 | `inaccurate` | Inaccurate | V holds a rifle, AWP or pistol (Tec-9 excluded) and the first bullet was fired over the weapon's accurate speed or airborne, or 3 of the first 4 were. |
| 13 | `focus` | Lack of focus | Not Surprise, and either V had K on screen 500 ms+ without firing (t_v1, or death, minus t_see), or V's crosshair was more than 25 degrees off K at K's first shot. |
| 14 | `mechanical` | Mechanical error | V's P(win) at t_see was 0.5+ and one of: first bullet overflick or underflick (`classifyFlickMiss`), no flick (crosshair did not move toward K in the 200 ms before V's first shot), whiff (3+ shots, no hits; or 4+ shots, 66%+ missed), slow reaction (250 to 500 ms and slower than K's). Which one is stored as a sub-reason. |
| 15 | `damaged` | Damaged going in *(new)* | V started the fight under 70 HP from earlier damage, the fight was otherwise clean. |
| 16 | `gun` | Gun disadvantage | Clean fight (no debuffs on either side, both crosshairs within 25 degrees), but V's gun is worse: lower `weaponTier`, or the duel model's weapon terms (class, value, one-tap) favour K by 0.4 log-odds or more. |
| 17 | `range` | Range disadvantage | Clean fight, and the model's range curve for V's gun class at this distance is 0.3 log-odds or more below K's. Often set together with `gun`. |
| 18 | `clean` | Clean duel, lost | Both ready, no debuffs, same weapon class (rifle vs rifle, SMG vs SMG, pistol vs pistol), no AWP on either side. |
| 19 | `unclear` | Unclear | A gunfight death where nothing above fired, plus world and fall deaths. |

Overlays on deaths (bits, never primary):

- `refragged` *(new)*: V got a kill in the 5 s before dying, and K is a
  teammate of that kill's victim. The death-side mirror of Traded.
- `traded`: V's death was traded by a teammate. Already computed for Rating 3.0
  (`rating3.js` `tradedDeath`); shown as the "Traded" column.

**Why the order is what it is.** It runs from "this was not a fair duel at all"
(teamkill, bomb, spam, blind, no gun, reloading, AWP hold, crossfire,
surprise, utility) to "the victim's own execution" (choke, inaccurate, focus,
mechanical) to "the matchup" (damaged, gun, range) to "nothing to explain"
(clean). Inside the execution group the root cause wins: someone who was 30
degrees off and then overflicked is a Focus death, not a Mechanical one.
Running and missing is Inaccurate, not Mechanical.

**Why the three new rows.** Without Crossfire, dying to the second enemy while
aiming at the first lands in Surprise, which makes Surprise read as "unaware"
when the player was busy. Without Damaged, an even duel lost at 40 HP matches
nothing and lands in Unclear. Refragged is the mirror of Traded, so the death
matrix can show "died right after getting a kill" the way the kill matrix shows
trades. Each is one line in the rules table to drop.

**AWP fights that are not holds.** Clean duel excludes the AWP by definition.
An AWP that swings and wins against a rifle falls into Gun disadvantage when the
model's weapon terms say so (they usually do), otherwise Unclear. If the Unclear
share shows a big AWP pile in the dry run, add an `awpduel` row after Range.

---

## 4. Kill reasons

The kill reason is the mirror of the victim's death reason on the same event,
so the library is classified once, not twice.

| Death reason | Kill reason (mirror) |
|---|---|
| Clean duel, lost | Clean duel, won |
| Lack of focus | Unfocused enemy |
| Caught by surprise | Off-angle kill |
| Crossfire | Crossfire |
| Gun disadvantage | Gun advantage |
| Range disadvantage | Range advantage |
| Out of position | Utility or jiggle punish |
| Blinded | Off a flash (sub: own flash, teammate's, enemy team flash, from grenade events) |
| Random spam | Spam or wallbang |
| AWP holding the angle | AWP hold |
| Bomb or bad save | Hunt (killed a saver after the round) |
| Choke | Outplayed from behind |
| Caught without weapon | Caught without a gun |
| Caught while reloading | Caught reloading |
| Mechanical error | Enemy whiffed |
| Inaccurate | Enemy shot inaccurate |
| Damaged going in | Finished a damaged enemy |
| Unclear | Unclear |
| Teamkill | Teamkill (a separate negative line, never part of the kill share) |

Kill-only overlay:

- **Traded**: a teammate died in the last 5 s, within 800 units of you at the
  moment they died, and your victim is the player who killed them. Overlay, not
  primary: a traded kill can also be a clean duel. Shown as its own row in the
  kill matrix (count and share of kills) and as a column on every other row.

---

## 5. Thresholds

One `RULES` object in the shared module. Every number here is a default to be
tuned against labels (section 9), not a claim.

| Name | Default | Used by | Note |
|---|---|---|---|
| `windowMax` | 5 s | all | matches `TRADE_SECONDS` |
| `surpriseDeg` | 45 | surprise, debuff "unaware" | user definition |
| `readyDeg` | 25 | focus, gun, clean | same as `FIRST_BULLET_CONE_DEG`, so the Aim rating's "unaware fight" and Focus agree |
| `focusMs` | 500 | focus | user definition |
| `slowMs` | 250 | mechanical | below focusMs |
| `decentP` | 0.5 | mechanical | P(win) at t_see |
| `chokeP` | 0.6 | choke | P(win) at t_v1 |
| `blindLookback` | 1 s | blind, debuff | user definition |
| `blindMinPeak` | 0.5 s | blind | ignores edge flashes |
| `utilLookback` | 2 s | utility, debuff | user said one or two seconds |
| `heMin` | 20 | utility, debuff | user definition |
| `jiggleAppearances` | 3 | utility | in, out, in, out, in |
| `jiggleWindow` | 8 s | utility | |
| `holdSpread` | 96 u | utility | "roughly the same position" |
| `damagedHp` | 70 | damaged, debuff | one real body hit |
| `gunEdge` | 0.4 log-odds | gun | model weapon terms |
| `rangeEdge` | 0.3 log-odds | range | model range curve |
| `inaccFirstN`, `inaccOfN` | 4, 3 | inaccurate | user definition |
| `accurateSpeed` | per weapon | inaccurate | CS2 is about a third of the weapon's max move speed; `duelMistakes.js` `ACCURATE_SPEED` has the first entries. Add `maxSpeed` to `weaponTable.js` and derive it for every gun |
| `tradeWindow` | 5 s | traded, refragged | matches rating3 |
| `tradeRadius` | 800 u | traded, refragged | "close to you" |

---

## 6. Storage

### 6.1 Facts per kill: `row.kx`

A new per-round field in the stats index, parallel to `row.kt` (same kills,
same order: sorted by tick, attacker or victim present). Each entry is a packed
array in `KILL_FACT_FIELDS` order. **Append to that list, never reorder it**,
for the same reason `AIM_MOTION_FIELDS` is append-only: named keys per kill
would cost more than the data.

Fields (first cut, about 45 numbers, quantized: ms in 10 ms units, degrees to
0.1, probabilities to 0.01):

- kind: gunfight, teamkill, world or bomb, utility kill, knife or zeus
- flags: throughSmoke, penetrated, noscope, headshot, attackerBlind, postRound, afterExplosion
- distance; V's weapon at death, at t_see; K's weapon
- t_d minus t_see, t_seen, t_k1, t_v1 (-1 when absent); K's reaction (t_k1 - t_seen)
- V's crosshair offset to K at t_see and t_k1, minimum over W
- V's shots and hits at K in W; V's first-4 inaccurate count, speed and airborne at first shot; flick kind
- P(win) at t_see, at t_v1, min and max over W
- model ledger: V-minus-K logit contribution per term group at t_see (crosshair, weapon, range, movement, health, flash, reload, outnumbered); see 9.4
- V and K: HP at fight start, flash max and flash peak in the last 1 s, burn ticks and HE damage in the last 2 s, reload estimate at t_k1
- K scoped from t_seen to the kill (bool), K's shots in W before the kill shot, K's speed at the shot
- line-of-sight appearances of K in the last 8 s, V's position spread over them
- enemies watching V at t_k1, V committed to another enemy (bool)
- V's last kill before death (ms ago, -1) and whether K is that victim's teammate
- trade (for the kill side): ms since the avenged teammate's death, distance to them
- V's equipment value, primary gun held, armor
- geometry: 0 no zone network (sight-line facts unknown), 1 walls and smoke

About 150 bytes of JSON a kill, ~1.2 KB a round: around 15% on top of the full
contract's 8.3 KB a round. It goes into its own column group (`reasons` in
`statsColumns.js` `COLUMN_GROUPS`), so Database pages that do not ask for it
never read it.

Reasons are **not** stored on disk. They are derived from `kx` with
`classify(facts, RULES)` at pack time and on the client.

### 6.2 Backfill

- `server/replays/killReasonScan.js`, modelled on `aimScan.js`: background, one
  demo at a time, pauses while `libraryJobBusy()`, player-promoted queue
  (`GET /api/replays/reasons/progress?player=<id>` reports and promotes), ledger
  `stats/reason-scan.json` as a cache.
- `kx` is deliberately **not** in `needsPhaseEnrichment`. A page view must never
  start a tick walk (the 30-minute table build lesson).
- A `reasons` entry in `STATS_FIELD_GROUPS` so the admin "Patch selected
  fields" tool can redo it.
- New parses get `kx` in `rowFromRound` directly, inside the same pass as
  `applyDuelFields`, so the TickTrack is loaded once.
- Two versions: `KILL_FACTS_VERSION` (a fact changed: rescan) and
  `KILL_RULES_VERSION` (a threshold or rule changed: rebuild the hot store from
  the columnar files, no tick walk).

### 6.3 Hot store: a kill table

Per-seat vectors (how the hot store holds everything today) cannot express
"split by killer gun" or "list the 14 kills behind this cell". So the reasons
get a **columnar kill table** in `statsHotStore.js`, one row per kill:

| Column | Type |
|---|---|
| round index | Uint32 |
| attacker seat, victim seat | Uint8, Uint8 |
| time in round (0.1 s) | Uint16 |
| death mask | Uint32 |
| death primary, kill primary, mechanical sub-reason | Uint8 x 3 |
| flags (traded, refragged, death traded, round won by attacker) | Uint8 |
| distance | Uint16 |
| attacker gun, victim gun (interned) | Uint8, Uint8 |
| V's P(win) at t_see | Uint8 |

About 22 bytes a kill: ~30 MB for 160k rounds (~1.3M kills). Built at pack
time by running `classify` on each `kx`. The rules version goes into the
snapshot key.

Queries reuse the Database's round mask (map, side, econ, opponent, round
numbers, zones, time window, everything that already exists) and then scan the
kill table once: 1.3M rows with a mask lookup is milliseconds. It also goes
through the existing table cache (`hotTables`) keyed the same way.

---

## 7. Querying it

### 7.1 Server

- `GET /api/replays/reasons/matrix`
  - `player=<id>` or `team=<id>`; `side=death|kill`; `mode=primary|any`
  - `by=none|gun|range|phase|side|adv|buy` (the second axis)
  - every Database filter (map, side, econ, vsTeam, roundMin/roundMax, zones,
    zshapes, ztime, dates)
  - answers `{rows, cols, cells: {n, share, traded, won}, peers}`; peers is the
    same table over the benchmark set (`peerAverages.js`), so every cell has a
    delta.
- `GET /api/replays/reasons/list`
  - `player`, `side`, `reason`, optional `col` (the second-axis value), filters,
    `limit`/`offset`
  - answers `[{f, tick, a, v, primary, mask, facts}]`: the round file, the kill
    tick and the facts. Feeds playlists, the eye and the review queue.
- Database aggregate: an optional `reasons` column group. Columns `D% <reason>`
  and `K% <reason>` per player, sortable like any gated field. New filters
  `diedTo=<reason,...>` and `killedBy=<reason,...>` restrict the rounds counted
  to ones where the player had such a death or kill.
- Round search (`RoundQuery`): `deathReasons`, `killReasons` with an optional
  player, answered from posting lists built off the kill table, so the Demo
  Manager and the Pattern Finder can filter "rounds where X died to a crossfire".

### 7.2 Pages

- **Performance, new chapter "Kills and deaths".** Two heat tables side by side,
  rows sorted by share, `deltaMark.js` for the peer delta. A switch for
  Primary / Any and a picker for the second axis. Clicking a cell opens the
  viewer on exactly those kills: `killCuts.js` grows an explicit list form
  (round file + tick) next to its current "all kills of a player" form, so the
  skull playlist, the 4 s before / 3 s after cut and the POV-on-player logic are
  reused as they are.
- **Database.** The `reasons` column group, plus the two filters in Advanced
  Filters.
- **Viewer.** A reason chip on each kill feed line (death reason, victim side).
  Hovering it shows the facts in plain numbers, for example: "Saw him 640 ms
  before dying, never fired. Crosshair 31 degrees off at his first shot. Win
  chance at contact 54%". The skull picker gets a reason filter ("Deaths:
  Caught by surprise").
- **Team pages and Player Scout.** The same matrix with `team=` or a scouted
  player: how an opponent dies is anti-strat material ("their AWPer dies to
  crossfires at mid").

### 7.3 The eye

- `query_rounds` / `scout_rounds` where-language: `"kill"` takes
  `"reason": "<id>"` and `"died": "<player>"`, e.g.
  `{"kill": {"by": "opponent", "reason": "awphold", "zone": "Mid"}}`.
- `group_by: "death_reason"` for round tallies.
- A `reason_matrix` tool, or the reasons columns in `database_query`, so "how
  often does our entry die blind" is one call.
- Token cost: the 19 ids plus the tool line are about 100 tokens against the
  ~14.5k of 32k the prompt and tools use now.

---

## 8. Data gaps

Everything above runs on data already stored, with two approximations:

- **Reloading.** The tick format has no reload flag and no ammo count;
  `reloadTracker.js` estimates both from the shot log. It gets an empty
  magazine and an AWP bolt right, and misses early reloads, picked-up guns and
  cancelled reloads. The exact version needs either the `weapon_reload` game
  event or the active weapon's in-reload property plus its clip count, as a new
  `events.reloads` list. That is a `PARSER_REVISION` bump to 5, and a
  library-wide reparse to backfill, so it is the user's call. Until then the
  `reload` bit is marked "estimated" in the hover text.
- **Line of sight.** Vision comes from the painted zone network (walls, vision
  blocks, ledges) plus smoke circles, not the real BSP. Maps without a network
  get the sight-line facts as unknown; Surprise, Crossfire, Focus, the jiggle
  half of Out of position, AWP hold and the duel win chance go unknown with
  them. The matrix shows that share per map.

The Blinded reason reads the victim's flash byte from the ticks, not the kill
event's `attackerBlind` flag. That flag is a constant `false` on the Awpy
fallback path for demos with no raw `player_death` rows (`awpy.js:666`), so it
is not something to build on.

---

## 9. Making sure it is right

### 9.1 Unit tests

`killReasons.test.js` with synthetic rounds, one per rule and one per priority
conflict (blind plus surprise must be Blind; 30 degrees off plus overflick must
be Focus). Same style as `aimMetrics.test.js`.

### 9.2 Dry run on the sample demos

`npm run reasons:dry` walks `sampledemos/`, prints per reason: count, primary
share, Any share, unknown share, Unclear share, and five example kills each as
viewer links (`viewerHref`, `/demos?r=<demo>.<round>&t=...`). Watching five of
each is the first real check.

### 9.3 Labels and tuning

- A review mode in the viewer: plays one death from 4 s before, shows the
  classifier's answer, the user marks it right, or picks the right reason. Saved
  to `stats/kill-reason-labels.json`.
- `npm run reasons:tune` reads the labels and the stored facts, grid-searches
  the `RULES` thresholds, and prints per-reason precision and recall before and
  after, plus the confusion matrix between classifier and labels. Because facts
  are stored, a tuning run takes seconds and ships as a `KILL_RULES_VERSION`
  bump.
- Target before the Database columns go live: 200+ labelled deaths, every
  reason with 10+ labels, no reason under 80% precision.

### 9.4 Model cross-check

The duel model's logit is a sum of named terms (`threatScore` in
`duelModel.js`), so at t_see the V-minus-K contribution of each term group can
be stored (the ledger in 6.1). The most negative group should agree with the
rule-based reason most of the time: Gun with the weapon terms, Range with the
range curve, Focus with crosshair, Inaccurate with movement. Disagreements are
the best candidates for the review queue. The fitted model currently has the
information-advantage weight at 0, so "who saw first" never shows up in the
ledger; the rules measure it directly instead.

---

## 10. Build order

1. **Shared module** `src/replays/shared/killReasons.js` (DOM-free):
   `KILL_FACT_FIELDS`, `measureKillFacts({meta, track, network, mapCode})`,
   `classify(facts, RULES)`, `DEATH_REASONS` (id, bit, label, mirror, order).
   Plus `maxSpeed` in `weaponTable.js`, tests, and the dry run.
   Done when the dry run's examples look right in the viewer.
2. **Viewer chip and hover facts.** The cheapest way to see the classifier on
   real rounds before anything is stored. Then the review mode and labels.
3. **Storage.** `row.kx`, the columnar group, the background scan, the patch
   group, the hot store kill table.
4. **Pages.** Performance chapter with click-to-play, Database columns and
   filters.
5. **Queries.** Round search posting lists, Pattern Finder kill filter, eye
   where-language and tool.
6. **Exact reloads.** Only with the user's go-ahead for `PARSER_REVISION` 5.

Steps 1 and 2 need no server deploy. Step 3 onward needs a server deploy and a
restart to show on the local-data instance (3785).

---

## 11. Step 1 as built (2026-12-07)

Step 1 is in place: `src/replays/shared/killFacts.js` (the tick walk),
`src/replays/shared/killReasons.js` (rules, packing, fact lines),
`killReasons.test.js`, `threatTerms` in `duelModel.js`, `maxSpeed` /
`scopedSpeed` / `accurateSpeed` in `weaponTable.js`, and `npm run reasons:dry`.
The code is the reference where it differs from sections 3 to 5; the
differences, all from watching the dry run:

- **Order.** Inaccurate sits before Choke (the root cause first).
- **Surprise** is judged at the killer's first shot (`offK1`), not the closest
  the crosshair got over the fight. A knife kill falls back to `minOff`.
- **Random spam through smoke** is geometry: the kill line within `smokeCore`
  (110 u) of a smoke's centre on the same floor (`smokeGap`), flagged by CS2 or
  not. CS2 sets the flag on smoke edges too (11% of all kills), and leaves it
  off some kills through the middle (bullet holes in the cloud, a smoke resting
  on a box: JW on Neityu, Cache r1). The flag alone counts only when no cloud
  was found near the line.
- **Knife kills** in a smoke (`knifeSmoke`, 144 u) are Random spam; outside one
  they run the normal victim rules (Choke, Reloading, Focus, ...), with the
  knife counted as the killer's handicap. Their opening is the first stab.
- **Suicide** (new, user's call): fall damage, own molotov or HE, the world.
- **Lack of focus** times from "in sights" (clear line, killer facing the
  victim, killer within 25 degrees of the crosshair), and the victim must also
  have been slower to fire than the killer was on the same clock (`kSilentMs`).
  The killers themselves read a 516 ms median on that clock, because the radar's
  sight lines open fights early, so 500 ms alone called half the winners
  unfocused.
- **Choke** "more debuffed" also needs `pV1 >= decentP`.
- **Speed at a shot** is the move across that one tick (CS2 fires inside the
  tick). Two ticks read the counter-strafe.
- **Debuffs:** inaccurate only for the Inaccurate rule's guns (no SMGs, no
  Tec-9); `unaimed` (crosshair past `readyDeg`) replaces "unaware".
- **Clean duel, Gun and Range** are judged on the victim's side only (user's
  call: Magnojez on Twistzz, Cache r3, killer with a second enemy on him, is a
  clean duel lost). What the killer had against him matters only when the
  victim shot first, as a Choke.
- **Damaged going in** also when both were hurt but the victim was 30+ HP lower.
- **Crossfire** also when the victim had the second enemy on screen
  (`vSpotted`, user's call: it splits the crosshair and the attention), at
  Crossfire's priority. A second enemy the victim never saw counts only when
  nothing else matched and the model's crowd term cost 0.2+ log-odds.

Dry run, 10 demos, 1222 kills: Blinded 13.8%, Crossfire 13.6%, Lack of focus
11.5%, Random spam 11.2%, Inaccurate 9.0%, Surprise 8.3%, Clean 5.5%, No weapon
4.8%, Choke 4.4%, AWP hold 4.3%, Gun 3.1%, Damaged 3.1%, Out of position 2.5%,
Mechanical 2.3%, Unclear 1.3%, the rest under 1%. The 16 Unclear are mostly a
victim with the better class of gun and nothing wrong (AK against an MP9,
Tec-9 or Deagle; AWP against an AK), which Clean's same-class rule leaves out.

## 12. Two axes, two ratings, the KD Matrix page (2026-12-07)

The user's next request: put every kill and death on two axes, rate players
from them, show it in the Database and as a Performance chapter, and make
every category click through to its rounds.

### 12.1 The axes (`src/replays/shared/killMatrix.js`)

- **Value.** A death is good when it was traded (OVERLAY_DEATH_TRADED: the
  entry that got refragged), unless the victim could have won it and threw it:
  Choke and Mechanical error are never good, nor are Teamkill, Suicide and
  Bomb. A kill is the mirror: bad when the victim's death was good (the
  killer got refragged), and always bad for a teamkill. A victim who choked
  makes the kill good even when traded.
- **Cause.** `REASON_CAUSES` gives each reason a cause per side (mechanical,
  gamesense, luck; null for Unclear, and for Suicide's kill side). A death is
  the victim's bad side of it, a kill the killer's good side. The sides can
  differ: Inaccurate is a mechanical death and a lucky kill.

My calls, not the user's: the kill value as the mirror of the death value;
the cause table; Inaccurate and Lack of focus are not counted as "could have
killed him" (only Choke and Mechanical error are).

### 12.2 Ratings

`RATING_WEIGHTS`, 0 to 1 per kill or death, averaged and shown as 0 to 100:

- Kill: mechanical 1, gamesense 1, luck 0.4, unclear 0.7; a bad (refragged)
  kill scores half. Teamkills are left out.
- Death: good 1; bad by luck 0.8, by aim 0.4, by gamesense 0.1, unclear 0.5;
  suicide 0.

Weights are multiples of 0.05 and summed as whole twentieths
(`QUALITY_UNITS`), so the raw aggregate (statsMath) and the hot store agree to
the last digit (statsHotAggregate.test.js compares both).

### 12.3 Storage (replaces 6.1's `row.kx`)

- `row.kr[i]`, aligned with `row.kt[i]`: one integer per kill,
  `primary | overlays << 5 | mech << 7`. Axes and scores are read from it, so a
  weight change is a deploy.
- `stats/killfacts/<demoId>.json`: the packed facts per round, so a RULE change
  re-classifies without reading ticks (`refreshKillReasons`).
- Entry stamps `kxv` / `krv`; column group `killReasons` (in the `rating`
  preset). Hot store seat column `sKq` (Uint16 x4: kqSum, kqN, dqSum, dqN);
  the snapshot loader learned Uint16Array.
- The background scan does both aim motion and kill reasons per demo;
  `SCAN_VERSION = AIM_MOTION_VERSION + k<facts>.<rules>`, so changing either
  rescans. Opening Performance (Aim or KD Matrix) for a player scans their
  matches first, as Aim already did.

### 12.4 Pages

- **Database:** `K rtg` and `D rtg` (statsTables KD_MATRIX_COLUMNS, catalogue
  entries in group kills + killReasons). Each value links to that player's
  KD Matrix.
- **Performance > KD Matrix** (`src/replays/performance/kdMatrix.js`, player
  only, gated like the other paid chapters): both ratings, a Deaths/Kills
  switch, the value x cause grid (one hue, stronger with the count), the
  reasons as bars, all under the page's filters. Any cell, row label, column
  label, total or reason lists those kills or deaths (newest first, 150 shown),
  each with a link to its moment, and Watch plays them all.
- **Watch:** `/demos?rounds=<files>&cut=<deaths|kills>.<player>&at=<tenths>`
  (`cutsListHref` / `readCutsList` in killCuts.js). The viewer's kills/deaths
  cut mode takes `at` per round, so it plays only those moments; at most the
  60 newest rounds per link.

Checked on a copy of the local library (174 matches): ratings match between
Performance and the Database, the Watch link opened 5 rounds cut to the 5
listed deaths, and an unscanned player's chapter scanned and filled in on its
own.
