'use strict';

// Summary array layout from /api/market (per house): see Summ() in AhServer.cs
const MIN = 0, MKT = 1, MED = 2, QTY = 3, CNT = 4, CHEAP = 5, AVG7 = 6, SOLD = 7, M24 = 8;
// Competition window: auctions and lowest price at the reference snapshot (~6h before the
// latest, see market.refTs), and units sold since. CNT0 is -1 when there's no earlier snapshot.
const CNT0 = 9, MIN0 = 10, SOLDN = 11;
const HOUSES = { a: 'Alliance', h: 'Horde', n: 'Neutral' };
const COLORS = { a: 'var(--alliance)', h: 'var(--horde)', n: 'var(--neutral)' };
const DASH = { a: '', h: '', n: '6 4' }; // neutral also dashed so it never relies on color alone

const state = {
  market: null,
  status: null,
  tab: 'plan',
  sort: {},       // per table id: {key, dir}
  limit: {},      // per table id: rows shown
  detail: null,   // {id, days, metric, data}
};

// ------------------------------------------------------------------ helpers

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => { const n = parseFloat(v); return isNaN(n) ? null : n; };

function money(c, opts) {
  if (c == null || isNaN(c)) return '<span class="muted">—</span>';
  const neg = c < 0; c = Math.round(Math.abs(c));
  const g = Math.floor(c / 10000), s = Math.floor((c % 10000) / 100), cp = c % 100;
  let out = '';
  if (g) out += `<span class="g">${g.toLocaleString()}</span><i class="g">g</i>`;
  if (s || (g && !(opts && opts.short))) out += `<span class="s">${s}</span><i class="s">s</i>`;
  if (!g || (opts && opts.full)) out += `<span class="c">${cp}</span><i class="c">c</i>`;
  if (g && !(opts && opts.full) && !s) out = `<span class="g">${g.toLocaleString()}</span><i class="g">g</i>`;
  return `<span class="money">${neg ? '−' : ''}${out}</span>`;
}
function moneyText(c) {
  if (c == null) return '—';
  const neg = c < 0; c = Math.round(Math.abs(c));
  const g = Math.floor(c / 10000), s = Math.floor((c % 10000) / 100), cp = c % 100;
  const t = g ? (s ? `${g.toLocaleString()}g ${s}s` : `${g.toLocaleString()}g`) : s ? (cp ? `${s}s ${cp}c` : `${s}s`) : `${cp}c`;
  return (neg ? '−' : '') + t;
}
function ago(ts) {
  if (!ts) return 'never';
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 90) return 'just now';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400 * 2) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}
const fmtInt = (n) => (n == null ? '—' : Math.round(n).toLocaleString());
const pct = (r) => (r == null || !isFinite(r) ? '—' : (r * 100).toFixed(0) + '%');

function itemCell(r) {
  const q = r.q || 'COMMON';
  const icon = r.icon ? `<img src="${esc(r.icon)}" alt="" loading="lazy">` : '<span class="ph"></span>';
  const name = r.name ? esc(r.name) : `Item #${r.id}`;
  const sub = r.name ? [r.cls, r.sub && r.sub !== r.cls ? r.sub : null].filter(Boolean).join(' · ')
    : (state.status && state.status.itemsPending ? 'name loading…' : 'not in Blizzard’s item data yet');
  return `<span class="item">${icon}<span><span class="q-${esc(q)}">${name}</span>${sub ? `<br><span class="sub">${esc(sub)}</span>` : ''}</span></span>`;
}
const dot = (k) => `<span class="dot ${k}"></span>`;

// ------------------------------------------------------------------ settings

const SETTINGS_KEY = 'forever-ah-settings';
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    for (const [id, v] of Object.entries(s)) {
      const el = document.getElementById(id);
      if (!el) continue;
      if (el.type === 'checkbox') el.checked = v === true; else el.value = v;
    }
  } catch (e) { /* ignore */ }
}
// Old saved keys for inputs that no longer exist are skipped by loadSettings and dropped on the next save.
function saveSettings() {
  const ids = ['s-fcut', 's-ncut', 's-fdep', 's-ndep', 'p-gold-a', 'p-gold-n', 'p-gold-h', 'p-horde', 'p-reserve', 'p-relist-h', 'p-arriving', 'p-minroi', 'p-minprofit', 'p-maxqty', 'p-exp', 'g-name', 'g-mode', 'g-budget', 'g-where', 'g-ahead'];
  const s = {};
  for (const id of ids) { const el = document.getElementById(id); if (el) s[id] = el.type === 'checkbox' ? el.checked : el.value; }
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}
// AH cuts from Setup & status (plan.js and ledger.js read fcut and ncut).
function fees() {
  return {
    fcut: (num($('#s-fcut').value) ?? 5) / 100,
    ncut: (num($('#s-ncut').value) ?? 15) / 100,
  };
}

