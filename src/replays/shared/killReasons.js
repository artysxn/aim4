// ---------------------------------------------------------------------------
// replays/shared/killReasons.js
// Why a player died, and the mirror of it: why the killer got the kill.
//
// This file judges; killFacts.js measures. The split is the whole design. A tick
// walk produces numbers per kill with no thresholds in them (milliseconds on
// screen, degrees off, win chances, damage), and they are stored. Every reason
// is a pure function of those numbers and the RULES table below, so moving a
// threshold re-sorts the whole library without opening a tick buffer. It is the
// same line duelFeatures.js / duelModel.js draws for the duel model.
//
// One classification per kill, read from the victim's side. The killer's kill
// reason is the same row with its other label ("Caught by surprise" for the
// victim is an "Off-angle kill" for the killer), so the library is never
// classified twice and the two matrices can never disagree about a kill.
//
// Every rule that matches sets its bit. The primary reason is the first match
// in DEATH_REASONS order: from "this was not a fair duel at all", through the
// victim's own execution, to the matchup, to nothing left to explain. A fact
// that could not be measured (no zone network for the map, no duel model) is
// unknown, never false: the rule's bit goes into `unknown` instead.
//
// See KILL-DEATH-MATRIX-PLAN.md.
//
// DOM-free.
// ---------------------------------------------------------------------------

import { bareWeapon } from '../viewer/equipmentIcons.js';
import { accurateSpeed, weaponInfo, weaponTier } from './weaponTable.js';

/**
 * Death reasons in priority order. `kill` is the same event's label from the
 * killer's side. The index is the reason's bit; append only, never reorder
 * without bumping KILL_RULES_VERSION (stored masks would change meaning).
 */
export const DEATH_REASONS = Object.freeze([
  { id: 'teamkill', label: 'Teamkill', kill: 'Teamkill' },
  { id: 'suicide', label: 'Suicide', kill: 'Suicide' },
  { id: 'bomb', label: 'Bomb or bad save', kill: 'Hunt' },
  { id: 'spam', label: 'Random spam', kill: 'Spam or wallbang' },
  { id: 'blind', label: 'Blinded', kill: 'Off a flash' },
  { id: 'noweapon', label: 'Caught without weapon', kill: 'Caught without a gun' },
  { id: 'reload', label: 'Caught while reloading', kill: 'Caught reloading' },
  { id: 'awphold', label: 'AWP holding the angle', kill: 'AWP hold' },
  { id: 'crossfire', label: 'Crossfire', kill: 'Crossfire' },
  { id: 'surprise', label: 'Caught by surprise', kill: 'Off-angle kill' },
  { id: 'utility', label: 'Out of position', kill: 'Utility or jiggle punish' },
  { id: 'inaccurate', label: 'Inaccurate', kill: 'Enemy shot inaccurate' },
  { id: 'choke', label: 'Choke', kill: 'Outplayed from behind' },
  { id: 'focus', label: 'Lack of focus', kill: 'Unfocused enemy' },
  { id: 'mechanical', label: 'Mechanical error', kill: 'Enemy whiffed' },
  { id: 'damaged', label: 'Damaged going in', kill: 'Finished a damaged enemy' },
  { id: 'gun', label: 'Gun disadvantage', kill: 'Gun advantage' },
  { id: 'range', label: 'Range disadvantage', kill: 'Range advantage' },
  { id: 'clean', label: 'Clean duel, lost', kill: 'Clean duel, won' },
  { id: 'unclear', label: 'Unclear', kill: 'Unclear' }
]);

/**
 * Each reason in one line, from the victim's side, for the Database's kill and
 * death type columns. `short` is the column header.
 */
