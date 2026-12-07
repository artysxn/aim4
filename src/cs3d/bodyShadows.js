// ---------------------------------------------------------------------------
// src/cs3d/bodyShadows.js
// The shadows the players cast: on the map, on each other and on themselves.
//
// The map takes its sun from the bake: the analytic sun times the baked
// visibility mask (materials.js), and none of it reads the live shadow map,
// because a static wall's shadow is sharper and cheaper out of the mask. That
// leaves the players, the only things in a round that move, and they get a
// shadow map of their own: a depth pass from the sun's direction with nothing
// in it but bodies, redrawn every frame.
//
// Two cascades, side by side in one depth atlas:
//
//   near  ±NEAR_EXTENT units, pushed ahead of the camera. Half a unit a texel,
//         which is fine enough for an arm to shade the chest under it. This is
//         the one a body reads for its own shadow and for the shadow of the
//         player standing next to it.
//   far   ±FAR_EXTENT units around the camera, 1.4 units a texel. A body out
//         there is a hundred pixels tall and its shadow only has to be there.
//
// One atlas and not two textures so a surface samples once: the lookup picks
// the cascade first and then takes its taps from that half.
//
// Who reads it:
//   - the world's sun term (`node()`, MaterialLibrary's `sunShade`), so a
//     player's shadow on a sunlit floor is the floor's own bounce light, the
//     same colour as the shadow of the wall beside it;
//   - the bodies' sun term (`bodyNode()`, playerModels.js), which is what
//     makes a rifle arm shade the vest and one player shade another.
//
// The matrices live in three's shared render group. An app-set uniform in a
// material's own group counts as "this object changed" for every map batch
// that reads it (threePatches.js patchStaticRefresh), and these move with the
// camera: as plain uniforms they put all ~400 batches of a map through a full
// refresh on every frame the camera travelled, which doubled the CPU frame
// while walking. In the render group they are uploaded once per shader.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { Fn, If, add, float, floor, mix, normalWorld, positionWorld, renderGroup, select, texture, uniform, vec2, vec4 } from 'three/webgpu';

/** Layer of everything in the far cascade (in addition to the default one). */
export const BODY_SHADOW_LAYER = 7;
/** Layer of the bodies close enough to be in the near cascade as well. */
export const BODY_SHADOW_NEAR_LAYER = 8;

/** Texels a side, per cascade. The atlas is two of these wide. */
const SIZE = 2048;
/** Half-width of the near cascade, units: 0.5 a texel. */
const NEAR_EXTENT = 512;
/** Half-width of the far cascade, units: ~1.4 a texel. */
const FAR_EXTENT = 1400;
/**
 * How far ahead of the camera the near cascade is centred, as a share of its
 * half-width. What is behind the camera needs no fine shadow, so most of the
 * square goes in front: it reaches ~820 units ahead and ~200 behind.
 */
const NEAR_LEAD = 0.6;
/**
 * The shadow cameras sit this far toward the sun from their centre and see
 * twice as deep. A caster is always straight up the sun's direction from its
 * shadow, so this only has to clear the tallest map (Vertigo, ~2500 units).
 */
const DEPTH = 3072;
const RANGE = 2 * DEPTH - 1;
/** Taps reach 1.5 texels; a cascade is only used this far inside its edge. */
const INSET = 2.5 / SIZE;
/** A body further than this outside a cascade's square cannot reach into it. */
const BODY_REACH = 96;

/**
 * Depth biases, in units along the sun.
 *
 * The world is not in this map, so a floor can never shade itself: its bias
 * only has to cover the filter's footprint on a slope, and a small one keeps
 * the shadow attached to the boot that casts it.
 *
 * A body IS in the map, so it gets the two usual guards against shading
 * itself: the lookup is moved off the surface along its normal, and pulled
 * toward the sun. Both scale with the texel, which is why the far cascade's
 * are large enough that a distant body keeps the shadows other bodies throw
 * on it and loses most of its own.
 */
const WORLD_BIAS = [0.3, 1.2];
const BODY_BIAS = [0.45, 2.2];
const BODY_NORMAL_OFFSET = [0.7, 2.6];

const _up = new THREE.Vector3(0, 1, 0);
const _r = new THREE.Vector3();
const _u = new THREE.Vector3();
const _c = new THREE.Vector3();
const _f = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _m = new THREE.Matrix4();

