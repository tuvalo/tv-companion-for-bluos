/**
 * @fileoverview BluOS HTTP player client, XML parser, LAN subnet scanner, and long-poll loop.
 *
 * Responsibilities:
 * - Parses BluOS `/SyncStatus`, `/Status`, and `/Playlist` XML responses using
 *   browser `DOMParser` with a regex/entity fallback for Node.js tests.
 * - Maintains a resilient `30 s` ETag long-poll loop (`/Status?timeout=30&etag=...`)
 *   paired with a local `200 ms` progress interpolation timer.
 * - Discovers players across `/24` LAN subnets in batches of 25 when IP is unset
 *   or after sustained connection outages (matching player MAC/name).
 * - Dispatches playback (`/Pause`, `/Skip`, `/Back`, `/Play`) and volume commands.
 *
 * Dependencies: Optional `BluOSTV.Config` and `BluOSTV.MockBluOS` (for Demo Mode).
 * Exports: `window.BluOSTV.BluOS` / `module.exports`
 */
(function (root) {
  'use strict';

  var DEFAULT_BACKOFF_DELAYS_MS = [3000, 5000, 15000];
  var DEFAULT_AUTO_SCAN_THRESHOLD_MS = 3000;
  var DEFAULT_LONG_POLL_TIMEOUT_SEC = 30;
  var DEFAULT_PROGRESS_INTERVAL_MS = 200;
  var DEFAULT_EARLY_SYNC_DELAY_MS = 3000;
  var COMMON_ROUTER_SUBNETS = [
    '192.168.1.',
    '192.168.0.',
    '192.168.50.',
    '10.0.0.',
    '192.168.68.',
    '192.168.86.',
    '192.168.2.',
    '192.168.4.',
    '192.168.10.',
    '172.16.0.'
  ];
  var CLOCK_DRIFT_CLAMP_MAX_SEC = 1.5;
  var CLOCK_SOFT_OVERSHOOT_MAX_SEC = 0.25;
  var CLOCK_UPPER_EDGE_SEC = 0.9;
  var CLOCK_MIDPOINT_SEC = 0.5;

  function defaultNowMs() {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  function isPlayingState(state) {
    return state === 'play' || state === 'stream';
  }

  function clampSecs(val, totlen) {
    var num = typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0;
    if (typeof totlen === 'number' && Number.isFinite(totlen) && totlen > 0) {
      return Math.min(num, totlen);
    }
    return num;
  }

  function buildStatusTrackIdentity(status) {
    if (!status) {
      return '';
    }
    var title = typeof status.title === 'string' ? status.title.trim() : '';
    var artist = typeof status.artist === 'string' ? status.artist.trim() : '';
    var album = typeof status.album === 'string' ? status.album.trim() : '';
    if (!title && !artist && !album) {
      return '';
    }
    return [title, artist, album].join('::').toLowerCase();
  }

  // ============================================================================
  // 1. Dual-Environment XML Parsing (DOMParser + Regex Fallback for Node.js)
  // ============================================================================

  function decodeXmlEntities(str) {
    if (typeof str !== 'string') {
      return '';
    }
    return str
      .replace(/&#x([0-9a-fA-F]+);/g, function (_m, hex) {
        var cp = parseInt(hex, 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
      })
      .replace(/&#(\d+);/g, function (_m, dec) {
        var cp = parseInt(dec, 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
      })
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, '\'')
      .replace(/&amp;/g, '&');
  }

  function tryDomParse(xml) {
    if (typeof xml !== 'string' || !xml.trim()) {
      return null;
    }
    if (typeof DOMParser === 'undefined') {
      return null;
    }
    try {
      var parser = new DOMParser();
      var doc = parser.parseFromString(xml, 'application/xml');
      if (!doc) {
        return null;
      }
      var errNodes = doc.getElementsByTagName('parsererror');
      if (errNodes && errNodes.length > 0) {
        return null;
      }
      return doc;
    } catch (_err) {
      return null;
    }
  }

  function findDomElement(doc, tagName) {
    if (!doc) {
      return null;
    }
    var list = doc.getElementsByTagName(tagName);
    if (list && list.length > 0) {
      return list[0];
    }
    var all = doc.getElementsByTagName('*');
    var targetLower = String(tagName).toLowerCase();
    for (var i = 0; i < all.length; i += 1) {
      if (all[i].nodeName && all[i].nodeName.toLowerCase() === targetLower) {
        return all[i];
      }
    }
    return null;
  }

  function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function parseXmlAttributes(xml, tagName, preParsedDoc) {
    if (typeof xml !== 'string' || !tagName) {
      return null;
    }
    var doc = preParsedDoc !== undefined ? preParsedDoc : tryDomParse(xml);
    if (doc) {
      var el = findDomElement(doc, tagName);
      if (!el) {
        return null;
      }
      var domAttrs = {};
      if (el.attributes) {
        for (var i = 0; i < el.attributes.length; i += 1) {
          var attr = el.attributes[i];
          domAttrs[attr.name] = attr.value;
        }
      }
      return domAttrs;
    }

    var tagRe = new RegExp('<' + escapeRegex(tagName) + '(?:\\s+([^>]*?))?\\s*/?>', 'i');
    var match = tagRe.exec(xml);
    if (!match) {
      return null;
    }
    var attrs = {};
    var attrSource = match[1] || '';
    var attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    var attrMatch;
    while ((attrMatch = attrRe.exec(attrSource)) !== null) {
      var rawVal = attrMatch[2] !== undefined ? attrMatch[2] : attrMatch[3];
      attrs[attrMatch[1]] = decodeXmlEntities(rawVal);
    }
    return attrs;
  }

  function parseXmlTagText(xml, tagName, preParsedDoc) {
    if (typeof xml !== 'string' || !tagName) {
      return null;
    }
    var doc = preParsedDoc !== undefined ? preParsedDoc : tryDomParse(xml);
    if (doc) {
      var el = findDomElement(doc, tagName);
      if (!el) {
        return null;
      }
      return el.textContent || '';
    }

    var escaped = escapeRegex(tagName);
    var fullRe = new RegExp(
      '<' + escaped + '(?:\\s+[^>]*)?>([\\s\\S]*?)</' + escaped + '>',
      'i'
    );
    var match = fullRe.exec(xml);
    if (match) {
      var inner = match[1];
      var cdataMatch = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(inner.trim());
      if (cdataMatch) {
        return cdataMatch[1];
      }
      return decodeXmlEntities(inner);
    }

    var selfClosingRe = new RegExp('<' + escaped + '(?:\\s+[^>]*)?/>', 'i');
    if (selfClosingRe.test(xml)) {
      return '';
    }
    return null;
  }

  function parseSyncStatusSlaves(xml, doc) {
    var slaves = [];
    var seen = Object.create(null);
    function pushSlave(rawIp, rawPort) {
      var ip = typeof rawIp === 'string' ? rawIp.trim() : '';
      if (!ip) {
        return;
      }
      var portNum = Number(rawPort);
      var port = (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) ? portNum : 11000;
      var key = ip.toLowerCase() + ':' + port;
      if (seen[key]) {
        return;
      }
      seen[key] = true;
      slaves.push({ ip: ip, port: port });
    }

    if (doc) {
      var slaveEls = doc.getElementsByTagName('slave');
      for (var i = 0; i < slaveEls.length; i += 1) {
        var el = slaveEls[i];
        var ipAttr = el.getAttribute ? (el.getAttribute('id') || el.getAttribute('ip') || '') : '';
        var portAttr = el.getAttribute ? el.getAttribute('port') : '';
        pushSlave(ipAttr, portAttr);
      }
      return slaves;
    }

    var slaveRe = /<slave\b([^>]*?)\/?\s*>/gi;
    var match;
    while ((match = slaveRe.exec(xml)) !== null) {
      var attrSource = match[1] || '';
      var attrs = {};
      var attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      var attrMatch;
      while ((attrMatch = attrRe.exec(attrSource)) !== null) {
        attrs[attrMatch[1]] = decodeXmlEntities(attrMatch[2] !== undefined ? attrMatch[2] : attrMatch[3]);
      }
      pushSlave(attrs.id || attrs.ip || '', attrs.port);
    }
    return slaves;
  }

  function parseSyncStatusXml(xml) {
    var doc = tryDomParse(xml);
    var attrs = parseXmlAttributes(xml, 'SyncStatus', doc);
    if (!attrs) {
      return null;
    }
    var vol = attrs.volume !== undefined && attrs.volume !== '' ? Number(attrs.volume) : null;
    var db = attrs.db !== undefined && attrs.db !== '' ? Number(attrs.db) : null;
    var schema = attrs.schemaVersion !== undefined && attrs.schemaVersion !== ''
      ? Number(attrs.schemaVersion)
      : null;

    return {
      etag: attrs.etag || '',
      id: attrs.id || attrs.mac || '',
      mac: attrs.mac || '',
      name: attrs.name || '',
      model: attrs.model || attrs.modelName || '',
      modelName: attrs.modelName || attrs.model || '',
      brand: attrs.brand || '',
      volume: Number.isFinite(vol) ? vol : null,
      db: Number.isFinite(db) ? db : null,
      mute: attrs.mute === '1' || attrs.mute === 'true',
      group: attrs.group || '',
      master: attrs.master || '',
      slaves: parseSyncStatusSlaves(xml, doc),
      schemaVersion: Number.isFinite(schema) ? schema : null
    };
  }

  var RADIO_PLACEHOLDER_PART_RE = /^(?:unknown|unknown\s+artist|unknown\s+track|unknown\s+song|various|various\s+artists|n\/a|none|null|undefined)$/i;
  var RADIO_URL_RE = /^(?:https?:\/\/|www\.)/i;
  var RADIO_DOMAIN_RE = /\b[\w-]+\.(?:com|org|net|fm|io|co\.uk|co\.il)\b/i;
  var RADIO_PUNCT_ONLY_RE = /^[-\s_.,:;!?|/\\•·]+$/;
  var RADIO_TRACK_DELIM_RE = /\s+(?:-|\u2013|\u2014|\|)\s+/;

  function parseAirableTrackTitle(rawTitle2, stationName) {
    var raw = typeof rawTitle2 === 'string' ? rawTitle2.trim() : '';
    if (!raw) {
      return null;
    }
    if (RADIO_URL_RE.test(raw) || RADIO_DOMAIN_RE.test(raw)) {
      return null;
    }
    var match = RADIO_TRACK_DELIM_RE.exec(raw);
    if (!match) {
      return null;
    }
    var artistPart = raw.slice(0, match.index).trim();
    var titlePart = raw.slice(match.index + match[0].length).trim();
    if (!artistPart || !titlePart) {
      return null;
    }
    if (RADIO_PUNCT_ONLY_RE.test(artistPart) || RADIO_PUNCT_ONLY_RE.test(titlePart)) {
      return null;
    }
    if (RADIO_PLACEHOLDER_PART_RE.test(artistPart) || RADIO_PLACEHOLDER_PART_RE.test(titlePart)) {
      return null;
    }
    var stationLower = typeof stationName === 'string' ? stationName.trim().toLowerCase() : '';
    if (stationLower && (artistPart.toLowerCase() === stationLower || titlePart.toLowerCase() === stationLower)) {
      return null;
    }
    return {
      artist: artistPart,
      title: titlePart
    };
  }

  function parseStatusXml(xml) {
    var doc = tryDomParse(xml);
    var attrs = parseXmlAttributes(xml, 'status', doc);
    if (!attrs) {
      return null;
    }

    var state = (parseXmlTagText(xml, 'state', doc) || '').trim().toLowerCase();
    var title1 = (parseXmlTagText(xml, 'title1', doc) || '').trim();
    var title2 = (parseXmlTagText(xml, 'title2', doc) || '').trim();
    var title3 = (parseXmlTagText(xml, 'title3', doc) || '').trim();
    var nameTag = (parseXmlTagText(xml, 'name', doc) || '').trim();
    var artistTag = (parseXmlTagText(xml, 'artist', doc) || '').trim();
    var albumTag = (parseXmlTagText(xml, 'album', doc) || '').trim();

    function sameMetaText(a, b) {
      return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
    }

    var secsNum = Number(parseXmlTagText(xml, 'secs', doc));
    var totlenNum = Number(parseXmlTagText(xml, 'totlen', doc));
    var serviceName = parseXmlTagText(xml, 'serviceName', doc) || parseXmlTagText(xml, 'service', doc) || '';
    var streamUrl = parseXmlTagText(xml, 'streamUrl', doc) || '';
    var isRadioParadise = /^radio\s*paradise$/i.test(serviceName.trim()) || /^radioparadise:/i.test(streamUrl.trim());
    var isAirableRadio = !isRadioParadise &&
      /^airable:radio:/i.test(streamUrl.trim()) &&
      !(Number.isFinite(totlenNum) && totlenNum > 0) &&
      !artistTag &&
      !albumTag;

    var resolvedTitle;
    var resolvedArtist;
    var resolvedAlbum;
    var station = '';
    var isLiveRadio = false;
    var radioHasTrack = false;
    if (isRadioParadise) {
      resolvedTitle = nameTag || title2 || title1 || '';
      resolvedArtist = artistTag;
      resolvedAlbum = albumTag;
      station = title1;
    } else if (isAirableRadio) {
      isLiveRadio = true;
      station = title1; // Always set for consistency (e.g. "Radio — WXPN", "Radio — גלגלצ")
      var parsedRadio = parseAirableTrackTitle(title2, title1);
      if (parsedRadio) {
        resolvedArtist = parsedRadio.artist;
        resolvedTitle = parsedRadio.title;
        resolvedAlbum = '';
        radioHasTrack = true;
      } else {
        resolvedTitle = title1 || nameTag || '';
        resolvedArtist = title2; // tagline if present (e.g. "Chicago's Classic Hits!"), '' if empty (Galgalatz)
        resolvedAlbum = '';
        radioHasTrack = false;
      }
    } else {
      // Some BluOS services put the artist in <title1> and the track in <name> or <title2>;
      // promote the non-artist field when <title1> duplicates <artist>.
      resolvedTitle = title1 || nameTag || '';
      if (artistTag) {
        if (nameTag && !sameMetaText(nameTag, artistTag) && (!title1 || sameMetaText(title1, artistTag))) {
          resolvedTitle = nameTag;
        } else if (sameMetaText(title1, artistTag) && title2 && !sameMetaText(title2, artistTag)) {
          resolvedTitle = title2;
        }
      }
      resolvedArtist = artistTag || title2 || '';
      resolvedAlbum = albumTag || title3 || '';
    }

    var volRaw = parseXmlTagText(xml, 'volume', doc);
    var volNum = volRaw !== null && volRaw !== '' ? Number(volRaw) : null;
    var dbRaw = parseXmlTagText(xml, 'db', doc);
    if (dbRaw === null || dbRaw === '') {
      var volAttrs = parseXmlAttributes(xml, 'volume', doc);
      dbRaw = volAttrs && volAttrs.db !== undefined ? volAttrs.db : null;
    }
    var dbNum = dbRaw !== null && dbRaw !== '' ? Number(dbRaw) : null;
    var muteRaw = parseXmlTagText(xml, 'mute', doc);
    var canSeekRaw = parseXmlTagText(xml, 'canSeek', doc);
    var canMoveRaw = parseXmlTagText(xml, 'canMovePlayback', doc);
    var songRaw = parseXmlTagText(xml, 'song', doc);
    var songNum = songRaw !== null && songRaw !== '' ? Number(songRaw) : null;

    return {
      etag: attrs.etag || '',
      state: state,
      title: resolvedTitle,
      artist: resolvedArtist,
      album: resolvedAlbum,
      name: nameTag,
      title1: title1,
      title2: title2,
      title3: title3,
      station: station,
      isLiveRadio: isLiveRadio,
      radioHasTrack: radioHasTrack,
      secs: Number.isFinite(secsNum) ? secsNum : 0,
      totlen: Number.isFinite(totlenNum) ? totlenNum : 0,
      image: parseXmlTagText(xml, 'image', doc) || '',
      quality: parseXmlTagText(xml, 'quality', doc) || '',
      streamFormat: (parseXmlTagText(xml, 'streamFormat', doc) || '').trim(),
      service: serviceName,
      year: parseXmlTagText(xml, 'year', doc) || '',
      volume: Number.isFinite(volNum) ? volNum : null,
      db: Number.isFinite(dbNum) ? dbNum : null,
      mute: muteRaw === '1' || muteRaw === 'true',
      group: (parseXmlTagText(xml, 'group', doc) || '').trim(),
      canSeek: canSeekRaw === '1' || canSeekRaw === 'true',
      canMovePlayback: canMoveRaw === '1' || canMoveRaw === 'true',
      song: Number.isFinite(songNum) ? songNum : null,
      streamUrl: streamUrl
    };
  }

  function parsePlaylistXml(xml) {
    if (typeof xml !== 'string' || !xml.trim()) {
      return null;
    }
    var plAttrs = parseXmlAttributes(xml, 'playlist');
    if (!plAttrs) {
      return null;
    }
    var songs = [];
    var doc = tryDomParse(xml);
    if (doc) {
      var songEls = doc.getElementsByTagName('song');
      for (var i = 0; i < songEls.length; i += 1) {
        var el = songEls[i];
        var idAttr = el.getAttribute ? el.getAttribute('id') : '';
        var idNum = idAttr !== '' && idAttr !== null ? Number(idAttr) : null;
        var titleEl = el.getElementsByTagName('title')[0];
        var artEl = el.getElementsByTagName('art')[0] || el.getElementsByTagName('artist')[0];
        var albEl = el.getElementsByTagName('alb')[0] || el.getElementsByTagName('album')[0];
        var fnEl = el.getElementsByTagName('fn')[0];
        var totlenEl = el.getElementsByTagName('totlen')[0] || el.getElementsByTagName('time')[0] || el.getElementsByTagName('length')[0];
        var rawDur = (totlenEl && totlenEl.textContent) || (el.getAttribute && (el.getAttribute('totlen') || el.getAttribute('time') || el.getAttribute('length'))) || '';
        var parsedDur = rawDur !== '' ? Number(rawDur) : NaN;
        songs.push({
          id: Number.isFinite(idNum) ? idNum : i,
          service: (el.getAttribute && el.getAttribute('service')) || '',
          songid: (el.getAttribute && el.getAttribute('songid')) || '',
          artistid: (el.getAttribute && el.getAttribute('artistid')) || '',
          albumid: (el.getAttribute && el.getAttribute('albumid')) || '',
          title: (titleEl && titleEl.textContent ? titleEl.textContent : '').trim(),
          artist: (artEl && artEl.textContent ? artEl.textContent : '').trim(),
          album: (albEl && albEl.textContent ? albEl.textContent : '').trim(),
          fn: (fnEl && fnEl.textContent ? fnEl.textContent : '').trim(),
          totlen: (Number.isFinite(parsedDur) && parsedDur > 0) ? Math.round(parsedDur) : null
        });
      }
    } else {
      var songBlockRe = /<song\b([^>]*)>([\s\S]*?)<\/song>/gi;
      var m;
      var idx = 0;
      while ((m = songBlockRe.exec(xml)) !== null) {
        var blockXml = '<song' + m[1] + '>' + m[2] + '</song>';
        var attrs = parseXmlAttributes(blockXml, 'song') || {};
        var idVal = attrs.id !== undefined && attrs.id !== '' ? Number(attrs.id) : null;
        var rawBlockDur = parseXmlTagText(blockXml, 'totlen') || parseXmlTagText(blockXml, 'time') || parseXmlTagText(blockXml, 'length') || attrs.totlen || attrs.time || attrs.length || '';
        var blockDur = rawBlockDur !== '' ? Number(rawBlockDur) : NaN;
        songs.push({
          id: Number.isFinite(idVal) ? idVal : idx,
          service: attrs.service || '',
          songid: attrs.songid || '',
          artistid: attrs.artistid || '',
          albumid: attrs.albumid || '',
          title: (parseXmlTagText(blockXml, 'title') || '').trim(),
          artist: (parseXmlTagText(blockXml, 'art') || parseXmlTagText(blockXml, 'artist') || '').trim(),
          album: (parseXmlTagText(blockXml, 'alb') || parseXmlTagText(blockXml, 'album') || '').trim(),
          fn: (parseXmlTagText(blockXml, 'fn') || '').trim(),
          totlen: (Number.isFinite(blockDur) && blockDur > 0) ? Math.round(blockDur) : null
        });
        idx += 1;
      }
    }
    var lenNum = plAttrs.length !== undefined && plAttrs.length !== '' ? Number(plAttrs.length) : songs.length;
    return {
      id: plAttrs.id || '',
      name: plAttrs.name || '',
      modified: plAttrs.modified || '',
      length: Number.isFinite(lenNum) ? lenNum : songs.length,
      songs: songs
    };
  }

  function extractIpv4Prefix(host) {
    if (typeof host !== 'string') {
      return null;
    }
    var match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host.trim());
    if (!match) {
      return null;
    }
    for (var i = 1; i <= 4; i += 1) {
      var octet = Number(match[i]);
      if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
        return null;
      }
    }
    return match[1] + '.' + match[2] + '.' + match[3] + '.';
  }

  function resolveBaseFetch(fetchFn) {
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

  function sleepMs(ms, signal) {
    return new Promise(function (resolve) {
      if (signal && signal.aborted) {
        resolve(false);
        return;
      }
      var timerId = null;
      function onAbort() {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        resolve(false);
      }
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      timerId = setTimeout(function () {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        resolve(true);
      }, ms);
      if (timerId && typeof timerId.unref === 'function') {
        timerId.unref();
      }
    });
  }

  // ============================================================================
  // 2. BluOSController: Discovery, Long-Polling & Playback Controls
  // ============================================================================

  /**
   * Manages connection, LAN discovery, ETag long-polling, and playback/volume
   * commands for a BluOS amplifier/streamer (or MockBluOSServer in Demo Mode).
   *
   * @constructor
   * @param {Object} [options]
   */
  function BluOSController(options) {
    var opts = options || {};
    this._getSettings = typeof opts.getSettings === 'function'
      ? opts.getSettings
      : function () {
          return root.BluOSTV && root.BluOSTV.Config
            ? root.BluOSTV.Config.loadSettings()
            : { bluos: { port: 11000, enableAutoSubnetScan: true, enablePlaybackControls: true, enableVolumeControls: true }, demo: { enabled: false } };
        };
    this._saveSettings = typeof opts.saveSettings === 'function'
      ? opts.saveSettings
      : function (partial) {
          return root.BluOSTV && root.BluOSTV.Config
            ? root.BluOSTV.Config.saveSettings(partial)
            : partial;
        };
    this._customFetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : null;
    this._mockServer = opts.mockServer || null;
    this._ownedMockServer = null;
    this._onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : null;
    this._onConnectionState = typeof opts.onConnectionState === 'function' ? opts.onConnectionState : null;
    this._onProgressTick = typeof opts.onProgressTick === 'function' ? opts.onProgressTick : null;
    this._win = opts.win || (typeof window !== 'undefined' ? window : root);

    this._hasCustomBackoff = Array.isArray(opts.backoffDelaysMs) && opts.backoffDelaysMs.length > 0;
    this._backoffDelaysMs = this._hasCustomBackoff
      ? opts.backoffDelaysMs
      : DEFAULT_BACKOFF_DELAYS_MS;
    this._autoScanThresholdMs = typeof opts.autoScanThresholdMs === 'number'
      ? opts.autoScanThresholdMs
      : DEFAULT_AUTO_SCAN_THRESHOLD_MS;
    this._longPollTimeoutSec = typeof opts.longPollTimeoutSec === 'number' && opts.longPollTimeoutSec > 0
      ? opts.longPollTimeoutSec
      : DEFAULT_LONG_POLL_TIMEOUT_SEC;
    this._progressIntervalMs = typeof opts.progressIntervalMs === 'number' && opts.progressIntervalMs > 0
      ? opts.progressIntervalMs
      : DEFAULT_PROGRESS_INTERVAL_MS;
    this._nowMs = typeof opts.nowFn === 'function' ? opts.nowFn : defaultNowMs;
    this._earlySyncDelayMs = typeof opts.earlySyncDelayMs === 'number' && opts.earlySyncDelayMs >= 0
      ? opts.earlySyncDelayMs
      : DEFAULT_EARLY_SYNC_DELAY_MS;

    this._running = false;
    this._stopped = false;
    this._loopController = null;
    this._progressTimer = null;
    this._lastStatus = null;
    this._lastTrackIdentity = '';
    this._anchorSecs = 0;
    this._lastSyncAt = this._nowMs();
    this._currentSecs = 0;
    this._needsEarlyTrackSync = false;
    this._inEarlyTrackSync = false;
    this._activeScan = null;
    this._connectionState = { state: 'idle', message: '' };
  }

  BluOSController.prototype.getMockServer = function () {
    if (this._mockServer) {
      return this._mockServer;
    }
    if (!this._ownedMockServer && root.BluOSTV && root.BluOSTV.MockBluOS) {
      this._ownedMockServer = new root.BluOSTV.MockBluOS.MockBluOSServer();
    }
    return this._ownedMockServer;
  };

  BluOSController.prototype.getActiveFetch = function (settings) {
    var baseFetch = resolveBaseFetch(this._customFetchFn);
    var s = settings || this._safeGetSettings();
    var demoEnabled = Boolean(s && s.demo && s.demo.enabled);

    if (this._mockServer) {
      return this._mockServer.createFetchHandler(baseFetch);
    }
    if (demoEnabled && !this._customFetchFn) {
      var mock = this.getMockServer();
      if (mock) {
        return mock.createFetchHandler(baseFetch);
      }
    }
    return baseFetch;
  };

  BluOSController.prototype._safeGetSettings = function () {
    try {
      return this._getSettings() || {};
    } catch (_err) {
      return {};
    }
  };

  BluOSController.prototype._emitConnectionState = function (next) {
    this._connectionState = next;
    if (this._onConnectionState) {
      try {
        this._onConnectionState(next);
      } catch (_err) {
        // Ignore callback errors
      }
    }
  };

  BluOSController.prototype._reconcilePlaybackClock = function (status, nowMs) {
    var prevStatus = this._lastStatus;
    var prevTrackId = this._lastTrackIdentity;
    var nextTrackId = buildStatusTrackIdentity(status);
    var reportedSecs = (status && typeof status.secs === 'number' && Number.isFinite(status.secs) && status.secs >= 0)
      ? status.secs
      : 0;
    var totlen = (status && typeof status.totlen === 'number' && Number.isFinite(status.totlen) && status.totlen > 0)
      ? status.totlen
      : 0;
    var wasPlaying = Boolean(prevStatus && isPlayingState(prevStatus.state));
    var nowPlaying = Boolean(status && isPlayingState(status.state));
    var sameTrack = Boolean(prevStatus && nextTrackId && nextTrackId === prevTrackId);
    var anchorSecs;

    if (!sameTrack) {
      if (nowPlaying && reportedSecs === 0) {
        anchorSecs = 0;
        this._needsEarlyTrackSync = true;
      } else if (nowPlaying && reportedSecs > 0) {
        anchorSecs = clampSecs(reportedSecs + CLOCK_MIDPOINT_SEC, totlen);
        this._needsEarlyTrackSync = false;
      } else {
        anchorSecs = clampSecs(reportedSecs, totlen);
        this._needsEarlyTrackSync = false;
      }
    } else {
      var est = wasPlaying
        ? clampSecs(this._anchorSecs + Math.max(0, (nowMs - this._lastSyncAt) / 1000), totlen)
        : clampSecs(this._anchorSecs, totlen);

      if (!wasPlaying && nowPlaying && reportedSecs === 0) {
        anchorSecs = 0;
        this._needsEarlyTrackSync = true;
      } else if (est >= reportedSecs && est < reportedSecs + 1) {
        anchorSecs = clampSecs(est, totlen);
      } else if (est < reportedSecs) {
        if ((reportedSecs - est) <= CLOCK_DRIFT_CLAMP_MAX_SEC) {
          anchorSecs = clampSecs(reportedSecs, totlen);
        } else {
          anchorSecs = clampSecs(
            nowPlaying && reportedSecs > 0 ? (reportedSecs + CLOCK_MIDPOINT_SEC) : reportedSecs,
            totlen
          );
        }
      } else {
        var overshoot = est - (reportedSecs + 1);
        if (this._inEarlyTrackSync && overshoot <= CLOCK_DRIFT_CLAMP_MAX_SEC) {
          anchorSecs = clampSecs(
            nowPlaying ? (reportedSecs + CLOCK_MIDPOINT_SEC) : reportedSecs,
            totlen
          );
        } else if (overshoot < CLOCK_SOFT_OVERSHOOT_MAX_SEC) {
          anchorSecs = clampSecs(reportedSecs + CLOCK_UPPER_EDGE_SEC, totlen);
        } else if (overshoot <= CLOCK_DRIFT_CLAMP_MAX_SEC) {
          anchorSecs = clampSecs(
            nowPlaying ? (reportedSecs + CLOCK_MIDPOINT_SEC) : reportedSecs,
            totlen
          );
        } else if (nowPlaying && reportedSecs === 0) {
          anchorSecs = 0;
          this._needsEarlyTrackSync = true;
        } else {
          anchorSecs = clampSecs(
            nowPlaying ? (reportedSecs + CLOCK_MIDPOINT_SEC) : reportedSecs,
            totlen
          );
        }
      }
    }

    this._lastStatus = status;
    this._lastTrackIdentity = nextTrackId;
    this._anchorSecs = anchorSecs;
    this._lastSyncAt = nowMs;
    this._currentSecs = anchorSecs;
  };

  BluOSController.prototype._emitStatus = function (status) {
    this._reconcilePlaybackClock(status, this._nowMs());
    if (this._onStatus) {
      try {
        this._onStatus(status);
      } catch (_err) {
        // Ignore callback errors
      }
    }
  };

  BluOSController.prototype.getDemoPlayers = function () {
    var mock = this.getMockServer();
    if (mock && typeof mock.getDemoPlayers === 'function') {
      return mock.getDemoPlayers();
    }
    return [];
  };

  BluOSController.prototype._resolveEndpointTarget = function (settings) {
    var s = settings || this._safeGetSettings();
    var bluos = s.bluos || {};
    var port = Number(bluos.port) || 11000;
    var demoEnabled = Boolean(s.demo && s.demo.enabled);

    if (demoEnabled) {
      var mockHost = (root.BluOSTV && root.BluOSTV.MockBluOS && root.BluOSTV.MockBluOS.MockBluOSServer.MOCK_HOST) || 'mock-bluos';
      var activeDemoHost = (s.demo && typeof s.demo.activeHost === 'string') ? s.demo.activeHost.trim() : '';
      return {
        demo: true,
        host: activeDemoHost || mockHost,
        port: 11000
      };
    }

    var ip = typeof bluos.ip === 'string' ? bluos.ip.trim() : '';
    var hostname = typeof bluos.hostname === 'string' ? bluos.hostname.trim() : '';
    return {
      demo: false,
      host: ip || hostname,
      port: port
    };
  };

  BluOSController.prototype._resolveArtworkUrl = function (rawImage, host, port) {
    if (!rawImage) {
      return '';
    }
    if (rawImage.charAt(0) === '/') {
      return 'http://' + host + ':' + port + rawImage;
    }
    return rawImage;
  };

  function xhrFetchWithTimeout(url, timeoutMs, parentSignal) {
    return new Promise(function (resolve, reject) {
      if (parentSignal && parentSignal.aborted) {
        var alreadyAborted = new Error('Request aborted');
        alreadyAborted.name = 'AbortError';
        reject(alreadyAborted);
        return;
      }

      var xhr = new XMLHttpRequest();
      var settled = false;

      function cleanup() {
        if (parentSignal && typeof parentSignal.removeEventListener === 'function') {
          parentSignal.removeEventListener('abort', onParentAbort);
        }
      }

      function onParentAbort() {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        try {
          xhr.abort();
        } catch (_err) {
          // Ignore abort errors
        }
        var abortErr = new Error('Request aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      }

      if (parentSignal && typeof parentSignal.addEventListener === 'function') {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }

      xhr.open('GET', url, true);
      if (timeoutMs > 0) {
        xhr.timeout = timeoutMs;
      }

      xhr.onload = function () {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        var body = typeof xhr.responseText === 'string' ? xhr.responseText : '';
        resolve({
          ok: xhr.status >= 200 && xhr.status < 300,
          status: xhr.status,
          statusText: xhr.statusText || '',
          text: function () {
            return Promise.resolve(body);
          }
        });
      };

      xhr.ontimeout = function () {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        try {
          xhr.abort();
        } catch (_err) {
          // Ignore abort errors
        }
        var tErr = new Error('BluOS request timed out after ' + timeoutMs + 'ms');
        tErr.name = 'TimeoutError';
        reject(tErr);
      };

      xhr.onerror = function () {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(new Error('Network error fetching BluOS endpoint'));
      };

      xhr.onabort = function () {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        var abortErr = new Error('Request aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };

      try {
        xhr.send();
      } catch (sendErr) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(sendErr);
        }
      }
    });
  }

  BluOSController.prototype._fetchWithTimeout = async function (url, timeoutMs, parentSignal, settings) {
    var fetchImpl = this.getActiveFetch(settings);
    if (!fetchImpl) {
      throw new Error('Fetch API unavailable');
    }

    var s = settings || this._safeGetSettings();
    var isCustomOrMock = Boolean(
      this._customFetchFn ||
      this._mockServer ||
      (s && s.demo && s.demo.enabled)
    );
    var hasAbortController = typeof AbortController !== 'undefined';

    // Chrome 63 (Samsung Tizen 5.0) lacks AbortController; use XHR so timed-out LAN scan
    // sockets actually abort instead of hanging or exhausting the TV connection pool.
    if (!hasAbortController && !isCustomOrMock) {
      if (typeof XMLHttpRequest !== 'undefined') {
        return xhrFetchWithTimeout(url, timeoutMs, parentSignal);
      }
      var fallbackTimerId = null;
      var fallbackTimedOut = false;
      var racePromise = fetchImpl(url, { method: 'GET' });
      if (timeoutMs > 0) {
        racePromise = Promise.race([
          racePromise,
          new Promise(function (_resolve, reject) {
            fallbackTimerId = setTimeout(function () {
              fallbackTimedOut = true;
              var tErr = new Error('BluOS request timed out after ' + timeoutMs + 'ms');
              tErr.name = 'TimeoutError';
              reject(tErr);
            }, timeoutMs);
            if (fallbackTimerId && typeof fallbackTimerId.unref === 'function') {
              fallbackTimerId.unref();
            }
          })
        ]);
      }
      try {
        return await racePromise;
      } catch (raceErr) {
        if (fallbackTimedOut) {
          throw raceErr;
        }
        throw raceErr;
      } finally {
        if (fallbackTimerId !== null) {
          clearTimeout(fallbackTimerId);
        }
      }
    }

    var controller = hasAbortController ? new AbortController() : null;
    var timedOut = false;
    var timerId = null;

    function abortFromParent() {
      if (controller) {
        controller.abort();
      }
    }

    if (parentSignal) {
      if (parentSignal.aborted) {
        if (controller) {
          controller.abort();
        }
      } else if (typeof parentSignal.addEventListener === 'function') {
        parentSignal.addEventListener('abort', abortFromParent, { once: true });
      }
    }

    if (controller && timeoutMs > 0) {
      timerId = setTimeout(function () {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      if (timerId && typeof timerId.unref === 'function') {
        timerId.unref();
      }
    }

    try {
      var opts = { method: 'GET' };
      if (controller) {
        opts.signal = controller.signal;
      }
      var res = await fetchImpl(url, opts);
      return res;
    } catch (err) {
      if (timedOut) {
        var tErr = new Error('BluOS request timed out after ' + timeoutMs + 'ms');
        tErr.name = 'TimeoutError';
        throw tErr;
      }
      throw err;
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
      if (parentSignal && typeof parentSignal.removeEventListener === 'function') {
        parentSignal.removeEventListener('abort', abortFromParent);
      }
    }
  };

  BluOSController.prototype.verifyPlayer = async function (ip, port, timeoutMs, parentSignal) {
    var targetIp = typeof ip === 'string' ? ip.trim() : '';
    var targetPort = Number(port) || 11000;
    var limitMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 1500;
    if (!targetIp) {
      return null;
    }

    var url = 'http://' + targetIp + ':' + targetPort + '/SyncStatus';
    try {
      var res = await this._fetchWithTimeout(url, limitMs, parentSignal, this._safeGetSettings());
      if (!res || !res.ok) {
        return null;
      }
      var xml = typeof res.text === 'function' ? await res.text() : '';
      var sync = parseSyncStatusXml(xml);
      if (!sync || !sync.mac || !sync.name) {
        return null;
      }
      return {
        ip: targetIp,
        port: targetPort,
        mac: sync.mac,
        name: sync.name,
        model: sync.model,
        modelName: sync.modelName,
        brand: sync.brand,
        group: sync.group,
        master: sync.master,
        slaves: Array.isArray(sync.slaves) ? sync.slaves : [],
        volume: sync.volume,
        mute: sync.mute,
        etag: sync.etag
      };
    } catch (_err) {
      return null;
    }
  };

  BluOSController.prototype.deriveCandidateSubnets = function (settings, win) {
    var s = settings || this._safeGetSettings();
    var targetWin = win || this._win;
    var candidates = [];

    function addPrefix(prefix) {
      if (prefix && candidates.indexOf(prefix) === -1) {
        candidates.push(prefix);
      }
    }

    var savedIp = s && s.bluos && s.bluos.ip ? s.bluos.ip : '';
    addPrefix(extractIpv4Prefix(savedIp));

    var winHost = targetWin && targetWin.location && targetWin.location.hostname
      ? targetWin.location.hostname
      : '';
    addPrefix(extractIpv4Prefix(winHost));

    // On Samsung Tizen TVs, query webapis.network.getIp() to scan the TV's actual /24 first
    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    if (Platform && typeof Platform.getLocalIp === 'function') {
      addPrefix(extractIpv4Prefix(Platform.getLocalIp(targetWin)));
    }

    var defaults = ['192.168.1.', '192.168.0.', '192.168.50.'];
    for (var i = 0; i < defaults.length; i += 1) {
      addPrefix(defaults[i]);
    }

    return candidates;
  };

  BluOSController.prototype.probeGatewaySubnets = async function (subnets, timeoutMs, fetchFn) {
    var list = Array.isArray(subnets) && subnets.length > 0 ? subnets : COMMON_ROUTER_SUBNETS;
    var limitMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 800;
    var activeFetch = typeof fetchFn === 'function' ? fetchFn : resolveBaseFetch(this._customFetchFn);
    if (!activeFetch) {
      return [];
    }

    var nowFn = this._nowMs;
    var probes = list.map(function (prefix) {
      var startAt = nowFn();
      var hasAbort = typeof AbortController !== 'undefined';
      var controller = hasAbort ? new AbortController() : null;
      var timerId = null;
      var opts = { method: 'GET', mode: 'no-cors', redirect: 'manual' };
      if (controller) {
        opts.signal = controller.signal;
      }

      var fetchPromise = Promise.resolve().then(function () {
        return activeFetch('http://' + prefix + '1/', opts);
      }).then(
        function () {
          return { prefix: prefix, ok: true, elapsedMs: Math.max(0, nowFn() - startAt) };
        },
        function () {
          return { prefix: prefix, ok: false, elapsedMs: limitMs };
        }
      );

      var timeoutPromise = new Promise(function (resolve) {
        timerId = setTimeout(function () {
          if (controller) {
            try {
              controller.abort();
            } catch (_err) {
              // Ignore abort errors
            }
          }
          resolve({ prefix: prefix, ok: false, elapsedMs: limitMs });
        }, limitMs);
        if (timerId && typeof timerId.unref === 'function') {
          timerId.unref();
        }
      });

      return Promise.race([fetchPromise, timeoutPromise]).then(function (result) {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        return result;
      });
    });

    try {
      var settled = await Promise.all(probes);
      var winners = [];
      for (var i = 0; i < settled.length; i += 1) {
        if (settled[i] && settled[i].ok) {
          winners.push(settled[i]);
        }
      }
      winners.sort(function (a, b) {
        return a.elapsedMs - b.elapsedMs;
      });
      var out = [];
      for (var j = 0; j < winners.length; j += 1) {
        if (out.indexOf(winners[j].prefix) === -1) {
          out.push(winners[j].prefix);
        }
      }
      return out;
    } catch (_err) {
      return [];
    }
  };

  BluOSController.prototype.resolveCandidateSubnetsAsync = async function (settings, options) {
    var s = settings || this._safeGetSettings();
    var opts = options || {};
    var targetWin = opts.window || this._win;
    var candidates = [];
    var hasConcreteHint = false;

    function addPrefix(prefix, isConcrete) {
      if (prefix && candidates.indexOf(prefix) === -1) {
        candidates.push(prefix);
      }
      if (prefix && isConcrete) {
        hasConcreteHint = true;
      }
    }

    var savedIp = s && s.bluos && s.bluos.ip ? s.bluos.ip : '';
    addPrefix(extractIpv4Prefix(savedIp), true);

    var winHost = targetWin && targetWin.location && targetWin.location.hostname
      ? targetWin.location.hostname
      : '';
    addPrefix(extractIpv4Prefix(winHost), true);

    var Platform = root.BluOSTV && root.BluOSTV.Platform;
    if (Platform && typeof Platform.getLocalIp === 'function') {
      addPrefix(extractIpv4Prefix(Platform.getLocalIp(targetWin)), true);
    }

    if (!hasConcreteHint && Platform && typeof Platform.getLocalSubnetsAsync === 'function') {
      try {
        var detected = await Platform.getLocalSubnetsAsync({
          window: targetWin,
          fetchFn: opts.networkInfoFetchFn,
          isDemo: Boolean(s && s.demo && s.demo.enabled)
        });
        if (Array.isArray(detected)) {
          for (var d = 0; d < detected.length; d += 1) {
            addPrefix(detected[d], true);
          }
        }
      } catch (_errDetect) {
        // Ignore subnet detection errors and fall through to gateway probe
      }
    }

    var isCustomOrMock = Boolean(
      this._customFetchFn ||
      this._mockServer ||
      (s && s.demo && s.demo.enabled)
    );
    if (!hasConcreteHint && !isCustomOrMock && typeof window !== 'undefined') {
      try {
        var probed = await this.probeGatewaySubnets(COMMON_ROUTER_SUBNETS, 800, opts.gatewayFetchFn);
        for (var g = 0; g < probed.length; g += 1) {
          addPrefix(probed[g], true);
        }
      } catch (_errProbe) {
        // Ignore gateway probe errors and fall through to defaults
      }
    }

    var defaults = ['192.168.1.', '192.168.0.', '192.168.50.'];
    for (var i = 0; i < defaults.length; i += 1) {
      addPrefix(defaults[i], false);
    }

    return candidates;
  };

  BluOSController.prototype.probeKnownPlayers = async function (players, options) {
    var opts = options || {};
    var list = Array.isArray(players) ? players : [];
    var timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 1200;
    var signal = opts.signal || null;
    var settings = this._safeGetSettings();
    var self = this;

    return Promise.all(
      list.map(async function (player) {
        var host = (player && (player.host || player.ip)) ? String(player.host || player.ip).trim() : '';
        var port = (player && Number(player.port)) || 11000;
        var base = {
          ip: (player && player.ip) ? String(player.ip).trim() : host,
          host: host,
          port: port,
          mac: (player && player.mac) ? String(player.mac).trim() : '',
          name: (player && player.name) ? String(player.name).trim() : (host || 'BluOS Player'),
          model: (player && (player.model || player.modelName)) ? String(player.model || player.modelName).trim() : '',
          brand: (player && player.brand) ? String(player.brand).trim() : '',
          isActive: Boolean(player && player.isActive),
          online: false,
          state: 'offline',
          title: '',
          artist: '',
          album: '',
          group: '',
          master: '',
          volume: null,
          mute: false
        };
        if (!host) {
          return base;
        }

        try {
          var syncUrl = 'http://' + host + ':' + port + '/SyncStatus';
          var statusUrl = 'http://' + host + ':' + port + '/Status';
          var results = await Promise.all([
            self._fetchWithTimeout(syncUrl, timeoutMs, signal, settings),
            self._fetchWithTimeout(statusUrl, timeoutMs, signal, settings).catch(function () { return null; })
          ]);
          var syncRes = results[0];
          var statusRes = results[1];
          if (!syncRes || !syncRes.ok) {
            return base;
          }
          var syncXml = typeof syncRes.text === 'function' ? await syncRes.text() : '';
          var sync = parseSyncStatusXml(syncXml);
          if (!sync) {
            return base;
          }
          base.online = true;
          base.state = 'idle';
          base.mac = sync.mac || base.mac;
          base.name = sync.name || base.name;
          base.model = sync.model || sync.modelName || base.model;
          base.brand = sync.brand || base.brand;
          base.group = sync.group || '';
          base.master = sync.master || '';
          base.volume = sync.volume;
          base.mute = Boolean(sync.mute);

          if (statusRes && statusRes.ok) {
            var statusXml = typeof statusRes.text === 'function' ? await statusRes.text() : '';
            var st = parseStatusXml(statusXml);
            if (st) {
              base.state = st.state || 'idle';
              base.title = st.title || '';
              base.artist = st.artist || '';
              base.album = st.album || '';
              base.group = st.group || base.group;
              if (typeof st.volume === 'number') {
                base.volume = st.volume;
              }
              if (typeof st.mute === 'boolean') {
                base.mute = st.mute;
              }
            }
          }
          return base;
        } catch (_err) {
          return base;
        }
      })
    );
  };

  BluOSController.prototype.scanSubnetForBluOS = function (options) {
    var opts = options || {};
    var settings = this._safeGetSettings();
    var port = Number(opts.port) || (settings.bluos && Number(settings.bluos.port)) || 11000;
    var findAll = Boolean(opts.findAll);
    var autoSave = opts.autoSave !== undefined ? Boolean(opts.autoSave) : !findAll;
    var expectedMac = typeof opts.expectedMac === 'string' ? opts.expectedMac.trim().toLowerCase() : '';
    var expectedName = typeof opts.expectedName === 'string' ? opts.expectedName.trim().toLowerCase() : '';
    var explicitPrefixes = Array.isArray(opts.prefixes) && opts.prefixes.length > 0
      ? opts.prefixes.slice()
      : null;
    var batchSize = typeof opts.batchSize === 'number' && opts.batchSize > 0 ? Math.floor(opts.batchSize) : 24;
    var timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 1500;
    var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    var onPlayerFound = typeof opts.onPlayerFound === 'function' ? opts.onPlayerFound : null;
    var signal = opts.signal || (this._loopController ? this._loopController.signal : null);

    var scanKey = [
      port,
      findAll ? 'all' : 'one',
      autoSave ? 'save' : 'nosave',
      expectedMac,
      expectedName,
      explicitPrefixes ? explicitPrefixes.join(',') : 'auto'
    ].join('|');
    if (this._activeScan && this._activeScan.key === scanKey) {
      if (onProgress) {
        this._activeScan.listeners.push(onProgress);
        if (this._activeScan.lastProgress) {
          try {
            onProgress(this._activeScan.lastProgress);
          } catch (_errReplay) {
            // Ignore progress listener error
          }
        }
      }
      if (onPlayerFound) {
        this._activeScan.playerFoundListeners.push(onPlayerFound);
        for (var fp = 0; fp < this._activeScan.foundPlayers.length; fp += 1) {
          try {
            onPlayerFound(this._activeScan.foundPlayers[fp], this._activeScan.foundPlayers.slice(0, fp + 1));
          } catch (_errReplayPlayer) {
            // Ignore player found listener error
          }
        }
      }
      return this._activeScan.promise;
    }

    var entry = {
      key: scanKey,
      listeners: onProgress ? [onProgress] : [],
      playerFoundListeners: onPlayerFound ? [onPlayerFound] : [],
      foundPlayers: [],
      lastProgress: null,
      promise: null
    };
    var self = this;

    var emitProgress = function (progress) {
      entry.lastProgress = progress;
      for (var i = 0; i < entry.listeners.length; i += 1) {
        try {
          entry.listeners[i](progress);
        } catch (_err) {
          // Ignore progress listener error
        }
      }
    };

    var emitPlayerFound = function (player, allSoFar) {
      entry.foundPlayers = allSoFar.slice();
      for (var i = 0; i < entry.playerFoundListeners.length; i += 1) {
        try {
          entry.playerFoundListeners[i](player, allSoFar.slice());
        } catch (_err) {
          // Ignore listener error
        }
      }
    };

    var resolvePrefixesPromise = explicitPrefixes
      ? Promise.resolve(explicitPrefixes)
      : this.resolveCandidateSubnetsAsync(settings, opts);

    entry.promise = resolvePrefixesPromise.then(function (prefixes) {
      return self._runSubnetScan(
        prefixes,
        port,
        expectedMac,
        expectedName,
        batchSize,
        timeoutMs,
        signal,
        emitProgress,
        {
          findAll: findAll,
          autoSave: autoSave,
          onPlayerFound: emitPlayerFound
        }
      );
    }).then(
      function (result) {
        if (self._activeScan === entry) {
          self._activeScan = null;
        }
        return result;
      },
      function (err) {
        if (self._activeScan === entry) {
          self._activeScan = null;
        }
        throw err;
      }
    );

    this._activeScan = entry;
    return entry.promise;
  };

  BluOSController.prototype._upsertRoster = function (players) {
    var Config = root.BluOSTV && root.BluOSTV.Config;
    var settings = this._safeGetSettings();
    var existing = (settings.bluos && Array.isArray(settings.bluos.knownPlayers))
      ? settings.bluos.knownPlayers
      : [];
    if (Config && typeof Config.upsertKnownPlayers === 'function') {
      return Config.upsertKnownPlayers(existing, players);
    }
    return players.slice();
  };

  BluOSController.prototype._runSubnetScan = async function (
    prefixes,
    port,
    expectedMac,
    expectedName,
    batchSize,
    timeoutMs,
    signal,
    onProgress,
    scanOpts
  ) {
    var opts = scanOpts || {};
    var findAll = Boolean(opts.findAll);
    var autoSave = opts.autoSave !== undefined ? Boolean(opts.autoSave) : !findAll;
    var onPlayerFound = typeof opts.onPlayerFound === 'function' ? opts.onPlayerFound : null;

    var totalHosts = prefixes.length * 254;
    var scannedHosts = 0;
    var nameFallback = null;
    var foundPlayers = [];
    var seenKeys = Object.create(null);
    var self = this;

    for (var p = 0; p < prefixes.length; p += 1) {
      var prefix = prefixes[p];
      var subnetIps = [];
      for (var hostOctet = 1; hostOctet <= 254; hostOctet += 1) {
        subnetIps.push(prefix + hostOctet);
      }

      var foundInThisSubnet = false;

      for (var start = 0; start < subnetIps.length; start += batchSize) {
        if (this._stopped || (signal && signal.aborted)) {
          return null;
        }

        var batch = subnetIps.slice(start, start + batchSize);
        var results = await Promise.all(
          batch.map(function (ip) {
            return self.verifyPlayer(ip, port, timeoutMs, signal);
          })
        );
        if (this._stopped || (signal && signal.aborted)) {
          return null;
        }

        scannedHosts += batch.length;
        var matched = null;

        for (var r = 0; r < results.length; r += 1) {
          var player = results[r];
          if (!player) {
            continue;
          }

          if (findAll) {
            var pKey = player.mac
              ? ('mac:' + player.mac.trim().toLowerCase())
              : ('addr:' + player.ip.trim().toLowerCase() + ':' + (player.port || port));
            if (!seenKeys[pKey]) {
              seenKeys[pKey] = true;
              foundPlayers.push(player);
              foundInThisSubnet = true;
              if (onPlayerFound) {
                onPlayerFound(player, foundPlayers.slice());
              }
            }
            continue;
          }

          if (!expectedMac && !expectedName) {
            matched = player;
            break;
          }
          if (expectedMac && player.mac.trim().toLowerCase() === expectedMac) {
            matched = player;
            break;
          }
          if (expectedName && player.name.trim().toLowerCase() === expectedName) {
            if (!expectedMac) {
              matched = player;
              break;
            }
            if (!nameFallback) {
              nameFallback = player;
            }
          }
        }

        if (onProgress) {
          var reportedTotal = (findAll && foundInThisSubnet) ? ((p + 1) * 254) : totalHosts;
          onProgress({
            scannedHosts: scannedHosts,
            totalHosts: reportedTotal,
            currentSubnet: prefix,
            found: findAll ? (foundPlayers[0] || null) : matched,
            foundPlayers: findAll ? foundPlayers.slice() : (matched ? [matched] : [])
          });
        }

        if (!findAll && matched) {
          if (autoSave) {
            this._saveSettings({
              bluos: {
                ip: matched.ip,
                mac: matched.mac,
                playerName: matched.name,
                knownPlayers: this._upsertRoster([matched])
              }
            });
          }
          return matched;
        }
      }

      if (findAll && foundInThisSubnet) {
        break;
      }
    }

    if (findAll) {
      if (autoSave && foundPlayers.length > 0) {
        this._saveSettings({
          bluos: {
            knownPlayers: this._upsertRoster(foundPlayers)
          }
        });
      }
      return foundPlayers;
    }

    if (nameFallback) {
      if (autoSave) {
        this._saveSettings({
          bluos: {
            ip: nameFallback.ip,
            mac: nameFallback.mac,
            playerName: nameFallback.name,
            knownPlayers: this._upsertRoster([nameFallback])
          }
        });
      }
      return nameFallback;
    }

    return null;
  };

  BluOSController.prototype._startProgressClock = function () {
    this._stopProgressClock();
    var self = this;
    this._progressTimer = setInterval(function () {
      if (!self._running || !self._lastStatus) {
        return;
      }
      var st = self._lastStatus.state;
      if (!isPlayingState(st)) {
        return;
      }
      var elapsed = Math.max(0, (self._nowMs() - self._lastSyncAt) / 1000);
      var nextSecs = clampSecs(self._anchorSecs + elapsed, self._lastStatus.totlen);
      self._currentSecs = nextSecs;
      if (self._onProgressTick) {
        try {
          self._onProgressTick(nextSecs, self._lastStatus.totlen, self._lastStatus);
        } catch (_err) {
          // Ignore listener error
        }
      }
    }, this._progressIntervalMs);

    if (this._progressTimer && typeof this._progressTimer.unref === 'function') {
      this._progressTimer.unref();
    }
  };

  BluOSController.prototype._stopProgressClock = function () {
    if (this._progressTimer !== null) {
      clearInterval(this._progressTimer);
      this._progressTimer = null;
    }
  };

  BluOSController.prototype._pollLoop = async function (signal) {
    var backoffIdx = 0;
    var failureStartedAt = null;
    var scanAttemptedInOutage = false;

    while (this._running && !signal.aborted) {
      var settings = this._safeGetSettings();
      var target = this._resolveEndpointTarget(settings);
      var bluos = settings.bluos || {};
      var autoScan = bluos.enableAutoSubnetScan !== false;

      if (!target.host) {
        if (!target.demo && autoScan) {
          this._emitConnectionState({
            state: 'searching',
            message: 'Scanning LAN for BluOS Player...'
          });
          var selfPoll = this;
          var discoveredInitial = await this.scanSubnetForBluOS({
            port: target.port,
            expectedMac: bluos.mac,
            expectedName: bluos.playerName,
            signal: signal,
            onProgress: function (prog) {
              if (!prog || prog.found) {
                return;
              }
              var pct = prog.totalHosts > 0 ? Math.min(99, Math.round((prog.scannedHosts / prog.totalHosts) * 100)) : 0;
              var subnetLabel = prog.currentSubnet ? (prog.currentSubnet + 'x') : '';
              var scanMsg = subnetLabel
                ? ('Scanning LAN (' + subnetLabel + ' \u2022 ' + pct + '%)...')
                : ('Scanning LAN (' + pct + '%)...');
              selfPoll._emitConnectionState({
                state: 'searching',
                message: scanMsg
              });
            }
          });
          if (discoveredInitial) {
            this._emitConnectionState({
              state: 'connecting',
              host: discoveredInitial.ip,
              port: target.port,
              playerName: discoveredInitial.name,
              message: 'Found ' + discoveredInitial.name + ' (' + discoveredInitial.ip + ')...'
            });
            backoffIdx = 0;
            failureStartedAt = null;
            scanAttemptedInOutage = false;
            continue;
          }
        }

        this._emitConnectionState({
          state: 'error',
          reason: autoScan ? 'not_found' : 'unconfigured',
          message: autoScan
            ? 'No BluOS player found \u2014 set IP in Settings (\u2699)'
            : 'No BluOS player configured \u2014 open Settings (\u2699) to set IP'
        });
        var waitNoHost = this._backoffDelaysMs[Math.min(backoffIdx, this._backoffDelaysMs.length - 1)];
        if (!this._hasCustomBackoff && waitNoHost < 15000) {
          waitNoHost = 15000;
        }
        backoffIdx += 1;
        await sleepMs(waitNoHost, signal);
        continue;
      }

      try {
        this._emitConnectionState({
          state: target.demo ? 'demo' : 'connecting',
          host: target.host,
          port: target.port,
          message: target.demo ? 'Connecting to Mock BluOS Player...' : 'Connecting to ' + target.host + '...'
        });

        var syncUrl = 'http://' + target.host + ':' + target.port + '/SyncStatus';
        var syncRes = await this._fetchWithTimeout(syncUrl, 4000, signal, settings);
        if (!syncRes || !syncRes.ok) {
          throw new Error('SyncStatus HTTP ' + (syncRes ? syncRes.status : 'error'));
        }
        var syncXml = await syncRes.text();
        var sync = parseSyncStatusXml(syncXml);
        if (!sync) {
          throw new Error('Invalid SyncStatus XML');
        }

        if (!target.demo) {
          var existingKnown = Array.isArray(bluos.knownPlayers) ? bluos.knownPlayers : [];
          var currentKnownEntry = {
            mac: sync.mac || bluos.mac || '',
            ip: target.host,
            port: target.port,
            name: sync.name || bluos.playerName || '',
            model: sync.model || sync.modelName || '',
            brand: sync.brand || ''
          };
          var hasMatchingKnown = false;
          for (var ki = 0; ki < existingKnown.length; ki += 1) {
            var kp = existingKnown[ki];
            if (kp &&
                ((currentKnownEntry.mac && kp.mac && kp.mac.toLowerCase() === currentKnownEntry.mac.toLowerCase()) ||
                 (!currentKnownEntry.mac && kp.ip === currentKnownEntry.ip && kp.port === currentKnownEntry.port))) {
              if (kp.ip === currentKnownEntry.ip &&
                  kp.name === currentKnownEntry.name &&
                  kp.model === currentKnownEntry.model) {
                hasMatchingKnown = true;
              }
              break;
            }
          }
          var identityChanged = Boolean(
            (sync.mac && bluos.mac !== sync.mac) ||
            (sync.name && bluos.playerName !== sync.name)
          );
          if (identityChanged || !hasMatchingKnown) {
            this._saveSettings({
              bluos: {
                mac: sync.mac || bluos.mac || '',
                playerName: sync.name || bluos.playerName || '',
                knownPlayers: this._upsertRoster([currentKnownEntry])
              }
            });
          }
        }

        var statusUrl = 'http://' + target.host + ':' + target.port + '/Status';
        var statusRes = await this._fetchWithTimeout(statusUrl, 5000, signal, settings);
        if (!statusRes || !statusRes.ok) {
          throw new Error('Status HTTP ' + (statusRes ? statusRes.status : 'error'));
        }
        var statusXml = await statusRes.text();
        var initialStatus = parseStatusXml(statusXml);
        if (!initialStatus) {
          throw new Error('Invalid Status XML');
        }
        initialStatus.image = this._resolveArtworkUrl(initialStatus.image, target.host, target.port);

        backoffIdx = 0;
        failureStartedAt = null;
        scanAttemptedInOutage = false;

        this._emitConnectionState({
          state: target.demo ? 'demo' : 'connected',
          host: target.host,
          port: target.port,
          mac: sync.mac,
          playerName: sync.name,
          brand: sync.brand || '',
          modelName: sync.modelName || sync.model || '',
          group: sync.group || '',
          master: sync.master || '',
          db: sync.db,
          message: target.demo ? 'Demo Mode (' + sync.name + ')' : 'Connected to ' + sync.name
        });
        this._lastStatus = null;
        this._lastTrackIdentity = '';
        this._needsEarlyTrackSync = false;
        this._inEarlyTrackSync = false;
        this._emitStatus(initialStatus);
        this._startProgressClock();

        var currentEtag = initialStatus.etag;
        while (this._running && !signal.aborted) {
          var pollSettings = this._safeGetSettings();
          var currentTarget = this._resolveEndpointTarget(pollSettings);
          if (currentTarget.host !== target.host || currentTarget.port !== target.port || currentTarget.demo !== target.demo) {
            break;
          }

          var pollTimeoutSec = this._longPollTimeoutSec;
          var usingEarlySync = false;
          if (this._needsEarlyTrackSync && this._earlySyncDelayMs > 0) {
            pollTimeoutSec = Math.min(pollTimeoutSec, Math.max(1, Math.round(this._earlySyncDelayMs / 1000)));
            this._needsEarlyTrackSync = false;
            usingEarlySync = true;
          }

          var pollUrl = 'http://' + target.host + ':' + target.port + '/Status?timeout=' +
            encodeURIComponent(String(pollTimeoutSec)) +
            (currentEtag ? '&etag=' + encodeURIComponent(currentEtag) : '');

          var pollStartedAt = this._nowMs();
          var pollRes = await this._fetchWithTimeout(
            pollUrl,
            (pollTimeoutSec + 5) * 1000,
            signal,
            pollSettings
          );
          if (!pollRes || !pollRes.ok) {
            throw new Error('Long-poll HTTP ' + (pollRes ? pollRes.status : 'error'));
          }
          var pollXml = await pollRes.text();
          var nextStatus = parseStatusXml(pollXml);
          if (!nextStatus) {
            throw new Error('Invalid long-poll Status XML');
          }
          nextStatus.image = this._resolveArtworkUrl(nextStatus.image, target.host, target.port);
          var pollElapsed = this._nowMs() - pollStartedAt;
          // Guard against tight spin loops if a player/proxy responds immediately with the same etag.
          var unchangedImmediate = (!nextStatus.etag || nextStatus.etag === currentEtag) && pollElapsed < 100;
          currentEtag = nextStatus.etag;
          this._inEarlyTrackSync = usingEarlySync;
          try {
            this._emitStatus(nextStatus);
          } finally {
            this._inEarlyTrackSync = false;
          }
          if (unchangedImmediate) {
            await sleepMs(100, signal);
          }
        }
      } catch (err) {
        if (!this._running || signal.aborted) {
          break;
        }
        this._stopProgressClock();

        var now = Date.now();
        if (failureStartedAt === null) {
          failureStartedAt = now;
        }
        var outageDuration = now - failureStartedAt;

        if (!target.demo && autoScan && !scanAttemptedInOutage && outageDuration >= this._autoScanThresholdMs) {
          scanAttemptedInOutage = true;
          this._emitConnectionState({
            state: 'searching',
            host: target.host,
            port: target.port,
            message: 'Re-scanning LAN for BluOS Player...'
          });
          var selfOutage = this;
          var rediscovered = await this.scanSubnetForBluOS({
            port: target.port,
            expectedMac: bluos.mac,
            expectedName: bluos.playerName,
            signal: signal,
            onProgress: function (prog) {
              if (!prog || prog.found) {
                return;
              }
              var pct = prog.totalHosts > 0 ? Math.min(99, Math.round((prog.scannedHosts / prog.totalHosts) * 100)) : 0;
              selfOutage._emitConnectionState({
                state: 'searching',
                host: target.host,
                port: target.port,
                message: 'Re-scanning LAN (' + pct + '%)...'
              });
            }
          });
          if (rediscovered) {
            backoffIdx = 0;
            failureStartedAt = null;
            scanAttemptedInOutage = false;
            continue;
          }
        }

        this._emitConnectionState({
          state: 'error',
          host: target.host,
          port: target.port,
          message: err && err.message ? err.message : 'Unable to reach BluOS player'
        });

        var delayMs = this._backoffDelaysMs[Math.min(backoffIdx, this._backoffDelaysMs.length - 1)];
        backoffIdx += 1;
        await sleepMs(delayMs, signal);
      }
    }
  };

  BluOSController.prototype.startPolling = function () {
    this.stop();
    this._running = true;
    this._stopped = false;
    this._loopController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var signal = this._loopController ? this._loopController.signal : { aborted: false };
    this._pollLoop(signal);
  };

  BluOSController.prototype.stop = function () {
    this._running = false;
    this._stopped = true;
    this._needsEarlyTrackSync = false;
    this._inEarlyTrackSync = false;
    this._activeScan = null;
    this._stopProgressClock();
    if (this._loopController) {
      try {
        this._loopController.abort();
      } catch (_err) {
        // Ignore abort errors
      }
      this._loopController = null;
    }
  };

  BluOSController.prototype.reconnect = function () {
    this.startPolling();
  };

  BluOSController.prototype._sendControlCommand = async function (pathWithQuery, controlType) {
    var settings = this._safeGetSettings();
    var bluos = settings.bluos || {};

    if (controlType === 'playback' && bluos.enablePlaybackControls === false) {
      return { ok: false, disabled: true, message: 'Playback controls are disabled in settings' };
    }
    if (controlType === 'volume' && bluos.enableVolumeControls === false) {
      return { ok: false, disabled: true, message: 'Volume controls are disabled in settings' };
    }

    var target = this._resolveEndpointTarget(settings);
    if (!target.host) {
      return { ok: false, message: 'No BluOS player configured' };
    }

    var url = 'http://' + target.host + ':' + target.port + pathWithQuery;
    try {
      var res = await this._fetchWithTimeout(url, 3000, null, settings);
      if (!res || !res.ok) {
        return { ok: false, status: res ? res.status : 0, message: 'BluOS control request failed' };
      }
      var body = typeof res.text === 'function' ? await res.text() : '';
      return { ok: true, status: res.status, body: body };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        message: (err && err.message) ? String(err.message) : 'BluOS control request failed'
      };
    }
  };

  BluOSController.prototype.togglePlayPause = function () {
    return this._sendControlCommand('/Pause?toggle=1', 'playback');
  };

  BluOSController.prototype.nextTrack = function () {
    return this._sendControlCommand('/Skip', 'playback');
  };

  BluOSController.prototype.previousTrack = function () {
    return this._sendControlCommand('/Back', 'playback');
  };

  BluOSController.prototype.seek = function (seconds) {
    var secVal = Math.max(0, Math.floor(Number(seconds) || 0));
    return this._sendControlCommand('/Play?seek=' + encodeURIComponent(String(secVal)), 'playback');
  };

  BluOSController.prototype.playQueueSong = function (songId) {
    if (songId === null || songId === undefined || String(songId).trim() === '') {
      return Promise.resolve({ ok: false, message: 'Invalid queue track id' });
    }
    return this._sendControlCommand('/Play?id=' + encodeURIComponent(String(songId)), 'playback');
  };

  BluOSController.prototype.setVolume = function (level) {
    var num = Number(level);
    if (!Number.isFinite(num)) {
      return Promise.resolve({ ok: false, message: 'Invalid volume level' });
    }
    var clamped = Math.max(0, Math.min(100, Math.round(num)));
    return this._sendControlCommand('/Volume?level=' + encodeURIComponent(String(clamped)), 'volume');
  };

  BluOSController.prototype.setMute = function (muted) {
    return this._sendControlCommand('/Volume?mute=' + (muted ? '1' : '0'), 'volume');
  };

  BluOSController.prototype.getLastStatus = function () {
    return this._lastStatus;
  };

  BluOSController.prototype.getCurrentSecs = function () {
    if (this._running && this._lastStatus && isPlayingState(this._lastStatus.state)) {
      var elapsed = Math.max(0, (this._nowMs() - this._lastSyncAt) / 1000);
      return clampSecs(this._anchorSecs + elapsed, this._lastStatus.totlen);
    }
    return this._currentSecs;
  };

  BluOSController.prototype.getConnectionState = function () {
    return this._connectionState;
  };

  BluOSController.prototype.fetchPlaylistQueue = async function (options) {
    var opts = options || {};
    var settings = this._safeGetSettings();
    var target = this._resolveEndpointTarget(settings);
    if (!target.host) {
      return null;
    }
    var url = 'http://' + target.host + ':' + target.port + '/Playlist';
    try {
      var res = await this._fetchWithTimeout(url, opts.timeoutMs || 3500, opts.signal || null, settings);
      if (!res || !res.ok) {
        return null;
      }
      var xml = typeof res.text === 'function' ? await res.text() : '';
      return parsePlaylistXml(xml);
    } catch (_err) {
      return null;
    }
  };

  var BluOS = {
    COMMON_ROUTER_SUBNETS: COMMON_ROUTER_SUBNETS,
    parseXmlAttributes: parseXmlAttributes,
    parseXmlTagText: parseXmlTagText,
    parseSyncStatusXml: parseSyncStatusXml,
    parseAirableTrackTitle: parseAirableTrackTitle,
    parseStatusXml: parseStatusXml,
    parsePlaylistXml: parsePlaylistXml,
    BluOSController: BluOSController
  };

  root.BluOSTV = root.BluOSTV || {};
  root.BluOSTV.BluOS = BluOS;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = BluOS;
  }
})(typeof window !== 'undefined' ? window : globalThis);