export const REASON_TEXT = Object.freeze({
  teamkill: { short: 'Teamkill', about: 'Killed by a teammate.' },
  suicide: { short: 'Suicide', about: 'Fall damage, their own grenade or the world.' },
  bomb: { short: 'Bomb', about: 'Killed by the bomb, or caught still holding gear after the round was decided.' },
  spam: { short: 'Spam', about: 'Killed through a wall or a smoke.' },
  blind: { short: 'Blind', about: 'Killed while flashed.' },
  noweapon: { short: 'No gun', about: 'Holding no gun (a grenade, the knife or the bomb) when the killer opened fire.' },
  reload: { short: 'Reload', about: 'Killed mid-reload.' },
  awphold: { short: 'AWP hold', about: 'Walked into a scoped AWP already holding the angle.' },
  crossfire: { short: 'Crossfire', about: 'A second enemy was on them too: two fights at once.' },
  surprise: { short: 'Surprise', about: 'Crosshair far from the killer when the shooting started.' },
  utility: { short: 'Out of pos', about: 'Burned or hit by an HE first, or kept peeking an angle an enemy held.' },
  inaccurate: { short: 'Inaccurate', about: 'Their own shots were inaccurate: moving, jumping or spraying.' },
  choke: { short: 'Choke', about: 'Shot first or was ahead in the fight, and still lost it.' },
  focus: { short: 'Focus', about: 'Slower to fire than the killer once the fight started.' },
  mechanical: { short: 'Mech', about: 'A clear aim mistake in a fight they could win.' },
  damaged: { short: 'Damaged', about: 'Already far lower on health than the killer going in.' },
  gun: { short: 'Gun', about: 'Lost to a better gun.' },
  range: { short: 'Range', about: "Fought at a range that suited the killer's gun." },
  clean: { short: 'Clean', about: 'An even, clean duel, lost.' },
  unclear: { short: 'Unclear', about: 'Nothing above explains it.' }
});

/** Reason id -> bit index. */
export const REASON_INDEX = Object.freeze(
  Object.fromEntries(DEATH_REASONS.map((r, i) => [r.id, i]))
);

/** Bump when a rule's logic changes; stored masks derived under an older one are rebuilt. */
export const KILL_RULES_VERSION = 1;

/** Mechanical error, which kind. Index 0 is "none". */
export const MECH_KINDS = Object.freeze(['', 'overflick', 'underflick', 'noflick', 'whiff', 'slow']);

/** Overlay bits: facts about the kill that sit beside the primary, never replace it. */
export const OVERLAY_TRADED = 1; // the killer avenged a teammate (victim side: refragged)
export const OVERLAY_DEATH_TRADED = 2; // the victim's death was avenged afterwards

/** Kill kinds, as stored in the `kind` fact. */
export const KIND = Object.freeze({ gun: 0, team: 1, world: 2, bomb: 3, utility: 4, melee: 5 });

/** Bits of the `flags` fact. */
export const FLAG = Object.freeze({
  throughSmoke: 1,
  penetrated: 2,
  noscope: 4,
  headshot: 8,
  postRound: 16,
  afterExplosion: 32
});

/**
 * Thresholds. Defaults, not claims: section 9 of the plan tunes them against
 * labelled deaths. Window lengths here must stay inside the windows killFacts.js
 * measures (8 s walk, 5 s status lookback, 10 s trade lookback).
 */
export const RULES = Object.freeze({
  /** The killer this far off the victim's crosshair at the killer's first shot: a surprise. */
  surpriseDeg: 45,
  /**
   * A through-smoke kill whose line passed this close to a smoke's centre went
   * through the cloud, not its edge. The drawn cloud radius is 144.
   */
  smokeCore: 110,
  /** A knife kill this close to a smoke's centre happened in the smoke (the drawn cloud radius). */
  knifeSmoke: 144,
  /** Crosshair within this of the enemy is "ready". Same as aimMetrics' first-bullet cone. */
  readyDeg: 25,
  /** On screen this long without firing: lack of focus. */
  focusMs: 500,
  /** Reaction from here up to focusMs, and slower than the killer's: mechanical (slow). */
  slowMs: 250,
  /** Duel win chance at contact that makes a loss a mechanical error. */
  decentP: 0.5,
  /** Win chance at the victim's first shot that makes a loss a choke. */
  chokeP: 0.6,
  /** Blind at any point this recently. */
  blindMs: 1000,
  /** Flashes that never reached this many seconds of blindness are ignored. */
  blindMinPeak: 0.5,
  /** Burn or HE damage this recently. */
  utilityMs: 2000,
  /** HE damage at least this. */
  heMin: 20,
  /** The killer entered the victim's line of sight this many times in the last 8 s ... */
  jiggleAppearances: 3,
  /** ... while the victim stayed within this many units of where they died. */
  holdSpread: 96,
  /** Under this HP when the fight started counts as damaged. */
  damagedHp: 70,
  /** ... and with the killer hurt too, at least this many HP below them. */
  damagedGap: 30,
  /** Other enemies on the victim costing them this many log-odds (model's crowd term). */
  crowdEdge: 0.2,
  /** Weapon terms of the duel model favouring the killer by this many log-odds. */
  gunEdge: 0.4,
  /** Range curve of the duel model favouring the killer by this many log-odds. */
  rangeEdge: 0.3,
  /** This many of the first 4 bullets inaccurate (or the first one). */
  inaccOfN: 3,
  /** Trade: teammate died this recently ... */
  tradeMs: 5000,
  /** ... this close to the trader. */
  tradeRadius: 800,
  /** Any death after the round is decided counts as a bad save, not only after the explosion. */
  badSaveAfterDecided: true
});

