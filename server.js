// Mis libros: servidor sin dependencias (Node 18+). Codigo generico: sin secretos ni datos personales.
// Seguridad (mismo modelo que el diario de gratitud):
// - La usuaria fija su clave una vez con un enlace unico (SETUP_TOKEN). Solo se guarda un hash PBKDF2-SHA256 con sal y PEPPER.
// - Login -> cookie HttpOnly+Secure+SameSite=Strict; en el almacen solo el hash del id, caducidad deslizante de 30 dias.
// - El agente usa un Bearer token distinto; en env solo esta su hash SHA-256.
// - Fuerza bruta: 5 fallos por IP -> bloqueo de 15 min.
// - /api/* con Cache-Control: no-store; el service worker no cachea la API.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UP_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const AGENT_TOKEN_HASH = process.env.AGENT_TOKEN_HASH || '';
const SETUP_TOKEN = process.env.SETUP_TOKEN || '';
const PEPPER = process.env.PEPPER || '';
const PREFIX = process.env.KEY_PREFIX || 'libros';
// Para reutilizar la clave del diario de gratitud (mismo PEPPER), poner OWNER_KEY=users:owner
const OWNER_KEY = process.env.OWNER_KEY || `${PREFIX}-users:owner`;
const PORT = process.env.PORT || 3000;
const SESSION_TTL_S = 30 * 24 * 3600, MAX_FAILS = 5, LOCK_S = 15 * 60;
const MAX_COVER_BYTES = 400 * 1024;

