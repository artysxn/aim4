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
//     mixgroup   which of the game's mix groups it plays in (manifest.mix)
//     stereo     [[distance, share], ...]: how much plays as the file's own
//                stereo instead of placed in the world; null = always placed
//     stereoTime [[seconds, share], ...]: the same over the sound's life
//     occlusion, occlusionFreq   muffling through walls
//     air        how much the top end thins with distance
//   }
//
// What the game does with those numbers beyond the curves themselves lives in
// its sound stack (soundstacks_csgo_mega), which the extraction tool cannot
// decode. Where this file has to fill that in, it says so.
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
 * A weapon with a detachable silencer: the M4A1-S and the USP-S. Their names
 * are the only reliable sign. The weapon table gives the M4A4 (`m4a1`) a
 * silenced shot event as well, inherited from the M4A1-S it shares a prefab
 * line with, and reading that as "this gun can be silenced" is what made the
 * M4A4 sound like an M4A1-S.
 */
export function hasSilencer(weapon) {
  return /_silencer$/.test(String(weapon || ''));
}

/**
 * The event a weapon's shot plays.
 *
 * A weapon with a detachable silencer has two: the gun bare and the gun
 * silenced. A demo's tick data does not say which is fitted, and the M4A1-S
 * and USP-S are carried silenced all but always, so the silenced event is the
 * one used. Every other gun plays its own shot, whatever the table lists.
 *
 * @param {object} manifest
 * @param {string} weapon  bare name: ak47, m4a1_silencer, ...
 * @returns {string} event name, or '' when the pack has none for it
 */
export function shotEvent(manifest, weapon) {
  const w = manifest?.weapons?.[weapon];
  if (!w) return '';
  if (w.silenced && hasSilencer(weapon)) return w.silenced;
  return w.single || '';
}

/**
 * The event a bullet hitting this surface plays: the surface table's
 * `bulletimpact` (concrete -> Concrete.BulletImpact, metalvent ->
 * MetalVehicle.BulletImpact, ...), or the default surface's when the pack
 * does not know the name.
 *
 * @param {object} manifest
 * @param {string} surface  the collision surface name a bullet trace reports
 * @returns {string} event name, or '' when the pack has no impact sounds
 */
export function impactEvent(manifest, surface) {
  const table = manifest?.impacts;
  if (!table) return '';
  const own = table[String(surface || '').toLowerCase()];
  return own === undefined ? table.default || '' : own;
}

/**
 * The event a bullet landing on a player plays for one listener. The game
 * keeps three sets: what the shooter hears ('attacker': the dink, the thud
 * into kevlar), what the player hit hears ('victim') and what anyone else
 * nearby hears ('onlooker'). Each is split by head or body, by whether armour
 * took it (a helmet for the head, kevlar for the body), and by whether it was
 * the bullet that killed.
 *
 * @param {object} manifest
 * @param {'attacker'|'victim'|'onlooker'} who
 * @param {{ head?: boolean, armor?: boolean, kill?: boolean }} [what]
 * @returns {string} event name, or '' when the pack has none
 */
export function hurtEvent(manifest, who, { head = false, armor = false, kill = false } = {}) {
  const table = manifest?.hurt?.[who];
  if (!table) return '';
  const part = head ? 'Head' : 'Body';
  const stem = kill ? `kill${part}` : part.toLowerCase();
  return (armor && table[`${stem}Armor`]) || table[stem] || '';
}

/**
 * Does armour take a bullet landing on this hitgroup? A helmet covers the
 * head; kevlar covers the chest, the stomach and the arms, never the legs.
 */
