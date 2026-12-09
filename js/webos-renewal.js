/**
 * @fileoverview Automatic LG webOS Developer Mode 1,000-hour session renewal.
 *
 * Responsibilities:
 * - Calls LG's `ResetDevModeSession.dev` endpoint on startup and every 24 hours
 *   when a 64-character `sessionToken` is configured in Settings.
 * - Falls back to `mode: 'no-cors'` in browser contexts because LG's endpoint
 *   does not return permissive CORS headers (an opaque response still resets the timer).
 * - Persists last attempt/success status in `localStorage` (`bluos_tv_webos_renewal_v1`).
 *
 * Dependencies: Optional `localStorage` and `fetch`.
 * Exports: `window.BluOSTV.WebOSRenewal` / `module.exports`
 */
(function (root) {
  'use strict';

  var DEV_RENEWAL_ENDPOINT = 'https://developer.lge.com/secure/ResetDevModeSession.dev';
  var RENEWAL_INTERVAL_MS = 24 * 60 * 60 * 1000;
  var STATUS_STORAGE_KEY = 'bluos_tv_webos_renewal_v1';
  var DEFAULT_TIMEOUT_MS = 10000;
  var DEFAULT_SUCCESS_MESSAGE = 'Dev Mode session renewed \u2014 auto-renews every 24h';

  var memoryStatusStore = Object.create(null);

  function resolveStorage(storage) {
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
      return storage;
    }
    try {
      if (root && root.localStorage && typeof root.localStorage.getItem === 'function') {
        return root.localStorage;
      }
    } catch (_err) {
      // Ignore inaccessible localStorage
    }
    return null;
  }

  function loadRenewalStatus(storage) {
    var store = resolveStorage(storage);
    var raw = null;
    if (store) {
      try {
        raw = store.getItem(STATUS_STORAGE_KEY);
      } catch (_err) {
        raw = null;
      }
    }
    if (!raw && Object.prototype.hasOwnProperty.call(memoryStatusStore, STATUS_STORAGE_KEY)) {
      raw = memoryStatusStore[STATUS_STORAGE_KEY];
    }
    if (typeof raw === 'string' && raw.trim() !== '') {
      try {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            lastAttemptAt: parsed.lastAttemptAt || null,
            lastSuccessAt: parsed.lastSuccessAt || null,
            ok: Boolean(parsed.ok),
            message: typeof parsed.message === 'string' ? parsed.message : ''
          };
        }
      } catch (_err) {
        // Ignore malformed status JSON
      }
    }
    return {
      lastAttemptAt: null,
      lastSuccessAt: null,
      ok: false,
      message: ''
    };
  }

  function saveRenewalStatus(status, storage) {
    var serialized = JSON.stringify(status);
    memoryStatusStore[STATUS_STORAGE_KEY] = serialized;
    var store = resolveStorage(storage);
    if (store) {
      try {
        store.setItem(STATUS_STORAGE_KEY, serialized);
      } catch (_err) {
        // Ignore localStorage quota/access errors
      }
    }
    return status;
  }

  function resolveFetch(fetchFn) {
    if (typeof fetchFn === 'function') {
      return fetchFn;
    }
    if (typeof fetch === 'function') {
      return fetch;
    }
    if (root && typeof root.fetch === 'function') {
      return root.fetch.bind(root);
    }
    return null;
  }

  async function renewDevModeSession(token, fetchFn, storage, options) {
    var opts = options || {};
    var timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    var nowMs = typeof opts.nowFn === 'function' ? opts.nowFn() : Date.now();
    var nowIso = new Date(nowMs).toISOString();
    var prev = loadRenewalStatus(storage);

    var cleanToken = typeof token === 'string' ? token.trim() : '';
    if (!cleanToken) {
      return {
        lastAttemptAt: prev.lastAttemptAt,
        lastSuccessAt: prev.lastSuccessAt,
        ok: false,
        skipped: true,
        message: 'No LG Developer Mode session token configured'
      };
    }

    var activeFetch = resolveFetch(fetchFn);
    if (!activeFetch) {
      var noFetchStatus = {
        lastAttemptAt: nowIso,
        lastSuccessAt: prev.lastSuccessAt,
        ok: false,
        message: 'Fetch API is unavailable'
      };
      return saveRenewalStatus(noFetchStatus, storage);
    }

    var url = DEV_RENEWAL_ENDPOINT + '?sessionToken=' + encodeURIComponent(cleanToken);
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timerId = null;
    if (controller) {
      timerId = setTimeout(function () {
        controller.abort();
      }, timeoutMs);
      if (timerId && typeof timerId.unref === 'function') {
        timerId.unref();
      }
    }

    var ok = false;
    var message = '';

    try {
      var fetchOptions = { method: 'GET' };
      if (controller) {
        fetchOptions.signal = controller.signal;
      }
      var res;
      try {
        res = await activeFetch(url, fetchOptions);
      } catch (corsErr) {
        if (corsErr && corsErr.name === 'AbortError') {
          throw corsErr;
        }
        if (typeof window !== 'undefined' && typeof fetchFn !== 'function') {
          var noCorsOpts = { method: 'GET', mode: 'no-cors' };
          if (controller) {
            noCorsOpts.signal = controller.signal;
          }
          res = await activeFetch(url, noCorsOpts);
        } else {
          throw corsErr;
        }
      }

      if (res && res.type === 'opaque') {
        ok = true;
        message = 'Dev Mode renewal ping sent (opaque CORS response)';
      } else if (!res || !res.ok) {
        var errBody = '';
        if (res && typeof res.text === 'function') {
          try {
            errBody = await res.text();
          } catch (_e) {
            errBody = '';
          }
        }
        ok = false;
        message = 'HTTP ' + (res ? res.status : 'unknown') +
          (errBody ? ': ' + String(errBody).trim().slice(0, 120) : '');
      } else {
        var parsed = null;
        var rawText = '';
        if (typeof res.text === 'function') {
          try {
            rawText = await res.text();
            if (rawText && rawText.trim().charAt(0) === '{') {
              parsed = JSON.parse(rawText);
            }
          } catch (_e) {
            parsed = null;
          }
        } else if (typeof res.json === 'function') {
          try {
            parsed = await res.json();
          } catch (_e) {
            parsed = null;
          }
        }

        if (parsed && typeof parsed === 'object') {
          var resultStr = typeof parsed.result === 'string' ? parsed.result.toLowerCase() : '';
          var codeStr = parsed.errorCode !== undefined && parsed.errorCode !== null
            ? String(parsed.errorCode)
            : '';
          if (resultStr === 'fail' ||
              (codeStr && codeStr !== '200' && codeStr !== '0' && resultStr !== 'success')) {
            ok = false;
            message = parsed.errorMsg || parsed.message || ('LG API error ' + codeStr);
          } else {
            ok = true;
            message = DEFAULT_SUCCESS_MESSAGE;
          }
        } else {
          ok = true;
          message = DEFAULT_SUCCESS_MESSAGE;
        }
      }
    } catch (err) {
      ok = false;
      if (err && err.name === 'AbortError') {
        message = 'Renewal request timed out after ' + timeoutMs + 'ms';
      } else {
        message = (err && err.message) ? String(err.message) : 'Network or CORS error during renewal';
      }
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    }

    var nextStatus = {
      lastAttemptAt: nowIso,
      lastSuccessAt: ok ? nowIso : prev.lastSuccessAt,
      ok: ok,
      message: message
    };

    return saveRenewalStatus(nextStatus, storage);
  }

  function initWebOSDevSessionRenewal(getSettings, options) {
    var opts = options || {};
    var fetchFn = opts.fetchFn;
    var storage = opts.storage;
    var intervalMs = typeof opts.intervalMs === 'number' && opts.intervalMs > 0
      ? opts.intervalMs
      : RENEWAL_INTERVAL_MS;
    var onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : null;
    var stopped = false;
    var latestStatus = loadRenewalStatus(storage);
    var timerId = null;

    function readToken() {
      try {
        var settings = typeof getSettings === 'function' ? getSettings() : null;
        var token = settings && settings.webos && settings.webos.lgDevSessionToken;
        return typeof token === 'string' ? token.trim() : '';
      } catch (_err) {
        return '';
      }
    }

    function triggerNow() {
      var token = readToken();
      if (!token) {
        latestStatus = loadRenewalStatus(storage);
        return Promise.resolve({
          lastAttemptAt: latestStatus.lastAttemptAt,
          lastSuccessAt: latestStatus.lastSuccessAt,
          ok: false,
          skipped: true,
          message: 'No LG Developer Mode session token configured'
        });
      }
      return renewDevModeSession(token, fetchFn, storage, opts).then(function (status) {
        latestStatus = status;
        if (!stopped && onStatus) {
          try {
            onStatus(status);
          } catch (_err) {
            // Ignore listener errors
          }
        }
        return status;
      });
    }

    if (readToken()) {
      triggerNow();
    }

    timerId = setInterval(function () {
      if (stopped) {
        return;
      }
      if (readToken()) {
        triggerNow();
      }
    }, intervalMs);

    if (timerId && typeof timerId.unref === 'function') {
      timerId.unref();
    }

    return {
      stop: function () {
        stopped = true;
        if (timerId !== null) {
          clearInterval(timerId);
          timerId = null;
        }
      },
      triggerNow: triggerNow,
      getStatus: function () {
        return latestStatus;
      }
    };
  }

  var WebOSRenewal = {
    DEV_RENEWAL_ENDPOINT: DEV_RENEWAL_ENDPOINT,
    RENEWAL_INTERVAL_MS: RENEWAL_INTERVAL_MS,
    STATUS_STORAGE_KEY: STATUS_STORAGE_KEY,
    renewDevModeSession: renewDevModeSession,
    initWebOSDevSessionRenewal: initWebOSDevSessionRenewal,
    loadRenewalStatus: loadRenewalStatus
  };

  root.BluOSTV = root.BluOSTV || {};
  root.BluOSTV.WebOSRenewal = WebOSRenewal;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = WebOSRenewal;
  }
})(typeof window !== 'undefined' ? window : globalThis);
