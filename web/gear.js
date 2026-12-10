'use strict';

// My character: reads the character's equipped gear from Blizzard's profile API and flags
// auction house items and dungeon drops that beat it, slot by slot. Loaded before app.js.

const gear = { slug: null, char: null, equip: null, stats: {}, dungeons: null, loading: false, err: null, progress: '' };

// Dungeons and the levels they're usually run at.
const DUNGEON_LEVELS = {
  'Wailing Caverns': [17, 24], 'The Deadmines': [17, 26], 'Shadowfang Keep': [22, 30], 'Blackfathom Deeps': [24, 32],
  'The Stockade (Stormwind Stockade)': [24, 32], 'Gnomeregan': [29, 38], 'Razorfen Kraul': [29, 38],
  'Scarlet Monastery: Graveyard and Library': [28, 39], 'Scarlet Monastery: Armory and Cathedral': [32, 45], 'Razorfen Downs': [37, 46],
};

// What a point of each stat is worth. Cat: Strength is 2 attack power, Agility 1 plus crit and dodge.
// Bear: Stamina and armor keep you alive. Balanced is the average of the two.
const GEAR_WEIGHTS = {
  cat: { STRENGTH: 2, AGILITY: 1.6, STAMINA: 0.4, armor: 0.01, ap: 1, crit: 16, hit: 14, dodge: 4, defense: 0.3 },
  bear: { STRENGTH: 1.5, AGILITY: 1, STAMINA: 1.5, armor: 0.08, ap: 0.6, crit: 6, hit: 8, dodge: 14, defense: 1.5 },
};
GEAR_WEIGHTS.balanced = {};
for (const k of Object.keys(GEAR_WEIGHTS.cat)) GEAR_WEIGHTS.balanced[k] = (GEAR_WEIGHTS.cat[k] + GEAR_WEIGHTS.bear[k]) / 2;

const SLOT_LABEL = {
  head: 'Head', neck: 'Neck', shoulder: 'Shoulder', back: 'Back', chest: 'Chest', wrist: 'Wrist', hands: 'Hands', waist: 'Waist',
  legs: 'Legs', feet: 'Feet', finger: 'Ring', trinket: 'Trinket', '2h': 'Two-hand weapon', '1h': 'One-hand weapon', oh: 'Off-hand', idol: 'Idol',
};
// Blizzard inventory types → our slot keys (shields, off-hand weapons, ranged weapons: druids can't use them)
const INV_SLOT = {
  HEAD: 'head', NECK: 'neck', SHOULDER: 'shoulder', CLOAK: 'back', CHEST: 'chest', ROBE: 'chest', WRIST: 'wrist', HAND: 'hands',
  WAIST: 'waist', LEGS: 'legs', FEET: 'feet', FINGER: 'finger', TRINKET: 'trinket', TWOHWEAPON: '2h', WEAPON: '1h',
  WEAPONMAINHAND: '1h', HOLDABLE: 'oh', RELIC: 'idol',
};
// Equipment slots → our slot keys
const EQUIP_SLOT = {
  HEAD: 'head', NECK: 'neck', SHOULDER: 'shoulder', BACK: 'back', CHEST: 'chest', WRIST: 'wrist', HANDS: 'hands', WAIST: 'waist',
  LEGS: 'legs', FEET: 'feet', FINGER_1: 'finger', FINGER_2: 'finger', TRINKET_1: 'trinket', TRINKET_2: 'trinket',
  MAIN_HAND: 'mh', OFF_HAND: 'oh', RANGED: 'idol',
};
const DRUID_ARMOR = ['Cloth', 'Leather', 'Miscellaneous', 'Idol', 'Idols'];
const DRUID_WEAPON = ['Staff', 'Mace', 'Dagger', 'Fist Weapon'];
const STAT_SHORT = { STRENGTH: 'Str', AGILITY: 'Agi', STAMINA: 'Sta', INTELLECT: 'Int', SPIRIT: 'Spi' };
// "Coming up" looks this many levels ahead (item stats are loaded this far even when Look ahead is lower)
const COMING_LEVELS = 5;
// a "wait for it" piece is at most this many levels away
const WAIT_LEVELS = 3;
// "Key items later" watchlist: item ids kept in this browser. Default: Wolfshead Helm (8345, seen on the auction house).
const GEAR_WATCH = 'forever-ah-gear-watch';
const GEAR_WATCH_DEFAULT = [8345];
const GEAR_POSTAGE = 30; // copper to mail one item (same as the planner's POSTAGE)

// ------------------------------------------------------------------ scoring

// Turns Blizzard's stats + equip effects into one comparable shape.
function gearStats(st, spells, armor) {
  const s = { STRENGTH: 0, AGILITY: 0, STAMINA: 0, INTELLECT: 0, SPIRIT: 0, armor: armor || 0, ap: 0, crit: 0, hit: 0, dodge: 0, defense: 0, proc: '' };
  for (const [k, v] of Object.entries(st || {})) if (k in s) s[k] += v;
  for (const d of spells || []) {
    let m;
    // bonuses that only count against one kind of enemy ("when fighting Beasts") aren't counted
    if (/when fighting|against (?:beasts|undead|demons)/i.test(d)) { s.cond = d; continue; }
    // "Use:" effects are buttons, not stats ("reduces the target's attack power by 250" is not yours)
    if (/^use:/i.test(d)) continue;
    if ((m = d.match(/increases[^.]*?attack power by (\d+)/i)) || (m = d.match(/\+(\d+) attack power/i))) s.ap += +m[1];
    if ((m = d.match(/critical strike by (\d+)%/i))) s.crit += +m[1];
    if ((m = d.match(/chance to hit by (\d+)%/i))) s.hit += +m[1];
    if ((m = d.match(/dodge an attack by (\d+)%/i)) || (m = d.match(/dodge by (\d+)%/i))) s.dodge += +m[1];
    if ((m = d.match(/defense (?:skill )?by (\d+)/i)) || (m = d.match(/defense \+(\d+)/i))) s.defense += +m[1];
    if (/^chance on hit/i.test(d)) s.proc = d;
  }
  return s;
}

function gearScore(s, w) {
  if (!s) return 0;
  return s.STRENGTH * w.STRENGTH + s.AGILITY * w.AGILITY + s.STAMINA * w.STAMINA + s.armor * w.armor
    + s.ap * w.ap + s.crit * w.crit + s.hit * w.hit + s.dodge * w.dodge + s.defense * w.defense;
}

