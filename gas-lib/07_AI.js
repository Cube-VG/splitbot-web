/**
 * Pro AI parser: Gemini (default: voice, photos, text, UPI screenshots, Q&A)
 * and Claude (optional: photos, text, Q&A). Returns validated structured actions.
 */
if (typeof Money === 'undefined' && typeof require === 'function') {
  var Money = require('./01_Money.js');
}
if (typeof Ledger === 'undefined' && typeof require === 'function') {
  var Ledger = require('./02_Ledger.js');
}
if (typeof Parser === 'undefined' && typeof require === 'function') {
  var Parser = require('./04_Parser.js');
}

var AI = (function () {
  // "-latest" follows Google's current free Flash model, so a retired model never breaks the bot.
  var DEFAULT_GEMINI_MODEL = 'gemini-flash-latest';
  var DEFAULT_CLAUDE_MODEL = 'claude-sonnet-4-20250514';
  // Groq: free, no card. Text through GPT-OSS, voice notes through Whisper; it cannot read photos.
  var DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';
  var GROQ_WHISPER_MODEL = 'whisper-large-v3-turbo';
  var GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/';
  var GROQ_BASE = 'https://api.groq.com/openai/v1/';

  function providerError(provider, res) {
    var e = (res && res.error) || {};
    var err = new Error(provider + ': ' + (e.message || (res && res.description) || 'no answer'));
    err.provider = provider;
    err.httpCode = Number(e.code) || 0;
    var said = String(e.code || '') + ' ' + (e.status || '') + ' ' + (e.message || '');
    err.notFound = err.httpCode === 404 || /not.?found|decommissioned|does not exist/i.test(said);
    // Busy: the key was accepted but the model is overloaded or out of free quota right now.
    err.busy = [429, 500, 503, 504].indexOf(err.httpCode) !== -1 ||
      /RESOURCE_EXHAUSTED|UNAVAILABLE|high demand|overloaded|try again later|rate.?limit|quota/i.test(said);
    // Auth: the key itself was refused.
    err.auth = !err.busy && ([401, 403].indexOf(err.httpCode) !== -1 ||
      /API.?key not valid|invalid.?api.?key|API_KEY_INVALID|UNAUTHENTICATED|PERMISSION_DENIED/i.test(said));
    return err;
  }

  function buildPrompt(state, actorId, userText, mode, webNote) {
    var members = state.memberOrder.map(function (id) {
      var m = state.members[id];
      return {
        name: m.name,
        rules: m.rules || [],
        active_days: m.active_days || null
      };
    });
    var sender = state.members[String(actorId)];
    var summary = {
      base_currency: state.settings.base_currency || 'INR',
      trip_day: state.settings.trip_day || 1,
      sender_name: sender ? sender.name : 'Sender',
      members: members,
      recent_expenses: recentExpenses(state)
    };

    var instruction = [
      'You are SplitBot, the assistant in a group chat of friends who share costs. You read their chat message, voice note, receipt photo, or UPI payment screenshot.',
      'Context JSON: ' + JSON.stringify(summary),
      'Mode: ' + (mode || 'text'),
      'Return ONLY a valid JSON object matching ONE of these shapes:',
      '1) Expense: {"kind":"expense","desc":"short title","category":"food|drinks|travel|stay|bills|general","amount":123.45,"currency":"INR","payer_name":"exact member name","split_mode":"all|except|include|shares|exact|percent","exclude_names":[],"include_names":[],"shares_map":{},"from_kitty":false}',
      '2) Settlement payment: {"kind":"payment","from_name":"payer name","to_name":"receiver name","amount":123.45,"currency":"INR"}',
      '3) Itemized receipt bill photo (with multiple line items): {"kind":"bill","merchant":"Place Name","currency":"INR","total":3150,"tax":150,"payer_name":"exact member name","items":[{"name":"Item","amount":500}]}',
      '4) UPI payment screenshot: {"kind":"upi_screenshot","amount":650,"payee_name":"Receiver Name","upi_id":"","tx_ref":"","desc":"UPI payment"}',
      '5) Question about expenses: {"kind":"query","question_type":"total_spent|spend_category|top_spender|my_balance|group_balances","topic":""}',
      '6) Cannot determine: {"kind":"unknown","reason":"brief explanation, said to the person"}',
      '7) Anything else (a general question, travel or price advice, chat, how to use SplitBot): {"kind":"answer","text":"friendly, plain-text reply of at most 5 short sentences"}',
      'Use 1-5 whenever the message is about money in this group, and 7 only otherwise. People may write in any language or mix (Hinglish, Hindi, Tamil, …): reply in the language they used.',
      'When the reply depends on current facts you cannot know (today\'s prices, hotel rates, fares, exchange rates for a question, opening hours, news), add "needs_web":true and "search":"what to look up, with the likely city or place". recent_expenses hint where the group is (LKR means Sri Lanka, THB Thailand). Also give your own best guess without searching: for an expense, "amount":null plus "guess_amount" and "guess_currency" (a typical price, or null if you have no idea); for an answer, your best "text". Never put a guessed price in "amount".',
      'For split_mode percent or exact, shares_map may list only the people whose part was stated (e.g. "mine is only 20%" gives {"<sender_name>":20}); everyone else in the group splits the rest equally. For shares, list every person in the split with their share count.',
      'If the message asks to convert a currency, still return the original amount and currency; the app converts it.'
    ].join('\n');

    if (webNote) instruction += '\n' + webNote;
    if (userText) instruction += '\nUser message/caption: ' + userText;
    return instruction;
  }

  // The latest few expenses, so AI can tell where the group is and what "the hotel" means.
  function recentExpenses(state) {
    var out = [];
    var order = state.expenseOrder || [];
    for (var i = order.length - 1; i >= 0 && out.length < 6; i--) {
      var e = state.expensesById[order[i]];
      if (e && !e.undone) out.push({ desc: e.desc, currency: e.orig_currency || state.settings.base_currency || 'INR' });
    }
    return out;
  }

  function placeHint(state) {
    var base = state.settings.base_currency || 'INR';
    var seen = [];
    recentExpenses(state).forEach(function (e) { if (e.currency !== base && seen.indexOf(e.currency) === -1) seen.push(e.currency); });
    return seen.length ? ' (the group has recently paid in ' + seen.join(', ') + ')' : '';
  }

  // The web pass asks a plain question, the way search models are meant to be asked; a price
  // comes back on a last "PRICE: 45000 LKR" line.
  function researchPrompt(state, text, first) {
    if (first.kind === 'expense') {
      return 'Search the web: how much does this cost: ' + String(first.search || first.desc || text).slice(0, 200) + placeHint(state) + '?\n' +
        'Reply in plain text: at most 2 short sentences on the usual price and where you found it, then a last line exactly like "PRICE: 45000 LKR" with one typical number in the local currency.';
    }
    return 'Search the web to answer this question from friends who share costs on a trip' + placeHint(state) + ': "' + String(text || first.search || '').slice(0, 400) + '"\n' +
      'Reply in plain text, at most 5 short sentences, in the language of the question, and say where the facts came from.';
  }

  var CUR_SIGNS = { '₹': 'INR', '$': 'USD', '€': 'EUR', '£': 'GBP', '฿': 'THB', '¥': 'JPY' };
  function readPriceLine(reply) {
    var m = String(reply || '').match(/PRICE:\s*([A-Za-z]{3})?\s*([₹$€£฿¥])?\s*([\d,]+(?:\.\d+)?)\s*([A-Za-z]{3})?/i);
    if (!m) return null;
    var amount = Number(m[3].replace(/,/g, ''));
    if (!(amount > 0)) return null;
    return { amount: amount, currency: (m[1] || m[4] || CUR_SIGNS[m[2]] || '').toUpperCase() };
  }

  // What was found, in a sentence or two, without the PRICE line or citation marks.
  function sourceNote(reply) {
    var t = cleanReply(String(reply || '').replace(/^.*PRICE:.*$/gim, '')).replace(/\s+/g, ' ').trim();
    // A full stop ends a sentence only before a space, so "Booking.com" stays whole.
    var sentences = t.replace(/([.!?])\s+/g, '$1\u0001').split('\u0001');
    var note = sentences.slice(0, 2).join(' ').trim();
    return note.length > 200 ? note.slice(0, 197).replace(/\s+\S*$/, '') + '…' : note;
  }

  function extractJson(text) {
    var s = String(text || '').trim();
    var fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) s = fence[1].trim();
    var first = s.indexOf('{');
    var last = s.lastIndexOf('}');
    if (first === -1 || last === -1) return null;
    try {
      return JSON.parse(s.slice(first, last + 1));
    } catch (err) {
      return null;
    }
  }

  function callGemini(cfg, model, prompt, media, httpPost) {
    var url = GEMINI_BASE + 'models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(cfg.geminiKey);
    var parts = [{ text: prompt }];
    if (media && media.base64 && media.mimeType) {
      parts.push({
        inline_data: {
          mime_type: media.mimeType,
          data: media.base64
        }
      });
    }
    var payload = {
      contents: [{ parts: parts }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    };
    var res = httpPost(url, { 'Content-Type': 'application/json' }, payload);
    if (!res || res.error || res.ok === false) throw providerError('Gemini', res);
    var text = res && res.candidates && res.candidates[0] && res.candidates[0].content &&
      res.candidates[0].content.parts && res.candidates[0].content.parts[0] &&
      res.candidates[0].content.parts[0].text;
    return extractJson(text);
  }

  function callClaude(cfg, prompt, media, httpPost) {
    var model = cfg.claudeModel || DEFAULT_CLAUDE_MODEL;
    var url = 'https://api.anthropic.com/v1/messages';
    var content = [];
    if (media && media.base64 && media.mimeType && media.mimeType.indexOf('image/') === 0) {
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: media.mimeType,
          data: media.base64
        }
      });
    }
    content.push({ type: 'text', text: prompt });
    var headers = {
      'Content-Type': 'application/json',
      'x-api-key': cfg.claudeKey,
      'anthropic-version': '2023-06-01'
    };
    var res = httpPost(url, headers, {
      model: model,
      max_tokens: 1024,
      temperature: 0.1,
      messages: [{ role: 'user', content: content }]
    });
    if (!res || res.error || res.ok === false) throw providerError('Claude', res);
    var text = res && res.content && res.content[0] && res.content[0].text;
    return extractJson(text);
  }

  // Free text Flash models the key can use, best first: stable Flash (newest first),
  // then Flash-Lite, then "-latest" aliases and previews.
  function listGeminiModels(geminiKey, httpGet) {
    var res = httpGet(GEMINI_BASE + 'models?pageSize=200&key=' + encodeURIComponent(geminiKey));
    var names = ((res && res.models) || []).filter(function (m) {
      return (m.supportedGenerationMethods || []).indexOf('generateContent') !== -1;
    }).map(function (m) { return String(m.name).replace(/^models\//, ''); })
      .filter(function (n) { return /^gemini-/.test(n) && /flash/.test(n) && !/image|tts|live|audio|embed/.test(n); });
    function rank(n) {
      if (/^gemini-\d+(?:\.\d+)?-flash$/.test(n)) return 0;
      if (/^gemini-\d+(?:\.\d+)?-flash-lite$/.test(n)) return 1;
      return 2;
    }
    function version(n) { var m = n.match(/^gemini-(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; }
    return names.sort(function (a, b) { return rank(a) - rank(b) || version(b) - version(a); });
  }

  // Newest stable "gemini-X-flash" the key can use, for when the saved model is retired.
  function pickGeminiModel(geminiKey, httpGet) {
    return listGeminiModels(geminiKey, httpGet)[0] || '';
  }

  // When the saved model is busy: the best Flash, the best Flash-Lite (rarely busy), then the next Flash.
  function geminiAlternates(cfg, httpGet) {
    var names = listGeminiModels(cfg.geminiKey, httpGet).filter(function (n) { return n !== cfg.geminiModel; });
    var lite = names.filter(function (n) { return /-flash-lite$/.test(n); })[0];
    var order = [names[0], lite].concat(names);
    var out = [];
    order.forEach(function (n) { if (n && out.indexOf(n) === -1) out.push(n); });
    return out.slice(0, 3);
  }

  function pickGroqModel(groqKey, httpGet) {
    var res = httpGet(GROQ_BASE + 'models', { Authorization: 'Bearer ' + groqKey });
    var ids = ((res && res.data) || []).map(function (m) { return String(m.id); });
    var preferred = ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'openai/gpt-oss-20b'];
    for (var i = 0; i < preferred.length; i++) if (ids.indexOf(preferred[i]) !== -1) return preferred[i];
    return ids.filter(function (id) { return !/whisper|guard|tts|orpheus|prompt/i.test(id); })[0] || '';
  }

  // Calls a provider; if its saved model is gone, picks a current one, retries once and
  // records it in cfg.changedModels so the caller can save it.
  function withModelRepair(cfg, field, pick, call) {
    try {
      return call();
    } catch (err) {
      if (!err.notFound || !pick) throw err;
      var next = '';
      try { next = pick(); } catch (e) { throw err; }
      if (!next || next === cfg[field]) throw err;
      cfg[field] = next;
      cfg.changedModels = cfg.changedModels || {};
      cfg.changedModels[field] = next;
      return call();
    }
  }

  // Tries the saved model (repairing it if retired); if Google says it is busy, tries up to
  // three other free models for this one message without changing the saved one.
  function geminiAnswer(cfg, prompt, media, http) {
    if (!cfg.geminiModel) cfg.geminiModel = DEFAULT_GEMINI_MODEL;
    try {
      var out = withModelRepair(cfg, 'geminiModel',
        http.getJson ? function () { return pickGeminiModel(cfg.geminiKey, http.getJson); } : null,
        function () { return callGemini(cfg, cfg.geminiModel, prompt, media, http.postJson); });
      cfg.geminiUsed = cfg.geminiModel;
      return out;
    } catch (err) {
      if (!err.busy || !http.getJson) throw err;
      var alternates = [];
      try { alternates = geminiAlternates(cfg, http.getJson); } catch (e) { throw err; }
      for (var i = 0; i < alternates.length; i++) {
        try {
          var res = callGemini(cfg, alternates[i], prompt, media, http.postJson);
          cfg.geminiUsed = alternates[i];
          return res;
        } catch (e2) {
          if (!e2.busy && !e2.notFound) throw e2;
        }
      }
      if (alternates.length) err.message += ' (also tried ' + alternates.join(', ') + ')';
      throw err;
    }
  }

  function callGroqChat(cfg, prompt, httpPost) {
    var res = httpPost(GROQ_BASE + 'chat/completions', { Authorization: 'Bearer ' + cfg.groqKey }, {
      model: cfg.groqModel || DEFAULT_GROQ_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.1
    });
    if (!res || res.error || !res.choices) throw providerError('Groq', res);
    return extractJson(res.choices[0] && res.choices[0].message && res.choices[0].message.content);
  }

  // gpt-oss models can search the web through Groq's built-in browser_search tool. It cannot
  // be combined with a JSON response format, so the JSON is read out of the reply text.
  function groqWebModel(cfg) {
    return /gpt-oss/.test(cfg.groqModel || '') ? cfg.groqModel : DEFAULT_GROQ_MODEL;
  }

  // tool_choice "required" makes the model search; some replies skip it anyway and Groq then
  // refuses the answer, so ask once more with searching optional. Whether it really searched
  // decides if a price is shown as "looked up" or only as "typical".
  function callGroqWeb(cfg, prompt, httpPost) {
    function ask(choice) {
      var res = httpPost(GROQ_BASE + 'chat/completions', { Authorization: 'Bearer ' + cfg.groqKey }, {
        model: groqWebModel(cfg),
        messages: [{ role: 'user', content: prompt }],
        tools: [{ type: 'browser_search' }],
        tool_choice: choice,
        reasoning_effort: 'low',
        temperature: 0.2,
        max_completion_tokens: 1500
      });
      if (!res || res.error || !res.choices) throw providerError('Groq web search', res);
      var msg = (res.choices[0] && res.choices[0].message) || {};
      var searched = choice === 'required' || Boolean(msg.executed_tools && msg.executed_tools.length) ||
        /browser\.(?:search|open)|\bsearch\(/i.test(String(msg.reasoning || ''));
      return { text: String(msg.content || ''), searched: searched };
    }
    try {
      return ask('required');
    } catch (err) {
      if (!/did not call a tool/i.test(err.message)) throw err;
      return ask('auto');
    }
  }

  function geminiVersion(n) { var m = String(n).match(/^gemini-(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 99; }

  // Free Gemini keys can search Google only with Gemini 2.x models (Gemini 3 needs billing),
  // so those go first, then the saved model for keys with billing.
  function geminiWebModels(cfg, http) {
    var names = [];
    try { if (http.getJson) names = listGeminiModels(cfg.geminiKey, http.getJson); } catch (e) { names = []; }
    var order = names.filter(function (n) { return geminiVersion(n) < 3; }).slice(0, 2).concat([cfg.geminiModel || DEFAULT_GEMINI_MODEL]);
    return order.filter(function (n, i) { return order.indexOf(n) === i; });
  }

  // Gemini searches with Google Search grounding; no forced JSON together with a tool.
  function callGeminiWeb(cfg, prompt, http) {
    var models = geminiWebModels(cfg, http);
    var lastErr = null;
    for (var i = 0; i < models.length; i++) {
      var url = GEMINI_BASE + 'models/' + encodeURIComponent(models[i]) + ':generateContent?key=' + encodeURIComponent(cfg.geminiKey);
      var res = http.postJson(url, { 'Content-Type': 'application/json' }, {
        contents: [{ parts: [{ text: prompt }] }],
        tools: [{ google_search: {} }],
        generationConfig: { temperature: 0.2 }
      });
      if (!res || res.error || res.ok === false) {
        lastErr = providerError('Gemini web search', res);
        if (lastErr.auth) throw lastErr;
        continue;
      }
      var cand = (res.candidates && res.candidates[0]) || {};
      var parts = (cand.content && cand.content.parts) || [];
      var gm = cand.groundingMetadata || {};
      return {
        text: parts.map(function (pt) { return pt.text || ''; }).join(''),
        searched: Boolean((gm.webSearchQueries && gm.webSearchQueries.length) || (gm.groundingChunks && gm.groundingChunks.length))
      };
    }
    throw lastErr || new Error('Gemini web search: no model');
  }

  // Looks the facts up with whichever key can search. Returns the first reading completed with
  // what was found, or the reasons every search failed.
  function webLookup(cfg, state, text, first, http) {
    var prompt = researchPrompt(state, text, first);
    var steps = [];
    if (cfg.groqKey) steps.push(['Groq', function () { return callGroqWeb(cfg, prompt, http.postJson); }]);
    if (cfg.geminiKey) steps.push(['Gemini', function () { return callGeminiWeb(cfg, prompt, http); }]);
    if (!steps.length) return { failures: ['searching needs a Groq or Gemini key'] };
    var failures = [];
    for (var i = 0; i < steps.length; i++) {
      try {
        var got = steps[i][1]();
        var reply = cleanReply(got.text);
        if (first.kind === 'expense') {
          var price = readPriceLine(reply);
          if (!price) { failures.push(steps[i][0] + ': no price in the reply'); continue; }
          var done = Object.assign({}, first, {
            amount: price.amount,
            currency: price.currency || first.guess_currency || first.currency,
            estimated: true,
            typical: !got.searched,
            source_note: sourceNote(reply)
          });
          return { raw: done, provider: steps[i][0], searched: got.searched };
        }
        if (reply) return { raw: { kind: 'answer', text: reply }, provider: steps[i][0], searched: got.searched };
        failures.push(steps[i][0] + ': empty reply');
      } catch (err) {
        failures.push(err.message);
      }
    }
    return { failures: failures };
  }

  // Without a search: the AI's own typical price (only ever saved after a tap), its own answer
  // marked as from memory, or, with no guess at all, a request for the amount.
  function withoutSearch(first) {
    if (first.kind === 'expense') {
      if (Money.parseAmount(first.guess_amount)) {
        return Object.assign({}, first, { amount: first.guess_amount, currency: first.guess_currency || first.currency, estimated: true, typical: true, source_note: '' });
      }
      return Object.assign({}, first, { amount: 100, needs_amount: true });
    }
    if (first.kind === 'answer' && cleanReply(first.text).length > 3) return Object.assign({}, first, { from_memory: true });
    return { kind: 'unknown', reason: "I couldn't look that up online just now. Try again in a minute." };
  }

  // Search replies carry citation marks like 【3†L10-L12】 and Markdown that Telegram would show raw.
  function cleanReply(text) {
    return String(text || '').replace(/【[^】]*】/g, '').replace(/\*\*|__/g, '').trim();
  }

  function groqTranscribe(cfg, media, http) {
    if (!http.postMultipart) throw new Error('Groq: voice upload is not available here');
    var res = http.postMultipart(GROQ_BASE + 'audio/transcriptions', { Authorization: 'Bearer ' + cfg.groqKey }, {
      model: GROQ_WHISPER_MODEL,
      file: { base64: media.base64, mimeType: media.mimeType || 'audio/ogg', name: 'voice.ogg' }
    });
    if (!res || res.error || typeof res.text !== 'string') throw providerError('Groq', res);
    return res.text;
  }

  function groqAnswer(cfg, state, actorId, mode, userText, media, http) {
    var text = userText;
    if (mode === 'voice') {
      var heard = groqTranscribe(cfg, media, http);
      text = 'Voice note transcript: "' + heard + '"' + (userText ? '\nCaption: ' + userText : '');
      cfg.heardText = text;
    }
    var prompt = buildPrompt(state, actorId, text, mode === 'voice' ? 'voice (transcribed)' : mode);
    if (!cfg.groqModel) cfg.groqModel = DEFAULT_GROQ_MODEL;
    return withModelRepair(cfg, 'groqModel',
      http.getJson ? function () { return pickGroqModel(cfg.groqKey, http.getJson); } : null,
      function () { return callGroqChat(cfg, prompt, http.postJson); });
  }

  // One tiny request per saved key, for Connect and Check Bot Status.
  function checkKeys(cfg, http) {
    var out = [];
    var probe = 'Reply with exactly this JSON and nothing else: {"kind":"unknown","reason":"ping"}';
    if (cfg.geminiKey) {
      try {
        geminiAnswer(cfg, probe, null, http);
        out.push({ provider: 'Gemini', ok: true, model: cfg.geminiUsed || cfg.geminiModel });
      } catch (err) {
        out.push({ provider: 'Gemini', ok: false, model: cfg.geminiModel, error: err.message, busy: !!err.busy, auth: !!err.auth });
      }
    }
    if (cfg.groqKey) {
      try {
        if (!cfg.groqModel) cfg.groqModel = DEFAULT_GROQ_MODEL;
        withModelRepair(cfg, 'groqModel',
          http.getJson ? function () { return pickGroqModel(cfg.groqKey, http.getJson); } : null,
          function () { return callGroqChat(cfg, probe, http.postJson); });
        out.push({ provider: 'Groq', ok: true, model: cfg.groqModel });
      } catch (err) {
        out.push({ provider: 'Groq', ok: false, model: cfg.groqModel, error: err.message, busy: !!err.busy, auth: !!err.auth });
      }
    }
    return out;
  }

  function normalizeAiResult(raw, state, actorId, sourceTag) {
    var unknownNames = [];
    var out = normalizeAiResultInner(raw, state, actorId, sourceTag, unknownNames);
    if (out && out.status === 'ok' && unknownNames.length) out.unknown_names = unknownNames;
    return out;
  }

  function normalizeAiResultInner(raw, state, actorId, sourceTag, unknownNames) {
    if (!raw || typeof raw !== 'object') return { status: 'error', message: 'Could not read AI response.' };
    if (raw.kind === 'unknown') return { status: 'unknown', message: raw.reason || 'Could not understand.' };

    var membersList = state.memberOrder.map(function (id) { return state.members[id]; });
    var activeDayList = Ledger.activeMembersForDay(state);
    var baseCurrency = state.settings.base_currency || 'INR';

    // Names the AI used that are not in the group: the caller must not save a split that drops them.
    function resolveId(name, fallbackId) {
      if (!name) return fallbackId || null;
      var r = Parser.resolveName(name, membersList, actorId);
      if (r.status === 'exact') return r.member.id;
      if (!Parser.isAllPhrase(name) && unknownNames.indexOf(String(name)) === -1) unknownNames.push(String(name));
      return fallbackId || null;
    }

    if (raw.kind === 'answer') {
      var said = cleanReply(raw.text || raw.answer || '');
      if (!said) return { status: 'unknown', message: raw.reason || 'Could not understand.' };
      return { status: 'ok', kind: 'answer', text: said.slice(0, 1500), from_memory: Boolean(raw.from_memory) };
    }

    if (raw.kind === 'query') {
      return {
        status: 'ok',
        kind: 'query',
        query: raw.question_type || 'total_spent',
        topic: raw.topic || ''
      };
    }

    if (raw.kind === 'payment') {
      var fromId = resolveId(raw.from_name, actorId);
      var toId = resolveId(raw.to_name, null);
      var payOrigCur = (raw.currency || baseCurrency).toUpperCase();
      var payOrigPaise = Money.parseAmount(raw.amount);
      if (!fromId || !toId || !payOrigPaise) return { status: 'unknown', message: 'Missing payment names or amount.' };
      var fx = payOrigCur === baseCurrency ? 1 : Money.getFxRate(payOrigCur, baseCurrency);
      return {
        status: 'ok',
        kind: 'payment',
        from_id: fromId,
        to_id: toId,
        amount_paise: payOrigCur === baseCurrency ? payOrigPaise : Money.convertPaise(payOrigPaise, fx),
        currency: payOrigCur
      };
    }

    if (raw.kind === 'bill') {
      var items = (raw.items || []).map(function (it, idx) {
        return {
          id: 'i' + (idx + 1),
          name: String(it.name || 'Item ' + (idx + 1)),
          amount_paise: Money.parseAmount(it.amount) || 0,
          claimed_by: []
        };
      }).filter(function (it) { return it.amount_paise > 0; });
      var billCur = (raw.currency || baseCurrency).toUpperCase();
      var billFx = billCur === baseCurrency ? 1 : Money.getFxRate(billCur, baseCurrency);
      var totalOrig = Money.parseAmount(raw.total) || items.reduce(function (a, b) { return a + b.amount_paise; }, 0);
      var taxOrig = Money.parseAmount(raw.tax) || 0;

      // Convert item prices into base currency if bill is foreign currency.
      if (billFx !== 1) {
        items = items.map(function (it) {
          return { id: it.id, name: it.name, amount_paise: Money.convertPaise(it.amount_paise, billFx), claimed_by: [] };
        });
      }
      return {
        status: 'ok',
        kind: 'bill',
        merchant: raw.merchant || 'Bill',
        currency: billCur,
        fx_rate: billFx,
        total_paise: Money.convertPaise(totalOrig, billFx),
        tax_paise: Money.convertPaise(taxOrig, billFx),
        payer_id: resolveId(raw.payer_name, actorId),
        items: items
      };
    }

    if (raw.kind === 'upi_screenshot') {
      var ssPaise = Money.parseAmount(raw.amount);
      if (!ssPaise) return { status: 'unknown', message: 'Could not find amount on screenshot.' };
      var payeeId = resolveId(raw.payee_name, null);
      if (payeeId && payeeId !== String(actorId)) {
        return {
          status: 'ok',
          kind: 'upi_screenshot',
          suggestion: 'payment',
          from_id: String(actorId),
          to_id: payeeId,
          amount_paise: ssPaise,
          payee_name: state.members[payeeId].name,
          tx_ref: raw.tx_ref || ''
        };
      }
      return {
        status: 'ok',
        kind: 'upi_screenshot',
        suggestion: 'expense',
        desc: raw.desc || raw.payee_name || 'UPI expense',
        amount_paise: ssPaise,
        payer_id: String(actorId),
        shares: Money.splitEqual(ssPaise, activeDayList.map(function (m) { return m.id; })),
        payee_name: raw.payee_name || 'Merchant',
        tx_ref: raw.tx_ref || ''
      };
    }

    if (raw.kind === 'expense') {
      var origCur = (raw.currency || baseCurrency).toUpperCase();
      var origPaise = Money.parseAmount(raw.amount);
      if (!origPaise) return { status: 'unknown', message: 'Could not find expense amount.' };
      var expFx = origCur === baseCurrency ? 1 : Money.getFxRate(origCur, baseCurrency);
      var basePaise = origCur === baseCurrency ? origPaise : Money.convertPaise(origPaise, expFx);
      var payerId = raw.from_kitty ? '' : resolveId(raw.payer_name, String(actorId));
      var desc = raw.desc ? String(raw.desc) : 'Expense';
      var cat = (raw.category || Parser.guessCategory(desc)).toLowerCase();

      var explicitIds = {};
      var shares = null;
      var splitMode = raw.split_mode || 'all';
      var ids = activeDayList.map(function (m) { return m.id; });

      if (splitMode === 'except' && Array.isArray(raw.exclude_names)) {
        var exc = {};
        raw.exclude_names.forEach(function (nm) {
          var eid = resolveId(nm, null);
          if (eid) exc[eid] = true;
        });
        ids = ids.filter(function (id) { return !exc[id]; });
      } else if (splitMode === 'include' && Array.isArray(raw.include_names) && raw.include_names.length) {
        var inc = [];
        raw.include_names.forEach(function (nm) {
          var iid = resolveId(nm, null);
          if (iid && inc.indexOf(iid) === -1) {
            inc.push(iid);
            explicitIds[iid] = true;
          }
        });
        if (inc.length) ids = inc;
      } else if ((splitMode === 'shares' || splitMode === 'percent' || splitMode === 'exact') && raw.shares_map) {
        var weights = {};
        Object.keys(raw.shares_map).forEach(function (nm) {
          var sid = resolveId(nm, null);
          if (sid) {
            weights[sid] = Number(raw.shares_map[nm]) || 0;
            explicitIds[sid] = true;
          }
        });
        if (Object.keys(weights).length) {
          // People the message did not name share whatever is left ("mine is only 20%").
          var others = ids.filter(function (id) { return weights[id] === undefined; });
          if (splitMode === 'exact') {
            var exactShares = {};
            var used = 0;
            Object.keys(weights).forEach(function (sid) {
              exactShares[sid] = Money.convertPaise(Math.round(weights[sid] * 100), expFx);
              used += exactShares[sid];
            });
            if (basePaise - used >= others.length && others.length) {
              var rest = Money.splitEqual(basePaise - used, others);
              Object.keys(rest).forEach(function (id) { exactShares[id] = rest[id]; });
            }
            shares = exactShares;
          } else {
            var named = 0;
            Object.keys(weights).forEach(function (sid) { named += weights[sid]; });
            if (splitMode === 'percent' && named < 99.5 && others.length) {
              others.forEach(function (id) { weights[id] = (100 - named) / others.length; });
            }
            shares = Money.splitByWeights(basePaise, weights);
          }
        }
      }

      var excludedByRule = [];
      if (!shares) {
        var filtered = Parser.applyStandingRules(desc, cat, ids, explicitIds, state.members);
        shares = Money.splitEqual(basePaise, filtered.participants);
        excludedByRule = filtered.excluded;
      }

      var exp = {
        status: 'ok',
        kind: 'expense',
        desc: desc,
        category: cat,
        amount_paise: basePaise,
        orig_amount_paise: origPaise,
        orig_currency: origCur,
        fx_rate: expFx,
        payer_id: payerId,
        shares: shares,
        split_mode: splitMode,
        from_kitty: Boolean(raw.from_kitty),
        excluded_by_rule: excludedByRule,
        source: sourceTag || 'text',
        ai_generated: true,
        // A price the AI looked up rather than one someone said: always confirmed before saving.
        estimated: Boolean(raw.estimated),
        typical: Boolean(raw.estimated && raw.typical),
        source_note: raw.estimated ? cleanReply(raw.source_note || '').slice(0, 200) : ''
      };
      // No price at all: the split is known, the amount is asked for. Shares hold the weights.
      if (raw.needs_amount) {
        exp.kind = 'needs_amount';
        exp.weights = exp.shares;
      }
      return exp;
    }

    return { status: 'unknown', message: 'Unsupported AI response.' };
  }

  // Tries each AI the organiser has a key for, in order, until one answers. Groq goes first
  // for text and voice because it answers fastest; only Gemini and Claude can read photos.
  // text: Groq → Gemini → Claude; voice: Groq → Gemini; photo: Gemini → Claude.
  // `http` is { postJson, getJson, postMultipart } (a bare postJson function also works).
  function understand(cfg, state, actorId, opts, http) {
    opts = opts || {};
    cfg = cfg || {};
    if (typeof http === 'function') http = { postJson: http };
    var mode = opts.mode || 'text';
    var hasGemini = Boolean(cfg.geminiKey);
    var hasGroq = Boolean(cfg.groqKey);
    var hasClaude = Boolean(cfg.claudeKey);

    if (mode === 'voice' && !hasGemini && !hasGroq) {
      if (hasClaude) {
        return {
          status: 'no_voice_claude',
          message: "Voice notes need a free Gemini or Groq key (Claude handles text and photos only — you can also dictate using your phone keyboard's mic)."
        };
      }
      return { status: 'no_key', message: 'Voice notes need a free Gemini or Groq key. Add one in Split → Connect bot & AI…' };
    }
    if (mode === 'photo' && !hasGemini && !hasClaude) {
      return { status: 'no_key', message: 'Bill photos need a free Gemini key (Groq cannot read photos). Add one in Split → Connect bot & AI…' };
    }
    if (!hasGemini && !hasGroq && !hasClaude) {
      return { status: 'no_key', message: 'No AI key configured. Use the simple format or add a free Gemini or Groq key in Split → Connect bot & AI…' };
    }

    var text = opts.text || '';
    var steps = [];
    var gemini = function () { return geminiAnswer(cfg, buildPrompt(state, actorId, text, mode), opts.media, http); };
    var groq = function () { return groqAnswer(cfg, state, actorId, mode, text, opts.media, http); };
    var claude = function () { return callClaude(cfg, buildPrompt(state, actorId, text, mode), opts.media, http.postJson); };
    if (mode === 'text' && cfg.preferClaude === true && hasClaude) steps.push(['Claude', claude]);
    if (hasGroq && mode !== 'photo') steps.push(['Groq', groq]);
    if (hasGemini) steps.push(['Gemini', gemini]);
    if (hasClaude && mode !== 'voice' && !(mode === 'text' && cfg.preferClaude === true)) steps.push(['Claude', claude]);

    var src = mode === 'voice' ? 'voice' : (mode === 'photo' ? 'photo' : 'text');
    var failures = [];
    var allBusy = true;
    for (var i = 0; i < steps.length; i++) {
      try {
        var raw = steps[i][1]();
        if (raw) {
          var provider = steps[i][0];
          var looked = false;
          var webError = '';
          if (raw.needs_web === true && opts.web !== false && !(raw.kind === 'expense' && Money.parseAmount(raw.amount))) {
            var found = webLookup(cfg, state, cfg.heardText || text, raw, http);
            if (found.raw) {
              raw = found.raw;
              provider += ' + ' + found.provider + ' search';
              looked = found.searched;
            } else {
              // People never see search errors; Check Bot Status does.
              webError = found.failures.join('; ');
              raw = withoutSearch(raw);
            }
          }
          var out = normalizeAiResult(raw, state, actorId, src);
          out.ai_provider = provider;
          if (looked) out.web = true;
          if (webError) out.web_error = webError;
          return out;
        }
        failures.push(steps[i][0] + ': answer was not JSON');
        allBusy = false;
      } catch (err) {
        failures.push(err.message);
        if (!err.busy) allBusy = false;
      }
    }
    return { status: 'error', busy: allBusy, message: 'AI request failed (' + failures.join('; ') + ').' };
  }

  return {
    DEFAULT_GEMINI_MODEL: DEFAULT_GEMINI_MODEL,
    DEFAULT_CLAUDE_MODEL: DEFAULT_CLAUDE_MODEL,
    DEFAULT_GROQ_MODEL: DEFAULT_GROQ_MODEL,
    pickGeminiModel: pickGeminiModel,
    pickGroqModel: pickGroqModel,
    checkKeys: checkKeys,
    buildPrompt: buildPrompt,
    extractJson: extractJson,
    normalizeAiResult: normalizeAiResult,
    understand: understand
  };
})();

if (typeof module !== 'undefined') module.exports = AI;