/** One square of the atlas: its camera and the matrix that looks it up. */
class Cascade {
  constructor(extent, layer, coordinateSystem) {
    this.extent = extent;
    this.layer = layer;
    this.center = new THREE.Vector3();
    const cam = (this.camera = new THREE.OrthographicCamera(-extent, extent, extent, -extent, 1, 2 * DEPTH));
    // The projection has to be in the renderer's depth convention before the
    // first render, because the lookup matrix is built from it.
    if (coordinateSystem !== undefined) cam.coordinateSystem = coordinateSystem;
    cam.updateProjectionMatrix();
    cam.layers.set(layer);
    /** World position to (u, v, depth) in this cascade's own square. */
    this.matrix = new THREE.Matrix4();
    this.uMatrix = uniform(this.matrix).setGroup(renderGroup);
    // Clip space to the depth texture: u right, v down, and depth as the
    // attachment stores it (WebGPU's clip z is already 0..1, WebGL's is -1..1).
    const gpu = coordinateSystem === THREE.WebGPUCoordinateSystem;
    this.toTexture = new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, -0.5, 0, 0.5, 0, 0, gpu ? 1 : 0.5, gpu ? 0 : 0.5, 0, 0, 0, 1);
  }

  /** Centre on `at`, snapped to whole texels so the shadow edges hold still. */
  place(at, toSun, right, up) {
    const texel = (2 * this.extent) / SIZE;
    const c = this.center.copy(at);
    const a = c.dot(right);
    const b = c.dot(up);
    c.addScaledVector(right, Math.round(a / texel) * texel - a);
    c.addScaledVector(up, Math.round(b / texel) * texel - b);
    const cam = this.camera;
    cam.position.copy(c).addScaledVector(toSun, DEPTH);
    // Object3D.lookAt's own basis, written out: z toward the sun, x = up × z,
    // y = z × x. The texel snap above is along the same two axes.
    _m.makeBasis(right, up, toSun);
    cam.quaternion.setFromRotationMatrix(_m);
    cam.updateMatrixWorld(true);
    this.matrix.multiplyMatrices(this.toTexture, cam.projectionMatrix).multiply(cam.matrixWorldInverse);
  }

  /** Whether a body standing at `p` can put anything into this square. */
  reaches(p, right, up) {
    const reach = this.extent + BODY_REACH;
    _d.subVectors(p, this.center);
    return Math.abs(_d.dot(right)) < reach && Math.abs(_d.dot(up)) < reach;
  }
}

/**
 * Show a body, hide it, or keep it in the shadow cascades alone: the body
 * whose eyes the camera is (first person, a demo's POV), which would fill the
 * screen from the inside and whose shadow on the ground CS2 still draws.
 *
 * Shadow-only is visible with layer 0 off on every mesh. Every camera that
 * draws the scene sees layer 0 and nothing else (three's sun shadow camera
 * copies the main camera's mask), and the cascades see 7 and 8. Run every
 * frame while it applies: a weapon swap mounts new meshes on layer 0.
 *
 * @param {THREE.Object3D} group
 * @param {'shown'|'shadow'|'hidden'} how
 * @returns {boolean} whether the group is shadow-only now
 */
export function showBody(group, how) {
  if (!group) return false;
  const shadow = how === 'shadow';
  group.visible = how !== 'hidden';
  if (shadow || group.userData.cs3dShadowOnly) {
    group.traverse((o) => {
      if (!o.isMesh) return;
      if (shadow) o.layers.disable(0);
      else o.layers.enable(0);
    });
  }
  group.userData.cs3dShadowOnly = shadow;
  return shadow;
}

/**
 * A body's meshes changed below its top level (something attached to a bone):
 * have the next `update()` put them on the cascades' layers.
 */
export function refreshBodyShadowLayers(group) {
  if (group) group._cs3dShadowIn = -1;
}

export class BodyShadows {
  /** @param {THREE.WebGPURenderer} renderer  already `init()`ed */
  constructor(renderer) {
    this.renderer = renderer;
    const cs = renderer?.coordinateSystem;
    this.near = new Cascade(NEAR_EXTENT, BODY_SHADOW_NEAR_LAYER, cs);
    this.far = new Cascade(FAR_EXTENT, BODY_SHADOW_LAYER, cs);

    this.depth = new THREE.DepthTexture(2 * SIZE, SIZE);
    this.depth.compareFunction = THREE.LessCompare;
    // A linear comparison sampler filters each tap over 2×2 texels for free.
    this.depth.minFilter = THREE.LinearFilter;
    this.depth.magFilter = THREE.LinearFilter;
    // three will not build a target with no colour attachment; one byte a
    // texel is the least it can be asked to carry.
    this.target = new THREE.RenderTarget(2 * SIZE, SIZE, { format: THREE.RedFormat, type: THREE.UnsignedByteType, generateMipmaps: false });
    this.target.depthTexture = this.depth;

    this.override = new THREE.NodeMaterial();
    this.override.fragmentNode = vec4(0, 0, 0, 1);
    this.override.name = 'BodyShadowDepth';
    // Clothing is open at the cuffs and collars, and a face turned from the
    // sun still has to cast.
    this.override.side = THREE.DoubleSide;

    this.toSun = new THREE.Vector3(0, 1, 0);
    /** 0 until the first pass has been drawn: an empty map shades nothing. */
    this.ready = uniform(0).setGroup(renderGroup);
    /** Bodies drawn into each cascade last frame. */
    this.counts = { near: 0, far: 0 };
    this._node = null;
    this._bodyNode = null;
    this._empty = false;
  }