// Horde controls only show once the addon has seen a Horde character (or Horde routes are already
// switched on, so you can switch them off). The server keeps collecting Horde prices either way.
function hasHorde() {
  const chars = typeof ledgerChars === 'function' ? ledgerChars() : [];
  const el = document.getElementById('p-horde');
  return chars.some((c) => c.faction === 'Horde') || (!!el && el.value === 'on');
}
function syncHorde() {
  const on = hasHorde();
  $('#p-horde-wrap').hidden = !on;
  $('.horde-only').hidden = !on || $('#p-horde').value !== 'on';
  const sel = $('#my-house'), opt = sel && sel.querySelector('option[value="h"]');
  if (opt) {
    opt.hidden = !on; opt.disabled = !on;
    if (!on && sel.value === 'h') sel.value = 'a';
  }
  return on;
}

// Deposit per unit for listing one item on house `to` (minimum 1 copper per listing).
// `dep` is {f, n} as from deposits24() in plan.js.
function depositFor(r, to, dep) {
  const rate = to === 'n' ? dep.n : dep.f;
  return Math.max(1, Math.round((r.sell || 0) * rate));
}

// ------------------------------------------------------------------ tables

function renderTable(elId, columns, rows, defaultSort, onClick) {
  const el = document.getElementById(elId);
  const sort = state.sort[elId] || defaultSort;
  const col = columns.find((c) => c.key === sort.key) || columns[0];
  const val = col.sort || (() => 0);
  rows.sort((x, y) => {
    const a = val(x), b = val(y);
    if (typeof a === 'string' || typeof b === 'string') return sort.dir * String(a || '').localeCompare(String(b || ''));
    return sort.dir * ((a ?? -Infinity) - (b ?? -Infinity));
  });
  const limit = state.limit[elId] || 200;
  if (!rows.length) { el.innerHTML = '<div class="empty">Nothing matches these filters right now.</div>'; return; }
  const head = columns.map((c) => `<th class="${c.l ? 'l' : ''} ${c.key === sort.key ? 'sorted' : ''}" data-key="${c.key}" title="${esc(c.title || '')}">${c.label}${c.key === sort.key ? (sort.dir < 0 ? ' ▾' : ' ▴') : ''}</th>`).join('');
  const body = rows.slice(0, limit).map((row, i) =>
    `<tr data-i="${i}">${columns.map((c) => `<td class="${c.l ? 'l' : ''} ${c.cls ? c.cls(row) : ''}">${c.render(row)}</td>`).join('')}</tr>`).join('');
  const more = rows.length > limit ? `<div class="more">Showing ${limit} of ${rows.length.toLocaleString()}<button class="btn" data-more>Show more</button></div>` : `<div class="more">${rows.length.toLocaleString()} rows</div>`;
  el.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${more}`;
  el.querySelectorAll('th').forEach((th) => th.addEventListener('click', () => {
    const k = th.dataset.key;
    const cur = state.sort[elId] || defaultSort;
    state.sort[elId] = { key: k, dir: cur.key === k ? -cur.dir : -1 };
    renderTab();
  }));
  el.querySelectorAll('tbody tr').forEach((tr) => tr.addEventListener('click', () => onClick(rows[+tr.dataset.i])));
  const mb = el.querySelector('[data-more]');
  if (mb) mb.addEventListener('click', () => { state.limit[elId] = limit + 300; renderTab(); });
}

function renderStatus() {
  if (typeof renderHowTo === 'function') renderHowTo();
  if (typeof loadShare === 'function') loadShare();
  const s = state.status;
  if (!s) return;
  const rows = s.houses.map((h) => `<tr><td>${dot(h.key)} ${esc(h.label)}</td><td>#${h.id}</td><td>${h.snapshots}</td><td>${h.lastTs ? new Date(h.lastTs * 1000).toLocaleString() : '—'}</td><td>${fmtInt(h.auctions)}</td><td>${fmtInt(h.items)}</td><td>${h.error ? `<span style="color:var(--critical)">${esc(h.error)}</span>` : 'OK'}</td></tr>`).join('');
  $('#status-body').innerHTML = `
    <p class="small muted">Region <b>${esc(s.region.toUpperCase())}</b> · ruleset <b>${s.ruleset}</b> · polling every ${s.pollMinutes} min · next poll ${s.nextPoll ? new Date(s.nextPoll * 1000).toLocaleTimeString() : '—'} · item names ${fmtInt(s.itemsNamed ?? s.itemsCached)} of ${fmtInt(s.itemsCached + (s.itemsPending || 0))}${s.itemsPending ? `, ${fmtInt(s.itemsPending)} still loading` : ''}${s.iconsPending ? ` · ${fmtInt(s.iconsPending)} icons loading` : ''}</p>
    <div class="table-wrap"><table class="status-table"><thead><tr><th>House</th><th>ID</th><th>Snapshots</th><th>Latest snapshot</th><th>Auctions</th><th>Items</th><th>State</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  $('#status-log').textContent = s.log.join('\n');
}

function renderHeader() {
  const s = state.status;
  if (!s) return;
  $('#demo-banner').hidden = !s.demo;
  const rs = { 1: 'PvP', 2: 'Normal', 3: 'Roleplay', 4: 'Hardcore', 15: 'RP-PvP' }[s.ruleset] || 'ruleset ' + s.ruleset;
  $('#scope').textContent = `${s.region.toUpperCase()} · ${rs}`;
  const horde = hasHorde();
  $('#house-chips').innerHTML = s.houses.filter((h) => horde || h.key !== 'h').map((h) =>
    `<span class="chip" title="${esc(h.label)} auction house #${h.id}">${dot(h.key)}${esc(HOUSES[h.key])} <span class="${h.error ? 'err' : 'muted'}">${h.error ? 'error' : ago(h.lastTs)}</span></span>`).join('');
}

function renderTab() {
  if (state.tab === 'status') { renderStatus(); return; }
  if (!state.market) return;
  if (state.tab === 'plan') renderPlan();
  else if (state.tab === 'gear') loadGear(false);
}

// ------------------------------------------------------------------ data loading

async function loadStatus() {
  const r = await fetch('/api/status');
  state.status = await r.json();
  renderHeader();
  if (state.tab === 'status') renderStatus();
}

async function loadMarket() {
  const r = await fetch('/api/market');
  state.market = await r.json();
  const s = state.status;
  state.marketMeta = s ? { cached: s.itemsCached, icons: s.iconsPending || 0 } : null;
  fillItemNames();
  renderTab();
  loadStats().catch((e) => console.error(e));
}

// Item names for the header search and the My listings box (one shared datalist).
function fillItemNames() {
  const names = $('#my-names');
  if (!names || !state.market || names.dataset.n === String(state.market.items.length)) return;
  names.innerHTML = state.market.items.filter((r) => r.name).map((r) => `<option value="${esc(r.name)}">`).join('');
  names.dataset.n = String(state.market.items.length);
}

// ------------------------------------------------------------------ item search (header)

// An item by id or full name (several items can share a name: take the one with most listed).
// `loose` also takes the first name that starts with, then contains, the text.
function findItem(text, loose) {
  const items = state.market ? state.market.items : [];
  const t = String(text || '').trim().toLowerCase();
  if (!t) return null;
  if (/^\d+$/.test(t)) { const r = items.find((x) => String(x.id) === t); if (r) return r; }
  const listed = (r) => ['a', 'h', 'n'].reduce((a, k) => a + (r[k] ? r[k][QTY] || 0 : 0), 0);
  const best = (list) => (list.length ? list.reduce((a, b) => (listed(b) > listed(a) ? b : a)) : null);
  const named = items.filter((x) => x.name);
  const exact = best(named.filter((x) => x.name.toLowerCase() === t));
  if (exact || !loose) return exact;
  const byLen = (list) => list.sort((a, b) => a.name.length - b.name.length || listed(b) - listed(a))[0] || null;
  return byLen(named.filter((x) => x.name.toLowerCase().startsWith(t))) || byLen(named.filter((x) => x.name.toLowerCase().includes(t)));
}

function initItemFind() {
  const el = $('#item-find');
  if (!el) return;
  const open = (loose) => {
    const r = findItem(el.value, loose);
    if (!r) {
      if (loose && el.value.trim()) {
        el.setCustomValidity(state.market ? `No item called “${el.value.trim()}” in the latest prices.` : 'Prices are still loading. Try again in a moment.');
        el.reportValidity();
      }
      return;
    }
    el.setCustomValidity('');
    el.value = '';
    el.blur();
    openDetail(r.id);
  };
  // picking a name from the list opens it; typing waits for Enter
  el.addEventListener('input', (e) => {
    el.setCustomValidity('');
    if (e.inputType == null || e.inputType === 'insertReplacementText') open(false);
  });
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); open(true); } });
}

function marketStale() {
  if (!state.market || !state.status) return true;
  const s = state.status;
  if (s.houses.some((h) => (state.market.ts[h.key] || 0) !== h.lastTs)) return true;
  // item names/icons arrive in the background: reload when a meaningful batch has landed
  const m = state.marketMeta;
  if (!m) return true;
  const icons = s.iconsPending || 0;
  if (s.itemsCached !== m.cached) return true;
  if (icons !== m.icons && (icons === 0 || m.icons - icons >= 750)) return true;
  return false;
}

function metaLoading() {
  const s = state.status;
  return !!s && !s.demo && ((s.itemsPending || 0) > 0 || (s.iconsPending || 0) > 0);
}

async function tick() {
  try {
    await loadStatus();
    if (marketStale()) await loadMarket();
  } catch (e) { console.error(e); }
}

function tickLoop() {
  // poll faster while item names and icons are still downloading
  setTimeout(async () => { await tick(); tickLoop(); }, metaLoading() ? 8000 : 60000);
}

// ------------------------------------------------------------------ item detail

async function openDetail(id, days) {
  const d = state.detail && state.detail.id === id ? state.detail : { id, days: 7, metric: 2 };
  if (days) d.days = days;
  state.detail = d;
  $('#detail').hidden = false;
  const r = await fetch(`/api/item?id=${id}&days=${d.days}`);
  d.data = await r.json();
  renderDetail();
}

function renderDetail() {
  const d = state.detail;
  if (!d || !d.data) return;
  const row = state.market.items.find((i) => i.id === d.id) || { id: d.id };
  const meta = d.data.meta || {};
  const name = row.name || meta.name || `Item #${d.id}`;
  const icon = row.icon ? `<img src="${esc(row.icon)}" alt="">` : '<span class="ph"></span>';
  const link = state.market.demo ? '' : `<a href="https://www.wowhead.com/classic/item=${d.id}" target="_blank" rel="noopener">Look up on Wowhead ↗</a>`;
  $('#detail-head').innerHTML = `<h2>${icon}<span class="q-${esc(row.q || 'COMMON')}">${esc(name)}</span></h2>
    <div class="sub">${esc([row.cls, row.sub].filter(Boolean).join(' · '))}${row.sell ? ` · vendor pays ${money(row.sell)}` : ''} · id ${d.id} ${link ? ' · ' + link : ''}</div>`;

  // Horde only once a Horde character exists (hasHorde)
  const keys = hasHorde() ? ['a', 'h', 'n'] : ['a', 'n'];
  $('#detail-cards').classList.toggle('two', keys.length === 2);
  $('#detail-cards').innerHTML = keys.map((k) => {
    const s = row[k];
    const body = s ? `<dl>
        <dt>Lowest</dt><dd>${s[QTY] ? money(s[MIN]) : '—'}</dd>
        <dt>Market</dt><dd>${s[QTY] ? money(s[MKT]) : '—'}</dd>
        <dt>7-day avg</dt><dd>${s[AVG7] ? money(s[AVG7]) : '—'}</dd>
        <dt>Units listed</dt><dd>${fmtInt(s[QTY])} <span class="muted">(${fmtInt(s[CNT])} auctions)</span></dd>
        <dt>Sold/day est.</dt><dd>${s[SOLD] ? s[SOLD].toFixed(1) : '—'}</dd>
      </dl>` : '<div class="muted">Not listed in the last 7 days</div>';
    return `<div class="hcard"><div class="hname">${dot(k)}${HOUSES[k]}</div>${body}</div>`;
  }).join('');

  document.querySelectorAll('#d-range button').forEach((b) => b.classList.toggle('on', +b.dataset.days === d.days));
  document.querySelectorAll('#d-metric button').forEach((b) => b.classList.toggle('on', +b.dataset.m === d.metric));

  const series = (idx, filterZero) => keys.map((k) => ({
    key: k, label: HOUSES[k], color: COLORS[k], dash: DASH[k],
    pts: (d.data.series[k] || []).filter((p) => !filterZero || p[idx] > 0).map((p) => [p[0], p[idx]]),
  }));
  lineChart($('#chart-price'), series(d.metric, true), { fmt: moneyText, zero: false });
  lineChart($('#chart-qty'), series(4, false), { fmt: fmtInt, zero: true, height: 170 });
  lineChart($('#chart-sold'), series(6, false), { fmt: fmtInt, zero: true, height: 150 });
}

