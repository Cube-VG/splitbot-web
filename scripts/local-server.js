/**
 * Local end-to-end server: runs the exact gas-lib entrypoints (12_Entry.js
 * handleDoGet / handleDoPost -> Bot webhook + Mini App API) behind an HTTP
 * layer that behaves like a deployed Apps Script Web App, plus the static
 * docs/ files on the same port.
 *
 * Apps Script behaviour emulated on /exec:
 * - GET and POST answer with a 302 to an "echo" URL (like
 *   script.googleusercontent.com/macros/echo); the browser follows it with GET.
 * - Every JSON body is HTTP 200; the real status lives in `_status`.
 * - OPTIONS is NOT supported (405, no CORS headers), so any request that
 *   triggers a CORS preflight (e.g. Content-Type: application/json or custom
 *   headers) fails in the browser exactly like it does against Google.
 * - e.parameter = query params (+ form fields for urlencoded bodies),
 *   e.postData.contents = raw body.
 *
 * Load the Mini App from http://127.0.0.1:PORT and point ?api= at
 * http://localhost:PORT/exec so the API is cross-origin, as in production.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const Storage = require('../gas-lib/08_Storage.js');
const Entry = require('../gas-lib/12_Entry.js');

// In Apps Script every file shares one scope, so the API reads LIB_VERSION directly. Here it
// is the built version, as a Sheet with the latest code would report it.
try {
  global.LIB_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'version.json'), 'utf8')).version;
} catch (e) { /* no build yet: the app then asks for an update, as with an old Sheet */ }

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json'
};

// Minimal ContentService / HtmlService so 12_Entry.js runs unchanged under Node.
function makeOutput(kind, text) {
  return {
    kind,
    content: String(text),
    mime: kind === 'html' ? 'text/html' : 'text/plain',
    setMimeType(m) { this.mime = m; return this; },
    getContent() { return this.content; },
    getMimeType() { return this.mime; }
  };
}
if (typeof global.ContentService === 'undefined') {
  global.ContentService = {
    MimeType: { JSON: 'application/json', TEXT: 'text/plain' },
    createTextOutput: (text) => makeOutput('content', text)
  };
}
if (typeof global.HtmlService === 'undefined') {
  global.HtmlService = { createHtmlOutput: (html) => makeOutput('html', html || '') };
}

function seedGoaDemo(store, groupId) {
  const gid = String(groupId || '-100999');
  if (store.listEvents(gid).length) return;
  const add = (type, actor, payload) => store.appendEvent({ group_id: gid, type, actor_id: actor, payload });
  add('group_settings', 'bot', { title: 'Goa 🌴', budget_paise: 4000000, trip_mode: true });
  add('member_join', '101', { id: '101', name: 'Rahul', upi_id: 'rahul@okicici' });
  add('member_join', '102', { id: '102', name: 'Riya', upi_id: 'riya@okaxis' });
  add('member_join', '103', { id: '103', name: 'Priya' });
  add('member_join', '104', { id: '104', name: 'Amit', rules: ['no drinks'] });
  add('expense', '101', {
    desc: 'Dinner', category: 'food', amount_paise: 240000, payer_id: '101',
    shares: { '101': 80000, '102': 80000, '103': 80000 }, split_mode: 'except', source: 'text'
  });
  add('expense', '102', {
    desc: 'Villa deposit', category: 'stay', amount_paise: 1200000, payer_id: '102',
    shares: { '101': 300000, '102': 300000, '103': 300000, '104': 300000 }, split_mode: 'equal', source: 'text'
  });
  add('expense', '103', {
    desc: 'Cab from airport', category: 'travel', amount_paise: 60000, payer_id: '103',
    shares: { '101': 15000, '102': 15000, '103': 15000, '104': 15000 }, split_mode: 'equal', source: 'voice'
  });
  add('expense', '104', {
    desc: 'Groceries', category: 'general', amount_paise: 100000, payer_id: '104',
    shares: { '101': 25000, '102': 25000, '103': 25000, '104': 25000 }, split_mode: 'equal', source: 'text'
  });
  add('payment', '102', { from_id: '104', to_id: '102', amount_paise: 100000, status: 'confirmed', confirmed_by: '102', method: 'thumbs_up' });
  add('bill_session', '104', {
    merchant: "Fisherman's Wharf",
    total_paise: 315000,
    tax_paise: 15000,
    payer_id: '104',
    items: [
      { id: 'i1', name: 'Garlic Prawns', amount_paise: 90000, claimed_by: ['101', '104'] },
      { id: 'i2', name: 'Veg Xacuti', amount_paise: 60000, claimed_by: ['102', '103'] },
      { id: 'i3', name: 'Pitcher', amount_paise: 150000, claimed_by: [] }
    ]
  });
}

