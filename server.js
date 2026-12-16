// Attendance desktop app for the office billing PC.
//
// Employees punch in/out on this PC: tap their name, enter their PIN, and the
// webcam takes a photo of every punch, so one employee cannot punch for another
// without being seen in the admin report.
//
// The server listens on 127.0.0.1 only: nothing outside this PC can reach it.

// Hide Node's "SQLite is experimental" notice; it is harmless and confuses users.
const _emitWarning = process.emitWarning;
process.emitWarning = (w, ...a) => (String(a[0]?.type || a[0]).includes('ExperimentalWarning') ? undefined : _emitWarning.call(process, w, ...a));

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { execFile, spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

// Running as the packaged single-file app (AttendanceApp.exe)?
let sea = null;
try { sea = require('node:sea'); if (!sea.isSea()) sea = null; } catch { sea = null; }
const IS_EXE = !!sea;
const APP_DIR = process.env.DATA_DIR || (IS_EXE ? path.dirname(process.execPath) : __dirname);
const APP_VERSION = '1.6';
const PORT = Number(process.env.PORT) || 3737;
const HOST = '127.0.0.1';
const PHOTO_DIR = path.join(APP_DIR, 'photos');
const STALE_PUNCH_HOURS = 16; // an open punch older than this is treated as a forgotten punch-out
fs.mkdirSync(PHOTO_DIR, { recursive: true });

// ---------- Database ----------
const db = new DatabaseSync(path.join(APP_DIR, 'attendance.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS employees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    pin_hash TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS punches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL,
    punch_in TEXT NOT NULL,
    punch_out TEXT,
    photo_in TEXT,
    photo_out TEXT,
    edited INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);
// Columns added in version 1.6 for cloud sync (older databases are upgraded in place).
{
  const cols = db.prepare('PRAGMA table_info(punches)').all().map((c) => c.name);
  // dirty: 0 = uploaded; any other number = changed since the last upload (counts changes, so a
  // punch that changes while an upload is in flight is uploaded again).
  if (!cols.includes('dirty')) db.exec('ALTER TABLE punches ADD COLUMN dirty INTEGER NOT NULL DEFAULT 1');
  if (!cols.includes('photo_in_up')) db.exec('ALTER TABLE punches ADD COLUMN photo_in_up INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('photo_out_up')) db.exec('ALTER TABLE punches ADD COLUMN photo_out_up INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('synced_day')) db.exec('ALTER TABLE punches ADD COLUMN synced_day TEXT');
  db.exec('CREATE TABLE IF NOT EXISTS deleted_punches (id INTEGER NOT NULL, day TEXT NOT NULL)');
}
const getSetting = (k, d) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? d;
const setSetting = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));

