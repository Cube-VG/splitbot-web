// Runs the real single-file dist/SplitBot.gs (what the organiser pastes) against a
// fake Google Apps Script + Telegram that refuse what the real services refuse.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGasWorld } = require('./gas-sim.js');

const GROUP = { id: -1001234567890, type: 'supergroup', title: 'Gokarna' };

function connected(opts) {
  const w = createGasWorld(opts);
  const res = w.ctx.connectBotConfig({ bot_token: w.telegram.token, webapp_url: w.EXEC_URL });
  assert.equal(res.ok, true, JSON.stringify(res));
  return { w, res };
}

// Bot added to "Gokarna", where all three friends are admins, so all three are in at once.
function tripGroup(opts) {
  const { w } = connected(opts);
  const arjun = w.user(111, 'Arjun', 'Kapoor', 'arjun');
  const riya = w.user(222, 'Riya');
  const amit = w.user(333, 'Amit', 'K');
  const welcome = w.addBotToGroup(GROUP, arjun, [111, 222, 333], { admins: [arjun, riya, amit] });
  assert.equal(welcome.length, 2, 'a welcome, then the Open button for the top of the chat');
  assertOpenPin(welcome[1], false);
  return { w, arjun, riya, amit, welcome: welcome[0] };
}

// "📊 Open SplitBot": pinned when the bot may pin, otherwise it asks people to pin it.
function assertOpenPin(msg, pinned) {
  assert.match(msg.text, /^📊 Tap Open for balances/);
  assert.equal(/Long-press this message and tap Pin/.test(msg.text), !pinned, msg.text);
  const btn = allButtons(msg);
  assert.equal(btn.length, 1);
  assert.match(btn[0].text, /Open SplitBot/);
}

function texts(r) { return r.replies.map((m) => m.text).join(' || '); }

function assertHealthy(w) {
  const bad = w.telegram.webhook.deliveries.filter((d) => d.status !== 200);
  assert.deepEqual(bad, [], 'every webhook delivery must get HTTP 200');
  assert.deepEqual(w.telegram.errors.map((e) => e.method + ': ' + e.description), [], 'Telegram refused nothing');
  assert.equal(w.scriptProps.getProperty('LAST_WEBHOOK_ERROR') || '', '', 'no script error');
}

function allButtons(msg) {
  return [].concat(...((msg.reply_markup && msg.reply_markup.inline_keyboard) || []));
}

test('connect sets the webhook, commands and returns no warnings', () => {
  const { w, res } = connected();
  assert.equal(res.webhook_set, true);
  assert.equal((res.warnings || []).length, 0, JSON.stringify(res.warnings));
  assert.ok(w.telegram.webhook.url.startsWith(w.EXEC_URL), 'webhook points at /exec');
  const cmds = w.telegram.calls.filter((c) => c.method === 'setMyCommands');
  assert.equal(cmds.length, 1);
  assert.deepEqual(cmds[0].body.commands.map((c) => c.command).sort(), ['balances', 'help', 'me', 'settle', 'start', 'undo']);
  assert.equal(w.scriptProps.getProperty('WEBAPP_URL'), w.EXEC_URL);
  assert.ok(w.triggers.some((t) => t.getHandlerFunction() === 'dailyTrigger'), 'daily trigger installed');
});

test('connect fills in the Web App URL itself, so a token is all a new organiser pastes', () => {
  const w = createGasWorld();
  assert.equal(w.ctx.getConnectConfig().webapp_url, w.EXEC_URL, 'the dialog opens with the /exec URL filled in');
  const res = w.ctx.connectBotConfig({ bot_token: w.telegram.token });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.webhook_set, true);
  assert.ok(w.telegram.webhook.url.startsWith(w.EXEC_URL));
});

