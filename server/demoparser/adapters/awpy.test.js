// Run: node server/demoparser/adapters/awpy.test.js
//
// The parts of the Awpy adapter that turn its tables into the rows the
// assembler reads. None of this needs Python or a demo: the inputs are the
// shapes awpy_bridge.py sends, cut down to a few rows.

import assert from 'node:assert/strict';
import {
  columnReader,
  displayName,
  hitgroupLabel,
  inventoryNames,
  shapeEvents,
  shapeGrenades,
  userIdResolver,
  variantResolver
} from './awpy.js';
import { PROP_DUCKED, PROP_DUCK_AMOUNT, PROP_ONGROUND, buildFlights } from './assemble.js';
import { bareWeapon } from '../../../src/replays/viewer/equipmentIcons.js';

const A = '76561198000000001';
const B = '76561198000000002';
const C = '76561198000000003';

// ---- names ----------------------------------------------------------------

// Loadouts are stored in demoparser2's spelling; Awpy's stems must land on it.
assert.equal(displayName('incendiary'), 'Incendiary Grenade');
assert.equal(displayName('hkp2000'), 'P2000');
assert.equal(displayName('knife_karambit'), 'Karambit');
assert.equal(displayName('weapon_ak47'), 'AK-47');
assert.equal(displayName('knife_t'), 'knife_t');
assert.equal(displayName('something_new'), 'something_new', 'unknown stems pass through');
assert.equal(displayName(null), null);

// The tick buffer's dictionary goes through bareWeapon. These are the stems
// every stored round already uses; a translation that drifts would split one
// weapon into two dictionary entries across the library.
for (const [stem, stored] of [
  ['incendiary', 'incendiary_grenade'],
  ['hegrenade', 'high_explosive_grenade'],
  ['smokegrenade', 'smoke_grenade'],
  ['flashbang', 'flashbang'],
  ['c4', 'c4'],
  ['elite', 'elite'],
  ['glock', 'glock'],
  ['m4a1_silencer', 'm4a1_silencer'],
  ['usp_silencer', 'usp_silencer'],
  ['knife_m9_bayonet', 'knife_m9_bayonet'],
  ['knife_karambit', 'knife_karambit'],
  ['knife', 'knife'],
  ['knife_t', 'knife_t']
]) {
  assert.equal(bareWeapon(displayName(stem)), stored, `${stem} -> ${stored}`);
}

// Awpy lists an item once; a second flashbang is the one real duplicate.
assert.deepEqual(inventoryNames('knife_flip,glock,smokegrenade,flashbang', 2), [
  'Flip Knife',
  'Glock-18',
  'Smoke Grenade',
  'Flashbang',
  'Flashbang'
]);
assert.deepEqual(inventoryNames('knife_t,deagle,c4', 0), ['knife_t', 'Desert Eagle', 'C4 Explosive']);
assert.deepEqual(inventoryNames('', 0), []);
assert.deepEqual(inventoryNames(null), []);

// Limb hits keep demoparser2's words (see HITGROUP_NAMES for why).
assert.equal(hitgroupLabel('1'), 'head');
assert.equal(hitgroupLabel(2), 'chest');
assert.equal(hitgroupLabel('5'), 'right_arm');
assert.equal(hitgroupLabel('0'), 'generic');
assert.equal(hitgroupLabel(null), '');

// ---- user ids -------------------------------------------------------------

{
  const raw = {
    weapon_fire: { tick: [100, 200, 900], userid: ['4', '7', '4'] },
    player_hurt: { tick: [150], userid: ['9'], attacker: ['4'] }
  };
  const datasets = {
    shots: { tick: [100, 200, 900], steamid: [A, B, C] },
    damages: { tick: [150], victim_steamid: [B] }
  };
  const steamOf = userIdResolver(raw, datasets);
  assert.equal(steamOf('4', 100), A);
  assert.equal(steamOf('7', 5000), B);
  // Slot 4 changed hands at tick 900: before that it is still the first owner.
  assert.equal(steamOf('4', 899), A);
  assert.equal(steamOf('4', 900), C);
  // A lookup before a slot was ever seen takes its first owner.
  assert.equal(steamOf('7', 1), B);
  assert.equal(steamOf('9', 150), B);
  // 65535 is the world. It never acts, so it never resolves.
  assert.equal(steamOf('65535', 100), '');
  assert.equal(steamOf(null, 100), '');
}

