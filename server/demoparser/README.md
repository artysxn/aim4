# demoparser

Self-contained demo parsing. Everything that knows how to read a `.dem` lives
in this folder, behind one function:

```js
import { parseDemo } from './demoparser/index.js';
const demo = await parseDemo('/abs/path/match.dem', { onProgress });
```

The parser is [Awpy 3](https://github.com/pnxenopoulos/awpy), a Python package
around a Rust parser, run as a child process. [LaihoE/demoparser](https://github.com/LaihoE/demoparser)
(`@laihoe/demoparser2`), the parser until 2026-12, is still registered: it is
what a host without Python uses, and what a demo is retried with when Awpy
cannot read it.

## Why it is a folder

The rest of the backend never imports a parser package, never sees a parser
type, and never learns a parser's field names. It only sees the normalized
shape in `schema.js`. That is the whole contract, so upgrading the parser,
or replacing it outright, touches this folder and nothing else.

## Layout

| File | Role |
| --- | --- |
| `index.js` | Adapter registry, selection, fallback, validation. The public entry point. |
| `schema.js` | The normalized shape + `validateDemo()`. The contract. |
| `economy.js` | Team buy -> the economy digit in a round name. Tunable. |
| `adapters/assemble.js` | Everything that does not depend on the parser: rounds, roster, grenade flights, stats, packing ticks. |
| `adapters/awpy.js` | Awpy 3. Owns the Python process and maps Awpy's tables onto the rows `assemble.js` reads. |
| `adapters/awpy_bridge.py` | The Python half: keeps the demo open and answers requests over stdin/stdout. |
| `adapters/laihoe.js` | Everything specific to `@laihoe/demoparser2`. |
| `requirements-awpy.txt` | The pinned Python packages. |

The binary per-tick layout is **not** here: it is shared with the browser at
`src/replays/shared/tickFormat.js`, so the writer and the reader can never
drift apart.

## Installing the parser

```bash
npm run awpy:setup
```

That builds a private virtualenv at `~/.aim4/awpy` (Python 3.11 or newer) and
installs `requirements-awpy.txt` into it. Nothing system-wide is touched. The
adapter looks for an interpreter in this order:

1. `AIM4_AWPY_PYTHON`, a path to any Python that can `import awpy`
2. `~/.aim4/awpy` (or `AIM4_AWPY_VENV`)
3. `/opt/awpy`, where the container image builds it
4. `python3` / `python` on PATH

With none of them the registry falls back to `@laihoe/demoparser2`, an optional
npm dependency, so the site keeps parsing either way. `GET /api/replays/diag`
reports which parser the server will use, and every stored demo records the
one that produced it (`parser.name`, `parser.version`).

| Variable | Effect |
| --- | --- |
| `AIM4_DEMO_PARSER` | `awpy` or `laihoe`: use exactly that one, no fallback. |
| `AIM4_AWPY_PYTHON` | Interpreter to run the bridge with. |
| `AIM4_AWPY_THREADS` | Worker threads for Awpy and Polars. Default: up to 4. |
| `AIM4_PARSE_BATCH_TICKS` | Ticks read per pass. Bounds memory on both sides. |

## Speed and memory

Measured on this repo's test demos (Windows, 32 cores, four bridge threads):

| Demo | demoparser2 | Awpy 3 |
| --- | --- | --- |
| Mirage, 393 MB, 23 rounds | 17.5 s | 7.5 s |
| Anubis, 519 MB, 24 rounds | 30.6 s | 10 s |
| Ancient, 223 MB, 24 rounds | 20.7 s | 8 s |

Awpy seeks into the demo, where demoparser2 decodes from the start on every
call, so most of what is left is Awpy building its event tables (about 5 s).

Memory moves from Node to Python. The Node parse process stays near 200 MB.
The Python one peaks around 1.3 GB resident on the 519 MB demo, of which the
demo file itself (mapped from disk, not allocated) is 0.5 GB.

## Same output as before

The swap was made so that a demo parsed with Awpy stores what the same demo
stored with demoparser2. On the five demos compared, every tick buffer is
byte-identical and every event and stat is equal, with these exceptions:

- **A match's final round** keeps five seconds of aftermath. demoparser2 made
  up an "officially ended" event at the last kill on some demos, which cut the
  round there; on others it did not. Awpy never does, so it is always five
  seconds now.
- **Grenade path points** differ by 0.1 unit on roughly one point in ten (the
  two parsers decode a projectile's position to slightly different precision),
  and rarely the simplifier keeps a neighbouring sample instead.
- **A bomb pickup demoparser2 could not attribute** (no player, a position
  off the map) now names the player who picked it up.

Three things Awpy knows better were deliberately NOT taken, because they change
what a parse produces and so belong with a `PARSER_REVISION` bump (which
re-ingests the library), not inside a parser swap. Each is marked in
`adapters/awpy.js`:

- the real bomb site (every stored round says site A),
- the hitgroup of arm and leg hits (stored empty today),
- item drops (`item_events` has them; only pickups are stored today).

Two places where Awpy's own answer is corrected, both in `adapters/awpy.js`:

- **Weapon twins.** On a FACEIT demo Awpy called most M4A1-S an M4A4 (the kill
  feed and demoparser2 both said M4A1-S). For the five pairs that share an
  entity class, the held weapon and the loadout follow the definition index of
  the player's latest `item_pickup` (`variantResolver`).
- **Rounds with no start.** See the next section.

## A recording that begins inside round 1

Tournament GOTV demos often start at the instant round 1 goes live, so its
freeze end is not in the file. The assembler used to require a freeze end for
every round and dropped that one: the match opened on round 2 (numbered 1,
tagged as the pistol), and the second-half pistol tag landed one round late.
19 of 173 demos in one library had it. `buildRoundSpans` now keeps such a
round, starting live from the first tick, when it is the first round, a side
won it, and no freeze end exists anywhere before its end. Both adapters go
through that rule; Awpy reports the round with a null start tick.

This fix adds a round to affected demos, so it changes what a re-parse of them
stores. `PARSER_REVISION` was not bumped for it.

## The fallback's version matters

`@laihoe/demoparser2` 0.41.3 cannot decode demos from CS2 patch 14197 on
(`EntityNotFound`, `VectorResizeFailure`), and the adapter used to report that
as "No completed rounds". 0.42.3 reads them and its output is byte-identical
on older demos, so the dependency is at `^0.42.3` and a parser that cannot
read a file now says so.

To re-check after an Awpy upgrade, parse one demo with each adapter
(`parseDemo(file, { adapter: 'laihoe' })` and `{ adapter: 'awpy' }`) and
compare the rounds.

## Local parse

Parsing on the user's PC and uploading an `.aim4replay` package keeps the work
off the server:

```bash
npm run awpy:setup
# Drag-and-drop GUI (Windows):
tools\parse-demo.bat
# Or CLI:
npm run parse-demo -- path\to\match.dem
```

That writes `match.aim4replay` next to each demo. The package carries the same
compact round files the server library uses after a parse (`.json.zst`,
`.tickz`, `.c100.bin`). Upload it on the Replays page (`POST /api/replays/import`).
Round filenames inside the package are built with the same `buildRoundId` /
ingest path the server uses.

## Upgrading Awpy

1. Change the pin in `requirements-awpy.txt`, then `npm run awpy:setup`.
2. Compare a demo against the other adapter, as above. Awpy's tables are read
   by column name in `awpy_bridge.py` (`DATASETS`, `op_snap`, `op_ticks`); a
   renamed column fails there with the column's name.
3. `validateDemo()` runs on every parse. If an upgrade silently drops rounds
   or tick buffers, the parse fails loudly instead of storing empty replays.

## Swapping in a different parser

1. Write `adapters/<yours>.js` with four exports:

   ```js
   export const name = 'my-parser';
   export function isAvailable() { /* can it run here? */ }
   export function version() { /* string */ }
   export async function parseDemo(file, { onProgress }) { /* NormalizedDemo */ }
   ```

   `parseDemo` should hand a source to `assembleDemo()` from
   `adapters/assemble.js` rather than build rounds itself. The source is six
   functions (header, events, roster, buys, ticks, grenades), described at the
   top of that file; both existing adapters are examples.

2. Register it in `index.js`. Order is preference:

   ```js
   import * as mine from './adapters/mine.js';
   const ADAPTERS = { mine, awpy, laihoe };
   ```

3. Select it with `AIM4_DEMO_PARSER=mine` to try it before it is the default.

Nothing outside this folder changes. Round names, storage, the two-pass
timeline loader and the viewer all keep working, because they are written
against `schema.js` and `tickFormat.js` rather than against a parser.

## What a parse must produce

Per round, for **every player on every tick**: position, view angle, health,
armor, active weapon, and state flags, packed into the tick buffer. Alongside
it: the full freezetime loadout, every kill/death/assist, every shot fired
with its weapon, and every grenade with its throw tick, flight path and
detonation point. `schema.js` documents each field.

## Economy digits

`economy.js` maps a side's freezetime buy to one digit:

| Digit | Meaning |
| --- | --- |
| 0 | Pistol round |
| 1 | Eco |
| 2 | Half buy |
| 3 | Force buy |
| 4 | Full buy |
| 5 | Full buy with an AWP |

Thresholds are heuristics and are meant to be tuned. Changing them affects
rounds parsed from then on: a round name is assigned once, at parse time, and
is never rewritten, since the name is the database key.
