// ---------------------------------------------------------------------------
// src/cs3d/look.js
// The explorer's picture: colour grade, bloom, default light knobs, and the
// two-pass sky/world draw. The timeline 3D view and /<map> both go through
// this so a demo cannot drift from the map that already looks right.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { packFetch } from './packFetch.js';
import { bloom, float, mix, output, renderOutput, screenUV, smoothstep, texture, vec4 } from 'three/webgpu';
import { CS2_LOOK, installGrade, makeLut } from './grade.js';
import { mapBloomParams, mapBloomSky } from './lookBloom.js';
import { markStaticUniformsDirty, patchBloomClears } from './threePatches.js';
import { createFastBloom, SKY_ALPHA_FULL, SKY_ALPHA_NONE } from './fastBloom.js';
import { BODY_SUN_SPECULAR } from './playerModels.js';
import { captureWaterProbes } from './water.js';

export { mapBloomParams };

/**
 * The knobs' starting values. In the game's own pipeline (grade.js CS2_LOOK)
 * every one of them is "as the map authored it": the sun and the bounce are
 * multipliers over light_environment and the bake, and the grade does nothing
 * on top of the map's tone curve. The other set is the hand-tuned look that
 * stood in for that pipeline (`?cs2look=0`).
 */
export const LOOK_DEFAULTS = CS2_LOOK
  ? { sun: 1, spec: 1, bake: 1, sky: 0.1, brightness: 1, contrast: 1, saturation: 1, vibrance: 0, lift: 0 }
  : {
      sun: 5,
      /** The sun's highlight on world surfaces, × the physical amount (materials.js SunLobeLightingModel). */
      spec: 1,
      bake: 0.9,
      sky: 0.1,
      brightness: 1,
      contrast: 1.12,
      saturation: 1.14,
      vibrance: 0.1,
      lift: 0.004
    };

/** Per-map overrides of the hand-tuned look; the game's pipeline needs none. */
export const MAP_LOOK = CS2_LOOK ? {} : { anubis: { bake: 2 } };

export async function loadPostLut(pack, manifest) {
  // The map LUTs are deliberately not applied.
  return null;
  // eslint-disable-next-line no-unreachable
  if (!manifest.post?.lut || !manifest.post.lutDim) return null;
  try {
    const res = await packFetch(`${pack.base}/${manifest.post.lut}${pack.v}`);
    if (!res.ok) return null;
    return { lut: makeLut(await res.arrayBuffer(), manifest.post.lutDim), dim: manifest.post.lutDim };
  } catch (e) {
    console.warn('cs3d: colour grade failed to load', e);
    return null;
  }
}

export function installMapGrade(renderer, params, post) {
  return installGrade(renderer, params, post);
}

/** The knobs that are lights (applied to the scene) rather than grade (uniforms). */
export const LIGHT_KEYS = new Set(['sun', 'spec', 'bake', 'sky']);

/**
 * The look, as one object both entry points drive — the explorer's grade
 * panel and the timeline's 3D view — so the two can never render a map
 * differently. Same knobs, same semantics, same order of application.
 *
 * The semantics are the explorer's, exactly as it has always applied them,
 * because that is the picture the maps were dialled against:
 *
 *   sun    ABSOLUTE intensity, written to both the world's analytic sun (the
 *          lightmapped materials' uniform) and the props' DirectionalLight.
 *          The map's own `MapLighting.sunIntensity` (brightness × SUN_BOOST)
 *          is only the value they start at; the look replaces it. The panel
 *          labels this "sun ×" and its slider ends at 5 — as a multiplier
 *          over sunIntensity (~60 on Nuke) 5 would be 300, a white-out, and
 *          that is precisely the bug an earlier "faithful" reading produced.
 *   spec   a MULTIPLIER on the sun's highlight over lit world surfaces, 1 =
 *          the physical amount for that sun.
 *   sky    ABSOLUTE `scene.environmentIntensity`; likewise replaces the value
 *          MapLighting works out (and works out again when the real skybox
 *          lands — hence `apply('sky')` after loadSkybox).
 *   bake   a MULTIPLIER over the material library's own lightmap intensity,
 *          cached the first time the library exists.
 *   brightness / contrast / saturation / vibrance / lift
 *          the grade uniforms (installGrade), written straight through.
 *
 * `set` before the pack or the lighting exist is fine: the value is kept and
 * `applyAll()` after `pack.load()` writes everything that has something to
 * land on. Same as the explorer's setupGradePanel-then-reapplyLight dance.
 */
