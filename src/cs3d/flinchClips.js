// ---------------------------------------------------------------------------
// src/cs3d/flinchClips.js
// Which of the game's hit reactions a bullet plays on a body.
//
// CS2 ships one flinch clip per place a bullet can land and per side it came
// from (animation/anims/world/shared/flinch_*, packed as the players pack's
// `flinch` set by scripts/cs3d-models.mjs). The game picks by the hitgroup and
// by `m_nRelativeDirectionOfLastInjury`: where the damage came from relative
// to the way the victim is facing, in four quarters.
//
//   flinch_head            shot from the front
//   flinch_head_left       from the victim's left
//   flinch_head_right      from the victim's right
//   flinch_head_rear       from behind
//   flinch_chest[_left|_right|_rear]
//   flinch_stomach[_rear]            (no side ones: the front one stands in)
//   flinch_arm_left / _right, flinch_leg_left / _right   (no direction)
//
// Each also comes as `_pistol` and `_knife`, the same reaction for those
// holds; the bare name is the rifle's.
// ---------------------------------------------------------------------------

const wrap180 = (a) => {
  let d = ((a + 180) % 360 + 360) % 360 - 180;
  if (d === -180) d = 180;
  return d;
};

/**
 * The quarter the damage came from, relative to where the body faces.
 *
 * @param {number} fromYaw  Source degrees: the direction from the body to the shooter
 * @param {number} viewYaw  Source degrees: the way the body faces
 * @returns {'front'|'left'|'right'|'rear'}
 */
export function hitSide(fromYaw, viewYaw) {
  if (!Number.isFinite(fromYaw) || !Number.isFinite(viewYaw)) return 'front';
  const rel = wrap180(fromYaw - viewYaw);
  if (Math.abs(rel) <= 45) return 'front';
  if (Math.abs(rel) >= 135) return 'rear';
  // Source yaw grows anticlockwise seen from above: positive is to the left.
  return rel > 0 ? 'left' : 'right';
}

const PART = {
  head: 'head',
  chest: 'chest',
  stomach: 'stomach',
  generic: 'chest',
  leftarm: 'arm_left',
  rightarm: 'arm_right',
  leftleg: 'leg_left',
  rightleg: 'leg_right'
};
const HOLD = { pistol: '_pistol', knife: '_knife' };

/**
 * The clip to play, or '' when the set has none that fits.
 *
 * @param {(name: string) => boolean} has  is this clip in the pack
 * @param {object} hit
 * @param {string} [hit.hitgroup]     'head' | 'chest' | 'stomach' | 'leftarm' | ...
 * @param {'front'|'left'|'right'|'rear'} [hit.side]
 * @param {string} [hit.weaponClass]  'rifle' | 'pistol' | 'knife' | ...
 */
export function flinchClipName(has, { hitgroup = 'chest', side = 'front', weaponClass = 'rifle' } = {}) {
  const part = PART[String(hitgroup || '').toLowerCase()] || PART.generic;
  const hold = HOLD[weaponClass] || '';
  const directional = part === 'head' || part === 'chest' || part === 'stomach';
  const dir = directional && side !== 'front' ? `_${side}` : '';
  // The exact one; then without the side (the stomach has only front and
  // rear); then the rifle's for a hold the pack lacks.
  for (const name of [`flinch_${part}${dir}${hold}`, `flinch_${part}${hold}`, `flinch_${part}${dir}`, `flinch_${part}`]) {
    if (has(name)) return name;
  }
  return '';
}
