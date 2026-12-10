'use strict';

// Trade planner: turns the price history into a shopping list for the gold each character holds.
// Loaded before app.js, so it only uses app.js helpers inside functions (at render time).

// /api/stats array layout per house (see Stats() in AhServer.cs)
const X_MIN = 0, X_CHEAP = 1, X_QTY = 2, X_CNT = 3, X_P20 = 4, X_MED = 5, X_P80 = 6,
  X_SOLD = 7, X_SALESNAPS = 8, X_LISTED = 9, X_MED24 = 10, X_MEDPREV = 11, X_CNT24 = 12, X_SOLD24 = 13,
  X_SALEMED = 14, X_SALEP25 = 15, X_SALEN = 16;
const POSTAGE = 30; // copper per mailed item
// The shared copy (hosted.js) names the Alliance house after both its cities: Ironforge shares it.
const PLACE = { a: window.HOSTED ? 'Stormwind / Ironforge' : 'Stormwind', n: 'Booty Bay', h: 'Orgrimmar' };
const PLAN_KEYS = ['a', 'h', 'n'];

const plan = { stats: null, check: null, checkFor: 0, checking: false, calib: 1 };

// ------------------------------------------------------------------ settings

function planCfg() {
  const g = (id, def) => { const v = num($(id).value); return v == null ? def : v; };
  const horde = $('#p-horde').value === 'on';
  const dep = deposits24();
  const f = fees();
  const cfg = {
    gold: { a: g('#p-gold-a', 0) * 10000, n: g('#p-gold-n', 0) * 10000, h: horde ? g('#p-gold-h', 0) * 10000 : 0 },
    horde,
    reserve: g('#p-reserve', 0.5) * 10000,
    relistH: Math.min(24, Math.max(0, g('#p-relist-h', 6))),
    minRoi: g('#p-minroi', 60) / 100,
    minProfit: g('#p-minprofit', 10) * 100,
    maxQty: Math.max(1, Math.round(g('#p-maxqty', 5))),
    expShare: Math.min(0.5, Math.max(0, g('#p-exp', 15) / 100)),
    fcut: f.fcut, ncut: f.ncut, dep,
    calib: plan.calib || 1,
    // on the shared copy, what your partner is trading counts as yours too (hosted.js), so the plans never collide
    mine: typeof takenSet === 'function' ? new Set([...mySet(), ...takenSet()]) : mySet(),
    stock: myStock(),
  };
  // gold each purse keeps back: your minimum, or the deposits for relists due soon if that's more
  cfg.relist = relistReserve(cfg);
  cfg.keep = {};
  for (const k of PLAN_KEYS) cfg.keep[k] = Math.max(cfg.reserve, cfg.relist[k] ? cfg.relist[k].amt : 0);
  return cfg;
}

// The latest snapshot's facts for the item of listing m on its house (null without history).
function listingFacts(m) {
  const st = plan.stats, info = st && st.info[m.house];
  const S = st && st.items[String(m.id)];
  const X = S && S[PLAN_KEYS.indexOf(m.house)];
  return X && info ? houseFacts(X, info) : null;
}

// Deposits to keep for relisting what runs out before your next session, per purse:
// { a: { amt, n, first } }. Counts each character's unsold listings due within cfg.relistH hours
// (expired ones are due now) whose relist still pays at the floor price. Your main's listings don't count.
function relistReserve(cfg) {
  const out = {};
  if (!state.market) return out;
  const now = Date.now() / 1000, lim = now + cfg.relistH * 3600;
  const byId = new Map(state.market.items.map((r) => [r.id, r]));
  const roleOf = new Map(typeof ledgerChars === 'function' ? ledgerChars().map((c) => [c.key, ledgerRole(c)]) : []);
  for (const m of allMyListings()) {
    if (m.sold) continue;
    const end = m.at + 86400;
    // typed-in listings can't say whether they sold, so only ones still running count
    if (end > lim || (m.src !== 'addon' && end <= now)) continue;
    const k = m.src === 'addon' ? roleOf.get(m.key) : m.house;
    if (!k || !PLAN_KEYS.includes(k)) continue;
    const r = byId.get(m.id) || {};
    const dep = Math.max(1, Math.round((r.sell || 0) * (m.house === 'n' ? cfg.dep.n : cfg.dep.f)));
    const f = listingFacts(m);
    const floor = f && f.low > 0 ? f.low : m.price;
    if (!(floor * (1 - (m.house === 'n' ? cfg.ncut : cfg.fcut)) > dep)) continue;
    const o = out[k] || (out[k] = { amt: 0, n: 0, first: Infinity });
    o.amt += m.qty * dep; o.n++; o.first = Math.min(o.first, end);
  }
  return out;
}

// The planner always assumes 24h listings; rates come from Setup & status.
function deposits24() {
  const rates = (id, def) => {
    const p = String($(id).value).split(/[\/,\s]+/).map(Number).filter((x) => isFinite(x));
    return p.length === 3 ? p.map((x) => x / 100) : def;
  };
  return { f: rates('#s-fdep', [0.05, 0.2, 0.6])[2], n: rates('#s-ndep', [0.25, 1, 3])[2] };
}

function planRoutes(cfg) {
  const r = [['a', 'n'], ['n', 'a']];
  if (cfg.horde) r.push(['h', 'n'], ['n', 'h']);
  return r;
}
// Which purse pays: Alliance characters share gold by mail, the Horde character can't.
const poolOf = (from, to) => (from === 'h' || to === 'h' ? 'H' : 'A');
// The character that pays at `house` for this trade: Horde trades are all done by the Horde character.
const who = (house, t) => (poolOf(t.from, t.to) === 'H' ? 'h' : house);
// Cost of q units when only the cheapest is sure to be at uy.
const lineCost = (buy, q) => (q <= 1 ? buy : buy + (q - 1) * Math.round(buy * 1.1));

// The characters holding a purse, from the addon's "Counts toward" picks (none before the addon has data).
const roleChars = (k) => (typeof ledgerByRole === 'function' ? ledgerByRole(k) : []);
// Escaped name(s) for a purse: the character names from the addon, or "your Stormwind alt" without addon data.
function purseName(k) {
  const cs = roleChars(k);
  if (cs.length) return esc(cs.map((c) => c.dn).join(', '));
  return k === 'h' ? 'your Horde character' : `your ${PLACE[k]} alt`;
}
// Card title: "<character name> (Stormwind)", or "Stormwind alt" without addon data.
function purseTitle(k) {
  const cs = roleChars(k);
  if (cs.length) return `${esc(cs.map((c) => c.dn).join(', '))} (${k === 'h' ? 'Horde' : PLACE[k]})`;
  return k === 'h' ? 'Horde character' : `${PLACE[k]} alt`;
}

// Names shared by more than one item can't be told apart in the in-game search.
function dupNames() {
  const c = new Map();
  for (const r of state.market.items) if (r.name) c.set(r.name, (c.get(r.name) || 0) + 1);
  return c;
}

// ------------------------------------------------------------------ my listings

