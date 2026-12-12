/* CourseFlow popup: the same settings and Start / Stop as the panel on the course page. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var local = chrome.storage.local;
  var KVP_DEFAULTS = { running: false, startedAt: 0, speed: 2, muted: true, autoNext: true, autoMark: true, skipQuiz: true, articleSecs: 8, collapsed: false };
  var SPEEDS = [1, 2, 4, 8, 16, 32];
  var RUN_LIMIT_MS = 6 * 3600 * 1000;
  var kvp = Object.assign({}, KVP_DEFAULTS), kvpS = null;

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function isRunning() { return !!kvp.running && Date.now() - (kvp.startedAt || 0) < RUN_LIMIT_MS; }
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
    if (isRunning()) { saveKvp({ running: false }); local.set({ kvp_s: { text: 'Stopped.', kind: 'info', pct: null, at: Date.now() } }); }
    else { saveKvp({ running: true, startedAt: Date.now() }); local.set({ kvp_s: { text: 'Started…', kind: 'info', pct: null, at: Date.now() } }); }
  });

  function paintCourse() {
    var run = isRunning();
    Array.prototype.forEach.call($('seg').children, function (b) { var on = +b.dataset.s === kvp.speed; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
    $('num').textContent = ''; $('num').append(String(kvp.speed), el('small', null, '×'));
    ['autoNext', 'autoMark', 'skipQuiz', 'muted'].forEach(function (k) { $(k).checked = !!kvp[k]; });
    $('go').textContent = run ? 'Stop' : 'Start'; $('go').classList.toggle('stop', run);
    var s = kvpS && Date.now() - kvpS.at < 6000 ? kvpS : null;
    $('cstatus').textContent = !run ? (kvpS && kvpS.kind === 'warn' ? kvpS.text : 'Ready. Open a lesson and press Start.') : (s ? s.text : 'Running. Keep the course tab open.');
    $('cbar').style.width = (run && s && s.pct != null ? s.pct : 0) + '%';
  }

  chrome.storage.onChanged.addListener(function (ch, area) {
    if (area !== 'local') return;
    if (ch.kvp_settings) { kvp = Object.assign({}, KVP_DEFAULTS, ch.kvp_settings.newValue); paintCourse(); }
    if (ch.kvp_s) { kvpS = ch.kvp_s.newValue; paintCourse(); }
  });
  local.get(['kvp_settings', 'kvp_s']).then(function (o) {
    kvp = Object.assign({}, KVP_DEFAULTS, o.kvp_settings || {}); kvpS = o.kvp_s || null;
    paintCourse();
    setInterval(paintCourse, 1000);
  });
})();
