'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Hub, COUNTDOWN_MS } = require('../src/core');

function setup() {
  let T = 1_000_000;
  const hub = new Hub({ now: () => T });
  const client = (name) => {
    const inbox = [];
    const id = hub.open((m) => inbox.push(m));
    const c = {
      id,
      name,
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

test('only the bot host can report bot positions, and only for real bots in the roster', () => {
  const { client, advance } = setup();
  const host = client('BotHostOne');
  const other = client('OtherPlayerTwo');
  host.send({ t: 'queueJoin', mode: 'br' });
  other.send({ t: 'queueJoin', mode: 'br' });
  advance(COUNTDOWN_MS);
  const m = host.last('match');
  assert.equal(m.botHost, true, 'first human is the bot host');
  assert.equal(other.last('match').botHost, false);
  const bot = m.roster.find((e) => e.bot).name;

  other.inbox.length = 0;
  other.send({ t: 'botState', bots: [{ name: bot, x: 1, y: 0, z: 1, yaw: 0, pitch: 0 }] });
  host.send({ t: 'botState', bots: [{ name: bot, x: 5, y: 0, z: 5, yaw: 0, pitch: 0 }, { name: 'FakeBot', x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }] });
  const lists = other.all('bots');
  assert.equal(lists.length, 1, 'only the host report is relayed');
  const list = lists[0].list;
  assert.equal(list.length, 1, 'unknown bots are dropped');
  assert.equal(list[0].name, bot);
  assert.equal(list[0].alive, true);
  assert.equal(list[0].life, 200);
});

test('bot health lives on the server: a human hit reduces it and a kill starts the duel respawn', () => {
  const { client, advance } = setup();
  const human = client('BotHitterOne');
  human.send({ t: 'queueJoin', mode: 'duel' });
  advance(COUNTDOWN_MS);
  const bot = human.last('match').roster.find((e) => e.bot).name;
  human.inbox.length = 0;
  human.send({ t: 'hit', name: bot, dmg: 50, w: 'ar' });
  assert.equal(human.last('botVital').life, 150);
  human.send({ t: 'hit', name: bot, dmg: 150, w: 'ar' });
  const dead = human.last('botVital');
  assert.equal(dead.alive, false);
  assert.equal(dead.by, 'BotHitterOne');
  advance(1000);
  const back = human.last('botVital'); // duel respawn
  assert.equal(back.alive, true);
  assert.equal(back.life, 200);
});

test('a human cannot damage a bot on their own team', () => {
  const { client, advance } = setup();
  const human = client('FriendlyOne');
  human.send({ t: 'queueJoin', mode: 'box' });
  advance(COUNTDOWN_MS);
  const m = human.last('match');
  const teammate = m.roster.find((e) => e.bot && e.team === m.team);
  human.inbox.length = 0;
  human.send({ t: 'hit', name: teammate.name, dmg: 50, w: 'ar' });
  assert.equal(human.all('botVital').length, 0);
});

test('a bot hit on a human is delivered to that human only, from the bot, and only from the bot host', () => {
  const { client, advance } = setup();
  const host = client('HostBotOne');
  const human = client('VictimHuman');
  host.send({ t: 'queueJoin', mode: 'box' });
  human.send({ t: 'queueJoin', mode: 'box' });
  advance(COUNTDOWN_MS);
  const m = host.last('match');
  const enemyBot = m.roster.find((e) => e.bot && e.team !== m.team).name;
  const victimEntry = m.roster.find((e) => e.name === 'VictimHuman');
  human.inbox.length = 0;
  host.inbox.length = 0;

  human.send({ t: 'botHit', bot: enemyBot, name: 'HostBotOne', dmg: 20, w: 'ar' });
  assert.equal(host.all('hurt').length, 0, 'non-host bot reports are ignored');

  host.send({ t: 'botHit', bot: enemyBot, name: 'VictimHuman', dmg: 20, w: 'ar' });
  const hurt = human.last('hurt');
  assert.ok(hurt, 'victim gets the hurt message');
  assert.equal(hurt.from, enemyBot);
  assert.equal(hurt.dmg, 20);
  assert.ok(victimEntry);
});

test('duel: first to 10 kills wins, decided by the server', () => {
  const { client, advance } = setup();
  const a = client('DuelWinnerA');
  const b = client('DuelLoserB');
  a.send({ t: 'queueJoin', mode: 'duel' });
  b.send({ t: 'queueJoin', mode: 'duel' });
  const m = a.last('match');
  const winnerTeam = m.team;
  for (let i = 0; i < 9; i++) {
    b.send({ t: 'died', by: 'DuelWinnerA' });
  }
  assert.equal(a.last('matchEnd'), undefined, 'not over after 9 kills');
  b.send({ t: 'died', by: 'DuelWinnerA' });
  const end = a.last('matchEnd');
  assert.ok(end, 'match ends at 10 kills');
  assert.equal(end.winner, winnerTeam);
  assert.equal(b.last('matchEnd').winner, winnerTeam);
  advance(10);
});

test('battle royale: last team standing wins and placements are recorded', () => {
  const { client, advance } = setup();
  const human = client('BrWinnerOne');
  human.send({ t: 'queueJoin', mode: 'br' });
  advance(COUNTDOWN_MS);
  const m = human.last('match');
  const mine = m.team;
  const enemies = m.roster.filter((e) => e.bot && e.team !== mine);
  assert.equal(enemies.length, 8);
  for (const e of enemies) human.send({ t: 'hit', name: e.name, dmg: 200, w: 'sniper' });
  const end = human.last('matchEnd');
  assert.ok(end, 'match ends when only one team is alive');
  assert.equal(end.winner, mine);
  assert.equal(end.placements[mine], 1);
});

test('box: a round goes to the team that still has someone alive, and the first to 3 rounds wins', () => {
  const { client, advance } = setup();
  const human = client('BoxWinnerOne');
  human.send({ t: 'queueJoin', mode: 'box' });
  advance(COUNTDOWN_MS);
  const m = human.last('match');
  const mine = m.team;
  const enemies = m.roster.filter((e) => e.bot && e.team !== mine);
  for (let round = 1; round <= 3; round++) {
    for (const e of enemies) human.send({ t: 'hit', name: e.name, dmg: 200, w: 'ar' });
    if (round < 3) {
      const r = human.last('outcome');
      assert.equal(r.kind, 'roundEnd');
      assert.equal(r.winner, mine);
      assert.equal(r.scores[mine], round);
    }
  }
  const end = human.last('matchEnd');
  assert.ok(end, 'match ends after 3 round wins');
  assert.equal(end.winner, mine);
});

test('when the bot host leaves a live match, bots freeze and everyone else is told once', () => {
  const { client, advance } = setup();
  const host = client('FreezeHostOne');
  const other = client('FreezeOtherTwo');
  host.send({ t: 'queueJoin', mode: 'br' });
  other.send({ t: 'queueJoin', mode: 'br' });
  advance(COUNTDOWN_MS);
  assert.equal(host.last('match').botHost, true);
  other.inbox.length = 0;

  host.send({ t: 'leaveMatch' });
  const notes = other.all('botHostLost');
  assert.equal(notes.length, 1, 'other player is told the bots froze');
  assert.match(notes[0].msg, /frozen/);

  // A later leave by a non-host player does not repeat the notice.
  other.send({ t: 'leaveMatch' });
  assert.equal(other.all('botHostLost').length, 1);
});

test('the bot host disconnecting freezes the bots immediately, not after the reconnect window', () => {
  const { hub, client, advance } = setup();
  const host = client('FreezeHostThree');
  const other = client('FreezeOtherFour');
  host.send({ t: 'queueJoin', mode: 'br' });
  other.send({ t: 'queueJoin', mode: 'br' });
  advance(COUNTDOWN_MS);
  other.inbox.length = 0;
  hub.close(host.id);
  assert.equal(other.all('botHostLost').length, 1);
});

test('a non-host player leaving does not freeze the bots', () => {
  const { client, advance } = setup();
  const host = client('FreezeHostFive');
  const other = client('FreezeOtherSix');
  host.send({ t: 'queueJoin', mode: 'br' });
  other.send({ t: 'queueJoin', mode: 'br' });
  advance(COUNTDOWN_MS);
  host.inbox.length = 0;
  other.send({ t: 'leaveMatch' });
  assert.equal(host.all('botHostLost').length, 0);
});
