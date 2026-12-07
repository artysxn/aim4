// ---------------------------------------------------------------------------
// demoparser/economy.js
// Turns a team's freezetime loadout into the single digit the round name
// carries. The buckets come from the naming scheme:
//
//   0 pistol   1 eco   2 half buy   3 force buy   4 full buy
//   5 full buy + AWP  (legacy filename encoding; UI treats 5 as Full buy
//                      and exposes Has AWP as a separate filter)
//   6 hero            one or two players on an AWP, AK or M4, everyone
//                     else on pistols
//
// Thresholds are heuristics over team equipment value, so they live here on
// their own rather than being scattered through an adapter. Tune this file
// and every future round picks up the change; already-parsed rounds keep the
// digit they were named with.
// ---------------------------------------------------------------------------

/** Equipment value, summed across the five players of one side. */
export const THRESHOLDS = {
  /** Below this a side has effectively bought nothing. */
  eco: 5000,
  /** Below this it is a partial buy: some rifles, little armor or utility. */
  half: 10000,
  /** Below this it is a force: most of the money spent, not enough for a real buy. */
  force: 18000
};

const AWP_WEAPONS = new Set(['awp', 'weapon_awp']);

/** The guns a hero buy is built around. */
const HERO_GUNS = new Set(['awp', 'ak47', 'm4a1', 'm4a1_silencer']);

const PISTOLS = new Set([
  'glock',
  'usp_silencer',
  'hkp2000',
  'p250',
  'fiveseven',
  'tec9',
  'cz75a',
  'deagle',
  'revolver',
  'elite'
]);

function bare(name) {
  return String(name || '').replace(/^weapon_/, '').toLowerCase();
}

export function hasAwp(loadouts) {
  return loadouts.some((items) => (items || []).some((w) => AWP_WEAPONS.has(bare(w))));
}

/** True when nobody on the side carries anything better than a pistol. */
export function pistolsOnly(loadouts) {
  return loadouts.every((items) =>
    (items || []).every((w) => {
      const b = bare(w);
      return PISTOLS.has(b) || b === 'knife' || b.startsWith('knife') || isUtility(b) || b === 'c4';
    })
  );
}

function isUtility(b) {
  return (
    b === 'flashbang' ||
    b === 'smokegrenade' ||
    b === 'hegrenade' ||
    b === 'molotov' ||
    b === 'incgrenade' ||
    b === 'decoy' ||
    b === 'taser'
  );
}

/**
 * A hero buy: one or two players hold an AWP, AK or M4 and the rest hold
 * nothing better than a pistol. Needs all five loadouts to say so.
 */
export function isHeroBuy(loadouts) {
  if (!Array.isArray(loadouts) || loadouts.length < 5) return false;
  let heroes = 0;
  for (const items of loadouts) {
    const guns = (items || []).map(bare);
    if (guns.some((b) => HERO_GUNS.has(b))) heroes += 1;
    else if (!pistolsOnly([items])) return false;
  }
  return heroes >= 1 && heroes <= 2;
}

/**
 * Classify one side's buy.
 *
 * @param {object} side
 * @param {number} side.equipValue    team equipment value at freezetime end
 * @param {number} side.money         team cash still banked at freezetime end
 * @param {string[][]} side.loadouts  each player's inventory
 * @param {boolean} side.isPistolRound  regulation pistol (r1 / post-halftime only)
 * @returns {number} 0-6
 */
export function classifyEconomy(side) {
  const { equipValue = 0, money = 0, loadouts = [], isPistolRound = false } = side;

  // Regulation pistols are a fact about the round, not the buy: they outrank
  // every value-based bucket even when a side saved into an armor-heavy buy.
  // Overtime openers are not forced here — see isPistolRoundNumber.
  if (isPistolRound) return 0;

  // Read from the guns, not the value: two rifles and three pistols can cost
  // as much as a half buy and as little as a force.
  if (isHeroBuy(loadouts)) return 6;

  if (hasAwp(loadouts) && equipValue >= THRESHOLDS.force) return 5;
  if (equipValue >= THRESHOLDS.force) return 4;
  if (equipValue < THRESHOLDS.eco || pistolsOnly(loadouts)) return 1;

  // Between a real buy and an eco. A side that emptied its wallet to get here
  // forced; a side sitting on savings deliberately bought half.
  if (equipValue >= THRESHOLDS.half) return money < 4000 ? 3 : 2;
  return money < 3000 ? 3 : 2;
}

/**
 * Regulation pistol rounds only: round 1 and the first round after halftime.
 *
 * Overtime half-openers (25, 28, … in MR12) are not pistols for buy tagging —
 * CS2 OT starts each half with $10k, so those rounds are classified from
 * equipment value like any other buy round.
 */
export function isPistolRoundNumber(round, roundsPerHalf = 12) {
  if (round === 1) return true;
  if (round === roundsPerHalf + 1) return true;
  return false;
}
