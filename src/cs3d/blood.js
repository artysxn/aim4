// ---------------------------------------------------------------------------
// src/cs3d/blood.js
// The `csblood` tempent: FX_CS_BloodSpray in game/client/cstrike15/fx_cs_blood.cpp.
//
// The game dispatches a named particle system at the hit, picked by
// `bloodEffectName(magnitude)` and aimed along -shotDir so the spray comes back
// out of the entry wound. Each of the four is a handful of child systems, and
// this plays those children with the game's own numbers and textures:
//
//   spray   materials/particle/spray1: a 62-frame flipbook of a splash
//           opening up, played once per particle (the goop layers)
//   chunks  materials/particle/headshot: three bits of tissue (heavy hits)
//   core    materials/effects/blood_core: the soft mist puff
//
// The textures come from scripts/cs3d-blood.mjs (server/data/cs3d/pack/blood).
// The numbers below are read off particles/blood_impact/*.vpcf, one table per
// child, named after its file. Until the pack has loaded nothing is drawn; the
// particles still run, so a hit during the load shows up partway through.
//
// A bullet on a HELMET plays one more system on top of its (tiny) blood:
// particles/impact_fx/impact_helmet_headshot.vpcf, which the game's client
// and server both name. `helmet()` plays that file and its own two children:
//
//   sparks  materials/particle/sparks: narrow strips, each drawn as a streak
//           from the spark back along its travel (C_OP_RenderTrails), additive
//   flare   materials/effects/yellowflare: the glow dot at the hit, additive
//
// What is not here, and why:
//   red_01_drops         its trail renderer has m_bDisableOperator = true, so
//                        the game does not draw it either
//   impact_blood_glow*   a 1.5-unit additive yellowflare dot that lives 0.2 s
//   blood_impact_dust    grey haze on light hits, a smoke1 sheet we do not pack
//   C_OP_Spin            4 degrees a second, stopping after one: invisible
//   the helmet system's  impact_generic_smoke_small, ricochet_sparks,
//   shared children      impact_metal_sparks_trailing, impact_metal_child_glow2
//                        and blood_impact_friendly_flash: the metal-impact set
//                        every wall hit shares, which nothing here packs yet
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { sourceToScene } from '../../shared/sim3d/units.js';
import { bloodEffectName } from '../../shared/sim3d/flinch.js';
import { SpriteCardBatch } from './spriteCard.js';
import { packFetch, loadWithRetry } from './packFetch.js';
import { assetBase, packVersionQuery } from './mapLoader.js';

/** Live particles each texture keeps; the oldest goes when a new hit needs room. */
const CAPACITY = { spray: 64, chunks: 64, core: 96, sparks: 96, flare: 8 };

/**
 * How much brighter than the game's own colour numbers the blood is drawn.
 * `[guessed]`, fitted by eye: CS2 shows these under its auto exposure, which
 * lifts a dark red splash a long way, and with the vpcf colours taken as they
 * are (97-189 red, the goop halved again by its overbright 0.5) the spray came
 * out near black against a sunlit wall here. Twice reads as blood; three times
 * starts to glow.
 */
const EXPOSURE = 2;

/** Longest step the sim takes in one go: a hidden tab hands back seconds at once. */
const MAX_STEP = 0.1;

/**
 * One table per child system. Ranges are [min, max]; `local` is
 * m_LocalCoordinateSystemSpeedMin/Max in the effect's own frame (x along the
 * spray normal, so negative x flies on with the bullet); `sphere` is
 * m_fSpeedMin/Max in a random direction. Colours are m_ColorMin/Max (0..255).
 *
 * `tint` is m_flTintPerc: that share of the colour is scaled by the light at
 * the hit, clamped to m_TintMin..m_TintMax (nTintBlendMode 4).
 */
const SPRAY_LOOK = {
  tex: 'spray',
  // C_INIT_SequenceLifeTime at 35 fps: a particle lives exactly as long as
  // its flipbook, then C_OP_FadeOut takes the last 12.5-25% of that.
  seqLife: 35,
  fps: 35,
  fadeOut: [0.125, 0.25],
  sphereRadius: 2,
  tint: 0.5,
  tintRange: [68 / 255, 1],
  // m_flMaxSize 0.85, faded out from 0.675 to 0.75 of the screen: a splash on
  // the camera's own body does not fill the view.
  maxSize: 0.85,
  fadeSize: [0.675, 0.75],
  // m_flOverbrightFactor 0.5
  bright: 0.5
};
const MIST_LOOK = {
  tex: 'core',
  sphereRadius: 0,
  tint: 0.5,
  tintRange: [94 / 255, 203 / 255],
  maxSize: 0.25,
  bright: 1
};

