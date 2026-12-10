'use strict';

// Characters from the AltLedger addon: their gold, mailbox gold and auction listings, read from the
// game's SavedVariables by /api/ledger. Feeds the Trade planner's gold and My listings.
// Loaded after plan.js and before app.js; uses app.js helpers only inside functions.

const ledger = { data: null, err: null, loading: false };
const LEDGER_ROLES = 'forever-ah-ledger-roles';
const LEDGER_USE = 'forever-ah-ledger-use';
const LEDGER_HOUSE = { Alliance: 'a', Horde: 'h', Neutral: 'n' };
const LEDGER_ROLE_LABEL = { a: PLACE.a, n: 'Booty Bay', h: 'Horde', off: 'Don’t count' };
// the addon's .toc; kept in step with addon/AltLedger/AltLedger.toc
const LEDGER_TOC = [11507, 11508, 11600, 16000, 16001];

// SavedVariables tables come back as a dictionary, or a list when keyed 1..n (an empty one is {})
const asList = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);

async function loadLedger() {
  if (ledger.loading) return;
  ledger.loading = true;
  try {
    const r = await fetch('/api/ledger');
    const body = await r.json();
    // a failed refresh keeps the last good data (and says so) rather than dropping every character
    if (r.ok) { ledger.data = body; ledger.err = null; } else ledger.err = body.error || `server answered ${r.status}`;
  } catch (e) {
    ledger.err = e.message || String(e);
  } finally {
    ledger.loading = false;
  }
}

function ledgerChars() {
  const d = ledger.data;
  if (!d || !d.chars) return [];
  // dn: the name to show (the addon records "First Last" names from realmless games as fullName)
  return Object.entries(d.chars).map(([key, c]) => ({ key, ...c, dn: String(c.fullName || c.name || key) })).sort((x, y) => (y.level || 0) - (x.level || 0) || String(x.name).localeCompare(String(y.name)));
}

function ledgerRoles() { try { return JSON.parse(localStorage.getItem(LEDGER_ROLES) || '{}') || {}; } catch (e) { return {}; } }
// Your main is stored by its addon key, so typing another name in My character can't move gold into trading.
// The first time the My character name matches a recorded character, that one becomes the main.
const LEDGER_MAIN = 'forever-ah-ledger-main';
function ledgerMainKey() {
  const saved = localStorage.getItem(LEDGER_MAIN);
  if (saved) return saved;
  const el = document.getElementById('g-name');
  const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const want = el ? norm(el.value) : '';
  const c = want ? ledgerChars().find((x) => norm(x.dn) === want) : null;
  if (!c) return '';
  localStorage.setItem(LEDGER_MAIN, c.key);
  return c.key;
}
// Your main trades only when you say so: the alts are the traders.
function ledgerIsMain(c) { const k = ledgerMainKey(); return !!k && !!c && c.key === k; }
// Picking a new main keeps both the old and the new one out of trading until you pick a house for them.
function setLedgerMain(key) {
  const old = localStorage.getItem(LEDGER_MAIN);
  if (old === key) return;
  const r = ledgerRoles();
  if (old && !r[old]) r[old] = 'off';
  r[key] = 'off';
  localStorage.setItem(LEDGER_ROLES, JSON.stringify(r));
  localStorage.setItem(LEDGER_MAIN, key);
}
// Which purse a character counts toward: your pick, else none for your main, else where it last was.
function ledgerRole(c) {
  const r = ledgerRoles()[c.key];
  if (r) return r;
  if (ledgerIsMain(c)) return 'off';
  if (c.faction === 'Horde') return 'h';
  if (c.lastHouse === 'Neutral' || LEDGER_GOBLIN.test(c.subzone || '')) return 'n';
  return 'a';
}
const LEDGER_GOBLIN = /^(Booty Bay|Gadgetzan|Everlook)$/i;
function setLedgerRole(key, role) { const r = ledgerRoles(); r[key] = role; localStorage.setItem(LEDGER_ROLES, JSON.stringify(r)); }
// The characters counting toward planner purse `role` ('a', 'n', 'h'), the one with the most gold first.
// The planner names cards, route tables and session steps after them.
function ledgerByRole(role) {
  const gold = (c) => (Number(c.money) || 0) + (c.mail ? Number(c.mail.money) || 0 : 0);
  return ledgerChars().filter((c) => ledgerRole(c) === role).sort((x, y) => gold(y) - gold(x));
}