export function createLook({ scene, getPack, getLighting, slug, knobs = null }) {
  const values = { ...LOOK_DEFAULTS, ...(MAP_LOOK[slug] || {}) };
  let bakeBase = null;
  let bakeLib = null;

  function apply(key) {
    const v = values[key];
    if (v === undefined) return;
    // `sky` lands on scene.environmentIntensity, which the map's materials read
    // through a reference rather than a uniform; tell the static batches.
    markStaticUniformsDirty();
    const pack = getPack?.();
    const lighting = getLighting?.();
    const mats = pack?.materials;
    if (key === 'sun') {
      // The game's pipeline: a multiplier over the map's own sun (MapLighting
      // sunIntensity, light_environment brightness × π). Hand-tuned: absolute.
      const s = CS2_LOOK ? (lighting?.sunIntensity ?? 0) * v : v;
      if (CS2_LOOK && !lighting) return;
      if (mats?.sun) mats.sun.intensity.value = s;
      if (lighting?.sun) lighting.sun.intensity = s;
    } else if (key === 'spec') {
      if (mats?.sun?.specular) mats.sun.specular.value = v;
      // Bodies and what they hold take the same scale (playerModels.js).
      BODY_SUN_SPECULAR.value = v;
    } else if (key === 'bake') {
      if (!mats?.lightmapIntensity) return;
      // A new library (re-pack, re-mount) starts from its own value again.
      if (bakeLib !== mats) {
        bakeLib = mats;
        bakeBase = mats.lightmapIntensity.value;
      }
      mats.lightmapIntensity.value = bakeBase * v;
    } else if (key === 'sky') {
      if (scene) scene.environmentIntensity = v;
    } else if (knobs?.[key]) {
      knobs[key].value = v;
    }
  }

  return {
    values,
    /** The grade uniforms, once installGrade has made them. */
    setKnobs(k) {
      knobs = k;
    },
    /** Change one knob and apply it (no-op on targets that do not exist yet). */
    set(key, value) {
      values[key] = value;
      apply(key);
    },
    apply,
    /** Everything, in one order: lights first, then the grade. */
    applyAll() {
      for (const k of LIGHT_KEYS) apply(k);
      for (const k of Object.keys(values)) if (!LIGHT_KEYS.has(k)) apply(k);
    }
  };
}

/**
 * Effects bloom: the glow on fire and on a blast.
 *
 * Separate from the map's own bloom on purpose, because the map's is not up to
 * the job. Its strength comes out of the post-processing volume and describes a
 * SCREEN blend in CS2's compositor, not an add in three's; on Nuke it is 0.0112,
 * which is nothing, and a molotov drawn through it does not glow at all. The
 * threshold here is well above anything the world reaches in linear HDR — the
 * scene renders unmapped into the target, so ordinary lit surfaces sit under 1
 * and only the sun's disc and the effects' deliberate overbright go past 3 —
 * and nadeEffects writes fire and the HE flash far above it.
 *
 * `?fxbloom=` scales it, `?fxbloom=0` turns it off.
 */
const FX_BLOOM = { strength: 0.85, radius: 0.8, threshold: 3, sky: 0 };

