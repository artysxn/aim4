// ---------------------------------------------------------------------------
// src/cs3d/soundEvents.js
// How the game's sound EVENTS turn into something to play. No audio here and
// no imports: this is the arithmetic, kept apart so it can be tested in node.
//
// The data is the sounds pack's manifest (scripts/cs3d-sounds.mjs), which is
// the game's own tables cut down to what the viewer uses:
//
//   events[name] = {
//     files      interchangeable samples; one is picked at random
//     children   other events that play WITH this one, each on its own curve
//     volume, volumeRand [min, max]
//     pitch, pitchRand [min, max]
//     delay      seconds before it starts
//     offsetZ    how far above the entity's origin the sound sits
//     curve      [[distance, loudness], ...] in game units
//   }
// ---------------------------------------------------------------------------

/**
 * Loudness at a distance, from an event's curve.
 *
 * Straight lines between the points, and flat beyond either end: closer than
 * the first point is as loud as the first point, farther than the last is as
 * loud as the last (which the game's curves end at or near zero). An event
 * with no curve is not attenuated at all, which is how the game treats one.
 *
 * @param {Array<[number, number]>} curve
 * @param {number} distance  game units
 */
export function curveGain(curve, distance) {
  if (!curve || !curve.length) return 1;
  const d = Number.isFinite(distance) ? Math.max(0, distance) : 0;
  if (d <= curve[0][0]) return curve[0][1];
  for (let i = 1; i < curve.length; i++) {
    const [x1, y1] = curve[i];
    if (d > x1) continue;
    if (d === x1) return y1;
    const [x0, y0] = curve[i - 1];
    return x1 > x0 ? y0 + ((y1 - y0) * (d - x0)) / (x1 - x0) : y1;
  }
  return curve[curve.length - 1][1];
}

/** The farthest an event can be heard from, or Infinity when it never fades out. */
export function audibleRange(curve) {
  if (!curve || !curve.length) return Infinity;
  const last = curve[curve.length - 1];
  return last[1] > 0.01 ? Infinity : last[0];
}

/**
 * The event a weapon's shot plays.
 *
 * A weapon with a detachable silencer has two: the gun bare and the gun
 * silenced. A demo's tick data does not say which is fitted, and the M4A1-S
 * and USP-S are carried silenced all but always, so the silenced event is the
 * one used.
 *
 * @param {object} manifest
 * @param {string} weapon  bare name: ak47, m4a1_silencer, ...
 * @returns {string} event name, or '' when the pack has none for it
 */
export function shotEvent(manifest, weapon) {
  const w = manifest?.weapons?.[weapon];
  if (!w) return '';
  return w.silenced || w.single || '';
}

/**
 * Every sample an event can play, with its children's. What to have decoded
 * before the event is first needed.
 */
export function eventFiles(manifest, name, out = new Set(), seen = new Set()) {
  const e = manifest?.events?.[name];
  if (!e || seen.has(name)) return out;
  seen.add(name);
  for (const f of e.files || []) out.add(f);
  for (const c of e.children || []) eventFiles(manifest, c, out, seen);
  return out;
}

/**
 * One event resolved into the voices to start: itself and its children, each
 * with the loudness it has at this distance. Voices too quiet to hear are left
 * out, which is most of them: at any distance either the near sample or the
 * distant one is carrying the sound, rarely both.
 *
 * @param {object} manifest
 * @param {string} name
 * @param {number} distance
 * @param {() => number} [random]  0..1, injectable for tests
 * @returns {Array<{ file: string, gain: number, rate: number, delay: number, offsetZ: number }>}
 */
export function resolveVoices(manifest, name, distance, random = Math.random, out = [], seen = new Set()) {
  const e = manifest?.events?.[name];
  if (!e || seen.has(name)) return out;
  seen.add(name);
  for (const c of e.children || []) resolveVoices(manifest, c, distance, random, out, seen);
  if (!e.files?.length) return out;
  const between = ([min, max]) => min + (max - min) * random();
  const gain = (e.volume + between(e.volumeRand || [0, 0])) * curveGain(e.curve, distance);
  if (!(gain > MIN_GAIN)) return out;
  out.push({
    file: e.files[Math.min(e.files.length - 1, Math.floor(random() * e.files.length))],
    gain,
    rate: Math.max(0.25, e.pitch * (1 + between(e.pitchRand || [0, 0]))),
    delay: e.delay || 0,
    offsetZ: e.offsetZ || 0
  });
  return out;
}

/** Quieter than this is not started. */
export const MIN_GAIN = 0.004;
