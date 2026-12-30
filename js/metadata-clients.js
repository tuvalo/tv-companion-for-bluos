/**
 * @fileoverview Core `MetadataEngine` class and external API transport/rate-limit clients.
 *
 * Responsibilities:
 * - Defines `MetadataEngine` constructor, settings/cache wrappers, and `DebugLogger` hooks.
 * - Implements `_fetchJson` with AbortController timeouts, Node/browser header
 *   normalization, and `buildApiKeyDebugReport` diagnostics for Settings key validation.
 * - Implements the serialized `1100 ms` MusicBrainz rate-limit queue with `Retry-After`
 *   support (`_fetchMusicBrainzJson`, `_findMusicBrainzReleaseGroup`).
 * - Implements deduplicated Wikipedia REST summary, MediaWiki search fallback, and
 *   batched wikitext revision fetchers (`_fetchWikipediaSummary`, `_searchWikipediaSummary`,
 *   `_fetchWikipediaWikitext`), plus `_callGemini` (with 429 & 503 fallback chain
 *   `gemini-helium` -> `gemini-3.8-flash` -> `gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite`,
 *   `tier: 'structured'` routing to `gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite`,
 *   per-model 429 cooldowns, and `thinkingLevel: 'LOW'` on all Gemini requests)
 *   and `_getMockSection` (Demo Mode).
 *
 * Dependencies: `BluOSTV._MetadataUtils` (`js/metadata-utils.js`).
 * Exports: `window.BluOSTV._MetadataClients` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  var U = root.BluOSTV._MetadataUtils || (typeof require === 'function' ? require('./metadata-utils.js') : null);

  var DEFAULT_TIMEOUT_MS = U.DEFAULT_TIMEOUT_MS;
  var DEFAULT_GEMINI_TIMEOUT_MS = U.DEFAULT_GEMINI_TIMEOUT_MS;
  var DEFAULT_GEMINI_MODEL = U.DEFAULT_GEMINI_MODEL;
  var getGemini503FallbackChain = U.getGemini503FallbackChain;
  var getGeminiThinkingConfig = U.getGeminiThinkingConfig;
  var resolveGeminiModelForTier = U.resolveGeminiModelForTier;
  var isRichGeminiModel = U.isRichGeminiModel;
  var DEFAULT_GEMINI_SETTLE_DELAY_MS = 1800;
  var DEFAULT_RADIO_GEMINI_SETTLE_DELAY_MS = 9000;
  var DEFAULT_GEMINI_RPM_COOLDOWN_MS = 25000;
  var DEFAULT_GEMINI_RPD_COOLDOWN_MS = 15 * 60 * 1000;

  var trimStr = U.trimStr;
  var normalizeMultiline = U.normalizeMultiline;
  var normalizeKeyPart = U.normalizeKeyPart;
  var escapeLucenePhrase = U.escapeLucenePhrase;
  var extractApiSettings = U.extractApiSettings;
  var extractEnabledViews = U.extractEnabledViews;
  var extractGeminiText = U.extractGeminiText;
  var stripEditionSuffix = U.stripEditionSuffix;
  var buildSearchTitleVariants = U.buildSearchTitleVariants;
  var buildWikipediaSummaryUrl = U.buildWikipediaSummaryUrl;
  var containsHebrewScript = U.containsHebrewScript;
  var isPlaceholderArtist = U.isPlaceholderArtist;
  var isPlaceholderTitle = U.isPlaceholderTitle;
  var normalizeTrackComparisonTitle = U.normalizeTrackComparisonTitle;
  var isDiscographyWikipediaTitle = U.isDiscographyWikipediaTitle;
  var isValidArtistWikipediaSummary = U.isValidArtistWikipediaSummary;
  var doesWikipediaSummaryMatchArtist = U.doesWikipediaSummaryMatchArtist;
  var isValidTrackWikipediaSummary = U.isValidTrackWikipediaSummary;
  var isValidAlbumWikipediaSummary = U.isValidAlbumWikipediaSummary;
  var buildAvailableViews = U.buildAvailableViews;

  // ============================================================================
  // 1. MetadataEngine Constructor, Logging & Cache Accessors
  // ============================================================================

  /**
   * Orchestrates external music metadata, lyrics, Wikipedia, ListenBrainz, iTunes, and Gemini AI lookups
   * with AbortController timeouts, TTL caching, and Demo Mode mock support.
   *
   * @constructor
   * @param {Object} [options]
   */
  function MetadataEngine(options) {
    var opts = options || {};
    this.cache = opts.cache || null;
    this.getSettings = typeof opts.getSettings === 'function' ? opts.getSettings : function () { return {}; };
    this.fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : null;
    var hasCustomTimeout = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0;
    this.timeoutMs = hasCustomTimeout ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.geminiTimeoutMs = (typeof opts.geminiTimeoutMs === 'number' && Number.isFinite(opts.geminiTimeoutMs) && opts.geminiTimeoutMs > 0)
      ? opts.geminiTimeoutMs
      : (hasCustomTimeout ? this.timeoutMs : DEFAULT_GEMINI_TIMEOUT_MS);
    this.mockMetadataProvider = typeof opts.mockMetadataProvider === 'function' ? opts.mockMetadataProvider : null;
    this.logger = opts.logger || (root.BluOSTV && root.BluOSTV.DebugLogger) || null;
    // Live MusicBrainz requests must stay <= 1 req/s; injected test fetchFn defaults to 0 ms.
    this.musicBrainzMinIntervalMs = (typeof opts.musicBrainzMinIntervalMs === 'number' && Number.isFinite(opts.musicBrainzMinIntervalMs) && opts.musicBrainzMinIntervalMs >= 0)
      ? opts.musicBrainzMinIntervalMs
      : (this.fetchFn ? 0 : 1100);
    // Live track transitions wait briefly before sending Gemini requests so rapid skips abort cleanly;
    // injected test fetchFn defaults to 0 ms unless explicitly overridden.
    this.geminiSettleDelayMs = (typeof opts.geminiSettleDelayMs === 'number' && Number.isFinite(opts.geminiSettleDelayMs) && opts.geminiSettleDelayMs >= 0)
      ? opts.geminiSettleDelayMs
      : (this.fetchFn ? 0 : DEFAULT_GEMINI_SETTLE_DELAY_MS);
    this.radioGeminiSettleDelayMs = (typeof opts.radioGeminiSettleDelayMs === 'number' && Number.isFinite(opts.radioGeminiSettleDelayMs) && opts.radioGeminiSettleDelayMs >= 0)
      ? opts.radioGeminiSettleDelayMs
      : (this.fetchFn ? 0 : DEFAULT_RADIO_GEMINI_SETTLE_DELAY_MS);
    this.geminiRpmCooldownMs = (typeof opts.geminiRpmCooldownMs === 'number' && Number.isFinite(opts.geminiRpmCooldownMs) && opts.geminiRpmCooldownMs >= 0)
      ? opts.geminiRpmCooldownMs
      : DEFAULT_GEMINI_RPM_COOLDOWN_MS;
    this.geminiRpdCooldownMs = (typeof opts.geminiRpdCooldownMs === 'number' && Number.isFinite(opts.geminiRpdCooldownMs) && opts.geminiRpdCooldownMs >= 0)
      ? opts.geminiRpdCooldownMs
      : DEFAULT_GEMINI_RPD_COOLDOWN_MS;
    this.nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : function () { return Date.now(); };
    this._geminiCooldownsByModel = Object.create(null);
    this._signalSettleUntil = typeof WeakMap === 'function' ? new WeakMap() : null;
    this._defaultGeminiSettleUntil = 0;
    this._mbQueuePromise = Promise.resolve();
    this._mbNextAllowedAt = 0;
    this._mbReleaseGroupInflight = Object.create(null);
    this._mbReleaseGroupResolved = Object.create(null);
    this._mbDiscoveredReleaseGroups = Object.create(null);
    this._wikiSummaryInflight = Object.create(null);
    this._wikiSearchInflight = Object.create(null);
    this._wikiWikitextInflight = Object.create(null);
    this._albumWikiPageCache = Object.create(null);
  }

  MetadataEngine.prototype._getLogger = function () {
    return this.logger || (root.BluOSTV && root.BluOSTV.DebugLogger) || null;
  };

  MetadataEngine.prototype._logDecision = function (scope, decision, detail) {
    var logger = this._getLogger();
    if (logger && typeof logger.logDecision === 'function') {
      try {
        logger.logDecision(scope, decision, detail);
      } catch (_err) {
        // Ignore logging errors
      }
    }
  };

  MetadataEngine.prototype._logApiCall = function (entry) {
    var logger = this._getLogger();
    if (logger && typeof logger.logApiCall === 'function') {
      try {
        logger.logApiCall(entry);
      } catch (_err) {
        // Ignore logging errors
      }
    }
  };

  MetadataEngine.buildAvailableViews = buildAvailableViews;

  MetadataEngine.prototype.buildAvailableViews = function (metadata, enabledViewsOpt) {
    var enabled = enabledViewsOpt || extractEnabledViews(this._safeGetSettings());
    return buildAvailableViews(metadata, enabled);
  };

  MetadataEngine.prototype._safeGetSettings = function () {
    try {
      return this.getSettings() || {};
    } catch (_err) {
      return {};
    }
  };

  MetadataEngine.prototype._resolveFetch = function () {
    if (this.fetchFn) {
      return this.fetchFn;
    }
    if (typeof root.fetch === 'function') {
      return root.fetch.bind(root);
    }
    if (typeof fetch === 'function') {
      return fetch;
    }
    return null;
  };

  MetadataEngine.prototype._cacheGet = function (key) {
    if (!this.cache || typeof this.cache.get !== 'function') {
      return Promise.resolve(null);
    }
    try {
      return Promise.resolve(this.cache.get(key)).catch(function () {
        return null;
      });
    } catch (_err) {
      return Promise.resolve(null);
    }
  };

  MetadataEngine.prototype._cacheSet = function (key, value, ttlDays) {
    if (!this.cache || typeof this.cache.set !== 'function') {
      return Promise.resolve(null);
    }
    try {
      return Promise.resolve(this.cache.set(key, value, ttlDays)).catch(function () {
        return null;
      });
    } catch (_err) {
      return Promise.resolve(null);
    }
  };

  // ============================================================================
  // 2. HTTP JSON Transport & API Key Verification Diagnostics
  // ============================================================================

  function extractHeadersMap(h) {
    var out = {};
    if (!h) {
      return out;
    }
    if (typeof h.forEach === 'function') {
      h.forEach(function (val, key) {
        out[key] = val;
      });
    } else if (typeof h.get === 'function') {
      var common = [
        'content-type',
        'www-authenticate',
        'date',
        'server',
        'alt-svc',
        'x-guploader-uploadid',
        'access-control-allow-origin'
      ];
      for (var i = 0; i < common.length; i += 1) {
        var v = h.get(common[i]);
        if (v !== null && v !== undefined) {
          out[common[i]] = v;
        }
      }
    }
    return out;
  }

  function readResponseBody(response) {
    if (response && typeof response.text === 'function') {
      return Promise.resolve(response.text())
        .then(function (rawText) {
          var parsed = null;
          var text = typeof rawText === 'string' ? rawText : '';
          if (text) {
            try {
              parsed = JSON.parse(text);
            } catch (_err) {
              parsed = null;
            }
          }
          return { text: text, data: parsed };
        })
        .catch(function (err) {
          return { text: '', data: null, readError: err && err.message ? err.message : String(err) };
        });
    }
    if (response && typeof response.json === 'function') {
      return Promise.resolve(response.json())
        .then(function (jsonData) {
          var txt = '';
          try {
            txt = (jsonData !== null && jsonData !== undefined) ? JSON.stringify(jsonData, null, 2) : '';
          } catch (_err) {
            txt = '';
          }
          return { text: txt, data: jsonData };
        })
        .catch(function () {
          return { text: '', data: null };
        });
    }
    return Promise.resolve({ text: '', data: null });
  }

  function formatHeadersLines(headersObj) {
    var obj = headersObj && typeof headersObj === 'object' ? headersObj : {};
    var keys = Object.keys(obj);
    if (keys.length === 0) {
      return ['  (none)'];
    }
    return keys.map(function (k) {
      var val = String(obj[k]);
      var lower = k.toLowerCase();
      if (lower === 'authorization' || lower === 'x-goog-api-key' || lower === 'x-api-key' || lower === 'cookie') {
        val = '[REDACTED]';
      }
      return '  ' + k + ': ' + val;
    });
  }

  function buildApiKeyDebugReport(provider, key, attempts) {
    var list = Array.isArray(attempts) ? attempts.filter(Boolean) : [];
    var nonAsciiCount = 0;
    var whitespaceCount = 0;
    for (var i = 0; i < key.length; i += 1) {
      var code = key.charCodeAt(i);
      if (code < 32 || code > 126) nonAsciiCount += 1;
      if (/\s/.test(key.charAt(i))) whitespaceCount += 1;
    }

    var lines = [
      '[' + String(provider || 'api').toUpperCase() + ' API Key Verification Error]',
      'Key Diagnostics: length=' + key.length +
        ', prefix="' + key.slice(0, 6) + '"' +
        ', whitespace=' + whitespaceCount +
        ', nonAscii=' + nonAsciiCount
    ];

    for (var a = 0; a < list.length; a += 1) {
      var res = list[a];
      var req = (res && res.request) || {};
      var ctx = req.context || {};
      var suffix = list.length > 1 ? (' #' + (a + 1)) : '';

      lines.push('');
      lines.push('--- HTTP Request Sent' + suffix + ' ---');
      lines.push(String(req.method || 'GET') + ' ' + String(req.url || '(unknown)'));
      lines.push('Explicit fetch() Headers:');
      Array.prototype.push.apply(lines, formatHeadersLines(req.headers));
      if (ctx.origin || ctx.pageUrl || ctx.userAgent) {
        lines.push('Browser Context Headers (managed by browser):');
        if (ctx.origin) lines.push('  Origin: ' + ctx.origin);
        if (ctx.pageUrl) lines.push('  Referer / Page: ' + ctx.pageUrl);
        if (ctx.userAgent) lines.push('  User-Agent: ' + ctx.userAgent);
      }
      if (req.body) {
        lines.push('Request Body:');
        lines.push('  ' + req.body);
      }

      lines.push('');
      lines.push('--- HTTP Response Received' + suffix + ' ---');
      lines.push('Status: ' + String(res.status || 0) + (res.statusText ? (' ' + res.statusText) : ''));
      if (res.responseUrl) {
        lines.push('Response URL: ' + res.responseUrl);
      }
      lines.push('Response Headers (CORS-exposed):');
      Array.prototype.push.apply(lines, formatHeadersLines(res.responseHeaders));
      lines.push('Response Body / Error:');
      var bodyText = res.errorBody || (res.error && res.error.message ? res.error.message : '');
      if (!bodyText && res.data) {
        try {
          bodyText = JSON.stringify(res.data, null, 2);
        } catch (_e) {
          bodyText = '';
        }
      }
      lines.push(bodyText ? ('  ' + String(bodyText).replace(/\n/g, '\n  ')) : '  (empty body or blocked before response body)');
    }

    return lines.join('\n');
  }

  /**
   * Fetches JSON with AbortController timeout, external signal propagation,
   * Node User-Agent injection, and DebugLogger HTTP call recording.
   */
  MetadataEngine.prototype._fetchJson = function (url, fetchOptions) {
    var self = this;
    var startedAtMs = Date.now();
    var fetchImpl = this._resolveFetch();
    if (!fetchImpl) {
      this._logApiCall({
        method: (fetchOptions && fetchOptions.method) || 'GET',
        url: url,
        status: 0,
        ok: false,
        networkError: true,
        durationMs: 0,
        error: 'Fetch API is unavailable'
      });
      return Promise.resolve({
        ok: false,
        status: 0,
        data: null,
        networkError: true,
        error: new Error('Fetch API is unavailable')
      });
    }

    var opts = Object.assign({}, fetchOptions || {});
    var externalSignal = opts.signal || null;
    if (externalSignal && externalSignal.aborted) {
      this._logApiCall({
        method: opts.method || 'GET',
        url: url,
        status: 0,
        ok: false,
        aborted: true,
        networkError: true,
        durationMs: 0
      });
      return Promise.resolve({
        ok: false,
        status: 0,
        data: null,
        networkError: true,
        aborted: true
      });
    }

    var headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    if (typeof window === 'undefined' && !headers['User-Agent']) {
      headers['User-Agent'] = 'TVCompanionForBluOS/1.0 (https://github.com/tuvalo/tv-companion-for-bluos)';
    }
    opts.headers = headers;

    var requestInfo = {
      method: opts.method ? String(opts.method).toUpperCase() : 'GET',
      url: url,
      headers: Object.assign({}, headers),
      body: typeof opts.body === 'string' ? opts.body : null,
      context: {
        origin: (typeof window !== 'undefined' && window.location && window.location.origin) ? window.location.origin : '',
        pageUrl: (typeof window !== 'undefined' && window.location && window.location.href) ? window.location.href : '',
        userAgent: (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : ''
      }
    };

    var effectiveTimeoutMs = (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0)
      ? opts.timeoutMs
      : this.timeoutMs;
    var hasAbortController = typeof AbortController !== 'undefined';
    var controller = hasAbortController ? new AbortController() : null;
    var onExternalAbort = null;
    var timerId = null;
    var timedOut = false;

    if (controller) {
      opts.signal = controller.signal;
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort();
        } else if (typeof externalSignal.addEventListener === 'function') {
          onExternalAbort = function () {
            controller.abort();
          };
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      timerId = setTimeout(function () {
        timedOut = true;
        controller.abort();
      }, effectiveTimeoutMs);
    }

    var cleanup = function () {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (externalSignal && onExternalAbort && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    };

    var requestPromise = Promise.resolve().then(function () {
      return fetchImpl(url, opts);
    });

    if (!controller) {
      requestPromise = Promise.race([
        requestPromise,
        new Promise(function (_, reject) {
          timerId = setTimeout(function () {
            timedOut = true;
            reject(new Error('Request timed out after ' + effectiveTimeoutMs + ' ms'));
          }, effectiveTimeoutMs);
        })
      ]);
    }

    return requestPromise
      .then(function (response) {
        if (!response) {
          return {
            ok: false,
            status: 0,
            statusText: '',
            data: null,
            errorBody: 'Empty response object',
            responseHeaders: {},
            request: requestInfo,
            networkError: true
          };
        }
        var status = typeof response.status === 'number'
          ? response.status
          : (response.ok ? 200 : 500);
        var statusText = typeof response.statusText === 'string' ? response.statusText : '';
        var responseUrl = typeof response.url === 'string' ? response.url : '';
        var respHeaders = extractHeadersMap(response.headers);
        var isOk = typeof response.ok === 'boolean'
          ? response.ok
          : (status >= 200 && status < 300);

        if (!isOk) {
          return readResponseBody(response).then(function (bodyInfo) {
            return {
              ok: false,
              status: status,
              statusText: statusText,
              responseUrl: responseUrl,
              data: bodyInfo.data,
              errorBody: bodyInfo.text,
              responseHeaders: respHeaders,
              request: requestInfo,
              networkError: status === 0 || status === 429 || status >= 500
            };
          });
        }

        if (typeof response.json !== 'function' && typeof response.text !== 'function') {
          return {
            ok: true,
            status: status,
            statusText: statusText,
            responseUrl: responseUrl,
            data: null,
            responseHeaders: respHeaders,
            request: requestInfo,
            networkError: false
          };
        }

        if (typeof response.text === 'function') {
          return Promise.resolve(response.text())
            .then(function (rawText) {
              var parsed = null;
              var text = typeof rawText === 'string' ? rawText : '';
              if (text !== '') {
                parsed = JSON.parse(text);
              }
              return {
                ok: true,
                status: status,
                statusText: statusText,
                responseUrl: responseUrl,
                data: parsed,
                errorBody: text,
                responseHeaders: respHeaders,
                request: requestInfo,
                networkError: false
              };
            })
            .catch(function (parseErr) {
              return {
                ok: false,
                status: status,
                statusText: statusText,
                responseUrl: responseUrl,
                data: null,
                errorBody: parseErr && parseErr.message ? parseErr.message : String(parseErr),
                responseHeaders: respHeaders,
                request: requestInfo,
                networkError: true,
                error: parseErr
              };
            });
        }

        return Promise.resolve(response.json())
          .then(function (data) {
            return {
              ok: true,
              status: status,
              statusText: statusText,
              responseUrl: responseUrl,
              data: data,
              responseHeaders: respHeaders,
              request: requestInfo,
              networkError: false
            };
          })
          .catch(function (parseErr) {
            return {
              ok: false,
              status: status,
              statusText: statusText,
              responseUrl: responseUrl,
              data: null,
              errorBody: parseErr && parseErr.message ? parseErr.message : String(parseErr),
              responseHeaders: respHeaders,
              request: requestInfo,
              networkError: true,
              error: parseErr
            };
          });
      })
      .catch(function (err) {
        var errMsg = timedOut
          ? ('Request timed out after ' + effectiveTimeoutMs + ' ms')
          : (err && err.message ? String(err.message) : String(err));
        return {
          ok: false,
          status: 0,
          statusText: '',
          data: null,
          errorBody: errMsg,
          responseHeaders: {},
          request: requestInfo,
          networkError: true,
          timedOut: Boolean(timedOut),
          error: timedOut ? new Error(errMsg) : err
        };
      })
      .then(function (result) {
        cleanup();
        self._logApiCall({
          method: requestInfo.method,
          url: requestInfo.url,
          requestHeaders: requestInfo.headers,
          requestBody: requestInfo.body,
          status: result && typeof result.status === 'number' ? result.status : 0,
          statusText: result && result.statusText ? result.statusText : '',
          ok: Boolean(result && result.ok),
          aborted: Boolean(result && result.aborted) || Boolean(result && result.error && result.error.name === 'AbortError'),
          networkError: Boolean(result && result.networkError),
          durationMs: Date.now() - startedAtMs,
          responseUrl: result && result.responseUrl ? result.responseUrl : '',
          responseHeaders: (result && result.responseHeaders) || {},
          responseData: result && result.data !== null && result.data !== undefined ? result.data : (result && result.errorBody) || null,
          error: result && result.error ? (result.error.message || String(result.error)) : (result && !result.ok && result.errorBody ? result.errorBody : '')
        });
        return result;
      });
  };

  // ============================================================================
  // 3. MusicBrainz Rate-Limited Queue, Wikipedia & Gemini Clients
  // ============================================================================

  function delayMs(ms) {
    if (!ms || ms <= 0) {
      return Promise.resolve();
    }
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  MetadataEngine.prototype._rememberDiscoveredReleaseGroup = function (artist, album, title, rgId) {
    var cleanRgId = trimStr(rgId);
    if (!cleanRgId) {
      return;
    }
    var artistPart = normalizeKeyPart(artist);
    if (!artistPart) {
      return;
    }
    if (trimStr(album)) {
      this._mbDiscoveredReleaseGroups[artistPart + '::album::' + normalizeKeyPart(album)] = cleanRgId;
    }
    if (trimStr(title)) {
      this._mbDiscoveredReleaseGroups[artistPart + '::track::' + normalizeKeyPart(title)] = cleanRgId;
    }
  };

  MetadataEngine.prototype._lookupDiscoveredReleaseGroup = function (artist, album, title) {
    var artistPart = normalizeKeyPart(artist);
    if (!artistPart) {
      return '';
    }
    if (trimStr(album)) {
      var byAlbum = this._mbDiscoveredReleaseGroups[artistPart + '::album::' + normalizeKeyPart(album)];
      if (byAlbum) {
        return byAlbum;
      }
    }
    if (trimStr(title)) {
      var byTrack = this._mbDiscoveredReleaseGroups[artistPart + '::track::' + normalizeKeyPart(title)];
      if (byTrack) {
        return byTrack;
      }
    }
    return '';
  };

  MetadataEngine.prototype._fetchMusicBrainzJson = function (url, fetchOptions) {
    var self = this;
    var opts = fetchOptions || {};
    var signal = opts.signal || null;
    var MAX_RATE_LIMIT_RETRIES = 2;

    function computeRetryDelayMs(res, retryAttempt) {
      var baseMs = self.musicBrainzMinIntervalMs > 0
        ? self.musicBrainzMinIntervalMs
        : (self.fetchFn ? 10 : 1100);
      var hdrs = res && res.responseHeaders ? res.responseHeaders : null;
      var retryAfterRaw = hdrs && (hdrs['retry-after'] || hdrs['Retry-After']);
      var retryAfterSec = retryAfterRaw ? Number(String(retryAfterRaw).trim()) : NaN;
      if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
        // Honor Retry-After cleanly in real runtime while respecting fast injected test intervals
        var capMs = self.musicBrainzMinIntervalMs > 0 && self.musicBrainzMinIntervalMs < 100
          ? Math.max(20, self.musicBrainzMinIntervalMs * 4)
          : 6000;
        return Math.min(capMs, Math.round(retryAfterSec * 1000));
      }
      var multiplier = retryAttempt === 1 ? 1.5 : 2.5;
      return Math.round(baseMs * multiplier);
    }

    function attemptFetch(retryAttempt) {
      if (signal && signal.aborted) {
        return Promise.resolve({ ok: false, status: 0, data: null, networkError: true, aborted: true });
      }
      self._mbNextAllowedAt = Date.now() + self.musicBrainzMinIntervalMs;
      return self._fetchJson(url, opts).then(function (res) {
        var isRateLimited = Boolean(res && (res.status === 503 || res.status === 429));
        if (isRateLimited && retryAttempt < MAX_RATE_LIMIT_RETRIES && !(signal && signal.aborted)) {
          var nextAttempt = retryAttempt + 1;
          var retryWait = computeRetryDelayMs(res, nextAttempt);
          return delayMs(retryWait).then(function () {
            return attemptFetch(nextAttempt);
          });
        }
        return res;
      });
    }

    var run = this._mbQueuePromise.then(function () {
      if (signal && signal.aborted) {
        return { ok: false, status: 0, data: null, networkError: true, aborted: true };
      }
      var waitMs = Math.max(0, self._mbNextAllowedAt - Date.now());
      return delayMs(waitMs).then(function () {
        return attemptFetch(0);
      });
    });

    this._mbQueuePromise = run.catch(function () {
      return null;
    });
    return run;
  };

  MetadataEngine.prototype._findMusicBrainzReleaseGroup = function (artist, targetTitle, signal) {
    var self = this;
    var cleanTitle = trimStr(targetTitle);
    var cleanArtist = trimStr(artist);
    if (!cleanTitle) {
      return Promise.resolve({ ok: false, status: 0, chosen: null, groups: [] });
    }

    var inflightKey = normalizeKeyPart(cleanArtist) + '::' + normalizeKeyPart(cleanTitle);
    if (this._mbReleaseGroupResolved[inflightKey]) {
      return Promise.resolve(this._mbReleaseGroupResolved[inflightKey]);
    }
    if (this._mbReleaseGroupInflight[inflightKey]) {
      return this._mbReleaseGroupInflight[inflightKey];
    }

    var titleVariants = buildSearchTitleVariants(cleanTitle);

    function queryVariant(index) {
      var qTitle = titleVariants[index];
      var queryParts = ['releasegroup:"' + escapeLucenePhrase(qTitle) + '"'];
      if (cleanArtist && !isPlaceholderArtist(cleanArtist)) {
        queryParts.push('artist:"' + escapeLucenePhrase(cleanArtist) + '"');
      }
      var mbUrl = 'https://musicbrainz.org/ws/2/release-group/?query=' +
        encodeURIComponent(queryParts.join(' AND ')) +
        '&fmt=json&limit=3';

      return self._fetchMusicBrainzJson(mbUrl, { signal: signal }).then(function (res) {
        var groups = (res && res.ok && res.data && Array.isArray(res.data['release-groups']))
          ? res.data['release-groups']
          : [];
        if (groups.length === 0) {
          if (res && res.ok && index + 1 < titleVariants.length) {
            return queryVariant(index + 1);
          }
          return {
            ok: Boolean(res && res.ok),
            status: res ? (res.status || 0) : 0,
            chosen: null,
            groups: []
          };
        }
        var chosen = groups[0];
        for (var i = 0; i < groups.length; i += 1) {
          if (groups[i] && groups[i]['primary-type'] === 'Album' && groups[i].id) {
            chosen = groups[i];
            break;
          }
        }
        var result = {
          ok: true,
          status: res.status || 200,
          chosen: (chosen && chosen.id) ? chosen : null,
          groups: groups
        };
        if (result.chosen) {
          self._mbReleaseGroupResolved[inflightKey] = result;
        }
        return result;
      });
    }

    var promise = queryVariant(0)
      .then(
        function (out) {
          delete self._mbReleaseGroupInflight[inflightKey];
          return out;
        },
        function (err) {
          delete self._mbReleaseGroupInflight[inflightKey];
          throw err;
        }
      );

    this._mbReleaseGroupInflight[inflightKey] = promise;
    return promise;
  };

  MetadataEngine.prototype._fetchWikipediaSummary = function (candidateTitles, signal, defaultLang, validatorFn) {
    var self = this;
    var entries = [];
    var seen = Object.create(null);
    for (var i = 0; i < candidateTitles.length; i += 1) {
      var raw = candidateTitles[i];
      var candidateTitle = raw && typeof raw === 'object' ? trimStr(raw.title) : trimStr(raw);
      var lang = raw && typeof raw === 'object' && raw.lang ? trimStr(raw.lang) : (defaultLang || 'en');
      if (!candidateTitle) {
        continue;
      }
      var dedupeKey = lang + '::' + candidateTitle;
      if (!seen[dedupeKey]) {
        seen[dedupeKey] = true;
        entries.push({ title: candidateTitle, lang: lang });
      }
    }

    var index = 0;
    function fetchSummaryUrl(url) {
      if (signal && signal.aborted) {
        return self._fetchJson(url, { signal: signal });
      }
      if (self._wikiSummaryInflight[url]) {
        return self._wikiSummaryInflight[url];
      }
      var p = self._fetchJson(url, { signal: signal }).then(
        function (res) {
          delete self._wikiSummaryInflight[url];
          return res;
        },
        function (err) {
          delete self._wikiSummaryInflight[url];
          throw err;
        }
      );
      self._wikiSummaryInflight[url] = p;
      return p;
    }

    function tryNext() {
      if (index >= entries.length) {
        return Promise.resolve(null);
      }
      var entry = entries[index];
      index += 1;
      var wikiUrl = buildWikipediaSummaryUrl(entry.title, entry.lang);
      return fetchSummaryUrl(wikiUrl).then(function (res) {
        if (!res.ok || !res.data) {
          return tryNext();
        }
        var data = res.data;
        if (data.type === 'disambiguation') {
          return tryNext();
        }
        var extract = normalizeMultiline(data.extract);
        if (!extract) {
          return tryNext();
        }
        var thumbUrl = trimStr(
          (data.originalimage && data.originalimage.source) ||
          (data.thumbnail && data.thumbnail.source) ||
          ''
        );
        var pageUrl = trimStr(
          data.content_urls &&
          data.content_urls.desktop &&
          data.content_urls.desktop.page
        );
        var summaryObj = {
          title: trimStr(data.title) || entry.title,
          description: trimStr(data.description),
          extract: extract,
          thumbUrl: thumbUrl,
          wikiUrl: pageUrl,
          lang: entry.lang
        };
        if (typeof validatorFn === 'function' && !validatorFn(summaryObj)) {
          return tryNext();
        }
        return summaryObj;
      });
    }

    return tryNext();
  };

  function sanitizeWikiSearchTerm(value) {
    return trimStr(value).replace(/"+/g, '');
  }

  /**
   * Resolves a Wikipedia REST summary via MediaWiki case/diacritic-insensitive search
   * when direct /page/summary/ lookups 404 or fail domain validation.
   */
  MetadataEngine.prototype._searchWikipediaSummary = function (options) {
    var self = this;
    var opts = options || {};
    var query = trimStr(opts.query);
    var lang = trimStr(opts.lang) || 'en';
    var signal = opts.signal || null;
    if (!query || (signal && signal.aborted)) {
      return Promise.resolve(null);
    }

    var host = lang === 'he' ? 'he.wikipedia.org' : 'en.wikipedia.org';
    var url = 'https://' + host + '/w/api.php?action=query&list=search&srsearch=' +
      encodeURIComponent(query) + '&srlimit=5&format=json&origin=*';

    var excluded = Object.create(null);
    var excludeList = Array.isArray(opts.excludeTitles) ? opts.excludeTitles : [];
    for (var e = 0; e < excludeList.length; e += 1) {
      var exNorm = trimStr(excludeList[e]).replace(/_/g, ' ').toLowerCase();
      if (exNorm) {
        excluded[exNorm] = true;
      }
    }

    function runSearch() {
      if (!signal || !signal.aborted) {
        if (self._wikiSearchInflight[url]) {
          return self._wikiSearchInflight[url];
        }
      }
      var p = self._fetchJson(url, { signal: signal }).then(
        function (res) {
          delete self._wikiSearchInflight[url];
          return res;
        },
        function (err) {
          delete self._wikiSearchInflight[url];
          throw err;
        }
      );
      self._wikiSearchInflight[url] = p;
      return p;
    }

    return runSearch().then(function (res) {
      var hits = (res && res.ok && res.data && res.data.query && Array.isArray(res.data.query.search))
        ? res.data.query.search
        : [];
      if (hits.length === 0) {
        return null;
      }
      var candidates = [];
      for (var i = 0; i < hits.length; i += 1) {
        var hitTitle = trimStr(hits[i] && hits[i].title);
        if (!hitTitle || isDiscographyWikipediaTitle(hitTitle)) {
          continue;
        }
        var hitKey = hitTitle.replace(/_/g, ' ').toLowerCase();
        if (excluded[hitKey]) {
          continue;
        }
        var score = typeof opts.scoreTitleFn === 'function' ? opts.scoreTitleFn(hitTitle, i) : (hits.length - i);
        candidates.push({ title: hitTitle, lang: lang, score: score, order: i });
      }
      if (candidates.length === 0) {
        return null;
      }
      if (typeof opts.scoreTitleFn === 'function') {
        candidates.sort(function (a, b) {
          return b.score !== a.score ? (b.score - a.score) : (a.order - b.order);
        });
      }
      return self._fetchWikipediaSummary(candidates.slice(0, 3), signal, lang, opts.validatorFn);
    });
  };

  /**
   * MediaWiki search fallback for artist profiles when direct REST lookups fail (e.g. ALL-CAPS tags).
   */
  MetadataEngine.prototype._searchArtistWikipediaSummary = function (artistName, signal, excludeTitles) {
    var qArtist = sanitizeWikiSearchTerm(artistName);
    if (!qArtist || isPlaceholderArtist(qArtist)) {
      return Promise.resolve(null);
    }
    var isHeb = containsHebrewScript(qArtist);
    var normArtist = normalizeTrackComparisonTitle(qArtist);
    return this._searchWikipediaSummary({
      query: isHeb
        ? ('"' + qArtist + '"')
        : ('"' + qArtist + '" (band OR musician OR singer OR songwriter OR rapper OR composer)'),
      lang: isHeb ? 'he' : 'en',
      signal: signal,
      excludeTitles: excludeTitles,
      validatorFn: function (summaryObj) {
        return isValidArtistWikipediaSummary(summaryObj) &&
          doesWikipediaSummaryMatchArtist(summaryObj, artistName);
      },
      scoreTitleFn: function (hitTitle) {
        var score = 0;
        var normHit = normalizeTrackComparisonTitle(hitTitle);
        if (normArtist && normHit === normArtist) score += 10;
        else if (normArtist && normHit.indexOf(normArtist) === 0) score += 6;
        if (/\((?:band|musician|singer|songwriter|rapper|composer|dj|\u05DC\u05D4\u05E7\u05D4|\u05D6\u05DE\u05E8|\u05D6\u05DE\u05E8\u05EA)\)\s*$/i.test(hitTitle)) {
          score += 6;
        }
        if (/\((?:[^)]*(?:album|song|single|ep|film|novel|book|tour|discography)[^)]*)\)\s*$/i.test(hitTitle)) {
          score -= 10;
        }
        return score;
      }
    });
  };

  /**
   * MediaWiki search fallback for album articles when direct REST lookups fail or hit non-music homonyms.
   */
  MetadataEngine.prototype._searchAlbumWikipediaSummary = function (artistName, albumName, signal, excludeTitles) {
    var albumBase = trimStr(stripEditionSuffix(albumName) || albumName);
    var qAlbum = sanitizeWikiSearchTerm(albumBase);
    if (!qAlbum) {
      return Promise.resolve(null);
    }
    var hasArtist = Boolean(artistName && !isPlaceholderArtist(artistName));
    var qArtist = hasArtist ? sanitizeWikiSearchTerm(artistName) : '';
    var isHeb = containsHebrewScript(albumBase);
    var normAlbum = normalizeTrackComparisonTitle(albumBase);
    var normArtist = qArtist ? normalizeTrackComparisonTitle(qArtist) : '';
    return this._searchWikipediaSummary({
      query: qArtist ? ('"' + qAlbum + '" "' + qArtist + '"') : ('"' + qAlbum + '" ' + (isHeb ? '\u05D0\u05DC\u05D1\u05D5\u05DD' : 'album')),
      lang: isHeb ? 'he' : 'en',
      signal: signal,
      excludeTitles: excludeTitles,
      validatorFn: function (summaryObj) {
        return isValidAlbumWikipediaSummary(summaryObj, artistName, albumName);
      },
      scoreTitleFn: function (hitTitle) {
        var score = 0;
        var normHit = normalizeTrackComparisonTitle(hitTitle);
        if (/\balbum\b|\bep\b|\u05D0\u05DC\u05D1\u05D5\u05DD/i.test(hitTitle)) score += 8;
        if (normAlbum && normHit.indexOf(normAlbum) !== -1) score += 6;
        if (normArtist && normHit.indexOf(normArtist) !== -1) score += 4;
        if (/\((?:[^)]*(?:\bsong\b|\bsingle\b)[^)]*)\)\s*$/i.test(hitTitle)) score -= 6;
        return score;
      }
    });
  };

  /**
   * MediaWiki search fallback for track articles when direct REST lookups 404 on uppercase/accented titles.
   */
  MetadataEngine.prototype._searchTrackWikipediaSummary = function (trackTitle, artistName, albumName, signal, excludeTitles) {
    var trackBase = trimStr(stripEditionSuffix(trackTitle) || trackTitle);
    var qTrack = sanitizeWikiSearchTerm(trackBase);
    if (!qTrack || isPlaceholderTitle(qTrack)) {
      return Promise.resolve(null);
    }
    var hasArtist = Boolean(artistName && !isPlaceholderArtist(artistName));
    var qArtist = hasArtist ? sanitizeWikiSearchTerm(artistName) : '';
    var isHeb = containsHebrewScript(trackBase);
    var normTrack = normalizeTrackComparisonTitle(trackBase);
    return this._searchWikipediaSummary({
      query: qArtist ? ('"' + qTrack + '" "' + qArtist + '"') : ('"' + qTrack + '" ' + (isHeb ? '\u05E9\u05D9\u05E8' : 'song')),
      lang: isHeb ? 'he' : 'en',
      signal: signal,
      excludeTitles: excludeTitles,
      validatorFn: function (summaryObj) {
        return isValidTrackWikipediaSummary(summaryObj, trackTitle, artistName, albumName);
      },
      scoreTitleFn: function (hitTitle) {
        var score = 0;
        var normHit = normalizeTrackComparisonTitle(hitTitle);
        if (/\((?:[^)]*(?:\bsong\b|\u05E9\u05D9\u05E8)[^)]*)\)\s*$/i.test(hitTitle)) score += 8;
        if (normTrack && normHit === normTrack) score += 6;
        else if (normTrack && normHit.indexOf(normTrack) !== -1) score += 3;
        if (/\((?:[^)]*(?:\balbum\b|\u05D0\u05DC\u05D1\u05D5\u05DD)[^)]*)\)\s*$/i.test(hitTitle)) score -= 12;
        return score;
      }
    });
  };

  /**
   * Batches Wikipedia revision queries by language and returns the first candidate
   * title (following normalizations & redirects) with non-empty wikitext.
   */
  MetadataEngine.prototype._fetchWikipediaWikitext = function (candidateTitles, signal, defaultLang) {
    var self = this;
    var entries = [];
    var seen = Object.create(null);
    for (var i = 0; i < candidateTitles.length; i += 1) {
      var raw = candidateTitles[i];
      var candidateTitle = raw && typeof raw === 'object' ? trimStr(raw.title) : trimStr(raw);
      var lang = raw && typeof raw === 'object' && raw.lang ? trimStr(raw.lang) : (defaultLang || 'en');
      if (!candidateTitle) continue;
      var dedupeKey = lang + '::' + candidateTitle;
      if (!seen[dedupeKey]) {
        seen[dedupeKey] = true;
        entries.push({ title: candidateTitle, lang: lang });
      }
    }

    var batches = [];
    var batchByLang = Object.create(null);
    for (var b = 0; b < entries.length; b += 1) {
      var ent = entries[b];
      if (!batchByLang[ent.lang]) {
        batchByLang[ent.lang] = { lang: ent.lang, titles: [] };
        batches.push(batchByLang[ent.lang]);
      }
      batchByLang[ent.lang].titles.push(ent.title);
    }

    function pickBestFromBatch(res, batchTitles, lang) {
      if (!res || !res.ok || !res.data) {
        return null;
      }
      if (res.data.parse && res.data.parse.wikitext && res.data.parse.wikitext['*']) {
        return {
          title: trimStr(res.data.parse.title) || batchTitles[0],
          wikitext: res.data.parse.wikitext['*'],
          lang: lang
        };
      }
      var query = res.data.query;
      if (!query || !query.pages || typeof query.pages !== 'object') {
        return null;
      }
      var normMap = Object.create(null);
      var norms = Array.isArray(query.normalized) ? query.normalized : [];
      for (var ni = 0; ni < norms.length; ni += 1) {
        if (norms[ni] && norms[ni].from && norms[ni].to) {
          normMap[norms[ni].from] = norms[ni].to;
        }
      }
      var redirMap = Object.create(null);
      var redirs = Array.isArray(query.redirects) ? query.redirects : [];
      for (var ri = 0; ri < redirs.length; ri += 1) {
        if (redirs[ri] && redirs[ri].from && redirs[ri].to) {
          redirMap[redirs[ri].from] = redirs[ri].to;
        }
      }
      var pageByTitle = Object.create(null);
      var pageKeys = Object.keys(query.pages);
      for (var pk = 0; pk < pageKeys.length; pk += 1) {
        var pageObj = query.pages[pageKeys[pk]];
        if (!pageObj || pageObj.missing !== undefined) continue;
        var rev = Array.isArray(pageObj.revisions) && pageObj.revisions[0] ? pageObj.revisions[0] : null;
        var content = (rev && rev.slots && rev.slots.main && rev.slots.main['*']) || (rev && rev['*']) || '';
        if (pageObj.title && content) {
          pageByTitle[pageObj.title] = content;
        }
      }
      for (var ti = 0; ti < batchTitles.length; ti += 1) {
        var resolved = batchTitles[ti];
        if (normMap[resolved]) resolved = normMap[resolved];
        if (redirMap[resolved]) resolved = redirMap[resolved];
        if (pageByTitle[resolved]) {
          return {
            title: resolved,
            wikitext: pageByTitle[resolved],
            lang: lang
          };
        }
      }
      return null;
    }

    function fetchWikitextUrl(url) {
      if (signal && signal.aborted) {
        return self._fetchJson(url, { signal: signal });
      }
      if (self._wikiWikitextInflight[url]) {
        return self._wikiWikitextInflight[url];
      }
      var p = self._fetchJson(url, { signal: signal }).then(
        function (res) {
          delete self._wikiWikitextInflight[url];
          return res;
        },
        function (err) {
          delete self._wikiWikitextInflight[url];
          throw err;
        }
      );
      self._wikiWikitextInflight[url] = p;
      return p;
    }

    var batchIndex = 0;
    function tryNextBatch() {
      if (batchIndex >= batches.length) {
        return Promise.resolve(null);
      }
      var batch = batches[batchIndex];
      batchIndex += 1;
      var url = 'https://' + encodeURIComponent(batch.lang) + '.wikipedia.org/w/api.php?action=query&titles=' +
        encodeURIComponent(batch.titles.join('|')) +
        '&prop=revisions&rvprop=content&rvslots=main&redirects=1&format=json&origin=*';
      return fetchWikitextUrl(url).then(function (res) {
        var picked = pickBestFromBatch(res, batch.titles, batch.lang);
        if (picked) {
          return picked;
        }
        return tryNextBatch();
      });
    }

    return tryNextBatch();
  };

  function delayWithAbort(ms, signal) {
    if (!ms || ms <= 0) {
      return Promise.resolve(!(signal && signal.aborted));
    }
    if (signal && signal.aborted) {
      return Promise.resolve(false);
    }
    return new Promise(function (resolve) {
      var settled = false;
      var timer = null;
      function finish(ok) {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        resolve(ok);
      }
      function onAbort() {
        finish(false);
      }
      timer = setTimeout(function () {
        finish(true);
      }, ms);
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  MetadataEngine.prototype.resetGeminiCooldown = function (modelName) {
    var cleanModel = trimStr(modelName);
    if (cleanModel) {
      delete this._geminiCooldownsByModel[cleanModel];
      return;
    }
    this._geminiCooldownsByModel = Object.create(null);
  };

  MetadataEngine.prototype._getGeminiModelCooldown = function (targetModel, nowMs) {
    var key = trimStr(targetModel);
    if (!key) {
      return null;
    }
    var entry = this._geminiCooldownsByModel[key];
    if (!entry) {
      return null;
    }
    var checkNow = typeof nowMs === 'number' ? nowMs : this.nowFn();
    if (entry.until > checkNow) {
      return {
        model: key,
        until: entry.until,
        reason: entry.reason || 'rpm',
        remainingMs: entry.until - checkNow
      };
    }
    delete this._geminiCooldownsByModel[key];
    return null;
  };

  MetadataEngine.prototype._markTrackStartForGemini = function (signal, delayOverrideMs) {
    var effectiveDelay = (typeof delayOverrideMs === 'number' && Number.isFinite(delayOverrideMs) && delayOverrideMs >= 0)
      ? delayOverrideMs
      : this.geminiSettleDelayMs;
    var readyAt = effectiveDelay > 0 ? (this.nowFn() + effectiveDelay) : 0;
    this._defaultGeminiSettleUntil = readyAt;
    if (signal && this._signalSettleUntil) {
      this._signalSettleUntil.set(signal, readyAt);
    }
    return readyAt;
  };

  MetadataEngine.prototype._getGeminiSettleRemainingMs = function (signal) {
    var readyAt = (signal && this._signalSettleUntil && this._signalSettleUntil.has(signal))
      ? this._signalSettleUntil.get(signal)
      : this._defaultGeminiSettleUntil;
    return readyAt > 0 ? Math.max(0, readyAt - this.nowFn()) : 0;
  };

  MetadataEngine.prototype._activateGeminiCooldown = function (targetModel, res) {
    var errMsg = (res && res.data && res.data.error && res.data.error.message)
      ? String(res.data.error.message)
      : '';
    var combinedErr = [
      errMsg,
      res && res.errorBody ? String(res.errorBody) : ''
    ].join(' ');
    var isDaily = /(?:per[_\s-]?day|daily|requests[_\s-]?per[_\s-]?day|\brpd\b)/i.test(combinedErr);
    var reason = isDaily ? 'rpd' : 'rpm';
    var cooldownMs = isDaily ? this.geminiRpdCooldownMs : this.geminiRpmCooldownMs;

    var hdrs = res && res.responseHeaders ? res.responseHeaders : null;
    var retryAfterRaw = hdrs && (hdrs['retry-after'] || hdrs['Retry-After']);
    var retryAfterSec = retryAfterRaw ? Number(String(retryAfterRaw).trim()) : NaN;
    if (!isDaily && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      cooldownMs = Math.max(cooldownMs, Math.min(120000, Math.round(retryAfterSec * 1000)));
    }

    if (cooldownMs <= 0) {
      return;
    }
    var until = this.nowFn() + cooldownMs;
    var key = trimStr(targetModel) || DEFAULT_GEMINI_MODEL;
    var prev = this._geminiCooldownsByModel[key];
    if (!prev || until > prev.until) {
      this._geminiCooldownsByModel[key] = {
        until: until,
        reason: reason
      };
    }
    this._logDecision('metadata.gemini', 'cooldown_activated', {
      model: key,
      reason: reason,
      cooldownMs: cooldownMs
    });
  };

  MetadataEngine.prototype._callGemini = function (promptText, options) {
    var settings = this._safeGetSettings();
    var apis = extractApiSettings(settings);
    var opts = options || {};
    var searchGroundingRequested = Boolean(opts.googleSearchGrounding === true);
    if (!apis.geminiApiKey) {
      return Promise.resolve({
        ok: false,
        data: null,
        text: '',
        model: apis.geminiModel,
        searchGroundingRequested: searchGroundingRequested,
        searchGroundingRejected: false,
        hasGroundingMetadata: false,
        webSearchQueries: [],
        groundingChunksCount: 0,
        groundingSources: [],
        searchGroundingUsed: false
      });
    }

    var configuredModel = apis.geminiModel || DEFAULT_GEMINI_MODEL;
    var model = trimStr(opts.model) ||
      (typeof resolveGeminiModelForTier === 'function'
        ? resolveGeminiModelForTier(configuredModel, opts.tier)
        : configuredModel);
    if (opts.signal && opts.signal.aborted) {
      return Promise.resolve({
        ok: false,
        data: null,
        text: '',
        model: model,
        status: 0,
        aborted: true,
        finishReason: '',
        blockReason: '',
        errorBody: '',
        attempts: [],
        searchGroundingRequested: searchGroundingRequested,
        searchGroundingRejected: false,
        hasGroundingMetadata: false,
        webSearchQueries: [],
        groundingChunksCount: 0,
        groundingSources: [],
        searchGroundingUsed: false
      });
    }

    var geminiTimeout = (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0)
      ? opts.timeoutMs
      : this.geminiTimeoutMs;

    function sendForModel(targetModel, useSearchTool) {
      var generationConfig = {
        temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.4
      };
      if (opts.responseMimeType && !useSearchTool) {
        generationConfig.responseMimeType = opts.responseMimeType;
      }
      var thinkingConfig = typeof getGeminiThinkingConfig === 'function'
        ? getGeminiThinkingConfig(targetModel)
        : null;
      if (thinkingConfig) {
        generationConfig.thinkingConfig = thinkingConfig;
      }

      var body = {
        contents: [
          {
            role: 'user',
            parts: [{ text: promptText }]
          }
        ],
        generationConfig: generationConfig
      };
      if (useSearchTool) {
        body.tools = [{ google_search: {} }];
      }

      var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
        encodeURIComponent(targetModel) +
        ':generateContent?key=' +
        encodeURIComponent(apis.geminiApiKey);
      return this._fetchJson(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: opts.signal,
        timeoutMs: geminiTimeout
      });
    }

    function buildAttemptSummary(targetModel, res) {
      var cand = res && res.data && Array.isArray(res.data.candidates) ? res.data.candidates[0] : null;
      var blockReason = res && res.data && res.data.promptFeedback && res.data.promptFeedback.blockReason
        ? String(res.data.promptFeedback.blockReason)
        : '';
      return {
        model: targetModel,
        ok: Boolean(res && res.ok),
        status: res && typeof res.status === 'number' ? res.status : 0,
        statusText: res && res.statusText ? String(res.statusText) : '',
        networkError: Boolean(res && res.networkError),
        finishReason: cand && cand.finishReason ? String(cand.finishReason) : '',
        blockReason: blockReason,
        errorBody: res && res.errorBody ? String(res.errorBody).slice(0, 600) : ''
      };
    }

    function extractGroundingSummary(res) {
      var cand = res && res.data && Array.isArray(res.data.candidates) ? res.data.candidates[0] : null;
      var gm = (cand && cand.groundingMetadata && typeof cand.groundingMetadata === 'object')
        ? cand.groundingMetadata
        : null;
      var rawQueries = gm && Array.isArray(gm.webSearchQueries) ? gm.webSearchQueries : [];
      var webSearchQueries = [];
      for (var qi = 0; qi < rawQueries.length && webSearchQueries.length < 5; qi += 1) {
        var q = trimStr(rawQueries[qi]);
        if (q) {
          webSearchQueries.push(q);
        }
      }
      var groundingChunks = gm && Array.isArray(gm.groundingChunks) ? gm.groundingChunks : [];
      var groundingSources = [];
      for (var ci = 0; ci < groundingChunks.length && groundingSources.length < 5; ci += 1) {
        var ch = groundingChunks[ci];
        var web = ch && ch.web && typeof ch.web === 'object' ? ch.web : null;
        if (web && (trimStr(web.uri) || trimStr(web.title))) {
          groundingSources.push({
            title: trimStr(web.title),
            uri: trimStr(web.uri)
          });
        }
      }
      return {
        hasGroundingMetadata: Boolean(gm),
        webSearchQueries: webSearchQueries,
        groundingChunksCount: groundingChunks.length,
        groundingSources: groundingSources,
        searchGroundingUsed: Boolean(groundingChunks.length > 0 || webSearchQueries.length > 0)
      };
    }

    function formatGeminiResult(targetModel, res, attempts, groundingState) {
      var summary = buildAttemptSummary(targetModel, res);
      var rejectedFlag = Boolean(groundingState && groundingState.rejected);
      if (!res || !res.ok || !res.data) {
        return {
          ok: false,
          data: null,
          text: '',
          model: targetModel,
          status: summary.status,
          finishReason: summary.finishReason,
          blockReason: summary.blockReason,
          errorBody: summary.errorBody,
          attempts: attempts,
          searchGroundingRequested: searchGroundingRequested,
          searchGroundingRejected: rejectedFlag,
          hasGroundingMetadata: false,
          webSearchQueries: [],
          groundingChunksCount: 0,
          groundingSources: [],
          searchGroundingUsed: false
        };
      }
      var text = extractGeminiText(res.data);
      var gmInfo = extractGroundingSummary(res);
      return {
        ok: Boolean(text),
        data: res.data,
        text: text,
        model: targetModel,
        status: summary.status,
        finishReason: summary.finishReason,
        blockReason: summary.blockReason,
        errorBody: text ? '' : (summary.errorBody || JSON.stringify(res.data).slice(0, 600)),
        attempts: attempts,
        searchGroundingRequested: searchGroundingRequested,
        searchGroundingRejected: rejectedFlag,
        hasGroundingMetadata: gmInfo.hasGroundingMetadata,
        webSearchQueries: gmInfo.webSearchQueries,
        groundingChunksCount: gmInfo.groundingChunksCount,
        groundingSources: gmInfo.groundingSources,
        searchGroundingUsed: gmInfo.searchGroundingUsed
      };
    }

    var attempts = [];
    var groundingState = { rejected: false };
    var self = this;
    var settleWaitMs = opts.skipSettleDelay ? 0 : this._getGeminiSettleRemainingMs(opts.signal || null);

    return delayWithAbort(settleWaitMs, opts.signal || null).then(function (canProceed) {
      if (!canProceed) {
        return {
          ok: false,
          data: null,
          text: '',
          model: model,
          status: 0,
          aborted: true,
          finishReason: '',
          blockReason: '',
          errorBody: '',
          attempts: attempts,
          searchGroundingRequested: searchGroundingRequested,
          searchGroundingRejected: false,
          hasGroundingMetadata: false,
          webSearchQueries: [],
          groundingChunksCount: 0,
          groundingSources: [],
          searchGroundingUsed: false
        };
      }

      var now = self.nowFn();
      var modelChain = getGemini503FallbackChain(model);

      function findNextEligibleIndex(startIdx) {
        var checkNow = self.nowFn();
        for (var i = startIdx; i < modelChain.length; i += 1) {
          if (opts.bypassCooldown || !self._getGeminiModelCooldown(modelChain[i], checkNow)) {
            return i;
          }
        }
        return -1;
      }

      var firstIdx = findNextEligibleIndex(0);
      if (firstIdx === -1) {
        var primaryCooldown = self._getGeminiModelCooldown(model, now);
        var skipReason = (primaryCooldown && primaryCooldown.reason) ? primaryCooldown.reason : 'rpm';
        var remainingMs = primaryCooldown ? primaryCooldown.remainingMs : 0;
        for (var ci = 0; ci < modelChain.length; ci += 1) {
          var cooled = self._getGeminiModelCooldown(modelChain[ci], now);
          if (cooled && (remainingMs === 0 || cooled.remainingMs < remainingMs)) {
            remainingMs = cooled.remainingMs;
            if (!primaryCooldown) {
              skipReason = cooled.reason;
            }
          }
        }
        self._logDecision('metadata.gemini', 'cooldown_skipped', {
          model: model,
          reason: skipReason,
          remainingMs: remainingMs,
          cooledModels: modelChain.slice()
        });
        return {
          ok: false,
          data: null,
          text: '',
          model: model,
          status: 429,
          finishReason: '',
          blockReason: '',
          errorBody: 'Skipped during Gemini 429 cooldown (' + skipReason + ')',
          cooldownSkipped: true,
          attempts: attempts,
          searchGroundingRequested: searchGroundingRequested,
          searchGroundingRejected: false,
          hasGroundingMetadata: false,
          webSearchQueries: [],
          groundingChunksCount: 0,
          groundingSources: [],
          searchGroundingUsed: false
        };
      }

      if (firstIdx > 0) {
        self._logDecision('metadata.gemini', 'cooldown_fallback_selected', {
          primaryModel: model,
          selectedModel: modelChain[firstIdx],
          skippedModels: modelChain.slice(0, firstIdx)
        });
      }

      function attemptAt(index, useSearchTool) {
        var targetModel = modelChain[index];
        return sendForModel.call(self, targetModel, useSearchTool).then(function (res) {
          attempts.push(buildAttemptSummary(targetModel, res));
          if (useSearchTool && res && (res.status === 400 || res.status === 403) && !(opts.signal && opts.signal.aborted)) {
            groundingState.rejected = true;
            self._logDecision('metadata.gemini', 'search_grounding_rejected_fallback', {
              model: targetModel,
              status: res.status
            });
            return attemptAt(index, false);
          }
          if (res && res.status === 429) {
            self._activateGeminiCooldown(targetModel, res);
            if (!(opts.signal && opts.signal.aborted)) {
              var next429Idx = findNextEligibleIndex(index + 1);
              if (next429Idx !== -1) {
                self._logDecision('metadata.gemini', 'fallback_after_429', {
                  fromModel: targetModel,
                  toModel: modelChain[next429Idx]
                });
                return attemptAt(next429Idx, useSearchTool);
              }
            }
            return formatGeminiResult(targetModel, res, attempts, groundingState);
          }
          if (
            res &&
            res.status === 503 &&
            !(opts.signal && opts.signal.aborted)
          ) {
            var next503Idx = findNextEligibleIndex(index + 1);
            if (next503Idx !== -1) {
              return attemptAt(next503Idx, useSearchTool);
            }
          }
          if (
            res &&
            res.timedOut &&
            typeof isRichGeminiModel === 'function' &&
            isRichGeminiModel(targetModel) &&
            !(opts.signal && opts.signal.aborted)
          ) {
            var nextTimeoutIdx = findNextEligibleIndex(index + 1);
            if (nextTimeoutIdx !== -1) {
              self._logDecision('metadata.gemini', 'fallback_after_timeout', {
                fromModel: targetModel,
                toModel: modelChain[nextTimeoutIdx]
              });
              return attemptAt(nextTimeoutIdx, useSearchTool);
            }
          }
          return formatGeminiResult(targetModel, res, attempts, groundingState);
        });
      }

      return attemptAt(firstIdx, searchGroundingRequested);
    });
  };

  MetadataEngine.prototype._getMockSection = function (track, section) {
    var settings = this._safeGetSettings();
    if (!(settings.demo && settings.demo.enabled && this.mockMetadataProvider)) {
      return Promise.resolve({ handled: false, value: null });
    }
    var rawTrack = (track && track.raw) || track;
    return Promise.resolve()
      .then(function () {
        return this.mockMetadataProvider(rawTrack);
      }.bind(this))
      .then(function (mockData) {
        if (!mockData) {
          return { handled: false, value: null };
        }
        return {
          handled: true,
          value: section ? (mockData[section] || null) : mockData
        };
      })
      .catch(function () {
        return { handled: false, value: null };
      });
  };

  var MetadataClients = {
    MetadataEngine: MetadataEngine,
    buildApiKeyDebugReport: buildApiKeyDebugReport
  };

  root.BluOSTV.MetadataEngine = MetadataEngine;
  root.BluOSTV._MetadataClients = MetadataClients;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = MetadataClients;
  }
})(typeof window !== 'undefined' ? window : globalThis);
