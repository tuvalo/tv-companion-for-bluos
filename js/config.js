/**
 * @fileoverview Settings persistence and schema defaults for BluOS Now Playing.
 *
 * Responsibilities:
 * - Holds DEFAULT_SETTINGS and loads/merges persisted JSON from localStorage
 *   (`bluos_tv_settings_v1`) with an in-memory fallback for restricted contexts.
 * - Handles one-time migrations (e.g., legacy `progressAdaptiveColor` ->
 *   `adaptiveAccentColor`, `gemini-4-hydrogen` -> `gemini-helium`, initial
 *   `volumeControlsInitialized` flag, and pruning retired UI keys).
 *
 * Dependencies: None (loaded first).
 * Exports: `window.BluOSTV.Config` / `module.exports`
 */
(function (root) {
  'use strict';

  var STORAGE_KEY = 'bluos_tv_settings_v1';

  var MAX_KNOWN_PLAYERS = 16;

  /** @typedef {Object} AppSettings */
  var DEFAULT_SETTINGS = {
    bluos: {
      ip: '',
      port: 11000,
      hostname: '',
      mac: '',
      playerName: '',
      knownPlayers: [],
      enableAutoSubnetScan: true,
      enablePlaybackControls: true,
      enableVolumeControls: true,
      volumeControlsInitialized: true,
      volumeStep: 3
    },
    apis: {
      geminiApiKey: '',
      geminiModel: 'gemini-helium',
      listenbrainzToken: '',
      enableListenBrainzScrobble: false,
      theAudioDbApiKey: '123',
      enableRelatedBlurbs: true,
      enableGeminiSearchGrounding: true
    },
    ui: {
      viewMode: 'cycling',
      autoCycleIntervalSeconds: 20,
      manualOverrideResumeSeconds: 60,
      oledMirrorIntervalMinutes: 15,
      oledLayoutMode: 'auto',
      showcaseIdleDimSeconds: 30,
      signalPathTimeoutSeconds: 20,
      idleScreensaverMinutes: 5,
      keepScreenAwake: true,
      keepScreenAwakeMinutes: 30,
      progressPlayheadDot: false,
      adaptiveAccentColor: false,
      adaptiveAccentMode: 'vibrant',
      showcaseAlbumRotation: true,
      showcaseAmbientWhisper: true,
      enabledViews: {
        lyrics: true,
        credits: true,
        anecdotes: true,
        album: true,
        tracklist: true,
        artist: true,
        gallery: true,
        related: true
      }
    },
    cache: {
      standardTtlDays: 30,
      unsyncedLyricsTtlDays: 7,
      anecdotesTtlDays: 90
    },
    webos: {
      lgDevSessionToken: ''
    },
    onboarding: {
      completed: false,
      bannerDismissed: false
    },
    demo: {
      enabled: false,
      activeHost: ''
    }
  };

  var memoryFallbackStore = Object.create(null);

  function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
  }

  function deepClone(val) {
    if (Array.isArray(val)) {
      return val.map(deepClone);
    }
    if (isPlainObject(val)) {
      var copy = {};
      var keys = Object.keys(val);
      for (var i = 0; i < keys.length; i += 1) {
        var k = keys[i];
        copy[k] = deepClone(val[k]);
      }
      return copy;
    }
    return val;
  }

  function deepMerge(target, source) {
    var result = isPlainObject(target) ? deepClone(target) : {};
    if (!isPlainObject(source)) {
      return result;
    }
    var keys = Object.keys(source);
    for (var i = 0; i < keys.length; i += 1) {
      var key = keys[i];
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      var srcVal = source[key];
      if (srcVal === undefined) {
        continue;
      }
      if (isPlainObject(srcVal) && isPlainObject(result[key])) {
        result[key] = deepMerge(result[key], srcVal);
      } else {
        result[key] = deepClone(srcVal);
      }
    }
    return result;
  }

  function resolveStorage(storage) {
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
      return storage;
    }
    try {
      if (root && root.localStorage && typeof root.localStorage.getItem === 'function') {
        return root.localStorage;
      }
    } catch (_err) {
      // localStorage may throw in restricted contexts or private mode
    }
    return null;
  }

  function readRaw(storage) {
    var store = resolveStorage(storage);
    if (store) {
      try {
        return store.getItem(STORAGE_KEY);
      } catch (_err) {
        // Fall through to memory fallback
      }
    }
    return Object.prototype.hasOwnProperty.call(memoryFallbackStore, STORAGE_KEY)
      ? memoryFallbackStore[STORAGE_KEY]
      : null;
  }

  function writeRaw(serialized, storage) {
    memoryFallbackStore[STORAGE_KEY] = serialized;
    var store = resolveStorage(storage);
    if (store) {
      try {
        store.setItem(STORAGE_KEY, serialized);
      } catch (_err) {
        // Ignore storage write errors; memory fallback already updated
      }
    }
  }

  function removeRaw(storage) {
    delete memoryFallbackStore[STORAGE_KEY];
    var store = resolveStorage(storage);
    if (store) {
      try {
        if (typeof store.removeItem === 'function') {
          store.removeItem(STORAGE_KEY);
        } else {
          store.setItem(STORAGE_KEY, JSON.stringify(DEFAULT_SETTINGS));
        }
      } catch (_err) {
        // Ignore storage removal errors
      }
    }
  }

  /**
   * Migrates the retired `progressAdaptiveColor` flag to `adaptiveAccentColor`.
   * Explicit values on the new key always win over legacy persisted values.
   */
  function normalizeAdaptiveAccentSetting(uiObj, parsedUi, partialUi) {
    if (!isPlainObject(uiObj)) {
      return;
    }
    var hasExplicitNew = (parsedUi && typeof parsedUi.adaptiveAccentColor === 'boolean') ||
      (partialUi && typeof partialUi.adaptiveAccentColor === 'boolean');
    if (!hasExplicitNew) {
      if (partialUi && typeof partialUi.progressAdaptiveColor === 'boolean') {
        uiObj.adaptiveAccentColor = partialUi.progressAdaptiveColor;
      } else if (parsedUi && typeof parsedUi.progressAdaptiveColor === 'boolean') {
        uiObj.adaptiveAccentColor = parsedUi.progressAdaptiveColor;
      }
    }
    uiObj.adaptiveAccentColor = Boolean(uiObj.adaptiveAccentColor);
    uiObj.adaptiveAccentMode = uiObj.adaptiveAccentMode === 'legacy' ? 'legacy' : 'vibrant';
    delete uiObj.progressAdaptiveColor;
  }

  /**
   * Migrates persisted `gemini-4-hydrogen` (or blank) model selections to `gemini-helium`
   * while preserving explicit choices such as `gemini-3.8-flash` or `gemini-3.5-flash-lite`.
   */
  function normalizeGeminiModel(apisObj) {
    if (!isPlainObject(apisObj)) {
      return;
    }
    var raw = typeof apisObj.geminiModel === 'string' ? apisObj.geminiModel.trim() : '';
    if (!raw || raw.toLowerCase() === 'gemini-4-hydrogen') {
      apisObj.geminiModel = 'gemini-helium';
    }
  }

  /**
   * Loads settings from storage, deep-merged over DEFAULT_SETTINGS, applying
   * backward-compatible key migrations and pruning obsolete UI properties.
   *
   * @param {Storage} [storage] - Optional Storage override (used in tests).
   * @returns {AppSettings}
   */
  function normalizeKnownPlayer(entry) {
    if (!isPlainObject(entry)) {
      return null;
    }
    var rawIp = trimConfigString(entry.ip || entry.host);
    var rawMac = trimConfigString(entry.mac).toLowerCase();
    var rawPort = Number(entry.port);
    var port = (Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535) ? rawPort : 11000;
    if (!rawMac && !rawIp) {
      return null;
    }
    var lastSeen = Number(entry.lastSeenAt);
    return {
      mac: rawMac,
      ip: rawIp,
      port: port,
      name: trimConfigString(entry.name || entry.playerName),
      model: trimConfigString(entry.model || entry.modelName),
      brand: trimConfigString(entry.brand),
      lastSeenAt: (Number.isFinite(lastSeen) && lastSeen > 0) ? Math.floor(lastSeen) : 0
    };
  }

  function buildKnownPlayerKey(player) {
    if (!player) {
      return '';
    }
    if (player.mac) {
      return 'mac:' + player.mac.toLowerCase();
    }
    if (player.ip) {
      return 'addr:' + player.ip.toLowerCase() + ':' + (player.port || 11000);
    }
    return '';
  }

  /**
   * Merges discovered/connected BluOS players into an existing roster, deduplicating by
   * lowercase MAC (falling back to ip:port) and updating DHCP IP changes in place.
   *
   * @param {Array} existing
   * @param {Array} incoming
   * @returns {Array}
   */
  function upsertKnownPlayers(existing, incoming) {
    var result = [];
    var indexByKey = Object.create(null);
    var indexByAddr = Object.create(null);
    var baseList = Array.isArray(existing) ? existing : [];
    var addList = Array.isArray(incoming) ? incoming : [];

    function registerEntry(raw, isIncoming) {
      var item = normalizeKnownPlayer(raw);
      if (!item) {
        return;
      }
      if (isIncoming && !item.lastSeenAt) {
        item.lastSeenAt = Date.now();
      }
      var primaryKey = buildKnownPlayerKey(item);
      var addrKey = item.ip ? ('addr:' + item.ip.toLowerCase() + ':' + (item.port || 11000)) : '';
      var existingIdx = -1;
      if (primaryKey && indexByKey[primaryKey] !== undefined) {
        existingIdx = indexByKey[primaryKey];
      } else if (addrKey && indexByAddr[addrKey] !== undefined) {
        existingIdx = indexByAddr[addrKey];
      }

      if (existingIdx !== -1) {
        var cur = result[existingIdx];
        if (item.mac) {
          cur.mac = item.mac;
        }
        if (item.ip) {
          cur.ip = item.ip;
        }
        if (item.port) {
          cur.port = item.port;
        }
        if (item.name) {
          cur.name = item.name;
        }
        if (item.model) {
          cur.model = item.model;
        }
        if (item.brand) {
          cur.brand = item.brand;
        }
        if (item.lastSeenAt > cur.lastSeenAt) {
          cur.lastSeenAt = item.lastSeenAt;
        }
        var updatedKey = buildKnownPlayerKey(cur);
        if (updatedKey) {
          indexByKey[updatedKey] = existingIdx;
        }
        var updatedAddr = cur.ip ? ('addr:' + cur.ip.toLowerCase() + ':' + (cur.port || 11000)) : '';
        if (updatedAddr) {
          indexByAddr[updatedAddr] = existingIdx;
        }
        return;
      }

      var newIdx = result.length;
      result.push(item);
      if (primaryKey) {
        indexByKey[primaryKey] = newIdx;
      }
      if (addrKey) {
        indexByAddr[addrKey] = newIdx;
      }
    }

    var i;
    for (i = 0; i < baseList.length; i += 1) {
      registerEntry(baseList[i], false);
    }
    for (i = 0; i < addList.length; i += 1) {
      registerEntry(addList[i], true);
    }

    if (result.length > MAX_KNOWN_PLAYERS) {
      result = result.slice(0, MAX_KNOWN_PLAYERS);
    }
    return result;
  }

  function sanitizeKnownPlayersArray(raw) {
    if (!Array.isArray(raw)) {
      return [];
    }
    return upsertKnownPlayers([], raw);
  }

  function loadSettings(storage) {
    var raw = readRaw(storage);
    var parsed = null;
    if (typeof raw === 'string' && raw.trim() !== '') {
      try {
        parsed = JSON.parse(raw);
      } catch (_err) {
        parsed = null;
      }
    }
    var merged = deepMerge(DEFAULT_SETTINGS, isPlainObject(parsed) ? parsed : {});
    // Migrate pre-existing installs that lacked the volumeControlsInitialized flag.
    if (isPlainObject(parsed) && (!isPlainObject(parsed.bluos) || parsed.bluos.volumeControlsInitialized !== true)) {
      merged.bluos.enableVolumeControls = true;
      merged.bluos.volumeControlsInitialized = true;
    }
    merged.bluos = isPlainObject(merged.bluos) ? merged.bluos : {};
    merged.bluos.knownPlayers = sanitizeKnownPlayersArray(merged.bluos.knownPlayers);
    merged.demo = isPlainObject(merged.demo) ? merged.demo : {};
    merged.demo.activeHost = trimConfigString(merged.demo.activeHost);
    normalizeAdaptiveAccentSetting(merged.ui, isPlainObject(parsed) ? parsed.ui : null, null);
    if (isPlainObject(merged.ui)) {
      // Remove retired settings keys so stale flags do not linger in serialized JSON.
      delete merged.ui.showcaseVisualStyle;
      delete merged.ui.defaultMode;
      delete merged.ui.storiesDebug;
      delete merged.ui.softWhiteText;
    }
    if (isPlainObject(merged.apis)) {
      delete merged.apis.lastfmApiKey;
      normalizeGeminiModel(merged.apis);
    }
    return merged;
  }

  /**
   * Deep-merges a partial settings patch into persisted settings and writes it back.
   *
   * @param {Object} partial - Partial nested settings patch.
   * @param {Storage} [storage] - Optional Storage override (used in tests).
   * @returns {AppSettings}
   */
  function saveSettings(partial, storage) {
    var current = loadSettings(storage);
    var patch = isPlainObject(partial) ? partial : {};
    var merged = deepMerge(current, patch);
    merged.bluos = isPlainObject(merged.bluos) ? merged.bluos : {};
    merged.bluos.volumeControlsInitialized = true;
    merged.bluos.knownPlayers = sanitizeKnownPlayersArray(merged.bluos.knownPlayers);
    merged.demo = isPlainObject(merged.demo) ? merged.demo : {};
    merged.demo.activeHost = trimConfigString(merged.demo.activeHost);
    normalizeAdaptiveAccentSetting(merged.ui, null, patch.ui);
    if (isPlainObject(merged.ui)) {
      delete merged.ui.showcaseVisualStyle;
      delete merged.ui.defaultMode;
      delete merged.ui.storiesDebug;
      delete merged.ui.softWhiteText;
    }
    if (isPlainObject(merged.apis)) {
      delete merged.apis.lastfmApiKey;
      normalizeGeminiModel(merged.apis);
    }
    writeRaw(JSON.stringify(merged), storage);
    return merged;
  }

  function resetSettings(storage) {
    removeRaw(storage);
    return deepClone(DEFAULT_SETTINGS);
  }

  var VIEW_KEYS = ['lyrics', 'credits', 'anecdotes', 'album', 'tracklist', 'artist', 'gallery', 'related'];

  function normalizeEnabledViews(raw) {
    var src = isPlainObject(raw) ? raw : {};
    return {
      lyrics: src.lyrics !== false,
      credits: src.credits !== false,
      anecdotes: src.anecdotes !== false,
      album: src.album !== false,
      tracklist: src.tracklist !== false,
      artist: src.artist !== false,
      gallery: src.gallery !== false,
      related: src.related !== false
    };
  }

  /**
   * Returns true when neither Demo Mode nor a player IP/hostname is configured,
   * prompting the UI to open the Settings modal on first launch.
   */
  function isInitialSetupNeeded(settings) {
    if (!isPlainObject(settings)) {
      return true;
    }
    var demoEnabled = Boolean(settings.demo && settings.demo.enabled);
    var ip = settings.bluos && typeof settings.bluos.ip === 'string' ? settings.bluos.ip.trim() : '';
    var hostname = settings.bluos && typeof settings.bluos.hostname === 'string'
      ? settings.bluos.hostname.trim()
      : '';
    return !demoEnabled && !ip && !hostname;
  }

  function trimConfigString(val) {
    return typeof val === 'string' ? val.trim() : '';
  }

  /**
   * Returns true only for genuine fresh installs (no demo mode, not previously completed,
   * and no existing player or BYOK keys configured), so upgrading users are never interrupted.
   */
  function shouldShowFirstRunOnboarding(settings, options) {
    var opts = isPlainObject(options) ? options : {};
    if (opts.isWebDemo) {
      return false;
    }
    if (!isPlainObject(settings)) {
      return true;
    }
    if (settings.demo && settings.demo.enabled) {
      return false;
    }
    if (settings.onboarding && settings.onboarding.completed === true) {
      return false;
    }
    var bluos = isPlainObject(settings.bluos) ? settings.bluos : {};
    var apis = isPlainObject(settings.apis) ? settings.apis : {};
    var webos = isPlainObject(settings.webos) ? settings.webos : {};
    if (
      trimConfigString(bluos.ip) ||
      trimConfigString(bluos.hostname) ||
      trimConfigString(apis.geminiApiKey) ||
      trimConfigString(apis.listenbrainzToken) ||
      trimConfigString(webos.lgDevSessionToken)
    ) {
      return false;
    }
    return true;
  }

  /**
   * Returns an ordered list of missing optional BYOK enhancements for Settings banner & wizard deep-links.
   */
  function getMissingOnboardingEnhancements(settings, options) {
    var opts = isPlainObject(options) ? options : {};
    var s = isPlainObject(settings) ? settings : {};
    var apis = isPlainObject(s.apis) ? s.apis : {};
    var webos = isPlainObject(s.webos) ? s.webos : {};
    var missing = [];

    if (!trimConfigString(apis.geminiApiKey)) {
      missing.push({ id: 'gemini', label: 'free-tier Gemini AI Stories' });
    }
    if (!trimConfigString(apis.listenbrainzToken)) {
      missing.push({ id: 'listenbrainz', label: 'ListenBrainz Related Music & Scrobbling' });
    }
    if (opts.isWebOSApp && !trimConfigString(webos.lgDevSessionToken)) {
      missing.push({ id: 'lg-tv', label: 'LG Dev Mode Renewal' });
    }
    return missing;
  }

  /**
   * Returns true when the gentle Settings page onboarding banner should be shown for existing users.
   */
  function shouldShowSettingsOnboardingBanner(settings, options) {
    var opts = isPlainObject(options) ? options : {};
    if (opts.isWebDemo) {
      return false;
    }
    var s = isPlainObject(settings) ? settings : {};
    if (s.demo && s.demo.enabled) {
      return false;
    }
    if (s.onboarding && s.onboarding.bannerDismissed === true) {
      return false;
    }
    return getMissingOnboardingEnhancements(s, opts).length > 0;
  }

  var Config = {
    STORAGE_KEY: STORAGE_KEY,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    MAX_KNOWN_PLAYERS: MAX_KNOWN_PLAYERS,
    normalizeEnabledViews: normalizeEnabledViews,
    upsertKnownPlayers: upsertKnownPlayers,
    loadSettings: loadSettings,
    saveSettings: saveSettings,
    resetSettings: resetSettings,
    isInitialSetupNeeded: isInitialSetupNeeded,
    shouldShowFirstRunOnboarding: shouldShowFirstRunOnboarding,
    getMissingOnboardingEnhancements: getMissingOnboardingEnhancements,
    shouldShowSettingsOnboardingBanner: shouldShowSettingsOnboardingBanner
  };

  root.BluOSTV = root.BluOSTV || {};
  root.BluOSTV.Config = Config;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Config;
  }
})(typeof window !== 'undefined' ? window : globalThis);
