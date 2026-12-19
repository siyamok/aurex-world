// AUREX'S WORLD - minimal chat server (no dependencies, Node 16+)
// Run: npm start  →  open http://localhost:3000

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MAX_LEN = 500;
const RATE_MS = 700; // minimum gap between messages from one user
const HISTORY_MAX = 20; // recent messages kept per user, for reports only
const REPORT_REASONS = ['spam', 'bot', 'harassment', 'underage', 'other'];
const REPORTS_FILE = path.join(__dirname, 'reports.jsonl');
const BLOCKED = ['replace-me-1', 'replace-me-2']; // put your own banned words here

const clients = new Map(); // id -> { name, res, mode, partner, last, history }
const lobby = new Set(); // ids in the group lobby
let waiting = null; // id waiting for a random partner

function send(id, event, data) {
  const c = clients.get(id);
  if (!c || !c.res) return;
  c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcastPresence() {
  for (const id of clients.keys()) send(id, 'presence', { online: clients.size });
}

function cleanText(text) {
  const t = String(text || '').trim().slice(0, MAX_LEN);
  if (!t) return null;
  const lower = t.toLowerCase();
  if (BLOCKED.some((w) => lower.includes(w))) return null;
  return t;
}

function leaveCurrent(id) {
  const c = clients.get(id);
  if (!c) return;
  lobby.delete(id);
  if (waiting === id) waiting = null;
  if (c.partner) {
    const p = clients.get(c.partner);
    if (p) {
      p.partner = null;
      send(c.partner, 'partner_left', {});
    }
    c.partner = null;
  }
}

function joinLobby(id) {
  const c = clients.get(id);
  leaveCurrent(id);
  c.mode = 'lobby';
  lobby.add(id);
  send(id, 'joined', { mode: 'lobby', count: lobby.size });
  for (const other of lobby) send(other, 'system', { text: `${c.name} joined the lobby` });
}

function joinRandom(id) {
  const c = clients.get(id);
  leaveCurrent(id);
  c.mode = 'random';
  if (waiting && waiting !== id && clients.has(waiting)) {
    const other = waiting;
    waiting = null;
    clients.get(id).partner = other;
    clients.get(other).partner = id;
    send(id, 'matched', { with: clients.get(other).name });
    send(other, 'matched', { with: c.name });
  } else {
    waiting = id;
    send(id, 'waiting', {});
  }
}

function handleEvents(req, res, url) {
  // Age confirmation is checked on the client; the server refuses without it.
  if (url.searchParams.get('age18') !== '1') {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: '18+ confirmation required' }));
  }

  const name =
    (url.searchParams.get('name') || '').replace(/[<>]/g, '').trim().slice(0, 20) || 'Guest';
  const mode = url.searchParams.get('mode') === 'random' ? 'random' : 'lobby';
  const id = crypto.randomUUID();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  clients.set(id, { name, res, mode: null, partner: null, last: 0, history: [] });
  send(id, 'hello', { id, name });

  if (mode === 'random') joinRandom(id);
  else joinLobby(id);
  broadcastPresence();

  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    const c = clients.get(id);
    if (c && c.mode === 'lobby') {
      lobby.delete(id);
      for (const other of lobby) send(other, 'system', { text: `${c.name} left the lobby` });
    }
    leaveCurrent(id);
    clients.delete(id);
    broadcastPresence();
  });
}

async function handlePost(req, res, url) {
  let body;
  try {
    body = await readBody(req);
  } catch {
    return json(res, 400, { error: 'bad json' });
  }
  const c = clients.get(body.id);
  if (!c) return json(res, 404, { error: 'unknown id' });

  if (url.pathname === '/api/send') {
    if (Date.now() - c.last < RATE_MS) return json(res, 429, { error: 'slow down' });
    const text = cleanText(body.text);
    if (!text) return json(res, 400, { error: 'empty or not allowed' });
    c.last = Date.now();
    const msg = { from: c.name, text, at: Date.now() };

    if (c.mode === 'lobby') {
      for (const id of lobby) send(id, 'message', id === body.id ? { ...msg, own: true } : msg);
    } else if (c.partner) {
      const p = clients.get(c.partner);
      remember(c, { ...msg, from: c.name });
      remember(p, { ...msg, from: c.name });
      send(body.id, 'message', { ...msg, own: true });
      send(c.partner, 'message', msg);
    } else {
      return json(res, 409, { error: 'no partner yet' });
    }
    return json(res, 200, { ok: true });
  }

  if (url.pathname === '/api/next') {
    if (c.mode !== 'random') return json(res, 400, { error: 'not in random mode' });
    c.history = [];
    joinRandom(body.id);
    return json(res, 200, { ok: true });
  }

  if (url.pathname === '/api/report') {
    const reason = REPORT_REASONS.includes(body.reason) ? body.reason : 'other';
    const record = {
      at: new Date().toISOString(),
      reporter: c.name,
      reason,
      mode: c.mode,
      history: c.history.slice(-HISTORY_MAX),
    };
    fs.appendFile(REPORTS_FILE, JSON.stringify(record) + '\n', () => {});
    c.history = [];
    if (c.mode === 'random') {
      leaveCurrent(body.id); // ends the chat for both sides
      joinRandom(body.id); // find someone new for the reporter
    }
    return json(res, 200, { ok: true });
  }

  json(res, 404, { error: 'not found' });
}

function remember(client, msg) {
  if (!client) return;
  client.history.push(msg);
  if (client.history.length > HISTORY_MAX) client.history.shift();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 10000) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(data || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/events') return handleEvents(req, res, url);
  if (req.method === 'POST' && url.pathname.startsWith('/api/')) return handlePost(req, res, url);

  if (req.method === 'GET' && url.pathname === '/') {
    const file = path.join(__dirname, 'index.html');
    return fs.readFile(file, (err, data) => {
      if (err) return json(res, 500, { error: 'index.html missing' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  }

  json(res, 404, { error: 'not found' });
});

server.listen(PORT, () => console.log(`AUREX'S WORLD running on http://localhost:${PORT}`));
