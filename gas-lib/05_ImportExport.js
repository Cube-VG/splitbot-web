/**
 * Splitwise CSV importer, CSV exporter, WhatsApp share message builder,
 * and monthly / end-of-trip summary report generator.
 */
if (typeof Money === 'undefined' && typeof require === 'function') {
  var Money = require('./01_Money.js');
}
if (typeof Ledger === 'undefined' && typeof require === 'function') {
  var Ledger = require('./02_Ledger.js');
}
if (typeof Simplify === 'undefined' && typeof require === 'function') {
  var Simplify = require('./03_Simplify.js');
}
if (typeof Parser === 'undefined' && typeof require === 'function') {
  var Parser = require('./04_Parser.js');
}

var ImportExport = (function () {
  function parseCsvRows(csvText) {
    var rows = [];
    var row = [];
    var field = '';
    var inQuotes = false;
    var text = String(csvText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          row.push(field.trim());
          field = '';
        } else if (ch === '\n') {
          row.push(field.trim());
          if (row.some(function (cell) { return cell !== ''; })) rows.push(row);
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
    }
    if (field !== '' || row.length > 0) {
      row.push(field.trim());
      if (row.some(function (cell) { return cell !== ''; })) rows.push(row);
    }
    return rows;
  }

  function cellCents(cell) {
    var n = parseFloat(String(cell === undefined ? '' : cell).replace(/[,\s]/g, ''));
    return isFinite(n) ? Math.round(n * 100) : 0;
  }

  /**
   * Imports a Splitwise "Export as spreadsheet" CSV:
   *   Date,Description,Category,Cost,Currency,<member>,<member>,...
   * Each member cell is that row's effect on the member's balance (+ lent / − owes).
   * Payment rows (Category "Payment") become confirmed payments; the "Total balance"
   * row and blank rows are skipped. Every imported row reproduces the member cells
   * exactly (to the paisa, after FX conversion) and every expense's shares add up to its amount.
   */
  function parseSplitwiseCsv(csvText, state, baseCurrency) {
    var rows = parseCsvRows(csvText);
    if (rows.length < 2) return { error: 'CSV has no expense rows.', events: [], newMembers: [] };

    var header = rows[0];
    // Splitwise header: Date, Description, Category, Cost, Currency, <Member1>, <Member2>, ...
    var dateIdx = header.indexOf('Date');
    var descIdx = header.indexOf('Description');
    var catIdx = header.indexOf('Category');
    var costIdx = header.indexOf('Cost');
    var curIdx = header.indexOf('Currency');
    if (descIdx === -1 || costIdx === -1 || header.length < 6) {
      return { error: 'Not a recognized Splitwise CSV (expected Date,Description,Category,Cost,Currency,Members...).', events: [], newMembers: [] };
    }

    var memberStartIdx = Math.max(curIdx, costIdx) + 1;
    var memberCols = header.slice(memberStartIdx);
    var membersList = state ? state.memberOrder.map(function (id) { return state.members[id]; }) : [];
    var colToMemberId = {};
    var newMembers = [];
    var usedIds = {};
    if (state) state.memberOrder.forEach(function (id) { usedIds[id] = true; });

    for (var m = 0; m < memberCols.length; m++) {
      var colName = memberCols[m];
      if (!colName) continue;
      var matched = membersList.length ? Parser.resolveName(colName, membersList, '') : { status: 'unknown' };
      if (matched.status === 'exact') {
        colToMemberId[m] = matched.member.id;
      } else {
        // Ids must be unique per column, including non-Latin names that slug to nothing.
        var slug = colName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'member';
        var newId = 'sw_' + slug;
        for (var dup = 2; usedIds[newId]; dup++) newId = 'sw_' + slug + '_' + dup;
        usedIds[newId] = true;
        colToMemberId[m] = newId;
        newMembers.push({ id: newId, name: colName, is_offline: true });
      }
    }

    var outEvents = [];
    var targetCur = baseCurrency || (state && state.settings.base_currency) || 'INR';

    for (var r = 1; r < rows.length; r++) {
      var line = rows[r];
      var desc = line[descIdx] || 'Imported expense';
      if (/^total balance$/i.test(desc)) continue;

      var costCents = cellCents(line[costIdx]);
      if (!(costCents > 0)) continue;

      var origCur = (curIdx !== -1 && line[curIdx]) ? line[curIdx].toUpperCase() : targetCur;
      var fxRate = origCur === targetCur ? 1 : Money.getFxRate(origCur, targetCur);
      var costPaise = Money.convertPaise(costCents, fxRate);
      var cat = (catIdx !== -1 && line[catIdx]) ? line[catIdx].toLowerCase() : Parser.guessCategory(desc);
      var ts = (dateIdx !== -1 && line[dateIdx]) ? Date.parse(line[dateIdx]) || Date.now() : Date.now();

      // Member cells in original-currency cents; a column that maps to an existing id twice is summed.
      var netById = {};
      var idOrder = [];
      for (var c = 0; c < memberCols.length; c++) {
        if (colToMemberId[c] === undefined) continue;
        var cents = cellCents(line[memberStartIdx + c]);
        if (!cents) continue;
        var cid = colToMemberId[c];
        if (netById[cid] === undefined) { netById[cid] = 0; idOrder.push(cid); }
        netById[cid] += cents;
      }
      var positives = [];
      var negatives = [];
      for (var q = 0; q < idOrder.length; q++) {
        if (netById[idOrder[q]] > 0) positives.push({ id: idOrder[q], net: netById[idOrder[q]] });
        else if (netById[idOrder[q]] < 0) negatives.push({ id: idOrder[q], owed: -netById[idOrder[q]] });
      }
      if (!positives.length || !negatives.length) continue;

      // Convert the row's cents to base paise as one block so the parts still add up exactly.
      var posSum = positives.reduce(function (a, b) { return a + b.net; }, 0);
      var negSum = negatives.reduce(function (a, b) { return a + b.owed; }, 0);
      var flowPaise = Money.convertPaise(Math.min(posSum, negSum), fxRate);
      var posPaise = Money.splitByWeights(flowPaise, positives.reduce(function (acc, x) { acc[x.id] = x.net; return acc; }, {}));
      var negPaise = Money.splitByWeights(flowPaise, negatives.reduce(function (acc, x) { acc[x.id] = x.owed; return acc; }, {}));

      var isPayment = cat === 'payment' || /\bsettled\b|\bpayment\b/i.test(desc);
      if (isPayment && positives.length === 1 && negatives.length === 1) {
        outEvents.push({
          type: 'payment',
          ts: ts,
          payload: {
            from_id: positives[0].id,
            to_id: negatives[0].id,
            amount_paise: flowPaise,
            status: 'confirmed',
            confirmed_by: 'splitwise_import',
            method: 'import'
          }
        });
        continue;
      }

      // Each payer fronts their net; their own consumption (cost − net lent) becomes their share,
      // so the expenses still add up to the row's Cost.
      var selfPaise = Math.max(0, costPaise - flowPaise);
      var selfShares = Money.splitByWeights(selfPaise, positives.reduce(function (acc, x) { acc[x.id] = x.net; return acc; }, {}));
      var debtLeft = negatives.map(function (x) { return { id: x.id, left: negPaise[x.id] }; });
      var dIdx = 0;
      for (var pi = 0; pi < positives.length; pi++) {
        var payerId = positives[pi].id;
        var need = posPaise[payerId];
        var partShares = {};
        while (need > 0 && dIdx < debtLeft.length) {
          var take = Math.min(need, debtLeft[dIdx].left);
          if (take > 0) partShares[debtLeft[dIdx].id] = (partShares[debtLeft[dIdx].id] || 0) + take;
          need -= take;
          debtLeft[dIdx].left -= take;
          if (debtLeft[dIdx].left === 0) dIdx++;
        }
        var self = selfShares[payerId] || 0;
        if (self > 0) partShares[payerId] = self;
        var partAmount = posPaise[payerId] + self;
        var single = positives.length === 1;
        outEvents.push({
          type: 'expense',
          ts: ts,
          payload: {
            desc: single ? desc : desc + ' (part ' + (pi + 1) + ')',
            category: cat,
            amount_paise: partAmount,
            orig_amount_paise: single ? costCents : Math.round(partAmount / fxRate),
            orig_currency: origCur,
            fx_rate: fxRate,
            payer_id: payerId,
            shares: partShares,
            split_mode: 'import',
            source: 'import'
          }
        });
      }
    }

    return { error: null, events: outEvents, newMembers: newMembers };
  }

  function csvCell(val) {
    var s = String(val === undefined || val === null ? '' : val);
    if (/[,"\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function isoDate(ts) {
    var d = new Date(ts || Date.now());
    if (isNaN(d.getTime())) d = new Date();
    return d.toISOString().slice(0, 10);
  }

  function money2(paise) {
    var v = (paise / 100).toFixed(2);
    return v === '-0.00' ? '0.00' : v;
  }

  /**
   * Splitwise-compatible export: expense rows, confirmed payments as "Payment" rows,
   * kitty top-ups as payments to the kitty holder (who is shown as paying kitty expenses),
   * and a closing "Total balance" row. Importing the file back reproduces every balance.
   */
  function exportGroupCsv(state) {
    var members = state.memberOrder.map(function (id) { return state.members[id]; });
    var cur = state.settings.base_currency || 'INR';
    var header = ['Date', 'Description', 'Category', 'Cost', 'Currency'].concat(members.map(function (m) { return m.name; }));
    var lines = [header.map(csvCell).join(',')];
    var nameOf = function (id) { return state.members[id] ? state.members[id].name : id; };
    var holder = state.kitty.holder_id;
    var rows = [];

    var exps = Ledger.activeExpenses(state);
    for (var i = 0; i < exps.length; i++) {
      var e = exps[i];
      var payer = e.from_kitty ? holder : e.payer_id;
      var effects = {};
      if (payer) effects[payer] = e.amount_paise;
      Object.keys(e.shares).forEach(function (id) { effects[id] = (effects[id] || 0) - e.shares[id]; });
      rows.push({ ts: e.ts, desc: e.desc, category: e.category, amount: e.amount_paise, effects: effects });
    }

    function addTransfer(ts, fromId, toId, amount, label) {
      if (!(amount > 0) || fromId === toId) return;
      var effects = {};
      effects[fromId] = amount;
      effects[toId] = -amount;
      rows.push({ ts: ts, desc: label || (nameOf(fromId) + ' paid ' + nameOf(toId)), category: 'Payment', amount: amount, effects: effects });
    }

    Ledger.activePayments(state).forEach(function (p) {
      if (p.status === 'confirmed') addTransfer(p.ts, p.from_id, p.to_id, p.amount_paise);
    });
    if (holder) {
      Object.keys(state.kitty.contributions).forEach(function (cid) {
        var k = state.kitty.contributions[cid];
        if (!k.undone) addTransfer(k.ts, k.member_id, holder, k.amount_paise, nameOf(k.member_id) + ' paid ' + nameOf(holder) + ' (kitty)');
      });
    }

    rows.forEach(function (row, idx) { row.idx = idx; });
    rows.sort(function (a, b) { return ((Number(a.ts) || 0) - (Number(b.ts) || 0)) || (a.idx - b.idx); });
    for (var r = 0; r < rows.length; r++) {
      var row = rows[r];
      var cells = [isoDate(row.ts), row.desc, row.category, money2(row.amount), cur];
      for (var m = 0; m < members.length; m++) cells.push(money2(row.effects[members[m].id] || 0));
      lines.push(cells.map(csvCell).join(','));
    }

    var t = Ledger.totals(state);
    var totalCells = [isoDate(Date.now()), 'Total balance', '', '', cur];
    for (var mm = 0; mm < members.length; mm++) totalCells.push(money2(t[members[mm].id] ? t[members[mm].id].net : 0));
    lines.push(totalCells.map(csvCell).join(','));
    return lines.join('\n');
  }

  /**
   * Builds the pay page link: base URL plus URL-encoded query params. Empty, null and
   * undefined params are left out; an existing query string or #fragment is respected.
   */
  function buildPayPageUrl(payPageBaseUrl, params) {
    if (!payPageBaseUrl) return '';
    var base = String(payPageBaseUrl);
    var hash = '';
    var hashAt = base.indexOf('#');
    if (hashAt !== -1) {
      hash = base.slice(hashAt);
      base = base.slice(0, hashAt);
    }
    var q = [];
    var keys = Object.keys(params || {});
    for (var i = 0; i < keys.length; i++) {
      var v = params[keys[i]];
      if (v !== undefined && v !== null && v !== '') {
        q.push(encodeURIComponent(keys[i]) + '=' + encodeURIComponent(String(v)));
      }
    }
    if (!q.length) return base + hash;
    var sep = base.indexOf('?') === -1 ? '?' : (/[?&]$/.test(base) ? '' : '&');
    return base + sep + q.join('&') + hash;
  }

  function buildWhatsAppShare(memberName, toName, amountRupees, toUpi, groupTitle, payUrl, currency) {
    var msg = 'Hi ' + memberName + ', for ' + (groupTitle || 'our group') + ' you owe ' +
      Money.formatRupees(Number(amountRupees) || 0, currency || 'INR') + ' to ' + toName + '.';
    if (toUpi) msg += ' UPI ID: ' + toUpi + '.';
    if (payUrl) msg += ' Pay here: ' + payUrl;
    return {
      text: msg,
      waUrl: 'https://wa.me/?text=' + encodeURIComponent(msg)
    };
  }

  function buildSummaryReport(state, opts) {
    opts = opts || {};
    var exps = Ledger.activeExpenses(state);
    var cur = state.settings.base_currency || 'INR';
    if (opts.monthPrefix) {
      exps = exps.filter(function (e) {
        var d = new Date(e.ts || 0);
        return !isNaN(d.getTime()) && d.toISOString().slice(0, 7) === opts.monthPrefix;
      });
    }

    var totalPaise = 0;
    var byCategory = {};
    var byPayer = {};
    var biggest = null;

    for (var i = 0; i < exps.length; i++) {
      var e = exps[i];
      totalPaise += e.amount_paise;
      byCategory[e.category] = (byCategory[e.category] || 0) + e.amount_paise;
      // Kitty-paid expenses came out of the pooled cash, not any one person's pocket.
      if (e.payer_id && !e.from_kitty) byPayer[e.payer_id] = (byPayer[e.payer_id] || 0) + e.amount_paise;
      if (!biggest || e.amount_paise > biggest.amount_paise) biggest = e;
    }

    var topSpenderId = '';
    var topSpenderPaise = 0;
    Object.keys(byPayer).forEach(function (id) {
      if (byPayer[id] > topSpenderPaise) {
        topSpenderPaise = byPayer[id];
        topSpenderId = id;
      }
    });

    var categories = Object.keys(byCategory).map(function (c) {
      return { category: c, amount_paise: byCategory[c] };
    }).sort(function (a, b) { return b.amount_paise - a.amount_paise; });

    var plan = Simplify.settlePlan(state);

    return {
      title: state.settings.title || 'Group Summary',
      currency: cur,
      expense_count: exps.length,
      total_paise: totalPaise,
      categories: categories,
      top_spender: topSpenderId ? {
        id: topSpenderId,
        name: state.members[topSpenderId] ? state.members[topSpenderId].name : topSpenderId,
        amount_paise: topSpenderPaise
      } : null,
      biggest_expense: biggest ? {
        desc: biggest.desc,
        amount_paise: biggest.amount_paise
      } : null,
      settle_plan: plan
    };
  }

  function formatReportText(report, state) {
    var cur = report.currency || 'INR';
    var lines = [
      '📊 ' + report.title,
      'Total spent: ' + Money.formatPaise(report.total_paise, cur) + ' across ' + report.expense_count + ' expense' + (report.expense_count === 1 ? '' : 's')
    ];
    if (report.top_spender) {
      lines.push('Top spender: ' + report.top_spender.name + ' (' + Money.formatPaise(report.top_spender.amount_paise, cur) + ')');
    }
    if (report.biggest_expense) {
      lines.push('Biggest spend: ' + report.biggest_expense.desc + ' (' + Money.formatPaise(report.biggest_expense.amount_paise, cur) + ')');
    }
    if (report.categories.length) {
      lines.push('', 'By category:');
      for (var i = 0; i < Math.min(5, report.categories.length); i++) {
        var c = report.categories[i];
        lines.push('• ' + c.category + ': ' + Money.formatPaise(c.amount_paise, cur));
      }
    }
    if (report.settle_plan.length) {
      lines.push('', 'To settle (' + report.settle_plan.length + ' payment' + (report.settle_plan.length === 1 ? '' : 's') + '):');
      for (var j = 0; j < report.settle_plan.length; j++) {
        var p = report.settle_plan[j];
        var fn = state.members[p.from] ? state.members[p.from].name : p.from;
        var tn = state.members[p.to] ? state.members[p.to].name : p.to;
        lines.push('• ' + fn + ' → ' + tn + ' ' + Money.formatRupees(p.amount, cur));
      }
    }
    return lines.join('\n');
  }

  return {
    parseCsvRows: parseCsvRows,
    parseSplitwiseCsv: parseSplitwiseCsv,
    exportGroupCsv: exportGroupCsv,
    buildPayPageUrl: buildPayPageUrl,
    buildWhatsAppShare: buildWhatsAppShare,
    buildSummaryReport: buildSummaryReport,
    formatReportText: formatReportText
  };
})();

if (typeof module !== 'undefined') module.exports = ImportExport;
