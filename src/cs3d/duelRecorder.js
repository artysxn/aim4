// ---------------------------------------------------------------------------
// src/cs3d/duelRecorder.js
// A Map Practice duel match, written down as a demo the replay viewer plays.
//
// Every duel of a match is one round of an .aim4replay package in the same
// form the library's parser writes (src/replays/shared/tickFormat.js for the
// ticks, the round meta the viewer reads: players, weapons, shots, damage,
// kills), so the viewer needs no practice path of its own: the package is
// served by server/replays/practiceDemos.js under a `pd-` id and the viewer
// asks for it like any other demo.
//
// You are slot 0 on team 1 and the bots are slots 1..3 on team 2, whichever
// side each of you had. Ticks are the duel's own (64 a second), counted on
// across the match with a second's gap between duels, the way rounds sit in
// a real demo. Positions are the feet and the angles the view, as the parser
// records them; the viewer adds the eye height and the recoil itself.
// ---------------------------------------------------------------------------

import {
  writeHeader,
  writeRecord,
  totalBytes,
  FLAG_ALIVE,
  FLAG_DUCKING,
  FLAG_SCOPED,
  FLAG_AIRBORNE,
  FLAG_HAS_HELMET
} from '../replays/shared/tickFormat.js';
import { encodeReplayPackage } from '../replays/shared/replayPackage.js';
import { MAPS, buildRoundId, shortIdFor } from '../replays/shared/roundId.js';

export const PRACTICE_PREFIX = 'pd-';
/** Ticks between one duel's end and the next one's start. */
const ROUND_GAP = 64;
/** Ticks kept after a duel is decided (the kill, the fall). */
export const TAIL_TICKS = 64;

const enc = new TextEncoder();

/** `pd-` and 16 hex: the only shape server/replays/practiceDemos.js accepts. */
export function newPracticeId(rand = Math.random) {
  let hex = '';
  for (let i = 0; i < 16; i++) hex += Math.floor(rand() * 16).toString(16);
  return `${PRACTICE_PREFIX}${hex}`;
}

export function isPracticeId(id) {
  return /^pd-[0-9a-f]{16}$/.test(String(id || ''));
}

const pad2 = (n) => String(n).padStart(2, '0');

export class DuelRecorder {
  /**
   * @param {object} o
   * @param {string} o.mapCode   library map code (DST, MRG...)
   * @param {string} o.mapName
   * @param {number} [o.tickRate]
   */
  constructor({ mapCode = '', mapName = '', tickRate = 64 } = {}) {
    this.mapCode = String(mapCode || '').toUpperCase();
    this.mapName = mapName || this.mapCode;
    this.tickRate = tickRate;
    this.reset();
  }

  /** A new match: everything recorded so far is dropped. */
  reset({ size = 1, youName = 'You', firstTo = 21, rounds = 40 } = {}) {
    this.id = newPracticeId();
    this.size = size;
    this.youName = youName || 'You';
    this.firstTo = firstTo;
    this.maxRounds = rounds;
    this.startedAt = Date.now();
    this.tick = 0;
    this.rounds = [];
    this.cur = null;
  }

  get recording() {
    return !!this.cur;
  }

  /**
   * A duel starts.
   *
   * @param {object} o
   * @param {{ name: string, side: string }} o.you
   * @param {{ id: string, name: string, side: string, weapon: string }[]} o.bots
   * @param {number} o.freezeTicks  ticks before anyone may move
   * @param {string} [o.label]      what the duel was (the pro round it came from)
   */
  beginRound({ you, bots, freezeTicks = 0, label = '' }) {
    if (this.cur) this.endRound({ result: 'timeout' });
    const n = this.rounds.length + 1;
    const players = [
      { id: 'you', name: you?.name || this.youName, team: 1, slot: 0, side: you?.side === 'CT' ? 'CT' : 'T' },
      ...bots.map((b, i) => ({ id: `b${i + 1}`, name: b.name || `Bot ${i + 1}`, team: 2, slot: i + 1, side: b.side === 'CT' ? 'CT' : 'T', bot: b.id }))
    ];
    this.cur = {
      n,
      label,
      players,
      weapons: ['none'],
      weaponIndex: new Map([['none', 0]]),
      rows: [],
      startTick: this.tick,
      freezeEndTick: this.tick + Math.max(0, freezeTicks | 0),
      endTick: null,
      result: '',
      events: { kills: [], shots: [], damage: [], grenades: [], bomb: [], items: [], broken: [] },
      stats: Object.fromEntries(players.map((p) => [p.id, { kills: 0, deaths: 0, assists: 0, damage: 0, shots: 0, gunShots: 0, hits: 0, headshots: 0, money: 0, equipValue: 0, loadout: [] }]))
    };
  }

  /** The id the round meta knows a bot by. */
  idOfBot(botId) {
    return this.cur?.players.find((p) => p.bot === botId)?.id || null;
  }