/**
 * Stored order of a kill's facts. Append only, never reorder: the stats index
 * keeps these as packed arrays, like AIM_MOTION_FIELDS.
 *
 * Victim = V, killer = K. Times are milliseconds before the death unless named
 * otherwise; null means "did not happen" or "could not be measured".
 */
export const KILL_FACT_FIELDS = Object.freeze([
  'kind', // KIND
  'flags', // FLAG bits
  'geo', // 1 when sight lines were measured against the map, 0 when unknown
  'dist', // units between the two at the kill
  'vGun', // V's active weapon at death
  'kGun', // the kill's weapon
  'seeMs', // K came on V's screen (last continuous run)
  'seenMs', // V came on K's screen
  'k1Ms', // K's first shot at V in the fight
  'v1Ms', // V's first shot at K in the fight
  'vSilentMs', // K in a clear line within 25 degrees of V's crosshair this long before V fired at K (or died)
  'vReactMs', // V's first shot at K after K came on screen
  'kReactMs', // K's first shot at V after V came on screen
  'offK1', // V's crosshair off K at K's first shot, degrees
  'offSee', // V's crosshair off K when K came on screen
  'minOff', // V's closest crosshair to K over the fight
  'offKV1', // K's crosshair off V at V's first shot (or when V saw K)
  'vShots', // V's shots at K in the fight
  'vHits', // V's hits on K in the fight
  'vInacc1', // V's first bullet inaccurate (1/0)
  'vInacc4', // inaccurate among V's first four bullets
  'vInaccN', // how many first bullets there were (0-4)
  'vSpeed1', // V's speed at the first bullet
  'flick', // 0 fine or n/a, 1 overflick, 2 underflick, 3 did not flick
  'kInacc1', // K's first bullet inaccurate (1/0)
  'pSee', // V's duel win chance when the fight opened
  'pV1', // at V's first shot
  'pK1', // at K's first shot
  'tWeapon', // duel model V-minus-K log-odds by term group, when the fight opened
  'tRange',
  'tCross',
  'tMove',
  'tHealth',
  'tFlash',
  'tReload',
  'tStance',
  'tCrowd', // other enemies on either player
  'vHp0', // HP when the fight opened
  'kHp0',
  'vBlindMs', // V last blind this long before death (0 = blind at death)
  'vFlashPeak', // seconds of blindness at the peak of that flash
  'kBlindMs',
  'vBurnMs', // V last took fire damage this long before death
  'vHeDmg', // biggest HE hit on V in the last 5 s
  'vHeMs', // and how long before death
  'kBurnMs',
  'kHeDmg',
  'kHeMs',
  'vReload', // V reloading (estimate) at K's first shot or death
  'kReload', // K reloading (estimate) at V's first shot
  'vNoGun', // V held a knife, grenade or the bomb when the fight opened or at K's first shot
  'kScoped', // K scoped from before V came on screen until the kill
  'kShotsBefore', // K's shots at V before the kill shot
  'kSpeed', // K's speed at the kill shot
  'appear', // times K entered V's line of sight in the last 8 s
  'vSpread', // V's furthest position from where they died during those appearances
  'vThreats', // other enemies with V on screen at K's first shot
  'kThreats', // other enemies with K on screen at V's first shot
  'vCommitted', // V's crosshair was closer to one of those other enemies than to K
  'tradeMs', // V killed a teammate of K this long before dying (K's trade)
  'tradeDist', // distance from K to that teammate when they died
  'deathTradedMs', // a teammate of V killed K this long after V died
  'vArmor', // V had armor at death
  'vPrimary', // V carried a primary gun at some point in the last 20 s
  'flashBy', // who threw V's flash: 0 unknown, 1 K, 2 K's teammate, 3 V's own team
  'smokeGap', // through-smoke kills: units from the kill line to the nearest smoke centre (null: none found)
  'kSilentMs', // the killer's vSilentMs: V in K's sights until K fired. Calibrates the focus clock
  'vSpotted' // of the other enemies watching V, how many V had on screen (fight open or K's first shot)
]);

