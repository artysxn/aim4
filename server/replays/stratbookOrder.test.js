// Run: node server/replays/stratbookOrder.test.js
//
// The stratbook's own order: new strategies last, and the editor's row drag
// moving one strategy within its map side, in the pure list helper and
// through the store on disk.
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { moveStrategyInList } from '../../shared/stratbookOrder.js';

// ---- the list helper -------------------------------------------------------
const s = (id, map = 'ANC', side = 'T') => ({ id, map, side });
const ids = (list) => (list ? list.map((x) => x.id).join(' ') : null);
const book = [s('a'), s('b'), s('m', 'MIR'), s('c'), s('x', 'ANC', 'CT'), s('d')];

assert.equal(ids(moveStrategyInList(book, 'd', { before: 'a' })), 'd a b m c x', 'to the top');
assert.equal(ids(moveStrategyInList(book, 'a', { before: 'd' })), 'b m c x a d', 'down, before a row');
assert.equal(ids(moveStrategyInList(book, 'a', { after: 'd' })), 'b m c x d a', 'after the last row');
assert.equal(ids(moveStrategyInList(book, 'b', {})), 'a m c x d b', 'no neighbour: to the end');
assert.equal(ids(moveStrategyInList(book, 'c', { before: 'b' })), 'a c b m x d', 'past another map');
assert.equal(moveStrategyInList(book, 'a', { before: 'x' }), null, 'not onto the CT side');
assert.equal(moveStrategyInList(book, 'a', { before: 'm' }), null, 'not onto another map');
assert.equal(moveStrategyInList(book, 'zz', { before: 'a' }), null, 'unknown strategy');
assert.equal(moveStrategyInList(book, 'a', { before: 'zz' }), null, 'unknown neighbour');
assert.equal(moveStrategyInList(book, 'a', { before: 'a' }), null, 'not before itself');
assert.equal(ids(book), 'a b m c x d', 'the input list is left as it was');

// ---- through the store -----------------------------------------------------
const ROOT = await fsp.mkdtemp(path.join(os.tmpdir(), 'aim4-sborder-'));
process.env.AIM4_REPLAY_DIR = ROOT;
// ROOT is read at module load, so the env has to be set before the import.
const store = await import('./teamsStore.js');

const owner = { id: 'u_owner', username: 'owner' };
const team = await store.createTeam(owner, 'Order test');
const add = async (name, map = 'ANC', side = 'T') =>
  (await store.upsertStrategy(owner, team.id, { map, side, name })).id;
const one = await add('one');
const two = await add('two');
const ct = await add('ct', 'ANC', 'CT');
const three = await add('three');
const names = async (map = 'ANC', side = 'T') =>
  ((await store.teamById(team.id)).stratbook || [])
    .filter((x) => x.map === map && x.side === side)
    .map((x) => x.name)
    .join(' ');

assert.equal(await names(), 'one two three', 'listed in the order they were added');
await store.moveStrategy(owner, team.id, three, { before: one });
assert.equal(await names(), 'three one two', 'moved to the top');
await store.moveStrategy(owner, team.id, three, { after: two });
assert.equal(await names(), 'one two three', 'moved back to the bottom');
await add('four');
assert.equal(await names(), 'one two three four', 'a new strategy goes last');
await store.upsertStrategy(owner, team.id, { id: one, name: 'one renamed' });
assert.equal(await names(), 'one renamed two three four', 'an edit keeps the place');
assert.equal(await names('ANC', 'CT'), 'ct', 'the other side is untouched');

await assert.rejects(
  store.moveStrategy(owner, team.id, one, { before: ct }),
  /own map and side/,
  'not across sides'
);
await assert.rejects(
  store.moveStrategy({ id: 'u_stranger', username: 'x' }, team.id, one, { before: two }),
  (err) => err.status === 403,
  'only admins move strategies'
);
assert.equal(await names(), 'one renamed two three four', 'a refused move changes nothing');

await fsp.rm(ROOT, { recursive: true, force: true });
console.log('stratbookOrder.test.js ok');
