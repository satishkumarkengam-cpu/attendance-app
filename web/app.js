// Manager website: read-only view of the attendance the billing PC uploads.
const $ = (id) => document.getElementById(id);
let employees = [], reportData = [];

// ---------- helpers ----------
async function api(url, method = 'GET', body) {
  const res = await fetch(url, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || 'Something went wrong'); e.status = res.status; throw e; }
  return data;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// All dates and times are shown in the shop's time zone (India), wherever the manager is.
const SHOP_TZ = 'Asia/Kolkata';
const SHOP_TZ_LABEL = 'IST';
const fmtTime = (iso) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: SHOP_TZ });
const fmtDate = (iso) => new Date(iso).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: SHOP_TZ });
const localDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: SHOP_TZ }); // YYYY-MM-DD in India
const shopHour = () => Number(new Date().toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: SHOP_TZ })) % 24;
const hoursNum = (a, b) => ((b ? new Date(b) : new Date()) - new Date(a)) / 3600000;
function hours(a, b) { const m = Math.round(hoursNum(a, b) * 60); return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`; }
function ago(iso) {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : fmtDate(iso);
}
const photoUrl = (k) => '/api/photo/' + k.split('/').map(encodeURIComponent).join('/');
const thumbUrl = (k) => photoUrl(k.replace(/\.jpg$/, '-t.jpg'));
// Small thumbnail first (saves data); falls back to the full photo for older punches.
function thumbImg(key, cls) {
  return `<img class="${cls}" src="${thumbUrl(key)}" onerror="this.onerror=null;this.src='${photoUrl(key)}'" onclick="viewPhoto('${photoUrl(key)}')" loading="lazy" alt="">`;
}
function viewPhoto(src) { $('photoBig').src = src; $('photoBox').hidden = false; }

// ---------- login ----------
async function init() {
  try { await api('/api/check'); start(); }
  catch { $('loginCard').hidden = false; $('pw').focus(); }
}
$('loginForm').onsubmit = async (e) => {
  e.preventDefault();
  $('loginMsg').textContent = '';
  try { await api('/api/login', 'POST', { password: $('pw').value }); $('pw').value = ''; start(); }
  catch (err) { $('loginMsg').textContent = err.message; }
};
$('logoutBtn').onclick = async () => { await api('/api/logout', 'POST').catch(() => {}); location.reload(); };

function start() {
  $('loginCard').hidden = true; $('appView').hidden = false;
  $('logoutBtn').hidden = false; $('refreshBtn').hidden = false;
  const today = localDay(new Date());
  $('from').value = localDay(Date.now() - 6 * 86400000); $('to').value = today;
  loadToday(); loadReport();
}
$('refreshBtn').onclick = () => { loadToday(); loadReport(); };

// If the session ends, show the login again.
async function call(url) {
  try { return await api(url); }
  catch (e) { if (e.status === 401) location.reload(); throw e; }
}

// ---------- today ----------
async function loadToday() {
  const today = localDay(new Date());
  const d = await call(`/api/data?from=${today}&to=${today}`);
  document.title = d.business + ' · Manager';
  $('biz').textContent = d.business;
  employees = d.employees;
  fillEmployeeFilter();

  $('syncInfo').textContent = (d.last_sync ? `Billing PC last updated ${ago(d.last_sync)}` : 'Waiting for the first upload from the billing PC')
    + ` · India time (${SHOP_TZ_LABEL}) ${fmtTime(new Date())}`;
  const stale = d.last_sync && Date.now() - new Date(d.last_sync) > 3 * 3600e3;
  $('staleWarn').innerHTML = stale && shopHour() >= 9 && shopHour() < 21
    ? `<div class="status warn">No update from the billing PC for ${ago(d.last_sync).replace(' ago', '')}. It may be switched off or offline; punches made there will appear once it is back online.</div>` : '';

  $('todayTitle').textContent = 'Today in India · ' + new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: SHOP_TZ });
  // Latest punch of each employee today
  const latest = {};
  d.punches.forEach((p) => { if (!latest[p.employee_id] || p.punch_in > latest[p.employee_id].punch_in) latest[p.employee_id] = p; });
  const active = employees.filter((e) => e.active);
  const inNow = active.filter((e) => latest[e.id] && !latest[e.id].punch_out).length;
  const came = active.filter((e) => latest[e.id]).length;
  $('counts').innerHTML = `<div><b>${inNow}</b>in now</div><div><b>${came}</b>came today</div><div><b>${active.length - came}</b>not yet / absent</div>`;

  const order = (e) => (latest[e.id] ? (latest[e.id].punch_out ? 1 : 0) : 2);
  $('today').innerHTML = active.slice().sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name)).map((e) => {
    const p = latest[e.id];
    if (!p) return `<div class="tcard absent"><div class="ninfo"><div class="nm">${esc(e.name)}</div><div class="dt">Not punched in today</div></div><div class="face noface">👤</div></div>`;
    const photo = p.punch_out && p.photo_out ? p.photo_out : p.photo_in;
    return `
      <div class="tcard ${p.punch_out ? '' : 'isin'}">
        <div class="ninfo">
          <div class="nm">${esc(e.name)}</div>
          <div class="tm">IN <b>${fmtTime(p.punch_in)}</b>${p.punch_out ? ` → OUT <b>${fmtTime(p.punch_out)}</b>` : ''}</div>
          <div class="dt">${p.punch_out ? 'Worked ' + hours(p.punch_in, p.punch_out) : '<span style="color:#15803d;font-weight:600">● IN now · ' + hours(p.punch_in) + '</span>'}</div>
        </div>
        ${photo ? thumbImg(photo, 'face') : '<div class="face noface" style="font-size:12px;color:#b91c1c">no photo</div>'}
      </div>`;
  }).join('') || '<p class="muted">No employees yet. Add them in Admin on the billing PC.</p>';
}

function fillEmployeeFilter() {
  const sel = $('empFilter'), v = sel.value;
  sel.innerHTML = '<option value="">All employees</option>' + employees.map((e) => `<option value="${esc(e.id)}">${esc(e.name)}${e.active ? '' : ' (removed)'}</option>`).join('');
  sel.value = v;
}

// ---------- report ----------
async function loadReport() {
  try {
    const d = await call(`/api/data?from=${$('from').value}&to=${$('to').value}`);
    reportData = d.punches;
  } catch (e) { $('report').innerHTML = `<tr><td colspan="5" class="msg err">${esc(e.message)}</td></tr>`; return; }
  const f = $('empFilter').value;
  if (f) reportData = reportData.filter((r) => r.employee_id === f);

  const totals = {};
  reportData.forEach((r) => {
    const t = (totals[r.name] ||= { h: 0, days: new Set() });
    if (r.punch_out) t.h += hoursNum(r.punch_in, r.punch_out);
    t.days.add(r.day);
  });
  $('summary').innerHTML = Object.keys(totals).length
    ? '<p>' + Object.entries(totals).map(([n, t]) => `<b>${esc(n)}</b>: ${t.days.size} day${t.days.size > 1 ? 's' : ''}, ${t.h.toFixed(1)} h`).join(' &nbsp;·&nbsp; ') + '</p>' : '';
  const cell = (key, iso) => `${key ? thumbImg(key, 'thumb') : '<span class="nophoto">no photo</span>'} ${fmtTime(iso)}`;
  $('report').innerHTML = reportData.map((r) => `
    <tr>
      <td>${esc(r.name)}</td>
      <td>${fmtDate(r.punch_in)}</td>
      <td>${cell(r.photo_in, r.punch_in)}</td>
      <td>${r.punch_out ? cell(r.photo_out, r.punch_out) : '<span class="pill warn">not out</span>'}</td>
      <td>${r.punch_out ? hours(r.punch_in, r.punch_out) : ''}${r.edited ? ' <span class="pill info">edited</span>' : ''}</td>
    </tr>`).join('') || '<tr><td colspan="5" class="muted">No punches in this period.</td></tr>';
}
$('runReport').onclick = loadReport;
$('empFilter').onchange = loadReport;

$('csv').onclick = () => {
  const lines = [['Employee', 'Date (IST)', 'Punch in (IST)', 'Punch out (IST)', 'Hours', 'Edited']];
  reportData.slice().reverse().forEach((r) => lines.push([r.name, r.day, fmtTime(r.punch_in), r.punch_out ? fmtTime(r.punch_out) : '',
    r.punch_out ? hoursNum(r.punch_in, r.punch_out).toFixed(2) : '', r.edited ? 'yes' : '']));
  const csv = lines.map((l) => l.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' }));
  a.download = `attendance_${$('from').value}_to_${$('to').value}.csv`;
  a.click();
};

// Refresh "Today" every minute, but only while the page is open and visible (keeps Netlify usage low).
setInterval(() => { if (!document.hidden && !$('appView').hidden) loadToday().catch(() => {}); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('appView').hidden) loadToday().catch(() => {}); });

init();
