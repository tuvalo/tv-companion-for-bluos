/**
 * @fileoverview First-time onboarding wizard controller and offline ISO/IEC 18004 QR SVG encoder.
 *
 * Responsibilities:
 * - Renders the Option C Hybrid multi-step onboarding `<dialog id="onboarding-dialog">`
 *   (5 steps on LG webOS `.ipk` including LG Dev Mode Renewal; 4 steps on LAN HTTP browsers).
 * - Runs automatic `/24` LAN BluOS discovery on Step 1 with manual IP/port/hostname fallback.
 * - Guides BYOK setup for Google Gemini (free-tier) and ListenBrainz (discovery-first +
 *   auto-enabled optional scrobbling) with live key verification and two-part instructions
 *   (1. Get the key via offline SVG QR/URL, 2. Paste into TV via LG ThinQ + expandable app QR drawer).
 * - Consolidates quick OLED visual personalization (Adaptive Accent Color & Playback/Volume
 *   controls) alongside a clickable Setup Summary checklist on the final step.
 *
 * Dependencies: `UIManager` (attached via `BluOSTV.UIOnboarding.attach`).
 * Exports: `window.BluOSTV.UIOnboarding` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  var GEMINI_KEY_URL = 'https://aistudio.google.com/apikey';
  var LISTENBRAINZ_TOKEN_URL = 'https://listenbrainz.org/settings';
  var THINQ_IOS_URL = 'https://apps.apple.com/app/lg-thinq/id993504342';
  var THINQ_ANDROID_URL = 'https://play.google.com/store/apps/details?id=com.lge.thinq';
  var SMARTTHINGS_IOS_URL = 'https://apps.apple.com/app/smartthings/id1222822904';
  var SMARTTHINGS_ANDROID_URL = 'https://play.google.com/store/apps/details?id=com.samsung.android.oneconnect';
  var GOOGLETV_IOS_URL = 'https://apps.apple.com/app/google-tv/id746894884';
  var GOOGLETV_ANDROID_URL = 'https://play.google.com/store/apps/details?id=com.google.android.videos';

  // ============================================================================
  // 1. Pure ES5 Offline ISO/IEC 18004 Byte-Mode QR Encoder (EC Level M, V1-V6)
  // ============================================================================

  var QR_EC_M_SPECS = [
    null,
    { version: 1, size: 21, totalData: 16, blocks: [{ data: 16, ec: 10 }], align: [], remainder: 0 },
    { version: 2, size: 25, totalData: 28, blocks: [{ data: 28, ec: 16 }], align: [6, 18], remainder: 7 },
    { version: 3, size: 29, totalData: 44, blocks: [{ data: 44, ec: 26 }], align: [6, 22], remainder: 7 },
    { version: 4, size: 33, totalData: 64, blocks: [{ data: 32, ec: 18 }, { data: 32, ec: 18 }], align: [6, 26], remainder: 7 },
    { version: 5, size: 37, totalData: 86, blocks: [{ data: 43, ec: 24 }, { data: 43, ec: 24 }], align: [6, 30], remainder: 7 },
    { version: 6, size: 41, totalData: 108, blocks: [{ data: 27, ec: 16 }, { data: 27, ec: 16 }, { data: 27, ec: 16 }, { data: 27, ec: 16 }], align: [6, 34], remainder: 7 }
  ];

  var GF_EXP = new Array(512);
  var GF_LOG = new Array(256);
  (function initGaloisField() {
    var val = 1;
    var i;
    for (i = 0; i < 255; i += 1) {
      GF_EXP[i] = val;
      GF_LOG[val] = i;
      val = val << 1;
      if (val & 0x100) {
        val ^= 0x11d;
      }
    }
    for (i = 255; i < 512; i += 1) {
      GF_EXP[i] = GF_EXP[i - 255];
    }
    GF_LOG[0] = 0;
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) {
      return 0;
    }
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(ecCount) {
    var poly = [1];
    var i;
    var j;
    for (i = 0; i < ecCount; i += 1) {
      var next = new Array(poly.length + 1);
      for (j = 0; j < next.length; j += 1) {
        next[j] = 0;
      }
      var factor = GF_EXP[i];
      for (j = 0; j < poly.length; j += 1) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeEcBytes(dataBytes, ecCount) {
    var gen = rsGeneratorPoly(ecCount);
    var msg = new Array(dataBytes.length + ecCount);
    var i;
    var j;
    for (i = 0; i < dataBytes.length; i += 1) {
      msg[i] = dataBytes[i];
    }
    for (i = dataBytes.length; i < msg.length; i += 1) {
      msg[i] = 0;
    }
    for (i = 0; i < dataBytes.length; i += 1) {
      var coef = msg[i];
      if (coef !== 0) {
        for (j = 0; j < gen.length; j += 1) {
          msg[i + j] ^= gfMul(gen[j], coef);
        }
      }
    }
    return msg.slice(dataBytes.length);
  }

  function encodeUtf8Bytes(str) {
    var s = String(str || '');
    var bytes = [];
    var i;
    for (i = 0; i < s.length; i += 1) {
      var code = s.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else if (code < 0x800) {
        bytes.push(0xc0 | (code >> 6));
        bytes.push(0x80 | (code & 0x3f));
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
        var next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          var cp = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff));
          bytes.push(0xf0 | (cp >> 18));
          bytes.push(0x80 | ((cp >> 12) & 0x3f));
          bytes.push(0x80 | ((cp >> 6) & 0x3f));
          bytes.push(0x80 | (cp & 0x3f));
          i += 1;
        }
      } else {
        bytes.push(0xe0 | (code >> 12));
        bytes.push(0x80 | ((code >> 6) & 0x3f));
        bytes.push(0x80 | (code & 0x3f));
      }
    }
    return bytes;
  }

  function selectQrSpec(byteLen) {
    var v;
    for (v = 1; v < QR_EC_M_SPECS.length; v += 1) {
      var spec = QR_EC_M_SPECS[v];
      // Byte mode (Versions 1-9): 4-bit mode + 8-bit char count = 12 bits
      var capacityBytes = Math.floor((spec.totalData * 8 - 12) / 8);
      if (byteLen <= capacityBytes) {
        return spec;
      }
    }
    throw new Error('QR payload exceeds supported Version 6 EC-M capacity (' + byteLen + ' bytes)');
  }

  function pushBits(bits, val, len) {
    var i;
    for (i = len - 1; i >= 0; i -= 1) {
      bits.push((val >> i) & 1);
    }
  }

  function buildQrCodewords(bytes, spec) {
    var bits = [];
    var maxDataBits = spec.totalData * 8;
    var i;

    // Mode 0100 (Byte) + 8-bit byte count
    pushBits(bits, 4, 4);
    pushBits(bits, bytes.length, 8);
    for (i = 0; i < bytes.length; i += 1) {
      pushBits(bits, bytes[i], 8);
    }

    // Terminator (up to 4 zero bits)
    var termLen = Math.min(4, maxDataBits - bits.length);
    for (i = 0; i < termLen; i += 1) {
      bits.push(0);
    }
    // Pad to byte boundary
    while (bits.length % 8 !== 0) {
      bits.push(0);
    }

    var dataCodewords = [];
    for (i = 0; i < bits.length; i += 8) {
      var b = 0;
      var k;
      for (k = 0; k < 8; k += 1) {
        b = (b << 1) | bits[i + k];
      }
      dataCodewords.push(b);
    }

    var padByte = 0xec;
    while (dataCodewords.length < spec.totalData) {
      dataCodewords.push(padByte);
      padByte = padByte === 0xec ? 0x11 : 0xec;
    }

    var dataBlocks = [];
    var ecBlocks = [];
    var offset = 0;
    var maxDataBlockLen = 0;
    var maxEcBlockLen = 0;

    for (i = 0; i < spec.blocks.length; i += 1) {
      var blk = spec.blocks[i];
      var slice = dataCodewords.slice(offset, offset + blk.data);
      offset += blk.data;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeEcBytes(slice, blk.ec));
      if (blk.data > maxDataBlockLen) {
        maxDataBlockLen = blk.data;
      }
      if (blk.ec > maxEcBlockLen) {
        maxEcBlockLen = blk.ec;
      }
    }

    var outBits = [];
    var j;
    for (i = 0; i < maxDataBlockLen; i += 1) {
      for (j = 0; j < dataBlocks.length; j += 1) {
        if (i < dataBlocks[j].length) {
          pushBits(outBits, dataBlocks[j][i], 8);
        }
      }
    }
    for (i = 0; i < maxEcBlockLen; i += 1) {
      for (j = 0; j < ecBlocks.length; j += 1) {
        if (i < ecBlocks[j].length) {
          pushBits(outBits, ecBlocks[j][i], 8);
        }
      }
    }
    for (i = 0; i < spec.remainder; i += 1) {
      outBits.push(0);
    }
    return outBits;
  }

  function createEmptyGrid(size, fillVal) {
    var grid = new Array(size);
    var r;
    var c;
    for (r = 0; r < size; r += 1) {
      grid[r] = new Array(size);
      for (c = 0; c < size; c += 1) {
        grid[r][c] = fillVal;
      }
    }
    return grid;
  }

  function setFunctionModule(modules, isFunc, r, c, dark) {
    if (r < 0 || c < 0 || r >= modules.length || c >= modules.length) {
      return;
    }
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = true;
  }

  function drawFinderAndSeparator(modules, isFunc, topR, leftC) {
    var size = modules.length;
    var dr;
    var dc;
    for (dr = -1; dr <= 7; dr += 1) {
      for (dc = -1; dc <= 7; dc += 1) {
        var r = topR + dr;
        var c = leftC + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) {
          continue;
        }
        var inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        var isDark = false;
        if (inBox) {
          var dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
          isDark = dist === 0 || dist === 1 || dist === 3;
        }
        setFunctionModule(modules, isFunc, r, c, isDark);
      }
    }
  }

  function drawAlignmentPattern(modules, isFunc, centerR, centerC) {
    var dr;
    var dc;
    for (dr = -2; dr <= 2; dr += 1) {
      for (dc = -2; dc <= 2; dc += 1) {
        var dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFunctionModule(modules, isFunc, centerR + dr, centerC + dc, dist === 0 || dist === 2);
      }
    }
  }

  function placeFormatBits(modules, isFunc, maskId) {
    var size = modules.length;
    // EC Level M = 00 (binary) -> 0
    var data = (0 << 3) | (maskId & 7);
    var rem = data << 10;
    var bitPos;
    for (bitPos = 14; bitPos >= 10; bitPos -= 1) {
      if ((rem >> bitPos) & 1) {
        rem ^= 0x537 << (bitPos - 10);
      }
    }
    var fmt = ((data << 10) | rem) ^ 0x5412;

    var k;
    for (k = 14; k >= 0; k -= 1) {
      var bit = ((fmt >> k) & 1) === 1;
      // Copy 1 (top-left)
      if (k >= 9) {
        setFunctionModule(modules, isFunc, 8, 14 - k, bit);
      } else if (k === 8) {
        setFunctionModule(modules, isFunc, 8, 7, bit);
      } else if (k === 7) {
        setFunctionModule(modules, isFunc, 8, 8, bit);
      } else if (k === 6) {
        setFunctionModule(modules, isFunc, 7, 8, bit);
      } else {
        setFunctionModule(modules, isFunc, k, 8, bit);
      }

      // Copy 2 (bottom-left vertical + top-right horizontal)
      if (k >= 8) {
        setFunctionModule(modules, isFunc, size - 1 - (14 - k), 8, bit);
      } else {
        setFunctionModule(modules, isFunc, 8, size - 1 - k, bit);
      }
    }
  }

  function applyMaskPattern(modules, isFunc, maskId) {
    var size = modules.length;
    var out = createEmptyGrid(size, 0);
    var r;
    var c;
    for (r = 0; r < size; r += 1) {
      for (c = 0; c < size; c += 1) {
        var val = modules[r][c];
        if (!isFunc[r][c]) {
          var invert = false;
          if (maskId === 0) invert = (r + c) % 2 === 0;
          else if (maskId === 1) invert = r % 2 === 0;
          else if (maskId === 2) invert = c % 3 === 0;
          else if (maskId === 3) invert = (r + c) % 3 === 0;
          else if (maskId === 4) invert = (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
          else if (maskId === 5) invert = ((r * c) % 2 + (r * c) % 3) === 0;
          else if (maskId === 6) invert = (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
          else invert = (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
          if (invert) {
            val ^= 1;
          }
        }
        out[r][c] = val;
      }
    }
    return out;
  }

  function scoreQrPenalty(grid) {
    var size = grid.length;
    var penalty = 0;
    var r;
    var c;

    // N1: 5+ consecutive same-color modules in row or column
    for (r = 0; r < size; r += 1) {
      var runColorR = grid[r][0];
      var runLenR = 1;
      var runColorC = grid[0][r];
      var runLenC = 1;
      for (c = 1; c < size; c += 1) {
        if (grid[r][c] === runColorR) {
          runLenR += 1;
        } else {
          if (runLenR >= 5) penalty += 3 + (runLenR - 5);
          runColorR = grid[r][c];
          runLenR = 1;
        }
        if (grid[c][r] === runColorC) {
          runLenC += 1;
        } else {
          if (runLenC >= 5) penalty += 3 + (runLenC - 5);
          runColorC = grid[c][r];
          runLenC = 1;
        }
      }
      if (runLenR >= 5) penalty += 3 + (runLenR - 5);
      if (runLenC >= 5) penalty += 3 + (runLenC - 5);
    }

    // N2: 2x2 blocks of same color
    for (r = 0; r < size - 1; r += 1) {
      for (c = 0; c < size - 1; c += 1) {
        var v = grid[r][c];
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
          penalty += 3;
        }
      }
    }

    // N3: 1:1:3:1:1 finder-like ratios with 4 light modules on either side
    for (r = 0; r < size; r += 1) {
      for (c = 0; c <= size - 11; c += 1) {
        if (
          grid[r][c] === 1 && grid[r][c + 1] === 0 && grid[r][c + 2] === 1 &&
          grid[r][c + 3] === 1 && grid[r][c + 4] === 1 && grid[r][c + 5] === 0 &&
          grid[r][c + 6] === 1 && grid[r][c + 7] === 0 && grid[r][c + 8] === 0 &&
          grid[r][c + 9] === 0 && grid[r][c + 10] === 0
        ) {
          penalty += 40;
        }
        if (
          grid[r][c] === 0 && grid[r][c + 1] === 0 && grid[r][c + 2] === 0 &&
          grid[r][c + 3] === 0 && grid[r][c + 4] === 1 && grid[r][c + 5] === 0 &&
          grid[r][c + 6] === 1 && grid[r][c + 7] === 1 && grid[r][c + 8] === 1 &&
          grid[r][c + 9] === 0 && grid[r][c + 10] === 1
        ) {
          penalty += 40;
        }
        if (
          grid[c][r] === 1 && grid[c + 1][r] === 0 && grid[c + 2][r] === 1 &&
          grid[c + 3][r] === 1 && grid[c + 4][r] === 1 && grid[c + 5][r] === 0 &&
          grid[c + 6][r] === 1 && grid[c + 7][r] === 0 && grid[c + 8][r] === 0 &&
          grid[c + 9][r] === 0 && grid[c + 10][r] === 0
        ) {
          penalty += 40;
        }
        if (
          grid[c][r] === 0 && grid[c + 1][r] === 0 && grid[c + 2][r] === 0 &&
          grid[c + 3][r] === 0 && grid[c + 4][r] === 1 && grid[c + 5][r] === 0 &&
          grid[c + 6][r] === 1 && grid[c + 7][r] === 1 && grid[c + 8][r] === 1 &&
          grid[c + 9][r] === 0 && grid[c + 10][r] === 1
        ) {
          penalty += 40;
        }
      }
    }

    // N4: dark module ratio deviation from 50%
    var darkCount = 0;
    for (r = 0; r < size; r += 1) {
      for (c = 0; c < size; c += 1) {
        if (grid[r][c] === 1) {
          darkCount += 1;
        }
      }
    }
    var pct = (darkCount * 100) / (size * size);
    var prev5 = Math.floor(Math.abs(pct - 50) / 5);
    penalty += prev5 * 10;

    return penalty;
  }

  /**
   * Generates an ISO/IEC 18004 EC-M QR matrix (array of 0/1 rows) for any UTF-8 URL/string.
   *
   * @param {string} text
   * @returns {{ version: number, size: number, mask: number, modules: number[][] }}
   */
  function generateQrMatrix(text) {
    var bytes = encodeUtf8Bytes(text);
    var spec = selectQrSpec(bytes.length);
    var size = spec.size;
    var bitStream = buildQrCodewords(bytes, spec);

    var modules = createEmptyGrid(size, 0);
    var isFunc = createEmptyGrid(size, false);

    // 1. Finder patterns & 1-module white separators
    drawFinderAndSeparator(modules, isFunc, 0, 0);
    drawFinderAndSeparator(modules, isFunc, 0, size - 7);
    drawFinderAndSeparator(modules, isFunc, size - 7, 0);

    // 2. Alignment patterns (skip corners overlapping finders)
    var i;
    var j;
    for (i = 0; i < spec.align.length; i += 1) {
      for (j = 0; j < spec.align.length; j += 1) {
        var ar = spec.align[i];
        var ac = spec.align[j];
        if ((ar <= 8 && ac <= 8) || (ar <= 8 && ac >= size - 9) || (ar >= size - 9 && ac <= 8)) {
          continue;
        }
        drawAlignmentPattern(modules, isFunc, ar, ac);
      }
    }

    // 3. Timing patterns
    var t;
    for (t = 8; t < size - 8; t += 1) {
      setFunctionModule(modules, isFunc, 6, t, t % 2 === 0);
      setFunctionModule(modules, isFunc, t, 6, t % 2 === 0);
    }

    // 4. Dark module & reserved format areas
    setFunctionModule(modules, isFunc, 4 * spec.version + 9, 8, true);
    placeFormatBits(modules, isFunc, 0);

    // 5. Place data & EC bits in bottom-right 2-column zigzag skipping col 6
    var bitIdx = 0;
    var col = size - 1;
    var upward = true;
    while (col > 0) {
      if (col === 6) {
        col -= 1;
      }
      var step;
      for (step = 0; step < size; step += 1) {
        var row = upward ? (size - 1 - step) : step;
        var dc;
        for (dc = 0; dc < 2; dc += 1) {
          var cc = col - dc;
          if (!isFunc[row][cc]) {
            modules[row][cc] = bitIdx < bitStream.length ? bitStream[bitIdx] : 0;
            bitIdx += 1;
          }
        }
      }
      upward = !upward;
      col -= 2;
    }

    // 6. Pick optimal ISO mask 0..7
    var bestMask = 0;
    var bestPenalty = Infinity;
    var bestGrid = null;
    var m;
    for (m = 0; m < 8; m += 1) {
      var candidate = applyMaskPattern(modules, isFunc, m);
      var funcClone = createEmptyGrid(size, false);
      placeFormatBits(candidate, funcClone, m);
      var pen = scoreQrPenalty(candidate);
      if (pen < bestPenalty) {
        bestPenalty = pen;
        bestMask = m;
        bestGrid = candidate;
      }
    }

    return {
      version: spec.version,
      size: size,
      mask: bestMask,
      modules: bestGrid
    };
  }

  function buildQrSvgPath(modules) {
    var size = modules.length;
    var parts = [];
    var r;
    var c;
    for (r = 0; r < size; r += 1) {
      for (c = 0; c < size; c += 1) {
        if (modules[r][c] === 1) {
          parts.push('M' + (c + 4) + ' ' + (r + 4) + 'h1v1h-1z');
        }
      }
    }
    return parts.join('');
  }

  function escapeAttr(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /**
   * Renders a crisp, offline SVG QR code string with a 4-module quiet zone.
   *
   * @param {string} text
   * @param {string} [className]
   * @param {string} [ariaLabel]
   * @returns {string}
   */
  function renderQrSvg(text, className, ariaLabel) {
    var qr = generateQrMatrix(text);
    var vb = qr.size + 8;
    var pathData = buildQrSvgPath(qr.modules);
    var cls = className ? ' class="' + escapeAttr(className) + '"' : '';
    var labelAttr = ariaLabel ? ' role="img" aria-label="' + escapeAttr(ariaLabel) + '"' : ' aria-hidden="true"';
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + vb + ' ' + vb + '"' + cls + labelAttr + ' shape-rendering="crispEdges">' +
      '<rect width="' + vb + '" height="' + vb + '" fill="#ffffff"/>' +
      '<path d="' + pathData + '" fill="#0f172a"/>' +
      '</svg>';
  }

  function createQrSvgElement(text, className, ariaLabel) {
    var qr = generateQrMatrix(text);
    var vb = qr.size + 8;
    var pathData = buildQrSvgPath(qr.modules);
    var svgNs = 'http://www.w3.org/2000/svg';
    var hasNs = typeof document !== 'undefined' && typeof document.createElementNS === 'function';
    var svg = hasNs ? document.createElementNS(svgNs, 'svg') : document.createElement('svg');
    svg.setAttribute('viewBox', '0 0 ' + vb + ' ' + vb);
    svg.setAttribute('shape-rendering', 'crispEdges');
    if (className) {
      svg.setAttribute('class', className);
    }
    if (ariaLabel) {
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', ariaLabel);
    } else {
      svg.setAttribute('aria-hidden', 'true');
    }

    var bg = hasNs ? document.createElementNS(svgNs, 'rect') : document.createElement('rect');
    bg.setAttribute('width', String(vb));
    bg.setAttribute('height', String(vb));
    bg.setAttribute('fill', '#ffffff');
    svg.appendChild(bg);

    var path = hasNs ? document.createElementNS(svgNs, 'path') : document.createElement('path');
    path.setAttribute('d', pathData);
    path.setAttribute('fill', '#0f172a');
    svg.appendChild(path);

    return svg;
  }

  // ============================================================================
  // 2. Runtime & Step Metadata Helpers
  // ============================================================================

  function isWebDemoRuntime() {
    return typeof document !== 'undefined' &&
      document.body &&
      document.body.classList &&
      document.body.classList.contains('is-web-demo');
  }

  function isTizenAppRuntime() {
    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    if (Platform && typeof Platform.isTizen === 'function') {
      return Platform.isTizen();
    }
    try {
      if (typeof window !== 'undefined' && (window.tizen || window.webapis)) {
        return true;
      }
      if (typeof navigator !== 'undefined' && /Tizen/i.test(String(navigator.userAgent || ''))) {
        return true;
      }
    } catch (_err) {
      // Ignore runtime detection errors
    }
    return false;
  }

  function isAndroidTVAppRuntime() {
    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    if (Platform && typeof Platform.isAndroidTV === 'function') {
      return Platform.isAndroidTV();
    }
    try {
      if (typeof window !== 'undefined' && window.AndroidTV) {
        return true;
      }
      if (typeof navigator !== 'undefined' && /BluOSAndroidTV/i.test(String(navigator.userAgent || ''))) {
        return true;
      }
    } catch (_err) {
      // Ignore runtime detection errors
    }
    return false;
  }

  function isWebOSAppRuntime() {
    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    if (Platform && typeof Platform.isWebOS === 'function') {
      return Platform.isWebOS();
    }
    if (isTizenAppRuntime() || isAndroidTVAppRuntime()) {
      return false;
    }
    if (typeof window !== 'undefined' && window.webOS) {
      return true;
    }
    if (root && root.webOS) {
      return true;
    }
    try {
      if (typeof navigator !== 'undefined' && /(?:Web0S|webOS|LG Browser|NetCast)/i.test(String(navigator.userAgent || ''))) {
        return true;
      }
    } catch (_err) {
      // Ignore navigator access errors
    }
    try {
      if (typeof location !== 'undefined' && location && location.protocol === 'file:') {
        return true;
      }
    } catch (_err2) {
      // Ignore location access errors
    }
    return false;
  }

  function getOnboardingSteps(isWebOS) {
    var steps = [
      { id: 'player', num: 1, label: 'BluOS' },
      { id: 'gemini', num: 2, label: 'Gemini' },
      { id: 'listenbrainz', num: 3, label: 'ListenBrainz' }
    ];
    if (isWebOS) {
      steps.push({ id: 'lg-tv', num: 4, label: 'LG TV' });
    }
    steps.push({ id: 'ready', num: steps.length + 1, label: 'Style' });
    return steps;
  }

  function trimStr(val) {
    return typeof val === 'string' ? val.trim() : '';
  }

  // ============================================================================
  // 3. Onboarding Wizard Controller Attached to UIManager
  // ============================================================================

  function attach(UIManager, helpers) {
    var h = helpers || {};
    var byId = h.byId;
    var clearElement = h.clearElement;
    var el = h.el;
    var createTvIconSvg = h.createTvIconSvg;

    var MINI_ICON_PATHS = {
      prev: 'M6 6h2v12H6zm3.5 6l8.5 6V6z',
      next: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
      pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
      'vol-down': 'M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z',
      'vol-up': 'M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z'
    };

    function createMiniIconSvg(name) {
      if (typeof createTvIconSvg === 'function') {
        var icon = createTvIconSvg(name);
        if (icon) {
          return icon;
        }
      }
      if (typeof document === 'undefined' || typeof document.createElementNS !== 'function' || !MINI_ICON_PATHS[name]) {
        return null;
      }
      var ns = 'http://www.w3.org/2000/svg';
      var svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      var path = document.createElementNS(ns, 'path');
      path.setAttribute('d', MINI_ICON_PATHS[name]);
      svg.appendChild(path);
      return svg;
    }

    function stripStatusSymbolPrefix(msg) {
      return String(msg || '').replace(/^[\u2713\u2717]\s*/, '');
    }

    function buildToggleButton(className, id, labelText, isOpen) {
      var btn = el('button', className);
      btn.type = 'button';
      btn.id = id;
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      btn.appendChild(el('span', 'onboarding-toggle-label', labelText));
      var chev = el('span', 'onboarding-chevron' + (isOpen ? ' is-open' : ''));
      chev.setAttribute('aria-hidden', 'true');
      btn.appendChild(chev);
      return btn;
    }

    function resolveIsTizen(options) {
      if (options && typeof options.isTizenApp === 'boolean') {
        return options.isTizenApp;
      }
      if (options && (options.isWebOSApp === true || options.isAndroidTVApp === true)) {
        return false;
      }
      return isTizenAppRuntime();
    }

    function resolveIsAndroidTV(options) {
      if (options && typeof options.isAndroidTVApp === 'boolean') {
        return options.isAndroidTVApp;
      }
      if (options && (options.isWebOSApp === true || options.isTizenApp === true)) {
        return false;
      }
      return isAndroidTVAppRuntime();
    }

    function resolveIsWebOS(options) {
      if (options && typeof options.isWebOSApp === 'boolean') {
        return options.isWebOSApp;
      }
      if (options && (options.isTizenApp === true || options.isAndroidTVApp === true)) {
        return false;
      }
      return isWebOSAppRuntime();
    }

    function createMixedTextParagraph(className, segments) {
      var p = el('p', className);
      var i;
      for (i = 0; i < segments.length; i += 1) {
        var seg = segments[i];
        if (typeof seg === 'string') {
          p.appendChild(document.createTextNode(seg));
        } else if (seg && seg.tag) {
          p.appendChild(el(seg.tag, seg.className || '', seg.text));
        }
      }
      return p;
    }

    function buildSwitchLabel(inputId, titleText, descText, checked, disabled) {
      var row = el('label', 'onboarding-switch-row' + (disabled ? ' is-disabled' : ''));
      row.setAttribute('for', inputId);

      var copy = el('div', 'onboarding-switch-copy');
      copy.appendChild(el('div', 'onboarding-switch-title', titleText));
      if (descText) {
        copy.appendChild(el('div', 'onboarding-switch-desc', descText));
      }
      row.appendChild(copy);

      var input = el('input', 'tv-switch-input');
      input.type = 'checkbox';
      input.id = inputId;
      input.checked = Boolean(checked);
      input.disabled = Boolean(disabled);
      row.appendChild(input);

      return { row: row, input: input };
    }

    function buildThinqFooter(self, isWebOS, isTizen, isAndroidTV) {
      if (!isWebOS && !isTizen && !isAndroidTV) {
        return null;
      }
      var st = self._onboardingState;
      var wrap = el('div', 'onboarding-thinq-footer');
      var appName = isTizen ? 'Samsung SmartThings' : (isAndroidTV ? 'Google TV' : 'LG ThinQ');
      var shortName = isTizen ? 'SmartThings' : (isAndroidTV ? 'Google TV' : 'ThinQ');
      var iosUrl = isTizen ? SMARTTHINGS_IOS_URL : (isAndroidTV ? GOOGLETV_IOS_URL : THINQ_IOS_URL);
      var androidUrl = isTizen ? SMARTTHINGS_ANDROID_URL : (isAndroidTV ? GOOGLETV_ANDROID_URL : THINQ_ANDROID_URL);

      var line = el('div', 'onboarding-thinq-line');
      var hintSegments = isTizen
        ? [
          'Type or paste with the ',
          { tag: 'strong', text: appName },
          ' app keyboard on your phone (press OK on the field first).'
        ]
        : (isAndroidTV
          ? [
            'Paste easily with the ',
            { tag: 'strong', text: appName },
            ' (or Google Home) app keyboard on your phone (press OK on the field first).'
          ]
          : [
            'Paste easily with the ',
            { tag: 'strong', text: appName },
            ' app keyboard on your phone.'
          ]);
      line.appendChild(createMixedTextParagraph('onboarding-thinq-hint', hintSegments));

      var toggleBtn = buildToggleButton(
        'btn-onboarding-quiet onboarding-thinq-toggle',
        'btn-onboarding-thinq-qr',
        st.thinqQrOpen ? ('Hide ' + shortName + ' QR') : ('Get ' + shortName + ' QR'),
        st.thinqQrOpen
      );
      toggleBtn.addEventListener('click', function () {
        st.thinqQrOpen = !st.thinqQrOpen;
        self._renderOnboardingStepBody();
      });
      line.appendChild(toggleBtn);
      wrap.appendChild(line);

      if (st.thinqQrOpen) {
        var drawer = el('div', 'onboarding-thinq-drawer');
        var stores = [
          { title: 'iPhone / iPad', store: 'App Store', url: iosUrl },
          { title: 'Android', store: 'Google Play', url: androidUrl }
        ];
        var i;
        for (i = 0; i < stores.length; i += 1) {
          var item = stores[i];
          var box = el('div', 'onboarding-thinq-store');
          box.appendChild(createQrSvgElement(item.url, 'onboarding-qr-svg is-sm', 'QR code to download ' + appName + ' from ' + item.store));
          var meta = el('div', 'onboarding-thinq-meta');
          meta.appendChild(el('div', 'onboarding-thinq-platform', item.title));
          meta.appendChild(el('div', 'onboarding-thinq-store-name', item.store));
          box.appendChild(meta);
          drawer.appendChild(box);
        }
        wrap.appendChild(drawer);
      }

      return wrap;
    }

    UIManager.prototype._bindOnboardingDialog = function () {
      var self = this;
      var dialog = byId('onboarding-dialog');
      if (!dialog) {
        return;
      }

      this._onboardingState = this._onboardingState || {
        isWebOS: false,
        steps: getOnboardingSteps(false),
        stepIndex: 0,
        scanState: 'idle',
        scannedHosts: 0,
        totalHosts: 254,
        manualIpOpen: false,
        thinqQrOpen: false,
        geminiStatus: { state: 'empty', message: '' },
        lbStatus: { state: 'empty', message: '', username: '' },
        lbScrobbleUserOverrode: false,
        lgStatus: { state: 'empty', message: '' },
        bluosIp: '',
        bluosPort: 11000,
        bluosHostname: '',
        bluosMac: '',
        bluosPlayerName: '',
        discoveredPlayers: [],
        scanAbortController: null,
        geminiApiKey: '',
        listenbrainzToken: '',
        enableListenBrainzScrobble: false,
        lgDevSessionToken: '',
        adaptiveAccentColor: false,
        adaptiveAccentMode: 'vibrant',
        showControls: true
      };
      this._onboardingAutoSaveTimer = null;
      this._onboardingVerifyTimers = Object.create(null);
      this._onboardingVerifyTokens = Object.create(null);

      // Fallback backdrop click handler for browsers without native <dialog closedby="any">
      if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
        dialog.addEventListener('click', function (event) {
          if (event.target !== dialog) {
            return;
          }
          var rect = dialog.getBoundingClientRect();
          var isDialogContent = (
            rect.top <= event.clientY &&
            event.clientY <= rect.top + rect.height &&
            rect.left <= event.clientX &&
            event.clientX <= rect.left + rect.width
          );
          if (isDialogContent) {
            return;
          }
          self.closeOnboardingWizard();
        });
      }

      dialog.addEventListener('close', function () {
        self._clearOnboardingTimers();
        self._flushOnboardingAutoSave();
        if (typeof self._handlers.onOnboardingClosed === 'function') {
          self._handlers.onOnboardingClosed();
        }
      });

      var skipAllBtn = byId('btn-onboarding-skip-all');
      if (skipAllBtn) {
        skipAllBtn.addEventListener('click', function () {
          self.closeOnboardingWizard();
        });
      }

      var prevBtn = byId('btn-onboarding-prev');
      if (prevBtn) {
        prevBtn.addEventListener('click', function () {
          if (self._onboardingState.stepIndex > 0) {
            self._onboardingState.stepIndex -= 1;
            self._renderOnboardingStep();
          }
        });
      }

      var skipStepBtn = byId('btn-onboarding-skip-step');
      if (skipStepBtn) {
        skipStepBtn.addEventListener('click', function () {
          var steps = self._onboardingState.steps;
          if (self._onboardingState.stepIndex < steps.length - 1) {
            self._onboardingState.stepIndex += 1;
            self._renderOnboardingStep();
          }
        });
      }

      var nextBtn = byId('btn-onboarding-next');
      if (nextBtn) {
        nextBtn.addEventListener('click', function () {
          var steps = self._onboardingState.steps;
          if (self._onboardingState.stepIndex < steps.length - 1) {
            self._onboardingState.stepIndex += 1;
            self._renderOnboardingStep();
          } else {
            self.closeOnboardingWizard();
          }
        });
      }
    };

    UIManager.prototype._clearOnboardingTimers = function () {
      if (this._onboardingState && this._onboardingState.scanAbortController) {
        try {
          this._onboardingState.scanAbortController.abort();
        } catch (_errAbort) {
          // Ignore abort errors
        }
        this._onboardingState.scanAbortController = null;
      }
      if (this._onboardingAutoSaveTimer !== null) {
        clearTimeout(this._onboardingAutoSaveTimer);
        this._onboardingAutoSaveTimer = null;
      }
      var keys = Object.keys(this._onboardingVerifyTimers || {});
      var i;
      for (i = 0; i < keys.length; i += 1) {
        clearTimeout(this._onboardingVerifyTimers[keys[i]]);
        delete this._onboardingVerifyTimers[keys[i]];
      }
    };

    UIManager.prototype._flushOnboardingAutoSave = function () {
      if (this._onboardingAutoSaveTimer !== null) {
        clearTimeout(this._onboardingAutoSaveTimer);
        this._onboardingAutoSaveTimer = null;
        this._commitOnboardingPatch(this._buildOnboardingFullPatch());
      }
    };

    UIManager.prototype.isOnboardingOpen = function () {
      var dialog = byId('onboarding-dialog');
      return Boolean(dialog && dialog.open);
    };

    UIManager.prototype.isOnboardingDirty = function () {
      return Boolean(this._onboardingAutoSaveTimer !== null);
    };

    UIManager.prototype._setOnboardingSaveStatus = function (message, tone) {
      var node = byId('onboarding-save-status');
      if (!node) {
        return;
      }
      node.textContent = message || '';
      node.classList.remove('is-success', 'is-error');
      if (tone === 'success') {
        node.classList.add('is-success');
      } else if (tone === 'error') {
        node.classList.add('is-error');
      }
    };

    UIManager.prototype._commitOnboardingPatch = function (patch, statusText) {
      if (typeof this._handlers.onSaveSettings === 'function') {
        this._handlers.onSaveSettings(patch);
        if (typeof this.refreshSettingsOnboardingBanner === 'function') {
          this.refreshSettingsOnboardingBanner();
        }
        if (statusText) {
          this._setOnboardingSaveStatus(statusText, 'success');
        }
      }
    };

    UIManager.prototype._scheduleOnboardingAutoSave = function (patchFn, statusText, delayMs) {
      var self = this;
      if (this._onboardingAutoSaveTimer !== null) {
        clearTimeout(this._onboardingAutoSaveTimer);
        this._onboardingAutoSaveTimer = null;
      }
      this._setOnboardingSaveStatus('Saving changes...', '');
      this._onboardingAutoSaveTimer = setTimeout(function () {
        self._onboardingAutoSaveTimer = null;
        var patch = typeof patchFn === 'function' ? patchFn() : patchFn;
        self._commitOnboardingPatch(patch, statusText || 'Saved to TV storage');
      }, typeof delayMs === 'number' ? delayMs : 600);
    };

    UIManager.prototype._buildOnboardingFullPatch = function () {
      var st = this._onboardingState;
      var portNum = Number(st.bluosPort);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        portNum = 11000;
      }
      return {
        bluos: {
          ip: trimStr(st.bluosIp),
          port: portNum,
          hostname: trimStr(st.bluosHostname),
          playerName: trimStr(st.bluosPlayerName),
          enablePlaybackControls: Boolean(st.showControls),
          enableVolumeControls: Boolean(st.showControls)
        },
        apis: {
          geminiApiKey: trimStr(st.geminiApiKey),
          listenbrainzToken: trimStr(st.listenbrainzToken),
          enableListenBrainzScrobble: Boolean(st.enableListenBrainzScrobble && trimStr(st.listenbrainzToken))
        },
        ui: {
          adaptiveAccentColor: Boolean(st.adaptiveAccentColor),
          adaptiveAccentMode: st.adaptiveAccentMode === 'legacy' ? 'legacy' : 'vibrant'
        },
        webos: {
          lgDevSessionToken: trimStr(st.lgDevSessionToken)
        }
      };
    };

    UIManager.prototype.openOnboardingWizard = function (options) {
      if (isWebDemoRuntime()) {
        return;
      }
      var dialog = byId('onboarding-dialog');
      if (!dialog) {
        return;
      }
      var opts = options || {};
      if (typeof this.closeSignalPathPopover === 'function') {
        this.closeSignalPathPopover();
      }
      if (typeof this.closePlayerSwitcherPopover === 'function') {
        this.closePlayerSwitcherPopover();
      }
      if (typeof this.closeSettingsModal === 'function' && typeof this.isSettingsOpen === 'function' && this.isSettingsOpen()) {
        this.closeSettingsModal();
      }

      var Config = root.BluOSTV.Config;
      var current = typeof this._handlers.getSettings === 'function'
        ? this._handlers.getSettings()
        : (Config && typeof Config.loadSettings === 'function' ? Config.loadSettings() : {});
      var bluos = (current && current.bluos) || {};
      var apis = (current && current.apis) || {};
      var ui = (current && current.ui) || {};
      var webos = (current && current.webos) || {};

      var isWebOS = resolveIsWebOS(opts);
      var isTizen = resolveIsTizen(opts);
      var isAndroidTV = resolveIsAndroidTV(opts);
      var steps = getOnboardingSteps(isWebOS);
      var st = this._onboardingState;

      st.isWebOS = isWebOS;
      st.isTizen = isTizen;
      st.isAndroidTV = isAndroidTV;
      st.isTv = Boolean(isWebOS || isTizen || isAndroidTV);
      st.steps = steps;
      st.thinqQrOpen = false;
      st.bluosIp = trimStr(bluos.ip);
      st.bluosPort = Number(bluos.port) || 11000;
      st.bluosHostname = trimStr(bluos.hostname);
      st.bluosMac = trimStr(bluos.mac);
      st.bluosPlayerName = trimStr(bluos.playerName);
      st.discoveredPlayers = Array.isArray(bluos.knownPlayers) ? bluos.knownPlayers.slice() : [];
      st.scanAbortController = null;
      st.geminiApiKey = trimStr(apis.geminiApiKey);
      st.listenbrainzToken = trimStr(apis.listenbrainzToken);
      st.enableListenBrainzScrobble = Boolean(apis.enableListenBrainzScrobble);
      st.lbScrobbleUserOverrode = false;
      st.lgDevSessionToken = trimStr(webos.lgDevSessionToken);
      st.adaptiveAccentColor = Boolean(ui.adaptiveAccentColor);
      st.adaptiveAccentMode = ui.adaptiveAccentMode === 'legacy' ? 'legacy' : 'vibrant';
      st.showControls = (bluos.enablePlaybackControls !== false) || (bluos.enableVolumeControls !== false);
      st.manualIpOpen = Boolean(st.bluosHostname && !st.bluosIp);
      st.scanState = (st.bluosIp || st.bluosHostname) ? 'found' : 'idle';
      st.scannedHosts = 0;
      st.totalHosts = 254;
      st.geminiStatus = st.geminiApiKey ? { state: 'checking', message: 'Verifying key...' } : { state: 'empty', message: '' };
      st.lbStatus = st.listenbrainzToken ? { state: 'checking', message: 'Verifying token...', username: '' } : { state: 'empty', message: '', username: '' };
      st.lgStatus = st.lgDevSessionToken ? { state: 'valid', message: 'Configured (auto-renews every 24h)' } : { state: 'empty', message: '' };

      var targetIdx = 0;
      if (typeof opts.stepIndex === 'number' && opts.stepIndex >= 0 && opts.stepIndex < steps.length) {
        targetIdx = opts.stepIndex;
      } else if (opts.startAtFirstMissing) {
        var missingOrder = [];
        if (!st.bluosIp && !st.bluosHostname) missingOrder.push('player');
        if (!st.geminiApiKey) missingOrder.push('gemini');
        if (!st.listenbrainzToken) missingOrder.push('listenbrainz');
        if (isWebOS && !st.lgDevSessionToken) missingOrder.push('lg-tv');
        var desiredId = missingOrder.length > 0 ? missingOrder[0] : 'ready';
        var i;
        for (i = 0; i < steps.length; i += 1) {
          if (steps[i].id === desiredId) {
            targetIdx = i;
            break;
          }
        }
      }
      st.stepIndex = targetIdx;

      this._setOnboardingSaveStatus('', '');
      this._renderOnboardingStep();

      if (root.BluOSTV && root.BluOSTV.DpadNav && typeof root.BluOSTV.DpadNav.lockInputsIn === 'function') {
        root.BluOSTV.DpadNav.lockInputsIn(dialog);
      }

      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }

      if (st.geminiApiKey) {
        this._verifyOnboardingApiKey('gemini', 0);
      }
      if (st.listenbrainzToken) {
        this._verifyOnboardingApiKey('listenbrainz', 0);
      }
      if (steps[st.stepIndex].id === 'player' && !st.bluosIp && !st.bluosHostname && opts.autoScan !== false) {
        this._runOnboardingLanScan();
      }
    };

    UIManager.prototype.closeOnboardingWizard = function (options) {
      var opts = options || {};
      this._flushOnboardingAutoSave();
      this._clearOnboardingTimers();
      if (!opts.skipMarkComplete && typeof this._handlers.onSaveSettings === 'function') {
        this._handlers.onSaveSettings({ onboarding: { completed: true } });
        if (typeof this.refreshSettingsOnboardingBanner === 'function') {
          this.refreshSettingsOnboardingBanner();
        }
      }
      var dialog = byId('onboarding-dialog');
      if (dialog && dialog.open) {
        if (typeof dialog.close === 'function') {
          dialog.close();
        } else {
          dialog.removeAttribute('open');
          if (typeof this._handlers.onOnboardingClosed === 'function') {
            this._handlers.onOnboardingClosed();
          }
        }
      }
    };

    UIManager.prototype.handleOnboardingBackKey = function () {
      if (!this.isOnboardingOpen()) {
        return false;
      }
      if (this._onboardingState && this._onboardingState.stepIndex > 0) {
        this._onboardingState.stepIndex -= 1;
        this._renderOnboardingStep();
        return true;
      }
      this.closeOnboardingWizard();
      return true;
    };

    UIManager.prototype.notifyOnboardingPlayerFound = function (found) {
      if (!this.isOnboardingOpen() || !found) {
        return;
      }
      var st = this._onboardingState;
      var ip = trimStr(found.ip);
      var name = trimStr(found.name);
      if (!ip && !name) {
        return;
      }
      if (ip) {
        st.bluosIp = ip;
      }
      if (name) {
        st.bluosPlayerName = name;
      }
      st.scanState = 'found';
      this._renderOnboardingStepPills();
      var currentStep = st.steps[st.stepIndex];
      if (currentStep && currentStep.id === 'player') {
        this._renderOnboardingStepBody();
      }
    };

    UIManager.prototype._isOnboardingStepConfigured = function (stepId) {
      var st = this._onboardingState;
      if (stepId === 'player') {
        return Boolean(trimStr(st.bluosIp) || trimStr(st.bluosHostname));
      }
      if (stepId === 'gemini') {
        return st.geminiStatus && st.geminiStatus.state === 'valid';
      }
      if (stepId === 'listenbrainz') {
        return st.lbStatus && st.lbStatus.state === 'valid';
      }
      if (stepId === 'lg-tv') {
        return Boolean((st.lgStatus && st.lgStatus.state === 'valid') || trimStr(st.lgDevSessionToken));
      }
      return false;
    };

    UIManager.prototype._renderOnboardingStepPills = function () {
      var nav = byId('onboarding-step-pills');
      if (!nav) {
        return;
      }
      clearElement(nav);
      var self = this;
      var st = this._onboardingState;
      var i;
      for (i = 0; i < st.steps.length; i += 1) {
        (function (step, idx) {
          var isActive = idx === st.stepIndex;
          var isDone = self._isOnboardingStepConfigured(step.id);
          var cls = 'onboarding-step-tab';
          if (isActive) {
            cls += ' is-active';
          }
          if (isDone) {
            cls += ' is-done';
          }
          var tab = el('button', cls);
          tab.type = 'button';
          tab.setAttribute('data-step-id', step.id);
          if (isActive) {
            tab.setAttribute('aria-current', 'step');
          }
          if (isDone) {
            tab.appendChild(el('span', 'onboarding-step-dot'));
          }
          tab.appendChild(el('span', 'onboarding-step-label', step.label));
          tab.addEventListener('click', function () {
            st.stepIndex = idx;
            self._renderOnboardingStep();
          });
          nav.appendChild(tab);
        })(st.steps[i], i);
      }
    };

    UIManager.prototype._renderOnboardingFooter = function () {
      var st = this._onboardingState;
      var currentStep = st.steps[st.stepIndex];
      var stepId = currentStep ? currentStep.id : 'player';
      var prevBtn = byId('btn-onboarding-prev');
      var skipStepBtn = byId('btn-onboarding-skip-step');
      var nextBtn = byId('btn-onboarding-next');

      if (prevBtn) {
        prevBtn.hidden = st.stepIndex === 0;
      }
      if (skipStepBtn) {
        var showSkip = stepId === 'gemini' || stepId === 'listenbrainz' || stepId === 'lg-tv';
        skipStepBtn.hidden = !showSkip;
      }
      if (nextBtn) {
        nextBtn.textContent = stepId === 'ready' ? 'Start Listening' : 'Next';
      }
    };

    UIManager.prototype._renderOnboardingStep = function () {
      this._renderOnboardingStepPills();
      this._renderOnboardingStepBody();
      this._renderOnboardingFooter();
    };

    UIManager.prototype._renderOnboardingStepBody = function () {
      var body = byId('onboarding-body');
      if (!body) {
        return;
      }
      clearElement(body);
      var st = this._onboardingState;
      var currentStep = st.steps[st.stepIndex];
      var stepId = currentStep ? currentStep.id : 'player';

      if (stepId === 'player') {
        this._renderStepPlayer(body);
      } else if (stepId === 'gemini') {
        this._renderStepGemini(body);
      } else if (stepId === 'listenbrainz') {
        this._renderStepListenBrainz(body);
      } else if (stepId === 'lg-tv') {
        this._renderStepLgTv(body);
      } else {
        this._renderStepReady(body);
      }
      if (root.BluOSTV && root.BluOSTV.DpadNav && typeof root.BluOSTV.DpadNav.lockInputsIn === 'function') {
        root.BluOSTV.DpadNav.lockInputsIn(body);
      }
    };

    UIManager.prototype._selectOnboardingPlayer = function (player) {
      var st = this._onboardingState;
      if (!player || !player.ip) {
        return;
      }
      if (st.scanAbortController) {
        try {
          st.scanAbortController.abort();
        } catch (_errAbort) {
          // Ignore abort errors
        }
        st.scanAbortController = null;
      }
      st.bluosIp = player.ip;
      st.bluosPort = Number(player.port) || Number(st.bluosPort) || 11000;
      st.bluosHostname = '';
      st.bluosMac = player.mac || '';
      st.bluosPlayerName = player.name || 'BluOS Player';
      st.scanState = st.discoveredPlayers.length > 1 ? 'choose' : 'found';

      var Config = root.BluOSTV && root.BluOSTV.Config;
      var knownList = st.discoveredPlayers.length > 0 ? st.discoveredPlayers.slice() : [player];
      var mergedKnown = (Config && typeof Config.upsertKnownPlayers === 'function')
        ? Config.upsertKnownPlayers(knownList, [player])
        : knownList;
      st.discoveredPlayers = mergedKnown;

      this._commitOnboardingPatch({
        bluos: {
          ip: st.bluosIp,
          port: st.bluosPort,
          hostname: '',
          mac: st.bluosMac,
          playerName: st.bluosPlayerName,
          knownPlayers: mergedKnown
        }
      }, 'Player selected & saved');
      if (typeof this._handlers.onManualScanSuccess === 'function') {
        this._handlers.onManualScanSuccess(player);
      }
      this._renderOnboardingStepPills();
      var cur = st.steps[st.stepIndex];
      if (cur && cur.id === 'player') {
        this._renderOnboardingStepBody();
      }
    };

    UIManager.prototype._runOnboardingLanScan = function () {
      var self = this;
      var st = this._onboardingState;
      if (typeof this._handlers.onScanLan !== 'function') {
        st.scanState = 'not_found';
        this._renderOnboardingStepBody();
        return;
      }
      if (st.scanAbortController) {
        try {
          st.scanAbortController.abort();
        } catch (_errPrev) {
          // Ignore abort errors
        }
      }
      var abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
      st.scanAbortController = abortController;
      st.scanState = 'scanning';
      st.scannedHosts = 0;
      st.totalHosts = 254;
      st.discoveredPlayers = [];
      this._renderOnboardingStepBody();

      function normalizeScanPlayers(result) {
        if (Array.isArray(result)) {
          return result.filter(function (p) { return Boolean(p && p.ip); });
        }
        if (result && result.ip) {
          return [result];
        }
        return [];
      }

      Promise.resolve(
        this._handlers.onScanLan({
          port: Number(st.bluosPort) || 11000,
          findAll: true,
          autoSave: false,
          signal: abortController ? abortController.signal : null,
          onProgress: function (progress) {
            if (!progress || st.scanAbortController !== abortController) {
              return;
            }
            st.scannedHosts = Number(progress.scannedHosts) || 0;
            st.totalHosts = Number(progress.totalHosts) || 254;
            var countEl = byId('onboarding-scan-count');
            var barEl = byId('onboarding-scan-bar');
            if (countEl) {
              countEl.textContent = st.scannedHosts + '/' + st.totalHosts + ' hosts';
            }
            if (barEl) {
              var pct = st.totalHosts > 0 ? Math.min(100, Math.round((st.scannedHosts / st.totalHosts) * 100)) : 0;
              barEl.style.width = pct + '%';
            }
          },
          onPlayerFound: function (_player, allSoFar) {
            if (st.scanAbortController !== abortController) {
              return;
            }
            st.discoveredPlayers = Array.isArray(allSoFar) ? allSoFar.slice() : [_player];
            var cur = st.steps[st.stepIndex];
            if (cur && cur.id === 'player') {
              self._renderOnboardingStepBody();
            }
          }
        })
      )
        .then(function (result) {
          if (st.scanAbortController !== abortController) {
            return;
          }
          st.scanAbortController = null;
          if (result === null && st.bluosIp) {
            return;
          }
          var list = normalizeScanPlayers(result);
          st.discoveredPlayers = list;

          if (list.length === 1) {
            var single = list[0];
            st.bluosIp = single.ip;
            st.bluosPort = Number(single.port) || Number(st.bluosPort) || 11000;
            st.bluosMac = single.mac || '';
            st.bluosPlayerName = single.name || 'BluOS Player';
            st.scanState = 'found';
            self._commitOnboardingPatch({
              bluos: {
                ip: single.ip,
                port: st.bluosPort,
                hostname: '',
                mac: st.bluosMac,
                playerName: st.bluosPlayerName,
                knownPlayers: [single]
              }
            }, 'Player found & saved');
            if (typeof self._handlers.onManualScanSuccess === 'function') {
              self._handlers.onManualScanSuccess(single);
            }
          } else if (list.length > 1) {
            st.scanState = 'choose';
            if (typeof self._handlers.onPlayersDiscovered === 'function') {
              self._handlers.onPlayersDiscovered(list);
            } else {
              self._commitOnboardingPatch({
                bluos: { knownPlayers: list }
              }, 'Found ' + list.length + ' players \u2014 pick one');
            }
          } else {
            st.scanState = 'not_found';
          }
          self._renderOnboardingStepPills();
          var cur = st.steps[st.stepIndex];
          if (cur && cur.id === 'player') {
            self._renderOnboardingStepBody();
          }
        })
        .catch(function () {
          if (st.scanAbortController !== abortController) {
            return;
          }
          st.scanAbortController = null;
          st.scanState = 'not_found';
          var cur = st.steps[st.stepIndex];
          if (cur && cur.id === 'player') {
            self._renderOnboardingStepBody();
          }
        });
    };

    UIManager.prototype._verifyOnboardingApiKey = function (provider, delayMs) {
      var self = this;
      var st = this._onboardingState;
      if (this._onboardingVerifyTimers[provider]) {
        clearTimeout(this._onboardingVerifyTimers[provider]);
        delete this._onboardingVerifyTimers[provider];
      }
      var token = (this._onboardingVerifyTokens[provider] || 0) + 1;
      this._onboardingVerifyTokens[provider] = token;

      var key = provider === 'gemini' ? trimStr(st.geminiApiKey) : trimStr(st.listenbrainzToken);
      var statusNodeId = provider === 'gemini' ? 'onboarding-gemini-status' : 'onboarding-lb-status';

      function updateStatus(nextStatus) {
        if (provider === 'gemini') {
          st.geminiStatus = nextStatus;
        } else {
          st.lbStatus = nextStatus;
        }
        var node = byId(statusNodeId);
        if (node) {
          node.textContent = nextStatus.message || '';
          node.classList.remove('is-checking', 'is-valid', 'is-invalid');
          if (nextStatus.state === 'checking' || nextStatus.state === 'valid' || nextStatus.state === 'invalid') {
            node.classList.add('is-' + nextStatus.state);
          }
        }
        self._renderOnboardingStepPills();
      }

      if (!key) {
        var emptyMsg = provider === 'gemini'
          ? 'Free Google key \u2022 falls back to Wikipedia if skipped'
          : 'Free open-source token';
        updateStatus({ state: 'empty', message: emptyMsg, username: '' });
        return;
      }

      if (typeof this._handlers.onValidateApiKey !== 'function') {
        return;
      }

      updateStatus({
        state: 'checking',
        message: provider === 'listenbrainz' ? 'Verifying ListenBrainz token...' : 'Verifying key with Google Gemini...',
        username: ''
      });

      var runCheck = function () {
        delete self._onboardingVerifyTimers[provider];
        var Config = root.BluOSTV.Config;
        var current = typeof self._handlers.getSettings === 'function'
          ? self._handlers.getSettings()
          : (Config && typeof Config.loadSettings === 'function' ? Config.loadSettings() : {});
        var model = (current && current.apis && current.apis.geminiModel) || 'gemini-helium';
        var opts = provider === 'gemini' ? { model: model } : {};

        Promise.resolve(self._handlers.onValidateApiKey(provider, key, opts))
          .then(function (res) {
            if (self._onboardingVerifyTokens[provider] !== token || !res) {
              return;
            }
            var stateVal = res.state || (res.ok ? 'valid' : 'invalid');
            var usernameMatch = provider === 'listenbrainz' && res.message ? /\(([^)]+)\)/.exec(res.message) : null;
            var username = usernameMatch ? usernameMatch[1] : '';
            updateStatus({
              state: stateVal,
              message: stripStatusSymbolPrefix(res.message),
              username: username
            });

            if (provider === 'listenbrainz' && stateVal === 'valid' && !st.lbScrobbleUserOverrode) {
              st.enableListenBrainzScrobble = true;
              var scrobbleCb = byId('onboarding-lb-scrobble');
              if (scrobbleCb) {
                scrobbleCb.checked = true;
              }
              self._commitOnboardingPatch({
                apis: {
                  listenbrainzToken: key,
                  enableListenBrainzScrobble: true
                }
              }, 'ListenBrainz verified & scrobbling enabled');
            }
          })
          .catch(function () {
            if (self._onboardingVerifyTokens[provider] !== token) {
              return;
            }
            updateStatus({
              state: 'invalid',
              message: 'Could not verify ' + (provider === 'listenbrainz' ? 'token' : 'key'),
              username: ''
            });
          });
      };

      if (delayMs && delayMs > 0) {
        this._onboardingVerifyTimers[provider] = setTimeout(runCheck, delayMs);
      } else {
        runCheck();
      }
    };

    // ------------------------------------------------------------------------
    // Step 1: BluOS Player (Cinema Centered)
    // ------------------------------------------------------------------------
    UIManager.prototype._renderStepPlayer = function (container) {
      var self = this;
      var st = this._onboardingState;
      var wrap = el('div', 'onboarding-cinema-wrap is-narrow');

      var head = el('div', 'onboarding-cinema-head');
      head.appendChild(el('h3', 'onboarding-cinema-title', 'Connect your BluOS player'));
      head.appendChild(el('p', 'onboarding-cinema-subtitle', 'Synced lyrics, credits, artwork & OLED protection work out of the box.'));
      wrap.appendChild(head);

      function isSameOnboardingPlayer(candidate) {
        if (!candidate) {
          return false;
        }
        if (st.bluosMac && candidate.mac) {
          return candidate.mac.trim().toLowerCase() === st.bluosMac.trim().toLowerCase();
        }
        return Boolean(st.bluosIp && candidate.ip === st.bluosIp);
      }

      function appendOnboardingPlayerCards(parentEl, list, standalone) {
        if (!Array.isArray(list) || list.length === 0) {
          return;
        }
        var listWrap = el('div', 'onboarding-player-list' + (standalone ? ' is-standalone' : ''));
        listWrap.setAttribute('role', 'radiogroup');
        listWrap.setAttribute('aria-label', 'Discovered BluOS players');
        for (var pi = 0; pi < list.length; pi += 1) {
          (function (player) {
            var selected = isSameOnboardingPlayer(player);
            var card = el('button', 'player-pick-card' + (selected ? ' is-selected' : ''));
            card.type = 'button';
            card.setAttribute('role', 'radio');
            card.setAttribute('aria-checked', selected ? 'true' : 'false');

            var meta = el('div', 'player-pick-meta');
            var nameRow = el('div', 'player-pick-name-row');
            nameRow.appendChild(el('span', 'player-pick-name', player.name || 'BluOS Player'));
            if (player.group || player.master) {
              nameRow.appendChild(el('span', 'player-switcher-group-badge', 'Grouped'));
            }
            meta.appendChild(nameRow);
            var subParts = [];
            if (player.model || player.modelName) {
              subParts.push(player.model || player.modelName);
            }
            if (player.ip) {
              subParts.push(player.ip + ':' + (player.port || st.bluosPort || 11000));
            }
            meta.appendChild(el('div', 'player-pick-sub', subParts.join(' \u2022 ')));
            card.appendChild(meta);

            if (selected) {
              card.appendChild(el('span', 'player-pick-badge', '\u2713 Selected'));
            }
            card.addEventListener('click', function () {
              self._selectOnboardingPlayer(player);
            });
            listWrap.appendChild(card);
          })(list[pi]);
        }
        parentEl.appendChild(listWrap);
      }

      var surface = el('div', 'onboarding-surface');
      if (st.scanState === 'scanning') {
        var scanRow = el('div', 'onboarding-scan-header');
        var scanLeft = el('div', 'onboarding-scan-title-wrap');
        scanLeft.appendChild(el('span', 'onboarding-pulse-dot'));
        var scanMsg = st.discoveredPlayers.length > 0
          ? ('Found ' + st.discoveredPlayers.length + ' player' + (st.discoveredPlayers.length === 1 ? '' : 's') + ' \u2014 finishing scan\u2026')
          : 'Searching your network for BluOS\u2026';
        scanLeft.appendChild(el('span', 'onboarding-strong-text', scanMsg));
        scanRow.appendChild(scanLeft);
        var countSpan = el('span', 'onboarding-mono-muted', st.scannedHosts + '/' + st.totalHosts);
        countSpan.id = 'onboarding-scan-count';
        scanRow.appendChild(countSpan);
        surface.appendChild(scanRow);

        var track = el('div', 'onboarding-scan-track');
        var bar = el('div', 'onboarding-scan-fill');
        bar.id = 'onboarding-scan-bar';
        var pct = st.totalHosts > 0 ? Math.min(100, Math.round((st.scannedHosts / st.totalHosts) * 100)) : 0;
        bar.style.width = pct + '%';
        track.appendChild(bar);
        surface.appendChild(track);
        appendOnboardingPlayerCards(surface, st.discoveredPlayers, false);
      } else if (st.scanState === 'choose' && st.discoveredPlayers.length > 1) {
        var chooseHead = el('div', 'onboarding-found-row');
        var chooseCopy = st.bluosIp
          ? ('Selected ' + (st.bluosPlayerName || st.bluosIp) + ' (' + st.discoveredPlayers.length + ' players found)')
          : ('Found ' + st.discoveredPlayers.length + ' BluOS players \u2014 choose one:');
        chooseHead.appendChild(el('span', 'onboarding-strong-text', chooseCopy));
        var rescanChoose = el('button', 'btn-onboarding-quiet onboarding-inline-link', 'Re-scan');
        rescanChoose.type = 'button';
        rescanChoose.id = 'btn-onboarding-rescan';
        rescanChoose.addEventListener('click', function () {
          self._runOnboardingLanScan();
        });
        chooseHead.appendChild(rescanChoose);
        surface.appendChild(chooseHead);
        appendOnboardingPlayerCards(surface, st.discoveredPlayers, false);
      } else if (st.scanState === 'found' || trimStr(st.bluosIp)) {
        var foundRow = el('div', 'onboarding-found-row');
        var foundLeft = el('div', 'onboarding-found-info');
        var checkCircle = el('div', 'onboarding-success-circle');
        checkCircle.setAttribute('aria-hidden', 'true');
        var checkIcon = el('span', 'onboarding-check-icon');
        checkIcon.setAttribute('aria-hidden', 'true');
        checkCircle.appendChild(checkIcon);
        foundLeft.appendChild(checkCircle);
        var foundMeta = el('div', '');
        foundMeta.appendChild(el('div', 'onboarding-strong-text', st.bluosPlayerName || 'BluOS Player'));
        foundMeta.appendChild(el('div', 'onboarding-mono-success', (st.bluosIp || st.bluosHostname) + ':' + (st.bluosPort || 11000)));
        foundLeft.appendChild(foundMeta);
        foundRow.appendChild(foundLeft);

        var rescanLink = el('button', 'btn-onboarding-quiet onboarding-inline-link', 'Re-scan');
        rescanLink.type = 'button';
        rescanLink.id = 'btn-onboarding-rescan';
        rescanLink.addEventListener('click', function () {
          self._runOnboardingLanScan();
        });
        foundRow.appendChild(rescanLink);
        surface.appendChild(foundRow);
      } else {
        var retryRow = el('div', 'onboarding-found-row');
        var msg = st.scanState === 'not_found'
          ? 'No player found on this subnet.'
          : 'Ready to scan your subnet.';
        retryRow.appendChild(el('span', 'onboarding-muted-copy', msg));
        var scanBtn = el('button', 'btn-primary', 'Scan LAN');
        scanBtn.type = 'button';
        scanBtn.id = 'btn-onboarding-rescan';
        scanBtn.addEventListener('click', function () {
          self._runOnboardingLanScan();
        });
        retryRow.appendChild(scanBtn);
        surface.appendChild(retryRow);
      }
      wrap.appendChild(surface);

      var manualWrap = el('div', 'onboarding-manual-wrap');
      var manualToggle = buildToggleButton(
        'btn-onboarding-quiet onboarding-manual-toggle',
        'btn-onboarding-toggle-manual',
        'Enter IP or hostname manually',
        st.manualIpOpen
      );
      manualToggle.addEventListener('click', function () {
        st.manualIpOpen = !st.manualIpOpen;
        self._renderOnboardingStepBody();
      });
      manualWrap.appendChild(manualToggle);

      if (st.manualIpOpen) {
        var fields = el('div', 'onboarding-manual-grid');
        var ipGroup = el('div', 'form-group');
        var ipLbl = el('label', 'sr-only', 'BluOS IP');
        ipLbl.setAttribute('for', 'onboarding-bluos-ip');
        var ipInput = el('input', 'onboarding-mono-input');
        ipInput.type = 'text';
        ipInput.id = 'onboarding-bluos-ip';
        ipInput.placeholder = '192.168.1.50';
        ipInput.value = st.bluosIp;
        ipInput.addEventListener('input', function () {
          st.bluosIp = ipInput.value;
          var trimmed = trimStr(st.bluosIp);
          if (trimmed && !/^(\d{1,3}\.){3}\d{1,3}$/.test(trimmed)) {
            self._setOnboardingSaveStatus('Typing IP address \u2014 will save when complete.', '');
            return;
          }
          self._renderOnboardingStepPills();
          self._scheduleOnboardingAutoSave(function () {
            return self._buildOnboardingFullPatch();
          }, 'Player connection saved');
        });
        ipGroup.appendChild(ipLbl);
        ipGroup.appendChild(ipInput);
        fields.appendChild(ipGroup);

        var portGroup = el('div', 'form-group');
        var portLbl = el('label', 'sr-only', 'Port');
        portLbl.setAttribute('for', 'onboarding-bluos-port');
        var portInput = el('input', 'onboarding-mono-input');
        portInput.type = 'number';
        portInput.id = 'onboarding-bluos-port';
        portInput.min = '1';
        portInput.max = '65535';
        portInput.placeholder = '11000';
        portInput.value = String(st.bluosPort || 11000);
        portInput.addEventListener('input', function () {
          st.bluosPort = portInput.value;
          self._scheduleOnboardingAutoSave(function () {
            return self._buildOnboardingFullPatch();
          }, 'Player port saved');
        });
        portGroup.appendChild(portLbl);
        portGroup.appendChild(portInput);
        fields.appendChild(portGroup);

        var hostGroup = el('div', 'form-group');
        var hostLbl = el('label', 'sr-only', 'Hostname Fallback');
        hostLbl.setAttribute('for', 'onboarding-bluos-hostname');
        var hostInput = el('input', 'onboarding-mono-input');
        hostInput.type = 'text';
        hostInput.id = 'onboarding-bluos-hostname';
        hostInput.placeholder = 'nad-amp.local';
        hostInput.value = st.bluosHostname;
        hostInput.addEventListener('input', function () {
          st.bluosHostname = hostInput.value;
          self._renderOnboardingStepPills();
          self._scheduleOnboardingAutoSave(function () {
            return self._buildOnboardingFullPatch();
          }, 'Hostname saved');
        });
        hostGroup.appendChild(hostLbl);
        hostGroup.appendChild(hostInput);
        fields.appendChild(hostGroup);

        manualWrap.appendChild(fields);
      }

      wrap.appendChild(manualWrap);
      container.appendChild(wrap);
    };

    // ------------------------------------------------------------------------
    // Step 2: Google Gemini AI (Cinema Centered)
    // ------------------------------------------------------------------------
    UIManager.prototype._renderStepGemini = function (container) {
      var self = this;
      var st = this._onboardingState;
      var wrap = el('div', 'onboarding-cinema-wrap');

      var head = el('div', 'onboarding-cinema-head');
      head.appendChild(el('h3', 'onboarding-cinema-title', 'Unlock AI Studio Stories'));
      head.appendChild(el('p', 'onboarding-cinema-subtitle', 'Add a free Google Gemini key for grounded recording anecdotes, whispers & blurbs.'));
      wrap.appendChild(head);

      var surface = el('div', 'onboarding-surface');
      var actionRow = el('div', 'onboarding-qr-action-row');
      if (st.isTv || st.isWebOS) {
        actionRow.appendChild(createQrSvgElement(GEMINI_KEY_URL, 'onboarding-qr-svg', 'QR code for aistudio.google.com/apikey'));
      }

      var inputCol = el('div', 'onboarding-qr-input-col');
      if (st.isTv || st.isWebOS) {
        inputCol.appendChild(el('div', 'onboarding-url-text', 'aistudio.google.com/apikey'));
      } else {
        var gemLink = el('a', 'onboarding-url-link', 'aistudio.google.com/apikey \u203A');
        gemLink.href = GEMINI_KEY_URL;
        gemLink.target = '_blank';
        gemLink.rel = 'noopener noreferrer';
        inputCol.appendChild(gemLink);
      }

      var lbl = el('label', 'sr-only', 'Google Gemini API Key');
      lbl.setAttribute('for', 'onboarding-gemini-key');
      var input = el('input', 'onboarding-mono-input');
      input.type = 'text';
      input.id = 'onboarding-gemini-key';
      input.placeholder = 'Paste Gemini API key (AIzaSy...)';
      input.autocomplete = 'off';
      input.setAttribute('autocapitalize', 'none');
      input.setAttribute('autocorrect', 'off');
      input.spellcheck = false;
      input.value = st.geminiApiKey;

      var statusEl = el('span', 'api-key-status');
      statusEl.id = 'onboarding-gemini-status';
      statusEl.setAttribute('role', 'status');
      statusEl.setAttribute('aria-live', 'polite');
      if (st.geminiStatus && st.geminiStatus.message) {
        statusEl.textContent = st.geminiStatus.message;
        if (st.geminiStatus.state === 'checking' || st.geminiStatus.state === 'valid' || st.geminiStatus.state === 'invalid') {
          statusEl.classList.add('is-' + st.geminiStatus.state);
        }
      } else {
        statusEl.textContent = 'Free Google key \u2022 falls back to Wikipedia if skipped';
      }

      input.addEventListener('input', function () {
        st.geminiApiKey = input.value;
        self._verifyOnboardingApiKey('gemini', 700);
        self._scheduleOnboardingAutoSave(function () {
          return { apis: { geminiApiKey: trimStr(st.geminiApiKey) } };
        }, 'Gemini key saved');
      });

      inputCol.appendChild(lbl);
      inputCol.appendChild(input);
      inputCol.appendChild(statusEl);
      actionRow.appendChild(inputCol);
      surface.appendChild(actionRow);

      var thinqFooter = buildThinqFooter(this, st.isWebOS, st.isTizen, st.isAndroidTV);
      if (thinqFooter) {
        surface.appendChild(thinqFooter);
      }

      wrap.appendChild(surface);
      container.appendChild(wrap);
    };

    // ------------------------------------------------------------------------
    // Step 3: ListenBrainz (Cinema Centered)
    // ------------------------------------------------------------------------
    UIManager.prototype._renderStepListenBrainz = function (container) {
      var self = this;
      var st = this._onboardingState;
      var wrap = el('div', 'onboarding-cinema-wrap');

      var head = el('div', 'onboarding-cinema-head');
      head.appendChild(el('h3', 'onboarding-cinema-title', 'Smarter Related Music'));
      head.appendChild(el('p', 'onboarding-cinema-subtitle', 'Unlock personalized ListenBrainz discovery & Explore picks, plus optional TV scrobbling.'));
      wrap.appendChild(head);

      var surface = el('div', 'onboarding-surface');
      var actionRow = el('div', 'onboarding-qr-action-row');
      if (st.isTv || st.isWebOS) {
        actionRow.appendChild(createQrSvgElement(LISTENBRAINZ_TOKEN_URL, 'onboarding-qr-svg', 'QR code for listenbrainz.org/settings'));
      }

      var inputCol = el('div', 'onboarding-qr-input-col');
      if (st.isTv || st.isWebOS) {
        inputCol.appendChild(el('div', 'onboarding-url-text', 'listenbrainz.org/settings'));
      } else {
        var lbLink = el('a', 'onboarding-url-link', 'listenbrainz.org/settings \u203A');
        lbLink.href = LISTENBRAINZ_TOKEN_URL;
        lbLink.target = '_blank';
        lbLink.rel = 'noopener noreferrer';
        inputCol.appendChild(lbLink);
      }

      var lbl = el('label', 'sr-only', 'ListenBrainz User Token');
      lbl.setAttribute('for', 'onboarding-lb-token');
      var input = el('input', 'onboarding-mono-input');
      input.type = 'text';
      input.id = 'onboarding-lb-token';
      input.placeholder = 'Paste ListenBrainz User Token';
      input.autocomplete = 'off';
      input.setAttribute('autocapitalize', 'none');
      input.setAttribute('autocorrect', 'off');
      input.spellcheck = false;
      input.value = st.listenbrainzToken;

      var statusEl = el('span', 'api-key-status');
      statusEl.id = 'onboarding-lb-status';
      statusEl.setAttribute('role', 'status');
      statusEl.setAttribute('aria-live', 'polite');
      if (st.lbStatus && st.lbStatus.message) {
        statusEl.textContent = st.lbStatus.message;
        if (st.lbStatus.state === 'checking' || st.lbStatus.state === 'valid' || st.lbStatus.state === 'invalid') {
          statusEl.classList.add('is-' + st.lbStatus.state);
        }
      } else {
        statusEl.textContent = 'Free open-source token';
      }

      var scrobbleSwitch = buildSwitchLabel(
        'onboarding-lb-scrobble',
        'Also scrobble listens to ListenBrainz',
        '',
        st.enableListenBrainzScrobble,
        !trimStr(st.listenbrainzToken)
      );
      scrobbleSwitch.row.classList.add('onboarding-divider-top');

      input.addEventListener('input', function () {
        st.listenbrainzToken = input.value;
        var hasToken = Boolean(trimStr(st.listenbrainzToken));
        scrobbleSwitch.input.disabled = !hasToken;
        scrobbleSwitch.row.classList.toggle('is-disabled', !hasToken);
        if (!hasToken) {
          st.enableListenBrainzScrobble = false;
          scrobbleSwitch.input.checked = false;
        }
        self._verifyOnboardingApiKey('listenbrainz', 700);
        self._scheduleOnboardingAutoSave(function () {
          return {
            apis: {
              listenbrainzToken: trimStr(st.listenbrainzToken),
              enableListenBrainzScrobble: Boolean(st.enableListenBrainzScrobble && trimStr(st.listenbrainzToken))
            }
          };
        }, 'ListenBrainz settings saved');
      });

      scrobbleSwitch.input.addEventListener('change', function () {
        st.lbScrobbleUserOverrode = true;
        st.enableListenBrainzScrobble = Boolean(scrobbleSwitch.input.checked);
        self._commitOnboardingPatch({
          apis: { enableListenBrainzScrobble: st.enableListenBrainzScrobble }
        }, 'Scrobble preference saved');
      });

      inputCol.appendChild(lbl);
      inputCol.appendChild(input);
      inputCol.appendChild(statusEl);
      actionRow.appendChild(inputCol);
      surface.appendChild(actionRow);
      surface.appendChild(scrobbleSwitch.row);

      var thinqFooter = buildThinqFooter(this, st.isWebOS, st.isTizen, st.isAndroidTV);
      if (thinqFooter) {
        surface.appendChild(thinqFooter);
      }

      wrap.appendChild(surface);
      container.appendChild(wrap);
    };

    // ------------------------------------------------------------------------
    // Step 4 (LG webOS .ipk only): LG Dev Mode Renewal (Cinema Centered)
    // ------------------------------------------------------------------------
    UIManager.prototype._renderStepLgTv = function (container) {
      var self = this;
      var st = this._onboardingState;
      var wrap = el('div', 'onboarding-cinema-wrap is-narrow');

      var head = el('div', 'onboarding-cinema-head');
      head.appendChild(el('h3', 'onboarding-cinema-title', 'Keep TV App Active'));
      head.appendChild(el('p', 'onboarding-cinema-subtitle', 'Auto-renew LG Developer Mode every 24h so your app never expires after 1,000 hours.'));
      wrap.appendChild(head);

      var surface = el('div', 'onboarding-surface');
      var inputGroup = el('div', 'form-group');
      var lbl = el('label', '', '64-char LG Session Token');
      lbl.setAttribute('for', 'onboarding-lg-token');

      var actionRow = el('div', 'onboarding-inline-action-row');
      var input = el('input', 'onboarding-mono-input');
      input.type = 'password';
      input.id = 'onboarding-lg-token';
      input.placeholder = 'Paste 64-char sessionToken';
      input.autocomplete = 'off';
      input.value = st.lgDevSessionToken;

      var testBtn = el('button', 'btn-secondary', 'Test');
      testBtn.type = 'button';
      testBtn.id = 'btn-onboarding-test-lg';
      actionRow.appendChild(input);
      actionRow.appendChild(testBtn);

      var statusEl = el('span', 'api-key-status');
      statusEl.id = 'onboarding-lg-status';
      statusEl.setAttribute('role', 'status');
      statusEl.setAttribute('aria-live', 'polite');
      if (st.lgStatus && st.lgStatus.message) {
        statusEl.textContent = st.lgStatus.message;
        if (st.lgStatus.state === 'checking' || st.lgStatus.state === 'valid' || st.lgStatus.state === 'invalid') {
          statusEl.classList.add('is-' + st.lgStatus.state);
        }
      } else {
        statusEl.textContent = 'From webOS Dev Manager \u203A Info \u203A Session Token';
      }

      input.addEventListener('input', function () {
        st.lgDevSessionToken = input.value;
        self._scheduleOnboardingAutoSave(function () {
          return { webos: { lgDevSessionToken: trimStr(st.lgDevSessionToken) } };
        }, 'LG session token saved');
      });

      testBtn.addEventListener('click', function () {
        var tok = trimStr(st.lgDevSessionToken);
        if (!tok || typeof self._handlers.onRenewWebOS !== 'function') {
          return;
        }
        testBtn.disabled = true;
        st.lgStatus = { state: 'checking', message: 'Testing renewal...' };
        statusEl.textContent = st.lgStatus.message;
        statusEl.classList.remove('is-valid', 'is-invalid');
        statusEl.classList.add('is-checking');

        Promise.resolve(self._handlers.onRenewWebOS(tok))
          .then(function (res) {
            var ok = Boolean(res && res.ok);
            var rawMsg = trimStr(res && res.message);
            var msg;
            if (ok) {
              msg = (!rawMsg || /^(?:gnl|ok|success|none|200|0)$/i.test(rawMsg))
                ? 'Dev Mode session renewed \u2014 auto-renews every 24h'
                : stripStatusSymbolPrefix(rawMsg);
            } else {
              msg = rawMsg ? stripStatusSymbolPrefix(rawMsg) : 'Renewal check failed';
            }
            st.lgStatus = {
              state: ok ? 'valid' : 'invalid',
              message: msg
            };
            statusEl.textContent = st.lgStatus.message;
            statusEl.classList.remove('is-checking', 'is-valid', 'is-invalid');
            statusEl.classList.add(ok ? 'is-valid' : 'is-invalid');
            self._renderOnboardingStepPills();
          })
          .catch(function () {
            st.lgStatus = { state: 'invalid', message: 'Renewal check failed.' };
            statusEl.textContent = st.lgStatus.message;
            statusEl.classList.remove('is-checking', 'is-valid');
            statusEl.classList.add('is-invalid');
          })
          .finally(function () {
            testBtn.disabled = false;
          });
      });

      inputGroup.appendChild(lbl);
      inputGroup.appendChild(actionRow);
      inputGroup.appendChild(statusEl);
      surface.appendChild(inputGroup);

      var thinqFooter = buildThinqFooter(this, st.isWebOS, st.isTizen, st.isAndroidTV);
      if (thinqFooter) {
        surface.appendChild(thinqFooter);
      }

      wrap.appendChild(surface);
      container.appendChild(wrap);
    };

    // ------------------------------------------------------------------------
    // Final Step: Visual Personalization & Summary (Cinema Centered)
    // ------------------------------------------------------------------------
    UIManager.prototype._renderStepReady = function (container) {
      var self = this;
      var st = this._onboardingState;
      var grid = el('div', 'onboarding-style-grid');

      var left = el('div', 'onboarding-col');
      left.appendChild(el('h3', 'onboarding-style-title', 'Make it yours'));

      // Live Mini Now Playing Preview
      var preview = el('div', 'onboarding-mini-player');
      if (st.adaptiveAccentColor) {
        preview.classList.add(st.adaptiveAccentMode === 'legacy' ? 'is-adaptive-legacy' : 'is-adaptive-vibrant');
      }
      var previewTop = el('div', 'onboarding-mini-player-top');
      previewTop.appendChild(el('div', 'onboarding-mini-art', 'ART'));
      var previewMeta = el('div', 'onboarding-mini-meta');
      previewMeta.appendChild(el('div', 'onboarding-mini-track', 'Midnight in Reykjavik'));
      previewMeta.appendChild(el('div', 'onboarding-mini-artist', 'Solstice Quartet'));
      var progTrack = el('div', 'onboarding-mini-progress');
      progTrack.appendChild(el('div', 'onboarding-mini-progress-fill'));
      previewMeta.appendChild(progTrack);
      previewTop.appendChild(previewMeta);
      preview.appendChild(previewTop);

      // Strictly omitted when showControls is false (no replacement text)
      if (st.showControls) {
        var ctrlRow = el('div', 'onboarding-mini-controls');
        ctrlRow.id = 'onboarding-preview-controls';
        ctrlRow.setAttribute('aria-hidden', 'true');

        var miniTransport = el('div', 'onboarding-mini-transport');
        var prevBtn = el('span', 'onboarding-mini-btn');
        var prevSvg = createMiniIconSvg('prev');
        if (prevSvg) {
          prevBtn.appendChild(prevSvg);
        }
        var pauseBtn = el('span', 'onboarding-mini-btn is-primary');
        var pauseSvg = createMiniIconSvg('pause');
        if (pauseSvg) {
          pauseBtn.appendChild(pauseSvg);
        }
        var nextBtn = el('span', 'onboarding-mini-btn');
        var nextSvg = createMiniIconSvg('next');
        if (nextSvg) {
          nextBtn.appendChild(nextSvg);
        }
        miniTransport.appendChild(prevBtn);
        miniTransport.appendChild(pauseBtn);
        miniTransport.appendChild(nextBtn);
        ctrlRow.appendChild(miniTransport);

        var miniVol = el('div', 'onboarding-mini-vol');
        var volDownBtn = el('span', 'onboarding-mini-vol-btn');
        var volDownSvg = createMiniIconSvg('vol-down');
        if (volDownSvg) {
          volDownBtn.appendChild(volDownSvg);
        }
        var volReadout = el('span', 'onboarding-mini-vol-readout');
        volReadout.appendChild(el('span', 'onboarding-mini-vol-label', 'VOL'));
        volReadout.appendChild(el('span', '', '42%'));
        var volUpBtn = el('span', 'onboarding-mini-vol-btn');
        var volUpSvg = createMiniIconSvg('vol-up');
        if (volUpSvg) {
          volUpBtn.appendChild(volUpSvg);
        }
        miniVol.appendChild(volDownBtn);
        miniVol.appendChild(volReadout);
        miniVol.appendChild(volUpBtn);
        ctrlRow.appendChild(miniVol);

        preview.appendChild(ctrlRow);
      }
      left.appendChild(preview);

      var togglesWrap = el('div', 'onboarding-style-toggles');
      var accentBlock = el('div', 'onboarding-accent-block');
      var accentSwitch = buildSwitchLabel(
        'onboarding-adaptive-accent',
        'Adaptive album accent color',
        '',
        st.adaptiveAccentColor,
        false
      );
      accentSwitch.input.addEventListener('change', function () {
        st.adaptiveAccentColor = Boolean(accentSwitch.input.checked);
        self._commitOnboardingPatch({ ui: { adaptiveAccentColor: st.adaptiveAccentColor } }, 'Visual style saved');
        self._renderOnboardingStepBody();
      });
      accentBlock.appendChild(accentSwitch.row);

      if (st.adaptiveAccentColor) {
        var modeRow = el('div', 'onboarding-mode-row');
        var modes = [
          { id: 'vibrant', label: 'Vibrant' },
          { id: 'legacy', label: 'Muted' }
        ];
        var m;
        for (m = 0; m < modes.length; m += 1) {
          (function (mode) {
            var btn = el('button', 'onboarding-mode-btn' + (st.adaptiveAccentMode === mode.id ? ' is-active' : ''), mode.label);
            btn.type = 'button';
            btn.addEventListener('click', function () {
              st.adaptiveAccentMode = mode.id;
              self._commitOnboardingPatch({ ui: { adaptiveAccentMode: st.adaptiveAccentMode } }, 'Color style saved');
              self._renderOnboardingStepBody();
            });
            modeRow.appendChild(btn);
          })(modes[m]);
        }
        accentBlock.appendChild(modeRow);
      }
      togglesWrap.appendChild(accentBlock);

      var controlsSwitch = buildSwitchLabel(
        'onboarding-show-controls',
        'Playback & volume controls',
        '',
        st.showControls,
        false
      );
      controlsSwitch.input.addEventListener('change', function () {
        st.showControls = Boolean(controlsSwitch.input.checked);
        self._commitOnboardingPatch({
          bluos: {
            enablePlaybackControls: st.showControls,
            enableVolumeControls: st.showControls
          }
        }, 'Controls preference saved');
        self._renderOnboardingStepBody();
      });
      togglesWrap.appendChild(controlsSwitch.row);
      left.appendChild(togglesWrap);

      // Right: Calm Summary List inside single surface
      var right = el('div', 'onboarding-col');
      var summarySurface = el('div', 'onboarding-surface onboarding-summary-surface');

      var lbVal = 'Skipped';
      if (st.lbStatus && st.lbStatus.state === 'valid') {
        var handle = st.lbStatus.username ? ('@' + st.lbStatus.username) : 'Active';
        lbVal = st.enableListenBrainzScrobble ? (handle + ' + Scrobble') : handle;
      } else if (trimStr(st.listenbrainzToken)) {
        lbVal = 'Entered';
      }

      var rows = [
        {
          stepId: 'player',
          name: 'BluOS Player',
          ok: Boolean(trimStr(st.bluosIp) || trimStr(st.bluosHostname)),
          val: trimStr(st.bluosIp) || trimStr(st.bluosHostname) || 'Not set'
        },
        {
          stepId: 'gemini',
          name: 'Gemini AI',
          ok: st.geminiStatus && st.geminiStatus.state === 'valid',
          val: (st.geminiStatus && st.geminiStatus.state === 'valid')
            ? 'Active'
            : (trimStr(st.geminiApiKey) ? 'Entered' : 'Wikipedia fallback')
        },
        {
          stepId: 'listenbrainz',
          name: 'ListenBrainz',
          ok: st.lbStatus && st.lbStatus.state === 'valid',
          val: lbVal
        }
      ];
      if (st.isWebOS) {
        rows.push({
          stepId: 'lg-tv',
          name: 'LG Dev Renewal',
          ok: Boolean(trimStr(st.lgDevSessionToken)),
          val: trimStr(st.lgDevSessionToken) ? 'Active' : 'Skipped'
        });
      }

      var r;
      for (r = 0; r < rows.length; r += 1) {
        (function (rowInfo) {
          var rowBtn = el('button', 'onboarding-summary-row');
          rowBtn.type = 'button';
          rowBtn.setAttribute('data-jump-step', rowInfo.stepId);

          var rowLeft = el('div', 'onboarding-summary-left');
          rowLeft.appendChild(el('span', 'onboarding-summary-dot' + (rowInfo.ok ? ' is-ok' : '')));
          rowLeft.appendChild(el('span', 'onboarding-summary-name', rowInfo.name));

          rowBtn.appendChild(rowLeft);
          rowBtn.appendChild(el('span', 'onboarding-summary-val', rowInfo.val + ' \u203A'));
          rowBtn.addEventListener('click', function () {
            var k;
            for (k = 0; k < st.steps.length; k += 1) {
              if (st.steps[k].id === rowInfo.stepId) {
                st.stepIndex = k;
                self._renderOnboardingStep();
                break;
              }
            }
          });
          summarySurface.appendChild(rowBtn);
        })(rows[r]);
      }

      right.appendChild(summarySurface);
      grid.appendChild(left);
      grid.appendChild(right);
      container.appendChild(grid);
    };
  }

  var UIOnboarding = {
    GEMINI_KEY_URL: GEMINI_KEY_URL,
    LISTENBRAINZ_TOKEN_URL: LISTENBRAINZ_TOKEN_URL,
    THINQ_IOS_URL: THINQ_IOS_URL,
    THINQ_ANDROID_URL: THINQ_ANDROID_URL,
    SMARTTHINGS_IOS_URL: SMARTTHINGS_IOS_URL,
    SMARTTHINGS_ANDROID_URL: SMARTTHINGS_ANDROID_URL,
    generateQrMatrix: generateQrMatrix,
    renderQrSvg: renderQrSvg,
    isWebOSAppRuntime: isWebOSAppRuntime,
    isTizenAppRuntime: isTizenAppRuntime,
    isAndroidTVAppRuntime: isAndroidTVAppRuntime,
    getOnboardingSteps: getOnboardingSteps,
    attach: attach
  };

  root.BluOSTV.UIOnboarding = UIOnboarding;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = UIOnboarding;
  }
})(typeof window !== 'undefined' ? window : globalThis);