/** Decimal places kept per field when packing. Missing = whole numbers. */
const PRECISION = {
  offK1: 1,
  offSee: 1,
  minOff: 1,
  offKV1: 1,
  pSee: 2,
  pV1: 2,
  pK1: 2,
  tWeapon: 2,
  tRange: 2,
  tCross: 2,
  tMove: 2,
  tHealth: 2,
  tFlash: 2,
  tReload: 2,
  tStance: 2,
  tCrowd: 2,
  vFlashPeak: 2
};

const STRING_FIELDS = new Set(['vGun', 'kGun']);

const known = (x) => typeof x === 'number' && Number.isFinite(x);

/** Facts object -> packed array in KILL_FACT_FIELDS order. */
export function packKillFacts(f) {
  return KILL_FACT_FIELDS.map((k) => {
    const v = f?.[k];
    if (STRING_FIELDS.has(k)) return v ? String(v) : '';
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (!known(v)) return null;
    const p = PRECISION[k] ?? 0;
    const m = 10 ** p;
    return Math.round(v * m) / m;
  });
}

/** Packed array -> facts object. Fields an older array lacks read as null. */
export function unpackKillFacts(arr) {
  const out = {};
  KILL_FACT_FIELDS.forEach((k, i) => {
    const v = Array.isArray(arr) ? arr[i] : undefined;
    out[k] = v === undefined ? (STRING_FIELDS.has(k) ? '' : null) : v;
  });
  return out;
}

/** Weapon classes the Inaccurate rule applies to: rifles, the AWP, pistols but the Tec-9. */
function inaccuracyApplies(weapon) {
  const info = weaponInfo(weapon);
  if (info.id === 'awp') return true;
  if (info.category === 'rifle') return true;
  return info.category === 'pistol' && info.id !== 'tec9';
}

/** Gun classes a clean duel can be fought between. No snipers, no knives. */
const CLEAN_CLASSES = new Set(['rifle', 'smg', 'pistol', 'shotgun', 'lmg']);

/**
 * What was against one side of the fight. Each entry is a debuff name, so the
 * hover text can say which ones, not only how many.
 *
 * @param {object} f facts
 * @param {'v'|'k'} side
 * @param {typeof RULES} R
 */
