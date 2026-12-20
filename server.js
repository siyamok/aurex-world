// AUREX'S WORLD - minimal chat server (no dependencies, Node 16+)
// Run: npm start  →  open http://localhost:3000

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MAX_LEN = 500;
const RATE_MS = 700; // minimum gap between messages from one user
const REACT_MS = 400; // minimum gap between reactions from one user
const HISTORY_MAX = 20; // recent messages kept per user, for reports only
const MSG_CACHE = 1000; // recent messages kept in memory (for replies and reactions)
const MEDIA_MAX = 300; // number of recent photos/videos kept
const MEDIA_TOTAL_MAX = 1024 * 1024 * 1024; // 1 GB of uploads kept on disk in total
const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // photos are compressed in the browser first
const MAX_FILE_BYTES = 400 * 1024 * 1024; // videos (and any file) up to 400 MB
const REPORT_REASONS = ['spam', 'bot', 'harassment', 'underage', 'other'];
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];
const REPORTS_FILE = path.join(__dirname, 'reports.jsonl');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const BLOCKED = ['replace-me-1', 'replace-me-2']; // put your own banned words here

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const clients = new Map(); // id -> { name, res, mode, partner, last, lastReact, history }
const lobby = new Set(); // ids in the group lobby
const messages = new Map(); // msgId -> { id, from, text, at, replyTo, audience, reactions, media }
const media = new Map(); // mediaId -> { mime, file, size }
let mediaBytes = 0;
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

function countsOf(m) {
  const out = {};
  for (const [emoji, set] of Object.entries(m.reactions)) {
    if (set.size) out[emoji] = set.size;
  }
  return out;
}

function previewOf(m) {
  if (m.text) return m.text;
  if (m.media) return m.media.kind === 'image' ? '📷 Photo' : '🎬 Video';
  return '';
}

function rememberMessage(msg) {
  messages.set(msg.id, msg);
  if (messages.size > MSG_CACHE) messages.delete(messages.keys().next().value);
}

function registerMedia(id, mime, file, size) {
  media.set(id, { mime, file, size });
  mediaBytes += size;
  // Drop the oldest files when the disk budget or the count is exceeded.
  while ((mediaBytes > MEDIA_TOTAL_MAX || media.size > MEDIA_MAX) && media.size > 1) {
    const [oldId, old] = media.entries().next().value;
    media.delete(oldId);
    mediaBytes -= old.size;
    fs.unlink(old.file, () => {});
  }
}

function remember(client, entry) {
  if (!client) return;
  client.history.push(entry);
  if (client.history.length > HISTORY_MAX) client.history.shift();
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
  clients.set(id, { name, res, mode: null, partner: null, last: 0, lastReact: 0, history: [] });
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

// "brainstorm" in a message → 200 automatic reactions, spread over ~4 seconds.
function autoReact(msg) {
  const TOTAL = 200;
  const PER_TICK = 5;
  let n = 0;
  const timer = setInterval(() => {
    for (let i = 0; i < PER_TICK && n < TOTAL; i++, n++) {
      const emoji = REACTIONS[Math.floor(Math.random() * REACTIONS.length)];
      if (!msg.reactions[emoji]) msg.reactions[emoji] = new Set();
      msg.reactions[emoji].add(`auto-${n}`);
    }
    const counts = countsOf(msg);
    for (const id of msg.audience) send(id, 'reaction', { msgId: msg.id, counts });
    if (n >= TOTAL) clearInterval(timer);
  }, 100);
}

function audienceFor(c, id) {
  if (c.mode === 'lobby') return [...lobby];
  if (c.partner) return [id, c.partner];
  return null;
}

// Build, store and deliver one message (text and/or media) to its audience.
function publish(c, id, { text, media: mediaInfo, replyToId, audience }) {
  let replyTo = null;
  const target = replyToId ? messages.get(replyToId) : null;
  // Quote a reply only if the replied message was visible to this user.
  if (target && target.audience.includes(id)) {
    replyTo = { from: target.from, text: previewOf(target).slice(0, 120) };
  }

  const msg = {
    id: crypto.randomUUID(),
    from: c.name,
    text: text || '',
    at: Date.now(),
    replyTo,
    audience,
    reactions: {},
    media: mediaInfo || null,
  };
  rememberMessage(msg);

  const payload = {
    id: msg.id,
    from: msg.from,
    text: msg.text,
    at: msg.at,
    replyTo: msg.replyTo,
    media: msg.media,
    reactions: countsOf(msg),
  };
  for (const other of audience) {
    send(other, 'message', other === id ? { ...payload, own: true } : payload);
  }
  if (c.mode === 'random') {
    const entry = { from: c.name, text: previewOf(msg), at: msg.at };
    remember(c, entry);
    remember(clients.get(c.partner), entry);
  }
  if (/brainstorm/i.test(msg.text)) autoReact(msg);
  return msg;
}

// Raw binary upload (video, or any photo that is not compressed). Streams to disk,
// so a 400 MB file never sits in memory.
function handleUploadFile(req, res, url) {
  const id = url.searchParams.get('id');
  const c = clients.get(id);
  if (!c) return json(res, 404, { error: 'unknown id' });
  if (Date.now() - c.last < RATE_MS) return json(res, 429, { error: 'slow down' });

  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!/^(image|video)\/[a-z0-9.+-]+$/.test(ct)) {
    return json(res, 415, { error: 'photo or video only' });
  }
  const kind = ct.startsWith('video/') ? 'video' : 'image';

  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_FILE_BYTES) {
    res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
    return res.end(JSON.stringify({ error: 'file too big (max 400 MB)' }), () => req.destroy());
  }

  const audience = audienceFor(c, id);
  if (!audience) return json(res, 409, { error: 'no partner yet' });
  c.last = Date.now();

  const text = cleanText(url.searchParams.get('text')) || '';
  const replyToId = url.searchParams.get('replyTo');
  const mediaId = crypto.randomUUID();
  const file = path.join(UPLOAD_DIR, mediaId);
  const out = fs.createWriteStream(file);
  let size = 0;
  let aborted = false;
  let done = false;

  const fail = (code, error) => {
    if (aborted) return;
    aborted = true;
    out.destroy();
    fs.unlink(file, () => {});
    res.writeHead(code, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ error }), () => req.destroy());
  };

  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_FILE_BYTES) {
      req.unpipe(out);
      fail(413, 'file too big (max 400 MB)');
    }
  });
  req.on('close', () => {
    // Client went away mid-upload: throw away the partial file.
    if (!req.complete && !done && !aborted) {
      aborted = true;
      out.destroy();
      fs.unlink(file, () => {});
    }
  });
  out.on('error', () => fail(500, 'could not save the file'));
  out.on('finish', () => {
    if (aborted) return;
    done = true;
    registerMedia(mediaId, ct, file, size);
    const msg = publish(c, id, {
      text,
      media: { kind, url: `/media/${mediaId}` },
      replyToId,
      audience,
    });
    json(res, 200, { ok: true, id: msg.id });
  });
  req.pipe(out);
}

