/**
 * A stand-in for Google Apps Script + the Telegram Bot API, used to run the
 * real dist/SplitBot.gs bundle end to end in Node.
 *
 * What it copies from the real services, because each one has broken a real bot:
 *  - Sheets turns "-1001234" into a number and "TRUE" into a boolean on write.
 *  - A web app that returns ContentService output answers HTTP 302 (Google
 *    redirects it to script.googleusercontent.com); HtmlService output answers 200.
 *    Telegram counts anything but 2xx as a failed delivery and sends the update again.
 *  - Telegram rejects callback_data over 64 bytes, empty text, text over 4096
 *    characters, web_app buttons in groups, and edits that change nothing.
 *  - Apps Script has no URL, TextEncoder, Buffer, require or setTimeout.
 *  - With Group Privacy on (the default), a bot that isn't an admin gets only commands,
 *    mentions, replies to it and service messages; never the group's member list.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const BUNDLE = path.join(__dirname, '..', 'dist', 'SplitBot.gs');
const EXEC_URL = 'https://script.google.com/macros/s/AKfycbTEST/exec';

function sheetValue(v) {
  if (v === null || v === undefined) return '';
  if (typeof v !== 'string') return v;
  if (v.length > 50000) throw new Error('Your input contains more than the maximum of 50000 characters in a single cell.');
  if (/^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v.trim())) return Number(v);
  if (/^(true|false)$/i.test(v.trim())) return v.trim().toLowerCase() === 'true';
  return v;
}

class FakeRange {
  constructor(sheet, row, col, numRows, numCols) {
    if (row < 1 || col < 1 || numRows < 1 || numCols < 1) {
      throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
    }
    Object.assign(this, { sheet, row, col, numRows, numCols });
  }
  getValues() {
    const out = [];
    for (let r = 0; r < this.numRows; r++) {
      const src = this.sheet.rows[this.row - 1 + r] || [];
      const line = [];
      for (let c = 0; c < this.numCols; c++) {
        const v = src[this.col - 1 + c];
        line.push(v === undefined ? '' : v);
      }
      out.push(line);
    }
    return out;
  }
  setValues(values) {
    if (values.length !== this.numRows || values.some((r) => r.length !== this.numCols)) {
      throw new Error('The number of rows or columns in the data does not match the range.');
    }
    values.forEach((line, r) => {
      const idx = this.row - 1 + r;
      while (this.sheet.rows.length <= idx) this.sheet.rows.push([]);
      line.forEach((v, c) => { this.sheet.rows[idx][this.col - 1 + c] = sheetValue(v); });
    });
    return this;
  }
  clearContent() {
    for (let r = 0; r < this.numRows; r++) {
      const src = this.sheet.rows[this.row - 1 + r];
      if (!src) continue;
      for (let c = 0; c < this.numCols; c++) src[this.col - 1 + c] = '';
    }
    return this;
  }
  setFontWeight() { return this; }
  setNumberFormat() { return this; }
  getValue() { return this.getValues()[0][0]; }
  getSheet() { return this.sheet; }
  // Like Sheets: ignores case unless matchCase(true); matchEntireCell(true) compares whole cells.
  createTextFinder(text) {
    const range = this;
    let whole = false;
    let matchCase = false;
    const norm = (v) => (matchCase ? String(v) : String(v).toLowerCase());
    const finder = {
      matchEntireCell(on) { whole = Boolean(on); return finder; },
      matchCase(on) { matchCase = Boolean(on); return finder; },
      findNext() {
        const want = norm(text);
        const vals = range.getValues();
        for (let r = 0; r < vals.length; r++) {
          for (let c = 0; c < vals[r].length; c++) {
            const cell = norm(vals[r][c]);
            if (whole ? cell === want : cell.includes(want)) return new FakeRange(range.sheet, range.row + r, range.col + c, 1, 1);
          }
        }
        return null;
      }
    };
    return finder;
  }
}

class FakeSheet {
  constructor(name) { this.name = name; this.rows = []; }
  getName() { return this.name; }
  getLastRow() {
    for (let i = this.rows.length - 1; i >= 0; i--) {
      if ((this.rows[i] || []).some((v) => v !== '' && v !== undefined)) return i + 1;
    }
    return 0;
  }
  getLastColumn() { return Math.max(0, ...this.rows.map((r) => r.length)); }
  getRange(row, col, numRows, numCols) { return new FakeRange(this, row, col, numRows || 1, numCols || 1); }
  appendRow(values) {
    this.rows.splice(this.getLastRow(), 0, values.map(sheetValue));
    return this;
  }
  setFrozenRows() { return this; }
  deleteRows(start, count) { this.rows.splice(start - 1, count); }
  clear() { this.rows = []; return this; }
}

class FakeSpreadsheet {
  constructor() { this.sheets = [new FakeSheet('Sheet1')]; this.toasts = []; }
  getSheetByName(name) { return this.sheets.find((s) => s.name === name) || null; }
  insertSheet(name) {
    if (this.getSheetByName(name)) throw new Error('A sheet with the name "' + name + '" already exists.');
    const s = new FakeSheet(name);
    this.sheets.push(s);
    return s;
  }
  getSheets() { return this.sheets.slice(); }
  toast(msg) { this.toasts.push(msg); }
  getId() { return 'sheet-id'; }
}

function makeProperties() {
  const map = {};
  return {
    map,
    getProperty: (k) => (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null),
    setProperty: (k, v) => {
      if (typeof v !== 'string') v = String(v);
      if (Buffer.byteLength(v) > 9000) throw new Error('Argument too large: value');
      map[k] = v;
    },
    deleteProperty: (k) => { delete map[k]; },
    getProperties: () => Object.assign({}, map),
    setProperties: (obj) => { Object.keys(obj).forEach((k) => { map[k] = String(obj[k]); }); }
  };
}

function makeCache() {
  const map = {};
  return {
    get: (k) => (map[k] === undefined ? null : map[k]),
    put: (k, v, ttl) => {
      if (ttl !== undefined && (ttl < 1 || ttl > 21600)) throw new Error('Invalid argument: expirationInSeconds');
      if (Buffer.byteLength(String(v)) > 100000) throw new Error('Argument too large: value');
      map[k] = String(v);
    },
    remove: (k) => { delete map[k]; },
    clear: () => { Object.keys(map).forEach((k) => delete map[k]); }
  };
}

function utf8Bytes(s) { return Buffer.byteLength(String(s), 'utf8'); }

class FakeTelegram {
  constructor(token, username) {
    this.token = token;
    this.bot = { id: Number(String(token).split(':')[0]), is_bot: true, first_name: 'Split bot', username, can_read_all_group_messages: false };
    this.chats = {};
    this.webhook = { url: '', pending: [], lastError: '', deliveries: [] };
    this.calls = [];
    this.errors = [];
    this.nextUpdateId = 5000;
    this.callbacks = {};
    this.offline = [];
  }

  addChat(chat, memberIds, admins) {
    this.chats[chat.id] = { chat, members: new Set(memberIds || []), admins: admins || [], messages: [], nextId: 1 };
    return this.chats[chat.id];
  }

  botIsAdmin(chatId) {
    const rec = this.chats[String(chatId)];
    return Boolean(rec && rec.admins.some((u) => u.id === this.bot.id));
  }

  // What Telegram sends a bot from a group: everything when it is an admin or Group
  // Privacy is off; otherwise commands, @mentions, replies to it and service messages.
  reachesBot(message) {
    if (!message || !message.chat || message.chat.type === 'private') return true;
    if (this.bot.can_read_all_group_messages || this.botIsAdmin(message.chat.id)) return true;
    if (message.new_chat_members || message.left_chat_member || message.migrate_to_chat_id || message.migrate_from_chat_id) return true;
    const text = message.text || message.caption || '';
    if (/^\//.test(text)) return true;
    if (new RegExp('@' + this.bot.username + '\\b', 'i').test(text)) return true;
    return Boolean(message.reply_to_message && message.reply_to_message.from && message.reply_to_message.from.id === this.bot.id);
  }

  fail(code, description) {
    return { ok: false, error_code: code, description };
  }

  validateMarkup(chat, markup) {
    if (!markup) return null;
    if (typeof markup === 'string') markup = JSON.parse(markup);
    if (markup.force_reply !== undefined && markup.force_reply !== true) return 'Bad Request: field "force_reply" must be true';
    if (markup.input_field_placeholder !== undefined && String(markup.input_field_placeholder).length > 64) return 'Bad Request: input field placeholder is too long';
    if (!markup.inline_keyboard) return null;
    if (!Array.isArray(markup.inline_keyboard)) return 'Bad Request: field "inline_keyboard" must be an Array';
    let count = 0;
    for (const row of markup.inline_keyboard) {
      if (!Array.isArray(row)) return 'Bad Request: field "inline_keyboard" must be an Array of Arrays';
      for (const b of row) {
        count++;
        if (!b || typeof b.text !== 'string' || !b.text.trim()) return 'Bad Request: text buttons are unallowed in the inline keyboard';
        const kinds = ['url', 'callback_data', 'web_app', 'login_url', 'switch_inline_query', 'copy_text'].filter((k) => b[k] !== undefined);
        if (kinds.length !== 1) return 'Bad Request: can\'t parse inline keyboard button: exactly one of the optional fields must be used';
        if (b.callback_data !== undefined) {
          const n = utf8Bytes(b.callback_data);
          if (n < 1 || n > 64) return 'Bad Request: BUTTON_DATA_INVALID';
        }
        if (b.url !== undefined) {
          if (!/^(https?|tg):\/\/[^\s]+$/.test(b.url)) return 'Bad Request: BUTTON_URL_INVALID';
          if (/^https?:\/\/(localhost|127\.|0\.0\.0\.0)/.test(b.url)) return 'Bad Request: BUTTON_URL_INVALID';
        }
        if (b.web_app !== undefined && chat.chat.type !== 'private') return 'Bad Request: BUTTON_TYPE_INVALID';
      }
    }
    if (count > 100) return 'Bad Request: reply markup is too long';
    return null;
  }

  api(method, body) {
    this.calls.push({ method, body });
    const res = this.dispatch(method, body || {});
    if (!res.ok) this.errors.push({ method, body, description: res.description });
    return res;
  }

  dispatch(method, body) {
    const chatRec = body.chat_id !== undefined ? this.chats[String(body.chat_id)] : null;
    switch (method) {
      case 'getMe': return { ok: true, result: this.bot };
      case 'setWebhook':
        if (!/^https:\/\//.test(body.url || '')) return this.fail(400, 'Bad Request: bad webhook: An HTTPS URL must be provided for webhook');
        this.webhook.url = body.url;
        if (body.drop_pending_updates) this.webhook.pending = [];
        return { ok: true, result: true, description: 'Webhook was set' };
      case 'deleteWebhook': this.webhook.url = ''; return { ok: true, result: true };
      case 'getWebhookInfo':
        return { ok: true, result: { url: this.webhook.url, pending_update_count: this.webhook.pending.length, last_error_message: this.webhook.lastError || undefined } };
      case 'sendMessage': {
        // A person's private chat exists only after they tap Start.
        if (!chatRec && Number(body.chat_id) > 0) return this.fail(403, "Forbidden: bot can't initiate conversation with a user");
        if (!chatRec) return this.fail(400, 'Bad Request: chat not found');
        if (chatRec.chat.type !== 'private' && !chatRec.members.has(this.bot.id)) return this.fail(403, 'Forbidden: bot is not a member of the group chat');
        if (typeof body.text !== 'string' || !body.text.trim()) return this.fail(400, 'Bad Request: message text is empty');
        if (body.text.length > 4096) return this.fail(400, 'Bad Request: message is too long');
        const err = this.validateMarkup(chatRec, body.reply_markup);
        if (err) return this.fail(400, err);
        const m = { message_id: chatRec.nextId++, chat: chatRec.chat, from: this.bot, text: body.text, reply_markup: body.reply_markup, date: Math.floor(Date.now() / 1000) };
        if (body.reply_parameters) m.reply_parameters = body.reply_parameters;
        chatRec.messages.push(m);
        return { ok: true, result: m };
      }
      case 'editMessageText': {
        if (!chatRec) return this.fail(400, 'Bad Request: chat not found');
        const m = chatRec.messages.find((x) => x.message_id === body.message_id);
        if (!m) return this.fail(400, 'Bad Request: message to edit not found');
        if (m.from.id !== this.bot.id) return this.fail(400, 'Bad Request: message can\'t be edited');
        if (typeof body.text !== 'string' || !body.text.trim()) return this.fail(400, 'Bad Request: message text is empty');
        const err = this.validateMarkup(chatRec, body.reply_markup);
        if (err) return this.fail(400, err);
        if (m.text === body.text && JSON.stringify(m.reply_markup || null) === JSON.stringify(body.reply_markup || null)) {
          return this.fail(400, 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message');
        }
        m.text = body.text;
        m.reply_markup = body.reply_markup;
        m.edited = true;
        return { ok: true, result: m };
      }
      case 'answerCallbackQuery': {
        const cb = this.callbacks[body.callback_query_id];
        if (!cb) return this.fail(400, 'Bad Request: query is too old and response timeout expired or query ID is invalid');
        if (cb.answered) return this.fail(400, 'Bad Request: query is too old and response timeout expired or query ID is invalid');
        if (body.text && body.text.length > 200) return this.fail(400, 'Bad Request: MESSAGE_TOO_LONG');
        // Bots without a game may only send people to their own private chat: t.me/<bot>?start=...
        if (body.url !== undefined && !new RegExp('^https://t\\.me/' + this.bot.username + '\\?start=[A-Za-z0-9_-]{1,64}$').test(body.url)) {
          return this.fail(400, 'Bad Request: URL_INVALID');
        }
        cb.answered = true;
        cb.answer = body;
        return { ok: true, result: true };
      }
      case 'getChatMember': {
        if (!chatRec) return this.fail(400, 'Bad Request: chat not found');
        const isIn = chatRec.members.has(Number(body.user_id)) || chatRec.members.has(String(body.user_id));
        const isAdmin = (chatRec.admins || []).some((u) => String(u.id) === String(body.user_id));
        return { ok: true, result: { status: isIn ? (isAdmin ? 'administrator' : 'member') : 'left', user: { id: Number(body.user_id) } } };
      }
      case 'getChatMemberCount': {
        if (!chatRec) return this.fail(400, 'Bad Request: chat not found');
        return { ok: true, result: chatRec.members.size };
      }
      case 'getChatAdministrators': {
        if (!chatRec || (chatRec.chat.type !== 'private' && !chatRec.members.has(this.bot.id))) return this.fail(400, 'Bad Request: chat not found');
        return { ok: true, result: chatRec.admins.map((u, i) => ({ status: i === 0 ? 'creator' : 'administrator', user: u })) };
      }
      case 'editMessageReplyMarkup': {
        if (!chatRec) return this.fail(400, 'Bad Request: chat not found');
        const m = chatRec.messages.find((x) => x.message_id === body.message_id);
        if (!m) return this.fail(400, 'Bad Request: message to edit not found');
        const err = this.validateMarkup(chatRec, body.reply_markup);
        if (err) return this.fail(400, err);
        if (JSON.stringify(m.reply_markup || null) === JSON.stringify(body.reply_markup || null)) {
          return this.fail(400, 'Bad Request: message is not modified');
        }
        m.reply_markup = body.reply_markup;
        return { ok: true, result: m };
      }
      case 'setMyCommands':
        if (!Array.isArray(body.commands) || body.commands.some((c) => !/^[a-z0-9_]{1,32}$/.test(c.command) || !c.description)) {
          return this.fail(400, 'Bad Request: BOT_COMMAND_INVALID');
        }
        this.commands = body.commands;
        return { ok: true, result: true };
      case 'getUpdates':
        if (this.webhook.url) return this.fail(409, "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first");
        return { ok: true, result: this.offline.splice(0) };
      case 'getFile': return { ok: true, result: { file_id: body.file_id, file_path: 'files/' + body.file_id } };
      case 'sendChatAction':
        if (!chatRec && Number(body.chat_id) > 0) return this.fail(403, "Forbidden: bot can't initiate conversation with a user");
        return { ok: true, result: true };
      case 'pinChatMessage':
      case 'unpinChatMessage': {
        if (!chatRec) return this.fail(400, 'Bad Request: chat not found');
        const isAdmin = (chatRec.admins || []).some((u) => String(u.id) === String(this.bot.id));
        if (!isAdmin) return this.fail(400, 'Bad Request: not enough rights to manage pinned messages in the chat');
        const m = chatRec.messages.find((x) => x.message_id === Number(body.message_id));
        if (!m) return this.fail(400, 'Bad Request: message to pin not found');
        chatRec.pinned = chatRec.pinned || [];
        if (method === 'pinChatMessage') chatRec.pinned.push(m.message_id);
        else chatRec.pinned = chatRec.pinned.filter((id) => id !== m.message_id);
        return { ok: true, result: true };
      }
      case 'leaveChat':
        if (!chatRec || !chatRec.members.has(this.bot.id)) return this.fail(400, 'Bad Request: chat not found');
        chatRec.members.delete(this.bot.id);
        return { ok: true, result: true };
      default: return this.fail(404, 'Not Found');
    }
  }

  botMessages(chatId) { return this.chats[String(chatId)].messages; }
}

/**
 * Loads the real bundle into a fresh context that only has what Apps Script has.
 */