// What the user has up right now: [{id, name, house, qty, price, at}], kept in this browser.
const MY_KEY = 'forever-ah-my-listings';
const MY_CHAR = 'forever-ah-my-char'; // My listings' character filter
function myListings() {
  try { const v = JSON.parse(localStorage.getItem(MY_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}
function saveMy(list) { localStorage.setItem(MY_KEY, JSON.stringify(list)); }
// item@house pairs the planner must leave alone (expired ones too: they're in the mailbox, waiting to be relisted)
const mySet = () => new Set(allMyListings().filter((m) => !m.sold).map((m) => m.id + '@' + m.house));
// Typed-in listings (with their index, for Remove) plus the ones the AltLedger addon recorded.
// While the addon's gold is in use, a typed entry is left out once the addon has read that auction house
// after you typed it: the addon's own row (or its sale) replaces it, so nothing counts twice.
// It stays saved, so it comes back if you stop using the addon.
function allMyListings() {
  let own = myListings().map((m, i) => ({ ...m, idx: i }));
  if (typeof ledgerListings !== 'function') return own;
  const led = ledgerListings();
  if (ledgerUse() && typeof ledgerHouseReadAt === 'function') {
    // the addon already has this item on that house (up, sold or expired), or read the house around when you typed it
    // (it saves the moment you post, a few seconds before you click Listed here)
    const has = new Set(led.map((x) => x.id + '@' + x.house));
    own = own.filter((m) => !has.has(m.id + '@' + m.house) && !(ledgerHouseReadAt(m.house) > m.at - 900));
  }
  return own.concat(led);
}

// Days of stock: how long what you have listed (or waiting in the mailbox to relist) would take to sell
// at the item's sales rate on that house. Over STOCK_DAYS, the planner won't buy more of it for that house.
const STOCK_DAYS = 3;
// null without price history; Infinity when no sales were seen
const stockDays = (qty, f) => (!f ? null : f.rate > 0 ? qty / f.rate : Infinity);
const overStock = (o) => !!o && o.days != null && o.days > STOCK_DAYS;
// item@house -> { qty, days } over your unsold listings (all characters, expired ones included)
function myStock(list) {
  const out = new Map();
  for (const m of list || allMyListings()) {
    if (m.sold) continue;
    const k = m.id + '@' + m.house;
    const o = out.get(k) || { qty: 0, days: 0, m };
    o.qty += m.qty;
    out.set(k, o);
  }
  for (const o of out.values()) { o.days = stockDays(o.qty, listingFacts(o.m)); delete o.m; }
  return out;
}

// "1g 20s 5c", "1g20s", "45s", "30c", or a plain number of gold
function parseMoney(t) {
  t = String(t || '').trim().toLowerCase();
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(parseFloat(t) * 10000);
  const m = t.replace(/\s+/g, '').match(/^(?:(\d+)g)?(?:(\d+)s)?(?:(\d+)c)?$/);
  if (!m || !(m[1] || m[2] || m[3])) return null;
  return (+m[1] || 0) * 10000 + (+m[2] || 0) * 100 + (+m[3] || 0);
}

function addMy(entry) {
  const list = myListings();
  const same = list.find((m) => m.id === entry.id && m.house === entry.house && m.price === entry.price);
  if (same) { same.qty += entry.qty; same.at = entry.at; } else list.push(entry);
  saveMy(list);
  renderPlan();
}

function initMyListings() {
  const err = (t) => { $('#my-err').textContent = t || ''; };
  $('#my-add').addEventListener('click', () => {
    const name = $('#my-item').value.trim();
    const items = state.market ? state.market.items : [];
    const r = items.find((x) => x.name && x.name.toLowerCase() === name.toLowerCase()) || (/^\d+$/.test(name) ? items.find((x) => String(x.id) === name) : null);
    if (!r) return err('Pick an item from the list (type part of its name).');
    const qty = Math.max(1, Math.round(num($('#my-qty').value) || 1));
    const price = parseMoney($('#my-price').value);
    if (!price) return err('Price each, like 1g 20s or 45s.');
    err('');
    addMy({ id: r.id, name: r.name, house: $('#my-house').value, qty, price, at: Math.floor(Date.now() / 1000) });
    $('#my-item').value = ''; $('#my-price').value = ''; $('#my-qty').value = 1;
  });
  $('#my-clear').addEventListener('click', () => {
    if (!myListings().length || !confirm('Remove all of your listings from this list?')) return;
    saveMy([]); renderPlan();
  });
  $('#my-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-del]');
    if (!b) return;
    e.stopPropagation();
    // a grouped row removes every typed entry in it (highest index first, so the others don't shift)
    const list = myListings();
    for (const i of b.dataset.del.split(',').map(Number).sort((x, y) => y - x)) if (i >= 0 && i < list.length) list.splice(i, 1);
    saveMy(list); renderPlan();
  });
  const sel = $('#my-char');
  if (sel) sel.addEventListener('change', () => {
    localStorage.setItem(MY_CHAR, sel.value);
    if (plan.last) renderMyListings(plan.last.cfg); else renderPlan();
  });
  // "Listed" buttons on planned trades
  $('#plan-tables').addEventListener('click', (e) => {
    const b = e.target.closest('[data-listed]');
    if (!b) return;
    e.stopPropagation();
    const [id, house, qty, price] = b.dataset.listed.split('|').map((x, i) => (i === 1 ? x : +x));
    const r = state.market.items.find((x) => x.id === id) || { name: '' };
    addMy({ id, name: r.name || ('Item #' + id), house, qty, price, at: Math.floor(Date.now() / 1000) });
  }, true);
}

// A listing priced far above what the item usually sells for on that house will likely sit unsold.
// Rising prices count: the usual price is the higher of the long-run and last-24h levels.
const OVERPRICED_X = 1.75;
function overpriced(m, f, out) {
  if (!f || !(f.normal > 0) || !(f.saleN >= 3 || f.cnt >= 3)) return false;
  const usual = Math.max(f.normal, f.rising && f.med24 > 0 ? f.med24 : 0);
  if (!(m.price > usual * OVERPRICED_X)) return false;
  const x = m.price / usual;
  // relist 1c under the cheapest copy when that one is still a sane price, else at the usual price
  const target = f.cur > 0 && f.cur < m.price && f.cur - 1 <= usual * OVERPRICED_X ? f.cur - 1 : usual;
  out.tone = 'bad'; out.act = 'cancel'; out.target = Math.max(1, Math.round(target));
  out.text = `Priced about ${x >= 10 ? Math.round(x) : x.toFixed(1)}× what it usually sells for here (${moneyText(usual)}), so it will likely sit while cheaper copies sell. `
    + `Cancel and relist at ${moneyText(target)}: an unsold auction loses its ${moneyText(out.dep)} deposit anyway, so waiting only costs time.`;
  return true;
}

// Checks each listing against the latest snapshot of its auction house.
function myStatus(m, cfg) {
  const st = plan.stats, idx = PLAN_KEYS.indexOf(m.house);
  const info = st && st.info[m.house];
  const S = st && st.items[String(m.id)];
  const X = S && S[idx];
  const now = Date.now() / 1000;
  const left = m.at + 86400 - now;
  const r = (state.market.items.find((x) => x.id === m.id)) || {};
  const dep = Math.max(1, Math.round((r.sell || 0) * (m.house === 'n' ? cfg.dep.n : cfg.dep.f)));
  // act: what to do about it, for My listings' grouping (see MY_ACT)
  // target: the price to relist at, when the advice is to relist (for the This session card)
  const out = { left, dep, cur: 0, floor: 0, tone: '', text: '', act: 'ok', target: 0 };
  if (m.sold) {
    out.tone = 'good'; out.act = 'sold';
    if (m.src !== 'addon' || typeof ledgerSaleGold !== 'function') { out.text = 'Sold. The gold comes to that character by mail.'; return out; }
    const g = moneyText(ledgerSaleGold(m).total) + (m.sell != null ? ' (incl. deposit back)' : '');
    if (m.arrive > now) out.text = `Sold: ${g} lands in ${m.char}’s mailbox ${m.arriveEst ? 'within about an hour' : 'about ' + ledgerClock(m.arrive)}.`;
    else if (m.mailAt < m.arrive) out.text = `Sold: ${g} is waiting in ${m.char}’s mailbox.`;
    else out.text = `Sold: ${g}, already taken from the mailbox.`;
    return out;
  }
  const f = X && info ? houseFacts(X, info) : null;
  if (m.expired || left <= 0) {
    // back in the mailbox (or sold, for a typed-in listing): reprice it against the latest snapshot
    const where = m.src === 'addon'
      ? (m.inMail ? `Expired, back in ${m.char}’s mailbox` : `Expired, or sold since you last looked: check ${m.char}’s mailbox`)
      : '24h is up. If it didn’t sell, collect it from the mailbox';
    const tone = m.src === 'addon' ? 'bad' : '';
    out.act = m.src === 'addon' && m.inMail ? 'relist' : 'mail';
    if (!f) { out.tone = tone; out.text = `${where}. Relist it for 24h. Deposit ${moneyText(dep * m.qty)}.`; return out; }
    out.cur = f.cur; out.floor = f.low;
    const usual = f.normal > 0 ? f.normal : m.price;
    const own = cfg.ownMin && cfg.ownMin.get(m.id + '@' + m.house);
    let p = f.cur > 0 ? f.cur - 1 : usual;
    if (f.cur > usual * OVERPRICED_X) p = usual; // the cheapest copy is a spike: go by the usual price
    if (own && own <= p + 1) p = own; // your own copy is the cheapest: match it, don't undercut yourself
    if (f.low > 0 && p < f.low) p = f.low;
    p = Math.max(1, Math.round(p));
    out.target = p;
    const net = p * (1 - (m.house === 'n' ? cfg.ncut : cfg.fcut)) - dep;
    const sell = r.sell || 0;
    out.tone = tone;
    if (net <= 0 || net < sell) {
      out.act = 'vendor';
      out.text = `${where}. Not worth relisting: at ${moneyText(p)} it pays less than ${sell ? `the vendor (${moneyText(sell)} each), so vendor it` : 'the deposit, so vendor it or keep it'}.`;
      return out;
    }
    out.text = `${where}. Relist for 24h at ${moneyText(p)}${f.cur ? ` (cheapest now ${moneyText(f.cur)})` : ''}. Deposit ${moneyText(dep * m.qty)}.`;
    return out;
  }
  if (!info || info.end < m.at) {
    // no snapshot since you listed it, but the history can still say the price is far off
    if (overpriced(m, f, out)) return out;
    out.act = 'wait';
    out.text = 'Waiting for a snapshot taken after you listed it.';
    return out;
  }
  out.cur = f ? f.cur : 0;
  out.floor = f ? f.low : 0;
  if (!out.cur || out.cur > m.price) {
    out.tone = 'good'; out.act = 'gone';
    const since = m.src === 'addon' ? ' since you last opened the auction house' : '';
    out.text = out.cur ? `Not at your price any more: probably sold${since}. Cheapest now ${moneyText(out.cur)}.` : `Nothing listed: probably sold${since}.`;
    return out;
  }
  // matching an unusually expensive cheapest listing still leaves you far above what it sells for
  if (overpriced(m, f, out)) return out;
  if (out.cur === m.price) {
    out.tone = 'good';
    out.text = X[X_CHEAP] > m.qty ? `You're tied for cheapest (${X[X_CHEAP]} at about this price).` : 'You’re the cheapest.';
    return out;
  }
  // the cheaper one may be yours: then this one just waits its turn
  const own = cfg.ownMin && cfg.ownMin.get(m.id + '@' + m.house);
  if (own && own < m.price && out.cur >= own) {
    out.act = 'hold';
    out.text = `Your own listing at ${moneyText(own)} is cheaper, so it sells first. This one waits behind it.`;
    return out;
  }
  // undercut
  out.tone = 'bad'; out.act = 'undercut';
  const re = out.cur - 1;
  out.target = re;
  const hrs = Math.max(1, Math.round(left / 3600));
  if (out.floor && re < out.floor) {
    out.tone = ''; out.act = 'hold'; // nothing to do: the cheaper one sells first
    out.text = `Undercut to ${moneyText(out.cur)}. Going under that would be below the usual floor of ${moneyText(out.floor)}, so hold: the cheaper one should sell first.`;
  } else {
    out.text = `Undercut to ${moneyText(out.cur)}. Either wait ${hrs}h for it to expire, or cancel and relist at ${moneyText(re)} (cancelling loses the ${moneyText(dep)} deposit).`;
  }
  return out;
}

// What to do about a group of listings: the word shown first, its order, whether it needs you now, its color.
const MY_ACT = {
  relist: { w: 'Relist', o: 0, now: true, tone: 'bad' },
  mail: { w: 'Check mail', o: 1, now: true, tone: 'warn' },
  vendor: { w: 'Vendor', o: 2, now: true, tone: 'warn' },
  cancel: { w: 'Cancel', o: 3, now: true, tone: 'bad' },
  undercut: { w: 'Undercut', o: 4, now: true, tone: 'bad' },
  hold: { w: 'Hold', o: 5 },
  ok: { w: 'OK', o: 6, tone: 'good' },
  gone: { w: 'Sold?', o: 7, tone: 'good' },
  wait: { w: 'Waiting', o: 8 },
  sold: { w: 'Sold', o: 9, tone: 'good' },
};
const fmtDays = (d) => (d == null ? '' : !isFinite(d) ? 'no sales seen' : d < 1 ? 'under a day' : `${d < 10 ? d.toFixed(1) : Math.round(d)} days`);

// The hand-entry form folds away while the addon fills My listings (it opens again if you stop using it).
function syncMyAdd() {
  const wrap = $('#my-add-wrap'), sum = $('#my-add-sum');
  if (!wrap) return;
  const use = typeof ledgerUse === 'function' && ledgerUse();
  if (plan.addUse !== use) { plan.addUse = use; wrap.open = !use; }
  if (sum) sum.textContent = use ? 'Not using the addon? Add a listing by hand' : 'Add a listing by hand';
}

// Fills the character filter from the groups on show and returns the pick ('all', a character key, or '~typed').
function fillMyChars(groups) {
  const sel = $('#my-char'), wrap = $('#my-tools');
  if (!sel || !wrap) return 'all';
  const names = new Map();
  for (const g of groups) { const v = g.who || '~typed'; if (!names.has(v)) names.set(v, g.who ? g.rep.char : 'Typed in'); }
  wrap.hidden = names.size < 2;
  if (names.size < 2) return 'all';
  const saved = localStorage.getItem(MY_CHAR) || 'all';
  const val = names.has(saved) ? saved : 'all';
  const opts = [...names].sort((x, y) => (x[0] === '~typed') - (y[0] === '~typed') || String(x[1]).localeCompare(String(y[1])));
  sel.innerHTML = `<option value="all">All characters</option>` + opts.map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join('');
  sel.value = val;
  return val;
}

function renderMyListings(cfg) {
  fillItemNames();
  syncMyAdd();
  const list = allMyListings();
  // your cheapest listing of each item still on each house, so your own listings don't count as undercuts
  // (worked out on every listing, before grouping)
  cfg.ownMin = new Map();
  for (const m of list) {
    if (m.sold || m.expired) continue;
    const k = m.id + '@' + m.house, v = cfg.ownMin.get(k);
    if (!v || m.price < v) cfg.ownMin.set(k, m.price);
  }
  const el = $('#my-list');
  if (!list.length) { plan.groups = []; fillMyChars([]); el.innerHTML = '<div class="empty">No listings yet. Add what you have up, or click <b>Listed</b> on a trade below once you’ve posted it. With the AltLedger addon, listings show up here on their own after you visit the auction house.</div>'; return; }
  const now = Date.now() / 1000;
  const stock = cfg.stock || myStock(list);
  // one row per character + house + item + price, kept apart by sold / expired / still up
  const byKey = new Map();
  for (const m of list) {
    const who = m.src === 'addon' ? m.key : '';
    const kind = m.sold ? 's' : (m.expired || m.at + 86400 <= now) ? 'x' : 'u';
    const k = [who, m.house, m.id, m.price, kind].join('|');
    if (!byKey.has(k)) byKey.set(k, { who, kind, rows: [] });
    byKey.get(k).rows.push(m);
  }
  const groups = [];
  for (const g of byKey.values()) {
    // the auction that runs out first speaks for the group, with the group's total quantity
    const first = g.rows.reduce((a, b) => (b.at < a.at ? b : a));
    g.qty = g.rows.reduce((a, m) => a + m.qty, 0);
    g.rep = { ...first, qty: g.qty };
    if (first.sold) { g.rep.arrive = Math.max(...g.rows.map((m) => m.arrive || 0)); g.rep.arriveEst = g.rows.some((m) => m.arriveEst); }
    g.s = myStatus(g.rep, cfg);
    g.a = MY_ACT[g.s.act] || MY_ACT.ok;
    g.ik = first.id + '@' + first.house;
    g.days = first.sold ? null : stockDays(g.qty, listingFacts(first));
    g.idx = g.rows.filter((m) => m.idx != null).map((m) => m.idx);
    groups.push(g);
  }
  groups.sort((x, y) => x.a.o - y.a.o || y.rep.price * y.qty - x.rep.price * x.qty || String(x.rep.name).localeCompare(String(y.rep.name)));
  plan.groups = groups; // the This session card works from the same rows
  // the same item up at more than one of your prices: only the cheapest sells
  const spread = new Map();
  for (const g of groups) {
    if (g.kind !== 'u') continue;
    const o = spread.get(g.ik) || { qty: 0, prices: new Set() };
    o.qty += g.qty; o.prices.add(g.rep.price);
    spread.set(g.ik, o);
  }
  const pick = fillMyChars(groups);
  const shown = pick === 'all' ? groups : groups.filter((g) => (g.who || '~typed') === pick);
  const doNow = shown.filter((g) => g.a.now), fine = shown.filter((g) => !g.a.now);
  // item notes go once, on that item's first row (Do now comes first)
  const noted = new Set();
  const notes = (g) => {
    if (g.kind === 's' || noted.has(g.ik)) return '';
    noted.add(g.ik);
    const out = [];
    const sp = spread.get(g.ik);
    if (sp && sp.prices.size > 1) out.push(`<div class="my-note">Your ${sp.qty} ${esc(g.rep.name)} here sit at ${sp.prices.size} prices; the cheapest sells first.</div>`);
    const st = stock.get(g.ik);
    if (overStock(st)) {
      out.push(`<div class="my-note stop">${isFinite(st.days) ? `${Math.round(st.days)} days of stock listed` : 'No sales of it seen here lately'}: don’t buy more.</div>`);
    }
    return out.join('');
  };
  const row = (g) => {
    const m = g.rep, s = g.s;
    const hrs = m.sold ? '—' : s.left > 0 ? `${m.est ? 'about ' : ''}${Math.floor(s.left / 3600)}h ${Math.floor((s.left % 3600) / 60)}m` : 'expired';
    const who = m.src === 'addon' ? esc(m.char) : 'typed in';
    const n = g.rows.length;
    const days = g.days == null ? '<span class="muted">—</span>' : `<span class="${g.days > STOCK_DAYS ? 'negc' : ''}">${fmtDays(g.days)}</span>`;
    const del = g.idx.length ? `<button class="btn mini" data-del="${g.idx.join(',')}" title="Remove (sold, cancelled or collected)">Remove</button>` : '';
    return `<tr><td class="l"><span class="act ${g.a.tone || ''}">${g.a.w}</span></td>`
      + `<td class="l">${esc(m.name || '#' + m.id)}<br><span class="muted small">${who}${n > 1 ? ` · ${n} auctions` : ''}</span></td>`
      + `<td class="l"><span class="route">${dot(m.house)}${PLACE[m.house]}</span></td>`
      + `<td>${g.qty} × ${money(m.price)}</td>`
      + `<td>${s.cur ? money(s.cur) : '<span class="muted">—</span>'}</td>`
      + `<td>${days}</td><td>${hrs}</td>`
      + `<td class="l st"><span class="my-status ${s.tone}">${esc(s.text)}</span>${notes(g)}</td><td>${del}</td></tr>`;
  };
  const head = `<thead><tr><th class="l">Do</th><th class="l">Item</th><th class="l">Where</th><th title="How many, at your price each">Listed</th><th title="Lowest buyout in the latest snapshot">Cheapest now</th><th title="How long these would take to sell at this item's sales rate on that auction house">Days of stock</th><th title="For the one that runs out first">Time left</th><th class="l">What to do</th><th></th></tr></thead>`;
  const table = (gs) => `<div class="table-wrap"><table class="my-groups">${head}<tbody>${gs.map(row).join('')}</tbody></table></div>`;
  const top = doNow.length ? `<h3 class="my-h">Do now (${doNow.length})</h3>${table(doNow)}` : '<p class="small muted my-h">Nothing needs you right now.</p>';
  const rest = fine.length ? `<details class="my-fine"${plan.fineOpen ? ' open' : ''}><summary class="small">Fine as is (${fine.length})</summary>${table(fine)}</details>` : '';
  el.innerHTML = shown.length ? top + rest : '<div class="empty">No listings for this character.</div>';
  const det = el.querySelector('.my-fine');
  if (det) det.addEventListener('toggle', () => { plan.fineOpen = det.open; });
}

// ------------------------------------------------------------------ the model

// Facts about one house's market for one item, from the stats window.
function houseFacts(X, info) {
  if (!X || !info) return null;
  const n = Math.max(1, info.n - 1);
  const days = Math.max(1 / 24, info.spanH / 24);
  const rate = X[X_SOLD] / days;
  const f = {
    cur: X[X_QTY] > 0 ? X[X_MIN] : 0, cnt: X[X_CNT], cheap: X[X_CHEAP],
    p20: X[X_P20], med: X[X_MED], p80: X[X_P80],
    rate, saleFrac: X[X_SALESNAPS] / n, listedFrac: X[X_LISTED] / Math.max(1, info.n),
    med24: X[X_MED24], medPrev: X[X_MEDPREV], cnt24: X[X_CNT24],
    rate24: info.span24H > 0 ? X[X_SOLD24] / (info.span24H / 24) : rate,
    saleMed: X[X_SALEMED], saleP25: X[X_SALEP25], saleN: X[X_SALEN],
  };
  // the price it really sells at: the cheapest listing just before each sale, when there are enough sales to tell
  f.normal = f.saleN >= 3 && f.saleMed > 0 ? f.saleMed : f.med;
  f.low = f.saleN >= 3 && f.saleP25 > 0 ? f.saleP25 : f.p20;
  f.trend = f.med24 > 0 && f.medPrev > 0 ? f.med24 / f.medPrev - 1 : 0;
  f.falling = f.trend < -0.15;
  f.rising = f.trend > 0.2;
  f.surge = f.cnt24 >= 0 && f.cnt - f.cnt24 >= 4 && f.cnt >= 1.5 * Math.max(1, f.cnt24);
  return f;
}

// Evaluates buying an item on `from` and listing it for 24h on `to` (same house = relist).
// Returns the trade, with `fail` reasons when it shouldn't go on the main list.
function evalTrade(r, S, info, from, to, cfg, dups, opts) {
  const k = PLAN_KEYS;
  const B = S[k.indexOf(from)], X = S[k.indexOf(to)];
  if (!B || !(B[X_QTY] > 0) || !X) return null;
  const bf = houseFacts(B, info[from]), sf = from === to ? bf : houseFacts(X, info[to]);
  if (!sf || !(sf.med > 0)) return null;
  const buy = B[X_MIN];
  const flags = [], fail = [];

  // list price: undercut the cheapest listing, unless it's a spike or the shelf is empty
  let list, basis;
  const ref = sf.falling ? Math.min(sf.normal, sf.med24 || sf.normal) : sf.normal;
  if (from === to) {
    // relist: the cheapest listing is the one we buy, so sell at the usual floor
    list = sf.low; basis = 'low end of what it sells at';
  } else if (!sf.cur) {
    list = ref; basis = 'shelf empty: usual selling price'; flags.push({ t: 'shelf empty', good: true, tip: `Nothing listed in ${PLACE[to]} right now; it usually sells around ${moneyText(ref)}.` });
  } else if (sf.cur > ref * 1.25) {
    list = Math.min(sf.cur - 1, ref); basis = 'cheapest listing is a spike: usual selling price';
    flags.push({ t: 'spike skipped', tip: `Cheapest listing ${moneyText(sf.cur)} is well above the usual ${moneyText(ref)}, so it lists at the usual price.` });
  } else {
    list = sf.cur - 1; basis = 'undercut by 1c';
  }
  if (opts && opts.listAt) { list = opts.listAt; basis = opts.basis || basis; }
  list = Math.max(1, Math.round(list));
  const floor = Math.max(1, Math.min(sf.low || list, list));

  // how many to buy: about half of the sales you can expect to win in a day
  const share = sf.rate * 0.7;
  let qty = Math.max(1, Math.min(cfg.maxQty, Math.round(share * 0.5)));
  const oneOff = bf.cheap <= 1 && bf.med > buy * 1.8;
  qty = Math.min(qty, Math.max(1, B[X_CHEAP]));
  if (oneOff) qty = 1;
  if (sf.cnt >= 20 && sf.rate < sf.cnt / 2) qty = Math.min(qty, 2);
  if (opts && opts.qty) qty = opts.qty;

  const cut = to === 'n' ? cfg.ncut : cfg.fcut;
  const dep = Math.max(1, Math.round((r.sell || 0) * (to === 'n' ? cfg.dep.n : cfg.dep.f)));
  const post = from === to ? 0 : POSTAGE;
  // only the first unit is sure to cost the lowest price; budget the rest at the top of the cheap band (+10%)
  const avgBuy = lineCost(buy, qty) / qty;
  const profit = list * (1 - cut) - avgBuy - post;
  const floorProfit = floor * (1 - cut) - avgBuy - post;
  const roi = profit / (avgBuy + dep);
  const cap = Math.round(buy + Math.max(0, floorProfit) * 0.5);

  let st = qty > 0 ? Math.min(qty, share) / qty : 0;
  if (sf.saleFrac < 0.15) st *= 0.6;
  if (sf.surge) st *= 0.6;
  if (sf.falling) st *= 0.6;
  if (opts && opts.stMul) st *= opts.stMul;
  st *= cfg.calib || 1;
  st = Math.min(0.95, st);
  const ev = qty * (st * profit - (1 - st) * dep);

  // reasons to keep it off the main list
  if (!r.name) fail.push('no item name yet: you can’t search for it');
  else if ((dups.get(r.name) || 0) > 1) fail.push('two items share this name: easy to buy the wrong one');
  if (sf.rate < 2) fail.push(`rarely sells in ${PLACE[to]} (${sf.rate.toFixed(1)}/day)`);
  else if (sf.saleFrac < 0.1) fail.push(`sales are lumpy (in ${Math.round(sf.saleFrac * 100)}% of hours)`);
  if (sf.listedFrac < 0.3 && sf.cur) fail.push('rarely listed: price history is thin');
  if (sf.falling) fail.push(`price falling in ${PLACE[to]} (${Math.round(sf.trend * 100)}% in 24h)`);
  if (floorProfit <= 0) fail.push('loses money if you drop to the floor');
  if (profit < cfg.minProfit) fail.push('profit below your minimum');
  if (roi < cfg.minRoi) fail.push('ROI below your minimum');
  if (ev <= 0) fail.push('expected to lose its deposit more than it earns');

  // badges
  if (sf.rate >= 15) flags.push({ t: `fast: ${Math.round(sf.rate)}/day`, good: true });
  else flags.push({ t: `${sf.rate.toFixed(1)}/day` });
  if (sf.saleFrac >= 0.4) flags.push({ t: `steady: sells ${Math.round(sf.saleFrac * 100)}% of hours`, good: true });
  if (sf.cnt <= 3 && sf.cur) flags.push({ t: `only ${sf.cnt} listed`, good: true });
  if (sf.cnt >= 20) flags.push({ t: `${sf.cnt} listed`, tip: 'Lots of competition: expect to relist.' });
  if (oneOff) flags.push({ t: 'one cheap copy', tip: `Usually costs ${moneyText(bf.med)} in ${PLACE[from]}; you can't repeat this price.` });
  if (sf.surge) flags.push({ t: 'listings surging', warn: true, tip: `${PLACE[to]} auctions went ${sf.cnt24} → ${sf.cnt} in 24h.` });
  if (sf.rising) flags.push({ t: `price up ${Math.round(sf.trend * 100)}%`, good: true });
  if (from !== to && bf.falling) flags.push({ t: `${PLACE[from]} price falling`, tip: 'It may get cheaper to buy; buy only what you can list now.' });

  return { r, from, to, buy, list, floor, basis, cap, dep, cut, profit, floorProfit, roi, qty, st, ev, sf, bf, flags, fail, cheap: B[X_CHEAP] };
}

// Every candidate trade, split into the main list, experiments, and traps.
function buildCandidates(stats, cfg) {
  const dups = dupNames();
  const info = stats.info;
  const byId = new Map(state.market.items.map((r) => [String(r.id), r]));
  const main = [], exp = [], avoid = [];
  const mine = cfg.mine || new Set();
  // stop rule: over STOCK_DAYS of it already listed on a house, buy no more of it for that house
  // (mine already skips anything you have up; this keeps the rule if that ever loosens)
  const full = (id, k) => overStock(cfg.stock && cfg.stock.get(id + '@' + k));
  for (const [id, S] of Object.entries(stats.items)) {
    const m = stats.meta && stats.meta[id];
    const r = byId.get(id) || (m ? { id: +id, name: m[0], sell: m[1], q: m[2], icon: m[3] } : { id: +id });
    for (const [from, to] of planRoutes(cfg)) {
      // you already have it up on one of these houses: don't compete with yourself or buy your own
      if (mine.has(id + '@' + to) || mine.has(id + '@' + from) || full(id, to)) continue;
      const t = evalTrade(r, S, info, from, to, cfg, dups);
      if (!t) continue;
      if (!t.fail.length) { main.push(t); continue; }
      const nominal = t.profit >= cfg.minProfit && t.roi >= cfg.minRoi;
      const hard = t.fail.some((x) => /name/.test(x));
      if (!hard) {
        const e = experiment(t, r, S, info, from, to, cfg, dups);
        if (e) { exp.push(e); continue; }
      }
      // traps worth showing: things that do sell, or that look sellable but hide a catch
      if (nominal && (t.sf.rate >= 0.5 || t.fail.some((x) => /share this name/.test(x)))) avoid.push(t);
    }
    // relist experiment: someone dumped one far under the usual price on a house you can reach
    for (const k of cfg.horde ? ['a', 'n', 'h'] : ['a', 'n']) {
      if (mine.has(id + '@' + k) || full(id, k)) continue;
      const e = dipRelist(r, S, info, k, cfg, dups);
      if (e) exp.push(e);
    }
  }
  main.sort((x, y) => y.ev - x.ev);
  exp.sort((x, y) => y.ev - x.ev);
  avoid.sort((x, y) => y.profit * y.qty - x.profit * x.qty);
  return { main, exp, avoid };
}

// A trade that failed the safety checks only for reasons a hunch could overcome.
function experiment(t, r, S, info, from, to, cfg, dups) {
  const sf = t.sf;
  const only = (re) => t.fail.every((x) => re.test(x));
  // Pricey but slow: one unit can wait a day or two.
  if (sf.rate >= 0.5 && sf.rate < 2 && sf.saleFrac >= 0.05 && !sf.falling && t.floorProfit >= 10000 && only(/rarely sells|lumpy|deposit/)) {
    const e = evalTrade(r, S, info, from, to, cfg, dups, { qty: 1, stMul: 1 });
    // planned over two 24h listings: two chances to sell, up to two lost deposits
    const st2 = 1 - (1 - e.st) ** 2;
    // first listing expires with (1 - st), the second with (1 - st)^2: each loses a deposit
    e.ev = st2 * e.profit - ((1 - e.st) + (1 - e.st) ** 2) * e.dep;
    e.st = st2;
    if (!(e.ev > 0)) return null;
    e.idea = `Worth ${moneyText(e.profit)} if it sells, and ${PLACE[to]} sells about ${sf.rate.toFixed(1)} a day without the price sliding. One unit can sit through a relist.`;
    e.wrong = `It hasn't sold after two 24h listings, or someone lists under ${moneyText(e.floor)}.`;
    e.kind = 'slow but pricey';
    return e.profit > 0 ? e : null;
  }
  // Momentum: the selling side's price is climbing and sales are keeping up.
  // (capped: a jump of more than +100% is usually one greedy listing, not a real move)
  if (sf.rising && sf.trend <= 1 && sf.saleN >= 3 && sf.rate24 >= sf.rate && sf.rate >= 2 && only(/ROI|profit below|deposit/)) {
    const listAt = Math.max(t.list, Math.min(sf.med24, sf.normal * 1.5));
    // someone already sells cheaper than the new level: the move has faded
    if (sf.cur > 0 && sf.cur < listAt) return null;
    const e = evalTrade(r, S, info, from, to, cfg, dups, { qty: 1, listAt, basis: 'last 24h price (rising)', stMul: 0.8 });
    if (e.roi < cfg.minRoi * 0.5 || e.profit < cfg.minProfit || !(e.ev > 0)) return null;
    e.idea = `${PLACE[to]} price is up ${Math.round(sf.trend * 100)}% in 24h and sales are keeping pace, so list at the new level.`;
    e.wrong = `The price drops back under ${moneyText(t.list)} or sales stop.`;
    e.kind = 'momentum';
    return e;
  }
  return null;
}

// Someone listed one far under the usual price, on a market that isn't sliding: buy it and relist.
function dipRelist(r, S, info, k, cfg, dups) {
  const X = S[PLAN_KEYS.indexOf(k)];
  if (!X || !(X[X_QTY] > 0)) return null;
  const f = houseFacts(X, info[k]);
  if (!f || f.falling || f.rate < 2 || f.saleFrac < 0.15 || !(f.p20 > 0)) return null;
  if (!(f.cur <= f.p20 * 0.6) || f.cheap > 3) return null;
  const e = evalTrade(r, S, info, k, k, cfg, dups, { qty: Math.min(f.cheap, 2), stMul: 0.8 });
  if (!e || e.fail.some((x) => /name/.test(x)) || e.profit < cfg.minProfit || e.roi < 1 || !(e.ev > 0)) return null;
  e.idea = `${f.cheap} listed at ${moneyText(f.cur)}, well under the usual ${moneyText(f.p20)}–${moneyText(f.med)}, and the market isn't sliding. Buy and relist in ${PLACE[k]}.`;
  e.wrong = `More appear at the cheap price (a new normal), or it doesn't sell at ${moneyText(e.list)} within a day.`;
  e.kind = 'dip relist';
  return e;
}

// Spends each purse on the best trades, then works out which character needs gold mailed.
function allocate(cands, cfg) {
  // each character keeps cfg.keep back: your minimum, or more when relists come due soon
  const keep = cfg.keep || { a: cfg.reserve, n: cfg.reserve, h: cfg.reserve };
  const pools = { A: cfg.gold.a + cfg.gold.n - keep.a - keep.n, H: cfg.horde ? cfg.gold.h - keep.h : 0 };
  const left = { A: Math.max(0, pools.A), H: Math.max(0, pools.H) };
  const expLeft = { A: left.A * cfg.expShare, H: left.H * cfg.expShare };
  left.A -= expLeft.A; left.H -= expLeft.H;
  // The cheap copies on a buying house and the sales on a selling house are shared by every route,
  // so each item gets at most one line per buying house and one per selling house.
  const usedBuy = new Set(), usedSell = new Set();
  const take = (list, budget, out) => {
    for (const t of list) {
      const kb = t.r.id + '@' + t.from, ks = t.r.id + '>' + t.to;
      if (usedBuy.has(kb) || usedSell.has(ks)) continue;
      const p = poolOf(t.from, t.to);
      const post1 = t.from === t.to ? 0 : POSTAGE;
      let q = t.qty;
      while (q >= 1 && lineCost(t.buy, q) + q * (t.dep + post1) > budget[p]) q--;
      if (q < 1) continue;
      const line = { ...t, qty: q, cost: lineCost(t.buy, q), deps: q * t.dep, post: q * post1 };
      line.ev = t.qty ? t.ev * (q / t.qty) : 0;
      budget[p] -= line.cost + line.deps + line.post;
      usedBuy.add(kb); usedSell.add(ks);
      out.push(line);
    }
  };
  const main = [], exp = [];
  take(cands.main, left, main);
  take(cands.exp, expLeft, exp);
  // per character: buying needs gold where you buy, deposits where you sell, postage where you mail from
  const need = { a: 0, n: 0, h: 0 };
  for (const l of [...main, ...exp]) { need[who(l.from, l)] += l.cost + l.post; need[who(l.to, l)] += l.deps; }
  let mail = null;
  // mail for planned trades and kept relist gold, never more than the sender can spare (it keeps its own reserve)
  const send = (from, to) => {
    const short = need[to] + keep[to] - cfg.gold[to];
    const spare = cfg.gold[from] - need[from] - keep[from] - POSTAGE;
    if (!(short > 0) || !(spare > 0)) return null; // a shortfall from its kept relist gold counts too, so the other alt covers it, not your main
    const amt = Math.min(Math.ceil(short / 500) * 500, Math.floor(spare));
    return amt > 0 ? { from, to, amt } : null;
  };
  mail = send('a', 'n') || send('n', 'a');
  return { main, exp, need, mail, pools };
}

// ------------------------------------------------------------------ data

async function loadStats() {
  const r = await fetch('/api/stats?hours=72');
  plan.stats = await r.json();
  if (state.tab === 'plan') renderPlan();
  runCheck();
}

// Self-test: rebuild the plan as of 24h ago from the 48h before it, then look at what happened.
async function runCheck() {
  const st = plan.stats;
  if (!st || plan.checking || !state.market) return;
  const ends = ['a', 'n'].map((k) => st.info[k] && st.info[k].end).filter(Boolean);
  if (ends.length < 2) return;
  const T = Math.min(...ends) - 86400;
  if (plan.checkFor === T) return;
  plan.checking = true;
  try {
    const cfg = planCfg();
    const past = await (await fetch(`/api/stats?hours=48&asOf=${T}`)).json();
    const firsts = ['a', 'n'].map((k) => past.info[k] && past.info[k].first).filter(Boolean);
    if (!firsts.length || T - Math.max(...firsts) < 24 * 3600) { plan.check = { short: true }; plan.checkFor = T; plan.calib = 1; return; }
    const picks = buildCandidates(past, { ...cfg, horde: false, calib: 1, mine: new Set(), stock: new Map() }).main.slice(0, 40);
    if (!picks.length) { plan.check = { picks: [], T }; plan.checkFor = T; plan.calib = 1; return; }
    const out = await (await fetch(`/api/outcomes?ids=${picks.map((p) => p.r.id).join(',')}&from=${T}&to=${T + 86400}`)).json();
    for (const p of picks) {
      const pts = ((out.items[String(p.r.id)] || {})[p.to] || []);
      const at = new Map(pts.map((x) => [x[0], x]));
      let prevMin = p.sf.cur, sold = 0, lowest = Infinity;
      for (const ts of out.snaps[p.to] || []) {
        const x = at.get(ts);
        // a sale counts for us only if our listing would have been the cheapest just before it
        if (x && x[4] > 0 && (!prevMin || prevMin >= p.list)) sold += x[4];
        prevMin = x && x[2] > 0 ? x[1] : 0;
        if (prevMin) lowest = Math.min(lowest, prevMin);
      }
      p.soldReal = Math.min(p.qty, sold);
      p.realized = p.soldReal * p.profit - (p.qty - p.soldReal) * p.dep;
      p.undercut = lowest < p.list ? lowest : 0;
    }
    plan.check = { T, picks };
    plan.checkFor = T;
    // self-calibration: scale today's sell chances by how the model did yesterday
    const units = picks.reduce((a, x) => a + x.qty * x.st, 0), sold = picks.reduce((a, x) => a + x.soldReal, 0);
    plan.calib = units >= 20 ? Math.max(0.35, Math.min(1.2, sold / units)) : 1;
    if (state.tab === 'plan') renderPlan();
  } catch (e) { console.error(e); plan.calib = 1; }
  finally { plan.checking = false; if (state.tab === 'plan') renderPlanCheck(); }
}

// ------------------------------------------------------------------ rendering

function renderPlan() {
  syncHorde();
  if (typeof syncLedgerGold === 'function') { syncLedgerGold(); renderLedger(); }
  if (!plan.stats || !state.market) { $('#plan-summary').innerHTML = '<div class="empty">Loading price history…</div>'; return; }
  const cfg = planCfg();
  const cands = buildCandidates(plan.stats, cfg);
  const alloc = allocate(cands, cfg);
  plan.last = { cands, alloc, cfg };
  renderFresh();
  renderSummary(alloc, cfg);
  renderMyListings(cfg);
  renderSession(alloc, cfg); // after My listings: it reuses its rows (plan.groups)
  renderPlanTables(alloc, cfg);
  renderAvoid(cands.avoid, cfg);
  renderPlanCheck();
  queueTaken();
}

function renderFresh() {
  const s = state.status, info = plan.stats.info;
  const age = (k) => (info[k] ? ago(info[k].end) : '—');
  const hist = (k) => (info[k] ? `${(info[k].spanH / 24).toFixed(1)} days` : '—');
  const next = s && s.nextPoll ? new Date(s.nextPoll * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '—';
  // the shared copy: what your partner trades is left out of this plan (hosted.js reads their list)
  let partner = '';
  if (typeof takenInfo === 'function') {
    const t = takenInfo();
    partner = t.ok ? `Leaving ${t.count} item${t.count === 1 ? '' : 's'} to your partner (their list updated ${ago(t.at)}).`
      : t.err === 'missing' ? 'Your partner’s list hasn’t been published yet.'
      : t.err ? `Couldn’t read your partner’s list (${esc(t.err)}). Trying again in a few minutes.`
      : 'Checking your partner’s list…';
    partner = `<br><span class="partner-line">${partner}</span>`;
  }
  $('#plan-age').innerHTML = `Prices from Blizzard's latest snapshot: ${PLACE.a} <b>${age('a')}</b>, Booty Bay <b>${age('n')}</b>${plan.stats.info.h && $('#p-horde').value === 'on' ? `, Orgrimmar <b>${age('h')}</b>` : ''}. ${window.HOSTED ? 'Blizzard publishes about once an hour and this copy picks them up within the hour; the page checks for new ones every minute.' : `Blizzard publishes about once an hour; the collector checks every ${s ? s.pollMinutes : 20} min (next ${next}) and this page updates itself.`} History used: last ${hist('n')}.${partner}`;
}

// ------------------------------------------------------------------ sharing (your own dashboard only)

// The page's part of the "taken" list your partner's shared copy reads, so their planner leaves your trades alone:
// listings you typed in (unsold, for 2 days from when you listed them) and every line of the current plan
// (both houses, for 12 to 18 hours). The server adds the addon's listings and publishes the lot (see /api/taken).
const TAKEN_HOURS = 12;
function takenPagePart() {
  const now = Math.floor(Date.now() / 1000);
  const by = new Map();
  // one entry per item@house: the latest "until" wins, and a listing beats a plan line on a tie
  const put = (id, h, u, k) => {
    id = Number(id); u = Math.floor(u);
    if (!id || !PLAN_KEYS.includes(h) || !(u > now)) return;
    const key = id + '@' + h, o = by.get(key);
    if (!o || u > o.u || (u === o.u && k === 'l' && o.k !== 'l')) by.set(key, { id, h, u, k });
  };
  for (const m of allMyListings()) if (m.src !== 'addon' && !m.sold) put(m.id, m.house, m.at + 2 * 86400, 'l');
  const al = plan.last && plan.last.alloc;
  if (al) {
    // at least 12 hours, rounded up to the next 6-hour mark, so the published list doesn't change with every render
    const until = Math.ceil((now + TAKEN_HOURS * 3600) / 21600) * 21600;
    for (const l of [...al.main, ...al.exp]) {
      put(l.r.id, l.from, until, 'p');
      put(l.r.id, l.to, until, 'p');
    }
  }
  return [...by.values()].sort((x, y) => x.id - y.id || (x.h < y.h ? -1 : x.h > y.h ? 1 : 0));
}

// Sent a few seconds after the plan settles, when it changed or every 10 minutes. An older server
// without /api/taken just answers 404, which is ignored.
const TAKEN_EVERY = 600000;
function queueTaken() {
  if (window.HOSTED) return;
  clearTimeout(plan.takenTimer);
  plan.takenTimer = setTimeout(() => {
    const items = takenPagePart();
    // plan lines' "until" steps forward every 6 hours, so only what is on the list (and typed listings' times) counts as a change
    const sig = items.map((x) => `${x.id}@${x.h}:${x.k}${x.k === 'l' ? x.u : ''}`).join(',');
    if (sig === plan.takenSig && Date.now() - (plan.takenAt || 0) < TAKEN_EVERY) return;
    plan.takenSig = sig; plan.takenAt = Date.now();
    postTaken(items, false).catch(() => {});
  }, 5000);
}
async function postTaken(items, publish) {
  return fetch('/api/taken' + (publish ? '?publish=1' : ''), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }),
  });
}