// A dataset that does not line up with its raw event teaches nothing, rather
// than teaching the wrong pairs.
{
  const steamOf = userIdResolver(
    { weapon_fire: { tick: [100, 200], userid: ['4', '7'] } },
    { shots: { tick: [100, 201], steamid: [A, B] } }
  );
  assert.equal(steamOf('4', 100), '');
}

// ---- events ---------------------------------------------------------------

{
  const tables = {
    datasets: {
      rounds: {
        round_num: [1, 2, 3],
        start_tick: [1, 500, 5000],
        freeze_end_tick: [200, 700, 6000],
        end_tick: [400, 3000, 9000],
        official_end_tick: [500, 3448, 9000],
        winner: [3, 2, 3],
        winner_side: ['counter-terrorist', 'terrorist', 'counter-terrorist'],
        reason: [8, 9, 8],
        is_knife_round: [true, false, false]
      },
      shots: {
        tick: [1000, 1100],
        steamid: [A, B],
        weapon: ['weapon_ak47', 'weapon_molotov'],
        x: [10, 20],
        y: [11, 21],
        z: [12, 22],
        pitch: [1, 2],
        yaw: [3, 4],
        // State one tick earlier, as the bridge reads it back. The second
        // shot has none, so Awpy's own values stand in.
        px: [9, null],
        py: [9.5, null],
        pz: [9.9, null],
        ppitch: [0.5, null],
        pyaw: [2.5, null]
      },
      damages: { tick: [1200, 1300], victim_steamid: [B, B] },
      kills: { tick: [1300], victim_steamid: [B] },
      bomb: {
        tick: [2000, 2200, 2300],
        event: ['start_plant', 'finish_plant', 'defuse'],
        steamid: [A, A, B],
        bombsite: [null, 'B', 'B'],
        x: [1, 1, 1],
        y: [2, 2, 2],
        z: [3, 3, 3],
        px: [4, 4, null],
        py: [5, 5, null],
        pz: [6, 6, null]
      }
    },
    raw: {
      weapon_fire: { tick: [1000, 1100], userid: ['4', '7'] },
      player_hurt: {
        tick: [1200, 1300],
        userid: ['7', '7'],
        attacker: ['4', '65535'],
        dmg_health: ['27', '80'],
        weapon: ['ak47', ''],
        hitgroup: ['5', '0']
      },
      player_death: {
        tick: [1300],
        userid: ['7'],
        attacker: ['7'],
        assister: ['4'],
        weapon: ['world'],
        headshot: ['false'],
        noscope: ['false'],
        thrusmoke: ['true'],
        penetrated: ['0'],
        attackerblind: ['true']
      },
      bomb_exploded: { tick: [2900], userid: ['4'], site: ['432'] },
      item_pickup: { tick: [1500], userid: ['7'], item: ['deagle'] },
      smokegrenade_detonate: {
        tick: [1800],
        userid: ['4'],
        entityid: ['325'],
        x: ['-954.79'],
        y: ['-1416.2'],
        z: ['-165.9']
      },
      inferno_startburn: { tick: [1900], entityid: ['330'], x: ['1'], y: ['2'], z: ['3'] }
    }
  };
  const rows = shapeEvents(tables);
  const named = (eventName) => rows.filter((e) => e.event_name === eventName);

  // The knife round is dropped; the other two become boundary events.
  assert.deepEqual(named('round_start').map((e) => e.tick), [500, 5000]);
  assert.deepEqual(named('round_freeze_end').map((e) => e.tick), [700, 6000]);
  const ends = named('round_end');
  assert.deepEqual(ends.map((e) => [e.tick, e.winner, e.reason]), [
    [3000, 'T', 9],
    [9000, 'CT', 8]
  ]);
  assert.ok(ends.every((e) => e.total_rounds_played === 0), 'rounds carry no number');
  // The last round's official end only repeats its end tick, so it is left
  // for the assembler's own rule.
  assert.deepEqual(named('round_officially_ended').map((e) => e.tick), [3448]);

  // Shots carry the previous tick's state, falling back to Awpy's.
  assert.deepEqual(
    named('weapon_fire').map((e) => [e.user_steamid, e.weapon, e.user_X, e.user_yaw]),
    [
      [A, 'weapon_ak47', 9, 2.5],
      [B, 'weapon_molotov', 20, 4]
    ]
  );

  // Damage comes from the raw event: the weapon as recorded, the attacker by
  // user id (the world resolves to nobody), booleans and numbers read back
  // from strings.
  assert.deepEqual(
    named('player_hurt').map((e) => [e.attacker_steamid, e.user_steamid, e.dmg_health, e.weapon, e.hitgroup]),
    [
      [A, B, 27, 'ak47', 'right_arm'],
      ['', B, 80, '', 'generic']
    ]
  );

  const [death] = named('player_death');
  assert.equal(death.user_steamid, B);
  assert.equal(death.attacker_steamid, B, 'a world death names the victim, as the event does');
  assert.equal(death.assister_steamid, A);
  assert.equal(death.headshot, false, "the string 'false' is not truthy");
  assert.equal(death.thrusmoke, true);
  assert.equal(death.attackerblind, true);

  // start_plant has no counterpart and is dropped. No site is passed on.
  assert.deepEqual(named('bomb_planted').map((e) => [e.tick, e.user_steamid, e.user_X]), [[2200, A, 4]]);
  assert.deepEqual(named('bomb_defused').map((e) => [e.tick, e.user_steamid, e.user_X]), [[2300, B, 1]]);
  assert.ok(rows.every((e) => !('site' in e)), 'the bomb site is held back on purpose');
  assert.deepEqual(named('bomb_exploded').map((e) => [e.tick, e.user_steamid]), [[2900, A]]);

  assert.deepEqual(named('item_pickup').map((e) => [e.tick, e.user_steamid, e.item]), [[1500, B, 'deagle']]);

  const [smoke] = named('smokegrenade_detonate');
  assert.deepEqual([smoke.entityid, smoke.x, smoke.user_steamid], [325, -954.79, A]);
  assert.equal(named('inferno_startburn')[0].user_steamid, '', 'an inferno has no thrower on its event');
}