function createGasWorld(opts) {
  opts = opts || {};
  const ss = new FakeSpreadsheet();
  const scriptProps = makeProperties();
  const cache = makeCache();
  const telegram = new FakeTelegram(opts.token || '123456789:FakeTokenForTestsOnly_abcdefghijkl', opts.botUsername || 'SplitDemoBot');
  const triggers = [];
  const uiAlerts = [];
  const fetchLog = [];
  const gemini = opts.gemini || null;
  const groq = opts.groq || null;
  const latestVersion = opts.latestVersion || null;
  let ctx;
  // The /exec URL runs the deployed version, which can lag behind the pasted code.
  let deployedApp = null;
  function setDeployedApp(app) { deployedApp = app; }

  function httpResponse(code, text, bytes) {
    return {
      getResponseCode: () => code,
      getContentText: () => text,
      getContent: () => (bytes ? Array.from(bytes) : Array.from(Buffer.from(text || ''))),
      getHeaders: () => ({})
    };
  }

  // What Google's front end does with whatever doGet/doPost returned.
  function webAppResponse(out) {
    if (out && out.__kind === 'content') return { status: 302, body: out.content, redirected: true };
    if (out && out.__kind === 'html') return { status: 200, body: out.content };
    if (out === undefined) return { status: 200, body: '<html>The script completed but did not return anything.</html>' };
    return { status: 200, body: String(out) };
  }

  function callWebApp(method, url, body) {
    const u = new URL(url);
    const parameter = {};
    u.searchParams.forEach((v, k) => { parameter[k] = v; });
    const e = { parameter, parameters: {}, queryString: u.search.slice(1), contentLength: body ? body.length : -1 };
    if (body !== undefined) e.postData = { contents: body, type: 'application/json', length: body.length, name: 'postData' };
    let out;
    try {
      const app = deployedApp || ctx;
      out = method === 'POST' ? app.doPost(e) : app.doGet(e);
    } catch (err) {
      return { status: 500, body: String(err && err.stack || err), threw: err };
    }
    return webAppResponse(out);
  }

  const UrlFetchApp = {
    fetch(url, options) {
      options = options || {};
      fetchLog.push({ url, options });
      const tg = url.match(/^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/);
      if (tg) {
        if (tg[1] !== telegram.token) return httpResponse(401, JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }));
        const body = options.payload ? JSON.parse(options.payload) : {};
        const res = telegram.api(tg[2], body);
        const code = res.ok ? 200 : res.error_code;
        if (!res.ok && !options.muteHttpExceptions) throw new Error('Request failed for https://api.telegram.org returned code ' + code);
        return httpResponse(code, JSON.stringify(res));
      }
      if (/^https:\/\/api\.telegram\.org\/file\//.test(url)) {
        return httpResponse(200, '', Buffer.from('fake-media-bytes'));
      }
      if (url.indexOf(EXEC_URL) === 0) {
        const method = (options.method || 'get').toUpperCase();
        const r = callWebApp(method, url, options.payload);
        // UrlFetchApp follows the ContentService redirect unless followRedirects is false.
        if (r.status === 302 && options.followRedirects !== false) return httpResponse(200, r.body);
        return httpResponse(r.status, r.body);
      }
      if (url.indexOf('https://cube-vg.github.io/splitbot-web/version.json') === 0) {
        return latestVersion ? httpResponse(200, JSON.stringify({ version: latestVersion })) : httpResponse(404, 'Not Found');
      }
      // AI fakes answer { code, json }; the payload is JSON, or a form object with blobs.
      const aiFake = /generativelanguage\.googleapis\.com/.test(url) ? gemini : /^https:\/\/api\.groq\.com\//.test(url) ? groq : null;
      if (aiFake) {
        const p = options.payload;
        const body = typeof p === 'string' ? JSON.parse(p) : (p || null);
        const r = aiFake({ url, method: (options.method || 'get').toLowerCase(), headers: options.headers || {}, body });
        return httpResponse(r.code || 200, JSON.stringify(r.json));
      }
      throw new Error('Unexpected fetch in test: ' + url);
    }
  };

  const sandbox = {
    console: { log() {}, info() {}, warn() {}, error() {} },
    Logger: { log() {} },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss,
      getUi: () => ({
        createMenu: () => { const m = { addItem: () => m, addSeparator: () => m, addToUi: () => {} }; return m; },
        alert: (msg) => { uiAlerts.push(msg); },
        showModalDialog: () => {}
      })
    },
    PropertiesService: { getScriptProperties: () => scriptProps },
    CacheService: { getScriptCache: () => cache },
    LockService: { getScriptLock: () => ({ waitLock() {}, tryLock: () => true, releaseLock() {}, hasLock: () => true }) },
    UrlFetchApp,
    ContentService: {
      MimeType: { JSON: 'JSON', TEXT: 'TEXT' },
      createTextOutput: (s) => {
        const o = { __kind: 'content', content: String(s === undefined ? '' : s) };
        o.setMimeType = () => o;
        o.getContent = () => o.content;
        return o;
      }
    },
    HtmlService: {
      createHtmlOutput: (s) => {
        const o = { __kind: 'html', content: String(s === undefined ? '' : s) };
        o.setWidth = () => o; o.setHeight = () => o; o.setTitle = () => o; o.getContent = () => o.content;
        return o;
      },
      createHtmlOutputFromFile: (name) => { throw new Error('No HTML file named ' + name + ' was found.'); }
    },
    ScriptApp: {
      getService: () => ({ getUrl: () => EXEC_URL }),
      getProjectTriggers: () => triggers.slice(),
      newTrigger: (fn) => {
        const t = { getHandlerFunction: () => fn };
        const b = { timeBased: () => b, everyDays: () => b, everyHours: () => b, atHour: () => b, create: () => { triggers.push(t); return t; } };
        return b;
      }
    },
    Utilities: {
      base64Encode: (bytes) => Buffer.from(bytes.map ? bytes.map((b) => b & 255) : bytes).toString('base64'),
      base64Decode: (s) => Array.from(Buffer.from(s, 'base64')).map((b) => (b > 127 ? b - 256 : b)),
      newBlob: (bytes, mimeType, name) => ({
        bytes, mimeType, name,
        getDataAsString: () => Buffer.from(bytes.map((b) => b & 255)).toString('utf8')
      }),
      sleep: () => {}
    },
    Session: { getScriptTimeZone: () => 'Asia/Kolkata', getActiveUser: () => ({ getEmail: () => '' }) }
  };
  ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(opts.bundle || BUNDLE, 'utf8'), ctx, { filename: 'SplitBot.gs' });

  // ---- Telegram-side helpers -------------------------------------------------
  function deliver(update) {
    update.update_id = update.update_id || telegram.nextUpdateId++;
    if (!telegram.webhook.url) throw new Error('No webhook set; Telegram would not deliver anything.');
    if (update.message && !telegram.reachesBot(update.message)) return { status: 200, body: '', notSent: true };
    const r = callWebApp('POST', telegram.webhook.url, JSON.stringify(update));
    telegram.webhook.deliveries.push({ update_id: update.update_id, status: r.status });
    if (r.status < 200 || r.status > 299) {
      telegram.webhook.lastError = 'Wrong response from the webhook: ' + r.status + (r.status === 302 ? ' Moved Temporarily' : '');
      telegram.webhook.pending.push(update);
    }
    return r;
  }

  function retryPending() {
    const again = telegram.webhook.pending.splice(0);
    return again.map(deliver);
  }

  function mentionEntities(text) {
    const ents = [];
    const re = /@[A-Za-z0-9_]{5,32}|^\/[A-Za-z0-9_]+(@[A-Za-z0-9_]+)?/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      ents.push({ type: m[0][0] === '/' ? 'bot_command' : 'mention', offset: m.index, length: m[0].length });
    }
    return ents;
  }

  function user(id, first, last, username) {
    const from = { id, is_bot: false, first_name: first };
    if (last) from.last_name = last;
    if (username) from.username = username;
    return {
      from,
      say(chat, text, extra) {
        const before = telegram.chats[chat.id].messages.length;
        const message = Object.assign({
          message_id: 100000 + telegram.nextUpdateId,
          date: Math.floor(Date.now() / 1000),
          chat,
          from,
          text,
          entities: mentionEntities(text)
        }, extra || {});
        const res = deliver({ message });
        return { res, replies: telegram.chats[chat.id].messages.slice(before) };
      },
      send(chat, extra) {
        const before = telegram.chats[chat.id].messages.length;
        const message = Object.assign({ message_id: 100000 + telegram.nextUpdateId, date: Math.floor(Date.now() / 1000), chat, from }, extra);
        const res = deliver({ message });
        return { res, replies: telegram.chats[chat.id].messages.slice(before) };
      },
      tap(botMsg, buttonText) {
        const rows = (botMsg.reply_markup && botMsg.reply_markup.inline_keyboard) || [];
        const btn = [].concat(...rows).find((b) => (buttonText instanceof RegExp ? buttonText.test(b.text) : b.text === buttonText));
        if (!btn) throw new Error('No button "' + buttonText + '" on: ' + botMsg.text + ' / ' + JSON.stringify(rows.map((r) => r.map((b) => b.text))));
        if (!btn.callback_data) return { url: btn.url || (btn.web_app && btn.web_app.url) };
        return this.press(botMsg, btn.callback_data);
      },
      press(botMsg, data) {
        const chatId = String(botMsg.chat.id);
        const before = telegram.chats[chatId].messages.length;
        const cbId = 'cb' + telegram.nextUpdateId;
        telegram.callbacks[cbId] = { answered: false };
        const res = deliver({ callback_query: { id: cbId, from, message: botMsg, chat_instance: 'ci', data } });
        return { res, answer: telegram.callbacks[cbId].answer, answered: telegram.callbacks[cbId].answered, replies: telegram.chats[chatId].messages.slice(before) };
      }
    };
  }

  // opts.admins: the group's admins (people), creator first; the adder by default.
  // opts.asAdmin: the bot is added as an admin.
  function addBotToGroup(chat, adder, memberIds, opts) {
    opts = opts || {};
    const admins = (opts.admins || [adder]).map((u) => u.from || u).concat(opts.asAdmin ? [telegram.bot] : []);
    const rec = telegram.addChat(chat, (memberIds || []).concat([telegram.bot.id]), admins);
    const before = rec.messages.length;
    deliver({
      my_chat_member: {
        chat, from: adder.from, date: Math.floor(Date.now() / 1000),
        old_chat_member: { user: telegram.bot, status: 'left' },
        new_chat_member: { user: telegram.bot, status: opts.asAdmin ? 'administrator' : 'member' }
      }
    });
    deliver({ message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat, from: adder.from, new_chat_members: [telegram.bot] } });
    return rec.messages.slice(before);
  }

  function eventsSheetRows() {
    const s = ss.getSheetByName('Events');
    return s ? s.rows.slice(1) : [];
  }

  return {
    ctx, ss, scriptProps, cache, telegram, triggers, uiAlerts, fetchLog,
    EXEC_URL, deliver, retryPending, user, addBotToGroup, eventsSheetRows, callWebApp, setDeployedApp
  };
}

module.exports = { createGasWorld, sheetValue, EXEC_URL };
