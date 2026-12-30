/**
 * @fileoverview Platform abstraction layer (LG webOS, Samsung Tizen, desktop browser)
 * and minimal ES2018/2020 polyfills for older Smart TV Chromium engines (Tizen 5.0 / M63+).
 *
 * Responsibilities:
 * - Guards `Promise.allSettled` and `Promise.prototype.finally` for Chrome 63.
 * - Detects runtime platform (`tizen` | `webos` | `browser`) with `?platform=` override
 *   and checks Tizen BEFORE `file:` so a packaged `.wgt` is never misread as LG webOS.
 * - Applies `is-tv`, `is-lg-tv` / `is-tizen-tv`, and `no-flex-gap` classes to `html` & `body`.
 * - Registers Samsung Tizen hardware media keys (`tizen.tvinputdevice.registerKeyBatch`).
 * - Normalizes Back and Media transport key predicates across LG webOS & Samsung Tizen.
 * - Exposes native Tizen hooks (`setScreenSaver`, `exitApp`, `getIp`) and diagnostics.
 *
 * Dependencies: None (must load before other modules in `index.html`).
 * Exports: `window.BluOSTV.Platform` / `module.exports`
 */
(function (root) {
  'use strict';

  // ============================================================================
  // 1. Minimal Chrome 63 (Tizen 5.0) Polyfills (Guarded — no-op on modern engines)
  // ============================================================================

  if (typeof Promise !== 'undefined') {
    if (typeof Promise.allSettled !== 'function') {
      Promise.allSettled = function (iterable) {
        var list = Array.prototype.slice.call(iterable || []);
        return Promise.all(
          list.map(function (item) {
            return Promise.resolve(item).then(
              function (value) {
                return { status: 'fulfilled', value: value };
              },
              function (reason) {
                return { status: 'rejected', reason: reason };
              }
            );
          })
        );
      };
    }

    if (typeof Promise.prototype.finally !== 'function') {
      Promise.prototype.finally = function (onFinally) {
        var P = this.constructor || Promise;
        if (typeof onFinally !== 'function') {
          return this.then(onFinally, onFinally);
        }
        return this.then(
          function (value) {
            return P.resolve(onFinally()).then(function () {
              return value;
            });
          },
          function (reason) {
            return P.resolve(onFinally()).then(function () {
              throw reason;
            });
          }
        );
      };
    }
  }

  // ============================================================================
  // 2. Platform Detection
  // ============================================================================

  var TIZEN_MEDIA_KEYS = [
    'MediaPlayPause',
    'MediaPlay',
    'MediaPause',
    'MediaStop',
    'MediaTrackNext',
    'MediaTrackPrevious',
    'MediaFastForward',
    'MediaRewind'
  ];

  function resolveEnv(env) {
    var e = env || {};
    var win = e.window !== undefined
      ? e.window
      : (typeof window !== 'undefined' ? window : root);
    var nav = e.navigator !== undefined
      ? e.navigator
      : (win && win.navigator ? win.navigator : (typeof navigator !== 'undefined' ? navigator : null));
    var loc = e.location !== undefined
      ? e.location
      : (win && win.location ? win.location : (typeof location !== 'undefined' ? location : null));
    return { win: win, nav: nav, loc: loc };
  }

  function getQueryPlatformOverride(loc) {
    var search = '';
    try {
      search = loc && typeof loc.search === 'string' ? loc.search : '';
    } catch (_err) {
      return '';
    }
    if (!search) {
      return '';
    }
    var match = search.match(/[?&]platform=([a-z0-9_-]+)/i);
    if (!match || !match[1]) {
      return '';
    }
    var val = match[1].toLowerCase();
    if (val === 'tizen' || val === 'webos' || val === 'androidtv' || val === 'browser') {
      return val;
    }
    return '';
  }

  function isSimulatedTizen(env) {
    var resolved = resolveEnv(env);
    return getQueryPlatformOverride(resolved.loc) === 'tizen';
  }

  function isSimulatedAndroidTV(env) {
    var resolved = resolveEnv(env);
    return getQueryPlatformOverride(resolved.loc) === 'androidtv';
  }

  function detectPlatform(env) {
    var resolved = resolveEnv(env);
    var win = resolved.win;
    var nav = resolved.nav;
    var loc = resolved.loc;

    // 1. Explicit simulation query override (e.g. ?platform=tizen)
    var override = getQueryPlatformOverride(loc);
    if (override) {
      return override;
    }

    var ua = '';
    try {
      ua = nav && nav.userAgent ? String(nav.userAgent) : '';
    } catch (_errUa) {
      ua = '';
    }

    // 2. Samsung Tizen detection MUST run before the file:// fallback
    if (
      (win && (win.tizen || win.webapis)) ||
      /Tizen/i.test(ua)
    ) {
      return 'tizen';
    }

    // 3. Google TV / Android TV detection MUST run before the file:// fallback
    if (
      (win && win.AndroidTV) ||
      /BluOSAndroidTV/i.test(ua) ||
      (/Android/i.test(ua) && /(?:AFT|BRAVIA|GoogleTV|Android TV|\bTV\b)/i.test(ua))
    ) {
      return 'androidtv';
    }

    // 4. LG webOS detection
    if (
      (win && (win.webOS || win.PalmSystem)) ||
      /(?:Web0S|webOS|LG Browser|NetCast|LGE)/i.test(ua)
    ) {
      return 'webos';
    }

    // 5. Local file:// fallback (only after Tizen and Android TV are ruled out)
    try {
      if (loc && loc.protocol === 'file:') {
        return 'webos';
      }
    } catch (_errLoc) {
      // Ignore location access errors
    }

    return 'browser';
  }

  function getPlatform() {
    return detectPlatform();
  }

  function isTizen(env) {
    return detectPlatform(env) === 'tizen';
  }

  function isAndroidTV(env) {
    return detectPlatform(env) === 'androidtv';
  }

  function isWebOS(env) {
    return detectPlatform(env) === 'webos';
  }

  function isTv(env) {
    var p = detectPlatform(env);
    return p === 'webos' || p === 'tizen' || p === 'androidtv';
  }

  function isDpadOnly(env) {
    return isTizen(env) || isAndroidTV(env);
  }

  // ============================================================================
  // 3. Flexbox Gap Feature Detection & DOM Platform Classes
  // ============================================================================

  var cachedFlexGapSupport = null;

  function supportsFlexGap(doc) {
    var targetDoc = doc || (typeof document !== 'undefined' ? document : null);
    if (!targetDoc || !targetDoc.createElement || !targetDoc.body) {
      return true;
    }
    if (cachedFlexGapSupport !== null && !doc) {
      return cachedFlexGapSupport;
    }
    try {
      var flex = targetDoc.createElement('div');
      flex.style.display = 'flex';
      flex.style.flexDirection = 'column';
      flex.style.rowGap = '1px';
      flex.style.position = 'absolute';
      flex.style.top = '-9999px';
      flex.style.left = '-9999px';
      flex.style.visibility = 'hidden';

      flex.appendChild(targetDoc.createElement('div'));
      flex.appendChild(targetDoc.createElement('div'));

      targetDoc.body.appendChild(flex);
      var isSupported = flex.scrollHeight === 1;
      if (flex.parentNode) {
        flex.parentNode.removeChild(flex);
      }
      if (!doc) {
        cachedFlexGapSupport = isSupported;
      }
      return isSupported;
    } catch (_err) {
      return true;
    }
  }

  function addClassSafe(node, className) {
    if (node && node.classList && typeof node.classList.add === 'function') {
      node.classList.add(className);
    }
  }

  function applyPlatformClasses(doc, env) {
    var targetDoc = doc || (typeof document !== 'undefined' ? document : null);
    if (!targetDoc) {
      return '';
    }
    var platform = detectPlatform(env);
    var htmlEl = targetDoc.documentElement || null;
    var bodyEl = targetDoc.body || null;

    if (platform === 'webos') {
      addClassSafe(htmlEl, 'is-tv');
      addClassSafe(bodyEl, 'is-tv');
      addClassSafe(htmlEl, 'is-lg-tv');
      addClassSafe(bodyEl, 'is-lg-tv');
    } else if (platform === 'tizen') {
      addClassSafe(htmlEl, 'is-tv');
      addClassSafe(bodyEl, 'is-tv');
      addClassSafe(htmlEl, 'is-tizen-tv');
      addClassSafe(bodyEl, 'is-tizen-tv');
    } else if (platform === 'androidtv') {
      addClassSafe(htmlEl, 'is-tv');
      addClassSafe(bodyEl, 'is-tv');
      addClassSafe(htmlEl, 'is-android-tv');
      addClassSafe(bodyEl, 'is-android-tv');
    }

    if (bodyEl && !supportsFlexGap(targetDoc)) {
      addClassSafe(htmlEl, 'no-flex-gap');
      addClassSafe(bodyEl, 'no-flex-gap');
    }

    return platform;
  }

  // ============================================================================
  // 4. Remote Key Registration & Normalized Key Predicates
  // ============================================================================

  function initRemoteKeys(win) {
    var targetWin = win || (typeof window !== 'undefined' ? window : root);
    if (!isTizen({ window: targetWin })) {
      return false;
    }
    var tvInput = targetWin && targetWin.tizen && targetWin.tizen.tvinputdevice;
    if (!tvInput) {
      return false;
    }
    if (typeof tvInput.registerKeyBatch === 'function') {
      try {
        tvInput.registerKeyBatch(TIZEN_MEDIA_KEYS.slice());
        return true;
      } catch (_errBatch) {
        // Fall through to individual registration
      }
    }
    if (typeof tvInput.registerKey === 'function') {
      var anyOk = false;
      for (var i = 0; i < TIZEN_MEDIA_KEYS.length; i += 1) {
        try {
          tvInput.registerKey(TIZEN_MEDIA_KEYS[i]);
          anyOk = true;
        } catch (_errSingle) {
          // Ignore unsupported key on older firmware
        }
      }
      return anyOk;
    }
    return false;
  }

  function isBackKey(event) {
    if (!event) {
      return false;
    }
    var key = event.key || '';
    var code = event.keyCode || 0;
    return (
      code === 461 ||
      code === 10009 ||
      key === 'BrowserBack' ||
      key === 'Escape' ||
      key === 'XF86Back' ||
      key === 'GoBack'
    );
  }

  function isHardwareBackKey(event, env) {
    if (!event) {
      return false;
    }
    var key = event.key || '';
    var code = event.keyCode || 0;
    if (
      code === 461 ||
      code === 10009 ||
      key === 'BrowserBack' ||
      key === 'XF86Back' ||
      key === 'GoBack'
    ) {
      return true;
    }
    // Allow Escape to simulate Tizen Back key during desktop ?platform=tizen testing
    if (key === 'Escape' && isDpadOnly(env)) {
      return true;
    }
    return false;
  }

  function isPlayPauseKey(event) {
    if (!event) {
      return false;
    }
    var key = event.key || '';
    var code = event.keyCode || 0;
    return (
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
  }

  function isNextKey(event) {
    if (!event) {
      return false;
    }
    var key = event.key || '';
    var code = event.keyCode || 0;
    return (
      key === 'MediaTrackNext' ||
      key === 'MediaFastForward' ||
      code === 417 ||
      code === 10233
    );
  }

  function isPrevKey(event) {
    if (!event) {
      return false;
    }
    var key = event.key || '';
    var code = event.keyCode || 0;
    return (
      key === 'MediaTrackPrevious' ||
      key === 'MediaRewind' ||
      code === 412 ||
      code === 10232
    );
  }

  // ============================================================================
  // 5. Native Tizen Hooks & Runtime Diagnostics
  // ============================================================================

  function setNativeScreenSaverDisabled(disabled, win) {
    var targetWin = win || (typeof window !== 'undefined' ? window : root);
    var androidBridge = targetWin && targetWin.AndroidTV;
    if (androidBridge && typeof androidBridge.setKeepScreenOn === 'function') {
      try {
        androidBridge.setKeepScreenOn(Boolean(disabled));
        return true;
      } catch (_androidErr) {
        return false;
      }
    }
    var appcommon = targetWin && targetWin.webapis && targetWin.webapis.appcommon;
    if (!appcommon || typeof appcommon.setScreenSaver !== 'function') {
      return false;
    }
    try {
      var states = appcommon.AppCommonScreenSaverState;
      var offState = (states && states.SCREEN_SAVER_OFF !== undefined) ? states.SCREEN_SAVER_OFF : 0;
      var onState = (states && states.SCREEN_SAVER_ON !== undefined) ? states.SCREEN_SAVER_ON : 1;
      appcommon.setScreenSaver(disabled ? offState : onState);
      return true;
    } catch (_err) {
      return false;
    }
  }

  function exitApp(win) {
    var targetWin = win || (typeof window !== 'undefined' ? window : root);
    var androidBridge = targetWin && targetWin.AndroidTV;
    if (androidBridge && typeof androidBridge.exitApp === 'function') {
      try {
        androidBridge.exitApp();
        return true;
      } catch (_androidErr) {
        return false;
      }
    }
    var appApi = targetWin && targetWin.tizen && targetWin.tizen.application;
    if (!appApi || typeof appApi.getCurrentApplication !== 'function') {
      return false;
    }
    try {
      var currentApp = appApi.getCurrentApplication();
      if (currentApp && typeof currentApp.exit === 'function') {
        currentApp.exit();
        return true;
      }
    } catch (_err) {
      return false;
    }
    return false;
  }

  function showNativeKeyboard(win) {
    var targetWin = win || (typeof window !== 'undefined' ? window : root);
    var androidBridge = targetWin && targetWin.AndroidTV;
    if (androidBridge && typeof androidBridge.showKeyboard === 'function') {
      try {
        androidBridge.showKeyboard();
        return true;
      } catch (_err) {
        return false;
      }
    }
    return false;
  }

  function hideNativeKeyboard(win) {
    var targetWin = win || (typeof window !== 'undefined' ? window : root);
    var androidBridge = targetWin && targetWin.AndroidTV;
    if (androidBridge && typeof androidBridge.hideKeyboard === 'function') {
      try {
        androidBridge.hideKeyboard();
        return true;
      } catch (_err) {
        return false;
      }
    }
    return false;
  }

  function isValidIpv4(ip) {
    if (typeof ip !== 'string') {
      return false;
    }
    var m = ip.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) {
      return false;
    }
    for (var i = 1; i <= 4; i += 1) {
      var n = Number(m[i]);
      if (n < 0 || n > 255) {
        return false;
      }
    }
    return m[0] !== '0.0.0.0';
  }

  function extractSubnetPrefix(ip) {
    if (!isValidIpv4(ip)) {
      return '';
    }
    var parts = ip.trim().split('.');
    return parts[0] + '.' + parts[1] + '.' + parts[2] + '.';
  }

  function extractConnectedWebOSIp(res) {
    if (!res || typeof res !== 'object') {
      return '';
    }
    var wired = res.wired;
    var wifi = res.wifi;
    if (wired && wired.state === 'connected' && isValidIpv4(wired.ipAddress)) {
      return wired.ipAddress.trim();
    }
    if (wifi && wifi.state === 'connected' && isValidIpv4(wifi.ipAddress)) {
      return wifi.ipAddress.trim();
    }
    if (wired && isValidIpv4(wired.ipAddress)) {
      return wired.ipAddress.trim();
    }
    if (wifi && isValidIpv4(wifi.ipAddress)) {
      return wifi.ipAddress.trim();
    }
    return '';
  }

  function getWebOSLocalIpAsync(win, timeoutMs) {
    var targetWin = win || (typeof window !== 'undefined' ? window : root);
    var limitMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 500;
    var hasServiceReq = Boolean(
      targetWin &&
      targetWin.webOS &&
      targetWin.webOS.service &&
      typeof targetWin.webOS.service.request === 'function'
    );
    var PalmBridgeCtor = targetWin && typeof targetWin.PalmServiceBridge === 'function'
      ? targetWin.PalmServiceBridge
      : null;

    if (!hasServiceReq && !PalmBridgeCtor) {
      return Promise.resolve('');
    }

    return new Promise(function (resolve) {
      var settled = false;
      var timerId = null;

      function finish(ip) {
        if (settled) {
          return;
        }
        settled = true;
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        resolve(isValidIpv4(ip) ? ip.trim() : '');
      }

      timerId = setTimeout(function () {
        finish('');
      }, limitMs);
      if (timerId && typeof timerId.unref === 'function') {
        timerId.unref();
      }

      if (hasServiceReq) {
        try {
          targetWin.webOS.service.request('luna://com.webos.service.connectionmanager', {
            method: 'getStatus',
            parameters: {},
            onSuccess: function (res) {
              finish(extractConnectedWebOSIp(res));
            },
            onFailure: function () {
              finish('');
            }
          });
        } catch (_err) {
          finish('');
        }
        return;
      }

      try {
        var bridge = new PalmBridgeCtor();
        bridge.onservicecallback = function (msg) {
          try {
            var parsed = typeof msg === 'string' ? JSON.parse(msg) : msg;
            finish(extractConnectedWebOSIp(parsed));
          } catch (_parseErr) {
            finish('');
          }
        };
        bridge.call('luna://com.webos.service.connectionmanager/getStatus', '{}');
      } catch (_bridgeErr) {
        finish('');
      }
    });
  }

  function fetchNetworkInfoSubnets(fetchFn, timeoutMs) {
    if (typeof fetchFn !== 'function') {
      return Promise.resolve([]);
    }
    var limitMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 500;
    var hasAbort = typeof AbortController !== 'undefined';
    var controller = hasAbort ? new AbortController() : null;
    var timerId = null;
    var opts = { method: 'GET', cache: 'no-store' };
    if (controller) {
      opts.signal = controller.signal;
    }

    var reqPromise = Promise.resolve().then(function () {
      return fetchFn('/api/network-info', opts);
    });

    var timeoutPromise = new Promise(function (resolve) {
      timerId = setTimeout(function () {
        if (controller) {
          try {
            controller.abort();
          } catch (_err) {
            // Ignore abort errors
          }
        }
        resolve(null);
      }, limitMs);
      if (timerId && typeof timerId.unref === 'function') {
        timerId.unref();
      }
    });

    return Promise.race([reqPromise, timeoutPromise])
      .then(function (res) {
        if (!res || !res.ok || typeof res.json !== 'function') {
          return [];
        }
        return res.json();
      })
      .then(function (data) {
        if (!data || !Array.isArray(data.subnets)) {
          return [];
        }
        var out = [];
        for (var i = 0; i < data.subnets.length; i += 1) {
          var raw = data.subnets[i];
          if (typeof raw === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}\.$/.test(raw.trim())) {
            var clean = raw.trim();
            if (out.indexOf(clean) === -1) {
              out.push(clean);
            }
          }
        }
        return out;
      })
      .catch(function () {
        return [];
      })
      .then(function (subnets) {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        return subnets;
      });
  }

  function getLocalSubnetsAsync(options) {
    var opts = options || {};
    var resolved = resolveEnv(opts);
    var targetWin = resolved.win;
    var targetLoc = resolved.loc;
    var timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 500;
    var fetchFn = typeof opts.fetchFn === 'function'
      ? opts.fetchFn
      : (typeof fetch === 'function' ? fetch : (targetWin && typeof targetWin.fetch === 'function' ? targetWin.fetch.bind(targetWin) : null));
    var prefixes = [];

    function addPrefix(prefix) {
      if (prefix && prefixes.indexOf(prefix) === -1) {
        prefixes.push(prefix);
      }
    }

    // 1. Samsung Tizen synchronous IP via webapis.network.getIp()
    addPrefix(extractSubnetPrefix(getLocalIp(targetWin)));
    if (prefixes.length > 0) {
      return Promise.resolve(prefixes);
    }

    // 2. LG webOS asynchronous IP via Luna connectionmanager service
    var hasWebOSService = Boolean(
      targetWin &&
      ((targetWin.webOS && targetWin.webOS.service && typeof targetWin.webOS.service.request === 'function') ||
       typeof targetWin.PalmServiceBridge === 'function')
    );
    var webosStep = (isWebOS(opts) || hasWebOSService)
      ? getWebOSLocalIpAsync(targetWin, timeoutMs)
      : Promise.resolve('');

    return webosStep.then(function (webosIp) {
      addPrefix(extractSubnetPrefix(webosIp));
      if (prefixes.length > 0) {
        return prefixes;
      }

      // 3. Local LAN HTTP server hint (/api/network-info; skipped on Android TV WebView)
      var isHttp = Boolean(targetLoc && (targetLoc.protocol === 'http:' || targetLoc.protocol === 'https:'));
      if (!opts.isDemo && !isAndroidTV(opts) && isHttp && fetchFn) {
        return fetchNetworkInfoSubnets(fetchFn, timeoutMs).then(function (serverSubnets) {
          for (var i = 0; i < serverSubnets.length; i += 1) {
            addPrefix(serverSubnets[i]);
          }
          return prefixes;
        });
      }

      return prefixes;
    }).catch(function () {
      return prefixes;
    });
  }

  function getLocalIp(win) {
    var targetWin = win || (typeof window !== 'undefined' ? window : root);
    var network = targetWin && targetWin.webapis && targetWin.webapis.network;
    if (network && typeof network.getIp === 'function') {
      try {
        var ip = String(network.getIp() || '').trim();
        if (isValidIpv4(ip)) {
          return ip;
        }
      } catch (_err) {
        // Fall through to Android TV bridge
      }
    }
    var androidBridge = targetWin && targetWin.AndroidTV;
    if (androidBridge && typeof androidBridge.getLocalIp === 'function') {
      try {
        var androidIp = String(androidBridge.getLocalIp() || '').trim();
        if (isValidIpv4(androidIp)) {
          return androidIp;
        }
      } catch (_androidErr) {
        return '';
      }
    }
    return '';
  }

  function getRuntimeDiagnostics(env) {
    var resolved = resolveEnv(env);
    var ua = '';
    try {
      ua = resolved.nav && resolved.nav.userAgent ? String(resolved.nav.userAgent) : '';
    } catch (_err) {
      ua = '';
    }
    var chromeMatch = ua.match(/Chrome\/([\d.]+)/i);
    var platform = detectPlatform(env);
    return {
      platform: platform,
      simulated: Boolean(getQueryPlatformOverride(resolved.loc)),
      userAgent: ua,
      chromeVersion: chromeMatch ? chromeMatch[1] : '',
      hasAbortController: typeof AbortController !== 'undefined',
      hasFlexGap: supportsFlexGap(resolved.win && resolved.win.document ? resolved.win.document : null),
      localIp: getLocalIp(resolved.win)
    };
  }

  var Platform = {
    TIZEN_MEDIA_KEYS: TIZEN_MEDIA_KEYS,
    detectPlatform: detectPlatform,
    getPlatform: getPlatform,
    isTizen: isTizen,
    isAndroidTV: isAndroidTV,
    isWebOS: isWebOS,
    isTv: isTv,
    isDpadOnly: isDpadOnly,
    isSimulatedTizen: isSimulatedTizen,
    isSimulatedAndroidTV: isSimulatedAndroidTV,
    supportsFlexGap: supportsFlexGap,
    applyPlatformClasses: applyPlatformClasses,
    initRemoteKeys: initRemoteKeys,
    isBackKey: isBackKey,
    isHardwareBackKey: isHardwareBackKey,
    isPlayPauseKey: isPlayPauseKey,
    isNextKey: isNextKey,
    isPrevKey: isPrevKey,
    setNativeScreenSaverDisabled: setNativeScreenSaverDisabled,
    exitApp: exitApp,
    showNativeKeyboard: showNativeKeyboard,
    hideNativeKeyboard: hideNativeKeyboard,
    extractSubnetPrefix: extractSubnetPrefix,
    getLocalIp: getLocalIp,
    getWebOSLocalIpAsync: getWebOSLocalIpAsync,
    getLocalSubnetsAsync: getLocalSubnetsAsync,
    getRuntimeDiagnostics: getRuntimeDiagnostics
  };

  root.BluOSTV = root.BluOSTV || {};
  root.BluOSTV.Platform = Platform;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Platform;
  }
})(typeof window !== 'undefined' ? window : globalThis);
