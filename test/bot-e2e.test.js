const test = require('node:test');
const assert = require('node:assert/strict');

const Storage = require('../gas-lib/08_Storage.js');
const Telegram = require('../gas-lib/09_Telegram.js');
const Bot = require('../gas-lib/10_Bot.js');
const Api = require('../gas-lib/11_Api.js');
const Ledger = require('../gas-lib/02_Ledger.js');

function createHarness() {
  const store = Storage.createMemoryStore({
    BOT_TOKEN: '999:TEST_BOT_TOKEN',
    BOT_USERNAME: 'splitbot',
    WEBHOOK_SECRET: 'sec123',
    GEMINI_API_KEY: 'gem_test_key',
    PAY_PAGE_URL: 'https://example.github.io/pay.html',
    MINIAPP_URL: 'https://example.github.io/app.html'
  });

  const calls = [];
  const http = {
    postJson: (url, _headers, body) => {
      calls.push({ url, body });
      if (url.includes('generativelanguage.googleapis.com')) {
        const promptText = body.contents[0].parts[0].text;
        if (promptText.includes('Mode: voice')) {
          return {
            candidates: [{
              content: { parts: [{ text: JSON.stringify({ kind: 'expense', desc: 'Cab', category: 'travel', amount: 600, currency: 'INR', payer_name: 'Priya', split_mode: 'all' }) }] }
            }]
          };
        }
        return {
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  kind: 'bill',
                  merchant: "Fisherman's Wharf",
                  currency: 'INR',
                  total: 3150,
                  tax: 150,
                  payer_name: 'Amit',
                  items: [{ name: 'Prawns', amount: 1500 }, { name: 'Pasta', amount: 1500 }]
                })
              }]
            }
          }]
        };
      }
      if (url.endsWith('/getFile')) {
        return { ok: true, result: { file_path: 'voice/file_1.ogg' } };
      }
      if (url.endsWith('/getChatAdministrators')) {
        return { ok: true, result: [{ status: 'creator', user: { id: 101, first_name: 'Rahul' } }, { status: 'administrator', user: { id: 102, first_name: 'Riya' } }] };
      }
      if (url.endsWith('/getChatMember')) {
        const uid = String(body.user_id);
        // The bot itself (999) is an admin that may pin, unless a test says otherwise.
        if (uid === '999') return { ok: true, result: { status: http.botCanPin === false ? 'member' : 'administrator', can_pin_messages: true } };
        return { ok: true, result: { status: uid === '9999' ? 'left' : 'member' } };
      }
      return { ok: true, result: { message_id: calls.length } };
    },
    getBase64: () => Buffer.from('fake-media').toString('base64'),
    getJson: () => ({ ok: true })
  };

  return { store, calls, http };
}

