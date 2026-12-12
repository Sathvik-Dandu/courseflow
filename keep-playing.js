/* CourseFlow - keep playing in the background.
   Runs inside the page (world: MAIN) before the page's own scripts, in every frame. It
   1. makes the page believe the tab is always visible and focused,
   2. ignores pause() calls the page makes while you are away (tab hidden, or browser window not focused),
   3. presses play again at once if the video still gets paused while you are away,
   4. resumes anything that was paused while you were away as soon as you come back.
   A pause you make yourself (a click or key press in the last 1.5 s) is always respected. */
(function () {
  'use strict';
  if (window.__keepPlaying) return;
  window.__keepPlaying = true;

  var IS_TOP = window === window.top;

  // Keep the real answers before we override them, so we can tell "you left" from "you paused".
  var realHidden = null, realHasFocus = null;
  try { realHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden').get; } catch (e) { /* ignore */ }
  try { realHasFocus = Document.prototype.hasFocus; } catch (e) { /* ignore */ }
  function reallyHidden() { try { return realHidden ? !!realHidden.call(document) : false; } catch (e) { return false; } }
  function reallyFocused() { try { return realHasFocus ? !!realHasFocus.call(document) : true; } catch (e) { return true; } }

  var lastInput = 0;
  ['pointerdown', 'mousedown', 'keydown', 'touchstart'].forEach(function (t) {
    window.addEventListener(t, function (e) { if (e.isTrusted) lastInput = Date.now(); }, true);
  });
  function userActing() { return Date.now() - lastInput < 1500; }

  /** You are away: the tab is hidden (other tab, minimised, covered), or (top frame) the browser window lost focus to another app. */
  function away() { return reallyHidden() || (IS_TOP && !reallyFocused() && !userActing()); }

  function nearEnd(v) { return v.ended || (v.duration > 0 && v.currentTime >= v.duration - 0.5); }

  /* ---- 1. look visible and focused ---- */
  function define(obj, prop, value) {
    try { Object.defineProperty(obj, prop, { get: function () { return value; }, configurable: true }); } catch (e) { /* ignore */ }
  }
  ['hidden', 'webkitHidden', 'mozHidden', 'msHidden'].forEach(function (p) { define(Document.prototype, p, false); });
  ['visibilityState', 'webkitVisibilityState', 'mozVisibilityState', 'msVisibilityState'].forEach(function (p) { define(Document.prototype, p, 'visible'); });
  try { Document.prototype.hasFocus = function () { return true; }; } catch (e) { /* ignore */ }

  // When you come back, restart whatever got paused while you were away. Registered before the swallowing below, so it still sees the real events.
  var pausedAway = [];
  function onReturn() {
    if (away()) return;
    var list = pausedAway; pausedAway = [];
    list.forEach(function (v) { if (v.isConnected && v.paused && !nearEnd(v) && !v.__cfUserPaused) play(v); });
  }
  window.addEventListener('focus', onReturn, true);
  window.addEventListener('visibilitychange', onReturn, true);

  // Swallow the events the page uses to notice you left. Ours are registered first, so they run first.
  var stop = function (e) { e.stopImmediatePropagation(); };
  ['visibilitychange', 'webkitvisibilitychange', 'blur', 'focusout', 'pagehide', 'freeze', 'mouseleave'].forEach(function (t) {
    window.addEventListener(t, stop, true);
    document.addEventListener(t, stop, true);
  });
  // Handlers set as properties (document.onvisibilitychange = ..., window.onblur = ...) never get called.
  [[window, 'onblur'], [window, 'onpagehide'], [window, 'onfreeze'], [document, 'onvisibilitychange'], [document, 'onfreeze']].forEach(function (pair) {
    try { Object.defineProperty(pair[0], pair[1], { get: function () { return null; }, set: function () {}, configurable: true }); } catch (e) { /* ignore */ }
  });

  /* ---- 2. ignore pause() while you are away ---- */
  var realPause = HTMLMediaElement.prototype.pause;
  HTMLMediaElement.prototype.pause = function () {
    if (this.isConnected && !this.paused && !nearEnd(this) && away()) return undefined;
    return realPause.apply(this, arguments);
  };

  /* ---- 3. press play again at once (no timers: Chrome slows those down in background tabs) ---- */
  function play(v) {
    var now = Date.now();
    if (now - (v.__cfTryAt || 0) > 10000) v.__cfTries = 0;
    v.__cfTryAt = now;
    if (++v.__cfTries > 25) { pausedAway.push(v); return; }    // something keeps pausing it: try again when you return
    Promise.resolve().then(function () {
      try { var p = v.play(); if (p && p.catch) p.catch(function () { pausedAway.push(v); }); } catch (e) { pausedAway.push(v); }
    });
  }

  document.addEventListener('play', function (e) { if (e.target instanceof HTMLMediaElement) e.target.__cfUserPaused = false; }, true);
  document.addEventListener('pause', function (e) {
    var v = e.target;
    if (!(v instanceof HTMLMediaElement) || !v.isConnected || nearEnd(v)) return;
    if (!away()) { if (userActing()) v.__cfUserPaused = true; return; }
    play(v);
  }, true);
})();
