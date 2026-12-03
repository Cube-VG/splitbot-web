const test = require('node:test');
const assert = require('node:assert/strict');

const Money = require('../gas-lib/01_Money.js');
const Ledger = require('../gas-lib/02_Ledger.js');
const Simplify = require('../gas-lib/03_Simplify.js');

test('Money formats Indian rupees and converts foreign currency', () => {
  assert.equal(Money.formatRupees(38400), '₹38,400');
  assert.equal(Money.formatRupees(125000), '₹1,25,000');
  assert.equal(Money.formatRupees(-500), '−₹500');
  assert.equal(Money.formatPaise(105050), '₹1,050.50');
  assert.equal(Money.formatPaise(105000), '₹1,050');
  assert.equal(Money.parseAmount('2,400.50'), 240050);

  const fx = Money.getFxRate('USD', 'INR');
  assert.ok(fx > 70 && fx < 120);
  assert.equal(Money.convertPaise(1000, fx), Math.round(1000 * fx));
});

test('PLAN-v4 Section 3 worked example simplifies 6 debts into 2 exact payments', () => {
  const events = [
    { event_id: 'm1', group_id: 'g1', type: 'member_join', actor_id: 'rahul', payload: { id: 'rahul', name: 'Rahul' } },
    { event_id: 'm2', group_id: 'g1', type: 'member_join', actor_id: 'riya', payload: { id: 'riya', name: 'Riya' } },
    { event_id: 'm3', group_id: 'g1', type: 'member_join', actor_id: 'priya', payload: { id: 'priya', name: 'Priya' } },
    { event_id: 'm4', group_id: 'g1', type: 'member_join', actor_id: 'amit', payload: { id: 'amit', name: 'Amit' } },
    {
      event_id: 'e1', group_id: 'g1', type: 'expense', actor_id: 'rahul',
      payload: { desc: 'Stay', amount_paise: 600000, payer_id: 'rahul', shares: { rahul: 150000, riya: 150000, priya: 150000, amit: 150000 } }
    },
    {
      event_id: 'e2', group_id: 'g1', type: 'expense', actor_id: 'riya',
      payload: { desc: 'Food', amount_paise: 350000, payer_id: 'riya', shares: { rahul: 87500, riya: 87500, priya: 87500, amit: 87500 } }
    },
    {
      event_id: 'e3', group_id: 'g1', type: 'expense', actor_id: 'priya',
      payload: { desc: 'Cabs', amount_paise: 250000, payer_id: 'priya', shares: { rahul: 62500, riya: 62500, priya: 62500, amit: 62500 } }
    }
  ];

  const state = Ledger.reduceGroup(events, 'g1');
  const t = Ledger.totals(state);
  assert.equal(t.rahul.net, 300000);
  assert.equal(t.riya.net, 50000);
  assert.equal(t.priya.net, -50000);
  assert.equal(t.amit.net, -300000);

  const plan = Simplify.settlePlan(state, true);
  assert.equal(plan.length, 2);
  assert.deepEqual(plan[0], { from: 'amit', to: 'rahul', amount_paise: 300000, amount: 3000 });
  assert.deepEqual(plan[1], { from: 'priya', to: 'riya', amount_paise: 50000, amount: 500 });

  const direct = Simplify.settlePlan(state, false);
  assert.ok(direct.length > plan.length);

  const why = Simplify.explainPayment(plan[0], state);
  assert.match(why, /Why Amit → Rahul ₹3,000\?/);
  assert.match(why, /2 payments instead of/);
});

function join(ids) {
  return ids.map((id, i) => ({ event_id: 'm' + i, group_id: 'g1', type: 'member_join', payload: { id, name: id.toUpperCase() } }));
}

function applyPlan(events, plan) {
  return events.concat(plan.map((p, i) => ({
    event_id: 'settle' + events.length + '_' + i, group_id: 'g1', type: 'payment',
    payload: { from_id: p.from, to_id: p.to, amount_paise: p.amount * 100, status: 'confirmed' }
  })));
}

