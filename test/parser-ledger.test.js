const test = require('node:test');
const assert = require('node:assert/strict');

const Ledger = require('../gas-lib/02_Ledger.js');
const Parser = require('../gas-lib/04_Parser.js');

function seedState(extraEvents) {
  const events = [
    { event_id: 'm1', group_id: 'g1', type: 'member_join', payload: { id: '1', name: 'Rahul' } },
    { event_id: 'm2', group_id: 'g1', type: 'member_join', payload: { id: '2', name: 'Riya' } },
    { event_id: 'm3', group_id: 'g1', type: 'member_join', payload: { id: '3', name: 'Priya' } },
    { event_id: 'm4', group_id: 'g1', type: 'member_join', payload: { id: '4', name: 'Amit', rules: ['no drinks'] } }
  ].concat(extraEvents || []);
  return Ledger.reduceGroup(events, 'g1');
}

test('Parser handles equal, except, Hinglish, exact, shares, %, multi-currency, and payments', () => {
  const st = seedState();

  const p1 = Parser.parseMessage('@splitbot dinner 2400 I paid, everyone except Amit', st, '1', 'splitbot');
  assert.equal(p1.status, 'ok');
  assert.equal(p1.kind, 'expense');
  assert.equal(p1.amount_paise, 240000);
  assert.deepEqual(p1.shares, { '1': 80000, '2': 80000, '3': 80000 });

  const p2 = Parser.parseMessage('@splitbot 450 cab paid me split all', st, '2', 'splitbot');
  assert.equal(p2.payer_id, '2');
  assert.equal(p2.amount_paise, 45000);
  assert.equal(Object.keys(p2.shares).length, 4);

  const p3 = Parser.parseMessage('cab 600 maine diya, sab mein', st, '3', 'splitbot');
  assert.equal(p3.payer_id, '3');
  assert.deepEqual(p3.shares, { '1': 15000, '2': 15000, '3': 15000, '4': 15000 });

  const pExact = Parser.parseMessage('@splitbot dinner 1000 I paid, Rahul 400 Priya 600', st, '2', 'splitbot');
  assert.equal(pExact.split_mode, 'exact');
  assert.deepEqual(pExact.shares, { '1': 40000, '3': 60000 });

  const pShares = Parser.parseMessage('@splitbot hotel 3000 I paid, Rahul 2 shares Priya 1 share Amit 1 share', st, '2', 'splitbot');
  assert.equal(pShares.split_mode, 'shares');
  assert.deepEqual(pShares.shares, { '1': 150000, '3': 75000, '4': 75000 });

  const pPct = Parser.parseMessage('@splitbot lunch 1000 I paid, Rahul 40% Priya 60%', st, '2', 'splitbot');
  assert.equal(pPct.split_mode, 'percent');
  assert.deepEqual(pPct.shares, { '1': 40000, '3': 60000 });

  const pFx = Parser.parseMessage('@splitbot 50 USD dinner paid me split all', st, '1', 'splitbot');
  assert.equal(pFx.orig_currency, 'USD');
  assert.equal(pFx.orig_amount_paise, 5000);
  assert.ok(pFx.amount_paise > 300000);

  const pPay = Parser.parseMessage('@splitbot Amit -> Rahul 500', st, '4', 'splitbot');
  assert.equal(pPay.kind, 'payment');
  assert.equal(pPay.from_id, '4');
  assert.equal(pPay.to_id, '1');
  assert.equal(pPay.amount_paise, 50000);
});

test('Parser disambiguates duplicate first names and applies standing rules and trip days', () => {
  const stDup = seedState([
    { event_id: 'm5', group_id: 'g1', type: 'member_join', payload: { id: '5', name: 'Rahul S' } },
    { event_id: 'm6', group_id: 'g1', type: 'member_join', payload: { id: '6', name: 'Rahul K' } }
  ]);
  const res = Parser.resolveName('Rahul', stDup.memberOrder.map((id) => stDup.members[id]), '2');
  // Exact full name "Rahul" exists in base seed; remove exact first member to test two Rahuls.
  const twoRahuls = [
    { id: '5', name: 'Rahul S', username: '' },
    { id: '6', name: 'Rahul K', username: '' }
  ];
  const amb = Parser.resolveName('Rahul', twoRahuls, '2');
  assert.equal(amb.status, 'ambiguous');
  assert.equal(amb.candidates.length, 2);

  // Standing rule: Amit has 'no drinks'
  const st = seedState([
    { event_id: 'd1', group_id: 'g1', type: 'member_update', payload: { id: '3', active_days: [2, 5] } }
  ]);
  const drinks = Parser.parseMessage('beer 900 I paid split all', st, '1', '');
  assert.equal(drinks.shares['4'], undefined); // Amit excluded by rule
  assert.equal(drinks.shares['3'], undefined); // Priya not yet joined on trip day 1
  assert.deepEqual(drinks.shares, { '1': 45000, '2': 45000 });
});

