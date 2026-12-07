'use strict';
/*
 * Teen Patti – private rooms for friends (play chips only, no real money).
 * Zero dependencies: plain Node.js (v18+). Run:  HOST_PASSWORD=yourSecret node server.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const PORT = Number(process.env.PORT) || 3000;
const HOST_PASSWORD = process.env.HOST_PASSWORD || '';
if (HOST_PASSWORD.length < 8) {
  console.error('ERROR: set HOST_PASSWORD (min 8 chars). Only people with it can create rooms.');
  process.exit(1);
}
const MAX_PLAYERS = 8;
const ROOM_IDLE_MS = 24 * 3600 * 1000;
const MAX_MSG_BYTES = 8 * 1024;

/* ----------------------------- HTTP ----------------------------- */
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const SEC_HEADERS = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:",
};
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
    return res.end(INDEX);
  }
  if (url === '/healthz') { res.writeHead(200); return res.end('ok'); }
  res.writeHead(404, SEC_HEADERS); res.end('Not found');
});

/* ------------------- Minimal WebSocket (RFC 6455) ------------------- */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}
class WsConn extends EventEmitter {
  constructor(socket, ip) {
    super();
    this.socket = socket; this.ip = ip; this.buf = Buffer.alloc(0); this.frags = []; this.open = true; this.alive = true;
    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }
  send(obj) { if (this.open) try { this.socket.write(frame(0x1, Buffer.from(JSON.stringify(obj)))); } catch (_) {} }
  ping() { if (this.open) try { this.socket.write(frame(0x9, Buffer.alloc(0))); } catch (_) {} }
  close() { if (!this.open) return; try { this.socket.write(frame(0x8, Buffer.alloc(0))); } catch (_) {} this.socket.end(); this._closed(); }
  _closed() { if (!this.open) return; this.open = false; this.socket.destroy(); this.emit('close'); }
  _onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.open && this.buf.length >= 2) {
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (!masked || len > MAX_MSG_BYTES) return this.close();
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4);
      const data = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);
      if (op === 0x8) return this.close();
      if (op === 0x9) { try { this.socket.write(frame(0xA, data)); } catch (_) {} continue; }
      if (op === 0xA) { this.alive = true; continue; }
      if (op === 0x1 || op === 0x0) {
        this.frags.push(data);
        if (this.frags.reduce((a, b) => a + b.length, 0) > MAX_MSG_BYTES) return this.close();
        if (fin) {
          const text = Buffer.concat(this.frags).toString('utf8'); this.frags = [];
          let msg; try { msg = JSON.parse(text); } catch (_) { continue; }
          if (msg && typeof msg === 'object') this.emit('message', msg);
        }
      }
    }
  }
}
const conns = new Set();
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if ((req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key) return socket.destroy();
  // Same-origin check (blocks other websites from opening sockets to your server)
  const origin = req.headers.origin;
  if (origin) { try { if (new URL(origin).host !== req.headers.host) return socket.destroy(); } catch (_) { return socket.destroy(); } }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const ws = new WsConn(socket, ip);
  conns.add(ws);
  ws.on('close', () => { conns.delete(ws); onDisconnect(ws); });
  ws.on('message', (m) => { try { onMessage(ws, m); } catch (e) { console.error(e); ws.send({ type: 'error', msg: 'Server error' }); } });
});
setInterval(() => { for (const ws of conns) { if (!ws.alive) { ws.close(); continue; } ws.alive = false; ws.ping(); } }, 25000).unref();

/* --------------------------- Security helpers --------------------------- */
const KEY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const genKey = () => { let s = ''; for (let i = 0; i < 12; i++) s += KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)]; return s.match(/.{4}/g).join('-'); };
const normKey = (k) => String(k || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const sha = (s) => crypto.createHash('sha256').update(s).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(String(a)), sha(String(b)));
const rid = (n = 8) => crypto.randomBytes(n).toString('hex');
const failures = new Map(); // ip -> {n, first, until}
function blocked(ip) { const f = failures.get(ip); return f && f.until > Date.now(); }
function fail(ip) {
  const now = Date.now(); let f = failures.get(ip);
  if (!f || now - f.first > 15 * 60e3) f = { n: 0, first: now, until: 0 };
  if (++f.n >= 5) f.until = now + 15 * 60e3;
  failures.set(ip, f);
}
const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16);
const clampInt = (v, lo, hi, d) => { v = Math.floor(Number(v)); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };

