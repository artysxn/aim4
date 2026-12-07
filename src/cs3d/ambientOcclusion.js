// ---------------------------------------------------------------------------
// src/cs3d/ambientOcclusion.js
// Screen-space ambient occlusion: the contact darkening where a boot meets the
// floor, a crate meets a wall, an arm crosses a chest.
//
// The bake carries the map's own occlusion (it is in the lightmap), but only
// for what was there when it was baked. A player is not, and a player out of
// the sun casts nothing at all: the sun's shadow needs a sun, and most of a
// round is played indoors. That is why bodies and dropped guns looked pasted
// over the floor. This is the part of CS2's picture that grounds them.
//
// Four passes over the frame's own depth buffer:
//
//   1. Half resolution: a horizon search (GTAO, Jimenez et al. 2016, in the
//      form Intel's XeGTAO gives it). A few slices of a few steps a side. The
//      normal is rebuilt from depth, because the frame is forward-shaded and
//      has no normal buffer. Out goes the visibility and the linear depth it
//      was measured at.
//   2. Half resolution: the mean of every 4×4 block of that, depth-aware.
//      A pixel's few slices are a rough answer on their own, so each pixel
//      turns its slices and shifts its steps by a pattern that repeats every
//      4×4 pixels, and ANY 4×4 window of a pattern with that period holds
//      each of its sixteen values exactly once. The mean of the window is
//      therefore the same wherever the window sits: sixteen times the slices,
//      and nothing of the pattern left. (Noise that does not repeat on the
//      window, which is what this used first, leaves its difference behind
//      as fine diagonal hatching in every soft shadow.) One slice of a
//      tilted surface can read well above 1 and the next well below; only
//      their mean is the answer, so the search stores it unclamped and the
//      clamp happens after the mean.
//   3. Full resolution: that, laid back over the frame's own depth, each
//      pixel taking the half-res answers that lie in its own surface.
//   4. That, multiplied into the scene target. A pass of its own because 3
//      reads the scene's depth and colour, and a pass cannot read the
//      textures of the target it is drawing into.
//
// It runs after the world and before the smoke and the viewmodel, so neither
// of those is darkened by the wall behind it.
//
// Occlusion is of AMBIENT light. The sun has its own shadows, and a sunlit
// floor that also took the full occlusion went grey around every boot and
// along every wall. A forward frame has one colour per pixel and no record of
// which light made it, so the materials leave one: while this pass is on they
// write the ambient share of their light into the scene target's alpha
// (`ambientShareAlpha`, used by materials.js and playerModels.js), and the
// blur scales the occlusion by it. Anything that writes plain alpha 1 takes
// the occlusion in full. look.js's composite puts alpha back to 1.
//
// Needs a readable scene depth, so like the volumetric smoke it is off under
// MSAA (look.js setupBloom) and on the WebGL fallback's direct path.
//
// Depth is linearised by hand rather than through the camera uniforms: the
// quad passes are drawn with three's own orthographic camera, whose near and
// far are not the scene's.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  abs,
  acos,
  clamp,
  cos,
  cross,
  dot,
  float,
  floor,
  fract,
  ivec2,
  length,
  max,
  mix,
  normalize,
  pow,
  renderGroup,
  screenCoordinate,
  sign,
  sin,
  textureLoad,
  uniform,
  vec2,
  vec3,
  vec4
} from 'three/webgpu';

/**
 * Slices through the hemisphere per pixel, and steps along each side of one.
 * The 4×4 mean makes sixteen times that many directions of it, which is why
 * two slices are enough: measured against 8 × 12, a third slice changes
 * nothing. Steps are what a direction is made of, and nothing multiplies
 * them: at three, the narrow side of a post next to a wall was found by some
 * pixels and missed by others and came out mottled. Eight is within half a
 * percent of the reference, and a step is one depth read.
 */
const SLICES = 2;
const STEPS = 8;
/** The pattern's period and the mean's window, half-res pixels. One number: see the header. */
const TILE = 4;
/**
 * How far occlusion is looked for, units. A player is 72 tall and 32 wide:
 * this reaches from a boot to the floor around it and from an arm to the
 * chest, and not from one wall of a corridor to the other.
 */
