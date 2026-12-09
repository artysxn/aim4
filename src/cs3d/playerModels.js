// ---------------------------------------------------------------------------
// src/cs3d/playerModels.js
// The player bodies: CS2's own agent models and world-model clips, packed by
// scripts/cs3d-models.mjs, loaded once and cloned per body, animated by a
// small locomotion blend that stands in for the game's animation graph.
//
// The graph is behaviour, not data — nothing in the .vpk says "run_ne at this
// weight" — so it is re-derived here from what the tick record carries:
// speed, movement direction relative to the view, duck amount, airborne, the
// held weapon's class. That is exactly the input CS2's graph reads too, so a
// closer port only ever changes this file.
//
// What the blend does, in one paragraph. Two layers, stand and crouch, mixed
// by the duck amount. Each layer is an 8-way directional loop (n, ne, e, ...)
// picked by the angle between where the feet are going and where the eyes
// look, the two nearest directions blended by angle; the stand layer also
// blends idle → walk → run by speed. Every loop is authored in place at one
// speed (the pack measured it from the planted foot: run 182, walk 104,
// crouch 92 u/s), so all of them share one phase advanced at
// speed / (authored speed × loop length) — the same cadence rule the game's
// graph uses — and are read at that phase rather than left to free-run, which
// is what keeps the walk→run cross-blend from double-stepping. Airborne
// replaces the lot with the in-air pose. Pitch is applied after the mixer as
// a spine-to-head tilt, because every clip is authored looking level.
//
// The island and its GLTF addons share the WebGPU three build (see
// build/build.mjs, the WebGPU namespace). Loaded meshes are converted to
// MeshStandardNodeMaterial below so they take the scene sun and probe
// the same way map props do.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import {
  BRDF_GGX,
  IrradianceNode,
  PhysicalLightingModel,
  cameraViewMatrix,
  float,
  positionViewDirection,
  pmremTexture,
  positionWorld,
  property,
  roughness,
  sheen,
  sheenRoughness,
  specularColor,
  texture,
  transformedNormalView,
  transformedNormalWorld,
  uniform,
  vec3,
  vec4
} from 'three/webgpu';
import { WEAPON_SPEED, DEFAULT_WEAPON_SPEED } from '../../shared/sim/constants.js';
import { WALK_SPEED_SCALE } from '../../shared/sim3d/constants.js';
import { assetBase } from './mapLoader.js';
import { packFetch } from './packFetch.js';
import { SpecularOnlyEnvironmentNode } from './materials.js';
import { ambientShareAlpha } from './ambientOcclusion.js';
import { refreshBodyShadowLayers } from './bodyShadows.js';
import { gripFallbackOffset, GRIP_BONE, GRIP_TARGET } from '../../shared/sim3d/gripPlacement.js';
import { markXrayObject } from './xray.js';
import { createBoneRagdoll } from './ragdoll.js';
import { PUNCH_DECAY_EXP, PUNCH_DECAY_LIN } from '../../shared/sim3d/recoil.js';
import { flinchClipName, hitSide } from './flinchClips.js';

export const PLAYERS_PACK_VERSION = 1;

const DEG = Math.PI / 180;

/** The eight directional loops, by the angle (Source degrees, CCW = left) they move in. */
const DIRS = [
  { key: 'n', angle: 0 },
  { key: 'nw', angle: 45 },
  { key: 'w', angle: 90 },
  { key: 'sw', angle: 135 },
  { key: 's', angle: 180 },
  { key: 'se', angle: -135 },
  { key: 'e', angle: -90 },
  { key: 'ne', angle: -45 }
];
/** The in-air loops only come in five flavours. */
const AIR_DIRS = [
  { key: 'n', angle: 0 },
  { key: 'w', angle: 90 },
  { key: 's', angle: 180 },
  { key: 'e', angle: -90 }
];

/** Below this the body is standing still: idle, no phase advance. */
const IDLE_SPEED = 6;
/** Speed above which an airborne body picks a directional in-air pose. */
const AIR_MOVE_SPEED = 40;

/**
 * Bones that share the view pitch, low spine to head, and how much of it each
 * takes. The clips are authored aiming level; the game blends an aim matrix on
 * top, weighted toward the head — which is why a CS2 player looking at their
 * feet tips forward rather than folding double.
 *
 * The weights sum to 1 and the total is clamped (AIM_PITCH_LIMIT): applying a
 * raw ±89° through the spine is what put a body inside its own legs.
 */
const AIM_BONES = [
  ['spine_1', 0.1],
  ['spine_2', 0.15],
  ['spine_3', 0.25],
  ['neck_0', 0.2],
  ['head_0', 0.3]
];
/** How far the body is allowed to follow the view, degrees. */
const AIM_PITCH_LIMIT = 55;

/**
 * Skin has no subsurface term here (three has no SSS), so it takes a roughness
 * floor instead: a face rendered as a smooth dielectric is a mannequin's.
 */
const SKIN_ROUGHNESS_MIN = 0.45;

/**
 * Cloth is never a mirror, and this floor is what stops one bad texture from
 * making it one. `ctm_sas_body`'s normal map came out of VRF with an empty
 * alpha, which is where Source 2 keeps roughness, so the CT's whole torso
 * packed as roughness 0. cs3d-models now catches that at pack time; this is
 * the rail under it, because the pack on the CDN is older than the fix and a
 * roughness of zero on a vest is never right whatever produced it.
 */
const CLOTH_ROUGHNESS_MIN = 0.35;

/**
 * How broad the cloth sheen lobe is.
 *
 * Not a taste knob: three's `BRDF_Sheen` divides by `4·(N·L + N·V − N·L·N·V)`,
 * which goes to zero at the silhouette, so the lobe's peak is independent of
 * N·L and scales with `D_Charlie`'s maximum — (2 + 1/α) / 2π. At 0.35 that
 * peak is 2.4× what it is at 0.7, all of it concentrated on the rim.
 */
const SHEEN_ROUGHNESS = 0.7;

/**
 * How much of the albedo comes back as sheen. See buildMaterial for why the
 * sheen is the albedo at all.
 *
 * The lobe's peak is `sunIntensity/4 × D_Charlie(α) × sheenColor`, and the
 * diffuse beside it is `N·L × sunIntensity × albedo/π`. With the sheen tied to
 * the albedo the two scale together and the ratio is all that is left:
 * `π·D_Charlie/(4·N·L) × SHEEN_SCALE`, about 0.5 × SHEEN_SCALE / N·L. So at
 * half a unit of scale a fabric edge lit square-on comes back at half the
 * brightness of the surface it is on, and a rim the sun only grazes — the worst
 * case, N·L small — at roughly the same brightness as the lit side. That is a
 * sheen. Anything that reads as a light source is this number being too high.
 */
const SHEEN_SCALE = 0.5;

/** Ambient a body falls back to when the map ships no probe grid, per axis. */
const FALLBACK_AMBIENT = 0.18;

/**
 * Ceiling on the ORM's AO influence. The agents' own `g_flAmbientOcclusionMasking`
 * runs 0.4 on almost everything and 0.99 on the SAS torso; at 0.99 a dark or
 * empty channel takes the body to black, at 0.4 the same channel is ordinary
 * shading. Half is the most a crease may cost.
 */
const AO_MASK_MAX = 0.5;

/** Material names already reported by buildMaterial; one line each, not per body. */
const SEEN_MATS = new Set();

/** channelStats results, by texture image, so a shared ORM is read once. */
const STATS = new WeakMap();

/**
 * min / max / mean of a packed texture's R, G and B, 0..1.
 *
 * The point is to stop guessing at what is in the ORM. Every rail in
 * buildMaterial exists because a channel came out of VRF holding something
 * other than what its slot means — the normal's alpha empty, the occlusion
 * slot's constant stand-in zero — and from the client the only way to know
 * which is to look. 32×32 is enough for "is this channel degenerate": a real
 * AO or metalness map has structure at any resolution, a constant fill has
 * none at any.
 */
function channelStats(tex) {
  const img = tex?.image;
  if (!img) return null;
  if (STATS.has(img)) return STATS.get(img);
  let out = null;
  try {
    let d = null;
    if (ArrayBuffer.isView(img.data)) {
      // A data-backed texture (DataTexture): the bytes are already here.
      d = img.data;
    } else {
      const N = 32;
      const ctx = new OffscreenCanvas(N, N).getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, N, N);
      d = ctx.getImageData(0, 0, N, N).data;
    }
    const ch = [0, 1, 2].map(() => ({ min: 255, max: 0, sum: 0 }));
    let n = 0;
    for (let i = 0; i + 3 < d.length; i += 4) {
      n++;
      for (let c = 0; c < 3; c++) {
        const v = d[i + c];
        if (v < ch[c].min) ch[c].min = v;
        if (v > ch[c].max) ch[c].max = v;
        ch[c].sum += v;
      }
    }
    if (!n) throw new Error('empty');
    const norm = (o) => ({ min: o.min / 255, max: o.max / 255, mean: o.sum / n / 255 });
    out = { r: norm(ch[0]), g: norm(ch[1]), b: norm(ch[2]) };
  } catch {
    out = null; // a texture nothing here can read; the rails fall back to their defaults
  }
  STATS.set(img, out);
  return out;
}

const pct = (v) => (v === undefined ? '?' : Math.round(v * 100));

/** Drops whatever is accumulated into it (see BodySunLightingModel). */
const DISCARD_ACCUMULATOR = { addAssign() {} };

/**
 * Floor under the sheen lobe's visibility denominator, 4·(N·L + N·V − N·L·N·V).
 *
 * three's `V_Neubelt` has none, and the denominator is exactly zero wherever a
 * surface faces away from the sun and from the camera at once: the inside of a
 * fold, an armpit, every silhouette on the shaded side. One over zero times the
 * N·L of zero beside it is NaN, and a NaN pixel is black whatever the light is.
 * Those were the hard black blobs on the T's shirt and the black line round
 * the balaclava. With the floor the term goes to zero there, as N·L does.
 */
const SHEEN_DENOM_MIN = 1e-3;

/**
 * The sun's cloth sheen: three's `BRDF_Sheen` (Charlie distribution, Neubelt
 * visibility) with the two divisions that can be by zero made safe.
 */
