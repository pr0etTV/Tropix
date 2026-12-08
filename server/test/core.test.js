'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Hub, MODES, COUNTDOWN_MS, GRACE_MS, PARTY_IDLE_MS, EXPIRED_MEMORY_MS, buildTeams } = require('../src/core');

// Fake clock so countdowns, grace periods and expiry are deterministic.
function makeHub(mode = 'internet') {
  let T = 1_000_000;
  const hub = new Hub({ mode, now: () => T });
  return {
    hub,
    advance(ms) {
      T += ms;
      hub.tick();
    },
  };
}

// A "browser session": its own socket (connId) and its own inbox of server messages.
function client(hub, name, extra = {}) {
  const inbox = [];
  const id = hub.open((m) => inbox.push(m));
  const c = {
    id,
    inbox,
    send: (msg) => hub.message(id, msg),
    last: (t) => [...inbox].reverse().find((m) => m.t === t),
    all: (t) => inbox.filter((m) => m.t === t),
    clear: () => (inbox.length = 0),
  };
  if (name !== null) c.send({ t: 'hello', name, cos: { skin: 'default' }, ...extra });
  return c;
}

test('party codes are unique among active parties and never reused while active', () => {
  const { hub } = makeHub();
  const codes = new Set();
  for (let i = 0; i < 300; i++) {
    const c = client(hub, 'user' + String(i).padStart(4, '0'));
    c.send({ t: 'partyCreate' });
    const code = c.last('party').code;
    assert.ok(!codes.has(code), 'duplicate active code ' + code);
    codes.add(code);
  }
  assert.equal(codes.size, 300);
});

test('everyone entering the same code lands in the exact same party', () => {
  const { hub } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  const a = client(hub, 'PlayerA');
  const b = client(hub, 'PlayerB');
  a.send({ t: 'partyJoin', code: code.toLowerCase() }); // lowercase input is accepted
  b.send({ t: 'partyJoin', code });
  for (const c of [host, a, b]) {
    const p = c.last('party');
    assert.equal(p.code, code);
    assert.equal(p.members.length, 3);
    assert.deepEqual(p.members.map((m) => m.name).sort(), ['HostOne', 'PlayerA', 'PlayerB']);
    assert.equal(p.leader, 'HostOne');
  }
});

test('joining the party you are already in is idempotent (no duplicate member entries)', () => {
  const { hub } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  const a = client(hub, 'PlayerA');
  a.send({ t: 'partyJoin', code });
  a.send({ t: 'partyJoin', code });
  assert.equal(a.last('party').members.length, 2);
});

test('full parties reject new members, and a party cannot be joined from another party', () => {
  const { hub } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  for (const n of ['MemberOne', 'MemberTwo', 'MemberThr']) client(hub, n).send({ t: 'partyJoin', code });
  const fifth = client(hub, 'LateJoiner');
  fifth.send({ t: 'partyJoin', code });
  assert.equal(fifth.last('error').code, 'party_full');

  const other = client(hub, 'Loner');
  other.send({ t: 'partyCreate' });
  other.send({ t: 'partyJoin', code }); // already in a party of their own
  assert.equal(other.last('error').code, 'already_in_party');
});

test('usernames are validated and unique among online players (case-insensitive)', () => {
  const { hub } = makeHub();
  client(hub, 'Niklas');
  const dup = client(hub, null);
  dup.send({ t: 'hello', name: 'niklas' });
  assert.equal(dup.last('error').code, 'name_taken');
  const bad = client(hub, null);
  bad.send({ t: 'hello', name: 'a!' });
  assert.equal(bad.last('error').code, 'bad_name');
});

test('leader can kick; non-leaders cannot; kicked player is told', () => {
  const { hub } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  const a = client(hub, 'PlayerA');
  const b = client(hub, 'PlayerB');
  a.send({ t: 'partyJoin', code });
  b.send({ t: 'partyJoin', code });

  a.send({ t: 'partyKick', name: 'PlayerB' });
  assert.equal(a.last('error').code, 'not_leader');

  host.send({ t: 'partyKick', name: 'PlayerB' });
  assert.equal(b.last('kicked').code, code);
  assert.equal(host.last('party').members.length, 2);
  assert.equal(b.last('partyLeft').t, 'partyLeft', 'kicked player is told they left');
  assert.equal(host.last('party').members.some((m) => m.name === 'PlayerB'), false);
});

