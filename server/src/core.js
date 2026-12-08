'use strict';
// Server-authoritative party + matchmaking core. No sockets in here: the
// transport (index.js) feeds messages in and sends outbound objects through
// the per-connection `send` callback. Time is injected so tests can drive it.

const crypto = require('node:crypto');

const MODES = {
  duel: { id: 'duel', size: 2, teamSize: 1, maxParty: 1 },
  box: { id: 'box', size: 4, teamSize: 2, maxParty: 2 },
  br: { id: 'br', size: 10, teamSize: 2, maxParty: 2 },
};

const PARTY_CAP = 4;
const COUNTDOWN_MS = 10000; // bots fill the lobby this long after matchmaking starts
const GRACE_MS = 30000; // disconnected players may reconnect within this window
const PARTY_IDLE_MS = 30 * 60000; // parties with no activity expire
const EXPIRED_MEMORY_MS = 60 * 60000; // how long an expired code is remembered
const INVITE_TTL_MS = 60000;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LEN = 6;
const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const COS_RE = /^[a-z0-9_-]{1,32}$/;
const BOT_NAMES = ['Viper', 'Rook', 'Nova', 'Kodiak', 'Ember', 'Sable', 'Jinx', 'Raptor', 'Quill', 'Vortex', 'Onyx', 'Havoc', 'Pixel', 'Tango', 'Zephyr', 'Maverick', 'Ghost', 'Blaze', 'Falcon', 'Atlas'];

class ProtoError extends Error {
  constructor(code, msg) {
    super(msg || code);
    this.code = code;
  }
}

function sanitizeCos(c) {
  const out = { skin: 'default', pick: 'default', wrap: 'default' };
  if (c && typeof c === 'object') {
    for (const k of Object.keys(out)) {
      if (typeof c[k] === 'string' && COS_RE.test(c[k])) out[k] = c[k];
    }
  }
  return out;
}

function normalizeCode(code) {
  if (typeof code !== 'string') throw new ProtoError('bad_code', 'Enter a 6-character party code.');
  const c = code.trim().toUpperCase();
  if (c.length !== CODE_LEN || ![...c].every((ch) => CODE_CHARS.includes(ch))) {
    throw new ProtoError('bad_code', 'Enter a 6-character party code.');
  }
  return c;
}

// Greedy team placement. Groups (parties or solo players) are placed largest
// first so a party is never split. Each group is <= teamSize, so every group
// that fits the total capacity also fits a team.
function buildTeams(cfg, groups) {
  const teams = Array.from({ length: cfg.size / cfg.teamSize }, () => []);
  const placed = [];
  const sorted = [...groups].sort((a, b) => b.sids.length - a.sids.length || a.queuedAt - b.queuedAt);
  for (const g of sorted) {
    const ti = teams.findIndex((t) => cfg.teamSize - t.length >= g.sids.length);
    if (ti < 0) continue;
    for (const sid of g.sids) teams[ti].push({ sid });
    placed.push(g);
  }
  return { teams, placed };
}

class Hub {
  constructor(opts = {}) {
    this.mode = opts.mode === 'lan' ? 'lan' : 'internet';
    this.now = opts.now || (() => Date.now());
    this.conns = new Map(); // connId -> { send, sid }
    this.sessions = new Map(); // sid -> session
    this.byToken = new Map(); // token -> session
    this.byName = new Map(); // lowercase name -> session
    this.parties = new Map(); // code -> party
    this.expired = new Map(); // code -> expiredAt
    this.queues = new Map(); // mode -> { mode, groups, startedAt, lastKey }
    this.matches = new Map(); // matchId -> match
    this.nextConn = 1;
    this.lastStatsAt = -Infinity;
    this.handlers = {
      hello: this.onHello,
      partyCreate: this.onPartyCreate,
      partyJoin: this.onPartyJoin,
      partyLeave: this.onPartyLeave,
      partyKick: this.onPartyKick,
      partyPromote: this.onPartyPromote,
      partyInvite: this.onPartyInvite,
      inviteRespond: this.onInviteRespond,
      queueJoin: this.onQueueJoin,
      queueLeave: this.onQueueLeave,
      leaveMatch: this.onLeaveMatch,
      friendsStatus: this.onFriendsStatus,
      pos: this.onPos,
      botState: this.onBotState,
      botShot: this.onBotShot,
      botHit: this.onBotHit,
      shot: this.onShot,
      hit: this.onHit,
      died: this.onDied,
      ping: (conn, msg) => conn.send({ t: 'pong', ts: msg.ts }),
    };
  }

  // ---- connection lifecycle -------------------------------------------------

