// ---------------------------------------------------------------------------
// Team crests: the round two-letter badge the Demo Manager draws beside a
// team name. One palette per team, picked at random once and kept in
// localStorage, so a team looks the same on every page that lists it.
//
// One module, one in-memory copy of the store: two copies on one page would
// each write their whole cache back and drop the other's new entries.
// ---------------------------------------------------------------------------

const STORE_KEY = 'aim4.teamColors';

/** @type {Record<string, { h: number, s: number, v: number }> | null} */
let cache = null;

function load() {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(STORE_KEY);
    cache = raw ? JSON.parse(raw) : {};
    if (!cache || typeof cache !== 'object') cache = {};
  } catch {
    cache = {};
  }
  return cache;
}

let saveQueued = false;

/** One write per burst: a list of new teams would otherwise write once per row. */
function save() {
  if (saveQueued) return;
  saveQueued = true;
  setTimeout(() => {
    saveQueued = false;
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(load()));
    } catch {
      /* quota / private mode */
    }
  }, 0);
}

/** HSV-ish → CSS hsl(); s/v are 0–100. */
function hslCss(h, s, v) {
  return `hsl(${Math.round(h)} ${Math.round(s)}% ${Math.round(v)}%)`;
}

/**
 * Persistent random crest palette for a key.
 * BG: H 0–360, S 25–90%, V 15–30%. Text: same H, S 30%, V 90%.
 * @param {string} key  e.g. `name:<lowercase team name>`
 */
export function crestColors(key) {
  const store = load();
  let c = store[key];
  if (!c || !Number.isFinite(c.h)) {
    c = {
      h: Math.random() * 360,
      s: 25 + Math.random() * 65,
      v: 15 + Math.random() * 15
    };
    store[key] = c;
    save();
  }
  return { bg: hslCss(c.h, c.s, c.v), fg: hslCss(c.h, 30, 90) };
}

/** A 32-bit FNV-1a hash of a string, for palettes that are not stored. */
function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * The same palette ranges, derived from the key instead of stored: for
 * players, of whom a library has thousands and no other page keeps colours.
 * @param {string} key
 */
export function hashedCrestColors(key) {
  const h = hash32(String(key || ''));
  const hue = (h % 3600) / 10;
  const s = 25 + ((h >>> 12) % 65);
  const v = 15 + ((h >>> 20) % 15);
  return { bg: hslCss(hue, s, v), fg: hslCss(hue, 30, 90) };
}

/** Two letters: the first letter of the first two words, else the first two letters. */
export function crestInitials(name) {
  const s = String(name || '?').trim();
  const parts = s.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return s.slice(0, 2).toUpperCase() || '?';
}

/** The key the Demo Manager files a team's colours under when it knows the name. */
export function teamCrestKey(name) {
  const n = String(name || '').trim().toLowerCase();
  return n ? `name:${n}` : 'unknown';
}

/**
 * A crest span, ready to drop into a row.
 * @param {string} name   what the two letters are taken from
 * @param {string} key    palette key (teamCrestKey(name) for a team)
 * @param {(s: string) => string} escapeHtml
 * @param {{ stored?: boolean }} [opts]  stored: false = hashed, nothing saved
 */
export function crestHtml(name, key, escapeHtml, { stored = true } = {}) {
  const c = stored ? crestColors(key) : hashedCrestColors(key);
  return `<span class="rp-crest" style="background:${c.bg};color:${c.fg}">${escapeHtml(
    crestInitials(name)
  )}</span>`;
}