export function debuffsOf(f, side, R = RULES) {
  const out = [];
  const blindMs = f[`${side}BlindMs`];
  const blindPeak = side === 'v' ? f.vFlashPeak : null;
  if (known(blindMs) && blindMs <= R.blindMs && (!known(blindPeak) || blindPeak >= R.blindMinPeak)) {
    out.push('flashed');
  }
  const burnMs = f[`${side}BurnMs`];
  const heMs = f[`${side}HeMs`];
  const heDmg = f[`${side}HeDmg`];
  if ((known(burnMs) && burnMs <= R.utilityMs) || (known(heMs) && heMs <= R.utilityMs && heDmg >= R.heMin)) {
    out.push('utility');
  }
  if (f[`${side}Reload`] === 1) out.push('reloading');
  // Same weapons as the Inaccurate reason: a running SMG or Tec-9 is how those
  // guns are played, not a handicap. Only the victim's first four bullets are
  // measured; the killer's first one stands in for theirs.
  if (inaccuracyApplies(f[`${side}Gun`])) {
    const bad = side === 'v' ? f.vInacc1 === 1 || (known(f.vInacc4) && f.vInacc4 >= R.inaccOfN) : f.kInacc1 === 1;
    if (bad) out.push('inaccurate');
  }
  const hp = f[`${side}Hp0`];
  if (known(hp) && hp < R.damagedHp) out.push('damaged');
  const threats = f[`${side}Threats`];
  if (known(threats) && threats >= 1) out.push('outnumbered');
  // Crosshair more than a ready aim away from the other player when they
  // opened fire. Past 45 degrees on the victim's side that is Caught by
  // surprise; on the killer's side it is what makes a victim who shot first
  // and still died a choke, not a clean loss.
  const off = side === 'v' ? f.offK1 : f.offKV1;
  if (known(off) && off > R.readyDeg) out.push('unaimed');
  // A knife against a gun.
  if (side === 'k' && f.kind === KIND.melee) out.push('knife');
  return out;
}

/**
 * @typedef {object} KillClass
 * @property {number} mask      bit per DEATH_REASONS index that matched
 * @property {number} unknown   bit per reason that could not be judged
 * @property {string} primary   death reason id (victim side)
 * @property {number} primaryIndex
 * @property {string} killLabel the same event's label from the killer's side
 * @property {string} mech      mechanical-error kind, '' when not one
 * @property {number} overlays  OVERLAY_* bits
 * @property {string[]} vDebuffs
 * @property {string[]} kDebuffs
 */

/**
 * Classify one kill from its facts.
 *
 * @param {object} f   facts (unpacked)
 * @param {typeof RULES} [R]
 * @returns {KillClass}
 */