  _weapon(name) {
    const c = this.cur;
    const key = String(name || 'none').replace(/^weapon_/, '');
    let i = c.weaponIndex.get(key);
    if (i === undefined) {
      i = c.weapons.length;
      c.weapons.push(key);
      c.weaponIndex.set(key, i);
    }
    return i;
  }

  /**
   * One tick of everyone, in slot order (you first).
   *
   * @param {{ x,y,z, yaw, pitch, health, armor, helmet, weapon, alive, duck, scoped, airborne }[]} states
   */
  sample(states) {
    const c = this.cur;
    if (!c) return;
    // After the duel is decided only its tail is kept.
    if (c.endTick != null && this.tick > c.endTick + TAIL_TICKS) return;
    const row = new Array(c.players.length);
    for (let i = 0; i < c.players.length; i++) {
      const s = states[i];
      if (!s) {
        row[i] = null;
        continue;
      }
      let flags = 0;
      if (s.alive) flags |= FLAG_ALIVE;
      if ((s.duck || 0) > 0.5) flags |= FLAG_DUCKING;
      if (s.scoped) flags |= FLAG_SCOPED;
      if (s.airborne) flags |= FLAG_AIRBORNE;
      if (s.helmet) flags |= FLAG_HAS_HELMET;
      row[i] = {
        x: s.x,
        y: s.y,
        z: s.z,
        yaw: s.yaw,
        pitch: s.pitch,
        health: s.alive ? Math.max(0, Math.round(s.health ?? 100)) : 0,
        armor: s.armor ?? 0,
        weapon: this._weapon(s.weapon),
        flags,
        duckAmount: Math.max(0, Math.min(1, s.duck || 0)),
        side: c.players[i].side
      };
      if (s.weapon && !c.stats[c.players[i].id].loadout.includes(s.weapon)) c.stats[c.players[i].id].loadout.push(s.weapon);
    }
    c.rows.push(row);
    this.tick++;
  }

  /** A gun fired: the shooter's feet and view, as the parser records a shot. */
  shot({ player, weapon, x, y, z, yaw, pitch }) {
    const c = this.cur;
    if (!c || !player) return;
    // `final`: the angles are where the bullet went (punch and spread in), so
    // the viewer must not add a spray pattern of its own (view3d shotAngles).
    c.events.shots.push({ tick: this.tick, player, weapon: String(weapon || '').replace(/^weapon_/, ''), x, y, z, yaw, pitch, final: true });
    const st = c.stats[player];
    if (st) {
      st.shots++;
      st.gunShots++;
    }
  }

  damage({ attacker, victim, hp, weapon, hitgroup }) {
    const c = this.cur;
    if (!c || !victim) return;
    const dealt = Math.max(0, Math.round(hp || 0));
    c.events.damage.push({ tick: this.tick, attacker: attacker || '', victim, hp: dealt, weapon: String(weapon || '').replace(/^weapon_/, ''), hitgroup: hitgroup || 'generic' });
    const st = c.stats[attacker];
    if (st) {
      st.damage += dealt;
      st.hits++;
      if (hitgroup === 'head') st.headshots++;
    }
  }

  kill({ attacker, victim, weapon, headshot = false }) {
    const c = this.cur;
    if (!c || !victim) return;
    c.events.kills.push({
      tick: this.tick,
      attacker: attacker || '',
      victim,
      assister: '',
      weapon: String(weapon || '').replace(/^weapon_/, ''),
      headshot: !!headshot,
      noscope: false,
      throughSmoke: false,
      penetrated: false,
      attackerBlind: false
    });
    if (c.stats[attacker]) c.stats[attacker].kills++;
    if (c.stats[victim]) c.stats[victim].deaths++;
  }

  /** The duel is decided; ticks go on for its tail (TAIL_TICKS). */
  decide(result) {
    const c = this.cur;
    if (!c || c.endTick != null) return;
    c.endTick = this.tick;
    c.result = result;
  }

  /** The duel's last tick is in: close it into a round. */
  endRound({ result } = {}) {
    const c = this.cur;
    if (!c) return null;
    this.cur = null;
    if (c.endTick == null) {
      c.endTick = this.tick;
      c.result = result || 'timeout';
    }
    if (!c.rows.length) return null;
    const you = c.players[0];
    const them = c.players[1];
    const winner = c.result === 'won' ? 1 : c.result === 'lost' ? 2 : 0;
    const stemId = this._stem(c, winner);
    const file = `${stemId}~${this.id}`;
    const ticks = this._ticks(c);
    const meta = {
      id: stemId,
      file,
      round: c.n,
      winner,
      winnerSide: winner === 1 ? you.side : winner === 2 ? them?.side || '' : '',
      team1Side: you.side,
      team2Side: them?.side || (you.side === 'CT' ? 'T' : 'CT'),
      econ1: 4,
      econ2: 4,
      startTick: c.startTick,
      freezeEndTick: c.freezeEndTick,
      plantTick: null,
      endTick: c.endTick,
      officialEndTick: c.startTick + c.rows.length - 1,
      players: c.players.map(({ id, name, team, slot }) => ({ id, name, team, slot })),
      weapons: c.weapons,
      events: c.events,
      stats: c.stats,
      map: this.mapCode,
      mapName: this.mapName,
      tickRate: this.tickRate,
      team1: { id: 'you', name: this.youName },
      team2: { id: 'bots', name: 'Bots' },
      demoId: this.id,
      practice: { result: c.result, label: c.label, size: c.players.length - 1 }
    };
    const round = { stem: file, meta, ticks };
    this.rounds.push(round);
    this.tick = c.startTick + c.rows.length + ROUND_GAP;
    return round;
  }

