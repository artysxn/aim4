// Run with: node src/replays/stats/typeGroups.test.js
// Kill and death types counted together as one Database column: the stored
// list, the column's numbers, the data it asks for, and the moments a click
// plays being the same ones the share counted.
import assert from 'node:assert/strict';
import {
  TYPE_GROUP_MAX,
  normalizeTypeGroups,
  reasonName,
  typeGroupKey,
  typeGroupLabel,
  typeGroupName,
  typeGroupShare
} from './typeGroups.js';
import { TYPE_COLUMNS, typeGroupColumn } from './statsTables.js';
import {
  PLAYER_COLUMN_INFO,
  TEAM_COLUMN_INFO,
  columnPrefId,
  databaseColumnGroups
} from './columnCatalog.js';
import { resolveColumns } from '../shared/statsColumns.js';
import {
  REASON_IDS,
  addPlayerRowTypes,
  encodeKillCode,
  rowTypeIndexes,
  rowTypeMoments,
  typeShares
} from '../shared/killMatrix.js';
import { REASON_INDEX } from '../shared/killReasons.js';

// --- the stored list ---------------------------------------------------------------
{
  const list = normalizeTypeGroups([
    { side: 'death', reasons: ['choke', 'utility', 'nonsense'] },
    { side: 'death', reasons: ['utility', 'choke'] }, // same set, other order
    { side: 'kill', reasons: ['choke'] }, // one type is its own column
    { side: 'sideways', reasons: ['choke', 'utility'] },
    { side: 'kill', reasons: ['blind', 'spam'] },
    null,
    'junk'
  ]);
  assert.deepEqual(list, [
    { side: 'death', reasons: ['utility', 'choke'] },
    { side: 'kill', reasons: ['spam', 'blind'] }
  ]);
  assert.equal(typeGroupKey(list[0]), 'deathGroup_utility-choke');
  assert.equal(typeGroupKey(list[1]), 'killGroup_spam-blind');
  assert.deepEqual(normalizeTypeGroups('nope'), []);

  const many = REASON_IDS.slice(0, -1).map((id, i) => ({ side: 'death', reasons: [id, REASON_IDS[i + 1]] }));
  const kept = normalizeTypeGroups(many);
  assert.equal(kept.length, TYPE_GROUP_MAX, 'capped');
  assert.deepEqual(kept[kept.length - 1], many[many.length - 1], 'the newest are kept');
}

// --- names ------------------------------------------------------------------------
{
  const g = { side: 'death', reasons: ['utility', 'choke'] };
  assert.equal(typeGroupLabel(g), 'D% Out of pos + Choke');
  assert.equal(typeGroupName(g), 'Out of position + Choke');
  assert.equal(typeGroupName({ side: 'kill', reasons: ['blind'] }), 'Off a flash');
  assert.equal(reasonName('choke', 'kill'), 'Outplayed from behind');
  const long = { side: 'kill', reasons: ['spam', 'blind', 'reload', 'choke'] };
  assert.equal(typeGroupLabel(long), 'K% Spam + Blind + 2 more');
  for (const s of [typeGroupLabel(long), typeGroupName(long)]) assert.ok(!s.includes('—'), 'no em dashes');
}

