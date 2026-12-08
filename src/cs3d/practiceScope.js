// ---------------------------------------------------------------------------
// src/cs3d/practiceScope.js
// A scoped weapon in the player's own hands in Map Practice: which zoom level
// it is on, the field of view easing to it, the sniper that drops out of its
// scope after a shot and comes back once the bolt is home, and the three
// things a zoom changes besides the picture (how fast you move, how fast the
// mouse turns you, and which of the weapon's two accuracy tables a shot uses).
//
// The replay viewer only ever reads a recorded FLAG_SCOPED (scopeView.js); a
// live player needs the state machine behind that flag, which is this. Pure:
// it is handed the weapon pack's row and a clock, and tested without a page.
//
// Everything comes from weapons.vdata through the weapon pack, except the
// scoped run speed, which the pack does not carry yet (it keeps only the first
// value of `m_flMaxSpeed`): SCOPED_MAX_SPEED is the second value, copied from
// the same table (server/data/cs3d/raw/weapons/weapons.vdata.txt).
//
//   AWP     levels 40 and 10 deg, unscoped by a shot, 200 -> 100 u/s
//   SSG 08  40 and 15, unscoped by a shot, 230 both
//   SCAR-20 / G3SG1  40 and 15, stay scoped, 215 -> 120
//   AUG / SG 553     one level, 45, stay scoped, 220 / 210 -> 150, gun stays up
// ---------------------------------------------------------------------------

/** weapons.vdata `m_flMaxSpeed[1]`: run speed while zoomed. */
export const SCOPED_MAX_SPEED = Object.freeze({
  awp: 100,
  ssg08: 230,
  scar20: 120,
  g3sg1: 120,
  aug: 150,
  sg556: 150
});

/** Every zoom FOV in the game data is relative to this horizontal FOV. */
export const BASE_HFOV = 90;

/**
 * Seconds before another right click is taken. CS2's weapon base sets the
 * next secondary attack this far out after a zoom change, which is what stops
 * a held or bounced click from skipping a level.
 */
export const ZOOM_REPEAT = 0.3;

/**
 * The zoom levels this weapon really has, as FOVs in degrees (relative to 90).
 * An AUG's table names a second level of 90, which is no zoom at all.
 *
 * @param {object|null} stats  the weapon pack's row
 * @returns {number[]}
 */
export function zoomFovs(stats) {
  if (!stats || stats.melee || stats.grenade) return [];
  const n = Math.max(0, Math.trunc(Number(stats.zoomLevels) || 0));
  const list = Array.isArray(stats.zoomFov) ? stats.zoomFov : [];
  const out = [];
  for (let i = 0; i < n && i < list.length; i++) {
    const f = Number(list[i]);
    if (f > 0 && f < BASE_HFOV) out.push(f);
  }
  return out;
}

/** Seconds the view takes to reach a level (0 = back to the hip): `m_flZoomTime0..2`. */
export function zoomTime(stats, level) {
  const t = Array.isArray(stats?.zoomTime) ? Number(stats.zoomTime[level]) : NaN;
  return t > 0 ? t : 0.05;
}

export function createScope() {
  return {
    /** 0 at the hip, 1 or 2 zoomed. */
    level: 0,
    /** The view's FOV as a share of the hip FOV, eased toward `target`. */
    ratio: 1,
    target: 1,
    /** Share per second `ratio` moves at, set at each change so it lands on time. */
    rate: 0,
    /** Clock time before which a right click is ignored. */
    nextZoomAt: 0,
    /** A shot dropped the scope; at `resumeAt` it comes back to `resumeLevel`. */
    resumeLevel: 0,
    resumeAt: 0,
    /** The weapon the state belongs to. */
    weapon: ''
  };
}

function setLevel(scope, stats, level) {
  const fovs = zoomFovs(stats);
  const next = Math.max(0, Math.min(fovs.length, level));
  scope.level = next;
  scope.target = next > 0 ? fovs[next - 1] / BASE_HFOV : 1;
  const time = zoomTime(stats, next);
  scope.rate = Math.abs(scope.target - scope.ratio) / Math.max(1e-3, time);
}

/**
 * Back to the hip at once: a new weapon, a reload, death, leaving first person.
 * Nothing is resumed afterwards.
 */
export function dropScope(scope, weapon = '') {
  scope.level = 0;
  scope.ratio = 1;
  scope.target = 1;
  scope.rate = 0;
  scope.resumeLevel = 0;
  scope.resumeAt = 0;
  scope.nextZoomAt = 0;
  scope.weapon = weapon;
}

