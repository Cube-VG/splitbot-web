/* SplitBot Mini App. Vanilla JS, no build step.
 *
 * Data flow: `server` is the last state the API (or the on-device demo store) returned.
 * `outbox` holds expense and payment changes kept on this phone until the server has them
 * (they survive closing the app and having no internet); `ops` are other changes waiting
 * for an answer. `state` is what the screen shows: server + outbox + ops, recomputed
 * locally, so every change appears the moment it is made.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  // Telegram puts its sign-in and theme in the launch link (#tgWebAppData=...), and its script
  // keeps them in sessionStorage for reloads. Reading them here means the app never waits for
  // telegram.org's script: on a slow connection it can take many seconds, or never arrive.
  function launchParams() {
    const out = {};
    try { new URLSearchParams(location.hash.replace(/^#/, '')).forEach((v, k) => { out[k] = v; }); } catch (err) { /* ignore */ }
    try {
      const saved = JSON.parse(sessionStorage.getItem('__telegram__initParams') || 'null');
      if (saved) Object.keys(saved).forEach((k) => { if (out[k] === undefined) out[k] = saved[k]; });
      // Telegram's script, loaded later, reads them from here once the app has changed the URL.
      if (out.tgWebAppData) sessionStorage.setItem('__telegram__initParams', JSON.stringify(out));
    } catch (err) { /* storage blocked */ }
    return out;
  }
  const launch = launchParams();
  let tg = (window.Telegram && window.Telegram.WebApp) || null;
  const initData = (tg && tg.initData) || launch.tgWebAppData || '';
  const inTelegram = Boolean(initData);
  const initFields = new URLSearchParams(initData);
  let tgUser = null;
  try { tgUser = JSON.parse(initFields.get('user') || 'null'); } catch (err) { /* ignore */ }
  const standalone = Boolean(window.navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches));
  const reduceMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  const motionOff = () => reduceMQ.matches;

  // ---------------------------------------------------------------- Opening context

  const params = new URLSearchParams(location.search);
  const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
  const apiUrl = (params.get('api') || '').trim();
  const isDemoQuery = params.get('demo') === '1';
  const startParam = initFields.get('start_param') ||
    params.get('tgWebAppStartParam') || hashParams.get('tgWebAppStartParam') || launch.tgWebAppStartParam || '';
  const START_RE = /^g(n?)(\d+)(?:_(r)|_(e|b)_([A-Za-z0-9_-]+))?$/;

  // startapp payload from the bot: g<digits> (gn = negative id), optional _r (report), _e_<id>, _b_<id>.
  function parseStart(sp) {
    const m = START_RE.exec(sp || '');
    if (!m) return null;
    const route = m[3] ? { report: true } : m[4] === 'e' ? { edit: m[5] } : m[4] === 'b' ? { bill: m[5] } : null;
    return { group: (m[1] ? '-' : '') + m[2], route };
  }
  const start = parseStart(startParam);
  const isDemo = !apiUrl && (!inTelegram || isDemoQuery);
  const groupId = params.get('group') || (start && start.group) || (isDemo ? 'goa_demo' : '');
  // Outside Telegram (the home-screen app) the person is known from their device key.
  // A personal link (someone added by name, not on Telegram) carries their member id instead.
  const urlKey = /^(\d+|[A-Za-z][A-Za-z0-9_]{0,63})\.[0-9a-z]+\.[0-9a-f]{32}$/.test(params.get('k') || '') ? params.get('k') : '';
  const appOnly = !inTelegram && /^[A-Za-z]/.test(urlKey);
  const tgUserId = (tgUser && tgUser.id) || (urlKey && urlKey.split('.')[0]) || 'anon';

  function routeFromUrl() {
    const h = new URLSearchParams(location.hash.replace(/^#/, ''));
    if (h.get('edit')) return { edit: h.get('edit') };
    if (h.get('bill')) return { bill: h.get('bill') };
    if (h.has('report')) return { report: true };
    return null;
  }
  // Telegram's own link carries the group in its start value only; a group in the address means
  // the person switched groups in the app, so the screen that link asked for is not opened again.
  let pendingRoute = routeFromUrl() || (start && !params.get('group') && start.route) || null;

  // ---------------------------------------------------------------- Formatting

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const fmtCache = {};
  function fmt(paise, cur) {
    cur = cur || baseCur();
    const v = Math.abs(Math.round(Number(paise) || 0));
    const whole = v % 100 === 0;
    const key = cur + (whole ? '0' : '2');
    let f = fmtCache[key];
    if (!f) {
      try {
        f = new Intl.NumberFormat('en-IN', { style: 'currency', currency: cur, minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 });
      } catch (err) {
        f = { format: (n) => cur + ' ' + n.toFixed(whole ? 0 : 2) };
      }
      fmtCache[key] = f;
    }
    return f.format(v / 100);
  }
  const fmtR = (rupees, cur) => fmt(Math.round(Number(rupees) * 100), cur);
  const toInput = (paise) => (Math.round(paise) / 100).toFixed(2).replace(/\.00$/, '');
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));

  function tsOf(ts) {
    if (typeof ts === 'number') return ts;
    const n = Number(ts);
    if (isFinite(n) && n > 0) return n;
    const d = Date.parse(ts);
    return isFinite(d) ? d : 0;
  }
  const monthFmt = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric' });
  const monFmt = new Intl.DateTimeFormat('en-IN', { month: 'short' });
  const longDate = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  const timeFmt = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit' });

  const AV_COLORS = ['#5753d6', '#0b7a75', '#c2410c', '#b4235a', '#1d6fb8', '#6d4bd1', '#2f7d32', '#8a5a00', '#9c2fb0', '#00796b'];
  function hashStr(s) {
    let h = 0;
    for (const ch of String(s)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return h;
  }
  function initials(name) {
    const words = String(name || '?').trim().split(/\s+/).filter(Boolean);
    const first = (w) => Array.from(w)[0] || '';
    return ((first(words[0] || '?') + (words.length > 1 ? first(words[words.length - 1]) : '')).toUpperCase()) || '?';
  }
  function avatar(id, size) {
    return `<span class="av${size ? ' ' + size : ''}" style="--av:${AV_COLORS[hashStr(id) % AV_COLORS.length]}" aria-hidden="true">${esc(initials(rawName(id)))}</span>`;
  }

  const CATS = {
    food: { label: 'Food', icon: 'i-food' },
    drinks: { label: 'Drinks', icon: 'i-drinks' },
    travel: { label: 'Travel', icon: 'i-car' },
    stay: { label: 'Stay', icon: 'i-home' },
    bills: { label: 'Bills', icon: 'i-bolt' },
    general: { label: 'General', icon: 'i-receipt' }
  };
  // Same keyword table as the bot's parser (gas-lib/04_Parser.js), so the app guesses alike.
  const CATEGORY_RULES = [
    { cat: 'drinks', re: /\b(drinks?|beer|wine|whiskey|whisky|rum|vodka|gin|tequila|alcohol|booze|bar|pub|club|cocktail|shots?|bira|kingfisher|old monk)\b/i },
    { cat: 'food', re: /\b(dinner|lunch|breakfast|brunch|food|meal|snacks?|coffee|tea|chai|pizza|burger|biryani|restaurant|cafe|zomato|swiggy|thali|buffet|ice\s*cream|dessert|maggi)\b/i },
    { cat: 'travel', re: /\b(cab|taxi|uber|ola|rapido|auto|rickshaw|bus|train|flight|metro|fuel|petrol|diesel|toll|parking|ferry|scooter|scooty|bike|rental|car|rick)\b/i },
    { cat: 'stay', re: /\b(hotel|room|stay|airbnb|hostel|villa|resort|lodge|rent|flat|house)\b/i },
    { cat: 'bills', re: /\b(wifi|wi-fi|internet|broadband|electricity|power|water|gas|netflix|spotify|prime|maid|cook|grocer(?:y|ies)|blinkit|zepto|instamart)\b/i }
  ];
  function guessCategory(desc) {
    for (const r of CATEGORY_RULES) if (r.re.test(desc || '')) return r.cat;
    return 'general';
  }
  const catOf = (c) => (CATS[c] ? c : 'general');
  const catLabel = (c) => (CATS[c] ? CATS[c].label : String(c || 'General').replace(/^./, (x) => x.toUpperCase()));
  const catTile = (c, extra) => `<span class="cat-tile cat-${catOf(c)}${extra ? ' ' + extra : ''}" aria-hidden="true"><svg class="ic"><use href="#${CATS[catOf(c)].icon}"/></svg></span>`;
  const SOURCE_LABEL = { text: 'a chat message', voice: 'a voice note', photo: 'a bill photo', miniapp: 'the SplitBot app', import: 'a CSV import', recurring: 'a repeating expense', ai: 'a chat message' };

  // ---------------------------------------------------------------- Ledger maths (mirrors gas-lib 02_Ledger / 03_Simplify)

  const DUST_PAISE = 100;
  const PHOTO_MAX = 40000; // same limit as the server (gas-lib/11_Api.js)
  const FUND_ID = '__fund__';
  const FUND_AV = '<span class="av sm fund" aria-hidden="true"><svg class="ic"><use href="#i-wallet"/></svg></span>';
  const MAX_EXACT_MEMBERS = 12;
  const FX_INR = { INR: 1, USD: 84.5, EUR: 91.2, GBP: 107.4, THB: 2.45, AED: 23.0 };

  function splitEqual(total, ids) {
    const base = Math.floor(total / ids.length);
    const rem = total - base * ids.length;
    const out = {};
    ids.forEach((id, i) => { out[id] = base + (i < rem ? 1 : 0); });
    return out;
  }
  // Splits `total` paise in proportion to weights, largest remainder first, so it adds up exactly.
  function splitWeighted(total, weights) {
    const ids = Object.keys(weights).filter((id) => weights[id] > 0);
    const sum = ids.reduce((a, id) => a + weights[id], 0);
    const out = {};
    if (!sum) return out;
    let given = 0;
    const rows = ids.map((id, order) => {
      const exact = (total * weights[id]) / sum;
      out[id] = Math.floor(exact);
      given += out[id];
      return { id, frac: exact - out[id], order };
    });
    rows.sort((a, b) => (b.frac - a.frac) || (a.order - b.order));
    for (let k = 0; k < total - given; k++) out[rows[k % rows.length].id] += 1;
    return out;
  }

  function computeTotals(st) {
    const map = {};
    const row = (id) => map[id] || (map[id] = { id: String(id), paid: 0, share: 0, sent: 0, received: 0, kitty_in: 0, kitty_held_unspent: 0, net: 0 });
    st.members.forEach((m) => row(m.id));
    const k = st.kitty;
    st.expenses.forEach((e) => {
      if (!(e.from_kitty ? k.holder_id : e.payer_id)) return;
      if (!e.from_kitty) row(e.payer_id).paid += e.amount_paise;
      Object.keys(e.shares || {}).forEach((id) => { row(id).share += e.shares[id]; });
    });
    Object.keys(k.perMember || {}).forEach((id) => { row(id).kitty_in += k.perMember[id]; });
    if (k.balance_paise && k.holder_id) row(k.holder_id).kitty_held_unspent += k.balance_paise;
    st.payments.forEach((p) => {
      if (p.status !== 'confirmed') return;
      row(p.from_id).sent += p.amount_paise;
      row(p.to_id).received += p.amount_paise;
    });
    Object.keys(map).forEach((id) => {
      const r = map[id];
      r.net = (r.paid + r.kitty_in - r.kitty_held_unspent) - r.share + r.sent - r.received;
    });
    return map;
  }

  function directDebts(st) {
    const pair = {};
    const add = (from, to, amt) => {
      if (!from || !to || from === to || !(amt > 0)) return;
      pair[from + '->' + to] = (pair[from + '->' + to] || 0) + amt;
    };
    const holder = st.kitty.holder_id;
    st.expenses.forEach((e) => {
      const payer = e.from_kitty ? holder : e.payer_id;
      if (!payer) return;
      Object.keys(e.shares || {}).forEach((id) => { if (id !== payer) add(id, payer, e.shares[id]); });
    });
    if (holder) Object.keys(st.kitty.perMember || {}).forEach((id) => add(holder, id, st.kitty.perMember[id]));
    st.payments.forEach((p) => { if (p.status === 'confirmed') add(p.to_id, p.from_id, p.amount_paise); });
    const seen = {};
    const out = [];
    Object.keys(pair).forEach((key) => {
      const [a, b] = key.split('->');
      const canon = a < b ? a + '|' + b : b + '|' + a;
      if (seen[canon]) return;
      seen[canon] = true;
      const diff = (pair[a + '->' + b] || 0) - (pair[b + '->' + a] || 0);
      if (diff > 0) out.push({ from: a, to: b, amount_paise: diff });
      else if (diff < 0) out.push({ from: b, to: a, amount_paise: -diff });
    });
    return out.sort((x, y) => y.amount_paise - x.amount_paise);
  }

  function greedySettle(balances) {
    let debtors = [], creditors = [];
    balances.forEach((b, i) => {
      if (b.amount < 0) debtors.push({ id: b.id, amount: -b.amount, order: i });
      else if (b.amount > 0) creditors.push({ id: b.id, amount: b.amount, order: i });
    });
    const byAmount = (a, b) => (b.amount - a.amount) || (a.order - b.order);
    const tx = [];
    debtors.sort(byAmount);
    creditors.sort(byAmount);
    for (const d of debtors) {
      for (const c of creditors) {
        if (c.amount > 0 && d.amount === c.amount) {
          tx.push({ from: d.id, to: c.id, amount_paise: d.amount });
          d.amount = 0;
          c.amount = 0;
          break;
        }
      }
    }
    for (;;) {
      debtors = debtors.filter((x) => x.amount > 0).sort(byAmount);
      creditors = creditors.filter((x) => x.amount > 0).sort(byAmount);
      if (!debtors.length || !creditors.length) break;
      const pay = Math.min(debtors[0].amount, creditors[0].amount);
      tx.push({ from: debtors[0].id, to: creditors[0].id, amount_paise: pay });
      debtors[0].amount -= pay;
      creditors[0].amount -= pay;
    }
    return tx;
  }

  function minTransfers(balances) {
    const list = balances.filter((b) => b.amount !== 0);
    const n = list.length;
    if (!n) return [];
    if (n > MAX_EXACT_MEMBERS) return greedySettle(list);
    const size = 1 << n;
    const sum = new Array(size), dp = new Array(size);
    sum[0] = 0;
    dp[0] = 0;
    for (let mask = 1; mask < size; mask++) {
      const low = mask & -mask;
      const bit = 31 - Math.clz32(low);
      sum[mask] = sum[mask ^ low] + list[bit].amount;
      let best = -1;
      for (let i = 0; i < n; i++) if (mask & (1 << i)) best = Math.max(best, dp[mask ^ (1 << i)]);
      dp[mask] = best + (sum[mask] === 0 ? 1 : 0);
    }
    const order = [];
    let cur = size - 1;
    while (cur) {
      const gain = sum[cur] === 0 ? 1 : 0;
      for (let j = 0; j < n; j++) {
        if ((cur & (1 << j)) && dp[cur ^ (1 << j)] + gain === dp[cur]) {
          order.push(j);
          cur ^= 1 << j;
          break;
        }
      }
    }
    order.reverse();
    let tx = [], group = [], running = 0;
    for (const k of order) {
      group.push(list[k]);
      running += list[k].amount;
      if (running === 0) {
        group.sort((a, b) => list.indexOf(a) - list.indexOf(b));
        tx = tx.concat(greedySettle(group));
        group = [];
      }
    }
    if (group.length) tx = tx.concat(greedySettle(group));
    return tx;
  }

  function orderedIds(t, st) {
    const ids = [], seen = {};
    st.members.forEach((m) => { if (t[m.id] && !seen[m.id]) { ids.push(m.id); seen[m.id] = true; } });
    Object.keys(t).forEach((id) => { if (!seen[id]) ids.push(id); });
    return ids;
  }
  function roundNets(t, st) {
    const ids = orderedIds(t, st);
    const out = {}, rows = [];
    let floorSum = 0, total = 0;
    ids.forEach((id, i) => {
      const net = Math.round(t[id].net);
      const q = Math.floor(net / 100);
      out[id] = q;
      floorSum += q;
      total += net;
      rows.push({ id, frac: net - q * 100, order: i });
    });
    const extra = Math.round(total / 100) - floorSum;
    rows.sort((a, b) => (b.frac - a.frac) || (a.order - b.order));
    for (let k = 0; k < extra && k < rows.length; k++) out[rows[k].id] += 1;
    return out;
  }
  function sortPlan(plan) {
    return plan.sort((a, b) => (b.amount - a.amount) || (a.from < b.from ? -1 : a.from > b.from ? 1 : 0) || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  }
  function settlePlan(st, t, simplify) {
    if (!simplify) {
      const out = [];
      directDebts(st).forEach((x) => {
        const rupees = Math.floor((x.amount_paise + 49) / 100);
        if (rupees > 0) out.push({ from: x.from, to: x.to, amount_paise: rupees * 100, amount: rupees });
      });
      return sortPlan(out);
    }
    if (Object.keys(t).every((id) => Math.abs(t[id].net) < DUST_PAISE)) return [];
    const rupees = roundNets(t, st);
    const tx = minTransfers(orderedIds(t, st).map((id) => ({ id, amount: rupees[id] })));
    return sortPlan(tx.map((x) => ({ from: x.from, to: x.to, amount_paise: x.amount_paise * 100, amount: x.amount_paise })));
  }

  function listNames(names) {
    return names.length <= 1 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  }
  function explainPayment(st, t, pay, direct, simplified) {
    const nm = (id) => { const m = st.members.find((x) => x.id === String(id)); return m ? m.name : String(id); };
    const cur = (st.settings && st.settings.base_currency) || 'INR';
    const line = (id) => {
      const p = t[id] || { paid: 0, share: 0, sent: 0, received: 0, kitty_in: 0, kitty_held_unspent: 0, net: 0 };
      const parts = [nm(id) + ' paid ' + fmt(p.paid, cur) + ' for the group'];
      if (p.kitty_in) parts.push('put ' + fmt(p.kitty_in, cur) + ' into the kitty');
      if (p.kitty_held_unspent) parts.push('holds ' + fmt(p.kitty_held_unspent, cur) + ' unspent kitty cash');
      parts.push('their share is ' + fmt(p.share, cur));
      if (p.sent) parts.push('already sent ' + fmt(p.sent, cur));
      if (p.received) parts.push('already got back ' + fmt(p.received, cur));
      const tail = p.net === 0 ? ' is settled' : (p.net > 0 ? ' gets back ' : ' owes ') + fmt(Math.abs(p.net), cur);
      return parts.join(', ') + '. Overall ' + nm(id) + tail + '.';
    };
    const mine = direct.filter((d) => d.from === pay.from);
    const out = ['Why ' + nm(pay.from) + ' → ' + nm(pay.to) + ' ' + fmtR(pay.amount, cur) + '?', '', '• ' + line(pay.from), '• ' + line(pay.to)];
    if (mine.length) out.push('• Without simplifying, ' + nm(pay.from) + ' owed ' + listNames(mine.map((d) => nm(d.to) + ' ' + fmtR(d.amount, cur))) + '.');
    out.push('• Simplifying matches overall balances so the group makes ' + plural(simplified.length, 'payment') + ' instead of ' + direct.length + '. Nobody pays more than they owe in total (to the rupee).');
    return out.join('\n');
  }

  // Rebuilds every derived field (totals, plans, report) from members/expenses/payments/kitty.
  function recompute(st) {
    const k = st.kitty || (st.kitty = {});
    if (k.contributions) {
      k.perMember = {};
      Object.keys(k.contributions).forEach((id) => {
        const c = k.contributions[id];
        if (!c.undone) k.perMember[c.member_id] = (k.perMember[c.member_id] || 0) + c.amount_paise;
      });
    }
    k.perMember = k.perMember || {};
    k.total_in_paise = Object.keys(k.perMember).reduce((a, id) => a + k.perMember[id], 0);
    k.total_spent_paise = st.expenses.reduce((a, e) => a + (e.from_kitty ? e.amount_paise : 0), 0);
    k.balance_paise = k.total_in_paise - k.total_spent_paise;
    k.holder_id = k.holder_id || (st.settings && st.settings.kitty_holder_id) || '';
    const t = computeTotals(st);
    const simplified = settlePlan(st, t, true);
    const direct = settlePlan(st, t, false);
    const why = {};
    simplified.forEach((p) => { why[p.from + '->' + p.to] = explainPayment(st, t, p, direct, simplified); });
    const byCat = {}, byPayer = {};
    let total = 0, biggest = null;
    st.expenses.forEach((e) => {
      total += e.amount_paise;
      byCat[e.category] = (byCat[e.category] || 0) + e.amount_paise;
      if (e.payer_id && !e.from_kitty) byPayer[e.payer_id] = (byPayer[e.payer_id] || 0) + e.amount_paise;
      if (!biggest || e.amount_paise > biggest.amount_paise) biggest = e;
    });
    let topId = '', topPaise = 0;
    Object.keys(byPayer).forEach((id) => { if (byPayer[id] > topPaise) { topPaise = byPayer[id]; topId = id; } });
    const nm = (id) => { const m = st.members.find((x) => x.id === id); return m ? m.name : id; };
    st.totals = t;
    st.simplified_debts = simplified;
    st.direct_debts = direct;
    st.why_map = why;
    st.report = {
      title: (st.settings && st.settings.title) || 'Group Summary',
      currency: (st.settings && st.settings.base_currency) || 'INR',
      expense_count: st.expenses.length,
      total_paise: total,
      categories: Object.keys(byCat).map((c) => ({ category: c, amount_paise: byCat[c] })).sort((a, b) => b.amount_paise - a.amount_paise),
      top_spender: topId ? { id: topId, name: nm(topId), amount_paise: topPaise } : null,
      biggest_expense: biggest ? { desc: biggest.desc, amount_paise: biggest.amount_paise } : null,
      settle_plan: st.settings && st.settings.simplify === false ? direct : simplified
    };
    return st;
  }

  // ---------------------------------------------------------------- Changes (shared by the demo store and optimistic updates)

  class ApiError extends Error {
    constructor(message, status, movedTo) {
      super(message);
      this.name = 'ApiError';
      this.status = status || 0;
      this.movedTo = movedTo || '';
    }
  }
  const newId = (prefix) => prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const clone = (o) => JSON.parse(JSON.stringify(o));

  // Mirrors Api.handlePost validation (gas-lib/11_Api.js), so the demo and optimistic
  // updates reject the same things the server would.
  function applyAction(st, action, p, actor, tmpId) {
    const isMem = (id) => id != null && st.members.some((m) => m.id === String(id));
    const cur = (st.settings && st.settings.base_currency) || 'INR';
    const resolve = (fromKitty) => {
      const oc = String(p.currency || cur).toUpperCase();
      if (!/^[A-Z]{3}$/.test(oc)) throw new ApiError('Invalid currency', 400);
      const orig = Math.round(Number(p.amount) * 100);
      if (!(orig > 0)) throw new ApiError('Invalid amount', 400);
      const fx = oc === cur ? 1 : (cur === 'INR' ? FX_INR[oc] || 1 : 1);
      const base = oc === cur ? orig : Math.round(orig * fx);
      const payer = fromKitty ? '' : String(p.payer_id || actor);
      if (!fromKitty && !isMem(payer)) throw new ApiError('Payer is not a member of this group', 400);
      let shares;
      if (p.shares_paise && typeof p.shares_paise === 'object') {
        shares = {};
        let sum = 0;
        for (const id of Object.keys(p.shares_paise)) {
          const v = Math.round(Number(p.shares_paise[id]));
          if (!isMem(id) || !isFinite(v) || v < 0) throw new ApiError('Invalid shares', 400);
          shares[id] = v;
          sum += v;
        }
        if (!Object.keys(shares).length || sum !== base) throw new ApiError('Shares must add up to the amount', 400);
      } else {
        const ids = Array.isArray(p.split_ids) ? p.split_ids.map(String) : st.members.filter((m) => !m.left).map((m) => m.id);
        if (!ids.length) throw new ApiError('Pick at least one person to split with', 400);
        if (!ids.every(isMem)) throw new ApiError('Unknown member in split', 400);
        shares = splitEqual(base, ids);
      }
      return {
        amount_paise: base, orig_amount_paise: orig, orig_currency: oc, fx_rate: fx, shares,
        split_mode: p.split_mode || (Object.keys(shares).length === st.members.filter((m) => !m.left).length ? 'equal' : 'custom'),
        payer_id: payer
      };
    };

    if (action === 'add_expense') {
      const fund = Boolean(p.from_kitty);
      const r = resolve(fund);
      if (fund) delete r.payer_id;
      st.expenses.unshift(Object.assign({
        event_id: tmpId || newId('e_'), ts: Date.now(), actor_id: actor,
        desc: String(p.desc || '').trim() || 'Expense', category: String(p.category || 'general').toLowerCase(),
        source: 'miniapp', from_kitty: fund, payer_id: ''
      }, r));
    } else if (action === 'edit_expense') {
      const ex = st.expenses.find((e) => e.event_id === p.event_id);
      if (!ex) throw new ApiError('That expense no longer exists', 404);
      const fund = typeof p.from_kitty === 'boolean' ? p.from_kitty : Boolean(ex.from_kitty);
      const r = resolve(fund);
      if (fund) r.payer_id = '';
      ex.from_kitty = fund;
      Object.assign(ex, r);
      if (p.desc !== undefined && String(p.desc).trim()) ex.desc = String(p.desc).trim();
      if (p.category) ex.category = String(p.category).toLowerCase();
    } else if (action === 'undo') {
      st.expenses = st.expenses.filter((e) => e.event_id !== p.event_id);
      st.payments = st.payments.filter((x) => x.event_id !== p.event_id);
      const top = st.kitty && st.kitty.contributions && st.kitty.contributions[p.event_id];
      if (top) top.undone = true;
    } else if (action === 'kitty_edit') {
      const top = st.kitty && st.kitty.contributions && st.kitty.contributions[p.event_id];
      const amt = Math.round(Number(p.amount) * 100);
      if (!top || top.undone) throw new ApiError('That top-up no longer exists', 404);
      if (!(amt > 0)) throw new ApiError('Invalid amount', 400);
      top.amount_paise = amt;
    } else if (action === 'confirm_payment') {
      const amt = Math.round(Number(p.amount) * 100);
      if (!isMem(p.from_id) || !isMem(p.to_id) || String(p.from_id) === String(p.to_id)) throw new ApiError('Unknown payer or receiver', 400);
      if (!(amt > 0)) throw new ApiError('Invalid amount', 400);
      if (String(p.from_id) === String(actor)) throw new ApiError('Only the receiver can confirm this payment', 403);
      st.payments.unshift({ event_id: tmpId || newId('p_'), ts: Date.now(), from_id: String(p.from_id), to_id: String(p.to_id), amount_paise: amt, status: 'confirmed', confirmed_by: String(actor), method: 'miniapp' });
    } else if (action === 'update_settings') {
      const ph = p.settings && p.settings.photo;
      if (ph && (ph.length > PHOTO_MAX || !/^data:image\/(?:jpeg|webp|png);base64,/.test(ph))) throw new ApiError('That photo could not be used. Try another one.', 400);
      Object.assign(st.settings, p.settings || {});
    } else if (action === 'update_member') {
      const m = st.members.find((x) => x.id === String(p.member_id));
      if (!m) throw new ApiError('Unknown member', 404);
      if (p.upi_id !== undefined) m.upi_id = String(p.upi_id || '').trim();
      if (Array.isArray(p.rules)) m.rules = p.rules.map((r) => String(r).toLowerCase().trim()).filter(Boolean);
    } else if (action === 'remove_member') {
      const m = st.members.find((x) => x.id === String(p.member_id));
      if (m && !m.left) {
        if (m.id === String(actor)) throw new ApiError('To leave yourself, use Leave group.', 400);
        if (/^\d+$/.test(m.id)) throw new ApiError(`${m.name} is on Telegram. Remove them from the Telegram group and they leave here too.`, 400);
        const t = computeTotals(st)[m.id];
        const net = t ? Math.round(t.net) : 0;
        if (Math.abs(net) >= DUST_PAISE) throw new ApiError(`${m.name} ${net < 0 ? 'still owes' : 'is still owed'} ${fmt(Math.abs(net))}. Settle up or delete their expenses first, then you can remove them.`, 409);
        m.left = true;
        m.app_link = false;
      }
    } else if (action === 'add_member') {
      const name = String(p.name || '').trim();
      if (!name) throw new ApiError('Unknown action', 400);
      const back = st.members.find((x) => x.left && !/^\d+$/.test(x.id) && String(x.name || '').trim().toLowerCase() === name.toLowerCase());
      if (back) back.left = false;
      else st.members.push({ id: tmpId || 'off_' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_') + '_' + Math.random().toString(36).slice(2, 5), name, upi_id: p.upi_id || '', is_offline: true, rules: [] });
    } else if (action === 'kitty_add') {
      const mid = String(p.member_id || actor);
      const amt = Math.round(Number(p.amount) * 100);
      if (!isMem(mid)) throw new ApiError('Unknown member', 400);
      if (!(amt > 0)) throw new ApiError('Invalid amount', 400);
      const kid = tmpId || newId('k_');
      if (!st.kitty.contributions) st.kitty.perMember[mid] = (st.kitty.perMember[mid] || 0) + amt;
      else st.kitty.contributions[kid] = { event_id: kid, ts: Date.now(), member_id: mid, amount_paise: amt, undone: false };
      if (!st.kitty.holder_id) st.kitty.holder_id = mid;
    } else if (action === 'bill_claim') {
      const b = st.bills.find((x) => x.bill_id === p.bill_id);
      if (!b) throw new ApiError('Unknown bill', 404);
      const claimer = String(p.member_id || actor);
      if (!isMem(claimer)) throw new ApiError('Unknown member', 400);
      const it = b.items.find((x) => String(x.id) === String(p.item_id));
      if (it) {
        it.claimed_by = it.claimed_by || [];
        const idx = it.claimed_by.indexOf(claimer);
        const want = typeof p.claimed === 'boolean' ? p.claimed : idx === -1;
        if (want && idx === -1) it.claimed_by.push(claimer);
        if (!want && idx !== -1) it.claimed_by.splice(idx, 1);
      }
    } else if (action === 'bill_finalize') {
      const b = st.bills.find((x) => x.bill_id === p.bill_id);
      if (!b) throw new ApiError('Unknown bill', 404);
      if (!b.finalized_event_id) {
        const shares = {};
        let sub = 0;
        b.items.forEach((it) => {
          if (!it.claimed_by || !it.claimed_by.length) return;
          sub += it.amount_paise;
          const s = splitEqual(it.amount_paise, it.claimed_by);
          Object.keys(s).forEach((id) => { shares[id] = (shares[id] || 0) + s[id]; });
        });
        if (!Object.keys(shares).length) throw new ApiError('Select at least one item', 400);
        const extra = b.total_paise - sub;
        const final = extra > 0 ? splitWeighted(b.total_paise, shares) : shares;
        const total = Object.keys(final).reduce((a, id) => a + final[id], 0);
        const eid = tmpId || newId('e_');
        st.expenses.unshift({ event_id: eid, ts: Date.now(), actor_id: actor, desc: b.merchant, category: 'food', amount_paise: total, orig_amount_paise: total, orig_currency: cur, fx_rate: 1, payer_id: b.payer_id, shares: final, split_mode: 'items', source: 'photo', from_kitty: false });
        b.finalized_event_id = eid;
      }
    } else if (action === 'leave_group' || action === 'rejoin_group') {
      const m = st.members.find((x) => x.id === String(actor));
      if (m && action === 'rejoin_group') m.left = false;
      else if (m && !m.left) {
        const t = computeTotals(st)[m.id];
        const net = t ? Math.round(t.net) : 0;
        if (Math.abs(net) >= DUST_PAISE) throw new ApiError(net < 0 ? `Settle up first: you still owe ${fmt(-net)} in this group.` : `Settle up first: you are still owed ${fmt(net)} in this group.`, 409);
        m.left = true;
      }
    } else if (action === 'delete_group') {
      if (!st.can_delete) throw new ApiError('Only the person who created this Telegram group can delete it.', 403);
      const m = st.members.find((x) => x.id === String(actor));
      ['members', 'expenses', 'payments', 'bills', 'activity'].forEach((k) => { st[k] = []; });
      st.kitty = { contributions: {}, perMember: {}, holder_id: '' };
      st.deleted = { ts: Date.now(), by: String(actor), by_name: m ? m.name : '' };
    } else if (action === 'import_csv') {
      importCsvInto(st, String(p.csv || ''));
    } else {
      throw new ApiError('Unknown action', 400);
    }
    return st;
  }

  // Demo-only CSV import (the server has its own, fuller parser).
  function importCsvInto(st, csv) {
    const lines = csv.trim().split(/\r?\n/);
    if (lines.length < 2) throw new ApiError('That CSV has no expense rows', 400);
    const hdr = lines[0].split(',').map((s) => s.trim());
    const memCols = hdr.slice(5);
    memCols.forEach((nm) => {
      if (nm && !st.members.some((m) => m.name.toLowerCase() === nm.toLowerCase())) {
        st.members.push({ id: 'sw_' + nm.toLowerCase().replace(/[^a-z0-9]+/g, '_'), name: nm, upi_id: '', is_offline: true, rules: [] });
      }
    });
    for (let r = 1; r < lines.length; r++) {
      const cols = lines[r].split(',').map((s) => s.trim());
      const desc = cols[1];
      const cost = parseFloat(cols[3] || '0');
      if (!desc || /^total balance$/i.test(desc) || !isFinite(cost) || cost <= 0) continue;
      let payerId = st.members[0] && st.members[0].id;
      const shares = {};
      memCols.forEach((nm, idx) => {
        const val = parseFloat(cols[5 + idx] || '0');
        const mem = st.members.find((m) => m.name.toLowerCase() === nm.toLowerCase());
        if (!mem || !isFinite(val)) return;
        if (val > 0) {
          payerId = mem.id;
          const own = Math.round((cost - val) * 100);
          if (own > 0) shares[mem.id] = own;
        } else if (val < 0) shares[mem.id] = Math.round(-val * 100);
      });
      st.expenses.unshift({ event_id: 'e_sw_' + Date.now().toString(36) + '_' + r, ts: Date.parse(cols[0]) || Date.now(), desc, category: (cols[2] || 'general').toLowerCase(), amount_paise: Math.round(cost * 100), orig_amount_paise: Math.round(cost * 100), orig_currency: 'INR', fx_rate: 1, payer_id: payerId, shares, split_mode: 'import', source: 'import', from_kitty: false });
    }
  }

  // ---------------------------------------------------------------- Demo store (static pages, no server)

  const demoKey = (gid) => 'splitbot_demo_v5_' + gid;
  // The demo has two groups, so the Groups screen has something to show.
  const DEMO_GROUPS = groupId === 'flat_demo' ? ['goa_demo', 'flat_demo'] : [groupId, 'flat_demo'];
  const demoExpense = (e) => Object.assign({ orig_amount_paise: e.amount_paise, orig_currency: 'INR', fx_rate: 1, from_kitty: false, actor_id: e.payer_id, split_mode: 'equal', source: 'text' }, e);
  function makeFlatSeed(now) {
    const each = (paise) => ({ u_riya: paise, u_neha: paise, u_kabir: paise });
    return {
      ok: true,
      group_id: 'flat_demo',
      actor_id: 'u_riya',
      can_delete: true,
      pay_page_url: 'pay.html',
      settings: { title: 'Flat 4B', simplify: true, nightly_summary: true, base_currency: 'INR' },
      members: [
        { id: 'u_riya', name: 'Riya', upi_id: 'riya@okaxis', rules: [] },
        { id: 'u_neha', name: 'Neha', upi_id: 'neha@okhdfc', rules: [] },
        { id: 'u_kabir', name: 'Kabir', upi_id: '', rules: [] }
      ],
      expenses: [
        { event_id: 'f3', ts: now - 2 * 86400000, desc: 'Groceries', category: 'food', amount_paise: 300000, payer_id: 'u_riya', shares: each(100000) },
        { event_id: 'f2', ts: now - 5 * 86400000, desc: 'Electricity bill', category: 'bills', amount_paise: 210000, payer_id: 'u_riya', shares: each(70000) },
        { event_id: 'f1', ts: now - 9 * 86400000, desc: 'Wifi', category: 'bills', amount_paise: 120000, payer_id: 'u_neha', shares: each(40000) }
      ].map(demoExpense),
      payments: [],
      kitty: { contributions: {}, perMember: {}, holder_id: '' },
      bills: [],
      recurring: []
    };
  }
  function makeDemoSeed(gid) {
    const now = Date.now();
    if (gid === 'flat_demo') return makeFlatSeed(now);
    return {
      ok: true,
      group_id: gid,
      actor_id: 'u_riya',
      can_delete: true,
      pay_page_url: 'pay.html',
      settings: { title: 'Goa 🌴', simplify: true, nightly_summary: true, trip_mode: true, budget_paise: 4500000, base_currency: 'INR', kitty_holder_id: 'u_riya' },
      members: [
        { id: 'u_rahul', name: 'Rahul', upi_id: 'rahul@okicici', rules: [] },
        { id: 'u_riya', name: 'Riya', upi_id: 'riya@okaxis', rules: [] },
        { id: 'u_priya', name: 'Priya', upi_id: '', rules: [] },
        { id: 'u_amit', name: 'Amit', upi_id: '', rules: ['no drinks'], is_offline: true }
      ],
      expenses: [
        { event_id: 'e4', ts: now - 3600000, desc: 'Sunset drinks', category: 'drinks', amount_paise: 180000, payer_id: 'u_riya', shares: { u_rahul: 60000, u_riya: 60000, u_priya: 60000 }, split_mode: 'except', source: 'text' },
        { event_id: 'e3', ts: now - 12000000, desc: 'Cab from airport', category: 'travel', amount_paise: 60000, payer_id: 'u_priya', shares: { u_rahul: 15000, u_riya: 15000, u_priya: 15000, u_amit: 15000 }, split_mode: 'equal', source: 'voice' },
        { event_id: 'e2', ts: now - 43200000, desc: 'Dinner at Brittos', category: 'food', amount_paise: 240000, payer_id: 'u_rahul', shares: { u_rahul: 80000, u_riya: 80000, u_priya: 80000 }, split_mode: 'except', source: 'text' },
        { event_id: 'e1', ts: now - 86400000, desc: 'Villa deposit', category: 'stay', amount_paise: 1200000, payer_id: 'u_rahul', shares: { u_rahul: 300000, u_riya: 300000, u_priya: 300000, u_amit: 300000 }, split_mode: 'equal', source: 'text' }
      ].map(demoExpense),
      payments: [
        { event_id: 'p1', ts: now - 30000000, from_id: 'u_amit', to_id: 'u_rahul', amount_paise: 100000, status: 'confirmed', confirmed_by: 'u_rahul', method: 'upi' }
      ],
      kitty: { contributions: { k1: { event_id: 'k1', ts: now - 90000000, member_id: 'u_riya', amount_paise: 200000, undone: false } }, holder_id: 'u_riya' },
      bills: [{
        bill_id: 'bill_1', ts: now - 7200000, merchant: "Fisherman's Wharf", total_paise: 315000, tax_paise: 15000, payer_id: 'u_amit', finalized_event_id: null,
        items: [
          { id: 'i1', name: 'Garlic Prawns', amount_paise: 90000, claimed_by: ['u_rahul', 'u_amit'] },
          { id: 'i2', name: 'Veg Xacuti', amount_paise: 60000, claimed_by: ['u_priya', 'u_riya'] },
          { id: 'i3', name: 'Kingfisher Pitcher', amount_paise: 150000, claimed_by: [] }
        ]
      }],
      recurring: []
    };
  }
  function loadDemoStore(gid) {
    gid = gid || groupId;
    try {
      const saved = JSON.parse(localStorage.getItem(demoKey(gid)) || 'null');
      if (saved && Array.isArray(saved.members)) return recompute(saved);
    } catch (err) { /* corrupt demo data: start over */ }
    const seed = recompute(makeDemoSeed(gid));
    try { localStorage.setItem(demoKey(gid), JSON.stringify(seed)); } catch (err) { /* storage full: demo still works this session */ }
    return seed;
  }
  function saveDemoStore(st) {
    try { localStorage.setItem(demoKey(groupId), JSON.stringify(st)); } catch (err) { /* storage full: demo still works this session */ }
  }
  function mutateDemoStore(action, payload) {
    const st = loadDemoStore();
    applyAction(st, action, payload, st.actor_id);
    recompute(st);
    saveDemoStore(st);
    return clone(st);
  }

  // ---------------------------------------------------------------- Apps Script Web App client
  // Apps Script answers with a 302 to script.googleusercontent.com (fetch follows it),
  // always HTTP 200 with the real status in `_status`, and cannot answer CORS preflights.
  // So: no custom headers, POST bodies as text/plain.

  function apiUrlWith(query) {
    return apiUrl + (apiUrl.includes('?') ? '&' : '?') + query;
  }
  // ---- Device key: lets this phone sign in when Telegram's sign-in is missing (the
  // home-screen app) or older than a day (expenses that waited offline). The server hands
  // out a fresh one whenever the app is opened from Telegram, and renews old ones.
  const KEY_STORE = 'splitbot_key_v1:' + apiUrl + '|' + tgUserId;
  const keyTime = (k) => { const m = /^[^.]+\.([0-9a-z]+)\./.exec(k || ''); return m ? parseInt(m[1], 36) : 0; };
  function deviceKey() {
    let saved = '';
    try { saved = localStorage.getItem(KEY_STORE) || ''; } catch (err) { /* storage blocked */ }
    if (saved.split('.')[0] !== String(tgUserId)) saved = '';
    return keyTime(saved) >= keyTime(urlKey) ? saved : urlKey;
  }
  function saveDeviceKey(k) {
    if (!k || k.split('.')[0] !== String(tgUserId) || keyTime(k) <= keyTime(deviceKey())) return;
    try { localStorage.setItem(KEY_STORE, k); } catch (err) { /* storage blocked: the link's key still works */ }
    syncMirror();
  }

  // gid: another of this person's groups (the same sign-in works for all of them).
  function authFields(gid) {
    const f = { group: gid || groupId, demo: isDemoQuery ? '1' : '0' };
    if (initData) f.initData = initData;
    const k = deviceKey();
    if (k) f.key = k;
    return f;
  }
  const NET_ERROR = 'Could not reach the SplitBot server. Check your connection and try again.';
  async function send(url, init, timeoutMs) {
    let res;
    // A request stuck on a bad connection must end, so the change can wait and be retried.
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs || 30000) : 0;
    try {
      res = await fetch(url, ctl ? Object.assign({ signal: ctl.signal }, init) : init);
    } catch (err) {
      clearTimeout(timer);
      throw new ApiError(NET_ERROR, 0);
    }
    let text = '';
    try { text = await res.text(); } catch (err) { throw new ApiError(NET_ERROR, 0); } finally { clearTimeout(timer); }
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw new ApiError(res.ok
        ? 'The SplitBot server sent a web page instead of data. In Apps Script, deploy it as a Web app with "Who has access: Anyone" and use the /exec URL.'
        : 'SplitBot server error (HTTP ' + res.status + ').', res.ok ? 502 : res.status);
    }
    if (!data || data.ok === false) throw new ApiError((data && data.error) || 'Request failed', (data && data._status) || res.status || 500, data && data.moved_to);
    return data;
  }
  async function apiGet(actionName, extra, gid) {
    if (!apiUrl) return clone(loadDemoStore());
    const qs = new URLSearchParams(Object.assign({ action: actionName || 'state' }, extra, authFields(gid)));
    return send(apiUrlWith(qs.toString()), { method: 'GET', cache: 'no-store' }, 25000);
  }
  async function apiPost(actionName, payload, gid) {
    if (!apiUrl && actionName === 'invite_link') return { ok: true, link: 'https://telegram.me/+SplitBotDemoInvite' };
    if (!apiUrl && actionName === 'person_link') return { ok: true, member_id: payload.member_id, key: payload.member_id + '.1.' + '0'.repeat(32) };
    if (!apiUrl) return mutateDemoStore(actionName, payload || {});
    const body = Object.assign({}, payload || {}, { action: actionName }, authFields(gid));
    return send(apiUrlWith('api=1'), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body)
    }, 45000);
  }

  // ---------------------------------------------------------------- Cache (instant first paint)

  const cacheKey = (gid) => 'splitbot_cache_v1:' + apiUrl + '|' + gid + '|' + tgUserId;
  const CACHE_KEY = cacheKey(groupId);
  function readCache() {
    if (!apiUrl) return null;
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      return c && c.s && Array.isArray(c.s.members) && Array.isArray(c.s.expenses) ? c : null;
    } catch (err) {
      return null;
    }
  }
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1));
  function writeCache(s) {
    if (!apiUrl) return;
    idle(() => {
      const text = JSON.stringify({ t: Date.now(), s });
      try {
        localStorage.setItem(CACHE_KEY, text);
      } catch (err) {
        // Storage full: the open group matters most, so the saved copies of the others go.
        try {
          Object.keys(groups.have).forEach((gid) => { if (gid !== groupId) localStorage.removeItem(cacheKey(gid)); });
          groups.have = {};
          saveGroups();
          localStorage.setItem(CACHE_KEY, text);
        } catch (err2) { /* still no room: works online only */ }
      }
    });
  }
  function dropCache() {
    try { localStorage.removeItem(CACHE_KEY); } catch (err) { /* ignore */ }
  }

  // ---------------------------------------------------------------- Telegram chrome, theme, haptics

  const tgAt = (v) => Boolean(tg && typeof tg.isVersionAtLeast === 'function' && tg.isVersionAtLeast(v));
  let hasBack = false;
  let hasMain = false;
  let hasHaptics = false;
  function bindTelegram() {
    hasBack = Boolean(inTelegram && tg && tg.BackButton && tgAt('6.1'));
    hasMain = Boolean(inTelegram && tg && tg.MainButton && typeof tg.MainButton.setParams === 'function');
    hasHaptics = Boolean(inTelegram && tg && tg.HapticFeedback && tgAt('6.1'));
  }
  bindTelegram();

  // Tells Telegram the app is ready without its script (the same message the script sends),
  // so Telegram's loading screen goes away even if telegram.org is slow.
  function tgPost(type, data) {
    try {
      if (window.TelegramWebviewProxy && window.TelegramWebviewProxy.postEvent) {
        window.TelegramWebviewProxy.postEvent(type, JSON.stringify(data || {}));
      } else if (window.parent !== window) {
        window.parent.postMessage(JSON.stringify({ eventType: type, eventData: data || {} }), '*');
      }
    } catch (err) { /* not inside Telegram */ }
  }

  // Back button, main button, haptics and theme changes come with Telegram's script, which is
  // fetched after the page has loaded so it can never hold the app up.
  function loadTelegramScript() {
    if (!inTelegram || tg) return;
    const s = document.createElement('script');
    s.src = 'https://telegram.org/js/telegram-web-app.js';
    s.async = true;
    s.onload = () => {
      tg = (window.Telegram && window.Telegram.WebApp) || null;
      if (!tg) return;
      bindTelegram();
      setupTelegram();
      chromeNow.back = chromeNow.main = chromeNow.header = null;
      syncChrome();
    };
    document.head.appendChild(s);
  }

  function haptic(kind) {
    if (!hasHaptics) return;
    try {
      if (kind === 'select') tg.HapticFeedback.selectionChanged();
      else if (kind === 'success' || kind === 'error' || kind === 'warning') tg.HapticFeedback.notificationOccurred(kind);
      else tg.HapticFeedback.impactOccurred(kind || 'light');
    } catch (err) { /* old client */ }
  }


  // Only talks to Telegram when something actually changed (this runs on every keystroke in the editor).
  const chromeNow = { back: null, main: null, header: null };
  function syncChrome() {
    const top = topLayer();
    const back = Boolean(top);
    if (hasBack && chromeNow.back !== back) {
      chromeNow.back = back;
      try { back ? tg.BackButton.show() : tg.BackButton.hide(); } catch (err) { /* ignore */ }
    }
    const kind = top && top.el.dataset.main;
    const main = kind ? (kind === 'save' ? (draft && draft.id ? 'Save changes' : 'Save') : 'Done') : '';
    if (hasMain && chromeNow.main !== main) {
      chromeNow.main = main;
      try {
        if (main) tg.MainButton.setParams({ text: main, is_visible: true, is_active: true, color: TEAL_HEX, text_color: '#ffffff' });
        else tg.MainButton.hide();
      } catch (err) { /* ignore */ }
    }
    const header = tgAt('6.9') ? CANVAS_HEX : 'bg_color';
    if (inTelegram && tgAt('6.1') && typeof tg.setHeaderColor === 'function' && chromeNow.header !== header) {
      chromeNow.header = header;
      try { tg.setHeaderColor(header); } catch (err) { /* ignore */ }
    }
  }

  // The app's own palette (app.css), not Telegram's: always light (easier to read), one teal accent.
  const CANVAS_HEX = '#ffffff';
  const TEAL_HEX = '#1591a3';

  function setupTelegram() {
    const root = document.documentElement;
    if (hasBack) root.classList.add('tg-back');
    if (hasMain) root.classList.add('tg-main');
    if (!tg) return;
    try { tg.ready(); } catch (err) { /* ignore */ }
    try { tg.expand(); } catch (err) { /* ignore */ }
    if (!inTelegram) return;
    try { if (tgAt('7.7') && tg.disableVerticalSwipes) tg.disableVerticalSwipes(); } catch (err) { /* ignore */ }
    const paintTg = () => {
      try { if (tgAt('6.1') && tg.setBackgroundColor) tg.setBackgroundColor(tgAt('6.9') ? CANVAS_HEX : 'bg_color'); } catch (err) { /* ignore */ }
      try { if (tgAt('7.10') && tg.setBottomBarColor) tg.setBottomBarColor(CANVAS_HEX); } catch (err) { /* ignore */ }
    };
    paintTg();
    if (typeof tg.onEvent === 'function') {
      tg.onEvent('themeChanged', () => { paintTg(); chromeNow.main = null; syncChrome(); });
      tg.onEvent('viewportChanged', (e) => {
        const a = document.activeElement;
        if (a && a.matches && a.matches('input, textarea') && !(e && e.isStateStable === false && motionOff())) {
          a.scrollIntoView({ block: 'nearest', behavior: 'auto' });
        }
      });
    }
    if (hasBack) tg.BackButton.onClick(closeTop);
    if (hasMain) tg.MainButton.onClick(onMainButton);
  }

  // ---------------------------------------------------------------- Motion: springs, screens and sheets

  const layers = [];
  const topLayer = () => {
    for (let i = layers.length - 1; i >= 0; i--) if (!layers[i].closing) return layers[i];
    return null;
  };

  function layerDistance(L) {
    if (L.kind === 'sheet') return (L.panel && L.panel.offsetHeight) || window.innerHeight;
    return L.up ? window.innerHeight : window.innerWidth;
  }
  function setPos(L, x) {
    L.x = x;
    const target = L.kind === 'sheet' ? L.panel : L.el;
    target.style.transform = x ? (L.kind === 'screen' && !L.up ? `translate3d(${L.left ? -x : x}px,0,0)` : `translate3d(0,${x}px,0)`) : '';
    if (L.scrim) L.scrim.style.opacity = String(Math.max(0, Math.min(1, 1 - x / (L.dist || 1))));
  }

  // Critically damped by default (no bounce); `damping` < 1 only after a flick.
  // Interruptible: a new call retargets from the current position and velocity.
  function springTo(L, to, o) {
    o = o || {};
    const s = L.sp || (L.sp = { v: 0, raf: 0 });
    if (typeof o.velocity === 'number' && isFinite(o.velocity)) s.v = o.velocity;
    const response = o.response || 0.38;
    const damping = o.damping == null ? 1 : o.damping;
    s.k = Math.pow((2 * Math.PI) / response, 2);
    s.c = (4 * Math.PI * damping) / response;
    s.to = to;
    s.done = o.done || null;
    if (motionOff()) {
      cancelAnimationFrame(s.raf);
      s.raf = 0;
      s.v = 0;
      setPos(L, to);
      const d = s.done;
      s.done = null;
      if (d) d();
      return;
    }
    if (s.raf) return;
    let last = performance.now();
    const step = (now) => {
      const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
      last = now;
      const n = Math.max(1, Math.ceil(dt * 240));
      const h = dt / n;
      let x = L.x || 0;
      for (let i = 0; i < n; i++) {
        s.v += (-s.k * (x - s.to) - s.c * s.v) * h;
        x += s.v * h;
      }
      const offscreen = s.to > 0 && s.to >= (L.dist || 0) && x >= s.to - 1;
      const settled = offscreen || (Math.abs(x - s.to) < 0.5 && Math.abs(s.v) < 30);
      setPos(L, settled ? s.to : x);
      if (settled) {
        s.raf = 0;
        s.v = 0;
        const d = s.done;
        s.done = null;
        if (d) d();
        return;
      }
      s.raf = requestAnimationFrame(step);
    };
    s.raf = requestAnimationFrame(step);
  }
  function stopSpring(L) {
    if (L.sp) {
      cancelAnimationFrame(L.sp.raf);
      L.sp.raf = 0;
    }
  }

  function openLayer(el, o) {
    o = o || {};
    let L = layers.find((l) => l.el === el);
    if (L) {
      if (L.closing) {
        // Reopened mid-dismiss: reverse from where it is now.
        L.closing = false;
        layers.splice(layers.indexOf(L), 1);
        layers.push(L);
        springTo(L, 0, { response: 0.38 });
        syncChrome();
      }
      return L;
    }
    L = {
      el,
      kind: el.classList.contains('sheet') ? 'sheet' : 'screen',
      up: el.dataset.enter === 'up',
      left: el.dataset.enter === 'left',
      panel: el.querySelector('.panel'),
      scrim: el.querySelector('.scrim'),
      onClose: o.onClose || null,
      closing: false
    };
    layers.push(L);
    if (!el.open) el.showModal();
    L.dist = layerDistance(L);
    if (o.instant) setPos(L, 0);
    else {
      setPos(L, L.dist);
      springTo(L, 0, { response: L.kind === 'sheet' ? 0.34 : 0.4 });
    }
    syncChrome();
    return L;
  }

  function closeLayer(el, o) {
    o = o || {};
    const i = layers.findIndex((l) => l.el === el);
    if (i < 0) return;
    while (layers.length - 1 > i) finishClose(layers[layers.length - 1]);
    const L = layers[i];
    if (o.instant) return finishClose(L);
    L.closing = true;
    L.dist = layerDistance(L);
    springTo(L, L.dist, { velocity: o.velocity, response: 0.32, done: () => finishClose(L) });
    syncChrome();
  }

  function finishClose(L) {
    const i = layers.indexOf(L);
    if (i < 0) return;
    layers.splice(i, 1);
    stopSpring(L);
    if (L.sp) L.sp.v = 0;
    L.closing = false;
    if (L.el.open) L.el.close();
    setPos(L, 0);
    if (L.onClose) L.onClose();
    syncChrome();
  }

  function closeTop() {
    const top = topLayer();
    if (top) closeLayer(top.el);
  }
  const isOpen = (el) => layers.some((l) => l.el === el && !l.closing);

  function rubberband(over, dim) {
    const c = 0.55;
    return (over * dim * c) / (dim + c * Math.abs(over));
  }
  // Apple's scroll-deceleration projection: where a flick at velocity v (px/s) comes to rest.
  const project = (v) => ((v / 1000) * 0.998) / (1 - 0.998);

  function bindSheetDrag(dialog) {
    const zone = dialog.querySelector('.drag-zone');
    if (!zone) return;
    let drag = null;
    zone.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button, a, input, select, textarea')) return;
      const L = layers.find((l) => l.el === dialog);
      if (!L) return;
      drag = { L, id: e.pointerId, y0: e.clientY, active: false, hist: [{ t: e.timeStamp, y: e.clientY }] };
      // Touch captures implicitly; a mouse would lose the drag once it leaves the handle.
      try { zone.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    });
    zone.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const L = drag.L;
      if (!drag.active) {
        if (Math.abs(e.clientY - drag.y0) < 6) return;
        drag.active = true;
        stopSpring(L);
        L.closing = false;
        L.dist = layerDistance(L);
        drag.y0 = e.clientY;
        drag.x0 = L.x || 0;
      }
      let x = drag.x0 + (e.clientY - drag.y0);
      if (x < 0) x = -rubberband(-x, L.dist);
      setPos(L, x);
      drag.hist.push({ t: e.timeStamp, y: e.clientY });
      if (drag.hist.length > 8) drag.hist.shift();
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      if (!d.active) return;
      const last = d.hist[d.hist.length - 1];
      const first = d.hist.find((h) => last.t - h.t <= 100) || last;
      const dt = (last.t - first.t) / 1000;
      const v = dt > 0 ? (last.y - first.y) / dt : 0;
      const L = d.L;
      if ((L.x || 0) + project(v) > L.dist * 0.5) closeLayer(L.el, { velocity: v });
      else springTo(L, 0, { velocity: v, damping: 0.8, response: 0.32 });
    };
    zone.addEventListener('pointerup', end);
    zone.addEventListener('pointercancel', end);
  }

  // Animated number change (summary and totals); instant when motion is reduced.
  function tweenMoney(el, from, to, render) {
    if (el._tw) cancelAnimationFrame(el._tw);
    if (motionOff() || from === to || from == null) {
      el.textContent = render(to);
      return;
    }
    const t0 = performance.now();
    const dur = 420;
    const step = (now) => {
      const p = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - p, 3);
      el.textContent = render(p < 1 ? Math.round(from + (to - from) * e) : to);
      el._tw = p < 1 ? requestAnimationFrame(step) : 0;
    };
    el._tw = requestAnimationFrame(step);
  }

  // ---------------------------------------------------------------- Feedback: toast, live region, banner, gate

  function announce(msg) {
    const el = $('live-status');
    el.textContent = '';
    requestAnimationFrame(() => { el.textContent = msg; });
  }

  let toastTimer = 0;
  function toast(msg, kind) {
    const el = $('toast');
    clearTimeout(toastTimer);
    el.textContent = msg;
    el.className = 'toast' + (kind === 'error' ? ' error' : '');
    el.hidden = false;
    try {
      if (el.matches(':popover-open')) el.hidePopover();
      el.showPopover();
    } catch (err) { /* no popover support: plain fixed element */ }
    announce(msg);
    toastTimer = setTimeout(() => {
      try { el.hidePopover(); } catch (err) { /* ignore */ }
      el.hidden = true;
    }, kind === 'error' ? 5200 : 2800);
  }

  function showBanner(msg, o) {
    o = o || {};
    $('app-error-text').textContent = msg;
    $('app-error-retry').hidden = !o.retry;
    const b = $('app-error');
    b.classList.toggle('warn', Boolean(o.warn));
    b.hidden = false;
  }
  const hideBanner = () => { $('app-error').hidden = true; };

  let gateAction = null;
  function showGate(title, text, hint, action) {
    $('gate-title').textContent = title;
    $('gate-text').textContent = text;
    $('gate-hint').textContent = hint || '';
    $('gate-hint').hidden = !hint;
    const btn = $('gate-retry');
    gateAction = action ? action.run : null;
    btn.hidden = !action;
    if (action) btn.textContent = action.label;
    $('gate').hidden = false;
    $('app').hidden = true;
    $('composer').hidden = true;
    while (layers.length) finishClose(layers[layers.length - 1]);
    document.title = 'SplitBot';
  }
  function hideGate() {
    $('gate').hidden = true;
    $('app').hidden = false;
  }

  function friendlyError(err, op) {
    const s = err && err.status;
    const m = (err && err.message) || '';
    if (s === 0) return navigator.onLine === false ? "You're offline. This needs the internet, so try again once you're back online." : "Couldn't reach SplitBot. Check your connection and try again.";
    if (s === 401) return reopenText();
    if (/Only the receiver/i.test(m) && op && op.payload) return 'Only ' + nameOf(op.payload.to_id) + ' can mark this as received, once the money arrives.';
    if (s === 404 || /no longer exists|Unknown (bill|member)|not a member of this group|Unknown member in split/i.test(m)) {
      return 'Someone changed this group while you were busy. We loaded the latest, so please check and try again.';
    }
    return m || 'Something went wrong. Please try again.';
  }
  const isConflict = (err) => err && (err.status === 404 || /no longer exists|Unknown (bill|member)|not a member of this group|Unknown member in split/i.test(err.message || ''));
  const LINK_GONE = 'This SplitBot link no longer works. Ask someone in the group to send you a new one.';
  const reopenText = () => (appOnly ? LINK_GONE : inTelegram
    ? 'Your Telegram login has expired. Close SplitBot and open it again from the group.'
    : 'Open SplitBot once from your Telegram group. That signs this phone in again.');
  const offlineText = (when) => (navigator.onLine === false
    ? `You're offline, showing what you saw at ${when}. You can still add expenses: they're sent when you're back online.`
    : `Couldn't reach SplitBot, showing what you saw at ${when}. You can still add expenses: they're sent once the connection works.`);

  // ---------------------------------------------------------------- Data flow

  let server = null;        // last server (or demo store) state
  let state = null;         // what is on screen: server + pending ops
  const ops = [];           // changes waiting for the server, oldest first (outbox ones included)
  let opSeq = 0;
  let pumping = false;
  let postSeq = 0;          // answers to changes so far, so an older refresh can't overwrite one
  let holdWhy = '';         // why kept changes are waiting: 'offline', 'net' or 'auth'
  let retryTimer = 0;
  let retryDelay = 0;
  let lastSync = 0;         // time of the data on screen
  let fromCache = false;
  let refreshing = null;
  let loadError = null;

  const me = () => (state ? String(state.actor_id || '') : '');
  const baseCur = () => (state && state.settings && state.settings.base_currency) || 'INR';
  const memberOf = (id) => (state ? state.members.find((m) => m.id === String(id)) : null);
  function rawName(id) {
    const m = memberOf(id);
    return m ? m.name : String(id || '?');
  }
  function nameOf(id, cap) {
    if (state && String(id) === me()) return cap === false ? 'you' : 'You';
    return rawName(id);
  }
  // Feed rows have one line for "X paid ₹…": long names shrink to "Bartholomew F." so the amount shows.
  function shortName(id) {
    const n = nameOf(id);
    const parts = n.split(/\s+/);
    return n.length > 14 && parts.length > 1 ? parts[0] + ' ' + parts[parts.length - 1].charAt(0) + '.' : n;
  }
  const isMemberMe = () => Boolean(memberOf(me()));
  const currentPlan = () => (state.settings.simplify === false ? state.direct_debts : state.simplified_debts) || [];

  // ---- Outbox: new expenses, edits, deletes and payments stay on this phone until the server
  // has them, so they survive no signal, a closed app or a flat battery. Each carries an id the
  // server remembers, so a change sent twice is still saved once.
  const OUTBOX_ACTIONS = { add_expense: 1, edit_expense: 1, undo: 1, confirm_payment: 1, kitty_edit: 1 };
  const OUTBOX_PRE = 'splitbot_outbox_v1:' + apiUrl + '|';
  const outboxKey = (gid) => OUTBOX_PRE + gid + '|' + tgUserId;
  const OUTBOX_KEY = outboxKey(groupId);
  const OP_ID_RE = /^[A-Za-z0-9_-]{8,40}$/;
  function newOpId() {
    let r = '';
    try {
      const a = new Uint32Array(3);
      crypto.getRandomValues(a);
      r = Array.from(a, (n) => n.toString(36)).join('');
    } catch (err) {
      r = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    }
    return (Date.now().toString(36) + r).slice(0, 26);
  }
  function makeOp(action, payload, opts, oid, saved) {
    const op = {
      id: ++opSeq, action, payload, opts: opts || {}, oid: oid || '',
      at: (saved && saved.at) || Date.now(), failed: (saved && saved.failed) || '', waited: Boolean(saved), optimistic: Boolean(saved)
    };
    op.tmp = op.oid ? 'op_' + op.oid : 'tmp' + op.id + '_' + Date.now().toString(36);
    return op;
  }
  function saveOutbox() {
    if (!apiUrl) return;
    const list = ops.filter((o) => o.oid).map((o) => ({ id: o.oid, action: o.action, payload: o.payload, at: o.at, failed: o.failed || undefined }));
    try {
      if (list.length) localStorage.setItem(OUTBOX_KEY, JSON.stringify(list));
      else localStorage.removeItem(OUTBOX_KEY);
    } catch (err) { /* storage full: the change is still sent while the app stays open */ }
    syncMirror();
  }
  function loadOutbox() {
    if (!apiUrl) return;
    let list = [];
    try { list = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]'); } catch (err) { /* unreadable: nothing to send */ }
    if (!Array.isArray(list)) return;
    list.forEach((x) => {
      if (!x || !OUTBOX_ACTIONS[x.action] || !OP_ID_RE.test(String(x.id)) || !x.payload || ops.some((o) => o.oid === x.id)) return;
      ops.push(makeOp(x.action, x.payload, {}, x.id, x));
    });
  }
  // An expense or payment the server already has (sent by an earlier try whose answer got lost,
  // or by the background sender) is drawn from the server's copy, never twice.
  const makesRow = (o) => o.action === 'add_expense' || o.action === 'confirm_payment';
  function landedIds() {
    return server ? new Set(server.expenses.map((e) => e.event_id).concat(server.payments.map((p) => p.event_id))) : new Set();
  }
  function waitingOps() {
    const have = landedIds();
    return ops.filter((o) => o.oid && o.waited && !o.failed && !(makesRow(o) && have.has(o.tmp)));
  }

  // Android can send waiting changes while the app is closed (Background Sync). The service
  // worker that does it can't read localStorage, so it gets a copy in IndexedDB.
  const canBgSync = Boolean(apiUrl && 'serviceWorker' in navigator && 'SyncManager' in window && window.indexedDB);
  function syncMirror() {
    mirrorOutbox(groupId, ops.filter((o) => o.oid && !o.failed).map((o) => ({ id: o.oid, action: o.action, payload: o.payload })));
  }
  function mirrorOutbox(gid, list) {
    if (!canBgSync) return;
    const rec = { api: apiUrl, group: gid, demo: isDemoQuery ? '1' : '0', key: deviceKey(), initData, ops: list };
    let req;
    try { req = indexedDB.open('splitbot', 1); } catch (err) { return; }
    req.onupgradeneeded = () => req.result.createObjectStore('outbox');
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction('outbox', 'readwrite');
        if (list.length && (rec.key || rec.initData)) tx.objectStore('outbox').put(rec, outboxKey(gid));
        else tx.objectStore('outbox').delete(outboxKey(gid));
        tx.oncomplete = tx.onerror = tx.onabort = () => db.close();
      } catch (err) { db.close(); }
    };
  }
  function askBgSync() {
    if (!canBgSync || !waitingOps().length) return;
    navigator.serviceWorker.ready.then((reg) => reg.sync && reg.sync.register('splitbot-outbox')).catch(() => { /* not allowed: sent on next open */ });
  }

  function rebuildView() {
    if (!server) return;
    const have = landedIds();
    const live = ops.filter((o) => o.optimistic && !o.failed && !(o.oid && makesRow(o) && have.has(o.tmp)));
    if (!live.length) {
      state = server;
      return;
    }
    const st = clone(server);
    live.forEach((o) => {
      try { applyAction(st, o.action, o.payload, String(st.actor_id || ''), o.tmp); } catch (err) { /* the server will answer */ }
    });
    state = recompute(st);
  }

  function setServer(s, o) {
    o = o || {};
    if (!s.settings) s.settings = {};
    ['members', 'expenses', 'payments', 'bills'].forEach((k) => { if (!Array.isArray(s[k])) s[k] = []; });
    if (!s.kitty) s.kitty = { contributions: {}, perMember: {}, holder_id: '', total_in_paise: 0, total_spent_paise: 0, balance_paise: 0 };
    if (!s.totals || !s.simplified_debts || !s.direct_debts || !s.report) recompute(s);
    if (s.device_key) saveDeviceKey(s.device_key);
    delete s.device_key;
    delete s.duplicate;
    server = s;
    fromCache = Boolean(o.cached);
    lastSync = o.time || Date.now();
    if (!o.cached) {
      writeCache(s);
      noteGroups(s);
    }
    rebuildView();
    render();
    applyRoute(!o.cached);
  }

  // ---------------------------------------------------------------- Groups: one app for every group
  // `groups.list` is this person's groups as the server last sent them. `groups.have` says which
  // version of each group is saved on this phone, so only a group that changed is fetched again
  // and every group opens at once, with or without internet.
  const GROUPS_KEY = 'splitbot_groups_v1:' + apiUrl + '|' + tgUserId;
  // Per launch of the app: 'in' once a group has been shown, 'groups' to open on the Groups screen.
  const LAUNCH_KEY = 'splitbot_launch';
  let groups = { list: [], have: {}, version: '' };
  function loadGroups() {
    try {
      const g = JSON.parse(localStorage.getItem(GROUPS_KEY) || 'null');
      if (g && Array.isArray(g.list)) groups = { list: g.list, have: g.have || {}, version: g.version || '' };
    } catch (err) { /* unreadable: the next answer from the server fills it */ }
  }
  function saveGroups() {
    try { localStorage.setItem(GROUPS_KEY, JSON.stringify(groups)); } catch (err) { /* storage full */ }
  }
  const isHere = (g) => String(g.group_id) === groupId;
  const hasOtherGroups = () => (apiUrl ? groups.list.some((g) => !isHere(g)) : isDemo);

  function noteGroups(s) {
    if (!apiUrl) return;
    let list = s.my_groups;
    if (!Array.isArray(list)) {
      // A server from before 4.7 lists only groups with expenses, without people or dates.
      const cg = s.cross_group && s.cross_group[String(s.actor_id)];
      list = cg && Array.isArray(cg.groups) ? cg.groups.filter((g) => g.group_id) : [];
    }
    const have = {};
    list.forEach((g) => { if (g.group_id in groups.have) have[g.group_id] = groups.have[g.group_id]; });
    // A group this person is no longer in: its copy leaves this phone.
    Object.keys(groups.have).forEach((gid) => {
      if (gid in have || gid === groupId) return;
      try { localStorage.removeItem(cacheKey(gid)); } catch (err) { /* ignore */ }
    });
    const mine = list.find(isHere);
    have[groupId] = (mine && mine.rev) || '';
    groups = { list, have, version: s.version || '' };
    saveGroups();
    idle(warmGroups);
  }

  // The version to ask "anything new?" with. The copy of this group saved on the phone may be
  // older than the last answer (it was fetched while another group was open), but when its rev
  // still matches that answer it is current as of then, and the server can say "nothing new".
  function sinceVersion() {
    // A copy saved before 4.8.0 lacks who may delete the group: fetch it whole once.
    if (!server || !('can_delete' in server)) return '';
    const known = groups.list.find(isHere);
    if (groups.version && known && known.rev && groups.have[groupId] === known.rev) return groups.version;
    return server.version || '';
  }

  // Fetch the groups whose saved copy is missing or old, one at a time, while the app is idle.
  // Only the most recently used ones, so the phone's storage keeps room for the open group.
  const WARM_MAX = 8;
  let warming = false;
  async function warmGroups() {
    if (warming || !apiUrl || navigator.onLine === false) return;
    warming = true;
    try {
      for (const g of groups.list.slice(0, WARM_MAX)) {
        const gid = String(g.group_id);
        const rev = g.rev || '';
        if (gid === groupId || groups.have[gid] === rev) continue;
        let s;
        try {
          s = await apiGet('state', {}, gid);
        } catch (err) {
          if (canWait(err)) break; // no connection or sign-in: the next refresh tries again
          continue;
        }
        if (s.device_key) saveDeviceKey(s.device_key);
        delete s.device_key;
        try { localStorage.setItem(cacheKey(gid), JSON.stringify({ t: Date.now(), s })); } catch (err) { break; /* storage full */ }
        groups.have[gid] = rev;
        saveGroups();
      }
    } finally {
      warming = false;
    }
  }

  // Changes made offline in this person's other groups: group id -> saved list.
  function otherOutboxes() {
    const out = {};
    const tail = '|' + tgUserId;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i) || '';
        if (k === OUTBOX_KEY || !k.startsWith(OUTBOX_PRE) || !k.endsWith(tail)) continue;
        const list = JSON.parse(localStorage.getItem(k) || '[]');
        if (Array.isArray(list) && list.length) out[k.slice(OUTBOX_PRE.length, k.length - tail.length)] = list;
      }
    } catch (err) { /* storage blocked: nothing waits elsewhere */ }
    return out;
  }
  function storeOutbox(gid, list) {
    try {
      if (list.length) localStorage.setItem(outboxKey(gid), JSON.stringify(list));
      else localStorage.removeItem(outboxKey(gid));
    } catch (err) { /* ignore */ }
    mirrorOutbox(gid, list.filter((x) => !x.failed).map((x) => ({ id: x.id, action: x.action, payload: x.payload })));
  }
  // An iPhone only sends while the app is open, so whichever group is open sends for all of
  // them. Each change carries its id, so one sent twice is still saved once.
  let sendingOthers = false;
  async function sendOtherGroups() {
    if (sendingOthers || !apiUrl || navigator.onLine === false) return;
    sendingOthers = true;
    let sent = 0;
    try {
      const boxes = otherOutboxes();
      for (const gid of Object.keys(boxes)) {
        const list = boxes[gid];
        for (const x of list.slice()) {
          if (x.failed || !OUTBOX_ACTIONS[x.action] || !OP_ID_RE.test(String(x.id))) continue;
          try {
            await apiPost(x.action, Object.assign({}, x.payload, { op_id: x.id }), gid);
          } catch (err) {
            if (canWait(err)) return;
            // Deleting something already deleted is done; anything else refused waits in its
            // group with the reason, to fix or discard there.
            if (!(x.action === 'undo' && isConflict(err))) {
              x.failed = friendlyError(err);
              storeOutbox(gid, list);
              continue;
            }
          }
          list.splice(list.indexOf(x), 1);
          storeOutbox(gid, list);
          sent++;
        }
      }
    } finally {
      sendingOthers = false;
      if (sent) {
        toast(sent === 1 ? 'A waiting change in another group was sent' : `${sent} waiting changes in your other groups were sent`);
        refresh(true);
      }
    }
  }

  function groupTile(gid, title) {
    const emoji = (title.match(/\p{Extended_Pictographic}/u) || [])[0];
    return { emoji, color: AV_COLORS[hashStr(gid) % AV_COLORS.length], text: emoji || initials(title.replace(/\p{Extended_Pictographic}/gu, '')) };
  }
  // A group's square: its photo when it has one, else its emoji or initials on a colour.
  function paintTile(el, gid, title, photo, size) {
    const look = groupTile(gid, title);
    const key = photo || look.text + look.color;
    el.className = 'group-tile' + (size ? ' ' + size : '') + (photo ? ' photo' : look.emoji ? ' emoji' : '');
    el.style.setProperty('--tile', look.color);
    if (el._key === key) return;
    el._key = key;
    if (photo) el.innerHTML = `<img src="${esc(photo)}" alt="">`;
    else el.textContent = look.text;
  }
  function tileHtml(gid, title, photo, size) {
    const look = groupTile(gid, title);
    const cls = 'group-tile' + (size ? ' ' + size : '') + (photo ? ' photo' : look.emoji ? ' emoji' : '');
    return `<span class="${cls}" style="--tile:${look.color}" aria-hidden="true">${photo ? `<img src="${esc(photo)}" alt="">` : esc(look.text)}</span>`;
  }
  function agoText(ts) {
    if (!ts) return '';
    const mins = Math.floor((Date.now() - ts) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + ' min ago';
    if (mins < 1440) return plural(Math.floor(mins / 60), 'hour') + ' ago';
    const days = Math.floor(mins / 1440);
    if (days < 2) return 'yesterday';
    if (days < 7) return days + ' days ago';
    const d = new Date(ts);
    return d.getDate() + ' ' + monFmt.format(d) + (d.getFullYear() === new Date().getFullYear() ? '' : ' ' + d.getFullYear());
  }
  // One Groups row from a whole group (the open one with its unsent changes, or a demo group).
  function groupSummary(st) {
    const t = st.totals && st.totals[String(st.actor_id || '')];
    let last = 0;
    st.expenses.concat(st.payments).forEach((x) => { last = Math.max(last, tsOf(x.ts)); });
    return {
      group_id: String(st.group_id || groupId), title: st.settings.title || '', photo: st.settings.photo || '', currency: st.settings.base_currency || 'INR',
      net_paise: t ? Math.round(t.net) : 0, people: st.members.filter((m) => !m.left).length, last_ts: last
    };
  }
  function groupRows() {
    const here = Object.assign(groupSummary(state), { waiting: waitingOps().length, stuck: ops.filter((o) => o.oid && o.failed).length });
    const mineHere = memberOf(me());
    const hereGone = state.deleted || (mineHere && mineHere.left && Math.abs(here.net_paise) < DUST_PAISE);
    let rest;
    if (apiUrl) {
      const boxes = otherOutboxes();
      const known = groups.list.find(isHere);
      if (known) here.last_ts = Math.max(here.last_ts, Number(known.last_ts) || 0);
      rest = groups.list.filter((g) => !isHere(g)).map((g) => {
        const box = boxes[g.group_id] || [];
        const stuck = box.filter((x) => x.failed).length;
        return Object.assign({}, g, { group_id: String(g.group_id), waiting: box.length - stuck, stuck });
      });
    } else {
      rest = DEMO_GROUPS.filter((gid) => gid !== groupId).map(loadDemoStore).filter((st) => !st.deleted).map(groupSummary);
    }
    return (hereGone ? rest : [here].concat(rest)).sort((a, b) => (Number(b.last_ts) || 0) - (Number(a.last_ts) || 0));
  }

  function groupsTotalHtml(rows) {
    // Different currencies are never added together.
    const by = {};
    rows.forEach((r) => {
      const c = by[r.currency] || (by[r.currency] = { owed: 0, owe: 0 });
      if (r.net_paise >= DUST_PAISE) c.owed += r.net_paise;
      else if (r.net_paise <= -DUST_PAISE) c.owe -= r.net_paise;
    });
    const curs = Object.keys(by).filter((c) => by[c].owed || by[c].owe);
    const across = 'across ' + plural(rows.length, 'group');
    if (!curs.length) {
      return `<p class="gt-label">Overall</p><p class="gt-amt words">All settled up</p><p class="gt-sub">Nothing to pay or collect ${across}.</p>`;
    }
    if (curs.length > 1) {
      const lines = curs.map((c) => {
        const net = by[c].owed - by[c].owe;
        return `<p class="gt-line">${net >= 0 ? 'You are owed' : 'You owe'} <strong>${fmt(net, c)}</strong></p>`;
      });
      return `<p class="gt-label">Overall</p>${lines.join('')}<p class="gt-sub">${across}</p>`;
    }
    const c = by[curs[0]];
    const net = c.owed - c.owe;
    const label = net >= DUST_PAISE ? 'Overall, you are owed' : net <= -DUST_PAISE ? 'Overall, you owe' : 'Overall, it evens out';
    const both = c.owed && c.owe
      ? `<div class="gt-split"><p><span>You are owed</span><strong>${fmt(c.owed, curs[0])}</strong></p><p><span>You owe</span><strong>${fmt(c.owe, curs[0])}</strong></p></div>`
      : '';
    return `<p class="gt-label">${label}</p><p class="gt-amt">${fmt(net, curs[0])}</p>${both}<p class="gt-sub">${across}</p>`;
  }
  function groupRowHtml(r) {
    const title = r.title || 'Group';
    const net = Number(r.net_paise) || 0;
    const notSent = r.stuck ? `${plural(r.stuck, 'change')} couldn't be saved` : r.waiting ? `${r.waiting} not sent yet` : '';
    const sub = notSent
      ? `<span class="row-wait"><svg class="ic" aria-hidden="true"><use href="#i-clock"/></svg>${notSent}</span>`
      : esc([r.people ? plural(r.people, 'person', 'people') : '', agoText(Number(r.last_ts) || 0)].filter(Boolean).join(' · '));
    const end = Math.abs(net) < DUST_PAISE
      ? '<span class="lbl">settled up</span>'
      : `<span class="lbl">${net > 0 ? 'you are owed' : 'you owe'}</span><span class="amt ${net > 0 ? 'pos' : 'neg'}">${fmt(net, r.currency)}</span>`;
    return `<button type="button" class="g-row" data-group="${esc(r.group_id)}">
      ${tileHtml(r.group_id, title, r.photo || '', 'sm')}
      <span class="row-main"><span class="row-title">${esc(title)}</span><span class="row-sub">${sub}</span></span>
      <span class="row-end">${end}</span>
    </button>`;
  }
  function renderGroups() {
    const rows = groupRows();
    const bot = state && state.bot_username;
    $('groups-close').hidden = !state || !!state.deleted;
    const add = $('groups-add');
    add.hidden = appOnly || (!bot && !isDemo);
    if (appOnly) $('groups-foot').textContent = 'When someone adds you to another group, it shows up here.';
    add.href = bot ? `https://telegram.me/${encodeURIComponent(bot)}?startgroup=add` : 'https://telegram.me/';
    $('groups-list').classList.toggle('empty', !rows.length);
    const total = groupsTotalHtml(rows);
    const tEl = $('groups-total');
    if (tEl._html !== total) { tEl.innerHTML = total; tEl._html = total; }
    const html = rows.map(groupRowHtml).join('');
    const list = $('groups-list');
    if (list._html !== html) { list.innerHTML = html; list._html = html; }
  }
  function openGroups(o) {
    renderGroups();
    openLayer($('sheet-groups'), o);
  }
  function markLaunch(v) {
    try { sessionStorage.setItem(LAUNCH_KEY, v); } catch (err) { /* storage blocked */ }
  }
  // The home-screen app starts on the Groups screen; from Telegram it starts in the group it
  // was opened from.
  function openHome() {
    let mark = '';
    try { mark = sessionStorage.getItem(LAUNCH_KEY) || ''; } catch (err) { /* storage blocked */ }
    markLaunch('in');
    if (state && hasOtherGroups() && (mark === 'groups' || (!mark && standalone && !pendingRoute))) openGroups({ instant: true });
  }
  // Another group is the same app opened again for that group: it draws from the copy saved
  // on this phone, so it is on screen before the server answers.
  function switchGroup(gid, toGroups) {
    if (gid === groupId) return closeLayer($('sheet-groups'));
    const q = new URLSearchParams(location.search);
    q.set('group', gid);
    const k = deviceKey();
    if (k) q.set('k', k);
    markLaunch(toGroups ? 'groups' : 'in');
    try { sessionStorage.setItem('splitbot_arrive', '1'); } catch (err) { /* storage blocked */ }
    location.replace(location.pathname + '?' + q.toString());
  }

  // quiet: the check made every few seconds while the app is on screen shows no "Updating…".
  async function refresh(quiet) {
    if (refreshing) return refreshing;
    if (!apiUrl) return null;
    if (!quiet) $('sync-status').hidden = false;
    refreshing = (async () => {
      const seq = postSeq;
      try {
        // Saying which version this phone has lets the server answer "nothing new" in a few bytes.
        const since = sinceVersion();
        const s = await apiGet('state', since ? { since } : {});
        loadError = null;
        // An answer that was already on its way when the phone went offline must not take
        // the "You're offline" note away.
        if (navigator.onLine !== false) hideBanner();
        if (s.same) {
          if (s.device_key) saveDeviceKey(s.device_key);
          if (server && s.version === since) {
            // The copy on this phone is confirmed current: treat it like a fresh answer.
            server.version = since;
            if (typeof s.can_delete === 'boolean') server.can_delete = s.can_delete;
            fromCache = false;
            lastSync = Date.now();
            writeCache(server);
            applyRoute(true);
            idle(warmGroups);
          }
        // A change sent meanwhile brings its own, newer state back; this older one would hide it.
        } else if (seq === postSeq && !ops.some((o) => o.inflight)) setServer(s);
        else if (s.device_key) saveDeviceKey(s.device_key);
      } catch (err) {
        onLoadError(err);
      } finally {
        $('sync-status').hidden = true;
        refreshing = null;
      }
      // The server answered, so the connection works: send what waited.
      if (!loadError && ops.some((o) => !o.failed)) pump();
      if (!loadError) sendOtherGroups();
    })();
    return refreshing;
  }

  function onLoadError(err) {
    loadError = err;
    const s = err.status;
    if (err.movedTo && err.movedTo !== groupId) {
      // Telegram upgraded the group to a new id: forget the old copy and open the new one.
      dropCache();
      groups.list = groups.list.filter((g) => !isHere(g));
      delete groups.have[groupId];
      saveGroups();
      return switchGroup(err.movedTo);
    }
    if (s === 403) {
      dropCache();
      groups.list = groups.list.filter((g) => !isHere(g));
      delete groups.have[groupId];
      saveGroups();
      const next = groups.list[0];
      if (appOnly) {
        return next ? showGate("You're not in this group any more", 'Your other groups are still in SplitBot.', '', { label: 'See your groups', run: () => switchGroup(String(next.group_id), true) })
          : showGate('This link no longer works', LINK_GONE, '', null);
      }
      return showGate("You're not in this group", 'Only members of this Telegram group can see its expenses. Ask someone to add you to the group, then open SplitBot again from there.', err.message,
        next && { label: 'See your other groups', run: () => switchGroup(String(next.group_id), true) });
    }
    if (s === 400 && /Missing group/i.test(err.message)) return gateNoGroup();
    if (!server) {
      if (s === 401) {
        if (appOnly) return showGate('This link no longer works', LINK_GONE, '', null);
        return showGate('Please reopen SplitBot', inTelegram ? 'Your Telegram login has expired or was not sent. Close this window and open SplitBot again from your group.' : reopenText(), err.message,
          inTelegram && tg && typeof tg.close === 'function' ? { label: 'Close', run: () => tg.close() } : { label: 'Try again', run: retryBoot });
      }
      if (s === 0) {
        return showGate(navigator.onLine === false ? "You're offline" : "Can't reach SplitBot",
          navigator.onLine === false ? 'Connect to the internet and SplitBot will load your group.' : 'The SplitBot server did not answer. Check your connection and try again.',
          '', { label: 'Try again', run: retryBoot });
      }
      return showGate("SplitBot couldn't load this group", err.message, '', { label: 'Try again', run: retryBoot });
    }
    const when = timeFmt.format(new Date(lastSync));
    if (s === 401) return showBanner(reopenText() + ' Until then you see what you saw at ' + when + '.', { warn: true });
    if (s === 0) return showBanner(offlineText(when), { retry: true, warn: true });
    showBanner(`Couldn't refresh: ${err.message} Showing what you saw at ${when}.`, { retry: true });
  }

  function retryBoot() {
    hideGate();
    if (!server) showSkeleton();
    refresh();
  }

  // Every change goes through here. Optimistic changes show at once and roll back on error;
  // the rest show a busy button. One request at a time, so taps can never race each other.
  // Expenses, edits, deletes and payments go to the outbox first: no internet just means
  // they wait on this phone and are sent later.
  function mutate(action, payload, o) {
    o = o || {};
    if (!server) return Promise.resolve(false);
    const op = makeOp(action, payload, o, apiUrl && OUTBOX_ACTIONS[action] ? newOpId() : '');
    if (apiUrl && !op.oid && navigator.onLine === false) {
      fail(op, new ApiError('offline', 0));
      return Promise.resolve(false);
    }
    if (o.optimistic || op.oid) {
      try {
        applyAction(clone(state), action, payload, me(), op.tmp);
      } catch (err) {
        fail(op, err);
        return Promise.resolve(false);
      }
      op.optimistic = true;
    }
    if (o.button) setBusy(o.button, true);
    ops.push(op);
    if (op.oid) saveOutbox();
    if (op.optimistic) {
      rebuildView();
      render();
    }
    return new Promise((resolve) => {
      op.resolve = resolve;
      pump();
    });
  }

  // No answer, a server hiccup or an expired sign-in: worth trying again later.
  // Anything else (the change itself is refused) won't get better by waiting.
  const canWait = (err) => err.status === 0 || err.status === 401 || err.status === 429 || err.status >= 500;

  function dropOp(op) {
    const i = ops.indexOf(op);
    if (i >= 0) ops.splice(i, 1);
    if (op.oid) saveOutbox();
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    clearTimeout(retryTimer);
    let hold = '';
    let sentLater = 0;
    if (state && waitingOps().length) renderNotes();
    try {
      for (;;) {
        // Once kept changes have to wait, they all wait (an edit must follow its expense);
        // other changes still go, and say so if they can't.
        const op = ops.find((o) => !o.failed && !(hold && o.oid));
        if (!op) break;
        if (op.oid && navigator.onLine === false) {
          hold = 'offline';
          continue;
        }
        const before = landedIds();
        op.inflight = true;
        let res;
        try {
          res = await apiPost(op.action, op.oid ? Object.assign({}, op.payload, { op_id: op.oid }) : op.payload);
        } catch (err) {
          op.inflight = false;
          if (op.oid && canWait(err)) {
            hold = err.status === 401 ? 'auth' : 'net';
            continue;
          }
          if (op.action === 'undo' && op.oid && isConflict(err)) {
            // Already deleted, by someone else or an earlier try: that is what they wanted.
            dropOp(op);
            if (op.resolve) op.resolve(true);
            refresh();
            continue;
          }
          if (op.oid && op.waited) {
            // Nobody is looking at this change any more: keep it, with the reason, to fix or discard.
            op.failed = friendlyError(err, op);
            saveOutbox();
            if (isConflict(err)) refresh();
            haptic('error');
            continue;
          }
          dropOp(op);
          rebuildView();
          render();
          fail(op, err);
          if (op.resolve) op.resolve(false);
          continue;
        }
        op.inflight = false;
        dropOp(op);
        postSeq++;
        if (op.optimistic && !op.oid) adoptNewIds(op, before, res);
        loadError = null;
        hideBanner();
        setServer(res);
        if (op.waited) sentLater++;
        else succeed(op, res);
        if (op.resolve) op.resolve(true);
      }
    } finally {
      pumping = false;
    }
    holdWhy = hold;
    if (hold) keepWaiting(hold);
    else retryDelay = 0;
    if (sentLater && !hold) toast(sentLater === 1 ? 'Your waiting change was sent' : `Your ${sentLater} waiting changes were sent`);
    rebuildView();
    render();
  }

  // Changes that couldn't be sent: say once that they are safe on this phone, then keep trying.
  function keepWaiting(why) {
    const fresh = ops.filter((o) => o.oid && !o.failed && !o.waited);
    fresh.forEach((o) => {
      o.waited = true;
      if (o.opts.button) setBusy(o.opts.button, false);
      if (o.resolve) {
        o.resolve(true);
        o.resolve = null;
      }
    });
    if (fresh.some((o) => o.opts.success)) {
      haptic('success');
      toast(why === 'auth' ? (appOnly ? 'Saved on this phone. ' + LINK_GONE : 'Saved on this phone. Open SplitBot from your Telegram group once to send it.')
        : why === 'offline' ? "Saved on this phone. It's sent when you're back online."
          : "Saved on this phone. It's sent once the connection works.");
    }
    askBgSync();
    clearTimeout(retryTimer);
    if (why === 'auth') return;  // only a new sign-in helps; opening the app tries again
    retryDelay = Math.min(retryDelay ? retryDelay * 2 : 5000, 120000);
    retryTimer = setTimeout(() => { if (!document.hidden) pump(); }, retryDelay);
  }

  // Waiting changes the person chose to drop, or to open again in the editor.
  function discardOp(id) {
    const op = ops.find((o) => o.id === id);
    if (!op) return;
    dropOp(op);
    rebuildView();
    render();
    toast('Discarded');
  }
  let fixingOp = 0;
  function fixOp(id) {
    const op = ops.find((o) => o.id === id);
    if (!op || !state) return;
    const p = op.payload;
    const target = p.event_id ? state.expenses.find((e) => e.event_id === p.event_id) : null;
    const d = newDraft(target || null);
    const ids = memberIds();
    d.id = target ? target.event_id : '';
    d.desc = String(p.desc || (target && target.desc) || '');
    d.category = p.category || d.category;
    d.catAuto = false;
    d.currency = p.currency || baseCur();
    d.amount = toInput(Math.round(Number(p.amount) * 100));
    if (p.payer_id && ids.includes(String(p.payer_id))) d.payer = String(p.payer_id);
    if (p.shares_paise && typeof p.shares_paise === 'object') {
      d.mode = 'exact';
      d.values = {};
      d.included = Object.keys(p.shares_paise).filter((k) => ids.includes(k) && p.shares_paise[k] > 0);
      d.included.forEach((k) => { d.values[k] = toInput(p.shares_paise[k]); });
    } else if (Array.isArray(p.split_ids)) {
      d.mode = 'equal';
      d.included = p.split_ids.map(String).filter((k) => ids.includes(k));
    }
    openEditor(null, { draft: d, error: op.failed, fixOp: op.id });
  }

  // The row drawn for a pending change keeps its place once the server gives it a real id.
  function adoptNewIds(op, before, res) {
    const kind = op.action === 'confirm_payment' ? 'p' : 'e';
    const list = kind === 'p' ? res.payments || [] : res.expenses || [];
    const fresh = list.find((x) => !before.has(x.event_id));
    if (fresh && feedNodes.has(kind + ':' + op.tmp)) {
      const node = feedNodes.get(kind + ':' + op.tmp);
      feedNodes.delete(kind + ':' + op.tmp);
      feedNodes.set(kind + ':' + fresh.event_id, node);
    }
  }

  function succeed(op, res) {
    const o = op.opts;
    if (o.button) setBusy(o.button, false);
    if (o.haptic !== false) haptic('success');
    if (o.success) (o.toast ? toast(o.success) : announce(o.success));
    if (o.onSuccess) o.onSuccess(res);
  }

  function fail(op, err) {
    const o = op.opts;
    if (o.button) setBusy(o.button, false);
    haptic('error');
    const msg = friendlyError(err, op);
    if (isConflict(err) && apiUrl) refresh();
    if (o.onError) o.onError(msg, err);
    else toast(msg, 'error');
  }

  function setBusy(btn, on) {
    if (!btn) return;
    btn.disabled = on;
    if (on) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute('aria-busy');
  }

  // Stops a fast double tap from acting twice on the same thing.
  const tapTimes = {};
  function tapGuard(key) {
    const now = performance.now();
    if (tapTimes[key] && now - tapTimes[key] < 600) return false;
    tapTimes[key] = now;
    return true;
  }

  // ---------------------------------------------------------------- Home

  let firstRender = true;
  let lastNet = null;

  function showSkeleton() {
    $('app').setAttribute('aria-busy', 'true');
  }

  function render() {
    if (!state) return;
    if (state.deleted) return showDeleted();
    hideGate();
    const app = $('app');
    app.setAttribute('aria-busy', 'false');
    renderHero();
    renderSummary();
    renderNotes();
    renderFeed();
    // An Apps Script from before 4.6 sends no activity: the button stays hidden until it is updated.
    $('chip-activity').hidden = !Array.isArray(state.activity);
    $('composer').hidden = false;
    const mineNow = memberOf(me());
    $('left-banner').hidden = !(mineNow && mineNow.left);
    renderOpenLayers();
    if (firstRender && performance.mark) performance.mark('splitbot-first-render');
    firstRender = false;
  }

  function showDeleted() {
    const d = state.deleted || {};
    const go = { label: 'See your groups', run: () => openGroups() };
    showGate('This group was deleted', `${d.by_name || 'The group’s creator'} deleted ${state.settings.title ? '“' + state.settings.title + '”' : 'it'} with all its expenses.`,
      'Add SplitBot to the Telegram group again to start over.', apiUrl || isDemo ? go : null);
  }

  function renderHero() {
    const title = state.settings.title || 'Your group';
    document.title = title + ' · SplitBot';
    const h = $('group-title');
    if (h.textContent !== title) h.textContent = title;
    paintTile($('group-tile'), state.group_id || groupId, title, state.settings.photo || '');
    const members = state.members.filter((m) => !m.left);
    const shown = members.slice(0, 4).map((m) => avatar(m.id, 'xs')).join('');
    $('member-stack').innerHTML = shown + (members.length > 4 ? `<span class="av xs more" aria-hidden="true">+${members.length - 4}</span>` : '');
    $('member-count').textContent = members.length ? plural(members.length, 'person', 'people') : 'No members yet';
    $('mode-badge').hidden = !isDemo;
  }

  function renderSummary() {
    const el = $('summary');
    const mine = me();
    const t = state.totals[mine];
    const net = t ? Math.round(t.net) : 0;
    const plan = currentPlan();
    const lines = plan.filter((p) => p.from === mine || p.to === mine);
    let head;
    if (!state.expenses.length && !state.payments.length) {
      head = '<p class="sum-kicker">Nothing yet</p><p class="sum-head">No expenses yet</p>';
    } else if (net >= DUST_PAISE) {
      head = '<p class="sum-kicker">Overall, you are owed</p><p class="sum-head pos" id="sum-amt"></p>';
    } else if (net <= -DUST_PAISE) {
      head = '<p class="sum-kicker">Overall, you owe</p><p class="sum-head neg" id="sum-amt"></p>';
    } else {
      head = '<p class="sum-kicker">Overall</p><p class="sum-head">All settled up</p>';
    }
    const others = plan.length - lines.length;
    const sub = !lines.length && others > 0 ? `<p class="sum-line">${plural(others, 'payment')} left between others</p>` : '';
    el.innerHTML = head + sub;
    const amt = $('sum-amt');
    if (amt) tweenMoney(amt, firstRender ? null : lastNet == null ? null : Math.abs(lastNet), Math.abs(net), (v) => fmt(v));
    lastNet = net;
    const row = $('people-row');
    // One plain row per person, like Splitwise: "Priya owes you ₹3,600" / "You owe Rahul ₹800".
    const rows = lines.map((p) => {
      const owesMe = p.to === mine;
      const who = owesMe ? p.from : p.to;
      return `<button type="button" class="p-row" data-open="settle">${avatar(who, 'sm')}
        <span class="p-text"><span class="p-name">${esc(nameOf(who))}</span><span class="p-what">${owesMe ? 'owes you' : 'you owe them'}</span></span>
        <span class="p-amt ${owesMe ? 'pos' : 'neg'}">${fmtR(p.amount)}</span>
      </button>`;
    }).join('');
    const html = rows ? rows + (others > 0 ? `<button type="button" class="p-row p-all" data-open="balances"><span>See everyone's balances</span><svg class="ic sm" aria-hidden="true"><use href="#i-chev"/></svg></button>` : '') : '';
    if (row._html !== html) { row.innerHTML = html; row._html = html; }
    row.hidden = !html;
  }

  function opLabel(o) {
    const p = o.payload || {};
    if (o.action === 'confirm_payment') return `${rawName(p.from_id)} → ${rawName(p.to_id)} ${fmt(Math.round(Number(p.amount) * 100))}`;
    if (o.action === 'undo') {
      const it = state.expenses.find((e) => e.event_id === p.event_id);
      return it ? `Deleting “${it.desc}”` : 'A delete';
    }
    return `“${p.desc || 'Expense'}”`;
  }
  function outboxNotes() {
    const out = ops.filter((o) => o.failed).map((o) => {
      const fixable = o.action === 'add_expense' || o.action === 'edit_expense';
      return `<div class="bill-banner note-fail" role="group" aria-label="Not saved">
        <svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg>
        <span class="grow"><span class="t">${esc(opLabel(o))} wasn't saved</span><span class="s">${esc(o.failed)}</span>
        <span class="note-actions">${fixable ? `<button type="button" class="btn sm tonal" data-op-fix="${o.id}">Fix</button>` : ''}<button type="button" class="btn sm" data-op-drop="${o.id}">Discard</button></span></span></div>`;
    });
    const waiting = waitingOps().length;
    if (waiting) {
      const sub = holdWhy === 'auth' ? (appOnly ? LINK_GONE : 'Open SplitBot from your Telegram group once to send ' + (waiting === 1 ? 'it' : 'them'))
        : navigator.onLine === false ? `${waiting === 1 ? "It's" : "They're"} sent when you're back online`
          : pumping ? 'Sending…' : 'Sent once the connection works · Tap to try now';
      out.push(`<button type="button" class="bill-banner note-wait" data-sync-now>
        <svg class="ic" aria-hidden="true"><use href="#i-clock"/></svg>
        <span class="grow"><span class="t">${plural(waiting, 'change')} on this phone, not sent yet</span><span class="s">${esc(sub)}</span></span></button>`);
    }
    return out;
  }

  function renderNotes() {
    const box = $('bill-banners');
    const parts = outboxNotes().concat(state.bills.filter((b) => !b.finalized_event_id).map((b) => {
      const open = (b.items || []).filter((it) => !(it.claimed_by || []).length).length;
      return `<button type="button" class="bill-banner" data-bill="${esc(b.bill_id)}">
        <svg class="ic" aria-hidden="true"><use href="#i-receipt"/></svg>
        <span class="grow"><span class="t">${esc(b.merchant)} bill</span><span class="s">Tap what you had${open ? ' · ' + plural(open, 'item') + ' unclaimed' : ''}</span></span>
        <svg class="ic row-chev" aria-hidden="true"><use href="#i-chev"/></svg></button>`;
    }));
    const inGroup = everyoneIds();
    if (inGroup.length === 1) {
      const only = isMemberMe() ? 'you' : rawName(inGroup[0]);
      parts.push(`<button type="button" class="bill-banner" data-open="settings">
        <svg class="ic" aria-hidden="true"><use href="#i-user-plus"/></svg>
        <span class="grow"><span class="t">Only ${esc(only)} here so far</span><span class="s">People appear when they message the group, or add them yourself</span></span>
        <svg class="ic row-chev" aria-hidden="true"><use href="#i-chev"/></svg></button>`);
    }
    if (installTip()) {
      parts.push(`<div class="note-pair"><button type="button" class="bill-banner" data-install>
        <img class="note-app" src="icons/icon-192.png" alt="" width="32" height="32">
        <span class="grow"><span class="t">Add SplitBot to your home screen</span><span class="s">It opens with no internet, so you can add expenses anywhere</span></span>
        <svg class="ic row-chev" aria-hidden="true"><use href="#i-chev"/></svg></button>
        <button type="button" class="icon-btn note-x" data-install-hide aria-label="Hide this tip"><svg class="ic sm" aria-hidden="true"><use href="#i-close"/></svg></button></div>`);
    }
    const html = parts.join('');
    if (box._html !== html) {
      box.innerHTML = html;
      box._html = html;
    }
  }

  // ---- Activity feed (keyed: rows are reused, so refreshes never flash or lose scroll)

  const feedNodes = new Map();   // key -> { li, html }
  const monthNodes = new Map();  // yyyy-mm -> { sec, ul, h }
  let feedLimit = 80;
  let searchQuery = '';

  function feedItems() {
    const items = [];
    state.expenses.forEach((e) => items.push({ k: 'e:' + e.event_id, t: tsOf(e.ts), e }));
    state.payments.forEach((p) => items.push({ k: 'p:' + p.event_id, t: tsOf(p.ts), p }));
    return items.sort((a, b) => b.t - a.t);
  }
  // Rows with a change on its way: 'saving' while it is being sent, 'waiting' while it is kept
  // on this phone for later. Kept rows stay tappable: edits and deletes queue up behind them.
  let pendingRows = new Map();
  const rowState = (id) => pendingRows.get(id) || (String(id).startsWith('tmp') ? 'saving' : '');
  const SAVING_HTML = '<span class="spinner" aria-hidden="true"></span><span class="visually-hidden">Saving: </span>';
  const WAITING_HTML = '<span class="row-wait"><svg class="ic" aria-hidden="true"><use href="#i-clock"/></svg>Not sent yet</span>';

  function matches(it, q) {
    if (it.e) {
      const e = it.e;
      return (e.desc + ' ' + catLabel(e.category) + ' ' + rawName(e.payer_id) + ' ' + toInput(e.amount_paise)).toLowerCase().includes(q);
    }
    const p = it.p;
    return ('payment ' + rawName(p.from_id) + ' ' + rawName(p.to_id) + ' ' + toInput(p.amount_paise)).toLowerCase().includes(q);
  }

  function rowHTML(it) {
    const d = new Date(it.t || Date.now());
    const date = `<span class="date-block" aria-hidden="true"><span class="mon">${esc(monFmt.format(d))}</span><span class="day">${d.getDate()}</span></span>`;
    const mine = me();
    if (it.e) {
      const e = it.e;
      const pending = rowState(e.event_id);
      const foreign = e.orig_currency && e.orig_currency !== baseCur();
      const paidAmt = foreign ? fmt(e.orig_amount_paise, e.orig_currency) : fmt(e.amount_paise);
      const who = e.from_kitty ? 'Group fund' : shortName(e.payer_id);
      const paid = `${esc(who)} paid ${paidAmt}`;
      const sub = pending === 'waiting' ? WAITING_HTML + ' · ' + paid : pending ? SAVING_HTML + paid : paid;
      const myShare = (e.shares && e.shares[mine]) || 0;
      const payer = e.from_kitty ? '' : e.payer_id;
      let effect;
      if (payer === mine && e.amount_paise - myShare > 0) effect = `<span class="effect pos"><span class="lbl">you lent</span><span class="amt">${fmt(e.amount_paise - myShare)}</span></span>`;
      else if (payer !== mine && myShare > 0) effect = `<span class="effect neg"><span class="lbl">you borrowed</span><span class="amt">${fmt(myShare)}</span></span>`;
      else if (payer === mine) effect = '<span class="effect none"><span class="lbl">just you</span></span>';
      else effect = '<span class="effect none"><span class="lbl">not involved</span></span>';
      return `<button type="button" class="feed-row" data-key="${esc(it.k)}"${pending && !e.event_id.startsWith('op_') ? ' aria-disabled="true"' : ''}>${date}${catTile(e.category)}<span class="row-text"><span class="row-title">${esc(e.desc)}</span><span class="row-sub">${sub}</span></span>${effect}</button>`;
    }
    const p = it.p;
    const pending = rowState(p.event_id);
    // When you are in it the amount sits on the right; otherwise it belongs in the title.
    const mineToo = p.from_id === mine || p.to_id === mine;
    const title = `${esc(nameOf(p.from_id))} paid ${esc(nameOf(p.to_id, false))}${mineToo ? '' : ' ' + fmt(p.amount_paise)}`;
    const sub = pending === 'waiting' ? WAITING_HTML : pending ? SAVING_HTML + 'Payment'
      : p.status === 'confirmed' ? 'Payment' : `Waiting for ${esc(nameOf(p.to_id))} to confirm`;
    let effect = '<span class="effect none"><span class="lbl">payment</span></span>';
    if (p.from_id === mine) effect = `<span class="effect none"><span class="lbl">you paid</span><span class="amt">${fmt(p.amount_paise)}</span></span>`;
    else if (p.to_id === mine) effect = `<span class="effect none"><span class="lbl">you received</span><span class="amt">${fmt(p.amount_paise)}</span></span>`;
    return `<button type="button" class="feed-row payment${p.status === 'confirmed' ? '' : ' unconfirmed'}" data-key="${esc(it.k)}"${pending && !p.event_id.startsWith('op_') ? ' aria-disabled="true"' : ''}>${date}${catTile('payment').replace('cat-general', 'cat-payment').replace('#i-receipt', '#i-swap')}<span class="row-text"><span class="row-title">${title}</span><span class="row-sub">${sub}</span></span>${effect}</button>`;
  }

  function syncChildren(parent, nodes) {
    for (let i = 0; i < nodes.length; i++) {
      if (parent.children[i] !== nodes[i]) parent.insertBefore(nodes[i], parent.children[i] || null);
    }
    while (parent.children.length > nodes.length) parent.lastElementChild.remove();
  }

  function renderFeed() {
    const feed = $('feed');
    const have = landedIds();
    pendingRows = new Map();
    ops.forEach((o) => {
      if (o.failed || (o.oid && makesRow(o) && have.has(o.tmp))) return;
      const id = makesRow(o) ? o.tmp : o.action === 'edit_expense' ? o.payload.event_id : '';
      if (id) pendingRows.set(id, o.waited && !o.inflight ? 'waiting' : 'saving');
    });
    const all = feedItems();
    const q = searchQuery.trim().toLowerCase();
    const items = q ? all.filter((it) => matches(it, q)) : all;
    if (!all.length || !items.length) {
      feedNodes.clear();
      monthNodes.clear();
      feed.innerHTML = !all.length ? emptyFeedHTML() : `<div class="feed-empty"><span class="big-ic"><svg class="ic"><use href="#i-search"/></svg></span><strong>No matches</strong><span>Nothing matches “${esc(searchQuery.trim())}”.</span></div>`;
      return;
    }
    if (feed.querySelector('.sk-row, .feed-empty')) feed.innerHTML = '';
    const shown = items.slice(0, feedLimit);
    const sections = [];
    let cur = null;
    const seen = new Set();
    shown.forEach((it) => {
      const d = new Date(it.t || Date.now());
      const mk = d.getFullYear() + '-' + d.getMonth();
      if (!cur || cur.mk !== mk) {
        let m = monthNodes.get(mk);
        if (!m) {
          const sec = document.createElement('section');
          sec.className = 'feed-sec';
          const h = document.createElement('h2');
          h.className = 'feed-month';
          const ul = document.createElement('ul');
          ul.className = 'feed-list';
          sec.append(h, ul);
          m = { sec, ul, h };
          monthNodes.set(mk, m);
        }
        const label = monthFmt.format(d);
        if (m.h.textContent !== label) m.h.textContent = label;
        cur = { mk, m, lis: [] };
        sections.push(cur);
      }
      let node = feedNodes.get(it.k);
      const html = rowHTML(it);
      if (!node) {
        const li = document.createElement('li');
        node = { li, html: '' };
        feedNodes.set(it.k, node);
        if (!firstRender && !motionOff()) {
          li.classList.add('enter');
          li.addEventListener('animationend', () => li.classList.remove('enter'), { once: true });
        }
      }
      if (node.html !== html) {
        node.li.innerHTML = html;
        node.html = html;
      }
      seen.add(it.k);
      cur.lis.push(node.li);
    });
    feedNodes.forEach((_, k) => { if (!seen.has(k)) feedNodes.delete(k); });
    const usedMonths = new Set(sections.map((s) => s.mk));
    monthNodes.forEach((_, k) => { if (!usedMonths.has(k)) monthNodes.delete(k); });
    sections.forEach((s) => syncChildren(s.m.ul, s.lis));
    const blocks = sections.map((s) => s.m.sec);
    if (items.length > feedLimit) {
      let more = $('feed-more');
      if (!more) {
        more = document.createElement('button');
        more.type = 'button';
        more.id = 'feed-more';
        more.className = 'btn tonal more-btn';
      }
      more.textContent = `Show ${Math.min(80, items.length - feedLimit)} earlier`;
      blocks.push(more);
    }
    syncChildren(feed, blocks);
  }

  function emptyFeedHTML() {
    const noMembers = !state.members.length;
    return `<div class="feed-empty">
      <span class="big-ic"><svg class="ic"><use href="#i-receipt"/></svg></span>
      <strong>${noMembers ? 'Nobody has joined yet' : 'No expenses yet'}</strong>
      <span>${noMembers
        ? 'People join when they send a message in the group. You can also add someone who isn’t on Telegram.'
        : 'Add the first one here, or tell the bot in the group chat, like “@bot dinner 2400 I paid”.'}</span>
      <button type="button" class="btn primary" data-open="${noMembers ? 'settings' : 'add'}">${noMembers ? 'Add people' : 'Add the first expense'}</button>
    </div>`;
  }

  // ---------------------------------------------------------------- Layer rendering hub

  function renderOpenLayers() {
    layers.forEach((L) => {
      const id = L.el.id;
      if (id === 'sheet-detail') renderDetail();
      else if (id === 'sheet-settle') renderSettle();
      else if (id === 'sheet-balances') renderBalances();
      else if (id === 'sheet-totals') renderTotals();
      else if (id === 'sheet-activity') renderActivity();
      else if (id === 'sheet-groups') renderGroups();
      else if (id === 'sheet-settings') renderSettings();
      else if (id === 'sheet-member') renderMember();
      else if (id === 'sheet-bill') renderBill();
    });
  }

  function clearSheetError(id) {
    const el = $(id);
    if (el) el.hidden = true;
  }
  function sheetError(id, msg) {
    const el = $(id);
    el.textContent = msg;
    el.hidden = false;
  }

  // ---------------------------------------------------------------- Detail

  let detailKey = '';
  function findItem(key) {
    if (!state || !key) return null;
    const id = key.slice(2);
    return key[0] === 'e' ? state.expenses.find((e) => e.event_id === id) : state.payments.find((p) => p.event_id === id);
  }
  function openDetail(key) {
    if (!findItem(key)) return;
    detailKey = key;
    $('detail-confirm').hidden = true;
    $('detail-delete').hidden = false;
    clearSheetError('detail-error');
    renderDetail();
    openLayer($('sheet-detail'));
  }
  function renderDetail() {
    const it = findItem(detailKey);
    if (!it) {
      if (isOpen($('sheet-detail'))) {
        closeLayer($('sheet-detail'));
        if ($('toast').hidden) toast('Someone deleted this, so it is no longer in the list.');
      }
      return;
    }
    const isExp = detailKey[0] === 'e';
    const mine = me();
    const body = [];
    if (isExp) {
      const e = it;
      const foreign = e.orig_currency && e.orig_currency !== baseCur();
      $('detail-icon').className = 'cat-tile big cat-' + catOf(e.category);
      $('detail-icon').innerHTML = `<svg class="ic"><use href="#${CATS[catOf(e.category)].icon}"/></svg>`;
      $('detail-title').textContent = e.desc;
      $('detail-amount').textContent = foreign ? fmt(e.orig_amount_paise, e.orig_currency) : fmt(e.amount_paise);
      const when = longDate.format(new Date(tsOf(e.ts) || Date.now()));
      const by = e.actor_id && memberOf(e.actor_id) ? ' by ' + nameOf(e.actor_id, false) : '';
      $('detail-meta').textContent = (foreign ? `≈ ${fmt(e.amount_paise)} at ${Number(e.fx_rate || 0).toFixed(2)} · ` : '') +
        `Added${by} on ${when}${SOURCE_LABEL[e.source] ? ' from ' + SOURCE_LABEL[e.source] : ''} · ${catLabel(e.category)}`;
      const payerId = e.from_kitty ? '' : e.payer_id;
      body.push(`<div class="detail-section"><p class="hint">Paid by</p><div class="person-line">${e.from_kitty ? FUND_AV : avatar(payerId, 'sm')}<span class="t"><strong>${esc(e.from_kitty ? 'The group fund' : nameOf(payerId))}</strong> paid ${fmt(e.amount_paise)}</span></div></div>`);
      const ids = Object.keys(e.shares || {}).filter((id) => e.shares[id] > 0);
      const amounts = ids.map((id) => e.shares[id]);
      const even = amounts.length && Math.max.apply(null, amounts) - Math.min.apply(null, amounts) <= 1;
      body.push(`<div class="detail-section"><p class="hint">${even ? 'Split equally between ' + plural(ids.length, 'person', 'people') : 'Split by amount between ' + plural(ids.length, 'person', 'people')}</p>` +
        ids.map((id) => `<div class="person-line">${avatar(id, 'sm')}<span class="t">${id === payerId
          ? `<strong>${esc(nameOf(id))}</strong> ${id === mine ? 'paid, and your' : 'paid, and their'} share is ${fmt(e.shares[id])}`
          : `<strong>${esc(nameOf(id))}</strong> ${id === mine ? 'owe' : 'owes'} ${fmt(e.shares[id])}`}</span></div>`).join('') + '</div>');
      if (ids.indexOf(mine) === -1 && payerId !== mine) body.push('<p class="hint detail-note">You are not part of this expense.</p>');
      $('detail-edit').hidden = false;
      $('detail-delete-label').textContent = 'Delete expense';
      $('detail-confirm-text').textContent = `Delete “${e.desc}”? It is removed for everyone in the group.`;
    } else {
      const p = it;
      $('detail-icon').className = 'cat-tile big cat-payment';
      $('detail-icon').innerHTML = '<svg class="ic"><use href="#i-swap"/></svg>';
      $('detail-title').textContent = `${nameOf(p.from_id)} paid ${nameOf(p.to_id, false)}`;
      $('detail-amount').textContent = fmt(p.amount_paise);
      $('detail-meta').textContent = `${longDate.format(new Date(tsOf(p.ts) || Date.now()))} · ` +
        (p.status === 'confirmed' ? `Confirmed${p.confirmed_by && memberOf(p.confirmed_by) ? ' by ' + nameOf(p.confirmed_by, false) : ''}` : `Waiting for ${nameOf(p.to_id, false)} to confirm`);
      body.push(`<div class="detail-section"><div class="person-line">${avatar(p.from_id, 'sm')}<span class="t"><strong>${esc(nameOf(p.from_id))}</strong> sent ${fmt(p.amount_paise)}</span></div><div class="person-line">${avatar(p.to_id, 'sm')}<span class="t"><strong>${esc(nameOf(p.to_id))}</strong> received it</span></div></div>`);
      $('detail-edit').hidden = true;
      $('detail-delete-label').textContent = 'Delete payment';
      $('detail-confirm-text').textContent = `Delete this ${fmt(p.amount_paise)} payment? The debt comes back for everyone.`;
    }
    const html = body.join('');
    const db = $('detail-body');
    if (db._html !== html) {
      db.innerHTML = html;
      db._html = html;
    }
  }

  function deleteFromDetail() {
    const it = findItem(detailKey);
    if (!it || !tapGuard('del' + detailKey)) return;
    const isExp = detailKey[0] === 'e';
    const label = isExp ? it.desc : 'Payment';
    haptic('medium');
    closeLayer($('sheet-detail'));
    mutate('undo', { event_id: it.event_id }, {
      optimistic: true,
      success: isExp ? `Deleted “${label}”` : 'Payment deleted',
      toast: true
    });
  }

  // ---------------------------------------------------------------- Add / edit expense

  let draft = null;
  let draftTried = false;

  function memberIds() {
    return state.members.map((m) => m.id);
  }

  // Everyone still in the chat: people who left keep their balance but aren't split with.
  function everyoneIds() {
    return state.members.filter((m) => !m.left).map((m) => m.id);
  }

  // Who to show in a picker: everyone still in the group, plus anyone this expense already
  // names (a removed person stays on the old expenses they were part of).
  function pickable(keep) {
    return state.members.filter((m) => !m.left || (keep || []).indexOf(m.id) !== -1);
  }

  function newDraft(ex) {
    const ids = memberIds();
    const mine = me();
    if (!ex) {
      return {
        id: '', desc: '', category: 'general', catAuto: true, currency: baseCur(), amount: '',
        payer: isMemberMe() ? mine : everyoneIds()[0] || '', fromKitty: false, mode: 'equal',
        included: everyoneIds(), values: {}
      };
    }
    const cur = ex.orig_currency || baseCur();
    const amountPaise = cur === baseCur() ? ex.amount_paise : ex.orig_amount_paise;
    const shareIds = Object.keys(ex.shares || {}).filter((id) => ex.shares[id] > 0);
    const amounts = shareIds.map((id) => ex.shares[id]);
    const even = amounts.length && Math.max.apply(null, amounts) - Math.min.apply(null, amounts) <= 1;
    let mode = 'equal';
    const values = {};
    if (!even && cur === baseCur()) {
      mode = 'exact';
      shareIds.forEach((id) => { values[id] = toInput(ex.shares[id]); });
      if (ex.split_mode === 'percent') {
        const pct = {};
        let sum = 0;
        shareIds.forEach((id) => { pct[id] = Math.round((ex.shares[id] * 10000) / ex.amount_paise) / 100; sum += pct[id]; });
        if (Math.abs(sum - 100) < 0.001) {
          mode = 'percent';
          shareIds.forEach((id) => { values[id] = String(pct[id]); });
        }
      }
    }
    return {
      id: ex.event_id, desc: ex.desc, category: ex.category || 'general', catAuto: false, currency: cur,
      amount: toInput(amountPaise), payer: ex.payer_id, fromKitty: Boolean(ex.from_kitty), mode,
      included: shareIds.length ? shareIds : everyoneIds(), values, keep: shareIds.concat([ex.payer_id])
    };
  }

  // Parses what people type for money: "1,250.50", "₹ 80", "12." → paise, or an error.
  function parseMoney(str) {
    const s = String(str == null ? '' : str).replace(/[\s,₹]/g, '');
    if (!s) return { empty: true, error: 'Enter an amount' };
    if (!/^\d*\.?\d*$/.test(s) || s === '.') return { error: 'Amounts can only use numbers, like 249.50' };
    if (/\.\d{3,}$/.test(s)) return { error: 'Use at most 2 decimal places' };
    const paise = Math.round(parseFloat(s) * 100);
    if (!(paise > 0)) return { zero: true, error: 'The amount must be more than zero' };
    if (paise > 1e12) return { error: 'That amount is too large' };
    return { paise };
  }
  function parseNumber(str) {
    const s = String(str == null ? '' : str).replace(/[\s,%]/g, '');
    if (!s) return 0;
    if (!/^\d*\.?\d*$/.test(s) || s === '.') return NaN;
    return parseFloat(s);
  }

  // Works out shares for the current draft: { shares, perHead, error, status }.
  function splitResult(d) {
    const amt = parseMoney(d.amount);
    const foreign = d.currency !== baseCur();
    const base = amt.paise ? (foreign ? Math.round(amt.paise * (baseCur() === 'INR' ? FX_INR[d.currency] || 1 : 1)) : amt.paise) : 0;
    const ids = memberIds();
    if (!ids.length) return { error: 'Add people to the group first (Group settings, Members).' };
    if (d.mode === 'equal' || foreign) {
      const inc = ids.filter((id) => d.included.indexOf(id) !== -1);
      if (!inc.length) return { error: 'Pick at least one person to split with', status: 'Pick at least one person' };
      return { ids: inc, shares: base ? splitEqual(base, inc) : null, perHead: base ? base / inc.length : 0, base };
    }
    if (!base) return { error: amt.error, needAmount: true };
    if (d.mode === 'exact') {
      const shares = {};
      let sum = 0;
      for (const id of ids) {
        const raw = d.values[id];
        if (raw == null || String(raw).trim() === '') continue;
        const v = parseMoney(raw);
        if (v.zero) continue;
        if (v.error) return { error: `Check the amount for ${nameOf(id)}: ${v.error.toLowerCase()}`, status: 'Check the amounts' };
        shares[id] = v.paise;
        sum += v.paise;
      }
      if (!Object.keys(shares).length) return { error: 'Enter how much each person owes', status: `${fmt(base)} left`, sum, base };
      if (sum !== base) {
        const diff = base - sum;
        return { error: `The amounts add up to ${fmt(sum)}, not ${fmt(base)}`, status: diff > 0 ? `${fmt(diff)} left` : `${fmt(-diff)} too much`, sum, base };
      }
      return { shares, sum, base, status: 'All assigned' };
    }
    if (d.mode === 'percent') {
      const w = {};
      let sum = 0;
      for (const id of ids) {
        const v = parseNumber(d.values[id]);
        if (isNaN(v)) return { error: `Check the percentage for ${nameOf(id)}`, status: 'Check the percentages' };
        if (v > 0) { w[id] = v; sum += v; }
      }
      sum = Math.round(sum * 100) / 100;
      if (Math.abs(sum - 100) > 0.001) {
        return { error: `The percentages add up to ${sum}%, not 100%`, status: sum < 100 ? `${Math.round((100 - sum) * 100) / 100}% left` : `${Math.round((sum - 100) * 100) / 100}% too much`, sum, base };
      }
      return { shares: splitWeighted(base, w), sum, base, status: '100% assigned' };
    }
    const w = {};
    let total = 0;
    for (const id of ids) {
      const v = parseNumber(d.values[id]);
      if (isNaN(v)) return { error: `Check the shares for ${nameOf(id)}`, status: 'Check the shares' };
      if (v > 0) { w[id] = v; total += v; }
    }
    if (!total) return { error: 'Give at least one person a share', status: '0 shares', sum: 0, base };
    return { shares: splitWeighted(base, w), sum: total, base, status: plural(Math.round(total * 100) / 100, 'share') };
  }

  function openEditor(ex, o) {
    o = o || {};
    if (!state) return;
    draft = o.draft || newDraft(ex);
    draftTried = Boolean(o.error);
    fixingOp = o.fixOp || 0;
    $('exp-title').textContent = draft.id ? 'Edit expense' : 'Add expense';
    $('exp-save').textContent = 'Save';
    $('exp-desc').value = draft.desc;
    $('exp-amount').value = draft.amount;
    fillCurrencies();
    $('exp-currency').value = draft.currency;
    const err = $('exp-form-error');
    err.hidden = !o.error;
    err.textContent = o.error || '';
    paintEditor();
    openLayer($('sheet-expense'));
    if (!draft.id && !o.draft) {
      try { $('exp-desc').focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    } else if (o.draft && !o.error && !draft.id) {
      try { $(draft.amount ? 'exp-desc' : 'exp-amount').focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
  }

  function fillCurrencies() {
    const sel = $('exp-currency');
    const base = baseCur();
    if (sel._base === base) return;
    const symbols = { INR: '₹', USD: '$', EUR: '€', GBP: '£', THB: '฿', AED: 'AED' };
    const codes = [base].concat(Object.keys(FX_INR).filter((c) => c !== base));
    sel.innerHTML = codes.map((c) => `<option value="${c}">${symbols[c] && symbols[c] !== c ? symbols[c] + ' ' : ''}${c}</option>`).join('');
    sel._base = base;
  }

  function paintEditor() {
    const d = draft;
    const ids = memberIds();
    const mine = me();
    const withLabel = $('exp-with-label');
    withLabel.innerHTML = isMemberMe() ? 'With <strong>you</strong> and:' : 'Split between:';
    const others = d.included.filter((id) => id !== mine);
    const everyone = everyoneIds();
    const all = everyone.length && everyone.every((id) => d.included.indexOf(id) !== -1);
    $('exp-with').textContent = d.mode !== 'equal' ? 'Custom split' : all ? `All of ${state.settings.title || 'the group'}` :
      others.length ? listNames(others.slice(0, 3).map((id) => rawName(id))) + (others.length > 3 ? ` +${others.length - 3}` : '') : 'Just you';
    const cat = $('exp-cat-btn');
    cat.className = 'cat-tile big cat-' + catOf(d.category);
    cat.innerHTML = `<svg class="ic"><use href="#${CATS[catOf(d.category)].icon}"/></svg>`;
    cat.setAttribute('aria-label', 'Category: ' + catLabel(d.category) + '. Change');
    const payerBtn = $('exp-payer-btn');
    payerBtn.textContent = d.fromKitty ? 'the group fund' : d.payer === mine ? 'you' : rawName(d.payer) || 'someone';
    payerBtn.disabled = ids.length === 0;
    $('exp-split-btn').textContent = d.mode === 'equal' || d.currency !== baseCur() ? 'equally' : d.mode === 'exact' ? 'by exact amounts' : d.mode === 'percent' ? 'by percentages' : 'by shares';
    const r = splitResult(d);
    const sum = $('exp-split-summary');
    sum.classList.remove('split-bad');
    if (!ids.length) {
      sum.textContent = 'Nobody is in this group yet. Add people in Group settings first.';
    } else if (ids.length === 1) {
      sum.textContent = 'Only one person is in this group so far, so they cover it all.';
    } else if (r.error && !r.needAmount && (draftTried || d.mode !== 'equal')) {
      sum.textContent = r.error;
      sum.classList.add('split-bad');
    } else if (d.mode === 'equal' || d.currency !== baseCur()) {
      sum.textContent = r.perHead ? `${fmt(Math.round(r.perHead))}/person · ${plural(r.ids.length, 'person', 'people')}` : r.ids ? `Split between ${plural(r.ids.length, 'person', 'people')}` : '';
    } else {
      sum.textContent = r.shares ? `${d.mode === 'exact' ? 'Exact amounts' : d.mode === 'percent' ? 'Percentages' : 'Shares'} for ${plural(Object.keys(r.shares).length, 'person', 'people')}` : '';
    }
    syncChrome();
  }

  function validateDraft() {
    const d = draft;
    d.desc = $('exp-desc').value;
    d.amount = $('exp-amount').value;
    if (!d.desc.trim()) return { error: 'Add a description, like “Dinner”', field: 'exp-desc' };
    const amt = parseMoney(d.amount);
    if (amt.error) return { error: amt.error, field: 'exp-amount' };
    if (!memberIds().length) return { error: 'Add people to the group first (Group settings, Members).' };
    if (!d.fromKitty && !memberOf(d.payer)) return { error: 'Choose who paid', field: 'exp-payer-btn' };
    const r = splitResult(d);
    if (r.error) return { error: r.error, field: 'exp-split-btn' };
    return { amt, r };
  }

  function markInvalid(field) {
    ['exp-desc', 'exp-amount'].forEach((id) => $(id).setAttribute('aria-invalid', String(id === field)));
  }

  function saveExpense() {
    if (!draft) return;
    draftTried = true;
    const v = validateDraft();
    const err = $('exp-form-error');
    if (v.error) {
      err.textContent = v.error;
      err.hidden = false;
      markInvalid(v.field);
      haptic('error');
      paintEditor();
      if (v.field && $(v.field)) $(v.field).focus();
      return;
    }
    err.hidden = true;
    markInvalid('');
    const d = draft;
    const id = d.id;
    const payload = { desc: d.desc.trim(), category: d.category, amount: v.amt.paise / 100, currency: d.currency };
    payload.from_kitty = d.fromKitty;
    if (!d.fromKitty) payload.payer_id = d.payer;
    if (d.mode === 'equal' || d.currency !== baseCur()) payload.split_ids = v.r.ids;
    else {
      payload.shares_paise = v.r.shares;
      payload.split_mode = d.mode;
    }
    if (id) payload.event_id = id;
    const saved = clone(Object.assign({}, d, { included: d.included.slice() }));
    haptic('light');
    closeLayer($('sheet-expense'));
    if (!id && window.scrollY > 200) window.scrollTo({ top: 0, behavior: motionOff() ? 'auto' : 'smooth' });
    const fixing = ops.find((o) => o.id === fixingOp);
    fixingOp = 0;
    mutate(id ? 'edit_expense' : 'add_expense', payload, {
      optimistic: true,
      success: id ? 'Expense updated' : `Added “${payload.desc}”`,
      onError: (msg, e) => {
        if (isConflict(e) && id) return toast(msg, 'error');
        // Bring the form back exactly as it was, with the reason, so nothing typed is lost.
        openEditor(null, { draft: saved, error: msg });
      }
    });
    // A fixed copy of a change that wasn't saved replaces it.
    if (fixing && ops.some((o) => o.payload === payload)) {
      dropOp(fixing);
      rebuildView();
      render();
    }
  }

  // ---- Payer, category and split pickers

  function openPayer() {
    if (!draft) return;
    const mine = me();
    const k = state.kitty || {};
    // The group fund is offered once someone has put money in (or this expense already uses it).
    const fund = k.total_in_paise > 0 || draft.fromKitty
      ? `<button type="button" class="list-row tap pick-row" role="radio" aria-checked="${draft.fromKitty}" data-payer="${FUND_ID}">
      ${FUND_AV}<span class="row-main"><span class="row-title">Group fund</span><span class="row-sub">${fmt(k.balance_paise || 0)} left${k.holder_id ? ' · ' + esc(nameOf(k.holder_id, false)) + ' holds it' : ''}</span></span>
      <svg class="ic pick-check" aria-hidden="true"><use href="#i-check"/></svg></button>` : '';
    $('payer-list').innerHTML = pickable((draft.keep || []).concat([draft.payer])).map((m) => `<button type="button" class="list-row tap pick-row" role="radio" aria-checked="${!draft.fromKitty && m.id === draft.payer}" data-payer="${esc(m.id)}">
      ${avatar(m.id, 'sm')}<span class="row-main"><span class="row-title">${esc(m.id === mine ? m.name + ' (you)' : m.name)}</span></span>
      <svg class="ic pick-check" aria-hidden="true"><use href="#i-check"/></svg></button>`).join('') + fund;
    openLayer($('sheet-payer'));
  }

  function openCategory() {
    if (!draft) return;
    $('cat-grid').innerHTML = Object.keys(CATS).map((c) => `<button type="button" class="cat-pick" data-cat="${c}" aria-pressed="${c === catOf(draft.category)}">${catTile(c)}<span>${CATS[c].label}</span></button>`).join('');
    openLayer($('sheet-category'));
  }

  function openSplit() {
    if (!draft) return;
    draft.desc = $('exp-desc').value;
    draft.amount = $('exp-amount').value;
    if (draft.currency !== baseCur()) draft.mode = 'equal';
    paintSplit(true);
    openLayer($('sheet-split'));
  }

  function paintSplit(rebuild) {
    const d = draft;
    const foreign = d.currency !== baseCur();
    document.querySelectorAll('#sheet-split [role="tab"]').forEach((tab) => {
      const on = tab.dataset.mode === d.mode;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      tab.disabled = foreign && tab.dataset.mode !== 'equal';
    });
    const amt = parseMoney(d.amount);
    $('split-hint').textContent = foreign
      ? `Exact amounts, percentages and shares need the amount in ${baseCur()}. This one is in ${d.currency}, so it is split equally.`
      : d.mode === 'equal' ? 'Tick everyone who shares this.'
      : d.mode === 'exact' ? (amt.paise ? `Enter what each person owes. Total ${fmt(amt.paise)}.` : 'Enter the total amount first.')
      : d.mode === 'percent' ? 'Enter each person’s percentage. It must add up to 100%.'
      : 'Give people shares, like 2 for a couple and 1 for everyone else.';
    const list = $('split-list');
    if (rebuild) {
      list.innerHTML = pickable((d.keep || []).concat(d.included)).map((m) => {
        const name = esc(m.id === me() ? m.name + ' (you)' : m.name);
        if (d.mode === 'equal' || foreign) {
          return `<label class="list-row split-row">${avatar(m.id, 'sm')}<span class="row-main"><span class="row-title">${name}</span><span class="row-sub" data-each="${esc(m.id)}"></span></span>
            <input type="checkbox" class="tick" data-inc="${esc(m.id)}" ${d.included.indexOf(m.id) !== -1 ? 'checked' : ''} aria-label="Include ${esc(m.name)}"></label>`;
        }
        const unit = d.mode === 'exact' ? `<span class="unit">${esc(fmt(0).replace(/[\d.,\s]/g, '') || baseCur())}</span>` : '';
        const tail = d.mode === 'percent' ? '<span class="unit">%</span>' : '';
        return `<label class="list-row split-row">${avatar(m.id, 'sm')}<span class="row-main"><span class="row-title">${name}</span><span class="row-sub" data-each="${esc(m.id)}"></span></span>
          <span class="split-input-wrap">${unit}<input class="split-input" type="text" inputmode="decimal" autocomplete="off" data-val="${esc(m.id)}" value="${esc(d.values[m.id] || '')}" placeholder="0" aria-label="${d.mode === 'exact' ? 'Amount' : d.mode === 'percent' ? 'Percent' : 'Shares'} for ${esc(m.name)}">${tail}</span></label>`;
      }).join('');
    }
    paintSplitStatus();
  }

  function paintSplitStatus() {
    const d = draft;
    const r = splitResult(d);
    const foreign = d.currency !== baseCur();
    document.querySelectorAll('#split-list [data-each]').forEach((el) => {
      const id = el.dataset.each;
      const v = r.shares && r.shares[id];
      el.textContent = v ? fmt(v) : (d.mode === 'equal' || foreign) && d.included.indexOf(id) === -1 ? 'Not included' : '';
    });
    const foot = $('split-footer');
    const status = $('split-status');
    const allBtn = $('split-all');
    status.className = 'hint';
    if (d.mode === 'equal' || foreign) {
      foot.textContent = r.perHead ? `${fmt(Math.round(r.perHead))}/person` : r.error ? '' : 'Split equally';
      status.textContent = r.ids ? `(${plural(r.ids.length, 'person', 'people')})` : r.status || '';
      if (r.error && !r.ids) status.classList.add('split-bad');
      allBtn.hidden = false;
      const all = everyoneIds().every((id) => d.included.indexOf(id) !== -1);
      allBtn.textContent = all ? 'None' : 'All';
    } else {
      allBtn.hidden = true;
      if (r.needAmount) {
        foot.textContent = 'Enter the amount first';
        status.textContent = '';
      } else if (d.mode === 'exact') {
        foot.textContent = `${fmt(r.sum || 0)} of ${fmt(r.base || 0)}`;
        status.textContent = r.status || '';
        status.classList.add(r.error ? 'split-bad' : 'split-ok');
      } else if (d.mode === 'percent') {
        foot.textContent = `${r.sum || 0}% of 100%`;
        status.textContent = r.status || '';
        status.classList.add(r.error ? 'split-bad' : 'split-ok');
      } else {
        foot.textContent = r.status || '';
        status.textContent = r.error ? r.error : `${fmt(r.base || 0)} shared out`;
        status.classList.add(r.error ? 'split-bad' : 'split-ok');
      }
    }
  }

  function splitDone() {
    const r = splitResult(draft);
    if (r.error && !r.needAmount) {
      const status = $('split-status');
      status.textContent = r.error;
      status.className = 'hint split-bad';
      haptic('error');
      return;
    }
    haptic('light');
    closeLayer($('sheet-split'));
    paintEditor();
  }

  function onMainButton() {
    const top = topLayer();
    if (!top) return;
    if (top.el.id === 'sheet-expense') saveExpense();
    else if (top.el.id === 'sheet-split') splitDone();
  }

  // ---------------------------------------------------------------- Settle up

  function payPageHref(p) {
    const rec = memberOf(p.to) || {};
    const from = memberOf(p.from) || {};
    const base = new URL(state.pay_page_url || 'pay.html', location.href);
    base.hash = '';
    const q = { to: rec.name || p.to, from: from.name || p.from, pa: rec.upi_id || '', am: p.amount, tn: state.settings.title || 'Group split' };
    // Same encoding as ImportExport.buildPayPageUrl in the bot.
    const qs = Object.keys(q)
      .filter((k) => q[k] !== '' && q[k] !== undefined && q[k] !== null)
      .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(q[k])))
      .join('&');
    return base.href + (base.search ? '&' : '?') + qs;
  }
  const pairKey = (p) => p.from + '->' + p.to;

  function openSettle() {
    clearSheetError('settle-error');
    renderSettle();
    openLayer($('sheet-settle'));
  }

  function renderSettle() {
    const plan = currentPlan();
    const mine = me();
    const iOwe = plan.filter((p) => p.from === mine);
    const owedMe = plan.filter((p) => p.to === mine);
    const others = plan.filter((p) => p.from !== mine && p.to !== mine);
    const pendingMine = state.payments.filter((p) => p.status !== 'confirmed' && p.from_id === mine);
    const out = [];
    const whyBtn = (p) => `<button type="button" class="btn sm ghost why-btn" data-why="${esc(pairKey(p))}"><svg class="ic sm" aria-hidden="true"><use href="#i-help"/></svg>Why?</button>`;
    const whyIcon = (p) => `<button type="button" class="icon-btn why-btn" data-why="${esc(pairKey(p))}" aria-label="Why does ${esc(rawName(p.from))} pay ${esc(rawName(p.to))}?"><svg class="ic" aria-hidden="true"><use href="#i-help"/></svg></button>`;
    if (!plan.length) {
      out.push(`<div class="empty-state"><span class="big-ic"><svg class="ic"><use href="#i-checkc"/></svg></span>
        <strong>${state.expenses.length ? 'Everyone is settled up' : 'Nothing to settle yet'}</strong>
        <p class="hint">${state.expenses.length ? 'No payments are needed right now.' : 'Once expenses are added, this shows who pays whom.'}</p></div>`);
    }
    if (iOwe.length) {
      out.push('<section class="settle-group"><h3 class="section-title">You owe</h3>' + iOwe.map((p) => {
        const waiting = pendingMine.find((x) => x.to_id === p.to);
        return `<div class="settle-card" data-pair="${esc(pairKey(p))}">
          <div class="settle-who">${avatar(p.to)}<span class="t">You owe <strong>${esc(rawName(p.to))}</strong></span><span class="amt neg">${fmtR(p.amount)}</span></div>
          <div class="settle-actions"><a class="btn primary pay-link" href="${esc(payPageHref(p))}" data-external>Pay ${fmtR(p.amount)} with UPI</a>${whyBtn(p)}</div>
          <p class="settle-note">${waiting ? `You said you paid ${fmt(waiting.amount_paise)}. Waiting for ${esc(rawName(p.to))} to confirm.` : `${esc(rawName(p.to))} marks it as received once the money arrives.`}</p>
        </div>`;
      }).join('') + '</section>');
    }
    if (owedMe.length) {
      out.push('<section class="settle-group"><h3 class="section-title">Owes you</h3>' + owedMe.map((p) => {
        const from = memberOf(p.from) || {};
        const remind = from.is_offline ? `<a class="btn sm ghost" href="https://wa.me/?text=${encodeURIComponent(`Hi ${from.name || ''}, you owe ${rawName(p.to)} ${fmtR(p.amount)} for ${state.settings.title || 'our group'}. Pay here: ${payPageHref(p)}`)}" data-external target="_blank" rel="noopener"><svg class="ic sm" aria-hidden="true"><use href="#i-send"/></svg>Remind</a>` : '';
        return `<div class="settle-card" data-pair="${esc(pairKey(p))}">
          <div class="settle-who">${avatar(p.from)}<span class="t"><strong>${esc(rawName(p.from))}</strong> owes you</span><span class="amt pos">${fmtR(p.amount)}</span></div>
          <div class="settle-actions"><button type="button" class="btn good" data-receive="${esc(pairKey(p))}" aria-label="Mark ${fmtR(p.amount)} from ${esc(rawName(p.from))} as received"><svg class="ic sm" aria-hidden="true"><use href="#i-check"/></svg>Mark as received</button>${whyBtn(p)}${remind}</div>
        </div>`;
      }).join('') + '</section>');
    }
    if (others.length) {
      out.push('<section class="settle-group"><h3 class="section-title">Between others</h3><div class="list">' + others.map((p) =>
        `<div class="list-row other-row" data-pair="${esc(pairKey(p))}">${avatar(p.from, 'sm')}<span class="row-main"><span class="row-title">${esc(rawName(p.from))} pays ${esc(rawName(p.to))}</span><span class="row-sub">${fmtR(p.amount)}</span></span>${whyIcon(p)}</div>`
      ).join('') + '</div></section>');
    }
    const html = out.join('');
    const list = $('settle-list');
    if (list._html !== html) {
      list.innerHTML = html;
      list._html = html;
    }
    const simplified = state.settings.simplify !== false;
    $('settle-mode-hint').textContent = !plan.length ? '' : simplified
      ? `Simplified: ${plural(state.simplified_debts.length, 'payment')} settle everyone (instead of ${state.direct_debts.length}). You can change this in Balances.`
      : 'Showing who owes whom directly. Turn on “Simplify group debts” in Balances for fewer payments.';
  }

  function findPair(key) {
    return currentPlan().find((p) => pairKey(p) === key);
  }

  function markReceived(key, btn) {
    const p = findPair(key);
    if (!p || !tapGuard('recv' + key)) return;
    if (btn) btn.disabled = true;
    haptic('medium');
    clearSheetError('settle-error');
    mutate('confirm_payment', { from_id: p.from, to_id: p.to, amount: p.amount }, {
      optimistic: true,
      success: `Marked ${fmtR(p.amount)} from ${rawName(p.from)} as received`,
      toast: true,
      onError: (msg) => {
        if (isOpen($('sheet-settle'))) sheetError('settle-error', msg);
        else toast(msg, 'error');
      }
    });
  }

  let whyPair = null;
  function pairWhy(p) {
    const lines = [`Why ${rawName(p.from)} → ${rawName(p.to)} ${fmtR(p.amount)}?`, ''];
    const holder = state.kitty && state.kitty.holder_id;
    let n = 0;
    state.expenses.forEach((e) => {
      const payer = e.from_kitty ? holder : e.payer_id;
      if (n >= 12) return;
      if (payer === p.to && e.shares[p.from] > 0) { lines.push(`• ${e.desc}: ${rawName(p.from)}'s share ${fmt(e.shares[p.from])}, paid by ${rawName(p.to)}`); n++; }
      if (payer === p.from && e.shares[p.to] > 0) { lines.push(`• ${e.desc}: ${rawName(p.to)}'s share ${fmt(e.shares[p.to])}, paid by ${rawName(p.from)} (counts back)`); n++; }
    });
    state.payments.forEach((x) => {
      if (x.status !== 'confirmed') return;
      if ((x.from_id === p.from && x.to_id === p.to) || (x.from_id === p.to && x.to_id === p.from)) lines.push(`• Payment: ${rawName(x.from_id)} paid ${rawName(x.to_id)} ${fmt(x.amount_paise)}`);
    });
    if (n >= 12) lines.push('• …and more expenses between them.');
    return lines.join('\n');
  }
  function openWhy(key) {
    const p = findPair(key);
    if (!p) return;
    whyPair = p;
    const mine = me();
    const text = (state.settings.simplify !== false && state.why_map && state.why_map[key]) || pairWhy(p);
    $('why-body').textContent = text;
    clearSheetError('why-error');
    const box = $('why-record-box');
    const btn = $('why-record');
    if (p.to === mine) {
      box.hidden = true;
    } else if (p.from === mine) {
      box.hidden = false;
      box.querySelector('.hint').textContent = `Only ${rawName(p.to)} can mark this as received, once the money arrives. That keeps everyone’s balance honest.`;
      btn.hidden = true;
    } else {
      box.hidden = false;
      box.querySelector('.hint').textContent = 'Saw this money change hands? You can record it for them.';
      btn.hidden = false;
      btn.textContent = `Record ${fmtR(p.amount)} from ${rawName(p.from)} to ${rawName(p.to)}`;
    }
    openLayer($('sheet-why'));
  }
  function recordFromWhy() {
    const p = whyPair;
    if (!p || !tapGuard('rec' + pairKey(p))) return;
    haptic('medium');
    closeLayer($('sheet-why'));
    mutate('confirm_payment', { from_id: p.from, to_id: p.to, amount: p.amount }, {
      optimistic: true,
      success: `Recorded ${fmtR(p.amount)} from ${rawName(p.from)} to ${rawName(p.to)}`,
      toast: true
    });
  }

  // ---------------------------------------------------------------- Balances

  const expandedBalances = new Set();
  function openBalances() {
    clearSheetError('balances-error');
    renderBalances();
    openLayer($('sheet-balances'));
  }
  function renderBalances() {
    const plan = currentPlan();
    const t = state.totals;
    const mine = me();
    const ids = state.members.filter((m) => !m.left || Math.abs(Math.round((t[m.id] || {}).net || 0)) >= DUST_PAISE).map((m) => m.id);
    const html = ids.map((id, i) => {
      const r = t[id] || { net: 0, paid: 0, share: 0 };
      const net = Math.round(r.net);
      const status = net >= DUST_PAISE ? `<span class="row-sub pos">${id === mine ? 'get' : 'gets'} back ${fmt(net)}</span>`
        : net <= -DUST_PAISE ? `<span class="row-sub neg">${id === mine ? 'owe' : 'owes'} ${fmt(-net)}</span>` : '<span class="row-sub">settled up</span>';
      const rel = plan.filter((p) => p.from === id || p.to === id).map((p) => p.from === id
        ? `<span>${esc(nameOf(id))} ${id === mine ? 'owe' : 'owes'} ${esc(nameOf(p.to, false))} <strong>${fmtR(p.amount)}</strong></span>`
        : `<span>${esc(nameOf(p.from))} ${p.from === mine ? 'owe' : 'owes'} ${esc(nameOf(id, false))} <strong>${fmtR(p.amount)}</strong></span>`);
      rel.push(`<span>Paid ${fmt(r.paid)} · share of expenses ${fmt(r.share)}</span>`);
      const open = expandedBalances.has(id);
      return `<div class="bal-item"><button type="button" class="list-row tap bal-row" data-bal="${esc(id)}" aria-expanded="${open}" aria-controls="bal-d-${i}">${avatar(id)}
        <span class="row-main"><span class="row-title">${esc(id === mine ? rawName(id) + ' (you)' : rawName(id))}</span>${status}</span>
        <svg class="ic row-chev" aria-hidden="true"><use href="#i-chev"/></svg></button>
        <div class="bal-detail" id="bal-d-${i}"${open ? '' : ' hidden'}>${rel.join('')}</div></div>`;
    }).join('') || '<p class="list-row row-sub-only">Nobody is in this group yet.</p>';
    const list = $('balance-list');
    if (list._html !== html) {
      list.innerHTML = html;
      list._html = html;
    }
    const sw = $('simplify-switch');
    sw.checked = state.settings.simplify !== false;
    $('simplify-hint').textContent = state.simplified_debts.length < state.direct_debts.length
      ? `${plural(state.simplified_debts.length, 'payment')} instead of ${state.direct_debts.length}`
      : 'Fewest payments to settle everyone';
  }

  // ---------------------------------------------------------------- Totals

  let lastTotal = null;
  function openTotals() {
    renderTotals();
    openLayer($('sheet-totals'));
  }
  function renderTotals() {
    const rep = state.report || {};
    const mine = me();
    const t = state.totals[mine] || { share: 0, paid: 0 };
    $('total-spent').classList.toggle('long', fmt(rep.total_paise || 0).length > 11);
    tweenMoney($('total-spent'), lastTotal, rep.total_paise || 0, (v) => fmt(v));
    lastTotal = rep.total_paise || 0;
    $('total-sub').textContent = rep.expense_count ? `across ${plural(rep.expense_count, 'expense')}${rep.top_spender ? ' · most paid by ' + nameOf(rep.top_spender.id, false) : ''}` : 'No expenses yet';
    $('my-share').textContent = fmt(t.share);
    $('my-paid').textContent = fmt(t.paid);
    const budget = state.settings.budget_paise || 0;
    $('budget-section').hidden = !(budget > 0);
    if (budget > 0) {
      const spent = rep.total_paise || 0;
      const pct = Math.round((spent / budget) * 100);
      $('budget-summary').innerHTML = `<strong>${fmt(spent)}</strong> of ${fmt(budget)} used · ${pct}%${pct >= 100 ? ' · over budget' : pct >= 80 ? ' · nearly there' : ''}`;
      const bar = $('budget-bar');
      bar.style.inlineSize = Math.min(100, pct) + '%';
      bar.classList.toggle('warn', pct >= 80);
    }
    const cats = rep.categories || [];
    const max = cats.length ? cats[0].amount_paise : 1;
    $('category-bars').innerHTML = cats.length ? cats.map((c) => `<div class="cat-bar cat-${catOf(c.category)}">${catTile(c.category)}<span class="name">${esc(catLabel(c.category))}</span><span class="val">${fmt(c.amount_paise)}</span>
      <div class="bar-track" aria-hidden="true"><div class="bar-fill" style="inline-size:${Math.max(3, Math.round((c.amount_paise / max) * 100))}%"></div></div></div>`).join('')
      : '<p class="hint">Categories appear once you add expenses.</p>';
    const k = state.kitty || {};
    const [fHead, fSub] = fundText(k);
    $('kitty-summary').textContent = fHead;
    $('kitty-sub').textContent = fSub || 'Tap to put money in';
    renderCard();
  }

  // ---------------------------------------------------------------- Activity (permanent record)

  let activityLimit = 150;
  function openActivity() {
    activityLimit = 150;
    renderActivity();
    openLayer($('sheet-activity'));
  }
  const SETTING_WORDS = { title: 'group name', base_currency: 'currency', budget_paise: 'budget', simplify: 'simplify debts', trip_mode: 'trip mode', trip_closed: 'trip', confirm_over_paise: 'big-expense check', nightly_summary: 'nightly summary', hear_all_voice: 'voice notes', kitty_holder_id: 'kitty holder' };
  // One activity line as [title, detail], using people's current names.
  function activityLine(a) {
    const by = a.by && a.by !== 'bot' ? esc(nameOf(a.by)) : 'SplitBot';
    const q = (d) => `“${esc(d)}”`;
    const people = (ids) => ids.length ? ids.map((id) => esc(nameOf(id, false))).join(', ') : 'nobody';
    const pay = `${esc(nameOf(a.from_id))} → ${esc(nameOf(a.to_id))} · ${fmt(a.amount_paise)}`;
    const kitty = `${fmt(a.amount_paise)} from ${esc(nameOf(a.member_id, false))}`;
    switch (a.act) {
      case 'expense_add': return [`${by} added ${q(a.desc)}`, `${fmt(a.amount_paise)} · ${a.from_kitty ? 'from the group fund' : 'paid by ' + esc(nameOf(a.payer_id, false))} · split ${plural(a.people, 'way')}`];
      case 'expense_edit': return [`${by} edited ${q(a.desc)}`, a.changes.map((c) => {
        if (c.f === 'amount') return `amount ${fmt(c.from)} → ${fmt(c.to)}`;
        if (c.f === 'desc') return `name → ${q(c.to)}`;
        if (c.f === 'category') return `category ${esc(catLabel(c.from))} → ${esc(catLabel(c.to))}`;
        if (c.f === 'payer') return `paid by ${esc(nameOf(c.from, false))} → ${esc(nameOf(c.to, false))}`;
        if (c.f === 'people') return `split between ${people(c.from)} → ${people(c.to)}`;
        return 'changed who owes how much';
      }).join(' · ')];
      case 'expense_delete': return [`${by} deleted ${q(a.desc)}`, fmt(a.amount_paise)];
      case 'expense_restore': return [`${by} brought back ${q(a.desc)}`, fmt(a.amount_paise)];
      case 'edit_undo': return [`${by} undid an edit to ${q(a.desc)}`, ''];
      case 'edit_restore': return [`${by} put back an edit to ${q(a.desc)}`, ''];
      case 'payment_add': return [`${by} recorded a payment`, pay];
      case 'payment_confirm': return [`${by} confirmed a payment`, pay];
      case 'payment_delete': return [`${by} deleted a payment`, pay];
      case 'payment_restore': return [`${by} brought back a payment`, pay];
      case 'kitty_add': return [`${by} added money to the group fund`, kitty];
      case 'kitty_edit': return [`${by} changed money put in the group fund`, `${esc(nameOf(a.member_id, false))} · ${fmt(a.from)} → ${fmt(a.amount_paise)}`];
      case 'kitty_delete': return [`${by} removed money from the group fund`, kitty];
      case 'kitty_restore': return [`${by} put money back in the group fund`, kitty];
      case 'member_join': return [`${esc(nameOf(a.member_id))} joined the splits`, ''];
      case 'member_leave': return [`${esc(nameOf(a.member_id))} left the group`, ''];
      case 'settings': if (a.keys.length === 1 && a.keys[0] === 'photo') return [`${by} changed the group photo`, ''];
        return [`${by} changed the group settings`, esc(a.keys.map((k) => SETTING_WORDS[k] || k.replace(/_/g, ' ')).join(', '))];
      default: return null;
    }
  }
  function renderActivity() {
    const all = state.activity || [];
    const days = [];
    all.slice(0, activityLimit).forEach((a) => {
      const line = activityLine(a);
      if (!line) return;
      const t = tsOf(a.ts);
      const day = t ? longDate.format(new Date(t)) : 'Earlier';
      if (!days.length || days[days.length - 1].day !== day) days.push({ day, rows: [] });
      const del = /_delete$|^edit_undo$/.test(a.act);
      const who = a.by && a.by !== 'bot' ? avatar(a.by, 'sm') : '<span class="row-icon"><svg class="ic"><use href="#i-logo"/></svg></span>';
      const sub = [line[1], t ? timeFmt.format(new Date(t)) : ''].filter(Boolean).join(' · ');
      days[days.length - 1].rows.push(`<div class="list-row act-row${del ? ' del' : ''}">${who}<span class="row-main"><span class="row-title">${line[0]}</span><span class="row-sub">${sub}</span></span></div>`);
    });
    const today = longDate.format(new Date());
    const html = days.length ? days.map((d) => `<section class="group-section"><h3 class="section-title">${d.day === today ? 'Today' : esc(d.day)}</h3><div class="list">${d.rows.join('')}</div></section>`).join('')
      : '<p class="hint foot-note">Nothing yet. Adding, editing or deleting an expense shows up here.</p>';
    const list = $('activity-list');
    if (list._html !== html) { list.innerHTML = html; list._html = html; }
    $('activity-more').hidden = all.length <= activityLimit;
  }

  function renderCard() {
    const rep = state.report || {};
    const title = state.settings.title || 'Trip summary';
    const short = Array.from(title).length > 26 ? Array.from(title).slice(0, 25).join('') + '…' : title;
    const topName = rep.top_spender ? String(rep.top_spender.name || '') : '';
    const top = rep.top_spender ? `${topName.length > 22 ? topName.slice(0, 21) + '…' : topName} (${fmt(rep.top_spender.amount_paise)})` : '—';
    const f = 'font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif"';
    const svg = `<svg id="trip-card-svg" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${esc(title)} summary card" viewBox="0 0 520 220" width="520" height="220">
      <defs><linearGradient id="cardg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2b2875"/><stop offset="1" stop-color="#5753d6"/></linearGradient></defs>
      <rect width="520" height="220" rx="18" fill="url(#cardg)"/>
      <circle cx="470" cy="40" r="16" fill="#fff" opacity="0.14"/><path d="M466 29.6a10.4 10.4 0 0 0 0 20.8zM474 29.6a10.4 10.4 0 0 1 0 20.8z" fill="#fff"/>
      <text x="28" y="44" fill="#c9c7ff" ${f} font-size="13" font-weight="700" letter-spacing="1.2">SPLITBOT SUMMARY</text>
      <text x="28" y="80" fill="#ffffff" ${f} font-size="26" font-weight="800">${esc(short)}</text>
      <text x="28" y="124" fill="#ffffff" ${f} font-size="30" font-weight="800">${esc(fmt(rep.total_paise || 0))}</text>
      <text x="28" y="150" fill="#dcdaff" ${f} font-size="14">spent across ${esc(plural(rep.expense_count || 0, 'expense'))}</text>
      <text x="28" y="182" fill="#dcdaff" ${f} font-size="14">Most paid by ${esc(top)}</text>
      <text x="28" y="202" fill="#dcdaff" ${f} font-size="14">${esc(plural(currentPlan().length, 'payment'))} left to settle</text>
    </svg>`;
    const wrap = $('summary-card-wrap');
    if (wrap._html !== svg) {
      wrap.innerHTML = svg;
      wrap._html = svg;
    }
  }

  function cardPngBlob() {
    const svg = $('trip-card-svg');
    const xml = new XMLSerializer().serializeToString(svg);
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = 1040;
        canvas.height = 440;
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        try {
          canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not draw the card'))), 'image/png');
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = () => reject(new Error('Could not draw the card'));
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
    });
  }

  function downloadBlob(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
  const canShareFiles = (() => {
    try {
      return typeof navigator.canShare === 'function' && navigator.canShare({ files: [new File([''], 'x.png', { type: 'image/png' })] });
    } catch (err) {
      return false;
    }
  })();

  // ---------------------------------------------------------------- Settings, members, bills

  function openSettings() {
    clearSheetError('settings-error');
    renderSettings();
    openLayer($('sheet-settings'));
  }
  // ---- Group fund: money people put in up front, kept by one person, to pay shared costs.
  let editTopup = '';
  function fundText(k) {
    const holder = k.holder_id ? nameOf(k.holder_id, false) : '';
    if (!(k.total_in_paise > 0) && !(k.total_spent_paise > 0)) return ['Nobody has put money in yet.', ''];
    const head = k.balance_paise < 0
      ? `${fmt(-k.balance_paise)} spent beyond what was put in`
      : `${fmt(k.balance_paise)} left`;
    const sub = `${fmt(k.total_in_paise || 0)} put in · ${fmt(k.total_spent_paise || 0)} spent${holder ? (k.balance_paise < 0 ? ' · ' + holder + ' covered the rest' : ' · ' + holder + ' holds it') : ''}`;
    return [head, sub];
  }
  function renderFund() {
    const k = state.kitty || {};
    const [head, sub] = fundText(k);
    $('settings-kitty').textContent = sub ? head + ' · ' + sub : head;
    const tops = Object.keys(k.contributions || {}).map((id) => k.contributions[id]).filter((c) => !c.undone)
      .sort((a, b) => tsOf(b.ts) - tsOf(a.ts));
    if (editTopup && !tops.some((c) => c.event_id === editTopup)) editTopup = '';
    const html = tops.map((c) => {
      const d = new Date(tsOf(c.ts));
      const when = d.getDate() + ' ' + monFmt.format(d);
      if (c.event_id === editTopup) {
        return `<form class="list-row inline-form topup-edit" data-topup-form="${esc(c.event_id)}" novalidate>${avatar(c.member_id, 'sm')}
          <label for="topup-amt" class="visually-hidden">New amount from ${esc(nameOf(c.member_id, false))}</label>
          <input id="topup-amt" type="text" inputmode="decimal" value="${esc(toInput(c.amount_paise))}" autocomplete="off">
          <button type="submit" class="btn sm primary">Save</button>
          <button type="button" class="btn sm danger-text" data-topup-del="${esc(c.event_id)}">Remove</button></form>`;
      }
      return `<button type="button" class="list-row tap" data-topup="${esc(c.event_id)}">${avatar(c.member_id, 'sm')}
        <span class="row-main"><span class="row-title">${esc(nameOf(c.member_id, false))} put in</span><span class="row-sub">${when}</span></span>
        <span class="row-end"><span class="amt">${fmt(c.amount_paise)}</span><span class="lbl">change</span></span></button>`;
    }).join('');
    const list = $('kitty-list');
    if (list._html !== html) {
      list.innerHTML = html;
      list._html = html;
      const input = $('topup-amt');
      if (input) { input.focus(); input.select(); }
    }
  }
  function saveTopup(id, raw) {
    const k = state.kitty || {};
    const c = k.contributions && k.contributions[id];
    if (!c) return;
    const v = parseMoney(raw);
    if (v.error && !v.zero) {
      sheetError('settings-error', 'Group fund: ' + v.error.toLowerCase());
      haptic('error');
      return;
    }
    clearSheetError('settings-error');
    editTopup = '';
    if (!v.paise) return removeTopup(id);
    if (v.paise === c.amount_paise) return renderFund();
    mutate('kitty_edit', { event_id: id, amount: v.paise / 100 }, {
      optimistic: true, success: `Changed to ${fmt(v.paise)}`, toast: true,
      onError: (msg) => sheetError('settings-error', msg)
    });
  }
  function removeTopup(id) {
    const c = ((state.kitty || {}).contributions || {})[id];
    if (!c) return;
    editTopup = '';
    haptic('medium');
    mutate('undo', { event_id: id }, {
      optimistic: true, success: `Removed ${fmt(c.amount_paise)} from ${nameOf(c.member_id, false)}`, toast: true,
      onError: (msg) => sheetError('settings-error', msg)
    });
  }
  // A phone photo becomes a small square JPEG (about 10 KB), so it fits in the Sheet and
  // costs almost nothing to send.
  const PHOTO_PX = 192;
  function shrinkPhoto(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const w = img.naturalWidth, h = img.naturalHeight, side = Math.min(w, h);
        if (!side) return reject(new Error('empty image'));
        const size = Math.min(PHOTO_PX, side);
        const c = document.createElement('canvas');
        c.width = c.height = size;
        const g = c.getContext('2d');
        g.imageSmoothingQuality = 'high';
        g.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
        for (let q = 0.85; q > 0.3; q -= 0.15) {
          const data = c.toDataURL('image/jpeg', q);
          if (data.length <= PHOTO_MAX) return resolve(data);
        }
        reject(new Error('image too big'));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('unreadable image'));
      };
      img.src = url;
    });
  }

  function setIfIdle(el, value) {
    if (document.activeElement !== el && el.value !== value) el.value = value;
  }
  // The website updates itself, but the code in the organiser's Sheet only changes when they
  // paste it. When the Sheet is behind, new buttons fail or do nothing, so say so where the
  // organiser looks (Group settings), not to people who only use the app.
  // Both asked once per open, straight from the source: the newest version from the website,
  // and the Sheet's own (its ping answer). Not from the group copy saved on this phone, which
  // can date from before the Sheet was updated. Patch releases (4.15.0 → 4.15.1) don't nag.
  let codeCheck = null;
  function renderCodeNote() {
    const box = $('code-update');
    if (!apiUrl || isDemo || appOnly) { box.hidden = true; return; }
    if (!codeCheck) {
      box.hidden = true;
      codeCheck = Promise.all([
        fetch('version.json?t=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()),
        send(apiUrlWith('ping=1'), { method: 'GET', cache: 'no-store' }, 15000)
      ]).then(([site, sheet]) => ({ latest: String((site && site.version) || ''), have: String((sheet && sheet.version) || '') }))
        .catch(() => { codeCheck = null; return null; });
      codeCheck.then(() => renderCodeNote());
      return;
    }
    codeCheck.then((v) => {
      const line = (x) => x.split('-')[0].split('.').slice(0, 2).join('.');
      const behind = Boolean(v && v.latest && v.have && line(v.have) !== line(v.latest));
      box.hidden = !behind;
      if (behind) $('code-update-text').textContent = ` Your Sheet has SplitBot ${v.have.split('-')[0]}; ${v.latest.split('-')[0]} is out. Until you update it, some buttons in this app won't work.`;
    });
  }

  function renderSettings() {
    const s = state.settings;
    const mine = me();
    renderPhoneStatus();
    renderCodeNote();
    setIfIdle($('title-input'), s.title || '');
    const members = state.members.filter((m) => !(m.left && !/^\d+$/.test(m.id))).map((m) => `<button type="button" class="list-row tap" data-member="${esc(m.id)}">${avatar(m.id, 'sm')}
      <span class="row-main"><span class="row-title">${esc(m.id === mine ? m.name + ' (you)' : m.name)}</span>
      <span class="row-sub">${m.upi_id ? esc(m.upi_id) : 'No UPI ID'}${m.is_offline ? (m.in_chat ? ' · tagged, not seen yet' : m.app_link ? ' · uses the app' : ' · not on Telegram') : ''}${m.left ? ' · left the group' : ''}${(m.rules || []).length ? ' · ' + esc(m.rules.join(', ')) : ''}</span></span>
      <svg class="ic row-chev" aria-hidden="true"><use href="#i-chev"/></svg></button>`).join('');
    const ml = $('member-list');
    const mhtml = members || '<p class="list-row row-sub-only">Nobody yet. People join when they message the group.</p>';
    if (ml._html !== mhtml) {
      ml.innerHTML = mhtml;
      ml._html = mhtml;
    }
    $('invite-btn').hidden = appOnly;
    if (appOnly) $('invite-panel').hidden = true;
    $('trip-switch').checked = Boolean(s.trip_mode);
    $('nightly-switch').checked = s.nightly_summary !== false;
    $('settings-simplify-switch').checked = s.simplify !== false;
    $('budget-input').placeholder = s.budget_paise ? toInput(s.budget_paise) : 'e.g. 40000';
    setIfIdle($('budget-input'), s.budget_paise ? toInput(s.budget_paise) : '');
    const photo = s.photo || '';
    paintTile($('settings-photo'), state.group_id || groupId, s.title || 'Group', photo, 'lg');
    $('photo-btn-title').textContent = photo ? 'Change group photo' : 'Add a group photo';
    $('photo-remove').hidden = !photo;
    renderFund();
    const ks = $('kitty-member');
    const prev = ks.value;
    const opts = pickable([prev]).map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
    if (ks._html !== opts) {
      ks.innerHTML = opts;
      ks._html = opts;
    }
    ks.value = prev && memberOf(prev) ? prev : isMemberMe() ? mine : (pickable()[0] || {}).id || '';
    const bills = state.bills.map((b) => {
      const items = b.items || [];
      const claimed = items.filter((it) => (it.claimed_by || []).length).length;
      return `<button type="button" class="list-row tap" data-bill="${esc(b.bill_id)}"><span class="row-icon"><svg class="ic"><use href="#i-receipt"/></svg></span>
        <span class="row-main"><span class="row-title">${esc(b.merchant)}</span><span class="row-sub">${fmt(b.total_paise)} · ${claimed} of ${plural(items.length, 'item')} claimed</span></span>
        <span class="status-pill${b.finalized_event_id ? '' : ' open'}">${b.finalized_event_id ? 'Saved' : 'Open'}</span></button>`;
    }).join('');
    const bl = $('settings-bills');
    const bhtml = bills || '<p class="list-row row-sub-only">Send a photo of a bill in the group and the bot lists its items here.</p>';
    if (bl._html !== bhtml) {
      bl.innerHTML = bhtml;
      bl._html = bhtml;
    }
    renderDanger();
    $('settings-about').textContent = isDemo
      ? 'Demo mode: this sample group lives only on this device.'
      : `Synced with your SplitBot server${lastSync ? ' at ' + timeFmt.format(new Date(lastSync)) : ''}.`;
  }

  // Leave: anyone, once their balance is zero. Delete: only the Telegram group's creator.
  let dangerKind = '';
  function myNet() {
    const t = state.totals[me()];
    return t ? Math.round(t.net) : 0;
  }
  function renderDanger() {
    const mine = memberOf(me());
    const net = myNet();
    $('leave-btn').hidden = appOnly || !mine || mine.left;
    $('set-danger-sec').hidden = appOnly;
    $('leave-sub').textContent = Math.abs(net) < DUST_PAISE ? 'Your balance is zero, so you can leave'
      : net < 0 ? `Settle up first: you owe ${fmt(-net)}` : `Settle up first: you are owed ${fmt(net)}`;
    $('delete-group-btn').hidden = !state.can_delete;
    if (dangerKind) paintDanger(dangerKind);
  }
  function paintDanger(kind) {
    dangerKind = kind;
    const box = $('danger-confirm');
    const go = $('danger-go');
    const title = state.settings.title ? '“' + state.settings.title + '”' : 'this group';
    const net = myNet();
    box.hidden = !kind;
    box.classList.toggle('calm', kind === 'leave' && Math.abs(net) >= DUST_PAISE);
    if (kind === 'leave' && Math.abs(net) >= DUST_PAISE) {
      $('danger-confirm-text').textContent = net < 0
        ? `You still owe ${fmt(-net)} in ${title}. Settle up first, then you can leave.`
        : `You are still owed ${fmt(net)} in ${title}. Once that is paid back, you can leave.`;
      go.textContent = 'Settle up';
      go.className = 'btn primary';
    } else if (kind === 'leave') {
      $('danger-confirm-text').textContent = `Leave ${title}? You won't be in new expenses, and it leaves your Groups list. You can rejoin from the group in Telegram.`;
      go.textContent = 'Leave group';
      go.className = 'btn danger';
    } else if (kind === 'delete') {
      const n = state.expenses.length + state.payments.length;
      const people = state.members.filter((m) => !m.left).length;
      $('danger-confirm-text').textContent = `Delete ${title} for everyone? ${n ? plural(n, 'expense and payment', 'expenses and payments') : 'Everything'} ${n === 1 ? 'is' : 'are'} wiped for all ${plural(people, 'person', 'people')}, and SplitBot leaves the chat. This can't be undone.`;
      go.textContent = 'Delete group';
      go.className = 'btn danger';
    }
    if (kind) box.scrollIntoView({ block: 'nearest', behavior: motionOff() ? 'auto' : 'smooth' });
  }
  function runDanger() {
    const kind = dangerKind;
    const btn = $('danger-go');
    const title = state.settings.title || 'the group';
    if (kind === 'leave' && Math.abs(myNet()) >= DUST_PAISE) {
      paintDanger('');
      closeLayer($('sheet-settings'));
      return openSettle();
    }
    clearSheetError('settings-error');
    mutate(kind === 'delete' ? 'delete_group' : 'leave_group', {}, {
      button: btn,
      onError: (msg) => sheetError('settings-error', msg),
      onSuccess: () => {
        paintDanger('');
        if (kind === 'delete') return toast(`Deleted ${title}`);
        toast(`You left ${title}`);
        closeLayer($('sheet-settings'));
        if (hasOtherGroups()) openGroups();
      }
    });
  }

  function toggleSetting(input) {
    const key = input.dataset.setting;
    const value = input.checked;
    haptic('light');
    const settings = {};
    settings[key] = value;
    mutate('update_settings', { settings }, {
      optimistic: true,
      haptic: false,
      success: (key === 'simplify' ? 'Simplify debts ' : key === 'trip_mode' ? 'Trip mode ' : 'Nightly summary ') + (value ? 'on' : 'off')
    });
  }

  let memberId = '';
  function openMember(id) {
    if (!memberOf(id)) return;
    memberId = id;
    removeOpen = false;
    clearSheetError('member-error');
    $('upi-input').value = memberOf(id).upi_id || '';
    $('rule-text').value = '';
    renderMember();
    openLayer($('sheet-member'));
  }
  function renderMember() {
    const m = memberOf(memberId);
    if (!m) {
      if (isOpen($('sheet-member'))) closeLayer($('sheet-member'));
      return;
    }
    $('member-title').textContent = m.id === me() ? m.name + ' (you)' : m.name;
    renderAppLink(m);
    renderRemove(m);
    setIfIdle($('upi-input'), m.upi_id || '');
    const rules = (m.rules || []).map((r) => `<div class="list-row"><span class="row-main"><span class="row-title">${esc(r)}</span></span>
      <button type="button" class="btn sm danger-text" data-rule="${esc(r)}" aria-label="Remove rule ${esc(r)}">Remove</button></div>`).join('');
    const rl = $('rules-list');
    const html = rules || '<p class="list-row row-sub-only">No rules. Every expense can include them.</p>';
    if (rl._html !== html) {
      rl.innerHTML = html;
      rl._html = html;
    }
  }

  // ---- Remove someone added by name (a typo, the wrong person) once their balance is zero,
  // as in Splitwise. People on Telegram leave by leaving the Telegram group.
  let removeOpen = false;
  const memberNet = (id) => { const t = state.totals[id]; return t ? Math.round(t.net) : 0; };
  function renderRemove(m) {
    const can = !appOnly && !/^\d+$/.test(m.id) && !m.left && m.id !== me();
    $('remove-sec').hidden = !can;
    if (!can) { removeOpen = false; $('remove-confirm').hidden = true; return; }
    const net = memberNet(m.id);
    $('remove-title').textContent = `Remove ${m.name} from group`;
    $('remove-sub').textContent = Math.abs(net) < DUST_PAISE ? `${m.name}'s balance is zero, so you can remove them`
      : `Settle up first: ${m.name} ${net < 0 ? 'owes' : 'is owed'} ${fmt(Math.abs(net))}`;
    const box = $('remove-confirm');
    const go = $('remove-go');
    box.hidden = !removeOpen;
    if (!removeOpen) return;
    if (Math.abs(net) >= DUST_PAISE) {
      $('remove-confirm-text').textContent = `${m.name} ${net < 0 ? 'still owes' : 'is still owed'} ${fmt(Math.abs(net))}. Settle up, or delete the expenses ${m.name} is in, then you can remove them.`;
      go.textContent = 'Settle up';
      go.className = 'btn primary';
    } else {
      $('remove-confirm-text').textContent = `Remove ${m.name}? They won't be in new expenses. Past expenses stay as they are.` +
        (m.app_link ? ` ${m.name}'s app stops showing this group.` : '') + ` To put ${m.name} back, add the same name again.`;
      go.textContent = 'Remove';
      go.className = 'btn danger';
    }
  }
  function runRemove() {
    const m = memberOf(memberId);
    if (!m) return;
    if (Math.abs(memberNet(m.id)) >= DUST_PAISE) {
      removeOpen = false;
      closeLayer($('sheet-member'));
      return openSettle();
    }
    clearSheetError('member-error');
    mutate('remove_member', { member_id: m.id }, {
      button: $('remove-go'),
      onError: (msg) => sheetError('member-error', msg),
      onSuccess: () => {
        removeOpen = false;
        toast(`${m.name} removed`);
        closeLayer($('sheet-member'));
      }
    });
  }

  // ---- Personal app link: someone added by name uses SplitBot from their home screen,
  // without Telegram. A new link turns their old one off.
  const linkable = (m) => Boolean(m) && !appOnly && !/^\d+$/.test(m.id) && !m.left && m.id !== me();
  let appLinkFor = '';
  function renderAppLink(m) {
    const sec = $('applink-sec');
    sec.hidden = !linkable(m);
    if (sec.hidden) return;
    if (appLinkFor !== m.id) {
      appLinkFor = m.id;
      $('applink-panel').hidden = true;
      $('applink-input').value = '';
    }
    // Someone who already has the app from another group gets this group added to it: one
    // app for all their groups, nothing new to send.
    const same = m.app_link ? [] : appPeopleFor(m);
    const box = $('applink-same');
    box.hidden = !same.length;
    const html = same.map((p) => `<button type="button" class="btn primary block" data-person="${esc(p.id)}">` +
      `Add to ${esc(p.name)}'s app<small>${esc(p.name)} already uses it for ${esc(p.groups.join(', ') || 'another group')}</small></button>`).join('');
    if (box._html !== html) { box.innerHTML = html; box._html = html; }
    $('applink-btn').classList.toggle('primary', !same.length);
    $('applink-btn').classList.toggle('tonal', !!same.length);
    $('applink-status').textContent = m.app_link ? `${m.name} has SplitBot on their phone. This group is in it.`
      : same.length ? `Does ${m.name} already have SplitBot on their phone?` : `${m.name} can use SplitBot without Telegram.`;
    $('applink-btn-text').textContent = m.app_link ? 'Make a new link' : same.length ? 'Someone else: send a new link' : `Send ${m.name} the app link`;
    $('applink-share').textContent = inTelegram || !navigator.share ? 'Copy link' : 'Share';
    $('applink-foot').textContent = `${m.name} opens it on their phone in Safari or Chrome and adds SplitBot to the home screen. Anyone with the link can see and add expenses as ${m.name}, so send it only to them.` +
      (m.app_link ? ' A new link turns the old one off, and opens all their groups.' : '');
  }
  // The people this user gave the app to who aren't in this group's app yet, the same name first.
  function appPeopleFor(m) {
    const gid = String(state.group_id || groupId);
    const name = String(m.name || '').trim().toLowerCase();
    return (Array.isArray(state.app_people) ? state.app_people : [])
      .filter((p) => !(p.group_ids || []).includes(gid))
      .sort((a, b) => (String(b.name).trim().toLowerCase() === name) - (String(a.name).trim().toLowerCase() === name))
      .slice(0, 3);
  }
  async function joinAppPerson(pid) {
    const m = memberOf(memberId);
    if (!linkable(m)) return;
    clearSheetError('member-error');
    if (apiUrl && navigator.onLine === false) return sheetError('member-error', 'Connect to the internet to do this.');
    const btn = $('applink-same').querySelector(`[data-person="${CSS.escape(pid)}"]`);
    setBusy(btn, true);
    try {
      await apiPost('person_link', { member_id: m.id, person_id: pid });
    } catch (err) {
      return sheetError('member-error', err.status === 0 ? "Couldn't reach SplitBot. Try again." : err.message);
    } finally {
      setBusy(btn, false);
    }
    const sm = server && server.members.find((x) => x.id === m.id);
    if (sm) sm.app_link = true;
    const gid = String(state.group_id || groupId);
    (server && server.app_people || []).forEach((p) => {
      p.group_ids = (p.group_ids || []).filter((g) => g !== gid);
      if (p.id === pid) p.group_ids.push(gid);
    });
    rebuildView();
    render();
    haptic('success');
    toast(`Done. ${m.name} will see this group in their SplitBot app.`);
  }
  function appLinkText(m, link) {
    return `Hi ${m.name}, here is your link to our "${state.settings.title || 'group'}" expenses in SplitBot. ` +
      `Open it, then tap Share and "Add to Home Screen". ${link}`;
  }
  async function makeAppLink() {
    const m = memberOf(memberId);
    if (!linkable(m)) return;
    clearSheetError('member-error');
    if (apiUrl && navigator.onLine === false) return sheetError('member-error', 'Connect to the internet to make the link.');
    const btn = $('applink-btn');
    setBusy(btn, true);
    let r;
    try {
      r = await apiPost('person_link', { member_id: m.id });
    } catch (err) {
      return sheetError('member-error', err.status === 0 ? "Couldn't reach SplitBot. Try again." : err.message);
    } finally {
      setBusy(btn, false);
    }
    const q = new URLSearchParams({ api: apiUrl, group: state.group_id || groupId, k: r.key });
    $('applink-input').value = location.origin + location.pathname + '?' + q.toString() + '#install';
    const sm = server && server.members.find((x) => x.id === m.id);
    if (sm) sm.app_link = true;
    rebuildView();
    render();
    $('applink-panel').hidden = false;
    haptic('success');
  }
  function sendAppLinkWhatsApp() {
    const m = memberOf(memberId);
    const link = $('applink-input').value;
    if (!m || !link) return;
    const url = 'https://wa.me/?text=' + encodeURIComponent(appLinkText(m, link));
    if (tg && typeof tg.openLink === 'function' && inTelegram) tg.openLink(url);
    else window.open(url, '_blank');
  }
  async function shareAppLink() {
    const m = memberOf(memberId);
    const link = $('applink-input').value;
    if (!m || !link) return;
    if (navigator.share && !inTelegram) {
      try {
        return await navigator.share({ text: appLinkText(m, link) });
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    const box = $('applink-input');
    try {
      await navigator.clipboard.writeText(link);
      haptic('light');
      return toast('Link copied');
    } catch (err) { /* no clipboard access here */ }
    box.focus();
    box.select();
    toast('Press and hold the link to copy it.');
  }

  let billId = '';
  function openBill(id) {
    if (!state.bills.some((b) => b.bill_id === id)) return false;
    billId = id;
    clearSheetError('bill-error');
    renderBill();
    openLayer($('sheet-bill'));
    return true;
  }
  function renderBill() {
    const b = state.bills.find((x) => x.bill_id === billId);
    if (!b) {
      if (isOpen($('sheet-bill'))) closeLayer($('sheet-bill'));
      return;
    }
    $('bill-title').textContent = b.merchant;
    $('bill-meta').textContent = `Paid by ${nameOf(b.payer_id, false)} · ${fmt(b.total_paise)}${b.tax_paise ? ' incl. ' + fmt(b.tax_paise) + ' tax' : ''}`;
    const sel = $('bill-claimer');
    const prev = sel.value;
    const opts = pickable([prev]).map((m) => `<option value="${esc(m.id)}">${esc(m.id === me() ? m.name + ' (you)' : m.name)}</option>`).join('');
    if (sel._html !== opts) {
      sel.innerHTML = opts;
      sel._html = opts;
    }
    sel.value = prev && memberOf(prev) ? prev : isMemberMe() ? me() : (pickable()[0] || {}).id || '';
    const claimer = sel.value;
    const done = Boolean(b.finalized_event_id);
    const items = (b.items || []).map((it) => {
      const by = it.claimed_by || [];
      const on = by.indexOf(claimer) !== -1;
      return `<div class="list-row bill-item"><span class="row-main"><span class="row-title">${esc(it.name)}</span>
        <span class="row-sub">${fmt(it.amount_paise)}${by.length ? ' · ' + esc(by.map((id) => rawName(id)).join(', ')) : ' · nobody yet'}</span></span>
        <button type="button" class="claim-btn" data-item="${esc(it.id)}" aria-pressed="${on}"${done ? ' disabled' : ''} aria-label="${esc((on ? 'Remove ' : 'Claim ') + it.name)}">${on ? '<svg class="ic sm" aria-hidden="true"><use href="#i-check"/></svg>Mine' : 'I had it'}</button></div>`;
    }).join('');
    const il = $('bill-items');
    if (il._html !== items) {
      il.innerHTML = items;
      il._html = items;
    }
    const unclaimed = (b.items || []).filter((it) => !(it.claimed_by || []).length);
    $('bill-unclaimed').hidden = !unclaimed.length || done;
    $('bill-unclaimed').textContent = unclaimed.length ? `Nobody has tapped ${listNames(unclaimed.map((it) => it.name))} yet.` : '';
    const act = done
      ? `<div class="row gap center"><span class="status-pill">Saved to expenses</span><button type="button" class="btn sm tonal" data-open-expense="${esc(b.finalized_event_id)}">View expense</button></div>`
      : '<button type="button" id="bill-finalize" class="btn primary block">Save to expenses</button>';
    const ab = $('bill-actions');
    if (ab._html !== act) {
      ab.innerHTML = act;
      ab._html = act;
    }
  }

  // ---------------------------------------------------------------- CSV export

  function demoCsv() {
    const header = ['Date', 'Description', 'Category', 'Cost', 'Currency'].concat(state.members.map((m) => m.name)).join(',');
    const lines = state.expenses.map((e) => {
      const d = new Date(tsOf(e.ts) || Date.now()).toISOString().slice(0, 10);
      const cols = [d, e.desc, e.category, (e.amount_paise / 100).toFixed(2), baseCur()].concat(
        state.members.map((m) => (((e.payer_id === m.id ? e.amount_paise : 0) - ((e.shares || {})[m.id] || 0)) / 100).toFixed(2)));
      return cols.map((c) => (/[",\n]/.test(String(c)) ? '"' + String(c).replace(/"/g, '""') + '"' : c)).join(',');
    });
    return [header].concat(lines).join('\n');
  }
  async function exportCsv(btn) {
    if (!state || (btn && btn.getAttribute('aria-busy') === 'true')) return;
    let csv = '';
    if (apiUrl) {
      setBusy(btn, true);
      try {
        csv = (await apiGet('export_csv')).csv || '';
      } catch (err) {
        haptic('error');
        toast(friendlyError(err), 'error');
        return;
      } finally {
        setBusy(btn, false);
      }
    } else {
      csv = demoCsv();
    }
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const name = 'splitbot-export.csv';
    if (inTelegram && canShareFiles) {
      try {
        await navigator.share({ files: [new File([blob], name, { type: 'text/csv' })], title: state.settings.title || 'SplitBot export' });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    downloadBlob(blob, name);
    toast(`Exported ${plural(state.expenses.length, 'expense')}`);
  }

  // ---------------------------------------------------------------- Deep links

  function applyRoute(fresh) {
    const r = pendingRoute;
    if (!r || !state) return;
    if (r.report) {
      pendingRoute = null;
      if (!isOpen($('sheet-totals'))) openTotals();
    } else if (r.edit) {
      const ex = state.expenses.find((e) => e.event_id === r.edit);
      if (ex) {
        pendingRoute = null;
        if (!isOpen($('sheet-expense'))) openEditor(ex);
      } else if (fresh) {
        pendingRoute = null;
        toast('That expense was deleted or no longer exists.', 'error');
      }
    } else if (r.bill) {
      if (state.bills.some((b) => b.bill_id === r.bill)) {
        pendingRoute = null;
        if (!isOpen($('sheet-bill'))) openBill(r.bill);
      } else if (fresh) {
        pendingRoute = null;
        toast('That bill no longer exists.', 'error');
      }
    } else {
      pendingRoute = null;
    }
  }

  // ---------------------------------------------------------------- Events

  // ---------------------------------------------------------------- Home-screen app
  // Telegram can't open a Mini App with no internet, so offline use comes from the same app
  // added to the home screen. Its link carries this person's device key (iPhone keeps a
  // home-screen app's storage apart from Safari's), and the manifest has no start_url so
  // the home screen keeps that link.

  const ua = navigator.userAgent || '';
  const tgPlatform = String(launch.tgWebAppPlatform || '');
  const isIOS = tgPlatform === 'ios' || /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const isAndroid = /^android/.test(tgPlatform) || /Android/i.test(ua);
  const isIOSSafari = isIOS && /Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA\/|YaBrowser/.test(ua);
  const onPhone = /^(ios|android)/.test(tgPlatform) || (!/^(tdesktop|macos|web)/.test(tgPlatform) && (isIOS || isAndroid));
  const TIP_KEY = 'splitbot_install_tip_hidden_v1';
  let installEvt = null;   // Chrome's own install prompt, when it offers one
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvt = e;
  });

  function homeUrl() {
    const q = new URLSearchParams({ api: apiUrl, group: groupId, k: deviceKey() });
    return location.origin + location.pathname + '?' + q.toString();
  }
  function installTip() {
    if (!apiUrl || !(inTelegram || appOnly) || standalone || !onPhone || !deviceKey()) return false;
    try { return !localStorage.getItem(TIP_KEY); } catch (err) { return false; }
  }
  function hideInstallTip() {
    try { localStorage.setItem(TIP_KEY, '1'); } catch (err) { /* shows again next time */ }
    renderNotes();
    toast('You can add SplitBot to your home screen any time from Settings.');
  }

  function openInstall() {
    const steps = [];
    const go = $('install-go');
    const copy = $('install-copy');
    go.hidden = true;
    copy.hidden = true;
    $('install-note').hidden = true;
    go.onclick = null;
    const share = 'Tap <b>Share</b> <span class="kbd">⬆︎</span> in the toolbar, then <b>Add to Home Screen</b> and <b>Add</b>.';
    if (standalone) {
      steps.push("You're in the home-screen app already. It opens with no internet; anything you add offline is sent once you're back online.");
    } else if (apiUrl && !deviceKey()) {
      steps.push("This needs the latest SplitBot. Ask whoever set up SplitBot to update its Apps Script, then open SplitBot from your Telegram group again.");
    } else if (inTelegram) {
      steps.push(`Tap <b>${isIOS ? 'Open in Safari' : 'Open in browser'}</b> below.`);
      steps.push(isIOS ? share : 'Tap <b>⋮</b> at the top right, then <b>Add to Home screen</b> (or <b>Install app</b>).');
      steps.push('Open SplitBot from the new icon. It works with no internet.');
      go.textContent = isIOS ? 'Open in Safari' : 'Open in browser';
      go.hidden = false;
      go.onclick = () => {
        if (tg && typeof tg.openLink === 'function') tg.openLink(homeUrl() + '#install', { try_instant_view: false });
        else window.open(homeUrl() + '#install', '_blank');
      };
      copy.hidden = false;
      steps.push('Opens inside Telegram instead? Tap <b>Copy link</b> and paste it into ' + (isIOS ? 'Safari' : 'Chrome') + '.');
    } else if (isIOS) {
      if (isIOSSafari) {
        // WhatsApp shows links in its own window, which can't add to the home screen.
        if (appOnly) steps.push('Opened it from WhatsApp? First tap <b>Open in Safari</b> (the compass at the bottom right).');
        steps.push(share);
      }
      else {
        steps.push('Tap <b>Share</b>, then <b>Add to Home Screen</b>.');
        steps.push("Don't see it? Tap <b>Copy link</b>, open Safari and paste it there.");
        copy.hidden = false;
      }
      steps.push('Open SplitBot from the new icon. It works with no internet.');
    } else if (isAndroid) {
      if (installEvt) {
        steps.push('Tap <b>Add to home screen</b> below.');
        go.textContent = 'Add to home screen';
        go.hidden = false;
        go.onclick = () => {
          const e = installEvt;
          installEvt = null;
          e.prompt();
          if (e.userChoice) e.userChoice.then((c) => { if (c && c.outcome === 'accepted') closeLayer($('sheet-install')); }).catch(() => {});
        };
      } else {
        steps.push('Tap <b>⋮</b> at the top right, then <b>Add to Home screen</b> (or <b>Install app</b>).');
      }
      steps.push('Open SplitBot from the new icon. It works with no internet.');
    } else {
      steps.push('In Chrome or Edge, click the install icon at the right of the address bar (or <b>⋮</b> → <b>Install SplitBot</b>). In Safari on a Mac, choose <b>File → Add to Dock</b>.');
      steps.push('On your phone it works best: open SplitBot there from your Telegram group and tap <b>Add to home screen</b>.');
    }
    $('install-steps').innerHTML = steps.map((t) => `<li>${t}</li>`).join('');
    $('install-note').hidden = copy.hidden;
    openLayer($('sheet-install'));
  }

  // ---- Invite with a link: joining the Telegram group with it puts someone in the splits.
  const inviteLinks = {};
  async function toggleInvite() {
    const btn = $('invite-btn');
    const open = btn.getAttribute('aria-expanded') === 'true';
    if (open) {
      btn.setAttribute('aria-expanded', 'false');
      $('invite-panel').hidden = true;
      $('invite-admin').hidden = true;
      return;
    }
    clearSheetError('settings-error');
    const gid = state.group_id || groupId;
    if (!inviteLinks[gid]) {
      if (apiUrl && navigator.onLine === false) return sheetError('settings-error', 'Connect to the internet to get the invite link.');
      setBusy(btn, true);
      try {
        const r = await apiPost('invite_link', {});
        // Some networks block t.me (Chrome shows ERR_SSL_PROTOCOL_ERROR); telegram.me is the same
        // link on Telegram's other address, and the Telegram app opens both.
        inviteLinks[gid] = String(r.link || '').replace(/^https?:\/\/t\.me\//i, 'https://telegram.me/');
      } catch (err) {
        if (err.status === 409) {
          btn.setAttribute('aria-expanded', 'true');
          $('invite-admin').hidden = false;
        } else {
          sheetError('settings-error', err.status === 0 ? "Couldn't reach SplitBot. Try again." : err.message);
        }
        return;
      } finally {
        setBusy(btn, false);
      }
    }
    $('invite-link').value = inviteLinks[gid];
    btn.setAttribute('aria-expanded', 'true');
    $('invite-admin').hidden = true;
    $('invite-panel').hidden = false;
    haptic('light');
  }
  function inviteText() {
    return `Join “${state.settings.title || 'our group'}” on Telegram so SplitBot can split our expenses with you:`;
  }
  async function shareInvite() {
    const link = $('invite-link').value;
    if (!link) return;
    // In Telegram, its own share list (any chat or contact); elsewhere the phone's share sheet.
    if (inTelegram && tg && typeof tg.openTelegramLink === 'function') {
      return tg.openTelegramLink('https://t.me/share/url?url=' + encodeURIComponent(link) + '&text=' + encodeURIComponent(inviteText()));
    }
    if (navigator.share) {
      try {
        return await navigator.share({ text: inviteText() + ' ' + link });
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    copyInvite();
  }
  async function copyInvite() {
    const box = $('invite-link');
    try {
      await navigator.clipboard.writeText(box.value);
      haptic('light');
      return toast('Invite link copied');
    } catch (err) { /* no clipboard access here */ }
    box.focus();
    box.select();
    toast('Press and hold the link to copy it.');
  }

  async function copyHomeLink() {
    const url = homeUrl();
    let ok = false;
    try {
      await navigator.clipboard.writeText(url);
      ok = true;
    } catch (err) { /* no clipboard access here */ }
    if (ok) return toast('Link copied. Paste it into ' + (isIOS ? 'Safari' : 'your browser') + '.');
    // No clipboard: show the link to copy by hand.
    const li = document.createElement('li');
    li.innerHTML = '<input class="install-link" readonly aria-label="Your SplitBot link">';
    $('install-steps').appendChild(li);
    const box = li.querySelector('input');
    box.value = url;
    box.focus();
    box.select();
    toast('Press and hold the link to copy it.');
  }

  function renderPhoneStatus() {
    const el = $('settings-sync');
    if (!el) return;
    const n = waitingOps().length;
    const failed = ops.filter((o) => o.failed).length;
    let t = standalone ? 'This is the home-screen app. It opens with no internet.' : 'Add SplitBot to your home screen to open it with no internet.';
    if (n) t += ` ${plural(n, 'change')} ${n === 1 ? 'is' : 'are'} waiting to be sent.`;
    else if (apiUrl && !failed) t += ' Everything you added has been sent.';
    if (failed) t += ` ${plural(failed, 'change')} couldn't be saved: see the top of the home screen.`;
    el.textContent = t;
    $('install-btn').hidden = standalone || !apiUrl;
  }

  function wire() {
    // iOS only shows :active press states when a touch listener exists.
    document.addEventListener('touchstart', () => {}, { passive: true });

    document.addEventListener('click', (e) => {
      const t = e.target;
      const ext = t.closest('a[data-external]');
      if (ext && inTelegram && tg && typeof tg.openLink === 'function') {
        e.preventDefault();
        tg.openLink(ext.href);
        return;
      }
      const closer = t.closest('[data-close]');
      if (closer) {
        const d = closer.closest('dialog');
        if (d) closeLayer(d);
        return;
      }
      const fix = t.closest('[data-op-fix]');
      if (fix) return fixOp(Number(fix.dataset.opFix));
      const drop = t.closest('[data-op-drop]');
      if (drop) return discardOp(Number(drop.dataset.opDrop));
      if (t.closest('[data-sync-now]')) {
        if (!pumping) {
          retryDelay = 0;
          if (navigator.onLine === false) toast("You're offline. It's sent by itself once you're back online.");
          else pump();
        }
        return;
      }
      if (t.closest('[data-install-hide]')) return hideInstallTip();
      if (t.closest('[data-install]')) return openInstall();
      const opener = t.closest('[data-open]');
      if (opener) {
        const what = opener.dataset.open;
        if (what === 'add') openEditor(null);
        else if (what === 'settings') openSettings();
        else if (what === 'balances') openBalances();
        else if (what === 'settle') openSettle();
        return;
      }
      const bill = t.closest('[data-bill]');
      if (bill && state) {
        if (!openBill(bill.dataset.bill)) toast('That bill no longer exists.', 'error');
      }
    });

    document.querySelectorAll('dialog').forEach((d) => {
      d.addEventListener('cancel', (e) => {
        e.preventDefault();
        closeTop();
      });
      // Closed by the browser itself (e.g. a second Escape): keep the stack in step.
      d.addEventListener('close', () => {
        const L = layers.find((l) => l.el === d);
        if (L && !d.open) finishClose(L);
      });
      bindSheetDrag(d);
    });

    $('fab-add').addEventListener('click', () => {
      haptic('medium');
      openEditor(null);
    });
    $('settings-btn').addEventListener('click', () => state && openSettings());
    $('chip-settle').addEventListener('click', () => state && openSettle());
    $('more-btn').addEventListener('click', () => state && openLayer($('sheet-more')));
    // Each item in More replaces More, so Back leads straight home.
    const fromMore = (fn) => (e) => {
      if (!state) return;
      closeLayer($('sheet-more'), { instant: true });
      fn(e);
    };
    $('chip-balances').addEventListener('click', fromMore(openBalances));
    $('chip-totals').addEventListener('click', fromMore(openTotals));
    $('chip-activity').addEventListener('click', fromMore(openActivity));
    $('activity-more').addEventListener('click', () => { activityLimit += 150; renderActivity(); });
    $('chip-export').addEventListener('click', (e) => exportCsv(e.currentTarget));
    $('export-csv-btn').addEventListener('click', (e) => exportCsv(e.currentTarget));
    $('app-error-retry').addEventListener('click', () => { hideBanner(); refresh(); });
    $('app-error-close').addEventListener('click', hideBanner);
    $('gate-retry').addEventListener('click', () => { if (gateAction) gateAction(); });

    // Search (debounced so typing stays smooth with hundreds of rows)
    const sb = $('search-btn');
    sb.addEventListener('click', () => {
      closeLayer($('sheet-more'), { instant: true });
      $('search-bar').hidden = false;
      sb.setAttribute('aria-expanded', 'true');
      $('feed-search').focus();
    });
    $('search-close').addEventListener('click', () => {
      $('search-bar').hidden = true;
      sb.setAttribute('aria-expanded', 'false');
      if (!searchQuery && !$('feed-search').value) return;
      searchQuery = '';
      $('feed-search').value = '';
      renderFeed();
    });
    let searchTimer = 0;
    $('feed-search').addEventListener('input', (e) => {
      clearTimeout(searchTimer);
      const v = e.target.value;
      searchTimer = setTimeout(() => {
        searchQuery = v;
        feedLimit = 80;
        if (state) renderFeed();
      }, 120);
    });
    $('feed-search').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        sb.click();
        sb.focus();
      }
    });

    $('feed').addEventListener('click', (e) => {
      if (e.target.closest('#feed-more')) {
        feedLimit += 80;
        renderFeed();
        return;
      }
      const row = e.target.closest('.feed-row');
      if (!row) return;
      if (row.getAttribute('aria-disabled') === 'true') return toast('Still saving this one…');
      openDetail(row.dataset.key);
    });

    // Detail
    $('detail-edit').addEventListener('click', () => {
      const it = findItem(detailKey);
      if (it && detailKey[0] === 'e') openEditor(it);
    });
    $('detail-delete').addEventListener('click', () => {
      $('detail-delete').hidden = true;
      $('detail-confirm').hidden = false;
      haptic('warning');
      $('detail-delete-cancel').focus();
    });
    $('detail-delete-cancel').addEventListener('click', () => {
      $('detail-confirm').hidden = true;
      $('detail-delete').hidden = false;
      $('detail-delete').focus();
    });
    $('detail-delete-confirm').addEventListener('click', deleteFromDetail);

    // Expense form
    $('expense-form').addEventListener('submit', (e) => {
      e.preventDefault();
      saveExpense();
    });
    $('exp-desc').addEventListener('input', (e) => {
      draft.desc = e.target.value;
      if (draft.catAuto) {
        const c = guessCategory(draft.desc);
        if (c !== draft.category) {
          draft.category = c;
          paintEditor();
        }
      }
      if (draftTried) e.target.setAttribute('aria-invalid', String(!e.target.value.trim()));
    });
    $('exp-desc').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        $('exp-amount').focus();
      }
    });
    $('exp-amount').addEventListener('input', (e) => {
      draft.amount = e.target.value;
      if (draftTried) e.target.setAttribute('aria-invalid', String(Boolean(parseMoney(draft.amount).error)));
      paintEditor();
    });
    $('exp-currency').addEventListener('change', (e) => {
      draft.currency = e.target.value;
      if (draft.currency !== baseCur() && draft.mode !== 'equal') {
        draft.mode = 'equal';
        toast('Other currencies are split equally');
      }
      paintEditor();
    });
    $('exp-cat-btn').addEventListener('click', openCategory);
    $('exp-payer-btn').addEventListener('click', openPayer);
    $('exp-split-btn').addEventListener('click', openSplit);
    $('exp-with').addEventListener('click', openSplit);
    $('payer-list').addEventListener('click', (e) => {
      const b = e.target.closest('[data-payer]');
      if (!b) return;
      draft.fromKitty = b.dataset.payer === FUND_ID;
      if (!draft.fromKitty) draft.payer = b.dataset.payer;
      else if (!memberOf(draft.payer)) draft.payer = me() || (pickable()[0] || {}).id || '';
      haptic('select');
      document.querySelectorAll('#payer-list [data-payer]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
      paintEditor();
      closeLayer($('sheet-payer'));
    });
    $('cat-grid').addEventListener('click', (e) => {
      const b = e.target.closest('[data-cat]');
      if (!b) return;
      draft.category = b.dataset.cat;
      draft.catAuto = false;
      haptic('select');
      paintEditor();
      closeLayer($('sheet-category'));
    });

    // Split options
    document.querySelectorAll('#sheet-split [role="tab"]').forEach((tab) => {
      tab.addEventListener('click', () => {
        if (tab.disabled || draft.mode === tab.dataset.mode) return;
        const prev = draft.mode;
        draft.mode = tab.dataset.mode;
        // Start each mode from something sensible instead of blanks.
        const amt = parseMoney(draft.amount);
        const inc = memberIds().filter((id) => draft.included.indexOf(id) !== -1);
        if (draft.mode !== 'equal' && prev !== draft.mode && inc.length) {
          draft.values = {};
          if (draft.mode === 'exact' && amt.paise) {
            const s = splitEqual(amt.paise, inc);
            inc.forEach((id) => { draft.values[id] = toInput(s[id]); });
          } else if (draft.mode === 'percent') {
            const s = splitEqual(10000, inc);
            inc.forEach((id) => { draft.values[id] = String(s[id] / 100); });
          } else if (draft.mode === 'shares') {
            inc.forEach((id) => { draft.values[id] = '1'; });
          }
        }
        haptic('select');
        paintSplit(true);
      });
      tab.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        const tabs = Array.from(document.querySelectorAll('#sheet-split [role="tab"]:not(:disabled)'));
        const i = tabs.indexOf(tab);
        const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
        next.focus();
        next.click();
      });
    });
    $('split-list').addEventListener('change', (e) => {
      const inc = e.target.dataset.inc;
      if (!inc) return;
      const on = e.target.checked;
      draft.included = memberIds().filter((id) => (id === inc ? on : draft.included.indexOf(id) !== -1));
      haptic('select');
      paintSplitStatus();
    });
    $('split-list').addEventListener('input', (e) => {
      const id = e.target.dataset.val;
      if (!id) return;
      draft.values[id] = e.target.value;
      paintSplitStatus();
    });
    $('split-all').addEventListener('click', () => {
      const all = everyoneIds().every((id) => draft.included.indexOf(id) !== -1);
      draft.included = all ? [] : everyoneIds();
      haptic('select');
      paintSplit(true);
    });
    $('split-done').addEventListener('click', splitDone);
    $('sheet-split').addEventListener('close', () => draft && paintEditor());

    // Settle up and Why?
    $('settle-list').addEventListener('click', (e) => {
      const recv = e.target.closest('[data-receive]');
      if (recv) return markReceived(recv.dataset.receive, recv);
      const why = e.target.closest('[data-why]');
      if (why) openWhy(why.dataset.why);
    });
    $('why-record').addEventListener('click', recordFromWhy);

    // Balances
    $('balance-list').addEventListener('click', (e) => {
      const row = e.target.closest('[data-bal]');
      if (!row) return;
      const id = row.dataset.bal;
      const open = !expandedBalances.has(id);
      if (open) expandedBalances.add(id);
      else expandedBalances.delete(id);
      row.setAttribute('aria-expanded', String(open));
      $(row.getAttribute('aria-controls')).hidden = !open;
      $('balance-list')._html = '';
    });
    document.querySelectorAll('input[data-setting]').forEach((input) => {
      input.addEventListener('change', () => toggleSetting(input));
    });

    // Totals
    $('download-card-btn').addEventListener('click', async () => {
      if (!$('trip-card-svg')) return;
      try {
        downloadBlob(await cardPngBlob(), 'trip-summary.png');
      } catch (err) {
        downloadBlob(new Blob([new XMLSerializer().serializeToString($('trip-card-svg'))], { type: 'image/svg+xml;charset=utf-8' }), 'trip-summary.svg');
      }
    });
    const shareBtn = $('share-card-btn');
    shareBtn.hidden = !canShareFiles;
    shareBtn.addEventListener('click', async () => {
      try {
        const file = new File([await cardPngBlob()], 'trip-summary.png', { type: 'image/png' });
        await navigator.share({ files: [file], title: state.settings.title || 'Trip summary' });
      } catch (err) {
        if (err && err.name !== 'AbortError') toast('Sharing failed: ' + err.message, 'error');
      }
    });

    // Settings
    $('title-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const v = $('title-input').value.trim();
      if (!v) {
        sheetError('settings-error', 'Give the group a name.');
        haptic('error');
        return $('title-input').focus();
      }
      clearSheetError('settings-error');
      if (v === state.settings.title) return;
      $('title-input').blur();
      mutate('update_settings', { settings: { title: v } }, { optimistic: true, success: 'Group renamed', toast: true });
    });
    $('applink-btn').addEventListener('click', makeAppLink);
    $('applink-wa').addEventListener('click', sendAppLinkWhatsApp);
    $('applink-share').addEventListener('click', shareAppLink);
    $('applink-same').addEventListener('click', (e) => {
      const b = e.target.closest('[data-person]');
      if (b) joinAppPerson(b.dataset.person);
    });
    $('member-list').addEventListener('click', (e) => {
      const b = e.target.closest('[data-member]');
      if (b) openMember(b.dataset.member);
    });
    $('member-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = $('new-member-name');
      const name = input.value.trim();
      if (!name) {
        sheetError('settings-error', 'Type the name of the person to add.');
        haptic('error');
        return input.focus();
      }
      if (state.members.some((m) => !m.left && m.name.trim().toLowerCase() === name.toLowerCase())) {
        sheetError('settings-error', `${name} is already in this group.`);
        haptic('error');
        return input.focus();
      }
      clearSheetError('settings-error');
      const ok = await mutate('add_member', { name }, {
        button: e.submitter || e.target.querySelector('button'), success: `${name} added`, toast: true,
        onError: (msg) => sheetError('settings-error', msg)
      });
      if (ok) input.value = '';
    });
    $('budget-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const raw = $('budget-input').value.trim();
      let paise = 0;
      if (raw) {
        const v = parseMoney(raw);
        if (v.error && !v.zero) {
          sheetError('settings-error', 'Budget: ' + v.error.toLowerCase());
          haptic('error');
          return $('budget-input').focus();
        }
        paise = v.paise || 0;
      }
      clearSheetError('settings-error');
      $('budget-input').blur();
      mutate('update_settings', { settings: { budget_paise: paise } }, { optimistic: true, success: paise ? `Budget set to ${fmt(paise)}` : 'Budget cleared', toast: true });
    });
    $('invite-btn').addEventListener('click', toggleInvite);
    $('invite-share').addEventListener('click', shareInvite);
    $('invite-copy').addEventListener('click', copyInvite);
    $('photo-btn').addEventListener('click', () => $('photo-input').click());
    $('photo-input').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      let photo;
      try {
        photo = await shrinkPhoto(file);
      } catch (err) {
        sheetError('settings-error', 'That photo could not be opened. Try a different one.');
        haptic('error');
        return;
      }
      clearSheetError('settings-error');
      mutate('update_settings', { settings: { photo } }, {
        optimistic: true, success: 'Group photo updated', toast: true,
        onError: (msg) => sheetError('settings-error', msg)
      });
    });
    $('photo-remove').addEventListener('click', () => {
      haptic('medium');
      mutate('update_settings', { settings: { photo: '' } }, { optimistic: true, success: 'Group photo removed', toast: true });
    });
    $('kitty-open').addEventListener('click', () => {
      openSettings();
      requestAnimationFrame(() => $('set-kitty-h').scrollIntoView({ block: 'start' }));
    });
    $('kitty-list').addEventListener('click', (e) => {
      const del = e.target.closest('[data-topup-del]');
      if (del) return removeTopup(del.dataset.topupDel);
      const b = e.target.closest('[data-topup]');
      if (!b) return;
      clearSheetError('settings-error');
      editTopup = b.dataset.topup;
      renderFund();
    });
    $('kitty-list').addEventListener('submit', (e) => {
      const f = e.target.closest('[data-topup-form]');
      if (!f) return;
      e.preventDefault();
      saveTopup(f.dataset.topupForm, $('topup-amt').value);
    });
    $('kitty-list').addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && editTopup) {
        e.stopPropagation();
        e.preventDefault();
        editTopup = '';
        renderFund();
      }
    });
    $('kitty-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = parseMoney($('kitty-amt').value);
      if (v.error) {
        sheetError('settings-error', 'Group fund: ' + v.error.toLowerCase());
        haptic('error');
        return $('kitty-amt').focus();
      }
      clearSheetError('settings-error');
      const mid = $('kitty-member').value;
      const ok = await mutate('kitty_add', { member_id: mid, amount: v.paise / 100 }, {
        button: e.submitter || e.target.querySelector('button'), success: `${fmt(v.paise)} put in the group fund`, toast: true,
        onError: (msg) => sheetError('settings-error', msg)
      });
      if (ok) $('kitty-amt').value = '';
    });
    $('import-csv-btn').addEventListener('click', async (e) => {
      const csv = $('csv-paste').value.trim();
      if (!csv) {
        sheetError('settings-error', 'Paste a CSV first. It needs a header row like Date,Description,Category,Cost,Currency, then one column per person.');
        haptic('error');
        return $('csv-paste').focus();
      }
      clearSheetError('settings-error');
      const before = state.expenses.length;
      const ok = await mutate('import_csv', { csv }, {
        button: e.currentTarget,
        onError: (msg) => sheetError('settings-error', msg),
        onSuccess: () => toast(`Imported ${plural(Math.max(0, state.expenses.length - before), 'expense')}`)
      });
      if (ok) $('csv-paste').value = '';
    });

    // Member
    $('upi-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const v = $('upi-input').value.trim();
      if (v && !/^[\w.\-]{2,}@[A-Za-z][\w]{1,}$/.test(v)) {
        sheetError('member-error', 'That does not look like a UPI ID. It should be like name@okbank.');
        haptic('error');
        return $('upi-input').focus();
      }
      clearSheetError('member-error');
      $('upi-input').blur();
      mutate('update_member', { member_id: memberId, upi_id: v }, { optimistic: true, success: v ? 'UPI ID saved' : 'UPI ID removed', toast: true });
    });
    $('rule-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const rule = $('rule-text').value.trim().toLowerCase();
      if (!rule) {
        sheetError('member-error', 'Type a rule, like “no drinks”.');
        haptic('error');
        return $('rule-text').focus();
      }
      clearSheetError('member-error');
      const m = memberOf(memberId);
      const rules = ((m && m.rules) || []).filter((r) => r !== rule).concat(rule);
      $('rule-text').value = '';
      mutate('update_member', { member_id: memberId, rules }, { optimistic: true, success: 'Rule added', toast: true });
    });
    $('rules-list').addEventListener('click', (e) => {
      const b = e.target.closest('[data-rule]');
      if (!b) return;
      const m = memberOf(memberId);
      const rules = ((m && m.rules) || []).filter((r) => r !== b.dataset.rule);
      haptic('light');
      mutate('update_member', { member_id: memberId, rules }, { optimistic: true, success: 'Rule removed', toast: true });
    });

    // Bill
    $('bill-claimer').addEventListener('change', () => {
      $('bill-items')._html = '';
      renderBill();
    });
    $('bill-items').addEventListener('click', (e) => {
      const b = e.target.closest('[data-item]');
      if (!b || b.disabled) return;
      const claimed = b.getAttribute('aria-pressed') !== 'true';
      haptic('select');
      mutate('bill_claim', { bill_id: billId, item_id: b.dataset.item, member_id: $('bill-claimer').value, claimed }, {
        optimistic: true, haptic: false,
        onError: (msg) => sheetError('bill-error', msg)
      });
    });
    $('bill-actions').addEventListener('click', (e) => {
      const view = e.target.closest('[data-open-expense]');
      if (view) {
        const key = 'e:' + view.dataset.openExpense;
        if (findItem(key)) openDetail(key);
        else toast('That expense was deleted.', 'error');
        return;
      }
      const fin = e.target.closest('#bill-finalize');
      if (!fin) return;
      const b = state.bills.find((x) => x.bill_id === billId);
      if (b && !(b.items || []).some((it) => (it.claimed_by || []).length)) {
        sheetError('bill-error', 'Tap at least one item first, so SplitBot knows who had what.');
        haptic('error');
        return;
      }
      clearSheetError('bill-error');
      mutate('bill_finalize', { bill_id: billId }, {
        button: fin, success: 'Bill saved to expenses', toast: true,
        onError: (msg) => sheetError('bill-error', msg)
      });
    });

    // Keep focused fields above the keyboard.
    document.addEventListener('focusin', (e) => {
      const el = e.target;
      if (!el.matches || !el.matches('input:not([type="checkbox"]), textarea')) return;
      setTimeout(() => {
        if (document.activeElement === el) el.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      }, 300);
    });

    window.addEventListener('hashchange', () => {
      const r = routeFromUrl();
      if (r) {
        pendingRoute = r;
        applyRoute(true);
      }
    });
    window.addEventListener('online', () => {
      if (!apiUrl || !groupId) return;
      retryDelay = 0;
      if (!server) {
        if (loadError) retryBoot();
      } else {
        pump();
        refresh();
      }
    });
    window.addEventListener('offline', () => {
      if (server && apiUrl) showBanner(offlineText(timeFmt.format(new Date(lastSync))), { warn: true });
      if (state) renderNotes();
    });
    document.addEventListener('visibilitychange', () => {
      if (!apiUrl || !server) return;
      if (document.visibilityState === 'hidden') return askBgSync();
      if (ops.some((o) => !o.failed && o.oid)) pump();
      if (Date.now() - lastSync > 30000) refresh();
    });
    // While the app is on screen, what others add shows up within about 20 seconds.
    setInterval(() => {
      if (apiUrl && server && document.visibilityState === 'visible' && navigator.onLine !== false && Date.now() - lastSync > 15000) refresh(true);
    }, 20000);
    $('groups-btn').addEventListener('click', () => openGroups());
    // A personal link is for one group: no Groups screen to go back to.
    $('leave-btn').addEventListener('click', () => paintDanger(dangerKind === 'leave' ? '' : 'leave'));
    $('delete-group-btn').addEventListener('click', () => paintDanger(dangerKind === 'delete' ? '' : 'delete'));
    $('danger-cancel').addEventListener('click', () => paintDanger(''));
    $('remove-btn').addEventListener('click', () => {
      removeOpen = true;
      renderMember();
      $('remove-confirm').scrollIntoView({ block: 'nearest', behavior: motionOff() ? 'auto' : 'smooth' });
    });
    $('remove-cancel').addEventListener('click', () => { removeOpen = false; renderMember(); });
    $('remove-go').addEventListener('click', runRemove);
    $('danger-go').addEventListener('click', runDanger);
    $('rejoin-btn').addEventListener('click', (e) => mutate('rejoin_group', {}, { button: e.currentTarget, success: 'You are back in the group', toast: true }));
    $('groups-list').addEventListener('click', (e) => {
      const row = e.target.closest('[data-group]');
      if (row) switchGroup(row.dataset.group);
    });
    $('install-btn').addEventListener('click', openInstall);
    $('install-copy').addEventListener('click', copyHomeLink);
    if ('serviceWorker' in navigator) {
      // The background sender hands over to the open app instead of sending twice.
      navigator.serviceWorker.addEventListener('message', (e) => {
        if (e.data && e.data.type === 'splitbot-sync' && server) {
          pump();
          sendOtherGroups();
        }
      });
    }
  }

  // ---------------------------------------------------------------- Boot

  function gateNoGroup() {
    showGate('Open SplitBot from your group', 'Tap \u{1F4CA} Open under any expense the bot posts in your Telegram group.', 'SplitBot needs to know which group to show.');
  }

  function boot() {
    // A new launch of the home-screen app hides the page until its first screen (Groups or a
    // group) is in place; see the script in app.html.
    setTimeout(() => document.documentElement.classList.remove('fresh'), 0);
    // Telegram's loading screen goes away now, not when telegram.org's script finally arrives.
    if (inTelegram) {
      tgPost('web_app_ready');
      tgPost('web_app_expand');
    }
    setupTelegram();
    wire();
    if (document.readyState === 'complete') loadTelegramScript();
    else window.addEventListener('load', loadTelegramScript);
    registerWorker();
    if (!apiUrl && inTelegram && !isDemoQuery) {
      return showGate('Almost set up',
        'This app link is missing its server address. Open your Google Sheet → Split → Check Bot Status and set the Mini App link it shows in @BotFather (Bot Settings → Configure Mini App).');
    }
    if (!groupId) return gateNoGroup();
    if (isDemo) {
      setServer(clone(loadDemoStore()));
      openHome();
      return;
    }
    loadOutbox();
    loadGroups();
    const cached = readCache();
    if (cached) setServer(cached.s, { cached: true, time: cached.t });
    openHome();
    if (location.hash === '#install' && !standalone) {
      // Opened from "Add to home screen" in Telegram: keep the link clean for the home screen.
      try { history.replaceState(null, '', location.pathname + location.search); } catch (err) { /* ignore */ }
      openInstall();
    }
    if (!navigator.onLine && cached) {
      showBanner(offlineText(timeFmt.format(new Date(cached.t))), { retry: true, warn: true });
      loadError = new ApiError('offline', 0);
      if (ops.length) pump();
      return;
    }
    refresh();
    // Kept changes go first: each answer brings the whole group back anyway.
    if (ops.some((o) => !o.failed)) pump();
  }

  // The service worker keeps a copy of the app on this phone so it opens with no internet,
  // and checks for a new version in the background.
  function registerWorker() {
    if (!('serviceWorker' in navigator) || !/^https?:$/.test(location.protocol) || params.get('nosw') === '1') return;
    const go = () => navigator.serviceWorker.register('sw.js').catch(() => { /* private mode etc.: works online only */ });
    if (document.readyState === 'complete') go();
    else window.addEventListener('load', go);
  }

  boot();
})();