// Setup & status: "Share with your partner" (repository, password, automatic sharing, last result).
const share = { data: null, missing: false, filled: false, loadedAt: 0, busy: false, msg: '', msgAt: 0 };
// a note on the last thing you did, shown for 20 seconds
const shareMsg = (t) => { share.msg = t || ''; share.msgAt = Date.now(); };
const shareNote = () => (share.msg && Date.now() - share.msgAt < 20000 ? share.msg : '');
async function loadShare(force) {
  if (window.HOSTED || share.busy) return;
  if (!force && Date.now() - share.loadedAt < 15000) { renderShare(); return; }
  share.loadedAt = Date.now();
  try {
    const r = await fetch('/api/share');
    if (r.status === 404) { share.missing = true; share.data = null; }
    else if (r.ok) { share.missing = false; share.data = await r.json(); }
    else shareMsg(`The dashboard answered ${r.status}.`);
  } catch (e) { shareMsg('Couldn’t reach the dashboard.'); }
  renderShare();
}
function renderShare() {
  const el = $('#sh-status');
  if (!el) return;
  const d = share.data;
  ['#sh-save', '#sh-now'].forEach((id) => { const b = $(id); if (b) b.disabled = share.missing || share.busy; });
  if (share.missing) { el.textContent = 'Restart the dashboard to turn on sharing.'; return; }
  if (!d) { el.textContent = shareNote() || 'Reading the sharing settings…'; return; }
  // fill the boxes once (and after a save), never while you type
  if (!share.filled) {
    share.filled = true;
    $('#sh-repo').value = d.repo || '';
    $('#sh-auto').checked = d.auto !== false;
    $('#sh-pw').value = '';
  }
  $('#sh-pw').placeholder = d.hasPassword ? 'unchanged' : 'the site password';
  $('#sh-now').disabled = share.busy || !d.configured;
  let t;
  if (!d.configured) t = 'Not set up yet: fill in the repository and password, then Save.';
  else if (d.lastError) t = `Last try failed: ${d.lastError}`;
  else if (d.lastPublished) t = `Last shared ${ago(d.lastPublished)}, ${d.count} item${d.count === 1 ? '' : 's'}.`;
  else t = 'Not shared yet.';
  if (d.configured && d.pending) t += d.auto ? ' Changes waiting: they go out within a few minutes.' : ' Changes waiting: click Share now.';
  else if (d.configured && !d.auto) t += ' Automatic sharing is off: click Share now after you trade.';
  el.textContent = (shareNote() ? shareNote() + ' ' : '') + t;
}
function initShare() {
  const save = $('#sh-save'), now = $('#sh-now');
  if (window.HOSTED || !save || !now) return;
  const busy = async (msg, fn) => {
    share.busy = true; shareMsg(msg); renderShare();
    try { await fn(); } catch (e) { shareMsg('Couldn’t reach the dashboard.'); }
    share.busy = false;
    await loadShare(true);
  };
  save.addEventListener('click', () => {
    const repo = $('#sh-repo').value.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { shareMsg('Repository: owner/name, like the end of its GitHub address.'); renderShare(); return; }
    const password = $('#sh-pw').value;
    // empty keeps the saved password; a new one must be long enough that guessing it against the public files is hopeless
    if (password && password.length < 10) {
      shareMsg('Password: use at least 10 characters (a few random words work well). Not saved.');
      renderShare(); $('#sh-pw').focus(); return;
    }
    busy('Saving…', async () => {
      const r = await fetch('/api/share', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo, password, auto: $('#sh-auto').checked }) });
      shareMsg(r.ok ? 'Saved.' : r.status === 404 ? '' : `Not saved: the dashboard answered ${r.status}.`);
      if (r.status === 404) share.missing = true;
      if (r.ok) share.filled = false;
    });
  });
  now.addEventListener('click', () => busy('Sharing…', async () => {
    const r = await postTaken(takenPagePart(), true);
    shareMsg(r.ok ? 'Sent.' : r.status === 404 ? '' : `The dashboard answered ${r.status}.`);
    if (r.status === 404) share.missing = true;
    // the upload runs in the background: look again shortly
    if (r.ok) setTimeout(() => loadShare(true), 4000);
  }));
  // read when Setup & status opens (renderStatus calls loadShare)
}