const ledgerUse = () => ledgerChars().length > 0 && localStorage.getItem(LEDGER_USE) !== 'off';

// The gold a sold auction mails you, in copper: the price after the house's cut, plus the 24h deposit back
// (skipped when the item has no market row to price the deposit from).
function ledgerSaleGold(m) {
  const f = typeof fees === 'function' ? fees() : { fcut: 0.05, ncut: 0.15 };
  const net = Math.floor(m.price * m.qty * (1 - (m.house === 'n' ? f.ncut : f.fcut)));
  if (m.sell == null || typeof deposits24 !== 'function') return { net, refund: 0, total: net };
  const d = deposits24();
  const refund = m.qty * Math.max(1, Math.round(m.sell * (m.house === 'n' ? d.n : d.f)));
  return { net, refund, total: net + refund };
}

// Gold on its way to each character (by key), in copper, as { ready, later, at }: gold another of your
// characters mailed it, and auction sales that land after that character last opened its mailbox.
// `ready` has arrived by `until` (default now); `later` lands after that, the last of it at `at`.
function ledgerIncoming(until) {
  const lim = until || Date.now() / 1000;
  const chars = ledgerChars();
  const inc = {};
  const add = (key, amt, at) => {
    const x = inc[key] || (inc[key] = { ready: 0, later: 0, at: 0 });
    if (!at || at <= lim) x.ready += amt; else { x.later += amt; x.at = Math.max(x.at, at); }
  };
  const mailAt = (c) => (c.mail && c.mail.at) || 0;
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
  const byName = new Map();
  for (const c of chars) { byName.set(norm(c.dn), c); byName.set(norm(c.name), c); byName.set(norm(c.key), c); }
  const listings = ledgerListings();
  for (const c of chars) {
    for (const o of asList(c.mailOut)) {
      const to = o && (byName.get(norm(o.to)) || byName.get(norm(String(o.to || '').split('-')[0])));
      if (!to || !(o.money > 0) || o.at <= mailAt(to)) continue;
      add(to.key, o.money, 0);
    }
    for (const m of listings) {
      // counted until the mailbox is opened after the gold really lands, not just after the sale was seen
      if (m.key !== c.key || !m.sold || m.arrive <= mailAt(c)) continue;
      add(c.key, ledgerSaleGold(m).total, m.arrive);
    }
  }
  return inc;
}

// The planner budgets gold that has landed by now, or within the next hour when that box is ticked.
const ledgerUntil = () => Date.now() / 1000 + ($('#p-arriving') && $('#p-arriving').checked ? 3600 : 0);

// Gold on hand, in the mailbox and arrived by `until` (default now), in copper, per planner purse.
function ledgerGold(until) {
  const g = { a: 0, n: 0, h: 0 };
  const inc = ledgerIncoming(until);
  for (const c of ledgerChars()) {
    const role = ledgerRole(c);
    if (!(role in g)) continue;
    g[role] += (c.money || 0) + (c.mail && c.mail.money ? c.mail.money : 0) + (inc[c.key] ? inc[c.key].ready : 0);
  }
  return g;
}

// Sale gold that lands after `until`, per planner purse: { a: { amt, at }, ... } (at = when the last of it lands).
function ledgerLater(until) {
  const out = {};
  const inc = ledgerIncoming(until);
  for (const c of ledgerChars()) {
    const role = ledgerRole(c), x = inc[c.key];
    if (role === 'off' || !x || !x.later) continue;
    const o = out[role] || (out[role] = { amt: 0, at: 0 });
    o.amt += x.later; o.at = Math.max(o.at, x.at);
  }
  return out;
}

// "14:12" style clock time for a unix time
const ledgerClock = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