// "+8 Str, +7 Sta" (or the change vs another item)
function statText(s, base) {
  const parts = [];
  const add = (v, label) => { if (v) parts.push(`${v > 0 ? '+' : '−'}${Math.abs(v)} ${label}`); };
  for (const k of ['STRENGTH', 'AGILITY', 'STAMINA']) add(s[k] - (base ? base[k] : 0), STAT_SHORT[k]);
  add(s.ap - (base ? base.ap : 0), 'AP');
  add(s.crit - (base ? base.crit : 0), '% crit');
  add(s.hit - (base ? base.hit : 0), '% hit');
  add(s.dodge - (base ? base.dodge : 0), '% dodge');
  add(s.defense - (base ? base.defense : 0), 'Def');
  const da = s.armor - (base ? base.armor : 0);
  if (Math.abs(da) >= 5) add(da, 'armor');
  if (s.cond) parts.push(`not counted: “${s.cond.replace(/^Equip:\s*/, '')}”`);
  // weapon procs aren't in the score: say so, both for a new proc and for one you'd give up
  if (s.proc && !(base && base.proc === s.proc)) parts.push(`has a proc, not scored: “${s.proc.replace(/^Chance on hit:\s*/i, '')}”`);
  if (base && base.proc && base.proc !== s.proc) parts.push(`you lose your proc: “${base.proc.replace(/^Chance on hit:\s*/i, '')}”`);
  return parts.join(', ') || (base ? 'same feral stats' : 'no feral stats');
}

function gearCfg() {
  const mode = $('#g-mode').value;
  return {
    w: GEAR_WEIGHTS[mode] || GEAR_WEIGHTS.cat,
    budget: Math.max(0, num($('#g-budget').value) ?? 7) * 10000,
    where: $('#g-where').value,
    ahead: Math.max(0, Math.round(num($('#g-ahead').value) ?? 3)),
  };
}

// ------------------------------------------------------------------ data

const charSlug = (name) => String(name || '').trim().toLowerCase().replace(/\s+/g, '-');

// Fetches the character only on Load (force) or the first automatic visit; settings changes just
// re-render. A Load pressed while something is loading runs as soon as that finishes.
async function loadGear(force) {
  if (gear.loading) { if (force) gear.reloadWanted = true; renderGear(); return; }
  if (!state.market) { gear.progress = ''; $('#g-status').textContent = 'Waiting for auction house prices…'; if (force) gear.reloadWanted = true; return; }
  // a Load that was pressed while waiting runs now
  if (gear.reloadWanted) { gear.reloadWanted = false; force = true; }
  const slug = charSlug($('#g-name').value);
  if (!force && (gear.equip || gear.autoTried)) {
    renderGear();
    // a wider look-ahead can bring in items whose stats aren't loaded yet (not retried for 2 min after a failure)
    if (gear.equip && slug === gear.slug && Date.now() > (gear.retryAfter || 0) && gearCandidateIds().all.some((id) => !gear.stats[id])) {
      gear.loading = true;
      try { await loadGearStats(); gear.err = null; }
      catch (e) { gear.err = 'Couldn’t load item stats: ' + (e.message || e); gear.retryAfter = Date.now() + 120000; }
      finally { gear.loading = false; gear.progress = ''; renderGear(); runPendingLoad(); }
    }
    return;
  }
  if (!slug) { gear.err = 'Type your character’s full name, like “Firstname Lastname”.'; renderGear(); return; }
  gear.autoTried = true;
  gear.loading = true; gear.err = null; gear.progress = 'Reading your character…';
  renderGear();
  try {
    const [sum, eq] = await Promise.all([
      fetch(`/api/character?name=${encodeURIComponent(slug)}`).then((r) => r.json()),
      fetch(`/api/character?name=${encodeURIComponent(slug)}&part=equipment`).then((r) => r.json()),
    ]);
    if (sum.status !== 200 || eq.status !== 200) {
      throw new Error(sum.status === 404 || eq.status === 404
        ? `Blizzard doesn’t have “${$('#g-name').value.trim()}”. Check the spelling, and log out once so Blizzard saves the character.`
        : `Blizzard’s API answered ${sum.status || sum.error || '?'}.`);
    }
    gear.slug = slug; gear.char = sum.data; gear.equip = eq.data; gear.retryAfter = 0;
    if (!gear.dungeons) {
      try { gear.dungeons = await (await fetch('dungeons.json')).json(); } catch (e) { gear.dungeons = []; }
    }
    await loadGearStats();
  } catch (e) {
    gear.err = e.message || String(e);
    // don't leave another character's results under this name
    if (gear.slug !== slug) { gear.char = null; gear.equip = null; gear.slug = null; }
  } finally {
    gear.loading = false; gear.progress = '';
    renderGear();
    runPendingLoad();
  }
}
function runPendingLoad() { if (gear.reloadWanted) { gear.reloadWanted = false; loadGear(true); } }

// Items worth scoring. ah: druid-usable auction house listings near your level. dun: the dungeon list.
function gearCandidateIds() {
  // at least COMING_LEVELS ahead so the "Coming up" card has stats to work with
  const lvl = gear.char.level, ahead = Math.max(gearCfg().ahead, COMING_LEVELS);
  const ah = new Set(), dun = new Set();
  for (const r of state.market.items) {
    if (!(r.cls === 'Armor' ? DRUID_ARMOR.includes(r.sub) : r.cls === 'Weapon' ? DRUID_WEAPON.includes(r.sub) : false)) continue;
    // rings, necks and trinkets (Miscellaneous) are scarce early: take any quality and any level up to yours,
    // since many trinkets have no level requirement at all
    const jewel = r.cls === 'Armor' && r.sub === 'Miscellaneous';
    if (!jewel && !['UNCOMMON', 'RARE', 'EPIC'].includes(r.q)) continue;
    if (r.req > lvl + ahead || (!jewel && r.req < Math.max(1, lvl - 15))) continue;
    if (!((r.a && r.a[QTY] > 0) || (r.n && r.n[QTY] > 0))) continue;
    ah.add(r.id);
  }
  for (const d of gear.dungeons || []) for (const x of d.items) dun.add(x.id);
  return { ah: [...ah], dun: [...dun], all: [...new Set([...ah, ...dun])] };
}

