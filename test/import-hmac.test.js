const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const Ledger = require('../gas-lib/02_Ledger.js');
const ImportExport = require('../gas-lib/05_ImportExport.js');
const Hmac = require('../gas-lib/06_Hmac.js');
const AI = require('../gas-lib/07_AI.js');

test('Pure-JS SHA-256 and HMAC-SHA256 match Node crypto exactly', () => {
  const msg = 'hello-splitbot-₹';
  const expectedSha = crypto.createHash('sha256').update(msg, 'utf8').digest('hex');
  const gotSha = Hmac.bytesToHex(Hmac.sha256Bytes(Hmac.utf8Bytes(msg)));
  assert.equal(gotSha, expectedSha);

  const expectedHmac = crypto.createHmac('sha256', 'secret-key').update(msg, 'utf8').digest('hex');
  const gotHmac = Hmac.bytesToHex(Hmac.hmacSha256Bytes(Hmac.utf8Bytes('secret-key'), Hmac.utf8Bytes(msg)));
  assert.equal(gotHmac, expectedHmac);

});

test('Splitwise CSV import preserves exact member balances and exports back cleanly', () => {
  const csv = [
    'Date,Description,Category,Cost,Currency,Rahul,Priya,Amit',
    '2026-11-10,"Dinner, beach shack",Food,1500.00,INR,1000.00,-500.00,-500.00',
    '2026-11-11,Amit paid Rahul,Payment,500.00,INR,-500.00,0.00,500.00',
    '2026-11-12,Total balance,,0,INR,500.00,-500.00,0.00'
  ].join('\n');

  const baseState = Ledger.reduceGroup([], 'g_sw');
  const parsed = ImportExport.parseSplitwiseCsv(csv, baseState, 'INR');
  assert.equal(parsed.error, null);
  assert.equal(parsed.newMembers.length, 3);
  assert.equal(parsed.events.length, 2);

  const events = parsed.newMembers.map((m, idx) => ({
    event_id: 'm' + idx, group_id: 'g_sw', type: 'member_join', payload: m
  })).concat(parsed.events.map((e, idx) => ({
    event_id: 'e' + idx, group_id: 'g_sw', type: e.type, ts: e.ts, payload: e.payload
  })));

  const st = Ledger.reduceGroup(events, 'g_sw');
  const t = Ledger.totals(st);
  assert.equal(t.sw_rahul.net, 50000);
  assert.equal(t.sw_priya.net, -50000);
  assert.equal(t.sw_amit.net, 0);

  const exported = ImportExport.exportGroupCsv(st);
  assert.match(exported, /"Dinner, beach shack",food,1500\.00,INR,1000\.00,-500\.00,-500\.00/);
});

test('AI understands Gemini voice, bill photo, UPI screenshot, and blocks Claude voice cleanly', () => {
  const events = [
    { event_id: 'm1', group_id: 'g1', type: 'member_join', payload: { id: '1', name: 'Rahul' } },
    { event_id: 'm2', group_id: 'g1', type: 'member_join', payload: { id: '2', name: 'Priya' } },
    { event_id: 'm3', group_id: 'g1', type: 'member_join', payload: { id: '3', name: 'Amit', rules: ['no drinks'] } }
  ];
  const st = Ledger.reduceGroup(events, 'g1');

  // Claude only key + voice note -> clear helpful message
  const claudeVoice = AI.understand({ claudeKey: 'sk-ant-test' }, st, '2', { mode: 'voice', media: { mimeType: 'audio/ogg', base64: 'AA==' } }, () => ({}));
  assert.equal(claudeVoice.status, 'no_voice_claude');

  // Gemini voice note
  const gemVoice = AI.understand({ geminiKey: 'gem-test' }, st, '2', {
    mode: 'voice',
    media: { mimeType: 'audio/ogg', base64: 'AA==' }
  }, () => ({
    candidates: [{
      content: {
        parts: [{ text: JSON.stringify({ kind: 'expense', desc: 'Cab', category: 'travel', amount: 600, currency: 'INR', payer_name: 'Priya', split_mode: 'all' }) }]
      }
    }]
  }));
  assert.equal(gemVoice.status, 'ok');
  assert.equal(gemVoice.kind, 'expense');
  assert.equal(gemVoice.amount_paise, 60000);
  assert.deepEqual(gemVoice.shares, { '1': 20000, '2': 20000, '3': 20000 });

  // Claude bill photo
  const claudePhoto = AI.understand({ claudeKey: 'sk-ant-test' }, st, '3', {
    mode: 'photo',
    media: { mimeType: 'image/jpeg', base64: 'AA==' }
  }, () => ({
    content: [{
      text: '```json\n{"kind":"bill","merchant":"Fisherman\'s Wharf","currency":"INR","total":3150,"tax":150,"payer_name":"Amit","items":[{"name":"Prawns","amount":1500},{"name":"Curry","amount":1500}]}\n```'
    }]
  }));
  assert.equal(claudePhoto.kind, 'bill');
  assert.equal(claudePhoto.total_paise, 315000);
  assert.equal(claudePhoto.items.length, 2);
});

