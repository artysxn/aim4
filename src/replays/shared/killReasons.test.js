// The kill reason rules, one at a time and against each other.
//
// Every test starts from the same fight: two AK players, both aimed, no
// utility, no flash, full HP, the killer shooting first. That fight is a clean
// duel lost, and each test changes the facts a rule reads and checks that the
// rule, and only the expected one, comes out on top. The priority tests check
// the order when two rules match the same death. None of this says the
// thresholds are right; the dry run and the labels review settle that.
//
// Run: node src/replays/shared/killReasons.test.js

import {
  DEATH_REASONS,
  FLAG,
  KILL_FACT_FIELDS,
  KIND,
  OVERLAY_DEATH_TRADED,
  OVERLAY_TRADED,
  REASON_INDEX,
  classifyKill,
  debuffsOf,
  killFactLines,
  packKillFacts,
  reasonsIn,
  unpackKillFacts
} from './killReasons.js';

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assert failed');
}

/** The clean fight every test edits. */
function fight(over = {}) {
  const f = unpackKillFacts([]);
  Object.assign(f, {
    kind: KIND.gun,
    flags: 0,
    geo: 1,
    dist: 900,
    vGun: 'ak47',
    kGun: 'ak47',
    seeMs: 900,
    seenMs: 900,
    k1Ms: 600,
    v1Ms: 450,
    vSilentMs: 200,
    vReactMs: 220,
    kReactMs: 200,
    kSilentMs: 150,
    offK1: 5,
    offSee: 8,
    minOff: 2,
    offKV1: 5,
    vShots: 3,
    vHits: 1,
    vInacc1: 0,
    vInacc4: 0,
    vInaccN: 3,
    vSpeed1: 20,
    flick: 0,
    kInacc1: 0,
    pSee: 0.5,
    pV1: 0.5,
    pK1: 0.5,
    tWeapon: 0,
    tRange: 0,
    tCross: 0,
    tMove: 0,
    tHealth: 0,
    tFlash: 0,
    tReload: 0,
    tStance: 0,
    tCrowd: 0,
    vHp0: 100,
    kHp0: 100,
    vReload: 0,
    kReload: 0,
    vNoGun: 0,
    appear: 1,
    vSpread: 20,
    vThreats: 0,
    kThreats: 0,
    vCommitted: 0,
    vArmor: 1,
    vPrimary: 1
  });
  return Object.assign(f, over);
}

const has = (c, id) => (c.mask & (1 << REASON_INDEX[id])) !== 0;
const unk = (c, id) => (c.unknown & (1 << REASON_INDEX[id])) !== 0;

function expect(over, id, msg) {
  const c = classifyKill(fight(over));
  assert(c.primary === id, `${msg}: expected ${id}, got ${c.primary} (all: ${reasonsIn(c.mask).join(' ')})`);
  return c;
}
function never(over, id, msg) {
  const c = classifyKill(fight(over));
  assert(!has(c, id), `${msg}: ${id} should not match (all: ${reasonsIn(c.mask).join(' ')})`);
  return c;
}

// --- tables -----------------------------------------------------------------
assert(DEATH_REASONS.length <= 31, 'reasons fit a 32-bit mask');
assert(DEATH_REASONS[DEATH_REASONS.length - 1].id === 'unclear', 'unclear is the fallback, last');
assert(new Set(DEATH_REASONS.map((r) => r.id)).size === DEATH_REASONS.length, 'reason ids unique');
assert(new Set(KILL_FACT_FIELDS).size === KILL_FACT_FIELDS.length, 'fact fields unique');
for (const r of DEATH_REASONS) {
  assert(r.label && r.kill, `${r.id} has both labels`);
  assert(!/—/.test(r.label + r.kill), `${r.id} labels have no em dash`);
}

// --- the baseline -----------------------------------------------------------
{
  const c = expect({}, 'clean', 'baseline');
  assert(c.vDebuffs.length === 0 && c.kDebuffs.length === 0, 'baseline has no debuffs');
  assert(c.unknown === 0, 'baseline has nothing unknown');
  assert(c.killLabel === 'Clean duel, won', 'kill label is the mirror');
}