// With no raw kill or damage events the datasets stand in.
{
  const rows = shapeEvents({
    datasets: {
      kills: {
        tick: [10],
        attacker_steamid: [A],
        victim_steamid: [B],
        assister_steamid: [null],
        weapon: ['ak47'],
        headshot: [true],
        noscope: [false],
        penetrated: [1],
        thrusmoke: [false]
      },
      damages: {
        tick: [9],
        attacker_steamid: [A],
        victim_steamid: [B],
        weapon: ['ak47'],
        dmg_health: [100],
        hitgroup: [1]
      }
    },
    raw: {}
  });
  assert.deepEqual(
    rows.map((e) => [e.event_name, e.attacker_steamid, e.user_steamid]),
    [
      ['player_death', A, B],
      ['player_hurt', A, B]
    ]
  );
  assert.equal(rows[1].hitgroup, 'head');
}

assert.deepEqual(shapeEvents({}), []);
assert.deepEqual(shapeEvents(null), []);

// A recording that begins as round 1 goes live: Awpy knows how the round
// ended but not when it started. It is still handed on, starting at the first
// tick and with no freeze end, which is the shape the assembler keeps.
{
  const rows = shapeEvents({
    datasets: {
      rounds: {
        round_num: [1, 2],
        start_tick: [null, 4942],
        freeze_end_tick: [null, 6222],
        end_tick: [4494, 10440],
        official_end_tick: [4942, 10888],
        winner: [2, 3],
        winner_side: ['terrorist', 'counter-terrorist'],
        reason: [9, 8],
        is_knife_round: [false, false]
      }
    },
    raw: {}
  });
  const of = (eventName) => rows.filter((e) => e.event_name === eventName).map((e) => e.tick);
  assert.deepEqual(of('round_start'), [1, 4942]);
  assert.deepEqual(of('round_freeze_end'), [6222], 'the first round has no freeze end to report');
  assert.deepEqual(of('round_end'), [4494, 10440]);
  assert.deepEqual(of('round_officially_ended'), [4942, 10888]);
}

// Only the FIRST round can lack a start. One in mid-match is a hole in Awpy's
// table, not a recording that began there, and is dropped.
{
  const rows = shapeEvents({
    datasets: {
      rounds: {
        round_num: [1, 2],
        start_tick: [100, null],
        freeze_end_tick: [300, null],
        end_tick: [4000, 9000],
        official_end_tick: [4448, 9448],
        winner: [2, 3],
        winner_side: ['terrorist', 'counter-terrorist'],
        reason: [9, 8],
        is_knife_round: [false, false]
      }
    },
    raw: {}
  });
  assert.deepEqual(rows.filter((e) => e.event_name === 'round_end').map((e) => e.tick), [4000]);
}

