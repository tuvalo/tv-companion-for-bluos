/**
 * @fileoverview Album-session detection, cross-track story deduplication, and credits delta grouping.
 *
 * Responsibilities:
 * - Detects whether the user is listening to a contiguous album session rather
 *   than a single track, compilation, or mixed shuffle playlist:
 *   - Tier A (`applyPlaylistQueue`): >= 3 consecutive distinct tracks of the same album in BluOS queue.
 *   - Tier B (`onTrackChanged`): >= 45 s (or >= 40% duration) or adjacent release track numbers.
 * - Tracks seen story topics, Showcase whispers, and collaborator crossovers per
 *   album session to prevent repetition across consecutive tracks.
 * - Compares per-track credits against an album-wide baseline (`computeCreditsDelta`)
 *   to highlight Written By, Guests/Track-Specific personnel, and Core Album Lineup.
 *
 * Dependencies: Optional `BluOSTV.Metadata.stripEditionSuffix` and `BluOSTV.DebugLogger`.
 * Exports: `window.BluOSTV.AlbumSession` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  // ============================================================================
  // 1. Identity Normalization, Edition Stripping & Topic Deduplication
  // ============================================================================

  var EDITION_KEYWORD_RE = /\b(?:mix|remix|remaster(?:ed)?|version|edit|edition|deluxe|expanded|anniversary|special|bonus|live|acoustic|demo|instrumental|explicit|clean|mono|stereo|single|album|extended|original|club|radio|reissue|box\s*set)\b/i;
  var PLACEHOLDER_ALBUM_RE = /^(?:unknown|unknown\s+album|untitled|single|album|n\/a|none|null|undefined|<unknown>|\[unknown\]|-+|\?+)$/i;
  var PLACEHOLDER_ARTIST_RE = /^(?:unknown|unknown\s+artist|n\/a|none|null|undefined|artist|no\s+artist|<unknown>|\[unknown\]|-+|\?+)$/i;
  var VARIOUS_ARTIST_RE = /^(?:various|various\s+artists|va)$/i;
  var COMPILATION_ALBUM_RE = /\b(?:greatest\s+hits|best\s+of|the\s+very\s+best|essential|anthology|collection|complete\s+singles|definitive\s+collection|gold\s+hits|number\s+ones)\b/i;
  var EXTERNAL_CONNECT_SERVICE_RE = /(?:tidal\s*connect|spotify\s*connect|airplay|roon|bluetooth)/i;

  var MIN_MEANINGFUL_PLAY_SECS = 45;
  var MIN_MEANINGFUL_PLAY_RATIO = 0.4;
  var MIN_TIER_A_RUN_TRACKS = 3;
  var MAX_TRACKS_HISTORY = 25;
  var MAX_SEEN_TOPICS = 40;

  var STOPWORDS = {
    the: true, a: true, an: true, and: true, or: true, of: true, in: true, on: true,
    at: true, to: true, for: true, with: true, by: true, from: true, as: true, is: true,
    was: true, were: true, are: true, been: true, being: true, be: true,
    have: true, has: true, had: true, did: true, does: true, do: true, not: true, but: true,
    that: true, this: true, these: true, those: true, there: true, here: true,
    his: true, her: true, its: true, their: true, our: true, your: true,
    they: true, them: true, she: true, you: true, who: true, what: true, when: true, where: true,
    which: true, while: true, after: true, before: true, during: true, since: true, until: true,
    through: true, over: true, under: true, between: true, around: true, about: true, into: true,
    also: true, only: true, just: true, more: true, most: true, some: true, such: true,
    than: true, then: true, very: true, well: true, will: true, would: true, could: true, should: true,
    can: true, may: true, might: true, one: true, two: true, three: true, four: true, five: true,
    first: true, later: true, early: true, new: true, made: true, make: true, used: true,
    became: true, known: true, called: true, named: true, including: true, actually: true,
    originally: true, eventually: true, often: true, still: true, even: true, both: true,
    each: true, own: true, same: true, another: true,
    song: true, track: true, album: true, music: true, story: true,
    band: true, group: true, singer: true, artist: true, musician: true,
    record: true, recorded: true, recording: true, studio: true, session: true, sessions: true,
    released: true, release: true, written: true, wrote: true, played: true, playing: true,
    performed: true, produced: true, producer: true, sound: true, sounds: true, version: true,
    lyrics: true, title: true, single: true, hit: true, featured: true, appears: true,
    '\u05E9\u05DC': true, '\u05D0\u05EA': true, '\u05E2\u05DC': true, '\u05E2\u05DD': true,
    '\u05D0\u05DC': true, '\u05DE\u05DF': true, '\u05D4\u05D5\u05D0': true, '\u05D4\u05D9\u05D0': true,
    '\u05D4\u05DD': true, '\u05D4\u05DF': true, '\u05D6\u05D4': true, '\u05D6\u05D0\u05EA': true,
    '\u05D0\u05DC\u05D5': true, '\u05D0\u05E9\u05E8': true, '\u05DB\u05D9': true, '\u05D2\u05DD': true,
    '\u05DC\u05D0': true, '\u05E8\u05E7': true, '\u05E2\u05D5\u05D3': true, '\u05DB\u05DC': true,
    '\u05DB\u05DE\u05D5': true, '\u05D0\u05D1\u05DC': true, '\u05D0\u05D5': true, '\u05D0\u05DD': true,
    '\u05DC\u05D0\u05D7\u05E8': true, '\u05DC\u05E4\u05E0\u05D9': true, '\u05D1\u05D6\u05DE\u05DF': true,
    '\u05DE\u05EA\u05D5\u05DA': true, '\u05D1\u05D9\u05DF': true, '\u05E9\u05D9\u05E8': true,
    '\u05D0\u05DC\u05D1\u05D5\u05DD': true, '\u05E8\u05E6\u05D5\u05E2\u05D4': true, '\u05DC\u05D4\u05E7\u05D4': true,
    '\u05D0\u05DE\u05DF': true, '\u05D4\u05E7\u05DC\u05D8\u05D4': true, '\u05D0\u05D5\u05DC\u05E4\u05DF': true
  };

  function trimStr(val) {
    return typeof val === 'string' ? val.trim() : (val !== null && val !== undefined ? String(val).trim() : '');
  }

  function normalizeText(val) {
    var s = trimStr(val);
    if (!s) {
      return '';
    }
    if (typeof s.normalize === 'function') {
      s = s.normalize('NFKC');
    }
    return s.toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function stripEditionSuffix(rawTitle) {
    if (root.BluOSTV && root.BluOSTV.Metadata && typeof root.BluOSTV.Metadata.stripEditionSuffix === 'function') {
      return root.BluOSTV.Metadata.stripEditionSuffix(rawTitle);
    }
    var title = trimStr(rawTitle);
    if (!title) {
      return '';
    }
    var cur = title;
    for (var pass = 0; pass < 3; pass += 1) {
      var next = cur;
      var parenMatch = next.match(/^(.*?)\s*(?:\(([^()]+)\)|\[([^\[\]]+)\])\s*$/);
      if (parenMatch && trimStr(parenMatch[1])) {
        var inner = trimStr(parenMatch[2] || parenMatch[3]);
        if (EDITION_KEYWORD_RE.test(inner) || /^\d{4}$/.test(inner)) {
          next = trimStr(parenMatch[1]);
        }
      }
      var dashMatch = next.match(/^(.*?)\s+[-–—]\s+([^-–—]+)$/);
      if (dashMatch && trimStr(dashMatch[1]) && EDITION_KEYWORD_RE.test(dashMatch[2])) {
        next = trimStr(dashMatch[1]);
      }
      if (next === cur || !next) {
        break;
      }
      cur = next;
    }
    return cur || title;
  }

  var GENERIC_PERFORMER_TOKENS = {
    orchestra: true,
    choir: true,
    chorus: true,
    ensemble: true,
    band: true,
    quartet: true,
    trio: true,
    duo: true,
    friends: true,
    guests: true,
    various: true,
    'various artists': true,
    unknown: true,
    artist: true
  };

  function normalizeComparisonTokens(val) {
    var s = normalizeText(stripEditionSuffix(val));
    if (!s) {
      return '';
    }
    if (typeof s.normalize === 'function') {
      s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    }
    return s.replace(/[^a-z0-9\u0590-\u05FF]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function extractPrimaryArtistKey(artist) {
    var norm = normalizeText(artist);
    if (!norm) {
      return '';
    }
    var stripped = norm.split(/\s+(?:feat\.?|ft\.?|featuring)\s+/i)[0];
    return normalizeComparisonTokens(stripped).replace(/^the\s+/, '');
  }

  /**
   * Splits a multi-artist credit string into normalized individual performer keys,
   * excluding placeholders and generic ensemble descriptors.
   */
  function extractPerformerKeys(artist) {
    var raw = trimStr(artist);
    if (!raw || isPlaceholderArtist(raw) || VARIOUS_ARTIST_RE.test(raw)) {
      return [];
    }
    var out = [];
    var seen = Object.create(null);

    function addKey(candidate) {
      var key = normalizeComparisonTokens(candidate).replace(/^the\s+/, '').trim();
      if (!key || key.length < 3 || GENERIC_PERFORMER_TOKENS[key] || seen[key]) {
        return;
      }
      seen[key] = true;
      out.push(key);
    }

    var primary = extractPrimaryArtistKey(raw);
    if (primary && primary.length >= 3 && !GENERIC_PERFORMER_TOKENS[primary]) {
      seen[primary] = true;
      out.push(primary);
    }

    var parts = raw.split(/\s*(?:,|;|\/|\+|\u00d7|\u2022|&|\b(?:feat\.?|ft\.?|featuring|with)\b)\s*/i);
    for (var i = 0; i < parts.length; i += 1) {
      addKey(parts[i]);
    }
    return out;
  }

  function hasSharedPerformer(performerSetOrListA, performerListB) {
    if (!performerSetOrListA || !Array.isArray(performerListB) || performerListB.length === 0) {
      return false;
    }
    if (Array.isArray(performerSetOrListA)) {
      if (performerSetOrListA.length === 0) {
        return false;
      }
      for (var i = 0; i < performerListB.length; i += 1) {
        if (performerSetOrListA.indexOf(performerListB[i]) !== -1) {
          return true;
        }
      }
      return false;
    }
    for (var j = 0; j < performerListB.length; j += 1) {
      if (performerSetOrListA[performerListB[j]]) {
        return true;
      }
    }
    return false;
  }

  function normalizeValidAlbumId(rawAlbumId) {
    var s = trimStr(rawAlbumId);
    if (!s || /^(?:0+|null|undefined|none|n\/a|unknown|-+)$/i.test(s)) {
      return '';
    }
    return s.toLowerCase();
  }

  /**
   * Extracts normalized comparison keys for featured artists named in a track title
   * (e.g. "(feat. Jeff Beck)" or "feat. Zakk Wylde & Chad Smith").
   */
  function extractFeaturedArtistKeys(trackTitle) {
    var raw = trimStr(trackTitle);
    var out = Object.create(null);
    if (!raw) {
      return out;
    }
    var chunks = [];
    var parenMatch = raw.match(/(?:\(|\[)\s*(?:feat\.?|ft\.?|featuring|with)\s+([^()[\]]+)(?:\)|\])\s*$/i);
    if (parenMatch && parenMatch[1]) {
      chunks.push(parenMatch[1]);
    } else {
      var inlineMatch = raw.match(/\s+(?:[-\u2013\u2014]\s+)?(?:feat\.?|ft\.?|featuring)\s+(.+)$/i);
      if (inlineMatch && inlineMatch[1]) {
        chunks.push(inlineMatch[1]);
      }
    }
    for (var i = 0; i < chunks.length; i += 1) {
      var fullKey = normalizeComparisonTokens(chunks[i]);
      if (fullKey && fullKey.length >= 3) {
        out[fullKey] = true;
      }
      var parts = chunks[i].split(/\s*(?:,|&|\/|;|\band\b)\s*/i);
      for (var pi = 0; pi < parts.length; pi += 1) {
        var key = normalizeComparisonTokens(parts[pi]);
        if (key && key.length >= 3) {
          out[key] = true;
        }
      }
    }
    return out;
  }

  function isPlaceholderAlbum(album) {
    var s = trimStr(album);
    return !s || PLACEHOLDER_ALBUM_RE.test(s);
  }

  function isPlaceholderArtist(artist) {
    var s = trimStr(artist);
    return !s || PLACEHOLDER_ARTIST_RE.test(s);
  }

  function isCompilationAlbum(album, artist) {
    var base = stripEditionSuffix(album);
    if (VARIOUS_ARTIST_RE.test(trimStr(artist))) {
      return true;
    }
    return COMPILATION_ALBUM_RE.test(trimStr(album)) || COMPILATION_ALBUM_RE.test(base);
  }

  function buildAlbumIdentity(track) {
    var t = track || {};
    var title = trimStr(t.title || t.name || t.title1 || '');
    var artist = trimStr(t.artist || t.artistName || t.title2 || '');
    var rawAlbum = trimStr(t.album || t.albumName || t.title3 || '');
    var baseAlbum = stripEditionSuffix(rawAlbum) || rawAlbum;

    var normTitle = normalizeComparisonTokens(title);
    var normAlbum = normalizeComparisonTokens(baseAlbum);
    var normArtist = extractPrimaryArtistKey(artist);
    var performerKeys = extractPerformerKeys(artist);

    if (isPlaceholderAlbum(rawAlbum) || !normAlbum) {
      return {
        valid: false,
        rejectReason: 'missing_or_placeholder_album',
        title: title,
        artist: artist,
        album: rawAlbum,
        baseAlbum: baseAlbum,
        normTitle: normTitle,
        normAlbum: normAlbum,
        normArtist: normArtist,
        performerKeys: performerKeys,
        albumKey: ''
      };
    }

    if (isPlaceholderArtist(artist) || !normArtist) {
      return {
        valid: false,
        rejectReason: 'missing_or_placeholder_artist',
        title: title,
        artist: artist,
        album: rawAlbum,
        baseAlbum: baseAlbum,
        normTitle: normTitle,
        normAlbum: normAlbum,
        normArtist: normArtist,
        performerKeys: performerKeys,
        albumKey: ''
      };
    }

    if (isCompilationAlbum(rawAlbum, artist)) {
      return {
        valid: false,
        rejectReason: 'compilation_or_greatest_hits_excluded',
        title: title,
        artist: artist,
        album: rawAlbum,
        baseAlbum: baseAlbum,
        normTitle: normTitle,
        normAlbum: normAlbum,
        normArtist: normArtist,
        performerKeys: performerKeys,
        albumKey: ''
      };
    }

    return {
      valid: true,
      rejectReason: '',
      title: title,
      artist: artist,
      album: rawAlbum,
      baseAlbum: baseAlbum,
      normTitle: normTitle,
      normAlbum: normAlbum,
      normArtist: normArtist,
      performerKeys: performerKeys,
      albumKey: normArtist + '::' + normAlbum
    };
  }

  /**
   * Determines whether two valid album identities represent the same album.
   * Requires identical normalized album titles and either exact `albumKey`,
   * a shared performer credit, or (when `allowAlbumIdMatch` is true) matching
   * non-sentinel BluOS `albumid` + `service`.
   */
  function isSameAlbumEntry(anchorId, candidateId, options) {
    if (!anchorId || !candidateId || !anchorId.valid || !candidateId.valid) {
      return false;
    }
    if (anchorId.albumKey && anchorId.albumKey === candidateId.albumKey) {
      return true;
    }
    if (!anchorId.normAlbum || anchorId.normAlbum !== candidateId.normAlbum) {
      return false;
    }
    var opts = options || {};
    var performerSource = opts.accumulatedPerformers || anchorId.performerKeys;
    if (hasSharedPerformer(performerSource, candidateId.performerKeys)) {
      return true;
    }
    if (opts.allowAlbumIdMatch === true) {
      var anchorRaw = opts.anchorRaw || {};
      var candidateRaw = opts.candidateRaw || {};
      var anchorAlbumId = normalizeValidAlbumId(anchorRaw.albumid);
      var candidateAlbumId = normalizeValidAlbumId(candidateRaw.albumid);
      if (anchorAlbumId && candidateAlbumId && anchorAlbumId === candidateAlbumId) {
        var anchorService = normalizeText(anchorRaw.service);
        var candidateService = normalizeText(candidateRaw.service);
        if (!anchorService || !candidateService || anchorService === candidateService) {
          return true;
        }
      }
    }
    return false;
  }

  function normalizeKeywordToken(word) {
    var w = trimStr(word).toLowerCase();
    if (!w) {
      return '';
    }
    if (/^[a-z]{5,}$/.test(w) && !/(?:ss|us|is)$/.test(w)) {
      if (/ies$/.test(w) && w.length >= 6) {
        w = w.slice(0, -3) + 'y';
      } else if (/ing$/.test(w) && w.length >= 7) {
        w = w.slice(0, -3);
      } else if (/ed$/.test(w) && w.length >= 6) {
        w = w.slice(0, -2);
      } else if (/[^sui]s$/.test(w)) {
        w = w.slice(0, -1);
      }
    }
    return w;
  }

  function buildExcludeTokenMap(opts) {
    var map = Object.create(null);
    if (!opts || typeof opts !== 'object') {
      return map;
    }
    var fields = [opts.artist, opts.album];
    for (var f = 0; f < fields.length; f += 1) {
      var raw = trimStr(fields[f]);
      if (!raw) {
        continue;
      }
      var tokens = normalizeComparisonTokens(raw).split(' ');
      for (var t = 0; t < tokens.length; t += 1) {
        var tok = tokens[t];
        if (tok && tok.length >= 3 && !STOPWORDS[tok]) {
          map[tok] = true;
          var stem = normalizeKeywordToken(tok);
          if (stem) {
            map[stem] = true;
          }
        }
      }
    }
    return map;
  }

  function extractTopicKeywords(text, optsOrExclude) {
    var excludeMap = (optsOrExclude && (optsOrExclude.artist || optsOrExclude.album))
      ? buildExcludeTokenMap(optsOrExclude)
      : (optsOrExclude && typeof optsOrExclude === 'object' ? optsOrExclude : null);
    var words = normalizeComparisonTokens(text).split(' ');
    var out = [];
    for (var i = 0; i < words.length; i += 1) {
      var raw = words[i];
      if (!raw || raw.length < 3 || STOPWORDS[raw]) {
        continue;
      }
      var stem = normalizeKeywordToken(raw);
      if (!stem || STOPWORDS[stem]) {
        continue;
      }
      if (excludeMap && (excludeMap[raw] || excludeMap[stem])) {
        continue;
      }
      if (out.indexOf(stem) === -1) {
        out.push(stem);
      }
    }
    return out;
  }

  function normalizeKeywordList(list, excludeMap) {
    var out = [];
    if (!Array.isArray(list)) {
      return out;
    }
    for (var i = 0; i < list.length; i += 1) {
      var raw = trimStr(list[i]).toLowerCase();
      if (!raw || raw.length < 3) {
        continue;
      }
      var stem = normalizeKeywordToken(raw);
      if (!stem) {
        continue;
      }
      if (excludeMap && (excludeMap[raw] || excludeMap[stem])) {
        continue;
      }
      if (out.indexOf(stem) === -1) {
        out.push(stem);
      }
    }
    return out;
  }

  function countKeywordOverlap(listA, listB) {
    var overlap = 0;
    for (var i = 0; i < listA.length; i += 1) {
      if (listB.indexOf(listA[i]) !== -1) {
        overlap += 1;
      }
    }
    return overlap;
  }

  function isTopicSimilar(candidateTitle, candidateBody, seenEntry, opts) {
    if (!seenEntry) {
      return false;
    }
    var candTitleNorm = normalizeComparisonTokens(candidateTitle);
    var seenTitleNorm = seenEntry.normTitle || normalizeComparisonTokens(seenEntry.title);
    if (candTitleNorm && seenTitleNorm && candTitleNorm === seenTitleNorm) {
      return true;
    }
    var excludeMap = buildExcludeTokenMap(opts);

    var seenTitleKw = Array.isArray(seenEntry.titleKeywords)
      ? normalizeKeywordList(seenEntry.titleKeywords, excludeMap)
      : extractTopicKeywords(seenEntry.title || '', excludeMap);
    var candTitleKw = extractTopicKeywords(candidateTitle || '', excludeMap);
    if (seenTitleKw.length >= 2 && candTitleKw.length >= 2) {
      var titleOverlap = countKeywordOverlap(seenTitleKw, candTitleKw);
      if (titleOverlap >= 2 && (titleOverlap / seenTitleKw.length >= 0.6 || titleOverlap / candTitleKw.length >= 0.6)) {
        return true;
      }
    }

    var seenKeywords = Array.isArray(seenEntry.keywords)
      ? normalizeKeywordList(seenEntry.keywords, excludeMap)
      : extractTopicKeywords(seenEntry.title || '', excludeMap);
    if (seenKeywords.length < 2) {
      return false;
    }
    var candKeywords = extractTopicKeywords((candidateTitle || '') + ' ' + (candidateBody || ''), excludeMap);
    if (candKeywords.length === 0) {
      return false;
    }
    var overlap = countKeywordOverlap(seenKeywords, candKeywords);
    var seenCoverage = overlap / seenKeywords.length;
    var candCoverage = overlap / candKeywords.length;
    var unionSize = seenKeywords.length + candKeywords.length - overlap;
    var jaccard = unionSize > 0 ? (overlap / unionSize) : 0;
    return overlap >= 3 && (seenCoverage >= 0.5 || candCoverage >= 0.65 || jaccard >= 0.4);
  }

  function filterUnseenStories(items, seenTopics, opts) {
    var list = Array.isArray(items) ? items : [];
    var seen = Array.isArray(seenTopics) ? seenTopics : [];
    if (list.length === 0 || seen.length === 0) {
      return { kept: list.slice(), filtered: [] };
    }
    var kept = [];
    var filtered = [];
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      if (!item || typeof item !== 'object') {
        continue;
      }
      var matchedSeen = null;
      for (var s = 0; s < seen.length; s += 1) {
        if (isTopicSimilar(item.title || '', item.body || '', seen[s], opts)) {
          matchedSeen = seen[s];
          break;
        }
      }
      if (matchedSeen) {
        filtered.push({
          title: item.title || '',
          matchedSeenTitle: matchedSeen.title || ''
        });
      } else {
        kept.push(item);
      }
    }
    return { kept: kept, filtered: filtered };
  }

  // ============================================================================
  // 2. AlbumSessionTracker State Machine (Tier A Queue & Tier B Sequential)
  // ============================================================================

  /**
   * Tracks active album playback continuity and cross-track deduplication state.
   * @constructor
   */
  function AlbumSessionTracker(options) {
    var opts = options || {};
    this._logger = opts.logger || null;
    this._minMeaningfulPlaySecs = typeof opts.minMeaningfulPlaySecs === 'number' && opts.minMeaningfulPlaySecs >= 0
      ? opts.minMeaningfulPlaySecs
      : MIN_MEANINGFUL_PLAY_SECS;
    this._minMeaningfulPlayRatio = typeof opts.minMeaningfulPlayRatio === 'number' && opts.minMeaningfulPlayRatio >= 0
      ? opts.minMeaningfulPlayRatio
      : MIN_MEANINGFUL_PLAY_RATIO;
    this._minTierARunTracks = typeof opts.minTierARunTracks === 'number' && opts.minTierARunTracks >= 2
      ? opts.minTierARunTracks
      : MIN_TIER_A_RUN_TRACKS;
    this.reset('init');
  }

  AlbumSessionTracker.prototype._logDecision = function (decision, detail) {
    this.lastDecision = {
      decidedAt: new Date().toISOString(),
      active: Boolean(this.active),
      phase: this.phase,
      tier: this.tier,
      reason: decision,
      detail: detail || null
    };
    if (this._logger && typeof this._logger.logDecision === 'function') {
      this._logger.logDecision('albumSession', decision, {
        active: Boolean(this.active),
        phase: this.phase,
        tier: this.tier,
        albumKey: this.albumKey,
        albumName: this.albumName,
        artistName: this.artistName,
        trackIndexInSession: this.trackIndexInSession,
        albumTrackNumber: this.albumTrackNumber,
        albumTotalTracks: this.albumTotalTracks,
        detail: detail || null
      });
    }
  };

  AlbumSessionTracker.prototype.reset = function (reason) {
    this.active = false;
    this.phase = 'idle';
    this.tier = 'none';
    this.albumKey = '';
    this.albumName = '';
    this.artistName = '';
    this._normAlbum = '';
    this._sessionPerformers = Object.create(null);
    this.trackIndexInSession = 0;
    this.albumTrackNumber = null;
    this.albumTotalTracks = null;
    this.tracksPlayed = [];
    this.seenStoryTopics = [];
    this.seenWhisperTopics = [];
    this.seenCreditsTracks = [];
    this.seenCollaborators = [];
    this.albumCreditsBaseline = null;
    this._recordedStoryItemKeys = Object.create(null);
    this._recordedCreditsTrackKeys = Object.create(null);
    this._seenCollaboratorKeys = Object.create(null);
    this._currentTrack = null;
    this._releaseTracklist = null;
    this.lastPlaylistCheck = null;
    this.lastDecision = null;
    if (reason && reason !== 'init') {
      this._logDecision(reason, {});
    }
  };

  AlbumSessionTracker.prototype._addSessionPerformers = function (keys) {
    if (!keys) {
      return;
    }
    if (Array.isArray(keys)) {
      for (var i = 0; i < keys.length; i += 1) {
        if (keys[i]) {
          this._sessionPerformers[keys[i]] = true;
        }
      }
      return;
    }
    if (typeof keys === 'object') {
      var props = Object.keys(keys);
      for (var j = 0; j < props.length; j += 1) {
        if (keys[props[j]]) {
          this._sessionPerformers[props[j]] = true;
        }
      }
    }
  };

  AlbumSessionTracker.prototype._getSessionAlbumIdentity = function () {
    return {
      valid: Boolean(this.albumKey && this._normAlbum),
      albumKey: this.albumKey,
      normAlbum: this._normAlbum,
      performerKeys: Object.keys(this._sessionPerformers || {})
    };
  };

  AlbumSessionTracker.prototype.updatePlaybackProgress = function (secs) {
    if (!this._currentTrack) {
      return;
    }
    var n = Number(secs);
    if (Number.isFinite(n) && n > this._currentTrack.maxSecsObserved) {
      this._currentTrack.maxSecsObserved = n;
    }
  };

  AlbumSessionTracker.prototype._findReleaseTrackNumber = function (normTitle) {
    if (!normTitle || !this._releaseTracklist || !Array.isArray(this._releaseTracklist.tracks)) {
      return null;
    }
    var tracks = this._releaseTracklist.tracks;
    for (var i = 0; i < tracks.length; i += 1) {
      if (tracks[i].normTitle === normTitle) {
        return tracks[i].position;
      }
    }
    return null;
  };

  AlbumSessionTracker.prototype.onTrackChanged = function (status, nowMs) {
    var now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    var st = status || {};
    var id = buildAlbumIdentity(st);
    var duration = typeof st.totlen === 'number' && Number.isFinite(st.totlen) && st.totlen > 0 ? st.totlen : 0;
    var trackKey = [st.title || '', st.artist || '', st.album || ''].join('::').trim().toLowerCase();

    if (!id.valid) {
      this.reset();
      this._logDecision('not_album_' + id.rejectReason, {
        title: id.title,
        artist: id.artist,
        album: id.album,
        service: st.service || ''
      });
      return this.getSnapshot();
    }

    var prev = this._currentTrack;
    var sameSessionAlbum = Boolean(
      prev &&
      isSameAlbumEntry(this._getSessionAlbumIdentity(), id, {
        accumulatedPerformers: this._sessionPerformers,
        allowAlbumIdMatch: false
      })
    );
    if (prev && sameSessionAlbum && prev.normTitle === id.normTitle) {
      this._logDecision('same_track_retriggered_ignored', {
        title: id.title,
        albumKey: this.albumKey || id.albumKey
      });
      return this.getSnapshot();
    }

    var nextEntry = {
      trackKey: trackKey,
      title: id.title,
      normTitle: id.normTitle,
      albumKey: sameSessionAlbum ? this.albumKey : id.albumKey,
      startedAt: now,
      duration: duration,
      maxSecsObserved: typeof st.secs === 'number' && Number.isFinite(st.secs) ? st.secs : 0
    };

    if (!prev || !sameSessionAlbum) {
      this.reset();
      this.phase = 'pending';
      this.albumKey = id.albumKey;
      this.albumName = id.baseAlbum || id.album;
      this.artistName = id.artist;
      this._normAlbum = id.normAlbum;
      this._addSessionPerformers(id.performerKeys);
      this.trackIndexInSession = 1;
      this._currentTrack = nextEntry;
      this.tracksPlayed.push({
        trackKey: trackKey,
        title: id.title,
        normTitle: id.normTitle,
        startedAt: now,
        duration: duration
      });
      this._logDecision('new_album_pending_confirmation', {
        previousAlbumKey: prev ? prev.albumKey : '',
        newAlbumKey: id.albumKey,
        title: id.title,
        service: st.service || '',
        canMovePlayback: st.canMovePlayback !== false
      });
      return this.getSnapshot();
    }

    this._addSessionPerformers(id.performerKeys);

    var wallElapsedSec = Math.max(0, (now - prev.startedAt) / 1000);
    var observedSecs = Math.max(wallElapsedSec, prev.maxSecsObserved || 0);
    var prevDur = prev.duration || 0;
    var ratio = prevDur > 0 ? (observedSecs / prevDur) : 0;
    var meaningfulPlay = observedSecs >= this._minMeaningfulPlaySecs ||
      (prevDur > 0 && ratio >= this._minMeaningfulPlayRatio);

    var prevPos = this._findReleaseTrackNumber(prev.normTitle);
    var curPos = this._findReleaseTrackNumber(id.normTitle);
    var adjacentReleaseTracks = Boolean(prevPos && curPos && curPos === prevPos + 1);

    this._currentTrack = nextEntry;
    this.tracksPlayed.push({
      trackKey: trackKey,
      title: id.title,
      normTitle: id.normTitle,
      startedAt: now,
      duration: duration
    });
    if (this.tracksPlayed.length > MAX_TRACKS_HISTORY) {
      this.tracksPlayed.shift();
    }

    if (curPos) {
      this.albumTrackNumber = curPos;
    } else if (this.albumTrackNumber !== null && this.albumTotalTracks !== null) {
      this.albumTrackNumber = Math.min(this.albumTotalTracks, this.albumTrackNumber + 1);
    }

    if (this.active) {
      this.trackIndexInSession += 1;
      this._logDecision('continued_active_album_session', {
        title: id.title,
        prevTitle: prev.title,
        observedPrevSecs: Math.round(observedSecs),
        prevDuration: prevDur,
        adjacentReleaseTracks: adjacentReleaseTracks
      });
      return this.getSnapshot();
    }

    if (this.phase === 'rejected_single') {
      this._logDecision('remained_rejected_single', { title: id.title });
      return this.getSnapshot();
    }

    if (meaningfulPlay || adjacentReleaseTracks) {
      this.active = true;
      this.phase = 'active';
      this.tier = 'tier_b_sequential';
      this.trackIndexInSession = this.tracksPlayed.length;
      this._logDecision('confirmed_tier_b_sequential', {
        prevTitle: prev.title,
        currentTitle: id.title,
        observedPrevSecs: Math.round(observedSecs),
        prevDuration: prevDur,
        playRatio: Number(ratio.toFixed(2)),
        meaningfulPlay: meaningfulPlay,
        adjacentReleaseTracks: adjacentReleaseTracks,
        service: st.service || ''
      });
    } else {
      this.trackIndexInSession = this.tracksPlayed.length;
      this._logDecision('pending_rapid_skip_not_confirmed', {
        prevTitle: prev.title,
        currentTitle: id.title,
        observedPrevSecs: Math.round(observedSecs),
        prevDuration: prevDur,
        requiredMinSecs: this._minMeaningfulPlaySecs,
        requiredMinRatio: this._minMeaningfulPlayRatio
      });
    }

    return this.getSnapshot();
  };

  /**
   * Locates the currently playing track index inside a BluOS playlist queue,
   * matching first by queue `song` id (or direct index) and then by normalized title/album.
   */
  function findCurrentQueueIndex(songs, statusSongId, statusTitleNorm, albumKey) {
    var currentIdx = -1;
    if (statusSongId !== null) {
      for (var i = 0; i < songs.length; i += 1) {
        if (songs[i] && songs[i].id === statusSongId) {
          currentIdx = i;
          break;
        }
      }
      if (currentIdx === -1 && statusSongId >= 0 && statusSongId < songs.length) {
        currentIdx = statusSongId;
      }
    }

    if (currentIdx === -1 && statusTitleNorm) {
      for (var j = 0; j < songs.length; j += 1) {
        var entryId = buildAlbumIdentity(songs[j]);
        if (entryId.valid && entryId.albumKey === albumKey && entryId.normTitle === statusTitleNorm) {
          currentIdx = j;
          break;
        }
      }
    }

    return currentIdx;
  }

  /**
   * Expands outward from `currentIdx` to measure the contiguous block of tracks
   * belonging to the same album (sharing `albumKey` or a performer on the same album)
   * and counts distinct normalized track titles in that run.
   */
  function measureContiguousAlbumRun(songs, currentIdx, anchorId, seedPerformers) {
    var runPerformers = Object.create(null);
    if (seedPerformers && typeof seedPerformers === 'object') {
      var seedKeys = Array.isArray(seedPerformers) ? seedPerformers : Object.keys(seedPerformers);
      for (var si = 0; si < seedKeys.length; si += 1) {
        if (seedKeys[si] && (Array.isArray(seedPerformers) || seedPerformers[seedKeys[si]])) {
          runPerformers[seedKeys[si]] = true;
        }
      }
    }
    var anchorPerformers = (anchorId && Array.isArray(anchorId.performerKeys)) ? anchorId.performerKeys : [];
    for (var ai = 0; ai < anchorPerformers.length; ai += 1) {
      runPerformers[anchorPerformers[ai]] = true;
    }

    function absorbPerformers(idObj) {
      var pks = (idObj && Array.isArray(idObj.performerKeys)) ? idObj.performerKeys : [];
      for (var pi = 0; pi < pks.length; pi += 1) {
        runPerformers[pks[pi]] = true;
      }
    }

    var startIdx = currentIdx;
    while (startIdx > 0) {
      var prevId = buildAlbumIdentity(songs[startIdx - 1]);
      if (!isSameAlbumEntry(anchorId, prevId, { accumulatedPerformers: runPerformers, allowAlbumIdMatch: false })) {
        break;
      }
      absorbPerformers(prevId);
      startIdx -= 1;
    }

    var endIdx = currentIdx;
    while (endIdx + 1 < songs.length) {
      var nextId = buildAlbumIdentity(songs[endIdx + 1]);
      if (!isSameAlbumEntry(anchorId, nextId, { accumulatedPerformers: runPerformers, allowAlbumIdMatch: false })) {
        break;
      }
      absorbPerformers(nextId);
      endIdx += 1;
    }

    var distinctTitles = Object.create(null);
    var distinctCount = 0;
    for (var k = startIdx; k <= endIdx; k += 1) {
      var runEntryId = buildAlbumIdentity(songs[k]);
      if (runEntryId.normTitle && !distinctTitles[runEntryId.normTitle]) {
        distinctTitles[runEntryId.normTitle] = true;
        distinctCount += 1;
      }
    }

    return {
      startIdx: startIdx,
      endIdx: endIdx,
      distinctCount: distinctCount,
      runLength: (endIdx - startIdx) + 1,
      trackNum: (currentIdx - startIdx) + 1,
      performers: runPerformers
    };
  }

  /**
   * Tier A confirmation: inspects the BluOS `/Playlist` queue for a contiguous
   * run of >= 3 distinct tracks belonging to the current album.
   */
  AlbumSessionTracker.prototype.applyPlaylistQueue = function (playlist, status) {
    var st = status || {};
    var service = trimStr(st.service);
    var songs = playlist && Array.isArray(playlist.songs) ? playlist.songs : [];

    if (!this.albumKey || this.phase === 'idle' || this.phase === 'rejected_single') {
      this.lastPlaylistCheck = { outcome: 'skipped_inactive_album_identity', songCount: songs.length, service: service };
      return this.getSnapshot();
    }

    if (songs.length < this._minTierARunTracks) {
      this.lastPlaylistCheck = {
        outcome: 'tier_a_skipped_insufficient_queue',
        songCount: songs.length,
        service: service,
        externalConnectService: EXTERNAL_CONNECT_SERVICE_RE.test(service)
      };
      this._logDecision('tier_a_skipped_insufficient_queue', this.lastPlaylistCheck);
      return this.getSnapshot();
    }

    var statusId = buildAlbumIdentity(st);
    var statusSongId = typeof st.song === 'number' && Number.isFinite(st.song) ? st.song : null;
    var statusTitleNorm = statusId.normTitle || normalizeComparisonTokens(st.title);
    var currentIdx = findCurrentQueueIndex(songs, statusSongId, statusTitleNorm, statusId.albumKey || this.albumKey);

    if (currentIdx === -1 || !songs[currentIdx]) {
      this.lastPlaylistCheck = {
        outcome: 'tier_a_rejected_current_track_not_in_queue',
        songCount: songs.length,
        statusSongId: statusSongId,
        service: service
      };
      this._logDecision('tier_a_rejected_current_track_not_in_queue', this.lastPlaylistCheck);
      return this.getSnapshot();
    }

    var activeQueueId = buildAlbumIdentity(songs[currentIdx]);
    var anchorMatchesStatus = Boolean(
      activeQueueId.valid &&
      statusId.valid &&
      activeQueueId.albumKey === statusId.albumKey &&
      (!statusTitleNorm || activeQueueId.normTitle === statusTitleNorm)
    );
    var anchorMatchesSession = Boolean(
      anchorMatchesStatus &&
      isSameAlbumEntry(this._getSessionAlbumIdentity(), activeQueueId, {
        accumulatedPerformers: this._sessionPerformers,
        allowAlbumIdMatch: false
      })
    );
    if (!anchorMatchesSession) {
      this.lastPlaylistCheck = {
        outcome: 'tier_a_rejected_stale_or_mismatched_queue',
        service: service,
        statusTitle: st.title || '',
        queueEntryTitle: songs[currentIdx].title || '',
        queueEntryAlbum: songs[currentIdx].album || ''
      };
      this._logDecision('tier_a_rejected_stale_or_mismatched_queue', this.lastPlaylistCheck);
      return this.getSnapshot();
    }

    var run = measureContiguousAlbumRun(songs, currentIdx, activeQueueId, this._sessionPerformers);

    if (run.distinctCount >= this._minTierARunTracks) {
      this._addSessionPerformers(run.performers);
      this.active = true;
      this.phase = 'active';
      this.tier = 'tier_a_playlist';
      this.albumTrackNumber = run.trackNum;
      this.albumTotalTracks = run.runLength;
      this.trackIndexInSession = Math.max(this.trackIndexInSession, run.trackNum);
      this.lastPlaylistCheck = {
        outcome: 'confirmed_tier_a_playlist',
        songCount: songs.length,
        currentIdx: currentIdx,
        runStart: run.startIdx,
        runEnd: run.endIdx,
        runLength: run.runLength,
        distinctCount: run.distinctCount,
        albumTrackNumber: run.trackNum,
        albumTotalTracks: run.runLength,
        atAlbumTail: currentIdx >= run.endIdx - 1,
        service: service
      };
      this._logDecision('confirmed_tier_a_playlist', this.lastPlaylistCheck);
    } else {
      this.lastPlaylistCheck = {
        outcome: 'tier_a_rejected_short_or_mixed_run',
        songCount: songs.length,
        runLength: run.runLength,
        distinctCount: run.distinctCount,
        service: service
      };
      this._logDecision('tier_a_rejected_short_or_mixed_run', this.lastPlaylistCheck);
    }

    return this.getSnapshot();
  };

  AlbumSessionTracker.prototype.applyReleaseMetadata = function (releaseInfo, status) {
    if (!releaseInfo || !this.albumKey) {
      return this.getSnapshot();
    }
    var primaryType = trimStr(releaseInfo.primaryType);
    var rawTracks = Array.isArray(releaseInfo.tracks) ? releaseInfo.tracks : [];
    var trackCount = typeof releaseInfo.trackCount === 'number' && releaseInfo.trackCount > 0
      ? releaseInfo.trackCount
      : rawTracks.length;

    if (rawTracks.length > 0) {
      this._releaseTracklist = {
        primaryType: primaryType,
        tracks: rawTracks.map(function (tr, idx) {
          return {
            position: typeof tr.position === 'number' ? tr.position : (idx + 1),
            title: tr.title || '',
            normTitle: normalizeComparisonTokens(tr.title || '')
          };
        })
      };
    }

    var distinctPlayed = Object.create(null);
    var distinctPlayedCount = 0;
    for (var i = 0; i < this.tracksPlayed.length; i += 1) {
      var nt = this.tracksPlayed[i].normTitle;
      if (nt && !distinctPlayed[nt]) {
        distinctPlayed[nt] = true;
        distinctPlayedCount += 1;
      }
    }

    var isSingleType = /^single$/i.test(primaryType);
    var isTooShortRelease = trackCount > 0 && trackCount < 4;
    if ((isSingleType || isTooShortRelease) && distinctPlayedCount < 3) {
      this.active = false;
      this.phase = 'rejected_single';
      this.tier = 'none';
      this._logDecision('demoted_single_or_short_release', {
        primaryType: primaryType,
        trackCount: trackCount,
        distinctPlayedCount: distinctPlayedCount
      });
      return this.getSnapshot();
    }

    if (trackCount > 0 && this.albumTotalTracks === null) {
      this.albumTotalTracks = trackCount;
    }
    var st = status || this._currentTrack || {};
    var curNorm = normalizeComparisonTokens(st.title || '');
    var explicitTrackNumber = typeof releaseInfo.trackNumber === 'number' && releaseInfo.trackNumber > 0
      ? releaseInfo.trackNumber
      : 0;
    var pos = this._findReleaseTrackNumber(curNorm) || explicitTrackNumber;
    if (pos && this.albumTrackNumber === null) {
      this.albumTrackNumber = (this.albumTotalTracks && pos > this.albumTotalTracks) ? null : pos;
    }
    return this.getSnapshot();
  };

  AlbumSessionTracker.prototype.recordSeenStories = function (trackKey, items) {
    if (!this.albumKey || !trackKey || !Array.isArray(items) || items.length === 0) {
      return 0;
    }
    var excludeOpts = { artist: this.artistName, album: this.albumName };
    var added = 0;
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      if (!item || !trimStr(item.title)) {
        continue;
      }
      var title = trimStr(item.title);
      var normTitle = normalizeComparisonTokens(title);
      var itemRecordKey = trackKey + '::' + (normTitle || ('idx_' + i));
      if (this._recordedStoryItemKeys[itemRecordKey]) {
        continue;
      }
      this._recordedStoryItemKeys[itemRecordKey] = true;
      var duplicate = false;
      for (var s = 0; s < this.seenStoryTopics.length; s += 1) {
        if (this.seenStoryTopics[s].normTitle === normTitle) {
          duplicate = true;
          break;
        }
      }
      if (!duplicate) {
        this.seenStoryTopics.push({
          title: title,
          normTitle: normTitle,
          category: trimStr(item.category),
          trackKey: trackKey,
          titleKeywords: extractTopicKeywords(title, excludeOpts),
          keywords: extractTopicKeywords(title + ' ' + trimStr(item.body), excludeOpts)
        });
        if (this.seenStoryTopics.length > MAX_SEEN_TOPICS) {
          this.seenStoryTopics.shift();
        }
        added += 1;
      }
    }
    if (added > 0) {
      this._logDecision('recorded_seen_stories', {
        trackKey: trackKey,
        addedCount: added,
        totalSeenTopics: this.seenStoryTopics.length
      });
    }
    return added;
  };

  AlbumSessionTracker.prototype.recordShownWhisper = function (text, scope) {
    if (!this.albumKey) {
      return false;
    }
    var clean = trimStr(text);
    if (!clean) {
      return false;
    }
    var normText = normalizeComparisonTokens(clean);
    for (var s = 0; s < this.seenWhisperTopics.length; s += 1) {
      if (this.seenWhisperTopics[s].normTitle === normText) {
        return false;
      }
    }
    var excludeOpts = { artist: this.artistName, album: this.albumName };
    this.seenWhisperTopics.push({
      title: clean,
      normTitle: normText,
      scope: trimStr(scope) || 'unknown',
      keywords: extractTopicKeywords(clean, excludeOpts)
    });
    if (this.seenWhisperTopics.length > MAX_SEEN_TOPICS) {
      this.seenWhisperTopics.shift();
    }
    return true;
  };

  AlbumSessionTracker.prototype.filterUnseenWhispers = function (items) {
    var list = Array.isArray(items) ? items : [];
    var seen = this.seenWhisperTopics || [];
    if (list.length === 0 || seen.length === 0) {
      return { kept: list.slice(), filtered: [] };
    }
    var excludeOpts = { artist: this.artistName, album: this.albumName };
    var kept = [];
    var filtered = [];
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      var text = typeof item === 'string' ? item : (item && typeof item.text === 'string' ? item.text : '');
      if (!trimStr(text)) {
        continue;
      }
      var matchedSeen = null;
      for (var s = 0; s < seen.length; s += 1) {
        if (isTopicSimilar(text, text, seen[s], excludeOpts)) {
          matchedSeen = seen[s];
          break;
        }
      }
      if (matchedSeen) {
        filtered.push({ text: text, matchedSeen: matchedSeen.title || '' });
      } else {
        kept.push(item);
      }
    }
    return { kept: kept, filtered: filtered };
  };

  function collectMergedCreditsByPerson(buckets) {
    var order = [];
    var byPerson = Object.create(null);
    var cats = ['songwriting', 'performers', 'production', 'other'];
    for (var ci = 0; ci < cats.length; ci += 1) {
      var list = Array.isArray(buckets[cats[ci]]) ? buckets[cats[ci]] : [];
      for (var i = 0; i < list.length; i += 1) {
        var entry = list[i];
        var name = entry && trimStr(entry.name);
        if (!name) continue;
        var pKey = normalizeComparisonTokens(name);
        if (!pKey) continue;
        if (!byPerson[pKey]) {
          byPerson[pKey] = { name: name, roles: [] };
          order.push(byPerson[pKey]);
        }
        var roles = Array.isArray(entry.roles) ? entry.roles : [];
        for (var ri = 0; ri < roles.length; ri += 1) {
          var role = trimStr(roles[ri]);
          if (!role) continue;
          var dup = false;
          var rKey = normalizeComparisonTokens(role);
          for (var ei = 0; ei < byPerson[pKey].roles.length; ei += 1) {
            if (normalizeComparisonTokens(byPerson[pKey].roles[ei]) === rKey) {
              dup = true;
              break;
            }
          }
          if (!dup) {
            byPerson[pKey].roles.push(role);
          }
        }
      }
    }
    return order;
  }

  var COMPOUND_ROLE_ADJECTIVE_TAIL_RE = /\b(?:acoustic|electric|lead|backing|background|harmony|rhythm|solo|additional|classical|steel|upright|double|fretless|grand|tenor|alto|baritone|soprano|\d+[\s-]*string)$/i;

  var ROLE_FAMILY_RULES = [
    { re: /(?:\b(?:bass\s+guitar|electric\s+bass|upright\s+bass|double\s+bass|fretless\s+bass|acoustic\s+bass|synth\s+bass|bass)\b|(?:^|[\s,;/()\-])(?:\u05D1\u05E1|\u05D2\u05D9\u05D8\u05E8\u05EA\s+\u05D1\u05E1)(?=$|[\s,;/()\-]))/i, canonical: 'bass', family: 'bass' },
    { re: /\b(?:drum\s+kit|drum\s+programming|electronic\s+drums|drums?)\b|\u05EA\u05D5\u05E4\u05D9\u05DD/i, canonical: 'drums', family: 'drums' },
    { re: /\b(?:percussion|tambourine|shaker|congas?|bongos?|maracas|timpani|vibraslap)\b|\u05DB\u05DC\u05D9\s+\u05D4\u05E7\u05E9\u05D4/i, canonical: 'percussion', family: 'percussion' },
    { re: /\b(?:lead\s+vocals?|backing\s+vocals?|background\s+vocals?|harmony\s+vocals?|vocals?|vocalist|singing|singer|voice)\b|\u05E9\u05D9\u05E8\u05D4|\u05E7\u05D5\u05DC\u05D5\u05EA|\u05D6\u05DE\u05E8/i, canonical: 'vocals', family: 'vocals' },
    { re: /\b(?:lead\s+guitar|rhythm\s+guitar|electric\s+guitar|acoustic\s+guitar|(?:\d+[\s-]*string\s+)?guitar|slide\s+guitar|guitars?|guitarist)\b|\u05D2\u05D9\u05D8\u05E8\u05D4|\u05D2\u05D9\u05D8\u05E8\u05D5\u05EA/i, canonical: 'guitar', family: 'guitar' },
    { re: /\b(?:piano|grand\s+piano|electric\s+piano|rhodes|wurlitzer|organ|hammond|synthesizer|synth|keyboards?|keys|mellotron|harpsichord|clavinet)\b|\u05E4\u05E1\u05E0\u05EA\u05E8|\u05E7\u05DC\u05D9\u05D3\u05D9\u05DD|\u05E1\u05D9\u05E0\u05EA\u05D9\u05E1\u05D9\u05D9\u05D6\u05E8|\u05D5\u05D5\u05E8\u05DC\u05D9\u05E6\u05E8/i, canonical: 'keyboards', family: 'keyboards' },
    { re: /\b(?:saxophone|sax|tenor\s+sax|alto\s+sax|baritone\s+sax|soprano\s+sax)\b|\u05E1\u05E7\u05E1\u05D5\u05E4\u05D5\u05DF/i, canonical: 'saxophone', family: 'wind' },
    { re: /\b(?:trumpet|trombone|french\s+horn|flugelhorn|cornet|tuba|brass|horns?)\b|\u05D7\u05E6\u05D5\u05E6\u05E8\u05D4|\u05D8\u05E8\u05D5\u05DE\u05D1\u05D5\u05DF|\u05DB\u05DC\u05D9\s+\u05E0\u05E9\u05D9\u05E4\u05D4/i, canonical: 'brass', family: 'brass' },
    { re: /\b(?:flute|clarinet|oboe|bassoon|recorder|woodwind)\b|\u05D7\u05DC\u05D9\u05DC|\u05E7\u05DC\u05E8\u05D9\u05E0\u05D8/i, canonical: 'woodwind', family: 'wind' },
    { re: /\b(?:record\s+producer|executive\s+producer|co-?producer|produced\s+by|producer|production)\b|\u05DE\u05E4\u05D9\u05E7|\u05D4\u05E4\u05E7\u05D4\s+\u05DE\u05D5\u05D6\u05D9\u05E7\u05DC\u05D9\u05EA/i, canonical: 'producer', family: 'producer' },
    { re: /\b(?:string\s+arrangement|horn\s+arrangement|orchestral\s+arrangement|arranger|arranged\s+by|orchestrator|conductor)\b|\u05E2\u05D9\u05D1\u05D5\u05D3|\u05DE\u05E2\u05D1\u05D3/i, canonical: 'arranger', family: 'arranger' },
    { re: /\b(?:violin|viola|cello|strings?|string\s+section|fiddle)\b|\u05DB\u05DC\u05D9\s+\u05E7\u05E9\u05EA|\u05DE\u05D9\u05EA\u05E8\u05D9\u05DD|\u05DB\u05D9\u05E0\u05D5\u05E8|\u05E6'\u05DC\u05D5|\u05D5\u05D9\u05D5\u05DC\u05D4/i, canonical: 'strings', family: 'strings' },
    { re: /\b(?:mixing\s+engineer|re-?recording\s+mixer|mixing)\b|\u05DE\u05D9\u05E7\u05E1/i, canonical: 'mixing', family: 'engineering' },
    { re: /\b(?:mastering\s+engineer|mastering)\b|\u05DE\u05D0\u05E1\u05D8\u05E8\u05D9\u05E0\u05D2/i, canonical: 'mastering', family: 'engineering' },
    { re: /\b(?:recording\s+engineer|audio\s+engineer|sound\s+engineer|assistant\s+engineer|engineer)\b|\u05D8\u05DB\u05E0\u05D0\u05D9|\u05D4\u05E7\u05DC\u05D8\u05D4/i, canonical: 'engineer', family: 'engineering' }
  ];

  var PERFORMER_FAMILIES = {
    vocals: true,
    guitar: true,
    bass: true,
    drums: true,
    percussion: true,
    keyboards: true,
    strings: true,
    brass: true,
    wind: true
  };

  var ARTWORK_CREDIT_ROLE_RE = /\b(?:art\s+direction|art\s+director|artwork|cover\s+art|cover\s+design|cover|graphic\s+design|design|designer|illustration|illustrator|layout|packaging|photography|photographer|photo|sleeve\s+design|sleeve|typography|visuals?)\b|\u05D0\u05D9\u05D5\u05E8|\u05DE\u05D0\u05D9\u05D9\u05E8|\u05E2\u05D9\u05E6\u05D5\u05D1(?:\s+(?:\u05D2\u05E8\u05E4\u05D9|\u05E2\u05D8\u05D9\u05E4\u05D4))?|\u05DE\u05E2\u05E6\u05D1\u05EA?|\u05E6\u05D9\u05DC\u05D5\u05DD|\u05E6\u05DC\u05DD|\u05E2\u05D8\u05D9\u05E4\u05D4|\u05D2\u05E8\u05E4\u05D9\u05E7\u05D4/i;

  /**
   * Splits compound role strings outside parentheses/brackets into distinct role phrases
   * (preserving compound modifiers like "acoustic and electric guitars").
   */
  function splitCompoundRole(roleStr) {
    var src = trimStr(roleStr);
    if (!src) {
      return [];
    }
    var primary = [];
    var buf = '';
    var parenDepth = 0;
    var bracketDepth = 0;
    for (var i = 0; i < src.length; i += 1) {
      var ch = src.charAt(i);
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (ch === '[') bracketDepth += 1;
      else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;

      if (parenDepth === 0 && bracketDepth === 0 && (ch === ',' || ch === ';' || ch === '/' || ch === '&' || ch === '+')) {
        var piece = trimStr(buf);
        if (piece) primary.push(piece);
        buf = '';
      } else {
        buf += ch;
      }
    }
    var tail = trimStr(buf);
    if (tail) primary.push(tail);

    var out = [];
    for (var pi = 0; pi < primary.length; pi += 1) {
      var chunk = primary[pi];
      var subParts = chunk.split(/\s+\band\b\s+/i);
      if (subParts.length === 1) {
        out.push(chunk);
        continue;
      }
      var merged = trimStr(subParts[0]);
      for (var si = 1; si < subParts.length; si += 1) {
        var nextPart = trimStr(subParts[si]);
        if (!nextPart) continue;
        if (COMPOUND_ROLE_ADJECTIVE_TAIL_RE.test(merged)) {
          merged = merged + ' and ' + nextPart;
        } else {
          if (merged) out.push(merged);
          merged = nextPart;
        }
      }
      if (merged) out.push(merged);
    }
    return out;
  }

  /**
   * Maps a single role phrase into a canonical key & instrument family strictly for
   * cross-source baseline matching (never alters UI display text).
   */
  function canonicalizeRoleFamily(rawRole) {
    var cleaned = trimStr(String(rawRole || '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' '));
    if (!cleaned) {
      return { canonical: '', family: '' };
    }
    for (var i = 0; i < ROLE_FAMILY_RULES.length; i += 1) {
      if (ROLE_FAMILY_RULES[i].re.test(cleaned)) {
        return {
          canonical: ROLE_FAMILY_RULES[i].canonical,
          family: ROLE_FAMILY_RULES[i].family
        };
      }
    }
    var stripped = normalizeComparisonTokens(cleaned);
    return {
      canonical: stripped,
      family: stripped
    };
  }

  function extractRoleCanonicalParts(roleText) {
    var parts = splitCompoundRole(roleText);
    if (parts.length === 0) {
      parts = [roleText];
    }
    var out = [];
    var seen = Object.create(null);
    function pushInfo(info) {
      if (!info || !info.canonical) return;
      var k = info.canonical + '::' + info.family;
      if (!seen[k]) {
        seen[k] = true;
        out.push(info);
      }
    }
    for (var i = 0; i < parts.length; i += 1) {
      var cleaned = trimStr(String(parts[i] || '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' '));
      if (cleaned && /\s+\u05D5[^\s]+/.test(cleaned)) {
        var matchedAnyRule = false;
        for (var ri = 0; ri < ROLE_FAMILY_RULES.length; ri += 1) {
          if (ROLE_FAMILY_RULES[ri].re.test(cleaned)) {
            matchedAnyRule = true;
            pushInfo({ canonical: ROLE_FAMILY_RULES[ri].canonical, family: ROLE_FAMILY_RULES[ri].family });
          }
        }
        if (matchedAnyRule) {
          continue;
        }
      }
      pushInfo(canonicalizeRoleFamily(parts[i]));
    }
    return out;
  }

  /**
   * Produces a compact normalized summary of one track's songwriting & non-writing
   * credits for album-wide baseline aggregation and Delta comparisons.
   */
  function buildNormalizedTrackCreditsEntry(trackTitle, credits) {
    var data = credits || {};
    var writerKeySet = Object.create(null);
    var writerKeys = [];
    var swRaw = Array.isArray(data.songwriting) ? data.songwriting : [];
    for (var wi = 0; wi < swRaw.length; wi += 1) {
      var wName = swRaw[wi] && trimStr(swRaw[wi].name);
      var wKey = normalizeComparisonTokens(wName);
      if (wKey && !writerKeySet[wKey]) {
        writerKeySet[wKey] = true;
        writerKeys.push(wKey);
      }
    }

    var scopedMap = Object.create(null);
    var scopedRaw = Array.isArray(data.trackScopedEntries) ? data.trackScopedEntries : [];
    for (var si = 0; si < scopedRaw.length; si += 1) {
      var sk = trimStr(scopedRaw[si]).toLowerCase();
      if (sk) scopedMap[sk] = true;
    }

    var personMap = Object.create(null);
    var entries = [];
    var nonWriterCats = ['performers', 'production', 'other'];
    for (var ci = 0; ci < nonWriterCats.length; ci += 1) {
      var list = Array.isArray(data[nonWriterCats[ci]]) ? data[nonWriterCats[ci]] : [];
      for (var ei = 0; ei < list.length; ei += 1) {
        var entry = list[ei];
        var pName = entry && trimStr(entry.name);
        var pKey = normalizeComparisonTokens(pName);
        if (!pKey) continue;
        if (!personMap[pKey]) {
          personMap[pKey] = {
            personKey: pKey,
            roleKeys: [],
            families: [],
            trackScopedKeys: [],
            _rSet: Object.create(null),
            _fSet: Object.create(null),
            _sSet: Object.create(null)
          };
          entries.push(personMap[pKey]);
        }
        var pRec = personMap[pKey];
        var roles = Array.isArray(entry.roles) ? entry.roles : [];
        for (var ri = 0; ri < roles.length; ri += 1) {
          var rawRole = trimStr(roles[ri]);
          if (!rawRole) continue;
          var rawRoleNorm = normalizeComparisonTokens(rawRole);
          var isScoped = Boolean(rawRoleNorm && scopedMap[pKey + '::' + rawRoleNorm]);
          var parts = extractRoleCanonicalParts(rawRole);
          for (var pi = 0; pi < parts.length; pi += 1) {
            var part = parts[pi];
            if (!pRec._rSet[part.canonical]) {
              pRec._rSet[part.canonical] = true;
              pRec.roleKeys.push(part.canonical);
            }
            if (!pRec._fSet[part.family]) {
              pRec._fSet[part.family] = true;
              pRec.families.push(part.family);
            }
            if (isScoped && !pRec._sSet[part.canonical]) {
              pRec._sSet[part.canonical] = true;
              pRec.trackScopedKeys.push(part.canonical);
            }
          }
        }
      }
    }

    return {
      trackTitle: trimStr(trackTitle),
      normTitle: normalizeComparisonTokens(trackTitle),
      hasPerformers: Boolean(Array.isArray(data.performers) && data.performers.length > 0),
      writerKeys: writerKeys,
      nonWriterEntries: entries.map(function (p) {
        return {
          personKey: p.personKey,
          roleKeys: p.roleKeys,
          families: p.families,
          trackScopedKeys: p.trackScopedKeys
        };
      })
    };
  }

  AlbumSessionTracker.prototype.applyAlbumCreditsBaseline = function (baseline) {
    if (!this.albumKey || this.phase === 'rejected_single' || !baseline || !baseline.bySource) {
      return null;
    }
    var nextBySource = Object.assign(
      {},
      (this.albumCreditsBaseline && this.albumCreditsBaseline.bySource) || {},
      baseline.bySource || {}
    );
    this.albumCreditsBaseline = {
      artist: baseline.artist || this.artistName || '',
      album: baseline.album || this.albumName || '',
      totalAlbumTracks: baseline.totalAlbumTracks || 0,
      bySource: nextBySource,
      updatedAt: baseline.updatedAt || Date.now()
    };
    var wikiProfile = nextBySource.wikipedia_album;
    var mbProfile = nextBySource.musicbrainz_release;
    this._logDecision('credits_baseline_loaded', {
      albumKey: this.albumKey,
      sources: Object.keys(nextBySource),
      wikiTracksCount: (wikiProfile && Array.isArray(wikiProfile.perTrackSummary)) ? wikiProfile.perTrackSummary.length : 0,
      mbTracksCount: (mbProfile && Array.isArray(mbProfile.perTrackSummary)) ? mbProfile.perTrackSummary.length : 0
    });
    return this.albumCreditsBaseline;
  };

  // ============================================================================
  // 3. Album-Wide Credits Baseline & Per-Track Delta Grouping
  // ============================================================================

  /**
   * Normalizes track-scoped keys, non-writer personnel (`performers`, `production`,
   * `other`), and `songwriting` writers from a raw credits payload.
   */
  function buildCreditsInputsForDelta(trackKey, credits, tracker) {
    var key = trimStr(trackKey).toLowerCase() || (tracker._currentTrack && tracker._currentTrack.trackKey) || '';
    var titleFromKey = key ? key.split('::')[0] : '';
    var effectiveTrackTitle = trimStr(credits.trackTitle) || (tracker._currentTrack && tracker._currentTrack.title) || titleFromKey;
    var currentNormTitle = (tracker._currentTrack && tracker._currentTrack.normTitle) ||
      normalizeComparisonTokens(effectiveTrackTitle);
    var featuredGuestKeys = extractFeaturedArtistKeys(effectiveTrackTitle);
    var artistFromKey = key ? (key.split('::')[1] || '') : '';
    var effectiveArtist = trimStr(tracker.artistName) || trimStr(credits.artistName) || artistFromKey;
    var primaryArtistKey = extractPrimaryArtistKey(effectiveArtist);
    var normArtistFull = normalizeComparisonTokens(effectiveArtist);

    var trackScopedMap = Object.create(null);
    var scopedRaw = Array.isArray(credits.trackScopedEntries) ? credits.trackScopedEntries : [];
    for (var si = 0; si < scopedRaw.length; si += 1) {
      var sk = trimStr(scopedRaw[si]);
      if (sk) {
        trackScopedMap[sk.toLowerCase()] = true;
      }
    }

    var nonWriterEntries = [];
    var nonWriterByPerson = Object.create(null);
    var nonWriterCats = ['performers', 'production', 'other'];
    for (var ci = 0; ci < nonWriterCats.length; ci += 1) {
      var catList = Array.isArray(credits[nonWriterCats[ci]]) ? credits[nonWriterCats[ci]] : [];
      for (var ei = 0; ei < catList.length; ei += 1) {
        var entry = catList[ei];
        var pName = entry && trimStr(entry.name);
        if (!pName) continue;
        var pKey = normalizeComparisonTokens(pName);
        if (!pKey) continue;
        if (!nonWriterByPerson[pKey]) {
          nonWriterByPerson[pKey] = { personKey: pKey, name: pName, category: nonWriterCats[ci], roles: [] };
          nonWriterEntries.push(nonWriterByPerson[pKey]);
        }
        var roles = Array.isArray(entry.roles) ? entry.roles : [];
        for (var ri = 0; ri < roles.length; ri += 1) {
          var roleText = trimStr(roles[ri]);
          if (!roleText) continue;
          var rKey = normalizeComparisonTokens(roleText);
          if (!rKey) continue;
          var prKey = pKey + '::' + rKey;
          var alreadyRole = false;
          for (var xi = 0; xi < nonWriterByPerson[pKey].roles.length; xi += 1) {
            if (nonWriterByPerson[pKey].roles[xi].roleKey === rKey) {
              alreadyRole = true;
              break;
            }
          }
          if (!alreadyRole) {
            nonWriterByPerson[pKey].roles.push({
              text: roleText,
              roleKey: rKey,
              prKey: prKey,
              parts: extractRoleCanonicalParts(roleText),
              trackScoped: Boolean(trackScopedMap[prKey])
            });
          }
        }
      }
    }

    var currentWriters = [];
    var swRaw = Array.isArray(credits.songwriting) ? credits.songwriting : [];
    for (var wi = 0; wi < swRaw.length; wi += 1) {
      var sw = swRaw[wi];
      var wName = sw && trimStr(sw.name);
      if (!wName) continue;
      var wKey = normalizeComparisonTokens(wName);
      if (!wKey) continue;
      currentWriters.push({
        name: wName,
        personKey: wKey,
        roles: Array.isArray(sw.roles) ? sw.roles.filter(Boolean) : ['Writer']
      });
    }

    return {
      key: key,
      titleFromKey: titleFromKey,
      currentNormTitle: currentNormTitle,
      featuredGuestKeys: featuredGuestKeys,
      primaryArtistKey: primaryArtistKey,
      normArtistFull: normArtistFull,
      nonWriterEntries: nonWriterEntries,
      currentWriters: currentWriters
    };
  }

  /**
   * Selects peer tracks from the 1-shot AlbumCreditsBaseline (preferring the
   * same provider family as the current track's credits to avoid schema drift)
   * plus any unseen runtime tracks, and records the current track in history.
   */
  function selectComparisonPeerTracks(tracker, credits, key, titleFromKey, currentNormTitle) {
    var bySource = (tracker.albumCreditsBaseline && tracker.albumCreditsBaseline.bySource) || null;
    var isMbCurrent = /^musicbrainz/i.test(String(credits.source || ''));
    var selectedProfile = null;
    var selectedSourceKey = 'none';
    if (bySource) {
      var primaryKey = isMbCurrent ? 'musicbrainz_release' : 'wikipedia_album';
      var fallbackKey = isMbCurrent ? 'wikipedia_album' : 'musicbrainz_release';
      if (bySource[primaryKey] && Array.isArray(bySource[primaryKey].perTrackSummary) && bySource[primaryKey].perTrackSummary.length >= 2) {
        selectedProfile = bySource[primaryKey];
        selectedSourceKey = primaryKey;
      } else if (bySource[fallbackKey] && Array.isArray(bySource[fallbackKey].perTrackSummary) && bySource[fallbackKey].perTrackSummary.length >= 2) {
        selectedProfile = bySource[fallbackKey];
        selectedSourceKey = fallbackKey;
      }
    }

    var comparisonTracks = [];
    var coveredBaselineNormTitles = Object.create(null);
    if (selectedProfile && Array.isArray(selectedProfile.perTrackSummary)) {
      for (var bi = 0; bi < selectedProfile.perTrackSummary.length; bi += 1) {
        var bp = selectedProfile.perTrackSummary[bi];
        if (!bp) continue;
        var bpNorm = bp.normTitle || normalizeComparisonTokens(bp.trackTitle || '');
        if (currentNormTitle && bpNorm && bpNorm === currentNormTitle) {
          continue;
        }
        if (bpNorm) {
          coveredBaselineNormTitles[bpNorm] = true;
        }
        comparisonTracks.push(bp);
      }
    }

    var priorRuntimeCount = 0;
    for (var pi = 0; pi < tracker.seenCreditsTracks.length; pi += 1) {
      var stEntry = tracker.seenCreditsTracks[pi];
      if (!stEntry || stEntry.trackKey === key) continue;
      var stNorm = stEntry.normTitle || normalizeComparisonTokens(stEntry.trackKey ? stEntry.trackKey.split('::')[0] : '');
      if (currentNormTitle && stNorm && stNorm === currentNormTitle) continue;
      if (stNorm && coveredBaselineNormTitles[stNorm]) continue;
      comparisonTracks.push(stEntry);
      priorRuntimeCount += 1;
    }

    if (tracker.albumKey && key && !tracker._recordedCreditsTrackKeys[key]) {
      tracker._recordedCreditsTrackKeys[key] = true;
      var currentSummary = buildNormalizedTrackCreditsEntry(credits.trackTitle || titleFromKey, credits);
      tracker.seenCreditsTracks.push({
        trackKey: key,
        normTitle: currentNormTitle || currentSummary.normTitle,
        hasPerformers: currentSummary.hasPerformers,
        writerKeys: currentSummary.writerKeys,
        nonWriterEntries: currentSummary.nonWriterEntries
      });
      if (tracker.seenCreditsTracks.length > MAX_TRACKS_HISTORY) {
        tracker.seenCreditsTracks.shift();
      }
    }

    return {
      selectedProfile: selectedProfile,
      selectedSourceKey: selectedSourceKey,
      comparisonTracks: comparisonTracks,
      priorRuntimeCount: priorRuntimeCount
    };
  }

  /**
   * Tallies how many peer tracks feature each writer, person, exact role, and
   * instrument/role family so recurring members can be identified.
   */
  function computePeerCreditFrequencies(comparisonTracks) {
    var peerRoleFreq = Object.create(null);
    var peerFamilyFreq = Object.create(null);
    var peerPersonFreq = Object.create(null);
    var peerWriterFreq = Object.create(null);

    for (var pt = 0; pt < comparisonTracks.length; pt += 1) {
      var peer = comparisonTracks[pt];
      var seenPersonInTrack = Object.create(null);
      var seenRoleInTrack = Object.create(null);
      var seenFamilyInTrack = Object.create(null);

      var wrList = Array.isArray(peer.writerKeys) ? peer.writerKeys : [];
      for (var wk = 0; wk < wrList.length; wk += 1) {
        var wId = wrList[wk];
        if (!wId) continue;
        peerWriterFreq[wId] = (peerWriterFreq[wId] || 0) + 1;
      }

      var nwList = Array.isArray(peer.nonWriterEntries) ? peer.nonWriterEntries : [];
      for (var nwi = 0; nwi < nwList.length; nwi += 1) {
        var nw = nwList[nwi];
        if (!nw || !nw.personKey) continue;
        if (!seenPersonInTrack[nw.personKey]) {
          seenPersonInTrack[nw.personKey] = true;
          peerPersonFreq[nw.personKey] = (peerPersonFreq[nw.personKey] || 0) + 1;
        }
        var rKeys = Array.isArray(nw.roleKeys) ? nw.roleKeys : [];
        for (var rki = 0; rki < rKeys.length; rki += 1) {
          var rk = nw.personKey + '::' + rKeys[rki];
          if (!seenRoleInTrack[rk]) {
            seenRoleInTrack[rk] = true;
            peerRoleFreq[rk] = (peerRoleFreq[rk] || 0) + 1;
          }
        }
        var fKeys = Array.isArray(nw.families) ? nw.families : [];
        for (var fki = 0; fki < fKeys.length; fki += 1) {
          var fk = nw.personKey + '::' + fKeys[fki];
          if (!seenFamilyInTrack[fk]) {
            seenFamilyInTrack[fk] = true;
            peerFamilyFreq[fk] = (peerFamilyFreq[fk] || 0) + 1;
          }
        }
      }
    }

    return {
      peerRoleFreq: peerRoleFreq,
      peerFamilyFreq: peerFamilyFreq,
      peerPersonFreq: peerPersonFreq,
      peerWriterFreq: peerWriterFreq
    };
  }

  /**
   * Safety valve for mixed-source comparisons (e.g., Wikipedia track vs MusicBrainz
   * album baseline): detects when >= 2 core band members appear across > 60% of peer
   * tracks yet fail role-name matching due to differing taxonomy between sources.
   */
  function detectMixedSourceRoleMismatch(nonWriterEntries, freq, peerCount, coreThreshold) {
    if (peerCount <= 0 || nonWriterEntries.length === 0) {
      return false;
    }
    var coreMatchedPeople = 0;
    var corePeopleMissingRoleMatch = 0;
    for (var mi = 0; mi < nonWriterEntries.length; mi += 1) {
      var mp = nonWriterEntries[mi];
      if ((freq.peerPersonFreq[mp.personKey] || 0) < coreThreshold) {
        continue;
      }
      coreMatchedPeople += 1;
      var hasAnyCoreRoleMatch = false;
      for (var mr = 0; mr < mp.roles.length && !hasAnyCoreRoleMatch; mr += 1) {
        var mRole = mp.roles[mr];
        if (mRole.trackScoped) continue;
        var mParts = mRole.parts || [];
        for (var mpIdx = 0; mpIdx < mParts.length; mpIdx += 1) {
          var partObj = mParts[mpIdx];
          if ((freq.peerRoleFreq[mp.personKey + '::' + partObj.canonical] || 0) >= coreThreshold ||
              (freq.peerFamilyFreq[mp.personKey + '::' + partObj.family] || 0) >= coreThreshold) {
            hasAnyCoreRoleMatch = true;
            break;
          }
        }
      }
      if (!hasAnyCoreRoleMatch) {
        corePeopleMissingRoleMatch += 1;
      }
    }
    return coreMatchedPeople >= 2 && (corePeopleMissingRoleMatch / coreMatchedPeople) > 0.6;
  }

  function comparisonTracksHavePerformers(comparisonTracks) {
    for (var i = 0; i < comparisonTracks.length; i += 1) {
      var peer = comparisonTracks[i];
      if (!peer) continue;
      if (peer.hasPerformers === true) {
        return true;
      }
      var nwList = Array.isArray(peer.nonWriterEntries) ? peer.nonWriterEntries : [];
      for (var j = 0; j < nwList.length; j += 1) {
        var fams = nwList[j] && Array.isArray(nwList[j].families) ? nwList[j].families : [];
        for (var k = 0; k < fams.length; k += 1) {
          if (PERFORMER_FAMILIES[fams[k]]) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Partitions normalized credits into `writtenBy`, `thisTrack` (track-scoped
   * or featured guests), and `coreLineup` (recurring album personnel).
   */
  function partitionDeltaCredits(inputs, freq, peerCount, coreThreshold, mismatchSafetyTriggered, performerCoverageMismatch) {
    var writtenBy = [];
    var thisTrack = [];
    var coreLineup = [];

    for (var wj = 0; wj < inputs.currentWriters.length; wj += 1) {
      var cw = inputs.currentWriters[wj];
      var isNewWriter = peerCount > 0 && !freq.peerWriterFreq[cw.personKey];
      writtenBy.push({
        name: cw.name,
        roles: cw.roles,
        isSongwriting: true,
        isNewForAlbum: isNewWriter
      });
    }

    for (var ni = 0; ni < inputs.nonWriterEntries.length; ni += 1) {
      var person = inputs.nonWriterEntries[ni];
      var isCorePerson = peerCount > 0 && (freq.peerPersonFreq[person.personKey] || 0) >= coreThreshold;
      var personNoThe = person.personKey.replace(/^the\s+/, '');
      var isPrimarySelf = Boolean(
        (inputs.primaryArtistKey && personNoThe === inputs.primaryArtistKey) ||
        (inputs.normArtistFull && person.personKey === inputs.normArtistFull)
      );
      var isFeaturedGuest = Boolean(
        !isPrimarySelf &&
        (inputs.featuredGuestKeys[person.personKey] || (personNoThe && inputs.featuredGuestKeys[personNoThe]))
      );
      var uniqueRoles = [];
      var coreRoles = [];

      for (var rj = 0; rj < person.roles.length; rj += 1) {
        var rInfo = person.roles[rj];
        // Display string (rInfo.text) is ALWAYS preserved verbatim!
        if (rInfo.trackScoped || isFeaturedGuest) {
          uniqueRoles.push(rInfo.text);
          continue;
        }
        if (ARTWORK_CREDIT_ROLE_RE.test(rInfo.text)) {
          coreRoles.push(rInfo.text);
          continue;
        }
        if (peerCount === 0 || performerCoverageMismatch) {
          coreRoles.push(rInfo.text);
          continue;
        }
        if (!isCorePerson) {
          uniqueRoles.push(rInfo.text);
          continue;
        }

        // Core member: keep in Core Album Lineup unless genuinely rare/unusual instrument family
        var partsList = rInfo.parts || [];
        var matchesCore = partsList.length === 0;
        var hasCalmFamily = false;
        for (var pkIdx = 0; pkIdx < partsList.length; pkIdx += 1) {
          var ptObj = partsList[pkIdx];
          if ((freq.peerRoleFreq[person.personKey + '::' + ptObj.canonical] || 0) >= coreThreshold ||
              (freq.peerFamilyFreq[person.personKey + '::' + ptObj.family] || 0) >= coreThreshold) {
            matchesCore = true;
            break;
          }
          if (ptObj.family === 'vocals' || ptObj.family === 'engineering') {
            hasCalmFamily = true;
          }
        }
        if (matchesCore || mismatchSafetyTriggered || hasCalmFamily) {
          coreRoles.push(rInfo.text);
        } else {
          uniqueRoles.push(rInfo.text);
        }
      }

      if (uniqueRoles.length > 0) {
        thisTrack.push({
          name: person.name,
          roles: uniqueRoles,
          category: person.category,
          isSongwriting: false,
          isNewForAlbum: peerCount > 0,
          isNewPerson: peerCount > 0 && !freq.peerPersonFreq[person.personKey],
          isFeaturedInTitle: isFeaturedGuest,
          trackScoped: true
        });
      }
      if (coreRoles.length > 0) {
        coreLineup.push({
          name: person.name,
          roles: coreRoles,
          category: person.category
        });
      }
    }

    // Cap non-writing delta overflow when core overlap is degenerate (<= 1 person)
    if (thisTrack.length > 6 && coreLineup.length <= 1) {
      var keptFeatured = [];
      var featuredByPersonKey = Object.create(null);
      for (var fi = 0; fi < thisTrack.length; fi += 1) {
        if (thisTrack[fi] && thisTrack[fi].isFeaturedInTitle) {
          keptFeatured.push(thisTrack[fi]);
          featuredByPersonKey[normalizeComparisonTokens(thisTrack[fi].name)] = true;
        }
      }
      coreLineup = [];
      for (var nwi = 0; nwi < inputs.nonWriterEntries.length; nwi += 1) {
        var nwEntry = inputs.nonWriterEntries[nwi];
        if (featuredByPersonKey[nwEntry.personKey]) {
          continue;
        }
        var mergedRoles = nwEntry.roles.map(function (r) { return r.text; });
        if (mergedRoles.length > 0) {
          coreLineup.push({ name: nwEntry.name, roles: mergedRoles, category: nwEntry.category });
        }
      }
      thisTrack = keptFeatured;
    }

    return {
      writtenBy: writtenBy,
      thisTrack: thisTrack,
      coreLineup: coreLineup
    };
  }

  /**
   * Computes album-session-aware credit groupings (`writtenBy`, `thisTrack`,
   * `coreLineup`, and `flatLineup`) by comparing the current track's credits
   * against the album baseline and previously observed session tracks.
   */
  AlbumSessionTracker.prototype.computeCreditsDelta = function (trackKey, credits) {
    if (!credits || typeof credits !== 'object') {
      return null;
    }

    var inputs = buildCreditsInputsForDelta(trackKey, credits, this);
    var peerInfo = selectComparisonPeerTracks(
      this,
      credits,
      inputs.key,
      inputs.titleFromKey,
      inputs.currentNormTitle
    );
    var freq = computePeerCreditFrequencies(peerInfo.comparisonTracks);
    var peerCount = peerInfo.comparisonTracks.length;
    var coreThreshold = peerCount > 0 ? Math.max(1, Math.ceil(peerCount * 0.6)) : 0;
    var mismatchSafetyTriggered = detectMixedSourceRoleMismatch(
      inputs.nonWriterEntries,
      freq,
      peerCount,
      coreThreshold
    );
    var currentPerformerCount = Array.isArray(credits.performers) ? credits.performers.length : 0;
    var performerCoverageMismatch = Boolean(
      peerCount > 0 &&
      currentPerformerCount >= 2 &&
      !comparisonTracksHavePerformers(peerInfo.comparisonTracks)
    );
    var partitioned = partitionDeltaCredits(
      inputs,
      freq,
      peerCount,
      coreThreshold,
      mismatchSafetyTriggered,
      performerCoverageMismatch
    );

    var baselineMode = peerInfo.selectedProfile
      ? (peerInfo.priorRuntimeCount > 0 ? 'hybrid' : 'album_baseline')
      : 'rolling_session';
    var hasUniquePerformer = partitioned.thisTrack.length > 0;
    var flatLineup = collectMergedCreditsByPerson(credits);
    var active = Boolean(
      (partitioned.coreLineup.length > 0 && (partitioned.writtenBy.length > 0 || hasUniquePerformer)) ||
      (partitioned.writtenBy.length > 0 && hasUniquePerformer)
    );
    var isAlbumContext = Boolean(this.active || peerCount > 0);
    var knownNonAlbum = this.phase === 'idle' ||
      this.phase === 'rejected_single' ||
      Boolean(this.lastPlaylistCheck && this.lastPlaylistCheck.outcome === 'tier_a_rejected_short_or_mixed_run');
    var coreGroupTitle = (knownNonAlbum && !isAlbumContext)
      ? 'Performers & Production'
      : 'Core Album Lineup';

    var deltaResult = {
      active: active,
      hasUniquePerformer: hasUniquePerformer,
      songwriterCount: inputs.currentWriters.length,
      priorTracksCount: peerCount,
      baselineMode: baselineMode,
      baselineSourceUsed: peerInfo.selectedSourceKey,
      mismatchSafetyTriggered: mismatchSafetyTriggered,
      performerCoverageMismatch: performerCoverageMismatch,
      isAlbumContext: isAlbumContext,
      coreGroupTitle: coreGroupTitle,
      writtenBy: partitioned.writtenBy,
      thisTrack: partitioned.thisTrack,
      coreLineup: partitioned.coreLineup,
      flatLineup: flatLineup
    };

    if (this.albumKey) {
      this._logDecision('credits_delta_computed', {
        trackKey: inputs.key,
        active: deltaResult.active,
        baselineMode: baselineMode,
        baselineSourceUsed: peerInfo.selectedSourceKey,
        peerTracksCount: peerCount,
        mismatchSafetyTriggered: mismatchSafetyTriggered,
        performerCoverageMismatch: performerCoverageMismatch,
        priorTracksCount: peerCount,
        writtenByCount: partitioned.writtenBy.length,
        thisTrackCount: partitioned.thisTrack.length,
        coreLineupCount: partitioned.coreLineup.length,
        hasUniquePerformer: hasUniquePerformer,
        songwriterCount: inputs.currentWriters.length
      });
    }

    return deltaResult;
  };

  AlbumSessionTracker.prototype.recordSeenCollaborators = function (items) {
    if (!this.albumKey || !Array.isArray(items) || items.length === 0) {
      return 0;
    }
    var added = 0;
    for (var i = 0; i < items.length; i += 1) {
      var raw = items[i];
      var name = typeof raw === 'string' ? trimStr(raw) : trimStr(raw && raw.name);
      if (!name) continue;
      var normName = normalizeComparisonTokens(name);
      if (!normName || this._seenCollaboratorKeys[normName]) continue;
      this._seenCollaboratorKeys[normName] = true;
      this.seenCollaborators.push({
        name: name,
        normName: normName
      });
      if (this.seenCollaborators.length > MAX_SEEN_TOPICS) {
        this.seenCollaborators.shift();
      }
      added += 1;
    }
    if (added > 0) {
      this._logDecision('recorded_seen_collaborators', {
        addedCount: added,
        totalSeenCollaborators: this.seenCollaborators.length
      });
    }
    return added;
  };

  AlbumSessionTracker.prototype.getPromptContext = function () {
    return {
      active: Boolean(this.active),
      phase: this.phase,
      tier: this.tier,
      albumKey: this.albumKey,
      albumName: this.albumName,
      artistName: this.artistName,
      trackIndexInSession: this.trackIndexInSession,
      albumTrackNumber: this.albumTrackNumber,
      albumTotalTracks: this.albumTotalTracks,
      seenCollaborators: this.seenCollaborators.map(function (c) {
        return c.name;
      }),
      seenStoryTopics: this.seenStoryTopics.map(function (t) {
        return {
          title: t.title,
          normTitle: t.normTitle,
          category: t.category,
          trackKey: t.trackKey || '',
          titleKeywords: t.titleKeywords,
          keywords: t.keywords
        };
      }),
      seenWhisperTopics: this.seenWhisperTopics.map(function (w) {
        return {
          title: w.title,
          normTitle: w.normTitle,
          scope: w.scope,
          keywords: w.keywords
        };
      })
    };
  };

  AlbumSessionTracker.prototype.getSnapshot = function () {
    return {
      active: Boolean(this.active),
      phase: this.phase,
      tier: this.tier,
      albumKey: this.albumKey,
      albumName: this.albumName,
      artistName: this.artistName,
      trackIndexInSession: this.trackIndexInSession,
      albumTrackNumber: this.albumTrackNumber,
      albumTotalTracks: this.albumTotalTracks,
      tracksPlayedCount: this.tracksPlayed.length,
      tracksPlayed: this.tracksPlayed.map(function (t) {
        return { title: t.title, duration: t.duration };
      }),
      seenStoryTopics: this.seenStoryTopics.map(function (t) {
        return { title: t.title, category: t.category };
      }),
      seenWhisperCount: this.seenWhisperTopics.length,
      seenCollaboratorsCount: this.seenCollaborators.length,
      seenWhisperTopics: this.seenWhisperTopics.map(function (w) {
        return { text: w.title, scope: w.scope };
      }),
      lastPlaylistCheck: this.lastPlaylistCheck,
      lastDecision: this.lastDecision
    };
  };

  var AlbumSession = {
    AlbumSessionTracker: AlbumSessionTracker,
    buildAlbumIdentity: buildAlbumIdentity,
    extractPerformerKeys: extractPerformerKeys,
    isSameAlbumEntry: isSameAlbumEntry,
    isPlaceholderAlbum: isPlaceholderAlbum,
    isPlaceholderArtist: isPlaceholderArtist,
    isCompilationAlbum: isCompilationAlbum,
    filterUnseenStories: filterUnseenStories,
    extractTopicKeywords: extractTopicKeywords,
    splitCompoundRole: splitCompoundRole,
    canonicalizeRoleFamily: canonicalizeRoleFamily,
    buildNormalizedTrackCreditsEntry: buildNormalizedTrackCreditsEntry
  };

  root.BluOSTV.AlbumSession = AlbumSession;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = AlbumSession;
  }
})(typeof window !== 'undefined' ? window : globalThis);
