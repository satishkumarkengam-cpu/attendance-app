// Cloud side of the attendance app (runs as a Netlify Function).
//
// The billing PC uploads punches + photos here (protected by SYNC_KEY).
// The manager website reads them (protected by MANAGER_PASSWORD).
// Nothing here can create a punch on its own: punching only happens on the billing PC.
//
// Storage (Netlify Blobs, store "attendance"):
//   meta                    { business, employees: [{id,name,active}], last_sync }
//   day/YYYY-MM-DD          { "<punchKey>": { key, employee_id, name, punch_in, punch_out, photo_in, photo_out, edited } }
//   photo/<install>/<YYYY-MM>/<id>-in.jpg (and -out, and -t thumbnails)   binary JPEG
//   ratelimit/<ip>          { fails, until }

import crypto from 'node:crypto';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PHOTO_RE = /^[a-f0-9]{8,32}\/\d{4}-\d{2}\/\d+-(in|out)(-t)?\.jpg$/;
const SESSION_HOURS = 12;
const MAX_RANGE_DAYS = 93;

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function daysBetween(from, to) {
  const out = [];
  const d = new Date(from + 'T00:00:00Z'), end = new Date(to + 'T00:00:00Z');
  while (d <= end && out.length <= MAX_RANGE_DAYS) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}

