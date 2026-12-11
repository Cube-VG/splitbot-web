/* SplitBot service worker.
 *
 * 1. Keeps a copy of the app (page, script, styles, icons) so it opens with no internet and
 *    never waits on a slow connection. A new release is fetched in the background (checked
 *    with version.json) and used from the next open.
 * 2. On Android, sends changes that waited for the internet even while the app is closed
 *    (Background Sync). The app's own list stays the record: the server remembers each
 *    change's id, so whichever side sends it, it is saved once.
 */
'use strict';

const SHELL = ['app.html', 'app.js', 'app.css', 'fonts/inter-latin.woff2', 'fonts/inter-latin-ext.woff2', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png',
  'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png', 'icons/favicon-32.png'];
const PREFIX = 'splitbot-shell-';
const BASE = new URL('./', self.location).href;
const SHELL_URLS = SHELL.map((p) => new URL(p, BASE).href);
const PAGE_URL = new URL('app.html', BASE).href;

// ---- App copy

let active = null;
async function activeName() {
  if (active !== null) return active;
  const r = await (await caches.open('splitbot-meta')).match('active');
  active = r ? await r.text() : '';
  return active;
}
async function setActive(name) {
  await (await caches.open('splitbot-meta')).put('active', new Response(name));
  active = name;
  for (const n of await caches.keys()) {
    if (n.startsWith(PREFIX) && n !== name) await caches.delete(n);
  }
}

// Downloads the whole release into a fresh cache and switches to it only once every file is
// in, so the page and its script always come from the same release.
let checking = null;
let lastCheck = 0;
function update() {
  if (checking) return checking;
  if (Date.now() - lastCheck < 60000) return Promise.resolve();
  lastCheck = Date.now();
  checking = (async () => {
    const vr = await fetch(new URL('version.json?t=' + Date.now(), BASE).href, { cache: 'no-store' });
    if (!vr.ok) return;
    const info = await vr.json();
    const v = String(info.app || info.version || '');
    if (!v) return;
    const name = PREFIX + v;
    if (name === await activeName()) return;
    const cache = await caches.open(name);
    await Promise.all(SHELL_URLS.map(async (u) => {
      const res = await fetch(u + '?v=' + encodeURIComponent(v), { cache: 'no-store' });
      if (!res.ok) throw new Error(u + ' ' + res.status);
      // A fresh Response: Safari won't show a page that came through a redirect.
      await cache.put(u, new Response(await res.blob(), { status: 200, headers: res.headers }));
    }));
    await setActive(name);
  })().catch(() => { /* keeps the copy it has */ }).finally(() => { checking = null; });
  return checking;
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(update());
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const clean = url.origin + url.pathname;
  const isPage = req.mode === 'navigate' && clean === PAGE_URL;
  if (!isPage && (req.mode === 'navigate' || !SHELL_URLS.includes(clean))) return;
  if (isPage) event.waitUntil(update());
  event.respondWith((async () => {
    const name = await activeName();
    const hit = name ? await (await caches.open(name)).match(clean) : null;
    return hit || fetch(req);
  })());
});

// ---- Background sending (Android)

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('splitbot', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('outbox');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function readAll() {
  const db = await openDb();
  return new Promise((resolve) => {
    const out = [];
    const tx = db.transaction('outbox', 'readonly');
    const cur = tx.objectStore('outbox').openCursor();
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) return;
      out.push([c.key, c.value]);
      c.continue();
    };
    tx.oncomplete = tx.onerror = tx.onabort = () => { db.close(); resolve(out); };
  });
}
async function writeOne(key, rec) {
  const db = await openDb();
  return new Promise((resolve) => {
    const tx = db.transaction('outbox', 'readwrite');
    if (rec.ops.length) tx.objectStore('outbox').put(rec, key);
    else tx.objectStore('outbox').delete(key);
    tx.oncomplete = tx.onerror = tx.onabort = () => { db.close(); resolve(); };
  });
}

async function sendWaiting() {
  // The open app sends them itself (and shows it), so nothing goes twice at once.
  const wins = await self.clients.matchAll({ type: 'window' });
  const shown = wins.filter((c) => c.visibilityState === 'visible');
  if (shown.length) {
    shown.forEach((c) => c.postMessage({ type: 'splitbot-sync' }));
    return;
  }
  let again = false;
  for (const [key, rec] of await readAll()) {
    if (!rec || !/^https:\/\//.test(rec.api || '') || !Array.isArray(rec.ops)) continue;
    const left = rec.ops.slice();
    while (left.length) {
      const op = left[0];
      const body = Object.assign({}, op.payload, { action: op.action, op_id: op.id, group: rec.group, demo: rec.demo || '0' });
      if (rec.initData) body.initData = rec.initData;
      if (rec.key) body.key = rec.key;
      let status;
      try {
        const res = await fetch(rec.api + (rec.api.includes('?') ? '&' : '?') + 'api=1', {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(body)
        });
        const data = await res.json();
        status = data && data.ok === false ? Number(data._status) || 500 : 200;
      } catch (err) {
        status = 0;
      }
      if (status === 200) {
        left.shift();
        continue;
      }
      // No answer, a server hiccup or an old sign-in: the browser tries again later. A refused
      // change waits for the app, which shows why.
      if (status === 0 || status === 401 || status === 429 || status >= 500) again = true;
      break;
    }
    await writeOne(key, Object.assign({}, rec, { ops: left }));
  }
  if (again) throw new Error('retry later');
}

self.addEventListener('sync', (event) => {
  if (event.tag === 'splitbot-outbox') event.waitUntil(sendWaiting());
});