export function armorCovers(hitgroup, { armor = 0, helmet = false } = {}) {
  const g = String(hitgroup || '').toLowerCase();
  if (g === 'head') return !!helmet;
  if (g === 'leftleg' || g === 'rightleg' || g === 'leg' || g === 'legs') return false;
  return (Number(armor) || 0) > 0;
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

/** A mix group's level from the manifest's mix table; 1 when it has none. */
export function mixGain(manifest, group) {
  const v = Number(manifest?.mix?.[group]);
  return Number.isFinite(v) && v >= 0 ? v : 1;
}

/**
 * How much of a sound plays as its own stereo file at this distance, 0..1.
 * The rest is placed in the world. An event with no stereo curve is always
 * placed (0); one heard at the listener's own position (distance 0, the
 * player being watched) reads the curve's first point, which for every gun
 * and footstep is 1: your own shots are not panned.
 */
export function stereoShare(e, distance) {
  if (!e?.stereo?.length) return 0;
  return Math.min(1, Math.max(0, curveGain(e.stereo, distance)));
}

/**
 * Air absorption at a distance, as gains for Steam Audio's three bands (the
 * spatialiser CS2 uses). Its default coefficients, per metre: 0.0002 below
 * 800 Hz, 0.0017 to 8 kHz, 0.0182 above. A game unit is an inch. `mix` is the
 * event's distance_effect_mix: 0 leaves the sound untouched.
 *
 * @returns {{ low: number, mid: number, high: number }}
 */
export function airAbsorption(distance, mix = 1) {
  const m = Math.max(0, Number(distance) || 0) * 0.0254;
  const k = Math.min(1, Math.max(0, Number(mix) || 0));
  const band = (c) => 1 - k * (1 - Math.exp(-c * m));
  return { low: band(0.0002), mid: band(0.0017), high: band(0.0182) };
}

/**
 * What a wall between the sound and the listener does to it, as band gains.
 *
 * `blocked` is the share of paths from the listener to the source that hit
 * the map, 0..1. Steam Audio passes an occluded path through its material's
 * transmission (default material: 0.100 / 0.050 / 0.030 by band), and the
 * event's occlusion_intensity says how much of that applies. How CS2's stack
 * uses occlusion_frequency_scale is not readable, so it scales the high band's
 * share only. An approximation of the stack, from the event's own numbers.
 *
 * @returns {{ low: number, mid: number, high: number }}
 */
export function occlusionBands(blocked, intensity, freqScale = 1) {
  const o = Math.min(1, Math.max(0, Number(blocked) || 0)) * Math.min(1, Math.max(0, Number(intensity) || 0));
  const f = Math.min(1, Math.max(0, Number(freqScale) || 0));
  return {
    low: 1 - o * (1 - 0.1),
    mid: 1 - o * (1 - 0.05),
    high: 1 - o * f * (1 - 0.03) - o * (1 - f) * (1 - 0.05)
  };
}

/**
 * One event resolved into the voices to start: itself and its children, each
 * with the loudness it has at this distance (event volume x distance curve x
 * its mix group's level). Voices too quiet to hear are left out, which is most
 * of them: at any distance either the near sample or the distant one is
 * carrying the sound, rarely both.
 *
 * @param {object} manifest
 * @param {string} name
 * @param {number} distance
 * @param {() => number} [random]  0..1, injectable for tests
 * @returns {Array<{ file: string, gain: number, rate: number, delay: number, offsetZ: number,
 *   stereo: number, stereoTime: Array|null, occlusion: number, occlusionFreq: number, air: number }>}
 */
export function resolveVoices(manifest, name, distance, random = Math.random, out = [], seen = new Set()) {
  const e = manifest?.events?.[name];
  if (!e || seen.has(name)) return out;
  seen.add(name);
  for (const c of e.children || []) resolveVoices(manifest, c, distance, random, out, seen);
  if (!e.files?.length) return out;
  const between = ([min, max]) => min + (max - min) * random();
  const gain = (e.volume + between(e.volumeRand || [0, 0])) * curveGain(e.curve, distance) * mixGain(manifest, e.mixgroup);
  if (!(gain > MIN_GAIN)) return out;
  out.push({
    file: e.files[Math.min(e.files.length - 1, Math.floor(random() * e.files.length))],
    gain,
    rate: Math.max(0.25, e.pitch * (1 + between(e.pitchRand || [0, 0]))),
    delay: e.delay || 0,
    offsetZ: e.offsetZ || 0,
    stereo: stereoShare(e, distance),
    stereoTime: e.stereoTime?.length ? e.stereoTime : null,
    occlusion: Number(e.occlusion) || 0,
    occlusionFreq: Number.isFinite(Number(e.occlusionFreq)) ? Number(e.occlusionFreq) : 1,
    air: Number(e.air) || 0
  });
  return out;
}

/** Quieter than this is not started. */
export const MIN_GAIN = 0.004;
