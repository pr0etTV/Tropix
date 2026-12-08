'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Hub } = require('../src/core');

function setup() {
  let T = 1_000_000;
  const hub = new Hub({ now: () => T });
  const client = (name) => {
    const inbox = [];
    const id = hub.open((m) => inbox.push(m));
    const c = {
      id,
      inbox,
      send: (msg) => hub.message(id, msg),
      last: (t) => [...inbox].reverse().find((m) => m.t === t),
      all: (t) => inbox.filter((m) => m.t === t),
    };
    c.send({ t: 'hello', name, cos: {} });
    return c;
  };
  return { hub, client, advance: (ms) => { T += ms; hub.tick(); } };
}

// Two players in a 1v1 duel: different teams.
function duelPair() {
  const env = setup();
  const a = env.client('SyncAlpha');
  const b = env.client('SyncBravo');
  a.send({ t: 'queueJoin', mode: 'duel' });
  b.send({ t: 'queueJoin', mode: 'duel' });
  return { ...env, a, b };
}

const pos = (over = {}) => ({ t: 'pos', x: 1, y: 0, z: 2, yaw: 0.5, pitch: 0, crouch: false, air: false, cur: 'ar', alive: true, hp: 100, sh: 100, ...over });

test('match payload includes a seed so every client builds the same world', () => {
  const { a, b } = duelPair();
  const m = a.last('match');
  assert.equal(typeof m.seed, 'number');
  assert.equal(b.last('match').seed, m.seed);
});

test('position updates reach the other human and not the sender', () => {
  const { a, b } = duelPair();
  b.inbox.length = 0;
  a.inbox.length = 0;
  a.send(pos({ x: 12.5 }));
  const got = b.last('peer');
  assert.ok(got, 'opponent receives the position');
  assert.equal(got.name, 'SyncAlpha');
  assert.equal(got.x, 12.5);
  assert.equal(a.all('peer').length, 0, 'sender does not get its own update back');
});

test('malformed or out-of-bounds positions are rejected', () => {
  const { a, b } = duelPair();
  b.inbox.length = 0;
  a.send(pos({ x: NaN }));
  assert.equal(a.last('error').code, 'bad_pos');
  a.send(pos({ x: 9000 }));
  assert.equal(a.last('error').code, 'bad_pos');
  assert.equal(b.all('peer').length, 0);
});

test('shots are relayed to the opponent for tracers', () => {
  const { a, b } = duelPair();
  b.inbox.length = 0;
  a.send({ t: 'shot', o: [0, 1, 0], d: [0, 0, 1], w: 'sniper' });
  const s = b.last('peerShot');
  assert.deepEqual(s.o, [0, 1, 0]);
  assert.equal(s.w, 'sniper');
  assert.equal(s.name, 'SyncAlpha');
});

test('a validated hit is delivered only to the target, who takes the damage', () => {
  const { a, b } = duelPair();
  a.inbox.length = 0;
  b.inbox.length = 0;
  a.send({ t: 'hit', name: 'SyncBravo', dmg: 34, head: true, w: 'ar' });
  const h = b.last('hurt');
  assert.ok(h, 'target receives the hurt message');
  assert.deepEqual({ from: h.from, dmg: h.dmg, head: h.head, w: h.w }, { from: 'SyncAlpha', dmg: 34, head: true, w: 'ar' });
  assert.equal(a.all('hurt').length, 0, 'shooter is not told it hit itself');
});

test('hits are rejected for friendly fire, dead targets, bad damage and people outside the match', () => {
  const env = setup();
  const x = env.client('TeamXray');
  const y = env.client('TeamYank');
  const z = env.client('OutsiderZ');
  // Battle Royale: a party of two (same team), then eight solo fillers fill the lobby.
  y.send({ t: 'partyCreate' });
  x.send({ t: 'partyJoin', code: y.last('party').code });
  y.send({ t: 'queueJoin', mode: 'br' });
  const fillers = [];
  for (let i = 0; i < 8; i++) {
    const f = env.client('FillerNo' + i);
    fillers.push(f);
    f.send({ t: 'queueJoin', mode: 'br' });
  }
  const match = x.last('match');
  assert.ok(match, 'battle royale match started');
  const mine = match.team;
  assert.equal(match.roster.find((e) => e.name === 'TeamYank').team, mine, 'party members share a team');
  const enemyName = match.roster.find((e) => !e.bot && e.team !== mine).name;
  const enemy = fillers[Number(enemyName.replace('FillerNo', ''))];

  // Friendly fire is dropped silently.
  y.inbox.length = 0;
  x.send({ t: 'hit', name: 'TeamYank', dmg: 20, w: 'ar' });
  assert.equal(y.all('hurt').length, 0);

  // Someone outside the match is not a valid target.
  z.inbox.length = 0;
  x.send({ t: 'hit', name: 'OutsiderZ', dmg: 20, w: 'ar' });
  assert.equal(z.all('hurt').length, 0);

  // A valid enemy hit is delivered once; over-cap damage and hits on a dead player are dropped.
  enemy.inbox.length = 0;
  x.send({ t: 'hit', name: enemyName, dmg: 20, w: 'ar' });
  assert.equal(enemy.all('hurt').length, 1, 'valid hit delivered');
  x.send({ t: 'hit', name: enemyName, dmg: 500, w: 'ar' });
  assert.equal(enemy.all('hurt').length, 1, 'damage above the cap is ignored');
  enemy.send({ t: 'died', by: 'TeamXray' });
  x.send({ t: 'hit', name: enemyName, dmg: 20, w: 'ar' });
  assert.equal(enemy.all('hurt').length, 1, 'hit on a dead player is ignored');
});

test('elimination is relayed to everyone except the victim', () => {
  const { a, b } = duelPair();
  b.inbox.length = 0;
  a.inbox.length = 0;
  a.send({ t: 'died', by: 'SyncBravo' });
  assert.deepEqual({ victim: b.last('elim').victim, by: b.last('elim').by }, { victim: 'SyncAlpha', by: 'SyncBravo' });
  assert.equal(a.all('elim').length, 0);
});

test('a player who has left the match can no longer send game state', () => {
  const { a, b } = duelPair();
  b.send({ t: 'leaveMatch' });
  b.inbox.length = 0;
  a.send(pos());
  assert.equal(b.all('peer').length, 0);
  b.send(pos());
  assert.equal(b.last('error').code, 'not_in_match');
});
