/**
 * @fileoverview Settings modal controller, form serialization, auto-save, and API key verification UI.
 *
 * Responsibilities:
 * - Binds the Settings `<dialog>` backdrop/close fallback, form change/input auto-save
 *   (with IPv4 mid-keystroke guard), LAN `/24` manual scan, debug log export, cache
 *   clear, settings reset, and LG webOS Dev Mode renewal trigger.
 * - Populates and reads form inputs back into nested `AppSettings` patches.
 * - Debounces live API key validation for Gemini, ListenBrainz, and TheAudioDB and renders
 *   diagnostic HTTP reports when a key fails verification.
 *
 * Dependencies: `UIManager` (attached via `BluOSTV.UISettings.attach`).
 * Exports: `window.BluOSTV.UISettings` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  function isDemoModeAvailable() {
    return Boolean(root.BluOSTV && root.BluOSTV.MockBluOS);
  }

  function isWebDemoRuntime() {
    return typeof document !== 'undefined' &&
      document.body &&
      document.body.classList &&
      document.body.classList.contains('is-web-demo');
  }

  function isNonWebOSTvRuntime() {
    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    var isTizen = Boolean(Platform && typeof Platform.isTizen === 'function' && Platform.isTizen());
    var isAndroidTV = Boolean(Platform && typeof Platform.isAndroidTV === 'function' && Platform.isAndroidTV());
    return isTizen || isAndroidTV;
  }

  function syncViewChipCheckedClasses(scope) {
    var doc = scope || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.querySelectorAll !== 'function') {
      return;
    }
    var chips = doc.querySelectorAll('.view-chip');
    for (var i = 0; i < chips.length; i += 1) {
      var chip = chips[i];
      var input = typeof chip.querySelector === 'function' ? chip.querySelector('.view-chip-input') : null;
      if (chip && chip.classList && input) {
        chip.classList.toggle('is-checked', Boolean(input.checked));
      }
    }
  }

  function bindSettingsDialogBackdropAndClose(self, dialog, byId) {
    // Mandatory fallback for browsers without native <dialog closedby="any">
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      dialog.addEventListener('click', function (event) {
        if (event.target !== dialog) {
          return;
        }
        var rect = dialog.getBoundingClientRect();
        var isDialogContent = (
          rect.top <= event.clientY &&
          event.clientY <= rect.top + rect.height &&
          rect.left <= event.clientX &&
          event.clientX <= rect.left + rect.width
        );
        if (isDialogContent) {
          return;
        }
        dialog.close();
      });
    }

    dialog.addEventListener('close', function () {
      Object.keys(self._apiKeyVerifyTimers).forEach(function (k) {
        clearTimeout(self._apiKeyVerifyTimers[k]);
        delete self._apiKeyVerifyTimers[k];
      });
      self._flushPendingAutoSave();
      if (typeof self._handlers.onSettingsClosed === 'function') {
        self._handlers.onSettingsClosed();
      }
    });

    var closeBtn = byId('btn-close-settings');
    if (closeBtn) {
      closeBtn.addEventListener('click', function () {
        self.closeSettingsModal();
      });
    }
  }

  function bindSettingsFormListeners(self, byId) {
    var settingsForm = byId('settings-form');
    if (!settingsForm) {
      return;
    }

    settingsForm.addEventListener('submit', function (event) {
      event.preventDefault();
      self._flushPendingAutoSave(true);
    });

    settingsForm.addEventListener('change', function (event) {
      self._settingsDirty = true;
      self._clearAutoSaveTimer();
      var targetId = event && event.target ? event.target.id : '';
      if (targetId === 'set-bluos-ip') {
        var ipVal = String(event.target.value || '').trim();
        if (ipVal && !/^(\d{1,3}\.){3}\d{1,3}$/.test(ipVal)) {
          self.setSettingsFeedback('Enter a valid IPv4 address (e.g. 192.168.1.50).', true);
          return;
        }
      }
      if (event && event.target && event.target.classList && event.target.classList.contains('view-chip-input')) {
        syncViewChipCheckedClasses(settingsForm);
      }
      self._submitSettingsForm({ isAutoSave: true });
      if (targetId === 'set-gemini-key' || targetId === 'set-gemini-model') {
        self.verifyApiKeyField('gemini', 0);
      } else if (targetId === 'set-listenbrainz-token') {
        self.verifyApiKeyField('listenbrainz', 0);
      } else if (targetId === 'set-audiodb-key') {
        self.verifyApiKeyField('audiodb', 0);
      }
    });

    settingsForm.addEventListener('input', function (event) {
      var target = event && event.target;
      if (!target) {
        return;
      }
      var tag = String(target.tagName || '').toLowerCase();
      var type = String(target.type || '').toLowerCase();
      if (tag === 'select' || type === 'checkbox' || type === 'radio') {
        return;
      }
      self._settingsDirty = true;
      self._scheduleAutoSave(target);
    });
  }

  function bindSettingsActionButtons(self, byId) {
    var sendDebugBtn = byId('btn-send-debug-log');
    if (sendDebugBtn) {
      sendDebugBtn.addEventListener('click', function () {
        if (typeof self._handlers.onSendDebugLog !== 'function') {
          return;
        }
        sendDebugBtn.disabled = true;
        self.setSettingsFeedback('Sending debug log...', false);
        Promise.resolve(self._handlers.onSendDebugLog())
          .then(function (res) {
            if (res && res.ok) {
              var savedTo = res.file || res.latestFile || 'logs/latest.json';
              self.setSettingsFeedback('Debug log saved: ' + savedTo, false);
            } else {
              var errMsg = (res && res.error) ? res.error : 'Server rejected debug log.';
              self.setSettingsFeedback('Failed to send debug log: ' + errMsg, true);
            }
          })
          .catch(function (err) {
            self.setSettingsFeedback('Failed to send debug log: ' + ((err && err.message) || 'Unknown error'), true);
          })
          .finally(function () {
            sendDebugBtn.disabled = false;
          });
      });
    }

    var clearCacheBtn = byId('btn-clear-cache');
    if (clearCacheBtn) {
      clearCacheBtn.addEventListener('click', function () {
        if (typeof self._handlers.onClearCache !== 'function') {
          return;
        }
        clearCacheBtn.disabled = true;
        self.setSettingsFeedback('Clearing cached metadata...', false);
        Promise.resolve(self._handlers.onClearCache())
          .then(function () {
            self.setSettingsFeedback('Metadata cache cleared.', false);
          })
          .catch(function () {
            self.setSettingsFeedback('Failed to clear metadata cache.', true);
          })
          .finally(function () {
            clearCacheBtn.disabled = false;
          });
      });
    }

    var resetBtn = byId('btn-reset-settings');
    if (resetBtn) {
      resetBtn.addEventListener('click', function () {
        self._clearAutoSaveTimer();
        self._settingsDirty = false;
        if (typeof self._handlers.onResetSettings === 'function') {
          var defaults = self._handlers.onResetSettings();
          self.populateSettingsForm(defaults);
          self.refreshSettingsOnboardingBanner(defaults);
          self.verifyAllApiKeys();
          self.setSettingsFeedback('Settings reset to defaults.', false);
        }
      });
    }

    var scanBtn = byId('btn-scan-lan');
    if (scanBtn) {
      scanBtn.addEventListener('click', function () {
        self._runManualScan();
      });
    }

    var renewBtn = byId('btn-renew-webos');
    if (renewBtn) {
      renewBtn.addEventListener('click', function () {
        if (typeof self._handlers.onRenewWebOS === 'function') {
          var tokenInput = byId('set-lg-token');
          var tokenVal = tokenInput ? tokenInput.value.trim() : '';
          self.setRenewalStatus({ ok: false, message: 'Sending renewal request...' });
          Promise.resolve(self._handlers.onRenewWebOS(tokenVal)).then(function (status) {
            self.setRenewalStatus(status);
            self.refreshSettingsOnboardingBanner();
          });
        }
      });
    }

    var launchBannerBtn = byId('btn-launch-onboarding-banner');
    if (launchBannerBtn) {
      launchBannerBtn.addEventListener('click', function () {
        self.closeSettingsModal();
        if (typeof self.openOnboardingWizard === 'function') {
          self.openOnboardingWizard({ startAtFirstMissing: true });
        }
      });
    }

    var dismissBannerBtn = byId('btn-dismiss-onboarding-banner');
    if (dismissBannerBtn) {
      dismissBannerBtn.addEventListener('click', function () {
        if (typeof self._handlers.onSaveSettings === 'function') {
          self._handlers.onSaveSettings({ onboarding: { bannerDismissed: true } });
        }
        var bannerEl = byId('settings-onboarding-banner');
        if (bannerEl) {
          bannerEl.hidden = true;
        }
      });
    }

    var runWizardBtn = byId('btn-run-onboarding-wizard');
    if (runWizardBtn) {
      runWizardBtn.addEventListener('click', function () {
        self.closeSettingsModal();
        if (typeof self.openOnboardingWizard === 'function') {
          self.openOnboardingWizard({ stepIndex: 0 });
        }
      });
    }
  }

  /**
   * Attaches Settings modal prototype methods onto `UIManager`.
   */
  function attach(UIManager, helpers) {
    var h = helpers || {};
    var byId = h.byId;

    UIManager.prototype._applySettingsPlatformUI = function () {
      var nonWebOS = isNonWebOSTvRuntime();
      var legend = byId('settings-system-legend');
      if (legend && nonWebOS) {
        legend.textContent = '5. System & Maintenance';
      }
      if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        var renewalRows = document.querySelectorAll('.settings-renewal-row');
        for (var i = 0; i < renewalRows.length; i += 1) {
          renewalRows[i].hidden = nonWebOS;
        }
      }
      var renewalStatus = byId('webos-renewal-status');
      if (renewalStatus && nonWebOS) {
        renewalStatus.hidden = true;
      }
    };

    UIManager.prototype._bindSettingsDialog = function () {
      var dialog = byId('settings-dialog');
      if (!dialog) {
        return;
      }
      bindSettingsDialogBackdropAndClose(this, dialog, byId);
      bindSettingsFormListeners(this, byId);
      bindSettingsActionButtons(this, byId);
      this._applySettingsPlatformUI();
    };

    UIManager.prototype.isSettingsOpen = function () {
      var dialog = byId('settings-dialog');
      return Boolean(dialog && dialog.open);
    };

    UIManager.prototype.isSettingsDirty = function () {
      return Boolean(this._settingsDirty || this._autoSaveTimer !== null);
    };

    UIManager.prototype.openSettingsModal = function (options) {
      var dialog = byId('settings-dialog');
      if (!dialog) {
        return;
      }
      if (typeof this.closeSignalPathPopover === 'function') {
        this.closeSignalPathPopover();
      }
      if (typeof this.closePlayerSwitcherPopover === 'function') {
        this.closePlayerSwitcherPopover();
      }
      this._settingsDirty = false;
      // When opened via pointer, blur the trigger before showModal() so <dialog> does not
      // restore focus onto #btn-settings on close and later light up on remote Left/Right.
      if (options && options.openedByPointer) {
        var settingsBtn = byId('btn-settings');
        var activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        if (settingsBtn && activeEl === settingsBtn && typeof settingsBtn.blur === 'function') {
          settingsBtn.blur();
        }
      }
      var currentSettings = typeof this._handlers.getSettings === 'function'
        ? this._handlers.getSettings()
        : (root.BluOSTV.Config ? root.BluOSTV.Config.loadSettings() : {});

      this.populateSettingsForm(currentSettings);
      this._applySettingsPlatformUI();
      this.refreshSettingsOnboardingBanner(currentSettings);
      this.verifyAllApiKeys();
      this.setSettingsFeedback('', false);

      if (typeof this._handlers.getRenewalStatus === 'function' && !isNonWebOSTvRuntime()) {
        this.setRenewalStatus(this._handlers.getRenewalStatus());
      }
      if (typeof this._handlers.getDiagnosticsSummary === 'function') {
        this.setDiagnosticsSummary(this._handlers.getDiagnosticsSummary());
      }

      if (root.BluOSTV && root.BluOSTV.DpadNav && typeof root.BluOSTV.DpadNav.lockInputsIn === 'function') {
        root.BluOSTV.DpadNav.lockInputsIn(dialog);
      }

      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }
    };

    UIManager.prototype.closeSettingsModal = function () {
      var dialog = byId('settings-dialog');
      if (dialog && dialog.open) {
        if (typeof dialog.close === 'function') {
          dialog.close();
        } else {
          dialog.removeAttribute('open');
        }
      }
    };

    UIManager.prototype._clearAutoSaveTimer = function () {
      if (this._autoSaveTimer !== null) {
        clearTimeout(this._autoSaveTimer);
        this._autoSaveTimer = null;
      }
    };

    UIManager.prototype._scheduleAutoSave = function (targetEl) {
      var self = this;
      this._clearAutoSaveTimer();
      var targetId = targetEl && targetEl.id ? targetEl.id : '';
      var rawVal = targetEl ? String(targetEl.value || '').trim() : '';

      // Do not trigger BluOS reconnects mid-keystroke while typing an incomplete IPv4 address
      if (targetId === 'set-bluos-ip' && rawVal !== '' && !/^(\d{1,3}\.){3}\d{1,3}$/.test(rawVal)) {
        this.setSettingsFeedback('Typing IP address — will auto-save when complete.', false);
        return;
      }

      if (targetId === 'set-gemini-key') {
        this.verifyApiKeyField('gemini', 800);
      } else if (targetId === 'set-listenbrainz-token') {
        this._syncDependentSettingsState();
        this.verifyApiKeyField('listenbrainz', 800);
      } else if (targetId === 'set-audiodb-key') {
        this.verifyApiKeyField('audiodb', 800);
      }

      this.setSettingsFeedback('Saving changes...', false);
      this._autoSaveTimer = setTimeout(function () {
        self._autoSaveTimer = null;
        self._submitSettingsForm({ isAutoSave: true });
      }, 700);
    };

    UIManager.prototype._renderApiKeyDebugLog = function () {
      var wrap = byId('api-key-debug-wrap');
      var logEl = byId('api-key-debug-log');
      if (!wrap || !logEl) {
        return;
      }
      var keys = Object.keys(this._apiKeyDebugReports || {});
      var reports = [];
      for (var i = 0; i < keys.length; i += 1) {
        var report = this._apiKeyDebugReports[keys[i]];
        if (report) {
          reports.push(report);
        }
      }
      if (reports.length === 0) {
        logEl.textContent = '';
        wrap.hidden = true;
        return;
      }
      logEl.textContent = reports.join('\n\n========================================\n\n');
      wrap.hidden = false;
    };

    UIManager.prototype.setApiKeyStatus = function (provider, state, message, debugText) {
      var statusMap = {
        gemini: 'status-gemini-key',
        listenbrainz: 'status-listenbrainz-token',
        audiodb: 'status-audiodb-key'
      };
      var statusEl = statusMap[provider] ? byId(statusMap[provider]) : null;
      if (statusEl) {
        statusEl.textContent = message || '';
        statusEl.classList.remove('is-checking', 'is-valid', 'is-invalid');
        if (state === 'checking') {
          statusEl.classList.add('is-checking');
        } else if (state === 'valid') {
          statusEl.classList.add('is-valid');
        } else if (state === 'invalid') {
          statusEl.classList.add('is-invalid');
        }
      }

      if (state === 'invalid' && debugText) {
        this._apiKeyDebugReports[provider] = String(debugText);
      } else {
        delete this._apiKeyDebugReports[provider];
      }
      this._renderApiKeyDebugLog();
    };

    UIManager.prototype.verifyApiKeyField = function (provider, delayMs) {
      var self = this;
      var inputMap = {
        gemini: 'set-gemini-key',
        listenbrainz: 'set-listenbrainz-token',
        audiodb: 'set-audiodb-key'
      };
      var inputId = inputMap[provider];
      var inputEl = inputId ? byId(inputId) : null;
      if (!inputEl) {
        return;
      }

      if (this._apiKeyVerifyTimers[provider]) {
        clearTimeout(this._apiKeyVerifyTimers[provider]);
        delete this._apiKeyVerifyTimers[provider];
      }

      var token = (this._apiKeyVerifyTokens[provider] || 0) + 1;
      this._apiKeyVerifyTokens[provider] = token;
      var key = String(inputEl.value || '').trim();

      if (!key) {
        this.setApiKeyStatus(
          provider,
          'empty',
          provider === 'audiodb' ? 'Skipped (blank disables TheAudioDB)' : '',
          ''
        );
        return;
      }

      if (typeof this._handlers.onValidateApiKey !== 'function') {
        return;
      }

      this.setApiKeyStatus(provider, 'checking', provider === 'listenbrainz' ? 'Verifying token...' : 'Verifying key...', '');

      var runCheck = function () {
        delete self._apiKeyVerifyTimers[provider];
        var modelEl = byId('set-gemini-model');
        var opts = provider === 'gemini' && modelEl ? { model: String(modelEl.value || '').trim() } : {};
        Promise.resolve(self._handlers.onValidateApiKey(provider, key, opts))
          .then(function (res) {
            if (self._apiKeyVerifyTokens[provider] !== token || !res) {
              return;
            }
            self.setApiKeyStatus(
              provider,
              res.state || (res.ok ? 'valid' : 'invalid'),
              res.message || '',
              res.debugText || ''
            );
          })
          .catch(function (err) {
            if (self._apiKeyVerifyTokens[provider] !== token) {
              return;
            }
            var errDebug = '[' + String(provider).toUpperCase() + ' Verification Exception]\n' +
              (err && err.stack ? err.stack : (err && err.message ? err.message : String(err)));
            if (typeof console !== 'undefined' && typeof console.error === 'function') {
              console.error(errDebug);
            }
            self.setApiKeyStatus(provider, 'invalid', '\u2717 Could not verify key', errDebug);
          });
      };

      if (delayMs && delayMs > 0) {
        this._apiKeyVerifyTimers[provider] = setTimeout(runCheck, delayMs);
      } else {
        runCheck();
      }
    };

    UIManager.prototype.verifyAllApiKeys = function () {
      this.verifyApiKeyField('gemini', 0);
      this.verifyApiKeyField('listenbrainz', 0);
      this.verifyApiKeyField('audiodb', 0);
    };

    UIManager.prototype._flushPendingAutoSave = function (force) {
      var hadPending = this._autoSaveTimer !== null || this._settingsDirty;
      this._clearAutoSaveTimer();
      if (!force && !hadPending) {
        return;
      }
      this._submitSettingsForm({ isAutoSave: true });
    };

    UIManager.prototype.populateSettingsForm = function (settings) {
      this._clearAutoSaveTimer();
      this._settingsDirty = false;
      var s = settings || {};
      var bluos = s.bluos || {};
      var apis = s.apis || {};
      var ui = s.ui || {};
      var webos = s.webos || {};
      var demo = s.demo || {};

      var setVal = function (id, val) {
        var node = byId(id);
        if (node) {
          node.value = val !== undefined && val !== null ? String(val) : '';
        }
      };
      var setChecked = function (id, flag) {
        var node = byId(id);
        if (node) {
          node.checked = Boolean(flag);
        }
      };

      setVal('set-bluos-ip', bluos.ip || '');
      setVal('set-bluos-port', bluos.port || 11000);
      setVal('set-bluos-hostname', bluos.hostname || '');
      this.renderSettingsPlayersList(bluos.knownPlayers, bluos);
      setChecked('set-auto-scan', bluos.enableAutoSubnetScan !== false);
      setChecked('set-playback-controls', bluos.enablePlaybackControls !== false);
      var volControlsEnabled = bluos.enableVolumeControls !== false;
      setChecked('set-volume-controls', volControlsEnabled);
      setVal('set-volume-step', bluos.volumeStep || 3);
      this._syncDependentSettingsState();
      var demoRow = byId('setting-row-demo-mode');
      var demoAvailable = isDemoModeAvailable();
      if (demoRow) {
        demoRow.hidden = !demoAvailable || isWebDemoRuntime();
      }
      setChecked('set-demo-mode', demoAvailable ? Boolean(demo.enabled) : false);

      setVal('set-cycle-interval', ui.autoCycleIntervalSeconds || 20);
      var oledLayout = (ui.oledLayoutMode === 'left' || ui.oledLayoutMode === 'right') ? ui.oledLayoutMode : 'auto';
      setVal('set-oled-layout', oledLayout);
      setVal('set-oled-mirror-interval', ui.oledMirrorIntervalMinutes || 15);
      var idleDimSec = (typeof ui.showcaseIdleDimSeconds === 'number' && Number.isFinite(ui.showcaseIdleDimSeconds))
        ? ui.showcaseIdleDimSeconds
        : 30;
      setVal('set-showcase-idle-dim', idleDimSec);
      var signalPathTimeoutSec = (typeof ui.signalPathTimeoutSeconds === 'number' && Number.isFinite(ui.signalPathTimeoutSeconds) && ui.signalPathTimeoutSeconds >= 0)
        ? ui.signalPathTimeoutSeconds
        : 20;
      setVal('set-signal-path-timeout', signalPathTimeoutSec);
      setChecked('set-keep-screen-awake', ui.keepScreenAwake !== false);
      var keepAwakeMins = (typeof ui.keepScreenAwakeMinutes === 'number' && Number.isFinite(ui.keepScreenAwakeMinutes) && ui.keepScreenAwakeMinutes >= 0)
        ? ui.keepScreenAwakeMinutes
        : 30;
      setVal('set-keep-screen-awake-minutes', keepAwakeMins);
      this._syncDependentSettingsState();
      setChecked('set-progress-playhead-dot', Boolean(ui.progressPlayheadDot));
      setChecked('set-adaptive-accent-color', ui.adaptiveAccentColor !== false);
      var adaptiveMode = ui.adaptiveAccentMode === 'legacy' ? 'legacy' : 'vibrant';
      setVal('set-adaptive-accent-mode', adaptiveMode);
      this._syncDependentSettingsState();
      setChecked('set-showcase-album-rotation', ui.showcaseAlbumRotation !== false);
      setChecked('set-showcase-ambient-whisper', ui.showcaseAmbientWhisper !== false);

      var enabledViews = ui.enabledViews || {};
      setChecked('set-enable-lyrics', enabledViews.lyrics !== false);
      setChecked('set-enable-credits', enabledViews.credits !== false);
      setChecked('set-enable-anecdotes', enabledViews.anecdotes !== false);
      setChecked('set-enable-album', enabledViews.album !== false);
      setChecked('set-enable-tracklist', enabledViews.tracklist !== false);
      setChecked('set-enable-artist', enabledViews.artist !== false);
      setChecked('set-enable-gallery', enabledViews.gallery !== false);
      setChecked('set-enable-related', enabledViews.related !== false);
      syncViewChipCheckedClasses(typeof document !== 'undefined' ? document : null);

      setVal('set-gemini-key', apis.geminiApiKey || '');
      setVal('set-gemini-model', apis.geminiModel || 'gemini-helium');
      setVal('set-listenbrainz-token', apis.listenbrainzToken || '');
      setChecked('set-listenbrainz-scrobble', Boolean(apis.enableListenBrainzScrobble));
      setVal('set-audiodb-key', typeof apis.theAudioDbApiKey === 'string' ? apis.theAudioDbApiKey : '123');
      setChecked('set-related-blurbs', apis.enableRelatedBlurbs !== false);
      setChecked('set-gemini-search-grounding', apis.enableGeminiSearchGrounding !== false);
      setVal('set-lg-token', webos.lgDevSessionToken || '');
      this._syncDependentSettingsState();
    };

    UIManager.prototype._syncDependentSettingsState = function () {
      var volToggle = byId('set-volume-controls');
      var volStepInput = byId('set-volume-step');
      var volStepWrap = byId('volume-step-wrap');
      if (volStepInput) {
        var volEnabled = !volToggle || volToggle.checked;
        volStepInput.disabled = !volEnabled;
        if (volStepWrap) {
          volStepWrap.classList.toggle('is-dimmed', !volEnabled);
        }
      }

      var oledSelect = byId('set-oled-layout');
      var oledMirrorInput = byId('set-oled-mirror-interval');
      var oledMirrorWrap = byId('oled-mirror-metric');
      if (oledMirrorInput && oledSelect) {
        var isAuto = oledSelect.value === 'auto';
        oledMirrorInput.disabled = !isAuto;
        if (oledMirrorWrap) {
          oledMirrorWrap.classList.toggle('is-dimmed', !isAuto);
        }
      }

      var keepAwakeToggle = byId('set-keep-screen-awake');
      var keepAwakeMinsInput = byId('set-keep-screen-awake-minutes');
      var keepAwakeMinsWrap = byId('keep-awake-minutes-wrap');
      if (keepAwakeMinsInput) {
        var keepAwakeEnabled = !keepAwakeToggle || keepAwakeToggle.checked;
        keepAwakeMinsInput.disabled = !keepAwakeEnabled;
        if (keepAwakeMinsWrap) {
          keepAwakeMinsWrap.classList.toggle('is-dimmed', !keepAwakeEnabled);
        }
      }

      var adaptiveToggle = byId('set-adaptive-accent-color');
      var adaptiveModeSelect = byId('set-adaptive-accent-mode');
      var adaptiveModeWrap = byId('adaptive-accent-mode-wrap');
      if (adaptiveModeSelect) {
        var adaptiveEnabled = !adaptiveToggle || adaptiveToggle.checked;
        adaptiveModeSelect.disabled = !adaptiveEnabled;
        if (adaptiveModeWrap) {
          adaptiveModeWrap.classList.toggle('is-dimmed', !adaptiveEnabled);
        }
      }

      var lbTokenInput = byId('set-listenbrainz-token');
      var lbScrobbleToggle = byId('set-listenbrainz-scrobble');
      var lbScrobbleRow = byId('listenbrainz-scrobble-row');
      if (lbScrobbleToggle && lbTokenInput) {
        var hasLbToken = Boolean(String(lbTokenInput.value || '').trim());
        lbScrobbleToggle.disabled = !hasLbToken;
        if (lbScrobbleRow) {
          lbScrobbleRow.classList.toggle('is-dimmed', !hasLbToken);
        }
      }
    };

    UIManager.prototype._submitSettingsForm = function (options) {
      var opts = options || {};
      this._clearAutoSaveTimer();
      var getVal = function (id) {
        var node = byId(id);
        return node ? String(node.value || '').trim() : '';
      };
      var getChecked = function (id) {
        var node = byId(id);
        return Boolean(node && node.checked);
      };

      var portNum = Number(getVal('set-bluos-port'));
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        this.setSettingsFeedback('Port must be a valid integer between 1 and 65535.', true);
        return;
      }

      var cycleSec = Number(getVal('set-cycle-interval'));
      if (!Number.isFinite(cycleSec) || cycleSec < 3) {
        cycleSec = 20;
      }

      var volumeStep = Number(getVal('set-volume-step'));
      if (!Number.isFinite(volumeStep) || volumeStep < 1) {
        volumeStep = 3;
      }
      volumeStep = Math.min(25, Math.round(volumeStep));

      var rawOledLayout = getVal('set-oled-layout');
      var oledLayoutMode = (rawOledLayout === 'left' || rawOledLayout === 'right') ? rawOledLayout : 'auto';
      this._syncDependentSettingsState();

      var rawAdaptiveMode = getVal('set-adaptive-accent-mode');
      var adaptiveAccentMode = rawAdaptiveMode === 'legacy' ? 'legacy' : 'vibrant';
      this._syncDependentSettingsState();

      var oledMirrorMinutes = Number(getVal('set-oled-mirror-interval'));
      if (!Number.isFinite(oledMirrorMinutes) || oledMirrorMinutes < 1) {
        oledMirrorMinutes = 15;
      }
      oledMirrorMinutes = Math.min(240, Math.round(oledMirrorMinutes));

      var rawShowcaseDim = getVal('set-showcase-idle-dim');
      var showcaseIdleDimSeconds = rawShowcaseDim === '' ? 30 : Number(rawShowcaseDim);
      if (!Number.isFinite(showcaseIdleDimSeconds) || showcaseIdleDimSeconds < 0) {
        showcaseIdleDimSeconds = 30;
      }
      showcaseIdleDimSeconds = Math.min(300, Math.round(showcaseIdleDimSeconds));

      var rawSignalPathTimeout = getVal('set-signal-path-timeout');
      var signalPathTimeoutSeconds = rawSignalPathTimeout === '' ? 20 : Number(rawSignalPathTimeout);
      if (!Number.isFinite(signalPathTimeoutSeconds) || signalPathTimeoutSeconds < 0) {
        signalPathTimeoutSeconds = 20;
      }
      signalPathTimeoutSeconds = Math.min(300, Math.round(signalPathTimeoutSeconds));

      var rawKeepAwakeMins = getVal('set-keep-screen-awake-minutes');
      var keepScreenAwakeMinutes = rawKeepAwakeMins === '' ? 30 : Number(rawKeepAwakeMins);
      if (!Number.isFinite(keepScreenAwakeMinutes) || keepScreenAwakeMinutes < 0) {
        keepScreenAwakeMinutes = 30;
      }
      keepScreenAwakeMinutes = Math.min(1440, Math.round(keepScreenAwakeMinutes));

      var patch = {
        bluos: {
          ip: getVal('set-bluos-ip'),
          port: portNum,
          hostname: getVal('set-bluos-hostname'),
          enableAutoSubnetScan: getChecked('set-auto-scan'),
          enablePlaybackControls: getChecked('set-playback-controls'),
          enableVolumeControls: getChecked('set-volume-controls'),
          volumeStep: volumeStep
        },
        apis: {
          geminiApiKey: getVal('set-gemini-key'),
          geminiModel: getVal('set-gemini-model') || 'gemini-helium',
          listenbrainzToken: getVal('set-listenbrainz-token'),
          enableListenBrainzScrobble: getChecked('set-listenbrainz-scrobble'),
          theAudioDbApiKey: getVal('set-audiodb-key'),
          enableRelatedBlurbs: getChecked('set-related-blurbs'),
          enableGeminiSearchGrounding: getChecked('set-gemini-search-grounding')
        },
        ui: {
          autoCycleIntervalSeconds: Math.round(cycleSec),
          oledLayoutMode: oledLayoutMode,
          oledMirrorIntervalMinutes: oledMirrorMinutes,
          showcaseIdleDimSeconds: showcaseIdleDimSeconds,
          signalPathTimeoutSeconds: signalPathTimeoutSeconds,
          keepScreenAwake: getChecked('set-keep-screen-awake'),
          keepScreenAwakeMinutes: keepScreenAwakeMinutes,
          progressPlayheadDot: getChecked('set-progress-playhead-dot'),
          adaptiveAccentColor: getChecked('set-adaptive-accent-color'),
          adaptiveAccentMode: adaptiveAccentMode,
          showcaseAlbumRotation: getChecked('set-showcase-album-rotation'),
          showcaseAmbientWhisper: getChecked('set-showcase-ambient-whisper'),
          enabledViews: {
            lyrics: getChecked('set-enable-lyrics'),
            credits: getChecked('set-enable-credits'),
            anecdotes: getChecked('set-enable-anecdotes'),
            album: getChecked('set-enable-album'),
            tracklist: getChecked('set-enable-tracklist'),
            artist: getChecked('set-enable-artist'),
            gallery: getChecked('set-enable-gallery'),
            related: getChecked('set-enable-related')
          }
        },
        webos: {
          lgDevSessionToken: getVal('set-lg-token')
        },
        demo: {
          enabled: isWebDemoRuntime()
            ? true
            : (isDemoModeAvailable() ? getChecked('set-demo-mode') : false)
        }
      };

      if (typeof this._handlers.onSaveSettings === 'function') {
        var savedNext = this._handlers.onSaveSettings(patch);
        this._settingsDirty = false;
        this.refreshSettingsOnboardingBanner(savedNext);
        this.setSettingsFeedback(
          opts.isAutoSave ? 'Auto-saved to TV storage \u2713' : 'Settings saved to TV storage.',
          false
        );
      }
    };

    UIManager.prototype.refreshSettingsOnboardingBanner = function (settingsOverride) {
      var Config = root.BluOSTV && root.BluOSTV.Config;
      var currentSettings = settingsOverride ||
        (typeof this._handlers.getSettings === 'function'
          ? this._handlers.getSettings()
          : (Config && typeof Config.loadSettings === 'function' ? Config.loadSettings() : {}));
      var apis = (currentSettings && currentSettings.apis) || {};
      var configuredCount = (apis.geminiApiKey && String(apis.geminiApiKey).trim() ? 1 : 0) +
        (apis.listenbrainzToken && String(apis.listenbrainzToken).trim() ? 1 : 0);

      var summaryEl = byId('settings-byok-summary');
      if (summaryEl) {
        summaryEl.textContent = configuredCount + '/2 BYOK keys configured';
      }

      var bannerEl = byId('settings-onboarding-banner');
      if (!bannerEl) {
        return;
      }
      var onboardingMod = root.BluOSTV && root.BluOSTV.UIOnboarding;
      var Platform = root.BluOSTV && root.BluOSTV.Platform;
      var isWebOS = Platform && typeof Platform.isWebOS === 'function'
        ? Platform.isWebOS()
        : Boolean(onboardingMod && typeof onboardingMod.isWebOSAppRuntime === 'function' && onboardingMod.isWebOSAppRuntime());
      var ctxOpts = {
        isWebDemo: isWebDemoRuntime(),
        isWebOSApp: isWebOS
      };

      var showBanner = Boolean(
        Config &&
        typeof Config.shouldShowSettingsOnboardingBanner === 'function' &&
        Config.shouldShowSettingsOnboardingBanner(currentSettings, ctxOpts)
      );

      if (!showBanner) {
        bannerEl.hidden = true;
        return;
      }

      var missing = (Config && typeof Config.getMissingOnboardingEnhancements === 'function')
        ? Config.getMissingOnboardingEnhancements(currentSettings, ctxOpts)
        : [];
      var descEl = byId('settings-onboarding-desc');
      if (descEl && missing.length > 0) {
        var parts = [];
        for (var i = 0; i < missing.length; i += 1) {
          if (missing[i].id === 'gemini') {
            parts.push('a free Gemini key');
          } else if (missing[i].id === 'listenbrainz') {
            parts.push('a ListenBrainz token');
          } else if (missing[i].id === 'lg-tv') {
            parts.push('an LG Dev Mode token');
          } else if (missing[i].label) {
            parts.push(missing[i].label);
          }
        }
        if (missing.length === 1 && missing[0].id === 'lg-tv') {
          descEl.textContent = 'Finish setup: add an LG Dev Mode token to keep the TV app active.';
        } else {
          descEl.textContent = 'Finish setup: add ' + parts.join(' or ') + ' for AI stories & smarter discovery.';
        }
      }
      bannerEl.hidden = false;
    };

    UIManager.prototype.setSettingsFeedback = function (message, isError) {
      var node = byId('settings-feedback');
      if (!node) {
        return;
      }
      node.textContent = message || '';
      node.classList.remove('is-success', 'is-error');
      if (message) {
        node.classList.add(isError ? 'is-error' : 'is-success');
      }
    };

    UIManager.prototype.setRenewalStatus = function (status) {
      var node = byId('webos-renewal-status');
      if (!node) {
        return;
      }
      if (!status || !status.message) {
        node.textContent = 'Enter your 64-char LG Dev Mode token to keep the 24h session renewed.';
        return;
      }
      var parts = [status.message];
      if (status.lastSuccessAt) {
        parts.push('Last OK: ' + status.lastSuccessAt);
      }
      node.textContent = parts.join(' \u2022 ');
    };

    UIManager.prototype.setDiagnosticsSummary = function (text) {
      var node = byId('settings-diagnostics-line');
      if (!node) {
        return;
      }
      var clean = typeof text === 'string' ? text.trim() : '';
      node.textContent = clean;
      node.hidden = !clean;
    };

    UIManager.prototype.renderSettingsPlayersList = function (players, activeBluos) {
      var listWrap = byId('settings-discovered-players');
      if (!listWrap || typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return;
      }
      while (listWrap.firstChild) {
        listWrap.removeChild(listWrap.firstChild);
      }
      var list = Array.isArray(players) ? players : [];
      if (list.length === 0) {
        listWrap.hidden = true;
        return;
      }
      listWrap.hidden = false;
      var active = activeBluos || {};
      var activeMac = active.mac ? String(active.mac).trim().toLowerCase() : '';
      var activeIp = active.ip ? String(active.ip).trim() : '';

      var header = document.createElement('div');
      header.className = 'settings-player-header';
      header.textContent = list.length === 1 ? 'Saved Player' : ('Discovered Players (' + list.length + ')');
      listWrap.appendChild(header);

      var self = this;
      for (var i = 0; i < list.length; i += 1) {
        (function (player) {
          var pMac = player.mac ? String(player.mac).trim().toLowerCase() : '';
          var isSelected = (activeMac && pMac && activeMac === pMac) ||
            Boolean(!activeMac && activeIp && player.ip === activeIp);

          var card = document.createElement('button');
          card.type = 'button';
          card.className = 'player-pick-card' + (isSelected ? ' is-selected' : '');
          card.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

          var meta = document.createElement('div');
          meta.className = 'player-pick-meta';

          var nameRow = document.createElement('div');
          nameRow.className = 'player-pick-name-row';
          var nameSpan = document.createElement('span');
          nameSpan.className = 'player-pick-name';
          nameSpan.textContent = player.name || 'BluOS Player';
          nameRow.appendChild(nameSpan);
          if (player.group || player.master) {
            var grp = document.createElement('span');
            grp.className = 'player-switcher-group-badge';
            grp.textContent = 'Grouped';
            nameRow.appendChild(grp);
          }
          meta.appendChild(nameRow);

          var sub = document.createElement('div');
          sub.className = 'player-pick-sub';
          var subParts = [];
          if (player.model || player.modelName) {
            subParts.push(player.model || player.modelName);
          }
          if (player.ip) {
            subParts.push(player.ip + ':' + (player.port || 11000));
          }
          sub.textContent = subParts.join(' \u2022 ');
          meta.appendChild(sub);
          card.appendChild(meta);

          if (isSelected) {
            var badge = document.createElement('span');
            badge.className = 'player-pick-badge';
            badge.textContent = '\u2713 Active';
            card.appendChild(badge);
          }

          card.addEventListener('click', function () {
            var ipInput = byId('set-bluos-ip');
            var portInput = byId('set-bluos-port');
            var hostInput = byId('set-bluos-hostname');
            if (ipInput && player.ip) {
              ipInput.value = player.ip;
            }
            if (portInput && player.port) {
              portInput.value = String(player.port);
            }
            if (hostInput) {
              hostInput.value = '';
            }
            if (typeof self._handlers.onSelectPlayer === 'function') {
              self._handlers.onSelectPlayer(player);
            } else {
              self._submitSettingsForm({ isAutoSave: true });
            }
            var statusEl = byId('scan-status-text');
            if (statusEl) {
              statusEl.textContent = 'Switched to ' + (player.name || player.ip);
            }
            self.renderSettingsPlayersList(list, { mac: player.mac || '', ip: player.ip || '' });
          });

          listWrap.appendChild(card);
        })(list[i]);
      }
    };

    UIManager.prototype._runManualScan = function () {
      var self = this;
      var statusEl = byId('scan-status-text');
      var scanBtn = byId('btn-scan-lan');
      if (typeof this._handlers.onScanLan !== 'function') {
        return;
      }
      if (scanBtn) {
        scanBtn.disabled = true;
      }
      if (statusEl) {
        statusEl.textContent = 'Scanning local /24 subnet(s) for BluOS players...';
      }
      var portInput = byId('set-bluos-port');
      var port = portInput ? Number(portInput.value) || 11000 : 11000;
      var currentSettings = typeof this._handlers.getSettings === 'function'
        ? (this._handlers.getSettings() || {})
        : {};
      var currentBluos = currentSettings.bluos || {};

      function normalizeScanPlayers(result) {
        if (Array.isArray(result)) {
          return result.filter(function (p) { return Boolean(p && p.ip); });
        }
        if (result && result.ip) {
          return [result];
        }
        return [];
      }

      Promise.resolve(
        this._handlers.onScanLan({
          port: port,
          findAll: true,
          autoSave: false,
          onProgress: function (progress) {
            if (statusEl && progress) {
              statusEl.textContent =
                'Scanning LAN... ' + progress.scannedHosts + '/' + progress.totalHosts + ' hosts';
            }
          },
          onPlayerFound: function (_player, allSoFar) {
            var liveList = Array.isArray(allSoFar) ? allSoFar : [_player];
            self.renderSettingsPlayersList(liveList, currentBluos);
          }
        })
      )
        .then(function (result) {
          var list = normalizeScanPlayers(result);
          if (list.length === 1) {
            var found = list[0];
            var ipInput = byId('set-bluos-ip');
            var hostInput = byId('set-bluos-hostname');
            if (ipInput) {
              ipInput.value = found.ip;
            }
            if (hostInput) {
              hostInput.value = '';
            }
            if (statusEl) {
              statusEl.textContent = 'Found ' + (found.name || 'BluOS Player') + ' at ' + found.ip;
            }
            if (typeof self._handlers.onPlayersDiscovered === 'function') {
              self._handlers.onPlayersDiscovered(list);
            }
            self.renderSettingsPlayersList(list, { mac: found.mac || '', ip: found.ip });
            if (typeof self._handlers.onManualScanSuccess === 'function') {
              self._handlers.onManualScanSuccess(found);
            }
          } else if (list.length > 1) {
            if (typeof self._handlers.onPlayersDiscovered === 'function') {
              self._handlers.onPlayersDiscovered(list);
            }
            var latestSettings = typeof self._handlers.getSettings === 'function'
              ? (self._handlers.getSettings() || {})
              : currentSettings;
            var latestBluos = latestSettings.bluos || currentBluos;
            self.renderSettingsPlayersList(list, latestBluos);
            if (statusEl) {
              statusEl.textContent = 'Found ' + list.length + ' BluOS players \u2014 select one below.';
            }
          } else if (statusEl) {
            statusEl.textContent = 'No BluOS player responded on scanned subnets.';
          }
        })
        .catch(function () {
          if (statusEl) {
            statusEl.textContent = 'LAN scan failed. Check network or enter IP manually.';
          }
        })
        .finally(function () {
          if (scanBtn) {
            scanBtn.disabled = false;
          }
        });
    };
  }

  var UISettings = {
    attach: attach
  };

  root.BluOSTV.UISettings = UISettings;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = UISettings;
  }
})(typeof window !== 'undefined' ? window : globalThis);