  open(send) {
    const id = this.nextConn++;
    this.conns.set(id, { send, sid: null });
    return id;
  }

  close(connId) {
    const conn = this.conns.get(connId);
    this.conns.delete(connId);
    if (!conn || !conn.sid) return;
    const s = this.sessions.get(conn.sid);
    if (!s || s.send !== conn.send) return; // socket was superseded by a reconnect
    s.connected = false;
    s.send = null;
    s.disconnectedAt = this.now();
    this.freezeBotsIfHost(s);
    if (s.group) this.cancelGroup(s.group, 'Matchmaking stopped: a party member disconnected.');
    if (s.partyCode) this.broadcastParty(this.parties.get(s.partyCode));
    this.broadcastPresence(s, false);
  }

  message(connId, msg) {
    const conn = this.conns.get(connId);
    if (!conn) return;
    try {
      if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') throw new ProtoError('bad_message', 'Malformed message.');
      const h = this.handlers[msg.t];
      if (!h) throw new ProtoError('unknown_type', 'Unknown message type.');
      if (msg.t !== 'hello' && msg.t !== 'ping' && !conn.sid) throw new ProtoError('not_logged_in', 'Send hello first.');
      h.call(this, conn, msg);
    } catch (e) {
      if (e instanceof ProtoError) {
        conn.send({ t: 'error', code: e.code, msg: e.message });
      } else {
        console.error('[server] handler failed', e);
        conn.send({ t: 'error', code: 'server_error', msg: 'Something went wrong on the server.' });
      }
    }
  }

  // Called from a timer. Handles reconnect expiry, idle parties, and matchmaking.
  stats() {
    const online = [...this.sessions.values()].filter((s) => s.connected).length;
    return { online, rooms: this.matches.size, parties: this.parties.size };
  }

  tick() {
    const now = this.now();
    if (now - this.lastStatsAt >= 5000) {
      this.lastStatsAt = now;
      const stats = { t: 'stats', ...this.stats() };
      for (const s of this.sessions.values()) this.sendTo(s, stats);
    }
    for (const s of [...this.sessions.values()]) {
      if (!s.connected && now - s.disconnectedAt >= GRACE_MS) this.removeSession(s);
    }
    for (const party of [...this.parties.values()]) {
      if (now - party.lastActivity >= PARTY_IDLE_MS) this.expireParty(party, 'Your party expired after 30 minutes of inactivity.');
    }
    for (const [code, at] of [...this.expired]) {
      if (now - at >= EXPIRED_MEMORY_MS) this.expired.delete(code);
    }
    for (const q of [...this.queues.values()]) this.processQueue(q, now);
    for (const m of this.matches.values()) this.serviceRespawns(m, now);
    for (const [id, m] of [...this.matches]) {
      if (m.humanSids.size === 0) this.matches.delete(id);
    }
  }

  // ---- handlers -------------------------------------------------------------

  onHello(conn, msg) {
    if (conn.sid) throw new ProtoError('already_hello', 'Already logged in.');
    const cos = sanitizeCos(msg.cos);
    if (typeof msg.token === 'string' && this.byToken.has(msg.token)) {
      const s = this.byToken.get(msg.token);
      if (s.connected) throw new ProtoError('session_active', 'You are already connected in another window.');
      s.connected = true;
      s.send = conn.send;
      s.disconnectedAt = null;
      s.cos = cos;
      conn.sid = s.sid;
      conn.send(this.welcome(s));
      this.broadcastPresence(s, true);
      if (s.partyCode) this.broadcastParty(this.parties.get(s.partyCode));
      return;
    }
    if (typeof msg.name !== 'string' || !NAME_RE.test(msg.name)) {
      throw new ProtoError('bad_name', 'Names are 3-16 characters: letters, numbers or underscores.');
    }
    const lname = msg.name.toLowerCase();
    if (this.byName.has(lname)) throw new ProtoError('name_taken', 'That name is already online.');
    const s = {
      sid: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      name: msg.name,
      cos,
      connected: true,
      send: conn.send,
      disconnectedAt: null,
      partyCode: null,
      invites: new Map(),
      group: null,
      matchId: null,
    };
    this.sessions.set(s.sid, s);
    this.byToken.set(s.token, s);
    this.byName.set(lname, s);
    conn.sid = s.sid;
    conn.send(this.welcome(s));
  }

  onPartyCreate(conn) {
    const s = this.sess(conn);
    if (s.partyCode) throw new ProtoError('already_in_party', 'Leave your current party first.');
    const code = this.newCode();
    const party = { code, leaderSid: s.sid, members: [s.sid], group: null, lastActivity: this.now() };
    this.parties.set(code, party);
    s.partyCode = code;
    this.broadcastParty(party);
  }