/**
 * What the sky writes into the scene target's alpha while a bloom pass owns
 * that target, so the blooms can tell it from the world. Cache authors its
 * sky at 4× and the bright clouds sit far over FX_BLOOM's threshold: the
 * effects bloom spread them into a white glare over half the screen, which
 * CS2 does not have. World materials write 0..1 there (the ambient share,
 * ambientOcclusion.js) and three clamps a material's normal output at zero,
 * so a negative value is the sky's alone; the sky's material gets it through
 * `outputNode`, which is applied after that clamp. look.js's composite puts
 * alpha back to 1 before anything reaches the canvas.
 */
export const SKY_ALPHA = -2;

/**
 * Give three's background mesh the sky mark. The mesh exists only after a
 * frame with a background has been drawn, so this runs before every sky
 * pass and does its work once per mesh. Only on renderers whose bloom pass
 * resets alpha afterwards (setupBloom marks them): drawn straight to the
 * canvas, a negative alpha would make the sky see-through.
 */
function markSkyAlpha(renderer, scene) {
  const want = !!renderer._cs3dSkyAlpha;
  const mat = renderer._background?.get?.(scene)?.backgroundMesh?.material;
  if (!mat || !!mat._cs3dSkyAlpha === want) return;
  mat.outputNode = want ? vec4(output.rgb, SKY_ALPHA) : null;
  mat._cs3dSkyAlpha = want;
  mat.needsUpdate = true;
}

/**
 * three's PostProcessing with a material and a quad of its own. three keeps one of each at module level, shared
 * by every renderer on the page, so a second 3D view (a clip being made off screen) overwrote the first one's
 * final shader, and the first went black on a pipeline built from the other's nodes.
 */
class OwnPostProcessing {
  constructor(renderer, outputNode) {
    this.renderer = renderer;
    this.outputNode = outputNode;
    this.needsUpdate = true;
    this.material = new THREE.NodeMaterial();
    this.material.name = 'PostProcessing';
    this.quad = new THREE.QuadMesh(this.material);
  }

  update() {
    if (!this.needsUpdate) return;
    this.material.fragmentNode = renderOutput(this.outputNode, this.renderer.toneMapping, this.renderer.outputColorSpace);
    this.material.needsUpdate = true;
    this.needsUpdate = false;
  }

  render() {
    this.update();
    const { renderer } = this;
    const { toneMapping, outputColorSpace } = renderer;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.quad.render(renderer);
    renderer.toneMapping = toneMapping;
    renderer.outputColorSpace = outputColorSpace;
  }
}

/**
 * The map's bloom, without giving up the two-pass depth clear.
 * Same contract as the explorer: HDR target, then composite.
 * Strength/threshold mapping lives in lookBloom.js (CS2 LDR add vs compute).
 */
