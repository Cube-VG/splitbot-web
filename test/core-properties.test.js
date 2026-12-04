// Property-based (seeded fuzz) and example tests for the money core:
// Money splits/parsing, Ledger.reduceGroup/totals, Simplify.settlePlan, Splitwise CSV round trip.
const test = require('node:test');
const assert = require('node:assert/strict');

const Money = require('../gas-lib/01_Money.js');
const Ledger = require('../gas-lib/02_Ledger.js');
const Simplify = require('../gas-lib/03_Simplify.js');
const ImportExport = require('../gas-lib/05_ImportExport.js');

const RUNS = Number(process.env.FUZZ_RUNS || 300);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRng(seed) {
  const r = mulberry32(seed);
  const rng = {
    next: r,
    int: (lo, hi) => lo + Math.floor(r() * (hi - lo + 1)),
    pick: (arr) => arr[Math.floor(r() * arr.length)],
    chance: (p) => r() < p,
    subset: (arr) => {
      const out = arr.filter(() => r() < 0.6);
      return out.length ? out : [rng.pick(arr)];
    }
  };
  return rng;
}

const NAMES = ['Rahul', 'Priya', 'Amit', 'Riya', 'Sneha', 'Vikram', 'Ananya', 'Kabir', 'राहुल', 'प्रिया', 'Dev, Jr.', 'O"Neil'];

/** Random group of 2–8 members with a random history of every ledger event type. */
function genGroup(rng, gid) {
  const n = rng.int(2, 8);
  const ids = [];
  const events = [];
  let ts = Date.UTC(2026, 10, 1);
  let seq = 0;
  const push = (ev) => {
    ts += rng.int(1, 6) * 3600000;
    const full = Object.assign({ event_id: gid + '_' + (seq++), group_id: gid, ts }, ev);
    events.push(full);
    return full;
  };
  const names = NAMES.slice().sort(() => rng.next() - 0.5).slice(0, n);
  for (let i = 0; i < n; i++) {
    // Mix Telegram-style numeric ids (integer-like object keys) and offline ids.
    const offline = rng.chance(0.3);
    const id = offline ? 'off_' + i : String(rng.int(100000, 999999) * 10 + i);
    ids.push(id);
    const payload = { id, name: names[i], is_offline: offline };
    if (rng.chance(0.2)) payload.active_days = [rng.int(1, 3), rng.int(3, 6)];
    push({ type: 'member_join', actor_id: id, payload });
  }

  const expenses = [];
  const payments = [];
  const kitties = [];
  const undoable = [];
  const steps = rng.int(3, 45);
  for (let s = 0; s < steps; s++) {
    const roll = rng.next();
    if (roll < 0.40) {
      const amount = rng.chance(0.2) ? rng.int(1, 99) : rng.int(100, 800000);
      const who = rng.subset(ids);
      let shares;
      const mode = rng.int(0, 3);
      if (mode === 0) shares = Money.splitEqual(amount, who);
      else if (mode === 1) {
        const w = {};
        who.forEach((id) => { w[id] = rng.int(1, 5); });
        shares = Money.splitByWeights(amount, w);
      } else if (mode === 2) {
        // Exact amounts that do not quite add up (FX rounding of each share, a typo).
        shares = Money.splitEqual(amount, who);
        const k = rng.pick(who);
        shares[k] = Math.max(0, shares[k] + rng.int(-3, 3));
      } else {
        shares = {};
        let left = amount;
        who.forEach((id, i) => {
          const part = i === who.length - 1 ? left : rng.int(0, left);
          shares[id] = part;
          left -= part;
        });
      }
      const fromKitty = rng.chance(0.12);
      const payer = rng.pick(ids);
      const ev = push({
        type: 'expense', actor_id: payer,
        payload: { desc: 'Exp ' + s, category: rng.pick(['food', 'travel', 'Stay']), amount_paise: amount, payer_id: fromKitty ? '' : payer, shares, from_kitty: fromKitty }
      });
      expenses.push(ev.event_id);
      undoable.push(ev.event_id);
    } else if (roll < 0.55 && ids.length > 1) {
      const from = rng.pick(ids);
      const to = rng.pick(ids.filter((x) => x !== from));
      const ev = push({ type: 'payment', actor_id: to, payload: { from_id: from, to_id: to, amount_paise: rng.int(1, 300000), status: rng.chance(0.75) ? 'confirmed' : 'pending' } });
      payments.push(ev.event_id);
      undoable.push(ev.event_id);
    } else if (roll < 0.59 && payments.length) {
      push({ type: 'payment_confirm', ref_event_id: rng.pick(payments), payload: {} });
    } else if (roll < 0.67 && undoable.length) {
      const ev = push({ type: 'undo', ref_event_id: rng.pick(undoable), payload: {} });
      undoable.push(ev.event_id); // allow undo-of-undo
    } else if (roll < 0.71 && undoable.length) {
      push({ type: 'restore', ref_event_id: rng.pick(undoable), payload: {} });
    } else if (roll < 0.79 && expenses.length) {
      const kind = rng.int(0, 4);
      const payload = {};
      if (kind === 0) payload.amount_paise = rng.int(100, 500000); // amount-only edit
      if (kind === 1) {
        payload.amount_paise = rng.int(100, 500000);
        payload.shares = Money.splitEqual(payload.amount_paise, rng.subset(ids));
      }
      if (kind === 2) payload.payer_id = rng.pick(ids);
      if (kind === 3) payload.from_kitty = rng.chance(0.5);
      if (kind === 4) payload.msg_id = rng.int(1, 9999);
      push({ type: 'edit', ref_event_id: rng.pick(expenses), payload });
    } else if (roll < 0.86) {
      const ev = push({ type: 'kitty_add', actor_id: rng.pick(ids), payload: { member_id: rng.pick(ids), amount_paise: rng.int(100, 500000) } });
      kitties.push(ev.event_id);
      undoable.push(ev.event_id);
    } else if (roll < 0.89) {
      push({ type: 'group_settings', payload: rng.chance(0.5) ? { kitty_holder_id: rng.pick(ids) } : { simplify: rng.chance(0.5) } });
    } else if (roll < 0.92) {
      push({ type: 'member_update', payload: { id: rng.pick(ids), upi_id: 'x@upi', add_rule: 'no drinks' } });
    } else if (roll < 0.96) {
      const items = [];
      const nItems = rng.int(1, 4);
      for (let k = 0; k < nItems; k++) items.push({ id: 'i' + k, name: 'Item ' + k, amount_paise: rng.int(1000, 90000) });
      const sub = items.reduce((a, b) => a + b.amount_paise, 0);
      const bill = push({ type: 'bill_session', actor_id: ids[0], payload: { merchant: 'Shack', total_paise: sub + rng.int(-500, 5000), payer_id: rng.pick(ids), items } });
      items.forEach((it) => rng.subset(ids).forEach((m) => push({ type: 'bill_claim', ref_event_id: bill.event_id, payload: { bill_id: bill.event_id, item_id: it.id, member_id: m } })));
      const st = Ledger.reduceGroup(events, gid);
      const calc = Ledger.computeBillShares(st.billsById[bill.event_id]);
      const exp = push({ type: 'expense', actor_id: ids[0], payload: { desc: 'Shack', amount_paise: calc.total_paise, payer_id: st.billsById[bill.event_id].payer_id, shares: calc.shares, split_mode: 'items' } });
      expenses.push(exp.event_id);
      push({ type: 'bill_finalize', ref_event_id: bill.event_id, payload: { expense_event_id: exp.event_id } });
    } else if (events.length) {
      events.push(Object.assign({}, rng.pick(events))); // duplicated row (same event_id)
    }
  }
  return { gid, ids, events };
}

