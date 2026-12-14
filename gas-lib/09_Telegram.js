/**
 * Telegram Bot API wrapper and Telegram Mini App initData HMAC-SHA256 verifier.
 */
if (typeof Hmac === 'undefined' && typeof require === 'function') {
  var Hmac = require('./06_Hmac.js');
}

var Telegram = (function () {
  function apiCall(token, method, payload, http) {
    if (!token || !http || typeof http.postJson !== 'function') return { ok: false, error: 'Missing token or http' };
    var url = 'https://api.telegram.org/bot' + token + '/' + method;
    return http.postJson(url, { 'Content-Type': 'application/json' }, payload || {});
  }

  // A rejected keyboard must not cost the user the whole reply, so resend as plain text.
  function sendMessage(token, chatId, text, extra, http) {
    var body = Object.assign({ chat_id: chatId, text: text }, extra || {});
    var res = apiCall(token, 'sendMessage', body, http);
    if (res && res.ok === false && body.reply_markup) {
      res = apiCall(token, 'sendMessage', { chat_id: chatId, text: text }, http);
    }
    return res;
  }

  function editMessageText(token, chatId, messageId, text, extra, http) {
    var body = Object.assign({ chat_id: chatId, message_id: messageId, text: text }, extra || {});
    return apiCall(token, 'editMessageText', body, http);
  }

  function answerCallback(token, callbackQueryId, text, showAlert, http) {
    return apiCall(token, 'answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      text: text || '',
      show_alert: Boolean(showAlert)
    }, http);
  }

  function getChatMember(token, chatId, userId, http) {
    return apiCall(token, 'getChatMember', { chat_id: chatId, user_id: userId }, http);
  }

  function getChat(token, chatId, http) {
    return apiCall(token, 'getChat', { chat_id: chatId }, http);
  }

  function createChatInviteLink(token, chatId, name, http) {
    return apiCall(token, 'createChatInviteLink', { chat_id: chatId, name: name }, http);
  }

  // Changes nothing (same name), but fails once Telegram has turned the link off: a cheap check.
  function editChatInviteLink(token, chatId, link, name, http) {
    return apiCall(token, 'editChatInviteLink', { chat_id: chatId, invite_link: link, name: name }, http);
  }

  function leaveChat(token, chatId, http) {
    return apiCall(token, 'leaveChat', { chat_id: chatId }, http);
  }

  function downloadFileBase64(token, fileId, http) {
    var info = apiCall(token, 'getFile', { file_id: fileId }, http);
    if (!info || !info.ok || !info.result || !info.result.file_path) {
      return { ok: false, error: 'Failed to locate Telegram file' };
    }
    var fileUrl = 'https://api.telegram.org/file/bot' + token + '/' + info.result.file_path;
    var b64 = http.getBase64(fileUrl);
    return { ok: true, file_path: info.result.file_path, base64: b64 };
  }

  function parseQueryPairs(qs) {
    var pairs = String(qs || '').split('&').filter(Boolean);
    var map = {};
    for (var i = 0; i < pairs.length; i++) {
      var eq = pairs[i].indexOf('=');
      if (eq === -1) continue;
      var k = decodeURIComponent(pairs[i].slice(0, eq));
      var v = decodeURIComponent(pairs[i].slice(eq + 1).replace(/\+/g, ' '));
      map[k] = v;
    }
    return map;
  }

  function verifyInitData(initData, botToken, maxAgeSeconds) {
    if (!initData || !botToken) return { ok: false, reason: 'Missing initData or token' };
    var params = parseQueryPairs(initData);
    var hash = params.hash;
    if (!hash) return { ok: false, reason: 'Missing hash' };

    var keys = Object.keys(params).filter(function (k) { return k !== 'hash'; }).sort();
    var checkStr = keys.map(function (k) { return k + '=' + params[k]; }).join('\n');

    var secretKey = Hmac.hmacSha256Bytes(Hmac.utf8Bytes('WebAppData'), Hmac.utf8Bytes(botToken));
    var expectedHash = Hmac.bytesToHex(Hmac.hmacSha256Bytes(secretKey, Hmac.utf8Bytes(checkStr)));

    if (expectedHash.toLowerCase() !== String(hash).toLowerCase()) {
      return { ok: false, reason: 'Invalid HMAC signature' };
    }

    if (maxAgeSeconds && params.auth_date) {
      var age = Math.floor(Date.now() / 1000) - Number(params.auth_date);
      if (age > maxAgeSeconds) return { ok: false, reason: 'Expired initData' };
    }

    var user = null;
    if (params.user) {
      try { user = JSON.parse(params.user); } catch (err) { user = null; }
    }
    return { ok: true, user: user, start_param: params.start_param || '', auth_date: Number(params.auth_date) || 0 };
  }

  function signInitData(paramsObj, botToken) {
    var keys = Object.keys(paramsObj).filter(function (k) { return k !== 'hash'; }).sort();
    var checkStr = keys.map(function (k) { return k + '=' + paramsObj[k]; }).join('\n');
    var secretKey = Hmac.hmacSha256Bytes(Hmac.utf8Bytes('WebAppData'), Hmac.utf8Bytes(botToken));
    var hash = Hmac.bytesToHex(Hmac.hmacSha256Bytes(secretKey, Hmac.utf8Bytes(checkStr)));
    var all = keys.map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(paramsObj[k]);
    });
    all.push('hash=' + hash);
    return all.join('&');
  }

  return {
    apiCall: apiCall,
    sendMessage: sendMessage,
    editMessageText: editMessageText,
    answerCallback: answerCallback,
    getChatMember: getChatMember,
    leaveChat: leaveChat,
    getChat: getChat,
    createChatInviteLink: createChatInviteLink,
    editChatInviteLink: editChatInviteLink,
    downloadFileBase64: downloadFileBase64,
    verifyInitData: verifyInitData,
    signInitData: signInitData
  };
})();

if (typeof module !== 'undefined') module.exports = Telegram;
