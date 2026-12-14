/**
 * Append-only event ledger and pure state reducer for a Telegram group.
 * Nothing is mutated in place; undo, edit, restore, kitty, bills, and recurring
 * rules all reduce deterministically from Events rows.
 */
if (typeof Money === 'undefined' && typeof require === 'function') {
  var Money = require('./01_Money.js');
}

var Ledger = (function () {
  var DEFAULT_SETTINGS = {
    title: '',
    simplify: true,
    nightly_summary: true,
    hear_all_voice: false,
    base_currency: 'INR',
    budget_paise: 0,
    budget_alert_80_sent: false,
    budget_alert_100_sent: false,
    trip_mode: false,
    trip_day: 1,
    trip_closed: false,
    confirm_over_paise: 500000,
    kitty_holder_id: ''
  };

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function defaultMember(id) {
    return {
      id: String(id),
      name: String(id),
      username: '',
      private_chat_id: '',
      is_offline: false,
      upi_id: '',
      active_days: null,
      rules: [],
      // Left the Telegram chat: kept for their balance, no longer in "everyone" splits.
      left: false,
      // Someone tagged in the chat whose account the bot hasn't seen yet. They count as
      // in the group; the first time they show up, a member_link makes them this person.
      in_chat: false
    };
  }

  // member_link {from, to}: the placeholder "from" (someone tagged or named before the bot
  // saw them) is the Telegram account "to". Every event about "from", before or after the
  // link, counts as "to". An undone link counts for nothing.
  function linkAliases(events, gid, isUndone) {
    var alias = null;
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (!ev || ev.type !== 'member_link' || String(ev.group_id) !== gid || isUndone(ev.event_id)) continue;
      var p = typeof ev.payload === 'object' && ev.payload ? ev.payload : {};
      if (!hasId(p.from) || !hasId(p.to) || String(p.from) === String(p.to)) continue;
      alias = alias || {};
      alias[String(p.from)] = String(p.to);
    }
    if (!alias) return null;
    Object.keys(alias).forEach(function (k) {
      var v = alias[k];
      for (var hop = 0; hop < 10 && alias[v] && alias[v] !== k; hop++) v = alias[v];
      alias[k] = v;
    });
    return alias;
  }

  // A copy of v with every id in alias swapped, as values and as keys. Two keys that become
  // one (a share under both names) add up.
  function aliasIds(v, alias) {
    if (typeof v === 'string') return Object.prototype.hasOwnProperty.call(alias, v) ? alias[v] : v;
    if (Array.isArray(v)) {
      var arr = [];
      v.forEach(function (x) {
        var y = aliasIds(x, alias);
        if (typeof y !== 'string' || arr.indexOf(y) === -1 || y === x) arr.push(y);
      });
      return arr;
    }
    if (!v || typeof v !== 'object') return v;
    var out = {};
    Object.keys(v).forEach(function (k) {
      var nk = Object.prototype.hasOwnProperty.call(alias, k) ? alias[k] : k;
      var nv = aliasIds(v[k], alias);
      out[nk] = Object.prototype.hasOwnProperty.call(out, nk) && typeof out[nk] === 'number' && typeof nv === 'number' ? out[nk] + nv : nv;
    });
    return out;
  }

  function aliasEvent(ev, alias) {
    var copy = {};
    Object.keys(ev).forEach(function (k) { copy[k] = ev[k]; });
    copy.actor_id = aliasIds(ev.actor_id, alias);
    if (ev.payload && typeof ev.payload === 'object') copy.payload = aliasIds(ev.payload, alias);
    return copy;
  }

  // The placeholders a Telegram account could be: the one tagged with their @username
  // (certain), else every placeholder named exactly their first or full name.
  function linkCandidates(state, user) {
    var uname = String((user && user.username) || '').toLowerCase();
    var first = String((user && user.first_name) || '').trim().toLowerCase().replace(/\s+/g, ' ');
    var full = [user && user.first_name, user && user.last_name].filter(Boolean).join(' ').trim().toLowerCase().replace(/\s+/g, ' ');
    var byUsername = [];
    var byName = [];
    state.memberOrder.forEach(function (id) {
      var m = state.members[id];
      if (!m || !m.is_offline || m.left || /^-?\d+$/.test(id)) return;
      var mu = String(m.username || '').replace(/^@/, '').toLowerCase();
      if (mu) {
        if (uname && mu === uname) byUsername.push(id);
        return;
      }
      var mn = String(m.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (mn && (mn === full || mn === first)) byName.push(id);
    });
    if (byUsername.length) return { ids: [byUsername[0]], how: 'username' };
    return { ids: byName, how: 'name' };
  }

  function hasId(v) {
    return v !== undefined && v !== null && v !== '';
  }

  /**
   * Resolves every undo/restore event (in ledger order) to its final effect on a
   * target event id. "Undo" of an undo (or restore) event flips that event's effect,
   * so undo → undo-of-undo restores the original; repeated undos are idempotent.
   * `effectOf` (optional) is filled with what each undo/restore event did.
   */
  function resolveUndoState(events, gid, effectOf) {
    effectOf = effectOf || {}; // undo/restore event id -> { target, undone }
    var finalState = {}; // target event id -> undone boolean
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (!ev || String(ev.group_id) !== gid) continue;
      if (ev.type !== 'undo' && ev.type !== 'restore') continue;
      if (!hasId(ev.ref_event_id)) continue;
      if (hasId(ev.event_id) && effectOf[String(ev.event_id)]) continue; // duplicated row
      var ref = String(ev.ref_event_id);
      var effect;
      if (effectOf[ref]) {
        effect = { target: effectOf[ref].target, undone: ev.type === 'undo' ? !effectOf[ref].undone : false };
      } else {
        effect = { target: ref, undone: ev.type === 'undo' };
      }
      if (hasId(ev.event_id)) effectOf[String(ev.event_id)] = effect;
      finalState[effect.target] = effect.undone;
    }
    return finalState;
  }

  /**
   * Makes an expense's shares integer paise that add up to its amount exactly, so
   * every expense is zero-sum. Mismatched shares (FX rounding, an edit that changed
   * only the amount) are rescaled in proportion; an expense with no usable shares is
   * borne entirely by whoever paid for it.
   */
  function normalizeShares(exp, ownerId) {
    exp.amount_paise = Math.round(Number(exp.amount_paise) || 0);
    var ids = Object.keys(exp.shares || {});
    var shares = {};
    var sum = 0;
    for (var i = 0; i < ids.length; i++) {
      var v = Math.round(Number(exp.shares[ids[i]]));
      if (!isFinite(v)) continue;
      shares[ids[i]] = v;
      sum += v;
    }
    if (sum !== exp.amount_paise) {
      var weights = {};
      var sumW = 0;
      var sIds = Object.keys(shares);
      for (var j = 0; j < sIds.length; j++) {
        weights[sIds[j]] = Math.abs(shares[sIds[j]]);
        sumW += weights[sIds[j]];
      }
      if (sumW > 0) {
        shares = Money.splitByWeights(exp.amount_paise, weights);
      } else if (ownerId) {
        shares = {};
        shares[ownerId] = exp.amount_paise;
      }
    }
    exp.shares = shares;
  }

  /** What an edit event changes on an expense, as { f, from, to } pairs, for the activity record. */
  function editChanges(exp, p) {
    var out = [];
    if (p.desc !== undefined && p.desc !== exp.desc) out.push({ f: 'desc', from: exp.desc, to: p.desc });
    if (p.category !== undefined && String(p.category).toLowerCase() !== exp.category) {
      out.push({ f: 'category', from: exp.category, to: String(p.category).toLowerCase() });
    }
    var newAmount = p.amount_paise !== undefined ? Number(p.amount_paise) || 0 : exp.amount_paise;
    if (newAmount !== exp.amount_paise) out.push({ f: 'amount', from: exp.amount_paise, to: newAmount });
    if (p.payer_id !== undefined && String(p.payer_id || '') !== exp.payer_id) {
      out.push({ f: 'payer', from: exp.payer_id, to: String(p.payer_id || '') });
    }
    if (p.shares !== undefined) {
      var newShares = p.shares || {};
      var before = Object.keys(exp.shares).sort();
      var after = Object.keys(newShares).sort();
      if (before.join() !== after.join()) out.push({ f: 'people', from: before, to: after });
      else if (newAmount === exp.amount_paise && before.some(function (k) { return Number(exp.shares[k]) !== Number(newShares[k]); })) {
        out.push({ f: 'split' });
      }
    }
    return out;
  }

  function reduceGroup(events, groupId) {
    var gid = String(groupId);
    events = events || [];
    // Deleting a group wipes it for everyone: only rows after its last delete count. The rows
    // stay in the Sheet. With nothing after the delete the group is gone; adding the bot to
    // the chat again starts it from empty.
    var deletedEv = null;
    for (var d = events.length - 1; d >= 0; d--) {
      if (events[d] && events[d].type === 'group_deleted' && String(events[d].group_id) === gid) {
        deletedEv = events[d];
        events = events.slice(d + 1);
        break;
      }
    }
    var state = {
      group_id: gid,
      members: {},
      memberOrder: [],
      settings: clone(DEFAULT_SETTINGS),
      expensesById: {},
      expenseOrder: [],
      paymentsById: {},
      paymentOrder: [],
      kitty: {
        total_in_paise: 0,
        total_spent_paise: 0,
        balance_paise: 0,
        contributions: {},
        holder_id: ''
      },
      billsById: {},
      recurringById: {},
      lastReminderTs: 0,
      lastSettleTs: 0,
      // Who did what, in sheet order. Built from the append-only Events rows, so nothing
      // done in the app or bot (a delete included) can remove a line from it.
      activity: [],
      deleted: null
    };
    if (deletedEv && !events.some(function (e) { return e && String(e.group_id) === gid; })) {
      var dp = deletedEv.payload && typeof deletedEv.payload === 'object' ? deletedEv.payload : {};
      state.deleted = { ts: Number(deletedEv.ts) || 0, by: String(deletedEv.actor_id || ''), by_name: String(dp.by_name || '') };
    }

    var undoEffects = {};
    var undoState = resolveUndoState(events, gid, undoEffects);
    function isUndone(eventId) {
      return undoState[String(eventId)] === true;
    }
    var alias = linkAliases(events, gid, isUndone);

    function ensureMember(id, fallbackName) {
      var sid = String(id);
      if (!state.members[sid]) {
        state.members[sid] = defaultMember(sid);
        if (fallbackName) state.members[sid].name = fallbackName;
        state.memberOrder.push(sid);
      }
      return state.members[sid];
    }

    function note(ev, evId, act, details) {
      state.activity.push(Object.assign({ id: evId, ts: ev.ts, by: String(ev.actor_id || ''), act: act }, details));
    }
    var editTarget = {}; // edit event id -> expense id

    var seenIds = {};
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (!ev || String(ev.group_id) !== gid) continue;
      var p = typeof ev.payload === 'object' && ev.payload ? ev.payload : {};
      // A row appended twice (retry, copy-paste) must not count twice.
      var evId = hasId(ev.event_id) ? String(ev.event_id) : '__row_' + i;
      if (seenIds[evId]) continue;
      seenIds[evId] = true;
      if (alias) {
        ev = aliasEvent(ev, alias);
        p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
      }

      switch (ev.type) {
        case 'member_join': {
          var joinId = hasId(p.id) ? p.id : ev.actor_id;
          if (!hasId(joinId)) break;
          var wasIn = state.members[String(joinId)] && !state.members[String(joinId)].left;
          var m = ensureMember(joinId, p.name);
          if (p.name) m.name = p.name;
          if (p.username !== undefined) m.username = p.username || '';
          if (p.private_chat_id) m.private_chat_id = String(p.private_chat_id);
          if (typeof p.is_offline === 'boolean') m.is_offline = p.is_offline;
          if (typeof p.in_chat === 'boolean') m.in_chat = p.in_chat;
          m.left = p.left === true;
          if (p.upi_id !== undefined) m.upi_id = String(p.upi_id || '').trim();
          if (p.active_days !== undefined) m.active_days = p.active_days;
          if (Array.isArray(p.rules)) m.rules = p.rules.slice();
          if (!state.settings.kitty_holder_id && !m.is_offline) {
            state.settings.kitty_holder_id = m.id;
          }
          if (!m.left && !wasIn) note(ev, evId, 'member_join', { member_id: m.id });
          break;
        }
        case 'member_link': {
          if (isUndone(ev.event_id) || !hasId(p.to)) break;
          var linked = ensureMember(p.to, p.name);
          if (p.name) linked.name = p.name;
          if (p.username !== undefined) linked.username = p.username || '';
          linked.is_offline = false;
          linked.in_chat = false;
          linked.left = false;
          if (!state.settings.kitty_holder_id) state.settings.kitty_holder_id = linked.id;
          break;
        }
        case 'member_update': {
          var updId = hasId(p.id) ? p.id : ev.actor_id;
          if (!hasId(updId)) break;
          var target = ensureMember(updId, p.name);
          if (p.name) target.name = p.name;
          if (p.username !== undefined) target.username = p.username || '';
          if (typeof p.is_offline === 'boolean') target.is_offline = p.is_offline;
          if (typeof p.in_chat === 'boolean') target.in_chat = p.in_chat;
          if (typeof p.left === 'boolean') {
            if (p.left !== target.left) note(ev, evId, p.left ? 'member_leave' : 'member_join', { member_id: target.id });
            target.left = p.left;
            // Left from the app: writing in the chat no longer puts them back, only Rejoin does.
            target.opted_out = p.left && p.opted_out === true;
          }
          if (p.upi_id !== undefined) target.upi_id = String(p.upi_id || '').trim();
          if (p.private_chat_id) target.private_chat_id = String(p.private_chat_id);
          if (p.active_days !== undefined) target.active_days = p.active_days;
          if (Array.isArray(p.rules)) target.rules = p.rules.slice();
          if (p.add_rule) {
            var rule = String(p.add_rule).toLowerCase().trim();
            if (rule && target.rules.indexOf(rule) === -1) target.rules.push(rule);
          }
          if (p.remove_rule) {
            var remRule = String(p.remove_rule).toLowerCase().trim();
            target.rules = target.rules.filter(function (r) { return r !== remRule; });
          }
          break;
        }
        case 'group_settings': {
          var keys = Object.keys(p);
          var shown = keys.filter(function (key) { return !/_sent$/.test(key); });
          if (shown.length && ev.actor_id !== 'bot') note(ev, evId, 'settings', { keys: shown });
          for (var k = 0; k < keys.length; k++) {
            state.settings[keys[k]] = p[keys[k]];
          }
          if (p.trip_closed === true) state.lastSettleTs = ev.ts || Date.now();
          break;
        }
        case 'expense': {
          var exp = {
            event_id: evId,
            ts: ev.ts,
            actor_id: String(ev.actor_id || p.payer_id || ''),
            desc: p.desc || 'Expense',
            category: String(p.category || 'general').toLowerCase(),
            amount_paise: Number(p.amount_paise) || 0,
            orig_amount_paise: p.orig_amount_paise || Number(p.amount_paise) || 0,
            orig_currency: p.orig_currency || state.settings.base_currency || 'INR',
            fx_rate: p.fx_rate || 1,
            // No explicit payer: whoever logged it paid ("I paid" is the default).
            payer_id: hasId(p.payer_id) ? String(p.payer_id)
              : (!p.from_kitty && hasId(ev.actor_id) && ev.actor_id !== 'bot' ? String(ev.actor_id) : ''),
            shares: clone(p.shares || {}),
            split_mode: p.split_mode || 'equal',
            trip_day: p.trip_day || state.settings.trip_day || 1,
            source: p.source || 'text',
            from_kitty: Boolean(p.from_kitty),
            msg_id: p.msg_id || null,
            recurring_id: p.recurring_id || null,
            run_date: p.run_date || null,
            undone: false,
            edit_count: 0
          };
          if (exp.payer_id && !exp.from_kitty) ensureMember(exp.payer_id);
          var shareIds = Object.keys(exp.shares);
          for (var s = 0; s < shareIds.length; s++) ensureMember(shareIds[s]);
          state.expensesById[evId] = exp;
          state.expenseOrder.push(evId);
          note(ev, evId, 'expense_add', {
            desc: exp.desc, amount_paise: exp.amount_paise, payer_id: exp.payer_id,
            from_kitty: exp.from_kitty, people: shareIds.length
          });
          break;
        }
        case 'edit': {
          var orig = state.expensesById[ev.ref_event_id];
          if (orig) {
            editTarget[evId] = orig.event_id;
            var changes = editChanges(orig, p);
            if (changes.length) note(ev, evId, 'expense_edit', { desc: orig.desc, changes: changes });
          }
          if (!orig || isUndone(evId)) break;
          var changed = false;
          if (p.msg_id !== undefined) orig.msg_id = p.msg_id;
          if (p.desc !== undefined) { orig.desc = p.desc; changed = true; }
          if (p.category !== undefined) { orig.category = String(p.category).toLowerCase(); changed = true; }
          if (p.amount_paise !== undefined) {
            var newAmount = Number(p.amount_paise) || 0;
            // Amount-only edit keeps the same split proportions.
            if (p.shares === undefined && newAmount !== orig.amount_paise) {
              orig.shares = Money.splitByWeights(newAmount, orig.shares);
            }
            orig.amount_paise = newAmount;
            changed = true;
          }
          if (p.orig_amount_paise !== undefined) { orig.orig_amount_paise = Number(p.orig_amount_paise); changed = true; }
          if (p.orig_currency !== undefined) { orig.orig_currency = p.orig_currency; changed = true; }
          if (p.fx_rate !== undefined) { orig.fx_rate = p.fx_rate; changed = true; }
          if (p.payer_id !== undefined) {
            orig.payer_id = hasId(p.payer_id) ? String(p.payer_id) : '';
            changed = true;
          }
          if (p.shares !== undefined) {
            orig.shares = clone(p.shares || {});
            var editIds = Object.keys(orig.shares);
            for (var ei = 0; ei < editIds.length; ei++) ensureMember(editIds[ei]);
            changed = true;
          }
          if (p.split_mode !== undefined) { orig.split_mode = p.split_mode; changed = true; }
          if (p.from_kitty !== undefined) { orig.from_kitty = Boolean(p.from_kitty); changed = true; }
          if (orig.payer_id && !orig.from_kitty) ensureMember(orig.payer_id);
          if (changed) orig.edit_count += 1;
          break;
        }
        case 'undo':
        case 'restore': {
          // Their effect is resolved up front by resolveUndoState; here they only go on record.
          var eff = undoEffects[evId];
          if (!eff) break;
          var verb = eff.undone ? 'delete' : 'restore';
          var tid = eff.target;
          if (state.expensesById[tid]) {
            var te = state.expensesById[tid];
            note(ev, evId, 'expense_' + verb, { desc: te.desc, amount_paise: te.amount_paise });
          } else if (state.paymentsById[tid]) {
            var tp = state.paymentsById[tid];
            note(ev, evId, 'payment_' + verb, { from_id: tp.from_id, to_id: tp.to_id, amount_paise: tp.amount_paise });
          } else if (state.kitty.contributions[tid]) {
            var tk = state.kitty.contributions[tid];
            note(ev, evId, 'kitty_' + verb, { member_id: tk.member_id, amount_paise: tk.amount_paise });
          } else if (editTarget[tid]) {
            note(ev, evId, eff.undone ? 'edit_undo' : 'edit_restore', { desc: state.expensesById[editTarget[tid]].desc });
          }
          break;
        }
        case 'payment': {
          if (!hasId(p.from_id) || !hasId(p.to_id)) break;
          var pay = {
            event_id: evId,
            ts: ev.ts,
            from_id: String(p.from_id),
            to_id: String(p.to_id),
            amount_paise: Math.round(Number(p.amount_paise) || 0),
            status: p.status === 'confirmed' ? 'confirmed' : 'pending',
            confirmed_by: p.confirmed_by || '',
            method: p.method || 'manual',
            msg_id: p.msg_id || null,
            undone: false
          };
          ensureMember(pay.from_id);
          ensureMember(pay.to_id);
          state.paymentsById[evId] = pay;
          state.paymentOrder.push(evId);
          note(ev, evId, 'payment_add', { from_id: pay.from_id, to_id: pay.to_id, amount_paise: pay.amount_paise });
          break;
        }
        case 'payment_confirm': {
          var targetPay = state.paymentsById[ev.ref_event_id];
          if (targetPay) note(ev, evId, 'payment_confirm', { from_id: targetPay.from_id, to_id: targetPay.to_id, amount_paise: targetPay.amount_paise });
          if (targetPay && !isUndone(targetPay.event_id)) {
            targetPay.status = 'confirmed';
            targetPay.confirmed_by = String(p.confirmed_by || ev.actor_id || targetPay.to_id);
          }
          break;
        }
        case 'kitty_add': {
          var kittyMember = hasId(p.member_id) ? p.member_id : ev.actor_id;
          if (!hasId(kittyMember)) break;
          var mid = String(kittyMember);
          ensureMember(mid);
          state.kitty.contributions[evId] = {
            event_id: evId,
            ts: ev.ts,
            member_id: mid,
            holder_hint: String(p.holder_id || state.settings.kitty_holder_id || mid),
            amount_paise: Math.round(Number(p.amount_paise) || 0),
            undone: false
          };
          note(ev, evId, 'kitty_add', { member_id: mid, amount_paise: state.kitty.contributions[evId].amount_paise });
          break;
        }
        case 'kitty_edit': {
          var kt = state.kitty.contributions[ev.ref_event_id];
          var kAmt = Math.round(Number(p.amount_paise) || 0);
          if (!kt || !(kAmt > 0) || kAmt === kt.amount_paise) break;
          note(ev, evId, 'kitty_edit', { member_id: kt.member_id, from: kt.amount_paise, amount_paise: kAmt });
          kt.amount_paise = kAmt;
          break;
        }
        case 'bill_session': {
          var bill = {
            bill_id: evId,
            ts: ev.ts,
            merchant: p.merchant || 'Bill',
            currency: p.currency || state.settings.base_currency || 'INR',
            fx_rate: p.fx_rate || 1,
            total_paise: Number(p.total_paise) || 0,
            tax_paise: Number(p.tax_paise) || 0,
            payer_id: String(p.payer_id || ev.actor_id),
            items: clone(p.items || []),
            finalized_event_id: p.finalized_event_id || null,
            msg_id: p.msg_id || null
          };
          for (var bi = 0; bi < bill.items.length; bi++) {
            if (!Array.isArray(bill.items[bi].claimed_by)) bill.items[bi].claimed_by = [];
          }
          state.billsById[bill.bill_id] = bill;
          break;
        }
        case 'bill_claim': {
          var b = state.billsById[p.bill_id || ev.ref_event_id];
          // Once a bill is saved as an expense, late taps must not drift from that expense.
          if (b && !b.finalized_event_id) {
            var uid = String(p.member_id || ev.actor_id);
            ensureMember(uid);
            for (var it = 0; it < b.items.length; it++) {
              if (String(b.items[it].id) === String(p.item_id)) {
                var idx = b.items[it].claimed_by.indexOf(uid);
                var want = typeof p.claimed === 'boolean' ? p.claimed : idx === -1;
                if (want && idx === -1) b.items[it].claimed_by.push(uid);
                if (!want && idx !== -1) b.items[it].claimed_by.splice(idx, 1);
              }
            }
          }
          break;
        }
        case 'bill_finalize': {
          var bf = state.billsById[ev.ref_event_id];
          if (bf) bf.finalized_event_id = p.expense_event_id || null;
          break;
        }
        case 'recurring_set': {
          var rid = p.recurring_id || evId;
          var prev = state.recurringById[rid] || null;
          // Partial updates (e.g. only { recurring_id, active: false }) keep earlier fields.
          var pick = function (key, fallback) {
            if (p[key] !== undefined && p[key] !== null) return p[key];
            return prev ? prev[key] : fallback;
          };
          state.recurringById[rid] = {
            recurring_id: rid,
            desc: pick('desc', 'Recurring'),
            category: String(pick('category', 'bills')).toLowerCase(),
            amount_paise: Number(pick('amount_paise', 0)) || 0,
            payer_id: String(pick('payer_id', ev.actor_id)),
            shares_spec: pick('shares_spec', { mode: 'all', ids: [] }),
            interval: pick('interval', 'monthly'),
            day_of_month: pick('day_of_month', 1),
            day_of_week: typeof p.day_of_week === 'number' ? p.day_of_week : (prev ? prev.day_of_week : 1),
            active: p.active !== undefined ? p.active !== false : (prev ? prev.active : true)
          };
          break;
        }
        case 'reminder_sent': {
          state.lastReminderTs = Math.max(state.lastReminderTs, ev.ts || 0);
          break;
        }
      }
    }

    // Apply final undo/restore state.
    var undoIds = Object.keys(undoState);
    for (var u = 0; u < undoIds.length; u++) {
      var uid2 = undoIds[u];
      var flag = undoState[uid2];
      if (state.expensesById[uid2]) state.expensesById[uid2].undone = flag;
      else if (state.paymentsById[uid2]) state.paymentsById[uid2].undone = flag;
      else if (state.kitty.contributions[uid2]) state.kitty.contributions[uid2].undone = flag;
    }

    // Kitty holder: the group setting, else whoever held the first (not undone) top-up,
    // else the first member. Undoing a top-up therefore behaves exactly like removing it.
    var contribIds = Object.keys(state.kitty.contributions);
    var hasKittyExpense = state.expenseOrder.some(function (id) { return state.expensesById[id].from_kitty; });
    var holderId = state.settings.kitty_holder_id || '';
    for (var hi = 0; !holderId && hi < contribIds.length; hi++) {
      var hc = state.kitty.contributions[contribIds[hi]];
      if (!hc.undone) holderId = hc.holder_hint;
    }
    if (!holderId && (contribIds.length || hasKittyExpense) && state.memberOrder.length) {
      holderId = state.memberOrder[0];
    }
    if (holderId) ensureMember(holderId);

    for (var ni = 0; ni < state.expenseOrder.length; ni++) {
      var ne = state.expensesById[state.expenseOrder[ni]];
      // e.g. a kitty expense edited to from_kitty:false without naming a payer.
      if (!ne.from_kitty && !ne.payer_id && ne.actor_id && ne.actor_id !== 'bot') {
        ne.payer_id = ne.actor_id;
        ensureMember(ne.payer_id);
      }
      normalizeShares(ne, ne.from_kitty ? holderId : ne.payer_id);
    }

    // Compute kitty totals from active contributions and active kitty expenses.
    var perMemberKitty = {};
    for (var ci = 0; ci < contribIds.length; ci++) {
      var c = state.kitty.contributions[contribIds[ci]];
      if (c.undone) continue;
      state.kitty.total_in_paise += c.amount_paise;
      perMemberKitty[c.member_id] = (perMemberKitty[c.member_id] || 0) + c.amount_paise;
    }
    for (var ei2 = 0; ei2 < state.expenseOrder.length; ei2++) {
      var ex = state.expensesById[state.expenseOrder[ei2]];
      if (!ex.undone && ex.from_kitty) {
        state.kitty.total_spent_paise += ex.amount_paise;
      }
    }
    state.kitty.balance_paise = state.kitty.total_in_paise - state.kitty.total_spent_paise;
    state.kitty.holder_id = holderId;
    state.kitty.perMember = perMemberKitty;

    return state;
  }

  function activeExpenses(state) {
    var out = [];
    for (var i = 0; i < state.expenseOrder.length; i++) {
      var e = state.expensesById[state.expenseOrder[i]];
      if (e && !e.undone) out.push(e);
    }
    return out;
  }

  function activePayments(state) {
    var out = [];
    for (var i = 0; i < state.paymentOrder.length; i++) {
      var p = state.paymentsById[state.paymentOrder[i]];
      if (p && !p.undone) out.push(p);
    }
    return out;
  }

  function totalSpentPaise(state) {
    var list = activeExpenses(state);
    var sum = 0;
    for (var i = 0; i < list.length; i++) sum += list[i].amount_paise;
    return sum;
  }

  function totals(state) {
    var map = {};
    function row(id) {
      var sid = String(id);
      if (!map[sid]) {
        map[sid] = {
          id: sid,
          paid: 0,
          share: 0,
          sent: 0,
          received: 0,
          kitty_in: 0,
          kitty_held_unspent: 0,
          net: 0
        };
      }
      return map[sid];
    }

    for (var m = 0; m < state.memberOrder.length; m++) {
      row(state.memberOrder[m]);
    }

    var exps = activeExpenses(state);
    for (var i = 0; i < exps.length; i++) {
      var e = exps[i];
      // With nobody to credit there is no debt (Simplify.directDebts skips these too).
      if (!(e.from_kitty ? state.kitty.holder_id : e.payer_id)) continue;
      if (!e.from_kitty) {
        row(e.payer_id).paid += e.amount_paise;
      }
      var shareIds = Object.keys(e.shares);
      for (var s = 0; s < shareIds.length; s++) {
        row(shareIds[s]).share += e.shares[shareIds[s]];
      }
    }

    // Kitty contributions credit the contributor; leftover unspent kitty is owed back by holder.
    var kittyMembers = Object.keys(state.kitty.perMember || {});
    for (var k = 0; k < kittyMembers.length; k++) {
      var km = kittyMembers[k];
      row(km).kitty_in += state.kitty.perMember[km];
    }
    if (state.kitty.balance_paise !== 0 && state.kitty.holder_id) {
      row(state.kitty.holder_id).kitty_held_unspent += state.kitty.balance_paise;
    }

    var pays = activePayments(state);
    for (var p = 0; p < pays.length; p++) {
      var pay = pays[p];
      if (pay.status !== 'confirmed') continue;
      row(pay.from_id).sent += pay.amount_paise;
      row(pay.to_id).received += pay.amount_paise;
    }

    var allIds = Object.keys(map);
    for (var a = 0; a < allIds.length; a++) {
      var r = map[allIds[a]];
      r.net = (r.paid + r.kitty_in - r.kitty_held_unspent) - r.share + r.sent - r.received;
    }
    return map;
  }

  // Everyone a message can name: removed people (and those who left on their own from the app)
  // are gone, so "dinner with Gigi" never quietly puts them back in a split. People who left
  // the Telegram chat still owing stay nameable, so they can settle up.
  function namedMembers(state) {
    return state.memberOrder.map(function (id) { return state.members[id]; })
      .filter(function (m) { return !(m.left && m.opted_out); });
  }

  // Someone added by name and later removed, found by that name: adding the name again brings
  // back this same person (with their history) instead of a second one beside them.
  function removedByName(state, name) {
    var low = String(name || '').trim().toLowerCase();
    if (!low) return '';
    return state.memberOrder.filter(function (id) {
      var m = state.members[id];
      return m.left && !/^-?\d+$/.test(id) && String(m.name || '').trim().toLowerCase() === low;
    })[0] || '';
  }

  // Everyone still in the group.
  function currentMemberIds(state) {
    return state.memberOrder.filter(function (id) { return !state.members[id].left; });
  }

  function activeMembersForDay(state, tripDay) {
    var day = tripDay || state.settings.trip_day || 1;
    var out = [];
    for (var i = 0; i < state.memberOrder.length; i++) {
      var m = state.members[state.memberOrder[i]];
      if (m.left) continue;
      var ad = m.active_days;
      var range = Array.isArray(ad) ? ad : (ad && typeof ad === 'object' ? [ad.from, ad.to] : null);
      if (!range || !range.length) {
        out.push(m);
        continue;
      }
      var from = Number(range[0]) || 1;
      var to = Number(range[1]) || 9999;
      if (day >= from && day <= to) out.push(m);
    }
    return out;
  }

  function computeBillShares(bill) {
    var items = bill.items || [];
    var claimedSubtotal = 0;
    var perMember = {};
    var unclaimed = [];

    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it.claimed_by || it.claimed_by.length === 0) {
        unclaimed.push(it);
        continue;
      }
      var itemPaise = Math.round(Number(it.amount_paise) || 0);
      claimedSubtotal += itemPaise;
      var split = Money.splitEqual(itemPaise, it.claimed_by);
      var ids = Object.keys(split);
      for (var j = 0; j < ids.length; j++) {
        perMember[ids[j]] = (perMember[ids[j]] || 0) + split[ids[j]];
      }
    }

    var participantIds = Object.keys(perMember);
    if (participantIds.length === 0) {
      return { ready: false, unclaimed: unclaimed, shares: {} };
    }

    var targetTotal = Math.round(Number(bill.total_paise) || 0) || claimedSubtotal + Math.round(Number(bill.tax_paise) || 0);
    // Tax/service (extra > 0), a discount (extra < 0) and any unclaimed items are spread
    // over claimers in proportion to what they had, so shares always add up to the total.
    var extra = targetTotal - claimedSubtotal;
    if (extra !== 0) {
      var extraShares = Money.splitByWeights(extra, perMember);
      for (var k = 0; k < participantIds.length; k++) {
        perMember[participantIds[k]] += extraShares[participantIds[k]] || 0;
      }
    }

    return {
      ready: unclaimed.length === 0,
      unclaimed: unclaimed,
      shares: perMember,
      total_paise: targetTotal
    };
  }

  function crossGroupTotals(events) {
    var groupIds = {};
    for (var i = 0; i < events.length; i++) {
      if (events[i] && events[i].group_id) groupIds[String(events[i].group_id)] = true;
    }
    var byPerson = {};
    var gList = Object.keys(groupIds);
    for (var g = 0; g < gList.length; g++) {
      var st = reduceGroup(events, gList[g]);
      var t = totals(st);
      var mIds = Object.keys(t);
      for (var m = 0; m < mIds.length; m++) {
        var id = mIds[m];
        var mem = st.members[id];
        var gCur = st.settings.base_currency || 'INR';
        if (!byPerson[id]) {
          byPerson[id] = { id: id, name: mem ? mem.name : id, net_paise: 0, by_currency: {}, groups: [] };
        }
        if (t[id].net !== 0 || t[id].paid !== 0 || t[id].share !== 0) {
          // net_paise is only meaningful when every group shares one currency; by_currency never mixes them.
          byPerson[id].net_paise += t[id].net;
          byPerson[id].by_currency[gCur] = (byPerson[id].by_currency[gCur] || 0) + t[id].net;
          byPerson[id].groups.push({
            group_id: gList[g],
            title: st.settings.title || gList[g],
            currency: gCur,
            net_paise: t[id].net
          });
        }
      }
    }
    return byPerson;
  }

  // Every group this person is in, newest activity first, for the app's Groups screen.
  // Only their own balance in each: nobody else's numbers leave their group.
  // `rev` changes whenever the group gets a new row, so a phone knows which of its saved
  // groups to fetch again. `current` is an already-reduced state, so the open group is
  // not folded twice.
  // personId may also be { group id: member id }, for someone with a different id in each group.
  function myGroups(events, personId, current) {
    var ids = personId && typeof personId === 'object' ? personId : null;
    var pid = ids ? '' : String(personId || '');
    var out = [];
    if (!pid && !ids) return out;
    var rows = {};
    var order = [];
    for (var i = 0; i < events.length; i++) {
      var id = events[i] && events[i].group_id ? String(events[i].group_id) : '';
      if (!id) continue;
      if (!rows[id]) {
        rows[id] = { n: 0, last: '' };
        order.push(id);
      }
      rows[id].n++;
      rows[id].last = String(events[i].event_id || '');
    }
    for (var g = 0; g < order.length; g++) {
      var gid = order[g];
      if (ids && !ids[gid]) continue;
      if (ids) pid = String(ids[gid]);
      var st = current && current.group_id === gid ? current : reduceGroup(events, gid);
      var mem = st.members[pid];
      if (!mem || st.deleted) continue;
      var t = totals(st)[pid];
      var net = t ? Math.round(t.net) : 0;
      // Someone who left stays listed only while money is still open.
      if (mem.left && net === 0) continue;
      var people = 0;
      for (var m = 0; m < st.memberOrder.length; m++) {
        if (!st.members[st.memberOrder[m]].left) people++;
      }
      var last = st.activity[st.activity.length - 1];
      out.push({
        group_id: gid,
        title: st.settings.title || '',
        photo: st.settings.photo || '',
        currency: st.settings.base_currency || 'INR',
        net_paise: net,
        people: people,
        last_ts: last ? Number(last.ts) || 0 : 0,
        rev: rows[gid].n + ':' + rows[gid].last
      });
    }
    out.sort(function (a, b) { return b.last_ts - a.last_ts; });
    return out;
  }

  return {
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    reduceGroup: reduceGroup,
    activeExpenses: activeExpenses,
    activePayments: activePayments,
    totalSpentPaise: totalSpentPaise,
    totals: totals,
    activeMembersForDay: activeMembersForDay,
    namedMembers: namedMembers,
    currentMemberIds: currentMemberIds,
    removedByName: removedByName,
    linkCandidates: linkCandidates,
    computeBillShares: computeBillShares,
    crossGroupTotals: crossGroupTotals,
    myGroups: myGroups
  };
})();

if (typeof module !== 'undefined') module.exports = Ledger;