  /** @param {THREE.Vector3|{x:number,y:number,z:number}} toSun  scene direction toward the sun */
  setSun(toSun) {
    if (!toSun) return;
    this.toSun.set(toSun.x, toSun.y, toSun.z).normalize();
  }

  /**
   * 1 where the sun reaches, 0 where a body is in the way, from whichever
   * cascade covers the point.
   *
   * @param posNear, posFar  world position to look up in each cascade (a body
   *   passes two, moved off its surface by each cascade's own offset)
   * @param {number[]} bias  [near, far] depth bias, units along the sun
   */
  _lookup(posNear, posFar, bias) {
    const depth = this.depth;
    const near = this.near.uMatrix;
    const far = this.far.uMatrix;
    const ready = this.ready;
    return Fn(() => {
      const pn = near.mul(vec4(posNear, 1)).xyz.toVar();
      const pf = far.mul(vec4(posFar, 1)).xyz.toVar();
      const inside = (p) =>
        p.x
          .greaterThan(INSET)
          .and(p.x.lessThan(1 - INSET))
          .and(p.y.greaterThan(INSET))
          .and(p.y.lessThan(1 - INSET))
          .and(p.z.lessThan(1));
      const useNear = inside(pn).toVar();
      const lit = float(1).toVar();
      If(useNear.or(inside(pf)), () => {
        const q = select(useNear, pn, pf).toVar();
        const z = q.z.sub(select(useNear, float(bias[0] / RANGE), float(bias[1] / RANGE))).toVar();
        // The near cascade is the left half of the atlas, the far the right.
        const column = select(useNear, float(0), float(0.5)).toVar();
        // A 3×3 tent out of four bilinear comparison taps: each tap is placed
        // between texels so the sampler's own 2×2 weights add up to the tent.
        // Smooth across a texel, where evenly weighted taps step.
        const t = q.xy.mul(SIZE).toVar();
        const base = floor(t.add(0.5)).toVar();
        const s = t.add(0.5).sub(base).toVar();
        const corner = base.sub(0.5);
        const w0 = vec2(3).sub(s.mul(2)).toVar();
        const w1 = vec2(1).add(s.mul(2)).toVar();
        const o0 = vec2(2).sub(s).div(w0).sub(1).toVar();
        const o1 = s.div(w1).add(1).toVar();
        const tap = (ox, oy) => {
          const at = corner.add(vec2(ox, oy)).div(SIZE);
          return texture(depth, vec2(at.x.mul(0.5).add(column), at.y)).compare(z);
        };
        lit.assign(
          add(
            tap(o0.x, o0.y).mul(w0.x.mul(w0.y)),
            tap(o1.x, o0.y).mul(w1.x.mul(w0.y)),
            tap(o0.x, o1.y).mul(w0.x.mul(w1.y)),
            tap(o1.x, o1.y).mul(w1.x.mul(w1.y))
          ).div(16)
        );
      });
      return mix(float(1), lit, ready);
    })();
  }

  /**
   * TSL: the sun's visibility past the bodies, for a surface of the map.
   * One node, shared by every material that asks.
   */
  node() {
    if (!this._node) this._node = this._lookup(positionWorld, positionWorld, WORLD_BIAS);
    return this._node;
  }

  /**
   * TSL: the same, for a surface of a body. It is in the map it reads, so the
   * lookup is moved off the surface first (see BODY_NORMAL_OFFSET).
   */
  bodyNode() {
    if (!this._bodyNode) {
      this._bodyNode = this._lookup(
        positionWorld.add(normalWorld.mul(BODY_NORMAL_OFFSET[0])),
        positionWorld.add(normalWorld.mul(BODY_NORMAL_OFFSET[1])),
        BODY_BIAS
      );
    }
    return this._bodyNode;
  }

