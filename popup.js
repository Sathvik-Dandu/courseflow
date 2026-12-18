/* CourseFlow popup: the same settings and Start / Stop as the panel on the course page. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var local = chrome.storage.local;
  var KVP_DEFAULTS = { speed: 2, muted: true, autoNext: true, autoMark: true, skipQuiz: true, articleSecs: 8, collapsed: false };
  var SPEEDS = [1, 2, 4, 8, 16, 32];
  var RUN_LIMIT_MS = 6 * 3600 * 1000;
  var kvp = Object.assign({}, KVP_DEFAULTS), kvpS = null;
  var tab = null, run = 0;                       // Start / Stop belongs to the tab the popup was opened on

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function isRunning() { return run > 0 && Date.now() - run < RUN_LIMIT_MS; }
  function saveKvp(patch) { kvp = Object.assign({}, kvp, patch); local.set({ kvp_settings: kvp }); paintCourse(); }

  SPEEDS.forEach(function (n) {
    var b = el('button', null, n + '×'); b.dataset.s = n; b.title = n > 16 ? n + '×: plays at 16× and skips ahead' : n + '× speed';
    b.addEventListener('click', function () { saveKvp({ speed: n }); });
    $('seg').appendChild(b);
  });
  ['autoNext', 'autoMark', 'skipQuiz', 'muted'].forEach(function (k) {
    $(k).addEventListener('change', function (e) { var p = {}; p[k] = e.target.checked; saveKvp(p); });
  });
  $('go').addEventListener('click', function () {
    if (tab == null) return;
    run = isRunning() ? 0 : Date.now();
    var o = {}; o['kvp_run_' + tab] = run;
    o['kvp_s_' + tab] = { text: run ? 'Started…' : 'Stopped.', kind: 'info', pct: null, at: Date.now() };
    local.set(o); paintCourse();
  });

  function paintCourse() {
    var live = isRunning();
    Array.prototype.forEach.call($('seg').children, function (b) { var on = +b.dataset.s === kvp.speed; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
    $('num').textContent = ''; $('num').append(String(kvp.speed), el('small', null, '×'));
    ['autoNext', 'autoMark', 'skipQuiz', 'muted'].forEach(function (k) { $(k).checked = !!kvp[k]; });
    $('go').textContent = live ? 'Stop' : 'Start'; $('go').classList.toggle('stop', live);
    var s = kvpS && Date.now() - kvpS.at < 6000 ? kvpS : null;
    $('cstatus').textContent = !live ? (kvpS && kvpS.kind === 'warn' ? kvpS.text : 'Ready. Open a lesson and press Start.') : (s ? s.text : 'Running. Keep the course tab open.');
    $('cbar').style.width = (live && s && s.pct != null ? s.pct : 0) + '%';
  }

  chrome.storage.onChanged.addListener(function (ch, area) {
    if (area !== 'local') return;
    if (ch.kvp_settings) { kvp = Object.assign({}, KVP_DEFAULTS, ch.kvp_settings.newValue); paintCourse(); }
    if (ch['kvp_run_' + tab]) { run = ch['kvp_run_' + tab].newValue || 0; paintCourse(); }
    if (ch['kvp_s_' + tab]) { kvpS = ch['kvp_s_' + tab].newValue || null; paintCourse(); }
  });
  chrome.tabs.query({ active: true, currentWindow: true }).then(function (t) {
    tab = t && t[0] ? t[0].id : null;
    return local.get(['kvp_settings', 'kvp_run_' + tab, 'kvp_s_' + tab]);
  }).then(function (o) {
    kvp = Object.assign({}, KVP_DEFAULTS, o.kvp_settings || {}); run = o['kvp_run_' + tab] || 0; kvpS = o['kvp_s_' + tab] || null;
    paintCourse();
    setInterval(paintCourse, 1000);
  });
})();