test('Ledger kitty conservation, undo, edit, and restore keep zero-sum nets', () => {
  const events = [
    { event_id: 'm1', group_id: 'g1', type: 'member_join', payload: { id: '1', name: 'Riya' } },
    { event_id: 'm2', group_id: 'g1', type: 'member_join', payload: { id: '2', name: 'Rahul' } },
    { event_id: 'm3', group_id: 'g1', type: 'member_join', payload: { id: '3', name: 'Amit' } },
    { event_id: 'k1', group_id: 'g1', type: 'kitty_add', payload: { member_id: '2', amount_paise: 200000, holder_id: '1' } },
    { event_id: 'k2', group_id: 'g1', type: 'kitty_add', payload: { member_id: '3', amount_paise: 200000, holder_id: '1' } },
    { event_id: 'e1', group_id: 'g1', type: 'expense', payload: { desc: 'Dinner', amount_paise: 300000, from_kitty: true, shares: { '1': 100000, '2': 100000, '3': 100000 } } },
    { event_id: 'e2', group_id: 'g1', type: 'expense', payload: { desc: 'Typo', amount_paise: 99900, payer_id: '2', shares: { '1': 99900 } } },
    { event_id: 'u1', group_id: 'g1', type: 'undo', ref_event_id: 'e2', payload: {} }
  ];
  const st = Ledger.reduceGroup(events, 'g1');
  assert.equal(st.kitty.balance_paise, 100000);
  const t = Ledger.totals(st);
  const netSum = Object.keys(t).reduce((acc, id) => acc + t[id].net, 0);
  assert.equal(netSum, 0);
  assert.equal(t['1'].net, -200000); // Riya's ₹1,000 share + ₹1,000 unspent kitty cash held
  assert.equal(t['2'].net, 100000);
  assert.equal(t['3'].net, 100000);

  events.push({ event_id: 'r1', group_id: 'g1', type: 'restore', ref_event_id: 'e2', payload: {} });
  events.push({ event_id: 'ed1', group_id: 'g1', type: 'edit', ref_event_id: 'e2', payload: { amount_paise: 30000, shares: { '1': 30000 } } });
  const st2 = Ledger.reduceGroup(events, 'g1');
  assert.equal(st2.expensesById.e2.undone, false);
  assert.equal(st2.expensesById.e2.amount_paise, 30000);
});

test('Parser handles comma-formatted ₹3,000 and leading split verb', () => {
  const events = [
    { event_id: 'm1', group_id: 'g1', type: 'member_join', payload: { id: '1', name: 'Riya' } },
    { event_id: 'm2', group_id: 'g1', type: 'member_join', payload: { id: '2', name: 'Amit' } }
  ];
  const st = Ledger.reduceGroup(events, 'g1');
  const r1 = Parser.parseMessage('@splitbot split ₹3,000 among all', st, '1', 'splitbot');
  assert.equal(r1.status, 'ok');
  assert.equal(r1.amount_paise, 300000);
  assert.deepEqual(r1.shares, { '1': 150000, '2': 150000 });

  const r2 = Parser.parseMessage('@splitbot dinner ₹3,000, except Amit', st, '1', 'splitbot');
  assert.equal(r2.status, 'ok');
  assert.equal(r2.amount_paise, 300000);
  assert.deepEqual(r2.shares, { '1': 300000 });

  const r3 = Parser.parseMessage('@splitbot split 3000rs for all', st, '1', 'splitbot');
  assert.equal(r3.status, 'ok');
  assert.equal(r3.amount_paise, 300000);
  assert.deepEqual(r3.shares, { '1': 150000, '2': 150000 });

  const r4 = Parser.parseMessage('@splitbot Split the expense of 4,000 between the group.', st, '1', 'splitbot');
  assert.equal(r4.status, 'ok');
  assert.equal(r4.amount_paise, 400000);
  assert.deepEqual(r4.shares, { '1': 200000, '2': 200000 });
});