// ------------------------------------------------------------------ chart

function niceTicks(lo, hi, n) {
  if (hi <= lo) hi = lo + 1;
  const raw = (hi - lo) / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
  const out = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 0.001; v += step) out.push(v);
  return out;
}

function lineChart(el, series, opt) {
  const all = series.flatMap((s) => s.pts);
  if (!all.length) { el.innerHTML = '<div class="nodata">No data in this range yet. History builds up with every snapshot the collector saves.</div>'; return; }
  const W = Math.max(320, el.clientWidth || 800), H = opt.height || 230;
  const m = { l: 74, r: 78, t: 8, b: 24 };
  const xs = all.map((p) => p[0]), ys = all.map((p) => p[1]);
  let x0 = Math.min(...xs), x1 = Math.max(...xs);
  if (x1 === x0) { x0 -= 1800; x1 += 1800; }
  let y0 = opt.zero ? 0 : Math.min(...ys), y1 = Math.max(...ys);
  if (!opt.zero) { const pad = (y1 - y0) * 0.08 || y1 * 0.05 || 1; y0 = Math.max(0, y0 - pad); y1 += pad; }
  const ticks = niceTicks(y0, y1, 4);
  y0 = Math.min(y0, ticks[0]); y1 = Math.max(y1, ticks[ticks.length - 1]);
  const X = (t) => m.l + ((t - x0) / (x1 - x0)) * (W - m.l - m.r);
  const Y = (v) => H - m.b - ((v - y0) / (y1 - y0 || 1)) * (H - m.t - m.b);

  const span = x1 - x0;
  const xt = [];
  const stepX = span <= 2 * 86400 ? (span <= 86400 ? 4 * 3600 : 8 * 3600) : span <= 10 * 86400 ? 86400 : span <= 35 * 86400 ? 5 * 86400 : 10 * 86400;
  const tzOff = new Date().getTimezoneOffset() * 60;
  for (let t = Math.ceil((x0 - tzOff) / stepX) * stepX + tzOff; t <= x1; t += stepX) xt.push(t);
  const xLabel = (t) => {
    const dt = new Date(t * 1000);
    return stepX < 86400 ? dt.toLocaleTimeString([], { hour: 'numeric' }) : dt.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };

  let svg = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img">`;
  for (const v of ticks) svg += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--grid)" stroke-width="1"/><text x="${m.l - 8}" y="${Y(v) + 4}" fill="var(--text-secondary)" font-size="11" text-anchor="end">${esc(opt.fmt(v))}</text>`;
  for (const t of xt) svg += `<text x="${X(t)}" y="${H - 6}" fill="var(--text-secondary)" font-size="11" text-anchor="middle">${esc(xLabel(t))}</text>`;
  const labels = [];
  for (const s of series) {
    if (!s.pts.length) continue;
    const pts = [...s.pts].sort((a, b) => a[0] - b[0]);
    // break the line where a gap is more than 3× the typical spacing (item was not listed)
    let d = '', prev = null;
    const gapMax = Math.max(3 * 3600, (span / Math.max(1, pts.length)) * 4);
    for (const p of pts) { d += (prev && p[0] - prev[0] <= gapMax ? 'L' : 'M') + X(p[0]).toFixed(1) + ' ' + Y(p[1]).toFixed(1); prev = p; }
    svg += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" ${s.dash ? `stroke-dasharray="${s.dash}"` : ''}/>`;
    if (pts.length === 1) svg += `<circle cx="${X(pts[0][0])}" cy="${Y(pts[0][1])}" r="4" fill="${s.color}" stroke="var(--surface-1)" stroke-width="2"/>`;
    const last = pts[pts.length - 1];
    labels.push({ y: Y(last[1]), x: X(last[0]), text: s.label });
  }
  // direct labels at the line ends, nudged apart so they don't collide
  labels.sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) if (labels[i].y - labels[i - 1].y < 13) labels[i].y = labels[i - 1].y + 13;
  for (const l of labels) svg += `<text x="${Math.min(W - m.r + 6, l.x + 6)}" y="${l.y + 4}" fill="var(--text-primary)" font-size="11">${esc(l.text)}</text>`;
  svg += `<line class="xh" x1="0" x2="0" y1="${m.t}" y2="${H - m.b}" stroke="#777" stroke-width="1" visibility="hidden"/>`;
  svg += `<g class="hdots"></g><rect class="hit" x="${m.l}" y="0" width="${W - m.l - m.r}" height="${H}" fill="transparent"/></svg>`;

  const legend = `<div class="legend">${series.map((s) => `<span><span class="sw" style="border-color:${s.color};${s.dash ? 'border-top-style:dashed' : ''}"></span>${s.label}</span>`).join('')}</div>`;
  el.innerHTML = legend + svg;

  const svgEl = el.querySelector('svg'), xh = el.querySelector('.xh'), hd = el.querySelector('.hdots'), tip = $('#tooltip');
  const times = [...new Set(all.map((p) => p[0]))].sort((a, b) => a - b);
  el.querySelector('.hit').addEventListener('mousemove', (ev) => {
    const rect = svgEl.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * W;
    const t = x0 + ((px - m.l) / (W - m.l - m.r)) * (x1 - x0);
    let best = times[0];
    for (const x of times) if (Math.abs(x - t) < Math.abs(best - t)) best = x;
    xh.setAttribute('x1', X(best)); xh.setAttribute('x2', X(best)); xh.setAttribute('visibility', 'visible');
    let dots = '', rowsHtml = '';
    for (const s of series) {
      const p = s.pts.find((q) => q[0] === best);
      if (p) dots += `<circle cx="${X(p[0])}" cy="${Y(p[1])}" r="4.5" fill="${s.color}" stroke="var(--surface-1)" stroke-width="2"/>`;
      rowsHtml += `<div class="tt-r"><span><span class="dot ${s.key}"></span>${s.label}</span><span>${p ? esc(opt.fmt(p[1])) : '—'}</span></div>`;
    }
    hd.innerHTML = dots;
    tip.innerHTML = `<div class="tt-h">${new Date(best * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</div>${rowsHtml}`;
    tip.hidden = false;
    const tx = ev.clientX + 16, ty = ev.clientY + 12;
    tip.style.left = Math.min(tx, window.innerWidth - tip.offsetWidth - 10) + 'px';
    tip.style.top = Math.min(ty, window.innerHeight - tip.offsetHeight - 10) + 'px';
  });
  el.querySelector('.hit').addEventListener('mouseleave', () => { xh.setAttribute('visibility', 'hidden'); hd.innerHTML = ''; tip.hidden = true; });
}

