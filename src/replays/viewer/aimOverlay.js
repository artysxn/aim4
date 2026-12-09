// ---------------------------------------------------------------------------
// replays/viewer/aimOverlay.js
// The aim trainer's replay analysis, drawn over the 3D demo view.
//
// What is drawn and in which colours is the trainer's (UIOverlay
// _renderAnalysis): the green line from the crosshair to the nearest visible
// enemy (to the head, or to the edge of the part of them in sight), the red
// trail of a flick in progress, the blue line a flick is on,
// and the flick and click calls beside the crosshair for a second. The stats
// the trainer keeps in a corner panel sit in a strip under the clock here,
// where the 3D view has no other furniture.
//
// Positions are the scene's (Source units, y up), which is also the frame
// the analysis works in, so a target projects through the view's own camera.
// ---------------------------------------------------------------------------

/** The trainer's toggles, in its order, with its labels. */
export const AIM_TOGGLES = [
  ['optimalPath', 'Optimal path'],
  ['flicks', 'Flick adjustments'],
  ['trajectory', 'Trajectory'],
  ['tension', 'Tension'],
  ['clickTiming', 'Click timing'],
  ['flickSpeed', 'Flick speed'],
  ['flickAccuracy', 'Flick accuracy']
];

const GREEN = '#3ddc6b';
const ORANGE = '#f5a623';
const BLUE = '#46c8ff';
const RED = '#f54a4a';
const MOTION = {
  idle: ['Idle', '#8a8a8a'],
  tracking: ['Tracking', '#35e06a'],
  flicking: ['Flicking', ORANGE],
  reacting: ['Reacting', '#f52525']
};
/** How long a flick or click call stays up, and the last part of that it fades over. */
const LABEL_MS = 1200;
const FADE_MS = 400;
const LABEL_LINE = 18;
/** Calls sit this far either side of the crosshair: flicks right, clicks left. */
const LABEL_GAP = 52;

/** A world point through the camera to CSS pixels, or null behind it. */
function project(camera, x, y, z, w, h, out) {
  const m = camera.matrixWorldInverse.elements;
  const p = camera.projectionMatrix.elements;
  const vx = m[0] * x + m[4] * y + m[8] * z + m[12];
  const vy = m[1] * x + m[5] * y + m[9] * z + m[13];
  const vz = m[2] * x + m[6] * y + m[10] * z + m[14];
  const cw = p[3] * vx + p[7] * vy + p[11] * vz + p[15];
  if (cw <= 1e-6) return null;
  const cx = p[0] * vx + p[4] * vy + p[8] * vz + p[12];
  const cy = p[1] * vx + p[5] * vy + p[9] * vz + p[13];
  out.x = ((cx / cw) * 0.5 + 0.5) * w;
  out.y = ((-cy / cw) * 0.5 + 0.5) * h;
  return out;
}

/** The engine's camera angles as a unit direction (three.js YXZ, looking down -z). */
function dirFromAngles(pitch, yaw) {
  const cp = Math.cos(pitch);
  return [-Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp];
}

/** From (x0, y0) along (dx, dy) to the edge of a w x h box. */
function toEdge(x0, y0, dx, dy, w, h) {
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return null;
  const ux = dx / len;
  const uy = dy / len;
  let best = 0;
  if (Math.abs(ux) > 1e-6) best = Math.max(best, (0 - x0) / ux, (w - x0) / ux);
  if (Math.abs(uy) > 1e-6) best = Math.max(best, (0 - y0) / uy, (h - y0) / uy);
  return best > 0 ? { x: x0 + ux * best, y: y0 + uy * best } : null;
}

function line(ctx, x0, y0, x1, y1, color, width) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
}

const cell = (k, v, color = '') =>
  `<div class="c3-aim-cell"><span class="c3-aim-k">${k}</span><span class="c3-aim-v"${color ? ` style="color:${color}"` : ''}>${v}</span></div>`;
