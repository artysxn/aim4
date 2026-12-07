/**
 * Device limits the map's shaders need above WebGPU's defaults.
 *
 * A three-layer csgo_environment_blend with its shared colour overlay samples
 * 17 textures in one fragment shader (three layers' colour, normal and tint
 * mask, the ORM, heights, the overlay, the bake, its directional atlas, the
 * sun mask, the sky probe, ...). WebGPU's default per-stage limit is 16, so
 * those pipelines failed to build and the whole frame's command buffer was
 * thrown away with them. Nearly every desktop adapter allows far more (48 on
 * this machine); it has to be asked for when the device is created.
 *
 * Usage: pass the same object as `requiredLimits` to WebGPURenderer, and
 * await `raiseGpuLimits(obj)` before `renderer.init()`. three reads it when it
 * requests the device.
 */

/** How many a map shader may need; the most any material on the seven maps uses is 17. */
const WANT_SAMPLED = 32;

/** The default every WebGPU device has without asking. */
export const DEFAULT_SAMPLED_TEXTURES = 16;

/** Fill `target` with the limits worth raising, from what this machine's adapter allows. */
export async function raiseGpuLimits(target) {
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    // three gives every texture its own sampler, so both limits go up together.
    for (const key of ['maxSampledTexturesPerShaderStage', 'maxSamplersPerShaderStage']) {
      const max = adapter?.limits?.[key] || 0;
      if (max > DEFAULT_SAMPLED_TEXTURES) target[key] = Math.min(max, WANT_SAMPLED);
    }
  } catch {
    /* no WebGPU: the WebGL fallback has limits of its own */
  }
  return target;
}

/** Textures one fragment shader may sample on this renderer. */
export function sampledTextureBudget(renderer) {
  const backend = renderer?.backend;
  const lim = backend?.device?.limits;
  if (lim) return Math.min(lim.maxSampledTexturesPerShaderStage || DEFAULT_SAMPLED_TEXTURES, lim.maxSamplersPerShaderStage || DEFAULT_SAMPLED_TEXTURES);
  const gl = backend?.gl;
  if (gl) return gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) || DEFAULT_SAMPLED_TEXTURES;
  return DEFAULT_SAMPLED_TEXTURES;
}
