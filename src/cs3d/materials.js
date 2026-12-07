// ---------------------------------------------------------------------------
// src/cs3d/materials.js
// Builds the three.js materials for a map pack and streams their textures in
// behind the geometry.
//
// Two rules shape this file, both learned the hard way on the WebGPU backend:
//
//   1. A material is built ONCE, with its final textures. Swapping a texture
//      into a live node material and flagging needsUpdate leaves the sampler
//      from the old texture bound (r169): a 1x1 nearest-filtered placeholder
//      then samples a 1024² mipmapped map without filtering, which is the
//      swirling moiré / flat-averaged surfaces / "caustics" of the first pass.
//      Until its textures land a material id shows an interim flat colour
//      (the manifest's average) and the mesh's material is swapped whole.
//
//   2. Textures come out of ONE file. tex.bin holds every webp back to back
//      and the manifest holds the offsets; the loader streams it and decodes
//      each image the moment its bytes are in (createImageBitmap, off the main
//      thread). One request instead of a thousand, and big surfaces first
//      because that is the order the pack wrote them in.
//
// Lighting per material:
//   - lightmapped world geometry: baked irradiance (lightmap.webp, RGBM) via
//     uv set 1, no sky-probe *diffuse* but the probe's reflection kept (see
//     SpecularOnlyEnvironmentNode) and no AO map (the bake has it); the sun
//     stays dynamic on top
//   - everything else (props): sky probe as before
//   - two-layer blend shaders: layer 2 mixed over layer 1 by the vertex paint
//     in COLOR_0.r, softened by the layers' height maps
//   - self-illuminated: masked by g_tSelfIllumMask, never the whole surface
//
// Nothing here turns fog off. The 3D skybox used to be exempt, which is why
// its hills read as crisp cut-outs pasted behind the map: the loader draws the
// skybox at its real x16 size and distance rather than as a miniature around
// the camera, so those hills are genuinely 40,000 units away and the map's own
// haze (src/cs3d/fog.js) should bury them exactly as much as the game does.
// The sky dome and the background are the only things with `fog = false`, and
// they are the fog's colour source.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import {
  BRDF_GGX,
  IrradianceNode,
  NodeUpdateType,
  PhysicalLightingModel,
  TextureNode,
  abs,
  attribute,
  cameraViewMatrix,
  clamp,
  dot,
  float,
  fwidth,
  length,
  lights,
  max,
  mix,
  luminance,
  materialReference,
  min,
  nodeObject,
  normalMap,
  normalWorld,
  normalize,
  positionWorld,
  pow,
  select,
  sqrt,
  roughness as roughnessNode,
  smoothstep,
  specularColor,
  texture,
  transformDirection,
  transformNormalToView,
  transformedNormalView,
  transformedNormalWorld,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  vertexColor
} from 'three/webgpu';
import { packFetchOk } from './packFetch.js';
import { WORLD_AO_SHARE, ambientShareAlpha } from './ambientOcclusion.js';
import { createWaterMaterial, makeWaterProbe } from './water.js';
import { layerColorMatrices } from './colorMatrix.js';
import { sampledTextureBudget } from './gpuLimits.js';

/** Distinguishes one library's shaders from another's; see _structureKey. */
let librarySeq = 0;

/**
 * One of a material's own textures inside a custom node, read from the
 * material being drawn rather than fixed at build time.
 *
 * Every vmat on a map is its own material, so a `texture(base)` in a
 * colorNode made every one of them a different shader, and three built each
 * from scratch (several hundred NodeBuilder runs, most of the time it took to
 * open a map). Read through a slot, materials that differ only in WHICH
 * textures they use compile to the same program — `Cs3dMaterial` reports a
 * structural cache key — and each one binds its own textures at its own draw:
 * the node takes `material.cs3dTex[slot]` from the frame before the bindings
 * are refreshed, the way three's `materialReference` does for `map`.
 *
 * Bound by slot name, never by texture: two slots of one material may hold
 * the same texture while another material sharing the program holds two.
 */
export class SlotTextureNode extends TextureNode {
  static get type() {
    return 'Cs3dSlotTextureNode';
  }

  constructor(slot = '', value = null, uvNode = null) {
    super(value, uvNode);
    this.slot = slot;
    /** The building material's texture: what a clone without slots of its own draws. */
    this.own = value;
    this.updateMatrix = false;
    this.updateType = NodeUpdateType.OBJECT;
  }

  getUniformHash() {
    return `cs3d-slot:${this.slot}`;
  }

  update(frame) {
    const t = frame.material?.cs3dTex?.[this.slot] || this.own;
    if (t) this.value = t;
  }
}

/**
 * `name`, or — if `table` already holds something different under it — the
 * first free `name#n`. A slot or parameter name is one value per material; a
 * second, different one under the same name would otherwise read the first.
 */
function freeName(table, name, value, same) {
  if (table[name] === undefined || same(table[name], value)) return name;
  let n = 1;
  while (table[`${name}#${n}`] !== undefined && !same(table[`${name}#${n}`], value)) n++;
  return `${name}#${n}`;
}

/**
 * Manifest fields that never reach a shader: names, counts, and values three
 * reads through uniforms. `tintMaskBright` is a uniform that is there with or
 * without the field (_wireTintMask defaults it to 1), so even its presence
 * changes nothing: as a key it split ten of Inferno's programs in two.
 */
const KEY_DROP = new Set(['id', 'name', 'shader', 'tris', 'verts', 'idx', 'tiles', 'wrap', 'roughness', 'metalness', 'opacity', 'alphaCutoff', 'avg', 'tintMaskBright']);
/** Texture indices: for the shader only whether one is there matters. */
const KEY_TEX = new Set(['base', 'normal', 'orm', 'emissiveMask', 'tintMask', 'ao']);
const KEY_BLEND_TEX = new Set(['base', 'normal', 'heights', 'mod', 'tintMask']);
/** Per-material numbers the wiring reads as uniforms (_param / the material's own colour). */
const KEY_UNIFORM = ['color', 'cc1', 'cc2', 'emissive', 'emissiveIntensity', 'emissiveAlbedo'];

/**
 * Baked irradiance → three irradiance units. The atlas stores outgoing light
 * for a white Lambert surface (radiance); three's indirect diffuse expects
 * π × radiance (see PhysicalLightingModel: irradiance × diffuse/π). The
 * remaining factor is a taste knob the lighting sets per map.
 */
const LM_TO_IRRADIANCE = Math.PI;

/**
 * The colour balance of the baked light, on every surface that takes it: the
 * lightmap and the probe light baked into props alike. White unless the
 * lighting sets it (sky.js CS2_BAKE_BALANCE).
 */
export const BAKE_TINT = uniform(new THREE.Color(1, 1, 1));

/** `?lmdir=0`: the bake without its directional re-light, for A/B checks. */
const LM_DIR_OFF = typeof location !== 'undefined' && new URLSearchParams(location.search).get('lmdir') === '0';
/** `?ebw=`: environment blends draw a part of themselves instead: 1 layer weights (R layer 2, G layer 3), 2-4 a layer's corrected colour, 5-7 its raw texel, 8 the shared overlay's factor (mid grey = none). */
const EB_WEIGHTS = typeof location !== 'undefined' ? Number(new URLSearchParams(location.search).get('ebw')) || 0 : 0;
/** `?cctint=`: how much of a layer's g_vTextureColorTint to apply (debug; 1 = as authored). */
const CC_TINT = (() => {
  const v = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('cctint') : null;
  return v !== null && Number.isFinite(Number(v)) ? Number(v) : 1;
})();
/**
 * `?specnorm=`: the ceiling on how far the baked light may scale a surface's
 * sky reflection (SpecularOnlyEnvironmentNode); 0 turns the scaling off and
 * leaves the reflection at the crushed global probe, as before.
 */
/** Textures at or under this size are never shrunk by the texture quality setting. */
const TEX_SCALE_MIN = 64;
const SPEC_NORM_MAX = (() => {
  const v = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('specnorm') : null;
  return v !== null && Number.isFinite(Number(v)) ? Number(v) : 4;
})();

/** sin(5°): how close to the surface plane a baked light direction may lean (Valve's LIGHTMAP_DIRECTION_MIN_Z). */
const LM_DIR_MIN_Z = 0.0872;
const LM_DIR_MAX_XY = Math.sqrt(1 - LM_DIR_MIN_Z * LM_DIR_MIN_Z);

/**
 * The baked indirect light as the surface's NORMAL MAP sees it, from the
 * directional atlas (scripts/lib/directionalLightmap.mjs). Without this the
 * irradiance lights every texel of a wall in shade the same whatever its bumps
 * do, which is why everything out of the sun read flat.
 *
 * Valve's ComputeLightmapShading, as the ValveResourceFormat renderer carries
 * it, step for step: rebuild the tangent-space light direction from RG, tilt
 * it by the surface's flatness the way the game does, then split the
 * irradiance into the share that is directional (re-lit by N·L against the
 * normal map, normalised so a flat texel gets exactly the baked value back)
 * and the share that is not (B), which passes through.
 *
 * Both vectors are in the normal map's own tangent frame, so no TBN is needed:
 * the dot is taken between the packed direction and the raw normal-map texel.
 *
 * @param irr        baked irradiance (vec3 node)
 * @param dir        the directional atlas sample at the lightmap UV (vec4 node, 0..1)
 * @param normalTS   the decoded tangent-space normal (vec3 node, unit length)
 */
function directionalLightmapShading(irr, dir, normalTS) {
  let xy = dir.xy.mul(2).sub(1);
  xy = xy.mul(float(LM_DIR_MAX_XY).div(max(float(LM_DIR_MAX_XY), length(xy))));
  const sinTheta = dot(xy, xy);
  const cosTheta = sqrt(float(1).sub(sinTheta));
  // Curvature from the GEOMETRIC normal: flat walls get their light leaned in.
  const curvature = length(fwidth(normalWorld)).div(max(length(fwidth(positionWorld)), float(1e-6)));
  // smoothstep(0.1, 0.01, c), written out: edge0 > edge1 is fine in HLSL and
  // undefined in WGSL.
  const s = clamp(curvature.sub(0.1).div(-0.09), 0, 1);
  const flatness = s.mul(s).mul(float(3).sub(s.mul(2))).mul(0.8);
  const zScale = mix(float(1), mix(float(0.1), float(2), clamp(float(1).sub(cosTheta).mul(1.5), 0, 1)), flatness);
  const L = normalize(vec3(xy, cosTheta.mul(zScale)));
  const nonDirectional = irr.mul(clamp(dir.z, 0, 1));
  const NoL = max(dot(L, normalTS), float(0));
  const lightmapZ = max(L.z, float(0.05));
  return NoL.mul(irr.sub(nonDirectional)).div(lightmapZ).add(nonDirectional);
}

/**
 * How much of the sun a surface takes. Ordinary surfaces: N·L, clamped.
 *
 * `csgo_foliage` with F_TRANSMISSIVE_BACKFACE_NDOTL adds the light passing
 * through the leaf from behind (VRF pbr.slang AddTransmissiveLight):
 * max(0, −N·L) × light × albedo, under the same shadow, with the albedo as the
 * transmissive colour (F_USE_ALBEDO_FOR_TRANSMISSIVE). Diffuse and
 * transmission never both fire, so together they are |N·L| — and without the
 * second half every leaf card turned away from the sun sat in shade, which is
 * why bushes and trees came out a dark lump where the game's glow.
 */
function sunNdotL(direction, transmissive) {
  const d = dot(transformedNormalWorld, direction);
  return transmissive ? abs(d) : max(d, float(0));
}

/**
 * The narrowest roughness the sun's highlight is drawn with. The sun is a
 * disc, not a point, and a near-mirror lobe on a normal-mapped floor turns
 * into single-pixel sparkle; a few legacy props also pack an empty roughness
 * channel (0, chrome). Glass and puddles still read as glossy at this.
 */
const SUN_LOBE_MIN_ROUGHNESS = 0.2;

/**
 * Three's physical lighting plus the sun's specular lobe, for surfaces whose
 * sun arrives as baked-visibility irradiance (setupLightMap) rather than as a
 * scene light.
 *
 * CS2 bakes only the sun's VISIBILITY (direct_light_shadows) and lights every
 * surface with it at runtime, highlight included: a wet tile or a car roof in
 * the sun glints in the game. Going through IrradianceNode gave the map the
 * diffuse half of that and nothing else, which is a large part of why the
 * world read flat next to the game. The lobe uses the same sun, the same
 * N·L and the same visibility (mask × body shade) as the diffuse term, so the
 * two can never disagree about where the sun reaches.
 */
class SunLobeLightingModel extends PhysicalLightingModel {
  constructor(sun, visibility) {
    super();
    this.sun = sun;
    this.visibility = visibility;
  }

  indirect(context, stack, builder) {
    super.indirect(context, stack, builder);
    const sun = this.sun;
    const lightDirection = transformDirection(sun.direction, cameraViewMatrix);
    const dotNL = transformedNormalView.dot(lightDirection).clamp();
    const lightColor = sun.color.mul(sun.intensity).mul(this.visibility).mul(sun.specular);
    const lobe = BRDF_GGX({
      lightDirection,
      f0: specularColor,
      f90: float(1),
      roughness: roughnessNode.max(SUN_LOBE_MIN_ROUGHNESS)
    });
    context.reflectedLight.directSpecular.addAssign(dotNL.mul(lightColor).mul(lobe));
  }
}

/**
 * MeshStandardNodeMaterial with two hooks:
 *   - `cs3d.lightmap` → the RGBM atlas becomes the material's whole light.
 *     CS2 bakes the sun into it (light_environment directlight=1, sharp
 *     shadows and all), so the scene's dynamic sun and the sky probe are
 *     both dropped for these; adding either would light the map twice.
 *   - `cs3d.blend` → colour/normal from two layers mixed by COLOR_0.r
 */
