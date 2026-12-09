// ---------------------------------------------------------------------------
// src/cs3d/smokeVolumes.js
// CS2-style volumetric smoke: a raymarched cloud lit by the map's sun and sky,
// eroded into billows by drifting noise, drawn at half resolution and blended
// into the frame between the world and the viewmodel.
//
// Replaces the flat-coloured billboard cards (smokeCards.js) wherever the
// renderer can hand over its depth buffer; the cards stay as the fallback
// where it cannot (MSAA on, or no HDR scene target).
//
// WHERE THE COST WENT, against the two earlier attempts:
//
//   No second map draw. The first raymarch here re-rendered the whole map into
//   a depth target every frame (393 draws, 3.7M triangles on Nuke) because the
//   MSAA depth it had could not be read. The scene target now carries a
//   readable depth texture (look.js setupBloom), so the march stops at walls
//   for the price of one texture read.
//
//   No light march. Lighting a volume properly means marching toward the sun
//   from every sample; the reference port does 16 steps per sample, ~2,500
//   density lookups per pixel. Here the sun and sky transmittance are baked
//   per voxel on the CPU when the cloud changes (smokeField.js) and come back
//   in the SAME texture fetch as the density. A step is two 3D fetches: the
//   field and one noise read.
//
//   Half resolution, fixed step count, early exit once the ray is opaque, and
//   only the cloud's own box is rasterised, so a smoke at the edge of the
//   screen costs the pixels it covers.
//
// THE LOOK, and where each part comes from:
//
//   Shape        the flood fill (shared/sim3d/smokeVolume.js), splatted soft
//   Billows      inverted-Worley noise eroding the edges harder than the core,
//                drifting slowly upward, two scales
//   Sun          baked transmittance toward the sun (self-shadowing), a
//                forward-peaked phase function so it glows when backlit
//   Sky          baked transmittance upward x the map's ambient cube at the
//                cloud (its probe grid), so a smoke under a roof is darker
//   Map shadow   the sun's own shadow map, read along the march, so the
//                shadow of a building falls across a cloud where it falls
//                across the ground (`mapShadow` in `_buildMaterial`)
//   Colour       near-white albedo, the team tint as hue only (CS2's own
//                values, nadeEffects SMOKE_TINT)
//
// Positions are SCENE units (y up), 1 unit = 1 game unit.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import {
  Break,
  Discard,
  Fn,
  If,
  Loop,
  cameraPosition,
  clamp,
  dot,
  exp,
  float,
  floor,
  fract,
  int,
  ivec2,
  max,
  min,
  mix,
  mrt,
  positionWorld,
  pow,
  property,
  renderGroup,
  screenCoordinate,
  smoothstep,
  sqrt,
  step,
  texture,
  texture3D,
  textureLoad,
  uniform,
  vec2,
  vec3,
  vec4
} from 'three/webgpu';
import { bakeCloudNoise, bakeSmokeField, FIELD_RES, NOISE_RES } from './smokeField.js';
import { sourceToScene } from '../../shared/sim3d/units.js';

/** March steps per pixel across the cloud's box. The ray is opaque well before this inside a cloud. */
const STEPS = 40;
/**
 * Where a ray first meets smoke it goes back one step and takes this many
 * steps a FINE_DIV-th the length, then carries on as before.
 *
 * A cloud with a skin (EDGE) is opaque within a step or two of its surface,
 * so what a pixel shows is the light at the first sample inside, and with
 * even steps of ~9 units that sample is anywhere in the first 9 units: the
 * per-pixel start offset that hides banding came out as a woven hatch over
 * the whole surface. Walking the surface in quarter steps puts the first
 * sample within ~2 units of it for every pixel, and the hatch is gone. It
 * costs the rays that hit a cloud sixteen samples; most of them end there.
 */
const FINE_STEPS = 16;
const FINE_DIV = 4;
/** Fraction of the drawing buffer the clouds are marched at. `?smokeres=1` for full. */
const DEFAULT_SCALE = 0.5;

/**
 * Noise scales, per game unit. The noise has three cells to a tile, so these
 * are billows ~50 units across with ~18 unit lumps on them: about a third and
 * a tenth of a cloud, which is the grain CS2's smoke has. At the 210 and 70
 * these were, one billow was half the cloud and the edge had no lumps at all.
 */
const NOISE_FREQ_BIG = 1 / 150;
const NOISE_FREQ_FINE = 1 / 54;
/** Drift, noise tiles a second: a slow rise with a little sideways roll. */
const WIND_BIG = [0.004, 0.012, 0.003];
const WIND_FINE = [-0.01, 0.03, 0.008];
/** How hard the noise bites into the thin parts of the cloud, 0..1. */
const EROSION = 0.62;
/**
 * The end of a smoke: what is eaten off the cloud's shape by the last moment
 * of its closing fade, at the middle of a lump and in the creases between
 * lumps. Thinning the density alone did nothing for the eye until the final
 * tenth of a second (a skin that stops the view at full density still stops
 * it at a quarter), so the cloud stood solid for a second and a half and
 * then blinked out. Eaten from the creases first it opens up, breaks into
 * lumps and those thin away.
 */
const THIN_CORE = 0.35;
const THIN_CREASE = 1.3;
/**
 * How wide the cloud's skin is, in the field's own 0..1: what is left of the
 * density after the noise has bitten goes from nothing to solid across this
 * much. The field falls from one to nothing over about 50 units at a cloud's
 * edge, so 0.14 is a skin some 7 units deep.
 *
 * The skin is the whole look. Without it (the density used as it came, a
 * linear fade) the cloud thinned out over those 50 units and had no surface:
 * an airbrushed blob you could see the wall through for a third of its
 * width, with nothing for the light to model. CS2's smoke is solid to a
 * lumpy surface and gone a hand's width past it.
 */
const EDGE = 0.14;
/**
 * Extinction at full density for the eye, per game unit. Well above the
 * bake's SMOKE_SIGMA, which is what LIGHT feels (softened there on purpose,
 * for multiple scattering): a skin 7 units deep has to stop the view on its
 * own, or the surface is see-through again however sharp it is.
 */
const VIEW_SIGMA = 0.13;
/** How much the noise thins the solid core too, 0..1. Little: the core is a wall. */
const CORE_BREAKUP = 0.2;
/**
 * Lump self-shadow: the cloud's shape is read again this far toward the sun,
 * and a point with smoke there keeps this share of the sun. The baked light
 * is too coarse (8+ unit voxels, and knows nothing of the noise) to shadow
 * one lump on the next; this is what gives each one a lit side and a dark
 * side, and the cloud a form.
 */
const LUMP_SHADOW_DIST = 14;
const LUMP_SHADOW = 0.3;
/** The share of the sky a point takes however deep under the cloud it is. */
const SKY_FLOOR = 0.3;

/** Albedo of the smoke itself: CS2's is a light grey, never pure white. */
const ALBEDO = 0.86;
/** Forward and back lobes of the phase function, and how much of the back one. */
const PHASE_G_FWD = 0.55;
const PHASE_G_BACK = -0.25;
const PHASE_BACK_MIX = 0.35;

/**
 * How much the sun and the sky light the smoke, against the map's own numbers.
 * The sun's colour is used as given (its analytic intensity is ~60 on Nuke and
 * is not a light multiplier, see cs3d-grenade-fx), so this is the scale.
 * `?smokesun=` and `?smokeamb=` dial them live.
 */