test('Whole-rupee rounding: ₹100 split 3 ways asks each friend for ₹33, nobody overpays, nothing left to chase', () => {
  // ₹100 split 3 ways (₹33.34 / ₹33.33 / ₹33.33)
  const events = join(['a', 'b', 'c']).concat([{
    event_id: 'e1', group_id: 'g1', type: 'expense',
    payload: { desc: 'Snacks', amount_paise: 10000, payer_id: 'a', shares: Money.splitEqual(10000, ['a', 'b', 'c']) }
  }]);
  const state = Ledger.reduceGroup(events, 'g1');
  const plan = Simplify.settlePlan(state, true);
  assert.deepEqual(plan, [
    { from: 'b', to: 'a', amount_paise: 3300, amount: 33 },
    { from: 'c', to: 'a', amount_paise: 3300, amount: 33 }
  ]);
  // After both pay, every balance is under ₹1 and the next plan is empty (no ₹1 ping-pong).
  const after = Ledger.reduceGroup(applyPlan(events, plan), 'g1');
  const t = Ledger.totals(after);
  for (const id of Object.keys(t)) assert.ok(Math.abs(t[id].net) < 100, id + ' ' + t[id].net);
  assert.deepEqual(Simplify.settlePlan(after, true), []);
  assert.equal(Simplify.isSettled(after), true);
});