function sheenDirect(lightDirection, lightColor) {
  const n = transformedNormalView;
  const nl = n.dot(lightDirection);
  const nv = n.dot(positionViewDirection);
  const dotNL = nl.clamp();
  const dotNV = nv.clamp();
  // N·H without normalising L + V, which is the zero vector looking straight up the light.
  const dotNH = nl.add(nv).div(lightDirection.add(positionViewDirection).length().max(float(1e-4))).clamp();
  const invAlpha = float(1).div(sheenRoughness.mul(sheenRoughness));
  const sin2h = dotNH.mul(dotNH).oneMinus().max(float(0.0078125));
  const D = float(2).add(invAlpha).mul(sin2h.pow(invAlpha.mul(0.5))).div(float(2 * Math.PI));
  const V = float(1).div(float(4).mul(dotNL.add(dotNV).sub(dotNL.mul(dotNV))).max(float(SHEEN_DENOM_MIN)));
  return lightColor.mul(dotNL).mul(sheen).mul(D).mul(V);
}

/**
 * An ambient cube (six colours: +x −x +y −y +z −z) read along a direction:
 * Σ dᵢ² · cube[the axis dᵢ points down]. Written with max() rather than a
 * branch — max(d,0)² and max(−d,0)² are the same selection, and one of the pair
 * is always zero — because it is the same expression on both backends and needs
 * no conditional node.
 */
function ambientCubeAt(amb, d) {
  const sq = (v) => {
    const c = v.max(float(0));
    return c.mul(c);
  };
  return amb[0]
    .mul(sq(d.x))
    .add(amb[1].mul(sq(d.x.negate())))
    .add(amb[2].mul(sq(d.y)))
    .add(amb[3].mul(sq(d.y.negate())))
    .add(amb[4].mul(sq(d.z)))
    .add(amb[5].mul(sq(d.z.negate())));
}

/**
 * How much of the ambient cube a reflection takes (BodyEnvironmentNode).
 *
 * The cube is the light of an open hemisphere. A gun's receiver or a mask's
 * lens has the body, the hands and the gun's own furniture in half of what it
 * mirrors, none of which is in the bake. At the full value (measured side by
 * side, first person, sunlit yard) steel and paint both came out a milky
 * grey; at half a rifle is dark steel with light on its top faces.
 */
const AMBIENT_REFLECTION = 0.5;

/** A reflection of the sky's picture is held to this many times the local light, so the sun's disc is a glint and not a white hole. */
const SKY_PICTURE_MAX = 6;

/** Rec. 709 luminance. */
const LUMA = vec3(0.2126, 0.7152, 0.0722);

/**
 * A body's reflections: the sky probe's picture, at the level and colour of the
 * map's own light where the body stands.
 *
 * The sky probe alone is a tenth of a global sky (sky.js SKY_PROBE_SCALE), the
 * same in a cellar as in the yard. That is nearly nothing, so anything on a
 * body that is metal, which has no diffuse at all, drew as a black shape: the
 * receiver of a rifle, a magazine, the SAS mask's mirror lenses. What a mirror
 * shows is the light arriving along the reflected ray, and the ambient cube is
 * exactly that light, per direction, measured by the bake at the body's chest:
 * a gun is bright steel in the yard and dark in a tunnel, and tints toward the
 * wall it faces.
 *
 * The cube is six lobes though, so on its own it carries no picture, and a
 * polished surface mirroring it is one flat grey: a scope lens, a bolt handle
 * and a chrome slide lost every highlight they had. The probe has the picture
 * and the wrong level; the cube has the level and no picture. So the probe is
 * read twice along the same ray, once at the surface's roughness and once
 * fully blurred, and the first over the second is the picture alone: one
 * where the sky is as bright as its surroundings, more on a cloud edge or the
 * sun, less on a roofline. That multiplies the cube. A rough surface gets one
 * over one, the cube as it was; a smooth one gets the sky's detail, dimmed and
 * tinted by where the body stands.
 *
 * Divided by the blurred probe and not by the probe's mean: the sky is far
 * brighter overhead than at the horizon, the cube's upward lobe already says
 * so, and a picture that said it again made every upward face chalk white.
 * Luminance only, for the same reason: the cube has the sky's blue.
 *
 * The probe is read by this node, not by three's, for the ray. three takes
 * the scene being drawn to be the world, and the first-person pass's scene is
 * the camera (`viewMaterial`), so there the sky was glued to the player's head
 * (`Scene.environmentRotation` is declared and r169's WebGPU renderer never
 * reads it).
 *
 * No π here, unlike the diffuse: the cube holds radiance, and radiance is what
 * a reflection wants. A white wall and a mirror beside it then come out of one
 * bake at one brightness.
 */
class BodyEnvironmentNode extends SpecularOnlyEnvironmentNode {
  /** @param space  where the scene being drawn is not the map's (`viewMaterial`), how to get from one to the other */
  constructor(envNode, ambient, space = null) {
    super(envNode);
    this.cs3dAmbient = ambient;
    this.cs3dSpace = space;
  }

  setup(builder) {
    const n = transformedNormalView;
    // three's own choice of ray (EnvironmentNode): the mirror direction, bent
    // toward the normal as the surface roughens.
    const seen = roughness.mul(roughness).mix(positionViewDirection.negate().reflect(n), n).normalize().transformDirection(cameraViewMatrix);
    const ray = this.cs3dSpace ? this.cs3dSpace.direction(seen) : seen;
    let light = ambientCubeAt(this.cs3dAmbient, ray).mul(float(AMBIENT_REFLECTION));
    const probe = this.envNode?.isTextureNode ? this.envNode.value : null;
    if (probe) {
      const sharp = pmremTexture(probe, ray, roughness).dot(LUMA);
      const blurred = pmremTexture(probe, ray, float(1)).dot(LUMA);
      light = light.mul(sharp.div(blurred.max(float(1e-4))).clamp(0, SKY_PICTURE_MAX));
    }
    builder.context.radiance.addAssign(light);
  }
}

/**
 * The narrowest roughness the sun's highlight on a body is drawn with, as
 * materials.js SUN_LOBE_MIN_ROUGHNESS is for the world: the sun is a disc,
 * and a near-mirror lobe on a normal-mapped receiver is single-pixel sparkle.
 */
const SUN_LOBE_MIN_ROUGHNESS = 0.2;

/**
 * Scale on the sun's highlight over bodies and what they hold; the look's
 * `spec` knob writes it, with the world's (look.js).
 */
export const BODY_SUN_SPECULAR = uniform(1);

/**
 * The physical BRDF, with the sun's mirror lobe drawn by hand.
 *
 * For a long time a body had no sun highlight at all. The lobe was removed
 * when no lightmapped surface in the map could show one (the world took the
 * sun as plain irradiance), so a player beside a crate was the only thing in
 * the yard that glinted. The world has had the sun's highlight since
 * materials.js SunLobeLightingModel, and from then on it was the bodies that
 * were wrong the other way: a rifle's steel, a helmet, a wet-look glove and
 * skin all drew with light on them and nothing coming back off, which is most
 * of what "flat renders showcasing shadows" was.
 *
 * three's own lobe is still dropped and this one put in its place, for the
 * roughness floor (SUN_LOBE_MIN_ROUGHNESS) and the look's scale. The same
 * sun, the same N.L and the same shade as the diffuse term beside it.
 *
 * The sheen accumulates into `sheenSpecularDirect`, a different variable, so
 * cloth keeps reading as cloth; reflections still arrive through
 * `indirectSpecular` (BodyEnvironmentNode).
 */
class BodySunLightingModel extends PhysicalLightingModel {
  /**
   * @param shade  TSL float, the sun's visibility past the other bodies and this one (bodyShadows.js), or null
   * @param track  vec3 variable that collects the direct light's irradiance, or null (BodyMaterial's ambient share)
   */
  constructor(shade, track, ...flags) {
    super(...flags);
    this.shade = shade || null;
    this.track = track || null;
  }

  start(...args) {
    // Set, not assumed: a GLSL local starts undefined.
    if (this.track) this.track.assign(vec3(0));
    return super.start(...args);
  }

  direct(input, ...rest) {
    const rl = input.reflectedLight;
    const real = rl.directSpecular;
    rl.directSpecular = DISCARD_ACCUMULATOR;
    // The scene's sun arrives already shaded by the map (three's own shadow
    // map holds the world); the bodies' shadows are a separate, finer map.
    const lit = this.shade ? { ...input, lightColor: input.lightColor.mul(this.shade) } : input;
    const dotNL = transformedNormalView.dot(input.lightDirection).clamp();
    if (this.track) this.track.addAssign(lit.lightColor.mul(dotNL));
    const lobe = BRDF_GGX({
      lightDirection: input.lightDirection,
      f0: specularColor,
      f90: float(1),
      roughness: roughness.max(SUN_LOBE_MIN_ROUGHNESS)
    });
    real.addAssign(lit.lightColor.mul(dotNL).mul(lobe).mul(BODY_SUN_SPECULAR));
    // The sheen is added here and three's own is skipped: see SHEEN_DENOM_MIN.
    const cloth = this.sheen === true;
    if (cloth) {
      this.sheenSpecularDirect.addAssign(sheenDirect(lit.lightDirection, lit.lightColor));
      this.sheen = false;
    }
    try {
      return super.direct(lit, ...rest);
    } finally {
      rl.directSpecular = real;
      if (cloth) this.sheen = true;
    }
  }
}

/**
 * A body's material: CS2's `csgo_character.vfx`, as close as a node material
 * gets, lit by the map's own baked light.
 *
 * Two things make the difference between "a CS2 player" and the wet plastic
 * mannequin the first pass drew:
 *
 * **The light.** A body used to take the scene's global sky probe as its
 * diffuse ambient and its reflection — an environment with no occlusion, so a
 * player in a sealed hall got exactly the sky a player in the open yard did,
 * blue and from above, with a mirror sheen over it. The map's world geometry
 * has not been lit that way since the bake landed, and its props have not
 * either (materials.js: probe irradiance per vertex, sky probe reflections
 * only). This does for a moving body what the vertex bake does for a static
 * prop: `ambient` is the ambient cube from the map's own probe grid, sampled
 * at the body's chest every frame (mapLoader.js ProbeGrid), evaluated per pixel
 * against the surface normal. The sky probe keeps its reflection and loses its
 * diffuse, exactly as everything else in the map does.
 *
 * **The BRDF.** `F_CLOTH_SHADING` is most of a player: vest, fatigues,
 * balaclava. Cloth is not a smooth dielectric — it has a sheen lobe with a
 * wide, soft falloff — and drawn as one it reads as latex. three's physical
 * material has a sheen term, so the vmat's `g_flSheenScale` and tint go
 * straight into it. Skin (`F_SUBSURFACE_SCATTERING`) has no equivalent here;
 * it takes a roughness floor instead, which at least stops it shining.
 */