const SUN_GAIN = 0.65;
const AMBIENT_GAIN = 0.9;
/**
 * Saturation kept from the map's light, 0..1: all of it.
 *
 * Measured off the user's CS2 shots (scene-linear, the map's tone curve
 * undone, inside the cloud's outline): the game's smoke takes the colour of
 * the place it stands in. On Mirage and Dust2 it is sand, red/green 1.35-1.39
 * and blue/green 0.57-0.60; on Nuke it is grey-olive. At 0.12 and 0.3 these
 * kept ours the same warm white everywhere (1.18 and 0.85), and with the
 * gains at 1.8 and 1.3 it was 1.7-2.3 times as bright as the game's on
 * Dust2, Mirage and Nuke. At full colour and the gains above, Mirage comes
 * out at (148, 120, 97) on screen against the game's (152, 122, 89), and the
 * sunlit-to-shaded spread matches on both. The gains sit a little above that
 * fit (about 1.15 times the game's brightness): the game's cloud on Inferno
 * was brighter than this model gives there, and nothing in the light at that
 * spot explains it.
 */
const AMBIENT_SAT = 1;
const SUN_SAT = 1;
/** How much of the team's hue (nadeEffects SMOKE_TINT) the cloud takes, 0..1. */
const TINT_MIX = 0.4;

/**
 * The least light a cloud in the map's shadow gets, as a share of the sun and
 * from all round: the daylight the yard next door bounces into the shade.
 *
 * The ambient cubes alone leave it out in deep shade. Lit by them and nothing
 * else, a smoke in a doorway on Inferno came out charcoal brown, well under
 * the plaster walls beside it. sunlight.js INDOOR is the same correction for
 * the gun in hand.
 *
 * It is a FLOOR under the ambient light (the two are summed in quadrature),
 * not an amount on top. Added on top at 0.3 it lifted a cloud in open shade,
 * where the cubes are bright already, to within a tenth of the sunlit part:
 * a building's shadow lay across the ground and stopped at the smoke.
 *
 * A share of SUN_GAIN, so it was 0.15 when that was 1.8: 0.29 keeps the fill
 * where it stood against the sky light when both gains came down.
 */
const SHADE_FILL = 0.29;
/** The least of that fill a fold of the cloud gets. With the sky's own 0.18 the shaded cloud was a mottle of dirty creases. */
const FILL_FLOOR = 0.72;
/**
 * The sun map is read at sixteen points this many of its texels apart, with
 * the smooth weights of a cubic spline. A texel is about a unit, and a shadow
 * edge that sharp across a cloud is a ruled line; light in smoke spreads, so
 * the edge is some 16 units soft. Four points and straight blending were not
 * enough: the first sample of smoke lies up to two units deeper from one
 * pixel to the next (the march's start offset), a quarter of a 10 unit edge,
 * and the edge came out as a woven hatch.
 */
const SUN_MAP_CELL = 8;
/** Units along the sun a point may be behind the map's surface and still count as lit. */
const SUN_MAP_BIAS = 6;
/**
 * Units along the ray between reads of the map's shadow, blended in between
 * (`march`). At 40 a pergola's beams, narrower than that, fell between reads
 * and drew bands round the cloud; at 10 it matches a read at every step, and
 * the march timed the same at both (about 1 ms, Mirage, a cloud half the screen).
 */
const SUN_MAP_REACH = 10;

/** Seconds between re-bakes while an HE is still pulling a cloud about. */
const REBAKE_SECONDS = 1 / 15;

/**
 * The clouds' shadow on the map (`renderShadows`): one square, seen from the
 * sun, texels a side and the half-width it covers. 4 units a texel; a cloud's
 * shadow is soft by tens of units, and the filter smooths what is left.
 */
const SHADOW_SIZE = 1024;
const SHADOW_EXTENT = 2048;
/** How far ahead of the camera the square is centred, as a share of its half-width (bodyShadows.js NEAR_LEAD). */
const SHADOW_LEAD = 0.35;
/** The shadow camera stands this far toward the sun from the square's centre. */
const SHADOW_DEPTH = 4096;
/** Steps through a cloud along the sun. Its whole depth, every texel: the shadow wants the column's total, not a surface. */
const SHADOW_STEPS = 24;
/**
 * Extinction toward the sun, per unit at full density. The view's (VIEW_SIGMA)
 * times the share the bake gives the sun (smokeField.js SUN_SIGMA_SCALE): a
 * cloud scatters most of the sun forward, so less of it is lost on the way
 * through than a line of sight loses. The core still stops all but a few
 * percent; the frayed edge lets most through.
 */
const SHADOW_SIGMA = 0.045;
/** Depths along the sun are stored in thousands of units, so half floats hold them. */
const SHADOW_Z = 1000;
/**
 * A point is in a cloud's shadow by how far past the cloud's middle (along
 * the sun) it lies: fully this many units past it, not at all as far short of
 * it. A wall on the sun's side of a smoke is not shaded by it.
 */
const SHADOW_SPREAD = 70;
/**
 * The sun that still reaches the ground under the thickest cloud: what the
 * cloud scatters on downward rather than stops. Without it the shadow came out
 * as dark as a building's, a black disc beside the brightest thing on screen.
 */
const SHADOW_THROUGH = 0.2;

/**
 * The cloud's shape at a field sample: what the noise and the end of its life
 * leave of its density, under zero outside the surface. The march, its lump
 * probe and the shadow pass all ask this, and have to agree.
 */
function shapeAt(f, n, cu, P) {
  return f.r
    .mul(clamp(cu.grow.sub(f.a).mul(5), 0, 1))
    .sub(n.oneMinus().mul(P.erosion))
    .sub(cu.thin.mul(mix(THIN_CORE, THIN_CREASE, n.oneMinus())));
}

/** Rec. 709 luma, for keeping the team tint to hue only. */
const LUMA = [0.2126, 0.7152, 0.0722];

/** Pull a colour toward its own luma, keeping `keep` of its saturation. */
function desaturate(c, keep) {
  const l = c.r * LUMA[0] + c.g * LUMA[1] + c.b * LUMA[2];
  return c.setRGB(l + (c.r - l) * keep, l + (c.g - l) * keep, l + (c.b - l) * keep);
}

let _noise = null;
/** The shared cloud noise, baked once (~0.25 s): call during the map load. */
export function smokeNoiseTexture() {
  if (_noise) return _noise;
  const n = NOISE_RES;
  const tex = new THREE.Data3DTexture(bakeCloudNoise(n), n, n, n);
  tex.format = THREE.RedFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.wrapR = THREE.RepeatWrapping;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  _noise = tex;
  return tex;
}

const _unitBox = new THREE.BoxGeometry(1, 1, 1);
const _sUp = new THREE.Vector3(0, 1, 0);
const _sr = new THREE.Vector3();
const _su = new THREE.Vector3();
const _sc = new THREE.Vector3();
const _sf = new THREE.Vector3();
const _sm = new THREE.Matrix4();

/** Finished clouds kept for the next smokes: a 48³ texture and two materials each. */
const SPARE_VOLUMES = 4;

/**
 * One cloud. Same surface as SmokeCards (setCells / setFrame / dispose, a
 * `mesh` and a `box`), so nadeEffects drives either without knowing which.
 */