function sumNets(t) {
  return Object.keys(t).reduce((a, id) => a + t[id].net, 0);
}

function applyPlan(events, gid, plan, tag) {
  return events.concat(plan.map((p, i) => ({
    event_id: gid + '_' + tag + i, group_id: gid, type: 'payment', actor_id: p.to,
    payload: { from_id: p.from, to_id: p.to, amount_paise: p.amount * 100, status: 'confirmed', method: 'thumbs_up' }
  })));
}

/** Independent oracle: classic DFS for the minimum number of transfers settling integer balances. */
function minTransfersOracle(values) {
  const arr = values.filter((v) => v !== 0);
  function dfs(i) {
    while (i < arr.length && arr[i] === 0) i++;
    if (i === arr.length) return 0;
    let best = Infinity;
    for (let j = i + 1; j < arr.length; j++) {
      if (arr[j] * arr[i] < 0) {
        arr[j] += arr[i];
        best = Math.min(best, 1 + dfs(i + 1));
        arr[j] -= arr[i];
      }
    }
    return best;
  }
  return dfs(0);
}

function checkLedgerInvariants(st, label) {
  const t = Ledger.totals(st);
  for (const id of Object.keys(t)) {
    const r = t[id];
    for (const k of ['paid', 'share', 'sent', 'received', 'kitty_in', 'kitty_held_unspent', 'net']) {
      assert.ok(Number.isInteger(r[k]), `${label}: ${id}.${k} integer (${r[k]})`);
    }
    // Sign convention: paying for the group or sending a settlement raises your balance.
    assert.equal(r.net, r.paid + r.kitty_in - r.kitty_held_unspent - r.share + r.sent - r.received, `${label}: ${id} net formula`);
  }
  assert.equal(sumNets(t), 0, `${label}: nets sum to zero`);

  let spent = 0;
  for (const e of Ledger.activeExpenses(st)) {
    const s = Object.values(e.shares).reduce((a, b) => a + b, 0);
    // An expense nobody paid for (no payer, no logger, no kitty holder) creates no debts at all.
    if (e.from_kitty ? st.kitty.holder_id : e.payer_id) assert.equal(s, e.amount_paise, `${label}: ${e.event_id} shares add up`);
    spent += e.amount_paise;
  }
  assert.equal(Ledger.totalSpentPaise(st), spent, `${label}: totalSpentPaise`);
  assert.equal(st.kitty.balance_paise, st.kitty.total_in_paise - st.kitty.total_spent_paise);

  // Direct pairwise debts agree with balances for every member.
  const flow = {};
  for (const d of Simplify.directDebts(st)) {
    assert.ok(d.amount_paise > 0 && d.from !== d.to);
    flow[d.from] = (flow[d.from] || 0) - d.amount_paise;
    flow[d.to] = (flow[d.to] || 0) + d.amount_paise;
  }
  for (const id of Object.keys(t)) assert.equal(flow[id] || 0, t[id].net, `${label}: direct debts match ${id}`);
  return t;
}

