/**
 * Water: `csgo_water_fancy`, as much of it as one draw can carry.
 *
 * The pack used to hand water over as a translucent sheet in the vmat's fog
 * colour. On Anubis that colour is sand (0.56, 0.46, 0.37), so the canal and
 * the coast drew as sand at half opacity over the sand under them, which is to
 * say they disappeared. In the game the same water is a clear, rippling,
 * sky-blue surface over a turquoise shallows. What makes that:
 *
 *   - What is under the water, seen through it. The frame as drawn so far is
 *     copied before the water draws (the colour and the depth), so the shader
 *     knows what lies under each pixel and how much water the eye looks
 *     through to reach it.
 *   - The decay colour (g_vWaterDecayColor). Light loses red first through the
 *     water and the bed turns cyan with depth; deep enough, the water's own
 *     body colour (the same hue, lit by the sun and the sky) is all there is.
 *   - The sky, reflected, rising toward grazing as the vmat's Fresnel exponent
 *     and reflectance say. Read straight from the map's own skybox, so the
 *     clouds are in it.
 *   - Ripples: g_tWavesNormalHeight swept across the surface at the vmat's
 *     scale, speed and direction, a few octaves deep, bending the reflection,
 *     the refraction and the sun's glints.
 *
 * Not here: screen-space reflections of the scenery (posts, walls), caustics,
 * foam, debris, interaction ripples, and the underwater view.
 *
 * Needs the HDR scene target (look.js setupBloom) and its depth: sampleable,
 * or with MSAA resolved from sample 0. Without it, or on the WebGL backend,
 * the same shader draws deep water (body colour + sky) and copies nothing.
 */
import * as THREE from 'three/webgpu';
import {
  Fn,
  cameraFar,
  cameraNear,
  cameraPosition,
  clamp,
  cubeTexture,
  dot,
  equirectUV,
  exp,
  float,
  ivec2,
  length,
  max,
  mix,
  normalize,
  perspectiveDepthToViewZ,
  positionView,
  positionWorld,
  pow,
  reflect,
  screenUV,
  texture,
  textureLoad,
  uniform,
  vec2,
  vec3,
  vec4
} from 'three/webgpu';
import { copyMultisampledDepth } from './threePatches.js';

const half = (v) => THREE.DataUtils.toHalfFloat(v);

