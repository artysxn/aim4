// ---------------------------------------------------------------------------
// src/cs3d/grade.js
// The colour grade on the way to the screen.
//
// CS2 does not put linear light on your monitor: a post-processing volume
// auto-exposes the scene, runs it through a filmic curve with real contrast in
// it, and applies the map's colour LUT. Khronos PBR Neutral on its own — which
// is what this renderer had — is the opposite of that. It is designed to leave
// colours alone, so it is almost linear up to 0.8 and then desaturates as it
// rolls off. The result is a picture that is flat in the midtones and washed
// in the highlights at the same time: shadows without weight, skies without
// colour.
//
// So: an S-curve about middle grey and a small saturation lift, then Neutral's
// highlight compression on top of that. It is applied inside the tone mapping
// function three already calls per pixel, so it costs no extra pass and no
// extra render target.
//
// `?contrast=`, `?saturation=` and `?lift=` override the constants, so the
// grade can be dialled in against the game without an edit-rebuild cycle.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { Fn, clamp, float, luminance, max, min, mix, pow, step, texture3D, uniform, vec3 } from 'three/webgpu';

/** The exact sRGB curves, per channel, for a vec3 node in 0..1. */
const linearToSrgb = (c) => mix(pow(max(c, vec3(0)), vec3(1 / 2.4)).mul(1.055).sub(0.055), c.mul(12.92), step(c, vec3(0.0031308)));
const srgbToLinear = (d) => mix(pow(max(d, vec3(0)).add(0.055).div(1.055), vec3(2.4)), d.div(12.92), step(d, vec3(0.04045)));

/**
 * The map's colour-correction volume as a 3D texture.
 *
 * The pack ships it as raw RGBA bytes rather than an image precisely so it can
 * go straight to the GPU: it is a lookup table, and any image codec between
 * here and there is a chance to reinterpret values that must survive exactly.
 * @param {ArrayBuffer} bytes
 * @param {number} dim
 */
export function makeLut(bytes, dim) {
  const tex = new THREE.Data3DTexture(new Uint8Array(bytes), dim, dim, dim);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * The game's own picture pipeline, as Source 2 runs it (ValveResourceFormat's
 * renderer carries it step for step: post_processing.frag, PostProcessRenderer):
 *
 *   linear scene × exposure × 2^exposureBias × 2.8, clamped at the white point
 *   (2^m_flWhitePoint, in stops), through the post volume's rational filmic
 *   curve, divided by the curve at the white point, then sRGB.
 *
 * Four of the seven maps ship the usual filmic shoulder and toe (0.15, 0.5,
 * 0.1, 0.2, 0.02, 0.3) with a white point of 4 stops; Dust 2, Mirage and Nuke
 * ship a shoulder of 0, which leaves a straight line through the origin that
 * clips at the white point. One Neutral curve tuned on Dust 2 drew all seven,
 * which is why the filmic maps (Ancient, Anubis, Inferno, Cache) never looked
 * like themselves: wrong toe, wrong shoulder, wrong exposure.
 *
 * On by default; `?cs2look=0` brings back the hand-tuned curve for comparison.
 */
export const CS2_LOOK = (() => {
  try {
    return new URLSearchParams(globalThis.location?.search || '').get('cs2look') !== '0';
  } catch {
    return true;
  }
})();

/** Source 2's pre-tonemap scale (PostProcessRenderer PreTonemapScale). */
const PRE_TONEMAP_SCALE = 2.8;
/** Source 2's default post volume, for a pack that has none. */
const DEFAULT_TONEMAP = { exposureBias: 0, shoulderStrength: 0.15, linearStrength: 0.5, linearAngle: 0.1, toeStrength: 0.2, toeNum: 0.02, toeDenom: 0.3, whitePoint: 4 };

/**
 * The curve's numbers, one set per page: a page shows one map at a time, and
 * MapLighting writes them for the map it lights (setTonemap) before anything
 * draws. Uniforms, so a map change is a write and not a rebuild of every
 * material's tone mapping.
 */
const curve = {
  pre: uniform(PRE_TONEMAP_SCALE),
  white: uniform(16),
  a: uniform(0.15),
  /** The numerator's linear term with the toe's constant folded out: B·(C - E/F). */
  lin: uniform(0.5 * (0.1 - 0.02 / 0.3)),
  /** A·(1 - E/F). */
  quad: uniform(0.15 * (1 - 0.02 / 0.3)),
  b: uniform(0.5),
  df: uniform(0.2 * 0.3),
  scale: uniform(1)
};

