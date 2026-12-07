// ---------------------------------------------------------------------------
// scripts/lib/vmSets.mjs
// Which viewmodel clip folder animates which weapon, shared by the weapons
// pack (scripts/cs3d-weapons.mjs, which packs the clips) and the sounds pack
// (scripts/cs3d-sounds.mjs, which reads the sound events inside the draws).
// One copy, so the two can never disagree about which draw a weapon plays.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';

/**
 * The generic viewmodel clip sets, one per class. Every weapon falls back to
 * the one for its class; most of them do not have to (see VM_TOKEN / weaponVmSet).
 */
export const VM_SETS = [
  { key: 'rifle', res: 'animation/anims/viewmodel/rifle/_default_rifle/', strip: /_rifle$/ },
  { key: 'pistol', res: 'animation/anims/viewmodel/pistol/_default_pistol/', strip: /_pistol$/ },
  { key: 'knife', res: 'animation/anims/viewmodel/knife/_default_knife/', strip: /_knife$/ },
  { key: 'grenade', res: 'animation/anims/viewmodel/grenade/_default_grenade/', strip: /_grenade$/ }
];

/**
 * The per-weapon viewmodel clip sets, which is how CS2 actually animates a
 * gun: `_default_<class>` is a fallback, and beside it sit 61 folders of the
 * real thing. A Tec-9 is not held like a Deagle, the Dual Berettas fire one
 * pistol at a time (`shoot_left1` / `shoot_right1` — there is no `shoot1` in
 * that folder at all), and every knife has its own draw and its own two-swing
 * light attack. Driving all of them from one set per class is visibly wrong.
 *
 * A folder's clips carry the folder's own token as a suffix — `draw_deagle`,
 * `shoot1_ak`, `light_miss1_karambit` — which is what `strip` removes so the
 * runtime can look up one action name whatever is in hand.
 *
 * The token is usually the weapon's own name, and where it is not, it is not
 * derivable: the Navaja ships as `gypsy_jackknife`, the Talon as `widowmaker`,
 * and `weapon_m4a1` is the M4A4. Hence the table. Anything that resolves to no
 * folder keeps the class default and is reported at pack time rather than
 * silently downgraded.
 */
export const VM_TOKEN = {
  glock: 'glock18',
  ak47: 'ak',
  m4a1: 'm4a4',
  knife_t: 'default_t',
  knife_m9_bayonet: 'm9',
  knife_survival_bowie: 'bowie',
  knife_gypsy_jackknife: 'navaja',
  knife_widowmaker: 'talon',
  incgrenade: 'incendiary',
  // A `<class>/<folder>` value overrides the folder's CLASS as well, for the
  // weapons whose animation does not live under the class the vdata gives them:
  // the vdata calls the zeus, the bomb and the healthshot `rifle`, and CS2
  // animates them as a pistol and as equipment.
  taser: 'pistol/pistol_taser',
  c4: 'equipment/c4',
  healthshot: 'equipment/healthshot',
  // Approximations: pak01 ships no folder for either silenced variant, and the
  // unsilenced sibling is the same weapon in the hands. Better than the generic
  // class set, and flagged here so it is not mistaken for extracted truth.
  m4a1_silencer: 'm4a4',
  usp_silencer: 'pistol/pistol_hkp2000'
};

/**
 * Clips worth packing. The folders also carry `lookat*` (the inspect
 * animations), `transfix`, `ui_keychain` and the grenade `throwcharge_*` ramp,
 * none of which the runtime plays — and at ~24 kB a clip over 61 weapons that
 * is most of the bytes.
 */
/**
 * Files that are not action clips, dropped BEFORE the shared suffix is derived
 * because they are what breaks it. `_lgcy` are the pre-CS2 duplicates of a set
 * (`draw_ssg08` beside `draw_ssg08_lgcy`), and the revolver ships a chamber
 * index as eight clips ending in a digit. Either one leaves no common trailing
 * segment, so nothing gets stripped and every action name misses.
 */
