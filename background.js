/* CourseFlow background worker. It makes no network requests. It
   1. tells each page which tab it is in, so every tab has its own Start / Stop,
   2. sends running tabs a tick every second: Chrome slows a hidden page's own timers to as little as one a minute,
      but not messages, so lessons keep moving while you are on another tab or app,
   3. asks Chrome not to unload a running tab to save memory. */
'use strict';

var ports = new Map();               // port -> tab id
var clock = null;

function keepLoaded(tabId, on) { chrome.tabs.update(tabId, { autoDiscardable: !on }).catch(function () { /* tab closed */ }); }
function has(tabId) { return Array.from(ports.values()).indexOf(tabId) >= 0; }

chrome.runtime.onMessage.addListener(function (msg, sender, reply) {
  if (msg && msg.type === 'cf:tab') reply(sender.tab ? sender.tab.id : null);
});

chrome.runtime.onConnect.addListener(function (port) {
  var tabId = port.sender && port.sender.tab && port.sender.tab.id;
  if (port.name !== 'cf:clock' || tabId == null) return;
  if (!has(tabId)) keepLoaded(tabId, true);
  ports.set(port, tabId);
  if (!clock) clock = setInterval(function () {
    ports.forEach(function (id, p) { try { p.postMessage(1); } catch (e) { ports.delete(p); } });
  }, 1000);
  port.onDisconnect.addListener(function () {
    void chrome.runtime.lastError;
    ports.delete(port);
    if (!has(tabId)) keepLoaded(tabId, false);
    if (!ports.size) { clearInterval(clock); clock = null; }
  });
});

function tabKeys(id) { return ['kvp_run_' + id, 'kvp_v_' + id, 'kvp_s_' + id]; }
chrome.tabs.onRemoved.addListener(function (id) { chrome.storage.local.remove(tabKeys(id)); });
// tab ids start over with the browser: forget the old ones
chrome.runtime.onStartup.addListener(async function () {
  var all = await chrome.storage.local.get(null);
  await chrome.storage.local.remove(Object.keys(all).filter(function (k) { return /^kvp_(run|v|s)(_|$)/.test(k); }));
});