/** Stand-in for the skybox until it loads, as the same texture type (half float) so the binding never changes shape. */
function placeholderSky() {
  const t = new THREE.DataTexture(new Uint16Array([half(0.55), half(0.68), half(0.85), half(1)]), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
  t.mapping = THREE.EquirectangularReflectionMapping;
  t.needsUpdate = true;
  return t;
}

/**
 * What the water reflects and is lit by, set by the lighting (sky.js): one map
 * at a time, so module-wide.
 */
export const WATER_ENV = {
  /** The skybox, equirect, as the background draws it. */
  sky: texture(placeholderSky()),
  /** The background's own intensity, so the reflected sky matches the sky. */
  skyGain: uniform(1),
  /** A white surface's radiance in the shade: the bake's mean (sky.js skyAmbient). */
  ambient: uniform(new THREE.Color(0.3, 0.3, 0.3)),
  /**
   * The sky dome's mean radiance, as drawn. What lights the water's body: it
   * is the blue of open water, where the bake's warm mean made it glow cyan.
   */
  skyLight: uniform(new THREE.Color(0.35, 0.5, 0.7)),
  /** Live-tunable versions of the constants below (and `?wtune` checks). */
  tune: {
    bodyAlbedo: uniform(2),
    tintDepth: uniform(400),
    bodyDepth: uniform(1500),
    reflect: uniform(1),
    waveTile: uniform(1.4),
    waveSlope: uniform(0.5),
    waveFade: uniform(2500)
  }
};
globalThis.__cs3dWater = WATER_ENV;

/** Point the reflection at a newly loaded skybox. */
export function setWaterSky(tex, gain, mean) {
  if (tex) WATER_ENV.sky.value = tex;
  if (Number.isFinite(gain)) WATER_ENV.skyGain.value = gain;
  if (mean) WATER_ENV.skyLight.value.setRGB(mean[0], mean[1], mean[2]).multiplyScalar(Number.isFinite(gain) ? gain : 1);
}

/** Deepest the shader believes: the far side of a horizon with no floor. */
const MAX_PATH = 4000;
/** World units per tile of the first wave octave, per unit of g_vWaveScale. */
const WAVE_TILE = 6;

/**
 * The copy of the frame the water draws over: colour and depth, once per
 * render call that draws water, shared by every water surface.
 */
class WaterGrabNode extends THREE.Node {
  constructor(colorTex, depthTex, ok, size) {
    super('float');
    this.colorTex = colorTex;
    this.depthTex = depthTex;
    this.ok = ok;
    this.size = size;
    this.updateBeforeType = THREE.NodeUpdateType.RENDER;
  }

  updateBefore(frame) {
    const renderer = frame.renderer;
    const rt = renderer.getRenderTarget();
    // Only the HDR scene target can be copied from: same format as the copy,
    // and a depth to copy: its own sampleable one, or with MSAA the
    // multisampled one, resolved (threePatches.js copyMultisampledDepth).
    // Anything else draws deep water: with MSAA on, that was every map's
    // water, a flat opaque body colour (Ancient's green).
    const msaa = !!rt?.samples;
    const fine = !!rt && rt.texture?.type === THREE.HalfFloatType && (msaa || !!rt.depthTexture);
    if (!fine) {
      this.ok.value = 0;
      return;
    }
    const w = rt.width;
    const h = rt.height;
    for (const t of [this.colorTex, this.depthTex]) {
      if (t.image.width !== w || t.image.height !== h) {
        t.image.width = w;
        t.image.height = h;
        t.needsUpdate = true;
      }
    }
    // The colour first: with MSAA the copy ends the pass, which resolves it.
    renderer.copyFramebufferToTexture(this.colorTex);
    const deep = msaa ? !copyMultisampledDepth(renderer, this.depthTex) : (renderer.copyFramebufferToTexture(this.depthTex), false);
    this.ok.value = deep ? 0 : 1;
    this.size.value.set(w, h);
  }

  generate() {
    return '0.0';
  }
}

let shared = null;
function grab() {
  if (shared) return shared;
  // Both start at 1x1: the water material binds them even when no copy is
  // made (MSAA, other targets), and a texture with no size cannot be created
  // on the GPU. updateBefore grows them to the target on the first copy.
  const colorTex = new THREE.FramebufferTexture(1, 1);
  colorTex.type = THREE.HalfFloatType;
  colorTex.minFilter = THREE.LinearFilter;
  colorTex.magFilter = THREE.LinearFilter;
  colorTex.generateMipmaps = false;
  const depthTex = new THREE.DepthTexture(1, 1);
  const ok = uniform(0);
  const size = uniform(new THREE.Vector2(1, 1));
  shared = { colorTex, depthTex, ok, size, node: new WaterGrabNode(colorTex, depthTex, ok, size) };
  return shared;
}

const srgb = (rgb, d) => {
  const c = Array.isArray(rgb) ? rgb : d;
  return new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
};

/**
 * The reflection probe: the game's g_tLowEndCubeMap, captured here instead of
 * shipped. What a water surface mostly reflects is not the sky texture but
 * what stands between it and the sky: the 3D skybox's hazy desert and hills
 * at the horizon, the buildings on the far bank. Reflecting the bare sky put
 * a bright blue band where Anubis' coast shows the pale haze of the far
 * shore. One cube per water material, from above its middle, once the map
 * has finished loading (captureWaterProbes).
 */
const PROBE_SIZE = 256;
/** The probe's 1x1 mip: log2(PROBE_SIZE). */
const PROBE_TOP_MIP = 8;
let probeStandIn = null;
export function makeWaterProbe() {
  probeStandIn ??= new THREE.WebGLCubeRenderTarget(1, { type: THREE.HalfFloatType });
  return { node: cubeTexture(probeStandIn.texture), ready: uniform(0), rt: null };
}

const _vDir = new THREE.Vector3();
const _vOrigin = new THREE.Vector3();

/**
 * Every hit of a vertical ray on the map, nearest first: what
 * `Raycaster.intersectObject(world, true)` returns, for a ray straight up or
 * down, as { distance, object }.
 *
 * three tests a BatchedMesh through a stand-in Mesh that reads each vertex
 * through the attribute accessors, and the map's tiles are large: one ray took
 * about two seconds on Inferno. The tiles hold world-space float positions
 * (mapLoader.js normalizeTile), so a vertical ray is a point-in-triangle test
 * in XZ on the raw arrays. Same rules as three's: inactive or hidden tiles
 * skipped, the material's side decides which faces count, near 0 and `far`
 * inclusive. Anything that is not a plain map batch goes through three.
 */
function verticalHits(world, x, y, z, dirY, far, ray) {
  const out = [];
  _vOrigin.set(x, y, z);
  _vDir.set(0, dirY, 0);
  ray.set(_vOrigin, _vDir);
  ray.near = 0;
  ray.far = far;
  const lo = dirY < 0 ? y - far : y;
  const hi = dirY < 0 ? y : y + far;
  const visit = (o) => {
    if (o.layers.test(ray.layers)) {
      if (o.isTileBatch === true && fastTileHits(o, x, y, z, dirY, far, lo, hi, out)) {
        // done the quick way
      } else if (o.isMesh && o.geometry?.boundsTree?.raycast && !Array.isArray(o.material) && isIdentity(o.matrixWorld)) {
        // The collision stand-in (mapLoader.js _loadPhys) carries its BVH;
        // three would walk all of its triangles (2.7M on Inferno).
        for (const h of o.geometry.boundsTree.raycast(ray.ray, o.material, 0, far)) out.push({ distance: h.distance, object: o });
      } else {
        const list = [];
        o.raycast(ray, list);
        for (const h of list) out.push({ distance: h.distance, object: h.object });
      }
    }
    for (const c of o.children) visit(c);
  };
  visit(world);
  out.sort((a, b) => a.distance - b.distance);
  return out;
}

/** The raw-array test for one map batch; false when the batch is not the plain kind (moved, interleaved). */
function fastTileHits(b, x, y, z, dirY, far, lo, hi, out) {
  const geo = b.geometry;
  const pos = geo?.attributes?.position;
  const index = geo?.index?.array;
  const boxes = b._tileBoxes;
  if (!pos || pos.isInterleavedBufferAttribute || pos.itemSize !== 3 || !(pos.array instanceof Float32Array) || !index || !boxes) return false;
  if (!isIdentity(b.matrixWorld)) return false;
  const P = pos.array;
  const side = b.material?.side ?? THREE.FrontSide;
  const info = b._drawInfo;
  const ranges = b._drawRanges;
  const m = new THREE.Matrix4();
  for (let i = 0; i < info.length; i++) {
    const di = info[i];
    if (!di || !di.visible || !di.active) continue;
    const o = i * 6;
    if (x < boxes[o] || x > boxes[o + 3] || z < boxes[o + 2] || z > boxes[o + 5] || boxes[o + 4] < lo || boxes[o + 1] > hi) continue;
    if (!isIdentity(b.getMatrixAt(i, m))) {
      // A tile that moved: three's own test for this batch, the slow way.
      return false;
    }
    const r = ranges[di.geometryIndex];
    for (let t = r.start, end = r.start + r.count; t + 2 < end; t += 3) {
      const a = index[t] * 3;
      const bb = index[t + 1] * 3;
      const c = index[t + 2] * 3;
      const ax = P[a];
      const az = P[a + 2];
      const e1x = P[bb] - ax;
      const e1z = P[bb + 2] - az;
      const e2x = P[c] - ax;
      const e2z = P[c + 2] - az;
      const d = e1x * e2z - e2x * e1z;
      if (d === 0) continue;
      // three's Ray.intersectTriangle culls by dir·normal, and normal.y = -d here.
      const facing = dirY * -d;
      if (side === THREE.FrontSide && facing > 0) continue;
      if (side === THREE.BackSide && facing < 0) continue;
      const qx = x - ax;
      const qz = z - az;
      const u = (qx * e2z - e2x * qz) / d;
      if (u < 0) continue;
      const v = (e1x * qz - qx * e1z) / d;
      if (v < 0 || u + v > 1) continue;
      const hy = P[a + 1] + u * (P[bb + 1] - P[a + 1]) + v * (P[c + 1] - P[a + 1]);
      const dist = (hy - y) * dirY;
      if (dist < 0 || dist > far) continue;
      out.push({ distance: dist, object: b });
    }
  }
  return true;
}

const IDENTITY = new THREE.Matrix4().elements;
function isIdentity(m) {
  const e = m.elements;
  for (let i = 0; i < 16; i++) if (e[i] !== IDENTITY[i]) return false;
  return true;
}

/**
 * Where to stand to see what a water surface reflects: over open water, at
 * eye height. Not the middle of the surface's bounds (Anubis' coast wraps
 * around the temple, and that point is under its overhang, looking at
 * ceilings) and not simply its largest tile (the sea runs on under the beach,
 * and that tile's middle is sand). Candidates are a 3x3 grid over each tile,
 * largest tiles first; a spot qualifies when, looking straight down, the
 * water is the first thing there, and straight up there is sky.
 */
function probeSpot(objects, world) {
  const tiles = [];
  for (const o of objects || []) {
    const b = o._tileBoxes;
    const n = o._drawInfo?.length || 0;
    if (!b) continue;
    for (let i = 0; i < n; i++) {
      if (o._drawInfo[i]?.active === false) continue;
      const box = b.slice(i * 6, i * 6 + 6);
      tiles.push({ box, area: (box[3] - box[0]) * (box[5] - box[2]) });
    }
  }
  if (!tiles.length) return null;
  tiles.sort((x, y) => y.area - x.area);
  const own = new Set(objects);
  const ray = new THREE.Raycaster();
  const p = new THREE.Vector3();
  for (const { box } of tiles) {
    for (const fx of [0.5, 0.25, 0.75]) {
      for (const fz of [0.5, 0.25, 0.75]) {
        const top = box[4];
        p.set(box[0] + (box[3] - box[0]) * fx, top + 400, box[2] + (box[5] - box[2]) * fz);
        if (world) {
          const hit = verticalHits(world, p.x, p.y, p.z, -1, 800, ray)[0];
          if (!hit || !own.has(hit.object)) continue;
          if (verticalHits(world, p.x, top + 8, p.z, 1, 4000, ray).some((h) => !own.has(h.object))) continue;
        }
        return new THREE.Vector3(p.x, top + 64, p.z);
      }
    }
  }
  // Nothing qualified: the largest tile's middle is still better than none.
  const b0 = tiles[0].box;
  return new THREE.Vector3((b0[0] + b0[3]) / 2, b0[4] + 64, (b0[2] + b0[5]) / 2);
}

/**
 * Capture every water probe still waiting, if the map is all there: geometry,
 * textures, bake and sky. Call before a frame, outside any render.
 *
 * @param {(camera: THREE.Camera) => void} draw  one view of the map, the way a frame draws it (look.js drawSkyWorld)
 * @returns {boolean} whether it captured this call
 */
export function captureWaterProbes(renderer, camera, pack, lighting, draw) {
  const lib = pack?.materials;
  const probes = lib?.waterProbes;
  if (!probes?.size || lib.waterProbesDone) return false;
  if ((pack.groupsLoaded || 0) + (pack.missingGroups?.length || 0) < (pack.groupsTotal || 0)) return false;
  if (lib.loadedTex < lib.totalTex || lib.pendingMats?.size || lib._lightingSettled?.() === false) return false;
  if (pack.manifest?.sky?.file && !lighting?.skyTex) return false;
  // Map pipelines still compiling off-thread would be missing from the capture
  // for good (threePatches.js patchAsyncPipelines).
  const pipes = renderer._cs3dAsyncPipelines;
  if (pipes?.pending > 0) return false;
  if (pipes && !lib.waterProbesWarm) {
    // A dry run first: the faces drawn once with off-thread compiles, so
    // whatever only the probe sees is compiled before the capture that keeps
    // the result, rather than in place during it (seconds of frozen page).
    lib.waterProbesWarm = true;
    captureNow(renderer, camera, pack, lighting, draw, probes, lib, true);
    return false;
  }
  lib.waterProbesDone = true;
  if (pipes) return pipes.sync(() => captureNow(renderer, camera, pack, lighting, draw, probes, lib, false));
  return captureNow(renderer, camera, pack, lighting, draw, probes, lib, false);
}

function captureNow(renderer, camera, pack, lighting, draw, probes, lib, dry) {
  const hidden = [];
  for (const p of probes.values()) {
    for (const o of [...p.hide].flatMap((id) => [...(lib.users.get(id) || [])])) {
      if (o.visible) {
        o.visible = false;
        hidden.push(o);
      }
    }
  }
  const before = renderer.getRenderTarget();
  const shadow = lighting?.sun?.castShadow ? lighting.sun.shadow : null;
  const shadowWas = shadow ? shadow.needsUpdate : false;
  try {
    for (const p of probes.values()) {
      // The dry run looked for the spot; the capture after it stands there too.
      const at = (!dry && p.at) || probeSpot([...p.ids].flatMap((id) => [...(lib.users.get(id) || [])]), pack.world);
      if (!at) continue;
      const rt = new THREE.WebGLCubeRenderTarget(PROBE_SIZE, {
        type: THREE.HalfFloatType,
        generateMipmaps: true,
        minFilter: THREE.LinearMipmapLinearFilter,
        magFilter: THREE.LinearFilter
      });
      const cube = new THREE.CubeCamera(4, Math.max(camera?.far || 0, 200000), rt);
      cube.position.copy(at);
      p.at = at;
      cube.coordinateSystem = renderer.coordinateSystem;
      cube.updateCoordinateSystem();
      cube.updateMatrixWorld(true);
      for (let i = 0; i < 6; i++) {
        // Mips once, after the last face (three's CubeCamera does the same).
        rt.texture.generateMipmaps = i === 5;
        renderer.setRenderTarget(rt, i);
        if (shadow) shadow.needsUpdate = false;
        draw(cube.children[i]);
      }
      if (dry) {
        rt.dispose();
        continue;
      }
      p.rt?.dispose();
      p.rt = rt;
      p.node.value = rt.texture;
      p.ready.value = 1;
    }
  } finally {
    renderer.setRenderTarget(before);
    for (const o of hidden) o.visible = true;
    if (shadow) shadow.needsUpdate = shadowWas;
  }
  return true;
}

/**
 * @param {object} o
 * @param {object} [o.fx]        the pack's `waterFx` (scripts/cs3d-pack.mjs); older packs have none
 * @param {THREE.Texture} [o.waves]  g_tWavesNormalHeight
 * @param {object} o.time        seconds, a uniform
 * @param {{color, direction, intensity}} o.sun  the library's sun uniforms
 * @param {boolean} [o.screen]   read the frame under the water (the HDR target path)
 * @param {object} [o.probe]     makeWaterProbe(): what the surface reflects once captured
 */
export function createWaterMaterial({ fx = {}, waves = null, time, sun, screen = true, probe = null }) {
  const mat = new THREE.MeshBasicNodeMaterial();
  const decay = uniform(srgb(fx.decay, [0.44, 0.88, 0.96]));
  const decayStrength = uniform(fx.decayStrength ?? 4);
  const fresnelExp = uniform(fx.fresnelExp ?? 5);
  const reflectance = uniform(Math.min(1, Math.max(0, fx.reflectance ?? 0.02)));
  const edge = uniform(fx.edge ?? 100);
  const specPower = uniform(Math.min(2000, Math.max(8, fx.specPower ?? 300)));
  const refraction = uniform(Math.min(0.3, Math.max(0, fx.refraction ?? 0.1)));
  const g = screen ? grab() : null;

  const viewDir = normalize(positionWorld.sub(cameraPosition));
  // How far the eye is: ripples fade into the flat mean with distance before
  // they can shimmer, on top of what the mipmaps already average away.
  const dist = length(positionWorld.sub(cameraPosition));

  // ---- ripples ------------------------------------------------------------
  let n = vec3(0, 1, 0);
  if (waves) {
    const scale = fx.waveScale || [20, 20];
    const iterations = Math.max(1, Math.min(4, fx.iterations ?? 3));
    const weights = fx.weights || [0.2, 0.4, 0.3];
    const speed = fx.waveSpeed ?? 1;
    const dir0 = fx.waveDir ?? 0;
    const phase = fx.wavePhase ?? 0.5;
    let sum = vec2(0, 0);
    let total = 0;
    for (let i = 0; i < iterations; i++) {
      // Each octave smaller, faster and turned away from the last, so no two
      // line up into a visible grid.
      const tile = vec2(Math.max(1, scale[0]), Math.max(1, scale[1] || scale[0])).mul(WAVE_TILE / Math.pow(1.9, i)).mul(WATER_ENV.tune.waveTile);
      const a = dir0 + i * (2.4 + phase);
      const drift = vec2(Math.cos(a), Math.sin(a)).mul(speed * 0.035 * (1 + i * 0.35));
      const uvw = positionWorld.xz.div(tile).add(drift.mul(time));
      const t = texture(waves, uvw).xy.mul(2).sub(1);
      const w = weights[Math.min(i, weights.length - 1)] * (i === 3 ? 0.5 : 1);
      sum = sum.add(t.mul(w));
      total += w;
    }
    const strength = float((fx.waveStrength ?? 1) / Math.max(1e-3, total))
      .mul(WATER_ENV.tune.waveSlope)
      .mul(clamp(float(1).sub(dist.div(WATER_ENV.tune.waveFade)), 0.1, 1));
    sum = sum.mul(strength);
    n = normalize(vec3(sum.x, 1, sum.y));
  }

  // ---- reflection ---------------------------------------------------------
  const nDotV = clamp(dot(n, viewDir.negate()), 0, 1);
  const fresnel = reflectance.add(float(1).sub(reflectance).mul(pow(float(1).sub(nDotV), fresnelExp)));
  let r = reflect(viewDir, n);
  // Never into the water: a ripple steep enough to reflect downward would
  // read the skybox's ground.
  r = normalize(vec3(r.x, max(r.y, 0.02), r.z));
  // `.uv()` resamples the shared node and follows its value (r169's sample()).
  let sky = WATER_ENV.sky.uv(equirectUV(r)).rgb.mul(WATER_ENV.skyGain);
  if (probe) {
    // The captured surroundings once there are some; a touch of blur for the
    // vmat's roughness, more with distance, where one texel of the probe
    // covers many of the screen's.
    const rough = Math.min(1, Math.max(0, fx.rough?.[0] ?? 0.2));
    const lod = clamp(float(rough * 4).add(dist.div(1500)), 0, 6);
    sky = mix(sky, probe.node.uv(r).level(lod).rgb, probe.ready);
  }
  sky = sky.mul(WATER_ENV.tune.reflect);

  // The sun's glint on the ripples: Blinn-Phong at the vmat's power,
  // normalised so its energy does not change with it.
  const toSun = normalize(sun.direction);
  const hv = normalize(toSun.sub(viewDir));
  const nDotH = clamp(dot(n, hv), 0, 1);
  const sunRadiance = sun.color.mul(sun.intensity).div(Math.PI);
  const glint = sunRadiance
    .mul(pow(nDotH, specPower))
    .mul(specPower.add(8).div(8))
    .mul(fresnel)
    .mul(clamp(toSun.y.mul(4), 0, 1));

  // ---- the water itself ---------------------------------------------------
  const decayLin = vec3(decay);
  // What lights the water's body: the light around it. The probe's last mip
  // is each face's average, so up twice and the four sides once is the
  // surroundings above the surface; outdoors that is the sky, in Nuke's
  // pool room it is the ceiling and walls. Until the probe is in, the sky.
  let around = WATER_ENV.skyLight;
  if (probe) {
    const avg = (x, y, z) => probe.node.uv(vec3(x, y, z)).level(PROBE_TOP_MIP).rgb;
    const local = avg(0, 1, 0).mul(2).add(avg(1, 0, 0)).add(avg(-1, 0, 0)).add(avg(0, 0, 1)).add(avg(0, 0, -1)).div(6);
    around = mix(around, local, probe.ready);
  }
  const body = decayLin.mul(around).mul(WATER_ENV.tune.bodyAlbedo);

  const out = Fn(() => {
    if (!g) {
      // No frame to look through: deep water.
      return vec4(mix(body, sky, fresnel).add(glint), 0);
    }
    const ok = g.ok;
    const waterZ = positionView.z;
    // Eye-ray length through the water to whatever the depth says is under it.
    const last = g.size.sub(1);
    const pathTo = (uv) => {
      // A texel load: WebGPU will not filter a depth texture.
      const px = ivec2(clamp(uv.mul(g.size), vec2(0), last));
      const sceneZ = perspectiveDepthToViewZ(textureLoad(g.depthTex, px).x, cameraNear, cameraFar);
      const dz = waterZ.sub(sceneZ);
      return dz.mul(length(positionView).div(max(waterZ.negate(), 1e-3)));
    };
    const straight = clamp(pathTo(screenUV), 0, MAX_PATH);
    // Refraction: the bed seen through the ripples, bent by them, more the
    // deeper it is. Not past anything standing in front of the water.
    const bend = n.xz.mul(refraction).mul(0.25).mul(clamp(straight.div(60), 0, 1));
    const bentUV = screenUV.add(bend);
    const bentPath = pathTo(bentUV);
    const useBent = bentPath.greaterThan(0);
    const uv = mix(screenUV, bentUV, useBent.select(float(1), float(0)));
    const path = clamp(useBent.select(bentPath, straight), 0, MAX_PATH);
    const bed = texture(g.colorTex, uv).rgb;
    const tint = pow(max(decayLin, vec3(1e-3)), vec3(path.mul(decayStrength).div(WATER_ENV.tune.tintDepth)));
    const absorbed = float(1).sub(exp(path.mul(decayStrength).div(WATER_ENV.tune.bodyDepth.negate())));
    const under = mix(bed.mul(tint), body, absorbed);
    // The waterline: no reflection where there is no water to hold one.
    const shore = clamp(path.mul(edge).div(1500), 0, 1);
    const seen = mix(under, sky, fresnel.mul(shore)).add(glint.mul(shore));
    const deep = mix(body, sky, fresnel).add(glint);
    // Alpha 0: the occlusion pass leaves water alone (ambientOcclusion.js).
    return vec4(mix(deep, seen, ok), 0);
  })();

  // The grab rides along as a zero so its copy runs before this draws.
  mat.colorNode = g ? out.add(vec4(g.node)) : out;
  mat.transparent = true;
  mat.blending = THREE.NoBlending;
  mat.depthWrite = true;
  mat.fog = true;
  mat.lights = false;
  mat.toneMapped = false;
  return mat;
}