// What purse k spends on the plan, and the gold it has once the planned mail has moved.
function purseSpend(al, cfg, k) {
  const all = [...al.main, ...al.exp];
  const sum = (ls, f) => ls.reduce((a, l) => a + f(l), 0);
  let have = cfg.gold[k];
  if (al.mail && al.mail.from === k) have -= al.mail.amt;
  if (al.mail && al.mail.to === k) have += al.mail.amt;
  return {
    buys: sum(all.filter((l) => who(l.from, l) === k), (l) => l.cost),
    deps: sum(all.filter((l) => who(l.to, l) === k), (l) => l.deps),
    post: sum(all.filter((l) => who(l.from, l) === k), (l) => l.post),
    have,
  };
}
const ucap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function renderSummary(al, cfg) {
  const sum = (ls, f) => ls.reduce((a, l) => a + f(l), 0);
  const all = [...al.main, ...al.exp];
  const ev = sum(all, (l) => l.ev);
  const spend = sum(all, (l) => l.cost + l.deps + l.post);
  const chars = ['a', 'n'].concat(cfg.horde ? ['h'] : []);
  const card = (k) => {
    const { buys, deps, post, have } = purseSpend(al, cfg, k);
    const leftover = have - buys - deps - post;
    // what the gold figure counts: the addon's landed gold (or the next hour's), or what you typed
    const box = document.getElementById('p-gold-' + k);
    const auto = !!(box && box.readOnly);
    const until = auto && typeof ledgerUntil === 'function' ? ledgerUntil() : 0;
    const soon = $('#p-arriving') && $('#p-arriving').checked;
    const goldLabel = !auto ? 'Gold (typed in)' : soon ? `Gold by ${ledgerClock(until)}` : 'Gold ready now';
    const goldTip = auto ? 'On hand, in the mailbox, and mailed or sold-auction gold that has landed' + (soon ? ' (or lands within the hour)' : '') : 'The number you typed above';
    const later = auto && typeof ledgerLater === 'function' ? ledgerLater(until)[k] : null;
    const rl = cfg.relist && cfg.relist[k];
    const keep = cfg.keep ? cfg.keep[k] : cfg.reserve;
    const keepLine = rl && rl.amt >= cfg.reserve
      ? `<dt title="Deposits to relist what runs out soon">Kept for relists due in the next ${cfg.relistH}h</dt><dd>${money(rl.amt)}</dd>
        <dd class="small muted hnote">${rl.n} auction${rl.n === 1 ? '' : 's'}, first ${rl.first <= Date.now() / 1000 ? 'due now' : 'at ' + ledgerClock(rl.first)}</dd>`
      : `<dt>Kept back</dt><dd>${money(keep)}</dd>`;
    const short = have < keep
      ? `<p class="small hwarn">It should keep ${moneyText(keep)} back${rl && rl.amt >= cfg.reserve ? ' for relists' : ''} but has only ${moneyText(Math.max(0, have))}. Collect its sold gold, or mail it some, before you buy.</p>`
      : '';
    return `<div class="hcard"><div class="hname">${dot(k)}${purseTitle(k)}</div><dl>
      <dt title="${esc(goldTip)}">${esc(goldLabel)}</dt><dd>${money(cfg.gold[k])}</dd>
      ${later && later.amt ? `<dt title="Sold-auction gold still in the post, not counted above">Lands later</dt><dd>+${money(later.amt)} by ${ledgerClock(later.at)}</dd>` : ''}
      ${al.mail && al.mail.from === k ? `<dt>Mail to ${purseName(al.mail.to)}</dt><dd>−${money(al.mail.amt)}</dd>` : ''}
      ${al.mail && al.mail.to === k ? `<dt>Mail from ${purseName(al.mail.from)}</dt><dd>+${money(al.mail.amt)}</dd>` : ''}
      <dt>Buys here</dt><dd>${money(buys)}</dd>
      <dt>Deposits to list here</dt><dd>${money(deps)}</dd>
      <dt>Postage</dt><dd>${money(post)}</dd>
      <dt>Left over</dt><dd class="${leftover < 0 ? 'negc' : ''}">${money(leftover)}</dd>
      ${keepLine}</dl>${short}</div>`;
  };
  let mailLine = '<div class="plan-mail muted">No gold needs to move between characters.</div>';
  if (al.mail) {
    const m = al.mail;
    // the gold can ride along only when planned items go the same way
    const items = all.filter((l) => l.from === m.from && l.to === m.to).reduce((a, l) => a + l.qty, 0);
    const how = items
      ? `Put it in the same letter as the ${items} item${items === 1 ? '' : 's'} to ${purseName(m.to)} (saves ${moneyText(POSTAGE)}).`
      : `No items go that way, so it’s a letter of its own (${moneyText(POSTAGE)} postage).`;
    mailLine = `<div class="plan-mail">✉ Mail <b>${moneyText(m.amt)}</b> from ${purseName(m.from)} to ${purseName(m.to)}. ${how}</div>`;
  }
  $('#plan-summary').innerHTML = `
    <div class="plan-kpis">
      <div class="kpi"><div class="kv">${money(ev, { short: true })}</div><div class="kl">Expected profit in 24h</div></div>
      <div class="kpi"><div class="kv">${money(spend, { short: true })}</div><div class="kl">Gold tied up (buys, deposits, postage)</div></div>
      <div class="kpi"><div class="kv">${all.length}</div><div class="kl">Trades (${al.exp.length} experimental)</div></div>
    </div>
    ${mailLine}
    <div class="cards3 plan-chars">${chars.map(card).join('')}</div>`;
}