export function setupBloom(renderer, manifest, params = new URLSearchParams()) {
  const b = manifest.post?.bloom;
  const { strength, radius, threshold } = mapBloomParams(b);
  const mapSky = mapBloomSky(b);
  // Set again below once there is a composite to put alpha back.
  renderer._cs3dSkyAlpha = false;
  const fxRaw = params.get?.('fxbloom');
  const fxScale = fxRaw === null || fxRaw === undefined || fxRaw === '' ? 1 : Math.max(0, Number(fxRaw) || 0);
  const bloomOff = params.get?.('bloom') === '0';
  const mapStrength = strength;
  const fxStrength = FX_BLOOM.strength * fxScale;
  // Nothing to composite with every term at zero. Without this pass there is
  // no scene target, so the volumetric smoke (smokeVolumes.js) falls back to
  // its cards: `target` and `depthTexture` are what it asks for.
  const noop = {
    target: null,
    depthTexture: null,
    render: (draw) => draw(),
    renderScene: (draw) => draw(),
    resize() {},
    enabled: false,
    setActive() {},
    get active() {
      return false;
    }
  };
  if (!(mapStrength > 0) && !(fxStrength > 0)) return noop;
  // The bloom's redundant clear passes go (threePatches.js); same pixels.
  patchBloomClears(THREE.BloomNode);
  let sceneRT = null;
  let composite = null;
  let bloomOut = null;
  let copyOut = null;
  /** Both blooms in one command encoder (fastBloom.js); null on WebGL, where three's nodes do it. */
  let fast = null;
  try {
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    sceneRT = new THREE.RenderTarget(Math.max(1, size.x), Math.max(1, size.y), {
      type: THREE.HalfFloatType,
      depthBuffer: true,
      samples: renderer.samples
    });
    // A depth the volumetric smoke can READ, so its march stops at the wall
    // in front of it without drawing the map a second time. Only without
    // MSAA: a multisampled depth cannot be sampled here (three r169), and
    // the smoke falls back to cards when this is null.
    if (!renderer.samples) {
      sceneRT.depthTexture = new THREE.DepthTexture(Math.max(1, size.x), Math.max(1, size.y));
    }
    const src = texture(sceneRT.texture, screenUV);
    // Alpha 1 to the canvas whatever the scene target holds: its alpha carries
    // the materials' ambient share for the occlusion pass (ambientOcclusion.js),
    // and the canvas is a premultiplied surface the page shows through.
    const opaque = (n) => vec4(n.rgb, 1);
    copyOut = opaque(src);
    bloomOut = src;
    if (params.get?.('fastbloom') !== '0') {
      fast = createFastBloom(renderer, THREE, {
        a: { strength: mapStrength > 0 ? mapStrength : 0, radius, threshold, sky: mapSky },
        b: { strength: fxStrength > 0 ? fxStrength : 0, radius: FX_BLOOM.radius, threshold: FX_BLOOM.threshold, sky: FX_BLOOM.sky }
      });
    }
    if (fast) {
      bloomOut = bloomOut.add(texture(fast.texture, screenUV));
    } else {
      // three's bloom nodes, fed the scene with the sky weighted down the
      // same way fastBloom's high pass does it.
      const sky = float(1).sub(smoothstep(SKY_ALPHA_FULL, SKY_ALPHA_NONE, src.a));
      const fed = (k) => vec4(src.rgb.mul(mix(float(1), float(k), sky)), 1);
      if (mapStrength > 0) bloomOut = bloomOut.add(bloom(fed(mapSky), mapStrength, radius, threshold));
      if (fxStrength > 0) bloomOut = bloomOut.add(bloom(fed(FX_BLOOM.sky), fxStrength, FX_BLOOM.radius, FX_BLOOM.threshold));
    }
    bloomOut = opaque(bloomOut);
    composite = new OwnPostProcessing(renderer, bloomOff ? copyOut : bloomOut);
    composite.update();
    renderer.toneMapping = THREE.NoToneMapping;
    // The composite sets alpha back to 1, so the sky may mark itself.
    renderer._cs3dSkyAlpha = true;
  } catch (e) {
    console.warn('cs3d: bloom unavailable, rendering direct', e);
    sceneRT?.dispose?.();
    fast?.dispose();
    return noop;
  }
  let active = !bloomOff;
  const pass = {
    enabled: true,
    /** The HDR scene target, and its readable depth when there is one. */
    target: sceneRT,
    depthTexture: sceneRT.depthTexture || null,
    get active() {
      return active;
    },
    setActive(on) {
      on = !!on;
      if (on === active) return;
      active = on;
      // Same HDR target and the same NoToneMapping the world materials were
      // built with. Switching renderer.toneMapping recompiles every map
      // material and on WebGPU that invalidates the pass (black screen).
      composite.outputNode = active ? bloomOut : copyOut;
      composite.needsUpdate = true;
    },
    render(draw, stamp) {
      renderer.setRenderTarget(sceneRT);
      draw();
      const t = stamp ? performance.now() : 0;
      if (active && fast) fast.run(sceneRT.texture);
      renderer.setRenderTarget(null);
      composite.render();
      if (stamp) stamp.bloom = active ? performance.now() - t : 0;
    },
    /**
     * The scene into its HDR target and nothing after it: for frames nobody
     * sees (the shader warm-up), which need the scene's pipelines built
     * against this target and have no use for a dozen blur passes.
     */
    renderScene(draw) {
      renderer.setRenderTarget(sceneRT);
      draw();
      renderer.setRenderTarget(null);
    },
    resize() {
      const s = renderer.getDrawingBufferSize(new THREE.Vector2());
      const w = Math.max(1, s.x);
      const h = Math.max(1, s.y);
      // RenderTarget.setSize resizes its colour textures and not the depth
      // texture (r169), so that one is sized by hand before the reallocation.
      if (sceneRT.depthTexture) {
        sceneRT.depthTexture.image.width = w;
        sceneRT.depthTexture.image.height = h;
      }
      sceneRT.setSize(w, h);
    }
  };
  return pass;
}

