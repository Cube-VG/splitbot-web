/**
 * Mini App JSON API handler. Checks who is asking (Telegram initData, or the device key a
 * home-screen install keeps) and getChatMember before reading or mutating any group state.
 *
 * Transport contract (Apps Script Web App):
 * - GET  <exec>?action=state|export_csv&group=..&initData=..       -> e.parameter
 * - POST <exec>?api=1 with a text/plain JSON body {action, group, initData, ...}
 *   (text/plain avoids a CORS preflight, which Apps Script cannot answer).
 * Every response is HTTP 200 from ContentService; the real status is in `_status`.
 */
if (typeof Money === 'undefined' && typeof require === 'function') {
  var Money = require('./01_Money.js');
  var Ledger = require('./02_Ledger.js');
  var Simplify = require('./03_Simplify.js');
  var ImportExport = require('./05_ImportExport.js');
  var Telegram = require('./09_Telegram.js');
  var Bot = require('./10_Bot.js');
  var Hmac = require('./06_Hmac.js');
}

var Api = (function () {
  var EDITABLE_SETTINGS = {
    title: 'string',
    simplify: 'boolean',
    nightly_summary: 'boolean',
    trip_mode: 'boolean',
    budget_paise: 'number',
    photo: 'string'
  };
  // A group photo is a small square JPEG/WebP/PNG the app has already shrunk (about 10 KB).
  var PHOTO_RE = /^data:image\/(?:jpeg|webp|png);base64,[A-Za-z0-9+\/]+=*$/;
  var PHOTO_MAX = 40000;

  // ---- Device keys
  // Telegram's sign-in (initData) is only good for a day and only exists inside Telegram.
  // The home-screen app, and expenses saved offline that reach the server days later, sign
  // in with a device key instead: "<user id>.<issued, base36 seconds>.<HMAC>", signed with a
  // secret derived from the bot token. Membership is still checked with Telegram every time.
  var DEVICE_KEY_MAX_AGE = 365 * 86400;
  var DEVICE_KEY_RENEW_AGE = 7 * 86400;
  var DEVICE_KEY_RE = /^(\d{1,20})\.([0-9a-z]{1,10})\.([0-9a-f]{32})$/;

  function deviceKeySig(userId, t36, botToken) {
    var secret = Hmac.hmacSha256Bytes(Hmac.utf8Bytes('SplitBotDeviceKey'), Hmac.utf8Bytes(botToken));
    return Hmac.bytesToHex(Hmac.hmacSha256Bytes(secret, Hmac.utf8Bytes('device|' + userId + '|' + t36))).slice(0, 32);
  }

  function signDeviceKey(userId, issuedSec, botToken) {
    var t36 = Math.floor(issuedSec).toString(36);
    return String(userId) + '.' + t36 + '.' + deviceKeySig(String(userId), t36, botToken);
  }

  function verifyDeviceKey(key, botToken) {
    var m = DEVICE_KEY_RE.exec(String(key || ''));
    if (!m || !botToken || deviceKeySig(m[1], m[2], botToken) !== m[3]) {
      return { ok: false, reason: 'This phone is not signed in any more. Open SplitBot from your Telegram group once to sign in again.' };
    }
    var issued = parseInt(m[2], 36);
    var age = Date.now() / 1000 - issued;
    if (age > DEVICE_KEY_MAX_AGE || age < -600) {
      return { ok: false, reason: 'This phone has not been used for a year, so it was signed out. Open SplitBot from your Telegram group once to sign in again.' };
    }
    return { ok: true, user: { id: Number(m[1]) }, issued: issued };
  }

  // ---- Personal app links
  // Someone added by name (not on Telegram) uses SplitBot through one link of their own that
  // opens every group they were linked in, like one Splitwise app:
  // "<person id>.<generation, base36>.<HMAC of person and generation>". The person is kept in the
  // script properties as PERSON_<id> = { name, gen, by: [Telegram ids who linked them],
  // groups: { group id: member id } }, and PLINK_<group>_<member> points back to them. A new link
  // raises gen, which turns the old one off. PERSONS_BY_<Telegram id> lists the people someone
  // linked, so a second group can be added to the app a person already has.
  var PERSON_KEY_RE = /^(P[0-9a-z]{10})\.([0-9a-z]{1,8})\.([0-9a-f]{32})$/;
  var PERSON_ID_RE = /^P[0-9a-z]{10}$/;
  var LINKABLE_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
  var LINK_GONE = 'This SplitBot link no longer works. Ask someone in the group to send you a new one.';
  var NOT_IN_GROUP = "You're not in this group any more.";

  function personKeySig(personId, gen36, botToken) {
    var secret = Hmac.hmacSha256Bytes(Hmac.utf8Bytes('SplitBotPersonLink'), Hmac.utf8Bytes(botToken));
    return Hmac.bytesToHex(Hmac.hmacSha256Bytes(secret, Hmac.utf8Bytes('person|' + personId + '|' + gen36))).slice(0, 32);
  }

  function personLinkProp(groupId, memberId) {
    return 'PLINK_' + groupId + '_' + memberId;
  }

  function loadPerson(store, personId) {
    if (!PERSON_ID_RE.test(String(personId || ''))) return null;
    try {
      var p = JSON.parse(store.props.get('PERSON_' + personId) || 'null');
      return p && p.groups ? p : null;
    } catch (err) {
      return null;
    }
  }

  function savePerson(store, personId, p) {
    store.props.set('PERSON_' + personId, JSON.stringify(p));
  }

  function linkedBy(store, tgId) {
    try {
      var list = JSON.parse(store.props.get('PERSONS_BY_' + tgId) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (err) {
      return [];
    }
  }

  function verifyPersonKey(key, groupId, store) {
    var m = PERSON_KEY_RE.exec(String(key || ''));
    var botToken = store.props.get('BOT_TOKEN');
    if (!m || !botToken || personKeySig(m[1], m[2], botToken) !== m[3]) return { ok: false, status: 401, reason: LINK_GONE };
    var p = loadPerson(store, m[1]);
    if (!p || p.gen !== m[2]) return { ok: false, status: 401, reason: LINK_GONE };
    var mid = p.groups[groupId];
    if (!mid) return { ok: false, status: 403, reason: NOT_IN_GROUP };
    return { ok: true, user: { id: mid, first_name: '' }, personId: m[1], groups: p.groups };
  }

  // A link for someone not on Telegram. With person_id, this group joins the app that person
  // already has (nothing new to send); otherwise a new link, and their previous one stops working.
  function personLink(state, gid, data, auth, store) {
    if (auth.via === 'person') return fail('Only people in the Telegram group can make app links.', 403);
    var mid = String(data.member_id || '');
    var m = state.members[mid];
    if (!m || !LINKABLE_ID_RE.test(mid)) return fail('Only someone added by name can get an app link.', 400);
    if (m.left) return fail(m.name + ' left this group. Put them back first.', 409);
    var actor = String(auth.user.id);
    var prop = personLinkProp(gid, mid);
    var pid = store.props.get(prop) || '';
    var p = loadPerson(store, pid);
    var join = String(data.person_id || '');
    if (join && join !== pid) {
      var into = loadPerson(store, join);
      if (!into || (into.by || []).indexOf(actor) < 0) return fail('That app was not found. Send ' + m.name + ' a new link instead.', 404);
      Object.keys(into.groups).forEach(function (g) {
        if (g === gid) store.props.set(personLinkProp(g, into.groups[g]), '');
      });
      if (p) {
        delete p.groups[gid];
        savePerson(store, pid, p);
      }
      into.groups[gid] = mid;
      savePerson(store, join, into);
      store.props.set(prop, join);
      return { status: 200, body: { ok: true, member_id: mid, person_id: join, joined: true } };
    }
    if (!p) {
      pid = 'P';
      while (pid.length < 11) pid += Math.random().toString(36).slice(2);
      pid = pid.slice(0, 11);
      p = { name: m.name, gen: '0', by: [], groups: {} };
      p.groups[gid] = mid;
      store.props.set(prop, pid);
    }
    p.gen = (parseInt(p.gen || '0', 36) + 1).toString(36);
    p.name = m.name;
    if (p.by.indexOf(actor) < 0) p.by.push(actor);
    savePerson(store, pid, p);
    var mine = linkedBy(store, actor);
    if (mine.indexOf(pid) < 0) store.props.set('PERSONS_BY_' + actor, JSON.stringify(mine.concat([pid]).slice(-50)));
    var key = pid + '.' + p.gen + '.' + personKeySig(pid, p.gen, store.props.get('BOT_TOKEN'));
    return { status: 200, body: { ok: true, member_id: mid, person_id: pid, key: key } };
  }

  // The people this Telegram user gave the app to, so the app can offer "Mom already has the
  // app: add this group to it".
  function appPeople(store, actorId, groups) {
    if (!/^\d+$/.test(String(actorId))) return [];
    var titles = {};
    groups.forEach(function (g) { titles[g.group_id] = g.title; });
    return linkedBy(store, actorId).map(function (pid) {
      var p = loadPerson(store, pid);
      if (!p) return null;
      var gids = Object.keys(p.groups);
      return { id: pid, name: p.name, group_ids: gids, groups: gids.map(function (g) { return titles[g] || ''; }).filter(Boolean) };
    }).filter(Boolean);
  }

  // Sent back with the group so the app always holds a fresh key.
  function deviceKeyFor(auth, botToken) {
    if (!botToken || !auth || !auth.via || !/^\d+$/.test(String(auth.user && auth.user.id))) return '';
    var now = Date.now() / 1000;
    if (auth.via === 'key' && now - auth.keyIssued < DEVICE_KEY_RENEW_AGE) return '';
    return signDeviceKey(auth.user.id, now, botToken);
  }

  function withDeviceKey(body, auth, store) {
    var k = deviceKeyFor(auth, store.props.get('BOT_TOKEN'));
    if (k) body.device_key = k;
    return body;
  }

  function authenticate(params, store, http) {
    var botToken = store.props.get('BOT_TOKEN');
    var groupId = String((params && params.group) || '');
    if (!groupId) return { ok: false, status: 400, error: 'Missing group parameter' };

    if (store.props.get('ALLOW_DEMO_API') === 'true' && String(params.demo) === '1') {
      return { ok: true, groupId: groupId, user: { id: params.uid || 'u_demo', first_name: 'Demo' } };
    }

    var initData = params.initData || '';
    if (!initData && /^[A-Za-z]/.test(String(params.key || ''))) {
      var person = verifyPersonKey(params.key, groupId, store);
      if (!person.ok) return { ok: false, status: person.status, error: person.reason };
      // Whether they are still in the group is checked against the group's rows by the caller.
      return { ok: true, groupId: groupId, user: person.user, via: 'person', personGroups: person.groups, keyIssued: 0, tgStatus: '' };
    }
    var verified = initData ? Telegram.verifyInitData(initData, botToken, 86400) : null;
    var via = 'tg';
    if (!verified || !verified.ok || !verified.user) {
      // Telegram's sign-in is missing or a day old: a device key from this phone still works.
      if (params.key) {
        verified = verifyDeviceKey(params.key, botToken);
        via = 'key';
      }
      if (!verified) {
        return { ok: false, status: 401, error: 'Open SplitBot from Telegram so it can check who you are (no Telegram login data was sent).' };
      }
      if (!verified.ok || !verified.user) {
        return { ok: false, status: 401, error: verified.reason || 'Unauthorized' };
      }
    }
    var who = { ok: true, groupId: groupId, user: verified.user, via: via, keyIssued: verified.issued || 0, tgStatus: '' };

    // Asking Telegram costs a round trip on every load, so the answer is remembered for 6 hours.
    // The status says who owns the chat: only they may delete the group.
    var memberKey = 'mbs_' + groupId + '_' + verified.user.id;
    var cached = store.cache && store.cache.get(memberKey);
    if (cached) {
      who.tgStatus = cached;
      return who;
    }
    var memberCheck = Telegram.getChatMember(botToken, groupId, verified.user.id, http);
    var status = memberCheck && memberCheck.ok && memberCheck.result && memberCheck.result.status;
    // Telegram upgraded the group and gave it a new id (old pinned buttons and saved copies still
    // carry the old one): send the app on to the new id instead of saying "not a member".
    var movedTo = memberCheck && memberCheck.parameters && memberCheck.parameters.migrate_to_chat_id;
    if (!status && movedTo) {
      return { ok: false, status: 409, error: 'Telegram gave this group a new address.', moved_to: String(movedTo) };
    }
    if (!status || status === 'left' || status === 'kicked') {
      return { ok: false, status: 403, error: 'Not a member of this Telegram group' };
    }
    who.tgStatus = status;
    // A device key carries no name, and its owner was put in the splits when it was issued.
    if (via === 'tg') joinOnOpen(store, groupId, verified.user, { token: botToken, http: http });
    if (store.cache) store.cache.put(memberKey, status, 21600);
    return who;
  }

  // Opening the app from the group puts the person in its splits, like writing there does
  // (as the placeholder they were tagged or named as, if there is one).
  function joinOnOpen(store, groupId, user, tg) {
    if (!/^\d+$/.test(String(user.id))) return;
    var st = Ledger.reduceGroup(store.listEvents(groupId), groupId);
    if (Bot.ensureInGroup(store, st, groupId, user, tg) && store.rebuildTabs) store.rebuildTabs();
  }

  // A row changed by hand in the Sheet changes no row count, so the mark left by that edit is
  // part of every group's rev: phones then fetch their saved groups again.
  function myGroups(store, allEvents, actorKey, state) {
    var edited = store.props.get('EVENTS_EDITED') || '';
    var list = Ledger.myGroups(allEvents, actorKey, state);
    if (edited) list.forEach(function (g) { g.rev += ':' + edited; });
    return list;
  }

  function buildGroupPayload(store, groupId, actorId, auth) {
    var allEvents = store.listEvents();
    var state = Ledger.reduceGroup(allEvents, groupId);
    var totals = Ledger.totals(state);
    var simplified = Simplify.settlePlan(state, true);
    var direct = Simplify.settlePlan(state, false);
    var whyMap = {};
    simplified.forEach(function (p) {
      whyMap[p.from + '->' + p.to] = Simplify.explainPayment(p, state);
    });

    var actorKey = String(actorId || '');
    // Someone with a personal link has a different member id in each of their groups.
    var myList = myGroups(store, allEvents, auth && auth.personGroups ? auth.personGroups : actorKey, state);

    return {
      ok: true,
      group_id: groupId,
      actor_id: actorKey,
      settings: state.settings,
      members: state.memberOrder.map(function (id) {
        var m = state.members[id];
        return store.props.get(personLinkProp(groupId, id)) ? Object.assign({}, m, { app_link: true }) : m;
      }),
      // Signed in with a personal link, not through Telegram.
      app_only: Boolean(auth && auth.via === 'person'),
      expenses: Ledger.activeExpenses(state).reverse(),
      payments: Ledger.activePayments(state).reverse(),
      activity: state.activity.slice().reverse(),
      totals: totals,
      simplified_debts: simplified,
      direct_debts: direct,
      why_map: whyMap,
      kitty: state.kitty,
      bills: Object.keys(state.billsById).map(function (id) { return state.billsById[id]; }),
      recurring: Object.keys(state.recurringById).map(function (id) { return state.recurringById[id]; }),
      report: ImportExport.buildSummaryReport(state),
      // The caller's own groups and their own balance in each, nothing about other people.
      my_groups: myList,
      // Telegram users: the people they gave the app to.
      app_people: auth && auth.via === 'person' ? [] : appPeople(store, actorKey, myList),
      // Who may leave or delete: the owner of the Telegram chat is the group's creator.
      can_delete: Boolean(auth && auth.tgStatus === 'creator'),
      deleted: state.deleted,
      bot_username: store.props.get('BOT_USERNAME') || '',
      pay_page_url: store.props.get('PAY_PAGE_URL'),
      version: store.version ? store.version() : ''
    };
  }

  function handleGet(queryParams, store, http) {
    var auth = authenticate(queryParams || {}, store, http);
    if (!auth.ok) return { status: auth.status, body: { ok: false, error: auth.error, moved_to: auth.moved_to } };

    if (auth.via === 'person' && !personStillIn(store, auth)) return fail(NOT_IN_GROUP, 403);
    var action = (queryParams && queryParams.action) || 'state';
    if (action === 'export_csv') {
      var st = Ledger.reduceGroup(store.listEvents(auth.groupId), auth.groupId);
      return { status: 200, body: { ok: true, csv: ImportExport.exportGroupCsv(st) } };
    }
    if (action !== 'state') return fail('Unknown action');
    // The app says which version it already has: if nothing changed, a tiny answer instead of the
    // whole group (no Sheet read, no sums, no 300 KB download).
    var since = String((queryParams && queryParams.since) || '');
    if (since && store.version && since === store.version()) {
      return { status: 200, body: withDeviceKey({ ok: true, same: true, version: since, can_delete: Boolean(auth.tgStatus === 'creator') }, auth, store) };
    }
    return { status: 200, body: withDeviceKey(buildGroupPayload(store, auth.groupId, auth.user.id, auth), auth, store) };
  }

  // Someone signed in with a personal link must still be in the group as that person (not
  // since merged into a Telegram account, and the group not deleted). Without a state at hand
  // the answer is remembered for 10 minutes, so "anything new?" stays a tiny answer.
  function personStillIn(store, auth, state) {
    var memo = 'pin_' + auth.groupId + '_' + auth.user.id;
    if (!state && store.cache && store.cache.get(memo)) return true;
    var st = state || Ledger.reduceGroup(store.listEvents(auth.groupId), auth.groupId);
    var inIt = !st.deleted && Object.prototype.hasOwnProperty.call(st.members, String(auth.user.id));
    if (inIt && store.cache) store.cache.put(memo, '1', 600);
    return inIt;
  }

  var OP_ACTIONS = { add_expense: true, edit_expense: true, undo: true, confirm_payment: true, kitty_edit: true };
  var OP_ID_RE = /^[A-Za-z0-9_-]{8,40}$/;

  function fail(msg, status) {
    return { status: status || 400, body: { ok: false, error: msg } };
  }

  function toPaise(v) {
    if (v === null || v === undefined || v === '') return NaN;
    var n = Number(v);
    return isFinite(n) ? Math.round(n * 100) : NaN;
  }

  function isMember(state, id) {
    return id !== undefined && id !== null && Object.prototype.hasOwnProperty.call(state.members, String(id));
  }

  /**
   * Resolves amount/currency/payer/shares for add_expense and edit_expense.
   * Returns { error } or { basePaise, origPaise, origCur, fx, payerId, shares }.
   */
  function resolveExpenseInput(data, state, cur, actorId) {
    var origCur = String(data.currency || cur).toUpperCase();
    if (!/^[A-Z]{3}$/.test(origCur)) return { error: 'Invalid currency' };
    var origPaise = toPaise(data.amount);
    if (!(origPaise > 0)) return { error: 'Invalid amount' };
    var fx = origCur === cur ? 1 : Money.getFxRate(origCur, cur);
    var basePaise = origCur === cur ? origPaise : Money.convertPaise(origPaise, fx);

    var payerId = data.from_kitty ? '' : String(data.payer_id || actorId);
    if (!data.from_kitty && !isMember(state, payerId)) return { error: 'Payer is not a member of this group' };

    var shares;
    if (data.shares_paise && typeof data.shares_paise === 'object') {
      shares = {};
      var sum = 0;
      var keys = Object.keys(data.shares_paise);
      for (var i = 0; i < keys.length; i++) {
        var v = Math.round(Number(data.shares_paise[keys[i]]));
        if (!isMember(state, keys[i]) || !isFinite(v) || v < 0) return { error: 'Invalid shares' };
        shares[keys[i]] = v;
        sum += v;
      }
      if (!keys.length || sum !== basePaise) return { error: 'Shares must add up to the amount' };
    } else {
      var ids = Array.isArray(data.split_ids) ? data.split_ids.map(String) : Ledger.activeMembersForDay(state).map(function (m) { return String(m.id); });
      if (!ids.length) return { error: 'Pick at least one person to split with' };
      for (var j = 0; j < ids.length; j++) {
        if (!isMember(state, ids[j])) return { error: 'Unknown member in split' };
      }
      shares = Money.splitEqual(basePaise, ids);
    }
    return { basePaise: basePaise, origPaise: origPaise, origCur: origCur, fx: fx, payerId: payerId, shares: shares };
  }

  var TG_ID_RE = /^\d+$/;
  // Remove someone added by name (a typo, a wrong person), once their balance is zero, as in
  // Splitwise. People on Telegram leave by leaving the Telegram group. Their app link stops
  // opening this group. Returns an error answer, or nothing when the change was saved.
  function removeMember(state, gid, data, actorId, store) {
    var mid = String(data.member_id || '');
    var m = state.members[mid];
    if (!m || m.left) return null;
    if (mid === String(actorId)) return fail('To leave yourself, use Leave group.', 400);
    if (TG_ID_RE.test(mid)) return fail(m.name + ' is on Telegram. Remove them from the Telegram group and they leave here too.', 400);
    var net = Math.round((Ledger.totals(state)[mid] || {}).net || 0);
    if (net !== 0) {
      var amt = Money.formatPaise(Math.abs(net), state.settings.base_currency || 'INR');
      return fail(net < 0 ? m.name + ' still owes ' + amt + '. Settle up or delete their expenses first, then you can remove them.'
        : m.name + ' is still owed ' + amt + '. Settle up or delete their expenses first, then you can remove them.', 409);
    }
    store.appendEvent({ group_id: gid, type: 'member_update', actor_id: actorId, payload: { id: mid, left: true, opted_out: true } });
    var prop = personLinkProp(gid, mid);
    var pid = store.props.get(prop) || '';
    var person = loadPerson(store, pid);
    if (person && person.groups[gid] !== undefined) {
      delete person.groups[gid];
      savePerson(store, pid, person);
    }
    if (pid) store.props.set(prop, '');
    return null;
  }

  // Leave: anyone, once their balance is zero (as in Splitwise), so nobody walks off owing.
  // Delete: only the chat's owner; the group is wiped for everyone and the bot leaves the chat.
  // Returns an error answer, or nothing when the change was saved.
  function groupMembership(action, state, gid, actorId, auth, store, http) {
    var mine = state.members[actorId];
    var token = store.props.get('BOT_TOKEN');
    if (action === 'rejoin_group') {
      if (mine && mine.left) store.appendEvent({ group_id: gid, type: 'member_update', actor_id: actorId, payload: { id: actorId, left: false } });
      return null;
    }
    if (action === 'leave_group') {
      if (!mine || mine.left) return null;
      var net = Math.round((Ledger.totals(state)[actorId] || {}).net || 0);
      if (net !== 0) {
        var amt = Money.formatPaise(Math.abs(net), state.settings.base_currency || 'INR');
        return fail(net < 0 ? 'Settle up first: you still owe ' + amt + ' in this group.' : 'Settle up first: you are still owed ' + amt + ' in this group.', 409);
      }
      store.appendEvent({ group_id: gid, type: 'member_update', actor_id: actorId, payload: { id: actorId, left: true, opted_out: true } });
      return null;
    }
    if (!auth || auth.tgStatus !== 'creator') return fail("Only the person who created this Telegram group can delete it.", 403);
    var name = mine ? mine.name : String((auth.user && auth.user.first_name) || 'The owner');
    store.appendEvent({ group_id: gid, type: 'group_deleted', actor_id: actorId, payload: { by_name: name } });
    if (token && /^-?\d+$/.test(gid)) {
      try {
        Telegram.sendMessage(token, gid, '🗑 ' + name + ' deleted this group in SplitBot, with all its expenses. Add me again to start over.', {}, http);
        Telegram.leaveChat(token, gid, http);
      } catch (err) { /* the group is deleted either way */ }
    }
    return null;
  }

  // A link that puts someone in the Telegram group; joining it adds them to the splits (the bot
  // sees the join). A public group's own @link needs nothing; otherwise the bot makes one
  // link once, which needs it to be an admin allowed to invite.
  // The group's invite link, checked with Telegram every time: a saved link dies when the
  // group becomes a supergroup, someone resets the link, or the bot stops being an admin.
  function inviteLink(gid, store, http) {
    var key = 'INVITE_' + gid;
    var token = store.props.get('BOT_TOKEN');
    var chat = Telegram.getChat(token, gid, http);
    var c = (chat && chat.ok && chat.result) || {};
    if (c.username) return { status: 200, body: { ok: true, link: 'https://t.me/' + c.username } };
    var saved = store.props.get(key);
    if (saved) {
      var still = Telegram.editChatInviteLink(token, gid, saved, 'SplitBot', http);
      if (still && still.ok) return { status: 200, body: { ok: true, link: saved } };
      store.props.set(key, '');
    }
    if (c.invite_link) return { status: 200, body: { ok: true, link: c.invite_link } };
    var made = Telegram.createChatInviteLink(token, gid, 'SplitBot', http);
    var link = (made && made.ok && made.result && made.result.invite_link) || '';
    if (!link) {
      var why = String((made && made.description) || '');
      return { status: 409, body: { ok: false, needs_admin: true, error: 'SplitBot has to be an admin of this Telegram group to make an invite link.' + (why ? ' (Telegram: ' + why + ')' : '') } };
    }
    store.props.set(key, link);
    return { status: 200, body: { ok: true, link: link } };
  }

  function handlePost(body, store, http) {
    var data;
    try {
      data = typeof body === 'string' ? JSON.parse(body || '{}') : (body || {});
    } catch (err) {
      return fail('Request body must be JSON');
    }
    var auth = authenticate(data, store, http);
    if (!auth.ok) return { status: auth.status, body: { ok: false, error: auth.error, moved_to: auth.moved_to } };

    var gid = auth.groupId;
    var actorId = String(auth.user.id);
    var action = data.action;
    var groupEvents = store.listEvents(gid);
    var state = Ledger.reduceGroup(groupEvents, gid);
    var cur = state.settings.base_currency || 'INR';

    // Changes the app may send again (saved offline, or a reply lost on a weak connection)
    // carry the app's own id, which becomes the event id: the second copy is skipped, even
    // if the group changed since and the change would no longer pass the checks below.
    var opId = OP_ACTIONS[action] && OP_ID_RE.test(String(data.op_id || '')) ? 'op_' + data.op_id : '';
    if (opId && groupEvents.some(function (e) { return e.event_id === opId; })) {
      return { status: 200, body: withDeviceKey(Object.assign(buildGroupPayload(store, gid, actorId, auth), { duplicate: true }), auth, store) };
    }
    function append(ev) {
      if (opId) {
        ev.event_id = opId;
        ev.unique = true;
      }
      return store.appendEvent(ev);
    }

    // A deleted group takes nothing more, not even changes that waited offline on a phone.
    if (state.deleted) return fail('This group was deleted, so nothing more can be saved in it.', 410);
    if (auth.via === 'person') {
      if (!personStillIn(store, auth, state)) return fail(NOT_IN_GROUP, 403);
      if (/^(invite_link|leave_group|rejoin_group|delete_group|remove_member)$/.test(String(action))) {
        return fail('Ask someone in the Telegram group to do this.', 403);
      }
    }
    if (action === 'person_link') return personLink(state, gid, data, auth, store);

    if (action === 'invite_link') return inviteLink(gid, store, http);

    if (action === 'leave_group' || action === 'rejoin_group' || action === 'delete_group') {
      var lr = groupMembership(action, state, gid, actorId, auth, store, http);
      if (lr) return lr;
    } else if (action === 'add_expense') {
      var add = resolveExpenseInput(data, state, cur, actorId);
      if (add.error) return fail(add.error);
      append({
        group_id: gid,
        type: 'expense',
        actor_id: actorId,
        payload: {
          desc: String(data.desc || '').trim() || 'Expense',
          category: String(data.category || 'general').toLowerCase(),
          amount_paise: add.basePaise,
          orig_amount_paise: add.origPaise,
          orig_currency: add.origCur,
          fx_rate: add.fx,
          payer_id: add.payerId,
          shares: add.shares,
          split_mode: data.split_mode || (Object.keys(add.shares).length === state.memberOrder.length ? 'equal' : 'custom'),
          from_kitty: Boolean(data.from_kitty),
          source: 'miniapp'
        }
      });
    } else if (action === 'edit_expense' && data.event_id) {
      var target = state.expensesById[data.event_id];
      if (!target || target.undone) return fail('That expense no longer exists', 404);
      var editFund = typeof data.from_kitty === 'boolean' ? data.from_kitty : target.from_kitty;
      var ed = resolveExpenseInput(Object.assign({}, data, { from_kitty: editFund }), state, cur, actorId);
      if (ed.error) return fail(ed.error);
      var editPayload = {
        amount_paise: ed.basePaise,
        orig_amount_paise: ed.origPaise,
        orig_currency: ed.origCur,
        fx_rate: ed.fx,
        shares: ed.shares,
        split_mode: data.split_mode || (Object.keys(ed.shares).length === state.memberOrder.length ? 'equal' : 'custom')
      };
      if (data.desc !== undefined && String(data.desc).trim()) editPayload.desc = String(data.desc).trim();
      if (data.category !== undefined && String(data.category).trim()) editPayload.category = String(data.category).toLowerCase();
      if (editFund !== target.from_kitty) editPayload.from_kitty = editFund;
      if (!editFund) editPayload.payer_id = ed.payerId;
      append({ group_id: gid, type: 'edit', actor_id: actorId, ref_event_id: data.event_id, payload: editPayload });
    } else if (action === 'undo' && data.event_id) {
      append({ group_id: gid, type: 'undo', actor_id: actorId, ref_event_id: data.event_id, payload: {} });
    } else if (action === 'bill_claim' && data.bill_id && data.item_id) {
      var claimer = String(data.member_id || actorId);
      if (!state.billsById[data.bill_id]) return fail('Unknown bill', 404);
      if (!isMember(state, claimer)) return fail('Unknown member');
      var claimPayload = { bill_id: data.bill_id, item_id: data.item_id, member_id: claimer };
      // Explicit claimed=true/false makes double taps idempotent instead of toggling twice.
      if (typeof data.claimed === 'boolean') claimPayload.claimed = data.claimed;
      store.appendEvent({ group_id: gid, type: 'bill_claim', actor_id: actorId, ref_event_id: data.bill_id, payload: claimPayload });
    } else if (action === 'bill_finalize' && data.bill_id) {
      var b = state.billsById[data.bill_id];
      if (!b) return fail('Unknown bill', 404);
      if (!b.finalized_event_id) {
        var calc = Ledger.computeBillShares(b);
        if (!Object.keys(calc.shares).length) return fail('Select at least one item');
        var ex = store.appendEvent({
          group_id: gid,
          type: 'expense',
          actor_id: actorId,
          payload: {
            desc: b.merchant,
            category: 'food',
            amount_paise: calc.total_paise,
            orig_amount_paise: calc.total_paise,
            orig_currency: cur,
            fx_rate: 1,
            payer_id: b.payer_id,
            shares: calc.shares,
            split_mode: 'items',
            source: 'photo'
          }
        });
        store.appendEvent({ group_id: gid, type: 'bill_finalize', actor_id: actorId, ref_event_id: b.bill_id, payload: { expense_event_id: ex.event_id } });
      }
    } else if (action === 'confirm_payment') {
      var fromId = String(data.from_id || '');
      var toId = String(data.to_id || '');
      var payPaise = toPaise(data.amount);
      if (!isMember(state, fromId) || !isMember(state, toId) || fromId === toId) return fail('Unknown payer or receiver');
      if (!(payPaise > 0)) return fail('Invalid amount');
      // Same rule as the bot's 👍 button: the person who paid cannot confirm their own payment.
      if (actorId === fromId) return fail('Only the receiver can confirm this payment', 403);
      append({
        group_id: gid,
        type: 'payment',
        actor_id: actorId,
        payload: {
          from_id: fromId,
          to_id: toId,
          amount_paise: payPaise,
          status: 'confirmed',
          confirmed_by: actorId,
          method: 'miniapp'
        }
      });
    } else if (action === 'add_member' && data.name && String(data.name).trim()) {
      var addName = String(data.name).trim();
      // Someone removed earlier under the same name comes back as the same person, with their history.
      var back = state.memberOrder.filter(function (id) {
        var om = state.members[id];
        return om.left && !TG_ID_RE.test(id) && String(om.name || '').trim().toLowerCase() === addName.toLowerCase();
      })[0];
      if (back) {
        store.appendEvent({ group_id: gid, type: 'member_update', actor_id: actorId, payload: { id: back, left: false } });
      } else {
        var offId = 'off_' + addName.toLowerCase().replace(/[^a-z0-9]+/g, '_') + '_' + Math.random().toString(36).slice(2, 5);
        store.appendEvent({ group_id: gid, type: 'member_join', actor_id: actorId, payload: { id: offId, name: addName, upi_id: data.upi_id || '', is_offline: true } });
      }
    } else if (action === 'remove_member') {
      var rm = removeMember(state, gid, data, actorId, store);
      if (rm) return rm;
    } else if (action === 'update_member' && data.member_id) {
      if (!isMember(state, data.member_id)) return fail('Unknown member', 404);
      var upd = { id: String(data.member_id) };
      if (data.upi_id !== undefined) upd.upi_id = data.upi_id;
      if (data.active_days !== undefined) upd.active_days = data.active_days;
      if (Array.isArray(data.rules)) upd.rules = data.rules.map(function (r) { return String(r).toLowerCase().trim(); }).filter(Boolean);
      if (data.add_rule) upd.add_rule = String(data.add_rule);
      if (data.remove_rule) upd.remove_rule = String(data.remove_rule);
      store.appendEvent({ group_id: gid, type: 'member_update', actor_id: actorId, payload: upd });
    } else if (action === 'update_settings' && data.settings && typeof data.settings === 'object') {
      var clean = {};
      Object.keys(EDITABLE_SETTINGS).forEach(function (k) {
        if (data.settings[k] !== undefined && typeof data.settings[k] === EDITABLE_SETTINGS[k]) clean[k] = data.settings[k];
      });
      if (clean.budget_paise !== undefined) {
        if (!isFinite(clean.budget_paise) || clean.budget_paise < 0) return fail('Invalid budget');
        clean.budget_paise = Math.round(clean.budget_paise);
        clean.budget_alert_80_sent = false;
        clean.budget_alert_100_sent = false;
      }
      if (clean.photo !== undefined && clean.photo !== '' && (clean.photo.length > PHOTO_MAX || !PHOTO_RE.test(clean.photo))) {
        return fail('That photo could not be used. Try another one.');
      }
      if (!Object.keys(clean).length) return fail('No editable settings in request');
      store.appendEvent({ group_id: gid, type: 'group_settings', actor_id: actorId, payload: clean });
    } else if (action === 'kitty_add') {
      var kittyMember = String(data.member_id || actorId);
      var kittyPaise = toPaise(data.amount);
      if (!isMember(state, kittyMember)) return fail('Unknown member');
      if (!(kittyPaise > 0)) return fail('Invalid amount');
      store.appendEvent({
        group_id: gid,
        type: 'kitty_add',
        actor_id: actorId,
        payload: { member_id: kittyMember, amount_paise: kittyPaise }
      });
    } else if (action === 'kitty_edit' && data.event_id) {
      var top = state.kitty.contributions[data.event_id];
      if (!top || top.undone) return fail('That top-up no longer exists', 404);
      var newPaise = toPaise(data.amount);
      if (!(newPaise > 0)) return fail('Invalid amount');
      append({ group_id: gid, type: 'kitty_edit', actor_id: actorId, ref_event_id: data.event_id, payload: { amount_paise: newPaise } });
    } else if (action === 'import_csv' && data.csv) {
      var imp = ImportExport.parseSplitwiseCsv(data.csv, state, cur);
      if (imp.error) return fail(imp.error);
      imp.newMembers.forEach(function (nm) {
        store.appendEvent({ group_id: gid, type: 'member_join', actor_id: actorId, payload: nm });
      });
      imp.events.forEach(function (ev) {
        store.appendEvent({ group_id: gid, type: ev.type, actor_id: actorId, ts: ev.ts, payload: ev.payload });
      });
    } else {
      return fail('Unknown action');
    }

    // Rewriting the Expenses/Balances tabs takes a second or more; the app should not wait.
    // They are rebuilt by the next bot message, the nightly run, or when the Sheet is opened.
    store.props.set('TABS_DIRTY', '1');
    return { status: 200, body: withDeviceKey(buildGroupPayload(store, gid, actorId, auth), auth, store) };
  }

  return {
    authenticate: authenticate,
    buildGroupPayload: buildGroupPayload,
    handleGet: handleGet,
    handlePost: handlePost,
    signDeviceKey: signDeviceKey,
    verifyDeviceKey: verifyDeviceKey
  };
})();

if (typeof module !== 'undefined') module.exports = Api;
