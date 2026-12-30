/**
 * @fileoverview Catalog metadata fetchers: Cover Art, Lyrics, Artist Profile,
 * Album Deep-Dive, Related Music, Liner Gallery, and Album Tracklist.
 *
 * Responsibilities:
 * - `fetchCoverArt` & `fetchCoverArtArchiveFallback` (BluOS + MusicBrainz/CAA).
 * - `fetchLyrics` (LRCLIB `/api/get` + `/api/search` scoring + LRC parsing).
 * - `fetchArtistProfile` & `fetchAlbumDeepDive` (TheAudioDB + Wikipedia + optional Gemini).
 * - `fetchRelatedMusic` (ListenBrainz similarity + LB Radio fallback + Gemini similarity blurbs).
 * - `fetchGallery` (TADB fanart/packaging + Cover Art Archive scans + Wikimedia photos).
 * - `fetchTracklist` & `buildTracklistViewData` (MusicBrainz media + BluOS queue merge).
 *
 * Dependencies: `BluOSTV._MetadataUtils` (`js/metadata-utils.js`).
 * Exports: `window.BluOSTV._MetadataCatalog` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  var U = root.BluOSTV._MetadataUtils || (typeof require === 'function' ? require('./metadata-utils.js') : null);

  var AI_BADGE_TEXT = U.AI_BADGE_TEXT;
  var getLrcParser = U.getLrcParser;
  var getAlbumSessionHelper = U.getAlbumSessionHelper;
  var uniqueStrings = U.uniqueStrings;
  var trimStr = U.trimStr;
  var normalizeMultiline = U.normalizeMultiline;
  var hasNonEmptyText = U.hasNonEmptyText;
  var containsHebrewScript = U.containsHebrewScript;
  var containsNonLatinScript = U.containsNonLatinScript;
  var isPlaceholderArtist = U.isPlaceholderArtist;
  var isPlaceholderTitle = U.isPlaceholderTitle;
  var isPlaceholderAlbum = U.isPlaceholderAlbum;
  var isNonTrackInput = U.isNonTrackInput;
  var isStationOnlyRadio = U.isStationOnlyRadio;
  var isSameOrCurrentArtist = U.isSameOrCurrentArtist;
  var normalizeKeyPart = U.normalizeKeyPart;
  var buildVersionedCacheKey = U.buildVersionedCacheKey;
  var toArray = U.toArray;
  var normalizeTrack = U.normalizeTrack;
  var extractApiSettings = U.extractApiSettings;
  var resolveGeminiModelForTier = U.resolveGeminiModelForTier;
  var resolveRichGeminiCacheTtlDays = U.resolveRichGeminiCacheTtlDays;
  var extractCacheTtlDays = U.extractCacheTtlDays;
  var resolveBluosBaseUrl = U.resolveBluosBaseUrl;
  var buildCoverArtArchiveImageUrl = U.buildCoverArtArchiveImageUrl;
  var escapeLucenePhrase = U.escapeLucenePhrase;
  var stripMarkdownJsonFences = U.stripMarkdownJsonFences;
  var parseJsonSafely = U.parseJsonSafely;
  var normalizeArtistComparisonKey = U.normalizeArtistComparisonKey;
  var filterRelatedEntries = U.filterRelatedEntries;
  var stripEditionSuffix = U.stripEditionSuffix;
  var buildMediaWikiCandidates = U.buildMediaWikiCandidates;
  var buildArtistWikiCandidates = U.buildArtistWikiCandidates;
  var isValidArtistWikipediaSummary = U.isValidArtistWikipediaSummary;
  var extractPrimaryArtist = U.extractPrimaryArtist;
  var isValidAlbumWikipediaSummary = U.isValidAlbumWikipediaSummary;
  var isAiRefusalOrErrorText = U.isAiRefusalOrErrorText;
  var scoreLrclibCandidate = U.scoreLrclibCandidate;

  function stripMarkdownEmphasis(text) {
    var s = trimStr(text);
    if (!s) {
      return '';
    }
    s = s.replace(/\*\*([^\n*]+)\*\*/g, '$1');
    s = s.replace(/\*([^\n*]+)\*/g, '$1');
    return trimStr(s);
  }

  function extractAlbumGeminiPayload(rawText) {
    var emptyOut = {
      summary: '',
      year: '',
      label: '',
      genre: '',
      style: '',
      wasJson: false
    };
    var cleaned = stripMarkdownJsonFences(rawText);
    if (!cleaned) {
      return emptyOut;
    }
    var parsed = parseJsonSafely(rawText);
    if (parsed !== null) {
      if (typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          summary: stripMarkdownEmphasis(trimStr(parsed.review || parsed.summary || parsed.text || '')),
          year: trimStr(parsed.year || ''),
          label: trimStr(parsed.label || ''),
          genre: trimStr(parsed.genre || ''),
          style: trimStr(parsed.style || ''),
          wasJson: true
        };
      }
      return {
        summary: '',
        year: '',
        label: '',
        genre: '',
        style: '',
        wasJson: true
      };
    }
    return {
      summary: stripMarkdownEmphasis(cleaned),
      year: '',
      label: '',
      genre: '',
      style: '',
      wasJson: false
    };
  }

  // ============================================================================
  // 1. Cover Art & Lyrics Helpers
  // ============================================================================

  var NOT_FOUND_LYRICS_TTL_DAYS = 1;

  function cleanCrossScriptArtistAlias(rawAlias, originalArtist) {
    var cleaned = trimStr(rawAlias)
      .replace(/\s*\([^)]+\)\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) {
      return '';
    }
    if (normalizeKeyPart(cleaned) === normalizeKeyPart(originalArtist)) {
      return '';
    }
    if (containsNonLatinScript(originalArtist)) {
      if (containsNonLatinScript(cleaned) || !/[A-Za-z]/.test(cleaned)) {
        return '';
      }
      return cleaned;
    }
    return containsNonLatinScript(cleaned) ? cleaned : '';
  }

  function flipSortNameIfPerson(sortName) {
    var s = trimStr(sortName);
    if (!s) {
      return '';
    }
    var m = s.match(/^([^,]+),\s*([^,]+)$/);
    if (m) {
      return trimStr(m[2]) + ' ' + trimStr(m[1]);
    }
    return s;
  }

  function pickBestLrclibCandidate(items, acceptedArtists, title, album, duration) {
    var bestCandidate = null;
    var bestScore = -1;
    var list = Array.isArray(items) ? items : [];
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      var score = scoreLrclibCandidate(item, acceptedArtists, title, album, duration);
      if (score > bestScore) {
        bestScore = score;
        bestCandidate = item;
      }
    }
    return { candidate: bestCandidate, score: bestScore };
  }

  function normalizeLyricsPayload(raw) {
    var parser = getLrcParser();
    if (!raw) {
      return {
        synced: false,
        plainLyrics: '',
        lines: [],
        offsetMs: 0,
        instrumental: false,
        source: 'none',
        sourceLabel: ''
      };
    }

    if (typeof raw === 'string') {
      var parsedStr = parser ? parser.parseLrc(raw) : { offsetMs: 0, hasTimestamps: false, lines: [] };
      var hasNonEmptyLines = parsedStr.hasTimestamps && parsedStr.lines.some(function (l) {
        return hasNonEmptyText(l.text);
      });
      if (hasNonEmptyLines) {
        return {
          synced: true,
          lines: parsedStr.lines,
          offsetMs: parsedStr.offsetMs,
          plainLyrics: parsedStr.lines.map(function (l) { return l.text; }).filter(Boolean).join('\n'),
          instrumental: false,
          source: 'demo',
          sourceLabel: 'Demo Mode'
        };
      }
      return {
        synced: false,
        lines: [],
        offsetMs: 0,
        plainLyrics: raw.trim(),
        instrumental: false,
        source: 'demo',
        sourceLabel: 'Demo Mode'
      };
    }

    if (Array.isArray(raw.lines) && raw.lines.length > 0) {
      return {
        synced: raw.synced !== undefined ? Boolean(raw.synced) : true,
        lines: raw.lines,
        offsetMs: typeof raw.offsetMs === 'number' ? raw.offsetMs : 0,
        plainLyrics: trimStr(raw.plainLyrics || raw.lines.map(function (l) { return l.text; }).filter(Boolean).join('\n')),
        instrumental: Boolean(raw.instrumental),
        source: raw.source || 'demo',
        sourceLabel: raw.sourceLabel || 'Demo Mode'
      };
    }

    if (hasNonEmptyText(raw.syncedLyrics) && parser) {
      var parsedObj = parser.parseLrc(raw.syncedLyrics);
      var hasValidLines = parsedObj.hasTimestamps && parsedObj.lines.some(function (l) {
        return hasNonEmptyText(l.text);
      });
      if (hasValidLines) {
        return {
          synced: true,
          lines: parsedObj.lines,
          offsetMs: parsedObj.offsetMs,
          plainLyrics: trimStr(raw.plainLyrics) || parsedObj.lines.map(function (l) { return l.text; }).filter(Boolean).join('\n'),
          instrumental: Boolean(raw.instrumental),
          source: raw.source || 'demo',
          sourceLabel: raw.sourceLabel || 'Demo Mode'
        };
      }
    }

    return {
      synced: false,
      lines: [],
      offsetMs: 0,
      plainLyrics: trimStr(raw.plainLyrics || ''),
      instrumental: Boolean(raw.instrumental),
      source: raw.source || (hasNonEmptyText(raw.plainLyrics) ? 'demo' : 'none'),
      sourceLabel: raw.sourceLabel || (hasNonEmptyText(raw.plainLyrics) ? 'Demo Mode' : '')
    };
  }

  // ============================================================================
  // 2. Related Music Helpers
  // ============================================================================

  var LB_SIMILAR_ARTISTS_ALGO = 'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30';
  var LB_SIMILAR_RECORDINGS_ALGO = 'session_based_days_7500_session_300_contribution_5_threshold_15_limit_50_skip_30_top_n_listeners_1000';
  var LB_MLHD_RECORDINGS_ALGO = 'session_based_mlhd_session_300_contribution_5_threshold_15_limit_50_skip_30';

  function cloneRelatedItems(list, preserveReason) {
    var out = [];
    for (var i = 0; i < list.length; i += 1) {
      var copy = Object.assign({}, list[i]);
      if (!preserveReason) {
        copy.reason = '';
      }
      out.push(copy);
    }
    return out;
  }

  function buildListenBrainzOnlyResult(artistsList, tracksList, showBlurbs) {
    return {
      artists: cloneRelatedItems(artistsList, false),
      tracks: cloneRelatedItems(tracksList, false),
      showBlurbs: showBlurbs,
      isAiGenerated: false,
      badgeText: '',
      modelLabel: '',
      source: 'listenbrainz',
      sourceLabel: 'ListenBrainz'
    };
  }

  function parseLbRadioEntries(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return [];
    }
    var flat = [];
    var keys = Object.keys(data);
    for (var i = 0; i < keys.length; i += 1) {
      var bucket = data[keys[i]];
      if (!Array.isArray(bucket)) continue;
      for (var j = 0; j < bucket.length; j += 1) {
        var entry = bucket[j];
        if (!entry || typeof entry !== 'object') continue;
        flat.push({
          recordingMbid: trimStr(entry.recording_mbid),
          similarArtistMbid: trimStr(entry.similar_artist_mbid || keys[i]),
          similarArtistName: trimStr(entry.similar_artist_name),
          totalListenCount: Number(entry.total_listen_count) || 0
        });
      }
    }
    flat.sort(function (a, b) {
      return b.totalListenCount - a.totalListenCount;
    });
    return flat;
  }

  function pickBestMusicBrainzArtistMbid(artists, targetName) {
    if (!Array.isArray(artists) || artists.length === 0) {
      return '';
    }
    var targetKey = normalizeArtistComparisonKey(targetName);
    var bestId = '';
    var bestScore = -Infinity;
    for (var i = 0; i < artists.length; i += 1) {
      var a = artists[i];
      if (!a || !trimStr(a.id)) continue;
      var sc = typeof a.score === 'number' ? a.score : 0;
      if (targetKey && normalizeArtistComparisonKey(a.name) === targetKey) {
        sc += 50;
      }
      if (sc > bestScore) {
        bestScore = sc;
        bestId = trimStr(a.id);
      }
    }
    return bestId;
  }

  function attachArtistBlurbs(baseArtists, rawGeminiArtists, showBlurbs) {
    var reasonByKey = Object.create(null);
    for (var i = 0; i < rawGeminiArtists.length; i += 1) {
      var entry = rawGeminiArtists[i];
      if (!entry || typeof entry !== 'object') continue;
      var key = normalizeArtistComparisonKey(entry.name);
      var reason = trimStr(entry.reason || entry.note || '');
      if (key && reason && !reasonByKey[key]) {
        reasonByKey[key] = reason;
      }
    }
    var out = [];
    for (var j = 0; j < baseArtists.length; j += 1) {
      var base = baseArtists[j];
      var baseKey = normalizeArtistComparisonKey(base.name);
      var fallbackEntry = j < rawGeminiArtists.length ? rawGeminiArtists[j] : null;
      var matchedReason = reasonByKey[baseKey] ||
        (fallbackEntry && typeof fallbackEntry === 'object' ? trimStr(fallbackEntry.reason || fallbackEntry.note || '') : '');
      out.push(Object.assign({}, base, {
        reason: showBlurbs ? matchedReason : ''
      }));
    }
    return out;
  }

  function attachTrackBlurbs(baseTracks, rawGeminiTracks, showBlurbs) {
    var reasonByPair = Object.create(null);
    var reasonByTitle = Object.create(null);
    for (var i = 0; i < rawGeminiTracks.length; i += 1) {
      var entry = rawGeminiTracks[i];
      if (!entry || typeof entry !== 'object') continue;
      var titleKey = normalizeArtistComparisonKey(entry.title || entry.name);
      var artistKey = normalizeArtistComparisonKey(entry.artist);
      var reason = trimStr(entry.reason || entry.note || '');
      if (!titleKey || !reason) continue;
      var pairKey = titleKey + '::' + artistKey;
      if (!reasonByPair[pairKey]) {
        reasonByPair[pairKey] = reason;
      }
      if (!reasonByTitle[titleKey]) {
        reasonByTitle[titleKey] = reason;
      }
    }
    var out = [];
    for (var j = 0; j < baseTracks.length; j += 1) {
      var base = baseTracks[j];
      var tKey = normalizeArtistComparisonKey(base.title || base.name);
      var aKey = normalizeArtistComparisonKey(base.artist);
      var fallbackEntry = j < rawGeminiTracks.length ? rawGeminiTracks[j] : null;
      var matchedReason = reasonByPair[tKey + '::' + aKey] ||
        reasonByTitle[tKey] ||
        (fallbackEntry && typeof fallbackEntry === 'object' ? trimStr(fallbackEntry.reason || fallbackEntry.note || '') : '');
      out.push(Object.assign({}, base, {
        reason: showBlurbs ? matchedReason : ''
      }));
    }
    return out;
  }

  // ============================================================================
  // 3. Liner Gallery Filtering & Framing Helpers
  // ============================================================================

  var GALLERY_REJECT_FILENAME_RE = /(?:logo|icon|flag_of|commons-logo|wikidata|ambox|padlock|disambig|star_full|edit-clear|sound-icon|loudspeaker|crystal_clear|nuvola|question_book|stub|symbol|map_of|signature|diagram|chart|placeholder|no_image)/i;
  var GALLERY_ALLOWED_MIME_RE = /^image\/(?:jpeg|jpg|png|webp)$/i;
  var CAA_BORING_TYPE_RE = /^(?:matrix(?:\/runout)?|run[\s-]?out|bottom|underside|watermark|barcode|raw\/unedited)$/i;
  var CAA_BORING_COMMENT_RE = /\b(?:matrix|run[\s-]?out|underside|bottom(?:\s+(?:side|of))?|silver\s+side|data\s+side|playing\s+(?:side|surface)|mirror\s+band|ifpi|mould|mold|sid\s+code|stamper|inner\s+ring|hub\s+ring|cd\s+back|disc\s+back|back\s+of\s+(?:the\s+)?(?:cd|disc)|reverse\s+side|barcode|jewel\s+case\s+spine)\b/i;

  function upgradeCaaHttps(url) {
    var s = trimStr(url);
    if (!s) return '';
    return s.replace(/^http:\/\/((?:ia\d+|archive\.org|coverartarchive\.org))/i, 'https://$1');
  }

  function extractWikiPageTitleFromUrl(wikiUrl) {
    var u = trimStr(wikiUrl);
    if (!u) return '';
    var idx = u.indexOf('/wiki/');
    if (idx === -1) return '';
    var raw = u.slice(idx + 6).split('#')[0].split('?')[0];
    try {
      return decodeURIComponent(raw).replace(/_/g, ' ');
    } catch (_err) {
      return raw.replace(/_/g, ' ');
    }
  }

  /**
   * Filters out Cover Art Archive scans of CD undersides (matrix/runout rings, hub codes),
   * standalone spine strips, barcodes, and watermarked/unedited scans unsuitable for TV display.
   */
  function isBoringCaaImage(im) {
    if (!im || typeof im !== 'object') {
      return true;
    }
    var types = Array.isArray(im.types) ? im.types : [];
    var hasPrimaryArtworkType = false;
    var hasSpineOnlyType = false;
    for (var i = 0; i < types.length; i += 1) {
      var t = trimStr(types[i]).toLowerCase();
      if (!t) continue;
      if (CAA_BORING_TYPE_RE.test(t)) {
        return true;
      }
      if (t === 'front' || t === 'back' || t === 'booklet' || t === 'liner' || t === 'poster' || t === 'tray' || t === 'medium') {
        hasPrimaryArtworkType = true;
      } else if (t === 'spine') {
        hasSpineOnlyType = true;
      }
    }
    if (hasSpineOnlyType && !hasPrimaryArtworkType) {
      return true;
    }
    var comment = trimStr(im.comment);
    if (comment && CAA_BORING_COMMENT_RE.test(comment)) {
      return true;
    }
    return false;
  }

  function classifyCaaImageKind(types) {
    var list = Array.isArray(types) ? types.map(function (t) { return String(t || '').toLowerCase(); }) : [];
    if (list.indexOf('back') !== -1) return { kind: 'back', roleLabel: 'Back Cover', allowCrop: false };
    if (list.indexOf('medium') !== -1) return { kind: 'medium', roleLabel: 'Disc Art', allowCrop: false };
    if (list.indexOf('booklet') !== -1 || list.indexOf('liner') !== -1) return { kind: 'booklet', roleLabel: 'Booklet', allowCrop: false };
    if (list.indexOf('tray') !== -1 || list.indexOf('obi') !== -1 || list.indexOf('insert') !== -1) return { kind: 'booklet', roleLabel: 'Release Insert', allowCrop: false };
    if (list.indexOf('front') !== -1) return { kind: 'front', roleLabel: 'Front Cover', allowCrop: true };
    return { kind: 'booklet', roleLabel: 'Album Visual', allowCrop: false };
  }

  function isUsableWikimediaImagePage(page) {
    if (!page || !Array.isArray(page.imageinfo) || page.imageinfo.length === 0) {
      return null;
    }
    var info = page.imageinfo[0];
    var title = trimStr(page.title || '');
    var rawUrl = trimStr(info.thumburl || info.url || '');
    var origUrl = trimStr(info.url || rawUrl);
    var mime = trimStr(info.mime || '');
    if (!rawUrl || !GALLERY_ALLOWED_MIME_RE.test(mime)) {
      return null;
    }
    if (GALLERY_REJECT_FILENAME_RE.test(title) || GALLERY_REJECT_FILENAME_RE.test(origUrl)) {
      return null;
    }
    var w = Number(info.width) || 0;
    var h = Number(info.height) || 0;
    if (w < 800 || h < 450) {
      return null;
    }
    var ratio = h > 0 ? (w / h) : 0;
    if (ratio < 0.45 || ratio > 2.6) {
      return null;
    }
    var cleanTitle = title.replace(/^File:/i, '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/_/g, ' ').trim();
    return {
      url: rawUrl,
      kind: 'photo',
      roleLabel: 'Wikimedia Commons',
      caption: cleanTitle,
      source: 'wikimedia',
      sourceLabel: 'Wikimedia Commons',
      allowCrop: false,
      width: w,
      height: h
    };
  }

  /**
   * Orders gallery visuals for the current listening context:
   * - Active Album Mode preserves sleeve-first ordering (packaging scans + artist photos).
   * - Per-track / mix mode keeps front cover first for primaryUrl dedup, then leads
   *   with artist & live photography (fanart/photo) ahead of booklet/back/disc scans.
   */
  function prioritizeGalleryItemsForContext(items, isAlbumSessionActive) {
    var list = Array.isArray(items) ? items.slice() : [];
    if (isAlbumSessionActive || list.length <= 1) {
      return list;
    }
    function rankKind(kind) {
      if (kind === 'front') return 0;
      if (kind === 'fanart' || kind === 'photo') return 1;
      if (kind === 'booklet') return 2;
      return 3;
    }
    return list
      .map(function (it, idx) {
        return { item: it, idx: idx, rank: rankKind(it && it.kind) };
      })
      .sort(function (a, b) {
        return (a.rank - b.rank) || (a.idx - b.idx);
      })
      .map(function (entry) {
        return entry.item;
      });
  }

  // ============================================================================
  // 4. Tracklist Extraction & BluOS Queue Merge Helpers
  // ============================================================================

  function normalizeTrackMatchKey(rawTitle) {
    var base = stripEditionSuffix(rawTitle || '')
      .replace(/\s*(?:\(|\[)(?:feat\.?|ft\.?|featuring|with)\s+[^()[\]]+(?:\)|\])\s*$/i, '')
      .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.+$/i, '');
    if (typeof base.normalize === 'function') {
      base = base.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    }
    return base
      .toLowerCase()
      .replace(/[.,'"`\u2018\u2019\u201c\u201d\-_:;!?()[\]{}/\\&+]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function resolveAlbumIdentityForTracklist(entry) {
    var e = entry || {};
    var sessionMod = getAlbumSessionHelper();
    if (sessionMod && typeof sessionMod.buildAlbumIdentity === 'function') {
      return sessionMod.buildAlbumIdentity(e);
    }
    var artistNorm = normalizeTrackMatchKey(e.artist || '');
    var albumNorm = normalizeTrackMatchKey(stripEditionSuffix(e.album || ''));
    var titleNorm = normalizeTrackMatchKey(e.title || '');
    return {
      valid: Boolean(artistNorm && albumNorm),
      albumKey: (artistNorm && albumNorm) ? (artistNorm + '::' + albumNorm) : '',
      normTitle: titleNorm,
      normAlbum: albumNorm,
      normArtist: artistNorm,
      performerKeys: artistNorm ? [artistNorm] : []
    };
  }

  function normalizeValidTracklistAlbumId(rawId) {
    var s = trimStr(rawId);
    if (!s || /^(?:0+|null|undefined|none|n\/a|unknown|-+)$/i.test(s)) {
      return '';
    }
    return s.toLowerCase();
  }

  function isSameTracklistAlbumEntry(anchorId, candidateId, anchorRaw, candidateRaw, runPerformers) {
    if (!anchorId || !candidateId || !anchorId.valid || !candidateId.valid) {
      return { match: false, sharedPerformer: false };
    }
    var sessionMod = getAlbumSessionHelper();
    if (sessionMod && typeof sessionMod.isSameAlbumEntry === 'function') {
      if (sessionMod.isSameAlbumEntry(anchorId, candidateId, {
        accumulatedPerformers: runPerformers,
        allowAlbumIdMatch: false
      })) {
        return { match: true, sharedPerformer: true };
      }
      if (sessionMod.isSameAlbumEntry(anchorId, candidateId, {
        accumulatedPerformers: runPerformers,
        allowAlbumIdMatch: true,
        anchorRaw: anchorRaw,
        candidateRaw: candidateRaw
      })) {
        return { match: true, sharedPerformer: false };
      }
      return { match: false, sharedPerformer: false };
    }

    if (anchorId.albumKey && anchorId.albumKey === candidateId.albumKey) {
      return { match: true, sharedPerformer: true };
    }
    if (!anchorId.normAlbum || anchorId.normAlbum !== candidateId.normAlbum) {
      return { match: false, sharedPerformer: false };
    }
    var aId = normalizeValidTracklistAlbumId(anchorRaw && anchorRaw.albumid);
    var cId = normalizeValidTracklistAlbumId(candidateRaw && candidateRaw.albumid);
    if (aId && cId && aId === cId) {
      var aSvc = trimStr(anchorRaw && anchorRaw.service).toLowerCase();
      var cSvc = trimStr(candidateRaw && candidateRaw.service).toLowerCase();
      if (!aSvc || !cSvc || aSvc === cSvc) {
        return { match: true, sharedPerformer: false };
      }
    }
    return { match: false, sharedPerformer: false };
  }

  function toNumericTrackNumber(rawNumber, fallbackNum) {
    var clean = trimStr(rawNumber);
    if (/^\d+$/.test(clean)) {
      return String(Number(clean));
    }
    var n = Number(fallbackNum);
    return Number.isFinite(n) && n > 0 ? String(Math.floor(n)) : '';
  }

  function extractReleaseTracklist(releaseObj, artistName, albumName, releaseGroupId, primaryTypeOverride) {
    if (!releaseObj || !Array.isArray(releaseObj.media) || releaseObj.media.length === 0) {
      return null;
    }
    var primaryType = trimStr(
      primaryTypeOverride ||
      (releaseObj['release-group'] && releaseObj['release-group']['primary-type']) ||
      ''
    );
    var sortedMedia = releaseObj.media.slice().sort(function (a, b) {
      return (Number(a && a.position) || 0) - (Number(b && b.position) || 0);
    });

    var allSideBasedMedia = sortedMedia.every(function (med) {
      var fmt = trimStr(med && med.format);
      if (/\b(?:vinyl|cassette|acetate|shellac)\b/i.test(fmt)) {
        return true;
      }
      var list = med && (Array.isArray(med.tracks) ? med.tracks : (Array.isArray(med.track) ? med.track : []));
      return Array.isArray(list) && list.length > 0 && /^[A-Z]\d+$/i.test(trimStr(list[0] && list[0].number));
    });

    var tracks = [];
    var discNumbers = [];
    var allDurationsKnown = true;
    var durationSum = 0;

    for (var mi = 0; mi < sortedMedia.length; mi += 1) {
      var med = sortedMedia[mi];
      if (!med) continue;
      var rawList = Array.isArray(med.tracks) ? med.tracks : (Array.isArray(med.track) ? med.track : []);
      if (rawList.length === 0) continue;

      var discNum = allSideBasedMedia
        ? 1
        : ((typeof med.position === 'number' && Number.isFinite(med.position) && med.position > 0)
            ? med.position
            : (discNumbers.length + 1));
      var discTitle = allSideBasedMedia ? '' : trimStr(med.title || '');
      if (discNumbers.indexOf(discNum) === -1) {
        discNumbers.push(discNum);
      }

      var sortedDiscTracks = rawList.slice().sort(function (a, b) {
        return (Number(a && a.position) || 0) - (Number(b && b.position) || 0);
      });

      for (var ti = 0; ti < sortedDiscTracks.length; ti += 1) {
        var tr = sortedDiscTracks[ti] || {};
        var trTitle = trimStr(tr.title || (tr.recording && tr.recording.title) || '');
        if (!trTitle) continue;
        var nextPos = tracks.length + 1;
        var discPos = allSideBasedMedia
          ? nextPos
          : ((typeof tr.position === 'number' && Number.isFinite(tr.position) && tr.position > 0)
              ? tr.position
              : (parseInt(tr.number, 10) || (ti + 1)));
        var numericLabel = allSideBasedMedia
          ? String(nextPos)
          : toNumericTrackNumber(tr.number, discPos);
        var lenMs = Number(tr.length) || Number(tr.recording && tr.recording.length) || 0;
        var durSecs = lenMs > 0 ? Math.max(1, Math.round(lenMs / 1000)) : null;
        if (durSecs !== null) {
          durationSum += durSecs;
        } else {
          allDurationsKnown = false;
        }
        tracks.push({
          position: nextPos,
          discTrackNumber: discPos,
          numberLabel: numericLabel,
          discNumber: discNum,
          discTitle: discTitle,
          title: trTitle,
          durationSecs: durSecs
        });
      }
    }

    if (tracks.length < 2 || (/^single$/i.test(primaryType) && tracks.length < 4)) {
      return null;
    }

    var relDate = trimStr(releaseObj.date || '');
    var yearMatch = relDate.match(/^(\d{4})/);
    return {
      artist: trimStr(artistName || ''),
      album: trimStr(albumName || releaseObj.title || ''),
      releaseTitle: trimStr(releaseObj.title || albumName || ''),
      releaseDate: relDate,
      releaseYear: yearMatch ? yearMatch[1] : '',
      releaseGroupId: trimStr(releaseGroupId || (releaseObj['release-group'] && releaseObj['release-group'].id) || ''),
      releaseId: trimStr(releaseObj.id || ''),
      primaryType: primaryType,
      discCount: Math.max(1, discNumbers.length),
      tracks: tracks,
      totalDurationSecs: allDurationsKnown ? durationSum : null,
      allDurationsKnown: allDurationsKnown,
      source: 'musicbrainz',
      sourceLabel: 'MusicBrainz'
    };
  }

  function releaseContainsTrackTitle(releaseObj, normTrackKey) {
    if (!normTrackKey || !releaseObj || !Array.isArray(releaseObj.media)) {
      return false;
    }
    for (var mi = 0; mi < releaseObj.media.length; mi += 1) {
      var med = releaseObj.media[mi];
      var list = med && (Array.isArray(med.tracks) ? med.tracks : (Array.isArray(med.track) ? med.track : []));
      if (!list) continue;
      for (var ti = 0; ti < list.length; ti += 1) {
        var tr = list[ti] || {};
        var tKey = normalizeTrackMatchKey(tr.title || (tr.recording && tr.recording.title) || '');
        if (tKey && tKey === normTrackKey) {
          return true;
        }
      }
    }
    return false;
  }

  function extractPlaylistAlbumRun(playlistQueue, status) {
    var songs = playlistQueue && Array.isArray(playlistQueue.songs) ? playlistQueue.songs : [];
    if (songs.length < 2) {
      return null;
    }
    var st = status || {};
    var statusId = resolveAlbumIdentityForTracklist(st);
    if (!statusId.valid || !statusId.albumKey) {
      return null;
    }
    var statusTitleNorm = statusId.normTitle || normalizeTrackMatchKey(st.title || '');
    var statusSongId = (typeof st.song === 'number' && Number.isFinite(st.song)) ? st.song : null;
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
        var candId = resolveAlbumIdentityForTracklist(songs[j]);
        if (candId.valid && candId.albumKey === statusId.albumKey &&
            (candId.normTitle === statusTitleNorm || normalizeTrackMatchKey(songs[j].title) === statusTitleNorm)) {
          currentIdx = j;
          break;
        }
      }
    }

    if (currentIdx === -1 || !songs[currentIdx]) {
      return null;
    }

    var activeId = resolveAlbumIdentityForTracklist(songs[currentIdx]);
    if (!activeId.valid || activeId.albumKey !== statusId.albumKey) {
      return null;
    }
    if (statusTitleNorm && activeId.normTitle !== statusTitleNorm &&
        normalizeTrackMatchKey(songs[currentIdx].title) !== statusTitleNorm) {
      return null;
    }

    var anchorSong = songs[currentIdx];
    var runPerformers = Object.create(null);
    var anchorPks = Array.isArray(activeId.performerKeys) ? activeId.performerKeys : [];
    for (var api = 0; api < anchorPks.length; api += 1) {
      runPerformers[anchorPks[api]] = true;
    }

    function absorbRunPerformers(idObj) {
      var pks = (idObj && Array.isArray(idObj.performerKeys)) ? idObj.performerKeys : [];
      for (var pi = 0; pi < pks.length; pi += 1) {
        runPerformers[pks[pi]] = true;
      }
    }

    var startIdx = currentIdx;
    while (startIdx > 0) {
      var prevSong = songs[startIdx - 1];
      var prevId = resolveAlbumIdentityForTracklist(prevSong);
      var prevCheck = isSameTracklistAlbumEntry(activeId, prevId, anchorSong, prevSong, runPerformers);
      if (!prevCheck.match) {
        break;
      }
      if (prevCheck.sharedPerformer) {
        absorbRunPerformers(prevId);
      }
      startIdx -= 1;
    }

    var endIdx = currentIdx;
    while (endIdx + 1 < songs.length) {
      var nextSong = songs[endIdx + 1];
      var nextId = resolveAlbumIdentityForTracklist(nextSong);
      var nextCheck = isSameTracklistAlbumEntry(activeId, nextId, anchorSong, nextSong, runPerformers);
      if (!nextCheck.match) {
        break;
      }
      if (nextCheck.sharedPerformer) {
        absorbRunPerformers(nextId);
      }
      endIdx += 1;
    }

    var runSongs = songs.slice(startIdx, endIdx + 1);
    var distinct = Object.create(null);
    var distinctCount = 0;
    for (var k = 0; k < runSongs.length; k += 1) {
      var tk = normalizeTrackMatchKey(runSongs[k] && runSongs[k].title);
      if (tk && !distinct[tk]) {
        distinct[tk] = true;
        distinctCount += 1;
      }
    }
    if (runSongs.length < 2 || distinctCount < 2) {
      return null;
    }

    return {
      songs: runSongs,
      currentIndex: currentIdx - startIdx
    };
  }

  /**
   * Merges BluOS /Playlist queue items and MusicBrainz release tracklist into a clean
   * factual tracklist view model (no AI summaries or annotations).
   */
  function buildTracklistViewData(params) {
    var opts = params || {};
    var status = opts.status || {};
    if (isNonTrackInput(status)) {
      return null;
    }
    var mbTracklist = opts.mbTracklist || null;
    var playlistRun = extractPlaylistAlbumRun(opts.playlistQueue, status);
    var mbTracks = (mbTracklist && Array.isArray(mbTracklist.tracks)) ? mbTracklist.tracks : [];
    var session = opts.albumSession || null;

    if (!playlistRun && mbTracks.length < 2) {
      return null;
    }

    var currentIndex = -1;
    var rows = [];
    var discNumbers = [];
    var canJump = false;
    var statusTotlen = (typeof status.totlen === 'number' && Number.isFinite(status.totlen) && status.totlen > 0)
      ? Math.round(status.totlen)
      : null;

    if (playlistRun) {
      currentIndex = playlistRun.currentIndex;
      var mbByNorm = Object.create(null);
      var mbNormList = [];
      for (var mi = 0; mi < mbTracks.length; mi += 1) {
        var mNorm = normalizeTrackMatchKey(mbTracks[mi].title);
        mbNormList.push(mNorm);
        if (mNorm && mbByNorm[mNorm] === undefined) {
          mbByNorm[mNorm] = { track: mbTracks[mi], idx: mi };
        }
      }
      var usedMb = Object.create(null);
      var sameLenFallback = mbTracks.length === playlistRun.songs.length;

      for (var qi = 0; qi < playlistRun.songs.length; qi += 1) {
        var qs = playlistRun.songs[qi] || {};
        var qTitle = trimStr(qs.title || '') || ('Track ' + String(qi + 1));
        var qNorm = normalizeTrackMatchKey(qTitle);
        var mbMatch = null;
        var exactHit = qNorm ? mbByNorm[qNorm] : null;
        if (exactHit && !usedMb[exactHit.idx]) {
          mbMatch = exactHit.track;
          usedMb[exactHit.idx] = true;
        }
        if (!mbMatch && qNorm && qNorm.length >= 4 && mbTracks.length > 0) {
          for (var fmi = 0; fmi < mbTracks.length; fmi += 1) {
            if (usedMb[fmi]) continue;
            var candidateNorm = mbNormList[fmi];
            if (candidateNorm && candidateNorm.length >= 4 &&
                qNorm.length >= candidateNorm.length * 0.65 &&
                candidateNorm.length >= qNorm.length * 0.65 &&
                (candidateNorm.indexOf(qNorm) !== -1 || qNorm.indexOf(candidateNorm) !== -1)) {
              mbMatch = mbTracks[fmi];
              usedMb[fmi] = true;
              break;
            }
          }
        }
        if (!mbMatch && sameLenFallback && !usedMb[qi]) {
          mbMatch = mbTracks[qi];
          usedMb[qi] = true;
        }
        var qDur = (typeof qs.totlen === 'number' && Number.isFinite(qs.totlen) && qs.totlen > 0)
          ? Math.round(qs.totlen)
          : null;
        var dur = qDur ||
          ((mbMatch && typeof mbMatch.durationSecs === 'number' && mbMatch.durationSecs > 0) ? mbMatch.durationSecs : null) ||
          (qi === currentIndex && statusTotlen ? statusTotlen : null);
        var discNo = (mbMatch && mbMatch.discNumber) ? mbMatch.discNumber : 1;
        var discTitle = (mbMatch && mbMatch.discTitle) ? mbMatch.discTitle : '';
        var numLabel = String(qi + 1);
        if (discNumbers.indexOf(discNo) === -1) {
          discNumbers.push(discNo);
        }
        var songId = (qs.id !== undefined && qs.id !== null && qs.id !== '') ? qs.id : null;
        if (songId !== null) {
          canJump = true;
        }
        rows.push({
          index: qi,
          position: qi + 1,
          numberLabel: numLabel,
          discNumber: discNo,
          discTitle: discTitle,
          title: qTitle,
          durationSecs: dur,
          queueSongId: songId,
          status: qi < currentIndex ? 'played' : (qi === currentIndex ? 'current' : 'upcoming')
        });
      }
      canJump = Boolean(canJump && opts.canMovePlayback !== false && opts.enablePlaybackControls !== false);
    } else {
      var curNorm = normalizeTrackMatchKey(status.title || '');
      if (curNorm) {
        for (var ti = 0; ti < mbTracks.length; ti += 1) {
          if (normalizeTrackMatchKey(mbTracks[ti].title) === curNorm) {
            currentIndex = ti;
            break;
          }
        }
      }
      if (currentIndex === -1 && session && typeof session.albumTrackNumber === 'number' && session.albumTrackNumber > 0) {
        var posIdx = session.albumTrackNumber - 1;
        if (posIdx >= 0 && posIdx < mbTracks.length) {
          currentIndex = posIdx;
        }
      }

      for (var bi = 0; bi < mbTracks.length; bi += 1) {
        var tr = mbTracks[bi];
        var dNo = tr.discNumber || 1;
        if (discNumbers.indexOf(dNo) === -1) {
          discNumbers.push(dNo);
        }
        var dSecs = (typeof tr.durationSecs === 'number' && tr.durationSecs > 0)
          ? tr.durationSecs
          : (bi === currentIndex && statusTotlen ? statusTotlen : null);
        rows.push({
          index: bi,
          position: tr.position || (bi + 1),
          numberLabel: toNumericTrackNumber(tr.numberLabel, tr.discTrackNumber || (bi + 1)),
          discNumber: dNo,
          discTitle: tr.discTitle || '',
          title: tr.title,
          durationSecs: dSecs,
          queueSongId: null,
          status: currentIndex >= 0
            ? (bi < currentIndex ? 'played' : (bi === currentIndex ? 'current' : 'upcoming'))
            : 'upcoming'
        });
      }
    }

    if (rows.length < 2) {
      return null;
    }

    var allDurationsKnown = true;
    var totalAlbumSecs = 0;
    var priorElapsedSecs = 0;
    var priorAllKnown = currentIndex >= 0;

    for (var ri = 0; ri < rows.length; ri += 1) {
      var rDur = rows[ri].durationSecs;
      if (typeof rDur === 'number' && rDur > 0) {
        totalAlbumSecs += rDur;
        if (currentIndex >= 0 && ri < currentIndex) {
          priorElapsedSecs += rDur;
        }
      } else {
        allDurationsKnown = false;
        if (currentIndex >= 0 && ri < currentIndex) {
          priorAllKnown = false;
        }
      }
    }

    var hasQueue = Boolean(playlistRun);
    var hasMb = mbTracks.length > 0;
    var sourceLabel = (hasQueue && hasMb)
      ? 'BluOS Queue \u2022 MusicBrainz'
      : (hasQueue ? 'BluOS Queue' : 'MusicBrainz');

    return {
      albumTitle: trimStr(status.album || (mbTracklist && (mbTracklist.releaseTitle || mbTracklist.album)) || ''),
      artistName: trimStr(status.artist || (mbTracklist && mbTracklist.artist) || ''),
      releaseYear: trimStr((mbTracklist && mbTracklist.releaseYear) || ''),
      discCount: Math.max(1, discNumbers.length),
      tracks: rows,
      currentIndex: currentIndex,
      trackNumber: currentIndex >= 0 ? (currentIndex + 1) : null,
      totalTracks: rows.length,
      priorElapsedSecs: priorAllKnown ? priorElapsedSecs : null,
      totalAlbumSecs: allDurationsKnown ? totalAlbumSecs : null,
      allDurationsKnown: allDurationsKnown,
      canJump: canJump,
      source: hasQueue ? (hasMb ? 'bluos+musicbrainz' : 'bluos') : 'musicbrainz',
      sourceLabel: sourceLabel
    };
  }

  // ============================================================================
  // 5. Prototype Fetchers Attached onto MetadataEngine
  // ============================================================================

  /**
   * Attaches catalog view fetchers onto `MetadataEngine.prototype`.
   */
  function attach(MetadataEngine) {
    MetadataEngine.prototype._normalizeLyricsPayload = normalizeLyricsPayload;

    /**
     * 1. Fetch Cover Art:
     * Prefers BluOS track.image (resolved against BluOS http://<ip>:<port> if relative),
     * falls back to MusicBrainz release-group search + Cover Art Archive front-500.
     */
    MetadataEngine.prototype.fetchCoverArt = function (track, options) {
      var self = this;
      var norm = normalizeTrack(track);
      var opts = options || {};
      var settings = self._safeGetSettings();

      if (norm.image) {
        if (/^(?:https?:|data:|blob:)/i.test(norm.image)) {
          return Promise.resolve({
            url: norm.image,
            source: 'bluos',
            sourceLabel: 'BluOS'
          });
        }
        if (norm.image.indexOf('//') === 0) {
          return Promise.resolve({
            url: 'http:' + norm.image,
            source: 'bluos',
            sourceLabel: 'BluOS'
          });
        }
        var bluosBase = resolveBluosBaseUrl(norm, settings);
        if (bluosBase) {
          var relPath = norm.image.charAt(0) === '/' ? norm.image : '/' + norm.image;
          return Promise.resolve({
            url: bluosBase + relPath,
            source: 'bluos',
            sourceLabel: 'BluOS'
          });
        }
      }

      return self._getMockSection(norm, 'coverArt').then(function (mockRes) {
        if (mockRes.handled) {
          var mockCover = mockRes.value;
          if (!mockCover) {
            return { url: '', source: 'none', sourceLabel: '' };
          }
          if (typeof mockCover === 'string') {
            return { url: mockCover, source: 'demo', sourceLabel: 'Demo Mode' };
          }
          if (mockCover.url) {
            return mockCover;
          }
          return { url: '', source: 'none', sourceLabel: '' };
        }

        return self.fetchCoverArtArchiveFallback(norm, opts);
      });
    };

    /**
     * Looks up a CORS-readable album cover URL via MusicBrainz release-group + Cover Art Archive
     * (cached in IndexedDB for standardTtlDays). Used both when BluOS has no cover image
     * and as the adaptive-color fallback when the primary cover CDN blocks CORS pixel reads.
     */
    MetadataEngine.prototype.fetchCoverArtArchiveFallback = function (track, options) {
      var self = this;
      var norm = normalizeTrack(track);
      var opts = options || {};
      var signal = opts.signal || null;
      var settings = self._safeGetSettings();

      if (!norm.artist && !norm.album && !norm.title) {
        return Promise.resolve({ url: '', source: 'none', sourceLabel: '' });
      }

      if (isNonTrackInput(norm)) {
        self._logDecision('metadata.coverArt', 'skipped_non_track_input', {
          title: norm.title,
          service: norm.service
        });
        return Promise.resolve({ url: '', source: 'none', sourceLabel: '' });
      }

      var cacheKey = buildVersionedCacheKey('cover', '', norm.artist, norm.album || norm.title, '');
      return self._cacheGet(cacheKey).then(function (cached) {
        if (cached && cached.url) {
          self._logDecision('metadata.coverArt', 'cache_hit', { cacheKey: cacheKey, source: cached.source || '' });
          return cached;
        }

        function persistCaaResult(rgId, decisionName, detail) {
          var caaResult = {
            url: 'https://coverartarchive.org/release-group/' + encodeURIComponent(rgId) + '/front-500',
            mbid: rgId,
            source: 'coverartarchive',
            sourceLabel: 'MusicBrainz / Cover Art Archive'
          };
          self._rememberDiscoveredReleaseGroup(norm.artist, norm.album, norm.title, rgId);
          self._logDecision('metadata.coverArt', decisionName, detail);
          var ttls = extractCacheTtlDays(settings);
          return self._cacheSet(cacheKey, caaResult, ttls.standardTtlDays).then(function () {
            return caaResult;
          });
        }

        var knownRgId = trimStr(opts.releaseGroupId) || self._lookupDiscoveredReleaseGroup(norm.artist, norm.album, norm.title);
        if (knownRgId) {
          return persistCaaResult(knownRgId, 'musicbrainz_credits_reused', { mbid: knownRgId });
        }

        var targetTitle = norm.album || norm.title;
        if (!targetTitle) {
          self._logDecision('metadata.coverArt', 'skipped_empty_query', {});
          return { url: '', source: 'none', sourceLabel: '' };
        }

        return self._findMusicBrainzReleaseGroup(norm.artist, targetTitle, signal).then(function (rgRes) {
          if (!rgRes || !rgRes.groups || rgRes.groups.length === 0) {
            self._logDecision('metadata.coverArt', 'musicbrainz_no_match', { ok: Boolean(rgRes && rgRes.ok), status: (rgRes && rgRes.status) || 0 });
            return { url: '', source: 'none', sourceLabel: '' };
          }
          var chosen = rgRes.chosen;
          if (!chosen || !chosen.id) {
            self._logDecision('metadata.coverArt', 'musicbrainz_missing_id', {});
            return { url: '', source: 'none', sourceLabel: '' };
          }

          return persistCaaResult(chosen.id, 'musicbrainz_selected', {
            mbid: chosen.id,
            primaryType: chosen['primary-type'] || '',
            candidateCount: rgRes.groups.length
          });
        });
      });
    };

    /**
     * Resolves opposite-script artist aliases (e.g. Hebrew -> English via Wikipedia
     * langlinks or MusicBrainz artist search) and caches them per artist.
     */
    MetadataEngine.prototype._resolveCrossScriptArtistAliases = function (artist, title, options) {
      var self = this;
      var cleanArtist = trimStr(artist);
      var cleanTitle = trimStr(title);
      var opts = options || {};
      var signal = opts.signal || null;

      if (!cleanArtist || isPlaceholderArtist(cleanArtist)) {
        return Promise.resolve([]);
      }
      if (!containsNonLatinScript(cleanArtist) && !containsNonLatinScript(cleanTitle)) {
        return Promise.resolve([]);
      }

      var settings = self._safeGetSettings();
      var ttls = extractCacheTtlDays(settings);
      var aliasCacheKey = buildVersionedCacheKey('lyricsArtistAlias', '', cleanArtist, '', '');

      return self._cacheGet(aliasCacheKey).then(function (cached) {
        if (cached && Array.isArray(cached.aliases)) {
          return cached.aliases.slice(0, 2);
        }

        var aliases = [];
        var seenNorm = Object.create(null);
        var hadAnyCleanHttpResponse = false;

        function pushAlias(raw) {
          if (aliases.length >= 2) return;
          var cleaned = cleanCrossScriptArtistAlias(raw, cleanArtist);
          if (!cleaned) return;
          var normKey = normalizeKeyPart(cleaned);
          if (!normKey || seenNorm[normKey]) return;
          seenNorm[normKey] = true;
          aliases.push(cleaned);
        }

        var wikiUrl = '';
        if (containsHebrewScript(cleanArtist)) {
          wikiUrl = 'https://he.wikipedia.org/w/api.php?action=query&titles=' +
            encodeURIComponent(cleanArtist) +
            '&prop=langlinks&lllang=en&redirects=1&format=json&origin=*';
        } else if (!containsNonLatinScript(cleanArtist) && containsHebrewScript(cleanTitle)) {
          wikiUrl = 'https://en.wikipedia.org/w/api.php?action=query&titles=' +
            encodeURIComponent(cleanArtist) +
            '&prop=langlinks&lllang=he&redirects=1&format=json&origin=*';
        }

        var wikiPromise = wikiUrl
          ? self._fetchJson(wikiUrl, { signal: signal })
          : Promise.resolve(null);

        return wikiPromise.then(function (wikiRes) {
          if (wikiRes && wikiRes.ok && !wikiRes.networkError) {
            hadAnyCleanHttpResponse = true;
            var pages = (wikiRes.data && wikiRes.data.query && wikiRes.data.query.pages) || null;
            if (pages && typeof pages === 'object') {
              var pageKeys = Object.keys(pages);
              for (var pk = 0; pk < pageKeys.length; pk += 1) {
                var page = pages[pageKeys[pk]];
                var langlinks = page && Array.isArray(page.langlinks) ? page.langlinks : [];
                for (var li = 0; li < langlinks.length; li += 1) {
                  pushAlias(langlinks[li] && langlinks[li]['*']);
                }
              }
            }
          }

          if (aliases.length > 0 || (signal && signal.aborted)) {
            return aliases;
          }

          var mbUrl = 'https://musicbrainz.org/ws/2/artist?query=' +
            encodeURIComponent('artist:"' + escapeLucenePhrase(cleanArtist) + '"') +
            '&fmt=json&limit=3';
          return self._fetchMusicBrainzJson(mbUrl, { signal: signal }).then(function (mbRes) {
            if (mbRes && mbRes.ok && !mbRes.networkError) {
              hadAnyCleanHttpResponse = true;
              var artists = (mbRes.data && Array.isArray(mbRes.data.artists)) ? mbRes.data.artists : [];
              for (var ai = 0; ai < artists.length && aliases.length < 2; ai += 1) {
                var a = artists[ai];
                if (!a || (typeof a.score === 'number' && a.score < 85)) continue;
                var aAliases = Array.isArray(a.aliases) ? a.aliases : [];
                for (var pi = 0; pi < aAliases.length; pi += 1) {
                  if (aAliases[pi] && aAliases[pi].primary) {
                    pushAlias(aAliases[pi].name);
                  }
                }
                for (var oi = 0; oi < aAliases.length; oi += 1) {
                  if (aAliases[oi] && !aAliases[oi].primary) {
                    pushAlias(aAliases[oi].name);
                  }
                }
                pushAlias(a.name);
                pushAlias(flipSortNameIfPerson(a['sort-name']));
              }
            }
            return aliases;
          });
        }).then(function (resolvedAliases) {
          if (resolvedAliases.length > 0 || hadAnyCleanHttpResponse) {
            return self._cacheSet(aliasCacheKey, { aliases: resolvedAliases }, ttls.standardTtlDays).then(function () {
              return resolvedAliases;
            });
          }
          return resolvedAliases;
        });
      });
    };

    /**
     * 2. Fetch Lyrics:
     * Queries LRCLIB /api/get then falls back to /api/search?q=... (and cross-script
     * artist alias search when applicable); parses syncedLyrics via LrcParser.parseLrc
     * and caches synced, unsynced, and not-found results with separate TTLs.
     */
    MetadataEngine.prototype.fetchLyrics = function (track, options) {
      var self = this;
      var norm = normalizeTrack(track);
      var opts = options || {};
      var signal = opts.signal || null;
      var emptyResult = {
        synced: false,
        plainLyrics: '',
        lines: [],
        offsetMs: 0,
        instrumental: false,
        source: 'none',
        sourceLabel: ''
      };

      return self._getMockSection(norm, 'lyrics').then(function (mockRes) {
        if (mockRes.handled) {
          return mockRes.value ? self._normalizeLyricsPayload(mockRes.value) : emptyResult;
        }

        if (isNonTrackInput(norm)) {
          self._logDecision('metadata.lyrics', 'skipped_non_track_input', {
            title: norm.title,
            service: norm.service
          });
          return emptyResult;
        }

        if (isStationOnlyRadio(norm)) {
          self._logDecision('metadata.lyrics', 'skipped_station_only_radio', {
            title: norm.title,
            station: norm.station,
            service: norm.service
          });
          return emptyResult;
        }

        if (isPlaceholderTitle(norm.title) || isPlaceholderArtist(norm.artist)) {
          self._logDecision('metadata.lyrics', 'skipped_placeholder_title_or_artist', {
            title: norm.title,
            artist: norm.artist
          });
          return emptyResult;
        }

        var forceUnsynced = Boolean(opts.forceUnsynced || (norm.isLiveRadio && !(norm.duration > 0)));
        function applyRadioUnsyncedOverride(lyricsObj) {
          if (!forceUnsynced || !lyricsObj || !lyricsObj.synced) {
            return lyricsObj;
          }
          return Object.assign({}, lyricsObj, {
            synced: false,
            lines: [],
            offsetMs: 0
          });
        }

        var settings = self._safeGetSettings();
        var ttls = extractCacheTtlDays(settings);
        var cacheKey = buildVersionedCacheKey('lyrics', '', norm.artist, norm.album, norm.title);

        return self._cacheGet(cacheKey).then(function (cached) {
          if (cached && typeof cached === 'object') {
            self._logDecision('metadata.lyrics', 'cache_hit', {
              cacheKey: cacheKey,
              synced: Boolean(cached.synced),
              linesCount: Array.isArray(cached.lines) ? cached.lines.length : 0,
              hasPlain: Boolean(cached.plainLyrics)
            });
            return applyRadioUnsyncedOverride(cached);
          }

          var parser = getLrcParser();

          function formatCandidate(candidate) {
            if (!candidate) {
              return Object.assign({}, emptyResult);
            }
            if (hasNonEmptyText(candidate.syncedLyrics) && parser) {
              var parsed = parser.parseLrc(candidate.syncedLyrics);
              var hasMeaningfulLines = parsed.hasTimestamps && parsed.lines.some(function (line) {
                return hasNonEmptyText(line.text);
              });
              if (hasMeaningfulLines) {
                var derivedPlain = trimStr(candidate.plainLyrics) || parsed.lines
                  .map(function (line) { return line.text; })
                  .filter(Boolean)
                  .join('\n');
                return {
                  synced: true,
                  lines: parsed.lines,
                  offsetMs: parsed.offsetMs,
                  plainLyrics: derivedPlain,
                  instrumental: Boolean(candidate.instrumental),
                  source: 'lrclib',
                  sourceLabel: 'LRCLIB'
                };
              }
            }

            if (hasNonEmptyText(candidate.plainLyrics)) {
              return {
                synced: false,
                plainLyrics: candidate.plainLyrics.trim(),
                lines: [],
                offsetMs: 0,
                instrumental: Boolean(candidate.instrumental),
                source: 'lrclib',
                sourceLabel: 'LRCLIB'
              };
            }

            return {
              synced: false,
              plainLyrics: '',
              lines: [],
              offsetMs: 0,
              instrumental: Boolean(candidate.instrumental),
              source: 'lrclib',
              sourceLabel: 'LRCLIB'
            };
          }

          var getPromise;
          if (norm.artist && norm.title) {
            var params = new URLSearchParams();
            params.set('artist_name', norm.artist);
            params.set('track_name', norm.title);
            if (norm.album) {
              params.set('album_name', norm.album);
            }
            if (norm.duration > 0) {
              params.set('duration', String(Math.round(norm.duration)));
            }
            getPromise = self._fetchJson('https://lrclib.net/api/get?' + params.toString(), { signal: signal });
          } else {
            getPromise = Promise.resolve({ ok: false, status: 404, data: null, networkError: false });
          }

          return getPromise.then(function (getRes) {
            if (getRes.ok && getRes.data && (hasNonEmptyText(getRes.data.syncedLyrics) || hasNonEmptyText(getRes.data.plainLyrics))) {
              var exactFormatted = formatCandidate(getRes.data);
              var exactTtl = exactFormatted.synced ? ttls.standardTtlDays : ttls.unsyncedLyricsTtlDays;
              self._logDecision('metadata.lyrics', 'lrclib_exact_hit', {
                synced: exactFormatted.synced,
                linesCount: exactFormatted.lines.length,
                hasPlain: Boolean(exactFormatted.plainLyrics),
                ttlDays: exactTtl
              });
              return self._cacheSet(cacheKey, exactFormatted, exactTtl).then(function () {
                return applyRadioUnsyncedOverride(exactFormatted);
              });
            }

            var searchQuery = [norm.artist, norm.title].filter(Boolean).join(' ').trim();
            if (!searchQuery) {
              self._logDecision('metadata.lyrics', 'skipped_empty_search_query', {});
              return emptyResult;
            }

            var searchUrl = 'https://lrclib.net/api/search?q=' + encodeURIComponent(searchQuery);
            return self._fetchJson(searchUrl, { signal: signal }).then(function (searchRes) {
              var candidateCount = (searchRes.ok && Array.isArray(searchRes.data)) ? searchRes.data.length : 0;
              var primaryPick = candidateCount > 0
                ? pickBestLrclibCandidate(searchRes.data, [norm.artist], norm.title, norm.album, norm.duration)
                : { candidate: null, score: -1 };
              var bestCandidate = primaryPick.candidate;
              var bestScore = primaryPick.score;

              if (!bestCandidate && getRes.ok && getRes.data && (hasNonEmptyText(getRes.data.syncedLyrics) || hasNonEmptyText(getRes.data.plainLyrics) || getRes.data.instrumental === true)) {
                bestCandidate = getRes.data;
              }

              var needAliasFallback = Boolean(
                !bestCandidate &&
                !searchRes.networkError &&
                norm.artist &&
                norm.title &&
                !isPlaceholderArtist(norm.artist) &&
                (containsNonLatinScript(norm.artist) || containsNonLatinScript(norm.title))
              );

              var aliasPromise = needAliasFallback
                ? self._resolveCrossScriptArtistAliases(norm.artist, norm.title, { signal: signal }).then(function (aliases) {
                    var list = Array.isArray(aliases) ? aliases.slice(0, 2) : [];
                    var acceptedArtists = [norm.artist].concat(list);
                    var aliasesTried = [];
                    var matchedAlias = '';
                    var hadAliasNetErr = false;

                    function tryNextAlias(idx) {
                      if (idx >= list.length || (signal && signal.aborted)) {
                        return Promise.resolve({
                          candidate: null,
                          score: -1,
                          candidateCount: candidateCount,
                          aliasesTried: aliasesTried,
                          matchedAlias: '',
                          hadNetworkError: hadAliasNetErr
                        });
                      }
                      var alias = list[idx];
                      aliasesTried.push(alias);
                      var aliasQuery = [alias, norm.title].filter(Boolean).join(' ').trim();
                      var aliasUrl = 'https://lrclib.net/api/search?q=' + encodeURIComponent(aliasQuery);
                      return self._fetchJson(aliasUrl, { signal: signal }).then(function (aliasRes) {
                        if (aliasRes.networkError) {
                          hadAliasNetErr = true;
                        }
                        var aliasItems = (aliasRes.ok && Array.isArray(aliasRes.data)) ? aliasRes.data : [];
                        var picked = pickBestLrclibCandidate(aliasItems, acceptedArtists, norm.title, norm.album, norm.duration);
                        if (picked.candidate) {
                          matchedAlias = alias;
                          return {
                            candidate: picked.candidate,
                            score: picked.score,
                            candidateCount: aliasItems.length,
                            aliasesTried: aliasesTried,
                            matchedAlias: matchedAlias,
                            hadNetworkError: hadAliasNetErr
                          };
                        }
                        return tryNextAlias(idx + 1);
                      });
                    }

                    return tryNextAlias(0);
                  })
                : Promise.resolve({
                    candidate: null,
                    score: -1,
                    candidateCount: candidateCount,
                    aliasesTried: [],
                    matchedAlias: '',
                    hadNetworkError: false
                  });

              return aliasPromise.then(function (aliasOutcome) {
                var matchedAlias = '';
                var aliasesTried = aliasOutcome.aliasesTried || [];
                var finalCandidateCount = candidateCount;
                if (!bestCandidate && aliasOutcome.candidate) {
                  bestCandidate = aliasOutcome.candidate;
                  bestScore = aliasOutcome.score;
                  matchedAlias = aliasOutcome.matchedAlias;
                  finalCandidateCount = aliasOutcome.candidateCount;
                }

                var formatted = bestCandidate ? formatCandidate(bestCandidate) : Object.assign({}, emptyResult);
                var hadTransientError = Boolean(
                  (getRes.networkError && searchRes.networkError) ||
                  (!bestCandidate && (searchRes.networkError || aliasOutcome.hadNetworkError))
                );
                var ttlDays = formatted.synced
                  ? ttls.standardTtlDays
                  : ((hasNonEmptyText(formatted.plainLyrics) || formatted.instrumental)
                      ? ttls.unsyncedLyricsTtlDays
                      : Math.min(NOT_FOUND_LYRICS_TTL_DAYS, ttls.unsyncedLyricsTtlDays));
                var decisionName = bestCandidate
                  ? (matchedAlias ? 'lrclib_alias_search_selected' : 'lrclib_search_selected')
                  : 'lrclib_not_found';

                self._logDecision('metadata.lyrics', decisionName, {
                  candidateCount: finalCandidateCount,
                  bestScore: bestScore,
                  chosenTrack: bestCandidate ? (bestCandidate.trackName || '') : '',
                  chosenArtist: bestCandidate ? (bestCandidate.artistName || '') : '',
                  chosenDuration: bestCandidate ? bestCandidate.duration : null,
                  synced: formatted.synced,
                  linesCount: formatted.lines.length,
                  hasPlain: Boolean(formatted.plainLyrics),
                  aliasesTried: aliasesTried,
                  matchedAlias: matchedAlias,
                  ttlDays: ttlDays,
                  hadTransientError: hadTransientError
                });
                if (!hadTransientError && (!searchRes.networkError || bestCandidate)) {
                  return self._cacheSet(cacheKey, formatted, ttlDays).then(function () {
                    return applyRadioUnsyncedOverride(formatted);
                  });
                }

                return applyRadioUnsyncedOverride(formatted);
              });
            });
          });
        });
      });
    };

    /**
     * 3. Fetch Artist Profile:
     * Queries TheAudioDB search.php?s=..., falls back to Wikipedia REST page summary.
     */
    MetadataEngine.prototype.fetchArtistProfile = function (track, options) {
      var self = this;
      var norm = normalizeTrack(track);
      var opts = options || {};
      var signal = opts.signal || null;

      return self._getMockSection(norm, 'artist').then(function (mockRes) {
        if (mockRes.handled) {
          return mockRes.value;
        }

        if (isNonTrackInput(norm)) {
          self._logDecision('metadata.artist', 'skipped_non_track_input', {
            title: norm.title,
            service: norm.service
          });
          return null;
        }

        if (isPlaceholderArtist(norm.artist)) {
          self._logDecision('metadata.artist', 'skipped_placeholder_artist', { artist: norm.artist });
          return null;
        }

        var settings = self._safeGetSettings();
        var apis = extractApiSettings(settings);
        var ttls = extractCacheTtlDays(settings);
        var cacheKey = buildVersionedCacheKey('artist', '', norm.artist, '', '');

        return self._cacheGet(cacheKey).then(function (cached) {
          if (cached) {
            self._logDecision('metadata.artist', 'cache_hit', { cacheKey: cacheKey, source: cached.source || '' });
            return cached;
          }

          var MIN_RICH_TADB_BLURB_CHARS = 120;

          function lookupArtistByName(targetArtist) {
            var tadbPromise;
            if (apis.theAudioDbApiKey) {
              var tadbUrl = 'https://www.theaudiodb.com/api/v1/json/' +
                encodeURIComponent(apis.theAudioDbApiKey) +
                '/search.php?s=' +
                encodeURIComponent(targetArtist);
              tadbPromise = self._fetchJson(tadbUrl, { signal: signal });
            } else {
              tadbPromise = Promise.resolve({ ok: false, status: 0, data: null, networkError: false });
            }

            return tadbPromise.then(function (res) {
              var tadbArtist = null;
              if (res.ok && res.data && Array.isArray(res.data.artists) && res.data.artists.length > 0) {
                var a = res.data.artists[0];
                var fanartUrls = uniqueStrings([
                  a.strArtistFanart,
                  a.strArtistFanart2,
                  a.strArtistFanart3,
                  a.strArtistFanart4,
                  a.strArtistWideThumb
                ]);
                tadbArtist = {
                  name: trimStr(a.strArtist) || targetArtist,
                  bio: normalizeMultiline(a.strBiography || a.strBiographyEN),
                  fanartUrl: fanartUrls[0] || '',
                  fanartUrls: fanartUrls,
                  logoUrl: trimStr(a.strArtistLogo),
                  thumbUrl: trimStr(a.strArtistThumb),
                  country: trimStr(a.strCountry),
                  formedYear: a.intFormedYear ? String(a.intFormedYear).trim() : '',
                  genre: trimStr(a.strGenre),
                  style: trimStr(a.strStyle),
                  source: 'theaudiodb',
                  sourceLabel: 'TheAudioDB'
                };
              }

              if (tadbArtist && tadbArtist.bio && tadbArtist.bio.length >= MIN_RICH_TADB_BLURB_CHARS) {
                return {
                  profile: tadbArtist,
                  tadbArtist: tadbArtist,
                  wiki: null
                };
              }

              var artistCandidates = buildArtistWikiCandidates(targetArtist, containsHebrewScript(norm.title));
              return self._fetchWikipediaSummary(artistCandidates, signal, 'en', isValidArtistWikipediaSummary).then(function (directWiki) {
                return directWiki || self._searchArtistWikipediaSummary(targetArtist, signal);
              }).then(function (wiki) {
                var profile = null;
                if (wiki && wiki.extract) {
                  var hasShortTadbBio = Boolean(tadbArtist && tadbArtist.bio);
                  var wikiIsRicher = !hasShortTadbBio || wiki.extract.length > tadbArtist.bio.length;
                  if (wikiIsRicher) {
                    profile = {
                      name: (tadbArtist && tadbArtist.name) || targetArtist,
                      bio: wiki.extract,
                      fanartUrl: (tadbArtist && tadbArtist.fanartUrl) || '',
                      fanartUrls: (tadbArtist && Array.isArray(tadbArtist.fanartUrls)) ? tadbArtist.fanartUrls.slice() : [],
                      logoUrl: (tadbArtist && tadbArtist.logoUrl) || '',
                      thumbUrl: (tadbArtist && tadbArtist.thumbUrl) || wiki.thumbUrl || '',
                      country: (tadbArtist && tadbArtist.country) || '',
                      formedYear: (tadbArtist && tadbArtist.formedYear) || '',
                      genre: (tadbArtist && tadbArtist.genre) || '',
                      style: (tadbArtist && tadbArtist.style) || '',
                      wikiUrl: wiki.wikiUrl || '',
                      source: hasShortTadbBio ? 'theaudiodb+wikipedia' : 'wikipedia',
                      sourceLabel: hasShortTadbBio ? 'TheAudioDB \u2022 Enriched by Wikipedia' : 'Wikipedia'
                    };
                  } else {
                    profile = tadbArtist;
                  }
                } else if (tadbArtist && (tadbArtist.bio || tadbArtist.fanartUrl || tadbArtist.thumbUrl)) {
                  profile = tadbArtist;
                }
                return {
                  profile: profile,
                  tadbArtist: tadbArtist,
                  wiki: wiki || null
                };
              });
            });
          }

          return lookupArtistByName(norm.artist).then(function (primaryOutcome) {
            if (primaryOutcome && primaryOutcome.profile) {
              return Object.assign({}, primaryOutcome, {
                usedPrimaryArtistFallback: false,
                primaryArtist: ''
              });
            }
            var primaryArtist = extractPrimaryArtist(norm.artist);
            if (!primaryArtist || isPlaceholderArtist(primaryArtist)) {
              return Object.assign({}, primaryOutcome, {
                usedPrimaryArtistFallback: false,
                primaryArtist: ''
              });
            }
            return lookupArtistByName(primaryArtist).then(function (fallbackOutcome) {
              return Object.assign({}, fallbackOutcome, {
                usedPrimaryArtistFallback: true,
                primaryArtist: primaryArtist
              });
            });
          }).then(function (outcome) {
            var profile = outcome && outcome.profile ? outcome.profile : null;
            var tadbArtist = outcome && outcome.tadbArtist ? outcome.tadbArtist : null;
            var wiki = outcome && outcome.wiki ? outcome.wiki : null;

            self._logDecision('metadata.artist', profile ? ('selected_' + profile.source) : 'not_found', {
              hadTadbImageOnly: Boolean(tadbArtist && !tadbArtist.bio),
              hadShortTadbBio: Boolean(tadbArtist && tadbArtist.bio && tadbArtist.bio.length < MIN_RICH_TADB_BLURB_CHARS),
              fanartCount: profile && Array.isArray(profile.fanartUrls) ? profile.fanartUrls.length : 0,
              wikiTitle: wiki ? wiki.title : '',
              bioLen: profile && profile.bio ? profile.bio.length : 0,
              usedPrimaryArtistFallback: Boolean(outcome && outcome.usedPrimaryArtistFallback),
              primaryArtist: (outcome && outcome.primaryArtist) || ''
            });

            if (!profile) {
              return null;
            }

            return self._cacheSet(cacheKey, profile, ttls.standardTtlDays).then(function () {
              return profile;
            });
          });
        });
      });
    };

    /**
     * 4. Fetch Album Deep-Dive:
     * Queries TheAudioDB searchalbum.php?s=...&a=..., falls back to Wikipedia album summary
     * ({album} (album) then {album}) and optional Gemini summary when Wikipedia extract exists
     * and TheAudioDB description is absent.
     */
    MetadataEngine.prototype.fetchAlbumDeepDive = function (track, options) {
      var self = this;
      var norm = normalizeTrack(track);
      var opts = options || {};
      var signal = opts.signal || null;

      return self._getMockSection(norm, 'album').then(function (mockRes) {
        if (mockRes.handled) {
          return mockRes.value;
        }

        if (isNonTrackInput(norm)) {
          self._logDecision('metadata.album', 'skipped_non_track_input', {
            title: norm.title,
            service: norm.service
          });
          return null;
        }

        if (!norm.album) {
          self._logDecision('metadata.album', 'skipped_empty_album', {});
          return null;
        }

        var settings = self._safeGetSettings();
        var apis = extractApiSettings(settings);
        var ttls = extractCacheTtlDays(settings);
        var albumAiModel = typeof resolveGeminiModelForTier === 'function'
          ? resolveGeminiModelForTier(apis.geminiModel, 'structured')
          : apis.geminiModel;
        var cacheVariant = apis.geminiApiKey
          ? ('ai:' + albumAiModel + (apis.enableGeminiSearchGrounding === false ? ':noground' : ''))
          : 'standard';
        var cacheKey = buildVersionedCacheKey('album', cacheVariant, norm.artist, norm.album, '');

        return self._cacheGet(cacheKey).then(function (cached) {
          if (cached) {
            self._logDecision('metadata.album', 'cache_hit', { cacheKey: cacheKey, source: cached.source || '' });
            return cached;
          }

          var tadbPromise;
          if (norm.artist && apis.theAudioDbApiKey) {
            var tadbUrl = 'https://www.theaudiodb.com/api/v1/json/' +
              encodeURIComponent(apis.theAudioDbApiKey) +
              '/searchalbum.php?s=' +
              encodeURIComponent(norm.artist) +
              '&a=' +
              encodeURIComponent(norm.album);
            tadbPromise = self._fetchJson(tadbUrl, { signal: signal });
          } else {
            tadbPromise = Promise.resolve({ ok: false, status: 0, data: null, networkError: false });
          }

          return tadbPromise.then(function (res) {
            if (!res.ok && norm.artist && apis.theAudioDbApiKey) {
              var legacyAlbumUrl = 'https://www.theaudiodb.com/api/v1/json/' +
                encodeURIComponent(apis.theAudioDbApiKey) +
                '/album.php?s=' +
                encodeURIComponent(norm.artist) +
                '&a=' +
                encodeURIComponent(norm.album);
              return self._fetchJson(legacyAlbumUrl, { signal: signal }).then(function (legacyRes) {
                return legacyRes.ok ? legacyRes : res;
              });
            }
            return res;
          }).then(function (res) {
            var tadbAlbum = null;
            if (res.ok && res.data && Array.isArray(res.data.album) && res.data.album.length > 0) {
              var alb = res.data.album[0];
              var albDesc = normalizeMultiline(alb.strDescription || alb.strDescriptionEN);
              var albCritic = normalizeMultiline(alb.strReview);
              if (albCritic && albDesc && albCritic.toLowerCase() === albDesc.toLowerCase()) {
                albCritic = '';
              }
              var primaryAlbumText = albDesc || albCritic;
              tadbAlbum = {
                title: trimStr(alb.strAlbum) || norm.album,
                artist: trimStr(alb.strArtist) || norm.artist,
                description: albDesc,
                criticReview: albCritic,
                review: primaryAlbumText,
                year: alb.intYearReleased ? String(alb.intYearReleased).trim() : '',
                label: trimStr(alb.strLabel),
                genre: trimStr(alb.strGenre),
                style: trimStr(alb.strStyle),
                thumbUrl: trimStr(alb.strAlbumThumb),
                backCoverUrl: trimStr(alb.strAlbumBack),
                cdArtUrl: trimStr(alb.strAlbumCDart),
                isAiGenerated: false,
                badgeText: '',
                modelLabel: '',
                source: 'theaudiodb',
                sourceLabel: 'TheAudioDB'
              };
            }

            var MIN_RICH_TADB_BLURB_CHARS = 120;
            var tadbFullLen = ((tadbAlbum && tadbAlbum.description) ? tadbAlbum.description.length : 0) +
              ((tadbAlbum && tadbAlbum.criticReview) ? tadbAlbum.criticReview.length : 0);
            if (tadbAlbum && tadbAlbum.review && tadbFullLen >= MIN_RICH_TADB_BLURB_CHARS) {
              self._logDecision('metadata.album', 'selected_theaudiodb', {
                hasDescription: Boolean(tadbAlbum.description),
                hasReview: Boolean(tadbAlbum.criticReview),
                hasBackCover: Boolean(tadbAlbum.backCoverUrl),
                hasCdArt: Boolean(tadbAlbum.cdArtUrl),
                reviewLen: tadbAlbum.review.length
              });
              return self._cacheSet(cacheKey, tadbAlbum, ttls.standardTtlDays).then(function () {
                return tadbAlbum;
              });
            }

            var wikiCandidates = buildMediaWikiCandidates(norm.album, 'album', norm.artist, containsHebrewScript(norm.album));

            return self._fetchWikipediaSummary(wikiCandidates, signal).then(function (directWiki) {
              var directAccepted = Boolean(directWiki && directWiki.extract && isValidAlbumWikipediaSummary(directWiki, norm.artist, norm.album));
              if (directWiki && directWiki.extract && !directAccepted) {
                self._logDecision('metadata.album', 'rejected_wikipedia_mismatch', {
                  wikiTitle: directWiki.title || '',
                  album: norm.album
                });
              }
              if (directAccepted) {
                return directWiki;
              }
              return self._searchAlbumWikipediaSummary(norm.artist, norm.album, signal, directWiki ? [directWiki.title] : []);
            }).then(function (wiki) {
              var wikiAccepted = Boolean(wiki && wiki.extract && isValidAlbumWikipediaSummary(wiki, norm.artist, norm.album));
              var hasShortTadbReview = Boolean(tadbAlbum && tadbAlbum.review);
              var wikiIsRicher = Boolean(wikiAccepted && (!hasShortTadbReview || wiki.extract.length > tadbAlbum.review.length));
              if (wikiAccepted && wikiIsRicher) {
                var baseAlbum = {
                  title: (tadbAlbum && tadbAlbum.title) || norm.album,
                  artist: (tadbAlbum && tadbAlbum.artist) || norm.artist,
                  description: wiki.extract,
                  criticReview: (tadbAlbum && tadbAlbum.criticReview) || '',
                  review: wiki.extract,
                  year: (tadbAlbum && tadbAlbum.year) || '',
                  label: (tadbAlbum && tadbAlbum.label) || '',
                  genre: (tadbAlbum && tadbAlbum.genre) || '',
                  style: (tadbAlbum && tadbAlbum.style) || '',
                  thumbUrl: (tadbAlbum && tadbAlbum.thumbUrl) || wiki.thumbUrl || '',
                  backCoverUrl: (tadbAlbum && tadbAlbum.backCoverUrl) || '',
                  cdArtUrl: (tadbAlbum && tadbAlbum.cdArtUrl) || '',
                  wikiUrl: wiki.wikiUrl || '',
                  isAiGenerated: false,
                  badgeText: '',
                  modelLabel: '',
                  source: hasShortTadbReview ? 'theaudiodb+wikipedia' : 'wikipedia',
                  sourceLabel: hasShortTadbReview ? 'TheAudioDB \u2022 Enriched by Wikipedia' : 'Wikipedia'
                };

                if (apis.geminiApiKey) {
                  var prompt = [
                    'Summarize the album "' + baseAlbum.title + '"' +
                      (baseAlbum.artist ? ' by ' + baseAlbum.artist : '') +
                      ' in 3 to 5 concise, informative sentences suitable for a Hi-Fi Now Playing TV display.',
                    'Focus on musical style, recording context, and critical or historical significance.',
                    'Write plain prose only (no markdown asterisks and no meta-references such as "Based on the provided context").',
                    'If the verified context below does not actually describe this album by ' + (baseAlbum.artist || 'this artist') + ', return {"summary": ""} rather than writing an apology or explanation.',
                    'Stay grounded in the verified Wikipedia context below without inventing facts:',
                    '',
                    wiki.extract.slice(0, 2500)
                  ].join('\n');

                  return self._callGemini(prompt, {
                    temperature: 0.4,
                    tier: 'structured',
                    signal: signal
                  }).then(function (geminiRes) {
                    if (geminiRes.ok && geminiRes.text) {
                      var payload = extractAlbumGeminiPayload(geminiRes.text);
                      if (!payload.summary || isAiRefusalOrErrorText(payload.summary)) {
                        self._logDecision('metadata.album', 'rejected_gemini_refusal', {
                          wikiTitle: wiki.title,
                          model: geminiRes.model,
                          preview: String(geminiRes.text || '').slice(0, 160),
                          wasJson: payload.wasJson
                        });
                        if (tadbAlbum && (tadbAlbum.review || tadbAlbum.label || tadbAlbum.year)) {
                          self._logDecision('metadata.album', tadbAlbum.review ? 'selected_theaudiodb' : 'selected_theaudiodb_meta_only', {
                            label: tadbAlbum.label,
                            year: tadbAlbum.year,
                            reviewLen: tadbAlbum.review ? tadbAlbum.review.length : 0
                          });
                          return self._cacheSet(cacheKey, tadbAlbum, ttls.standardTtlDays).then(function () {
                            return tadbAlbum;
                          });
                        }
                        return null;
                      }
                      var aiAlbum = Object.assign({}, baseAlbum, {
                        description: payload.summary,
                        review: payload.summary,
                        isAiGenerated: true,
                        badgeText: AI_BADGE_TEXT,
                        modelLabel: geminiRes.model,
                        source: 'gemini',
                        sourceLabel: 'AI Insight \u2022 Generated by Google Gemini'
                      });
                      self._logDecision('metadata.album', 'selected_gemini_summary', {
                        wikiTitle: wiki.title,
                        model: geminiRes.model,
                        hadShortTadbReview: hasShortTadbReview,
                        reviewLen: payload.summary.length
                      });
                      return self._cacheSet(cacheKey, aiAlbum, ttls.standardTtlDays).then(function () {
                        return aiAlbum;
                      });
                    }

                    self._logDecision('metadata.album', 'selected_wikipedia_after_gemini_fallback', {
                      wikiTitle: wiki.title,
                      geminiOk: Boolean(geminiRes && geminiRes.ok),
                      geminiStatus: geminiRes ? geminiRes.status : 0
                    });
                    return baseAlbum;
                  });
                }

                self._logDecision('metadata.album', 'selected_wikipedia', {
                  wikiTitle: wiki.title,
                  hadShortTadbReview: hasShortTadbReview,
                  reviewLen: baseAlbum.review.length
                });
                return self._cacheSet(cacheKey, baseAlbum, ttls.standardTtlDays).then(function () {
                  return baseAlbum;
                });
              }

              function finalizeTadbOrNull(decisionName) {
                if (tadbAlbum && (tadbAlbum.review || tadbAlbum.label || tadbAlbum.year)) {
                  self._logDecision('metadata.album', tadbAlbum.review ? 'selected_theaudiodb' : 'selected_theaudiodb_meta_only', {
                    label: tadbAlbum.label,
                    year: tadbAlbum.year,
                    reviewLen: tadbAlbum.review ? tadbAlbum.review.length : 0
                  });
                  return self._cacheSet(cacheKey, tadbAlbum, ttls.standardTtlDays).then(function () {
                    return tadbAlbum;
                  });
                }
                self._logDecision('metadata.album', decisionName || 'not_found', {});
                return null;
              }

              var canSearchGroundAlbum = Boolean(
                !(tadbAlbum && tadbAlbum.review) &&
                apis.geminiApiKey &&
                apis.enableGeminiSearchGrounding !== false &&
                !isPlaceholderArtist(norm.artist) &&
                !isPlaceholderAlbum(norm.album)
              );

              if (canSearchGroundAlbum) {
                var mbKey = normalizeKeyPart(norm.artist) + '::' + normalizeKeyPart(norm.album);
                var mbEntry = (self._mbReleaseGroupResolved && self._mbReleaseGroupResolved[mbKey]) || null;
                var mbChosen = (mbEntry && mbEntry.chosen) ? mbEntry.chosen : null;
                var mbPrimaryType = mbChosen ? trimStr(mbChosen['primary-type']) : '';
                var mbFirstDate = mbChosen ? trimStr(mbChosen['first-release-date']) : '';
                var mbYearMatch = mbFirstDate.match(/^(\d{4})/);
                var mbYear = mbYearMatch ? mbYearMatch[1] : '';
                var isHebrewAlbum = containsHebrewScript(norm.album) || containsHebrewScript(norm.artist);

                var groundPromptLines = [
                  'Summarize the musical release "' + norm.album + '" by ' + norm.artist + ' in 3 to 5 concise, informative sentences suitable for a Hi-Fi Now Playing TV display.'
                ];
                if (mbPrimaryType || mbFirstDate) {
                  groundPromptLines.push(
                    'Verified MusicBrainz release metadata: ' +
                    (mbPrimaryType ? ('type=' + mbPrimaryType) : '') +
                    (mbPrimaryType && mbFirstDate ? ', ' : '') +
                    (mbFirstDate ? ('first release date=' + mbFirstDate) : '') + '.'
                  );
                }
                groundPromptLines.push(
                  'Focus on musical style, recording context, parent album connection (if this release is a single or EP), and critical or historical significance.',
                  isHebrewAlbum
                    ? 'Write the summary in natural, fluent Hebrew (\u05E2\u05D1\u05E8\u05D9\u05EA) ONLY.'
                    : 'Write the summary in English ONLY.',
                  'Use Google Search to verify facts specifically about "' + norm.album + '" by ' + norm.artist + '.',
                  'If Google Search finds no reliable verified information about this release by ' + norm.artist + ', return {"summary": ""}.',
                  'NEVER invent facts, never write apologies or disclaimers, and write plain prose without markdown asterisks.',
                  'Return ONLY a valid JSON object with keys: "summary" (string), "year" (4-digit year string or ""), "label" (record label string or ""), and "genre" (genre string or "").'
                );

                return self._callGemini(groundPromptLines.join('\n'), {
                  temperature: 0.35,
                  tier: 'structured',
                  googleSearchGrounding: true,
                  signal: signal
                }).then(function (geminiRes) {
                  if (!geminiRes || !geminiRes.ok || !geminiRes.text) {
                    return finalizeTadbOrNull('not_found_after_search_grounding');
                  }
                  if (geminiRes.searchGroundingRejected || !(geminiRes.groundingChunksCount > 0)) {
                    self._logDecision('metadata.album', 'rejected_gemini_ungrounded', {
                      model: geminiRes.model,
                      searchGroundingRejected: Boolean(geminiRes.searchGroundingRejected),
                      groundingChunksCount: typeof geminiRes.groundingChunksCount === 'number' ? geminiRes.groundingChunksCount : 0,
                      webSearchQueries: Array.isArray(geminiRes.webSearchQueries) ? geminiRes.webSearchQueries : []
                    });
                    return finalizeTadbOrNull('not_found');
                  }
                  var payload = extractAlbumGeminiPayload(geminiRes.text);
                  if (!payload.summary || isAiRefusalOrErrorText(payload.summary)) {
                    self._logDecision('metadata.album', 'rejected_gemini_refusal', {
                      model: geminiRes.model,
                      preview: String(geminiRes.text || '').slice(0, 160),
                      groundingChunksCount: geminiRes.groundingChunksCount,
                      wasJson: payload.wasJson
                    });
                    return finalizeTadbOrNull('not_found');
                  }

                  var resolvedYear = (tadbAlbum && tadbAlbum.year) || mbYear || (/^\d{4}$/.test(payload.year) ? payload.year : '');
                  var aiAlbum = {
                    title: (tadbAlbum && tadbAlbum.title) || norm.album,
                    artist: (tadbAlbum && tadbAlbum.artist) || norm.artist,
                    description: payload.summary,
                    criticReview: (tadbAlbum && tadbAlbum.criticReview) || '',
                    review: payload.summary,
                    year: resolvedYear,
                    label: (tadbAlbum && tadbAlbum.label) || payload.label || '',
                    genre: (tadbAlbum && tadbAlbum.genre) || payload.genre || '',
                    style: (tadbAlbum && tadbAlbum.style) || payload.style || '',
                    thumbUrl: (tadbAlbum && tadbAlbum.thumbUrl) || '',
                    backCoverUrl: (tadbAlbum && tadbAlbum.backCoverUrl) || '',
                    cdArtUrl: (tadbAlbum && tadbAlbum.cdArtUrl) || '',
                    isAiGenerated: true,
                    badgeText: AI_BADGE_TEXT,
                    modelLabel: geminiRes.model,
                    source: 'gemini',
                    sourceLabel: 'AI Insight \u2022 Generated by Google Gemini'
                  };
                  self._logDecision('metadata.album', 'selected_gemini_search_grounded', {
                    model: geminiRes.model,
                    reviewLen: payload.summary.length,
                    groundingChunksCount: geminiRes.groundingChunksCount,
                    webSearchQueries: Array.isArray(geminiRes.webSearchQueries) ? geminiRes.webSearchQueries : [],
                    groundingSources: Array.isArray(geminiRes.groundingSources) ? geminiRes.groundingSources : []
                  });
                  return self._cacheSet(cacheKey, aiAlbum, ttls.standardTtlDays).then(function () {
                    return aiAlbum;
                  });
                });
              }

              return finalizeTadbOrNull('not_found');
            });
          });
        });
      });
    };

    /**
     * 6. Fetch Related Music:
     * Resolves MBIDs via ListenBrainz Labs acr-lookup (with MusicBrainz fallback),
     * queries ListenBrainz similar artists & recording similarity (live + MLHD+),
     * and enriches with Gemini similarity blurbs (or Gemini / LB Artist Radio fallbacks).
     */
    MetadataEngine.prototype.fetchRelatedMusic = function (track, options) {
      var self = this;
      var norm = normalizeTrack(track);
      var opts = options || {};
      var signal = opts.signal || null;

      return self._getMockSection(norm, 'related').then(function (mockRes) {
        if (mockRes.handled) {
          if (mockRes.value && typeof mockRes.value === 'object') {
            var mockApis = extractApiSettings(self._safeGetSettings());
            return Object.assign({}, mockRes.value, {
              showBlurbs: mockApis.enableRelatedBlurbs !== false
            });
          }
          return mockRes.value;
        }

        if (isNonTrackInput(norm)) {
          self._logDecision('metadata.related', 'skipped_non_track_input', {
            title: norm.title,
            service: norm.service
          });
          return null;
        }

        if ((!norm.artist && !norm.title) || (isPlaceholderArtist(norm.artist) && isPlaceholderTitle(norm.title))) {
          self._logDecision('metadata.related', 'skipped_placeholder_track', {});
          return null;
        }

        var settings = self._safeGetSettings();
        var apis = extractApiSettings(settings);
        var ttls = extractCacheTtlDays(settings);
        var showBlurbs = apis.enableRelatedBlurbs !== false;
        var wantGeminiBlurbs = Boolean(showBlurbs && apis.geminiApiKey);

        var relatedVariant = [
          apis.listenbrainzToken ? 'lbtok' : 'nolbtok',
          apis.geminiApiKey ? ('gem:' + apis.geminiModel) : 'nogem',
          showBlurbs ? 'blurbs1' : 'blurbs0'
        ].join('|');
        var combinedCacheKey = buildVersionedCacheKey('related', relatedVariant, norm.artist, '', norm.title);
        var lbRawCacheKey = buildVersionedCacheKey('relatedListenBrainzRaw', '', norm.artist, '', norm.title);

        function buildLbCoreFetchOpts() {
          var fetchOpts = { signal: signal };
          if (apis.listenbrainzToken) {
            fetchOpts.headers = { Authorization: 'Token ' + apis.listenbrainzToken };
          }
          return fetchOpts;
        }

        var lbRadioCache = Object.create(null);
        function fetchLbRadioRaw(artistMbid) {
          if (!artistMbid) {
            return Promise.resolve([]);
          }
          if (!lbRadioCache[artistMbid]) {
            var radioUrl = 'https://api.listenbrainz.org/1/lb-radio/artist/' +
              encodeURIComponent(artistMbid) +
              '?mode=easy&max_similar_artists=10&max_recordings_per_artist=1&pop_begin=80&pop_end=100';
            lbRadioCache[artistMbid] = self._fetchJson(radioUrl, buildLbCoreFetchOpts())
              .then(function (res) {
                if (!res || !res.ok || !res.data) {
                  return [];
                }
                return parseLbRadioEntries(res.data);
              })
              .catch(function () { return []; });
          }
          return lbRadioCache[artistMbid];
        }

        function fetchLbRadioTracksFallback(artistMbid) {
          if (!artistMbid) {
            return Promise.resolve([]);
          }
          return fetchLbRadioRaw(artistMbid).then(function (entries) {
            if (!entries || entries.length === 0) {
              return [];
            }
            var artistStubs = [];
            for (var ei = 0; ei < entries.length; ei += 1) {
              var e = entries[ei];
              if (!e.recordingMbid) continue;
              artistStubs.push({
                name: e.similarArtistName || e.recordingMbid,
                title: e.similarArtistName || e.recordingMbid,
                artist: e.similarArtistName,
                recordingMbid: e.recordingMbid
              });
            }
            var eligible = filterRelatedEntries([], artistStubs, norm.artist).tracks;
            var mbids = [];
            for (var mi = 0; mi < eligible.length && mbids.length < 10; mi += 1) {
              if (eligible[mi].recordingMbid) {
                mbids.push(eligible[mi].recordingMbid);
              }
            }
            if (mbids.length === 0) {
              return [];
            }
            var metaUrl = 'https://api.listenbrainz.org/1/metadata/recording/?recording_mbids=' +
              encodeURIComponent(mbids.join(',')) +
              '&inc=artist+release';
            return self._fetchJson(metaUrl, buildLbCoreFetchOpts()).then(function (metaRes) {
              if (!metaRes || !metaRes.ok || !metaRes.data || typeof metaRes.data !== 'object') {
                return [];
              }
              var candidateTracks = [];
              for (var k = 0; k < mbids.length; k += 1) {
                var rMbid = mbids[k];
                var item = metaRes.data[rMbid];
                if (!item || typeof item !== 'object') continue;
                var rec = item.recording || {};
                var art = item.artist || {};
                var rel = item.release || {};
                var rTitle = trimStr(rec.name);
                var rArtist = trimStr(art.name);
                if (!rTitle) continue;
                candidateTracks.push({
                  name: rTitle,
                  title: rTitle,
                  artist: rArtist,
                  album: trimStr(rel.name),
                  recordingMbid: rMbid,
                  url: 'https://musicbrainz.org/recording/' + encodeURIComponent(rMbid),
                  imageUrl: buildCoverArtArchiveImageUrl(rel.caa_release_mbid, rel.caa_id, 250)
                });
              }
              return filterRelatedEntries([], candidateTracks, norm.artist).tracks;
            }).catch(function () { return []; });
          });
        }

        return self._cacheGet(combinedCacheKey).then(function (cached) {
          if (cached) {
            self._logDecision('metadata.related', 'cache_hit', {
              cacheKey: combinedCacheKey,
              source: cached.source || '',
              artistsCount: Array.isArray(cached.artists) ? cached.artists.length : 0,
              tracksCount: Array.isArray(cached.tracks) ? cached.tracks.length : 0
            });
            return cached;
          }

          function resolveSeedMbids() {
            var hasArtist = Boolean(norm.artist && !isPlaceholderArtist(norm.artist));
            var hasTitle = Boolean(norm.title && !isPlaceholderTitle(norm.title));
            if (!hasArtist) {
              return Promise.resolve({ artistMbid: '', recordingMbid: '' });
            }

            var acrPromise = hasTitle
              ? self._fetchJson(
                  'https://labs.api.listenbrainz.org/acr-lookup/json?artist_credit_name=' +
                  encodeURIComponent(norm.artist) +
                  '&recording_name=' +
                  encodeURIComponent(norm.title),
                  { signal: signal }
                ).catch(function () { return { ok: false, data: null }; })
              : Promise.resolve({ ok: false, data: null, skipped: true });

            return acrPromise.then(function (acrRes) {
              var firstHit = (acrRes && acrRes.ok && Array.isArray(acrRes.data) && acrRes.data.length > 0)
                ? acrRes.data[0]
                : null;
              if (firstHit && trimStr(firstHit.artist_credit_name) && !isSameOrCurrentArtist(firstHit.artist_credit_name, norm.artist)) {
                self._logDecision('metadata.related', 'listenbrainz_acr_artist_mismatch', {
                  queriedArtist: norm.artist,
                  returnedArtist: trimStr(firstHit.artist_credit_name)
                });
                firstHit = null;
              }
              var recordingMbid = firstHit ? trimStr(firstHit.recording_mbid) : '';
              var artistMbid = (firstHit && Array.isArray(firstHit.artist_mbids) && firstHit.artist_mbids.length > 0)
                ? trimStr(firstHit.artist_mbids[0])
                : '';

              if (artistMbid && (recordingMbid || !hasTitle)) {
                return { artistMbid: artistMbid, recordingMbid: recordingMbid };
              }

              var lookupPromise = (hasTitle && apis.listenbrainzToken && (!artistMbid || !recordingMbid))
                ? self._fetchJson(
                    'https://api.listenbrainz.org/1/metadata/lookup/?recording_name=' +
                    encodeURIComponent(norm.title) +
                    '&artist_name=' +
                    encodeURIComponent(norm.artist),
                    buildLbCoreFetchOpts()
                  ).catch(function () { return { ok: false, data: null }; })
                : Promise.resolve(null);

              return lookupPromise.then(function (lkRes) {
                if (lkRes && lkRes.ok && lkRes.data && typeof lkRes.data === 'object') {
                  var lkArtist = trimStr(lkRes.data.artist_credit_name);
                  if (lkArtist && !isSameOrCurrentArtist(lkArtist, norm.artist)) {
                    self._logDecision('metadata.related', 'listenbrainz_lookup_artist_mismatch', {
                      queriedArtist: norm.artist,
                      returnedArtist: lkArtist
                    });
                  } else {
                    if (!recordingMbid && trimStr(lkRes.data.recording_mbid)) {
                      recordingMbid = trimStr(lkRes.data.recording_mbid);
                    }
                    if (!artistMbid && Array.isArray(lkRes.data.artist_mbids) && lkRes.data.artist_mbids.length > 0) {
                      artistMbid = trimStr(lkRes.data.artist_mbids[0]);
                    }
                  }
                }
                if (artistMbid) {
                  return { artistMbid: artistMbid, recordingMbid: recordingMbid };
                }

                var shouldTryMbArtistSearch = !hasTitle || Boolean(acrRes && acrRes.ok);
                if (!shouldTryMbArtistSearch) {
                  return { artistMbid: '', recordingMbid: recordingMbid };
                }

                var mbArtistUrl = 'https://musicbrainz.org/ws/2/artist/?query=' +
                  encodeURIComponent('artist:"' + escapeLucenePhrase(norm.artist) + '"') +
                  '&fmt=json&limit=3';
                return self._fetchMusicBrainzJson(mbArtistUrl, { signal: signal }).then(function (mbRes) {
                  var artists = (mbRes && mbRes.ok && mbRes.data && Array.isArray(mbRes.data.artists))
                    ? mbRes.data.artists
                    : [];
                  return {
                    artistMbid: pickBestMusicBrainzArtistMbid(artists, norm.artist),
                    recordingMbid: recordingMbid
                  };
                }).catch(function () {
                  return { artistMbid: '', recordingMbid: recordingMbid };
                });
              });
            });
          }

          function fetchListenBrainzBase() {
            return self._cacheGet(lbRawCacheKey).then(function (lbCached) {
              if (lbCached && typeof lbCached === 'object') {
                return lbCached;
              }

              return resolveSeedMbids().then(function (seeds) {
                var artistMbid = seeds.artistMbid || '';
                var recordingMbid = seeds.recordingMbid || '';

                var simArtistsReq = artistMbid
                  ? self._fetchJson(
                      'https://labs.api.listenbrainz.org/similar-artists/json?artist_mbids=' +
                      encodeURIComponent(artistMbid) +
                      '&algorithm=' +
                      encodeURIComponent(LB_SIMILAR_ARTISTS_ALGO),
                      { signal: signal }
                    ).catch(function () { return { ok: false, data: null }; })
                  : Promise.resolve({ ok: false, data: null });

                var simRecsReq = recordingMbid
                  ? self._fetchJson(
                      'https://labs.api.listenbrainz.org/similar-recordings/json?recording_mbids=' +
                      encodeURIComponent(recordingMbid) +
                      '&algorithm=' +
                      encodeURIComponent(LB_SIMILAR_RECORDINGS_ALGO),
                      { signal: signal }
                    ).catch(function () { return { ok: false, data: null }; })
                  : Promise.resolve({ ok: false, data: null });

                var mlhdRecsReq = recordingMbid
                  ? self._fetchJson(
                      'https://labs.api.listenbrainz.org/mlhd-similar-recordings/json?recording_mbids=' +
                      encodeURIComponent(recordingMbid) +
                      '&algorithm=' +
                      encodeURIComponent(LB_MLHD_RECORDINGS_ALGO),
                      { signal: signal }
                    ).catch(function () { return { ok: false, data: null }; })
                  : Promise.resolve({ ok: false, data: null });

                return Promise.all([simArtistsReq, simRecsReq, mlhdRecsReq]).then(function (triple) {
                  var simArtistsRes = triple[0];
                  var simRecsRes = triple[1];
                  var mlhdRecsRes = triple[2];

                  var candidateArtists = [];
                  if (simArtistsRes && simArtistsRes.ok && Array.isArray(simArtistsRes.data)) {
                    for (var ai = 0; ai < simArtistsRes.data.length; ai += 1) {
                      var sa = simArtistsRes.data[ai];
                      if (!sa || !trimStr(sa.name)) continue;
                      var saMbid = trimStr(sa.artist_mbid);
                      candidateArtists.push({
                        name: trimStr(sa.name),
                        mbid: saMbid,
                        url: saMbid ? ('https://musicbrainz.org/artist/' + encodeURIComponent(saMbid)) : '',
                        imageUrl: ''
                      });
                    }
                  }

                  var candidateTracks = [];
                  var seenRecMbids = Object.create(null);
                  var trackSources = [
                    (simRecsRes && simRecsRes.ok && Array.isArray(simRecsRes.data)) ? simRecsRes.data : [],
                    (mlhdRecsRes && mlhdRecsRes.ok && Array.isArray(mlhdRecsRes.data)) ? mlhdRecsRes.data : []
                  ];
                  for (var sIdx = 0; sIdx < trackSources.length; sIdx += 1) {
                    var srcList = trackSources[sIdx];
                    for (var ti = 0; ti < srcList.length; ti += 1) {
                      var st = srcList[ti];
                      if (!st || !trimStr(st.recording_name)) continue;
                      var recId = trimStr(st.recording_mbid);
                      if (recId) {
                        if (seenRecMbids[recId]) continue;
                        seenRecMbids[recId] = true;
                      }
                      candidateTracks.push({
                        name: trimStr(st.recording_name),
                        title: trimStr(st.recording_name),
                        artist: trimStr(st.artist_credit_name),
                        album: trimStr(st.release_name),
                        recordingMbid: recId,
                        url: recId ? ('https://musicbrainz.org/recording/' + encodeURIComponent(recId)) : '',
                        imageUrl: buildCoverArtArchiveImageUrl(st.caa_release_mbid, st.caa_id, 250)
                      });
                    }
                  }

                  var filtered = filterRelatedEntries(candidateArtists, candidateTracks, norm.artist);

                  var artistFallbackPromise = (filtered.artists.length === 0 && artistMbid)
                    ? fetchLbRadioRaw(artistMbid).then(function (radioEntries) {
                        var radioArtists = [];
                        for (var ri = 0; ri < radioEntries.length; ri += 1) {
                          var re = radioEntries[ri];
                          if (!re.similarArtistName) continue;
                          radioArtists.push({
                            name: re.similarArtistName,
                            mbid: re.similarArtistMbid,
                            url: re.similarArtistMbid
                              ? ('https://musicbrainz.org/artist/' + encodeURIComponent(re.similarArtistMbid))
                              : '',
                            imageUrl: ''
                          });
                        }
                        return filterRelatedEntries(radioArtists, [], norm.artist).artists;
                      })
                    : Promise.resolve(filtered.artists);

                  return artistFallbackPromise.then(function (finalLbArtists) {
                    var basePayload = {
                      artistMbid: artistMbid,
                      artists: finalLbArtists,
                      tracks: filtered.tracks
                    };
                    if (finalLbArtists.length > 0 || filtered.tracks.length > 0) {
                      return self._cacheSet(lbRawCacheKey, basePayload, ttls.standardTtlDays).then(function () {
                        return basePayload;
                      });
                    }
                    return basePayload;
                  });
                });
              });
            });
          }

          return fetchListenBrainzBase().then(function (lbBase) {
            var lbArtists = lbBase && Array.isArray(lbBase.artists) ? lbBase.artists : [];
            var lbTracks = lbBase && Array.isArray(lbBase.tracks) ? lbBase.tracks : [];
            var artistMbid = lbBase && lbBase.artistMbid ? lbBase.artistMbid : '';

            // Zero-Gemini path (or both lists populated + blurbs disabled)
            if (!apis.geminiApiKey) {
              var ensureTracksPromise = (lbTracks.length === 0 && artistMbid)
                ? fetchLbRadioTracksFallback(artistMbid)
                : Promise.resolve(lbTracks);
              return ensureTracksPromise.then(function (resolvedTracks) {
                var tracksList = Array.isArray(resolvedTracks) ? resolvedTracks : [];
                if (lbArtists.length === 0 && tracksList.length === 0) {
                  self._logDecision('metadata.related', 'listenbrainz_empty_no_gemini', {});
                  return null;
                }
                var plainResult = buildListenBrainzOnlyResult(lbArtists, tracksList, showBlurbs);
                self._logDecision('metadata.related', 'selected_listenbrainz_only', {
                  artistsCount: lbArtists.length,
                  tracksCount: tracksList.length,
                  wantGeminiBlurbs: wantGeminiBlurbs
                });
                return self._cacheSet(combinedCacheKey, plainResult, ttls.standardTtlDays).then(function () {
                  return plainResult;
                });
              });
            }

            if (lbArtists.length > 0 && lbTracks.length > 0 && !wantGeminiBlurbs) {
              var noBlurbResult = buildListenBrainzOnlyResult(lbArtists, lbTracks, showBlurbs);
              self._logDecision('metadata.related', 'selected_listenbrainz_only', {
                artistsCount: lbArtists.length,
                tracksCount: lbTracks.length,
                wantGeminiBlurbs: false
              });
              return self._cacheSet(combinedCacheKey, noBlurbResult, ttls.standardTtlDays).then(function () {
                return noBlurbResult;
              });
            }

            var hasLbArtists = lbArtists.length > 0;
            var hasLbTracks = lbTracks.length > 0;
            var hasHebrewTrackContext = containsHebrewScript(norm.artist) || containsHebrewScript(norm.title);
            var promptLines = [
              'You are a knowledgeable music curator writing for a Hi-Fi TV display.',
              'Current playing context:',
              norm.title ? ('- Track: ' + norm.title) : '',
              (norm.artist && !isPlaceholderArtist(norm.artist)) ? ('- Current Artist: ' + norm.artist) : '',
              norm.album ? ('- Album: ' + norm.album) : '',
              '',
              (norm.artist && !isPlaceholderArtist(norm.artist))
                ? ('CRITICAL RULE: NEVER include the current playing artist "' + norm.artist + '" (or collaborations featuring them) when selecting new artists or tracks.')
                : '',
              'Language Rule for "reason" blurbs:',
              '- If an artist name (or a track\'s title or artist name) contains Hebrew letters, write its "reason" blurb in natural, concise Hebrew (\u05E2\u05D1\u05E8\u05D9\u05EA).',
              '- Otherwise, write its "reason" blurb in English.',
              hasHebrewTrackContext
                ? '- When recommending Israeli/Hebrew artists or tracks, write their names and titles in Hebrew script.'
                : ''
            ];

            if (hasLbArtists) {
              promptLines.push('Similar artists already chosen from ListenBrainz (keep these exact names; write 1 short similarity blurb for each in the requested language):');
              for (var ai = 0; ai < lbArtists.length; ai += 1) {
                var artistLangTag = containsHebrewScript(lbArtists[ai].name)
                  ? '[write "reason" in Hebrew (\u05E2\u05D1\u05E8\u05D9\u05EA)]'
                  : '[write "reason" in English]';
                promptLines.push('  - ' + lbArtists[ai].name + ' ' + artistLangTag);
              }
            } else {
              promptLines.push('Recommend up to 6 unique similar artists (all distinct from each other and never "' + norm.artist + '").');
            }

            if (hasLbTracks) {
              promptLines.push('Recommended tracks already chosen from ListenBrainz (keep these exact tracks; write 1 short similarity blurb for each in the requested language):');
              for (var ti = 0; ti < lbTracks.length; ti += 1) {
                var trk = lbTracks[ti];
                var trackLangTag = (containsHebrewScript(trk.title) || containsHebrewScript(trk.artist))
                  ? '[write "reason" in Hebrew (\u05E2\u05D1\u05E8\u05D9\u05EA)]'
                  : '[write "reason" in English]';
                promptLines.push('  - ' + trk.title + (trk.artist ? (' \u2014 ' + trk.artist) : '') + ' ' + trackLangTag);
              }
            } else {
              promptLines.push('Recommend up to 6 tracks, each by a distinct artist and NEVER by "' + norm.artist + '".');
            }

            promptLines.push('');
            promptLines.push('Return ONLY a valid JSON object with two arrays:');
            promptLines.push(
              hasLbArtists
                ? '- "artists": array of objects { "name": "<exact artist name>", "reason": "<1 short sentence explaining why they are musically similar>" }'
                : '- "artists": up to 6 unique objects { "name": "<artist name>", "reason": "<1 short sentence explaining why they are musically similar>" }'
            );
            promptLines.push(
              hasLbTracks
                ? '- "tracks": array of objects { "title": "<exact track title>", "artist": "<exact artist name>", "reason": "<1 short sentence explaining why this track fits>" }'
                : '- "tracks": up to 6 objects { "title": "<track title>", "artist": "<artist name>", "reason": "<1 short sentence explaining why this track fits>" }'
            );

            function handleGeminiFailureFallback(reasonKey, extraLog) {
              var fallbackTracksPromise = (!hasLbTracks && artistMbid)
                ? fetchLbRadioTracksFallback(artistMbid)
                : Promise.resolve(lbTracks);
              return fallbackTracksPromise.then(function (fallbackTracks) {
                var resolvedTracks = Array.isArray(fallbackTracks) ? fallbackTracks : [];
                var hasAny = hasLbArtists || resolvedTracks.length > 0;
                self._logDecision('metadata.related', hasAny ? (reasonKey + '_lb_fallback') : (reasonKey + '_empty'), Object.assign({
                  lbArtists: lbArtists.length,
                  lbTracks: resolvedTracks.length
                }, extraLog || {}));
                return hasAny ? buildListenBrainzOnlyResult(lbArtists, resolvedTracks, showBlurbs) : null;
              });
            }

            var relatedTier = (hasLbArtists && hasLbTracks) ? 'structured' : 'rich';
            return self._callGemini(promptLines.filter(Boolean).join('\n'), {
              responseMimeType: 'application/json',
              temperature: 0.4,
              tier: relatedTier,
              signal: signal
            }).then(function (geminiRes) {
              var parsed = geminiRes.ok ? parseJsonSafely(geminiRes.text) : null;
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return handleGeminiFailureFallback('gemini_invalid_json', {
                  geminiOk: Boolean(geminiRes && geminiRes.ok),
                  geminiStatus: geminiRes ? geminiRes.status : 0
                });
              }

              var rawArtists = Array.isArray(parsed.artists) ? parsed.artists : [];
              var rawTracks = Array.isArray(parsed.tracks) ? parsed.tracks : [];

              var finalArtists;
              if (hasLbArtists) {
                finalArtists = attachArtistBlurbs(lbArtists, rawArtists, showBlurbs);
              } else {
                var candidateArtists = [];
                for (var i = 0; i < rawArtists.length; i += 1) {
                  var a = rawArtists[i];
                  var aName = typeof a === 'string' ? trimStr(a) : trimStr(a && a.name);
                  if (!aName) continue;
                  candidateArtists.push({
                    name: aName,
                    reason: showBlurbs && typeof a === 'object' ? trimStr(a.reason || a.note || '') : '',
                    url: '',
                    imageUrl: ''
                  });
                }
                finalArtists = filterRelatedEntries(candidateArtists, [], norm.artist).artists;
              }

              var finalTracks;
              if (hasLbTracks) {
                finalTracks = attachTrackBlurbs(lbTracks, rawTracks, showBlurbs);
              } else {
                var candidateTracks = [];
                for (var j = 0; j < rawTracks.length; j += 1) {
                  var t = rawTracks[j];
                  if (!t || typeof t !== 'object') continue;
                  var tTitle = trimStr(t.title || t.name);
                  if (!tTitle) continue;
                  candidateTracks.push({
                    name: tTitle,
                    title: tTitle,
                    artist: trimStr(t.artist),
                    reason: showBlurbs ? trimStr(t.reason || t.note || '') : '',
                    url: '',
                    imageUrl: ''
                  });
                }
                finalTracks = filterRelatedEntries([], candidateTracks, norm.artist).tracks;
              }

              var ensureGeminiTrackFallback = (!hasLbTracks && finalTracks.length === 0 && artistMbid)
                ? fetchLbRadioTracksFallback(artistMbid)
                : Promise.resolve(finalTracks);

              return ensureGeminiTrackFallback.then(function (resolvedFinalTracks) {
                finalTracks = Array.isArray(resolvedFinalTracks) ? resolvedFinalTracks : [];
                if (finalArtists.length === 0 && finalTracks.length === 0) {
                  return handleGeminiFailureFallback('filtered_empty', {});
                }

                var usedListenBrainz = hasLbArtists || hasLbTracks || (!hasLbTracks && finalTracks.some(function (ft) {
                  return Boolean(ft && ft.recordingMbid);
                }));
                var combinedResult = {
                  artists: finalArtists,
                  tracks: finalTracks,
                  showBlurbs: showBlurbs,
                  isAiGenerated: true,
                  badgeText: AI_BADGE_TEXT,
                  modelLabel: geminiRes.model,
                  source: usedListenBrainz ? 'listenbrainz+gemini' : 'gemini',
                  sourceLabel: usedListenBrainz ? 'ListenBrainz / AI' : 'AI'
                };

                self._logDecision('metadata.related', 'selected_' + combinedResult.source, {
                  artistsCount: finalArtists.length,
                  tracksCount: finalTracks.length,
                  showBlurbs: showBlurbs,
                  model: geminiRes.model || ''
                });
                var relatedTtlDays = (relatedTier === 'rich' && typeof resolveRichGeminiCacheTtlDays === 'function')
                  ? resolveRichGeminiCacheTtlDays(geminiRes.model || apis.geminiModel, ttls.standardTtlDays)
                  : ttls.standardTtlDays;
                return self._cacheSet(combinedCacheKey, combinedResult, relatedTtlDays).then(function () {
                  return combinedResult;
                });
              });
            });
          });
        });
      });
    };

    /**
     * 6b. Fetch Multi-Image Liner Gallery:
     * Aggregates primary cover, TheAudioDB extra artist fanart + back/CD art,
     * Cover Art Archive /release/{id} scans (Back, Booklet, Medium), and
     * Wikimedia Commons / Wikipedia article photography (origin=*).
     */
    MetadataEngine.prototype.fetchGallery = function (track, context, options) {
      var self = this;
      var norm = normalizeTrack(track);
      var ctx = context || {};
      var opts = options || {};
      var signal = opts.signal || null;

      if ((!norm.artist && !norm.album) || isNonTrackInput(norm)) {
        return Promise.resolve({ items: [], primaryUrl: '', totalCount: 0, sources: [] });
      }

      var settings = self._safeGetSettings();
      var ttls = extractCacheTtlDays(settings);
      var cacheKey = buildVersionedCacheKey('gallery', '', norm.artist, norm.album || '', '');
      var albumHelper = getAlbumSessionHelper();
      var isAlbumSessionActive = Boolean(ctx.albumSession && ctx.albumSession.active);
      var isCompilation = Boolean(
        albumHelper &&
        typeof albumHelper.isCompilationAlbum === 'function' &&
        albumHelper.isCompilationAlbum(norm.album, norm.artist)
      );

      var collector = {
        items: [],
        seenUrls: Object.create(null),
        add: function (item) {
          if (!item || !trimStr(item.url)) {
            return false;
          }
          var cleanUrl = upgradeCaaHttps(item.url);
          var dedupKey = cleanUrl.replace(/^https?:/i, '').toLowerCase();
          if (this.seenUrls[dedupKey]) {
            return false;
          }
          this.seenUrls[dedupKey] = true;
          this.items.push(Object.assign({}, item, { url: cleanUrl }));
          return true;
        }
      };

      var primaryCoverUrl = (ctx.coverArt && trimStr(ctx.coverArt.url)) || trimStr(norm.image);
      if (primaryCoverUrl) {
        collector.add({
          url: primaryCoverUrl,
          kind: 'front',
          roleLabel: 'Front Cover',
          caption: norm.album || norm.title || norm.artist,
          source: (ctx.coverArt && ctx.coverArt.source) || 'cover',
          sourceLabel: (ctx.coverArt && ctx.coverArt.sourceLabel) || 'Album Cover',
          allowCrop: true
        });
      }

      function appendContextAssets(baseItems) {
        if (ctx.album) {
          if (ctx.album.backCoverUrl) {
            collector.add({
              url: ctx.album.backCoverUrl,
              kind: 'back',
              roleLabel: 'Back Cover',
              caption: (ctx.album.title || norm.album) + ' \u2022 Back Cover',
              source: 'theaudiodb',
              sourceLabel: 'TheAudioDB',
              allowCrop: false
            });
          }
          if (ctx.album.cdArtUrl) {
            collector.add({
              url: ctx.album.cdArtUrl,
              kind: 'medium',
              roleLabel: 'Disc Art',
              caption: (ctx.album.title || norm.album) + ' \u2022 Disc Art',
              source: 'theaudiodb',
              sourceLabel: 'TheAudioDB',
              allowCrop: false
            });
          }
        }
        if (ctx.artist && Array.isArray(ctx.artist.fanartUrls)) {
          for (var fi = 0; fi < ctx.artist.fanartUrls.length && fi < 4; fi += 1) {
            collector.add({
              url: ctx.artist.fanartUrls[fi],
              kind: 'fanart',
              roleLabel: 'Artist Photo',
              caption: ctx.artist.name || norm.artist,
              source: 'theaudiodb',
              sourceLabel: 'TheAudioDB',
              allowCrop: true
            });
          }
        }
        if (Array.isArray(baseItems)) {
          for (var bi = 0; bi < baseItems.length; bi += 1) {
            collector.add(baseItems[bi]);
          }
        }
      }

      return self._cacheGet(cacheKey).then(function (cached) {
        if (cached && Array.isArray(cached.items)) {
          appendContextAssets(cached.items);
          var orderedCached = prioritizeGalleryItemsForContext(collector.items, isAlbumSessionActive).slice(0, 12);
          var finalCached = {
            items: orderedCached,
            primaryUrl: primaryCoverUrl || (orderedCached[0] ? orderedCached[0].url : ''),
            totalCount: orderedCached.length,
            sources: cached.sources || [],
            caaReleaseId: cached.caaReleaseId || '',
            fromCache: true
          };
          self._logDecision('metadata.gallery', 'cache_hit', {
            cacheKey: cacheKey,
            totalCount: finalCached.totalCount,
            albumSessionActive: isAlbumSessionActive
          });
          return finalCached;
        }

        appendContextAssets(null);

        var explicitRgId = trimStr(
          ctx.releaseGroupId ||
          (ctx.coverArt && ctx.coverArt.mbid) ||
          (ctx.credits && ctx.credits.releaseGroupId) ||
          ''
        );

        var skipPackagingLookups = Boolean(isCompilation && !isAlbumSessionActive);
        var rgPromise = explicitRgId
          ? Promise.resolve(explicitRgId)
          : ((!ctx.skipExternalRgLookup && !skipPackagingLookups && norm.album && !isPlaceholderArtist(norm.artist))
            ? self._findMusicBrainzReleaseGroup(norm.artist, norm.album, signal).then(function (rgRes) {
                return (rgRes && rgRes.chosen && rgRes.chosen.id) ? rgRes.chosen.id : '';
              })
            : Promise.resolve(''));

        var caaReleaseIdUsed = '';
        var caaAdded = 0;
        var caaRejected = 0;
        var wikiAdded = 0;
        var wikiRejected = 0;

        return rgPromise.then(function (rgId) {
          if (!rgId) {
            return null;
          }
          var relListUrl = 'https://musicbrainz.org/ws/2/release?release-group=' +
            encodeURIComponent(rgId) +
            '&fmt=json&limit=5';
          return self._fetchMusicBrainzJson(relListUrl, { signal: signal }).then(function (relRes) {
            var releases = (relRes && relRes.ok && relRes.data && Array.isArray(relRes.data.releases))
              ? relRes.data.releases
              : [];
            if (releases.length === 0) {
              return null;
            }
            var sorted = releases.slice().sort(function (a, b) {
              var aOff = String(a.status || '').toLowerCase() === 'official' ? 1 : 0;
              var bOff = String(b.status || '').toLowerCase() === 'official' ? 1 : 0;
              return bOff - aOff;
            });

            function tryCaaRelease(idx) {
              if (idx >= Math.min(2, sorted.length)) {
                return Promise.resolve(null);
              }
              var rel = sorted[idx];
              if (!rel || !rel.id) {
                return tryCaaRelease(idx + 1);
              }
              var caaUrl = 'https://coverartarchive.org/release/' + encodeURIComponent(rel.id);
              return self._fetchJson(caaUrl, { signal: signal }).then(function (caaRes) {
                var imgs = (caaRes && caaRes.ok && caaRes.data && Array.isArray(caaRes.data.images))
                  ? caaRes.data.images
                  : [];
                var approved = imgs.filter(function (im) { return im && im.approved !== false; });
                var usable = approved.filter(function (im) { return !isBoringCaaImage(im); });
                if (usable.length > 0) {
                  caaRejected += (approved.length - usable.length);
                  caaReleaseIdUsed = rel.id;
                  return usable;
                }
                caaRejected += approved.length;
                return tryCaaRelease(idx + 1);
              });
            }

            return tryCaaRelease(0);
          });
        }).then(function (caaImages) {
          if (Array.isArray(caaImages)) {
            for (var ci = 0; ci < caaImages.length && caaAdded < 6; ci += 1) {
              var im = caaImages[ci];
              var thumbs = im.thumbnails || {};
              var bestUrl = trimStr(thumbs['1200'] || thumbs['500'] || thumbs.large || im.image || '');
              if (!bestUrl) continue;
              var kindInfo = classifyCaaImageKind(im.types);
              var added = collector.add({
                url: bestUrl,
                kind: kindInfo.kind,
                roleLabel: kindInfo.roleLabel,
                caption: trimStr(im.comment) || ((norm.album || norm.title) + ' \u2022 ' + kindInfo.roleLabel),
                source: 'coverartarchive',
                sourceLabel: 'Cover Art Archive',
                allowCrop: kindInfo.allowCrop
              });
              if (added) {
                caaAdded += 1;
              }
            }
          }

          var artistVisualCount = collector.items.filter(function (x) {
            return x && (x.kind === 'front' || x.kind === 'fanart' || x.kind === 'photo');
          }).length;
          if (!isAlbumSessionActive ? artistVisualCount >= 5 : collector.items.length >= 5) {
            return null;
          }

          var wikiTitles = [];
          var artistWikiTitle = extractWikiPageTitleFromUrl(ctx.artist && ctx.artist.wikiUrl);
          var albumWikiTitle = extractWikiPageTitleFromUrl(ctx.album && ctx.album.wikiUrl);
          if (artistWikiTitle) wikiTitles.push(artistWikiTitle);
          if (albumWikiTitle && wikiTitles.indexOf(albumWikiTitle) === -1) wikiTitles.push(albumWikiTitle);

          if (wikiTitles.length > 0) {
            var wpImgUrl = 'https://en.wikipedia.org/w/api.php?action=query&titles=' +
              encodeURIComponent(wikiTitles.join('|')) +
              '&generator=images&gimlimit=12&prop=imageinfo&iiprop=url|size|mime&iiurlwidth=1200&format=json&origin=*';
            return self._fetchJson(wpImgUrl, { signal: signal });
          }

          if (norm.artist && !isPlaceholderArtist(norm.artist)) {
            var commonsUrl = 'https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=' +
              encodeURIComponent(norm.artist) +
              '&gsrlimit=8&prop=imageinfo&iiprop=url|size|mime&iiurlwidth=1200&format=json&origin=*';
            return self._fetchJson(commonsUrl, { signal: signal });
          }

          return null;
        }).then(function (wikiImgRes) {
          var pages = (wikiImgRes && wikiImgRes.ok && wikiImgRes.data && wikiImgRes.data.query && wikiImgRes.data.query.pages)
            ? wikiImgRes.data.query.pages
            : null;
          if (pages && typeof pages === 'object') {
            var pageKeys = Object.keys(pages);
            for (var pi = 0; pi < pageKeys.length && wikiAdded < 4; pi += 1) {
              var parsedImg = isUsableWikimediaImagePage(pages[pageKeys[pi]]);
              if (!parsedImg) {
                wikiRejected += 1;
                continue;
              }
              if (collector.add(parsedImg)) {
                wikiAdded += 1;
              }
            }
          }

          var rawCollected = collector.items.slice();
          var finalItems = prioritizeGalleryItemsForContext(rawCollected, isAlbumSessionActive).slice(0, 12);
          var sourceSet = [];
          for (var si = 0; si < finalItems.length; si += 1) {
            if (finalItems[si].source && sourceSet.indexOf(finalItems[si].source) === -1) {
              sourceSet.push(finalItems[si].source);
            }
          }

          var result = {
            items: finalItems,
            primaryUrl: primaryCoverUrl || (finalItems[0] ? finalItems[0].url : ''),
            totalCount: finalItems.length,
            sources: sourceSet,
            caaReleaseId: caaReleaseIdUsed
          };

          self._logDecision('metadata.gallery', finalItems.length > 0 ? 'resolved' : 'empty', {
            totalCount: finalItems.length,
            albumSessionActive: isAlbumSessionActive,
            sources: sourceSet,
            kinds: finalItems.map(function (x) { return x.kind; }),
            caaReleaseId: caaReleaseIdUsed,
            caaAdded: caaAdded,
            caaRejected: caaRejected,
            wikiAdded: wikiAdded,
            wikiRejected: wikiRejected
          });

          var cacheableItems = rawCollected.slice(0, 12).filter(function (x) {
            return x.kind !== 'front' || x.source === 'coverartarchive';
          });
          if (cacheableItems.length > 0) {
            var toCache = {
              items: cacheableItems,
              sources: sourceSet,
              caaReleaseId: caaReleaseIdUsed
            };
            return self._cacheSet(cacheKey, toCache, ttls.standardTtlDays).then(function () {
              return result;
            });
          }
          return result;
        });
      });
    };

    /**
     * Fetches the factual album running order & track durations from MusicBrainz once per album
     * (cached 30 days by normalized artist::album).
     */
    MetadataEngine.prototype.fetchTracklist = function (track, context, options) {
      var norm = normalizeTrack(track);
      var ctx = context || {};
      var opts = options || {};
      var signal = opts.signal || null;
      var self = this;

      if (!norm.album || isPlaceholderArtist(norm.artist) || isNonTrackInput(norm)) {
        return Promise.resolve(null);
      }

      var settings = this._safeGetSettings();
      if (settings.demo && settings.demo.enabled) {
        return Promise.resolve(null);
      }

      var ttls = extractCacheTtlDays(settings);
      var cacheKey = buildVersionedCacheKey('tracklist', '', norm.artist, norm.album, '');

      return this._cacheGet(cacheKey, ttls.standardTtlDays).then(function (cached) {
        if (cached && Array.isArray(cached.tracks) && cached.tracks.length >= 2) {
          self._logDecision('metadata.tracklist', 'cache_hit', {
            album: norm.album,
            trackCount: cached.tracks.length,
            releaseId: cached.releaseId || ''
          });
          return cached;
        }

        var knownRgId = trimStr(
          ctx.releaseGroupId ||
          (ctx.credits && ctx.credits.releaseGroupId) ||
          (ctx.coverArt && ctx.coverArt.mbid) ||
          self._lookupDiscoveredReleaseGroup(norm.artist, norm.album, norm.title) ||
          ''
        );
        var primaryTypeHint = (ctx.credits && ctx.credits.releasePrimaryType) || '';
        var rgPromise = knownRgId
          ? Promise.resolve({ id: knownRgId, primaryType: primaryTypeHint })
          : self._findMusicBrainzReleaseGroup(norm.artist, norm.album, signal).then(function (rgRes) {
              var ch = rgRes && rgRes.chosen;
              return ch && ch.id
                ? { id: ch.id, primaryType: ch['primary-type'] || '' }
                : { id: '', primaryType: '' };
            });

        var directReleaseId = trimStr(ctx.releaseId || (ctx.credits && ctx.credits.releaseId) || '');
        var preferredCount = (typeof ctx.preferredTrackCount === 'number' && ctx.preferredTrackCount > 0)
          ? ctx.preferredTrackCount
          : ((ctx.credits && typeof ctx.credits.albumTotalTracks === 'number' && ctx.credits.albumTotalTracks > 0)
              ? ctx.credits.albumTotalTracks
              : 0);

        function lookupReleaseById(relId, rgIdVal, primaryTypeVal) {
          if (!relId) {
            return Promise.resolve(null);
          }
          var baseRelUrl = 'https://musicbrainz.org/ws/2/release/' + encodeURIComponent(relId);
          var enrichedUrl = baseRelUrl + '?inc=recordings+recording-level-rels+work-rels+work-level-rels+artist-rels&fmt=json';
          var basicUrl = baseRelUrl + '?inc=recordings&fmt=json';

          function acceptReleasePayload(relData) {
            var parsedTracklist = extractReleaseTracklist(relData, norm.artist, norm.album, rgIdVal, primaryTypeVal);
            if (parsedTracklist && typeof opts.onMbReleaseData === 'function') {
              try {
                opts.onMbReleaseData(relData);
              } catch (_err) {
                // Ignore optional baseline callback errors
              }
            }
            return parsedTracklist;
          }

          return self._fetchMusicBrainzJson(enrichedUrl, { signal: signal }).then(function (lookupRes) {
            if (lookupRes && lookupRes.ok && lookupRes.data) {
              return acceptReleasePayload(lookupRes.data);
            }
            return self._fetchMusicBrainzJson(basicUrl, { signal: signal }).then(function (fallbackRes) {
              if (!fallbackRes || !fallbackRes.ok || !fallbackRes.data) {
                return null;
              }
              return acceptReleasePayload(fallbackRes.data);
            });
          });
        }

        function hasAnyTrackDuration(parsed) {
          if (!parsed || !Array.isArray(parsed.tracks)) {
            return false;
          }
          for (var i = 0; i < parsed.tracks.length; i += 1) {
            if (typeof parsed.tracks[i].durationSecs === 'number' && parsed.tracks[i].durationSecs > 0) {
              return true;
            }
          }
          return false;
        }

        return rgPromise.then(function (rgInfo) {
          if (!rgInfo || !rgInfo.id) {
            if (directReleaseId) {
              return lookupReleaseById(directReleaseId, '', primaryTypeHint);
            }
            self._logDecision('metadata.tracklist', 'empty_no_release_group', { album: norm.album });
            return null;
          }
          var relBrowseUrl = 'https://musicbrainz.org/ws/2/release?release-group=' +
            encodeURIComponent(rgInfo.id) +
            '&inc=media&fmt=json&limit=25';
          return self._fetchMusicBrainzJson(relBrowseUrl, { signal: signal }).then(function (relRes) {
            var releases = (relRes && relRes.ok && relRes.data && Array.isArray(relRes.data.releases))
              ? relRes.data.releases
              : [];
            if (releases.length === 0) {
              if (directReleaseId) {
                return lookupReleaseById(directReleaseId, rgInfo.id, rgInfo.primaryType);
              }
              self._logDecision('metadata.tracklist', 'empty_no_releases', { releaseGroupId: rgInfo.id });
              return null;
            }

            var targetTrackNorm = normalizeTrackMatchKey(norm.title);
            var scored = releases.slice().sort(function (a, b) {
              function scoreRel(r) {
                if (!r) return -9999;
                var st = String(r.status || '').toLowerCase();
                var tc = Number(r['track-count']) || 0;
                if (!tc && Array.isArray(r.media)) {
                  for (var mi = 0; mi < r.media.length; mi += 1) {
                    tc += Number(r.media[mi] && r.media[mi]['track-count']) ||
                      (Array.isArray(r.media[mi] && (r.media[mi].tracks || r.media[mi].track)) ? (r.media[mi].tracks || r.media[mi].track).length : 0);
                  }
                }
                var sc = 0;
                if (st === 'official') sc += 100;
                else if (st === 'bootleg' || st === 'pseudo-release') sc -= 60;
                if (directReleaseId && r.id === directReleaseId) sc += 20;
                if (preferredCount > 0 && tc > 0) {
                  sc += (tc === preferredCount) ? 85 : (-Math.min(40, Math.abs(tc - preferredCount) * 8));
                }
                if (releaseContainsTrackTitle(r, targetTrackNorm)) sc += 80;
                if (Array.isArray(r.media) && r.media.length > 0 && (r.media[0].tracks || r.media[0].track)) sc += 30;
                var firstFmt = Array.isArray(r.media) && r.media[0] ? String(r.media[0].format || '') : '';
                if (/^(?:cd|digital media)$/i.test(firstFmt)) sc += 30;
                else if (/\b(?:vinyl|cassette|acetate|shellac)\b/i.test(firstFmt)) sc -= 20;
                if (tc >= 2) sc += 15;
                if (r.country === 'XW' || r.country === 'US' || r.country === 'GB') sc += 5;
                sc -= Math.min(tc, 60) * 0.2;
                return sc;
              }
              return scoreRel(b) - scoreRel(a);
            });

            function tryCandidate(idx, fallbackParsed) {
              if (idx >= Math.min(2, scored.length)) {
                return Promise.resolve(fallbackParsed);
              }
              var rel = scored[idx];
              if (!rel || !rel.id) {
                return tryCandidate(idx + 1, fallbackParsed);
              }
              var directParsed = extractReleaseTracklist(rel, norm.artist, norm.album, rgInfo.id, rgInfo.primaryType);
              var lookupPromise = directParsed
                ? Promise.resolve(directParsed)
                : lookupReleaseById(rel.id, rgInfo.id, rgInfo.primaryType);
              return lookupPromise.then(function (parsed) {
                if (parsed && hasAnyTrackDuration(parsed)) {
                  return parsed;
                }
                return tryCandidate(idx + 1, fallbackParsed || parsed);
              });
            }

            return tryCandidate(0, null).then(function (resolved) {
              if (resolved) {
                return resolved;
              }
              return directReleaseId ? lookupReleaseById(directReleaseId, rgInfo.id, rgInfo.primaryType) : null;
            });
          });
        }).then(function (resolvedTracklist) {
          if (!resolvedTracklist) {
            self._logDecision('metadata.tracklist', 'empty', { album: norm.album });
            return null;
          }
          self._logDecision('metadata.tracklist', 'resolved', {
            album: norm.album,
            releaseId: resolvedTracklist.releaseId,
            discCount: resolvedTracklist.discCount,
            trackCount: resolvedTracklist.tracks.length,
            allDurationsKnown: resolvedTracklist.allDurationsKnown
          });
          return self._cacheSet(cacheKey, resolvedTracklist, ttls.standardTtlDays).then(function () {
            return resolvedTracklist;
          });
        });
      });
    };
  }

  var MetadataCatalog = {
    attach: attach,
    buildTracklistViewData: buildTracklistViewData,
    extractPlaylistAlbumRun: extractPlaylistAlbumRun
  };

  root.BluOSTV._MetadataCatalog = MetadataCatalog;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = MetadataCatalog;
  }
})(typeof window !== 'undefined' ? window : globalThis);