function checkPlanShape(plan, label) {
  for (const p of plan) {
    assert.ok(Number.isInteger(p.amount) && p.amount > 0, `${label}: whole positive rupees`);
    assert.equal(p.amount_paise, p.amount * 100, `${label}: amount_paise consistent`);
    assert.notEqual(p.from, p.to);
  }
}

test('Property: random ledgers keep every invariant (zero-sum, net formula, shares, direct debts)', () => {
  for (let run = 0; run < RUNS; run++) {
    const rng = makeRng(1000 + run);
    const g = genGroup(rng, 'g' + run);
    const st = Ledger.reduceGroup(g.events, g.gid);
    checkLedgerInvariants(st, 'seed ' + (1000 + run));
    // Deterministic: reducing twice gives identical state.
    assert.deepEqual(Ledger.reduceGroup(g.events, g.gid), st);
  }
});

test('Property: simplified plan is minimal, settles everyone to under ₹1, and paying it empties the next plan', () => {
  for (let run = 0; run < RUNS; run++) {
    const seed = 5000 + run;
    const g = genGroup(makeRng(seed), 'g' + run);
    const st = Ledger.reduceGroup(g.events, g.gid);
    const t = Ledger.totals(st);
    const plan = Simplify.settlePlan(st, true);
    checkPlanShape(plan, 'seed ' + seed);

    if (Object.values(t).every((r) => Math.abs(r.net) < 100)) {
      assert.deepEqual(plan, [], `seed ${seed}: dust only → no payments`);
      continue;
    }
    const rounded = Simplify.roundNetsToRupees(t, st);
    const flow = {};
    for (const p of plan) {
      flow[p.from] = (flow[p.from] || 0) - p.amount;
      flow[p.to] = (flow[p.to] || 0) + p.amount;
    }
    for (const id of Object.keys(t)) {
      assert.ok(Math.abs(rounded[id] * 100 - t[id].net) < 100, `seed ${seed}: ${id} rounded by under ₹1`);
      assert.equal(flow[id] || 0, rounded[id], `seed ${seed}: ${id} fully settled by plan`);
    }
    // Only debtors pay and only creditors receive.
    for (const p of plan) assert.ok(rounded[p.from] < 0 && rounded[p.to] > 0, `seed ${seed}: direction`);
    // Fewest possible payments (checked against an independent exhaustive search).
    assert.equal(plan.length, minTransfersOracle(Object.values(rounded)), `seed ${seed}: minimal transfer count`);

    const after = Ledger.reduceGroup(applyPlan(g.events, g.gid, plan, 'settle'), g.gid);
    const t2 = checkLedgerInvariants(after, 'after plan ' + seed);
    for (const id of Object.keys(t2)) assert.ok(Math.abs(t2[id].net) < 100, `seed ${seed}: ${id} left with ${t2[id].net} paise`);
    assert.deepEqual(Simplify.settlePlan(after, true), [], `seed ${seed}: settled state stays settled`);
    assert.equal(Simplify.isSettled(after), true);
  }
});

test('Property: direct plan rounds each pair to the nearest rupee and paying it leaves nothing to chase', () => {
  for (let run = 0; run < RUNS; run++) {
    const seed = 9000 + run;
    const g = genGroup(makeRng(seed), 'g' + run);
    const st = Ledger.reduceGroup(g.events, g.gid);
    const raw = Simplify.directDebts(st);
    const plan = Simplify.settlePlan(st, false);
    checkPlanShape(plan, 'seed ' + seed);
    const expected = raw.map((d) => ({ from: d.from, to: d.to, amount: Math.floor((d.amount_paise + 49) / 100) })).filter((d) => d.amount > 0);
    assert.deepEqual(plan.map((p) => ({ from: p.from, to: p.to, amount: p.amount })).sort((a, b) => (a.from + a.to < b.from + b.to ? -1 : 1)),
      expected.sort((a, b) => (a.from + a.to < b.from + b.to ? -1 : 1)), `seed ${seed}: per-pair rounding`);
    const after = Ledger.reduceGroup(applyPlan(g.events, g.gid, plan, 'direct'), g.gid);
    checkLedgerInvariants(after, 'after direct ' + seed);
    for (const d of Simplify.directDebts(after)) assert.ok(d.amount_paise <= 50, `seed ${seed}: pair residual ${d.amount_paise}`);
    assert.deepEqual(Simplify.settlePlan(after, false), []);
  }
});

