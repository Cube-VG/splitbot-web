/**
 * Thin Sheet-bound wrapper for the organiser's Google Sheet copy.
 * Delegates all logic to the SplitBotLib library so updates are a 1-tap version bump.
 */

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Split')
    .addItem('Connect bot & AI…', 'openConnectDialog')
    .addItem('Rebuild Summary tabs', 'rebuildTabs')
    .addItem('Run nightly summary & reminders now', 'dailyTrigger')
    .addItem('Check Bot Status', 'checkBotStatus')
    .addItem('Check library version', 'checkLibraryVersion')
    .addToUi();
  try { SplitBotLib.refreshTabsIfStale(SpreadsheetApp.getActiveSpreadsheet()); } catch (err) {}
}

function onEdit(e) {
  try { SplitBotLib.noteSheetEdit(e); } catch (err) {}
}

function openConnectDialog() {
  var html = HtmlService.createHtmlOutputFromFile('ConnectDialog')
    .setWidth(480)
    .setHeight(620);
  SpreadsheetApp.getUi().showModalDialog(html, 'Connect SplitBot');
}

function doPost(e) {
  return SplitBotLib.handleDoPost(e);
}

function doGet(e) {
  return SplitBotLib.handleDoGet(e);
}

function dailyTrigger() {
  return SplitBotLib.runDailyTrigger();
}

function getConnectConfig() {
  return SplitBotLib.getConnectConfig();
}

function connectBotConfig(cfg) {
  return SplitBotLib.connectBotConfig(cfg, SpreadsheetApp.getActiveSpreadsheet());
}

function rebuildTabs() {
  SplitBotLib.setupSheetTemplate(SpreadsheetApp.getActiveSpreadsheet());
  SpreadsheetApp.getActiveSpreadsheet().toast('Summary tabs rebuilt.', 'SplitBot', 3);
}

function checkBotStatus() {
  var st = SplitBotLib.getBotStatus(SpreadsheetApp.getActiveSpreadsheet());
  SpreadsheetApp.getUi().alert(SplitBotLib.formatBotStatus(st));
}

function checkLibraryVersion() {
  SpreadsheetApp.getUi().alert(SplitBotLib.formatVersionCheck(SplitBotLib.checkForUpdate()));
}
