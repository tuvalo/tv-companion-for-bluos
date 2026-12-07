/**
 * @fileoverview Standard and multi-timestamp `.lrc` lyric parser and binary-search lookup.
 *
 * Responsibilities:
 * - Parses `[mm:ss.xx]` / `[mm:ss:xxx]` timestamps, `[offset:ms]` tags, and
 *   strips inline enhanced-LRC (`<mm:ss.xx>`) word-level tags.
 * - Provides O(log N) lookup (`getActiveLyricIndex`) for the `200 ms` playback clock.
 *
 * Dependencies: None.
 * Exports: `window.BluOSTV.LrcParser` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  var TIME_TAG_RE = /\[(\d{1,4}):(\d{1,2})(?:[.:](\d+))?\]/g;
  var OFFSET_TAG_RE = /^\[offset\s*:\s*([+-]?\d+(?:\.\d+)?)\s*\]$/i;
  var META_TAG_RE = /^\[[a-zA-Z][a-zA-Z0-9_-]*\s*:.*\]$/;
  var INLINE_ELRC_RE = /<\d{1,4}:\d{1,2}(?:[.:]\d+)?>/g;

  /**
   * Parses an LRC lyric string into sorted timed lines.
   *
   * @param {string} lrcText - Raw LRC text content.
   * @returns {{ offsetMs: number, hasTimestamps: boolean, lines: Array<{ timeSeconds: number, text: string }> }}
   */
  function parseLrc(lrcText) {
    if (typeof lrcText !== 'string' || !lrcText.trim()) {
      return {
        offsetMs: 0,
        hasTimestamps: false,
        lines: []
      };
    }

    var rawLines = lrcText.split(/\r\n|\r|\n/);
    var offsetMs = 0;
    var hasTimestamps = false;
    var rawEntries = [];

    for (var i = 0; i < rawLines.length; i += 1) {
      var trimmed = rawLines[i].trim();
      if (!trimmed) {
        continue;
      }

      var offsetMatch = trimmed.match(OFFSET_TAG_RE);
      if (offsetMatch) {
        var parsedOffset = Math.round(Number(offsetMatch[1]));
        if (Number.isFinite(parsedOffset)) {
          offsetMs = parsedOffset === 0 ? 0 : parsedOffset;
        }
        continue;
      }

      TIME_TAG_RE.lastIndex = 0;
      var matches = [];
      var match;
      while ((match = TIME_TAG_RE.exec(trimmed)) !== null) {
        matches.push(match);
      }

      if (matches.length === 0) {
        continue;
      }

      hasTimestamps = true;
      var text = trimmed
        .replace(TIME_TAG_RE, '')
        .replace(INLINE_ELRC_RE, '')
        .trim();

      for (var j = 0; j < matches.length; j += 1) {
        var m = matches[j];
        var minutes = parseInt(m[1], 10);
        var seconds = parseInt(m[2], 10);
        var fracMs = m[3] ? Math.round(Number('0.' + m[3]) * 1000) : 0;
        var rawMs = (minutes * 60 + seconds) * 1000 + fracMs;
        rawEntries.push({
          rawMs: rawMs,
          text: text
        });
      }
    }

    var lines = rawEntries.map(function (entry) {
      // Per standard LRC convention, positive [offset:+ms] shifts lyrics earlier; negative shifts later.
      var adjustedMs = Math.max(0, entry.rawMs - offsetMs);
      return {
        timeSeconds: adjustedMs / 1000,
        text: entry.text
      };
    });

    lines.sort(function (a, b) {
      return a.timeSeconds - b.timeSeconds;
    });

    return {
      offsetMs: offsetMs,
      hasTimestamps: hasTimestamps,
      lines: lines
    };
  }

  /**
   * Binary search for the latest lyric line whose timeSeconds <= currentSeconds.
   *
   * @param {Array<{ timeSeconds: number, text: string }>} lines - Sorted lyric lines.
   * @param {number} currentSeconds - Current playback position in seconds.
   * @returns {number} Active line index, or -1 if empty or before first line.
   */
  function getActiveLyricIndex(lines, currentSeconds) {
    if (!Array.isArray(lines) || lines.length === 0) {
      return -1;
    }
    if (typeof currentSeconds !== 'number' || !Number.isFinite(currentSeconds)) {
      return -1;
    }
    if (currentSeconds < lines[0].timeSeconds) {
      return -1;
    }

    var low = 0;
    var high = lines.length - 1;
    var result = -1;

    while (low <= high) {
      var mid = (low + high) >>> 1;
      if (lines[mid].timeSeconds <= currentSeconds) {
        result = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    return result;
  }

  var LrcParser = {
    parseLrc: parseLrc,
    getActiveLyricIndex: getActiveLyricIndex
  };

  root.BluOSTV.LrcParser = LrcParser;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = LrcParser;
  }
})(typeof window !== 'undefined' ? window : globalThis);
