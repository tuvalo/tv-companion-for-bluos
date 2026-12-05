/**
 * @fileoverview Opt-in ListenBrainz scrobbler with honest accumulated playback tracking.
 *
 * Responsibilities:
 * - Tracks actual playing seconds per track session (ignoring seeks, pauses, and standby freezes)
 *   and detects Repeat-1 wraps when the same track restarts from the beginning.
 * - Excludes radio streams, non-track passthrough inputs (HDMI eARC / Capture / Optical),
 *   tracks shorter than 30 seconds, Demo Mode, and placeholder metadata.
 * - Submits debounced `playing_now` notifications and `single` / offline `import` listens
 *   with resolved MusicBrainz IDs (`recording_mbid`, `release_mbid`, `release_group_mbid`)
 *   to `https://api.listenbrainz.org/1/submit-listens`.
 * - Persists failed submissions in a bounded `localStorage` retry queue (with in-memory fallback)
 *   and respects `Retry-After` / exponential backoff on rate limits or transient outages.
 *
 * Dependencies: Optional `BluOSTV._MetadataUtils`, `BluOSTV.Metadata`, `BluOSTV.DebugLogger`.
 * Exports: `window.BluOSTV.Scrobbler` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  var LISTENBRAINZ_SUBMIT_URL = 'https://api.listenbrainz.org/1/submit-listens';
  var QUEUE_STORAGE_KEY = 'bluos_tv_lb_scrobble_queue_v1';
  var MAX_QUEUE_SIZE = 50;
  var MIN_TRACK_DURATION_SEC = 30;
  var MAX_SCROBBLE_THRESHOLD_SEC = 240;
  var DEFAULT_PLAYING_NOW_DELAY_MS = 5000;
  var DEFAULT_TIMEOUT_MS = 10000;
  var MAX_SMALL_TICK_GAP_SEC = 5;
  var MAX_LOCKSTEP_DRIFT_SEC = 5;
  var MIN_VALID_LISTENED_AT_SEC = 1033430400; // 2002-10-01T00:00:00Z (ListenBrainz minimum)
  var AUTH_ERROR_COOLDOWN_MS = 5 * 60 * 1000;
  var BASE_RETRY_BACKOFF_SEC = 30;
  var MAX_RETRY_BACKOFF_SEC = 300;
  var SUBMISSION_CLIENT = 'BluOS Now Playing';
  var SUBMISSION_CLIENT_VERSION = '1.0.0';

  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var RADIO_SERVICE_RE = /\b(?:radio|tunein|radioparadise|calmradio|iheartradio|iheart|siriusxm|sirius|customstations|radiotime|shoutcast|icecast|somafm|bbc\s*sounds|fip|wfmu|kexp)\b|radio\s*paradise|calm\s*radio|custom\s*stations/i;
  var RADIO_STREAM_URL_RE = /^(?:radio|tunein):|\b(?:tunein|radioparadise|shoutcast|icecast)\b|\.(?:pls|m3u8?)(?:\?|$)/i;

  var PLACEHOLDER_ARTIST_RE = /^(?:unknown|unknown\s+artist|various\s+artists|various|n\/a|none|null|undefined|<unknown>|\[unknown\]|-+|\?+)$/i;
  var PLACEHOLDER_TITLE_RE = /^(?:unknown|unknown\s+track|unknown\s+song|untitled|track\s*\d*|audio\s*track\s*\d*|n\/a|none|null|undefined|<unknown>|\[unknown\]|-+|\?+)$/i;
  var PLACEHOLDER_ALBUM_RE = /^(?:unknown|unknown\s+album|untitled|single|album|n\/a|none|null|undefined|<unknown>|\[unknown\]|-+|\?+)$/i;
  var CAPTURE_SERVICE_RE = /^capture$/i;
  var CAPTURE_STREAM_URL_RE = /^capture:/i;
  var CAPTURE_IMAGE_RE = /\/images\/capture\//i;
  var EXTERNAL_INPUT_TITLE_RE = /^(?:hdmi(?:\s*(?:e?arc|arc|in(?:put)?|\d+))?|e?arc|arc|optical(?:\s*(?:in(?:put)?|\d+))?|toslink|s\/?pdif|spdif|coax(?:ial)?(?:\s*(?:in(?:put)?|\d+))?|line[\s-]*(?:in(?:put)?|\d+)?|analog(?:\s*(?:in(?:put)?|\d+))?|aux(?:iliary)?(?:\s*(?:in(?:put)?|\d+))?|phono(?:\s*(?:in(?:put)?))?|tv(?:\s*(?:audio|sound|in(?:put)?))?|usb\s*(?:audio|dac|in(?:put)?)|bluetooth(?:\s*(?:audio|in(?:put)?))?|airplay|spotify\s*connect|tidal\s*connect|roon\s*ready)$/i;

  function trimStr(val) {
    return typeof val === 'string' ? val.trim() : (val === null || val === undefined ? '' : String(val).trim());
  }

  function getUtils() {
    if (root.BluOSTV && root.BluOSTV._MetadataUtils) {
      return root.BluOSTV._MetadataUtils;
    }
    if (root.BluOSTV && root.BluOSTV.Metadata) {
      return root.BluOSTV.Metadata;
    }
    return null;
  }

  function checkPlaceholderArtist(artist) {
    var u = getUtils();
    if (u && typeof u.isPlaceholderArtist === 'function') {
      return Boolean(u.isPlaceholderArtist(artist));
    }
    var s = trimStr(artist);
    return !s || PLACEHOLDER_ARTIST_RE.test(s);
  }

  function checkPlaceholderTitle(title) {
    var u = getUtils();
    if (u && typeof u.isPlaceholderTitle === 'function') {
      return Boolean(u.isPlaceholderTitle(title));
    }
    var s = trimStr(title);
    return !s || PLACEHOLDER_TITLE_RE.test(s);
  }

  function checkPlaceholderAlbum(album) {
    var u = getUtils();
    if (u && typeof u.isPlaceholderAlbum === 'function') {
      return Boolean(u.isPlaceholderAlbum(album));
    }
    var s = trimStr(album);
    return !s || PLACEHOLDER_ALBUM_RE.test(s);
  }

  function checkNonTrackInput(status) {
    var u = getUtils();
    if (u && typeof u.isNonTrackInput === 'function') {
      return Boolean(u.isNonTrackInput(status));
    }
    var t = status || {};
    var title = trimStr(t.title || t.name || t.title1 || '');
    var artist = trimStr(t.artist || t.artistName || t.title2 || '');
    var album = trimStr(t.album || t.albumName || t.title3 || '');
    var service = trimStr(t.service || t.serviceName || '');
    var streamUrl = trimStr(t.streamUrl || '');
    var image = trimStr(t.image || '');
    if (!checkPlaceholderArtist(artist) || !checkPlaceholderAlbum(album)) {
      return false;
    }
    if (CAPTURE_SERVICE_RE.test(service) || CAPTURE_STREAM_URL_RE.test(streamUrl) || CAPTURE_IMAGE_RE.test(image)) {
      return true;
    }
    return Boolean(title && EXTERNAL_INPUT_TITLE_RE.test(title));
  }

  /**
   * Returns true for live or internet radio streams (missing/zero duration or radio service/streamUrl).
   * Intentionally inspects `service` and `streamUrl` — never track `title` or `artist` — so songs
   * by bands like Radiohead or titles like "Radio Ga Ga" on streaming/NAS services are never skipped.
   */
  function isRadioStream(status) {
    if (!status || typeof status !== 'object') {
      return true;
    }
    var totlen = Number(status.totlen);
    if (!Number.isFinite(totlen) || totlen <= 0) {
      return true;
    }
    var service = trimStr(status.service || status.serviceName || '');
    if (service && RADIO_SERVICE_RE.test(service)) {
      return true;
    }
    var streamUrl = trimStr(status.streamUrl || '');
    if (streamUrl && RADIO_STREAM_URL_RE.test(streamUrl)) {
      return true;
    }
    return false;
  }

  /**
   * Checks whether scrobbling is enabled, configured, and the current BluOS status represents
   * an eligible music track. Returns `{ ok: true }` or `{ ok: false, reason: string }`.
   */
  function isEligibleForScrobble(status, settings) {
    var s = settings && typeof settings === 'object' ? settings : {};
    var apis = s.apis && typeof s.apis === 'object' ? s.apis : {};
    if (s.demo && s.demo.enabled) {
      return { ok: false, reason: 'demo_mode' };
    }
    if (apis.enableListenBrainzScrobble !== true) {
      return { ok: false, reason: 'scrobble_disabled' };
    }
    if (!trimStr(apis.listenbrainzToken)) {
      return { ok: false, reason: 'missing_token' };
    }
    if (!status || typeof status !== 'object') {
      return { ok: false, reason: 'no_status' };
    }
    if (checkNonTrackInput(status)) {
      return { ok: false, reason: 'non_track_input' };
    }
    if (checkPlaceholderTitle(status.title) || checkPlaceholderArtist(status.artist)) {
      return { ok: false, reason: 'placeholder_metadata' };
    }
    if (isRadioStream(status)) {
      return { ok: false, reason: 'radio_stream' };
    }
    var totlen = Number(status.totlen);
    if (!Number.isFinite(totlen) || totlen < MIN_TRACK_DURATION_SEC) {
      return { ok: false, reason: 'track_too_short' };
    }
    return { ok: true };
  }

  /**
   * Standard ListenBrainz threshold: 50% of track length or 4 minutes, whichever is shorter.
   */
  function computeScrobbleThresholdSec(totlen) {
    var len = Number(totlen);
    if (!Number.isFinite(len) || len < MIN_TRACK_DURATION_SEC) {
      return Infinity;
    }
    return Math.min(len * 0.5, MAX_SCROBBLE_THRESHOLD_SEC);
  }

  function buildTrackKey(status) {
    if (!status || typeof status !== 'object') {
      return '';
    }
    return [status.title || '', status.artist || '', status.album || ''].join('::').trim().toLowerCase();
  }

  function extractAdditionalMetadata(session) {
    var meta = session && session.metadata && typeof session.metadata === 'object' ? session.metadata : null;
    var credits = meta && meta.credits && typeof meta.credits === 'object' ? meta.credits : null;
    var mbTracklist = meta && meta.mbTracklist && typeof meta.mbTracklist === 'object' ? meta.mbTracklist : null;
    var coverArt = meta && meta.coverArt && typeof meta.coverArt === 'object' ? meta.coverArt : null;

    var recordingMbid = trimStr(credits && credits.recordingId);
    var releaseMbid = trimStr((credits && credits.releaseId) || (mbTracklist && mbTracklist.releaseId));
    var releaseGroupMbid = trimStr(
      (credits && credits.releaseGroupId) ||
      (mbTracklist && mbTracklist.releaseGroupId) ||
      (coverArt && coverArt.mbid)
    );
    var trackNumRaw = credits && credits.albumTrackNumber !== undefined ? Number(credits.albumTrackNumber) : NaN;

    var additional = {
      media_player: 'BluOS',
      submission_client: SUBMISSION_CLIENT,
      submission_client_version: SUBMISSION_CLIENT_VERSION
    };
    if (Number.isFinite(session.totlen) && session.totlen > 0) {
      additional.duration_ms = Math.round(session.totlen * 1000);
    }
    var service = trimStr(session.service);
    if (service) {
      additional.music_service_name = service;
    }
    if (UUID_RE.test(recordingMbid)) {
      additional.recording_mbid = recordingMbid;
    }
    if (UUID_RE.test(releaseMbid)) {
      additional.release_mbid = releaseMbid;
    }
    if (UUID_RE.test(releaseGroupMbid)) {
      additional.release_group_mbid = releaseGroupMbid;
    }
    if (Number.isInteger(trackNumRaw) && trackNumRaw > 0) {
      additional.tracknumber = trackNumRaw;
    }
    return additional;
  }

  /**
   * Builds a ListenBrainz `/1/submit-listens` request payload for `'playing_now'` or `'single'`.
   */
  function buildListenPayload(session, listenType) {
    var trackMetadata = {
      artist_name: trimStr(session && session.artist),
      track_name: trimStr(session && session.title),
      additional_info: extractAdditionalMetadata(session || {})
    };
    var album = trimStr(session && session.album);
    if (album && !checkPlaceholderAlbum(album)) {
      trackMetadata.release_name = album;
    }

    if (listenType === 'playing_now') {
      return {
        listen_type: 'playing_now',
        payload: [
          {
            track_metadata: trackMetadata
          }
        ]
      };
    }

    var startedSec = Math.floor((Number(session && session.startedAtMs) || Date.now()) / 1000);
    var listenedAt = Math.max(MIN_VALID_LISTENED_AT_SEC, startedSec);
    return {
      listen_type: 'single',
      payload: [
        {
          listened_at: listenedAt,
          track_metadata: trackMetadata
        }
      ]
    };
  }

  function resolveStorage(customStorage) {
    if (customStorage && typeof customStorage.getItem === 'function' && typeof customStorage.setItem === 'function') {
      return customStorage;
    }
    try {
      if (root && root.localStorage && typeof root.localStorage.getItem === 'function') {
        return root.localStorage;
      }
    } catch (_err) {
      // Restricted context
    }
    return null;
  }

  function resolveFetch(customFetch) {
    if (typeof customFetch === 'function') {
      return customFetch;
    }
    if (typeof fetch === 'function') {
      return fetch;
    }
    return null;
  }

  function parseRetryAfterHeader(headers) {
    if (!headers || typeof headers.get !== 'function') {
      return 0;
    }
    var raw = headers.get('X-RateLimit-Reset-In') || headers.get('Retry-After') || '';
    var num = Number(trimStr(raw));
    if (Number.isFinite(num) && num > 0) {
      return Math.min(MAX_RETRY_BACKOFF_SEC, Math.ceil(num));
    }
    return 0;
  }

  function isConfigurationRejection(reason) {
    return reason === 'demo_mode' || reason === 'scrobble_disabled' || reason === 'missing_token';
  }

  /**
   * @constructor
   * @param {Object} [options]
   */
  function ListenBrainzScrobbler(options) {
    var opts = options || {};
    this._getSettings = typeof opts.getSettings === 'function' ? opts.getSettings : function () { return {}; };
    this._fetchFn = opts.fetchFn || null;
    this._storage = opts.storage || null;
    this._now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
    this._logger = opts.logger || null;
    this._playingNowDelayMs = (typeof opts.playingNowDelayMs === 'number' && Number.isFinite(opts.playingNowDelayMs) && opts.playingNowDelayMs >= 0)
      ? opts.playingNowDelayMs
      : DEFAULT_PLAYING_NOW_DELAY_MS;
    this._timeoutMs = (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0)
      ? opts.timeoutMs
      : DEFAULT_TIMEOUT_MS;

    this._session = null;
    this._playingNowTimer = null;
    this._flushingQueue = false;
    this._retryAfterMs = 0;
    this._consecutiveErrors = 0;
    this._memoryQueue = [];
    this._lastSkippedKey = '';
    this._lastKnownToken = '';
  }

  ListenBrainzScrobbler.prototype._logEvent = function (event, data) {
    if (this._logger && typeof this._logger.logEvent === 'function') {
      this._logger.logEvent('scrobbler', event, data);
    }
  };

  ListenBrainzScrobbler.prototype._logDecision = function (decision, detail) {
    if (this._logger && typeof this._logger.logDecision === 'function') {
      this._logger.logDecision('scrobbler', decision, detail);
    }
  };

  ListenBrainzScrobbler.prototype._logError = function (context, err) {
    if (this._logger && typeof this._logger.logError === 'function') {
      this._logger.logError(context, err);
    }
  };

  ListenBrainzScrobbler.prototype._safeGetSettings = function () {
    try {
      return this._getSettings() || {};
    } catch (_err) {
      return {};
    }
  };

  ListenBrainzScrobbler.prototype._getToken = function (settings) {
    var s = settings || this._safeGetSettings();
    return trimStr(s && s.apis && s.apis.listenbrainzToken);
  };

  ListenBrainzScrobbler.prototype._clearPlayingNowTimer = function () {
    if (this._playingNowTimer !== null) {
      clearTimeout(this._playingNowTimer);
      this._playingNowTimer = null;
    }
  };

  ListenBrainzScrobbler.prototype.reset = function (reason) {
    this._clearPlayingNowTimer();
    if (this._session && reason) {
      this._logDecision('session_reset', {
        reason: reason,
        trackKey: this._session.trackKey
      });
    }
    this._session = null;
    this._lastSkippedKey = '';
  };

  ListenBrainzScrobbler.prototype._loadQueue = function () {
    var store = resolveStorage(this._storage);
    if (store) {
      try {
        var raw = store.getItem(QUEUE_STORAGE_KEY);
        if (raw) {
          var parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            this._memoryQueue = parsed.slice(-MAX_QUEUE_SIZE);
            return this._memoryQueue.slice();
          }
        }
      } catch (_err) {
        // Fall through to memory queue
      }
    }
    return this._memoryQueue.slice();
  };

  ListenBrainzScrobbler.prototype._saveQueue = function (items) {
    var bounded = Array.isArray(items) ? items.slice(-MAX_QUEUE_SIZE) : [];
    this._memoryQueue = bounded;
    var store = resolveStorage(this._storage);
    if (store) {
      try {
        if (bounded.length === 0 && typeof store.removeItem === 'function') {
          store.removeItem(QUEUE_STORAGE_KEY);
        } else {
          store.setItem(QUEUE_STORAGE_KEY, JSON.stringify(bounded));
        }
      } catch (_err) {
        // Memory queue already updated
      }
    }
  };

  ListenBrainzScrobbler.prototype._enqueueListen = function (listenEntry) {
    if (!listenEntry || typeof listenEntry !== 'object') {
      return;
    }
    var queue = this._loadQueue();
    queue.push(listenEntry);
    if (queue.length > MAX_QUEUE_SIZE) {
      queue = queue.slice(queue.length - MAX_QUEUE_SIZE);
    }
    this._saveQueue(queue);
    this._logEvent('queued_offline_listen', {
      queueLength: queue.length,
      track: listenEntry.track_metadata ? listenEntry.track_metadata.track_name : ''
    });
  };

  ListenBrainzScrobbler.prototype._advancePlayback = function (session, nowMs, isPlaying, reportedSecs) {
    if (!session) {
      return;
    }
    var pos = (typeof reportedSecs === 'number' && Number.isFinite(reportedSecs) && reportedSecs >= 0)
      ? reportedSecs
      : session.lastObservedSecs;

    if (session.isPlaying && session.lastTickMs !== null) {
      var wallDeltaSec = (nowMs - session.lastTickMs) / 1000;
      var posDeltaSec = pos - session.lastObservedSecs;

      if (wallDeltaSec > 0) {
        if (wallDeltaSec <= MAX_SMALL_TICK_GAP_SEC) {
          session.accumulatedSec += wallDeltaSec;
        } else if (posDeltaSec > 0 && Math.abs(wallDeltaSec - posDeltaSec) <= MAX_LOCKSTEP_DRIFT_SEC) {
          session.accumulatedSec += Math.min(wallDeltaSec, posDeltaSec);
        }
      }
    }

    session.lastObservedSecs = pos;
    if (isPlaying) {
      session.isPlaying = true;
      session.lastTickMs = nowMs;
    } else {
      session.isPlaying = false;
      session.lastTickMs = null;
      this._clearPlayingNowTimer();
    }
  };

  ListenBrainzScrobbler.prototype._finalizeDepartingSession = function (session, nowMs) {
    if (!session) {
      return;
    }
    if (session.isPlaying && session.lastTickMs !== null) {
      var wallDeltaSec = (nowMs - session.lastTickMs) / 1000;
      if (wallDeltaSec > 0 && wallDeltaSec <= MAX_SMALL_TICK_GAP_SEC) {
        session.accumulatedSec += wallDeltaSec;
      }
    }
    session.isPlaying = false;
    session.lastTickMs = null;
    this._clearPlayingNowTimer();
    this._maybeScrobble(session);
  };

  ListenBrainzScrobbler.prototype._schedulePlayingNow = function (session) {
    if (!session || session.playingNowSent || !session.isPlaying) {
      return;
    }
    var self = this;
    this._clearPlayingNowTimer();

    function fire() {
      self._playingNowTimer = null;
      if (!self._session || self._session !== session || !session.isPlaying || session.playingNowSent) {
        return;
      }
      var settings = self._safeGetSettings();
      var token = self._getToken(settings);
      if (!token || (settings.demo && settings.demo.enabled) || settings.apis.enableListenBrainzScrobble !== true) {
        return;
      }
      session.playingNowSent = true;
      var body = buildListenPayload(session, 'playing_now');
      self._submitPayload(body, token, 'playing_now').catch(function () {});
    }

    if (this._playingNowDelayMs === 0) {
      fire();
      return;
    }

    this._playingNowTimer = setTimeout(fire, this._playingNowDelayMs);
    if (this._playingNowTimer && typeof this._playingNowTimer.unref === 'function') {
      this._playingNowTimer.unref();
    }
  };

  ListenBrainzScrobbler.prototype._maybeScrobble = function (session) {
    if (!session || session.scrobbled || session.scrobbling) {
      return Promise.resolve(false);
    }
    if (session.accumulatedSec + 1e-6 < session.thresholdSec) {
      return Promise.resolve(false);
    }
    var settings = this._safeGetSettings();
    var token = this._getToken(settings);
    if (!token || (settings.demo && settings.demo.enabled) || !settings.apis || settings.apis.enableListenBrainzScrobble !== true) {
      return Promise.resolve(false);
    }

    session.scrobbling = true;
    var payload = buildListenPayload(session, 'single');
    var listenEntry = payload.payload[0];
    var self = this;

    this._logDecision('scrobble_threshold_reached', {
      trackKey: session.trackKey,
      accumulatedSec: Math.round(session.accumulatedSec * 10) / 10,
      thresholdSec: Math.round(session.thresholdSec * 10) / 10,
      totlen: session.totlen
    });

    return this._submitPayload(payload, token, 'single').then(function (res) {
      session.scrobbling = false;
      if (res && res.ok) {
        session.scrobbled = true;
        self._consecutiveErrors = 0;
        self._retryAfterMs = 0;
        self.flushQueue();
        return true;
      }
      if (res && res.status === 400) {
        session.scrobbled = true;
        return false;
      }
      session.scrobbled = true;
      self._enqueueListen(listenEntry);
      self._recordRetryBackoff(res);
      return false;
    }).catch(function () {
      session.scrobbling = false;
      session.scrobbled = true;
      self._enqueueListen(listenEntry);
      self._recordRetryBackoff(null);
      return false;
    });
  };

  ListenBrainzScrobbler.prototype._recordRetryBackoff = function (res) {
    var nowMs = this._now();
    if (res && (res.status === 401 || res.status === 403)) {
      this._retryAfterMs = nowMs + AUTH_ERROR_COOLDOWN_MS;
      return;
    }
    this._consecutiveErrors += 1;
    var headerSec = res && typeof res.retryAfterSec === 'number' ? res.retryAfterSec : 0;
    var expSec = Math.min(MAX_RETRY_BACKOFF_SEC, BASE_RETRY_BACKOFF_SEC * Math.pow(2, Math.max(0, this._consecutiveErrors - 1)));
    var waitSec = Math.max(headerSec, expSec);
    this._retryAfterMs = nowMs + (waitSec * 1000);
  };

  ListenBrainzScrobbler.prototype._submitPayload = function (bodyObj, token, kind) {
    var fetchImpl = resolveFetch(this._fetchFn);
    if (!fetchImpl) {
      return Promise.resolve({ ok: false, status: 0, error: 'fetch unavailable' });
    }
    var startedAt = this._now();
    var headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: 'Token ' + token
    };
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = null;
    if (controller) {
      timer = setTimeout(function () {
        controller.abort();
      }, this._timeoutMs);
      if (timer && typeof timer.unref === 'function') {
        timer.unref();
      }
    }

    var self = this;
    var requestOpts = {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(bodyObj)
    };
    if (controller) {
      requestOpts.signal = controller.signal;
    }

    return Promise.resolve(fetchImpl(LISTENBRAINZ_SUBMIT_URL, requestOpts)).then(function (resp) {
      if (timer !== null) {
        clearTimeout(timer);
      }
      var status = resp && typeof resp.status === 'number' ? resp.status : 0;
      var ok = Boolean(resp && (resp.ok || (status >= 200 && status < 300)));
      var retryAfterSec = parseRetryAfterHeader(resp && resp.headers);
      var textPromise = (resp && typeof resp.text === 'function')
        ? Promise.resolve(resp.text()).catch(function () { return ''; })
        : Promise.resolve('');

      return textPromise.then(function (respText) {
        if (self._logger && typeof self._logger.logApiCall === 'function') {
          self._logger.logApiCall({
            provider: 'listenbrainz',
            method: 'POST',
            url: LISTENBRAINZ_SUBMIT_URL,
            requestHeaders: headers,
            requestBody: bodyObj,
            status: status,
            ok: ok,
            durationMs: Math.max(0, self._now() - startedAt),
            responseBody: respText ? respText.slice(0, 500) : '',
            error: ok ? '' : ('HTTP ' + status + ' (' + kind + ')')
          });
        }
        return {
          ok: ok,
          status: status,
          retryAfterSec: retryAfterSec,
          permanentError: status === 400 || status === 401 || status === 403,
          error: ok ? '' : ('HTTP ' + status)
        };
      });
    }).catch(function (err) {
      if (timer !== null) {
        clearTimeout(timer);
      }
      var msg = (err && err.message) ? err.message : 'Network error';
      if (self._logger && typeof self._logger.logApiCall === 'function') {
        self._logger.logApiCall({
          provider: 'listenbrainz',
          method: 'POST',
          url: LISTENBRAINZ_SUBMIT_URL,
          requestHeaders: headers,
          requestBody: bodyObj,
          status: 0,
          ok: false,
          durationMs: Math.max(0, self._now() - startedAt),
          error: msg
        });
      }
      self._logError('scrobbler.' + kind, err);
      return { ok: false, status: 0, retryAfterSec: 0, permanentError: false, error: msg };
    });
  };

  /**
   * Flushes any persisted offline listens using ListenBrainz `listen_type: 'import'`.
   * Respects retry backoff and guards against concurrent flushes.
   */
  ListenBrainzScrobbler.prototype.flushQueue = function () {
    if (this._flushingQueue) {
      return Promise.resolve(false);
    }
    var queue = this._loadQueue();
    if (!queue || queue.length === 0) {
      return Promise.resolve(true);
    }
    var settings = this._safeGetSettings();
    var token = this._getToken(settings);
    if (!token || (settings.demo && settings.demo.enabled) || !settings.apis || settings.apis.enableListenBrainzScrobble !== true) {
      return Promise.resolve(false);
    }
    if (this._now() < this._retryAfterMs) {
      return Promise.resolve(false);
    }

    var sorted = queue.slice().sort(function (a, b) {
      return (Number(a && a.listened_at) || 0) - (Number(b && b.listened_at) || 0);
    });
    var sentCount = sorted.length;
    this._flushingQueue = true;
    var self = this;

    return this._submitPayload({
      listen_type: 'import',
      payload: sorted
    }, token, 'import').then(function (res) {
      self._flushingQueue = false;
      if (res && res.ok) {
        var latestQueue = self._loadQueue();
        var remaining = latestQueue.length > sentCount ? latestQueue.slice(sentCount) : [];
        self._saveQueue(remaining);
        self._consecutiveErrors = 0;
        self._retryAfterMs = 0;
        self._logEvent('queue_flushed', { sentCount: sentCount, remaining: remaining.length });
        return true;
      }
      if (res && res.status === 400) {
        var currentQueue = self._loadQueue();
        self._saveQueue(currentQueue.length > sentCount ? currentQueue.slice(sentCount) : []);
        self._logDecision('queue_dropped_bad_request', { sentCount: sentCount });
        return false;
      }
      self._recordRetryBackoff(res);
      return false;
    }).catch(function () {
      self._flushingQueue = false;
      self._recordRetryBackoff(null);
      return false;
    });
  };

  /**
   * Handles BluOS `/Status` updates: initializes/finalizes track sessions, detects Repeat-1,
   * updates honest accumulated time, and schedules `playing_now` / `single` submissions.
   */
  ListenBrainzScrobbler.prototype.onStatus = function (status) {
    var settings = this._safeGetSettings();
    var token = this._getToken(settings);
    this._lastKnownToken = token;

    var elig = isEligibleForScrobble(status, settings);
    if (!elig.ok && isConfigurationRejection(elig.reason)) {
      this.reset(elig.reason);
      return;
    }

    var nowMs = this._now();
    var isPlaying = Boolean(status && (status.state === 'play' || status.state === 'stream'));
    var reportedSecs = (status && typeof status.secs === 'number' && Number.isFinite(status.secs))
      ? status.secs
      : 0;

    if (!elig.ok) {
      if (this._session) {
        this._finalizeDepartingSession(this._session, nowMs);
        this._session = null;
      }
      var skipKey = buildTrackKey(status) + '|' + elig.reason;
      if (skipKey !== this._lastSkippedKey) {
        this._lastSkippedKey = skipKey;
        this._logDecision('track_ineligible', {
          reason: elig.reason,
          service: status && status.service ? status.service : '',
          totlen: status && typeof status.totlen === 'number' ? status.totlen : 0
        });
      }
      return;
    }

    this._lastSkippedKey = '';
    var trackKey = buildTrackKey(status);

    if (!this._session || this._session.trackKey !== trackKey) {
      if (this._session) {
        this._finalizeDepartingSession(this._session, nowMs);
      }
      this._session = {
        trackKey: trackKey,
        title: trimStr(status.title),
        artist: trimStr(status.artist),
        album: trimStr(status.album),
        service: trimStr(status.service || status.serviceName),
        totlen: Number(status.totlen),
        thresholdSec: computeScrobbleThresholdSec(Number(status.totlen)),
        startedAtMs: nowMs,
        accumulatedSec: 0,
        lastTickMs: isPlaying ? nowMs : null,
        lastObservedSecs: reportedSecs,
        isPlaying: isPlaying,
        playingNowSent: false,
        scrobbled: false,
        scrobbling: false,
        metadata: null
      };
      this._logEvent('session_started', {
        trackKey: trackKey,
        totlen: this._session.totlen,
        thresholdSec: this._session.thresholdSec
      });
      if (isPlaying) {
        this._schedulePlayingNow(this._session);
      }
      return;
    }

    var session = this._session;
    var isRepeatRestart = Boolean(
      session.scrobbled &&
      session.lastObservedSecs >= Math.max(15, session.thresholdSec) &&
      reportedSecs <= 5 &&
      (session.lastObservedSecs - reportedSecs) >= 15
    );

    if (isRepeatRestart) {
      session.accumulatedSec = 0;
      session.scrobbled = false;
      session.scrobbling = false;
      session.playingNowSent = false;
      session.startedAtMs = nowMs;
      session.lastTickMs = isPlaying ? nowMs : null;
      session.lastObservedSecs = reportedSecs;
      session.isPlaying = isPlaying;
      this._clearPlayingNowTimer();
      this._logEvent('repeat_detected', { trackKey: session.trackKey });
      if (isPlaying) {
        this._schedulePlayingNow(session);
      }
      return;
    }

    this._advancePlayback(session, nowMs, isPlaying, reportedSecs);
    if (isPlaying && !session.playingNowSent && !this._playingNowTimer) {
      this._schedulePlayingNow(session);
    }
    this._maybeScrobble(session);
  };

  /**
   * Handles 200 ms BluOSController progress ticks to accumulate honest elapsed playing time.
   */
  ListenBrainzScrobbler.prototype.onProgressTick = function (secs, _totlen, status) {
    if (!this._session) {
      return;
    }
    var settings = this._safeGetSettings();
    if (!settings || (settings.demo && settings.demo.enabled) || !settings.apis ||
        settings.apis.enableListenBrainzScrobble !== true || !trimStr(settings.apis.listenbrainzToken)) {
      return;
    }
    var isPlaying = Boolean(status && (status.state === 'play' || status.state === 'stream'));
    this._advancePlayback(this._session, this._now(), isPlaying, secs);
    this._maybeScrobble(this._session);
  };

  /**
   * Attaches resolved MusicBrainz IDs & track numbers to the active track session when available.
   */
  ListenBrainzScrobbler.prototype.updateTrackMetadata = function (trackKey, metadata) {
    if (!this._session || !trackKey || this._session.trackKey !== trackKey || !metadata) {
      return;
    }
    this._session.metadata = metadata;
  };

  /**
   * Reacts to live changes in scrobble toggle, ListenBrainz token, or Demo Mode.
   */
  ListenBrainzScrobbler.prototype.onSettingsChanged = function (nextSettings, currentStatus) {
    var s = nextSettings || this._safeGetSettings();
    var token = this._getToken(s);
    if (token !== this._lastKnownToken) {
      this._lastKnownToken = token;
      this._retryAfterMs = 0;
      this._consecutiveErrors = 0;
    }
    var enabled = Boolean(
      s &&
      !(s.demo && s.demo.enabled) &&
      s.apis &&
      s.apis.enableListenBrainzScrobble === true &&
      token
    );
    if (!enabled) {
      this.reset('settings_disabled');
      return;
    }
    if (currentStatus) {
      this.onStatus(currentStatus);
    }
    this.flushQueue();
  };

  var Scrobbler = {
    QUEUE_STORAGE_KEY: QUEUE_STORAGE_KEY,
    ListenBrainzScrobbler: ListenBrainzScrobbler,
    isRadioStream: isRadioStream,
    isEligibleForScrobble: isEligibleForScrobble,
    computeScrobbleThresholdSec: computeScrobbleThresholdSec,
    buildListenPayload: buildListenPayload
  };

  root.BluOSTV.Scrobbler = Scrobbler;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Scrobbler;
  }
})(typeof window !== 'undefined' ? window : globalThis);
