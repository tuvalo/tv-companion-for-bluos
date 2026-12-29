/**
 * @fileoverview Samsung Tizen Option B D-pad focus controller & exit confirmation modal.
 *
 * Responsibilities:
 * - Stays completely dormant on LG webOS & desktop browsers (`Platform.isDpadOnly()` is false).
 * - Implements Option B Lean-Back + Focus Mode state machine on the main stage:
 *   - Lean-Back Mode (default): no focus ring; `ArrowLeft`/`ArrowRight` switch views,
 *     `ArrowUp`/`ArrowDown` scroll, `OK`/`Enter` enters Focus Mode.
 *   - Focus Mode: geometric 2D spatial arrow navigation (OLED-mirror safe) across all
 *     visible interactive controls; `Back` returns to Lean-Back Mode; auto-clears after
 *     15 seconds idle to protect OLED panels.
 * - Keeps spatial arrow navigation always active inside open `<dialog>` modals
 *   (`#settings-dialog`, `#onboarding-dialog`, `#exit-confirm-dialog`) while preserving
 *   Left/Right cursor movement inside text `<input>`/`<textarea>` elements.
 * - Manages `#exit-confirm-dialog` when Back is pressed at the root screen on Tizen.
 *
 * Dependencies: Optional `BluOSTV.Platform`.
 * Exports: `window.BluOSTV.TizenNav` / `module.exports`
 */
