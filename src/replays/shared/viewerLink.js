// ---------------------------------------------------------------------------
// replays/shared/viewerLink.js
// Viewer links: which demo, the whole match or one round of it, and a moment.
//
//   /demos?r=<demo>.<round>&t=<tick>&z=<zoom>_<px>_<py>&f=<player>
//       one round
//   /demos?d=<demo>.<round>&t=<tick>...
//       the whole match, starting at that round (the round is optional)
//
//   <demo>   a 16-hex demo id packed into 11 base64url chars; any other id
//            rides as `*<id>`
//   <round>  the round number, as the round file names it
//
// Every character used is one URLSearchParams leaves alone, so the address
// bar shows the link exactly as written (a `~` or `,` would turn into %7E/%2C).
//
// Older links still read: round=<file>&tick=&zoom=&px=&py=&focus= and
// demo=<id>. A round file without a `~<demoId>` suffix has no short form and
// is still written as round=<file>.
//
// Pure: imported by the browser bundle and by the server.
// ---------------------------------------------------------------------------

import { demoIdFromFile, parseRoundId } from './roundId.js';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const HEX_ID = /^[0-9a-f]{16}$/;
const PACKED_ID = /^[A-Za-z0-9_-]{11}$/;
const RAW_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Every query key a viewer link uses, new and old: cleared before a link is written. */
export const VIEWER_LINK_KEYS = ['r', 'd', 't', 'z', 'f', 'round', 'tick', 'zoom', 'px', 'py', 'focus', 'demo'];

/** A demo id as it goes in a link: 11 chars for the usual 16-hex id. */
export function packDemoId(id) {
  const s = String(id ?? '');
  if (HEX_ID.test(s)) {
    // 64 bits in 11 sextets: two zero bits pad the end.
    let bits = '';
    for (const ch of s) bits += parseInt(ch, 16).toString(2).padStart(4, '0');
    bits += '00';
    let out = '';
    for (let i = 0; i < 66; i += 6) out += B64[parseInt(bits.slice(i, i + 6), 2)];
    return out;
  }
  return RAW_ID.test(s) ? `*${s}` : '';
}