test('End-to-end Goa trip through Telegram webhook, callbacks, daily trigger, and signed Mini App API', () => {
  const { store, calls, http } = createHarness();
  const gid = -100777;
  let upd = 1;

  // Reject wrong webhook secret
  const badSec = Bot.handleWebhook('{}', { k: 'wrong' }, store, http);
  assert.equal(badSec.status, 403);

  const users = [
    { id: 101, first_name: 'Rahul' },
    { id: 102, first_name: 'Riya' },
    { id: 103, first_name: 'Priya' },
    { id: 104, first_name: 'Amit' }
  ];

  // 1. Rahul adds the bot: he and Riya (the admins) are in at once, with nothing to tap
  const beforeJoin = calls.length;
  Bot.handleWebhook({
    update_id: upd++,
    my_chat_member: { chat: { id: gid, title: 'Goa 🌴', type: 'supergroup' }, from: users[0], new_chat_member: { status: 'member' } }
  }, { k: 'sec123' }, store, http);
  const joinCalls = calls.slice(beforeJoin);
  const welcome = joinCalls.find((c) => c.url.endsWith('/sendMessage') && /in the splits/.test(c.body.text));
  assert.match(welcome.body.text, /in the splits: Rahul and Riya/);
  assert.equal(welcome.body.reply_markup, undefined);
  // ...followed by an Open button pinned at the top of the chat
  const openMsg = joinCalls.find((c) => c.url.endsWith('/sendMessage') && /Tap Open/.test(c.body.text));
  assert.match(openMsg.body.reply_markup.inline_keyboard[0][0].url, /^https:\/\/t\.me\//);
  assert.equal(calls.at(-1).url.split('/').pop(), 'pinChatMessage');
  assert.equal(calls.at(-1).body.disable_notification, true);

  // Deduplicate repeated update_id (Apps Script 302 retry guard)
  const dup = Bot.handleWebhook({ update_id: 1, message: { chat: { id: gid, type: 'supergroup' }, from: { id: 1, first_name: 'X' }, text: '@splitbot help' } }, { k: 'sec123' }, store, http);
  assert.equal(dup.body.duplicate, true);

  // 2. Priya and Amit are added to the group: they're in at once too
  Bot.handleWebhook({
    update_id: upd++,
    message: { message_id: 2, chat: { id: gid, type: 'supergroup' }, from: users[0], new_chat_members: [users[2], users[3]] }
  }, { k: 'sec123' }, store, http);

  // Riya starts bot privately so reminders can reach her DM
  Bot.handleWebhook({
    update_id: upd++,
    message: { chat: { id: 102, type: 'private' }, from: { id: 102, first_name: 'Riya' }, text: '/start' }
  }, { k: 'sec123' }, store, http);

  // Rahul saves UPI ID; non-Telegram Mom added
  Bot.handleWebhook({ update_id: upd++, message: { chat: { id: gid, type: 'supergroup' }, from: users[0], text: '@splitbot upi rahul@okicici' } }, { k: 'sec123' }, store, http);
  Bot.handleWebhook({ update_id: upd++, message: { chat: { id: gid, type: 'supergroup' }, from: users[1], text: '@splitbot add Mom' } }, { k: 'sec123' }, store, http);

  // 3. Budget + 80% alert test
  Bot.handleWebhook({ update_id: upd++, message: { chat: { id: gid, type: 'supergroup' }, from: users[1], text: '@splitbot budget 4000' } }, { k: 'sec123' }, store, http);

  // 4. Text expense + Undo + Restore + Voice note + Bill photo
  Bot.handleWebhook({ update_id: upd++, message: { chat: { id: gid, type: 'supergroup' }, from: users[0], text: '@splitbot dinner 2400 I paid, Rahul Riya Priya' } }, { k: 'sec123' }, store, http);
  assert.match(calls.at(-1).body.text, /Dinner ₹2,400, paid by Rahul, split by Rahul, Riya and Priya \(₹800 each\)/);

  // Undo & restore
  const expId = store.listEvents(gid).find((e) => e.type === 'expense').event_id;
  Bot.handleWebhook({ update_id: upd++, callback_query: { id: 'cq_u', from: users[0], data: 'undo:' + expId, message: { message_id: 20, chat: { id: gid, type: 'supergroup' } } } }, { k: 'sec123' }, store, http);
  assert.equal(Ledger.reduceGroup(store.listEvents(gid), gid).expensesById[expId].undone, true);
  Bot.handleWebhook({ update_id: upd++, callback_query: { id: 'cq_r', from: users[0], data: 'restore:' + expId, message: { message_id: 20, chat: { id: gid, type: 'supergroup' } } } }, { k: 'sec123' }, store, http);
  assert.equal(Ledger.reduceGroup(store.listEvents(gid), gid).expensesById[expId].undone, false);

  // Voice note as reply to bot -> ₹600 Cab -> crosses 75%, next bill pushes over 80%
  Bot.handleWebhook({
    update_id: upd++,
    message: {
      chat: { id: gid, type: 'supergroup' },
      from: users[2],
      reply_to_message: { from: { is_bot: true } },
      voice: { file_id: 'vf1', duration: 4 }
    }
  }, { k: 'sec123' }, store, http);
  assert.match(calls.at(-1).body.text, /Cab ₹600, paid by Priya/);

  // Bill photo -> creates bill session -> Riya & Amit tap items -> finalize
  Bot.handleWebhook({
    update_id: upd++,
    message: {
      chat: { id: gid, type: 'supergroup' },
      from: users[3],
      caption: '@splitbot',
      photo: [{ file_id: 'pf1', width: 800, height: 1000 }]
    }
  }, { k: 'sec123' }, store, http);
  const billEv = store.listEvents(gid).find((e) => e.type === 'bill_session');
  assert.ok(billEv);
  Bot.handleWebhook({ update_id: upd++, callback_query: { id: 'bc1', from: users[1], data: 'billclaim:' + billEv.event_id + ':i1', message: { message_id: 30, chat: { id: gid, type: 'supergroup' } } } }, { k: 'sec123' }, store, http);
  Bot.handleWebhook({ update_id: upd++, callback_query: { id: 'bc2', from: users[3], data: 'billclaim:' + billEv.event_id + ':i2', message: { message_id: 30, chat: { id: gid, type: 'supergroup' } } } }, { k: 'sec123' }, store, http);
  Bot.handleWebhook({ update_id: upd++, callback_query: { id: 'bf1', from: users[3], data: 'billfin:' + billEv.event_id, message: { message_id: 30, chat: { id: gid, type: 'supergroup' } } } }, { k: 'sec123' }, store, http);
  assert.ok(calls.some((c) => c.body && c.body.text && c.body.text.includes('budget')));

  // 5. Settle up + Why? + 👍 Got it guard + confirm
  Bot.handleWebhook({ update_id: upd++, message: { chat: { id: gid, type: 'supergroup' }, from: users[1], text: '@splitbot settle up' } }, { k: 'sec123' }, store, http);
  const settleMsg = calls.at(-1).body;
  assert.match(settleMsg.text, /Trip closed/);
  const firstWhyData = settleMsg.reply_markup.inline_keyboard[0].find((b) => b.text === 'Why?').callback_data;
  const firstGotItData = settleMsg.reply_markup.inline_keyboard[0].find((b) => /got it/i.test(b.text)).callback_data;

  Bot.handleWebhook({ update_id: upd++, callback_query: { id: 'cw1', from: users[1], data: firstWhyData, message: { message_id: 40, chat: { id: gid, type: 'supergroup' } } } }, { k: 'sec123' }, store, http);
  assert.match(calls.at(-1).body.text, /Why /);

  const gp = firstGotItData.split(':');
  // Payer trying to confirm their own payment gets blocked!
  Bot.handleWebhook({ update_id: upd++, callback_query: { id: 'cg_bad', from: { id: Number(gp[1]) }, data: firstGotItData, message: { message_id: 40, chat: { id: gid, type: 'supergroup' } } } }, { k: 'sec123' }, store, http);
  assert.match(calls.at(-1).body.text, /taps 👍 to confirm/);

  // Receiver confirms payment
  Bot.handleWebhook({ update_id: upd++, callback_query: { id: 'cg_ok', from: { id: Number(gp[2]) }, data: firstGotItData, message: { message_id: 40, chat: { id: gid, type: 'supergroup' } } } }, { k: 'sec123' }, store, http);
  assert.match(calls.at(-1).body.text, /Confirmed:/);

  // 6. Daily trigger: recurring idempotency + 2-day private reminders
  Bot.handleWebhook({ update_id: upd++, message: { chat: { id: gid, type: 'supergroup' }, from: users[0], text: '@splitbot recurring 400 WiFi daily paid me' } }, { k: 'sec123' }, store, http);
  const futureDate = new Date(Date.now() + 3 * 86400 * 1000);
  const d1 = Bot.runDailyTasks(store, http, futureDate);
  assert.equal(d1.recurring_posted, 1);
  assert.ok(d1.reminders_sent >= 1);
  const d2 = Bot.runDailyTasks(store, http, futureDate);
  assert.equal(d2.recurring_posted, 0); // Safe to re-run!

  // 7. Mini App API HMAC verification & getChatMember check
  const goodInit = Telegram.signInitData({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 101, first_name: 'Rahul' }) }, '999:TEST_BOT_TOKEN');
  const apiOk = Api.handleGet({ action: 'state', group: String(gid), initData: goodInit }, store, http);
  assert.equal(apiOk.status, 200);
  assert.equal(apiOk.body.ok, true);

  const apiBadHmac = Api.handleGet({ action: 'state', group: String(gid), initData: goodInit + '0' }, store, http);
  assert.equal(apiBadHmac.status, 401);

  const kickedInit = Telegram.signInitData({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 9999, first_name: 'Outsider' }) }, '999:TEST_BOT_TOKEN');
  const apiKicked = Api.handleGet({ action: 'state', group: String(gid), initData: kickedInit }, store, http);
  assert.equal(apiKicked.status, 403);
});

