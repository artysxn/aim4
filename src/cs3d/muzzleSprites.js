// ---------------------------------------------------------------------------
// src/cs3d/muzzleSprites.js
// The fire at the barrel: CS2's muzzle flash sprites, for a gun seen in first
// person (the viewmodel pass) and for one seen from outside (the world).
//
// The sprites, their sizes, rolls, alphas, tints and lives are the bullets
// pack's `muzzle` block (scripts/cs3d-decals.mjs reads them off the
// `weapon_muzzle_flash_*` systems). Each flash is one or two camera-facing
// quads that live for about 30 ms, which at 60 fps is two frames: the game's
// flash is that short too. The first frame after a shot always draws it at
// full strength, however long that frame was, so a slow frame cannot eat it.
//
// Like the tracers, every live quad is rebuilt on the CPU into one buffer with
// one additive material per instance: one draw and one pipeline, compiled on
// the first update rather than on the first shot.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import { attribute, float, texture, uv } from 'three/webgpu';

const MAX_QUADS = 24;

const PISTOLS = new Set(['glock', 'hkp2000', 'p250', 'fiveseven', 'tec9', 'cz75a', 'elite', 'deagle', 'revolver']);
const SMGS = new Set(['mac10', 'mp9', 'mp7', 'ump45', 'p90', 'bizon']);
const SHOTGUNS = new Set(['nova', 'xm1014', 'mag7', 'sawedoff']);
const SNIPERS = new Set(['awp', 'ssg08', 'scar20', 'g3sg1']);

/**
 * Which flash a gun makes, or null for none. The suppressed guns (M4A1-S,
 * USP-S, MP5-SD) draw no fire in CS2, only a puff of smoke, so they get none.
 *
 * @param {string|{name?:string}} weapon  pack name, with or without `weapon_`
 */
export function muzzleKind(weapon) {
  const w = String((typeof weapon === 'object' ? weapon?.name : weapon) || '')
    .toLowerCase()
    .replace(/^weapon_/, '');
  if (!w || w.includes('silencer') || w === 'mp5sd' || w.startsWith('knife') || w === 'taser') return null;
  if (PISTOLS.has(w)) return 'pistol';
  if (SMGS.has(w)) return 'smg';
  if (SHOTGUNS.has(w)) return 'shotgun';
  if (SNIPERS.has(w)) return 'sniper';
  return 'rifle';
}

const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _at = new THREE.Vector3();
const _corner = new THREE.Vector3();
const srgbToLinear = (c) => Math.pow(Math.max(0, c) / 255, 2.2);
const pick = (range, rand) => (Array.isArray(range) ? range[0] + (range[1] - range[0]) * rand() : Number(range) || 0);

export class MuzzleSprites {
  /**
   * @param {object} o
   * @param {import('./bulletPack.js').BulletAssets} o.assets
   * @param {'view'|'world'} [o.space]  which layer set to draw: the first-person
   *   `kinds` or the pack's `world` overrides
   * @param {boolean} [o.overlay]  drawn over everything (the viewmodel pass,
   *   where the flash sits on the barrel's tip and must not be cut by it)
   */
  constructor({ assets, space = 'world', overlay = false, rand = Math.random }) {
    this.assets = assets;
    this.space = space;
    this.overlay = overlay;
    this.rand = rand;
    this.root = new THREE.Group();
    this.root.name = `muzzle-${space}`;
    this.live = [];
    this.mesh = null;
    this._geo = null;
  }

  attach(parent) {
    if (parent && this.root.parent !== parent) parent.add(this.root);
    return this;
  }

  get ready() {
    return !!(this.assets?.ready && this.assets.muzzle && this.assets.manifest?.muzzle);
  }

  _layers(kind) {
    const m = this.assets.manifest.muzzle;
    if (this.space === 'world' && m.world?.[kind]) return m.world[kind];
    return m.kinds?.[kind] || null;
  }

  /**
   * One flash.
   *
   * @param {string|object} weapon
   * @param {THREE.Vector3|(() => THREE.Vector3|null)} at  scene-space position in
   *   this instance's space, or a function giving it each frame (the
   *   viewmodel's muzzle moves with the recoil animation)
   * @param {number} [scale]  multiplies every radius
   */
  fire(weapon, at, scale = 1) {
    if (!this.ready || !at) return false;
    const kind = muzzleKind(weapon);
    if (!kind) return false;
    const layers = this._layers(kind);
    if (!layers?.length) return false;
    const cells = this.assets.manifest.muzzle.cells || 3;
    while (this.live.length + layers.length > MAX_QUADS) this.live.shift();
    const flip = this.rand() < 0.5 ? -1 : 1;
    for (const l of layers) {
      const roll = l.roll >= 360 ? this.rand() * Math.PI * 2 : (pick([-l.roll, l.roll], this.rand) * Math.PI) / 180;
      const c0 = l.color || [255, 255, 255];
      const c1 = l.colorEnd || c0;
      this.live.push({
        at: typeof at === 'function' ? at : at.clone(),
        cell: l.cell,
        cells,
        radius: pick(l.radius, this.rand) * scale,
        roll: l.flipRoll ? roll * flip : roll,
        alpha: pick(l.alpha, this.rand) * (l.overbright || 1),
        c0: c0.map(srgbToLinear),
        c1: c1.map(srgbToLinear),
        life: Math.max(0.001, pick(l.life, this.rand)),
        fadeOut: Math.max(0.001, Number(l.fadeOut) || 0.02),
        age: 0
      });
    }
    return true;
  }

