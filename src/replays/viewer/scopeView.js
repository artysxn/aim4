// ---------------------------------------------------------------------------
// replays/viewer/scopeView.js
// What a scoped player sees in the 3D viewer's first-person camera.
//
// A demo stores one fact about it: FLAG_SCOPED on the tick. This turns that,
// plus the weapon in hand, into the three things the view needs: how far the
// field of view closes, whether a lens goes over the screen, and how fast the
// change happens. Pure, so it is tested without a renderer.
//
// Two kinds of scope exist in the game and they look nothing alike:
//
//   AWP, SSG 08, SCAR-20, G3SG1   the screen becomes a black mask with a round
//                                 lens and two hairlines, the gun is not drawn
//   AUG, SG 553                   the view only closes in; the gun stays up
//
// The numbers come from the weapon pack (weapons.vdata: m_nZoomFOV1,
// m_flZoomTime1, m_bHideViewModelWhenZoomed) when it is loaded, and from the
// same values written out below when it is not.
//
// What the tick does NOT say is which of a sniper's two zoom levels is in use.
// The first is assumed. A player who double-zoomed is shown at the first
// level, which is the right picture for most scoped time and wrong for a long
// hold. The demo does record each zoom (the weapon_zoom event); it is not
// stored today, and storing it changes what a parse produces.
// ---------------------------------------------------------------------------

import { bareWeapon } from './equipmentIcons.js';

/** weapons.vdata, first zoom level. Used until the weapon pack has loaded. */
const KNOWN_SCOPES = {
  awp: { fov: 40, lens: true, time: 0.05 },
  ssg08: { fov: 40, lens: true, time: 0.05 },
  scar20: { fov: 40, lens: true, time: 0.05 },
  g3sg1: { fov: 40, lens: true, time: 0.05 },
  aug: { fov: 45, lens: false, time: 0.1 },
  sg556: { fov: 45, lens: false, time: 0.1 }
};

/** The field of view every zoom FOV in the game data is relative to. */
const BASE_HFOV = 90;

/**
 * Shortest a zoom is shown taking. The game's 0.05 s is three frames at 60 Hz:
 * true, and it reads as a cut. A little longer reads as the scope coming up.
 */
const MIN_ZOOM_SECONDS = 0.09;

/** Zoom fraction past which the lens is drawn and the gun is not. */
export const LENS_AT = 0.55;

/**
 * How this weapon scopes, or null when it has no scope.
 *
 * @param {string} weapon  the tick dictionary's name for it
 * @param {object|null} [stats]  the weapon pack's entry, when loaded
 * @returns {{ fov: number, lens: boolean, time: number } | null}
 */
export function scopeSpec(weapon, stats = null) {
  const fov = Number(stats?.zoomFov?.[0]);
  if (stats && stats.zoomLevels > 0 && fov > 0 && fov < BASE_HFOV) {
    return {
      fov,
      lens: Boolean(stats.hideViewModelWhenZoomed),
      time: Number(stats.zoomTime?.[1]) || 0.05
    };
  }
  return KNOWN_SCOPES[bareWeapon(weapon)] || null;
}

/**
 * Move the zoom fraction toward its target.
 *
 * @param {number} amount  0 (hip) to 1 (fully zoomed), where it is now
 * @param {0|1} target
 * @param {number} dt      seconds since the last frame
 * @param {number} [time]  the weapon's zoom time
 */
export function stepScope(amount, target, dt, time = 0.05) {
  if (!(dt > 0)) return amount;
  const step = dt / Math.max(MIN_ZOOM_SECONDS, time);
  return target > amount ? Math.min(target, amount + step) : Math.max(target, amount - step);
}

/**
 * The horizontal field of view to draw with.
 *
 * The viewer's own zoom (the wheel) and the scope multiply: a scope closes the
 * view to the same fraction of whatever it was, as it does in the game when
 * the base FOV is not 90.
 *
 * @param {number} hFov   the viewer's current horizontal FOV
 * @param {{ fov: number } | null} spec
 * @param {number} amount 0..1
 */
export function scopedHFov(hFov, spec, amount) {
  if (!spec || !(amount > 0)) return hFov;
  const zoomed = hFov * (spec.fov / BASE_HFOV);
  return hFov + (zoomed - hFov) * Math.min(1, amount);
}

/**
 * How soft the hairlines are, in pixels. A scoped rifle is only accurate
 * standing still, and the game shows that by blurring the lines on the move.
 *
 * @param {number} speed  horizontal speed, units per second
 */
export function scopeBlur(speed) {
  if (!(speed > 30)) return 0;
  return Math.min(6, (speed - 30) / 30);
}