const LAYERS = {
  // particles/blood_impact/blood_impact_goop_heavy.vpcf
  goop_heavy: {
    ...SPRAY_LOOK,
    n: 8,
    radius: [16, 22],
    alpha: [0.784, 0.863],
    color: [[97, 1, 1], [147, 2, 2]],
    gravity: 325,
    drag: 0.025,
    sphere: [0, 50],
    local: [[-75, -75, -75], [75, 75, 75]]
  },
  // blood_impact_goop_medium.vpcf
  goop_medium: {
    ...SPRAY_LOOK,
    n: 4,
    radius: [11, 16],
    alpha: [0.784, 0.863],
    color: [[155, 0, 0], [164, 0, 0]],
    gravity: 300,
    drag: 0.025,
    sphere: [0, 50],
    local: [[-50, -50, -50], [50, 50, 50]]
  },
  // blood_impact_red_01_goop_a.vpcf: one splash thrown back out of the wound
  goop_a: {
    ...SPRAY_LOOK,
    n: 1,
    radius: [11, 16],
    alpha: [0.784, 1],
    color: [[133, 0, 0], [189, 0, 0]],
    gravity: 400,
    drag: 0.025,
    sphere: [0, 62],
    local: [[96, -40, 24], [132, 40, 50]]
  },
  // blood_impact_red_01_goop_b.vpcf: ...and one out of the far side
  goop_b: {
    ...SPRAY_LOOK,
    fps: 45,
    n: 1,
    radius: [9, 13],
    alpha: [0.784, 1],
    color: [[120, 0, 0], [167, 0, 0]],
    gravity: 400,
    drag: 0.025,
    sphere: [0, 62],
    local: [[-132, -40, 24], [-96, 40, 50]]
  },
  // blood_impact_mist_heavy.vpcf
  mist_heavy: {
    ...MIST_LOOK,
    n: 4,
    radius: [12, 16],
    alpha: [0.745, 0.941],
    life: [0.5, 1],
    color: [[73, 0, 0], [88, 0, 0]],
    gravity: 115,
    drag: 0.3,
    sphere: [4, 9],
    local: [[60, -20, -20], [132, 20, 20]],
    // C_OP_FadeAndKill: in from 0 over the first 5%, out from 20%
    fadeIn: 0.05,
    fadeOutAt: 0.2,
    // C_OP_InterpolateRadius: 0.25 -> 2 of the radius, bias 0.9
    grow: [0.25, 2, 0.9]
  },
  // blood_impact_mist1.vpcf
  mist1: {
    ...MIST_LOOK,
    n: 8,
    radius: [12, 16],
    alpha: [0.667, 0.863],
    life: [0.5, 0.5],
    color: [[95, 0, 0], [136, 0, 0]],
    gravity: 215,
    drag: 0.2,
    sphere: [4, 9],
    local: [[60, -20, -20], [132, 20, 20]],
    fadeIn: 0.125,
    fadeOutAt: 0.2,
    grow: [0.25, 1, 0.9]
  },
  // blood_impact_mist1_light.vpcf
  mist1_light: {
    ...MIST_LOOK,
    n: 5,
    radius: [10, 14],
    alpha: [0.392, 0.471],
    life: [0.5, 0.5],
    color: [[77, 0, 0], [133, 0, 0]],
    gravity: 215,
    drag: 0.2,
    sphere: [4, 9],
    local: [[60, -20, -20], [132, 20, 20]],
    fadeIn: 0.125,
    fadeOutAt: 0.2,
    grow: [0.25, 1, 0.9]
  },
  // impact_blood_glow_normal_master.vpcf (its yellowflare child is left out)
  glow_normal: {
    ...MIST_LOOK,
    tint: 0.3,
    n: 2,
    radius: [7, 9],
    alpha: [0.235, 0.275],
    life: [0.15, 0.2],
    color: [[150, 0, 0], [174, 0, 0]],
    gravity: 115,
    drag: 0.2,
    sphere: [4, 9],
    local: [[60, -10, -10], [132, 10, 10]],
    fadeIn: 0.125,
    fadeOutAt: 0.2,
    grow: [0.1, 1, 0.7]
  },
  // impact_blood_glow_light_master.vpcf
  glow_light: {
    ...MIST_LOOK,
    tint: 0.3,
    n: 2,
    radius: [6, 8],
    alpha: [0.157, 0.196],
    life: [0.08, 0.1],
    color: [[151, 0, 0], [172, 2, 2]],
    gravity: 115,
    drag: 0.2,
    sphere: [4, 9],
    local: [[60, -10, -10], [132, 10, 10]],
    fadeIn: 0.125,
    fadeOutAt: 0.2,
    grow: [0.1, 1, 0.7]
  },
  // blood_impact_chunks1.vpcf: bits thrown on through the far side and up
  chunks1: {
    tex: 'chunks',
    n: 16,
    radius: [0.25, 2],
    alpha: [1, 1],
    life: [0.3, 1.4],
    color: [[85, 55, 55], [249, 177, 177]],
    tint: 0.5,
    tintRange: [45 / 255, 103 / 255],
    gravity: 450,
    drag: 0.005125,
    sphere: [0, 80],
    sphereRadius: 4,
    local: [[-90, 0, 70], [-50, 0, 190]],
    // C_INIT_PositionOffset, local, 4 units up
    offsetUp: 4,
    // C_OP_FadeOut 0.125-0.15 s, not proportional to the life
    fadeOutSec: [0.125, 0.15],
    bright: 1
  }
};