async function handlePost(req, res, url) {
  let body;
  try {
    const limit = url.pathname === '/api/upload' ? 3000000 : 10000;
    body = await readBody(req, limit);
  } catch {
    return json(res, 400, { error: 'bad request' });
  }
  const c = clients.get(body.id);
  if (!c) return json(res, 404, { error: 'unknown id' });

  if (url.pathname === '/api/send') {
    if (Date.now() - c.last < RATE_MS) return json(res, 429, { error: 'slow down' });
    const text = cleanText(body.text);
    if (!text) return json(res, 400, { error: 'empty or not allowed' });
    const audience = audienceFor(c, body.id);
    if (!audience) return json(res, 409, { error: 'no partner yet' });
    c.last = Date.now();
    const msg = publish(c, body.id, { text, replyToId: body.replyTo, audience });
    return json(res, 200, { ok: true, id: msg.id });
  }

  // Compressed photo sent as a data URL (small).
  if (url.pathname === '/api/upload') {
    if (Date.now() - c.last < RATE_MS) return json(res, 429, { error: 'slow down' });
    const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(body.dataUrl || '');
    if (!m) return json(res, 400, { error: 'photo only' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > MAX_IMAGE_BYTES) return json(res, 413, { error: 'photo too big' });
    const audience = audienceFor(c, body.id);
    if (!audience) return json(res, 409, { error: 'no partner yet' });
    c.last = Date.now();

    const mediaId = crypto.randomUUID();
    const file = path.join(UPLOAD_DIR, mediaId);
    fs.writeFileSync(file, buf);
    registerMedia(mediaId, m[1].toLowerCase(), file, buf.length);

    const msg = publish(c, body.id, {
      text: cleanText(body.text) || '',
      media: { kind: 'image', url: `/media/${mediaId}` },
      replyToId: body.replyTo,
      audience,
    });
    return json(res, 200, { ok: true, id: msg.id });
  }

  if (url.pathname === '/api/react') {
    const m = messages.get(body.msgId);
    if (!m || !m.audience.includes(body.id)) return json(res, 404, { error: 'not found' });
    if (!REACTIONS.includes(body.emoji)) return json(res, 400, { error: 'bad emoji' });
    if (Date.now() - c.lastReact < REACT_MS) return json(res, 429, { error: 'slow down' });
    c.lastReact = Date.now();

    if (!m.reactions[body.emoji]) m.reactions[body.emoji] = new Set();
    const set = m.reactions[body.emoji];
    if (set.has(body.id)) set.delete(body.id); // tap again to remove your reaction
    else set.add(body.id);

    const counts = countsOf(m);
    for (const id of m.audience) send(id, 'reaction', { msgId: m.id, counts });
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

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > limit) req.destroy();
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

// Serves uploaded files, with Range support so videos can seek and stream.
function serveMedia(req, res, id) {
  const item = media.get(id);
  if (!item) return json(res, 404, { error: 'media expired' });

  const headers = {
    'Content-Type': item.mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  };
  let start = 0;
  let end = item.size - 1;
  let status = 200;
  const m = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
  if (m && (m[1] || m[2])) {
    if (m[1] === '') {
      start = Math.max(0, item.size - Number(m[2])); // last N bytes
    } else {
      start = Number(m[1]);
      if (m[2]) end = Math.min(Number(m[2]), item.size - 1);
    }
    if (start > end || start >= item.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${item.size}` });
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${item.size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  fs.createReadStream(item.file, { start, end }).pipe(res);
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/events') return handleEvents(req, res, url);
  if (req.method === 'POST' && url.pathname === '/api/upload-file') {
    return handleUploadFile(req, res, url);
  }
  if (req.method === 'POST' && url.pathname.startsWith('/api/')) return handlePost(req, res, url);

  if (req.method === 'GET' && url.pathname.startsWith('/media/')) {
    return serveMedia(req, res, url.pathname.slice('/media/'.length));
  }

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

// Large uploads on slow mobile networks can take minutes; don't cut them off.
server.requestTimeout = 0;

server.listen(PORT, () => console.log(`AUREX'S WORLD running on http://localhost:${PORT}`));