/**
 * The rational filmic curve, written so its constant cancels exactly:
 * (x(Ax + CB) + DE) / (x(Ax + B) + DF) - E/F equals
 * x(A(1 - E/F)x + B(C - E/F)) / (x(Ax + B) + DF). The maps with no shoulder
 * set A = 0 and E/F = 1, and the subtraction form loses most of its digits on
 * dark pixels there.
 */
function filmic(x, t) {
  const ef = t.toeNum / t.toeDenom;
  return (x * (t.shoulderStrength * (1 - ef) * x + t.linearStrength * (t.linearAngle - ef))) / (x * (t.shoulderStrength * x + t.linearStrength) + t.toeStrength * t.toeDenom);
}

/**
 * Point the curve at a map's post volume (manifest.post.tonemap).
 * @param {object} [tonemap]
 */
export function setTonemap(tonemap) {
  const t = { ...DEFAULT_TONEMAP, ...(tonemap || {}) };
  const ef = t.toeNum / t.toeDenom;
  const white = Math.pow(2, t.whitePoint);
  const atWhite = filmic(white, t);
  curve.pre.value = PRE_TONEMAP_SCALE * Math.pow(2, t.exposureBias || 0);
  curve.white.value = white;
  curve.a.value = t.shoulderStrength;
  curve.quad.value = t.shoulderStrength * (1 - ef);
  curve.lin.value = t.linearStrength * (t.linearAngle - ef);
  curve.b.value = t.linearStrength;
  curve.df.value = t.toeStrength * t.toeDenom;
  curve.scale.value = Math.abs(atWhite) > 1e-12 ? 1 / atWhite : 1;
}

/** Scene-linear value that stays put under the curve (18% grey, scene-referred). */
const PIVOT = 0.18;
/** >1 steepens the S. CS2's curve is around here; past ~1.2 shadows block up. */
const CONTRAST = 1.12;
/** Neutral desaturates as it compresses; this puts most of that back. */
const SATURATION = 1.14;
/** Black lift, in scene-linear units. Small: CS2's shadows are not milky. */
const LIFT = 0.004;
/** Linear gain before the curve. 1 = the renderer's own exposure, untouched. */
const BRIGHTNESS = 1;
/** Extra saturation, weighted toward pixels that are already close to grey. */
const VIBRANCE = 0;

const num = (v, d) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

/**
 * The display gamma CS2 finishes with (`r_fullscreen_gamma`, the Brightness
 * setting): after the tone curve and the sRGB encode, every channel is raised
 * to gamma / 2.2 (VRF post_processing.frag). 2.2 leaves the picture alone.
 *
 * 2.86 is measured, not read: against the user's CS2 screenshots at seven
 * spots, the authored exposure and tone curve alone left every map's shade
 * and mid-tones 25-45% too bright while the skies already matched, and Dust 2
 * held d^1.29 from its darkest band to its brightest. A per-channel power is
 * also what the "needs 1.3x saturation" reading was: it darkens the low
 * channels of a colour more than the high one. Fitting exposure and this
 * power together gave 1.2-1.33 on five maps; 1.3 x 2.2 with the authored
 * exposures leaves Dust 2 and Mirage within 7%.
 *
 * `?gamma=2.2` turns it off.
 */
const DISPLAY_GAMMA = 2.86;

/**
 * Register the graded tone mapping on a renderer and select it.
 *
 * Wraps three's own Neutral curve rather than reimplementing it: the library
 * hands back the registered TSL function, so the highlight rolloff stays
 * exactly the one three ships and only the grade in front of it is ours.
 *
 * When the map ships its own colour-correction LUT (`post_processing_volume` →
 * a .vpost in pak01, 32³ RGBA), that LUT *is* the map's look and the S-curve
 * below stops being a stand-in for it and starts double-grading. So with a LUT
 * present the contrast/saturation/lift default to neutral and the curve becomes
 * plain Neutral → LUT, which is the order Source 2 applies them in.
 *
 * The maps' own filmic parameters are read but not used as a curve: every one
 * measured so far sets `m_flShoulderStrength = 0`, which makes Hable's
 * expression evaluate negative across the whole range (Dust 2 and Nuke both).
 * They disable the filmic curve and let the LUT carry it.
 *
 * Every knob is a uniform, not a constant, so the grade panel can move them
 * while the map is running: baking them in would recompile every material in
 * the world on each drag.
 *
 * @param {THREE.WebGPURenderer} renderer  already `init()`ed
 * @param {URLSearchParams} [params]
 * @param {{lut: THREE.Data3DTexture, dim: number}} [post]  the map's grade
 * @returns {object|null} the live knobs, or null when the curve is not in use
 */