  /**
   * Redraw both cascades around the camera.
   *
   * @param {THREE.Scene} scene
   * @param {THREE.Camera} camera
   * @param {THREE.Object3D[]} casters  body groups; their meshes are put on
   *   the cascades' layers and taken out of the main shadow map (which is only
   *   redrawn when the camera moves, so a body in it leaves its shadow behind)
   */
  update(scene, camera, casters) {
    const renderer = this.renderer;
    if (!renderer || !scene || !camera) return;

    const dir = this.toSun;
    _r.crossVectors(_up, dir);
    if (_r.lengthSq() < 1e-6) _r.set(1, 0, 0);
    _r.normalize();
    _u.crossVectors(dir, _r);
    camera.getWorldPosition(_c);
    camera.getWorldDirection(_f);
    this.far.place(_c, dir, _r, _u);
    this.near.place(_c.addScaledVector(_f, NEAR_EXTENT * NEAR_LEAD), dir, _r, _u);

    let nearCount = 0;
    let farCount = 0;
    for (const group of casters) {
      if (!group || !group.visible || !group.parent) continue;
      _p.setFromMatrixPosition(group.matrixWorld);
      const inFar = this.far.reaches(_p, _r, _u);
      const inNear = inFar && this.near.reaches(_p, _r, _u);
      if (inFar) farCount++;
      if (inNear) nearCount++;
      // The layers only change when the body crosses a cascade's edge or its
      // meshes are swapped (a side change, a weapon put in its hand).
      const state = (inFar ? 1 : 0) + (inNear ? 2 : 0);
      const kids = group.children;
      if (group._cs3dShadowIn === state && group._cs3dShadowKid === kids[kids.length - 1] && group._cs3dShadowKids === kids.length) continue;
      group._cs3dShadowIn = state;
      group._cs3dShadowKid = kids[kids.length - 1];
      group._cs3dShadowKids = kids.length;
      group.traverse((o) => {
        if (!o.isMesh) return;
        if (inFar) o.layers.enable(BODY_SHADOW_LAYER);
        else o.layers.disable(BODY_SHADOW_LAYER);
        if (inNear) o.layers.enable(BODY_SHADOW_NEAR_LAYER);
        else o.layers.disable(BODY_SHADOW_NEAR_LAYER);
        o.castShadow = false;
      });
    }
    this.counts.near = nearCount;
    this.counts.far = farCount;

    // Nobody in range and the atlas already empty: nothing to draw or clear.
    if (!farCount && this._empty) return;
    this._empty = !farCount;

    const target = this.target;
    const prevTarget = renderer.getRenderTarget();
    const prevOverride = scene.overrideMaterial;
    const prevBackground = scene.background;
    const prevClear = renderer.autoClear;
    const prevScissor = renderer.getScissorTest();
    scene.overrideMaterial = this.override;
    scene.background = null;
    renderer.setRenderTarget(target);
    if (!farCount) {
      // Nobody in range: one clear of the whole atlas and no draws.
      target.viewport.set(0, 0, 2 * SIZE, SIZE);
      target.scissor.set(0, 0, 2 * SIZE, SIZE);
      renderer.setScissorTest(false);
      renderer.clear();
    } else {
      // WebGPU clears an attachment when a pass loads it, the whole of it
      // whatever the scissor says, so the first cascade's clear is the atlas'
      // and the second must not clear again. WebGL clears through the scissor,
      // so there each cascade clears its own half.
      const wholeClear = renderer.backend?.isWebGPUBackend === true;
      renderer.setScissorTest(true);
      renderer.autoClear = true;
      target.viewport.set(0, 0, SIZE, SIZE);
      target.scissor.set(0, 0, SIZE, SIZE);
      renderer.render(scene, this.near.camera);
      renderer.autoClear = !wholeClear;
      target.viewport.set(SIZE, 0, SIZE, SIZE);
      target.scissor.set(SIZE, 0, SIZE, SIZE);
      renderer.render(scene, this.far.camera);
    }
    renderer.setScissorTest(prevScissor);
    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevClear;
    scene.background = prevBackground;
    scene.overrideMaterial = prevOverride;
    this.ready.value = 1;
  }

  dispose() {
    // The target takes its depth texture with it. Disposing that again has three
    // destroy a GPU texture it already dropped, and it throws, which is what used
    // to stop the whole replay viewer from closing once 3D had drawn a frame.
    this.target.dispose();
    this.override.dispose();
  }
}
