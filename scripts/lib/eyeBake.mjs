// ---------------------------------------------------------------------------
// scripts/lib/eyeBake.mjs
// `F_EYEBALLS`: paint a character's eyes into its colour map.
//
// A CS2 face has no eyes in its colour texture. Where the eyes are, the sheet
// holds a blank white almond, and `csgo_character.vfx` fills it in at draw
// time: `g_tEyeMask1` says which texels are eye, `g_tEyeAlbedo1` is one eyeball
// seen from the front (sclera, veins, iris, no pupil), and the shader projects
// that onto the surface from the model's `eyeball_l` / `eyeball_r` bones, then
// draws the pupil. Without that pass a face has two white ovals, which is what
// the first packs shipped.
//
// The projection needs nothing a running game has and a packer lacks: the bones
// sit still in the head, so the same picture can be painted once, in texture
// space, and shipped in the colour map. The eyes then look straight ahead for
// good, which at the distance a player is seen from is all they ever did.
//
// Pure maths over raw pixel buffers, so it is tested without sharp or a glb.
// ---------------------------------------------------------------------------

import { Vector3 } from 'three';

/** How far past its radius a surface may sit and still be the eyeball (lids and lashes are not). */
const SURFACE_MAX = 2.2;
/** Texels a triangle is grown by when rasterised, so the sheet's filtered edges are painted too. */
const GROW = 1.0;
/** The pupil, linear-ish sRGB bytes. Not pure black: a cornea always returns something. */
const PUPIL_RGB = [10, 8, 8];

/**
 * What `g_flEyePupilSize1` is a share of: the iris' width, not its radius.
 *
 * The shader's source is not in the game files, so this is read off the one
 * number there is. Phoenix ships 0.156 against an iris that measures 12 mm
 * across in the eyeball texture. As a share of the width that is a 3.8 mm pupil,
 * an eye in daylight. As a share of the radius it is 1.9 mm, a pinprick in a
 * brown disc, and as texture space it would cover four fifths of the iris.
 */
const PUPIL_OF_IRIS_WIDTH = 2;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Bilinear read of one texel, clamped at the edges. Writes `ch` channels into `out`. */
function sample(img, u, v, out) {
  const { data, width: w, height: h, channels: c } = img;
  const x = Math.min(w - 1, Math.max(0, u * w - 0.5));
  const y = Math.min(h - 1, Math.max(0, v * h - 0.5));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  for (let k = 0; k < out.length; k++) {
    const kk = Math.min(k, c - 1);
    const a = data[(y0 * w + x0) * c + kk] * (1 - fx) + data[(y0 * w + x1) * c + kk] * fx;
    const b = data[(y1 * w + x0) * c + kk] * (1 - fx) + data[(y1 * w + x1) * c + kk] * fx;
    out[k] = a * (1 - fy) + b * fy;
  }
  return out;
}

/**
 * The iris' radius in the eyeball texture, as a fraction of its width.
 *
 * The albedo's alpha is the iris disc (measured: opaque inside, clear outside,
 * a two-texel edge), so its area gives the radius without a threshold on
 * colour. Falls back to the fifth of the width these textures are drawn at.
 */
export function irisRadiusOf(eye) {
  const { data, width: w, height: h, channels: c } = eye;
  if (c < 4) return 0.195;
  let area = 0;
  for (let i = 3; i < data.length; i += c) area += data[i] / 255;
  const r = Math.sqrt(area / Math.PI) / w;
  return r > 0.05 && r < 0.45 && w === h ? r : 0.195;
}