// ------------------------------------------------------------------ this session

// "This session": what to do in game, one character at a time, in an order that keeps logins low.
// Built from the plan (allocate's lines and mail), My listings' rows (plan.groups) and the addon's
// "Counts toward" picks. v1: no checkboxes, and it rebuilds whenever new data comes in.
const SESSION_FIX = ['relist', 'mail', 'vendor', 'cancel'];
function renderSession(al, cfg) {
  const el = $('#session');
  if (!el) return;
  const chars = typeof ledgerChars === 'function' ? ledgerChars() : [];
  const inc = typeof ledgerIncoming === 'function' ? ledgerIncoming() : {};
  const keys = cfg.horde ? ['a', 'n', 'h'] : ['a', 'n'];
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const qn = (q, name) => `${q} × <b>${esc(name)}</b>`;
  // one block of steps per character; a purse's buying, mail and listing go to the character
  // holding it with the most gold (or "your Stormwind alt" before the addon has data)
  const blocks = new Map();
  const block = (id, k, c) => {
    if (!blocks.has(id)) blocks.set(id, { id, k, c, fix: [], buy: [], arrive: [], send: new Map(), dep: 0, expIn: 0 });
    return blocks.get(id);
  };
  const lead = (k) => { const c = roleChars(k)[0]; return block(c ? c.key : 'p:' + k, k, c || null); };

  // your listings that need you: relist the expired ones, cancel the overpriced ones
  const offWork = new Map(); // characters out of trading (your main): how many of their listings need them
  for (const g of plan.groups || []) {
    if (!SESSION_FIX.includes(g.s.act)) continue;
    const m = g.rep, name = m.name || 'Item #' + m.id;
    let b;
    if (g.who) {
      const c = chars.find((x) => x.key === g.who);
      const role = c ? ledgerRole(c) : '';
      if (!c || !keys.includes(role)) { if (c) offWork.set(c.key, (offWork.get(c.key) || 0) + 1); continue; }
      b = block(c.key, role, c);
    } else b = lead(m.house);
    const f = listingFacts(m);
    const floor = f && f.low > 0 ? ` (don’t go under ${moneyText(f.low)})` : '';
    const at = g.s.target ? ` at <b>${moneyText(g.s.target)}</b>` : '';
    const dep = g.s.dep * g.qty;
    if (g.s.act === 'relist') {
      b.fix.push(`Relist ${qn(g.qty, name)} in ${PLACE[m.house]}${at}${floor}. Deposit ${moneyText(dep)}.`);
      b.dep += dep; b.expIn += g.qty;
    } else if (g.s.act === 'mail') {
      b.fix.push(`Look in the mailbox for ${qn(g.qty, name)}: it ran out or sold. If it’s there, relist it in ${PLACE[m.house]}${at}${floor}.`);
    } else if (g.s.act === 'vendor') {
      b.fix.push(`Sell ${qn(g.qty, name)} to a vendor: relisting it doesn’t pay.`);
    } else {
      b.fix.push(`Cancel ${qn(g.qty, name)} at ${moneyText(m.price)} in ${PLACE[m.house]} (overpriced) and relist${at}${floor}. Deposit ${moneyText(dep)}.`);
      b.dep += dep;
    }
  }

  // planned buys; items bought for the other house are mailed there and listed on arrival
  for (const l of [...al.main, ...al.exp]) {
    const pb = who(l.from, l), pl = who(l.to, l);
    const b = lead(pb);
    const name = l.r.name || 'Item #' + l.r.id;
    const tag = l.idea ? ' <span class="tag">experiment</span>' : '';
    const buy = `Buy ${qn(l.qty, name)} in ${PLACE[l.from]}, only if you see it at <b>${moneyText(l.cap)}</b> or less (cheapest now ${moneyText(l.buy)})`;
    const list = `list at <b>${moneyText(l.list)}</b> for 24h (don’t relist under ${moneyText(l.floor)})`;
    if (pb === pl) { b.buy.push(`${buy}. Then ${l.from === l.to ? '' : `in ${PLACE[l.to]} `}${list}.${tag}`); continue; }
    b.buy.push(`${buy}.${tag}`);
    b.send.set(pl, (b.send.get(pl) || 0) + l.qty);
    lead(pl).arrive.push({ from: pb, text: `List ${qn(l.qty, name)} in ${PLACE[l.to]} at <b>${moneyText(l.list)}</b> for 24h (don’t relist under ${moneyText(l.floor)}).${tag}` });
  }

  // "open the mailbox" step: the gold waiting there (or landing soon) and the expired items to relist
  const collect = (b, extra, again) => {
    const c = b.c, x = c && inc[c.key];
    const gold = again ? 0 : (c && c.mail ? Number(c.mail.money) || 0 : 0) + (x ? x.ready : 0);
    const bits = [];
    if (extra) bits.push(extra);
    if (gold > 0) bits.push(`${moneyText(gold)} ${extra ? 'of gold already there' : 'in gold'}`);
    if (!again && b.expIn) bits.push(plural(b.expIn, 'expired item'));
    const later = !again && x && x.later ? ` Another ${moneyText(x.later)} from sales lands about ${ledgerClock(x.at)}.` : '';
    if (!bits.length && !later) return '';
    return (bits.length ? `Open the mailbox and take everything: ${bits.join(', ')}.` : 'Open the mailbox.') + later;
  };
  // "mail" step: the items for the other house, with the planned gold in the same letter
  const sendStep = (b, to) => {
    const n = b.send.get(to) || 0;
    const gold = al.mail && al.mail.from === b.k && al.mail.to === to ? al.mail.amt : 0;
    const nm = purseName(to);
    if (n && gold) return `Mail the ${plural(n, 'item')} to ${nm}, and put <b>${moneyText(gold)}</b> in the same letter. Postage ${moneyText(n * POSTAGE)}.`;
    if (n) return `Mail the ${plural(n, 'item')} to ${nm}. Postage ${moneyText(n * POSTAGE)}.`;
    if (gold) return `Mail <b>${moneyText(gold)}</b> to ${nm}, in a letter of its own (${moneyText(POSTAGE)}).`;
    return '';
  };

  // login order: whoever the other is waiting on goes first (the one mailing gold, else the only buyer)
  const visits = [], seen = new Set();
  const add = (b, collectStep, work, back) => {
    work = work.filter(Boolean);
    if (!work.length) return; // only mail to collect: no reason to log in for it
    // "<character name> (Booty Bay)", or "Your Booty Bay alt" before the addon has data
    const again = back && seen.has(b.id);
    const nm = b.c ? `<b>${esc(b.c.dn)}</b> <span class="muted">(${b.k === 'h' ? 'Horde' : PLACE[b.k]})</span>` : `<b>${again ? purseName(b.k) : ucap(purseName(b.k))}</b>`;
    const head = `${dot(b.k)}${again ? 'Back to ' : ''}${nm}`;
    let fresh = '';
    if (b.c && !seen.has(b.id) && typeof ledgerSeenAt === 'function') {
      const t = ledgerSeenAt(b.c), age = t ? Date.now() / 1000 - t : Infinity;
      if (age >= LEDGER_FRESH) fresh = ` <span class="small stale">${t ? `Data from ${ledgerAge(t)}` : 'No data saved yet'}: type <code>/reload</code> on it before acting</span>`;
    }
    // its listings here were read long ago: what sold since isn't known, so refresh them before acting
    let look = '';
    if (b.c && !seen.has(b.id) && typeof LEDGER_HOUSE !== 'undefined') {
      let at = 0;
      for (const [hn, h] of Object.entries(b.c.auctions || {})) if (LEDGER_HOUSE[hn] === b.k && h) at = Math.max(at, Number(h.at) || 0);
      if (at && Date.now() / 1000 - at > 3600) look = `Open the auction house and type <code>/reload</code>: your listings here were last read ${ledgerAge(at)}, so what sold since isn't counted yet. The steps below may change once it is.`;
    }
    seen.add(b.id);
    visits.push({ head: head + fresh, steps: [look, collectStep, ...work].filter(Boolean) });
  };
  const hasBuy = (k) => lead(k).buy.length > 0;
  const F = al.mail ? al.mail.from : hasBuy('n') && !hasBuy('a') ? 'n' : 'a';
  const O = F === 'a' ? 'n' : 'a';
  const bF = lead(F), bO = lead(O);
  const sentF = bF.send.get(O) || 0, goldF = al.mail && al.mail.from === F ? al.mail.amt : 0;
  add(bF, collect(bF), [...bF.fix, ...bF.buy, sendStep(bF, O)]);
  const fromF = sentF || goldF ? `what ${purseName(F)} sent (${[sentF ? plural(sentF, 'item') : '', goldF ? moneyText(goldF) : ''].filter(Boolean).join(' and ')})` : '';
  add(bO, collect(bO, fromF), [...bO.arrive.filter((a) => a.from === F).map((a) => a.text), ...bO.fix, ...bO.buy, sendStep(bO, F)]);
  const sentO = bO.send.get(F) || 0;
  add(bF, collect(bF, sentO ? `the ${plural(sentO, 'item')} from ${purseName(O)}` : '', seen.has(bF.id)), bF.arrive.filter((a) => a.from === O).map((a) => a.text), true);
  // anyone else with work: other characters with listings to fix, your Horde character
  for (const b of blocks.values()) if (b !== bF && b !== bO) add(b, collect(b), [...b.fix, ...b.buy]);

  // your main stays out unless a trading character can't pay its deposits even after the planned mail
  const main = chars.find((c) => ledgerIsMain(c));
  const mainName = main ? ` (<b>${esc(main.dn)}</b>)` : '';
  const mainRole = main ? ledgerRole(main) : 'off';
  const mainSteps = [], warn = [];
  let mainGold = main ? (Number(main.money) || 0) + (main.mail ? Number(main.mail.money) || 0 : 0) : 0;
  if (mainRole === 'off') {
    for (const k of keys) {
      const s = purseSpend(al, cfg, k);
      let relist = 0;
      for (const b of blocks.values()) if (b.k === k) relist += b.dep;
      const gap = s.deps + relist - (s.have - s.buys - s.post);
      if (!(gap > 0)) continue;
      const amt = Math.ceil(gap / 500) * 500;
      if (main && mainGold >= amt + POSTAGE) {
        mainSteps.push(`Mail <b>${moneyText(amt)}</b> to ${purseName(k)} so it can pay its deposits.`);
        mainGold -= amt + POSTAGE;
      } else {
        warn.push(`${ucap(purseName(k))} is ${moneyText(amt)} short for its deposits${main ? ', and your main can’t cover it' : ''}. List only what it can pay for.`);
      }
    }
  }
  // the main's gold has to land first, so its step goes to the top
  if (mainSteps.length) visits.unshift({ head: `${dot(main.faction === 'Horde' ? 'h' : 'a')}Your main${mainName}`, steps: mainSteps });
  const offN = main ? offWork.get(main.key) || 0 : 0;
  const mainLine = mainRole !== 'off'
    ? `Your main${mainName} counts toward ${esc(LEDGER_ROLE_LABEL[mainRole] || mainRole)} gold, so it’s in the steps above. Set it to <b>Don’t count</b> in Characters to keep it out of trading.`
    : mainSteps.length ? ''
    : `Main${mainName}: nothing to do.${offN ? ` When you’re on it anyway, ${offN === 1 ? 'one of its listings needs' : `${offN} of its listings need`} you (see My listings).` : ''}`;

  el.innerHTML = (visits.length
    ? `<ol class="session-steps">${visits.map((v) => `<li><div class="session-who">${v.head}</div><ul>${v.steps.map((s) => `<li>${s}</li>`).join('')}</ul></li>`).join('')}</ol>`
    : '<p class="small">Nothing to do in game right now.</p>')
    + warn.map((w) => `<p class="small hwarn">${w}</p>`).join('')
    + (mainLine ? `<p class="small session-main">${mainLine}</p>` : '');
}

