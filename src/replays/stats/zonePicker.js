// ---------------------------------------------------------------------------
// replays/stats/zonePicker.js
// The Database's Advanced Filters: one map's radar, where the map's painted
// zones are clicked on and off and rectangles or polygons are drawn, and a
// two-handle round timeline under it. It only edits a selection
// (zoneSelection.js) and reports it; the panel decides what the table shows.
//
// Points are turned into world units as they are drawn, through the radar
// calibration, so a selection means the same ground at any canvas size.
// ---------------------------------------------------------------------------

import { MAPS, mapHasLowerRadar } from '../shared/roundId.js';
import { RADAR_SIZE, radarToWorld, worldToRadar } from '../viewer/mapCalibration.js';
import { loadRadar } from '../viewer/radarRenderer.js';
import { pieceToRing, pointInPiece } from '../zones/zoneGeom.js';
import { positionsAtPoint } from '../zones/pointInZone.js';
import { positionZoneIndex, zoneRegions } from '../performance/zoneStats.js';
import { icon } from '../../ui/icons.js';
import { createRangeSlider } from '../../lib/rangeSlider.js';
import {
  ROUND_SECONDS_MAX,
  ZONE_SHAPES_MAX,
  cleanTime,
  emptySelection,
  sanitizeSelection,
  timeEdgeLabels,
  timeWindowLabel
} from './zoneSelection.js';

/** A drag shorter than this, in pixels, is a click and not a rectangle. */
const MIN_DRAG = 6;
/** A click this close to the first point closes the polygon. */
const CLOSE_PX = 10;
/** The timeline re-counts the table this long after a handle stops moving. */
const TIME_SETTLE_MS = 220;

const RED = 'rgba(255, 43, 54, 0.9)';
const RED_FILL = 'rgba(255, 43, 54, 0.26)';
const RED_FILL_HOT = 'rgba(255, 43, 54, 0.38)';
const LINE = 'rgba(242, 242, 242, 0.22)';
const DRAW = 'rgba(242, 242, 242, 0.95)';

/**
 * @param {object} opts
 * @param {(s: string) => string} opts.escapeHtml
 * @param {(sel: import('./zoneSelection.js').ZoneSelection) => void} opts.onChange
 * @param {() => void} [opts.onClose]
 */