/**
 * Paint the eyes into `base`, in place.
 *
 * @param {object} o
 * @param {{data:Uint8Array|Buffer,width:number,height:number,channels:number}} o.base  colour map (3 or 4 channels)
 * @param {{data,width,height,channels}} o.mask  `g_tEyeMask1`: red is how much of the texel is eye
 * @param {{data,width,height,channels}} o.eye   `g_tEyeAlbedo1`
 * @param {Array<{position:ArrayLike<number>, uv:ArrayLike<number>, index:ArrayLike<number>|null}>} o.prims
 *        the meshes wearing the material: positions in mesh space, three floats a vertex; uvs two
 * @param {Array<{toEye:import('three').Matrix4, target:Vector3, up:Vector3}>} o.eyes
 *        per eyeball: mesh space → the eyeball's own space (its centre at the origin), where it
 *        looks (a point in that space) and which way is up (a direction in that space)
 * @param {number} o.radius       `g_flEyeBallRadius1`, in the eyeball space's units
 * @param {number} [o.irisSize]   `g_flEyeIrisSize1`
 * @param {number} [o.pupil]      `g_flEyePupilSize1`: the pupil's radius over the iris' width (see PUPIL_OF_IRIS_WIDTH)
 * @param {number[]} [o.walleye]  degrees each eye is turned away from the other, per eye
 * @returns {{texels:number, eyes:Array<{texels:number, near:number, far:number}>}} what was painted
 */