// ------------------------------------------------------------------ tables

function planCols(exp) {
  const cols = [
    { key: 'item', label: 'Item', l: true, render: (o) => itemCell(o.r), sort: (o) => o.r.name || '' },
    { key: 'qty', label: 'Qty', title: 'Units to buy (cheap supply left in brackets)', render: (o) => `<b>${o.qty}</b>${o.cheap > o.qty ? ` <span class="muted">(${fmtInt(o.cheap)})</span>` : ''}`, sort: (o) => o.qty },
    { key: 'buy', label: 'Buy', title: 'Cheapest price now, and the most to pay. At the max, about half the profit at the floor is left.', render: (o) => `${money(o.buy)}<span class="muted small">, max ${moneyText(o.cap)}</span>`, sort: (o) => o.buy },
    { key: 'list', label: 'List at', title: 'Your 24h listing price on the selling side', render: (o) => `<span title="${esc(o.basis)}">${money(o.list)}</span>`, sort: (o) => o.list },
    { key: 'floor', label: 'Don’t relist under', title: 'The floor: the low end of what it sells for over 3 days (or the list price, if that’s lower)', render: (o) => money(o.floor), sort: (o) => o.floor },
    { key: 'ev', label: 'Makes', title: 'Expected profit over 24h for the whole line (sell chance × profit − expired deposits). Point at a value for the details.',
      render: (o) => `<span title="${esc(`Profit each ${moneyText(o.profit)} · ROI ${pct(o.roi)} · sell chance ${Math.round(o.st * 100)}% · deposit ${moneyText(o.dep)} each`)}">${money(o.ev, { short: true })}</span>`,
      cls: () => 'pos', sort: (o) => o.ev },
  ];
  cols.push({ key: 'done', label: '', title: 'Click once you have posted it: adds it to My listings', render: (o) => `<button class="btn mini" data-listed="${o.r.id}|${o.to}|${o.qty}|${o.list}">Listed</button>`, sort: () => 0 });
  if (exp) cols.push({ key: 'idea', label: 'Hunch', l: true, render: (o) => `<div class="idea"><span class="tag">${esc(o.kind)}</span> ${esc(o.idea)}<br><span class="muted">Wrong if: ${esc(o.wrong)}</span></div>`, sort: (o) => o.kind });
  else cols.push({ key: 'why', label: 'Why', l: true, render: (o) => badges(o), sort: (o) => o.sf.rate });
  return cols;
}