test('when the leader leaves, leadership passes to the next member', () => {
  const { hub } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  const a = client(hub, 'PlayerA');
  a.send({ t: 'partyJoin', code });
  host.send({ t: 'partyLeave' });
  assert.equal(host.last('partyLeft').t, 'partyLeft');
  assert.equal(a.last('party').leader, 'PlayerA');
  assert.equal(a.last('party').members.length, 1);
});

test('a party whose members all disconnect past the grace period expires and its code is not reused', () => {
  const { hub, advance } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  host.inbox.length = 0;
  hub.close(host.id);
  advance(GRACE_MS + 1);

  const joiner = client(hub, 'JoinerOne');
  joiner.send({ t: 'partyJoin', code });
  assert.equal(joiner.last('error').code, 'party_expired');
});

test('unknown codes report party_not_found', () => {
  const { hub } = makeHub();
  const c = client(hub, 'Someone');
  c.send({ t: 'partyJoin', code: 'ZZZZZZ' });
  assert.equal(c.last('error').code, 'party_not_found');
  c.send({ t: 'partyJoin', code: '12' });
  assert.equal(c.last('error').code, 'bad_code');
});

test('idle parties expire after 30 minutes without activity', () => {
  const { hub, advance } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  advance(PARTY_IDLE_MS + 1);
  assert.equal(host.last('partyLeft').reason, 'expired');
  const j = client(hub, 'JoinerOne');
  j.send({ t: 'partyJoin', code });
  assert.equal(j.last('error').code, 'party_expired');
  advance(EXPIRED_MEMORY_MS + 1);
  j.send({ t: 'partyJoin', code });
  assert.equal(j.last('error').code, 'party_not_found');
});

test('reconnecting with the session token within the grace period restores the party', () => {
  const { hub, advance } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  const token = host.last('welcome') ? host.last('welcome').token : null;
  assert.ok(token, 'welcome must include a token');
  hub.close(host.id);
  advance(GRACE_MS - 1000);

  const back = client(hub, null);
  back.send({ t: 'hello', token, name: 'ignored' });
  assert.equal(back.last('welcome').name, 'HostOne');
  assert.equal(back.last('welcome').party.code, code);
  assert.equal(back.last('welcome').party.members[0].online, true);
});

test('a token is dead after the grace period and the name is free again', () => {
  const { hub, advance } = makeHub();
  const host = client(hub, 'HostOne');
  const token = host.last('welcome').token;
  hub.close(host.id);
  advance(GRACE_MS + 1);
  const fresh = client(hub, null);
  fresh.send({ t: 'hello', token, name: 'HostOne' });
  assert.equal(fresh.last('welcome').name, 'HostOne');
  assert.notEqual(fresh.last('welcome').token, token);
});

test('invites: accept joins the party, expired invites are rejected, offline players cannot be invited', () => {
  const { hub, advance } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  const friend = client(hub, 'FriendOne');

  host.send({ t: 'partyInvite', name: 'FriendOne' });
  assert.equal(friend.last('invite').code, code);
  friend.send({ t: 'inviteRespond', code, accept: true });
  assert.equal(friend.last('party').members.length, 2);

  const ghost = client(hub, 'GhostOne');
  hub.close(ghost.id);
  host.send({ t: 'partyInvite', name: 'GhostOne' });
  assert.equal(host.last('error').code, 'player_offline');

  const late = client(hub, 'LateFriend');
  host.send({ t: 'partyInvite', name: 'LateFriend' });
  advance(70000);
  late.send({ t: 'inviteRespond', code, accept: true });
  assert.equal(late.last('error').code, 'invite_expired');
});

