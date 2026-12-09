// ---------------------------------------------------------------------------
// src/cs3d/deathCam.js
// Where the camera goes when you die: out of your eyes and back from your
// body, turning to face whoever shot you, as the game's death camera does.
//
// Pure: it answers "what is the camera looking from and at, t seconds after
// the death". The caller pulls the camera back from `focus` by `dist` along
// the look (thirdPerson.js stops it at walls).
//
// Scene space (y up); yaw and pitch are three's camera angles (YXZ): the look
// direction at yaw 0 is −z, a positive yaw turns left, a negative pitch looks
// down.
// ---------------------------------------------------------------------------

/** Units behind the body, how far the look point sinks, and the seconds each takes. */
export const DEATH_CAM = {
  back: 104,
  /** The look point drops from the eyes toward the body on the floor. */
  sink: 38,
  /** Radians the view tips down onto the body. */
  tilt: 0.3,
  /** Seconds to pull back and sink. */
  ease: 0.45,
  /** Seconds to turn toward the killer. */
  turn: 0.6
};

const easeOut = (x) => 1 - (1 - x) ** 3;
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** Shortest way round from angle a to b, radians. */
export function turnTo(a, b) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/** The camera yaw that looks from `from` toward `to` (scene space), or null when they are one point. */
export function yawToward(from, to) {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  if (Math.hypot(dx, dz) < 1e-3) return null;
  return Math.atan2(-dx, -dz);
}

/**
 * @param {number} t  seconds since the death
 * @param {object} death
 * @param {{x:number,y:number,z:number}} death.eye  where your eyes were
 * @param {number} death.yaw     the way you were looking (camera yaw)
 * @param {number} [death.pitch]
 * @param {{x:number,y:number,z:number}|null} [death.killer]  where the shot came from
 * @param {object} [out]
 * @returns {{ focus: {x:number,y:number,z:number}, yaw: number, pitch: number, dist: number }}
 */
export function deathCamPose(t, death, out = { focus: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, dist: 0 }) {
  const k = easeOut(clamp01(t / DEATH_CAM.ease));
  out.focus.x = death.eye.x;
  out.focus.y = death.eye.y - DEATH_CAM.sink * k;
  out.focus.z = death.eye.z;
  const toward = death.killer ? yawToward(death.eye, death.killer) : null;
  const turned = toward == null ? 0 : turnTo(death.yaw, toward) * easeOut(clamp01(t / DEATH_CAM.turn));
  out.yaw = death.yaw + turned;
  const from = Number.isFinite(death.pitch) ? death.pitch : 0;
  out.pitch = from + (-DEATH_CAM.tilt - from) * k;
  out.dist = DEATH_CAM.back * k;
  return out;
}