export function classifyKill(f, R = RULES) {
  let mask = 0;
  let unknown = 0;
  const set = (id) => {
    mask |= 1 << REASON_INDEX[id];
  };
  const unk = (id) => {
    unknown |= 1 << REASON_INDEX[id];
  };

  const kind = f.kind;
  const flags = f.flags || 0;
  const gunFight = kind === KIND.gun;
  const enemyKill = kind === KIND.gun || kind === KIND.utility || kind === KIND.melee;
  const vDebuffs = debuffsOf(f, 'v', R);
  const kDebuffs = debuffsOf(f, 'k', R);

  let mech = '';
  let overlays = 0;
  let crowdOnly = false;
  if (known(f.tradeMs) && f.tradeMs <= R.tradeMs && known(f.tradeDist) && f.tradeDist <= R.tradeRadius) {
    overlays |= OVERLAY_TRADED;
  }
  if (known(f.deathTradedMs) && f.deathTradedMs <= R.tradeMs) overlays |= OVERLAY_DEATH_TRADED;

  if (kind === KIND.team) set('teamkill');
  // Fall damage, the player's own molotov or HE, the world.
  if (kind === KIND.world) set('suicide');

  // --- bomb, bad save ------------------------------------------------------
  if (kind === KIND.bomb) set('bomb');
  if (enemyKill && flags & FLAG.postRound) {
    const afterBlast = (flags & FLAG.afterExplosion) !== 0;
    if ((afterBlast || R.badSaveAfterDecided) && (f.vArmor === 1 || f.vPrimary === 1)) set('bomb');
  }

  if (enemyKill) {
    // A wallbang is always spam. Through a smoke is decided by where the kill
    // line ran: CS2's own flag also fires on the thin edge of a cloud, where
    // both players saw each other fine, and now and then is missing on a kill
    // through the middle of one. The flag stands alone only when no cloud was
    // found near the line. A knife kill inside a smoke is spam too.
    if (flags & FLAG.penetrated) set('spam');
    else if (kind === KIND.melee) {
      if (known(f.smokeGap) && f.smokeGap <= R.knifeSmoke) set('spam');
    } else if (known(f.smokeGap)) {
      if (f.smokeGap <= R.smokeCore) set('spam');
    } else if (flags & FLAG.throughSmoke) set('spam');

    const blindMs = f.vBlindMs;
    if (known(blindMs) && blindMs <= R.blindMs && (!known(f.vFlashPeak) || f.vFlashPeak >= R.blindMinPeak)) {
      set('blind');
    }

    if (f.vNoGun === 1) set('noweapon');
    if (f.vReload === 1) set('reload');

    // --- AWP hold --------------------------------------------------------
    if (bareWeapon(f.kGun) === 'awp') {
      if (f.kScoped === null) unk('awphold');
      else if (
        f.kScoped === 1 &&
        f.kShotsBefore === 0 &&
        (!known(f.kSpeed) || f.kSpeed <= accurateSpeed('awp', true))
      ) {
        set('awphold');
      }
    }

    // --- utility and jiggles --------------------------------------------
    const burned = known(f.vBurnMs) && f.vBurnMs <= R.utilityMs;
    const heHit = known(f.vHeMs) && f.vHeMs <= R.utilityMs && f.vHeDmg >= R.heMin;
    if (burned || heHit) set('utility');
    else if (known(f.appear) && known(f.vSpread)) {
      if (f.appear >= R.jiggleAppearances && f.vSpread <= R.holdSpread) set('utility');
    } else if (gunFight) unk('utility');
  }

  if (gunFight || kind === KIND.melee) {
    // --- crossfire --------------------------------------------------------
    // A second enemy watching the victim, and the victim aimed at him or had
    // him on screen: two fights at once, the crosshair and the attention
    // split. Ahead of everything below. A second enemy the victim never saw:
    // crossfire only when nothing else explains the death, and only when the
    // duel model says that second gun really cost the fight something.
    if (!known(f.vThreats)) unk('crossfire');
    else if (f.vThreats >= 1 && (f.vCommitted === 1 || (known(f.vSpotted) && f.vSpotted >= 1))) set('crossfire');
    else if (f.vThreats >= 1 && known(f.tCrowd) && f.tCrowd <= -R.crowdEdge) crowdOnly = true;

    // --- surprise ---------------------------------------------------------
    // Judged when the killer opened fire: a victim who turned toward the
    // shots afterwards was still caught by surprise. A knife has no first
    // shot, so there the closest the crosshair ever got stands in.
    const off = known(f.offK1) ? f.offK1 : f.minOff;
    if (!known(off)) unk('surprise');
    else if (off > R.surpriseDeg) set('surprise');
  }

  // A knife kill outside a smoke is judged like a gunfight: the victim with a
  // gun who let a knife reach them choked, reloaded, looked away or whiffed.
  if (gunFight || kind === KIND.melee) {
    const surprised = (mask & (1 << REASON_INDEX.surprise)) !== 0;

    // --- inaccurate -------------------------------------------------------
    if (inaccuracyApplies(f.vGun) && known(f.vInaccN) && f.vInaccN > 0) {
      if (f.vInacc1 === 1 || f.vInacc4 >= R.inaccOfN) set('inaccurate');
    }

    // --- choke: shot first, was ahead, still died ---------------------------
    // "The enemy had more against them" alone is not enough: an enemy with a
    // teammate of yours watching him is "more debuffed" and can still be a
    // 15% fight for you. Either way the fight has to have been yours to win.
    if (known(f.v1Ms) && known(f.k1Ms) && f.v1Ms > f.k1Ms) {
      const ahead = known(f.pV1) && f.pV1 >= R.chokeP && kDebuffs.length >= 1;
      const moreDebuffed = kDebuffs.length > vDebuffs.length && (!known(f.pV1) || f.pV1 >= R.decentP);
      if (ahead || moreDebuffed) set('choke');
    } else if (known(f.v1Ms) && !known(f.k1Ms)) {
      unk('choke');
    }

    // --- focus ------------------------------------------------------------
    // 500 ms on the radar's sight-line clock is not 500 ms of real exposure:
    // the killers on the sample demos read a 516 ms median on the same clock,
    // so the time alone calls half of the winners unfocused as well. The
    // victim also has to have lost the race to the trigger: slower to fire
    // than the killer was, measured the same way.
    if (!surprised) {
      const lostRace = !known(f.kSilentMs) || f.vSilentMs > f.kSilentMs;
      const slow = known(f.vSilentMs) && f.vSilentMs >= R.focusMs && lostRace;
      const far = known(f.offK1) && f.offK1 > R.readyDeg;
      if (slow || far) set('focus');
      else if (!known(f.vSilentMs) && !known(f.offK1)) unk('focus');
    }

    // --- mechanical -------------------------------------------------------
    if (!known(f.pSee)) unk('mechanical');
    else if (f.pSee >= R.decentP) {
      const whiff =
        (f.vShots >= 3 && f.vHits === 0) ||
        (f.vShots >= 4 && (f.vShots - f.vHits) / f.vShots >= 0.66);
      const slowReact =
        known(f.vReactMs) &&
        f.vReactMs >= R.slowMs &&
        f.vReactMs < R.focusMs &&
        (!known(f.kReactMs) || f.vReactMs > f.kReactMs);
      if (f.flick === 1) mech = 'overflick';
      else if (f.flick === 2) mech = 'underflick';
      else if (f.flick === 3) mech = 'noflick';
      else if (whiff) mech = 'whiff';
      else if (slowReact) mech = 'slow';
      if (mech) set('mechanical');
    }

    // --- damaged going in -------------------------------------------------
    // Both hurt still counts when the victim was far lower: 16 HP into a
    // killer on 60 is a damaged fight, 50 into 45 is not.
    if (known(f.vHp0) && f.vHp0 < R.damagedHp) {
      const kHurt = known(f.kHp0) && f.kHp0 < R.damagedHp;
      if (!kHurt || f.kHp0 - f.vHp0 >= R.damagedGap) set('damaged');
    }

    // --- the matchup: only in an otherwise clean gunfight --------------------
    // Judged on the victim's side only. Whatever the killer had against him
    // (a flash, a running shot, a second gun on him, his crosshair elsewhere)
    // matters when the victim shot first, and then it is a choke above. A
    // victim who was ready, had nothing against them and did nothing wrong
    // lost a clean duel; one with the worse gun lost on the gun.
    const vReady = known(f.offK1) ? f.offK1 <= R.readyDeg : known(f.offSee) && f.offSee <= R.readyDeg;
    const vClean = vDebuffs.length === 0 && vReady;
    if (gunFight && vClean) {
      const worseTier = weaponTier(f.vGun) < weaponTier(f.kGun);
      if (!known(f.tWeapon) && !worseTier) unk('gun');
      else if (worseTier || f.tWeapon <= -R.gunEdge) set('gun');
      if (!known(f.tRange)) unk('range');
      else if (f.tRange <= -R.rangeEdge) set('range');
      const vCat = weaponInfo(f.vGun).category;
      const kCat = weaponInfo(f.kGun).category;
      if (vCat === kCat && CLEAN_CLASSES.has(vCat)) set('clean');
    }
  }

  if (crowdOnly && mask === 0) set('crossfire');

  let primaryIndex = DEATH_REASONS.length - 1;
  for (let i = 0; i < DEATH_REASONS.length - 1; i++) {
    if (mask & (1 << i)) {
      primaryIndex = i;
      break;
    }
  }
  if (primaryIndex === DEATH_REASONS.length - 1) mask |= 1 << primaryIndex;
  // Unknown never shadows a reason that did match.
  unknown &= ~mask;

  const reason = DEATH_REASONS[primaryIndex];
  return {
    mask,
    unknown,
    primary: reason.id,
    primaryIndex,
    killLabel: reason.kill,
    mech,
    overlays,
    vDebuffs,
    kDebuffs
  };
}