// --- the share is the sum of its members' shares -----------------------------------------
{
  const row = { deathType_choke: 7.5, deathType_utility: 4.5, deathType_blind: 30, deathTypedN: 40 };
  assert.equal(typeGroupShare(row, 'death', ['utility', 'choke']), 12);
  assert.equal(typeGroupShare({}, 'death', ['utility', 'choke']), null, 'nothing typed');
  assert.equal(typeGroupShare({ deathType_choke: 0, deathType_utility: 0 }, 'death', ['utility', 'choke']), 0);

  const col = typeGroupColumn({ side: 'death', reasons: ['utility', 'choke'] });
  assert.equal(col.key, 'deathGroup_utility-choke');
  assert.equal(col.label, 'D% Out of pos + Choke');
  assert.equal(col.typeSide, 'death');
  assert.deepEqual(col.typeReasons, ['utility', 'choke']);
  assert.equal(col.get(row), 12);
  assert.equal(col.cell(row), '12.0%');
  assert.equal(col.avgOf(row), 12);
  assert.equal(col.get({}), -1, 'untyped rows sort last');
  assert.equal(col.avgOf({}), null, 'untyped rows stay out of the average');
  assert.match(col.tip(row), /12\.0% of 40 typed deaths/);

  // Every single type column says what it counts, so the Database can open it.
  for (const c of TYPE_COLUMNS) {
    assert.ok(c.typeSide === 'death' || c.typeSide === 'kill', `${c.key} side`);
    assert.equal(c.typeReasons.length, 1, `${c.key} reasons`);
    assert.equal(c.key, `${c.typeSide}Type_${c.typeReasons[0]}`);
  }
}

// --- the data a group needs, whatever else is switched off -------------------------------
{
  // Every ordinary column off and no single type on: the narrowest contract.
  const off = [
    ...PLAYER_COLUMN_INFO.filter((i) => !i.optIn).map((i) => columnPrefId('players', i.key)),
    ...TEAM_COLUMN_INFO.filter((i) => !i.optIn).map((i) => columnPrefId('teams', i.key))
  ];
  const bare = databaseColumnGroups(off);
  const grouped = databaseColumnGroups(off, { typeGroups: true });
  assert.ok(!bare.includes('killReasons'), 'nothing on reads kill reasons');
  assert.ok(grouped.includes('kills') && grouped.includes('killReasons'), 'a group asks for them');
  assert.ok(resolveColumns(grouped).ratingReady !== undefined, 'the contract resolves');
  for (const g of grouped) assert.ok(resolveColumns(grouped).groups.includes(g), `server keeps ${g}`);
}

// --- a click plays what the share counted --------------------------------------------------
{
  const code = (reason) => encodeKillCode({ primaryIndex: REASON_INDEX[reason], overlays: 0, mech: '' });
  // me kills two, a teammate's teamkill on me is my death, then a later kill
  // of mine (after my death, an impossible but harmless order) still counts.
  const row = {
    kt: [
      { a: 'me', v: 'e1', t: 12.3 },
      { a: 'e2', v: 'm2', t: 14 },
      { a: 'me', v: 'e2', t: 20.1 },
      { a: 'e3', v: 'me', t: 31.5 },
      { a: 'e3', v: 'me', t: 33 }
    ],
    kr: [code('blind'), code('crossfire'), code('spam'), code('choke'), code('utility')]
  };
  const idx = rowTypeIndexes(row, 'me');
  const mom = rowTypeMoments(row, 'me');
  assert.deepEqual(mom.kills.map((k) => k.reason), idx.kills, 'same kills');
  assert.equal(mom.death?.reason, idx.death, 'same death');
  assert.deepEqual(mom.kills.map((k) => k.t), [12.3, 20.1]);
  assert.equal(mom.death.t, 31.5, 'the first typed death only');
  assert.deepEqual(rowTypeMoments({ kt: [], kr: [] }, 'me'), { kills: [], death: null });

  // The group's share from the counted types equals the moments it would play.
  const k = new Array(REASON_IDS.length).fill(0);
  const d = new Array(REASON_IDS.length).fill(0);
  addPlayerRowTypes(row, 'me', k, d);
  const ks = typeShares(k);
  const shareOf = (ids) => ids.reduce((s, id) => s + ks.share(REASON_IDS.indexOf(id)), 0);
  const want = new Set(['blind', 'spam']);
  const played = mom.kills.filter((m) => want.has(REASON_IDS[m.reason])).length;
  assert.equal(shareOf([...want]), (played / ks.total) * 100);
}

console.log('typeGroups.test.js OK');
