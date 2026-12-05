/**
 * @fileoverview Per-track diagnostic ring buffer and secret-redacted debug reporter.
 *
 * Responsibilities:
 * - Captures bounded in-memory logs (events, decisions, HTTP API calls, errors)
 *   scoped strictly to the active track session (`startTrack` resets buffers).
 * - Redacts API keys, Authorization headers, and LG Dev Mode tokens before
 *   posting a diagnostic snapshot to `/api/debug-log` (`scripts/serve.js`).
 *
 * Dependencies: None.
 * Exports: `window.BluOSTV.DebugLogger` (singleton instance + constructors/helpers)
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  // Bounded ring-buffer capacities per track session to prevent unbounded TV memory growth.
  var MAX_EVENTS = 400;
  var MAX_DECISIONS = 250;
  var MAX_API_CALLS = 100;
  var MAX_ERRORS = 50;
  var MAX_TEXT_LEN = 16000;

  // ============================================================================
  // 1. Secret Redaction & Payload Sanitization
  // ============================================================================

  function truncateText(val, maxLen) {
    var limit = typeof maxLen === 'number' && maxLen > 0 ? maxLen : MAX_TEXT_LEN;
    if (val === null || val === undefined) {
      return val;
    }
    var str = typeof val === 'string' ? val : String(val);
    if (str.length <= limit) {
      return str;
    }
    return str.slice(0, limit) + '\n...[truncated ' + (str.length - limit) + ' chars]';
  }

  function sanitizeUrl(rawUrl) {
    var str = typeof rawUrl === 'string' ? rawUrl : '';
    if (!str) {
      return '';
    }
    var redacted = str.replace(
      /(https?:\/\/(?:www\.)?theaudiodb\.com\/api\/v1\/json\/)([^/?#]+)(\/)/i,
      '$1[REDACTED]$3'
    );
    redacted = redacted.replace(
      /([?&](?:key|api_key|apikey|sessionToken|token)=)([^&#]*)/gi,
      '$1[REDACTED]'
    );
    return redacted;
  }

  function sanitizeHeaders(headers) {
    var out = {};
    if (!headers || typeof headers !== 'object') {
      return out;
    }
    var keys = Object.keys(headers);
    for (var i = 0; i < keys.length; i += 1) {
      var k = keys[i];
      var lower = k.toLowerCase();
      if (
        lower === 'authorization' ||
        lower === 'x-goog-api-key' ||
        lower === 'x-api-key' ||
        lower === 'cookie' ||
        lower === 'set-cookie'
      ) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = String(headers[k]);
      }
    }
    return out;
  }

  function maskSecretValue(val) {
    if (typeof val !== 'string' || !val.trim()) {
      return '';
    }
    return '[REDACTED len=' + val.trim().length + ']';
  }

  function redactSettings(settings) {
    if (!settings || typeof settings !== 'object') {
      return null;
    }
    var copy;
    try {
      copy = JSON.parse(JSON.stringify(settings));
    } catch (_err) {
      return null;
    }
    if (copy.apis && typeof copy.apis === 'object') {
      if ('geminiApiKey' in copy.apis) {
        copy.apis.geminiApiKey = maskSecretValue(copy.apis.geminiApiKey);
      }
      if ('listenbrainzToken' in copy.apis) {
        copy.apis.listenbrainzToken = maskSecretValue(copy.apis.listenbrainzToken);
      }
      if ('theAudioDbApiKey' in copy.apis) {
        copy.apis.theAudioDbApiKey = maskSecretValue(copy.apis.theAudioDbApiKey);
      }
    }
    if (copy.webos && typeof copy.webos === 'object' && 'lgDevSessionToken' in copy.webos) {
      copy.webos.lgDevSessionToken = maskSecretValue(copy.webos.lgDevSessionToken);
    }
    return copy;
  }

  function inferProvider(url) {
    var u = String(url || '').toLowerCase();
    if (!u) return 'unknown';
    if (u.indexOf('lrclib.net') !== -1) return 'lrclib';
    if (u.indexOf('wikipedia.org') !== -1) return 'wikipedia';
    if (u.indexOf('generativelanguage.googleapis.com') !== -1) return 'gemini';
    if (u.indexOf('listenbrainz.org') !== -1) return 'listenbrainz';
    if (u.indexOf('itunes.apple.com') !== -1) return 'itunes';
    if (u.indexOf('theaudiodb.com') !== -1) return 'theaudiodb';
    if (u.indexOf('musicbrainz.org') !== -1) return 'musicbrainz';
    if (u.indexOf('coverartarchive.org') !== -1) return 'coverartarchive';
    if (u.indexOf('developer.lge.com') !== -1) return 'webos-renewal';
    return 'other';
  }

  function safeCloneData(value, maxTextLen) {
    if (value === null || value === undefined) {
      return value;
    }
    if (typeof value === 'string') {
      return truncateText(value, maxTextLen);
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    try {
      var json = JSON.stringify(value);
      if (json && json.length > (maxTextLen || MAX_TEXT_LEN)) {
        return {
          _truncated: true,
          preview: truncateText(json, maxTextLen || MAX_TEXT_LEN)
        };
      }
      return JSON.parse(json);
    } catch (_err) {
      return truncateText(String(value), maxTextLen);
    }
  }

  function pushBounded(list, item, maxItems) {
    list.push(item);
    if (list.length > maxItems) {
      list.shift();
    }
  }

  function createSession(trackKey, status, sessionSeq) {
    var now = Date.now();
    var st = status && typeof status === 'object' ? status : null;
    return {
      sessionId: String(sessionSeq) + '-' + String(now),
      startedAt: new Date(now).toISOString(),
      _startedAtMs: now,
      trackKey: trackKey || '',
      track: st ? {
        title: st.title || '',
        artist: st.artist || '',
        album: st.album || '',
        state: st.state || '',
        service: st.service || '',
        quality: st.quality || '',
        totlen: typeof st.totlen === 'number' ? st.totlen : 0,
        secs: typeof st.secs === 'number' ? st.secs : 0,
        image: st.image || '',
        canSeek: st.canSeek !== false
      } : null,
      events: [],
      decisions: [],
      apiCalls: [],
      errors: []
    };
  }

  // ============================================================================
  // 2. TrackDebugLogger Session Ring Buffer & Report Export
  // ============================================================================

  /**
   * Maintains bounded diagnostic logs for a single track session.
   * @constructor
   */
  function TrackDebugLogger() {
    this._seq = 1;
    this._session = createSession('', null, this._seq);
  }

  TrackDebugLogger.prototype._elapsedMs = function () {
    return Math.max(0, Date.now() - this._session._startedAtMs);
  };

  /** Resets per-track buffers whenever playback switches to a new trackKey. */
  TrackDebugLogger.prototype.startTrack = function (trackKey, status) {
    this._seq += 1;
    this._session = createSession(trackKey, status, this._seq);
    this.logEvent('track', 'session_started', {
      trackKey: trackKey || '',
      track: this._session.track
    });
    return this._session;
  };

  TrackDebugLogger.prototype.logEvent = function (category, event, data) {
    var now = Date.now();
    pushBounded(this._session.events, {
      tMs: Math.max(0, now - this._session._startedAtMs),
      at: new Date(now).toISOString(),
      category: String(category || 'app'),
      event: String(event || ''),
      data: data !== undefined ? safeCloneData(data, 4000) : null
    }, MAX_EVENTS);
  };

  TrackDebugLogger.prototype.logDecision = function (scope, decision, detail) {
    var now = Date.now();
    pushBounded(this._session.decisions, {
      tMs: Math.max(0, now - this._session._startedAtMs),
      at: new Date(now).toISOString(),
      scope: String(scope || 'app'),
      decision: String(decision || ''),
      detail: detail !== undefined ? safeCloneData(detail, 6000) : null
    }, MAX_DECISIONS);
  };

  TrackDebugLogger.prototype.logApiCall = function (entry) {
    var e = entry || {};
    var now = Date.now();
    var cleanUrl = sanitizeUrl(e.url || '');
    var respBody = e.responseBody;
    if (respBody === undefined && e.responseData !== undefined) {
      respBody = e.responseData;
    }
    pushBounded(this._session.apiCalls, {
      tMs: Math.max(0, now - this._session._startedAtMs),
      at: new Date(now).toISOString(),
      provider: e.provider || inferProvider(e.url),
      method: String(e.method || 'GET').toUpperCase(),
      url: cleanUrl,
      requestHeaders: sanitizeHeaders(e.requestHeaders),
      requestBody: e.requestBody ? truncateText(e.requestBody, 8000) : null,
      status: typeof e.status === 'number' ? e.status : 0,
      statusText: e.statusText ? String(e.statusText) : '',
      ok: Boolean(e.ok),
      aborted: Boolean(e.aborted),
      networkError: Boolean(e.networkError),
      durationMs: typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) ? e.durationMs : 0,
      responseUrl: e.responseUrl ? sanitizeUrl(e.responseUrl) : '',
      responseHeaders: sanitizeHeaders(e.responseHeaders),
      responseBody: safeCloneData(respBody, MAX_TEXT_LEN),
      error: e.error ? truncateText(e.error, 2000) : ''
    }, MAX_API_CALLS);
  };

  TrackDebugLogger.prototype.logError = function (source, err) {
    var now = Date.now();
    var msg = '';
    var stack = '';
    if (err && typeof err === 'object') {
      msg = err.message ? String(err.message) : String(err);
      stack = err.stack ? truncateText(err.stack, 4000) : '';
    } else {
      msg = String(err || 'Unknown error');
    }
    pushBounded(this._session.errors, {
      tMs: Math.max(0, now - this._session._startedAtMs),
      at: new Date(now).toISOString(),
      source: String(source || 'runtime'),
      message: truncateText(msg, 2000),
      stack: stack
    }, MAX_ERRORS);
  };

  TrackDebugLogger.prototype.getCurrentSession = function () {
    var s = this._session;
    return {
      sessionId: s.sessionId,
      startedAt: s.startedAt,
      trackKey: s.trackKey,
      track: s.track,
      events: s.events.slice(),
      decisions: s.decisions.slice(),
      apiCalls: s.apiCalls.slice(),
      errors: s.errors.slice()
    };
  };

  TrackDebugLogger.prototype.buildPayload = function (snapshot) {
    var snap = snapshot || {};
    var loc = (typeof window !== 'undefined' && window.location) ? window.location : null;
    var nav = typeof navigator !== 'undefined' ? navigator : null;
    var doc = typeof document !== 'undefined' ? document : null;
    var hasLgBody = Boolean(doc && doc.body && doc.body.classList && doc.body.classList.contains('is-lg-tv'));

    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      app: {
        origin: loc && loc.origin ? loc.origin : '',
        href: loc && loc.href ? loc.href : '',
        userAgent: nav && nav.userAgent ? nav.userAgent : '',
        isLgTv: hasLgBody,
        viewport: (typeof window !== 'undefined' && window.innerWidth && window.innerHeight)
          ? { width: window.innerWidth, height: window.innerHeight }
          : null
      },
      settings: redactSettings(snap.settings || null),
      currentState: safeCloneData(snap.currentState || null, 12000),
      trackSession: this.getCurrentSession()
    };
  };

  TrackDebugLogger.prototype.sendReport = function (endpointUrl, snapshot, fetchImpl) {
    var target = endpointUrl || '/api/debug-log';
    var fn = typeof fetchImpl === 'function'
      ? fetchImpl
      : (typeof root.fetch === 'function' ? root.fetch.bind(root) : (typeof fetch === 'function' ? fetch : null));

    if (!fn) {
      return Promise.resolve({
        ok: false,
        status: 0,
        error: 'Fetch API is unavailable'
      });
    }

    var payload = this.buildPayload(snapshot);
    var bodyStr = JSON.stringify(payload);

    return Promise.resolve()
      .then(function () {
        return fn(target, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: bodyStr
        });
      })
      .then(function (res) {
        if (!res) {
          return { ok: false, status: 0, error: 'Empty response from debug log server' };
        }
        return Promise.resolve(typeof res.text === 'function' ? res.text() : '')
          .then(function (txt) {
            var parsed = null;
            if (txt) {
              try {
                parsed = JSON.parse(txt);
              } catch (_err) {
                parsed = null;
              }
            }
            if (res.ok) {
              return {
                ok: true,
                status: res.status || 200,
                file: parsed && parsed.file ? parsed.file : '',
                latestFile: parsed && parsed.latestFile ? parsed.latestFile : ''
              };
            }
            return {
              ok: false,
              status: res.status || 500,
              error: (parsed && parsed.error) || txt || ('HTTP ' + (res.status || 500))
            };
          });
      })
      .catch(function (err) {
        return {
          ok: false,
          status: 0,
          error: err && err.message ? String(err.message) : String(err)
        };
      });
  };

  var defaultLogger = new TrackDebugLogger();
  defaultLogger.TrackDebugLogger = TrackDebugLogger;
  defaultLogger.sanitizeUrl = sanitizeUrl;
  defaultLogger.sanitizeHeaders = sanitizeHeaders;
  defaultLogger.redactSettings = redactSettings;
  defaultLogger.inferProvider = inferProvider;

  root.BluOSTV.DebugLogger = defaultLogger;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = defaultLogger;
  }
})(typeof window !== 'undefined' ? window : globalThis);