export class SmokeVolume {
  constructor(pass) {
    this.pass = pass;
    const n = FIELD_RES;
    this.data = new Uint8Array(n * n * n * 4);
    // Created once and refilled in place: see FIELD_RES for why.
    const tex = new THREE.Data3DTexture(this.data, n, n, n);
    tex.format = THREE.RGBAFormat;
    tex.type = THREE.UnsignedByteType;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.wrapR = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.unpackAlignment = 1;
    tex.needsUpdate = true;
    this.texture = tex;

    this.u = {
      boxMin: uniform(new THREE.Vector3()),
      boxSize: uniform(new THREE.Vector3(1, 1, 1)),
      alpha: uniform(1),
      /** How far the cloud has come apart at the end of its life, 0..1 (THIN_CORE). */
      thin: uniform(0),
      grow: uniform(1),
      tint: uniform(new THREE.Color(1, 1, 1)),
      ambient: uniform(new THREE.Color(0.35, 0.36, 0.38)),
      /** How much of the sun reaches where the cloud stands at all, 0..1 (SmokeVolumePass.sunAt). */
      sunShade: uniform(1)
    };
    this.material = pass._buildMaterial(tex, this.u);
    /** The march reads the sun's shadow map itself; `sunShade` is not needed then. */
    this.sunMapped = !!this.material.userData.sunMap;
    this.mesh = new THREE.Mesh(_unitBox, this.material);
    this.mesh.name = 'smoke-volume';
    this.mesh.renderOrder = 6;
    // The same box again for the pass that rebuilds the cloud at full
    // resolution (SmokeVolumePass._upsampleMaterial): only the pixels a cloud
    // can be on are worked out.
    this.cover = new THREE.Mesh(_unitBox, pass._upsample);
    this.cover.name = 'smoke-volume-cover';
    // And once more for its shadow on the map, seen from the sun (`renderShadows`).
    this.shadowMaterial = pass._buildShadowMaterial(tex, this.u);
    this.shadowMesh = new THREE.Mesh(_unitBox, this.shadowMaterial);
    this.shadowMesh.name = 'smoke-volume-shadow';
    this.shadowMesh.frustumCulled = false;
    this.box = { cx: 0, cy: 0, cz: 0, s: 0 };
    this._args = null;
    this._dirty = false;
    this._bakedAt = -Infinity;
    pass.volumes.add(this);
    pass.scene.add(this.mesh);
    pass.coverScene.add(this.cover);
    pass.shadowScene.add(this.shadowMesh);
  }

  /**
   * The fill, and whatever an HE is doing to it. Same arguments as
   * SmokeCards.setCells. Re-baking is throttled while a blast keeps calling
   * this every frame; the pass flushes the last call before it draws.
   */
  setCells(vol, weightOf = null, pulls = null, holes = null) {
    this._args = { vol, weightOf, pulls, holes };
    this._dirty = true;
    if (performance.now() / 1000 - this._bakedAt >= REBAKE_SECONDS) this._bake();
  }

  /** Bake now if a throttled call is waiting. */
  flush() {
    if (this._dirty && performance.now() / 1000 - this._bakedAt >= REBAKE_SECONDS) this._bake();
  }

  _bake() {
    if (!this._args) return;
    this._dirty = false;
    this._bakedAt = performance.now() / 1000;
    const { vol, weightOf, pulls, holes } = this._args;
    const field = bakeSmokeField({ vol, weightOf, pulls, holes, toSun: this.pass.toSunArray() });
    this.data.set(field.data);
    this.texture.needsUpdate = true;
    const [mx, my, mz] = field.min;
    const [sx, sy, sz] = field.size;
    this.u.boxMin.value.set(mx, my, mz);
    this.u.boxSize.value.set(sx, sy, sz);
    this.mesh.position.set(mx + sx / 2, my + sy / 2, mz + sz / 2);
    this.mesh.scale.set(sx, sy, sz);
    this.mesh.updateMatrixWorld();
    this.cover.position.copy(this.mesh.position);
    this.cover.scale.copy(this.mesh.scale);
    this.cover.updateMatrixWorld();
    this.shadowMesh.position.copy(this.mesh.position);
    this.shadowMesh.scale.copy(this.mesh.scale);
    this.shadowMesh.updateMatrixWorld();
    this.box = { cx: mx + sx / 2, cy: my + sy / 2, cz: mz + sz / 2, s: Math.max(sx, sy, sz) };
    // A cloud taken from the spares shows nothing until it is its own again.
    this.mesh.visible = this.cover.visible = this.shadowMesh.visible = true;
    this.pass.ambientAt(this.box.cx, this.box.cy, this.box.cz, this.u.ambient.value);
    // The canister's own height, not the box's middle: the question is put to
    // the floor the cloud stands on.
    const seat = vol?.origin ? sourceToScene(vol.origin.x, vol.origin.y, vol.origin.z)[1] + 24 : my + sy / 2;
    // Only without the sun's shadow map: the floor lookups are slow (15 ms and
    // more apiece on a large map), and the map answers for every point anyway.
    this.u.sunShade.value = this.sunMapped ? 1 : this.pass.sunAt(this.box.cx, seat, this.box.cz, Math.min(sx, sz) * 0.2);
  }

  /** The per-frame curves: how far the cloud has unfolded, how thick it is, its team's tint. */
  setFrame({ grow = 1, alpha = 1, thin = 0, tint = null }) {
    this.u.grow.value = grow;
    this.u.alpha.value = alpha;
    // Slow to start: the first third of the fade only loosens the surface.
    this.u.thin.value = Math.pow(Math.min(1, Math.max(0, thin)), 1.5);
    if (tint) {
      // Hue only: divide the tint's own luma back out, then take part of it.
      const l = tint.r * LUMA[0] + tint.g * LUMA[1] + tint.b * LUMA[2] || 1;
      const k = this.pass.tintMix;
      this.u.tint.value.setRGB(1 + (tint.r / l - 1) * k, 1 + (tint.g / l - 1) * k, 1 + (tint.b / l - 1) * k);
    }
  }

  /**
   * This cloud is over. It is kept for the next smoke rather than thrown
   * away (SmokeVolumePass.keep): the march is a 24,000 character shader, and
   * building it and its shadow twin again for every smoke that went off
   * froze the frame each time.
   */
  dispose() {
    this.pass.volumes.delete(this);
    this.mesh.removeFromParent();
    this.cover.removeFromParent();
    this.shadowMesh.removeFromParent();
    if (this.pass.keep(this)) return;
    this.destroy();
  }

  /** Give the GPU's share back for good. */
  destroy() {
    this.material.dispose();
    this.shadowMaterial.dispose();
    this.texture.dispose();
  }

  /** Out of the spares and into the pass again, drawing nothing until its first bake. */
  reuse() {
    this._args = null;
    this._dirty = false;
    this._bakedAt = -Infinity;
    this.box = { cx: 0, cy: 0, cz: 0, s: 0 };
    this.mesh.visible = this.cover.visible = this.shadowMesh.visible = false;
    const pass = this.pass;
    pass.volumes.add(this);
    pass.scene.add(this.mesh);
    pass.coverScene.add(this.cover);
    pass.shadowScene.add(this.shadowMesh);
    return this;
  }
}

/**
 * The clouds' own pass. One per renderer.
 *
 * `render(camera)` is called INSIDE the scene pass, after the world and before
 * the viewmodel (look.js createMapRenderer's `afterWorld`): it marches every
 * cloud into a half-res target, then blends that over the scene target. The
 * world occludes the smoke through the depth texture, and the gun, drawn
 * after, is in front of it.
 */
