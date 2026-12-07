// ---------------------------------------------------------------------------
// src/cs3d/sunShadowLookup.js
// The map's live sun shadow, readable from a scene that is not the map's.
//
// The first-person gun and arms are drawn in a pass of their own, in camera
// space (viewModel.js createViewModelPass), so three's own shadow lookup there
// is the pass's private key light and nothing of the world reaches them. What
// stood in for the world was one number for the whole gun: the baked mask
// under the player's feet, probed by a brute-force ray (sunlight.js). The gun
// switched between lit and shaded as a whole, never had a pole's or an
// awning's shadow across it, and in a covered alley with sunlit cobbles under
// the player it stood in full sun while everything round it was in shade:
// pasted on, not standing in the place.
//
// This reads the sun's own shadow map (sky.js, three's DirectionalLight, the
// whole map from the sun's side at about a unit a texel) at the gun's place in
// the map, per pixel, so the gun takes the same shadows the players take.
//
// That map only exists once something lit by the sun has been drawn, which
// can be after the gun's materials are built. So the lookup is compiled
// against a 1 x 1 stand-in that reads "lit", and the stand-in is swapped for
// the real map when it appears: three rebinds a texture node whose value
// changed (NodeSampledTexture.update).
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { add, clamp, float, floor, mix, renderGroup, texture, uniform, vec2, vec4 } from 'three/webgpu';

/**
 * Texels of the sun's map one step of the filter spans. The map is about a
 * unit a texel and the baked shadows the world shows have penumbrae of a few
 * units, so the gun's are widened to match rather than drawn razor sharp.
 */
const FILTER_TEXELS = 2.5;
/** Units along the sun the lookup is pulled toward it. The gun is not in the map, so this only has to clear the filter's slope. */
const BIAS_UNITS = 3;

export class SunShadowLookup {
  /** @param {THREE.WebGPURenderer} renderer  already `init()`ed */
  constructor(renderer) {
    this.renderer = renderer;
    this.webgpu = renderer?.coordinateSystem === THREE.WebGPUCoordinateSystem;
    // The stand-in: one texel, cleared to the far plane, so it compares lit.
    this._stand = new THREE.RenderTarget(1, 1, { format: THREE.RedFormat, type: THREE.UnsignedByteType, depthBuffer: true, generateMipmaps: false });
    const depth = new THREE.DepthTexture(1, 1);
    depth.compareFunction = THREE.LessCompare;
    depth.minFilter = THREE.LinearFilter;
    depth.magFilter = THREE.LinearFilter;
    this._stand.depthTexture = depth;
    this._cleared = false;
    this.map = texture(depth);
    this.matrix = uniform(new THREE.Matrix4()).setGroup(renderGroup);
    this.size = uniform(new THREE.Vector2(1, 1)).setGroup(renderGroup);
    this.bias = uniform(0).setGroup(renderGroup);
    /** How much of the sun a shadowed point still gets taken away: three's `shadow.intensity` (sky.js). */
    this.strength = uniform(0).setGroup(renderGroup);
    /** True once the real map is bound. */
    this.active = false;
    this._nodes = new WeakMap();
  }

  /**
   * TSL: the sun's visibility at a point of the map, 1 lit, down to
   * 1 - strength in the map's shadow; 1 everywhere until the map exists.
   * @param mapPosition  TSL vec3, the point in the MAP's space
   */
  node(mapPosition) {
    let n = this._nodes.get(mapPosition);
    if (n) return n;
    const sc = this.matrix.mul(vec4(mapPosition, 1));
    const uvz = sc.xyz.div(sc.w);
    const uv = vec2(uvz.x, uvz.y.oneMinus());
    // three's matrix leaves depth in [0.5, 1] on WebGPU (AnalyticLightNode).
    const ref = (this.webgpu ? uvz.z.mul(2).sub(1) : uvz.z).sub(this.bias);
    // A 3 x 3 tent out of four bilinear comparison taps (bodyShadows.js does
    // the same), on a grid FILTER_TEXELS of the map's texels apart.
    const cell = this.size.div(FILTER_TEXELS);
    const t = uv.mul(cell);
    const base = floor(t.add(0.5));
    const s = t.add(0.5).sub(base);
    const corner = base.sub(0.5);
    const w0 = vec2(3).sub(s.mul(2));
    const w1 = vec2(1).add(s.mul(2));
    const o0 = vec2(2).sub(s).div(w0).sub(1);
    const o1 = s.div(w1).add(1);
    const tap = (ox, oy) => this.map.uv(clamp(corner.add(vec2(ox, oy)).div(cell), vec2(0), vec2(1))).compare(ref);
    const lit = add(
      tap(o0.x, o0.y).mul(w0.x.mul(w0.y)),
      tap(o1.x, o0.y).mul(w1.x.mul(w0.y)),
      tap(o0.x, o1.y).mul(w0.x.mul(w1.y)),
      tap(o1.x, o1.y).mul(w1.x.mul(w1.y))
    ).div(16);
    const inside = uv.x.greaterThanEqual(0).and(uv.x.lessThanEqual(1)).and(uv.y.greaterThanEqual(0)).and(uv.y.lessThanEqual(1)).and(ref.lessThanEqual(1));
    n = inside.select(mix(float(1), lit, this.strength), float(1));
    this._nodes.set(mapPosition, n);
    return n;
  }

  /**
   * Bind the light's current map and matrix. Call AFTER the world has drawn
   * this frame and before anything that reads the lookup: the map is redrawn
   * (and re-centred) inside the world's render, and a matrix one frame older
   * than its map slides the shadow off the gun for that frame.
   * @param {THREE.DirectionalLight|null} light
   */
  update(light) {
    if (!this._cleared && this.renderer) {
      // Once, so the stand-in has a GPU texture behind it before anything samples it.
      const prev = this.renderer.getRenderTarget();
      this.renderer.setRenderTarget(this._stand);
      this.renderer.clear();
      this.renderer.setRenderTarget(prev);
      this._cleared = true;
    }
    const shadow = light?.castShadow ? light.shadow : null;
    const depth = shadow?.map?.depthTexture || null;
    if (!depth || this.renderer?.shadowMap?.enabled === false) {
      if (this.active) this.map.value = this._stand.depthTexture;
      this.active = false;
      this.strength.value = 0;
      return;
    }
    if (this.map.value !== depth) this.map.value = depth;
    this.active = true;
    this.matrix.value.copy(shadow.matrix);
    this.size.value.set(shadow.mapSize.x, shadow.mapSize.y);
    this.bias.value = BIAS_UNITS / Math.max(1, shadow.camera.far - shadow.camera.near);
    this.strength.value = shadow.intensity ?? 1;
  }

  dispose() {
    this._stand.dispose();
  }
}