/** The children each system plays (particles/blood_impact/blood_impact_*.vpcf). */
const EFFECTS = {
  blood_impact_heavy: ['goop_heavy', 'chunks1', 'mist_heavy', 'glow_light', 'glow_normal'],
  blood_impact_medium: ['goop_medium', 'goop_a', 'goop_b', 'mist1', 'glow_normal'],
  blood_impact_light: ['goop_a', 'mist1_light', 'glow_normal'],
  blood_impact_light_headshot: ['goop_a', 'mist1_light']
};

/**
 * particles/impact_fx/impact_helmet_headshot.vpcf and the two children that
 * are its own, one row per file. `local` and `sphere` as above, in the frame
 * of the surface normal (x out of the helmet, z up). `hemi` is
 * m_vecDistanceBiasAbs on z, with the flash's bias of -1: the random direction
 * is kept to the upper or the lower half.
 *
 * `trail` is the trail-length attribute in seconds: a streak is the spark's
 * speed times it, no longer than `maxLength`, grown in over `lengthFadeIn`.
 * `seq` is the sheet cells the row picks from (sparks sequences 0, 1 and 3, 4,
 * packed as cells 0..3). `still` rows have no movement operator: they sit at
 * the hit and their speed only aims and sizes the streak.
 */
const HELMET = [
  // impact_helmet_headshot.vpcf: fifteen thin sparks thrown up off the helmet
  {
    tex: 'sparks',
    n: 15,
    seq: [0, 1],
    life: [0.05, 0.3],
    radius: [0.35, 0.9],
    alpha: [0.502, 1],
    color: [[103, 255, 242], [82, 216, 255]],
    sphereRadius: 1,
    hemi: 1,
    sphere: [0, 300],
    local: [[-900, -900, 550], [900, 900, 950]],
    // C_INIT_InitialVelocityNoise, output 0..500 on z. The noise field itself
    // is not reproduced: a flat roll over its range.
    noiseUp: 500,
    gravity: 300,
    drag: 0.5,
    // No trail-length initializer: the attribute's default, a tenth of a second.
    trail: [0.1, 0.1],
    lengthFadeIn: 0.1,
    maxLength: 25,
    radiusScale: 0.5,
    bright: 3
  },
  // impact_helmet_headshot_spark.vpcf: two wide streaks that flash where it
  // hit, shrinking from four times their radius to half and fading as they go
  {
    tex: 'sparks',
    n: 2,
    seq: [2, 3],
    life: [0.09, 0.1],
    radius: [4, 6],
    alpha: [1, 1],
    color: [[77, 254, 239], [175, 224, 255]],
    sphereRadius: 0,
    hemi: -1,
    sphere: [0, 500],
    local: [[-900, -900, -1600], [900, 900, -400]],
    still: true,
    trail: [0.0142, 0.0205],
    lengthFadeIn: 0.051,
    maxLength: 64,
    radiusScale: 0.5,
    // C_OP_InterpolateRadius 4 -> 0.5, bias 0.95; C_OP_FadeOutSimple over all of it
    grow: [4, 0.5, 0.95],
    fadeOutAll: true,
    bright: 3
  },
  // impact_helmet_headshot_glow.vpcf: one flare, 3 units up, never bigger on
  // screen than m_flMaxSize
  {
    tex: 'flare',
    n: 1,
    life: [0.1, 0.13],
    radius: [2, 3],
    alpha: [1, 1],
    color: [[155, 218, 255], [184, 207, 250]],
    sphereRadius: 0,
    offsetUp: 3,
    still: true,
    radiusScale: 0.5,
    grow: [0.5, 2, 0.95],
    // C_OP_FadeOut at its default: the last quarter of the life
    fadeOut: 0.25,
    minSize: 0.002,
    maxSize: 0.01,
    bright: 8
  }
];

