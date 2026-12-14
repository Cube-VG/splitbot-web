/**
 * Deterministic natural-text expense/payment/query parser, fuzzy name matcher,
 * trip-day filter, and standing-rule exclusion engine. Runs with zero AI.
 */
if (typeof Money === 'undefined' && typeof require === 'function') {
  var Money = require('./01_Money.js');
}
if (typeof Ledger === 'undefined' && typeof require === 'function') {
  var Ledger = require('./02_Ledger.js');
}

var Parser = (function () {
  var ME_WORDS = { i: 1, me: 1, myself: 1, maine: 1, mene: 1, main: 1, mai: 1 };
  var ALL_WORDS = { all: 1, everyone: 1, everybody: 1, group: 1, sab: 1, sabhi: 1, sabme: 1, sabmein: 1, sabka: 1, sabke: 1 };
  // "the grp", "whole gang", "all of us": the whole group, never a person's name.
  var ALL_PHRASE = /^(?:the\s+)?(?:whole\s+|entire\s+)?(?:all(?:\s+of\s+us)?|everyone|everybody|group|grp|gang|team|crew|squad|guys|us|sab(?:\s+mein)?|sabhi|sabme|sabmein|sabka|sabke)$/i;
  function isAllPhrase(text) { return ALL_PHRASE.test(String(text || '').trim().replace(/[.!?]+$/, '')); }
  var EXCEPT_WORDS = { except: 1, excluding: 1, minus: 1, without: 1, chhod: 1, chhodke: 1 };
  var PAYMENT_VERBS = { gave: 1, sent: 1, returned: 1, repaid: 1, transferred: 1, settled: 1 };
  var FILLER = {
    for: 1, on: 1, the: 1, a: 1, an: 1, and: 1, to: 1, of: 1, spent: 1, spend: 1,
    equally: 1, evenly: 1, equal: 1, mein: 1, me: 1, ke: 1, ka: 1, ki: 1, liye: 1,
    diya: 1, di: 1, kiya: 1, was: 1, is: 1, it: 1, that: 1, ok: 1, please: 1, pls: 1,
    add: 1, expense: 1, we: 1, our: 1, total: 1, back: 1, with: 1, by: 1, paid: 1,
    split: 1, between: 1, among: 1, amongst: 1, from: 1, kitty: 1, fund: 1, rs: 1, inr: 1,
    rupees: 1, rupee: 1, rupaye: 1, bucks: 1, all: 1, everyone: 1, everybody: 1, group: 1,
    grp: 1, gang: 1, team: 1, crew: 1, squad: 1, guys: 1, convert: 1, converted: 1, into: 1,
    usd: 1, eur: 1, gbp: 1, aed: 1, sgd: 1, thb: 1, myr: 1, jpy: 1, aud: 1, cad: 1, chf: 1,
    idr: 1, vnd: 1, lkr: 1, npr: 1
  };

  var CATEGORY_RULES = [
    { cat: 'drinks', re: /\b(drinks?|beer|wine|whiskey|whisky|rum|vodka|gin|tequila|alcohol|booze|bar|pub|club|cocktail|shots?|bira|kingfisher|old monk)\b/i },
    { cat: 'food', re: /\b(dinner|lunch|breakfast|brunch|food|meal|snacks?|coffee|tea|chai|pizza|burger|biryani|restaurant|cafe|zomato|swiggy|thali|buffet|ice\s*cream|dessert|maggi)\b/i },
    { cat: 'travel', re: /\b(cab|taxi|uber|ola|rapido|auto|rickshaw|bus|train|flight|metro|fuel|petrol|diesel|toll|parking|ferry|scooter|scooty|bike|rental|car|rick)\b/i },
    { cat: 'stay', re: /\b(hotel|room|stay|airbnb|hostel|villa|resort|lodge|rent|flat|house)\b/i },
    { cat: 'bills', re: /\b(wifi|wi-fi|internet|broadband|electricity|power|water|gas|netflix|spotify|prime|maid|cook|grocer(?:y|ies)|blinkit|zepto|instamart)\b/i }
  ];

  var NON_VEG_RE = /\b(chicken|mutton|fish|prawn|prawns|seafood|meat|egg|eggs|nonveg|non-veg|beef|pork|kebab|tandoori)\b/i;

  function guessCategory(desc) {
    var s = String(desc || '');
    for (var i = 0; i < CATEGORY_RULES.length; i++) {
      if (CATEGORY_RULES[i].re.test(s)) return CATEGORY_RULES[i].cat;
    }
    return 'general';
  }

  function levenshtein(a, b) {
    var m = a.length, n = b.length;
    if (!m) return n;
    if (!n) return m;
    var dp = [];
    for (var i = 0; i <= m; i++) dp[i] = [i];
    for (var j = 0; j <= n; j++) dp[0][j] = j;
    for (var r = 1; r <= m; r++) {
      for (var c = 1; c <= n; c++) {
        var cost = a[r - 1] === b[c - 1] ? 0 : 1;
        dp[r][c] = Math.min(dp[r - 1][c] + 1, dp[r][c - 1] + 1, dp[r - 1][c - 1] + cost);
      }
    }
    return dp[m][n];
  }

  function resolveName(query, membersList, actorId) {
    var q = String(query || '').trim().replace(/^@/, '').toLowerCase();
    if (!q) return { status: 'unknown', query: query };
    if (ME_WORDS[q] && actorId) {
      for (var mi = 0; mi < membersList.length; mi++) {
        if (membersList[mi].id === String(actorId)) return { status: 'exact', member: membersList[mi] };
      }
    }

    var exactFull = [];
    var exactFirst = [];
    var exactUsername = [];
    var prefixMatches = [];
    var fuzzyMatches = [];

    for (var i = 0; i < membersList.length; i++) {
      var mem = membersList[i];
      var full = mem.name.trim().toLowerCase();
      var first = full.split(/\s+/)[0];
      var uname = (mem.username || '').replace(/^@/, '').toLowerCase();

      if (full === q) exactFull.push(mem);
      else if (uname && uname === q) exactUsername.push(mem);
      else if (first === q) exactFirst.push(mem);
      else if (full.indexOf(q) === 0 || first.indexOf(q) === 0) prefixMatches.push(mem);
      else if (q.length >= 3) {
        var dist = Math.min(levenshtein(q, first), levenshtein(q, full));
        var maxDist = q.length >= 6 ? 2 : 1;
        if (dist <= maxDist) fuzzyMatches.push(mem);
      }
    }

    function pick(arr) {
      if (arr.length === 1) return { status: 'exact', member: arr[0] };
      if (arr.length > 1) return { status: 'ambiguous', query: query, candidates: arr };
      return null;
    }

    return pick(exactFull) || pick(exactUsername) || pick(exactFirst) || pick(prefixMatches) || pick(fuzzyMatches) || { status: 'unknown', query: query };
  }

  function stripBotMention(text, botUsername) {
    var s = String(text || '').trim();
    if (botUsername) {
      var esc = botUsername.replace(/^@/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      s = s.replace(new RegExp('@' + esc + '\\b', 'ig'), ' ');
    }
    // "/expense 500 cab" means the same as "500 cab"; other commands keep their word ("/balances" → "balances").
    s = s.replace(/^\/(expense|paid|pay|spend)\b(@\w+)?/i, ' ');
    s = s.replace(/^\/([A-Za-z]\w*)@\w+/, '$1').replace(/^\/(?=[A-Za-z])/, '');
    return s.replace(/\s+/g, ' ').trim();
  }

  function applyStandingRules(desc, category, participants, explicitIds, membersMap) {
    var excluded = [];
    var kept = [];
    var text = (String(desc || '') + ' ' + String(category || '')).toLowerCase();
    for (var i = 0; i < participants.length; i++) {
      var id = participants[i];
      if (explicitIds[id]) {
        kept.push(id);
        continue;
      }
      var m = membersMap[id];
      var rules = (m && m.rules) || [];
      var hitRule = '';
      for (var r = 0; r < rules.length; r++) {
        var rule = String(rules[r]).toLowerCase().trim();
        var kw = rule.replace(/^no\s+/, '');
        if ((kw === 'drinks' || kw === 'alcohol') && category === 'drinks') {
          hitRule = rule;
          break;
        }
        if ((rule === 'veg' || rule === 'vegetarian' || kw === 'nonveg' || kw === 'meat') && NON_VEG_RE.test(text)) {
          hitRule = rule;
          break;
        }
        if (kw.length >= 3 && new RegExp('\\b' + kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(text)) {
          hitRule = rule;
          break;
        }
      }
      if (hitRule) excluded.push({ id: id, rule: hitRule });
      else kept.push(id);
    }
    return { participants: kept.length ? kept : participants, excluded: kept.length ? excluded : [] };
  }

  function extractTotalAndCurrency(clause) {
    var tokens = clause
      .replace(/([₹$€£฿¥])(\d)/g, '$1 $2')
      .replace(/(\d)([₹$€£฿¥])/g, '$1 $2')
      .replace(/(\d)(rs|inr|usd|eur|gbp|aed|sgd|thb|myr|jpy|aud|cad|chf|idr|vnd|lkr|npr|rupees?|dollars?|euros?|pounds?|dirhams?|baht|yen|bucks)\b/ig, '$1 $2')
      .split(/\s+/);
    var amountPaise = null;
    var currency = null;
    var amountIndices = {};

    for (var i = 0; i < tokens.length; i++) {
      var clean = tokens[i].replace(/[,.;:!?]+$/, '');
      if (!clean) continue;
      var amt = Money.parseAmount(clean);
      if (amt !== null && amountPaise === null) {
        // Ignore numbers directly tagged as percentages or share counts.
        var next = (tokens[i + 1] || '').toLowerCase().replace(/[,.;:!?]+$/, '');
        if (clean.indexOf('%') !== -1 || /^shares?$/i.test(next)) continue;
        amountPaise = amt;
        amountIndices[i] = true;

        var prevCur = Money.normalizeCurrency(tokens[i - 1]);
        var nextCur = Money.normalizeCurrency(next);
        if (prevCur) {
          currency = prevCur;
          amountIndices[i - 1] = true;
        } else if (nextCur) {
          currency = nextCur;
          amountIndices[i + 1] = true;
        }
      }
    }

    var leftover = [];
    for (var j = 0; j < tokens.length; j++) {
      if (!amountIndices[j]) leftover.push(tokens[j]);
    }
    return {
      amount_paise: amountPaise,
      currency: currency,
      remaining: leftover.join(' ').trim()
    };
  }

  function parseQuery(text, botUsername) {
    var clean = stripBotMention(text, botUsername);
    var low = clean.toLowerCase().replace(/[?!.]+$/g, '').trim();
    if (!low) return null;

    if (/^(me|mine|where do i stand|my balance|my balances|how much do i owe|what do i owe|stand)\b/.test(low) && !/\d/.test(low)) {
      return { kind: 'query', query: 'my_balance' };
    }
    if (/^(balances?|who owes who|who owes whom|status)\b/.test(low)) {
      return { kind: 'query', query: 'group_balances' };
    }
    if (/^(who paid most|top spender|biggest spender)\b/.test(low)) {
      return { kind: 'query', query: 'top_spender' };
    }
    // "how much did we spend on food", "how much drinks"; but "how much is the train" asks a
    // price, which is a question for AI, not a sum of this group's spending.
    var mCat = low.match(/^how much (did we spend |have we spent |did i spend |have i spent |we spent |spent )?(on )?([a-z0-9\s]+)$/);
    if (mCat && !mCat[1] && !mCat[2] && /^(?:is|are|was|were|does|do|will|would|should|can|could|for|to|it|a|an|the|per)\b/.test(mCat[3])) mCat = null;
    if (mCat) {
      var topic = mCat[3].replace(/\b(total|overall|all|in total|so far)\b/g, '').trim();
      return { kind: 'query', query: topic ? 'spend_category' : 'total_spent', topic: topic };
    }
    if (/^(total spent|total spend|how much spent)\b/.test(low)) {
      return { kind: 'query', query: 'total_spent' };
    }
    return null;
  }

  var PAYMENT_NOISE = { to: 1, back: 1, rs: 1, inr: 1, rupees: 1, rupee: 1, the: 1, money: 1, via: 1, on: 1, by: 1, upi: 1, gpay: 1, cash: 1, phonepe: 1, paytm: 1, just: 1 };

  // Resolves a name made of 1-3 words ("Amit", "Amit K", "me").
  function resolvePerson(words, membersList, actorId) {
    if (!words.length || words.length > 3) return { status: 'unknown', query: words.join(' ') };
    return resolveName(words.join(' '), membersList, actorId);
  }

  // Money moving between two people: "Amit paid me 500", "I paid Riya 500",
  // "paid Amit 500", "I paid 500 to Amit", "Riya gave Amit 200", "Riya -> Amit 200".
  function parsePayment(clean, membersList, actorId) {
    var normalized = clean
      .replace(/\s*(->|→|=>)\s*/g, ' sent ')
      .replace(/[,!?]+(?=\s|$)/g, ' ')
      .replace(/\.(?=\s|$)/g, ' ');
    var extracted = extractTotalAndCurrency(normalized);
    if (!extracted.amount_paise) return null;
    var words = extracted.remaining.split(/\s+/).filter(function (w) {
      return w && !PAYMENT_NOISE[w.toLowerCase()];
    });
    var vi = -1;
    for (var i = 0; i < words.length; i++) {
      var lw = words[i].toLowerCase();
      if (lw === 'paid' || PAYMENT_VERBS[lw]) { vi = i; break; }
    }
    if (vi === -1) return null;
    var before = words.slice(0, vi);
    var after = words.slice(vi + 1);
    if (!after.length) return null;
    var fromRes = before.length ? resolvePerson(before, membersList, actorId) : resolveName('me', membersList, actorId);
    var toRes = resolvePerson(after, membersList, actorId);
    if (fromRes.status === 'unknown' || toRes.status === 'unknown') return null;
    if (fromRes.status === 'ambiguous' || toRes.status === 'ambiguous') {
      var amb = fromRes.status === 'ambiguous' ? fromRes : toRes;
      return {
        status: 'error',
        message: 'Which ' + amb.query + '? ' + amb.candidates.map(function (c) { return c.name; }).join(' or ') + '? Please use the full name.'
      };
    }
    if (fromRes.member.id === toRes.member.id) return null;
    return {
      status: 'ok',
      kind: 'payment',
      from_id: fromRes.member.id,
      to_id: toRes.member.id,
      amount_paise: extracted.amount_paise,
      currency: extracted.currency
    };
  }

  // "Riya owes me 300" / "I owe Riya 300 for tickets": one person owes the whole amount.
  function parseOwe(clean, state, actorId) {
    var m = /^(.+?)\s+owes?\s+(.+)$/i.exec(clean);
    if (!m) return null;
    var membersList = Ledger.namedMembers(state);
    var tail = m[2];
    var desc = '';
    var forIdx = tail.search(/\bfor\b/i);
    if (forIdx > 0) {
      desc = tail.slice(forIdx + 3).trim();
      tail = tail.slice(0, forIdx);
    }
    var extracted = extractTotalAndCurrency(tail);
    if (!extracted.amount_paise) return null;
    var credWords = extracted.remaining.split(/\s+/).filter(function (w) { return w && !PAYMENT_NOISE[w.toLowerCase()]; });
    var debtor = resolvePerson(m[1].trim().split(/\s+/), membersList, actorId);
    var creditor = resolvePerson(credWords, membersList, actorId);
    if (!credWords.length || m[1].trim().split(/\s+/).length > 3) return null;
    var stuck = debtor.status !== 'exact' ? { res: debtor, role: 'split' } : creditor.status !== 'exact' ? { res: creditor, role: 'payer' } : null;
    if (stuck && stuck.res.status === 'ambiguous') {
      return { status: 'error', message: 'Which ' + stuck.res.query + '? ' + stuck.res.candidates.map(function (c) { return c.name; }).join(' or ') + '? Please use the full name.' };
    }
    if (stuck) {
      // Ask to add the unknown person, then finish as "<debtor> owes the whole amount".
      var dName = debtor.status === 'exact' ? debtor.member.name.split(/\s+/)[0] : m[1].trim();
      return {
        status: 'unknown_member',
        role: stuck.role,
        query: stuck.res.query,
        candidates: [],
        draft: {
          desc: desc ? desc.charAt(0).toUpperCase() + desc.slice(1) : 'Owed',
          category: guessCategory(desc),
          amount_paise: extracted.amount_paise,
          orig_amount_paise: extracted.amount_paise,
          orig_currency: state.settings.base_currency || 'INR',
          fx_rate: 1,
          payer_id: creditor.status === 'exact' ? creditor.member.id : '',
          from_kitty: false,
          splitPart: dName + ' ' + (extracted.amount_paise / 100)
        }
      };
    }
    if (debtor.member.id === creditor.member.id) return null;
    var shares = {};
    shares[debtor.member.id] = extracted.amount_paise;
    var d = desc ? desc.charAt(0).toUpperCase() + desc.slice(1) : 'Owed';
    return {
      status: 'ok',
      kind: 'expense',
      desc: d,
      category: guessCategory(d),
      amount_paise: extracted.amount_paise,
      orig_amount_paise: extracted.amount_paise,
      orig_currency: state.settings.base_currency || 'INR',
      fx_rate: 1,
      payer_id: creditor.member.id,
      shares: shares,
      split_mode: 'exact',
      from_kitty: false,
      excluded_by_rule: []
    };
  }

  // True when every comma/and-separated part names a known member ("Riya and me").
  function isMemberList(text, membersList, actorId) {
    var parts = String(text || '').replace(/[.!?]+$/, '').split(/\s*(?:,|\band\b|&)\s*/i).map(function (x) { return x.trim(); }).filter(Boolean);
    if (!parts.length) return false;
    return parts.every(function (part) {
      var lw = part.toLowerCase();
      if (ALL_WORDS[lw] || ME_WORDS[lw] || isAllPhrase(part)) return true;
      return resolveName(part, membersList, actorId).status === 'exact';
    });
  }

  // "Ravi and Riya": two or more names, at least one known; the unknown ones get an "Add" prompt.
  function looksLikeNameList(text, membersList, actorId) {
    var parts = String(text || '').replace(/[.!?]+$/, '').split(/\s*(?:,|\band\b|&)\s*/i).map(function (x) { return x.trim(); }).filter(Boolean);
    if (parts.length < 2) return false;
    var known = 0;
    var ok = parts.every(function (part) {
      var lw = part.toLowerCase();
      if (ALL_WORDS[lw] || ME_WORDS[lw] || isAllPhrase(part) || resolveName(part, membersList, actorId).status !== 'unknown') { known++; return true; }
      return /^[A-Z@][A-Za-z0-9_.]*(?:\s+[A-Z][A-Za-z0-9_.]*){0,2}$/.test(part);
    });
    return ok && known > 0;
  }

  // "with Zoya" / "with @zoya" / "with gigi" (someone removed): one person, not a side dish.
  // "biryani 300 with raita" stays a description, since raita is lower-case and nobody's name.
  function oneNameAfterWith(text, state) {
    var part = String(text || '').replace(/[.!?]+$/, '').trim();
    if (!part || /\s*(?:,|\band\b|&)\s*/i.test(part)) return false;
    if (/^@[A-Za-z0-9_]+$/.test(part) || /^[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?$/.test(part)) return true;
    var low = part.toLowerCase();
    return state.memberOrder.some(function (id) { return String(state.members[id].name || '').trim().toLowerCase() === low; });
  }

  // The person a percentage belongs to, without the words around it:
  // "mine is only" → "me", "Riya's share" → "riya", "split among grp mine is" → "me".
  var PCT_FILLER = /^(?:only|just|will|would|be|pay|pays|paying|take|takes|taking|gets|has|share|shares|part|portion|mine|my|myself)$/;
  function percentOwner(part) {
    var words = String(part || '').toLowerCase().replace(/'s\b/g, '').split(/\s+/).filter(Boolean);
    var isMe = words.some(function (w) { return ME_WORDS[w] || w === 'mine' || w === 'my'; });
    var rest = words.filter(function (w) { return !FILLER[w] && !ME_WORDS[w] && !PCT_FILLER.test(w) && !isAllPhrase(w); });
    if (isMe && !rest.length) return 'me';
    return rest.length ? rest.join(' ') : part;
  }

  function parseSplitSpec(splitText, totalPaise, state, actorId, payerId) {
    var membersList = Ledger.activeMembersForDay(state);
    var allMembersList = Ledger.namedMembers(state);
    var raw = String(splitText || '').trim();
    var unresolved = [];

    function resolveMemberToken(tok) {
      var res = resolveName(tok, allMembersList, actorId);
      if (res.status === 'exact') return res.member.id;
      unresolved.push({ token: tok, res: res });
      return null;
    }

    var allTarget = raw.replace(/^(?:split\s+)?(?:(?:for|between|among|amongst|with)\s+)?/i, '').replace(/\s+equally\.?$/i, '');
    if (!raw || /^(?:split\s+)?equally\.?$/i.test(raw) || isAllPhrase(allTarget)) {
      var idsAll = membersList.map(function (m) { return m.id; });
      return { status: 'ok', split_mode: 'equal', ids: idsAll, explicitIds: {}, unresolved: [], split_all: true };
    }

    // 1. "everyone except Amit[, Priya]"
    var excMatch = raw.match(/(?:everyone|all|sab|sabhi)?\s*(?:except|excluding|minus|without|chhodke|chhod)\s+(.+)/i);
    if (excMatch) {
      var excTokens = excMatch[1].split(/\s*(?:,|\band\b|&)\s*/i).map(function (s) { return s.trim(); }).filter(Boolean);
      var excludeIds = {};
      for (var ei = 0; ei < excTokens.length; ei++) {
        var eid = resolveMemberToken(excTokens[ei]);
        if (eid) excludeIds[eid] = true;
      }
      if (unresolved.length) return { status: 'unresolved', unresolved: unresolved };
      var keptIds = membersList.map(function (m) { return m.id; }).filter(function (id) { return !excludeIds[id]; });
      return { status: 'ok', split_mode: 'except', ids: keptIds, explicitIds: {}, unresolved: [] };
    }

    // 2. Percentages: "Rahul 40% Priya 60%"
    if (/%/.test(raw)) {
      var pctMap = {};
      var pctSum = 0;
      var pctExplicit = {};
      var pctRe = /([A-Za-z@][A-Za-z0-9_.']*(?:\s+[A-Za-z@][A-Za-z0-9_.']*)*)\s+(\d+(?:\.\d+)?)\s*%/g;
      var pm;
      while ((pm = pctRe.exec(raw)) !== null) {
        var namePart = percentOwner(pm[1].replace(/^(?:split|between|among|and|,)\s+/i, '').trim());
        var pid = resolveMemberToken(namePart);
        if (pid) {
          var val = parseFloat(pm[2]);
          pctMap[pid] = val;
          pctExplicit[pid] = true;
          pctSum += val;
        }
      }
      if (unresolved.length) return { status: 'unresolved', unresolved: unresolved };
      // Named people's percentages short of 100: everyone else shares the rest ("mine is only 20%").
      var pctRest = membersList.map(function (m) { return m.id; }).filter(function (id) { return pctMap[id] === undefined; });
      if (Object.keys(pctMap).length >= 1 && pctSum < 99.5 && pctRest.length) {
        pctRest.forEach(function (id) { pctMap[id] = (100 - pctSum) / pctRest.length; });
        pctSum = 100;
      }
      if (Object.keys(pctMap).length >= 2 && Math.abs(pctSum - 100) <= 0.5) {
        return {
          status: 'ok',
          split_mode: 'percent',
          shares: Money.splitByWeights(totalPaise, pctMap),
          explicitIds: pctExplicit
        };
      }
    }

    // 3. Shares: "Rahul 2 shares Priya 1 share" or "Rahul 2x Priya 1x"
    if (/\b\d+(?:\.\d+)?\s*(?:shares?|x)\b/i.test(raw)) {
      var shMap = {};
      var shExplicit = {};
      var shRe = /([A-Za-z@][A-Za-z0-9_.']*(?:\s+[A-Za-z@][A-Za-z0-9_.']*)*)\s+(\d+(?:\.\d+)?)\s*(?:shares?|x)\b/gi;
      var sm;
      while ((sm = shRe.exec(raw)) !== null) {
        var sName = percentOwner(sm[1].replace(/^(?:split|between|among|and|,)\s+/i, '').trim());
        var sid = resolveMemberToken(sName);
        if (sid) {
          shMap[sid] = parseFloat(sm[2]);
          shExplicit[sid] = true;
        }
      }
      if (unresolved.length) return { status: 'unresolved', unresolved: unresolved };
      if (Object.keys(shMap).length >= 1) {
        // "Amit takes 2 shares" or "split all, Amit 2 shares": everyone not named has 1 share
        // (one person alone with shares would just mean they pay it all).
        if (Object.keys(shMap).length === 1 || /\b(?:all|everyone|everybody|grp|group|gang|sab|sabhi)\b/i.test(raw)) {
          membersList.forEach(function (m) { if (shMap[m.id] === undefined) shMap[m.id] = 1; });
        }
        return {
          status: 'ok',
          split_mode: 'shares',
          shares: Money.splitByWeights(totalPaise, shMap),
          explicitIds: shExplicit
        };
      }
    }

    // 4. Exact amounts: "Rahul 400 Priya 600"
    if (/\d/.test(raw)) {
      var exMap = {};
      var exExplicit = {};
      var exSum = 0;
      var exRe = /([A-Za-z@][A-Za-z0-9_.]*(?:\s+[A-Za-z@][A-Za-z0-9_.]*)*)\s+(\d[\d,]*(?:\.\d{1,2})?)/g;
      var xm;
      while ((xm = exRe.exec(raw)) !== null) {
        var xName = xm[1].replace(/^(?:split|between|among|and|,)\s+/i, '').trim();
        var xid = resolveMemberToken(xName);
        var xAmt = Money.parseAmount(xm[2]);
        if (xid && xAmt !== null) {
          exMap[xid] = xAmt;
          exExplicit[xid] = true;
          exSum += xAmt;
        }
      }
      if (unresolved.length) return { status: 'unresolved', unresolved: unresolved };
      if (Object.keys(exMap).length >= 1) {
        if (Math.abs(exSum - totalPaise) <= 100) {
          return { status: 'ok', split_mode: 'exact', shares: exMap, explicitIds: exExplicit };
        }
        return { status: 'bad_sum', expected: totalPaise, got: exSum };
      }
    }

    // 5. Explicit name list: "split Rahul and Priya" / "with Priya and Amit" / "between Rahul, Priya, Amit"
    var hasWith = /\bwith\b/i.test(raw);
    var cleanedList = raw
      .replace(/^(?:split\s+by|split\s+with|split\s+between|split\s+among|split|between|among|with|by|for)\s+/i, '')
      .trim();
    var parts = cleanedList.split(/\s*(?:,|\band\b|&)\s*/i).map(function (s) { return s.trim(); }).filter(Boolean);
    var pickedIds = [];
    var explicitMap = {};
    for (var pi = 0; pi < parts.length; pi++) {
      var tok = parts[pi].replace(/^(?:and|with|by)\s+/i, '').trim();
      if (!tok) continue;
      if (ALL_WORDS[tok.toLowerCase()] || isAllPhrase(tok)) {
        var allIds = membersList.map(function (m) { return m.id; });
        return { status: 'ok', split_mode: 'equal', ids: allIds, explicitIds: {}, unresolved: [], split_all: true };
      }
      var directRes = resolveName(tok, allMembersList, actorId);
      if (directRes.status === 'unknown' && /\s+/.test(tok)) {
        var subTokens = tok.split(/\s+/);
        for (var si = 0; si < subTokens.length; si++) {
          var subId = resolveMemberToken(subTokens[si]);
          if (subId && pickedIds.indexOf(subId) === -1) {
            pickedIds.push(subId);
            explicitMap[subId] = true;
          }
        }
      } else {
        var resolvedId = resolveMemberToken(tok);
        if (resolvedId && pickedIds.indexOf(resolvedId) === -1) {
          pickedIds.push(resolvedId);
          explicitMap[resolvedId] = true;
        }
      }
    }
    if (unresolved.length) return { status: 'unresolved', unresolved: unresolved };
    if (hasWith && payerId && pickedIds.indexOf(payerId) === -1) {
      pickedIds.unshift(payerId);
      explicitMap[payerId] = true;
    }
    if (pickedIds.length) {
      return { status: 'ok', split_mode: 'equal', ids: pickedIds, explicitIds: explicitMap, unresolved: [] };
    }
    return null;
  }

  // A word that is exactly someone's first name, full name or @username (or "me"): no fuzzy
  // matching, so "cab" or "veg" is never taken for a person.
  function exactPerson(word, membersList) {
    var w = String(word || '').replace(/^@/, '').replace(/[,.!]+$/, '').toLowerCase();
    if (!w) return false;
    if (ME_WORDS[w]) return true;
    return membersList.some(function (m) {
      var full = String(m.name || '').trim().toLowerCase();
      return full === w || full.split(/\s+/)[0] === w || String(m.username || '').replace(/^@/, '').toLowerCase() === w;
    });
  }

  // "put on Charan only", "for Riya and Amit only", "only for Riya": those people take the
  // whole cost. Only names that are surely members count, so "300 only" or "veg only" stay as
  // they were. Returns the amount part and a "for …" split, or null.
  var ONLY_LINK = /^(?:and|put|charge|add|keep|bill|split|it|this|that|on|for|to|by|with|between|among|amongst)$/i;
  function onlySplit(working, membersList) {
    var words = String(working || '').replace(/[.!]+$/, '').trim().split(/\s+/);
    var at = -1;
    for (var i = words.length - 1; i >= 0; i--) if (/^only$/i.test(words[i])) { at = i; break; }
    if (at < 1) return null;
    var names = [];
    var headEnd;
    if (at === words.length - 1) {
      var j = at - 1;
      while (j >= 0) {
        if (exactPerson(words[j], membersList)) { names.unshift(words[j].replace(/,$/, '')); j--; continue; }
        if (names.length && /^(?:and|&)$/i.test(words[j]) && j > 0 && exactPerson(words[j - 1], membersList)) { j--; continue; }
        break;
      }
      headEnd = j + 1;
    } else {
      var k = at + 1;
      while (k < words.length && /^(?:for|on|to|by)$/i.test(words[k])) k++;
      for (; k < words.length; k++) {
        if (exactPerson(words[k], membersList)) names.push(words[k].replace(/,$/, ''));
        else if (!/^(?:and|&)$/i.test(words[k])) return null;
      }
      headEnd = at;
    }
    if (!names.length) return null;
    var head = words.slice(0, headEnd);
    // "put on Sai Charan only" when the member is just "Charan": up to two words between
    // "on/for/to" and the name are the rest of that name, not the description.
    for (var b = 1; b <= 2 && b < head.length; b++) {
      if (/^(?:on|for|to)$/i.test(head[head.length - 1 - b]) &&
          head.slice(head.length - b).every(function (w) { return /^[a-z@][a-z0-9_.']*$/i.test(w) && !ONLY_LINK.test(w); })) {
        head = head.slice(0, head.length - b);
        break;
      }
    }
    while (head.length && ONLY_LINK.test(head[head.length - 1])) head.pop();
    var mainPart = head.join(' ');
    if (!extractTotalAndCurrency(mainPart).amount_paise) return null;
    return { mainPart: mainPart, splitPart: 'for ' + names.join(', ') };
  }

  function parseExpense(clean, state, actorId) {
    var membersList = Ledger.namedMembers(state);
    var fromKitty = /\bkitty\b|\b(?:group|common|the) fund\b|\bfrom fund\b/i.test(clean);

    // Split text into main clause and split clause around explicit split markers or comma.
    // Strip a leading command verb like "split ₹3,000 among all" before locating the split marker.
    var working = clean.replace(/^(?:split|add|log)\s+(?=(?:the\s+)?(?:expense|bill|cost|[₹$€£฿¥\d]))/i, '');
    var only = onlySplit(working, membersList);
    // "pizza 300 only" means just ₹300: the "only" is not part of the description.
    if (!only) working = working.replace(/(\d)(\s*(?:\/-|rs\.?|inr|rupees))?\s+only\b(?!\s+(?:for|on|to|by)\b)/i, '$1$2');
    var mainPart = working;
    var splitPart = '';

    var markerIdx = -1;
    var splitMarker = working.match(/(?:,\s+|,(?=[A-Za-z@]))(.+)$/);
    // "dinner, drinks 2400": a comma before the amount is part of the description.
    if (splitMarker && !extractTotalAndCurrency(working.slice(0, splitMarker.index)).amount_paise) splitMarker = null;
    var forNames = working.match(/^(.*\S)\s+for\s+((?:(?!\bfor\b).)+)$/i);
    // "dinner 600 with Riya and Zoya": you and them, as in Splitwise. Only names after the amount,
    // so "coffee with friends 300" stays a description.
    var withNames = working.match(/^(.*\S)\s+with\s+((?:(?!\bwith\b).)+)$/i);
    if (only) {
      mainPart = only.mainPart;
      splitPart = only.splitPart;
    } else if (!splitMarker && withNames &&
        (isMemberList(withNames[2], membersList, actorId) || looksLikeNameList(withNames[2], membersList, actorId) ||
          oneNameAfterWith(withNames[2], state)) &&
        extractTotalAndCurrency(withNames[1]).amount_paise) {
      mainPart = withNames[1].trim();
      splitPart = 'for me and ' + withNames[2].trim().replace(/^(?:me|myself)\s+and\s+/i, '');
    } else if (!splitMarker && forNames &&
        (isMemberList(forNames[2], membersList, actorId) || looksLikeNameList(forNames[2], membersList, actorId)) &&
        extractTotalAndCurrency(forNames[1]).amount_paise) {
      mainPart = forNames[1].trim();
      splitPart = 'for ' + forNames[2].trim();
    } else if (splitMarker) {
      markerIdx = splitMarker.index;
      mainPart = working.slice(0, markerIdx).trim();
      splitPart = splitMarker[1].trim();
    } else {
      var kwMatch = working.match(/\b(everyone\s+except|all\s+except|sab\s+except|except|excluding|without|split\s+by|split\s+with|split\s+between|split\s+among|split|between|among|for\s+all|for\s+everyone|sab\s+mein|sabme|sabmein)\b/i);
      if (kwMatch && kwMatch.index > 0) {
        markerIdx = kwMatch.index;
        mainPart = working.slice(0, markerIdx).trim();
        splitPart = working.slice(markerIdx).trim();
      } else {
        // Check trailing "<name> <num>% / <num> share" pattern without comma.
        var tailMatch = working.match(/\s+([A-Za-z@][A-Za-z0-9_.'\s]{0,18}\s+\d+(?:\.\d+)?(?:\s*%|\s*(?:shares?|x)\b).*)$/i);
        // Or trailing exact amounts per person: "bill 1000 Riya 400 Priya 600".
        var exactTail = working.match(/\s+((?:[A-Za-z@][A-Za-z0-9_.]*\s+\d[\d,]*(?:\.\d{1,2})?\s*){2,})$/);
        if (tailMatch) {
          mainPart = working.slice(0, tailMatch.index).trim();
          splitPart = tailMatch[1].trim();
        } else if (exactTail && extractTotalAndCurrency(working.slice(0, exactTail.index)).amount_paise) {
          var pairNames = exactTail[1].match(/[A-Za-z@][A-Za-z0-9_.]*/g) || [];
          var allKnown = pairNames.every(function (n) {
            return ME_WORDS[n.toLowerCase()] || resolveName(n, membersList, actorId).status === 'exact';
          });
          if (allKnown) {
            mainPart = working.slice(0, exactTail.index).trim();
            splitPart = exactTail[1].trim();
          }
        }
      }
    }

    var amtInfo = extractTotalAndCurrency(mainPart);
    if (!amtInfo.amount_paise) return null;

    var rem = amtInfo.remaining;
    var payerId = String(actorId);
    var unresolvedPayer = null;

    // Detect payer in remaining main clause:
    //   "I paid", "maine diya", "paid by Rahul", "paid me", "Rahul paid"
    // Words after "paid" like "for", "to", "on" start the description, not a payer.
    var NOT_PAYER = /^(for|to|on|in|at|the|a|an|of|with|split|between|among|amongst|each|equally|everyone|all|rs|inr|bill|it|this|that)$/i;
    var mPaidBy = rem.match(/\bpaid\s+by\s+([A-Za-z@][A-Za-z0-9_.]+)\b/i);
    var mNamePaid = rem.match(/\b([A-Za-z@][A-Za-z0-9_.]+)\s+(?:paid|diya|spent)\b/i);
    var mPaidName = rem.match(/\bpaid\s+([A-Za-z@][A-Za-z0-9_.]+)\b/i);
    if (mNamePaid && (NOT_PAYER.test(mNamePaid[1]) || FILLER[mNamePaid[1].toLowerCase()] && !ME_WORDS[mNamePaid[1].toLowerCase()])) mNamePaid = null;
    if (mPaidName && NOT_PAYER.test(mPaidName[1])) mPaidName = null;
    // Prefer whichever side of "paid" is a known person: "450 cab paid me" → me, not "cab".
    function knownPerson(match) {
      if (!match) return false;
      var w = match[1].toLowerCase();
      return Boolean(ME_WORDS[w]) || resolveName(match[1], membersList, actorId).status !== 'unknown';
    }
    var payerToken = null;
    var payerMatch = mPaidBy ||
      (knownPerson(mNamePaid) && mNamePaid) ||
      (knownPerson(mPaidName) && mPaidName) ||
      mNamePaid || mPaidName;
    if (payerMatch) {
      payerToken = payerMatch[1];
      rem = (rem.slice(0, payerMatch.index) + ' ' + rem.slice(payerMatch.index + payerMatch[0].length)).trim();
    }

    if (payerToken && !fromKitty) {
      var pRes = resolveName(payerToken, membersList, actorId);
      if (pRes.status === 'exact') payerId = pRes.member.id;
      else unresolvedPayer = pRes;
    }

    // Build clean expense description from leftover non-filler tokens.
    var descWords = rem.split(/\s+/).filter(function (w) {
      var lw = w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
      return lw && !FILLER[lw] && !ME_WORDS[lw];
    });
    var descRaw = descWords.join(' ').trim() || 'Expense';
    var desc = descRaw.charAt(0).toUpperCase() + descRaw.slice(1);
    var category = guessCategory(desc);

    var baseCurrency = state.settings.base_currency || 'INR';
    var origCurrency = amtInfo.currency || baseCurrency;
    var origPaise = amtInfo.amount_paise;
    var fxRate = origCurrency === baseCurrency ? 1 : Money.getFxRate(origCurrency, baseCurrency);
    var basePaise = origCurrency === baseCurrency ? origPaise : Money.convertPaise(origPaise, fxRate);

    if (unresolvedPayer) {
      return {
        status: unresolvedPayer.status === 'ambiguous' ? 'disambiguate' : 'unknown_member',
        role: 'payer',
        query: unresolvedPayer.query,
        candidates: unresolvedPayer.candidates || [],
        draft: {
          desc: desc,
          category: category,
          amount_paise: basePaise,
          orig_amount_paise: origPaise,
          orig_currency: origCurrency,
          fx_rate: fxRate,
          from_kitty: fromKitty,
          splitPart: splitPart
        }
      };
    }

    var splitRes = parseSplitSpec(splitPart, basePaise, state, actorId, payerId);
    if (!splitRes) return null;

    if (splitRes.status === 'bad_sum') {
      return { status: 'error', message: 'Split amounts add up to ' + Money.formatPaise(splitRes.got, baseCurrency) + ', expected ' + Money.formatPaise(splitRes.expected, baseCurrency) + '.' };
    }
    if (splitRes.status === 'unresolved') {
      var firstUnres = splitRes.unresolved[0];
      return {
        status: firstUnres.res.status === 'ambiguous' ? 'disambiguate' : 'unknown_member',
        role: 'split',
        query: firstUnres.token,
        candidates: firstUnres.res.candidates || [],
        draft: {
          desc: desc,
          category: category,
          amount_paise: basePaise,
          orig_amount_paise: origPaise,
          orig_currency: origCurrency,
          fx_rate: fxRate,
          payer_id: payerId,
          from_kitty: fromKitty,
          splitPart: splitPart
        }
      };
    }

    var shares = splitRes.shares;
    var excludedByRule = [];
    if (!shares) {
      var filtered = applyStandingRules(desc, category, splitRes.ids, splitRes.explicitIds || {}, state.members);
      shares = Money.splitEqual(basePaise, filtered.participants);
      excludedByRule = filtered.excluded;
    }

    return {
      status: 'ok',
      kind: 'expense',
      desc: desc,
      category: category,
      amount_paise: basePaise,
      orig_amount_paise: origPaise,
      orig_currency: origCurrency,
      fx_rate: fxRate,
      payer_id: fromKitty ? '' : payerId,
      shares: shares,
      split_mode: splitRes.split_mode,
      split_all: Boolean(splitRes.split_all),
      from_kitty: fromKitty,
      excluded_by_rule: excludedByRule
    };
  }

  // A message that is only an amount ("45000", "45k lkr", "₹12,000"), for "How much was it?".
  // currency is null when none was written.
  function readAmount(text) {
    var t = String(text || '').trim();
    if (!t || /[a-z]{3,}\s+[a-z]{3,}/i.test(t.replace(/\b(?:sri\s+lankan|thai|us)\s+/i, ''))) return null;
    var info = extractTotalAndCurrency(t);
    if (!info.amount_paise) return null;
    var rest = String(info.remaining || '').split(/\s+/).filter(function (w) {
      var lw = w.toLowerCase().replace(/[^a-z]/g, '');
      return lw && !FILLER[lw] && !/^(?:only|approx|about|around|total|it|was|lkr|thb|rs|inr)$/.test(lw);
    });
    if (rest.length) return null;
    return { amount_paise: info.amount_paise, currency: info.currency || null };
  }

  // "what is the Marriott price", "how much is 300 USD in INR?": a question, never an expense.
  function looksLikeQuestion(clean) {
    return /\?\s*$/.test(clean) || /^(?:what|what's|whats|how|why|which|who|whom|when|where)\b/i.test(clean);
  }

  // Words a plain "dinner 2400 I paid" never leaves in its description. When one is left, the
  // parser probably read only part of the message ("put on Charan only" saved as an equal split
  // named "Put sai"), so AI should read it first and the parser's reading is only the fallback.
  var NOT_PLAIN = /^(?:only|just|put|charge|each|per|half|double|twice|triple|except|but|not|no|instead|minus|plus|extra|more|less|owe|owes|owed|share|shares|rest|remaining|other|others|price|prices|cost|costs|estimate|estimated|approx|approximately|around|about|roughly|find|check|search|tell|look|he|she|they|him|her|them|his|their|someone|somebody|divide|divided|undo|delete|remove|change|edit|update|refund|later|tomorrow|night|nights|per)$/i;
  function needsAi(parsed, clean, state, actorId) {
    if (!parsed || parsed.status !== 'ok' || parsed.kind !== 'expense') return false;
    if (looksLikeQuestion(String(clean || '').trim())) return true;
    var words = String(parsed.desc || '').toLowerCase().split(/\s+/).map(function (w) {
      return w.replace(/^[^a-z0-9@]+|[^a-z0-9]+$/g, '');
    }).filter(Boolean);
    if (words.length > 3) return true;
    var membersList = Ledger.namedMembers(state);
    return words.some(function (w) { return NOT_PLAIN.test(w) || (!ME_WORDS[w] && exactPerson(w, membersList, actorId)); });
  }

  function parseMessage(text, state, actorId, botUsername) {
    var clean = stripBotMention(text, botUsername);
    if (!clean) return null;

    var q = parseQuery(clean, botUsername);
    if (q) return q;

    var membersList = Ledger.namedMembers(state);
    var pay = parsePayment(clean, membersList, actorId);
    if (pay) return pay;

    var owe = parseOwe(clean, state, actorId);
    if (owe) return owe;

    var exp = parseExpense(clean, state, actorId);
    if (exp && exp.status !== 'error' && looksLikeQuestion(clean)) {
      return { status: 'unsure', message: 'question' };
    }
    // "mine is only 20%" or "I take 2 shares" that the split above did not use: a plain equal
    // split would be confidently wrong, so say unsure and let AI (or the person) be precise.
    if (exp && exp.status === 'ok' && exp.kind === 'expense' && !/^(percent|shares|exact)$/.test(exp.split_mode || '') &&
        (/\d\s*%(?!\s*(?:tip|tax|gst|service|discount|off|cashback)\b)/i.test(clean) || /\b\d+(?:\.\d+)?\s*shares?\b/i.test(clean))) {
      return { status: 'unsure', message: 'split' };
    }
    // "20%" or "owe" read as a person's name: not a missing member, just a sentence the parser can't split.
    if (exp && exp.status === 'unknown_member' && /[\d%]|\b(?:owe|owes|pay|pays|paying|take|takes|share|shares|more|less|extra|half)\b/i.test(String(exp.query || ''))) {
      return { status: 'unsure', message: 'split' };
    }
    return exp;
  }

  return {
    guessCategory: guessCategory,
    resolveName: resolveName,
    isAllPhrase: isAllPhrase,
    stripBotMention: stripBotMention,
    applyStandingRules: applyStandingRules,
    parseQuery: parseQuery,
    parsePayment: parsePayment,
    parseSplitSpec: parseSplitSpec,
    parseMessage: parseMessage,
    needsAi: needsAi,
    readAmount: readAmount
  };
})();

if (typeof module !== 'undefined') module.exports = Parser;