function hashSecret(s) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(String(s), salt, 32).toString('hex')}`;
}
function checkSecret(s, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(String(s), salt, 32), Buffer.from(hash, 'hex'));
}

// ---------- App ----------
const app = express();
app.use(express.json({ limit: '2mb' })); // photos are sent as small JPEGs

// Only this PC may use the app, even if the port were reachable some other way.
app.use((req, res, next) => {
  const ip = req.socket.remoteAddress || '';
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return next();
  res.status(403).send('This app can only be used on the office PC.');
});

if (IS_EXE) {
  // Web pages are bundled inside the exe.
  const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.ico': 'image/x-icon' };
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    const name = req.path === '/' ? 'index.html' : req.path.slice(1);
    let body;
    try { body = Buffer.from(sea.getAsset('public/' + name)); } catch { return next(); }
    res.set('Cache-Control', 'no-cache').type(TYPES[path.extname(name)] || 'application/octet-stream').send(body);
  });
} else {
  app.use(express.static(path.join(__dirname, 'public')));
}

// ---------- Kiosk (punch screen) ----------
function openPunch(employeeId) {
  return db.prepare('SELECT * FROM punches WHERE employee_id = ? AND punch_out IS NULL ORDER BY id DESC LIMIT 1').get(employeeId);
}
function isStale(p) {
  return Date.now() - new Date(p.punch_in).getTime() > STALE_PUNCH_HOURS * 3600000;
}

// Start of today on this PC's clock (the app runs on the office PC, so its local day is the shop's day).
function todayStartIso() {
  const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString();
}
// Today's latest punch for an employee (shown beside their name on the punch screen).
function todayPunch(employeeId) {
  return db.prepare('SELECT id, punch_in, punch_out, photo_in, photo_out FROM punches WHERE employee_id = ? AND punch_in >= ? ORDER BY id DESC LIMIT 1')
    .get(employeeId, todayStartIso()) || null;
}

app.get('/api/kiosk', (req, res) => {
  const employees = db.prepare('SELECT id, name FROM employees WHERE active = 1 ORDER BY name').all().map((e) => {
    const p = openPunch(e.id);
    return { ...e, in_since: p && !isStale(p) ? p.punch_in : null, today: todayPunch(e.id) };
  });
  res.json({ business: getSetting('business_name', 'Attendance'), employees, admin_set: !!getSetting('admin_hash'), version: APP_VERSION });
});

// The punch screen may show TODAY's punch photos only; older photos need the admin login.
app.get('/api/kiosk/photo/:month/:file', (req, res) => {
  const rel = `${req.params.month}/${req.params.file}`;
  if (!/^\d{4}-\d{2}\/\d+-(in|out)\.jpg$/.test(rel)) return res.status(400).end();
  const ok = db.prepare('SELECT 1 FROM punches WHERE (photo_in = ? OR photo_out = ?) AND punch_in >= ?').get(rel, rel, todayStartIso());
  const f = path.join(PHOTO_DIR, rel);
  if (!ok || !fs.existsSync(f)) return res.status(404).end();
  res.set('Cache-Control', 'no-store').type('image/jpeg').send(fs.readFileSync(f));
});

// Wrong-PIN lockout: 5 wrong tries locks that employee for 2 minutes.
const pinFails = new Map();

const JPEG_DATA_URL = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/;
function savePhoto(dataUrl, punchId, kind, thumbDataUrl) {
  const m = JPEG_DATA_URL.exec(String(dataUrl || ''));
  if (!m) return null;
  const month = new Date().toISOString().slice(0, 7);
  fs.mkdirSync(path.join(PHOTO_DIR, month), { recursive: true });
  const rel = `${month}/${punchId}-${kind}.jpg`;
  fs.writeFileSync(path.join(PHOTO_DIR, rel), Buffer.from(m[1], 'base64'));
  // Small copy for lists on the manager website (uses much less internet data).
  const t = JPEG_DATA_URL.exec(String(thumbDataUrl || ''));
  if (t) fs.writeFileSync(path.join(PHOTO_DIR, rel.replace(/\.jpg$/, '-t.jpg')), Buffer.from(t[1], 'base64'));
  return rel;
}

app.post('/api/kiosk/punch', (req, res) => {
  const { employee_id, pin, photo, thumb } = req.body || {};
  const emp = db.prepare('SELECT * FROM employees WHERE id = ? AND active = 1').get(Number(employee_id));
  if (!emp) return res.status(404).json({ error: 'Employee not found' });

  const f = pinFails.get(emp.id) || { count: 0, until: 0 };
  if (f.until > Date.now()) {
    return res.status(429).json({ error: `Too many wrong PINs. Try again in ${Math.ceil((f.until - Date.now()) / 1000)} seconds.` });
  }
  if (!checkSecret(String(pin || ''), emp.pin_hash)) {
    f.count++;
    if (f.count >= 5) { f.until = Date.now() + 2 * 60000; f.count = 0; }
    pinFails.set(emp.id, f);
    return res.status(401).json({ error: 'Wrong PIN' });
  }
  pinFails.delete(emp.id);

  const now = new Date().toISOString();
  const open = openPunch(emp.id);
  if (open && !isStale(open)) {
    const photoFile = savePhoto(photo, open.id, 'out', thumb);
    db.prepare('UPDATE punches SET punch_out = ?, photo_out = ?, dirty = dirty + 1 WHERE id = ?').run(now, photoFile, open.id);
    scheduleSync();
    return res.json({ action: 'out', name: emp.name, time: now, punch_in: open.punch_in, photo: !!photoFile });
  }
  // No open punch, or a forgotten punch-out from an earlier day (left open for the admin to fix).
  const r = db.prepare('INSERT INTO punches (employee_id, punch_in) VALUES (?, ?)').run(emp.id, now);
  const photoFile = savePhoto(photo, r.lastInsertRowid, 'in', thumb);
  if (photoFile) db.prepare('UPDATE punches SET photo_in = ? WHERE id = ?').run(photoFile, r.lastInsertRowid);
  scheduleSync();
  res.json({ action: 'in', name: emp.name, time: now, photo: !!photoFile, missed_out: open ? open.punch_in : null });
});

// ---------- Admin ----------
const adminSessions = new Map(); // token -> expiry

function cookie(req, name) {
  const m = new RegExp(`(?:^|; )${name}=([^;]*)`).exec(req.headers.cookie || '');
  return m ? decodeURIComponent(m[1]) : null;
}
function admin(req, res, next) {
  const t = cookie(req, 'admin');
  if (t && adminSessions.get(t) > Date.now()) { adminSessions.set(t, Date.now() + 30 * 60000); return next(); }
  res.status(401).json({ error: 'Admin login required' });
}

app.post('/api/admin/login', (req, res) => {
  const pw = String(req.body?.password || '');
  const stored = getSetting('admin_hash');
  if (!stored) {
    // First run: this sets the admin password.
    if (pw.length < 4) return res.status(400).json({ error: 'Choose an admin password of at least 4 characters' });
    setSetting('admin_hash', hashSecret(pw));
  } else if (!checkSecret(pw, stored)) {
    return res.status(401).json({ error: 'Wrong admin password' });
  }
  const t = crypto.randomBytes(24).toString('hex');
  adminSessions.set(t, Date.now() + 30 * 60000); // logs out after 30 minutes idle
  res.setHeader('Set-Cookie', `admin=${t}; HttpOnly; Path=/; SameSite=Strict`);
  res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => {
  adminSessions.delete(cookie(req, 'admin'));
  res.setHeader('Set-Cookie', 'admin=; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/admin/check', admin, (req, res) => res.json({ ok: true }));

app.get('/api/admin/settings', admin, (req, res) => {
  res.json({ business_name: getSetting('business_name', 'Attendance'), data_folder: APP_DIR });
});
app.put('/api/admin/settings', admin, (req, res) => {
  const { business_name, current_password, new_password } = req.body || {};
  if (typeof business_name === 'string' && business_name.trim()) { setSetting('business_name', business_name.trim().slice(0, 60)); metaChanged(); }
  if (new_password) {
    if (!checkSecret(String(current_password || ''), getSetting('admin_hash'))) return res.status(400).json({ error: 'Current admin password is wrong' });
    if (String(new_password).length < 4) return res.status(400).json({ error: 'New password: at least 4 characters' });
    setSetting('admin_hash', hashSecret(new_password));
  }
  res.json({ ok: true });
});

const validPin = (p) => /^\d{4,6}$/.test(String(p || ''));

app.get('/api/admin/employees', admin, (req, res) => {
  res.json(db.prepare('SELECT id, name, active FROM employees ORDER BY active DESC, name').all().map((e) => {
    const p = openPunch(e.id);
    return { ...e, in_since: p ? p.punch_in : null, stale: p ? isStale(p) : false };
  }));
});
app.post('/api/admin/employees', admin, (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (!validPin(req.body?.pin)) return res.status(400).json({ error: 'PIN must be 4 to 6 digits' });
  db.prepare('INSERT INTO employees (name, pin_hash) VALUES (?, ?)').run(name.slice(0, 60), hashSecret(req.body.pin));
  metaChanged();
  res.json({ ok: true });
});
app.patch('/api/admin/employees/:id', admin, (req, res) => {
  const id = Number(req.params.id);
  if (req.body?.pin !== undefined) {
    if (!validPin(req.body.pin)) return res.status(400).json({ error: 'PIN must be 4 to 6 digits' });
    db.prepare('UPDATE employees SET pin_hash = ? WHERE id = ?').run(hashSecret(req.body.pin), id);
    pinFails.delete(id);
  }
  if (typeof req.body?.active === 'boolean') db.prepare('UPDATE employees SET active = ? WHERE id = ?').run(req.body.active ? 1 : 0, id);
  if (typeof req.body?.name === 'string' && req.body.name.trim()) {
    db.prepare('UPDATE employees SET name = ? WHERE id = ?').run(req.body.name.trim().slice(0, 60), id);
    db.prepare('UPDATE punches SET dirty = dirty + 1 WHERE employee_id = ?').run(id); // name is stored with each punch online
  }
  metaChanged();
  res.json({ ok: true });
});

app.get('/api/admin/report', admin, (req, res) => {
  const from = new Date(req.query.from), to = new Date(req.query.to);
  if (isNaN(from) || isNaN(to)) return res.status(400).json({ error: 'Bad date range' });
  res.json(db.prepare(`
    SELECT p.*, e.name FROM punches p JOIN employees e ON e.id = p.employee_id
    WHERE p.punch_in >= ? AND p.punch_in < ? ORDER BY p.punch_in DESC`).all(from.toISOString(), to.toISOString()));
});

// Admin correction of a punch (e.g. forgotten punch-out)
app.patch('/api/admin/punches/:id', admin, (req, res) => {
  const p = db.prepare('SELECT * FROM punches WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'Not found' });
  const pin = req.body?.punch_in ? new Date(req.body.punch_in) : new Date(p.punch_in);
  const pout = req.body?.punch_out === null ? null : req.body?.punch_out ? new Date(req.body.punch_out) : (p.punch_out ? new Date(p.punch_out) : null);
  if (isNaN(pin) || (pout && isNaN(pout))) return res.status(400).json({ error: 'Bad time' });
  if (pout && pout <= pin) return res.status(400).json({ error: 'Punch-out must be after punch-in' });
  db.prepare('UPDATE punches SET punch_in = ?, punch_out = ?, edited = 1, dirty = dirty + 1 WHERE id = ?').run(pin.toISOString(), pout ? pout.toISOString() : null, p.id);
  scheduleSync();
  res.json({ ok: true });
});
app.delete('/api/admin/punches/:id', admin, (req, res) => {
  const p = db.prepare('SELECT id, synced_day FROM punches WHERE id = ?').get(Number(req.params.id));
  if (p?.synced_day) db.prepare('INSERT INTO deleted_punches (id, day) VALUES (?, ?)').run(p.id, p.synced_day);
  db.prepare('DELETE FROM punches WHERE id = ?').run(Number(req.params.id));
  scheduleSync();
  res.json({ ok: true });
});

app.get('/api/admin/photo/:month/:file', admin, (req, res) => {
  const { month, file } = req.params;
  if (!/^\d{4}-\d{2}$/.test(month) || !/^\d+-(in|out)(-t)?\.jpg$/.test(file)) return res.status(400).end();
  const f = path.join(PHOTO_DIR, month, file);
  if (!fs.existsSync(f)) return res.status(404).end();
  res.type('image/jpeg').send(fs.readFileSync(f));
});

// ---------- Cloud sync (manager website on Netlify) ----------
// Each punch (and its photo) is uploaded to the manager website. If the internet is down,
// changes wait here and are uploaded when it is back. Punching never waits for the internet.
if (!getSetting('install_id')) setSetting('install_id', crypto.randomBytes(8).toString('hex'));
const INSTALL_ID = getSetting('install_id');
const pad2 = (n) => String(n).padStart(2, '0');
const localDayOf = (iso) => { const d = new Date(iso); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const syncState = { running: false, again: false, last_ok: getSetting('cloud_last_ok', null), last_error: null };

function cloudConfig() {
  const url = getSetting('cloud_url', ''), key = getSetting('cloud_key', '');
  return url && key ? { url: url.replace(/\/+$/, ''), key } : null;
}
function metaChanged() { setSetting('meta_dirty', '1'); scheduleSync(); }
let syncTimer = null;
function scheduleSync(delayMs = 2000) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => runSync().catch(() => {}), delayMs);
}
async function cloudFetch(cfg, p, opts = {}) {
  const r = await fetch(cfg.url + p, {
    ...opts,
    headers: { Authorization: `Bearer ${cfg.key}`, ...(opts.headers || {}) },
    signal: AbortSignal.timeout(30000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 404 ? 'Website not found. Check the address.' : data.error || `Error ${r.status}`);
  return data;
}
function pendingCounts() {
  return {
    records: db.prepare('SELECT COUNT(*) n FROM punches WHERE dirty != 0').get().n + db.prepare('SELECT COUNT(*) n FROM deleted_punches').get().n,
    photos: db.prepare('SELECT COUNT(*) n FROM punches WHERE (photo_in IS NOT NULL AND photo_in_up = 0) OR (photo_out IS NOT NULL AND photo_out_up = 0)').get().n,
  };
}

async function uploadPhotoFile(cfg, rel) {
  for (const r of [rel, rel.replace(/\.jpg$/, '-t.jpg')]) {
    const f = path.join(PHOTO_DIR, r);
    if (!fs.existsSync(f)) continue; // older photos have no small copy
    await cloudFetch(cfg, `/api/sync/photo/${INSTALL_ID}/${r}`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: fs.readFileSync(f) });
  }
}

async function runSync() {
  const cfg = cloudConfig();
  if (!cfg) return;
  if (syncState.running) { syncState.again = true; return; }
  syncState.running = true;
  try {
    // 1) Photos first, so a punch never shows up online before its photo.
    for (let round = 0; round < 10; round++) {
      const rows = db.prepare(`SELECT id, photo_in, photo_out, photo_in_up, photo_out_up FROM punches
        WHERE (photo_in IS NOT NULL AND photo_in_up = 0) OR (photo_out IS NOT NULL AND photo_out_up = 0) ORDER BY id DESC LIMIT 20`).all();
      if (!rows.length) break;
      for (const r of rows) {
        for (const kind of ['in', 'out']) {
          const rel = r[`photo_${kind}`];
          if (!rel || r[`photo_${kind}_up`]) continue;
          if (fs.existsSync(path.join(PHOTO_DIR, rel))) await uploadPhotoFile(cfg, rel);
          db.prepare(`UPDATE punches SET photo_${kind}_up = 1 WHERE id = ? AND photo_${kind} = ?`).run(r.id, rel);
        }
      }
    }
    // 2) Punch records, employees and business name, in batches of 100.
    for (let round = 0; round < 50; round++) {
      const rows = db.prepare(`SELECT p.*, e.name FROM punches p JOIN employees e ON e.id = p.employee_id
        WHERE p.dirty != 0 ORDER BY p.id DESC LIMIT 100`).all();
      const dels = db.prepare('SELECT rowid, id, day FROM deleted_punches LIMIT 100').all();
      if (!rows.length && !dels.length && getSetting('meta_dirty', '1') !== '1') break;
      setSetting('meta_dirty', '0');
      const punches = rows.map((r) => ({
        id: r.id, employee_id: r.employee_id, name: r.name, punch_in: r.punch_in, punch_out: r.punch_out,
        photo_in: r.photo_in, photo_out: r.photo_out, edited: !!r.edited, day: localDayOf(r.punch_in), old_day: r.synced_day,
      }));
      await cloudFetch(cfg, '/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          install: INSTALL_ID,
          business: getSetting('business_name', 'Attendance'),
          employees: db.prepare('SELECT id, name, active FROM employees').all(),
          punches,
          deletes: dels.map((d) => ({ id: d.id, day: d.day })),
        }),
      });
      // Mark as uploaded only if nothing changed meanwhile.
      rows.forEach((r, i) => db.prepare('UPDATE punches SET dirty = 0, synced_day = ? WHERE id = ? AND dirty = ?').run(punches[i].day, r.id, r.dirty));
      dels.forEach((d) => db.prepare('DELETE FROM deleted_punches WHERE rowid = ?').run(d.rowid));
    }
    syncState.last_ok = new Date().toISOString();
    setSetting('cloud_last_ok', syncState.last_ok);
    syncState.last_error = null;
  } catch (e) {
    if (getSetting('meta_dirty') === '0') setSetting('meta_dirty', '1');
    syncState.last_error = e.name === 'TimeoutError' ? 'No internet connection (timed out)' : e.cause?.code ? `No internet connection (${e.cause.code})` : e.message;
  } finally {
    syncState.running = false;
    if (syncState.again) { syncState.again = false; scheduleSync(1000); }
  }
}
setInterval(() => runSync().catch(() => {}), 60 * 1000); // retry every minute (only does work if something is waiting)
setTimeout(() => runSync().catch(() => {}), 5000);

// Admin: connect to the manager website
app.get('/api/admin/cloud', admin, (req, res) => {
  const cfg = cloudConfig();
  res.json({ url: getSetting('cloud_url', ''), key_set: !!getSetting('cloud_key', ''), connected: !!cfg,
    running: syncState.running, last_ok: syncState.last_ok, last_error: syncState.last_error, pending: pendingCounts() });
});
app.put('/api/admin/cloud', admin, async (req, res) => {
  let url = String(req.body?.url || '').trim();
  const key = String(req.body?.key || '').trim();
  if (req.body?.disconnect === true) { setSetting('cloud_url', ''); setSetting('cloud_key', ''); return res.json({ ok: true, disconnected: true }); }
  if (!url) return res.status(400).json({ error: 'Enter the website address' });
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  try { url = new URL(url).origin; } catch { return res.status(400).json({ error: 'That website address does not look right' }); }
  if (!url.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(url)) return res.status(400).json({ error: 'The address must start with https://' });
  const finalKey = key || getSetting('cloud_key', '');
  if (finalKey.length < 16) return res.status(400).json({ error: 'The sync key must be at least 16 characters' });
  try {
    await cloudFetch({ url, key: finalKey }, '/api/sync/ping');
  } catch (e) {
    return res.status(400).json({ error: `Could not connect: ${e.cause?.code ? 'no internet or wrong address' : e.message}` });
  }
  setSetting('cloud_url', url);
  setSetting('cloud_key', finalKey);
  setSetting('meta_dirty', '1');
  scheduleSync(100);
  res.json({ ok: true });
});
app.post('/api/admin/cloud/resync', admin, (req, res) => {
  db.exec('UPDATE punches SET dirty = dirty + 1, photo_in_up = 0, photo_out_up = 0');
  setSetting('meta_dirty', '1');
  scheduleSync(100);
  res.json({ ok: true });
});
app.post('/api/admin/cloud/sync-now', admin, (req, res) => { scheduleSync(0); res.json({ ok: true }); });

// ---------- Daily backup of the database (keeps the last 30) ----------
function backup() {
  try {
    const dir = path.join(APP_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `attendance-${new Date().toISOString().slice(0, 10)}.db`);
    if (!fs.existsSync(file)) db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    fs.readdirSync(dir).filter((f) => f.endsWith('.db')).sort().slice(0, -30).forEach((f) => fs.unlinkSync(path.join(dir, f)));
  } catch (e) { console.error('Backup failed:', e.message); }
}
backup();
setInterval(backup, 60 * 60 * 1000);

// ---------- Desktop window (Windows) ----------
// Opens the punch screen in its own window (Microsoft Edge "app" mode, no address bar).
function openWindow() {
  const url = `http://localhost:${PORT}/`;
  if (process.platform !== 'win32') return console.log(`Open ${url} in a browser.`);
  const profile = path.join(APP_DIR, 'window-profile'); // keeps the camera permission
  const edgePaths = [
    `${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${process.env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
  ];
  const edge = edgePaths.find((p) => p && fs.existsSync(p));
  if (edge) {
    spawn(edge, [`--app=${url}`, `--user-data-dir=${profile}`, '--start-maximized', '--no-first-run'], { detached: true, stdio: 'ignore' }).unref();
  } else {
    execFile('cmd', ['/c', 'start', '', url]);
  }
}
// Desktop + Start menu shortcuts named "Attendance" with the clock icon (made once;
// if the owner deletes one, it is not put back).
function createShortcuts() {
  if (process.platform !== 'win32' || !IS_EXE || getSetting('shortcuts_done')) return;
  const icon = path.join(APP_DIR, 'app.ico');
  try { fs.writeFileSync(icon, Buffer.from(sea.getAsset('public/app.ico'))); } catch {}
  const q = (x) => `'${String(x).replace(/'/g, "''")}'`; // PowerShell single-quoted string
  const ps = `
    $w = New-Object -ComObject WScript.Shell
    foreach ($dir in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {
      $s = $w.CreateShortcut((Join-Path $dir 'Attendance.lnk'))
      $s.TargetPath = ${q(process.execPath)}
      $s.WorkingDirectory = ${q(APP_DIR)}
      $s.IconLocation = ${q(icon)}
      $s.Description = 'Employee attendance: punch in and out'
      $s.WindowStyle = 7
      $s.Save()
    }`;
  execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], (err) => {
    if (err) return console.error('Could not create the desktop icon:', err.message);
    setSetting('shortcuts_done', '1');
    console.log('Added an "Attendance" icon to the desktop and Start menu.');
  });
}
function addToWindowsStartup() {
  if (process.platform !== 'win32' || !IS_EXE) return;
  execFile('reg', ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
    '/v', 'AttendanceApp', '/t', 'REG_SZ', '/d', `"${process.execPath}"`, '/f'], () => {});
}

