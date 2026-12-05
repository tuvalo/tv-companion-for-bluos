/**
 * @fileoverview Pure Showcase Ambient Wings layout geometry and discrete fade controller.
 *
 * Responsibilities:
 * - Computes collision-free left/right flank coordinates for subordinate gallery
 *   photos and editorial whispers in Pure Showcase Mode, keeping the central
 *   artwork column and top status bar completely unobstructed.
 * - Handles `display: none` <-> `block` fade transitions via CSS `allow-discrete`
 *   when supported, falling back to `[data-closing]` + WAAPI/timer cleanup.
 * - Evicts active wing elements if horizontal OLED pan shifts the center panel into them.
 *
 * Dependencies: `UIManager` (attached via `BluOSTV.UIWings.attach`).
 * Exports: `window.BluOSTV.UIWings` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  var WING_CENTER_GUTTER_PX = 44;
  var WING_OUTER_MARGIN_PX = 16;
  var WING_TOP_GUTTER_PX = 20;
  var WING_BOTTOM_MARGIN_PX = 16;
  var WING_ITEM_GAP_PX = 24;
  var WING_MIN_WIDTH_PX = 210;
  var WING_MIN_HEIGHT_PX = 170;

  var supportsDisplayTransition;

  function canTransitionDisplay() {
    if (supportsDisplayTransition !== undefined) {
      return supportsDisplayTransition;
    }
    if (
      typeof root.CSS === 'undefined' ||
      typeof root.CSS.supports !== 'function' ||
      !root.CSS.supports('transition-behavior', 'allow-discrete') ||
      typeof document === 'undefined' ||
      !document.body ||
      typeof document.createElement !== 'function' ||
      typeof document.body.appendChild !== 'function' ||
      typeof root.getComputedStyle !== 'function'
    ) {
      return false;
    }
    var probe = document.createElement('div');
    // Intentionally test shorthand so browsers ignoring allow-discrete drop display timing cleanly.
    probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
    document.body.appendChild(probe);
    void root.getComputedStyle(probe).display;
    probe.style.display = 'none';
    supportsDisplayTransition = root.getComputedStyle(probe).display === 'block';
    if (typeof probe.remove === 'function') {
      probe.remove();
    } else if (probe.parentNode && typeof probe.parentNode.removeChild === 'function') {
      probe.parentNode.removeChild(probe);
    }
    return supportsDisplayTransition;
  }

  function rectsOverlap(a, b, pad) {
    if (!a || !b) {
      return false;
    }
    var p = typeof pad === 'number' && Number.isFinite(pad) ? pad : 0;
    return !(
      (a.left + a.width + p) <= b.left ||
      (b.left + b.width + p) <= a.left ||
      (a.top + a.height + p) <= b.top ||
      (b.top + b.height + p) <= a.top
    );
  }

  /**
   * Fits an aspect-preserved subordinate image box into the widest available flank zone
   * so secondary gallery images stay noticeably smaller than the central album cover.
   */
  function fitShowcaseWingPhotoSize(naturalWidth, naturalHeight, maxZoneWidth, maxZoneHeight, centerArtWidth, centerArtHeight) {
    var wNat = Number(naturalWidth) > 0 ? Number(naturalWidth) : 1;
    var hNat = Number(naturalHeight) > 0 ? Number(naturalHeight) : 1;
    var aspect = wNat / hNat;
    var capW = Math.min(
      Math.max(0, maxZoneWidth * 0.86),
      centerArtWidth > 0 ? (centerArtWidth * 0.68) : 340,
      380
    );
    var capH = Math.min(
      Math.max(0, maxZoneHeight * 0.58),
      centerArtHeight > 0 ? (centerArtHeight * 0.78) : 360,
      360
    );
    if (capW <= 0 || capH <= 0) {
      return null;
    }
    var width = capW;
    var height = width / aspect;
    if (height > capH) {
      height = capH;
      width = height * aspect;
    }
    width = Math.round(width);
    height = Math.round(height);
    if (width < 110 || height < 90) {
      return null;
    }
    return { width: width, height: height };
  }

  /**
   * Computes a collision-free random (x, y) slot for a flanking photo or whisper inside
   * the left or right black margins, avoiding the central column, top bar, and active items.
   */
  function computeShowcaseWingPlacement(params) {
    var opts = params || {};
    var container = opts.containerRect;
    var center = opts.centerRect;
    var itemWidth = Number(opts.itemWidth) || 0;
    var itemHeight = Number(opts.itemHeight) || 0;
    if (!container || !center || container.width <= 0 || container.height <= 0 || itemWidth <= 0 || itemHeight <= 0) {
      return null;
    }
    var rand = typeof opts.randomFn === 'function' ? opts.randomFn : Math.random;
    var topBound = Math.max(WING_OUTER_MARGIN_PX, (Number(opts.topBarBottom) || 0) + WING_TOP_GUTTER_PX);
    var bottomBound = container.height - WING_BOTTOM_MARGIN_PX;
    var usableHeight = bottomBound - topBound;
    if (usableHeight < Math.max(WING_MIN_HEIGHT_PX, itemHeight)) {
      return null;
    }

    var zones = [
      {
        side: 'left',
        left: WING_OUTER_MARGIN_PX,
        top: topBound,
        right: Math.min(center.left - WING_CENTER_GUTTER_PX, container.width - WING_OUTER_MARGIN_PX),
        bottom: bottomBound
      },
      {
        side: 'right',
        left: Math.max(center.right + WING_CENTER_GUTTER_PX, WING_OUTER_MARGIN_PX),
        top: topBound,
        right: container.width - WING_OUTER_MARGIN_PX,
        bottom: bottomBound
      }
    ].filter(function (z) {
      return (z.right - z.left) >= Math.max(WING_MIN_WIDTH_PX, itemWidth) &&
        (z.bottom - z.top) >= Math.max(WING_MIN_HEIGHT_PX, itemHeight);
    });

    if (zones.length === 0) {
      return null;
    }

    var orderedZones;
    if (opts.preferredSide === 'left' || opts.preferredSide === 'right') {
      orderedZones = zones.slice().sort(function (a, b) {
        if (a.side === opts.preferredSide && b.side !== opts.preferredSide) return -1;
        if (b.side === opts.preferredSide && a.side !== opts.preferredSide) return 1;
        return 0;
      });
    } else if (zones.length > 1 && rand() >= 0.5) {
      orderedZones = [zones[1], zones[0]];
    } else {
      orderedZones = zones;
    }

    var avoid = Array.isArray(opts.avoidRects) ? opts.avoidRects.filter(Boolean) : [];
    var prevRect = opts.lastRect || null;

    function isCollisionFree(candidate) {
      if (rectsOverlap(candidate, center, WING_CENTER_GUTTER_PX)) {
        return false;
      }
      for (var i = 0; i < avoid.length; i += 1) {
        if (rectsOverlap(candidate, avoid[i], WING_ITEM_GAP_PX)) {
          return false;
        }
      }
      return true;
    }

    function scoreCandidate(candidate, zone) {
      var zoneHeight = Math.max(1, (zone.bottom - zone.top) - itemHeight);
      var yNorm = (candidate.top - zone.top) / zoneHeight;
      var midComfort = 1 - Math.abs(yNorm - 0.5);
      var moveBonus = 0;
      if (prevRect && !rectsOverlap(candidate, prevRect, -Math.round(itemHeight * 0.35))) {
        moveBonus = 0.25;
      }
      return midComfort + moveBonus + (rand() * 0.35);
    }

    for (var zi = 0; zi < orderedZones.length; zi += 1) {
      var zone = orderedZones[zi];
      var availX = Math.max(0, (zone.right - zone.left) - itemWidth);
      var availY = Math.max(0, (zone.bottom - zone.top) - itemHeight);
      var best = null;
      var bestScore = -Infinity;

      // Sample 24 random positions first for organic placement, then fall back to a 4x4 grid.
      for (var s = 0; s < 24; s += 1) {
        var cx = Math.round(zone.left + rand() * availX);
        var cy = Math.round(zone.top + rand() * availY);
        var cand = { left: cx, top: cy, width: itemWidth, height: itemHeight };
        if (!isCollisionFree(cand)) {
          continue;
        }
        var sc = scoreCandidate(cand, zone);
        if (sc > bestScore) {
          bestScore = sc;
          best = cand;
        }
      }

      if (!best) {
        for (var gx = 0; gx <= 3 && !best; gx += 1) {
          for (var gy = 0; gy <= 3 && !best; gy += 1) {
            var gCand = {
              left: Math.round(zone.left + (availX * gx) / 3),
              top: Math.round(zone.top + (availY * gy) / 3),
              width: itemWidth,
              height: itemHeight
            };
            if (isCollisionFree(gCand)) {
              best = gCand;
            }
          }
        }
      }

      if (best) {
        return {
          side: zone.side,
          left: best.left,
          top: best.top,
          width: itemWidth,
          height: itemHeight
        };
      }
    }

    return null;
  }

  /**
   * Attaches Showcase Ambient Wings methods onto `UIManager.prototype`.
   */
  function attach(UIManager, helpers) {
    var h = helpers || {};
    var byId = h.byId;
    var applyTextDirectionAndFont = h.applyTextDirectionAndFont;
    var preloadImageCandidate = h.preloadImageCandidate;
    var getProgressSection = h.getProgressSection;

    /**
     * Shared entry/exit transition controller honoring display transitions when supported,
     * falling back to [data-closing] + WAAPI/timer cleanup before hiding & clearing content.
     */
    UIManager.prototype._setDiscreteVisibility = function (seqKey, timerKey, elNode, show, options) {
      if (!elNode) {
        return;
      }
      var opts = options || {};
      var hasClassList = Boolean(elNode.classList && typeof elNode.classList.add === 'function');
      var hasIsVisible = Boolean(hasClassList && typeof elNode.classList.contains === 'function' && elNode.classList.contains('is-visible'));
      var isClosing = typeof elNode.hasAttribute === 'function' && elNode.hasAttribute('data-closing');

      if (show) {
        this[seqKey] = (this[seqKey] || 0) + 1;
        if (this[timerKey]) {
          clearTimeout(this[timerKey]);
          this[timerKey] = null;
        }
        if (typeof elNode.removeAttribute === 'function') {
          elNode.removeAttribute('data-closing');
        }
        elNode.hidden = false;
        if (hasClassList) {
          elNode.classList.add('is-visible');
        }
        return;
      }

      var onHidden = typeof opts.onHidden === 'function' ? opts.onHidden : null;
      var hasContent = typeof opts.hasContentFn === 'function' ? opts.hasContentFn(elNode) : Boolean(elNode.textContent);

      if (opts.immediate) {
        this[seqKey] = (this[seqKey] || 0) + 1;
        if (this[timerKey]) {
          clearTimeout(this[timerKey]);
          this[timerKey] = null;
        }
        if (hasClassList && typeof elNode.classList.remove === 'function') {
          elNode.classList.remove('is-visible');
        }
        if (typeof elNode.removeAttribute === 'function') {
          elNode.removeAttribute('data-closing');
        }
        elNode.hidden = true;
        if (onHidden) {
          onHidden(elNode);
        }
        return;
      }

      if (!hasIsVisible && !isClosing && !hasContent) {
        elNode.hidden = true;
        return;
      }
      if ((isClosing || elNode.hidden) && !hasIsVisible) {
        return;
      }

      this[seqKey] = (this[seqKey] || 0) + 1;
      var seq = this[seqKey];
      if (this[timerKey]) {
        clearTimeout(this[timerKey]);
        this[timerKey] = null;
      }
      if (hasClassList && typeof elNode.classList.remove === 'function') {
        elNode.classList.remove('is-visible');
      }

      var self = this;
      function finalizeHide() {
        if (self[seqKey] !== seq) {
          return;
        }
        self[timerKey] = null;
        if (typeof elNode.removeAttribute === 'function') {
          elNode.removeAttribute('data-closing');
        }
        elNode.hidden = true;
        if (onHidden) {
          onHidden(elNode);
        }
      }

      var canDiscrete = canTransitionDisplay();
      if (canDiscrete) {
        elNode.hidden = true;
      } else if (typeof elNode.setAttribute === 'function') {
        elNode.setAttribute('data-closing', '');
      }

      if (typeof elNode.getAnimations === 'function') {
        var animations = elNode.getAnimations();
        if (animations && animations.length > 0) {
          var maxWaitMs = typeof opts.fallbackWaitMs === 'number' ? opts.fallbackWaitMs : 1500;
          Promise.race([
            Promise.allSettled(animations.map(function (a) { return a.finished; })),
            new Promise(function (resolve) {
              self[timerKey] = setTimeout(resolve, maxWaitMs);
            })
          ]).then(function () {
            if (self[timerKey]) {
              clearTimeout(self[timerKey]);
              self[timerKey] = null;
            }
            finalizeHide();
          });
          return;
        }
      }

      var isBrowserWithRaf = typeof root.getComputedStyle === 'function' && typeof root.requestAnimationFrame === 'function';
      if (!canDiscrete && isBrowserWithRaf) {
        this[timerKey] = setTimeout(finalizeHide, opts.fallbackMs || 700);
        return;
      }

      finalizeHide();
    };

    UIManager.prototype._measureShowcaseBounds = function () {
      var layer = byId('pixel-orbit-layer') || byId('showcase-wings-layer') || byId('workspace');
      var containerRect = null;
      if (layer && typeof layer.getBoundingClientRect === 'function') {
        var lr = layer.getBoundingClientRect();
        if (lr && lr.width > 0 && lr.height > 0) {
          containerRect = { left: lr.left, top: lr.top, width: lr.width, height: lr.height };
        }
      }
      if (!containerRect) {
        var vw = typeof root.innerWidth === 'number' && root.innerWidth > 0 ? root.innerWidth : 1536;
        var vh = typeof root.innerHeight === 'number' && root.innerHeight > 0 ? root.innerHeight : 864;
        containerRect = { left: 0, top: 0, width: vw, height: vh };
      }

      function toLocalRect(node) {
        if (!node || node.hidden || typeof node.getBoundingClientRect !== 'function') {
          return null;
        }
        var r = node.getBoundingClientRect();
        if (!r || (r.width <= 0 && r.height <= 0)) {
          return null;
        }
        var left = r.left - containerRect.left;
        var top = r.top - containerRect.top;
        return {
          left: left,
          top: top,
          right: left + r.width,
          bottom: top + r.height,
          width: r.width,
          height: r.height
        };
      }

      var artStage = (typeof document !== 'undefined' && document.querySelector)
        ? document.querySelector('#now-playing-panel .showcase-artwork-stage')
        : null;
      var artFrame = (typeof document !== 'undefined' && document.querySelector)
        ? document.querySelector('#now-playing-panel .artwork-frame')
        : null;
      var trackMetaEl = (typeof document !== 'undefined' && document.querySelector)
        ? document.querySelector('#now-playing-panel .track-meta')
        : null;
      var progressEl = getProgressSection();
      var controlsEl = (typeof document !== 'undefined' && document.querySelector)
        ? document.querySelector('#now-playing-panel .controls-strip')
        : null;

      var centerParts = [
        toLocalRect(artStage),
        toLocalRect(trackMetaEl),
        toLocalRect(progressEl),
        toLocalRect(controlsEl)
      ].filter(Boolean);

      var centerRect = null;
      if (centerParts.length > 0) {
        var minL = Infinity;
        var minT = Infinity;
        var maxR = -Infinity;
        var maxB = -Infinity;
        for (var i = 0; i < centerParts.length; i += 1) {
          var part = centerParts[i];
          if (part.left < minL) minL = part.left;
          if (part.top < minT) minT = part.top;
          if (part.right > maxR) maxR = part.right;
          if (part.bottom > maxB) maxB = part.bottom;
        }
        centerRect = {
          left: minL,
          top: minT,
          right: maxR,
          bottom: maxB,
          width: maxR - minL,
          height: maxB - minT
        };
      } else {
        var panelRect = toLocalRect(byId('now-playing-panel'));
        if (panelRect) {
          centerRect = panelRect;
        } else {
          var fallbackW = Math.min(620, Math.round(containerRect.width * 0.44));
          var fallbackL = Math.round((containerRect.width - fallbackW) / 2);
          centerRect = {
            left: fallbackL,
            top: 90,
            right: fallbackL + fallbackW,
            bottom: containerRect.height - 24,
            width: fallbackW,
            height: Math.max(200, containerRect.height - 114)
          };
        }
      }

      var artRect = toLocalRect(artFrame);
      var headerLeft = (typeof document !== 'undefined' && document.querySelector)
        ? document.querySelector('#top-bar .header-left')
        : null;
      var headerRight = (typeof document !== 'undefined' && document.querySelector)
        ? document.querySelector('#top-bar .header-right')
        : null;
      var hdrParts = [toLocalRect(headerLeft), toLocalRect(headerRight), toLocalRect(byId('top-bar'))].filter(Boolean);
      var topBarBottom = 64;
      for (var hIdx = 0; hIdx < hdrParts.length; hIdx += 1) {
        if (hdrParts[hIdx].bottom > topBarBottom) {
          topBarBottom = hdrParts[hIdx].bottom;
        }
      }

      return {
        containerRect: { left: 0, top: 0, width: containerRect.width, height: containerRect.height },
        centerRect: centerRect,
        artRect: artRect || {
          left: centerRect.left,
          top: centerRect.top,
          width: Math.min(480, centerRect.width),
          height: Math.min(480, centerRect.width)
        },
        topBarBottom: topBarBottom
      };
    };

    UIManager.prototype._getActiveWingSlotRect = function (nodeId, stateField) {
      var el = byId(nodeId);
      if (!el || el.hidden) {
        return null;
      }
      var visible = Boolean(el.classList && el.classList.contains('is-visible'));
      var closing = typeof el.hasAttribute === 'function' && el.hasAttribute('data-closing');
      if (!visible && !closing) {
        return null;
      }
      return this[stateField] || null;
    };

    UIManager.prototype._getMaxWingDimensions = function (bounds) {
      var leftW = (bounds.centerRect.left - WING_CENTER_GUTTER_PX) - WING_OUTER_MARGIN_PX;
      var rightW = (bounds.containerRect.width - WING_OUTER_MARGIN_PX) - (bounds.centerRect.right + WING_CENTER_GUTTER_PX);
      var maxW = Math.max(leftW, rightW);
      var maxH = (bounds.containerRect.height - WING_BOTTOM_MARGIN_PX) - Math.max(WING_OUTER_MARGIN_PX, bounds.topBarBottom + WING_TOP_GUTTER_PX);
      return { width: maxW, height: maxH };
    };

    UIManager.prototype.showShowcaseWingPhoto = function (item, options) {
      var opts = options || {};
      var box = byId('showcase-wing-photo');
      var img = byId('showcase-wing-photo-img');
      var wingsLayer = byId('showcase-wings-layer');
      var safeUrl = item && typeof item.url === 'string' ? item.url.trim() : '';
      if (!box || !img || !safeUrl) {
        return Promise.resolve({
          applied: false,
          reason: !safeUrl ? 'empty_url' : 'missing_wing_dom',
          side: '',
          url: safeUrl
        });
      }
      if (wingsLayer) {
        wingsLayer.hidden = false;
      }

      var seq = (this._wingPhotoLoadSeq || 0) + 1;
      this._wingPhotoLoadSeq = seq;
      var self = this;

      return preloadImageCandidate(safeUrl, 240, 180, opts.preloadFn).then(function (res) {
        if (self._wingPhotoLoadSeq !== seq) {
          return { applied: false, reason: 'superseded', side: '', url: safeUrl };
        }
        if (!res || !res.ok) {
          return {
            applied: false,
            reason: (res && res.reason) || 'preload_failed',
            width: (res && res.width) || 0,
            height: (res && res.height) || 0,
            side: '',
            url: safeUrl
          };
        }
        var bounds = self._measureShowcaseBounds();
        var wingDims = self._getMaxWingDimensions(bounds);
        var fitted = fitShowcaseWingPhotoSize(
          res.width,
          res.height,
          wingDims.width,
          wingDims.height,
          bounds.artRect.width,
          bounds.artRect.height
        );
        if (!fitted) {
          return {
            applied: false,
            reason: 'wing_space_too_small_for_image',
            naturalWidth: res.width,
            naturalHeight: res.height,
            wingDims: wingDims,
            artRect: bounds.artRect,
            side: '',
            url: safeUrl
          };
        }
        var whisperAvoid = self._getActiveWingSlotRect('showcase-wing-whisper', '_activeWingWhisperRect');
        var placement = computeShowcaseWingPlacement({
          containerRect: bounds.containerRect,
          centerRect: bounds.centerRect,
          topBarBottom: bounds.topBarBottom,
          itemWidth: fitted.width,
          itemHeight: fitted.height,
          preferredSide: opts.preferredSide || '',
          avoidRects: whisperAvoid ? [whisperAvoid] : [],
          lastRect: self._lastWingPhotoRect || null,
          randomFn: opts.randomFn
        });
        if (!placement) {
          return {
            applied: false,
            reason: 'no_non_overlapping_slot',
            fitted: fitted,
            wingDims: wingDims,
            centerRect: bounds.centerRect,
            containerRect: bounds.containerRect,
            topBarBottom: bounds.topBarBottom,
            side: '',
            url: safeUrl
          };
        }

        if (box.style) {
          box.style.left = placement.left + 'px';
          box.style.top = placement.top + 'px';
          box.style.width = placement.width + 'px';
          box.style.height = placement.height + 'px';
        }
        if (typeof box.setAttribute === 'function') {
          box.setAttribute('data-wing-side', placement.side);
        }
        if (img.src !== safeUrl) {
          img.src = safeUrl;
        }
        self._activeWingPhotoRect = placement;
        self._lastWingPhotoRect = placement;

        self._setDiscreteVisibility('_wingPhotoAnimSeq', '_wingPhotoHideTimer', box, true, {
          hasContentFn: function () { return Boolean(img.src); }
        });

        return {
          applied: true,
          side: placement.side,
          rect: placement,
          naturalWidth: res.width,
          naturalHeight: res.height,
          wingDims: wingDims,
          url: safeUrl
        };
      });
    };

    UIManager.prototype.hideShowcaseWingPhoto = function (options) {
      var box = byId('showcase-wing-photo');
      var img = byId('showcase-wing-photo-img');
      this._wingPhotoLoadSeq = (this._wingPhotoLoadSeq || 0) + 1;
      if (!box) {
        return;
      }
      var self = this;
      this._setDiscreteVisibility('_wingPhotoAnimSeq', '_wingPhotoHideTimer', box, false, {
        immediate: Boolean(options && options.immediate),
        fallbackWaitMs: 2200,
        fallbackMs: 1450,
        hasContentFn: function () { return Boolean(img && img.src); },
        onHidden: function () {
          self._activeWingPhotoRect = null;
          if (img) {
            img.src = '';
          }
        }
      });
    };

    UIManager.prototype.showShowcaseWingWhisper = function (text, options) {
      var opts = options || {};
      var node = byId('showcase-wing-whisper');
      var wingsLayer = byId('showcase-wings-layer');
      var clean = typeof text === 'string' ? text.trim() : '';
      if (!node || !clean) {
        return { applied: false, side: '', rect: null };
      }
      if (wingsLayer) {
        wingsLayer.hidden = false;
      }

      var bounds = this._measureShowcaseBounds();
      var wingDims = this._getMaxWingDimensions(bounds);
      if (wingDims.width < WING_MIN_WIDTH_PX || wingDims.height < WING_MIN_HEIGHT_PX) {
        return { applied: false, reason: 'wing_space_too_small_for_whisper', wingDims: wingDims, side: '', rect: null };
      }

      var measureMaxW = Math.round(Math.min(Math.max(240, wingDims.width * 0.9), 380));
      if (node.style) {
        node.style.left = '0px';
        node.style.top = '0px';
        node.style.width = 'auto';
        node.style.height = 'auto';
        node.style.maxWidth = measureMaxW + 'px';
        node.style.visibility = 'hidden';
      }
      node.textContent = clean;
      applyTextDirectionAndFont(node, clean);
      if (typeof node.removeAttribute === 'function') {
        node.removeAttribute('data-closing');
      }
      node.hidden = false;

      var measuredW = typeof node.offsetWidth === 'number' && node.offsetWidth > 0
        ? Math.min(measureMaxW, Math.ceil(node.offsetWidth) + 2)
        : Math.min(measureMaxW, Math.max(210, Math.round(clean.length * 9.5) + 44));
      var measuredH = typeof node.offsetHeight === 'number' && node.offsetHeight > 0
        ? Math.ceil(node.offsetHeight)
        : Math.max(64, Math.ceil(clean.length / 26) * 29 + 28);

      if (node.style) {
        node.style.visibility = '';
      }

      var photoAvoid = this._getActiveWingSlotRect('showcase-wing-photo', '_activeWingPhotoRect');
      var placement = computeShowcaseWingPlacement({
        containerRect: bounds.containerRect,
        centerRect: bounds.centerRect,
        topBarBottom: bounds.topBarBottom,
        itemWidth: measuredW,
        itemHeight: measuredH,
        preferredSide: opts.preferredSide || '',
        avoidRects: photoAvoid ? [photoAvoid] : [],
        lastRect: this._lastWingWhisperRect || null,
        randomFn: opts.randomFn
      });

      if (!placement) {
        node.hidden = true;
        node.textContent = '';
        return {
          applied: false,
          reason: 'no_non_overlapping_slot',
          wingDims: wingDims,
          measured: { width: measuredW, height: measuredH },
          side: '',
          rect: null
        };
      }

      if (node.style) {
        node.style.left = placement.left + 'px';
        node.style.top = placement.top + 'px';
        node.style.width = placement.width + 'px';
        node.style.height = 'auto';
      }
      if (typeof node.setAttribute === 'function') {
        node.setAttribute('data-wing-side', placement.side);
      }
      this._activeWingWhisperRect = placement;
      this._lastWingWhisperRect = placement;

      this._setDiscreteVisibility('_wingWhisperAnimSeq', '_wingWhisperHideTimer', node, true);
      return { applied: true, side: placement.side, rect: placement };
    };

    UIManager.prototype.hideShowcaseWingWhisper = function (options) {
      var node = byId('showcase-wing-whisper');
      if (!node) {
        return;
      }
      var self = this;
      this._setDiscreteVisibility('_wingWhisperAnimSeq', '_wingWhisperHideTimer', node, false, {
        immediate: Boolean(options && options.immediate),
        fallbackWaitMs: 1800,
        fallbackMs: 1000,
        onHidden: function (el) {
          self._activeWingWhisperRect = null;
          el.textContent = '';
        }
      });
    };

    UIManager.prototype.clearShowcaseWings = function (options) {
      this.hideShowcaseWingPhoto(options);
      this.hideShowcaseWingWhisper(options);
    };

    UIManager.prototype.evictOverlappingShowcaseWings = function () {
      if (!this._activeWingPhotoRect && !this._activeWingWhisperRect) {
        return;
      }
      var bounds = this._measureShowcaseBounds();
      if (this._activeWingPhotoRect && rectsOverlap(this._activeWingPhotoRect, bounds.centerRect, WING_CENTER_GUTTER_PX)) {
        this.hideShowcaseWingPhoto();
      }
      if (this._activeWingWhisperRect && rectsOverlap(this._activeWingWhisperRect, bounds.centerRect, WING_CENTER_GUTTER_PX)) {
        this.hideShowcaseWingWhisper();
      }
    };

    UIManager.prototype.rectsOverlap = rectsOverlap;
    UIManager.prototype.fitShowcaseWingPhotoSize = fitShowcaseWingPhotoSize;
    UIManager.prototype.computeShowcaseWingPlacement = computeShowcaseWingPlacement;
  }

  var UIWings = {
    rectsOverlap: rectsOverlap,
    fitShowcaseWingPhotoSize: fitShowcaseWingPhotoSize,
    computeShowcaseWingPlacement: computeShowcaseWingPlacement,
    attach: attach
  };

  root.BluOSTV.UIWings = UIWings;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = UIWings;
  }
})(typeof window !== 'undefined' ? window : globalThis);