export function createZonePicker({ escapeHtml, onChange, onClose = null }) {
  const el = document.createElement('div');
  el.className = 'st-zone-pop';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Advanced Filters');
  el.innerHTML = `
    <div class="st-zone-bar">
      <div class="rp-seg st-switch st-zone-tools" role="group" aria-label="Select by">
        <button type="button" class="rp-seg-btn active" data-zone-tool="zones">Zones</button>
        <button type="button" class="rp-seg-btn" data-zone-tool="rect">Rectangle</button>
        <button type="button" class="rp-seg-btn" data-zone-tool="poly">Polygon</button>
      </div>
      <div class="rp-seg st-switch st-zone-floor" role="group" aria-label="Floor" hidden>
        <button type="button" class="rp-seg-btn active" data-zone-floor="default">Upper</button>
        <button type="button" class="rp-seg-btn" data-zone-floor="lower">Lower</button>
      </div>
      <button type="button" class="st-zone-close" data-zone-close title="Close" aria-label="Close">${icon('close', { size: 20 })}</button>
    </div>
    <div class="st-zone-board"><canvas class="st-zone-canvas" aria-label="Map"></canvas><div class="st-zone-tip" hidden></div></div>
    <div class="st-zone-time">
      <span class="st-zone-time-edge" data-zone-time-from>Start</span>
      <div class="st-zone-time-slot"></div>
      <span class="st-zone-time-edge" data-zone-time-to>End</span>
    </div>
    <div class="st-zone-foot">
      <div class="st-zone-list"></div>
      <button type="button" class="btn btn-sm st-zone-clear" data-zone-clear hidden>${icon('filter-off', { size: 18, cls: 'mb-icon' })}<span>Clear</span></button>
    </div>`;

  const canvas = el.querySelector('canvas');
  const tipEl = el.querySelector('.st-zone-tip');
  const listEl = el.querySelector('.st-zone-list');
  const clearBtn = el.querySelector('[data-zone-clear]');
  const floorEl = el.querySelector('.st-zone-floor');
  const timeEl = el.querySelector('.st-zone-time');
  const timeFromEl = el.querySelector('[data-zone-time-from]');
  const timeToEl = el.querySelector('[data-zone-time-to]');

  let map = '';
  let network = null;
  /** @type {import('./zoneSelection.js').ZoneSelection} */
  let sel = emptySelection();
  let tool = 'zones';
  let level = 'default';
  let img = null;
  let imgKey = '';
  let anchor = null;
  let hoverZone = '';
  let hoverShape = -1;
  /** World points of a rectangle being dragged / a polygon being clicked out. */
  let dragFrom = null;
  let dragTo = null;
  let poly = [];
  let cursor = null;
  let paintToken = 0;
  /** The timeline as it is being dragged; the selection catches up when it settles. */
  let draftTime = null;
  let timeTimer = 0;

  const slider = createRangeSlider({
    min: 0,
    max: ROUND_SECONDS_MAX,
    step: 1,
    label: 'Round time',
    onChange(from, to) {
      draftTime = cleanTime([from, to]);
      paintTime();
      paintList();
      clearTimeout(timeTimer);
      timeTimer = setTimeout(() => commit({ ...sel, time: draftTime }), TIME_SETTLE_MS);
    }
  });
  el.querySelector('.st-zone-time-slot').appendChild(slider.el);

  function paintTime() {
    const [a, b] = timeEdgeLabels(draftTime);
    timeFromEl.textContent = a;
    timeToEl.textContent = b;
    timeEl.classList.toggle('is-set', Boolean(draftTime));
  }

  /** The timeline follows a selection that changed somewhere else. */
  function syncTime() {
    clearTimeout(timeTimer);
    draftTime = sel.time;
    const t = draftTime || [0, ROUND_SECONDS_MAX];
    slider.set(t[0], t[1]);
    paintTime();
  }

  let regions = [];
  let zoneOf = new Map();
  const zoneName = (id) => regions.find((r) => r.id === id)?.name || 'Zone';

  function size() {
    return canvas.clientWidth || 440;
  }

  function toCanvas(wx, wy) {
    const p = worldToRadar(map, wx, wy);
    const k = size() / RADAR_SIZE;
    return { x: p.x * k, y: p.y * k };
  }

  function toWorld(e) {
    const r = canvas.getBoundingClientRect();
    const k = RADAR_SIZE / (r.width || 1);
    const w = radarToWorld(map, (e.clientX - r.left) * k, (e.clientY - r.top) * k);
    return [w.x, w.y];
  }

  function canvasPoint(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /** The painted zone under a world point, on the floor being shown. */
  function zoneAt([x, y]) {
    if (!network) return '';
    const hit = positionsAtPoint(x, y, network, mapHasLowerRadar(map) ? { level } : {});
    return hit.length ? zoneOf.get(hit[0].id) || '' : '';
  }

  function shapeAt([x, y]) {
    for (let i = sel.shapes.length - 1; i >= 0; i--) {
      const s = sel.shapes[i];
      if (mapHasLowerRadar(map) && s.level !== level) continue;
      if (pointInPiece(x, y, { type: 'poly', ring: s.ring })) return i;
    }
    return -1;
  }

  function tracePiece(ctx, piece) {
    const ring = pieceToRing(piece);
    if (!ring?.length) return;
    ring.forEach(([wx, wy], i) => {
      const p = toCanvas(wx, wy);
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.closePath();
  }

  async function paint() {
    if (el.hidden || !map) return;
    const token = ++paintToken;
    const side = size();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(side * dpr);
    canvas.height = Math.round(side * dpr);
    canvas.style.height = `${side}px`;
    const key = `${map}:${level}`;
    if (imgKey !== key) {
      try {
        img = await loadRadar(map, mapHasLowerRadar(map) ? level : 'default');
      } catch {
        img = null;
      }
      imgKey = key;
      if (token !== paintToken) return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(0, 0, side, side);
    if (img) {
      ctx.globalAlpha = 0.92;
      ctx.drawImage(img, 0, 0, side, side);
      ctx.globalAlpha = 1;
    }

    const stacked = mapHasLowerRadar(map);
    const picked = new Set(sel.ids);
    for (const r of regions) {
      const pieces = r.pieces.filter((p) => !stacked || (p.level || r.level || 'default') === level);
      if (!pieces.length) continue;
      const on = picked.has(r.id);
      const hot = tool === 'zones' && r.id === hoverZone;
      if (!on && !hot && tool !== 'zones') continue;
      ctx.beginPath();
      for (const p of pieces) tracePiece(ctx, p);
      if (on || hot) {
        ctx.fillStyle = on ? (hot ? RED_FILL_HOT : RED_FILL) : 'rgba(242, 242, 242, 0.12)';
        ctx.fill();
      }
      ctx.strokeStyle = on ? RED : hot ? 'rgba(242, 242, 242, 0.6)' : LINE;
      ctx.lineWidth = on ? 1.5 : 1;
      ctx.stroke();
    }

    sel.shapes.forEach((s, i) => {
      if (stacked && s.level !== level) return;
      ctx.beginPath();
      tracePiece(ctx, { type: 'poly', ring: s.ring });
      ctx.fillStyle = i === hoverShape ? RED_FILL_HOT : RED_FILL;
      ctx.fill();
      ctx.strokeStyle = RED;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    });

    if (dragFrom && dragTo) {
      const a = toCanvas(dragFrom[0], dragFrom[1]);
      const b = toCanvas(dragTo[0], dragTo[1]);
      ctx.fillStyle = 'rgba(242, 242, 242, 0.14)';
      ctx.strokeStyle = DRAW;
      ctx.lineWidth = 1.5;
      ctx.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    }

    if (poly.length) {
      ctx.beginPath();
      poly.forEach(([wx, wy], i) => {
        const p = toCanvas(wx, wy);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      if (cursor) ctx.lineTo(cursor.x, cursor.y);
      ctx.strokeStyle = DRAW;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      poly.forEach(([wx, wy], i) => {
        const p = toCanvas(wx, wy);
        ctx.beginPath();
        ctx.arc(p.x, p.y, i === 0 ? 5 : 3.5, 0, Math.PI * 2);
        ctx.fillStyle = DRAW;
        ctx.fill();
      });
    }
  }

  // The picks as a plain text list; clicking a name removes it.
  function paintList() {
    const items = [
      ...sel.ids.map(
        (id) =>
          `<button type="button" class="st-zone-item" data-zone-remove="id:${escapeHtml(id)}" title="Remove">${escapeHtml(
            zoneName(id)
          )}</button>`
      ),
      ...sel.shapes.map(
        (s, i) =>
          `<button type="button" class="st-zone-item" data-zone-remove="shape:${i}" title="Remove">${
            s.ring.length === 4 ? 'Rectangle' : 'Polygon'
          } ${i + 1}</button>`
      ),
      ...(draftTime
        ? [`<button type="button" class="st-zone-item" data-zone-remove="time:" title="Remove">${timeWindowLabel(draftTime)}</button>`]
        : [])
    ];
    listEl.innerHTML = items.length
      ? items.join('<span class="st-zone-sep">, </span>')
      : `<span class="st-zone-hint">${
          tool === 'zones'
            ? 'Click zones on the map'
            : tool === 'rect'
              ? 'Drag a rectangle on the map'
              : 'Click points, then click the first point again'
        }</span>`;
    clearBtn.hidden = !items.length;
  }

  function commit(next) {
    sel = sanitizeSelection(next);
    syncTime();
    paintList();
    void paint();
    onChange(sel);
  }

  function setTool(next) {
    tool = next;
    poly = [];
    dragFrom = dragTo = null;
    hoverZone = '';
    for (const b of el.querySelectorAll('[data-zone-tool]')) {
      b.classList.toggle('active', b.dataset.zoneTool === tool);
    }
    canvas.style.cursor = tool === 'zones' ? '' : 'crosshair';
    paintList();
    void paint();
  }

  function setLevel(next) {
    level = next === 'lower' ? 'lower' : 'default';
    for (const b of el.querySelectorAll('[data-zone-floor]')) {
      b.classList.toggle('active', b.dataset.zoneFloor === level);
    }
    poly = [];
    void paint();
  }

  function addShape(ring) {
    if (sel.shapes.length >= ZONE_SHAPES_MAX) return;
    commit({ ...sel, shapes: [...sel.shapes, { level, ring }] });
  }

  function finishPoly() {
    if (poly.length >= 3) addShape(poly.map(([x, y]) => [x, y]));
    poly = [];
    void paint();
  }

  function showTip(e, text) {
    if (!text) {
      tipEl.hidden = true;
      return;
    }
    const p = canvasPoint(e);
    tipEl.textContent = text;
    tipEl.hidden = false;
    const flip = p.x > size() - 140;
    tipEl.style.left = `${flip ? p.x - 10 : p.x + 12}px`;
    tipEl.style.top = `${p.y + 14}px`;
    tipEl.style.transform = flip ? 'translateX(-100%)' : '';
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const w = toWorld(e);
    if (tool === 'rect') {
      canvas.setPointerCapture?.(e.pointerId);
      dragFrom = w;
      dragTo = w;
      void paint();
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    const w = toWorld(e);
    cursor = canvasPoint(e);
    if (tool === 'rect' && dragFrom) {
      dragTo = w;
      void paint();
      return;
    }
    if (tool === 'poly') {
      if (poly.length) void paint();
      return;
    }
    if (tool === 'zones') {
      const z = zoneAt(w);
      const s = z ? -1 : shapeAt(w);
      if (z !== hoverZone || s !== hoverShape) {
        hoverZone = z;
        hoverShape = s;
        canvas.style.cursor = z ? 'pointer' : '';
        void paint();
      }
      showTip(e, z ? zoneName(z) : '');
    }
  });

  canvas.addEventListener('pointerleave', () => {
    cursor = null;
    tipEl.hidden = true;
    if (hoverZone || hoverShape >= 0) {
      hoverZone = '';
      hoverShape = -1;
      void paint();
    }
  });

  canvas.addEventListener('pointerup', (e) => {
    if (tool !== 'rect' || !dragFrom) return;
    const a = toCanvas(dragFrom[0], dragFrom[1]);
    const b = toCanvas(dragTo[0], dragTo[1]);
    const [x0, y0] = dragFrom;
    const [x1, y1] = dragTo;
    dragFrom = dragTo = null;
    if (Math.abs(b.x - a.x) < MIN_DRAG || Math.abs(b.y - a.y) < MIN_DRAG) {
      void paint();
      return;
    }
    addShape([
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1]
    ]);
  });

  canvas.addEventListener('click', (e) => {
    const w = toWorld(e);
    if (tool === 'zones') {
      const z = zoneAt(w);
      if (!z) return;
      const ids = sel.ids.includes(z) ? sel.ids.filter((id) => id !== z) : [...sel.ids, z];
      commit({ ...sel, ids });
      return;
    }
    if (tool === 'poly') {
      if (poly.length >= 3) {
        const first = toCanvas(poly[0][0], poly[0][1]);
        const p = canvasPoint(e);
        if (Math.hypot(p.x - first.x, p.y - first.y) <= CLOSE_PX) {
          finishPoly();
          return;
        }
      }
      poly.push(w);
      void paint();
    }
  });

  canvas.addEventListener('dblclick', (e) => {
    if (tool !== 'poly') return;
    e.preventDefault();
    // The double click's two clicks each added a point at the same spot.
    poly.pop();
    finishPoly();
  });

  canvas.addEventListener('contextmenu', (e) => {
    if (tool !== 'poly' || !poly.length) return;
    e.preventDefault();
    poly.pop();
    void paint();
  });

  el.addEventListener('click', (e) => {
    const t = e.target.closest('[data-zone-tool]');
    if (t) {
      setTool(t.dataset.zoneTool);
      return;
    }
    const f = e.target.closest('[data-zone-floor]');
    if (f) {
      setLevel(f.dataset.zoneFloor);
      return;
    }
    if (e.target.closest('[data-zone-close]')) {
      close();
      return;
    }
    if (e.target.closest('[data-zone-clear]')) {
      commit(emptySelection(map));
      return;
    }
    const rm = e.target.closest('[data-zone-remove]');
    if (rm) {
      const [kind, value] = String(rm.dataset.zoneRemove).split(/:(.*)/s);
      if (kind === 'id') commit({ ...sel, ids: sel.ids.filter((id) => id !== value) });
      else if (kind === 'time') commit({ ...sel, time: null });
      else commit({ ...sel, shapes: sel.shapes.filter((_, i) => i !== Number(value)) });
    }
  });

  function onKey(e) {
    if (el.hidden) return;
    if (e.key === 'Escape') {
      if (poly.length || dragFrom) {
        poly = [];
        dragFrom = dragTo = null;
        void paint();
      } else close();
      e.stopPropagation();
      return;
    }
    if (tool === 'poly' && e.key === 'Enter') {
      e.preventDefault();
      finishPoly();
    } else if (tool === 'poly' && e.key === 'Backspace' && poly.length) {
      e.preventDefault();
      poly.pop();
      void paint();
    }
  }

  function onOutside(e) {
    if (el.hidden) return;
    if (el.contains(e.target) || anchor?.contains(e.target)) return;
    close();
  }

  function place() {
    if (!anchor || el.hidden) return;
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }

  function onResize() {
    place();
    void paint();
  }

  /**
   * @param {HTMLElement} button  what it opens under
   * @param {{ map: string, network: object|null, selection: object }} state
   */
  function open(button, state) {
    anchor = button;
    setState(state);
    if (!el.isConnected) document.body.appendChild(el);
    el.hidden = false;
    anchor.setAttribute('aria-expanded', 'true');
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('resize', onResize);
    place();
    void paint();
  }

  function close() {
    if (el.hidden) return;
    el.hidden = true;
    poly = [];
    dragFrom = dragTo = null;
    tipEl.hidden = true;
    anchor?.setAttribute('aria-expanded', 'false');
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('resize', onResize);
    onClose?.();
  }

  /** New map, network or selection, from the panel. */
  function setState({ map: nextMap, network: nextNet, selection }) {
    const code = String(nextMap || '').toUpperCase();
    if (code !== map) {
      map = code;
      level = 'default';
      poly = [];
      floorEl.hidden = !mapHasLowerRadar(map);
      setLevel('default');
      el.setAttribute('aria-label', `Advanced Filters, ${MAPS[map]?.name || map}`);
    }
    if (nextNet !== undefined && nextNet !== network) {
      network = nextNet;
      regions = network ? zoneRegions(network, 'zone') : [];
      zoneOf = network ? positionZoneIndex(network) : new Map();
    }
    if (selection) {
      sel = sanitizeSelection({ ...selection, map });
      syncTime();
    }
    paintList();
    if (!el.hidden) {
      place();
      void paint();
    }
  }

  return {
    el,
    open,
    close,
    setState,
    isOpen: () => !el.hidden,
    /** Re-anchor after the filter bar was rebuilt under an open picker. */
    reanchor(button) {
      if (!button || el.hidden) return;
      anchor = button;
      anchor.setAttribute('aria-expanded', 'true');
      place();
    },
    destroy() {
      close();
      el.remove();
    }
  };
}