class BodyMaterial extends THREE.MeshPhysicalNodeMaterial {
  /** @param {{ambient: import('three/webgpu').UniformNode[], shade?: object, aoShare?: object, lights?: object}} lighting shared by one body's materials */
  constructor(lighting) {
    super();
    this.cs3dLighting = lighting;
    // The scene's sun and its shadow map still light the body — that is the
    // dynamic half CS2 also keeps for players. Only the ambient changes.
  }

  setupLightMap() {
    this._sunTrack = null;
    this._aoShare = null;
    const amb = this.cs3dLighting?.ambient;
    if (!amb) return null;
    // The ambient cube along the surface normal (ambientCubeAt).
    //
    // × π for the same reason materials.js does it: the bake stores radiance
    // and three's indirect diffuse wants irradiance, so a body and the crate
    // beside it come out of one bake at one brightness.
    //
    // Both are questions about the MAP's space. A body is drawn in it; the
    // first-person gun is not (`viewMaterial`), and brings the way across.
    const space = this.cs3dLighting?.space;
    const n = space ? space.direction(transformedNormalWorld) : transformedNormalWorld;
    const ambient = ambientCubeAt(amb, n).mul(float(Math.PI));
    // Muzzle flashes, fire, blasts: the same lights the map takes (dynamicLights.js).
    const lights = this.cs3dLighting?.lights;
    const dyn = lights ? lights.irradiance(space ? space.position(positionWorld) : positionWorld, n) : null;
    // For the occlusion pass: the ambient share of this pixel's light, which
    // needs the sun's part as the lighting model saw it (ambientOcclusion.js).
    const on = this.cs3dLighting?.aoShare;
    if (on) {
      this._sunTrack = property('vec3');
      this._aoShare = ambientShareAlpha(on, ambient, dyn ? this._sunTrack.add(dyn) : this._sunTrack);
    }
    return new IrradianceNode(dyn ? ambient.add(dyn) : ambient);
  }

  setupOutput(builder, outputNode) {
    const out = super.setupOutput(builder, outputNode);
    const share = this._aoShare;
    this._aoShare = null;
    if (!share || this.transparent || this.alphaToCoverage || this.alphaHash) return out;
    return vec4(out.rgb, share);
  }

  setupEnvironment(builder) {
    const node = super.setupEnvironment(builder);
    // Reflections yes, diffuse no: the probe grid is the diffuse now, and the
    // reflection's local half (BodyEnvironmentNode).
    const amb = this.cs3dLighting?.ambient;
    if (!amb) return node;
    return new BodyEnvironmentNode(node?.envNode || null, amb, this.cs3dLighting.space || null);
  }

  setupLightingModel() {
    return new BodySunLightingModel(
      this.cs3dLighting?.shade || null,
      this._sunTrack || null,
      this.useClearcoat,
      this.useSheen,
      this.useIridescence,
      this.useAnisotropy,
      this.useTransmission,
      this.useDispersion
    );
  }
}

/** Which clip set animates a weapon; grenades and the bomb use pistol legs. */
export function weaponClassOf(weaponName) {
  const w = String(weaponName || '')
    .toLowerCase()
    .replace(/^weapon_/, '');
  if (!w) return 'rifle';
  if (w === 'knife' || w.startsWith('knife') || w === 'bayonet') return 'knife';
  if (w === 'c4') return 'c4';
  if (/grenade|flashbang|molotov|decoy|smoke|incgrenade/.test(w)) return 'grenade';
  if (['glock', 'hkp2000', 'usp_silencer', 'p250', 'fiveseven', 'tec9', 'cz75a', 'elite', 'deagle', 'revolver', 'taser'].includes(w)) return 'pistol';
  return 'rifle';
}

/**
 * Locomotion set for a weapon class. Grenades and the bomb ship a held pose
 * and no legs; theirs are composed at load (PlayerModels._composePoseSets).
 */
const LOCO_SET = { rifle: 'rifle', pistol: 'pistol', knife: 'knife', grenade: 'grenade', c4: 'c4' };

/**
 * The sets that are a pose laid over another set's loops, and whose.
 *
 * Measured, not assumed: with each candidate under it, how far the right
 * hand's attach point lands from where the item's own grip marker is. A
 * grenade (marker at its root) comes out 1.0 unit off on the knife set, 3.6 on
 * the pistol's, 6.3 on the rifle's; the bomb (marker 4.1 from its root) comes
 * out at 4.2 on the pistol set and 12.4 on the knife's.
 */
const POSE_SETS = { grenade: 'knife', c4: 'pistol' };

/** The set that animates a weapon class, out of the ones this pack can actually walk. */
function locoSetOf(clips, cls) {
  const want = LOCO_SET[cls] || 'rifle';
  if (clips[want]?.has('run_n')) return want;
  const under = POSE_SETS[want];
  if (under && clips[under]?.has('run_n')) return under;
  return clips[want] && !under ? want : 'rifle';
}

/**
 * Weapon run speed for the cadence and gait anchors. Knife skins are knives
 * (250); a grenade in hand runs at 245 (the corpus, see deriveFlags.js).
 */
export function runSpeedOf(weaponName) {
  const cls = weaponClassOf(weaponName);
  if (cls === 'knife') return WEAPON_SPEED.knife;
  if (cls === 'grenade') return 245;
  const w = String(weaponName || '')
    .toLowerCase()
    .replace(/^weapon_/, '');
  return WEAPON_SPEED[w] ?? DEFAULT_WEAPON_SPEED;
}

const wrap180 = (d) => {
  d = ((((d + 180) % 360) + 360) % 360) - 180;
  return d;
};

// ---------------------------------------------------------------------------

export class PlayerModels {
  /**
   * @param {object} [o]
   * @param {string} [o.base]  pack URL prefix; default `${assetBase()}/players`
   */
  constructor({ base } = {}) {
    this.base = base || `${assetBase()}/players`;
    this.manifest = null;
    this.ready = false;
    this.failed = null;
    /** side → { scene: Object3D (skinned template), hitboxes } */
    this.models = {};
    /** set → Map<clip name, AnimationClip> */
    this.clips = {};
    /** set → { run, walk, crouch } authored u/s */
    this.gait = {};
    /**
     * The map's baked ambient, for bodies to stand in. Set by whoever owns the
     * pack (main.js, view3d.js) once it has loaded; null falls back to a flat
     * ambient, which is what a pack from before the grid gets.
     */
    this.getProbeGrid = () => null;
    /**
     * TSL float: the sun's visibility past the bodies themselves
     * (bodyShadows.js `bodyNode()`), compiled into every body material built
     * after it is set. Null leaves a body unshaded by itself and its neighbours.
     */
    this.sunShade = null;
    /**
     * `(at) => TSL float`: the sun's visibility at a point of the map, for the
     * first-person gun and arms (main.js: the sun's own shadow map and the
     * smokes'). They are drawn in camera space, so the point is carried into
     * the map first (`viewMaterial`). Null leaves them in the pass's own light.
     */
    this.viewShade = null;
    /** The occlusion pass's switch (ambientOcclusion.js `share`), compiled in the same way. */
    this.aoShare = null;
    /** The lights that come and go (dynamicLights.js), compiled in the same way. */
    this.dynamicLights = null;
    /**
     * The weapons pack (viewModel.js ViewModelAssets), for the gun in a body's
     * hands. Set by whoever owns it; null leaves the hands empty.
     */
    this.weapons = null;
    /** Materials for things a body holds, by the loader's material: one for every body. */
    this._propMats = new Map();
    this._propLighting = null;
    /** loader material → the first-person pass's material for it (viewMaterial) */
    this._viewMats = new Map();
    this._viewLighting = null;
    this._loading = null;
  }

  /** Fetch the manifest, both models and every clip set. Resolves to `ready`. */
  load() {
    if (this._loading) return this._loading;
    this._loading = this._load().then(
      () => (this.ready = true),
      (e) => {
        this.failed = e;
        console.warn('cs3d: player models unavailable, keeping placeholder bodies —', e.message || e);
        return false;
      }
    );
    return this._loading;
  }

  async _load() {
    const res = await packFetch(`${this.base}/manifest.json`, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`no players pack (${res.status} from ${this.base}/manifest.json)`);
    const manifest = await res.json();
    if (manifest.version !== PLAYERS_PACK_VERSION) {
      throw new Error(`players pack is v${manifest.version}; this build reads v${PLAYERS_PACK_VERSION}. Re-run cs3d-models.`);
    }
    this.manifest = manifest;
    const v = `?v=${encodeURIComponent(manifest.generated || String(manifest.version))}`;
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    const load = (file) =>
      new Promise((resolve, reject) => loader.load(`${this.base}/${file}${v}`, resolve, undefined, (e) => reject(new Error(`${file}: ${e?.message || e}`))));

    const modelJobs = Object.entries(manifest.models).map(async ([side, m]) => {
      const gltf = await load(m.file);
      const scene = gltf.scene;
      scene.traverse((o) => {
        if (!o.isMesh) return;
        // Bounds are the bind pose; a running body leaves them every stride.
        o.frustumCulled = false;
        o.castShadow = true;
        o.receiveShadow = true;
      });
      this.models[side] = { scene, hitboxes: m.hitboxes, bones: m.bones, name: m.name };
    });
    const clipJobs = Object.entries(manifest.anims).map(async ([set, a]) => {
      const gltf = await load(a.file);
      const map = new Map();
      for (const clip of gltf.animations) {
        // An offset set (the hit reactions): laid over whatever else is
        // playing instead of blended against it.
        if (a.additive) clip.blendMode = THREE.AdditiveAnimationBlendMode;
        map.set(clip.name, clip);
      }
      this.clips[set] = map;
      this.gait[set] = a.gaitSpeed || {};
    });
    await Promise.all([...modelJobs, ...clipJobs]);
    if (!this.models.T || !this.models.CT) throw new Error('players pack lacks a T or CT model');
    // The clip skeleton carries ten helper bones the agents do not have
    // (wpnHand_L/R, wpnTip, attachHand/Foot, attachWorld …). A track aimed at
    // a bone that is not there is a warning per track per action from
    // PropertyBinding — thousands, with ten bodies — so drop them once here.
    // (`wpnPivot` and `wpn`, where the weapon is, the agents do have.)
    const bones = new Set();
    for (const m of Object.values(this.models)) m.scene.traverse((o) => bones.add(o.name));
    let dropped = 0;
    for (const map of Object.values(this.clips)) {
      for (const clip of map.values()) {
        const kept = clip.tracks.filter((t) => bones.has(t.name.slice(0, t.name.lastIndexOf('.'))));
        dropped += clip.tracks.length - kept.length;
        clip.tracks = kept;
      }
    }
    if (dropped) console.log(`cs3d: player clips — ${dropped} tracks on helper bones the models lack were dropped`);
    this._composePoseSets();
  }