async function loadGearStats() {
  let ids = gearCandidateIds().all.filter((id) => !gear.stats[id]);
  for (let round = 0; ids.length && round < 60; round++) {
    gear.progress = `Looking up item stats: ${Object.keys(gear.stats).length} done, ${ids.length} to go…`;
    renderGearProgress();
    const chunk = ids.slice(0, 300);
    const resp = await fetch(`/api/itemstats?ids=${chunk.join(',')}`);
    const r = await resp.json();
    if (!resp.ok) throw new Error(r.error || `server answered ${resp.status}`);
    for (const [id, rec] of Object.entries(r.items || {})) gear.stats[id] = rec;
    const before = ids.length;
    ids = ids.filter((id) => !gear.stats[id]);
    if (r.error || ids.length === before) {
      // Blizzard failing, or nothing new came back: stop rather than spin, and wait before retrying
      if (ids.length) { gear.retryAfter = Date.now() + 120000; gear.statsNote = `${ids.length} items couldn’t be looked up yet${r.error ? ': ' + r.error : ''}`; }
      return;
    }
  }
  gear.statsNote = ids.length ? `${ids.length} items couldn’t be looked up yet.` : '';
}

// ------------------------------------------------------------------ analysis

// Your equipped items, scored, and the baseline each slot must beat.
function equippedBySlot(w) {
  const out = { items: [], base: {}, procs: [] };
  const list = (gear.equip && gear.equip.equipped_items) || [];
  const fingers = [], trinkets = [];
  let mh = null, oh = null;
  for (const e of list) {
    const key = EQUIP_SLOT[e.slot && e.slot.type];
    if (!key) continue;
    const st = {};
    for (const x of e.stats || []) if (x.type) st[x.type.type] = x.value;
    const s = gearStats(st, (e.spells || []).map((x) => x.description || ''), e.armor ? e.armor.value : 0);
    const it = { e, key, s, score: gearScore(s, w), inv: e.inventory_type && e.inventory_type.type, name: e.name, q: e.quality && e.quality.type, id: e.item && e.item.id };
    out.items.push(it);
    if (s.proc) out.procs.push(it);
    if (key === 'finger') fingers.push(it);
    else if (key === 'trinket') trinkets.push(it);
    else if (key === 'mh') mh = it;
    else if (key === 'oh') oh = it;
    else out.base[key] = it;
  }
  // rings and trinkets: a new one replaces the weaker of the two (or fills an empty slot)
  const weaker = (a) => (a.length < 2 ? { score: 0, s: gearStats({}, [], 0), name: 'empty slot' } : a.reduce((x, y) => (y.score < x.score ? y : x)));
  out.base.finger = weaker(fingers);
  out.base.trinket = weaker(trinkets);
  // an empty slot still has a baseline (nothing), so anything that fits it counts as an upgrade
  for (const k of ['head', 'neck', 'shoulder', 'back', 'chest', 'wrist', 'hands', 'waist', 'legs', 'feet', 'idol'])
    if (!out.base[k]) out.base[k] = { score: 0, s: gearStats({}, [], 0), name: 'empty slot', empty: true };
  const none = { score: 0, s: gearStats({}, [], 0), name: 'nothing' };
  const twoH = !!(mh && mh.inv === 'TWOHWEAPON');
  out.twoH = twoH;
  // A two-hander replaces main hand + off-hand together, so its baseline is both, stats included.
  if (mh && oh) {
    const s = gearStats({}, [], 0);
    for (const k of Object.keys(s)) if (typeof s[k] === 'number') s[k] = mh.s[k] + oh.s[k];
    s.proc = mh.s.proc || oh.s.proc; s.cond = mh.s.cond || oh.s.cond;
    out.base['2h'] = { s, score: mh.score + oh.score, name: `${mh.name} + ${oh.name}` };
  } else out.base['2h'] = mh || oh || none;
  // A one-hander replaces the main hand. While you hold a two-hander, an off-hand fills an empty slot
  // (it only counts as a pair with a one-hander: see the weapon step in analyzeGear).
  out.base['1h'] = mh || none;
  out.base.oh = twoH ? { ...none, name: 'nothing (you hold a two-hander)' } : (oh || none);
  out.ids = new Set(out.items.map((x) => x.id));
  return out;
}

function gearUsable(rec) {
  if (!rec || rec.missing) return false;
  if (!INV_SLOT[rec.inv]) return false;
  if (rec.cls === 'Armor' && !DRUID_ARMOR.includes(rec.sub)) return false;
  if (rec.cls === 'Weapon' && !DRUID_WEAPON.includes(rec.sub)) return false;
  if (rec.classes && !/druid/i.test(rec.classes)) return false;
  // needs a profession (Engineering gadgets): the main doesn't have one tracked here, so leave them out
  if (rec.skill) return false;
  return true;
}
// green or better armor/weapon with no stats at all: a random "of the X" item whose stats depend on its suffix
const randomSuffix = (rec) => rec && !rec.missing && ['UNCOMMON', 'RARE'].includes(rec.q) && !Object.keys(rec.st || {}).length && !(rec.spells || []).length && rec.inv !== 'TRINKET' && rec.inv !== 'RELIC';

// Price on the auction house(s) you shop at: {price, house, count} or null.
function gearPrice(r, where) {
  if (!r) return null;
  const opts = [];
  for (const k of where === 'both' ? ['a', 'n'] : [where]) if (r[k] && r[k][QTY] > 0) opts.push({ price: r[k][MIN], house: k, count: r[k][CNT] });
  opts.sort((x, y) => x.price - y.price);
  return opts[0] || null;
}