  _build() {
    if (this.mesh || !this.ready) return this.mesh;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAX_QUADS * 6 * 3), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(MAX_QUADS * 6 * 2), 2));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(MAX_QUADS * 6 * 3), 3));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    g.setDrawRange(0, 0);
    const mat = new THREE.MeshBasicNodeMaterial({
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: !this.overlay,
      side: THREE.DoubleSide,
      toneMapped: false,
      fog: false
    });
    // Additive, so the texture's colour IS the light; the per-vertex colour is
    // the layer's tint times its alpha, overbright and fade.
    mat.colorNode = texture(this.assets.muzzle, uv()).rgb.mul(attribute('color', 'vec3'));
    mat.opacityNode = float(1);
    this._geo = g;
    this.mesh = new THREE.Mesh(g, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
    this.mesh.name = 'muzzle-flash';
    this.root.add(this.mesh);
    return this.mesh;
  }

  /**
   * Draw every live flash facing `camera`, then age them.
   *
   * @param {number} dt
   * @param {THREE.Camera} camera
   */
  update(dt, camera) {
    if (!this.mesh) this._build();
    if (!this.mesh) return;
    const g = this._geo;
    const P = g.getAttribute('position').array;
    const U = g.getAttribute('uv').array;
    const C = g.getAttribute('color').array;
    camera.updateMatrixWorld();
    const e = camera.matrixWorld.elements;
    let v = 0;
    for (const s of this.live) {
      const p = typeof s.at === 'function' ? s.at() : s.at;
      if (!p) continue;
      _at.copy(p);
      const left = s.life - s.age;
      const fade = left < s.fadeOut ? Math.max(0, left / s.fadeOut) : 1;
      const k = Math.min(1, s.age / s.life);
      const a = s.alpha * fade;
      const cr = (s.c0[0] + (s.c1[0] - s.c0[0]) * k) * a;
      const cg = (s.c0[1] + (s.c1[1] - s.c0[1]) * k) * a;
      const cb = (s.c0[2] + (s.c1[2] - s.c0[2]) * k) * a;
      // The camera's own right and up, turned by the sprite's roll.
      const cos = Math.cos(s.roll);
      const sin = Math.sin(s.roll);
      _right.set(e[0], e[1], e[2]).normalize();
      _up.set(e[4], e[5], e[6]).normalize();
      const rx = (_right.x * cos + _up.x * sin) * s.radius;
      const ry = (_right.y * cos + _up.y * sin) * s.radius;
      const rz = (_right.z * cos + _up.z * sin) * s.radius;
      const ux = (_up.x * cos - _right.x * sin) * s.radius;
      const uy = (_up.y * cos - _right.y * sin) * s.radius;
      const uz = (_up.z * cos - _right.z * sin) * s.radius;
      const u0 = s.cell / s.cells;
      const u1 = (s.cell + 1) / s.cells;
      const corners = [
        [-1, -1, u0, 0],
        [1, -1, u1, 0],
        [1, 1, u1, 1],
        [-1, -1, u0, 0],
        [1, 1, u1, 1],
        [-1, 1, u0, 1]
      ];
      for (const [sx, sy, cu, cv] of corners) {
        _corner.set(_at.x + rx * sx + ux * sy, _at.y + ry * sx + uy * sy, _at.z + rz * sx + uz * sy);
        P[v * 3] = _corner.x;
        P[v * 3 + 1] = _corner.y;
        P[v * 3 + 2] = _corner.z;
        U[v * 2] = cu;
        U[v * 2 + 1] = cv;
        C[v * 3] = cr;
        C[v * 3 + 1] = cg;
        C[v * 3 + 2] = cb;
        v++;
      }
      if (v + 6 > MAX_QUADS * 6) break;
    }
    if (v < MAX_QUADS * 6) {
      P.fill(0, v * 3);
      C.fill(0, v * 3);
    }
    g.setDrawRange(0, v);
    for (const attr of Object.values(g.attributes)) attr.needsUpdate = true;
    // Aged AFTER the draw: a flash fired this frame is drawn once at full
    // strength whatever dt is.
    for (let i = this.live.length - 1; i >= 0; i--) {
      this.live[i].age += dt;
      if (this.live[i].age >= this.live[i].life) this.live.splice(i, 1);
    }
  }

  clear() {
    this.live.length = 0;
    if (this._geo) this._geo.setDrawRange(0, 0);
  }

  dispose() {
    this.mesh?.geometry.dispose();
    this.mesh?.material.dispose();
    this.root.removeFromParent();
    this.mesh = null;
    this._geo = null;
  }
}