function badges(o) {
  return `<span class="badges">${o.flags.map((f) => `<span class="tag ${f.good ? 'good' : ''} ${f.warn ? 'comp' : ''}" ${f.tip ? `title="${esc(f.tip)}"` : ''}>${esc(f.t)}</span>`).join(' ')}</span>`;
}

function renderPlanTables(al, cfg) {
  const groups = [];
  for (const [from, to] of planRoutes(cfg)) {
    const lines = al.main.filter((l) => l.from === from && l.to === to);
    // named after the characters doing it, once the addon knows them
    const t = { from, to }, pb = who(from, t), pl = who(to, t);
    const title = !roleChars(pb).length && !roleChars(pl).length ? `Buy in ${PLACE[from]} → list in ${PLACE[to]}`
      : pb === pl ? `${ucap(purseName(pb))} buys in ${PLACE[from]} and lists in ${PLACE[to]}`
      : `${ucap(purseName(pb))} buys in ${PLACE[from]} → ${purseName(pl)} lists in ${PLACE[to]}`;
    groups.push({ id: `plan-${from}${to}`, title, from, to, lines, exp: false });
  }
  groups.push({ id: 'plan-exp', title: 'Experimental picks', lines: al.exp, exp: true });
  const host = $('#plan-tables');
  host.innerHTML = groups.map((g) => {
    const tot = g.lines.reduce((a, l) => a + l.cost, 0), ev = g.lines.reduce((a, l) => a + l.ev, 0);
    const sub = g.exp
      ? `Hunches the history supports but hasn't proven: one unit each, inside your ${Math.round(cfg.expShare * 100)}% experimental budget.`
      : `${g.lines.length} trades · spend ${moneyText(tot)} · expected ${moneyText(ev)}`;
    // g.title is already escaped HTML (names come from esc in purseName)
    return `<div class="plan-group"><h2>${g.exp ? '🧪 ' : `${dot(g.from)}→${dot(g.to)} `}${g.title}</h2><p class="muted small">${sub}</p><div id="${g.id}" class="table-wrap"></div></div>`;
  }).join('');
  for (const g of groups) {
    if (!g.lines.length) {
      document.getElementById(g.id).innerHTML = `<div class="empty">${g.exp ? 'No experimental picks right now.' : 'Nothing safe enough this way right now, or the gold ran out on better trades.'}</div>`;
      continue;
    }
    // routes go in their own table; experiments say which way they go in the item cell
    const cols = planCols(g.exp);
    if (g.exp) cols.splice(1, 0, { key: 'route', label: 'Where', l: true, render: (o) => (o.from === o.to ? `<span class="route">${dot(o.from)}${PLACE[o.from]} relist</span>` : `<span class="route">${dot(o.from)}${PLACE[o.from]} → ${dot(o.to)}${PLACE[o.to]}</span>`), sort: (o) => o.from + o.to });
    renderTable(g.id, cols, g.lines.slice(), { key: 'ev', dir: -1 }, (o) => openDetail(o.r.id));
  }
}