/* ----------------------------- Cards ----------------------------- */
const SUITS = ['S', 'H', 'D', 'C'];
function newDeck() {
  const d = [];
  for (const s of SUITS) for (let r = 2; r <= 14; r++) d.push({ r, s });
  for (let i = d.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [d[i], d[j]] = [d[j], d[i]]; }
  return d;
}
const CAT_NAMES = { 6: 'Trail', 5: 'Pure Sequence', 4: 'Sequence', 3: 'Colour', 2: 'Pair', 1: 'High Card' };
function evaluate(cards) {
  const r = cards.map((c) => c.r).sort((a, b) => b - a);
  const flush = cards.every((c) => c.s === cards[0].s);
  let seq = 0;
  if (r[0] === 14 && r[1] === 13 && r[2] === 12) seq = 15;            // A-K-Q (highest)
  else if (r[0] === 14 && r[1] === 3 && r[2] === 2) seq = 14;         // A-2-3 (second highest)
  else if (r[0] - 1 === r[1] && r[1] - 1 === r[2]) seq = r[0];        // K-Q-J ... 4-3-2
  let score;
  if (r[0] === r[2]) score = [6, r[0]];
  else if (seq && flush) score = [5, seq];
  else if (seq) score = [4, seq];
  else if (flush) score = [3, ...r];
  else if (r[0] === r[1]) score = [2, r[0], r[2]];
  else if (r[1] === r[2]) score = [2, r[1], r[0]];
  else score = [1, ...r];
  return { score, name: CAT_NAMES[score[0]] };
}
function compareHands(a, b) {
  const x = evaluate(a).score, y = evaluate(b).score;
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; }
  return 0;
}

/* ----------------------------- Rooms ----------------------------- */
const rooms = new Map();      // roomId -> room
const keyIndex = new Map();   // sha256(normKey) hex -> roomId
const tokens = new Map();     // token -> {roomId, pid}
const keyHash = (k) => sha(normKey(k)).toString('hex');

function defaultSettings() { return { boot: 10, startChips: 2000, maxStake: 320, potLimit: 0, turnSeconds: 60 }; }
function sanitizeSettings(s, cur) {
  s = s || {}; cur = cur || defaultSettings();
  const boot = clampInt(s.boot, 1, 100000, cur.boot);
  return {
    boot,
    startChips: clampInt(s.startChips, boot * 10, 10000000, Math.max(cur.startChips, boot * 10)),
    maxStake: clampInt(s.maxStake, boot, boot * 1024, Math.max(cur.maxStake, boot)),
    potLimit: clampInt(s.potLimit, 0, 100000000, cur.potLimit),
    turnSeconds: clampInt(s.turnSeconds, 0, 600, cur.turnSeconds),
  };
}
function addLog(room, text) { room.log.push({ t: Date.now(), text }); if (room.log.length > 40) room.log.shift(); }
function uniqueName(room, name) {
  let n = name, i = 2;
  while (room.players.some((p) => p.name.toLowerCase() === n.toLowerCase())) n = name.slice(0, 13) + ' ' + i++;
  return n;
}
function addPlayer(room, name, ws) {
  const p = { id: rid(6), token: rid(24), name: uniqueName(room, name), chips: room.settings.startChips, buyIn: room.settings.startChips, ws, connected: true };
  room.players.push(p);
  tokens.set(p.token, { roomId: room.id, pid: p.id });
  return p;
}
function attach(ws, room, p) {
  if (p.ws && p.ws !== ws) { p.ws.ctx = null; p.ws.send({ type: 'error', msg: 'You opened the room in another tab/device.' }); p.ws.close(); }
  p.ws = ws; p.connected = true; ws.ctx = { roomId: room.id, pid: p.id };
  room.lastActive = Date.now();
  ws.send({ type: 'joined', token: p.token });
}
function removePlayer(room, pid, reason) {
  const p = room.players.find((x) => x.id === pid); if (!p) return;
  if (room.game && room.game.phase === 'betting' && room.game.order.includes(pid) && !room.game.folded[pid]) foldPlayer(room, pid, `${p.name} left`);
  room.players = room.players.filter((x) => x.id !== pid);
  tokens.delete(p.token);
  if (p.ws) { p.ws.ctx = null; if (reason) p.ws.send({ type: 'kicked', msg: reason }); }
  addLog(room, `${p.name} ${reason ? 'was removed' : 'left'} (net ${fmtNet(p.chips - p.buyIn)})`);
  if (room.hostId === pid) { const nh = room.players.find((x) => x.connected) || room.players[0]; if (nh) { room.hostId = nh.id; addLog(room, `${nh.name} is now host`); } }
  if (!room.players.length) return destroyRoom(room);
}
function destroyRoom(room) {
  clearTimeout(room.timer);
  keyIndex.delete(room.keyHash);
  for (const p of room.players) tokens.delete(p.token);
  rooms.delete(room.id);
}
const fmtNet = (n) => (n >= 0 ? '+' : '') + n;
setInterval(() => { const now = Date.now(); for (const r of rooms.values()) if (now - r.lastActive > ROOM_IDLE_MS) destroyRoom(r); }, 3600e3).unref();