export class SmokeVolumePass {
  /**
   * @param {THREE.WebGPURenderer} renderer
   * @param {{ scale?: number, params?: URLSearchParams }} [opts]
   */
  constructor(renderer, { scale, params } = {}) {
    this.renderer = renderer;
    const p = params || new URLSearchParams(globalThis.location?.search || '');
    const num = (k, d) => {
      const v = Number(p.get?.(k));
      return p.has?.(k) && Number.isFinite(v) && v > 0 ? v : d;
    };
    this.scale = scale ?? Math.min(1, num('smokeres', 1 / DEFAULT_SCALE) ** -1);
    // Live dials for matching the game's colour (`?smokesat=`, `?smokesunsat=`, `?smoketint=`).
    this.ambientSat = num('smokesat', AMBIENT_SAT);
    this.sunSat = num('smokesunsat', SUN_SAT);
    this.tintMix = num('smoketint', TINT_MIX);
    this.scene = new THREE.Scene();
    this.scene.name = 'smoke-volumes';
    this.coverScene = new THREE.Scene();
    this.coverScene.name = 'smoke-volume-covers';
    this.shadowScene = new THREE.Scene();
    this.shadowScene.name = 'smoke-volume-shadows';
    this._upsample = null;
    this.volumes = new Set();
    this.target = null;
    this.depthTexture = null;
    this._toSun = new THREE.Vector3(0.3, 0.8, 0.4).normalize();
    this._probe = () => null;
    this._sunShade = null;
    this._sunLight = () => null;
    this._fallbackAmbient = new THREE.Color(0.32, 0.34, 0.37);
    this._cube = new Float32Array(18);
    this.u = {
      toSun: uniform(this._toSun.clone()),
      sunColor: uniform(new THREE.Color(1, 0.95, 0.88)),
      camForward: uniform(new THREE.Vector3(0, 0, -1)),
      time: uniform(0),
      /** The scene depth texture's size in pixels; the march is at a fraction of it. */
      depthSize: uniform(new THREE.Vector2(1, 1)),
      /** The march's own size in pixels. */
      marchSize: uniform(new THREE.Vector2(1, 1)),
      /** How far apart, in depth texels, the two samples a march pixel takes of its block along each axis are: 1, or 0 when the march is at full size. */
      blockStep: uniform(1),
      /** near x far, far, far - near: a depth buffer value to a distance (`_distance`). */
      depth: uniform(new THREE.Vector3(1, 1, 1)),
      sunGain: uniform(num('smokesun', SUN_GAIN)),
      ambGain: uniform(num('smokeamb', AMBIENT_GAIN)),
      // The shape's own numbers, as uniforms so they can be turned live.
      edge: uniform(EDGE),
      erosion: uniform(EROSION),
      sigma: uniform(VIEW_SIGMA),
      core: uniform(CORE_BREAKUP),
      lumpShadow: uniform(LUMP_SHADOW),
      lumpDist: uniform(LUMP_SHADOW_DIST),
      skyFloor: uniform(SKY_FLOOR),
      shadeFill: uniform(num('smokefill', SHADE_FILL)),
      fillFloor: uniform(FILL_FLOOR),
      sunMapReach: uniform(SUN_MAP_REACH),
      /** World to the sun shadow map (three's `shadow.matrix`), and the map's size in texels. */
      sunMatrix: uniform(new THREE.Matrix4()),
      sunMapSize: uniform(4096),
      /** SUN_MAP_BIAS as a step of the map's depth. */
      sunMapBias: uniform(0),
      freq: uniform(new THREE.Vector2(NOISE_FREQ_BIG, NOISE_FREQ_FINE))
    };
    this._clear = new THREE.Color();
    this._buildShadows(renderer, num);
  }

