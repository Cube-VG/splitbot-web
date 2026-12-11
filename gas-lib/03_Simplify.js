/**
 * Direct debts, greedy debt simplification (with exact-match pass and whole-rupee
 * rounding), settle-up plan, and human "Why?" explanations.
 */
if (typeof Money === 'undefined' && typeof require === 'function') {
  var Money = require('./01_Money.js');
}
if (typeof Ledger === 'undefined' && typeof require === 'function') {
  var Ledger = require('./02_Ledger.js');
}

var Simplify = (function () {
  function listNames(names) {
    if (names.length <= 1) return names.join('');
    return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  }

  // Balances under ₹1 are treated as settled: a plan never chases loose paise, and
  // after everyone pays a plan every leftover balance is under ₹1, so the next plan is empty.
  var DUST_PAISE = 100;
  // Exact minimum-transfer search is O(2^n · n); above this many non-zero balances fall back to greedy.
  var MAX_EXACT_MEMBERS = 12;

  /**
   * Pairwise debts straight from the ledger: every sharer owes the payer their share,
   * the kitty holder owes each contributor what they put in (and sharers of kitty-paid
   * expenses owe the holder), and confirmed payments count back. Mutual debts are netted.
   * For every member, (owed to them) − (owed by them) equals their net from Ledger.totals.
   */
  function directDebts(state) {
    var pair = {};
    function addEdge(from, to, amt) {
      if (!from || !to || from === to || !(amt > 0)) return;
      var key = from + '->' + to;
      pair[key] = (pair[key] || 0) + amt;
    }

    var holder = state.kitty.holder_id;
    var exps = Ledger.activeExpenses(state);
    for (var i = 0; i < exps.length; i++) {
      var e = exps[i];
      var payer = e.from_kitty ? holder : e.payer_id;
      if (!payer) continue;
      var ids = Object.keys(e.shares);
      for (var s = 0; s < ids.length; s++) {
        if (ids[s] !== payer) addEdge(ids[s], payer, e.shares[ids[s]]);
      }
    }

    // Money put into the kitty sits with the holder, so the holder owes it to the contributor
    // until it is spent on their behalf (the expense edges above).
    if (holder) {
      var contribs = state.kitty.perMember || {};
      var cIds = Object.keys(contribs);
      for (var c = 0; c < cIds.length; c++) addEdge(holder, cIds[c], contribs[cIds[c]]);
    }

    var pays = Ledger.activePayments(state);
    for (var p = 0; p < pays.length; p++) {
      var pay = pays[p];
      if (pay.status === 'confirmed') {
        addEdge(pay.to_id, pay.from_id, pay.amount_paise);
      }
    }

    // Net out mutual A->B and B->A pairs.
    var seen = {};
    var out = [];
    var keys = Object.keys(pair);
    for (var k = 0; k < keys.length; k++) {
      var parts = keys[k].split('->');
      var a = parts[0], b = parts[1];
      var canon = a < b ? a + '|' + b : b + '|' + a;
      if (seen[canon]) continue;
      seen[canon] = true;
      var ab = pair[a + '->' + b] || 0;
      var ba = pair[b + '->' + a] || 0;
      var diff = ab - ba;
      if (diff > 0) out.push({ from: a, to: b, amount_paise: diff });
      else if (diff < 0) out.push({ from: b, to: a, amount_paise: -diff });
    }
    out.sort(function (x, y) { return y.amount_paise - x.amount_paise; });
    return out;
  }

  /** Settles a zero-sum list of {id, amount} (signed) greedily: exact matches, then biggest to biggest. */
  function greedySettle(balances) {
    var debtors = [];
    var creditors = [];
    for (var i = 0; i < balances.length; i++) {
      if (balances[i].amount < 0) debtors.push({ id: balances[i].id, amount: -balances[i].amount, order: i });
      else if (balances[i].amount > 0) creditors.push({ id: balances[i].id, amount: balances[i].amount, order: i });
    }
    function byAmount(a, b) { return (b.amount - a.amount) || (a.order - b.order); }
    var tx = [];

    // Pass 1: pair exact matches first (each saves a payment).
    debtors.sort(byAmount);
    creditors.sort(byAmount);
    for (var d = 0; d < debtors.length; d++) {
      for (var c = 0; c < creditors.length; c++) {
        if (creditors[c].amount > 0 && debtors[d].amount === creditors[c].amount) {
          tx.push({ from: debtors[d].id, to: creditors[c].id, amount_paise: debtors[d].amount });
          debtors[d].amount = 0;
          creditors[c].amount = 0;
          break;
        }
      }
    }

    // Pass 2: biggest debtor pays biggest creditor.
    while (true) {
      debtors = debtors.filter(function (x) { return x.amount > 0; }).sort(byAmount);
      creditors = creditors.filter(function (x) { return x.amount > 0; }).sort(byAmount);
      if (!debtors.length || !creditors.length) break;
      var payAmt = Math.min(debtors[0].amount, creditors[0].amount);
      tx.push({ from: debtors[0].id, to: creditors[0].id, amount_paise: payAmt });
      debtors[0].amount -= payAmt;
      creditors[0].amount -= payAmt;
    }
    return tx;
  }

  /**
   * Fewest transfers that settle a zero-sum list of {id, amount}. The minimum is
   * n − (most disjoint zero-sum groups), found exactly by subset DP for up to
   * MAX_EXACT_MEMBERS non-zero balances; each group is then settled in (size − 1) payments.
   */
  function minTransfers(balances) {
    var list = balances.filter(function (b) { return b.amount !== 0; });
    var n = list.length;
    if (n === 0) return [];
    if (n > MAX_EXACT_MEMBERS) return greedySettle(list);

    var size = 1 << n;
    var sum = new Array(size);
    var dp = new Array(size);
    sum[0] = 0;
    dp[0] = 0;
    for (var mask = 1; mask < size; mask++) {
      var low = mask & -mask;
      var bit = 31 - Math.clz32(low);
      sum[mask] = sum[mask ^ low] + list[bit].amount;
      var best = -1;
      for (var i = 0; i < n; i++) {
        if (mask & (1 << i)) {
          var v = dp[mask ^ (1 << i)];
          if (v > best) best = v;
        }
      }
      dp[mask] = best + (sum[mask] === 0 ? 1 : 0);
    }

    // Walk back to an element order whose zero prefix sums mark the groups.
    var order = [];
    var cur = size - 1;
    while (cur) {
      var gain = sum[cur] === 0 ? 1 : 0;
      for (var j = 0; j < n; j++) {
        if ((cur & (1 << j)) && dp[cur ^ (1 << j)] + gain === dp[cur]) {
          order.push(j);
          cur ^= (1 << j);
          break;
        }
      }
    }
    order.reverse();

    var tx = [];
    var group = [];
    var running = 0;
    for (var k = 0; k < order.length; k++) {
      group.push(list[order[k]]);
      running += list[order[k]].amount;
      if (running === 0) {
        group.sort(function (a, b) { return list.indexOf(a) - list.indexOf(b); });
        tx = tx.concat(greedySettle(group));
        group = [];
      }
    }
    if (group.length) tx = tx.concat(greedySettle(group));
    return tx;
  }

  function orderedIds(totalsMap, state) {
    var ids = [];
    var seen = {};
    var pref = state && state.memberOrder ? state.memberOrder : [];
    for (var i = 0; i < pref.length; i++) {
      if (totalsMap[pref[i]] && !seen[pref[i]]) { ids.push(pref[i]); seen[pref[i]] = true; }
    }
    Object.keys(totalsMap).forEach(function (id) { if (!seen[id]) ids.push(id); });
    return ids;
  }

  /** Exact settlement in paise (no rounding) with the fewest transfers. */
  function simplifyPaise(totalsMap) {
    var ids = orderedIds(totalsMap, null);
    return minTransfers(ids.map(function (id) {
      return { id: id, amount: Math.round(totalsMap[id].net) };
    }));
  }

  /**
   * Rounds every net balance to whole rupees so the rounded balances still sum to the
   * rounded total (zero for a balanced ledger). Largest-remainder rounding: each member
   * moves to the floor or ceiling of their balance, i.e. by less than ₹1, ties to earlier members.
   * Returns { id: rupees }.
   */
  function roundNetsToRupees(totalsMap, state) {
    var ids = orderedIds(totalsMap, state);
    var out = {};
    var floorSum = 0;
    var total = 0;
    var rows = [];
    for (var i = 0; i < ids.length; i++) {
      var net = Math.round(totalsMap[ids[i]].net);
      var q = Math.floor(net / 100);
      out[ids[i]] = q;
      floorSum += q;
      total += net;
      rows.push({ id: ids[i], frac: net - q * 100, order: i });
    }
    var extra = Math.round(total / 100) - floorSum;
    rows.sort(function (a, b) { return (b.frac - a.frac) || (a.order - b.order); });
    for (var k = 0; k < extra && k < rows.length; k++) out[rows[k].id] += 1;
    return out;
  }

  /**
   * Rounds each transfer to the nearest whole rupee on its own (₹10.40 → ₹10, ₹10.51 → ₹11)
   * and drops ones that round to ₹0. Used for direct pairwise debts, where every amount
   * is a separate debt between two people. Exactly 50 paise rounds down: rounding it up
   * would leave a 50-paise debt the other way, which would round up again, forever.
   */
  function roundPaymentsToRupees(txPaise) {
    var out = [];
    for (var i = 0; i < txPaise.length; i++) {
      var rupees = Math.floor((txPaise[i].amount_paise + 49) / 100);
      if (rupees > 0) out.push({ from: txPaise[i].from, to: txPaise[i].to, amount_paise: rupees * 100, amount: rupees });
    }
    return sortPlan(out);
  }

  function sortPlan(plan) {
    return plan.sort(function (a, b) {
      return (b.amount - a.amount) || (a.from < b.from ? -1 : a.from > b.from ? 1 : 0) || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0);
    });
  }

  /** True when every balance is under ₹1, i.e. nothing is worth a payment. */
  function isSettled(state) {
    var t = Ledger.totals(state);
    return Object.keys(t).every(function (id) { return Math.abs(t[id].net) < DUST_PAISE; });
  }

  /**
   * Settle-up plan in whole rupees: [{ from, to, amount (rupees), amount_paise (= amount × 100) }].
   * Simplified: balances are rounded to whole rupees (each by under ₹1, still summing to zero)
   * and settled with the fewest possible payments; every debtor and creditor is fully
   * settled up to that rounding. Direct: each pairwise debt rounded to the nearest rupee (50 paise rounds down).
   */
  function settlePlan(state, forceSimplify) {
    var useSimplify = typeof forceSimplify === 'boolean' ? forceSimplify : state.settings.simplify !== false;
    if (!useSimplify) return roundPaymentsToRupees(directDebts(state));

    var t = Ledger.totals(state);
    if (isSettled(state)) return [];
    var rupees = roundNetsToRupees(t, state);
    var ids = orderedIds(t, state);
    var tx = minTransfers(ids.map(function (id) { return { id: id, amount: rupees[id] }; }));
    return sortPlan(tx.map(function (x) {
      return { from: x.from, to: x.to, amount_paise: x.amount_paise * 100, amount: x.amount_paise };
    }));
  }

  function nameOfFn(state) {
    return function (id) {
      var m = state.members[String(id)];
      return m ? m.name : String(id);
    };
  }

  function describeExpense(exp, nameOf, baseCurrency) {
    var ids = Object.keys(exp.shares || {}).filter(function (id) { return exp.shares[id] !== 0; });
    var amounts = ids.map(function (id) { return exp.shares[id]; });
    var minAmt = amounts.length ? Math.min.apply(null, amounts) : 0;
    var maxAmt = amounts.length ? Math.max.apply(null, amounts) : 0;
    var even = amounts.length > 0 && (maxAmt - minAmt <= 1);
    var cur = baseCurrency || 'INR';
    // ₹100 split 3 ways is ₹33.34 + ₹33.33 + ₹33.33: say "~₹33.33 each", not "₹33.34 each".
    var each = even && ids.length > 1 ? ' (' + (maxAmt === minAmt ? '' : '~') + Money.formatPaise(minAmt, cur) + ' each)' : '';
    // An uneven split names each person's part, so "mine is only 20%" can be checked at a glance.
    var who = ids.length === 1 ? 'for ' + nameOf(ids[0])
      : even ? 'split by ' + listNames(ids.map(nameOf))
        : 'split ' + listNames(ids.map(function (id) { return nameOf(id) + ' ' + Money.formatPaise(exp.shares[id], cur); }));
    var payerLabel = exp.from_kitty ? 'the group fund' : nameOf(exp.payer_id);
    var origNote = (exp.orig_currency && exp.orig_currency !== cur)
      ? ' [' + Money.formatPaise(exp.orig_amount_paise, exp.orig_currency) + ']'
      : '';
    return exp.desc + ' ' + Money.formatPaise(exp.amount_paise, cur) + origNote + ', paid by ' + payerLabel + ', ' + who + each;
  }

  function explainPayment(pay, state) {
    var nameOf = nameOfFn(state);
    var t = Ledger.totals(state);
    var cur = state.settings.base_currency || 'INR';

    function line(id) {
      var p = t[id] || { paid: 0, share: 0, sent: 0, received: 0, kitty_in: 0, kitty_held_unspent: 0, net: 0 };
      var parts = [nameOf(id) + ' paid ' + Money.formatPaise(p.paid, cur) + ' for the group'];
      if (p.kitty_in) parts.push('put ' + Money.formatPaise(p.kitty_in, cur) + ' into the group fund');
      if (p.kitty_held_unspent) parts.push('holds ' + Money.formatPaise(p.kitty_held_unspent, cur) + ' of group fund cash not spent yet');
      parts.push('their share is ' + Money.formatPaise(p.share, cur));
      if (p.sent) parts.push('already sent ' + Money.formatPaise(p.sent, cur));
      if (p.received) parts.push('already got back ' + Money.formatPaise(p.received, cur));
      var tail = p.net === 0 ? ' is settled' : (p.net > 0 ? ' gets back ' : ' owes ') + Money.formatPaise(Math.abs(p.net), cur);
      return parts.join(', ') + '. Overall ' + nameOf(id) + tail + '.';
    }

    var direct = settlePlan(state, false);
    var mine = direct.filter(function (d) { return d.from === pay.from; });
    var simplified = settlePlan(state, true);
    var out = [
      'Why ' + nameOf(pay.from) + ' → ' + nameOf(pay.to) + ' ' + Money.formatRupees(pay.amount, cur) + '?',
      '',
      '• ' + line(pay.from),
      '• ' + line(pay.to)
    ];
    if (mine.length) {
      out.push('• Without simplifying, ' + nameOf(pay.from) + ' owed ' +
        listNames(mine.map(function (d) { return nameOf(d.to) + ' ' + Money.formatRupees(d.amount, cur); })) + '.');
    }
    out.push('• Simplifying matches overall balances so the group makes ' + simplified.length +
      ' payment' + (simplified.length === 1 ? '' : 's') + ' instead of ' + direct.length + '. Nobody pays more than they owe in total (to the rupee).');
    return out.join('\n');
  }

  return {
    listNames: listNames,
    directDebts: directDebts,
    simplifyPaise: simplifyPaise,
    minTransfers: minTransfers,
    roundNetsToRupees: roundNetsToRupees,
    roundPaymentsToRupees: roundPaymentsToRupees,
    isSettled: isSettled,
    DUST_PAISE: DUST_PAISE,
    settlePlan: settlePlan,
    describeExpense: describeExpense,
    explainPayment: explainPayment
  };
})();

if (typeof module !== 'undefined') module.exports = Simplify;