function analyzeGear() {
  const cfg = gearCfg();
  const lvl = gear.char.level;
  const eq = equippedBySlot(cfg.w);
  const byId = new Map(state.market.items.map((r) => [r.id, r]));
  const ah = [], suffix = [];
  const consider = (rec) => {
    const slot = INV_SLOT[rec.inv];
    const base = eq.base[slot];
    if (!base) return null;
    // you can't wear a second copy of a unique item you already have on
    if (rec.unique && eq.ids.has(rec.id)) return null;
    const s = gearStats(rec.st, rec.spells, rec.armor);
    const score = gearScore(s, cfg.w);
    const c = { rec, slot, s, score, base, gain: score - base.score };
    if (slot === 'oh' && eq.twoH) c.needs1h = true;
    return c;
  };
  const oneH = []; // every affordable one-hander, even one that loses alone: it may win as a pair with an off-hand
  const useOnly = [], locked = []; // locked: trinkets that need a profession (Engineering gadgets)
  for (const id of gearCandidateIds().ah) {
    const rec = gear.stats[id], r = byId.get(id);
    if (r && rec && rec.skill && rec.inv === 'TRINKET' && !(rec.req > lvl)) { const p = gearPrice(r, cfg.where); if (p) locked.push({ rec, p }); }
    if (!r || !gearUsable(rec)) continue;
    const p = gearPrice(r, cfg.where);
    if (!p) continue;
    if (randomSuffix(rec)) {
      const near = rec.req >= lvl - 6 && rec.req <= lvl;
      if (near && (rec.sub === 'Leather' || ['CLOAK', 'FINGER', 'NECK'].includes(rec.inv)))
        suffix.push({ r, rec, slot: INV_SLOT[rec.inv], p });
      continue;
    }
    const c = consider(rec);
    if (!c) continue;
    c.r = r; c.p = p; c.later = rec.req > lvl;
    // a trinket whose only effect is a "Use:" button scores nothing, but you should still know it exists
    if (c.slot === 'trinket' && c.gain < 1 && !(rec.req > lvl + cfg.ahead) && (rec.spells || []).some((d) => /^Use:/i.test(d))) useOnly.push(c);
    c.perGold = c.gain / Math.max(0.01, p.price / 10000);
    if (c.slot === '1h' && !c.later && p.price <= cfg.budget) oneH.push(c);
    if (c.gain < 1) continue;
    ah.push(c);
  }
  // Best buy per slot within the budget: the biggest gain, then the cheaper.
  const best = {};
  for (const c of ah) {
    if (c.later || c.p.price > cfg.budget) continue;
    const b = best[c.slot];
    if (!b || c.gain > b.gain + 0.5 || (Math.abs(c.gain - b.gain) <= 0.5 && c.p.price < b.p.price)) best[c.slot] = c;
  }
  // One weapon setup: a two-hander, or a one-hander + off-hand, whichever gains more.
  if (eq.twoH) {
    // holding a two-hander: an off-hand only works next to a one-hander, so price them as a pair
    let one = null;
    for (const c of oneH) if (!one || c.gain > one.gain) one = c;
    const pair = one && best.oh ? one.gain + best.oh.gain : one ? one.gain : -Infinity;
    if (pair > 0 && pair > (best['2h'] ? best['2h'].gain : 0)) {
      delete best['2h'];
      best['1h'] = one;
      if (best.oh && one) best.oh.needs1h = false;
    } else { delete best['1h']; delete best.oh; }
  } else {
    const wTwo = best['2h'] ? best['2h'].gain : 0;
    const wOne = (best['1h'] ? best['1h'].gain : 0) + (best.oh ? best.oh.gain : 0);
    if (best['2h'] && wOne > 0) { if (wTwo >= wOne) { delete best['1h']; delete best.oh; } else delete best['2h']; }
  }
  // Value pick: most of the gain (70%+) for at most half the price
  for (const b of Object.values(best)) {
    let v = null;
    for (const c of ah) {
      if (c.slot !== b.slot || c === b || c.later || c.gain < b.gain * 0.7 || c.p.price > b.p.price / 2) continue;
      if (!v || c.perGold > v.perGold) v = c;
    }
    b.value = v;
    // Wait or buy: a piece 1-3 levels away with most of the gain (70%+) for at most half the price
    let wt = null;
    for (const c of ah) {
      if (c.slot !== b.slot || !c.later || c.needs1h || c.rec.req > lvl + WAIT_LEVELS || c.gain < b.gain * 0.7 || c.p.price > b.p.price / 2) continue;
      if (!wt || c.perGold > wt.perGold) wt = c;
    }
    b.wait = wt;
  }
  // Coming up: per level (next COMING_LEVELS) and slot, the best piece you can't wear yet, within budget.
  // Left out when something you can wear now (or an earlier coming piece) gives as much for no more gold.
  const comingBest = {};
  for (const c of ah) {
    if (!c.later || c.needs1h || c.rec.req > lvl + COMING_LEVELS || c.p.price > cfg.budget) continue;
    const k = c.rec.req + '|' + c.slot, b = comingBest[k];
    if (!b || c.gain > b.gain + 0.5 || (Math.abs(c.gain - b.gain) <= 0.5 && c.p.price < b.p.price)) comingBest[k] = c;
  }
  const coming = [];
  for (const c of Object.values(comingBest).sort((x, y) => x.rec.req - y.rec.req || y.gain - x.gain)) {
    const beaten = (o) => o !== c && o.slot === c.slot && o.gain >= c.gain && o.p.price <= c.p.price;
    if (ah.some((o) => !o.later && o.p.price <= cfg.budget && beaten(o))) continue;
    if (coming.some(beaten)) continue;
    coming.push(c);
  }
  // Prime: a big gain for little gold
  for (const c of ah) c.prime = !c.later && c.p.price <= cfg.budget && c.gain >= 6 && (c.perGold >= 8 || c.p.price <= 2000);

  // Dungeon drops: gain over what you wear now
  const dun = [];
  for (const d of gear.dungeons || []) {
    const lv = DUNGEON_LEVELS[d.dungeon] || [0, 99];
    for (const x of d.items) {
      const rec = gear.stats[x.id];
      if (!gearUsable(rec) || randomSuffix(rec)) continue;
      if (rec.req > lvl + 10) continue;
      const c = consider(rec);
      if (!c || c.gain < 2) continue;
      c.dungeon = d.dungeon; c.lv = lv; c.boss = x.boss; c.later = rec.req > lvl;
      c.inRange = lvl >= lv[0] - 2 && lvl <= lv[1];
      c.r = byId.get(x.id) || null;
      c.p = c.r ? gearPrice(c.r, 'both') : null;
      c.prime = c.inRange && !c.later && c.gain >= 8;
      dun.push(c);
    }
  }
  return { eq, ah, best, suffix, dun, cfg, useOnly, locked, coming };
}

// ------------------------------------------------------------------ rendering

function renderGearProgress() { const el = $('#g-status'); if (el) el.textContent = gear.progress; }