  /**
   * Loops for the things that are carried rather than aimed.
   *
   * The grenade and bomb sets hold `idle`, `idle_crouch` and their one-shots
   * (pull the pin, throw, plant), and none of it is a pose: every position
   * track is zero and the rotations are small. They are OFFSETS, to be laid
   * over another set's animation, which is why played as they are they fold
   * the whole body into a point at its feet, and why until now a grenade was
   * drawn on the pistol set, a hand's width above an empty fist.
   *
   * So each of these sets is built here: every loop of the set it belongs
   * over (POSE_SETS), with the held pose's offset applied to each key
   * (rotation after the base's, in the bone's own frame; position added).
   * `wpn` is one of the bones it moves, so the item stays in the hand through
   * the run exactly as the knife or the pistol does.
   */
  _composePoseSets() {
    const rig = this.models.T?.scene;
    for (const [set, under] of Object.entries(POSE_SETS)) {
      const own = this.clips[set];
      const base = this.clips[under];
      const idle = own?.get('idle');
      if (!idle || !base || !rig) continue;
      const stand = poseOffset(idle);
      const crouch = own.has('idle_crouch') ? poseOffset(own.get('idle_crouch')) : stand;
      const map = new Map();
      for (const [name, clip] of base) map.set(name, withOffset(clip, name.includes('crouch') ? crouch : stand, rig));
      this.clips[set] = map;
      this.gait[set] = this.gait[under] || {};
    }
  }

  /**
   * The body material for ONE body: the loader's PBR maps, the vmat's shading
   * model, and this body's own ambient uniforms (see BodyMaterial).
   *
   * Per body rather than shared, because the ambient is a property of where
   * that body is standing. Two agents × five materials is ten pipelines per
   * body — next to a map's three hundred, that is not the cost worth saving.
   */
  buildMaterial(src, lighting, { quiet = false, sides = false } = {}) {
    const cs3d = src.userData?.cs3d || {};
    const m = new BodyMaterial(lighting);
    m.name = src.name;
    m.color.copy(src.color);
    m.map = src.map || null;
    m.normalMap = src.normalMap || null;
    if (src.normalScale) m.normalScale.copy(src.normalScale);
    m.roughnessMap = src.roughnessMap || null;
    m.aoMap = src.aoMap || null;
    // ---- the AO rail, which is what blacked out the CT's torso -------------
    //
    // three's AO is `1 + (ao − 1)·intensity`, multiplied into the body's whole
    // indirect diffuse — and for a body that IS its light, because the probe
    // grid is where a moving player's ambient comes from. So an AO channel of
    // zero at intensity 1 renders black, full stop.
    //
    // Both halves of that were wrong here.
    //
    // The intensity: `g_flAmbientOcclusionMasking` is not three's
    // `aoMapIntensity` any more than `g_flSheenScale` was its `sheen`. The
    // agents ship 0.4 on nearly everything and 0.99 on exactly two materials —
    // `ctm_sas_body` and `ctm_sas_bodylegs`, which are exactly the two that
    // rendered black while the head, gloves and defuser beside them at 0.4 came
    // out fine. Capped, because no crease on a character should be able to take
    // more than half its ambient light away.
    //
    // The channel: an all-zero AO is VRF's constant stand-in for a slot with no
    // texture (`TextureAmbientOcclusion [0,0,0,0]`), which cs3d-models packs
    // faithfully as zeros — and read at face value that is "fully occluded"
    // rather than "no AO map". Same failure as the normal map's empty alpha
    // being read as roughness 0, and the same answer: measure the channel and
    // do not believe a degenerate one.
    const orm = m.aoMap || m.roughnessMap;
    const stats = orm ? channelStats(orm) : null;
    const aoEmpty = !!stats && stats.r.max <= 2 / 255;
    if (aoEmpty) m.aoMap = null;
    m.aoMapIntensity = Math.max(0, Math.min(AO_MASK_MAX, Number.isFinite(cs3d.aoMasking) ? cs3d.aoMasking : 1));
    m.roughness = src.roughness;
    m.metalness = src.metalness;
    m.metalnessMap = src.metalnessMap || null;
    // **Cloth and skin are dielectrics.** `csgo_character.vfx` has no metal
    // path for `F_CLOTH_SHADING` or `F_SUBSURFACE_SCATTERING`, and here the
    // difference is not subtle: metalness kills the diffuse term outright, so
    // a metal body is lit by its reflections alone — and the only reflection a
    // body gets is the sky probe, deliberately crushed to a hundredth
    // (sky.js SKY_PROBE_SCALE). Measured on this scene, the same cloth at
    // metalness 1 is 11× darker than at 0 and EVERY pixel of it reads as black,
    // with one bright blob wherever the mirror happens to catch the sky. That
    // is the CT's vest: `ctm_sas_body`'s metalness channel comes out of VRF
    // saturated, the same way its roughness came out empty, and the ORM's blue
    // channel carries it straight through. The rail is here for the same reason
    // CLOTH_ROUGHNESS_MIN is: a pack older than the packer's guard is still the
    // pack on the CDN, and no vest is a mirror whatever produced the texture.
    //
    // One exception, and it is the vmat's own word rather than a texture's: a
    // constant `TextureMetalness` of 1. `ctm_sas_lenses` is flagged cloth like
    // the rest of the kit and is metal everywhere at roughness 0.125, a mirror.
    // Drawn as cloth the SAS mask had two flat pale-grey discs for eyes.
    const mirror = cs3d.constMetal === 1;
    if ((cs3d.cloth || cs3d.sss) && !mirror) {
      m.metalness = 0;
      m.metalnessMap = null;
    }
    // A body is closed and drawn one-sided whatever its vmat says. A weapon is
    // not always (the taser's charge meter is a card), so it keeps its own.
    m.side = sides ? src.side : THREE.FrontSide;
    // A weapon's few blended pieces (scope glass, the sticker slivers, the
    // molotov's flame card) stay blended: drawn solid they are grey plates.
    if (src.transparent) {
      m.transparent = true;
      m.opacity = src.opacity;
      m.depthWrite = src.depthWrite;
      m.side = src.side;
    }
    if (src.alphaTest > 0) m.alphaTest = src.alphaTest;
    // Cloth: the sheen lobe CS2 gives fatigues, vests and balaclavas.
    //
    // **The sheen is the albedo.** `g_flSheenTintColor` is a tint over the
    // surface's own colour, not a colour of its own — fabric sheen is light off
    // the fibres, and the fibres are whatever colour the cloth is. Read as a
    // standalone colour (three's `sheenColor`, default white) the lobe is an
    // additive white light that owes nothing to the texture under it, and since
    // its peak sits at the silhouette and is independent of N·L, that is
    // literally a rim light welded to every body: measured on this scene it more
    // than doubled the brightest pixel on tan fatigues and multiplied it by
    // **18** on the CT's near-black kit, where the vest's own colour then
    // accounted for about 5% of what you saw. Hence the black torsos that
    // rendered as grey smears and the halo around everyone.
    //
    // Driven from the base map instead, the two scale together: black cloth
    // gets a black sheen (nothing), tan cloth gets a tan one, and no lighting
    // condition can make either brighter than the material's own colour allows.
    // `g_flSheenScale` rides along as the weight it is, clamped, over
    // SHEEN_SCALE — the vmats ship 0.667, 1.0 and 1.2, and three's `sheen` is
    // documented as a 0..1 weight over an already strong lobe.
    //
    // The sun's mirror lobe had been taken off the bodies for looking like
    // latex (it is back, BodySunLightingModel), and that fix did not take:
    // the cloth lobe beside it was the one holding a white light.
    if (cs3d.cloth && cs3d.sheen > 0 && !mirror) {
      const tint = Array.isArray(cs3d.sheenTint) ? cs3d.sheenTint : [1, 1, 1];
      const k = Math.min(1, cs3d.sheen) * SHEEN_SCALE;
      // `texture()` decodes the map's sRGB to working space, so this is the
      // same linear albedo the diffuse term uses.
      const albedo = m.map ? texture(m.map).rgb : vec3(m.color.r, m.color.g, m.color.b);
      // The weight rides in the node; this only turns the lobe on (`useSheen`),
      // and `sheenColor` is unused once `sheenNode` is set.
      m.sheen = 1;
      m.sheenRoughness = SHEEN_ROUGHNESS;
      m.sheenNode = albedo.mul(vec3(tint[0], tint[1], tint[2])).mul(float(k));
    }
    // Roughness floors. Skin has no subsurface term here (three has no SSS) and
    // cloth has no business being glossy at all; both stop a surface reading as
    // wet, and the cloth one is also what keeps a texture that lost its
    // roughness channel from rendering as chrome.
    const floor = mirror ? 0 : cs3d.sss ? SKIN_ROUGHNESS_MIN : cs3d.cloth ? CLOTH_ROUGHNESS_MIN : 0;
    if (floor > 0 && m.roughnessMap) {
      m.roughnessNode = texture(m.roughnessMap).g.max(float(floor));
    }
    for (const t of [m.map, m.normalMap, m.roughnessMap, m.aoMap]) if (t) t.anisotropy = 8;
    // What the pack actually said about this material, once per material name.
    // Every rail above is a guess about a texture nobody can see from here: if
    // a body still reads wrong, this is the line that says whether the vmat
    // flagged it cloth at all, and what it asked for.
    if (!quiet && !SEEN_MATS.has(m.name)) {
      SEEN_MATS.add(m.name);
      const band = (c) => (c ? `${pct(c.min)}-${pct(c.max)}(µ${pct(c.mean)})` : 'n/a');
      console.log(
        `cs3d: body material ${m.name || '(unnamed)'} —` +
          ` cloth=${!!cs3d.cloth} sss=${!!cs3d.sss} sheen=${cs3d.sheen ?? 0}` +
          ` ao=${cs3d.aoMasking ?? 1}→${m.aoMapIntensity}${aoEmpty ? ' (channel empty, AO dropped)' : ''}` +
          ` metal=${m.metalness}` +
          ` | ORM%  AO ${band(stats?.r)}  rough ${band(stats?.g)}  metal ${band(stats?.b)}`
      );
    }
    return m;
  }