/**
 * Two passes: 3D skybox, depth clear, then the map.
 * Source draws the sky first and clears depth so the world wins wherever it
 * exists. A single render lets the skybox ground punch through the floor.
 *
 * `twoPass: false` hides the 3D skybox for this frame and draws once, so the
 * equirect / dome is the sky. That is `r_skypass 0`.
 */
export function drawSkyWorld(renderer, scene, camera, pack, lighting, opts = {}) {
  const sky = pack?.sky3d;
  const world = pack?.world;
  const twoPass = opts.twoPass !== false;
  const stamp = opts.stamp;
  markSkyAlpha(renderer, scene);
  const mark = (name, fn) => {
    if (!stamp) return fn();
    const t = performance.now();
    fn();
    stamp[name] = performance.now() - t;
  };
  if (!sky || !world || !twoPass) {
    const skyWas = sky ? sky.visible : null;
    if (sky && !twoPass) sky.visible = false;
    mark('world', () => renderer.render(scene, camera));
    if (stamp) stamp.sky = 0;
    if (sky && skyWas !== null) sky.visible = skyWas;
    return;
  }
  const dome = lighting?.dome || null;
  const shadow = lighting?.sun?.castShadow ? lighting.sun.shadow : null;
  const wantShadow = shadow ? shadow.needsUpdate : false;
  if (shadow) shadow.needsUpdate = false;
  const skyWas = sky.visible;
  const domeWas = dome ? dome.visible : false;
  const worldFog = scene.fogNode;
  const skyFog = lighting?.fog?.skyNode || worldFog;

  world.visible = false;
  scene.fogNode = skyFog;
  mark('sky', () => {
    renderer.render(scene, camera);
    renderer.clearDepth();
  });
  scene.fogNode = worldFog;

  world.visible = true;
  sky.visible = false;
  if (dome) dome.visible = false;
  if (shadow) shadow.needsUpdate = wantShadow;
  // The background already went down in the sky pass; it must not be drawn
  // again over it. It is skipped at draw time rather than by clearing
  // `scene.background`: three drops its background node when the background
  // goes null and makes a new one when it comes back, and a new node is a new
  // shader — the sky's material was rebuilt twice a frame, every frame
  // (185 NodeBuilder runs just while Inferno loaded).
  const outer = renderer.getRenderObjectFunction();
  renderer.setRenderObjectFunction((object, ...rest) => {
    if (object.name === 'Background.mesh') return;
    if (outer) outer(object, ...rest);
    else renderer.renderObject(object, ...rest);
  });
  renderer.autoClear = false;
  try {
    mark('world', () => renderer.render(scene, camera));
  } finally {
    renderer.autoClear = true;
    renderer.setRenderObjectFunction(outer);
  }
  sky.visible = skyWas;
  if (dome) dome.visible = domeWas;
}

/**
 * @param {object} o
 * @param {() => void} [o.overlay]  drawn last, INSIDE the scene pass: the
 *   viewmodel, and anything else that wants its own camera over the world.
 *
 * Inside, not after. With bloom on, `pass.render` draws the world into an HDR
 * target and then composites it to the canvas; a `renderer.render()` issued
 * after that composite does not draw over it, it REPLACES the frame — the map
 * vanishes and only the overlay is left. (Without bloom the same call works,
 * which is why the explorer's viewmodel looked fine on some maps and blacked
 * the screen on the ones whose post-processing volume asks for bloom.) Drawn
 * here it lands in the same target as the world, so it takes the map's tone
 * mapping, grade and bloom with everything else, which is also what it should
 * have been doing all along.
 */