function renderGear() {
  const st = $('#g-status');
  if (gear.loading) { st.textContent = gear.progress; return; }
  // the status line is rebuilt from scratch on every render, so an old message never lingers
  const msgs = [];
  if (gear.err) msgs.push(`<span style="color:var(--critical)">${esc(gear.err)}</span>`);
  const typed = charSlug($('#g-name').value);
  if (gear.equip && typed && typed !== gear.slug) msgs.push(`Showing <b>${esc(gear.char.name)}</b>. Press <b>Load</b> to read “${esc($('#g-name').value.trim())}”.`);
  if (gear.statsNote) msgs.push(`<span class="muted">${esc(gear.statsNote)}</span>`);
  if (!gear.equip || !state.market) {
    if (!gear.err) msgs.push(state.market ? 'Type your character’s full name and press Load.' : 'Waiting for auction house prices…');
    st.innerHTML = msgs.join('<br>');
    $('#g-char').innerHTML = ''; $('#g-best').innerHTML = ''; $('#g-ah').innerHTML = ''; $('#g-ah-note').innerHTML = ''; $('#g-dun').innerHTML = ''; $('#g-equipped').innerHTML = '';
    const coming = gearComingBox();
    if (coming) coming.innerHTML = '';
    return;
  }
  st.innerHTML = msgs.join('<br>');
  const a = analyzeGear();
  const c = gear.char;
  const login = c.last_login_timestamp ? new Date(c.last_login_timestamp).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
  const bestList = Object.values(a.best).sort((x, y) => y.gain - x.gain);
  const total = bestList.reduce((s, x) => s + x.p.price, 0);
  const gain = bestList.reduce((s, x) => s + x.gain, 0);
  $('#g-char').innerHTML = `<div class="plan-kpis">
      <div class="kpi"><div class="kv">${esc(c.name)}</div><div class="kl">Level ${c.level} ${esc(c.race ? c.race.name : '')} ${esc(c.character_class ? c.character_class.name : '')}</div></div>
      <div class="kpi"><div class="kv">${bestList.length}</div><div class="kl">Slots you can upgrade on the AH</div></div>
      <div class="kpi"><div class="kv">${money(total, { short: true })}</div><div class="kl">Best buy in every slot</div></div>
      <div class="kpi"><div class="kv">${gain >= 0 ? '+' : '−'}${Math.abs(Math.round(gain))}</div><div class="kl">Feral score gained</div></div>
      <div class="kpi"><div class="kv">${a.dun.filter((x) => x.prime).length}</div><div class="kl">Prime dungeon drops for your level</div></div>
    </div>
    <p class="hint">Gear as Blizzard last saved it (last login ${esc(login)}). It refreshes when you log out, so changes made since then don't show yet.
    ${a.eq.procs.length ? `<br>Not scored: ${a.eq.procs.map((x) => `<b>${esc(x.name)}</b> (${esc(x.s.proc)})`).join('; ')}. Weapon procs can still fire in cat and bear form, so weigh that yourself.` : ''}
    ${gearEmptyNote(a)}</p>`;

  renderGearBest(bestList, a);
  renderGearComing(a);
  renderGearAh(a);
  renderGearDungeons(a);
  renderGearEquipped(a);
}

// Empty slots nothing on the auction house can fill yet, and trinkets that only have a "Use:" effect.
function gearEmptyNote(a) {
  const empty = [];
  for (const [k, b] of Object.entries(a.eq.base)) {
    if (!b || !(b.empty || b.name === 'empty slot') || !SLOT_LABEL[k]) continue;
    const n = k === 'finger' || k === 'trinket' ? 2 - a.eq.items.filter((x) => x.key === k).length : 1;
    if (!a.ah.some((c) => c.slot === k && (!c.later || c.rec.req <= gear.char.level + a.cfg.ahead))) empty.push(SLOT_LABEL[k] + (n > 1 ? ` ×${n}` : ''));
  }
  const parts = [];
  if (empty.length) parts.push(`<br>Empty, and nothing with useful stats is listed for it near your level: <b>${esc(empty.join(', '))}</b>. That's normal early on; it shows here as soon as something is.`);
  if (a.locked.length) {
    const skills = [...new Set(a.locked.map((x) => x.rec.skill.replace(/^Requires\s+/i, '').replace(/\s*\(\d+\)$/, '')))];
    parts.push(`<br>Left out: ${a.locked.length} trinket${a.locked.length > 1 ? 's' : ''} listed that need ${esc(skills.join(' or '))} to use (${a.locked.slice(0, 4).map((x) => esc(x.rec.name)).join(', ')}${a.locked.length > 4 ? ', …' : ''}).`);
  }
  if (a.useOnly.length) parts.push(`<br>Trinkets with only a “Use:” effect (not scored): ${a.useOnly.map((c) => `<b>${esc(c.rec.name)}</b> ${moneyText(c.p.price)} (${esc((c.rec.spells.find((d) => /^Use:/i.test(d)) || '').slice(0, 90))})`).join('; ')}.`);
  return parts.join('');
}

const gearItemCell = (c) => itemCell(c.r || { id: c.rec.id, name: c.rec.name, q: c.rec.q, cls: c.rec.cls, sub: c.rec.sub });
const gainCell = (c) => `<b>${c.gain >= 0 ? "+" : "−"}${Math.abs(Math.round(c.gain))}</b>${c.prime ? ' <span class="tag good" title="Big gain for little gold">prime</span>' : ''}${c.needs1h ? ' <span class="tag" title="You hold a two-hander: an off-hand only helps next to a one-hander">needs a one-hander</span>' : ''}`;
const reqCell = (c, lvl) => (c.rec.req > lvl ? `<span class="tag" title="You can wear it at level ${c.rec.req}">at ${c.rec.req}</span>` : String(c.rec.req));

