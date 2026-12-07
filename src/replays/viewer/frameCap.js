// ---------------------------------------------------------------------------
// replays/viewer/frameCap.js
// The 3D view's FPS cap (graphics3d.fpsCap): which of the display's frames
// get drawn so the view holds the cap on average.
// ---------------------------------------------------------------------------

/** The menu's choices. 0 is no cap: every frame the display gives. */
export const FPS_CAPS = [0, 30, 60, 90, 120, 144, 165, 240];

/** A stored cap as one of the choices: the nearest one, or 0 when unset or not a number. */
export function capOf(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  let best = FPS_CAPS[1];
  for (const c of FPS_CAPS) if (c && Math.abs(c - n) < Math.abs(best - n)) best = c;
  return best;
}

/**
 * Frames are drawn on a fixed beat of 1000 / cap ms. The display's frames land
 * between beats, so one a little early (within 15% of a beat, 2 ms at most)
 * still counts, or a cap at the display's own rate would drop frames on
 * jitter. Each drawn frame moves the beat on by one, which holds the average
 * at the cap; after a stall the beat starts again from now.
 */
export function createFrameCap() {
  let nextAt = 0;
  return {
    /** Should the frame at `now` (ms) be drawn under `cap` (a capOf value)? */
    due(now, cap) {
      if (!cap) {
        nextAt = 0;
        return true;
      }
      const beat = 1000 / cap;
      if (now < nextAt - Math.min(2, beat * 0.15)) return false;
      nextAt = now - nextAt > beat ? now + beat : nextAt + beat;
      return true;
    },
    /** Start the beat again (the loop stopped). */
    reset() {
      nextAt = 0;
    }
  };
}