async function redis(...cmd) {
  const r = await fetch(UP_URL, { method: 'POST', headers: { Authorization: `Bearer ${UP_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  if (!r.ok) throw new Error('store');
  const d = await r.json();
  if (d.error) throw new Error('store');
  return d.result;
}
const k = (ns, key) => `${PREFIX}-${ns}:${key}`;
const getJ = async (ns, key) => { const v = await redis('GET', k(ns, key)); return v == null ? null : JSON.parse(v); };
const setJ = (ns, key, val) => redis('SET', k(ns, key), JSON.stringify(val));
const del = (ns, key) => redis('DEL', k(ns, key));
async function listJ(ns) {
  const keys = (await redis('KEYS', k(ns, '*'))) || [];
  if (!keys.length) return [];
  const vals = await redis('MGET', ...keys);
  return vals.filter(Boolean).map((v) => JSON.parse(v));
}
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const nowS = () => Math.floor(Date.now() / 1000);
const nowIso = () => new Date().toISOString();
function pbkdf2(secret, salt) {
  return new Promise((res, rej) => crypto.pbkdf2(secret + PEPPER, salt, 210000, 32, 'sha256', (e, b) => e ? rej(e) : res(b.toString('hex'))));
}
function safeEq(a, b) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }

function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  res.writeHead(status, { 'Content-Type': isBuf ? 'application/octet-stream' : 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(isBuf ? body : JSON.stringify(body));
}
function readBody(req, limit = 2_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(new Error('bad')); } });
  });
}
const ipOf = (req, scope) => `${scope}:${(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim()}`;
async function gate(key) { const r = await getJ('fail', key); const n = nowS(); return r && r.locked_until > n ? r.locked_until - n : 0; }
async function fail(key) {
  const r = await getJ('fail', key); const f = (r?.fails || 0) + 1; const lock = f >= MAX_FAILS;
  await setJ('fail', key, { fails: lock ? 0 : f, locked_until: lock ? nowS() + LOCK_S : null });
  await redis('EXPIRE', k('fail', key), 3600);
  return lock ? LOCK_S : 0;
}
const cookieOf = (req, name) => { for (const p of (req.headers.cookie || '').split(';')) { const [a, ...b] = p.trim().split('='); if (a === name) return b.join('='); } return null; };
const originOk = (req) => { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch { return false; } };
const cookieHdr = (sid, age) => `sid=${sid}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;

async function newSession() {
  const sid = crypto.randomUUID() + crypto.randomUUID().replaceAll('-', '');
  const n = nowS();
  await setJ('sess', sha(sid), { expires_at: n + SESSION_TTL_S });
  await redis('EXPIRE', k('sess', sha(sid)), SESSION_TTL_S);
  return sid;
}
async function sessionOk(req) {
  const sid = cookieOf(req, 'sid');
  if (!sid || sid.length < 32 || sid.length > 128) return false;
  const h = sha(sid), row = await getJ('sess', h);
  if (!row) return false;
  const n = nowS();
  if (row.expires_at <= n) { await del('sess', h); return false; }
  if (row.expires_at - n < SESSION_TTL_S / 2) { await setJ('sess', h, { expires_at: n + SESSION_TTL_S }); await redis('EXPIRE', k('sess', h), SESSION_TTL_S); }
  return true;
}
async function authenticate(req) {
  if (await sessionOk(req)) return { who: 'session' };
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) {
    const key = ipOf(req, 'agent'); const wait = await gate(key);
    if (wait) return { err: [429, { error: 'locked' }, { 'Retry-After': String(wait) }] };
    const t = h.slice(7).trim();
    if (t.length >= 32 && t.length <= 128 && AGENT_TOKEN_HASH && safeEq(sha(t), AGENT_TOKEN_HASH)) return { who: 'agent' };
    const w = await fail(key);
    return { err: [401, { error: 'unauthorized' }, w ? { 'Retry-After': String(w) } : {}] };
  }
  return null;
}
const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const KINDS = ['nota', 'cita', 'idea'];

async function fetchCover(url) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error('cover_https');
  const r = await fetch(u, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error('cover_fetch');
  const type = (r.headers.get('content-type') || '').split(';')[0];
  if (!/^image\/(jpeg|png|webp)$/.test(type)) throw new Error('cover_type');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_COVER_BYTES) throw new Error('cover_big');
  return { type, b64: buf.toString('base64') };
}

async function api(req, res, p, q) {
  const m = req.method;
  const ownerRow = async () => { const v = await redis('GET', OWNER_KEY); return v ? JSON.parse(v) : null; };
  if (p === '/api/setup/status' && m === 'GET') return send(res, 200, { configured: !!(await ownerRow()) });
  if (p === '/api/setup' && m === 'POST') {
    if (!originOk(req)) return send(res, 403, { error: 'forbidden' });
    const key = ipOf(req, 'setup'); const wait = await gate(key);
    if (wait) return send(res, 429, { error: 'locked' }, { 'Retry-After': String(wait) });
    if (await ownerRow()) return send(res, 403, { error: 'already_configured' });
    const b = await readBody(req);
    if (!SETUP_TOKEN || b.setupToken !== SETUP_TOKEN) { await fail(key); return send(res, 403, { error: 'invalid_setup_link' }); }
    if (typeof b.secret !== 'string' || b.secret.length < 12 || b.secret.length > 64) return send(res, 400, { error: 'weak_secret' });
    const salt = crypto.randomBytes(16);
    await redis('SET', OWNER_KEY, JSON.stringify({ salt: salt.toString('base64'), hash: await pbkdf2(b.secret, salt), created_at: nowIso() }));
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookieHdr(await newSession(), SESSION_TTL_S) });
  }
  if (p === '/api/login' && m === 'POST') {
    if (!originOk(req)) return send(res, 403, { error: 'forbidden' });
    const key = ipOf(req, 'login'); const wait = await gate(key);
    if (wait) return send(res, 429, { error: 'locked', retry_after: wait }, { 'Retry-After': String(wait) });
    const b = await readBody(req); const u = await ownerRow();
    const ok = u && typeof b.secret === 'string' && b.secret.length <= 64 && safeEq(await pbkdf2(b.secret, Buffer.from(u.salt, 'base64')), u.hash);
    if (!ok) { const w = await fail(key); return send(res, 401, { error: 'invalid' }, w ? { 'Retry-After': String(w) } : {}); }
    await del('fail', key);
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookieHdr(await newSession(), SESSION_TTL_S) });
  }
  if (p === '/api/logout' && m === 'POST') {
    const sid = cookieOf(req, 'sid'); if (sid) await del('sess', sha(sid));
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookieHdr('', 0) });
  }
  const auth = await authenticate(req);
  if (auth?.err) return send(res, ...auth.err);
  if (!auth) return send(res, 401, { error: 'unauthorized' });
  const write = m !== 'GET';
  if (write && !originOk(req)) return send(res, 403, { error: 'forbidden' });

  if (p === '/api/session') return send(res, 200, { authenticated: true, via: auth.who });

  // ---- libros ----
  if (p === '/api/books' && m === 'GET') {
    const books = (await listJ('book')).map(({ cover, ...b }) => ({ ...b, has_cover: !!cover }));
    books.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    return send(res, 200, { books });
  }
  if (p === '/api/books' && m === 'POST') {
    const b = await readBody(req, 1_500_000);
    const title = clean(b.title, 200), author = clean(b.author, 200);
    if (!title) return send(res, 400, { error: 'bad_request' });
    let cover = null;
    if (auth.who === 'agent' && b.cover_url) { try { cover = await fetchCover(b.cover_url); } catch (e) { return send(res, 400, { error: e.message }); } }
    const id = crypto.randomUUID();
    await setJ('book', id, { id, title, author, cover, created_at: nowIso() });
    return send(res, 201, { ok: true, id });
  }
  let mm;
  if ((mm = p.match(/^\/api\/books\/([0-9a-f-]{36})\/cover$/)) && m === 'GET') {
    const b = await getJ('book', mm[1]);
    if (!b?.cover) return send(res, 404, { error: 'not_found' });
    res.writeHead(200, { 'Content-Type': b.cover.type, 'Cache-Control': 'private, max-age=86400' });
    return res.end(Buffer.from(b.cover.b64, 'base64'));
  }
  if ((mm = p.match(/^\/api\/books\/([0-9a-f-]{36})$/))) {
    const b = await getJ('book', mm[1]);
    if (!b) return send(res, 404, { error: 'not_found' });
    if (m === 'PUT') {
      const body = await readBody(req, 1_500_000);
      if (typeof body.title === 'string' && body.title.trim()) b.title = clean(body.title, 200);
      if (typeof body.author === 'string') b.author = clean(body.author, 200);
      if (auth.who === 'agent' && body.cover_url) { try { b.cover = await fetchCover(body.cover_url); } catch (e) { return send(res, 400, { error: e.message }); } }
      await setJ('book', b.id, b); return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      for (const n of await listJ('note')) if (n.book_id === b.id) await del('note', n.id);
      await del('book', b.id); return send(res, 200, { ok: true });
    }
  }
  // ---- anotaciones ----
  if (p === '/api/notes' && m === 'GET') {
    let notes = await listJ('note');
    if (q.get('book_id')) notes = notes.filter((n) => n.book_id === q.get('book_id'));
    notes.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    return send(res, 200, { notes });
  }
  if (p === '/api/notes' && m === 'POST') {
    const b = await readBody(req);
    const text = clean(b.text, 8000);
    if (!text || !/^[0-9a-f-]{36}$/.test(b.book_id || '') || !(await getJ('book', b.book_id))) return send(res, 400, { error: 'bad_request' });
    const id = crypto.randomUUID(), t = nowIso();
    await setJ('note', id, { id, book_id: b.book_id, text, title: clean(b.title, 120), info: clean(b.info, 200), kind: KINDS.includes(b.kind) ? b.kind : 'nota', page: clean(b.page, 30), source: auth.who === 'agent' ? 'agent' : 'app', created_at: t, updated_at: t });
    return send(res, 201, { ok: true, id });
  }
  if ((mm = p.match(/^\/api\/notes\/([0-9a-f-]{36})$/))) {
    const n = await getJ('note', mm[1]);
    if (!n) return send(res, 404, { error: 'not_found' });
    if (m === 'PUT') {
      const b = await readBody(req); const text = clean(b.text, 8000);
      if (!text) return send(res, 400, { error: 'bad_request' });
      Object.assign(n, { text, title: typeof b.title === 'string' ? clean(b.title, 120) : (n.title || ''), info: typeof b.info === 'string' ? clean(b.info, 200) : (n.info || ''), kind: KINDS.includes(b.kind) ? b.kind : n.kind, page: typeof b.page === 'string' ? clean(b.page, 30) : n.page, updated_at: nowIso() });
      await setJ('note', n.id, n); return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') { await del('note', n.id); return send(res, 200, { ok: true }); }
  }
  return send(res, 404, { error: 'not_found' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const PUB = path.join(__dirname, 'public');
const SEC = { 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' };

http.createServer(async (req, res) => {
  for (const [a, b] of Object.entries(SEC)) res.setHeader(a, b);
  const url = new URL(req.url, 'http://x'); const p = url.pathname;
  try {
    if (p === '/healthz') return send(res, 200, { ok: true });
    if (p.startsWith('/api/')) return await api(req, res, p, url.searchParams);
    const rel = p === '/' ? 'index.html' : p.slice(1);
    const file = path.join(PUB, rel);
    if (!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('No encontrado'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': ['.js', '.html', '.css', '.webmanifest'].includes(path.extname(file)) ? 'no-cache' : 'public, max-age=86400' });
    fs.createReadStream(file).pipe(res);
  } catch (e) { if (!res.headersSent) send(res, 500, { error: 'server' }); }
}).listen(PORT, () => console.log('listo', PORT));
