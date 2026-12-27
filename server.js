'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Game, GameError } = require('./game');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

// ---------- static files ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

// ---------- rooms ----------
const rooms = new Map(); // code -> { game, sockets: Map(playerId -> ws), tokens: Map(token -> playerId), cleanup }

function getRoom(code) {
  let room = rooms.get(code);
  if (!room) {
    room = { sockets: new Map(), tokens: new Map(), cleanup: null };
    room.game = new Game(code, () => broadcast(room));
    rooms.set(code, room);
  }
  if (room.cleanup) { clearTimeout(room.cleanup); room.cleanup = null; }
  return room;
}

function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }

function broadcast(room) {
  for (const [pid, ws] of room.sockets) send(ws, { t: 'state', state: room.game.view(pid) });
}

function relay(room, fromId, msg) {
  const data = JSON.stringify(msg);
  for (const [pid, ws] of room.sockets) if (pid !== fromId && ws.readyState === 1) ws.send(data);
}

const wss = new WebSocketServer({ server, maxPayload: 4096 });

wss.on('connection', (ws) => {
  let room = null;
  let pid = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.t === 'join') {
      if (room) return;
      const code = String(msg.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      const name = String(msg.name || '').trim().slice(0, 16) || 'Player';
      if (code.length < 3) return send(ws, { t: 'error', msg: 'Room code must be 3-6 letters/numbers' });
      const r = getRoom(code);
      let id = msg.token && r.tokens.get(msg.token);
      let token = msg.token;
      try {
        if (id && r.game.player(id)) {
          const old = r.sockets.get(id);
          if (old && old !== ws) old.close(4000, 'Opened in another tab');
          r.game.setConnected(id, true);
        } else {
          id = crypto.randomBytes(4).toString('hex');
          token = crypto.randomUUID();
          r.game.addPlayer(id, name);
          r.tokens.set(token, id);
        }
      } catch (e) {
        if (!r.sockets.size && !r.game.players.length) rooms.delete(code);
        return send(ws, { t: 'error', msg: e.message });
      }
      room = r; pid = id;
      room.sockets.set(pid, ws);
      send(ws, { t: 'joined', id: pid, token, room: code });
      broadcast(room);
      return;
    }

    if (!room) return;

    if (msg.t === 'cursor') {
      // Relay only; positions are in the shared (canonical) table frame.
      const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : null);
      let hover = null;
      if (msg.hover && typeof msg.hover === 'object') {
        hover = { owner: String(msg.hover.owner || '').slice(0, 16), slot: Number(msg.hover.slot) | 0 };
      } else if (msg.hover === 'deck' || msg.hover === 'discard') hover = msg.hover;
      relay(room, pid, { t: 'cursor', id: pid, x: num(msg.x), y: num(msg.y), hover });
      return;
    }

    if (msg.t === 'leave') {
      // Back to the main menu: give up the seat for good.
      const r = room, id = pid;
      r.sockets.delete(id);
      for (const [tok, tid] of r.tokens) if (tid === id) r.tokens.delete(tok);
      room = null; pid = null;
      r.game.act(id, 'leave');
      relay(r, id, { t: 'cursor', id, x: null, y: null, hover: null });
      send(ws, { t: 'left' });
      if (!r.sockets.size) r.cleanup = setTimeout(() => { r.game.clearTimers(); rooms.delete(r.game.code); }, 10 * 60 * 1000);
      return;
    }

    if (msg.t === 'act') {
      try {
        room.game.act(pid, String(msg.a), msg.args || {});
      } catch (e) {
        if (!(e instanceof GameError)) console.error(e);
        send(ws, { t: 'error', msg: e instanceof GameError ? e.message : 'Server error' });
      }
    }
  });

  ws.on('close', () => {
    if (!room || room.sockets.get(pid) !== ws) return;
    room.sockets.delete(pid);
    room.game.setConnected(pid, false);
    relay(room, pid, { t: 'cursor', id: pid, x: null, y: null, hover: null });
    broadcast(room);
    if (!room.sockets.size) {
      const r = room;
      r.cleanup = setTimeout(() => { r.game.clearTimers(); rooms.delete(r.game.code); }, 10 * 60 * 1000);
    }
  });
});

server.listen(PORT, () => console.log(`Castor running on http://localhost:${PORT}`));