const trio = (over, good, under) =>
  `<span class="c3-aim-over">${over}↑</span><span class="c3-aim-good">${good}✓</span><span class="c3-aim-under">${under}↓</span>`;

/** The strip's markup for one sample and the toggles. */
export function aimStatsHtml(s, on) {
  const [motion, motionColor] = MOTION[s.motionState] || MOTION.idle;
  const out = [
    cell('Motion', motion, motionColor),
    cell('Crosshair', s.onTarget ? 'On target' : 'Off target', s.onTarget ? '#35e06a' : ''),
    cell('This target', String(s.adjustmentsSinceKill ?? 0)),
    cell('Adjustments', String(s.adjustmentsTotal ?? 0))
  ];
  if (on.flicks) out.push(cell('Flicks', trio(s.flicks.over, s.flicks.accurate, s.flicks.under)));
  if (on.flickSpeed) out.push(cell('Flick speed', s.flicksMeasured ? `${s.flickSpeedMsPerDeg.toFixed(1)} ms/°` : '-'));
  if (on.flickAccuracy) out.push(cell('Flick acc', s.flicksMeasured ? `${s.flickAccuracyPct.toFixed(0)}%` : '-'));
  if (on.tension) out.push(cell('Tension', `${s.tensionPct.toFixed(0)}%`));
  if (on.clickTiming) {
    const c = s.clicks;
    const n = c.early + c.accurate + c.late;
    out.push(cell('Clicks', trio(c.early, c.accurate, c.late)));
    out.push(cell('Click acc', n ? `${s.clickAccuracyPct.toFixed(0)}%` : '-'));
  }
  return out.join('');
}

/**
 * A canvas over the 3D view and the stats strip, mounted into `container`
 * (the element the 3D canvas fills).
 */