test('solo player in Battle Royale: no bots during the countdown, bots fill exactly at 10 seconds', () => {
  const { hub, advance } = makeHub();
  const p = client(hub, 'SoloOne');
  p.send({ t: 'queueJoin', mode: 'br' });
  advance(COUNTDOWN_MS - 1000);
  assert.equal(p.all('match').length, 0);
  advance(1000);
  const m = p.last('match');
  assert.ok(m, 'match should start at 10 seconds');
  assert.equal(m.roster.length, MODES.br.size);
  assert.equal(m.roster.filter((e) => !e.bot).length, 1, 'the real player is in the roster');
  assert.equal(m.roster.filter((e) => e.bot).length, 9);
  const names = m.roster.map((e) => e.name.toLowerCase());
  assert.equal(new Set(names).size, names.length, 'every bot and player has a unique name');
});

test('a full lobby starts immediately without waiting for the countdown', () => {
  const { hub } = makeHub();
  const a = client(hub, 'DuelOne');
  const b = client(hub, 'DuelTwo');
  a.send({ t: 'queueJoin', mode: 'duel' });
  b.send({ t: 'queueJoin', mode: 'duel' });
  const m = a.last('match');
  assert.ok(m);
  assert.equal(m.roster.filter((e) => e.bot).length, 0);
  assert.notEqual(a.last('match').team, b.last('match').team);
});

test('a party queues together and stays on one team', () => {
  const { hub, advance } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  const a = client(hub, 'PlayerA');
  a.send({ t: 'partyJoin', code });
  host.send({ t: 'queueJoin', mode: 'br' });
  assert.equal(host.last('queue').humans, 2);
  advance(COUNTDOWN_MS);
  const m = host.last('match');
  const teamOfHost = m.roster.find((e) => e.name === 'HostOne').team;
  const teamOfA = m.roster.find((e) => e.name === 'PlayerA').team;
  assert.equal(teamOfHost, teamOfA, 'party members must not be split');
  assert.equal(m.roster.filter((e) => e.bot).length, 8);
});

test('party too big for a mode is rejected, and only the leader can start matchmaking', () => {
  const { hub } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  const a = client(hub, 'PlayerA');
  a.send({ t: 'partyJoin', code });
  host.send({ t: 'queueJoin', mode: 'duel' });
  assert.equal(host.last('error').code, 'party_too_big');
  a.send({ t: 'queueJoin', mode: 'br' });
  assert.equal(a.last('error').code, 'not_leader');
});

test('a party member disconnecting while queued cancels the search for the whole party', () => {
  const { hub } = makeHub();
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const code = host.last('party').code;
  const a = client(hub, 'PlayerA');
  a.send({ t: 'partyJoin', code });
  host.send({ t: 'queueJoin', mode: 'br' });
  hub.close(a.id);
  assert.equal(host.last('queue').mode, null);
  assert.equal(host.last('party').queue, null);
});

test('when a party does not fit the seats left, the extra solo waits and the duo is never split', () => {
  const { hub } = makeHub();
  // Box Fights: 4 seats in 2 teams of 2. Three solos queue, then a duo joins: 5 humans for 4 seats.
  // The duo is placed as a unit first, two solos fill the other team, and the third solo waits.
  const s1 = client(hub, 'SoloOne');
  const s2 = client(hub, 'SoloTwo');
  const s3 = client(hub, 'SoloThree');
  s1.send({ t: 'queueJoin', mode: 'box' });
  s2.send({ t: 'queueJoin', mode: 'box' });
  s3.send({ t: 'queueJoin', mode: 'box' });
  const host = client(hub, 'HostOne');
  host.send({ t: 'partyCreate' });
  const a = client(hub, 'PlayerA');
  a.send({ t: 'partyJoin', code: host.last('party').code });
  host.send({ t: 'queueJoin', mode: 'box' });

  const m = s1.last('match');
  assert.ok(m, 'lobby is full, match starts at once');
  assert.equal(m.roster.length, 4);
  const teamOf = (n) => m.roster.find((e) => e.name === n).team;
  assert.equal(teamOf('HostOne'), teamOf('PlayerA'), 'duo kept together');
  assert.equal(s3.last('match'), undefined, 'third solo is not in this match');
  assert.ok(s3.last('queue'), 'third solo is still searching');
  assert.equal(s3.last('queue').humans, 1);
});