  onPartyJoin(conn, msg) {
    this.joinParty(this.sess(conn), normalizeCode(msg.code));
  }

  onPartyLeave(conn) {
    const s = this.sess(conn);
    if (!s.partyCode) throw new ProtoError('not_in_party', 'You are not in a party.');
    this.leaveParty(s, false);
    conn.send({ t: 'partyLeft' });
  }

  onPartyKick(conn, msg) {
    const s = this.sess(conn);
    const party = this.myParty(s);
    if (party.leaderSid !== s.sid) throw new ProtoError('not_leader', 'Only the party leader can kick players.');
    const target = this.memberByName(party, msg.name);
    if (target === s) throw new ProtoError('bad_target', 'You cannot kick yourself. Use Leave instead.');
    this.leaveParty(target, false);
    this.sendTo(target, { t: 'kicked', code: party.code });
    this.sendTo(target, { t: 'partyLeft' });
  }

  onPartyPromote(conn, msg) {
    const s = this.sess(conn);
    const party = this.myParty(s);
    if (party.leaderSid !== s.sid) throw new ProtoError('not_leader', 'Only the party leader can promote players.');
    const target = this.memberByName(party, msg.name);
    party.leaderSid = target.sid;
    party.lastActivity = this.now();
    this.broadcastParty(party);
  }

  onPartyInvite(conn, msg) {
    const s = this.sess(conn);
    const party = this.myParty(s);
    const target = this.byName.get(String(msg.name || '').toLowerCase());
    if (!target || !target.connected) throw new ProtoError('player_offline', 'That player is not online.');
    if (target === s) throw new ProtoError('bad_target', 'That is you.');
    if (target.partyCode === party.code) throw new ProtoError('already_in_party', 'That player is already in your party.');
    if (target.partyCode) throw new ProtoError('target_in_party', 'That player is already in another party.');
    if (party.members.length >= PARTY_CAP) throw new ProtoError('party_full', 'Your party is full.');
    target.invites.set(party.code, { from: s.name, expires: this.now() + INVITE_TTL_MS });
    this.sendTo(target, { t: 'invite', code: party.code, from: s.name, expiresIn: INVITE_TTL_MS });
    conn.send({ t: 'notice', msg: 'Invite sent to ' + target.name + '.' });
  }

  onInviteRespond(conn, msg) {
    const s = this.sess(conn);
    const code = normalizeCode(msg.code);
    const inv = s.invites.get(code);
    s.invites.delete(code);
    if (!inv || this.now() > inv.expires) throw new ProtoError('invite_expired', 'That invite has expired.');
    if (!msg.accept) return;
    this.joinParty(s, code);
  }

  onQueueJoin(conn, msg) {
    const s = this.sess(conn);
    const cfg = MODES[msg.mode];
    if (!cfg) throw new ProtoError('bad_mode', 'Unknown game mode.');
    if (s.matchId) throw new ProtoError('in_match', 'You are already in a match.');
    if (s.group) throw new ProtoError('already_queued', 'Already searching for a match.');
    let sids;
    if (s.partyCode) {
      const party = this.parties.get(s.partyCode);
      if (party.leaderSid !== s.sid) throw new ProtoError('not_leader', 'Only the party leader can start matchmaking.');
      if (party.members.length > cfg.maxParty) throw new ProtoError('party_too_big', 'Your party is too big for this mode.');
      sids = [...party.members];
    } else {
      sids = [s.sid];
    }
    for (const sid of sids) {
      const m = this.sessions.get(sid);
      if (!m.connected) throw new ProtoError('member_offline', 'A party member is offline.');
      if (m.matchId) throw new ProtoError('in_match', 'A party member is already in a match.');
    }
    let q = this.queues.get(cfg.id);
    if (!q) {
      q = { mode: cfg.id, groups: [], startedAt: this.now(), lastKey: null };
      this.queues.set(cfg.id, q);
    }
    const party = s.partyCode ? this.parties.get(s.partyCode) : null;
    const group = { mode: cfg.id, sids, queuedAt: this.now(), partyCode: party ? party.code : null };
    q.groups.push(group);
    for (const sid of sids) this.sessions.get(sid).group = group;
    if (party) {
      party.group = group;
      party.lastActivity = this.now();
    }
    this.processQueue(q, this.now());
  }

  onQueueLeave(conn) {
    const s = this.sess(conn);
    if (!s.group) throw new ProtoError('not_queued', 'You are not searching for a match.');
    this.cancelGroup(s.group, null);
  }