/** Reason ids whose bits are set in a mask, in priority order. */
export function reasonsIn(mask) {
  return DEATH_REASONS.filter((_, i) => mask & (1 << i)).map((r) => r.id);
}

const s1 = (ms) => `${(ms / 1000).toFixed(ms < 1000 ? 2 : 1)} s`;
const deg = (d) => `${Math.round(d)} degrees`;
const pct = (p) => `${Math.round(p * 100)}%`;

/**
 * The facts behind a kill in plain lines, victim's side. For the viewer's hover
 * and for the dry run; never a verdict, only the numbers the rules read.
 *
 * @param {object} f
 * @returns {string[]}
 */
export function killFactLines(f) {
  const out = [];
  if (f.kind === KIND.team) return ['Killed by a teammate.'];
  if (f.kind === KIND.bomb) return ['Killed by the bomb.'];
  if (f.kind === KIND.world) return ['No enemy killer: fall damage, own grenade or the world.'];
  const flags = f.flags || 0;
  if (known(f.smokeGap)) out.push(`Kill line ${Math.round(f.smokeGap)} u from a smoke's centre.`);
  if (flags & FLAG.throughSmoke) out.push('CS2 flagged the kill through smoke.');
  if (flags & FLAG.penetrated) out.push('Killed through a wall.');
  if (flags & FLAG.postRound) out.push('Died after the round was decided.');
  if (known(f.seeMs)) {
    const fired = known(f.vReactMs)
      ? `first shot after ${s1(f.vReactMs)}`
      : known(f.vShots) && f.vShots > 0
        ? 'no shot after that (fired before it)'
        : 'never fired at them';
    out.push(`Killer on screen ${s1(f.seeMs)} before death, ${fired}.`);
  } else if (f.geo === 1) {
    out.push('Killer never came on screen.');
  }
  if (known(f.vSilentMs)) {
    const theirs = known(f.kSilentMs) ? ` (killer: ${s1(f.kSilentMs)})` : '';
    out.push(`Killer in a clear line near the crosshair ${s1(f.vSilentMs)} before firing at them${theirs}.`);
  }
  if (known(f.offK1)) out.push(`Crosshair ${deg(f.offK1)} off the killer at their first shot.`);
  if (known(f.minOff)) out.push(`Closest the crosshair got to the killer: ${deg(f.minOff)}.`);
  if (known(f.vShots) && f.vShots > 0) out.push(`${f.vShots} shots at the killer, ${f.vHits} hit.`);
  if (known(f.vInaccN) && f.vInaccN > 0) {
    out.push(`${f.vInacc4} of the first ${f.vInaccN} bullets inaccurate (first at ${Math.round(f.vSpeed1)} u/s).`);
  }
  if (f.flick) out.push(`First bullet: ${MECH_KINDS[f.flick] || 'missed'}.`);
  if (known(f.pSee)) out.push(`Duel win chance at contact ${pct(f.pSee)}${known(f.pV1) ? `, at own first shot ${pct(f.pV1)}` : ''}.`);
  if (known(f.vBlindMs)) out.push(`Blind ${f.vBlindMs === 0 ? 'at death' : `${s1(f.vBlindMs)} before death`} (peak ${f.vFlashPeak} s).`);
  if (known(f.vBurnMs)) out.push(`Burned ${s1(f.vBurnMs)} before death.`);
  if (known(f.vHeMs)) out.push(`HE for ${f.vHeDmg} ${s1(f.vHeMs)} before death.`);
  if (f.vReload === 1) out.push('Reloading (estimated from shots).');
  if (f.vNoGun === 1) out.push('Not holding a gun.');
  if (known(f.vThreats) && f.vThreats > 0) {
    const saw = f.vCommitted === 1 ? ', crosshair on them' : known(f.vSpotted) && f.vSpotted > 0 ? ', on screen' : ', never on screen';
    out.push(`${f.vThreats} other enemy watching${saw}.`);
  }
  if (known(f.appear) && f.appear > 1) out.push(`Killer appeared ${f.appear} times in 8 s (moved ${Math.round(f.vSpread)} u).`);
  if (known(f.vHp0) && f.vHp0 < 100) out.push(`Started the fight on ${f.vHp0} HP.`);
  if (known(f.tWeapon) || known(f.tRange)) {
    out.push(`Model: weapon ${signed(f.tWeapon)}, range ${signed(f.tRange)} log-odds for the victim.`);
  }
  return out;
}

function signed(x) {
  if (!known(x)) return 'n/a';
  return `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;
}
