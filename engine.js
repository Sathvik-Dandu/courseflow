/**
 * CourseFlow - lesson engine + control panel.
 *
 * Runs in every frame of the course site (the video, the Mark-as-read control and the NEXT button may live in
 * different frames). Frames talk to each other only through chrome.storage:
 *   kvp_settings    {speed, muted, autoNext, autoMark, skipQuiz, collapsed}   shared by all tabs
 *   kvp_run_<tab>   time Start was pressed, or 0                               each tab runs and stops on its own
 *   kvp_v_<tab>     {state: 'playing' | 'ended' | 'assessment', at, pct, key}   written by the frame that holds the lesson
 *   kvp_s_<tab>     {text, kind, pct, at}                                      what the panel shows
 * The panel itself is drawn only in the top frame.
 */
(function () {
  'use strict';
  if (window.__kvpEngine) return;
  window.__kvpEngine = true;

  var IS_TOP = window === window.top;
  var IS_UDEMY = /(^|\.)udemy\.com$/i.test(location.hostname);
  var DEFAULTS = { speed: 2, muted: true, autoNext: true, autoMark: true, skipQuiz: true, articleSecs: 8, collapsed: false };
  var SWITCHES = ['autoNext', 'autoMark', 'skipQuiz', 'muted'];
  var SPEEDS = [1, 2, 4, 8, 16, 32];
  var MAX_RATE = 16;                            // Chrome refuses playbackRate above 16; faster speeds also skip ahead
  var RUN_LIMIT_MS = 6 * 3600 * 1000;           // a forgotten "running" switch expires after 6 hours
  var TICK_MS = 500;
  var VIDEO_EVENTS = ['pause', 'ended', 'ratechange', 'loadedmetadata', 'emptied'];

  var S = Object.assign({}, DEFAULTS);
  var busV = null;                              // latest video state from any frame
  var busS = null;                              // latest status line
  var st = { video: null, lastNav: 0, lastMark: 0, markTries: 0, doneKey: '', noMarkAt: 0, lastV: '', lastVAt: 0, lastStatus: '', blockedPlay: false, path: '', since: 0, noNext: 0, skipKey: '', skipTries: 0, stuckAt: 0 };
  var storage = (window.chrome && chrome.storage && chrome.storage.local) || null;
  var onPanel = function () {};

  /* ---------------- storage helpers ---------------- */

  function save(patch) {
    S = Object.assign(S, patch);
    if (storage) { try { storage.set({ kvp_settings: S }); } catch (e) { /* extension reloaded */ } }
  }
  var TAB = 'x', run = 0;                        // this tab's id and when Start was pressed (0 = stopped)
  function setRun(on) {
    run = on ? Date.now() : 0;
    if (storage) { var o = {}; o['kvp_run_' + TAB] = run; try { storage.set(o); } catch (e) { /* extension reloaded */ } }
    sync();
  }

  /** Follows Start / Stop: a steady clock from the background worker while running, and a mark on the page that
      tells keep-playing.js to hold the speed against the player's own changes. */
  var clock = null;
  function sync() {
    var on = isRunning(), html = document.documentElement;
    if (html && html.hasAttribute('data-cf-run') !== on) { if (on) html.setAttribute('data-cf-run', ''); else html.removeAttribute('data-cf-run'); }
    if (on && !clock) {
      try {
        clock = chrome.runtime.connect({ name: 'cf:clock' });
        clock.onMessage.addListener(function () { soonTick(); });
        clock.onDisconnect.addListener(function () { void chrome.runtime.lastError; clock = null; });
      } catch (e) { clock = null; }
    } else if (!on && clock) { try { clock.disconnect(); } catch (e) { /* ignore */ } clock = null; }
  }

  var lastPut = {};
  function put(key, value) {
    if (!storage) return;
    var sig = value && value.state ? value.state : '';
    var now = Date.now();
    if (key === 'kvp_v' && lastPut[key] && lastPut[key].sig === sig && now - lastPut[key].at < 2000) return;   // heartbeat, not every tick
    lastPut[key] = { sig: sig, at: now };
    var o = {}; o[key + '_' + TAB] = value;
    try { storage.set(o); } catch (e) { /* extension reloaded */ }
  }
  function report(text, kind, pct) {
    var sig = text + '|' + kind + '|' + (pct == null ? '' : pct);
    if (sig === st.lastStatus && Date.now() - st.lastVAt < 2000) return;
    st.lastStatus = sig; st.lastVAt = Date.now();
    var s = { text: text, kind: kind || 'info', pct: pct == null ? null : pct, at: Date.now() };
    busS = s; put('kvp_s', s); onPanel();
  }
  function isRunning() { return run > 0 && Date.now() - run < RUN_LIMIT_MS; }

  /* ---------------- page helpers ---------------- */

  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function textOf(el) { return String(el.innerText || el.textContent || '').trim(); }
  function all(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }

  var WORK = '(assessment|assignment|quiz|coding exercise|practice test|test|exam|exercise)';
  var WORK_BUTTON = new RegExp('^(start|begin|resume|retake|attempt|submit|upload)\\s+(the\\s+|your\\s+)?' + WORK + '$', 'i');
  function buttonLabel(e) { return String(e.value && e.tagName === 'INPUT' ? e.value : e.textContent || '').replace(/\s+/g, ' ').trim(); }

  /** An assessment, quiz or assignment page of the TCS player. */
  function isAssessment() {
    if (all('button, [role="button"], input[type="button"], input[type="submit"], a[class*="btn" i], a[class*="button" i]').some(function (e) { return visible(e) && WORK_BUTTON.test(buttonLabel(e)); })) return true;
    var t = String((document.body && document.body.innerText) || '').toUpperCase();
    return t.indexOf('START ASSESSMENT') >= 0 || t.indexOf('ATTEMPTS TAKEN') >= 0 || t.indexOf('PASSING MARKS') >= 0 || t.indexOf('MY ATTEMPTS') >= 0;
  }

  /** Videos inside web components, which a plain page search does not see. Looked up at most every 2 s. */
  var shadow = { at: 0, list: [] };
  function shadowVideos() {
    if (Date.now() - shadow.at < 2000) return shadow.list.filter(function (v) { return v.isConnected; });
    var out = [];
    (function walk(root) {
      Array.prototype.forEach.call(root.querySelectorAll('*'), function (e) {
        var r = null;
        try { r = chrome.dom && chrome.dom.openOrClosedShadowRoot ? chrome.dom.openOrClosedShadowRoot(e) : e.shadowRoot; } catch (x) { /* not a possible host */ }
        if (r && e.id !== 'kvp-root') { out = out.concat(Array.prototype.slice.call(r.querySelectorAll('video'))); walk(r); }
      });
    })(document);
    shadow = { at: Date.now(), list: out };
    return out;
  }

  function findVideo() {
    var vs = all('video');
    if (!vs.length) vs = shadowVideos();
    if (!vs.length) return null;
    return vs.filter(visible)[0] || vs[0];
  }

  /** Text of an element on one line, from textContent: cheap enough to run over the whole page. */
  function flat(el) { return String(el.textContent || '').replace(/\s+/g, ' ').trim(); }
  /** Drops wrappers that merely contain another match: a click on the inner element also reaches its wrappers, not the reverse. */
  function innermost(list) { return list.filter(function (h) { return !list.some(function (o) { return o !== h && h.contains(o); }); }); }

  /** Really on show: not faded out, not clipped away (switches often keep both "Yes" and "No" in the page and hide one). */
  function shown(el) {
    if (!visible(el)) return false;
    var r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    for (var n = el; n && n !== document.body; n = n.parentElement) {
      var c = getComputedStyle(n);
      if (c.visibility === 'hidden' || +c.opacity < 0.1) return false;
      if (n !== el && c.overflowX !== 'visible') {
        var b = n.getBoundingClientRect();
        if (x < b.left || x > b.right || y < b.top || y > b.bottom) return false;
      }
    }
    return true;
  }

  /** The "Mark as Read" / "Marked as Read" control: the label plus its switch (Yes / No text, a checkbox, or role=switch). */
  function findMarkControl() {
    var MARK = /\bmark(ed)? as (read|complete|completed)\b/i;
    var label = innermost(all('button, a, span, div, label, p').filter(function (e) {
      var t = flat(e); return t.length < 60 && MARK.test(t) && visible(e);
    }))[0] || all('[title], [aria-label]').filter(function (e) {
      return MARK.test(e.getAttribute('title') || e.getAttribute('aria-label') || '') && visible(e);
    })[0];
    if (!label) return null;
    var wording = flat(label) || label.getAttribute('title') || label.getAttribute('aria-label') || '';
    var saysMarked = /\bmarked as/i.test(wording);
    var node = label;
    for (var level = 0; level < 6 && node && node !== document.body; level++, node = node.parentElement) {
      var kids = [node].concat(Array.prototype.slice.call(node.querySelectorAll('*')));
      var pick = function (re) {          // the word may be followed by a tick or an icon name
        var hits = innermost(kids.filter(function (k) { return re.test(flat(k)) && visible(k); }));
        return { on: hits.filter(shown)[0], any: hits[0] };
      };
      var yes = pick(/^yes(\W.{0,15})?$/i), no = pick(/^no(\W.{0,15})?$/i);
      var box = kids.filter(function (k) { return k.matches('input[type="checkbox"], [role="switch"], [role="checkbox"], [aria-checked], [aria-pressed]'); })[0] || null;
      if (!yes.any && !no.any && !box) continue;
      var marked;
      if (!!yes.on !== !!no.on) marked = !!yes.on;                         // exactly one word on show: believe it
      else if (box) marked = box.matches('input') ? box.checked : (box.getAttribute('aria-checked') || box.getAttribute('aria-pressed')) === 'true';
      else marked = saysMarked;
      return { marked: marked, word: no.on || no.any || yes.on || yes.any || null, box: box, label: label, area: node };
    }
    if (saysMarked) return { marked: true, word: null, box: null, label: label, area: label };
    // no switch: the label is itself the button, or the switch has not been drawn yet
    var btn = label.closest('button, a, [role="button"]');
    return { marked: btn ? false : null, word: btn, box: null, label: label, area: label.parentElement || label };
  }

  /** A full mouse click, for controls that listen to the press rather than the click. */
  function fullClick(el) {
    var r = el.getBoundingClientRect();
    var o = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach(function (t) {
      try { el.dispatchEvent(new (t.indexOf('pointer') === 0 ? PointerEvent : MouseEvent)(t, o)); } catch (e) { /* ignore */ }
    });
    press(el);
  }

  /** Clicks the switch a different way on each try: its text, then its checkbox, then whatever lies on top of it, then the label. */
  function clickMark(ctl, attempt) {
    var ways = [];
    var add = function (el) { if (el && ways.indexOf(el) < 0) ways.push(el); };
    add(ctl.word); add(ctl.box);
    var ref = ctl.word || ctl.box;
    if (ref) {
      var r = ref.getBoundingClientRect(), top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (top && ctl.area.contains(top)) add(top);
      add(ref.parentElement);
    }
    add(ctl.label);
    fullClick(ways[attempt % ways.length]);
  }

  /** "Next Node >" (current TCS iON player), "NEXT -> lesson title" and plain "NEXT" (older ones). */
  function findNext() {
    var els = all('a, button, div, span').filter(function (e) { var t = flat(e); return t && t.length < 160; });
    var pick = function (test) { return innermost(els.filter(function (e) { return test(flat(e)) && visible(e); }))[0]; };
    var el = pick(function (t) { return /^next (node|lesson|topic)(\W.{0,15})?$/i.test(t); })
          || pick(function (t) { return /^NEXT\s*[→>›]/i.test(t); })
          || pick(function (t) { return /^next$/i.test(t); })
          || pick(function (t) { return t === '→' || t === '›' || t === '❯'; });
    if (!el) return null;
    var c = el;
    for (var i = 0; i < 7 && c; i++, c = c.parentElement) {
      var tag = c.tagName.toLowerCase(), role = (c.getAttribute('role') || '').toLowerCase();
      if (tag === 'a' || tag === 'button' || role === 'link' || role === 'button') return isDisabled(c) ? null : c;
    }
    return el;
  }

  function press(el) {
    try { el.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (e) { /* ignore */ }
    try { el.click(); return true; } catch (e) { return false; }
  }

  /* ---------------- video handling (frame that holds the video) ---------------- */

  function applyVideo(v) {
    var rate = Math.min(S.speed, MAX_RATE);
    try {
      if (v.playbackRate !== rate) v.playbackRate = rate;
      v.defaultPlaybackRate = rate;
      if (v.muted !== S.muted) v.muted = S.muted;
    } catch (e) { /* ignore */ }
  }

  /** Speeds above 16x: play at 16x and, for every second of video played, jump ahead the rest.
      Driven by the video's own timeupdate events, so it keeps pace even when the tab's timers are throttled. */
  function boost(v) {
    if (v.__cfBoost) return;
    v.__cfBoost = true;
    // on the video itself: these reach us even inside a web component or a frame whose document was rewritten
    VIDEO_EVENTS.forEach(function (t) { v.addEventListener(t, soonTick); });
    var last = v.currentTime;
    v.addEventListener('timeupdate', function () {
      if (isRunning() && Date.now() - tickAt > 1000) soonTick();   // a playing video keeps reporting even if every timer is slowed
      var now = v.currentTime, d = now - last;
      last = now;
      if (!isRunning() || S.speed <= MAX_RATE || v.paused || v.seeking || d <= 0 || d > 4) return;
      var extra = d * (S.speed / MAX_RATE - 1);
      if (v.duration > 0 && now + extra < v.duration - 0.5) {
        try { v.currentTime = now + extra; last = now + extra; } catch (e) { /* ignore */ }
      }
    });
  }

  function handleVideo(v) {
    if (st.video !== v) { st.video = v; st.blockedPlay = false; }
    boost(v);
    var ended = v.ended || (v.duration > 0 && v.currentTime >= v.duration - 0.25);
    var pct = v.duration > 0 ? Math.min(100, Math.round(v.currentTime / v.duration * 100)) : 0;
    if (ended) {
      put('kvp_v', { state: 'ended', at: Date.now(), pct: 100, key: v.currentSrc || '' });
      return 'ended';
    }
    applyVideo(v);
    if (v.paused) {
      var p; try { p = v.play(); } catch (e) { p = null; }
      if (p && p.catch) p.catch(function () {
        if (!S.muted) return;                       // already muted: nothing more to relax
        st.blockedPlay = true;
      });
    }
    put('kvp_v', { state: 'playing', at: Date.now(), pct: pct });
    report('Playing, ' + pct + '% watched', 'play', pct);
    return 'playing';
  }

  /* ---------------- lesson flow (frame that holds the controls) ---------------- */

  function lessonState(ownState) {
    if (ownState) return ownState;
    if (busV && Date.now() - busV.at < 8000) return busV.state;
    return 'none';                                   // no video anywhere: a text lesson
  }

  /** Other sites shown in a large frame on this page: the extension is not allowed into those. */
  function outsideHosts() {
    return all('iframe').filter(function (f) { var r = f.getBoundingClientRect(); return r.width > 250 && r.height > 120; })
      .map(function (f) { try { return new URL(f.src).protocol.indexOf('http') === 0 ? new URL(f.src).hostname : ''; } catch (e) { return ''; } })
      .filter(function (h) { return h && !/(^|\.)(tcsion|tcs-itontap)\.com$/i.test(h); });
  }

  var BOOT = Date.now();
  function controller(ownState) {
    var ctl = findMarkControl();
    var next = findNext();
    var ls = lessonState(ownState);
    if (ls !== 'assessment') st.stuckAt = 0;
    if (!ctl && !next && !(IS_TOP && ls === 'assessment')) return;   // this frame has nothing to control
    if (ls === 'assessment') {                       // shown in another frame of this page
      if (busV.at > st.lastNav + 3000) { skipAssessment(next, busV.key || ''); return; }
      ls = 'none';                                   // sent by the page we are just leaving
    }
    if (ls === 'playing') return;                    // wait for the video to finish
    var key = ownState ? ((st.video && st.video.currentSrc) || '') : ((busV && busV.key) || '');
    if (ls === 'ended' && key && key === st.doneKey && Date.now() - st.lastNav < 15000) return;   // still the previous lesson's video
    if (ls === 'none') {                             // a text lesson, or a video that has not loaded yet: give it time
      var left = Math.ceil(S.articleSecs - (Date.now() - Math.max(BOOT, st.lastNav)) / 1000);
      var far = outsideHosts()[0];
      if (left > 0) { report(far ? 'No video here. The lesson is on ' + far + ', which CourseFlow cannot reach.' : 'Checking the lesson… ' + left + 's', far ? 'warn' : 'wait'); return; }
    }
    if (!ctl || ctl.marked === null) {               // not drawn yet, or this lesson has no such switch
      if (!st.noMarkAt) st.noMarkAt = Date.now();
      if (Date.now() - st.noMarkAt < 8000) { report('Looking for "Mark as Read"…', 'wait'); return; }
    } else {
      st.noMarkAt = 0;
      if (ctl.marked) st.markTries = 0;
      else {
        if (!S.autoMark) { report(ls === 'ended' ? 'Video finished. Tick “Mark as Read” to continue.' : 'Read the lesson, then tick “Mark as Read”.', 'wait'); return; }
        // 3 s between tries: the portal saves first and only then flips the switch, and a second click would undo the first
        if (Date.now() - st.lastMark < 3000) { report('Marking the lesson as read…', 'info'); return; }
        if (st.markTries >= 5) { report('Could not mark this lesson. Tick “Mark as Read” yourself and it will carry on.', 'warn'); return; }
        st.lastMark = Date.now();
        clickMark(ctl, st.markTries++);
        report('Marking the lesson as read…', 'info');
        return;
      }
    }
    if (!S.autoNext) { report('Lesson complete. Press Next when ready.', 'done'); return; }
    if (!next) { report('Lesson complete. Waiting for the NEXT button…', 'wait'); return; }
    if (Date.now() - st.lastNav < 4000) return;
    st.doneKey = key;
    report('Opening the next lesson…', 'info');
    goNext(next);
  }

  function goNext(next) {
    st.lastNav = Date.now(); st.markTries = 0; st.noMarkAt = 0;
    st.video = null; busV = null; put('kvp_v', { state: 'none', at: 0, pct: 0 });
    setTimeout(function () { press(next); }, 300);
  }

  /** Tells one assessment page from the next (clock times are left out: they change by themselves). */
  function assessmentKey() { return location.pathname + location.search + '|' + String((document.body && document.body.innerText) || '').replace(/\d+:\d+(:\d+)?/g, '').replace(/\s+/g, ' ').slice(0, 400); }

  /** Moves past an assessment without starting it or marking it as read: it stays open for you to do later. */
  function skipAssessment(next, key) {
    if (!S.autoNext) { report('Assignment left for you. Press Next when ready.', 'done'); return; }
    var since = Date.now() - st.lastNav;
    if (since < 4000) return;
    if (key === st.skipKey && since < 15000) return;                   // the page we just left may still be on show
    if (!next) {
      if (!st.stuckAt) st.stuckAt = Date.now();
      if (Date.now() - st.stuckAt < 15000) { report('Assignment left for you. Looking for the Next button…', 'wait'); return; }
      st.stuckAt = 0; setRun(false);
      report('Cannot skip this assignment: there is no Next button to use. It may be the last item, or the course may need it done first.', 'warn');
      return;
    }
    st.stuckAt = 0;
    st.skipTries = key === st.skipKey ? st.skipTries + 1 : 1;
    st.skipKey = key;
    if (st.skipTries > 3) {
      st.skipTries = 0; st.skipKey = ''; setRun(false);
      report('Next does not move past this assignment. The course may need it done first.', 'warn');
      return;
    }
    report('Assignment left for you. Opening the next lesson…', 'info');
    goNext(next);
  }

  function stopForAssessment() {
    setRun(false);
    report('Assessment reached. Automation paused. Complete it yourself.', 'warn');
  }

  function tick() {
    sync();
    if (!isRunning()) return;
    if (IS_UDEMY) { udemyTick(); return; }
    if (isAssessment()) {
      if (!S.skipQuiz) { stopForAssessment(); return; }
      var key = assessmentKey(), next = findNext();
      put('kvp_v', { state: 'assessment', at: Date.now(), pct: 0, key: key });   // the Next button may be in another frame
      if (next || IS_TOP) skipAssessment(next, key);
      return;
    }
    var v = findVideo();
    var own = v ? handleVideo(v) : null;
    controller(own);
  }

  // You opened an assignment yourself while CourseFlow was running: pause, so it does not move you away from it.
  document.addEventListener('click', function (e) {
    if (!e.isTrusted || !isRunning() || !e.target || !e.target.closest) return;
    var b = e.target.closest('button, a, [role="button"], input[type="button"], input[type="submit"]');
    if (b && WORK_BUTTON.test(buttonLabel(b))) { setRun(false); report('Paused while you do this one. Press Start to carry on.', 'warn'); }
  }, true);

  /* Chrome slows timers in background tabs to once a second, and to once a minute after five minutes.
     Video and storage events are not slowed, so they also run the engine: a pause, the end of a lesson,
     a reset of the speed, or another frame reporting its video all get handled at once. */
  var tickAt = 0, inTick = false;
  function soonTick() {
    if (inTick || Date.now() - tickAt < 250) return;
    tickAt = Date.now(); inTick = true;
    try { tick(); } finally { inTick = false; }
  }
  VIDEO_EVENTS.forEach(function (t) {
    document.addEventListener(t, function (e) { if (e.target && e.target.tagName === 'VIDEO') soonTick(); }, true);
  });


  /* ---------------- Udemy ---------------- */

  function isDisabled(el) { return !!(el.disabled || el.getAttribute('aria-disabled') === 'true'); }

  /** The "next lecture" control of the Udemy course player (several known spellings, then a sidebar fallback). */
  function udemyFindNext() {
    var sels = ['[data-purpose="go-to-next"]', '[data-purpose="go-to-next-item"]', '[data-purpose="next-button"]', '[data-purpose="next-lecture"]',
                'a[data-purpose*="next"]', 'button[data-purpose*="next"]'];
    for (var i = 0; i < sels.length; i++) {
      var el = document.querySelector(sels[i]);
      if (el && !isDisabled(el)) return el;
    }
    var cands = all('button, a, [role="button"]').filter(function (e) {
      if (!visible(e) || isDisabled(e)) return false;
      var label = (e.getAttribute('aria-label') || e.getAttribute('title') || textOf(e)).trim();
      return /^(go to |play )?next( lecture| item| lesson| video| up)?$/i.test(label) || /^next\b.{0,3}$/i.test(label);
    });
    if (cands.length) return cands[0];
    // sidebar fallback: the item after the current one in the curriculum list
    var c = udemyCurrent();
    return c && c.items[c.index + 1] ? c.items[c.index + 1] : null;
  }

  /** The curriculum sidebar: its items (outermost matches only) and which one is open now. */
  function udemyCurrent() {
    var items = all('[data-purpose^="curriculum-item"]').filter(function (e) { return visible(e); });
    items = items.filter(function (h) { return !items.some(function (o) { return o !== h && h.contains(o); }); });
    var cur = -1;
    items.forEach(function (e, idx) {
      var c = e.closest('[aria-current="true"], [aria-selected="true"]') || e.querySelector('[aria-current="true"], [aria-selected="true"]');
      if (c || /(^|[-_ ])(active|current|selected)([-_ ]|$)/i.test(e.className || '')) cur = idx;
    });
    return cur >= 0 ? { items: items, index: cur, item: items[cur] } : null;
  }

  /** Ticks the "completed" box of the open lecture in the sidebar, the same box you can tick yourself.
      Returns 'done' (ticked), 'marking' (just clicked, waiting for Udemy) or 'none' (no box found). */
  function udemyMarkDone() {
    var c = udemyCurrent(), li = c && (c.item.closest('li') || c.item);
    var box = li && (li.querySelector('input[type="checkbox"]') || li.querySelector('[data-purpose="progress-toggle-button"]'));
    if (!box) {                                      // no tick box: use a "Mark as complete" button if the lesson has one
      var btn = all('button, [role="button"]').filter(function (e) { return visible(e) && !isDisabled(e) && /^mark (lecture |lesson )?as (read|complete|completed)$/i.test(flat(e)); })[0];
      if (!btn || st.markTries) return 'none';
      st.lastMark = Date.now(); st.markTries++; press(btn);
      return 'marking';
    }
    if (box.disabled) return 'none';
    if (box.checked || box.getAttribute('aria-checked') === 'true') return 'done';
    if (st.markTries < 5 && Date.now() - st.lastMark > 1500) { st.lastMark = Date.now(); st.markTries++; press(box); }
    return st.markTries > 4 && Date.now() - st.lastMark > 1500 ? 'none' : 'marking';    // gave up: move on rather than stall the course
  }

  /** Mark the lecture complete, then open the next one. */
  function udemyFinish(msg) {
    var m = S.autoMark ? udemyMarkDone() : 'none';
    if (m === 'marking') { report('Marking the lecture as complete…', 'info'); return; }
    udemyAdvance(msg);
  }

  /** Udemy may only count an article as read once it has been scrolled to the end. */
  function scrollArticle() {
    all('[data-purpose="article-content"], [class*="article"], main, [class*="curriculum-item-view"]').concat([document.scrollingElement]).forEach(function (el) {
      if (el && el.scrollHeight > el.clientHeight + 4) { try { el.scrollTop = el.scrollHeight; } catch (e) { /* ignore */ } }
    });
  }

  /** 'video' | 'assessment' (quiz, practice test, coding exercise, assignment) | 'article' */
  function udemyKind(v) {
    if (v && visible(v)) return 'video';
    if (/\/learn\/(quiz|practice|assignment|exercise|coding|test|lab)/i.test(location.pathname)) return 'assessment';
    var btn = all('button, a').filter(function (e) {
      return visible(e) && /^(start|begin|retake|resume|skip|submit)\s+(the\s+)?(quiz|assignment|coding exercise|practice test|test|exercise)$/i.test(textOf(e));
    })[0];
    return btn ? 'assessment' : 'article';
  }

  function udemyAdvance(msg) {
    if (Date.now() - st.lastNav < 4000) return;
    if (!S.autoNext) { report(msg + ' Press Next when ready.', 'done'); return; }
    var next = udemyFindNext();
    if (!next) {
      report('Looking for the next lecture…', 'wait');
      if (++st.noNext > 8) { setRun(false); report('Reached the end of the course, or the Next button could not be found.', 'warn'); }
      return;
    }
    st.noNext = 0; st.lastNav = Date.now(); st.video = null;
    report(msg + ' Opening the next one…', 'info');
    setTimeout(function () { press(next); }, 300);
  }

  function udemyTick() {
    var v = findVideo();
    if (location.pathname !== st.path) { st.path = location.pathname; st.since = Date.now(); st.video = null; st.markTries = 0; }
    var kind = udemyKind(v);
    if (kind === 'video') {
      if (handleVideo(v) === 'ended') udemyFinish('Lecture finished.');
      return;
    }
    if (kind === 'assessment') {
      if (S.skipQuiz) udemyAdvance('Quiz / assignment left for you.');
      else stopForAssessment();
      return;
    }
    var left = Math.ceil(S.articleSecs - (Date.now() - st.since) / 1000);
    if (left > 0) { if (left <= 2) scrollArticle(); report('Reading lesson… ' + left + 's', 'wait'); return; }
    udemyFinish('Reading finished.');
  }

  /* ---------------- copy question (you answer it yourself) ---------------- */

  function clean(t) { return String(t || '').replace(/\s+/g, ' ').trim(); }

  /** The text that labels one choice: its <label>, aria-label, or the row around it. */
  function choiceText(el) {
    var lab = (el.labels && el.labels[0]) || el.closest('label');
    var t = clean(lab ? textOf(lab) : el.getAttribute('aria-label'));
    if (!t && el.parentElement) t = clean(textOf(el.parentElement));
    return t;
  }

  /** The current multiple-choice question and its options, read from the page. */
  function readQuestion() {
    var multi = false, opts = [], anchor = null;
    var bodies = all('[data-purpose="answer-body"], [class*="answer--answer-body"], [class*="answer-body"]').filter(visible);
    if (bodies.length) {
      opts = bodies.map(function (b) { return clean(textOf(b)); });
      anchor = bodies;
      multi = bodies.some(function (b) { var l = b.closest('label'); return l && l.querySelector('input[type="checkbox"]'); });
    } else {
      var inputs = all('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]').filter(function (e) {
        var box = e.matches('input') ? (e.labels && e.labels[0]) || e.parentElement : e;
        return box && visible(box);
      });
      opts = inputs.map(choiceText);
      anchor = inputs;
      multi = inputs.some(function (e) { return e.type === 'checkbox' || e.getAttribute('role') === 'checkbox'; });
    }
    var seen = {};
    opts = opts.filter(function (t) { if (!t || seen[t]) return false; seen[t] = 1; return true; });
    if (opts.length < 2) return null;

    var qEl = all('[data-purpose="question-prompt"], #question-prompt, [class*="question-prompt"], [class*="question-text"], [class*="question-stem"]').filter(visible)[0];
    var question = qEl ? clean(textOf(qEl)) : '';
    if (!question) {
      // the text that comes before the options inside their shared container
      var box = anchor[0];
      while (box && !anchor.every(function (a) { return box.contains(a); })) box = box.parentElement;
      for (var up = 0; up < 4 && box && !question; up++, box = box.parentElement) {
        var parent = box.parentElement; if (!parent) break;
        var parts = [];
        for (var i = 0; i < parent.children.length && parent.children[i] !== box; i++) parts.push(textOf(parent.children[i]));
        question = clean(parts.join(' '));
      }
    }
    return { question: question || '(question text not found, see the page)', options: opts, multi: multi };
  }

  function formatQuestion(q) {
    return 'Question:\n' + q.question + '\n\n' +
      q.options.map(function (o, i) { return String.fromCharCode(65 + i) + '. ' + o; }).join('\n') +
      (q.multi ? '\n\n(More than one answer can be right.)' : '');
  }

  function copyText(text) {
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;opacity:0;'; document.body.appendChild(ta); ta.select();
    var ok = false; try { ok = document.execCommand('copy'); } catch (err) { /* ignore */ }
    ta.remove();
    return ok;
  }

  /** Short report you can paste to me if a button is not found on your Udemy page. */
  function pageInfo() {
    var desc = function (e) { return { tag: e.tagName.toLowerCase(), purpose: e.getAttribute('data-purpose') || '', aria: e.getAttribute('aria-label') || '', text: textOf(e).slice(0, 40), cur: e.getAttribute('aria-current') || '', cls: String(e.className || '').slice(0, 60) }; };
    var ctrls = all('button, a, [role="button"]').filter(function (e) { return /next|continue|skip|up next/i.test((e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('data-purpose') || '') + ' ' + textOf(e).slice(0, 30)); }).slice(0, 15).map(desc);
    var purposes = {}; all('[data-purpose]').forEach(function (e) { purposes[e.getAttribute('data-purpose').replace(/\d+/g, '#')] = 1; });
    var mark = IS_UDEMY ? null : findMarkControl();
    return JSON.stringify({ tcs: IS_UDEMY ? null : { markFound: !!mark, marked: mark && mark.marked, markHtml: mark && mark.area ? mark.area.outerHTML.replace(/\s+/g, ' ').replace(/\d{4,}/g, '#').slice(0, 1200) : '', nextFound: !!findNext(), frames: all('iframe').length, outside: outsideHosts(), lastVideo: busV, status: busS && busS.text }, site: location.hostname, path: location.pathname.replace(/\d+/g, '#'), videos: all('video').length, kind: udemyKind(findVideo()), foundNext: !!udemyFindNext(), current: (function () { var c = udemyCurrent(); if (!c) return null; var li = c.item.closest('li') || c.item, b = li.querySelector('[data-purpose="progress-toggle-button"], input[type="checkbox"]'); return { index: c.index, of: c.items.length, box: b ? { purpose: b.getAttribute('data-purpose') || '', checked: !!b.checked, aria: b.getAttribute('aria-label') || '' } : null }; })(), controls: ctrls, dataPurposes: Object.keys(purposes).slice(0, 60) }, null, 1);
  }

  /* ---------------- panel (top frame only) ---------------- */

  function buildPanel() {
    if (!IS_TOP || document.getElementById('kvp-root') || !document.body) return;
    var host = document.createElement('div');
    host.id = 'kvp-root';
    host.style.cssText = 'all:initial;position:fixed;right:18px;bottom:18px;z-index:2147483647;';
    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML =
      '<style>' +
      ':host{all:initial}' +
      '*{box-sizing:border-box;margin:0;font-family:"Segoe UI Variable Text","Segoe UI",system-ui,-apple-system,Roboto,sans-serif}' +
      /* palette: deep teal instrument panel, amber signal */
      '.card{--ink:#0E2F33;--deck:#14393E;--line:#224D52;--text:#E8F1EE;--dim:#8FB0AC;--amber:#F2B33D;--red:#E5604D;--mint:#7FD1B9;' +
        'width:288px;background:var(--ink);color:var(--text);border-radius:16px;box-shadow:0 18px 40px -12px rgba(6,24,27,.55),0 0 0 1px var(--line);overflow:hidden;font-size:13px;line-height:1.4}' +
      '.head{display:flex;align-items:center;gap:9px;padding:12px 10px 12px 14px}' +
      '.logo{width:22px;height:22px;flex:none;display:block}' +
      '.title{font-weight:600;font-size:14px;letter-spacing:.01em;flex:1}' +
      '.mini{font-family:Bahnschrift,"DIN Alternate","Roboto Condensed",sans-serif;font-stretch:condensed;font-size:15px;color:var(--amber);display:none}' +
      '.collapsed .mini{display:block}' +
      '.dot{width:8px;height:8px;border-radius:50%;background:var(--line);flex:none}' +
      '.dot.play{background:var(--amber);box-shadow:0 0 0 3px rgba(242,179,61,.22)}.dot.wait{background:var(--dim)}.dot.warn{background:var(--red)}.dot.done,.dot.info{background:var(--mint)}' +
      '.min{all:unset;cursor:pointer;width:26px;height:26px;text-align:center;line-height:25px;border-radius:8px;color:var(--dim);font-size:16px}.min:hover{background:var(--deck);color:var(--text)}' +
      '.body{padding:0 14px 14px}.collapsed .body{display:none}' +
      /* the readout: current speed is the one big thing on the panel */
      '.readout{display:flex;align-items:flex-end;gap:12px;background:var(--deck);border-radius:12px;padding:10px 12px 12px;margin-bottom:12px}' +
      '.num{font-family:Bahnschrift,"DIN Alternate","Roboto Condensed","Arial Narrow",sans-serif;font-stretch:condensed;font-weight:600;font-size:46px;line-height:.86;color:var(--amber);letter-spacing:-.02em;font-variant-numeric:tabular-nums;min-width:74px}' +
      '.num small{font-size:24px;font-weight:400;margin-left:1px}' +
      '.rd{flex:1;min-width:0}' +
      '.status{font-size:12.5px;min-height:34px;display:flex;align-items:flex-end}' +
      '.bar{height:3px;border-radius:2px;background:var(--line);overflow:hidden;margin-top:7px}.bar i{display:block;height:100%;width:0;background:var(--amber);transition:width .4s}' +
      '.seg{display:grid;grid-template-columns:repeat(6,1fr);gap:3px;padding:3px;background:var(--deck);border-radius:10px;margin-bottom:10px}' +
      '.seg button{all:unset;text-align:center;padding:6px 0 5px;border-radius:7px;cursor:pointer;font-family:Bahnschrift,"DIN Alternate","Roboto Condensed",sans-serif;font-size:13.5px;font-weight:600;color:var(--dim);font-variant-numeric:tabular-nums}' +
      '.seg button:hover{color:var(--text)}' +
      '.seg button.on{background:var(--amber);color:var(--ink)}' +
      '.row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 2px;cursor:pointer}' +
      '.row+.row{border-top:1px solid var(--line)}' +
      '.sw{position:relative;width:32px;height:18px;flex:none}' +
      '.sw input{position:absolute;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}' +
      '.sw span{position:absolute;inset:0;background:var(--line);border-radius:18px;transition:background .18s;pointer-events:none}' +
      '.sw span:after{content:"";position:absolute;left:3px;top:3px;width:12px;height:12px;border-radius:50%;background:var(--dim);transition:transform .18s,background .18s}' +
      '.sw input:checked+span{background:var(--amber)}.sw input:checked+span:after{transform:translateX(14px);background:var(--ink)}' +
      '.go{all:unset;display:block;width:100%;margin-top:12px;text-align:center;padding:10px 0;border-radius:10px;background:var(--amber);color:var(--ink);font-weight:700;font-size:13.5px;cursor:pointer}' +
      '.go:hover{filter:brightness(1.06)}' +
      '.go.stop{background:transparent;color:var(--red);box-shadow:inset 0 0 0 1.5px var(--red)}' +
      '.copy{all:unset;display:block;width:100%;margin-top:8px;text-align:center;padding:9px 0;border-radius:10px;color:var(--text);font-weight:600;font-size:13px;cursor:pointer;box-shadow:inset 0 0 0 1px var(--line)}' +
      '.copy:hover{background:var(--deck)}.copy:focus-visible{outline:2px solid var(--amber);outline-offset:2px}' +
      '.note{font-size:11.5px;color:var(--dim);margin-top:10px;text-align:center}' +
      '.note a{color:var(--dim);text-underline-offset:2px}.note a:hover{color:var(--text)}' +
      '.min:focus-visible,.seg button:focus-visible,.go:focus-visible,.note a:focus-visible{outline:2px solid var(--amber);outline-offset:2px}' +
      '.sw input:focus-visible+span{outline:2px solid var(--amber);outline-offset:2px}' +
      '@media (prefers-reduced-motion:reduce){*{transition:none!important}}' +
      '</style>' +
      '<div class="card" id="card">' +
        '<div class="head">' +
          '<svg class="logo" viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="5.4" fill="#0E2F33" stroke="#224D52" stroke-width=".8"/>' +
            '<path d="M17.5 14.92A6.23 6.23 0 1 1 17.5 9.08" fill="none" stroke="#F2B33D" stroke-width="2.44" stroke-linecap="round"/>' +
            '<path d="M9.84 8.48v7.04L15.52 12z" fill="#E8F1EE"/></svg>' +
          '<span class="title">CourseFlow</span><span class="mini" id="mini"></span><span class="dot" id="dot"></span>' +
          '<button class="min" id="min" title="Collapse" aria-label="Collapse panel">–</button>' +
        '</div>' +
        '<div class="body">' +
          '<div class="readout"><div class="num" id="num"></div><div class="rd"><div class="status" id="status" role="status">Ready</div><div class="bar"><i id="bar"></i></div></div></div>' +
          '<div class="seg" id="seg" role="group" aria-label="Playback speed"></div>' +
          '<label class="row"><span>Auto-play next lesson</span><span class="sw"><input type="checkbox" id="autoNext"><span></span></span></label>' +
          '<label class="row"><span>Auto-mark as read</span><span class="sw"><input type="checkbox" id="autoMark"><span></span></span></label>' +
          '<label class="row" title="On: moves past them and leaves them for you to do later. Off: stops there."><span>Skip quizzes &amp; assignments</span><span class="sw"><input type="checkbox" id="skipQuiz"><span></span></span></label>' +
          '<label class="row"><span>Mute video</span><span class="sw"><input type="checkbox" id="muted"><span></span></span></label>' +
          '<button class="go" id="go">Start</button>' +
          '<button class="copy" id="copyq" title="Copies the question and its options so you can paste them into a chat">Copy question and options</button>' +
          '<div class="note">' + 'Quizzes and assignments are left for you.' + ' <a href="#" id="info">Copy page info</a></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(host);

    var $ = function (id) { return root.getElementById(id); };
    var seg = $('seg');
    SPEEDS.forEach(function (n) {
      var b = document.createElement('button'); b.textContent = n + '\u00d7'; b.dataset.s = n; b.title = n > MAX_RATE ? n + '\u00d7: plays at 16\u00d7 and skips ahead' : n + '\u00d7 speed';
      b.addEventListener('click', function () { save({ speed: n }); paint(); });
      seg.appendChild(b);
    });
    SWITCHES.forEach(function (k) { $(k).addEventListener('change', function (e) { var p = {}; p[k] = e.target.checked; save(p); }); });
    $('go').addEventListener('click', function () { if (isRunning()) { setRun(false); report('Stopped.', 'info'); } else { setRun(true); report('Started…', 'info'); } paint(); });
    $('copyq').addEventListener('click', function () {
      var q = readQuestion();
      if (!q) { report('No question found on this page. Open the question first.', 'warn'); paint(); return; }
      var ok = copyText(formatQuestion(q));
      report(ok ? 'Question and ' + q.options.length + ' options copied. Paste them in the chat.' : 'Could not copy the question.', ok ? 'info' : 'warn'); paint();
    });
    $('info').addEventListener('click', function (e) {
      e.preventDefault();
      var ok = copyText(pageInfo());
      report(ok ? 'Page info copied \u2014 paste it in the chat.' : 'Could not copy page info.', ok ? 'info' : 'warn'); paint();
    });
    $('min').addEventListener('click', function () { save({ collapsed: !S.collapsed }); paint(); });

    function paint() {
      var run = isRunning();
      $('card').classList.toggle('collapsed', !!S.collapsed);
      $('min').textContent = S.collapsed ? '+' : '–';
      Array.prototype.forEach.call(seg.children, function (b) { var on = +b.dataset.s === S.speed; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
      $('num').innerHTML = S.speed + '<small>\u00d7</small>';
      $('mini').textContent = S.speed + '\u00d7';
      $('min').setAttribute('aria-label', S.collapsed ? 'Expand panel' : 'Collapse panel'); $('min').title = S.collapsed ? 'Expand' : 'Collapse';
      SWITCHES.forEach(function (k) { $(k).checked = !!S[k]; });
      var go = $('go'); go.textContent = run ? 'Stop' : 'Start'; go.classList.toggle('stop', run);
      var s = busS && Date.now() - busS.at < 4000 ? busS : null;
      var kind = !run ? 'info' : (s ? s.kind : 'wait');
      $('dot').className = 'dot ' + (run ? kind : '');
      $('status').textContent = !run ? (busS && (busS.kind === 'warn' || Date.now() - busS.at < 5000) ? busS.text : 'Ready. Open a lesson and press Start.') : (s ? s.text : 'Looking for a lesson…');
      $('bar').style.width = (run && s && s.pct != null ? s.pct : 0) + '%';
    }
    onPanel = paint;
    paint();
    setInterval(paint, 1000);
  }

  /* ---------------- start up ---------------- */

  function init() {
    if (!storage) return;
    var begin = function (id) {
      if (id != null) TAB = id;
      var K = { run: 'kvp_run_' + TAB, v: 'kvp_v_' + TAB, s: 'kvp_s_' + TAB };
      chrome.storage.onChanged.addListener(function (ch) {
        if (ch.kvp_settings) { S = Object.assign({}, DEFAULTS, ch.kvp_settings.newValue); onPanel(); soonTick(); }
        if (ch[K.run]) { run = ch[K.run].newValue || 0; sync(); onPanel(); soonTick(); }
        if (ch[K.v]) { busV = ch[K.v].newValue || null; soonTick(); }
        if (ch[K.s]) { busS = ch[K.s].newValue || null; onPanel(); }
      });
      storage.get(['kvp_settings', K.run, K.v, K.s], function (o) {
        S = Object.assign({}, DEFAULTS, o.kvp_settings); run = o[K.run] || 0; busV = o[K.v] || null; busS = o[K.s] || null;
        buildPanel();
        sync();
        setInterval(soonTick, TICK_MS);
      });
    };
    try { chrome.runtime.sendMessage({ type: 'cf:tab' }, function (id) { void chrome.runtime.lastError; begin(id); }); } catch (e) { begin(null); }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  window.__kvpTick = tick;                           // used by the tests
})();