// Remaining seconds for a classic time-left code (24h listing): 1 <30m, 2 30m-2h, 3 2-12h, 4 >12h. Midpoints.
const LEDGER_CODE_LEFT = { 1: 900, 2: 4500, 3: 25200, 4: 64800 };

// The addon's auction listings, in My listings form: {id, name, house, qty, price (each), at, src, char, sold, est,
// sell (vendor price, null without a market row), mailAt (that character's last mailbox visit)}.
// Sold rows also carry arrive (when the gold lands; arriveEst when only a rough time is known).
// Unsold rows whose 24h ran out stay as expired (expiredAt, inMail) until the next auction house visit replaces the list.
function ledgerListings() {
  const out = [];
  const now = Date.now() / 1000;
  const byId = state.market ? new Map(state.market.items.map((r) => [r.id, r])) : new Map();
  for (const c of ledgerChars()) {
    const mailAt = (c.mail && Number(c.mail.at)) || 0;
    const inMail = new Set(asList(c.mail && c.mail.items).filter((x) => x && x.id).map((x) => x.id));
    for (const [hname, h] of Object.entries(c.auctions || {})) {
      const house = LEDGER_HOUSE[hname];
      if (!house || !h) continue;
      for (const a of asList(h.list)) {
        if (!a || !a.id) continue;
        const qty = a.qty || 1;
        const price = a.buyout != null ? a.buyout : a.buyoutTotal ? Math.round(a.buyoutTotal / qty) : 0;
        if (!price) continue; // bid-only: nothing to compare
        const left = a.timeLeft != null ? a.timeLeft : LEDGER_CODE_LEFT[a.timeLeftCode] || 0;
        const at = (h.at || now) + left - 86400;
        const sold = a.status === 1;
        const r = byId.get(a.id);
        const m = { id: a.id, name: (r && r.name) || a.name || ('Item #' + a.id), house, qty: Math.max(1, Math.round(Number(qty)) || 1), price: Number(price) || 0, at, seen: h.at || 0, src: 'addon', key: c.key, char: c.dn, sold, est: a.timeLeft == null, sell: r ? Number(r.sell) || 0 : null, mailAt };
        if (sold) {
          // a sold auction's time left is the wait for its gold; without it, the game mails it within about an hour
          m.arriveEst = a.timeLeft == null;
          m.arrive = (h.at || now) + (a.timeLeft != null ? Number(a.timeLeft) || 0 : 3600);
        } else if (at + 86400 < now) {
          m.expired = true; m.expiredAt = at + 86400; m.inMail = inMail.has(a.id);
        }
        out.push(m);
      }
    }
  }
  return out;
}

// The last time any of your characters had the addon read its listings on auction house `house` ('a', 'n', 'h').
function ledgerHouseReadAt(house) {
  let t = 0;
  for (const c of ledgerChars()) {
    for (const [hname, h] of Object.entries(c.auctions || {})) if (LEDGER_HOUSE[hname] === house && h) t = Math.max(t, Number(h.at) || 0);
  }
  return t;
}

// The newest thing the addon recorded for this character (unix time). The game writes it to disk only on
// /reload or logout, so anything that character did after that isn't here yet.
function ledgerSeenAt(c) {
  const n = (v) => Number(v) || 0;
  let t = n(c.moneyAt);
  if (c.mail) t = Math.max(t, n(c.mail.at));
  for (const h of Object.values(c.auctions || {})) if (h) t = Math.max(t, n(h.at));
  for (const o of asList(c.mailOut)) if (o) t = Math.max(t, n(o.at));
  const ev = c.debug && c.debug.events;
  if (ev && typeof ev === 'object') for (const v of Object.values(ev)) t = Math.max(t, n(v));
  return t;
}
// Older than this, the Characters card asks you to /reload on that character before acting on its numbers.
const LEDGER_FRESH = 600;

const ledgerAge = (t) => {
  if (!t) return '—';
  const s = Date.now() / 1000 - t;
  if (s < 90) return 'just now';
  if (s < 5400) return Math.round(s / 60) + 'm ago';
  if (s < 172800) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
};