test('Check version says when a newer SplitBot is published, and how to update', () => {
  const current = createGasWorld();
  const mine = current.ctx.getVersion();
  const same = createGasWorld({ latestVersion: mine });
  same.ctx.checkLibraryVersion();
  assert.match(same.uiAlerts.pop(), /Your SplitBot: .*\n\n✅ You have the latest version\./);
  const newer = createGasWorld({ latestVersion: '9.9.9-abcdef0' });
  newer.ctx.checkLibraryVersion();
  const msg = newer.uiAlerts.pop();
  assert.match(msg, /A newer SplitBot is out: 9\.9\.9-abcdef0/);
  assert.match(msg, /Version: New version → Deploy/);
  const offline = createGasWorld();
  offline.ctx.checkLibraryVersion();
  assert.match(offline.uiAlerts.pop(), /Couldn't reach GitHub/);
});

test('connect greets groups the bot was added to before it was connected', () => {
  const w = createGasWorld();
  const arjun = w.user(111, 'Arjun');
  w.telegram.addChat(GROUP, [111, w.telegram.bot.id]);
  w.telegram.offline.push({
    update_id: 1,
    my_chat_member: {
      chat: GROUP, from: arjun.from, date: 1,
      old_chat_member: { user: w.telegram.bot, status: 'left' },
      new_chat_member: { user: w.telegram.bot, status: 'member' }
    }
  });
  const res = w.ctx.connectBotConfig({ bot_token: w.telegram.token, webapp_url: w.EXEC_URL });
  assert.equal(res.ok, true);
  const msgs = w.telegram.chats[GROUP.id].messages;
  assert.equal(msgs.length, 2);
  assert.match(msgs[0].text, /Everyone's in the splits: Arjun\./);
  assert.equal(allButtons(msgs[0]).length, 0, 'nothing to tap');
  assertOpenPin(msgs[1], false);
});

test('adding the bot puts everyone it can see in the splits at once, with nothing to tap', () => {
  const { w, arjun, welcome } = tripGroup();
  assert.match(welcome.text, /Everyone's in the splits: Arjun Kapoor, Riya and Amit K\./);
  assert.doesNotMatch(welcome.text, /I'm in|tap/i);
  assert.equal(allButtons(welcome).length, 0);
  assert.equal(w.telegram.chats[GROUP.id].messages.length, 2, 'the welcome and the Open button, nothing else');
  const r = arjun.say(GROUP, '@SplitDemoBot dinner 3000 I paid');
  assert.match(texts(r), /₹1,000/, 'split three ways without anyone tapping anything');
  assert.doesNotMatch(texts(r), /haven't seen/);
  // An "I'm in" button on a welcome from an older version still answers.
  const old = w.user(222, 'Riya').press(welcome, 'join');
  assert.equal(old.answered, true);
  assertHealthy(w);
});

test('added as an admin, the bot pins 📊 Open at the top of the group, and /open brings a fresh one down', () => {
  const { w } = connected();
  const arjun = w.user(111, 'Arjun');
  const msgs = w.addBotToGroup(GROUP, arjun, [111], { asAdmin: true });
  assert.equal(msgs.length, 2);
  assertOpenPin(msgs[1], true);
  const chat = w.telegram.chats[GROUP.id];
  assert.deepEqual(chat.pinned, [msgs[1].message_id]);
  // The first expense doesn't post it again.
  arjun.say(GROUP, '@SplitDemoBot chai 120 I paid');
  assert.equal(chat.messages.filter((m) => /^📊 Tap Open/.test(m.text)).length, 1);
  const r = arjun.say(GROUP, '/open');
  const fresh = r.replies.find((m) => /^📊 Tap Open/.test(m.text));
  assertOpenPin(fresh, true);
  assert.deepEqual(chat.pinned, [fresh.message_id], 'the old one is unpinned');
  assertHealthy(w);
});

test("the person who adds the bot is in even when they aren't an admin; admins are in too", () => {
  const { w } = connected();
  const owner = w.user(100, 'Neha');
  const arjun = w.user(111, 'Arjun');
  const welcome = w.addBotToGroup(GROUP, arjun, [100, 111, 222], { admins: [owner] })[0];
  assert.match(welcome.text, /In the splits so far: Arjun and Neha\./, welcome.text);
  assert.match(welcome.text, /reply to this message and tag the 1 other person here \(type @ and pick each name\)/, welcome.text);
  assert.doesNotMatch(welcome.text, /admin|the moment they write/);
  assertHealthy(w);
});

test('people who join later are in at once; people who leave keep their balance but drop out of "everyone"', () => {
  const { w, arjun, riya } = tripGroup();
  const neha = w.user(444, 'Neha');
  w.telegram.chats[GROUP.id].members.add(444);
  arjun.send(GROUP, { new_chat_members: [neha.from] });
  const four = arjun.say(GROUP, '@SplitDemoBot cab 400 I paid');
  assert.match(texts(four), /₹100/, texts(four));

  w.telegram.chats[GROUP.id].members.delete(222);
  riya.send(GROUP, { left_chat_member: riya.from });
  const three = arjun.say(GROUP, '@SplitDemoBot snacks 300 I paid');
  assert.match(texts(three), /Arjun Kapoor, Amit K and Neha|₹100 each|3 people/, texts(three));
  assert.doesNotMatch(texts(three), /Riya/);
  const bal = arjun.say(GROUP, '@SplitDemoBot balances');
  assert.match(texts(bal), /Riya/, 'Riya still owes for the cab');

  // Coming back puts her back in.
  w.telegram.chats[GROUP.id].members.add(222);
  riya.send(GROUP, { new_chat_members: [riya.from] });
  const four2 = arjun.say(GROUP, '@SplitDemoBot water 400 I paid');
  assert.match(texts(four2), /₹100/, texts(four2));
  assertHealthy(w);
});

test('with Group Privacy off, anyone who writes is added without the bot replying or keeping the text', () => {
  const { w } = connected();
  w.telegram.bot.can_read_all_group_messages = true;
  const arjun = w.user(111, 'Arjun');
  const riya = w.user(222, 'Riya');
  const welcome = w.addBotToGroup(GROUP, arjun, [111, 222, 333])[0];
  assert.match(welcome.text, /tag the other 2 people here/);
  assert.doesNotMatch(welcome.text, /admin/);
  const chat = riya.say(GROUP, 'my secret plan for saturday');
  assert.equal(chat.replies.length, 0, 'the bot stays quiet');
  const log = w.scriptProps.getProperty('BOT_LOG') || '';
  assert.doesNotMatch(log, /secret plan/, 'chatter is not written down');
  assert.ok(!w.eventsSheetRows().some((row) => row.join(' ').includes('secret plan')));
  // Amit (333) is still not in, so "everyone" waits; "just the 2 of us" saves it and stops asking.
  const r = arjun.say(GROUP, '@SplitDemoBot dinner 1000 I paid');
  assert.match(texts(r), /Not saved yet: 1 person here isn't in the splits/, texts(r));
  assert.equal(w.eventsSheetRows().filter((row) => row.includes('expense')).length, 0, 'nothing saved yet');
  const justUs = arjun.tap(r.replies[0], 'Split among just the 2 of us');
  assert.match(texts(justUs), /₹500/, texts(justUs));
  assert.doesNotMatch(texts(justUs), /isn't in the splits/);
  const next = arjun.say(GROUP, '@SplitDemoBot tea 200 I paid');
  assert.match(texts(next), /₹100/, 'not asked again: ' + texts(next));
  // A second message costs no Sheet read: the bot remembers it has seen her.
  const rowsBefore = w.eventsSheetRows().length;
  riya.say(GROUP, 'ok');
  assert.equal(w.eventsSheetRows().length, rowsBefore);
  assertHealthy(w);
});

test('with Group Privacy on, chatter never reaches the bot, and making it an admin fixes that', () => {
  const { w } = connected();
  const arjun = w.user(111, 'Arjun');
  const riya = w.user(222, 'Riya');
  const amit = w.user(333, 'Amit');
  const welcome = w.addBotToGroup(GROUP, arjun, [111, 222, 333])[0];
  assert.match(welcome.text, /tag the other 2 people here/);
  riya.say(GROUP, 'hello');
  const r = arjun.say(GROUP, '@SplitDemoBot split 3000 among all');
  assert.match(texts(r), /Not saved yet: 2 people here aren't in the splits/, texts(r));
  assert.equal(allButtons(r.replies[0]).length, 0, 'nobody else to split with, so no "just us" button');
  assert.equal(w.eventsSheetRows().filter((row) => row.includes('expense')).length, 0, 'nothing saved');

  // Riya was made an admin meanwhile; then the bot is promoted.
  w.telegram.chats[GROUP.id].admins.push(riya.from, w.telegram.bot);
  const before = w.telegram.chats[GROUP.id].messages.length;
  w.deliver({
    my_chat_member: {
      chat: GROUP, from: arjun.from, date: 1,
      old_chat_member: { user: w.telegram.bot, status: 'member' },
      new_chat_member: { user: w.telegram.bot, status: 'administrator' }
    }
  });
  const after = w.telegram.chats[GROUP.id].messages.slice(before);
  assert.equal(after.length, 1, 'no second welcome, just a thank-you');
  assert.match(after[0].text, /Thanks! Now I'll add people to the splits the moment they write here/);
  amit.say(GROUP, 'count me in');
  const r2 = arjun.say(GROUP, '@SplitDemoBot dinner 3000 I paid');
  assert.match(texts(r2), /₹1,000/, texts(r2));
  assert.doesNotMatch(texts(r2), /haven't seen/);
  assertHealthy(w);
});

test('other bots in the group are not counted as people the bot has not seen', () => {
  const { w } = connected();
  const arjun = w.user(111, 'Arjun');
  const riya = w.user(222, 'Riya');
  const other = { id: 9000, is_bot: true, first_name: 'Polls', username: 'PollBot' };
  const welcome = w.addBotToGroup(GROUP, arjun, [111, 222, 9000], { admins: [arjun, riya, other] })[0];
  assert.match(welcome.text, /Everyone's in the splits: Arjun and Riya\./, welcome.text);
  assertHealthy(w);
});

test('tapping any button, or opening a group link in a private chat, puts that person in', () => {
  const { w } = connected();
  const arjun = w.user(111, 'Arjun');
  const riya = w.user(222, 'Riya');
  const amit = w.user(333, 'Amit');
  w.addBotToGroup(GROUP, arjun, [111, 222, 333]);
  arjun.say(GROUP, '@SplitDemoBot add Mom');
  const exp = arjun.say(GROUP, '@SplitDemoBot dinner 900 I paid, split with Mom');
  assert.match(texts(exp), /₹450/, texts(exp));
  riya.tap(exp.replies[0], 'Edit');
  const dm = { id: 333, type: 'private', first_name: 'Amit' };
  w.telegram.addChat(dm, [333, w.telegram.bot.id]);
  const start = amit.say(dm, '/start g' + String(GROUP.id).replace('-', 'n'));
  assert.doesNotMatch(texts(start), /can't find you/, texts(start));
  const r = arjun.say(GROUP, '@SplitDemoBot taxi 1000 I paid');
  assert.match(texts(r), /₹250/, texts(r));
  // Someone not in the group gets a plain answer instead.
  const stranger = w.user(999, 'Zed');
  const zdm = { id: 999, type: 'private', first_name: 'Zed' };
  w.telegram.addChat(zdm, [999, w.telegram.bot.id]);
  assert.match(texts(stranger.say(zdm, '/start g' + String(GROUP.id).replace('-', 'n'))), /can't find you in that group/);
  assertHealthy(w);
});

test("the organiser's exact messages get a reply and are saved", () => {
  const { w, arjun } = tripGroup();
  const cases = [
    ['@SplitDemoBot Split the expense of 4,000 between the group.', /₹4,000/],
    ['@SplitDemoBot split 3000rs for all', /₹3,000/],
    ['#bot split ₹3,000 among all', null],
    ['@SplitDemoBot split ₹3,000 among all', /₹3,000/],
    ['@SplitDemoBot dinner 2400 I paid, everyone except Amit', /₹2,400/],
    ['@SplitDemoBot balances', /Riya → Arjun Kapoor/]
  ];
  for (const [text, want] of cases) {
    const r = arjun.say(GROUP, text);
    assert.equal(r.res.status, 200, text);
    if (want) assert.match(texts(r), want, text + ' => ' + texts(r));
    else assert.equal(r.replies.length, 0, 'messages without @mention stay private: ' + text);
  }
  const expenses = w.eventsSheetRows().filter((row) => row.includes('expense'));
  assert.equal(expenses.length, 4);
  assertHealthy(w);
});

test('a phrase corpus parses into the right entries', () => {
  const { w, arjun, riya } = tripGroup();
  const ok = [
    ['@SplitDemoBot cab 600 maine diya, sab mein', /₹600/],
    ['@SplitDemoBot 450 cab paid me split all', /₹450/],
    ['@SplitDemoBot dinner 1200 for Riya and Amit', /₹1,200/],
    ['@SplitDemoBot hotel 3000 I paid, Riya 2 shares Amit 1 share', /₹3,000/],
    ['@SplitDemoBot lunch 1000 I paid, Riya 40% Amit 60%', /₹1,000/],
    ['@SplitDemoBot bill 1000 Riya 400 Amit 600', /₹1,000/],
    ['@SplitDemoBot Riya owes me 200', /₹200/],
    ['@SplitDemoBot I paid Riya 500', /₹500/]
  ];
  for (const [text, want] of ok) {
    const r = arjun.say(GROUP, text);
    assert.match(texts(r), want, text + ' => ' + texts(r));
    assert.doesNotMatch(texts(r), /didn't get that|went wrong/i, text);
  }
  // An unknown name in a list must be asked about, never silently dropped.
  const ravi = arjun.say(GROUP, '@SplitDemoBot dinner 900 for Ravi and Riya');
  assert.match(texts(ravi), /don't see "Ravi"/, texts(ravi));
  const long = arjun.say(GROUP, '@SplitDemoBot hotel 9000 I paid, Riya 3000 Ravindranath Venkataraman 3000 Arjun 3000');
  assert.match(texts(long), /"Ravindranath Venkataraman"/, texts(long));
  const me = riya.say(GROUP, '@SplitDemoBot where do i stand');
  assert.match(texts(me), /Riya|you/i);
  const huh = arjun.say(GROUP, '@SplitDemoBot what is the weather');
  assert.match(texts(huh), /didn't get that/);
  assertHealthy(w);
});

// Telegram's @ list: picking someone with a username types "@username"; picking someone
// without one gives a "text_mention" that carries their account.
function tagMessage(text, people) {
  const entities = [];
  let out = text;
  people.forEach((p) => {
    const label = p.username ? '@' + p.username : p.first_name;
    const offset = out.length + 1;
    out += ' ' + label;
    entities.push(p.username ? { type: 'mention', offset, length: label.length } : { type: 'text_mention', offset, length: label.length, user: p });
  });
  return { text: out.trim(), entities: entities.map((e) => Object.assign(e, { offset: e.offset - (text ? 0 : 1) })) };
}

test('one reply tagging everyone puts the whole group in; nobody else has to write or tap', () => {
  const { w } = connected();
  const kabir = w.user(111, 'Kabir', 'Malhotra');
  const rahul = w.user(222, 'Rahul', 'Sharma', 'rahul_s');
  const priya = w.user(333, 'Priya');
  const amit = w.user(444, 'Amit', 'K', 'amitk');
  const neha = w.user(555, 'Neha');
  const welcome = w.addBotToGroup(GROUP, kabir, [111, 222, 333, 444, 555], { admins: [kabir] })[0];
  assert.match(welcome.text, /In the splits so far: Kabir Malhotra\./);
  assert.match(welcome.text, /reply to this message and tag the other 4 people here/);

  const tags = tagMessage('', [rahul.from, priya.from, amit.from, neha.from]);
  const r = kabir.say(GROUP, tags.text, { entities: tags.entities, reply_to_message: welcome });
  assert.match(texts(r), /Everyone's in the splits: Kabir Malhotra, rahul_s, Priya, amitk and Neha\. Nothing for them to do\./, texts(r));

  // Only Kabir writes, and "I paid" splits among all five.
  const d = kabir.say(GROUP, '@SplitDemoBot dinner 2500 I paid');
  assert.match(texts(d), /₹500/, texts(d));
  assert.doesNotMatch(texts(d), /Not saved|isn't in/);

  // Rahul turns up later: he *is* rahul_s (same @username), so he isn't in the splits twice.
  const before = w.telegram.chats[GROUP.id].messages.length;
  const bal = rahul.say(GROUP, '@SplitDemoBot balances');
  assert.match(texts(bal), /Rahul Sharma/, texts(bal));
  assert.doesNotMatch(texts(bal), /rahul_s/);
  assert.ok(!w.telegram.chats[GROUP.id].messages.slice(before).some((m) => /🔗/.test(m.text)), 'a @username match needs no announcement');
  const cab = kabir.say(GROUP, '@SplitDemoBot cab 500 I paid');
  assert.match(texts(cab), /₹100/, 'still five people: ' + texts(cab));
  // Tagging someone already in changes nothing.
  const again = kabir.say(GROUP, '@SplitDemoBot add @rahul_s');
  assert.match(texts(again), /Everyone's in the splits: Kabir Malhotra, Rahul Sharma, Priya, amitk and Neha/, texts(again));
  // Chatter under the welcome adds nobody; a list of plain names there is pointed to tagging.
  assert.doesNotMatch(texts(kabir.say(GROUP, 'Nice 👍', { reply_to_message: welcome })), /in the splits/);
  assert.match(texts(kabir.say(GROUP, 'Mom, Dad', { reply_to_message: welcome })), /Tag them so I know exactly who they are/);
  const mixed = tagMessage('', [rahul.from]);
  const mx = kabir.say(GROUP, mixed.text + ' Mom', { entities: mixed.entities, reply_to_message: welcome });
  assert.match(texts(mx), /Everyone's in the splits[\s\S]*Tag Mom too so I know exactly who they are/, texts(mx));
  // Amit (tagged as @amitk, never wrote) leaves: he drops out of "everyone".
  w.telegram.chats[GROUP.id].members.delete(444);
  amit.send(GROUP, { left_chat_member: amit.from });
  const four = kabir.say(GROUP, '@SplitDemoBot water 400 I paid');
  assert.match(texts(four), /₹100/, 'four left: ' + texts(four));
  // /start in the group shows the same welcome (it used to crash).
  assert.match(texts(kabir.say(GROUP, 'balances @SplitDemoBot')), /Amit K → Kabir Malhotra/, 'he keeps his balance under his real name');
  assert.match(texts(kabir.say(GROUP, '/start')), /Everyone's in the splits: Kabir Malhotra, Rahul Sharma, Priya and Neha\./);
  assertHealthy(w);
});

test('an "everyone" expense waits for the missing people, and the reply naming them saves it', () => {
  const { w } = connected();
  const arjun = w.user(111, 'Arjun');
  const riya = w.user(222, 'Riya', 'Sen');
  const priya = w.user(333, 'Priya', 'Nair');
  w.addBotToGroup(GROUP, arjun, [111, 222, 333], { admins: [arjun] });
  const ask = arjun.say(GROUP, '@SplitDemoBot dinner 3000 split all');
  assert.match(texts(ask), /Not saved yet: 2 people here aren't in the splits/, texts(ask));
  assert.equal(w.eventsSheetRows().filter((row) => row.includes('expense')).length, 0);

  // Plain names work in a reply to the bot's question.
  const saved = arjun.say(GROUP, 'Riya and Priya', { reply_to_message: ask.replies[0] });
  assert.match(texts(saved), /₹1,000/, texts(saved));
  assert.equal(w.eventsSheetRows().filter((row) => row.includes('expense')).length, 1);
  // The same reply again saves nothing more.
  arjun.say(GROUP, 'Riya and Priya', { reply_to_message: ask.replies[0] });
  assert.equal(w.eventsSheetRows().filter((row) => row.includes('expense')).length, 1);

  // Riya Sen writes: she matches the only "Riya" by name, so the group is told, with an undo.
  const hi = riya.say(GROUP, '@SplitDemoBot balances');
  const link = hi.replies.find((m) => /🔗/.test(m.text));
  assert.ok(link, texts(hi));
  assert.match(link.text, /Riya Sen is the "Riya" already in the splits/);
  const hiBal = hi.replies.filter((m) => !/🔗/.test(m.text)).map((m) => m.text).join(' ');
  assert.match(hiBal, /Riya Sen → Arjun  ₹1,000/, hiBal);
  assert.doesNotMatch(hiBal, /Riya\b(?! Sen)/, 'one Riya, not two');

  // Priya Nair matches "Priya" too, but it was someone else: one tap keeps them apart.
  const p = priya.say(GROUP, '@SplitDemoBot balances');
  const plink = p.replies.find((m) => /🔗/.test(m.text));
  const undo = arjun.tap(plink, 'Not the same person');
  assert.equal(undo.answered, true);
  const edited = w.telegram.chats[GROUP.id].messages.find((m) => m.message_id === plink.message_id);
  assert.match(edited.text, /Priya Nair and "Priya" are two different people/);
  const four = arjun.say(GROUP, '@SplitDemoBot tea 400 I paid');
  assert.match(texts(four), /₹100/, 'Arjun, Riya Sen, Priya and Priya Nair: ' + texts(four));
  assertHealthy(w);
});

test('balances, settle, pay info, got-it once, why, undo and restore all work', () => {
  const { w, arjun, riya, amit } = tripGroup();
  const exp = arjun.say(GROUP, '@SplitDemoBot dinner 3000 I paid split all');
  const expMsg = exp.replies[0];
  assert.match(expMsg.text, /₹3,000/);

  const bal = riya.say(GROUP, '@SplitDemoBot balances');
  assert.match(texts(bal), /Riya/);
  assert.match(texts(bal), /₹1,000/);

  const settle = amit.say(GROUP, '/settle');
  assert.match(texts(settle), /₹1,000/);
  const rowLabels = settle.replies[settle.replies.length - 1].reply_markup.inline_keyboard.map((row) => row[0].text);
  assert.deepEqual(rowLabels.slice().sort(), ['💸 Amit pays', '💸 Riya pays'], 'each payment row names who pays');
  const settleMsg = settle.replies[settle.replies.length - 1];
  const buttons = allButtons(settleMsg);
  for (const b of buttons) if (b.callback_data) assert.ok(Buffer.byteLength(b.callback_data) <= 64);

  const gotit = buttons.find((b) => /received|got it/i.test(b.text));
  if (gotit) {
    const first = arjun.press(settleMsg, gotit.callback_data);
    assert.equal(first.answered, true);
    const second = arjun.press(settleMsg, gotit.callback_data);
    assert.equal(second.answered, true);
    const payments = w.eventsSheetRows().filter((row) => row.includes('payment'));
    assert.equal(payments.length, 1, 'a double tap records the payment once');
  }

  const why = allButtons(expMsg).find((b) => /why|how/i.test(b.text));
  if (why) assert.equal(arjun.press(expMsg, why.callback_data).answered, true);

  const undo = allButtons(expMsg).find((b) => /undo/i.test(b.text));
  assert.ok(undo, 'expense has an Undo button');
  const u = arjun.press(expMsg, undo.callback_data);
  assert.equal(u.answered, true);
  const after = riya.say(GROUP, '@SplitDemoBot balances');
  assert.doesNotMatch(texts(after), /Amit K → Arjun/, 'undone expense no longer counts: ' + texts(after));

  // A double tap on Undo must not need two Restores.
  arjun.press(expMsg, undo.callback_data);
  assert.match(expMsg.text, /Undone/);
  arjun.tap(expMsg, /restore/i);
  assert.match(expMsg.text, /₹3,000/);
  const back = riya.say(GROUP, '@SplitDemoBot balances');
  assert.match(texts(back), /Amit K → Arjun Kapoor  ₹1,000/, 'restored expense counts again: ' + texts(back));
  assertHealthy(w);
});

test('/undo removes the sender\'s latest entry', () => {
  const { w, arjun, riya } = tripGroup();
  arjun.say(GROUP, '@SplitDemoBot taxi 900 I paid split all');
  riya.say(GROUP, '@SplitDemoBot snacks 300 I paid split all');
  const r = arjun.say(GROUP, '/undo');
  assert.match(texts(r), /taxi/i, texts(r));
  const bal = riya.say(GROUP, '@SplitDemoBot balances');
  assert.doesNotMatch(texts(bal), /₹300\b.*taxi/);
  const r2 = w.user(444, 'Priya').say(GROUP, '/undo');
  assert.match(texts(r2), /nothing|no entry|haven't/i, texts(r2));
  assertHealthy(w);
});

test('long and non-numeric member ids keep button data under 64 bytes', () => {
  const { w, arjun } = tripGroup();
  arjun.say(GROUP, '@SplitDemoBot hotel 9000 I paid, Riya 3000 Ravindranath Venkataraman 3000 Arjun 3000');
  for (const chat of Object.values(w.telegram.chats)) {
    for (const m of chat.messages) {
      for (const b of allButtons(m)) if (b.callback_data) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data);
    }
  }
  assertHealthy(w);
});

test('Telegram re-sending the same update does not save twice', () => {
  const { w, arjun } = tripGroup();
  const msg = {
    message: {
      message_id: 900, date: 1, chat: GROUP, from: arjun.from,
      text: '@SplitDemoBot fuel 1500 I paid split all',
      entities: [{ type: 'mention', offset: 0, length: 12 }]
    }
  };
  w.deliver(Object.assign({ update_id: 777 }, JSON.parse(JSON.stringify(msg))));
  w.deliver(Object.assign({ update_id: 777 }, JSON.parse(JSON.stringify(msg))));
  assert.equal(w.eventsSheetRows().filter((row) => row.includes('expense')).length, 1);
  assertHealthy(w);
});

test('a crash inside the bot still answers 200 and tells the group', () => {
  const { w, arjun } = tripGroup();
  const sheet = w.ss.getSheetByName('Events');
  const realAppend = sheet.appendRow;
  sheet.appendRow = () => { throw new Error('Service Spreadsheets timed out'); };
  const r = arjun.say(GROUP, '@SplitDemoBot fuel 1500 I paid split all');
  sheet.appendRow = realAppend;
  assert.equal(r.res.status, 200);
  assert.match(texts(r), /went wrong and nothing was saved/);
  assert.match(w.scriptProps.getProperty('LAST_WEBHOOK_ERROR'), /timed out/);
});

test('a group upgraded to a supergroup keeps its balances', () => {
  const { w } = connected();
  const small = { id: -4001, type: 'group', title: 'Gokarna' };
  const arjun = w.user(111, 'Arjun');
  const riya = w.user(222, 'Riya');
  w.addBotToGroup(small, arjun, [111, 222], { admins: [arjun, riya] });
  arjun.say(small, '@SplitDemoBot dinner 2000 I paid split all');
  w.telegram.addChat(GROUP, [111, 222, w.telegram.bot.id]);
  arjun.send(small, { migrate_to_chat_id: GROUP.id });
  arjun.send(GROUP, { migrate_from_chat_id: small.id });
  const bal = riya.say(GROUP, '@SplitDemoBot balances');
  assert.match(texts(bal), /₹1,000/, texts(bal));
  assertHealthy(w);
});

test('commands for other bots and plain chat are ignored', () => {
  const { w, arjun } = tripGroup();
  const before = w.telegram.chats[GROUP.id].messages.length;
  arjun.say(GROUP, '/settle@SomeOtherBot');
  arjun.say(GROUP, 'see you all at 6');
  assert.equal(w.telegram.chats[GROUP.id].messages.length, before);
  assertHealthy(w);
});

test('an anonymous admin is told to post as themselves', () => {
  const { w } = tripGroup();
  const anon = w.user(1087968824, 'Group', null, 'GroupAnonymousBot');
  const r = anon.say(GROUP, '@SplitDemoBot dinner 900 I paid split all', { sender_chat: GROUP });
  assert.match(texts(r), /anonymous/i, texts(r));
  assert.equal(w.eventsSheetRows().filter((row) => row.includes('expense')).length, 0);
  assertHealthy(w);
});

test('a private /start and a bare mention both get a helpful answer', () => {
  const { w } = connected();
  const dm = { id: 111, type: 'private', first_name: 'Arjun' };
  w.telegram.addChat(dm, [111, w.telegram.bot.id]);
  const arjun = w.user(111, 'Arjun');
  assert.ok(arjun.say(dm, '/start').replies.length >= 1);
  assert.ok(arjun.say(dm, '/help').replies.length >= 1);
  const { w: w2, arjun: s2 } = tripGroup();
  const r = s2.say(GROUP, '@SplitDemoBot');
  assert.match(texts(r), /Everyone's in the splits/);
  assertHealthy(w);
  assertHealthy(w2);
});

test('the nightly trigger runs without errors', () => {
  const { w, arjun } = tripGroup();
  arjun.say(GROUP, '@SplitDemoBot dinner 3000 I paid split all');
  w.ctx.dailyTrigger();
  assertHealthy(w);
});

test('Check Bot Status reports a healthy setup', () => {
  const { w, arjun } = tripGroup();
  arjun.say(GROUP, '@SplitDemoBot dinner 3000 I paid split all');
  w.ctx.checkBotStatus();
  const text = w.uiAlerts[w.uiAlerts.length - 1];
  assert.match(text, /✅ Everything is connected/);
  assert.match(text, /HTTP 200/);
  assert.match(text, /handled/);
});

test('Check Bot Status repairs a webhook pointing elsewhere', () => {
  const { w } = connected();
  w.telegram.webhook.url = 'https://script.google.com/macros/s/OLD/exec';
  w.ctx.checkBotStatus();
  const text = w.uiAlerts[w.uiAlerts.length - 1];
  assert.match(text, /🔧/);
  assert.ok(w.telegram.webhook.url.startsWith(w.EXEC_URL));
});

test('Check Bot Status spots an old deployment that answers Telegram with a redirect', () => {
  const { w } = connected();
  // The /exec URL still runs code from before the fix: JSON replies (302) and an old version.
  w.setDeployedApp({
    doGet: () => w.ctx.ContentService.createTextOutput(JSON.stringify({ ok: true, version: '4.0.0' })),
    doPost: () => w.ctx.ContentService.createTextOutput(JSON.stringify({ ok: true }))
  });
  w.ctx.checkBotStatus();
  const text = w.uiAlerts[w.uiAlerts.length - 1];
  assert.match(text, /4\.0\.0/);
  assert.match(text, /HTTP 302/);
  assert.match(text, /New version/);
  assert.doesNotMatch(text, /Everything is connected/);
});

test('every button the bot sends can be tapped without a Telegram error', () => {
  const { w, arjun, riya, amit } = tripGroup();
  arjun.say(GROUP, '@SplitDemoBot dinner 3000 I paid split all');
  riya.say(GROUP, '@SplitDemoBot cab 600 I paid, everyone except Amit');
  amit.say(GROUP, '@SplitDemoBot Rahul owes me 200');
  arjun.say(GROUP, '/settle');
  arjun.say(GROUP, '@SplitDemoBot balances');
  const seen = new Set();
  for (let round = 0; round < 3; round++) {
    const msgs = w.telegram.chats[GROUP.id].messages.slice();
    for (const m of msgs) {
      for (const b of allButtons(m)) {
        if (!b.callback_data) {
          assert.match(b.url || (b.web_app && b.web_app.url) || '', /^https:\/\//, 'link button ' + b.text);
          continue;
        }
        const key = m.message_id + '|' + b.callback_data;
        if (seen.has(key)) continue;
        seen.add(key);
        const r = arjun.press(m, b.callback_data);
        assert.equal(r.res.status, 200, b.text);
        assert.equal(r.answered, true, 'button "' + b.text + '" got an answer');
      }
    }
  }
  assert.ok(seen.size >= 5, 'crawled ' + seen.size + ' buttons');
  assertHealthy(w);
});

test('an expense after "settle up" reopens the trip so nightly summaries continue', () => {
  const { w, arjun } = tripGroup();
  arjun.say(GROUP, '@SplitDemoBot dinner 3000 I paid split all');
  arjun.say(GROUP, '/settle');
  arjun.say(GROUP, '@SplitDemoBot breakfast 600 I paid split all');
  const settings = w.eventsSheetRows().filter((row) => row.includes('group_settings')).map((row) => row.join('|'));
  assert.match(settings[settings.length - 1], /"trip_closed":false/);
  assertHealthy(w);
});

test('kitty: everyone chips in, spending from it settles back to the holder', () => {
  const { w, arjun } = tripGroup();
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot kitty 2000 each')), /₹2,000 from each of 3 people/);
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot kitty add 500 from Rahul')), /don't see "Rahul"/);
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot dinner 1200 from kitty')), /paid by the group fund/);
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot kitty')), /left ₹4,800/);
  const bal = texts(arjun.say(GROUP, '/balances'));
  assert.match(bal, /Arjun Kapoor → Riya  ₹1,600/);
  assert.match(bal, /Arjun Kapoor → Amit K  ₹1,600/);
  assert.doesNotMatch(texts(arjun.say(GROUP, '/report')), /\*/);
  // The same money can be called the group fund.
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot fund 300')), /₹300 from Arjun Kapoor to the group fund/);
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot snacks 300 from fund')), /paid by the group fund/);
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot fund')), /Group fund: collected ₹6,300, spent ₹1,500, left ₹4,800/);
  assertHealthy(w);
});

test('📊 Open in a group leads to a signed Mini App that can read the group', () => {
  const { w, arjun } = tripGroup();
  const exp = arjun.say(GROUP, '@SplitDemoBot dinner 3000 I paid split all');
  const open = allButtons(exp.replies[0]).find((b) => b.text === '📊 Open');
  assert.ok(open && open.url, 'group messages carry an Open link');
  const startPayload = new URL(open.url).searchParams.get('start');
  assert.match(open.url, /^https:\/\/t\.me\/SplitDemoBot\?start=/);

  // Tapping it opens the private chat; Telegram sends "/start <payload>".
  const dm = { id: 111, type: 'private', first_name: 'Arjun' };
  w.telegram.addChat(dm, [111, w.telegram.bot.id]);
  const r = arjun.say(dm, '/start ' + startPayload);
  const appBtn = allButtons(r.replies[0]).find((b) => b.web_app);
  assert.ok(appBtn, 'private chat gets a web_app button: ' + texts(r));
  assert.match(appBtn.text, /Gokarna/);
  const appUrl = new URL(appBtn.web_app.url);
  assert.equal(appUrl.searchParams.get('group'), String(GROUP.id));
  assert.equal(appUrl.searchParams.get('api'), w.EXEC_URL);

  // The Mini App calls the API with the initData Telegram signs for that button.
  const initData = w.ctx.Telegram.signInitData({
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: 'AAE111',
    user: JSON.stringify({ id: 111, first_name: 'Arjun' })
  }, w.telegram.token);
  const qs = new URLSearchParams({ action: 'state', group: String(GROUP.id), initData });
  const api = w.callWebApp('GET', w.EXEC_URL + '?' + qs.toString());
  const body = JSON.parse(api.body);
  assert.notEqual(body._status, 401, api.body.slice(0, 200));
  assert.ok(JSON.stringify(body).includes('Riya'), 'state includes the group members');

  // Someone who isn't in the group is turned away in the private chat.
  const stranger = w.user(999, 'Stranger');
  w.telegram.addChat({ id: 999, type: 'private', first_name: 'Stranger' }, [999, w.telegram.bot.id]);
  const no = stranger.say({ id: 999, type: 'private', first_name: 'Stranger' }, '/start ' + startPayload);
  assert.match(texts(no), /can't find you in that group/);
  assertHealthy(w);
});

test('with the Main Mini App on, 📊 Open opens the app right inside the group, and loads fast', () => {
  const { w, arjun, riya } = tripGroup();
  const before = w.ctx.connectBotConfig({ bot_token: w.telegram.token, webapp_url: w.EXEC_URL });
  assert.equal(before.main_app_on, false);
  assert.equal(before.main_app_url, 'https://cube-vg.github.io/splitbot-web/app.html?api=' + encodeURIComponent(w.EXEC_URL));
  w.ctx.checkBotStatus();
  assert.match(w.uiAlerts[w.uiAlerts.length - 1], /Bot Settings → Configure Mini App → Enable Mini App, and send this link:\n.*app\.html\?api=/);

  // The organiser enables it in @BotFather; the bot notices on its own.
  w.telegram.bot.has_main_web_app = true;
  w.cache.remove('main_app_chk');
  const exp = arjun.say(GROUP, '@SplitDemoBot dinner 3000 I paid split all');
  const open = allButtons(exp.replies[0]).find((b) => b.text === '📊 Open');
  assert.equal(open.url, 'https://t.me/SplitDemoBot?startapp=gn' + String(GROUP.id).slice(1));
  const edit = allButtons(exp.replies[0]).find((b) => b.text === 'Edit');
  assert.match(edit.url, new RegExp('^https://t\\.me/SplitDemoBot\\?startapp=gn' + String(GROUP.id).slice(1) + '_e_[A-Za-z0-9_-]+$'), 'Edit opens the app on that expense in one tap');
  w.ctx.checkBotStatus();
  assert.match(w.uiAlerts[w.uiAlerts.length - 1], /Mini App: ✅ opens right inside groups/);

  // Telegram opens the BotFather link with the payload as start_param in the signed initData.
  const initData = w.ctx.Telegram.signInitData({
    auth_date: String(Math.floor(Date.now() / 1000)),
    chat_instance: '-77001',
    chat_type: 'supergroup',
    start_param: 'gn' + String(GROUP.id).slice(1),
    user: JSON.stringify({ id: 222, first_name: 'Riya' })
  }, w.telegram.token);
  const get = () => JSON.parse(w.callWebApp('GET', w.EXEC_URL + '?' + new URLSearchParams({ action: 'state', group: String(GROUP.id), initData })).body);
  const memberChecks = () => w.telegram.calls.filter((c) => c.method === 'getChatMember').length;
  const n0 = memberChecks();
  assert.ok(JSON.stringify(get()).includes('Dinner'));
  assert.equal(memberChecks(), n0 + 1);
  assert.ok(JSON.stringify(get()).includes('Dinner'));
  assert.equal(memberChecks(), n0 + 1, 'second load skips the Telegram membership round trip');
  assertHealthy(w);
});

// ---- AI: Gemini (free tier) with Groq as the no-card backup --------------------------
function fakeGemini(o) {
  o.calls = [];
  return ({ url, body }) => {
    if (new URL(url).searchParams.get('key') !== o.key) {
      return { code: 400, json: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } } };
    }
    const m = url.match(/models\/([^:?]+):generateContent/);
    if (!m) return { json: { models: (o.models || []).map((n) => ({ name: 'models/' + n, supportedGenerationMethods: ['generateContent'] })) } };
    const model = decodeURIComponent(m[1]);
    o.calls.push(model);
    if ((o.retired || []).includes(model)) {
      return { code: 404, json: { error: { code: 404, message: 'models/' + model + ' is not found for API version v1beta', status: 'NOT_FOUND' } } };
    }
    if (o.busy === true || (o.busy || []).includes(model)) {
      return { code: 503, json: { error: { code: 503, message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.', status: 'UNAVAILABLE' } } };
    }
    if (o.quota) return { code: 429, json: { error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } } };
    const prompt = body.contents[0].parts[0].text;
    if (body.tools && o.webError) return { code: 400, json: { error: { code: 400, message: o.webError, status: 'INVALID_ARGUMENT' } } };
    const answer = /"reason":"ping"/.test(prompt) ? { kind: 'unknown', reason: 'ping' } : o.answer(prompt, body);
    const cand = { content: { parts: [{ text: typeof answer === 'string' ? answer : JSON.stringify(answer) }] } };
    if (body.tools && o.grounded) cand.groundingMetadata = { webSearchQueries: ['q'], groundingChunks: [{ web: { uri: 'https://example.com' } }] };
    return { json: { candidates: [cand] } };
  };
}

function fakeGroq(o) {
  o.uploads = [];
  o.models = o.models || ['openai/gpt-oss-120b', 'whisper-large-v3-turbo'];
  return ({ url, headers, body }) => {
    if (headers.Authorization !== 'Bearer ' + o.key) {
      return { code: 401, json: { error: { message: 'Invalid API Key', type: 'invalid_request_error', code: 'invalid_api_key' } } };
    }
    if (url.endsWith('/models')) return { json: { data: o.models.map((id) => ({ id })) } };
    if (o.down) return { code: 429, json: { error: { message: 'Rate limit reached for model `' + body.model + '`. Please try again in 7.5s.', type: 'tokens', code: 'rate_limit_exceeded' } } };
    if (url.endsWith('/audio/transcriptions')) {
      o.uploads.push(body);
      return { json: { text: o.transcript } };
    }
    if ((o.retired || []).includes(body.model)) {
      return { code: 404, json: { error: { message: 'The model `' + body.model + '` has been decommissioned', type: 'invalid_request_error', code: 'model_decommissioned' } } };
    }
    if (body.tools && (o.webError || (o.requiredFails && body.tool_choice === 'required'))) {
      return { code: 400, json: { error: { message: o.webError || 'Tool choice is required, but model did not call a tool', type: 'invalid_request_error' } } };
    }
    const prompt = body.messages[0].content;
    const answer = /"reason":"ping"/.test(prompt) ? { kind: 'unknown', reason: 'ping' } : o.answer(prompt, body);
    // A string is sent as the model wrote it (search replies are prose with citation marks).
    const message = { role: 'assistant', content: typeof answer === 'string' ? answer : '```json\n' + JSON.stringify(answer) + '\n```' };
    if (body.tools && o.searched) message.executed_tools = [{ type: 'browser.search', arguments: '{}' }];
    return { json: { choices: [{ message }] } };
  };
}

const veggies = () => ({ kind: 'expense', desc: 'Vegetables', category: 'food', amount: 840, currency: 'INR', payer_name: 'Arjun Kapoor', split_mode: 'all' });

function aiGroup(aiOpts, keys) {
  const w = createGasWorld(aiOpts);
  const res = w.ctx.connectBotConfig(Object.assign({
    bot_token: w.telegram.token,
    webapp_url: w.EXEC_URL
  }, keys));
  const arjun = w.user(111, 'Arjun', 'Kapoor');
  const riya = w.user(222, 'Riya');
  w.addBotToGroup(GROUP, arjun, [111, 222], { admins: [arjun, riya] });
  return { w, res, arjun, riya };
}

test('AI keys are tested on Connect and shown in Check Bot Status', () => {
  const g = { key: 'gem-good', answer: veggies };
  const { w, res } = aiGroup({ gemini: fakeGemini(g) }, { gemini_key: 'gem-good' });
  assert.equal((res.warnings || []).length, 0, JSON.stringify(res.warnings));
  assert.equal(String(res.ai_ready), 'Gemini (gemini-flash-latest)');
  w.ctx.checkBotStatus();
  assert.match(w.uiAlerts[w.uiAlerts.length - 1], /AI: ✅ Gemini \(gemini-flash-latest\) working/);

  const bad = createGasWorld({ gemini: fakeGemini({ key: 'gem-good', answer: veggies }) });
  const badRes = bad.ctx.connectBotConfig({ bot_token: bad.telegram.token, webapp_url: bad.EXEC_URL, gemini_key: 'gem-typo' });
  assert.match(String(badRes.warnings), /Gemini rejected the key \(API key not valid\. Please pass a valid API key\.\), so it was not saved/);
  assert.equal(bad.scriptProps.getProperty('GEMINI_API_KEY'), null, 'a refused key is not kept');

});

test('loose text is understood by Gemini', () => {
  const g = { key: 'gem-good', answer: veggies };
  const { w, arjun } = aiGroup({ gemini: fakeGemini(g) }, { gemini_key: 'gem-good' });
  const r = arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone, around eight hundred forty');
  assert.match(texts(r), /₹840/, texts(r));
  assert.ok(g.calls.every((m) => m === 'gemini-flash-latest'));
  assertHealthy(w);
});

test('a retired Gemini model is swapped for the newest Flash and remembered', () => {
  const g = { key: 'gem-good', answer: veggies, retired: ['gemini-flash-latest'], models: ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-embedding-001'] };
  const { w, res, arjun } = aiGroup({ gemini: fakeGemini(g) }, { gemini_key: 'gem-good' });
  assert.equal(String(res.ai_ready), 'Gemini (gemini-3.8-flash)');
  assert.equal(w.scriptProps.getProperty('GEMINI_MODEL'), 'gemini-3.8-flash');
  const r = arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone, around eight hundred forty');
  assert.match(texts(r), /₹840/);
  assertHealthy(w);
});

test('when Gemini is over its free limit, Groq answers instead', () => {
  const g = { key: 'gem-good', answer: veggies, quota: true };
  const q = { key: 'gsk_good', answer: veggies };
  const { w, res, arjun } = aiGroup({ gemini: fakeGemini(g), groq: fakeGroq(q) }, { gemini_key: 'gem-good', groq_key: 'gsk_good' });
  assert.equal((res.warnings || []).length, 0, 'out of quota is not a bad key: ' + JSON.stringify(res.warnings));
  assert.match(String(res.ai_notes), /Gemini key accepted, but Google's free models are busy right now.*Groq answers text and voice first anyway/);
  assert.match(String(res.ai_ready), /Groq \(openai\/gpt-oss-120b\)/);
  const r = arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone, around eight hundred forty');
  assert.match(texts(r), /₹840/, texts(r));
  assert.equal(w.eventsSheetRows().filter((row) => row.includes('expense')).length, 1);
  assertHealthy(w);
});

test('Groq answers text first, Gemini reads photos and steps in when Groq is down', () => {
  const g = { key: 'gem-good', answer: () => ({ kind: 'bill', merchant: 'Cafe', currency: 'INR', total: 600, tax: 0, payer_name: 'Arjun Kapoor', items: [{ name: 'Tea', amount: 200 }, { name: 'Cake', amount: 400 }] }) };
  const q = { key: 'gsk_good', answer: veggies };
  const { w, res, arjun } = aiGroup({ gemini: fakeGemini(g), groq: fakeGroq(q) }, { gemini_key: 'gem-good', groq_key: 'gsk_good' });
  assert.equal(String(res.ai_ready), 'Gemini (gemini-flash-latest),Groq (openai/gpt-oss-120b)');
  g.calls.length = 0;
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone, around eight hundred forty')), /₹840/);
  assert.equal(g.calls.length, 0, 'Gemini is not asked when Groq answers');

  const photo = arjun.send(GROUP, { photo: [{ file_id: 'p1', width: 800, height: 600 }], caption: '@SplitDemoBot', caption_entities: [{ type: 'mention', offset: 0, length: 12 }] });
  assert.match(texts(photo), /Cafe/, texts(photo));
  assert.equal(g.calls.length, 1, 'photos go to Gemini');

  q.down = true;
  g.answer = veggies;
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot got veggies for all of us, about eight forty')), /₹840/);
  assert.equal(g.calls.length, 2, 'Gemini answers while Groq is rate-limited');
  assertHealthy(w);
});

test('a voice note is transcribed by Groq Whisper first', () => {
  const g = { key: 'gem-good', answer: veggies, quota: true };
  const q = {
    key: 'gsk_good',
    transcript: 'cab six hundred, I paid, split with everyone',
    answer: (prompt) => {
      assert.match(prompt, /cab six hundred/);
      return { kind: 'expense', desc: 'Cab', category: 'travel', amount: 600, currency: 'INR', payer_name: 'Arjun Kapoor', split_mode: 'all' };
    }
  };
  const { w, arjun } = aiGroup({ gemini: fakeGemini(g), groq: fakeGroq(q) }, { gemini_key: 'gem-good', groq_key: 'gsk_good' });
  const r = arjun.send(GROUP, { voice: { file_id: 'voice1', duration: 3 }, caption: '@SplitDemoBot', caption_entities: [{ type: 'mention', offset: 0, length: 12 }] });
  assert.match(texts(r), /Cab ₹600/, texts(r));
  assert.equal(q.uploads.length, 1);
  assert.equal(q.uploads[0].model, 'whisper-large-v3-turbo');
  assert.equal(q.uploads[0].file.mimeType, 'audio/ogg');
  assertHealthy(w);
});

test('Groq alone handles text, and says photos need Gemini', () => {
  const q = { key: 'gsk_good', answer: veggies, retired: ['openai/gpt-oss-120b'], models: ['llama-3.3-70b-versatile', 'whisper-large-v3-turbo'] };
  const { w, res, arjun } = aiGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  assert.equal(String(res.ai_ready), 'Groq (llama-3.3-70b-versatile)', 'a decommissioned Groq model is replaced');
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone, around eight hundred forty')), /₹840/);
  const photo = arjun.send(GROUP, { photo: [{ file_id: 'p1', width: 800, height: 600 }], caption: '@SplitDemoBot', caption_entities: [{ type: 'mention', offset: 0, length: 12 }] });
  assert.match(texts(photo), /Bill photos need a free Gemini key/);
  assertHealthy(w);
});

test('when every AI fails, the bot still answers and Check Bot Status says why', () => {
  const g = { key: 'gem-good', answer: veggies, quota: true };
  const { w, arjun } = aiGroup({ gemini: fakeGemini(g) }, { gemini_key: 'gem-good' });
  const r = arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone, around eight hundred forty');
  assert.match(texts(r), /The free AI is busy right now\. Try again in a minute, or type it like: @SplitDemoBot dinner 2400 I paid/);
  w.ctx.checkBotStatus();
  const status = w.uiAlerts[w.uiAlerts.length - 1];
  assert.match(status, /Last AI failure: .*exhausted/);
  assert.match(status, /AI: ⏳ Gemini key accepted, but Google's free models are busy/);
  assert.doesNotMatch(status, /AI: ❌/);
  assertHealthy(w);

  const junk = { key: 'gem-good', answer: () => undefined };
  const j = aiGroup({ gemini: fakeGemini(junk) }, { gemini_key: 'gem-good' });
  assert.match(texts(j.arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone, around eight hundred forty')), /didn't get that/);
});

test('when Google says a Gemini model is busy, other free Gemini models answer', () => {
  const g = {
    key: 'gem-good', answer: veggies,
    busy: ['gemini-flash-latest', 'gemini-3.8-flash'],
    models: ['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3-flash-preview', 'gemini-embedding-001']
  };
  const { w, res, arjun } = aiGroup({ gemini: fakeGemini(g) }, { gemini_key: 'gem-good' });
  assert.equal((res.warnings || []).length, 0, JSON.stringify(res.warnings));
  assert.equal(String(res.ai_ready), 'Gemini (gemini-3.5-flash-lite)');
  assert.equal(w.scriptProps.getProperty('GEMINI_MODEL'), null, 'a busy model is not replaced for good');
  g.calls.length = 0;
  const r = arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone, around eight hundred forty');
  assert.match(texts(r), /₹840/, texts(r));
  assert.deepEqual(g.calls.slice(), ['gemini-flash-latest', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  assertHealthy(w);
});

test("the organiser's Connect result: Gemini busy everywhere and a mistyped Groq key", () => {
  const g = { key: 'gem-good', answer: veggies, busy: true, models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'] };
  const q = { key: 'gsk_good', answer: veggies };
  const { w, res, arjun } = aiGroup({ gemini: fakeGemini(g), groq: fakeGroq(q) }, { gemini_key: 'gem-good', groq_key: 'gsk_typo' });
  assert.equal(String(res.warnings), 'Groq rejected the key (Invalid API Key), so it was not saved. Create a new one at console.groq.com/keys and paste it in Split → Connect bot & AI…');
  assert.match(String(res.ai_notes), /Gemini key accepted, but Google's free models are busy right now/);
  assert.equal(w.scriptProps.getProperty('GROQ_API_KEY'), null);
  assert.equal(w.scriptProps.getProperty('GEMINI_API_KEY'), 'gem-good');
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone, around eight hundred forty')), /The free AI is busy right now/);

  const fixed = w.ctx.connectBotConfig({ bot_token: w.telegram.token, webapp_url: w.EXEC_URL, groq_key: 'gsk_good' });
  assert.equal((fixed.warnings || []).length, 0, JSON.stringify(fixed.warnings));
  assert.match(String(fixed.ai_ready), /Groq \(openai\/gpt-oss-120b\)/);
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone, around eight hundred forty')), /₹840/);
  assertHealthy(w);
});

test('keys pasted in the wrong box are caught before saving', () => {
  const connect = (keys) => {
    const w = createGasWorld({ gemini: fakeGemini({ key: 'AIza-good', answer: veggies }), groq: fakeGroq({ key: 'gsk_good', answer: veggies }) });
    const res = w.ctx.connectBotConfig(Object.assign({ bot_token: w.telegram.token, webapp_url: w.EXEC_URL }, keys));
    return { res, props: w.scriptProps };
  };
  let c = connect({ groq_key: 'xai-1234' });
  assert.match(String(c.res.warnings), /Groq key not saved: Groq keys start with gsk_/);
  assert.equal(c.props.getProperty('GROQ_API_KEY'), null);

  c = connect({ gemini_key: 'AIza-good', groq_key: 'AIza-good' });
  assert.match(String(c.res.warnings), /Groq key not saved: that is your Gemini key/);
  assert.equal(c.props.getProperty('GROQ_API_KEY'), null);
  assert.equal(c.props.getProperty('GEMINI_API_KEY'), 'AIza-good');

  c = connect({ gemini_key: 'gsk_good' });
  assert.match(String(c.res.warnings), /Gemini key not saved: that is a Groq key/);
  assert.equal(c.props.getProperty('GEMINI_API_KEY'), null);
});

test("the organiser's LKR message converts and splits among the group without AI", () => {
  const { w, arjun } = tripGroup();
  const r = arjun.say(GROUP, '@SplitDemoBot  convert 5000LKR into INR and split among the grp');
  assert.match(texts(r), /Expense ₹1,400 \[LKR 5,000\], paid by Arjun Kapoor, split by/, texts(r));
  assert.doesNotMatch(texts(r), /I don't see/);
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot dinner 1200 for the gang')), /Dinner ₹1,200.*₹400 each/);
  assertHealthy(w);
});

test('when the parser would ask about an unknown word, AI reads the message first', () => {
  const g = { key: 'gem-good', answer: () => ({ kind: 'expense', desc: 'Dinner', category: 'food', amount: 1500, currency: 'INR', payer_name: 'Arjun Kapoor', split_mode: 'all' }) };
  const { w, arjun } = aiGroup({ gemini: fakeGemini(g) }, { gemini_key: 'gem-good' });
  g.calls.length = 0;
  const r = arjun.say(GROUP, '@SplitDemoBot dinner 1500 split among the boys');
  assert.match(texts(r), /Dinner ₹1,500.*₹750 each/, texts(r));
  assert.equal(g.calls.length, 1, 'AI was asked');

  // A real new name stays a question: AI's answer would silently drop "Ravi".
  g.answer = () => ({ kind: 'expense', desc: 'Lunch', category: 'food', amount: 1000, currency: 'INR', payer_name: 'Arjun Kapoor', split_mode: 'include', include_names: ['Ravi', 'Riya'] });
  const r2 = arjun.say(GROUP, '@SplitDemoBot lunch 1000 for Ravi and Riya');
  assert.match(texts(r2), /I don't see "Ravi"/);
  assert.equal(w.eventsSheetRows().filter((row) => row.includes('expense')).length, 1, 'nothing saved for Ravi');

  // Loose text that only AI understands, naming someone who is not in the group.
  g.answer = () => ({ kind: 'expense', desc: 'Coffee', category: 'food', amount: 300, currency: 'INR', payer_name: 'Ravi', split_mode: 'all' });
  const r3 = arjun.say(GROUP, '@SplitDemoBot ravi got us coffee for around three hundred');
  assert.match(texts(r3), /I don't see "Ravi" in this group yet.*@SplitDemoBot add Ravi/);
  assert.equal(w.eventsSheetRows().filter((row) => row.includes('expense')).length, 1);
  assertHealthy(w);
});

// ---- Old buttons and other implicit states ------------------------------------------
const paymentRows = (w) => w.eventsSheetRows().filter((row) => row.includes('payment')).length;

test('an old 👍 from a settle list does not record an amount nobody owes any more', () => {
  const { w, arjun, riya } = tripGroup();
  arjun.say(GROUP, '@SplitDemoBot dinner 3000 I paid split all');
  const list = arjun.say(GROUP, '/settle').replies.find((m) => /pays/.test(JSON.stringify(m.reply_markup || {})));
  const rowOf = (who) => list.reply_markup.inline_keyboard.find((r) => r[0].text.includes(who));
  const riyaGotIt = rowOf('Riya')[2].callback_data;
  const amitGotIt = rowOf('Amit')[2].callback_data;

  arjun.say(GROUP, '@SplitDemoBot Riya paid me 600');
  const before = paymentRows(w);
  const stale = arjun.press(list, riyaGotIt);
  assert.match(stale.answer.text, /Balances changed since this list was posted: now Riya owes Arjun Kapoor ₹400\. Send \/settle/);
  assert.equal(stale.answer.show_alert, true);
  assert.equal(paymentRows(w), before, 'nothing recorded');
  assert.match(arjun.press(list, riyaGotIt).answer.text, /Balances changed/, 'a second tap explains again');

  const ok = riya.press(list, amitGotIt);
  assert.match(ok.answer.text, /Payment confirmed/);
  assert.equal(paymentRows(w), before + 1);
  assertHealthy(w);
});

test('Edit, Undo and bill buttons on entries that changed explain instead of failing', () => {
  const { w, arjun } = tripGroup();
  const exp = arjun.say(GROUP, '@SplitDemoBot dinner 3000 I paid split all').replies[0];
  const groupMsgs = () => w.telegram.chats[String(GROUP.id)].messages.length;

  // Edit on a live expense goes straight to the private chat, nothing new in the group.
  const n = groupMsgs();
  const edit = arjun.tap(exp, 'Edit');
  assert.match(edit.answer.url, /^https:\/\/t\.me\/SplitDemoBot\?start=gn\d+_e_/);
  assert.equal(groupMsgs(), n);

  const editData = exp.reply_markup.inline_keyboard[0][1].callback_data;
  arjun.tap(exp, 'Undo');
  const editUndone = arjun.press(exp, editData);
  assert.match(editUndone.answer.text, /This expense was undone\. Tap Restore first/);
  assert.match(arjun.press(exp, 'undo:ev_missing').answer.text, /no longer in this group/);
  assert.match(arjun.press(exp, 'billclaim:bill_missing:i1').answer.text, /That bill is no longer here/);
  assertHealthy(w);
});

test('a saved bill cannot be changed from its old buttons', () => {
  const g = { key: 'gem-good', answer: () => ({ kind: 'bill', merchant: 'Cafe', currency: 'INR', total: 600, tax: 0, payer_name: 'Arjun Kapoor', items: [{ name: 'Tea', amount: 200 }, { name: 'Cake', amount: 400 }] }) };
  const { w, arjun, riya } = aiGroup({ gemini: fakeGemini(g) }, { gemini_key: 'gem-good' });
  const photo = arjun.send(GROUP, { photo: [{ file_id: 'p1', width: 800, height: 600 }], caption: '@SplitDemoBot', caption_entities: [{ type: 'mention', offset: 0, length: 12 }] });
  const bill = photo.replies.find((m) => /Who had what/.test(m.text));
  const itemBtns = [].concat(...bill.reply_markup.inline_keyboard).filter((b) => /^billclaim:/.test(b.callback_data || ''));
  arjun.press(bill, itemBtns[0].callback_data);
  riya.press(bill, itemBtns[1].callback_data);
  const fin = [].concat(...bill.reply_markup.inline_keyboard).find((b) => /^billfin:/.test(b.callback_data || ''));
  assert.match(arjun.press(bill, fin.callback_data).answer.text, /Bill split saved/);
  const late = riya.press(bill, itemBtns[0].callback_data);
  assert.match(late.answer.text, /This bill is already saved/);
  assertHealthy(w);
});

test('AI shows "typing…" at once, and Mini App saves do not wait for the Sheet tabs', () => {
  const g = { key: 'gem-good', answer: veggies };
  const { w, arjun } = aiGroup({ gemini: fakeGemini(g) }, { gemini_key: 'gem-good' });
  const from = w.telegram.calls.length;
  arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone, around eight hundred forty');
  const methods = w.telegram.calls.slice(from).map((c) => c.method);
  assert.ok(methods.indexOf('sendChatAction') !== -1 && methods.indexOf('sendChatAction') < methods.indexOf('sendMessage'), methods.join(','));

  const initData = w.ctx.Telegram.signInitData({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 111, first_name: 'Arjun' }) }, w.telegram.token);
  const expensesTab = () => JSON.stringify(w.ss.getSheetByName('Expenses').rows);
  const res = JSON.parse(w.callWebApp('POST', w.EXEC_URL + '?api=1', JSON.stringify({ action: 'add_expense', group: String(GROUP.id), initData, desc: 'Ferry', amount: 500, payer_id: '111', split_ids: ['111', '222'] })).body);
  assert.ok(res.ok, JSON.stringify(res).slice(0, 300));
  assert.equal(w.scriptProps.getProperty('TABS_DIRTY'), '1', 'tabs are marked stale instead of rebuilt');
  assert.doesNotMatch(expensesTab(), /Ferry/);
  w.ctx.onOpen();
  assert.equal(w.scriptProps.getProperty('TABS_DIRTY'), null, 'opening the Sheet brings them up to date');
  assert.match(expensesTab(), /Ferry/);
});

// ---- Owner approval: with the owner's username saved, new groups wait for Allow / Decline.

const TRIP = { id: -1009000, type: 'supergroup', title: 'Goa boys' };
const VEG = '@SplitDemoBot bought vegetables for everyone, around eight hundred forty';

function lockedWorld(aiOpts, keys) {
  const w = createGasWorld(aiOpts);
  const res = w.ctx.connectBotConfig(Object.assign({
    bot_token: w.telegram.token,
    webapp_url: w.EXEC_URL,
    owner_username: '@Arjun_Kapoor'
  }, keys));
  assert.equal(res.ok, true, JSON.stringify(res));
  const owner = w.user(500, 'Arjun', 'Kapoor', 'arjun_kapoor');
  const rahul = w.user(700, 'Rahul', null, 'rahul');
  return { w, res, owner, rahul };
}

function startDm(w, u) {
  const dm = { id: u.from.id, type: 'private', first_name: u.from.first_name };
  w.telegram.addChat(dm, [u.from.id, w.telegram.bot.id]);
  return Object.assign(u.say(dm, '/start'), { dm });
}

function rowsFor(w, chat) {
  return w.eventsSheetRows().filter((row) => row.some((c) => String(c) === String(chat.id)));
}

function lastDm(w, u) {
  const msgs = w.telegram.botMessages(u.from.id);
  return msgs[msgs.length - 1];
}

function groqChats(w) {
  return w.fetchLog.filter((f) => /api\.groq\.com\/.*chat\/completions/.test(f.url)).length;
}

test("a stranger's new group waits for the owner's Allow, with no AI and nothing saved", () => {
  const q = { key: 'gsk_good', answer: () => Object.assign(veggies(), { payer_name: 'Rahul' }) };
  const { w, res, owner, rahul } = lockedWorld({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  assert.equal(res.owner_username, 'arjun_kapoor');
  assert.equal(res.owner_linked, false);

  const hello = startDm(w, owner);
  assert.match(texts(hello), /You're my owner/, texts(hello));
  assert.equal(w.scriptProps.getProperty('OWNER_ID'), '500');

  const first = w.addBotToGroup(TRIP, rahul, [700, 701]);
  assert.equal(first.length, 1);
  assert.match(first[0].text, /owner's OK/);
  assert.equal(allButtons(first[0]).length, 0, 'no buttons before approval');
  const ask = lastDm(w, owner);
  assert.match(ask.text, /Goa boys/);
  assert.match(ask.text, /Rahul \(@rahul\)/);
  assert.match(ask.text, /AI keys/);
  assert.deepEqual(allButtons(ask).map((b) => b.text), ['✅ Allow', '❌ Decline']);

  const aiBefore = groqChats(w);
  const waiting = rahul.say(TRIP, VEG);
  assert.equal(waiting.replies.length, 0, 'the waiting note is not repeated within 10 minutes');
  assert.equal(groqChats(w), aiBefore, 'no AI call for an unapproved group');
  assert.equal(rowsFor(w, TRIP).length, 0, 'nothing saved for an unapproved group');

  const notOwner = rahul.press(ask, 'gok:' + TRIP.id);
  assert.match(notOwner.answer.text, /Only the bot owner/);
  assert.equal(rowsFor(w, TRIP).length, 0);

  owner.tap(ask, '✅ Allow');
  assert.match(ask.text, /Allowed "Goa boys"/);
  assert.equal(allButtons(ask).length, 0, 'buttons go once decided');
  const welcome = w.telegram.botMessages(TRIP.id).slice(-1)[0];
  assert.match(welcome.text, /In the splits so far: Rahul\./, 'the person who added the bot is in');
  const added = rahul.say(TRIP, VEG);
  assert.match(texts(added), /₹840/, texts(added));
  assert.ok(groqChats(w) > aiBefore, 'AI works once allowed');
  assertHealthy(w);
});

test('Decline makes the bot leave the group and saves nothing', () => {
  const { w, owner, rahul } = lockedWorld();
  startDm(w, owner);
  w.addBotToGroup(TRIP, rahul, [700]);
  const ask = lastDm(w, owner);
  owner.tap(ask, '❌ Decline');
  assert.match(w.telegram.botMessages(TRIP.id).slice(-1)[0].text, /didn't allow this group/);
  assert.equal(w.telegram.chats[TRIP.id].members.has(w.telegram.bot.id), false, 'bot left the group');
  assert.match(ask.text, /Declined "Goa boys"/);
  assert.equal(rowsFor(w, TRIP).length, 0);
  const stale = owner.press(ask, 'gno:' + TRIP.id);
  assert.match(stale.answer.text, /already closed/);

  const dmsBefore = w.telegram.botMessages(500).length;
  const again = w.addBotToGroup(TRIP, rahul, [700]);
  assert.match(again[0].text, /didn't allow this group/);
  assert.equal(w.telegram.chats[TRIP.id].members.has(w.telegram.bot.id), false, 'left again');
  assert.equal(w.telegram.botMessages(500).length, dmsBefore, 'owner not asked twice');
  assertHealthy(w);
});

test('groups already in use keep working, and groups the owner adds need no approval', () => {
  const { w, arjun, riya } = tripGroup();
  arjun.say(GROUP, '@SplitDemoBot dinner 2000 I paid split all');
  const res = w.ctx.connectBotConfig({ bot_token: w.telegram.token, webapp_url: w.EXEC_URL, owner_username: 'arjun_kapoor' });
  assert.equal(res.ok, true);
  const r = riya.say(GROUP, '@SplitDemoBot taxi 300 I paid split all');
  assert.match(texts(r), /₹300/, texts(r));

  const owner = w.user(500, 'Arjun', 'Kapoor', 'arjun_kapoor');
  const mine = w.addBotToGroup(TRIP, owner, [500, 222]);
  assert.equal(mine.length, 2);
  assert.match(mine[0].text, /In the splits so far: Arjun Kapoor\./);
  assertOpenPin(mine[1], false);
  assert.equal(w.scriptProps.getProperty('OWNER_ID'), '500', 'owner learned from the group add');
  assertHealthy(w);
});

test("a request made before the owner tapped Start reaches them when they do", () => {
  const { w, owner, rahul } = lockedWorld();
  w.addBotToGroup(TRIP, rahul, [700]);
  assert.match(w.telegram.botMessages(TRIP.id)[0].text, /owner's OK/);
  w.ctx.checkBotStatus();
  assert.match(w.uiAlerts.slice(-1)[0], /open @SplitDemoBot in Telegram as @arjun_kapoor and tap Start/);
  assert.match(w.uiAlerts.slice(-1)[0], /Waiting for your OK: Goa boys/);

  startDm(w, owner);
  const ask = w.telegram.botMessages(500).find((m) => allButtons(m).some((b) => b.text === '✅ Allow'));
  assert.ok(ask, 'request delivered after Start');
  assert.match(ask.text, /Goa boys/);
  w.ctx.checkBotStatus();
  assert.match(w.uiAlerts.slice(-1)[0], /@arjun_kapoor approves each one/);
  assertHealthy(w);
});

test('a group that removes the bot before a decision closes the request', () => {
  const { w, owner, rahul } = lockedWorld();
  startDm(w, owner);
  w.addBotToGroup(TRIP, rahul, [700]);
  const ask = lastDm(w, owner);
  w.deliver({
    my_chat_member: {
      chat: TRIP, from: rahul.from, date: 1,
      old_chat_member: { user: w.telegram.bot, status: 'member' },
      new_chat_member: { user: w.telegram.bot, status: 'left' }
    }
  });
  assert.match(ask.text, /removed me before you decided/);
  assert.equal(w.scriptProps.getProperty('GROUP_REQUESTS'), '{}');
  assertHealthy(w);
});

test('strangers get nothing in a private chat; members of allowed groups do', () => {
  const { w, owner, rahul } = lockedWorld();
  startDm(w, owner);
  const riya = w.user(222, 'Riya');
  w.addBotToGroup(TRIP, owner, [500, 222], { admins: [owner, riya] });

  const stranger = startDm(w, rahul);
  assert.match(texts(stranger), /my owner approves each new group/);
  rahul.say(stranger.dm, 'dinner 2400 I paid');
  assert.equal(rowsFor(w, stranger.dm).length, 0);

  const member = startDm(w, riya);
  assert.doesNotMatch(texts(member), /my owner approves/);
  assert.ok(allButtons(member.replies[0]).length >= 1, 'member gets the group app button');
  assertHealthy(w);
});

test('Check Bot Status warns when anyone can add the bot', () => {
  const { w } = connected();
  w.ctx.checkBotStatus();
  assert.match(w.uiAlerts.slice(-1)[0], /anyone can add @SplitDemoBot to a group and use your AI keys/);
});

// ---- When a message is not understood, the reply says why.

const LOOSE = '@SplitDemoBot bought vegetables for everyone, around eight hundred forty';

test("the organiser's $300 message with \"mine is only 20%\" is split 20 / 40 / 40 even without AI", () => {
  const { w, arjun, riya } = tripGroup();
  const r = arjun.say(GROUP, '@SplitDemoBot convert 300dollar into INR and split among grp .. mine is only 20% share');
  assert.match(texts(r), /\$300/, texts(r));
  const bal = riya.say(GROUP, '@SplitDemoBot balances');
  const total = Number(texts(r).match(/₹([\d,]+)/)[1].replace(/,/g, ''));
  const share = (total * 0.4).toLocaleString('en-IN');
  assert.match(texts(bal), new RegExp('Riya → Arjun Kapoor\\s+₹' + share), texts(bal));
  assert.match(texts(bal), new RegExp('Amit K → Arjun Kapoor\\s+₹' + share), texts(bal));
  assertHealthy(w);
});

test('without an AI key, a message only AI could read says AI is off and how to turn it on', () => {
  const { w, arjun } = tripGroup();
  const r = arjun.say(GROUP, LOOSE);
  assert.match(texts(r), /I didn't get that\. AI is off because no Groq or Gemini key is saved in the Sheet/);
  assert.match(texts(r), /Try: @SplitDemoBot dinner 2400 I paid/);
  const split = arjun.say(GROUP, '@SplitDemoBot dinner 900 I paid, 20% is mine');
  assert.match(texts(split), /I couldn't tell how to split that\..*\nTry: @SplitDemoBot dinner 900 split Riya 40% Amit 60%/s);
  assert.equal(w.eventsSheetRows().filter((row) => row.includes('expense')).length, 0);
});

test('a rejected AI key is named in the reply instead of a bare "didn\'t get that"', () => {
  const q = { key: 'gsk_good', answer: veggies };
  const { w, arjun } = aiGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  q.key = 'gsk_rotated';
  const r = arjun.say(GROUP, LOOSE);
  assert.match(texts(r), /The AI didn't answer \(Groq: Invalid API Key\)\. Split → Check Bot Status/, texts(r));
});

test("AI's reason is passed on when it can't work a message out", () => {
  const q = { key: 'gsk_good', answer: () => ({ kind: 'unknown', reason: 'No amount was given.' }) };
  const { arjun } = aiGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot bought vegetables for everyone')), /I didn't get that\. AI: No amount was given\./);
});

test('AI naming only my 20% gives the other 80% to everyone else', () => {
  const q = { key: 'gsk_good', answer: () => ({ kind: 'expense', desc: 'Museum', amount: 1000, currency: 'INR', payer_name: 'Arjun Kapoor', split_mode: 'percent', shares_map: { 'Arjun Kapoor': 20 } }) };
  const { w, arjun, riya } = aiGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  const r = arjun.say(GROUP, '@SplitDemoBot museum tickets were a thousand, I only cover a fifth');
  const ask = r.replies.find((m) => allButtons(m).some((b) => b.text === '✅ Save'));
  if (ask) arjun.tap(ask, '✅ Save');
  assert.match(texts(riya.say(GROUP, '@SplitDemoBot balances')), /Riya → Arjun Kapoor\s+₹800/);
  assertHealthy(w);
});

// ---- AI reads what the parser can't, answers questions, looks prices up ----------------
// The organiser's group from the screenshots: Arjun Kapoor and Charan.
function charanGroup(aiOpts, keys) {
  const w = createGasWorld(aiOpts);
  const res = w.ctx.connectBotConfig(Object.assign({
    bot_token: w.telegram.token,
    webapp_url: w.EXEC_URL
  }, keys));
  assert.equal(res.ok, true, JSON.stringify(res));
  const arjun = w.user(111, 'Arjun', 'Kapoor', 'arjun_kapoor');
  const charan = w.user(222, 'Charan');
  w.addBotToGroup(GROUP, arjun, [111, 222], { admins: [arjun, charan] });
  return { w, arjun, charan };
}
const expenseRows = (w) => w.eventsSheetRows().filter((row) => row.includes('expense')).length;
const searches = (w) => w.fetchLog.filter((f) => f.options.payload && /browser_search|google_search/.test(f.options.payload));

test('"put on sai charan only" puts the whole cost on Charan, with no AI needed', () => {
  const q = { key: 'gsk_good', answer: () => ({ kind: 'unknown', reason: 'not asked' }) };
  const { w, arjun } = charanGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  const before = groqChats(w);
  const r = arjun.say(GROUP, '@SplitDemoBot convert 20000LKR to INR and put on sai charan only');
  assert.match(texts(r), /\[LKR 20,000\], paid by Arjun Kapoor, for Charan/, texts(r));
  assert.equal(groqChats(w), before, 'a clear message is saved at once, without AI');
  const total = texts(r).match(/₹([\d,]+)/)[1];
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot balances')), new RegExp('Charan → Arjun Kapoor\\s+₹' + total));
  // Plain messages never wait for AI either.
  arjun.say(GROUP, '@SplitDemoBot dinner 2400 I paid');
  arjun.say(GROUP, '@SplitDemoBot pizza 300 only');
  assert.equal(groqChats(w), before);
  assertHealthy(w);
});

test('a message the parser only half-reads goes to AI first; if AI is unsure the parser reading stands', () => {
  const q = { key: 'gsk_good', answer: () => ({ kind: 'expense', desc: 'Hotel', category: 'stay', amount: 4000, currency: 'INR', payer_name: 'Arjun Kapoor', split_mode: 'percent', shares_map: { Charan: 75 } }) };
  const { w, arjun } = charanGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  const before = groqChats(w);
  const r = arjun.say(GROUP, '@SplitDemoBot hotel 4000 but charan pays most of it');
  assert.equal(groqChats(w), before + 1, 'AI read it');
  assert.match(texts(r), /Hotel ₹4,000, paid by Arjun Kapoor, split Arjun Kapoor ₹1,000 and Charan ₹3,000/, texts(r));
  q.answer = () => ({ kind: 'unknown', reason: 'not sure' });
  const r2 = arjun.say(GROUP, '@SplitDemoBot snacks 500 put on the table');
  assert.match(texts(r2), /Snacks/, 'the parser reading is saved when AI cannot do better');
  assert.equal(expenseRows(w), 2);
});

test('general questions get an answer, and nothing is saved', () => {
  const q = { key: 'gsk_good', answer: () => ({ kind: 'answer', text: 'Om Beach and **Half Moon Beach** are the quiet ones.' }) };
  const { w, arjun } = charanGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  const r = arjun.say(GROUP, '@SplitDemoBot which beach near Gokarna is least crowded?');
  assert.equal(texts(r), 'Om Beach and Half Moon Beach are the quiet ones.');
  // A question with a number is still a question, not an expense named "What is usd in".
  q.answer = () => ({ kind: 'answer', text: 'About ₹25,000 at today\'s rate.' });
  assert.match(texts(arjun.say(GROUP, '@SplitDemoBot what is 300 usd in inr')), /About ₹25,000/);
  assert.equal(expenseRows(w), 0);
  assert.equal(searches(w).length, 0, 'no web search when the AI already knows');
  // Without AI, a question is not saved as an expense either.
  const plain = tripGroup();
  const r3 = plain.arjun.say(GROUP, '@SplitDemoBot what is 300 usd in inr');
  assert.match(texts(r3), /I didn't get that\. AI is off because no Groq or Gemini key is saved/);
  assert.equal(expenseRows(plain.w), 0);
});

const MARRIOTT = '@SplitDemoBot what is marriot one night price , add in sai charan split';
const marriottFirstLook = () => ({ kind: 'expense', desc: 'Marriott, 1 night', category: 'stay', amount: null, currency: 'LKR', payer_name: 'Arjun Kapoor', split_mode: 'include', include_names: ['Arjun Kapoor', 'Charan'], needs_web: true, search: 'Marriott one night price Colombo', guess_amount: 40000, guess_currency: 'LKR' });
const FOUND = 'Colombo Marriott Resort & Spa lists a standard room at about LKR 45,000 a night on Booking.com【2†L4-L9】. Prices rise on weekends.\nPRICE: 45000 LKR';

test('the Marriott message: the price is looked up, shown with its source, and saved only on ✅ Save', () => {
  const q = { key: 'gsk_good', answer: (prompt, body) => (body.tools ? FOUND : marriottFirstLook()) };
  const { w, arjun, charan } = charanGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  arjun.say(GROUP, '@SplitDemoBot tuk tuk 2000 lkr');
  const r = arjun.say(GROUP, MARRIOTT);
  const card = r.replies.find((m) => allButtons(m).some((b) => b.text === '✅ Save'));
  assert.ok(card, texts(r));
  assert.equal(card.text.split('\n\n')[0], '🔎 Colombo Marriott Resort & Spa lists a standard room at about LKR 45,000 a night on Booking.com. Prices rise on weekends.');
  assert.match(card.text, /\n\nSave it like this\?\nMarriott, 1 night ₹[\d,]+ \[LKR 45,000\], paid by Arjun Kapoor, split by Arjun Kapoor and Charan/);
  assert.deepEqual(allButtons(card).map((b) => b.text), ['✅ Save', '✏️ Other amount', '❌ Cancel']);
  assert.equal(expenseRows(w), 1, 'only the tuk tuk: a looked-up price waits for the tap');
  const web = JSON.parse(searches(w)[0].options.payload);
  assert.deepEqual(web.tools, [{ type: 'browser_search' }]);
  assert.equal(web.tool_choice, 'required');
  assert.match(web.messages[0].content, /^Search the web: how much does this cost: Marriott one night price Colombo \(the group has recently paid in LKR\)\?/);
  arjun.tap(card, '✅ Save');
  assert.equal(expenseRows(w), 2);
  assert.match(texts(charan.say(GROUP, '@SplitDemoBot balances')), /Charan → Arjun Kapoor/);
  assertHealthy(w);
});

test('✏️ Other amount asks "How much was it?" and the reply, or a bare amount, saves the real price', () => {
  const q = { key: 'gsk_good', answer: (prompt, body) => (body.tools ? FOUND : marriottFirstLook()) };
  const { w, arjun } = charanGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  const card = arjun.say(GROUP, MARRIOTT).replies.find((m) => allButtons(m).length);
  const asked = arjun.tap(card, '✏️ Other amount');
  const question = asked.replies.find((m) => /How much was/.test(m.text));
  assert.ok(question, texts(asked));
  assert.equal(question.text, '🏨 How much was the Marriott, 1 night? Reply with the amount in LKR (or add the currency, like ₹12,000).\nI\'ll save it paid by Arjun Kapoor, split by Arjun Kapoor and Charan.');
  assert.equal(question.reply_markup.force_reply, true);
  assert.equal(question.reply_markup.selective, true);
  assert.match(card.text, /✏️ Waiting for the real amount…$/);
  assert.equal(allButtons(card).length, 0, 'the old card cannot be saved any more');
  // A reply that is not an amount gets one short hint, and the question stays open.
  assert.equal(texts(arjun.say(GROUP, 'not sure yet', { reply_to_message: question })), 'Send just the amount, like 4500 or 4500 LKR.');
  const done = arjun.say(GROUP, '52,000', { reply_to_message: question });
  assert.match(texts(done), /Marriott, 1 night ₹[\d,]+ \[LKR 52,000\], paid by Arjun Kapoor, split by Arjun Kapoor and Charan/, texts(done));
  assert.equal(expenseRows(w), 1);
  // Answered questions are closed: the same reply again is not saved twice.
  assert.doesNotMatch(texts(arjun.say(GROUP, '52,000', { reply_to_message: question })), /LKR 52,000\], paid/);
  assert.equal(expenseRows(w), 1);

  // No search and no guess: the bot asks at once, and a plain "@bot 9000" right after completes it.
  q.answer = (prompt, body) => (body.tools ? 'I could not find it.' : Object.assign(marriottFirstLook(), { guess_amount: null, desc: 'Villa', currency: 'INR' }));
  const ask2 = arjun.say(GROUP, '@SplitDemoBot add the villa for me and charan, price from their site');
  assert.match(texts(ask2), /^🏨 How much was the Villa\? Reply with the amount\.\nI'll save it paid by Arjun Kapoor, split by Arjun Kapoor and Charan\.$/, texts(ask2));
  const saved = arjun.say(GROUP, '@SplitDemoBot 9000');
  assert.match(texts(saved), /Villa ₹9,000, paid by Arjun Kapoor, split by Arjun Kapoor and Charan \(₹4,500 each\)/, texts(saved));
  assert.equal(expenseRows(w), 2);
  assert.match(w.scriptProps.getProperty('LAST_WEB_ERROR'), /Groq: no price in the reply/);
});

test('when Groq will not search and Gemini has no free search quota, a typical price is offered, never an error', () => {
  const q = { key: 'gsk_good', answer: (prompt, body) => marriottFirstLook() };
  // Groq refuses an answer that skipped the required tool; the retry with "auto" also skips it.
  q.webError = 'Tool choice is required, but model did not call a tool';
  const g = { key: 'gem-good', models: ['gemini-3-flash'], quota: false, answer: () => ({ kind: 'unknown', reason: 'x' }), webError: 'You exceeded your current quota, please check your plan and billing details.' };
  const { w, arjun } = charanGroup({ groq: fakeGroq(q), gemini: fakeGemini(g) }, { groq_key: 'gsk_good', gemini_key: 'gem-good' });
  const r = arjun.say(GROUP, MARRIOTT);
  const card = r.replies.find((m) => allButtons(m).length);
  assert.ok(card, texts(r));
  assert.equal(card.text.split('\n\n')[0], "🏨 I couldn't check the price online just now. A typical price is about LKR 40,000.");
  assert.doesNotMatch(texts(r), /quota|Tool choice|error/i, 'no technical words in the group');
  const groqWeb = searches(w).filter((f) => /groq/.test(f.url)).map((f) => JSON.parse(f.options.payload).tool_choice);
  assert.deepEqual(groqWeb, ['required', 'auto']);
  assert.match(w.scriptProps.getProperty('LAST_WEB_ERROR'), /Groq web search: Tool choice is required.*Gemini web search: You exceeded your current quota/);
  w.ctx.checkBotStatus();
  assert.match(w.uiAlerts[w.uiAlerts.length - 1], /Last web search problem: .*\n  Free Gemini keys can search Google only with Gemini 2\.x models/);
  assert.equal(expenseRows(w), 0);
});

test('when Groq skips the required search, the retry that does search still counts as looked up', () => {
  const q = { key: 'gsk_good', requiredFails: true, searched: true, answer: (prompt, body) => (body.tools ? FOUND : marriottFirstLook()) };
  const { arjun } = charanGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  const card = arjun.say(GROUP, MARRIOTT).replies.find((m) => allButtons(m).length);
  assert.match(card.text, /^🔎 Colombo Marriott Resort/);
  // The same retry without any sign of a search is only a typical price.
  q.searched = false;
  const card2 = arjun.say(GROUP, MARRIOTT).replies.find((m) => allButtons(m).length);
  assert.match(card2.text, /^🏨 I couldn't check the price online just now\. A typical price is about LKR 45,000\./);
});

test('Gemini searches with a free 2.x model first, and only "looked up" when Google really searched', () => {
  const q = { key: 'gsk_good', webError: 'Tool choice is required, but model did not call a tool', answer: () => ({ kind: 'answer', text: 'Prices change daily.', needs_web: true, search: 'Colombo to Kandy train fare' }) };
  const g = {
    key: 'gem-good',
    models: ['gemini-3-flash', 'gemini-2.5-flash'],
    answer: (prompt, body) => (body.tools ? 'The 1st class ticket is about LKR 3,000 (Sri Lanka Railways).' : { kind: 'unknown', reason: 'x' }),
    grounded: true
  };
  const { w, arjun } = charanGroup({ groq: fakeGroq(q), gemini: fakeGemini(g) }, { groq_key: 'gsk_good', gemini_key: 'gem-good' });
  const r = arjun.say(GROUP, '@SplitDemoBot how much is the Colombo to Kandy train?');
  assert.equal(texts(r), 'The 1st class ticket is about LKR 3,000 (Sri Lanka Railways).\n\n🔎 From a web search just now.');
  const gw = searches(w).filter((f) => /generativelanguage/.test(f.url));
  assert.match(gw[0].url, /models\/gemini-2\.5-flash:generateContent/);
  const body = JSON.parse(gw[0].options.payload);
  assert.deepEqual(body.tools, [{ google_search: {} }]);
  assert.equal(body.generationConfig.responseMimeType, undefined, 'Google Search cannot be combined with forced JSON');
  // Nothing searchable at all: the AI's own answer, marked as from memory.
  g.webError = 'You exceeded your current quota';
  const r2 = arjun.say(GROUP, '@SplitDemoBot how much is the Colombo to Kandy train?');
  assert.equal(texts(r2), "Prices change daily.\n\n(From memory: I couldn't check online just now.)");
  assert.equal(expenseRows(w), 0);
});

test('a spoken question is answered from a web search that hears the whole voice note', () => {
  const q = {
    key: 'gsk_good',
    transcript: 'how much should a tuk tuk from Colombo airport to Galle Face cost',
    answer: (prompt, body) => {
      if (!body.tools) return { kind: 'answer', text: '?', needs_web: true, search: 'tuk tuk fare Colombo airport to Galle Face' };
      assert.match(prompt, /Voice note transcript: "how much should a tuk tuk/);
      return 'Around LKR 5,000; PickMe app fares are cheaper.';
    }
  };
  const { w, arjun } = charanGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  const r = arjun.send(GROUP, { voice: { file_id: 'voice1', duration: 4 }, caption: '@SplitDemoBot', caption_entities: [{ type: 'mention', offset: 0, length: 12 }] });
  assert.equal(texts(r), 'Around LKR 5,000; PickMe app fares are cheaper.\n\n🔎 From a web search just now.');
  assert.equal(expenseRows(w), 0);
});

test('/help shows the AI examples only when AI is on', () => {
  const q = { key: 'gsk_good', answer: veggies };
  const { arjun } = charanGroup({ groq: fakeGroq(q) }, { groq_key: 'gsk_good' });
  const on = texts(arjun.say(GROUP, '/help'));
  assert.match(on, /put on Charan only/);
  assert.match(on, /✨ AI is on.*\n.*\n.*Colombo Marriott.*\nPrices I look up are only saved after you tap ✅ Save\./s);
  const off = tripGroup();
  assert.doesNotMatch(texts(off.arjun.say(GROUP, '/help')), /AI is on/);
});

test('admins appointed later, and admins of groups from older versions, are picked up when someone next talks to the bot', () => {
  const { w } = connected();
  const arjun = w.user(111, 'Arjun');
  const riya = w.user(222, 'Riya');
  w.addBotToGroup(GROUP, arjun, [111, 222]);
  w.telegram.chats[GROUP.id].admins.push(riya.from);
  arjun.say(GROUP, '@SplitDemoBot balances');
  const riyaIn = () => w.eventsSheetRows().some((row) => row.includes('member_join') && row.join(' ').includes('"Riya"'));
  assert.equal(riyaIn(), false, 'the admin list is checked at most every 6 hours');
  w.cache.remove('adm_' + GROUP.id);
  const r = arjun.say(GROUP, '@SplitDemoBot dinner 1000 I paid');
  assert.match(texts(r), /₹500/, texts(r));
  assert.ok(riyaIn());
  assertHealthy(w);
});

test('app through Apps Script: a save sent twice is one row; an unchanged group answers "nothing new"; a hand edit sends it again', () => {
  const { w } = tripGroup();
  const initData = w.ctx.Telegram.signInitData({
    auth_date: String(Math.floor(Date.now() / 1000)), query_id: 'AAE111', user: JSON.stringify({ id: 111, first_name: 'Arjun' })
  }, w.telegram.token);
  const save = () => JSON.parse(w.callWebApp('POST', w.EXEC_URL + '?api=1', JSON.stringify({
    action: 'add_expense', group: String(GROUP.id), initData, op_id: 'k3J9xQ2mP7aa', desc: 'Tea', amount: 90, payer_id: '111'
  })).body);
  const first = save();
  assert.equal(first._status, 200, first.error);
  const again = save();
  assert.equal(again.duplicate, true);
  assert.equal(w.eventsSheetRows().filter((r) => r[0] === 'op_k3J9xQ2mP7aa').length, 1);

  const open = (since) => JSON.parse(w.callWebApp('GET', w.EXEC_URL + '?' + new URLSearchParams({ action: 'state', group: String(GROUP.id), initData, since })).body);
  const full = open('');
  assert.equal(full.version, first.version, 'the save answer carries the current version');
  assert.ok(full.activity.some((a) => a.act === 'expense_add' && a.desc === 'Tea'));
  const same = open(full.version);
  assert.equal(same.same, true, JSON.stringify(same).slice(0, 200));
  assert.equal(same.expenses, undefined);

  // Someone fixes a row by hand in the Events tab: the next open gets the whole group again.
  w.ctx.onEdit({ range: w.ss.getSheetByName('Events').getRange(2, 7, 1, 1) });
  assert.ok(Array.isArray(open(full.version).expenses));
  assertHealthy(w);
});