  /**
   * The material for something that is not a body but stands in the same
   * light: the gun in a body's hands. One per loader material for every object
   * that wears it, because its ambient is read from the object being drawn
   * (`userData.cs3dAmbient`, eighteen floats: an ambient cube in the order
   * PlayerBody keeps its own) rather than held by the material. A body's own
   * materials predate that and hold theirs.
   */
  propMaterial(src) {
    const L = this._propLighting;
    if (!L || L.shade !== (this.sunShade || null) || L.aoShare !== (this.aoShare || null) || L.lights !== (this.dynamicLights || null)) {
      // The viewer was rebuilt: the nodes these were compiled against are gone.
      for (const m of this._propMats.values()) m.dispose();
      this._propMats.clear();
      this._propLighting = {
        ambient: objectAmbient(),
        shade: this.sunShade || null,
        aoShare: this.aoShare || null,
        lights: this.dynamicLights || null
      };
    }
    let m = this._propMats.get(src);
    if (!m) {
      m = this.buildMaterial(src, this._propLighting, { quiet: true, sides: true });
      m.userData.cs3dProp = true;
      this._propMats.set(src, m);
    }
    return m;
  }

  /**
   * The material for the first-person pass: the player's own arms and gun.
   *
   * The same light as a body in every term, so the rifle in the player's hands
   * and the same rifle in a bot's are one colour standing in one place. What is
   * different is where it is drawn: the pass has a scene of its own that IS
   * the camera's space (viewModel.js createViewModelPass), so a normal or a
   * position there has to be carried into the map's before the ambient cube or
   * a muzzle flash can be asked about it. `setViewLight` keeps that current.
   *
   * The pass keeps its own sun (and the gun's shadow on the hands) as a light
   * in its scene; nothing here replaces that.
   */
  viewMaterial(src) {
    const lights = this.dynamicLights || null;
    const viewShade = this.viewShade || null;
    let L = this._viewLighting;
    if (!L || L.lights !== lights || L.viewShade !== viewShade) {
      // The viewer was rebuilt: the lights these were compiled against are gone.
      for (const m of this._viewMats.values()) m.dispose();
      this._viewMats.clear();
      const toWorld = L?.toWorld || uniform(new THREE.Matrix4());
      const space = {
        position: (p) => toWorld.mul(vec4(p, 1)).xyz,
        direction: (d) => toWorld.mul(vec4(d, 0)).xyz
      };
      L = this._viewLighting = {
        ambient: L?.ambient || Array.from({ length: 6 }, () => uniform(new THREE.Color(FALLBACK_AMBIENT, FALLBACK_AMBIENT, FALLBACK_AMBIENT))),
        // The world's shadows on the gun, where the gun is in the world.
        shade: viewShade ? viewShade(space.position(positionWorld)) : null,
        aoShare: null,
        lights,
        viewShade,
        toWorld,
        space
      };
    }
    let m = this._viewMats.get(src);
    if (!m) {
      m = this.buildMaterial(src, L, { quiet: true, sides: true });
      this._viewMats.set(src, m);
    }
    return m;
  }

  /**
   * Where the first-person pass is this frame.
   * @param {ArrayLike<number>|null} cube  the map's ambient at the eye (ProbeGrid.sample), or null to leave it
   * @param {THREE.Matrix4} cameraWorld    the world camera's matrix: the pass's scene, in the map
   */
  setViewLight(cube, cameraWorld) {
    const L = this._viewLighting;
    if (!L) return;
    if (cube) for (let c = 0; c < 6; c++) L.ambient[c].value.setRGB(cube[c * 3], cube[c * 3 + 1], cube[c * 3 + 2]);
    if (cameraWorld) L.toWorld.value.copy(cameraWorld);
  }

  /**
   * Stand a loose object in the same light as the bodies: a weapon on the
   * ground, a grenade in the air. Its meshes take the prop materials and one
   * ambient cube between them, which is returned for `lightProp` to keep
   * current as the object moves.
   *
   * Left to the loader's materials these were lit by the scene's sun and a
   * tenth of a sky probe and nothing else: a rifle dropped in a tunnel was as
   * bright as one in the yard, and a different colour from the one in the hands
   * of the player standing over it.
   */
  dressProp(object) {
    const cube = new Float32Array(18).fill(FALLBACK_AMBIENT);
    object.traverse((o) => {
      if (!o.isMesh || !o.material || Array.isArray(o.material)) return;
      if (!o.material.userData?.cs3dProp) o.material = this.propMaterial(o.material);
      o.userData.cs3dAmbient = cube;
    });
    return cube;
  }

  /**
   * The map's baked ambient at a scene position, into a cube from `dressProp`.
   * @param {Float32Array} cube
   * @param {{x:number,y:number,z:number}} at  scene space
   * @param {number} [lift]  units above `at` to read the grid; something lying on a floor sits in the floor's own darkening
   */
  lightProp(cube, at, lift = 0) {
    const grid = this.getProbeGrid?.();
    if (grid && cube) grid.sample(at.x, at.y + lift, at.z, cube);
  }

  /** A new body for a side ('T' | 'CT'). Only valid once `ready`. */
  createBody(side) {
    return new PlayerBody(this, side);
  }
}

/**
 * An ambient cube read from whatever object is being drawn: six uniforms that
 * take `object.userData.cs3dAmbient` (see `propMaterial`) as it is drawn.
 */
function objectAmbient() {
  return Array.from({ length: 6 }, (_, i) =>
    uniform(new THREE.Color(FALLBACK_AMBIENT, FALLBACK_AMBIENT, FALLBACK_AMBIENT)).onObjectUpdate(({ object }, self) => {
      const a = object?.userData?.cs3dAmbient;
      if (a) self.value.setRGB(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]);
      else self.value.setRGB(FALLBACK_AMBIENT, FALLBACK_AMBIENT, FALLBACK_AMBIENT);
    })
  );
}

/** A pose clip's first key, by bone: what it adds to the pose under it. */
function poseOffset(clip) {
  const q = new Map();
  const p = new Map();
  for (const t of clip.tracks) {
    const dot = t.name.lastIndexOf('.');
    const bone = t.name.slice(0, dot);
    const prop = t.name.slice(dot + 1);
    if (prop === 'quaternion') q.set(bone, new THREE.Quaternion().fromArray(t.values, 0).normalize());
    else if (prop === 'position') p.set(bone, new THREE.Vector3().fromArray(t.values, 0));
  }
  return { q, p };
}

/** `clip` with a pose offset applied to every key; bones the clip leaves at rest are offset from rest. */
function withOffset(clip, offset, rig) {
  const seen = new Set();
  const tracks = clip.tracks.map((t) => {
    seen.add(t.name);
    const dot = t.name.lastIndexOf('.');
    const bone = t.name.slice(0, dot);
    const prop = t.name.slice(dot + 1);
    if (prop === 'quaternion' && offset.q.has(bone)) {
      const d = offset.q.get(bone);
      const v = Float32Array.from(t.values);
      for (let i = 0; i + 3 < v.length; i += 4) _q.fromArray(v, i).multiply(d).toArray(v, i);
      return new t.constructor(t.name, t.times, v, t.getInterpolation());
    }
    if (prop === 'position' && offset.p.has(bone)) {
      const d = offset.p.get(bone);
      const v = Float32Array.from(t.values);
      for (let i = 0; i + 2 < v.length; i += 3) {
        v[i] += d.x;
        v[i + 1] += d.y;
        v[i + 2] += d.z;
      }
      return new t.constructor(t.name, t.times, v, t.getInterpolation());
    }
    return t;
  });
  for (const [bone, d] of offset.q) {
    const name = `${bone}.quaternion`;
    const rest = rig.getObjectByName(bone);
    if (seen.has(name) || !rest || Math.abs(d.w) > 1 - 1e-7) continue;
    tracks.push(new THREE.QuaternionKeyframeTrack(name, [0], _q.copy(rest.quaternion).multiply(d).toArray()));
  }
  for (const [bone, d] of offset.p) {
    const name = `${bone}.position`;
    const rest = rig.getObjectByName(bone);
    if (seen.has(name) || !rest || d.lengthSq() < 1e-10) continue;
    tracks.push(new THREE.VectorKeyframeTrack(name, [0], [rest.position.x + d.x, rest.position.y + d.y, rest.position.z + d.z]));
  }
  return new THREE.AnimationClip(clip.name, clip.duration, tracks);
}

/**
 * Where a weapon model sits on the body's `wpn` bone: the matrix that takes the
 * model's own space into `wpn`'s.
 *
 * The engine bone-merges: the model's root bone, `weapon`, IS `wpn`, so the
 * answer is that bone's inverse and nothing is solved for. (The pack's
 * `vmOffset` is the same placement recovered by fitting barrels to the
 * first-person clips, within a unit and a half of this for most weapons and
 * left at zero for the USP-S, the revolver, the dual pistols and the bomb.
 * A hand that grips the wrong thing by a unit shows, so the fit is only the
 * fallback for a model that has no `weapon` bone.)
 *
 * @param {THREE.Object3D} object  the model, not parented to anything yet
 */
export function weaponMerge(object, stats, rootRotationX = -90) {
  object.updateMatrixWorld(true);
  const bone = object.getObjectByName('weapon');
  if (bone) {
    const merge = new THREE.Matrix4().copy(bone.matrixWorld).invert().multiply(object.matrixWorld);
    // Three models carry a second piece for the left hand, on its own bone:
    // the dual pistols' other gun, the push daggers' other blade, the
    // Molotov's lighter. Nothing in the pack poses a left hand to hold one
    // (those clips are per weapon and not packed), so left where the model
    // has it the piece hangs in the air beside the body. It is folded away
    // until the pack carries the clips that hold it.
    const left = object.getObjectByName('weapon_hand_l');
    if (left) left.scale.setScalar(0);
    // The dual pistols also keep each gun's grip at the model's root rather
    // than a grip's distance below it, so merged as it is the right gun sits
    // above the fist. It goes where a pistol's grip goes.
    const grip = object.getObjectByName(GRIP_BONE);
    if (left && grip && Array.isArray(stats?.muzzle)) {
      const at = new THREE.Vector3().setFromMatrixPosition(grip.matrixWorld).applyMatrix4(merge);
      const [fwd, up, right] = GRIP_TARGET.pistol;
      // GRIP_TARGET is the mount's frame (y up, z right); `wpn` is Source's (z up, y left).
      merge.premultiply(_m4.makeTranslation(fwd - at.x, -right - at.y, up - at.z));
    }
    return merge;
  }
  const off = gripFallbackOffset(object, stats) || stats?.vmOffset || [0, 0, 0];
  return new THREE.Matrix4().makeRotationX(-rootRotationX * DEG).multiply(_m4.makeTranslation(off[0], off[1], off[2]));
}