/** The demo id a link names, or '' when the token is not one. */
export function unpackDemoId(token) {
  const s = String(token ?? '');
  if (s.startsWith('*')) return RAW_ID.test(s.slice(1)) ? s.slice(1) : '';
  if (!PACKED_ID.test(s)) return '';
  let bits = '';
  for (const ch of s) bits += B64.indexOf(ch).toString(2).padStart(6, '0');
  let hex = '';
  for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

/** The round number a round file names, or 0. */
export function roundNumberOf(file) {
  const name = String(file ?? '');
  const at = name.lastIndexOf('~');
  return parseRoundId(at < 0 ? name : name.slice(0, at))?.round || 0;
}

/** The file of round `n` in a demo's round list, or ''. */
export function fileForRound(rounds, n) {
  const want = Number(n);
  if (!Number.isInteger(want) || want <= 0) return '';
  for (const r of rounds || []) {
    const file = String(r?.file || r || '');
    const num = Number(r?.round) || roundNumberOf(file);
    if (num === want) return file;
  }
  return '';
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

/**
 * The query pairs for a link, in order.
 *
 * @param {object} o
 * @param {string} [o.file]     the round on screen
 * @param {string} [o.demoId]   the match, when the link opens the whole of it
 * @param {boolean} [o.whole]   open the whole match (needs demoId)
 * @param {number} [o.tick]
 * @param {number} [o.zoom]     kept only above 1
 * @param {number} [o.panX]
 * @param {number} [o.panY]
 * @param {string} [o.focus]    a player id to frame instead of a camera
 * @returns {Array<[string, string]>}
 */
export function viewerLinkPairs({ file = '', demoId = '', whole = false, tick, zoom, panX, panY, focus = '' } = {}) {
  const out = [];
  const n = roundNumberOf(file);
  const fileDemo = demoIdFromFile(file);
  if (whole && packDemoId(demoId || fileDemo)) {
    const id = packDemoId(demoId || fileDemo);
    out.push(['d', n && (!demoId || !fileDemo || fileDemo === demoId) ? `${id}.${n}` : id]);
  } else if (file) {
    const id = n ? packDemoId(fileDemo) : '';
    out.push(id ? ['r', `${id}.${n}`] : ['round', String(file)]);
  } else {
    return out;
  }
  const t = num(tick);
  if (Number.isFinite(t) && t >= 0) out.push(['t', String(Math.round(t))]);
  const z = num(zoom);
  if (Number.isFinite(z) && z > 1.001) {
    const px = Math.round(num(panX) || 0);
    const py = Math.round(num(panY) || 0);
    const zs = String(Number(z.toFixed(2)));
    out.push(['z', px || py ? `${zs}_${px}_${py}` : zs]);
  }
  if (focus) out.push(['f', String(focus)]);
  return out;
}

/** `/demos?...` for a link (prefix an origin for one that leaves the page). */
export function viewerHref(o, origin = '') {
  const pairs = viewerLinkPairs(o);
  if (!pairs.length) return '';
  return `${origin}/demos?${new URLSearchParams(pairs)}`;
}

/** Rewrite a URL's viewer keys in place: old and new cleared, the link written. */
export function writeViewerLink(searchParams, o) {
  for (const k of VIEWER_LINK_KEYS) searchParams.delete(k);
  for (const [k, v] of viewerLinkPairs(o)) searchParams.set(k, v);
}

/**
 * What a URL asks the viewer to open, or null.
 *
 * @param {Record<string,string>|URLSearchParams} params
 * @returns {null | {
 *   kind: 'round'|'demo',
 *   key: string,           stable per link, for "already opened" guards
 *   demoId: string,
 *   round: number,         0 when the link names none
 *   file: string,          set by old round= links, which name the file
 *   moment: null | { tick:number, zoom:number, panX:number, panY:number, focus:string }
 * }}
 */
export function readViewerLink(params) {
  const get = (k) => {
    const v = typeof params?.get === 'function' ? params.get(k) : params?.[k];
    return v == null ? '' : String(v).trim();
  };
  let link = null;
  const short = get('r') ? ['round', get('r')] : get('d') ? ['demo', get('d')] : null;
  if (short) {
    const [kind, value] = short;
    const dot = value.lastIndexOf('.');
    const idPart = dot < 0 ? value : value.slice(0, dot);
    const n = dot < 0 ? 0 : Number(value.slice(dot + 1));
    const demoId = unpackDemoId(idPart);
    const round = Number.isInteger(n) && n > 0 ? n : 0;
    if (demoId && (kind === 'demo' || round)) {
      link = { kind, key: `${kind[0]}:${value}`, demoId, round, file: '' };
    }
  }
  if (!link && get('round')) {
    const file = get('round');
    link = { kind: 'round', key: file, demoId: demoIdFromFile(file), round: roundNumberOf(file), file };
  }
  if (!link && get('demo')) {
    link = { kind: 'demo', key: `demo:${get('demo')}`, demoId: get('demo'), round: 0, file: '' };
  }
  if (!link) return null;
  link.moment = momentOf(get);
  return link;
}

function momentOf(get) {
  const tick = num(get('t') || get('tick'));
  if (!get('t') && !get('tick')) return null;
  if (!Number.isFinite(tick)) return null;
  let zoom = 0;
  let panX = 0;
  let panY = 0;
  if (get('z')) {
    const [zs, xs, ys] = get('z').split('_');
    zoom = num(zs);
    panX = num(xs) || 0;
    panY = num(ys) || 0;
  } else {
    zoom = num(get('zoom'));
    panX = num(get('px')) || 0;
    panY = num(get('py')) || 0;
  }
  return {
    tick,
    zoom: Number.isFinite(zoom) ? zoom : 0,
    panX,
    panY,
    // `f=<player id>` frames one body instead of naming a camera. A generated
    // link cannot know the reader's window, and pan offsets are canvas pixels.
    focus: get('f') || get('focus')
  };
}
