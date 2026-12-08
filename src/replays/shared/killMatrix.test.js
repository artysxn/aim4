// Run with: node src/replays/shared/killMatrix.test.js
// The two axes (value, cause), the per-kill scores and the ratings built from
// them, plus the Performance KD Matrix model that reads the same codes.
import assert from 'node:assert/strict';
import {
  CAUSES,
  QUALITY_UNITS,
  RATING_WEIGHTS,
  REASON_CAUSES,
  REASON_IDS,
  addPlayerRowQuality,
  deathAxes,
  deathScore,
  decodeKillCode,
  encodeKillCode,
  killAxes,
  killScore,
  qualityRating,
  qualitySums
} from './killMatrix.js';
import { DEATH_REASONS, MECH_KINDS, OVERLAY_DEATH_TRADED, OVERLAY_TRADED, REASON_INDEX } from './killReasons.js';
import { inPick, kdCounts, kdMatrixModel, pickLabel, readPick, samePick } from '../performance/kdMatrix.js';

const code = (reason, overlays = 0, mech = '') => encodeKillCode({ primaryIndex: REASON_INDEX[reason], overlays, mech });
const TRADED = OVERLAY_DEATH_TRADED;

// --- the stored code round-trips ------------------------------------------------
for (const r of DEATH_REASONS) {
  for (const overlays of [0, 1, 2, 3]) {
    for (const mech of MECH_KINDS) {
      const d = decodeKillCode(code(r.id, overlays, mech));
      assert.equal(d.reason, r.id);
      assert.equal(d.traded, (overlays & OVERLAY_TRADED) !== 0);
      assert.equal(d.deathTraded, (overlays & OVERLAY_DEATH_TRADED) !== 0);
      assert.equal(d.mech, mech);
    }
  }
}
assert.equal(decodeKillCode(null), null);
assert.equal(decodeKillCode(-1), null);
assert.equal(decodeKillCode(31), null, 'no reason at index 31');

// Every reason has both causes named (null only where no cause can be).
assert.deepEqual(Object.keys(REASON_CAUSES).sort(), [...REASON_IDS].sort());
for (const [id, c] of Object.entries(REASON_CAUSES)) {
  for (const side of ['death', 'kill']) {
    assert.ok(c[side] === null || CAUSES.includes(c[side]), `${id} ${side} cause`);
  }
}

// --- value: a traded death is good, unless the fight was thrown --------------------
assert.equal(deathAxes(code('crossfire', TRADED)).value, 'good', 'entry into a crossfire, refragged');
assert.equal(deathAxes(code('crossfire')).value, 'bad', 'not refragged');
assert.equal(deathAxes(code('choke', TRADED)).value, 'bad', 'could have killed him and choked');
assert.equal(deathAxes(code('mechanical', TRADED, 'whiff')).value, 'bad');
assert.equal(deathAxes(code('teamkill', TRADED)).value, 'bad');
assert.equal(deathAxes(code('suicide', TRADED)).value, 'bad');
assert.equal(deathAxes(code('bomb', TRADED)).value, 'bad');
assert.equal(deathAxes(code('clean', TRADED)).value, 'good');
assert.equal(deathAxes(code('unclear', TRADED)).cause, null);

// The kill is the mirror: the killer got refragged, so the trade went the other way.
assert.equal(killAxes(code('crossfire', TRADED)).value, 'bad');
assert.equal(killAxes(code('crossfire')).value, 'good');
assert.equal(killAxes(code('choke', TRADED)).value, 'good', 'the victim threw it: still a good kill');
assert.equal(killAxes(code('teamkill')).value, 'bad');
assert.equal(killAxes(code('teamkill')).sign, 'bad');
assert.equal(killAxes(code('suicide')), null, 'nobody killed');
assert.equal(killAxes(code('crossfire', OVERLAY_TRADED)).traded, true);

// --- cause: the two sides need not share one ------------------------------------
assert.equal(deathAxes(code('inaccurate')).cause, 'mechanical');
assert.equal(killAxes(code('inaccurate')).cause, 'luck');
assert.equal(deathAxes(code('spam')).cause, 'luck');
assert.equal(killAxes(code('clean')).cause, 'mechanical');

// --- scores ---------------------------------------------------------------------------
const W = RATING_WEIGHTS;
assert.equal(deathScore(code('crossfire', TRADED)), W.death.good);
assert.equal(deathScore(code('crossfire')), W.death.gamesense);
assert.equal(deathScore(code('spam')), W.death.luck);
assert.equal(deathScore(code('clean')), W.death.mechanical);
assert.equal(deathScore(code('unclear')), W.death.unknown);
assert.equal(deathScore(code('suicide')), 0);
assert.equal(killScore(code('clean')), W.kill.mechanical);
assert.equal(killScore(code('clean', TRADED)), W.kill.mechanical * W.kill.badFactor);
assert.equal(killScore(code('spam')), W.kill.luck);
assert.equal(killScore(code('unclear')), W.kill.unknown);
assert.equal(killScore(code('teamkill')), null, 'a teamkill is not rated');
assert.equal(killScore(code('suicide')), null);

