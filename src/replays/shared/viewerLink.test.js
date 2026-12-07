// Run: node src/replays/shared/viewerLink.test.js
//
// Short viewer links (r= one round, d= whole match, t= z= f=) and the old
// round= / tick= / zoom= / px= / py= / focus= / demo= links they replace.

import assert from 'node:assert/strict';
import {
  fileForRound,
  packDemoId,
  readViewerLink,
  roundNumberOf,
  unpackDemoId,
  viewerHref,
  viewerLinkPairs,
  writeViewerLink
} from './viewerLink.js';

const FILE = 'mWR-SZf-100-ANC-01_FxQ-VGI-hZ5-JM7-PGj_UQG-MF4-YlX-06s-PCk~67743e707cd66c67';
const DEMO = '67743e707cd66c67';
const q = (href) => Object.fromEntries(new URL(href, 'http://x').searchParams);

// Demo ids pack to 11 chars and come back exactly, for every nibble.
assert.equal(packDemoId(DEMO).length, 11);
assert.equal(unpackDemoId(packDemoId(DEMO)), DEMO);
for (const id of ['0000000000000000', 'ffffffffffffffff', '0123456789abcdef', 'fedcba9876543210', '8000000000000001']) {
  assert.equal(unpackDemoId(packDemoId(id)), id, id);
}
{
  let s = 7;
  for (let i = 0; i < 500; i++) {
    let id = '';
    for (let j = 0; j < 16; j++) id += ((s = (s * 16807) % 2147483647) % 16).toString(16);
    assert.equal(unpackDemoId(packDemoId(id)), id, id);
  }
}
// Not a 16-hex id: rides raw behind a star. Uppercase hex is not the store's shape, so it rides raw too.
assert.equal(packDemoId('sample-faze-1'), '*sample-faze-1');
assert.equal(unpackDemoId('*sample-faze-1'), 'sample-faze-1');
assert.equal(packDemoId('ABCDEF0123456789'), '*ABCDEF0123456789');
assert.equal(packDemoId('bad id!'), '');
assert.equal(packDemoId(''), '');
assert.equal(unpackDemoId('short'), '');
assert.equal(unpackDemoId('*'), '');

assert.equal(roundNumberOf(FILE), 1);
assert.equal(roundNumberOf(FILE.replace('-ANC-01_', '-ANC-17_')), 17);
assert.equal(roundNumberOf('nonsense'), 0);

// One round, with the moment the user's long link carried.
{
  const href = viewerHref({ file: FILE, tick: 1441, zoom: 1.57, panX: -4, panY: 103 });
  assert.equal(href, `/demos?r=${packDemoId(DEMO)}.1&t=1441&z=1.57_-4_103`);
  assert.ok(href.length < 50, href);
  assert.ok(!/%/.test(href), 'nothing percent-encoded');
  const link = readViewerLink(q(href));
  assert.equal(link.kind, 'round');
  assert.equal(link.demoId, DEMO);
  assert.equal(link.round, 1);
  assert.equal(link.file, '');
  assert.deepEqual(link.moment, { tick: 1441, zoom: 1.57, panX: -4, panY: 103, focus: '' });
}

// Zoom without pan, zoom at 1 (dropped), no tick at all.
assert.deepEqual(viewerLinkPairs({ file: FILE, tick: 10, zoom: 2 }), [['r', `${packDemoId(DEMO)}.1`], ['t', '10'], ['z', '2']]);
assert.deepEqual(viewerLinkPairs({ file: FILE, tick: 10, zoom: 1 }), [['r', `${packDemoId(DEMO)}.1`], ['t', '10']]);
assert.deepEqual(viewerLinkPairs({ file: FILE }), [['r', `${packDemoId(DEMO)}.1`]]);
assert.equal(readViewerLink(q(viewerHref({ file: FILE }))).moment, null);
assert.deepEqual(readViewerLink({ r: `${packDemoId(DEMO)}.1`, t: '0', z: '3' }).moment, { tick: 0, zoom: 3, panX: 0, panY: 0, focus: '' });

// A player to frame.
{
  const link = readViewerLink(q(viewerHref({ file: FILE, tick: 900, focus: 'Xy9' })));
  assert.equal(link.moment.focus, 'Xy9');
  assert.equal(link.moment.tick, 900);
}