// ---------- One copy at a time; a newer exe replaces an older running one ----------
const sh = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err, out) => resolve(err ? '' : String(out))));

async function runningVersion() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/kiosk`, { signal: AbortSignal.timeout(3000) });
    return (await r.json()).version || 'old';
  } catch { return null; }
}

// Stop the other AttendanceApp that holds the port, and close its punch windows.
async function stopOtherCopy() {
  if (process.platform !== 'win32') return false;
  const netstat = await sh('netstat', ['-ano', '-p', 'TCP']);
  const line = netstat.split(/\r?\n/).find((l) => l.includes(`127.0.0.1:${PORT} `) && /LISTENING/i.test(l));
  const pid = line && Number(line.trim().split(/\s+/).pop());
  if (!pid || pid === process.pid) return false;
  const task = await sh('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
  const image = (task.match(/^"([^"]+)"/m) || [])[1] || '';
  if (!/attendance/i.test(image) && image.toLowerCase() !== path.basename(process.execPath).toLowerCase()) {
    console.error(`Port ${PORT} is used by another program (${image || 'unknown'}). Close it and try again.`);
    return false;
  }
  await sh('taskkill', ['/PID', String(pid), '/F']);
  await sh('powershell', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like '*window-profile*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"]);
  await new Promise((r) => setTimeout(r, 1500));
  return true;
}

let retried = false;
const server = app.listen(PORT, HOST, () => {
  console.log('==================================================================');
  console.log(' ATTENDANCE APP IS RUNNING. Keep this black window open (minimise it).');
  console.log(' Closed the punch window by mistake? Double-click AttendanceApp again.');
  console.log('==================================================================');
  console.log(`Version ${APP_VERSION}. Data folder: ${APP_DIR}`);
  addToWindowsStartup();
  createShortcuts();
  if (!process.env.NO_WINDOW) openWindow();
});
server.on('error', async (err) => {
  if (err.code === 'EADDRINUSE') {
    const other = await runningVersion();
    if (other === APP_VERSION || retried) {
      // Same version already running (e.g. double-clicked again): just open its window.
      console.log('Already running. Opening the punch window...');
      openWindow();
      return setTimeout(() => process.exit(0), 3000);
    }
    console.log(`An older copy (version ${other || 'unknown'}) is running. Replacing it with version ${APP_VERSION}...`);
    retried = true;
    if (await stopOtherCopy()) return server.listen(PORT, HOST);
    console.log('Could not stop the older copy. Restart the PC, then open Attendance again.');
    if (IS_EXE) setInterval(() => {}, 1 << 30);
  } else {
    console.error('Could not start:', err.message);
    if (IS_EXE) setInterval(() => {}, 1 << 30); // keep the window open so the message can be read
  }
});