test('the Open button is pinned once in a group the bot was already in, asks to be pinned when it cannot, and pins when made admin', () => {
  const { store, calls, http } = createHarness();
  http.botCanPin = false;
  const gid = -100555;
  const rahul = { id: 101, first_name: 'Rahul' };
  let upd = 500;
  const say = (text) => Bot.handleWebhook({ update_id: upd++, message: { chat: { id: gid, type: 'supergroup', title: 'Trip' }, from: rahul, text } }, { k: 'sec123' }, store, http);
  const sent = (from) => calls.slice(from).filter((c) => /\/(sendMessage|editMessageText|pinChatMessage|unpinChatMessage)$/.test(c.url));

  // A group from before 4.5: no welcome happened, the first expense brings the Open button.
  let mark = calls.length;
  say('@splitbot dinner 1000 I paid');
  let out = sent(mark);
  const confirm = out.findIndex((c) => /^✅/.test(c.body.text || ''));
  const openMsg = out.findIndex((c) => /Tap Open/.test(c.body.text || ''));
  assert.ok(confirm !== -1 && openMsg > confirm, 'the Open message comes after the expense reply');
  assert.ok(!out.some((c) => c.url.endsWith('/pinChatMessage')), 'no pin attempt without the right to pin');
  const edited = out.find((c) => c.url.endsWith('/editMessageText'));
  const openId = edited.body.message_id;
  assert.match(edited.body.text, /Long-press this message and tap Pin/, 'when the bot cannot pin, it asks people to');
  assert.equal(edited.body.reply_markup.inline_keyboard[0][0].text, '📊 Open SplitBot');

  // Only once: the next expense does not post it again.
  mark = calls.length;
  say('@splitbot taxi 300 I paid');
  assert.ok(!sent(mark).some((c) => /Tap Open/.test(c.body.text || '')));

  // Made an admin: the same message is pinned and the request to pin it is removed.
  http.botCanPin = true;
  mark = calls.length;
  Bot.handleWebhook({
    update_id: upd++,
    my_chat_member: { chat: { id: gid, title: 'Trip', type: 'supergroup' }, from: rahul, old_chat_member: { status: 'member' }, new_chat_member: { status: 'administrator', can_pin_messages: true } }
  }, { k: 'sec123' }, store, http);
  out = sent(mark);
  const pin = out.find((c) => c.url.endsWith('/pinChatMessage'));
  assert.equal(pin.body.message_id, openId);
  const cleaned = out.find((c) => c.url.endsWith('/editMessageText') && c.body.message_id === openId);
  assert.ok(cleaned && !/Long-press/.test(cleaned.body.text));

  // /open posts a fresh one at the bottom, pins it and unpins the old one.
  mark = calls.length;
  say('/open');
  out = sent(mark);
  const fresh = out.find((c) => c.url.endsWith('/pinChatMessage'));
  assert.notEqual(fresh.body.message_id, openId);
  assert.equal(out.find((c) => c.url.endsWith('/unpinChatMessage')).body.message_id, openId);

  // Help carries the button too.
  mark = calls.length;
  say('@splitbot help');
  const help = sent(mark).find((c) => /Add an expense/.test(c.body.text || ''));
  assert.equal(help.body.reply_markup.inline_keyboard[0][0].text, '📊 Open SplitBot');
});