  onLeaveMatch(conn) {
    const s = this.sess(conn);
    if (!s.matchId) throw new ProtoError('not_in_match', 'You are not in a match.');
    this.leaveMatchFor(s);
  }

  onFriendsStatus(conn, msg) {
    const names = Array.isArray(msg.names) ? msg.names.slice(0, 200) : [];
    const online = names.filter((n) => typeof n === 'string').filter((n) => {
      const s = this.byName.get(n.toLowerCase());
      return !!(s && s.connected);
    });
    conn.send({ t: 'friendsStatus', online });
  }

// ---- gameplay sync (in-match relay + validation) ----
  matchCtx(conn) {
    const s = this.sess(conn);
    const m = this.matches.get(s.matchId);
    if (!m) throw new ProtoError('not_in_match', 'You are not in a match.');
    const entry = m.roster.find((e) => e.sid === s.sid);
    if (!entry || entry.left) throw new ProtoError('not_in_match', 'You are not in a match.');
    return { s, m, entry };
  }

  // Fixed-window rate limit per session and message kind. Returns false when the message should be dropped.
  rateOk(s, kind, perSecond) {
    const now = this.now();
    s.rate = s.rate || {};
    const r = s.rate[kind] || { start: now, count: 0 };
    if (now - r.start >= 1000) {
      r.start = now;
      r.count = 0;
    }
    r.count++;
    s.rate[kind] = r;
    return r.count <= perSecond;
  }

  relayToMatch(m, fromSid, msg) {
    for (const sid of m.humanSids) if (sid !== fromSid) this.sendTo(this.sessions.get(sid), msg);
  }

  onPos(conn, msg) {
    const { s, m, entry } = this.matchCtx(conn);
    if (!this.rateOk(s, 'pos', 20)) return;
    const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
    if (!['x', 'y', 'z', 'yaw', 'pitch', 'hp', 'sh'].every((k) => isNum(msg[k]))) throw new ProtoError('bad_pos', 'Invalid position update.');
    if (Math.abs(msg.x) > 500 || Math.abs(msg.z) > 500 || msg.y < -50 || msg.y > 300) throw new ProtoError('bad_pos', 'Position out of bounds.');
    const state = {
      t: 'peer',
      name: s.name,
      x: msg.x,
      y: msg.y,
      z: msg.z,
      yaw: msg.yaw,
      pitch: msg.pitch,
      crouch: !!msg.crouch,
      air: !!msg.air,
      cur: typeof msg.cur === 'string' && msg.cur.length <= 12 ? msg.cur : 'pick',
      alive: !!msg.alive,
      hp: Math.max(0, Math.min(150, msg.hp)),
      sh: Math.max(0, Math.min(200, msg.sh)),
    };
    entry.alive = state.alive;
    this.relayToMatch(m, s.sid, state);
  }

  onShot(conn, msg) {
    const { s, m } = this.matchCtx(conn);
    if (!this.rateOk(s, 'shot', 30)) return;
    const vec = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 500);
    if (!vec(msg.o) || !vec(msg.d)) return;
    const w = typeof msg.w === 'string' && msg.w.length <= 12 ? msg.w : 'ar';
    this.relayToMatch(m, s.sid, { t: 'peerShot', name: s.name, o: msg.o, d: msg.d, w });
  }

  onHit(conn, msg) {
    const { s, m, entry } = this.matchCtx(conn);
    if (!this.rateOk(s, 'hit', 40)) return;
    if (m.over) return;
    if (typeof msg.name === 'string' && m.bots.has(msg.name)) return this.hitBot(m, s, entry, msg);
    const target = this.byName.get(String(msg.name || '').toLowerCase());
    const te = target && target.matchId === m.id ? m.roster.find((e) => e.sid === target.sid) : null;
    if (!te || te.left || te.sid === s.sid) return; // not a human in this match
    if (te.team === entry.team) return; // no friendly fire
    if (!te.alive) return;
    if (!Number.isInteger(msg.dmg) || msg.dmg < 1 || msg.dmg > 200) return;
    const w = typeof msg.w === 'string' && msg.w.length <= 12 ? msg.w : 'ar';
    this.sendTo(target, { t: 'hurt', from: s.name, dmg: msg.dmg, head: !!msg.head, w });
  }

  onDied(conn, msg) {
    const { s, m, entry } = this.matchCtx(conn);
    if (!this.rateOk(s, 'died', 10)) return;
    entry.alive = false;
    const by = typeof msg.by === 'string' ? msg.by.slice(0, 20) : 'Unknown';
    const killer = m.roster.find((e) => e.name === by);
    if (killer && killer.team !== entry.team && !m.over) this.addKill(m, killer.team);
    this.relayToMatch(m, s.sid, { t: 'elim', victim: s.name, by });
    this.checkOutcome(m);
  }

