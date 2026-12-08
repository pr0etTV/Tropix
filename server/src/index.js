'use strict';
// WebSocket transport for the Tropix lobby server.
// Usage:
//   npm start                 internet mode (default), port 8787
//   npm run start:lan         LAN mode, binds all interfaces for same-Wi-Fi play
// Env: PORT (default 8787), TROPIX_MODE=internet|lan

const http = require('node:http');
const { WebSocketServer } = require('ws');
const { Hub } = require('./core');

const PORT = Number(process.env.PORT) || 8787;
const MODE = process.env.TROPIX_MODE === 'lan' ? 'lan' : 'internet';
const VERSION = '0.3.0'; // server-owned bots and outcome
const MAX_MSGS_PER_SEC = 80;
const TICK_MS = 250;
const HEARTBEAT_MS = 15000;

const hub = new Hub({ mode: MODE });

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, network: MODE, version: VERSION }));
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server, maxPayload: 4096 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  const id = hub.open((msg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  });
  let windowStart = Date.now();
  let count = 0;
  ws.on('message', (raw) => {
    const now = Date.now();
    if (now - windowStart >= 1000) {
      windowStart = now;
      count = 0;
    }
    if (++count > MAX_MSGS_PER_SEC) {
      ws.close(1008, 'rate limit');
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (e) {
      ws.send(JSON.stringify({ t: 'error', code: 'bad_json', msg: 'Malformed message.' }));
      return;
    }
    hub.message(id, msg);
  });
  ws.on('close', () => hub.close(id));
  ws.on('error', (err) => console.error('[server] socket error', err.message));
});

const ticker = setInterval(() => {
  try {
    hub.tick();
  } catch (e) {
    console.error('[server] tick failed', e);
  }
}, TICK_MS);

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS);

server.listen(PORT, MODE === 'lan' ? '0.0.0.0' : undefined, () => {
  console.log(`[tropix] ${MODE} lobby server listening on port ${PORT}`);
  if (MODE === 'lan') console.log('[tropix] LAN mode: players on this Wi-Fi connect to ws://<this-computer-ip>:' + PORT);
});

function shutdown() {
  clearInterval(ticker);
  clearInterval(heartbeat);
  wss.close();
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = { hub, server };
