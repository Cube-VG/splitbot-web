/**
 * Storage abstraction for Events ledger, Properties, Cache, and HTTP requests.
 * Supports Google Apps Script (SpreadsheetApp/PropertiesService/CacheService/UrlFetchApp),
 * Node in-memory store (unit tests), and Node JSON file store (local live demo server).
 */
if (typeof Ledger === 'undefined' && typeof require === 'function') {
  var Ledger = require('./02_Ledger.js');
}
if (typeof Money === 'undefined' && typeof require === 'function') {
  var Money = require('./01_Money.js');
}

var Storage = (function () {
  var EVENTS_HEADERS = ['event_id', 'ts', 'group_id', 'type', 'actor_id', 'ref_event_id', 'payload_json'];

  function makeId(prefix) {
    return (prefix || 'ev') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function createMemoryStore(initialProps, initialEvents) {
    var propsMap = Object.assign({}, initialProps || {});
    var events = (initialEvents || []).slice();
    var cacheMap = {};

    return {
      props: {
        get: function (k) { return propsMap[k] !== undefined ? String(propsMap[k]) : ''; },
        set: function (k, v) { propsMap[k] = String(v); },
        remove: function (k) { delete propsMap[k]; },
        getAll: function () { return Object.assign({}, propsMap); }
      },
      cache: {
        get: function (k) {
          var item = cacheMap[k];
          if (!item) return null;
          if (item.exp && Date.now() > item.exp) { delete cacheMap[k]; return null; }
          return item.val;
        },
        put: function (k, v, ttlSec) {
          cacheMap[k] = { val: String(v), exp: ttlSec ? Date.now() + ttlSec * 1000 : 0 };
        },
        remove: function (k) { delete cacheMap[k]; }
      },
      appendEvent: function (ev) {
        if (ev.unique && ev.event_id && events.some(function (e) { return e.event_id === ev.event_id; })) {
          return { event_id: ev.event_id, duplicate: true };
        }
        var record = {
          event_id: ev.event_id || makeId('ev'),
          ts: ev.ts || Date.now(),
          group_id: String(ev.group_id),
          type: ev.type,
          actor_id: String(ev.actor_id || ''),
          ref_event_id: ev.ref_event_id ? String(ev.ref_event_id) : '',
          payload: ev.payload || {}
        };
        events.push(record);
        return record;
      },
      listEvents: function (groupId) {
        if (!groupId) return events.slice();
        var gid = String(groupId);
        return events.filter(function (e) { return String(e.group_id) === gid; });
      },
      listGroupIds: function () {
        var seen = {};
        events.forEach(function (e) { if (e.group_id) seen[String(e.group_id)] = true; });
        return Object.keys(seen);
      },
      renameGroup: function (fromId, toId) {
        events.forEach(function (e) { if (String(e.group_id) === String(fromId)) e.group_id = String(toId); });
      },
      version: function () {
        return events.length + ':' + (events.length ? events[events.length - 1].event_id : '');
      },
      rebuildTabs: function () {}
    };
  }

  function createJsonFileStore(filePath, initialProps) {
    var fs = require('fs');
    var path = require('path');
    var mem = null;

    function load() {
      var data = { props: Object.assign({}, initialProps || {}), events: [] };
      if (fs.existsSync(filePath)) {
        try {
          var parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          data.props = Object.assign({}, initialProps || {}, parsed.props || {});
          data.events = Array.isArray(parsed.events) ? parsed.events : [];
        } catch (err) {
          // Keep clean fallback if file was half-written.
        }
      }
      mem = createMemoryStore(data.props, data.events);
    }

    function save() {
      var dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify({
        props: mem.props.getAll(),
        events: mem.listEvents()
      }, null, 2));
    }

    load();
    return {
      props: {
        get: function (k) { return mem.props.get(k); },
        set: function (k, v) { mem.props.set(k, v); save(); },
        remove: function (k) { mem.props.remove(k); save(); },
        getAll: function () { return mem.props.getAll(); }
      },
      cache: mem.cache,
      appendEvent: function (ev) {
        var rec = mem.appendEvent(ev);
        save();
        return rec;
      },
      listEvents: function (groupId) { return mem.listEvents(groupId); },
      listGroupIds: function () { return mem.listGroupIds(); },
      renameGroup: function (fromId, toId) { mem.renameGroup(fromId, toId); save(); },
      rebuildTabs: function () {}
    };
  }

  function ensureSheet(ss, name, headers) {
    var sheet = ss.getSheetByName(name);
    if (!sheet) {
      sheet = ss.insertSheet(name);
      if (headers && headers.length) {
        sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
        sheet.setFrozenRows(1);
      }
    } else if (headers && sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
      sheet.setFrozenRows(1);
    }
    return sheet;
  }

  function createGasStore(spreadsheet) {
    var ss = spreadsheet || SpreadsheetApp.getActiveSpreadsheet();
    var scriptProps = PropertiesService.getScriptProperties();
    var scriptCache = CacheService.getScriptCache();
    var cachedEvents = null;
    // Each Google call costs time, so one run reads all settings at once, on first use.
    var propsMemo = null;
    function allProps() {
      if (!propsMemo) propsMemo = scriptProps.getProperties() || {};
      return propsMemo;
    }
    // Row count and last event id of the Events rows this run has read (or written).
    var seenRows = 0;
    var seenLastId = '';

    var eventsSheet = null;
    function getEventsSheet() {
      if (!eventsSheet) eventsSheet = ensureSheet(ss, 'Events', EVENTS_HEADERS);
      return eventsSheet;
    }

    function loadAllEvents() {
      if (cachedEvents) return cachedEvents;
      var sheet = getEventsSheet();
      var lastRow = sheet.getLastRow();
      if (lastRow <= 1) {
        cachedEvents = [];
        return cachedEvents;
      }
      var values = sheet.getRange(2, 1, lastRow - 1, EVENTS_HEADERS.length).getValues();
      seenRows = lastRow;
      seenLastId = String(values[values.length - 1][0] || '');
      cachedEvents = values.map(function (row) {
        var payload = {};
        try { payload = row[6] ? JSON.parse(row[6]) : {}; } catch (err) { payload = {}; }
        return {
          event_id: String(row[0] || ''),
          ts: Number(row[1]) || 0,
          group_id: String(row[2] || ''),
          type: String(row[3] || ''),
          actor_id: String(row[4] || ''),
          ref_event_id: String(row[5] || ''),
          payload: payload
        };
      }).filter(function (e) { return e.event_id && e.type; });
      return cachedEvents;
    }

    // Looks in the sheet itself, not this run's copy: another run may have just written it.
    function hasEventRow(eventId) {
      var sheet = getEventsSheet();
      var lastRow = sheet.getLastRow();
      if (lastRow <= 1) return false;
      return Boolean(sheet.getRange(2, 1, lastRow - 1, 1).createTextFinder(String(eventId)).matchEntireCell(true).findNext());
    }

    function rebuildTabs() {
      var events = loadAllEvents();
      var groupIds = {};
      for (var i = 0; i < events.length; i++) {
        if (events[i].group_id) groupIds[events[i].group_id] = true;
      }

      var expRows = [];
      var balRows = [];
      Object.keys(groupIds).forEach(function (gid) {
        var st = Ledger.reduceGroup(events, gid);
        var title = st.settings.title || gid;
        var cur = st.settings.base_currency || 'INR';
        var exps = Ledger.activeExpenses(st);
        for (var e = 0; e < exps.length; e++) {
          var ex = exps[e];
          var payer = ex.from_kitty ? 'Shared Kitty' : (st.members[ex.payer_id] ? st.members[ex.payer_id].name : ex.payer_id);
          expRows.push([
            new Date(ex.ts || Date.now()).toISOString().slice(0, 10),
            title,
            ex.desc,
            ex.category,
            ex.amount_paise / 100,
            cur,
            payer,
            Object.keys(ex.shares).map(function (id) { return st.members[id] ? st.members[id].name : id; }).join(', '),
            ex.source
          ]);
        }
        var t = Ledger.totals(st);
        st.memberOrder.forEach(function (mid) {
          var m = st.members[mid];
          var r = t[mid];
          balRows.push([
            title,
            m.name,
            r.paid / 100,
            r.share / 100,
            r.sent / 100,
            r.received / 100,
            r.net / 100,
            m.upi_id || ''
          ]);
        });
      });

      var expSheet = ensureSheet(ss, 'Expenses', ['Date', 'Group', 'Description', 'Category', 'Amount', 'Currency', 'Paid By', 'Split Among', 'Source']);
      if (expSheet.getLastRow() > 1) expSheet.getRange(2, 1, expSheet.getLastRow() - 1, 9).clearContent();
      if (expRows.length) expSheet.getRange(2, 1, expRows.length, 9).setValues(expRows);

      var balSheet = ensureSheet(ss, 'Balances', ['Group', 'Member', 'Paid', 'Share', 'Sent', 'Received', 'Net Balance', 'UPI ID']);
      if (balSheet.getLastRow() > 1) balSheet.getRange(2, 1, balSheet.getLastRow() - 1, 8).clearContent();
      if (balRows.length) balSheet.getRange(2, 1, balRows.length, 8).setValues(balRows);
      scriptProps.deleteProperty('TABS_DIRTY');
    }

    return {
      props: {
        get: function (k) { var v = allProps()[k]; return v === undefined || v === null ? '' : String(v); },
        set: function (k, v) { scriptProps.setProperty(k, String(v)); if (propsMemo) propsMemo[k] = String(v); },
        remove: function (k) { scriptProps.deleteProperty(k); if (propsMemo) delete propsMemo[k]; },
        getAll: function () { return Object.assign({}, allProps()); }
      },
      cache: {
        get: function (k) { return scriptCache.get(k); },
        put: function (k, v, ttlSec) { scriptCache.put(k, String(v), Math.min(ttlSec || 600, 21600)); },
        remove: function (k) { scriptCache.remove(k); }
      },
      appendEvent: function (ev) {
        var lock = LockService.getScriptLock();
        lock.waitLock(10000);
        try {
          // A retried save (same client id) must never become a second row.
          if (ev.unique && ev.event_id && hasEventRow(ev.event_id)) return { event_id: ev.event_id, duplicate: true };
          var record = {
            event_id: ev.event_id || makeId('ev'),
            ts: ev.ts || Date.now(),
            group_id: String(ev.group_id),
            type: ev.type,
            actor_id: String(ev.actor_id || ''),
            ref_event_id: ev.ref_event_id ? String(ev.ref_event_id) : '',
            payload: ev.payload || {}
          };
          var sheet = getEventsSheet();
          sheet.appendRow([
            record.event_id,
            record.ts,
            record.group_id,
            record.type,
            record.actor_id,
            record.ref_event_id,
            JSON.stringify(record.payload)
          ]);
          if (cachedEvents) {
            cachedEvents.push(record);
            seenRows += 1;
            seenLastId = record.event_id;
          }
          return record;
        } finally {
          lock.releaseLock();
        }
      },
      listEvents: function (groupId) {
        var all = loadAllEvents();
        if (!groupId) return all.slice();
        var gid = String(groupId);
        return all.filter(function (e) { return e.group_id === gid; });
      },
      listGroupIds: function () {
        var all = loadAllEvents();
        var seen = {};
        for (var i = 0; i < all.length; i++) {
          if (all[i].group_id) seen[all[i].group_id] = true;
        }
        return Object.keys(seen);
      },
      // Telegram gives a group a new id when it becomes a supergroup; move its rows along.
      renameGroup: function (fromId, toId) {
        var lock = LockService.getScriptLock();
        lock.waitLock(10000);
        try {
          var sheet = getEventsSheet();
          var lastRow = sheet.getLastRow();
          if (lastRow <= 1) return;
          var col = sheet.getRange(2, 3, lastRow - 1, 1);
          var ids = col.getValues();
          var changed = false;
          for (var r = 0; r < ids.length; r++) {
            if (String(ids[r][0]) === String(fromId)) { ids[r][0] = String(toId); changed = true; }
          }
          if (changed) col.setValues(ids);
          cachedEvents = null;
        } finally {
          lock.releaseLock();
        }
      },
      // Changes whenever a row is added, or someone edits the Events tab by hand. It describes the
      // rows this run read, so a version is never newer than the answer sent with it.
      version: function () {
        if (!cachedEvents) {
          var sheet = getEventsSheet();
          seenRows = sheet.getLastRow();
          seenLastId = seenRows > 1 ? String(sheet.getRange(seenRows, 1).getValue() || '') : '';
        }
        return seenRows + ':' + seenLastId + ':' + (allProps().EVENTS_EDITED || '');
      },
      rebuildTabs: rebuildTabs
    };
  }

  function createGasHttp() {
    return {
      getJson: function (url, headers) {
        var resp = UrlFetchApp.fetch(url, { headers: headers || {}, muteHttpExceptions: true });
        return JSON.parse(resp.getContentText());
      },
      // Form upload; a field given as { base64, mimeType, name } is sent as a file.
      postMultipart: function (url, headers, fields) {
        var payload = {};
        Object.keys(fields || {}).forEach(function (k) {
          var v = fields[k];
          payload[k] = v && v.base64 !== undefined
            ? Utilities.newBlob(Utilities.base64Decode(v.base64), v.mimeType || 'application/octet-stream', v.name || k)
            : String(v);
        });
        var resp = UrlFetchApp.fetch(url, { method: 'post', headers: headers || {}, payload: payload, muteHttpExceptions: true });
        var text = resp.getContentText();
        try {
          return text ? JSON.parse(text) : {};
        } catch (err) {
          return { ok: false, description: 'HTTP ' + resp.getResponseCode() + ': ' + text.slice(0, 120) };
        }
      },
      getBase64: function (url) {
        var resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
        var bytes = resp.getContent();
        return Utilities.base64Encode(bytes);
      },
      postJson: function (url, headers, bodyObj) {
        var resp = UrlFetchApp.fetch(url, {
          method: 'post',
          contentType: 'application/json',
          headers: headers || {},
          payload: JSON.stringify(bodyObj || {}),
          muteHttpExceptions: true
        });
        var text = resp.getContentText();
        try {
          return text ? JSON.parse(text) : {};
        } catch (err) {
          return { ok: false, description: 'HTTP ' + resp.getResponseCode() + ': ' + text.slice(0, 120) };
        }
      },
      // The status Telegram itself would get from this URL (no redirect following).
      postStatus: function (url, body) {
        var resp = UrlFetchApp.fetch(url, {
          method: 'post',
          contentType: 'application/json',
          payload: body || '{}',
          followRedirects: false,
          muteHttpExceptions: true
        });
        return resp.getResponseCode();
      }
    };
  }

  return {
    EVENTS_HEADERS: EVENTS_HEADERS,
    makeId: makeId,
    createMemoryStore: createMemoryStore,
    createJsonFileStore: createJsonFileStore,
    createGasStore: createGasStore,
    createGasHttp: createGasHttp
  };
})();

if (typeof module !== 'undefined') module.exports = Storage;
