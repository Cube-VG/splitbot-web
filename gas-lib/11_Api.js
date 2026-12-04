/**
 * Mini App JSON API handler. Validates Telegram initData HMAC + getChatMember
 * before reading or mutating any group state.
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
}

var Api = (function () {
  var EDITABLE_SETTINGS = {
    title: 'string',
    simplify: 'boolean',
    nightly_summary: 'boolean',
    trip_mode: 'boolean',
    budget_paise: 'number'
  };

  function authenticate(params, store, http) {
    var botToken = store.props.get('BOT_TOKEN');
    var groupId = String((params && params.group) || '');
    if (!groupId) return { ok: false, status: 400, error: 'Missing group parameter' };

    if (store.props.get('ALLOW_DEMO_API') === 'true' && String(params.demo) === '1') {
      return { ok: true, groupId: groupId, user: { id: params.uid || 'u_demo', first_name: 'Demo' } };
    }

    var initData = params.initData || '';
    if (!initData) {
      return { ok: false, status: 401, error: 'Open SplitBot from Telegram so it can check who you are (no Telegram login data was sent).' };
    }
    var verified = Telegram.verifyInitData(initData, botToken, 86400);
    if (!verified.ok || !verified.user) {
      return { ok: false, status: 401, error: verified.reason || 'Unauthorized' };
    }

    // Asking Telegram costs a round trip on every load, so a "yes" is remembered for 6 hours.
    var memberKey = 'mbr_' + groupId + '_' + verified.user.id;
    if (store.cache && store.cache.get(memberKey)) return { ok: true, groupId: groupId, user: verified.user };
    var memberCheck = Telegram.getChatMember(botToken, groupId, verified.user.id, http);
    var status = memberCheck && memberCheck.ok && memberCheck.result && memberCheck.result.status;
    if (!status || status === 'left' || status === 'kicked') {
      return { ok: false, status: 403, error: 'Not a member of this Telegram group' };
    }
    joinOnOpen(store, groupId, verified.user);
    if (store.cache) store.cache.put(memberKey, '1', 21600);
    return { ok: true, groupId: groupId, user: verified.user };
  }

  // Opening the app from the group puts the person in its splits, like writing there does.
  function joinOnOpen(store, groupId, user) {
    var uid = String(user.id);
    if (!/^\d+$/.test(uid)) return;
    var st = Ledger.reduceGroup(store.listEvents(groupId), groupId);
    var m = st.members[uid];
    if (m && !m.left) return;
    var name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim() || user.username || 'User ' + uid;
    store.appendEvent(m
      ? { group_id: groupId, type: 'member_update', actor_id: uid, payload: { id: uid, left: false } }
      : { group_id: groupId, type: 'member_join', actor_id: uid, payload: { id: uid, name: name, username: user.username || '' } });
    if (store.rebuildTabs) store.rebuildTabs();
  }

  function buildGroupPayload(store, groupId, actorId) {
    var allEvents = store.listEvents();
    var state = Ledger.reduceGroup(allEvents, groupId);
    var totals = Ledger.totals(state);
    var simplified = Simplify.settlePlan(state, true);
    var direct = Simplify.settlePlan(state, false);
    var whyMap = {};
    simplified.forEach(function (p) {
      whyMap[p.from + '->' + p.to] = Simplify.explainPayment(p, state);
    });

    // Only the caller's own cross-group totals: other people's balances in
    // groups the caller is not part of must not leak through this endpoint.
    var actorKey = String(actorId || '');
    var allCross = Ledger.crossGroupTotals(allEvents);
    var crossGroup = {};
    if (actorKey && allCross[actorKey]) crossGroup[actorKey] = allCross[actorKey];

    return {
      ok: true,
      group_id: groupId,
      actor_id: actorKey,
      settings: state.settings,
      members: state.memberOrder.map(function (id) { return state.members[id]; }),
      expenses: Ledger.activeExpenses(state).reverse(),
      payments: Ledger.activePayments(state).reverse(),
      totals: totals,
      simplified_debts: simplified,
      direct_debts: direct,
      why_map: whyMap,
      kitty: state.kitty,
      bills: Object.keys(state.billsById).map(function (id) { return state.billsById[id]; }),
      recurring: Object.keys(state.recurringById).map(function (id) { return state.recurringById[id]; }),
      report: ImportExport.buildSummaryReport(state),
      cross_group: crossGroup,
      pay_page_url: store.props.get('PAY_PAGE_URL')
    };
  }

  function handleGet(queryParams, store, http) {
    var auth = authenticate(queryParams || {}, store, http);
    if (!auth.ok) return { status: auth.status, body: { ok: false, error: auth.error } };

    var action = (queryParams && queryParams.action) || 'state';
    if (action === 'export_csv') {
      var st = Ledger.reduceGroup(store.listEvents(auth.groupId), auth.groupId);
      return { status: 200, body: { ok: true, csv: ImportExport.exportGroupCsv(st) } };
    }
    if (action !== 'state') return fail('Unknown action');
    return { status: 200, body: buildGroupPayload(store, auth.groupId, auth.user.id) };
  }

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

  function handlePost(body, store, http) {
    var data;
    try {
      data = typeof body === 'string' ? JSON.parse(body || '{}') : (body || {});
    } catch (err) {
      return fail('Request body must be JSON');
    }
    var auth = authenticate(data, store, http);
    if (!auth.ok) return { status: auth.status, body: { ok: false, error: auth.error } };

    var gid = auth.groupId;
    var actorId = String(auth.user.id);
    var action = data.action;
    var state = Ledger.reduceGroup(store.listEvents(gid), gid);
    var cur = state.settings.base_currency || 'INR';

    if (action === 'add_expense') {
      var add = resolveExpenseInput(data, state, cur, actorId);
      if (add.error) return fail(add.error);
      store.appendEvent({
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
      var ed = resolveExpenseInput(Object.assign({ from_kitty: target.from_kitty }, data), state, cur, actorId);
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
      if (!target.from_kitty) editPayload.payer_id = ed.payerId;
      store.appendEvent({ group_id: gid, type: 'edit', actor_id: actorId, ref_event_id: data.event_id, payload: editPayload });
    } else if (action === 'undo' && data.event_id) {
      store.appendEvent({ group_id: gid, type: 'undo', actor_id: actorId, ref_event_id: data.event_id, payload: {} });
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
      store.appendEvent({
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
      var offId = 'off_' + String(data.name).toLowerCase().replace(/[^a-z0-9]+/g, '_') + '_' + Math.random().toString(36).slice(2, 5);
      store.appendEvent({ group_id: gid, type: 'member_join', actor_id: actorId, payload: { id: offId, name: String(data.name).trim(), upi_id: data.upi_id || '', is_offline: true } });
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
    return { status: 200, body: buildGroupPayload(store, gid, actorId) };
  }

  return {
    authenticate: authenticate,
    buildGroupPayload: buildGroupPayload,
    handleGet: handleGet,
    handlePost: handlePost
  };
})();

if (typeof module !== 'undefined') module.exports = Api;