function renderLedger() {
  const el = $('#ledger');
  if (!el) return;
  const d = ledger.data;
  if (ledger.err && !d) { el.innerHTML = `<div class="empty" style="color:var(--critical)">Couldn’t read the addon’s data: ${esc(ledger.err)}</div>`; return; }
  if (!d) { el.innerHTML = '<div class="empty">Reading the addon’s data…</div>'; return; }
  const chars = ledgerChars();
  const errs = (d.files || []).filter((f) => f.error);
  if (!chars.length && window.HOSTED) {
    // the shared copy can't look in your game folder: you load the addon's file yourself (hosted.js)
    el.innerHTML = `<div class="empty">${d.found ? 'No characters in that file yet.' : 'No AltLedger file loaded.'} With the AltLedger addon installed, open the auction house and mailbox on each character and log out (or type <code>/reload</code>), then click <b>Load my AltLedger.lua</b> above. It’s in your game folder under <code>WTF\\Account\\&lt;account&gt;\\SavedVariables</code>.${errs.length ? `<br><span style="color:var(--critical)">${errs.map((f) => esc(f.error)).join('; ')}</span>` : ''}</div>`;
    return;
  }
  if (!chars.length) {
    const where = (d.searched || []).length ? d.searched.map(esc).join(', ') : 'no World of Warcraft folder found';
    el.innerHTML = `<div class="empty">No AltLedger data yet. Install the addon from <code>addon\\AltLedger</code> into your game’s <code>Interface\\AddOns</code> folder, then on each character open the auction house and mailbox and log out (or type <code>/reload</code>). Looked in: ${where}.${errs.length ? `<br><span style="color:var(--critical)">${errs.map((f) => esc(f.error)).join('; ')}</span>` : ''}</div>`;
    return;
  }
  const use = ledgerUse();
  const horde = typeof hasHorde === 'function' ? hasHorde() : true;
  const listings = ledgerListings();
  const inc = ledgerIncoming();
  const n = (v) => Number(v) || 0; // values from the file are only trusted as numbers
  // same name on two realms or accounts: show the realm too
  const nameCount = new Map();
  for (const c of chars) nameCount.set(c.dn, (nameCount.get(c.dn) || 0) + 1);
  let tMoney = 0, tMail = 0, tInc = 0, tList = 0;
  const rows = chars.map((c) => {
    const role = ledgerRole(c);
    const mail = c.mail ? n(c.mail.money) : 0;
    const x = inc[c.key] || { ready: 0, later: 0, at: 0 };
    const coming = x.ready + x.later;
    const mine = listings.filter((m) => m.key === c.key);
    // "up" means on the auction house now: expired ones wait in the mailbox to be relisted
    const up = mine.filter((m) => !m.sold && !m.expired);
    const value = up.reduce((s, m) => s + m.price * m.qty, 0);
    const soldN = mine.filter((m) => m.sold).length;
    const expN = mine.filter((m) => m.expired).length;
    const isMain = ledgerIsMain(c);
    if (role !== 'off') { tMoney += n(c.money); tMail += mail; tInc += coming; tList += value; }
    // the Horde choice only shows once a Horde character exists (or this one is already set to it)
    const opts = Object.entries(LEDGER_ROLE_LABEL).filter(([k]) => k !== 'h' || horde || role === 'h').map(([k, v]) => `<option value="${k}"${k === role ? ' selected' : ''}>${v}</option>`).join('');
    const houses = Object.entries(c.auctions || {}).map(([h, x]) => `${PLACE[LEDGER_HOUSE[h]] || esc(h)} ${ledgerAge(x && n(x.at))}`).join(', ');
    const label = nameCount.get(c.dn) > 1 ? c.key : c.dn;
    // how old this character's numbers are: the game saves them only on /reload or logout
    const seen = ledgerSeenAt(c), age = seen ? Date.now() / 1000 - seen : Infinity;
    const fresh = !seen ? `<span class="small stale">No data saved yet: type <code>/reload</code> on ${esc(c.dn)}</span>`
      : age < LEDGER_FRESH ? `<span class="muted small">Data from ${ledgerAge(seen)}</span>`
      : `<span class="small stale" title="The addon's numbers for this character were saved then. Anything it did since isn't counted yet.">Data from ${ledgerAge(seen)}: <code>/reload</code> on ${esc(c.dn)} before acting</span>`;
    const partial = c.mail && c.mail.partial ? ` <span class="tag" title="More than the 50 letters the game loads at once (${n(c.mail.total)} in all). Take some out and reopen the mailbox to count the rest.">${n(c.mail.total)} letters</span>` : '';
    return `<tr${role === 'off' ? ' class="muted"' : ''}>
      <td class="l"><b>${esc(label)}</b><br><span class="muted small">Level ${n(c.level) || '?'} ${esc(c.faction || '')}${isMain ? ' · <span title="Your main. Its gold stays out of trades unless you pick an auction house for it here.">main</span>' : ''}</span>
        <br>${fresh}
        <br><label class="muted small main-pick" title="Your main stays out of trading unless you pick an auction house for it"><input type="radio" name="ledger-main" data-main="${esc(c.key)}"${isMain ? ' checked' : ''}> This is my main</label></td>
      <td class="l"><select data-role="${esc(c.key)}" title="Which gold this character counts toward in the planner">${opts}</select></td>
      <td>${money(n(c.money))}<br><span class="muted small">${ledgerAge(n(c.moneyAt))}</span></td>
      <td>${mail ? money(mail) : '<span class="muted">—</span>'}${partial}${c.mail ? `<br><span class="muted small">${ledgerAge(n(c.mail.at))}</span>` : ''}</td>
      <td title="Gold you mailed this character, and its auction sales (deposit back included), not yet collected from the mailbox">${x.ready ? money(x.ready) : x.later ? '' : '<span class="muted">—</span>'}${x.later ? `${x.ready ? '<br>' : ''}<span class="small">+${money(x.later)} lands by ${ledgerClock(x.at)}</span>` : ''}</td>
      <td>${up.length}${soldN ? ` <span class="tag good" title="Sold: the gold comes by mail">${soldN} sold</span>` : ''}${expN ? ` <span class="tag" title="Their 24 hours ran out: take them from the mailbox and relist them (see My listings)">${expN} expired, collect from mail</span>` : ''}<br><span class="muted small">${houses || 'auction house not opened yet'}</span></td>
      <td>${value ? money(value) : '<span class="muted">—</span>'}</td>
    </tr>`;
  }).join('');
  const iface = n(d.clientInterface);
  const tocNote = iface && !LEDGER_TOC.includes(iface) ? `<p class="hint">Your game reports interface ${iface}, which isn’t in the addon’s list. It still loads with <b>Load out of date AddOns</b> ticked; to clear the warning, add ${iface} to the <code>## Interface:</code> line of <code>AltLedger.toc</code>.</p>` : '';
  const stale = ledger.err ? `<p class="hint" style="color:var(--critical)">Couldn’t refresh the addon’s data (${esc(ledger.err)}). Showing what was read before.</p>` : '';
  el.innerHTML = `${stale}<label class="ledger-use"><input type="checkbox" id="ledger-use"${use ? ' checked' : ''}> Use this gold in the planner (on hand, mailbox, and mail that has landed)</label>
    <div class="table-wrap"><table><thead><tr><th class="l">Character</th><th class="l">Counts toward</th><th>Gold</th><th title="Gold waiting in the mailbox when you last opened it">Mailbox</th><th title="Mailed to it, or from its auction sales, since it last opened the mailbox">On its way</th><th>Listings</th><th title="Your buyout prices">Listed value</th></tr></thead>
    <tbody>${rows}<tr class="total"><td class="l"><b>Total</b></td><td></td><td><b>${money(tMoney)}</b></td><td><b>${money(tMail)}</b></td><td><b>${money(tInc)}</b></td><td></td><td><b>${money(tList)}</b></td></tr></tbody></table></div>
    <p class="hint">All together: <b>${money(tMoney + tMail + tInc)}</b> in gold, plus <b>${money(tList)}</b> listed. The game saves this when you log out or type <code>/reload</code>; listings update when you open the auction house on that character.${errs.length ? ` <span style="color:var(--critical)">${errs.map((f) => esc(f.error)).join('; ')}</span>` : ''}</p>${tocNote}`;
}