function renderGearBest(list, a) {
  if (!list.length) { $('#g-best').innerHTML = `<div class="empty">Nothing on the auction house within ${moneyText(a.cfg.budget)} beats what you wear right now.</div>`; return; }
  const lvl = gear.char.level;
  renderTable('g-best', [
    { key: 'slot', label: 'Slot', l: true, render: (c) => SLOT_LABEL[c.slot], sort: (c) => c.slot },
    { key: 'item', label: 'Buy', l: true, render: gearItemCell, sort: (c) => c.rec.name || '' },
    { key: 'stats', label: 'Change', l: true, title: 'Stats gained (−) lost vs what you wear', render: (c) => `<span class="small">${esc(statText(c.s, c.base.s))}</span><br><span class="muted small">replaces ${esc(c.base.name || 'nothing')}</span>`, sort: (c) => c.gain },
    { key: 'req', label: 'Req', render: (c) => reqCell(c, lvl), sort: (c) => c.rec.req },
    { key: 'gain', label: 'Gain', title: 'Feral score gained (Setup above sets cat, bear or both)', render: gainCell, sort: (c) => c.gain },
    { key: 'price', label: 'Price', render: (c) => money(c.p.price), sort: (c) => c.p.price },
    { key: 'where', label: 'Where', l: true, render: (c) => `<span class="route">${dot(c.p.house)}${PLACE[c.p.house]}</span> <span class="muted small">${c.p.count} listed</span>`, sort: (c) => c.p.house },
    { key: 'value', label: 'Cheaper option', l: true, title: 'Most of the gain (70% or more) for half the price or less, now or a few levels from now', render: (c) => {
      const parts = [];
      if (c.value) parts.push(`<span class="small">${esc(c.value.rec.name)}: <b>+${Math.round(c.value.gain)}</b> for ${moneyText(c.value.p.price)}</span>`);
      if (c.wait) parts.push(`<span class="small gear-wait" title="Wear it at level ${c.wait.rec.req}: ${Math.round((c.wait.gain / Math.max(0.01, c.gain)) * 100)}% of the gain for ${Math.round((c.wait.p.price / Math.max(1, c.p.price)) * 100)}% of the price">or wait for ${c.wait.rec.req}: ${esc(c.wait.rec.name)} <b>+${Math.round(c.wait.gain)}</b> for ${moneyText(c.wait.p.price)}</span>`);
      return parts.length ? parts.join('<br>') : '<span class="muted">—</span>';
    }, sort: (c) => (c.value ? c.value.perGold : c.wait ? c.wait.perGold : 0) },
  ], list, { key: 'gain', dir: -1 }, (c) => openDetail(c.rec.id));
}

// ------------------------------------------------------------------ coming up + key items later

// The "Coming up" card sits under "Best buy". index.html has no slot for it, so it's made here once.
function gearComingBox() {
  const have = document.getElementById('g-coming');
  if (have) return have;
  const best = document.getElementById('g-best');
  const after = best && (best.closest('.card') || best);
  if (!after) return null;
  const card = document.createElement('div');
  card.className = 'card my-card gear-coming';
  card.innerHTML = `<h2>Coming up</h2>
    <p class="muted small">Upgrades you can wear in the next ${COMING_LEVELS} levels, within your budget. Buy ahead only when the price is at or below its 7-day average. Click an item for its price history.</p>
    <div id="g-coming"></div>`;
  after.insertAdjacentElement('afterend', card);
  card.addEventListener('click', gearComingClick);
  card.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'g-watch-add') { e.preventDefault(); gearWatchAdd(); } });
  return card.querySelector('#g-coming');
}

// Who buys on a house: the trader the Characters card (AltLedger) has on it, never your main.
// Several: the one with the most gold. None recorded: "your Stormwind alt".
function gearTrader(house) {
  const fallback = `your ${PLACE[house] || 'Stormwind'} alt`;
  if (typeof ledgerChars !== 'function' || typeof ledgerRole !== 'function') return fallback;
  const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const main = gear.char ? norm(gear.char.name) : '';
  const isMain = (c) => (typeof ledgerIsMain === 'function' && ledgerIsMain(c)) || (!!main && norm(c.dn) === main);
  const gold = (c) => (Number(c.money) || 0) + (c.mail ? Number(c.mail.money) || 0 : 0);
  const list = ledgerChars().filter((c) => ledgerRole(c) === house && !isMain(c)).sort((x, y) => gold(y) - gold(x));
  return list.length ? list[0].dn : fallback;
}

// The price against the house's 7-day average. ok: at or below it, so buying ahead is fine.
function gearVsAvg(r, house, price) {
  const avg = r && r[house] ? r[house][AVG7] || 0 : 0;
  if (!avg) return { avg: 0, ok: false, text: 'no 7-day average yet' };
  if (price < avg * 0.95) return { avg, ok: true, text: 'below its 7-day average' };
  // within 5% (or 10s) of the average counts as about the same: no point waiting over a few coppers
  if (price <= avg * 1.05 || price - avg <= 1000) return { avg, ok: true, text: 'about its 7-day average' };
  return { avg, ok: false, text: `above its 7-day average of ${moneyText(avg)}` };
}

// What to do about a piece you'll wear later: buy ahead (alt buys and mails) or wait.
function gearAheadAdvice(p, vs) {
  const main = gear.char ? gear.char.name : 'your main';
  if (vs.ok) return `Have <b>${esc(gearTrader(p.house))}</b> buy it now and mail it to ${esc(main)} (${moneyText(GEAR_POSTAGE)} postage).`;
  if (vs.avg) return `Wait for a better price: it usually sells for about ${moneyText(vs.avg)}.`;
  return 'No price history yet: wait and watch it.';
}

function gearWatchIds() {
  try {
    const v = JSON.parse(localStorage.getItem(GEAR_WATCH));
    if (Array.isArray(v)) return v.map(Number).filter((x) => x > 0);
  } catch (e) { /* fall through to the default */ }
  return GEAR_WATCH_DEFAULT.slice();
}
function setGearWatch(ids) { localStorage.setItem(GEAR_WATCH, JSON.stringify([...new Set(ids)])); }

