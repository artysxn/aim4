// ---------------------------------------------------------------------------
// site/drawingBoard.js
// Team Drawing Board: paint, drag-place utility/players, named save/load.
// Zoom/pan matches the timeline viewer.
// ---------------------------------------------------------------------------

import { RadarRenderer, SIDE_COLORS } from '../replays/viewer/radarRenderer.js';
import { radarToWorld, worldToRadar } from '../replays/viewer/mapCalibration.js';
import { MAPS, MAP_CODES, mapIcon } from '../replays/shared/roundId.js';
import { mapMenuHtml, bindMapMenus } from '../ui/controls.js';
import { icon as dsIcon } from '../ui/icons.js';
import {
  deleteDrawingBoard,
  fetchDrawingBoard,
  listDrawingBoards,
  saveDrawingBoard
} from '../replays/api.js';
import { DrawingLayer } from '../replays/viewer/drawing.js';
import { drawUtilityMarker, utilityRadiusUnits } from '../replays/viewer/utilityMarkers.js';

export const BOARD_COLORS = [
  { id: 'white', value: '#f0f0f0', label: 'White' },
  { id: 'red', value: '#d91616', label: 'Red' },
  { id: 'blue', value: '#4eb3e6', label: 'Blue' },
  { id: 'orange', value: '#ed6d28', label: 'Orange' },
  { id: 'yellow', value: '#f7ef4f', label: 'Yellow' },
  { id: 'purple', value: '#8b49e3', label: 'Purple' },
  { id: 'green', value: '#45c73e', label: 'Green' }
];

const NADE_TOOLS = [
  { type: 'smokegrenade', label: 'Smoke', icon: '/icons/equipment/smokegrenade.svg' },
  { type: 'molotov', label: 'Molotov', icon: '/icons/equipment/molotov.svg' },
  { type: 'hegrenade', label: 'HE', icon: '/icons/equipment/hegrenade.svg' },
  { type: 'flashbang', label: 'Flash', icon: '/icons/equipment/flashbang.svg' }
];

const MIN_ZOOM = 1;
const MAP_KEY = 'aim4.boardMap';
const DEFAULT_MAP = 'DD2';
const DEFAULT_ENTITY_COLOR = BOARD_COLORS[0].value;
/** Screen distance (CSS px) from a selected player to its rotate handle. */
const ROTATE_ORBIT = 36;

/** Red and blue still tag a player marker as T or CT. */
function sideForColor(c) {
  if (c === '#4eb3e6' || c === SIDE_COLORS.CT.base) return 'CT';
  if (c === '#d91616' || c === SIDE_COLORS.T.base) return 'T';
  return '';
}

function initialMap() {
  try {
    const saved = localStorage.getItem(MAP_KEY);
    if (saved && MAPS[saved]) return saved;
  } catch {
    /* ignore */
  }
  return MAPS[DEFAULT_MAP] ? DEFAULT_MAP : MAP_CODES[0] || '';
}
const MAX_ZOOM = 5;

const emptyBoard = (map = '', id = '', name = '') => ({
  id,
  name,
  map,
  updatedAt: 0,
  strokes: [],
  nades: [],
  players: []
});

function pathDroplet(ctx, tip, bot, halfW) {
  const mid = (tip + bot) * 0.35;
  ctx.beginPath();
  ctx.moveTo(0, tip);
  ctx.bezierCurveTo(halfW * 0.55, tip + (bot - tip) * 0.28, halfW, mid, halfW * 0.92, bot * 0.35);
  ctx.quadraticCurveTo(halfW * 0.75, bot, 0, bot);
  ctx.quadraticCurveTo(-halfW * 0.75, bot, -halfW * 0.92, bot * 0.35);
  ctx.bezierCurveTo(-halfW, mid, -halfW * 0.55, tip + (bot - tip) * 0.28, 0, tip);
  ctx.closePath();
}

/**
 * @param {{
 *   host: HTMLElement,
 *   teamId: string,
 *   escapeHtml: (s: string) => string,
 *   headerHtml: (title: string) => string
 * }} deps
 */
