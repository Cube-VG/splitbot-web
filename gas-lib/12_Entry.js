/**
 * Public entrypoints exported by the SplitBotLib Google Apps Script Library.
 * Customer sheets call these thin wrappers so updates only bump the library version.
 */
if (typeof Storage === 'undefined' && typeof require === 'function') {
  var Storage = require('./08_Storage.js');
  var Telegram = require('./09_Telegram.js');
  var Bot = require('./10_Bot.js');
  var Api = require('./11_Api.js');
  var AI = require('./07_AI.js');
}

var LIB_VERSION = '4.10.0';

function getVersion() {
  return LIB_VERSION;
}

function jsonOutput(status, obj) {
  // Apps Script ContentService always returns 200; include status code in JSON for Mini App clients.
  var payload = Object.assign({ _status: status }, obj || {});
  return ContentService.createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

// Telegram treats any answer other than HTTP 2xx as a failed delivery and sends the
// update again, holding newer messages back. Google answers ContentService output
// with a 302 redirect but serves HtmlService output directly with 200.
function webhookReply() {
  return HtmlService.createHtmlOutput('ok');
}

var BOT_LOG_KEY = 'BOT_LOG';
var BOT_LOG_MAX = 15;

function readBotLog(props) {
  try { return JSON.parse(props.get(BOT_LOG_KEY) || '[]'); } catch (err) { return []; }
}

function logLine(store, line) {
  try {
    var lines = readBotLog(store.props);
    lines.push(new Date().toISOString().slice(5, 19).replace('T', ' ') + ' UTC  ' + String(line).slice(0, 240));
    while (lines.length > BOT_LOG_MAX) lines.shift();
    store.props.set(BOT_LOG_KEY, JSON.stringify(lines));
  } catch (ignore) {}
}

function describeUpdate(update) {
  if (!update) return 'unreadable update';
  var m = update.message;
  if (m) {
    var what = m.text ? JSON.stringify(m.text.slice(0, 60))
      : m.voice || m.audio ? 'voice note'
        : m.photo ? 'photo'
          : m.document ? 'file'
            : m.new_chat_members ? 'people added'
              : m.migrate_to_chat_id || m.migrate_from_chat_id ? 'group upgraded'
                : 'other message';
    var where = m.chat && m.chat.title ? m.chat.title : 'private chat';
    var who = m.from ? (m.from.first_name || m.from.id) : '';
    return where + ', ' + who + ': ' + what;
  }
  if (update.callback_query) return 'button "' + String(update.callback_query.data || '').split(':')[0] + '"';
  if (update.my_chat_member) return 'bot added/removed in ' + (update.my_chat_member.chat.title || update.my_chat_member.chat.id);
  return 'other update';
}

function chatIdOfUpdate(update) {
  if (!update) return '';
  if (update.message && update.message.chat) return update.message.chat.id;
  if (update.callback_query && update.callback_query.message) return update.callback_query.message.chat.id;
  return '';
}

// Every Telegram error is collected so it reaches the log instead of vanishing.
function watchTelegram(http, failures) {
  return Object.assign({}, http, {
    postJson: function (url, headers, body) {
      var res = http.postJson(url, headers, body);
      if (/api\.telegram\.org/.test(url) && res && res.ok === false) {
        failures.push(url.split('/').pop() + ': ' + (res.description || 'failed'));
      }
      return res;
    }
  });
}

function handleDoPost(e) {
  var params = (e && e.parameter) || {};
  var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';

  if (params.api === '1' || params.action) {
    try {
      var parsed = {};
      try { parsed = JSON.parse(raw || '{}'); } catch (err) { parsed = {}; }
      var merged = Object.assign({}, params, parsed);
      var apiRes = Api.handlePost(merged, Storage.createGasStore(), Storage.createGasHttp());
      return jsonOutput(apiRes.status, apiRes.body);
    } catch (err) {
      return jsonOutput(500, { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  if (params.probe !== '1') handleTelegramPost(raw, params);
  return webhookReply();
}

function handleTelegramPost(raw, params) {
  var store = null;
  var update = null;
  var failures = [];
  try {
    store = Storage.createGasStore();
    try { update = JSON.parse(raw || '{}'); } catch (err) { update = null; }
    var res = Bot.handleWebhook(update || {}, params, store, watchTelegram(Storage.createGasHttp(), failures));
    // Group chatter not meant for the bot is never written down, not even in this log.
    if (res.body && res.body.ignored && !failures.length) return;
    var outcome = res.status === 403 ? 'refused: webhook secret does not match, click Split → Connect bot again'
      : res.body.duplicate ? 'already handled'
        : res.body.ignored ? 'not addressed to the bot'
          : 'handled';
    if (failures.length) {
      outcome += ' | Telegram refused: ' + failures.join('; ');
      store.props.set('LAST_WEBHOOK_ERROR', new Date().toISOString() + ': ' + failures.join('; '));
    }
    logLine(store, describeUpdate(update) + ' → ' + outcome);
  } catch (err) {
    var msg = err && err.message ? err.message : String(err);
    if (!store) return;
    try { store.props.set('LAST_WEBHOOK_ERROR', new Date().toISOString() + ': ' + msg); } catch (ignore) {}
    logLine(store, describeUpdate(update) + ' → ERROR ' + msg);
    var chatId = chatIdOfUpdate(update);
    var token = store.props.get('BOT_TOKEN');
    if (chatId && token) {
      try {
        Telegram.sendMessage(token, chatId, '⚠️ Sorry, something went wrong and nothing was saved (' + msg + '). Please send it again.', {}, Storage.createGasHttp());
      } catch (ignore) {}
    }
  }
}

function handleDoGet(e) {
  var params = (e && e.parameter) || {};
  if (params.ping === '1') {
    return jsonOutput(200, { ok: true, version: LIB_VERSION });
  }
  try {
    var store = Storage.createGasStore();
    var http = Storage.createGasHttp();
    var res = Api.handleGet(params, store, http);
    return jsonOutput(res.status, res.body);
  } catch (err) {
    return jsonOutput(500, { ok: false, error: 'Server error: ' + String((err && err.message) || err) });
  }
}

function runDailyTrigger() {
  var store = Storage.createGasStore();
  var http = Storage.createGasHttp();
  var report = Bot.runDailyTasks(store, http, new Date());
  if (store.props.get('TABS_DIRTY') === '1') store.rebuildTabs();
  return report;
}

// Called from onEdit: a hand edit to the Events tab makes the app reload the group in full.
function noteSheetEdit(e) {
  try {
    if (e && e.range && e.range.getSheet().getName() === 'Events') {
      PropertiesService.getScriptProperties().setProperty('EVENTS_EDITED', String(Date.now()));
    }
  } catch (err) {
    // Simple triggers may lack permissions; the next added row refreshes the app anyway.
  }
}

// Called from onOpen: brings the Expenses/Balances tabs up to date after Mini App changes.
function refreshTabsIfStale(spreadsheet) {
  try {
    if (PropertiesService.getScriptProperties().getProperty('TABS_DIRTY') !== '1') return;
    Storage.createGasStore(spreadsheet).rebuildTabs();
  } catch (err) {
    // Simple triggers may lack permissions on a first run; the menu item still works.
  }
}

function setupSheetTemplate(spreadsheet) {
  var store = Storage.createGasStore(spreadsheet);
  store.listEvents();
  store.rebuildTabs();
  return { ok: true, version: LIB_VERSION };
}

function isDevWebAppUrl(url) {
  return /\/dev(?:$|[?#])/i.test(String(url || '').trim());
}

// The /exec URL of this script's Web App, so the organiser does not have to copy it by hand.
function deployedExecUrl() {
  if (typeof ScriptApp === 'undefined') return '';
  try {
    var url = ScriptApp.getService().getUrl() || '';
    return url && !isDevWebAppUrl(url) && /\/exec(\?|$)/.test(url) ? url : '';
  } catch (err) {
    return '';
  }
}

function getConnectConfig() {
  var store = Storage.createGasStore();
  var p = store.props.getAll();
  return {
    version: LIB_VERSION,
    bot_token_set: Boolean(p.BOT_TOKEN),
    bot_username: p.BOT_USERNAME || '',
    webhook_secret: p.WEBHOOK_SECRET || '',
    webapp_url: (isDevWebAppUrl(p.WEBAPP_URL) ? '' : (p.WEBAPP_URL || '')) || deployedExecUrl(),
    miniapp_url: p.MINIAPP_URL || '',
    pay_page_url: p.PAY_PAGE_URL || '',
    gemini_key_set: Boolean(p.GEMINI_API_KEY),
    groq_key_set: Boolean(p.GROQ_API_KEY),
    claude_key_set: Boolean(p.CLAUDE_API_KEY),
    organiser_upi: p.ORGANISER_UPI || '',
    owner_username: p.OWNER_USERNAME || '',
    last_webhook_error: p.LAST_WEBHOOK_ERROR || ''
  };
}

function connectBotConfig(cfg, spreadsheet) {
  var store = Storage.createGasStore(spreadsheet);
  var http = Storage.createGasHttp();
  cfg = cfg || {};

  var rawInputUrl = String(cfg.webapp_url || '').trim();
  if (rawInputUrl && isDevWebAppUrl(rawInputUrl)) {
    return {
      ok: false,
      error: 'That is a /dev test URL. Telegram needs the /exec Web App URL from Deploy → New deployment → Web app (Who has access: Anyone).'
    };
  }

  var ownerIn = String(cfg.owner_username || '').trim().replace(/^@/, '').toLowerCase();
  if (ownerIn && !/^[a-z0-9_]{5,32}$/.test(ownerIn)) {
    return { ok: false, error: 'That Telegram username does not look right. It is the @name in your Telegram profile, like @riya_k (5-32 letters, numbers or _).' };
  }

  var token = String(cfg.bot_token || '').trim() || store.props.get('BOT_TOKEN');
  if (!token) return { ok: false, error: 'Please paste your Telegram bot token from @BotFather.' };

  var me = Telegram.apiCall(token, 'getMe', {}, http);
  if (!me || !me.ok || !me.result) {
    return { ok: false, error: 'Telegram rejected that bot token. Double-check what @BotFather gave you.' };
  }

  var secret = store.props.get('WEBHOOK_SECRET');
  if (!secret) {
    secret = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2, 8);
  }

  store.props.set('BOT_TOKEN', token);
  store.props.set('BOT_USERNAME', me.result.username || '');
  store.props.set('MAIN_APP_ON', me.result.has_main_web_app ? '1' : '0');
  store.props.set('WEBHOOK_SECRET', secret);
  var keyWarnings = saveAiKeys(store, cfg);
  if (cfg.claude_key !== undefined && String(cfg.claude_key).trim()) {
    store.props.set('CLAUDE_API_KEY', String(cfg.claude_key).trim());
  }
  if (cfg.miniapp_url !== undefined && String(cfg.miniapp_url).trim()) {
    store.props.set('MINIAPP_URL', String(cfg.miniapp_url).trim());
  } else if (!store.props.get('MINIAPP_URL')) {
    store.props.set('MINIAPP_URL', 'https://cube-vg.github.io/splitbot-web/app.html');
  }
  if (cfg.pay_page_url !== undefined && String(cfg.pay_page_url).trim()) {
    store.props.set('PAY_PAGE_URL', String(cfg.pay_page_url).trim());
  } else if (!store.props.get('PAY_PAGE_URL')) {
    store.props.set('PAY_PAGE_URL', 'https://cube-vg.github.io/splitbot-web/pay.html');
  }
  if (cfg.organiser_upi !== undefined && String(cfg.organiser_upi).trim()) {
    store.props.set('ORGANISER_UPI', String(cfg.organiser_upi).trim());
  }
  if (ownerIn && ownerIn !== store.props.get('OWNER_USERNAME')) {
    store.props.set('OWNER_USERNAME', ownerIn);
    store.props.remove('OWNER_ID');
  }

  var storedUrl = store.props.get('WEBAPP_URL');
  if (isDevWebAppUrl(storedUrl)) storedUrl = '';
  var webAppUrl = rawInputUrl || storedUrl || deployedExecUrl();

  var webhookSet = false;
  var webhookUrl = '';
  var webhookError = '';
  var warnings = [];
  if (!webAppUrl) {
    webhookError = 'Paste your deployed /exec Web App URL from Apps Script (Deploy → New deployment → Web app, Who has access: Anyone).';
  } else {
    var deployed = pingWebApp(webAppUrl, http);
    if (!deployed.ok) return { ok: false, error: deployed.error };
    if (deployed.version !== LIB_VERSION) warnings.push(oldDeploymentWarning(deployed.version));

    store.props.set('WEBAPP_URL', webAppUrl);
    welcomeGroupsAddedWhileOffline(token, store, http);
    webhookUrl = webhookUrlFor(webAppUrl, secret);
    var whRes = Telegram.apiCall(token, 'setWebhook', {
      url: webhookUrl,
      drop_pending_updates: true,
      allowed_updates: ['message', 'callback_query', 'my_chat_member']
    }, http);
    webhookSet = Boolean(whRes && whRes.ok);
    if (webhookSet) {
      store.props.set('LAST_WEBHOOK_ERROR', '');
      var code = probeWebhookStatus(webAppUrl, http);
      if (code && code !== 200) warnings.push('Telegram gets HTTP ' + code + ' from your Web App instead of 200, so replies will be slow. ' + oldDeploymentWarning(deployed.version));
    } else {
      webhookError = (whRes && whRes.description) ? whRes.description : 'Telegram setWebhook failed.';
    }
  }
  Telegram.apiCall(token, 'setMyCommands', { commands: BOT_COMMANDS }, http);

  setupSheetTemplate(spreadsheet);
  installDailyTrigger();
  var ai = checkAiKeys(store, http, true);
  keyWarnings.concat(ai.problems).forEach(function (pr) { warnings.push(pr); });

  return {
    ok: true,
    bot_username: me.result.username,
    webhook_set: webhookSet,
    webhook_url: webhookUrl,
    webhook_error: webhookError,
    warnings: warnings,
    ai_ready: ai.ready,
    ai_notes: ai.notes,
    main_app_on: store.props.get('MAIN_APP_ON') === '1',
    main_app_url: mainAppSetupUrl(store.props),
    owner_username: store.props.get('OWNER_USERNAME') || '',
    owner_linked: Boolean(store.props.get('OWNER_ID')),
    reads_all: Boolean(me.result.can_read_all_group_messages),
    version: LIB_VERSION
  };
}

var BOT_COMMANDS = [
  { command: 'balances', description: 'Who owes whom' },
  { command: 'me', description: 'Where do I stand' },
  { command: 'settle', description: 'Fewest payments to settle up' },
  { command: 'undo', description: 'Undo my last entry' },
  { command: 'help', description: 'How to add expenses' },
  { command: 'start', description: 'Join this group\'s split' }
];

function webhookUrlFor(webAppUrl, secret) {
  return webAppUrl + (webAppUrl.indexOf('?') === -1 ? '?' : '&') + 'k=' + encodeURIComponent(secret);
}

function oldDeploymentWarning(deployedVersion) {
  return 'Your Web App still runs older code (' + (deployedVersion || 'unknown') + ', this file is ' + LIB_VERSION + '). ' +
    'In Apps Script: Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy.';
}

var LATEST_VERSION_URL = 'https://cube-vg.github.io/splitbot-web/version.json';
var SETUP_URL = 'https://cube-vg.github.io/splitbot-web/setup.html';

// Compares this code with the newest published SplitBot, so organisers know when to update.
function checkForUpdate(http) {
  http = http || Storage.createGasHttp();
  try {
    var res = http.getJson(LATEST_VERSION_URL + '?t=' + Date.now());
    var latest = res && typeof res.version === 'string' ? res.version : '';
    if (!latest) return { ok: false, current: LIB_VERSION };
    return { ok: true, current: LIB_VERSION, latest: latest, update: latest !== LIB_VERSION };
  } catch (err) {
    return { ok: false, current: LIB_VERSION };
  }
}

function formatVersionCheck(r) {
  var lines = ['Your SplitBot: ' + r.current, ''];
  if (!r.ok) {
    lines.push("Couldn't reach GitHub to check for a newer version. Try again later, or see " + SETUP_URL + '#update');
  } else if (!r.update) {
    lines.push('✅ You have the latest version.');
  } else {
    lines.push('⬆️ A newer SplitBot is out: ' + r.latest, '',
      'To update (your expenses and settings stay):',
      '1. Copy the new code (step 3 at ' + SETUP_URL + '), paste it over everything in Code.gs and save.',
      '2. Deploy → Manage deployments → ✏️ → Version: New version → Deploy.',
      '3. Reload this Sheet and click Split → Check Bot Status.');
  }
  return lines.join('\n');
}

// Asks the deployed Web App which code version it runs.
function pingWebApp(webAppUrl, http) {
  if (typeof http.getJson !== 'function') return { ok: true, version: LIB_VERSION };
  try {
    var res = http.getJson(webAppUrl + (webAppUrl.indexOf('?') === -1 ? '?' : '&') + 'ping=1');
    if (res && res.ok) return { ok: true, version: String(res.version || '') };
    return { ok: false, error: 'Your Web App URL responded unexpectedly. Re-deploy via Deploy → Manage deployments → Edit → Version: New version → Who has access: Anyone.' };
  } catch (err) {
    return { ok: false, error: 'Your Web App URL is not publicly reachable (got a login page instead of the bot). In Apps Script, set Who has access to "Anyone" and deploy a New version.' };
  }
}

// The HTTP status Telegram itself gets when it delivers a message.
function probeWebhookStatus(webAppUrl, http) {
  if (typeof http.postStatus !== 'function') return 0;
  try {
    return http.postStatus(webAppUrl + (webAppUrl.indexOf('?') === -1 ? '?' : '&') + 'probe=1', '{}');
  } catch (err) {
    return 0;
  }
}

// A bot added to a group before it was connected never saw the "added" update;
// Telegram still holds it, so greet those groups now. Only works while no webhook is set.
function welcomeGroupsAddedWhileOffline(token, store, http) {
  var info = Telegram.apiCall(token, 'getWebhookInfo', {}, http);
  if (!info || !info.ok || (info.result && info.result.url)) return 0;
  var ups = Telegram.apiCall(token, 'getUpdates', { timeout: 0, limit: 100 }, http);
  if (!ups || !ups.ok || !ups.result) return 0;
  var greeted = 0;
  ups.result.forEach(function (u) {
    if (!u.my_chat_member) return;
    try {
      Bot.handleUpdate(u, store, http);
      greeted += 1;
    } catch (ignore) {}
  });
  return greeted;
}

function installDailyTrigger() {
  if (typeof ScriptApp === 'undefined') return;
  var triggers = ScriptApp.getProjectTriggers();
  var exists = triggers.some(function (t) { return t.getHandlerFunction() === 'dailyTrigger'; });
  if (!exists) {
    ScriptApp.newTrigger('dailyTrigger').timeBased().everyDays(1).atHour(21).create();
  }
}

// The link the organiser gives @BotFather as the bot's Main Mini App: the app plus this Sheet's API.
function mainAppSetupUrl(props) {
  var app = props.get('MINIAPP_URL');
  var api = props.get('WEBAPP_URL');
  if (!app || !api) return '';
  return app.replace(/[?#].*$/, '') + '?api=' + encodeURIComponent(api);
}

var AI_KEY_PAGES = { Gemini: 'aistudio.google.com/apikey', Groq: 'console.groq.com/keys' };

// Saves the Gemini and Groq keys from Connect, refusing ones that are clearly in the wrong box.
function saveAiKeys(store, cfg) {
  var warnings = [];
  var gemini = String(cfg.gemini_key || '').trim();
  var groq = String(cfg.groq_key || '').trim();
  if (/^gsk_/.test(gemini)) {
    warnings.push('Gemini key not saved: that is a Groq key (it starts with gsk_). Paste it in the Groq box instead.');
    gemini = '';
  }
  if (gemini) store.props.set('GEMINI_API_KEY', gemini);
  if (groq) {
    if (groq === store.props.get('GEMINI_API_KEY')) {
      warnings.push('Groq key not saved: that is your Gemini key. Groq keys start with gsk_; create one free at ' + AI_KEY_PAGES.Groq + '.');
    } else if (!/^gsk_/.test(groq)) {
      warnings.push('Groq key not saved: Groq keys start with gsk_. Groq shows a key only once, so create a new one at ' + AI_KEY_PAGES.Groq + ' and copy it whole.');
    } else {
      store.props.set('GROQ_API_KEY', groq);
    }
  }
  return warnings;
}

// Tests each saved AI key with one tiny request; saves a replacement model if the saved one is retired.
// A busy model is a note, not a problem: the key works and the bot retries other models per message.
// With removeRejected (Connect), a key the provider refuses is deleted so it is not kept or retried.
function checkAiKeys(store, http, removeRejected) {
  var p = store.props.getAll();
  var out = { ready: [], notes: [], problems: [] };
  var cfg = { geminiKey: p.GEMINI_API_KEY, geminiModel: p.GEMINI_MODEL, groqKey: p.GROQ_API_KEY, groqModel: p.GROQ_MODEL };
  if (!cfg.geminiKey && !cfg.groqKey) return out;
  AI.checkKeys(cfg, http).forEach(function (r) {
    if (r.ok) {
      out.ready.push(r.provider + ' (' + r.model + ')');
    } else if (r.busy) {
      out.notes.push(r.provider === 'Gemini'
        ? "Gemini key accepted, but Google's free models are busy right now. That is temporary; " +
          (cfg.groqKey ? 'Groq answers text and voice first anyway, and bill photos try other Gemini models.' : 'on every message the bot tries other Gemini models.')
        : 'Groq key accepted, but Groq is rate-limiting right now. That is temporary' + (cfg.geminiKey ? '; Gemini answers meanwhile.' : '.'));
    } else if (r.auth) {
      if (removeRejected) store.props.remove(r.provider === 'Gemini' ? 'GEMINI_API_KEY' : 'GROQ_API_KEY');
      out.problems.push(r.provider + ' rejected the key (' + String(r.error).replace(/^\w+: /, '') + ')' +
        (removeRejected ? ', so it was not saved' : '') + '. Create a new one at ' + AI_KEY_PAGES[r.provider] + ' and paste it in Split → Connect bot & AI…');
    } else {
      out.problems.push(r.provider + ' key did not work: ' + r.error);
    }
  });
  var changed = cfg.changedModels || {};
  if (changed.geminiModel) store.props.set('GEMINI_MODEL', changed.geminiModel);
  if (changed.groqModel) store.props.set('GROQ_MODEL', changed.groqModel);
  return out;
}

// Checks every link between Telegram and this Sheet, repairs the webhook when it
// points elsewhere, and says in plain words what the organiser still has to do.
function getBotStatus(spreadsheet) {
  var store = Storage.createGasStore(spreadsheet);
  var http = Storage.createGasHttp();
  var p = store.props.getAll();
  var status = {
    version: LIB_VERSION,
    bot_username: p.BOT_USERNAME || '',
    webapp_url: p.WEBAPP_URL || '',
    events_count: store.listEvents().length,
    deployed_version: '',
    webhook_url: '',
    webhook_http_status: 0,
    pending_updates: 0,
    telegram_last_error: '',
    last_script_error: p.LAST_WEBHOOK_ERROR || '',
    fixed: [],
    problems: [],
    log: readBotLog(store.props)
  };
  if (!p.BOT_TOKEN) {
    status.problems.push('No bot connected yet. Click Split → Connect bot & AI…');
    return status;
  }
  if (!p.WEBAPP_URL) {
    status.problems.push('No Web App URL saved. Click Split → Connect bot & AI… and paste the /exec URL.');
    return status;
  }

  var deployed = pingWebApp(p.WEBAPP_URL, http);
  if (!deployed.ok) {
    status.problems.push(deployed.error);
  } else {
    status.deployed_version = deployed.version;
    if (deployed.version !== LIB_VERSION) status.problems.push(oldDeploymentWarning(deployed.version));
  }

  var expectedHook = webhookUrlFor(p.WEBAPP_URL, p.WEBHOOK_SECRET || '');
  var info = Telegram.apiCall(p.BOT_TOKEN, 'getWebhookInfo', {}, http);
  if (!info || !info.ok) {
    status.problems.push('Telegram did not accept the saved bot token: ' + ((info && info.description) || 'no answer') + '. Paste the token again in Split → Connect bot & AI…');
    return status;
  }
  var wh = info.result || {};
  if (wh.url !== expectedHook && deployed.ok) {
    var fix = Telegram.apiCall(p.BOT_TOKEN, 'setWebhook', {
      url: expectedHook,
      allowed_updates: ['message', 'callback_query', 'my_chat_member']
    }, http);
    if (fix && fix.ok) {
      status.fixed.push(wh.url ? 'Telegram was sending messages to an old address; pointed it at this Sheet again.' : 'Telegram had no address for this bot; connected it to this Sheet.');
      wh = (Telegram.apiCall(p.BOT_TOKEN, 'getWebhookInfo', {}, http) || {}).result || wh;
    } else {
      status.problems.push('Could not point Telegram at this Sheet: ' + ((fix && fix.description) || 'unknown error'));
    }
  }
  status.webhook_url = wh.url || '';
  status.pending_updates = wh.pending_update_count || 0;
  var errAgeSec = wh.last_error_date ? Math.floor(Date.now() / 1000) - wh.last_error_date : 0;
  if (wh.last_error_message && errAgeSec < 600) status.telegram_last_error = wh.last_error_message;

  var meNow = Telegram.apiCall(p.BOT_TOKEN, 'getMe', {}, http);
  if (meNow && meNow.ok && meNow.result) store.props.set('MAIN_APP_ON', meNow.result.has_main_web_app ? '1' : '0');
  status.reads_all = Boolean(meNow && meNow.ok && meNow.result && meNow.result.can_read_all_group_messages);
  if (meNow && meNow.ok) store.cache.put('reads_all', status.reads_all ? '1' : '0', 1800);
  status.main_app_on = store.props.get('MAIN_APP_ON') === '1';
  status.main_app_url = mainAppSetupUrl(store.props);

  var ai = checkAiKeys(store, http);
  status.ai_ready = ai.ready;
  status.ai_problems = ai.problems;
  status.ai_notes = ai.notes;
  status.last_ai_error = p.LAST_AI_ERROR || '';
  status.last_web_error = p.LAST_WEB_ERROR || '';
  checkOwner(store, p, status, http);
  status.webhook_http_status = probeWebhookStatus(p.WEBAPP_URL, http);
  if (status.webhook_http_status && status.webhook_http_status !== 200) {
    status.problems.push('Telegram gets HTTP ' + status.webhook_http_status + ' from your Web App instead of 200, so it keeps re-sending messages. Deploy a new version of this file (Deploy → Manage deployments → ✏️ Edit → Version: New version).');
  }
  return status;
}

// Who approves new groups, and whether the bot can reach them privately. A "typing" action
// is the only way to learn that without sending a message; it fails until they tap Start.
function checkOwner(store, p, status, http) {
  status.owner_username = p.OWNER_USERNAME || '';
  var reqs = {};
  try { reqs = JSON.parse(p.GROUP_REQUESTS || '{}'); } catch (e) {}
  status.groups_waiting = Object.keys(reqs).map(function (gid) { return reqs[gid].title || 'Untitled group'; });
  if (!status.owner_username && !p.OWNER_ID) return;
  var bot = '@' + (p.BOT_USERNAME || 'your bot');
  if (!p.OWNER_ID) {
    status.problems.push('So I can ask you before a new group uses the bot: open ' + bot + ' in Telegram as @' + status.owner_username + ' and tap Start.');
    return;
  }
  var ping = Telegram.apiCall(p.BOT_TOKEN, 'sendChatAction', { chat_id: p.OWNER_ID, action: 'typing' }, http);
  status.owner_reachable = Boolean(ping && ping.ok);
  if (!status.owner_reachable) {
    status.problems.push('I can\'t message you, so new groups would wait forever: open ' + bot + ' in Telegram and tap Start (or unblock it).');
  }
}

function formatBotStatus(st) {
  var lines = [];
  if (!st.problems.length) lines.push('✅ Everything is connected. Mention @' + st.bot_username + ' in your group to add an expense.');
  st.fixed.forEach(function (f) { lines.push('🔧 ' + f); });
  st.problems.forEach(function (pr) { lines.push('❌ ' + pr); });
  lines.push('');
  lines.push('Bot: @' + (st.bot_username || '(not set)'));
  lines.push('This file: ' + st.version + '   Running Web App: ' + (st.deployed_version || 'unknown'));
  lines.push('Telegram → Web App: ' + (st.webhook_http_status ? 'HTTP ' + st.webhook_http_status : 'not checked'));
  lines.push('Waiting in Telegram: ' + st.pending_updates + ' update(s)');
  if (st.telegram_last_error) lines.push('Telegram last error: ' + st.telegram_last_error);
  if (st.last_script_error) lines.push('Last bot error: ' + st.last_script_error);
  if (st.ai_ready && st.ai_ready.length) lines.push('AI: ✅ ' + st.ai_ready.join(', ') + ' working');
  else if (st.ai_problems && !st.ai_problems.length && !(st.ai_notes || []).length) lines.push('AI: off (no Gemini or Groq key saved)');
  (st.ai_notes || []).forEach(function (n) { lines.push('AI: ⏳ ' + n); });
  (st.ai_problems || []).forEach(function (pr) { lines.push('AI: ❌ ' + pr); });
  if (st.last_ai_error) lines.push('Last AI failure: ' + st.last_ai_error);
  if (st.last_web_error) {
    lines.push('Last web search problem: ' + st.last_web_error);
    if (/Gemini web search:.*quota/i.test(st.last_web_error)) {
      lines.push('  Free Gemini keys can search Google only with Gemini 2.x models; Gemini 3 search needs billing on the key\'s Google Cloud project.');
    }
    if (/Groq web search/i.test(st.last_web_error)) lines.push('  Groq web search may need credit on the Groq account (console.groq.com → Billing).');
  }
  if (st.main_app_on) {
    lines.push('Mini App: ✅ opens right inside groups');
  } else if (st.main_app_url) {
    lines.push('Mini App: opens through a private chat. To open it right inside groups: @BotFather → /mybots → @' +
      st.bot_username + ' → Bot Settings → Configure Mini App → Enable Mini App, and send this link:');
    lines.push(st.main_app_url);
  }
  if (st.bot_username && st.reads_all) {
    lines.push('Group members: ✅ everyone who writes in a group is added to its splits');
  } else if (st.bot_username) {
    lines.push('Group members: I add the admins, people who join, and anyone who talks to me. To add everyone who writes: @BotFather → /setprivacy → @' +
      st.bot_username + ' → Disable, then remove me from each group and add me back (or make me an admin there).');
  }
  if (st.owner_username && st.owner_reachable) {
    lines.push('New groups: 🔐 @' + st.owner_username + ' approves each one in a private chat with the bot');
  } else if (!st.owner_username && st.bot_username) {
    lines.push('New groups: ⚠️ anyone can add @' + st.bot_username + ' to a group and use your AI keys. Put your Telegram username in Split → Connect bot & AI… to approve each new group.');
  }
  if (st.groups_waiting && st.groups_waiting.length) {
    lines.push('Waiting for your OK: ' + st.groups_waiting.join(', ') + ' (see your private chat with the bot)');
  }
  lines.push('Saved entries: ' + st.events_count);
  if (st.log.length) {
    lines.push('');
    lines.push('Latest messages the bot received:');
    st.log.slice(-8).forEach(function (l) { lines.push('• ' + l); });
  } else {
    lines.push('');
    lines.push('The bot has not received any message yet.');
  }
  return lines.join('\n');
}

if (typeof module !== 'undefined') {
  module.exports = {
    LIB_VERSION: LIB_VERSION,
    getVersion: getVersion,
    checkForUpdate: checkForUpdate,
    formatVersionCheck: formatVersionCheck,
    handleDoPost: handleDoPost,
    handleDoGet: handleDoGet,
    runDailyTrigger: runDailyTrigger,
    setupSheetTemplate: setupSheetTemplate,
    getConnectConfig: getConnectConfig,
    connectBotConfig: connectBotConfig,
    getBotStatus: getBotStatus,
    formatBotStatus: formatBotStatus
  };
}