export function createMapRenderer({
  renderer,
  scene,
  getPack,
  getLighting,
  bloom,
  overlay,
  overlayAfter = false,
  afterComposite,
  getTwoPass,
  stamp,
  smoke = null,
  ao = null
}) {
  const fallback = { render: (draw) => draw(), resize() {} };
  let told = false;
  const drawOverlay = () => {
    if (!overlay) return;
    const t = stamp ? performance.now() : 0;
    const drew = overlay();
    if (stamp) stamp.vm = performance.now() - t;
    if (!told) {
      told = true;
      console.log(`cs3d: overlay pass ran ${overlayAfter ? 'AFTER the composite (?vm=after)' : 'inside the scene pass'}${drew === false ? ' — nothing to draw' : ''}`);
    }
  };
  return {
    render(camera) {
      const pass = (typeof bloom === 'function' ? bloom() : bloom) || fallback;
      const occlusion = typeof ao === 'function' ? ao() : ao;
      // The water's reflection probes, once, when the map is all there.
      const pack = getPack();
      if (pack?.materials?.waterProbes && !pack.materials.waterProbesDone) {
        const lighting = getLighting();
        captureWaterProbes(renderer, camera, pack, lighting, (cam) => drawSkyWorld(renderer, scene, cam, pack, lighting));
      }
      pass.render(() => {
        // Ambient occlusion: over the world, under everything drawn after it
        // (ambientOcclusion.js). It is told before the world is drawn, because
        // the world's materials leave it what it needs in the target's alpha.
        occlusion?.begin();
        drawSkyWorld(renderer, scene, camera, getPack(), getLighting(), {
          twoPass: getTwoPass ? getTwoPass() : true,
          stamp
        });
        if (occlusion?.enabled) {
          const t = stamp ? performance.now() : 0;
          occlusion.render(camera);
          if (stamp) stamp.ao = performance.now() - t;
        } else if (stamp) stamp.ao = 0;
        // The volumetric smoke: after the world (it reads the world's depth),
        // before the overlay (the gun is in front of it).
        if (smoke) {
          const t = stamp ? performance.now() : 0;
          smoke.render(camera);
          if (stamp) stamp.smoke = performance.now() - t;
        }
        if (!overlayAfter) drawOverlay();
      }, stamp);
      // `?vm=after` puts it back where it was before the bloom fix: on the
      // canvas, after the composite. That path draws the viewmodel and wipes
      // the map, so it is a diagnostic and not a mode — if the gun appears
      // here and not inside the pass, the depth clear inside the HDR target is
      // what to look at next.
      if (overlayAfter) drawOverlay();
      afterComposite?.(camera);
    },
    /**
     * A frame for the shader warm-up: the sky and world passes into the same
     * target a real frame draws them into (so the pipelines built are the
     * ones it will use), without the composite, the bloom chain or the
     * overlay. A full frame here was ~20 GPU passes and several submits;
     * a map's warm-up draws a few hundred of them, and that queue was still
     * draining a second after the CPU had finished loading.
     */
    warm(camera) {
      const pass = (typeof bloom === 'function' ? bloom() : bloom) || fallback;
      const draw = () =>
        drawSkyWorld(renderer, scene, camera, getPack(), getLighting(), { twoPass: getTwoPass ? getTwoPass() : true });
      if (pass.renderScene) pass.renderScene(draw);
      else pass.render(draw);
    },
    resize() {
      const pass = (typeof bloom === 'function' ? bloom() : bloom) || fallback;
      pass.resize();
      smoke?.resize();
      (typeof ao === 'function' ? ao() : ao)?.resize();
    }
  };
}