// --- one rule at a time -----------------------------------------------------
expect({ kind: KIND.team }, 'teamkill', 'teamkill');

expect({ kind: KIND.bomb }, 'bomb', 'killed by the bomb');
expect({ flags: FLAG.postRound | FLAG.afterExplosion, vArmor: 1 }, 'bomb', 'bad save with armor after the blast');
expect({ flags: FLAG.postRound, vArmor: 0, vPrimary: 1 }, 'bomb', 'bad save with a rifle after the round was decided');
never({ flags: FLAG.postRound, vArmor: 0, vPrimary: 0 }, 'bomb', 'nothing worth saving');

expect({ flags: FLAG.penetrated }, 'spam', 'wallbang');
expect({ flags: FLAG.throughSmoke, smokeGap: 50 }, 'spam', 'through the smoke core');
expect({ flags: FLAG.throughSmoke, smokeGap: null }, 'spam', 'through smoke, no cloud found: trust the flag');
expect({ flags: FLAG.throughSmoke, smokeGap: 130 }, 'clean', 'edge of a smoke is not spam');
expect({ flags: 0, smokeGap: 60 }, 'spam', 'through the core with no CS2 flag');
expect({ flags: 0, smokeGap: 130 }, 'clean', 'past a smoke, not through it');
expect({ kind: KIND.melee, kGun: 'knife', smokeGap: 100 }, 'spam', 'knifed inside a smoke');

expect({ vBlindMs: 400, vFlashPeak: 1.2 }, 'blind', 'blinded 0.4 s ago');
expect({ vBlindMs: 0, vFlashPeak: null }, 'blind', 'blind at death, peak unknown');
never({ vBlindMs: 400, vFlashPeak: 0.3 }, 'blind', 'a flash that barely reached them');
never({ vBlindMs: 1500, vFlashPeak: 2 }, 'blind', 'blind 1.5 s before death');

expect({ vNoGun: 1 }, 'noweapon', 'holding a grenade');
expect({ vReload: 1 }, 'reload', 'reloading');

expect({ kGun: 'awp', kScoped: 1, kShotsBefore: 0, kSpeed: 5 }, 'awphold', 'scoped AWP, one shot');
never({ kGun: 'awp', kScoped: 1, kShotsBefore: 2, kSpeed: 5 }, 'awphold', 'AWP that missed twice first');
never({ kGun: 'awp', kScoped: 0, kShotsBefore: 0, kSpeed: 5 }, 'awphold', 'AWP that scoped in late');
never({ kGun: 'awp', kScoped: 1, kShotsBefore: 0, kSpeed: 150 }, 'awphold', 'AWP on the move');
assert(unk(classifyKill(fight({ kGun: 'awp', kScoped: null })), 'awphold'), 'AWP scope unknown is unknown');

expect({ vThreats: 1, vCommitted: 1 }, 'crossfire', 'aimed at the other enemy');
expect({ vThreats: 1, vCommitted: 0, tCrowd: -0.4 }, 'crossfire', 'aimed right, the second gun cost the fight');
expect({ vThreats: 1, vCommitted: 0, tCrowd: -0.4, offK1: 30 }, 'focus', 'but any real reason comes first');
expect({ vThreats: 1, vCommitted: 0, vSpotted: 1, tCrowd: 0 }, 'crossfire', 'the second enemy was on screen for the victim');
expect({ vThreats: 1, vCommitted: 0, vSpotted: 1, offK1: 30 }, 'crossfire', 'and that comes before focus');
expect({ vThreats: 1, vCommitted: 0, vSpotted: 0, tCrowd: -0.05 }, 'unclear', 'a second enemy never seen, barely mattered');
{
  const c = never({ vThreats: 1, vCommitted: 0 }, 'crossfire', 'watched but aimed at the killer');
  assert(c.vDebuffs.includes('outnumbered'), 'a second enemy watching is still a debuff');
  assert(!has(c, 'clean'), 'and the duel is no longer clean');
}