const rand = (a, b) => a + (b - a) * Math.random();
/** Source 2's Bias(x, b): b = 0.5 is a straight line, higher bends it up early. */
const bias = (x, b) => x / ((1 / b - 2) * (1 - x) + 1);
/** One 0..255 sRGB channel to linear, which is what the sprite's tint multiplies. */
const lin = (c) => Math.pow(Math.max(0, c) / 255, 2.2);

/** Fetch the blood pack's sheets as SpriteCardBatch wants them. */
export async function loadBloodPack(base) {
  const res = await packFetch(`${base}/manifest.json`);
  if (!res.ok) throw new Error(`cs3d: blood pack manifest.json ${res.status}`);
  const manifest = await res.json();
  const v = packVersionQuery(manifest);
  const loader = new THREE.TextureLoader();
  const sheets = {};
  await Promise.all(
    Object.entries(manifest.sheets || {}).map(async ([key, meta]) => {
      const map = await loadWithRetry(loader, `${base}/${meta.file}${v}`).catch(() => {
        throw new Error(`cs3d: blood pack ${meta.file}`);
      });
      // Addressed by cell, as packed: no flip, no wrap.
      map.flipY = false;
      map.wrapS = THREE.ClampToEdgeWrapping;
      map.wrapT = THREE.ClampToEdgeWrapping;
      map.colorSpace = THREE.SRGBColorSpace;
      map.generateMipmaps = true;
      map.minFilter = THREE.LinearMipmapLinearFilter;
      map.magFilter = THREE.LinearFilter;
      map.anisotropy = 4;
      map.needsUpdate = true;
      sheets[key] = { ...meta, map };
    })
  );
  return { manifest, sheets };
}

export class BloodSpray {
  constructor({ camera } = {}) {
    this.camera = camera || null;
    this.root = new THREE.Group();
    this.root.name = 'blood';
    /** Live particles per texture, oldest first. */
    this.lists = { spray: [], chunks: [], core: [], sparks: [], flare: [] };
    /** One SpriteCardBatch per texture, once the pack is in. */
    this.batches = null;
    /** Instances each batch drew last frame, so a quiet frame after a busy one still clears. */
    this._drawn = { spray: 0, chunks: 0, core: 0, sparks: 0, flare: 0 };
    this._light = null;
    this._spraySeqs = null;
    this._loading = null;
    this._disposed = false;
  }

  attach(parent) {
    if (parent && this.root.parent !== parent) parent.add(this.root);
    // The first attach is a map load, which is when the textures should come
    // in: the batches are built straight away and drawn empty, so their
    // pipelines compile now rather than on the first hit.
    if (parent && !this._loading) this.loadPack(`${assetBase()}/blood`);
  }

  /** Pull the textures. Safe to call more than once. */
  loadPack(base) {
    if (this._loading) return this._loading;
    this._loading = loadBloodPack(base)
      .then(({ sheets }) => {
        if (this._disposed) return;
        this._build(sheets);
      })
      .catch((e) => console.warn('cs3d: blood pack unavailable, hits will not bleed', e));
    return this._loading;
  }

  _build(sheets) {
    const batches = {};
    // Mist first, so with equal render order it sits behind the splash.
    for (const key of ['core', 'spray', 'chunks', 'sparks', 'flare']) {
      const sheet = sheets[key];
      if (!sheet) continue;
      // One sequence over the whole sheet: the particle picks its frame
      // itself (sequence start + flipbook position), and the goop renderers
      // have m_bBlendFramesSeq0 = false, so the frame is always whole.
      const all = { ...sheet, sequences: [{ start: 0, count: sheet.frames, clamp: true }] };
      const batch = new SpriteCardBatch({
        sheet: all,
        count: CAPACITY[key],
        color: [255, 255, 255],
        // Unlit: the game's lighting of these is m_flTintPerc, a flat scale
        // by the light at the hit, which _draw folds into each tint.
        selfIllum: 1,
        diffuse: 0,
        // Depth feathering needs a depth read this renderer cannot do under MSAA.
        feather: 0,
        // Sparks and the glow add light; blood covers.
        additive: key === 'sparks' || key === 'flare'
      });
      for (let i = 0; i < CAPACITY[key]; i++) batch.hide(i);
      batch.flush();
      batch.mesh.name = `blood-${key}`;
      this.root.add(batch.mesh);
      batches[key] = batch;
    }
    this.batches = batches;
    if (sheets.spray?.sequences?.length) this._spraySeqs = sheets.spray.sequences;
  }