// ---- weapon twins ---------------------------------------------------------

{
  // Player A buys an M4A1-S (definition index 60) at tick 500 and picks up an
  // M4A4 (16) at 2000. Awpy says "m4a1" throughout.
  const raw = {
    item_pickup: {
      tick: [500, 600, 2000, 700],
      userid: ['4', '4', '4', '7'],
      item: ['m4a1_silencer', 'hkp2000', 'm4a1', 'deagle'],
      // 61 is the USP-S, although the event's own name says hkp2000.
      defindex: ['60', '61', '16', '1']
    }
  };
  const steamOf = (userid) => ({ 4: A, 7: B })[userid] || '';
  const variant = variantResolver(raw, steamOf);
  assert.equal(variant(A, 499, 'm4a1'), 'm4a1', 'nothing picked up yet: Awpy stands');
  assert.equal(variant(A, 500, 'm4a1'), 'm4a1_silencer');
  assert.equal(variant(A, 1999, 'm4a1'), 'm4a1_silencer');
  assert.equal(variant(A, 2000, 'm4a1_silencer'), 'm4a1', 'the latest pickup wins, either way round');
  assert.equal(variant(A, 900, 'hkp2000'), 'usp_silencer', 'the definition index decides, not the item name');
  assert.equal(variant(B, 900, 'm4a1'), 'm4a1', 'another player is not affected');
  assert.equal(variant(B, 900, 'deagle'), 'deagle');
  assert.equal(variant(A, 900, 'ak47'), 'ak47', 'a weapon with no twin is never looked up');

  // Loadouts go through the same correction.
  assert.deepEqual(
    inventoryNames('knife,hkp2000,m4a1', 0, (stem) => variant(A, 900, stem)),
    ['knife', 'USP-S', 'M4A1-S']
  );
}

// A demo whose pickups carry no definition index changes nothing.
{
  const variant = variantResolver({ item_pickup: { tick: [5], userid: ['4'], item: ['m4a1_silencer'] } }, () => A);
  assert.equal(variant(A, 100, 'm4a1'), 'm4a1');
  assert.equal(variantResolver()(A, 100, 'm4a1'), 'm4a1');
}

// ---- grenades -------------------------------------------------------------

{
  // An HE that flies for four ticks (one of them skipped), rests for six, and
  // whose entity lives until tick 110.
  const tables = {
    datasets: {
      grenades: {
        tick: [100, 101, 103, 104],
        thrower_steamid: [A, A, A, A],
        type: ['he', 'he', 'he', 'he'],
        entity_id: [132, 132, 132, 132],
        x: [0, 10, 30, 40],
        y: [0, 0, 0, 0],
        z: [0, 0, 0, 0],
        start_tick: [100, 100, 100, 100],
        end_tick: [110, 110, 110, 110]
      }
    }
  };
  const rows = shapeGrenades(tables);
  const ticks = rows.map((r) => r.tick);
  // The single skipped tick (102) stays a gap; the resting tail is filled.
  assert.deepEqual(ticks, [100, 101, 103, 104, 105, 106, 107, 108, 109, 110]);
  assert.ok(rows.slice(4).every((r) => r.x === 40), 'the tail holds the last position');
  assert.equal(rows[0].grenade_entity_id, 132);
  assert.equal(rows[0].grenade_type, 'he');
  assert.equal(rows[0].steamid, A);

  // One flight, ending when the entity does, so a detonation at 109 pairs
  // with it. Before the tail was filled this flight ended at 104.
  const flights = buildFlights(rows);
  assert.equal(flights.length, 1);
  assert.equal(flights[0].type, 'hegrenade');
  assert.equal(flights[0].throwTick, 100);
  assert.equal(flights[0].endTick, 110);
}

