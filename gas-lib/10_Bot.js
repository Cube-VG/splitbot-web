/**
 * Telegram webhook update router, commands, inline callbacks, media handlers,
 * and scheduled daily tasks (recurring expenses, nightly summary, reminders).
 */
if (typeof Money === 'undefined' && typeof require === 'function') {
  var Money = require('./01_Money.js');
  var Ledger = require('./02_Ledger.js');
  var Simplify = require('./03_Simplify.js');
  var Parser = require('./04_Parser.js');
  var ImportExport = require('./05_ImportExport.js');
  var AI = require('./07_AI.js');
  var Storage = require('./08_Storage.js');
  var Telegram = require('./09_Telegram.js');
}

var Bot = (function () {
  function memberName(state, id) {
    var m = state.members[String(id)];
    return m ? m.name : String(id);
  }

  function firstName(name) {
    return String(name || '').split(/\s+/)[0];
  }

  function displayNameFromTg(user) {
    if (!user) return 'Friend';
    var full = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
    return full || user.username || ('User ' + user.id);
  }

  function botTag(props) {
    var u = props.get('BOT_USERNAME');
    return u ? '@' + u.replace(/^@/, '') : '@bot';
  }

  // Telegram never shows a bot a group's member list. So people are added the moment the bot
  // can see them: the admins when it arrives, anyone tagged in a message to it, then whoever
  // joins, writes, taps a button or opens the app. Someone tagged or named before the bot saw
  // their account becomes that placeholder, so nobody is in the splits twice. tg ({token,
  // http}) lets it say so in the group. Returns true when it saved something.
  function ensureInGroup(store, state, groupId, user, tg) {
    if (!user || user.is_bot || !hasTgId(user.id)) return false;
    var id = String(user.id);
    var m = state.members[id];
    if (m && (!m.left || m.opted_out)) return false;
    if (m) {
      store.appendEvent({ group_id: groupId, type: 'member_update', actor_id: id, payload: { id: id, left: false } });
      m.left = false;
      return true;
    }
    var match = Ledger.linkCandidates(state, user);
    if (match.ids.length === 1) return linkPlaceholder(store, state, groupId, match.ids[0], user, match.how, tg);
    joinMember(store, state, groupId, user);
    if (match.ids.length > 1 && tg) askWhichPlaceholder(store, state, groupId, user, match.ids, tg);
    return true;
  }

  function joinMember(store, state, groupId, user) {
    var id = String(user.id);
    store.appendEvent({
      group_id: groupId,
      type: 'member_join',
      actor_id: id,
      payload: { id: id, name: displayNameFromTg(user), username: user.username || '' }
    });
    state.members[id] = { id: id, name: displayNameFromTg(user), username: user.username || '', left: false, is_offline: false, in_chat: false, rules: [] };
    state.memberOrder.push(id);
  }

  // From now on the placeholder is this account: its shares, payments and balance are theirs.
  // A match on name alone is said in the group with a button to undo it.
  function linkPlaceholder(store, state, groupId, placeholderId, user, how, tg) {
    var id = String(user.id);
    var ph = state.members[placeholderId];
    var oldName = ph ? ph.name : placeholderId;
    var name = displayNameFromTg(user);
    var ev = store.appendEvent({
      group_id: groupId,
      type: 'member_link',
      actor_id: id,
      payload: { from: placeholderId, to: id, name: name, username: user.username || '' }
    });
    var merged = { id: id, name: name, username: user.username || '', left: false, is_offline: false, in_chat: false, rules: (ph && ph.rules) || [] };
    if (ph) {
      Object.keys(ph).forEach(function (k) { if (!(k in merged)) merged[k] = ph[k]; });
      delete state.members[placeholderId];
    }
    state.members[id] = merged;
    var at = state.memberOrder.indexOf(placeholderId);
    if (at === -1) state.memberOrder.push(id);
    else state.memberOrder[at] = id;
    if (how === 'name' && tg && tg.token && ev && ev.event_id) {
      Telegram.sendMessage(tg.token, groupId, '🔗 ' + name + ' is the "' + oldName + '" already in the splits, so ' + oldName + "'s shares are theirs now.",
        { reply_markup: { inline_keyboard: [[{ text: 'Not the same person', callback_data: 'unlink:' + ev.event_id }]] } }, tg.http);
    }
    return true;
  }

  // Two or more placeholders carry this person's name: they're in as themselves, and the group
  // says which (if any) they are.
  function askWhichPlaceholder(store, state, groupId, user, ids, tg) {
    var name = displayNameFromTg(user);
    var rows = ids.slice(0, 4).map(function (pid) {
      return [{ text: 'Yes, ' + state.members[pid].name + ' (' + (state.memberOrder.indexOf(pid) + 1) + ')', callback_data: 'lnk:' + memberRef(state, pid) + ':' + user.id }];
    });
    rows.push([{ text: 'No, someone new', callback_data: 'noop' }]);
    Telegram.sendMessage(tg.token, groupId, 'Is ' + name + ' one of the people already in the splits under this name?', { reply_markup: { inline_keyboard: rows } }, tg.http);
  }

  function hasTgId(v) {
    return v !== undefined && v !== null && /^-?\d+$/.test(String(v));
  }

  // The adder and every admin, the moment the bot arrives: all Telegram lets a bot see.
  // Nothing is added when Telegram says the bot isn't in the group (any more).
  function addVisiblePeople(store, groupId, adder, token, http) {
    var admins = fetchAdmins(store, groupId, token, http);
    if (!admins) return false;
    store.cache.put('adm_' + groupId, '1', 21600);
    var st = Ledger.reduceGroup(store.listEvents(groupId), groupId);
    var added = false;
    [adder].concat(admins).forEach(function (u) {
      if (ensureInGroup(store, st, groupId, u, { token: token, http: http })) added = true;
    });
    if (added) store.rebuildTabs();
    return added;
  }

  // Admins' accounts, or null if Telegram won't say. Also remembers how many other bots
  // are admins, for unseenCount.
  function fetchAdmins(store, groupId, token, http) {
    var res = Telegram.apiCall(token, 'getChatAdministrators', { chat_id: groupId }, http);
    if (!res || !res.ok || !Array.isArray(res.result)) return null;
    var myId = String(token || '').split(':')[0];
    var users = res.result.map(function (cm) { return cm && cm.user; }).filter(Boolean);
    var otherBots = users.filter(function (u) { return u.is_bot && String(u.id) !== myId; }).length;
    store.cache.put('bots_' + groupId, String(otherBots), 21600);
    return users.filter(function (u) { return !u.is_bot; });
  }

  // Whether every message in this group reaches the bot: it does when the bot is an admin
  // there, or when Group Privacy is off in @BotFather.
  function seesAllMessages(store, state, token, http) {
    return botIsAdmin(store, state, token, http) || privacyOff(store, token, http);
  }

  // Known from "bot added / promoted" updates; groups from before 4.3.0 ask Telegram once.
  function botIsAdmin(store, state, token, http) {
    if (typeof state.settings.bot_admin === 'boolean') return state.settings.bot_admin;
    var res = Telegram.getChatMember(token, state.group_id, String(token || '').split(':')[0], http);
    var status = res && res.ok && res.result && res.result.status;
    if (!status) return false;
    state.settings.bot_admin = status === 'administrator';
    store.appendEvent({ group_id: state.group_id, type: 'group_settings', actor_id: 'bot', payload: { bot_admin: state.settings.bot_admin } });
    return state.settings.bot_admin;
  }

  function privacyOff(store, token, http) {
    var cached = store.cache.get('reads_all');
    if (cached) return cached === '1';
    var me = Telegram.apiCall(token, 'getMe', {}, http);
    var on = Boolean(me && me.ok && me.result && me.result.can_read_all_group_messages);
    store.cache.put('reads_all', on ? '1' : '0', 1800);
    return on;
  }

  // People in the chat the bot hasn't seen yet. The count Telegram gives includes bots.
  function unseenCount(store, state, chatId, token, http) {
    var res = Telegram.apiCall(token, 'getChatMemberCount', { chat_id: chatId }, http);
    if (!res || !res.ok || typeof res.result !== 'number') return 0;
    var known = state.memberOrder.filter(function (id) {
      var m = state.members[id];
      return !m.left && ((!m.is_offline && hasTgId(id)) || m.in_chat);
    }).length;
    if (!store.cache.get('bots_' + chatId)) fetchAdmins(store, chatId, token, http);
    var otherBots = Number(store.cache.get('bots_' + chatId)) || 0;
    var outside = Number(state.settings.outside_count) || 0;
    return Math.max(0, res.result - 1 - otherBots - known - outside);
  }

  function tagLine(n) {
    var who = n === 1 ? 'the 1 other person here' : 'the other ' + n + ' people here';
    return "Telegram doesn't show bots who's in a group, so reply to this message and tag " + who +
      ' (type @ and pick each name). That puts them in the splits, with nothing for them to do.';
  }

  function notSeenHint(store, state, chatId, token, http) {
    return "If they're in this chat, tag them once: " + botTag(store.props) + ' add @their name (type @ and pick them).';
  }

  // Remembers a bot message whose replies may name people (plain names as well as tags), and
  // what to do once they're in: hold = the token of an expense waiting for them.
  function rememberAsk(store, chatId, res, hold) {
    var mid = res && res.result && res.result.message_id;
    if (mid) store.cache.put('ask_' + chatId + '_' + mid, JSON.stringify({ hold: hold || '' }), 21600);
  }

  function sendWelcome(store, state, chatId, token, http) {
    var wel = welcomeMessage(store, state, chatId, token, http);
    var res = Telegram.sendMessage(token, chatId, wel.text, wel.extra, http);
    rememberAsk(store, chatId, res, '');
    return res;
  }

  // A deep link from a group opened by someone the bot hasn't seen there: ask Telegram.
  function joinFromTelegram(store, groupId, user, token, http) {
    if (lockOn(store.props) && !isApproved(store, groupId)) return false;
    var res = Telegram.getChatMember(token, groupId, user.id, http);
    var status = res && res.ok && res.result && res.result.status;
    var inChat = status === 'creator' || status === 'administrator' || status === 'member' ||
      (status === 'restricted' && res.result.is_member);
    if (!inChat) return false;
    var st = Ledger.reduceGroup(store.listEvents(groupId), groupId);
    if (ensureInGroup(store, st, groupId, user, { token: token, http: http })) store.rebuildTabs();
    return true;
  }

  function inGroupNames(state) {
    return state.memberOrder.filter(function (id) { return !state.members[id].left; })
      .map(function (id) { return state.members[id].name; });
  }

  // People tagged in a message, picked from Telegram's @ list: with their account
  // ("text_mention", for people without a username) or as @username. Bots are skipped
  // (every bot's username ends in "bot").
  function taggedPeople(msg, botUser) {
    var text = msg.text || msg.caption || '';
    var ents = msg.entities || msg.caption_entities || [];
    var me = String(botUser || '').replace(/^@/, '').toLowerCase();
    var out = [];
    ents.forEach(function (e) {
      if (!e || typeof e.offset !== 'number') return;
      var piece = text.substr(e.offset, e.length);
      if (e.type === 'text_mention' && e.user) {
        if (!e.user.is_bot) out.push({ user: e.user, text: piece });
      } else if (e.type === 'mention') {
        var u = piece.replace(/^@/, '');
        if (!u || u.toLowerCase() === me || /bot$/i.test(u)) return;
        out.push({ username: u, text: piece });
      }
    });
    return out;
  }

  function sameUsername(m, u) {
    return String(m.username || '').replace(/^@/, '').toLowerCase() === String(u).toLowerCase();
  }

  // Tagged people are in the splits at once: an account as itself, an @username as a
  // placeholder that becomes them the first time they show up. Returns true if anyone was added.
  function addTagged(store, state, groupId, tagged, actorId, tg) {
    var added = false;
    tagged.forEach(function (t) {
      if (t.user) {
        if (ensureInGroup(store, state, groupId, t.user, tg)) added = true;
        return;
      }
      var have = state.memberOrder.filter(function (id) { return sameUsername(state.members[id], t.username); })[0];
      if (have) {
        if (state.members[have].left) {
          store.appendEvent({ group_id: groupId, type: 'member_update', actor_id: actorId, payload: { id: have, left: false } });
          state.members[have].left = false;
          added = true;
        }
        return;
      }
      var pid = 'tg_' + t.username.toLowerCase();
      store.appendEvent({ group_id: groupId, type: 'member_join', actor_id: actorId, payload: { id: pid, name: t.username, username: t.username, is_offline: true, in_chat: true } });
      state.members[pid] = { id: pid, name: t.username, username: t.username, left: false, is_offline: true, in_chat: true, rules: [] };
      state.memberOrder.push(pid);
      added = true;
    });
    return added;
  }

  var NOT_NAMES = { me: 1, myself: 1, us: 1, everyone: 1, all: 1, them: 1 };
  // Words that make a reply a sentence rather than a list of names.
  var NOT_NAME_WORDS = /^(?:ok|okay|k|thanks|thank|thx|ty|you|yes|yeah|yep|no|nope|np|done|sure|cool|nice|great|good|awesome|perfect|fine|alright|noted|got|lol|haha|hmm|wow|hi|hello|hey|the|a|an|for|from|with|to|of|in|on|at|by|is|are|was|were|only|just|price|paid|pay|split|cost|total|expense|kitty|upi|money|cash|bill|site|it|this|that|my|our|their)$/i;

  // "Rahul, Priya and Amit", "Rahul Sharma" or "Rahul Priya Amit" → names; null when it reads
  // like a sentence. A run of 3+ words is several names only if each starts with a capital.
  function splitNames(text) {
    var chunks = String(text || '').split(/\s*(?:[,;&+\n]|\band\b)\s*/i)
      .map(function (c) { return c.trim().replace(/[.!]+$/, ''); }).filter(Boolean);
    var out = [];
    for (var i = 0; i < chunks.length; i++) {
      var words = chunks[i].split(/\s+/);
      if (words.some(function (w) { return NOT_NAME_WORDS.test(w); })) return null;
      var parts = [chunks[i]];
      if (words.length >= 3) {
        if (!words.every(function (w) { return /^[^a-z\d]/.test(w); })) return null;
        parts = words;
      }
      for (var j = 0; j < parts.length; j++) {
        if (!/^[^\d@\/#:][^\d@#:]{0,29}$/.test(parts[j]) || !/[A-Za-z\u00C0-\u1FFF\u3040-\u9FFF]/.test(parts[j])) return null;
        if (!NOT_NAMES[parts[j].toLowerCase()]) out.push(parts[j]);
      }
    }
    return out.length ? out : null;
  }

  // People named in plain words. inChat: they're in this Telegram chat (they count as in the
  // group, and become their account when it shows up). Names already in the splits are skipped.
  function addNamed(store, state, groupId, names, actorId, inChat) {
    var added = [];
    names.forEach(function (name) {
      var low = name.toLowerCase();
      var have = state.memberOrder.some(function (id) {
        var m = state.members[id];
        var full = String(m.name || '').toLowerCase();
        return !m.left && (full === low || full.split(/\s+/)[0] === low || sameUsername(m, low));
      });
      if (have) return;
      // Someone removed earlier under this name comes back as the same person (as in the app),
      // not as a second "Gigi" beside the old one.
      var back = Ledger.removedByName(state, name);
      if (back) {
        store.appendEvent({ group_id: groupId, type: 'member_update', actor_id: actorId, payload: { id: back, left: false } });
        state.members[back].left = false;
        state.members[back].opted_out = false;
        added.push(state.members[back].name);
        return;
      }
      var oid = 'off_' + low.replace(/[^a-z0-9]+/g, '_') + '_' + Math.random().toString(36).slice(2, 5);
      var payload = { id: oid, name: name, is_offline: true };
      if (inChat) payload.in_chat = true;
      store.appendEvent({ group_id: groupId, type: 'member_join', actor_id: actorId, payload: payload });
      state.members[oid] = { id: oid, name: name, username: '', left: false, is_offline: true, in_chat: Boolean(inChat), rules: [] };
      state.memberOrder.push(oid);
      added.push(name);
    });
    return added;
  }

  function rosterText(store, state, chatId, token, http) {
    var names = inGroupNames(state);
    var unseen = unseenCount(store, state, chatId, token, http);
    if (!unseen) return "✅ Everyone's in the splits: " + listNames(names) + '. Nothing for them to do.';
    return '✅ In the splits: ' + listNames(names) + '.\n' +
      (unseen === 1 ? '1 more person here isn\'t in yet' : unseen + ' more people here aren\'t in yet') +
      ': reply to this message and tag them (type @ and pick each name).';
  }

  // A message that only tags people (or, replying to the bot's question, only names them):
  // they're in, and an expense that was waiting for them is saved. False if it says more.
  function handleTagReply(store, state, msg, tagged, botUser, chatId, actorId, token, http, grew) {
    var rest = Parser.stripBotMention(msg.text || '', botUser);
    tagged.forEach(function (t) { rest = rest.split(t.text).join(' '); });
    rest = rest.replace(/^\s*\/?add\b/i, ' ');
    var ask = null;
    var rt = msg.reply_to_message;
    if (rt && rt.from && rt.from.is_bot && rt.message_id) {
      var raw = store.cache.get('ask_' + chatId + '_' + rt.message_id);
      if (raw) ask = JSON.parse(raw);
    }
    var bare = rest.replace(/\b(?:and|also|plus|too)\b/gi, ' ').replace(/[\s,;&+.!]+/g, '');
    if (bare) {
      // Plain names count only as the answer to "who else was in this?". Under the welcome a
      // list of names gets a pointer to tagging; anything else is read as usual.
      var names = ask ? splitNames(rest) : null;
      if (!names) return false;
      if (!ask.hold) {
        if (!tagged.length && names.length < 2) return false;
        if (grew) store.rebuildTabs();
        var hint = 'Tag ' + (tagged.length ? listNames(names) + ' too' : 'them') + ' so I know exactly who they are: type @ and pick each name from the list.';
        if (tagged.length) hint = rosterText(store, Ledger.reduceGroup(store.listEvents(chatId), chatId), chatId, token, http) + '\n' + hint;
        rememberAsk(store, chatId, Telegram.sendMessage(token, chatId, hint, {}, http), '');
        return true;
      }
      if (addNamed(store, state, chatId, names, actorId, true).length) grew = true;
    } else if (!tagged.length) {
      return false;
    }
    if (grew) store.rebuildTabs();
    if (ask && ask.hold) {
      store.cache.remove('ask_' + chatId + '_' + rt.message_id);
      if (resumeHeld(store, ask.hold, http)) return true;
    }
    var fresh = Ledger.reduceGroup(store.listEvents(chatId), chatId);
    rememberAsk(store, chatId, Telegram.sendMessage(token, chatId, rosterText(store, fresh, chatId, token, http), {}, http), '');
    return true;
  }

  var WELCOME_INTRO = "Hi! I keep this group's money straight.";

  function welcomeMessage(store, state, chatId, token, http) {
    var names = inGroupNames(state);
    var unseen = unseenCount(store, state, chatId, token, http);
    var lines = [WELCOME_INTRO];
    if (names.length) lines.push((unseen ? 'In the splits so far: ' : "Everyone's in the splits: ") + listNames(names) + '.');
    if (unseen) lines.push(tagLine(unseen));
    lines.push('Add an expense like: ' + botTag(store.props) + ' dinner 2400 I paid');
    return { text: lines.join('\n'), extra: {} };
  }

  // Button data is capped at 64 bytes by Telegram, so long ids (offline members
  // like "off_grandma_x1z") are sent as their position in the member list.
  function memberRef(state, id) {
    var sid = String(id);
    if (/^\d{1,15}$/.test(sid)) return sid;
    var idx = state.memberOrder.indexOf(sid);
    return idx === -1 ? sid : 'm' + idx;
  }

  function refToId(state, ref) {
    var m = /^m(\d+)$/.exec(String(ref));
    if (m && state.memberOrder[Number(m[1])]) return state.memberOrder[Number(m[1])];
    return String(ref);
  }

  function transferData(kind, state, p) {
    return kind + ':' + memberRef(state, p.from) + ':' + memberRef(state, p.to) + ':' + p.amount;
  }

  function miniAppUrl(props, groupId, extraHash) {
    var webUrl = props.get('MINIAPP_URL');
    var apiUrl = props.get('WEBAPP_URL');
    if (!webUrl) return '';
    var u = webUrl + (webUrl.indexOf('?') === -1 ? '?' : '&') + 'group=' + encodeURIComponent(groupId);
    if (apiUrl) u += '&api=' + encodeURIComponent(apiUrl);
    if (extraHash) u += '#' + extraHash;
    return u;
  }

  // The Mini App only learns who is using it from a web_app button, and Telegram allows
  // those in private chats only. So a group gets a link into the private chat with the
  // bot ("/start <payload>"), and the bot answers there with the web_app button.
  // "start" payloads may be 64 characters, "startapp" ones 512.
  function appStartPayload(groupId, extraHash, maxLen) {
    var base = 'g' + String(groupId).replace(/^-/, 'n');
    var m = /^(edit|bill)=(.+)$/.exec(extraHash || '');
    var p = m ? base + '_' + m[1].charAt(0) + '_' + m[2] : extraHash === 'report' ? base + '_r' : base;
    return p.length <= (maxLen || 64) && /^[A-Za-z0-9_-]+$/.test(p) ? p : base;
  }

  function parseAppStartPayload(payload) {
    var m = /^g(n?)(\d+)(?:_(r)|_(e|b)_([A-Za-z0-9_-]+))?$/.exec(String(payload || ''));
    if (!m) return null;
    var hash = m[3] ? 'report' : m[4] ? (m[4] === 'e' ? 'edit=' : 'bill=') + m[5] : '';
    return { groupId: (m[1] ? '-' : '') + m[2], hash: hash };
  }

  // With the bot's Main Mini App switched on in @BotFather (MAIN_APP_ON), a t.me "startapp"
  // link opens the app right inside the group, signed, with the payload as start_param.
  function appButton(props, chatId, groupId, text, extraHash) {
    if (!props.get('MINIAPP_URL')) return null;
    if (/^\d+$/.test(String(chatId))) {
      return { text: text, web_app: { url: miniAppUrl(props, groupId, extraHash) } };
    }
    var bot = String(props.get('BOT_USERNAME') || '').replace(/^@/, '');
    if (!bot) return null;
    var inGroup = props.get('MAIN_APP_ON') === '1';
    return { text: text, url: 'https://t.me/' + bot + '?' + (inGroup ? 'startapp' : 'start') + '=' + appStartPayload(groupId, extraHash, inGroup ? 512 : 64) };
  }

  // ---- "📊 Open SplitBot", pinned at the top of the group
  // The app should be one tap away without scrolling up to an old expense. Telegram shows
  // no bot menu button in groups, so a pinned message carries the button. Pinning needs the
  // bot to be an admin; if it isn't, the message asks people to pin it themselves, and the
  // bot pins it as soon as it is made an admin.
  var OPEN_PIN_TEXT = '📊 Tap Open for balances, expenses and settle-up.\n' +
    '📲 In the app, tap "Add to home screen" to add expenses even with no internet.';
  var OPEN_PIN_HINT = '\n📌 Long-press this message and tap Pin so Open stays at the top of the chat ' +
    '(or make me an admin and I\'ll pin it).';

  function openPinMarkup(props, chatId) {
    var btn = appButton(props, chatId, chatId, '📊 Open SplitBot');
    return btn ? { inline_keyboard: [[btn]] } : null;
  }

  // Asks first, so a bot that isn't an admin never makes a failing call (and the group gets the hint).
  function canPin(token, chatId, http) {
    var botId = Number(String(token || '').split(':')[0]);
    if (!botId) return false;
    var res = Telegram.apiCall(token, 'getChatMember', { chat_id: chatId, user_id: botId }, http);
    var m = res && res.ok && res.result;
    return Boolean(m && (m.status === 'creator' || (m.status === 'administrator' && m.can_pin_messages !== false)));
  }

  function pinMessage(token, chatId, messageId, http) {
    if (!canPin(token, chatId, http)) return false;
    var res = Telegram.apiCall(token, 'pinChatMessage', { chat_id: chatId, message_id: Number(messageId), disable_notification: true }, http);
    return Boolean(res && res.ok);
  }

  function postOpenPin(store, chatId, token, http) {
    var markup = /^\d+$/.test(String(chatId)) ? null : openPinMarkup(store.props, chatId);
    if (!markup) return false;
    var key = 'OPEN_PIN_' + chatId;
    var prev = String(store.props.get(key) || '').split(':')[0];
    var sent = Telegram.sendMessage(token, chatId, OPEN_PIN_TEXT, { reply_markup: markup, disable_notification: true }, http);
    var mid = sent && sent.ok && sent.result && sent.result.message_id;
    if (!mid) return false;
    var pinned = pinMessage(token, chatId, mid, http);
    if (pinned && /^\d+$/.test(prev) && prev !== String(mid)) {
      Telegram.apiCall(token, 'unpinChatMessage', { chat_id: chatId, message_id: Number(prev) }, http);
    }
    if (!pinned) Telegram.editMessageText(token, chatId, mid, OPEN_PIN_TEXT + OPEN_PIN_HINT, { reply_markup: markup }, http);
    store.props.set(key, mid + (pinned ? '' : ':unpinned'));
    return true;
  }

  // Groups that started before this existed get the pinned button once, after their next expense.
  function ensureOpenPin(store, chatId, token, http) {
    if (/^\d+$/.test(String(chatId)) || store.props.get('OPEN_PIN_' + chatId)) return;
    postOpenPin(store, chatId, token, http);
  }

  // Made an admin after asking people to pin it: pin it now and drop the request.
  function pinOpenNow(store, chatId, token, http) {
    var key = 'OPEN_PIN_' + chatId;
    var m = /^(\d+):unpinned$/.exec(String(store.props.get(key) || ''));
    if (!m || !pinMessage(token, chatId, m[1], http)) return false;
    store.props.set(key, m[1]);
    var markup = openPinMarkup(store.props, chatId);
    if (markup) Telegram.editMessageText(token, chatId, Number(m[1]), OPEN_PIN_TEXT, { reply_markup: markup }, http);
    return true;
  }

  // Notices within half an hour when the organiser switches on the Main Mini App in @BotFather.
  function refreshMainApp(store, token, http) {
    if (!token || store.props.get('MAIN_APP_ON') === '1' || store.cache.get('main_app_chk')) return;
    store.cache.put('main_app_chk', '1', 1800);
    var me = Telegram.apiCall(token, 'getMe', {}, http);
    if (me && me.ok && me.result && me.result.has_main_web_app) store.props.set('MAIN_APP_ON', '1');
  }

  // Groups this person has joined, for the private-chat app buttons.
  function groupsOfMember(store, actorId) {
    var byGroup = {};
    store.listEvents().forEach(function (ev) {
      if (String(ev.group_id) === String(actorId)) return;
      (byGroup[ev.group_id] = byGroup[ev.group_id] || []).push(ev);
    });
    return Object.keys(byGroup).map(function (gid) {
      var st = Ledger.reduceGroup(byGroup[gid], gid);
      return st.members[String(actorId)] ? { id: gid, title: st.settings.title || 'your group' } : null;
    }).filter(Boolean);
  }

  // ---- Group approval. Once the owner's Telegram username is saved in Connect, a group can
  // only use the bot (its Sheet and AI keys) after the owner taps Allow in a private chat.

  var WAITING_TEXT = "👋 Hi! I need my owner's OK before I can work in this group. I've asked them, and I'll post here as soon as they decide.";

  function ownerUsername(props) {
    return String(props.get('OWNER_USERNAME') || '').replace(/^@/, '').toLowerCase();
  }

  function lockOn(props) {
    return Boolean(ownerUsername(props) || props.get('OWNER_ID'));
  }

  // The username is only used to learn the owner's id; after that the id decides, so a
  // stranger who later takes a username the owner gave up gets nothing.
  function isOwner(props, user) {
    if (!user || user.is_bot) return false;
    var oid = String(props.get('OWNER_ID') || '');
    if (oid) return String(user.id) === oid;
    var uname = ownerUsername(props);
    if (!uname || String(user.username || '').toLowerCase() !== uname) return false;
    props.set('OWNER_ID', String(user.id));
    return true;
  }

  function readJsonProp(props, key, fallback) {
    try {
      var v = props.get(key);
      return v ? JSON.parse(v) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  // Every chat that already has entries when the lock first runs stays allowed.
  function approvedGroups(store) {
    var list = readJsonProp(store.props, 'APPROVED_GROUPS', null);
    if (!list) {
      list = store.listGroupIds().map(String);
      store.props.set('APPROVED_GROUPS', JSON.stringify(list));
    }
    return list;
  }

  function isApproved(store, chatId) {
    return approvedGroups(store).indexOf(String(chatId)) !== -1;
  }

  function setApproved(store, chatId, on) {
    var list = approvedGroups(store).filter(function (g) { return g !== String(chatId); });
    if (on) list.push(String(chatId));
    store.props.set('APPROVED_GROUPS', JSON.stringify(list));
  }

  function groupRequests(props) {
    return readJsonProp(props, 'GROUP_REQUESTS', {});
  }

  // Keeps the newest 20, so a flood of strangers adding the bot can't overflow the property.
  function saveGroupRequests(props, reqs) {
    var ids = Object.keys(reqs).sort(function (a, b) { return (reqs[a].at || 0) - (reqs[b].at || 0); });
    while (ids.length > 20) delete reqs[ids.shift()];
    props.set('GROUP_REQUESTS', JSON.stringify(reqs));
  }

  function requestText(req) {
    return '🔔 Someone wants to use your bot in a new group\n\n' +
      'Group: ' + (req.title || 'Untitled group') + '\n' +
      'Added by: ' + (req.by || 'someone') + (req.by_username ? ' (@' + req.by_username + ')' : '') + '\n\n' +
      'If you allow it, its expenses are saved in your Sheet, and its voice notes, bill photos and AI replies use your AI keys.';
  }

  // Sends the Allow / Decline message; it fails until the owner has tapped Start in a private chat.
  function sendRequestToOwner(store, gid, req, token, http) {
    var oid = store.props.get('OWNER_ID');
    if (!oid) return false;
    var res = Telegram.apiCall(token, 'sendMessage', {
      chat_id: oid,
      text: requestText(req),
      reply_markup: { inline_keyboard: [[
        { text: '✅ Allow', callback_data: 'gok:' + gid },
        { text: '❌ Decline', callback_data: 'gno:' + gid }
      ]] }
    }, http);
    if (!res || !res.ok) return false;
    req.msg_id = res.result && res.result.message_id;
    return true;
  }

  var DECLINED_TEXT = "Sorry, my owner didn't allow this group, so I'm leaving. 👋";

  function askOwner(store, chat, from, token, http) {
    var gid = String(chat.id);
    // Re-adding the bot right after a Decline leaves again without bothering the owner.
    if (store.cache.get('declined_' + gid)) {
      Telegram.sendMessage(token, gid, DECLINED_TEXT, {}, http);
      Telegram.apiCall(token, 'leaveChat', { chat_id: gid }, http);
      return;
    }
    var reqs = groupRequests(store.props);
    var req = { title: chat.title || '', by: from ? displayNameFromTg(from) : 'someone', by_username: (from && from.username) || '', by_id: from && !from.is_bot ? from.id : '', at: Date.now() };
    req.asked = sendRequestToOwner(store, gid, req, token, http);
    reqs[gid] = req;
    saveGroupRequests(store.props, reqs);
    store.cache.put('wait_' + gid, '1', 600);
    Telegram.sendMessage(token, gid, WAITING_TEXT, {}, http);
  }

  // Requests made before the owner had a private chat with the bot are sent once they do.
  function deliverPendingRequests(store, token, http) {
    var reqs = groupRequests(store.props);
    var changed = false;
    Object.keys(reqs).forEach(function (gid) {
      if (reqs[gid].asked) return;
      reqs[gid].asked = sendRequestToOwner(store, gid, reqs[gid], token, http);
      changed = changed || reqs[gid].asked;
    });
    if (changed) saveGroupRequests(store.props, reqs);
  }

  // Closes an open request and updates the owner's Allow / Decline message to say what happened.
  function closeRequest(store, gid, note, token, http) {
    var reqs = groupRequests(store.props);
    var req = reqs[gid];
    if (!req) return null;
    delete reqs[gid];
    saveGroupRequests(store.props, reqs);
    if (note && req.msg_id && store.props.get('OWNER_ID')) {
      Telegram.editMessageText(token, store.props.get('OWNER_ID'), req.msg_id, note, {}, http);
    }
    return req;
  }

  function quoted(title) {
    return title ? '"' + title + '"' : 'that group';
  }

  function allowGroup(store, gid, title, token, http, adder) {
    setApproved(store, gid, true);
    if (title) store.appendEvent({ group_id: gid, type: 'group_settings', actor_id: 'bot', payload: { title: title } });
    addVisiblePeople(store, gid, adder, token, http);
    return sendWelcome(store, Ledger.reduceGroup(store.listEvents(gid), gid), gid, token, http);
  }

  function handleApprovalTap(store, cq, token, http) {
    var data = String(cq.data || '');
    var allow = data.indexOf('gok:') === 0;
    var gid = data.slice(4);
    var msg = cq.message || {};
    if (!isOwner(store.props, cq.from)) {
      Telegram.answerCallback(token, cq.id, 'Only the bot owner can decide this.', true, http);
      return;
    }
    var req = closeRequest(store, gid, '', token, http);
    var title = req ? req.title : '';
    var note;
    if (!req) {
      Telegram.answerCallback(token, cq.id, isApproved(store, gid) ? 'Already allowed ✓' : 'This request is already closed.', false, http);
      if (msg.message_id) Telegram.apiCall(token, 'editMessageReplyMarkup', { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } }, http);
      return;
    }
    if (allow) {
      var adder = req.by_id ? { id: req.by_id, first_name: req.by, username: req.by_username } : null;
      var sent = allowGroup(store, gid, title, token, http, adder);
      note = sent && sent.ok
        ? '✅ Allowed ' + quoted(title) + '. I said hi there, so they can start adding expenses.'
        : '✅ Allowed ' + quoted(title) + ", but I'm no longer in that group. If they add me again, I'll work there straight away.";
      Telegram.answerCallback(token, cq.id, 'Allowed ✓', false, http);
    } else {
      setApproved(store, gid, false);
      store.cache.put('declined_' + gid, '1', 21600);
      Telegram.sendMessage(token, gid, DECLINED_TEXT, {}, http);
      Telegram.apiCall(token, 'leaveChat', { chat_id: gid }, http);
      note = '❌ Declined ' + quoted(title) + '. I left that group, and nothing from it was saved.';
      Telegram.answerCallback(token, cq.id, 'Declined', false, http);
    }
    if (msg.message_id) Telegram.editMessageText(token, msg.chat.id, msg.message_id, note, {}, http);
  }

  // The owner using the bot in a group counts as allowing it.
  function ownerAllows(store, chat, token, http) {
    var gid = String(chat.id);
    if (isApproved(store, gid)) return;
    setApproved(store, gid, true);
    closeRequest(store, gid, '✅ Allowed ' + quoted(chat.title) + ' (you used me there).', token, http);
    addVisiblePeople(store, gid, null, token, http);
  }

  // Decides whether a message may go on to be saved or read by AI. Replies itself when not.
  function chatAllowed(store, msg, botUser, token, http) {
    var chat = msg.chat;
    var gid = String(chat.id);
    if (isOwner(store.props, msg.from)) {
      if (chat.type === 'private') deliverPendingRequests(store, token, http);
      else ownerAllows(store, chat, token, http);
      return true;
    }
    if (isApproved(store, gid)) return true;
    if (chat.type === 'private') {
      var inAllowedGroup = groupsOfMember(store, String(msg.from.id)).some(function (g) { return isApproved(store, g.id); });
      if (inAllowedGroup) return true;
      Telegram.sendMessage(token, gid, "Hi! I split a group's expenses. Add me to your Telegram group: my owner approves each new group, and then everyone there can use me.", {}, http);
      return false;
    }
    if (!shouldBotHandleGroupMsg(msg, botUser, { settings: {} })) return false;
    var req = groupRequests(store.props)[gid];
    if (!req) {
      askOwner(store, chat, msg.from, token, http);
    } else if (!store.cache.get('wait_' + gid)) {
      store.cache.put('wait_' + gid, '1', 600);
      Telegram.sendMessage(token, gid, "⏳ Still waiting for my owner's OK for this group.", {}, http);
    }
    return false;
  }

  function payUrlForTransfer(props, state, p) {
    var base = props.get('PAY_PAGE_URL');
    if (!base) return '';
    var receiver = state.members[p.to];
    var payer = state.members[p.from];
    return ImportExport.buildPayPageUrl(base, {
      to: receiver ? receiver.name : p.to,
      from: payer ? payer.name : p.from,
      pa: receiver ? receiver.upi_id : '',
      am: p.amount,
      tn: state.settings.title || 'Group split'
    });
  }

  function paymentRowButtons(props, state, p) {
    var row = [];
    var pUrl = payUrlForTransfer(props, state, p);
    // Name both people so rows in a multi-payment plan can be told apart.
    var payText = '💸 ' + firstName(memberName(state, p.from)) + ' pays';
    if (pUrl) {
      row.push({ text: payText, url: pUrl });
    } else {
      row.push({ text: payText, callback_data: transferData('payinfo', state, p) });
    }
    row.push({ text: 'Why?', callback_data: transferData('why', state, p) });
    row.push({ text: '👍 ' + firstName(memberName(state, p.to)) + ' got it', callback_data: transferData('gotit', state, p) });
    return row;
  }

  function expenseButtons(props, groupId, eventId) {
    // With the Main Mini App on, Edit opens the app on this expense in one tap.
    var edit = props.get('MAIN_APP_ON') === '1' && appButton(props, groupId, groupId, 'Edit', 'edit=' + eventId);
    var row = [
      { text: 'Undo', callback_data: 'undo:' + eventId },
      edit || { text: 'Edit', callback_data: 'edit:' + eventId }
    ];
    var open = appButton(props, groupId, groupId, '📊 Open');
    if (open) row.push(open);
    return [row];
  }

  function checkBudgetAlerts(store, state, newAmountPaise, chatId, token, http) {
    var budget = state.settings.budget_paise || 0;
    if (!budget) return;
    var spent = Ledger.totalSpentPaise(state) + newAmountPaise;
    var cur = state.settings.base_currency || 'INR';
    if (spent >= budget && !state.settings.budget_alert_100_sent) {
      store.appendEvent({ group_id: state.group_id, type: 'group_settings', actor_id: 'bot', payload: { budget_alert_100_sent: true } });
      Telegram.sendMessage(token, chatId, '🚨 Trip budget reached! Spent ' + Money.formatPaise(spent, cur) + ' of ' + Money.formatPaise(budget, cur) + '.', {}, http);
    } else if (spent >= budget * 0.8 && !state.settings.budget_alert_80_sent) {
      store.appendEvent({ group_id: state.group_id, type: 'group_settings', actor_id: 'bot', payload: { budget_alert_80_sent: true } });
      Telegram.sendMessage(token, chatId, '⚠️ Heads up: 80% of trip budget used (' + Money.formatPaise(spent, cur) + ' of ' + Money.formatPaise(budget, cur) + ').', {}, http);
    }
  }

  function commitExpense(store, state, actorId, parsed, chatId, token, http) {
    var cur = state.settings.base_currency || 'INR';
    // A new expense after "settle up" means the trip goes on: turn nightly summaries back on.
    if (state.settings.trip_closed) {
      store.appendEvent({ group_id: state.group_id, type: 'group_settings', actor_id: actorId, payload: { trip_closed: false } });
    }
    var ev = store.appendEvent({
      group_id: state.group_id,
      type: 'expense',
      actor_id: actorId,
      payload: {
        desc: parsed.desc,
        category: parsed.category || 'general',
        amount_paise: parsed.amount_paise,
        orig_amount_paise: parsed.orig_amount_paise || parsed.amount_paise,
        orig_currency: parsed.orig_currency || cur,
        fx_rate: parsed.fx_rate || 1,
        payer_id: parsed.from_kitty ? '' : parsed.payer_id,
        shares: parsed.shares,
        split_mode: parsed.split_mode || 'equal',
        trip_day: state.settings.trip_day || 1,
        from_kitty: Boolean(parsed.from_kitty),
        source: parsed.source || 'text'
      }
    });

    var fresh = Ledger.reduceGroup(store.listEvents(state.group_id), state.group_id);
    var summary = Simplify.describeExpense(fresh.expensesById[ev.event_id], function (id) { return memberName(fresh, id); }, cur);
    var ruleNote = '';
    if (parsed.excluded_by_rule && parsed.excluded_by_rule.length) {
      ruleNote = '\n(Rule applied: skipped ' + parsed.excluded_by_rule.map(function (x) {
        return memberName(fresh, x.id) + ' [' + x.rule + ']';
      }).join(', ') + ')';
    }
    var keyboard = expenseButtons(store.props, state.group_id, ev.event_id);
    if (parsed.missing_note) ruleNote += '\n' + parsed.missing_note;
    Telegram.sendMessage(token, chatId, '✅ ' + summary + ruleNote, {
      reply_markup: { inline_keyboard: keyboard }
    }, http);
    checkBudgetAlerts(store, state, parsed.amount_paise, chatId, token, http);
    ensureOpenPin(store, chatId, token, http);
    store.rebuildTabs();
    return ev;
  }

  function commitPayment(store, state, actorId, parsed, chatId, token, http) {
    var cur = state.settings.base_currency || 'INR';
    var ev = store.appendEvent({
      group_id: state.group_id,
      type: 'payment',
      actor_id: actorId,
      payload: {
        from_id: parsed.from_id,
        to_id: parsed.to_id,
        amount_paise: parsed.amount_paise,
        status: 'confirmed',
        confirmed_by: String(actorId),
        method: parsed.method || 'chat'
      }
    });
    var text = '💸 Recorded: ' + memberName(state, parsed.from_id) + ' paid ' +
      memberName(state, parsed.to_id) + ' ' + Money.formatPaise(parsed.amount_paise, cur) + '.';
    Telegram.sendMessage(token, chatId, text, {
      reply_markup: { inline_keyboard: [[{ text: 'Undo', callback_data: 'undo:' + ev.event_id }]] }
    }, http);
    store.rebuildTabs();
    return ev;
  }

  // Built from the settle plan itself, so "You owe" always matches the payments asked for.
  function formatMemberBalanceReply(props, state, memberId) {
    var cur = state.settings.base_currency || 'INR';
    var me = String(memberId);
    var plan = Simplify.settlePlan(state);
    var myPays = plan.filter(function (p) { return p.from === me; });
    var owedToMe = plan.filter(function (p) { return p.to === me; });
    if (!myPays.length && !owedToMe.length) return { text: "You're all settled up! (₹0)", keyboard: [] };

    var sum = function (list) { return list.reduce(function (acc, p) { return acc + p.amount; }, 0); };
    var net = sum(owedToMe) - sum(myPays);
    var lines = [net < 0 ? 'You owe ' + Money.formatRupees(-net, cur) + ' overall.'
      : net > 0 ? 'You get back ' + Money.formatRupees(net, cur) + ' overall.'
        : 'Overall you are even.'];
    var buttons = [];
    myPays.forEach(function (p) {
      lines.push('Pay ' + memberName(state, p.to) + ' ' + Money.formatRupees(p.amount, cur) + '.');
      var pUrl = payUrlForTransfer(props, state, p);
      var row = [];
      if (pUrl) row.push({ text: 'Pay ' + memberName(state, p.to) + ' with UPI', url: pUrl });
      row.push({ text: 'Why?', callback_data: transferData('why', state, p) });
      buttons.push(row);
    });
    owedToMe.forEach(function (p) {
      lines.push('• ' + memberName(state, p.from) + ' owes you ' + Money.formatRupees(p.amount, cur));
      buttons.push([
        { text: 'Why?', callback_data: transferData('why', state, p) },
        { text: '👍 Got it from ' + memberName(state, p.from), callback_data: transferData('gotit', state, p) }
      ]);
    });
    return { text: lines.join('\n'), keyboard: buttons };
  }

  function handleQuery(props, state, actorId, parsedQuery, chatId, token, http) {
    var cur = state.settings.base_currency || 'INR';
    if (parsedQuery.query === 'my_balance') {
      var reply = formatMemberBalanceReply(props, state, actorId);
      var fullView = appButton(props, chatId, state.group_id, '📊 Open full view');
      if (fullView) reply.keyboard.push([fullView]);
      return Telegram.sendMessage(token, chatId, reply.text, reply.keyboard.length ? { reply_markup: { inline_keyboard: reply.keyboard } } : {}, http);
    }

    if (parsedQuery.query === 'group_balances') {
      var plan = Simplify.settlePlan(state);
      if (!plan.length) return Telegram.sendMessage(token, chatId, '✅ Everyone is settled up!', {}, http);
      var modeLabel = state.settings.simplify === false ? 'Direct debts' : 'Simplified payments';
      var lines = ['📊 ' + modeLabel + ' (' + plan.length + '):'];
      var kb = [];
      plan.forEach(function (p) {
        lines.push('• ' + memberName(state, p.from) + ' → ' + memberName(state, p.to) + '  ' + Money.formatRupees(p.amount, cur));
        kb.push(paymentRowButtons(props, state, p));
      });
      return Telegram.sendMessage(token, chatId, lines.join('\n'), { reply_markup: { inline_keyboard: kb } }, http);
    }

    if (parsedQuery.query === 'total_spent') {
      var spent = Ledger.totalSpentPaise(state);
      return Telegram.sendMessage(token, chatId, 'Total spent so far: ' + Money.formatPaise(spent, cur), {}, http);
    }

    if (parsedQuery.query === 'spend_category') {
      var topic = String(parsedQuery.topic || '').toLowerCase();
      var sum = 0;
      var count = 0;
      Ledger.activeExpenses(state).forEach(function (e) {
        if (e.category === topic || e.desc.toLowerCase().indexOf(topic) !== -1) {
          sum += e.amount_paise;
          count += 1;
        }
      });
      return Telegram.sendMessage(token, chatId, 'Spent on "' + parsedQuery.topic + '": ' + Money.formatPaise(sum, cur) + ' (' + count + ' expenses)', {}, http);
    }

    if (parsedQuery.query === 'top_spender') {
      var rep = ImportExport.buildSummaryReport(state);
      if (!rep.top_spender) return Telegram.sendMessage(token, chatId, 'No expenses logged yet.', {}, http);
      return Telegram.sendMessage(token, chatId, 'Top spender: ' + rep.top_spender.name + ' (' + Money.formatPaise(rep.top_spender.amount_paise, cur) + ')', {}, http);
    }
  }

  // People in the chat who aren't in the splits would be silently left out of "everyone"; say so.
  function missingMembersNote(store, state, chatId, token, http) {
    var missing = unseenCount(store, state, chatId, token, http);
    if (!missing) return '';
    var fix = store.props.get('MAIN_APP_ON') === '1' ? 'tap Edit to add them' : 'tap Undo and send it again';
    var who = missing === 1 ? '1 person here isn\'t' : missing + ' people here aren\'t';
    return 'ℹ️ ' + who + ' in the splits yet, so this leaves them out. Tag them once (' + botTag(store.props) + ' add @their name), then ' + fix + '.';
  }

  // The message being read right now, when an "everyone" expense in it can wait for people to be
  // tagged and then be read again. Callbacks and follow-up replies leave it empty.
  var holdable = null;

  // An "everyone" expense while some people here aren't in the splits: nothing is saved yet. The
  // reply that tags them puts them in and saves it split among everyone.
  function askToTag(store, state, joined, unseen, chatId, token, http) {
    var tok = Math.random().toString(36).slice(2, 9);
    store.cache.put('hold_' + tok, JSON.stringify(holdable), 21600);
    var lines = [];
    if (unseen) {
      lines.push('⏸ Not saved yet: ' + (unseen === 1 ? '1 person here isn\'t' : unseen + ' people here aren\'t') + " in the splits, and Telegram doesn't show bots who's in a group.");
      lines.push('Reply to this message and tag ' + (unseen === 1 ? 'them' : 'them all') + ' (type @ and pick each name). I\'ll split it among everyone, with nothing for them to do.');
    } else {
      lines.push("⏸ Not saved yet: you're the only one in the splits so far.");
      lines.push('Reply to this message and tag the people to split it with (type @ and pick each name).');
    }
    var extra = {};
    if (joined > 1) {
      extra.reply_markup = { inline_keyboard: [[{ text: 'Split among just the ' + joined + ' of us', callback_data: 'evok:' + tok }]] };
    }
    rememberAsk(store, chatId, Telegram.sendMessage(token, chatId, lines.join('\n'), extra, http), tok);
  }

  // Reads a held message again, now that the people it was waiting for are in.
  function resumeHeld(store, tok, http) {
    var raw = tok && store.cache.get('hold_' + tok);
    if (!raw) return false;
    store.cache.remove('hold_' + tok);
    var held = JSON.parse(raw);
    held.everyone_ok = true;
    handleUpdate({ message: held }, store, http);
    return true;
  }

  function savePendingDraft(store, kind, payload) {
    var tok = Math.random().toString(36).slice(2, 9);
    store.cache.put('pend_' + tok, JSON.stringify({ kind: kind, payload: payload }), 1800);
    return tok;
  }

  var CATEGORY_EMOJI = { stay: '🏨', food: '🍽', drinks: '🍻', travel: '🚕', bills: '🧾' };
  function categoryEmoji(outcome) { return CATEGORY_EMOJI[outcome.category] || '🧾'; }

  function listNames(names) {
    return names.length <= 1 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  }

  // "paid by Riya, split by Riya and Charan" without amounts, for a price not known yet.
  function splitWords(state, outcome) {
    var ids = Object.keys(outcome.weights || outcome.shares || {}).filter(function (id) { return (outcome.weights || outcome.shares)[id] > 0; });
    var names = ids.map(function (id) { return memberName(state, id); });
    var payer = outcome.from_kitty ? 'the group fund' : memberName(state, outcome.payer_id);
    return 'paid by ' + payer + ', ' + (ids.length === 1 ? 'for ' + names[0] : 'split by ' + listNames(names));
  }

  // A price the AI found online ("🔎 …") or only knows as typical: one tap saves it, or the
  // real amount replaces it.
  function priceCard(store, state, actorId, outcome, chatId, token, http) {
    var cur = state.settings.base_currency || 'INR';
    var tok = savePendingDraft(store, 'ai_confirm', { groupId: state.group_id, actorId: actorId, parsed: outcome });
    var shown = Money.formatPaise(outcome.orig_amount_paise || outcome.amount_paise, outcome.orig_currency || cur);
    var head = outcome.typical
      ? categoryEmoji(outcome) + " I couldn't check the price online just now. A typical price is about " + shown + '.'
      : '🔎 ' + (outcome.source_note || 'I looked up the price: about ' + shown + '.');
    var descText = Simplify.describeExpense(outcome, function (id) { return memberName(state, id); }, cur);
    Telegram.sendMessage(token, chatId, head + '\n\nSave it like this?\n' + descText, {
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Save', callback_data: 'aiconf:' + tok + ':yes' },
          { text: '✏️ Other amount', callback_data: 'amtask:' + tok },
          { text: '❌ Cancel', callback_data: 'aiconf:' + tok + ':no' }
        ]]
      }
    }, http);
  }

  // "How much was the Marriott, 1 night?" Telegram opens a reply box for the person who asked;
  // their reply (or a message that is only an amount) completes the entry.
  function askAmount(store, state, actorId, draft, chatId, token, http) {
    var base = state.settings.base_currency || 'INR';
    var cur = draft.orig_currency || base;
    var tok = savePendingDraft(store, 'amount', { groupId: state.group_id, actorId: actorId, parsed: draft });
    var what = String(draft.desc || 'it');
    var text = categoryEmoji(draft) + ' How much was ' + (what === 'Expense' ? 'it' : 'the ' + what) + '? Reply with the amount' +
      (cur !== base ? ' in ' + cur + ' (or add the currency, like ' + Money.formatPaise(1200000, base) + ')' : '') + '.\n' +
      "I'll save it " + splitWords(state, draft) + '.';
    var extra = {
      reply_markup: { force_reply: true, selective: true, input_field_placeholder: 'Amount, like 4500 ' + cur }
    };
    if (draft.source_msg_id) extra.reply_parameters = { message_id: draft.source_msg_id, allow_sending_without_reply: true };
    var res = Telegram.sendMessage(token, chatId, text, extra, http);
    var mid = res && res.result && res.result.message_id;
    if (mid) store.cache.put('amtmsg_' + chatId + '_' + mid, tok, 1800);
    store.cache.put('amtlast_' + chatId + '_' + actorId, tok, 900);
  }

  // The reply to "How much was it?", or a bare amount sent soon after by the same person.
  function completeAmount(store, state, actorId, msg, clean, chatId, token, http) {
    var replyTo = msg.reply_to_message && msg.reply_to_message.from && msg.reply_to_message.from.is_bot ? msg.reply_to_message.message_id : null;
    var tok = replyTo ? store.cache.get('amtmsg_' + chatId + '_' + replyTo) : null;
    var amt = Parser.readAmount(clean);
    if (!tok && amt) tok = store.cache.get('amtlast_' + chatId + '_' + actorId);
    if (!tok) return false;
    var rawPend = store.cache.get('pend_' + tok);
    if (!rawPend) {
      if (!replyTo) return false;
      Telegram.sendMessage(token, chatId, 'That question has expired. Send it again with the amount, like: ' + botTag(store.props) + ' hotel 9000', {}, http);
      return true;
    }
    if (!amt) {
      Telegram.sendMessage(token, chatId, 'Send just the amount, like 4500 or 4500 LKR.', {}, http);
      return true;
    }
    var pend = JSON.parse(rawPend).payload;
    var d = pend.parsed;
    var base = state.settings.base_currency || 'INR';
    var cur = amt.currency || d.orig_currency || base;
    var fx = cur === base ? 1 : Money.getFxRate(cur, base);
    var basePaise = cur === base ? amt.amount_paise : Money.convertPaise(amt.amount_paise, fx);
    var outcome = Object.assign({}, d, {
      kind: 'expense',
      amount_paise: basePaise,
      orig_amount_paise: amt.amount_paise,
      orig_currency: cur,
      fx_rate: fx,
      shares: Money.splitByWeights(basePaise, d.weights || d.shares),
      estimated: false,
      typical: false,
      source_note: ''
    });
    delete outcome.weights;
    store.cache.remove('pend_' + tok);
    store.cache.remove('amtlast_' + chatId + '_' + pend.actorId);
    commitExpense(store, state, pend.actorId, outcome, chatId, token, http);
    return true;
  }

  function handleParsedOutcome(store, state, actorId, outcome, chatId, token, http) {
    if (!outcome) return false;
    if (outcome.status === 'error') {
      Telegram.sendMessage(token, chatId, '⚠️ ' + outcome.message, {}, http);
      return true;
    }
    if (outcome.kind === 'query') {
      handleQuery(store.props, state, actorId, outcome, chatId, token, http);
      return true;
    }
    if (outcome.status === 'disambiguate') {
      var tok = savePendingDraft(store, 'disambiguate', {
        actorId: actorId,
        groupId: state.group_id,
        role: outcome.role,
        query: outcome.query,
        draft: outcome.draft
      });
      var btns = outcome.candidates.slice(0, 4).map(function (c) {
        return { text: c.name, callback_data: 'disamb:' + tok + ':' + c.id };
      });
      btns.push({ text: 'New person', callback_data: 'newmem:' + tok });
      Telegram.sendMessage(token, chatId, 'Which "' + outcome.query + '" did you mean?', {
        reply_markup: { inline_keyboard: [btns] }
      }, http);
      return true;
    }
    if (outcome.status === 'unknown_member') {
      var uTok = savePendingDraft(store, 'disambiguate', {
        actorId: actorId,
        groupId: state.group_id,
        role: outcome.role,
        query: outcome.query,
        draft: outcome.draft
      });
      Telegram.sendMessage(token, chatId, 'I don\'t see "' + outcome.query + '" in this group yet.', {
        reply_markup: {
          inline_keyboard: [[
            { text: 'Add "' + outcome.query + '"', callback_data: 'newmem:' + uTok },
            { text: 'Cancel', callback_data: 'cancel:' + uTok }
          ]]
        }
      }, http);
      return true;
    }

    if (outcome.kind === 'payment') {
      commitPayment(store, state, actorId, outcome, chatId, token, http);
      return true;
    }

    if (outcome.kind === 'answer') {
      var footer = outcome.web ? '\n\n🔎 From a web search just now.'
        : outcome.from_memory ? "\n\n(From memory: I couldn't check online just now.)" : '';
      Telegram.sendMessage(token, chatId, outcome.text + footer, {}, http);
      return true;
    }

    if (outcome.kind === 'needs_amount') {
      askAmount(store, state, actorId, outcome, chatId, token, http);
      return true;
    }

    if (outcome.kind === 'expense') {
      if (outcome.split_all) {
        var joined = Object.keys(outcome.shares || {}).length;
        var unseenNow = unseenCount(store, state, chatId, token, http);
        if (holdable && !holdable.everyone_ok && (unseenNow > 0 || joined <= 1)) {
          askToTag(store, state, joined, unseenNow, chatId, token, http);
          return true;
        }
        if (joined <= 1) {
          Telegram.sendMessage(token, chatId,
            "You're the only one in the splits so far, so there's nobody to split with. Tag the others once (" +
            botTag(store.props) + ' add @their name, picking each from the @ list), then send it again.', {}, http);
          return true;
        }
        outcome.missing_note = missingMembersNote(store, state, chatId, token, http);
      }
      var limit = state.settings.confirm_over_paise || 500000;
      // A price the AI looked up or guessed is never saved without a tap.
      if (outcome.ai_generated && outcome.estimated) {
        priceCard(store, state, actorId, outcome, chatId, token, http);
        return true;
      }
      if (outcome.ai_generated && outcome.amount_paise > limit) {
        var cTok = savePendingDraft(store, 'ai_confirm', { groupId: state.group_id, actorId: actorId, parsed: outcome });
        var cur = state.settings.base_currency || 'INR';
        var descText = Simplify.describeExpense(outcome, function (id) { return memberName(state, id); }, cur);
        Telegram.sendMessage(token, chatId, '🤔 Is this right?\n' + descText, {
          reply_markup: {
            inline_keyboard: [[
              { text: '✅ Save', callback_data: 'aiconf:' + cTok + ':yes' },
              { text: '❌ Cancel', callback_data: 'aiconf:' + cTok + ':no' }
            ]]
          }
        }, http);
        return true;
      }
      commitExpense(store, state, actorId, outcome, chatId, token, http);
      return true;
    }
    return false;
  }

  function helpMarkup(props, chatId) {
    var open = appButton(props, chatId, chatId, '📊 Open SplitBot');
    return open && !/^\d+$/.test(String(chatId)) ? { reply_markup: { inline_keyboard: [[open]] } } : {};
  }

  function handleCommand(store, state, actorId, cleanText, chatId, token, http, rawMsg) {
    var low = cleanText.toLowerCase().trim();
    var cur = state.settings.base_currency || 'INR';

    if (/^\/?(start|hello|hi)\b/.test(low)) {
      if (rawMsg.chat.type === 'private') {
        var target = parseAppStartPayload((cleanText.match(/^\/?start\s+(\S+)/i) || [])[1]);
        var myGroups = groupsOfMember(store, actorId);
        if (target) {
          myGroups = myGroups.filter(function (g) { return g.id === target.groupId; });
          if (!myGroups.length && joinFromTelegram(store, target.groupId, rawMsg.from, token, http)) {
            myGroups = groupsOfMember(store, actorId).filter(function (g) { return g.id === target.groupId; });
          }
          if (!myGroups.length) {
            Telegram.sendMessage(token, chatId, "I can't find you in that group. Open it from a button inside the group, or mention me there once, then try again.", {}, http);
            return true;
          }
        }
        var appRows = myGroups.slice(0, 8).map(function (g) {
          return [appButton(store.props, chatId, g.id, '📊 ' + g.title, target ? target.hash : '')];
        }).filter(function (row) { return row[0]; });
        var cg = Ledger.crossGroupTotals(store.listEvents());
        var my = cg[String(actorId)];
        var msg = target ? 'Tap below to open ' + myGroups[0].title + '.'
          : my ? 'Hi ' + displayNameFromTg(rawMsg.from) + '! Across all your groups, your net balance is ' + Money.formatPaise(my.net_paise, cur) + '.'
            : 'Hi ' + displayNameFromTg(rawMsg.from) + '! Add me to a Telegram group to start splitting, and I can send you private reminders here.';
        if (!target && lockOn(store.props) && isOwner(store.props, rawMsg.from)) {
          msg = "🔐 You're my owner. When someone adds me to a new group, I'll ask you here before it can use me or your AI keys.\n\n" + msg;
        }
        Telegram.sendMessage(token, chatId, msg, appRows.length ? { reply_markup: { inline_keyboard: appRows } } : {}, http);
      } else {
        sendWelcome(store, state, chatId, token, http);
      }
      return true;
    }

    if (/^\/?help\b/.test(low)) {
      var tag = botTag(store.props);
      Telegram.sendMessage(token, chatId, [
        'Add an expense (mention me first):',
        '• ' + tag + ' dinner 2400 I paid',
        '• ' + tag + ' cab 600 Riya paid, split with Amit',
        '• ' + tag + ' hotel 9000 I paid, everyone except Amit',
        '• ' + tag + ' drinks 3000, Rahul 2 shares Priya 1 share',
        '• ' + tag + ' snacks 500, put on Charan only',
        'Money back: ' + tag + ' Amit paid me 500',
        'Check: /balances  |  /me  |  ' + tag + ' total spent',
        'Fix: /undo  |  Settle: /settle  |  Simplify: ' + tag + ' simplify off',
        'Put people in: ' + tag + ' add @Riya @Amit (type @ and pick them)',
        'Friend without Telegram: ' + tag + ' add Mom',
        'Group fund (money everyone puts in first): ' + tag + ' fund 2000 each, then ' + tag + ' dinner 1200 from fund',
        'Your UPI for pay links: ' + tag + ' upi yourid@okbank',
        'Open the app: /open (puts the Open button at the top of the chat)'
      ].concat(helpAiLines(store.props, tag)).join('\n'), helpMarkup(store.props, chatId), http);
      return true;
    }

    if (/^\/?(open|app)$/.test(low) && rawMsg.chat.type !== 'private') {
      if (!postOpenPin(store, chatId, token, http)) {
        Telegram.sendMessage(token, chatId, "The app isn't set up yet. In the Google Sheet, click Split → Check Bot Status.", {}, http);
      }
      return true;
    }

    if (/^\/?undo$/.test(low)) {
      undoLastEntry(store, state, actorId, chatId, token, http);
      return true;
    }

    // @splitbot add Mom, Dad (and any @tags, which were added already)
    var addMatch = cleanText.match(/^\/?add\s+(.+)$/i);
    var addNames = addMatch && splitNames(addMatch[1].replace(/@[A-Za-z0-9_]+/g, ' '));
    if (addNames) {
      var newOnes = addNamed(store, state, state.group_id, addNames, actorId, false);
      store.rebuildTabs();
      var after = Ledger.reduceGroup(store.listEvents(state.group_id), state.group_id);
      var addReply = rosterText(store, after, chatId, token, http);
      if (newOnes.length) addReply += '\n' + listNames(newOnes) + (newOnes.length === 1 ? ' is' : ' are') + " in as named. If they're in this chat, I'll match them up when they write; if not on Telegram, I'll make WhatsApp messages for them when settling.";
      rememberAsk(store, chatId, Telegram.sendMessage(token, chatId, addReply, {}, http), '');
      return true;
    }

    // @splitbot upi <id>
    var upiMatch = cleanText.match(/^\/?upi\s+([^\s]+@[^\s]+)$/i);
    if (upiMatch) {
      store.appendEvent({
        group_id: state.group_id,
        type: 'member_update',
        actor_id: actorId,
        payload: { id: String(actorId), upi_id: upiMatch[1].trim() }
      });
      Telegram.sendMessage(token, chatId, '✅ Saved your UPI ID: ' + upiMatch[1].trim(), {}, http);
      store.rebuildTabs();
      return true;
    }

    // simplify on/off
    var simpMatch = low.match(/^\/?simplify\s+(on|off)$/);
    if (simpMatch) {
      var on = simpMatch[1] === 'on';
      store.appendEvent({ group_id: state.group_id, type: 'group_settings', actor_id: actorId, payload: { simplify: on } });
      Telegram.sendMessage(token, chatId, 'Debt simplification is now ' + (on ? 'ON' : 'OFF (showing direct debts)') + '.', {}, http);
      return true;
    }

    // summary on/off
    var sumMatch = low.match(/^\/?(?:nightly\s+)?summary\s+(on|off)$/);
    if (sumMatch) {
      var sOn = sumMatch[1] === 'on';
      store.appendEvent({ group_id: state.group_id, type: 'group_settings', actor_id: actorId, payload: { nightly_summary: sOn } });
      Telegram.sendMessage(token, chatId, 'Nightly summary is now ' + (sOn ? 'ON' : 'OFF') + '.', {}, http);
      return true;
    }

    // voice all / reply
    var vMatch = low.match(/^\/?voice\s+(all|reply)$/);
    if (vMatch) {
      var allOn = vMatch[1] === 'all';
      store.appendEvent({ group_id: state.group_id, type: 'group_settings', actor_id: actorId, payload: { hear_all_voice: allOn } });
      Telegram.sendMessage(token, chatId, allOn ? '🎙️ Bot will process all voice notes in this group (requires BotFather Group Privacy OFF).' : '🎙️ Voice notes work when replying to the bot.', {}, http);
      return true;
    }

    // budget / trip start
    var budMatch = cleanText.match(/^\/?(?:trip\s+start\s+)?budget\s+(\d[\d,]*)$/i);
    if (budMatch) {
      var bPaise = Money.parseAmount(budMatch[1]);
      store.appendEvent({
        group_id: state.group_id,
        type: 'group_settings',
        actor_id: actorId,
        payload: { trip_mode: true, budget_paise: bPaise, budget_alert_80_sent: false, budget_alert_100_sent: false }
      });
      Telegram.sendMessage(token, chatId, '✈️ Trip mode ON. Budget set to ' + Money.formatPaise(bPaise, cur) + ' (alert at 80%).', {}, http);
      return true;
    }

    // trip day N
    var dayMatch = low.match(/^\/?(?:trip\s+)?day\s+(\d+)$/);
    if (dayMatch) {
      var dayNum = parseInt(dayMatch[1], 10);
      store.appendEvent({ group_id: state.group_id, type: 'group_settings', actor_id: actorId, payload: { trip_mode: true, trip_day: dayNum } });
      Telegram.sendMessage(token, chatId, '📅 Trip day set to Day ' + dayNum + '.', {}, http);
      return true;
    }

    // days Priya 2-5
    var memDaysMatch = cleanText.match(/^\/?days\s+([A-Za-z@][A-Za-z0-9_.\s]{0,20}?)\s+(\d+)\s*-\s*(\d+)$/i);
    if (memDaysMatch) {
      var mList = Ledger.namedMembers(state);
      var rDay = Parser.resolveName(memDaysMatch[1], mList, actorId);
      if (rDay.status !== 'exact') {
        Telegram.sendMessage(token, chatId, 'Could not find member "' + memDaysMatch[1] + '".', {}, http);
        return true;
      }
      var dFrom = parseInt(memDaysMatch[2], 10), dTo = parseInt(memDaysMatch[3], 10);
      store.appendEvent({
        group_id: state.group_id,
        type: 'member_update',
        actor_id: actorId,
        payload: { id: rDay.member.id, active_days: [dFrom, dTo] }
      });
      Telegram.sendMessage(token, chatId, '📅 ' + rDay.member.name + ' active on trip days ' + dFrom + '–' + dTo + '.', {}, http);
      return true;
    }

    // rule Amit no drinks  |  rule Amit clear
    var ruleMatch = cleanText.match(/^\/?rule\s+([A-Za-z@][A-Za-z0-9_.]{0,20})\s+(.+)$/i);
    if (ruleMatch) {
      var rList = Ledger.namedMembers(state);
      var rm = Parser.resolveName(ruleMatch[1], rList, actorId);
      if (rm.status !== 'exact') {
        Telegram.sendMessage(token, chatId, 'Could not find member "' + ruleMatch[1] + '".', {}, http);
        return true;
      }
      var ruleBody = ruleMatch[2].trim().toLowerCase();
      if (ruleBody === 'clear' || ruleBody === 'none') {
        store.appendEvent({ group_id: state.group_id, type: 'member_update', actor_id: actorId, payload: { id: rm.member.id, rules: [] } });
        Telegram.sendMessage(token, chatId, '🧹 Cleared standing rules for ' + rm.member.name + '.', {}, http);
      } else {
        store.appendEvent({ group_id: state.group_id, type: 'member_update', actor_id: actorId, payload: { id: rm.member.id, add_rule: ruleBody } });
        Telegram.sendMessage(token, chatId, '📝 Standing rule added: ' + rm.member.name + ' → "' + ruleBody + '".', {}, http);
      }
      return true;
    }

    // "kitty add 2000 [from Rahul]", "kitty 2000 each", "put 500 in the kitty" | "kitty" for status
    var kittyAdd = cleanText.match(/^\/?(?:kitty|fund|group fund)\s+(?:add\s+)?(\d[\d,]*(?:\.\d{1,2})?)(\s+each)?(?:\s+(?:from|by)\s+(.+?))?\.?$/i) ||
      cleanText.match(/^(?:add|put|added)\s+(\d[\d,]*(?:\.\d{1,2})?)(\s+each)?\s+(?:to|in|into)\s+(?:the\s+)?(?:kitty|group fund|fund)(?:\s+(?:from|by)\s+(.+?))?\.?$/i);
    if (kittyAdd) {
      var kAmt = Money.parseAmount(kittyAdd[1]);
      var kMemIds = [String(actorId)];
      if (kittyAdd[2]) {
        kMemIds = Ledger.activeMembersForDay(state).map(function (m) { return String(m.id); });
      } else if (kittyAdd[3]) {
        var kr = Parser.resolveName(kittyAdd[3], Ledger.namedMembers(state), actorId);
        if (kr.status !== 'exact') {
          Telegram.sendMessage(token, chatId, 'I don\'t see "' + kittyAdd[3] + '" in this group yet. ' + notSeenHint(store, state, chatId, token, http) + ' For a friend without Telegram, write ' + botTag(store.props) + ' add ' + kittyAdd[3] + '.', {}, http);
          return true;
        }
        kMemIds = [String(kr.member.id)];
      }
      var holderId = state.settings.kitty_holder_id || String(actorId);
      kMemIds.forEach(function (mid) {
        store.appendEvent({
          group_id: state.group_id,
          type: 'kitty_add',
          actor_id: actorId,
          payload: { member_id: mid, amount_paise: kAmt, holder_id: holderId }
        });
      });
      var who = kMemIds.length > 1 ? 'each of ' + kMemIds.length + ' people' : memberName(state, kMemIds[0]);
      Telegram.sendMessage(token, chatId, '💰 Added ' + Money.formatPaise(kAmt, cur) + ' from ' + who + ' to the group fund, held by ' + memberName(state, holderId) + '. Pay from it with: ' + botTag(store.props) + ' dinner 1200 from fund', {}, http);
      store.rebuildTabs();
      return true;
    }
    if (/^\/?(?:kitty|fund|group fund)$/i.test(low)) {
      Telegram.sendMessage(token, chatId, '💰 Group fund: collected ' + Money.formatPaise(state.kitty.total_in_paise, cur) +
        ', spent ' + Money.formatPaise(state.kitty.total_spent_paise, cur) +
        ', left ' + Money.formatPaise(state.kitty.balance_paise, cur) + '.', {}, http);
      return true;
    }

    // recurring
    if (/^\/?recurring\s+list$/i.test(low)) {
      var rIds = Object.keys(state.recurringById).filter(function (id) { return state.recurringById[id].active; });
      if (!rIds.length) return Telegram.sendMessage(token, chatId, 'No active recurring expenses.', {}, http);
      var rLines = rIds.map(function (id) {
        var r = state.recurringById[id];
        return '• ' + r.desc + ' ' + Money.formatPaise(r.amount_paise, cur) + ' (' + r.interval + ') [id: ' + id + ']';
      });
      Telegram.sendMessage(token, chatId, '🔁 Recurring expenses:\n' + rLines.join('\n'), {}, http);
      return true;
    }
    var recStop = cleanText.match(/^\/?recurring\s+(?:stop|pause|delete)\s+(\S+)$/i);
    if (recStop) {
      var rid = recStop[1];
      if (!state.recurringById[rid]) return Telegram.sendMessage(token, chatId, 'Recurring ID not found.', {}, http);
      store.appendEvent({ group_id: state.group_id, type: 'recurring_set', actor_id: actorId, payload: Object.assign({}, state.recurringById[rid], { active: false }) });
      Telegram.sendMessage(token, chatId, '⏸️ Stopped recurring expense ' + rid + '.', {}, http);
      return true;
    }
    var recAdd = cleanText.match(/^\/?recurring\s+(.+)$/i);
    if (recAdd) {
      var interval = /\bdaily\b/i.test(recAdd[1]) ? 'daily' : (/\bweekly\b/i.test(recAdd[1]) ? 'weekly' : 'monthly');
      var strippedRec = recAdd[1].replace(/\b(daily|weekly|monthly)\b/ig, '').trim();
      var parsedRec = Parser.parseMessage(strippedRec, state, actorId, '');
      if (parsedRec && parsedRec.status === 'ok' && parsedRec.kind === 'expense') {
        var newRid = Storage.makeId('rec');
        store.appendEvent({
          group_id: state.group_id,
          type: 'recurring_set',
          actor_id: actorId,
          payload: {
            recurring_id: newRid,
            desc: parsedRec.desc,
            category: parsedRec.category,
            amount_paise: parsedRec.amount_paise,
            payer_id: parsedRec.payer_id,
            shares_spec: { mode: 'exact', shares: parsedRec.shares },
            interval: interval,
            day_of_month: new Date().getUTCDate(),
            day_of_week: new Date().getUTCDay(),
            active: true
          }
        });
        Telegram.sendMessage(token, chatId, '🔁 Saved ' + interval + ' recurring expense: ' + parsedRec.desc + ' ' + Money.formatPaise(parsedRec.amount_paise, cur) + ' (id: ' + newRid + ').', {}, http);
      } else {
        Telegram.sendMessage(token, chatId, 'Try: ' + botTag(store.props) + ' recurring 1200 WiFi monthly paid me', {}, http);
      }
      return true;
    }

    // settle up
    if (/^\/?settle(\s+up)?$/.test(low)) {
      store.appendEvent({ group_id: state.group_id, type: 'group_settings', actor_id: actorId, payload: { trip_closed: true } });
      var fresh = Ledger.reduceGroup(store.listEvents(state.group_id), state.group_id);
      var total = Ledger.totalSpentPaise(fresh);
      var plan = Simplify.settlePlan(fresh);
      if (!plan.length) {
        Telegram.sendMessage(token, chatId, '✅ Trip closed. Total spent: ' + Money.formatPaise(total, cur) + '. Nothing left to settle!', {}, http);
        return true;
      }
      var sLines = [
        'Trip closed. Total spent: ' + Money.formatPaise(total, cur) + '. Only ' + plan.length + ' payment' + (plan.length === 1 ? '' : 's') + ' settle everything:'
      ];
      var sKb = [];
      var waLinks = [];
      plan.forEach(function (p) {
        var fn = memberName(fresh, p.from);
        var tn = memberName(fresh, p.to);
        sLines.push('  ' + fn + ' → ' + tn + '   ' + Money.formatRupees(p.amount, cur));
        sKb.push(paymentRowButtons(store.props, fresh, p));
        var fromMem = fresh.members[p.from];
        if (fromMem && fromMem.is_offline) {
          var toMem = fresh.members[p.to];
          var wa = ImportExport.buildWhatsAppShare(fn, tn, p.amount, toMem ? toMem.upi_id : '', fresh.settings.title, payUrlForTransfer(store.props, fresh, p));
          waLinks.push({ text: 'WhatsApp ' + fn, url: wa.waUrl });
        }
      });
      if (waLinks.length) sKb.push(waLinks.slice(0, 3));
      sLines.push('When you get paid, tap 👍 next to that payment.');
      Telegram.sendMessage(token, chatId, sLines.join('\n'), { reply_markup: { inline_keyboard: sKb } }, http);
      store.rebuildTabs();
      return true;
    }

    // report
    if (/^\/?(?:monthly\s+)?report$/i.test(low) || /^\/?summary\s+card$/i.test(low)) {
      var rep = ImportExport.buildSummaryReport(state);
      var cardBtn = appButton(store.props, chatId, state.group_id, '🎨 View Shareable Card', 'report');
      var rKb = cardBtn ? { reply_markup: { inline_keyboard: [[cardBtn]] } } : {};
      Telegram.sendMessage(token, chatId, ImportExport.formatReportText(rep, state), rKb, http);
      return true;
    }

    // friend <name> / overall (cross-group)
    var frMatch = cleanText.match(/^\/?(?:friend\s+(.+)|overall)$/i);
    if (frMatch) {
      var allCg = Ledger.crossGroupTotals(store.listEvents());
      var targetId = String(actorId);
      if (frMatch[1]) {
        var fr = Parser.resolveName(frMatch[1], Ledger.namedMembers(state), actorId);
        if (fr.status === 'exact') targetId = fr.member.id;
      }
      var person = allCg[targetId];
      if (!person || !person.groups.length) {
        Telegram.sendMessage(token, chatId, 'No cross-group balances found.', {}, http);
        return true;
      }
      var fLines = ['🌐 ' + person.name + ' across all groups: ' + Money.formatPaise(person.net_paise, cur)];
      person.groups.forEach(function (g) {
        fLines.push('• ' + g.title + ': ' + Money.formatPaise(g.net_paise, cur));
      });
      Telegram.sendMessage(token, chatId, fLines.join('\n'), {}, http);
      return true;
    }

    if (/^\/?remind$/i.test(low)) {
      var sent = sendGroupReminders(store, state, token, http);
      Telegram.sendMessage(token, chatId, '🔔 Sent ' + sent + ' reminder' + (sent === 1 ? '' : 's') + '.', {}, http);
      return true;
    }

    if (/^\/?open$/i.test(low)) {
      var openBtn = appButton(store.props, chatId, state.group_id, '📊 Open SplitBot');
      if (!openBtn) return Telegram.sendMessage(token, chatId, 'Set the Mini App URL in Split → Connect bot & AI… first.', {}, http);
      Telegram.sendMessage(token, chatId, 'Open balances, history & charts:', {
        reply_markup: { inline_keyboard: [[openBtn]] }
      }, http);
      return true;
    }

    return false;
  }

  function undoLastEntry(store, state, actorId, chatId, token, http) {
    var cur = state.settings.base_currency || 'INR';
    var mine = [];
    Ledger.activeExpenses(state).forEach(function (e) {
      if (String(e.actor_id) === String(actorId)) mine.push({ id: e.event_id, ts: e.ts || 0, label: e.desc + ' ' + Money.formatPaise(e.amount_paise, cur) });
    });
    Ledger.activePayments(state).forEach(function (pm) {
      if (pm.from_id === String(actorId) || pm.to_id === String(actorId)) mine.push({ id: pm.event_id, ts: pm.ts || 0, label: 'payment ' + memberName(state, pm.from_id) + ' → ' + memberName(state, pm.to_id) + ' ' + Money.formatPaise(pm.amount_paise, cur) });
    });
    if (!mine.length) return Telegram.sendMessage(token, chatId, 'Nothing of yours to undo.', {}, http);
    mine.sort(function (a, b) { return a.ts - b.ts; });
    var last = mine[mine.length - 1];
    store.appendEvent({ group_id: state.group_id, type: 'undo', actor_id: actorId, ref_event_id: last.id, payload: {} });
    Telegram.sendMessage(token, chatId, '↩️ Undone: ' + last.label, {
      reply_markup: { inline_keyboard: [[{ text: 'Restore', callback_data: 'restore:' + last.id }]] }
    }, http);
    store.rebuildTabs();
  }

  // Marks one button on a bot message as done so a second tap can't repeat it.
  function markButtonDone(store, msg, data, label, token, http) {
    if (!msg || !msg.message_id || !msg.reply_markup || !msg.reply_markup.inline_keyboard) return;
    var kb = msg.reply_markup.inline_keyboard.map(function (row) {
      return row.map(function (b) {
        return b.callback_data === data ? { text: label, callback_data: 'noop' } : b;
      });
    });
    Telegram.apiCall(token, 'editMessageReplyMarkup', { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: { inline_keyboard: kb } }, http);
  }

  // A second tap on a one-time button (or Telegram re-sending it) must not save twice.
  function tapKey(msg, data) {
    return 'tap_' + (msg.chat ? msg.chat.id : '') + '_' + (msg.message_id || '') + '_' + data;
  }

  function firstTap(store, msg, data) {
    var key = tapKey(msg, data);
    if (store.cache.get(key)) return false;
    store.cache.put(key, '1', 21600);
    return true;
  }

  function handleCallback(store, cq, token, http) {
    var msg = cq.message || {};
    var groupId = msg.chat ? String(msg.chat.id) : '';
    var from = cq.from || {};
    var actorId = String(from.id);
    var data = String(cq.data || '');
    var events = store.listEvents(groupId);
    var state = Ledger.reduceGroup(events, groupId);
    var cur = state.settings.base_currency || 'INR';

    // Anyone tapping a button in a group is in that group.
    if (msg.chat && msg.chat.type !== 'private' && ensureInGroup(store, state, groupId, from, { token: token, http: http })) {
      state = Ledger.reduceGroup(store.listEvents(groupId), groupId);
      store.rebuildTabs();
    }

    if (data === 'noop') {
      Telegram.answerCallback(token, cq.id, 'Already done ✓', false, http);
      return;
    }

    // The "I'm in" button on welcomes sent before 4.3.0.
    if (data === 'join') {
      Telegram.answerCallback(token, cq.id, "You're in the splits ✓", false, http);
      return;
    }

    // "Split among just the N of us": the others here aren't part of the splits; stop asking.
    if (data.indexOf('evok:') === 0) {
      var etok = data.slice(5);
      if (!store.cache.get('hold_' + etok)) {
        Telegram.answerCallback(token, cq.id, 'That one is already saved, or too old: send it again.', true, http);
        return;
      }
      var outside = unseenCount(store, state, groupId, token, http);
      if (outside) {
        store.appendEvent({ group_id: groupId, type: 'group_settings', actor_id: actorId, payload: { outside_count: (Number(state.settings.outside_count) || 0) + outside } });
      }
      Telegram.answerCallback(token, cq.id, 'Saving it ✓', false, http);
      if (msg.message_id) Telegram.apiCall(token, 'editMessageReplyMarkup', { chat_id: groupId, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } }, http);
      resumeHeld(store, etok, http);
      return;
    }

    // "Not the same person": the name match was wrong; they're two people again.
    if (data.indexOf('unlink:') === 0) {
      var linkId = data.slice(7);
      var all = store.listEvents(groupId);
      var linkEv = all.filter(function (e) { return String(e.event_id) === linkId && e.type === 'member_link'; })[0];
      var alreadyUndone = all.some(function (e) { return e.type === 'undo' && String(e.ref_event_id) === linkId; });
      if (!linkEv || alreadyUndone) {
        Telegram.answerCallback(token, cq.id, 'Already done ✓', false, http);
        return;
      }
      var lp = linkEv.payload || {};
      store.appendEvent({ group_id: groupId, type: 'undo', actor_id: actorId, ref_event_id: linkId, payload: {} });
      store.appendEvent({ group_id: groupId, type: 'member_join', actor_id: String(lp.to), payload: { id: String(lp.to), name: lp.name, username: lp.username || '' } });
      store.rebuildTabs();
      var apart = Ledger.reduceGroup(store.listEvents(groupId), groupId);
      var phName = apart.members[String(lp.from)] ? apart.members[String(lp.from)].name : 'the other one';
      Telegram.answerCallback(token, cq.id, 'OK, two different people ✓', false, http);
      if (msg.message_id) Telegram.editMessageText(token, groupId, msg.message_id, '↩️ ' + lp.name + ' and "' + phName + '" are two different people in the splits.', {}, http);
      return;
    }

    // "Yes, <name>": this person is that placeholder.
    if (data.indexOf('lnk:') === 0) {
      var lk = data.split(':');
      var phId = refToId(state, lk[1]);
      var ph = state.members[phId];
      var person = state.members[String(lk[2])];
      if (!ph || !ph.is_offline || !person) {
        Telegram.answerCallback(token, cq.id, 'Already sorted ✓', false, http);
        return;
      }
      store.appendEvent({ group_id: groupId, type: 'member_link', actor_id: actorId, payload: { from: phId, to: person.id, name: person.name, username: person.username || '' } });
      store.rebuildTabs();
      Telegram.answerCallback(token, cq.id, 'Done ✓', false, http);
      if (msg.message_id) Telegram.editMessageText(token, groupId, msg.message_id, '🔗 ' + person.name + ' is the "' + ph.name + '" in the splits.', {}, http);
      return;
    }

    if (data.indexOf('why:') === 0) {
      var wp = data.split(':');
      var text = Simplify.explainPayment({ from: refToId(state, wp[1]), to: refToId(state, wp[2]), amount: Number(wp[3]) }, state);
      Telegram.answerCallback(token, cq.id, text.length > 200 ? text.slice(0, 197) + '…' : text, true, http);
      return;
    }

    if (data.indexOf('payinfo:') === 0) {
      var pp = data.split(':');
      var recId = refToId(state, pp[2]);
      var rec = state.members[recId];
      var info = rec && rec.upi_id
        ? 'Pay ' + rec.name + ' ₹' + pp[3] + ' on UPI ID: ' + rec.upi_id
        : 'Ask ' + memberName(state, recId) + ' to save their UPI ID: ' + botTag(store.props) + ' upi name@bank';
      Telegram.answerCallback(token, cq.id, info.slice(0, 200), true, http);
      return;
    }

    if (data.indexOf('gotit:') === 0) {
      var gp = data.split(':');
      var fromId = refToId(state, gp[1]), toId = refToId(state, gp[2]), rupees = Number(gp[3]);
      if (actorId === fromId && fromId !== toId) {
        Telegram.answerCallback(token, cq.id, 'Only ' + memberName(state, toId) + ' (who gets the money) taps 👍 to confirm.', true, http);
        return;
      }
      if (!firstTap(store, msg, data)) {
        Telegram.answerCallback(token, cq.id, 'Already recorded ✓', false, http);
        return;
      }
      // An old settle list must not record an amount nobody owes any more.
      var samePair = function (p) { return String(p.from) === fromId && String(p.to) === toId; };
      var simplifyOn = state.settings.simplify !== false;
      var stillOwed = [Simplify.settlePlan(state, simplifyOn), Simplify.settlePlan(state, !simplifyOn)].some(function (plan) {
        return plan.some(function (p) { return samePair(p) && Number(p.amount) === rupees; });
      });
      if (!stillOwed) {
        store.cache.remove(tapKey(msg, data));
        var nowOwed = Simplify.settlePlan(state).filter(samePair)[0];
        Telegram.answerCallback(token, cq.id, 'Balances changed since this list was posted: ' + (nowOwed
          ? 'now ' + memberName(state, fromId) + ' owes ' + memberName(state, toId) + ' ' + Money.formatRupees(nowOwed.amount, cur) + '.'
          : memberName(state, fromId) + ' no longer owes ' + memberName(state, toId) + '.') + ' Send /settle for the latest list.', true, http);
        return;
      }
      var payEv = store.appendEvent({
        group_id: groupId,
        type: 'payment',
        actor_id: actorId,
        payload: {
          from_id: fromId,
          to_id: toId,
          amount_paise: rupees * 100,
          status: 'confirmed',
          confirmed_by: actorId,
          method: 'thumbs_up'
        }
      });
      Telegram.answerCallback(token, cq.id, 'Payment confirmed 👍', false, http);
      markButtonDone(store, msg, data, '✅ Received', token, http);
      Telegram.sendMessage(token, groupId, '👍 Confirmed: ' + memberName(state, fromId) + ' paid ' + memberName(state, toId) + ' ' + Money.formatRupees(rupees, cur), {
        reply_markup: { inline_keyboard: [[{ text: 'Undo', callback_data: 'undo:' + payEv.event_id }]] }
      }, http);
      store.rebuildTabs();
      return;
    }

    if (data.indexOf('undo:') === 0) {
      var targetId = data.slice(5);
      var undoTarget = state.expensesById[targetId] || state.paymentsById[targetId];
      if (!undoTarget) {
        Telegram.answerCallback(token, cq.id, 'That entry is no longer in this group.', false, http);
        return;
      }
      if (undoTarget.undone) {
        Telegram.answerCallback(token, cq.id, 'Already undone.', false, http);
        return;
      }
      store.appendEvent({ group_id: groupId, type: 'undo', actor_id: actorId, ref_event_id: targetId, payload: {} });
      Telegram.answerCallback(token, cq.id, 'Undone!', false, http);
      if (msg.message_id) {
        var origExp = state.expensesById[targetId];
        var origPay = state.paymentsById[targetId];
        var label = origExp ? origExp.desc + ' ' + Money.formatPaise(origExp.amount_paise, cur)
          : origPay ? 'payment ' + memberName(state, origPay.from_id) + ' → ' + memberName(state, origPay.to_id) + ' ' + Money.formatPaise(origPay.amount_paise, cur)
            : 'entry';
        Telegram.editMessageText(token, groupId, msg.message_id, '↩️ Undone: ' + label, {
          reply_markup: { inline_keyboard: [[{ text: 'Restore', callback_data: 'restore:' + targetId }]] }
        }, http);
      }
      store.rebuildTabs();
      return;
    }

    if (data.indexOf('restore:') === 0) {
      var rId = data.slice(8);
      var restoreTarget = state.expensesById[rId] || state.paymentsById[rId];
      if (restoreTarget && !restoreTarget.undone) {
        Telegram.answerCallback(token, cq.id, 'Already restored.', false, http);
        return;
      }
      store.appendEvent({ group_id: groupId, type: 'restore', actor_id: actorId, ref_event_id: rId, payload: {} });
      var afterRestore = Ledger.reduceGroup(store.listEvents(groupId), groupId);
      var restored = afterRestore.expensesById[rId];
      var restoredPay = afterRestore.paymentsById[rId];
      Telegram.answerCallback(token, cq.id, 'Restored!', false, http);
      if (msg.message_id && restored) {
        Telegram.editMessageText(token, groupId, msg.message_id,
          '✅ ' + Simplify.describeExpense(restored, function (id) { return memberName(state, id); }, cur),
          { reply_markup: { inline_keyboard: expenseButtons(store.props, groupId, rId) } }, http);
      } else if (msg.message_id && restoredPay) {
        Telegram.editMessageText(token, groupId, msg.message_id,
          '💸 ' + memberName(state, restoredPay.from_id) + ' paid ' + memberName(state, restoredPay.to_id) + ' ' + Money.formatPaise(restoredPay.amount_paise, cur) + '.',
          { reply_markup: { inline_keyboard: [[{ text: 'Undo', callback_data: 'undo:' + rId }]] } }, http);
      }
      store.rebuildTabs();
      return;
    }

    // Buttons posted before the Main Mini App was on: open the bot's private chat on this
    // expense straight from the tap, without posting another message in the group.
    if (data.indexOf('edit:') === 0) {
      var eId = data.slice(5);
      var editTarget = state.expensesById[eId];
      var botName = String(store.props.get('BOT_USERNAME') || '').replace(/^@/, '');
      if (!editTarget || editTarget.undone) {
        Telegram.answerCallback(token, cq.id, editTarget ? 'This expense was undone. Tap Restore first to edit it.' : 'That expense is no longer in this group.', true, http);
      } else if (store.props.get('MINIAPP_URL') && botName) {
        Telegram.apiCall(token, 'answerCallbackQuery', {
          callback_query_id: cq.id,
          url: 'https://t.me/' + botName + '?start=' + appStartPayload(groupId, 'edit=' + eId)
        }, http);
      } else {
        Telegram.answerCallback(token, cq.id, 'Tap Undo and send it again with the changes.', true, http);
      }
      return;
    }

    if (data.indexOf('disamb:') === 0 || data.indexOf('newmem:') === 0) {
      var parts = data.split(':');
      var tok = parts[1];
      var pendRaw = store.cache.get('pend_' + tok);
      if (!pendRaw) {
        Telegram.answerCallback(token, cq.id, 'That prompt expired. Please send again.', true, http);
        return;
      }
      store.cache.remove('pend_' + tok);
      var pend = JSON.parse(pendRaw).payload;
      var chosenId = parts[2];
      if (data.indexOf('newmem:') === 0) {
        var qName = String(pend.query || 'Friend').trim();
        chosenId = Ledger.removedByName(state, qName);
        if (chosenId) {
          store.appendEvent({ group_id: groupId, type: 'member_update', actor_id: actorId, payload: { id: chosenId, left: false } });
        } else {
          chosenId = 'off_' + qName.toLowerCase().replace(/[^a-z0-9]+/g, '_') + '_' + Math.random().toString(36).slice(2, 5);
          store.appendEvent({ group_id: groupId, type: 'member_join', actor_id: actorId, payload: { id: chosenId, name: qName, is_offline: true } });
        }
        state = Ledger.reduceGroup(store.listEvents(groupId), groupId);
      }
      var draft = pend.draft;
      if (pend.role === 'payer') draft.payer_id = chosenId;
      else if (pend.role === 'split' && draft.splitPart) {
        var re = new RegExp(pend.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        draft.splitPart = draft.splitPart.replace(re, state.members[chosenId].name);
      }
      var splitRes = Parser.parseSplitSpec(draft.splitPart || '', draft.amount_paise, state, pend.actorId, draft.payer_id);
      if (splitRes && splitRes.status === 'ok') {
        var shares = splitRes.shares || Money.splitEqual(draft.amount_paise, splitRes.ids);
        commitExpense(store, state, pend.actorId, Object.assign({}, draft, { shares: shares, split_mode: splitRes.split_mode }), groupId, token, http);
        Telegram.answerCallback(token, cq.id, 'Saved!', false, http);
        if (msg.message_id) Telegram.editMessageText(token, groupId, msg.message_id, '✔️ ' + (state.members[chosenId] ? state.members[chosenId].name : 'Done'), {}, http);
      } else {
        Telegram.answerCallback(token, cq.id, 'Could not complete split.', true, http);
      }
      return;
    }

    if (data.indexOf('amtask:') === 0) {
      var askTok = data.slice(7);
      var rawAsk = store.cache.get('pend_' + askTok);
      if (!rawAsk) return Telegram.answerCallback(token, cq.id, 'Expired.', true, http);
      store.cache.remove('pend_' + askTok);
      var askPay = JSON.parse(rawAsk).payload;
      if (msg.message_id) Telegram.editMessageText(token, groupId, msg.message_id, (msg.text ? msg.text + '\n\n' : '') + '✏️ Waiting for the real amount…', {}, http);
      Telegram.answerCallback(token, cq.id, 'Reply with the amount.', false, http);
      askAmount(store, state, askPay.actorId, Object.assign({}, askPay.parsed, { weights: askPay.parsed.shares }), groupId, token, http);
      return;
    }

    if (data.indexOf('aiconf:') === 0) {
      var ap = data.split(':');
      var rawConf = store.cache.get('pend_' + ap[1]);
      if (!rawConf) return Telegram.answerCallback(token, cq.id, 'Expired.', true, http);
      store.cache.remove('pend_' + ap[1]);
      var conf = JSON.parse(rawConf).payload;
      if (msg.message_id) Telegram.editMessageText(token, groupId, msg.message_id, ap[2] === 'yes' ? '✔️ Saving…' : '❌ Cancelled.', {}, http);
      if (ap[2] === 'yes') {
        commitExpense(store, state, conf.actorId, conf.parsed, groupId, token, http);
        Telegram.answerCallback(token, cq.id, 'Saved!', false, http);
      } else {
        Telegram.answerCallback(token, cq.id, 'Cancelled.', false, http);
      }
      return;
    }

    if (data.indexOf('cancel:') === 0) {
      store.cache.remove('pend_' + data.slice(7));
      Telegram.answerCallback(token, cq.id, 'Cancelled.', false, http);
      if (msg.message_id) Telegram.editMessageText(token, groupId, msg.message_id, '❌ Cancelled.', {}, http);
      return;
    }

    if (data.indexOf('billclaim:') === 0) {
      var bp = data.split(':');
      var billId = bp[1], itemId = bp[2];
      var claimBill = state.billsById[billId];
      if (!claimBill || claimBill.finalized_event_id) {
        Telegram.answerCallback(token, cq.id, claimBill ? 'This bill is already saved. Edit the expense in the app to change it.' : 'That bill is no longer here.', true, http);
        return;
      }
      if (!state.members[actorId]) {
        store.appendEvent({ group_id: groupId, type: 'member_join', actor_id: actorId, payload: { id: actorId, name: displayNameFromTg(from), username: from.username || '' } });
      }
      store.appendEvent({ group_id: groupId, type: 'bill_claim', actor_id: actorId, ref_event_id: billId, payload: { bill_id: billId, item_id: itemId, member_id: actorId } });
      var stAfter = Ledger.reduceGroup(store.listEvents(groupId), groupId);
      var bill = stAfter.billsById[billId];
      Telegram.answerCallback(token, cq.id, 'Updated item!', false, http);
      if (bill && msg.message_id) {
        var rendered = renderBillPrompt(store.props, stAfter, bill);
        Telegram.editMessageText(token, groupId, msg.message_id, rendered.text, { reply_markup: { inline_keyboard: rendered.keyboard } }, http);
      }
      return;
    }

    if (data.indexOf('billfin:') === 0) {
      var fbId = data.slice(8);
      var bObj = state.billsById[fbId];
      if (!bObj || bObj.finalized_event_id) return Telegram.answerCallback(token, cq.id, 'Already saved.', false, http);
      var calc = Ledger.computeBillShares(bObj);
      if (!Object.keys(calc.shares).length) return Telegram.answerCallback(token, cq.id, 'Tap at least one item first!', true, http);
      var expEv = commitExpense(store, state, bObj.payer_id, {
        desc: bObj.merchant,
        category: 'food',
        amount_paise: calc.total_paise,
        orig_amount_paise: calc.total_paise,
        orig_currency: state.settings.base_currency || 'INR',
        fx_rate: 1,
        payer_id: bObj.payer_id,
        shares: calc.shares,
        split_mode: 'items',
        source: 'photo'
      }, groupId, token, http);
      store.appendEvent({ group_id: groupId, type: 'bill_finalize', actor_id: actorId, ref_event_id: fbId, payload: { expense_event_id: expEv.event_id } });
      Telegram.answerCallback(token, cq.id, 'Bill split saved!', false, http);
    }
  }

  function renderBillPrompt(props, state, bill) {
    var cur = state.settings.base_currency || 'INR';
    var lines = ['🧾 Bill ' + Money.formatPaise(bill.total_paise, cur) + ' from ' + bill.merchant + '. Who had what?'];
    var kb = [];
    var itemsBtn = appButton(props, state.group_id, state.group_id, 'Tap your items', 'bill=' + bill.bill_id);
    if (itemsBtn) kb.push([itemsBtn]);

    for (var i = 0; i < bill.items.length; i++) {
      var it = bill.items[i];
      var claimers = it.claimed_by.map(function (id) { return memberName(state, id); });
      lines.push('• ' + it.name + ' (' + Money.formatPaise(it.amount_paise, cur) + ')' + (claimers.length ? ' — ' + claimers.join(', ') : ''));
      if (i < 8) {
        kb.push([{ text: it.name + ' · ' + Money.formatPaise(it.amount_paise, cur), callback_data: 'billclaim:' + bill.bill_id + ':' + it.id }]);
      }
    }
    kb.push([{ text: '✅ Save Bill Split', callback_data: 'billfin:' + bill.bill_id }]);
    return { text: lines.join('\n'), keyboard: kb };
  }

  function hasAiKey(cfg) {
    return Boolean(cfg.groqKey || cfg.geminiKey || cfg.claudeKey);
  }

  function aiConfig(props) {
    return {
      geminiKey: props.get('GEMINI_API_KEY'),
      geminiModel: props.get('GEMINI_MODEL'),
      groqKey: props.get('GROQ_API_KEY'),
      groqModel: props.get('GROQ_MODEL'),
      claudeKey: props.get('CLAUDE_API_KEY'),
      claudeModel: props.get('CLAUDE_MODEL')
    };
  }

  // Remembers a replacement model the AI module picked because the saved one was retired.
  function aiUnderstand(store, cfg, state, actorId, opts, http) {
    // AI takes a second or two: show "typing…" in the chat at once.
    if (opts.chatId) Telegram.apiCall(store.props.get('BOT_TOKEN'), 'sendChatAction', { chat_id: opts.chatId, action: 'typing' }, http);
    var res = AI.understand(cfg, state, actorId, opts, http);
    if (res && opts.msgId) res.source_msg_id = opts.msgId;
    if (res && res.web_error) store.props.set('LAST_WEB_ERROR', new Date().toISOString().slice(0, 16) + ' ' + String(res.web_error).slice(0, 300));
    var changed = cfg.changedModels || {};
    if (changed.geminiModel) store.props.set('GEMINI_MODEL', changed.geminiModel);
    if (changed.groqModel) store.props.set('GROQ_MODEL', changed.groqModel);
    if (res && res.status === 'error') {
      store.props.set('LAST_AI_ERROR', new Date().toISOString().slice(0, 16) + ' ' + res.message);
      if (res.busy) {
        res.message = 'The free AI is busy right now. Try again in a minute' +
          (opts.mode === 'text' ? ', or type it like: ' + botTag(store.props) + ' dinner 2400 I paid' : '.');
      }
    }
    return res;
  }

  function handleMediaOrAi(store, state, msg, actorId, chatId, token, http) {
    var cfg = aiConfig(store.props);

    if (msg.document && /\.csv$/i.test(msg.document.file_name || '')) {
      var doc = Telegram.downloadFileBase64(token, msg.document.file_id, http);
      if (!doc.ok) return Telegram.sendMessage(token, chatId, 'Could not read CSV file.', {}, http);
      var csvText = typeof Buffer !== 'undefined'
        ? Buffer.from(doc.base64, 'base64').toString('utf8')
        : Utilities.newBlob(Utilities.base64Decode(doc.base64)).getDataAsString();
      var parsedCsv = ImportExport.parseSplitwiseCsv(csvText, state, state.settings.base_currency);
      if (parsedCsv.error) return Telegram.sendMessage(token, chatId, '⚠️ ' + parsedCsv.error, {}, http);

      parsedCsv.newMembers.forEach(function (nm) {
        store.appendEvent({ group_id: state.group_id, type: 'member_join', actor_id: actorId, payload: nm });
      });
      parsedCsv.events.forEach(function (ev) {
        store.appendEvent({ group_id: state.group_id, type: ev.type, actor_id: actorId, ts: ev.ts, payload: ev.payload });
      });
      store.rebuildTabs();
      Telegram.sendMessage(token, chatId, '📥 Imported ' + parsedCsv.events.length + ' Splitwise entries' +
        (parsedCsv.newMembers.length ? ' and added ' + parsedCsv.newMembers.length + ' members.' : '.'), {}, http);
      return;
    }

    if (!hasAiKey(cfg)) {
      Telegram.sendMessage(token, chatId, 'Voice notes and bill photos need AI, which is off because no AI key is saved. The bot owner can add a free Groq key in the Sheet (Split → Connect bot & AI…). Typing works anytime: ' + botTag(store.props) + ' 450 cab I paid', {}, http);
      return;
    }

    if (msg.voice || msg.audio) {
      var fid = (msg.voice || msg.audio).file_id;
      var vf = Telegram.downloadFileBase64(token, fid, http);
      if (!vf.ok) return Telegram.sendMessage(token, chatId, 'Could not download voice note.', {}, http);
      var vRes = aiUnderstand(store, cfg, state, actorId, {
        mode: 'voice',
        chatId: chatId,
        msgId: msg.message_id,
        text: msg.caption || '',
        media: { mimeType: 'audio/ogg', base64: vf.base64 }
      }, http);
      if (vRes.status !== 'ok') return Telegram.sendMessage(token, chatId, vRes.message || 'Could not understand voice note.', {}, http);
      handleParsedOutcome(store, state, actorId, vRes, chatId, token, http);
      return;
    }

    if (msg.photo && msg.photo.length) {
      var best = msg.photo[msg.photo.length - 1];
      var pf = Telegram.downloadFileBase64(token, best.file_id, http);
      if (!pf.ok) return Telegram.sendMessage(token, chatId, 'Could not download photo.', {}, http);
      var pRes = aiUnderstand(store, cfg, state, actorId, {
        mode: 'photo',
        chatId: chatId,
        msgId: msg.message_id,
        text: msg.caption || '',
        media: { mimeType: 'image/jpeg', base64: pf.base64 }
      }, http);
      if (pRes.kind === 'bill') {
        var bEv = store.appendEvent({
          group_id: state.group_id,
          type: 'bill_session',
          actor_id: actorId,
          payload: pRes
        });
        var stNow = Ledger.reduceGroup(store.listEvents(state.group_id), state.group_id);
        var rendered = renderBillPrompt(store.props, stNow, stNow.billsById[bEv.event_id]);
        Telegram.sendMessage(token, chatId, rendered.text, { reply_markup: { inline_keyboard: rendered.keyboard } }, http);
        return;
      }
      if (pRes.kind === 'upi_screenshot') {
        if (pRes.suggestion === 'payment') {
          commitPayment(store, state, actorId, { from_id: pRes.from_id, to_id: pRes.to_id, amount_paise: pRes.amount_paise, method: 'upi_screenshot' }, chatId, token, http);
        } else {
          commitExpense(store, state, actorId, { desc: pRes.desc, category: 'general', amount_paise: pRes.amount_paise, payer_id: pRes.payer_id, shares: pRes.shares, source: 'upi_ss' }, chatId, token, http);
        }
        return;
      }
      if (pRes.status === 'ok') {
        handleParsedOutcome(store, state, actorId, pRes, chatId, token, http);
      } else {
        Telegram.sendMessage(token, chatId, pRes.message || 'Could not read photo.', {}, http);
      }
    }
  }

  // Someone added to the group is in the splits at once; someone who left is kept for their
  // balance but no longer in "everyone".
  function noteJoinsAndLeaves(store, msg, token, http) {
    var gid = String(msg.chat.id);
    if (lockOn(store.props) && !isApproved(store, gid)) return;
    var st = Ledger.reduceGroup(store.listEvents(gid), gid);
    var changed = false;
    var arrived = msg.new_chat_members || [];
    if (arrived.length && !msg.sender_chat) arrived = arrived.concat([msg.from]);
    arrived.forEach(function (u) {
      if (ensureInGroup(store, st, gid, u, { token: token, http: http })) changed = true;
    });
    var gone = msg.left_chat_member;
    // Someone tagged who never wrote leaves: they are that placeholder, now gone.
    if (gone && !gone.is_bot && !st.members[String(gone.id)] && Ledger.linkCandidates(st, gone).ids.length === 1) {
      ensureInGroup(store, st, gid, gone, null);
    }
    if (gone && !gone.is_bot && st.members[String(gone.id)] && !st.members[String(gone.id)].left) {
      store.appendEvent({ group_id: gid, type: 'member_update', actor_id: String(gone.id), payload: { id: String(gone.id), left: true } });
      store.cache.remove('in_' + gid + '_' + gone.id);
      changed = true;
    }
    if (changed) store.rebuildTabs();
  }

  // A message not meant for the bot: add its sender, at most one Sheet read per person per 6 hours.
  function noteSender(store, msg, token, http) {
    var from = msg.from;
    if (!from || from.is_bot || msg.sender_chat) return;
    var gid = String(msg.chat.id);
    var key = 'in_' + gid + '_' + from.id;
    if (store.cache.get(key)) return;
    if (lockOn(store.props) && !isApproved(store, gid)) return;
    var st = Ledger.reduceGroup(store.listEvents(gid), gid);
    if (ensureInGroup(store, st, gid, from, { token: token, http: http })) store.rebuildTabs();
    store.cache.put(key, '1', 21600);
  }

  function shouldBotHandleGroupMsg(msg, botUser, state) {
    if (msg.chat.type === 'private') return true;
    var text = msg.text || msg.caption || '';
    var cmd = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?/.exec(text);
    if (cmd) {
      // Commands for other bots in the same group are none of our business.
      if (cmd[2]) return Boolean(botUser) && cmd[2].toLowerCase() === botUser.replace(/^@/, '').toLowerCase();
      return true;
    }
    if (botUser && new RegExp('@' + botUser.replace(/^@/, '') + '\\b', 'i').test(text)) return true;
    if (msg.reply_to_message && msg.reply_to_message.from) {
      if (msg.reply_to_message.from.is_bot) return true;
      if (botUser && msg.reply_to_message.from.username && msg.reply_to_message.from.username.toLowerCase() === botUser.replace(/^@/, '').toLowerCase()) return true;
    }
    if ((msg.voice || msg.audio) && state.settings.hear_all_voice) return true;
    return false;
  }

  function handleUpdate(update, store, http) {
    holdable = null;
    var token = store.props.get('BOT_TOKEN');
    var botUser = store.props.get('BOT_USERNAME');
    if (!update || typeof update !== 'object') return { ok: false };

    if (update.update_id !== undefined) {
      var dupKey = 'upd_' + update.update_id;
      if (store.cache.get(dupKey)) return { ok: true, duplicate: true };
      store.cache.put(dupKey, '1', 21600);
    }

    refreshMainApp(store, token, http);

    if (update.my_chat_member && update.my_chat_member.chat) {
      var chat = update.my_chat_member.chat;
      var newSt = update.my_chat_member.new_chat_member && update.my_chat_member.new_chat_member.status;
      var oldSt = update.my_chat_member.old_chat_member && update.my_chat_member.old_chat_member.status;
      var wasOut = !oldSt || oldSt === 'left' || oldSt === 'kicked';
      var nowOut = newSt === 'left' || newSt === 'kicked';
      var locked = lockOn(store.props) && chat.type !== 'private';
      if (locked && nowOut) {
        closeRequest(store, String(chat.id), quoted(chat.title) + ' removed me before you decided, so there is nothing to approve.', token, http);
        return { ok: true };
      }
      var nowIn = newSt === 'member' || newSt === 'administrator';
      if (!nowIn || chat.type === 'private') return { ok: true };
      var cgid = String(chat.id);
      var adder = update.my_chat_member.from;
      if (wasOut && locked && !isApproved(store, cgid)) {
        if (!isOwner(store.props, adder)) {
          askOwner(store, chat, adder, token, http);
          return { ok: true };
        }
        ownerAllows(store, chat, token, http);
      }
      if (locked && !isApproved(store, cgid)) return { ok: true };
      var gst = Ledger.reduceGroup(store.listEvents(cgid), cgid);
      var isAdmin = newSt === 'administrator';
      if (Boolean(gst.settings.bot_admin) !== isAdmin) {
        store.appendEvent({ group_id: cgid, type: 'group_settings', actor_id: 'bot', payload: { bot_admin: isAdmin } });
      }
      if (chat.title && gst.settings.title !== chat.title) {
        store.appendEvent({ group_id: cgid, type: 'group_settings', actor_id: 'bot', payload: { title: chat.title } });
      }
      // Everyone the bot can see is in at once: the adder and the admins. Being made an
      // admin later also shows the bot the admins added since.
      addVisiblePeople(store, cgid, wasOut ? adder : null, token, http);
      // The welcome asked for this when Group Privacy is on; say it worked.
      if (!wasOut && isAdmin && oldSt === 'member' && !privacyOff(store, token, http)) {
        Telegram.sendMessage(token, chat.id, "👍 Thanks! Now I'll add people to the splits the moment they write here.", {}, http);
      }
      if (!wasOut && isAdmin) pinOpenNow(store, cgid, token, http);
      // Greet only when newly added, not when promoted to admin.
      if (wasOut) {
        sendWelcome(store, Ledger.reduceGroup(store.listEvents(cgid), cgid), cgid, token, http);
        postOpenPin(store, cgid, token, http);
      }
      return { ok: true };
    }

    if (update.callback_query) {
      var cq = update.callback_query;
      if (/^g(ok|no):/.test(String(cq.data || ''))) {
        handleApprovalTap(store, cq, token, http);
        return { ok: true };
      }
      var cqChat = (cq.message && cq.message.chat) || {};
      if (lockOn(store.props) && cqChat.id && cqChat.type !== 'private' && !isApproved(store, cqChat.id)) {
        if (!isOwner(store.props, cq.from)) {
          Telegram.answerCallback(token, cq.id, "Waiting for my owner's OK for this group.", true, http);
          return { ok: true, locked: true };
        }
        ownerAllows(store, cqChat, token, http);
      }
      handleCallback(store, cq, token, http);
      return { ok: true };
    }

    var msg = update.message;
    if (!msg || !msg.chat || !msg.from) return { ok: true };

    // A group that becomes a supergroup gets a new id; keep its history under the new one.
    if (msg.migrate_to_chat_id || msg.migrate_from_chat_id) {
      var fromGid = String(msg.migrate_to_chat_id ? msg.chat.id : msg.migrate_from_chat_id);
      var toGid = String(msg.migrate_to_chat_id || msg.chat.id);
      store.renameGroup(fromGid, toGid);
      if (lockOn(store.props) && isApproved(store, fromGid)) setApproved(store, toGid, true);
      return { ok: true };
    }

    if (msg.chat.type !== 'private') {
      if (msg.new_chat_members || msg.left_chat_member) {
        noteJoinsAndLeaves(store, msg, token, http);
        return { ok: true, ignored: true };
      }
      // Group chatter reaches the bot only when it is an admin or Group Privacy is off. It is
      // never read or saved: it only tells the bot who is in the group. (Voice notes may be
      // for the bot when "voice all" is on, so they take the full path.)
      if (!(msg.voice || msg.audio) && !shouldBotHandleGroupMsg(msg, botUser, { settings: {} })) {
        noteSender(store, msg, token, http);
        return { ok: true, ignored: true };
      }
    }

    if (lockOn(store.props) && !chatAllowed(store, msg, botUser, token, http)) return { ok: true, locked: true };

    var chatId = String(msg.chat.id);
    var actorId = String(msg.from.id);
    var groupId = chatId;
    var events = store.listEvents(groupId);
    var state = Ledger.reduceGroup(events, groupId);

    if (msg.chat.title && state.settings.title !== msg.chat.title) {
      store.appendEvent({ group_id: groupId, type: 'group_settings', actor_id: actorId, payload: { title: msg.chat.title } });
      state.settings.title = msg.chat.title;
    }

    if (msg.chat.type === 'private') {
      // Save private_chat_id across every group this user belongs to.
      store.listGroupIds().forEach(function (gid) {
        var gst = Ledger.reduceGroup(store.listEvents(gid), gid);
        if (gst.members[actorId] && gst.members[actorId].private_chat_id !== chatId) {
          store.appendEvent({ group_id: gid, type: 'member_update', actor_id: actorId, payload: { id: actorId, private_chat_id: chatId } });
        }
      });
    }

    if (!shouldBotHandleGroupMsg(msg, botUser, state)) {
      if (msg.chat.type !== 'private' && !msg.sender_chat && ensureInGroup(store, state, groupId, msg.from, { token: token, http: http })) store.rebuildTabs();
      return { ok: true, ignored: true };
    }

    if (msg.sender_chat && String(msg.sender_chat.id) === chatId) {
      Telegram.sendMessage(token, chatId, "You're posting as the group (anonymous admin), so I can't tell who paid. Turn off \"Remain anonymous\" in your admin settings and send it again.", {}, http);
      return { ok: true };
    }

    // Whoever talks to the bot is in the group from then on; so are admins appointed since
    // the last look (and, in groups from before 4.3.0, the admins at all).
    // Anyone tagged in a message to the bot is in too.
    if (msg.chat.type !== 'private' && !msg.sender_chat) {
      var tg = { token: token, http: http };
      var grew = ensureInGroup(store, state, groupId, msg.from, tg);
      if (!store.cache.get('adm_' + groupId) && addVisiblePeople(store, groupId, null, token, http)) {
        grew = true;
        state = Ledger.reduceGroup(store.listEvents(groupId), groupId);
      }
      var tagged = taggedPeople(msg, botUser);
      if (tagged.length && addTagged(store, state, groupId, tagged, actorId, tg)) grew = true;
      if (grew) state = Ledger.reduceGroup(store.listEvents(groupId), groupId);
      if (msg.text && handleTagReply(store, state, msg, tagged, botUser, chatId, actorId, token, http, grew)) return { ok: true };
    }

    if (msg.voice || msg.audio || msg.photo || msg.document) {
      holdable = msg.chat.type !== 'private' ? msg : null;
      handleMediaOrAi(store, state, msg, actorId, chatId, token, http);
      return { ok: true };
    }

    var text = msg.text || '';
    var clean = Parser.stripBotMention(text, botUser);
    if (!clean) {
      if (msg.chat.type === 'private') {
        Telegram.sendMessage(token, chatId, 'Send /help to see what I can do.', {}, http);
      } else {
        sendWelcome(store, state, chatId, token, http);
      }
      return { ok: true };
    }

    if (completeAmount(store, state, actorId, msg, clean, chatId, token, http)) {
      return { ok: true };
    }

    if (handleCommand(store, state, actorId, clean, chatId, token, http, msg)) {
      return { ok: true };
    }

    holdable = msg.chat.type !== 'private' ? msg : null;
    var parsed = Parser.parseMessage(text, state, actorId, botUser);
    var unsure = Boolean(parsed && parsed.status === 'unsure');
    var unsureSplit = unsure && parsed.message === 'split';
    if (unsure) parsed = null;
    var cfg = aiConfig(store.props);
    var aiOn = hasAiKey(cfg);

    // Plain messages ("dinner 2400 I paid") are saved at once without AI. AI reads first when
    // the parser may have read only part of the message: it would ask "I don't see X" (a word
    // like "the" taken for a name), or words like "put", "only" or a name were left in the
    // description. If AI can't help, the parser's reading stands.
    if (parsed && aiOn && (parsed.status === 'unknown_member' || Parser.needsAi(parsed, clean, state, actorId))) {
      var first = aiUnderstand(store, cfg, state, actorId, { mode: 'text', text: clean, chatId: chatId, msgId: msg.message_id }, http);
      if (first && first.status === 'ok' && !(first.unknown_names || []).length) {
        handleParsedOutcome(store, state, actorId, first, chatId, token, http);
        return { ok: true };
      }
    }
    if (parsed && handleParsedOutcome(store, state, actorId, parsed, chatId, token, http)) {
      return { ok: true };
    }

    // Loose text the parser could not read goes to AI, if a key is saved.
    var aiRes = null;
    if (aiOn) {
      aiRes = aiUnderstand(store, cfg, state, actorId, { mode: 'text', text: clean, chatId: chatId, msgId: msg.message_id }, http);
      if (aiRes && aiRes.status === 'ok' && (aiRes.unknown_names || []).length) {
        Telegram.sendMessage(token, chatId, 'I don\'t see ' + aiRes.unknown_names.map(function (n) { return '"' + n + '"'; }).join(', ') +
          ' in this group yet. ' + notSeenHint(store, state, chatId, token, http) + ' Or add them with: ' + botTag(store.props) + ' add ' + aiRes.unknown_names[0] + '. Then send it again.', {}, http);
        return { ok: true };
      }
      if (aiRes && aiRes.status === 'ok') {
        handleParsedOutcome(store, state, actorId, aiRes, chatId, token, http);
        return { ok: true };
      }
      if (aiRes && aiRes.status === 'error' && aiRes.busy) {
        Telegram.sendMessage(token, chatId, aiRes.message, {}, http);
        return { ok: true };
      }
    }

    Telegram.sendMessage(token, chatId, notUnderstood(store.props, cfg, aiRes, unsureSplit), {}, http);
    return { ok: true };
  }

  function helpAiLines(props, tag) {
    var cfg = aiConfig(props);
    if (!hasAiKey(cfg)) return [];
    return [
      '',
      '✨ AI is on, so you can also just talk: voice notes, bill photos, any language.',
      '• ' + tag + ' the hotel was 12k, Amit skips it',
      '• ' + tag + ' what does a night at the Colombo Marriott cost? add it for me and Charan',
      'Prices I look up are only saved after you tap ✅ Save.'
    ];
  }

  // Says why a message was not understood, so AI being off or broken is not mistaken for a bad sentence.
  function notUnderstood(props, cfg, aiRes, unsureSplit) {
    var t = botTag(props);
    var lines = [unsureSplit ? "I couldn't tell how to split that." : "I didn't get that."];
    if (!hasAiKey(cfg)) {
      lines[0] += ' AI is off because no Groq or Gemini key is saved in the Sheet (Split → Connect bot & AI…).';
    } else if (aiRes && aiRes.status === 'error') {
      lines[0] += " The AI didn't answer (" + String(aiRes.message || '').replace(/^AI request failed \(|\)\.?$/g, '').slice(0, 160) +
        '). Split → Check Bot Status in the Sheet shows how to fix it.';
    } else if (aiRes && aiRes.status === 'unknown' && aiRes.message && aiRes.message !== 'Could not understand.') {
      lines[0] += ' AI: ' + String(aiRes.message).slice(0, 160);
    }
    lines.push('Try: ' + t + (unsureSplit ? ' dinner 900 split Riya 40% Amit 60%' : ' dinner 2400 I paid'));
    lines.push('Or send /help for more examples.');
    return lines.join('\n');
  }

  function handleWebhook(rawBody, queryParams, store, http) {
    var expected = store.props.get('WEBHOOK_SECRET');
    if (expected && (!queryParams || queryParams.k !== expected)) {
      return { status: 403, body: { ok: false, error: 'Forbidden' } };
    }
    var update = typeof rawBody === 'string' ? JSON.parse(rawBody || '{}') : rawBody;
    var res = handleUpdate(update, store, http);
    return { status: 200, body: res };
  }

  function sendGroupReminders(store, state, token, http) {
    var plan = Simplify.settlePlan(state);
    if (!plan.length) return 0;
    var cur = state.settings.base_currency || 'INR';
    var count = 0;
    plan.forEach(function (p) {
      var debtor = state.members[p.from];
      var creditor = state.members[p.to];
      if (!debtor || !creditor) return;
      var pUrl = payUrlForTransfer(store.props, state, p);
      if (debtor.private_chat_id) {
        var kb = pUrl ? { reply_markup: { inline_keyboard: [[{ text: 'Pay with UPI', url: pUrl }]] } } : {};
        Telegram.sendMessage(token, debtor.private_chat_id,
          'Friendly reminder from ' + (state.settings.title || 'SplitBot') + ': you owe ' +
          creditor.name + ' ' + Money.formatRupees(p.amount, cur) + '.' +
          (creditor.upi_id ? ' UPI: ' + creditor.upi_id : ''), kb, http);
        count += 1;
      } else if (debtor.is_offline && state.settings.kitty_holder_id && state.members[state.settings.kitty_holder_id]) {
        var org = state.members[state.settings.kitty_holder_id];
        if (org.private_chat_id) {
          var wa = ImportExport.buildWhatsAppShare(debtor.name, creditor.name, p.amount, creditor.upi_id, state.settings.title, pUrl);
          Telegram.sendMessage(token, org.private_chat_id,
            'WhatsApp reminder ready for ' + debtor.name + ' (' + Money.formatRupees(p.amount, cur) + '):',
            { reply_markup: { inline_keyboard: [[{ text: 'Send on WhatsApp', url: wa.waUrl }]] } }, http);
          count += 1;
        }
      }
    });
    if (count > 0) {
      store.appendEvent({ group_id: state.group_id, type: 'reminder_sent', actor_id: 'bot', payload: { count: count } });
    }
    return count;
  }

  function runDailyTasks(store, http, nowDate) {
    var now = nowDate || new Date();
    var todayStr = now.toISOString().slice(0, 10);
    var dom = now.getUTCDate();
    var dow = now.getUTCDay();
    var token = store.props.get('BOT_TOKEN');
    var summaryReport = { recurring_posted: 0, summaries_sent: 0, reminders_sent: 0 };

    store.listGroupIds().forEach(function (gid) {
      var events = store.listEvents(gid);
      var state = Ledger.reduceGroup(events, gid);
      if (state.deleted) return;
      var cur = state.settings.base_currency || 'INR';

      // 1. Recurring expenses (idempotent by recurring_id + todayStr).
      Object.keys(state.recurringById).forEach(function (rid) {
        var r = state.recurringById[rid];
        if (!r.active) return;
        var due = r.interval === 'daily' ||
          (r.interval === 'weekly' && r.day_of_week === dow) ||
          (r.interval === 'monthly' && r.day_of_month === dom);
        if (!due) return;

        var already = Ledger.activeExpenses(state).some(function (e) {
          return e.recurring_id === rid && e.run_date === todayStr;
        });
        if (already) return;

        var shares = r.shares_spec && r.shares_spec.shares
          ? r.shares_spec.shares
          : Money.splitEqual(r.amount_paise, Ledger.currentMemberIds(state));
        var ev = store.appendEvent({
          group_id: gid,
          type: 'expense',
          actor_id: r.payer_id,
          payload: {
            desc: r.desc,
            category: r.category,
            amount_paise: r.amount_paise,
            orig_amount_paise: r.amount_paise,
            orig_currency: cur,
            fx_rate: 1,
            payer_id: r.payer_id,
            shares: shares,
            split_mode: 'recurring',
            source: 'recurring',
            recurring_id: rid,
            run_date: todayStr
          }
        });
        Telegram.sendMessage(token, gid, '🔁 Logged recurring: ' + r.desc + ' ' + Money.formatPaise(r.amount_paise, cur), {
          reply_markup: { inline_keyboard: expenseButtons(store.props, gid, ev.event_id) }
        }, http);
        summaryReport.recurring_posted += 1;
      });

      // Refresh state after recurring runs.
      state = Ledger.reduceGroup(store.listEvents(gid), gid);

      // 2. Nightly summary if enabled, active expenses happened today, and not yet sent today.
      var todayExps = Ledger.activeExpenses(state).filter(function (e) {
        return new Date(e.ts || 0).toISOString().slice(0, 10) === todayStr;
      });
      var sumKey = 'nightly_' + gid + '_' + todayStr;
      if (state.settings.nightly_summary && !state.settings.trip_closed && todayExps.length && !store.cache.get(sumKey)) {
        var todayTotal = todayExps.reduce(function (a, b) { return a + b.amount_paise; }, 0);
        var plan = Simplify.settlePlan(state);
        var lines = [
          '🌙 Nightly summary (' + todayStr + '): ' + todayExps.length + ' expenses, ' + Money.formatPaise(todayTotal, cur) + ' today.'
        ];
        plan.slice(0, 5).forEach(function (p) {
          lines.push('• ' + memberName(state, p.from) + ' → ' + memberName(state, p.to) + ' ' + Money.formatRupees(p.amount, cur));
        });
        var openSum = appButton(store.props, gid, gid, '📊 Open');
        var kb = openSum ? { reply_markup: { inline_keyboard: [[openSum]] } } : {};
        Telegram.sendMessage(token, gid, lines.join('\n'), kb, http);
        store.cache.put(sumKey, '1', 86400);
        summaryReport.summaries_sent += 1;
      }

      // 3. Private reminders 2 days after trip closed.
      var twoDaysMs = 2 * 86400 * 1000;
      if (state.settings.trip_closed && state.lastSettleTs && (now.getTime() - state.lastSettleTs >= twoDaysMs) &&
        (now.getTime() - state.lastReminderTs >= twoDaysMs)) {
        summaryReport.reminders_sent += sendGroupReminders(store, state, token, http);
      }
    });

    store.rebuildTabs();
    return summaryReport;
  }

  return {
    handleUpdate: handleUpdate,
    handleWebhook: handleWebhook,
    ensureInGroup: ensureInGroup,
    runDailyTasks: runDailyTasks,
    sendGroupReminders: sendGroupReminders
  };
})();

if (typeof module !== 'undefined') module.exports = Bot;