  /**
   * The map's sun and ambient, the same object NadeEffects gets. Only the
   * ambient is used: it is the light at the hit that m_flTintPerc scales by.
   */
  setLight(light) {
    this._light = light || null;
  }

  /**
   * One hit. `point` and `dir` are Source-frame; `dir` is the bullet's own
   * (TraceAttack then sprays along -dir).
   */
  spawn({ point, dir, magnitude = 10 }) {
    if (!(magnitude > 0) || !point) return;
    const children = EFFECTS[bloodEffectName(magnitude)] || EFFECTS.blood_impact_light;

    // The effect's frame. x is m_vNormal = -shotDir; y and z are what
    // VectorAngles makes of it with no roll: y level and to the left, z up.
    let fx = -(Number(dir?.x) || 0);
    let fy = -(Number(dir?.y) || 0);
    let fz = -(Number(dir?.z) || 0);
    const fl = Math.hypot(fx, fy, fz);
    if (fl < 1e-6) {
      fx = 0;
      fy = 0;
      fz = 1;
    } else {
      fx /= fl;
      fy /= fl;
      fz /= fl;
    }
    // left = up x forward
    let lx = -fy;
    let ly = fx;
    let lz = 0;
    const ll = Math.hypot(lx, ly);
    if (ll < 1e-4) {
      lx = 0;
      ly = 1;
    } else {
      lx /= ll;
      ly /= ll;
    }
    // up = forward x left
    const ux = fy * lz - fz * ly;
    const uy = fz * lx - fx * lz;
    const uz = fx * ly - fy * lx;

    // `C_INIT_CreateWithinSphereTransform` starts from the hit itself; the
    // old CPU spray's one-unit nudge along the normal is the game's own
    // `origin + normal` and keeps the splash out of the body it came from.
    const ox = point.x + fx;
    const oy = point.y + fy;
    const oz = point.z + fz;

    for (const name of children) {
      const L = LAYERS[name];
      if (!L) continue;
      const list = this.lists[L.tex];
      for (let k = 0; k < L.n; k++) {
        if (list.length >= CAPACITY[L.tex]) list.shift();
        // A random direction, for the sphere's position and speed alike.
        let dx;
        let dy;
        let dz;
        let d2;
        do {
          dx = Math.random() * 2 - 1;
          dy = Math.random() * 2 - 1;
          dz = Math.random() * 2 - 1;
          d2 = dx * dx + dy * dy + dz * dz;
        } while (d2 > 1 || d2 < 1e-6);
        const dl = 1 / Math.sqrt(d2);
        dx *= dl;
        dy *= dl;
        dz *= dl;
        const sr = (L.sphereRadius || 0) * Math.random();
        const sp = rand(L.sphere[0], L.sphere[1]);
        const a = rand(L.local[0][0], L.local[1][0]);
        const b = rand(L.local[0][1], L.local[1][1]);
        const c = rand(L.local[0][2], L.local[1][2]);
        const up = L.offsetUp || 0;
        const t = Math.random();
        const col = L.color;
        const p = {
          L,
          x: ox + dx * sr + ux * up,
          y: oy + dy * sr + uy * up,
          z: oz + dz * sr + uz * up,
          vx: dx * sp + fx * a + lx * b + ux * c,
          vy: dy * sp + fy * a + ly * b + uy * c,
          vz: dz * sp + fz * a + lz * b + uz * c,
          age: 0,
          life: 1,
          radius: rand(L.radius[0], L.radius[1]),
          alpha: rand(L.alpha[0], L.alpha[1]),
          r: lin(col[0][0] + (col[1][0] - col[0][0]) * t),
          g: lin(col[0][1] + (col[1][1] - col[0][1]) * t),
          b: lin(col[0][2] + (col[1][2] - col[0][2]) * t),
          roll: Math.random() * Math.PI * 2,
          // C_INIT_RandomYawFlip: half of them mirrored
          flip: Math.random() < 0.5 ? -1 : 1,
          start: 0,
          frames: 1,
          fade: 0
        };
        if (L.tex === 'spray') {
          // C_INIT_RandomSequence 0..2 over spray1's 24 / 24 / 14 frames.
          const seqs = this._spraySeqs || SPRAY_SEQUENCES;
          const s = seqs[Math.floor(Math.random() * seqs.length)];
          p.start = s.start;
          p.frames = s.count;
          p.life = s.count / L.seqLife;
          p.fade = rand(L.fadeOut[0], L.fadeOut[1]);
        } else if (L.tex === 'chunks') {
          p.start = Math.floor(Math.random() * 3);
          p.life = rand(L.life[0], L.life[1]);
          p.fade = rand(L.fadeOutSec[0], L.fadeOutSec[1]);
        } else {
          p.life = rand(L.life[0], L.life[1]);
        }
        list.push(p);
      }
    }
  }

