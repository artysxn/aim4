// ---------------------------------------------------------------------------
// replays/viewer/viewerKeys.js
// The demo viewer's key bindings: every action, its default key, and the
// player's own choices on top of them.
//
// Keys are KeyboardEvent.code values (the key's place on the keyboard), so a
// binding does not move when the layout does. What a key is called on screen
// comes from the layout where the browser can say (navigator.keyboard), and
// from a table otherwise.
//
// The choices live in the shared settings store as `replayKeys`, overrides
// only: { [action id]: code }. An action left out has its default.
// ---------------------------------------------------------------------------

/**
 * Where an action works, for telling a clash from two keys that never meet:
 * 'all' everywhere, '2d' / '3d' in that view only, 'roam' while free roam is
 * looking (right button held), when the page's own keys are off.
 */
export const KEY_GROUPS = [
  ['playback', 'Playback'],
  ['view', 'View'],
  ['3d', '3D'],
  ['spectate', 'Spectate'],
  ['roam', 'Free roam']
];

/**
 * Every binding, in the order the keys page and the F1 list show them.
 * `how` is how it is pressed: 'hold' for as long as it is down, 'hover' with
 * the pointer over a player.
 */
export const KEY_ACTIONS = [
  { id: 'play', label: 'Pause / Unpause', code: 'Space', group: 'playback', ctx: 'all' },
  { id: 'back10', label: 'Rewind 10s', code: 'KeyO', group: 'playback', ctx: 'all' },
  { id: 'fwd10', label: 'Forward 10s', code: 'KeyP', group: 'playback', ctx: 'all' },
  { id: 'slow', label: '0.25x speed', code: 'BracketLeft', group: 'playback', ctx: 'all', how: 'hold' },
  { id: 'fast', label: '8x speed', code: 'BracketRight', group: 'playback', ctx: 'all', how: 'hold' },
  { id: 'speed', label: 'Toggle speed', code: 'KeyM', group: 'playback', ctx: 'all' },
  { id: 'stepBack', label: 'Back 2s (Shift 10s)', code: 'ArrowLeft', group: 'playback', ctx: 'all' },
  { id: 'stepFwd', label: 'Forward 2s (Shift 10s)', code: 'ArrowRight', group: 'playback', ctx: 'all' },
  { id: 'rewind', label: '3D rewind', code: 'KeyR', group: 'playback', ctx: '3d', how: 'hold' },
  { id: 'prevRound', label: 'Previous round', code: 'KeyJ', group: 'playback', ctx: 'all' },
  { id: 'nextRound', label: 'Next round', code: 'KeyK', group: 'playback', ctx: 'all' },
  { id: 'keys', label: 'Show / hide the keys list', code: 'F1', group: 'view', ctx: 'all' },
  { id: 'view', label: 'View', code: 'KeyV', group: 'view', ctx: 'all' },
  { id: 'stats', label: 'Match stats', code: 'Tab', group: 'view', ctx: 'all', how: 'hold' },
  { id: 'pencil', label: 'Pencil', code: 'KeyB', group: 'view', ctx: 'all' },
  { id: 'erase', label: 'Erase drawing', code: 'KeyE', group: 'view', ctx: 'all' },
  { id: 'setpos', label: 'Copy setpos', code: 'KeyS', group: 'view', ctx: 'all', how: 'hover' },
  { id: 'note', label: '2D visual note', code: 'KeyQ', group: 'view', ctx: '2d', how: 'hover' },
  { id: 'shot', label: 'Camera shot', code: 'KeyT', group: 'view', ctx: 'all' },
  { id: 'overview', label: '3D radar overview', code: 'KeyQ', group: '3d', ctx: '3d', how: 'hold' },
  { id: 'camera', label: '3D next camera', code: 'KeyY', group: '3d', ctx: '3d' },
  { id: 'follow', label: '3D POV / third', code: 'KeyF', group: '3d', ctx: '3d' },
  { id: 'free', label: '3D fly / walk', code: 'KeyG', group: '3d', ctx: '3d' },
  { id: 'xray', label: '3D X-ray', code: 'KeyX', group: '3d', ctx: '3d' },
  { id: 'flat', label: '3D flat view', code: 'KeyU', group: '3d', ctx: '3d' },
  { id: 'sound', label: '3D sound', code: 'KeyN', group: '3d', ctx: '3d' },
  { id: 'aim', label: '3D aim analysis', code: 'KeyI', group: '3d', ctx: '3d' },
  { id: 'keypresses', label: '3D keypresses', code: 'KeyH', group: '3d', ctx: '3d' },
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 0].map((n) => ({
    id: `spectate${n}`,
    label: `Spectate ${n}`,
    code: `Digit${n}`,
    group: 'spectate',
    ctx: '3d'
  })),
  { id: 'roamFwd', label: 'Forward', code: 'KeyW', group: 'roam', ctx: 'roam' },
  { id: 'roamBack', label: 'Back', code: 'KeyS', group: 'roam', ctx: 'roam' },
  { id: 'roamLeft', label: 'Left', code: 'KeyA', group: 'roam', ctx: 'roam' },
  { id: 'roamRight', label: 'Right', code: 'KeyD', group: 'roam', ctx: 'roam' },
  { id: 'roamUp', label: 'Up / jump', code: 'Space', group: 'roam', ctx: 'roam' },
  { id: 'roamDown', label: 'Down', code: 'KeyC', group: 'roam', ctx: 'roam' },
  { id: 'roamCrouch', label: 'Crouch', code: 'ControlLeft', group: 'roam', ctx: 'roam' },
  { id: 'roamSpeed', label: 'Walk / fast', code: 'ShiftLeft', group: 'roam', ctx: 'roam' }
];