  /**
   * The round's name in the library's own scheme (roundId.js), so everything
   * that reads a round number or a map off a file name reads this one too.
   * A map the scheme has no code for gets a plain name.
   */
  _stem(c, winner) {
    if (!MAPS[this.mapCode]) return `practice-${this.mapCode || 'MAP'}-${pad2(c.n)}`;
    const five = (names, fill) => {
      const out = names.map((n) => shortIdFor(n));
      for (let i = out.length; i < 5; i++) out.push(`${fill}${i}`);
      return out.slice(0, 5);
    };
    return buildRoundId({
      team1: 'YOU',
      team2: 'BOT',
      // Undecided (out of time, skipped) still needs a 1 or a 2 in the name;
      // the meta's own `winner` is 0.
      winner: winner === 1 ? 1 : 2,
      econ1: 4,
      econ2: 4,
      map: this.mapCode,
      round: c.n,
      players1: five([c.players[0].name], 'yy'),
      players2: five(c.players.slice(1).map((p) => `${p.name}#${p.slot}`), 'bb')
    });
  }

  _ticks(c) {
    const buf = new ArrayBuffer(totalBytes(c.rows.length));
    const view = new DataView(buf);
    writeHeader(view, { tickCount: c.rows.length, firstTick: c.startTick, stride: 1, tickRate: this.tickRate, playerCount: c.players.length });
    c.rows.forEach((row, r) => {
      for (let slot = 0; slot < row.length; slot++) if (row[slot]) writeRecord(view, r, slot, row[slot]);
    });
    return new Uint8Array(buf);
  }

  /** The score so far, from the rounds closed. */
  score() {
    let won = 0;
    let lost = 0;
    for (const r of this.rounds) {
      if (r.meta.winner === 1) won++;
      else if (r.meta.winner === 2) lost++;
    }
    return { won, lost };
  }

  /**
   * The match as an .aim4replay package (null with no rounds).
   *
   * @param {{ result?: string }} [o]
   * @returns {Uint8Array|null}
   */
  buildPackage({ result = '' } = {}) {
    if (this.cur) this.endRound({});
    if (!this.rounds.length) return null;
    const { won, lost } = this.score();
    const most = Math.max(...this.rounds.map((r) => r.meta.players.length - 1));
    const manifest = {
      id: this.id,
      status: 'ready',
      source: 'practice',
      filename: `Duels 1v${this.size} ${this.mapName}`,
      uploadedAt: Date.now(),
      parsedAt: Date.now(),
      startedAt: this.startedAt,
      map: this.mapCode,
      mapName: this.mapName,
      tickRate: this.tickRate,
      team1: { id: 'you', name: this.youName },
      team2: { id: 'bots', name: 'Bots' },
      players: [
        { id: 'you', name: this.youName, team: 1, slot: 0 },
        ...Array.from({ length: most }, (_, i) => ({ id: `b${i + 1}`, name: `Bot ${i + 1}`, team: 2, slot: i + 1 }))
      ],
      score: { team1: won, team2: lost },
      roundCount: this.rounds.length,
      rounds: this.rounds.map(({ meta: m }) => ({
        id: m.id,
        file: m.file,
        round: m.round,
        winner: m.winner,
        winnerSide: m.winnerSide,
        team1Side: m.team1Side,
        team2Side: m.team2Side,
        econ1: m.econ1,
        econ2: m.econ2,
        tickRate: m.tickRate,
        startTick: m.startTick,
        freezeEndTick: m.freezeEndTick,
        plantTick: null,
        endTick: m.endTick,
        officialEndTick: m.officialEndTick
      })),
      practice: { mode: `1v${this.size}`, firstTo: this.firstTo, maxRounds: this.maxRounds, result }
    };
    const files = [['manifest.json', enc.encode(JSON.stringify(manifest))]];
    for (const r of this.rounds) {
      files.push([`rounds/${r.stem}.json`, enc.encode(JSON.stringify(r.meta))]);
      files.push([`rounds/${r.stem}.bin`, r.ticks]);
    }
    return encodeReplayPackage(files);
  }
}