/**
 * Right click: hip -> 1 -> 2 -> hip (or hip -> 1 -> hip with one level).
 *
 * @param {number} now  seconds
 * @param {number} [nextAttack]  the weapon's next shot time. A shot sets the
 *   game's primary and secondary attack timers together, and so does a draw,
 *   so a zoom waits for the bolt, the cycle and the deploy alike
 * @returns {null | { from: number, to: number }}  what changed, or null
 */
export function cycleScope(scope, stats, now, nextAttack = 0) {
  const fovs = zoomFovs(stats);
  if (!fovs.length) return null;
  if (now < scope.nextZoomAt) return null;
  if (scope.resumeAt > 0 && now < scope.resumeAt) return null;
  if (now < nextAttack) return null;
  const from = scope.level;
  const to = (from + 1) % (fovs.length + 1);
  scope.resumeLevel = 0;
  scope.resumeAt = 0;
  scope.nextZoomAt = now + ZOOM_REPEAT;
  setLevel(scope, stats, to);
  return { from, to };
}

/**
 * The trigger was pulled while scoped. A bolt-action rifle drops its scope
 * for the bolt and takes it back when the next shot is ready (`resumeAt`, the
 * weapon's next attack time); the semi-automatic snipers and the rifles with
 * a sight stay where they are.
 *
 * @returns {boolean} whether the scope came down
 */
export function scopeAfterShot(scope, stats, nextAttack) {
  if (scope.level === 0 || !stats?.unzoomAfterShot) return false;
  scope.resumeLevel = scope.level;
  scope.resumeAt = Number.isFinite(nextAttack) ? nextAttack : 0;
  setLevel(scope, stats, 0);
  // Unzooming after a shot is instant in the game: the bolt clip starts with
  // the rifle already down from the eye.
  scope.ratio = 1;
  return true;
}

/**
 * Once per frame: ease the FOV and bring a dropped scope back when its bolt
 * is home.
 *
 * @param {number} dt   seconds since the last frame
 * @param {number} now  seconds, the same clock as cycleScope
 * @returns {boolean} whether a dropped scope came back this frame
 */
export function stepScope(scope, stats, dt, now) {
  let resumed = false;
  if (scope.resumeAt > 0 && now >= scope.resumeAt) {
    const level = scope.resumeLevel;
    scope.resumeAt = 0;
    scope.resumeLevel = 0;
    if (level > 0) {
      setLevel(scope, stats, level);
      resumed = true;
    }
  }
  if (dt > 0 && scope.ratio !== scope.target) {
    const step = scope.rate * dt;
    scope.ratio =
      scope.target > scope.ratio ? Math.min(scope.target, scope.ratio + step) : Math.max(scope.target, scope.ratio - step);
  }
  return resumed;
}

/** The horizontal FOV to draw with, from the player's own hip FOV. */
export function scopedHFov(hipHFov, scope) {
  return hipHFov * (scope.ratio > 0 ? scope.ratio : 1);
}

/**
 * How much slower the mouse turns while zoomed (zoom_sensitivity_ratio 1):
 * the zoomed FOV over 90, the same rule as the aim trainer's sniper.
 */
export function scopeLookScale(scope, stats) {
  if (scope.level === 0) return 1;
  const fovs = zoomFovs(stats);
  const f = fovs[scope.level - 1];
  return f > 0 ? f / BASE_HFOV : 1;
}

/** Which accuracy table a shot reads: 1 (the weapon's alternate mode) while zoomed. */
export function accuracyMode(scope) {
  return scope.level > 0 ? 1 : 0;
}

/** Whether the screen is the black mask with a lens, and the gun is put away. */
export function lensUp(scope, stats) {
  return scope.level > 0 && Boolean(stats?.hideViewModelWhenZoomed);
}

/** Run speed while zoomed, or null when the zoom does not change it. */
export function scopedSpeed(scope, weapon) {
  if (scope.level === 0) return null;
  const v = SCOPED_MAX_SPEED[String(weapon || '').replace(/^weapon_/, '')];
  return Number.isFinite(v) ? v : null;
}

/**
 * How soft the lens's hairlines are, in pixels, from the cone the next shot
 * would be drawn from (radians, the accuracy model's units). Same curve as the
 * aim trainer's crosshair: sharp standing still, a blur on the move.
 */
export function lensBlur(inaccuracy) {
  const deg = (Math.atan(Math.max(0, Number(inaccuracy) || 0)) * 180) / Math.PI;
  return Math.max(0, Math.min(10, (deg - 0.05) * 3.2));
}