test('Property: undo = removal, undo+restore = original, double undo = single undo, undo of undo = original, duplicates ignored', () => {
  const netsOf = (events, gid) => {
    const t = Ledger.totals(Ledger.reduceGroup(events, gid));
    const out = {};
    Object.keys(t).forEach((id) => { if (t[id].net || t[id].paid || t[id].share || t[id].kitty_in) out[id] = t[id].net; });
    return out;
  };
  for (let run = 0; run < RUNS; run++) {
    const seed = 13000 + run;
    const rng = makeRng(seed);
    const g = genGroup(rng, 'g' + run);
    // Only events never touched by undo/restore/edit/confirm, so removal is a clean comparison.
    const touched = new Set(g.events.filter((e) => e.ref_event_id).map((e) => e.ref_event_id));
    const candidates = g.events.filter((e) => ['expense', 'payment', 'kitty_add'].includes(e.type) && !touched.has(e.event_id));
    if (!candidates.length) continue;
    const target = rng.pick(candidates);
    const base = netsOf(g.events, g.gid);
    const u = { event_id: 'U1', group_id: g.gid, type: 'undo', ref_event_id: target.event_id, payload: {} };
    const u2 = { event_id: 'U2', group_id: g.gid, type: 'undo', ref_event_id: target.event_id, payload: {} };
    const r = { event_id: 'R1', group_id: g.gid, type: 'restore', ref_event_id: target.event_id, payload: {} };
    const uu = { event_id: 'UU', group_id: g.gid, type: 'undo', ref_event_id: 'U1', payload: {} };
    const withoutTarget = g.events.filter((e) => e.event_id !== target.event_id);
    const removed = netsOf(withoutTarget, g.gid);
    const undone = netsOf(g.events.concat([u]), g.gid);
    // Members referenced only by the removed event disappear from `removed`; compare on undone's ids.
    Object.keys(undone).forEach((id) => assert.equal(undone[id], removed[id] || 0, `seed ${seed}: undo == removal (${id})`));
    assert.deepEqual(netsOf(g.events.concat([u, u2]), g.gid), undone, `seed ${seed}: double undo`);
    assert.deepEqual(netsOf(g.events.concat([u, r]), g.gid), base, `seed ${seed}: undo+restore`);
    assert.deepEqual(netsOf(g.events.concat([u, uu]), g.gid), base, `seed ${seed}: undo of undo`);
    const dup = g.events.concat(g.events.filter(() => rng.chance(0.3)).map((e) => Object.assign({}, e)));
    assert.deepEqual(netsOf(dup, g.gid), base, `seed ${seed}: duplicated rows`);
  }
});

test('Property: Splitwise export → import reproduces every balance', () => {
  for (let run = 0; run < RUNS; run++) {
    const seed = 17000 + run;
    const g = genGroup(makeRng(seed), 'g' + run);
    const st = Ledger.reduceGroup(g.events, g.gid);
    const csv = ImportExport.exportGroupCsv(st);
    const parsed = ImportExport.parseSplitwiseCsv(csv, Ledger.reduceGroup([], 'imp'), st.settings.base_currency);
    assert.equal(parsed.error, null);
    const events = parsed.newMembers.map((m, i) => ({ event_id: 'm' + i, group_id: 'imp', type: 'member_join', payload: m }))
      .concat(parsed.events.map((e, i) => ({ event_id: 'e' + i, group_id: 'imp', type: e.type, ts: e.ts, payload: e.payload })));
    const imp = Ledger.reduceGroup(events, 'imp');
    const back = checkLedgerInvariants(imp, 'import ' + seed);
    const orig = Ledger.totals(st);
    assert.equal(parsed.newMembers.length, st.memberOrder.length);
    st.memberOrder.forEach((id, i) => {
      assert.equal(back[parsed.newMembers[i].id].net, orig[id].net, `seed ${seed}: ${st.members[id].name}`);
    });
  }
});