{
  // A grenade that stops, lies still for 40 ticks, and is nudged once more.
  // The long gap is filled, so it stays ONE flight (a gap over 16 ticks reads
  // as a recycled entity id). The same id thrown again later is a second one.
  const g = {
    tick: [200, 201, 241, 5000],
    thrower_steamid: [A, A, A, B],
    type: ['flashbang', 'flashbang', 'flashbang', 'smoke'],
    entity_id: [77, 77, 77, 77],
    x: [0, 5, 6, 100],
    y: [0, 0, 0, 0],
    z: [0, 0, 0, 0],
    start_tick: [200, 200, 200, 5000],
    end_tick: [241, 241, 241, 5001]
  };
  const flights = buildFlights(shapeGrenades({ datasets: { grenades: g } }));
  assert.deepEqual(
    flights.map((f) => [f.type, f.throwTick, f.endTick, f.steamId]),
    [
      ['flashbang', 200, 241, A],
      ['smokegrenade', 5000, 5001, B]
    ]
  );
}

assert.deepEqual(shapeGrenades({}), []);

// ---- tick columns ---------------------------------------------------------

{
  // Two rows laid out the way op_ticks writes them: each column on an 8-byte
  // boundary, little-endian.
  const spec = [
    ['tick', 'i32', Int32Array, [6000, 6000]],
    ['x', 'f32', Float32Array, [1.5, -2.25]],
    ['y', 'f32', Float32Array, [3, 4]],
    ['z', 'f32', Float32Array, [5, 6]],
    ['pitch', 'f32', Float32Array, [10, 20]],
    ['yaw', 'f32', Float32Array, [30, 40]],
    ['duck', 'f32', Float32Array, [0.5, 0]],
    ['flash', 'f32', Float32Array, [0, 2.5]],
    ['health', 'i16', Int16Array, [100, 0]],
    ['armor', 'i16', Int16Array, [87, 0]],
    ['weapon', 'u16', Uint16Array, [0, 1]],
    // scoped | helmet | ducked | alive, then airborne and dead.
    ['bits', 'u16', Uint16Array, [1 | 4 | 16 | 64, 32]],
    ['player', 'u8', Uint8Array, [0, 1]],
    ['team', 'u8', Uint8Array, [2, 3]]
  ];
  const columns = [];
  const chunks = [];
  let offset = 0;
  for (const [colName, dtype, Type, values] of spec) {
    const pad = (8 - (offset % 8)) % 8;
    if (pad) chunks.push(Buffer.alloc(pad));
    offset += pad;
    const bytes = Buffer.from(new Type(values).buffer);
    columns.push({ name: colName, dtype, offset });
    chunks.push(bytes);
    offset += bytes.length;
  }
  const reader = columnReader(Buffer.concat(chunks), {
    rows: 2,
    columns,
    players: [A, B],
    names: { [A]: 'one', [B]: 'two' },
    // One weapon in the dictionary: index 1 is past its end, meaning "none".
    weapons: ['incendiary']
  });
  assert.equal(reader.length, 2);

  const first = { ...reader.at(0) };
  assert.equal(first.tick, 6000);
  assert.equal(first.steamid, A);
  assert.equal(first.name, 'one');
  assert.deepEqual([first.X, first.Y, first.Z], [1.5, 3, 5]);
  assert.deepEqual([first.pitch, first.yaw], [10, 30]);
  assert.deepEqual([first.health, first.armor_value, first.team_num], [100, 87, 2]);
  assert.equal(first.active_weapon_name, 'Incendiary Grenade');
  assert.equal(first.is_alive, true);
  assert.equal(first.is_scoped, true);
  assert.equal(first.has_helmet, true);
  assert.equal(first.is_defusing, false);
  assert.equal(first[PROP_DUCKED], true);
  assert.equal(first[PROP_DUCK_AMOUNT], 0.5);
  assert.equal(first[PROP_ONGROUND] & 1, 1, 'on the ground: FL_ONGROUND set');

  // A held weapon with a twin is put through the resolver, by player and tick.
  const fixed = columnReader(
    Buffer.concat(chunks),
    { rows: 2, columns, players: [A, B], names: {}, weapons: ['m4a1'] },
    (steamid, tick, stem) => (steamid === A && tick === 6000 ? 'm4a1_silencer' : stem)
  );
  assert.equal(fixed.at(0).active_weapon_name, 'M4A1-S');

  const second = reader.at(1);
  assert.equal(second.steamid, B);
  assert.equal(second.active_weapon_name, null);
  assert.equal(second.is_alive, false);
  assert.equal(second[PROP_ONGROUND] & 1, 0, 'airborne: FL_ONGROUND clear');
  assert.equal(second.flash_duration, 2.5);
}

console.log('awpy.test: ok');