// Every score is a whole number of units, so sums never drift between paths.
for (const r of DEATH_REASONS) {
  for (const overlays of [0, 1, 2, 3]) {
    for (const s of [deathScore(code(r.id, overlays)), killScore(code(r.id, overlays))]) {
      if (s === null) continue;
      assert.ok(Math.abs(s * QUALITY_UNITS - Math.round(s * QUALITY_UNITS)) < 1e-9, `${r.id} ${s}`);
      assert.ok(s >= 0 && s <= 1);
    }
  }
}

// --- ratings over rows --------------------------------------------------------------
const rows = [
  {
    d: 'd1',
    f: 'R1~d1',
    kt: [
      { t: 10, a: 'me', v: 'x1', w: 'ak47', h: 1 }, // clean kill: 1
      { t: 20, a: 'x2', v: 'me', w: 'awp' }, // traded crossfire death: 1
      { t: 30, a: 'me', v: 'me2' }, // teamkill: not rated
      { t: 40, a: 'x3', v: 'x4' } // someone else's
    ],
    kr: [code('clean'), code('crossfire', TRADED), code('teamkill'), code('spam')]
  },
  {
    d: 'd1',
    f: 'R2~d1',
    pt: 50,
    kt: [
      { t: 60, a: 'me', v: 'x1', w: 'm4a1' }, // lucky kill, refragged: 0.4 * 0.5
      { t: 70, a: 'x1', v: 'me', w: 'deagle' } // choked even though traded: 0.4
    ],
    kr: [code('spam', TRADED), code('choke', TRADED)]
  },
  // Not classified yet: skipped, and counted as waiting.
  { d: 'd1', f: 'R3~d1', kt: [{ t: 5, a: 'me', v: 'x3' }] },
  // kr shorter than kt (an interrupted write): the unaligned tail is ignored.
  { d: 'd1', f: 'R4~d1', kt: [{ t: 5, a: 'me', v: 'x3' }, { t: 9, a: 'me', v: 'x4' }], kr: [null] }
];
const sums = qualitySums(rows, 'me');
assert.equal(sums.kqN, 2);
assert.equal(sums.dqN, 2);
assert.equal(sums.kqSum, Math.round(1 * QUALITY_UNITS) + Math.round(0.2 * QUALITY_UNITS));
assert.equal(qualityRating(sums.kqSum, sums.kqN), 60);
assert.equal(qualityRating(sums.dqSum, sums.dqN), 70);
assert.equal(qualityRating(0, 0), null);
// The hot store adds per row into the same state.
const s2 = { kqSum: 0, kqN: 0, dqSum: 0, dqN: 0 };
for (const row of rows) addPlayerRowQuality(row, 'me', s2);
assert.deepEqual(s2, sums);

// --- the KD Matrix model ---------------------------------------------------------------
const m = kdMatrixModel(rows, 'me');
assert.equal(m.killRating, 60);
assert.equal(m.deathRating, 70);
assert.equal(m.unscanned, 1);
assert.deepEqual(
  m.deaths.map((d) => [d.reason, d.value, d.cause, d.other]),
  [
    ['crossfire', 'good', 'gamesense', 'x2'],
    ['choke', 'bad', 'mechanical', 'x1']
  ]
);
assert.deepEqual(
  m.kills.map((k) => [k.reason, k.value, k.cause]),
  [
    ['clean', 'good', 'mechanical'],
    ['teamkill', 'bad', 'gamesense'],
    ['spam', 'bad', 'luck']
  ]
);
const counts = kdCounts(m.kills);
assert.equal(counts.total, 3);
assert.equal(counts.grid.bad.luck, 1);
assert.equal(counts.grid.good.mechanical, 1);
assert.deepEqual(
  counts.byReason.map((r) => r.id),
  ['teamkill', 'spam', 'clean'],
  'ties keep the reason order'
);

// Picks: a cell, a row, a column, a reason.
const pick = readPick('deaths|bad|mechanical|');
assert.deepEqual(pick, { side: 'deaths', value: 'bad', cause: 'mechanical', reason: '' });
assert.equal(m.deaths.filter((d) => inPick(d, pick)).length, 1);
assert.equal(m.deaths.filter((d) => inPick(d, readPick('deaths|good||'))).length, 1);
assert.equal(m.kills.filter((d) => inPick(d, readPick('kills|||spam'))).length, 1);
assert.ok(samePick(pick, readPick('deaths|bad|mechanical|')));
assert.ok(!samePick(pick, readPick('kills|bad|mechanical|')));
assert.equal(pickLabel(pick), 'Bad deaths, mechanical');
assert.equal(pickLabel(readPick('kills|||blind')), 'Off a flash');
assert.equal(pickLabel(readPick('kills|||')), 'All kills');

console.log('killMatrix.test.js OK');