/** A weapon's bare name as the pack lists it, or '' when the pack has nothing to show for it. */
function heldName(weapons, name) {
  const bare = String(name || '')
    .toLowerCase()
    .replace(/^weapon_/, '');
  if (!bare || !weapons?.stats) return '';
  if (weapons.stats(bare)?.file) return bare;
  // A knife the pack does not carry is still a knife.
  if (/knife|bayonet/.test(bare) && weapons.stats('knife')?.file) return 'knife';
  return '';
}

/**
 * One loader per page. The explorer, the timeline's 3D view and (later) the
 * bots all draw the same two agents, and the pack is 9 MB: fetch it once and
 * clone bodies from it wherever they are needed.
 */
let shared = null;
export function sharedPlayerModels() {
  if (!shared) shared = new PlayerModels();
  return shared;
}

// ---------------------------------------------------------------------------

/**
 * One animated body. Drive it with `set(state)` every frame and `update(dt)`;
 * `group` is the scene object to place (position in scene units, `rotation.y`
 * is the Source yaw in radians — the packed model faces +x).
 */
export class PlayerBody {
  constructor(models, side) {
    this.models = models;
    this.side = null;
    this.group = new THREE.Group();
    this.group.name = 'player';
    liveBodies.add(this);
    /**
     * This body's ambient cube, six irradiance uniforms in scene axis order
     * (+x, −x, +y up, −y, +z, −z), resampled from the map's probe grid every
     * frame. Shared by every material on the body.
     */
    this.lighting = {
      ambient: Array.from({ length: 6 }, () => uniform(new THREE.Color(FALLBACK_AMBIENT, FALLBACK_AMBIENT, FALLBACK_AMBIENT))),
      shade: models.sunShade || null,
      aoShare: models.aoShare || null,
      lights: models.dynamicLights || null
    };
    this._cube = new Float32Array(18).fill(FALLBACK_AMBIENT);
    /**
     * The weapon in its hands. `want` is what the state asks for, `object`
     * what is mounted (null while its model is on the way).
     */
    this.held = { want: '', object: null, request: 0 };
    /** bare name → { object, fix } already cloned and dressed for this body. */
    this._heldCache = new Map();
    this.wpnBone = null;
    this.handBone = null;
    this.gripMount = null;
    this.model = null;
    this.mixer = null;
    this.actions = new Map(); // `${set}/${name}` → AnimationAction
    this.aimBones = [];
    this.oneShot = null; // { action, fade }
    this._deadHold = null;
    this._wasAlive = true;
    this._flinch = [0, 0, 0];
    /** clip name → the hit reaction's action on this body's mixer. */
    this._flinchActions = new Map();
    this._ragdoll = null;
    this._ragdollWanted = null;
    /** Blend inputs, smoothed. */
    this.speed = 0;
    this.relYaw = 0;
    this.air = 0;
    this.duck = 0;
    this.pitch = 0;
    this.phase = 0;
    this.locoSet = 'rifle';
    /** set → weight, eased, so a weapon switch cross-fades the locomotion set. */
    this.setWeights = new Map();
    this.runSpeed = DEFAULT_WEAPON_SPEED;
    this.state = {
      speed: 0,
      moveYaw: 0,
      viewYaw: 0,
      pitch: 0,
      duck: 0,
      airborne: false,
      weapon: '',
      alive: true
    };
    this.setSide(side);
  }

  /** Swap the team model (teams change sides at half). */
  setSide(side) {
    if (side === this.side) return;
    const tmpl = this.models.models[side];
    if (!tmpl) return;
    if (this.model) {
      this.mixer.stopAllAction();
      this.mixer.uncacheRoot(this.model);
      this.group.remove(this.model);
      for (const m of this._ownMaterials || []) m.dispose();
    }
    this.side = side;
    this.model = cloneSkinned(tmpl.scene);
    // Materials are this body's own, because the ambient in them is where this
    // body is standing. SkeletonUtils.clone shares them with the template.
    const mine = new Map();
    this.model.traverse((o) => {
      if (!o.isMesh) return;
      let m = mine.get(o.material);
      if (!m) mine.set(o.material, (m = this.models.buildMaterial(o.material, this.lighting)));
      o.material = m;
      // With the bodies' own shadow pass a body stays out of the map's sun
      // shadow map from its first frame: that map is only redrawn when the
      // camera has travelled, so a body drawn into it leaves a shadow standing
      // where it was.
      if (this.models.sunShade) o.castShadow = false;
    });
    this._ownMaterials = [...mine.values()];
    markXrayObject(this.model);
    this.group.add(this.model);
    this.mixer = new THREE.AnimationMixer(this.model);
    this.actions.clear();
    this._flinchActions.clear();
    this.setWeights.clear();
    this.oneShot = null;
    this._deadHold = null;
    this._flinch[0] = this._flinch[1] = this._flinch[2] = 0;
    this._stopRagdoll();
    // The packed model root (rotated −90° about x): under it everything is in
    // Source's frame, which is where the aim tilt is expressed.
    const rootMotion = this.model.getObjectByName('root_motion');
    this.frameNode = rootMotion ? rootMotion.parent : this.model;
    this.aimBones = [];
    for (const [name, w] of AIM_BONES) {
      const b = this.model.getObjectByName(name);
      if (b) this.aimBones.push({ bone: b, w, base: b.quaternion.clone() });
    }
    this._tilted = false;
    this.hitboxes = tmpl.hitboxes;
    this._mountWeapon();
  }

  /**
   * The weapon's place on this skeleton.
   *
   * The agents carry a `wpn` bone under `root_motion`, beside the pelvis and
   * not under the hands, and every clip animates it: the weapon's own root
   * bone goes on it, and the clip's hands are posed to the grip that puts
   * there (the hand's attach point lands on the weapon's `ag1_hand_r` marker
   * to a fraction of a unit). The aim, though, is a tilt of the spine applied
   * after the clip (`_aim`), which `wpn` is not under, so a gun left on `wpn`
   * would stay level while the hands holding it looked up. So the gun hangs
   * off the right hand instead, and every frame it is put where `wpn` says it
   * is relative to that hand BEFORE the tilt (`_holdWeapon`). The tilt then
   * carries hand and gun together.
   */
  _mountWeapon() {
    const wpn = this.model.getObjectByName('wpn');
    const hand = this.model.getObjectByName('hand_R');
    const had = this.held.object;
    this.wpnBone = this.handBone = this.gripMount = null;
    if (!wpn || !hand) return;
    const mount = new THREE.Group();
    mount.name = 'wpnMount';
    mount.matrixAutoUpdate = false;
    hand.add(mount);
    this.wpnBone = wpn;
    this.handBone = hand;
    this.gripMount = mount;
    // A side change keeps what was in the hands.
    if (had) {
      mount.add(had);
      refreshBodyShadowLayers(this.group);
    }
  }

  /**
   * Bring the hands in line with `state.weapon`. A weapon's model arrives on
   * its own time the first time anything asks for it; until then the hands
   * are empty, as they were.
   */
  _syncWeapon(alive) {
    const weapons = this.models.weapons;
    const want = alive && this.gripMount ? heldName(weapons, this.state.weapon) : '';
    const held = this.held;
    if (want === held.want) return;
    held.want = want;
    held.request++;
    if (held.object) {
      held.object.removeFromParent();
      held.object = null;
      refreshBodyShadowLayers(this.group);
    }
    if (!want) return;
    const ready = this._heldCache.get(want);
    if (ready) return this._showWeapon(ready);
    const template = weapons.models?.get?.(want);
    if (template) return this._showWeapon(this._dressWeapon(want, template));
    const request = held.request;
    Promise.resolve(weapons.model(want)).then((tmpl) => {
      if (!tmpl || request !== this.held.request || !this.gripMount) return;
      this._showWeapon(this._dressWeapon(want, tmpl));
    });
  }

  /** This body's own copy of a weapon: cloned, in the body's light, placed at its grip. */
  _dressWeapon(name, template) {
    const weapons = this.models.weapons;
    const stats = weapons.stats(name) || {};
    const object = cloneSkinned(template);
    object.traverse((o) => {
      if (!o.isMesh) return;
      o.material = this.models.propMaterial(o.material);
      // The body's own ambient, by reference: it is refilled every frame.
      o.userData.cs3dAmbient = this._cube;
      o.frustumCulled = false;
      o.castShadow = false;
    });
    markXrayObject(object);
    const entry = { object, fix: weaponMerge(object, stats, weapons.manifest?.frame?.rootRotationX) };
    this._heldCache.set(name, entry);
    return entry;
  }

  _showWeapon(entry) {
    this.held.object = entry.object;
    this._heldFix = entry.fix;
    this.gripMount.add(entry.object);
    // A model that arrives between frames is placed before anything reads it.
    this._holdWeapon();
    refreshBodyShadowLayers(this.group);
  }

  /**
   * Put the gun where the clip has it, in the right hand's frame, from the
   * pose the mixer just wrote and before the aim tilts it (see `_mountWeapon`).
   */
  _holdWeapon() {
    if (!this.held.object || !this.gripMount) return;
    this.handBone.updateWorldMatrix(true, false);
    this.wpnBone.updateWorldMatrix(true, false);
    this.gripMount.matrix.copy(this.handBone.matrixWorld).invert().multiply(this.wpnBone.matrixWorld).multiply(this._heldFix);
    this.gripMount.matrixWorldNeedsUpdate = true;
  }

  /**
   * TraceAttack's aim punch, as extra spine tilt so other players (and third
   * person) see the same snap the camera takes.
   */
  applyFlinch(delta) {
    if (!delta) return;
    this._flinch[0] += delta.pitch || 0;
    this._flinch[1] += delta.yaw || 0;
    this._flinch[2] += delta.roll || 0;
  }

  /**
   * The game's own hit reaction: one of its flinch clips, picked by where the
   * bullet landed and which side it came from (src/cs3d/flinchClips.js), laid
   * over whatever the body is doing. It starts at the jolt and eases back to
   * nothing by itself, in about half a second.
   *
   * @param {object} hit
   * @param {string} [hit.hitgroup]
   * @param {number} [hit.fromYaw]  Source degrees: the direction from this body to the shooter
   * @returns {boolean} whether a reaction started
   */
  flinchFrom({ hitgroup = 'chest', fromYaw = NaN } = {}) {
    const set = this.models.clips?.flinch;
    if (!set || !this.mixer || !this._wasAlive || this._ragdoll) return false;
    const name = flinchClipName((n) => set.has(n), {
      hitgroup,
      side: hitSide(fromYaw, this.state.viewYaw),
      weaponClass: weaponClassOf(this.state.weapon)
    });
    if (!name) return false;
    let a = this._flinchActions.get(name);
    if (!a) {
      a = this.mixer.clipAction(set.get(name));
      a.setLoop(THREE.LoopOnce, 1);
      a.clampWhenFinished = false;
      this._flinchActions.set(name, a);
    }
    // A second bullet in the same place starts the jolt again.
    a.reset();
    a.enabled = true;
    a.paused = false;
    a.weight = 1;
    a.timeScale = 1;
    a.play();
    return true;
  }

