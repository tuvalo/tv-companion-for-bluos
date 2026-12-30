/**
 * @fileoverview Shared D-pad focus controller & exit confirmation modal for Samsung Tizen & Google TV / Android TV.
 *
 * Responsibilities:
 * - Stays completely dormant on LG webOS & desktop browsers (`Platform.isDpadOnly()` is false).
 * - Implements Proposal A (Direct Spatial Zones + Live Tabs + Auto-Fade Focus Ring):
 *   - No hidden OK-gated mode: arrows wake focus from idle and immediately move between
 *     Header Bar, Left Playback/Volume Controls, View Tabs, and Editorial Stage.
 *   - View Tabs switch live on Left/Right focus and cross smoothly into Left Controls past edge.
 *   - Vertical entry from Header/Left Controls lands on the already-active tab without switching.
 *   - Focus ring auto-fades after 15 seconds idle to protect OLED panels; any arrow wakes it.
 * - Keeps spatial arrow navigation always active inside open `<dialog>` modals
 *   (`#settings-dialog`, `#onboarding-dialog`, `#exit-confirm-dialog`) with Explicit Edit
 *   Mode for text inputs (locked `readOnly` + `inputmode="none"` until `OK` is pressed so
 *   on-screen keyboards never trap D-pad browsing) and free `Up`/`Down` past `<select>`.
 * - Manages `#exit-confirm-dialog` when Back is pressed at the root screen on D-pad TVs.
 *
 * Dependencies: Optional `BluOSTV.Platform`.
 * Exports: `window.BluOSTV.DpadNav` / `module.exports`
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

  function isTextInputControl(el) {
    if (!el || !el.tagName) {
      return false;
    }
    var tag = el.tagName.toLowerCase();
    var isDpadLocked = typeof el.getAttribute === 'function' && el.getAttribute('data-dpad-locked') === '1';
    if (el.disabled) {
      return false;
    }
    if (el.readOnly && !isDpadLocked) {
      return false;
    }
    if (tag === 'textarea') {
      return true;
    }
    if (tag === 'input') {
      var type = (el.type || 'text').toLowerCase();
      return Boolean(TEXT_INPUT_TYPES[type]);
    }
    return false;
  }

  function isTextareaControl(el) {
    return Boolean(el && el.tagName && el.tagName.toLowerCase() === 'textarea');
  }

  function lockInputElement(el) {
    if (!isTextInputControl(el)) {
      return false;
    }
    var alreadyLocked = typeof el.getAttribute === 'function' && el.getAttribute('data-dpad-locked') === '1';
    if (!alreadyLocked) {
      if (typeof el.getAttribute === 'function' && typeof el.setAttribute === 'function') {
        var existingMode = el.getAttribute('inputmode');
        if (existingMode !== null && existingMode !== '' && existingMode !== 'none') {
          el.setAttribute('data-dpad-orig-inputmode', existingMode);
        }
      }
      el.readOnly = true;
      if (typeof el.setAttribute === 'function') {
        el.setAttribute('readonly', '');
        el.setAttribute('inputmode', 'none');
        el.setAttribute('data-dpad-locked', '1');
      }
    }
    if (el.classList && typeof el.classList.remove === 'function') {
      el.classList.remove('is-dpad-editing');
    }
    return true;
  }

  function unlockInputElement(el) {
    if (!el) {
      return false;
    }
    el.readOnly = false;
    if (typeof el.removeAttribute === 'function') {
      el.removeAttribute('readonly');
      el.removeAttribute('data-dpad-locked');
      var origMode = typeof el.getAttribute === 'function' ? el.getAttribute('data-dpad-orig-inputmode') : null;
      if (origMode) {
        el.setAttribute('inputmode', origMode);
      } else {
        el.removeAttribute('inputmode');
      }
      el.removeAttribute('data-dpad-orig-inputmode');
    }
    if (el.classList && typeof el.classList.add === 'function') {
      el.classList.add('is-dpad-editing');
    }
    return true;
  }

  function lockInputsIn(containerEl, skipEl) {
    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    var dpadOnly = Boolean(Platform && typeof Platform.isDpadOnly === 'function' && Platform.isDpadOnly());
    if (!dpadOnly || !containerEl || typeof containerEl.querySelectorAll !== 'function') {
      return 0;
    }
    var nodes = containerEl.querySelectorAll('input, textarea');
    var count = 0;
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (!node || node === skipEl) {
        continue;
      }
      if (node.classList && typeof node.classList.contains === 'function' && node.classList.contains('is-dpad-editing')) {
        continue;
      }
      if (lockInputElement(node)) {
        count += 1;
      }
    }
    return count;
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

  function DpadNavController(options) {
    var opts = options || {};
    this._doc = opts.document || (typeof document !== 'undefined' ? document : null);
    this._win = opts.window || (typeof window !== 'undefined' ? window : root);
    this._getOpenModal = typeof opts.getOpenModal === 'function' ? opts.getOpenModal : null;
    this._isShowcaseLocked = typeof opts.isShowcaseLocked === 'function' ? opts.isShowcaseLocked : null;
    this._isExploring = typeof opts.isExploring === 'function' ? opts.isExploring : null;
    this._isSignalPathOpen = typeof opts.isSignalPathOpen === 'function' ? opts.isSignalPathOpen : null;
    this._isPlayerSwitcherOpen = typeof opts.isPlayerSwitcherOpen === 'function' ? opts.isPlayerSwitcherOpen : null;
    this._onSelectView = typeof opts.onSelectView === 'function' ? opts.onSelectView : null;
    this._onConfirmExit = typeof opts.onConfirmExit === 'function' ? opts.onConfirmExit : null;
    this._idleClearMs = typeof opts.idleClearMs === 'number' && opts.idleClearMs > 0
      ? opts.idleClearMs
      : DEFAULT_IDLE_CLEAR_MS;

    this.enabled = opts.enabled !== undefined
      ? Boolean(opts.enabled)
      : Boolean(root.BluOSTV && root.BluOSTV.Platform && root.BluOSTV.Platform.isDpadOnly());

    this.focusModeActive = false;
    this._stageScrollActive = false;
    this._idleTimerId = null;
    this._exitSimTimerId = null;
    this._lastFocusedEl = null;
    this._exitDialogBound = false;
    this._editingInput = null;
    this._boundFocusIn = null;
    this._boundFocusOut = null;
    this._boundImeHidden = null;

    if (this.enabled) {
      this._bindExitConfirmDialog();
      this._bindEditModeListeners();
      this.syncRemoteHints();
    }
  }

  DpadNavController.prototype._bindEditModeListeners = function () {
    var self = this;
    if (this._doc && typeof this._doc.addEventListener === 'function') {
      this._boundFocusIn = function (evt) {
        var target = evt && evt.target;
        if (!target || target === self._editingInput || !isTextInputControl(target)) {
          return;
        }
        var modal = self._getActiveModalEl();
        if (modal && modal.id !== 'exit-confirm-dialog') {
          lockInputElement(target);
        }
      };
      this._boundFocusOut = function (evt) {
        if (self._editingInput && evt && evt.target === self._editingInput) {
          self.exitInputEditMode(false);
        }
      };
      this._doc.addEventListener('focusin', this._boundFocusIn, true);
      this._doc.addEventListener('focusout', this._boundFocusOut, true);
    }
    if (this._win && typeof this._win.addEventListener === 'function') {
      this._boundImeHidden = function () {
        if (self._editingInput) {
          self.exitInputEditMode(true);
        }
      };
      this._win.addEventListener('bluos-ime-hidden', this._boundImeHidden);
    }
  };

  DpadNavController.prototype.isEditingInput = function () {
    return Boolean(this._editingInput);
  };

  DpadNavController.prototype.enterInputEditMode = function (el) {
    if (!isTextInputControl(el)) {
      return false;
    }
    if (this._editingInput && this._editingInput !== el) {
      this.exitInputEditMode(false);
    }
    this._editingInput = el;
    unlockInputElement(el);

    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    var openedNative = Boolean(Platform && typeof Platform.showNativeKeyboard === 'function' && Platform.showNativeKeyboard(this._win));
    if (!openedNative && typeof el.blur === 'function') {
      el.blur();
    }
    safeFocus(el);
    if (typeof el.setSelectionRange === 'function' && typeof el.value === 'string') {
      try {
        var len = el.value.length;
        el.setSelectionRange(len, len);
      } catch (_errSel) {
        // Ignore setSelectionRange errors on number/email inputs
      }
    }
    return true;
  };

  DpadNavController.prototype.exitInputEditMode = function (keepFocus) {
    var el = this._editingInput;
    if (!el) {
      return false;
    }
    this._editingInput = null;
    lockInputElement(el);

    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    var hidNative = Boolean(Platform && typeof Platform.hideNativeKeyboard === 'function' && Platform.hideNativeKeyboard(this._win));
    if (!hidNative && typeof el.blur === 'function') {
      el.blur();
    }
    if (keepFocus) {
      safeFocus(el);
    }
    return true;
  };

  DpadNavController.prototype._getElById = function (id) {
    if (!this._doc || typeof this._doc.getElementById !== 'function') {
      return null;
    }
    return this._doc.getElementById(id);
  };

  DpadNavController.prototype._setBodyFocusClass = function (active) {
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

  DpadNavController.prototype._clearIdleTimer = function () {
    if (this._idleTimerId !== null) {
      clearTimeout(this._idleTimerId);
      this._idleTimerId = null;
    }
  };

  DpadNavController.prototype._resetIdleTimer = function () {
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

  DpadNavController.prototype._getActiveModalEl = function () {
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

  DpadNavController.prototype.isExitConfirmOpen = function () {
    var dlg = this._getElById('exit-confirm-dialog');
    return Boolean(dlg && (dlg.open || hasAttr(dlg, 'open')));
  };

  DpadNavController.prototype._bindExitConfirmDialog = function () {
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

  DpadNavController.prototype.openExitConfirmDialog = function () {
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

  DpadNavController.prototype.closeExitConfirmDialog = function () {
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

  DpadNavController.prototype.confirmExitApp = function () {
    var exited = false;
    if (this._onConfirmExit) {
      exited = Boolean(this._onConfirmExit());
    } else if (root.BluOSTV && root.BluOSTV.Platform && typeof root.BluOSTV.Platform.exitApp === 'function') {
      exited = Boolean(root.BluOSTV.Platform.exitApp(this._win));
    }
    if (exited) {
      return true;
    }
    // Simulated exit on desktop browser: show clear feedback then close
    var note = this._getElById('exit-confirm-note');
    if (note) {
      note.textContent = 'Simulated TV exit (on TV, the app closes here).';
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

  function isStageTab(el) {
    return Boolean(el && el.classList && typeof el.classList.contains === 'function' && el.classList.contains('stage-tab'));
  }

  function isInsideContainer(el, container) {
    var cur = el;
    while (cur) {
      if (cur === container) {
        return true;
      }
      cur = cur.parentNode || null;
    }
    return false;
  }

  function getActiveStagePanel(doc, isExploring) {
    if (!doc) {
      return null;
    }
    if (isExploring && typeof doc.getElementById === 'function') {
      return doc.getElementById('view-explore');
    }
    if (typeof doc.querySelector === 'function') {
      return doc.querySelector('.stage-view:not(.inactive)');
    }
    return null;
  }

  function getActiveStageTab(doc, win) {
    if (!doc || typeof doc.querySelector !== 'function') {
      return null;
    }
    var tab = doc.querySelector('#stage-tabs .stage-tab.is-active') ||
      doc.querySelector('#stage-tabs .stage-tab');
    if (tab && !isHiddenOrInertNode(tab, doc.body, win)) {
      return tab;
    }
    return null;
  }

  function canScrollPanel(panel, direction) {
    if (!panel) {
      return false;
    }
    var scrollH = Number(panel.scrollHeight) || 0;
    var clientH = Number(panel.clientHeight) || 0;
    var scrollTop = Number(panel.scrollTop) || 0;
    if (direction === 'up') {
      return scrollTop > 2;
    }
    if (direction === 'down') {
      return scrollH > clientH + 4 && scrollTop + clientH < scrollH - 4;
    }
    return false;
  }

  function scrollStagePanel(panel, deltaPx) {
    if (!panel) {
      return false;
    }
    if (typeof panel.scrollBy === 'function') {
      try {
        panel.scrollBy({ top: deltaPx, behavior: 'smooth' });
        return true;
      } catch (_errScroll) {
        // Fall through to scrollTop increment
      }
    }
    panel.scrollTop = Math.max(0, (Number(panel.scrollTop) || 0) + deltaPx);
    return true;
  }

  DpadNavController.prototype.pickInitialFocusTarget = function () {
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
      var playBtn = this._getElById('btn-play-pause');
      if (playBtn && !playBtn.hidden && !isHiddenOrInertNode(playBtn, this._doc.body, this._win)) {
        return playBtn;
      }
      var showcaseBtn = this._getElById('btn-showcase-toggle');
      if (showcaseBtn && !showcaseBtn.hidden) {
        return showcaseBtn;
      }
    }

    // 4. Primary resting anchor: active View Tab
    var activeTab = getActiveStageTab(this._doc, this._win);
    if (activeTab) {
      return activeTab;
    }

    // 5. Fallback: first focusable inside active stage view, Play/Pause, or Settings
    var activeView = getActiveStagePanel(this._doc, false);
    if (activeView) {
      var viewItems = getFocusableElements(activeView, this._win);
      if (viewItems.length > 0) {
        return viewItems[0];
      }
    }

    var fallbackPlay = this._getElById('btn-play-pause');
    if (fallbackPlay && !fallbackPlay.hidden && !isHiddenOrInertNode(fallbackPlay, this._doc.body, this._win)) {
      return fallbackPlay;
    }
    return this._getElById('btn-settings');
  };

  DpadNavController.prototype.enterFocusMode = function (explicitTarget) {
    if (!this.enabled) {
      return false;
    }
    var target = explicitTarget || this.pickInitialFocusTarget();
    if (!target) {
      return false;
    }
    this._stageScrollActive = false;
    this.focusModeActive = true;
    this._setBodyFocusClass(true);
    safeFocus(target);
    this._lastFocusedEl = target;
    this._resetIdleTimer();
    this.syncRemoteHints();
    return true;
  };

  DpadNavController.prototype.exitFocusMode = function () {
    this._clearIdleTimer();
    this._stageScrollActive = false;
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

  DpadNavController.prototype.syncRemoteHints = function () {
    if (!this.enabled || !this._doc || typeof this._doc.querySelector !== 'function') {
      return;
    }
    var hints = this._doc.querySelector('.remote-hints');
    if (!hints) {
      return;
    }
    var items = ['\u25B2\u25BC\u25C0\u25B6 Navigate', 'OK Select', 'Back'];
    while (hints.firstChild) {
      hints.removeChild(hints.firstChild);
    }
    for (var i = 0; i < items.length; i += 1) {
      var span = this._doc.createElement('span');
      span.textContent = items[i];
      hints.appendChild(span);
    }
  };

  DpadNavController.prototype._focusEl = function (el) {
    if (!el) {
      return false;
    }
    this._stageScrollActive = false;
    safeFocus(el);
    this._lastFocusedEl = el;
    return true;
  };

  DpadNavController.prototype._handleStageDirection = function (direction) {
    var body = this._doc && this._doc.body;
    var allCandidates = getFocusableElements(body, this._win);
    var isExploring = Boolean(this._isExploring && this._isExploring());
    var stagePanel = getActiveStagePanel(this._doc, isExploring);
    var stageItems = stagePanel ? getFocusableElements(stagePanel, this._win) : [];
    var activeTab = !isExploring ? getActiveStageTab(this._doc, this._win) : null;
    var active = this._doc && this._doc.activeElement;
    var current = (active && allCandidates.indexOf(active) !== -1) ? active : null;

    // 1. Currently scrolling a prose-only stage view (no focus ring pinned to a tab)
    if (this._stageScrollActive && stagePanel) {
      if (direction === 'down') {
        scrollStagePanel(stagePanel, 220);
        return true;
      }
      if (direction === 'up') {
        if (canScrollPanel(stagePanel, 'up')) {
          scrollStagePanel(stagePanel, -220);
          return true;
        }
        if (activeTab) {
          return this._focusEl(activeTab);
        }
        this._stageScrollActive = false;
        return true;
      }
      // Left / Right leaves prose scrolling and crosses directly to neighboring zone
      var nonTabCandidates = allCandidates.filter(function (c) { return !isStageTab(c); });
      var anchorRef = activeTab || stagePanel;
      var crossedFromScroll = findNextFocusable(anchorRef, direction, nonTabCandidates);
      if (crossedFromScroll) {
        return this._focusEl(crossedFromScroll);
      }
      return true;
    }

    if (!current) {
      var initial = this.pickInitialFocusTarget();
      if (initial) {
        this._focusEl(initial);
      }
      return true;
    }

    // 2. Currently on a View Tab
    if (isStageTab(current)) {
      if (direction === 'left' || direction === 'right') {
        var nextTabOrControl = findNextFocusable(current, direction, allCandidates);
        if (!nextTabOrControl) {
          return true;
        }
        if (isStageTab(nextTabOrControl)) {
          this._focusEl(nextTabOrControl);
          if (!nextTabOrControl.classList || !nextTabOrControl.classList.contains('is-active')) {
            var targetViewId = typeof nextTabOrControl.getAttribute === 'function'
              ? (nextTabOrControl.getAttribute('data-view-id') || '')
              : '';
            if (this._onSelectView && targetViewId) {
              this._onSelectView(targetViewId);
            } else if (typeof nextTabOrControl.click === 'function') {
              nextTabOrControl.click();
            }
          }
          return true;
        }
        // Past leftmost/rightmost tab edge -> cross straight into Left Panel Controls
        return this._focusEl(nextTabOrControl);
      }
      if (direction === 'up') {
        var headerTarget = findNextFocusable(current, 'up', allCandidates);
        return headerTarget ? this._focusEl(headerTarget) : true;
      }
      if (direction === 'down') {
        if (stageItems.length > 0) {
          var firstStageItem = findNextFocusable(current, 'down', stageItems) || stageItems[0];
          return this._focusEl(firstStageItem);
        }
        if (canScrollPanel(stagePanel, 'down')) {
          this._stageScrollActive = true;
          safeBlur(current);
          this._lastFocusedEl = null;
          scrollStagePanel(stagePanel, 220);
          return true;
        }
        return true;
      }
    }

    // 3. Currently inside the active Stage Panel (Explore / Credits / Related / etc.)
    if (stagePanel && isInsideContainer(current, stagePanel)) {
      if (direction === 'up') {
        var upInStage = findNextFocusable(current, 'up', stageItems);
        if (upInStage) {
          return this._focusEl(upInStage);
        }
        if (canScrollPanel(stagePanel, 'up')) {
          scrollStagePanel(stagePanel, -220);
          return true;
        }
        if (activeTab) {
          return this._focusEl(activeTab);
        }
      } else if (direction === 'down') {
        var downInStage = findNextFocusable(current, 'down', stageItems);
        if (downInStage) {
          return this._focusEl(downInStage);
        }
        if (canScrollPanel(stagePanel, 'down')) {
          scrollStagePanel(stagePanel, 220);
          return true;
        }
        return true;
      } else {
        var sideInStage = findNextFocusable(current, direction, stageItems);
        if (sideInStage) {
          return this._focusEl(sideInStage);
        }
        var outsideStageCandidates = allCandidates.filter(function (c) { return !isStageTab(c); });
        var sideOutside = findNextFocusable(current, direction, outsideStageCandidates);
        return sideOutside ? this._focusEl(sideOutside) : true;
      }
    }

    // 4. Header Bar or Left Panel Controls (general 2D spatial movement)
    var next = findNextFocusable(current, direction, allCandidates);
    if (!next) {
      return true;
    }
    // Entering #stage-tabs from Header/Left Panel always lands on the ALREADY-active tab without switching views
    if (isStageTab(next) && activeTab) {
      return this._focusEl(activeTab);
    }
    return this._focusEl(next);
  };

  DpadNavController.prototype._moveFocusInScope = function (scopeEl, direction) {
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

  DpadNavController.prototype._handleExitConfirmKey = function (event) {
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

  DpadNavController.prototype._handleModalKey = function (modalEl, event) {
    this._clearIdleTimer();
    this._setBodyFocusClass(true);

    // Keep all non-editing text inputs locked so arrowing never triggers TV IME
    var lockNodes = typeof modalEl.querySelectorAll === 'function'
      ? modalEl.querySelectorAll('input, textarea')
      : [];
    for (var li = 0; li < lockNodes.length; li += 1) {
      if (lockNodes[li] && lockNodes[li] !== this._editingInput) {
        lockInputElement(lockNodes[li]);
      }
    }

    var active = this._doc && this._doc.activeElement;
    var dir = getDirectionFromEvent(event);

    // Back while editing exits edit mode WITHOUT closing Settings/Onboarding
    if (isBackEvent(event) && this._editingInput) {
      event.preventDefault();
      this.exitInputEditMode(true);
      return true;
    }

    if (dir) {
      if (this._editingInput && active === this._editingInput) {
        // Preserve text cursor movement on Left/Right inside actively edited field
        if (dir === 'left' || dir === 'right') {
          return true;
        }
        // On single-line inputs, Up/Down exits edit mode and moves focus smoothly
        if (!isTextareaControl(active)) {
          this.exitInputEditMode(false);
          event.preventDefault();
          this._moveFocusInScope(modalEl, dir);
          return true;
        }
        return true;
      }
      // Browsing mode: glide freely across all controls (including inputs & selects)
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
      if (isSelectElement(active)) {
        // Allow native TV dropdown picker on OK
        return true;
      }
      if (isTextInputControl(active)) {
        if (this._editingInput === active) {
          if (!isTextareaControl(active)) {
            event.preventDefault();
            this.exitInputEditMode(true);
            return true;
          }
          return true;
        }
        event.preventDefault();
        this.enterInputEditMode(active);
        return true;
      }
      if (active && typeof active.click === 'function' && active !== this._doc.body) {
        event.preventDefault();
        active.click();
        return true;
      }
      return true;
    }

    // Back inside Settings/Onboarding (when not editing) delegates back to AppController
    return false;
  };

  DpadNavController.prototype.handleKeyDown = function (event) {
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

    // 3. Player Switcher Popover scopes D-pad and delegates Back to close
    if (this._isPlayerSwitcherOpen && this._isPlayerSwitcherOpen()) {
      if (dir) {
        event.preventDefault();
        this.focusModeActive = true;
        this._setBodyFocusClass(true);
        this._resetIdleTimer();
        var activeSwitcher = this._getElById('player-switcher-popover');
        if (activeSwitcher) {
          this._moveFocusInScope(activeSwitcher, dir);
        }
        return true;
      }
      if (isBackEvent(event)) {
        return false;
      }
    }

    // 4. Proposal A — Direct Spatial Zones (zero OK gate; auto-fade ring wakes on any arrow)
    if (dir) {
      event.preventDefault();
      if (!this.focusModeActive) {
        this.focusModeActive = true;
        this._setBodyFocusClass(true);
        var anchor = this.pickInitialFocusTarget();
        if (anchor) {
          this._focusEl(anchor);
        }
      }
      this._resetIdleTimer();
      return this._handleStageDirection(dir);
    }

    if (isBackEvent(event)) {
      // Let AppController close Signal Path / Explore / Showcase on the 1st Back press
      if (
        (this._isSignalPathOpen && this._isSignalPathOpen()) ||
        (this._isExploring && this._isExploring()) ||
        (this._isShowcaseLocked && this._isShowcaseLocked())
      ) {
        return false;
      }
      if (this.focusModeActive || this._stageScrollActive) {
        event.preventDefault();
        this.exitFocusMode();
        return true;
      }
      // Root Back while ring is faded delegates to AppController -> Exit Confirmation dialog
      return false;
    }

    if (isEnterEvent(event)) {
      if (!this.focusModeActive) {
        event.preventDefault();
        this.enterFocusMode();
        return true;
      }
      this._resetIdleTimer();
      if (this._stageScrollActive) {
        var tabToRestore = getActiveStageTab(this._doc, this._win);
        if (tabToRestore) {
          event.preventDefault();
          this._focusEl(tabToRestore);
        }
        return true;
      }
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
            this._focusEl(openedItems[0]);
          }
        }
        return true;
      }
      return true;
    }

    return false;
  };

  DpadNavController.prototype.destroy = function () {
    this._clearIdleTimer();
    this._stageScrollActive = false;
    if (this._exitSimTimerId !== null) {
      clearTimeout(this._exitSimTimerId);
      this._exitSimTimerId = null;
    }
    if (this._doc && typeof this._doc.removeEventListener === 'function') {
      if (this._boundFocusIn) {
        this._doc.removeEventListener('focusin', this._boundFocusIn, true);
        this._boundFocusIn = null;
      }
      if (this._boundFocusOut) {
        this._doc.removeEventListener('focusout', this._boundFocusOut, true);
        this._boundFocusOut = null;
      }
    }
    if (this._win && typeof this._win.removeEventListener === 'function' && this._boundImeHidden) {
      this._win.removeEventListener('bluos-ime-hidden', this._boundImeHidden);
      this._boundImeHidden = null;
    }
    this._editingInput = null;
  };

  var DpadNav = {
    DEFAULT_IDLE_CLEAR_MS: DEFAULT_IDLE_CLEAR_MS,
    DpadNavController: DpadNavController,
    getFocusableElements: getFocusableElements,
    findNextFocusable: findNextFocusable,
    lockInputsIn: lockInputsIn
  };

  root.BluOSTV = root.BluOSTV || {};
  root.BluOSTV.DpadNav = DpadNav;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = DpadNav;
  }
})(typeof window !== 'undefined' ? window : globalThis);