const RADIUS = 44;
/** The search never spans more of the screen than this, full-res pixels. */
const MAX_PIXELS = 120;
/** Share of the radius over which a sample's say fades to nothing. */
const FALLOFF = 0.62;
/** Contrast of the result. 1 is the plain cosine-weighted visibility. */
const POWER = 1.6;
/** How much of it reaches the picture. */
const STRENGTH = 0.85;
/** No occlusion past this distance, units, and the stretch it fades out over. */
const MAX_DISTANCE = 5200;
const FADE_DISTANCE = 1600;
/**
 * The search stores 1 / distance beside its result, times this. The inverse
 * because that is what a flat surface changes evenly across the screen, which
 * is what lets the blur tell "further along the same floor" from "the wall
 * behind it".
 */
const INVERSE_STORE = 16;
/** How far a sample's 1 / distance may sit off the pixel's own plane, as a share of it. */
const PLANE_TOLERANCE = 0.03;

const LUMA = vec3(0.2126, 0.7152, 0.0722);

/**
 * What an opaque material writes into alpha while the occlusion pass is on:
 * the share of its light that is ambient, which is the share occlusion may
 * take away.
 *
 * @param {object} on        the pass's `share` switch (0 or 1)
 * @param {object} ambient   vec3 irradiance from the bake or the probes
 * @param {object|null} direct  vec3 irradiance from the sun, shadows included
 * @param {number} [scale]   how much of that share is the pass's to take (WORLD_AO_SHARE)
 */
export function ambientShareAlpha(on, ambient, direct, scale = 1) {
  const a = dot(ambient, LUMA).max(0);
  const share = direct ? a.div(a.add(dot(direct, LUMA).max(0)).max(1e-5)) : float(1);
  return mix(float(1), scale === 1 ? share : share.mul(scale), on);
}

/**
 * How much of the occlusion the baked world takes, as a share of what this
 * pass finds. Measured against the user's seven CS2 reference spots: where
 * this pass took a lightmapped corner, crate foot or barrel base to 0.5-0.8,
 * the game has the same pixels at 0.97-0.99 of their unoccluded neighbours.
 * The lightmaps and the props' per-vertex bake already hold that occlusion,
 * so a screen-space pass over them counts it twice. A tenth keeps a trace of
 * contact under a player standing in shade; the bodies themselves, which have
 * no bake, keep it all (playerModels.js).
 */
export const WORLD_AO_SHARE = 0.1;

const HALF_PI = Math.PI / 2;

export class AmbientOcclusionPass {
  /** @param {THREE.WebGPURenderer} renderer */
  constructor(renderer) {
    this.renderer = renderer;
    this.target = null;
    this.depthTexture = null;
    this.on = true;
    this.u = {
      /** near × far, far, far − near: what turns a depth sample into a distance. */
      depth: uniform(new THREE.Vector3(1, 1, 1)),
      /** Pixel to view-space ray: xy = (pixel + 0.5) × scale + offset, times distance. */
      rayScale: uniform(new THREE.Vector2(1, 1)),
      rayOffset: uniform(new THREE.Vector2(0, 0)),
      /** Full-res size, and the half-res target's. */
      size: uniform(new THREE.Vector2(1, 1)),
      halfSize: uniform(new THREE.Vector2(1, 1)),
      /** Pixels a unit covers at distance 1. */
      pixelsPerUnit: uniform(1),
      radius: uniform(RADIUS),
      power: uniform(POWER),
      strength: uniform(STRENGTH)
    };
    /**
     * 1 while the world is being drawn for a frame this pass will darken, 0
     * for every other render (see `ambientShareAlpha`). In the render group:
     * a uniform of a material's own that changes costs every static map batch
     * its fast path (threePatches.js patchStaticRefresh).
     */
    this.share = uniform(0).setGroup(renderGroup);
    this._size = new THREE.Vector2();
    this.slices = SLICES;
    this.steps = STEPS;
  }