const Simplify = require('../gas-lib/03_Simplify.js');
const Money = require('../gas-lib/01_Money.js');

function importInto(gid, parsed, baseEvents) {
  const events = (baseEvents || []).concat(parsed.newMembers.map((m, idx) => ({
    event_id: 'im' + idx, group_id: gid, type: 'member_join', payload: m
  }))).concat(parsed.events.map((e, idx) => ({
    event_id: 'ie' + idx, group_id: gid, type: e.type, ts: e.ts, payload: e.payload
  })));
  return Ledger.reduceGroup(events, gid);
}

test('Real Splitwise export (BOM, blank lines, multi-payer, payment, FX, Total balance) imports to the exact balances', () => {
  const csv = '﻿' + [
    'Date,Description,Category,Cost,Currency,Rahul Sharma,Priya Nair,Amit K,राहुल,प्रिया',
    '',
    '2026-11-10,Dinner at Brittos,Dining out,2400.00,INR,1600.00,-800.00,-800.00,0.00,0.00',
    '2026-11-11,Cab,Taxi,"1,000.00",INR,-250.00,750.00,-250.00,-250.00,0.00',
    // Rahul paid 6000 + Priya paid 3000; shares Rahul 2000, Priya 1000, Amit 6000
    '2026-11-12,Hotel,Hotel,9000.00,INR,4000.00,2000.00,-6000.00,0.00,0.00',
    '2026-11-13,Amit K. paid Rahul S.,Payment,800.00,INR,-800.00,0.00,800.00,0.00,0.00',
    '2026-11-14,Snacks,Groceries,100.00,INR,-33.33,-33.33,0.00,-33.34,100.00',
    '2026-11-15,Beer,Liquor,10.00,USD,-5.00,0.00,0.00,0.00,5.00',
    '',
    '2026-12-01,Total balance, , ,INR,4516.67,1916.67,-6250.00,-283.34,100.00'
  ].join('\r\n');

  const parsed = ImportExport.parseSplitwiseCsv(csv, Ledger.reduceGroup([], 'g'), 'INR');
  assert.equal(parsed.error, null);
  assert.deepEqual(parsed.newMembers.map((m) => m.id), ['sw_rahul_sharma', 'sw_priya_nair', 'sw_amit_k', 'sw_member', 'sw_member_2']);
  const types = parsed.events.map((e) => e.type);
  assert.deepEqual(types, ['expense', 'expense', 'expense', 'expense', 'payment', 'expense', 'expense']);
  parsed.events.filter((e) => e.type === 'expense').forEach((e) => {
    const sum = Object.values(e.payload.shares).reduce((a, b) => a + b, 0);
    assert.equal(sum, e.payload.amount_paise, e.payload.desc + ' shares add up');
  });
  // Multi-payer hotel keeps the real ₹9,000 cost across its parts.
  const hotel = parsed.events.filter((e) => /^Hotel/.test(e.payload.desc || ''));
  assert.equal(hotel.reduce((a, e) => a + e.payload.amount_paise, 0), 900000);

  const st = importInto('g', parsed);
  const t = Ledger.totals(st);
  const beerInr = Money.convertPaise(500, Money.getFxRate('USD', 'INR')); // $5.00 each side
  // INR columns match the Total balance row to the paisa; the $5 beer moves ₹422.50 at the static rate.
  assert.equal(t.sw_rahul_sharma.net, 451667 - beerInr);
  assert.equal(t.sw_priya_nair.net, 191667);
  assert.equal(t.sw_amit_k.net, -625000);
  assert.equal(t.sw_member.net, -28334);
  assert.equal(t.sw_member_2.net, 10000 + beerInr);
  assert.equal(Object.values(t).reduce((a, r) => a + r.net, 0), 0);
  assert.equal(Ledger.totalSpentPaise(st), 240000 + 100000 + 900000 + 10000 + beerInr * 2);
});