  /**
   * Become a ragdoll with the bullet force from this hit. Called on the
   * death transition; no-ops if the skeleton is too thin to simulate.
   */
  startRagdoll(opts = {}) {
    this._ragdollWanted = opts;
  }

  _stopRagdoll() {
    this._ragdoll?.restore();
    this._ragdoll = null;
    this._ragdollWanted = null;
  }

  _beginRagdoll() {
    if (!this.model) return false;
    // Capture the live pose, including this frame's flinch, before the mixer
    // is stopped: C_CSRagdoll::InitAsClientRagdoll copies the current bones.
    this.group.updateWorldMatrix(true, true);
    const force = this._ragdollWanted?.force || null;
    const hitPos = this._ragdollWanted?.hitPos || null;
    const rag = createBoneRagdoll(this.model, {
      groundY: this.group.position.y,
      force,
      hitPos
    });
    this._ragdollWanted = null;
    if (!rag) return false;
    this.mixer?.stopAllAction();
    this._ragdoll = rag;
    this._deadHold = null;
    return true;
  }

  _decayFlinch(dt) {
    const h = Math.abs(dt);
    if (!(h > 0)) return;
    const e = Math.exp(-PUNCH_DECAY_EXP * h);
    this._flinch[0] *= e;
    this._flinch[1] *= e;
    this._flinch[2] *= e;
    const lin = PUNCH_DECAY_LIN * h;
    const mag = Math.hypot(this._flinch[0], this._flinch[1], this._flinch[2]);
    if (mag > lin) {
      const k = 1 - lin / mag;
      this._flinch[0] *= k;
      this._flinch[1] *= k;
      this._flinch[2] *= k;
    } else {
      this._flinch[0] = this._flinch[1] = this._flinch[2] = 0;
    }
  }

  /** Per-frame inputs. Angles in Source degrees; speed u/s; duck 0..1. */
  set(state) {
    Object.assign(this.state, state);
  }

  /**
   * Back to a live body standing still, for whoever wears it next: out of the
   * ragdoll or the death clip, no hit reaction half played, no punch left.
   * A body that is kept and handed on (the duel bots, duelMode.js) instead of
   * built again, because building one generates and compiles its materials
   * all over: half a second of frozen frames per body.
   */
  reset() {
    if (!this.model) return;
    this._ragdollWanted = null;
    for (const a of this._flinchActions.values()) a.stop();
    if (this.oneShot) {
      this.oneShot.action.stop();
      this.oneShot = null;
    }
    this._flinch[0] = this._flinch[1] = this._flinch[2] = 0;
    Object.assign(this.state, { speed: 0, pitch: 0, duck: 0, airborne: false, alive: true });
    this.speed = 0;
    this.air = 0;
    this.duck = 0;
    this.pitch = 0;
    // The revive path of update(): stops the death, puts the bones back.
    this.update(0);
  }

  _action(set, name, loop = true) {
    const key = `${set}/${name}`;
    let a = this.actions.get(key);
    if (a) return a;
    const clip = this.models.clips[set]?.get(name);
    if (!clip) return null;
    a = this.mixer.clipAction(clip);
    a.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
    a.clampWhenFinished = !loop;
    a.enabled = true;
    a.weight = 0;
    // Loops are read at the shared phase, not free-run (see header).
    a.timeScale = loop ? 0 : 1;
    a.play();
    this.actions.set(key, a);
    return a;
  }

  /**
   * Play a full-body clip once over the locomotion (plant, throw, death).
   * Locomotion weights are scaled down by the one-shot's weight while it runs.
   */
  playOnce(set, name, { fade = 0.12 } = {}) {
    const a = this._action(set, name, false);
    if (!a) return null;
    a.reset();
    a.weight = 1;
    a.fadeIn(fade);
    this.oneShot = { action: a, fade };
    return a;
  }

  /** First packed death clip, preferring a forward fall. */
  _deathClipName() {
    const map = this.models.clips?.shared;
    if (!map) return null;
    if (map.has('death_front')) return 'death_front';
    for (const name of map.keys()) {
      if (String(name).startsWith('death_')) return name;
    }
    return null;
  }

  /**
   * Fall over and stay down. `snap` jumps to the last frame so a seek onto a
   * corpse is a body on the floor, not a replay of the fall.
   */
  _playDeath(snap = false) {
    this.oneShot = null;
    for (const a of this.actions.values()) {
      if (a.timeScale === 0) a.weight = 0;
    }
    const name = this._deathClipName();
    if (!name || !this.mixer) return;
    const a = this._action('shared', name, false);
    if (!a) return;
    a.reset();
    a.setLoop(THREE.LoopOnce, 1);
    a.clampWhenFinished = true;
    a.weight = 1;
    a.enabled = true;
    a.paused = false;
    a.play();
    if (snap) {
      a.time = a.getClip().duration;
      a.paused = true;
    }
    this._deadHold = a;
  }

  _stopDeath() {
    if (this._deadHold) {
      this._deadHold.stop();
      this._deadHold.weight = 0;
      this._deadHold = null;
    }
  }

  _stepDeath(dt) {
    if (!this.mixer || !this._deadHold) return;
    if (this._deadHold) {
      const clip = this._deadHold.getClip();
      const dur = clip.duration;
      if (this._deadHold.time >= dur - 1e-3 && dt >= 0) this._deadHold.paused = true;
      else if (this._deadHold.time <= 1e-3 && dt < 0) this._deadHold.paused = true;
      else this._deadHold.paused = false;
    }
    this.mixer.update(dt);
  }

  /**
   * Advance the blend and the mixer. `dt` seconds of wall time (or demo time,
   * when scrubbing).
   */
  update(dt) {
    if (!this.model) return;
    const s = this.state;
    const g = this.group;
    const alive = s.alive !== false;
    // A dead player has dropped what they held (the demo draws it on the ground).
    this._syncWeapon(alive);
    if (!alive) {
      g.visible = true;
      g.rotation.y = s.viewYaw * DEG;
      if (this._wasAlive) {
        if (this._ragdollWanted && this._beginRagdoll()) {
          /* ragdoll owns the pose */
        } else this._playDeath(!(dt > 0));
      }
      this._wasAlive = false;
      this._unaim();
      if (this._ragdoll?.active) this._ragdoll.step(dt);
      else this._stepDeath(dt);
      this._light();
      return;
    }
    if (!this._wasAlive) {
      this._stopDeath();
      this._stopRagdoll();
      // A ragdoll death stopped EVERY cached action (`_beginRagdoll`'s
      // stopAllAction), and a stopped action ignores the weights `_blend`
      // writes — so a body revived by a round switch or a scrub back slid
      // around frozen in its restored pose. Re-activate the loops; `_blend`
      // re-zeros and reweights them every frame anyway.
      for (const a of this.actions.values()) {
        if (a.timeScale === 0) {
          a.paused = false;
          a.enabled = true;
          a.play();
        }
      }
      this._flinch[0] = this._flinch[1] = this._flinch[2] = 0;
    }
    this._wasAlive = true;
    g.visible = true;
    g.rotation.y = s.viewYaw * DEG;
    this._decayFlinch(dt);

    // Smooth the blend inputs: a demo's per-tick velocity is quantised to
    // ¼ u / tick, and the direction of a nearly-still body is noise.
    //
    // On |dt|, not dt. These always converge toward the target, whichever way
    // the clock is running — a viewer scrubbing back hands out a negative
    // delta, and `1 − e^(−dt/τ)` for dt < 0 is negative, which walks each of
    // these AWAY from its target and grows without bound as the step gets
    // bigger. The phase and the mixer below do want the sign; a smoother never
    // does.
    const ease = (tau) => 1 - Math.exp(-Math.abs(dt) / tau);
    const k = ease(0.08);
    this.speed += (s.speed - this.speed) * k;
    const rel = s.speed > IDLE_SPEED ? wrap180(s.moveYaw - s.viewYaw) : this.relYaw;
    this.relYaw += wrap180(rel - this.relYaw) * k;
    this.relYaw = wrap180(this.relYaw);
    this.air += ((s.airborne ? 1 : 0) - this.air) * ease(0.06);
    this.duck += (Math.max(0, Math.min(1, s.duck)) - this.duck) * ease(0.05);
    this.pitch += (s.pitch - this.pitch) * ease(0.04);

    const set = locoSetOf(this.models.clips, weaponClassOf(s.weapon));
    this.locoSet = set;
    this.runSpeed = runSpeedOf(s.weapon);

    // Order matters, and not only for the obvious reason. `_unaim` has to run
    // before BOTH of the next two lines: before `_blend`, because it creates
    // actions lazily and a new binding snapshots the bone it finds as the pose
    // to blend back toward at partial weight; and before `mixer.update`,
    // because that is what may or may not overwrite the bone at all.
    this._unaim();
    this._blend(set, dt);
    this.mixer.update(dt);
    this._holdWeapon();
    this._aim();
    this._light();
  }

  /**
   * The map's baked ambient where this body is standing, into its uniforms.
   *
   * Sampled at chest height rather than at the feet: the grid is interpolated,
   * and a point 40 units up is the better single answer for a whole body
   * (feet-height cells sit inside the floor's own darkening).
   */
  _light() {
    const grid = this.models.getProbeGrid?.();
    const amb = this.lighting.ambient;
    if (!grid) return;
    const p = this.group.position;
    const cube = grid.sample(p.x, p.y + 40, p.z, this._cube);
    for (let c = 0; c < 6; c++) amb[c].value.setRGB(cube[c * 3], cube[c * 3 + 1], cube[c * 3 + 2]);
  }