test('Property: splitEqual / splitByWeights are exact, fair to the paisa and deterministic', () => {
  const rng = makeRng(42);
  for (let run = 0; run < 2000; run++) {
    const n = rng.int(1, 9);
    const ids = Array.from({ length: n }, (_, i) => (rng.chance(0.5) ? String(rng.int(1, 99999)) : 'u' + i));
    const total = rng.chance(0.1) ? -rng.int(1, 100000) : rng.int(0, 10000000);
    const eq = Money.splitEqual(total, ids);
    const uniq = [...new Set(ids)];
    const vals = uniq.map((id) => eq[id]);
    assert.equal(vals.reduce((a, b) => a + b, 0), total);
    assert.ok(Math.max(...vals) - Math.min(...vals) <= 1);
    assert.deepEqual(Money.splitEqual(total, ids), eq);

    const w = {};
    uniq.forEach((id) => { w[id] = rng.chance(0.15) ? 0 : rng.int(1, 1000) / (rng.chance(0.3) ? 7 : 1); });
    const sw = Money.splitByWeights(total, w);
    const sumW = Object.values(w).reduce((a, b) => a + b, 0);
    if (sumW > 0) {
      assert.equal(Object.values(sw).reduce((a, b) => a + b, 0), total);
      uniq.forEach((id) => {
        const exact = (total * w[id]) / sumW;
        assert.ok(Math.abs(sw[id] - exact) < 1 + 1e-9, `share ${sw[id]} vs exact ${exact}`);
        if (w[id] === 0) assert.equal(sw[id], 0);
      });
      assert.deepEqual(Money.splitByWeights(total, w), sw);
    }
  }
});

test('Property: parseAmount(formatPaise(x)) === x for INR and USD, with and without symbols', () => {
  const rng = makeRng(7);
  for (let run = 0; run < 3000; run++) {
    const paise = rng.chance(0.5) ? rng.int(1, 100000) : rng.int(1, 9e12);
    assert.equal(Money.parseAmount(Money.formatPaise(paise)), paise);
    assert.equal(Money.parseAmount(Money.formatPaise(paise, 'USD')), paise);
    assert.equal(Money.parseAmount(Money.formatPaise(paise).replace('₹', '') + 'rs'), paise);
    assert.equal(Money.parseAmount('-' + Money.formatPaise(paise).replace('₹', '')), null);
  }
});

test('Property: crossGroupTotals adds up each person across groups', () => {
  for (let run = 0; run < 60; run++) {
    const rng = makeRng(21000 + run);
    const groups = [genGroup(rng, 'ga' + run), genGroup(rng, 'gb' + run)];
    // Share one person across both groups.
    const shared = groups[0].ids[0];
    const g1 = groups[1];
    const events = groups[0].events.concat(g1.events.map((e) => JSON.parse(JSON.stringify(e).split(g1.ids[0]).join(shared))));
    const cg = Ledger.crossGroupTotals(events);
    const t0 = Ledger.totals(Ledger.reduceGroup(events, groups[0].gid));
    const t1 = Ledger.totals(Ledger.reduceGroup(events, g1.gid));
    const expected = (t0[shared] ? t0[shared].net : 0) + (t1[shared] ? t1[shared].net : 0);
    assert.equal(cg[shared].net_paise, expected);
    assert.equal(cg[shared].by_currency.INR || 0, expected);
    assert.equal(cg[shared].groups.reduce((a, x) => a + x.net_paise, 0), expected);
  }
});

// ---------- Ledger example tests ----------

function ev(id, type, payload, extra) {
  return Object.assign({ event_id: id, group_id: 'g', type, payload: payload || {} }, extra || {});
}

test('member_join: repeat joins update in place, offline members, kitty holder is first online member', () => {
  const st = Ledger.reduceGroup([
    ev('m1', 'member_join', { id: 'off_dadi', name: 'Dadi', is_offline: true }),
    ev('m2', 'member_join', { id: '42', name: 'Rahul', username: 'rahul' }),
    ev('m3', 'member_join', { id: '42', name: 'Rahul S', upi_id: ' rahul@okaxis ' }),
    ev('m4', 'member_join', {}, { actor_id: '' }), // no id anywhere: ignored
    ev('m5', 'member_update', { id: 'off_dadi', is_offline: false, add_rule: 'No Drinks' }),
    ev('m6', 'member_update', { id: 'off_dadi', add_rule: 'no drinks' }),
    ev('m7', 'member_update', { id: '42', remove_rule: 'x', username: '' })
  ], 'g');
  assert.deepEqual(st.memberOrder, ['off_dadi', '42']);
  assert.equal(st.members['42'].name, 'Rahul S');
  assert.equal(st.members['42'].username, '');
  assert.equal(st.members['42'].upi_id, 'rahul@okaxis');
  assert.equal(st.members.off_dadi.is_offline, false);
  assert.deepEqual(st.members.off_dadi.rules, ['no drinks']);
  assert.equal(st.settings.kitty_holder_id, '42');
});