expect({ offK1: 60 }, 'surprise', 'killer 60 degrees off at his first shot');
expect({ kind: KIND.melee, kGun: 'knife', offK1: null, minOff: 120 }, 'surprise', 'knifed from behind');
expect({ kind: KIND.melee, kGun: 'knife', offK1: 70 }, 'surprise', 'facing away at the first stab');
expect({ kind: KIND.melee, kGun: 'knife', k1Ms: 0, v1Ms: 600, pV1: 0.7 }, 'choke', 'shot at the knifer first and still got stabbed');
expect({ kind: KIND.melee, kGun: 'knife', vReload: 1 }, 'reload', 'knifed while reloading');
never({ kind: KIND.melee, kGun: 'knife' }, 'clean', 'a knife kill is never a clean duel');
never({ offK1: 40 }, 'surprise', '40 degrees is not a surprise');

expect({ vBurnMs: 500 }, 'utility', 'burned half a second ago');
expect({ vHeMs: 800, vHeDmg: 25 }, 'utility', 'HE for 25');
never({ vHeMs: 800, vHeDmg: 10 }, 'utility', 'HE for 10');
expect({ appear: 3, vSpread: 50 }, 'utility', 'jiggled three times on a held spot');
never({ appear: 3, vSpread: 200 }, 'utility', 'the victim was moving around');

expect({ vInacc1: 1, vSpeed1: 140 }, 'inaccurate', 'first bullet on the move');
expect({ vInacc1: 0, vInacc4: 3, vInaccN: 4 }, 'inaccurate', '3 of the first 4');
never({ vInacc1: 0, vInacc4: 2, vInaccN: 4 }, 'inaccurate', '2 of the first 4');
never({ vGun: 'tec9', kGun: 'glock', vInacc1: 1 }, 'inaccurate', 'Tec-9 is excluded');
never({ vGun: 'mp9', kGun: 'mac10', vInacc1: 1 }, 'inaccurate', 'SMGs are excluded');
{
  const c = classifyKill(fight({ vGun: 'mp9', kGun: 'mac10', vInacc1: 1 }));
  assert(!c.vDebuffs.includes('inaccurate'), 'a running SMG is not an inaccuracy debuff either');
}

expect({ v1Ms: 900, k1Ms: 600, pV1: 0.7, kBlindMs: 200 }, 'choke', 'shot first, 70%, killer flashed');
expect({ v1Ms: 900, k1Ms: 600, pV1: 0.55, offKV1: 35 }, 'choke', 'shot first at a killer aimed elsewhere');
never({ v1Ms: 900, k1Ms: 600, pV1: 0.3, kBlindMs: 200 }, 'choke', 'shot first but at 30%');
never({ v1Ms: 300, k1Ms: 600, pV1: 0.8, kBlindMs: 200 }, 'choke', 'the killer shot first');

expect({ vSilentMs: 700, kSilentMs: 300 }, 'focus', '0.7 s in the sights, killer took 0.3 s');
expect({ vSilentMs: 700, kSilentMs: null }, 'focus', '0.7 s, killer timer unknown');
never({ vSilentMs: 700, kSilentMs: 900 }, 'focus', 'the killer was slower still: not what lost it');
expect({ offK1: 30 }, 'focus', 'crosshair 30 degrees off');

{
  const c = expect({ pSee: 0.6, flick: 1 }, 'mechanical', 'overflick in a won position');
  assert(c.mech === 'overflick', 'mech kind overflick');
  assert(expect({ pSee: 0.6, flick: 2 }, 'mechanical', 'underflick').mech === 'underflick', 'mech kind underflick');
  assert(expect({ pSee: 0.6, flick: 3 }, 'mechanical', 'no flick').mech === 'noflick', 'mech kind noflick');
  assert(expect({ pSee: 0.6, vShots: 4, vHits: 0 }, 'mechanical', 'four misses').mech === 'whiff', 'mech kind whiff');
  assert(expect({ pSee: 0.6, vReactMs: 320, kReactMs: 200 }, 'mechanical', 'slow').mech === 'slow', 'mech kind slow');
  never({ pSee: 0.4, flick: 1 }, 'mechanical', 'overflick in a losing position');
  never({ pSee: 0.6, vReactMs: 320, kReactMs: 400 }, 'mechanical', 'slow, but the killer was slower');
}