export class Cs3dMaterial extends THREE.MeshStandardNodeMaterial {
  constructor(cs3d) {
    super();
    this.cs3d = cs3d || {};
    // Scene lights off for anything whose sun is baked. Charted geometry has
    // always done this; a prop joins it once the pack ships `_sun`, and that is
    // what takes the leaky runtime shadow map out of the picture. Without the
    // baked term a prop still needs the real light, or it loses the sun
    // entirely — hence the `sun` check rather than `probeAmbient` alone.
    if (this.cs3d.lightmap || (this.cs3d.probeAmbient && this.cs3d.sun) || (this.cs3d.sky && this.cs3d.sun)) {
      this.lightsNode = lights([]);
    }
  }

  /**
   * three's `clone()` is `new this.constructor().copy(this)`. Without copying
   * `cs3d`, a cloned door material has no lightmap config, and without a
   * default here the constructor throws the moment a door is carved.
   */
  copy(source) {
    super.copy(source);
    if (source.cs3d) this.cs3d = source.cs3d;
    // The slots, so the shared nodes read the right textures for a clone too.
    // NOT the structural key: a clone is a copy that is about to be changed
    // (a door leaf gets a hole cut through its opacityNode), and the key only
    // describes what the library built.
    if (source.cs3dTex) this.cs3dTex = source.cs3dTex;
    if (source.cs3dU) this.cs3dU = source.cs3dU;
    return this;
  }

  /**
   * Materials the library built the same way compile to the same program
   * (see SlotTextureNode and threePatches.js patchSharedBatchShaders); anything
   * else keeps three's own key, which is unique per node.
   */
  customProgramCacheKey() {
    return this.cs3dKey || super.customProgramCacheKey();
  }

  /**
   * The sun's highlight, when this build gave the surface a sun term (see
   * SunLobeLightingModel). setupLightMap runs first and leaves the visibility
   * it used here.
   */
  setupLightingModel(builder) {
    const lobe = this._sunLobe;
    this._sunLobe = null;
    if (lobe?.sun?.specular) return new SunLobeLightingModel(lobe.sun, lobe.visibility);
    return super.setupLightingModel(builder);
  }

  setupLightMap(builder) {
    this._sunLobe = null;
    this._aoShare = null;
    this._specNorm = null;
    const lm = this.cs3d.lightmap;
    /**
     * The 3D skybox: distant scenery drawn at ×16 around the sky camera.
     *
     * It gets the analytic sun with NO occlusion term and keeps the sky probe
     * as its diffuse ambient. It cannot use the probe-ambient path: CS2's light
     * probe volumes cover the playable map, not the miniature, so every one of
     * its vertices falls outside every volume. The pack does not bake `_AMB` or
     * `_SUN` for it at all — and with a map-wide `probeAmbient` flag the loader
     * still asked for `_amb`, got nothing, and filled zeros. Zero ambient plus
     * an unshadowed sun is why the background buildings went black on the side
     * facing away from it while their roofs stayed lit.
     */
    if (!lm && this.cs3d.sky) {
      const ssun = this.cs3d.sun;
      const amb = this.cs3d.skyAmbient;
      if (!ssun) return super.setupLightMap(builder);
      const nDotL = max(dot(transformedNormalWorld, ssun.direction), float(0));
      let irr = ssun.color.mul(ssun.intensity).mul(nDotL);
      if (amb) irr = irr.add(amb.mul(float(LM_TO_IRRADIANCE)));
      return new IrradianceNode(irr);
    }
    // A prop with baked probe irradiance: CS2's own light for everything that
    // has no lightmap chart. It arrives per vertex in `_amb`, already the
    // ambient cube evaluated for that vertex's normal, so there is nothing to
    // do here but hand it over as the surface's indirect diffuse.
    //
    // This is what stops the sky probe being a diffuse light: a global
    // environment has no occlusion, so a crate indoors was getting the same
    // sky as one in the yard, tinted blue, and no single intensity was right
    // for both. The probe keeps its reflection (setupEnvironment) and loses its
    // diffuse — exactly the split lightmapped world geometry already uses.
    // Muzzle flashes, fire, blasts: the same on every surface that is lit.
    const lightsOn = this.cs3d.lights;
    const dyn = lightsOn ? lightsOn.irradiance(positionWorld, transformedNormalWorld) : null;
    const aoShare = this.cs3d.aoShare || null;
    if (!lm && this.cs3d.probeAmbient) {
      let irr = attribute('_amb', 'vec3').mul(BAKE_TINT).mul(float(LM_TO_IRRADIANCE));
      // Texture AO darkens the ambient only (see _buildFinal).
      if (this.cs3d.ao) irr = irr.mul(this.cs3d.ao);
      // The sun, the same analytic term the charted world uses, gated by baked
      // per-vertex visibility instead of the mask atlas. A prop was previously
      // the only thing still lit by the real DirectionalLight, whose shadow map
      // leaks through thin geometry: indoor cables and conduit sampled lit and
      // glowed as `sun ×` came up while the wall behind them stayed dark.
      const psun = this.cs3d.sun;
      // Everything that is not ambient: the sun, and the lights that come and go.
      let direct = dyn;
      if (psun) {
        const nDotL = sunNdotL(psun.direction, this.cs3d.transmissive);
        let vis = attribute('_sun', 'float');
        if (psun.shade) vis = vis.mul(psun.shade);
        const sunlight = psun.color.mul(psun.intensity).mul(nDotL).mul(vis);
        direct = direct ? direct.add(sunlight) : sunlight;
        this._sunLobe = { sun: psun, visibility: vis };
      }
      this._specNorm = irr;
      if (aoShare) this._aoShare = ambientShareAlpha(aoShare, irr, direct, WORLD_AO_SHARE);
      if (direct) irr = irr.add(direct);
      return new IrradianceNode(irr);
    }
    if (!lm) return super.setupLightMap(builder);
    const t = texture(lm.texture, uv(1));
    // RGBM: rgb × a × range, then the per-map intensity. This atlas is the
    // INDIRECT term only.
    let irr = t.rgb.mul(t.a).mul(float(lm.range)).mul(lm.intensity).mul(BAKE_TINT).mul(float(LM_TO_IRRADIANCE));
    // ...re-lit per texel by the normal map, from the direction the bake says
    // that light arrives from (see directionalLightmapShading).
    if (this.cs3d.directional && this.cs3d.normalTS) {
      const n = normalize(this.cs3d.normalTS.xyz.mul(2).sub(1));
      irr = directionalLightmapShading(irr, texture(this.cs3d.directional, uv(1)), n);
    }
    // Texture AO on the bake only — the game's DiffuseAO; the sun below is
    // never occluded by it (OccludeDirectDiffuse off).
    if (this.cs3d.ao) irr = irr.mul(this.cs3d.ao);
    // The sun, analytically, exactly as the game does it: colour × N·L ×
    // baked visibility. CS2 keeps the sun out of the atlas and stores only its
    // shadow in direct_light_shadows, so a lightmapped surface with no sun
    // term here is lit by bounce light alone — which is what made every map
    // read as overcast the moment its textures finished loading.
    //
    // Baked, not a shadow map: the mask is 4096² over the whole world with the
    // penumbrae the bake computed, so it is both sharper and cheaper than the
    // dynamic cascade, and it costs one texture fetch.
    //
    // VISIBILITY, 1 = in daylight. The game's texture stores the opposite
    // (shadow), which cs3d-pack inverts on the way out; a pack from before that
    // fix renders every shadow in the map as a bright patch instead.
    const sun = this.cs3d.sun;
    let direct = dyn;
    if (sun) {
      const nDotL = sunNdotL(sun.direction, this.cs3d.transmissive);
      let vis = sun.mask ? texture(sun.mask, uv(1)).r : float(1);
      // What moves between the surface and the sun: the players (bodyShadows.js).
      if (sun.shade) vis = vis.mul(sun.shade);
      const sunlight = sun.color.mul(sun.intensity).mul(nDotL).mul(vis);
      direct = direct ? direct.add(sunlight) : sunlight;
      this._sunLobe = { sun, visibility: vis };
    }
    this._specNorm = irr;
    if (aoShare) this._aoShare = ambientShareAlpha(aoShare, irr, direct, WORLD_AO_SHARE);
    if (direct) irr = irr.add(direct);
    return new IrradianceNode(irr);
  }

  /**
   * The ambient share of this surface's light, in alpha, for the occlusion
   * pass (ambientOcclusion.js). Opaque surfaces only: on anything blended,
   * alpha is the blend.
   */
  setupOutput(builder, outputNode) {
    const out = super.setupOutput(builder, outputNode);
    // A world surface lit some other way (no bake, no probes) has no share of
    // its own; it is still the baked world, so it takes the world's tenth.
    const on = this.cs3d.aoShare;
    const share = this._aoShare || (on ? mix(float(1), float(WORLD_AO_SHARE), on) : null);
    this._aoShare = null;
    if (!share || this.transparent || this.alphaToCoverage || this.alphaHash) return out;
    return vec4(out.rgb, share);
  }

  /**
   * Lightmapped surfaces keep the sky probe's REFLECTION and lose only its
   * diffuse light.
   *
   * The bake already holds the sky's diffuse contribution, so adding the
   * probe's on top doubles it — that part was right. But returning null drops
   * the probe entirely, and a metal has no diffuse at all: its whole
   * appearance is the reflection. So every metal surface with a lightmap
   * chart rendered pure black, which is what turned Nuke's painted door
   * frames, benches and roller doors into silhouettes.
   *
   * `EnvironmentNode.setup()` accumulates into two separate places on the
   * builder context — `radiance` for the reflection, `iblIrradiance` for the
   * diffuse — so swallowing the second one keeps the first.
   */
  setupEnvironment(builder) {
    const node = super.setupEnvironment(builder);
    // The 3D skybox supplies its own diffuse in setupLightMap, so the probe is
    // reflections-only for it too — otherwise it would take both.
    if (!node || !(this.cs3d.lightmap || this.cs3d.probeAmbient || this.cs3d.sky)) return node;
    return new SpecularOnlyEnvironmentNode(node.envNode);
  }
}

/**
 * An EnvironmentNode that contributes reflections but no ambient diffuse, and
 * whose reflections are scaled to the light actually baked at the surface.
 *
 * The sky probe is one global cube map with no occlusion, so it runs at a
 * tenth (sky.js SKY_PROBE_SCALE) or it lights cellars like the yard. A metal
 * has no diffuse at all: its whole look is that reflection, so at a tenth
 * every chain-link fence, railing and grating on Nuke drew near black where
 * the game shows mid-grey steel.
 *
 * The game reflects local cube maps, captured in place, so a fence outdoors
 * reflects bright surroundings and a pipe in a cellar a dark room. The same
 * occlusion is already in the bake: scale the probe's reflection by
 * (baked indirect irradiance here) / (the probe's own irradiance for this
 * normal). Outdoors that is about 1 and the sky comes back at full strength;
 * in a dark room it falls with the bake. Both sides carry the scene's
 * environment intensity, so the crush cancels out of the ratio.
 *
 * The bake comes from setupLightMap (`_specNorm`), which runs before this
 * node is built. Surfaces without one (the 3D skybox) keep the plain probe.
 */