// ---- server-owned bots and match outcome ----
  // The bot host (first human in the roster) runs bot AI on their client and reports bot positions.
  // The server owns bot health, validates every bot message, and decides round and match outcomes.
  onBotState(conn, msg) {
    const { s, m } = this.matchCtx(conn);
    if (m.botHostSid !== s.sid || m.over) return;
    if (!this.rateOk(s, 'botState', 15)) return;
    if (!Array.isArray(msg.bots) || msg.bots.length > 12) return;
    const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
    const list = [];
    for (const b of msg.bots) {
      if (!b || typeof b.name !== 'string') continue;
      const bot = m.bots.get(b.name);
      if (!bot || !['x', 'y', 'z', 'yaw', 'pitch'].every((k) => isNum(b[k]))) continue;
      if (Math.abs(b.x) > 500 || Math.abs(b.z) > 500 || b.y < -50 || b.y > 300) continue;
      list.push({ name: b.name, x: b.x, y: b.y, z: b.z, yaw: b.yaw, pitch: b.pitch, crouch: !!b.crouch, air: !!b.air,
        cur: typeof b.cur === 'string' && b.cur.length <= 12 ? b.cur : 'ar', alive: bot.alive, life: bot.life });
    }
    this.relayToMatch(m, s.sid, { t: 'bots', list });
  }

  onBotShot(conn, msg) {
    const { s, m } = this.matchCtx(conn);
    if (m.botHostSid !== s.sid || m.over) return;
    if (!this.rateOk(s, 'botShot', 30)) return;
    if (typeof msg.name !== 'string' || !m.bots.has(msg.name)) return;
    const vec = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 500);
    if (!vec(msg.o) || !vec(msg.d)) return;
    const w = typeof msg.w === 'string' && msg.w.length <= 12 ? msg.w : 'ar';
    this.relayToMatch(m, s.sid, { t: 'peerShot', name: msg.name, o: msg.o, d: msg.d, w });
  }

  // Bot host reports a bot hitting a human. The server checks the bot is alive and on the other team.
  onBotHit(conn, msg) {
    const { s, m } = this.matchCtx(conn);
    if (m.botHostSid !== s.sid || m.over) return;
    if (!this.rateOk(s, 'botHit', 40)) return;
    const bot = m.bots.get(msg.bot);
    if (!bot || !bot.alive) return;
    const victim = m.roster.find((e) => !e.bot && e.name === msg.name);
    if (!victim || victim.left || !victim.alive || victim.team === bot.team) return;
    if (!Number.isInteger(msg.dmg) || msg.dmg < 1 || msg.dmg > 200) return;
    const target = this.sessions.get(victim.sid);
    const w = typeof msg.w === 'string' && msg.w.length <= 12 ? msg.w : 'ar';
    this.sendTo(target, { t: 'hurt', from: bot.name, dmg: msg.dmg, head: !!msg.head, w });
  }

  // A human hit a bot: the server subtracts life, announces it, and handles the kill.
  hitBot(m, s, entry, msg) {
    const bot = m.bots.get(msg.name);
    if (!bot || !bot.alive || bot.team === entry.team) return;
    if (!Number.isInteger(msg.dmg) || msg.dmg < 1 || msg.dmg > 200) return;
    bot.life = Math.max(0, bot.life - msg.dmg);
    if (bot.life <= 0) {
      bot.alive = false;
      this.addKill(m, entry.team);
      if (m.mode === 'duel') bot.respawnAt = this.now() + 900;
    }
    this.broadcastBotVital(m, bot, s.name);
    this.checkOutcome(m);
  }

  broadcastBotVital(m, bot, by) {
    const msg = { t: 'botVital', name: bot.name, life: bot.life, alive: bot.alive, by };
    for (const sid of m.humanSids) this.sendTo(this.sessions.get(sid), msg);
  }

  addKill(m, team) {
    m.kills[team] = (m.kills[team] || 0) + 1;
  }

  serviceRespawns(m, now) {
    if (m.over) return;
    for (const bot of m.bots.values()) {
      if (!bot.alive && bot.respawnAt && now >= bot.respawnAt) {
        bot.life = 200;
        bot.alive = true;
        bot.respawnAt = null;
        this.broadcastBotVital(m, bot, null);
      }
    }
  }

  teamsOf(m) {
    return [...new Set(m.roster.map((e) => e.team))];
  }

  // Teams that still have at least one living unit (humans not left, bots alive).
  aliveTeams(m) {
    const alive = new Set();
    for (const e of m.roster) {
      const up = e.bot ? m.bots.get(e.name).alive : e.alive && !e.left;
      if (up) alive.add(e.team);
    }
    return alive;
  }

  checkOutcome(m) {
    if (m.over) return;
    const teams = this.teamsOf(m);
    if (m.mode === 'duel') {
      const winner = teams.find((t) => (m.kills[t] || 0) >= 10);
      if (winner !== undefined) this.endOutcome(m, winner, {});
      return;
    }
    const alive = this.aliveTeams(m);
    if (m.mode === 'br') {
      for (const t of teams) if (!alive.has(t) && m.placements[t] === undefined) m.placements[t] = alive.size + 1;
      if (alive.size <= 1) {
        const winner = alive.size === 1 ? [...alive][0] : null;
        if (winner !== null) m.placements[winner] = 1;
        this.endOutcome(m, winner, { placements: m.placements });
      }
      return;
    }
    if (m.mode === 'box' && teams.length === 2 && alive.size < 2) {
      const winner = alive.size === 1 ? [...alive][0] : null;
      if (winner !== null) m.rounds[winner] = (m.rounds[winner] || 0) + 1;
      if (winner !== null && m.rounds[winner] >= 3) {
        this.endOutcome(m, winner, { scores: m.rounds });
        return;
      }
      this.resetRound(m);
      for (const sid of m.humanSids) this.sendTo(this.sessions.get(sid), { t: 'outcome', kind: 'roundEnd', winner, scores: m.rounds });
    }
  }

  resetRound(m) {
    m.round = (m.round || 1) + 1;
    for (const bot of m.bots.values()) {
      bot.life = 200;
      bot.alive = true;
      bot.respawnAt = null;
      this.broadcastBotVital(m, bot, null);
    }
    for (const e of m.roster) if (!e.bot) e.alive = true;
  }

  endOutcome(m, winner, extra) {
    m.over = true;
    const msg = { t: 'matchEnd', winner, kills: m.kills, scores: extra.scores || m.rounds, placements: extra.placements || {} };
    for (const sid of m.humanSids) this.sendTo(this.sessions.get(sid), msg);
  }

  // The bot host's client is the only thing running bot AI, so when that player leaves a live match
  // the bots stop for the rest of the match. Everyone else is told once.
  freezeBotsIfHost(s) {
    const m = this.matches.get(s.matchId);
    if (!m || m.over || m.botsFrozen || m.botHostSid !== s.sid) return;
    m.botsFrozen = true;
    for (const sid of m.humanSids) {
      if (sid !== s.sid) this.sendTo(this.sessions.get(sid), { t: 'botHostLost', msg: 'The bot host left, so bots are frozen for the rest of this match.' });
    }
  }

  // ---- parties --------------------------------------------------------------

  joinParty(s, code) {
    const party = this.parties.get(code);
    if (!party) {
      const at = this.expired.get(code);
      if (at !== undefined && this.now() - at < EXPIRED_MEMORY_MS) {
        throw new ProtoError('party_expired', 'That party code has expired.');
      }
      throw new ProtoError('party_not_found', 'No party with that code.');
    }
    if (party.members.includes(s.sid)) {
      this.sendPartyTo(s, party);
      return;
    }
    if (s.partyCode) throw new ProtoError('already_in_party', 'Leave your current party first.');
    if (party.group) throw new ProtoError('party_in_queue', 'That party is searching for a match.');
    if (party.members.length >= PARTY_CAP) throw new ProtoError('party_full', 'That party is full.');
    if (s.matchId) throw new ProtoError('in_match', 'Finish your match first.');
    party.members.push(s.sid);
    s.partyCode = code;
    party.lastActivity = this.now();
    this.broadcastParty(party);
  }

  leaveParty(s, expireIfEmpty) {
    const code = s.partyCode;
    if (!code) return;
    const party = this.parties.get(code);
    s.partyCode = null;
    if (!party) return;
    if (party.group) this.cancelGroup(party.group, 'Matchmaking stopped: the party changed.');
    party.members = party.members.filter((sid) => sid !== s.sid);
    if (party.members.length === 0) {
      this.parties.delete(code);
      if (expireIfEmpty) this.expired.set(code, this.now());
      return;
    }
    if (party.leaderSid === s.sid) party.leaderSid = party.members[0];
    party.lastActivity = this.now();
    this.broadcastParty(party);
  }

  expireParty(party, text) {
    for (const sid of [...party.members]) {
      const m = this.sessions.get(sid);
      if (m && m.connected) this.sendTo(m, { t: 'partyLeft', reason: 'expired', msg: text });
      if (m) m.partyCode = null;
    }
    if (party.group) this.cancelGroup(party.group, null);
    party.members = [];
    this.parties.delete(party.code);
    this.expired.set(party.code, this.now());
  }

  myParty(s) {
    if (!s.partyCode) throw new ProtoError('not_in_party', 'You are not in a party.');
    return this.parties.get(s.partyCode);
  }

  memberByName(party, name) {
    const m = party.members.map((sid) => this.sessions.get(sid)).find((x) => x && x.name.toLowerCase() === String(name || '').toLowerCase());
    if (!m) throw new ProtoError('not_member', 'That player is not in your party.');
    return m;
  }

  newCode() {
    for (let i = 0; i < 1000; i++) {
      let code = '';
      for (let j = 0; j < CODE_LEN; j++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
      if (!this.parties.has(code) && !this.expired.has(code)) return code;
    }
    throw new ProtoError('server_busy', 'Could not create a party right now. Try again.');
  }

  // ---- matchmaking ----------------------------------------------------------

  processQueue(q, now) {
    const cfg = MODES[q.mode];
    const humans = q.groups.reduce((n, g) => n + g.sids.length, 0);
    if (humans === 0) {
      this.queues.delete(q.mode);
      return;
    }
    const full = humans >= cfg.size;
    const secondsLeft = full ? 0 : Math.max(0, Math.ceil((COUNTDOWN_MS - (now - q.startedAt)) / 1000));
    if (!full && secondsLeft > 0) {
      const key = humans + ':' + secondsLeft;
      if (key !== q.lastKey) {
        q.lastKey = key;
        this.broadcastQueue(q, secondsLeft);
      }
      return;
    }
    this.startMatch(q, now);
  }

  startMatch(q, now) {
    const cfg = MODES[q.mode];
    const { teams, placed } = buildTeams(cfg, q.groups);
    const taken = new Set(this.byName.keys());
    for (const t of teams) {
      for (const e of t) taken.add(this.sessions.get(e.sid).name.toLowerCase());
    }
    // Bots only fill seats left open after the countdown (or when the lobby is full, there are none).
    for (const t of teams) {
      while (t.length < cfg.teamSize) t.push({ bot: true, name: this.botName(taken) });
    }
    const matchId = crypto.randomUUID();
    const roster = [];
    teams.forEach((t, ti) => {
      for (const e of t) {
        roster.push(e.bot ? { team: ti, name: e.name, bot: true, sid: null } : { team: ti, name: this.sessions.get(e.sid).name, bot: false, sid: e.sid, alive: true });
      }
    });
    const match = { id: matchId, mode: q.mode, startedAt: now, roster, humanSids: new Set(), seed: crypto.randomInt(2 ** 31 - 1) };
    this.matches.set(matchId, match);
    match.over = false;
    match.kills = {};
    match.rounds = {};
    match.placements = {};
    match.bots = new Map();
    for (const e of roster) if (e.bot) match.bots.set(e.name, { name: e.name, team: e.team, life: 200, alive: true, respawnAt: null });
    const firstHuman = roster.find((e) => !e.bot);
    match.botHostSid = firstHuman ? firstHuman.sid : null;

    q.groups = q.groups.filter((g) => !placed.includes(g));
    for (const g of placed) {
      if (g.partyCode) {
        const p = this.parties.get(g.partyCode);
        if (p && p.group === g) p.group = null;
      }
      for (const sid of g.sids) {
        const s = this.sessions.get(sid);
        s.group = null;
        s.matchId = matchId;
        match.humanSids.add(sid);
      }
    }
    for (const sid of match.humanSids) {
      const s = this.sessions.get(sid);
      this.sendTo(s, { t: 'match', ...this.matchView(s) });
    }
    for (const g of placed) if (g.partyCode) this.broadcastParty(this.parties.get(g.partyCode));

    if (q.groups.length === 0) {
      this.queues.delete(q.mode);
    } else {
      q.startedAt = now;
      q.lastKey = null;
      this.processQueue(q, now);
    }
  }

  botName(taken) {
    for (let i = 0; i < 500; i++) {
      const n = BOT_NAMES[crypto.randomInt(BOT_NAMES.length)] + (10 + crypto.randomInt(90));
      if (!taken.has(n.toLowerCase())) {
        taken.add(n.toLowerCase());
        return n;
      }
    }
    throw new ProtoError('server_busy', 'Could not name bots.');
  }

  cancelGroup(group, notice) {
    const q = this.queues.get(group.mode);
    if (q) {
      q.groups = q.groups.filter((g) => g !== group);
      if (q.groups.length === 0) this.queues.delete(group.mode);
      else q.lastKey = null;
    }
    for (const sid of group.sids) {
      const s = this.sessions.get(sid);
      if (!s) continue;
      if (s.group === group) s.group = null;
      if (notice) this.sendTo(s, { t: 'notice', msg: notice });
      this.sendTo(s, { t: 'queue', mode: null });
    }
    if (group.partyCode) {
      const p = this.parties.get(group.partyCode);
      if (p && p.group === group) {
        p.group = null;
        this.broadcastParty(p);
      }
    }
  }

  broadcastQueue(q, secondsLeft) {
    const humans = q.groups.reduce((n, g) => n + g.sids.length, 0);
    for (const g of q.groups) {
      for (const sid of g.sids) {
        this.sendTo(this.sessions.get(sid), { t: 'queue', mode: q.mode, humans, capacity: MODES[q.mode].size, secondsLeft });
      }
    }
  }

  // ---- match state ----------------------------------------------------------

  leaveMatchFor(s) {
    this.freezeBotsIfHost(s);
    const m = this.matches.get(s.matchId);
    s.matchId = null;
    if (m) {
      m.humanSids.delete(s.sid);
      for (const e of m.roster) if (e.sid === s.sid) e.left = true;
      for (const sid of m.humanSids) this.sendTo(this.sessions.get(sid), { t: 'presence', matchId: m.id, name: s.name, online: false, left: true });
    }
  }

  matchView(s) {
    const m = this.matches.get(s.matchId);
    if (!m) return null;
    const me = m.roster.find((e) => e.sid === s.sid);
    return {
      matchId: m.id,
      mode: m.mode,
      seed: m.seed,
      botHost: m.botHostSid === s.sid,
      team: me ? me.team : null,
      roster: m.roster.map((e) => {
        if (e.bot) return { team: e.team, name: e.name, bot: true };
        const p = this.sessions.get(e.sid);
        return { team: e.team, name: e.name, bot: false, online: !!(p && p.connected), left: !!e.left, cos: p ? p.cos : null };
      }),
    };
  }

  // ---- messaging helpers ----------------------------------------------------

  sess(conn) {
    const s = this.sessions.get(conn.sid);
    if (!s) throw new ProtoError('not_logged_in', 'Send hello first.');
    return s;
  }

  sendTo(s, msg) {
    if (s && s.connected && s.send) s.send(msg);
  }

  welcome(s) {
    const party = s.partyCode ? this.parties.get(s.partyCode) : null;
    return {
      t: 'welcome',
      token: s.token,
      name: s.name,
      network: this.mode,
      party: party ? this.partyPayload(party) : null,
      match: this.matchView(s),
    };
  }

  partyPayload(party) {
    const members = party.members.map((sid) => {
      const m = this.sessions.get(sid);
      return { name: m.name, online: m.connected, leader: sid === party.leaderSid, cos: m.cos };
    });
    const leader = this.sessions.get(party.leaderSid);
    let queue = null;
    if (party.group) {
      const q = this.queues.get(party.group.mode);
      if (q) {
        const humans = q.groups.reduce((n, g) => n + g.sids.length, 0);
        queue = { mode: q.mode, humans, capacity: MODES[q.mode].size };
      }
    }
    return { code: party.code, leader: leader.name, members, queue, capacity: PARTY_CAP };
  }

  sendPartyTo(s, party) {
    this.sendTo(s, { t: 'party', ...this.partyPayload(party) });
  }

  broadcastParty(party) {
    if (!party) return;
    const payload = { t: 'party', ...this.partyPayload(party) };
    for (const sid of party.members) this.sendTo(this.sessions.get(sid), payload);
  }

  broadcastPresence(s, online) {
    if (s.matchId) {
      const m = this.matches.get(s.matchId);
      if (m) for (const sid of m.humanSids) if (sid !== s.sid) this.sendTo(this.sessions.get(sid), { t: 'presence', matchId: m.id, name: s.name, online });
    }
  }

  removeSession(s) {
    if (s.group) this.cancelGroup(s.group, null);
    if (s.partyCode) this.leaveParty(s, true);
    if (s.matchId) this.leaveMatchFor(s);
    this.sessions.delete(s.sid);
    this.byToken.delete(s.token);
    this.byName.delete(s.name.toLowerCase());
  }
}

module.exports = { Hub, MODES, PARTY_CAP, COUNTDOWN_MS, GRACE_MS, PARTY_IDLE_MS, EXPIRED_MEMORY_MS, INVITE_TTL_MS, ProtoError, normalizeCode, buildTeams };
