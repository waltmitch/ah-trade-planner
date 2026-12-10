'use strict';

// The shared copy of the dashboard (a static site): only that copy loads this file, right before plan.js.
// The site's data are files locked with the site password (d/*.bin, see ShareCrypto in AhServer.cs).
// This file asks for the password, then answers the page's /api/... requests from those files, so the
// rest of the page works unchanged. It also reads your partner's "taken" list (what they list or plan to
// trade), so this planner never suggests the same items, and lets you load your own AltLedger file.
// Everything is kept inside the function below; the page sees window.HOSTED, takenSet() and takenInfo().

window.HOSTED = true;
document.documentElement.classList.add('hosted');

(function () {
  const realFetch = window.fetch.bind(window);
  const KEY_STORE = 'forever-ah-site-key';        // the key made from the password (never the password)
  const LEDGER_STORE = 'forever-ah-hosted-ledger'; // the last AltLedger file you loaded, already read
  const ALLIANCE = 'Stormwind / Ironforge';        // Ironforge shares the Alliance auction house
  const utf8 = new TextEncoder();
  const $ = (s) => document.querySelector(s);
  const nowS = () => Math.floor(Date.now() / 1000);
  const since = (t) => {
    if (!t) return 'at an unknown time';
    const s = Math.max(0, Date.now() / 1000 - t);
    return s < 90 ? 'just now' : s < 5400 ? Math.round(s / 60) + 'm ago' : s < 172800 ? Math.round(s / 3600) + 'h ago' : Math.round(s / 86400) + 'd ago';
  };

  // ------------------------------------------------------------------ crypto (same format as ShareCrypto)

  const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); };
  const fromB64 = (t) => { const s = atob(t); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };

  // a wrong password (or data locked with another one): the check code doesn't match
  class BadKey extends Error {}

  let saltP = null;
  const salt = () => saltP || (saltP = crypto.subtle.digest('SHA-256', utf8.encode('forever-ah-share/v1')).then((h) => new Uint8Array(h).slice(0, 16)));

  // PBKDF2-HMAC-SHA256, 64 bytes: the first 32 decrypt (AES-256-CBC), the last 32 check (HMAC-SHA256)
  async function derive(password, iterations) {
    const base = await crypto.subtle.importKey('raw', utf8.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: await salt(), iterations }, base, 512);
    return new Uint8Array(bits);
  }
  async function importKeys(raw) {
    return {
      raw,
      aes: await crypto.subtle.importKey('raw', raw.slice(0, 32), { name: 'AES-CBC' }, false, ['decrypt']),
      mac: await crypto.subtle.importKey('raw', raw.slice(32, 64), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']),
    };
  }
  // blob = iv (16) || ciphertext || mac (32); the mac is checked before anything is decrypted
  async function open(keys, buf) {
    const b = new Uint8Array(buf);
    if (b.length < 16 + 16 + 32) throw new Error('the file is damaged (too short)');
    const body = b.subarray(0, b.length - 32);
    if (!(await crypto.subtle.verify('HMAC', keys.mac, b.subarray(b.length - 32), body))) throw new BadKey('wrong password');
    const gz = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: b.subarray(0, 16) }, keys.aes, b.subarray(16, b.length - 32));
    const plain = await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    return new TextDecoder().decode(plain);
  }

  // ------------------------------------------------------------------ password gate

  let keys = null;
  let unlock = null;
  let unlocked = new Promise((r) => { unlock = r; });

  // d/key.json is read once and kept; fresh = drop that copy and read it again, past any cache on the way
  // (the site is rebuilt with the new check when the password changes)
  let keyInfoP = null;
  const keyInfo = (fresh) => {
    if (fresh) keyInfoP = null;
    return keyInfoP || (keyInfoP = realFetch(fresh ? `d/key.json?t=${Date.now()}` : 'd/key.json', { cache: 'no-cache' })
      .then((r) => { if (!r.ok) throw new Error(`d/key.json answered ${r.status}`); return r.json(); })
      .catch((e) => { keyInfoP = null; throw e; }));
  };
  const iterOf = (ki) => Number(ki.iter) || 150000;
  async function keysMatch(k) {
    const ki = await keyInfo();
    try { return (await open(k, fromB64(ki.check))) === 'ok'; } catch (e) { if (e instanceof BadKey) return false; throw e; }
  }

  function savedKey() { return localStorage.getItem(KEY_STORE) || sessionStorage.getItem(KEY_STORE); }
  function forgetKey() { localStorage.removeItem(KEY_STORE); sessionStorage.removeItem(KEY_STORE); }

  function buildGate() {
    const g = document.createElement('div');
    g.id = 'gate'; g.className = 'gate'; g.hidden = true;
    g.setAttribute('role', 'dialog'); g.setAttribute('aria-modal', 'true'); g.setAttribute('aria-labelledby', 'gate-h');
    g.innerHTML = `<form class="gate-box" id="gate-form" novalidate>
      <h1 id="gate-h">AH Trade Planner</h1>
      <p class="muted small">This page is shared privately. Enter the password you were given.</p>
      <input type="text" name="username" value="trade-planner" autocomplete="username" hidden aria-hidden="true" tabindex="-1">
      <label for="gate-pw">Password</label>
      <input id="gate-pw" name="password" type="password" autocomplete="current-password" required aria-describedby="gate-err">
      <label class="gate-keep"><input type="checkbox" id="gate-keep" checked> Remember it on this device</label>
      <button class="btn" type="submit" id="gate-go">Unlock</button>
      <p id="gate-err" class="gate-err" role="alert" aria-live="assertive"></p>
    </form>`;
    document.body.appendChild(g);
    $('#gate-form').addEventListener('submit', (e) => { e.preventDefault(); tryPassword(); });
  }
  // everything behind the gate is out of reach (keyboard and screen readers) while it shows
  function setInert(on) {
    for (const el of document.body.children) if (el.id !== 'gate' && el.tagName !== 'SCRIPT') el.inert = on;
  }
  function showGate(msg) {
    const g = $('#gate');
    g.hidden = false;
    setInert(true);
    $('#gate-err').textContent = msg || '';
    const pw = $('#gate-pw');
    pw.value = '';
    pw.setAttribute('aria-invalid', msg ? 'true' : 'false');
    pw.focus();
  }
  function hideGate() { $('#gate').hidden = true; setInert(false); }

  async function tryPassword() {
    const pw = $('#gate-pw'), go = $('#gate-go'), err = $('#gate-err');
    if (!pw.value) { err.textContent = 'Type the password first.'; pw.setAttribute('aria-invalid', 'true'); pw.focus(); return; }
    go.disabled = true; go.textContent = 'Checking…'; err.textContent = '';
    try {
      const ki = await keyInfo();
      let raw = await derive(pw.value, iterOf(ki));
      let k = await importKeys(raw);
      let ok = await keysMatch(k);
      if (!ok) {
        // the check we hold may be from before the password changed: read it again once before saying no
        const ki2 = await keyInfo(true);
        if (iterOf(ki2) !== iterOf(ki)) { raw = await derive(pw.value, iterOf(ki2)); k = await importKeys(raw); }
        ok = await keysMatch(k);
      }
      if (!ok) {
        err.textContent = 'That password doesn’t match. Check it and try again.';
        pw.setAttribute('aria-invalid', 'true'); pw.select(); pw.focus();
        return;
      }
      forgetKey();
      ($('#gate-keep').checked ? localStorage : sessionStorage).setItem(KEY_STORE, toB64(raw));
      opened(k);
    } catch (e) {
      err.textContent = `Couldn’t check the password: ${e.message || e}. Check your connection and try again.`;
    } finally {
      go.disabled = false; go.textContent = 'Unlock';
    }
  }

  function opened(k) {
    keys = k;
    hideGate();
    unlock();
    startTaken();
  }

  // Data locked with another password (it was changed): ask again, then carry on where it stopped.
  // Only the request that used the current key does this, so a late failure can't undo a new unlock.
  function relock(used, msg) {
    if (!keys || keys !== used) return;
    keys = null;
    forgetKey();
    keyInfoP = null; // the check we hold is for the old password: the gate reads it again
    unlocked = new Promise((r) => { unlock = r; });
    showGate(msg);
  }

  async function start() {
    buildGate();
    const saved = savedKey();
    if (saved) {
      let k = null;
      try { k = await importKeys(fromB64(saved)); } catch (e) { forgetKey(); }
      if (k) {
        let ok = true;
        // offline or the check file is missing: trust the saved key; the data files check it again anyway
        try { ok = await keysMatch(k); } catch (e) { ok = true; }
        if (ok) { opened(k); return; }
        forgetKey();
        keyInfoP = null;
        showGate('The password has changed. Enter the new one.');
        return;
      }
    }
    showGate('');
  }

  // ------------------------------------------------------------------ the page's /api requests

  // Decrypted files for the current data: market, stats, outcomes and item buckets are read once,
  // and dropped together when the status says new snapshots arrived (the site is rebuilt hourly).
  const files = new Map();
  let gen = '';
  async function getFile(name, fresh) {
    for (;;) {
      await unlocked;
      const k = keys;
      if (!fresh && files.has(name)) {
        try { return await files.get(name); } catch (e) { /* that attempt failed: read it again below */ }
      }
      const p = (async () => {
        const r = await realFetch('d/' + name, { cache: 'no-cache' });
        if (!r.ok) { const e = new Error(`d/${name} answered ${r.status}`); e.status = r.status; throw e; }
        return JSON.parse(await open(k, await r.arrayBuffer()));
      })();
      if (!fresh) files.set(name, p);
      try {
        return await p;
      } catch (e) {
        if (files.get(name) === p) files.delete(name);
        if (e instanceof BadKey) { relock(k, 'The password has changed. Enter the new one.'); continue; }
        throw e;
      }
    }
  }
  function newData(status) {
    const sig = JSON.stringify([(status.houses || []).map((h) => [h.key, h.lastTs]), status.itemsCached]);
    if (sig !== gen) { if (gen) files.clear(); gen = sig; }
  }

  const reply = (x, status) => new Response(JSON.stringify(x), { status: status || 200, headers: { 'Content-Type': 'application/json' } });

  const ROUTES = {
    '/api/status': async () => { const s = await getFile('status.bin', true); newData(s); return reply(s); },
    '/api/market': async () => reply(await getFile('market.bin')),
    // the 48h window "as of" yesterday is the one the site built for the self-test (whatever asOf asks)
    '/api/stats': async (q) => reply(await getFile(q.get('asOf') || q.get('hours') === '48' ? 'statspast.bin' : 'stats72.bin')),
    '/api/outcomes': async (q) => {
      const o = await getFile('outcomes.bin');
      const items = {};
      for (const id of String(q.get('ids') || '').split(',')) if (o.items && o.items[id]) items[id] = o.items[id];
      return reply({ snaps: o.snaps || {}, items });
    },
    '/api/item': async (q) => {
      const id = parseInt(q.get('id'), 10) || 0;
      let days = parseInt(q.get('days'), 10);
      if (!(days > 0)) days = 7;
      let bucket = {};
      try { bucket = await getFile(`items/${id % 128}.bin`); } catch (e) { if (e.status !== 404) throw e; }
      const it = bucket[String(id)] || {};
      const from = nowS() - days * 86400;
      const series = {};
      for (const k of ['a', 'h', 'n']) series[k] = ((it.series || {})[k] || []).filter((p) => p[0] >= from);
      return reply({ id, meta: it.meta || null, days, series });
    },
    '/api/ledger': async () => { await unlocked; return reply(await ledgerAnswer()); },
    '/api/itemstats': async () => { await unlocked; return reply({}); },
    '/api/character': async () => reply({ error: 'Not available on the shared site' }, 404),
    '/api/refresh': async () => reply({ ok: true }),
  };

  window.fetch = function (input, init) {
    let u = null;
    try { u = new URL(typeof input === 'string' ? input : input.url, location.href); } catch (e) { u = null; }
    const route = u && u.origin === location.origin ? ROUTES[u.pathname] : null;
    if (!route) return realFetch(input, init);
    return route(u.searchParams);
  };

  // ------------------------------------------------------------------ your partner's "taken" list

  const taken = { items: [], at: 0, ok: false, err: null, sig: '', started: false };
  let siteP = null;
  const siteInfo = () => siteP || (siteP = realFetch('d/site.json', { cache: 'no-cache' })
    .then((r) => { if (!r.ok) throw new Error(`d/site.json answered ${r.status}`); return r.json(); })
    .catch((e) => { siteP = null; throw e; }));
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

  // item@house pairs your partner has listed or plans to trade, still counting now
  window.takenSet = function () {
    const now = nowS();
    return new Set(taken.items.filter((x) => x && Number(x.u) > now).map((x) => x.id + '@' + x.h));
  };
  window.takenInfo = function () {
    return { count: window.takenSet().size, at: taken.at, ok: taken.ok, err: taken.err };
  };

  async function loadTaken() {
    try {
      await unlocked;
      const k = keys;
      // the owner's PC publishes it to the repository; served locally, the test copy sits next to the data
      let url = 'd/taken.bin';
      if (!LOCAL) {
        const s = await siteInfo();
        if (!s.repo) throw new Error('no repository set for this site');
        url = `https://raw.githubusercontent.com/${s.repo}/main/shared/taken.bin?t=${Math.floor(Date.now() / 300000)}`;
      }
      const r = await realFetch(url, { cache: 'no-cache' });
      if (r.status === 404) { taken.items = []; taken.at = 0; taken.ok = false; taken.err = 'missing'; }
      else if (!r.ok) throw new Error(`answered ${r.status}`);
      else {
        const j = JSON.parse(await open(k, await r.arrayBuffer()));
        taken.items = Array.isArray(j.items) ? j.items : [];
        taken.at = Number(j.at) || 0;
        taken.ok = true; taken.err = null;
      }
    } catch (e) {
      // keep the last good list: it still holds until its times run out
      taken.err = e instanceof BadKey ? 'it’s locked with a different password' : (e.message || String(e));
    }
    const info = window.takenInfo();
    const sig = [info.ok, info.at, info.err, [...window.takenSet()].sort().join(',')].join('|');
    if (sig !== taken.sig) {
      taken.sig = sig;
      if (typeof renderPlan === 'function' && typeof state !== 'undefined' && state.tab === 'plan') renderPlan();
    }
  }
  function startTaken() {
    if (taken.started) return;
    taken.started = true;
    loadTaken();
    setInterval(loadTaken, 5 * 60 * 1000);
  }

  // ------------------------------------------------------------------ your own AltLedger file

  // Reads a WoW SavedVariables file like the dashboard's server does (LuaSaved in AhServer.cs):
  // "Name = value" statements of Lua literals. A table keyed 1..n becomes a list; any other an object.
  function luaSaved(s) {
    let i = 0;
    const isDigit = (c) => c >= '0' && c <= '9';
    const isWord = (c) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);
    const isWordStart = (c) => c !== undefined && /[\p{L}_]/u.test(c);
    const err = (what) => new Error(`Lua parse: ${what} at character ${i}`);
    const skip = () => {
      while (i < s.length) {
        const c = s[i];
        if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || /\s/.test(c)) { i++; continue; }
        if (c === '-' && s[i + 1] === '-') {
          if (s[i + 2] === '[' && s[i + 3] === '[') { const end = s.indexOf(']]', i + 4); i = end < 0 ? s.length : end + 2; }
          else { const nl = s.indexOf('\n', i); i = nl < 0 ? s.length : nl; }
          continue;
        }
        break;
      }
    };
    const expect = (c) => { if (s[i] !== c) throw err(`expected '${c}'`); i++; };
    const ident = () => { const st = i; while (i < s.length && isWord(s[i])) i++; if (i === st) throw err('expected a name'); return s.slice(st, i); };
    const num = () => {
      const st = i;
      if (s[i] === '-') i++;
      while (i < s.length && (isWord(s[i]) || s[i] === '.' || ((s[i] === '+' || s[i] === '-') && (s[i - 1] === 'e' || s[i - 1] === 'E')))) i++;
      const t = s.slice(st, i);
      if (/^-?0x/.test(t)) {
        const neg = t[0] === '-', v = parseInt(t.slice(neg ? 3 : 2), 16);
        if (isNaN(v)) throw err(`bad number '${t}'`);
        return neg ? -v : v;
      }
      if (t === 'inf' || t === '1.#INF') return Number.MAX_VALUE;
      const v = Number(t);
      if (!/^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t) || isNaN(v)) throw err(`bad number '${t}'`);
      return v;
    };
    const ESC = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '\n': '\n' };
    const str = () => {
      const q = s[i++];
      const out = [];
      for (;;) {
        // copy the plain run up to the next quote or backslash in one go
        let j = i;
        while (j < s.length && s[j] !== q && s[j] !== '\\') j++;
        if (j > i) out.push(s.slice(i, j));
        i = j;
        if (i >= s.length) throw err('unterminated string');
        const c = s[i++];
        if (c === q) break;
        if (i >= s.length) throw err('unterminated string');
        const e = s[i++];
        if (e in ESC) out.push(ESC[e]);
        else if (e === '\r') { out.push('\n'); if (s[i] === '\n') i++; }
        else if (isDigit(e)) {
          let v = +e, n = 1;
          while (n < 3 && i < s.length && isDigit(s[i])) { v = v * 10 + (+s[i++]); n++; }
          out.push(String.fromCharCode(v));
        } else out.push(e); // \\ \" \' and anything else
      }
      return out.join('');
    };
    const value = () => {
      skip();
      if (i >= s.length) throw err('unexpected end');
      const c = s[i];
      if (c === '{') return table();
      if (c === '"' || c === "'") return str();
      if (c === '-' || c === '.' || isDigit(c)) return num();
      const w = ident();
      if (w === 'true') return true;
      if (w === 'false') return false;
      if (w === 'nil') return null;
      throw err(`unexpected '${w}'`);
    };
    const table = () => {
      expect('{');
      const dict = new Map();
      let next = 1;
      for (;;) {
        skip();
        if (i >= s.length) throw err('unterminated table');
        if (s[i] === '}') { i++; break; }
        let key;
        if (s[i] === '[') {
          i++;
          key = value();
          skip(); expect(']');
          skip(); expect('=');
        } else if (isWordStart(s[i])) {
          // "name = value", or a bare list value such as true
          const save = i;
          const w = ident();
          skip();
          if (s[i] === '=' && s[i + 1] !== '=') { i++; key = w; } else { i = save; key = next; }
        } else key = next;
        const val = value();
        if (key === next) next++;
        const k = typeof key === 'boolean' ? (key ? 'True' : 'False') : String(key);
        if (val !== null && k !== '__proto__') dict.set(k, val);
        skip();
        if (s[i] === ',' || s[i] === ';') i++;
      }
      // 1..n with no gaps: a list
      let isList = dict.size > 0;
      for (let n = 1; isList && n <= dict.size; n++) if (!dict.has(String(n))) isList = false;
      if (isList) { const list = []; for (let n = 1; n <= dict.size; n++) list.push(dict.get(String(n))); return list; }
      const o = {};
      for (const [k, v] of dict) o[k] = v;
      return o;
    };
    const vars = {};
    for (;;) {
      skip();
      if (i >= s.length) break;
      const name = ident();
      skip(); expect('=');
      const v = value();
      if (name !== '__proto__') vars[name] = v;
      skip();
      if (s[i] === ';') i++;
    }
    return vars;
  }

  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  function readLedgerText(text) {
    const db = luaSaved(text).AltLedgerDB;
    if (!isObj(db)) throw new Error('AltLedgerDB not found in the file');
    const chars = {};
    if (isObj(db.chars)) for (const [k, c] of Object.entries(db.chars)) if (isObj(c)) chars[k] = c;
    return { chars, clientInterface: db.clientInterface == null ? null : db.clientInterface, addonVersion: db.addonVersion == null ? null : db.addonVersion };
  }

  // { name, modified, readAt, chars, clientInterface, addonVersion, error? }; kept here only if storage is full
  let ledgerMem = null;
  function savedLedger() {
    if (ledgerMem) return ledgerMem;
    try { const v = JSON.parse(localStorage.getItem(LEDGER_STORE) || 'null'); return isObj(v) ? v : null; } catch (e) { return null; }
  }
  function saveLedger(v) {
    ledgerMem = null;
    try { localStorage.setItem(LEDGER_STORE, JSON.stringify(v)); } catch (e) { ledgerMem = v; }
  }

  async function takeFile(f) {
    const base = { name: f.name, modified: Math.floor(f.lastModified / 1000), readAt: nowS() };
    try {
      saveLedger({ ...base, ...readLedgerText(await f.text()) });
    } catch (e) {
      // a bad read keeps the characters read before, with the reason shown
      const prev = savedLedger() || {};
      saveLedger({ ...prev, ...base, chars: prev.chars || {}, error: `Couldn’t read ${f.name}: ${e.message || e}` });
    }
  }

  // The same answer the dashboard's server gives for /api/ledger (Ledger() in AhServer.cs).
  async function ledgerAnswer() {
    await rereadLedger(false);
    renderImport(); // keeps its "read … ago" current
    const s = savedLedger();
    const now = nowS();
    if (!s) return { found: false, files: [], chars: {}, clientInterface: null, addonVersion: null, searched: [], now };
    const file = { path: s.name || 'AltLedger.lua', modified: s.modified || 0 };
    if (s.error) file.error = s.error;
    return { found: true, files: [file], chars: s.chars || {}, clientInterface: s.clientInterface == null ? null : s.clientInterface, addonVersion: s.addonVersion == null ? null : s.addonVersion, searched: [], now };
  }

  // Where the browser can keep a file handle (Chrome, Edge), the file is read again on every refresh
  // while you allow it; elsewhere you load it again after playing.
  const imp = { handle: undefined, perm: '' };
  function idb(mode, fn) {
    return new Promise((res, rej) => {
      const rq = indexedDB.open('forever-ah-hosted', 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore('h');
      rq.onerror = () => rej(rq.error);
      rq.onsuccess = () => {
        const db = rq.result, tx = db.transaction('h', mode), r = fn(tx.objectStore('h'));
        tx.oncomplete = () => { db.close(); res(r ? r.result : undefined); };
        tx.onerror = () => { db.close(); rej(tx.error); };
      };
    });
  }
  async function getHandle() {
    if (imp.handle === undefined) {
      imp.handle = null;
      if (window.showOpenFilePicker && window.indexedDB) {
        try { imp.handle = (await idb('readonly', (st) => st.get('ledger'))) || null; } catch (e) { imp.handle = null; }
      }
    }
    return imp.handle;
  }
  async function rereadLedger(ask) {
    const h = await getHandle();
    if (!h) return;
    let perm = 'denied';
    try {
      perm = await h.queryPermission({ mode: 'read' });
      if (perm !== 'granted' && ask) perm = await h.requestPermission({ mode: 'read' });
    } catch (e) { perm = 'denied'; }
    imp.perm = perm;
    if (perm === 'granted') {
      try {
        const f = await h.getFile();
        const s = savedLedger();
        if (!s || s.error || s.name !== f.name || s.modified !== Math.floor(f.lastModified / 1000)) await takeFile(f);
      } catch (e) {
        // moved or deleted: keep what was read, and say so
        const prev = savedLedger();
        if (prev) saveLedger({ ...prev, error: `Couldn’t read ${prev.name || 'the file'} again: ${e.message || e}. Load it again.` });
      }
    }
    renderImport();
  }

  function refreshLedger() {
    renderImport();
    if (typeof loadLedger === 'function' && typeof afterLedger === 'function') loadLedger().then(afterLedger);
  }

  async function pickFile() {
    if (window.showOpenFilePicker) {
      let h;
      try {
        [h] = await window.showOpenFilePicker({ id: 'altledger', multiple: false, types: [{ description: 'AltLedger saved data (AltLedger.lua)', accept: { 'text/plain': ['.lua'] } }] });
      } catch (e) {
        if (e && e.name === 'AbortError') return; // cancelled
        $('#li-file').click(); // the picker isn't allowed here: use the plain file box
        return;
      }
      imp.handle = h; imp.perm = 'granted';
      try { await idb('readwrite', (st) => st.put(h, 'ledger')); } catch (e) { /* re-read only until reload */ }
      await takeFile(await h.getFile());
      refreshLedger();
    } else $('#li-file').click();
  }
  async function forgetFile() {
    localStorage.removeItem(LEDGER_STORE);
    ledgerMem = null;
    imp.handle = null; imp.perm = '';
    try { await idb('readwrite', (st) => st.delete('ledger')); } catch (e) { /* nothing kept */ }
    refreshLedger();
  }

  function renderImport() {
    const st = $('#li-status');
    if (!st) return;
    const s = savedLedger();
    $('#li-forget').hidden = !s;
    $('#li-again').hidden = !(imp.handle && imp.perm && imp.perm !== 'granted');
    $('#li-load').textContent = s ? 'Load a different file' : 'Load my AltLedger.lua';
    if (!s) { st.textContent = 'Nothing loaded yet. The file stays in this browser.'; return; }
    let t = `${s.name || 'AltLedger.lua'}, saved by the game ${since(s.modified)}, read ${since(s.readAt)}.`;
    if (imp.handle && imp.perm === 'granted') t += ' It’s read again every minute while this page is open.';
    else if (imp.handle) t += ' Click Read it again (the browser asks first) after you play, or load it again.';
    else t += ' Load it again after you play to update it.';
    st.textContent = t;
  }

  function buildImport() {
    const card = $('#ledger-card');
    if (!card) return;
    const intro = card.querySelector('p.muted');
    if (intro) intro.innerHTML = 'Gold, mailbox gold and auction listings for each of your characters, from the AltLedger addon’s saved file. Load it here: it stays in this browser and is never uploaded.';
    const box = document.createElement('div');
    box.className = 'ledger-import';
    box.innerHTML = `<button class="btn" type="button" id="li-load">Load my AltLedger.lua</button>
      <button class="btn" type="button" id="li-again" hidden>Read it again</button>
      <button class="btn mini" type="button" id="li-forget" hidden title="Remove the loaded file from this browser">Forget</button>
      <input type="file" id="li-file" accept=".lua" hidden aria-label="AltLedger.lua file">
      <span id="li-status" class="muted small" role="status"></span>`;
    card.insertBefore(box, $('#ledger'));
    $('#li-load').addEventListener('click', pickFile);
    $('#li-again').addEventListener('click', async () => { await rereadLedger(true); refreshLedger(); });
    $('#li-forget').addEventListener('click', forgetFile);
    $('#li-file').addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      imp.handle = null; imp.perm = '';
      try { await idb('readwrite', (st) => st.delete('ledger')); } catch (er) { /* nothing kept */ }
      await takeFile(f);
      refreshLedger();
    });
    renderImport();
  }

  // ------------------------------------------------------------------ page changes for the shared copy

  function adjustPage() {
    // no character profiles here, and nothing to pull: the site refreshes itself every hour
    for (const el of document.querySelectorAll('.tab[data-tab="gear"], #tab-gear, #refresh-btn, #share-card')) el.hidden = true;
    // the Alliance house is the same auction house in Stormwind and Ironforge
    const gold = $('#p-gold-a');
    if (gold && gold.parentElement && gold.parentElement.firstChild.nodeType === 3) gold.parentElement.firstChild.textContent = `Gold in ${ALLIANCE} (g) `;
    for (const o of document.querySelectorAll('#my-house option[value="a"], #g-where option[value="a"]')) o.textContent = ALLIANCE;
    const step = document.querySelector('#howto-steps li');
    if (step) step.textContent = `Your ${ALLIANCE} alt buys there and mails the items to your Booty Bay alt.`;
    buildImport();
    buildFooter();
  }

  function buildFooter() {
    const f = document.createElement('footer');
    f.className = 'site-foot';
    f.innerHTML = `<p>Auction data from Blizzard's Game Data API. Not affiliated with or endorsed by Blizzard Entertainment.</p>
      <p><button type="button" class="linkish" id="privacy-btn" aria-expanded="false" aria-controls="privacy">Privacy</button>
        · <button type="button" class="linkish" id="forget-pw">Forget password on this device</button></p>
      <div id="privacy" class="privacy small" hidden>
        <p>Your settings, the listings you type in and any AltLedger file you load stay in this browser. None of it is sent anywhere.</p>
        <p>The auction data is public game data from Blizzard, refreshed about every hour and kept for <span id="privacy-days">30</span> days.</p>
        <p>This page loads its own files, item icons from Blizzard’s image server, and your partner’s shared list of items they’re trading (from GitHub). GitHub Pages, which hosts it, logs visitors’ IP addresses, and like any website Blizzard’s and GitHub’s servers see your IP address when they send those files.</p>
        <p>The password is remembered on this device as a key made from it (not the password itself) until you click <b>Forget password on this device</b>.</p>
      </div>`;
    document.body.appendChild(f);
    $('#privacy-btn').addEventListener('click', () => {
      const p = $('#privacy'), b = $('#privacy-btn');
      p.hidden = !p.hidden;
      b.setAttribute('aria-expanded', String(!p.hidden));
    });
    $('#forget-pw').addEventListener('click', () => { forgetKey(); location.reload(); });
    siteInfo().then((s) => { if (Number(s.keepDays) > 0) $('#privacy-days').textContent = String(Number(s.keepDays)); }).catch(() => {});
  }

  // the page above this script is already in place (scripts sit at the end of <body>)
  adjustPage();
  start();
})();