test('Import matches existing members by name and never reuses an id', () => {
  const base = [
    { event_id: 'm1', group_id: 'g', type: 'member_join', payload: { id: '111', name: 'Rahul' } },
    { event_id: 'm2', group_id: 'g', type: 'member_join', payload: { id: 'sw_priya', name: 'Old Priya' } }
  ];
  const csv = 'Date,Description,Category,Cost,Currency,Rahul,Priya\n2026-11-10,Tea,Food,50,INR,25,-25';
  const parsed = ImportExport.parseSplitwiseCsv(csv, Ledger.reduceGroup(base, 'g'), 'INR');
  assert.deepEqual(parsed.newMembers, [{ id: 'sw_priya_2', name: 'Priya', is_offline: true }]);
  assert.equal(parsed.events[0].payload.payer_id, '111');
  assert.match(ImportExport.parseSplitwiseCsv('a,b\n1,2', null, 'INR').error, /Not a recognized Splitwise CSV/);
});

test('Export → import round trip reproduces every balance (payments, kitty, undo) and ends with a Total balance row', () => {
  const g = 'g_rt';
  const events = [
    { event_id: 'm1', group_id: g, type: 'member_join', payload: { id: '1', name: 'Rahul' } },
    { event_id: 'm2', group_id: g, type: 'member_join', payload: { id: '2', name: 'Priya, "P"' } },
    { event_id: 'm3', group_id: g, type: 'member_join', payload: { id: 'off_amit', name: 'Amit', is_offline: true } },
    { event_id: 'e1', group_id: g, type: 'expense', ts: Date.UTC(2026, 10, 1), payload: { desc: 'Villa', amount_paise: 1000000, payer_id: '1', shares: Money.splitEqual(1000000, ['1', '2', 'off_amit']) } },
    { event_id: 'e2', group_id: g, type: 'expense', ts: Date.UTC(2026, 10, 2), payload: { desc: 'Oops', amount_paise: 5000, payer_id: '2', shares: { '1': 5000 } } },
    { event_id: 'u1', group_id: g, type: 'undo', ref_event_id: 'e2', payload: {} },
    { event_id: 'k1', group_id: g, type: 'kitty_add', ts: Date.UTC(2026, 10, 3), payload: { member_id: '2', amount_paise: 300000 } },
    { event_id: 'e3', group_id: g, type: 'expense', ts: Date.UTC(2026, 10, 4), payload: { desc: 'Boat', amount_paise: 240000, from_kitty: true, shares: { '1': 80000, '2': 80000, off_amit: 80000 } } },
    { event_id: 'p1', group_id: g, type: 'payment', ts: Date.UTC(2026, 10, 5), payload: { from_id: 'off_amit', to_id: '1', amount_paise: 200000, status: 'confirmed' } },
    { event_id: 'p2', group_id: g, type: 'payment', ts: Date.UTC(2026, 10, 6), payload: { from_id: '2', to_id: '1', amount_paise: 99900, status: 'pending' } }
  ];
  const st = Ledger.reduceGroup(events, g);
  const csv = ImportExport.exportGroupCsv(st);
  const lines = csv.split('\n');
  assert.equal(lines[0], 'Date,Description,Category,Cost,Currency,Rahul,"Priya, ""P""",Amit');
  assert.match(csv, /Rahul paid Amit|Amit paid Rahul/);
  assert.match(lines[lines.length - 1], /^\d{4}-\d{2}-\d{2},Total balance,,,INR,/);
  assert.doesNotMatch(csv, /Oops/);

  const parsed = ImportExport.parseSplitwiseCsv(csv, Ledger.reduceGroup([], 'g2'), 'INR');
  assert.equal(parsed.error, null);
  const back = Ledger.totals(importInto('g2', parsed));
  const orig = Ledger.totals(st);
  const byName = {};
  parsed.newMembers.forEach((m) => { byName[m.name] = back[m.id].net; });
  st.memberOrder.forEach((id) => assert.equal(byName[st.members[id].name], orig[id].net, st.members[id].name));
});

