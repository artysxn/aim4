// Run: node src/cs3d/duelRecorder.test.js
//
// A duel match written down as a demo: the package the server accepts, the
// rounds the viewer reads (names in the library's scheme, ticks in its tick
// format, shots, damage and kills under the round's player ids), and the
// score.

const assert = (await import('node:assert/strict')).default;
const { DuelRecorder, isPracticeId, TAIL_TICKS } = await import('./duelRecorder.js');
const { decodeReplayPackage } = await import('../replays/shared/replayPackage.js');
const { readHeader, readRecord } = await import('../replays/shared/tickFormat.js');
const { parseRoundId, demoIdFromFile } = await import('../replays/shared/roundId.js');
const { validatePracticePackage } = await import('../../server/replays/practiceDemos.js');

const you = (x, alive = true) => ({ x, y: 10, z: 0, yaw: 90, pitch: -5, health: alive ? 100 : 0, armor: 100, helmet: true, weapon: 'ak47', alive, duck: 0 });
const bot = (x, alive = true, hp = 100) => ({ x, y: -10, z: 0, yaw: -90, pitch: 0, health: hp, armor: 100, helmet: true, weapon: 'm4a1', alive, duck: 1 });

const rec = new DuelRecorder({ mapCode: 'MIR', mapName: 'Mirage' });
rec.reset({ size: 1, youName: 'Me' });
assert.ok(isPracticeId(rec.id), 'a pd- id');

// Duel 1: you win.
rec.beginRound({ you: { name: 'Me', side: 'T' }, bots: [{ id: 'duel:1', name: 'ZywOo', side: 'CT', weapon: 'm4a1' }], freezeTicks: 38 });
const b1 = rec.idOfBot('duel:1');
assert.equal(b1, 'b1');
for (let t = 0; t < 100; t++) rec.sample([you(t), bot(-t)]);
rec.shot({ player: 'you', weapon: 'weapon_ak47', x: 99, y: 10, z: 0, yaw: 91, pitch: 2 });
rec.damage({ attacker: 'you', victim: b1, hp: 100, weapon: 'ak47', hitgroup: 'head' });
rec.kill({ attacker: 'you', victim: b1, weapon: 'ak47', headshot: true });
rec.decide('won');
// The tail is kept, and no more.
for (let t = 0; t < TAIL_TICKS + 50; t++) rec.sample([you(100), bot(-100, false, 0)]);
rec.endRound({});

// Duel 2: you lose to two bots (a 1v2 in a 1v1 match is fine for the format).
rec.beginRound({
  you: { name: 'Me', side: 'CT' },
  bots: [
    { id: 'duel:1', name: 'a', side: 'T', weapon: 'ak47' },
    { id: 'duel:2', name: 'b', side: 'T', weapon: 'awp' }
  ]
});
for (let t = 0; t < 40; t++) rec.sample([you(t, t < 30), bot(1), bot(2)]);
rec.kill({ attacker: 'b2', victim: 'you', weapon: 'awp' });
rec.decide('lost');
rec.endRound({});

assert.deepEqual(rec.score(), { won: 1, lost: 1 });

const bytes = rec.buildPackage({ result: 'draw' });
const manifest = validatePracticePackage(bytes);
assert.equal(manifest.id, rec.id);
assert.equal(manifest.source, 'practice');
assert.equal(manifest.roundCount, 2);
assert.deepEqual(manifest.score, { team1: 1, team2: 1 });

const { files } = decodeReplayPackage(bytes);
const [r1, r2] = manifest.rounds;
// The library's own round names: the map and the round number read off them,
// the demo off the suffix.
const parsed = parseRoundId(r1.file.split('~')[0]);
assert.ok(parsed, 'round 1 is named in the library scheme');
assert.equal(parsed.map, 'MIR');
assert.equal(parsed.round, 1);
assert.equal(demoIdFromFile(r1.file), rec.id);
assert.equal(parseRoundId(r2.file.split('~')[0]).round, 2);
// Rounds follow on in ticks, with a gap.
assert.ok(r2.startTick > r1.endTick + TAIL_TICKS, 'round 2 starts after round 1 and its tail');

const meta1 = JSON.parse(new TextDecoder().decode(files.get(`rounds/${r1.file}.json`)));
assert.equal(meta1.winner, 1);
assert.equal(meta1.freezeEndTick, meta1.startTick + 38);
assert.deepEqual(meta1.players.map((p) => p.id), ['you', 'b1']);
assert.equal(meta1.events.kills[0].victim, 'b1');
assert.equal(meta1.events.shots[0].weapon, 'ak47', 'weapon_ prefix dropped');
assert.equal(meta1.events.shots[0].final, true, 'recorded shots carry their own direction');
assert.equal(meta1.stats.you.kills, 1);
assert.equal(meta1.stats.b1.deaths, 1);

const ticks = files.get(`rounds/${r1.file}.bin`);
const buf = ticks.buffer.slice(ticks.byteOffset, ticks.byteOffset + ticks.byteLength);
const h = readHeader(buf);
assert.equal(h.tickCount, 100 + TAIL_TICKS + 1, 'the duel, then its tail');
assert.equal(h.firstTick, meta1.startTick);
assert.equal(h.playerCount, 2);
const view = new DataView(buf);
const s0 = readRecord(view, 50, 0);
assert.equal(s0.x, 50);
assert.equal(s0.side, 'T');
assert.equal(meta1.weapons[s0.weapon], 'ak47');
const s1 = readRecord(view, 50, 1);
assert.equal(s1.side, 'CT');
assert.ok(s1.duckAmount > 0.9);
assert.equal(meta1.weapons[s1.weapon], 'm4a1');
assert.ok(!readRecord(view, h.tickCount - 1, 1).alive, 'the dead bot is dead in its tail');

const meta2 = JSON.parse(new TextDecoder().decode(files.get(`rounds/${r2.file}.json`)));
assert.equal(meta2.winner, 2);
assert.equal(meta2.team1Side, 'CT');
assert.equal(meta2.players.length, 3);

// The server takes nothing else.
assert.throws(() => validatePracticePackage(new Uint8Array([1, 2, 3])));

// A new match is a new demo.
const first = rec.id;
rec.reset({ size: 2 });
assert.notEqual(rec.id, first);
assert.equal(rec.buildPackage(), null, 'no rounds, no package');

console.log('duelRecorder: ok');
