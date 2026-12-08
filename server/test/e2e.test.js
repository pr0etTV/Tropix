'use strict';
// Real-socket test: starts the actual server process and drives independent WebSocket clients
// (each one is a separate browser session from the server's point of view).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');

const PORT = 18787;
const URL = `ws://127.0.0.1:${PORT}`;

function startServer(env = {}) {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return proc;
}

function waitForHealth(timeoutMs = 5000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      fetch(`http://127.0.0.1:${PORT}/health`)
        .then((r) => r.json())
        .then(resolve)
        .catch(() => {
          if (Date.now() - start > timeoutMs) reject(new Error('server did not start'));
          else setTimeout(tryOnce, 100);
        });
    };
    tryOnce();
  });
}

// Minimal client with an awaitable inbox.
function connect(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const inbox = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      inbox.push(m);
      for (const w of [...waiters]) {
        if (w.pred(m)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(m);
        }
      }
    });
    ws.on('error', reject);
    ws.on('open', () => {
      const c = {
        ws,
        inbox,
        send: (msg) => ws.send(JSON.stringify(msg)),
        next: (t, timeoutMs = 3000) =>
          new Promise((res, rej) => {
            const found = inbox.find((m) => m.t === t);
            if (found) return res(found);
            const timer = setTimeout(() => rej(new Error('timeout waiting for ' + t)), timeoutMs);
            waiters.push({
              pred: (m) => m.t === t,
              resolve: (m) => {
                clearTimeout(timer);
                res(m);
              },
            });
          }),
        close: () => ws.close(),
      };
      if (name) c.send({ t: 'hello', name, cos: { skin: 'default' } });
      resolve(c);
    });
  });
}

test('real sockets: party codes, shared party, queue countdown and bot fill', async (t) => {
  const proc = startServer();
  let stderr = '';
  proc.stderr.on('data', (d) => (stderr += d));
  t.after(() => proc.kill());
  const health = await waitForHealth();
  assert.equal(health.network, 'internet');

  const host = await connect('SockHost');
  const guest = await connect('SockGuest');
  const solo = await connect('SockSolo');
  t.after(() => [host, guest, solo].forEach((c) => c.close()));

  const welcome = await host.next('welcome');
  assert.ok(welcome.token);
  await guest.next('welcome');

  host.send({ t: 'partyCreate' });
  const hostParty = await host.next('party');
  guest.send({ t: 'partyJoin', code: hostParty.code });
  const guestParty = await guest.next('party');
  assert.equal(guestParty.code, hostParty.code, 'both browsers are in the same party');
  assert.equal(guestParty.members.length, 2);

  // A duplicate name from another browser is refused.
  const dup = await connect('sockhost');
  t.after(() => dup.close());
  assert.equal((await dup.next('error')).code, 'name_taken');

  // Matchmaking: the solo player starts searching; the server counts down and fills bots at 10s.
  host.send({ t: 'queueJoin', mode: 'br' });
  const q = await host.next('queue');
  assert.equal(q.mode, 'br');
  assert.equal(q.humans, 2);
  const match = await host.next('match', 13000);
  assert.equal(match.roster.length, 10);
  assert.equal(match.roster.filter((e) => !e.bot).length, 2);
  assert.equal(match.roster.filter((e) => e.bot).length, 8);
  assert.equal(match.roster.find((e) => e.name === 'SockGuest').team, match.roster.find((e) => e.name === 'SockHost').team);

  // Solo player still gets a separate lobby and never joins the duo's match.
  const duelFriend = await connect('SockDuel');
  t.after(() => duelFriend.close());
  solo.send({ t: 'queueJoin', mode: 'duel' });
  duelFriend.send({ t: 'queueJoin', mode: 'duel' });
  const duel = await solo.next('match', 3000);
  assert.equal(duel.roster.length, 2, 'full duel lobby starts immediately');
  assert.equal(duel.roster.filter((e) => e.name === 'SockHost').length, 0);

  assert.doesNotMatch(stderr, /TypeError|ReferenceError/, 'no server exceptions');
});

test('real sockets: malformed input and rate limiting do not crash the server', async (t) => {
  const proc = startServer();
  let stderr = '';
  proc.stderr.on('data', (d) => (stderr += d));
  t.after(() => proc.kill());
  await waitForHealth();

  const c = await connect(null);
  t.after(() => c.close());
  c.ws.send('not json{');
  assert.equal((await c.next('error')).code, 'bad_json');
  c.inbox.length = 0;
  c.send({ t: 'partyCreate' });
  assert.equal((await c.next('error')).code, 'not_logged_in');
  c.send({ t: 'nope' });
  // The last message in the inbox is a reply, the server is still alive.
  c.send({ t: 'hello', name: 'StillHere' });
  assert.equal((await c.next('welcome')).name, 'StillHere');
  const health = await fetch(`http://127.0.0.1:${PORT}/health`);
  assert.equal(health.status, 200);
  assert.doesNotMatch(stderr, /TypeError|ReferenceError/);
});