  /**
   * A bullet on a helmet: impact_helmet_headshot, the sparks the game throws
   * off it. `point`, `normal` and `dir` are Source-frame. The effect's frame is
   * the surface normal's as VectorAngles makes it (x out of the helmet, z up);
   * a hitbox trace has no plane to give, so without `normal` the helmet is
   * taken to face the bullet.
   */
  helmet({ point, normal = null, dir = null }) {
    if (!point) return;
    let fx = Number(normal?.x) || 0;
    let fy = Number(normal?.y) || 0;
    let fz = Number(normal?.z) || 0;
    if (Math.hypot(fx, fy, fz) < 1e-6) {
      fx = -(Number(dir?.x) || 0);
      fy = -(Number(dir?.y) || 0);
      fz = -(Number(dir?.z) || 0);
    }
    const fl = Math.hypot(fx, fy, fz);
    if (fl < 1e-6) {
      fx = 0;
      fy = 0;
      fz = 1;
    } else {
      fx /= fl;
      fy /= fl;
      fz /= fl;
    }
    // left = up x forward, up = forward x left: the same frame `spawn` builds.
    let lx = -fy;
    let ly = fx;
    const ll = Math.hypot(lx, ly);
    if (ll < 1e-4) {
      lx = 0;
      ly = 1;
    } else {
      lx /= ll;
      ly /= ll;
    }
    const ux = -fz * ly;
    const uy = fz * lx;
    const uz = fx * ly - fy * lx;

    for (const L of HELMET) {
      const list = this.lists[L.tex];
      for (let k = 0; k < L.n; k++) {
        if (list.length >= CAPACITY[L.tex]) list.shift();
        // A random direction in the effect's own frame.
        let a;
        let b;
        let c;
        let d2;
        do {
          a = Math.random() * 2 - 1;
          b = Math.random() * 2 - 1;
          c = Math.random() * 2 - 1;
          d2 = a * a + b * b + c * c;
        } while (d2 > 1 || d2 < 1e-6);
        const dl = 1 / Math.sqrt(d2);
        a *= dl;
        b *= dl;
        c *= dl;
        if (L.hemi) c = Math.abs(c) * L.hemi;
        const sr = (L.sphereRadius || 0) * Math.random();
        const sp = L.sphere ? rand(L.sphere[0], L.sphere[1]) : 0;
        const va = a * sp + (L.local ? rand(L.local[0][0], L.local[1][0]) : 0);
        const vb = b * sp + (L.local ? rand(L.local[0][1], L.local[1][1]) : 0);
        const vc = c * sp + (L.local ? rand(L.local[0][2], L.local[1][2]) : 0);
        const pa = a * sr;
        const pb = b * sr;
        const pc = c * sr + (L.offsetUp || 0);
        const t = Math.random();
        const col = L.color;
        list.push({
          L,
          x: point.x + fx * pa + lx * pb + ux * pc,
          y: point.y + fy * pa + ly * pb + uy * pc,
          z: point.z + fz * pa + uz * pc,
          vx: fx * va + lx * vb + ux * vc,
          vy: fy * va + ly * vb + uy * vc,
          vz: fz * va + uz * vc + (L.noiseUp ? Math.random() * L.noiseUp : 0),
          age: 0,
          life: rand(L.life[0], L.life[1]),
          radius: rand(L.radius[0], L.radius[1]),
          alpha: rand(L.alpha[0], L.alpha[1]),
          r: lin(col[0][0] + (col[1][0] - col[0][0]) * t),
          g: lin(col[0][1] + (col[1][1] - col[0][1]) * t),
          b: lin(col[0][2] + (col[1][2] - col[0][2]) * t),
          roll: L.tex === 'flare' ? Math.random() * Math.PI * 2 : 0,
          start: L.seq ? L.seq[Math.floor(Math.random() * L.seq.length)] : 0,
          trail: L.trail ? rand(L.trail[0], L.trail[1]) : 0
        });
      }
    }
  }