// Adds what's typed in the watchlist box: an item id, a Wowhead link, or an item name.
// Only items the auction house data or the item stats already know are accepted.
function gearWatchAdd() {
  const el = document.getElementById('g-watch-add');
  if (!el || !state.market) return;
  const text = el.value.trim();
  if (!text) return;
  const known = (id) => state.market.items.some((r) => r.id === id) || (gear.stats[id] && !gear.stats[id].missing);
  let id = null;
  const m = text.match(/^(\d+)$/) || text.match(/item[=:](\d+)/i);
  if (m) {
    id = +m[1];
    if (!known(id)) { gear.watchMsg = `No item #${id} in the auction house data yet.`; renderGear(); return; }
  } else {
    const t = text.toLowerCase();
    const exact = state.market.items.filter((r) => r.name && r.name.toLowerCase() === t);
    const part = exact.length ? exact : state.market.items.filter((r) => r.name && r.name.toLowerCase().includes(t));
    if (part.length === 1) id = part[0].id;
    else {
      gear.watchMsg = part.length ? `${part.length} items match “${text}”. Type more of the name, or its id.` : `Nothing called “${text}” has been seen on the auction house.`;
      renderGear(); return;
    }
  }
  const ids = gearWatchIds();
  if (!ids.includes(id)) ids.push(id);
  setGearWatch(ids);
  gear.watchMsg = '';
  gear.watchText = '';
  el.value = ''; // renderGearComing reads the box back, so empty it first
  renderGear();
}

function gearComingClick(e) {
  const rm = e.target.closest('[data-unwatch]');
  if (rm) { setGearWatch(gearWatchIds().filter((x) => x !== +rm.dataset.unwatch)); renderGear(); return; }
  if (e.target.closest('[data-watch-btn]')) { gearWatchAdd(); return; }
  const d = e.target.closest('[data-detail]');
  if (d && typeof openDetail === 'function') openDetail(+d.dataset.detail);
}

