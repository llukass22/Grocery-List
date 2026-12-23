'use strict';
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.join(__dirname, 'dist');
const types = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json'};
const fail = (status, message) => Object.assign(new Error(message), {status});
const digest = value => crypto.createHash('sha256').update(value).digest();

function createServer(store, env = process.env) {
  if (!env.SHARED_PASSWORD || env.SHARED_PASSWORD.length < 12) throw new Error('SHARED_PASSWORD must be at least 12 characters.');
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters.');
  const demoPassword = env.DEMO_PASSWORD || 'password';
  if (demoPassword === env.SHARED_PASSWORD) throw new Error('DEMO_PASSWORD must differ from SHARED_PASSWORD.');
  const origin = new URL(env.APP_ORIGIN).origin;
  const allowedOrigins = new Set([origin]);
  for (const value of (env.APP_ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean)) {
    const address = new URL(value);
    if (!['http:', 'https:'].includes(address.protocol) || (env.NODE_ENV === 'production' && address.protocol !== 'https:')) throw new Error('Allowed app origins must use HTTP locally or HTTPS in production.');
    allowedOrigins.add(address.origin);
  }
  const secure = new URL(origin).protocol === 'https:';
  if (env.NODE_ENV === 'production' && !secure) throw new Error('APP_ORIGIN must use HTTPS in production.');
  const sessionKey = crypto.createHmac('sha256', env.SESSION_SECRET).update(env.SHARED_PASSWORD).digest();
  const demoSessionKey = crypto.createHmac('sha256', sessionKey).update(demoPassword).digest();
  const sign = value => crypto.createHmac('sha256', value.startsWith('demo-') ? demoSessionKey : sessionKey).update(value).digest('hex');
  // Keep the cookie across browser restarts and renew it whenever the app is used.
  // The signed session itself has no time limit.
  const cookieMaxAge = 365 * 24 * 60 * 60;
  const cookie = (value, maxAge = cookieMaxAge) => `basket_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  const newSession = (list = 'household') => `${list === 'demo' ? 'demo' : 'persistent'}-${crypto.randomBytes(32).toString('hex')}`;
  function readSession(req) {
    const token = /(?:^|;\s*)basket_session=([^;]*)/.exec(req.headers.cookie || '')?.[1] || '';
    const match = /^((?:persistent|demo)-[a-f0-9]{64}|\d+)\.([a-f0-9]{64})$/.exec(token);
    if (!match) return null;
    const [, value, signature] = match;
    // Upgrade still-valid sessions issued before persistent sign-in was added.
    if (/^\d+$/.test(value) && (!Number.isSafeInteger(Number(value)) || Number(value) <= Date.now())) return null;
    if (!crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(value), 'hex'))) return null;
    return {value, list: value.startsWith('demo-') ? 'demo' : 'household'};
  }
  let loginWindow = 0, loginAttempts = 0;
  async function body(req) {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) throw fail(415, 'Expected JSON.');
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 65536) throw fail(413, 'Request is too large.');
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw fail(400, 'Invalid JSON.'); }
  }
  function validItem(item) {
    return item && typeof item.id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(item.id) && typeof item.name === 'string' && item.name.trim().length >= 1 && item.name.trim().length <= 120 && Number.isInteger(item.quantity) && item.quantity >= 1 && item.quantity <= 10 && typeof item.done === 'boolean';
  }
  return http.createServer(async (req, res) => {
    const json = (status, value) => { res.writeHead(status, {'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store'}); res.end(JSON.stringify(value)); };
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    try {
      const pathname = new URL(req.url, origin).pathname;
      if (pathname.startsWith('/api/')) {
        if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method)) throw fail(405, 'Method not allowed.');
        if (req.method !== 'GET' && !allowedOrigins.has(req.headers.origin)) throw fail(403, 'This address is not enabled for the shared list. Open the configured app address.');
        if (pathname === '/api/session' && req.method === 'DELETE') {
          res.setHeader('Set-Cookie', cookie('', 0));
          return json(200, {authenticated: false, expiresAt: null, list: null});
        }
        const session = readSession(req);
        if (session) {
          const value = /^\d+$/.test(session.value) ? newSession() : session.value;
          res.setHeader('Set-Cookie', cookie(`${value}.${sign(value)}`));
        }
        if (pathname === '/api/session' && req.method === 'GET') {
          return json(200, {authenticated: Boolean(session), expiresAt: null, list: session?.list || null});
        }
        if (pathname === '/api/session' && req.method === 'POST') {
          const data = await body(req);
          const password = typeof data?.password === 'string' ? digest(data.password) : null;
          const isDemo = password && crypto.timingSafeEqual(password, digest(demoPassword));
          if (!isDemo) {
            if (Date.now() - loginWindow > 60000) { loginWindow = Date.now(); loginAttempts = 0; }
            if (++loginAttempts > 30) throw fail(429, 'Too many login attempts. Try again in a minute.');
            if (!password || !crypto.timingSafeEqual(password, digest(env.SHARED_PASSWORD))) throw fail(401, 'Incorrect password.');
          }
          const list = isDemo ? 'demo' : 'household';
          const value = newSession(list);
          res.setHeader('Set-Cookie', cookie(`${value}.${sign(value)}`));
          return json(200, {authenticated: true, expiresAt: null, list});
        }
        if (!session) throw fail(401, 'Unlock the shared list first.');
        // A tab displaying a previous list must refresh before operating on a new session.
        if (req.headers['x-basket-list'] && req.headers['x-basket-list'] !== session.list) throw fail(401, 'Your session changed. Reopen the list.');
        const listId = session.list === 'demo' ? 2 : 1;
        if (pathname === '/api/items' && req.method === 'GET') return json(200, {items: await store.read(listId)});
        if (pathname === '/api/items' && req.method === 'POST') {
          const data = await body(req);
          if (!Array.isArray(data?.items) || !data.items.length || data.items.length > 100 || !data.items.every(validItem)) throw fail(400, 'Supply 1–100 valid items with quantities from 1–10.');
          return json(200, {items: await store.add(data.items.map(item => ({id:item.id, name:item.name.trim(), quantity:item.quantity, done:item.done})), listId)});
        }
        if (pathname === '/api/items' && req.method === 'DELETE') return json(200, {items: await store.clear(listId)});
        const match = /^\/api\/items\/([A-Za-z0-9-]{1,64})$/.exec(pathname);
        if (match && req.method === 'PATCH') {
          const changes = await body(req);
          if (!changes || Array.isArray(changes) || !Object.keys(changes).length || Object.keys(changes).some(key => !['quantity','done'].includes(key)) || ('quantity' in changes && (!Number.isInteger(changes.quantity) || changes.quantity < 1 || changes.quantity > 10)) || ('done' in changes && typeof changes.done !== 'boolean')) throw fail(400, 'Invalid item changes.');
          return json(200, {items: await store.update(match[1], changes, listId)});
        }
        if (match && req.method === 'DELETE') return json(200, {items: await store.remove(match[1], listId)});
        throw fail(404, 'API route not found.');
      }
      if (!['GET', 'HEAD'].includes(req.method)) throw fail(405, 'Method not allowed.');
      // Only public assets are served; credentials and server files stay private.
      const file = pathname === '/' ? 'index.html' : pathname.slice(1);
      if (!['index.html','app.js','styles.css','favicon.svg','manifest.webmanifest','sw.js','icon-192.png','icon-512.png','apple-touch-icon.png'].includes(file)) throw fail(404, 'Not found.');
      let data = await fs.readFile(path.join(root, file));
      if (file === 'index.html') {
        const escapedPassword = demoPassword.replace(/[&<>]/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[character]));
        data = data.toString('utf8').replace('<code id="demo-password">password</code>', () => `<code id="demo-password">${escapedPassword}</code>`);
      }
      res.writeHead(200, {'Content-Type':types[path.extname(file)], 'Cache-Control':'no-cache'});
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (error) {
      if (!error.status) console.error('Basket request failed:', error.code || error.name);
      json(error.status || 503, {error: error.status ? error.message : 'Shared list is unavailable. Please try again.'});
    }
  });
}
module.exports = {createServer};
