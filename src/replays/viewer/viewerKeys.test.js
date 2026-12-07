// node src/replays/viewer/viewerKeys.test.js
import assert from 'node:assert/strict';
import { KEY_ACTIONS, canBind, codeLabel, codeMatches, contextsMeet, createViewerKeys } from './viewerKeys.js';

const store = (keys = {}) => {
  const s = { data: { replayKeys: keys }, saves: 0 };
  s.save = () => {
    s.saves++;
  };
  return s;
};
const ev = (code, key = '') => ({ code, key });

// Ids are unique, and no two defaults clash where both work.
{
  const ids = KEY_ACTIONS.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length, 'ids unique');
  for (const a of KEY_ACTIONS) {
    for (const b of KEY_ACTIONS) {
      if (a === b || a.code !== b.code) continue;
      assert.ok(!contextsMeet(a.ctx, b.ctx), `defaults clash: ${a.id} and ${b.id} on ${a.code}`);
    }
  }
}

// Defaults, matching, the keypad and both Shifts.
{
  const k = createViewerKeys(store());
  assert.equal(k.codeOf('xray'), 'KeyX');
  assert.ok(k.is(ev('KeyX'), 'xray'));
  assert.ok(!k.is(ev('KeyZ'), 'xray'));
  assert.ok(k.is(ev('Numpad3'), 'spectate3'), 'keypad digit');
  assert.ok(k.is(ev('ShiftRight'), 'roamSpeed'), 'right Shift');
  assert.ok(k.is(ev('', ' '), 'play'), 'Space with no code');
  assert.equal(k.which(ev('KeyJ'), ['nextRound', 'prevRound']), 'prevRound');
  assert.equal(k.hint('rewind'), 'Hold R');
  assert.equal(k.hint('setpos'), 'Hover + S');
  assert.equal(k.hint('play'), 'Space');
}

// Rebinding swaps with whatever had the key, where both work.
{
  const s = store();
  const k = createViewerKeys(s);
  assert.deepEqual(k.set('xray', 'KeyU').sort(), ['flat', 'xray']);
  assert.equal(k.codeOf('xray'), 'KeyU');
  assert.equal(k.codeOf('flat'), 'KeyX');
  assert.deepEqual(s.data.replayKeys, { xray: 'KeyU', flat: 'KeyX' });
  assert.ok(s.saves > 0);
  // Back to its default: the override goes, and so does the other one's.
  k.set('xray', 'KeyX');
  assert.deepEqual(s.data.replayKeys, {});
  assert.equal(k.codeOf('flat'), 'KeyU');
}

// A 2D-only and a 3D-only action share Q without clashing; Space is play and fly-up both.
{
  const k = createViewerKeys(store());
  assert.equal(k.codeOf('note'), 'KeyQ');
  assert.equal(k.codeOf('overview'), 'KeyQ');
  // Something for everywhere on Q moves both off it.
  const changed = k.set('play', 'KeyQ');
  assert.deepEqual(changed.sort(), ['note', 'overview', 'play']);
  assert.equal(k.codeOf('note'), 'Space');
  assert.equal(k.codeOf('overview'), 'Space');
  assert.equal(k.codeOf('roamUp'), 'Space', 'free roam is untouched');
}

// What cannot be bound.
{
  assert.ok(!canBind('play', 'Escape'));
  assert.ok(!canBind('play', 'AltLeft'));
  assert.ok(!canBind('play', 'ControlLeft'), 'Ctrl only for free roam');
  assert.ok(canBind('roamCrouch', 'ControlRight'));
  const k = createViewerKeys(store({ play: 'Escape', xray: 42 }));
  assert.equal(k.codeOf('play'), 'Space', 'a stored key that cannot be bound is ignored');
  assert.equal(k.codeOf('xray'), 'KeyX');
  assert.deepEqual(k.set('play', 'Escape'), []);
}

// Nothing acts while a key is being chosen.
{
  const k = createViewerKeys(store());
  k.listening = true;
  assert.ok(!k.is(ev('Space'), 'play'));
  assert.equal(k.which(ev('KeyJ'), ['prevRound']), null);
  k.listening = false;
  assert.ok(k.is(ev('Space'), 'play'));
}

// Names.
{
  assert.equal(codeLabel('KeyF'), 'F');
  assert.equal(codeLabel('Digit0'), '0');
  assert.equal(codeLabel('BracketLeft'), '[');
  assert.equal(codeLabel('ControlLeft'), 'Ctrl');
  assert.equal(codeLabel('Numpad4'), 'Num 4');
  assert.equal(codeLabel('F1'), 'F1');
  assert.ok(codeMatches(ev('ControlRight'), 'ControlLeft'));
}

// Reset.
{
  const s = store({ xray: 'KeyZ' });
  const k = createViewerKeys(s);
  k.reset();
  assert.deepEqual(s.data.replayKeys, {});
  assert.equal(k.codeOf('xray'), 'KeyX');
}

console.log('viewerKeys.test.js: ok');