test('percent and share splits the way people write them', () => {
  const st = seedState();
  const parse = (t, who) => Parser.parseMessage('@splitbot ' + t, st, who || '1', 'splitbot');

  // The organiser's message: $300, "mine is only 20%", the rest shared by everyone else.
  for (const t of ['convert 300dollar into INR and split among grp .. mine is only 20% share',
    'convert 300dollar into INR and split among grp mine is only 20% share']) {
    const p = parse(t);
    assert.equal(p.status, 'ok', t);
    assert.equal(p.orig_currency, 'USD');
    assert.equal(p.orig_amount_paise, 30000);
    assert.equal(p.split_mode, 'percent');
    const total = p.amount_paise;
    assert.equal(p.shares['1'], Math.round(total * 0.2), t);
    assert.deepEqual([p.shares['2'], p.shares['3'], p.shares['4']].map((v) => Math.round(v / total * 300)), [80, 80, 80], t);
  }

  assert.deepEqual(parse('dinner 900 Riya 40% Priya 60%').shares, { '2': 36000, '3': 54000 });
  assert.deepEqual(parse('taxi 400 split all, I pay 25%').shares, { '1': 10000, '2': 10000, '3': 10000, '4': 10000 });
  assert.deepEqual(parse("cab 1000 Riya's share 40%").shares, { '1': 20000, '2': 40000, '3': 20000, '4': 20000 });
  assert.deepEqual(parse('hotel 10000 split all, Amit takes 2 shares').shares, { '1': 200000, '2': 200000, '3': 200000, '4': 400000 });
  assert.deepEqual(parse('hotel 9000 Riya 2 shares Priya 1 share').shares, { '2': 600000, '3': 300000 });

  // A % or share count the parser cannot place is not guessed as an equal split.
  for (const t of ['dinner 900 I paid, 20% is mine', 'dinner 900 split all and I owe 20%', 'dinner 900 everyone pays 20% more']) {
    assert.equal(parse(t).status, 'unsure', t);
  }
  assert.equal(parse('dinner 2400 incl 10% tip split all').split_mode, 'equal');
});

test('"only" puts the cost on just those people; questions are never expenses; needsAi spots half-read messages', () => {
  const st = {
    memberOrder: ['1', '2', '3'],
    members: { 1: { id: '1', name: 'Arjun Kapoor', username: 'arjun_kapoor' }, 2: { id: '2', name: 'Charan' }, 3: { id: '3', name: 'Riya' } },
    settings: { base_currency: 'INR' }
  };
  const p = (t) => Parser.parseMessage('@b ' + t, st, '1', 'b');
  const who = (r) => Object.keys(r.shares).sort().join(',');
  assert.equal(who(p('dinner 900 for Riya only')), '3');
  assert.equal(who(p('dinner 900 only for Riya and Charan')), '2,3');
  assert.equal(who(p('cab 300 me only')), '1');
  const lkr = p('convert 20000LKR to INR and put on sai charan only');
  assert.equal(who(lkr), '2');
  assert.equal(lkr.orig_currency, 'LKR');
  assert.equal(p('500 for lunch put on sai charan only').desc, 'Lunch');
  // "300 only" is Indian English for "just ₹300"; "veg only" is not a person.
  const pizza = p('pizza 300 only');
  assert.equal(pizza.desc, 'Pizza');
  assert.equal(who(pizza), '1,2,3');
  assert.equal(who(p('pizza 300 rs only, split riya and charan')), '2,3');
  assert.equal(who(p('cab 450 veg only')), '1,2,3');

  assert.equal(p('what is 300 usd in inr').status, 'unsure');
  assert.equal(p('dinner 2400, was that too much?').status, 'unsure');

  const needs = (t) => Parser.needsAi(p(t), t, st, '1');
  assert.equal(needs('dinner 2400 I paid'), false);
  assert.equal(needs('dinner 900 for Riya only'), false);
  assert.equal(needs('cab 450 veg only'), true);
  assert.equal(needs('hotel 9000 but charan pays half'), true);
  assert.equal(needs('dinner at toit brewery tonight 2400'), true);
  assert.equal(needs('snacks 500 charan'), true, 'a name left in the description');
});