test('payments: pending ignored until confirmed; undo of a payment; restore; confirm after undo ignored', () => {
  const base = [
    ev('m1', 'member_join', { id: 'a', name: 'A' }),
    ev('m2', 'member_join', { id: 'b', name: 'B' }),
    ev('e1', 'expense', { amount_paise: 100000, payer_id: 'a', shares: { a: 50000, b: 50000 } }),
    ev('p1', 'payment', { from_id: 'b', to_id: 'a', amount_paise: 50000 })
  ];
  const net = (events) => Ledger.totals(Ledger.reduceGroup(events, 'g')).b.net;
  assert.equal(net(base), -50000);
  assert.equal(net(base.concat([ev('c1', 'payment_confirm', {}, { ref_event_id: 'p1' })])), 0);
  const undone = base.concat([ev('u1', 'undo', {}, { ref_event_id: 'p1' }), ev('c1', 'payment_confirm', {}, { ref_event_id: 'p1' })]);
  assert.equal(net(undone), -50000);
  const confirmedThenUndone = base.concat([ev('c1', 'payment_confirm', {}, { ref_event_id: 'p1' }), ev('u1', 'undo', {}, { ref_event_id: 'p1' })]);
  assert.equal(net(confirmedThenUndone), -50000);
  assert.equal(net(confirmedThenUndone.concat([ev('r1', 'restore', {}, { ref_event_id: 'p1' })])), 0);
  assert.equal(net(confirmedThenUndone.concat([ev('u2', 'undo', {}, { ref_event_id: 'p1' })])), -50000, 'double undo');
  assert.equal(net(confirmedThenUndone.concat([ev('uu', 'undo', {}, { ref_event_id: 'u1' })])), 0, 'undo of undo restores');
  assert.equal(net(base.concat([ev('px', 'payment', { from_id: 'b', amount_paise: 5 })])), -50000, 'payment without to_id ignored');
});

test('edits: amount-only edit keeps proportions, msg_id-only edit is not a content edit, undone edit is ignored', () => {
  const base = [
    ev('m1', 'member_join', { id: 'a', name: 'A' }),
    ev('m2', 'member_join', { id: 'b', name: 'B' }),
    ev('e1', 'expense', { amount_paise: 90000, payer_id: 'a', shares: { a: 30000, b: 60000 } }),
    ev('x1', 'edit', { msg_id: 77 }, { ref_event_id: 'e1' })
  ];
  let st = Ledger.reduceGroup(base, 'g');
  assert.equal(st.expensesById.e1.msg_id, 77);
  assert.equal(st.expensesById.e1.edit_count, 0);
  st = Ledger.reduceGroup(base.concat([ev('x2', 'edit', { amount_paise: 120000 }, { ref_event_id: 'e1' })]), 'g');
  assert.deepEqual(st.expensesById.e1.shares, { a: 40000, b: 80000 });
  assert.equal(st.expensesById.e1.edit_count, 1);
  st = Ledger.reduceGroup(base.concat([
    ev('x2', 'edit', { payer_id: 'b', shares: { a: 90000 } }, { ref_event_id: 'e1' }),
    ev('u1', 'undo', {}, { ref_event_id: 'x2' })
  ]), 'g');
  assert.equal(st.expensesById.e1.payer_id, 'a');
  assert.deepEqual(st.expensesById.e1.shares, { a: 30000, b: 60000 });
  // Shares that miss the amount by FX rounding are rescaled so the ledger stays zero-sum.
  st = Ledger.reduceGroup(base.concat([ev('e2', 'expense', { amount_paise: 422500, payer_id: 'a', shares: { a: 211251, b: 211251 } })]), 'g');
  assert.deepEqual(st.expensesById.e2.shares, { a: 211250, b: 211250 });
  // No payer given: whoever logged it paid.
  st = Ledger.reduceGroup(base.concat([ev('e3', 'expense', { amount_paise: 1000, shares: { b: 1000 } }, { actor_id: 'a' })]), 'g');
  assert.equal(st.expensesById.e3.payer_id, 'a');
});