// Fills each planner gold box from the addon (and locks it) while "Use this gold" is on and at least
// one recorded character counts toward it; other boxes stay yours to type in.
// What you typed is kept aside per box and put back when the box goes back to manual.
const LEDGER_TYPED = 'forever-ah-ledger-typed';
function ledgerCovered() {
  const cov = { a: false, n: false, h: false };
  for (const c of ledgerChars()) { const r = ledgerRole(c); if (r in cov) cov[r] = true; }
  return cov;
}
function syncLedgerGold() {
  if (!ledger.data) return; // until the first read, leave the boxes as they are
  const use = ledgerUse();
  const g = use ? ledgerGold(ledgerUntil()) : null;
  const cov = ledgerCovered();
  let typed = {};
  try { typed = JSON.parse(localStorage.getItem(LEDGER_TYPED) || '{}') || {}; } catch (e) { typed = {}; }
  for (const k of ['a', 'n', 'h']) {
    const el = $('#p-gold-' + k);
    if (!el) continue;
    const auto = use && cov[k];
    if (auto) {
      // after a page reload the box isn't locked yet but already holds the addon's number: keep the first stash
      if (!el.readOnly && typed[k] == null) typed[k] = el.value;
      el.value = (g[k] / 10000).toFixed(2).replace(/\.?0+$/, '') || '0';
    } else if (typed[k] != null || el.readOnly) {
      if (typed[k] != null) el.value = typed[k];
      delete typed[k];
    }
    el.readOnly = auto;
    el.title = auto ? 'From the AltLedger addon. Untick “Use this gold in the planner” (or set no character to count toward it) to type your own.' : '';
  }
  localStorage.setItem(LEDGER_TYPED, JSON.stringify(typed));
}