/* ----------------------------- Game ----------------------------- */
const activeIds = (g) => g.order.filter((id) => !g.folded[id]);
const bettingIds = (g) => g.order.filter((id) => !g.folded[id] && !g.allIn[id]);
function stepActive(g, pid, dir) {
  const n = g.order.length, i = g.order.indexOf(pid);
  for (let k = 1; k <= n; k++) { const id = g.order[(i + dir * k + n * k) % n]; if (!g.folded[id]) return id; }
  return null;
}
function stepBetting(g, pid, dir) {
  const n = g.order.length, i = g.order.indexOf(pid);
  for (let k = 1; k <= n; k++) { const id = g.order[(i + dir * k + n * k) % n]; if (!g.folded[id] && !g.allIn[id]) return id; }
  return null;
}
const pname = (room, id) => (room.players.find((p) => p.id === id) || { name: '?' }).name;
const getP = (room, id) => room.players.find((p) => p.id === id);
const chaal = (g, pid) => (g.seen[pid] ? 2 : 1) * g.stake;

function startHand(room) {
  const s = room.settings;
  const eligible = room.players.filter((p) => p.connected && p.chips >= s.boot);
  if (eligible.length < 2) return 'Need at least 2 connected players with enough chips for the boot.';
  room.handCount = (room.handCount || 0) + 1;
  const n = eligible.length;
  const dealer = eligible[room.handCount % n];
  const first = eligible[(room.handCount + 1) % n];
  const deck = newDeck();
  const g = {
    handNo: room.handCount, order: eligible.map((p) => p.id), hands: {}, seen: {}, folded: {}, allIn: {}, contributed: {},
    pot: 0, stake: s.boot, dealerPid: dealer.id, turnPid: first.id, phase: 'betting',
    sideShow: null, revealed: [], privateSeen: {}, results: null, deadline: 0,
  };
  for (const p of eligible) { p.chips -= s.boot; g.pot += s.boot; g.contributed[p.id] = s.boot; g.hands[p.id] = [deck.pop(), deck.pop(), deck.pop()]; }
  room.game = g;
  addLog(room, `Hand #${g.handNo} dealt to ${n} players. Boot ${s.boot}, pot ${g.pot}.`);
  armTimer(room);
}
function pay(room, g, pid, amt) {
  const p = getP(room, pid); p.chips -= amt; g.pot += amt;
  g.contributed[pid] = (g.contributed[pid] || 0) + amt;
  if (p.chips <= 0) g.allIn[pid] = true;
}
function armTimer(room) {
  clearTimeout(room.timer); const g = room.game; const secs = room.settings.turnSeconds;
  if (!g || g.phase !== 'betting' || !secs) { if (g) g.deadline = 0; return; }
  g.deadline = Date.now() + secs * 1000;
  room.timer = setTimeout(() => {
    if (room.game !== g || g.phase !== 'betting') return;
    if (g.sideShow) { addLog(room, `${pname(room, g.sideShow.to)} didn't respond – side show denied`); resolveSideShow(room, false); }
    else foldPlayer(room, g.turnPid, `${pname(room, g.turnPid)} timed out and packed`);
    broadcast(room);
  }, secs * 1000);
}
function advance(room, fromPid) {
  const g = room.game;
  const act = activeIds(g);
  if (act.length === 1) return endHand(room, act, 'Everyone else packed');
  const lim = room.settings.potLimit;
  if (lim && g.pot >= lim) return settleShowdown(room, 'Pot limit reached – showdown');
  if (bettingIds(g).length <= 1) return settleShowdown(room, 'All-in showdown');
  g.turnPid = stepBetting(g, fromPid, 1);
  armTimer(room);
}
function foldPlayer(room, pid, msg) {
  const g = room.game; if (!g || g.phase !== 'betting' || g.folded[pid]) return;
  g.folded[pid] = true; addLog(room, msg || `${pname(room, pid)} packed`);
  if (g.sideShow && (g.sideShow.from === pid || g.sideShow.to === pid)) {
    const from = g.sideShow.from; g.sideShow = null; return advance(room, from);
  }
  if (g.turnPid === pid) return advance(room, pid);
  const act = activeIds(g); if (act.length === 1) endHand(room, act, 'Everyone else packed');
}
function settleShowdown(room, reason, tieRequesterId = null) {
  const g = room.game; const act = activeIds(g);
  g.revealed = act.slice();
  const levels = [...new Set(act.map((id) => g.contributed[id] || 0).filter((v) => v > 0))].sort((a, b) => a - b);
  if (!levels.length) return endHand(room, act, reason);
  const maxLvl = levels[levels.length - 1];
  const amounts = {};
  let prev = 0;
  for (const lvl of levels) {
    let layerPot = 0;
    for (const id of g.order) {
      const c = g.contributed[id] || 0;
      if (c > prev) layerPot += Math.min(c, lvl) - prev;
      if (lvl === maxLvl && c > maxLvl) layerPot += c - maxLvl;
    }
    if (!layerPot) { prev = lvl; continue; }
    const elig = act.filter((id) => (g.contributed[id] || 0) >= lvl);
    let best = [elig[0]];
    for (const id of elig.slice(1)) {
      const cmp = compareHands(g.hands[id], g.hands[best[0]]);
      if (cmp > 0) best = [id];
      else if (cmp === 0) best.push(id);
    }
    if (tieRequesterId && best.length === 2 && best.includes(tieRequesterId)) {
      best = [best.find((id) => id !== tieRequesterId)];
    }
    const share = Math.floor(layerPot / best.length); let rem = layerPot - share * best.length;
    for (const id of best) {
      amounts[id] = (amounts[id] || 0) + share + (rem-- > 0 ? 1 : 0);
    }
    prev = lvl;
  }
  clearTimeout(room.timer);
  const winners = Object.keys(amounts);
  for (const id of winners) { const p = getP(room, id); if (p) p.chips += amounts[id]; }
  g.phase = 'ended'; g.deadline = 0; g.sideShow = null;
  g.results = { winners, reason, amounts };
  const desc = winners.map((id) => `${pname(room, id)} (+${amounts[id]}, ${evaluate(g.hands[id]).name})`).join(' & ');
  addLog(room, `${reason}. Winner: ${desc}`);
}
function endHand(room, winners, reason) {
  const g = room.game; clearTimeout(room.timer);
  const share = Math.floor(g.pot / winners.length); let rem = g.pot - share * winners.length;
  const amounts = {};
  for (const id of winners) { const amt = share + (rem-- > 0 ? 1 : 0); const p = getP(room, id); if (p) p.chips += amt; amounts[id] = amt; }
  g.phase = 'ended'; g.deadline = 0; g.sideShow = null;
  g.results = { winners, reason, amounts };
  const desc = winners.map((id) => `${pname(room, id)} (+${amounts[id]}${g.revealed.includes(id) ? ', ' + evaluate(g.hands[id]).name : ''})`).join(' & ');
  addLog(room, `${reason}. Winner: ${desc}`);
}
function resolveSideShow(room, accept) {
  const g = room.game; const { from, to } = g.sideShow; g.sideShow = null;
  if (!accept) { addLog(room, `${pname(room, to)} denied the side show`); return advance(room, from); }
  const c = compareHands(g.hands[from], g.hands[to]);
  const loser = c > 0 ? to : from; // tie: requester loses
  (g.privateSeen[from] = g.privateSeen[from] || []).push(to);
  (g.privateSeen[to] = g.privateSeen[to] || []).push(from);
  g.folded[loser] = true;
  addLog(room, `Side show: ${pname(room, loser)} lost and packed`);
  advance(room, from);
}