test('group_settings, kitty top-ups (undo + restore), kitty-paid expenses and holder change', () => {
  const events = [
    ev('m1', 'member_join', { id: 'a', name: 'A' }),
    ev('m2', 'member_join', { id: 'b', name: 'B' }),
    ev('m3', 'member_join', { id: 'c', name: 'C', is_offline: true }),
    ev('s1', 'group_settings', { title: 'Goa', simplify: false, base_currency: 'INR' }),
    ev('k1', 'kitty_add', { member_id: 'b', amount_paise: 300000 }),
    ev('k2', 'kitty_add', { member_id: 'c', amount_paise: 300000 }),
    ev('e1', 'expense', { amount_paise: 450000, from_kitty: true, shares: Money.splitEqual(450000, ['a', 'b', 'c']) }),
    ev('u1', 'undo', {}, { ref_event_id: 'k2' })
  ];
  let st = Ledger.reduceGroup(events, 'g');
  assert.equal(st.settings.title, 'Goa');
  assert.equal(st.settings.simplify, false);
  assert.equal(st.kitty.total_in_paise, 300000);
  assert.equal(st.kitty.balance_paise, -150000); // overspent: holder fronted ₹1,500
  assert.equal(st.kitty.holder_id, 'a');
  let t = Ledger.totals(st);
  assert.deepEqual([t.a.net, t.b.net, t.c.net], [0, 150000, -150000]);
  st = Ledger.reduceGroup(events.concat([ev('r1', 'restore', {}, { ref_event_id: 'k2' })]), 'g');
  assert.equal(st.kitty.total_in_paise, 600000, 'restore brings a kitty top-up back');
  t = Ledger.totals(st);
  assert.deepEqual([t.a.net, t.b.net, t.c.net], [-300000, 150000, 150000]);
  st = Ledger.reduceGroup(events.concat([ev('r1', 'restore', {}, { ref_event_id: 'k2' }), ev('s2', 'group_settings', { kitty_holder_id: 'b' })]), 'g');
  t = Ledger.totals(st);
  assert.deepEqual([t.a.net, t.b.net, t.c.net], [-150000, 0, 150000]);
  assert.equal(sumNets(t), 0);
});

test('bills: claims toggle, explicit claimed flag, tax and discount spread, claims after finalize ignored', () => {
  const items = [{ id: 'i1', name: 'Prawns', amount_paise: 150000 }, { id: 'i2', name: 'Curry', amount_paise: 100000 }];
  const events = [
    ev('m1', 'member_join', { id: 'a', name: 'A' }),
    ev('m2', 'member_join', { id: 'b', name: 'B' }),
    ev('b1', 'bill_session', { merchant: 'Shack', total_paise: 265000, tax_paise: 15000, payer_id: 'a', items }),
    ev('c1', 'bill_claim', { bill_id: 'b1', item_id: 'i1', member_id: 'a' }),
    ev('c2', 'bill_claim', { bill_id: 'b1', item_id: 'i1', member_id: 'b' }),
    ev('c3', 'bill_claim', { bill_id: 'b1', item_id: 'i2', member_id: 'b' }),
    ev('c4', 'bill_claim', { bill_id: 'b1', item_id: 'i2', member_id: 'b', claimed: true }) // idempotent
  ];
  let st = Ledger.reduceGroup(events, 'g');
  let calc = Ledger.computeBillShares(st.billsById.b1);
  assert.equal(calc.ready, true);
  assert.deepEqual(calc.shares, { a: 79500, b: 185500 }); // 75000 + 4500 tax, 175000 + 10500 tax
  assert.equal(calc.shares.a + calc.shares.b, calc.total_paise);

  // A discount (total below the item sum) is spread too, so shares still match the total.
  const disc = JSON.parse(JSON.stringify(st.billsById.b1));
  disc.total_paise = 225000;
  calc = Ledger.computeBillShares(disc);
  assert.equal(calc.shares.a + calc.shares.b, 225000);

  st = Ledger.reduceGroup(events.concat([
    ev('c5', 'bill_claim', { bill_id: 'b1', item_id: 'i2', member_id: 'b' }), // toggles off
    ev('f1', 'bill_finalize', { expense_event_id: 'e9' }, { ref_event_id: 'b1' }),
    ev('c6', 'bill_claim', { bill_id: 'b1', item_id: 'i2', member_id: 'a' })
  ]), 'g');
  assert.deepEqual(st.billsById.b1.items[1].claimed_by, []);
  assert.equal(st.billsById.b1.finalized_event_id, 'e9');
  assert.equal(Ledger.computeBillShares(st.billsById.b1).ready, false);
});

test('recurring_set: create, then a partial pause keeps the rule details', () => {
  const st = Ledger.reduceGroup([
    ev('r1', 'recurring_set', { recurring_id: 'rent', desc: 'Rent', category: 'Bills', amount_paise: 3000000, payer_id: 'a', interval: 'monthly', day_of_month: 5 }),
    ev('r2', 'recurring_set', { recurring_id: 'rent', active: false })
  ], 'g');
  assert.deepEqual(st.recurringById.rent, {
    recurring_id: 'rent', desc: 'Rent', category: 'bills', amount_paise: 3000000, payer_id: 'a',
    shares_spec: { mode: 'all', ids: [] }, interval: 'monthly', day_of_month: 5, day_of_week: 1, active: false
  });
});