(function (root) {
  'use strict';

  var DEFAULT_IDLE_CLEAR_MS = 15000;
  var FOCUSABLE_SELECTOR = 'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
  var TEXT_INPUT_TYPES = {
    text: true,
    password: true,
    url: true,
    search: true,
    email: true,
    tel: true,
    number: true
  };

  function getDirectionFromEvent(event) {
    if (!event) {
      return '';
    }
    var key = event.key || '';
    var code = event.keyCode || 0;
    if (key === 'ArrowLeft' || code === 37) return 'left';
    if (key === 'ArrowRight' || code === 39) return 'right';
    if (key === 'ArrowUp' || code === 38) return 'up';
    if (key === 'ArrowDown' || code === 40) return 'down';
    return '';
  }

  function isEnterEvent(event) {
    if (!event) {
      return false;
    }
    return event.key === 'Enter' || event.keyCode === 13;
  }

  function isBackEvent(event) {
    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    if (Platform && typeof Platform.isHardwareBackKey === 'function') {
      return Platform.isHardwareBackKey(event);
    }
    if (!event) {
      return false;
    }
    var key = event.key || '';
    var code = event.keyCode || 0;
    return code === 10009 || code === 461 || key === 'BrowserBack' || key === 'Escape';
  }

  function isTextEditableElement(el) {
    if (!el || !el.tagName) {
      return false;
    }
    var tag = el.tagName.toLowerCase();
    if (tag === 'textarea') {
      return !el.disabled && !el.readOnly;
    }
    if (tag === 'input') {
      var type = (el.type || 'text').toLowerCase();
      return Boolean(TEXT_INPUT_TYPES[type]) && !el.disabled && !el.readOnly;
    }
    return false;
  }

  function isSelectElement(el) {
    return Boolean(el && el.tagName && el.tagName.toLowerCase() === 'select');
  }

  function isCheckboxElement(el) {
    return Boolean(
      el &&
      el.tagName &&
      el.tagName.toLowerCase() === 'input' &&
      (el.type || '').toLowerCase() === 'checkbox'
    );
  }

  function hasAttr(el, name) {
    if (!el) {
      return false;
    }
    if (typeof el.hasAttribute === 'function') {
      return el.hasAttribute(name);
    }
    return el[name] !== undefined && el[name] !== false && el[name] !== null;
  }

  function isHiddenOrInertNode(el, scopeEl, win) {
    var cur = el;
    while (cur && cur !== scopeEl) {
      if (cur.hidden === true || hasAttr(cur, 'hidden')) {
        return true;
      }
      if (hasAttr(cur, 'inert')) {
        return true;
      }
      if (typeof cur.getAttribute === 'function' && cur.getAttribute('aria-hidden') === 'true') {
        return true;
      }
      if (cur.classList && typeof cur.classList.contains === 'function' && cur.classList.contains('inactive')) {
        return true;
      }
      if (
        cur.tagName &&
        cur.tagName.toLowerCase() === 'dialog' &&
        !cur.open &&
        !hasAttr(cur, 'open')
      ) {
        return true;
      }
      if (win && typeof win.getComputedStyle === 'function') {
        try {
          var cs = win.getComputedStyle(cur);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) {
            return true;
          }
        } catch (_err) {
          // Ignore computed style errors in lightweight DOM shims
        }
      }
      cur = cur.parentNode || null;
    }
    return false;
  }

  function getFocusableElements(scopeEl, win) {
    if (!scopeEl || typeof scopeEl.querySelectorAll !== 'function') {
      return [];
    }
    var raw = scopeEl.querySelectorAll(FOCUSABLE_SELECTOR);
    var results = [];
    for (var i = 0; i < raw.length; i += 1) {
      var el = raw[i];
      if (!el || el.disabled) {
        continue;
      }
      if (isHiddenOrInertNode(el, scopeEl, win)) {
        continue;
      }
      if (typeof el.getBoundingClientRect === 'function') {
        var rect = el.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) {
          continue;
        }
      }
      results.push(el);
    }
    return results;
  }

  function getElementRect(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') {
      return null;
    }
    var r = el.getBoundingClientRect();
    if (!r) {
      return null;
    }
    return {
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
      cx: r.left + (r.width / 2),
      cy: r.top + (r.height / 2)
    };
  }

  /**
   * Geometric 2D spatial focus picker using `getBoundingClientRect()`.
   * Automatically adapts when OLED mirroring swaps left/right layout panels.
   */
  function findNextFocusable(currentEl, direction, candidates) {
    if (!candidates || candidates.length === 0) {
      return null;
    }
    if (!currentEl) {
      return candidates[0];
    }
    var cur = getElementRect(currentEl);
    if (!cur) {
      return candidates[0];
    }

    var best = null;
    var bestScore = Infinity;

    for (var i = 0; i < candidates.length; i += 1) {
      var cand = candidates[i];
      if (cand === currentEl) {
        continue;
      }
      var r = getElementRect(cand);
      if (!r) {
        continue;
      }

      var primaryDist = 0;
      var perpDist = 0;
      var inDirection = false;

      if (direction === 'right') {
        if (r.cx > cur.cx + 1 && (r.left >= cur.right - 8 || Math.abs(r.cy - cur.cy) <= (r.cx - cur.cx))) {
          inDirection = true;
          primaryDist = Math.max(0, r.left - cur.right);
          if (primaryDist === 0) {
            primaryDist = r.cx - cur.cx;
          }
          perpDist = Math.abs(r.cy - cur.cy);
        }
      } else if (direction === 'left') {
        if (r.cx < cur.cx - 1 && (r.right <= cur.left + 8 || Math.abs(r.cy - cur.cy) <= (cur.cx - r.cx))) {
          inDirection = true;
          primaryDist = Math.max(0, cur.left - r.right);
          if (primaryDist === 0) {
            primaryDist = cur.cx - r.cx;
          }
          perpDist = Math.abs(r.cy - cur.cy);
        }
      } else if (direction === 'down') {
        if (r.cy > cur.cy + 1 && (r.top >= cur.bottom - 8 || Math.abs(r.cx - cur.cx) <= (r.cy - cur.cy))) {
          inDirection = true;
          primaryDist = Math.max(0, r.top - cur.bottom);
          if (primaryDist === 0) {
            primaryDist = r.cy - cur.cy;
          }
          perpDist = Math.abs(r.cx - cur.cx);
        }
      } else if (direction === 'up') {
        if (r.cy < cur.cy - 1 && (r.bottom <= cur.top + 8 || Math.abs(r.cx - cur.cx) <= (cur.cy - r.cy))) {
          inDirection = true;
          primaryDist = Math.max(0, cur.top - r.bottom);
          if (primaryDist === 0) {
            primaryDist = cur.cy - r.cy;
          }
          perpDist = Math.abs(r.cx - cur.cx);
        }
      }

      if (!inDirection) {
        continue;
      }

      var score = primaryDist + (perpDist * 2.5);
      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
    }

    return best;
  }

  function safeFocus(el) {
    if (!el || typeof el.focus !== 'function') {
      return;
    }
    try {
      el.focus({ preventScroll: true });
    } catch (_err) {
      try {
        el.focus();
      } catch (_err2) {
        // Ignore focus errors
      }
    }
    if (typeof el.scrollIntoView === 'function') {
      try {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } catch (_err3) {
        try {
          el.scrollIntoView(false);
        } catch (_err4) {
          // Ignore scrollIntoView errors
        }
      }
    }
  }

  function safeBlur(el) {
    if (el && typeof el.blur === 'function') {
      try {
        el.blur();
      } catch (_err) {
        // Ignore blur errors
      }
    }
  }

  function toggleCheckbox(el, doc) {
    el.checked = !el.checked;
    var evt = null;
    if (typeof Event === 'function') {
      evt = new Event('change', { bubbles: true });
    } else if (doc && typeof doc.createEvent === 'function') {
      evt = doc.createEvent('Event');
      evt.initEvent('change', true, false);
    }
    if (evt && typeof el.dispatchEvent === 'function') {
      el.dispatchEvent(evt);
    }
  }

  function TizenNavController(options) {
    var opts = options || {};
    this._doc = opts.document || (typeof document !== 'undefined' ? document : null);
    this._win = opts.window || (typeof window !== 'undefined' ? window : root);
    this._getOpenModal = typeof opts.getOpenModal === 'function' ? opts.getOpenModal : null;
    this._isShowcaseLocked = typeof opts.isShowcaseLocked === 'function' ? opts.isShowcaseLocked : null;
    this._isExploring = typeof opts.isExploring === 'function' ? opts.isExploring : null;
    this._isSignalPathOpen = typeof opts.isSignalPathOpen === 'function' ? opts.isSignalPathOpen : null;
    this._isPlayerSwitcherOpen = typeof opts.isPlayerSwitcherOpen === 'function' ? opts.isPlayerSwitcherOpen : null;
    this._onConfirmExit = typeof opts.onConfirmExit === 'function' ? opts.onConfirmExit : null;
    this._idleClearMs = typeof opts.idleClearMs === 'number' && opts.idleClearMs > 0
      ? opts.idleClearMs
      : DEFAULT_IDLE_CLEAR_MS;

    this.enabled = opts.enabled !== undefined
      ? Boolean(opts.enabled)
      : Boolean(root.BluOSTV && root.BluOSTV.Platform && root.BluOSTV.Platform.isDpadOnly());

    this.focusModeActive = false;
    this._idleTimerId = null;
    this._exitSimTimerId = null;
    this._lastFocusedEl = null;
    this._exitDialogBound = false;

    if (this.enabled) {
      this._bindExitConfirmDialog();
      this.syncRemoteHints();
    }
  }

  TizenNavController.prototype._getElById = function (id) {
    if (!this._doc || typeof this._doc.getElementById !== 'function') {
      return null;
    }
    return this._doc.getElementById(id);
  };

  TizenNavController.prototype._setBodyFocusClass = function (active) {
    var body = this._doc && this._doc.body;
    if (!body || !body.classList) {
      return;
    }
    if (active) {
      body.classList.add('is-dpad-focus-mode');
    } else {
      body.classList.remove('is-dpad-focus-mode');
    }
  };

  TizenNavController.prototype._clearIdleTimer = function () {
    if (this._idleTimerId !== null) {
      clearTimeout(this._idleTimerId);
      this._idleTimerId = null;
    }
  };

  TizenNavController.prototype._resetIdleTimer = function () {
    var self = this;
    this._clearIdleTimer();
    if (!this.focusModeActive || this._getActiveModalEl()) {
      return;
    }
    this._idleTimerId = setTimeout(function () {
      self._idleTimerId = null;
      if (!self._getActiveModalEl()) {
        self.exitFocusMode();
      }
    }, this._idleClearMs);
    if (this._idleTimerId && typeof this._idleTimerId.unref === 'function') {
      this._idleTimerId.unref();
    }
  };

  TizenNavController.prototype._getActiveModalEl = function () {
    var exitDialog = this._getElById('exit-confirm-dialog');
    if (exitDialog && (exitDialog.open || hasAttr(exitDialog, 'open'))) {
      return exitDialog;
    }
    if (this._getOpenModal) {
      var modal = this._getOpenModal();
      if (modal) {
        return modal;
      }
    }
    var onboarding = this._getElById('onboarding-dialog');
    if (onboarding && (onboarding.open || hasAttr(onboarding, 'open'))) {
      return onboarding;
    }
    var settings = this._getElById('settings-dialog');
    if (settings && (settings.open || hasAttr(settings, 'open'))) {
      return settings;
    }
    return null;
  };

  TizenNavController.prototype.isExitConfirmOpen = function () {
    var dlg = this._getElById('exit-confirm-dialog');
    return Boolean(dlg && (dlg.open || hasAttr(dlg, 'open')));
  };

  TizenNavController.prototype._bindExitConfirmDialog = function () {
    if (this._exitDialogBound) {
      return;
    }
    var dlg = this._getElById('exit-confirm-dialog');
    if (!dlg) {
      return;
    }
    this._exitDialogBound = true;
    var self = this;

    var cancelBtn = this._getElById('btn-exit-cancel');
    if (cancelBtn && typeof cancelBtn.addEventListener === 'function') {
      cancelBtn.addEventListener('click', function () {
        self.closeExitConfirmDialog();
      });
    }

    var confirmBtn = this._getElById('btn-exit-confirm');
    if (confirmBtn && typeof confirmBtn.addEventListener === 'function') {
      confirmBtn.addEventListener('click', function () {
        self.confirmExitApp();
      });
    }

    if (typeof dlg.addEventListener === 'function') {
      dlg.addEventListener('close', function () {
        var note = self._getElById('exit-confirm-note');
        if (note) {
          note.hidden = true;
        }
        if (!self._getActiveModalEl() && !self.focusModeActive) {
          self._setBodyFocusClass(false);
        }
      });
    }
  };

  TizenNavController.prototype.openExitConfirmDialog = function () {
    if (!this.enabled) {
      return false;
    }
    this._bindExitConfirmDialog();
    var dlg = this._getElById('exit-confirm-dialog');
    if (!dlg) {
      return false;
    }
    this._clearIdleTimer();
    var note = this._getElById('exit-confirm-note');
    if (note) {
      note.hidden = true;
    }
    if (!dlg.open && !hasAttr(dlg, 'open')) {
      if (typeof dlg.showModal === 'function') {
        try {
          dlg.showModal();
        } catch (_err) {
          dlg.setAttribute('open', '');
        }
      } else if (typeof dlg.setAttribute === 'function') {
        dlg.setAttribute('open', '');
      }
    }
    this._setBodyFocusClass(true);
    var cancelBtn = this._getElById('btn-exit-cancel');
    if (cancelBtn) {
      safeFocus(cancelBtn);
      this._lastFocusedEl = cancelBtn;
    }
    return true;
  };

  TizenNavController.prototype.closeExitConfirmDialog = function () {
    if (this._exitSimTimerId !== null) {
      clearTimeout(this._exitSimTimerId);
      this._exitSimTimerId = null;
    }
    var dlg = this._getElById('exit-confirm-dialog');
    if (dlg && (dlg.open || hasAttr(dlg, 'open'))) {
      if (typeof dlg.close === 'function') {
        try {
          dlg.close();
        } catch (_err) {
          if (typeof dlg.removeAttribute === 'function') {
            dlg.removeAttribute('open');
          }
        }
      } else if (typeof dlg.removeAttribute === 'function') {
        dlg.removeAttribute('open');
      }
    }
    var note = this._getElById('exit-confirm-note');
    if (note) {
      note.hidden = true;
    }
    if (!this.focusModeActive) {
      this._setBodyFocusClass(false);
    }
  };

  TizenNavController.prototype.confirmExitApp = function () {
    var exited = false;
    if (this._onConfirmExit) {
      exited = Boolean(this._onConfirmExit());
    } else if (root.BluOSTV && root.BluOSTV.Platform && typeof root.BluOSTV.Platform.exitApp === 'function') {
      exited = Boolean(root.BluOSTV.Platform.exitApp(this._win));
    }
    if (exited) {
      return true;
    }
    // Simulated Tizen mode on desktop browser: show clear feedback then close
    var note = this._getElById('exit-confirm-note');
    if (note) {
      note.textContent = 'Simulated Tizen exit (on Samsung TV, the app closes here).';
      note.hidden = false;
    }
    var self = this;
    if (this._exitSimTimerId !== null) {
      clearTimeout(this._exitSimTimerId);
    }
    this._exitSimTimerId = setTimeout(function () {
      self._exitSimTimerId = null;
      self.closeExitConfirmDialog();
    }, 1500);
    if (this._exitSimTimerId && typeof this._exitSimTimerId.unref === 'function') {
      this._exitSimTimerId.unref();
    }
    return false;
  };

  TizenNavController.prototype.pickInitialFocusTarget = function () {
    if (!this._doc) {
      return null;
    }

    // 1. Explore Rabbit Hole drawer
    if (this._isExploring && this._isExploring()) {
      var exploreView = this._getElById('view-explore');
      var exploreItems = exploreView ? getFocusableElements(exploreView, this._win) : [];
      if (exploreItems.length > 0) {
        return exploreItems[0];
      }
      var exitLiveBtn = this._getElById('btn-explore-exit-live');
      if (exitLiveBtn && !exitLiveBtn.hidden) {
        return exitLiveBtn;
      }
    }

    // 2. Signal Path popover
    if (this._isSignalPathOpen && this._isSignalPathOpen()) {
      var formatBadge = this._getElById('audio-format-badge');
      if (formatBadge && !formatBadge.hidden) {
        return formatBadge;
      }
    }

    // 2b. Player Switcher popover
    if (this._isPlayerSwitcherOpen && this._isPlayerSwitcherOpen()) {
      var switcherPopover = this._getElById('player-switcher-popover');
      var switcherItems = switcherPopover ? getFocusableElements(switcherPopover, this._win) : [];
      if (switcherItems.length > 0) {
        return switcherItems[0];
      }
      var connPill = this._getElById('connection-pill');
      if (connPill && !connPill.hidden) {
        return connPill;
      }
    }

    // 3. Pure Showcase locked
    if (this._isShowcaseLocked && this._isShowcaseLocked()) {
      var showcaseBtn = this._getElById('btn-showcase-toggle');
      if (showcaseBtn && !showcaseBtn.hidden) {
        return showcaseBtn;
      }
    }

    // 4. First focusable item inside active stage view
    if (typeof this._doc.querySelector === 'function') {
      var activeView = this._doc.querySelector('.stage-view:not(.inactive)');
      if (activeView) {
        var viewItems = getFocusableElements(activeView, this._win);
        if (viewItems.length > 0) {
          return viewItems[0];
        }
      }

      // 5. Active tab in #stage-tabs (or first tab)
      var activeTab = this._doc.querySelector('#stage-tabs .stage-tab.is-active') ||
        this._doc.querySelector('#stage-tabs .stage-tab');
      if (activeTab && !isHiddenOrInertNode(activeTab, this._doc.body, this._win)) {
        return activeTab;
      }
    }

    // 6. Settings button fallback
    return this._getElById('btn-settings');
  };

  TizenNavController.prototype.enterFocusMode = function (explicitTarget) {
    if (!this.enabled) {
      return false;
    }
    var target = explicitTarget || this.pickInitialFocusTarget();
    if (!target) {
      return false;
    }
    this.focusModeActive = true;
    this._setBodyFocusClass(true);
    safeFocus(target);
    this._lastFocusedEl = target;
    this._resetIdleTimer();
    this.syncRemoteHints();
    return true;
  };

  TizenNavController.prototype.exitFocusMode = function () {
    this._clearIdleTimer();
    this.focusModeActive = false;
    if (!this._getActiveModalEl()) {
      this._setBodyFocusClass(false);
    }
    var active = this._doc && this._doc.activeElement;
    if (active && active !== (this._doc && this._doc.body)) {
      safeBlur(active);
    }
    this._lastFocusedEl = null;
    this.syncRemoteHints();
  };

  TizenNavController.prototype.syncRemoteHints = function () {
    if (!this.enabled || !this._doc || typeof this._doc.querySelector !== 'function') {
      return;
    }
    var hints = this._doc.querySelector('.remote-hints');
    if (!hints) {
      return;
    }
    var items = this.focusModeActive
      ? ['\u25B2\u25BC\u25C0\u25B6 Move', 'OK Activate', 'Back Done']
      : ['\u25C0/\u25B6 View', '\u25B2/\u25BC Scroll', 'OK Select'];
    while (hints.firstChild) {
      hints.removeChild(hints.firstChild);
    }
    for (var i = 0; i < items.length; i += 1) {
      var span = this._doc.createElement('span');
      span.textContent = items[i];
      hints.appendChild(span);
    }
  };

  TizenNavController.prototype._moveFocusInScope = function (scopeEl, direction) {
    var candidates = getFocusableElements(scopeEl, this._win);
    if (candidates.length === 0) {
      return false;
    }
    var active = this._doc && this._doc.activeElement;
    var current = (active && candidates.indexOf(active) !== -1) ? active : null;
    if (!current) {
      safeFocus(candidates[0]);
      this._lastFocusedEl = candidates[0];
      return true;
    }
    var next = findNextFocusable(current, direction, candidates);
    if (next) {
      safeFocus(next);
      this._lastFocusedEl = next;
      return true;
    }
    return false;
  };

  TizenNavController.prototype._handleExitConfirmKey = function (event) {
    var dir = getDirectionFromEvent(event);
    var cancelBtn = this._getElById('btn-exit-cancel');
    var confirmBtn = this._getElById('btn-exit-confirm');

    if (dir) {
      event.preventDefault();
      var active = this._doc && this._doc.activeElement;
      if (active === cancelBtn && confirmBtn) {
        safeFocus(confirmBtn);
        this._lastFocusedEl = confirmBtn;
      } else if (cancelBtn) {
        safeFocus(cancelBtn);
        this._lastFocusedEl = cancelBtn;
      }
      return true;
    }
    if (isBackEvent(event)) {
      event.preventDefault();
      this.closeExitConfirmDialog();
      return true;
    }
    if (isEnterEvent(event)) {
      event.preventDefault();
      var target = this._doc && this._doc.activeElement;
      if (target && typeof target.click === 'function') {
        target.click();
      }
      return true;
    }
    return true;
  };

  TizenNavController.prototype._handleModalKey = function (modalEl, event) {
    this._clearIdleTimer();
    this._setBodyFocusClass(true);

    var active = this._doc && this._doc.activeElement;
    var dir = getDirectionFromEvent(event);

    if (dir) {
      // Preserve text cursor movement on Left/Right inside text inputs and textareas
      if (isTextEditableElement(active) && (dir === 'left' || dir === 'right')) {
        return true;
      }
      // Preserve native select option cycling on Up/Down
      if (isSelectElement(active) && (dir === 'up' || dir === 'down')) {
        return true;
      }
      event.preventDefault();
      this._moveFocusInScope(modalEl, dir);
      return true;
    }

    if (isEnterEvent(event)) {
      if (isCheckboxElement(active)) {
        event.preventDefault();
        toggleCheckbox(active, this._doc);
        return true;
      }
      if (isTextEditableElement(active) || isSelectElement(active)) {
        // Allow native IME / dropdown activation
        return true;
      }
      if (active && typeof active.click === 'function' && active !== this._doc.body) {
        event.preventDefault();
        active.click();
        return true;
      }
      return true;
    }

    // Back inside Settings/Onboarding delegates back to AppController
    return false;
  };

  TizenNavController.prototype.handleKeyDown = function (event) {
    if (!this.enabled || !event) {
      return false;
    }

    // 1. Exit Confirmation Dialog always captures D-pad / Back / Enter
    if (this.isExitConfirmOpen()) {
      return this._handleExitConfirmKey(event);
    }

    // 2. Open Settings / Onboarding Modal: always-on scoped spatial navigation
    var modalEl = this._getActiveModalEl();
    if (modalEl) {
      return this._handleModalKey(modalEl, event);
    }

    var dir = getDirectionFromEvent(event);

    // 3. Main Stage — Lean-Back Mode (default)
    if (!this.focusModeActive) {
      if (isEnterEvent(event)) {
        event.preventDefault();
        this.enterFocusMode();
        return true;
      }
      // Arrows & Back fall through to AppController (exact same view switching / scroll / pop stack)
      return false;
    }

    // 4. Main Stage — Focus Mode (active after OK)
    this._resetIdleTimer();

    if (this._isPlayerSwitcherOpen && this._isPlayerSwitcherOpen()) {
      if (dir) {
        event.preventDefault();
        var activeSwitcher = this._getElById('player-switcher-popover');
        if (activeSwitcher) {
          this._moveFocusInScope(activeSwitcher, dir);
        }
        return true;
      }
      if (isBackEvent(event)) {
        // Delegate closing popover back to AppController
        return false;
      }
    }

    if (dir) {
      event.preventDefault();
      this._moveFocusInScope(this._doc && this._doc.body, dir);
      return true;
    }

    if (isBackEvent(event)) {
      event.preventDefault();
      this.exitFocusMode();
      return true;
    }

    if (isEnterEvent(event)) {
      var active = this._doc && this._doc.activeElement;
      // Preserve progress-bar Enter -> Play/Pause toggle in AppController
      if (active && active.id === 'progress-bar') {
        return false;
      }
      if (active && active !== (this._doc && this._doc.body) && typeof active.click === 'function') {
        event.preventDefault();
        active.click();
        if (active.id === 'connection-pill' && this._isPlayerSwitcherOpen && this._isPlayerSwitcherOpen()) {
          var openedPopover = this._getElById('player-switcher-popover');
          var openedItems = openedPopover ? getFocusableElements(openedPopover, this._win) : [];
          if (openedItems.length > 0) {
            safeFocus(openedItems[0]);
            this._lastFocusedEl = openedItems[0];
          }
        }
        return true;
      }
      return true;
    }

    return false;
  };

  TizenNavController.prototype.destroy = function () {
    this._clearIdleTimer();
    if (this._exitSimTimerId !== null) {
      clearTimeout(this._exitSimTimerId);
      this._exitSimTimerId = null;
    }
  };

  var TizenNav = {
    DEFAULT_IDLE_CLEAR_MS: DEFAULT_IDLE_CLEAR_MS,
    TizenNavController: TizenNavController,
    getFocusableElements: getFocusableElements,
    findNextFocusable: findNextFocusable
  };

  root.BluOSTV = root.BluOSTV || {};
  root.BluOSTV.TizenNav = TizenNav;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = TizenNav;
  }
})(typeof window !== 'undefined' ? window : globalThis);
