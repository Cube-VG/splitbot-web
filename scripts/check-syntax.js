/**
 * Verifies every gas-lib/*.js file executes cleanly inside an isolated VM
 * mimicking Google Apps Script V8 (no require, no module, single global scope).
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const gasLibDir = path.join(__dirname, '..', 'gas-lib');
const files = fs.readdirSync(gasLibDir)
  .filter((f) => f.endsWith('.js'))
  .sort();

const sandbox = {
  console,
  Date,
  Math,
  JSON,
  Object,
  Array,
  String,
  Number,
  Boolean,
  RegExp,
  Error,
  encodeURIComponent,
  decodeURIComponent,
  escape,
  unescape,
  parseFloat,
  parseInt,
  isFinite
};

vm.createContext(sandbox);

for (const file of files) {
  const code = fs.readFileSync(path.join(gasLibDir, file), 'utf8');
  vm.runInContext(code, sandbox, { filename: file });
}

const requiredGlobals = [
  'Money', 'Ledger', 'Simplify', 'Parser', 'ImportExport',
  'Hmac', 'AI', 'Storage', 'Telegram', 'Bot', 'Api',
  'handleDoPost', 'handleDoGet', 'runDailyTrigger', 'connectBotConfig'
];

for (const name of requiredGlobals) {
  if (typeof sandbox[name] === 'undefined') {
    throw new Error('Missing expected Apps Script global: ' + name);
  }
}

// Verify gas-sheet/Code.js parses cleanly.
const sheetCode = fs.readFileSync(path.join(__dirname, '..', 'gas-sheet', 'Code.js'), 'utf8');
vm.runInContext(sheetCode, sandbox, { filename: 'gas-sheet/Code.js' });

// Verify built single-file bundles (dist/SplitBotLib.gs and dist/SplitBot.gs) execute cleanly in isolation.
const distDir = path.join(__dirname, '..', 'dist');
for (const bundleName of ['SplitBotLib.gs', 'SplitBot.gs']) {
  const bundlePath = path.join(distDir, bundleName);
  if (!fs.existsSync(bundlePath)) {
    throw new Error('Missing built bundle (run npm run build:gas): ' + bundlePath);
  }
  const bundleCode = fs.readFileSync(bundlePath, 'utf8');
  const bSandbox = vm.createContext(Object.assign({}, sandbox));
  vm.runInContext(bundleCode, bSandbox, { filename: bundleName });
  for (const name of requiredGlobals) {
    if (typeof bSandbox[name] === 'undefined') {
      throw new Error(bundleName + ' missing expected global: ' + name);
    }
  }
}

// Smoke-test all-in-one dist/SplitBot.gs Sheet entrypoints (doGet ping + openConnectDialog inline HTML fallback).
const allInOnePath = path.join(distDir, 'SplitBot.gs');
const shownDialogs = [];
const allInOneSandbox = vm.createContext(Object.assign({}, sandbox, {
  ContentService: {
    MimeType: { JSON: 'JSON' },
    createTextOutput: (txt) => ({
      _txt: txt,
      setMimeType: () => txt
    })
  },
  HtmlService: {
    createHtmlOutputFromFile: () => { throw new Error('File not found'); },
    createHtmlOutput: (html) => ({
      _html: html,
      setWidth: function () { return this; },
      setHeight: function () { return this; }
    })
  },
  SpreadsheetApp: {
    getUi: () => ({
      showModalDialog: (out, title) => shownDialogs.push({ html: out._html, title })
    })
  }
}));
vm.runInContext(fs.readFileSync(allInOnePath, 'utf8'), allInOneSandbox, { filename: 'SplitBot.gs' });
const allInOneCode = fs.readFileSync(allInOnePath, 'utf8');
const stampedVersion = (allInOneCode.match(/var LIB_VERSION = '([^']+)'/) || [])[1];
const pingOut = JSON.parse(allInOneSandbox.doGet({ parameter: { ping: '1' } }));
if (!pingOut.ok || !stampedVersion || pingOut.version !== stampedVersion) {
  throw new Error('SplitBot.gs doGet ping failed: ' + JSON.stringify(pingOut));
}
allInOneSandbox.openConnectDialog();
if (!shownDialogs.length || !shownDialogs[0].html.includes('Connect SplitBot to Telegram')) {
  throw new Error('SplitBot.gs openConnectDialog inline HTML fallback failed');
}
if (!allInOneSandbox.isDevWebAppUrl('https://script.google.com/macros/s/abc/dev')) {
  throw new Error('SplitBot.gs isDevWebAppUrl failed to flag /dev URL');
}
if (allInOneSandbox.isDevWebAppUrl('https://script.google.com/macros/s/abc/exec')) {
  throw new Error('SplitBot.gs isDevWebAppUrl falsely flagged /exec URL');
}

console.log('GAS V8 sandbox check passed:', files.length, 'library files + gas-sheet/Code.js + SplitBotLib.gs + SplitBot.gs');