export function bakeEyes(o) {
  const { base, mask, eye, prims, eyes, radius } = o;
  const irisSize = o.irisSize > 0 ? o.irisSize : 1;
  const pupilFrac = o.pupil > 0 ? o.pupil : 0.15;
  const W = base.width;
  const H = base.height;
  const span = 2 * radius * irisSize; // what one width of the eyeball texture covers
  const irisR = irisRadiusOf(eye) * span;
  const pupilR = pupilFrac * PUPIL_OF_IRIS_WIDTH * irisR;
  const pupilEdge = Math.max(pupilR * 0.18, span / eye.width);

  // Each eye's frame, in its own space: forward at what it looks at, turned
  // outward by its walleye; right and up square to that.
  const frames = eyes.map((e, i) => {
    const f = e.target.clone().normalize();
    const up0 = e.up.clone().normalize();
    let r = new Vector3().crossVectors(f, up0).normalize();
    // Outward: away from the other eye, measured in this eye's space.
    const other = eyes.length > 1 ? eyes[(i + 1) % eyes.length] : null;
    let out = 0;
    if (other) {
      // The other eye's centre is mesh-space origin-of-other mapped into this eye's space.
      const c = new Vector3().applyMatrix4(other.toEye.clone().invert()).applyMatrix4(e.toEye);
      out = Math.sign(-c.dot(r)) || 0;
    }
    const w = (((o.walleye && o.walleye[i]) || 0) * Math.PI) / 180;
    if (w && out) {
      f.multiplyScalar(Math.cos(w))
        .addScaledVector(r, out * Math.sin(w))
        .normalize();
      r = new Vector3().crossVectors(f, up0).normalize();
    }
    const u = new Vector3().crossVectors(r, f).normalize();
    return { toEye: e.toEye, f, r, u };
  });

  const painted = new Uint8Array(W * H);
  const stats = eyes.map(() => ({ texels: 0, near: Infinity, far: 0 }));
  const p = new Vector3();
  const local = new Vector3();
  const m4 = [0];
  const rgb = [0, 0, 0];
  let total = 0;

  const paint = (px, py, w0, w1, w2, P, i0, i1, i2) => {
    const idx = py * W + px;
    if (painted[idx]) return;
    const u = (px + 0.5) / W;
    const v = (py + 0.5) / H;
    const m = sample(mask, u, v, m4)[0] / 255;
    if (m <= 0.004) return;
    p.set(
      P[i0 * 3] * w0 + P[i1 * 3] * w1 + P[i2 * 3] * w2,
      P[i0 * 3 + 1] * w0 + P[i1 * 3 + 1] * w1 + P[i2 * 3 + 1] * w2,
      P[i0 * 3 + 2] * w0 + P[i1 * 3 + 2] * w1 + P[i2 * 3 + 2] * w2
    );
    // The nearer eyeball owns the texel.
    let best = -1;
    let bestD = Infinity;
    let bx = 0;
    let by = 0;
    for (let k = 0; k < frames.length; k++) {
      local.copy(p).applyMatrix4(frames[k].toEye);
      const d = local.length();
      if (d < bestD) {
        bestD = d;
        best = k;
        bx = local.dot(frames[k].r);
        by = local.dot(frames[k].u);
      }
    }
    if (best < 0 || bestD > radius * SURFACE_MAX) return;
    sample(eye, clamp01(0.5 + bx / span), clamp01(0.5 - by / span), rgb);
    // The pupil: a soft-edged disc at the middle of the iris.
    const k = clamp01((Math.hypot(bx, by) - (pupilR - pupilEdge)) / (2 * pupilEdge));
    const s = 1 - k * k * (3 - 2 * k);
    const c = base.channels;
    for (let ch = 0; ch < 3; ch++) {
      const col = rgb[ch] * (1 - s) + PUPIL_RGB[ch] * s;
      base.data[idx * c + ch] = Math.round(base.data[idx * c + ch] * (1 - m) + col * m);
    }
    painted[idx] = 1;
    total++;
    const st = stats[best];
    st.texels++;
    if (bestD < st.near) st.near = bestD;
    if (bestD > st.far) st.far = bestD;
  };

  // Twice over: first every texel whose centre is inside a triangle, then the
  // ring of texels just outside the eye's own triangles, which a filtered read
  // of the sheet blends in. In that order so a grown triangle never paints a
  // texel that properly belongs to its neighbour.
  for (const grow of [0, GROW])
    for (const prim of prims) {
      const P = prim.position;
      const UV = prim.uv;
      const n = prim.index ? prim.index.length : P.length / 3;
      for (let t = 0; t + 2 < n; t += 3) {
        const i0 = prim.index ? prim.index[t] : t;
        const i1 = prim.index ? prim.index[t + 1] : t + 1;
        const i2 = prim.index ? prim.index[t + 2] : t + 2;
        const x0 = UV[i0 * 2] * W;
        const y0 = UV[i0 * 2 + 1] * H;
        const x1 = UV[i1 * 2] * W;
        const y1 = UV[i1 * 2 + 1] * H;
        const x2 = UV[i2 * 2] * W;
        const y2 = UV[i2 * 2 + 1] * H;
        const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2) - grow));
        const maxX = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2) + grow));
        const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2) - grow));
        const maxY = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2) + grow));
        if (maxX < minX || maxY < minY) continue;
        // Not an eye triangle: the mask is empty at its corners and its middle.
        const mu = (x0 + x1 + x2) / 3 / W;
        const mv = (y0 + y1 + y2) / 3 / H;
        if (
          sample(mask, mu, mv, m4)[0] < 1 &&
          sample(mask, x0 / W, y0 / H, m4)[0] < 1 &&
          sample(mask, x1 / W, y1 / H, m4)[0] < 1 &&
          sample(mask, x2 / W, y2 / H, m4)[0] < 1
        )
          continue;
        const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
        if (Math.abs(area) < 1e-9) continue;
        // A texel centre this far outside an edge still counts (`grow` texels, in barycentric terms).
        const tol0 = (-grow * Math.hypot(x2 - x1, y2 - y1)) / Math.abs(area) - 1e-9;
        const tol1 = (-grow * Math.hypot(x0 - x2, y0 - y2)) / Math.abs(area) - 1e-9;
        const tol2 = (-grow * Math.hypot(x1 - x0, y1 - y0)) / Math.abs(area) - 1e-9;
        for (let py = minY; py <= maxY; py++) {
          for (let px = minX; px <= maxX; px++) {
            const cx = px + 0.5;
            const cy = py + 0.5;
            const w0 = ((x1 - cx) * (y2 - cy) - (x2 - cx) * (y1 - cy)) / area;
            const w1 = ((x2 - cx) * (y0 - cy) - (x0 - cx) * (y2 - cy)) / area;
            const w2 = 1 - w0 - w1;
            if (w0 < tol0 || w1 < tol1 || w2 < tol2) continue;
            paint(px, py, w0, w1, w2, P, i0, i1, i2);
          }
        }
      }
    }
  return { texels: total, eyes: stats };
}
