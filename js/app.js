/**
 * app.js — Main Application Controller (BluOSTV.App / AppController)
 *
 * Central coordinator connecting:
 *   - BluOSController (XML status polling, queue fetch, transport controls)
 *   - AlbumSessionTracker (album continuity, cross-track story/whisper dedup, credits delta)
 *   - MetadataEngine (concurrent metadata enrichment + progressive view updates)
 *   - UIRenderer (Split Editorial stage views, Showcase ambient wings, OLED burn-in protection)
 *
 * Depends on: config.js, logger.js, cache.js, mock-bluos.js, bluos.js, metadata.js,
 *             webos-renewal.js, ui.js, album-session.js, scrobbler.js
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  // =========================================================================
  // 1. TIMING & OLED BURN-IN CONSTANTS
  // =========================================================================

  // Coprime (prime) horizontal and vertical OLED pixel-orbit periods (~15-17 minutes) avoid
  // tracing a fixed circle perimeter and sweep a slow 2D Lissajous curve across the ±6px box
  // without frequent 1-2s pixel snaps (coprime with the 727s Showcase drift and 900s pan/flip).
  var OLED_ORBIT_RADIUS_PX = 6;
  var OLED_ORBIT_X_PERIOD_MS = 887000;
  var OLED_ORBIT_Y_PERIOD_MS = 1031000;
  var SHOWCASE_PROGRESS_DRIFT_PERIOD_MS = 727000;
  // Auto-close Settings after 10 minutes idle (only when clean / no unsaved edits) so OLED screensaver isn't blocked.
  var SETTINGS_IDLE_CLOSE_MS = 10 * 60 * 1000;
  var DEFAULT_SIGNAL_PATH_TIMEOUT_SEC = 20;
  // Pure Showcase discrete horizontal shift: holds rock-steady for 15 minutes at each stop,
  // stepping smoothly Center (0) -> Right (+1) -> Center (0) -> Left (-1) over a 60-minute cycle.
  var SHOWCASE_PAN_STEP_MS = 15 * 60 * 1000;
  var SHOWCASE_PAN_STEPS = [0, 1, 0, -1];
  var SHOWCASE_PAN_X_PERIOD_MS = SHOWCASE_PAN_STEPS.length * SHOWCASE_PAN_STEP_MS;
  // Default unified OLED idle dim delay for Showcase & Info Views (30s, configurable in Settings; 0 = off)
  var SHOWCASE_IDLE_DIM_MS = 30 * 1000;
  // Max wait on initial load for first BluOS status before revealing UI (prevents center-then-jump boot flash)
  var BOOT_REVEAL_TIMEOUT_MS = 500;
  // Track Stories & Gallery manual card override timeout (cards advance on auto-cycle re-entry)
  var ANECDOTE_MANUAL_OVERRIDE_MS = 60 * 1000;
  var GALLERY_CAROUSEL_INTERVAL_MS = 20 * 1000;
  var SHOWCASE_WINGS_PHOTO_INITIAL_DELAY_MS = 15 * 1000;
  var SHOWCASE_WINGS_PHOTO_VISIBLE_MS = 28 * 1000;
  var SHOWCASE_WINGS_PHOTO_COOLDOWN_MS = 10 * 1000;
  var SHOWCASE_WHISPER_INITIAL_DELAY_MS = 12 * 1000;
  var SHOWCASE_WHISPER_CYCLE_MS = 45 * 1000;
  var SHOWCASE_WHISPER_VISIBLE_MS = 15 * 1000;
  var TRACK_UNIQUE_VIEW_IDS = { lyrics: true, anecdotes: true, credits: true };
  var STATIC_ALBUM_VIEW_IDS = { artist: true, album: true, 'artist-album': true, related: true };
  var EXPLORE_MAX_DEPTH = 3;
  var EXPLORE_IDLE_TIMEOUT_MS = 3 * 60 * 1000;
  var PINNED_VIEW_HOLD_TIMEOUT_MS = 3000;
  var DEFAULT_RADIO_SETTLE_DELAY_MS = 1800;
  var SHOWCASE_FALLBACK_EMPTY_TRACK_MS = 3000;
  var SHOWCASE_FALLBACK_STATION_RADIO_MS = 7000;
  var SHOWCASE_FALLBACK_NO_VIEWS_MS = 2500;
  var VIEW_DISPLAY_LABELS = {
    lyrics: 'Lyrics',
    credits: 'Credits',
    anecdotes: 'Stories',
    album: 'Album',
    tracklist: 'Tracklist',
    artist: 'Artist',
    gallery: 'Gallery',
    related: 'Related',
    'artist-album': 'Artist & Album'
  };

  function resolveAlbumSessionCtor() {
    if (root.BluOSTV && root.BluOSTV.AlbumSession && root.BluOSTV.AlbumSession.AlbumSessionTracker) {
      return root.BluOSTV.AlbumSession.AlbumSessionTracker;
    }
    if (typeof require === 'function') {
      try {
        var mod = require('./album-session');
        return mod && mod.AlbumSessionTracker ? mod.AlbumSessionTracker : null;
      } catch (_err) {
        return null;
      }
    }
    return null;
  }

  function resolveScrobblerCtor() {
    if (root.BluOSTV && root.BluOSTV.Scrobbler && root.BluOSTV.Scrobbler.ListenBrainzScrobbler) {
      return root.BluOSTV.Scrobbler.ListenBrainzScrobbler;
    }
    if (typeof require === 'function') {
      try {
        var mod = require('./scrobbler');
        return mod && mod.ListenBrainzScrobbler ? mod.ListenBrainzScrobbler : null;
      } catch (_err) {
        return null;
      }
    }
    return null;
  }

  /**
   * Computes integer ±6px OLED burn-in orbit offsets with independent coprime X/Y cycles.
   */
  function computeOledOrbitOffset(nowMs) {
    var ms = Number(nowMs) || 0;
    var thetaX = (2 * Math.PI * (ms % OLED_ORBIT_X_PERIOD_MS)) / OLED_ORBIT_X_PERIOD_MS;
    var thetaY = (2 * Math.PI * (ms % OLED_ORBIT_Y_PERIOD_MS)) / OLED_ORBIT_Y_PERIOD_MS;
    return {
      xPx: Math.round(OLED_ORBIT_RADIUS_PX * Math.sin(thetaX)) || 0,
      yPx: Math.round(OLED_ORBIT_RADIUS_PX * Math.sin(thetaY)) || 0
    };
  }

  /**
   * Returns discrete horizontal pan phase (0, +1, 0, -1) stepping every 15 minutes in Pure Showcase.
   */
  function computeShowcaseHorizontalPanPhase(elapsedMs) {
    var ms = Math.max(0, Number(elapsedMs) || 0);
    var stepIndex = Math.floor(ms / SHOWCASE_PAN_STEP_MS) % SHOWCASE_PAN_STEPS.length;
    return SHOWCASE_PAN_STEPS[stepIndex];
  }

  function isAnyModalOpen(UI) {
    if (!UI) {
      return false;
    }
    if (typeof UI.isAnyModalOpen === 'function') {
      return Boolean(UI.isAnyModalOpen());
    }
    return Boolean(
      (typeof UI.isSettingsOpen === 'function' && UI.isSettingsOpen()) ||
      (typeof UI.isOnboardingOpen === 'function' && UI.isOnboardingOpen())
    );
  }

  function prefersReducedMotion() {
    try {
      return Boolean(
        root &&
        typeof root.matchMedia === 'function' &&
        root.matchMedia('(prefers-reduced-motion: reduce)').matches
      );
    } catch (_err) {
      return false;
    }
  }

  function formatIdleLabel(status) {
    if (!status || !status.state) {
      return 'Idle';
    }
    if (status.state === 'pause') {
      return 'Paused';
    }
    if (status.state === 'stop') {
      return 'Stopped';
    }
    return 'Idle';
  }

  function AppController() {
    this.state = {
      settings: null,
      lastStatus: null,
      lastPlaylistQueue: null,
      connectionState: { state: 'searching', message: 'Searching for BluOS Player on LAN...' },
      currentTrackKey: '',
      trackFetchId: 0,
      currentMetadata: null,
      availableViews: [],
      currentViewId: '',
      userLockedShowcase: false,
      autoFallbackShowcase: false,
      cycleUserPaused: false,
      pinnedViewId: '',
      settledMetadataSections: Object.create(null),
      pinnedHoldActive: false,
      pinnedHoldExpired: false,
      pendingRadioFetchKey: '',
      pendingRadioFetchId: 0,
      manualOverrideUntil: 0,
      lastViewSwitchAt: Date.now(),
      lastAnecdoteSwitchAt: Date.now(),
      anecdoteManualOverrideUntil: 0,
      anecdoteViewShownThisTrack: false,
      lastGallerySwitchAt: Date.now(),
      galleryManualOverrideUntil: 0,
      galleryViewShown: false,
      showcaseGalleryIndex: 0,
      lastShowcaseRotateAt: 0,
      showcaseWingPhotoVisible: false,
      showcaseWingPhotoHasShown: false,
      showcaseWingPhotoSide: '',
      showcaseWingWhisperSide: '',
      showcaseWhisperIndex: 0,
      showcaseTrackWhispers: [],
      preservedAlbumWhispers: null,
      preservedAlbumStories: null,
      showcaseWhisperFetchId: 0,
      lastShowcaseWhisperCycleAt: 0,
      showcaseWhisperHasShownThisTrack: false,
      showcaseWhisperVisible: false,
      viewCyclePassCount: 0,
      albumLandedOnTrackUnique: false,
      oledMirrored: false,
      lastMirrorAt: Date.now(),
      isScreensaverActive: false,
      lastScreensaverDriftAt: 0,
      pausedSinceAt: Date.now(),
      lastActivityAt: Date.now(),
      settingsOpenSinceAt: 0,
      signalPathOpenedAt: 0,
      playerSwitcherOpenedAt: 0,
      lastPointerX: null,
      lastPointerY: null,
      lastWheelSwitchAt: 0,
      lastOrbitX: null,
      lastOrbitY: null,
      showcaseEnteredAt: 0,
      lastShowcaseDriftY: null,
      lastShowcasePanX: null,
      isProgressPausedDimmed: false,
      isShowcaseDimmed: false,
      exploreTrail: [],
      exploreNodeData: null,
      exploreLoading: false,
      exploreErrorMessage: '',
      exploreTrackChangedInfo: null,
      exploreLastActivityAt: 0,
      exploreReqId: 0
    };

    var AlbumSessionTrackerCtor = resolveAlbumSessionCtor();
    this.albumSessionTracker = AlbumSessionTrackerCtor
      ? new AlbumSessionTrackerCtor({ logger: root.BluOSTV.DebugLogger || null })
      : null;

    this.cache = null;
    this.metadataEngine = null;
    this.scrobbler = null;
    this.bluosController = null;
    this.renewalHandle = null;
    this.dpadNav = null;
    this._lastRuntimeError = '';
    this._tickTimer = null;
    this._pinnedHoldTimer = null;
    this._pinnedHoldTimeoutMs = PINNED_VIEW_HOLD_TIMEOUT_MS;
    this._radioSettleTimer = null;
    this._radioSettleDelayMs = DEFAULT_RADIO_SETTLE_DELAY_MS;
    this._showcaseFallbackTimer = null;
    this._showcaseFallbackDelaysMs = {
      emptyTrack: SHOWCASE_FALLBACK_EMPTY_TRACK_MS,
      stationRadio: SHOWCASE_FALLBACK_STATION_RADIO_MS,
      noViews: SHOWCASE_FALLBACK_NO_VIEWS_MS
    };
    this._pendingRadioFetchCtx = null;
    this._startupPruneTimer = null;
    this._metadataAbortController = null;
    this._exploreAbortController = null;
    this._bootRevealDone = false;
    this._bootRevealTimer = null;
    this._adaptiveColorCache = Object.create(null);
    this._adaptiveColorRetriedRgKeys = Object.create(null);
    this._adaptiveColorMode = '';
    this._adaptiveColorReqId = 0;
    this._lastAdaptiveKey = '';
    this._lastAdaptiveAlbumKey = '';
    this._started = false;
  }

  // =========================================================================
  // 2. STARTUP & MODULE WIRING
  // =========================================================================

  /** Boots configuration, cache, webOS renewal, BluOS polling, metadata engine, UI, and input loop. */
  AppController.prototype.start = function () {
    if (this._started) {
      return;
    }
    this._started = true;

    var Config = root.BluOSTV.Config;
    var Cache = root.BluOSTV.Cache;
    var MockBluOS = root.BluOSTV.MockBluOS;
    var Metadata = root.BluOSTV.Metadata;
    var WebOSRenewal = root.BluOSTV.WebOSRenewal;
    var Platform = root.BluOSTV.Platform;
    var DpadNav = root.BluOSTV.DpadNav;
    var UI = root.BluOSTV.UI;
    var self = this;

    // 0. Register platform remote keys (Samsung Tizen media keys; no-op on LG/browser)
    if (Platform && typeof Platform.applyPlatformClasses === 'function' && typeof document !== 'undefined') {
      Platform.applyPlatformClasses(document);
    }
    if (Platform && typeof Platform.initRemoteKeys === 'function') {
      Platform.initRemoteKeys();
    }

    // 1. Load settings from TV localStorage; always boot in Split-Screen Editorial mode
    this.state.settings = Config ? Config.loadSettings() : null;
    if (this.state.settings && this.state.settings.demo && this.state.settings.demo.enabled && !MockBluOS) {
      this.state.settings = Config
        ? Config.saveSettings({ demo: { enabled: false } })
        : Object.assign({}, this.state.settings, { demo: { enabled: false } });
    }
    this.state.userLockedShowcase = false;

    // 2. Initialize TTL IndexedDB Cache and defer expired + obsolete-version pruning
    // until after initial UI render and first-track lookups complete
    if (Cache && Cache.TTLIndexedDBCache) {
      this.cache = new Cache.TTLIndexedDBCache();
      this._scheduleStartupCachePrune(3000);
    }

    // 3. Initialize LG webOS Developer Mode 24h Session Auto-Renewal (LG only; skipped on Tizen/Android TV)
    var isTizen = Boolean(Platform && typeof Platform.isTizen === 'function' && Platform.isTizen());
    var isAndroidTV = Boolean(Platform && typeof Platform.isAndroidTV === 'function' && Platform.isAndroidTV());
    if (!isTizen && !isAndroidTV && WebOSRenewal && typeof WebOSRenewal.initWebOSDevSessionRenewal === 'function') {
      this.renewalHandle = WebOSRenewal.initWebOSDevSessionRenewal(
        function () { return self.state.settings; },
        {
          onStatus: function (st) {
            if (UI) {
              UI.setRenewalStatus(st);
            }
          }
        }
      );
    }

    // 4. Initialize Metadata Engine (with MockBluOS provider for Demo Mode)
    if (Metadata && Metadata.MetadataEngine) {
      this.metadataEngine = new Metadata.MetadataEngine({
        cache: this.cache,
        logger: root.BluOSTV.DebugLogger || null,
        getSettings: function () { return self.state.settings; },
        mockMetadataProvider: MockBluOS && MockBluOS.getMockMetadata ? MockBluOS.getMockMetadata : null
      });
    }

    // 4b. Initialize Opt-In ListenBrainz Scrobbler
    var ScrobblerCtor = resolveScrobblerCtor();
    if (ScrobblerCtor) {
      this.scrobbler = new ScrobblerCtor({
        getSettings: function () { return self.state.settings; },
        logger: root.BluOSTV.DebugLogger || null
      });
      this.scrobbler.flushQueue();
    }

    // 5. Initialize BluOS Long-Polling Controller & UI
    this._initBluOSController();
    this._initUserInterface();

    // 5b. Initialize Option B D-pad focus controller (Samsung Tizen & Google TV; dormant on LG/browser)
    if (Platform && typeof Platform.isDpadOnly === 'function' && Platform.isDpadOnly() && DpadNav && DpadNav.DpadNavController) {
      this.dpadNav = new DpadNav.DpadNavController({
        enabled: true,
        isShowcaseLocked: function () { return Boolean(self.state.userLockedShowcase); },
        isExploring: function () { return Boolean(self.state.exploreTrail && self.state.exploreTrail.length > 0); },
        isSignalPathOpen: function () { return Boolean(UI && typeof UI.isSignalPathOpen === 'function' && UI.isSignalPathOpen()); },
        isPlayerSwitcherOpen: function () { return Boolean(UI && typeof UI.isPlayerSwitcherOpen === 'function' && UI.isPlayerSwitcherOpen()); },
        onSelectView: function (viewId) {
          self.selectViewById(viewId, { manual: true, focusView: false, immediate: true });
        }
      });
    }

    this._bindGlobalInput();
    this._startHousekeepingLoop();

    var isWebDemo = Boolean(
      typeof document !== 'undefined' &&
      document.body &&
      document.body.classList &&
      document.body.classList.contains('is-web-demo')
    );
    var willOpenOnboarding = Boolean(
      Config &&
      typeof Config.shouldShowFirstRunOnboarding === 'function' &&
      Config.shouldShowFirstRunOnboarding(this.state.settings, { isWebDemo: isWebDemo }) &&
      UI &&
      typeof UI.openOnboardingWizard === 'function'
    );

    if (this.bluosController && !willOpenOnboarding) {
      this._scheduleBootRevealTimeout();
      this.bluosController.startPolling();
    } else {
      this._finishAppBootReveal();
    }

    if (willOpenOnboarding) {
      UI.openOnboardingWizard({ autoScan: true });
    }
  };

  /** Creates BluOSController wired to track status, connection indicators, and 1s progress ticks. */
  AppController.prototype._initBluOSController = function () {
    var BluOS = root.BluOSTV.BluOS;
    var UI = root.BluOSTV.UI;
    var self = this;

    if (!BluOS || !BluOS.BluOSController) {
      return;
    }

    this.bluosController = new BluOS.BluOSController({
      getSettings: function () { return self.state.settings; },
      saveSettings: function (partial) {
        return self._persistSettingsPatch(partial);
      },
      onStatus: function (status) {
        self._handleBluOSStatus(status);
      },
      onConnectionState: function (connState) {
        self.state.connectionState = connState;
        if (root.BluOSTV.DebugLogger) {
          root.BluOSTV.DebugLogger.logEvent('bluos', 'connection_state', connState);
        }
        if (UI) {
          if (typeof UI.updateConnectionPillSwitcherState === 'function') {
            UI.updateConnectionPillSwitcherState(self.getKnownPlayersList().length);
          }
          UI.renderConnectionState(connState);
          if (connState && connState.state === 'connected' && typeof UI.notifyOnboardingPlayerFound === 'function') {
            UI.notifyOnboardingPlayerFound({
              ip: connState.host || '',
              name: connState.playerName || ''
            });
          }
        }
      },
      onProgressTick: function (secs, totlen, status) {
        if (self.albumSessionTracker) {
          self.albumSessionTracker.updatePlaybackProgress(secs);
        }
        if (self.scrobbler) {
          self.scrobbler.onProgressTick(secs, totlen, status);
        }
        if (UI) {
          UI.updateProgress(secs, totlen, status && status.canSeek);
          if (typeof UI.updateTracklistProgress === 'function') {
            UI.updateTracklistProgress(secs);
          }
        }
        self._syncLyricHighlight(secs);
      }
    });
  };

  /** Binds UIRenderer callbacks and synchronizes initial idle display + OLED positions. */
  AppController.prototype._initUserInterface = function () {
    var Config = root.BluOSTV.Config;
    var WebOSRenewal = root.BluOSTV.WebOSRenewal;
    var UI = root.BluOSTV.UI;
    var self = this;

    if (!UI) {
      return;
    }

    UI.init({
      getSettings: function () { return self.state.settings; },
      getRenewalStatus: function () {
        if (self.renewalHandle && typeof self.renewalHandle.getStatus === 'function') {
          return self.renewalHandle.getStatus();
        }
        return WebOSRenewal && WebOSRenewal.loadRenewalStatus ? WebOSRenewal.loadRenewalStatus() : null;
      },
      onToggleCycle: function () {
        self.toggleUserCyclePause();
      },
      onToggleShowcase: function () {
        self.toggleUserShowcase();
      },
      onSelectView: function (viewId, opts) {
        self.selectViewById(viewId, opts);
      },
      onStepAnecdote: function (delta, opts) {
        self.stepAnecdoteCard(delta, opts);
      },
      onSelectAnecdote: function (index, opts) {
        self.selectAnecdoteCard(index, opts);
      },
      onStepGallery: function (delta, opts) {
        self.stepGalleryItem(delta, opts);
      },
      onSelectGallery: function (index, opts) {
        self.selectGalleryItem(index, opts);
      },
      onExploreNode: function (node) {
        self.openExploreNode(node);
      },
      onExitExploreToLive: function () {
        self.exitExploreToLive();
      },
      onJumpExploreIndex: function (index) {
        self.jumpExploreToIndex(index);
      },
      onSignalPathToggled: function (isOpen) {
        self.state.signalPathOpenedAt = isOpen ? Date.now() : 0;
      },
      onPlayerSwitcherToggled: function (isOpen) {
        self.state.playerSwitcherOpenedAt = isOpen ? Date.now() : 0;
      },
      getKnownPlayers: function () {
        return self.getKnownPlayersList();
      },
      onProbePlayers: function (players) {
        if (!self.bluosController || typeof self.bluosController.probeKnownPlayers !== 'function') {
          return Promise.resolve(players || []);
        }
        return self.bluosController.probeKnownPlayers(players || []);
      },
      onSelectPlayer: function (player) {
        return self.switchActivePlayer(player);
      },
      onPlayersDiscovered: function (players) {
        var list = Array.isArray(players) ? players : [];
        if (list.length === 0 || !Config) {
          return self.state.settings;
        }
        var existingKnown = (self.state.settings && self.state.settings.bluos && Array.isArray(self.state.settings.bluos.knownPlayers))
          ? self.state.settings.bluos.knownPlayers
          : [];
        var merged = typeof Config.upsertKnownPlayers === 'function'
          ? Config.upsertKnownPlayers(existingKnown, list)
          : list;
        var next = self._persistSettingsPatch({ bluos: { knownPlayers: merged } });
        if (root.BluOSTV.UI && typeof root.BluOSTV.UI.updateConnectionPillSwitcherState === 'function') {
          root.BluOSTV.UI.updateConnectionPillSwitcherState(self.getKnownPlayersList().length);
        }
        return next;
      },
      onPlayPause: function () {
        if (self.bluosController) {
          Promise.resolve(self.bluosController.togglePlayPause()).catch(function () {});
        }
      },
      onPrevious: function () {
        if (self.bluosController) {
          Promise.resolve(self.bluosController.previousTrack()).catch(function () {});
        }
      },
      onNext: function () {
        if (self.bluosController) {
          Promise.resolve(self.bluosController.nextTrack()).catch(function () {});
        }
      },
      onPlayQueueTrack: function (songId) {
        if (self.bluosController && typeof self.bluosController.playQueueSong === 'function') {
          Promise.resolve(self.bluosController.playQueueSong(songId)).catch(function () {});
        }
      },
      onSeekPercent: function (ratio) {
        var st = self.state.lastStatus;
        if (!self.bluosController || !st || !st.totlen || st.canSeek === false) {
          return;
        }
        var targetSecs = Math.round(ratio * st.totlen);
        Promise.resolve(self.bluosController.seek(targetSecs)).catch(function () {});
      },
      onVolumeStep: function (delta) {
        var st = self.state.lastStatus;
        if (!self.bluosController) {
          return;
        }
        var base = st && typeof st.volume === 'number' ? st.volume : 35;
        var stepCfg = Number(self.state.settings && self.state.settings.bluos && self.state.settings.bluos.volumeStep);
        var step = Number.isFinite(stepCfg) && stepCfg >= 1 ? Math.min(25, Math.round(stepCfg)) : 3;
        var signedDelta = delta < 0 ? -step : step;
        Promise.resolve(self.bluosController.setVolume(base + signedDelta)).catch(function () {});
      },
      onSaveSettings: function (patch) {
        return self.applyUserSettings(patch);
      },
      onResetSettings: function () {
        return self.resetAllSettings();
      },
      onClearCache: function () {
        return self.clearMetadataCache();
      },
      onScanLan: function (scanOpts) {
        if (!self.bluosController) {
          return Promise.resolve(null);
        }
        return self.bluosController.scanSubnetForBluOS(scanOpts);
      },
      onManualScanSuccess: function () {
        if (Config) {
          self.state.settings = Config.loadSettings();
        }
        if (self.scrobbler) {
          self.scrobbler.reset('manual_scan');
        }
        self.state.lastStatus = null;
        self.state.currentTrackKey = '';
        if (self.bluosController) {
          self.bluosController.reconnect();
        }
      },
      onRenewWebOS: function (overrideToken) {
        if (overrideToken && Config) {
          self._persistSettingsPatch({ webos: { lgDevSessionToken: overrideToken } });
        }
        if (self.renewalHandle && typeof self.renewalHandle.triggerNow === 'function') {
          return self.renewalHandle.triggerNow();
        }
        if (WebOSRenewal && typeof WebOSRenewal.renewDevModeSession === 'function') {
          var token = overrideToken || (self.state.settings && self.state.settings.webos && self.state.settings.webos.lgDevSessionToken) || '';
          return WebOSRenewal.renewDevModeSession(token);
        }
        return Promise.resolve(null);
      },
      onSettingsClosed: function () {
        self._markActivity();
      },
      onOnboardingClosed: function () {
        self._markActivity();
        if (self.bluosController && !self.bluosController._running) {
          self.bluosController.startPolling();
        }
        if (self.state.currentTrackKey && self.state.lastStatus) {
          self._onTrackChanged(self.state.currentTrackKey, self.state.lastStatus);
        }
      },
      onValidateApiKey: function (provider, key, opts) {
        if (!self.metadataEngine || typeof self.metadataEngine.validateApiKey !== 'function') {
          return Promise.resolve(null);
        }
        return self.metadataEngine.validateApiKey(provider, key, opts);
      },
      onSendDebugLog: function () {
        return self.sendDebugLog();
      },
      getDiagnosticsSummary: function () {
        var Plat = root.BluOSTV && root.BluOSTV.Platform;
        var diag = Plat && typeof Plat.getRuntimeDiagnostics === 'function' ? Plat.getRuntimeDiagnostics() : null;
        var parts = [];
        if (diag) {
          parts.push('Platform: ' + diag.platform + (diag.simulated ? ' (simulated)' : ''));
          if (diag.chromeVersion) {
            parts.push('Chromium ' + diag.chromeVersion);
          }
          if (diag.localIp) {
            parts.push('TV IP ' + diag.localIp);
          }
          if (!diag.hasAbortController) {
            parts.push('XHR fallback');
          }
          if (!diag.hasFlexGap) {
            parts.push('flex-gap fallback');
          }
        }
        var conn = self.state.connectionState;
        if (conn && conn.state === 'error' && conn.message) {
          parts.push('BluOS err: ' + String(conn.message).slice(0, 60));
        }
        if (self._lastRuntimeError) {
          parts.push('Last JS err: ' + String(self._lastRuntimeError).slice(0, 60));
        }
        return parts.join(' \u2022 ');
      }
    });

    UI.renderConnectionState(this.state.connectionState);
    if (typeof UI.updateConnectionPillSwitcherState === 'function') {
      UI.updateConnectionPillSwitcherState(this.getKnownPlayersList().length);
    }
    UI.renderNowPlaying(null, null, this.state.settings);
    this._syncAlbumSessionUI();
    this._updateEffectiveMode();
    UI.setCyclePausedState(this.state.cycleUserPaused);
    this._applyOledLayoutSetting();
    this._syncKeepScreenAwake();
    this._syncProgressDisplayOptions();
    this._syncOledPositions(Date.now());
  };

  AppController.prototype._scheduleStartupCachePrune = function (delayMs) {
    var self = this;
    var waitMs = (typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0) ? delayMs : 3000;
    if (this._startupPruneTimer) {
      clearTimeout(this._startupPruneTimer);
      this._startupPruneTimer = null;
    }
    this._startupPruneTimer = setTimeout(function () {
      self._startupPruneTimer = null;
      if (!self.cache || typeof self.cache.pruneExpired !== 'function') {
        return;
      }
      var Metadata = root.BluOSTV && root.BluOSTV.Metadata;
      self.cache.pruneExpired({
        shouldPruneKey: Metadata && typeof Metadata.isObsoleteCacheKey === 'function'
          ? Metadata.isObsoleteCacheKey
          : null
      }).catch(function () {});
    }, waitMs);
    if (this._startupPruneTimer && typeof this._startupPruneTimer.unref === 'function') {
      this._startupPruneTimer.unref();
    }
  };

  AppController.prototype._persistSettingsPatch = function (partial) {
    var Config = root.BluOSTV.Config;
    if (!Config) {
      return this.state.settings;
    }
    this.state.settings = Config.saveSettings(partial);
    return this.state.settings;
  };

  AppController.prototype.getKnownPlayersList = function () {
    var s = this.state.settings || {};
    var demoEnabled = Boolean(s.demo && s.demo.enabled);
    if (demoEnabled) {
      var demoPlayers = [];
      if (this.bluosController && typeof this.bluosController.getDemoPlayers === 'function') {
        demoPlayers = this.bluosController.getDemoPlayers();
      } else if (root.BluOSTV && root.BluOSTV.MockBluOS && Array.isArray(root.BluOSTV.MockBluOS.MOCK_PLAYERS)) {
        demoPlayers = root.BluOSTV.MockBluOS.MOCK_PLAYERS.map(function (p) {
          return {
            ip: p.host,
            host: p.host,
            port: 11000,
            mac: p.mac,
            name: p.name,
            model: p.model,
            brand: p.brand
          };
        });
      }
      var activeDemoHost = (s.demo && typeof s.demo.activeHost === 'string' && s.demo.activeHost.trim())
        ? s.demo.activeHost.trim().toLowerCase()
        : 'mock-bluos';
      return demoPlayers.map(function (p) {
        var host = String(p.host || p.ip || '').trim().toLowerCase();
        return Object.assign({}, p, {
          isActive: host === activeDemoHost
        });
      });
    }

    var bluos = s.bluos || {};
    var Config = root.BluOSTV && root.BluOSTV.Config;
    var baseKnown = Array.isArray(bluos.knownPlayers) ? bluos.knownPlayers : [];
    var activeIp = typeof bluos.ip === 'string' ? bluos.ip.trim() : '';
    var activePort = Number(bluos.port) || 11000;
    var activeMac = typeof bluos.mac === 'string' ? bluos.mac.trim().toLowerCase() : '';
    var activeName = typeof bluos.playerName === 'string' ? bluos.playerName.trim() : '';

    var merged = baseKnown.slice();
    if (activeIp && Config && typeof Config.upsertKnownPlayers === 'function') {
      merged = Config.upsertKnownPlayers(merged, [{
        mac: activeMac,
        ip: activeIp,
        port: activePort,
        name: activeName
      }]);
    } else if (activeIp && merged.length === 0) {
      merged = [{
        mac: activeMac,
        ip: activeIp,
        port: activePort,
        name: activeName || activeIp
      }];
    }

    return merged.map(function (p) {
      var pMac = p.mac ? String(p.mac).trim().toLowerCase() : '';
      var pIp = p.ip ? String(p.ip).trim() : '';
      var pPort = Number(p.port) || 11000;
      var isActive = (activeMac && pMac && activeMac === pMac) ||
        Boolean(!activeMac && activeIp && pIp === activeIp && pPort === activePort);
      return Object.assign({}, p, {
        host: p.host || pIp,
        isActive: isActive
      });
    });
  };

  AppController.prototype.switchActivePlayer = function (player) {
    if (!player || (!player.ip && !player.host)) {
      return this.state.settings;
    }
    if (this.state.exploreTrail && this.state.exploreTrail.length > 0 && typeof this.exitExploreToLive === 'function') {
      this.exitExploreToLive();
    }
    this.state.lastPlaylistQueue = null;

    var s = this.state.settings || {};
    if (s.demo && s.demo.enabled) {
      var targetHost = String(player.host || player.ip).trim();
      return this.applyUserSettings({
        demo: {
          enabled: true,
          activeHost: targetHost
        }
      });
    }

    var Config = root.BluOSTV && root.BluOSTV.Config;
    var existingKnown = (s.bluos && Array.isArray(s.bluos.knownPlayers)) ? s.bluos.knownPlayers : [];
    var targetIp = String(player.ip || player.host).trim();
    var targetPort = Number(player.port) || 11000;
    var nextKnown = (Config && typeof Config.upsertKnownPlayers === 'function')
      ? Config.upsertKnownPlayers(existingKnown, [{
          mac: player.mac || '',
          ip: targetIp,
          port: targetPort,
          name: player.name || '',
          model: player.model || player.modelName || '',
          brand: player.brand || ''
        }])
      : existingKnown;

    return this.applyUserSettings({
      bluos: {
        ip: targetIp,
        port: targetPort,
        mac: player.mac || '',
        playerName: player.name || '',
        hostname: '',
        knownPlayers: nextKnown
      }
    });
  };

  AppController.prototype.applyUserSettings = function (patch) {
    var prev = this.state.settings || {};
    var prevBluos = prev.bluos || {};
    var prevApis = prev.apis || {};
    var prevUi = prev.ui || {};
    var prevDemo = Boolean(prev.demo && prev.demo.enabled);
    var prevDemoHost = (prev.demo && typeof prev.demo.activeHost === 'string') ? prev.demo.activeHost.trim() : '';
    var prevToken = (prev.webos && prev.webos.lgDevSessionToken) || '';
    var Config = root.BluOSTV.Config;
    var normalizeViews = Config && typeof Config.normalizeEnabledViews === 'function'
      ? Config.normalizeEnabledViews
      : function (v) { return v || {}; };
    var prevEnabled = normalizeViews(prevUi.enabledViews);

    var next = this._persistSettingsPatch(patch);
    var nextBluos = next.bluos || {};
    var nextApis = next.apis || {};
    var nextDemo = Boolean(next.demo && next.demo.enabled);
    var nextDemoHost = (next.demo && typeof next.demo.activeHost === 'string') ? next.demo.activeHost.trim() : '';
    var nextToken = (next.webos && next.webos.lgDevSessionToken) || '';
    var nextUi = next.ui || {};
    var nextEnabled = normalizeViews(nextUi.enabledViews);

    this._updateEffectiveMode();
    if (prevUi.oledLayoutMode !== nextUi.oledLayoutMode) {
      this.state.lastMirrorAt = Date.now();
    }
    this._applyOledLayoutSetting();
    this._syncKeepScreenAwake();
    this._syncProgressDisplayOptions();
    if (root.BluOSTV.UI && typeof root.BluOSTV.UI.applyTvSafeArea === 'function') {
      root.BluOSTV.UI.applyTvSafeArea(next);
    }
    if (root.BluOSTV.UI && typeof root.BluOSTV.UI.updateConnectionPillSwitcherState === 'function') {
      root.BluOSTV.UI.updateConnectionPillSwitcherState(this.getKnownPlayersList().length);
    }

    var connectionChanged =
      prevBluos.ip !== nextBluos.ip ||
      prevBluos.port !== nextBluos.port ||
      prevBluos.hostname !== nextBluos.hostname ||
      prevDemo !== nextDemo ||
      prevDemoHost !== nextDemoHost;

    var apisChanged =
      prevApis.geminiApiKey !== nextApis.geminiApiKey ||
      prevApis.geminiModel !== nextApis.geminiModel ||
      prevApis.listenbrainzToken !== nextApis.listenbrainzToken ||
      prevApis.theAudioDbApiKey !== nextApis.theAudioDbApiKey ||
      Boolean(prevApis.enableRelatedBlurbs !== false) !== Boolean(nextApis.enableRelatedBlurbs !== false) ||
      Boolean(prevApis.enableGeminiSearchGrounding !== false) !== Boolean(nextApis.enableGeminiSearchGrounding !== false);

    var viewKeys = ['lyrics', 'credits', 'anecdotes', 'album', 'tracklist', 'artist', 'gallery', 'related'];
    var viewsChanged = false;
    var anyViewNewlyEnabled = false;
    for (var vi = 0; vi < viewKeys.length; vi += 1) {
      var vk = viewKeys[vi];
      var wasOn = prevEnabled[vk] !== false;
      var isOn = nextEnabled[vk] !== false;
      if (wasOn !== isOn) {
        viewsChanged = true;
        if (!wasOn && isOn) {
          anyViewNewlyEnabled = true;
        }
      }
    }

    if (connectionChanged && this.bluosController) {
      if (this._metadataAbortController) {
        this._metadataAbortController.abort();
        this._metadataAbortController = null;
      }
      this._endPinnedViewHold(false);
      this._clearShowcaseFallbackTimer();
      if (this.albumSessionTracker) {
        this.albumSessionTracker.reset('connection_changed');
        this._syncAlbumSessionUI();
      }
      if (this.scrobbler) {
        this.scrobbler.reset('connection_changed');
      }
      this.state.lastStatus = null;
      this.state.lastPlaylistQueue = null;
      this.state.currentTrackKey = '';
      this.state.trackFetchId += 1;
      this.state.currentMetadata = null;
      this.state.availableViews = [];
      this.state.showcaseTrackWhispers = [];
      this.state.preservedAlbumWhispers = null;
      this.state.preservedAlbumStories = null;
      this.state.showcaseWhisperFetchId = 0;
      if (root.BluOSTV.UI) {
        root.BluOSTV.UI.clearStageViews();
        root.BluOSTV.UI.renderNowPlaying(null, null, next);
      }
      this.bluosController.reconnect();
    } else {
      if (root.BluOSTV.UI) {
        root.BluOSTV.UI.renderNowPlaying(this.state.lastStatus, this.state.currentMetadata, next);
      }
      if ((prevApis.geminiApiKey !== nextApis.geminiApiKey || prevApis.geminiModel !== nextApis.geminiModel) &&
          this.metadataEngine && typeof this.metadataEngine.resetGeminiCooldown === 'function') {
        this.metadataEngine.resetGeminiCooldown();
      }
      if (this.state.pinnedViewId && !this._isPinnedViewEnabled(this.state.pinnedViewId)) {
        this.state.pinnedViewId = '';
        this._endPinnedViewHold(true);
      }
      if ((apisChanged || anyViewNewlyEnabled) && this.state.currentTrackKey && this.state.lastStatus) {
        this._onTrackChanged(this.state.currentTrackKey, this.state.lastStatus);
      } else if ((viewsChanged || nextBluos.enablePlaybackControls !== prevBluos.enablePlaybackControls) &&
          this.state.currentMetadata && root.BluOSTV.Metadata) {
        this._recomputeTracklistView(false);
        this._clearShowcaseFallbackTimer();
        var pruned = root.BluOSTV.Metadata.buildAvailableViews(this.state.currentMetadata, nextEnabled);
        this.state.autoFallbackShowcase = pruned.shouldFallbackToShowcase;
        this._syncAvailableViews(pruned.views, true);
        this._updateEffectiveMode();
      }
      this._syncShowcaseAlbumVisuals(Date.now());
    }

    var scrobbleSettingsChanged =
      Boolean(prevApis.enableListenBrainzScrobble) !== Boolean(nextApis.enableListenBrainzScrobble) ||
      prevApis.listenbrainzToken !== nextApis.listenbrainzToken ||
      prevDemo !== nextDemo;
    if (scrobbleSettingsChanged && this.scrobbler) {
      this.scrobbler.onSettingsChanged(next, this.state.lastStatus);
    }

    if (nextToken && nextToken !== prevToken && this.renewalHandle && typeof this.renewalHandle.triggerNow === 'function') {
      this.renewalHandle.triggerNow();
    }

    return next;
  };

  AppController.prototype.clearMetadataCache = async function () {
    if (this._metadataAbortController) {
      this._metadataAbortController.abort();
      this._metadataAbortController = null;
    }
    if (this.cache && typeof this.cache.clearAll === 'function') {
      await this.cache.clearAll();
    }
    if (root.BluOSTV.UI) {
      root.BluOSTV.UI._renderedSignatures = {};
      root.BluOSTV.UI._failedArtworkUrls = {};
    }
    this._adaptiveColorCache = Object.create(null);
    this._adaptiveColorRetriedRgKeys = Object.create(null);
    this._adaptiveColorMode = '';
    this._lastAdaptiveKey = '';
    this._lastAdaptiveAlbumKey = '';
    this.state.showcaseTrackWhispers = [];
    this.state.preservedAlbumWhispers = null;
    this.state.preservedAlbumStories = null;
    this.state.showcaseWhisperFetchId = 0;
    if (this.state.currentMetadata) {
      this.state.currentMetadata.whispers = null;
    }
    this._syncAdaptiveAccentColor();
    if (this.state.currentTrackKey && this.state.lastStatus) {
      this._onTrackChanged(this.state.currentTrackKey, this.state.lastStatus);
    }
    return true;
  };

  AppController.prototype.resetAllSettings = function () {
    var Config = root.BluOSTV.Config;
    if (!Config) {
      return this.state.settings;
    }
    if (this._metadataAbortController) {
      this._metadataAbortController.abort();
      this._metadataAbortController = null;
    }
    if (this.albumSessionTracker) {
      this.albumSessionTracker.reset('settings_reset');
      this._syncAlbumSessionUI();
    }
    if (this.scrobbler) {
      this.scrobbler.reset('settings_reset');
    }
    this.state.settings = Config.resetSettings();
    this.state.userLockedShowcase = false;
    this.state.autoFallbackShowcase = false;
    this.state.cycleUserPaused = false;
    this.state.pinnedViewId = '';
    this._endPinnedViewHold(false);
    this._clearShowcaseFallbackTimer();
    this.state.lastStatus = null;
    this.state.currentTrackKey = '';
    this.state.trackFetchId += 1;
    this.state.currentMetadata = null;
    this.state.availableViews = [];
    this.state.oledMirrored = false;
    this.state.lastMirrorAt = Date.now();
    this._updateEffectiveMode();
    this._applyOledLayoutSetting();
    this._syncKeepScreenAwake();
    this._adaptiveColorCache = Object.create(null);
    this._adaptiveColorRetriedRgKeys = Object.create(null);
    this._adaptiveColorMode = '';
    this._lastAdaptiveKey = '';
    this._lastAdaptiveAlbumKey = '';
    if (root.BluOSTV.UI) {
      if (typeof root.BluOSTV.UI.applyTvSafeArea === 'function') {
        root.BluOSTV.UI.applyTvSafeArea(this.state.settings);
      }
      root.BluOSTV.UI.clearStageViews();
      root.BluOSTV.UI.renderNowPlaying(null, null, this.state.settings);
    }
    this._syncProgressDisplayOptions();
    if (this.bluosController) {
      this.bluosController.reconnect();
    }
    return this.state.settings;
  };

  AppController.prototype.sendDebugLog = function (options) {
    var logger = root.BluOSTV.DebugLogger;
    if (!logger || typeof logger.sendReport !== 'function') {
      return Promise.resolve({ ok: false, error: 'DebugLogger unavailable' });
    }
    var opts = options || {};
    var meta = this.state.currentMetadata || {};
    var views = Array.isArray(this.state.availableViews) ? this.state.availableViews : [];
    var snapshot = {
      settings: this.state.settings,
      currentState: {
        connectionState: this.state.connectionState,
        lastStatus: this.state.lastStatus,
        currentTrackKey: this.state.currentTrackKey,
        effectiveMode: this._isEffectiveShowcase() ? 'showcase' : 'editorial',
        userLockedShowcase: this.state.userLockedShowcase,
        autoFallbackShowcase: this.state.autoFallbackShowcase,
        cycleUserPaused: this.state.cycleUserPaused,
        pinnedViewId: this.state.pinnedViewId,
        oledMirrored: this.state.oledMirrored,
        isScreensaverActive: this.state.isScreensaverActive,
        currentViewId: this.state.currentViewId,
        availableViews: views.map(function (v) {
          return { id: v.id, type: v.type, title: v.title };
        }),
        albumSession: this.albumSessionTracker ? this.albumSessionTracker.getSnapshot() : null,
        currentMetadataSummary: {
          coverArtSource: meta.coverArt && meta.coverArt.source ? meta.coverArt.source : 'none',
          lyricsSource: meta.lyrics && meta.lyrics.source ? meta.lyrics.source : 'none',
          lyricsSynced: Boolean(meta.lyrics && meta.lyrics.synced),
          lyricsLineCount: meta.lyrics && Array.isArray(meta.lyrics.lines) ? meta.lyrics.lines.length : 0,
          artistSource: meta.artist && meta.artist.source ? meta.artist.source : 'none',
          artistFanartCount: meta.artist && Array.isArray(meta.artist.fanartUrls) ? meta.artist.fanartUrls.length : (meta.artist && meta.artist.fanartUrl ? 1 : 0),
          albumSource: meta.album && meta.album.source ? meta.album.source : 'none',
          albumHasBackCover: Boolean(meta.album && meta.album.backCoverUrl),
          albumHasCdArt: Boolean(meta.album && meta.album.cdArtUrl),
          anecdotesSource: meta.anecdotes && meta.anecdotes.source ? meta.anecdotes.source : 'none',
          anecdotesCount: meta.anecdotes && Array.isArray(meta.anecdotes.items) ? meta.anecdotes.items.length : 0,
          anecdotesFilteredSeenCount: meta.anecdotes && typeof meta.anecdotes.filteredSeenCount === 'number' ? meta.anecdotes.filteredSeenCount : 0,
          gallerySource: meta.gallery && Array.isArray(meta.gallery.sources) ? meta.gallery.sources.join(',') : 'none',
          galleryCount: meta.gallery && Array.isArray(meta.gallery.items) ? meta.gallery.items.length : 0,
          whispersSource: meta.whispers && meta.whispers.source ? meta.whispers.source : 'none',
          whispersTrackCount: meta.whispers && Array.isArray(meta.whispers.trackItems) ? meta.whispers.trackItems.length : 0,
          whispersAlbumCount: meta.whispers && Array.isArray(meta.whispers.albumItems) ? meta.whispers.albumItems.length : 0,
          showcaseVisualIndex: this.state.showcaseGalleryIndex || 0,
          showcaseWingPhotoVisible: Boolean(this.state.showcaseWingPhotoVisible),
          showcaseWhisperVisible: Boolean(this.state.showcaseWhisperVisible),
          creditsSource: meta.credits && meta.credits.source ? meta.credits.source : 'none',
          creditsCount: meta.credits
            ? ((Array.isArray(meta.credits.songwriting) ? meta.credits.songwriting.length : 0) +
              (Array.isArray(meta.credits.performers) ? meta.credits.performers.length : 0) +
              (Array.isArray(meta.credits.production) ? meta.credits.production.length : 0) +
              (Array.isArray(meta.credits.other) ? meta.credits.other.length : 0))
            : 0,
          relatedSource: meta.related && meta.related.source ? meta.related.source : 'none'
        }
      }
    };
    var endpoint = opts.endpoint || '/api/debug-log';
    return logger.sendReport(endpoint, snapshot, opts.fetchFn);
  };

  AppController.prototype._syncKeepScreenAwake = function (nowMs) {
    var UI = root.BluOSTV.UI;
    if (!UI || typeof UI.setKeepScreenAwake !== 'function') {
      return;
    }
    var uiCfg = (this.state.settings && this.state.settings.ui) || {};
    var enabled = uiCfg.keepScreenAwake !== false;
    var st = this.state.lastStatus;
    var isPlaying = Boolean(st && (st.state === 'play' || st.state === 'stream'));
    var isPageVisible = typeof document === 'undefined' || !document.hidden;

    var withinTimeout = true;
    var rawKeepAwakeMins = uiCfg.keepScreenAwakeMinutes;
    var keepAwakeMins = (rawKeepAwakeMins === undefined || rawKeepAwakeMins === null || rawKeepAwakeMins === '')
      ? 30
      : Number(rawKeepAwakeMins);
    if (!Number.isFinite(keepAwakeMins) || keepAwakeMins < 0) {
      keepAwakeMins = 30;
    }
    if (keepAwakeMins > 0) {
      var now = (typeof nowMs === 'number' && Number.isFinite(nowMs)) ? nowMs : Date.now();
      var lastInputAt = this.state.lastActivityAt || 0;
      if (lastInputAt > 0 && (now - lastInputAt >= keepAwakeMins * 60 * 1000)) {
        withinTimeout = false;
      }
    }

    var shouldKeepAwake = Boolean(enabled && isPlaying && !this.state.isScreensaverActive && isPageVisible && withinTimeout);
    UI.setKeepScreenAwake(shouldKeepAwake);
  };

  AppController.prototype._applyOledLayoutSetting = function () {
    var UI = root.BluOSTV.UI;
    var uiCfg = (this.state.settings && this.state.settings.ui) || {};
    var layoutMode = uiCfg.oledLayoutMode;
    if (layoutMode === 'left') {
      this.state.oledMirrored = false;
      this.state.lastMirrorAt = Date.now();
      if (UI) {
        UI.setOledMirrored(false);
      }
      return;
    }
    if (layoutMode === 'right') {
      this.state.oledMirrored = true;
      this.state.lastMirrorAt = Date.now();
      if (UI) {
        UI.setOledMirrored(true);
      }
      return;
    }
    if (UI) {
      UI.setOledMirrored(Boolean(this.state.oledMirrored));
    }
  };

  AppController.prototype._isEffectiveShowcase = function () {
    return Boolean(this.state.userLockedShowcase || this.state.autoFallbackShowcase);
  };

  AppController.prototype._clearShowcaseFallbackTimer = function () {
    if (this._showcaseFallbackTimer !== null) {
      clearTimeout(this._showcaseFallbackTimer);
      this._showcaseFallbackTimer = null;
    }
  };

  AppController.prototype._resolveShowcaseFallbackDelayMs = function (reason) {
    var overrides = this._showcaseFallbackDelaysMs || {};
    var val;
    var fallback;
    if (reason === 'empty_track') {
      val = overrides.emptyTrack;
      fallback = SHOWCASE_FALLBACK_EMPTY_TRACK_MS;
    } else if (reason === 'station_radio') {
      val = overrides.stationRadio;
      fallback = SHOWCASE_FALLBACK_STATION_RADIO_MS;
    } else if (reason === 'no_views') {
      val = overrides.noViews;
      fallback = SHOWCASE_FALLBACK_NO_VIEWS_MS;
    } else {
      return 0;
    }
    return (typeof val === 'number' && Number.isFinite(val) && val >= 0) ? val : fallback;
  };

  AppController.prototype._scheduleAutoFallbackShowcase = function (reason, fetchId, options) {
    var self = this;
    var opts = options || {};
    this._clearShowcaseFallbackTimer();

    if (opts.immediate || this.state.autoFallbackShowcase || this.state.userLockedShowcase) {
      this.state.autoFallbackShowcase = true;
      this._updateEffectiveMode();
      return;
    }

    var delayMs = this._resolveShowcaseFallbackDelayMs(reason);
    if (delayMs <= 0) {
      this.state.autoFallbackShowcase = true;
      this._updateEffectiveMode();
      return;
    }

    if (root.BluOSTV.DebugLogger && typeof root.BluOSTV.DebugLogger.logDecision === 'function') {
      root.BluOSTV.DebugLogger.logDecision('app.mode', 'showcase_fallback_deferred', {
        reason: reason,
        delayMs: delayMs,
        fetchId: fetchId
      });
    }

    this._showcaseFallbackTimer = setTimeout(function () {
      self._showcaseFallbackTimer = null;
      if (fetchId !== self.state.trackFetchId) {
        return;
      }
      if (Array.isArray(self.state.availableViews) && self.state.availableViews.length > 0) {
        return;
      }
      self.state.autoFallbackShowcase = true;
      self._updateEffectiveMode();
    }, delayMs);
    if (this._showcaseFallbackTimer && typeof this._showcaseFallbackTimer.unref === 'function') {
      this._showcaseFallbackTimer.unref();
    }
  };

  AppController.prototype._updateEffectiveMode = function () {
    var effectiveShowcase = this._isEffectiveShowcase();
    if (root.BluOSTV.DebugLogger) {
      root.BluOSTV.DebugLogger.logDecision('app.mode', effectiveShowcase ? 'showcase' : 'editorial', {
        userLockedShowcase: this.state.userLockedShowcase,
        autoFallbackShowcase: this.state.autoFallbackShowcase,
        availableViewCount: this.state.availableViews.length
      });
    }
    if (effectiveShowcase) {
      if (!this.state.showcaseEnteredAt) {
        this.state.showcaseEnteredAt = Date.now();
      }
    } else {
      this.state.showcaseEnteredAt = 0;
    }
    if (root.BluOSTV.UI) {
      root.BluOSTV.UI.setShowcaseMode(
        effectiveShowcase,
        this.state.availableViews.length > 0
      );
      if (!effectiveShowcase) {
        if (this.state.lastShowcasePanX !== 0 && typeof root.BluOSTV.UI.setShowcaseHorizontalPan === 'function') {
          this.state.lastShowcasePanX = 0;
          root.BluOSTV.UI.setShowcaseHorizontalPan(0);
        }
        if (this.state.lastShowcaseDriftY !== 0 && typeof root.BluOSTV.UI.setShowcaseProgressDrift === 'function') {
          this.state.lastShowcaseDriftY = 0;
          root.BluOSTV.UI.setShowcaseProgressDrift(0);
        }
      }
    }
    this._syncShowcaseOledDimming();
    this._syncShowcaseAlbumVisuals(Date.now());
    if (!effectiveShowcase) {
      this._recordVisibleAnecdoteCard();
      this._markGalleryViewVisible();
    }
  };

  AppController.prototype._markGalleryViewVisible = function () {
    if (
      this._isEffectiveShowcase() ||
      this.state.isScreensaverActive ||
      this.state.currentViewId !== 'gallery'
    ) {
      return false;
    }
    var UI = root.BluOSTV.UI;
    var gallery = this.state.currentMetadata && this.state.currentMetadata.gallery;
    var items = gallery && Array.isArray(gallery.items) ? gallery.items : [];
    var itemCount = UI && typeof UI.getGalleryItemCount === 'function' ? UI.getGalleryItemCount() : 0;
    if (items.length === 0 && itemCount === 0) {
      return false;
    }
    this.state.galleryViewShown = true;
    return true;
  };

  AppController.prototype._recordVisibleAnecdoteCard = function (cardIndexOverride) {
    if (
      this._isEffectiveShowcase() ||
      this.state.isScreensaverActive ||
      this.state.currentViewId !== 'anecdotes'
    ) {
      return 0;
    }
    var UI = root.BluOSTV.UI;
    var anecdotes = this.state.currentMetadata && this.state.currentMetadata.anecdotes;
    var items = anecdotes && Array.isArray(anecdotes.items) ? anecdotes.items : [];
    var cardCount = UI && typeof UI.getAnecdoteCardCount === 'function' ? UI.getAnecdoteCardCount() : 0;
    if (items.length === 0 && cardCount === 0) {
      return 0;
    }
    this.state.anecdoteViewShownThisTrack = true;
    if (
      items.length === 0 ||
      !this.albumSessionTracker ||
      typeof this.albumSessionTracker.recordSeenStories !== 'function'
    ) {
      return 0;
    }
    var idx = typeof cardIndexOverride === 'number' && Number.isFinite(cardIndexOverride)
      ? Math.floor(cardIndexOverride)
      : (UI && typeof UI.getActiveAnecdoteCardIndex === 'function' ? UI.getActiveAnecdoteCardIndex() : 0);
    if (idx < 0 || idx >= items.length) {
      idx = 0;
    }
    return this.albumSessionTracker.recordSeenStories(this.state.currentTrackKey, [items[idx]]);
  };

  AppController.prototype.toggleUserShowcase = function () {
    if (!this.state.userLockedShowcase && this.state.autoFallbackShowcase &&
        (!Array.isArray(this.state.availableViews) || this.state.availableViews.length === 0)) {
      return;
    }
    this.state.userLockedShowcase = !this.state.userLockedShowcase;
    if (this.state.userLockedShowcase) {
      this._endPinnedViewHold(false);
      this._clearShowcaseFallbackTimer();
    }
    if (this.state.userLockedShowcase && this.state.exploreTrail && this.state.exploreTrail.length > 0) {
      this.exitExploreToLive({ skipUi: false });
    }
    this._persistSettingsPatch({
      ui: {
        viewMode: this.state.userLockedShowcase ? 'showcase' : 'cycling'
      }
    });
    this.state.lastViewSwitchAt = Date.now();
    this._updateEffectiveMode();
    if (!this.state.userLockedShowcase && this.state.cycleUserPaused && this.state.pinnedViewId && !this.state.currentViewId) {
      if (Array.isArray(this.state.availableViews) && this.state.availableViews.length > 0) {
        this._syncAvailableViews(
          this.state.availableViews,
          Boolean(this.state.settledMetadataSections && this.state.settledMetadataSections._final)
        );
      } else if (this._isPinnedViewEnabled(this.state.pinnedViewId) && !this._isPinnedViewSettled(this.state.pinnedViewId)) {
        this._startPinnedViewHold(this.state.trackFetchId);
      }
    }
  };

  AppController.prototype._abortExploreFetch = function () {
    if (this._exploreAbortController) {
      try {
        this._exploreAbortController.abort();
      } catch (_err) {
        // Ignore abort errors
      }
      this._exploreAbortController = null;
    }
  };

  AppController.prototype._syncExploreUI = function () {
    var UI = root.BluOSTV.UI;
    if (!UI || typeof UI.renderExploreState !== 'function') {
      return;
    }
    UI.renderExploreState({
      trail: this.state.exploreTrail || [],
      nodeData: this.state.exploreNodeData || null,
      loading: Boolean(this.state.exploreLoading),
      errorMessage: this.state.exploreErrorMessage || '',
      trackChangedInfo: this.state.exploreTrackChangedInfo || null
    });
  };

  AppController.prototype._buildExploreNodeKey = function (node) {
    if (!node || typeof node !== 'object') {
      return '';
    }
    if (node.type === 'track') {
      return [
        'track',
        String(node.artist || '').trim().toLowerCase(),
        String(node.trackTitle || node.title || '').trim().toLowerCase(),
        String(node.album || '').trim().toLowerCase()
      ].join('::');
    }
    if (node.type === 'album') {
      return [
        'album',
        String(node.artist || '').trim().toLowerCase(),
        String(node.album || node.trackTitle || '').trim().toLowerCase(),
        String(node.releaseGroupId || '').trim().toLowerCase()
      ].join('::');
    }
    return ['person', String(node.name || '').trim().toLowerCase()].join('::');
  };

  AppController.prototype._loadExploreTrailTail = function () {
    var self = this;
    var trail = this.state.exploreTrail || [];
    if (trail.length === 0) {
      this._syncExploreUI();
      return Promise.resolve(null);
    }

    var current = trail[trail.length - 1];
    this._abortExploreFetch();
    this.state.exploreReqId += 1;
    var reqId = this.state.exploreReqId;
    var abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._exploreAbortController = abortCtrl;
    var signal = abortCtrl ? abortCtrl.signal : null;

    this.state.exploreLoading = true;
    this.state.exploreNodeData = null;
    this.state.exploreErrorMessage = '';
    this.state.exploreLastActivityAt = Date.now();
    this._syncExploreUI();

    if (!this.metadataEngine) {
      this.state.exploreLoading = false;
      this.state.exploreErrorMessage = 'Metadata engine unavailable.';
      this._syncExploreUI();
      return Promise.resolve(null);
    }

    var st = this.state.lastStatus || {};
    var contextTrack = {
      title: st.title || '',
      artist: st.artist || '',
      album: st.album || ''
    };
    var fetchOpts = {
      signal: signal,
      onPartial: function (partialData) {
        if (reqId !== self.state.exploreReqId || (self.state.exploreTrail || []).length === 0) {
          return;
        }
        self.state.exploreNodeData = partialData;
        self.state.exploreLoading = false;
        self._syncExploreUI();
      }
    };

    var promise;
    if (current.type === 'track' && typeof this.metadataEngine.fetchExploreTrack === 'function') {
      promise = this.metadataEngine.fetchExploreTrack({
        trackTitle: current.trackTitle || current.title || current.label || '',
        artist: current.artist || '',
        album: current.album || '',
        releaseGroupId: current.releaseGroupId || '',
        knownSummary: current.knownSummary || '',
        knownImageUrl: current.knownImageUrl || '',
        contextTrack: contextTrack
      }, fetchOpts);
    } else if ((current.type === 'album' || current.type === 'track') && typeof this.metadataEngine.fetchExploreAlbum === 'function') {
      promise = this.metadataEngine.fetchExploreAlbum({
        artist: current.artist || '',
        album: current.album || '',
        trackTitle: current.trackTitle || '',
        releaseGroupId: current.releaseGroupId || '',
        contextTrack: contextTrack
      }, fetchOpts);
    } else if (typeof this.metadataEngine.fetchExplorePerson === 'function') {
      promise = this.metadataEngine.fetchExplorePerson({
        name: current.name || current.label || '',
        role: current.role || '',
        knownSummary: current.knownSummary || '',
        knownThumbUrl: current.knownThumbUrl || '',
        contextTrack: contextTrack
      }, fetchOpts);
    } else {
      promise = Promise.resolve(null);
    }

    return Promise.resolve(promise).then(
      function (resolved) {
        if (reqId !== self.state.exploreReqId || (self.state.exploreTrail || []).length === 0) {
          return null;
        }
        self.state.exploreLoading = false;
        if (resolved) {
          self.state.exploreNodeData = resolved;
          self.state.exploreErrorMessage = '';
        } else if (!self.state.exploreNodeData) {
          self.state.exploreErrorMessage = 'No additional liner notes found for "' + (current.label || 'this entry') + '".';
        }
        self._syncExploreUI();
        return resolved;
      },
      function (err) {
        if (reqId !== self.state.exploreReqId || (self.state.exploreTrail || []).length === 0) {
          return null;
        }
        self.state.exploreLoading = false;
        if (!self.state.exploreNodeData) {
          self.state.exploreErrorMessage = (err && err.message) ? String(err.message) : 'Unable to load liner notes.';
        }
        self._syncExploreUI();
        return null;
      }
    );
  };

  AppController.prototype.openExploreNode = function (node) {
    if (!node || typeof node !== 'object') {
      return Promise.resolve(null);
    }
    var type = node.type === 'album'
      ? 'album'
      : (node.type === 'track' ? 'track' : 'person');
    var label = String(
      node.label ||
      (type === 'track'
        ? (node.trackTitle || node.title || node.artist)
        : (type === 'album' ? (node.album || node.trackTitle || node.artist) : node.name)) ||
      ''
    ).trim();
    if (!label) {
      return Promise.resolve(null);
    }

    if (this.state.pinnedHoldActive) {
      this._endPinnedViewHold(false);
    }

    if (this.state.userLockedShowcase) {
      this.state.userLockedShowcase = false;
      this._persistSettingsPatch({ ui: { viewMode: 'cycling' } });
      this._updateEffectiveMode();
    }

    var entry = Object.assign({}, node, {
      type: type,
      label: label,
      key: this._buildExploreNodeKey(Object.assign({}, node, { type: type }))
    });

    var trail = Array.isArray(this.state.exploreTrail) ? this.state.exploreTrail.slice() : [];
    var existingIdx = -1;
    for (var i = 0; i < trail.length; i += 1) {
      if (trail[i] && trail[i].key === entry.key) {
        existingIdx = i;
        break;
      }
    }
    if (existingIdx !== -1) {
      trail = trail.slice(0, existingIdx + 1);
      trail[trail.length - 1] = entry;
    } else if (trail.length >= EXPLORE_MAX_DEPTH) {
      trail = trail.slice(0, EXPLORE_MAX_DEPTH - 1);
      trail.push(entry);
    } else {
      trail.push(entry);
    }

    this.state.exploreTrail = trail;
    if (root.BluOSTV.DebugLogger) {
      root.BluOSTV.DebugLogger.logEvent('explore', 'open_node', {
        type: type,
        label: label,
        depth: trail.length
      });
    }
    return this._loadExploreTrailTail();
  };

  AppController.prototype.popExploreLevel = function () {
    var trail = Array.isArray(this.state.exploreTrail) ? this.state.exploreTrail : [];
    if (trail.length <= 1) {
      this.exitExploreToLive();
      return Promise.resolve(null);
    }
    this.state.exploreTrail = trail.slice(0, trail.length - 1);
    return this._loadExploreTrailTail();
  };

  AppController.prototype.jumpExploreToIndex = function (index) {
    var trail = Array.isArray(this.state.exploreTrail) ? this.state.exploreTrail : [];
    var idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= trail.length) {
      return Promise.resolve(null);
    }
    if (idx === trail.length - 1) {
      return Promise.resolve(this.state.exploreNodeData);
    }
    this.state.exploreTrail = trail.slice(0, idx + 1);
    return this._loadExploreTrailTail();
  };

  AppController.prototype.exitExploreToLive = function (options) {
    var opts = options || {};
    var wasExploring = Boolean(
      (this.state.exploreTrail && this.state.exploreTrail.length > 0) ||
      this.state.exploreLoading ||
      this.state.exploreNodeData
    );
    this._abortExploreFetch();
    this.state.exploreReqId += 1;
    this.state.exploreTrail = [];
    this.state.exploreNodeData = null;
    this.state.exploreLoading = false;
    this.state.exploreErrorMessage = '';
    this.state.exploreTrackChangedInfo = null;
    this.state.exploreLastActivityAt = 0;

    if (!wasExploring) {
      return;
    }

    this.state.lastViewSwitchAt = Date.now();
    if (root.BluOSTV.DebugLogger) {
      root.BluOSTV.DebugLogger.logEvent('explore', 'exit_to_live', {});
    }
    if (!opts.skipUi) {
      this._syncExploreUI();
    }
    this._refreshCycleStatusUI();
  };

  AppController.prototype._getPinnedViewLabel = function (viewId) {
    return VIEW_DISPLAY_LABELS[viewId] || '';
  };

  AppController.prototype._isPinnedViewEnabled = function (viewId) {
    if (!viewId) {
      return false;
    }
    var enabled = (this.state.settings && this.state.settings.ui && this.state.settings.ui.enabledViews) || {};
    if (viewId === 'artist-album') {
      return Boolean(enabled.artist !== false || enabled.album !== false);
    }
    return Boolean(enabled[viewId] !== false);
  };

  AppController.prototype._isPinnedViewSettled = function (viewId) {
    if (!viewId || !this._isPinnedViewEnabled(viewId)) {
      return true;
    }
    var settled = this.state.settledMetadataSections || {};
    if (settled._final) {
      return true;
    }
    if (viewId === 'lyrics') {
      return Boolean(settled.lyrics);
    }
    if (viewId === 'credits') {
      return Boolean(settled.credits);
    }
    if (viewId === 'anecdotes') {
      return Boolean(settled.anecdotes);
    }
    if (viewId === 'artist') {
      return Boolean(settled.artist);
    }
    if (viewId === 'album') {
      return Boolean(settled.album);
    }
    if (viewId === 'artist-album') {
      return Boolean(settled.artist && settled.album);
    }
    if (viewId === 'gallery') {
      return Boolean(settled.gallery);
    }
    if (viewId === 'tracklist') {
      return Boolean(settled.mbTracklist && settled.playlistQueue);
    }
    if (viewId === 'related') {
      return Boolean(
        settled.related &&
        (settled.crossovers || (settled.credits && !(this.state.currentMetadata && this.state.currentMetadata.credits)))
      );
    }
    return true;
  };

  AppController.prototype._findPinnedViewMatch = function (views, pinnedId, isFinal) {
    if (!pinnedId || !Array.isArray(views) || views.length === 0) {
      return '';
    }
    var hasArtistAlbum = false;
    var hasArtist = false;
    var hasAlbum = false;
    for (var i = 0; i < views.length; i += 1) {
      var id = views[i] && views[i].id;
      if (id === pinnedId) {
        return pinnedId;
      }
      if (id === 'artist-album') {
        hasArtistAlbum = true;
      } else if (id === 'artist') {
        hasArtist = true;
      } else if (id === 'album') {
        hasAlbum = true;
      }
    }
    if ((pinnedId === 'artist' || pinnedId === 'album') && hasArtistAlbum) {
      return 'artist-album';
    }
    if (pinnedId === 'artist-album') {
      var settled = this.state.settledMetadataSections || {};
      if (isFinal || (settled.artist && settled.album)) {
        if (hasAlbum) {
          return 'album';
        }
        if (hasArtist) {
          return 'artist';
        }
      }
    }
    return '';
  };

  AppController.prototype._clearPinnedHoldTimer = function () {
    if (this._pinnedHoldTimer !== null) {
      clearTimeout(this._pinnedHoldTimer);
      this._pinnedHoldTimer = null;
    }
  };

  AppController.prototype._endPinnedViewHold = function (markExpired) {
    this._clearPinnedHoldTimer();
    this.state.pinnedHoldActive = false;
    if (markExpired) {
      this.state.pinnedHoldExpired = true;
    }
    if (root.BluOSTV.UI && typeof root.BluOSTV.UI.setStageLoadingState === 'function') {
      root.BluOSTV.UI.setStageLoadingState(false);
    }
  };

  AppController.prototype._startPinnedViewHold = function (fetchId) {
    if (
      !this.state.cycleUserPaused ||
      !this.state.pinnedViewId ||
      !this._isPinnedViewEnabled(this.state.pinnedViewId) ||
      this._isEffectiveShowcase()
    ) {
      return;
    }
    this._clearPinnedHoldTimer();
    this.state.pinnedHoldActive = true;
    this.state.pinnedHoldExpired = false;
    if (root.BluOSTV.UI && typeof root.BluOSTV.UI.setStageLoadingState === 'function') {
      root.BluOSTV.UI.setStageLoadingState(true, this._getPinnedViewLabel(this.state.pinnedViewId));
    }
    var holdMs = (typeof this._pinnedHoldTimeoutMs === 'number' && Number.isFinite(this._pinnedHoldTimeoutMs) && this._pinnedHoldTimeoutMs >= 0)
      ? this._pinnedHoldTimeoutMs
      : PINNED_VIEW_HOLD_TIMEOUT_MS;
    var self = this;
    this._pinnedHoldTimer = setTimeout(function () {
      self._pinnedHoldTimer = null;
      if (fetchId !== self.state.trackFetchId || !self.state.pinnedHoldActive) {
        return;
      }
      self._endPinnedViewHold(true);
      if (root.BluOSTV.DebugLogger && typeof root.BluOSTV.DebugLogger.logDecision === 'function') {
        root.BluOSTV.DebugLogger.logDecision('views.pinned_hold', 'timeout_fallback', {
          pinnedViewId: self.state.pinnedViewId,
          availableViewIds: Array.isArray(self.state.availableViews)
            ? self.state.availableViews.map(function (v) { return v.id; })
            : []
        });
      }
      if (Array.isArray(self.state.availableViews) && self.state.availableViews.length > 0) {
        self._syncAvailableViews(
          self.state.availableViews,
          Boolean(self.state.settledMetadataSections && self.state.settledMetadataSections._final)
        );
      }
    }, holdMs);
    if (this._pinnedHoldTimer && typeof this._pinnedHoldTimer.unref === 'function') {
      this._pinnedHoldTimer.unref();
    }
  };

  AppController.prototype.toggleUserCyclePause = function () {
    this.state.cycleUserPaused = !this.state.cycleUserPaused;
    if (this.state.cycleUserPaused) {
      this.state.pinnedViewId = this.state.currentViewId || '';
    } else {
      var wasHolding = Boolean(this.state.pinnedHoldActive);
      this.state.pinnedViewId = '';
      this._endPinnedViewHold(true);
      this.state.manualOverrideUntil = 0;
      this.state.lastViewSwitchAt = Date.now();
      if (wasHolding && !this.state.currentViewId && Array.isArray(this.state.availableViews) && this.state.availableViews.length > 0) {
        this._syncAvailableViews(
          this.state.availableViews,
          Boolean(this.state.settledMetadataSections && this.state.settledMetadataSections._final)
        );
      }
    }
    this._refreshCycleStatusUI();
  };

  AppController.prototype._refreshCycleStatusUI = function () {
    if (!root.BluOSTV.UI) {
      return;
    }
    root.BluOSTV.UI.setCyclePausedState(this.state.cycleUserPaused);
  };

  AppController.prototype.selectViewById = function (viewId, options) {
    var opts = options || {};
    var views = this.state.availableViews;
    var found = null;
    for (var i = 0; i < views.length; i += 1) {
      if (views[i].id === viewId) {
        found = views[i];
        break;
      }
    }
    if (!found) {
      return;
    }

    if (opts.manual && this.state.userLockedShowcase) {
      this.state.userLockedShowcase = false;
      this._persistSettingsPatch({ ui: { viewMode: 'cycling' } });
      this._updateEffectiveMode();
    }

    var prevViewId = this.state.currentViewId;
    this.state.currentViewId = found.id;
    this.state.lastViewSwitchAt = Date.now();
    if (root.BluOSTV.DebugLogger) {
      root.BluOSTV.DebugLogger.logEvent('ui', 'view_selected', {
        viewId: found.id,
        manual: Boolean(opts.manual)
      });
    }

    if (opts.manual) {
      if (this.state.cycleUserPaused) {
        this.state.pinnedViewId = found.id;
        this._endPinnedViewHold(true);
      } else if (this.state.pinnedHoldActive) {
        this._endPinnedViewHold(true);
      }
      var uiCfg = (this.state.settings && this.state.settings.ui) || {};
      var overrideSec = Number(uiCfg.manualOverrideResumeSeconds);
      if (!Number.isFinite(overrideSec) || overrideSec < 0) {
        overrideSec = 60;
      }
      this.state.manualOverrideUntil = Date.now() + overrideSec * 1000;
      this._refreshCycleStatusUI();
    }

    var UI = root.BluOSTV.UI;
    var now = Date.now();
    if (
      !opts.manual &&
      prevViewId !== found.id &&
      !this._isEffectiveShowcase() &&
      !this.state.isScreensaverActive &&
      UI
    ) {
      if (
        found.id === 'anecdotes' &&
        this.state.anecdoteViewShownThisTrack &&
        typeof UI.getAnecdoteCardCount === 'function' &&
        UI.getAnecdoteCardCount() > 1 &&
        now >= this.state.anecdoteManualOverrideUntil
      ) {
        this.stepAnecdoteCard(1, { manual: false });
      } else if (
        found.id === 'gallery' &&
        this.state.galleryViewShown &&
        typeof UI.getGalleryItemCount === 'function' &&
        UI.getGalleryItemCount() > 1 &&
        now >= this.state.galleryManualOverrideUntil
      ) {
        this.stepGalleryItem(1, { manual: false, immediate: true });
      }
    }

    if (UI) {
      var self = this;
      UI.switchStageView(found.id, {
        focusView: Boolean(opts.focusView),
        immediate: Boolean(opts.immediate),
        onAfterDomUpdate: function () {
          if (found.id === 'lyrics') {
            var curSecs = self.bluosController ? self.bluosController.getCurrentSecs() : 0;
            self._syncLyricHighlight(curSecs);
            UI.recenterActiveLyric();
          } else if (found.id === 'anecdotes') {
            self.state.lastAnecdoteSwitchAt = Date.now();
            self._recordVisibleAnecdoteCard();
          } else if (found.id === 'gallery') {
            self.state.lastGallerySwitchAt = Date.now();
            self._markGalleryViewVisible();
          } else if (found.id === 'tracklist') {
            var curTrackSecs = self.bluosController ? self.bluosController.getCurrentSecs() : 0;
            if (typeof UI.updateTracklistProgress === 'function') {
              UI.updateTracklistProgress(curTrackSecs);
            }
            if (typeof UI.recenterActiveTracklistRow === 'function') {
              UI.recenterActiveTracklistRow();
            }
          }
        }
      });
    }
    if (found.id === 'anecdotes') {
      this._recordVisibleAnecdoteCard();
    } else if (found.id === 'gallery') {
      this._markGalleryViewVisible();
    }
  };

  AppController.prototype.selectGalleryItem = function (index, options) {
    var opts = options || {};
    var UI = root.BluOSTV.UI;
    if (!UI || typeof UI.selectGalleryItem !== 'function') {
      return Promise.resolve(0);
    }
    var now = Date.now();
    this.state.lastGallerySwitchAt = now;
    if (opts.manual) {
      this.state.galleryManualOverrideUntil = now + ANECDOTE_MANUAL_OVERRIDE_MS;
    }
    return Promise.resolve(UI.selectGalleryItem(index, opts)).then(function (selected) {
      if (root.BluOSTV.DebugLogger) {
        root.BluOSTV.DebugLogger.logEvent('ui', 'gallery_item_selected', {
          index: selected,
          total: typeof UI.getGalleryItemCount === 'function' ? UI.getGalleryItemCount() : 0,
          manual: Boolean(opts.manual)
        });
      }
      return selected;
    });
  };

  AppController.prototype.stepGalleryItem = function (delta, options) {
    var UI = root.BluOSTV.UI;
    if (!UI || typeof UI.getActiveGalleryIndex !== 'function') {
      return Promise.resolve(0);
    }
    var cur = UI.getActiveGalleryIndex();
    return this.selectGalleryItem(cur + (Number(delta) || 1), options);
  };

  AppController.prototype.selectAnecdoteCard = function (index, options) {
    var opts = options || {};
    var UI = root.BluOSTV.UI;
    if (!UI || typeof UI.selectAnecdoteCard !== 'function') {
      return 0;
    }
    var selected = UI.selectAnecdoteCard(index);
    var now = Date.now();
    this.state.lastAnecdoteSwitchAt = now;
    if (opts.manual) {
      this.state.anecdoteManualOverrideUntil = now + ANECDOTE_MANUAL_OVERRIDE_MS;
    }
    this._recordVisibleAnecdoteCard(selected);
    if (root.BluOSTV.DebugLogger) {
      root.BluOSTV.DebugLogger.logEvent('ui', 'anecdote_card_selected', {
        index: selected,
        total: typeof UI.getAnecdoteCardCount === 'function' ? UI.getAnecdoteCardCount() : 0,
        manual: Boolean(opts.manual)
      });
    }
    return selected;
  };

  AppController.prototype.stepAnecdoteCard = function (delta, options) {
    var UI = root.BluOSTV.UI;
    if (!UI || typeof UI.getActiveAnecdoteCardIndex !== 'function') {
      return 0;
    }
    var cur = UI.getActiveAnecdoteCardIndex();
    return this.selectAnecdoteCard(cur + (Number(delta) || 1), options);
  };

  AppController.prototype._syncAlbumSessionUI = function () {
    var UI = root.BluOSTV.UI;
    if (!UI || typeof UI.renderAlbumSessionBadge !== 'function') {
      return;
    }
    var snapshot = this.albumSessionTracker ? this.albumSessionTracker.getSnapshot() : null;
    UI.renderAlbumSessionBadge(snapshot);
  };

  AppController.prototype._isAlbumFollowupCycle = function () {
    return Boolean(
      this.albumSessionTracker &&
      this.albumSessionTracker.active &&
      this.albumSessionTracker.trackIndexInSession >= 2
    );
  };

  AppController.prototype._isShowcaseAlbumContextEnabled = function () {
    return Boolean(
      this._isEffectiveShowcase() &&
      this.albumSessionTracker &&
      this.albumSessionTracker.active
    );
  };

  AppController.prototype._isShowcaseAlbumVisualsEligible = function () {
    var UI = root.BluOSTV.UI;
    var modalOpen = isAnyModalOpen(UI);
    return Boolean(
      this._isShowcaseAlbumContextEnabled() &&
      !this.state.isScreensaverActive &&
      !modalOpen
    );
  };

  function joinCreditNames(entries, maxCount) {
    var list = Array.isArray(entries) ? entries : [];
    var names = [];
    var limit = maxCount || 3;
    for (var i = 0; i < list.length && names.length < limit; i += 1) {
      var n = list[i] && typeof list[i].name === 'string' ? list[i].name.trim() : '';
      if (n && names.indexOf(n) === -1) {
        names.push(n);
      }
    }
    if (names.length === 0) return '';
    if (names.length === 1) return names[0];
    if (names.length === 2) return names[0] + ' & ' + names[1];
    return names.slice(0, -1).join(', ') + ' & ' + names[names.length - 1];
  }

  AppController.prototype._prepareShowcaseWhispers = function (whispersObj) {
    var obj = whispersObj && typeof whispersObj === 'object' ? whispersObj : null;
    if (!obj) {
      this.state.showcaseTrackWhispers = [];
      return [];
    }
    var trackItems = Array.isArray(obj.trackItems) ? obj.trackItems : [];
    var albumItems = Array.isArray(obj.albumItems) ? obj.albumItems : [];
    var selected = [];
    for (var ti = 0; ti < trackItems.length; ti += 1) {
      var tText = trackItems[ti] && typeof trackItems[ti].text === 'string' ? trackItems[ti].text.trim() : '';
      if (tText) {
        selected.push({ text: tText, scope: trackItems[ti].scope || 'track' });
      }
    }
    var unseenAlbum = (this.albumSessionTracker && typeof this.albumSessionTracker.filterUnseenWhispers === 'function')
      ? this.albumSessionTracker.filterUnseenWhispers(albumItems).kept
      : albumItems;
    var albumAdded = 0;
    for (var ai = 0; ai < unseenAlbum.length && albumAdded < 2; ai += 1) {
      var aText = unseenAlbum[ai] && typeof unseenAlbum[ai].text === 'string' ? unseenAlbum[ai].text.trim() : '';
      if (aText) {
        selected.push({ text: aText, scope: unseenAlbum[ai].scope || 'album' });
        albumAdded += 1;
      }
    }
    this.state.showcaseTrackWhispers = selected;
    return selected;
  };

  AppController.prototype._ensureShowcaseWhispers = function () {
    var uiCfg = (this.state.settings && this.state.settings.ui) || {};
    var meta = this.state.currentMetadata;
    var track = this.state.lastStatus || (meta && meta.track);
    var fetchId = this.state.trackFetchId;
    if (
      !this._isShowcaseAlbumContextEnabled() ||
      uiCfg.showcaseAmbientWhisper === false ||
      !this.metadataEngine ||
      typeof this.metadataEngine.fetchShowcaseWhispers !== 'function' ||
      !meta ||
      meta.whispers ||
      !track ||
      this.state.showcaseWhisperFetchId === fetchId
    ) {
      return;
    }
    this.state.showcaseWhisperFetchId = fetchId;
    var self = this;
    var activeSignal = this._metadataAbortController ? this._metadataAbortController.signal : null;
    Promise.resolve(this.metadataEngine.fetchShowcaseWhispers(track, {
      trackKey: this.state.currentTrackKey,
      artist: meta.artist,
      album: meta.album,
      anecdotes: meta.anecdotes,
      credits: meta.credits,
      albumSession: this.albumSessionTracker ? this.albumSessionTracker.getPromptContext() : null,
      albumBatch: this.state.preservedAlbumWhispers || null
    }, { signal: activeSignal })).then(function (whispersRes) {
      if (fetchId !== self.state.trackFetchId || !self.state.currentMetadata || !whispersRes) {
        return;
      }
      self.state.currentMetadata.whispers = whispersRes;
      if (Array.isArray(whispersRes.albumItems) && whispersRes.albumItems.length > 0) {
        self.state.preservedAlbumWhispers = whispersRes.albumItems;
      }
      self._prepareShowcaseWhispers(whispersRes);
    }).catch(function () {});
  };

  AppController.prototype._buildShowcaseWhispers = function () {
    var whispers = [];
    var meta = this.state.currentMetadata || {};

    var aiSelected = Array.isArray(this.state.showcaseTrackWhispers) ? this.state.showcaseTrackWhispers : [];
    for (var wi = 0; wi < aiSelected.length; wi += 1) {
      var aiText = aiSelected[wi] && typeof aiSelected[wi].text === 'string' ? aiSelected[wi].text.trim() : '';
      if (aiText) {
        whispers.push(aiText);
      }
    }

    if (meta.credits) {
      var writersText = joinCreditNames(meta.credits.songwriting, 3);
      if (writersText) {
        whispers.push('Written by ' + writersText);
      }

      var prodList = Array.isArray(meta.credits.production) ? meta.credits.production : [];
      if (prodList.length > 0) {
        var producerEntries = prodList.filter(function (entry) {
          var roles = Array.isArray(entry && entry.roles) ? entry.roles : [];
          return roles.some(function (r) {
            return /\bproducer\b/i.test(String(r)) || /\u05DE\u05E4\u05D9\u05E7/.test(String(r));
          });
        });
        if (producerEntries.length > 0) {
          var prodText = joinCreditNames(producerEntries, 2);
          if (prodText) {
            whispers.push('Produced by ' + prodText);
          }
        } else {
          var fallbackProd = joinCreditNames(prodList, 2);
          if (fallbackProd) {
            whispers.push('Production: ' + fallbackProd);
          }
        }
      }

      var perfList = Array.isArray(meta.credits.performers) ? meta.credits.performers : [];
      if (perfList.length > 0) {
        var perfParts = [];
        for (var pi = 0; pi < perfList.length && perfParts.length < 2; pi += 1) {
          var p = perfList[pi];
          var pName = p && typeof p.name === 'string' ? p.name.trim() : '';
          if (!pName) continue;
          var primaryRole = Array.isArray(p.roles) && p.roles[0] ? String(p.roles[0]).trim() : '';
          perfParts.push(primaryRole ? (pName + ' (' + primaryRole + ')') : pName);
        }
        if (perfParts.length > 0) {
          whispers.push(perfParts.join(' \u2022 '));
        }
      }
    }

    if (meta.album) {
      var releaseParts = [meta.album.year, meta.album.label].filter(Boolean);
      if (releaseParts.length > 0) {
        whispers.push(releaseParts.join(' \u2022 '));
      }
    }

    var dedup = [];
    for (var w = 0; w < whispers.length; w += 1) {
      if (whispers[w] && dedup.indexOf(whispers[w]) === -1) {
        dedup.push(whispers[w]);
      }
    }
    return dedup;
  };

  function oppositeWingSide(side) {
    if (side === 'left') return 'right';
    if (side === 'right') return 'left';
    return '';
  }

  AppController.prototype._hideShowcaseWhisperUI = function () {
    var UI = root.BluOSTV.UI;
    this.state.showcaseWhisperVisible = false;
    this.state.showcaseWingWhisperSide = '';
    if (UI && typeof UI.hideShowcaseWingWhisper === 'function') {
      UI.hideShowcaseWingWhisper();
    }
  };

  AppController.prototype._resetShowcaseVisualsToPrimary = function () {
    var UI = root.BluOSTV.UI;
    if (this.state.showcaseWhisperVisible) {
      this._hideShowcaseWhisperUI();
    }
    if (this.state.showcaseWingPhotoVisible || this.state.showcaseWingPhotoSide) {
      this.state.showcaseWingPhotoVisible = false;
      this.state.showcaseWingPhotoSide = '';
      if (UI && typeof UI.hideShowcaseWingPhoto === 'function') {
        UI.hideShowcaseWingPhoto();
      }
    }
    var hadOverride = this.state.showcaseGalleryIndex !== 0;
    this.state.showcaseGalleryIndex = 0;
    if (hadOverride && UI && typeof UI.clearShowcaseWings === 'function') {
      UI.clearShowcaseWings();
    }
  };

  AppController.prototype._syncShowcaseWingPhoto = function (now, items, rotationEnabled) {
    var UI = root.BluOSTV.UI;

    var wingItems = items.filter(function (it) {
      return Boolean(it && it.url && it.kind !== 'front');
    });
    if (!rotationEnabled || wingItems.length === 0) {
      if (this.state.showcaseWingPhotoVisible) {
        this.state.showcaseWingPhotoVisible = false;
        this.state.showcaseWingPhotoSide = '';
        if (UI && typeof UI.hideShowcaseWingPhoto === 'function') {
          UI.hideShowcaseWingPhoto();
        }
      }
      return;
    }

    if (!this.state.lastShowcaseRotateAt) {
      this.state.lastShowcaseRotateAt = now;
      return;
    }
    var elapsed = now - this.state.lastShowcaseRotateAt;

    if (this.state.showcaseWingPhotoVisible) {
      if (elapsed >= SHOWCASE_WINGS_PHOTO_VISIBLE_MS) {
        this.state.showcaseWingPhotoVisible = false;
        this.state.showcaseWingPhotoSide = '';
        if (UI && typeof UI.hideShowcaseWingPhoto === 'function') {
          UI.hideShowcaseWingPhoto();
        }
      }
      return;
    }

    var waitMs = this.state.showcaseWingPhotoHasShown
      ? (SHOWCASE_WINGS_PHOTO_VISIBLE_MS + SHOWCASE_WINGS_PHOTO_COOLDOWN_MS)
      : SHOWCASE_WINGS_PHOTO_INITIAL_DELAY_MS;
    if (elapsed < waitMs) {
      return;
    }

    var wIdx = this.state.showcaseGalleryIndex % wingItems.length;
    var nextItem = wingItems[wIdx];
    this.state.showcaseGalleryIndex = wIdx + 1;
    this.state.lastShowcaseRotateAt = now;
    this.state.showcaseWingPhotoHasShown = true;
    this.state.showcaseWingPhotoVisible = true;
    var prefSide = this.state.showcaseWhisperVisible ? oppositeWingSide(this.state.showcaseWingWhisperSide) : '';
    var showStamp = now;
    var self = this;

    if (UI && typeof UI.showShowcaseWingPhoto === 'function') {
      Promise.resolve().then(function () {
        return UI.showShowcaseWingPhoto(nextItem, { preferredSide: prefSide });
      }).then(function (res) {
        if (res && res.applied) {
          if (self.state.lastShowcaseRotateAt === showStamp && self.state.showcaseWingPhotoVisible) {
            self.state.showcaseWingPhotoSide = res.side || '';
          }
          if (root.BluOSTV.DebugLogger) {
            root.BluOSTV.DebugLogger.logEvent('showcase', 'wing_photo_shown', {
              index: wIdx,
              total: wingItems.length,
              side: res.side || '',
              kind: nextItem.kind || '',
              source: nextItem.source || '',
              rect: res.rect || null,
              naturalWidth: res.naturalWidth || 0,
              naturalHeight: res.naturalHeight || 0,
              wingDims: res.wingDims || null,
              url: res.url || nextItem.url
            });
          }
        } else {
          if (self.state.lastShowcaseRotateAt === showStamp) {
            self.state.showcaseWingPhotoVisible = false;
            self.state.showcaseWingPhotoSide = '';
          }
          if (root.BluOSTV.DebugLogger) {
            root.BluOSTV.DebugLogger.logEvent('showcase', 'wing_photo_skipped', {
              index: wIdx,
              total: wingItems.length,
              reason: (res && res.reason) || 'not_applied',
              kind: nextItem.kind || '',
              source: nextItem.source || '',
              wingDims: (res && res.wingDims) || null,
              centerRect: (res && res.centerRect) || null,
              containerRect: (res && res.containerRect) || null,
              url: (res && res.url) || nextItem.url
            });
          }
        }
      }, function (err) {
        if (self.state.lastShowcaseRotateAt === showStamp) {
          self.state.showcaseWingPhotoVisible = false;
          self.state.showcaseWingPhotoSide = '';
        }
        if (root.BluOSTV.DebugLogger) {
          root.BluOSTV.DebugLogger.logEvent('showcase', 'wing_photo_error', {
            index: wIdx,
            message: err && err.message ? err.message : String(err || 'unknown error'),
            url: nextItem.url
          });
        }
      });
    }
  };

  AppController.prototype._syncShowcaseAlbumVisuals = function (nowMs) {
    var UI = root.BluOSTV.UI;
    var now = typeof nowMs === 'number' ? nowMs : Date.now();

    if (!this._isShowcaseAlbumContextEnabled()) {
      this._resetShowcaseVisualsToPrimary();
      return;
    }

    var uiCfg = (this.state.settings && this.state.settings.ui) || {};

    // When paused for Settings modal or idle screensaver, hide whisper/wings cleanly
    // without wiping the current gallery index.
    if (!this._isShowcaseAlbumVisualsEligible()) {
      if (this.state.showcaseWhisperVisible) {
        this._hideShowcaseWhisperUI();
      }
      if (this.state.showcaseWingPhotoVisible) {
        this.state.showcaseWingPhotoVisible = false;
        this.state.showcaseWingPhotoSide = '';
        if (UI && typeof UI.hideShowcaseWingPhoto === 'function') {
          UI.hideShowcaseWingPhoto();
        }
      }
      if (uiCfg.showcaseAlbumRotation === false && this.state.showcaseGalleryIndex !== 0) {
        this._resetShowcaseVisualsToPrimary();
      }
      return;
    }

    var gallery = this.state.currentMetadata && this.state.currentMetadata.gallery;
    var items = (gallery && Array.isArray(gallery.items)) ? gallery.items : [];
    var rotationEnabled = uiCfg.showcaseAlbumRotation !== false;

    // 1. Visual Gallery (Ambient Wings fades secondary photo into side flanks)
    this._syncShowcaseWingPhoto(now, items, rotationEnabled);

    // 2. Ambient Whisper (strictly during active album sessions; ON by default, opt-out)
    if (uiCfg.showcaseAmbientWhisper !== false) {
      this._ensureShowcaseWhispers();
      var whispers = this._buildShowcaseWhispers();
      if (whispers.length > 0) {
        if (!this.state.lastShowcaseWhisperCycleAt) {
          this.state.lastShowcaseWhisperCycleAt = now;
        }
        var elapsed = now - this.state.lastShowcaseWhisperCycleAt;
        var whisperWaitMs = this.state.showcaseWhisperHasShownThisTrack
          ? SHOWCASE_WHISPER_CYCLE_MS
          : SHOWCASE_WHISPER_INITIAL_DELAY_MS;
        if (!this.state.showcaseWhisperVisible && elapsed >= whisperWaitMs) {
          var wIdx = this.state.showcaseWhisperIndex % whispers.length;
          var wText = whispers[wIdx];
          this.state.showcaseWhisperIndex = wIdx + 1;
          this.state.lastShowcaseWhisperCycleAt = now;

          var shown = true;
          var side = '';
          var wRes = null;
          var prefWhisperSide = this.state.showcaseWingPhotoVisible
            ? oppositeWingSide(this.state.showcaseWingPhotoSide)
            : '';
          if (UI && typeof UI.showShowcaseWingWhisper === 'function') {
            wRes = UI.showShowcaseWingWhisper(wText, { preferredSide: prefWhisperSide });
            shown = Boolean(wRes && wRes.applied);
            side = (wRes && wRes.side) || '';
          }

          if (shown) {
            this.state.showcaseWhisperHasShownThisTrack = true;
            this.state.showcaseWhisperVisible = true;
            this.state.showcaseWingWhisperSide = side;
            if (this.albumSessionTracker && typeof this.albumSessionTracker.recordShownWhisper === 'function') {
              this.albumSessionTracker.recordShownWhisper(wText);
            }
            if (root.BluOSTV.DebugLogger) {
              root.BluOSTV.DebugLogger.logEvent('showcase', 'ambient_whisper_shown', {
                index: wIdx,
                side: side,
                text: wText
              });
            }
          } else if (root.BluOSTV.DebugLogger) {
            root.BluOSTV.DebugLogger.logEvent('showcase', 'wing_whisper_skipped', {
              index: wIdx,
              reason: (wRes && wRes.reason) || 'not_applied',
              wingDims: (wRes && wRes.wingDims) || null,
              measured: (wRes && wRes.measured) || null
            });
          }
        } else if (this.state.showcaseWhisperVisible && elapsed >= SHOWCASE_WHISPER_VISIBLE_MS) {
          this._hideShowcaseWhisperUI();
        }
      }
    } else if (this.state.showcaseWhisperVisible) {
      this._hideShowcaseWhisperUI();
    }
  };

  AppController.prototype.stepView = function (delta, options) {
    var opts = options || {};
    var views = this.state.availableViews;

    if (opts.manual && this.state.userLockedShowcase) {
      this.state.userLockedShowcase = false;
      this._persistSettingsPatch({ ui: { viewMode: 'cycling' } });
      this._updateEffectiveMode();
      if (views.length > 0 && this.state.currentViewId) {
        this.selectViewById(this.state.currentViewId, opts);
      }
      return;
    }

    if (views.length === 0) {
      return;
    }

    var currentIndex = 0;
    for (var i = 0; i < views.length; i += 1) {
      if (views[i].id === this.state.currentViewId) {
        currentIndex = i;
        break;
      }
    }

    var stepDir = Number(delta) || 1;
    var nextIndex = (currentIndex + stepDir + views.length) % views.length;
    if (!opts.manual && stepDir > 0 && nextIndex <= currentIndex) {
      this.state.viewCyclePassCount = (this.state.viewCyclePassCount || 0) + 1;
    }

    if (!opts.manual && stepDir > 0 && this._isAlbumFollowupCycle() && views.length > 1) {
      var hasTrackUnique = views.some(function (v) { return Boolean(TRACK_UNIQUE_VIEW_IDS[v.id]); });
      if (hasTrackUnique && (this.state.viewCyclePassCount % 2 === 1)) {
        var skippedIds = [];
        for (var tries = 0; tries < views.length; tries += 1) {
          var cand = views[nextIndex];
          if (!STATIC_ALBUM_VIEW_IDS[cand.id]) {
            break;
          }
          skippedIds.push(cand.id);
          var adv = (nextIndex + 1) % views.length;
          if (adv <= nextIndex) {
            this.state.viewCyclePassCount = (this.state.viewCyclePassCount || 0) + 1;
          }
          nextIndex = adv;
          if (this.state.viewCyclePassCount % 2 === 0) {
            break;
          }
        }
        if (skippedIds.length > 0 && root.BluOSTV.DebugLogger) {
          root.BluOSTV.DebugLogger.logDecision('views.cycle', 'skipped_unchanged_album_views', {
            skippedViewIds: skippedIds,
            selectedViewId: views[nextIndex].id,
            passCount: this.state.viewCyclePassCount,
            trackIndexInSession: this.albumSessionTracker.trackIndexInSession
          });
        }
      }
    }

    this.selectViewById(views[nextIndex].id, opts);
  };

  AppController.prototype._handleBluOSStatus = function (status) {
    var UI = root.BluOSTV.UI;
    var prevState = this.state.lastStatus ? this.state.lastStatus.state : '';
    var nextState = status ? status.state : '';
    this.state.lastStatus = status;

    if (nextState !== prevState && root.BluOSTV.DebugLogger) {
      root.BluOSTV.DebugLogger.logEvent('bluos', 'playback_state', {
        from: prevState,
        to: nextState,
        service: status && status.service ? status.service : ''
      });
    }

    var isPlaying = Boolean(status && (status.state === 'play' || status.state === 'stream'));
    if (isPlaying) {
      this.state.pausedSinceAt = 0;
      if (this.state.isScreensaverActive) {
        this._wakeScreensaver();
      }
    } else if (!this.state.pausedSinceAt) {
      this.state.pausedSinceAt = Date.now();
    }
    this._syncKeepScreenAwake();
    this._syncProgressPauseDim();
    this._syncShowcaseOledDimming();

    var hasTrackIdentity = Boolean(
      status &&
      (
        (status.title && String(status.title).trim()) ||
        (status.artist && String(status.artist).trim()) ||
        (status.album && String(status.album).trim())
      )
    );
    var trackKey = hasTrackIdentity
      ? [status.title || '', status.artist || '', status.album || ''].join('::').trim().toLowerCase()
      : '';

    if (trackKey !== this.state.currentTrackKey) {
      this._onTrackChanged(trackKey, status);
    } else {
      if (status && status.isLiveRadio) {
        if (status.state === 'stop' || status.state === 'pause') {
          this._clearRadioSettleTimer();
          this.state.pendingRadioFetchKey = '';
          this.state.pendingRadioFetchId = 0;
        } else if (
          this.state.pendingRadioFetchKey === trackKey &&
          status.radioHasTrack &&
          (status.state === 'stream' || status.state === 'play') &&
          this._pendingRadioFetchCtx &&
          this._pendingRadioFetchCtx.fetchId === this.state.trackFetchId
        ) {
          var pendingCtx = this._pendingRadioFetchCtx;
          this.state.pendingRadioFetchKey = '';
          this.state.pendingRadioFetchId = 0;
          this._scheduleRadioMetadataFetch(status, pendingCtx.fetchId, pendingCtx.abortSignal, pendingCtx);
        }
      }
      var effectiveSecs = this._resolveEffectiveSecs(status);
      if (this.albumSessionTracker && status && typeof status.secs === 'number') {
        this.albumSessionTracker.updatePlaybackProgress(effectiveSecs);
      }
      if (UI) {
        UI.renderNowPlaying(status, this.state.currentMetadata, this.state.settings);
        if (status && typeof UI.updateProgress === 'function') {
          UI.updateProgress(effectiveSecs, status.totlen || 0, status.canSeek);
        }
        this._syncLyricHighlight(effectiveSecs);
      }
    }
    if (this.scrobbler) {
      this.scrobbler.onStatus(status);
    }
    this._finishAppBootReveal();
  };

  /** Returns live sub-second playback position when status matches the active BluOSController snapshot. */
  AppController.prototype._resolveEffectiveSecs = function (status) {
    if (
      this.bluosController &&
      typeof this.bluosController.getCurrentSecs === 'function' &&
      typeof this.bluosController.getLastStatus === 'function' &&
      this.bluosController.getLastStatus() === status
    ) {
      return this.bluosController.getCurrentSecs();
    }
    return (status && typeof status.secs === 'number') ? status.secs : 0;
  };

  // =========================================================================
  // 3. TRACK TRANSITION & METADATA ORCHESTRATION
  // =========================================================================

  /** Captures cross-track reusable album assets (gallery, tracklist, baseline, whispers, stories) before tracker advance. */
  AppController.prototype._capturePrevAlbumContext = function () {
    return {
      prevTrackerAlbumKey: (this.albumSessionTracker && this.albumSessionTracker.albumKey) || '',
      prevAlbumActive: Boolean(this.albumSessionTracker && this.albumSessionTracker.active),
      prevAlbumKey: (this.albumSessionTracker && this.albumSessionTracker.active) ? (this.albumSessionTracker.albumKey || '') : '',
      prevAlbumBaseline: (this.albumSessionTracker && this.albumSessionTracker.albumCreditsBaseline) ||
        this.state.preservedAlbumCreditsBaseline ||
        null,
      prevGallery: (this.state.currentMetadata && this.state.currentMetadata.gallery) || null,
      prevMbTracklist: (this.state.currentMetadata && this.state.currentMetadata.mbTracklist) || null,
      prevAlbumWhispers: (this.state.currentMetadata && this.state.currentMetadata.whispers && Array.isArray(this.state.currentMetadata.whispers.albumItems) && this.state.currentMetadata.whispers.albumItems.length > 0)
        ? this.state.currentMetadata.whispers.albumItems
        : (Array.isArray(this.state.preservedAlbumWhispers) ? this.state.preservedAlbumWhispers : null),
      prevAlbumStories: (this.state.currentMetadata && this.state.currentMetadata.anecdotes && Array.isArray(this.state.currentMetadata.anecdotes.albumBatch) && this.state.currentMetadata.anecdotes.albumBatch.length > 0)
        ? this.state.currentMetadata.anecdotes.albumBatch
        : (Array.isArray(this.state.preservedAlbumStories) ? this.state.preservedAlbumStories : null),
      prevViewId: this.state.currentViewId || ''
    };
  };

  /** Resets per-track cycle/whisper state, preserving album-level batches when staying on the same album. */
  AppController.prototype._resetTrackSessionState = function (trackKey, prev, nextAlbumActive, nextAlbumKey, continuingSameAlbumSession) {
    var DebugLogger = root.BluOSTV.DebugLogger;
    this._clearPinnedHoldTimer();
    this._clearShowcaseFallbackTimer();
    this.state.settledMetadataSections = Object.create(null);
    this.state.pinnedHoldActive = false;
    this.state.pinnedHoldExpired = false;
    this.state.currentTrackKey = trackKey;
    this.state.trackFetchId += 1;
    var fetchId = this.state.trackFetchId;

    this.state.manualOverrideUntil = 0;
    this.state.lastViewSwitchAt = Date.now();
    this.state.lastAnecdoteSwitchAt = Date.now();
    this.state.anecdoteManualOverrideUntil = 0;
    this.state.anecdoteViewShownThisTrack = false;
    this.state.lastGallerySwitchAt = Date.now();
    this.state.galleryManualOverrideUntil = 0;
    if (continuingSameAlbumSession) {
      this.state.preservedAlbumWhispers = prev.prevAlbumWhispers;
      this.state.preservedAlbumStories = prev.prevAlbumStories;
      if (DebugLogger && this.state.showcaseGalleryIndex > 0) {
        DebugLogger.logEvent('showcase', 'visual_session_preserved', {
          index: this.state.showcaseGalleryIndex,
          albumKey: nextAlbumKey
        });
      }
    } else {
      this.state.showcaseGalleryIndex = 0;
      this.state.lastShowcaseRotateAt = Date.now();
      this.state.showcaseWingPhotoVisible = false;
      this.state.showcaseWingPhotoHasShown = false;
      this.state.showcaseWingPhotoSide = '';
      this.state.preservedAlbumWhispers = null;
      this.state.preservedAlbumStories = null;
    }

    var nextTrackerAlbumKey = (this.albumSessionTracker && this.albumSessionTracker.albumKey) || '';
    var sameAlbumIdentity = Boolean(trackKey && prev.prevTrackerAlbumKey && nextTrackerAlbumKey && prev.prevTrackerAlbumKey === nextTrackerAlbumKey);
    this.state.preservedAlbumCreditsBaseline = sameAlbumIdentity ? prev.prevAlbumBaseline : null;

    var uiCfgNow = (this.state.settings && this.state.settings.ui) || {};
    this.state.showcaseWhisperIndex = 0;
    this.state.showcaseTrackWhispers = [];
    this.state.showcaseWhisperFetchId = (this.state.userLockedShowcase && uiCfgNow.showcaseAmbientWhisper !== false && nextAlbumActive)
      ? fetchId
      : 0;
    this.state.lastShowcaseWhisperCycleAt = Date.now();
    this.state.showcaseWhisperHasShownThisTrack = false;
    this.state.showcaseWhisperVisible = false;
    this.state.showcaseWingWhisperSide = '';
    this.state.viewCyclePassCount = 0;
    this.state.albumLandedOnTrackUnique = false;
    return fetchId;
  };

  /** Applies late-arriving BluOS playlist queue context to album session, tracklist, and baseline credits. */
  AppController.prototype._handlePlaylistQueueLoaded = function (playlist, status, fetchId, abortSignal) {
    var self = this;
    if (fetchId !== this.state.trackFetchId || !this.albumSessionTracker) {
      return;
    }
    this.state.settledMetadataSections.playlistQueue = true;
    this.state.lastPlaylistQueue = playlist || null;
    this.albumSessionTracker.applyPlaylistQueue(playlist, status);
    this._syncAlbumSessionUI();
    this._ensureShowcaseWhispers();
    var creditsTitleChanged = this._syncCreditsDeltaPresentation(null, false);
    var tracklistAfterQueue = this._recomputeTracklistView(true);
    var syncedInQueue = Boolean(tracklistAfterQueue);
    if (creditsTitleChanged && !tracklistAfterQueue && root.BluOSTV.Metadata && this.state.currentMetadata) {
      var qEnabledViews = this.state.settings && this.state.settings.ui && this.state.settings.ui.enabledViews;
      var qBuilt = root.BluOSTV.Metadata.buildAvailableViews(this.state.currentMetadata, qEnabledViews);
      this._syncAvailableViews(qBuilt.views, false);
      syncedInQueue = true;
    }
    if (!syncedInQueue && this.state.pinnedHoldActive && this._isPinnedViewSettled(this.state.pinnedViewId)) {
      this._endPinnedViewHold(true);
      if (Array.isArray(this.state.availableViews) && this.state.availableViews.length > 0) {
        this._syncAvailableViews(
          this.state.availableViews,
          Boolean(this.state.settledMetadataSections && this.state.settledMetadataSections._final)
        );
      }
    }

    var tracklistEnabledNow = !(this.state.settings && this.state.settings.ui && this.state.settings.ui.enabledViews && this.state.settings.ui.enabledViews.tracklist === false);
    if (
      this.albumSessionTracker.active &&
      this.state.mbTracklistSettled &&
      tracklistEnabledNow &&
      this.state.currentMetadata &&
      !this.state.currentMetadata.mbTracklist &&
      this.metadataEngine &&
      typeof this.metadataEngine.fetchTracklist === 'function'
    ) {
      var qCredits = this.state.currentMetadata.credits || null;
      var qCover = this.state.currentMetadata.coverArt || null;
      var qRunCount = (this.albumSessionTracker && this.albumSessionTracker.albumTotalTracks) || 0;
      Promise.resolve(this.metadataEngine.fetchTracklist(status, {
        coverArt: qCover,
        credits: qCredits,
        releaseId: (qCredits && qCredits.releaseId) || '',
        releaseGroupId: (qCredits && qCredits.releaseGroupId) || (qCover && qCover.mbid) || '',
        preferredTrackCount: qRunCount || (qCredits && qCredits.albumTotalTracks) || 0
      }, {
        signal: abortSignal
      })).then(function (lateMbTracklist) {
        if (fetchId !== self.state.trackFetchId || !lateMbTracklist) {
          return;
        }
        self._applyMetadataSection('mbTracklist', lateMbTracklist);
      }).catch(function () {});
    }

    if (
      this.albumSessionTracker.active &&
      this.state.currentMetadata &&
      this.state.currentMetadata.credits &&
      typeof this.metadataEngine.fetchAlbumCreditsBaseline === 'function' &&
      (!this.state.preservedAlbumCreditsBaseline || !this.state.preservedAlbumCreditsBaseline.bySource || !this.state.preservedAlbumCreditsBaseline.bySource.wikipedia_album)
    ) {
      this.metadataEngine.fetchAlbumCreditsBaseline(status, {
        credits: this.state.currentMetadata.credits,
        mbTracklist: this.state.currentMetadata.mbTracklist || null,
        playlistQueue: this.state.lastPlaylistQueue,
        albumSession: this.albumSessionTracker.getPromptContext(),
        preservedBaseline: this.state.preservedAlbumCreditsBaseline || null
      }, {
        signal: abortSignal
      }).then(function (lateBaseline) {
        if (fetchId !== self.state.trackFetchId || !lateBaseline) {
          return;
        }
        self._applyAlbumBaselineAndRecomputeCredits(lateBaseline, true);
      }).catch(function () {});
    }
  };

  /** Handles track transitions: aborts prior fetches, preserves album context, renders initial shell, and starts fetchAll. */
  AppController.prototype._onTrackChanged = function (trackKey, status) {
    var self = this;
    var UI = root.BluOSTV.UI;
    var Metadata = root.BluOSTV.Metadata;
    var DebugLogger = root.BluOSTV.DebugLogger;

    if (DebugLogger && typeof DebugLogger.startTrack === 'function') {
      DebugLogger.startTrack(trackKey, status);
    }

    var prevTrackKey = this.state.currentTrackKey || '';
    var wasAutoFallbackShowcase = Boolean(this.state.autoFallbackShowcase);
    var hadEditorialTrack = Boolean(prevTrackKey && !this._isEffectiveShowcase());
    var prev = this._capturePrevAlbumContext();

    if (this.albumSessionTracker) {
      if (trackKey) {
        this.albumSessionTracker.onTrackChanged(status, Date.now());
      } else {
        this.albumSessionTracker.reset('cleared_empty_track');
      }
      this._syncAlbumSessionUI();
    }

    var nextAlbumActive = Boolean(this.albumSessionTracker && this.albumSessionTracker.active);
    var nextAlbumKey = nextAlbumActive ? (this.albumSessionTracker.albumKey || '') : '';
    var continuingSameAlbumSession = Boolean(
      trackKey &&
      prev.prevAlbumActive &&
      nextAlbumActive &&
      prev.prevAlbumKey &&
      prev.prevAlbumKey === nextAlbumKey
    );

    if (this._metadataAbortController) {
      if (DebugLogger) {
        DebugLogger.logEvent('metadata', 'aborted_previous_fetch', {});
      }
      this._metadataAbortController.abort();
      this._metadataAbortController = null;
    }

    var fetchId = this._resetTrackSessionState(trackKey, prev, nextAlbumActive, nextAlbumKey, continuingSameAlbumSession);

    var preservedGallery = (
      continuingSameAlbumSession &&
      prev.prevGallery &&
      Array.isArray(prev.prevGallery.items) &&
      prev.prevGallery.items.length > 0
    ) ? prev.prevGallery : null;
    var preservedTracklist = (
      continuingSameAlbumSession &&
      prev.prevMbTracklist &&
      Array.isArray(prev.prevMbTracklist.tracks) &&
      prev.prevMbTracklist.tracks.length >= 2
    ) ? prev.prevMbTracklist : null;
    if (!continuingSameAlbumSession) {
      this.state.lastPlaylistQueue = null;
    }

    var bluosEnabled = !(this.state.settings && this.state.settings.bluos && this.state.settings.bluos.enablePlaybackControls === false);
    var initialTracklist = (Metadata && typeof Metadata.buildTracklistViewData === 'function' && (preservedTracklist || this.state.lastPlaylistQueue))
      ? Metadata.buildTracklistViewData({
          status: status,
          mbTracklist: preservedTracklist,
          playlistQueue: this.state.lastPlaylistQueue,
          albumSession: this.albumSessionTracker ? this.albumSessionTracker.getSnapshot() : null,
          canMovePlayback: status ? status.canMovePlayback : undefined,
          enablePlaybackControls: bluosEnabled
        })
      : null;

    this.state.availableViews = [];
    this.state.currentViewId = '';
    this.state.mbTracklistSettled = false;
    this.state.currentMetadata = {
      track: status || {},
      coverArt: { url: (status && status.image) || '', source: 'bluos', sourceLabel: '' },
      lyrics: null,
      artist: null,
      album: null,
      anecdotes: null,
      credits: null,
      gallery: preservedGallery,
      mbTracklist: preservedTracklist,
      tracklist: initialTracklist,
      whispers: null,
      related: null
    };

    var enabledViews = this.state.settings && this.state.settings.ui && this.state.settings.ui.enabledViews;
    var initialBuilt = ((preservedGallery || initialTracklist) && Metadata && typeof Metadata.buildAvailableViews === 'function')
      ? Metadata.buildAvailableViews(this.state.currentMetadata, enabledViews)
      : { views: [] };
    var hasPreservedGalleryView = Boolean(
      preservedGallery &&
      initialBuilt.views.some(function (v) { return v && v.id === 'gallery'; })
    );
    if (!hasPreservedGalleryView) {
      this.state.galleryViewShown = false;
    }
    var hasPreservedTracklistView = Boolean(
      initialTracklist &&
      initialBuilt.views.some(function (v) { return v && v.id === 'tracklist'; })
    );
    var initialPreserveIds = [];
    if (hasPreservedGalleryView) initialPreserveIds.push('gallery');
    if (hasPreservedTracklistView) initialPreserveIds.push('tracklist');

    if (UI) {
      UI.clearStageViews(initialPreserveIds.length > 0 ? { preserveViews: initialPreserveIds } : undefined);
      if (!continuingSameAlbumSession && typeof UI.clearShowcaseWings === 'function') {
        UI.clearShowcaseWings();
      } else if (typeof UI.hideShowcaseWingWhisper === 'function') {
        UI.hideShowcaseWingWhisper();
      }
      UI.renderNowPlaying(status, this.state.currentMetadata, this.state.settings);
      if (
        status &&
        typeof UI.updateProgress === 'function' &&
        this.bluosController &&
        typeof this.bluosController.getLastStatus === 'function' &&
        this.bluosController.getLastStatus() === status
      ) {
        UI.updateProgress(this._resolveEffectiveSecs(status), status.totlen || 0, status.canSeek);
      }
      if (initialBuilt.views.length > 0) {
        if (hasPreservedGalleryView && DebugLogger && typeof DebugLogger.logDecision === 'function') {
          DebugLogger.logDecision('views.gallery', 'preserved_album_gallery', {
            albumKey: nextAlbumKey,
            itemCount: preservedGallery.items.length,
            wasActiveView: prev.prevViewId === 'gallery'
          });
        }
        var preserveGallery = Boolean(
          hasPreservedGalleryView &&
          (
            (this.state.cycleUserPaused && this.state.pinnedViewId === 'gallery') ||
            ((!this.state.cycleUserPaused || !this.state.pinnedViewId) && prev.prevViewId === 'gallery')
          )
        );
        var preserveTracklist = Boolean(
          hasPreservedTracklistView &&
          (
            (this.state.cycleUserPaused && this.state.pinnedViewId === 'tracklist') ||
            ((!this.state.cycleUserPaused || !this.state.pinnedViewId) && prev.prevViewId === 'tracklist')
          )
        );
        if (preserveGallery || preserveTracklist) {
          this.state.currentViewId = preserveGallery ? 'gallery' : 'tracklist';
          this._syncAvailableViews(initialBuilt.views, false);
        } else {
          this.state.availableViews = initialBuilt.views;
          if (typeof UI.renderAllViews === 'function') {
            UI.renderAllViews(initialBuilt.views);
          }
          if (typeof UI.renderStageNavigation === 'function') {
            UI.renderStageNavigation(initialBuilt.views, '');
          }
        }
      }
      this._refreshCycleStatusUI();
    }

    if (!trackKey || !this.metadataEngine || !Metadata) {
      this._endPinnedViewHold(false);
      var deferEmptyFallback = Boolean(!trackKey && hadEditorialTrack && this.metadataEngine && Metadata);
      this._scheduleAutoFallbackShowcase('empty_track', fetchId, { immediate: !deferEmptyFallback });
      this._syncAdaptiveAccentColor();
      return;
    }

    this._clearRadioSettleTimer();
    this.state.pendingRadioFetchKey = '';
    this.state.pendingRadioFetchId = 0;

    var isNonTrack = this._isNonTrackInputStatus(status);
    var isLiveRadio = Boolean(status && status.isLiveRadio);
    var isStationOnlyRadio = this._isStationOnlyRadioStatus(status);
    if (isNonTrack || isStationOnlyRadio) {
      this._endPinnedViewHold(false);
    }
    if (this.state.exploreTrail && this.state.exploreTrail.length > 0) {
      if (!trackKey || isNonTrack || isStationOnlyRadio) {
        this.exitExploreToLive();
      } else {
        this.state.exploreTrackChangedInfo = (status && status.title)
          ? { title: status.title, artist: status.artist || '' }
          : null;
        this._syncExploreUI();
      }
    }
    if (isNonTrack) {
      this._scheduleAutoFallbackShowcase('non_track', fetchId, { immediate: true });
    } else if (isStationOnlyRadio) {
      this._scheduleAutoFallbackShowcase('station_radio', fetchId, { immediate: !hadEditorialTrack });
    } else {
      if (initialBuilt.views.length > 0) {
        this.state.autoFallbackShowcase = false;
      } else if (wasAutoFallbackShowcase) {
        this.state.autoFallbackShowcase = true;
      } else {
        this.state.autoFallbackShowcase = false;
      }
      this._updateEffectiveMode();
    }

    var abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._metadataAbortController = abortController;
    var abortSignal = abortController ? abortController.signal : null;
    this._syncAdaptiveAccentColor(abortSignal);

    if (isStationOnlyRadio) {
      this.state.settledMetadataSections.playlistQueue = true;
      this.state.settledMetadataSections._final = true;
      if (DebugLogger && typeof DebugLogger.logDecision === 'function') {
        DebugLogger.logDecision('metadata.fetchAll', 'skipped_station_only_radio', {
          title: status && status.title ? status.title : '',
          station: status && status.station ? status.station : '',
          service: status && status.service ? status.service : ''
        });
      }
      return;
    }

    if (!isNonTrack && !isLiveRadio && this.albumSessionTracker && this.bluosController && typeof this.bluosController.fetchPlaylistQueue === 'function') {
      Promise.resolve(this.bluosController.fetchPlaylistQueue({
        signal: abortSignal
      })).then(function (playlist) {
        self._handlePlaylistQueueLoaded(playlist, status, fetchId, abortSignal);
      }).catch(function () {
        if (fetchId !== self.state.trackFetchId) {
          return;
        }
        self.state.settledMetadataSections.playlistQueue = true;
        if (self.state.pinnedHoldActive && self._isPinnedViewSettled(self.state.pinnedViewId)) {
          self._endPinnedViewHold(true);
          if (Array.isArray(self.state.availableViews) && self.state.availableViews.length > 0) {
            self._syncAvailableViews(
              self.state.availableViews,
              Boolean(self.state.settledMetadataSections && self.state.settledMetadataSections._final)
            );
          }
        }
      });
    } else {
      this.state.settledMetadataSections.playlistQueue = true;
    }

    if (
      !isNonTrack &&
      this.state.cycleUserPaused &&
      this.state.pinnedViewId &&
      this._isPinnedViewEnabled(this.state.pinnedViewId) &&
      !this._isEffectiveShowcase() &&
      !this._findPinnedViewMatch(this.state.availableViews, this.state.pinnedViewId, false) &&
      !this._isPinnedViewSettled(this.state.pinnedViewId)
    ) {
      this._startPinnedViewHold(fetchId);
    }

    var fetchContext = {
      fetchId: fetchId,
      abortSignal: abortSignal,
      preservedGallery: preservedGallery,
      preservedTracklist: preservedTracklist,
      bluosEnabled: bluosEnabled,
      continuingSameAlbumSession: continuingSameAlbumSession,
      prevAlbumWhispers: prev.prevAlbumWhispers,
      prevAlbumStories: prev.prevAlbumStories
    };

    if (isLiveRadio && status.radioHasTrack) {
      if (status.state === 'connecting') {
        this.state.pendingRadioFetchKey = trackKey;
        this.state.pendingRadioFetchId = fetchId;
        this._pendingRadioFetchCtx = fetchContext;
        if (DebugLogger && typeof DebugLogger.logDecision === 'function') {
          DebugLogger.logDecision('metadata.fetchAll', 'deferred_radio_connecting', {
            trackKey: trackKey,
            station: status.station || ''
          });
        }
        return;
      }
      this._scheduleRadioMetadataFetch(status, fetchId, abortSignal, fetchContext);
      return;
    }

    this._startMetadataFetch(status, fetchId, abortSignal, fetchContext);
  };

  AppController.prototype._clearRadioSettleTimer = function () {
    if (this._radioSettleTimer !== null) {
      clearTimeout(this._radioSettleTimer);
      this._radioSettleTimer = null;
    }
    this._pendingRadioFetchCtx = null;
  };

  AppController.prototype._scheduleRadioMetadataFetch = function (status, fetchId, abortSignal, fetchContext) {
    var self = this;
    this._clearRadioSettleTimer();
    var delayMs = (typeof this._radioSettleDelayMs === 'number' && Number.isFinite(this._radioSettleDelayMs) && this._radioSettleDelayMs >= 0)
      ? this._radioSettleDelayMs
      : DEFAULT_RADIO_SETTLE_DELAY_MS;
    if (delayMs <= 0) {
      this._startMetadataFetch(status, fetchId, abortSignal, fetchContext);
      return;
    }
    this._radioSettleTimer = setTimeout(function () {
      self._radioSettleTimer = null;
      if (fetchId !== self.state.trackFetchId || (abortSignal && abortSignal.aborted)) {
        return;
      }
      self._startMetadataFetch(status, fetchId, abortSignal, fetchContext);
    }, delayMs);
    if (this._radioSettleTimer && typeof this._radioSettleTimer.unref === 'function') {
      this._radioSettleTimer.unref();
    }
  };

  AppController.prototype._startMetadataFetch = function (status, fetchId, abortSignal, fetchContext) {
    var self = this;
    var DebugLogger = root.BluOSTV.DebugLogger;
    var ctx = fetchContext || {};
    this.metadataEngine.fetchAll(status, {
      signal: abortSignal,
      albumSession: this.albumSessionTracker ? this.albumSessionTracker.getPromptContext() : null,
      getAlbumSession: function () { return self.albumSessionTracker ? self.albumSessionTracker.getPromptContext() : null; },
      getPlaylistQueue: function () { return self.state.lastPlaylistQueue || null; },
      showcaseActive: Boolean(this.state.userLockedShowcase),
      preservedGallery: ctx.preservedGallery || null,
      preservedTracklist: ctx.preservedTracklist || null,
      preservedAlbumBaseline: this.state.preservedAlbumCreditsBaseline || null,
      playlistQueue: this.state.lastPlaylistQueue,
      canMovePlayback: status ? status.canMovePlayback : undefined,
      enablePlaybackControls: ctx.bluosEnabled,
      preservedAlbumWhispers: ctx.continuingSameAlbumSession ? ctx.prevAlbumWhispers : null,
      preservedAlbumStories: ctx.continuingSameAlbumSession ? ctx.prevAlbumStories : null,
      onSection: function (sectionName, sectionValue) {
        if (fetchId !== self.state.trackFetchId) {
          return;
        }
        self._applyMetadataSection(sectionName, sectionValue);
      }
    }).then(function (fullMetadata) {
      if (fetchId !== self.state.trackFetchId) {
        return;
      }
      self._applyFullMetadata(fullMetadata);
    }).catch(function (err) {
      if (fetchId !== self.state.trackFetchId) {
        return;
      }
      self.state.settledMetadataSections._final = true;
      self._endPinnedViewHold(true);
      if (DebugLogger && typeof DebugLogger.logError === 'function') {
        DebugLogger.logError('metadata.fetchAll', err);
      }
      if (self.state.availableViews.length === 0) {
        self._scheduleAutoFallbackShowcase('no_views', fetchId);
      } else if (!self.state.currentViewId) {
        self._syncAvailableViews(self.state.availableViews, true);
      }
    });
  };

  AppController.prototype._isStationOnlyRadioStatus = function (status) {
    var Metadata = root.BluOSTV && root.BluOSTV.Metadata;
    if (Metadata && typeof Metadata.isStationOnlyRadio === 'function') {
      return Boolean(Metadata.isStationOnlyRadio(status));
    }
    return Boolean(status && status.isLiveRadio && !status.radioHasTrack);
  };

  AppController.prototype._isNonTrackInputStatus = function (status) {
    var Metadata = root.BluOSTV && root.BluOSTV.Metadata;
    if (Metadata && typeof Metadata.isNonTrackInput === 'function') {
      return Boolean(Metadata.isNonTrackInput(status));
    }
    var s = status || {};
    var artist = String(s.artist || s.title2 || '').trim();
    var album = String(s.album || s.title3 || '').trim();
    if (artist || album) {
      return false;
    }
    var service = String(s.service || '').trim();
    var streamUrl = String(s.streamUrl || '').trim();
    return /^capture$/i.test(service) || /^capture:/i.test(streamUrl);
  };

  AppController.prototype._recomputeTracklistView = function (triggerSync) {
    var Metadata = root.BluOSTV.Metadata;
    if (!this.state.currentMetadata || !Metadata || typeof Metadata.buildTracklistViewData !== 'function') {
      return null;
    }
    var bluosEnabled = !(this.state.settings && this.state.settings.bluos && this.state.settings.bluos.enablePlaybackControls === false);
    var st = this.state.lastStatus || this.state.currentMetadata.track || {};
    var nextTracklist = Metadata.buildTracklistViewData({
      status: st,
      mbTracklist: this.state.currentMetadata.mbTracklist || null,
      playlistQueue: this.state.lastPlaylistQueue || null,
      albumSession: this.albumSessionTracker ? this.albumSessionTracker.getSnapshot() : null,
      canMovePlayback: st.canMovePlayback,
      enablePlaybackControls: bluosEnabled
    });
    this.state.currentMetadata.tracklist = nextTracklist;
    if (root.BluOSTV.DebugLogger && typeof root.BluOSTV.DebugLogger.logDecision === 'function') {
      var durCount = (nextTracklist && Array.isArray(nextTracklist.tracks))
        ? nextTracklist.tracks.filter(function (t) { return typeof t.durationSecs === 'number' && t.durationSecs > 0; }).length
        : 0;
      root.BluOSTV.DebugLogger.logDecision('views.tracklist', nextTracklist ? 'merged' : 'empty', {
        source: nextTracklist ? nextTracklist.source : 'none',
        totalTracks: nextTracklist && nextTracklist.tracks ? nextTracklist.tracks.length : 0,
        durationsKnownCount: durCount,
        hasMbTracklist: Boolean(this.state.currentMetadata.mbTracklist),
        hasPlaylistQueue: Boolean(this.state.lastPlaylistQueue && Array.isArray(this.state.lastPlaylistQueue.songs) && this.state.lastPlaylistQueue.songs.length)
      });
    }
    if (triggerSync) {
      var enabledViews = this.state.settings && this.state.settings.ui && this.state.settings.ui.enabledViews;
      var built = Metadata.buildAvailableViews(this.state.currentMetadata, enabledViews);
      this._syncAvailableViews(built.views, false);
    }
    return nextTracklist;
  };

  AppController.prototype._syncCreditsDeltaPresentation = function (creditsObj, syncViewsNow) {
    var curCredits = creditsObj || (this.state.currentMetadata && this.state.currentMetadata.credits) || null;
    if (!curCredits || !curCredits.delta || typeof curCredits.delta !== 'object') {
      return false;
    }
    var delta = curCredits.delta;
    var isAlbumContext = Boolean(
      (this.albumSessionTracker && this.albumSessionTracker.active) ||
      (typeof delta.priorTracksCount === 'number' && delta.priorTracksCount > 0)
    );
    var nextTitle = isAlbumContext ? 'Core Album Lineup' : 'Performers & Production';
    var changed = (delta.isAlbumContext !== isAlbumContext) || (delta.coreGroupTitle !== nextTitle);
    delta.isAlbumContext = isAlbumContext;
    delta.coreGroupTitle = nextTitle;
    if (changed && syncViewsNow && root.BluOSTV && root.BluOSTV.Metadata && this.state.currentMetadata) {
      var enabledViews = this.state.settings && this.state.settings.ui && this.state.settings.ui.enabledViews;
      var rebuilt = root.BluOSTV.Metadata.buildAvailableViews(this.state.currentMetadata, enabledViews);
      this._syncAvailableViews(rebuilt.views, false);
    }
    return changed;
  };

  AppController.prototype._applyAlbumBaselineAndRecomputeCredits = function (baseline, syncViewsNow) {
    if (!baseline || !baseline.bySource) {
      return false;
    }
    var merged = Object.assign(
      {},
      (this.state.preservedAlbumCreditsBaseline && this.state.preservedAlbumCreditsBaseline.bySource) || {},
      baseline.bySource || {}
    );
    var combinedBaseline = Object.assign({}, baseline, { bySource: merged });
    this.state.preservedAlbumCreditsBaseline = combinedBaseline;
    if (this.albumSessionTracker && typeof this.albumSessionTracker.applyAlbumCreditsBaseline === 'function') {
      this.albumSessionTracker.applyAlbumCreditsBaseline(combinedBaseline);
    }
    var curCredits = this.state.currentMetadata && this.state.currentMetadata.credits;
    if (curCredits && this.albumSessionTracker && typeof this.albumSessionTracker.computeCreditsDelta === 'function') {
      curCredits.delta = this.albumSessionTracker.computeCreditsDelta(this.state.currentTrackKey, curCredits);
      this._syncCreditsDeltaPresentation(curCredits, false);
      if (syncViewsNow && root.BluOSTV && root.BluOSTV.Metadata) {
        var enabledViews = this.state.settings && this.state.settings.ui && this.state.settings.ui.enabledViews;
        var rebuilt = root.BluOSTV.Metadata.buildAvailableViews(this.state.currentMetadata, enabledViews);
        this._syncAvailableViews(rebuilt.views, false);
      }
    }
    return true;
  };

  AppController.prototype._applyMetadataSection = function (sectionName, sectionValue) {
    var Metadata = root.BluOSTV.Metadata;
    var UI = root.BluOSTV.UI;
    if (!this.state.currentMetadata || !Metadata) {
      return;
    }

    this.state.settledMetadataSections[sectionName] = true;
    this.state.currentMetadata[sectionName] = sectionValue;
    var activeSignal = this._metadataAbortController ? this._metadataAbortController.signal : null;

    if (sectionName === 'coverArt' && UI && this.state.lastStatus) {
      UI.renderNowPlaying(this.state.lastStatus, this.state.currentMetadata, this.state.settings);
      this._syncAdaptiveAccentColor(activeSignal);
    } else if (sectionName === 'albumCreditsBaseline' && sectionValue) {
      this._applyAlbumBaselineAndRecomputeCredits(sectionValue, false);
    } else if (sectionName === 'credits' && sectionValue) {
      if (this.albumSessionTracker) {
        if (typeof this.albumSessionTracker.computeCreditsDelta === 'function') {
          sectionValue.delta = this.albumSessionTracker.computeCreditsDelta(this.state.currentTrackKey, sectionValue);
        }
        if (sectionValue.albumTotalTracks || sectionValue.albumTrackNumber) {
          this.albumSessionTracker.applyReleaseMetadata({
            primaryType: sectionValue.releasePrimaryType === 'Album' ? 'Album' : '',
            trackCount: sectionValue.albumTotalTracks || 0,
            trackNumber: sectionValue.albumTrackNumber || 0
          }, this.state.lastStatus);
          this._syncAlbumSessionUI();
        }
        this._syncCreditsDeltaPresentation(sectionValue, false);
      }
      if (sectionValue.releaseGroupId) {
        this._retryAdaptiveColorFromCredits(sectionValue, activeSignal);
      }
    } else if (sectionName === 'crossovers' && sectionValue && Array.isArray(sectionValue.items) && sectionValue.items.length > 0 && this.albumSessionTracker) {
      if (typeof this.albumSessionTracker.recordSeenCollaborators === 'function') {
        this.albumSessionTracker.recordSeenCollaborators(sectionValue.items);
      }
    } else if (sectionName === 'mbTracklist') {
      this.state.mbTracklistSettled = true;
      if (this.albumSessionTracker && sectionValue && Array.isArray(sectionValue.tracks) && sectionValue.tracks.length > 0) {
        this.albumSessionTracker.applyReleaseMetadata({
          primaryType: sectionValue.primaryType || '',
          trackCount: sectionValue.tracks.length,
          tracks: sectionValue.tracks
        }, this.state.lastStatus);
        this._syncAlbumSessionUI();
        this._syncCreditsDeltaPresentation(null, false);
      }
      this._recomputeTracklistView(false);
    } else if (sectionName === 'anecdotes' && sectionValue) {
      if (Array.isArray(sectionValue.albumBatch) && sectionValue.albumBatch.length > 0) {
        this.state.preservedAlbumStories = sectionValue.albumBatch;
      }
    } else if (sectionName === 'whispers' && sectionValue) {
      if (Array.isArray(sectionValue.albumItems) && sectionValue.albumItems.length > 0) {
        this.state.preservedAlbumWhispers = sectionValue.albumItems;
      }
      this._prepareShowcaseWhispers(sectionValue);
    }

    var enabledViews = this.state.settings && this.state.settings.ui && this.state.settings.ui.enabledViews;
    var built = Metadata.buildAvailableViews(this.state.currentMetadata, enabledViews);
    this._syncAvailableViews(built.views, false);
    if (this.scrobbler) {
      this.scrobbler.updateTrackMetadata(this.state.currentTrackKey, this.state.currentMetadata);
    }
  };

  AppController.prototype._applyFullMetadata = function (fullMetadata) {
    var UI = root.BluOSTV.UI;
    var Metadata = root.BluOSTV.Metadata;
    this.state.settledMetadataSections._final = true;
    this.state.currentMetadata = fullMetadata;
    this.state.mbTracklistSettled = true;

    if (fullMetadata && fullMetadata.anecdotes && Array.isArray(fullMetadata.anecdotes.albumBatch) &&
        fullMetadata.anecdotes.albumBatch.length > 0) {
      this.state.preservedAlbumStories = fullMetadata.anecdotes.albumBatch;
    }

    if (fullMetadata && fullMetadata.whispers) {
      if (Array.isArray(fullMetadata.whispers.albumItems) && fullMetadata.whispers.albumItems.length > 0) {
        this.state.preservedAlbumWhispers = fullMetadata.whispers.albumItems;
      }
      this._prepareShowcaseWhispers(fullMetadata.whispers);
    }

    if (fullMetadata && fullMetadata.albumCreditsBaseline) {
      this._applyAlbumBaselineAndRecomputeCredits(fullMetadata.albumCreditsBaseline, false);
    }

    if (fullMetadata && fullMetadata.credits && !fullMetadata.credits.delta &&
        this.albumSessionTracker && typeof this.albumSessionTracker.computeCreditsDelta === 'function') {
      fullMetadata.credits.delta = this.albumSessionTracker.computeCreditsDelta(this.state.currentTrackKey, fullMetadata.credits);
    }

    if (fullMetadata && fullMetadata.crossovers && Array.isArray(fullMetadata.crossovers.items) &&
        fullMetadata.crossovers.items.length > 0 && this.albumSessionTracker &&
        typeof this.albumSessionTracker.recordSeenCollaborators === 'function') {
      this.albumSessionTracker.recordSeenCollaborators(fullMetadata.crossovers.items);
    }

    if (this.albumSessionTracker && fullMetadata && fullMetadata.mbTracklist &&
        Array.isArray(fullMetadata.mbTracklist.tracks) && fullMetadata.mbTracklist.tracks.length > 0) {
      this.albumSessionTracker.applyReleaseMetadata({
        primaryType: fullMetadata.mbTracklist.primaryType || '',
        trackCount: fullMetadata.mbTracklist.tracks.length,
        tracks: fullMetadata.mbTracklist.tracks
      }, this.state.lastStatus);
      this._syncAlbumSessionUI();
    } else if (this.albumSessionTracker && fullMetadata && fullMetadata.credits &&
        (fullMetadata.credits.albumTotalTracks || fullMetadata.credits.albumTrackNumber)) {
      this.albumSessionTracker.applyReleaseMetadata({
        primaryType: fullMetadata.credits.releasePrimaryType === 'Album' ? 'Album' : '',
        trackCount: fullMetadata.credits.albumTotalTracks || 0,
        trackNumber: fullMetadata.credits.albumTrackNumber || 0
      }, this.state.lastStatus);
      this._syncAlbumSessionUI();
    }

    this._syncCreditsDeltaPresentation(fullMetadata && fullMetadata.credits, false);

    if (this.state.lastPlaylistQueue && Metadata && typeof Metadata.buildTracklistViewData === 'function') {
      this._recomputeTracklistView(false);
    }

    if (UI && this.state.lastStatus) {
      UI.renderNowPlaying(this.state.lastStatus, fullMetadata, this.state.settings);
    }

    var enabledViews = this.state.settings && this.state.settings.ui && this.state.settings.ui.enabledViews;
    var builtNow = Metadata ? Metadata.buildAvailableViews(this.state.currentMetadata, enabledViews) : null;
    var views = (!this.state.lastPlaylistQueue && Array.isArray(fullMetadata && fullMetadata.views))
      ? fullMetadata.views
      : (builtNow ? builtNow.views : []);
    var shouldFallback = Boolean(
      (!this.state.lastPlaylistQueue && fullMetadata && typeof fullMetadata.shouldFallbackToShowcase === 'boolean')
        ? fullMetadata.shouldFallbackToShowcase
        : views.length === 0
    );

    if (shouldFallback && views.length === 0) {
      this._syncAvailableViews(views, true);
    } else if (shouldFallback) {
      this._syncAvailableViews(views, true);
      this._scheduleAutoFallbackShowcase('no_views', this.state.trackFetchId);
    } else {
      this._clearShowcaseFallbackTimer();
      this.state.autoFallbackShowcase = false;
      this._syncAvailableViews(views, true);
      this._updateEffectiveMode();
    }
    var activeSignal = this._metadataAbortController ? this._metadataAbortController.signal : null;
    if (!this._retryAdaptiveColorFromCredits(fullMetadata && fullMetadata.credits, activeSignal)) {
      this._syncAdaptiveAccentColor(activeSignal);
    }
    if (this.scrobbler) {
      this.scrobbler.updateTrackMetadata(this.state.currentTrackKey, fullMetadata);
    }
  };

  AppController.prototype._syncProgressDisplayOptions = function () {
    var UI = root.BluOSTV.UI;
    var uiCfg = (this.state.settings && this.state.settings.ui) || {};
    if (UI && typeof UI.setProgressPlayheadDot === 'function') {
      UI.setProgressPlayheadDot(Boolean(uiCfg.progressPlayheadDot));
    }
    this._syncAdaptiveAccentColor(this._metadataAbortController ? this._metadataAbortController.signal : null);
  };

  AppController.prototype._getAdaptiveColorContext = function () {
    var meta = this.state.currentMetadata;
    var status = this.state.lastStatus;
    var cover = meta && meta.coverArt;
    var artUrl = (cover && cover.url) || (status && status.image) || '';
    var artSource = (cover && cover.source) || (artUrl ? 'bluos' : 'none');
    var track = (meta && meta.track) || status || {};
    var cacheKey = artUrl
      ? ('url:' + artUrl)
      : (this.state.currentTrackKey ? ('track:' + this.state.currentTrackKey) : '');
    var albumIdentity = (root.BluOSTV && root.BluOSTV.AlbumSession && typeof root.BluOSTV.AlbumSession.buildAlbumIdentity === 'function')
      ? root.BluOSTV.AlbumSession.buildAlbumIdentity(track)
      : null;
    var fallbackAlbumKey = (track && track.album)
      ? (String(track.artist || '').trim().toLowerCase() + '::' + String(track.album || '').trim().toLowerCase())
      : '';
    var rawAlbumKey = (albumIdentity && albumIdentity.albumKey) ||
      (this.albumSessionTracker && this.albumSessionTracker.albumKey) ||
      fallbackAlbumKey;
    var albumCacheKey = rawAlbumKey ? ('album:' + rawAlbumKey) : '';
    var isLiveRadio = Boolean((status && status.isLiveRadio) || (track && track.isLiveRadio));
    return {
      meta: meta,
      artUrl: artUrl,
      artSource: artSource,
      activeOverride: '',
      track: track,
      isLiveRadio: isLiveRadio,
      cacheKey: cacheKey,
      albumCacheKey: albumCacheKey
    };
  };

  AppController.prototype._retryAdaptiveColorFromCredits = function (credits, signal) {
    var uiCfg = (this.state.settings && this.state.settings.ui) || {};
    var rgId = credits && credits.releaseGroupId ? String(credits.releaseGroupId).trim() : '';
    if (!uiCfg.adaptiveAccentColor || !rgId) {
      return false;
    }
    var ctx = this._getAdaptiveColorContext();
    if (ctx.isLiveRadio || !ctx.cacheKey || ctx.artSource === 'coverartarchive') {
      return false;
    }
    if (!Object.prototype.hasOwnProperty.call(this._adaptiveColorCache, ctx.cacheKey) ||
        this._adaptiveColorCache[ctx.cacheKey] !== null) {
      return false;
    }
    var retrySig = ctx.cacheKey + '::' + rgId;
    if (this._adaptiveColorRetriedRgKeys[retrySig]) {
      return false;
    }
    this._adaptiveColorRetriedRgKeys[retrySig] = true;
    delete this._adaptiveColorCache[ctx.cacheKey];
    this._lastAdaptiveKey = '';
    this._syncAdaptiveAccentColor(signal, { preferredReleaseGroupId: rgId });
    return true;
  };

  /**
   * Resolves adaptive UI & progress colors when enabled:
   * 1) Try sampling active cover art (works on Cover Art Archive / Demo data URLs / CORS CDNs)
   * 2) On CORS block or missing URL, fall back to MusicBrainz + Cover Art Archive lookup
   * 3) Otherwise fall back to the default cyan-violet palette (null)
   */
  // =========================================================================
  // 4. ADAPTIVE ACCENT COLOR SAMPLING
  // =========================================================================

  function logColorDecision(decision, detail) {
    if (root.BluOSTV.DebugLogger && typeof root.BluOSTV.DebugLogger.logDecision === 'function') {
      root.BluOSTV.DebugLogger.logDecision('ui.adaptiveColor', decision, detail);
    }
  }

  /** Resolves the best available UI image sampler (detailed breakdown preferred). */
  function createAdaptiveColorSamplerFn(UI, mode) {
    var samplerOpts = { mode: mode === 'legacy' ? 'legacy' : 'vibrant' };
    if (typeof UI.sampleImageAdaptivePaletteDetailed === 'function') {
      return function (u) { return UI.sampleImageAdaptivePaletteDetailed(u, samplerOpts); };
    }
    if (typeof UI.sampleImageAdaptivePalette === 'function') {
      return function (u) {
        return Promise.resolve(UI.sampleImageAdaptivePalette(u, samplerOpts)).then(function (pal) {
          return {
            palette: pal || null,
            mode: pal ? 'sampled' : 'none',
            paletteMode: samplerOpts.mode,
            reason: pal ? 'ok' : 'unavailable_or_cors',
            chromaticCount: 0,
            neutralCount: 0
          };
        });
      };
    }
    return function () {
      return Promise.resolve({ palette: null, mode: 'none', paletteMode: samplerOpts.mode, reason: 'no_sampler', chromaticCount: 0, neutralCount: 0 });
    };
  }

  /** Falls back to CORS-friendly Cover Art Archive artwork when local BluOS art cannot be sampled on canvas. */
  AppController.prototype._sampleCaaAdaptiveFallback = function (reqId, cacheKey, albumCacheKey, track, effectiveRgId, signal, sampleDetailedFn) {
    var self = this;
    var UI = root.BluOSTV.UI;
    var matchedCaaUrl = '';

    return this.metadataEngine.fetchCoverArtArchiveFallback(track, {
      signal: signal || null,
      releaseGroupId: effectiveRgId
    })
      .then(function (caa) {
        if (reqId !== self._adaptiveColorReqId) {
          return null;
        }
        if (!caa || !caa.url) {
          return { palette: null, mode: 'none', reason: 'no_caa_match', chromaticCount: 0, neutralCount: 0 };
        }
        matchedCaaUrl = caa.url;
        return sampleDetailedFn(caa.url);
      })
      .then(function (caaRes) {
        if (reqId !== self._adaptiveColorReqId || !caaRes) {
          return null;
        }
        var pal = caaRes.palette || null;
        self._adaptiveColorCache[cacheKey] = pal;
        if (pal && albumCacheKey) {
          self._adaptiveColorCache[albumCacheKey] = pal;
        }
        if (pal) {
          logColorDecision('caa_sampled', {
            url: matchedCaaUrl,
            mode: caaRes.mode,
            paletteMode: caaRes.paletteMode || self._adaptiveColorMode || 'vibrant',
            chromaticCount: caaRes.chromaticCount,
            neutralCount: caaRes.neutralCount,
            palette: pal
          });
        } else {
          logColorDecision('fallback_default_palette', {
            caaUrl: matchedCaaUrl,
            reason: caaRes.reason,
            chromaticCount: caaRes.chromaticCount,
            neutralCount: caaRes.neutralCount
          });
        }
        UI.setAdaptiveAccentPalette(pal);
        return pal;
      })
      .catch(function (err) {
        if (reqId === self._adaptiveColorReqId) {
          self._adaptiveColorCache[cacheKey] = null;
          logColorDecision('fallback_default_palette', {
            caaUrl: matchedCaaUrl,
            reason: 'caa_error',
            error: err && err.message ? err.message : String(err || 'unknown')
          });
          UI.setAdaptiveAccentPalette(null);
        }
        return null;
      });
  };

  /** Computes and caches the cover-derived accent palette for the current track/album. */
  AppController.prototype._syncAdaptiveAccentColor = function (signal, options) {
    var self = this;
    var UI = root.BluOSTV.UI;
    var opts = options || {};
    if (!UI || typeof UI.setAdaptiveAccentPalette !== 'function') {
      return Promise.resolve(null);
    }
    var uiCfg = (this.state.settings && this.state.settings.ui) || {};
    if (!uiCfg.adaptiveAccentColor) {
      this._adaptiveColorReqId += 1;
      this._lastAdaptiveKey = '';
      this._lastAdaptiveAlbumKey = '';
      UI.setAdaptiveAccentPalette(null);
      return Promise.resolve(null);
    }

    var adaptiveMode = uiCfg.adaptiveAccentMode === 'legacy' ? 'legacy' : 'vibrant';
    if (this._adaptiveColorMode && this._adaptiveColorMode !== adaptiveMode) {
      this._adaptiveColorCache = Object.create(null);
      this._adaptiveColorRetriedRgKeys = Object.create(null);
      this._lastAdaptiveKey = '';
    }
    this._adaptiveColorMode = adaptiveMode;

    var ctx = this._getAdaptiveColorContext();
    var meta = ctx.meta;
    var artUrl = ctx.artUrl;
    var artSource = ctx.artSource;
    var track = ctx.track;
    var cacheKey = ctx.cacheKey;
    var albumCacheKey = ctx.albumCacheKey || '';
    if (ctx.isLiveRadio) {
      this._adaptiveColorReqId += 1;
      this._lastAdaptiveKey = '';
      this._lastAdaptiveAlbumKey = '';
      logColorDecision('skipped_live_radio', {
        station: (this.state.lastStatus && this.state.lastStatus.station) || (track && track.station) || '',
        service: (this.state.lastStatus && this.state.lastStatus.service) || (track && track.service) || '',
        radioHasTrack: Boolean((this.state.lastStatus && this.state.lastStatus.radioHasTrack) || (track && track.radioHasTrack))
      });
      UI.setAdaptiveAccentPalette(null);
      return Promise.resolve(null);
    }
    var preferredRgId = String(
      opts.preferredReleaseGroupId ||
      (meta && meta.credits && meta.credits.releaseGroupId) ||
      ''
    ).trim();

    if (!cacheKey) {
      this._adaptiveColorReqId += 1;
      this._lastAdaptiveKey = '';
      this._lastAdaptiveAlbumKey = '';
      UI.setAdaptiveAccentPalette(null);
      return Promise.resolve(null);
    }

    if (cacheKey === this._lastAdaptiveKey && !opts.preferredReleaseGroupId) {
      return Promise.resolve(null);
    }
    var isDifferentAlbum = !albumCacheKey || albumCacheKey !== this._lastAdaptiveAlbumKey;
    this._lastAdaptiveKey = cacheKey;
    this._lastAdaptiveAlbumKey = albumCacheKey;

    if (Object.prototype.hasOwnProperty.call(this._adaptiveColorCache, cacheKey)) {
      var cachedPalette = this._adaptiveColorCache[cacheKey];
      logColorDecision('memory_cache_hit', {
        cacheKey: cacheKey,
        artSource: artSource,
        paletteMode: adaptiveMode,
        usedDefaultPalette: !cachedPalette,
        palette: cachedPalette || null
      });
      UI.setAdaptiveAccentPalette(cachedPalette);
      return Promise.resolve(cachedPalette);
    }

    if (albumCacheKey && this._adaptiveColorCache[albumCacheKey]) {
      var cachedAlbumPalette = this._adaptiveColorCache[albumCacheKey];
      this._adaptiveColorCache[cacheKey] = cachedAlbumPalette;
      logColorDecision('memory_cache_hit', {
        cacheKey: cacheKey,
        albumCacheKey: albumCacheKey,
        artSource: artSource,
        paletteMode: adaptiveMode,
        usedDefaultPalette: false,
        palette: cachedAlbumPalette
      });
      UI.setAdaptiveAccentPalette(cachedAlbumPalette);
      return Promise.resolve(cachedAlbumPalette);
    }

    var reqId = ++this._adaptiveColorReqId;
    // Clear previous album's palette immediately on album change so stale colors do not linger during async CAA lookups,
    // while avoiding a flash when switching Vibrant <-> Legacy on the same album.
    if (isDifferentAlbum) {
      UI.setAdaptiveAccentPalette(null);
    }

    var sampleDetailedFn = createAdaptiveColorSamplerFn(UI, adaptiveMode);
    var primaryTry = (artUrl && !opts.preferredReleaseGroupId)
      ? sampleDetailedFn(artUrl)
      : Promise.resolve({ palette: null, mode: 'none', paletteMode: adaptiveMode, reason: opts.preferredReleaseGroupId ? 'credits_rg_retry' : 'no_primary_url', chromaticCount: 0, neutralCount: 0 });

    return primaryTry.then(function (primaryRes) {
      if (reqId !== self._adaptiveColorReqId) {
        return null;
      }
      var resObj = primaryRes || { palette: null, mode: 'none', paletteMode: adaptiveMode, reason: 'unknown', chromaticCount: 0, neutralCount: 0 };
      if (resObj.palette) {
        self._adaptiveColorCache[cacheKey] = resObj.palette;
        if (albumCacheKey) {
          self._adaptiveColorCache[albumCacheKey] = resObj.palette;
        }
        logColorDecision('primary_sampled', {
          artSource: artSource,
          url: artUrl,
          mode: resObj.mode,
          paletteMode: resObj.paletteMode || adaptiveMode,
          chromaticCount: resObj.chromaticCount,
          neutralCount: resObj.neutralCount,
          palette: resObj.palette
        });
        UI.setAdaptiveAccentPalette(resObj.palette);
        return resObj.palette;
      }

      if (!opts.preferredReleaseGroupId) {
        logColorDecision('primary_failed', {
          artSource: artSource,
          url: artUrl,
          reason: resObj.reason,
          chromaticCount: resObj.chromaticCount,
          neutralCount: resObj.neutralCount
        });
      }

      if (
        artSource !== 'coverartarchive' &&
        !self._isNonTrackInputStatus(track) &&
        self.metadataEngine &&
        typeof self.metadataEngine.fetchCoverArtArchiveFallback === 'function' &&
        (track.artist || track.album || track.title)
      ) {
        var effectiveRgId = preferredRgId ||
          (self.state.currentMetadata && self.state.currentMetadata.credits && self.state.currentMetadata.credits.releaseGroupId) ||
          '';
        return self._sampleCaaAdaptiveFallback(reqId, cacheKey, albumCacheKey, track, effectiveRgId, signal, sampleDetailedFn);
      }

      self._adaptiveColorCache[cacheKey] = null;
      logColorDecision('fallback_default_palette', {
        caaUrl: '',
        reason: artSource === 'coverartarchive' ? 'primary_caa_failed' : 'caa_fallback_skipped'
      });
      UI.setAdaptiveAccentPalette(null);
      return null;
    });
  };

  AppController.prototype._syncAvailableViews = function (views, isFinal) {
    var UI = root.BluOSTV.UI;
    var list = Array.isArray(views) ? views : [];
    this.state.availableViews = list;

    if (root.BluOSTV.DebugLogger) {
      root.BluOSTV.DebugLogger.logDecision('views.sync', isFinal ? 'final_views' : 'partial_views', {
        isFinal: Boolean(isFinal),
        viewIds: list.map(function (v) { return v.id; }),
        consolidated: list.some(function (v) { return v.id === 'artist-album'; })
      });
    }

    if (!UI) {
      return;
    }

    UI.renderAllViews(list);

    if (list.length === 0) {
      this.state.currentViewId = '';
      UI.renderStageNavigation([], '');
      if (isFinal) {
        this._endPinnedViewHold(true);
        this._scheduleAutoFallbackShowcase('no_views', this.state.trackFetchId);
      } else if (this.state.pinnedHoldActive && this._isPinnedViewSettled(this.state.pinnedViewId)) {
        this._endPinnedViewHold(true);
      }
      return;
    }

    this._clearShowcaseFallbackTimer();
    this.state.autoFallbackShowcase = false;
    this._updateEffectiveMode();

    var hasPinned = Boolean(
      this.state.cycleUserPaused &&
      this.state.pinnedViewId &&
      this._isPinnedViewEnabled(this.state.pinnedViewId)
    );
    var pinnedMatchId = hasPinned
      ? this._findPinnedViewMatch(list, this.state.pinnedViewId, Boolean(isFinal))
      : '';

    if (hasPinned && !pinnedMatchId) {
      var pinnedSettled = Boolean(isFinal || this._isPinnedViewSettled(this.state.pinnedViewId));
      if (!pinnedSettled && !this.state.pinnedHoldExpired && !this.state.currentViewId && !this._isEffectiveShowcase()) {
        if (!this.state.pinnedHoldActive) {
          this._startPinnedViewHold(this.state.trackFetchId);
        }
        UI.renderStageNavigation(list, '');
        return;
      }
      if (this.state.pinnedHoldActive) {
        this._endPinnedViewHold(true);
      }
    }

    var keepCurrent = false;
    var hasConsolidated = false;
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].id === this.state.currentViewId) {
        keepCurrent = true;
      }
      if (list[i].id === 'artist-album') {
        hasConsolidated = true;
      }
    }

    var targetId = list[0].id;
    var promotedTrackUnique = false;
    var pinnedRestored = false;

    if (pinnedMatchId) {
      if (this.state.pinnedHoldActive) {
        this._endPinnedViewHold(false);
      }
      targetId = pinnedMatchId;
      if (this.state.currentViewId !== pinnedMatchId) {
        pinnedRestored = true;
        if (root.BluOSTV.DebugLogger && typeof root.BluOSTV.DebugLogger.logDecision === 'function') {
          root.BluOSTV.DebugLogger.logDecision('views.pinned', 'restored', {
            pinnedViewId: this.state.pinnedViewId,
            matchedViewId: pinnedMatchId,
            replacedViewId: this.state.currentViewId || ''
          });
        }
      }
      if (TRACK_UNIQUE_VIEW_IDS[targetId]) {
        this.state.albumLandedOnTrackUnique = true;
      }
    } else {
      if (keepCurrent) {
        targetId = this.state.currentViewId;
      } else if (hasConsolidated && (this.state.currentViewId === 'artist' || this.state.currentViewId === 'album')) {
        targetId = 'artist-album';
      }

      if (
        this._isAlbumFollowupCycle() &&
        !this.state.albumLandedOnTrackUnique &&
        !this.state.manualOverrideUntil &&
        (!this.state.currentViewId || STATIC_ALBUM_VIEW_IDS[targetId])
      ) {
        for (var ti = 0; ti < list.length; ti += 1) {
          if (TRACK_UNIQUE_VIEW_IDS[list[ti].id]) {
            if (targetId !== list[ti].id) {
              promotedTrackUnique = true;
            }
            targetId = list[ti].id;
            this.state.albumLandedOnTrackUnique = true;
            if (root.BluOSTV.DebugLogger) {
              root.BluOSTV.DebugLogger.logDecision('views.cycle', 'album_session_initial_view', {
                targetId: targetId,
                replacedViewId: this.state.currentViewId || '',
                trackIndexInSession: this.albumSessionTracker.trackIndexInSession
              });
            }
            break;
          }
        }
      } else if (TRACK_UNIQUE_VIEW_IDS[targetId]) {
        this.state.albumLandedOnTrackUnique = true;
      }
    }

    if (this.state.cycleUserPaused && !this.state.pinnedViewId && targetId) {
      this.state.pinnedViewId = targetId;
    }

    UI.renderStageNavigation(list, targetId);

    var self = this;
    if (!keepCurrent || !this.state.currentViewId || promotedTrackUnique || pinnedRestored) {
      this.state.currentViewId = targetId;
      this.state.lastViewSwitchAt = Date.now();
      UI.switchStageView(targetId, {
        focusView: false,
        immediate: true,
        onAfterDomUpdate: function () {
          if (targetId === 'lyrics') {
            var cur = self.bluosController ? self.bluosController.getCurrentSecs() : 0;
            self._syncLyricHighlight(cur);
            UI.recenterActiveLyric();
          } else if (targetId === 'anecdotes') {
            self.state.lastAnecdoteSwitchAt = Date.now();
            self._recordVisibleAnecdoteCard();
          } else if (targetId === 'gallery') {
            self.state.lastGallerySwitchAt = Date.now();
            self._markGalleryViewVisible();
          } else if (targetId === 'tracklist') {
            var curTrackSecs = self.bluosController ? self.bluosController.getCurrentSecs() : 0;
            if (typeof UI.updateTracklistProgress === 'function') {
              UI.updateTracklistProgress(curTrackSecs);
            }
            if (typeof UI.recenterActiveTracklistRow === 'function') {
              UI.recenterActiveTracklistRow();
            }
          }
        }
      });
      if (targetId === 'anecdotes') {
        this._recordVisibleAnecdoteCard();
      } else if (targetId === 'gallery') {
        this._markGalleryViewVisible();
      }
    } else if (this.state.currentViewId === 'lyrics') {
      var curSecs = this.bluosController ? this.bluosController.getCurrentSecs() : 0;
      this._syncLyricHighlight(curSecs);
    } else if (this.state.currentViewId === 'anecdotes') {
      this._recordVisibleAnecdoteCard();
    } else if (this.state.currentViewId === 'gallery') {
      this._markGalleryViewVisible();
    } else if (this.state.currentViewId === 'tracklist') {
      var trackSecs = this.bluosController ? this.bluosController.getCurrentSecs() : 0;
      if (typeof UI.updateTracklistProgress === 'function') {
        UI.updateTracklistProgress(trackSecs);
      }
    }
  };

  AppController.prototype._syncLyricHighlight = function (currentSeconds) {
    var LrcParser = root.BluOSTV.LrcParser;
    var UI = root.BluOSTV.UI;
    var meta = this.state.currentMetadata;
    var st = this.state.lastStatus;
    if (st && st.isLiveRadio && !(st.totlen > 0)) {
      return;
    }
    if (!LrcParser || !UI || !meta || !meta.lyrics || !meta.lyrics.synced) {
      return;
    }
    var lines = meta.lyrics.lines;
    if (!Array.isArray(lines) || lines.length === 0) {
      return;
    }
    var idx = LrcParser.getActiveLyricIndex(lines, Number(currentSeconds) || 0);
    UI.updateActiveLyric(idx);
  };

  AppController.prototype._markActivity = function () {
    this.state.lastActivityAt = Date.now();
    if (this.state.exploreTrail && this.state.exploreTrail.length > 0) {
      this.state.exploreLastActivityAt = this.state.lastActivityAt;
    }
    if (this.state.isScreensaverActive) {
      this._wakeScreensaver();
    }
    this._syncKeepScreenAwake(this.state.lastActivityAt);
    this._syncProgressPauseDim(this.state.lastActivityAt);
    this._syncShowcaseOledDimming(this.state.lastActivityAt);
  };

  AppController.prototype._syncShowcaseOledDimming = function (nowMs) {
    var UI = root.BluOSTV.UI;
    var now = typeof nowMs === 'number' ? nowMs : Date.now();
    var modalOpen = isAnyModalOpen(UI);

    var uiCfg = (this.state.settings && this.state.settings.ui) || {};
    var rawIdleSec = uiCfg.showcaseIdleDimSeconds;
    var idleSec = (rawIdleSec === undefined || rawIdleSec === null || rawIdleSec === '')
      ? (SHOWCASE_IDLE_DIM_MS / 1000)
      : Number(rawIdleSec);
    if (!Number.isFinite(idleSec) || idleSec < 0) {
      idleSec = SHOWCASE_IDLE_DIM_MS / 1000;
    }
    var idleDimMs = idleSec === 0 ? Infinity : Math.round(idleSec * 1000);

    var idleBase = Math.max(this.state.lastActivityAt || 0, this.state.showcaseEnteredAt || 0) || now;
    var shouldDim = Boolean(
      !modalOpen &&
      !this.state.isScreensaverActive &&
      (now - idleBase >= idleDimMs)
    );

    if (shouldDim !== this.state.isShowcaseDimmed) {
      this.state.isShowcaseDimmed = shouldDim;
      if (UI && typeof UI.setShowcaseDimmed === 'function') {
        UI.setShowcaseDimmed(shouldDim);
      }
    }

    return shouldDim;
  };

  AppController.prototype._syncSettingsIdleAutoClose = function (nowMs) {
    var UI = root.BluOSTV.UI;
    var settingsOpen = Boolean(UI && typeof UI.isSettingsOpen === 'function' && UI.isSettingsOpen());
    var onboardingOpen = Boolean(UI && typeof UI.isOnboardingOpen === 'function' && UI.isOnboardingOpen());
    if (!settingsOpen && !onboardingOpen) {
      this.state.settingsOpenSinceAt = 0;
      return false;
    }
    var now = typeof nowMs === 'number' ? nowMs : Date.now();
    if (!this.state.settingsOpenSinceAt) {
      this.state.settingsOpenSinceAt = now;
    }
    var settingsDirty = Boolean(settingsOpen && typeof UI.isSettingsDirty === 'function' && UI.isSettingsDirty());
    var onboardingDirty = Boolean(onboardingOpen && typeof UI.isOnboardingDirty === 'function' && UI.isOnboardingDirty());
    if (settingsDirty || onboardingDirty) {
      return false;
    }
    var idleBase = Math.max(this.state.settingsOpenSinceAt, this.state.lastActivityAt || 0);
    if (now - idleBase >= SETTINGS_IDLE_CLOSE_MS) {
      if (settingsOpen && typeof UI.closeSettingsModal === 'function') {
        UI.closeSettingsModal();
      }
      if (onboardingOpen && typeof UI.closeOnboardingWizard === 'function') {
        UI.closeOnboardingWizard({ skipMarkComplete: true });
      }
      this.state.settingsOpenSinceAt = 0;
      return true;
    }
    return false;
  };

  AppController.prototype._syncProgressPauseDim = function (nowMs) {
    var UI = root.BluOSTV.UI;
    if (!UI || typeof UI.setProgressPauseDimmed !== 'function') {
      return;
    }
    var now = typeof nowMs === 'number' ? nowMs : Date.now();
    var curStatus = this.state.lastStatus;
    var isPlaying = Boolean(curStatus && (curStatus.state === 'play' || curStatus.state === 'stream'));
    var modalOpen = isAnyModalOpen(UI);
    var idleBase = Math.max(this.state.pausedSinceAt || now, this.state.lastActivityAt || now);
    var shouldDim = Boolean(
      !this._isEffectiveShowcase() &&
      !isPlaying &&
      !modalOpen &&
      !this.state.isScreensaverActive &&
      (now - idleBase >= 15000)
    );
    if (shouldDim !== this.state.isProgressPausedDimmed) {
      this.state.isProgressPausedDimmed = shouldDim;
      UI.setProgressPauseDimmed(shouldDim);
    }
  };

  AppController.prototype._wakeScreensaver = function () {
    this.state.isScreensaverActive = false;
    this.state.lastActivityAt = Date.now();
    if (root.BluOSTV.UI) {
      root.BluOSTV.UI.setScreensaverActive(false);
    }
    this._syncKeepScreenAwake();
    this._recordVisibleAnecdoteCard();
    this._markGalleryViewVisible();
  };

  AppController.prototype._activateScreensaver = function () {
    this.state.isScreensaverActive = true;
    this.state.lastScreensaverDriftAt = 0;
    this._syncShowcaseOledDimming();
    var st = this.state.lastStatus;
    var statusLabel = formatIdleLabel(st);
    var trackLabel = '';
    if (st && (st.title || st.artist)) {
      trackLabel = [st.title, st.artist].filter(Boolean).join(' \u2014 ');
    }
    if (root.BluOSTV.UI) {
      if (typeof root.BluOSTV.UI.closeSignalPathPopover === 'function') {
        root.BluOSTV.UI.closeSignalPathPopover();
      }
      if (typeof root.BluOSTV.UI.closePlayerSwitcherPopover === 'function') {
        root.BluOSTV.UI.closePlayerSwitcherPopover();
      }
      root.BluOSTV.UI.setScreensaverActive(true, statusLabel, trackLabel);
      this._updateScreensaverDrift();
    }
    this._syncKeepScreenAwake();
  };

  AppController.prototype._updateScreensaverDrift = function () {
    if (!root.BluOSTV.UI || prefersReducedMotion()) {
      if (root.BluOSTV.UI) {
        root.BluOSTV.UI.setScreensaverDriftOffset(0, 0);
      }
      return;
    }
    var t = Date.now() / 1000;
    var xVw = Math.sin(t * 0.08) * 14;
    var yVh = Math.cos(t * 0.06) * 12;
    root.BluOSTV.UI.setScreensaverDriftOffset(xVw, yVh);
  };

  // =========================================================================
  // 5. GLOBAL REMOTE, POINTER & HOUSEKEEPING LOOP
  // =========================================================================

  /** Handles LG TV Magic Remote / Samsung Tizen D-pad / keyboard shortcuts while preserving Settings form input behavior. */
  AppController.prototype._handleGlobalKeyDown = function (event, blurPointerFocusedControl) {
    var UI = root.BluOSTV.UI;
    var Platform = root.BluOSTV.Platform;
    var wasScreensaver = this.state.isScreensaverActive;
    this._markActivity();
    if (wasScreensaver) {
      event.preventDefault();
      return;
    }

    // Shared D-pad focus controller (Samsung Tizen & Google TV; null on LG webOS & desktop browser)
    if (this.dpadNav && this.dpadNav.handleKeyDown(event)) {
      return;
    }

    var key = event.key || '';
    var code = event.keyCode || 0;
    var isBack = Platform && typeof Platform.isBackKey === 'function'
      ? Platform.isBackKey(event)
      : (code === 461 || code === 10009 || key === 'BrowserBack' || key === 'Escape');
    var isHwBack = Platform && typeof Platform.isHardwareBackKey === 'function'
      ? Platform.isHardwareBackKey(event)
      : (code === 461 || code === 10009 || key === 'BrowserBack');

    // LG webOS Back (461) / Tizen Return (10009) / Escape closes modals, Signal Path popover, pops Explore depth, or exits Showcase
    if (isBack) {
      if (UI && typeof UI.isOnboardingOpen === 'function' && UI.isOnboardingOpen()) {
        if (typeof UI.handleOnboardingBackKey === 'function') {
          event.preventDefault();
          UI.handleOnboardingBackKey();
        }
        return;
      }
      if (UI && UI.isSettingsOpen()) {
        if (isHwBack) {
          event.preventDefault();
          UI.closeSettingsModal();
        }
        return;
      }
      if (UI && typeof UI.isSignalPathOpen === 'function' && UI.isSignalPathOpen()) {
        event.preventDefault();
        UI.closeSignalPathPopover();
        return;
      }
      if (UI && typeof UI.isPlayerSwitcherOpen === 'function' && UI.isPlayerSwitcherOpen()) {
        event.preventDefault();
        UI.closePlayerSwitcherPopover();
        if (this.dpadNav && this.dpadNav.focusModeActive && typeof document !== 'undefined') {
          var pillBackEl = document.getElementById('connection-pill');
          if (pillBackEl && typeof pillBackEl.focus === 'function') {
            try {
              pillBackEl.focus({ preventScroll: true });
            } catch (_errFocus) {
              pillBackEl.focus();
            }
          }
        }
        return;
      }
      if (this.state.exploreTrail && this.state.exploreTrail.length > 0) {
        event.preventDefault();
        blurPointerFocusedControl(document.activeElement);
        this.popExploreLevel();
        return;
      }
      if (this.state.userLockedShowcase && isHwBack) {
        event.preventDefault();
        this.toggleUserShowcase();
        return;
      }
      // On D-pad TVs (Samsung Tizen & Google TV), root Back opens the Exit Confirmation dialog
      if (this.dpadNav && isHwBack) {
        event.preventDefault();
        this.dpadNav.openExitConfirmDialog();
        return;
      }
    }

    if (isAnyModalOpen(UI)) {
      return;
    }

    var activeEl = document.activeElement;
    var tag = activeEl && activeEl.tagName ? activeEl.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      return;
    }

    var isExploring = Boolean(this.state.exploreTrail && this.state.exploreTrail.length > 0);

    // Pure Showcase Toggle: 'S' key
    if (key === 's' || key === 'S') {
      event.preventDefault();
      this.toggleUserShowcase();
      return;
    }

    // View Carousel Switching: Left / Right (disabled while Rabbit Hole drawer is open)
    if (key === 'ArrowLeft' || code === 37) {
      event.preventDefault();
      if (!isExploring) {
        blurPointerFocusedControl(activeEl);
        this.stepView(-1, { manual: true, focusView: false });
      }
      return;
    }
    if (key === 'ArrowRight' || code === 39) {
      event.preventDefault();
      if (!isExploring) {
        blurPointerFocusedControl(activeEl);
        this.stepView(1, { manual: true, focusView: false });
      }
      return;
    }

    // Stage Vertical Scrolling: Up / Down
    if (key === 'ArrowUp' || code === 38) {
      event.preventDefault();
      blurPointerFocusedControl(activeEl);
      if (UI) UI.scrollActiveStageView(-220);
      return;
    }
    if (key === 'ArrowDown' || code === 40) {
      event.preventDefault();
      blurPointerFocusedControl(activeEl);
      if (UI) UI.scrollActiveStageView(220);
      return;
    }

    // BluOS Media Transport Keys (LG webOS + Samsung Tizen 10252/10233/10232)
    var isPlayPause = Platform && typeof Platform.isPlayPauseKey === 'function'
      ? Platform.isPlayPauseKey(event)
      : (
        key === 'MediaPlayPause' ||
        key === 'Play' ||
        key === 'Pause' ||
        key === 'PlayPause' ||
        key === 'AudioPlay' ||
        key === 'AudioPause' ||
        code === 415 ||
        code === 19 ||
        code === 413 ||
        code === 10252
      );
    if (isPlayPause) {
      event.preventDefault();
      if (this.bluosController) {
        Promise.resolve(this.bluosController.togglePlayPause()).catch(function () {});
      }
      return;
    }

    var isNext = Platform && typeof Platform.isNextKey === 'function'
      ? Platform.isNextKey(event)
      : (key === 'MediaTrackNext' || key === 'MediaFastForward' || code === 417 || code === 10233);
    if (isNext) {
      event.preventDefault();
      if (this.bluosController) {
        Promise.resolve(this.bluosController.nextTrack()).catch(function () {});
      }
      return;
    }

    var isPrev = Platform && typeof Platform.isPrevKey === 'function'
      ? Platform.isPrevKey(event)
      : (key === 'MediaTrackPrevious' || key === 'MediaRewind' || code === 412 || code === 10232);
    if (isPrev) {
      event.preventDefault();
      if (this.bluosController) {
        Promise.resolve(this.bluosController.previousTrack()).catch(function () {});
      }
      return;
    }

    if (key === ' ' && tag !== 'button') {
      event.preventDefault();
      if (this.bluosController) {
        Promise.resolve(this.bluosController.togglePlayPause()).catch(function () {});
      }
      return;
    }

    // Enter on focused progress bar toggles play/pause; native <button> handles Enter via click
    if (key === 'Enter' && activeEl && activeEl.id === 'progress-bar') {
      event.preventDefault();
      if (this.bluosController) {
        Promise.resolve(this.bluosController.togglePlayPause()).catch(function () {});
      }
    }
  };

  /** Binds visibility/lifecycle listeners, Magic Remote pointer activity, stage wheel switching, and keydown. */
  AppController.prototype._bindGlobalInput = function () {
    var self = this;
    var UI = root.BluOSTV.UI;

    if (typeof document === 'undefined') {
      return;
    }

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) {
        self.state.lastActivityAt = Date.now();
        self._syncShowcaseOledDimming(self.state.lastActivityAt);
      }
      self._syncKeepScreenAwake();
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', function () {
        if (UI && typeof UI.setKeepScreenAwake === 'function') {
          UI.setKeepScreenAwake(false);
        }
      });
      window.addEventListener('error', function (evt) {
        var msg = (evt && evt.error && evt.error.message) || (evt && evt.message) || 'Unknown script error';
        self._lastRuntimeError = String(msg).slice(0, 120);
        if (root.BluOSTV.DebugLogger) {
          root.BluOSTV.DebugLogger.logError('window.error', (evt && evt.error) || (evt && evt.message) || 'Unknown script error');
        }
      });
      window.addEventListener('unhandledrejection', function (evt) {
        var reason = evt && evt.reason;
        self._lastRuntimeError = String((reason && reason.message) || reason || 'Unhandled promise rejection').slice(0, 120);
        if (root.BluOSTV.DebugLogger) {
          root.BluOSTV.DebugLogger.logError('window.unhandledrejection', reason ? reason : 'Unhandled promise rejection');
        }
      });
    }

    var lastPointerDownAt = 0;
    var lastKeyboardClickKeyAt = 0;
    var pointerFocusedEl = null;

    var normalizeTarget = function (node) {
      if (!node) {
        return null;
      }
      return node.nodeType === 3 ? (node.parentNode || null) : node;
    };

    var findAncestorOrSelf = function (node, predicate) {
      var cur = normalizeTarget(node);
      while (cur && cur !== document) {
        if (predicate(cur)) {
          return cur;
        }
        cur = cur.parentNode || null;
      }
      return null;
    };

    var isInsideSettingsDialog = function (node) {
      return Boolean(findAncestorOrSelf(node, function (el) {
        return el.id === 'settings-dialog' || el.id === 'onboarding-dialog';
      }));
    };

    var isEditableControl = function (node) {
      var tag = node && node.tagName ? String(node.tagName).toLowerCase() : '';
      return tag === 'input' || tag === 'select' || tag === 'textarea';
    };

    var isInteractiveControl = function (el) {
      if (!el) {
        return false;
      }
      var tag = el.tagName ? String(el.tagName).toLowerCase() : '';
      if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'summary') {
        return true;
      }
      if (tag === 'a' && typeof el.hasAttribute === 'function' && el.hasAttribute('href')) {
        return true;
      }
      var role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
      if (role === 'button' || role === 'tab' || role === 'slider') {
        return true;
      }
      if (typeof el.getAttribute === 'function') {
        var tabIdx = el.getAttribute('tabindex');
        if (tabIdx !== null && tabIdx !== '' && tabIdx !== '-1') {
          return true;
        }
      }
      return false;
    };

    var isBlurrableMainControl = function (el) {
      return Boolean(
        el &&
        el !== document &&
        el !== document.body &&
        el !== document.documentElement &&
        !isEditableControl(el) &&
        !isInsideSettingsDialog(el) &&
        typeof el.blur === 'function'
      );
    };

    var blurPointerFocusedControl = function (activeEl) {
      if (activeEl && activeEl === pointerFocusedEl && typeof activeEl.blur === 'function') {
        activeEl.blur();
        pointerFocusedEl = null;
      }
    };

    var handlePointerPressStart = function (event) {
      lastPointerDownAt = Date.now();
      lastKeyboardClickKeyAt = 0;
      self._markActivity();
      var target = normalizeTarget(event && event.target ? event.target : null);
      if (!target || isInsideSettingsDialog(target)) {
        return;
      }
      var activeEl = document.activeElement;
      if (!isBlurrableMainControl(activeEl)) {
        return;
      }
      var clickedControl = findAncestorOrSelf(target, isInteractiveControl);
      var targetInsideActive = Boolean(findAncestorOrSelf(target, function (el) {
        return el === activeEl;
      }));
      if (!clickedControl && !targetInsideActive) {
        activeEl.blur();
        if (pointerFocusedEl === activeEl) {
          pointerFocusedEl = null;
        }
      }
    };

    document.addEventListener('pointerdown', handlePointerPressStart);
    document.addEventListener('mousedown', handlePointerPressStart);

    document.addEventListener('click', function (event) {
      var target = normalizeTarget(event && event.target ? event.target : null);
      if (!target || isInsideSettingsDialog(target)) {
        return;
      }
      var now = Date.now();
      var hadRecentPointer = (now - lastPointerDownAt) < 1000 && lastPointerDownAt > lastKeyboardClickKeyAt;
      var isPointerClick = Boolean(
        (event && event.pointerType && event.pointerType !== '') ||
        (event && typeof event.detail === 'number' && event.detail > 0) ||
        hadRecentPointer
      );
      if (!isPointerClick) {
        return;
      }
      var clickedControl = findAncestorOrSelf(target, isInteractiveControl);
      if (isBlurrableMainControl(clickedControl)) {
        clickedControl.blur();
      }
      var activeEl = document.activeElement;
      if (isBlurrableMainControl(activeEl) && (activeEl === clickedControl || activeEl === pointerFocusedEl)) {
        activeEl.blur();
      }
      if (pointerFocusedEl && (pointerFocusedEl === clickedControl || pointerFocusedEl === activeEl)) {
        pointerFocusedEl = null;
      }
    });

    document.addEventListener('focusin', function (event) {
      self._markActivity();
      var target = event && event.target ? event.target : null;
      var isPointerFocus = false;
      if (target && target !== document && target !== document.body && target !== document.documentElement) {
        var recentlyPointer = (Date.now() - lastPointerDownAt) < 500;
        try {
          if (typeof target.matches === 'function') {
            isPointerFocus = !target.matches(':focus-visible') && recentlyPointer;
          } else {
            isPointerFocus = recentlyPointer;
          }
        } catch (_err) {
          isPointerFocus = recentlyPointer;
        }
      }
      pointerFocusedEl = isPointerFocus ? target : null;
    });

    document.addEventListener('pointermove', function (event) {
      if (!self.state.isScreensaverActive) {
        if (self.state.lastPointerX === null || self.state.lastPointerY === null) {
          self.state.lastPointerX = event.clientX;
          self.state.lastPointerY = event.clientY;
          self._markActivity();
          return;
        }
        var moveDist = Math.hypot(event.clientX - self.state.lastPointerX, event.clientY - self.state.lastPointerY);
        if (moveDist >= 8) {
          self.state.lastPointerX = event.clientX;
          self.state.lastPointerY = event.clientY;
          self._markActivity();
        }
        return;
      }
      if (self.state.lastPointerX === null || self.state.lastPointerY === null) {
        self.state.lastPointerX = event.clientX;
        self.state.lastPointerY = event.clientY;
        return;
      }
      var dist = Math.hypot(event.clientX - self.state.lastPointerX, event.clientY - self.state.lastPointerY);
      if (dist >= 12) {
        self.state.lastPointerX = event.clientX;
        self.state.lastPointerY = event.clientY;
        self._markActivity();
      }
    }, { passive: true });

    var stagePanel = document.getElementById('stage-panel');
    if (stagePanel) {
      stagePanel.addEventListener('wheel', function (event) {
        self._markActivity();
        if (self.state.exploreTrail && self.state.exploreTrail.length > 0) {
          return;
        }
        var now = Date.now();
        var overTabs = Boolean(event.target && event.target.closest && event.target.closest('#stage-tabs'));
        var horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY) && Math.abs(event.deltaX) >= 24;
        if ((horizontal || overTabs) && now - self.state.lastWheelSwitchAt > 350) {
          event.preventDefault();
          self.state.lastWheelSwitchAt = now;
          var dir = (horizontal ? event.deltaX : event.deltaY) > 0 ? 1 : -1;
          self.stepView(dir, { manual: true, focusView: false });
        }
      }, { passive: false });
    }

    document.addEventListener('keydown', function (event) {
      var key = event && event.key ? event.key : '';
      var code = event && event.keyCode ? event.keyCode : 0;
      if (key === 'Enter' || key === ' ' || code === 13 || code === 32) {
        lastKeyboardClickKeyAt = Date.now();
        lastPointerDownAt = 0;
      }
      self._handleGlobalKeyDown(event, blurPointerFocusedControl);
    });
  };

  AppController.prototype._syncOledPositions = function (nowMs) {
    var UI = root.BluOSTV.UI;
    var now = typeof nowMs === 'number' ? nowMs : Date.now();
    if (!UI) {
      return;
    }

    // Coprime 887s × 1031s integer ±6 px OLED Lissajous orbit (updates CSS vars only on pixel changes)
    if (typeof UI.setPixelOrbitOffset === 'function') {
      if (prefersReducedMotion() || this.state.isScreensaverActive) {
        if (this.state.lastOrbitX !== 0 || this.state.lastOrbitY !== 0) {
          this.state.lastOrbitX = 0;
          this.state.lastOrbitY = 0;
          UI.setPixelOrbitOffset(0, 0);
        }
      } else {
        var orbitOffset = computeOledOrbitOffset(now);
        if (orbitOffset.xPx !== this.state.lastOrbitX || orbitOffset.yPx !== this.state.lastOrbitY) {
          this.state.lastOrbitX = orbitOffset.xPx;
          this.state.lastOrbitY = orbitOffset.yPx;
          UI.setPixelOrbitOffset(orbitOffset.xPx, orbitOffset.yPx);
        }
      }
    }

    // Pure Showcase vertical drift (727s) + 15-minute discrete horizontal shift,
    // phased from showcaseEnteredAt so Showcase always starts centered at 0px without a jump.
    var inActiveShowcase = Boolean(this._isEffectiveShowcase() && !prefersReducedMotion() && !this.state.isScreensaverActive);
    if (!inActiveShowcase) {
      if (typeof UI.setShowcaseProgressDrift === 'function' && this.state.lastShowcaseDriftY !== 0) {
        this.state.lastShowcaseDriftY = 0;
        UI.setShowcaseProgressDrift(0);
      }
      if (typeof UI.setShowcaseHorizontalPan === 'function' && this.state.lastShowcasePanX !== 0) {
        this.state.lastShowcasePanX = 0;
        UI.setShowcaseHorizontalPan(0);
      }
      return;
    }

    if (!this.state.showcaseEnteredAt) {
      this.state.showcaseEnteredAt = now;
    }
    var showcaseElapsedMs = Math.max(0, now - this.state.showcaseEnteredAt);
    if (typeof UI.setShowcaseProgressDrift === 'function') {
      var driftTheta = (2 * Math.PI * (showcaseElapsedMs % SHOWCASE_PROGRESS_DRIFT_PERIOD_MS)) / SHOWCASE_PROGRESS_DRIFT_PERIOD_MS;
      var driftY = UI.setShowcaseProgressDrift(Math.sin(driftTheta));
      this.state.lastShowcaseDriftY = driftY;
    }
    if (typeof UI.setShowcaseHorizontalPan === 'function') {
      var panX = UI.setShowcaseHorizontalPan(computeShowcaseHorizontalPanPhase(showcaseElapsedMs));
      this.state.lastShowcasePanX = panX;
    }
  };

  AppController.prototype._scheduleBootRevealTimeout = function () {
    var self = this;
    if (this._bootRevealDone || this._bootRevealTimer !== null) {
      return;
    }
    this._bootRevealTimer = setTimeout(function () {
      self._bootRevealTimer = null;
      self._finishAppBootReveal();
    }, BOOT_REVEAL_TIMEOUT_MS);
    if (this._bootRevealTimer && typeof this._bootRevealTimer.unref === 'function') {
      this._bootRevealTimer.unref();
    }
  };

  AppController.prototype._finishAppBootReveal = function (nowMs) {
    if (this._bootRevealDone) {
      return;
    }
    this._bootRevealDone = true;
    if (this._bootRevealTimer !== null) {
      clearTimeout(this._bootRevealTimer);
      this._bootRevealTimer = null;
    }
    var now = typeof nowMs === 'number' ? nowMs : Date.now();
    this._syncOledPositions(now);
    this._syncShowcaseOledDimming(now);
    var UI = root.BluOSTV.UI;
    if (UI && typeof UI.setAppBooting === 'function') {
      UI.setAppBooting(false);
    }
  };

  /** Runs one 1s housekeeping pass: clock, Demo advance, OLED burn-in timers, screensaver, and auto-cycle. */
  AppController.prototype._runHousekeepingTick = function (now) {
    var UI = root.BluOSTV.UI;
    var settings = this.state.settings || {};
    var uiCfg = settings.ui || {};

    // 1. Update digital clock
    if (UI) {
      UI.updateClock();
    }

    // 2. Demo Mode 1s track clock advance so demo tracks naturally play through
    if (settings.demo && settings.demo.enabled && this.bluosController) {
      var st = this.state.lastStatus;
      if (st && (st.state === 'play' || st.state === 'stream')) {
        var mock = this.bluosController.getMockServer();
        if (mock && typeof mock.advanceSeconds === 'function') {
          mock.advanceSeconds(1);
        }
      }
    }

    // 3. Synchronize OLED pixel orbit + Showcase drift/pan offsets + dim/keep-awake timers
    this._syncOledPositions(now);
    this._syncProgressPauseDim(now);
    this._syncShowcaseOledDimming(now);
    this._syncKeepScreenAwake(now);

    // 4. Configurable OLED Layout Mirroring (auto-flip or lock left/right)
    var oledLayoutMode = uiCfg.oledLayoutMode || 'auto';
    if (oledLayoutMode === 'auto') {
      var mirrorMins = Number(uiCfg.oledMirrorIntervalMinutes);
      if (!Number.isFinite(mirrorMins) || mirrorMins <= 0) {
        mirrorMins = 15;
      }
      if (now - this.state.lastMirrorAt >= mirrorMins * 60 * 1000) {
        this.state.lastMirrorAt = now;
        this.state.oledMirrored = !this.state.oledMirrored;
        if (UI) {
          UI.setOledMirrored(this.state.oledMirrored);
        }
      }
    } else {
      var lockedMirrored = oledLayoutMode === 'right';
      if (this.state.oledMirrored !== lockedMirrored) {
        this.state.oledMirrored = lockedMirrored;
        if (UI) {
          UI.setOledMirrored(lockedMirrored);
        }
      }
    }

    // 4b. Auto-close clean (non-dirty) Settings dialog after 10 minutes of inactivity
    this._syncSettingsIdleAutoClose(now);

    var signalPathTimeoutSec = (typeof uiCfg.signalPathTimeoutSeconds === 'number' && Number.isFinite(uiCfg.signalPathTimeoutSeconds) && uiCfg.signalPathTimeoutSeconds >= 0)
      ? uiCfg.signalPathTimeoutSeconds
      : DEFAULT_SIGNAL_PATH_TIMEOUT_SEC;
    if (UI &&
        typeof UI.isSignalPathOpen === 'function' &&
        UI.isSignalPathOpen() &&
        signalPathTimeoutSec > 0 &&
        this.state.signalPathOpenedAt > 0 &&
        (now - Math.max(this.state.signalPathOpenedAt, this.state.lastActivityAt || 0) >= signalPathTimeoutSec * 1000)) {
      UI.closeSignalPathPopover();
    }
    if (UI &&
        typeof UI.isPlayerSwitcherOpen === 'function' &&
        UI.isPlayerSwitcherOpen() &&
        signalPathTimeoutSec > 0 &&
        this.state.playerSwitcherOpenedAt > 0 &&
        (now - Math.max(this.state.playerSwitcherOpenedAt, this.state.lastActivityAt || 0) >= signalPathTimeoutSec * 1000)) {
      UI.closePlayerSwitcherPopover();
    }

    // 4c. Auto-return from Rabbit Hole Explore drawer after 3 minutes of inactivity
    if (this.state.exploreTrail &&
        this.state.exploreTrail.length > 0 &&
        !isAnyModalOpen(UI) &&
        (now - (this.state.exploreLastActivityAt || now) >= EXPLORE_IDLE_TIMEOUT_MS)) {
      this.exitExploreToLive();
    }

    // 5. Paused/Stopped Idle Screensaver
    var saverMins = Number(uiCfg.idleScreensaverMinutes);
    if (!Number.isFinite(saverMins) || saverMins <= 0) {
      saverMins = 5;
    }
    var curStatus = this.state.lastStatus;
    var isPlaying = Boolean(curStatus && (curStatus.state === 'play' || curStatus.state === 'stream'));
    var modalOpen = isAnyModalOpen(UI);

    if (!isPlaying && !modalOpen) {
      var idleBase = Math.max(this.state.pausedSinceAt || now, this.state.lastActivityAt || now);
      if (!this.state.isScreensaverActive && (now - idleBase >= saverMins * 60 * 1000)) {
        this._activateScreensaver();
      } else if (this.state.isScreensaverActive && (now - this.state.lastScreensaverDriftAt >= 15000)) {
        this.state.lastScreensaverDriftAt = now;
        this._updateScreensaverDrift();
      }
    }

    // 6. Silent Hybrid Auto-Cycle (20s) with 60s manual override resume
    this._refreshCycleStatusUI();
    this._syncShowcaseAlbumVisuals(now);
    var isExploring = Boolean(this.state.exploreTrail && this.state.exploreTrail.length > 0);
    if (!this._isEffectiveShowcase() &&
        !this.state.cycleUserPaused &&
        !this.state.isScreensaverActive &&
        !isExploring &&
        !modalOpen) {
      if (this.state.currentViewId === 'gallery' &&
          UI &&
          typeof UI.getGalleryItemCount === 'function' &&
          UI.getGalleryItemCount() > 1 &&
          now >= this.state.galleryManualOverrideUntil &&
          (now - this.state.lastGallerySwitchAt >= GALLERY_CAROUSEL_INTERVAL_MS)) {
        this.stepGalleryItem(1, { manual: false });
      }
      if (now >= this.state.manualOverrideUntil &&
          this.state.availableViews.length > 1) {
        var cycleSec = Number(uiCfg.autoCycleIntervalSeconds);
        if (!Number.isFinite(cycleSec) || cycleSec < 3) {
          cycleSec = 20;
        }
        if (now - this.state.lastViewSwitchAt >= cycleSec * 1000) {
          this.stepView(1, { manual: false, focusView: false });
        }
      }
    }
  };

  /** Starts the 1s interval driving clock updates, OLED burn-in protections, screensaver, and auto-cycle. */
  AppController.prototype._startHousekeepingLoop = function () {
    var self = this;
    if (this._tickTimer !== null) {
      clearInterval(this._tickTimer);
    }

    this._tickTimer = setInterval(function () {
      self._runHousekeepingTick(Date.now());
    }, 1000);

    if (this._tickTimer && typeof this._tickTimer.unref === 'function') {
      this._tickTimer.unref();
    }
  };

  var appInstance = new AppController();

  root.BluOSTV.App = appInstance;
  root.BluOSTV.AppController = AppController;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        appInstance.start();
      });
    } else {
      appInstance.start();
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      AppController: AppController,
      app: appInstance,
      computeOledOrbitOffset: computeOledOrbitOffset,
      computeShowcaseHorizontalPanPhase: computeShowcaseHorizontalPanPhase,
      OLED_ORBIT_X_PERIOD_MS: OLED_ORBIT_X_PERIOD_MS,
      OLED_ORBIT_Y_PERIOD_MS: OLED_ORBIT_Y_PERIOD_MS,
      SHOWCASE_PAN_STEP_MS: SHOWCASE_PAN_STEP_MS,
      SHOWCASE_PAN_X_PERIOD_MS: SHOWCASE_PAN_X_PERIOD_MS,
      SHOWCASE_IDLE_DIM_MS: SHOWCASE_IDLE_DIM_MS,
      SHOWCASE_WINGS_PHOTO_INITIAL_DELAY_MS: SHOWCASE_WINGS_PHOTO_INITIAL_DELAY_MS,
      SHOWCASE_WINGS_PHOTO_VISIBLE_MS: SHOWCASE_WINGS_PHOTO_VISIBLE_MS,
      SHOWCASE_WINGS_PHOTO_COOLDOWN_MS: SHOWCASE_WINGS_PHOTO_COOLDOWN_MS,
      SHOWCASE_WHISPER_INITIAL_DELAY_MS: SHOWCASE_WHISPER_INITIAL_DELAY_MS,
      SHOWCASE_WHISPER_CYCLE_MS: SHOWCASE_WHISPER_CYCLE_MS,
      SHOWCASE_WHISPER_VISIBLE_MS: SHOWCASE_WHISPER_VISIBLE_MS,
      PINNED_VIEW_HOLD_TIMEOUT_MS: PINNED_VIEW_HOLD_TIMEOUT_MS
    };
  }
})(typeof window !== 'undefined' ? window : globalThis);