export class SpecularOnlyEnvironmentNode extends THREE.EnvironmentNode {
  setup(builder) {
    const ctx = builder.context;
    const realRadiance = ctx.radiance;
    const realIrradiance = ctx.iblIrradiance;
    const norm = SPEC_NORM_MAX > 0 ? builder.material?._specNorm : null;
    let radiance = null;
    let probeIrr = null;
    ctx.iblIrradiance = { addAssign: (n) => (probeIrr = n) };
    if (norm) ctx.radiance = { addAssign: (n) => (radiance = n) };
    try {
      return super.setup(builder);
    } finally {
      ctx.iblIrradiance = realIrradiance;
      ctx.radiance = realRadiance;
      if (norm && radiance) {
        const ratio = probeIrr ? clamp(luminance(norm).div(max(luminance(probeIrr), float(1e-5))), 0, SPEC_NORM_MAX) : float(1);
        realRadiance.addAssign(radiance.mul(ratio));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// csgo_environment_blend pieces (MaterialLibrary._wireEnvBlend). Ported from
// ValveResourceFormat's surface_height_blend.slang; names follow it. `P` is
// the material's parameter reader (a uniform per value), `i` the layer index.
// ---------------------------------------------------------------------------

/** BlendBandWeight: the new blending's weight from a signed height difference. */
function bandWeight(difference, bf, rawHeight, softness, maskWithHeight) {
  const s = max(softness, 1e-4);
  const q = s.mul(0.25);
  const ed = q.add(0.02);
  let cf = clamp(difference.div(s.mul(2)).add(0.5), 0, 1);
  const hi = clamp(clamp(bf.add(difference.mul(0.1)).add(0.2), 0, 1).sub(float(0.98).sub(q)).div(ed), 0, 1);
  cf = mix(cf, float(1), hi);
  const lo = clamp(ed.sub(clamp(bf.add(difference.mul(0.05)).sub(0.05), 0, 1)).div(ed), 0, 1);
  cf = mix(cf, float(0), lo);
  return clamp(cf.mul(mix(float(0.5), rawHeight, maskWithHeight)).mul(2), 0, 1);
}

/** 1 across the middle of a paint gradient, 0 over the outer 1/k of each end. */
function paintTransition(bf, k) {
  return clamp(bf.mul(k), 0, 1).mul(clamp(float(1).sub(bf).mul(k), 0, 1));
}

/** GetOldBorderAmount × the layer amounts: how much border each side takes (vec2: lower, upper). */
function oldBorderAmount(P, i, b, f) {
  const soft = P(`BK_${i}`, b.soft);
  const spread = P(`BS_${i}`, b.spread);
  const offset = P(`BO_${i}`, b.offset);
  const pm = paintTransition(f.bf, 10);
  const below = f.below.mul(f.belowScale.add(soft)).add(f.belowOff);
  const above = f.aboveDelta.mul(f.SD.sub(soft)).add(f.aboveOff).sub(soft);
  const aboveGrown = above.add(spread.add(offset).mul(pm));
  const belowGrown = below.add(spread.sub(offset).mul(pm));
  const shift = f.p.add(soft);
  const m1 = max(below, aboveGrown).sub(shift);
  const aX = max(below.sub(m1), 0);
  const aY = max(aboveGrown.sub(m1), 0);
  const m2 = max(belowGrown, above).sub(shift);
  const bX = max(belowGrown.sub(m2), 0).add(0.001);
  const bY = max(above.sub(m2), 0);
  const amount = aY.div(aX.add(0.001).add(aY)).mul(bX.div(bX.add(bY)));
  const la = P(`BA_${i}`, new THREE.Vector2(b.amount[0], b.amount[1]), 'vec2');
  return clamp(la.mul(f.mwh).mul(2), 0, 1).mul(amount);
}

/** ApplyBlendBorder's amount for the new blending (one amount for both sides). */
function newBorderAmount(P, i, b, difference, bf, heightScale, softness, weight, mwh) {
  const pm = paintTransition(bf, 5);
  const spreadP = P(`BS_${i}`, b.spread);
  const sp = spreadP.mul(heightScale).mul(pm);
  const so = softness.add(P(`BK_${i}`, b.soft));
  const d = abs(difference.add(P(`BO_${i}`, b.offset)));
  const band = float(1).sub(smoothstep(sp.sub(so), sp.add(so), d)).mul(float(1).sub(clamp(so.div(spreadP).mul(0.01), 0, 1)));
  const la = P(`BA_${i}`, new THREE.Vector2(b.amount[0], b.amount[1]), 'vec2');
  const side = mix(clamp(la.x.mul(mwh).mul(2), 0, 1), clamp(la.y.mul(mwh).mul(2), 0, 1), weight);
  const amt = band.mul(clamp(pm.mul(mix(float(4), float(1), clamp(so.mul(0.5), 0, 1))), 0, 1)).mul(side);
  return vec2(amt, amt);
}

/** Hue-preserving recolour (ColorizeTint): the tint's hue at the albedo's own luminance. */
function colorizeTint(albedo, tint, amount) {
  const tn = normalize(max(tint, vec3(0.001)));
  const L = luminance(albedo);
  const hi = max(tint.x, max(tint.y, tint.z));
  const k = min(L.div(luminance(tn)), L.mul(3).mul(hi));
  return clamp(mix(albedo, tn.mul(k), amount), 0, 1);
}

/** ApplyBorderSides: recolour both sides of a seam, each by its own amount. */
function borderSides(P, i, b, lower, upper, amounts, mask) {
  const tint = P(`BT_${i}`, new THREE.Vector3(b.tint[0], b.tint[1], b.tint[2]), 'vec3');
  const w = amounts.mul(mask);
  if (b.mode === 3) {
    return [mix(lower, colorizeTint(lower, tint, mask), amounts.x), mix(upper, colorizeTint(upper, tint, mask), amounts.y)];
  }
  if (b.mode === 1) return [mix(lower, tint, w.x), mix(upper, tint, w.y)];
  const t = b.mode === 2 ? tint.mul(2) : tint;
  return [lower.mul(mix(vec3(1), t, w.x)), upper.mul(mix(vec3(1), t, w.y))];
}

/** A colour texture's mean (sRGB bytes) as the linear pivot MatrixColorCorrect2 takes. */
function pivotOf(avg) {
  return avg ? avg.map((v) => Math.pow(v / 255, 2.2)) : [0.18, 0.18, 0.18];
}

/** What of a colour correction shapes the program: its mode (absent on packs before modes) and whether the tinted term is live. */
function ccShape(cc) {
  return `${cc.mode ?? 'x'}${cc.adj === false ? 'n' : ''}`;
}

/**
 * ApplySharedColorOverlay's factor: the overlay texel as a signed offset
 * (linear × 2 − 1), lifted and dropped with their own contrasts.
 */
function overlayFactor(texel, bc, dc) {
  const one = vec3(1);
  const o = texel.mul(2).sub(1);
  const lift = one.sub(pow(max(one.sub(max(o, vec3(0))), vec3(1e-9)), vec3(bc))).mul(bc);
  const drop = pow(max(one.add(min(o, vec3(0))), vec3(1e-9)), vec3(dc)).sub(one).mul(dc);
  return max(vec3(0), one.add(lift).add(drop));
}

/** CombineColor: optional mod2x overlay of the upper layer, then a replace toward it. */
function combineColor(P, i, lower, upper, w, l) {
  let o = lower;
  if (l.cOverlay > 0) o = lower.mul(mix(vec3(1), pow(clamp(upper, 0, 1), vec3(1 / 2.2)).mul(2), w.mul(P(`CO_${i}`, l.cOverlay))));
  return mix(o, upper, w.mul(P(`CR_${i}`, l.cReplace)));
}

/** CombineNormal: fold the upper normal onto the lower, then replace toward it (tangent space). */
function combineNormal(P, i, lower, upper, w, l, gate) {
  const folded = normalize(lower.add(upper).sub(vec3(0, 0, 1)));
  const kept = mix(lower, folded, w.mul(P(`NK_${i}`, l.nCombine)));
  return mix(kept, upper, w.mul(P(`NR_${i}`, l.nReplace)).mul(gate));
}

/** Camera-independent per-map lightmap intensity, shared by every material. */
export function makeLightmapUniform(v = 1) {
  return uniform(v);
}

function makeTexture(bitmap, { srgb, wrap = THREE.RepeatWrapping, anisotropy = 16, mips = true }) {
  const t = new THREE.Texture(bitmap);
  t.flipY = false; // glTF UV convention (the pack keeps VRF's)
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = wrap;
  t.anisotropy = anisotropy;
  t.generateMipmaps = mips;
  t.minFilter = mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

export class MaterialLibrary {
  /**
   * @param {object} manifest   pack manifest (v2)
   * @param {string} base       pack URL prefix (no trailing slash)
   * @param {THREE.WebGPURenderer} renderer
   * @param {string} versionQuery  "?v=..." cache buster
   * @param {{lightmapIntensity?: number}} [opts]
   */
  constructor(manifest, base, renderer, versionQuery = '', opts = {}) {
    this.manifest = manifest;
    this.base = base;
    this.renderer = renderer;
    this.versionQuery = versionQuery;
    /** Part of every structural key: shaders never share across libraries (their lightmaps differ). */
    this.libId = ++librarySeq;
    /** Texture quality: 1 as packed, 0.5 / 0.25 shrink every texture at decode (opts.textureScale). */
    this.textureScale = Math.min(1, Math.max(0.125, Number(opts.textureScale) || 1));
    // WebGPURenderer has no `.capabilities`; WebGPU guarantees 16. The lowest
    // texture quality filters at 4.
    this.anisotropy = renderer?.capabilities?.getMaxAnisotropy
      ? Math.min(16, renderer.capabilities.getMaxAnisotropy())
      : 16;
    if (this.textureScale <= 0.25) this.anisotropy = Math.min(this.anisotropy, 4);
    this.interim = new Map(); // id → flat-colour material shown until textures land
    this.final = new Map(); // id → textured material
    this.flat = null; // id → unlit grey, while the flat view is on (setFlat)
    /** id → lightmap-only Basic material, while r_simple is on (setSimple). */
    this.simple = null;
    this.simpleOn = false;
    this.users = new Map(); // id → Set<Object3D> whose .material we own
    this.textures = new Array(manifest.tex?.dir?.length || 0); // index → THREE.Texture
    this.pendingMats = new Map(); // texIndex → Set<matId> waiting on it
    this.loadedTex = 0;
    this.totalTex = manifest.tex?.dir?.length || 0;
    this.bytesLoaded = 0;
    this.bytesTotal = manifest.tex?.bytes || 0;
    this.onProgress = null;
    this.onMaterialReady = null; // (id, material) → void
    this.aborted = false;
    this.lightmap = null; // { texture, range, intensity(uniform) } once loaded
    /** The directional atlas (see directionalLightmapShading), once loaded. */
    this.directional = null;
    this.lightmapIntensity = makeLightmapUniform(opts.lightmapIntensity ?? 1);
    /** The pack baked CS2's light probes into the vertices of chartless geometry. */
    this.probeAmbient = !!opts.probeAmbient;
    /** ...and its sun visibility, so a prop is shadowed by the bake, not the map. */
    this.sunVis = !!manifest.sunVis;
    /** Seconds since load, for the effect cards' drifting masks. */
    this.time = uniform(0);
    // The analytic sun lightmapped materials add on top of the baked indirect.
    // Uniforms, so MapLighting can set them before or after a material builds
    // without forcing a rebuild; `mask` is the one part that cannot change
    // after the fact, so materials built before it lands are rebuilt with it.
    this.sun = {
      color: uniform(new THREE.Color(1, 1, 1)),
      direction: uniform(new THREE.Vector3(0, 1, 0)), // toward the sun
      intensity: uniform(0),
      mask: null,
      /**
       * Optional TSL float, 1 = sunlit, multiplied into every sun term that
       * reads the baked mask: the live shadow of whatever moves (bodyShadows.js).
       * Fixed at construction, because the materials compile it in.
       */
      shade: opts.sunShade || null,
      /**
       * Optional switch from the occlusion pass. With it, a surface this sun
       * lights writes the ambient share of its light into alpha (see
       * ambientOcclusion.js). Fixed at construction, like `shade`.
       */
      aoShare: opts.aoShare || null,
      /** Scale on the sun's highlight (SunLobeLightingModel); the look's `spec` knob. */
      specular: uniform(1)
    };
    /** The 3D skybox's own ambient; see setSkyAmbient. */
    this.skyAmbient = uniform(new THREE.Color(0, 0, 0));
    /**
     * Muzzle flashes, fire, blasts (dynamicLights.js): added to every lit
     * surface's irradiance. Fixed at construction, because it compiles in.
     */
    this.dynamicLights = opts.dynamicLights || null;
    // A three-layer blend with its shared colour overlay samples 17 textures
    // (gpuLimits.js). Where the device cannot give that many the overlay goes,
    // a ±15% tone, rather than the whole pipeline and every frame with it.
    if (sampledTextureBudget(renderer) < 17) {
      for (const m of manifest.materials || []) if (m.envBlend?.l3 && m.envBlend.overlay) m.envBlend.overlay = undefined;
    }
    this._buildInterim();
  }

  _srgb(rgb) {
    return new THREE.Color().setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, THREE.SRGBColorSpace);
  }

  _factor(m) {
    return new THREE.Color(m.color?.[0] ?? 1, m.color?.[1] ?? 1, m.color?.[2] ?? 1);
  }

  /** Flat-colour stand-ins, one per material id, so the world is coloured before a single texture lands. */
  _buildInterim() {
    for (const m of this.manifest.materials) {
      const startColor = this._srgb(m.avg || [128, 128, 128]).multiply(this._factor(m));
      const mat = m.unlit
        ? new THREE.MeshBasicMaterial({ color: startColor })
        : new THREE.MeshStandardMaterial({ color: startColor, roughness: 1, metalness: 0 });
      mat.name = `m${m.id}`;
      mat.userData = { id: m.id, decal: !!m.decal, alphaMode: m.alphaMode, interim: true };
      if (m.doubleSided) mat.side = THREE.DoubleSide;
      if (m.water) {
        mat.color.copy(this._factor(m));
        mat.transparent = true;
        mat.opacity = m.opacity ?? 0.5;
        mat.roughness = m.roughness ?? 0.12;
      }
      // Glass carries no albedo, so its stand-in has no average colour to show;
      // left opaque it is a white slab across the window until the normal map
      // lands.
      if (m.glass) {
        mat.color.copy(this._factor(m));
        mat.transparent = true;
        mat.opacity = m.opacity ?? 0.22;
        mat.roughness = m.roughness ?? 0.05;
      }
      // A cut-out or blended surface shown before its mask arrives is a solid
      // slab in the middle of the map; wait for the texture instead.
      if (m.alphaMode !== 'OPAQUE' && m.base !== undefined) mat.visible = false;
      this.interim.set(m.id, mat);
    }
  }

  /** Drive the effect cards' drifting masks. @param {number} seconds */
  setTime(seconds) {
    this.time.value = seconds;
  }

  /** Current material for an id: the flat view's if it is on, else simple, else final, else interim. */
  get(id) {
    return this.flat?.get(id) || (this.simpleOn && this.simple?.get(id)) || this.final.get(id) || this.interim.get(id) || null;
  }

  /**
   * Replace every material with one unlit colour, or restore the real ones.
   *
   * This is a swap rather than an edit of the live materials for the same
   * reason the streaming path is (rule 1 at the top of this file): a textured
   * node material cannot have its maps pulled out from under it. The flat
   * materials are built once, held, and handed to every object bound to an id
   * — including objects bound *after* the view is on, because `get()` and
   * `bind()` both read `this.flat` first, so a batch created by a group that
   * is still streaming comes up flat like the rest.
   *
   * Lambert, not Basic: the flat view keeps the live sun and its shadow map,
   * and an unlit material takes neither. Lambert is the cheapest thing that
   * does — diffuse only, no specular lobe, no environment — and it drops every
   * baked input with it, which is the other half of what this view is for.
   *
   * @param {Map<number, number|null>|null} colors  id → grey hex, or null for
   *   "do not draw this one" (the cut-outs and decals: a chainlink fence with
   *   its alpha thrown away is a solid slab across the map). Pass null for the
   *   whole map to restore the textured materials.
   */
  setFlat(colors) {
    if (this.flat) {
      for (const m of this.flat.values()) m.dispose();
      this.flat = null;
    }
    if (colors) {
      this.flat = new Map();
      for (const m of this.manifest.materials) {
        const grey = colors.get(m.id);
        const mat = new THREE.MeshLambertMaterial({ color: grey ?? 0x555555 });
        mat.name = `m${m.id}:flat`;
        // No fog and no tone mapping in this view, so a lit surface shows the
        // hex asked for — which is the whole point of shading by area.
        mat.fog = false;
        if (grey === null) mat.visible = false;
        if (m.doubleSided) mat.side = THREE.DoubleSide;
        mat.userData = { id: m.id, flat: true };
        this.flat.set(m.id, mat);
      }
    }
    for (const [id, set] of this.users) for (const o of set) o.material = this.get(id);
  }

  /**
   * Swap world/prop materials for a lightmap-only Basic shader, or restore.
   *
   * Same swap rule as setFlat: a live Standard node cannot drop its ORM and
   * environment without a rebuild. Simple materials are built once from the
   * same textures and kept, so toggling does not recompile.
   *
   * Water, glass, unlit and effect cards stay on their real materials. Those
   * are not the fill-rate of a wall, and a Basic stand-in is the wrong look.
   *
   * @param {boolean} on
   */
  setSimple(on) {
    this.simpleOn = !!on;
    if (on) this._ensureSimple();
    for (const [id, set] of this.users) for (const o of set) o.material = this.get(id);
  }

  _ensureSimple() {
    if (!this.simple) this.simple = new Map();
    for (const [id] of this.final) {
      if (this.simple.has(id)) continue;
      this.simple.set(id, this._buildSimple(this.manifest.materials[id]));
    }
  }

  /**
   * Albedo × baked light, no Standard lobe, no environment, no normal/ORM.
   * Screen values match setupLightMap: bounce is stored as radiance, sun is
   * irradiance so it is divided by π here the way Lambert would.
   */
  _buildSimple(m) {
    const full = this.final.get(m.id);
    if (!full) return this.interim.get(m.id) || null;
    if (m.effect || m.unlit || m.water || m.glass) return full;
    const factor = this._factor(m);
    const base = m.base !== undefined ? this.textures[m.base] : null;
    const tint = vec3(factor.r, factor.g, factor.b);
    const albedo = base ? texture(base, uv(0)).rgb.mul(tint) : tint;
    const mat = new THREE.MeshBasicNodeMaterial();
    const lightmapped = !!(m.lightmapped && this.lightmap);
    if (lightmapped) {
      const lm = this.lightmap;
      const t = texture(lm.texture, uv(1));
      let light = t.rgb.mul(t.a).mul(float(lm.range)).mul(lm.intensity).mul(BAKE_TINT);
      const sun = this.sun;
      if (sun) {
        const nDotL = max(dot(transformedNormalWorld, sun.direction), float(0));
        let vis = sun.mask ? texture(sun.mask, uv(1)).r : float(1);
        if (sun.shade) vis = vis.mul(sun.shade);
        light = light.add(sun.color.mul(sun.intensity).mul(nDotL).mul(vis).div(float(Math.PI)));
      }
      mat.colorNode = albedo.mul(light);
    } else if (this.probeAmbient && this.sunVis && !m.sky) {
      let light = attribute('_amb', 'vec3').mul(BAKE_TINT);
      const sun = this.sun;
      if (sun) {
        const nDotL = max(dot(transformedNormalWorld, sun.direction), float(0));
        let vis = attribute('_sun', 'float');
        if (sun.shade) vis = vis.mul(sun.shade);
        light = light.add(sun.color.mul(sun.intensity).mul(nDotL).mul(vis).div(float(Math.PI)));
      }
      mat.colorNode = albedo.mul(light);
    } else if (m.sky && this.sun) {
      const nDotL = max(dot(transformedNormalWorld, this.sun.direction), float(0));
      const sunTerm = this.sun.color.mul(this.sun.intensity).mul(nDotL).div(float(Math.PI));
      mat.colorNode = albedo.mul(sunTerm.add(this.skyAmbient));
    } else {
      return full;
    }
    if (base && m.alphaMode === 'MASK') {
      mat.opacityNode = texture(base, uv(0)).a;
      mat.alphaTest = m.alphaCutoff ?? 0.5;
    } else if (m.alphaMode === 'BLEND') {
      mat.transparent = true;
      mat.depthWrite = false;
      if (base) mat.opacityNode = texture(base, uv(0)).a.mul(float(m.opacity ?? 1));
      else mat.opacity = m.opacity ?? 1;
    }
    if (m.doubleSided || m.sky) mat.side = THREE.DoubleSide;
    if (m.decal) {
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = -2;
      mat.polygonOffsetUnits = -2;
      mat.depthWrite = false;
    }
    mat.name = `m${m.id}:simple`;
    mat.userData = { id: m.id, simple: true, decal: !!m.decal, alphaMode: m.alphaMode, lightmapped: !!m.lightmapped };
    return mat;
  }

  /**
   * One of `mat`'s own textures inside a custom node (see SlotTextureNode).
   * A slot holds one texture per material; asking for a second one under the
   * same name means the structural key can no longer describe the material,
   * so it is dropped and the material compiles on its own as before.
   */
  _slot(mat, slot, tex, uvNode) {
    const slots = (mat.cs3dTex ??= {});
    const name = freeName(slots, slot, tex, (a, b) => a === b);
    if (name !== slot) mat.cs3dNoShare = true;
    slots[name] = tex;
    return nodeObject(new SlotTextureNode(name, tex, uvNode));
  }

  /**
   * One of `mat`'s own numbers inside a custom node, as a uniform read from the
   * material being drawn (`material.cs3dU[name]`) instead of a constant in the
   * code. Same reason as the texture slots: Inferno's colour corrections,
   * tints and blend softness differ per vmat, and as literals they made a
   * hundred-odd programs out of what is a few dozen shapes.
   * @param {number|THREE.Vector2|THREE.Vector3|THREE.Color} value
   * @param {'float'|'vec2'|'vec3'|'color'} type
   */
  _param(mat, name, value, type) {
    const params = (mat.cs3dU ??= {});
    const key = freeName(params, name, value, (a, b) => a === b || !!a?.equals?.(b));
    if (key !== name) mat.cs3dNoShare = true;
    params[key] = value;
    return materialReference(`cs3dU.${key}`, type);
  }

  /**
   * The shape of the shader `_buildFinal` makes for `m`: every manifest field
   * that can change the generated code, with texture indices reduced to
   * "present", plus the library state the lighting compiles in. Two materials
   * with equal keys build identical programs and differ only in textures (read
   * through slots) and in values three already reads through uniforms.
   *
   * Conservative on purpose: anything not known to be irrelevant stays in,
   * so a new manifest field can only cost sharing, never correctness.
   */
  _structureKey(m, lighting) {
    const has = (i) => (i === undefined || i === null ? 0 : this.textures[i] ? 1 : -1);
    const shape = {};
    for (const [k, v] of Object.entries(m)) {
      if (KEY_DROP.has(k)) continue;
      shape[k] = KEY_TEX.has(k) ? has(v) : v;
    }
    // Values the wiring reads through _param or materialReference: only
    // whether each one is there shapes the program.
    for (const k of KEY_UNIFORM) if (k in shape) shape[k] = shape[k] !== undefined && shape[k] !== null && shape[k] !== false;
    // A colour correction's mode and whether its tinted term is live change the code.
    for (const k of ['cc1', 'cc2']) if (m[k]) shape[k] = ccShape(m[k]);
    if (m.envTint) shape.envTint = { l1: !!m.envTint.l1?.on, l2: !!m.envTint.l2?.on };
    if (m.blend) {
      const b = {};
      for (const [k, v] of Object.entries(m.blend)) {
        if (k === 'scale2' || k === 'softness') continue;
        // Read through _param: only being there shapes the program.
        if (k === 'border' || k === 'tint1' || k === 'tint2') {
          b[k] = !!v;
          continue;
        }
        b[k] = KEY_BLEND_TEX.has(k) ? has(v) : v;
      }
      shape.blend = b;
    }
    if (m.envBlend) {
      const eb = m.envBlend;
      shape.envBlend = {
        nb: !!eb.newBlending,
        l: eb.layers.map((l) => ({
          uv: l.uvSet,
          nc: l.nContrast !== 1,
          f: !!l.facing,
          b: l.border ? [l.border.mode, !!l.border.tintMask] : 0,
          o: l.cOverlay > 0,
          cc: l.cc ? ccShape(l.cc) : 0
        })),
        l3: eb.l3 ? { base: has(eb.l3.base), normal: has(eb.l3.normal), tintMask: has(eb.l3.tintMask) } : 0,
        ov: eb.overlay
          ? [eb.overlay.uvSet, has(eb.overlay.tex), eb.newBlending ? (eb.overlay.ts || []).map(Math.sign) : [eb.overlay.mode, eb.overlay.tmMode]]
          : 0
      };
      if (m.envTint) shape.envTint = { ...shape.envTint, l3: !!m.envTint.l3?.on };
    }
    return `cs3d:${this.libId}:${JSON.stringify(lighting)}:${JSON.stringify(shape)}`;
  }

  /** Material id from a pack mesh's material name ("m12"). */
  static idOf(mesh) {
    const name = mesh.material?.name || mesh.name || '';
    const m = /^m(\d+)$/.exec(name);
    return m ? Number(m[1]) : -1;
  }

  /**
   * Hand an object its material for `id` and remember it, so when the
   * textured material is built the object gets it too.
   */
  bind(id, obj) {
    let set = this.users.get(id);
    if (!set) this.users.set(id, (set = new Set()));
    set.add(obj);
    obj.material = this.get(id);
    return obj.material;
  }

  /** All materials currently in use (for callers that patch shaders). */
  list() {
    return [...new Set([...this.interim.values(), ...this.final.values()])];
  }

  // ---- streaming ----------------------------------------------------------

  /** Start the texture bundle, the lightmap and the sun's shadow mask. Idempotent. */
  streamAll() {
    if (this._started) return;
    this._started = true;
    this._loadLightmap().catch((e) => {
      console.warn('cs3d: lightmap failed', e);
      this._lightmapGaveUp = true;
      this._releaseHeld();
    });
    this._loadShadowMask().catch((e) => {
      console.warn('cs3d: shadow mask failed', e);
      this._maskGaveUp = true;
      this._releaseHeld();
    });
    this._loadDirectional().catch((e) => {
      console.warn('cs3d: directional lightmap failed, normal maps stay flat in shade', e);
      this._directionalGaveUp = true;
      this._releaseHeld();
    });
    // A bundle that fails outright (404, dropped connection) never reaches the
    // per-texture counter, so the count has to be closed out here. Otherwise
    // progress stops short of 100% forever — which now means the boot screen
    // never lifts, not just that a small bar sticks.
    this._streamBundle().catch((e) => {
      console.warn('cs3d: texture bundle failed', e);
      this.loadedTex = this.totalTex;
      this.onProgress?.();
    });
  }

  /**
   * Point the world's sun at a direction and colour. Uniforms, so this is free
   * to call at any time and as often as the lighting likes.
   * @param {{toSun: THREE.Vector3, color: THREE.Color, intensity: number}} o
   */
  setSun({ toSun, color, intensity }) {
    if (toSun) this.sun.direction.value.copy(toSun).normalize();
    if (color) this.sun.color.value.copy(color);
    if (Number.isFinite(intensity)) this.sun.intensity.value = intensity;
  }

  /**
   * Ambient for the 3D skybox: the sky's own irradiance, at full strength.
   *
   * It cannot share the sky probe. That probe is deliberately crushed to a
   * hundredth (SKY_PROBE_SCALE) because a global environment has no occlusion
   * and was washing the map's interiors blue — which leaves it at ~0.006, so
   * handing the miniature "sky probe diffuse" gave it no ambient at all and its
   * shaded faces stayed black. The miniature is distant open-air scenery: it
   * wants the sky as measured, not as tuned for indoor crates.
   * @param {THREE.Color} color  sky irradiance, linear
   */
  setSkyAmbient(color) {
    if (color) this.skyAmbient.value.copy(color);
  }

  async _loadShadowMask() {
    const sm = this.manifest.shadowMask;
    if (!sm?.file) return;
    const res = await packFetchOk(`${this.base}/${sm.file}${this.versionQuery}`, 'shadowmask');
    const bitmap = await createImageBitmap(await res.blob(), {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none'
    });
    if (this.aborted) return;
    // Same sampling rules as the atlas: charts, so no mips and no wrap.
    this.sun.mask = makeTexture(bitmap, {
      srgb: false,
      wrap: THREE.ClampToEdgeWrapping,
      anisotropy: 1,
      mips: false
    });
    this._upload(this.sun.mask);
    this._rebuildLightmapped();
    this._releaseHeld();
  }

  /**
   * Are the lighting inputs a lightmapped material compiles in all here?
   *
   * Both the atlas and the sun's mask are baked into the shader, so a
   * material built before either lands is built again when it does, and on
   * WebGPU every build is a fresh shader: three builds of every charted
   * surface on the map, the first two thrown away. The textures, the atlas
   * and the mask arrive within a second of each other, so waiting costs the
   * flat stand-in colour for that second and saves two-thirds of the work.
   */
  _lightingSettled() {
    const atlasDue = !!this.manifest.lightmap?.file && !this.lightmap && !this._lightmapGaveUp;
    const maskDue = !!this.manifest.shadowMask?.file && !this.sun.mask && !this._maskGaveUp;
    const directionalDue = !!this.manifest.directional?.file && !this.directional && !this._directionalGaveUp;
    return !atlasDue && !maskDue && !directionalDue;
  }

  /**
   * Where the baked indirect light comes from, per lightmap texel (see
   * directionalLightmapShading). Compiled into every lightmapped material with
   * a normal map, so it settles before they build, like the atlas and the mask.
   */
  async _loadDirectional() {
    const d = this.manifest.directional;
    if (!d?.file || !this.manifest.lightmap?.file) return;
    const res = await packFetchOk(`${this.base}/${d.file}${this.versionQuery}`, 'directional');
    const bitmap = await createImageBitmap(await res.blob(), {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none'
    });
    if (this.aborted) return;
    // Charts, like the atlas: no mips, no wrap.
    this.directional = makeTexture(bitmap, {
      srgb: false,
      wrap: THREE.ClampToEdgeWrapping,
      anisotropy: 1,
      mips: false
    });
    this._upload(this.directional);
    this._rebuildLightmapped();
    this._releaseHeld();
  }

  /** Every texture decoded and every lighting input in (or given up on). */
  get settled() {
    return this.loadedTex >= this.totalTex && this._lightingSettled();
  }

  /** Build whatever was held for the lighting, once it is all in. */
  _releaseHeld() {
    if (!this._held?.size || !this._lightingSettled()) return;
    const ids = [...this._held];
    this._held.clear();
    for (const id of ids) this._tryBuild(id);
  }

  /** Drop and rebuild every lightmapped material (a lighting input arrived late). */
  _rebuildLightmapped() {
    for (const [id, mat] of [...this.final]) {
      if (!this.manifest.materials[id]?.lightmapped) continue;
      const simpleMat = this.simple?.get(id);
      this.simple?.delete(id);
      this.final.delete(id);
      this._tryBuild(id);
      if (simpleMat && simpleMat !== mat) simpleMat.dispose();
      mat.dispose();
    }
  }

  /** Which texture indices a material waits for. */
  _texIndices(m) {
    const out = [];
    for (const k of ['base', 'normal', 'orm', 'emissiveMask']) if (m[k] !== undefined) out.push(m[k]);
    if (m.tintMask !== undefined) out.push(m.tintMask);
    if (m.effect?.maskTex !== undefined) out.push(m.effect.maskTex);
    // Layer 2's tint mask too: _buildFinal reads it, and a material built
    // before it decoded fell back to the constant mask for good — which
    // differed from one load to the next on Inferno.
    if (m.blend) for (const k of ['base', 'normal', 'heights', 'mod', 'tintMask']) if (m.blend[k] !== undefined) out.push(m.blend[k]);
    if (m.envBlend?.l3) for (const k of ['base', 'normal', 'tintMask']) if (m.envBlend.l3[k] !== undefined) out.push(m.envBlend.l3[k]);
    if (m.envBlend?.overlay?.tex !== undefined) out.push(m.envBlend.overlay.tex);
    if (m.ao !== undefined) out.push(m.ao);
    return out;
  }

  async _loadLightmap() {
    const lm = this.manifest.lightmap;
    if (!lm?.file) return;
    const res = await packFetchOk(`${this.base}/${lm.file}${this.versionQuery}`, 'lightmap');
    const blob = await res.blob();
    const bitmap = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    if (this.aborted) return;
    // No mips: the atlas is charts; a mip would bleed neighbours together.
    const tex = makeTexture(bitmap, { srgb: false, wrap: THREE.ClampToEdgeWrapping, anisotropy: 1, mips: false });
    this._upload(tex);
    this.lightmap = { texture: tex, range: lm.range || 16, intensity: this.lightmapIntensity, mean: lm.mean };
    this._rebuildLightmapped();
    this._releaseHeld();
  }

  async _streamBundle() {
    const dir = this.manifest.tex?.dir;
    if (!dir || !dir.length) return;
    // Materials whose every texture is in get built as soon as that happens.
    for (const m of this.manifest.materials) {
      const idxs = this._texIndices(m);
      if (!idxs.length) {
        this._tryBuild(m.id);
        continue;
      }
      for (const i of idxs) {
        let s = this.pendingMats.get(i);
        if (!s) this.pendingMats.set(i, (s = new Set()));
        s.add(m.id);
      }
    }
    const res = await packFetchOk(`${this.base}/${this.manifest.tex.file}${this.versionQuery}`, 'tex.bin');
    if (!res.body) throw new Error(`tex.bin ${res.status}: no body`);
    const total = Number(res.headers.get('content-length')) || this.bytesTotal;
    this.bytesTotal = total;
    const reader = res.body.getReader();
    // Received bytes, in order; an entry is queued for decoding the moment
    // its last byte is in. A small decode pool keeps memory bounded without
    // ever busy-waiting on the main thread.
    const chunks = [];
    let have = 0;
    let next = 0; // next dir entry whose bytes we wait for
    const ready = []; // entry indices ready to decode
    let inFlight = 0;
    // createImageBitmap decodes off the main thread; each finished one only
    // needs a turn of it. Enough in flight that a busy main thread (the
    // shader warm-up) still drains a batch of them per turn.
    const MAX_DECODE = 64;
    let finish;
    const allDone = new Promise((r) => (finish = r));
    let streamDone = false;
    let decoded = 0;
    const runNext = () => {
      while (inFlight < MAX_DECODE && ready.length) {
        const i = ready.shift();
        inFlight++;
        this._decodeEntry(i, chunks, dir[i])
          .catch((e) => console.warn(`cs3d: texture ${i} failed`, e))
          .finally(() => {
            inFlight--;
            decoded++;
            this.loadedTex++;
            this.onProgress?.();
            if (streamDone && !ready.length && inFlight === 0) finish();
            else runNext();
          });
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done || this.aborted) break;
      chunks.push({ start: have, buf: value });
      have += value.byteLength;
      this.bytesLoaded = have;
      while (next < dir.length && dir[next].off + dir[next].len <= have) ready.push(next++);
      runNext();
    }
    streamDone = true;
    if (next < dir.length) {
      console.warn(`cs3d: tex.bin ended early (${have} of ${total} bytes); ${dir.length - next} textures missing`);
      // Count them as done so the progress bar can finish.
      this.loadedTex += dir.length - next;
      next = dir.length;
    }
    if (!ready.length && inFlight === 0) finish();
    await allDone;
    this.onProgress?.();
  }

  /** Bytes [off, off+len) out of the received chunk list, as one Uint8Array. */
  _slice(chunks, off, len) {
    const out = new Uint8Array(len);
    let written = 0;
    for (const c of chunks) {
      const cEnd = c.start + c.buf.byteLength;
      if (cEnd <= off) continue;
      if (c.start >= off + len) break;
      const from = Math.max(off, c.start) - c.start;
      const to = Math.min(off + len, cEnd) - c.start;
      out.set(c.buf.subarray(from, to), Math.max(off, c.start) - off);
      written += to - from;
    }
    if (written !== len) throw new Error(`short slice ${written}/${len}`);
    return out;
  }

  /**
   * Send a texture to the GPU now rather than at the first draw that binds it.
   *
   * The upload is what a map load waits on at the end: half a gigabyte of
   * pixels on Nuke, which the browser's GPU process moves at its own pace.
   * Left to the first draw, it all queued up behind the shader warm-up and
   * was still draining a second or two after the CPU had finished; started at
   * decode, it overlaps the geometry streaming instead. Same call the
   * bindings make (it is a no-op for them afterwards).
   */
  _upload(tex) {
    try {
      this.renderer?._textures?.updateTexture(tex);
    } catch (e) {
      // The draw that binds it will try again.
      console.warn('cs3d: early texture upload failed', e);
    }
  }

  async _decodeEntry(i, chunks, e) {
    const bytes = this._slice(chunks, e.off, e.len);
    const blob = new Blob([bytes], { type: 'image/webp' });
    // No premultiply: alpha is a cut-out mask, and premultiplying darkens the
    // rims of every leaf. No colour conversion: colour management is three's.
    const opts = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
    // Texture quality (textureScale): shrunk while decoding, so the GPU never
    // holds the full size. Blend thresholds stay as packed: a resampled
    // threshold puts a ragged edge on every painted transition.
    const s = this.textureScale;
    if (s < 1 && e.w > TEX_SCALE_MIN && e.h > TEX_SCALE_MIN && e.kind !== 'blend') {
      opts.resizeWidth = Math.max(TEX_SCALE_MIN, Math.round(e.w * s));
      opts.resizeHeight = Math.max(TEX_SCALE_MIN, Math.round(e.h * s));
      opts.resizeQuality = 'high';
    }
    const bitmap = await createImageBitmap(blob, opts);
    if (this.aborted) return;
    this.textures[i] = makeTexture(bitmap, { srgb: e.kind === 'base', anisotropy: this.anisotropy });
    this._upload(this.textures[i]);
    const waiting = this.pendingMats.get(i);
    if (waiting) {
      this.pendingMats.delete(i);
      for (const id of waiting) this._tryBuild(id);
    }
  }

  /** Build the textured material for `id` if every texture it needs is decoded. */
  _tryBuild(id) {
    if (this.final.has(id) || this.aborted) return;
    const m = this.manifest.materials[id];
    if (!m) return;
    for (const i of this._texIndices(m)) if (!this.textures[i]) return;
    if (m.lightmapped && !this._lightingSettled()) {
      (this._held ??= new Set()).add(id);
      return;
    }
    const mat = this._buildFinal(m);
    this.final.set(id, mat);
    if (this.simple) this.simple.delete(id);
    if (this.simpleOn) {
      if (!this.simple) this.simple = new Map();
      this.simple.set(id, this._buildSimple(m));
    }
    const users = this.users.get(id);
    // `get`, not `mat`: with the flat view on, a material finishing its
    // textures must not put them back on screen.
    if (users) for (const o of users) o.material = this.get(id);
    this.onMaterialReady?.(id, mat);
  }

  _buildFinal(m) {
    const factor = this._factor(m);
    const base = m.base !== undefined ? this.textures[m.base] : null;
    const normal = m.normal !== undefined ? this.textures[m.normal] : null;
    const orm = m.orm !== undefined ? this.textures[m.orm] : null;
    if (m.water) return this._buildWater(m, normal);
    let mat;
    if (m.effect) {
      mat = this._buildEffect(m, base);
    } else if (m.unlit) {
      mat = new THREE.MeshBasicMaterial({ color: factor, map: base || null });
    } else {
      const lightmapped = !!(m.lightmapped && this.lightmap);
      const blend = m.blend
        ? {
            base: m.blend.base !== undefined ? this.textures[m.blend.base] : null,
            normal: m.blend.normal !== undefined ? this.textures[m.blend.normal] : null,
            heights: m.blend.heights !== undefined ? this.textures[m.blend.heights] : null,
            mod: m.blend.mod !== undefined ? this.textures[m.blend.mod] : null,
            scale2: m.blend.scale2 || [1, 1],
            softness: m.blend.softness ?? 0.5,
            // csgo_lightmappedgeneric (packs that carry `mode`): R = the
            // threshold, G = mode 1's per-texel softness; edge band; tints.
            mode: m.blend.mode,
            border: m.blend.border || null,
            tint1: m.blend.tint1 || null,
            tint2: m.blend.tint2 || null,
            // Each layer's own albedo adjust, applied before the mix, with the
            // texture averages the contrast pivots on.
            cc1: m.cc1 || null,
            cc2: m.cc2 || null,
            avg1: m.avg,
            avg2: m.blend.base !== undefined ? this.manifest.tex?.dir?.[m.blend.base]?.avg : undefined,
            // csgo_environment: the game's tint, per layer, masked by height.g.
            envTint: m.envTint || null,
            mask1: m.envTint && m.tintMask !== undefined ? this.textures[m.tintMask] : null,
            mask2: m.envTint && m.blend.tintMask !== undefined ? this.textures[m.blend.tintMask] : null
          }
        : null;
      mat = new Cs3dMaterial({
        lightmap: lightmapped ? this.lightmap : null,
        blend,
        // Both paths now take the analytic sun: charted geometry gates it on
        // the mask atlas, chartless on its baked `_sun` vertex term. The 3D
        // skybox takes it unoccluded (see setupLightMap).
        sun: lightmapped || (this.probeAmbient && this.sunVis) || m.sky ? this.sun : null,
        // The miniature sits outside every light probe volume, so it keeps the
        // sky probe's diffuse instead of a baked `_amb` that does not exist.
        //
        // `m.lightmapped`, NOT `lightmapped`: this has to answer the same
        // question mapLoader.js `wantAmb` answered when it built the tile, and
        // that one only ever saw the manifest. Keying off the atlas being
        // *loaded* disagrees with it for the window between a lightmapped
        // material finishing its textures and _loadLightmap() resolving — the
        // material takes the probe path and asks for a `_amb`/`_sun` the pack
        // never baked onto charted geometry:
        //
        //   AttributeNode: Vertex attribute "_amb" not found on geometry.
        //
        // Such a material simply keeps the scene sun until the atlas lands and
        // _rebuildLightmapped() replaces it.
        probeAmbient: !m.lightmapped && this.probeAmbient && !m.sky,
        sky: !!m.sky,
        skyAmbient: m.sky ? this.skyAmbient : null,
        directional: lightmapped && !LM_DIR_OFF ? this.directional : null,
        // Lit surfaces only: the 3D skybox is a mile off and unlit ones take no light.
        lights: m.sky ? null : this.dynamicLights,
        aoShare: m.sky ? null : this.sun.aoShare,
        // csgo_foliage F_TRANSMISSIVE_BACKFACE_NDOTL: the sun through the leaf (see sunNdotL).
        transmissive: !!m.transmissive
      });
      // `factor` is only the tints the pack invents (water fog, glass, unlit
      // black). A vmat's own g_vColorTint is NOT here: it already rides on each
      // tile's batch colour, and applying it in both places multiplied it twice
      // and turned tinted metals black.
      mat.color.copy(factor);
      mat.map = base;
      mat.normalMap = normal;
      if (m.water) {
        // A glossy translucent sheet in the water's fog colour, reflecting
        // the sky probe; the pack skipped its textures on purpose. Water is
        // level, and the exported meshes carry per-face normals that would
        // facet the reflection, so the normal is pinned to world up.
        mat.roughness = m.roughness ?? 0.12;
        mat.metalness = 0;
        mat.normalNode = transformNormalToView(vec3(0, 1, 0));
      } else if (m.glass) {
        // A pane, not a surface: `csgo_glass` ships no albedo, so what makes it
        // read as glass is the probe's reflection over a nearly clear sheet.
        // Its ORM is the frame's, not the glass's — using it put the frame's
        // roughness and a metalness of 1 on the pane, which is why these went
        // to flat grey. The vmat's own roughness and a dielectric instead.
        mat.roughness = m.roughness ?? 0.05;
        mat.metalness = 0;
        mat.normalMap = normal;
      } else {
        // Roughness and metalness come entirely from the ORM (G and B); the
        // factors multiply it, so they stay at 1. Without an ORM the surface
        // is a plain rough dielectric, never chrome.
        mat.roughness = orm ? 1 : 0.85;
        mat.metalness = orm ? 1 : 0;
        mat.roughnessMap = orm;
        mat.metalnessMap = orm;
        // Texture AO goes on the INDIRECT light only — the bake and the probes
        // — never on the sun, which is what the game does (DiffuseAO on
        // ambient, OccludeDirectDiffuse off). It is read in setupLightMap from
        // `cs3d.ao`, not through three's aoMap, because the sun rides in the
        // same irradiance there and three would darken it too.
        //
        // Only from packs that know which channel and which UV set the AO is
        // on (`aoOrm` / `ao`). Older packs read csgo_complex's AO through the
        // wrong UV set, which is the blotchy, muddy corners that had texture
        // AO switched off on everything lightmapped.
        mat.aoMap = null;
        if (m.ao !== undefined && this.textures[m.ao]) {
          mat.cs3d.ao = this._slot(mat, 'ao', this.textures[m.ao], attribute('_uv2', 'vec2')).r;
        } else if (m.aoOrm && orm) {
          mat.cs3d.ao = this._slot(mat, 'orm', orm, uv(0)).r;
        }
      }
      if (m.emissive) this._wireEmissive(mat, m, base);
      if (m.envBlend && m.blend && !m.water && !m.glass) this._wireEnvBlend(mat, m, base, normal, orm);
      else if (blend && blend.base && base) this._wireBlend(mat, base, normal, blend);
      // One layer: colour correction and, on csgo_environment, the game's tint.
      else if (m.cc1 || m.envTint) this._wireEnvSingle(mat, base, m, m.envTint && m.tintMask !== undefined ? this.textures[m.tintMask] : null);
      // A dedicated tint mask (csgo_complex and friends). csgo_environment
      // handled its own tint above and must not take it a second time here.
      if (!m.envTint && m.tintMask !== undefined) this._wireTintMask(mat, this.textures[m.tintMask], base, m.tintMaskBright ?? 1);
      // What the lighting compiled into it (Cs3dMaterial's constructor,
      // setupLightMap and setupEnvironment read exactly these).
      // The tangent-space normal the directional lightmap re-lights against:
      // the blend's mixed texel, or the material's own normal map. Water has
      // its normal pinned flat and nothing to re-light.
      if (mat.cs3d.directional && !m.water) {
        mat.cs3d.normalTS = mat._cs3dBlend?.normalTS || (normal ? this._slot(mat, 'normal', normal, uv(0)) : null);
      }
      if (!mat.cs3dNoShare) {
        mat.cs3dKey = this._structureKey(m, {
          lm: lightmapped ? this.lightmap.range || 0 : 0,
          mask: !!(lightmapped && this.sun.mask),
          dir: !!mat.cs3d.normalTS,
          sun: !!(lightmapped || (this.probeAmbient && this.sunVis) || m.sky),
          shade: !!this.sun.shade,
          ao: !!this.sun.aoShare,
          dyn: !!this.dynamicLights,
          probe: !m.lightmapped && this.probeAmbient && !m.sky,
          sky: !!m.sky
        });
      }
    }
    mat.name = `m${m.id}`;
    mat.userData = { id: m.id, decal: !!m.decal, alphaMode: m.alphaMode, lightmapped: !!m.lightmapped };
    // Foliage cards, fences and grates are single-sided geometry that has to
    // be visible from behind; F_RENDER_BACKFACES in the vmat says which.
    //
    // A 3D skybox card is always two-sided regardless of what the vmat says.
    // It is scenery wrapped around the viewer, so whichever way its faces were
    // wound, half of it is being looked at from behind: Ancient's cloud layer
    // (`csgo_unlitgeneric`, a dome spanning y -1902..4138 with the camera
    // inside it) was culled away entirely, while the sun disc and the tree
    // cards beside it survived only because `effect` and `csgo_foliage` happen
    // to force DoubleSide already. Nothing up there is thick enough for
    // back-face culling to be saving anything.
    if (m.doubleSided || m.sky) mat.side = THREE.DoubleSide;
    if (m.alphaMode === 'BLEND') {
      mat.transparent = true;
      // Water keeps depth writes: its sheets overlap in places and, drawn
      // without depth, the overlaps blend twice into a checkerboard.
      mat.depthWrite = !!m.water;
      mat.opacity = m.opacity ?? 1;
    } else if (m.alphaMode === 'MASK') {
      // The cut-out threshold from g_flAlphaTestReference. This is what turns
      // a leaf card from a solid quad into leaves.
      mat.alphaTest = m.alphaCutoff ?? 0.5;
      mat.transparent = false;
      mat.depthWrite = true;
    }
    if (m.decal) {
      // Coplanar with the surface underneath; nudge toward the camera.
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = -2;
      mat.polygonOffsetUnits = -2;
      mat.depthWrite = false;
    }
    return mat;
  }

  /**
   * Water (water.js). The pack's `normal` slot on a water material is its
   * wave map. The 3D skybox's water is drawn in its own pass at its own
   * scale, so it does not read the frame under it: it is deep water.
   */
  _buildWater(m, waves) {
    const screen = !m.sky && !!this.renderer?.backend?.isWebGPUBackend;
    // One reflection probe per water vmat (water.js captureWaterProbes),
    // shared by name with its 3D skybox copy: Anubis' sea is the coast's
    // material drawn again out to the horizon, and should reflect the same.
    this.waterProbes ??= new Map();
    let probe = this.waterProbes.get(m.name);
    if (!probe) {
      probe = Object.assign(makeWaterProbe(), { ids: new Set(), hide: new Set() });
      this.waterProbes.set(m.name, probe);
    }
    probe.hide.add(m.id);
    if (!m.sky) probe.ids.add(m.id);
    const mat = createWaterMaterial({ fx: m.waterFx || {}, waves, time: this.time, sun: this.sun, screen, probe });
    mat.name = `m${m.id}`;
    mat.userData = { id: m.id, decal: false, alphaMode: m.alphaMode, lightmapped: false, water: true };
    if (m.doubleSided || m.sky) mat.side = THREE.DoubleSide;
    return mat;
  }

  /**
   * Self-illumination, as `csgo_complex` means it:
   *
   *   emissive = tint × lerp(1, albedo, albedoFactor) × mask × intensity
   *
   * The mask is the whole point. F_SELF_ILLUM is set on a Nuke vending
   * machine, a lit office fixture and a control-room display alike, and the
   * only thing that says *which pixels* glow is `g_tSelfIllumMask`. Lighting
   * the whole surface instead is what turned the vending machine into a
   * featureless white box, and Train and Overpass have two dozen props each
   * that were doing the same thing.
   *
   * A pack from before the mask was exported has an emissive colour and no
   * mask; there the albedo alone still keeps a lit prop looking like itself
   * rather than like a light box.
   */
  _wireEmissive(mat, m, base) {
    const tint = new THREE.Color(...m.emissive);
    // No emissiveIntensity means a pack from before the vmat's self-illum
    // parameters were read, so its `emissive` is a flat white guess. Keep it
    // dim: a mildly warm prop is a much smaller error than a light box.
    const intensity = Number.isFinite(m.emissiveIntensity) ? m.emissiveIntensity : 0.35;
    const mask = m.emissiveMask !== undefined ? this.textures[m.emissiveMask] : null;
    const albedoFactor = Number.isFinite(m.emissiveAlbedo) ? m.emissiveAlbedo : 1;
    // Without an albedo map there is nothing to modulate, so the tint is it.
    const albedo = base
      ? mix(vec3(1), this._slot(mat, 'base', base, uv(0)).rgb, this._param(mat, 'emAlbedo', albedoFactor, 'float'))
      : vec3(1);
    let node = this._param(mat, 'emTint', tint, 'color').mul(albedo).mul(this._param(mat, 'emIntensity', intensity, 'float'));
    if (mask) node = node.mul(this._slot(mat, 'emissiveMask', mask, uv(0)).r);
    else if (!base) node = node.mul(0.5); // no mask and no albedo: a whole glowing surface, so tread lightly
    mat.emissiveNode = node;
  }

  /**
   * An atmosphere card: the sky's cloud layer, the sun's glow disc, chimney
   * steam. `csgo_effects` is unlit and its whole look is opacity — the colour
   * map's alpha times up to three masks that tile and drift independently,
   * scaled by g_flOpacityScale — over a colour lifted by g_flColorBoost. The
   * sun disc boosts by 156, which is what makes it a glow rather than a decal.
   *
   * These used to be dropped wholesale because drawing them opaque made white
   * slabs across the sky. Drawn as the vmat asks they are the clouds.
   */
  _buildEffect(m, base) {
    const e = m.effect;
    const mat = new THREE.MeshBasicNodeMaterial();
    const uv0 = uv(0);
    const tex = base ? texture(base, uv0) : vec4(1, 1, 1, 1);
    const tint = vec3(e.tint?.[0] ?? 1, e.tint?.[1] ?? 1, e.tint?.[2] ?? 1);
    mat.colorNode = tex.rgb.mul(tint).mul(float(e.boost ?? 1));
    let alpha = tex.a.mul(float(e.opacity ?? 1));
    const maskTex = e.maskTex !== undefined ? this.textures[e.maskTex] : null;
    if (maskTex && e.masks) {
      const chan = ['r', 'g', 'b'];
      e.masks.forEach((mk, i) => {
        const scale = vec2(mk.scale?.[0] || 1, mk.scale?.[1] || 1);
        const pan = vec2(mk.pan?.[0] || 0, mk.pan?.[1] || 0);
        alpha = alpha.mul(texture(maskTex, uv0.mul(scale).add(pan.mul(this.time)))[chan[i]]);
      });
    }
    mat.opacityNode = clamp(alpha, 0, 1);
    mat.transparent = true;
    mat.depthWrite = false;
    // Additive for the glows and the steam; the cloud layer blends normally.
    mat.blending = e.additive ? THREE.AdditiveBlending : THREE.NormalBlending;
    mat.side = THREE.DoubleSide;
    mat.fog = false;
    return mat;
  }

  /**
   * A prop's instance tint, applied only where `g_tTintMask` allows it.
   *
   * A rendercolor does not recolour a whole model. Dust 2's taxi is one vmat
   * with four instance tints, and the mask is what keeps the yellow on the body
   * panels and off the chrome trim, the bumpers and the window rubbers; Nuke's
   * doors and pipes are the same story. Tinting the whole surface painted the
   * trim with the body.
   *
   * The tint arrives per tile in COLOR_0.gba rather than through
   * `BatchedMesh.setColorAt`, because three multiplies the batch colour into
   * every fragment (`colorNode = batchColor.mul(colorNode)`) with no way to
   * mask it. The loader leaves setColorAt unused for these materials, so that
   * multiply is never compiled in and this is the only place the tint applies.
   */
  _wireTintMask(mat, maskTex, base, maskBright = 1) {
    if (!maskTex) return;
    const had = !!mat.colorNode;
    const src = had ? mat.colorNode : base ? this._slot(mat, 'base', base, uv(0)) : vec4(1, 1, 1, 1);
    // The game's tint for this family: `1 - mask * (1 - tint)`, a straight
    // multiply where the mask says so. csgo_environment is NOT this — see
    // _envTintLayer — and never reaches here.
    const m = clamp(this._slot(mat, 'tintMask', maskTex, uv(0)).r.mul(this._param(mat, 'tmBright', maskBright, 'float')), 0, 1);
    const k = mix(vec3(1), vertexColor().gba, m);
    let rgb = src.rgb.mul(k);
    // A colourNode from the blend wiring already carries the material factor.
    if (!had) rgb = rgb.mul(materialReference('color', 'color'));
    mat.colorNode = vec4(rgb, src.a);
  }

  /**
   * Two-layer blend: layer 2 over layer 1 by the vertex paint (COLOR_0.r),
   * with a per-texel threshold deciding where the transition bites first, so
   * the boundary follows the material rather than the (very coarse) paint.
   *
   * Two ways a vmat supplies that threshold. `g_tBlendModulation` gives it
   * directly in R — the paint has to exceed it for layer 2 to show — with a
   * per-texel width in G; this is what Dust 2 uses, and its paint only reaches
   * ~0.4, so the threshold is doing nearly all of the work. A height pair
   * instead derives it from which layer stands proud (dirt settles into the
   * crevices of the stone, not onto its bumps).
   */
  /**
   * `csgo_environment`'s per-layer albedo adjust: saturation, then contrast
   * about mid grey, then brightness.
   *
   * The environment shaders do not draw their albedo as authored — Inferno's
   * stone runs layer 1 at saturation 0.5. Nuke is almost entirely
   * `csgo_complex`, which has no such parameters, so this is a no-op there and
   * the map is unaffected.
   *
   * Applied to the linear sample, where Source applies it to the texture read.
   * If the correction reads too strong or too weak, that difference in space is
   * the first thing to suspect — contrast about 0.5 is not the same operation
   * either side of the transfer curve.
   */
  _correct(mat, layer, rgb, cc, avg) {
    if (!cc) return rgb;
    // The game's MatrixColorCorrect2 (src/cs3d/colorMatrix.js), built on the
    // CPU and applied as three rows and an offset: contrast about the
    // TEXTURE'S AVERAGE colour, then brightness, then Valve's saturation.
    // `avg` is the pack's per-texture mean, sRGB bytes. The matrix entries are
    // uniforms (see _param), so every correction shares one program.
    const { adjust } = layerColorMatrices(cc, pivotOf(avg));
    return clamp(this._applyRows(rgb, this._rowParams(mat, `${layer}A`, adjust)), 0, 1);
  }

  /** A { rows, off } colour transform as four vec3 uniforms. */
  _rowParams(mat, name, t) {
    const v = (a) => new THREE.Vector3(a[0], a[1], a[2]);
    return {
      r0: this._param(mat, `${name}0`, v(t.rows[0]), 'vec3'),
      r1: this._param(mat, `${name}1`, v(t.rows[1]), 'vec3'),
      r2: this._param(mat, `${name}2`, v(t.rows[2]), 'vec3'),
      o: this._param(mat, `${name}O`, v(t.off), 'vec3')
    };
  }

  _applyRows(rgb, R) {
    return vec3(dot(R.r0, rgb), dot(R.r1, rgb), dot(R.r2, rgb)).add(R.o);
  }

  /**
   * One csgo_environment layer's albedo from its texel, as SampleHeightLayer
   * does it (see ccOf in cs3d-pack):
   *
   *   corrected = mode 1 ? adjust(texel) : texel
   *   tinted    = colorAdjust(texel), or the texel when the shader's adjust is the identity
   *   albedo    = saturate(mix(corrected, tinted, tintMask))
   *
   * adjust is MatrixColorCorrect2, colorAdjust the same followed by
   * MatrixColorTint2 (colorMatrix.js). A pack from before the modes (no
   * `cc.mode`) only ever carried mode 1 and no tint, and drew the correction
   * everywhere; that stays as it was.
   */
  _layerAlbedo(mat, layer, raw, cc, avg, mask) {
    if (!cc) return raw;
    if (cc.mode === undefined || !mask) return this._correct(mat, layer, raw, cc, avg);
    const tint = cc.tint ? cc.tint.map((x) => 1 + (x - 1) * CC_TINT) : undefined;
    const M = layerColorMatrices({ ...cc, tint }, pivotOf(avg));
    const corrected = cc.mode === 1 ? this._applyRows(raw, this._rowParams(mat, `${layer}A`, M.adjust)) : raw;
    const tinted = cc.adj === false ? raw : this._applyRows(raw, this._rowParams(mat, `${layer}T`, M.colorAdjust));
    return clamp(mix(corrected, tinted, mask), 0, 1);
  }

  /** The csgo_environment tint mask, ContrastBrightness(height.g); the constant stands in for a missing map. */
  _tintMaskOf(mat, name, layer, maskNode) {
    const P = (k, v) => this._param(mat, `${name}${k}`, v, 'float');
    const raw = maskNode ?? P('Const', layer.const ?? 0.5);
    return clamp(raw.sub(0.5).mul(P('Contrast', layer.contrast ?? 1)).add(0.5).mul(P('Bright', layer.bright ?? 1)), 0, 1);
  }

  /**
   * `csgo_environment`'s per-instance tint, one layer. Read off the game's own
   * shader (see cs3d-pack's classifyMaterial for the derivation):
   *
   *   mask   = saturate(((h.g - 0.5) * contrast + 0.5) * brightness)
   *   tn     = normalize(tint)                    hue only, unit length
   *   tinted = tn * min(luma(albedo) / luma(tn), 3 * luma(albedo) * max(tint))
   *   amount = g_flModelTintAmount * (1 - min(tint))
   *   out    = mix(albedo, tinted, amount * mask * g_bModelTint)
   *
   * The albedo is recoloured to the tint's hue at its OWN luminance; only a dark
   * tint pulls it darker, and then only to 3·luma·max(tint). Nothing here is a
   * multiply by the tint's brightness, which is what made every tinted surface
   * on Inferno too dark: terracotta plaster went blood-red, brown barrels went
   * near-black. The barrels also set g_bModelTint1 = 0 (tint off), and 37
   * Inferno vmats run amount 0; both were being tinted anyway.
   */
  _envTintLayer(mat, name, albedo, tint, layer, maskNode, amount) {
    if (!layer || !layer.on) return albedo;
    const P = (k, v) => this._param(mat, `${name}${k}`, v, 'float');
    const raw = maskNode ?? P('Const', layer.const ?? 0.5);
    const mask = clamp(raw.sub(0.5).mul(P('Contrast', layer.contrast ?? 1)).add(0.5).mul(P('Bright', layer.bright ?? 1)), 0, 1);
    const tn = normalize(max(tint, vec3(0.001)));
    const L = luminance(albedo);
    const hi = max(tint.x, max(tint.y, tint.z));
    const lo = min(tint.x, min(tint.y, tint.z));
    const tinted = tn.mul(min(L.div(luminance(tn)), L.mul(3).mul(hi)));
    const k = this._param(mat, 'etAmount', amount ?? 0, 'float').mul(float(1).sub(lo)).mul(mask);
    return clamp(mix(albedo, tinted, k), 0, 1);
  }

  /**
   * A one-layer csgo_environment material: colour correction, then the
   * game's tint (per-texel, from COLOR_0.gba, masked by the height map's G).
   * The loader never sets a BatchedMesh colour for these, so this is the only
   * place the instance tint touches the surface.
   */
  _wireEnvSingle(mat, base, m, mask1) {
    if (!base) return;
    const src = this._slot(mat, 'base', base, uv(0));
    const et = m.envTint;
    const maskNode = et && mask1 ? this._slot(mat, 'tintMask', mask1, uv(0)).r : null;
    let rgb = this._layerAlbedo(mat, 'cc1', src.rgb, m.cc1, m.avg, et?.l1 ? this._tintMaskOf(mat, 'et1', et.l1, maskNode) : null);
    if (et) rgb = this._envTintLayer(mat, 'et1', rgb, vertexColor().gba, et.l1, maskNode, et.amount);
    mat.colorNode = vec4(rgb.mul(materialReference('color', 'color')), src.a);
  }

  /**
   * `csgo_environment_blend`, as the game runs it — VRF's
   * csgo_environment_blend.frag, surface_height_blend.slang and
   * surface_height_layers.slang, step for step where it shows:
   *
   *   - up to three layers, each on its own UV set (mesh UV, second UV, or
   *     projected on the world axes) and its own rotate/scale/offset;
   *   - layer 2 (and 3) let through by the vertex paint where its HEIGHT,
   *     scaled and zeroed per layer, beats what is below — the "old" band
   *     overlap or, with F_USE_NEW_BLENDING (all of Cache), the height-band
   *     carry — with a per-material softness the old reader never found;
   *   - paint faded by how much the surface faces a direction (moss on tops);
   *   - normals combined or replaced per layer, not lerped;
   *   - a tinted band along each seam (F_BLEND_EFFECTS).
   *
   *   - the shared colour overlay over the finished stack (stains, patches,
   *     Ancient's murals), and each layer's colour correction and texture tint
   *     through its tint mask.
   *
   * Left out on purpose: wetness, bevels, detail normals, the vertex colour
   * (ApplyVertexColor), and the projected layers' normal maps (they keep the
   * surface's own). Layers 2-3 have no AO or roughness texture of their own
   * here — the pack ships their means.
   *
   * Heights ride in each layer's normal map, in B; Z is rebuilt from X and Y.
   */
  _wireEnvBlend(mat, m, base1, normal1, orm) {
    const eb = m.envBlend;
    const L = eb.layers;
    const three = L.length === 3;
    const P = (k, v, t = 'float') => this._param(mat, `eb${k}`, v, t);
    const paint = attribute('_paint', 'vec4');
    const up = vec3(0, 0, 1);
    const geoN = normalize(normalWorld);
    // --- per-layer sampling ------------------------------------------------
    const uvOf = (i) => {
      const l = L[i];
      if (l.uvSet === 0) return null;
      const src = l.uvSet === 2 ? attribute('_uv2', 'vec2') : uv(0);
      const x0 = P(`X0_${i}`, new THREE.Vector3(...l.x0), 'vec3');
      const x1 = P(`X1_${i}`, new THREE.Vector3(...l.x1), 'vec3');
      return vec2(dot(x0.xy, src).add(x0.z), dot(x1.xy, src).add(x1.z));
    };
    // World-axis projection (SampleMaterialTexture with uvSet 0): Source
    // position × (-1, 1, -1) / 64 on the planes the normal faces most. Source
    // is (x, -z, y) of this world. Weights as GetPlanarWeights: a plane counts
    // once the normal is within ~55° of its axis, so at most two do.
    const plane = (() => {
      const p = positionWorld.mul(1 / 64);
      const sx = p.x.negate();
      const sy = p.z;
      const sz = p.y.negate();
      const an = abs(vec3(geoN.x, geoN.z, geoN.y));
      const w = clamp(an.sub(0.5773).mul(2.3657441), 0, 1);
      const sum = w.x.add(w.y).add(w.z).add(1e-5);
      return { uvX: vec2(sy, sz), uvY: vec2(sx, sz), uvZ: vec2(sx, sy), w: w.div(sum) };
    })();
    const planarAt = (slot, tex, sc) =>
      this._slot(mat, slot, tex, plane.uvX.mul(sc))
        .mul(plane.w.x)
        .add(this._slot(mat, slot, tex, plane.uvY.mul(sc)).mul(plane.w.y))
        .add(this._slot(mat, slot, tex, plane.uvZ.mul(sc)).mul(plane.w.z));
    const sampleAt = (i, slot, tex) => {
      const uvN = layerUv[i];
      if (uvN) return this._slot(mat, slot, tex, uvN);
      return planarAt(slot, tex, P(`Sc_${i}`, new THREE.Vector2(...L[i].scale), 'vec2'));
    };
    const layerUv = L.map((_, i) => uvOf(i));
    const texs = [
      { base: base1, normal: normal1, slots: ['base', 'normal'] },
      { base: this.textures[m.blend.base], normal: this.textures[m.blend.normal], slots: ['blendBase', 'blendNormal'] },
      three ? { base: this.textures[eb.l3?.base], normal: this.textures[eb.l3?.normal], slots: ['l3Base', 'l3Normal'] } : null
    ];
    const layers = L.map((l, i) => {
      const t = texs[i];
      const c = t.base ? sampleAt(i, t.slots[0], t.base) : vec4(0.5, 0.5, 0.5, 1);
      // Projected layers keep the surface's own normal (their texel is in the
      // plane's frame, not the mesh's); their height still drives the blend.
      const nh = t.normal ? sampleAt(i, t.slots[1], t.normal) : vec4(0.5, 0.5, 0.5, 1);
      const xy = nh.xy.mul(2).sub(1);
      let n = layerUv[i] ? vec3(xy, sqrt(clamp(float(1).sub(dot(xy, xy)), 0, 1))) : up;
      if (layerUv[i] && l.nContrast !== 1) n = normalize(mix(up, n, P(`NC_${i}`, l.nContrast)));
      return { c, n, h: nh.z, l };
    });
    // --- colour, per layer: correction, then the instance tint -------------
    const tint = vertexColor().gba;
    const et = m.envTint;
    const ccs = [m.cc1, m.cc2, L[2]?.cc];
    const avgs = [m.avg, this.manifest.tex?.dir?.[m.blend.base]?.avg, L[2]?.avg];
    const maskTex = [
      et && m.tintMask !== undefined ? this.textures[m.tintMask] : null,
      et && m.blend.tintMask !== undefined ? this.textures[m.blend.tintMask] : null,
      et && eb.l3?.tintMask !== undefined ? this.textures[eb.l3.tintMask] : null
    ];
    const maskSlots = ['tintMask', 'blendTintMask', 'l3TintMask'];
    const tintCfg = [et?.l1, et?.l2, et?.l3 ? { ...et.l3, const: eb.l3?.maskConst ?? et.l3.const } : null];
    const tintMasks = [];
    const cols = layers.map((ly, i) => {
      const mt = maskTex[i] ? sampleAt(i, maskSlots[i], maskTex[i]).r : null;
      const cfg = tintCfg[i];
      // The tint mask after its contrast/brightness: the colour correction's
      // mix, the seam borders and the shared overlay all read it.
      const tm = cfg ? this._tintMaskOf(mat, `et${i + 1}`, cfg, mt) : float(1);
      tintMasks.push(tm);
      let rgb = this._layerAlbedo(mat, `cc${i + 1}`, ly.c.rgb, ccs[i], avgs[i], cfg ? tm : null);
      if (et && cfg) rgb = this._envTintLayer(mat, `et${i + 1}`, rgb, tint, cfg, mt, et.amount);
      return rgb;
    });
    // --- weights -------------------------------------------------------------
    const h1 = layers[0].h;
    const s1 = P('S_0', L[0].hScale);
    const z1 = P('Z_0', L[0].hZero);
    const facingMask = (l, i) => {
      if (!l.facing) return float(1);
      const dir = normalize(P(`FD_${i}`, new THREE.Vector3(...l.facing.dir), 'vec3'));
      const facing = dot(dir, geoN);
      const spread = P(`FS_${i}`, l.facing.spread);
      const soft = P(`FK_${i}`, Math.max(1e-3, l.facing.soft));
      return clamp(facing.sub(1).add(spread.mul(2)).div(soft.mul(2)).add(0.5), 0, 1);
    };
    const bf2 = clamp(paint.x.mul(1.1).sub(0.05), 0, 1).mul(facingMask(L[1], 1));
    const p2 = max(min(paint.w.add(P('K_1', L[1].soft)), 1), 1e-4);
    const h2 = layers[1].h;
    const s2 = P('S_1', L[1].hScale);
    const z2 = P('Z_1', L[1].hZero);
    const mwh2 = mix(float(0.5), h2, P('M_1', L[1].maskH));
    let W2;
    let gate2 = float(1);
    let old2 = null;
    let new2 = null;
    if (!eb.newBlending) {
      const SB = s1.add(p2);
      const SA = s2.add(p2);
      const SD = s2.sub(p2);
      const below = h1.sub(z1).mul(SB);
      const aboveOff = mix(z1.negate().mul(SB).sub(float(1).sub(z2).mul(SA)).sub(p2), float(1).sub(z1).mul(SB).add(z2.mul(SA)), bf2);
      const above = h2.sub(z2).mul(SD).add(aboveOff);
      const mm = max(below, above);
      const wx = max(below.sub(mm).add(p2), 0);
      const wy = max(above.sub(mm).add(p2), 0);
      W2 = clamp(wy.div(wx.add(1e-4).add(wy)).mul(mwh2).mul(2), 0, 1);
      gate2 = clamp(h2.sub(z2).mul(SD).add(aboveOff).add(z2).sub(below), 0, 1);
      old2 = { below, SB, SD, aboveOff, p: p2, mwh: mwh2 };
    } else {
      const under1 = h1.sub(z1).mul(s1);
      const signed2 = bf2.mul(2).sub(1);
      const hps = h2.sub(z2).mul(s2).add(signed2);
      const diff = hps.sub(under1.mul(P('U_1', L[1].under)));
      W2 = select(bf2.greaterThan(0), bandWeight(diff, bf2, h2, p2, P('M_1', L[1].maskH)), float(0));
      const on = W2.greaterThan(0.05);
      new2 = {
        diff,
        signedRaw: select(bf2.greaterThan(0), signed2, float(0)),
        signedCarry: select(on, signed2.mul(W2), float(0)),
        under: select(on, mix(under1, max(under1, hps), W2), under1),
        p: p2,
        mwh: mwh2
      };
    }
    const cw2 = select(W2.greaterThan(0.05), W2, float(0));
    let W3 = null;
    let cw3 = null;
    let gate3 = float(1);
    let old3 = null;
    let new3 = null;
    if (three) {
      const bf3 = clamp(paint.y.mul(1.1).sub(0.05), 0, 1).mul(facingMask(L[2], 2));
      const p3 = max(min(paint.w.add(P('K_2', L[2].soft)), 1), 1e-4);
      const h3 = layers[2].h;
      const s3 = P('S_2', L[2].hScale);
      const z3 = P('Z_2', L[2].hZero);
      const mwh3 = mix(float(0.5), h3, P('M_2', L[2].maskH));
      if (!eb.newBlending) {
        const SA3 = s3.add(p3);
        const SD3 = s3.sub(p3);
        const off3 = mix(z1.negate().mul(old2.SB).sub(float(1).sub(z3).mul(SA3)).sub(p3), float(1).sub(z1).mul(old2.SB).add(z3.mul(SA3)), bf3);
        const above3 = h3.sub(z3).mul(SD3).add(off3);
        const height1 = old2.below;
        const height2 = h2.sub(z2).mul(old2.SD);
        const hLower = select(W2.greaterThan(0.05), mix(height1, height2, W2), height1);
        const mm = max(hLower, above3);
        const wx = max(height1.sub(mm).add(p3), 0);
        const wy = max(height2.add(old2.aboveOff).sub(mm).add(p3), 0);
        const wz = max(above3.sub(mm).add(p3), 0);
        W3 = clamp(wz.div(wx.add(1e-4).add(wy).add(wz)).mul(mwh3).mul(2), 0, 1);
        gate3 = clamp(h3.sub(z3).mul(SD3).add(off3).add(z3).sub(hLower), 0, 1);
        old3 = {
          below: mix(h1.sub(z1), h2.sub(z2), W2),
          belowScale: mix(old2.SB, old2.SD, W2),
          belowOff: select(W2.greaterThan(0.05), old2.aboveOff.mul(W2), float(0)),
          aboveDelta: h3.sub(z3),
          SD: SD3,
          aboveOff: off3,
          p: p3,
          mwh: mwh3
        };
      } else {
        const signed3 = bf3.mul(2).sub(1);
        const hps3 = h3.sub(z3).mul(s3).add(signed3).add(max(new2.signedRaw, 0));
        const diff3 = hps3.sub(mix(new2.signedCarry, new2.under, P('U_2', L[2].under)));
        W3 = select(bf3.greaterThan(0), bandWeight(diff3, bf3, h3, p3, P('M_2', L[2].maskH)), float(0));
        new3 = { diff: diff3, hScale: max(abs(mix(s1, s2, W2)), abs(s3)), p: p3, mwh: mwh3 };
      }
      cw3 = select(W3.greaterThan(0.05), W3, float(0));
      new3 && (new3.bf = bf3);
      old3 && (old3.bf = bf3);
    }
    // --- seam borders (F_BLEND_EFFECTS), then the composite ------------------
    let below = cols[0];
    let upper2 = cols[1];
    const tm12 = mix(tintMasks[0], tintMasks[1], W2);
    if (L[1].border) {
      const b = L[1].border;
      const amount = eb.newBlending
        ? newBorderAmount(P, 1, b, new2.diff, bf2, float(0.5).add(max(abs(s1), abs(s2)).mul(0.5)), new2.p, W2, new2.mwh)
        : oldBorderAmount(P, 1, b, {
            below: h1.sub(z1),
            belowScale: old2.SB,
            belowOff: float(0),
            aboveDelta: h2.sub(z2),
            SD: old2.SD,
            aboveOff: old2.aboveOff,
            p: old2.p,
            mwh: old2.mwh,
            bf: bf2
          });
      [below, upper2] = borderSides(P, 1, b, below, upper2, amount, b.tintMask ? tm12 : float(1));
    }
    let col = combineColor(P, 1, below, upper2, cw2, L[1]);
    let nTs = combineNormal(P, 1, layers[0].n, layers[1].n, cw2, L[1], gate2);
    if (three) {
      let upper3 = cols[2];
      if (L[2].border) {
        const b = L[2].border;
        const amount = eb.newBlending
          ? newBorderAmount(P, 2, b, new3.diff, new3.bf, float(0.5).add(new3.hScale.mul(0.5)), new3.p, W3, new3.mwh)
          : oldBorderAmount(P, 2, b, old3);
        [col, upper3] = borderSides(P, 2, b, col, upper3, amount, b.tintMask ? mix(tm12, tintMasks[2], W3) : float(1));
      }
      col = combineColor(P, 2, col, upper3, cw3, L[2]);
      nTs = combineNormal(P, 2, nTs, layers[2].n, cw3, L[2], gate3);
    }
    // --- the shared colour overlay (F_SHARED_COLOR_OVERLAY) --------------------
    // Over the finished stack, each layer taking it by its share of the surface.
    let ovMix = null;
    const ov = eb.overlay;
    const ovTex = ov ? this.textures[ov.tex] : null;
    if (ovTex) {
      const w3 = cw3 || float(0);
      const share2 = cw2.mul(float(1).sub(w3));
      const shares = [clamp(float(1).sub(share2).sub(w3), 0, 1), share2, w3];
      let amount = null;
      for (let i = 0; i < L.length; i++) {
        let a;
        if (eb.newBlending) {
          // OverlayLayerAmount: a signed pull toward the tint mask (or its inverse), times the layer's strength.
          const ts = ov.ts?.[i] ?? 0;
          const mask = ts > 0 ? tintMasks[i] : float(1).sub(tintMasks[i]);
          a = mix(float(1), mask, P(`OT_${i}`, Math.abs(ts))).mul(P(`OL_${i}`, ov.ls?.[i] ?? 1)).mul(shares[i]);
        } else {
          // OldOverlayLayerAmount: a layer pick, and a pick of which layers' tint masks gate it.
          if (ov.mode !== 0 && ov.mode !== i + 1) continue;
          a = ov.tmMode === 0 || ov.tmMode === i + 1 ? tintMasks[i].mul(shares[i]) : shares[i];
        }
        amount = amount ? amount.add(a) : a;
      }
      if (amount) {
        let texel;
        if (ov.uvSet === 0) {
          texel = planarAt('overlay', ovTex, P('OSc', new THREE.Vector2(...ov.scale), 'vec2'));
        } else {
          const src = ov.uvSet === 2 ? attribute('_uv2', 'vec2') : uv(0);
          const x0 = P('OX0', new THREE.Vector3(...ov.x0), 'vec3');
          const x1 = P('OX1', new THREE.Vector3(...ov.x1), 'vec3');
          texel = this._slot(mat, 'overlay', ovTex, vec2(dot(x0.xy, src).add(x0.z), dot(x1.xy, src).add(x1.z)));
        }
        ovMix = mix(vec3(1), overlayFactor(texel.rgb, P('OB', ov.bc), P('OD', ov.dc)), amount);
        col = col.mul(ovMix);
      }
    }
    mat.colorNode =
      EB_WEIGHTS === 8
        ? vec4((ovMix || vec3(1)).mul(0.5), 1)
        : EB_WEIGHTS === 1
        ? vec4(cw2, cw3 || float(0), 0, 1)
        : EB_WEIGHTS >= 2 && EB_WEIGHTS <= 4
          ? vec4(cols[EB_WEIGHTS - 2] || vec3(1, 0, 1), 1)
          : EB_WEIGHTS >= 5 && EB_WEIGHTS <= 7
            ? vec4(layers[EB_WEIGHTS - 5]?.c.rgb || vec3(1, 0, 1), 1)
            : vec4(col.mul(materialReference('color', 'color')), 1);
    const enc = normalize(nTs).mul(0.5).add(0.5);
    mat.normalNode = normalMap(enc);
    // --- AO and roughness: layer 1's from the ORM, the others' means ----------
    const o = orm ? this._slot(mat, 'orm', orm, layerUv[0] || uv(0)) : null;
    let ao = o ? o.r : float(1);
    let rough = o ? o.g : float(0.86);
    ao = mix(ao, P('AO_1', L[1].ao ?? 1), cw2);
    rough = mix(rough, P('R_1', L[1].rough ?? 0.86), cw2);
    if (three) {
      ao = mix(ao, P('AO_2', L[2].ao ?? 1), cw3);
      rough = mix(rough, P('R_2', L[2].rough ?? 0.86), cw3);
    }
    mat.roughnessNode = rough;
    mat.metalnessNode = o ? o.b : float(0);
    mat.cs3d.ao = ao;
    mat._cs3dBlend = { w: cw2, uv2: layerUv[1], normalTS: enc };
  }

  _wireBlend(mat, base1, normal1, blend) {
    const uv0 = uv(0);
    const uv2 = uv0.mul(this._param(mat, 'blendScale2', new THREE.Vector2(blend.scale2[0], blend.scale2[1]), 'vec2'));
    const paint = vertexColor().r;
    const soft = this._param(mat, 'blendSoft', Math.max(0.02, Math.min(0.95, blend.softness)), 'float');
    let w = paint;
    let modTex = null;
    if (blend.mod && blend.mode !== undefined) {
      // csgo_lightmappedgeneric as the game runs it (VRF GetBlendFactor /
      // ApplyBlendModulation): R is the threshold, the softness is the vmat's
      // (F_FANCY_BLENDING 2/3) or per texel in G (mode 1), unclamped below.
      modTex = this._slot(mat, 'blendMod', blend.mod, uv0);
      const s = blend.mode === 1 ? modTex.g : this._param(mat, 'blendSoftRaw', blend.softness, 'float');
      w = smoothstep(max(modTex.r.sub(s), 0), min(modTex.r.add(s), 1), paint);
    } else if (blend.mod) {
      const m = this._slot(mat, 'blendMod', blend.mod, uv0);
      // G widens the transition where the artist wanted it soft; at its default
      // (1) this is just the vmat's own softness.
      const s = max(float(0.02), soft.mul(m.g.mul(2)));
      w = smoothstep(clamp(m.r.sub(s), 0, 1), clamp(m.r.add(s), 0, 1), paint);
    } else if (blend.heights) {
      const h = this._slot(mat, 'blendHeights', blend.heights, uv0);
      // mask > 0.5 where layer 1 stands proud → needs more paint there.
      const mask = float(0.5).add(h.r.sub(h.g).mul(0.5));
      const s = soft;
      w = smoothstep(clamp(mask.sub(s), 0, 1), clamp(mask.add(s), 0, 1), paint);
    }
    const c1 = this._slot(mat, 'base', base1, uv0);
    const c2 = this._slot(mat, 'blendBase', blend.base, uv2);
    // Each layer is corrected and tinted on its own, then the two are mixed:
    // that is the game's order, and it is what lets Inferno's "dirty" pass
    // (layer 2, tint-mask brightness 0.4) stay lightly tinted over plaster
    // that is fully tinted, exactly where the paint reveals it.
    let l1 = this._correct(mat, 'cc1', c1.rgb, blend.cc1, blend.avg1);
    let l2 = this._correct(mat, 'cc2', c2.rgb, blend.cc2, blend.avg2);
    if (blend.tint1) l1 = l1.mul(this._param(mat, 'layerTint1', new THREE.Vector3(...blend.tint1), 'vec3'));
    if (blend.tint2) l2 = l2.mul(this._param(mat, 'layerTint2', new THREE.Vector3(...blend.tint2), 'vec3'));
    // F_FANCY_BLENDING 2+: a tinted band along the transition, on layer 1
    // (VRF ApplyLayerBorder), centred where the paint crosses the threshold.
    if (modTex && blend.border) {
      const b = blend.border;
      const bb = clamp(paint.add(this._param(mat, 'borderOff', b.offset, 'float')), 0, 1);
      const bs = this._param(mat, 'borderSoft', b.soft, 'float');
      const edge = smoothstep(max(modTex.r.sub(bs), 0), min(modTex.r.add(bs), 1), bb);
      const amount = float(1).sub(abs(edge.mul(2).sub(1))).mul(this._param(mat, 'borderStrength', b.strength, 'float'));
      l1 = l1.mul(mix(vec3(1), this._param(mat, 'borderTint', new THREE.Vector3(...b.tint), 'vec3'), amount));
    }
    const et = blend.envTint;
    if (et) {
      const tint = vertexColor().gba;
      l1 = this._envTintLayer(mat, 'et1', l1, tint, et.l1, blend.mask1 ? this._slot(mat, 'tintMask', blend.mask1, uv0).r : null, et.amount);
      l2 = this._envTintLayer(mat, 'et2', l2, tint, et.l2, blend.mask2 ? this._slot(mat, 'blendTintMask', blend.mask2, uv2).r : null, et.amount);
    }
    const rgb = mix(l1, l2, w);
    // Keep the material's own colour factor and layer 1's alpha for cut-outs.
    mat.colorNode = vec4(rgb.mul(materialReference('color', 'color')), c1.a);
    // For a non-environment blend with a dedicated tint mask, _wireTintMask
    // still runs after this and needs the same weight and layer-2 UV.
    mat._cs3dBlend = { w, uv2 };
    if (normal1 || blend.normal) {
      const n1 = normal1 ? this._slot(mat, 'normal', normal1, uv0) : vec4(0.5, 0.5, 1, 1);
      const n2 = blend.normal ? this._slot(mat, 'blendNormal', blend.normal, uv2) : n1;
      const mixed = mix(n1, n2, w);
      mat.normalNode = normalMap(mixed);
      // The raw texel too, for the directional lightmap (setupLightMap).
      mat._cs3dBlend.normalTS = mixed;
    }
  }

  dispose() {
    this.aborted = true;
    for (const t of this.textures) t?.dispose();
    this.lightmap?.texture.dispose();
    this.sun.mask?.dispose();
    this.directional?.dispose();
    for (const m of this.interim.values()) m.dispose();
    if (this.simple) {
      for (const [id, m] of this.simple) {
        if (m !== this.final.get(id)) m.dispose();
      }
    }
    for (const m of this.final.values()) m.dispose();
    if (this.flat) for (const m of this.flat.values()) m.dispose();
  }
}