test('activeMembersForDay honours [from, to] and {from, to} trip days', () => {
  const st = Ledger.reduceGroup([
    ev('m1', 'member_join', { id: 'a', name: 'A' }),
    ev('m2', 'member_join', { id: 'b', name: 'B', active_days: [2, 3] }),
    ev('m3', 'member_join', { id: 'c', name: 'C', active_days: { from: 3 } }),
    ev('s1', 'group_settings', { trip_day: 2 })
  ], 'g');
  const ids = (day) => Ledger.activeMembersForDay(st, day).map((m) => m.id);
  assert.deepEqual(ids(1), ['a']);
  assert.deepEqual(ids(), ['a', 'b']);
  assert.deepEqual(ids(3), ['a', 'b', 'c']);
  assert.deepEqual(ids(4), ['a', 'c']);
});

test('crossGroupTotals keeps currencies apart and skips people with no activity', () => {
  const events = [
    { event_id: 'a1', group_id: 'g1', type: 'expense', payload: { amount_paise: 10000, payer_id: 'u1', shares: { u2: 10000 } } },
    { event_id: 'b0', group_id: 'g2', type: 'group_settings', payload: { base_currency: 'USD', title: 'NYC' } },
    { event_id: 'b1', group_id: 'g2', type: 'expense', payload: { amount_paise: 500, payer_id: 'u2', shares: { u1: 500 } } },
    { event_id: 'b2', group_id: 'g2', type: 'member_join', payload: { id: 'u3', name: 'Idle' } }
  ];
  const cg = Ledger.crossGroupTotals(events);
  assert.deepEqual(cg.u1.by_currency, { INR: 10000, USD: -500 });
  assert.deepEqual(cg.u1.groups.map((g) => [g.title, g.currency, g.net_paise]), [['g1', 'INR', 10000], ['NYC', 'USD', -500]]);
  assert.deepEqual(cg.u3.groups, []);
});

test('member_link: a placeholder becomes the real account everywhere; undoing the link splits them again', () => {
  const base = [
    ev('m1', 'member_join', { id: '1', name: 'Shubham' }),
    ev('m2', 'member_join', { id: 'tg_rahul_s', name: 'rahul_s', username: 'rahul_s', is_offline: true, in_chat: true }),
    ev('m3', 'member_join', { id: 'off_priya_x1z', name: 'Priya', is_offline: true, in_chat: true }),
    ev('e1', 'expense', { amount_paise: 90000, payer_id: '1', shares: { '1': 30000, tg_rahul_s: 30000, off_priya_x1z: 30000 } })
  ];
  let st = Ledger.reduceGroup(base, 'g');
  assert.equal(st.members.tg_rahul_s.in_chat, true);
  assert.deepEqual(Ledger.linkCandidates(st, { id: 2, first_name: 'Rahul', username: 'RAHUL_S' }), { ids: ['tg_rahul_s'], how: 'username' });
  assert.deepEqual(Ledger.linkCandidates(st, { id: 3, first_name: 'Priya', last_name: 'Nair' }), { ids: ['off_priya_x1z'], how: 'name' });
  assert.deepEqual(Ledger.linkCandidates(st, { id: 4, first_name: 'Priyanka' }).ids, [], 'a longer name is not a match');

  const linked = base.concat([
    ev('l1', 'member_link', { from: 'tg_rahul_s', to: '2', name: 'Rahul Sharma', username: 'rahul_s' }),
    ev('p1', 'payment', { from_id: '2', to_id: '1', amount_paise: 30000 }),
    ev('c1', 'payment_confirm', {}, { ref_event_id: 'p1' })
  ]);
  st = Ledger.reduceGroup(linked, 'g');
  assert.deepEqual(st.memberOrder, ['1', '2', 'off_priya_x1z'], 'the account takes the placeholder\'s place');
  assert.equal(st.members['2'].name, 'Rahul Sharma');
  assert.equal(st.members['2'].is_offline, false);
  assert.equal(st.members.tg_rahul_s, undefined);
  let t = Ledger.totals(st);
  assert.equal(t['2'].net, 0, 'his share from before the link and his payment after it are one person');
  assert.equal(t['1'].net, 30000);
  assert.equal(Object.values(t).reduce((a, x) => a + x.net, 0), 0);
  assert.equal(base[3].payload.shares.tg_rahul_s, 30000, 'the stored events are not changed');

  // A share recorded under both names adds up.
  st = Ledger.reduceGroup(linked.concat([ev('e2', 'expense', { amount_paise: 1000, payer_id: '1', shares: { tg_rahul_s: 500, '2': 500 } })]), 'g');
  assert.equal(st.expensesById.e2.shares['2'], 1000);

  // Undo the link: the placeholder is back with its share; the account keeps its own payment.
  st = Ledger.reduceGroup(linked.concat([ev('u1', 'undo', {}, { ref_event_id: 'l1' })]), 'g');
  assert.ok(st.members.tg_rahul_s);
  t = Ledger.totals(st);
  assert.equal(t.tg_rahul_s.net, -30000);
  assert.equal(t['2'].net, 30000);
  assert.equal(Object.values(t).reduce((a, x) => a + x.net, 0), 0);
});
