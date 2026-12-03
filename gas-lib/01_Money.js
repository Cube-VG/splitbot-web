/**
 * Money, Indian rupee formatting, and multi-currency conversion.
 * Internal amounts are integer paise (1/100 of base currency) to avoid float drift.
 */
var Money = (function () {
  var STATIC_RATES_TO_INR = {
    INR: 1,
    USD: 84.5,
    EUR: 91.2,
    GBP: 107.4,
    AED: 23.0,
    SGD: 63.1,
    THB: 2.45,
    MYR: 19.1,
    JPY: 0.56,
    AUD: 55.2,
    CAD: 60.5,
    CHF: 96.0,
    IDR: 0.0053,
    VND: 0.0033,
    LKR: 0.28,
    NPR: 0.625
  };

  var CURRENCY_ALIASES = {
    '₹': 'INR', 'rs': 'INR', 'inr': 'INR', 'rupee': 'INR', 'rupees': 'INR', 'rupaye': 'INR', 'bucks': 'INR',
    '$': 'USD', 'usd': 'USD', 'dollar': 'USD', 'dollars': 'USD',
    '€': 'EUR', 'eur': 'EUR', 'euro': 'EUR', 'euros': 'EUR',
    '£': 'GBP', 'gbp': 'GBP', 'pound': 'GBP', 'pounds': 'GBP',
    'aed': 'AED', 'dirham': 'AED', 'dirhams': 'AED',
    'sgd': 'SGD',
    'thb': 'THB', 'baht': 'THB', '฿': 'THB',
    'myr': 'MYR', 'rm': 'MYR',
    'jpy': 'JPY', 'yen': 'JPY', '¥': 'JPY',
    'aud': 'AUD', 'cad': 'CAD', 'chf': 'CHF', 'idr': 'IDR', 'vnd': 'VND', 'lkr': 'LKR', 'npr': 'NPR'
  };

  function normalizeCurrency(token) {
    if (!token) return null;
    var key = String(token).trim().toLowerCase();
    if (CURRENCY_ALIASES[key]) return CURRENCY_ALIASES[key];
    var upper = key.toUpperCase();
    return STATIC_RATES_TO_INR[upper] ? upper : null;
  }

  // Valid digit groupings: plain digits, Western (1,234,567) or Indian (12,34,567).
  var AMOUNT_RE = /^(\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.(\d+))?(k)?$/;
  var LEADING_CUR_RE = /^(₹|\$|€|£|฿|¥|rs\.?|inr)\s*/;
  var TRAILING_CUR_RE = /\s*(\/-|₹|rs\.?|inr|rupees?)$/;
  var SYMBOL_CODES = { '₹': 'INR', '$': 'USD', '€': 'EUR', '£': 'GBP', '฿': 'THB', '¥': 'JPY' };

  /**
   * Parses "4,000", "₹3,000", "3000rs", "Rs.450.50", "1.5k", "2,40,000", "3000/-" into
   * { paise, currency } (currency null when the text names none). Returns null for
   * zero, negatives, malformed digit grouping and anything else.
   */
  function parseAmountWithCurrency(word) {
    if (typeof word === 'number') {
      if (!isFinite(word) || word <= 0) return null;
      var direct = Math.round(word * 100);
      return direct > 0 && direct <= Number.MAX_SAFE_INTEGER ? { paise: direct, currency: null } : null;
    }
    if (word === null || word === undefined) return null;
    var s = String(word).trim().toLowerCase();
    var currency = null;
    var lead = s.match(LEADING_CUR_RE);
    if (lead) {
      currency = SYMBOL_CODES[lead[1]] || 'INR';
      s = s.slice(lead[0].length);
    }
    var trail = s.match(TRAILING_CUR_RE);
    if (trail) {
      if (currency && currency !== 'INR') return null;
      currency = 'INR';
      s = s.slice(0, s.length - trail[0].length);
    }
    var m = s.match(AMOUNT_RE);
    if (!m) return null;
    var frac = m[2] || '';
    var mult = m[3] ? 1000 : 1;
    if (frac.length > (mult === 1 ? 2 : 3)) return null;
    // Integer arithmetic on the digit strings: no float drift for 0.29, 1.15, etc.
    var whole = Number(m[1].replace(/,/g, ''));
    var fracPaise = frac ? Number((frac + '00000').slice(0, 5)) : 0; // in 1/1000 paise
    var paise = whole * 100 * mult + Math.round(fracPaise * mult / 1000);
    if (!isFinite(paise) || paise <= 0 || paise > Number.MAX_SAFE_INTEGER) return null;
    return { paise: paise, currency: currency };
  }

  function parseAmount(word) {
    var res = parseAmountWithCurrency(word);
    return res ? res.paise : null;
  }

  function formatIndianNumber(absWhole) {
    var s = String(Math.round(absWhole));
    if (s.length <= 3) return s;
    var last = s.slice(-3);
    var rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
    return rest + ',' + last;
  }

  function formatWesternNumber(absWhole) {
    return String(Math.round(absWhole)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  // Lakh/crore grouping only where it is the local convention.
  function groupDigits(absWhole, code) {
    return (code === 'INR' || code === 'NPR') ? formatIndianNumber(absWhole) : formatWesternNumber(absWhole);
  }

  function currencySymbol(code) {
    var map = { INR: '₹', USD: '$', EUR: '€', GBP: '£', THB: '฿', JPY: '¥' };
    return map[code || 'INR'] || (code + ' ');
  }

  // Round half away from zero so −2.5 and 2.5 format symmetrically.
  function roundHalfAway(x) {
    var n = Number(x) || 0;
    return n < 0 ? -Math.round(-n) : Math.round(n);
  }

  function formatRupees(wholeAmount, currency) {
    var code = currency || 'INR';
    var rounded = roundHalfAway(wholeAmount);
    return (rounded < 0 ? '−' : '') + currencySymbol(code) + groupDigits(Math.abs(rounded), code);
  }

  function formatPaise(paise, currency) {
    var code = currency || 'INR';
    var rounded = roundHalfAway(paise);
    var sym = currencySymbol(code);
    var neg = rounded < 0;
    var abs = Math.abs(rounded);
    if (abs % 100 === 0) {
      return (neg ? '−' : '') + sym + groupDigits(abs / 100, code);
    }
    var whole = Math.floor(abs / 100);
    var frac = String(abs % 100);
    if (frac.length < 2) frac = '0' + frac;
    return (neg ? '−' : '') + sym + groupDigits(whole, code) + '.' + frac;
  }

  function getFxRate(fromCurrency, toCurrency, cache, httpGet) {
    var from = normalizeCurrency(fromCurrency || 'INR') || String(fromCurrency).toUpperCase();
    var to = normalizeCurrency(toCurrency || 'INR') || String(toCurrency).toUpperCase();
    if (from === to) return 1;

    var cacheKey = 'fx_' + from + '_' + to;
    if (cache && typeof cache.get === 'function') {
      var cached = cache.get(cacheKey);
      if (cached) {
        var parsed = parseFloat(cached);
        if (isFinite(parsed) && parsed > 0) return parsed;
      }
    }

    if (typeof httpGet === 'function') {
      try {
        var res = httpGet('https://open.er-api.com/v6/latest/' + encodeURIComponent(from));
        if (typeof res === 'string') res = JSON.parse(res);
        if (res && res.rates && typeof res.rates[to] === 'number' && res.rates[to] > 0) {
          if (cache && typeof cache.put === 'function') {
            cache.put(cacheKey, String(res.rates[to]), 43200);
          }
          return res.rates[to];
        }
      } catch (err) {
        // Offline or network timeout falls back to static reference table.
      }
    }

    var fromInr = STATIC_RATES_TO_INR[from];
    var toInr = STATIC_RATES_TO_INR[to];
    if (fromInr && toInr) return fromInr / toInr;
    return 1;
  }

  function convertPaise(origPaise, fxRate) {
    return Math.round(origPaise * (fxRate || 1));
  }

  /**
   * Splits totalPaise equally. Shares always sum to the (rounded) total exactly; the
   * leftover paise go one each to the first members in list order, so no two shares
   * differ by more than 1 paisa and the result is deterministic. Duplicate ids count once.
   */
  function splitEqual(totalPaise, memberIds) {
    var ids = [];
    var seen = {};
    for (var d = 0; d < (memberIds || []).length; d++) {
      var key = String(memberIds[d]);
      if (!seen[key]) {
        seen[key] = true;
        ids.push(key);
      }
    }
    var shares = {};
    if (!ids.length) return shares;
    var total = Math.round(Number(totalPaise) || 0);
    var base = Math.floor(total / ids.length);
    var rem = total - base * ids.length;
    for (var i = 0; i < ids.length; i++) {
      shares[ids[i]] = base + (i < rem ? 1 : 0);
    }
    return shares;
  }

  /**
   * Splits totalPaise in proportion to weights (largest-remainder method). Shares sum
   * to the (rounded) total exactly. Ties in the leftover paise go to the earlier key.
   * Non-positive or non-numeric weights get a 0 share.
   */
  function splitByWeights(totalPaise, weightsMap) {
    var ids = Object.keys(weightsMap || {});
    var shares = {};
    var weights = {};
    var sumW = 0;
    for (var i = 0; i < ids.length; i++) {
      var w = Number(weightsMap[ids[i]]);
      weights[ids[i]] = isFinite(w) && w > 0 ? w : 0;
      sumW += weights[ids[i]];
    }
    if (!(sumW > 0)) return shares;

    var total = Math.round(Number(totalPaise) || 0);
    var assigned = 0;
    var remainders = [];
    for (var j = 0; j < ids.length; j++) {
      var id = ids[j];
      var exact = (total * weights[id]) / sumW;
      var floorVal = Math.floor(exact) || 0; // no -0 for zero weights
      shares[id] = floorVal;
      assigned += floorVal;
      if (weights[id] > 0) remainders.push({ id: id, frac: exact - floorVal, order: j });
    }
    remainders.sort(function (a, b) { return (b.frac - a.frac) || (a.order - b.order); });
    var diff = total - assigned;
    for (var k = 0; k < diff; k++) {
      shares[remainders[k % remainders.length].id] += 1;
    }
    return shares;
  }

  return {
    STATIC_RATES_TO_INR: STATIC_RATES_TO_INR,
    normalizeCurrency: normalizeCurrency,
    parseAmount: parseAmount,
    parseAmountWithCurrency: parseAmountWithCurrency,
    formatRupees: formatRupees,
    formatPaise: formatPaise,
    getFxRate: getFxRate,
    convertPaise: convertPaise,
    splitEqual: splitEqual,
    splitByWeights: splitByWeights
  };
})();

if (typeof module !== 'undefined') module.exports = Money;