export function mountDrawingBoard({ host, teamId, escapeHtml, headerHtml }) {
  let map = '';
  let board = emptyBoard();
  /** @type {{ id: string, name: string, updatedAt: number }[]} */
  let boardList = [];
  let color = BOARD_COLORS[0].value;
  let status = '';
  let statusBad = false;
  let saving = false;
  let selectedPlayer = -1;
  /** Grenades are entities too: one of them, or one player, can be selected. */
  let selectedNade = -1;
  /** Entity being dragged across the map with the left button. */
  let moving = null;
  let dirty = false;

  const LABEL_MAX = 40;
  const REDO_MAX = 10;

  /**
   * Undo history: whole-board snapshots (strokes, grenades, players), so
   * Ctrl+Z steps back through every kind of edit. Undo is unbounded; redo keeps
   * the last ten undone steps.
   */
  let history = [];
  let future = [];
  /** Snapshot taken when a pointer gesture starts, kept only if it changed something. */
  let gestureStart = null;
  /** The entity whose label is being typed, so a word is one undo step. */
  let labelTarget = null;

  function snapshot() {
    return JSON.stringify({ strokes: board.strokes || [], nades: board.nades || [], players: board.players || [] });
  }

  function checkpoint(snap = snapshot()) {
    history.push(snap);
    future = [];
    labelTarget = null;
  }

  function beginGesture() {
    gestureStart = snapshot();
  }

  function commitGesture() {
    if (gestureStart == null) return;
    if (gestureStart !== snapshot()) checkpoint(gestureStart);
    gestureStart = null;
  }

  function resetHistory() {
    history = [];
    future = [];
    gestureStart = null;
    labelTarget = null;
  }

  function restore(snap) {
    const data = JSON.parse(snap);
    board.strokes = data.strokes;
    board.nades = data.nades;
    board.players = data.players;
    syncDrawingFromBoard();
    selectNone();
    labelTarget = null;
    dirty = true;
    paint();
    renderTools();
  }

  function undo() {
    if (!history.length) return;
    future.push(snapshot());
    if (future.length > REDO_MAX) future.shift();
    restore(history.pop());
  }

  function redo() {
    if (!future.length) return;
    history.push(snapshot());
    restore(future.pop());
  }

  function selectNone() {
    selectedPlayer = -1;
    selectedNade = -1;
  }

  /** The selected grenade or player object, or null. */
  function selectedEntity() {
    if (selectedNade >= 0) return board.nades[selectedNade] || null;
    if (selectedPlayer >= 0) return board.players[selectedPlayer] || null;
    return null;
  }
  let saveName = '';

  /** The colour the swatches show: the selected entity's, else the brush. */
  function swatchColor() {
    const ent = selectedEntity();
    if (!ent) return color;
    return (selectedNade >= 0 ? ent.playerColor : ent.color) || DEFAULT_ENTITY_COLOR;
  }

  function syncSwatches() {
    const c = swatchColor();
    toolsEl.querySelectorAll('.db-swatch').forEach((b) => b.classList.toggle('active', b.dataset.color === c));
  }

  /** @type {{ kind: 'nade'|'player', type?: string, color?: string }|null} */
  let dragPalette = null;
  let dragGhost = null;

  const drawing = new DrawingLayer();
  drawing.setRound('board');
  drawing.onChange = () => {
    board.strokes = drawing.strokes().map((s) => ({ ...s, pts: s.pts.map((p) => ({ ...p })) }));
    dirty = true;
    paint();
  };

  host.innerHTML = `
    ${headerHtml('')}
    <div class="db-shell">
      <div class="db-side">
        <aside class="db-tools sc-side" id="db-tools"></aside>
        <aside class="db-library sc-side" id="db-library"></aside>
      </div>
      <div class="db-stage">
        <canvas class="db-canvas" id="db-canvas"></canvas>
        <p class="db-hint" id="db-hint">Left click to draw, right click over anything to erase it.<br />Middle click to pan and scroll to zoom.</p>
      </div>
    </div>`;

  const toolsEl = host.querySelector('#db-tools');
  const libraryEl = host.querySelector('#db-library');
  const canvas = host.querySelector('#db-canvas');
  const stageEl = host.querySelector('.db-stage');
  const renderer = new RadarRenderer(canvas);

  // How-to line over the board: gone after 8 seconds or the first click.
  const hintEl = host.querySelector('#db-hint');
  function hideHint() {
    if (!hintEl || hintEl.classList.contains('gone')) return;
    hintEl.classList.add('gone');
    clearTimeout(hintTimer);
  }
  const hintTimer = setTimeout(hideHint, 8000);

  function setStatus(text, bad = false) {
    status = text || '';
    statusBad = Boolean(bad);
    const node = toolsEl.querySelector('#db-status');
    if (node) {
      node.textContent = status;
      node.classList.toggle('bad', statusBad);
    }
  }

  function syncDrawingFromBoard() {
    const incoming = (board.strokes || []).map((s) => ({
      ...s,
      pts: (s.pts || []).map((p) => ({ ...p }))
    }));
    const prev = drawing.onChange;
    drawing.onChange = null;
    drawing.clear();
    const list = drawing.strokes();
    for (const s of incoming) list.push(s);
    drawing.onChange = prev;
  }

  function renderTools() {
    const mapMenu = mapMenuHtml({
      value: map || '',
      maps: MAP_CODES.map((c) => ({ code: c, name: MAPS[c]?.name || c, logo: mapIcon(c) })),
      placeholder: 'Map',
    });
    // The Demo Manager's filter panel: a title with its one action, then one
    // filled box per kind of control.
    toolsEl.innerHTML = `
      <div class="rp-filters-head">
        <h2 class="rp-filters-title">${dsIcon('team-drawing-board', { size: 18 })}<span>Board</span></h2>
        <button type="button" class="rp-filters-clear" data-clear ${!map ? 'disabled' : ''}>${dsIcon('delete', {
          size: 16,
        })}<span>Clear</span></button>
      </div>
      <div class="rp-fbox">
        ${mapMenu}
        <div class="mb-control">${dsIcon('edit', { size: 18, cls: 'mb-icon' })}<input class="site-input" data-save-name maxlength="80" value="${escapeHtml(
          saveName || board.name || ''
        )}" placeholder="Board name" aria-label="Board name" ${map ? '' : 'disabled'} /></div>
      </div>
      <div class="rp-fbox">
        <div class="db-swatches">
          ${BOARD_COLORS.map(
            (c) =>
              `<button type="button" class="db-swatch${
                swatchColor() === c.value ? ' active' : ''
              }" data-color="${c.value}" title="${escapeHtml(c.label)}" aria-label="${escapeHtml(c.label)}" style="background:${c.value}"></button>`
          ).join('')}
        </div>
      </div>
      <div class="rp-fbox">
        <div class="db-nade-row">
          ${NADE_TOOLS.map(
            (n) =>
              `<button type="button" class="db-nade" data-drag-nade="${n.type}" title="${escapeHtml(
                n.label
              )}: drag onto map">
                <img src="${n.icon}" alt="" width="16" height="20" draggable="false" />
              </button>`
          ).join('')}
          <button type="button" class="db-nade db-player-chip" data-drag-player title="Player: drag onto map">
            <span class="db-player-dot" style="background:${color}"></span>
          </button>
        </div>
      </div>
      <div class="db-actions-row">
        <button type="button" class="btn btn-sm" data-undo ${!history.length ? 'disabled' : ''} title="Undo (Ctrl+Z)">${dsIcon('undo', {
          size: 16,
        })}<span>Undo</span></button>
        <button type="button" class="btn btn-sm primary" data-save ${saving || !map ? 'disabled' : ''}>${dsIcon('save', {
          size: 16,
        })}<span>${saving ? '…' : 'Save'}</span></button>
      </div>
      <p class="sc-status${statusBad ? ' bad' : ''}" id="db-status">${escapeHtml(status)}</p>
    `;
  }

  function renderLibrary() {
    const head = `<div class="rp-filters-head">
        <h2 class="rp-filters-title">${dsIcon('bookmarks', { size: 18 })}<span>Saved</span></h2>
        ${
          map
            ? `<button type="button" class="rp-filters-clear" data-new-board>${dsIcon('add', { size: 16 })}<span>New</span></button>`
            : ''
        }
      </div>`;
    if (!map) {
      libraryEl.innerHTML = `${head}<div class="rp-fbox"><p class="tm-side-empty">Pick a map first.</p></div>`;
      return;
    }
    libraryEl.innerHTML = `${head}
      <ul class="db-board-list rp-fbox">
        ${
          boardList.length
            ? boardList
                .map(
                  (b) => `
            <li class="db-board-item${b.id === board.id ? ' active' : ''}">
              <button type="button" class="db-board-load" data-load-board="${escapeHtml(b.id)}">
                <span class="db-board-name">${escapeHtml(b.name || 'Untitled')}</span>
              </button>
              <button type="button" class="rp-btn-icon db-board-del" data-del-board="${escapeHtml(
                b.id
              )}" title="Delete" aria-label="Delete">${dsIcon('delete', { size: 16 })}</button>
            </li>`
                )
                .join('')
            : '<li class="tm-side-empty">No saved boards yet.</li>'
        }
      </ul>`;
  }

  async function refreshBoardList() {
    if (!map) {
      boardList = [];
      renderLibrary();
      return;
    }
    try {
      boardList = await listDrawingBoards(teamId, map);
    } catch {
      boardList = [];
    }
    renderLibrary();
  }

  async function loadMap(code) {
    map = code || '';
    if (map) {
      try {
        localStorage.setItem(MAP_KEY, map);
      } catch {
        /* ignore */
      }
    }
    board = emptyBoard(map);
    saveName = '';
    selectNone();
    resetHistory();
    dirty = false;
    renderer.zoom = MIN_ZOOM;
    renderer.panX = 0;
    renderer.panY = 0;
    if (!map) {
      drawing.clear();
      boardList = [];
      paint();
      renderTools();
      renderLibrary();
      return;
    }
    setStatus('Loading…');
    renderTools();
    try {
      await renderer.setMap(map);
      await refreshBoardList();
      if (boardList[0]) await loadBoard(boardList[0].id);
      else {
        board = emptyBoard(map);
        syncDrawingFromBoard();
        setStatus('');
      }
    } catch (err) {
      board = emptyBoard(map);
      syncDrawingFromBoard();
      setStatus(err.message || 'Could not load map.', true);
    }
    dirty = false;
    renderTools();
    renderLibrary();
    paint();
  }

  async function loadBoard(id) {
    if (!map || !id) return;
    try {
      const saved = await fetchDrawingBoard(teamId, map, id);
      board = saved && saved.map ? saved : emptyBoard(map, id);
      saveName = board.name || '';
      syncDrawingFromBoard();
      dirty = false;
      selectNone();
      resetHistory();
      setStatus(`Loaded “${board.name || 'Untitled'}”.`);
    } catch (err) {
      setStatus(err.message || 'Could not load board.', true);
    }
    renderTools();
    renderLibrary();
    paint();
  }

  function worldRadiusPx(units, t) {
    const scale = renderer.mapScale() || 5;
    return (units / scale) * t.scale;
  }

  /** Text typed while an entity is selected, written under it. */
  function drawLabel(ctx, x, y, text) {
    if (!text) return;
    const dpr = renderer.dpr;
    ctx.save();
    ctx.font = `600 ${12 * dpr}px Inter, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3 * dpr;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  /**
   * A player's text, drawn the way the round viewer draws a name: a pill in
   * the player's colour above the droplet, dark text.
   */
  function drawNamePill(ctx, x, bottomY, text, fill) {
    if (!text) return;
    const dpr = renderer.dpr;
    const pillH = 14 * dpr;
    ctx.save();
    ctx.font = `600 ${10 * dpr}px "PP Mori", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const padX = 6 * dpr;
    const pillW = Math.max(ctx.measureText(text).width + padX * 2, pillH * 1.8);
    const bx = x - pillW / 2;
    const by = bottomY - pillH;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(bx, by, pillW, pillH, pillH / 2);
    else ctx.rect(bx, by, pillW, pillH);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.fillStyle = '#0b0d10';
    ctx.fillText(text, x, by + pillH / 2 + 0.5 * dpr);
    ctx.restore();
  }

  function nadeScreen(t, n) {
    const rp = worldToRadar(map, n.x, n.y, {});
    return { x: rp.x * t.scale + t.ox, y: rp.y * t.scale + t.oy };
  }

  function drawNadeMarker(ctx, t, n, selected = false) {
    const rp = worldToRadar(map, n.x, n.y, {});
    const x = rp.x * t.scale + t.ox;
    const y = rp.y * t.scale + t.oy;
    const dpr = renderer.dpr;
    ctx.save();
    // Same renderer the timeline round viewer uses, so a smoke placed here
    // matches the smoke you saw in the demo you copied it from.
    const units = utilityRadiusUnits(n.type);
    drawUtilityMarker(ctx, {
      type: n.type,
      x,
      y,
      radius: units ? worldRadiusPx(units, t) : 0,
      dpr,
      onIconLoad: () => paint()
    });
    const r = units ? worldRadiusPx(units, t) : 10 * dpr;
    // The border is the utility's own; the colour picked for it is a dot inside.
    ctx.beginPath();
    ctx.arc(x, y, (units ? 4.5 : 3) * dpr, 0, Math.PI * 2);
    ctx.fillStyle = n.playerColor || DEFAULT_ENTITY_COLOR;
    ctx.fill();
    ctx.lineWidth = 1.5 * dpr;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.7)';
    ctx.stroke();
    if (selected) {
      ctx.beginPath();
      ctx.arc(x, y, r + 3 * dpr, 0, Math.PI * 2);
      ctx.lineWidth = 1.5 * dpr;
      ctx.setLineDash([4 * dpr, 3 * dpr]);
      ctx.strokeStyle = '#ffd66b';
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();
    drawLabel(ctx, x, y + r + 4 * dpr, n.label);
  }

  function drawPlayerDroplet(ctx, t, p, selected) {
    const rp = worldToRadar(map, p.x, p.y, {});
    const x = rp.x * t.scale + t.ox;
    const y = rp.y * t.scale + t.oy;
    const r = 7.5 * renderer.dpr;
    const yaw = ((-Number(p.yaw) || 0) * Math.PI) / 180;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(yaw + Math.PI / 2);
    const tip = -r * 1.55;
    const bot = r * 1.05;
    const halfW = r * 0.95;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = 3 * renderer.dpr;
    ctx.shadowOffsetY = 2 * renderer.dpr;
    pathDroplet(ctx, tip, bot, halfW);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.beginPath();
    ctx.arc(0, bot * 0.1, r * 0.72, 0, Math.PI * 2);
    ctx.fillStyle = p.color || SIDE_COLORS.T.base;
    ctx.fill();
    ctx.restore();
    drawNamePill(ctx, x, y - r * 1.7, p.label, p.color || SIDE_COLORS.T.base);
    if (selected) drawRotateHandle(ctx, x, y, p);
  }

  /** Where the rotate handle of player `p` sits on screen (device px). */
  function rotateHandlePos(x, y, p) {
    const a = ((Number(p.yaw) || 0) * Math.PI) / 180;
    const d = ROTATE_ORBIT * renderer.dpr;
    return { x: x + Math.cos(a) * d, y: y - Math.sin(a) * d };
  }

  function drawRotateHandle(ctx, x, y, p) {
    const dpr = renderer.dpr;
    const h = rotateHandlePos(x, y, p);
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, ROTATE_ORBIT * dpr, 0, Math.PI * 2);
    ctx.lineWidth = 1 * dpr;
    ctx.setLineDash([3 * dpr, 4 * dpr]);
    ctx.strokeStyle = 'rgba(255, 214, 107, 0.55)';
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(h.x, h.y, 5.5 * dpr, 0, Math.PI * 2);
    ctx.fillStyle = '#ffd66b';
    ctx.fill();
    ctx.lineWidth = 1.5 * dpr;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.7)';
    ctx.stroke();
    ctx.restore();
  }

  function paint() {
    if (!map) {
      const { w, h } = renderer.resize();
      renderer.ctx.fillStyle = '#050505';
      renderer.ctx.fillRect(0, 0, w, h);
      return;
    }
    const { w, h } = renderer.paintMapBase();
    const t = renderer.viewTransform(w, h);
    const ctx = renderer.ctx;
    const strokes = drawing.visible();
    if (strokes.length) renderer.drawStrokes(ctx, t, strokes);
    (board.nades || []).forEach((n, i) => drawNadeMarker(ctx, t, n, i === selectedNade));
    board.players.forEach((p, i) => drawPlayerDroplet(ctx, t, p, i === selectedPlayer));
    stageEl.classList.toggle('can-pan', renderer.zoom > MIN_ZOOM);
  }

  function setZoom(next, anchorX, anchorY) {
    const prev = renderer.zoom;
    const z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
    if (z === prev) {
      if (z <= MIN_ZOOM) {
        renderer.panX = 0;
        renderer.panY = 0;
      }
      return;
    }
    if (z <= MIN_ZOOM) {
      renderer.zoom = MIN_ZOOM;
      renderer.panX = 0;
      renderer.panY = 0;
    } else if (Number.isFinite(anchorX) && Number.isFinite(anchorY)) {
      const rect = canvas.getBoundingClientRect();
      const { w, h } = renderer.resize();
      const t0 = renderer.viewTransform(w, h);
      const cx = ((anchorX - rect.left) / rect.width) * w;
      const cy = ((anchorY - rect.top) / rect.height) * h;
      const worldX = (cx - t0.ox) / t0.scale;
      const worldY = (cy - t0.oy) / t0.scale;
      renderer.zoom = z;
      const t1 = renderer.viewTransform(w, h);
      renderer.panX += (cx - (worldX * t1.scale + t1.ox)) / renderer.dpr;
      renderer.panY += (cy - (worldY * t1.scale + t1.oy)) / renderer.dpr;
    } else {
      renderer.zoom = z;
    }
    paint();
  }

  function worldFromEvent(e) {
    if (!map) return null;
    const radar = renderer.radarFromClient(e.clientX, e.clientY, {});
    if (!Number.isFinite(radar.x) || !Number.isFinite(radar.y)) return null;
    return radarToWorld(map, radar.x, radar.y, {});
  }

  /** The grenade or player under the pointer, in screen pixels. */
  function screenFromEvent(e) {
    const rect = canvas.getBoundingClientRect();
    const w = canvas.width;
    const h = canvas.height;
    return {
      t: renderer.viewTransform(w, h),
      px: ((e.clientX - rect.left) / rect.width) * w,
      py: ((e.clientY - rect.top) / rect.height) * h
    };
  }

  /** True when the pointer is on the selected player's rotate handle. */
  function hitRotateHandle(e) {
    const p = selectedPlayer >= 0 ? board.players[selectedPlayer] : null;
    if (!map || !p) return false;
    const { t, px, py } = screenFromEvent(e);
    const c = nadeScreen(t, p);
    const h = rotateHandlePos(c.x, c.y, p);
    const reach = 11 * renderer.dpr;
    return (h.x - px) ** 2 + (h.y - py) ** 2 <= reach * reach;
  }

  /** Point the selected player at the pointer. */
  function rotateToEvent(e) {
    const p = selectedPlayer >= 0 ? board.players[selectedPlayer] : null;
    if (!p) return;
    const { t, px, py } = screenFromEvent(e);
    const c = nadeScreen(t, p);
    if ((px - c.x) ** 2 + (py - c.y) ** 2 < 4) return;
    p.yaw = Math.round((Math.atan2(-(py - c.y), px - c.x) * 180) / Math.PI);
    dirty = true;
    paint();
  }

  function hitEntity(e) {
    if (!map) return null;
    const { t, px, py } = screenFromEvent(e);
    const minReach = 16 * renderer.dpr;
    // Players always win over the utility they stand in.
    let bestPlayer = null;
    let bestPlayerD = minReach * minReach;
    board.players.forEach((p, i) => {
      const c = nadeScreen(t, p);
      const d = (c.x - px) ** 2 + (c.y - py) ** 2;
      if (d <= bestPlayerD) {
        bestPlayerD = d;
        bestPlayer = { kind: 'player', i };
      }
    });
    if (bestPlayer) return bestPlayer;
    // A smoke or molotov is grabbed anywhere inside its area; when areas
    // overlap, the one whose centre is relatively nearest wins.
    let best = null;
    let bestScore = Infinity;
    (board.nades || []).forEach((n, i) => {
      const c = nadeScreen(t, n);
      const units = utilityRadiusUnits(n.type);
      const reach = Math.max(minReach, units ? worldRadiusPx(units, t) : 0);
      const d = Math.sqrt((c.x - px) ** 2 + (c.y - py) ** 2);
      if (d > reach) return;
      const score = d / reach;
      if (score <= bestScore) {
        bestScore = score;
        best = { kind: 'nade', i };
      }
    });
    return best;
  }

  function removeEntity(hit) {
    if (hit.kind === 'nade') board.nades.splice(hit.i, 1);
    else board.players.splice(hit.i, 1);
    selectNone();
    dirty = true;
  }

  function placeNade(world, type) {
    board.nades.push({
      type,
      x: Math.round(world.x),
      y: Math.round(world.y),
      playerColor: color,
      label: ''
    });
    selectNone();
    selectedNade = board.nades.length - 1;
    dirty = true;
  }

  function placePlayer(world) {
    board.players.push({
      x: Math.round(world.x),
      y: Math.round(world.y),
      yaw: 0,
      color,
      side: sideForColor(color)
    });
    selectNone();
    selectedPlayer = board.players.length - 1;
    dirty = true;
  }

  function ensureGhost() {
    if (dragGhost) return dragGhost;
    dragGhost = document.createElement('div');
    dragGhost.className = 'db-drag-ghost';
    document.body.appendChild(dragGhost);
    return dragGhost;
  }

  function clearDrag() {
    dragPalette = null;
    if (dragGhost) {
      dragGhost.remove();
      dragGhost = null;
    }
  }

  // ---- canvas input (viewer-style zoom / pan) -----------------------------

  let drawingStroke = false;
  let erasingStroke = false;
  let panning = false;
  let lastX = 0;
  let lastY = 0;
  let rotating = false;

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button === 0 || e.button === 2) hideHint();
    if (!map) return;
    e.preventDefault();

    // Middle-click pans (when zoomed) and always captures so the page does not scroll.
    if (e.button === 1) {
      panning = renderer.zoom > MIN_ZOOM;
      lastX = e.clientX;
      lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
      if (panning) stageEl.classList.add('panning');
      return;
    }

    const world = worldFromEvent(e);
    if (!world) return;
    beginGesture();

    if (e.button === 0 && hitRotateHandle(e)) {
      rotating = true;
      canvas.setPointerCapture(e.pointerId);
      return;
    }

    const hit = hitEntity(e);
    // Right click over a grenade or player takes it away.
    if (hit && e.button === 2) {
      removeEntity(hit);
      commitGesture();
      paint();
      renderTools();
      return;
    }

    if (e.button === 0 && hit) {
      // Pressing on an entity selects it and starts the move in one go.
      selectNone();
      if (hit.kind === 'nade') selectedNade = hit.i;
      else selectedPlayer = hit.i;
      moving = hit;
      canvas.setPointerCapture(e.pointerId);
      syncSwatches();
      paint();
      return;
    }

    if (e.button === 0 && selectedEntity()) {
      // With something selected, a click on the empty map only lets go of it.
      selectNone();
      syncSwatches();
      paint();
      return;
    }

    if (e.button === 0) {
      drawing.color = color;
      const radar = renderer.radarFromClient(e.clientX, e.clientY, {});
      drawing.begin(radar);
      drawingStroke = true;
      canvas.setPointerCapture(e.pointerId);
      paint();
      return;
    }

    if (e.button === 2) {
      // `radar.scale` is CSS pixels per radar unit; `viewTransform().scale` is
      // device pixels. Passing the latter shrank the eraser's reach by the
      // device pixel ratio, so on a retina screen you had to land within about
      // 4px of a line to take it. Erasing also only fired on pointerdown, so
      // dragging the eraser across a drawing did nothing.
      const radar = renderer.radarFromClient(e.clientX, e.clientY, {});
      erasingStroke = true;
      canvas.setPointerCapture(e.pointerId);
      if (drawing.eraseAt(radar, radar.scale)) dirty = true;
      paint();
      renderTools();
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (panning) {
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      renderer.panX += dx;
      renderer.panY += dy;
      paint();
      return;
    }
    if (moving) {
      const world = worldFromEvent(e);
      const ent = moving.kind === 'nade' ? board.nades[moving.i] : board.players[moving.i];
      if (world && ent) {
        ent.x = Math.round(world.x);
        ent.y = Math.round(world.y);
        dirty = true;
        paint();
      }
      return;
    }
    if (rotating && selectedPlayer >= 0) {
      rotateToEvent(e);
      return;
    }
    // Hover feedback for the rotate handle and entities.
    if (!drawingStroke && !erasingStroke) {
      canvas.style.cursor = hitRotateHandle(e) ? 'grab' : hitEntity(e) ? 'move' : '';
    }
    if (erasingStroke) {
      const radar = renderer.radarFromClient(e.clientX, e.clientY, {});
      if (drawing.eraseAt(radar, radar.scale)) {
        dirty = true;
        paint();
        renderTools();
      }
      return;
    }
    if (drawingStroke) {
      const radar = renderer.radarFromClient(e.clientX, e.clientY, {});
      drawing.extend(radar, radar.scale);
      paint();
    }
  });

  const endPointer = (e) => {
    if (drawingStroke) {
      drawing.end();
      drawingStroke = false;
      dirty = true;
      renderTools();
    }
    erasingStroke = false;
    moving = null;
    const had = history.length;
    commitGesture();
    if (history.length !== had) renderTools();
    if (panning) {
      panning = false;
      stageEl.classList.remove('panning');
    }
    rotating = false;
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  canvas.addEventListener('auxclick', (e) => {
    if (e.button === 1) e.preventDefault();
  });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  // Block browser autoscroll / page wheel while interacting with the radar.
  canvas.addEventListener(
    'mousedown',
    (e) => {
      if (e.button === 1) e.preventDefault();
    },
    { passive: false }
  );

  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!map) return;
      e.preventDefault();
      if (selectedPlayer >= 0 && e.shiftKey) {
        const p = board.players[selectedPlayer];
        p.yaw = Math.round((((p.yaw || 0) + (e.deltaY > 0 ? 12 : -12) + 540) % 360) - 180);
        dirty = true;
        paint();
        return;
      }
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      setZoom(renderer.zoom * factor, e.clientX, e.clientY);
    },
    { passive: false }
  );

  // ---- palette drag -------------------------------------------------------

  toolsEl.addEventListener('pointerdown', (e) => {
    const nadeBtn = e.target.closest('[data-drag-nade]');
    const playerBtn = e.target.closest('[data-drag-player]');
    if (!nadeBtn && !playerBtn) return;
    if (!map) {
      setStatus('Pick a map first.', true);
      return;
    }
    e.preventDefault();
    if (nadeBtn) {
      dragPalette = { kind: 'nade', type: nadeBtn.dataset.dragNade };
      const ghost = ensureGhost();
      ghost.innerHTML = nadeBtn.innerHTML;
    } else {
      dragPalette = { kind: 'player', color };
      const ghost = ensureGhost();
      ghost.innerHTML = `<span class="db-player-dot" style="background:${color}"></span>`;
    }
    nadeBtn?.setPointerCapture?.(e.pointerId);
    playerBtn?.setPointerCapture?.(e.pointerId);
    const ghost = ensureGhost();
    ghost.style.left = `${e.clientX}px`;
    ghost.style.top = `${e.clientY}px`;
  });

  window.addEventListener('pointermove', onWinMove);
  window.addEventListener('pointerup', onWinUp);

  function onWinMove(e) {
    if (!dragPalette || !dragGhost) return;
    dragGhost.style.left = `${e.clientX}px`;
    dragGhost.style.top = `${e.clientY}px`;
  }

  function onWinUp(e) {
    if (!dragPalette) return;
    const rect = canvas.getBoundingClientRect();
    const over =
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom;
    if (over && map) {
      const world = worldFromEvent(e);
      if (world) {
        checkpoint();
        if (dragPalette.kind === 'nade') placeNade(world, dragPalette.type);
        else placePlayer(world);
        paint();
        renderTools();
      }
    }
    clearDrag();
  }

  toolsEl.addEventListener('change', (e) => {
    if (e.target.closest('[data-map]')) loadMap(e.target.value);
  });
  bindMapMenus(toolsEl);

  toolsEl.addEventListener('input', (e) => {
    const name = e.target.closest('[data-save-name]');
    if (name) saveName = name.value;
  });

  toolsEl.addEventListener('click', async (e) => {
    const t = e.target;
    const swatch = t.closest('[data-color]');
    if (swatch) {
      const picked = swatch.dataset.color;
      if (selectedPlayer >= 0 && board.players[selectedPlayer]) {
        const p = board.players[selectedPlayer];
        checkpoint();
        p.color = picked;
        p.side = sideForColor(picked);
        dirty = true;
        paint();
        syncSwatches();
      } else if (selectedNade >= 0 && board.nades[selectedNade]) {
        checkpoint();
        board.nades[selectedNade].playerColor = picked;
        dirty = true;
        paint();
        syncSwatches();
      } else {
        // Nothing selected: the swatch is the brush.
        color = picked;
        renderTools();
      }
      return;
    }
    if (t.closest('[data-undo]')) {
      undo();
      return;
    }
    if (t.closest('[data-clear]')) {
      if (!window.confirm('Clear this board?')) return;
      checkpoint();
      const keep = { id: board.id, name: board.name || saveName };
      board = emptyBoard(map, keep.id, keep.name);
      syncDrawingFromBoard();
      dirty = true;
      paint();
      renderTools();
      return;
    }
    if (t.closest('[data-save]')) {
      if (!map || saving) return;
      const name = (saveName || board.name || 'Untitled').trim() || 'Untitled';
      saving = true;
      renderTools();
      try {
        board.strokes = drawing.strokes().map((s) => ({ ...s, pts: s.pts.map((p) => ({ ...p })) }));
        board.name = name;
        board = await saveDrawingBoard(teamId, map, board);
        saveName = board.name;
        dirty = false;
        setStatus(`Saved “${board.name}”.`);
        await refreshBoardList();
      } catch (err) {
        setStatus(err.message || 'Could not save.', true);
      }
      saving = false;
      renderTools();
      renderLibrary();
    }
  });

  libraryEl.addEventListener('click', async (e) => {
    const loadBtn = e.target.closest('[data-load-board]');
    if (loadBtn) {
      if (dirty && !window.confirm('Discard unsaved changes?')) return;
      await loadBoard(loadBtn.dataset.loadBoard);
      return;
    }
    if (e.target.closest('[data-new-board]')) {
      if (dirty && !window.confirm('Discard unsaved changes?')) return;
      board = emptyBoard(map);
      saveName = '';
      syncDrawingFromBoard();
      dirty = false;
      selectNone();
      resetHistory();
      setStatus('New blank board.');
      renderTools();
      renderLibrary();
      paint();
      return;
    }
    const del = e.target.closest('[data-del-board]');
    if (del) {
      const id = del.dataset.delBoard;
      if (!window.confirm('Delete this board?')) return;
      try {
        await deleteDrawingBoard(teamId, map, id);
        if (board.id === id) {
          board = emptyBoard(map);
          saveName = '';
          syncDrawingFromBoard();
          dirty = false;
        }
        await refreshBoardList();
        setStatus('Deleted.');
        renderTools();
        paint();
      } catch (err) {
        setStatus(err.message || 'Could not delete.', true);
      }
    }
  });

  /**
   * Typing while a grenade or player is selected writes its label. Backspace
   * takes a letter off, Delete removes the entity, Escape lets go of it.
   */
  function onKeyDown(e) {
    if (!stageEl.isConnected || !stageEl.offsetParent) return;
    const tgt = e.target;
    if (tgt instanceof HTMLElement && (tgt.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(tgt.tagName))) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key).toLowerCase() === 'z') {
      // Ctrl+Z undoes, Ctrl+Shift+Z redoes.
      e.preventDefault();
      if (drawingStroke || moving || rotating) return;
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    const ent = selectedEntity();
    if (!ent) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') {
      selectNone();
      syncSwatches();
    } else if (e.key === 'Delete') {
      checkpoint();
      removeEntity(selectedNade >= 0 ? { kind: 'nade', i: selectedNade } : { kind: 'player', i: selectedPlayer });
      renderTools();
    } else if (e.key === 'Backspace') {
      if (labelTarget !== ent) {
        checkpoint();
        labelTarget = ent;
      }
      ent.label = String(ent.label || '').slice(0, -1);
      dirty = true;
    } else if (e.key.length === 1) {
      const next = String(ent.label || '') + e.key;
      if (next.length > LABEL_MAX) return;
      if (labelTarget !== ent) {
        checkpoint();
        labelTarget = ent;
      }
      ent.label = next;
      dirty = true;
    } else {
      return;
    }
    e.preventDefault();
    paint();
    const undoBtn = toolsEl.querySelector('[data-undo]');
    if (undoBtn) undoBtn.disabled = !history.length;
  }

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', paint);
  renderTools();
  renderLibrary();
  paint();
  void loadMap(initialMap());

  return {
    destroy() {
      clearTimeout(hintTimer);
      window.removeEventListener('resize', paint);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointermove', onWinMove);
      window.removeEventListener('pointerup', onWinUp);
      clearDrag();
      host.innerHTML = '';
    }
  };
}