test('the 10-second countdown is controlled by the server, and tracking ticks report seconds left', () => {
  const { hub, advance } = makeHub();
  const p = client(hub, 'SoloOne');
  p.send({ t: 'queueJoin', mode: 'box' });
  advance(4000);
  const q = p.last('queue');
  assert.equal(q.mode, 'box');
  assert.equal(q.humans, 1);
  assert.equal(q.secondsLeft, 6);
});

test('bots never replace real players, even when the countdown ends with humans present', () => {
  const { hub, advance } = makeHub();
  const a = client(hub, 'RealOne');
  const b = client(hub, 'RealTwo');
  a.send({ t: 'queueJoin', mode: 'box' });
  b.send({ t: 'queueJoin', mode: 'box' });
  advance(COUNTDOWN_MS);
  const m = a.last('match');
  assert.equal(m.roster.filter((e) => !e.bot).length, 2);
  assert.equal(m.roster.filter((e) => e.bot).length, 2);
});

test('friends status reports only players who are online right now', () => {
  const { hub } = makeHub();
  const a = client(hub, 'FriendAlpha');
  const b = client(hub, 'FriendBravo');
  hub.close(b.id);
  const me = client(hub, 'WatcherOne');
  me.send({ t: 'friendsStatus', names: ['friendalpha', 'FriendBravo', 'Nobody99'] });
  assert.deepEqual(me.last('friendsStatus').online, ['friendalpha']);
  assert.ok(a);
});

test('ping is answered with pong so clients can measure latency', () => {
  const { hub } = makeHub();
  const c = client(hub, 'PingerOne');
  c.send({ t: 'ping', ts: 1234 });
  assert.deepEqual(c.last('pong'), { t: 'pong', ts: 1234 });
});

test('stats broadcast real online and room counts every 5 seconds', () => {
  const { hub, advance } = makeHub();
  const a = client(hub, 'StatsOne');
  const b = client(hub, 'StatsTwo');
  advance(5000);
  assert.deepEqual({ online: a.last('stats').online, rooms: a.last('stats').rooms }, { online: 2, rooms: 0 });
  a.send({ t: 'queueJoin', mode: 'duel' });
  b.send({ t: 'queueJoin', mode: 'duel' });
  advance(5000);
  assert.equal(a.last('stats').rooms, 1);
  hub.close(b.id);
  advance(5000);
  assert.equal(a.last('stats').online, 1);
});

test('the lobby reports its network so LAN and internet stay separate', () => {
  const lan = makeHub('lan');
  const c = client(lan.hub, 'LanPlayer');
  assert.equal(c.last('welcome').network, 'lan');
  const net = makeHub('internet');
  const d = client(net.hub, 'NetPlayer');
  assert.equal(d.last('welcome').network, 'internet');
});

test('a player who leaves a match is marked left and the match is cleaned up when empty', () => {
  const { hub, advance } = makeHub();
  const a = client(hub, 'RealOne');
  a.send({ t: 'queueJoin', mode: 'duel' });
  const b = client(hub, 'RealTwo');
  b.send({ t: 'queueJoin', mode: 'duel' });
  assert.ok(a.last('match'));
  a.send({ t: 'leaveMatch' });
  assert.equal(b.last('presence').left, true);
  b.send({ t: 'leaveMatch' });
  advance(250);
  assert.equal(hub.matches.size, 0);
});

test('buildTeams keeps duos together and never splits a group', () => {
  const groups = [
    { sids: ['a'], queuedAt: 1 },
    { sids: ['b', 'c'], queuedAt: 2 },
    { sids: ['d'], queuedAt: 3 },
    { sids: ['e'], queuedAt: 4 }, // 5 players for 4 seats: this one waits
  ];
  const { teams, placed } = buildTeams(MODES.box, groups);
  assert.equal(placed.length, 3);
  assert.ok(!placed.includes(groups[3]));
  for (const t of teams) assert.ok(t.length <= 2);
  const duoTeam = teams.find((t) => t.some((e) => e.sid === 'b'));
  assert.ok(duoTeam.some((e) => e.sid === 'c'));
});