export function createAimOverlay(container) {
  const canvas = document.createElement('canvas');
  canvas.className = 'c3-aim-canvas';
  canvas.hidden = true;
  const strip = document.createElement('div');
  strip.className = 'c3-aim-stats';
  strip.hidden = true;
  container.append(canvas, strip);
  const ctx = canvas.getContext('2d');
  /** Calls beside the crosshair: { text, side, color, until, stack }. */
  let labels = [];
  let stripHtml = '';
  let drawn = false;
  const pt = { x: 0, y: 0 };

  function size() {
    const w = container.clientWidth || 1;
    const h = container.clientHeight || 1;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h };
  }

  function clear() {
    if (!drawn) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    drawn = false;
  }

  function pushLabel(label) {
    for (const l of labels) if (l.side === label.side) l.stack = (l.stack || 0) + 1;
    label.stack = 0;
    labels.push(label);
  }

  return {
    /**
     * One frame. `sample` is DemoAimAnalytics.sampleAtDemoTick's, or null
     * while it catches up after a jump: the strip then dims and keeps its
     * numbers, and nothing is drawn over the view. `draw` false keeps to
     * the strip: the camera is not the player's eye (third person).
     */
    render(sample, camera, on, nowMs = performance.now(), draw = true) {
      strip.hidden = false;
      canvas.hidden = !draw;
      strip.classList.toggle('is-busy', !sample);
      if (!sample) {
        labels = [];
        clear();
        if (!stripHtml) {
          stripHtml = '<div class="c3-aim-cell"><span class="c3-aim-k">Aim analysis</span><span class="c3-aim-v">Measuring</span></div>';
          strip.innerHTML = stripHtml;
        }
        return;
      }
      const html = aimStatsHtml(sample, on);
      if (html !== stripHtml) {
        stripHtml = html;
        strip.innerHTML = html;
      }

      clear();
      if (!draw) {
        labels = [];
        return;
      }
      const { w, h } = size();
      const eye = camera.matrixWorld.elements;
      const ex = eye[12];
      const ey = eye[13];
      const ez = eye[14];
      // The path ends at the head, or at the edge of the part of them in
      // sight (DemoAimAnalytics.aimPointAt); without one, the analysis's target.
      const t = sample.aim || sample.target;
      const refDist = t ? Math.hypot(t.x - ex, t.y - ey, t.z - ez) || 10 : 10;
      const along = (d) => project(camera, ex + d[0] * refDist, ey + d[1] * refDist, ez + d[2] * refDist, w, h, pt);
      // The crosshair is wherever the camera points, which is the middle of
      // the screen until scroll zooms the view off centre.
      const aim = along([-eye[8], -eye[9], -eye[10]]);
      const cx = aim ? aim.x : w / 2;
      const cy = aim ? aim.y : h / 2;

      if (on.optimalPath) {
        if (t && project(camera, t.x, t.y, t.z, w, h, pt)) {
          line(ctx, cx, cy, pt.x, pt.y, GREEN, 2.5);
          drawn = true;
        }
        let prev = null;
        for (const a of sample.flickTrail || []) {
          if (!along(dirFromAngles(a.pitch, a.yaw))) continue;
          if (prev) line(ctx, prev.x, prev.y, pt.x, pt.y, RED, 2.5);
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 1.25, 0, Math.PI * 2);
          ctx.fillStyle = RED;
          ctx.fill();
          prev = { x: pt.x, y: pt.y };
          drawn = true;
        }
      }

      if (on.trajectory && sample.flickActive && sample.flickStartDir && along(sample.flickStartDir)) {
        const sx = pt.x;
        const sy = pt.y;
        line(ctx, sx, sy, cx, cy, BLUE, 2);
        const edge = toEdge(cx, cy, cx - sx, cy - sy, w, h);
        if (edge) line(ctx, cx, cy, edge.x, edge.y, BLUE, 2);
        drawn = true;
      }

      for (const ev of sample.flashEvents || []) {
        if (ev.type === 'flick' && on.flicks) {
          const color = ev.bucket === 'accurate' ? GREEN : ev.bucket === 'over' ? ORANGE : BLUE;
          pushLabel({ text: ev.text, side: 'right', color, until: nowMs + LABEL_MS });
        }
        if (ev.type === 'click' && on.clickTiming) {
          const color = ev.kind === 'accurate' ? GREEN : ev.kind === 'early' ? ORANGE : BLUE;
          pushLabel({ text: ev.text, side: 'left', color, until: nowMs + LABEL_MS });
        }
      }
      labels = labels.filter((l) => l.until > nowMs);
      if (labels.length) {
        ctx.font = '600 14px "aim4 Inter", Inter, system-ui, sans-serif';
        ctx.textBaseline = 'middle';
        ctx.shadowColor = 'rgba(0, 0, 0, 0.7)';
        ctx.shadowBlur = 3;
        for (const l of labels) {
          ctx.globalAlpha = Math.min(1, (l.until - nowMs) / FADE_MS);
          ctx.fillStyle = l.color;
          ctx.textAlign = l.side === 'right' ? 'left' : 'right';
          ctx.fillText(l.text, l.side === 'right' ? cx + LABEL_GAP : cx - LABEL_GAP, cy - 6 - l.stack * LABEL_LINE);
        }
        ctx.globalAlpha = 1;
        ctx.shadowBlur = 0;
        drawn = true;
      }
    },

    /** Off screen: another mode, the radar, or the analysis switched off. */
    hide() {
      if (strip.hidden && canvas.hidden) return;
      strip.hidden = true;
      canvas.hidden = true;
      labels = [];
      clear();
    },

    /** A new player or round: the strip's numbers are someone else's. */
    reset() {
      labels = [];
      stripHtml = '';
      strip.innerHTML = '';
      clear();
    },

    /** For a capture: the canvas, when it has something on it. */
    get canvas() {
      return canvas.hidden ? null : canvas;
    },

    dispose() {
      canvas.remove();
      strip.remove();
    }
  };
}