// Traps: trades that pass on raw price but fail a safety check. Only ones you could afford one of now.
function renderAvoid(list, cfg) {
  const gold = (t) => (poolOf(t.from, t.to) === 'H' ? cfg.gold.h : cfg.gold.a + cfg.gold.n);
  const rows = list.filter((t) => t.buy + t.dep + (t.from === t.to ? 0 : POSTAGE) <= gold(t)).slice(0, 25);
  const cnt = $('#plan-avoid-n');
  if (cnt) cnt.textContent = rows.length;
  if (!rows.length) { $('#plan-avoid').innerHTML = '<div class="empty">No traps you could afford right now.</div>'; return; }
  renderTable('plan-avoid', [
    { key: 'item', label: 'Item', l: true, render: (o) => itemCell(o.r), sort: (o) => o.r.name || '' },
    { key: 'route', label: 'Way', l: true, render: (o) => `<span class="route">${dot(o.from)}→${dot(o.to)}</span>`, sort: (o) => o.from + o.to },
    { key: 'profit', label: 'Looks like', title: 'Profit each it appears to offer', render: (o) => money(o.profit), sort: (o) => o.profit },
    { key: 'why', label: 'Why skip', l: true, render: (o) => `<span class="small">${esc(o.fail.filter((x) => !/below your minimum/.test(x)).join('; ') || o.fail.join('; '))}</span>`, sort: (o) => o.fail[0] || '' },
  ], rows, { key: 'profit', dir: -1 }, (o) => openDetail(o.r.id));
}

// The self-test as one line under the price ages; the details and every pick fold out below it.
function renderPlanCheck() {
  const el = $('#plan-check');
  if (!el) return;
  const st = plan.stats, s = state.status;
  const snaps = s ? s.houses.filter((h) => h.key !== 'h' || hasHorde()).map((h) => `${HOUSES[h.key]} ${h.snapshots}`).join(', ') : '';
  const span = s && s.houses.length ? (Math.max(...s.houses.map((h) => h.lastTs)) - Math.min(...s.houses.map((h) => h.firstTs))) / 86400 : 0;
  const hist = `History: ${span.toFixed(1)} days (${esc(snaps)} snapshots).`;
  const c = plan.check;
  if (!st || !c) { el.textContent = 'Self-test: running…'; return; }
  if (c.short) { el.textContent = 'Self-test: it needs 2 days of history before the last 24 hours.'; return; }
  if (!c.picks.length) { el.textContent = 'Self-test: the planner had no picks 24 hours ago.'; return; }
  const p = c.picks;
  const n = p.length, hit = p.filter((x) => x.soldReal > 0).length;
  const units = p.reduce((a, x) => a + x.qty, 0), soldU = p.reduce((a, x) => a + x.soldReal, 0);
  const predU = p.reduce((a, x) => a + x.qty * x.st, 0);
  const predEv = p.reduce((a, x) => a + x.ev, 0), real = p.reduce((a, x) => a + x.realized, 0);
  const verdict = soldU >= predU * 0.85 ? 'on target or better' : soldU >= predU * 0.6 ? 'a bit optimistic' : 'too optimistic: trust the floor prices more than the list prices';
  const rows = p.slice().sort((a, b) => b.ev - a.ev).map((x) => `<tr><td class="l">${esc(x.r.name || '#' + x.r.id)}</td><td class="l"><span class="route">${dot(x.from)}→${dot(x.to)}</span></td><td>${money(x.list)}</td><td>${x.qty}</td><td>${Math.round(x.st * 100)}%</td><td class="${x.soldReal ? 'pos' : 'neg'}">${x.soldReal}</td><td>${x.undercut ? money(x.undercut) : '<span class="muted">—</span>'}</td></tr>`).join('');
  const line = `Yesterday’s picks: <b>${soldU} of ${units}</b> units sold (predicted ${Math.round(predU)})${plan.calib !== 1 ? `; sell chances ×${plan.calib.toFixed(2)}` : ''}.`;
  el.innerHTML = `<details class="plan-check"${plan.checkOpen ? ' open' : ''}><summary>${line}</summary>
    <p>I rebuilt the plan as it would have looked <b>24 hours ago</b>, using only the 2 days before that, and checked what happened next. A sale counts only if your listing would have been the cheapest when it happened.
      ${hit} of ${n} picks sold at least one. Profit realized ${moneyText(real)} (predicted ${moneyText(predEv)}). Verdict: <b>${verdict}</b>.
      ${plan.calib !== 1 ? `To correct for it, today's sell chances and expected profit are multiplied by <b>${plan.calib.toFixed(2)}</b>. This recalibrates with every new snapshot.` : ''} ${hist}</p>
    <div class="table-wrap"><table class="check-table"><thead><tr><th class="l">Item</th><th class="l">Way</th><th>Listed at</th><th>Qty</th><th>Predicted</th><th>Sold</th><th>Undercut to</th></tr></thead><tbody>${rows}</tbody></table></div>
  </details>`;
  // stays open across the page's own refreshes once you open it
  const det = el.querySelector('details');
  det.addEventListener('toggle', () => { plan.checkOpen = det.open; });
}