const BY_ID = new Map(KEY_ACTIONS.map((a) => [a.id, a]));

/** Free roam's keys by what controls.js calls them (Controls moveKeys). */
export const ROAM_KEYS = {
  fwd: 'roamFwd',
  back: 'roamBack',
  left: 'roamLeft',
  right: 'roamRight',
  up: 'roamUp',
  down: 'roamDown',
  crouch: 'roamCrouch',
  speed: 'roamSpeed'
};

/** Two actions can clash only where both work. */
export function contextsMeet(a, b) {
  if (a === 'roam' || b === 'roam') return a === b;
  if (a === 'all' || b === 'all') return true;
  return a === b;
}

/** Keys that cannot be bound: Escape cancels a change, and the viewer ignores presses with Alt or the OS key held. */
const NEVER = new Set(['Escape', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight', 'ContextMenu']);
/** Ctrl reaches only free roam's movement: the page's keys ignore a press with Ctrl held. */
const ROAM_ONLY = new Set(['ControlLeft', 'ControlRight']);

/** Whether `code` can be bound to the action `id`. */
export function canBind(id, code) {
  const a = BY_ID.get(id);
  if (!a || !code || NEVER.has(code)) return false;
  if (ROAM_ONLY.has(code) && a.ctx !== 'roam') return false;
  return true;
}

/** A key's other half: the left and right Shift / Ctrl are one key here, and so are a digit and its keypad twin. */
function twin(code) {
  const side = /^(Shift|Control)(Left|Right)$/.exec(code);
  if (side) return side[1] + (side[2] === 'Left' ? 'Right' : 'Left');
  const digit = /^Digit(\d)$/.exec(code);
  if (digit) return `Numpad${digit[1]}`;
  return null;
}

/** Whether a key event is the key `code`. */
export function codeMatches(e, code) {
  if (!code || !e) return false;
  if (e.code === code) return true;
  if (e.code && e.code === twin(code)) return true;
  // Some virtual keyboards send no code at all.
  if (!e.code && code === 'Space' && e.key === ' ') return true;
  return false;
}

const NAMES = {
  Space: 'Space',
  Tab: 'Tab',
  Enter: 'Enter',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'Page up',
  PageDown: 'Page down',
  CapsLock: 'Caps',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
  ControlLeft: 'Ctrl',
  ControlRight: 'Ctrl',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  IntlBackslash: '\\',
  NumpadAdd: 'Num +',
  NumpadSubtract: 'Num -',
  NumpadMultiply: 'Num *',
  NumpadDivide: 'Num /',
  NumpadDecimal: 'Num .',
  NumpadEnter: 'Num Enter'
};

/** What the layout prints on each key, once the browser has said (navigator.keyboard.getLayoutMap). */
let layoutNames = null;
let layoutAsked = false;

/** Ask the browser for the keyboard layout's names; `done` runs if they arrive. */
export function primeLayout(done) {
  if (layoutAsked) return;
  layoutAsked = true;
  try {
    const p = globalThis.navigator?.keyboard?.getLayoutMap?.();
    if (!p) return;
    p.then(
      (map) => {
        layoutNames = map;
        done?.();
      },
      () => {}
    );
  } catch {
    /* not offered */
  }
}

/** A key's name for the screen: "F", "Space", "[", "Ctrl", "Num 4". */
export function codeLabel(code) {
  if (!code) return '';
  if (NAMES[code]) return NAMES[code];
  const printed = layoutNames?.get?.(code);
  if (printed && printed.trim()) return printed.length === 1 ? printed.toUpperCase() : printed;
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1];
  m = /^Digit(\d)$/.exec(code);
  if (m) return m[1];
  m = /^Numpad(\d)$/.exec(code);
  if (m) return `Num ${m[1]}`;
  if (/^F\d{1,2}$/.test(code)) return code;
  return code.replace(/(Left|Right)$/, '');
}

/**
 * The bindings as a settings store has them.
 *
 * @param {{ data: object, save: () => void }} settings  sharedSettings()
 */
export function createViewerKeys(settings) {
  /** A key is being chosen on the keys page: no binding acts meanwhile. */
  let listening = false;
  const stored = () => {
    const k = settings.data?.replayKeys;
    return k && typeof k === 'object' ? k : {};
  };

  function codeOf(id) {
    const a = BY_ID.get(id);
    if (!a) return null;
    const own = stored()[id];
    return typeof own === 'string' && canBind(id, own) ? own : a.code;
  }

  return {
    actions: KEY_ACTIONS,
    codeOf,
    /** The key's name for the screen. */
    label(id) {
      return codeLabel(codeOf(id));
    },
    /** As the F1 list prints it: "Hold R", "Hover + S", "F". */
    hint(id) {
      const a = BY_ID.get(id);
      const name = codeLabel(codeOf(id));
      if (a?.how === 'hold') return `Hold ${name}`;
      if (a?.how === 'hover') return `Hover + ${name}`;
      return name;
    },
    /** Whether a key event is the action's key. Never while a key is being chosen. */
    is(e, id) {
      return !listening && codeMatches(e, codeOf(id));
    },
    /** A key let go: the action's key, whether or not a key is being chosen (a hold still ends). */
    released(e, id) {
      return codeMatches(e, codeOf(id));
    },
    /** The action a key event is, among `ids` (in their order), or null. */
    which(e, ids) {
      if (listening) return null;
      for (const id of ids) if (codeMatches(e, codeOf(id))) return id;
      return null;
    },
    /** Whether the action's key differs from its default. */
    changed(id) {
      return codeOf(id) !== BY_ID.get(id)?.code;
    },
    get listening() {
      return listening;
    },
    set listening(on) {
      listening = Boolean(on);
    },
    /**
     * Bind a key. An action that already had it, somewhere both work, takes
     * this one's old key instead, so no key ever does two things at once.
     * @returns {string[]} the ids that changed, or [] when the key cannot be bound here
     */
    set(id, code) {
      const a = BY_ID.get(id);
      if (!a || !canBind(id, code)) return [];
      const old = codeOf(id);
      if (old === code) return [];
      const next = { ...stored() };
      const changedIds = [id];
      for (const b of KEY_ACTIONS) {
        if (b.id === id || !contextsMeet(a.ctx, b.ctx)) continue;
        const bc = codeOf(b.id);
        if (bc !== code && twin(bc) !== code) continue;
        if (canBind(b.id, old)) {
          if (old === b.code) delete next[b.id];
          else next[b.id] = old;
          changedIds.push(b.id);
        }
      }
      if (code === a.code) delete next[id];
      else next[id] = code;
      settings.data.replayKeys = next;
      settings.save();
      return changedIds;
    },
    /** Every key back to its default. */
    reset() {
      settings.data.replayKeys = {};
      settings.save();
    }
  };
}