export function createHandler({ getStore, env }) {
  const store = () => getStore({ name: 'attendance', consistency: 'strong' });
  const SYNC_KEY = () => env('SYNC_KEY') || '';
  const MANAGER_PASSWORD = () => env('MANAGER_PASSWORD') || '';
  // Session tokens are signed with both secrets: changing either logs everyone out.
  const secret = () => `${SYNC_KEY()}|${MANAGER_PASSWORD()}`;

  function makeToken() {
    const payload = Buffer.from(JSON.stringify({ exp: Date.now() + SESSION_HOURS * 3600e3 })).toString('base64url');
    const sig = crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }
  function validToken(req) {
    const m = /(?:^|;\s*)session=([^;]+)/.exec(req.headers.get('cookie') || '');
    if (!m || !MANAGER_PASSWORD()) return false;
    const [payload, sig] = m[1].split('.');
    if (!payload || !sig) return false;
    const expect = crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
    if (!safeEqual(sig, expect)) return false;
    try { return JSON.parse(Buffer.from(payload, 'base64url').toString()).exp > Date.now(); } catch { return false; }
  }
  function syncAuthorized(req) {
    const key = SYNC_KEY();
    const got = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    return key.length >= 16 && safeEqual(got, key);
  }

  // ----- Manager login (10 wrong tries from one address -> locked 15 minutes) -----
  async function login(req, ip) {
    if (!MANAGER_PASSWORD()) return json({ error: 'MANAGER_PASSWORD is not set in Netlify yet.' }, 500);
    const s = store();
    const rlKey = `ratelimit/${String(ip || 'unknown').replace(/[^a-zA-Z0-9.:_-]/g, '')}`;
    const rl = (await s.get(rlKey, { type: 'json' })) || { fails: 0, until: 0 };
    if (rl.until > Date.now()) return json({ error: `Too many wrong passwords. Try again in ${Math.ceil((rl.until - Date.now()) / 60000)} minutes.` }, 429);
    const body = await req.json().catch(() => ({}));
    if (!safeEqual(body.password || '', MANAGER_PASSWORD())) {
      rl.fails++;
      if (rl.fails >= 10) { rl.until = Date.now() + 15 * 60000; rl.fails = 0; }
      await s.setJSON(rlKey, rl);
      return json({ error: 'Wrong password' }, 401);
    }
    if (rl.fails) await s.delete(rlKey);
    return json({ ok: true }, 200, {
      'Set-Cookie': `session=${makeToken()}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}`,
    });
  }

  // ----- Manager data: employees + punches for a date range -----
  async function data(url) {
    const from = url.searchParams.get('from'), to = url.searchParams.get('to');
    if (!DAY_RE.test(from || '') || !DAY_RE.test(to || '') || from > to) return json({ error: 'Bad date range' }, 400);
    const days = daysBetween(from, to);
    if (days.length > MAX_RANGE_DAYS) return json({ error: `Choose at most ${MAX_RANGE_DAYS} days` }, 400);
    const s = store();
    const [meta, ...dayObjs] = await Promise.all([s.get('meta', { type: 'json' }), ...days.map((d) => s.get(`day/${d}`, { type: 'json' }))]);
    const punches = dayObjs.flatMap((o, i) => Object.values(o || {}).map((p) => ({ ...p, day: days[i] })));
    punches.sort((a, b) => (a.punch_in < b.punch_in ? 1 : -1));
    return json({ business: meta?.business || 'Attendance', employees: meta?.employees || [], last_sync: meta?.last_sync || null, punches });
  }

  async function photo(path) {
    const rel = decodeURIComponent(path.replace(/^\/api\/photo\//, ''));
    if (!PHOTO_RE.test(rel)) return new Response('Bad request', { status: 400 });
    const buf = await store().get(`photo/${rel}`, { type: 'arrayBuffer' });
    if (!buf) return new Response('Not found', { status: 404 });
    // Photos never change, so the browser may keep them for a week (saves bandwidth).
    return new Response(buf, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=604800, immutable' } });
  }

  // ----- Upload from the billing PC -----
  async function sync(req) {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') return json({ error: 'Bad body' }, 400);
    const install = String(body.install || '');
    if (!/^[a-f0-9]{8,32}$/.test(install)) return json({ error: 'Bad install id' }, 400);
    const s = store();

    // Group changes by day so each day is read and written once.
    const byDay = new Map();
    const touch = (day) => { if (!byDay.has(day)) byDay.set(day, { upserts: [], deletes: [] }); return byDay.get(day); };
    for (const p of Array.isArray(body.punches) ? body.punches.slice(0, 200) : []) {
      if (!DAY_RE.test(p.day || '') || !Number.isInteger(p.id)) continue;
      touch(p.day).upserts.push(p);
      if (p.old_day && p.old_day !== p.day && DAY_RE.test(p.old_day)) touch(p.old_day).deletes.push(p.id);
    }
    for (const d of Array.isArray(body.deletes) ? body.deletes.slice(0, 200) : []) {
      if (DAY_RE.test(d.day || '') && Number.isInteger(d.id)) touch(d.day).deletes.push(d.id);
    }

    const photoKey = (rel) => (rel && /^\d{4}-\d{2}\/\d+-(in|out)\.jpg$/.test(rel) ? `${install}/${rel}` : null);
    for (const [day, ch] of byDay) {
      const obj = (await s.get(`day/${day}`, { type: 'json' })) || {};
      for (const id of ch.deletes) delete obj[`${install}-${id}`];
      for (const p of ch.upserts) {
        obj[`${install}-${p.id}`] = {
          key: `${install}-${p.id}`,
          employee_id: `${install}-${p.employee_id}`,
          name: String(p.name || '').slice(0, 60),
          punch_in: String(p.punch_in || ''),
          punch_out: p.punch_out ? String(p.punch_out) : null,
          photo_in: photoKey(p.photo_in),
          photo_out: photoKey(p.photo_out),
          edited: !!p.edited,
        };
      }
      if (Object.keys(obj).length) await s.setJSON(`day/${day}`, obj);
      else await s.delete(`day/${day}`);
    }

    const meta = (await s.get('meta', { type: 'json' })) || {};
    if (typeof body.business === 'string') meta.business = body.business.slice(0, 60);
    if (Array.isArray(body.employees)) {
      meta.employees = body.employees.slice(0, 500).map((e) => ({ id: `${install}-${e.id}`, name: String(e.name || '').slice(0, 60), active: !!e.active }));
    }
    meta.last_sync = new Date().toISOString();
    await s.setJSON('meta', meta);
    return json({ ok: true, days: byDay.size });
  }

  async function uploadPhoto(req, path) {
    const rel = decodeURIComponent(path.replace(/^\/api\/sync\/photo\//, ''));
    if (!PHOTO_RE.test(rel)) return json({ error: 'Bad photo path' }, 400);
    const buf = await req.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > 2 * 1024 * 1024) return json({ error: 'Bad photo size' }, 400);
    const head = new Uint8Array(buf.slice(0, 2));
    if (head[0] !== 0xff || head[1] !== 0xd8) return json({ error: 'Not a JPEG' }, 400);
    await store().set(`photo/${rel}`, buf);
    return json({ ok: true });
  }

  // ----- Router -----
  return async function handler(req, context = {}) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '');
    const m = req.method;
    try {
      if (path === '/api/login' && m === 'POST') return await login(req, context.ip);
      if (path === '/api/logout' && m === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': 'session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict' });

      if (path.startsWith('/api/sync')) {
        if (!SYNC_KEY()) return json({ error: 'SYNC_KEY is not set in Netlify yet.' }, 500);
        if (!syncAuthorized(req)) return json({ error: 'Wrong sync key' }, 401);
        if (path === '/api/sync/ping' && m === 'GET') return json({ ok: true, service: 'attendance-cloud' });
        if (path === '/api/sync' && m === 'POST') return await sync(req);
        if (path.startsWith('/api/sync/photo/') && m === 'PUT') return await uploadPhoto(req, path);
        return json({ error: 'Not found' }, 404);
      }

      if (!validToken(req)) return json({ error: 'Please log in' }, 401);
      if (path === '/api/check' && m === 'GET') return json({ ok: true });
      if (path === '/api/data' && m === 'GET') return await data(url);
      if (path.startsWith('/api/photo/') && m === 'GET') return await photo(path);
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      console.error(e);
      return json({ error: 'Server error' }, 500);
    }
  };
}