test('Activity keeps every change on record, deletes included, with who did it and what changed', () => {
  const st = seedState([
    { event_id: 'e1', ts: 10, group_id: 'g1', type: 'expense', actor_id: '1', payload: { desc: 'Dinner', amount_paise: 240000, payer_id: '1', shares: { 1: 60000, 2: 60000, 3: 60000, 4: 60000 } } },
    { event_id: 'x1', ts: 11, group_id: 'g1', type: 'edit', actor_id: '2', ref_event_id: 'e1', payload: { amount_paise: 300000, desc: 'Dinner at Toit' } },
    { event_id: 'x2', ts: 12, group_id: 'g1', type: 'edit', actor_id: '2', ref_event_id: 'e1', payload: { msg_id: 55 } },
    { event_id: 'x3', ts: 13, group_id: 'g1', type: 'edit', actor_id: '3', ref_event_id: 'e1', payload: { shares: { 1: 150000, 2: 150000 }, payer_id: '2' } },
    { event_id: 'u0', ts: 14, group_id: 'g1', type: 'undo', actor_id: '1', ref_event_id: 'x3', payload: {} },
    { event_id: 'u1', ts: 15, group_id: 'g1', type: 'undo', actor_id: '3', ref_event_id: 'e1', payload: {} },
    { event_id: 'u2', ts: 16, group_id: 'g1', type: 'undo', actor_id: '1', ref_event_id: 'u1', payload: {} },
    { event_id: 'p1', ts: 17, group_id: 'g1', type: 'payment', actor_id: '2', payload: { from_id: '2', to_id: '1', amount_paise: 75000 } },
    { event_id: 'pc', ts: 18, group_id: 'g1', type: 'payment_confirm', actor_id: '1', ref_event_id: 'p1', payload: {} },
    { event_id: 'u3', ts: 19, group_id: 'g1', type: 'undo', actor_id: '2', ref_event_id: 'p1', payload: {} },
    { event_id: 'l1', ts: 20, group_id: 'g1', type: 'member_update', actor_id: '4', payload: { id: '4', left: true } },
    { event_id: 's1', ts: 21, group_id: 'g1', type: 'group_settings', actor_id: 'bot', payload: { budget_alert_80_sent: true } },
    { event_id: 'u1', ts: 15, group_id: 'g1', type: 'undo', actor_id: '3', ref_event_id: 'e1', payload: {} }
  ]);
  const rows = st.activity.map((a) => [a.by, a.act]);
  assert.deepEqual(rows, [
    ['', 'member_join'], ['', 'member_join'], ['', 'member_join'], ['', 'member_join'],
    ['1', 'expense_add'], ['2', 'expense_edit'], ['3', 'expense_edit'], ['1', 'edit_undo'],
    ['3', 'expense_delete'], ['1', 'expense_restore'],
    ['2', 'payment_add'], ['1', 'payment_confirm'], ['2', 'payment_delete'], ['4', 'member_leave']
  ]);
  const byId = Object.fromEntries(st.activity.map((a) => [a.id, a]));
  assert.deepEqual(byId.e1, { id: 'e1', ts: 10, by: '1', act: 'expense_add', desc: 'Dinner', amount_paise: 240000, payer_id: '1', from_kitty: false, people: 4 });
  assert.deepEqual(byId.x1.changes, [{ f: 'desc', from: 'Dinner', to: 'Dinner at Toit' }, { f: 'amount', from: 240000, to: 300000 }]);
  assert.deepEqual(byId.x3.changes, [{ f: 'payer', from: '1', to: '2' }, { f: 'people', from: ['1', '2', '3', '4'], to: ['1', '2'] }]);
  assert.equal(byId.u1.desc, 'Dinner at Toit');
  assert.equal(byId.u3.amount_paise, 75000);
  // The record never changes what the money adds up to.
  assert.equal(Ledger.activeExpenses(st)[0].payer_id, '1');
  assert.equal(Ledger.activePayments(st).length, 0);
});

test('"from fund" / "from group fund" pays from the group fund, like "from kitty"', () => {
  const st = seedState();
  for (const msg of ['dinner 1200 from fund', 'dinner 1200 from the group fund', 'dinner 1200 from kitty']) {
    const p = Parser.parseMessage(msg, st, '1', 'splitbot');
    assert.equal(p.status, 'ok', msg);
    assert.equal(p.from_kitty, true, msg);
    assert.equal(p.desc.toLowerCase(), 'dinner', msg);
  }
  assert.equal(Parser.parseMessage('dinner 1200', st, '1', 'splitbot').from_kitty, false);
});