// The whole match: d=, with the round to start on, or without one.
{
  const href = viewerHref({ file: FILE, demoId: DEMO, whole: true, tick: 1441 });
  assert.equal(href, `/demos?d=${packDemoId(DEMO)}.1&t=1441`);
  const link = readViewerLink(q(href));
  assert.equal(link.kind, 'demo');
  assert.equal(link.demoId, DEMO);
  assert.equal(link.round, 1);
  assert.equal(link.moment.tick, 1441);
  assert.equal(viewerHref({ demoId: DEMO, whole: true }), `/demos?d=${packDemoId(DEMO)}`);
  const bare = readViewerLink({ d: packDemoId(DEMO) });
  assert.equal(bare.kind, 'demo');
  assert.equal(bare.round, 0);
  assert.equal(bare.moment, null);
  // The match is named by its id when the file belongs to another demo: no round from elsewhere.
  assert.equal(viewerHref({ file: FILE, demoId: 'aaaaaaaaaaaaaaaa', whole: true }), `/demos?d=${packDemoId('aaaaaaaaaaaaaaaa')}`);
  // Whole with no id given: the round file's own demo. With an unusable id: just the round.
  assert.equal(viewerHref({ file: FILE, whole: true }), `/demos?d=${packDemoId(DEMO)}.1`);
  assert.equal(viewerHref({ file: FILE, demoId: 'bad id', whole: true }), viewerHref({ file: FILE }));
}

// A round file from before the demo suffix: no short form, still opens by name.
{
  const old = 'mWR-SZf-100-ANC-01_FxQ-VGI-hZ5-JM7-PGj_UQG-MF4-YlX-06s-PCk';
  const href = viewerHref({ file: old, tick: 5 });
  assert.equal(href, `/demos?round=${old}&t=5`);
  const link = readViewerLink(q(href));
  assert.equal(link.kind, 'round');
  assert.equal(link.file, old);
  assert.equal(link.moment.tick, 5);
}

// Old links read exactly as before.
{
  const old = readViewerLink(
    q(`/demos?round=${encodeURIComponent(FILE)}&tick=1441&zoom=1.57&px=-4&py=103`)
  );
  assert.equal(old.kind, 'round');
  assert.equal(old.file, FILE);
  assert.equal(old.demoId, DEMO);
  assert.equal(old.round, 1);
  assert.deepEqual(old.moment, { tick: 1441, zoom: 1.57, panX: -4, panY: 103, focus: '' });
  assert.equal(readViewerLink({ round: FILE, tick: '7', focus: 'P1' }).moment.focus, 'P1');
  assert.equal(readViewerLink({ round: FILE }).moment, null);
  const demo = readViewerLink({ demo: DEMO });
  assert.equal(demo.kind, 'demo');
  assert.equal(demo.demoId, DEMO);
  assert.equal(demo.moment, null);
  assert.equal(readViewerLink({ round: FILE, tick: 'abc' }).moment, null);
}

// Junk: nothing to open.
assert.equal(readViewerLink({}), null);
assert.equal(readViewerLink({ r: 'nope' }), null);
assert.equal(readViewerLink({ r: packDemoId(DEMO) }), null, 'a round link names a round');
assert.equal(readViewerLink({ r: `${packDemoId(DEMO)}.x` }), null);
assert.equal(readViewerLink({ d: 'tooshort.3' }), null);
// A bad short link still lets a good old one through.
assert.equal(readViewerLink({ r: 'nope', round: FILE }).file, FILE);

// URLSearchParams works as the source too.
assert.equal(readViewerLink(new URLSearchParams(`r=${packDemoId(DEMO)}.1&t=3`)).moment.tick, 3);

// Guard keys: stable per link, distinct between a round and the whole match.
assert.notEqual(readViewerLink({ r: `${packDemoId(DEMO)}.1` }).key, readViewerLink({ d: `${packDemoId(DEMO)}.1` }).key);

// Rewriting a URL drops every old key and the other mode's key.
{
  const sp = new URLSearchParams(`page=2&round=${FILE}&tick=1&zoom=2&px=1&py=1&focus=a&demo=${DEMO}&d=x`);
  writeViewerLink(sp, { file: FILE, tick: 50 });
  assert.equal(sp.toString(), `page=2&r=${packDemoId(DEMO)}.1&t=50`);
  writeViewerLink(sp, { file: FILE, demoId: DEMO, whole: true, tick: 60, zoom: 2.5, panX: 3, panY: 0 });
  assert.equal(sp.toString(), `page=2&d=${packDemoId(DEMO)}.1&t=60&z=2.5_3_0`);
}

// Round number -> file, from a demo's round list (with and without `round` on each row).
{
  const rounds = [
    { file: FILE, round: 1 },
    { file: FILE.replace('-ANC-01_', '-ANC-02_'), round: 2 }
  ];
  assert.equal(fileForRound(rounds, 2), rounds[1].file);
  assert.equal(fileForRound(rounds.map((r) => ({ file: r.file })), 2), rounds[1].file);
  assert.equal(fileForRound(rounds, 3), '');
  assert.equal(fileForRound(rounds, 0), '');
  assert.equal(fileForRound(null, 1), '');
}

console.log('viewerLink: all assertions passed');