function handleAction(room, p, m) {
  const g = room.game; const pid = p.id;
  const err = (msg) => p.ws && p.ws.send({ type: 'error', msg });
  const isHost = room.hostId === pid;
  const hostOnline = (getP(room, room.hostId) || {}).connected;
  switch (m.action) {
    case 'deal':
      if (!isHost && hostOnline) return err('Only the host can deal.');
      if (g && g.phase === 'betting') return err('Hand in progress.');
      { const e = startHand(room); if (e) return err(e); }
      return;
    case 'see':
      if (!g || g.phase !== 'betting' || !g.order.includes(pid) || g.folded[pid] || g.seen[pid]) return;
      if (g.sideShow) return err('Wait for the side show to finish.');
      g.seen[pid] = true; addLog(room, `${p.name} saw their cards`); return;
    case 'chat': {
      const text = String(m.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200); if (!text) return;
      room.chat.push({ t: Date.now(), name: p.name, text }); if (room.chat.length > 60) room.chat.shift(); return;
    }
    case 'leave': return removePlayer(room, pid, null);
  }
  // Host controls
  if (['lock', 'unlock', 'newKey', 'kick', 'chips', 'settings', 'makeHost', 'forcePack'].includes(m.action)) {
    if (!isHost) return err('Host only.');
    const target = m.pid ? getP(room, m.pid) : null;
    switch (m.action) {
      case 'lock': room.locked = true; addLog(room, 'Room locked – no new players can join'); return;
      case 'unlock': room.locked = false; addLog(room, 'Room unlocked'); return;
      case 'newKey':
        keyIndex.delete(room.keyHash); room.key = genKey(); room.keyHash = keyHash(room.key); keyIndex.set(room.keyHash, room.id);
        addLog(room, 'Host generated a new room key (old key no longer works)'); return;
      case 'kick': if (!target || target.id === pid) return; removePlayer(room, target.id, 'You were removed by the host.'); if (target.ws) target.ws.close(); return;
      case 'chips': {
        if (!target) return; const amt = clampInt(m.amount, -target.chips, 10000000, 0); if (!amt) return;
        if (g && g.phase === 'betting' && g.order.includes(target.id)) return err('Adjust chips between hands.');
        target.chips += amt; target.buyIn += amt; addLog(room, `Host ${amt > 0 ? 'gave' : 'removed'} ${Math.abs(amt)} chips ${amt > 0 ? 'to' : 'from'} ${target.name}`); return;
      }
      case 'settings':
        if (g && g.phase === 'betting') return err('Change settings between hands.');
        room.settings = sanitizeSettings(m.settings, room.settings); addLog(room, 'Host updated table settings'); return;
      case 'makeHost': if (!target) return; room.hostId = target.id; addLog(room, `${target.name} is now host`); return;
      case 'forcePack': if (g && g.phase === 'betting') foldPlayer(room, g.sideShow ? g.sideShow.to : g.turnPid, `Host packed ${pname(room, g.sideShow ? g.sideShow.to : g.turnPid)}`); return;
    }
  }
  // Betting actions
  if (!g || g.phase !== 'betting') return err('No hand in progress.');
  if (m.action === 'sideShowReply') {
    if (!g.sideShow || g.sideShow.to !== pid) return;
    return resolveSideShow(room, !!m.accept);
  }
  if (g.sideShow) return err('Waiting for side show reply.');
  if (g.turnPid !== pid) return err("It's not your turn.");
  const base = chaal(g, pid);
  switch (m.action) {
    case 'pack': return foldPlayer(room, pid);
    case 'bet': {
      const raise = !!m.raise;
      if (raise && g.stake * 2 > room.settings.maxStake) return err('Stake limit reached – cannot raise.');
      const amt = raise ? base * 2 : base;
      if (p.chips < amt) return err('Not enough chips. Go All-In or Pack.');
      pay(room, g, pid, amt); if (raise) g.stake *= 2;
      addLog(room, `${p.name} ${g.seen[pid] ? 'chaal' : 'blind'} ${amt}${raise ? ' (raise)' : ''}`);
      return advance(room, pid);
    }
    case 'allIn': {
      if (p.chips <= 0) return err('No chips left.');
      const amt = Math.min(base, p.chips);
      pay(room, g, pid, amt);
      addLog(room, `${p.name} went ALL-IN (${amt})`);
      return advance(room, pid);
    }
    case 'show': {
      const act = activeIds(g);
      if (act.length !== 2) return err('Show is only allowed when 2 players remain.');
      if (p.chips <= 0) return err('Not enough chips for show.');
      const amt = Math.min(base, p.chips);
      pay(room, g, pid, amt);
      addLog(room, `${p.name} asked for show (${amt}${amt < base ? ', all-in' : ''})`);
      return settleShowdown(room, amt < base ? 'Show (All-In)' : 'Show', pid);
    }
    case 'sideShow': {
      const act = activeIds(g);
      const prev = stepBetting(g, pid, -1);
      if (act.length < 3) return err('Use Show when only 2 players remain.');
      if (!prev || prev === pid) return err('No eligible player for side show.');
      if (!g.seen[pid] || !g.seen[prev]) return err('Side show needs both you and the previous player to have seen cards.');
      if (p.chips < base) return err('Not enough chips.');
      pay(room, g, pid, base);
      g.sideShow = { from: pid, to: prev };
      addLog(room, `${p.name} chaal ${base} and asked ${pname(room, prev)} for a side show`);
      return armTimer(room);
    }
  }
}