  /**
   * Locomotion weights and the shared phase. The current set eases in and the
   * previous one out (a weapon switch cross-fades rifle legs into knife legs
   * rather than popping); each set with any weight gets the same blend.
   */
  _blend(set, dt) {
    const sw = this.setWeights;
    if (!sw.has(set)) sw.set(set, sw.size ? 0 : 1);
    // |dt|, like the smoothers in update(): a rewind still blends toward the set.
    const ease = 1 - Math.exp(-Math.abs(dt) / 0.12);
    let total = 0;
    for (const [k, w] of sw) {
      const nw = w + ((k === set ? 1 : 0) - w) * ease;
      if (k !== set && nw < 1e-3) sw.delete(k);
      else {
        sw.set(k, nw);
        total += nw;
      }
    }

    // Everything under a running one-shot is scaled down by its weight.
    let locoScale = 1;
    if (this.oneShot) {
      const a = this.oneShot.action;
      const clip = a.getClip();
      if (a.time >= clip.duration - 1e-3 || !a.isRunning()) {
        a.fadeOut(this.oneShot.fade);
        this.oneShot = null;
      } else locoScale = 1 - a.getEffectiveWeight();
    }

    // Zero every loop's weight, then add the ones that carry it. Actions are
    // created lazily; a set that lacks a clip simply contributes nothing.
    for (const a of this.actions.values()) if (a.timeScale === 0) a.weight = 0;

    let phaseAdvanced = false;
    for (const [k, w] of sw) {
      const scale = (w / (total || 1)) * locoScale;
      if (scale < 1e-4) continue;
      // The phase advances once, on the current set's cadence.
      this._blendSet(k, scale, k === set && !phaseAdvanced ? dt : 0);
      if (k === set) phaseAdvanced = true;
    }
  }

  /** One locomotion set's loops at `scale` of the body's weight. */
  _blendSet(set, scale, dt) {
    const gait = this.models.gait[set] || {};
    const speed = this.speed;
    const duck = this.duck;
    const air = this.air;
    const walkRef = this.runSpeed * WALK_SPEED_SCALE;
    const runRef = this.runSpeed;

    // Gait weights on the stand layer: idle → walk → run by speed.
    let wIdle = 0;
    let wWalk = 0;
    let wRun = 0;
    if (speed <= IDLE_SPEED) wIdle = 1;
    else if (speed < walkRef) {
      wWalk = (speed - IDLE_SPEED) / (walkRef - IDLE_SPEED);
      wIdle = 1 - wWalk;
    } else if (speed < runRef) {
      wRun = (speed - walkRef) / (runRef - walkRef);
      wWalk = 1 - wRun;
    } else wRun = 1;
    // Crouch layer: idle_crouch → crouch loop.
    const crouchRef = Math.max(20, this.runSpeed * 0.34);
    const wCrouchMove = speed <= IDLE_SPEED ? 0 : Math.min(1, (speed - IDLE_SPEED) / (crouchRef - IDLE_SPEED));

    // Directional weights: the two nearest of eight.
    const dir = dirWeights(DIRS, this.relYaw);
    const airDir = speed > AIR_MOVE_SPEED ? dirWeights(AIR_DIRS, this.relYaw) : null;

    // Shared phase: cadence is a weighted mix of each active loop's cycles/s.
    const cps = (name, w) => {
      if (!(w > 0)) return 0;
      const clip = this.models.clips[set]?.get(name);
      const authored = gait[name.split('_')[0]];
      if (!clip || !authored || clip.duration <= 0) return 0;
      return (w * speed) / (authored * clip.duration);
    };
    let rate = 0;
    let rateW = 0;
    for (const [gaitName, w] of [
      ['walk', wWalk * (1 - duck)],
      ['run', wRun * (1 - duck)],
      ['crouch', wCrouchMove * duck]
    ]) {
      if (!(w > 0)) continue;
      rate += cps(`${gaitName}_n`, w);
      rateW += w;
    }
    // Signed: a demo played backwards walks its legs backwards.
    if (rateW > 0 && dt !== 0) {
      this.phase += (rate / rateW) * dt;
      this.phase -= Math.floor(this.phase);
    }

    const ground = (1 - air) * scale;
    const airW = air * scale;

    const add = (name, w) => {
      if (!(w > 1e-4)) return;
      const a = this._action(set, name, true);
      if (!a) return;
      a.weight += w;
      const d = a.getClip().duration;
      a.time = d > 0 ? this.phase * d : 0;
    };
    // Stand layer.
    add('idle', ground * (1 - duck) * wIdle);
    for (const [d, w] of dir) {
      add(`walk_${d}`, ground * (1 - duck) * wWalk * w);
      add(`run_${d}`, ground * (1 - duck) * wRun * w);
    }
    // Crouch layer.
    add('idle_crouch', ground * duck * (1 - wCrouchMove));
    for (const [d, w] of dir) add(`crouch_${d}`, ground * duck * wCrouchMove * w);
    // Airborne.
    if (airW > 1e-4) {
      if (airDir) {
        for (const [d, w] of airDir) {
          add(`inair_${d}`, airW * (1 - duck) * w);
          add(`inair_crouch_${d}`, airW * duck * w);
        }
      } else {
        add('inair_stand', airW * (1 - duck));
        add('inair_crouch_stand', airW * duck);
      }
    }
    // Idle poses hold a still frame; do not let the phase scrub them.
    for (const name of ['idle', 'idle_crouch', 'inair_stand', 'inair_crouch_stand']) {
      const a = this.actions.get(`${set}/${name}`);
      if (a) a.time = 0;
    }
  }

  /**
   * Put the spine back the way the mixer left it, undoing the last frame's
   * tilt.
   *
   * The tilt is applied on top of the animated pose, out of band, which is only
   * safe if the pose underneath is rewritten every frame. It is not.
   * `PropertyMixer.apply` ends with a compare — if this frame's blended value
   * is bit-identical to the previous frame's, it never calls
   * `binding.setValue` and the bone keeps whatever it is currently holding.
   * Which, after `_aim`, is OUR quaternion, not the clip's.
   *
   * So on any frame that does not move the pose — paused, a redraw forced by a
   * keypress, a scrub that lands on the tick it is already on, stepping back
   * through ticks whose spine barely differs — the tilt was multiplied onto a
   * bone that already carried it. Twice is a lean, five times is a body folded
   * through its own chest with its arms over its head, and it compounded down
   * the chain because each bone inherits its parent's error as well as its own.
   * Restoring first makes the whole thing idempotent: apply once to a known
   * pose, every frame, whatever the mixer decided to do.
   */
  _unaim() {
    if (!this._tilted) return;
    for (const b of this.aimBones) b.bone.quaternion.copy(b.base);
    this._tilted = false;
  }

  /**
   * View pitch as a spine-to-head tilt about the body's lateral axis, applied
   * on top of the mixer's pose. In the model root frame (Source: +x forward,
   * +y left, +z up) a positive Source pitch (looking down) is a positive
   * rotation about +y.
   */
  _aim() {
    if (!this.aimBones.length) return;
    // Whatever the mixer settled on is this frame's base, and what `_unaim`
    // restores next frame. Captured for every bone before any of them moves:
    // the parent walk below reads live values, so a bone must not see a parent
    // that has been tilted for one frame and not the other.
    for (const b of this.aimBones) b.base.copy(b.bone.quaternion);
    // Clamped: the view goes to ±89°, the body does not follow it there.
    const total =
      Math.max(-AIM_PITCH_LIMIT, Math.min(AIM_PITCH_LIMIT, this.pitch + this._flinch[0])) * DEG;
    const roll = this._flinch[2] * DEG;
    if (Math.abs(total) < 1e-4 && Math.abs(roll) < 1e-4) return;
    for (const { bone, w } of this.aimBones) {
      _qDelta.setFromAxisAngle(_yAxis, total * w);
      if (Math.abs(roll) > 1e-4) {
        _qRoll.setFromAxisAngle(_xAxis, roll * w);
        _qDelta.multiply(_qRoll);
      }
      // Parent's orientation in the model root frame (Source axes), from live
      // local values — the chain stops under the −90° root, so +y is lateral.
      _qParent.identity();
      for (let p = bone.parent; p && p !== this.frameNode && p !== this.model; p = p.parent) _qParent.premultiply(p.quaternion);
      _qTmp.copy(_qParent).invert().multiply(_qDelta).multiply(_qParent);
      bone.quaternion.premultiply(_qTmp);
    }
    this._tilted = true;
  }

  dispose() {
    if (this.mixer) {
      this.mixer.stopAllAction();
      this.mixer.uncacheRoot(this.model);
    }
    for (const m of this._ownMaterials || []) m.dispose();
    this._ownMaterials = [];
    // The weapons' geometry and materials are shared; only the skeletons are this body's.
    for (const { object } of this._heldCache.values()) {
      object.removeFromParent();
      object.traverse((o) => o.skeleton?.dispose?.());
    }
    this._heldCache.clear();
    this.held.object = null;
    this.held.want = '';
    this.held.request++;
    this.group.removeFromParent();
    liveBodies.delete(this);
    this._stopRagdoll();
  }
}

/**
 * Every body that exists right now — the walking one, the demo's, a bot's.
 *
 * The sun's shadow map is not redrawn per frame (sky.js: the map is static and
 * the sun does not move, so the pass only runs when the shadow volume has
 * shifted). A body is neither static nor still, so whoever owns the sun needs
 * to know when one of these is on screen. This is that list.
 */
export const liveBodies = new Set();

const _yAxis = new THREE.Vector3(0, 1, 0);
const _xAxis = new THREE.Vector3(1, 0, 0);
const _qDelta = new THREE.Quaternion();
const _qRoll = new THREE.Quaternion();
const _qParent = new THREE.Quaternion();
const _qTmp = new THREE.Quaternion();
const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();

/**
 * Weights of the two directional loops bracketing `angle` (Source degrees,
 * wrapped), as [key, weight] pairs. Directions are on an evenly spaced ring
 * for DIRS; AIR_DIRS is 90° spaced.
 */
function dirWeights(ring, angle) {
  const step = 360 / ring.length;
  let best = null;
  let bestD = 1e9;
  for (const d of ring) {
    const dd = Math.abs(wrap180(angle - d.angle));
    if (dd < bestD) {
      bestD = dd;
      best = d;
    }
  }
  const off = wrap180(angle - best.angle); // signed offset from the nearest
  const t = Math.min(1, Math.abs(off) / step);
  if (t < 1e-4) return [[best.key, 1]];
  // Neighbour on the side of the offset.
  const nb = ring.reduce((acc, d) => {
    const dd = wrap180(d.angle - best.angle);
    if (Math.sign(dd) === Math.sign(off) && Math.abs(Math.abs(dd) - step) < 1e-3) return d;
    return acc;
  }, null);
  if (!nb) return [[best.key, 1]];
  return [
    [best.key, 1 - t],
    [nb.key, t]
  ];
}