  /**
   * How hard the search looks. More slices is a truer answer where the 4×4
   * mean cannot have all sixteen (beside an edge); more steps finds thinner
   * things. Rebuilds the search's shader.
   */
  setQuality({ slices = this.slices, steps = this.steps } = {}) {
    slices = Math.max(1, Math.min(8, Math.round(slices)));
    steps = Math.max(1, Math.min(12, Math.round(steps)));
    if (slices === this.slices && steps === this.steps) return;
    this.slices = slices;
    this.steps = steps;
    if (!this._search) return;
    this._search.material.dispose();
    this._search.material = this._quadMaterial('AmbientOcclusionSearch', this._searchNode());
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

  _halfTarget() {
    const s = this._halfSize();
    // R: visibility. G: 1 / the distance it was measured at, for the passes after.
    const rt = new THREE.RenderTarget(s.x, s.y, {
      type: THREE.HalfFloatType,
      format: THREE.RGFormat,
      // Unused, and required: see smokeVolumes.js (r169 leaves a depthless
      // target's load op unset, and WebGPU rejects the pass).
      depthBuffer: true,
      samples: 0,
      generateMipmaps: false
    });
    rt.texture.minFilter = THREE.NearestFilter;
    rt.texture.magFilter = THREE.NearestFilter;
    return rt;
  }

  /** Before the world is drawn: tell the materials whether to leave their ambient share. */
  begin() {
    this.share.value = this.enabled ? 1 : 0;
  }

  /** Take the scene target and its depth from the bloom pass (look.js). */
  attach(bloomPass) {
    this.target = bloomPass?.target || null;
    this.depthTexture = bloomPass?.depthTexture || null;
    if (!this.available) return;
    this.aoRT = this._halfTarget();
    this.meanRT = this._halfTarget();
    const img = this.depthTexture.image;
    this.fullRT = new THREE.RenderTarget(Math.max(1, img?.width || 1), Math.max(1, img?.height || 1), {
      type: THREE.UnsignedByteType,
      format: THREE.RedFormat,
      depthBuffer: true,
      samples: 0,
      generateMipmaps: false
    });
    this.fullRT.texture.minFilter = THREE.NearestFilter;
    this.fullRT.texture.magFilter = THREE.NearestFilter;

    this._search = new THREE.QuadMesh(this._quadMaterial('AmbientOcclusionSearch', this._searchNode()));
    this._mean = new THREE.QuadMesh(this._quadMaterial('AmbientOcclusionMean', this._meanNode()));
    this._blur = new THREE.QuadMesh(this._quadMaterial('AmbientOcclusionUpsample', this._upsampleNode()));

    const v = textureLoad(this.fullRT.texture, ivec2(floor(screenCoordinate.xy))).x;
    const apply = this._quadMaterial('AmbientOcclusionApply', vec4(v, v, v, 1));
    apply.transparent = true;
    // Multiply: what is in the scene target, times the visibility.
    apply.blending = THREE.CustomBlending;
    apply.blendEquation = THREE.AddEquation;
    apply.blendSrc = THREE.DstColorFactor;
    apply.blendDst = THREE.ZeroFactor;
    apply.blendSrcAlpha = THREE.ZeroFactor;
    apply.blendDstAlpha = THREE.OneFactor;
    this._apply = new THREE.QuadMesh(apply);
  }

  /** True when the frame has a depth this can read. */
  get available() {
    return Boolean(this.target && this.depthTexture);
  }

  get enabled() {
    return this.on && this.available && Boolean(this.aoRT && this.meanRT && this.fullRT);
  }

  _halfSize() {
    const img = this.depthTexture?.image;
    const w = img?.width || 2;
    const h = img?.height || 2;
    return this._size.set(Math.max(1, Math.ceil(w / 2)), Math.max(1, Math.ceil(h / 2)));
  }

  /** Distance along the view axis from a depth-buffer value. */
  _distance(depth) {
    const d = this.u.depth;
    return d.x.div(d.y.sub(depth.mul(d.z)));
  }

  /** 1 / that. Changes evenly across the screen over a flat surface. */
  _inverse(depth) {
    const d = this.u.depth;
    return d.y.sub(depth.mul(d.z)).div(d.x);
  }

  /** The search: visibility and linear depth for one half-res pixel. */
  _searchNode() {
    const U = this.u;
    const depthTex = this.depthTexture;
    const last = U.size.sub(1);
    const distanceAt = (pixel) => this._distance(textureLoad(depthTex, ivec2(clamp(pixel, vec2(0), last))).x);
    // View space: x right, y up, the camera looking down −z.
    const positionAt = (pixel, d) => vec3(pixel.add(0.5).mul(U.rayScale).add(U.rayOffset).mul(d), d.negate());

    return Fn(() => {
      // The full-res texel this half-res pixel stands for.
      const pixel = floor(screenCoordinate.xy).mul(2).toVar();
      const d0 = distanceAt(pixel).toVar();
      const out = vec4(1, float(INVERSE_STORE).div(d0), 0, 1).toVar();
      // Projected radius, full-res pixels. Too small to hold a step and the
      // surface is too far for any of this to show.
      const reach = U.radius.mul(U.pixelsPerUnit).div(d0).min(MAX_PIXELS).toVar();
      If(d0.lessThan(MAX_DISTANCE).and(reach.greaterThan(2)), () => {
        const p0 = positionAt(pixel, d0).toVar();
        // The normal, from the depth on either side: on each axis the
        // neighbour whose depth is closer to this pixel's, so an edge takes
        // the slope of the surface it belongs to.
        const dl = distanceAt(pixel.add(vec2(-1, 0))).toVar();
        const dr = distanceAt(pixel.add(vec2(1, 0))).toVar();
        const dt = distanceAt(pixel.add(vec2(0, -1))).toVar();
        const db = distanceAt(pixel.add(vec2(0, 1))).toVar();
        const right = positionAt(pixel.add(vec2(1, 0)), dr).sub(p0);
        const left = p0.sub(positionAt(pixel.add(vec2(-1, 0)), dl));
        const down = positionAt(pixel.add(vec2(0, 1)), db).sub(p0);
        const up = p0.sub(positionAt(pixel.add(vec2(0, -1)), dt));
        const alongX = abs(dr.sub(d0)).lessThan(abs(d0.sub(dl))).select(right, left);
        const alongY = abs(db.sub(d0)).lessThan(abs(d0.sub(dt))).select(down, up);
        const normal = normalize(cross(alongY, alongX)).toVar();
        const view = normalize(p0.negate()).toVar();

        // The 4×4 pattern (the one the GTAO paper uses). Sixteen turns of
        // the slices, evenly spread, laid out so that every row and every
        // column of four is itself an even spread of four: beside an edge the
        // mean has part of its window, and part of this is still a fair set.
        // The step shift takes the other diagonal, four values.
        const at = floor(screenCoordinate.xy);
        const ix = fract(at.x.div(TILE)).mul(TILE).toVar();
        const iy = fract(at.y.div(TILE)).mul(TILE).toVar();
        const diagonal = fract(ix.add(iy).div(TILE)).mul(TILE);
        const noise = diagonal.mul(TILE).add(ix).add(0.5).div(TILE * TILE).toVar();
        const noiseStep = fract(iy.sub(ix).add(TILE).div(TILE)).add(0.5 / TILE).toVar();

        const radius = U.radius;
        const falloffRange = radius.mul(FALLOFF);
        const falloffFrom = radius.mul(1 - FALLOFF);
        const visibility = float(0).toVar();

        const SLICES = this.slices;
        const STEPS = this.steps;
        for (let s = 0; s < SLICES; s++) {
          const phi = noise.add(s).mul(Math.PI / SLICES).toVar();
          const cosPhi = cos(phi).toVar();
          const sinPhi = sin(phi).toVar();
          // The slice's direction in view space, and the same on screen
          // (pixels run down the screen, view y runs up it).
          const direction = vec3(cosPhi, sinPhi, 0);
          const omega = vec2(cosPhi, sinPhi.negate());
          const ortho = direction.sub(view.mul(dot(direction, view))).toVar();
          const axis = normalize(cross(ortho, view)).toVar();
          const projected = normal.sub(axis.mul(dot(normal, axis))).toVar();
          const projectedLength = length(projected).max(1e-5).toVar();
          const cosNormal = clamp(dot(projected, view).div(projectedLength), 0, 1).toVar();
          const n = sign(dot(ortho, projected)).mul(acos(cosNormal)).toVar();
          // The horizon a flat surface would have on each side: where the
          // search starts from, and what a far sample fades back to.
          const low0 = cos(n.add(HALF_PI)).toVar();
          const low1 = cos(n.sub(HALF_PI)).toVar();
          const horizon0 = low0.toVar();
          const horizon1 = low1.toVar();
          for (let j = 0; j < STEPS; j++) {
            // Steps bunch toward the centre: contact is where it matters.
            const t = float(j).add(noiseStep).div(STEPS);
            const offset = omega.mul(t.mul(t).mul(reach).max(1.2)).toVar();
            const a = floor(pixel.add(offset).add(0.5)).toVar();
            const b = floor(pixel.sub(offset).add(0.5)).toVar();
            const da = positionAt(a, distanceAt(a)).sub(p0).toVar();
            const dbb = positionAt(b, distanceAt(b)).sub(p0).toVar();
            const la = length(da).max(1e-4).toVar();
            const lb = length(dbb).max(1e-4).toVar();
            const wa = clamp(falloffFrom.add(falloffRange).sub(la).div(falloffRange), 0, 1);
            const wb = clamp(falloffFrom.add(falloffRange).sub(lb).div(falloffRange), 0, 1);
            horizon0.assign(max(horizon0, mix(low0, dot(da, view).div(la), wa)));
            horizon1.assign(max(horizon1, mix(low1, dot(dbb, view).div(lb), wb)));
          }
          const h0 = n.add(clamp(acos(clamp(horizon1, -1, 1)).negate().sub(n), -HALF_PI, HALF_PI)).toVar();
          const h1 = n.add(clamp(acos(clamp(horizon0, -1, 1)).sub(n), -HALF_PI, HALF_PI)).toVar();
          const sinN = sin(n).toVar();
          const arc0 = cosNormal.add(h0.mul(2).mul(sinN)).sub(cos(h0.mul(2).sub(n))).div(4);
          const arc1 = cosNormal.add(h1.mul(2).mul(sinN)).sub(cos(h1.mul(2).sub(n))).div(4);
          visibility.addAssign(projectedLength.mul(arc0.add(arc1)));
        }
        // Unclamped: see the header.
        out.x.assign(visibility.div(this.slices));
      });
      return out;
    })();
  }

  /**
   * The mean of a 4×4 block of the search, for one half-res pixel: the texels
   * of it that lie in this pixel's own surface.
   */
  _meanNode() {
    const U = this.u;
    const aoTex = this.aoRT.texture;
    const lastHalf = U.halfSize.sub(1);
    // The window is the pixel's own texel, one before and two after: even,
    // so off centre by half a texel, which the upsample allows for.
    const FROM = -1;
    return Fn(() => {
      const pixel = floor(screenCoordinate.xy).toVar();
      const taps = [];
      for (let dy = 0; dy < TILE; dy++) {
        for (let dx = 0; dx < TILE; dx++) {
          const at = clamp(pixel.add(vec2(dx + FROM, dy + FROM)), vec2(0), lastHalf);
          taps.push({ dx: dx + FROM, dy: dy + FROM, t: textureLoad(aoTex, ivec2(at)).toVar() });
        }
      }
      const tap = (dx, dy) => taps.find((k) => k.dx === dx && k.dy === dy).t;
      // The plane this texel lies in, as the change of 1 / distance per
      // texel: on each axis from the neighbour nearer in depth, so a texel on
      // an edge takes the slope of the surface it belongs to.
      const inv = tap(0, 0).y.toVar();
      const il = tap(-1, 0).y;
      const ir = tap(1, 0).y;
      const it = tap(0, -1).y;
      const ib = tap(0, 1).y;
      const slopeX = abs(ir.sub(inv)).lessThan(abs(inv.sub(il))).select(ir.sub(inv), inv.sub(il)).toVar();
      const slopeY = abs(ib.sub(inv)).lessThan(abs(inv.sub(it))).select(ib.sub(inv), inv.sub(it)).toVar();
      const sum = float(0).toVar();
      const weight = float(0).toVar();
      for (const { dx, dy, t } of taps) {
        const expected = inv.add(slopeX.mul(dx)).add(slopeY.mul(dy)).max(inv.mul(0.25));
        const off = abs(t.y.sub(expected)).div(expected.mul(PLANE_TOLERANCE));
        const w = clamp(float(1).sub(off), 0, 1).add(1e-5);
        sum.addAssign(t.x.mul(w));
        weight.addAssign(w);
      }
      return vec4(sum.div(weight), inv, 0, 1);
    })();
  }

  /** The upsample, for one full-res pixel: what the scene's colour is multiplied by. */
  _upsampleNode() {
    const U = this.u;
    const depthTex = this.depthTexture;
    const meanTex = this.meanRT.texture;
    const sceneTex = this.target.texture;
    const lastHalf = U.halfSize.sub(1);
    const lastFull = U.size.sub(1);
    const inverseAt = (p) => this._inverse(textureLoad(depthTex, ivec2(clamp(p, vec2(0), lastFull))).x);
    return Fn(() => {
      const pixel = floor(screenCoordinate.xy).toVar();
      const inv = inverseAt(pixel).toVar();
      const out = float(1).toVar();
      // The sky and anything past the fade stay as they are.
      If(inv.greaterThan(1 / MAX_DISTANCE), () => {
        // The plane this pixel lies in, as in the mean, per full-res pixel.
        const il = inverseAt(pixel.add(vec2(-1, 0))).toVar();
        const ir = inverseAt(pixel.add(vec2(1, 0))).toVar();
        const it = inverseAt(pixel.add(vec2(0, -1))).toVar();
        const ib = inverseAt(pixel.add(vec2(0, 1))).toVar();
        const slopeX = abs(ir.sub(inv)).lessThan(abs(inv.sub(il))).select(ir.sub(inv), inv.sub(il)).toVar();
        const slopeY = abs(ib.sub(inv)).lessThan(abs(inv.sub(it))).select(ib.sub(inv), inv.sub(it)).toVar();
        // Half-res texel i was searched at full-res pixel 2i, and its mean
        // covers texels i − 1 to i + 2, so the mean sits at pixel 2i + 1.
        // The four means this pixel lies between, mixed bilinearly.
        const h = pixel.sub(1).mul(0.5).toVar();
        const corner = floor(h).toVar();
        const lean = h.sub(corner).toVar();
        const sum = float(0).toVar();
        const weight = float(0).toVar();
        for (let dy = 0; dy <= 1; dy++) {
          for (let dx = 0; dx <= 1; dx++) {
            const at = clamp(corner.add(vec2(dx, dy)), vec2(0), lastHalf).toVar();
            const t = textureLoad(meanTex, ivec2(at)).toVar();
            const wx = dx ? lean.x : lean.x.oneMinus();
            const wy = dy ? lean.y : lean.y.oneMinus();
            // The full-res pixel that texel's depth was read at, and what
            // this pixel's plane reads there.
            const step = at.mul(2).sub(pixel);
            const expected = inv.add(slopeX.mul(step.x)).add(slopeY.mul(step.y)).max(inv.mul(0.25));
            const off = abs(t.y.div(INVERSE_STORE).sub(expected)).div(expected.mul(PLANE_TOLERANCE));
            const w = wx.mul(wy).mul(clamp(float(1).sub(off), 0, 1)).add(1e-5);
            sum.addAssign(t.x.mul(w));
            weight.addAssign(w);
          }
        }
        const visibility = pow(clamp(sum.div(weight), 0.02, 1), U.power);
        const fade = clamp(float(MAX_DISTANCE).sub(float(1).div(inv)).div(FADE_DISTANCE), 0, 1);
        // The share of this pixel's light that is ambient (see the header).
        const ambient = clamp(textureLoad(sceneTex, ivec2(pixel)).a, 0, 1);
        out.assign(float(1).sub(float(1).sub(visibility).mul(U.strength).mul(fade).mul(ambient)));
      });
      return vec4(out, out, out, 1);
    })();
  }

  /**
   * Darken the scene target. Called inside the scene pass, after the world
   * and before the smoke and the viewmodel.
   */
  render(camera) {
    // Whatever happens below, the next render that is not this frame's world
    // gets plain alpha.
    this.share.value = 0;
    if (!this.enabled || !camera?.isPerspectiveCamera) return;
    const r = this.renderer;
    const img = this.depthTexture.image;
    const w = img?.width || 1;
    const h = img?.height || 1;
    const U = this.u;
    const e = camera.projectionMatrix.elements;
    U.depth.value.set(camera.near * camera.far, camera.far, camera.far - camera.near);
    U.size.value.set(w, h);
    const half = this._halfSize();
    U.halfSize.value.copy(half);
    U.rayScale.value.set(2 / (w * e[0]), -2 / (h * e[5]));
    U.rayOffset.value.set(-1 / e[0], 1 / e[5]);
    U.pixelsPerUnit.value = (e[5] * h) / 2;

    const prevTarget = r.getRenderTarget();
    const prevAuto = r.autoClear;
    try {
      r.autoClear = false;
      r.setRenderTarget(this.aoRT);
      this._search.render(r);
      r.setRenderTarget(this.meanRT);
      this._mean.render(r);
      r.setRenderTarget(this.fullRT);
      this._blur.render(r);
      r.setRenderTarget(prevTarget || this.target);
      this._apply.render(r);
    } finally {
      r.autoClear = prevAuto;
      r.setRenderTarget(prevTarget);
    }
  }

  resize() {
    if (!this.aoRT) return;
    const s = this._halfSize();
    this.aoRT.setSize(s.x, s.y);
    this.meanRT?.setSize(s.x, s.y);
    const img = this.depthTexture?.image;
    this.fullRT?.setSize(Math.max(1, img?.width || 1), Math.max(1, img?.height || 1));
  }

  dispose() {
    this.aoRT?.dispose();
    this.meanRT?.dispose();
    this.fullRT?.dispose();
    this._search?.material.dispose();
    this._mean?.material.dispose();
    this._blur?.material.dispose();
    this._apply?.material.dispose();
    this.aoRT = null;
    this.meanRT = null;
    this.fullRT = null;
  }
}