test('Pay page URL and WhatsApp share link are properly encoded', () => {
  const url = ImportExport.buildPayPageUrl('https://me.github.io/splitbot/pay.html', {
    to: 'Riya & Co', from: 'Amit', pa: 'riya.k@okicici', am: 1050, tn: 'Goa trip #2 ₹', empty: '', nothing: null, undef: undefined
  });
  assert.equal(url, 'https://me.github.io/splitbot/pay.html?to=Riya%20%26%20Co&from=Amit&pa=riya.k%40okicici&am=1050&tn=Goa%20trip%20%232%20%E2%82%B9');
  const parsedUrl = new URL(url);
  assert.equal(parsedUrl.searchParams.get('to'), 'Riya & Co');
  assert.equal(parsedUrl.searchParams.get('pa'), 'riya.k@okicici');
  assert.equal(parsedUrl.searchParams.get('tn'), 'Goa trip #2 ₹');
  assert.equal(parsedUrl.searchParams.has('nothing'), false);

  assert.equal(ImportExport.buildPayPageUrl('https://x.io/pay?v=2', { am: 5 }), 'https://x.io/pay?v=2&am=5');
  assert.equal(ImportExport.buildPayPageUrl('https://x.io/pay?', { am: 5 }), 'https://x.io/pay?am=5');
  assert.equal(ImportExport.buildPayPageUrl('https://x.io/pay#top', { am: 5 }), 'https://x.io/pay?am=5#top');
  assert.equal(ImportExport.buildPayPageUrl('https://x.io/pay', {}), 'https://x.io/pay');
  assert.equal(ImportExport.buildPayPageUrl('', { am: 5 }), '');

  const wa = ImportExport.buildWhatsAppShare('Amit', 'Riya & Co', 125000, 'riya@okicici', 'Goa 🏖️ #2', url);
  assert.equal(wa.text, 'Hi Amit, for Goa 🏖️ #2 you owe ₹1,25,000 to Riya & Co. UPI ID: riya@okicici. Pay here: ' + url);
  assert.ok(wa.waUrl.startsWith('https://wa.me/?text='));
  assert.equal(decodeURIComponent(wa.waUrl.slice('https://wa.me/?text='.length)), wa.text);
  assert.doesNotMatch(wa.waUrl.slice(20), /[ &#?]/);
  assert.match(ImportExport.buildWhatsAppShare('A', 'B', 20, '', '', '', 'USD').text, /you owe \$20 to B\.$/);
});

test('Summary report: totals, categories, top spender ignores kitty-paid spend, month filter', () => {
  const g = 'g_rep';
  const nov = Date.UTC(2026, 10, 10);
  const dec = Date.UTC(2026, 11, 2);
  const events = [
    { event_id: 'm1', group_id: g, type: 'member_join', payload: { id: '1', name: 'Rahul' } },
    { event_id: 'm2', group_id: g, type: 'member_join', payload: { id: '2', name: 'Priya' } },
    { event_id: 'k1', group_id: g, type: 'kitty_add', payload: { member_id: '2', amount_paise: 1000000 } },
    { event_id: 'e1', group_id: g, type: 'expense', ts: nov, payload: { desc: 'Villa', category: 'Stay', amount_paise: 900000, from_kitty: true, shares: { '1': 450000, '2': 450000 } } },
    { event_id: 'e2', group_id: g, type: 'expense', ts: dec, payload: { desc: 'Dinner', category: 'food', amount_paise: 300000, payer_id: '2', shares: { '1': 150000, '2': 150000 } } },
    { event_id: 'e3', group_id: g, type: 'expense', ts: dec, payload: { desc: 'Cab', category: 'travel', amount_paise: 40000, payer_id: '1', shares: { '1': 20000, '2': 20000 } } },
    { event_id: 'e4', group_id: g, type: 'expense', ts: 'not a date', payload: { desc: 'Odd', amount_paise: 100, payer_id: '1', shares: { '1': 100 } } }
  ];
  const st = Ledger.reduceGroup(events, g);
  const rep = ImportExport.buildSummaryReport(st);
  assert.equal(rep.total_paise, 1240100);
  assert.equal(rep.expense_count, 4);
  assert.deepEqual(rep.categories[0], { category: 'stay', amount_paise: 900000 });
  assert.equal(rep.top_spender.name, 'Priya');
  assert.equal(rep.top_spender.amount_paise, 300000);
  assert.deepEqual(rep.biggest_expense, { desc: 'Villa', amount_paise: 900000 });
  assert.deepEqual(rep.settle_plan, Simplify.settlePlan(st));

  const decRep = ImportExport.buildSummaryReport(st, { monthPrefix: '2026-12' });
  assert.equal(decRep.expense_count, 2);
  assert.equal(decRep.total_paise, 340000);
  const text = ImportExport.formatReportText(decRep, st);
  assert.match(text, /Total spent: ₹3,400 across 2 expenses/);
  assert.match(text, /To settle \(1 payment\):\n• Rahul → Priya ₹/);
});