  /**
   * The clouds' shadow on the map: a square seen from the sun, holding per
   * texel the cloud the sun has to come through there (R, its optical depth)
   * and where along the sun that cloud is (G, the optical depth times its
   * depth: `shadowNode` divides). Additive, so two clouds on one line add up.
   *
   * Built with the pass, not at `attach`: the map's materials compile the
   * lookup in before the scene target exists, and with no clouds the square
   * is all zero, which reads as no shadow.
   */
  _buildShadows(renderer, num) {
    const rt = new THREE.RenderTarget(SHADOW_SIZE, SHADOW_SIZE, {
      type: THREE.HalfFloatType,
      format: THREE.RGFormat,
      depthBuffer: true,
      samples: 0,
      generateMipmaps: false
    });
    rt.texture.minFilter = THREE.LinearFilter;
    rt.texture.magFilter = THREE.LinearFilter;
    rt.texture.generateMipmaps = false;
    this.shadowRT = rt;
    const cam = (this.shadowCamera = new THREE.OrthographicCamera(-SHADOW_EXTENT, SHADOW_EXTENT, SHADOW_EXTENT, -SHADOW_EXTENT, 1, 2 * SHADOW_DEPTH));
    if (renderer?.coordinateSystem !== undefined) cam.coordinateSystem = renderer.coordinateSystem;
    cam.updateProjectionMatrix();
    const gpu = renderer?.coordinateSystem === THREE.WebGPUCoordinateSystem;
    // Clip space to the square's texture: u right, v down (bodyShadows.js).
    this._shadowToTexture = new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, -0.5, 0, 0.5, 0, 0, gpu ? 1 : 0.5, gpu ? 0 : 0.5, 0, 0, 0, 1);
    // In three's shared render group: the map's ~400 batches read these, and
    // a uniform of their own group that moves with the camera puts every one
    // of them through a full refresh each frame (bodyShadows.js).
    this.su = {
      matrix: uniform(new THREE.Matrix4()).setGroup(renderGroup),
      center: uniform(new THREE.Vector3()).setGroup(renderGroup),
      toSun: uniform(this._toSun.clone()).setGroup(renderGroup),
      sigma: uniform(num('smokeshadow', SHADOW_SIGMA)).setGroup(renderGroup)
    };
    this._shadowEmpty = true;
    this._shadowNodes = new WeakMap();
  }

  /**
   * TSL: how much of the sun the clouds let through to a point, 0..1.
   * One node per position node, shared by every material that asks.
   * @param pos  TSL vec3, the point in the map's space (default: the surface's own)
   */
  shadowNode(pos = positionWorld) {
    let n = this._shadowNodes.get(pos);
    if (n) return n;
    const S = this.su;
    n = Fn(() => {
      const q = S.matrix.mul(vec4(pos, 1)).xy.toVar();
      const v = texture(this.shadowRT.texture, q);
      const tau = v.r;
      const mid = v.g.div(max(tau, 1e-4));
      const z = dot(pos.sub(S.center), S.toSun).div(SHADOW_Z);
      // How much of the cloud lies between the point and the sun.
      const past = clamp(mid.sub(z).mul(SHADOW_Z / (2 * SHADOW_SPREAD)).add(0.5), 0, 1);
      // Faded out over the square's last few percent, so a cloud crossing its edge does not cut off.
      const edge = clamp(min(min(q.x, q.y), min(q.x.oneMinus(), q.y.oneMinus())).mul(25), 0, 1);
      return exp(tau.mul(past).mul(edge).negate()).mul(1 - SHADOW_THROUGH).add(SHADOW_THROUGH);
    })();
    this._shadowNodes.set(pos, n);
    return n;
  }

  /** One cloud's shadow: its density summed along the sun through every texel it covers. */
  _buildShadowMaterial(fieldTex, cu) {
    const P = this.u;
    const S = this.su;
    const field = texture3D(fieldTex);
    const noise = texture3D(smokeNoiseTexture());
    const body = Fn(() => {
      // The camera looks down the sun, so this fragment is where the column
      // through it enters the box; out the far side is where it leaves.
      const rd = S.toSun.negate().toVar();
      const ro = positionWorld.toVar();
      const bmax = cu.boxMin.add(cu.boxSize);
      const inv = vec3(1).div(rd);
      const ta = cu.boxMin.sub(ro).mul(inv);
      const tb = bmax.sub(ro).mul(inv);
      const tmax = max(ta, tb);
      const tFar = max(min(min(tmax.x, tmax.y), tmax.z), 0);
      const dt = tFar.div(SHADOW_STEPS).toVar();
      const t = dt.mul(0.5).toVar();
      const tau = float(0).toVar();
      const zSum = float(0).toVar();
      const windBig = vec3(...WIND_BIG).mul(P.time);
      const windFine = vec3(...WIND_FINE).mul(P.time);
      Loop({ start: 0, end: SHADOW_STEPS, type: 'int', condition: '<' }, () => {
        const p = ro.add(rd.mul(t));
        const f = field.uv(p.sub(cu.boxMin).div(cu.boxSize));
        If(f.r.greaterThan(0.004), () => {
          const nBig = noise.uv(p.mul(P.freq.x).add(windBig)).r;
          const nFine = noise.uv(p.mul(P.freq.y).add(windFine)).r;
          const n = nBig.mul(0.6).add(nFine.mul(0.4));
          const dens = smoothstep(0, P.edge, shapeAt(f, n, cu, P)).mul(mix(P.core.oneMinus(), 1, n)).mul(cu.alpha);
          const d = dens.mul(S.sigma).mul(dt);
          tau.addAssign(d);
          zSum.addAssign(d.mul(dot(p.sub(S.center), S.toSun).div(SHADOW_Z)));
        });
        t.addAssign(dt);
      });
      return vec4(tau, zSum, 0, 1);
    });
    const mat = new THREE.NodeMaterial();
    mat.name = 'SmokeShadow';
    mat.fragmentNode = body();
    mat.side = THREE.FrontSide;
    mat.transparent = true;
    mat.depthTest = false;
    mat.depthWrite = false;
    mat.toneMapped = false;
    mat.fog = false;
    mat.blending = THREE.CustomBlending;
    mat.blendSrc = THREE.OneFactor;
    mat.blendDst = THREE.OneFactor;
    mat.blendSrcAlpha = THREE.OneFactor;
    mat.blendDstAlpha = THREE.OneFactor;
    return mat;
  }

  /**
   * Draw the clouds' shadow for this frame. Call BEFORE the world: the map's
   * sun term reads it. Nothing is drawn while there is no cloud, and the
   * square is cleared once when the last one goes.
   * @param {THREE.Camera} camera
   */
  renderShadows(camera) {
    const r = this.renderer;
    if (!r || !camera || !this.shadowRT) return;
    let any = false;
    for (const v of this.volumes) {
      v.flush();
      if (v.u.alpha.value > 0.001 && v.u.grow.value > 0) any = true;
    }
    if (!any && this._shadowEmpty) return;
    const prevTarget = r.getRenderTarget();
    const prevAuto = r.autoClear;
    r.getClearColor(this._clear);
    const prevAlpha = r.getClearAlpha();
    try {
      r.setClearColor(0x000000, 0);
      r.setRenderTarget(this.shadowRT);
      if (!any) {
        r.clear();
        this._shadowEmpty = true;
        return;
      }
      this.u.time.value = performance.now() / 1000;
      // Centred ahead of the camera and snapped to whole texels, so the
      // shadow holds still while the camera moves (bodyShadows.js Cascade).
      const dir = this.su.toSun.value.copy(this._toSun);
      _sr.crossVectors(_sUp, dir);
      if (_sr.lengthSq() < 1e-6) _sr.set(1, 0, 0);
      _sr.normalize();
      _su.crossVectors(dir, _sr);
      camera.getWorldPosition(_sc);
      camera.getWorldDirection(_sf);
      _sc.addScaledVector(_sf, SHADOW_EXTENT * SHADOW_LEAD);
      const texel = (2 * SHADOW_EXTENT) / SHADOW_SIZE;
      const a = _sc.dot(_sr);
      const b = _sc.dot(_su);
      _sc.addScaledVector(_sr, Math.round(a / texel) * texel - a);
      _sc.addScaledVector(_su, Math.round(b / texel) * texel - b);
      this.su.center.value.copy(_sc);
      const cam = this.shadowCamera;
      cam.position.copy(_sc).addScaledVector(dir, SHADOW_DEPTH);
      _sm.makeBasis(_sr, _su, dir);
      cam.quaternion.setFromRotationMatrix(_sm);
      cam.updateMatrixWorld(true);
      this.su.matrix.value.multiplyMatrices(this._shadowToTexture, cam.projectionMatrix).multiply(cam.matrixWorldInverse);
      r.autoClear = true;
      r.render(this.shadowScene, cam);
      this._shadowEmpty = false;
    } finally {
      r.setClearColor(this._clear, prevAlpha);
      r.autoClear = prevAuto;
      r.setRenderTarget(prevTarget);
    }
  }

  /**
   * Take the scene target and its depth from the bloom pass (look.js). With
   * no readable depth (MSAA on, or no HDR target) the pass stays disabled and
   * the smoke falls back to cards.
   */
  attach(bloomPass) {
    this.target = bloomPass?.target || null;
    this.depthTexture = bloomPass?.depthTexture || null;
    if (!this.enabled) return;
    const size = this._size();
    const full = this._fullSize();
    // Unused depth buffers, and required: three r169 gives every render
    // target a depth attachment, and with depthBuffer false it never sets that
    // attachment's load op. WebGPU rejects the pass, and because the frame
    // goes up in one submit (threePatches.js), the whole frame with it: a
    // black screen.
    const target = (w, h, count = 1) => {
      const rt = new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: true, samples: 0, count, generateMipmaps: false });
      for (const t of rt.textures) {
        t.minFilter = THREE.NearestFilter;
        t.magFilter = THREE.NearestFilter;
        t.generateMipmaps = false;
      }
      return rt;
    };
    // The nearest and the farthest thing in each march pixel's block of the screen.
    this.rangeRT = target(size.x, size.y);
    // The march, two layers of it (see `_buildMaterial`). The names are how
    // three finds which attachment an output goes to.
    this.smokeRT = target(size.x, size.y, 2);
    this.smokeRT.textures[0].name = 'output';
    this.smokeRT.textures[1].name = 'near';
    // The clouds again at the screen's own size.
    this.fullRT = target(full.x, full.y);

    this._range = new THREE.QuadMesh(this._quadMaterial('SmokeDepthRange', this._rangeNode()));
    this._upsample = this._quadMaterial('SmokeUpsample', this._upsampleNode());
    this._upsample.side = THREE.BackSide;
    for (const v of this.volumes) v.cover.material = this._upsample;

    const blit = this._quadMaterial(
      'SmokeApply',
      Fn(() => {
        const v = textureLoad(this.fullRT.texture, ivec2(floor(screenCoordinate.xy)));
        If(v.a.lessThan(0.002), () => {
          Discard();
        });
        return v;
      })()
    );
    blit.transparent = true;
    // Premultiplied over.
    blit.blending = THREE.CustomBlending;
    blit.blendSrc = THREE.OneFactor;
    blit.blendDst = THREE.OneMinusSrcAlphaFactor;
    blit.blendSrcAlpha = THREE.OneFactor;
    blit.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
    this._blit = blit;
    this._quad = new THREE.QuadMesh(blit);
  }

  _quadMaterial(name, fragmentNode) {
    const m = new THREE.NodeMaterial();
    m.name = name;
    m.fragmentNode = fragmentNode;
    m.depthTest = false;
    m.depthWrite = false;
    m.toneMapped = false;
    m.fog = false;
    return m;
  }

  /** A depth buffer value as a distance from the camera's plane, in units. */
  _distance(depth) {
    const d = this.u.depth;
    return d.x.div(d.y.sub(depth.mul(d.z)));
  }

  /**
   * For one march pixel: the nearest and the farthest thing in the block of
   * screen pixels it stands for (R and G, distances).
   *
   * The march is at half size, so one of its pixels is four of the screen's,
   * and at the outline of anything in front of a cloud those four are two
   * different things: a player's shoulder and the wall thirty metres behind
   * it. Marched to one depth, the pixel is right for one of them and wrong for
   * the other, and the outline of every player standing before a smoke came
   * out in two-pixel steps, with a railing or a rifle barrel one pixel wide
   * in or out by chance. So the march is told both depths and answers for
   * both (`near` and `output`), and `_upsampleNode` gives each screen pixel
   * the one that is its own.
   */
  _rangeNode() {
    const P = this.u;
    const depthTex = this.depthTexture;
    return Fn(() => {
      const first = floor(floor(screenCoordinate.xy).add(0.5).mul(P.depthSize.div(P.marchSize)).sub(P.blockStep.mul(0.5))).toVar();
      const last = P.depthSize.sub(1);
      const at = (ox, oy) => this._distance(textureLoad(depthTex, ivec2(clamp(first.add(vec2(ox, oy).mul(P.blockStep)), vec2(0), last))).x);
      const a = at(0, 0);
      const b = at(1, 0);
      const c = at(0, 1);
      const d = at(1, 1);
      return vec4(min(min(a, b), min(c, d)), max(max(a, b), max(c, d)), 0, 1);
    })();
  }

  /**
   * One screen pixel of the clouds, from the march's four pixels round it.
   *
   * Each of the four knows the smoke before the nearest thing in its block
   * and before the farthest. This pixel has one depth of its own: from each
   * of the four it takes the layer that depth belongs to (between the two if
   * it is between), and it listens less to one whose block has nothing at its
   * depth at all. In the open that is plain bilinear filtering; at an outline
   * it is the outline at the screen's own resolution.
   */
  _upsampleNode() {
    const P = this.u;
    const depthTex = this.depthTexture;
    const farTex = this.smokeRT.textures[0];
    const nearTex = this.smokeRT.textures[1];
    const rangeTex = this.rangeRT.texture;
    return Fn(() => {
      const px = floor(screenCoordinate.xy);
      const z0 = this._distance(textureLoad(depthTex, ivec2(px)).x).toVar();
      const st = px.add(0.5).mul(P.marchSize.div(P.depthSize)).sub(0.5);
      const base = floor(st).toVar();
      const fr = st.sub(base).toVar();
      const last = P.marchSize.sub(1);
      // How far off a block's own depths this pixel can be and still count as one of them.
      const tol = z0.mul(0.02).add(2);
      const acc = vec4(0).toVar();
      const sum = float(0).toVar();
      for (const [ox, oy] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1]
      ]) {
        const tc = ivec2(clamp(base.add(vec2(ox, oy)), vec2(0), last));
        const range = textureLoad(rangeTex, tc).xy;
        const k = clamp(z0.sub(range.x).div(max(range.y.sub(range.x), 1e-3)), 0, 1);
        const v = mix(textureLoad(nearTex, tc), textureLoad(farTex, tc), k);
        const off = max(max(range.x.sub(z0), z0.sub(range.y)), 0).div(tol);
        const w = (ox ? fr.x : fr.x.oneMinus())
          .mul(oy ? fr.y : fr.y.oneMinus())
          .div(off.mul(off).add(1))
          .add(1e-5);
        acc.addAssign(v.mul(w));
        sum.addAssign(w);
      }
      // The layers hold what is still seen THROUGH the smoke in their alpha
      // (see the blend in `_buildMaterial`); from here on it is coverage.
      const v = acc.div(sum);
      return vec4(v.rgb, v.a.oneMinus());
    })();
  }

  /** True when the volumes can be drawn here. */
  get enabled() {
    return Boolean(this.target && this.depthTexture);
  }

  /** The scene target's size: the depth texture's. */
  _fullSize() {
    const img = this.depthTexture?.image;
    return new THREE.Vector2(Math.max(1, img?.width || 1), Math.max(1, img?.height || 1));
  }

  /** The march's size. */
  _size() {
    const s = this._fullSize();
    return new THREE.Vector2(Math.max(1, Math.round(s.x * this.scale)), Math.max(1, Math.round(s.y * this.scale)));
  }

  /** The map's sun and ambient, as nadeEffects.setLight receives them. */
  setLight(light) {
    if (light?.toSun) {
      this._toSun.copy(light.toSun).normalize();
      this.u.toSun.value.copy(this._toSun);
      this.su.toSun.value.copy(this._toSun);
    }
    if (light?.color) {
      this._sunRaw = light.color.clone();
      desaturate(this.u.sunColor.value.copy(light.color), this.sunSat);
    }
    if (light?.ambient) this._fallbackAmbient.copy(light.ambient);
  }

  /** The map's baked ambient cubes (a getter: the grid streams in after load). */
  setProbeGrid(get) {
    this._probe = typeof get === 'function' ? get : () => get || null;
  }

  /**
   * Whether the sun reaches a floor at all: `(x, y, z) => 0..1 | null`, scene
   * units, null where there is no floor to ask (sunlight.js `floorSun`).
   *
   * The bake knows what the cloud does to its own light and nothing of the
   * map: without this a smoke thrown down a covered alley was lit like one in
   * the open yard, the brightest thing in the shade by a long way.
   */
  setSunShade(fn) {
    this._sunShade = typeof fn === 'function' ? fn : null;
  }

  /**
   * The map's sun, a getter for its DirectionalLight (sky.js `lighting.sun`).
   * Its shadow map holds the whole map from the sun's side, and a cloud built
   * while that map exists reads it point by point instead of taking one
   * number for all of itself (`setSunShade`).
   */
  setSunLight(get) {
    this._sunLight = typeof get === 'function' ? get : () => get || null;
  }

  /** The sun's depth map, or null: shadows off, or nothing has drawn with it yet. */
  _sunMap() {
    const light = this._sunLight();
    if (!light?.castShadow || this.renderer?.shadowMap?.enabled === false) return null;
    return light.shadow?.map?.depthTexture || null;
  }

  /** How much of the sun a cloud standing at a point gets: the floor under its middle and four points `r` out from it. */
  sunAt(x, y, z, r) {
    if (!this._sunShade) return 1;
    let sum = 0;
    let n = 0;
    for (const [dx, dz] of [
      [0, 0],
      [r, 0],
      [-r, 0],
      [0, r],
      [0, -r]
    ]) {
      const v = this._sunShade(x + dx, y, z + dz);
      if (v == null || !Number.isFinite(v)) continue;
      sum += v;
      n++;
    }
    return n ? Math.min(1, Math.max(0, sum / n)) : 1;
  }

  toSunArray() {
    return [this._toSun.x, this._toSun.y, this._toSun.z];
  }

  /** The sky light at a point: the probe grid's ambient cube, averaged, or the map's flat ambient. */
  ambientAt(x, y, z, out) {
    const grid = this._probe();
    if (grid?.sample) {
      const c = grid.sample(x, y, z, this._cube);
      let r = 0;
      let g = 0;
      let b = 0;
      for (let f = 0; f < 6; f++) {
        r += c[f * 3];
        g += c[f * 3 + 1];
        b += c[f * 3 + 2];
      }
      // The upward face counts double: a cloud is lit mostly from above.
      r = (r + c[6]) / 7;
      g = (g + c[7]) / 7;
      b = (b + c[8]) / 7;
      if (r + g + b > 0) return desaturate(out.setRGB(r, g, b), this.ambientSat);
    }
    return desaturate(out.copy(this._fallbackAmbient), this.ambientSat);
  }

  createVolume() {
    const spare = this._spare?.pop();
    return spare ? spare.reuse() : new SmokeVolume(this);
  }

  /** Take a finished cloud into the spares; false when there are enough (or the pass is going). */
  keep(volume) {
    if (this._gone) return false;
    const spare = (this._spare ||= []);
    if (spare.length >= SPARE_VOLUMES) return false;
    spare.push(volume);
    return true;
  }

  /** The march, for one cloud's field texture and uniforms. */
  _buildMaterial(fieldTex, cu) {
    const P = this.u;
    const field = texture3D(fieldTex);
    const noise = texture3D(smokeNoiseTexture());
    // The scene's depth, as the nearest and the farthest thing in this
    // pixel's block (`_rangeNode`). Loaded, not sampled, like the depth
    // texture it was made from: WebGPU will not put a depth texture behind a
    // filtering sampler, and three r169 hands it one (an invalid pipeline,
    // and with the frame in one submit, a black screen).
    const rangeTex = this.rangeRT.texture;
    /** The second layer: the smoke in front of the NEAREST thing in the block. */
    const nearOut = property('vec4');

    /**
     * How much of the sun the MAP lets through to a point, 0..1: the sun's
     * own shadow map (sky.js, the whole map from the sun's side, ~1 unit a
     * texel), so a building's shadow lies across a cloud exactly where it
     * lies across the ground under it. One number for the whole cloud
     * (`sunShade`) lit a smoke half in a doorway's shade from end to end.
     *
     * Sixteen reads on a coarse grid, spline weighted (SUN_MAP_CELL).
     * WebGPU loads the depth and compares by hand: a comparison sample needs
     * screen derivatives, which WGSL refuses inside the march's branches.
     */
    const sunMap = this._sunMap();
    const webgpu = this.renderer?.coordinateSystem === THREE.WebGPUCoordinateSystem;
    const mapShadow = sunMap
      ? (p) => {
          const sc = P.sunMatrix.mul(vec4(p, 1)).xyz;
          const uv = vec2(sc.x, sc.y.oneMinus());
          // The matrix leaves depth in [0.5, 1] on WebGPU (three's AnalyticLightNode does the same).
          const ref = (webgpu ? sc.z.mul(2).sub(1) : sc.z).sub(P.sunMapBias).toVar();
          const g = uv.mul(P.sunMapSize).div(SUN_MAP_CELL).sub(0.5);
          const base = floor(g).toVar();
          const fr = g.sub(base).toVar();
          const last = P.sunMapSize.sub(1);
          const tap = (ox, oy) => {
            const texel = clamp(base.add(vec2(ox, oy)).add(0.5).mul(SUN_MAP_CELL), vec2(0), vec2(last));
            if (webgpu) return step(ref, textureLoad(sunMap, ivec2(texel)).x);
            return texture(sunMap, texel.add(0.5).div(P.sunMapSize)).compare(ref);
          };
          // Cubic B-spline weights over the 4 x 4 points round the sample.
          const f1 = fr.oneMinus();
          const f2 = fr.mul(fr);
          const f3 = f2.mul(fr);
          const w = [
            f1.mul(f1).mul(f1).div(6).toVar(),
            f3.mul(3).sub(f2.mul(6)).add(4).div(6).toVar(),
            f3.mul(-3).add(f2.mul(3)).add(fr.mul(3)).add(1).div(6).toVar(),
            f3.div(6).toVar()
          ];
          let v = float(0);
          for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) v = v.add(w[i].x.mul(w[j].y).mul(tap(i - 1, j - 1)));
          const inside = uv.x.greaterThanEqual(0).and(uv.x.lessThanEqual(1)).and(uv.y.greaterThanEqual(0)).and(uv.y.lessThanEqual(1)).and(ref.lessThanEqual(1));
          return inside.select(v, float(1));
        }
      : null;

    // Henyey-Greenstein, times 4π so an isotropic medium reads 1.
    const hg = (c, g) => {
      const g2 = g * g;
      return float(1 - g2).div(pow(float(1 + g2).sub(c.mul(2 * g)), 1.5));
    };

    const march = Fn(() => {
      const ro = cameraPosition;
      const rd = positionWorld.sub(ro).normalize().toVar();
      const bmax = cu.boxMin.add(cu.boxSize);
      const inv = vec3(1).div(rd);
      const ta = cu.boxMin.sub(ro).mul(inv);
      const tb = bmax.sub(ro).mul(inv);
      const tmin = min(ta, tb);
      const tmax = max(ta, tb);
      const tNear = max(max(max(tmin.x, tmin.y), tmin.z), 0).toVar();
      const tFar = min(min(tmax.x, tmax.y), tmax.z).toVar();

      // The world ends the ray: the farthest thing in this pixel's block,
      // turned into distance along this ray. The nearest is where the second
      // layer stops (`nearOut`).
      const range = textureLoad(rangeTex, ivec2(floor(screenCoordinate.xy))).xy;
      const along = max(dot(rd, P.camForward), 1e-4);
      const tGeoNear = range.x.div(along);
      tFar.assign(min(tFar, range.y.div(along)));
      If(tFar.lessThanEqual(tNear), () => {
        Discard();
      });

      const dt = tFar.sub(tNear).div(STEPS).toVar();
      // Interleaved gradient noise: a per-pixel start offset that turns the
      // banding a fixed step count would leave into fine grain.
      const ign = fract(float(52.9829189).mul(fract(dot(screenCoordinate.xy, vec2(0.06711056, 0.00583715)))));
      const t = tNear.add(dt.mul(ign)).toVar();
      const T = float(1).toVar();
      const col = vec3(0).toVar();

      const cosT = dot(rd, P.toSun);
      const phase = mix(hg(cosT, PHASE_G_FWD), hg(cosT, PHASE_G_BACK), PHASE_BACK_MIX);
      const sunLight = P.sunColor.mul(P.sunGain).mul(phase);
      // In the map's shadow: no sun, and the daylight of the place instead (SHADE_FILL).
      const fillLight = P.sunColor.mul(P.sunGain).mul(P.shadeFill);
      // The baked light is the finished cloud's. While it is still unfolding
      // most of that cloud is not there yet to cast the shadow: the first
      // ball out of the canister sat in the dark of smoke that had not come.
      const cast = cu.grow.mul(cu.grow);
      const skyLight = cu.ambient.mul(P.ambGain);
      const albedo = cu.tint.mul(ALBEDO);
      const windBig = vec3(...WIND_BIG).mul(P.time);
      const windFine = vec3(...WIND_FINE).mul(P.time);
      const sunStep = P.toSun.mul(P.lumpDist);
      const shapeOf = (f, n) => shapeAt(f, n, cu, P);

      // 0 no smoke met yet, 1 walking the surface finely, 2 past it.
      const mode = int(0).toVar();
      const fine = int(0).toVar();
      const stride = dt.toVar();
      // The ray as it stood on reaching the nearest thing in the block.
      const nearCol = vec3(0).toVar();
      const nearT = float(1).toVar();
      const passed = int(0).toVar();
      // The map's shadow along the ray: read every `sunMapReach` units, at the
      // start of a stretch (litA) and one stretch ahead (litB), and blended in
      // between. Held flat instead, it stepped at every read, and the steps
      // drew contour lines round a cloud wherever a shadow lay across it.
      const lit = float(1).toVar();
      const litA = float(1).toVar();
      const litB = float(1).toVar();
      const readAt = float(-1e6).toVar();
      const reach = max(P.sunMapReach, 1e-3);

      Loop({ start: 0, end: STEPS + FINE_STEPS, type: 'int', condition: '<' }, () => {
        If(passed.equal(0).and(t.greaterThanEqual(tGeoNear)), () => {
          passed.assign(1);
          nearCol.assign(col);
          nearT.assign(T);
        });
        const p = ro.add(rd.mul(t));
        const f = field.uv(p.sub(cu.boxMin).div(cu.boxSize));
        // The fill unfolds in the order it flooded (`shapeOf` reads its seat).
        If(f.r.greaterThan(0.004), () => {
          const nBig = noise.uv(p.mul(P.freq.x).add(windBig)).r;
          const nFine = noise.uv(p.mul(P.freq.y).add(windFine)).r;
          const n = nBig.mul(0.6).add(nFine.mul(0.4));
          // The creases of the noise eat into the cloud, far more at its thin
          // edge than in its solid core, and what is left has a skin (EDGE).
          const dens = smoothstep(0, P.edge, shapeOf(f, n)).mul(mix(P.core.oneMinus(), 1, n)).mul(cu.alpha);
          If(dens.greaterThan(0.002), () => {
            If(mode.equal(0), () => {
              // First smoke on this ray: back to the last empty sample, and
              // on from there in fine steps (FINE_STEPS). Nothing is taken
              // from this sample; the fine walk reaches it again.
              mode.assign(1);
              fine.assign(FINE_STEPS + 1);
              t.subAssign(stride);
              stride.assign(dt.div(FINE_DIV));
            }).Else(() => {
              const Ts = exp(dens.mul(P.sigma).mul(stride).negate());
              if (mapShadow) {
                If(t.sub(readAt).greaterThan(reach), () => {
                  If(t.sub(readAt).greaterThan(reach.mul(2)), () => {
                    // The first read on this ray. Its stretches start part of
                    // one back, by the pixel's own noise: on a grid fixed to
                    // where each ray met the cloud, a shadow narrower than a
                    // stretch (a pergola's beams) was caught by the same read
                    // all over the cloud and drew bands that followed its
                    // surface; staggered per pixel it is grain.
                    readAt.assign(t.sub(reach.mul(ign)));
                    litA.assign(mapShadow(ro.add(rd.mul(readAt))));
                  }).Else(() => {
                    readAt.addAssign(reach);
                    litA.assign(litB);
                  });
                  litB.assign(mapShadow(ro.add(rd.mul(readAt.add(reach)))));
                });
                lit.assign(mix(litA, litB, clamp(t.sub(readAt).div(reach), 0, 1)));
              } else {
                lit.assign(cu.sunShade);
              }
              // Baked light: G = sun transmittance, B = sky. On top of it, is
              // there smoke a lump's width toward the sun (big noise there,
              // this point's fine noise): then this point is on a lump's dark side.
              const ps = p.add(sunStep);
              const nSun = noise.uv(ps.mul(P.freq.x).add(windBig)).r.mul(0.6).add(nFine.mul(0.4));
              const behind = smoothstep(0, P.edge.mul(2), shapeOf(field.uv(ps.sub(cu.boxMin).div(cu.boxSize)), nSun));
              const sun = sunLight.mul(lit).mul(mix(1, f.g, cast)).mul(mix(1, P.lumpShadow, behind));
              // Creases see less sky than the rounds around them.
              const open = mix(P.skyFloor, 1, mix(1, f.b, cast)).mul(mix(0.6, 1, n));
              // The fill comes from all round, not from overhead: it reaches into
              // the folds the sky does not (FILL_FLOOR). It is a floor under the
              // sky's light and not a sum on top of it (see SHADE_FILL).
              const amb = skyLight.mul(open);
              const fill = fillLight.mul(lit.oneMinus()).mul(mix(P.fillFloor, 1, open));
              const sky = sqrt(amb.mul(amb).add(fill.mul(fill)));
              col.addAssign(albedo.mul(sun.add(sky)).mul(T).mul(Ts.oneMinus()));
              T.mulAssign(Ts);
            });
          });
        });
        If(mode.equal(1), () => {
          fine.subAssign(1);
          If(fine.lessThanEqual(0), () => {
            mode.assign(2);
            stride.assign(dt);
          });
        });
        t.addAssign(stride);
        If(T.lessThan(0.01).or(t.greaterThan(tFar)), () => {
          Break();
        });
      });
      // Never got that far: opaque before it, or nothing nearer than the far end.
      If(passed.equal(0), () => {
        nearCol.assign(col);
        nearT.assign(T);
      });
      nearOut.assign(vec4(nearCol, nearT.oneMinus()));
      // Premultiplied: colour already weighted by coverage.
      return vec4(col, T.oneMinus());
    });

    const mat = new THREE.NodeMaterial();
    mat.name = 'SmokeMarch';
    mat.userData.sunMap = sunMap;
    // Both layers in one pass: `output` is the whole ray, `near` the ray up to
    // the nearest thing (the attachment names set in `attach`).
    mat.fragmentNode = mrt({ output: march(), near: nearOut });
    mat.transparent = true;
    mat.depthWrite = false;
    mat.depthTest = false;
    mat.side = THREE.BackSide;
    mat.toneMapped = false;
    mat.fog = false;
    // Premultiplied over for the colour, and the alpha left in the target is
    // what is still seen THROUGH the clouds drawn so far (it starts at one and
    // each cloud multiplies it down), not their coverage. Coverage would be
    // the obvious thing to keep, and cannot be: three r169 clears every
    // attachment after the first to opaque black whatever the clear colour is
    // (WebGPUBackend.beginRender), so the second layer would start out
    // "covered" everywhere, and did: a moire of black over the whole screen.
    // With transmittance, opaque black IS the empty value, and the first
    // attachment is cleared to the same (`render`).
    mat.blending = THREE.CustomBlending;
    mat.blendSrc = THREE.OneFactor;
    mat.blendDst = THREE.OneMinusSrcAlphaFactor;
    mat.blendSrcAlpha = THREE.ZeroFactor;
    mat.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
    return mat;
  }

  /**
   * March every cloud into the half-res target and blend it over the scene
   * target. Called inside the scene pass, after the world, before the viewmodel.
   */
  render(camera) {
    if (!this.enabled || !this.volumes.size || !camera) return;
    let any = false;
    for (const v of this.volumes) {
      v.flush();
      if (v.u.alpha.value > 0.001 && v.u.grow.value > 0) any = true;
    }
    if (!any) return;
    const r = this.renderer;
    this.u.time.value = performance.now() / 1000;
    const full = this._fullSize();
    const size = this._size();
    this.u.depthSize.value.copy(full);
    this.u.marchSize.value.copy(size);
    this.u.blockStep.value = Math.round(full.x / size.x) > 1 ? 1 : 0;
    this.u.depth.value.set(camera.near * camera.far, camera.far, camera.far - camera.near);
    camera.getWorldDirection(this.u.camForward.value);
    const sun = this._sunLight()?.shadow;
    if (sun?.matrix) {
      this.u.sunMatrix.value.copy(sun.matrix);
      this.u.sunMapSize.value = sun.mapSize.x;
      this.u.sunMapBias.value = SUN_MAP_BIAS / Math.max(1, sun.camera.far - sun.camera.near);
    }

    const prevTarget = r.getRenderTarget();
    const prevAuto = r.autoClear;
    r.getClearColor(this._clear);
    const prevAlpha = r.getClearAlpha();
    try {
      r.autoClear = false;
      r.setRenderTarget(this.rangeRT);
      this._range.render(r);
      r.autoClear = true;
      // Empty is "everything seen through": alpha one (see the march's blend).
      r.setClearColor(0x000000, 1);
      r.setRenderTarget(this.smokeRT);
      r.render(this.scene, camera);
      r.setClearColor(0x000000, 0);
      r.setRenderTarget(this.fullRT);
      r.render(this.coverScene, camera);
      r.setRenderTarget(prevTarget || this.target);
      r.autoClear = false;
      this._quad.render(r);
    } finally {
      r.setClearColor(this._clear, prevAlpha);
      r.autoClear = prevAuto;
      r.setRenderTarget(prevTarget);
    }
  }

  resize() {
    if (!this.smokeRT) return;
    const s = this._size();
    const full = this._fullSize();
    this.rangeRT.setSize(s.x, s.y);
    this.smokeRT.setSize(s.x, s.y);
    this.fullRT.setSize(full.x, full.y);
  }

  dispose() {
    this._gone = true;
    for (const v of [...this.volumes]) v.dispose();
    for (const v of this._spare || []) v.destroy();
    this._spare = [];
    this.rangeRT?.dispose();
    this.smokeRT?.dispose();
    this.fullRT?.dispose();
    this.shadowRT?.dispose();
    this.shadowRT = null;
    this._range?.material.dispose();
    this._upsample?.dispose();
    this._blit?.dispose();
    this.smokeRT = null;
  }
}