expect({ vHp0: 50 }, 'damaged', 'went in on 50');
never({ vHp0: 50, kHp0: 40 }, 'damaged', 'both damaged');
expect({ vHp0: 16, kHp0: 60 }, 'damaged', 'both damaged, victim far lower');

expect({ vGun: 'galilar', kGun: 'ak47', tWeapon: -0.5 }, 'gun', 'model says the gun was worse');
expect({ vGun: 'glock', kGun: 'ak47' }, 'gun', 'pistol against a rifle');
expect({ tRange: -0.5 }, 'range', 'rifles at the AK\'s range');
never({ vGun: 'ssg08', kGun: 'ssg08' }, 'clean', 'scouts are not a clean duel class');
expect({ vGun: 'glock', kGun: 'ak47', offKV1: 35 }, 'gun', 'killer aimed elsewhere, still the gun');
expect({ offKV1: 35 }, 'clean', 'killer aimed elsewhere, victim shot second: still clean');
never({ vGun: 'glock', kGun: 'ak47', vHp0: 100, vThreats: 1 }, 'gun', 'victim outnumbered: not the gun alone');

expect({ kBlindMs: 200 }, 'clean', 'killer flashed, won anyway, victim did nothing wrong');
expect({ kThreats: 1 }, 'clean', 'killer had a second enemy on him and won: clean duel lost');
expect({ kind: KIND.world }, 'suicide', 'fall damage or own molotov');

// --- the killer shooting on the move does not spoil a clean duel -------------
{
  const c = expect({ kInacc1: 1 }, 'clean', 'killer ran and gunned');
  assert(c.kDebuffs.includes('inaccurate'), 'but it is listed against the killer');
  expect({ kInacc1: 1, v1Ms: 900, k1Ms: 600, pV1: 0.65 }, 'choke', 'and counts for a choke');
}

// --- priority -----------------------------------------------------------------
{
  const c = expect({ vBlindMs: 300, vFlashPeak: 1.5, offK1: 70 }, 'blind', 'blind and surprised: blind first');
  assert(has(c, 'surprise'), 'surprise still recorded');
}
{
  const c = expect({ offK1: 30, pSee: 0.6, flick: 1 }, 'focus', '30 degrees off and overflicked: focus');
  assert(has(c, 'mechanical'), 'mechanical still recorded');
}
{
  const c = expect({ vInacc1: 1, v1Ms: 900, k1Ms: 600, pV1: 0.7, kBlindMs: 200 }, 'inaccurate', 'inaccurate choke: inaccurate');
  assert(has(c, 'choke'), 'choke still recorded');
}
expect({ flags: FLAG.penetrated, vBlindMs: 200, vFlashPeak: 2 }, 'spam', 'wallbanged while blind: spam');
expect({ offK1: 60, vThreats: 1, vCommitted: 1 }, 'crossfire', 'crossfire explains the surprise');
expect({ offK1: 60, vReactMs: 50 }, 'surprise', 'surprise outranks focus');
{
  const c = classifyKill(fight({ offK1: 60, vSilentMs: 800, kSilentMs: 100 }));
  assert(!has(c, 'focus'), 'a surprised victim is never also unfocused');
}

