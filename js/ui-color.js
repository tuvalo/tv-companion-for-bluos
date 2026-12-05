/**
 * @fileoverview Album-art adaptive color sampling and OLED-safe accent palette generation.
 *
 * Responsibilities:
 * - Downsamples album cover art into a 24x24 canvas and bins chromatic pixels
 *   into hue buckets weighted by RGB chroma.
 * - Supports both `'vibrant'` (24-bin vibrancy-first peak detection with
 *   WCAG relative-luminance contrast floors and tint-aware monochrome) and
 *   `'legacy'` (12-bin muted pastel clamping + 215 deg monochrome fallback).
 * - Guards against false chromatic spikes on near-white/monochrome JPEG rounding
 *   (requiring both RGB chroma >= 0.08 and HSV saturation >= 0.12) so accents
 *   stay legible on pure `#000000` OLED panels.
 * - Writes CSS custom properties (`--accent-rgb`, `--accent-primary`, `--accent-text`,
 *   `--progress-accent-start/end`, `--progress-dot-color`) on `:root`.
 *
 * Dependencies: `UIManager` (attached via `BluOSTV.UIColor.attach`).
 * Exports: `window.BluOSTV.UIColor` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  function clampUnit(n, minVal, maxVal) {
    return Math.max(minVal, Math.min(maxVal, n));
  }

  function rgbToHsl(r, g, b) {
    var rn = r / 255;
    var gn = g / 255;
    var bn = b / 255;
    var max = Math.max(rn, gn, bn);
    var min = Math.min(rn, gn, bn);
    var l = (max + min) / 2;
    var h = 0;
    var s = 0;
    if (max !== min) {
      var d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === rn) {
        h = (gn - bn) / d + (gn < bn ? 6 : 0);
      } else if (max === gn) {
        h = (bn - rn) / d + 2;
      } else {
        h = (rn - gn) / d + 4;
      }
      h *= 60;
    }
    return [h, s, l];
  }

  function hslToRgbChannels(hDeg, s, l) {
    var h = (((hDeg % 360) + 360) % 360) / 360;
    var r;
    var g;
    var b;
    if (s === 0) {
      r = g = b = l;
    } else {
      var hue2rgb = function (p, q, t) {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
      };
      var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      var p = 2 * l - q;
      r = hue2rgb(p, q, h + 1 / 3);
      g = hue2rgb(p, q, h);
      b = hue2rgb(p, q, h - 1 / 3);
    }
    return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
  }

  function hslToRgbString(hDeg, s, l) {
    var ch = hslToRgbChannels(hDeg, s, l);
    return 'rgb(' + ch[0] + ', ' + ch[1] + ', ' + ch[2] + ')';
  }

  function parseRgbChannelsFromColor(colorStr) {
    var m = String(colorStr || '').match(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/i);
    return m ? (m[1] + ', ' + m[2] + ', ' + m[3]) : '';
  }

  function resolvePaletteMode(options) {
    var mode = options && (options.mode || options.adaptiveAccentMode);
    return mode === 'legacy' ? 'legacy' : 'vibrant';
  }

  function relativeLuminance(ch) {
    var lin = function (v) {
      var n = v / 255;
      return n <= 0.03928 ? (n / 12.92) : Math.pow((n + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(ch[0]) + 0.7152 * lin(ch[1]) + 0.0722 * lin(ch[2]);
  }

  function adjustChannelsForMinLuminance(hDeg, s, l, minLum) {
    var curL = l;
    for (var i = 0; i < 18; i += 1) {
      var ch = hslToRgbChannels(hDeg, s, curL);
      if (relativeLuminance(ch) >= minLum) {
        return ch;
      }
      curL = Math.min(0.88, curL + 0.03);
    }
    return hslToRgbChannels(hDeg, s, curL);
  }

  function buildMonochromeResult(monoHue, monoSat, avgL, modeLabel, chromaticCount, neutralCount, paletteMode) {
    var dotCh = hslToRgbChannels(monoHue, monoSat + 0.01, Math.max(0.56, avgL + 0.05));
    var endL = paletteMode === 'legacy' ? Math.min(0.64, avgL + 0.06) : Math.min(0.68, avgL + 0.08);
    return {
      palette: {
        startColor: hslToRgbString(monoHue, monoSat, avgL),
        endColor: hslToRgbString(monoHue, monoSat + 0.02, endL),
        dotColor: 'rgb(' + dotCh[0] + ', ' + dotCh[1] + ', ' + dotCh[2] + ')',
        accentRgb: dotCh[0] + ', ' + dotCh[1] + ', ' + dotCh[2],
        accentTextColor: hslToRgbString(monoHue, monoSat + 0.01, clampUnit(Math.max(avgL + 0.14, 0.68), 0.66, 0.78)),
        accentControlTextColor: hslToRgbString(monoHue, monoSat + 0.02, 0.86)
      },
      mode: modeLabel,
      paletteMode: paletteMode,
      reason: 'ok',
      chromaticCount: chromaticCount,
      neutralCount: neutralCount
    };
  }

  function pickSecondaryHsl(ranked, primaryWeight, h1, minWeightRatio, minHueDiff, breakOnBelowWeight) {
    for (var m = 1; m < ranked.length; m += 1) {
      if (ranked[m].weight < primaryWeight * minWeightRatio) {
        if (breakOnBelowWeight) {
          break;
        }
        continue;
      }
      var candHsl = rgbToHsl(
        ranked[m].rSum / ranked[m].weight,
        ranked[m].gSum / ranked[m].weight,
        ranked[m].bSum / ranked[m].weight
      );
      var diff = Math.abs(candHsl[0] - h1);
      if (diff > 180) {
        diff = 360 - diff;
      }
      if (diff >= minHueDiff) {
        return candHsl;
      }
    }
    return null;
  }

  /**
   * Extracts an OLED-balanced two-stop palette + playhead dot tint from raw RGBA pixels,
   * returning both the palette and classification diagnostics for DebugLogger.
   */
  function extractAdaptivePaletteDetailed(rgbaData, options) {
    var paletteMode = resolvePaletteMode(options);
    var isLegacy = paletteMode === 'legacy';
    if (!rgbaData || rgbaData.length < 4) {
      return { palette: null, mode: 'none', paletteMode: paletteMode, reason: 'no_usable_pixels', chromaticCount: 0, neutralCount: 0 };
    }

    var binCount = isLegacy ? 12 : 24;
    var binStepDeg = 360 / binCount;
    var minLumThreshold = isLegacy ? 0.07 : 0.05;
    var monoRatioThreshold = isLegacy ? 0.06 : 0.05;

    var bins = [];
    for (var b = 0; b < binCount; b += 1) {
      bins.push({ idx: b, weight: 0, rSum: 0, gSum: 0, bSum: 0, peakScore: 0 });
    }
    var neutralCount = 0;
    var neutralLSum = 0;
    var warmNeutralWeight = 0;
    var coolNeutralWeight = 0;
    var chromaticCount = 0;

    for (var i = 0; i <= rgbaData.length - 4; i += 4) {
      var a = rgbaData[i + 3];
      if (a < 128) {
        continue;
      }
      var r = rgbaData[i];
      var g = rgbaData[i + 1];
      var bl = rgbaData[i + 2];
      var maxCh = Math.max(r, g, bl);
      var minCh = Math.min(r, g, bl);
      // Use true RGB chroma and HSV saturation so near-white JPEG rounding (e.g. 254,255,253) never spikes to 100% HSL saturation
      var chroma = (maxCh - minCh) / 255;
      var hsvSat = maxCh > 0 ? (maxCh - minCh) / maxCh : 0;
      var lum = (0.2126 * r + 0.7152 * g + 0.0722 * bl) / 255;
      if (lum < minLumThreshold || lum > 0.94 || (lum > 0.88 && chroma < 0.18)) {
        continue;
      }
      var hsl = rgbToHsl(r, g, bl);
      if (chroma < 0.08 || hsvSat < 0.12) {
        neutralCount += 1;
        neutralLSum += hsl[2];
        // Track subtle warm vs cool neutral tint above JPEG +/-2 rounding noise
        if (!isLegacy && chroma >= 0.035) {
          if (hsl[0] >= 15 && hsl[0] <= 75) {
            warmNeutralWeight += chroma;
          } else if (hsl[0] >= 180 && hsl[0] <= 260) {
            coolNeutralWeight += chroma;
          }
        }
        continue;
      }
      chromaticCount += 1;
      var binIdx = Math.floor((((hsl[0] % 360) + 360) % 360) / binStepDeg) % binCount;
      var w = isLegacy
        ? (0.25 + chroma * 0.75)
        : (Math.pow(chroma, 1.65) * (0.3 + 0.7 * hsvSat));
      bins[binIdx].weight += w;
      bins[binIdx].rSum += r * w;
      bins[binIdx].gSum += g * w;
      bins[binIdx].bSum += bl * w;
    }

    var ranked = [];
    for (var k = 0; k < bins.length; k += 1) {
      if (bins[k].weight > 0) {
        if (isLegacy) {
          bins[k].peakScore = bins[k].weight;
        } else {
          var prevW = bins[(k - 1 + binCount) % binCount].weight;
          var nextW = bins[(k + 1) % binCount].weight;
          bins[k].peakScore = bins[k].weight + 0.35 * (prevW + nextW);
        }
        ranked.push(bins[k]);
      }
    }
    ranked.sort(function (x, y) {
      return y.peakScore - x.peakScore;
    });

    var totalUsable = chromaticCount + neutralCount;
    if (ranked.length === 0 || (neutralCount > 0 && totalUsable > 0 && (chromaticCount / totalUsable) < monoRatioThreshold)) {
      if (neutralCount > 0) {
        var avgL = clampUnit(neutralLSum / neutralCount, isLegacy ? 0.48 : 0.44, isLegacy ? 0.6 : 0.64);
        var isWarmMono = !isLegacy && warmNeutralWeight > coolNeutralWeight * 1.3 && warmNeutralWeight > 0.15;
        return buildMonochromeResult(
          isWarmMono ? 34 : 215,
          isWarmMono ? 0.1 : 0.06,
          avgL,
          isWarmMono ? 'warm-monochrome' : 'monochrome',
          chromaticCount,
          neutralCount,
          paletteMode
        );
      }
      return {
        palette: null,
        mode: 'none',
        paletteMode: paletteMode,
        reason: 'no_usable_pixels',
        chromaticCount: chromaticCount,
        neutralCount: neutralCount
      };
    }

    var primaryBin = ranked[0];
    var primaryHsl = rgbToHsl(
      primaryBin.rSum / primaryBin.weight,
      primaryBin.gSum / primaryBin.weight,
      primaryBin.bSum / primaryBin.weight
    );
    var h1 = primaryHsl[0];

    if (isLegacy) {
      var legS1 = clampUnit(primaryHsl[1], 0.28, 0.72);
      var legL1 = clampUnit(primaryHsl[2], 0.48, 0.6);
      var legSecondary = pickSecondaryHsl(ranked, primaryBin.weight, h1, 0.18, 45, true);
      var legH2 = legSecondary ? legSecondary[0] : (h1 + 28) % 360;
      var legS2 = legSecondary ? clampUnit(legSecondary[1], 0.28, 0.74) : clampUnit(legS1 * 0.92, 0.24, 0.7);
      var legL2 = legSecondary ? clampUnit(legSecondary[2], 0.5, 0.62) : clampUnit(legL1 + 0.06, 0.5, 0.64);
      var legDotCh = hslToRgbChannels(h1, clampUnit(legS1, 0.3, 0.72), clampUnit(legL1 + 0.06, 0.54, 0.64));
      return {
        palette: {
          startColor: hslToRgbString(h1, legS1, legL1),
          endColor: hslToRgbString(legH2, legS2, legL2),
          dotColor: 'rgb(' + legDotCh[0] + ', ' + legDotCh[1] + ', ' + legDotCh[2] + ')',
          accentRgb: legDotCh[0] + ', ' + legDotCh[1] + ', ' + legDotCh[2],
          accentTextColor: hslToRgbString(h1, clampUnit(legS1 * 1.05, 0.38, 0.82), clampUnit(Math.max(legL1 + 0.14, 0.66), 0.65, 0.78)),
          accentControlTextColor: hslToRgbString(h1, clampUnit(legS1 * 0.85, 0.35, 0.85), 0.88)
        },
        mode: 'chromatic',
        paletteMode: paletteMode,
        reason: 'ok',
        chromaticCount: chromaticCount,
        neutralCount: neutralCount
      };
    }

    var s1 = clampUnit(Math.max(primaryHsl[1] * 1.45, 0.56), 0.56, 0.92);
    var l1 = clampUnit(primaryHsl[2], 0.42, 0.58);
    var secondaryHsl = pickSecondaryHsl(ranked, primaryBin.weight, h1, 0.2, 40, false);

    var h2 = secondaryHsl ? secondaryHsl[0] : (h1 + 24) % 360;
    var s2 = secondaryHsl ? clampUnit(Math.max(secondaryHsl[1] * 1.35, 0.54), 0.54, 0.92) : clampUnit(s1 * 0.92, 0.5, 0.88);
    var l2 = secondaryHsl ? clampUnit(secondaryHsl[2], 0.44, 0.62) : clampUnit(l1 + 0.12, 0.5, 0.68);

    var dotCh = adjustChannelsForMinLuminance(h1, clampUnit(s1, 0.56, 0.92), clampUnit(l1 + 0.05, 0.46, 0.64), 0.18);
    var textCh = adjustChannelsForMinLuminance(h1, clampUnit(s1 * 0.95, 0.52, 0.92), clampUnit(Math.max(l1 + 0.14, 0.6), 0.58, 0.78), 0.34);

    return {
      palette: {
        startColor: hslToRgbString(h1, s1, l1),
        endColor: hslToRgbString(h2, s2, l2),
        dotColor: 'rgb(' + dotCh[0] + ', ' + dotCh[1] + ', ' + dotCh[2] + ')',
        accentRgb: dotCh[0] + ', ' + dotCh[1] + ', ' + dotCh[2],
        accentTextColor: 'rgb(' + textCh[0] + ', ' + textCh[1] + ', ' + textCh[2] + ')',
        accentControlTextColor: hslToRgbString(h1, clampUnit(s1 * 0.82, 0.35, 0.85), 0.88)
      },
      mode: 'chromatic',
      paletteMode: paletteMode,
      reason: 'ok',
      chromaticCount: chromaticCount,
      neutralCount: neutralCount
    };
  }

  function extractAdaptivePaletteFromPixels(rgbaData, options) {
    return extractAdaptivePaletteDetailed(rgbaData, options).palette;
  }

  /**
   * Attaches adaptive-color prototype methods onto `UIManager`.
   */
  function attach(UIManager, helpers) {
    var h = helpers || {};
    var getProgressSection = h.getProgressSection;
    var isSafeImageUrl = h.isSafeImageUrl;

    UIManager.prototype.setAdaptiveAccentPalette = function (palette) {
      var rootEl = (typeof document !== 'undefined' && document.documentElement && document.documentElement.style)
        ? document.documentElement
        : null;
      var progressSec = getProgressSection();
      var targetEl = rootEl || (progressSec && progressSec.style ? progressSec : null);
      if (!targetEl || !targetEl.style) {
        return;
      }

      var tokenNames = [
        '--accent-rgb',
        '--accent-primary',
        '--accent-text',
        '--accent-control-text',
        '--progress-accent-start',
        '--progress-accent-end',
        '--progress-dot-color'
      ];

      if (palette && palette.startColor && palette.endColor) {
        var dotColor = palette.dotColor || palette.startColor;
        var accentRgb = palette.accentRgb || parseRgbChannelsFromColor(dotColor) || parseRgbChannelsFromColor(palette.startColor);
        var accentText = palette.accentTextColor || dotColor;
        var controlText = palette.accentControlTextColor || accentText;
        if (accentRgb) {
          targetEl.style.setProperty('--accent-rgb', accentRgb);
        } else {
          targetEl.style.removeProperty('--accent-rgb');
        }
        targetEl.style.setProperty('--accent-primary', dotColor);
        targetEl.style.setProperty('--accent-text', accentText);
        targetEl.style.setProperty('--accent-control-text', controlText);
        targetEl.style.setProperty('--progress-accent-start', palette.startColor);
        targetEl.style.setProperty('--progress-accent-end', palette.endColor);
        targetEl.style.setProperty('--progress-dot-color', dotColor);
      } else {
        for (var i = 0; i < tokenNames.length; i += 1) {
          targetEl.style.removeProperty(tokenNames[i]);
        }
      }
    };

    UIManager.prototype.extractAdaptivePaletteDetailed = extractAdaptivePaletteDetailed;
    UIManager.prototype.extractAdaptivePaletteFromPixels = extractAdaptivePaletteFromPixels;

    UIManager.prototype.sampleImageAdaptivePaletteDetailed = function (url, options) {
      var safeUrl = isSafeImageUrl(url) ? url.trim() : '';
      var paletteMode = resolvePaletteMode(options);
      if (!safeUrl || typeof Image === 'undefined' || typeof document === 'undefined') {
        return Promise.resolve({
          palette: null,
          mode: 'none',
          paletteMode: paletteMode,
          reason: safeUrl ? 'no_dom' : 'empty_url',
          chromaticCount: 0,
          neutralCount: 0
        });
      }
      return new Promise(function (resolve) {
        var settled = false;
        var img = new Image();
        var timer = setTimeout(function () {
          if (!settled) {
            settled = true;
            resolve({ palette: null, mode: 'none', paletteMode: paletteMode, reason: 'timeout', chromaticCount: 0, neutralCount: 0 });
          }
        }, 6000);

        function finish(res) {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(res || { palette: null, mode: 'none', paletteMode: paletteMode, reason: 'unknown', chromaticCount: 0, neutralCount: 0 });
        }

        if (!/^data:/i.test(safeUrl)) {
          img.crossOrigin = 'anonymous';
        }
        img.onload = function () {
          try {
            var canvas = document.createElement('canvas');
            canvas.width = 24;
            canvas.height = 24;
            var ctx = canvas.getContext && canvas.getContext('2d');
            if (!ctx) {
              finish({ palette: null, mode: 'none', paletteMode: paletteMode, reason: 'no_canvas', chromaticCount: 0, neutralCount: 0 });
              return;
            }
            ctx.drawImage(img, 0, 0, 24, 24);
            var data = ctx.getImageData(0, 0, 24, 24).data;
            finish(extractAdaptivePaletteDetailed(data, { mode: paletteMode }));
          } catch (_err) {
            finish({ palette: null, mode: 'none', paletteMode: paletteMode, reason: 'cors_tainted', chromaticCount: 0, neutralCount: 0 });
          }
        };
        img.onerror = function () {
          finish({ palette: null, mode: 'none', paletteMode: paletteMode, reason: 'image_error_or_cors', chromaticCount: 0, neutralCount: 0 });
        };
        img.src = safeUrl;
      });
    };

    UIManager.prototype.sampleImageAdaptivePalette = function (url, options) {
      return this.sampleImageAdaptivePaletteDetailed(url, options).then(function (res) {
        return res && res.palette ? res.palette : null;
      });
    };
  }

  var UIColor = {
    extractAdaptivePaletteDetailed: extractAdaptivePaletteDetailed,
    extractAdaptivePaletteFromPixels: extractAdaptivePaletteFromPixels,
    attach: attach
  };

  root.BluOSTV.UIColor = UIColor;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = UIColor;
  }
})(typeof window !== 'undefined' ? window : globalThis);
