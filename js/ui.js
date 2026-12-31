/**
 * @fileoverview Core DOM UI manager, LG TV keep-awake controller, and stage view renderers.
 *
 * Responsibilities:
 * - Renders Now Playing metadata, progress bar, audio format badge, and Album Mode pill.
 * - Keeps the LG webOS TV display awake via Wake Lock API + silent looping video fallback.
 * - Renders the editorial stage views (Lyrics, Credits, Anecdotes, Album, Tracklist,
 *   Artist, Gallery, Related, and consolidated Artist+Album) with bidirectional Hebrew
 *   support and OLED-safe transitions.
 * - Delegates Settings modal, Showcase Ambient Wings geometry, and Adaptive Color
 *   sampling to `ui-settings.js`, `ui-wings.js`, and `ui-color.js`.
 *
 * Dependencies: `BluOSTV.UIColor`, `BluOSTV.UIWings`, `BluOSTV.UISettings` (loaded first).
 * Exports: `window.BluOSTV.UI` (singleton), `window.BluOSTV.UIManager` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  // ============================================================================
  // 1. DOM Utilities, Hebrew RTL Detection & SVG Helpers
  // ============================================================================

  var VIEW_PANEL_IDS = {
    lyrics: 'view-lyrics',
    credits: 'view-credits',
    anecdotes: 'view-anecdotes',
    album: 'view-album',
    tracklist: 'view-tracklist',
    artist: 'view-artist',
    gallery: 'view-gallery',
    related: 'view-related',
    'artist-album': 'view-artist-album'
  };

  function byId(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  function clearElement(node) {
    if (!node) {
      return;
    }
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  var HEBREW_REGEX = /[\u0590-\u05FF\uFB1D-\uFB4F]/;

  function hasHebrew(text) {
    return typeof text === 'string' && HEBREW_REGEX.test(text);
  }

  function applyTextDirectionAndFont(node, text, dir) {
    if (!node) {
      return;
    }
    var isHeb = hasHebrew(text);
    if (dir) {
      node.setAttribute('dir', dir);
    } else if (isHeb) {
      node.setAttribute('dir', 'auto');
    }
    if (typeof node.removeAttribute === 'function') {
      if (isHeb) {
        node.setAttribute('data-hebrew', 'true');
      } else {
        node.removeAttribute('data-hebrew');
      }
    }
  }

  function el(tag, className, textContent, dir) {
    var node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (textContent !== undefined && textContent !== null) {
      var str = String(textContent);
      node.textContent = str;
      applyTextDirectionAndFont(node, str, dir);
    } else if (dir) {
      node.setAttribute('dir', dir);
    }
    return node;
  }

  function isSafeImageUrl(url) {
    if (typeof url !== 'string') {
      return false;
    }
    var trimmed = url.trim();
    if (!trimmed) {
      return false;
    }
    if (/^\.\/demo-assets\/[a-z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i.test(trimmed)) {
      return true;
    }
    return /^(?:https?:\/\/|data:image\/)/i.test(trimmed);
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

  function isLgTvDevice() {
    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    if (Platform && typeof Platform.isWebOS === 'function') {
      return Platform.isWebOS();
    }
    if (typeof window === 'undefined' || typeof navigator === 'undefined') {
      return false;
    }
    var ua = String(navigator.userAgent || '');
    return (
      /Web0S|webOS|LG Browser|NetCast|SmartTV|LGE/i.test(ua) ||
      typeof window.webOS !== 'undefined' ||
      typeof window.PalmSystem !== 'undefined'
    );
  }

  function isTvDevice() {
    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    if (Platform && typeof Platform.isTv === 'function') {
      return Platform.isTv();
    }
    return isLgTvDevice();
  }

  var TV_SVG_PATHS = {
    prev: ['M6 6h2v12H6zm3.5 6l8.5 6V6z'],
    next: ['M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z'],
    play: ['M8 5v14l11-7z'],
    pause: ['M6 19h4V5H6v14zm8-14v14h4V5h-4z'],
    'vol-down': ['M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z'],
    'vol-up': ['M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z'],
    fullscreen: ['M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z'],
    'exit-fullscreen': ['M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z'],
    showcase: ['M21 3h-6l2.29 2.29-4.58 4.59 1.41 1.41 4.59-4.58L21 9V3zM3 21h6l-2.29-2.29 4.58-4.59-1.41-1.41-4.59 4.58L3 15v6z'],
    'info-views': ['M14 10h6l-2.29-2.29L21 4.41 19.59 3l-3.3 3.29L14 4v6zM10 14H4l2.29 2.29L3 19.59 4.41 21l3.3-3.29L10 20v-6z'],
    settings: ['M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.48.48 0 0 0-.59.22L2.74 8.87a.47.47 0 0 0 .12.61l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.47.47 0 0 0-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z']
  };

  function createTvIconSvg(name) {
    if (typeof document === 'undefined' || !TV_SVG_PATHS[name]) {
      return null;
    }
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    var paths = TV_SVG_PATHS[name];
    for (var i = 0; i < paths.length; i += 1) {
      var p = document.createElementNS(ns, 'path');
      p.setAttribute('d', paths[i]);
      svg.appendChild(p);
    }
    return svg;
  }

  function setButtonIconOrGlyph(targetEl, svgName, fallbackGlyph) {
    if (!targetEl) {
      return;
    }
    if (isTvDevice()) {
      clearElement(targetEl);
      var svg = createTvIconSvg(svgName);
      if (svg) {
        targetEl.appendChild(svg);
        return;
      }
    }
    targetEl.textContent = fallbackGlyph;
  }

  function formatTime(totalSeconds) {
    var sec = Number(totalSeconds);
    if (!Number.isFinite(sec) || sec < 0) {
      return '00:00';
    }
    var whole = Math.floor(sec);
    var hours = Math.floor(whole / 3600);
    var mins = Math.floor((whole % 3600) / 60);
    var remSecs = whole % 60;
    var mm = String(mins).padStart(2, '0');
    var ss = String(remSecs).padStart(2, '0');
    if (hours > 0) {
      return String(hours) + ':' + mm + ':' + ss;
    }
    return mm + ':' + ss;
  }

  function parseSvgSafely(svgString) {
    if (typeof svgString !== 'string' || !svgString.trim() || typeof DOMParser === 'undefined') {
      return null;
    }
    try {
      var parser = new DOMParser();
      var doc = parser.parseFromString(svgString, 'image/svg+xml');
      if (!doc || !doc.documentElement) {
        return null;
      }
      if (doc.documentElement.nodeName.toLowerCase() !== 'svg') {
        return null;
      }
      if (doc.getElementsByTagName('parsererror').length > 0) {
        return null;
      }
      return document.importNode(doc.documentElement, true);
    } catch (_err) {
      return null;
    }
  }

  function createAiSparkleSvg() {
    var svgNs = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('class', 'ai-sparkle-svg');
    var path = document.createElementNS(svgNs, 'path');
    path.setAttribute('d', 'M12 2C12 7.52 16.48 12 22 12C16.48 12 12 16.48 12 22C12 16.48 7.52 12 2 12C7.52 12 12 7.52 12 2Z');
    svg.appendChild(path);
    return svg;
  }

  function stripSourcePrefix(label) {
    return String(label || '').replace(/^source:\s*/i, '').trim();
  }

  function createSourceBadge(label, isAi) {
    var cleanLabel = stripSourcePrefix(label);
    var badgeClass = isAi ? 'source-badge is-ai' : 'source-badge';
    if (!isAi) {
      return el('span', badgeClass, cleanLabel);
    }
    var badge = el('span', badgeClass);
    badge.appendChild(createAiSparkleSvg());
    badge.appendChild(el('span', 'source-badge-text', cleanLabel));
    return badge;
  }

  function createMetaPills(values) {
    var items = [];
    for (var i = 0; i < values.length; i += 1) {
      var v = values[i] !== null && values[i] !== undefined ? String(values[i]).trim() : '';
      if (v && items.indexOf(v) === -1) {
        items.push(v);
      }
    }
    if (items.length === 0) {
      return null;
    }
    var row = el('div', 'meta-pills-row');
    for (var j = 0; j < items.length; j += 1) {
      row.appendChild(el('span', 'meta-pill', items[j]));
    }
    return row;
  }

  function createBannerImage(url, altText) {
    if (!isSafeImageUrl(url)) {
      return null;
    }
    var safeUrl = url.trim();
    var wrap = el('div', 'artist-banner-wrap');

    var backdrop = el('div', 'artist-banner-backdrop');
    backdrop.setAttribute('aria-hidden', 'true');
    var cssSafe = safeUrl.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, '');
    backdrop.style.backgroundImage = 'url("' + cssSafe + '")';
    wrap.appendChild(backdrop);

    var img = el('img', 'artist-banner-img');
    img.alt = altText || '';
    img.decoding = 'async';

    function classifyOrientation() {
      var w = img.naturalWidth || 0;
      var h = img.naturalHeight || 0;
      if (w > 0 && h > 0) {
        var ratio = w / h;
        wrap.classList.toggle('is-portrait', ratio < 1.35);
        wrap.classList.toggle('is-landscape', ratio >= 1.35);
      }
    }

    img.addEventListener('load', classifyOrientation);
    img.addEventListener('error', function () {
      wrap.hidden = true;
    });
    img.src = safeUrl;
    if (img.complete && img.naturalWidth > 0) {
      classifyOrientation();
    }

    wrap.appendChild(img);
    return wrap;
  }

  function formatAiBadge(data, fallbackLabel) {
    if (data && data.isAiGenerated) {
      if ((data.source === 'listenbrainz+gemini' || data.source === 'wikipedia+gemini') && data.sourceLabel) {
        return stripSourcePrefix(data.sourceLabel);
      }
      return 'AI';
    }
    return stripSourcePrefix((data && data.sourceLabel) || fallbackLabel || '');
  }

  // ============================================================================
  // 2. UIManager Constructor, Keep-Awake & Core Control Wiring
  // ============================================================================

  /**
   * Manages all DOM updates, view transitions, and TV browser workarounds.
   * @constructor
   */
  function UIManager() {
    this._handlers = {};
    this._currentArtworkUrl = '';
    this._failedArtworkUrls = {};
    this._liveRadioStationByUrl = Object.create(null);
    this._activeViewId = '';
    this._activeLyricIndex = -1;
    this._lyricLineEls = [];
    this._activeAnecdoteIndex = 0;
    this._anecdoteCardEls = [];
    this._anecdoteDotEls = [];
    this._anecdoteCounterEl = null;
    this._galleryItems = [];
    this._activeGalleryIndex = 0;
    this._galleryDom = null;
    this._galleryCrossfadeToken = 0;
    this._tracklistState = null;
    this._renderedSignatures = {};
    this._viewHeaderSources = {};
    this._transitionCounter = 0;
    this._autoSaveTimer = null;
    this._settingsDirty = false;
    this._apiKeyVerifyTimers = {};
    this._apiKeyVerifyTokens = {};
    this._apiKeyDebugReports = {};
    this._initialViewportHeight = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 0;
    this._keepAwakeActive = false;
    this._keepAwakeTimer = null;
    this._keepAwakeVideo = null;
    this._keepAwakeStream = null;
    this._keepAwakeWakeLock = null;
    this._keepAwakeRetryBound = null;
    this._progressInteractingTimer = null;
    this._lastSignalStatus = null;
    this._lastSignalConnState = null;
    this._signalPathOpen = false;
    this._signalPathOutsideClickBound = null;
    this._playerSwitcherOpen = false;
    this._playerSwitcherOutsideClickBound = null;
    this._playerSwitcherProbeToken = 0;
    this._knownPlayersCount = 0;
    this._initialized = false;
  }

  UIManager.prototype.setKeepScreenAwake = function (active) {
    var wantActive = Boolean(active);
    if (wantActive === this._keepAwakeActive) {
      return;
    }
    this._keepAwakeActive = wantActive;
    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    if (Platform && typeof Platform.setNativeScreenSaverDisabled === 'function') {
      if (Platform.setNativeScreenSaverDisabled(wantActive)) {
        return;
      }
    }
    if (wantActive) {
      this._acquireWakeLock();
      this._startKeepAwakeVideo();
    } else {
      this._stopKeepAwakeVideo();
      this._releaseWakeLock();
    }
  };

  UIManager.prototype._acquireWakeLock = function () {
    var self = this;
    if (typeof navigator === 'undefined' || !navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
      return;
    }
    if (this._keepAwakeWakeLock) {
      return;
    }
    try {
      Promise.resolve(navigator.wakeLock.request('screen'))
        .then(function (sentinel) {
          if (!self._keepAwakeActive) {
            if (sentinel && typeof sentinel.release === 'function') {
              Promise.resolve(sentinel.release()).catch(function () {});
            }
            return;
          }
          self._keepAwakeWakeLock = sentinel;
          if (sentinel && typeof sentinel.addEventListener === 'function') {
            sentinel.addEventListener('release', function () {
              if (self._keepAwakeWakeLock === sentinel) {
                self._keepAwakeWakeLock = null;
              }
            });
          }
        })
        .catch(function () {});
    } catch (_err) {
      // Ignore Wake Lock unsupported/disallowed errors
    }
  };

  UIManager.prototype._releaseWakeLock = function () {
    var sentinel = this._keepAwakeWakeLock;
    this._keepAwakeWakeLock = null;
    if (sentinel && typeof sentinel.release === 'function') {
      try {
        Promise.resolve(sentinel.release()).catch(function () {});
      } catch (_err) {
        // Ignore release errors
      }
    }
  };

  UIManager.prototype._startKeepAwakeVideo = function () {
    var self = this;
    if (typeof document === 'undefined' || !document.body) {
      return;
    }
    if (this._keepAwakeVideo) {
      return;
    }

    try {
      var canvas = document.createElement('canvas');
      canvas.width = 16;
      canvas.height = 16;
      var ctx = canvas.getContext('2d');
      var stream = typeof canvas.captureStream === 'function' ? canvas.captureStream(1) : null;
      if (!ctx || !stream) {
        return;
      }

      var tickBit = 0;
      var drawFrame = function () {
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, 16, 16);
        tickBit = tickBit ? 0 : 1;
        ctx.fillStyle = tickBit ? '#010101' : '#000000';
        ctx.fillRect(0, 0, 1, 1);
      };
      drawFrame();

      var video = document.createElement('video');
      video.id = 'keep-awake-video';
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.autoplay = true;
      video.setAttribute('muted', '');
      video.setAttribute('playsinline', '');
      video.setAttribute('aria-hidden', 'true');
      video.srcObject = stream;

      document.body.insertBefore(video, document.body.firstChild);
      this._keepAwakeVideo = video;
      this._keepAwakeStream = stream;
      this._keepAwakeTimer = setInterval(drawFrame, 1000);
      if (this._keepAwakeTimer && typeof this._keepAwakeTimer.unref === 'function') {
        this._keepAwakeTimer.unref();
      }

      var tryPlay = function () {
        if (!self._keepAwakeActive || self._keepAwakeVideo !== video) {
          return;
        }
        try {
          var playPromise = video.play();
          if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(function () {
              if (!self._keepAwakeRetryBound && typeof document !== 'undefined') {
                self._keepAwakeRetryBound = function () {
                  self._unbindKeepAwakeRetry();
                  tryPlay();
                };
                document.addEventListener('pointerdown', self._keepAwakeRetryBound, { once: true });
                document.addEventListener('keydown', self._keepAwakeRetryBound, { once: true });
              }
            });
          }
        } catch (_err) {
          // Ignore autoplay restriction errors
        }
      };

      tryPlay();
    } catch (_err) {
      this._stopKeepAwakeVideo();
    }
  };

  UIManager.prototype._unbindKeepAwakeRetry = function () {
    if (this._keepAwakeRetryBound && typeof document !== 'undefined') {
      document.removeEventListener('pointerdown', this._keepAwakeRetryBound);
      document.removeEventListener('keydown', this._keepAwakeRetryBound);
    }
    this._keepAwakeRetryBound = null;
  };

  UIManager.prototype._stopKeepAwakeVideo = function () {
    this._unbindKeepAwakeRetry();
    if (this._keepAwakeTimer !== null) {
      clearInterval(this._keepAwakeTimer);
      this._keepAwakeTimer = null;
    }
    if (this._keepAwakeVideo) {
      try {
        this._keepAwakeVideo.pause();
      } catch (_err) {
        // Ignore pause errors
      }
      try {
        this._keepAwakeVideo.srcObject = null;
      } catch (_err2) {
        // Ignore srcObject reset errors
      }
      if (this._keepAwakeVideo.parentNode) {
        this._keepAwakeVideo.parentNode.removeChild(this._keepAwakeVideo);
      }
      this._keepAwakeVideo = null;
    }
    if (this._keepAwakeStream && typeof this._keepAwakeStream.getTracks === 'function') {
      var tracks = this._keepAwakeStream.getTracks();
      for (var i = 0; i < tracks.length; i += 1) {
        try {
          tracks[i].stop();
        } catch (_err3) {
          // Ignore track stop errors
        }
      }
    }
    this._keepAwakeStream = null;
  };

  UIManager.prototype.init = function (handlers) {
    this._handlers = handlers || {};
    if (this._initialized) {
      return;
    }
    this._initialized = true;
    this._initialViewportHeight = (typeof window !== 'undefined' && window.innerHeight > 0) ? window.innerHeight : 0;
    this._initDeviceVisuals();
    this._bindCoreControls();
    this._bindSettingsDialog();
    if (typeof this._bindOnboardingDialog === 'function') {
      this._bindOnboardingDialog();
    }
    this.applyTvSafeArea(
      typeof this._handlers.getSettings === 'function' ? this._handlers.getSettings() : null
    );
    this.updateClock();
  };

  UIManager.prototype._initDeviceVisuals = function () {
    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    if (Platform && typeof Platform.applyPlatformClasses === 'function' && typeof document !== 'undefined') {
      Platform.applyPlatformClasses(document);
    } else if (isLgTvDevice() && typeof document !== 'undefined' && document.body) {
      document.body.classList.add('is-lg-tv');
    }
    if (!isTvDevice()) {
      return;
    }
    var prevSpan = document.querySelector('#btn-prev span');
    var nextSpan = document.querySelector('#btn-next span');
    var volDownSpan = document.querySelector('#btn-vol-down span');
    var volUpSpan = document.querySelector('#btn-vol-up span');
    setButtonIconOrGlyph(prevSpan, 'prev', '\u23EE');
    setButtonIconOrGlyph(nextSpan, 'next', '\u23ED');
    setButtonIconOrGlyph(volDownSpan, 'vol-down', '\uD83D\uDD09');
    setButtonIconOrGlyph(volUpSpan, 'vol-up', '\uD83D\uDD0A');
    setButtonIconOrGlyph(byId('play-pause-glyph'), 'play', '\u25B6');
    setButtonIconOrGlyph(document.querySelector('#btn-cycle-toggle .btn-icon'), 'pause', '\u23F8');
    setButtonIconOrGlyph(document.querySelector('#btn-showcase-toggle .btn-icon'), 'showcase', '\u2922');
    setButtonIconOrGlyph(byId('fullscreen-glyph'), 'fullscreen', '\u26F6');
    setButtonIconOrGlyph(byId('settings-glyph'), 'settings', '\u2699\uFE0E');
  };

  UIManager.prototype._detectFullscreenState = function () {
    if (typeof document !== 'undefined') {
      if (
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.webkitIsFullScreen ||
        document.mozFullScreenElement
      ) {
        return true;
      }
    }
    if (typeof window !== 'undefined') {
      try {
        if (typeof window.matchMedia === 'function' &&
            window.matchMedia('(display-mode: fullscreen)').matches) {
          return true;
        }
      } catch (_err) {
        // Ignore matchMedia errors
      }
      if (this._initialViewportHeight > 0 && window.innerHeight >= this._initialViewportHeight + 40) {
        return true;
      }
    }
    return false;
  };

  UIManager.prototype.applyTvSafeArea = function (_settings) {
    if (typeof document === 'undefined' || !document.documentElement) {
      return;
    }
    var isFs = this._detectFullscreenState();
    var isFileOrigin = typeof window !== 'undefined' && window.location && window.location.protocol === 'file:';
    var offsetPx = 0;

    document.documentElement.style.setProperty('--tv-top-safe-offset', String(offsetPx) + 'px');
    if (typeof window !== 'undefined' && window.innerHeight > 0) {
      document.documentElement.style.setProperty('--app-height', String(window.innerHeight) + 'px');
    }

    if (isLgTvDevice() && !isFileOrigin && !isFs && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      try {
        if (window.scrollY < 1) {
          window.scrollTo(0, 1);
        }
      } catch (_err) {
        // Ignore scroll errors
      }
    }

    var fsBtn = byId('btn-fullscreen');
    if (fsBtn) {
      var Platform = root.BluOSTV && root.BluOSTV.Platform;
      var isStandaloneTvApp = Boolean(
        isFileOrigin ||
        (Platform && typeof Platform.isTizen === 'function' && Platform.isTizen()) ||
        (Platform && typeof Platform.isAndroidTV === 'function' && Platform.isAndroidTV())
      );
      var canFs = Boolean(
        !isStandaloneTvApp &&
        (
          typeof document.documentElement.requestFullscreen === 'function' ||
          typeof document.documentElement.webkitRequestFullscreen === 'function'
        )
      );
      fsBtn.hidden = !canFs;
      fsBtn.setAttribute('aria-label', isFs ? 'Exit fullscreen' : 'Enter fullscreen');
      fsBtn.setAttribute('title', isFs ? 'Exit Fullscreen' : 'Enter Fullscreen');
      setButtonIconOrGlyph(byId('fullscreen-glyph'), isFs ? 'exit-fullscreen' : 'fullscreen', '\u26F6');
    }

    this.syncNowPlayingLayout();
  };

  UIManager.prototype.syncNowPlayingLayout = function () {
    if (typeof document === 'undefined') {
      return;
    }
    var panel = byId('now-playing-panel');
    if (!panel || !panel.clientHeight || !panel.clientWidth) {
      return;
    }
    var artworkFrame = panel.querySelector('.artwork-frame');
    if (!artworkFrame) {
      return;
    }

    var trackMeta = panel.querySelector('.track-meta');
    var progressSec = panel.querySelector('.progress-section');
    var controlsStrip = panel.querySelector('.controls-strip');

    var panelHeight = panel.clientHeight;
    var panelWidth = panel.clientWidth;
    var metaH = trackMeta ? trackMeta.offsetHeight : 0;
    var progH = progressSec ? progressSec.offsetHeight : 0;
    var ctrlH = controlsStrip ? controlsStrip.offsetHeight : 0;

    var isShowcase = Boolean(document.body && document.body.classList.contains('mode-showcase'));
    var gapCount = (metaH > 0 ? 1 : 0) + (progH > 0 ? 1 : 0) + (ctrlH > 0 ? 1 : 0);
    var gapPx = Math.round(Math.max(10, Math.min(18, panelHeight * 0.016)));
    var availableArtH = panelHeight - metaH - progH - ctrlH - (gapCount * gapPx);
    var maxArtPx = isShowcase ? 680 : 620;
    var artDim = Math.round(Math.max(140, Math.min(panelWidth, availableArtH, maxArtPx)));

    artworkFrame.style.setProperty('--art-dim', String(artDim) + 'px');
    artworkFrame.style.width = String(artDim) + 'px';
    artworkFrame.style.height = String(artDim) + 'px';
  };

  UIManager.prototype.toggleFullscreen = function () {
    var self = this;
    if (typeof document === 'undefined' || !document.documentElement) {
      return;
    }
    var isFs = this._detectFullscreenState();
    var scheduleCheck = function () {
      setTimeout(function () {
        self.applyTvSafeArea();
      }, 150);
    };
    try {
      if (isFs) {
        var exitFn = document.exitFullscreen || document.webkitExitFullscreen;
        if (typeof exitFn === 'function') {
          Promise.resolve(exitFn.call(document)).catch(function () {}).finally(scheduleCheck);
        }
      } else {
        var reqFn = document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen;
        if (typeof reqFn === 'function') {
          Promise.resolve(reqFn.call(document.documentElement)).catch(function () {}).finally(scheduleCheck);
        }
      }
    } catch (_err) {
      // Ignore fullscreen denial errors
    }
  };

  UIManager.prototype._bindCoreControls = function () {
    var self = this;

    function bindClick(id, fn) {
      var node = byId(id);
      if (node) {
        node.addEventListener('click', fn);
      }
    }

    bindClick('btn-cycle-toggle', function () {
      if (typeof self._handlers.onToggleCycle === 'function') {
        self._handlers.onToggleCycle();
      }
    });
    bindClick('btn-showcase-toggle', function () {
      if (typeof self._handlers.onToggleShowcase === 'function') {
        self._handlers.onToggleShowcase();
      }
    });
    bindClick('btn-fullscreen', function () {
      self.toggleFullscreen();
    });

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      var onFsChange = function () {
        self.applyTvSafeArea();
      };
      document.addEventListener('fullscreenchange', onFsChange);
      document.addEventListener('webkitfullscreenchange', onFsChange);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', function () {
        if (self._initialViewportHeight === 0 || window.innerHeight < self._initialViewportHeight) {
          self._initialViewportHeight = window.innerHeight;
        }
        self.applyTvSafeArea();
      });
    }

    var settingsBtn = byId('btn-settings');
    if (settingsBtn) {
      var lastSettingsPointerDownAt = 0;
      settingsBtn.addEventListener('pointerdown', function () {
        lastSettingsPointerDownAt = Date.now();
      });
      settingsBtn.addEventListener('click', function (event) {
        var byPointer = Boolean((event && event.detail > 0) || (Date.now() - lastSettingsPointerDownAt < 1000));
        self.openSettingsModal({ openedByPointer: byPointer });
      });
    }

    var connPill = byId('connection-pill');
    if (connPill) {
      connPill.addEventListener('click', function (event) {
        var isErr = Boolean(connPill.classList && connPill.classList.contains('is-error'));
        var known = typeof self._handlers.getKnownPlayers === 'function'
          ? (self._handlers.getKnownPlayers() || [])
          : [];
        if (isErr && known.length === 0) {
          var byPointer = Boolean(event && event.detail > 0);
          self.openSettingsModal({ openedByPointer: byPointer });
          return;
        }
        var switcherPopover = byId('player-switcher-popover');
        if (!switcherPopover) {
          return;
        }
        if (supportsNativePopover(switcherPopover)) {
          // Native popovertarget handles toggling; skip duplicate manual toggle.
          return;
        }
        if (self.isPlayerSwitcherOpen()) {
          self.closePlayerSwitcherPopover();
        } else {
          self.openPlayerSwitcherPopover();
        }
      });
    }

    bindClick('btn-play-pause', function () {
      if (typeof self._handlers.onPlayPause === 'function') {
        self._handlers.onPlayPause();
      }
    });
    bindClick('btn-prev', function () {
      if (typeof self._handlers.onPrevious === 'function') {
        self._handlers.onPrevious();
      }
    });
    bindClick('btn-next', function () {
      if (typeof self._handlers.onNext === 'function') {
        self._handlers.onNext();
      }
    });
    bindClick('btn-vol-down', function () {
      if (typeof self._handlers.onVolumeStep === 'function') {
        self._handlers.onVolumeStep(-3);
      }
    });
    bindClick('btn-vol-up', function () {
      if (typeof self._handlers.onVolumeStep === 'function') {
        self._handlers.onVolumeStep(3);
      }
    });

    var progressBar = byId('progress-bar');
    if (progressBar) {
      progressBar.addEventListener('pointerdown', function () {
        self.triggerProgressInteraction();
      });
      progressBar.addEventListener('keydown', function () {
        self.triggerProgressInteraction();
      });
      progressBar.addEventListener('click', function (event) {
        self.triggerProgressInteraction();
        if (typeof self._handlers.onSeekPercent !== 'function') {
          return;
        }
        var rect = progressBar.getBoundingClientRect();
        if (!rect || rect.width <= 0) {
          return;
        }
        var ratio = (event.clientX - rect.left) / rect.width;
        ratio = Math.max(0, Math.min(1, ratio));
        self._handlers.onSeekPercent(ratio);
      });
    }

    var artworkImg = byId('track-artwork');
    if (artworkImg) {
      artworkImg.addEventListener('error', function () {
        if (self._currentArtworkUrl) {
          self._failedArtworkUrls[self._currentArtworkUrl] = true;
        }
        self._applyArtwork('');
      });
    }

    var nowPlayingPanel = byId('now-playing-panel');
    if (nowPlayingPanel) {
      nowPlayingPanel.addEventListener('click', function (event) {
        if (typeof document === 'undefined' || !document.body || !document.body.classList || !document.body.classList.contains('is-exploring')) {
          return;
        }
        var tgt = event && event.target;
        if (tgt && typeof tgt.closest === 'function') {
          if (tgt.closest('#transport-controls') || tgt.closest('#volume-controls') || tgt.closest('#progress-bar') || tgt.closest('button')) {
            return;
          }
        }
        if (typeof self._handlers.onExitExploreToLive === 'function') {
          self._handlers.onExitExploreToLive();
        }
      });
    }

    this._bindSignalPathPopover();
    this._bindPlayerSwitcherPopover();
  };

  // Settings and Onboarding modal methods are attached from js/ui-settings.js and js/ui-onboarding.js.

  UIManager.prototype.isAnyModalOpen = function () {
    return Boolean(
      (typeof this.isSettingsOpen === 'function' && this.isSettingsOpen()) ||
      (typeof this.isOnboardingOpen === 'function' && this.isOnboardingOpen())
    );
  };

  UIManager.prototype.updateClock = function () {
    var now = new Date();
    var hh = String(now.getHours()).padStart(2, '0');
    var mm = String(now.getMinutes()).padStart(2, '0');
    var text = hh + ':' + mm;

    var headerClock = byId('header-clock');
    if (headerClock) {
      headerClock.textContent = text;
    }
    var saverClock = byId('screensaver-clock');
    if (saverClock) {
      saverClock.textContent = text;
    }
  };

  UIManager.prototype.renderConnectionState = function (connState) {
    var st = connState || {};
    this._lastSignalConnState = connState || null;
    if (this.isSignalPathOpen()) {
      this.renderSignalPathPopover(this._lastSignalStatus, this._lastSignalConnState);
    }
    var pill = byId('connection-pill');
    var nameEl = byId('connection-player-name');
    var textEl = byId('connection-status-text');
    if (!pill || !nameEl || !textEl) {
      return;
    }

    var sepEl = pill.querySelector ? pill.querySelector('.pill-sep') : null;
    pill.classList.remove('is-connected', 'is-searching', 'is-error', 'is-demo');
    if (pill.style) {
      pill.style.cursor = '';
    }
    pill.title = '';
    var playerName = st.playerName || 'BluOS';
    nameEl.textContent = playerName;

    if (st.state === 'connected') {
      pill.classList.add('is-connected');
      textEl.textContent = '';
      textEl.hidden = true;
      if (sepEl) {
        sepEl.hidden = true;
      }
      pill.setAttribute('aria-label', playerName + ' connected');
      if (typeof this.updateConnectionPillSwitcherState === 'function') {
        var countConnected = typeof this._handlers.getKnownPlayers === 'function'
          ? (this._handlers.getKnownPlayers() || []).length
          : this._knownPlayersCount;
        this.updateConnectionPillSwitcherState(countConnected);
      }
      return;
    }

    if (sepEl) {
      sepEl.hidden = false;
    }
    textEl.hidden = false;
    pill.removeAttribute('aria-label');

    if (st.state === 'demo') {
      pill.classList.add('is-demo');
      textEl.textContent = 'Demo Mode';
    } else if (st.state === 'searching') {
      pill.classList.add('is-searching');
      textEl.textContent = st.message || 'Searching for BluOS Player on LAN...';
    } else if (st.state === 'connecting') {
      pill.classList.add('is-searching');
      textEl.textContent = st.message || 'Connecting...';
    } else if (st.state === 'error') {
      pill.classList.add('is-error');
      textEl.textContent = st.message || 'Player unreachable';
      if (st.reason === 'not_found' || st.reason === 'unconfigured') {
        if (pill.style) {
          pill.style.cursor = 'pointer';
        }
        pill.title = 'Click to open Settings';
        if (!this._lastSignalStatus || !this._lastSignalStatus.title) {
          var artistHintEl = byId('track-artist');
          if (artistHintEl) {
            artistHintEl.textContent = 'Player not found on LAN \u2014 open Settings (\u2699) to enter your BluOS IP';
          }
        }
      }
    } else {
      pill.classList.add('is-searching');
      textEl.textContent = st.message || 'Idle';
    }
    if (typeof this.updateConnectionPillSwitcherState === 'function') {
      var countOther = typeof this._handlers.getKnownPlayers === 'function'
        ? (this._handlers.getKnownPlayers() || []).length
        : this._knownPlayersCount;
      this.updateConnectionPillSwitcherState(countOther);
    }
  };

  UIManager.prototype.renderAlbumSessionBadge = function (snapshot) {
    var badge = byId('album-mode-badge');
    var textEl = byId('album-mode-text');
    if (!badge || !textEl) {
      return;
    }
    var isActive = Boolean(snapshot && snapshot.active);
    badge.hidden = !isActive;
    if (!isActive) {
      if (typeof badge.removeAttribute === 'function') {
        badge.removeAttribute('data-tier');
        badge.removeAttribute('title');
      }
      textEl.textContent = '';
      textEl.hidden = true;
      return;
    }

    var label = '';
    if (snapshot.albumTrackNumber && snapshot.albumTotalTracks) {
      label = String(snapshot.albumTrackNumber) + '/' + String(snapshot.albumTotalTracks);
    } else if (snapshot.trackIndexInSession >= 2) {
      label = '#' + String(snapshot.trackIndexInSession);
    } else if (snapshot.albumTrackNumber) {
      label = '#' + String(snapshot.albumTrackNumber);
    }
    textEl.textContent = label;
    textEl.hidden = !label;

    var tier = snapshot.tier ? String(snapshot.tier) : '';
    if (typeof badge.setAttribute === 'function') {
      badge.setAttribute('data-tier', tier);
      var reason = snapshot.lastDecision && snapshot.lastDecision.reason ? String(snapshot.lastDecision.reason) : '';
      var tooltip = label ? ('Album Mode \u2022 ' + label) : 'Album Mode';
      badge.setAttribute('aria-label', tooltip);
      badge.setAttribute('title', reason ? (tooltip + ' (' + tier + ': ' + reason + ')') : tooltip);
    }
  };

  function classifyImageFraming(width, height, targetRatio, allowCrop) {
    var w = Number(width) || 0;
    var h = Number(height) || 0;
    if (w <= 0 || h <= 0) {
      return { ratio: targetRatio, useMatteContain: !allowCrop };
    }
    var ratio = w / h;
    var minMatch = targetRatio * 0.85;
    var maxMatch = targetRatio * 1.18;
    var matched = Boolean(allowCrop !== false && ratio >= minMatch && ratio <= maxMatch);
    return {
      ratio: ratio,
      useMatteContain: !matched
    };
  }

  function preloadImageCandidate(url, minW, minH, customPreloadFn) {
    var safeUrl = isSafeImageUrl(url) ? url.trim() : '';
    if (!safeUrl) {
      return Promise.resolve({ ok: false, reason: 'unsafe_or_empty_url', url: '' });
    }
    if (typeof customPreloadFn === 'function') {
      return Promise.resolve(customPreloadFn(safeUrl));
    }
    if (typeof Image === 'undefined') {
      return Promise.resolve({ ok: true, url: safeUrl, width: 1000, height: 1000 });
    }
    return new Promise(function (resolve) {
      var img = new Image();
      var settled = false;
      function finish(result) {
        if (settled) return;
        settled = true;
        resolve(result);
      }
      img.decoding = 'async';
      img.onload = function () {
        var finishDims = function () {
          var w = img.naturalWidth || 0;
          var h = img.naturalHeight || 0;
          if ((minW > 0 && w < minW) || (minH > 0 && h < minH)) {
            finish({ ok: false, reason: 'below_min_resolution', url: safeUrl, width: w, height: h });
            return;
          }
          finish({ ok: true, url: safeUrl, width: w, height: h });
        };
        if (typeof img.decode === 'function') {
          Promise.resolve(img.decode()).then(finishDims, finishDims);
        } else {
          finishDims();
        }
      };
      img.onerror = function () {
        finish({ ok: false, reason: 'load_error', url: safeUrl });
      };
      img.src = safeUrl;
    });
  }

  function setCssBackgroundUrl(node, url) {
    if (!node) return;
    if (!url) {
      node.style.backgroundImage = '';
      if (node.classList && typeof node.classList.remove === 'function') {
        node.classList.remove('has-image');
      }
      return;
    }
    var cssSafe = url.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, '');
    node.style.backgroundImage = 'url("' + cssSafe + '")';
    if (node.classList && typeof node.classList.add === 'function') {
      node.classList.add('has-image');
    }
  }

  UIManager.prototype._applyArtwork = function (url) {
    var safeUrl = isSafeImageUrl(url) ? url.trim() : '';
    if (safeUrl && this._failedArtworkUrls && this._failedArtworkUrls[safeUrl]) {
      safeUrl = '';
    }
    if (safeUrl === this._currentArtworkUrl && safeUrl !== '') {
      return;
    }
    this._currentArtworkUrl = safeUrl;

    var primaryEl = byId('track-artwork');
    var fallbackEl = byId('track-artwork-fallback');
    var backdropEl = byId('ambient-backdrop-image');

    if (!safeUrl) {
      if (primaryEl) {
        if (typeof primaryEl.removeAttribute === 'function') primaryEl.removeAttribute('src');
        primaryEl.hidden = true;
      }
      if (fallbackEl) fallbackEl.hidden = false;
      if (backdropEl) {
        backdropEl.style.backgroundImage = '';
        if (backdropEl.classList) backdropEl.classList.remove('is-visible');
      }
      return;
    }

    if (fallbackEl) fallbackEl.hidden = true;
    var cssSafe = safeUrl.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, '');
    if (backdropEl) {
      backdropEl.style.backgroundImage = 'url("' + cssSafe + '")';
      if (backdropEl.classList) backdropEl.classList.add('is-visible');
    }
    if (primaryEl) {
      primaryEl.src = safeUrl;
      primaryEl.hidden = false;
    }
  };

  // Showcase Ambient Wings geometry & transitions are attached from js/ui-wings.js.

  // ============================================================================
  // 3. Now Playing Panel, Playback Progress & OLED Motion Controls
  // ============================================================================

  function isNonTrackInputStatus(status) {
    var s = status || {};
    var Metadata = root.BluOSTV && root.BluOSTV.Metadata;
    if (Metadata && typeof Metadata.isNonTrackInput === 'function') {
      return Boolean(Metadata.isNonTrackInput(s));
    }
    var artist = String(s.artist || s.title2 || '').trim();
    var album = String(s.album || s.title3 || '').trim();
    if (artist || album) {
      return false;
    }
    var service = String(s.service || '').trim();
    var streamUrl = String(s.streamUrl || '').trim();
    var title = String(s.title || s.name || s.title1 || '').trim();
    if (/^capture$/i.test(service) || /^capture:/i.test(streamUrl)) {
      return true;
    }
    return /^(?:hdmi(?:\s*(?:e?arc|arc|in(?:put)?|\d+))?|e?arc|arc|optical(?:\s*(?:in(?:put)?|\d+))?|toslink|s\/?pdif|spdif|coax(?:ial)?(?:\s*(?:in(?:put)?|\d+))?|line[\s-]*(?:in(?:put)?|\d+)?|analog(?:\s*(?:in(?:put)?|\d+))?|aux(?:iliary)?(?:\s*(?:in(?:put)?|\d+))?|phono(?:\s*(?:in(?:put)?))?|tv(?:\s*(?:audio|sound|in(?:put)?))?|usb\s*(?:audio|dac|in(?:put)?)|bluetooth(?:\s*(?:audio|in(?:put)?))?|airplay|spotify\s*connect|tidal\s*connect|roon\s*ready)$/i.test(title);
  }

  function getNonTrackInputSubtitle(status) {
    var s = status || {};
    var title = String(s.title || s.name || s.title1 || '').trim();
    var service = String(s.service || '').trim();
    if (/\b(?:hdmi|e?arc|arc|tv)\b/i.test(title)) {
      return 'TV Audio Input';
    }
    if (/^bluetooth/i.test(title) || /^bluetooth$/i.test(service)) {
      return 'Bluetooth Audio Input';
    }
    if (/^airplay/i.test(title) || /^airplay$/i.test(service)) {
      return 'AirPlay Audio Input';
    }
    return 'External Audio Input';
  }

  UIManager.prototype._resolveLiveRadioBadgeStation = function (status) {
    var s = status || {};
    if (!this._liveRadioStationByUrl) {
      this._liveRadioStationByUrl = Object.create(null);
    }
    var rawStation = s.station ? String(s.station).trim() : '';
    var urlKey = s.streamUrl ? String(s.streamUrl).trim().toLowerCase() : '';
    if (!rawStation) {
      return (urlKey && this._liveRadioStationByUrl[urlKey]) ? this._liveRadioStationByUrl[urlKey] : '';
    }
    var match = /\s+(?:-|\u2013|\u2014|\|)\s+/.exec(rawStation);
    if (!match) {
      if (urlKey) {
        this._liveRadioStationByUrl[urlKey] = rawStation;
      }
      return rawStation;
    }
    if (urlKey && this._liveRadioStationByUrl[urlKey]) {
      return this._liveRadioStationByUrl[urlKey];
    }
    return rawStation.slice(0, match.index).trim() || rawStation;
  };

  UIManager.prototype.renderNowPlaying = function (status, metadata, settings) {
    var s = status || {};
    this._lastSignalStatus = status || null;
    var meta = metadata || {};
    var cfg = settings || {};
    var bluosCfg = cfg.bluos || {};
    var nonTrackInput = isNonTrackInputStatus(s) || Boolean(meta && meta.isNonTrackInput);

    if (typeof document !== 'undefined' && document.body && document.body.classList) {
      document.body.classList.toggle('is-non-track-input', nonTrackInput);
    }

    var titleEl = byId('track-title');
    var artistEl = byId('track-artist');
    var albumEl = byId('track-album');

    var title = s.title || (meta.track && meta.track.title) || 'Waiting for Playback';
    var hasDemoMode = Boolean(root.BluOSTV && root.BluOSTV.MockBluOS);
    var idleSubtitle = hasDemoMode
      ? 'Connect a BluOS player or enable Demo Mode'
      : 'Connect a BluOS player in Settings';
    var isLiveRadio = Boolean(s.isLiveRadio || (meta.track && meta.track.isLiveRadio));
    var hasActivePlaybackTitle = Boolean(
      isLiveRadio || (s.title && (s.state === 'play' || s.state === 'stream' || s.state === 'connecting'))
    );
    var artist = s.artist || (meta.track && meta.track.artist) ||
      (nonTrackInput ? getNonTrackInputSubtitle(s) : (hasActivePlaybackTitle ? '' : idleSubtitle));
    var album = s.album || (meta.track && meta.track.album) || '';
    var year = s.year || (meta.album && meta.album.year) || '';

    if (titleEl) {
      titleEl.textContent = title;
      applyTextDirectionAndFont(titleEl, title);
    }
    if (artistEl) {
      artistEl.textContent = artist;
      applyTextDirectionAndFont(artistEl, artist);
      artistEl.hidden = !artist;
    }
    if (albumEl) {
      var albumLabel = album ? (year ? album + ' (' + year + ')' : album) : (year || '');
      albumEl.textContent = albumLabel;
      applyTextDirectionAndFont(albumEl, albumLabel);
      albumEl.hidden = !albumLabel;
    }

    var artUrl = (meta.coverArt && meta.coverArt.url) || s.image || '';
    this._applyArtwork(artUrl);

    var formatBadge = byId('audio-format-badge');
    var serviceEl = byId('audio-service-name');
    var qualityEl = byId('audio-quality-text');
    if (formatBadge && serviceEl && qualityEl) {
      var serviceText = s.service ? String(s.service).trim() : '';
      var stationText = isLiveRadio
        ? this._resolveLiveRadioBadgeStation(s)
        : (s.station ? String(s.station).trim() : '');
      if (serviceText && stationText && serviceText.toLowerCase() !== stationText.toLowerCase()) {
        serviceText = serviceText + ' \u2014 ' + stationText;
      } else if (!serviceText && stationText) {
        serviceText = stationText;
      }
      var qualityText = s.quality ? String(s.quality).trim() : '';
      if (!serviceText && !qualityText) {
        formatBadge.hidden = true;
        this.closeSignalPathPopover();
      } else {
        serviceEl.textContent = serviceText || qualityText;
        qualityEl.textContent = serviceText && qualityText ? qualityText : '';
        var sep = formatBadge.querySelector('.pill-sep');
        if (sep) {
          sep.hidden = !(serviceText && qualityText);
        }
        formatBadge.hidden = false;
        if (this.isSignalPathOpen()) {
          this.renderSignalPathPopover(this._lastSignalStatus, this._lastSignalConnState);
        }
      }
    }

    var demoBadge = byId('demo-badge');
    if (demoBadge) {
      demoBadge.hidden = !(cfg.demo && cfg.demo.enabled);
    }

    var transportEl = byId('transport-controls');
    if (transportEl) {
      transportEl.hidden = bluosCfg.enablePlaybackControls === false;
    }

    var hideSkipBtns = Boolean(nonTrackInput && s.canMovePlayback === false);
    var prevBtn = byId('btn-prev');
    var nextBtn = byId('btn-next');
    if (prevBtn) {
      prevBtn.hidden = hideSkipBtns;
    }
    if (nextBtn) {
      nextBtn.hidden = hideSkipBtns;
    }

    var playBtn = byId('btn-play-pause');
    var playGlyph = byId('play-pause-glyph');
    var isPlaying = s.state === 'play' || s.state === 'stream';
    if (playGlyph) {
      setButtonIconOrGlyph(playGlyph, isPlaying ? 'pause' : 'play', isPlaying ? '\u23F8' : '\u25B6');
    }
    if (playBtn) {
      playBtn.setAttribute('aria-label', isPlaying ? 'Pause playback' : 'Play');
    }

    var volControls = byId('volume-controls');
    var volValue = byId('volume-value');
    if (volControls) {
      volControls.hidden = bluosCfg.enableVolumeControls === false;
    }
    if (volValue) {
      if (s.mute) {
        volValue.textContent = 'MUTED';
      } else if (typeof s.volume === 'number' && Number.isFinite(s.volume)) {
        volValue.textContent = String(Math.round(s.volume)) + '%';
      } else {
        volValue.textContent = '--%';
      }
    }

    this._isLiveStreamMode = Boolean(isLiveRadio && !(Number(s.totlen) > 0));
    this._hideProgressSection = Boolean(nonTrackInput && !(Number(s.totlen) > 0));
    this.updateProgress(s.secs || 0, s.totlen || 0, s.canSeek);
    this.syncNowPlayingLayout();
  };

  function supportsNativePopover(node) {
    return Boolean(
      typeof HTMLElement !== 'undefined' &&
      Object.prototype.hasOwnProperty.call(HTMLElement.prototype, 'popover') &&
      node &&
      typeof node.showPopover === 'function' &&
      typeof node.hidePopover === 'function'
    );
  }

  function formatSampleRateKhz(hzNum) {
    var khz = hzNum / 1000;
    return String(Math.round(khz * 10) / 10) + ' kHz';
  }

  function formatQualityTierLabel(quality) {
    var q = String(quality || '').trim();
    if (!q) {
      return '';
    }
    var lower = q.toLowerCase();
    var map = {
      cd: 'CD',
      hd: 'Hi-Res',
      mqa: 'MQA',
      mqaauthored: 'MQA Authored',
      dolbyaudio: 'Dolby Audio',
      normal: 'Standard'
    };
    if (Object.prototype.hasOwnProperty.call(map, lower)) {
      return map[lower];
    }
    if (/^\d+$/.test(q)) {
      var bps = Number(q);
      if (Number.isFinite(bps) && bps >= 1000) {
        return String(Math.round(bps / 1000)) + ' kbps';
      }
    }
    return q;
  }

  function formatSignalSourceNode(status) {
    var s = status || {};
    var service = String(s.service || '').trim();
    var station = String(s.station || '').trim();
    var title = String(s.title || s.name || s.title1 || '').trim();
    var streamUrl = String(s.streamUrl || '').trim();
    var captureInput = isNonTrackInputStatus(s) || /^capture$/i.test(service) || /^capture:/i.test(streamUrl);

    var label;
    if (captureInput) {
      label = title || 'Capture Input';
    } else if (/^tidal\s*connect$/i.test(service)) {
      label = 'TIDAL Connect';
    } else if (/^tidal$/i.test(service)) {
      label = 'TIDAL';
    } else {
      label = service || 'BluOS';
    }

    var sub;
    if (captureInput) {
      sub = 'Local capture input';
    } else if (/connect/i.test(service) || /^(?:tidal|spotify)connect:/i.test(streamUrl)) {
      sub = 'Direct stream';
    } else if (/airplay/i.test(service) || /airplay/i.test(title)) {
      sub = 'AirPlay stream';
    } else if (/bluetooth/i.test(service) || /bluetooth/i.test(title)) {
      sub = 'Bluetooth stream';
    } else if (station && station.toLowerCase() !== label.toLowerCase()) {
      sub = (s.state === 'stream' && streamUrl) ? (station + ' \u2022 Network stream') : station;
    } else if (s.state === 'stream' && streamUrl) {
      sub = 'Network stream';
    } else {
      sub = 'BluOS queue';
    }

    return { dot: 'active', label: label, sub: sub };
  }

  function formatSignalStreamNode(status) {
    var s = status || {};
    var rawFmt = String(s.streamFormat || '').trim();
    var quality = String(s.quality || '').trim();
    var service = String(s.service || '').trim();
    var captureInput = isNonTrackInputStatus(s) || /^capture$/i.test(service);

    var tierLabel = formatQualityTierLabel(quality);
    var tierIsFullSpec = /\d/.test(tierLabel) && /(?:khz|bit|kbps|kb\/s)/i.test(tierLabel);

    if (rawFmt) {
      var pcmMatch = /^([A-Za-z0-9._-]+)\s+(\d{4,7})\/(\d{1,2})\/(\d{1,2})$/.exec(rawFmt);
      if (pcmMatch) {
        var codec = pcmMatch[1].toUpperCase();
        var rate = formatSampleRateKhz(Number(pcmMatch[2]));
        var bits = pcmMatch[3] + '-bit';
        var chCount = Number(pcmMatch[4]);
        var chLabel = chCount === 6 ? '5.1 ch' : String(chCount) + ' ch';
        var showTier = Boolean(tierLabel && !tierIsFullSpec && tierLabel.toLowerCase() !== codec.toLowerCase());
        return {
          dot: 'active',
          label: codec + ' ' + rate + ' / ' + bits,
          sub: showTier ? (chLabel + ' \u2022 ' + tierLabel) : chLabel
        };
      }

      var rateChMatch = /^([A-Za-z0-9._-]+)\s+(\d{4,7})\/(\d{1,2})$/.exec(rawFmt);
      if (rateChMatch) {
        return {
          dot: 'active',
          label: rateChMatch[1].toUpperCase() + ' ' + formatSampleRateKhz(Number(rateChMatch[2])),
          sub: rateChMatch[3] + ' ch'
        };
      }

      var normalizedFmt = rawFmt.replace(/\bkb\/s\b/i, 'kbps');
      return {
        dot: 'active',
        label: normalizedFmt,
        sub: (tierLabel && !tierIsFullSpec) ? tierLabel : 'Encoded stream'
      };
    }

    if (captureInput) {
      return { dot: 'muted', label: 'Format unreported', sub: 'Handled in hardware' };
    }

    if (quality) {
      var lowerQ = quality.toLowerCase();
      if (lowerQ === 'cd' || lowerQ === 'hd' || lowerQ === 'normal') {
        return { dot: 'active', label: tierLabel + ' tier', sub: 'Rate not reported' };
      }
      if (lowerQ === 'mqa' || lowerQ === 'mqaauthored' || lowerQ === 'dolbyaudio') {
        return { dot: 'active', label: tierLabel, sub: 'Rate not reported' };
      }
      if (/^\d+$/.test(quality)) {
        return { dot: 'active', label: tierLabel, sub: 'Compressed stream' };
      }
      return { dot: 'active', label: quality, sub: 'Reported by player' };
    }

    return { dot: 'muted', label: 'Format unreported', sub: 'No stream info from player' };
  }

  function formatSignalOutputNode(status, connState) {
    var s = status || {};
    var c = connState || {};
    var playerName = String(c.playerName || '').trim() || 'BluOS Player';
    var brand = String(c.brand || '').trim();
    var model = String(c.modelName || c.model || '').trim();
    var hw = '';
    if (brand && model) {
      hw = model.toLowerCase().indexOf(brand.toLowerCase()) === 0 ? model : (brand + ' ' + model);
    } else {
      hw = model || brand;
    }
    var label = (hw && playerName.toLowerCase().indexOf(hw.toLowerCase()) === -1)
      ? (playerName + ' (' + hw + ')')
      : playerName;

    var db = (typeof s.db === 'number' && Number.isFinite(s.db))
      ? s.db
      : ((typeof c.db === 'number' && Number.isFinite(c.db)) ? c.db : null);
    var volText;
    if (s.mute) {
      volText = 'Muted';
    } else if (s.volume === -1) {
      volText = 'Fixed volume';
    } else if (typeof s.volume === 'number' && Number.isFinite(s.volume)) {
      volText = 'Volume ' + String(Math.round(s.volume)) + '%';
      if (db !== null) {
        volText += ' (' + db.toFixed(1).replace(/\.0$/, '') + ' dB)';
      }
    } else {
      volText = 'Volume unreported';
    }

    var groupText = String(s.group || c.group || '').trim();
    var sub = groupText ? (volText + ' \u2022 Grouped') : volText;

    return { dot: 'active', label: label, sub: sub };
  }

  UIManager.prototype._buildSignalPathModel = function (status, connState) {
    var s = status || {};
    return {
      nodes: [
        formatSignalSourceNode(s),
        formatSignalStreamNode(s),
        formatSignalOutputNode(s, connState)
      ]
    };
  };

  UIManager.prototype._syncSignalPathOpenState = function (isOpen) {
    this._signalPathOpen = Boolean(isOpen);
    var badge = byId('audio-format-badge');
    if (badge) {
      if (badge.classList && typeof badge.classList.toggle === 'function') {
        badge.classList.toggle('is-open', this._signalPathOpen);
      }
      if (typeof badge.setAttribute === 'function') {
        badge.setAttribute('aria-expanded', this._signalPathOpen ? 'true' : 'false');
      }
    }
  };

  UIManager.prototype._bindSignalPathPopover = function () {
    var self = this;
    var badge = byId('audio-format-badge');
    var popover = byId('signal-path-popover');
    if (!badge || !popover) {
      return;
    }

    if (supportsNativePopover(popover)) {
      popover.addEventListener('toggle', function (event) {
        var isOpen = Boolean(event && event.newState === 'open');
        self._syncSignalPathOpenState(isOpen);
        if (isOpen) {
          self.renderSignalPathPopover(self._lastSignalStatus, self._lastSignalConnState);
        }
        if (typeof self._handlers.onSignalPathToggled === 'function') {
          self._handlers.onSignalPathToggled(isOpen);
        }
      });
      return;
    }

    badge.addEventListener('click', function () {
      if (self.isSignalPathOpen()) {
        self.closeSignalPathPopover();
      } else {
        self.openSignalPathPopover();
      }
    });

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !this._signalPathOutsideClickBound) {
      this._signalPathOutsideClickBound = function (event) {
        if (!self.isSignalPathOpen()) {
          return;
        }
        var target = event && event.target ? event.target : null;
        if (!target) {
          return;
        }
        if ((popover.contains && popover.contains(target)) || (badge.contains && badge.contains(target))) {
          return;
        }
        self.closeSignalPathPopover();
      };
      document.addEventListener('click', this._signalPathOutsideClickBound);
    }
  };

  UIManager.prototype.isSignalPathOpen = function () {
    var popover = byId('signal-path-popover');
    if (!popover) {
      return false;
    }
    if (supportsNativePopover(popover) && typeof popover.matches === 'function') {
      try {
        return Boolean(popover.matches(':popover-open'));
      } catch (_err) {
        // Fallback to tracked boolean
      }
    }
    return Boolean(this._signalPathOpen);
  };

  UIManager.prototype.openSignalPathPopover = function () {
    var popover = byId('signal-path-popover');
    var badge = byId('audio-format-badge');
    if (!popover || (badge && badge.hidden)) {
      return;
    }
    this.closePlayerSwitcherPopover();
    this.renderSignalPathPopover(this._lastSignalStatus, this._lastSignalConnState);
    if (supportsNativePopover(popover)) {
      if (!this.isSignalPathOpen()) {
        try {
          popover.showPopover();
        } catch (_err) {
          // Ignore invalid popover state
        }
      }
      return;
    }
    if (popover.classList && typeof popover.classList.add === 'function') {
      popover.classList.add('is-popover-open');
    }
    this._syncSignalPathOpenState(true);
    if (typeof this._handlers.onSignalPathToggled === 'function') {
      this._handlers.onSignalPathToggled(true);
    }
  };

  UIManager.prototype.closeSignalPathPopover = function () {
    var popover = byId('signal-path-popover');
    if (!popover || !this.isSignalPathOpen()) {
      this._syncSignalPathOpenState(false);
      return;
    }
    if (supportsNativePopover(popover)) {
      try {
        popover.hidePopover();
      } catch (_err) {
        this._syncSignalPathOpenState(false);
      }
      return;
    }
    if (popover.classList && typeof popover.classList.remove === 'function') {
      popover.classList.remove('is-popover-open');
    }
    this._syncSignalPathOpenState(false);
    if (typeof this._handlers.onSignalPathToggled === 'function') {
      this._handlers.onSignalPathToggled(false);
    }
  };

  UIManager.prototype.renderSignalPathPopover = function (status, connState) {
    var chainEl = byId('signal-path-chain');
    if (!chainEl) {
      return;
    }
    var model = this._buildSignalPathModel(status, connState);
    var sig = JSON.stringify(model);
    if (this._renderedSignatures.signalPath === sig) {
      return;
    }
    this._renderedSignatures.signalPath = sig;

    clearElement(chainEl);
    for (var i = 0; i < model.nodes.length; i += 1) {
      var node = model.nodes[i];
      var isLast = i === model.nodes.length - 1;
      var li = el('li', 'signal-path-node');
      var rail = el('span', 'signal-path-rail');
      rail.setAttribute('aria-hidden', 'true');
      rail.appendChild(el('span', node.dot === 'muted' ? 'signal-path-dot is-muted' : 'signal-path-dot'));
      if (!isLast) {
        rail.appendChild(el('span', 'signal-path-line'));
      }
      var body = el('div', 'signal-path-node-body');
      body.appendChild(el('div', 'signal-path-node-label', node.label));
      body.appendChild(el('div', 'signal-path-node-sub', node.sub));
      li.appendChild(rail);
      li.appendChild(body);
      chainEl.appendChild(li);
    }
  };

  // ============================================================================
  // 3b. Player Switcher Popover (Top-Bar Multi-Zone Selector, No Scan Button)
  // ============================================================================

  function formatPlayerSwitcherSubtext(player) {
    if (!player) {
      return '';
    }
    if (player.online === false || player.state === 'offline') {
      return 'Offline';
    }
    var st = String(player.state || '').toLowerCase();
    var title = player.title ? String(player.title).trim() : '';
    var artist = player.artist ? String(player.artist).trim() : '';
    var trackText = artist && title ? (artist + ' \u2014 ' + title) : (title || artist);
    if (st === 'play' || st === 'stream') {
      return trackText ? ('Playing \u2022 ' + trackText) : 'Playing';
    }
    if (st === 'pause') {
      return trackText ? ('Paused \u2022 ' + trackText) : 'Paused';
    }
    if (player.online === true) {
      return 'Idle';
    }
    return player.model || player.ip || '';
  }

  UIManager.prototype.updateConnectionPillSwitcherState = function (count) {
    var num = Number(count) || 0;
    this._knownPlayersCount = num;
    var pill = byId('connection-pill');
    var chevron = byId('connection-pill-chevron');
    var hasMultiple = num > 1;
    if (pill && pill.classList && typeof pill.classList.toggle === 'function') {
      pill.classList.toggle('has-multiple-players', hasMultiple);
    }
    if (chevron) {
      chevron.hidden = !hasMultiple;
    }
  };

  UIManager.prototype._syncPlayerSwitcherOpenState = function (isOpen) {
    this._playerSwitcherOpen = Boolean(isOpen);
    var pill = byId('connection-pill');
    if (pill) {
      if (pill.classList && typeof pill.classList.toggle === 'function') {
        pill.classList.toggle('is-open', this._playerSwitcherOpen);
      }
      if (typeof pill.setAttribute === 'function') {
        pill.setAttribute('aria-expanded', this._playerSwitcherOpen ? 'true' : 'false');
      }
    }
  };

  UIManager.prototype._bindPlayerSwitcherPopover = function () {
    var self = this;
    var pill = byId('connection-pill');
    var popover = byId('player-switcher-popover');
    if (!popover) {
      return;
    }

    var settingsBtn = byId('btn-player-switcher-settings');
    if (settingsBtn) {
      settingsBtn.addEventListener('click', function () {
        self.closePlayerSwitcherPopover();
        self.openSettingsModal({ openedByPointer: true });
      });
    }

    if (supportsNativePopover(popover)) {
      popover.addEventListener('toggle', function (event) {
        var isOpen = Boolean(event && event.newState === 'open');
        self._syncPlayerSwitcherOpenState(isOpen);
        if (isOpen) {
          self.closeSignalPathPopover();
          self._populateAndProbePlayerSwitcher();
        }
        if (typeof self._handlers.onPlayerSwitcherToggled === 'function') {
          self._handlers.onPlayerSwitcherToggled(isOpen);
        }
      });
      return;
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !this._playerSwitcherOutsideClickBound) {
      this._playerSwitcherOutsideClickBound = function (event) {
        if (!self.isPlayerSwitcherOpen()) {
          return;
        }
        var target = event && event.target ? event.target : null;
        if (!target) {
          return;
        }
        if ((popover.contains && popover.contains(target)) || (pill && pill.contains && pill.contains(target))) {
          return;
        }
        self.closePlayerSwitcherPopover();
      };
      document.addEventListener('click', this._playerSwitcherOutsideClickBound);
    }
  };

  UIManager.prototype.isPlayerSwitcherOpen = function () {
    var popover = byId('player-switcher-popover');
    if (!popover) {
      return false;
    }
    if (supportsNativePopover(popover) && typeof popover.matches === 'function') {
      try {
        return Boolean(popover.matches(':popover-open'));
      } catch (_err) {
        return Boolean(this._playerSwitcherOpen);
      }
    }
    return Boolean(this._playerSwitcherOpen);
  };

  UIManager.prototype._populateAndProbePlayerSwitcher = function () {
    var self = this;
    var initialPlayers = typeof this._handlers.getKnownPlayers === 'function'
      ? (this._handlers.getKnownPlayers() || [])
      : [];
    var currentSettings = typeof this._handlers.getSettings === 'function'
      ? (this._handlers.getSettings() || {})
      : {};
    var isDemo = Boolean(currentSettings.demo && currentSettings.demo.enabled) ||
      Boolean(typeof document !== 'undefined' && document.body && document.body.classList && document.body.classList.contains('is-web-demo'));

    this.updateConnectionPillSwitcherState(initialPlayers.length);
    this.renderPlayerSwitcherList(initialPlayers, { isDemo: isDemo });

    if (initialPlayers.length === 0 || typeof this._handlers.onProbePlayers !== 'function') {
      return;
    }

    var token = (this._playerSwitcherProbeToken || 0) + 1;
    this._playerSwitcherProbeToken = token;

    Promise.resolve(this._handlers.onProbePlayers(initialPlayers))
      .then(function (probed) {
        if (self._playerSwitcherProbeToken !== token || !self.isPlayerSwitcherOpen()) {
          return;
        }
        if (Array.isArray(probed) && probed.length > 0) {
          self.renderPlayerSwitcherList(probed, { isDemo: isDemo });
        }
      })
      .catch(function () {});
  };

  UIManager.prototype.openPlayerSwitcherPopover = function () {
    var popover = byId('player-switcher-popover');
    if (!popover) {
      return;
    }
    this.closeSignalPathPopover();
    this._populateAndProbePlayerSwitcher();
    if (supportsNativePopover(popover)) {
      if (!this.isPlayerSwitcherOpen()) {
        try {
          popover.showPopover();
        } catch (_err) {
          // Ignore invalid popover state
        }
      }
      return;
    }
    if (popover.classList && typeof popover.classList.add === 'function') {
      popover.classList.add('is-popover-open');
    }
    this._syncPlayerSwitcherOpenState(true);
    if (typeof this._handlers.onPlayerSwitcherToggled === 'function') {
      this._handlers.onPlayerSwitcherToggled(true);
    }
  };

  UIManager.prototype.closePlayerSwitcherPopover = function () {
    this._playerSwitcherProbeToken = (this._playerSwitcherProbeToken || 0) + 1;
    var popover = byId('player-switcher-popover');
    if (!popover || !this.isPlayerSwitcherOpen()) {
      this._syncPlayerSwitcherOpenState(false);
      return;
    }
    if (supportsNativePopover(popover)) {
      try {
        popover.hidePopover();
      } catch (_err) {
        this._syncPlayerSwitcherOpenState(false);
      }
      return;
    }
    if (popover.classList && typeof popover.classList.remove === 'function') {
      popover.classList.remove('is-popover-open');
    }
    this._syncPlayerSwitcherOpenState(false);
    if (typeof this._handlers.onPlayerSwitcherToggled === 'function') {
      this._handlers.onPlayerSwitcherToggled(false);
    }
  };

  UIManager.prototype.renderPlayerSwitcherList = function (players, options) {
    var listEl = byId('player-switcher-list');
    var titleEl = byId('player-switcher-title');
    var footerEl = byId('player-switcher-footer');
    if (!listEl) {
      return;
    }
    var opts = options || {};
    var items = Array.isArray(players) ? players : [];
    var isDemo = Boolean(opts.isDemo);

    if (titleEl) {
      titleEl.textContent = items.length === 1 ? 'BluOS Player' : 'BluOS Players';
    }
    if (footerEl) {
      footerEl.hidden = isDemo;
    }

    clearElement(listEl);
    if (items.length === 0) {
      var emptyLi = el('li', 'player-switcher-empty', 'No players saved yet.');
      listEl.appendChild(emptyLi);
      return;
    }

    var self = this;
    for (var i = 0; i < items.length; i += 1) {
      (function (player) {
        var li = el('li', '');
        li.setAttribute('role', 'none');

        var btn = el('button', 'player-switcher-item' + (player.isActive ? ' is-active' : ''));
        btn.type = 'button';
        btn.setAttribute('role', 'menuitemradio');
        btn.setAttribute('aria-checked', player.isActive ? 'true' : 'false');

        var dotCls = 'player-switcher-dot';
        if (player.online === false || player.state === 'offline') {
          dotCls += ' is-offline';
        } else if (player.state === 'play' || player.state === 'stream') {
          dotCls += ' is-playing';
        } else if (player.state === 'pause') {
          dotCls += ' is-paused';
        }
        var dot = el('span', dotCls);
        dot.setAttribute('aria-hidden', 'true');
        btn.appendChild(dot);

        var body = el('div', 'player-switcher-body');
        var nameRow = el('div', 'player-switcher-name-row');
        nameRow.appendChild(el('span', 'player-switcher-name', player.name || player.ip || 'BluOS Player'));
        if (player.group || player.master) {
          nameRow.appendChild(el('span', 'player-switcher-group-badge', 'Grouped'));
        }
        body.appendChild(nameRow);

        var subText = formatPlayerSwitcherSubtext(player);
        if (subText) {
          body.appendChild(el('div', 'player-switcher-sub', subText));
        }
        btn.appendChild(body);

        if (player.isActive) {
          var check = el('span', 'player-switcher-check', '\u2713');
          check.setAttribute('aria-hidden', 'true');
          btn.appendChild(check);
        }

        btn.addEventListener('click', function () {
          self.closePlayerSwitcherPopover();
          if (!player.isActive && typeof self._handlers.onSelectPlayer === 'function') {
            self._handlers.onSelectPlayer(player);
          }
        });

        li.appendChild(btn);
        listEl.appendChild(li);
      })(items[i]);
    }
  };

  UIManager.prototype.updateProgress = function (secs, totlen, canSeek) {
    var elapsed = Number(secs);
    var total = Number(totlen);
    if (!Number.isFinite(elapsed) || elapsed < 0) elapsed = 0;
    if (!Number.isFinite(total) || total < 0) total = 0;
    if (total > 0 && elapsed > total) elapsed = total;

    var progressSec = getProgressSection();
    var hideProgress = Boolean(this._hideProgressSection && !(total > 0));
    var isLiveMode = Boolean(!hideProgress && this._isLiveStreamMode && !(total > 0));
    if (progressSec) {
      progressSec.hidden = hideProgress;
      if (progressSec.classList) {
        progressSec.classList.toggle('is-live-stream', isLiveMode);
      }
    }
    var barEl = byId('progress-bar');
    var timeRowEl = progressSec && typeof progressSec.querySelector === 'function'
      ? progressSec.querySelector('.time-row')
      : null;
    var liveIndicatorEl = byId('live-indicator');
    if (hideProgress) {
      if (liveIndicatorEl) liveIndicatorEl.hidden = true;
      return;
    }
    if (isLiveMode) {
      if (barEl) {
        if (typeof document !== 'undefined' && document.activeElement === barEl && typeof barEl.blur === 'function') {
          barEl.blur();
        }
        barEl.hidden = true;
      }
      if (timeRowEl) timeRowEl.hidden = true;
      if (liveIndicatorEl) liveIndicatorEl.hidden = false;
      return;
    }
    if (barEl) barEl.hidden = false;
    if (timeRowEl) timeRowEl.hidden = false;
    if (liveIndicatorEl) liveIndicatorEl.hidden = true;

    var elapsedEl = byId('time-elapsed');
    var totalEl = byId('time-total');
    var fillEl = byId('progress-fill');
    var thumbEl = byId('progress-thumb');

    var elapsedStr = formatTime(elapsed);
    var totalStr = formatTime(total);

    if (elapsedEl) elapsedEl.textContent = elapsedStr;
    if (totalEl) totalEl.textContent = totalStr;

    var pct = total > 0 ? Math.max(0, Math.min(100, (elapsed / total) * 100)) : 0;
    var pctStr = pct.toFixed(2) + '%';
    if (fillEl) fillEl.style.width = pctStr;
    if (thumbEl) thumbEl.style.left = pctStr;

    if (barEl) {
      barEl.setAttribute('aria-valuemax', String(Math.max(100, Math.round(total))));
      barEl.setAttribute('aria-valuenow', String(Math.round(elapsed)));
      barEl.setAttribute('aria-valuetext', elapsedStr + ' of ' + totalStr);
      barEl.style.cursor = canSeek === false ? 'default' : 'pointer';
    }
  };

  UIManager.prototype.setShowcaseMode = function (isShowcase, hasViews) {
    var showFlag = Boolean(isShowcase);
    if (!showFlag) {
      this.clearShowcaseWings({ immediate: true });
    }
    var wingsLayer = byId('showcase-wings-layer');
    if (wingsLayer) {
      wingsLayer.hidden = !showFlag;
    }
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('mode-showcase', showFlag);
      document.body.classList.toggle('mode-cycling', !showFlag);
    }

    var cycleBtn = byId('btn-cycle-toggle');
    if (cycleBtn) {
      cycleBtn.hidden = showFlag;
    }

    var btn = byId('btn-showcase-toggle');
    if (btn) {
      var hideShowcaseBtn = Boolean(showFlag && !hasViews);
      if (hideShowcaseBtn && typeof document !== 'undefined' && document.activeElement === btn && typeof btn.blur === 'function') {
        btn.blur();
      }
      btn.hidden = hideShowcaseBtn;
      var icon = btn.querySelector('.btn-icon');
      var label = btn.querySelector('.btn-label');
      if (showFlag) {
        setButtonIconOrGlyph(icon, 'info-views', '\u2921');
        if (label) label.textContent = hasViews ? 'Info Views' : 'Showcase';
        btn.setAttribute('aria-label', hasViews ? 'Return to split-screen info views' : 'Pure Showcase active');
      } else {
        setButtonIconOrGlyph(icon, 'showcase', '\u2922');
        if (label) label.textContent = 'Showcase';
        btn.setAttribute('aria-label', 'Switch to Pure Showcase mode');
      }
    }

    this.syncNowPlayingLayout();
  };

  UIManager.prototype.setCyclePausedState = function (isUserPaused) {
    var btn = byId('btn-cycle-toggle');
    if (btn) {
      var icon = btn.querySelector('.btn-icon');
      var label = btn.querySelector('.btn-label');
      btn.classList.toggle('is-paused', Boolean(isUserPaused));
      // Intentionally NO aria-pressed when label toggles between Pause and Resume (WCAG / motion guide)
      if (isUserPaused) {
        if (icon) setButtonIconOrGlyph(icon, 'play', '\u25B6');
        if (label) label.textContent = 'Resume Cycle';
        btn.setAttribute('aria-label', 'Resume auto-cycling views');
      } else {
        if (icon) setButtonIconOrGlyph(icon, 'pause', '\u23F8');
        if (label) label.textContent = 'Pause Cycle';
        btn.setAttribute('aria-label', 'Pause auto-cycling views');
      }
    }

    var noteEl = byId('cycle-status-note');
    if (noteEl) {
      var paused = Boolean(isUserPaused);
      var noteLabel = byId('cycle-status-label');
      if (noteLabel) {
        noteLabel.textContent = paused ? 'Paused' : '';
      } else {
        noteEl.textContent = paused ? 'Paused' : '';
      }
      noteEl.hidden = !paused;
    }
  };

  UIManager.prototype.setOledMirrored = function (mirrored) {
    var flag = Boolean(mirrored);
    var workspace = byId('workspace');
    if (workspace) {
      workspace.classList.toggle('oled-mirrored', flag);
    }
    var topBar = byId('top-bar');
    if (topBar) {
      topBar.classList.toggle('oled-mirrored', flag);
    }
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('oled-mirrored', flag);
    }
  };

  UIManager.prototype.setPixelOrbitOffset = function (xPx, yPx) {
    var orbitLayer = byId('pixel-orbit-layer');
    if (orbitLayer) {
      orbitLayer.style.setProperty('--orbit-x', String(xPx) + 'px');
      orbitLayer.style.setProperty('--orbit-y', String(yPx) + 'px');
    }
  };

  function getProgressSection() {
    if (typeof document === 'undefined') {
      return null;
    }
    return document.querySelector('#now-playing-panel .progress-section') || document.querySelector('.progress-section');
  }

  // Adaptive color sampling helpers are attached from js/ui-color.js.

  UIManager.prototype.setProgressPauseDimmed = function (dimmed) {
    var progressSec = getProgressSection();
    if (progressSec) {
      progressSec.classList.toggle('is-pause-dimmed', Boolean(dimmed));
    }
  };

  UIManager.prototype.setAppBooting = function (booting) {
    if (typeof document !== 'undefined' && document.body && document.body.classList) {
      if (!booting) {
        // Flush layout/styles before enabling CSS transitions so initial positioning never animates
        void document.body.offsetWidth;
      }
      document.body.classList.toggle('is-app-booting', Boolean(booting));
    }
  };

  UIManager.prototype.setShowcaseDimmed = function (dimmed) {
    var flag = Boolean(dimmed);
    if (typeof document !== 'undefined') {
      if (document.body && document.body.classList) {
        document.body.classList.toggle('is-showcase-dimmed', flag);
      }
      if (document.documentElement && document.documentElement.classList) {
        document.documentElement.classList.toggle('is-showcase-dimmed', flag);
      }
    }
  };

  /**
   * Applies a slow horizontal "gallery walk" OLED pan to #now-playing-panel in Pure Showcase,
   * bounded safely within available horizontal margins inside #workspace and capped at +/-48px
   * so ambient wing flanks remain spacious.
   */
  UIManager.prototype.setShowcaseHorizontalPan = function (normalizedX) {
    var panel = byId('now-playing-panel');
    if (!panel) {
      return 0;
    }
    var norm = Number(normalizedX);
    if (!Number.isFinite(norm) || norm === 0) {
      if (panel.style.getPropertyValue('--showcase-pan-x') !== '0px') {
        panel.style.setProperty('--showcase-pan-x', '0px');
        this.evictOverlappingShowcaseWings();
      }
      return 0;
    }
    norm = Math.max(-1, Math.min(1, norm));

    var workspace = byId('workspace');
    var maxPan = 48;
    if (workspace && workspace.clientWidth > 0 && panel.offsetWidth > 0) {
      var spareEachSide = Math.max(0, (workspace.clientWidth - panel.offsetWidth) / 2);
      // Preserve >=24px edge clearance and cap pan at 48px to keep ambient wing flanks spacious
      maxPan = Math.min(48, Math.max(0, spareEachSide - 24));
    }
    var px = Math.round(norm * maxPan) || 0;
    var nextVal = String(px) + 'px';
    if (panel.style.getPropertyValue('--showcase-pan-x') !== nextVal) {
      panel.style.setProperty('--showcase-pan-x', nextVal);
      this.evictOverlappingShowcaseWings();
    }
    return px;
  };

  /**
   * Applies a vertical OLED drift offset to the progress section inside Pure Showcase
   * while bounding movement strictly within the available flex gap above and below it.
   */
  UIManager.prototype.setShowcaseProgressDrift = function (normalizedY) {
    var progressSec = getProgressSection();
    if (!progressSec) {
      return 0;
    }
    var norm = Number(normalizedY);
    if (!Number.isFinite(norm) || norm === 0) {
      if (progressSec.style.getPropertyValue('--showcase-progress-drift-y') !== '0px') {
        progressSec.style.setProperty('--showcase-progress-drift-y', '0px');
      }
      return 0;
    }
    norm = Math.max(-1, Math.min(1, norm));

    var panel = byId('now-playing-panel');
    var maxUp = 14;
    var maxDown = 14;
    if (panel && panel.clientHeight > 0 && progressSec.offsetHeight > 0) {
      var trackMeta = panel.querySelector('.track-meta');
      var controlsStrip = panel.querySelector('.controls-strip');
      var progTop = progressSec.offsetTop;
      var progBottom = progTop + progressSec.offsetHeight;
      var prevBottom = (trackMeta && trackMeta.offsetHeight > 0)
        ? (trackMeta.offsetTop + trackMeta.offsetHeight)
        : 0;
      var nextTop = (controlsStrip && controlsStrip.offsetHeight > 0)
        ? controlsStrip.offsetTop
        : panel.clientHeight;
      var topGap = Math.max(0, progTop - prevBottom);
      var bottomGap = Math.max(0, nextTop - progBottom);
      // Preserve >=4px clearance from neighboring elements and cap at 22px
      maxUp = Math.min(22, Math.max(0, topGap - 4));
      maxDown = Math.min(22, Math.max(0, bottomGap - 4));
    }
    var amplitude = norm < 0 ? maxUp : maxDown;
    var px = Math.round(norm * amplitude);
    if (px === 0) {
      px = 0;
    }
    var nextVal = String(px) + 'px';
    if (progressSec.style.getPropertyValue('--showcase-progress-drift-y') !== nextVal) {
      progressSec.style.setProperty('--showcase-progress-drift-y', nextVal);
    }
    return px;
  };

  UIManager.prototype.setProgressPlayheadDot = function (enabled) {
    var flag = Boolean(enabled);
    var progressSec = getProgressSection();
    if (!progressSec) {
      return;
    }
    progressSec.classList.toggle('is-playhead-dot', flag);
    if (!flag) {
      if (this._progressInteractingTimer) {
        clearTimeout(this._progressInteractingTimer);
        this._progressInteractingTimer = null;
      }
      progressSec.classList.remove('is-interacting');
    }
  };

  UIManager.prototype.triggerProgressInteraction = function (holdMs) {
    var progressSec = getProgressSection();
    if (!progressSec || !progressSec.classList.contains('is-playhead-dot')) {
      return;
    }
    var duration = (typeof holdMs === 'number' && Number.isFinite(holdMs) && holdMs > 0) ? holdMs : 4500;
    progressSec.classList.add('is-interacting');
    if (this._progressInteractingTimer) {
      clearTimeout(this._progressInteractingTimer);
    }
    this._progressInteractingTimer = setTimeout(function () {
      var sec = getProgressSection();
      if (sec) {
        sec.classList.remove('is-interacting');
      }
    }, duration);
  };

  UIManager.prototype.setScreensaverActive = function (active, statusText, trackText) {
    var overlay = byId('idle-screensaver');
    if (!overlay) {
      return;
    }
    overlay.hidden = !active;
    if (active) {
      var stEl = byId('screensaver-status');
      var trEl = byId('screensaver-track');
      if (stEl) stEl.textContent = statusText || 'Idle';
      if (trEl) trEl.textContent = trackText || '';
      this.updateClock();
    }
  };

  UIManager.prototype.setScreensaverDriftOffset = function (xVw, yVh) {
    var drift = byId('screensaver-drift');
    if (drift) {
      drift.style.transform = 'translate3d(' + xVw.toFixed(2) + 'vw, ' + yVh.toFixed(2) + 'vh, 0)';
    }
  };

  // ============================================================================
  // 4. Editorial Stage Views & Submodule Attachment
  // ============================================================================

  UIManager.prototype._updateStageFooterSource = function (viewId) {
    var container = byId('stage-footer-source');
    if (!container) {
      return;
    }
    var info = viewId && this._viewHeaderSources ? this._viewHeaderSources[viewId] : null;
    clearElement(container);
    if (info && info.label) {
      container.appendChild(createSourceBadge(info.label, Boolean(info.isAi)));
      container.hidden = false;
    } else {
      container.hidden = true;
    }
  };

  UIManager.prototype.setStageLoadingState = function (isLoading, viewLabel) {
    var loadingEl = byId('stage-pinned-loading');
    var textEl = byId('stage-pinned-loading-text');
    if (!loadingEl) {
      return;
    }
    if (isLoading) {
      var clean = typeof viewLabel === 'string' ? viewLabel.trim() : '';
      var msg = clean ? ('Loading ' + clean + '\u2026') : 'Loading view\u2026';
      if (textEl) {
        textEl.textContent = msg;
      } else {
        loadingEl.textContent = msg;
      }
      loadingEl.hidden = false;
    } else {
      loadingEl.hidden = true;
      if (textEl) {
        textEl.textContent = '';
      }
    }
  };

  UIManager.prototype.clearStageViews = function (options) {
    var opts = options || {};
    var preserveList = Array.isArray(opts.preserveViews) ? opts.preserveViews : [];
    var preserveMap = Object.create(null);
    for (var pi = 0; pi < preserveList.length; pi += 1) {
      if (preserveList[pi]) {
        preserveMap[String(preserveList[pi])] = true;
      }
    }

    this.setStageLoadingState(false);

    var keepActive = Boolean(this._activeViewId && preserveMap[this._activeViewId]);
    if (!keepActive) {
      this._activeViewId = '';
      this._updateStageFooterSource('');
    }
    this._activeLyricIndex = -1;
    this._lyricLineEls = [];
    this._activeAnecdoteIndex = 0;
    this._anecdoteCardEls = [];
    this._anecdoteDotEls = [];
    this._anecdoteCounterEl = null;
    if (!preserveMap.gallery) {
      this._galleryItems = [];
      this._activeGalleryIndex = 0;
      this._galleryDom = null;
      this._galleryCrossfadeToken += 1;
    }
    if (!preserveMap.tracklist) {
      this._tracklistState = null;
    }

    var nextSignatures = {};
    var nextHeaderSources = {};
    var prevSigs = this._renderedSignatures || {};
    var prevSources = this._viewHeaderSources || {};
    Object.keys(preserveMap).forEach(function (keepId) {
      if (Object.prototype.hasOwnProperty.call(prevSigs, keepId)) {
        nextSignatures[keepId] = prevSigs[keepId];
      }
      if (Object.prototype.hasOwnProperty.call(prevSources, keepId)) {
        nextHeaderSources[keepId] = prevSources[keepId];
      }
    });
    this._renderedSignatures = nextSignatures;
    this._viewHeaderSources = nextHeaderSources;
    this._failedArtworkUrls = {};

    Object.keys(VIEW_PANEL_IDS).forEach(function (viewId) {
      if (preserveMap[viewId]) {
        return;
      }
      var panel = byId(VIEW_PANEL_IDS[viewId]);
      if (panel) {
        clearElement(panel);
        panel.scrollTop = 0;
        panel.classList.add('inactive');
        panel.setAttribute('aria-hidden', 'true');
        panel.setAttribute('inert', '');
      }
    });
    var tabsEl = byId('stage-tabs');
    if (tabsEl) clearElement(tabsEl);
    var dotsEl = byId('cycle-dots');
    if (dotsEl) clearElement(dotsEl);
  };

  UIManager.prototype.renderAllViews = function (views) {
    var list = Array.isArray(views) ? views : [];
    for (var i = 0; i < list.length; i += 1) {
      this.renderViewContent(list[i]);
    }
  };

  UIManager.prototype.renderViewContent = function (view) {
    if (!view || !view.id) {
      return;
    }
    var panelId = VIEW_PANEL_IDS[view.id];
    var panel = panelId ? byId(panelId) : null;
    if (!panel) {
      return;
    }

    var signature = '';
    try {
      signature = JSON.stringify(view.data || null);
    } catch (_err) {
      signature = String(Date.now());
    }
    if (this._renderedSignatures[view.id] === signature) {
      if (view.id === this._activeViewId) {
        this._updateStageFooterSource(view.id);
      }
      return;
    }
    this._renderedSignatures[view.id] = signature;

    clearElement(panel);
    panel.scrollTop = 0;

    if (view.id === 'lyrics') {
      this._renderLyricsView(panel, view.data);
    } else if (view.id === 'credits') {
      this._renderCreditsView(panel, view.data);
    } else if (view.id === 'anecdotes') {
      this._renderAnecdotesView(panel, view.data);
    } else if (view.id === 'album') {
      this._renderAlbumView(panel, view.data);
    } else if (view.id === 'tracklist') {
      this._renderTracklistView(panel, view.data);
    } else if (view.id === 'artist') {
      this._renderArtistView(panel, view.data);
    } else if (view.id === 'gallery') {
      this._renderGalleryView(panel, view.data);
    } else if (view.id === 'related') {
      this._renderRelatedView(panel, view.data);
    } else if (view.id === 'artist-album') {
      this._renderConsolidatedView(panel, view.data);
    }

    if (view.id === this._activeViewId) {
      this._updateStageFooterSource(view.id);
    }
  };

  UIManager.prototype._renderLyricsView = function (panel, lyrics) {
    var data = lyrics || {};
    var srcLabel = data.sourceLabel ? stripSourcePrefix(data.sourceLabel) : '';
    this._viewHeaderSources.lyrics = srcLabel ? { label: srcLabel, isAi: false } : null;
    var isSynced = Boolean(data.synced && Array.isArray(data.lines) && data.lines.length > 0);
    this._activeLyricIndex = -1;
    this._lyricLineEls = [];

    var header = el('div', 'view-header-row');
    header.appendChild(el('h2', 'view-heading', 'Lyrics'));

    if (!isSynced) {
      var badgesWrap = el('div', 'meta-pills-row');
      var unsyncedBadge = el(
        'span',
        'source-badge is-unsynced',
        'Unsynced Lyrics \u2022 Use \u25B2/\u25BC or Wheel to Scroll'
      );
      badgesWrap.appendChild(unsyncedBadge);
      header.appendChild(badgesWrap);
    }
    panel.appendChild(header);

    var list = el('div', isSynced ? 'lyrics-list is-synced' : 'lyrics-list is-unsynced');

    if (isSynced) {
      for (var i = 0; i < data.lines.length; i += 1) {
        var lineText = data.lines[i] && typeof data.lines[i].text === 'string' ? data.lines[i].text.trim() : '';
        var p = el('p', 'lyric-line', lineText || '\u266A', 'auto');
        p.setAttribute('data-line-index', String(i));
        list.appendChild(p);
        this._lyricLineEls.push(p);
      }
    } else {
      var plain = typeof data.plainLyrics === 'string' ? data.plainLyrics : '';
      var lines = plain.split(/\r?\n/);
      for (var j = 0; j < lines.length; j += 1) {
        var textLine = lines[j].trim();
        list.appendChild(el('p', 'lyric-line', textLine || '\u00A0', 'auto'));
      }
    }

    panel.appendChild(list);
  };

  UIManager.prototype.updateActiveLyric = function (lineIndex) {
    if (!this._lyricLineEls || this._lyricLineEls.length === 0) {
      return;
    }
    if (lineIndex === this._activeLyricIndex) {
      return;
    }

    var prev = this._activeLyricIndex;
    this._activeLyricIndex = lineIndex;

    for (var i = Math.max(0, prev - 2); i <= Math.min(this._lyricLineEls.length - 1, prev + 2); i += 1) {
      this._lyricLineEls[i].classList.remove('is-active', 'is-near');
    }

    if (lineIndex < 0 || lineIndex >= this._lyricLineEls.length) {
      return;
    }

    var activeEl = this._lyricLineEls[lineIndex];
    activeEl.classList.add('is-active');
    if (lineIndex > 0) {
      this._lyricLineEls[lineIndex - 1].classList.add('is-near');
    }
    if (lineIndex + 1 < this._lyricLineEls.length) {
      this._lyricLineEls[lineIndex + 1].classList.add('is-near');
    }

    var viewEl = byId('view-lyrics');
    if (viewEl && !viewEl.classList.contains('inactive') && viewEl.clientHeight > 0) {
      var targetTop = Math.max(0, activeEl.offsetTop - (viewEl.clientHeight / 2) + (activeEl.clientHeight / 2));
      if (typeof viewEl.scrollTo === 'function') {
        viewEl.scrollTo({
          top: targetTop,
          behavior: prefersReducedMotion() ? 'auto' : 'smooth'
        });
      } else {
        viewEl.scrollTop = targetTop;
      }
    }
  };

  UIManager.prototype.recenterActiveLyric = function () {
    var idx = this._activeLyricIndex;
    if (idx < 0 || !this._lyricLineEls || idx >= this._lyricLineEls.length) {
      return;
    }
    var activeEl = this._lyricLineEls[idx];
    var viewEl = byId('view-lyrics');
    if (viewEl && activeEl && !viewEl.classList.contains('inactive') && viewEl.clientHeight > 0) {
      var targetTop = Math.max(0, activeEl.offsetTop - (viewEl.clientHeight / 2) + (activeEl.clientHeight / 2));
      if (typeof viewEl.scrollTo === 'function') {
        viewEl.scrollTo({
          top: targetTop,
          behavior: 'auto'
        });
      } else {
        viewEl.scrollTop = targetTop;
      }
    }
  };

  UIManager.prototype._renderAnecdotesView = function (panel, anecdotes) {
    var data = anecdotes || {};
    var badgeLabel = formatAiBadge(data, 'Wikipedia');
    this._viewHeaderSources.anecdotes = badgeLabel
      ? { label: badgeLabel, isAi: Boolean(data.isAiGenerated) }
      : null;

    var grid = el('div', 'anecdotes-grid');
    var items = Array.isArray(data.items) ? data.items : [];

    var HEBREW_STORY_CATEGORIES = {
      'funny & quirky': '\u05E1\u05D9\u05E4\u05D5\u05E8 \u05DE\u05E9\u05E2\u05E9\u05E2',
      'happy accident': '\u05EA\u05D0\u05D5\u05E0\u05D4 \u05DE\u05D5\u05E6\u05DC\u05D7\u05EA',
      'behind the scenes': '\u05DE\u05D0\u05D7\u05D5\u05E8\u05D9 \u05D4\u05E7\u05DC\u05E2\u05D9\u05DD',
      'studio craft': '\u05E7\u05E1\u05DD \u05D0\u05D5\u05DC\u05E4\u05DF',
      'songwriting': '\u05DB\u05EA\u05D9\u05D1\u05EA \u05D4\u05E9\u05D9\u05E8',
      'history': '\u05D4\u05D9\u05E1\u05D8\u05D5\u05E8\u05D9\u05D4',
      'recording': '\u05D4\u05E7\u05DC\u05D8\u05D4',
      'production': '\u05D4\u05E4\u05E7\u05D4',
      'composition': '\u05DC\u05D7\u05DF',
      'track notes': '\u05E2\u05DC \u05D4\u05E9\u05D9\u05E8',
      'album notes': '\u05E2\u05DC \u05D4\u05D0\u05DC\u05D1\u05D5\u05DD'
    };

    var self = this;
    this._anecdoteCardEls = [];
    this._anecdoteDotEls = [];
    this._anecdoteCounterEl = null;
    this._activeAnecdoteIndex = 0;

    for (var i = 0; i < items.length; i += 1) {
      var item = items[i] || {};
      var rawCat = String(item.category || '').trim();
      var isFun = /funny|quirky|accident|behind|blooper|humou?r|oddity|\u05DE\u05E9\u05E2\u05E9\u05E2|\u05DE\u05D0\u05D7\u05D5\u05E8\u05D9|\u05EA\u05D0\u05D5\u05E0\u05D4/i.test(rawCat);
      var baseCardClass = isFun ? 'trivia-card is-fun is-spotlight' : 'trivia-card is-spotlight';
      var card = el('article', i === 0 ? (baseCardClass + ' is-active') : baseCardClass);
      if (i !== 0) {
        card.hidden = true;
        card.setAttribute('aria-hidden', 'true');
      } else {
        card.hidden = false;
        card.setAttribute('aria-hidden', 'false');
      }
      var itemScope = String(item.scope || '').trim().toLowerCase();
      var isHebrewItem = hasHebrew(item.title) || hasHebrew(item.body);
      var itemDir = isHebrewItem ? 'rtl' : 'ltr';
      var displayCat = rawCat;
      if (isHebrewItem && rawCat && !hasHebrew(rawCat)) {
        var catKey = rawCat.toLowerCase();
        if (catKey === 'songwriting' && itemScope === 'album') {
          displayCat = '\u05DB\u05EA\u05D9\u05D1\u05EA \u05D4\u05D0\u05DC\u05D1\u05D5\u05DD';
        } else if (catKey === 'songwriting' && itemScope === 'artist') {
          displayCat = '\u05DB\u05EA\u05D9\u05D1\u05D4 \u05D5\u05D9\u05E6\u05D9\u05E8\u05D4';
        } else {
          displayCat = HEBREW_STORY_CATEGORIES[catKey] || '';
        }
      }
      var metaParts = [];
      var alreadyMentionsAlbum = /\balbum\b|\u05D0\u05DC\u05D1\u05D5\u05DD/i.test(displayCat);
      if (itemScope === 'album' && !alreadyMentionsAlbum) {
        metaParts.push(isHebrewItem ? '\u05D4\u05D0\u05DC\u05D1\u05D5\u05DD' : 'Album');
      }
      if (displayCat) {
        metaParts.push(displayCat);
      }
      var itemTitle = item.title || (isHebrewItem ? '\u05E1\u05D9\u05E4\u05D5\u05E8' : 'Story');
      var titleText = metaParts.length > 0 ? (itemTitle + ' \u2022 ' + metaParts.join(' \u2022 ')) : itemTitle;
      card.appendChild(el('h3', 'trivia-card-title', titleText, itemDir));
      card.appendChild(el('p', 'trivia-card-body', item.body || '', itemDir));
      grid.appendChild(card);
      this._anecdoteCardEls.push(card);
    }
    panel.appendChild(grid);

    if (items.length > 1) {
      var footer = el('div', 'stories-carousel-footer');
      var prevBtn = el('button', 'stories-nav-btn', '\u25C0');
      prevBtn.type = 'button';
      prevBtn.setAttribute('aria-label', 'Previous story');
      if (typeof prevBtn.addEventListener === 'function') {
        prevBtn.addEventListener('click', function () {
          if (typeof self._handlers.onStepAnecdote === 'function') {
            self._handlers.onStepAnecdote(-1, { manual: true });
          } else {
            self.stepAnecdoteCard(-1);
          }
        });
      }
      footer.appendChild(prevBtn);

      var dotsWrap = el('div', 'stories-dots');
      for (var dIdx = 0; dIdx < items.length; dIdx += 1) {
        (function (cardIdx) {
          var dotBtn = el('button', cardIdx === 0 ? 'stories-dot is-active' : 'stories-dot');
          dotBtn.type = 'button';
          dotBtn.setAttribute('aria-label', 'Story ' + String(cardIdx + 1) + ' of ' + String(items.length));
          dotBtn.setAttribute('data-story-index', String(cardIdx));
          if (typeof dotBtn.addEventListener === 'function') {
            dotBtn.addEventListener('click', function () {
              if (typeof self._handlers.onSelectAnecdote === 'function') {
                self._handlers.onSelectAnecdote(cardIdx, { manual: true });
              } else {
                self.selectAnecdoteCard(cardIdx);
              }
            });
          }
          dotsWrap.appendChild(dotBtn);
          self._anecdoteDotEls.push(dotBtn);
        })(dIdx);
      }
      footer.appendChild(dotsWrap);

      var counterEl = el('span', 'stories-counter', '1 / ' + String(items.length));
      this._anecdoteCounterEl = counterEl;
      footer.appendChild(counterEl);

      var nextBtn = el('button', 'stories-nav-btn', '\u25B6');
      nextBtn.type = 'button';
      nextBtn.setAttribute('aria-label', 'Next story');
      if (typeof nextBtn.addEventListener === 'function') {
        nextBtn.addEventListener('click', function () {
          if (typeof self._handlers.onStepAnecdote === 'function') {
            self._handlers.onStepAnecdote(1, { manual: true });
          } else {
            self.stepAnecdoteCard(1);
          }
        });
      }
      footer.appendChild(nextBtn);
      panel.appendChild(footer);
    }
  };

  UIManager.prototype.getAnecdoteCardCount = function () {
    return Array.isArray(this._anecdoteCardEls) ? this._anecdoteCardEls.length : 0;
  };

  UIManager.prototype.getActiveAnecdoteCardIndex = function () {
    return this._activeAnecdoteIndex || 0;
  };

  UIManager.prototype.selectAnecdoteCard = function (index) {
    var cards = this._anecdoteCardEls || [];
    if (cards.length === 0) {
      this._activeAnecdoteIndex = 0;
      return 0;
    }
    var target = ((Number(index) || 0) % cards.length + cards.length) % cards.length;
    this._activeAnecdoteIndex = target;

    for (var i = 0; i < cards.length; i += 1) {
      var card = cards[i];
      var isAct = i === target;
      card.hidden = !isAct;
      card.setAttribute('aria-hidden', isAct ? 'false' : 'true');
      if (card.classList && typeof card.classList.toggle === 'function') {
        card.classList.toggle('is-active', isAct);
      } else {
        var cleaned = String(card.className || '').replace(/\bis-active\b/g, '').replace(/\s+/g, ' ').trim();
        card.className = isAct ? (cleaned + ' is-active').trim() : cleaned;
      }
    }

    var dots = this._anecdoteDotEls || [];
    for (var d = 0; d < dots.length; d += 1) {
      var dot = dots[d];
      var isDotAct = d === target;
      if (dot.classList && typeof dot.classList.toggle === 'function') {
        dot.classList.toggle('is-active', isDotAct);
      } else {
        var dotCleaned = String(dot.className || '').replace(/\bis-active\b/g, '').replace(/\s+/g, ' ').trim();
        dot.className = isDotAct ? (dotCleaned + ' is-active').trim() : dotCleaned;
      }
    }

    if (this._anecdoteCounterEl) {
      this._anecdoteCounterEl.textContent = String(target + 1) + ' / ' + String(cards.length);
    }

    var viewEl = byId('view-anecdotes');
    if (viewEl) {
      viewEl.scrollTop = 0;
    }
    return target;
  };

  UIManager.prototype.stepAnecdoteCard = function (delta) {
    var cards = this._anecdoteCardEls || [];
    if (cards.length <= 1) {
      return 0;
    }
    return this.selectAnecdoteCard((this._activeAnecdoteIndex || 0) + (Number(delta) || 1));
  };

  var LONG_PROSE_EFFECTIVE_CHARS = 720;
  var LONG_PROSE_PARAGRAPH_PENALTY = 70;

  /**
   * Toggles a CSS class safely on both live DOM nodes and minimal test doubles.
   */
  function setClassFlag(node, cls, enabled) {
    if (!node || !cls) {
      return;
    }
    if (node.classList && typeof node.classList.toggle === 'function') {
      node.classList.toggle(cls, Boolean(enabled));
      return;
    }
    var parts = String(node.className || '').split(/\s+/).filter(Boolean);
    var idx = parts.indexOf(cls);
    if (enabled && idx === -1) {
      parts.push(cls);
    } else if (!enabled && idx !== -1) {
      parts.splice(idx, 1);
    }
    node.className = parts.join(' ');
  }

  /**
   * Splits multiline editorial text into non-empty trimmed paragraphs.
   */
  function splitProseParagraphs(rawText) {
    var normalized = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!normalized) {
      return [];
    }
    return normalized.split(/\n+/).map(function (p) { return p.trim(); }).filter(Boolean);
  }

  /**
   * Applies `.is-long-prose` on an editorial view panel when rendered paragraphs exceed the TV fold budget.
   */
  function applyProseDensity(panel, paragraphs) {
    var list = Array.isArray(paragraphs) ? paragraphs : [];
    var totalChars = 0;
    for (var i = 0; i < list.length; i += 1) {
      totalChars += list[i].length;
    }
    var effectiveChars = list.length > 0
      ? totalChars + (list.length - 1) * LONG_PROSE_PARAGRAPH_PENALTY
      : 0;
    setClassFlag(panel, 'is-long-prose', effectiveChars >= LONG_PROSE_EFFECTIVE_CHARS);
  }

  /**
   * Splits multiline editorial text into distinct paragraph elements for comfortable 10-foot reading.
   */
  function appendProseParagraphs(container, rawText) {
    if (!container) {
      return [];
    }
    var parts = splitProseParagraphs(rawText);
    for (var i = 0; i < parts.length; i += 1) {
      container.appendChild(el('p', 'editorial-prose', parts[i], 'auto'));
    }
    return parts;
  }

  function appendArtistBody(container, data) {
    var d = data || {};
    var banner = createBannerImage(d.fanartUrl || d.thumbUrl, d.name || 'Artist');
    if (banner) {
      container.appendChild(banner);
    }
    if (d.bio) {
      return appendProseParagraphs(container, d.bio);
    }
    return [];
  }

  function appendAlbumBody(container, data) {
    var d = data || {};
    var pills = createMetaPills([
      d.year,
      d.label,
      d.genre,
      d.style
    ]);
    if (pills) {
      container.appendChild(pills);
    }

    var desc = String(d.description || '').trim();
    var critic = String(d.criticReview || '').trim();
    var legacyReview = String(d.review || '').trim();
    if (critic && desc && critic.toLowerCase() === desc.toLowerCase()) {
      critic = '';
    }

    var renderedParagraphs = [];
    var overviewText = desc || (!critic ? legacyReview : '');
    if (overviewText) {
      renderedParagraphs = renderedParagraphs.concat(appendProseParagraphs(container, overviewText));
    }
    if (critic) {
      if (overviewText) {
        var reviewCard = el('div', 'album-review-card');
        reviewCard.appendChild(el('h3', 'credits-group-title', 'Album Review'));
        renderedParagraphs = renderedParagraphs.concat(appendProseParagraphs(reviewCard, critic));
        container.appendChild(reviewCard);
      } else {
        container.appendChild(el('h3', 'credits-group-title editorial-review-heading', 'Editorial Review'));
        renderedParagraphs = renderedParagraphs.concat(appendProseParagraphs(container, critic));
      }
    }
    return renderedParagraphs;
  }

  UIManager.prototype._renderArtistView = function (panel, artist) {
    var data = artist || {};
    var srcLabel = data.sourceLabel ? stripSourcePrefix(data.sourceLabel) : '';
    this._viewHeaderSources.artist = srcLabel ? { label: srcLabel, isAi: false } : null;
    var header = el('div', 'view-header-row');
    header.appendChild(el('h2', 'view-heading', data.name || 'Artist Profile', 'auto'));
    panel.appendChild(header);
    var renderedParagraphs = appendArtistBody(panel, data);
    applyProseDensity(panel, renderedParagraphs);
  };

  UIManager.prototype._renderAlbumView = function (panel, album) {
    var data = album || {};
    var badgeLabel = formatAiBadge(data, 'Album Notes');
    this._viewHeaderSources.album = badgeLabel
      ? { label: badgeLabel, isAi: Boolean(data.isAiGenerated) }
      : null;
    var header = el('div', 'view-header-row');
    header.appendChild(el('h2', 'view-heading', data.title || 'Album Deep-Dive', 'auto'));
    panel.appendChild(header);
    var renderedParagraphs = appendAlbumBody(panel, data);
    applyProseDensity(panel, renderedParagraphs);
  };

  UIManager.prototype._renderConsolidatedView = function (panel, combined) {
    var data = combined || {};
    var artist = data.artist || {};
    var album = data.album || {};

    var sourceParts = [];
    [stripSourcePrefix(artist.sourceLabel), album.isAiGenerated ? formatAiBadge(album) : stripSourcePrefix(album.sourceLabel)]
      .forEach(function (part) {
        if (part && sourceParts.indexOf(part) === -1) {
          sourceParts.push(part);
        }
      });
    var sourceText = sourceParts.join(' / ');
    this._viewHeaderSources['artist-album'] = sourceText
      ? { label: sourceText, isAi: Boolean(album.isAiGenerated) }
      : null;

    var wrap = el('div', 'consolidated-split');
    var renderedParagraphs = [];

    if (artist && (artist.bio || artist.fanartUrl || artist.thumbUrl)) {
      var artistBlock = el('section', 'consolidated-block');
      artistBlock.appendChild(el('h3', '', artist.name || 'Artist', 'auto'));
      renderedParagraphs = renderedParagraphs.concat(appendArtistBody(artistBlock, artist));
      wrap.appendChild(artistBlock);
    }

    if (album && (album.review || album.description || album.criticReview || album.label || album.year)) {
      var albumBlock = el('section', 'consolidated-block');
      albumBlock.appendChild(el('h3', '', album.title || 'Album', 'auto'));
      renderedParagraphs = renderedParagraphs.concat(appendAlbumBody(albumBlock, album));
      wrap.appendChild(albumBlock);
    }

    panel.appendChild(wrap);
    applyProseDensity(panel, renderedParagraphs);
  };

  function resolveCreditsHeadingText(data) {
    if (!data || typeof data !== 'object') {
      return '';
    }
    var scope = typeof data.scope === 'string' ? data.scope.trim().toLowerCase() : '';
    var releaseTitle = typeof data.releaseTitle === 'string' ? data.releaseTitle.trim() : '';
    var trackTitle = typeof data.trackTitle === 'string' ? data.trackTitle.trim() : '';

    if (scope === 'album') {
      var cleanAlbum = releaseTitle.replace(/\s*\((?:[^()]*\s)?album\)$/i, '').trim();
      return cleanAlbum ? ('Album: ' + cleanAlbum) : '';
    }
    if (scope === 'track' || data.recordingId) {
      return trackTitle || releaseTitle;
    }
    return trackTitle || releaseTitle;
  }

  function flattenCreditsByPerson(credits) {
    var data = credits || {};
    var order = [];
    var byPerson = Object.create(null);
    var keys = ['songwriting', 'performers', 'production', 'other'];
    for (var k = 0; k < keys.length; k += 1) {
      var list = Array.isArray(data[keys[k]]) ? data[keys[k]] : [];
      for (var i = 0; i < list.length; i += 1) {
        var entry = list[i] || {};
        var name = typeof entry.name === 'string' ? entry.name.trim() : '';
        if (!name) continue;
        var pKey = name.toLowerCase();
        if (!byPerson[pKey]) {
          byPerson[pKey] = { name: name, roles: [] };
          order.push(byPerson[pKey]);
        }
        var roles = Array.isArray(entry.roles) ? entry.roles : [];
        for (var r = 0; r < roles.length; r += 1) {
          var roleStr = typeof roles[r] === 'string' ? roles[r].trim() : '';
          if (roleStr && byPerson[pKey].roles.indexOf(roleStr) === -1) {
            byPerson[pKey].roles.push(roleStr);
          }
        }
      }
    }
    return order;
  }

  UIManager.prototype._renderCreditsView = function (panel, credits) {
    var self = this;
    var data = credits || {};
    var badgeLabel = formatAiBadge(data, 'Credits');
    this._viewHeaderSources.credits = badgeLabel
      ? { label: badgeLabel, isAi: Boolean(data.isAiGenerated) }
      : null;

    var creditsHeadingText = resolveCreditsHeadingText(data);
    if (creditsHeadingText) {
      var header = el('div', 'view-header-row credits-header-row');
      header.appendChild(el('h2', 'view-heading', creditsHeadingText, 'auto'));
      panel.appendChild(header);
    }

    var delta = (data.delta && typeof data.delta === 'object') ? data.delta : null;
    var deltaWrittenBy = (delta && Array.isArray(delta.writtenBy)) ? delta.writtenBy : [];
    var deltaThisTrack = (delta && Array.isArray(delta.thisTrack)) ? delta.thisTrack : [];
    var deltaCore = (delta && Array.isArray(delta.coreLineup)) ? delta.coreLineup : [];
    var showDelta = Boolean(
      delta &&
      delta.active &&
      (
        (deltaCore.length > 0 && (deltaWrittenBy.length > 0 || deltaThisTrack.length > 0)) ||
        (deltaWrittenBy.length > 0 && deltaThisTrack.length > 0)
      )
    );

    function canExplorePerson(name) {
      var s = String(name || '').trim();
      return Boolean(s && s.length >= 2 && !/^(?:unknown|various|various\s+artists|traditional|public\s+domain|n\/a|none)$/i.test(s));
    }

    function bindExplorePersonCard(card, name, rolesList) {
      if (!canExplorePerson(name)) {
        return;
      }
      card.type = 'button';
      if (typeof card.addEventListener === 'function') {
        card.addEventListener('click', function () {
          if (typeof self._handlers.onExploreNode === 'function') {
            self._handlers.onExploreNode({
              type: 'person',
              name: name,
              role: Array.isArray(rolesList) ? rolesList.join(' \u2022 ') : '',
              label: name
            });
          }
        });
      }
    }

    function buildCompactCreditsGrid(items) {
      var grid = el('div', 'credits-grid credits-grid-compact');
      for (var i = 0; i < items.length; i += 1) {
        var entry = items[i] || {};
        if (!entry.name) continue;
        var explorable = canExplorePerson(entry.name);
        var card = el(explorable ? 'button' : 'article', explorable ? 'credit-card is-core-compact is-clickable' : 'credit-card is-core-compact');
        card.appendChild(el('h4', 'credit-person', entry.name, 'auto'));
        var roles = Array.isArray(entry.roles) ? entry.roles.filter(Boolean) : [];
        if (roles.length > 0) {
          card.appendChild(el('p', 'credit-roles-compact', roles.join(' \u2022 '), 'auto'));
        }
        if (explorable) {
          bindExplorePersonCard(card, entry.name, roles);
        }
        grid.appendChild(card);
      }
      return grid;
    }

    var sections = el('div', 'credits-sections');

    if (showDelta) {
      if (deltaWrittenBy.length > 0) {
        var writtenWrap = el('section', 'credits-group credits-written-group');
        writtenWrap.appendChild(el('h3', 'credits-group-title', 'Written By'));
        writtenWrap.appendChild(buildCompactCreditsGrid(deltaWrittenBy));
        sections.appendChild(writtenWrap);
      }

      if (deltaThisTrack.length > 0) {
        var trackWrap = el('section', 'credits-group credits-delta-group');
        trackWrap.appendChild(el('h3', 'credits-group-title credits-delta-heading', 'This Track'));
        var featuredGrid = el('div', 'credits-grid credits-featured-grid');
        for (var fi = 0; fi < deltaThisTrack.length; fi += 1) {
          var fItem = deltaThisTrack[fi] || {};
          if (!fItem.name) continue;
          var fExplorable = canExplorePerson(fItem.name);
          var fCls = 'credit-card is-track-featured' +
            (fItem.isNewForAlbum ? ' is-new-for-album' : '') +
            (fExplorable ? ' is-clickable' : '');
          var fCard = el(fExplorable ? 'button' : 'article', fCls);
          fCard.appendChild(el('h4', 'credit-person', fItem.name, 'auto'));
          var fRoles = Array.isArray(fItem.roles) ? fItem.roles.filter(Boolean) : [];
          if (fRoles.length > 0) {
            var fRolesRow = el('div', 'credit-roles');
            for (var fr = 0; fr < fRoles.length; fr += 1) {
              fRolesRow.appendChild(el('span', 'credit-role-chip', fRoles[fr], 'auto'));
            }
            fCard.appendChild(fRolesRow);
          }
          if (fExplorable) {
            bindExplorePersonCard(fCard, fItem.name, fRoles);
          }
          featuredGrid.appendChild(fCard);
        }
        trackWrap.appendChild(featuredGrid);
        sections.appendChild(trackWrap);
      }

      if (deltaCore.length > 0) {
        var coreWrap = el('section', 'credits-group credits-core-group');
        var coreGroupTitle = (delta && delta.coreGroupTitle) ? String(delta.coreGroupTitle) : 'Core Album Lineup';
        coreWrap.appendChild(el('h3', 'credits-group-title', coreGroupTitle));
        coreWrap.appendChild(buildCompactCreditsGrid(deltaCore));
        sections.appendChild(coreWrap);
      }
    } else {
      var flatList = (delta && Array.isArray(delta.flatLineup) && delta.flatLineup.length > 0)
        ? delta.flatLineup
        : flattenCreditsByPerson(data);
      if (flatList.length > 0) {
        sections.appendChild(buildCompactCreditsGrid(flatList));
      }
    }

    panel.appendChild(sections);
  };

  UIManager.prototype._renderGalleryView = function (panel, gallery) {
    var self = this;
    var data = gallery || {};
    var primaryUrl = typeof data.primaryUrl === 'string' ? data.primaryUrl.trim() : '';
    var items = Array.isArray(data.items)
      ? data.items.filter(function (it) {
          return it &&
            isSafeImageUrl(it.url) &&
            it.kind !== 'front' &&
            (!primaryUrl || it.url.trim() !== primaryUrl);
        })
      : [];

    this._viewHeaderSources.gallery = null;
    this._galleryItems = items;
    this._activeGalleryIndex = 0;
    this._galleryDom = null;
    this._galleryCrossfadeToken += 1;

    if (items.length === 0) {
      return;
    }

    var wrap = el('div', 'gallery-stage-wrap');
    var frame = el('div', 'gallery-stage-frame');
    var matte = el('div', 'gallery-matte-backdrop');
    matte.setAttribute('aria-hidden', 'true');
    frame.appendChild(matte);

    var imgA = el('img', 'gallery-stage-img is-visible');
    imgA.alt = items[0].caption || items[0].roleLabel || 'Liner Gallery';
    imgA.decoding = 'async';
    frame.appendChild(imgA);

    var imgB = el('img', 'gallery-stage-img');
    imgB.alt = '';
    imgB.decoding = 'async';
    imgB.hidden = true;
    frame.appendChild(imgB);

    wrap.appendChild(frame);

    var captionBar = el('div', 'gallery-caption-bar');
    var captionMain = el('div', 'gallery-caption-main');
    var roleBadge = createSourceBadge(items[0].roleLabel || 'Visual', false);
    var captionText = el('span', 'gallery-caption-text', items[0].caption || '', 'auto');
    captionMain.appendChild(roleBadge);
    captionMain.appendChild(captionText);
    captionBar.appendChild(captionMain);

    var sourceBadge = createSourceBadge(items[0].sourceLabel || items[0].source || '', false);
    captionBar.appendChild(sourceBadge);
    wrap.appendChild(captionBar);

    var dotEls = [];
    var counterEl = null;

    if (items.length > 1) {
      var footer = el('div', 'stories-carousel-footer');
      var prevBtn = el('button', 'stories-nav-btn', '\u25C0');
      prevBtn.type = 'button';
      prevBtn.setAttribute('aria-label', 'Previous image');
      if (typeof prevBtn.addEventListener === 'function') {
        prevBtn.addEventListener('click', function () {
          if (typeof self._handlers.onStepGallery === 'function') {
            self._handlers.onStepGallery(-1, { manual: true });
          } else {
            self.stepGalleryItem(-1);
          }
        });
      }
      footer.appendChild(prevBtn);

      var dotsWrap = el('div', 'stories-dots');
      for (var i = 0; i < items.length; i += 1) {
        (function (idx) {
          var dotBtn = el('button', idx === 0 ? 'stories-dot is-active' : 'stories-dot');
          dotBtn.type = 'button';
          dotBtn.setAttribute('aria-label', 'Image ' + String(idx + 1) + ' of ' + String(items.length));
          if (typeof dotBtn.addEventListener === 'function') {
            dotBtn.addEventListener('click', function () {
              if (typeof self._handlers.onSelectGallery === 'function') {
                self._handlers.onSelectGallery(idx, { manual: true });
              } else {
                self.selectGalleryItem(idx);
              }
            });
          }
          dotsWrap.appendChild(dotBtn);
          dotEls.push(dotBtn);
        })(i);
      }
      footer.appendChild(dotsWrap);

      counterEl = el('span', 'stories-counter', '1 / ' + String(items.length));
      footer.appendChild(counterEl);

      var nextBtn = el('button', 'stories-nav-btn', '\u25B6');
      nextBtn.type = 'button';
      nextBtn.setAttribute('aria-label', 'Next image');
      if (typeof nextBtn.addEventListener === 'function') {
        nextBtn.addEventListener('click', function () {
          if (typeof self._handlers.onStepGallery === 'function') {
            self._handlers.onStepGallery(1, { manual: true });
          } else {
            self.stepGalleryItem(1);
          }
        });
      }
      footer.appendChild(nextBtn);
      wrap.appendChild(footer);
    }

    this._galleryDom = {
      frame: frame,
      matte: matte,
      imgA: imgA,
      imgB: imgB,
      activeLayer: 'A',
      roleBadge: roleBadge,
      captionText: captionText,
      sourceBadge: sourceBadge,
      dots: dotEls,
      counterEl: counterEl
    };

    panel.appendChild(wrap);
    this.selectGalleryItem(0, { immediate: true });
  };

  UIManager.prototype.getGalleryItemCount = function () {
    return Array.isArray(this._galleryItems) ? this._galleryItems.length : 0;
  };

  UIManager.prototype.getActiveGalleryIndex = function () {
    return this._activeGalleryIndex || 0;
  };

  UIManager.prototype.selectGalleryItem = function (index, options) {
    var self = this;
    var opts = options || {};
    var items = this._galleryItems || [];
    var dom = this._galleryDom;
    if (items.length === 0 || !dom) {
      this._activeGalleryIndex = 0;
      return Promise.resolve(0);
    }
    var target = ((Number(index) || 0) % items.length + items.length) % items.length;
    this._activeGalleryIndex = target;
    var item = items[target];

    for (var d = 0; d < dom.dots.length; d += 1) {
      var dot = dom.dots[d];
      var isDotAct = d === target;
      if (dot.classList && typeof dot.classList.toggle === 'function') {
        dot.classList.toggle('is-active', isDotAct);
      } else {
        var dotCleaned = String(dot.className || '').replace(/\bis-active\b/g, '').replace(/\s+/g, ' ').trim();
        dot.className = isDotAct ? (dotCleaned + ' is-active').trim() : dotCleaned;
      }
    }
    if (dom.counterEl) {
      dom.counterEl.textContent = String(target + 1) + ' / ' + String(items.length);
    }
    if (dom.roleBadge) {
      dom.roleBadge.textContent = item.roleLabel || 'Visual';
    }
    if (dom.captionText) {
      dom.captionText.textContent = item.caption || '';
      applyTextDirectionAndFont(dom.captionText, item.caption || '');
    }
    if (dom.sourceBadge) {
      dom.sourceBadge.textContent = stripSourcePrefix(item.sourceLabel || item.source || '');
    }

    var token = ++this._galleryCrossfadeToken;
    var safeUrl = item.url.trim();
    return preloadImageCandidate(safeUrl, item.kind === 'front' ? 0 : 400, item.kind === 'front' ? 0 : 300, opts.preloadFn)
      .then(function (res) {
        if (token !== self._galleryCrossfadeToken || !self._galleryDom) {
          return target;
        }
        var useUrl = (res && res.ok) ? safeUrl : safeUrl;
        var w = (res && res.ok) ? res.width : 1000;
        var h = (res && res.ok) ? res.height : 1000;
        var framing = classifyImageFraming(w, h, 1.6, item.allowCrop !== false);

        if (dom.frame && dom.frame.classList) {
          dom.frame.classList.toggle('is-matte-contain', framing.useMatteContain);
        }
        setCssBackgroundUrl(dom.matte, framing.useMatteContain ? useUrl : '');

        if (opts.immediate || prefersReducedMotion()) {
          dom.imgA.src = useUrl;
          dom.imgA.alt = item.caption || item.roleLabel || '';
          dom.imgA.hidden = false;
          if (dom.imgA.classList) dom.imgA.classList.add('is-visible');
          dom.imgB.hidden = true;
          if (dom.imgB.classList) dom.imgB.classList.remove('is-visible');
          dom.activeLayer = 'A';
          return target;
        }

        var incoming = dom.activeLayer === 'A' ? dom.imgB : dom.imgA;
        var outgoing = dom.activeLayer === 'A' ? dom.imgA : dom.imgB;
        dom.activeLayer = dom.activeLayer === 'A' ? 'B' : 'A';
        incoming.src = useUrl;
        incoming.alt = item.caption || item.roleLabel || '';
        incoming.hidden = false;
        if (incoming.classList) {
          void incoming.offsetWidth;
          incoming.classList.add('is-visible');
        }
        if (outgoing && outgoing.classList) {
          outgoing.classList.remove('is-visible');
        }
        return target;
      });
  };

  UIManager.prototype.stepGalleryItem = function (delta, options) {
    var items = this._galleryItems || [];
    if (items.length <= 1) {
      return Promise.resolve(0);
    }
    return this.selectGalleryItem((this._activeGalleryIndex || 0) + (Number(delta) || 1), options);
  };

  UIManager.prototype.updateTracklistProgress = function (currentTrackSecs) {
    var st = this._tracklistState;
    if (!st || typeof st.priorElapsedSecs !== 'number' || typeof st.totalAlbumSecs !== 'number' || st.totalAlbumSecs <= 0) {
      return;
    }
    var cur = Math.max(0, Math.floor(Number(currentTrackSecs) || 0));
    var totalElapsed = Math.min(st.totalAlbumSecs, st.priorElapsedSecs + cur);
    var elapsedStr = formatTime(totalElapsed);
    var totalStr = formatTime(st.totalAlbumSecs);

    if (st.elapsedEl) {
      st.elapsedEl.textContent = elapsedStr;
    }
    if (st.albumBarEl) {
      st.albumBarEl.setAttribute('aria-valuenow', String(totalElapsed));
      st.albumBarEl.setAttribute('aria-valuetext', elapsedStr + ' of ' + totalStr);
    }
    if (st.activeSegFillEl && typeof st.currentTrackDurationSecs === 'number' && st.currentTrackDurationSecs > 0) {
      var segPct = Math.max(0, Math.min(100, (cur / st.currentTrackDurationSecs) * 100));
      st.activeSegFillEl.style.width = segPct.toFixed(1) + '%';
    }
  };

  UIManager.prototype.recenterActiveTracklistRow = function () {
    var st = this._tracklistState;
    if (st && st.activeRowEl && typeof st.activeRowEl.scrollIntoView === 'function') {
      try {
        st.activeRowEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } catch (_err) {
        // Ignore mock or unsupported scrollIntoView options
      }
    }
  };

  function buildTracklistStickyHeader(data, tracks) {
    var stickyHeader = el('div', 'tracklist-sticky-header');
    var header = el('div', 'view-header-row tracklist-header-row');

    var headingBlock = el('div', 'tracklist-heading-block');
    headingBlock.appendChild(el('h2', 'view-heading', data.albumTitle || 'Album Tracklist', 'auto'));

    var subParts = [];
    if (data.releaseYear) {
      subParts.push(String(data.releaseYear));
    }
    if (tracks.length > 0) {
      subParts.push(String(tracks.length) + (tracks.length === 1 ? ' track' : ' tracks'));
    }
    if (subParts.length > 0) {
      headingBlock.appendChild(el('p', 'tracklist-subtitle', subParts.join(' \u00B7 ')));
    }
    header.appendChild(headingBlock);

    var hasTotalSecs = typeof data.totalAlbumSecs === 'number' && data.totalAlbumSecs > 0;
    var hasPriorSecs = typeof data.priorElapsedSecs === 'number';
    var elapsedEl = null;
    var albumBarEl = null;
    var activeSegFillEl = null;
    var currentTrackDurationSecs = null;

    if (hasTotalSecs && hasPriorSecs) {
      var initialElapsed = Math.min(data.totalAlbumSecs, data.priorElapsedSecs);
      var timing = el('div', 'tracklist-timing');
      timing.setAttribute('dir', 'ltr');

      elapsedEl = el('span', 'tracklist-time-elapsed', formatTime(initialElapsed));
      var sepEl = el('span', 'tracklist-time-sep', '/');
      var totalEl = el('span', 'tracklist-time-total', formatTime(data.totalAlbumSecs));

      timing.appendChild(elapsedEl);
      timing.appendChild(sepEl);
      timing.appendChild(totalEl);
      header.appendChild(timing);
    } else if (hasTotalSecs) {
      var totalOnlyTiming = el('div', 'tracklist-timing is-total-only');
      totalOnlyTiming.setAttribute('dir', 'ltr');
      totalOnlyTiming.appendChild(el('span', 'tracklist-time-total', 'Total ' + formatTime(data.totalAlbumSecs)));
      header.appendChild(totalOnlyTiming);
    }

    stickyHeader.appendChild(header);

    if (hasTotalSecs && tracks.length > 0) {
      albumBarEl = el('div', 'tracklist-album-bar');
      if (hasPriorSecs) {
        albumBarEl.setAttribute('role', 'progressbar');
        albumBarEl.setAttribute('aria-label', 'Album recording progress');
        albumBarEl.setAttribute('aria-valuemin', '0');
        albumBarEl.setAttribute('aria-valuemax', String(Math.round(data.totalAlbumSecs)));
        albumBarEl.setAttribute('aria-valuenow', String(Math.round(data.priorElapsedSecs)));
        albumBarEl.setAttribute('aria-valuetext', formatTime(data.priorElapsedSecs) + ' of ' + formatTime(data.totalAlbumSecs));
      } else {
        albumBarEl.setAttribute('aria-hidden', 'true');
      }

      for (var si = 0; si < tracks.length; si += 1) {
        var segTrack = tracks[si] || {};
        var segDur = (typeof segTrack.durationSecs === 'number' && segTrack.durationSecs > 0)
          ? segTrack.durationSecs
          : 0;
        if (segDur <= 0) {
          continue;
        }
        var segStateCls = segTrack.status === 'current'
          ? 'is-current'
          : (segTrack.status === 'played' ? 'is-played' : 'is-upcoming');
        var segEl = el('div', 'tracklist-album-seg ' + segStateCls);
        segEl.setAttribute('aria-hidden', 'true');
        segEl.style.flexGrow = String(segDur);

        var segFill = el('div', 'tracklist-album-seg-fill');
        if (segTrack.status === 'played') {
          segFill.style.width = '100%';
        } else if (segTrack.status === 'current') {
          segFill.style.width = '0%';
          activeSegFillEl = segFill;
          currentTrackDurationSecs = segDur;
        } else {
          segFill.style.width = '0%';
        }

        segEl.appendChild(segFill);
        albumBarEl.appendChild(segEl);
      }

      if (albumBarEl.childNodes.length > 0) {
        stickyHeader.appendChild(albumBarEl);
      } else {
        albumBarEl = null;
      }
    }

    return {
      node: stickyHeader,
      elapsedEl: elapsedEl,
      albumBarEl: albumBarEl,
      activeSegFillEl: activeSegFillEl,
      currentTrackDurationSecs: currentTrackDurationSecs
    };
  }

  /** Builds one tracklist `<li>` row (clickable `<button>` when queue-jumpable). */
  function buildTracklistRow(item, canJump, onPlayQueueTrack) {
    var isCurrent = item.status === 'current';
    var isPlayed = item.status === 'played';
    var stateCls = isCurrent ? 'is-current' : (isPlayed ? 'is-played' : 'is-upcoming');
    var li = el('li', 'tracklist-li ' + stateCls);
    var clickable = Boolean(canJump && item.queueSongId !== null && item.queueSongId !== undefined);

    var rowEl = clickable
      ? el('button', 'tracklist-row is-clickable ' + stateCls)
      : el('div', 'tracklist-row ' + stateCls);
    if (clickable) {
      rowEl.type = 'button';
      rowEl.setAttribute('data-queue-song-id', String(item.queueSongId));
    }
    if (isCurrent) {
      (clickable ? rowEl : li).setAttribute('aria-current', 'true');
    }

    var stateGlyph = isCurrent ? '\u25B6' : (isPlayed ? '\u2713' : '');
    var stateSpan = el('span', 'tracklist-state-icon', stateGlyph);
    stateSpan.setAttribute('aria-hidden', 'true');
    rowEl.appendChild(stateSpan);

    var rawNum = item.numberLabel !== undefined && item.numberLabel !== null ? String(item.numberLabel).trim() : '';
    var numText = /^\d+$/.test(rawNum)
      ? String(Number(rawNum))
      : String(item.discTrackNumber || item.position || '');
    if (/^\d+$/.test(numText) && Number(numText) < 10) {
      numText = '0' + numText;
    }
    rowEl.appendChild(el('span', 'tracklist-num', numText));

    rowEl.appendChild(el('span', 'tracklist-title', item.title || '', 'auto'));

    if (typeof item.durationSecs === 'number' && item.durationSecs > 0) {
      rowEl.appendChild(el('span', 'tracklist-duration', formatTime(item.durationSecs)));
    }

    if (clickable) {
      rowEl.addEventListener('click', function () {
        if (typeof onPlayQueueTrack === 'function') {
          onPlayQueueTrack(item.queueSongId, item);
        }
      });
    }

    li.appendChild(rowEl);
    return { li: li, activeRowEl: isCurrent ? rowEl : null };
  }

  /** Renders the Factual Album Tracklist view grouped by disc with live playback progress. */
  UIManager.prototype._renderTracklistView = function (panel, tracklist) {
    var self = this;
    var data = tracklist || {};
    var tracks = Array.isArray(data.tracks) ? data.tracks : [];
    var srcLabel = data.sourceLabel ? stripSourcePrefix(data.sourceLabel) : '';
    this._viewHeaderSources.tracklist = srcLabel ? { label: srcLabel, isAi: false } : null;
    this._tracklistState = null;

    var headerState = buildTracklistStickyHeader(data, tracks);
    panel.appendChild(headerState.node);

    if (tracks.length === 0) {
      panel.appendChild(el('p', 'empty-state', 'Tracklist unavailable for this release.'));
      return;
    }

    var wrap = el('div', 'tracklist-sections');
    var discGroups = [];
    var discIndexByNum = Object.create(null);
    for (var i = 0; i < tracks.length; i += 1) {
      var tr = tracks[i] || {};
      var discNo = tr.discNumber || 1;
      if (discIndexByNum[discNo] === undefined) {
        discIndexByNum[discNo] = discGroups.length;
        discGroups.push({
          discNumber: discNo,
          discTitle: tr.discTitle || '',
          items: []
        });
      }
      discGroups[discIndexByNum[discNo]].items.push(tr);
    }

    var showDiscHeaders = (data.discCount > 1) || discGroups.length > 1;
    var activeRowEl = null;

    for (var gi = 0; gi < discGroups.length; gi += 1) {
      var grp = discGroups[gi];
      var sec = el('section', 'tracklist-disc-section');
      if (showDiscHeaders) {
        var discHeadingText = grp.discTitle
          ? ('Disc ' + String(grp.discNumber) + ' \u2022 ' + grp.discTitle)
          : ('Disc ' + String(grp.discNumber));
        sec.appendChild(el('h3', 'tracklist-disc-heading', discHeadingText, 'auto'));
      }

      var ol = el('ol', 'tracklist-rows');
      for (var ri = 0; ri < grp.items.length; ri += 1) {
        var builtRow = buildTracklistRow(grp.items[ri], data.canJump, function (songId, item) {
          if (typeof self._handlers.onPlayQueueTrack === 'function') {
            self._handlers.onPlayQueueTrack(songId, item);
          }
        });
        if (builtRow.activeRowEl) {
          activeRowEl = builtRow.activeRowEl;
        }
        ol.appendChild(builtRow.li);
      }

      sec.appendChild(ol);
      wrap.appendChild(sec);
    }

    panel.appendChild(wrap);
    this._tracklistState = {
      elapsedEl: headerState.elapsedEl,
      albumBarEl: headerState.albumBarEl,
      activeSegFillEl: headerState.activeSegFillEl,
      currentTrackDurationSecs: headerState.currentTrackDurationSecs,
      priorElapsedSecs: typeof data.priorElapsedSecs === 'number' ? data.priorElapsedSecs : null,
      totalAlbumSecs: typeof data.totalAlbumSecs === 'number' ? data.totalAlbumSecs : null,
      activeRowEl: activeRowEl
    };
  };

  UIManager.prototype._renderRelatedView = function (panel, related) {
    var self = this;
    var data = related || {};
    var showBlurbs = data.showBlurbs !== false;
    var crossovers = Array.isArray(data.crossovers) ? data.crossovers.slice(0, 2) : [];
    var badgeLabel = formatAiBadge(data, crossovers.length > 0 ? 'Wikipedia' : 'Recommendations');
    if (crossovers.length > 0 && badgeLabel && !/wikipedia/i.test(badgeLabel)) {
      badgeLabel = badgeLabel + ' \u2022 Wikipedia';
    }
    this._viewHeaderSources.related = badgeLabel
      ? { label: badgeLabel, isAi: Boolean(data.isAiGenerated) }
      : null;

    var sections = el('div', 'related-sections');

    if (crossovers.length > 0) {
      var crossSec = el('div', 'crossovers-section');
      crossSec.appendChild(el('h3', 'related-group-title', 'Crew & Session Crossovers'));
      var crossList = el('div', 'crossovers-list');
      for (var ci = 0; ci < crossovers.length; ci += 1) {
        (function (cr) {
          if (!cr || !cr.name || !cr.summary) return;
          var cCard = el('button', 'related-card crossover-card is-clickable');
          cCard.type = 'button';
          var cHead = el('div', 'crossover-card-header');
          cHead.appendChild(el('h4', 'related-card-title', cr.name, 'auto'));
          if (cr.role) {
            cHead.appendChild(el('span', 'crossover-role-tag', cr.role, 'auto'));
          }
          cCard.appendChild(cHead);
          cCard.appendChild(el('p', 'crossover-summary', cr.summary, 'auto'));
          if (typeof cCard.addEventListener === 'function') {
            cCard.addEventListener('click', function () {
              if (typeof self._handlers.onExploreNode === 'function') {
                self._handlers.onExploreNode({
                  type: 'person',
                  name: cr.name,
                  role: cr.role || '',
                  knownSummary: cr.summary || '',
                  knownThumbUrl: cr.thumbUrl || '',
                  label: cr.name
                });
              }
            });
          }
          crossList.appendChild(cCard);
        })(crossovers[ci]);
      }
      crossSec.appendChild(crossList);
      sections.appendChild(crossSec);
    }

    var artists = Array.isArray(data.artists) ? data.artists.slice(0, 6) : [];
    if (artists.length > 0) {
      var artistSec = el('div', '');
      artistSec.appendChild(el('h3', 'related-group-title', 'Similar Artists'));
      var artistGrid = el('div', 'related-grid');
      for (var i = 0; i < artists.length; i += 1) {
        (function (a) {
          if (!a) return;
          var hasName = Boolean(a.name && String(a.name).trim());
          var aCard = el(hasName ? 'button' : 'article', hasName ? 'related-card is-clickable' : 'related-card');
          if (hasName) {
            aCard.type = 'button';
          }
          if (isSafeImageUrl(a.imageUrl)) {
            var aImg = el('img', 'related-card-thumb');
            aImg.alt = a.name || '';
            aImg.decoding = 'async';
            aImg.addEventListener('error', function () {
              this.hidden = true;
            });
            aImg.src = a.imageUrl.trim();
            aCard.appendChild(aImg);
          }
          aCard.appendChild(el('h4', 'related-card-title', a.name || 'Artist', 'auto'));
          var aSub = showBlurbs ? (a.reason || '') : '';
          if (aSub) {
            aCard.appendChild(el('p', 'related-card-sub', aSub, 'auto'));
          }
          if (hasName && typeof aCard.addEventListener === 'function') {
            aCard.addEventListener('click', function () {
              if (typeof self._handlers.onExploreNode === 'function') {
                self._handlers.onExploreNode({
                  type: 'person',
                  name: a.name,
                  role: 'Similar Artist',
                  knownSummary: aSub || '',
                  label: a.name
                });
              }
            });
          }
          artistGrid.appendChild(aCard);
        })(artists[i]);
      }
      artistSec.appendChild(artistGrid);
      sections.appendChild(artistSec);
    }

    var tracks = Array.isArray(data.tracks) ? data.tracks.slice(0, 6) : [];
    if (tracks.length > 0) {
      var trackSec = el('div', '');
      trackSec.appendChild(el('h3', 'related-group-title', 'Recommended Tracks'));
      var trackGrid = el('div', 'related-grid');
      for (var j = 0; j < tracks.length; j += 1) {
        (function (t) {
          if (!t) return;
          var trTitle = t.title || t.name || '';
          var hasTarget = Boolean(trTitle || t.artist);
          var tCard = el(hasTarget ? 'button' : 'article', hasTarget ? 'related-card is-clickable' : 'related-card');
          if (hasTarget) {
            tCard.type = 'button';
          }
          if (isSafeImageUrl(t.imageUrl)) {
            var tImg = el('img', 'related-card-thumb');
            tImg.alt = trTitle;
            tImg.decoding = 'async';
            tImg.addEventListener('error', function () {
              this.hidden = true;
            });
            tImg.src = t.imageUrl.trim();
            tCard.appendChild(tImg);
          }
          tCard.appendChild(el('h4', 'related-card-title', trTitle || 'Track', 'auto'));
          var subParts = [];
          if (t.artist) subParts.push(t.artist);
          if (showBlurbs && t.reason) {
            subParts.push(t.reason);
          } else if (t.album) {
            subParts.push(t.album);
          }
          if (subParts.length > 0) {
            var subP = el('p', 'related-card-sub');
            for (var spIdx = 0; spIdx < subParts.length; spIdx += 1) {
              if (spIdx > 0) {
                subP.appendChild(el('span', 'related-card-sub-sep', ' \u2022 '));
              }
              subP.appendChild(el('span', 'related-card-sub-part', subParts[spIdx], 'auto'));
            }
            tCard.appendChild(subP);
          }
          if (hasTarget && typeof tCard.addEventListener === 'function') {
            tCard.addEventListener('click', function () {
              if (typeof self._handlers.onExploreNode === 'function') {
                self._handlers.onExploreNode({
                  type: 'track',
                  trackTitle: trTitle,
                  artist: t.artist || '',
                  album: t.album || '',
                  knownSummary: (showBlurbs && t.reason) ? t.reason : '',
                  knownImageUrl: t.imageUrl || '',
                  label: trTitle || t.artist
                });
              }
            });
          }
          trackGrid.appendChild(tCard);
        })(tracks[j]);
      }
      trackSec.appendChild(trackGrid);
      sections.appendChild(trackSec);
    }

    panel.appendChild(sections);
  };

  UIManager.prototype.renderStageNavigation = function (views, activeViewId) {
    var self = this;
    var tabsEl = byId('stage-tabs');
    var dotsEl = byId('cycle-dots');
    var list = Array.isArray(views) ? views : [];

    if (tabsEl) {
      clearElement(tabsEl);
      for (var i = 0; i < list.length; i += 1) {
        (function (view) {
          var isActive = view.id === activeViewId;
          var btn = el('button', isActive ? 'stage-tab is-active' : 'stage-tab', view.tabLabel || view.title);
          btn.type = 'button';
          btn.setAttribute('role', 'tab');
          btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
          btn.setAttribute('aria-controls', VIEW_PANEL_IDS[view.id] || '');
          btn.setAttribute('data-view-id', view.id);
          btn.addEventListener('click', function () {
            if (typeof self._handlers.onSelectView === 'function') {
              var Platform = root.BluOSTV && root.BluOSTV.Platform;
              var isDpadOnly = Boolean(Platform && typeof Platform.isDpadOnly === 'function' && Platform.isDpadOnly());
              self._handlers.onSelectView(view.id, {
                focusView: !isDpadOnly,
                immediate: isDpadOnly,
                manual: true
              });
            }
          });
          tabsEl.appendChild(btn);
        })(list[i]);
      }
    }

    if (dotsEl) {
      clearElement(dotsEl);
      for (var j = 0; j < list.length; j += 1) {
        var dot = el('span', list[j].id === activeViewId ? 'cycle-dot is-active' : 'cycle-dot');
        dot.setAttribute('data-view-id', list[j].id);
        dotsEl.appendChild(dot);
      }
    }
  };

  UIManager.prototype.switchStageView = function (viewId, options) {
    var self = this;
    var opts = options || {};
    var prevId = this._activeViewId;
    this._activeViewId = viewId || '';
    if (viewId) {
      this.setStageLoadingState(false);
    }
    this._transitionCounter += 1;
    var txId = this._transitionCounter;

    var applyDomState = function () {
      var panels = document.querySelectorAll('#stage-views .stage-view');
      var isExploring = typeof document !== 'undefined' && document.body && document.body.classList && document.body.classList.contains('is-exploring');
      var targetPanel = null;
      for (var i = 0; i < panels.length; i += 1) {
        var panel = panels[i];
        var panelView = panel.getAttribute('data-view');
        var isTarget = isExploring ? (panelView === 'explore') : (panelView === viewId);
        if (isTarget) {
          targetPanel = panel;
          panel.classList.remove('inactive');
          panel.removeAttribute('aria-hidden');
          panel.removeAttribute('inert');
        } else {
          panel.classList.remove('is-entering');
          panel.classList.add('inactive');
          panel.setAttribute('aria-hidden', 'true');
          panel.setAttribute('inert', '');
        }
      }

      var tabs = document.querySelectorAll('#stage-tabs .stage-tab');
      for (var t = 0; t < tabs.length; t += 1) {
        var tab = tabs[t];
        var isTabActive = tab.getAttribute('data-view-id') === viewId;
        tab.classList.toggle('is-active', isTabActive);
        tab.setAttribute('aria-selected', isTabActive ? 'true' : 'false');
      }

      var dots = document.querySelectorAll('#cycle-dots .cycle-dot');
      for (var d = 0; d < dots.length; d += 1) {
        var dot = dots[d];
        dot.classList.toggle('is-active', dot.getAttribute('data-view-id') === viewId);
      }

      if (!isExploring) {
        self._updateStageFooterSource(viewId);
      }

      if (typeof opts.onAfterDomUpdate === 'function') {
        try {
          opts.onAfterDomUpdate(targetPanel);
        } catch (_err) {
          // ignore post-update hook error
        }
      }

      return targetPanel;
    };

    var routeFocus = function (panel) {
      if (txId !== self._transitionCounter) {
        return;
      }
      if (opts.focusView && panel && typeof panel.focus === 'function') {
        try {
          panel.focus({ preventScroll: true });
        } catch (_err) {
          panel.focus();
        }
      }
    };

    var isDimmed = Boolean(
      typeof document !== 'undefined' &&
      (
        (document.body && document.body.classList && document.body.classList.contains('is-showcase-dimmed')) ||
        (document.documentElement && document.documentElement.classList && document.documentElement.classList.contains('is-showcase-dimmed'))
      )
    );

    var canTransition =
      typeof document !== 'undefined' &&
      typeof document.startViewTransition === 'function' &&
      !opts.immediate &&
      !isDimmed &&
      prevId !== viewId &&
      !prefersReducedMotion();

    if (canTransition) {
      var activePanelRef = null;
      try {
        var transition = document.startViewTransition(function () {
          activePanelRef = applyDomState();
        });
        if (transition && transition.updateCallbackDone && typeof transition.updateCallbackDone.catch === 'function') {
          transition.updateCallbackDone.catch(function () {});
        }
        if (transition && transition.finished && typeof transition.finished.then === 'function') {
          transition.finished.then(
            function () { routeFocus(activePanelRef); },
            function () { routeFocus(activePanelRef); }
          );
        } else {
          routeFocus(activePanelRef);
        }
        return;
      } catch (_err) {
        // Fall through to synchronous update if View Transition fails
      }
    }

    var activePanel = applyDomState();
    if (activePanel && !opts.immediate && prevId !== viewId && !prefersReducedMotion()) {
      activePanel.classList.remove('is-entering');
      void activePanel.offsetWidth;
      activePanel.classList.add('is-entering');
    }
    routeFocus(activePanel);
  };

  UIManager.prototype.scrollActiveStageView = function (deltaPx) {
    var isExploring = typeof document !== 'undefined' && document.body && document.body.classList && document.body.classList.contains('is-exploring');
    if (!isExploring && !this._activeViewId) {
      return;
    }
    var panel = isExploring ? byId('view-explore') : (VIEW_PANEL_IDS[this._activeViewId] ? byId(VIEW_PANEL_IDS[this._activeViewId]) : null);
    if (!panel || panel.classList.contains('inactive')) {
      return;
    }
    if (typeof panel.scrollBy === 'function') {
      panel.scrollBy({
        top: deltaPx,
        behavior: prefersReducedMotion() ? 'auto' : 'smooth'
      });
    } else {
      panel.scrollTop += deltaPx;
    }
  };

  function resolveUISubmodule(globalName, nodePath) {
    if (root.BluOSTV && root.BluOSTV[globalName]) {
      return root.BluOSTV[globalName];
    }
    if (typeof require === 'function') {
      try {
        return require(nodePath);
      } catch (_err) {
        return null;
      }
    }
    return null;
  }

  var uiHelpers = {
    byId: byId,
    clearElement: clearElement,
    el: el,
    isSafeImageUrl: isSafeImageUrl,
    createSourceBadge: createSourceBadge,
    stripSourcePrefix: stripSourcePrefix,
    formatTime: formatTime,
    applyTextDirectionAndFont: applyTextDirectionAndFont,
    preloadImageCandidate: preloadImageCandidate,
    getProgressSection: getProgressSection,
    isLgTvDevice: isLgTvDevice,
    createTvIconSvg: createTvIconSvg
  };

  var uiColorMod = resolveUISubmodule('UIColor', './ui-color.js');
  if (uiColorMod && typeof uiColorMod.attach === 'function') {
    uiColorMod.attach(UIManager, uiHelpers);
  }
  var uiWingsMod = resolveUISubmodule('UIWings', './ui-wings.js');
  if (uiWingsMod && typeof uiWingsMod.attach === 'function') {
    uiWingsMod.attach(UIManager, uiHelpers);
  }
  var uiSettingsMod = resolveUISubmodule('UISettings', './ui-settings.js');
  if (uiSettingsMod && typeof uiSettingsMod.attach === 'function') {
    uiSettingsMod.attach(UIManager, uiHelpers);
  }
  var uiOnboardingMod = resolveUISubmodule('UIOnboarding', './ui-onboarding.js');
  if (uiOnboardingMod && typeof uiOnboardingMod.attach === 'function') {
    uiOnboardingMod.attach(UIManager, uiHelpers);
  }
  var uiExploreMod = resolveUISubmodule('UIExplore', './ui-explore.js');
  if (uiExploreMod && typeof uiExploreMod.attach === 'function') {
    uiExploreMod.attach(UIManager, uiHelpers);
  }

  var uiInstance = new UIManager();

  root.BluOSTV.UI = uiInstance;
  root.BluOSTV.UIManager = UIManager;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = uiInstance;
  }
})(typeof window !== 'undefined' ? window : globalThis);