export const VM_CLIP_IGNORE = /(_lgcy$|^chamber_position_anim)/;

export const VM_CLIP_SELECT =
  /^(draw|draw_silenced|deploy|idle\d?|shoot\d*|shoot_empty|shoot_(left|right)(\d+|last)|reload|reload_empty|light_(miss|hit)\d|light_backstab\d?|heavy_(miss|hit)\d|heavy_backstab|pullpin|throw_overhand|throw_underhand)$/;

/** `<class>/<class>_<token>/` for a weapon, or null when CS2 ships no such set. */
export function weaponVmSet(name, cls, available) {
  const override = VM_TOKEN[name];
  let dir;
  if (override?.includes('/')) [cls, dir] = override.split('/');
  else dir = `${cls}_${override || name.replace(/^knife_/, '')}`;
  if (!available.has(`${cls}/${dir}`)) return null;
  return {
    key: name,
    // `w_` prefixed so a per-weapon file can never collide with a class one.
    fileKey: `w_${name}`,
    res: `animation/anims/viewmodel/${cls}/${dir}/`,
    // No `strip`: listVmClips reads the shared suffix off the files, which is
    // the only thing that gets `pistol_glock18`'s `_glock` clips right.
    select: VM_CLIP_SELECT
  };
}

/**
 * The `_<token>` suffix every clip in a folder shares, as a RegExp.
 *
 * Derived rather than assumed, because the suffix is NOT reliably the folder's
 * name: `pistol_glock18` ships `draw_glock`, `pistol_hkp2000` ships `draw_hkp`,
 * and `grenade_smokegrenade` ships `draw_smoke`. Assuming the folder token left
 * those three named `draw_glock` after the strip, which matches no action the
 * runtime looks for, so all three silently fell back to the class set.
 *
 * The longest run of trailing `_`-segments common to every file, never the
 * whole name — one clip in a folder is not evidence of anything, so that case
 * keeps the caller's guess.
 */
export function clipSuffix(names, fallback) {
  if (names.length < 2) return fallback;
  const parts = names.map((n) => n.split('_'));
  let k = 0;
  for (;;) {
    const at = (p) => p.length - 1 - k;
    const want = parts[0][at(parts[0])];
    if (want === undefined) break;
    if (!parts.every((p) => at(p) >= 1 && p[at(p)] === want)) break;
    k++;
  }
  if (!k) return fallback;
  const suffix = '_' + parts[0].slice(parts[0].length - k).join('_');
  return new RegExp(`${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
}

/** Every exported clip of a set under `rawDir` (raw/weapons), by its stripped name. */
export function listVmClips(rawDir, set) {
  const dir = path.join(rawDir, 'vmanims', ...set.res.split('/').filter(Boolean));
  if (!fs.existsSync(dir)) return [];
  const raw = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.glb'))
    .map((f) => f.replace(/\.glb$/, ''))
    .filter((n) => !VM_CLIP_IGNORE.test(n));
  const strip = clipSuffix(raw, set.strip);
  return raw
    .map((n) => ({ name: strip ? n.replace(strip, '') : n, file: path.join(dir, `${n}.glb`) }))
    .filter((c) => !set.select || set.select.test(c.name))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The viewmodel clip folders VRF actually extracted, as `<class>/<dir>` — what
 * `weaponVmSet` matches a weapon against. Reading the filesystem rather than
 * hard-coding 61 names means a CS2 update that adds a knife needs one line in
 * VM_TOKEN at most, and nothing at all when the folder is named for the weapon.
 */
export function vmClassDirs(root) {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({
      cls: e.name,
      dirs: fs
        .readdirSync(path.join(root, e.name), { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
    }));
}

/** Every `<class>/<dir>` present under raw/weapons/vmanims, as a Set. */
export function vmAvailable(rawDir) {
  const root = path.join(rawDir, 'vmanims', 'animation', 'anims', 'viewmodel');
  const out = new Set();
  for (const c of vmClassDirs(root)) for (const d of c.dirs) out.add(`${c.cls}/${d}`);
  return out;
}