// ------------------------------------------------------------------ wiring

function init() {
  loadSettings();
  initMyListings();
  initLedger();
  initGear();
  initItemFind();
  if (typeof initShare === 'function') initShare();
  syncHorde();
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
    state.tab = b.dataset.tab;
    document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.id !== 'tab-' + state.tab; });
    renderTab();
  }));
  const rerender = () => { saveSettings(); state.limit = {}; renderHeader(); renderTab(); };
  document.querySelectorAll('.filters input, .filters select, #tab-status input:not(.sh-in), #tab-status select').forEach((el) => el.addEventListener('input', rerender));
  $('#refresh-btn').addEventListener('click', async () => {
    $('#refresh-btn').textContent = 'Pulling…';
    await fetch('/api/refresh', { method: 'POST' });
    setTimeout(() => { $('#refresh-btn').textContent = 'Pull now'; tick(); }, 4000);
  });
  $('#detail-close').addEventListener('click', () => { $('#detail').hidden = true; });
  $('#detail').addEventListener('click', (e) => { if (e.target.id === 'detail') $('#detail').hidden = true; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#detail').hidden = true; });
  $('#d-range').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b && state.detail) openDetail(state.detail.id, +b.dataset.days); });
  $('#d-metric').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b && state.detail) { state.detail.metric = +b.dataset.m; renderDetail(); } });
  window.addEventListener('resize', () => { if (!$('#detail').hidden) renderDetail(); });
  tick().then(tickLoop);
}

init();