/* ----------------------------- State view ----------------------------- */
function view(room, pid) {
  const g = room.game; const me = getP(room, pid);
  const players = room.players.map((p) => {
    const inHand = !!(g && g.order.includes(p.id));
    let cards = null, handName = null;
    if (inHand) {
      const own = p.id === pid && (g.seen[pid] || g.phase === 'ended');
      if (own || g.revealed.includes(p.id) || (g.privateSeen[pid] || []).includes(p.id)) { cards = g.hands[p.id]; handName = evaluate(cards).name; }
    }
    return {
      id: p.id, name: p.name, chips: p.chips, net: p.chips - p.buyIn, connected: p.connected, isHost: p.id === room.hostId,
      inHand, folded: inHand && !!g.folded[p.id], allIn: inHand && !!g.allIn[p.id], seen: inHand && !!g.seen[p.id], contributed: inHand ? g.contributed[p.id] || 0 : 0,
      isDealer: !!(g && g.dealerPid === p.id), isTurn: !!(g && g.phase === 'betting' && (g.sideShow ? g.sideShow.to : g.turnPid) === p.id),
      cards, handName,
    };
  });
  let game = null, actions = {};
  if (g) {
    game = { handNo: g.handNo, pot: g.pot, stake: g.stake, phase: g.phase, deadline: g.deadline, sideShow: g.sideShow, results: g.results, turnPid: g.turnPid };
    const inHand = g.order.includes(pid) && !g.folded[pid];
    if (g.phase === 'betting' && inHand) {
      if (!g.seen[pid] && !g.sideShow) actions.see = true;
      if (g.sideShow && g.sideShow.to === pid) actions.sideShowReply = true;
      if (!g.sideShow && g.turnPid === pid) {
        const base = chaal(g, pid), act = activeIds(g), prev = stepBetting(g, pid, -1);
        actions.pack = true;
        if (me.chips > 0 && me.chips < base) {
          actions.allIn = { amount: me.chips };
          if (act.length === 2) actions.show = { amount: me.chips, ok: true };
        } else {
          actions.bet = { amount: base, label: g.seen[pid] ? 'Chaal' : 'Blind', ok: me.chips >= base };
          if (g.stake * 2 <= room.settings.maxStake) actions.raise = { amount: base * 2, ok: me.chips >= base * 2 };
          if (act.length === 2) actions.show = { amount: base, ok: me.chips >= base };
          if (act.length >= 3 && prev && prev !== pid && g.seen[pid] && g.seen[prev]) actions.sideShow = { amount: base, with: pname(room, prev), ok: me.chips >= base };
        }
      }
    }
  }
  const isHost = room.hostId === pid;
  return {
    type: 'state', now: Date.now(), you: pid, isHost,
    room: { locked: room.locked, key: isHost ? room.key : null, settings: room.settings, hostOnline: !!(getP(room, room.hostId) || {}).connected, maxPlayers: MAX_PLAYERS },
    players, game, actions, log: room.log, chat: room.chat,
  };
}
function broadcast(room) { if (!rooms.has(room.id)) return; for (const p of room.players) if (p.ws && p.connected) p.ws.send(view(room, p.id)); }