function renderGearComing(a) {
  const box = gearComingBox();
  if (!box) return;
  const lvl = gear.char.level;
  // keep what's being typed in the watchlist box across re-renders
  const typing = document.getElementById('g-watch-add');
  if (typing) gear.watchText = typing.value;
  const hadFocus = !!typing && document.activeElement === typing;

  // Coming up, grouped by level, the 4 biggest gains per level
  const byLevel = new Map();
  for (const c of a.coming) { if (!byLevel.has(c.rec.req)) byLevel.set(c.rec.req, []); byLevel.get(c.rec.req).push(c); }
  const lines = [];
  for (const [req, list] of byLevel) {
    const shown = list.slice().sort((x, y) => y.gain - x.gain).slice(0, 4);
    for (const c of shown) {
      const vs = gearVsAvg(c.r, c.p.house, c.p.price);
      const tip = `${statText(c.s, c.base.s)}; replaces ${c.base.name || 'nothing'}`;
      lines.push(`<li><b>At ${req}</b>: <span class="gear-link q-${esc(c.rec.q || 'COMMON')}" data-detail="${c.rec.id}" title="${esc(tip)}">${esc(c.rec.name)}</span> <span class="muted small">(${esc(SLOT_LABEL[c.slot] || c.slot)})</span>, <b>+${Math.round(c.gain)}</b>, ${moneyText(c.p.price)} in ${esc(PLACE[c.p.house])} (${esc(vs.text)}). ${gearAheadAdvice(c.p, vs)}</li>`);
    }
    if (list.length > shown.length) lines.push(`<li class="muted small">At ${req}: ${list.length - shown.length} smaller upgrade${list.length - shown.length > 1 ? 's' : ''} too.</li>`);
  }
  const comingHtml = lines.length
    ? `<ul class="gear-coming-list">${lines.join('')}</ul>`
    : `<div class="empty">Nothing in the next ${COMING_LEVELS} levels, within ${moneyText(a.cfg.budget)}, beats what you wear or can buy now.</div>`;

  // Key items later: your watchlist, priced where you shop, against the 7-day average
  const byId = new Map(state.market.items.map((r) => [r.id, r]));
  const where = a.cfg.where === 'both' ? 'Stormwind or Booty Bay' : PLACE[a.cfg.where];
  const rows = [];
  for (const id of gearWatchIds()) {
    const r = byId.get(id), rec = gear.stats[id];
    // not in the data this session: still shown (with Remove), just without a price
    const name = (r && r.name) || (rec && rec.name) || ("Item #" + id), q = (r && r.q) || (rec && rec.q) || 'COMMON';
    const req = r ? r.req : (rec ? rec.req : 0);
    const p = r ? gearPrice(r, a.cfg.where) : null;
    const vs = p ? gearVsAvg(r, p.house, p.price) : null;
    const avgs = r ? (a.cfg.where === 'both' ? ['a', 'n'] : [a.cfg.where]).map((h) => (r[h] ? r[h][AVG7] || 0 : 0)).filter((x) => x > 0) : [];
    const avg = vs && vs.avg ? vs.avg : avgs.length ? Math.min(...avgs) : 0;
    let todo;
    if (!p) todo = `None listed in ${esc(where)} right now. Check back.`;
    else todo = gearAheadAdvice(p, vs) + (vs.ok && p.price > a.cfg.budget ? ' <span class="muted">(more than your budget per item)</span>' : '');
    rows.push(`<tr${r ? ` data-detail="${id}" class="gear-row"` : ''}>
      <td class="l">${r ? itemCell(r) : `<span class="q-${esc(q)}">${esc(name)}</span>`}</td>
      <td>${req > lvl ? `${req} <span class="muted small">(${req - lvl} to go)</span>` : (req ? 'now' : 'any level')}</td>
      <td>${p ? `${money(p.price)}<br><span class="muted small">${esc(PLACE[p.house])}</span>` : '<span class="muted">—</span>'}</td>
      <td>${avg ? money(avg) : '<span class="muted">—</span>'}</td>
      <td class="l small">${p && vs && vs.avg ? `<span class="muted">${esc(vs.text[0].toUpperCase() + vs.text.slice(1))}.</span> ` : ''}${todo}</td>
      <td><button class="btn mini" data-unwatch="${id}" title="Stop watching ${esc(name)}">Remove</button></td>
    </tr>`);
  }
  const table = rows.length
    ? `<div class="table-wrap"><table><thead><tr><th class="l">Item</th><th>Wear at</th><th>Cheapest now</th><th title="Average market price on that auction house over the last 7 days">7-day avg</th><th class="l">What to do</th><th></th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`
    : '<div class="empty">Nothing on your watchlist. Add an item below.</div>';
  const msg = gear.watchMsg ? `<p class="hint" style="color:var(--critical)">${esc(gear.watchMsg)}</p>` : '';
  box.innerHTML = `${comingHtml}
    <h3>Key items for later</h3>
    <p class="muted small">Items you want at a higher level, priced in ${esc(where)}. Buy one ahead only at or below its 7-day average.</p>
    ${table}
    <div class="filters compact gear-watch-add">
      <label class="grow">Watch an item (id, Wowhead link or name) <input id="g-watch-add" autocomplete="off" value="${esc(gear.watchText || '')}"></label>
      <button class="btn" data-watch-btn="1">Watch</button>
    </div>${msg}`;
  // a background refresh mustn't pull you out of the box mid-word
  if (hadFocus) { const el = document.getElementById('g-watch-add'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
}

function renderGearAh(a) {
  const lvl = gear.char.level;
  // later items only as far as Look ahead (stats are loaded further, for Coming up)
  const rows = a.ah.filter((c) => (c.p.price <= a.cfg.budget || c.later) && (!c.later || c.rec.req <= lvl + a.cfg.ahead));
  const suffixNote = a.suffix.length
    ? `<p class="hint small">Random-bonus greens aren't scored: their stats depend on the “of the X” suffix, and the price shown here is the cheapest suffix. In game, look for <b>of the Monkey</b> (Agi/Sta), <b>of the Tiger</b> (Str/Agi) or <b>of the Bear</b> (Str/Sta) on: ${[...new Set(a.suffix.sort((x, y) => y.rec.req - x.rec.req).map((x) => x.rec.name))].slice(0, 14).map(esc).join(', ')}.</p>`
    : '';
  $('#g-ah-note').innerHTML = suffixNote;
  if (!rows.length) { $('#g-ah').innerHTML = '<div class="empty">No upgrades on the auction house right now.</div>'; return; }
  renderTable('g-ah', [
    { key: 'slot', label: 'Slot', l: true, render: (c) => SLOT_LABEL[c.slot], sort: (c) => c.slot },
    { key: 'item', label: 'Item', l: true, render: gearItemCell, sort: (c) => c.rec.name || '' },
    { key: 'stats', label: 'Change', l: true, render: (c) => `<span class="small">${esc(statText(c.s, c.base.s))}</span>`, sort: (c) => c.gain },
    { key: 'req', label: 'Req', render: (c) => reqCell(c, lvl), sort: (c) => c.rec.req },
    { key: 'gain', label: 'Gain', render: gainCell, sort: (c) => c.gain },
    { key: 'price', label: 'Price', render: (c) => money(c.p.price), sort: (c) => c.p.price },
    { key: 'pg', label: 'Gain per gold', title: 'Feral score gained per gold spent', render: (c) => c.perGold.toFixed(1), sort: (c) => c.perGold },
    { key: 'where', label: 'Where', l: true, render: (c) => `<span class="route">${dot(c.p.house)}${PLACE[c.p.house]}</span> <span class="muted small">${c.p.count}</span>`, sort: (c) => c.p.house },
  ], rows, { key: 'gain', dir: -1 }, (c) => openDetail(c.rec.id));
}

function renderGearDungeons(a) {
  const lvl = gear.char.level;
  if (!gear.dungeons || !gear.dungeons.length) { $('#g-dun').innerHTML = '<div class="empty">No dungeon loot list yet.</div>'; return; }
  if (!a.dun.length) { $('#g-dun').innerHTML = '<div class="empty">No dungeon drops in the list beat your gear.</div>'; return; }
  renderTable('g-dun', [
    { key: 'item', label: 'Item', l: true, render: gearItemCell, sort: (c) => c.rec.name || '' },
    { key: 'slot', label: 'Slot', l: true, render: (c) => SLOT_LABEL[c.slot], sort: (c) => c.slot },
    { key: 'stats', label: 'Change', l: true, render: (c) => `<span class="small">${esc(statText(c.s, c.base.s))}</span>`, sort: (c) => c.gain },
    { key: 'dun', label: 'Dungeon', l: true, render: (c) => `${esc(c.dungeon)} <span class="muted small">(${c.lv[0]}–${c.lv[1]})</span>${c.inRange ? ' <span class="tag good">your level</span>' : ''}`, sort: (c) => c.lv[0] },
    { key: 'boss', label: 'Drops from', l: true, render: (c) => esc(c.boss), sort: (c) => c.boss },
    { key: 'req', label: 'Req', render: (c) => reqCell(c, lvl), sort: (c) => c.rec.req },
    { key: 'gain', label: 'Gain', title: 'Sorts drops you can get and wear now first', render: gainCell, sort: (c) => (c.inRange && !c.later ? 1000 : 0) + c.gain },
    { key: 'bind', label: 'Bind', title: 'BoE items can show up on the auction house', render: (c) => (c.rec.bind === 'ON_ACQUIRE' ? 'BoP' : c.rec.bind === 'ON_EQUIP' ? 'BoE' : '—'), sort: (c) => c.rec.bind },
    { key: 'ah', label: 'On the AH now', render: (c) => (c.p ? `${money(c.p.price)} <span class="muted small">${PLACE[c.p.house]}</span>` : '<span class="muted">—</span>'), sort: (c) => (c.p ? c.p.price : Infinity) },
  ], a.dun, { key: 'gain', dir: -1 }, (c) => { if (c.r) openDetail(c.rec.id); });
}

function renderGearEquipped(a) {
  const order = ['HEAD', 'NECK', 'SHOULDER', 'BACK', 'CHEST', 'WRIST', 'HANDS', 'WAIST', 'LEGS', 'FEET', 'FINGER_1', 'FINGER_2', 'TRINKET_1', 'TRINKET_2', 'MAIN_HAND', 'OFF_HAND', 'RANGED'];
  const items = a.eq.items.slice().sort((x, y) => order.indexOf(x.e.slot.type) - order.indexOf(y.e.slot.type));
  $('#g-equipped').innerHTML = `<table><thead><tr><th class="l">Slot</th><th class="l">Item</th><th class="l">Feral stats</th><th>Score</th></tr></thead><tbody>${items.map((x) =>
    `<tr><td class="l">${esc(x.e.slot.name)}</td><td class="l"><span class="q-${esc(x.q || 'COMMON')}">${esc(x.name)}</span></td><td class="l small">${esc(statText(x.s))}${x.s.proc ? ` <span class="tag" title="${esc(x.s.proc)}">proc</span>` : ''}</td><td>${Math.round(x.score)}</td></tr>`).join('')}</tbody></table>`;
}

function initGear() {
  $('#g-load').addEventListener('click', () => loadGear(true));
  $('#g-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadGear(true); });
}