test('Many tiny debts still reach the creditor instead of vanishing in rounding', () => {
  const ids = ['z', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
  const shares = {};
  ids.slice(1).forEach((id) => { shares[id] = 40; });
  const events = join(ids).concat([{ event_id: 'e1', group_id: 'g1', type: 'expense', payload: { amount_paise: 400, payer_id: 'z', shares } }]);
  const plan = Simplify.settlePlan(Ledger.reduceGroup(events, 'g1'), true);
  assert.equal(plan.reduce((s, p) => s + p.amount, 0), 4); // Z is owed ₹4 and gets ₹4
  assert.ok(plan.every((p) => p.to === 'z' && p.amount === 1));
  assert.deepEqual(Simplify.settlePlan(Ledger.reduceGroup(applyPlan(events, plan), 'g1'), true), []);
});

test('Direct (non-simplified) debts round each pair on its own and never inflate an unrelated pair', () => {
  const events = join(['a', 'b', 'c', 'd']).concat([
    { event_id: 'e1', group_id: 'g1', type: 'expense', payload: { amount_paise: 2080, payer_id: 'b', shares: { a: 1040, b: 1040 } } },
    { event_id: 'e2', group_id: 'g1', type: 'expense', payload: { amount_paise: 2080, payer_id: 'd', shares: { c: 1040, d: 1040 } } },
    { event_id: 'e3', group_id: 'g1', type: 'expense', payload: { amount_paise: 3000, payer_id: 'a', shares: { a: 1500, d: 1500 } } },
    { event_id: 'e4', group_id: 'g1', type: 'expense', payload: { amount_paise: 500, payer_id: 'd', shares: { a: 500 } } }
  ]);
  const st = Ledger.reduceGroup(events, 'g1');
  const direct = Simplify.settlePlan(st, false);
  assert.deepEqual(direct, [
    { from: 'a', to: 'b', amount_paise: 1000, amount: 10 }, // ₹10.40 → ₹10
    { from: 'c', to: 'd', amount_paise: 1000, amount: 10 },
    { from: 'd', to: 'a', amount_paise: 1000, amount: 10 } // ₹15 − ₹5 netted
  ]);
  // Paying the direct plan leaves only sub-₹1 dust and an empty direct plan.
  assert.deepEqual(Simplify.settlePlan(Ledger.reduceGroup(applyPlan(events, direct), 'g1'), false), []);
});

test('Simplify finds the true minimum number of payments where greedy matching needs one more', () => {
  // Balances +600 +200 −400 +200 +300 −900: {A,E,F} and {B,C,D} settle separately in 2+2 payments.
  const nets = { a: 600, b: 200, c: -400, d: 200, e: 300, f: -900 };
  const ids = Object.keys(nets);
  const debtors = {};
  ids.filter((id) => nets[id] < 0).forEach((id) => { debtors[id] = -nets[id] * 100; });
  const events = join(ids).concat(ids.filter((id) => nets[id] > 0).map((id, i) => ({
    event_id: 'e' + i, group_id: 'g1', type: 'expense',
    payload: { amount_paise: nets[id] * 100, payer_id: id, shares: Money.splitByWeights(nets[id] * 100, debtors) }
  })));
  const st = Ledger.reduceGroup(events, 'g1');
  const plan = Simplify.settlePlan(st, true);
  assert.equal(plan.length, 4);
  const flow = {};
  plan.forEach((p) => {
    flow[p.from] = (flow[p.from] || 0) - p.amount;
    flow[p.to] = (flow[p.to] || 0) + p.amount;
  });
  ids.forEach((id) => assert.equal(flow[id] || 0, nets[id], id + ' fully settled'));
  assert.ok(plan.every((p) => nets[p.from] < 0 && nets[p.to] > 0), 'only debtors pay, only creditors receive');
});

test('Kitty: direct debts agree with balances (contributors are owed by the holder)', () => {
  const events = [
    { event_id: 'm1', group_id: 'g1', type: 'member_join', payload: { id: 'A', name: 'Asha' } },
    { event_id: 'm2', group_id: 'g1', type: 'member_join', payload: { id: 'B', name: 'Bala' } },
    { event_id: 'm3', group_id: 'g1', type: 'member_join', payload: { id: 'C', name: 'Chetan' } },
    { event_id: 'k1', group_id: 'g1', type: 'kitty_add', payload: { member_id: 'A', amount_paise: 100000 } },
    { event_id: 'k2', group_id: 'g1', type: 'kitty_add', payload: { member_id: 'B', amount_paise: 100000 } },
    { event_id: 'e1', group_id: 'g1', type: 'expense', payload: { desc: 'Boat', amount_paise: 150000, from_kitty: true, shares: { A: 50000, B: 50000, C: 50000 } } }
  ];
  const st = Ledger.reduceGroup(events, 'g1');
  const t = Ledger.totals(st);
  assert.deepEqual([t.A.net, t.B.net, t.C.net], [0, 50000, -50000]);
  // Before the fix this said B → A ₹250 (B was owed money, not owing it).
  assert.deepEqual(Simplify.settlePlan(st, false), [
    { from: 'A', to: 'B', amount_paise: 50000, amount: 500 },
    { from: 'C', to: 'A', amount_paise: 50000, amount: 500 }
  ]);
  assert.deepEqual(Simplify.settlePlan(st, true), [{ from: 'C', to: 'B', amount_paise: 50000, amount: 500 }]);
});

test('parseAmount accepts Indian/Western grouping, ₹/Rs/rs suffixes and k, rejects junk', () => {
  const ok = {
    '4,000': 400000, '3000rs': 300000, '₹3,000': 300000, '₹ 3,000': 300000, 'Rs.450': 45000, 'rs 200': 20000,
    'INR500': 50000, '3000/-': 300000, '1.5k': 150000, '2K': 200000, '1.255k': 125500, '2,40,000': 24000000,
    '10,00,000': 100000000, '1,000,000': 100000000, '450.50': 45050, '450.5': 45050, '0.29': 29, '1.15': 115,
    '2,400.50': 240050, '$20': 2000
  };
  for (const [input, paise] of Object.entries(ok)) assert.equal(Money.parseAmount(input), paise, input);
  for (const bad of ['-500', 'abc', '0', '0.00', '', '12,34', '1,0000', '450.505', '1e3', '$20rs', 'k', 'rs', '1.2.3', null, undefined, NaN, -3, 0, Infinity, '99999999999999999999']) {
    assert.equal(Money.parseAmount(bad), null, String(bad));
  }
  assert.equal(Money.parseAmount(1500), 150000);
  assert.equal(Money.parseAmount(12.5), 1250);
  assert.deepEqual(Money.parseAmountWithCurrency('3000rs'), { paise: 300000, currency: 'INR' });
  assert.deepEqual(Money.parseAmountWithCurrency('€12'), { paise: 1200, currency: 'EUR' });
  assert.deepEqual(Money.parseAmountWithCurrency('1.5k'), { paise: 150000, currency: null });
});

test('formatPaise / formatRupees: lakh grouping for INR, Western for others, symmetric negatives', () => {
  assert.equal(Money.formatPaise(5), '₹0.05');
  assert.equal(Money.formatPaise(-5), '−₹0.05');
  assert.equal(Money.formatPaise(-0.4), '₹0');
  assert.equal(Money.formatPaise(1234567890), '₹1,23,45,678.90');
  assert.equal(Money.formatPaise(12500000, 'USD'), '$125,000');
  assert.equal(Money.formatPaise(150, 'AED'), 'AED 1.50');
  assert.equal(Money.formatRupees(-0.4), '₹0'); // was "−₹0"
  assert.equal(Money.formatRupees(2.5), '₹3');
  assert.equal(Money.formatRupees(-2.5), '−₹3'); // was "−₹2"
  assert.equal(Money.formatRupees(100000), '₹1,00,000');
});

test('splitEqual / splitByWeights sum exactly, spread leftover paise one each, deterministically', () => {
  assert.deepEqual(Money.splitEqual(10000, ['a', 'b', 'c']), { a: 3334, b: 3333, c: 3333 });
  assert.deepEqual(Money.splitEqual(10001, ['a', 'b', 'c']), { a: 3334, b: 3334, c: 3333 });
  assert.deepEqual(Money.splitEqual(300, ['a', 'a', 'b']), { a: 150, b: 150 }); // duplicates counted once
  assert.deepEqual(Money.splitEqual(2, ['a', 'b', 'c']), { a: 1, b: 1, c: 0 });
  assert.deepEqual(Money.splitEqual(100, []), {});
  assert.deepEqual(Money.splitByWeights(100, { a: 1, b: 1, c: 1 }), { a: 34, b: 33, c: 33 });
  assert.deepEqual(Money.splitByWeights(300000, { a: 2, b: 1, c: 1 }), { a: 150000, b: 75000, c: 75000 });
  assert.deepEqual(Money.splitByWeights(100000, { a: 33.33, b: 33.33, c: 33.34 }), { a: 33330, b: 33330, c: 33340 });
  assert.deepEqual(Money.splitByWeights(100, { a: -1, b: 1, c: 'x' }), { a: 0, b: 100, c: 0 });
  assert.deepEqual(Money.splitByWeights(100, { a: 0 }), {});
});

test('FX helpers: same currency, aliases, cache, live rate, failure fallback', () => {
  assert.equal(Money.getFxRate('INR', 'INR'), 1);
  assert.equal(Money.getFxRate('usd', 'inr'), 84.5);
  assert.equal(Money.getFxRate('$', '₹'), 84.5);
  assert.ok(Math.abs(Money.getFxRate('INR', 'USD') - 1 / 84.5) < 1e-12);
  const store = {};
  const cache = { get: (k) => store[k], put: (k, v) => { store[k] = v; } };
  let calls = 0;
  const http = (url) => { calls++; assert.match(url, /\/latest\/USD$/); return { rates: { INR: 83.25 } }; };
  assert.equal(Money.getFxRate('USD', 'INR', cache, http), 83.25);
  assert.equal(Money.getFxRate('USD', 'INR', cache, http), 83.25);
  assert.equal(calls, 1, 'second lookup served from cache');
  assert.equal(Money.getFxRate('EUR', 'INR', null, () => JSON.stringify({ rates: { INR: 90 } })), 90);
  assert.equal(Money.getFxRate('EUR', 'INR', null, () => { throw new Error('offline'); }), 91.2);
  assert.equal(Money.convertPaise(5000, 84.5), 422500);
  assert.equal(Money.convertPaise(5000), 5000);
});

test('explainPayment and describeExpense read like Splitwise', () => {
  const events = join(['a', 'b', 'c']).concat([{
    event_id: 'e1', group_id: 'g1', type: 'expense',
    payload: { desc: 'Snacks', amount_paise: 10000, payer_id: 'a', shares: Money.splitEqual(10000, ['a', 'b', 'c']) }
  }]);
  const st = Ledger.reduceGroup(events, 'g1');
  const nameOf = (id) => st.members[id].name;
  assert.equal(Simplify.describeExpense(st.expensesById.e1, nameOf, 'INR'), 'Snacks ₹100, paid by A, split by A, B and C (~₹33.33 each)');
  assert.equal(Simplify.describeExpense({ desc: 'Taxi', amount_paise: 60000, payer_id: 'a', shares: { a: 30000, b: 30000, c: 0 } }, nameOf, 'INR'),
    'Taxi ₹600, paid by A, split by A and B (₹300 each)');
  assert.equal(Simplify.describeExpense({ desc: 'Beer', amount_paise: 50000, from_kitty: true, shares: { b: 50000 }, orig_currency: 'THB', orig_amount_paise: 20400 }, nameOf, 'INR'),
    'Beer ₹500 [฿204], paid by the shared kitty, for B');
  const plan = Simplify.settlePlan(st, true);
  const why = Simplify.explainPayment(plan[0], st);
  assert.match(why, /^Why B → A ₹33\?/);
  assert.match(why, /Overall B owes ₹33\.33\./);
  assert.match(why, /Overall A gets back ₹66\.66\./);
  assert.match(why, /makes 2 payments instead of 2\./);
});