  update(dt, camera) {
    if (camera) this.camera = camera;
    const step = Math.min(MAX_STEP, Math.max(0, Number(dt) || 0));
    for (const key in this.lists) this._step(this.lists[key], step);
    if (!this.batches) return;
    const cam = this.camera;
    for (const key in this.batches) {
      if (key === 'sparks') this._drawSparks(this.batches[key], this.lists[key], cam);
      else if (key === 'flare') this._drawFlare(this.batches[key], this.lists[key], cam);
      else this._draw(key, this.batches[key], this.lists[key], cam);
    }
  }

  _step(list, step) {
    let n = 0;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      p.age += step;
      if (p.age >= p.life) continue;
      if (step > 0 && !p.L.still) {
        // C_OP_BasicMovement: m_fDrag is a loss per 1/30 s.
        const keep = Math.pow(1 - p.L.drag, step * 30);
        p.vx *= keep;
        p.vy *= keep;
        p.vz = p.vz * keep - p.L.gravity * step;
        p.x += p.vx * step;
        p.y += p.vy * step;
        p.z += p.vz * step;
      }
      list[n++] = p;
    }
    list.length = n;
  }

  _draw(key, batch, list, cam) {
    const n = Math.min(list.length, batch.count);
    if (!n && !this._drawn[key]) return;
    const tanHalf = cam?.isPerspectiveCamera ? Math.tan(((cam.fov || 70) * Math.PI) / 360) : 0;
    const env = this._light?.ambient;
    for (let i = 0; i < n; i++) {
      const p = list[list.length - n + i];
      const L = p.L;
      const t = p.age / p.life;
      let alpha = p.alpha;
      let radius = p.radius;
      let frame = p.start;
      if (key === 'spray') {
        frame = p.start + Math.min(p.frames - 1, Math.floor(p.age * L.fps));
        if (t > 1 - p.fade) alpha *= (1 - t) / p.fade;
      } else if (key === 'chunks') {
        const left = p.life - p.age;
        if (left < p.fade) alpha *= left / p.fade;
      } else {
        if (t < L.fadeIn) alpha *= t / L.fadeIn;
        else if (t > L.fadeOutAt) alpha *= 1 - (t - L.fadeOutAt) / (1 - L.fadeOutAt);
        radius *= L.grow[0] + (L.grow[1] - L.grow[0]) * bias(t, L.grow[2]);
      }
      const [sx, sy, sz] = sourceToScene(p.x, p.y, p.z);
      if (tanHalf > 0 && L.maxSize) {
        // Screen share of the sprite, of the view's height.
        const dist = Math.max(1, Math.hypot(sx - cam.position.x, sy - cam.position.y, sz - cam.position.z));
        const share = radius / (dist * tanHalf);
        if (L.fadeSize && share > L.fadeSize[0]) {
          alpha *= Math.max(0, 1 - (share - L.fadeSize[0]) / (L.fadeSize[1] - L.fadeSize[0]));
        }
        if (share > L.maxSize) radius = L.maxSize * dist * tanHalf;
      }
      // m_flTintPerc of the colour is scaled by the light at the hit, held
      // inside m_TintMin..Max. The scene ambient is about a third of what the
      // world's lit surfaces reach (NadeEffects scales it by 2.6 for its HE
      // smoke for the same reason), so it is scaled the same way here.
      const k = L.tint || 0;
      const lo = L.tintRange[0];
      const hi = L.tintRange[1];
      const lr = env ? Math.min(hi, Math.max(lo, env.r * 2.6)) : hi;
      const lg = env ? Math.min(hi, Math.max(lo, env.g * 2.6)) : hi;
      const lb = env ? Math.min(hi, Math.max(lo, env.b * 2.6)) : hi;
      _tint.r = p.r * (1 - k + k * lr) * L.bright * EXPOSURE;
      _tint.g = p.g * (1 - k + k * lg) * L.bright * EXPOSURE;
      _tint.b = p.b * (1 - k + k * lb) * L.bright * EXPOSURE;
      const size = radius * 2;
      batch.set(i, sx, sy, sz, size * p.flip, size, p.roll, frame, Math.max(0, Math.min(1, alpha)), _tint);
    }
    for (let i = n; i < batch.count; i++) batch.hide(i);
    if (n && cam) batch.prepare(cam);
    batch.flush();
    this._drawn[key] = n;
  }

  /**
   * C_OP_RenderTrails: each spark is a streak from where it is now back along
   * its travel, as wide as its radius. The strip's bright end is its bottom
   * and the renderer flips V (m_flFinalTextureScaleV -1), which reads here as
   * bright end leading; the card is rolled so its top points back down the
   * trail. Seen end on, a streak is a dot.
   */
  _drawSparks(batch, list, cam) {
    const n = Math.min(list.length, batch.count);
    if (!n && !this._drawn.sparks) return;
    const e = cam?.matrixWorld?.elements || null;
    for (let i = 0; i < n; i++) {
      const p = list[list.length - n + i];
      const L = p.L;
      const t = p.age / p.life;
      let alpha = p.alpha;
      if (L.fadeOutAll) alpha *= 1 - t;
      let width = p.radius * 2 * L.radiusScale;
      if (L.grow) width *= L.grow[0] + (L.grow[1] - L.grow[0]) * bias(t, L.grow[2]);
      const speed = Math.hypot(p.vx, p.vy, p.vz);
      const len = Math.min(L.maxLength, speed * p.trail) * Math.min(1, p.age / L.lengthFadeIn);
      let [cx, cy, cz] = sourceToScene(p.x, p.y, p.z);
      let height = width;
      let roll = 0;
      if (e && speed > 1e-3) {
        const [dx, dy, dz] = sourceToScene(p.vx / speed, p.vy / speed, p.vz / speed);
        // The travel as the camera sees it: along its right and its up.
        const rx = dx * e[0] + dy * e[1] + dz * e[2];
        const ry = dx * e[4] + dy * e[5] + dz * e[6];
        const flat = Math.hypot(rx, ry);
        height = Math.max(width, len * flat);
        if (flat > 1e-4) roll = Math.atan2(rx, -ry);
        cx -= dx * len * 0.5;
        cy -= dy * len * 0.5;
        cz -= dz * len * 0.5;
      }
      _tint.r = p.r * L.bright;
      _tint.g = p.g * L.bright;
      _tint.b = p.b * L.bright;
      batch.set(i, cx, cy, cz, width, height, roll, p.start, Math.max(0, Math.min(1, alpha)), _tint);
    }
    for (let i = n; i < batch.count; i++) batch.hide(i);
    if (n && cam) batch.prepare(cam);
    batch.flush();
    this._drawn.sparks = n;
  }

  /** The helmet hit's glow: one flare card, held between its screen sizes. */
  _drawFlare(batch, list, cam) {
    const n = Math.min(list.length, batch.count);
    if (!n && !this._drawn.flare) return;
    const tanHalf = cam?.isPerspectiveCamera ? Math.tan(((cam.fov || 70) * Math.PI) / 360) : 0;
    for (let i = 0; i < n; i++) {
      const p = list[list.length - n + i];
      const L = p.L;
      const t = p.age / p.life;
      let alpha = p.alpha;
      if (t > 1 - L.fadeOut) alpha *= (1 - t) / L.fadeOut;
      let radius = p.radius * L.radiusScale * (L.grow[0] + (L.grow[1] - L.grow[0]) * bias(t, L.grow[2]));
      const [sx, sy, sz] = sourceToScene(p.x, p.y, p.z);
      if (tanHalf > 0) {
        // m_flMinSize / m_flMaxSize: the same share of the view `maxSize` is above.
        const unit = Math.max(1, Math.hypot(sx - cam.position.x, sy - cam.position.y, sz - cam.position.z)) * tanHalf;
        radius = Math.min(L.maxSize * unit, Math.max(L.minSize * unit, radius));
      }
      _tint.r = p.r * L.bright;
      _tint.g = p.g * L.bright;
      _tint.b = p.b * L.bright;
      batch.set(i, sx, sy, sz, radius * 2, radius * 2, p.roll, 0, Math.max(0, Math.min(1, alpha)), _tint);
    }
    for (let i = n; i < batch.count; i++) batch.hide(i);
    if (n && cam) batch.prepare(cam);
    batch.flush();
    this._drawn.flare = n;
  }

  clear() {
    for (const key in this.lists) this.lists[key].length = 0;
  }

  dispose() {
    this._disposed = true;
    this.clear();
    for (const batch of Object.values(this.batches || {})) {
      batch.sheet?.map?.dispose();
      batch.dispose();
    }
    this.batches = null;
    this.root.removeFromParent();
  }
}

/** spray1's sequences, as scripts/cs3d-blood.mjs packs them. */
const SPRAY_SEQUENCES = [
  { start: 0, count: 24 },
  { start: 24, count: 24 },
  { start: 48, count: 14 }
];

const _tint = { r: 1, g: 1, b: 1 };