// --- unknown is not false -----------------------------------------------------
{
  const c = classifyKill(
    fight({ geo: 0, offK1: null, offSee: null, minOff: null, offKV1: null, vSilentMs: null, kSilentMs: null, vThreats: null, pSee: null, tWeapon: null, tRange: null, appear: null, vSpread: null })
  );
  assert(c.primary === 'unclear', `no sight lines: unclear, got ${c.primary}`);
  for (const id of ['surprise', 'focus', 'crossfire', 'mechanical', 'utility']) assert(unk(c, id), `${id} unknown without sight lines`);
  assert(!has(c, 'clean'), 'never clean when readiness is unknown');
}
{
  const c = classifyKill(fight({ vBlindMs: 100, vFlashPeak: 2, offK1: null, minOff: null }));
  assert(c.primary === 'blind', 'a known reason still wins over unknown ones');
  assert(!unk(c, 'blind'), 'unknown never shadows a match');
}

// --- overlays ---------------------------------------------------------------------
{
  const c = classifyKill(fight({ tradeMs: 2000, tradeDist: 400, deathTradedMs: 3000 }));
  assert(c.overlays & OVERLAY_TRADED, 'refragged a teammate');
  assert(c.overlays & OVERLAY_DEATH_TRADED, 'death was traded');
  assert(c.primary === 'clean', 'overlays never change the primary');
  assert(!(classifyKill(fight({ tradeMs: 2000, tradeDist: 1200 })).overlays & OVERLAY_TRADED), 'too far to be a trade');
  assert(!(classifyKill(fight({ tradeMs: 7000, tradeDist: 300 })).overlays & OVERLAY_TRADED), 'too late to be a trade');
}

// --- debuffs -------------------------------------------------------------------------
{
  const d = debuffsOf(fight({ vBlindMs: 200, vFlashPeak: 1, vBurnMs: 100, vReload: 1, vInacc1: 1, vHp0: 40, vThreats: 2, offK1: 30 }), 'v');
  for (const name of ['flashed', 'utility', 'reloading', 'inaccurate', 'damaged', 'outnumbered', 'unaimed']) {
    assert(d.includes(name), `victim debuff ${name}`);
  }
}

// --- packing ----------------------------------------------------------------------------
{
  const f = fight({ offK1: 12.345, pSee: 0.6789, tWeapon: -0.4321, vFlashPeak: 1.234, smokeGap: 88.6, kSilentMs: 312.4 });
  const packed = packKillFacts(f);
  assert(packed.length === KILL_FACT_FIELDS.length, 'one slot per field');
  const back = unpackKillFacts(JSON.parse(JSON.stringify(packed)));
  assert(back.offK1 === 12.3, `offsets keep 1 decimal (${back.offK1})`);
  assert(back.pSee === 0.68, `probabilities keep 2 (${back.pSee})`);
  assert(back.tWeapon === -0.43, `terms keep 2 (${back.tWeapon})`);
  assert(back.vFlashPeak === 1.23, 'flash peak keeps 2');
  assert(back.smokeGap === 89 && back.kSilentMs === 312, 'the rest are whole numbers');
  assert(back.vGun === 'ak47' && back.kGun === 'ak47', 'weapons survive as strings');
  assert(back.tradeMs === null, 'missing stays null, not 0');
  assert(classifyKill(back).primary === classifyKill(f).primary, 'classification survives packing');

  // An array stored before later fields were appended still reads.
  const old = unpackKillFacts(packed.slice(0, KILL_FACT_FIELDS.indexOf('smokeGap')));
  assert(old.smokeGap === null && old.kSilentMs === null && old.vSpotted === null, 'appended fields read as null on old arrays');
  assert(old.vGun === 'ak47', 'and the old fields are intact');
}

// --- fact lines ----------------------------------------------------------------------------
{
  const lines = killFactLines(fight({ flags: FLAG.throughSmoke, vBlindMs: 200, vFlashPeak: 1, vThreats: 1, vCommitted: 1, vHp0: 60 }));
  assert(lines.length > 5 && lines.every((l) => typeof l === 'string' && l.length > 0), 'fact lines are text');
  assert(lines.every((l) => !/—/.test(l)), 'no em dashes in fact lines');
  assert(killFactLines(fight({ kind: KIND.team }))[0] === 'Killed by a teammate.', 'teamkill line');
}

console.log('killReasons.test.js: ok');