function createLocalApp(opts) {
  opts = opts || {};
  const docsDir = path.join(__dirname, '..', 'docs');
  const store = opts.store || Storage.createMemoryStore(Object.assign({
    BOT_TOKEN: opts.botToken || '123456:LOCAL_TEST_TOKEN',
    BOT_USERNAME: opts.botUsername || 'splitbot',
    WEBHOOK_SECRET: opts.webhookSecret || 'local_secret',
    ALLOW_DEMO_API: 'true',
    PRO_DEV_MODE: 'true'
  }, opts.props || {}));

  const nonMembers = new Set((opts.nonMemberIds || []).map(String));
  const sentTelegram = [];
  const fakeHttp = opts.http || {
    postJson: (targetUrl, _headers, body) => {
      sentTelegram.push({ url: targetUrl, body });
      if (/\/getChatMember$/.test(targetUrl)) {
        return { ok: true, result: { status: nonMembers.has(String(body.user_id)) ? 'left' : 'member' } };
      }
      if (/\/createChatInviteLink$/.test(targetUrl)) return { ok: true, result: { invite_link: 'https://t.me/+LocalInvite' } };
      return { ok: true, result: { message_id: sentTelegram.length, status: 'member' } };
    },
    getJson: () => ({ ok: true }),
    getBase64: () => ''
  };

  if (opts.seedDemo !== false) seedGoaDemo(store, '-100999');

  // Run a real 12_Entry.js handler against this app's store/http.
  function runEntry(handler, e) {
    const origStore = Storage.createGasStore;
    const origHttp = Storage.createGasHttp;
    Storage.createGasStore = () => store;
    Storage.createGasHttp = () => fakeHttp;
    try {
      return handler(e);
    } finally {
      Storage.createGasStore = origStore;
      Storage.createGasHttp = origHttp;
    }
  }

  const echoes = new Map();
  let echoSeq = 0;
  // ContentService output -> 302 to an echo URL (what Google does);
  // HtmlService output -> served directly with 200.
  function reply(req, res, out) {
    if (!out || out.kind === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(out ? out.getContent() : '');
    }
    const key = 'k' + (++echoSeq) + '_' + Math.random().toString(36).slice(2, 8);
    echoes.set(key, out.getContent());
    if (echoes.size > 500) echoes.delete(echoes.keys().next().value);
    res.writeHead(302, {
      Location: `http://${req.headers.host}/macros/echo?user_content_key=${key}`,
      'Access-Control-Allow-Origin': '*'
    });
    res.end();
  }

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    const pathname = reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname;
    // Like Apps Script e.parameter: first value of each query parameter.
    const query = {};
    reqUrl.searchParams.forEach((v, k) => { if (!(k in query)) query[k] = v; });

    if (pathname === '/exec') {
      if (req.method === 'OPTIONS') {
        res.writeHead(405, { 'Content-Type': 'text/html' });
        return res.end('<html><body>Sorry, unable to open the file at this time.</body></html>');
      }
      const params = Object.assign({}, query);
      if (req.method === 'GET') {
        return reply(req, res, runEntry(Entry.handleDoGet, { parameter: params, queryString: reqUrl.search.slice(1) }));
      }
      if (req.method !== 'POST') {
        res.writeHead(405);
        return res.end();
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const type = String(req.headers['content-type'] || '');
        if (/application\/x-www-form-urlencoded/i.test(type)) {
          new URLSearchParams(raw).forEach((v, k) => { if (!(k in params)) params[k] = v; });
        }
        const e = { parameter: params, postData: { contents: raw, type: type.split(';')[0], length: raw.length } };
        reply(req, res, runEntry(Entry.handleDoPost, e));
      });
      return;
    }

    if (pathname === '/macros/echo') {
      const text = echoes.get(String(query.user_content_key || ''));
      if (text === undefined) {
        res.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
        return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(text);
    }

    const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(docsDir, safePath);
    if (!fullPath.startsWith(docsDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(fullPath).pipe(res);
  });

  return { server, store, sentTelegram };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8787);
  const storePath = path.join(__dirname, '..', '.local-data', 'sheet-events.json');
  const store = Storage.createJsonFileStore(storePath, {
    BOT_TOKEN: process.env.BOT_TOKEN || '123456:LOCAL_TEST_TOKEN',
    BOT_USERNAME: process.env.BOT_USERNAME || 'splitbot',
    WEBHOOK_SECRET: process.env.WEBHOOK_SECRET || 'local_secret',
    ALLOW_DEMO_API: 'true',
    PRO_DEV_MODE: 'true',
    MINIAPP_URL: `http://127.0.0.1:${port}/app.html?demo=1`,
    PAY_PAGE_URL: `http://127.0.0.1:${port}/pay.html`
  });
  const app = createLocalApp({ store, seedDemo: true });
  app.server.listen(port, '127.0.0.1', () => {
    console.log(`SplitBot local server running at http://127.0.0.1:${port}`);
    console.log(`Live Mini App (API on a different origin, like Apps Script): http://127.0.0.1:${port}/app.html?api=http://localhost:${port}/exec&group=-100999&demo=1`);
  });
}

module.exports = { createLocalApp, seedGoaDemo };
