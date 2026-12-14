/**
 * Mini App <-> Apps Script API contract tests.
 *
 * - Transport: the local server emulates a deployed Apps Script Web App (302 to an
 *   echo URL, HTTP 200 with `_status`, no CORS preflight support), and docs/app.js
 *   must only send requests that work against it.
 * - Contract: every action and state field docs/app.js uses exists in 11_Api.js.
 * - Rules: validation and permission checks in Api.handlePost.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const Storage = require('../gas-lib/08_Storage.js');
const Telegram = require('../gas-lib/09_Telegram.js');
const Api = require('../gas-lib/11_Api.js');
const { createLocalApp, seedGoaDemo } = require('../scripts/local-server.js');

const TOKEN = '123456:LOCAL_TEST_TOKEN';
const GID = '-100999';
const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'docs', 'app.js'), 'utf8');

function initDataFor(userId, opts) {
  opts = opts || {};
  return Telegram.signInitData({
    auth_date: String(opts.authDate || Math.floor(Date.now() / 1000)),
    query_id: 'AAE' + userId,
    user: JSON.stringify({ id: Number(userId), first_name: 'U' + userId })
  }, opts.token || TOKEN);
}

function makeStore() {
  const store = Storage.createMemoryStore({ BOT_TOKEN: TOKEN, PAY_PAGE_URL: 'https://example.github.io/pay.html' });
  seedGoaDemo(store, GID);
  return store;
}

const http = {
  postJson: (url, _h, body) => (/getChatMember$/.test(url)
    ? { ok: true, result: { status: String(body.user_id) === '555' ? 'left' : 'member' } }
    : { ok: true, result: {} })
};

function post(store, userId, action, fields) {
  return Api.handlePost(JSON.stringify(Object.assign({ action, group: GID, initData: initDataFor(userId) }, fields || {})), store, http);
}

async function withServer(opts, fn) {
  const app = createLocalApp(opts);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  try {
    return await fn(base, app);
  } finally {
    await new Promise((r) => app.server.close(r));
  }
}

test('local server behaves like Apps Script: 302 to echo URL, _status in body, no preflight', async () => {
  await withServer({ nonMemberIds: ['555'] }, async (base) => {
    const pre = await fetch(base + '/exec?api=1', {
      method: 'OPTIONS',
      headers: { Origin: 'https://cube-vg.github.io', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' }
    });
    assert.equal(pre.status, 405);
    assert.equal(pre.headers.get('access-control-allow-origin'), null);

    const qs = new URLSearchParams({ action: 'state', group: GID, initData: initDataFor(101) });
    const hop = await fetch(base + '/exec?' + qs, { redirect: 'manual' });
    assert.equal(hop.status, 302);
    assert.equal(hop.headers.get('access-control-allow-origin'), '*');
    assert.match(hop.headers.get('location'), /\/macros\/echo\?user_content_key=/);

    const got = await (await fetch(base + '/exec?' + qs)).json();
    assert.equal(got._status, 200);
    assert.equal(got.ok, true);
    assert.equal(got.actor_id, '101');

    // Without initData (page opened in a plain browser) the API answers HTTP 200 + _status 401.
    const anon = await fetch(base + '/exec?action=state&group=' + GID);
    assert.equal(anon.status, 200);
    const anonBody = await anon.json();
    assert.equal(anonBody._status, 401);
    assert.match(anonBody.error, /Open SplitBot from Telegram/);

    const outsider = await (await fetch(base + '/exec?' + new URLSearchParams({ group: GID, initData: initDataFor(555) }))).json();
    assert.equal(outsider._status, 403);
  });
});

test('Mini App POST as text/plain JSON with signed initData mutates the ledger', async () => {
  await withServer({}, async (base) => {
    const body = {
      action: 'add_expense', group: GID, initData: initDataFor(102), demo: '0',
      desc: 'Parasailing', amount: 1200, currency: 'INR', payer_id: '102', category: 'general', split_ids: ['101', '102', '103']
    };
    const res = await fetch(base + '/exec?api=1', { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) });
    const out = await res.json();
    assert.equal(out._status, 200, out.error);
    const exp = out.expenses.find((e) => e.desc === 'Parasailing');
    assert.ok(exp);
    assert.deepEqual(exp.shares, { 101: 40000, 102: 40000, 103: 40000 });

    // A telegram webhook POST (no api=1/action) still goes to the bot and is answered 200 directly.
    const hook = await fetch(base + '/exec?k=local_secret', { method: 'POST', body: JSON.stringify({ update_id: 1 }), redirect: 'manual' });
    assert.equal(hook.status, 200);
  });
});

test('docs/app.js only sends CORS-simple requests (no preflight against Apps Script)', () => {
  assert.doesNotMatch(APP_JS, /application\/json/, 'POST bodies must not be sent as application/json');
  const headerBlocks = APP_JS.match(/headers:\s*\{[^}]*\}/g) || [];
  headerBlocks.forEach((h) => assert.match(h, /^headers:\s*\{\s*'Content-Type':\s*'text\/plain;charset=utf-8'\s*\}$/, h));
  assert.match(APP_JS, /apiUrlWith\('api=1'\)/, 'POST must carry ?api=1 so 12_Entry routes it to the API, not the bot');
});

test('every action docs/app.js posts is handled by Api.handlePost', () => {
  const used = new Set();
  for (const m of APP_JS.matchAll(/(?:apiPost|mutate)\('([a-z_]+)'/g)) used.add(m[1]);
  // The edit/add submit picks the action with a ternary: mutate(id ? 'edit_expense' : 'add_expense', ...)
  for (const m of APP_JS.matchAll(/mutate\([a-z]+(?: === '[a-z]+')? \? '([a-z_]+)' : '([a-z_]+)'/g)) { used.add(m[1]); used.add(m[2]); }
  // Leaving needs a zero balance and deleting needs the chat's owner: both have their own tests below.
  const ownTests = ['leave_group', 'delete_group', 'invite_link', 'person_link', 'remove_member'];

  const store = makeStore();
  const st = Api.buildGroupPayload(store, GID, '101');
  const billId = st.bills[0].bill_id;
  const expId = st.expenses[0].event_id;
  const top = store.appendEvent({ group_id: GID, type: 'kitty_add', actor_id: '101', payload: { member_id: '102', amount_paise: 30000 } });
  const samples = {
    add_expense: { desc: 'Tea', amount: 40, payer_id: '101', split_ids: ['101', '102'] },
    edit_expense: { event_id: expId, desc: 'Tea', amount: 50, payer_id: '101', split_ids: ['101', '102'] },
    confirm_payment: { from_id: '103', to_id: '102', amount: 100 },
    update_settings: { settings: { simplify: false } },
    bill_claim: { bill_id: billId, item_id: 'i3', member_id: '101', claimed: true },
    bill_finalize: { bill_id: billId },
    kitty_add: { member_id: '101', amount: 500 },
    kitty_edit: { event_id: top.event_id, amount: 250 },
    add_member: { name: 'Mom' },
    update_member: { member_id: '104', rules: ['no drinks', 'veg'] },
    import_csv: { csv: 'Date,Description,Category,Cost,Currency,Rahul,Riya\n2026-11-01,Snacks,Food,200,INR,100,-100' },
    undo: { event_id: expId },
    rejoin_group: {}
  };
  assert.deepEqual([...used].sort(), Object.keys(samples).concat(ownTests).sort(), 'app.js actions and tested API actions differ');
  for (const action of Object.keys(samples)) {
    const r = post(store, '101', action, samples[action]);
    assert.equal(r.status, 200, action + ': ' + JSON.stringify(r.body.error));
    assert.equal(r.body.ok, true, action);
  }
});

test('every state field docs/app.js reads is present in the API payload', () => {
  const payload = Api.buildGroupPayload(makeStore(), GID, '101');
  const fields = new Set([...APP_JS.matchAll(/\bstate\.([a-z_]+)/g)].map((m) => m[1]));
  for (const f of fields) assert.ok(f in payload, 'API payload is missing state.' + f);
  for (const f of ['total_paise', 'categories', 'expense_count', 'top_spender']) assert.ok(f in payload.report, 'report.' + f);
  const plan = payload.simplified_debts[0];
  assert.deepEqual(Object.keys(plan).filter((k) => ['from', 'to', 'amount'].includes(k)).sort(), ['amount', 'from', 'to']);
  assert.equal(typeof payload.why_map[plan.from + '->' + plan.to], 'string');
  assert.ok(Array.isArray(payload.payments) && payload.payments[0].event_id);
});

test('my_groups lists every group the caller is in with only their own balance', () => {
  const store = makeStore();
  store.appendEvent({ group_id: '-200', type: 'member_join', actor_id: '900', payload: { id: '900', name: 'Stranger' } });
  store.appendEvent({ group_id: '-200', type: 'member_join', actor_id: '101', payload: { id: '101', name: 'Rahul' } });
  store.appendEvent({ group_id: '-200', type: 'group_settings', actor_id: '900', payload: { title: 'Flat 4B' } });
  store.appendEvent({ group_id: '-200', type: 'expense', actor_id: '900', ts: Date.now() + 1000, payload: { desc: 'Rent', amount_paise: 100000, payer_id: '900', shares: { 900: 50000, 101: 50000 } } });
  // A group the caller is not in, one they joined with no expenses yet, one they left with nothing open.
  store.appendEvent({ group_id: '-300', type: 'member_join', actor_id: '900', payload: { id: '900', name: 'Stranger' } });
  store.appendEvent({ group_id: '-400', type: 'member_join', actor_id: '101', payload: { id: '101', name: 'Rahul' } });
  store.appendEvent({ group_id: '-500', type: 'member_join', actor_id: '101', payload: { id: '101', name: 'Rahul' } });
  store.appendEvent({ group_id: '-500', type: 'member_update', actor_id: 'bot', payload: { id: '101', left: true } });
  const res = Api.handleGet({ group: GID, initData: initDataFor(101) }, store, http);
  const mine = res.body.my_groups;
  assert.deepEqual(mine.map((g) => g.group_id).sort(), ['-200', '-400', GID].sort());
  assert.equal(mine[0].group_id, '-200', 'newest activity first');
  const flat = mine.find((g) => g.group_id === '-200');
  assert.deepEqual(flat, { group_id: '-200', title: 'Flat 4B', photo: '', currency: 'INR', net_paise: -50000, people: 2, last_ts: flat.last_ts, rev: flat.rev });
  // rev moves only for the group that got a new row.
  const goaRev = mine.find((g) => g.group_id === GID).rev;
  store.appendEvent({ group_id: '-200', type: 'expense', actor_id: '900', payload: { desc: 'Wifi', amount_paise: 60000, payer_id: '900', shares: { 900: 30000, 101: 30000 } } });
  const after = Api.buildGroupPayload(store, GID, '101').my_groups;
  assert.notEqual(after.find((g) => g.group_id === '-200').rev, flat.rev);
  assert.equal(after.find((g) => g.group_id === GID).rev, goaRev);
  // A row changed by hand in the Sheet moves every group's rev, so phones fetch them again.
  store.props.set('EVENTS_EDITED', '1765400000000');
  assert.notEqual(Api.buildGroupPayload(store, GID, '101').my_groups.find((g) => g.group_id === GID).rev, goaRev);
  assert.equal(mine.find((g) => g.group_id === GID).net_paise, Math.round(res.body.totals['101'].net));
  assert.ok(!('cross_group' in res.body));
  // The stranger sees their groups, not the caller's.
  const other = Api.buildGroupPayload(store, '-200', '900').my_groups;
  assert.deepEqual(other.map((g) => g.group_id).sort(), ['-200', '-300']);
});

test('auth: tampered, expired and wrong-bot initData are rejected', () => {
  const store = makeStore();
  const good = initDataFor(101);
  assert.equal(Api.handleGet({ group: GID, initData: good }, store, http).status, 200);
  assert.equal(Api.handleGet({ group: GID, initData: good.replace('U101', 'U102') }, store, http).status, 401);
  assert.equal(Api.handleGet({ group: GID, initData: initDataFor(101, { authDate: Math.floor(Date.now() / 1000) - 2 * 86400 }) }, store, http).status, 401);
  assert.equal(Api.handleGet({ group: GID, initData: initDataFor(101, { token: '999:OTHER' }) }, store, http).status, 401);
  assert.equal(Api.handleGet({ group: GID, initData: initDataFor(555) }, store, http).status, 403);
  assert.equal(Api.handleGet({ group: GID }, store, http).status, 401);
  // demo=1 is ignored unless the sheet explicitly allows demo API access
  assert.equal(Api.handleGet({ group: GID, demo: '1' }, store, http).status, 401);
});

test('add/edit expense validation keeps phantom members and NaN amounts out of the ledger', () => {
  const store = makeStore();
  const before = store.listEvents(GID).length;
  assert.equal(post(store, '101', 'add_expense', { desc: 'x', amount: 'abc', payer_id: '101' }).status, 400);
  assert.equal(post(store, '101', 'add_expense', { desc: 'x', amount: -5, payer_id: '101' }).status, 400);
  assert.equal(post(store, '101', 'add_expense', { desc: 'x', amount: 100, payer_id: '101', split_ids: [] }).status, 400);
  assert.equal(post(store, '101', 'add_expense', { desc: 'x', amount: 100, payer_id: 'ghost' }).status, 400);
  assert.equal(post(store, '101', 'add_expense', { desc: 'x', amount: 100, payer_id: '101', split_ids: ['101', 'ghost'] }).status, 400);
  assert.equal(post(store, '101', 'add_expense', { desc: 'x', amount: 100, payer_id: '101', shares_paise: { 101: 5000, 102: 4000 } }).status, 400);
  assert.equal(post(store, '101', 'confirm_payment', { from_id: '103', to_id: '102', amount: 'NaN' }).status, 400);
  assert.equal(post(store, '101', 'kitty_add', { member_id: '101', amount: 0 }).status, 400);
  assert.equal(store.listEvents(GID).length, before, 'rejected requests must not append events');

  // Foreign-currency add, then edit back to INR: orig_* fields follow the edit.
  const added = post(store, '101', 'add_expense', { desc: 'Souvenir', amount: 10, currency: 'USD', payer_id: '101', split_ids: ['101', '102'] });
  const ex = added.body.expenses.find((e) => e.desc === 'Souvenir');
  assert.equal(ex.orig_currency, 'USD');
  assert.equal(ex.amount_paise, 84500);
  const edited = post(store, '102', 'edit_expense', { event_id: ex.event_id, desc: 'Souvenir', amount: 900, currency: 'INR', payer_id: '102', category: 'general', split_ids: ['101', '102', '103'] });
  const ex2 = edited.body.expenses.find((e) => e.event_id === ex.event_id);
  assert.equal(ex2.amount_paise, 90000);
  assert.equal(ex2.orig_currency, 'INR');
  assert.equal(ex2.orig_amount_paise, 90000);
  assert.equal(ex2.payer_id, '102');
  assert.deepEqual(Object.keys(ex2.shares).sort(), ['101', '102', '103']);
  assert.equal(edited.body.members.length, 4);

  post(store, '101', 'undo', { event_id: ex.event_id });
  assert.equal(post(store, '101', 'edit_expense', { event_id: ex.event_id, amount: 1, payer_id: '101' }).status, 404);
});

test('payments: payer cannot confirm their own payment, receiver can, and it can be undone', () => {
  const store = makeStore();
  const self = post(store, '103', 'confirm_payment', { from_id: '103', to_id: '102', amount: 500 });
  assert.equal(self.status, 403);
  const ok = post(store, '102', 'confirm_payment', { from_id: '103', to_id: '102', amount: 500 });
  assert.equal(ok.status, 200);
  const pay = ok.body.payments.find((p) => p.from_id === '103' && p.amount_paise === 50000);
  assert.ok(pay);
  assert.equal(pay.confirmed_by, '102');
  const undone = post(store, '102', 'undo', { event_id: pay.event_id });
  assert.ok(!undone.body.payments.some((p) => p.event_id === pay.event_id));
});

test('bill claims are idempotent with explicit claimed flag; settings are whitelisted', () => {
  const store = makeStore();
  const billId = Api.buildGroupPayload(store, GID, '101').bills[0].bill_id;
  post(store, '103', 'bill_claim', { bill_id: billId, item_id: 'i3', member_id: '103', claimed: true });
  const twice = post(store, '103', 'bill_claim', { bill_id: billId, item_id: 'i3', member_id: '103', claimed: true });
  assert.deepEqual(twice.body.bills[0].items.find((i) => i.id === 'i3').claimed_by, ['103']);
  const off = post(store, '103', 'bill_claim', { bill_id: billId, item_id: 'i3', member_id: '103', claimed: false });
  assert.deepEqual(off.body.bills[0].items.find((i) => i.id === 'i3').claimed_by, []);
  assert.equal(post(store, '103', 'bill_claim', { bill_id: billId, item_id: 'i3', member_id: 'ghost' }).status, 400);

  store.appendEvent({ group_id: GID, type: 'group_settings', actor_id: 'bot', payload: { budget_alert_80_sent: true } });
  const s = post(store, '101', 'update_settings', { settings: { budget_paise: 5000000, kitty_holder_id: '104', trip_closed: true } });
  assert.equal(s.status, 200);
  assert.equal(s.body.settings.budget_paise, 5000000);
  assert.equal(s.body.settings.budget_alert_80_sent, false, 'new budget re-arms the 80% alert');
  assert.notEqual(s.body.settings.kitty_holder_id, '104');
  assert.equal(s.body.settings.trip_closed, false);
  assert.equal(post(store, '101', 'update_settings', { settings: { budget_paise: -1 } }).status, 400);
  assert.equal(post(store, '101', 'nope', {}).status, 400);
  assert.equal(Api.handlePost('{not json', store, http).status, 400);
});

test('a group member who opens the app is in its splits; someone who left is out of new default splits', () => {
  const store = makeStore();
  const opened = Api.handleGet({ action: 'state', group: GID, initData: initDataFor('777') }, store, http);
  assert.equal(opened.status, 200);
  const me = opened.body.members.find((m) => m.id === '777');
  assert.ok(me, 'the person who opened the app is a member now');
  assert.equal(me.name, 'U777');
  assert.equal(me.left, false);

  store.appendEvent({ group_id: GID, type: 'member_update', actor_id: '777', payload: { id: '777', left: true } });
  const res = post(store, '101', 'add_expense', { desc: 'Chai', amount: 100, payer_id: '101' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const ex = res.body.expenses.find((e) => e.desc === 'Chai');
  assert.ok(ex && !('777' in ex.shares), 'left members are not in a split by default');
});

test('a home-screen device key signs in without Telegram, renews itself, and can be refused', () => {
  const store = makeStore();
  const viaTg = Api.handleGet({ action: 'state', group: GID, initData: initDataFor(101) }, store, http);
  assert.equal(viaTg.status, 200);
  const key = viaTg.body.device_key;
  assert.match(key, /^101\.[0-9a-z]+\.[0-9a-f]{32}$/, 'opening in Telegram hands the app a device key');

  const viaKey = Api.handleGet({ action: 'state', group: GID, key }, store, http);
  assert.equal(viaKey.status, 200);
  assert.equal(viaKey.body.actor_id, '101');
  assert.equal(viaKey.body.device_key, undefined, 'a fresh key is not re-issued on every call');

  // An expired Telegram sign-in falls back to the key the phone holds.
  const stale = initDataFor(101, { authDate: Math.floor(Date.now() / 1000) - 3 * 86400 });
  assert.equal(Api.handleGet({ action: 'state', group: GID, initData: stale }, store, http).status, 401);
  assert.equal(Api.handleGet({ action: 'state', group: GID, initData: stale, key }, store, http).status, 200);

  const tampered = key.replace(/^101\./, '102.');
  assert.equal(Api.handleGet({ action: 'state', group: GID, key: tampered }, store, http).status, 401);
  const otherBot = Api.signDeviceKey(101, Date.now() / 1000, '999:OTHER');
  assert.equal(Api.handleGet({ action: 'state', group: GID, key: otherBot }, store, http).status, 401);
  const old = Api.signDeviceKey(101, Date.now() / 1000 - 400 * 86400, TOKEN);
  const oldRes = Api.handleGet({ action: 'state', group: GID, key: old }, store, http);
  assert.equal(oldRes.status, 401);
  assert.match(oldRes.body.error, /Open SplitBot from your Telegram group/);

  const weekOld = Api.signDeviceKey(101, Date.now() / 1000 - 8 * 86400, TOKEN);
  const renewed = Api.handleGet({ action: 'state', group: GID, key: weekOld }, store, http);
  assert.equal(renewed.status, 200);
  assert.match(renewed.body.device_key, /^101\./, 'a key older than a week comes back renewed');

  // Someone who left the Telegram group is refused even with a valid key.
  const leftKey = Api.signDeviceKey(555, Date.now() / 1000, TOKEN);
  assert.equal(Api.handleGet({ action: 'state', group: GID, key: leftKey }, store, http).status, 403);
  assert.equal(Api.handlePost(JSON.stringify({ action: 'add_expense', group: GID, key: leftKey, desc: 'x', amount: 10 }), store, http).status, 403);
});

test('a change sent twice with the same op_id is saved once, even if it would fail the checks now', () => {
  const store = makeStore();
  const count = () => store.listEvents(GID).length;
  const key = Api.signDeviceKey(101, Date.now() / 1000, TOKEN);
  const send = (action, fields) => Api.handlePost(JSON.stringify(Object.assign({ action, group: GID, key }, fields)), store, http);

  const first = send('add_expense', { op_id: 'k3j9x2abcd01', desc: 'Offline dinner', amount: 900, payer_id: '101', split_ids: ['101', '102', '103'] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const ex = first.body.expenses.find((e) => e.desc === 'Offline dinner');
  assert.equal(ex.event_id, 'op_k3j9x2abcd01', 'the app knows the id before the server answers');
  const n = count();

  const again = send('add_expense', { op_id: 'k3j9x2abcd01', desc: 'Offline dinner', amount: 900, payer_id: '101', split_ids: ['101', '102', '103'] });
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(count(), n, 'no second row');
  assert.equal(again.body.expenses.filter((e) => e.desc === 'Offline dinner').length, 1);

  // Even a retry that would now be refused (unknown person in the split) reports success.
  const changed = send('add_expense', { op_id: 'k3j9x2abcd01', desc: 'Offline dinner', amount: 900, split_ids: ['ghost'] });
  assert.equal(changed.status, 200);
  assert.equal(count(), n);

  // Edit, undo and settle-up queued behind it reference the known id and are deduplicated too.
  assert.equal(send('edit_expense', { op_id: 'edit00000001', event_id: ex.event_id, amount: 1200, split_ids: ['101', '102'] }).status, 200);
  assert.equal(send('edit_expense', { op_id: 'edit00000001', event_id: ex.event_id, amount: 1200, split_ids: ['101', '102'] }).body.duplicate, true);
  assert.equal(count(), n + 1);
  const pay = { op_id: 'pay000000001', from_id: '102', to_id: '101', amount: 50 };
  assert.equal(send('confirm_payment', pay).status, 200);
  assert.equal(send('confirm_payment', pay).body.duplicate, true);
  assert.equal(send('undo', { op_id: 'undo00000001', event_id: ex.event_id }).status, 200);
  assert.equal(send('undo', { op_id: 'undo00000001', event_id: ex.event_id }).body.duplicate, true);
  assert.equal(count(), n + 3);
  assert.ok(!send('add_expense', { desc: 'probe', amount: 1, op_id: 'bad id!' }).body.expenses.some((e) => e.event_id === 'op_bad id!'), 'malformed op ids are ignored');

  // The store itself refuses a second row with the same id (two requests racing).
  const dup = store.appendEvent({ event_id: 'op_k3j9x2abcd01', unique: true, group_id: GID, type: 'expense', payload: {} });
  assert.equal(dup.duplicate, true);
});

test('an app that already has the latest version gets a tiny "nothing new" answer; any change sends the group again', () => {
  const store = makeStore();
  const get = (since) => Api.handleGet({ action: 'state', group: GID, initData: initDataFor(101), since }, store, http);
  const full = get('');
  assert.equal(full.status, 200);
  assert.ok(full.body.version && Array.isArray(full.body.expenses) && Array.isArray(full.body.activity));
  const same = get(full.body.version);
  // (device_key: the phone's own sign-in, renewed while Telegram's lasts.)
  assert.deepEqual(Object.keys(same.body).filter((k) => k !== 'device_key').sort(), ['can_delete', 'ok', 'same', 'version']);
  assert.ok(JSON.stringify(Object.assign({}, same.body, { device_key: '' })).length < 100);

  // Someone else adds an expense: the old version no longer matches, so the full group comes back.
  const saved = post(store, 102, 'add_expense', { desc: 'Chai', amount: 60, payer_id: '102', split_ids: ['101', '102'] });
  assert.notEqual(saved.body.version, full.body.version);
  const after = get(full.body.version);
  assert.ok(after.body.expenses.some((e) => e.desc === 'Chai'));
  assert.equal(after.body.version, saved.body.version, 'the answer to a save carries the version that includes it');
  assert.equal(get(saved.body.version).body.same, true);
});

test('leave group: only with a zero balance, and writing in the chat does not put you back; rejoin does', () => {
  const store = makeStore();
  const owing = post(store, '103', 'leave_group');
  assert.equal(owing.status, 409);
  assert.match(owing.body.error, /Settle up first: you still owe/);

  // Someone with nothing open can leave; the group drops off their Groups list.
  Api.handleGet({ action: 'state', group: GID, initData: initDataFor('777') }, store, http);
  const left = post(store, '777', 'leave_group');
  assert.equal(left.status, 200, JSON.stringify(left.body));
  assert.equal(left.body.members.find((m) => m.id === '777').left, true);
  assert.ok(!left.body.my_groups.some((g) => g.group_id === GID));

  // Opening the app again (or writing) keeps them out; only Rejoin brings them back.
  const Bot = require('../gas-lib/10_Bot.js');
  const Ledger = require('../gas-lib/02_Ledger.js');
  const st = Ledger.reduceGroup(store.listEvents(GID), GID);
  assert.equal(Bot.ensureInGroup(store, st, GID, { id: 777, first_name: 'U777' }), false);
  const back = post(store, '777', 'rejoin_group');
  assert.equal(back.body.members.find((m) => m.id === '777').left, false);
});

test('"nothing new" still says who may delete, so a copy saved before 4.8.0 gets the Delete button', () => {
  const store = makeStore();
  const ownerHttp = { postJson: (url, _h, body) => /getChatMember$/.test(url)
    ? { ok: true, result: { status: String(body.user_id) === '101' ? 'creator' : 'member' } } : { ok: true, result: {} } };
  const get = (uid, since) => Api.handleGet({ action: 'state', group: GID, initData: initDataFor(uid), since }, store, ownerHttp);
  const v = get(101, '').body.version;
  assert.equal(get(101, v).body.same, true);
  assert.equal(get(101, v).body.can_delete, true);
  assert.equal(get(102, v).body.can_delete, false);
});

test('a group Telegram upgraded (new id) sends the app on to the new id instead of "not a member"', () => {
  const store = makeStore();
  const NEW = '-1009999';
  const movedHttp = { postJson: (url, _h, body) => /getChatMember$/.test(url) && String(body.chat_id) === GID
    ? { ok: false, error_code: 400, description: 'Bad Request: group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: Number(NEW) } }
    : { ok: true, result: { status: 'member' } } };
  const res = Api.handleGet({ action: 'state', group: GID, initData: initDataFor(101) }, store, movedHttp);
  assert.equal(res.status, 409);
  assert.equal(res.body.moved_to, NEW);
  const post2 = Api.handlePost(JSON.stringify({ action: 'add_expense', group: GID, initData: initDataFor(101) }), store, movedHttp);
  assert.equal(post2.body.moved_to, NEW);
});

test('delete group: only the chat owner; wiped for everyone, the bot leaves, re-adding starts empty', () => {
  const store = makeStore();
  const calls = [];
  const ownerHttp = {
    postJson: (url, _h, body) => {
      calls.push(url.split('/').pop());
      if (/getChatMember$/.test(url)) return { ok: true, result: { status: String(body.user_id) === '101' ? 'creator' : 'member' } };
      return { ok: true, result: {} };
    }
  };
  const asUser = (uid, action) => Api.handlePost(JSON.stringify({ action, group: GID, initData: initDataFor(uid) }), store, ownerHttp);

  assert.equal(Api.handleGet({ action: 'state', group: GID, initData: initDataFor(102) }, store, ownerHttp).body.can_delete, false);
  assert.equal(Api.handleGet({ action: 'state', group: GID, initData: initDataFor(101) }, store, ownerHttp).body.can_delete, true);

  const refused = asUser(102, 'delete_group');
  assert.equal(refused.status, 403);

  const done = asUser(101, 'delete_group');
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.deleted.by_name, 'Rahul');
  assert.equal(done.body.expenses.length, 0);
  assert.ok(calls.includes('sendMessage') && calls.includes('leaveChat'));
  assert.ok(!done.body.my_groups.some((g) => g.group_id === GID));

  // A change that waited offline on someone's phone is refused, not saved into a dead group.
  const late = post(store, '102', 'add_expense', { desc: 'Late', amount: 100, payer_id: '102' });
  assert.equal(late.status, 410);

  // The bot added to the chat again: a fresh, empty group.
  store.appendEvent({ group_id: GID, type: 'member_join', actor_id: '102', payload: { id: '102', name: 'Riya' } });
  const fresh = Api.buildGroupPayload(store, GID, '102');
  assert.equal(fresh.deleted, null);
  assert.equal(fresh.expenses.length, 0);
  assert.deepEqual(fresh.members.map((m) => m.id), ['102']);
});

test('group photo: a small image is saved for everyone and listed in my_groups; anything else is refused', () => {
  const store = makeStore();
  const photo = 'data:image/jpeg;base64,' + 'A'.repeat(12000);
  const ok = post(store, '101', 'update_settings', { settings: { photo } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body.error));
  assert.equal(ok.body.settings.photo, photo);
  assert.equal(ok.body.my_groups.find((g) => g.group_id === GID).photo, photo);
  assert.equal(ok.body.activity[0].act, 'settings');
  assert.deepEqual(ok.body.activity[0].keys, ['photo']);
  for (const bad of ['data:text/html;base64,PHNjcmlwdD4=', 'javascript:alert(1)', 'data:image/jpeg;base64,' + 'A'.repeat(41000), 'data:image/jpeg;base64,"><img onerror=x>']) {
    const r = post(store, '101', 'update_settings', { settings: { photo: bad } });
    assert.equal(r.status, 400, bad.slice(0, 30));
  }
  const gone = post(store, '101', 'update_settings', { settings: { photo: '' } });
  assert.equal(gone.status, 200);
  assert.equal(gone.body.settings.photo, '');
});

test('group fund: a top-up can be changed or removed, and an expense can move to or from the fund', () => {
  const store = makeStore();
  const before = Api.buildGroupPayload(store, GID, '101').kitty;
  const add = post(store, '101', 'kitty_add', { member_id: '102', amount: 1000 });
  const id = Object.keys(add.body.kitty.contributions).find((k) => !before.contributions[k]);
  assert.equal(add.body.kitty.total_in_paise, before.total_in_paise + 100000);

  const edit = post(store, '101', 'kitty_edit', { event_id: id, amount: 400 });
  assert.equal(edit.status, 200);
  assert.equal(edit.body.kitty.total_in_paise, before.total_in_paise + 40000);
  const line = edit.body.activity[0];
  assert.deepEqual([line.act, line.member_id, line.from, line.amount_paise], ['kitty_edit', '102', 100000, 40000]);
  assert.equal(post(store, '101', 'kitty_edit', { event_id: id, amount: 0 }).status, 400);
  assert.equal(post(store, '101', 'kitty_edit', { event_id: 'nope', amount: 5 }).status, 404);

  const del = post(store, '101', 'undo', { event_id: id });
  assert.equal(del.body.kitty.total_in_paise, before.total_in_paise);
  assert.equal(del.body.activity[0].act, 'kitty_delete');
  assert.equal(post(store, '101', 'kitty_edit', { event_id: id, amount: 5 }).status, 404, 'a removed top-up cannot be edited');

  // Nets still add up to zero after every change.
  const sum = (b) => Object.values(b.totals).reduce((a, t) => a + Math.round(t.net), 0);
  assert.equal(sum(del.body), 0);

  const exp = post(store, '101', 'add_expense', { desc: 'Snacks', amount: 300, from_kitty: true, split_ids: ['101', '102', '103'] });
  const snack = exp.body.expenses.find((e) => e.desc === 'Snacks');
  assert.equal(snack.from_kitty, true);
  assert.equal(snack.payer_id, '');
  const back = post(store, '101', 'edit_expense', { event_id: snack.event_id, desc: 'Snacks', amount: 300, from_kitty: false, payer_id: '103', split_ids: ['101', '102', '103'] });
  const snack2 = back.body.expenses.find((e) => e.event_id === snack.event_id);
  assert.deepEqual([snack2.from_kitty, snack2.payer_id], [false, '103']);
  const again = post(store, '101', 'edit_expense', { event_id: snack.event_id, desc: 'Snacks', amount: 300, from_kitty: true, split_ids: ['101', '102', '103'] });
  assert.equal(again.body.expenses.find((e) => e.event_id === snack.event_id).from_kitty, true);
  assert.equal(sum(again.body), 0);
});

test('invite link: a public group shares its @link, a private one gets one link from the bot, kept while Telegram says it works', () => {
  const calls = [];
  const mock = (chat, made, alive) => ({
    postJson: (url, _h, body) => {
      const m = url.split('/').pop();
      calls.push(m);
      if (m === 'getChatMember') return { ok: true, result: { status: 'member' } };
      if (m === 'getChat') return { ok: true, result: chat };
      if (m === 'createChatInviteLink') return made;
      if (m === 'editChatInviteLink') return alive === false ? { ok: false, description: 'Bad Request: INVITE_HASH_EXPIRED' } : { ok: true, result: {} };
      return { ok: true, result: {} };
    }
  });
  const ask = (store, h) => Api.handlePost(JSON.stringify({ action: 'invite_link', group: GID, initData: initDataFor(101) }), store, h);

  const pub = ask(makeStore(), mock({ id: GID, username: 'goa_trip' }));
  assert.deepEqual([pub.status, pub.body.link], [200, 'https://t.me/goa_trip']);

  const store = makeStore();
  calls.length = 0;
  const made = ask(store, mock({ id: GID }, { ok: true, result: { invite_link: 'https://t.me/+AbC123' } }));
  assert.deepEqual([made.status, made.body.link], [200, 'https://t.me/+AbC123']);
  assert.ok(calls.includes('createChatInviteLink'));
  calls.length = 0;
  const again = ask(store, mock({ id: GID }, { ok: true, result: { invite_link: 'https://t.me/+Other' } }));
  assert.equal(again.body.link, 'https://t.me/+AbC123', 'the same link every time, not a new one per tap');
  assert.ok(!calls.includes('createChatInviteLink') && calls.includes('editChatInviteLink'));

  // Telegram turned the saved link off (group upgraded, link reset, bot was un-admined): a new one.
  const dead = ask(store, mock({ id: GID }, { ok: true, result: { invite_link: 'https://t.me/+Fresh9' } }, false));
  assert.equal(dead.body.link, 'https://t.me/+Fresh9');
  assert.equal(ask(store, mock({ id: GID }, { ok: true, result: { invite_link: 'https://t.me/+Other' } })).body.link, 'https://t.me/+Fresh9');
  // A dead saved link and the bot no longer an admin: the admin steps, never the dead link.
  const lost = ask(store, mock({ id: GID }, { ok: false, description: 'Bad Request: not enough rights' }, false));
  assert.equal(lost.status, 409);
  assert.equal(lost.body.needs_admin, true);

  const noAdmin = ask(makeStore(), mock({ id: GID }, { ok: false, description: 'Bad Request: not enough rights to manage chat invite links' }));
  assert.equal(noAdmin.status, 409);
  assert.equal(noAdmin.body.needs_admin, true);
  assert.match(noAdmin.body.error, /admin/);

  // Someone outside the Telegram group gets no link.
  const outsider = Api.handlePost(JSON.stringify({ action: 'invite_link', group: GID, initData: initDataFor(555) }), makeStore(), http);
  assert.equal(outsider.status, 403);
});

test('personal app link: someone added by name signs in without Telegram, and a new link turns off the old one', () => {
  const store = makeStore();
  const noTelegram = { postJson: (url) => { if (/getChatMember$/.test(url)) throw new Error('a personal link must not ask Telegram'); return { ok: true, result: {} }; } };
  const added = post(store, '101', 'add_member', { name: 'Mom' });
  const mom = added.body.members.find((m) => m.name === 'Mom');
  assert.ok(mom && !/^\d+$/.test(mom.id));

  // Only people added by name get one, and only from someone in the Telegram group.
  assert.equal(post(store, '101', 'person_link', { member_id: '102' }).status, 400);
  assert.equal(post(store, '101', 'person_link', { member_id: 'nobody' }).status, 400);
  const made = post(store, '101', 'person_link', { member_id: mom.id });
  assert.equal(made.status, 200);
  const key = made.body.key;
  assert.match(key, /^P[0-9a-z]{10}\.1\.[0-9a-f]{32}$/);

  const get = (k, gid) => Api.handleGet({ group: gid || GID, key: k }, store, noTelegram);
  const asMom = (action, fields) => Api.handlePost(JSON.stringify(Object.assign({ action, group: GID, key }, fields || {})), store, noTelegram);
  const seen = get(key);
  assert.equal(seen.status, 200);
  assert.equal(seen.body.actor_id, mom.id);
  assert.equal(seen.body.app_only, true);
  assert.equal(seen.body.can_delete, false);
  assert.equal(seen.body.device_key, undefined, 'a personal link is not swapped for a device key');
  assert.equal(seen.body.members.find((m) => m.id === mom.id).app_link, true);
  assert.equal(seen.body.my_groups.length, 1);

  // Mom adds an expense she paid; it lands under her name and moves the balances.
  const saved = asMom('add_expense', { desc: 'Milk', amount: 300, split_ids: [mom.id, '101', '102'] });
  assert.equal(saved.status, 200);
  const milk = saved.body.expenses.find((e) => e.desc === 'Milk');
  assert.equal(milk.payer_id, mom.id);
  assert.equal(milk.actor_id, mom.id);
  assert.equal(saved.body.totals[mom.id].net, 20000);

  // Things only Telegram members can do.
  ['invite_link', 'leave_group', 'delete_group'].forEach((a) => assert.equal(asMom(a).status, 403, a));
  assert.equal(asMom('person_link', { member_id: mom.id }).status, 403);

  // The link opens only the groups Mom was linked in, and can't be forged.
  assert.equal(get(key, '-100123').status, 403);
  assert.equal(get(key.replace(/.$/, (c) => (c === '0' ? '1' : '0'))).status, 401);

  // A new link turns the old one off.
  const again = post(store, '101', 'person_link', { member_id: mom.id });
  assert.notEqual(again.body.key, key);
  const old = get(key);
  assert.equal(old.status, 401);
  assert.match(old.body.error, /no longer works/);
  assert.equal(get(again.body.key).status, 200);
});

test('personal app link: one app for all of someone\'s groups, like Splitwise', () => {
  const store = makeStore();
  const G2 = '-100777';
  const noTelegram = { postJson: () => { throw new Error('a personal link must not ask Telegram'); } };
  const momIn = (body) => body.members.find((m) => m.name === 'Mom');
  const mom1 = momIn(post(store, '101', 'add_member', { name: 'Mom' }).body);
  const key = post(store, '101', 'person_link', { member_id: mom1.id }).body.key;

  // In a second group, the person who linked Mom is offered "add to Mom's app".
  const mom2 = momIn(post(store, '101', 'add_member', { name: 'Mom', group: G2 }).body);
  assert.notEqual(mom2.id, mom1.id, 'Mom has a different member id in each group');
  const offered = Api.handleGet({ group: G2, initData: initDataFor('101') }, store, http).body.app_people;
  assert.equal(offered.length, 1);
  assert.equal(offered[0].name, 'Mom');
  assert.deepEqual(offered[0].group_ids, [GID]);
  assert.equal(Api.handleGet({ group: GID, initData: initDataFor('102') }, store, http).body.app_people.length, 0, 'only to whoever linked her');
  assert.equal(post(store, '102', 'person_link', { member_id: mom2.id, person_id: offered[0].id, group: G2 }).status, 404, 'only whoever linked her can add groups');

  assert.equal(Api.handleGet({ group: G2, key }, store, noTelegram).status, 403, 'not before she is added');
  const joined = post(store, '101', 'person_link', { member_id: mom2.id, person_id: offered[0].id, group: G2 });
  assert.equal(joined.status, 200);
  assert.equal(joined.body.joined, true);
  assert.equal(joined.body.key, undefined, 'nothing new to send');

  // Her one link now opens both groups, as the right member in each, and lists both.
  const g1 = Api.handleGet({ group: GID, key }, store, noTelegram).body;
  const g2 = Api.handleGet({ group: G2, key }, store, noTelegram).body;
  assert.equal(g1.actor_id, mom1.id);
  assert.equal(g2.actor_id, mom2.id);
  assert.deepEqual(g2.my_groups.map((g) => g.group_id).sort(), [G2, GID].sort());
  assert.equal(g2.members.find((m) => m.id === mom2.id).app_link, true);
  const paid = Api.handlePost(JSON.stringify({ action: 'add_expense', group: G2, key, desc: 'Tea', amount: 100, split_ids: [mom2.id, '101'] }), store, noTelegram);
  assert.equal(paid.status, 200);
  assert.equal(paid.body.expenses.find((e) => e.desc === 'Tea').payer_id, mom2.id);

  // A new link from either group turns the old one off for both.
  const fresh = post(store, '101', 'person_link', { member_id: mom2.id, group: G2 }).body.key;
  assert.equal(Api.handleGet({ group: GID, key }, store, noTelegram).status, 401);
  assert.equal(Api.handleGet({ group: GID, key: fresh }, store, noTelegram).status, 200);
  assert.equal(Api.handleGet({ group: G2, key: fresh }, store, noTelegram).status, 200);

  // An old-style link (4.11.0) gets the plain "no longer works" note.
  const legacy = Api.handleGet({ group: GID, key: mom1.id + '.1.' + '0'.repeat(32) }, store, noTelegram);
  assert.equal(legacy.status, 401);
  assert.match(legacy.body.error, /no longer works/);
});

test('remove member: someone added by name by mistake can be removed once their balance is zero', () => {
  const store = makeStore();
  const noTelegram = { postJson: () => ({ ok: true, result: {} }) };
  const added = post(store, '101', 'add_member', { name: 'Random' });
  const rnd = added.body.members.find((m) => m.name === 'Random');

  // Owing money: refused with a plain reason, nothing saved.
  post(store, '101', 'add_expense', { desc: 'Tea', amount: 100, payer_id: '101', split_ids: ['101', rnd.id] });
  const owes = post(store, '101', 'remove_member', { member_id: rnd.id });
  assert.equal(owes.status, 409);
  assert.match(owes.body.error, /Random still owes .*50/);
  // Telegram members and yourself are not removed here.
  assert.equal(post(store, '101', 'remove_member', { member_id: '102' }).status, 400);
  assert.equal(post(store, '101', 'remove_member', { member_id: '101' }).status, 400);

  // Settled: removed, and their app link no longer opens the group.
  const link = post(store, '101', 'person_link', { member_id: rnd.id }).body.key;
  post(store, '101', 'confirm_payment', { from_id: rnd.id, to_id: '101', amount: 50 });
  const gone = post(store, '101', 'remove_member', { member_id: rnd.id });
  assert.equal(gone.status, 200, JSON.stringify(gone.body.error));
  assert.equal(gone.body.members.find((m) => m.id === rnd.id).left, true);
  assert.equal(gone.body.members.find((m) => m.id === rnd.id).app_link, undefined);
  assert.notEqual(Api.handleGet({ group: GID, key: link }, store, noTelegram).status, 200);
  // Removing twice is harmless; history keeps the name.
  assert.equal(post(store, '101', 'remove_member', { member_id: rnd.id }).status, 200);

  // Adding the same name again brings back the same person, not a second one.
  const back = post(store, '101', 'add_member', { name: 'random' });
  const randoms = back.body.members.filter((m) => m.name === 'Random');
  assert.equal(randoms.length, 1);
  assert.equal(randoms[0].id, rnd.id);
  assert.equal(randoms[0].left, false);
});