export function installGrade(renderer, params, post) {
  const library = renderer?.nodes?.library;
  const neutral = library?.getToneMappingFunction?.(THREE.NeutralToneMapping);
  if (!neutral || library.toneMappingNodes?.has(THREE.CustomToneMapping)) return null;
  const lut = post?.lut || null;
  const dim = post?.dim || 0;

  // The S-curve stays even when the map ships a LUT. That looked like
  // double-grading until the LUTs were measured against an identity volume:
  // Nuke's deviates by 12.4/255 on average and Dust 2's by 6.3, neither shifts
  // a hue, and pure red and pure blue come back unchanged. They are near
  // neutral, so they are not the map's look — the contrast and saturation are
  // still ours to supply, and dropping them only made the picture flatter.
  const knobs = {
    brightness: uniform(Math.max(0, num(params?.get('brightness'), BRIGHTNESS))),
    contrast: uniform(Math.max(0.1, num(params?.get('contrast'), CS2_LOOK ? 1 : CONTRAST))),
    saturation: uniform(Math.max(0, num(params?.get('saturation'), CS2_LOOK ? 1 : SATURATION))),
    vibrance: uniform(num(params?.get('vibrance'), CS2_LOOK ? 0 : VIBRANCE)),
    lift: uniform(Math.max(0, num(params?.get('lift'), CS2_LOOK ? 0 : LIFT))),
    gamma: uniform(Math.min(4, Math.max(1, num(params?.get('gamma'), CS2_LOOK ? DISPLAY_GAMMA : 2.2))))
  };
  const { brightness, contrast, saturation, vibrance, lift, gamma } = knobs;
  const pivot = float(PIVOT);

  const graded = Fn(([color, exposure]) => {
    const c = color.mul(exposure).mul(brightness).add(lift);
    // Contrast as a power about the pivot, driven by luminance and applied as
    // a ratio, so it steepens the tone curve without dragging hues around the
    // way a per-channel power does.
    const l = max(luminance(c), float(1e-5));
    const shaped = pow(l.div(pivot), contrast).mul(pivot);
    const contrasted = c.mul(shaped.div(l));
    // Saturation about the *new* luminance, so the lift does not grey it out.
    // Vibrance rides on top of it but weighted by how grey the pixel already
    // is, so it lifts dull concrete and haze without pushing the reds and the
    // hazard stripes — which are already saturated — into clipping.
    const l2 = luminance(contrasted);
    const chroma = clamp(max(max(contrasted.r, contrasted.g), contrasted.b).sub(min(min(contrasted.r, contrasted.g), contrasted.b)), 0, 1);
    const saturated = mix(vec3(l2), contrasted, saturation.add(vibrance.mul(chroma.oneMinus())));
    let mapped;
    if (CS2_LOOK) {
      // The game's curve (see CS2_LOOK). The knobs above stay live for the
      // grade panel but default to doing nothing in this mode.
      const x = min(max(saturated, vec3(0)).mul(curve.pre), vec3(curve.white));
      const num = x.mul(x.mul(curve.quad).add(curve.lin));
      const den = x.mul(x.mul(curve.a).add(curve.b)).add(curve.df);
      mapped = clamp(num.div(den).mul(curve.scale), 0, 1);
      // The Brightness setting (DISPLAY_GAMMA), on the encoded value as the
      // game applies it, then back to linear for three's own sRGB encode.
      mapped = srgbToLinear(pow(linearToSrgb(mapped), vec3(gamma.div(2.2))));
    } else {
      // Exposure is already applied; hand Neutral a factor of 1.
      mapped = neutral(max(saturated, vec3(0)), float(1));
    }
    if (!lut) return mapped;
    // The LUT is a lookup, so it has to be sampled at texel centres: a 32³
    // volume addressed 0..1 would read half a texel off at both ends and skew
    // every colour slightly toward the edge entries.
    const s = float((dim - 1) / dim);
    const o = float(1 / (2 * dim));
    return texture3D(lut, clamp(mapped, 0, 1).mul(s).add(o)).rgb;
  }).setLayout({
    name: 'cs3dGrade',
    type: 'vec3',
    inputs: [
      { name: 'color', type: 'vec3' },
      { name: 'exposure', type: 'float' }
    ]
  });

  library.addToneMapping(graded, THREE.CustomToneMapping);
  renderer.toneMapping = THREE.CustomToneMapping;
  return knobs;
}