function initLedger() {
  $('#ledger').addEventListener('change', (e) => {
    const sel = e.target.closest('[data-role]');
    if (sel) { setLedgerRole(sel.dataset.role, sel.value); afterLedger(); return; }
    const mainPick = e.target.closest('[data-main]');
    if (mainPick) { setLedgerMain(mainPick.dataset.main); afterLedger(); return; }
    if (e.target.id === 'ledger-use') { localStorage.setItem(LEDGER_USE, e.target.checked ? 'on' : 'off'); afterLedger(); }
  });
  const refresh = () => loadLedger().then(afterLedger);
  refresh();
  setInterval(refresh, 60000);
}

function afterLedger() {
  syncLedgerGold();
  if (typeof saveSettings === 'function') saveSettings();
  if (typeof renderHeader === 'function') renderHeader();
  if (state.tab === 'status') renderHowTo();
  if (state.tab === 'plan') renderPlan(); else renderLedger();
}

// Setup & status: who does what, from each character's "Counts toward" pick (generic before the addon has data).
function renderHowTo() {
  const el = $('#howto-steps');
  if (!el) return;
  const chars = ledgerChars();
  const names = (role) => chars.filter((c) => ledgerRole(c) === role).map((c) => `<b>${esc(c.dn)}</b>`).join(' or ');
  const buyer = names('a') || `Your ${PLACE.a} alt`;
  const seller = names('n');
  const main = chars.find((c) => ledgerIsMain(c));
  const mainName = main ? ` (<b>${esc(main.dn)}</b>)` : '';
  const mainRole = main ? ledgerRole(main) : 'off';
  const steps = [
    `${buyer} buys in ${PLACE.a} and mails the items to ${seller || 'your Booty Bay alt'}.`,
    `${seller || 'Your Booty Bay alt'} lists them for 24 hours in Booty Bay.`,
    mainRole === 'off'
      ? `Your main${mainName} stays out of trading unless the planner asks it for gold.`
      : `Your main${mainName} counts toward ${esc(LEDGER_ROLE_LABEL[mainRole] || mainRole)} gold right now. Set it to <b>Don’t count</b> to keep it out of trading.`,
  ];
  el.innerHTML = steps.map((s) => `<li>${s}</li>`).join('');
}
