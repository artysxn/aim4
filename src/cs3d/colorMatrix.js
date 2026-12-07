/**
 * The csgo_environment colour matrices, as the game's material expressions
 * build them (ValveResourceFormat VfxEvalFunctions.MatrixColorCorrect2 /
 * MatrixColorTint2, MIT). The shader reads two per layer:
 *
 *   g_mTextureAdjust      = MatrixColorCorrect2((contrast, saturation, brightness), TextureAverageColor(color))
 *   g_mTextureColorAdjust = MatrixMultiply(MatrixColorTint2(tint, 1), g_mTextureAdjust)
 *
 * i.e. correct, then tint. Both act on the linear texel.
 *
 * What they do, in words:
 *   - contrast scales about the texture's average colour, then brightness
 *     multiplies;
 *   - saturation scales chroma in a space where the luminance axis is Z. The
 *     game's "luminance" there is v·L̂² (L̂ the unit BT.709-1 weights), which is
 *     nearly the green channel: a saturation of 0 gives 0.08 R + 0.91 G + 0.01 B;
 *   - the tint is NOT a multiply. It pulls the colour's chroma toward the
 *     tint's by the tint's own saturation s = (max − min) / max, and its
 *     luminance toward the tint's by s². A near-white tint barely moves
 *     anything (Nuke's asphalt [1, 0.96, 0.9]: s 0.10); a rust tint
 *     [0.13, 0.05, 0.01] (s 0.92) makes the layer nearly that colour.
 *
 * Matrices here are System.Numerics' (row vector, v · M, translation in the
 * fourth row), built in the order the VRF source writes them; the result is
 * returned as three rows and an offset for column use: out = rows · rgb + off.
 */

/** BT.709-1, as the game shaders use them (VRF MathUtils.LuminanceWeights). */
const LUM = [0.2125, 0.7154, 0.0721];
const LUM_LEN = Math.hypot(...LUM);
const LN = LUM.map((x) => x / LUM_LEN);

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function mul(a, b) {
  const o = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) for (let k = 0; k < 4; k++) o[r * 4 + c] += a[r * 4 + k] * b[k * 4 + c];
  return o;
}

function transpose(m) {
  const o = new Array(16);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) o[c * 4 + r] = m[r * 4 + c];
  return o;
}

function translation(x, y, z) {
  const m = identity();
  m[12] = x;
  m[13] = y;
  m[14] = z;
  return m;
}

function scale(x, y = x, z = x) {
  const m = identity();
  m[0] = x;
  m[5] = y;
  m[10] = z;
  return m;
}

/** System.Numerics Matrix4x4.CreateFromAxisAngle. */
function axisAngle([x, y, z], angle) {
  const sa = Math.sin(angle);
  const ca = Math.cos(angle);
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  return [
    xx + ca * (1 - xx), xy - ca * xy + sa * z, xz - ca * xz - sa * y, 0,
    xy - ca * xy - sa * z, yy + ca * (1 - yy), yz - ca * yz + sa * x, 0,
    xz - ca * xz + sa * y, yz - ca * yz - sa * x, zz + ca * (1 - zz), 0,
    0, 0, 0, 1
  ];
}

/** Vector3.Transform(v, M): the row vector (v, 1) times M. */
export function transformPoint(v, m) {
  return [0, 1, 2].map((c) => v[0] * m[c] + v[1] * m[4 + c] + v[2] * m[8 + c] + m[12 + c]);
}

/** The rotation taking the luminance axis onto Z (VRF CreateLuminanceRotation). */
const ROT = (() => {
  const cross = [LN[1] * 1 - LN[2] * 0, LN[2] * 0 - LN[0] * 1, LN[0] * 0 - LN[1] * 0];
  const len = Math.hypot(...cross);
  const angle = Math.atan2(len, LN[2]);
  return axisAngle(cross.map((v) => v / len), angle);
})();

/** MatrixColorCorrect2's row-vector chain (not transposed): contrast about `pivot`, brightness, saturation. */
export function correctChain(contrast, saturation, brightness, pivot) {
  let m = mul(mul(translation(-pivot[0], -pivot[1], -pivot[2]), scale(contrast)), translation(...pivot));
  m = mul(m, scale(brightness));
  m = mul(m, scale(LN[0], LN[1], LN[2]));
  m = mul(m, ROT);
  m = mul(m, scale(saturation, saturation, 1));
  m = mul(m, transpose(ROT));
  m = mul(m, scale(1 / LN[0], 1 / LN[1], 1 / LN[2]));
  return m;
}

/** MatrixColorTint2's row-vector chain (not transposed). */
export function tintChain(rgb, strength = 1) {
  const hi = Math.max(...rgb);
  const lo = Math.min(...rgb);
  const sat = hi === 0 ? 0 : (hi - lo) / hi;
  const lumScale = scale(LN[0], LN[1], LN[2]);
  const toRot = mul(lumScale, ROT);
  const gray = transformPoint(rgb, toRot);
  const desatXY = 1 - sat;
  const satFactor = 1 - sat * sat * strength;
  let m = toRot;
  m = mul(m, translation(-gray[0], -gray[1], 0));
  m = mul(m, scale(desatXY, desatXY, satFactor));
  m = mul(m, translation(gray[0], gray[1], (1 - satFactor) * gray[2]));
  m = mul(m, transpose(ROT));
  m = mul(m, scale(1 / LN[0], 1 / LN[1], 1 / LN[2]));
  return m;
}

/** A row-vector chain as column rows + offset: out[j] = rows[j] · rgb + off[j]. */
function toRows(m) {
  return {
    rows: [0, 1, 2].map((j) => [m[j], m[4 + j], m[8 + j]]),
    off: [m[12], m[13], m[14]]
  };
}

/**
 * Both of a layer's matrices. `cc`: { con, sat, bri, tint? } as the pack
 * writes it (tint raw from the vmat, as the expression reads it); `pivot`:
 * the colour texture's average, linear.
 * @returns {{ adjust: {rows:number[][], off:number[]}, colorAdjust: {rows:number[][], off:number[]} }}
 */
export function layerColorMatrices(cc, pivot) {
  const correct = correctChain(cc.con ?? 1, cc.sat ?? 1, cc.bri ?? 1, pivot);
  const both = cc.tint ? mul(correct, tintChain(cc.tint, 1)) : correct;
  return { adjust: toRows(correct), colorAdjust: toRows(both) };
}

/** Apply a { rows, off } transform to an rgb triple (tests, and the CPU side). */
export function applyRows(t, rgb) {
  return t.rows.map((r, j) => r[0] * rgb[0] + r[1] * rgb[1] + r[2] * rgb[2] + t.off[j]);
}