/* ----------------------------- Messages ----------------------------- */
function onMessage(ws, m) {
  const now = Date.now();
  ws.rate = (ws.rate || []).filter((t) => now - t < 5000); ws.rate.push(now);
  if (ws.rate.length > 40) return ws.send({ type: 'error', msg: 'Slow down.' });

  if (m.type === 'create') {
    if (blocked(ws.ip)) return ws.send({ type: 'error', msg: 'Too many failed attempts. Try again in 15 minutes.' });
    if (!safeEq(m.hostPassword || '', HOST_PASSWORD)) { fail(ws.ip); return ws.send({ type: 'error', msg: 'Wrong host password.' }); }
    const name = cleanName(m.name); if (!name) return ws.send({ type: 'error', msg: 'Enter your name.' });
    if (rooms.size >= 20) return ws.send({ type: 'error', msg: 'Server room limit reached.' });
    const room = { id: rid(8), key: genKey(), players: [], log: [], chat: [], locked: false, settings: sanitizeSettings(m.settings), game: null, lastActive: now };
    room.keyHash = keyHash(room.key); keyIndex.set(room.keyHash, room.id); rooms.set(room.id, room);
    const p = addPlayer(room, name, ws); room.hostId = p.id;
    addLog(room, `${p.name} created the room`);
    attach(ws, room, p); return broadcast(room);
  }
  if (m.type === 'join') {
    if (blocked(ws.ip)) return ws.send({ type: 'error', msg: 'Too many failed attempts. Try again in 15 minutes.' });
    const room = rooms.get(keyIndex.get(keyHash(m.key)));
    if (!room) { fail(ws.ip); return ws.send({ type: 'error', msg: 'Invalid room key.' }); }
    const name = cleanName(m.name); if (!name) return ws.send({ type: 'error', msg: 'Enter your name.' });
    // Same name + seat currently offline => reclaim seat (e.g. switched device)
    const existing = room.players.find((p) => p.name.toLowerCase() === name.toLowerCase() && !p.connected);
    if (existing) { attach(ws, room, existing); addLog(room, `${existing.name} rejoined`); return broadcast(room); }
    if (room.locked) return ws.send({ type: 'error', msg: 'The room is locked by the host.' });
    if (room.players.length >= MAX_PLAYERS) return ws.send({ type: 'error', msg: 'Room is full.' });
    const p = addPlayer(room, name, ws); addLog(room, `${p.name} joined`);
    attach(ws, room, p); return broadcast(room);
  }
  if (m.type === 'resume') {
    const t = tokens.get(String(m.token || '')); const room = t && rooms.get(t.roomId); const p = room && getP(room, t.pid);
    if (!p) return ws.send({ type: 'resumeFailed' });
    attach(ws, room, p); addLog(room, `${p.name} reconnected`); return broadcast(room);
  }
  if (m.type === 'action') {
    const ctx = ws.ctx; const room = ctx && rooms.get(ctx.roomId); const p = room && getP(room, ctx.pid);
    if (!p || p.ws !== ws) return ws.send({ type: 'error', msg: 'Not in a room.' });
    room.lastActive = now;
    handleAction(room, p, m);
    if (m.action === 'leave') ws.send({ type: 'left' });
    return broadcast(room);
  }
}
function onDisconnect(ws) {
  const ctx = ws.ctx; const room = ctx && rooms.get(ctx.roomId); const p = room && getP(room, ctx.pid);
  if (!p || p.ws !== ws) return;
  p.connected = false; p.ws = null; addLog(room, `${p.name} disconnected`);
  broadcast(room);
}

if (require.main === module) server.listen(PORT, () => console.log(`Teen Patti running on http://localhost:${PORT}`));
module.exports = { evaluate, compareHands, server };
