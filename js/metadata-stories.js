/**
 * metadata-stories.js — Music Stories, Collaborator Crossovers & Showcase Whispers
 *
 * Extracted from metadata.js (Phase 4 module split). Houses narrative enrichment
 * attached to MetadataEngine.prototype:
 *   1. Music Stories / Anecdotes (Wikipedia + Gemini verification + album-session dedup)
 *   2. Collaborator Crossovers (known collaborator fame check + Wikipedia notable works)
 *   3. Showcase Whispers (ambient floating insights for Showcase idle mode)
 *
 * Depends on: metadata-utils.js, metadata-clients.js
 */
(function (root) {
  'use strict';

  var U = (root && root.BluOSTV && root.BluOSTV._MetadataUtils) ||
    (typeof require === 'function' ? require('./metadata-utils.js') : {});

  var AI_BADGE_TEXT = U.AI_BADGE_TEXT;
  var getAlbumSessionHelper = U.getAlbumSessionHelper;
  var uniqueStrings = U.uniqueStrings;
  var trimStr = U.trimStr;
  var containsHebrewScript = U.containsHebrewScript;
  var isPlaceholderArtist = U.isPlaceholderArtist;
  var isPlaceholderTitle = U.isPlaceholderTitle;
  var isPlaceholderAlbum = U.isPlaceholderAlbum;
  var isNonTrackInput = U.isNonTrackInput;
  var normalizeKeyPart = U.normalizeKeyPart;
  var buildVersionedCacheKey = U.buildVersionedCacheKey;
  var toArray = U.toArray;
  var normalizeTrack = U.normalizeTrack;
  var extractApiSettings = U.extractApiSettings;
  var resolveGeminiModelForTier = U.resolveGeminiModelForTier;
  var resolveRichGeminiCacheTtlDays = U.resolveRichGeminiCacheTtlDays;
  var extractCacheTtlDays = U.extractCacheTtlDays;
  var parseJsonSafely = U.parseJsonSafely;
  var normalizeArtistComparisonKey = U.normalizeArtistComparisonKey;
  var isSameOrCurrentArtist = U.isSameOrCurrentArtist;
  var stripWikiMarkup = U.stripWikiMarkup;
  var stripEditionSuffix = U.stripEditionSuffix;
  var stripFeaturedArtistSuffix = U.stripFeaturedArtistSuffix;
  var normalizeTrackComparisonTitle = U.normalizeTrackComparisonTitle;
  var buildMediaWikiCandidates = U.buildMediaWikiCandidates;
  var buildArtistWikiCandidates = U.buildArtistWikiCandidates;
  var isValidArtistWikipediaSummary = U.isValidArtistWikipediaSummary;
  var sanitizeStoryTextLanguage = U.sanitizeStoryTextLanguage;
  var isMusicRelatedWikipediaSummary = U.isMusicRelatedWikipediaSummary;
  var isValidTrackWikipediaSummary = U.isValidTrackWikipediaSummary;
  var isValidAlbumWikipediaSummary = U.isValidAlbumWikipediaSummary;

  function sanitizeWikiSearchTerm(value) {
    return trimStr(value).replace(/"+/g, '');
  }

  // =========================================================================
  // 1. STORY VALIDATION & CANDIDATE HELPERS
  // =========================================================================

  var NON_PROSE_ALBUM_SECTION_RE = /^(?:track\s*list(?:ing)?|personnel|credits?|charts?|weekly\s+charts?|year-?end\s+charts?|certifications?|release\s+history|references?|external\s+links?|see\s+also|notes?|bibliography|further\s+reading|discography|\u05E8\u05E9\u05D9\u05DE\u05EA\s+\u05E9\u05D9\u05E8\u05D9\u05DD|\u05E8\u05E9\u05D9\u05DE\u05EA\s+\u05D4\u05E9\u05DE\u05E2\u05D4|\u05DE\u05E9\u05EA\u05EA\u05E4\u05D9\u05DD|\u05E6\u05D5\u05D5\u05EA|\u05E7\u05E8\u05D3\u05D9\u05D8\u05D9\u05DD|\u05DE\u05E6\u05E2\u05D3\u05D9\u05DD|\u05E0\u05EA\u05D5\u05E0\u05D9\s+\u05DE\u05DB\u05D9\u05E8\u05D5\u05EA|\u05E7\u05D9\u05E9\u05D5\u05E8\u05D9\u05DD\s+\u05D7\u05D9\u05E6\u05D5\u05E0\u05D9\u05D9\u05DD|\u05D4\u05E2\u05E8\u05D5\u05EA\s+\u05E9\u05D5\u05DC\u05D9\u05D9\u05DD|\u05E8\u05D0\u05D5\s+\u05D2\u05DD|\u05DC\u05E7\u05E8\u05D9\u05D0\u05D4\s+\u05E0\u05D5\u05E1\u05E4\u05EA)$/i;
  var SONG_MENTION_CUE_RE = /\b(?:title\s+track|song|single|track|music\s+video|opener|closer|ballad|anthem|duet|cover)\b|\u05E9\u05D9\u05E8\s+\u05D4\u05E0\u05D5\u05E9\u05D0|\u05D4\u05E9\u05D9\u05E8|\u05E9\u05D9\u05E8|\u05E1\u05D9\u05E0\u05D2\u05DC|\u05E8\u05E6\u05D5\u05E2\u05D4|\u05D5\u05D9\u05D3\u05D0\u05D5\s+\u05E7\u05DC\u05D9\u05E4|\u05D4\u05E7\u05D8\u05E2/i;

  function removeBalancedDelimitedBlocks(str, openSeq, closeSeq) {
    var s = String(str || '');
    var out = '';
    var i = 0;
    var depth = 0;
    var openLen = openSeq.length;
    var closeLen = closeSeq.length;
    while (i < s.length) {
      if (s.slice(i, i + openLen) === openSeq) {
        if (depth === 0) {
          out += ' ';
        }
        depth += 1;
        i += openLen;
        continue;
      }
      if (depth > 0 && s.slice(i, i + closeLen) === closeSeq) {
        depth -= 1;
        i += closeLen;
        continue;
      }
      if (depth === 0) {
        out += s.charAt(i);
      }
      i += 1;
    }
    return out;
  }

  function removeSpecialWikiLinks(str) {
    var s = String(str || '');
    var prefixRe = /^\[\[\s*(?:File|Image|Category|\u05E7\u05D5\u05D1\u05E5|\u05EA\u05DE\u05D5\u05E0\u05D4|\u05E7\u05D8\u05D2\u05D5\u05E8\u05D9\u05D4)\s*:/i;
    var out = '';
    var i = 0;
    while (i < s.length) {
      if (s.charAt(i) === '[' && s.charAt(i + 1) === '[' && prefixRe.test(s.slice(i, i + 40))) {
        var depth = 1;
        i += 2;
        while (i < s.length && depth > 0) {
          if (s.charAt(i) === '[' && s.charAt(i + 1) === '[') {
            depth += 1;
            i += 2;
          } else if (s.charAt(i) === ']' && s.charAt(i + 1) === ']') {
            depth -= 1;
            i += 2;
          } else {
            i += 1;
          }
        }
        out += ' ';
        continue;
      }
      out += s.charAt(i);
      i += 1;
    }
    return out;
  }

  function extractAlbumInfoboxBlock(wikitext) {
    var raw = String(wikitext || '');
    var match = raw.match(/\{\{\s*(?:infobox\s+album|\u05D0\u05DC\u05D1\u05D5\u05DD)(?=[\s|}])/i);
    if (!match || typeof match.index !== 'number') {
      return '';
    }
    var i = match.index;
    var depth = 0;
    while (i < raw.length) {
      if (raw.charAt(i) === '{' && raw.charAt(i + 1) === '{') {
        depth += 1;
        i += 2;
        continue;
      }
      if (raw.charAt(i) === '}' && raw.charAt(i + 1) === '}') {
        depth -= 1;
        i += 2;
        if (depth <= 0) {
          return raw.slice(match.index, i);
        }
        continue;
      }
      i += 1;
    }
    return '';
  }

  function splitTopLevelInfoboxFields(infoboxBlock) {
    if (!infoboxBlock || infoboxBlock.length < 4) {
      return [];
    }
    var inner = infoboxBlock.slice(2, -2);
    var fields = [];
    var cur = '';
    var braceDepth = 0;
    var bracketDepth = 0;
    for (var i = 0; i < inner.length; i += 1) {
      var ch = inner.charAt(i);
      var next = inner.charAt(i + 1);
      if (ch === '{' && next === '{') {
        braceDepth += 1;
        cur += '{{';
        i += 1;
        continue;
      }
      if (ch === '}' && next === '}' && braceDepth > 0) {
        braceDepth -= 1;
        cur += '}}';
        i += 1;
        continue;
      }
      if (ch === '[' && next === '[') {
        bracketDepth += 1;
        cur += '[[';
        i += 1;
        continue;
      }
      if (ch === ']' && next === ']' && bracketDepth > 0) {
        bracketDepth -= 1;
        cur += ']]';
        i += 1;
        continue;
      }
      if (ch === '|' && braceDepth === 0 && bracketDepth === 0) {
        fields.push(cur);
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur) {
      fields.push(cur);
    }
    return fields;
  }

  function cleanInfoboxFieldValue(rawVal) {
    var s = String(rawVal || '')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<ref[^>]*\/>/gi, ' ')
      .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, ' ');
    s = stripWikiMarkup(s)
      .replace(/\r?\n+/g, ', ')
      .replace(/\s+/g, ' ')
      .replace(/^[,\s|]+|[,\s|]+$/g, '')
      .replace(/\s*,\s*(?:,\s*)+/g, ', ')
      .trim();
    if (!s || /^(?:none|unknown|n\/a|-+)$/i.test(s)) {
      return '';
    }
    return s;
  }

  function extractAlbumFactsFromInfobox(wikitext, albumLabel) {
    var block = extractAlbumInfoboxBlock(wikitext);
    if (!block) {
      return '';
    }
    var fields = splitTopLevelInfoboxFields(block);
    var values = {
      producer: '',
      released: '',
      studio: '',
      recorded: '',
      label: ''
    };
    for (var i = 0; i < fields.length; i += 1) {
      var eqMatch = fields[i].match(/^\s*([^=\n]+?)\s*=\s*([\s\S]*)$/);
      if (!eqMatch) continue;
      var key = trimStr(eqMatch[1]).toLowerCase();
      var val = cleanInfoboxFieldValue(eqMatch[2]);
      if (!val) continue;
      if (!values.producer && /^(?:producer|\u05DE\u05E4\u05D9\u05E7|\u05DE\u05E4\u05D9\u05E7\u05D9\u05DD|\u05D4\u05E4\u05E7\u05D4|\u05D4\u05E4\u05E7\u05D4\s+\u05DE\u05D5\u05D6\u05D9\u05E7\u05DC\u05D9\u05EA)$/.test(key)) {
        values.producer = val;
      } else if (!values.released && /^(?:released|\u05D9\u05E6\u05D0\s+\u05DC\u05D0\u05D5\u05E8)$/.test(key)) {
        values.released = val;
      } else if (!values.studio && /^(?:studio|\u05DE\u05E7\u05D5\u05DD\s+\u05D4\u05E7\u05DC\u05D8\u05D4|\u05D0\u05D5\u05DC\u05E4\u05DF)$/.test(key)) {
        values.studio = val;
      } else if (!values.recorded && /^(?:recorded|\u05D4\u05D5\u05E7\u05DC\u05D8)$/.test(key)) {
        values.recorded = val;
      } else if (!values.label && /^(?:label|\u05D7\u05D1\u05E8\u05EA\s+\u05EA\u05E7\u05DC\u05D9\u05D8\u05D9\u05DD)$/.test(key)) {
        values.label = val;
      }
    }
    var parts = [];
    if (values.producer) parts.push('Producer: ' + values.producer);
    if (values.released) parts.push('Released: ' + values.released);
    if (values.studio) parts.push('Studio: ' + values.studio);
    if (values.recorded) parts.push('Recorded: ' + values.recorded);
    if (values.label) parts.push('Label: ' + values.label);
    if (parts.length === 0) {
      return '';
    }
    var labelText = trimStr(albumLabel) || 'Album';
    return ('Verified Album Facts (' + labelText + '): ' + parts.join(' | ')).slice(0, 400);
  }

  function cleanAlbumNarrativeWikitext(wikitext) {
    var s = String(wikitext || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    s = s
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<ref[^>]*\/>/gi, ' ')
      .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, ' ');
    s = removeBalancedDelimitedBlocks(s, '{{', '}}');
    s = removeBalancedDelimitedBlocks(s, '{|', '|}');
    s = removeSpecialWikiLinks(s);
    s = s
      .replace(/\[\[(?:[^|\]]*\|)?([^\]]+)\]\]/g, '$1')
      .replace(/'''?/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&ndash;|&mdash;/gi, '\u2013')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ');
    var lines = s.split('\n');
    var normalizedLines = [];
    for (var i = 0; i < lines.length; i += 1) {
      normalizedLines.push(lines[i].replace(/[ \t]+/g, ' ').trim());
    }
    return normalizedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function splitWikitextIntoSections(cleanedText) {
    var lines = String(cleanedText || '').split('\n');
    var sections = [];
    var currentHeading = '';
    var buffer = [];
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      var headingMatch = line.match(/^={2,}\s*(.+?)\s*={2,}\s*$/);
      if (headingMatch) {
        if (buffer.length > 0) {
          sections.push({ heading: currentHeading, text: buffer.join('\n').trim() });
          buffer = [];
        }
        currentHeading = trimStr(headingMatch[1]);
      } else {
        buffer.push(line);
      }
    }
    if (buffer.length > 0) {
      sections.push({ heading: currentHeading, text: buffer.join('\n').trim() });
    }
    return sections;
  }

  function buildTrackMentionVariants(trackTitle) {
    var base = stripEditionSuffix(trackTitle);
    var noFeat = stripFeaturedArtistSuffix(base || trackTitle);
    var rawList = [base, noFeat];
    var out = [];
    for (var i = 0; i < rawList.length; i += 1) {
      var v = trimStr(rawList[i]);
      if (v.length >= 2 && out.indexOf(v) === -1) {
        out.push(v);
      }
    }
    return out;
  }

  function paragraphMentionsTrackVariant(paragraph, variant, isTitleTrack, isLeadParagraph) {
    var escaped = escapeRegexLiteral(variant);
    var boundaryRe = new RegExp('(?:^|[^A-Za-z0-9\\u0590-\\u05FF])' + escaped + '(?=$|[^A-Za-z0-9\\u0590-\\u05FF])', 'i');
    if (!boundaryRe.test(paragraph)) {
      return false;
    }
    var quotedRe = new RegExp('["\'\\u201C\\u201D\\u2018\\u2019\\u05F4]' + escaped + '["\'\\u201C\\u201D\\u2018\\u2019\\u05F4]', 'i');
    var hasQuoted = quotedRe.test(paragraph);
    var hasSongCue = SONG_MENTION_CUE_RE.test(paragraph);

    if (isTitleTrack) {
      if (isLeadParagraph && !/\b(?:title\s+track|single)\b|\u05E9\u05D9\u05E8\s+\u05D4\u05E0\u05D5\u05E9\u05D0|\u05E1\u05D9\u05E0\u05D2\u05DC/i.test(paragraph)) {
        return false;
      }
      return hasSongCue || hasQuoted;
    }
    if (variant.length <= 3) {
      return hasQuoted || hasSongCue;
    }
    return true;
  }

  /**
   * Extracts verified album facts (infobox) and prose paragraphs mentioning `trackTitle`
   * from a parent album's Wikipedia wikitext while skipping non-prose tables/lists.
   */
  function extractTrackContextFromAlbumWikitext(wikitext, trackTitle, options) {
    var opts = options || {};
    var pageTitle = trimStr(opts.pageTitle || '');
    var raw = String(wikitext || '');
    var emptyOut = {
      validAlbumPage: false,
      hasTrackMention: false,
      trackMentionsText: '',
      albumFactsText: '',
      pageTitle: pageTitle
    };
    if (!raw) {
      return emptyOut;
    }

    var artistName = trimStr(opts.artistName || '');
    var albumName = trimStr(opts.albumName || '');
    var hasAlbumInfobox = /\{\{\s*(?:infobox\s+album|\u05D0\u05DC\u05D1\u05D5\u05DD)(?=[\s|}])/i.test(raw);
    var hasMusicKeyword = /\b(?:album|studio\s+album|track\s+listing)\b|\u05D0\u05DC\u05D1\u05D5\u05DD|\u05E8\u05E9\u05D9\u05DE\u05EA\s+\u05E9\u05D9\u05E8\u05D9\u05DD|\u05D4\u05D5\u05E4\u05E7|\u05E9\u05D9\u05E8/i.test(raw.slice(0, 4000));
    if (!hasAlbumInfobox && !hasMusicKeyword) {
      return emptyOut;
    }
    if (artistName && !isPlaceholderArtist(artistName)) {
      var artistNorm = artistName.toLowerCase();
      var haystack = (pageTitle + ' ' + raw.slice(0, 6000)).toLowerCase();
      if (haystack.indexOf(artistNorm) === -1) {
        return emptyOut;
      }
    }

    var albumFactsText = extractAlbumFactsFromInfobox(raw, albumName || pageTitle);
    var cleaned = cleanAlbumNarrativeWikitext(raw);
    var sections = splitWikitextIntoSections(cleaned);
    var variants = buildTrackMentionVariants(trackTitle);
    var albumBaseNorm = albumName ? normalizeTrackComparisonTitle(stripEditionSuffix(albumName)) : '';

    var matchedParagraphs = [];
    if (variants.length > 0) {
      for (var si = 0; si < sections.length; si += 1) {
        var sec = sections[si];
        if (sec.heading && NON_PROSE_ALBUM_SECTION_RE.test(sec.heading)) {
          continue;
        }
        var paras = sec.text.split(/\n{2,}/);
        for (var pi = 0; pi < paras.length; pi += 1) {
          var para = trimStr(paras[pi].replace(/\s+/g, ' '));
          if (para.length < 35) {
            continue;
          }
          var isLeadPara = !sec.heading && pi === 0;
          var matched = false;
          for (var vi = 0; vi < variants.length; vi += 1) {
            var isTitleTrack = Boolean(albumBaseNorm && normalizeTrackComparisonTitle(variants[vi]) === albumBaseNorm);
            if (paragraphMentionsTrackVariant(para, variants[vi], isTitleTrack, isLeadPara)) {
              matched = true;
              break;
            }
          }
          if (matched && matchedParagraphs.indexOf(para) === -1) {
            matchedParagraphs.push(para);
          }
        }
      }
    }

    var trackMentionsText = matchedParagraphs.join('\n\n').slice(0, 1600).trim();
    return {
      validAlbumPage: true,
      hasTrackMention: Boolean(trackMentionsText),
      trackMentionsText: trackMentionsText,
      albumFactsText: albumFactsText,
      pageTitle: pageTitle
    };
  }

  function summarizeCreditsContext(creditsObj) {
    if (!creditsObj || typeof creditsObj !== 'object') {
      return '';
    }
    function namesOf(arr, cap) {
      if (!Array.isArray(arr)) {
        return '';
      }
      var out = [];
      for (var i = 0; i < arr.length && out.length < cap; i += 1) {
        var n = arr[i] && trimStr(arr[i].name);
        if (n && out.indexOf(n) === -1) {
          out.push(n);
        }
      }
      return out.join(', ');
    }
    var segs = [];
    var writers = namesOf(creditsObj.songwriting, 4);
    var producers = namesOf(creditsObj.production, 4);
    var performers = namesOf(creditsObj.performers, 4);
    if (writers) segs.push('Songwriting: ' + writers);
    if (producers) segs.push('Production: ' + producers);
    if (performers) segs.push('Performers: ' + performers);
    return segs.join(' | ');
  }

  function parseExternalWikipediaContext(wikipediaContext) {
    var externalContextParts = [];
    var hasPreFetchedTrackSummary = false;
    if (typeof wikipediaContext === 'string') {
      if (trimStr(wikipediaContext)) {
        externalContextParts.push(trimStr(wikipediaContext));
        hasPreFetchedTrackSummary = true;
      }
    } else if (wikipediaContext && typeof wikipediaContext === 'object') {
      var primaryCtx = trimStr(
        wikipediaContext.trackSummary ||
        wikipediaContext.extract ||
        wikipediaContext.summary ||
        ''
      );
      if (primaryCtx) {
        externalContextParts.push(primaryCtx);
        hasPreFetchedTrackSummary = true;
      }
      var extraCtxFields = [
        wikipediaContext.artistSummary,
        wikipediaContext.albumSummary,
        wikipediaContext.additionalContext
      ];
      for (var c = 0; c < extraCtxFields.length; c += 1) {
        var extraPart = trimStr(extraCtxFields[c]);
        if (extraPart) {
          externalContextParts.push(extraPart);
        }
      }
    }
    return {
      externalContextText: externalContextParts.join('\n\n'),
      hasPreFetchedTrackSummary: hasPreFetchedTrackSummary
    };
  }

  /**
   * Counts sentences in a short whisper string while ignoring initials/abbreviations (e.g. "St.", "Mr.", "J. R.").
   */
  function countWhisperSentences(text) {
    var clean = trimStr(text);
    if (!clean) {
      return 0;
    }
    var masked = clean
      .replace(/\b(?:Mr|Mrs|Ms|Dr|Prof|St|Mt|Jr|Sr|No|Vol|Op|Inc|Ltd|Co|U\.S|U\.K|feat|ft|vs)\./gi, '$&_SAFE')
      .replace(/\b[A-Za-z]\.(?=\s*[A-Za-z])/g, 'X_SAFE');
    var internalBreaks = masked.match(/[.!?](?:["'\u201D\u2019)]*)\s+[A-Z\u0590-\u05FF0-9"'\u201C\u2018(]/g);
    return 1 + (internalBreaks ? internalBreaks.length : 0);
  }

  /**
   * Shared deterministic quality & deduplication inspector for both Track Stories
   * (mode='story') and Showcase Ambient Whispers (mode='whisper').
   */
  function inspectMusicStoryCandidate(entry, context) {
    var ctx = context || {};
    var mode = ctx.mode === 'whisper' ? 'whisper' : 'story';
    var isHebrew = Boolean(ctx.isHebrewTrack);
    var isObj = Boolean(entry && typeof entry === 'object');

    if (mode === 'story' && !isObj) {
      return {
        kept: false,
        preSeenValid: false,
        title: '',
        category: '',
        text: '',
        body: '',
        scope: trimStr(ctx.defaultScope || 'track').toLowerCase() || 'track',
        confidence: '',
        sourceHint: '',
        matchedSeenTitle: '',
        rejectReason: 'Entry is not an object'
      };
    }

    var rawText = (typeof entry === 'string')
      ? trimStr(entry)
      : trimStr(mode === 'whisper'
        ? (entry.text || entry.whisper || entry.sentence || entry.fact || entry.body)
        : (entry.body || entry.text || entry.description || entry.content));
    var rawHeadline = isObj ? trimStr(entry.title || entry.headline || '') : '';
    var confidence = isObj ? trimStr(entry.confidence || '').toLowerCase() : 'medium';
    var scope = isObj
      ? trimStr(entry.scope || ctx.defaultScope || 'track').toLowerCase()
      : trimStr(ctx.defaultScope || 'track').toLowerCase();
    var sourceHint = isObj ? trimStr(entry.sourceHint || entry.source_hint || '') : '';
    var category = isObj ? (trimStr(entry.category || entry.type || 'History') || 'History') : 'History';

    if (scope !== 'track' && scope !== 'album' && scope !== 'artist') {
      scope = trimStr(ctx.defaultScope || 'track').toLowerCase() || 'track';
    }

    var text = sanitizeStoryTextLanguage(rawText, isHebrew).replace(/\s+/g, ' ').trim();
    var headline = rawHeadline ? sanitizeStoryTextLanguage(rawHeadline, isHebrew).replace(/\s+/g, ' ').trim() : '';
    var rejectReason = '';

    var rumorRe = mode === 'whisper'
      ? /\b(?:rumor(?:ed)?\s+has\s+it|it\s+is\s+rumored|legend\s+has\s+it|legend\s+says|unconfirmed|reportedly|allegedly|supposedly|might\s+have\s+been|could\s+have\s+been|probably|perhaps)\b/i
      : /\b(?:rumor(?:ed)?\s+has\s+it|it\s+is\s+rumored|legend\s+has\s+it|legend\s+says|unconfirmed\s+rumor)\b/i;

    if (confidence === 'low' || confidence === 'none' || confidence === 'uncertain') {
      rejectReason = 'Rejected by confidence="' + confidence + '"';
    } else if (sourceHint && /^(?:none|unknown|unverified|guess|n\/a|made up|speculation)$/i.test(sourceHint)) {
      rejectReason = 'Rejected by sourceHint="' + sourceHint + '"';
    } else if (!text) {
      rejectReason = mode === 'whisper' ? 'Rejected: empty whisper text' : 'Rejected: empty body';
    } else if (rumorRe.test(text)) {
      rejectReason = mode === 'whisper'
        ? 'Rejected by speculative/rumor phrasing'
        : 'Rejected by unconfirmed rumor phrase in body';
    } else if (/^(?:in\s+this\s+story|read\s+more|click\s+to|the\s+story\s+behind|fun\s+fact\s*:|did\s+you\s+know)\b/i.test(text)) {
      rejectReason = 'Rejected by clickbait/meta opener';
    } else if (mode === 'whisper' && /(?:\.{3}|\u2026|:|\?)\s*$/.test(text)) {
      rejectReason = 'Rejected: incomplete teaser punctuation';
    } else if (/\b(?:timeless\s+classic|undeniable\s+masterpiece|fan\s+favorite|beloved\s+classic|sonic\s+tapestry|standout\s+track|showcases?\s+(?:the|their)\s+signature|essential\s+listening|musical\s+masterpiece|instant\s+classic|critically\s+acclaimed\s+classic)\b/i.test(text)) {
      rejectReason = 'Rejected by cliché filler phrasing';
    } else if (/^["\u201C']?[^"\u201D']{1,60}["\u201D']?\s+(?:is|was)\s+(?:a|an)\s+(?:\d{4}\s+)?(?:song|track|single|album|studio\s+album)\s+(?:by|from|released)\b/i.test(text)) {
      rejectReason = 'Rejected: dry identity boilerplate';
    } else if (!ctx.hasReferenceContext && /\b(?:novel\s+by|film\s+directed\s+by|television\s+series|chemical\s+compound|village\s+in)\b/i.test(text)) {
      rejectReason = 'Rejected by non-musical disambiguation cue';
    } else if (mode === 'whisper') {
      var minLen = isHebrew ? 20 : 28;
      if (text.length < minLen) {
        rejectReason = 'Rejected: too short (' + text.length + ' chars < ' + minLen + ')';
      } else if (text.length > 180) {
        rejectReason = 'Rejected: too long (' + text.length + ' chars > 180)';
      } else if (countWhisperSentences(text) > 1) {
        rejectReason = 'Rejected: contains multiple sentences';
      }
    } else {
      var storyMinLen = isHebrew ? 12 : 16;
      if (text.length < storyMinLen) {
        rejectReason = 'Rejected: body too short (' + text.length + ' chars < ' + storyMinLen + ')';
      } else if (text.length > 1200) {
        rejectReason = 'Rejected: body too long (' + text.length + ' chars > 1200)';
      }
    }

    if (mode === 'whisper' && !rejectReason && !/[.!]$/.test(text)) {
      text += '.';
    }

    var preSeenValid = !rejectReason;
    var albumHelper = getAlbumSessionHelper();
    var topicOpts = { artist: ctx.artistName, album: ctx.albumName };
    var existingList = Array.isArray(ctx.existingTexts) ? ctx.existingTexts : [];
    var seenList = Array.isArray(ctx.seenItems) ? ctx.seenItems : [];
    var matchedSeenTitle = '';

    if (!rejectReason && existingList.length > 0) {
      var candCheckText = mode === 'whisper' ? text : (headline || text);
      var textNorm = normalizeKeyPart(candCheckText).replace(/[^\w\s\u0590-\u05FF]/g, '').trim();
      for (var ei = 0; ei < existingList.length; ei += 1) {
        var ex = String(existingList[ei] || '');
        var exNorm = normalizeKeyPart(ex).replace(/[^\w\s\u0590-\u05FF]/g, '').trim();
        if (exNorm && exNorm === textNorm) {
          rejectReason = mode === 'whisper' ? 'Rejected: duplicate of kept whisper' : 'Rejected: duplicate of kept story';
          break;
        }
        if (albumHelper && typeof albumHelper.filterUnseenStories === 'function') {
          var dupCheck = albumHelper.filterUnseenStories(
            [{ title: headline || text, body: text }],
            [{ title: ex, keywords: albumHelper.extractTopicKeywords(ex, topicOpts) }],
            topicOpts
          );
          if (dupCheck.filtered.length > 0) {
            rejectReason = mode === 'whisper' ? 'Rejected: overlaps kept whisper' : 'Rejected: overlaps kept story';
            break;
          }
        }
      }
    }

    if (!rejectReason && seenList.length > 0 && albumHelper && typeof albumHelper.filterUnseenStories === 'function') {
      var seenCheck = albumHelper.filterUnseenStories(
        [{ title: mode === 'whisper' ? text : headline, body: text }],
        seenList,
        topicOpts
      );
      if (seenCheck.filtered.length > 0) {
        matchedSeenTitle = seenCheck.filtered[0].matchedSeenTitle || '';
        rejectReason = mode === 'whisper'
          ? ('Rejected: already covered in album session ("' + matchedSeenTitle + '")')
          : ('Rejected: topic already shown earlier in album session ("' + matchedSeenTitle + '")');
      }
    }

    return {
      kept: !rejectReason,
      preSeenValid: preSeenValid,
      title: headline,
      category: category,
      text: text,
      body: text,
      scope: scope,
      confidence: confidence || 'medium',
      sourceHint: sourceHint,
      matchedSeenTitle: matchedSeenTitle,
      rejectReason: rejectReason || 'kept'
    };
  }

  /**
   * Shared track-specific reference context resolver (track Wikipedia + track credits)
   * used by both Track Stories (fetchAnecdotes) and Showcase Track Whispers (fetchShowcaseWhispers).
   */

  var NON_CREATIVE_CROSSOVER_ROLE_RE = /\b(?:mix(?:ing)?(?:\s+engineer)?|master(?:ing)?(?:\s+engineer)?|(?:recording|assistant|audio|sound|balance|tape|monitor|chief)\s+engineer|engineer|technician|artwork|art\s+direction|design|cover(?:\s+art)?|photography|photograph|photo|liner\s+notes|sleeve|management|coordinator)\b/i;
  var GENERIC_ENSEMBLE_NAME_RE = /^(?:various|various artists|chorus|choir|orchestra|strings|brass|horns|backing vocals|ensemble|band|the band)$/i;
  var CROSSOVER_PRODUCER_ROLE_RE = /\b(?:(?:co-?|executive\s+)?produc(?:er|tion)|arranger|orchestrator|conductor)\b/i;

  function isCreativeCrossoverRole(roleText) {
    var r = trimStr(roleText);
    if (!r) return false;
    return !NON_CREATIVE_CROSSOVER_ROLE_RE.test(r);
  }

  function extractFeaturedArtistsFromTitle(titleText) {
    var raw = trimStr(titleText);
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
      var fullKey = normalizeArtistComparisonKey(chunks[i]);
      if (fullKey && fullKey.length >= 3) {
        out[fullKey] = true;
      }
      var parts = chunks[i].split(/\s*(?:,|&|\/|;|\band\b)\s*/i);
      for (var pi = 0; pi < parts.length; pi += 1) {
        var key = normalizeArtistComparisonKey(parts[pi]);
        if (key && key.length >= 3) {
          out[key] = true;
        }
      }
    }
    return out;
  }

  /**
   * Ranks track credits for Collaborator Crossovers, dropping current artist/band,
   * previously featured album collaborators, and non-creative engineering/packaging roles.
   */
  function selectCollaboratorCandidates(credits, currentArtist, excludedNames, options) {
    if (!credits || typeof credits !== 'object') {
      return { candidates: [], skipped: [] };
    }
    var opts = options || {};
    var featuredSet = extractFeaturedArtistsFromTitle(opts.trackTitle || credits.trackTitle || '');
    var excludedSet = Object.create(null);
    var excludedList = Array.isArray(excludedNames) ? excludedNames : [];
    for (var ex = 0; ex < excludedList.length; ex += 1) {
      var exKey = normalizeArtistComparisonKey(excludedList[ex]);
      if (exKey) excludedSet[exKey] = true;
    }

    var deltaMap = Object.create(null);
    if (credits.delta && Array.isArray(credits.delta.thisTrack)) {
      for (var dt = 0; dt < credits.delta.thisTrack.length; dt += 1) {
        var dItem = credits.delta.thisTrack[dt];
        var dk = normalizeArtistComparisonKey(dItem && dItem.name);
        if (dk) {
          deltaMap[dk] = dItem;
        }
      }
    }
    var scopedSet = Object.create(null);
    if (Array.isArray(credits.trackScopedEntries)) {
      for (var ts = 0; ts < credits.trackScopedEntries.length; ts += 1) {
        var parts = String(credits.trackScopedEntries[ts] || '').split('::');
        var pk = normalizeArtistComparisonKey(parts[0] || '');
        if (pk) scopedSet[pk] = true;
      }
    }

    var personMap = Object.create(null);
    var personList = [];
    var bucketSpecs = [
      { key: 'performers', weight: 65 },
      { key: 'production', weight: 75 },
      { key: 'songwriting', weight: 35 },
      { key: 'other', weight: 40 }
    ];

    for (var bi = 0; bi < bucketSpecs.length; bi += 1) {
      var list = Array.isArray(credits[bucketSpecs[bi].key]) ? credits[bucketSpecs[bi].key] : [];
      for (var i = 0; i < list.length; i += 1) {
        var entry = list[i];
        var name = entry && trimStr(entry.name);
        if (!name || name.length < 3 || GENERIC_ENSEMBLE_NAME_RE.test(name)) continue;
        var normKey = normalizeArtistComparisonKey(name);
        if (!normKey) continue;
        if (!personMap[normKey]) {
          personMap[normKey] = {
            name: name,
            normKey: normKey,
            allRoles: [],
            creativeRoles: [],
            maxWeight: 0
          };
          personList.push(personMap[normKey]);
        }
        var pRec = personMap[normKey];
        var roles = Array.isArray(entry.roles) ? entry.roles : [];
        for (var ri = 0; ri < roles.length; ri += 1) {
          var roleStr = trimStr(roles[ri]);
          if (!roleStr) continue;
          if (pRec.allRoles.indexOf(roleStr) === -1) {
            pRec.allRoles.push(roleStr);
          }
          if (isCreativeCrossoverRole(roleStr)) {
            if (pRec.creativeRoles.indexOf(roleStr) === -1) {
              pRec.creativeRoles.push(roleStr);
            }
            var w = bucketSpecs[bi].weight;
            if ((bucketSpecs[bi].key === 'production' || bucketSpecs[bi].key === 'other') && CROSSOVER_PRODUCER_ROLE_RE.test(roleStr)) {
              w = Math.max(w, 85);
            }
            if (w > pRec.maxWeight) {
              pRec.maxWeight = w;
            }
          }
        }
      }
    }

    var candidates = [];
    var skipped = [];
    var hasAlbumDelta = Boolean(credits.delta && typeof credits.delta.priorTracksCount === 'number' && credits.delta.priorTracksCount > 0);

    for (var pi = 0; pi < personList.length; pi += 1) {
      var cand = personList[pi];
      if (currentArtist && !isPlaceholderArtist(currentArtist) && isSameOrCurrentArtist(cand.name, currentArtist)) {
        skipped.push({ name: cand.name, reason: 'self_band' });
        continue;
      }
      if (excludedSet[cand.normKey]) {
        skipped.push({ name: cand.name, reason: 'already_seen_in_album' });
        continue;
      }
      if (cand.creativeRoles.length === 0) {
        skipped.push({ name: cand.name, reason: 'excluded_technical_or_visual', roles: cand.allRoles });
        continue;
      }

      var deltaInfo = deltaMap[cand.normKey] || null;
      var isTrueNewPerson = Boolean(
        (deltaInfo && !deltaInfo.isSongwriting && deltaInfo.isNewPerson) ||
        (!hasAlbumDelta && ((deltaInfo && !deltaInfo.isSongwriting) || scopedSet[cand.normKey]))
      );
      var isRoleOnlyDelta = Boolean(
        !isTrueNewPerson &&
        ((deltaInfo && !deltaInfo.isSongwriting) || scopedSet[cand.normKey])
      );
      var isFeaturedInTitle = Boolean(featuredSet[cand.normKey]);
      var deltaBoost = isTrueNewPerson ? 45 : (isRoleOnlyDelta ? 10 : 0);
      var featuredBoost = isFeaturedInTitle ? 60 : 0;
      var score = cand.maxWeight + deltaBoost + featuredBoost;
      candidates.push({
        name: cand.name,
        normKey: cand.normKey,
        roleLabel: cand.creativeRoles.slice(0, 2).join(', '),
        creativeRoles: cand.creativeRoles,
        isFeatured: isTrueNewPerson || isFeaturedInTitle,
        isNewPerson: isTrueNewPerson,
        isRoleOnlyDelta: isRoleOnlyDelta,
        isFeaturedInTitle: isFeaturedInTitle,
        score: score
      });
    }

    candidates.sort(function (a, b) {
      return b.score - a.score;
    });

    return {
      candidates: candidates,
      skipped: skipped
    };
  }

  function escapeRegexLiteral(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function maskCurrentWorkMentions(text, norm) {
    var out = String(text || '');
    var n = norm || {};
    var phrases = [];
    var artist = trimStr(n.artist);
    var album = stripEditionSuffix(trimStr(n.album));
    if (artist && artist.length >= 3) phrases.push(artist);
    if (album && album.length >= 3) phrases.push(album);

    phrases.sort(function (a, b) { return b.length - a.length; });
    for (var i = 0; i < phrases.length; i += 1) {
      out = out.replace(new RegExp('\\b' + escapeRegexLiteral(phrases[i]) + '(?:\'?s)?\\b', 'gi'), ' ');
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  function splitExtractSentences(extractText) {
    var clean = trimStr(extractText).replace(/\s+/g, ' ');
    if (!clean) return [];
    var masked = clean
      .replace(/\b(?:Mr|Mrs|Ms|Dr|Prof|St|Mt|Jr|Sr|No|Vol|Op|Inc|Ltd|Co|U\.S|U\.K)\./gi, function (m) {
        return m.slice(0, -1) + '\u0001';
      })
      .replace(/\b([A-Za-z])\.(?=\s*[A-Za-z])/g, '$1\u0001');
    return masked
      .split(/(?<=[.!?]["'\u201D\u2019)]*)\s+(?=[A-Z\u0590-\u05FF0-9"'\u201C\u2018(])/)
      .map(function (s) { return s.replace(/\u0001/g, '.').trim(); })
      .filter(Boolean);
  }

  var CROSSOVER_AWARD_OR_HALL_RE = /\b(?:(?:latin\s+)?grammys?|hall\s+of\s+fame|walk\s+of\s+fame|awards?|nominations?|nominees?|inducted|induction|inductee|pulitzer\s+prize|mercury\s+prize|nobel\s+prize|golden\s+globes?|academy\s+awards?|emmy(?:\s+awards?)?|tony\s+awards?|brit\s+awards?|juno\s+awards?|kennedy\s+center(?:\s+honors)?|lifetime\s+achievement)\b|גראמי|היכל\s+התהילה|מועמדות\s+לפרס|פרסי?\s+(?:גראמי|אוסקר|אמי|אופיר|אקו"ם)/i;
  var CROSSOVER_STRIP_AWARD_PHRASE_RE = /\b(?:(?:was|were|also)?\s*inducted\s+into\s+)?(?:the\s+)?(?:[A-Za-z0-9&'.-]+\s+){0,5}(?:hall|walk)\s+of\s+fame\b|\b(?:(?:won|received|earned|nominated\s+for)\s+(?:a|an|the|\d+|multiple|several)?\s*)?(?:(?:latin\s+)?grammys?(?:\s+(?:awards?|nominations?|prizes?|winner|nominee))?|(?:academy|emmy|tony|golden\s+globe|brit|cma|acm|juno|mtv(?:\s+video\s+music)?|billboard\s+music|american\s+music|pulitzer|mercury|nobel|kennedy\s+center|lifetime\s+achievement)\s+(?:awards?|nominations?|prizes?|honors?))\b/gi;

  function splitCrossoverListItems(body) {
    var items = [];
    var cur = '';
    var inDoubleQuote = false;
    var parenDepth = 0;
    var s = String(body || '');
    for (var i = 0; i < s.length; i += 1) {
      var ch = s.charAt(i);
      if (ch === '"' || ch === '\u201C' || ch === '\u201D') {
        inDoubleQuote = !inDoubleQuote;
        cur += ch;
      } else if (ch === '(' && !inDoubleQuote) {
        parenDepth += 1;
        cur += ch;
      } else if (ch === ')' && !inDoubleQuote && parenDepth > 0) {
        parenDepth -= 1;
        cur += ch;
      } else if (ch === ',' && !inDoubleQuote && parenDepth === 0) {
        items.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur) {
      items.push(cur);
    }
    return items;
  }

  /**
   * Filters awards, nominations, honors, and halls/walks of fame out of crossover
   * "Also: ..." summaries so cards list only bands, solo projects, artists, or musical works.
   */
  function sanitizeCrossoverSummary(summaryText) {
    var raw = trimStr(summaryText);
    if (!raw) return '';
    var alsoMatch = raw.match(/^Also\s*:\s*(.+)$/i);
    var isCommaList = !alsoMatch && raw.indexOf(',') !== -1 && !/[.!?]$/.test(raw) && raw.length <= 165;
    if (!alsoMatch && !isCommaList) {
      return CROSSOVER_AWARD_OR_HALL_RE.test(raw) ? '' : raw;
    }
    var rawBody = alsoMatch ? alsoMatch[1] : raw;
    var rawItems = splitCrossoverListItems(rawBody);
    var kept = [];
    for (var i = 0; i < rawItems.length; i += 1) {
      var item = trimStr(rawItems[i]).replace(/^(?:and|&)\s+/i, '').trim();
      if (!item) continue;
      item = item.replace(/\s*\(([^()]*)\)\s*/g, function (full, inner) {
        return CROSSOVER_AWARD_OR_HALL_RE.test(inner) ? ' ' : full;
      }).replace(/\s+/g, ' ').trim();
      if (!item || CROSSOVER_AWARD_OR_HALL_RE.test(item)) {
        continue;
      }
      kept.push(item);
    }
    if (kept.length === 0) {
      return '';
    }
    return alsoMatch ? ('Also: ' + kept.join(', ')) : kept.join(', ');
  }

  function hasExternalMusicHighlight(sentence, norm) {
    var masked = maskCurrentWorkMentions(sentence, norm)
      .replace(CROSSOVER_STRIP_AWARD_PHRASE_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    var lower = masked.toLowerCase();
    if (!masked || masked.length < 24) {
      return false;
    }
    var hasExternalAction = /\b(?:credits\s+include|produced|co-produced|arranged|played\s+(?:on|with)|performed\s+(?:on|with)|worked\s+with|collaborated\s+with|toured\s+with|recorded\s+with|rose\s+to\s+prominence\s+(?:with|in|as)|fronted|best\s+known\s+(?:for|as)|known\s+for|such\s+(?:hits|albums|artists)\s+as|including|member\s+of|co-?founded|founded|formed|(?:founding\s+member|frontman|guitarist|bassist|drummer|keyboardist|pianist|saxophonist|vocalist|singer|songwriter|producer)\s+(?:of|for)|session\s+(?:musician|player|pianist|guitarist|drummer|saxophonist))\b/i.test(masked);
    if (!hasExternalAction) {
      return false;
    }
    // Strip known generic intro words and check whether concrete external proper nouns/titles/dates exist
    var afterVerb = masked.replace(/^(?:.*?)\b(?:credits\s+include|worked\s+with|(?:best\s+)?known\s+for(?:\s+(?:(?:her|his|their)\s+work\s+with|(?:playing|performing|recording|touring|collaborating|singing|writing)\s+(?:with|on|for)))?|best\s+known\s+as(?:\s+(?:the|a|an))?(?:\s+(?:founding\s+member|frontman|lead\s+(?:guitarist|singer|vocalist)|guitarist|bassist|drummer|keyboardist|pianist|saxophonist|vocalist|singer|songwriter|producer))?\s+(?:of|for)|collaborated\s+with|(?:played|performed|toured|recorded)\s+(?:on|with)|rose\s+to\s+prominence\s+(?:with|in|as)|fronted|produced|co-produced|arranged|member\s+of|co-?founded|founded|formed|(?:founding\s+member|frontman|lead\s+(?:guitarist|singer|vocalist)|guitarist|bassist|drummer|keyboardist|pianist|saxophonist|vocalist|singer|songwriter|producer)\s+(?:of|for))\b/i, '').trim();
    if (lower.indexOf('best known for') !== -1 && afterVerb.replace(/[^a-z0-9\u0590-\u05FF]+/gi, '').length < 6) {
      return false;
    }
    if (!afterVerb) {
      return false;
    }
    var hasExternalTitleOrProper = /(?:[A-Z][a-zA-Z0-9&'.-]{2,}|[\u0590-\u05FF]+|["\u201C][^"\u201D]{2,}["\u201D]|\(\d{4}\))/.test(afterVerb);
    var leftoverArtistOnly = trimStr(afterVerb.replace(/^(?:her|his|their)\s+work\s+with\b/i, '').replace(/[.!?,;:\s]+/g, ''));
    if (/best known for/i.test(masked) && !leftoverArtistOnly) {
      return false;
    }
    return hasExternalTitleOrProper;
  }

  function buildArtistNameRegexPattern(artistName) {
    var core = trimStr(artistName)
      .replace(/\s+(?:\(|\[)?(?:feat\.?|ft\.?|featuring)\s+.*$/i, '')
      .replace(/^the\s+/i, '')
      .trim();
    if (core.length < 2) {
      return '';
    }
    var parts = core.split(/(\s*&\s*|['\u2019]|[-\u2013\u2014]|\s+)/);
    var out = '';
    for (var i = 0; i < parts.length; i += 1) {
      var part = parts[i];
      if (!part) continue;
      if (/^\s*&\s*$/.test(part)) {
        out += '\\s*(?:&|and)\\s*';
      } else if (/^['\u2019]$/.test(part)) {
        out += "['\\u2019]";
      } else if (/^[-\u2013\u2014]$/.test(part)) {
        out += '[-\\u2013\\u2014]';
      } else if (/^\s+$/.test(part)) {
        out += '\\s+';
      } else {
        out += escapeRegexLiteral(part);
      }
    }
    return '(?:the\\s+)?' + out + '(?=$|[^A-Za-z0-9\\u0590-\\u05FF])';
  }

  var NON_MEMBER_PREFIX_RE = /\b(?:session|touring|guest|additional|live|auxiliary|backup|hired|contract|studio)\s*$/i;
  var OTHER_PERSON_INTRO_RE = /\b(?:with|alongside|featuring|for|by)\s+(?:(?:former|ex-|original|founding)\s+)?[A-Z][A-Za-z'.-]+(?:\s+[A-Z][A-Za-z'.-]+){0,2},?\s*(?:(?:the|an?|former|original|founding|who)\s+)*$/;

  /**
   * Returns true if a Wikipedia bio identifies the person as a current, founding,
   * or former band member of `artistName`. Side projects of band members and
   * former members are excluded from Collaborator Crossovers.
   */
  function isBandMemberBioForArtist(extractText, artistName) {
    if (!trimStr(extractText) || !trimStr(artistName) || isPlaceholderArtist(artistName)) {
      return false;
    }
    var artistPat = buildArtistNameRegexPattern(artistName);
    if (!artistPat) {
      return false;
    }

    var artistPresenceRe = new RegExp('(?:^|[^A-Za-z0-9\\u0590-\\u05FF])' + artistPat, 'i');
    var bandDescPat = '(?:(?:the|an?)\\s+)?(?:[A-Za-z0-9\'-]+\\s+){0,5}(?:band|group|duo|trio|quartet|quintet|supergroup|collective|outfit|act|ensemble)\\s+';
    var bandTargetPat = '(?:' + bandDescPat + ')?' + artistPat;
    var explicitBandTargetPat = bandDescPat + artistPat;

    var roleModPat = '(?:(?:founding|original|former|longtime|lead|co-?lead|rhythm|bass|backing|principal|main|primary|only\\s+remaining)\\s+)*';
    var roleNounPat = '(?:members?(?:\\s+left)?|bandmates?|front(?:man|woman|person)|leaders?|co-?founders?|founders?|singer-songwriters?|singers?|vocalists?|guitarists?|bassists?|drummers?|keyboardists?|keyboard\\s+players?|pianists?|percussionists?|multi-instrumentalists?|instrumentalists?|saxophonists?|violinists?|cellists?|flautists?|flutists?|trumpeters?|synth(?:esizer)?\\s+players?|turntablists?|rappers?|co-?songwriters?)';

    var roleOfBandRe = new RegExp('\\b' + roleModPat + roleNounPat + '\\s+(?:of|for|in)\\s+' + bandTargetPat, 'gi');
    var writerOfExplicitBandRe = new RegExp('\\b(?:(?:primary|main|principal|co-?)\\s+)?(?:lyricist|songwriter)\\s+(?:of|for|in)\\s+' + explicitBandTargetPat, 'gi');
    var verbBandRe = new RegExp('(?:^|[^A-Za-z0-9])(co-?founded|founded|co-?formed|formed|fronted|fronting|re-?joined|joined|left|leaving|departed|departing|quit)\\s+' + bandTargetPat, 'gi');
    var subjectPossessiveRe = new RegExp('(?:is|was|as|being|became)\\s+(?:(?:the|an?|a\\s+former|the\\s+former|the\\s+original|a\\s+founding)\\s+)?(?:former\\s+|ex-|original\\s+|founding\\s+)?' + artistPat + "(?:'s|\\u2019s)?\\s+(?:(?:lead|rhythm|bass|co-?lead|original|founding|former|longtime|principal|main|primary)\\s+)?(?:member|bandmate|front(?:man|woman|person)|co-?founder|founder|singer|vocalist|guitarist|bassist|drummer|keyboardist|pianist|percussionist|multi-instrumentalist)(?=$|[^A-Za-z0-9])", 'i');
    var playedForWhomRe = new RegExp('\\bwith\\s+' + bandTargetPat + ',\\s+for\\s+whom\\s+(?:he|she|they)\\s+played\\b', 'i');
    var playedInBandRe = new RegExp('\\b(?:played|plays)\\s+(?:(?:lead|rhythm|bass|backing|acoustic|electric)\\s+)?(?:guitar|bass(?:\\s+guitar)?|drums|keyboards?|piano|vocals|percussion|synthesizers?)\\s+in\\s+' + bandTargetPat, 'i');
    var heRoleRe = new RegExp('(?:חבר|חברה|סולן|סולנית|זמר|זמרת|גיטריסט|גיטריסטית|בסיסט|בסיסטית|מתופף|מתופפת|קלידן|קלידנית|מייסד|מייסדת|ממייסדי|מנהיג|מנהיגת)\\s+(?:(?:לשעבר\\s+)?(?:של\\s+|ב)?(?:להקת\\s+|הלהקה\\s+|הרכב\\s+)?)?' + artistPat);
    var heVerbRe = new RegExp('(?:הקים|הקימה|ייסד|ייסדה|הצטרף|הצטרפה|פרש|פרשה|עזב|עזבה)\\s+(?:את\\s+|ל|מ)?(?:להקת\\s+|הלהקה\\s+|הרכב\\s+)?' + artistPat);

    var sentences = splitExtractSentences(extractText);
    for (var i = 0; i < sentences.length; i += 1) {
      var sentence = sentences[i];
      if (!artistPresenceRe.test(sentence)) {
        continue;
      }

      var m;
      roleOfBandRe.lastIndex = 0;
      while ((m = roleOfBandRe.exec(sentence)) !== null) {
        var beforeRole = sentence.slice(0, m.index);
        if (!NON_MEMBER_PREFIX_RE.test(beforeRole) && !OTHER_PERSON_INTRO_RE.test(beforeRole)) {
          return true;
        }
      }

      writerOfExplicitBandRe.lastIndex = 0;
      while ((m = writerOfExplicitBandRe.exec(sentence)) !== null) {
        var beforeWriter = sentence.slice(0, m.index);
        if (!NON_MEMBER_PREFIX_RE.test(beforeWriter) && !OTHER_PERSON_INTRO_RE.test(beforeWriter)) {
          return true;
        }
      }

      verbBandRe.lastIndex = 0;
      while ((m = verbBandRe.exec(sentence)) !== null) {
        var beforeVerb = sentence.slice(0, m.index);
        if (OTHER_PERSON_INTRO_RE.test(beforeVerb)) {
          continue;
        }
        var verb = String(m[1] || '').toLowerCase();
        if (/^re-?joined$|^joined$/.test(verb)) {
          var afterVerb = sentence.slice(m.index + m[0].length);
          if (/^\s+(?:on\s+(?:stage|tour)|in\s+the\s+studio|as\s+(?:a\s+)?(?:touring|session|guest|producer))/i.test(afterVerb)) {
            continue;
          }
        }
        return true;
      }

      if (subjectPossessiveRe.test(sentence) || playedForWhomRe.test(sentence) || playedInBandRe.test(sentence)) {
        return true;
      }

      if (containsHebrewScript(sentence) && (heRoleRe.test(sentence) || heVerbRe.test(sentence))) {
        return true;
      }
    }

    return false;
  }

  /**
   * Validates a Wikipedia bio for Collaborator Crossovers, rejecting non-music homonyms
   * and self-referential bios that only repeat the currently playing artist/album.
   */
  function inspectCollaboratorWikiSummary(wikiSummary, personName, roleLabel, norm) {
    if (!wikiSummary || !trimStr(wikiSummary.extract)) {
      return { kept: false, reason: 'not_found' };
    }
    if (!isMusicRelatedWikipediaSummary(wikiSummary, personName)) {
      return { kept: false, reason: 'non_music_homonym', wikiTitle: wikiSummary.title || '' };
    }

    var sentences = splitExtractSentences(wikiSummary.extract);
    var usefulSentences = [];
    for (var i = 0; i < sentences.length; i += 1) {
      if (hasExternalMusicHighlight(sentences[i], norm)) {
        usefulSentences.push(sentences[i]);
      }
    }

    if (usefulSentences.length === 0) {
      return {
        kept: false,
        reason: 'self_referential_or_sparse',
        wikiTitle: wikiSummary.title || ''
      };
    }

    if (norm && norm.artist && isBandMemberBioForArtist(wikiSummary.extract, norm.artist)) {
      return {
        kept: false,
        reason: 'band_member',
        wikiTitle: wikiSummary.title || ''
      };
    }

    var cleanSentences = usefulSentences.filter(function (s) {
      return !CROSSOVER_AWARD_OR_HALL_RE.test(s);
    });
    var bestSentence = cleanSentences.length > 0 ? cleanSentences[0] : usefulSentences[0];
    var summaryLine = bestSentence;
    if (summaryLine.length > 155) {
      var semiCut = summaryLine.indexOf(';', 85);
      if (semiCut !== -1 && semiCut <= 155) {
        summaryLine = trimStr(summaryLine.slice(0, semiCut)) + '.';
      } else {
        var spaceCut = summaryLine.lastIndexOf(' ', 150);
        summaryLine = trimStr(summaryLine.slice(0, spaceCut > 60 ? spaceCut : 150)) + '...';
      }
    }

    var whisperText = trimStr(bestSentence);
    var lowerWhisper = whisperText.toLowerCase();
    var lowerPerson = trimStr(personName).toLowerCase();
    var nameParts = lowerPerson.split(/\s+/).filter(Boolean);
    var surname = nameParts.length > 1 ? nameParts[nameParts.length - 1] : '';
    var mentionsPerson = (lowerPerson && lowerWhisper.indexOf(lowerPerson) !== -1) ||
      (surname && surname.length >= 4 && lowerWhisper.indexOf(surname) !== -1);
    if (!mentionsPerson && personName) {
      var roleTag = roleLabel ? (personName + ' (' + roleLabel + ')') : personName;
      if (/^(?:His|Her|Their)\s+/i.test(whisperText)) {
        whisperText = roleTag + ' \u2014 ' + whisperText.replace(/^(?:His|Her|Their)\s+/i, '');
      } else if (/^(?:He|She|They)\b/i.test(whisperText)) {
        whisperText = whisperText.replace(/^(?:He|She|They)\b/i, roleTag);
      } else {
        whisperText = roleTag + ' \u2014 ' + whisperText;
      }
    }
    if (whisperText.length > 175) {
      var wCut = whisperText.lastIndexOf(';', 170);
      if (wCut < 60) {
        wCut = whisperText.lastIndexOf(',', 170);
      }
      if (wCut >= 60) {
        whisperText = trimStr(whisperText.slice(0, wCut)) + '.';
      }
    }

    return {
      kept: true,
      name: personName,
      role: roleLabel,
      summary: summaryLine,
      whisperText: whisperText,
      wikiTitle: wikiSummary.title || personName,
      extract: wikiSummary.extract,
      thumbUrl: trimStr(wikiSummary.thumbUrl || ''),
      wikiUrl: trimStr(wikiSummary.wikiUrl || ''),
      source: 'wikipedia',
      sourceLabel: 'Wikipedia'
    };
  }

  var COLLABORATOR_FAME_TTL_DAYS = 30;

  /**
   * Applies Gemini crossover refinement + deterministic award/whisper guards to a single
   * collaborator candidate, returning `{ kept: true, item }` or `{ kept: false, reason }`.
   */
  function refineCollaboratorItem(base, hit, isHeb, norm) {
    var sumTxt = hit && trimStr(hit.summary);
    var whispTxt = hit && trimStr(hit.whisperText);
    if (hit && sumTxt === '' && whispTxt === '') {
      return { kept: false, reason: 'gemini_self_referential_filter' };
    }
    var cleanGemSummary = sumTxt ? sanitizeCrossoverSummary(sumTxt) : '';
    if (sumTxt && !cleanGemSummary) {
      return { kept: false, reason: 'gemini_award_or_hall_of_fame_only' };
    }
    var useSummary = (cleanGemSummary && cleanGemSummary.length >= 8 && cleanGemSummary.length <= 165)
      ? cleanGemSummary
      : sanitizeCrossoverSummary(base.summary);
    if (!useSummary) {
      return { kept: false, reason: 'award_or_hall_of_fame_only' };
    }
    var cleanGemWhisper = (whispTxt && !CROSSOVER_AWARD_OR_HALL_RE.test(whispTxt))
      ? whispTxt
      : '';
    var whisperCheck = cleanGemWhisper
      ? inspectShowcaseWhisperCandidate({
          text: cleanGemWhisper,
          scope: 'track',
          confidence: 'high',
          sourceHint: 'Wikipedia'
        }, {
          isHebrewTrack: isHeb,
          trackTitle: norm.title,
          artistName: norm.artist,
          albumName: norm.album,
          defaultScope: 'track',
          hasReferenceContext: true
        })
      : null;
    var cleanBaseWhisper = (base.whisperText && !CROSSOVER_AWARD_OR_HALL_RE.test(base.whisperText))
      ? base.whisperText
      : '';
    var useWhisper = (whisperCheck && whisperCheck.kept && whisperCheck.text.length <= 175)
      ? whisperCheck.text
      : cleanBaseWhisper;
    if (!useWhisper && /^Also:\s*/i.test(useSummary)) {
      var alsoItemsText = trimStr(useSummary.replace(/^Also:\s*/i, ''));
      if (alsoItemsText) {
        var synth = base.name + (base.role ? (' (' + base.role + ')') : '') + ' is also known for ' + alsoItemsText + '.';
        if (synth.length <= 175) {
          useWhisper = synth;
        }
      }
    }
    return {
      kept: true,
      item: {
        name: base.name,
        role: base.role,
        summary: useSummary,
        whisperText: useWhisper,
        wikiTitle: base.wikiTitle,
        thumbUrl: base.thumbUrl || '',
        source: 'wikipedia',
        sourceLabel: 'Wikipedia'
      }
    };
  }

  /**
   * Resolves 14-day Wikipedia pageviews and page existence for up to 50 collaborator titles
   * in a single batched MediaWiki API call per language, caching each person for 30 days.
   */

  function inspectShowcaseWhisperCandidate(entry, context) {
    return inspectMusicStoryCandidate(entry, Object.assign({}, context || {}, { mode: 'whisper' }));
  }

  /**
   * Dedicated Gemini Showcase Whispers fetcher (Album-level batch cached per album +
   * track-specific whispers), sharing reference resolution and quality checks with fetchAnecdotes.
   */

  // =========================================================================
  // 2. ENGINE METHODS ATTACHED TO MetadataEngine.prototype
  // =========================================================================

  function attach(MetadataEngine) {
    if (!MetadataEngine || !MetadataEngine.prototype) return;

  MetadataEngine.prototype._resolveAlbumWikitextForTrack = function (norm, signal, isHebrewTrack, opts) {
    var self = this;
    var o = opts || {};
    if (!norm || !norm.album || isPlaceholderAlbum(norm.album) || (signal && signal.aborted)) {
      return Promise.resolve(null);
    }
    var langKey = isHebrewTrack ? 'he' : 'en';
    var cacheKey = langKey + '::' + normalizeKeyPart(norm.artist) + '::' + normalizeKeyPart(norm.album);
    var memCache = self._albumWikiPageCache || (self._albumWikiPageCache = Object.create(null));
    if (Object.prototype.hasOwnProperty.call(memCache, cacheKey)) {
      var cachedEntry = memCache[cacheKey];
      return Promise.resolve(cachedEntry && cachedEntry.page ? cachedEntry.page : null);
    }
    if (o.cacheOnly) {
      return Promise.resolve(null);
    }
    var candidates = buildMediaWikiCandidates(norm.album, 'album', norm.artist, isHebrewTrack);
    if (!candidates || candidates.length === 0) {
      return Promise.resolve(null);
    }
    return self._fetchWikipediaWikitext(candidates, signal).then(function (page) {
      if (!(signal && signal.aborted)) {
        memCache[cacheKey] = page && page.wikitext ? { page: page } : { notFound: true };
      }
      return page && page.wikitext ? page : null;
    }).catch(function () {
      return null;
    });
  };

  MetadataEngine.prototype._resolveTrackStoryReference = function (norm, opts) {
    var self = this;
    var o = opts || {};
    var signal = o.signal || null;
    var isHebrewTrack = Boolean(o.isHebrewTrack);
    var skipWikiLookup = Boolean(o.skipWikiLookup);

    var trackWikiPromise;
    if (o.preResolvedTrackWiki) {
      trackWikiPromise = Promise.resolve({
        wiki: o.preResolvedTrackWiki,
        debug: { rawTitle: o.preResolvedTrackWiki.title || '', accepted: true }
      });
    } else {
      var trackWikiCandidates = buildMediaWikiCandidates(norm.title, 'song', norm.artist, isHebrewTrack);
      var rejectedTrackSummaries = [];
      trackWikiPromise = (skipWikiLookup || trackWikiCandidates.length === 0)
        ? Promise.resolve({ wiki: null, debug: null })
        : self._fetchWikipediaSummary(trackWikiCandidates, signal, 'en', function (candidateWiki) {
            var ok = isValidTrackWikipediaSummary(candidateWiki, norm.title, norm.artist, norm.album);
            if (!ok && candidateWiki && candidateWiki.title) {
              rejectedTrackSummaries.push(candidateWiki);
            }
            return ok;
          }).then(function (wikiRes) {
            if (wikiRes) {
              return { wiki: wikiRes, debug: { rawTitle: wikiRes.title, accepted: true } };
            }
            var firstRejected = rejectedTrackSummaries[0] || null;
            var initialDebug = firstRejected ? { rawTitle: firstRejected.title, accepted: false } : null;
            var excludeTitles = rejectedTrackSummaries.map(function (r) { return r.title; });
            return self._searchTrackWikipediaSummary(
              norm.title,
              norm.artist,
              norm.album,
              signal,
              excludeTitles
            ).then(function (foundTrack) {
              if (foundTrack) {
                return { wiki: foundTrack, debug: { rawTitle: foundTrack.title, accepted: true } };
              }
              return { wiki: null, debug: initialDebug };
            });
          });
    }

    var creditsRefPromise = Promise.resolve(null);
    if (o.credits && typeof o.credits === 'object') {
      creditsRefPromise = Promise.resolve(o.credits);
    } else if (o.creditsPromise && typeof o.creditsPromise.then === 'function') {
      var creditsTimeoutMs = typeof o.creditsTimeoutMs === 'number' ? o.creditsTimeoutMs : 1500;
      creditsRefPromise = new Promise(function (resolve) {
        var settled = false;
        var timer = setTimeout(function () {
          if (!settled) {
            settled = true;
            resolve(null);
          }
        }, creditsTimeoutMs);
        if (timer && typeof timer.unref === 'function') {
          timer.unref();
        }
        Promise.resolve(o.creditsPromise).then(function (cr) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(cr || null);
          }
        }).catch(function () {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(null);
          }
        });
      });
    }

    return Promise.all([trackWikiPromise, creditsRefPromise]).then(function (res) {
      var wikiInfo = res[0] || { wiki: null, debug: null };
      var resolvedCredits = res[1] || null;
      var canUseAlbumWikitext = Boolean(!skipWikiLookup && norm.album && !isPlaceholderAlbum(norm.album));
      var albumWikiPagePromise = canUseAlbumWikitext
        ? self._resolveAlbumWikitextForTrack(norm, signal, isHebrewTrack, { cacheOnly: Boolean(wikiInfo.wiki) })
        : Promise.resolve(null);
      return albumWikiPagePromise.then(function (albumPage) {
        var albumWikitextCtx = (albumPage && albumPage.wikitext)
          ? extractTrackContextFromAlbumWikitext(albumPage.wikitext, norm.title, {
              albumName: norm.album,
              artistName: norm.artist,
              pageTitle: albumPage.title
            })
          : null;
        if (!albumWikitextCtx || !albumWikitextCtx.validAlbumPage) {
          albumWikitextCtx = null;
        }
        return {
          trackWiki: wikiInfo.wiki,
          trackWikiDebug: wikiInfo.debug,
          resolvedCredits: resolvedCredits,
          creditTrackRef: summarizeCreditsContext(resolvedCredits),
          albumWikitextCtx: albumWikitextCtx
        };
      });
    });
  };

  /**
   * Shared album + artist reference context resolver used by both Album Stories batch
   * and Showcase Album Whispers batch.
   */
  MetadataEngine.prototype._resolveAlbumStoryReference = function (norm, opts) {
    var self = this;
    var o = opts || {};
    var signal = o.signal || null;
    var isHebrewTrack = Boolean(o.isHebrewTrack);

    var albumWikiCandidates = norm.album
      ? buildMediaWikiCandidates(norm.album, 'album', norm.artist, isHebrewTrack)
      : [];
    var albumWikiPromise = albumWikiCandidates.length > 0
      ? self._fetchWikipediaSummary(albumWikiCandidates, signal).then(function (s) {
          var accepted = Boolean(s && isValidAlbumWikipediaSummary(s, norm.artist, norm.album));
          if (accepted) {
            return { wiki: s, debug: { rawTitle: s.title, accepted: true } };
          }
          var initialDebug = s ? { rawTitle: s.title, accepted: false } : null;
          return self._searchAlbumWikipediaSummary(norm.artist, norm.album, signal, s ? [s.title] : []).then(function (found) {
            if (found) {
              return { wiki: found, debug: { rawTitle: found.title, accepted: true } };
            }
            return { wiki: null, debug: initialDebug };
          });
        })
      : Promise.resolve({ wiki: null, debug: null });

    var artistWikiCandidates = norm.artist
      ? buildArtistWikiCandidates(norm.artist, isHebrewTrack)
      : [];
    var artistWikiPromise = artistWikiCandidates.length > 0
      ? self._fetchWikipediaSummary(artistWikiCandidates, signal, 'en', isValidArtistWikipediaSummary).then(function (s) {
          if (s) {
            return { wiki: s, debug: { rawTitle: s.title, accepted: true } };
          }
          return self._searchArtistWikipediaSummary(norm.artist, signal).then(function (found) {
            if (found) {
              return { wiki: found, debug: { rawTitle: found.title, accepted: true } };
            }
            return { wiki: null, debug: null };
          });
        })
      : Promise.resolve({ wiki: null, debug: null });

    return Promise.all([albumWikiPromise, artistWikiPromise]).then(function (wikis) {
      var albInfo = wikis[0] || { wiki: null, debug: null };
      var artInfo = wikis[1] || { wiki: null, debug: null };
      var refParts = [];
      if (albInfo.wiki && albInfo.wiki.extract) {
        refParts.push('Parent Album Context (' + (albInfo.wiki.title || norm.album) + '):\n' + albInfo.wiki.extract);
      }
      if (o.album && o.album.description) refParts.push(o.album.description);
      if (o.album && o.album.criticReview) refParts.push(o.album.criticReview);
      if (artInfo.wiki && artInfo.wiki.extract) refParts.push(artInfo.wiki.extract);
      if (o.artist && o.artist.bio) refParts.push(o.artist.bio);
      return {
        albumWiki: albInfo.wiki,
        artistWiki: artInfo.wiki,
        albumWikiDebug: albInfo.debug,
        artistWikiDebug: artInfo.debug,
        albumRefText: refParts.filter(Boolean).join('\n\n').slice(0, 2400)
      };
    });
  };

  /**
   * 5. Fetch Track Anecdotes (Stories):
   * Mirrors Showcase Whispers' two-tier architecture:
   * - Cached per-album stories batch (anecdotesAlbum) generated once per album
   * - Track-specific stories (anecdotesAi) grounded in trackWiki + verified track credits
   * - Merged track-first with unseen album/artist stories, shared quality gate, and fallback.
   */
  MetadataEngine.prototype.fetchAnecdotes = function (track, wikipediaContext, options) {
    var self = this;
    var norm = normalizeTrack(track);
    var opts = options || {};
    var signal = opts.signal || null;

    return self._getMockSection(norm, 'anecdotes').then(function (mockRes) {
      if (mockRes.handled) {
        return mockRes.value;
      }

      if (isNonTrackInput(norm)) {
        self._logDecision('metadata.anecdotes', 'skipped_non_track_input', {
          title: norm.title,
          service: norm.service,
          streamUrl: norm.streamUrl
        });
        return null;
      }

      var settings = self._safeGetSettings();
      var apis = extractApiSettings(settings);
      var ttls = extractCacheTtlDays(settings);
      var albumSession = opts.albumSession && typeof opts.albumSession === 'object' ? opts.albumSession : null;
      var seenStoryTopics = albumSession && Array.isArray(albumSession.seenStoryTopics)
        ? albumSession.seenStoryTopics
        : [];
      var isActiveAlbumFollowup = Boolean(albumSession && albumSession.active && seenStoryTopics.length > 0);
      var albumSessionHelper = getAlbumSessionHelper();

      var extCtx = parseExternalWikipediaContext(wikipediaContext);
      var externalContextText = extCtx.externalContextText;
      var hasPreFetchedTrackSummary = extCtx.hasPreFetchedTrackSummary;

      var debugTrace = {
        track: {
          title: norm.title,
          artist: norm.artist,
          album: norm.album,
          year: norm.raw && norm.raw.year ? String(norm.raw.year) : ''
        },
        albumSession: {
          active: Boolean(albumSession && albumSession.active),
          trackIndexInSession: albumSession ? (albumSession.trackIndexInSession || 0) : 0,
          seenTopicsCount: seenStoryTopics.length,
          filteredBySeenSession: []
        },
        placeholder: null,
        wikipedia: {
          track: null,
          album: null,
          artist: null,
          albumWikitext: null,
          externalContextLength: externalContextText.length
        },
        gemini: null,
        itemDecisions: [],
        keptCount: 0,
        outcome: ''
      };

      function makeDebugPayload(outcomeMsg) {
        debugTrace.outcome = outcomeMsg;
        self._logDecision('metadata.anecdotes', outcomeMsg, debugTrace);
        return null;
      }

      var isVariousArtist = /^(?:various|various\s+artists|va)$/i.test(trimStr(norm.artist));
      var missingArtist = isPlaceholderArtist(norm.artist) && !(isVariousArtist && norm.album);
      var placeholderTitle = isPlaceholderTitle(norm.title);
      debugTrace.placeholder = {
        isVariousArtist: isVariousArtist,
        isPlaceholderArtist: isPlaceholderArtist(norm.artist),
        isPlaceholderTitle: placeholderTitle,
        blocked: Boolean(missingArtist || placeholderTitle)
      };

      if (missingArtist || placeholderTitle) {
        return makeDebugPayload('Blocked before API calls: placeholder/missing artist or title');
      }

      var isHebrewTrack = containsHebrewScript(norm.title) || containsHebrewScript(norm.artist);
      var langVariant = isHebrewTrack ? 'he' : 'en';
      var storyModel = typeof resolveGeminiModelForTier === 'function'
        ? resolveGeminiModelForTier(apis.geminiModel, 'rich')
        : apis.geminiModel;
      var aiTrackCacheKey = apis.geminiApiKey
        ? buildVersionedCacheKey('anecdotesAi', storyModel, norm.artist, norm.album, norm.title)
        : '';
      var aiAlbumCacheKey = (apis.geminiApiKey && norm.album && !isVariousArtist && !hasPreFetchedTrackSummary)
        ? buildVersionedCacheKey('anecdotesAlbum', storyModel + ':' + langVariant, norm.artist, norm.album, '')
        : '';
      var wikiCacheKey = buildVersionedCacheKey('anecdotesWiki', '', norm.artist, norm.album, norm.title);
      var topicFilterOpts = { artist: norm.artist, album: norm.album };
      var shouldBypassCanonicalCacheWrite = seenStoryTopics.length > 0;
      var preAlbumBatch = Array.isArray(opts.preservedAlbumStories) && opts.preservedAlbumStories.length > 0
        ? opts.preservedAlbumStories
        : null;

      var languageRules = isHebrewTrack
        ? [
            'Language & Script Rule (STRICT):',
            '- The track or artist name is in Hebrew. Write BOTH "title" (the headline) and "body" in natural, fluent Hebrew (\u05E2\u05D1\u05E8\u05D9\u05EA) ONLY.',
            '- NEVER mix English or Latin letters/words into "title" or "body". Transliterate all band names, albums, instruments, genres, and studio terms into Hebrew script (e.g., write \u05E8\u05D5\u05E7, \u05D2\u05D9\u05D8\u05E8\u05D4, \u05D0\u05D5\u05DC\u05E4\u05DF, not English words).',
            '- Keep JSON property names, "scope", and the "category" enum value in English.'
          ]
        : [
            'Language & Script Rule (STRICT):',
            '- Write BOTH "title" (the headline) and "body" in English ONLY.',
            '- NEVER mix Hebrew or other non-Latin scripts into English sentences; transliterate any foreign song, album, or artist names into Latin letters.'
          ];

      function parseStoryBatch(rawText, defaultScope, maxKeep, seenList, hasRefContext, existingTexts, recordTrace) {
        var parsed = parseJsonSafely(rawText);
        var rawItems = Array.isArray(parsed)
          ? parsed
          : (parsed && typeof parsed === 'object'
            ? toArray(parsed.anecdotes || parsed.items || parsed.stories)
            : []);
        var kept = [];
        var preSeenValid = [];
        var runningTexts = Array.isArray(existingTexts) ? existingTexts.slice() : [];
        var filteredSeen = [];

        for (var i = 0; i < rawItems.length; i += 1) {
          var inspected = inspectMusicStoryCandidate(rawItems[i], {
            mode: 'story',
            isHebrewTrack: isHebrewTrack,
            artistName: norm.artist,
            albumName: norm.album,
            defaultScope: defaultScope,
            hasReferenceContext: hasRefContext,
            existingTexts: runningTexts,
            seenItems: seenList
          });

          if (inspected.preSeenValid && preSeenValid.length < maxKeep) {
            preSeenValid.push({
              title: inspected.title || ((isHebrewTrack ? '\u05E1\u05D9\u05E4\u05D5\u05E8 ' : 'Story ') + (preSeenValid.length + 1)),
              category: inspected.category,
              body: inspected.body,
              scope: inspected.scope
            });
          }
          if (inspected.matchedSeenTitle) {
            filteredSeen.push({
              title: inspected.title,
              matchedSeenTitle: inspected.matchedSeenTitle
            });
          }

          var rejectReason = inspected.kept ? '' : inspected.rejectReason;
          if (!rejectReason && kept.length >= maxKeep) {
            rejectReason = 'Skipped: already kept ' + maxKeep + ' items';
          }

          if (recordTrace) {
            debugTrace.itemDecisions.push({
              index: i,
              title: inspected.title,
              category: inspected.category,
              scope: inspected.scope,
              confidence: inspected.confidence,
              sourceHint: inspected.sourceHint,
              bodyPreview: inspected.body.slice(0, 140),
              kept: !rejectReason,
              rejectReason: rejectReason || 'kept'
            });
          }

          if (!rejectReason) {
            var finalTitle = inspected.title || ((isHebrewTrack ? '\u05E1\u05D9\u05E4\u05D5\u05E8 ' : 'Story ') + (kept.length + 1));
            kept.push({
              title: finalTitle,
              category: inspected.category,
              body: inspected.body,
              scope: inspected.scope
            });
            runningTexts.push(finalTitle);
          }
        }

        return {
          parsed: parsed,
          rawItems: rawItems,
          kept: kept,
          preSeenValid: preSeenValid,
          filteredSeen: filteredSeen
        };
      }

      function resolveAlbumStoriesBatch() {
        if (preAlbumBatch) {
          return Promise.resolve({ items: preAlbumBatch, wikiInfo: null, fromCache: true, source: 'session_preserved' });
        }
        if (!aiAlbumCacheKey) {
          return Promise.resolve({ items: [], wikiInfo: null, fromCache: false, source: 'none' });
        }
        return self._cacheGet(aiAlbumCacheKey).then(function (cachedAlbum) {
          if (cachedAlbum && Array.isArray(cachedAlbum.items)) {
            return { items: cachedAlbum.items, wikiInfo: null, fromCache: true, source: 'cache' };
          }
          return self._resolveAlbumStoryReference(norm, {
            signal: signal,
            isHebrewTrack: isHebrewTrack,
            album: opts.album || null,
            artist: opts.artist || null
          }).then(function (albRef) {
            debugTrace.wikipedia.album = albRef.albumWikiDebug;
            debugTrace.wikipedia.artist = albRef.artistWikiDebug;

            var promptLines = [
              'You are a witty, deeply knowledgeable music storyteller and liner-notes editor writing for a living-room TV music lounge.',
              'Share 3 to 5 genuine, engaging music anecdotes about the album "' + norm.album + '" performed by "' + norm.artist + '".',
              '',
              'Music Context:',
              '- Performing Musical Artist: ' + norm.artist,
              '- Album: ' + norm.album,
              norm.year ? ('- Release Year: ' + norm.year) : '',
              ''
            ].concat(languageRules).concat([
              '',
              'Accuracy & Grounding Rules:',
              '- Share real, established facts or widely documented stories about this album\'s recording, studio craft, creative turning points, or the artist\'s era.',
              '- NEVER invent fake studio accidents, quotes, bets, or personnel.',
              '- Skip dry encyclopedia boilerplate like bare release dates, chart position lists, or generic tracklist summaries.',
              '- Write in a vivid, conversational, punchy tone.',
              '- Anchor EVERY anecdote strictly in music and "' + norm.artist + '"; NEVER write about books, novels, films, TV shows, or works by other artists.',
              '- Return ONLY a valid JSON array (0 to 5 objects) where each object has keys: "title" (hooky headline), "category" (one of "Funny & Quirky", "Happy Accident", "Behind the Scenes", "Studio Craft", "Songwriting", "History"), "body" (2-3 crisp sentences), "scope" ("album" or "artist"), "confidence" ("high", "medium", or "low"), and "sourceHint" (brief source).'
            ]).filter(Boolean);

            if (albRef.albumRefText) {
              promptLines.push('');
              promptLines.push('Verified Album & Artist Reference Context:');
              promptLines.push(albRef.albumRefText);
            }

            return self._callGemini(promptLines.join('\n'), {
              responseMimeType: 'application/json',
              temperature: 0.35,
              tier: 'rich',
              signal: signal
            }).then(function (gemRes) {
              if (!gemRes || !gemRes.ok) {
                return { items: [], wikiInfo: albRef, gemRes: gemRes, fromCache: false, source: 'error' };
              }
              var inspected = parseStoryBatch(gemRes.text, 'album', 5, [], Boolean(albRef.albumRefText), [], false);
              var toStore = {
                items: inspected.kept,
                modelLabel: gemRes.model || storyModel,
                savedAt: Date.now()
              };
              var albumStoriesTtl = typeof resolveRichGeminiCacheTtlDays === 'function'
                ? resolveRichGeminiCacheTtlDays(gemRes.model || storyModel, ttls.anecdotesTtlDays)
                : ttls.anecdotesTtlDays;
              return self._cacheSet(aiAlbumCacheKey, toStore, albumStoriesTtl).then(function () {
                return {
                  items: inspected.kept,
                  wikiInfo: albRef,
                  gemRes: gemRes,
                  parsed: inspected.parsed,
                  rawItems: inspected.rawItems,
                  fromCache: false,
                  source: 'gemini'
                };
              });
            });
          });
        });
      }

      var initialTrackCacheKey = aiTrackCacheKey || wikiCacheKey;
      var trackRefPromise = self._resolveTrackStoryReference(norm, {
        signal: signal,
        isHebrewTrack: isHebrewTrack,
        skipWikiLookup: hasPreFetchedTrackSummary,
        credits: opts.credits || null,
        creditsPromise: opts.creditsPromise || null
      });
      var cachedTrackPromise = self._cacheGet(initialTrackCacheKey);

      return Promise.all([resolveAlbumStoriesBatch(), trackRefPromise, cachedTrackPromise]).then(function (phase1) {
        if (signal && signal.aborted) {
          return null;
        }
        var albumRes = phase1[0] || { items: [], wikiInfo: null, fromCache: false, source: 'none' };
        var trackRef = phase1[1] || { trackWiki: null, trackWikiDebug: null, creditTrackRef: '', albumWikitextCtx: null };
        var cachedTrack = phase1[2] || null;
        var trackWiki = trackRef.trackWiki;
        var albumWikitextCtx = (trackRef.albumWikitextCtx && trackRef.albumWikitextCtx.validAlbumPage)
          ? trackRef.albumWikitextCtx
          : null;
        debugTrace.wikipedia.track = trackRef.trackWikiDebug;
        debugTrace.wikipedia.albumWikitext = albumWikitextCtx
          ? {
              pageTitle: albumWikitextCtx.pageTitle,
              hasTrackMention: Boolean(albumWikitextCtx.hasTrackMention),
              hasAlbumFacts: Boolean(albumWikitextCtx.albumFactsText)
            }
          : null;

        function buildWikipediaFallback(wikiObj, explicitScope) {
          var fallbackExtract = (wikiObj && wikiObj.extract) || externalContextText;
          if (!fallbackExtract) {
            return null;
          }
          var fallbackScope = explicitScope || (wikiObj && wikiObj === trackWiki ? 'track' : 'album');
          return {
            items: [
              {
                title: (wikiObj && wikiObj.title) || norm.title || norm.artist,
                category: fallbackScope === 'track' ? 'Track Notes' : 'Album Notes',
                body: fallbackExtract,
                scope: fallbackScope
              }
            ],
            isAiGenerated: false,
            badgeText: '',
            modelLabel: '',
            source: 'wikipedia',
            sourceLabel: 'Wikipedia',
            wikiUrl: (wikiObj && wikiObj.wikiUrl) || ''
          };
        }

        function buildMergedResult(trackItems, preSeenTrackItems, exhaustedCachedTrack, trackGemRes, wikiFallbackInfo) {
          var albumItemsAll = Array.isArray(albumRes.items) ? albumRes.items : [];
          var albumUnseen = albumItemsAll.slice();
          var filteredAlbumSeen = [];

          if (albumUnseen.length > 0 && trackItems.length > 0 && albumSessionHelper && typeof albumSessionHelper.filterUnseenStories === 'function') {
            var dedupVsTrack = albumSessionHelper.filterUnseenStories(albumUnseen, trackItems.map(function (t) {
              return {
                title: t.title,
                body: t.body,
                keywords: albumSessionHelper.extractTopicKeywords(t.title + ' ' + t.body, topicFilterOpts)
              };
            }), topicFilterOpts);
            albumUnseen = dedupVsTrack.kept;
          }

          if (albumUnseen.length > 0 && seenStoryTopics.length > 0 && albumSessionHelper && typeof albumSessionHelper.filterUnseenStories === 'function') {
            var albumSeenCheck = albumSessionHelper.filterUnseenStories(albumUnseen, seenStoryTopics, topicFilterOpts);
            albumUnseen = albumSeenCheck.kept;
            filteredAlbumSeen = albumSeenCheck.filtered;
            debugTrace.albumSession.filteredBySeenSession = debugTrace.albumSession.filteredBySeenSession.concat(filteredAlbumSeen);
          }

          var mergedItems = trackItems.slice(0, 4);
          var maxAlbumFill = mergedItems.length === 0 ? 3 : Math.min(2, 4 - mergedItems.length);
          for (var ai = 0; ai < albumUnseen.length && ai < maxAlbumFill && mergedItems.length < 4; ai += 1) {
            mergedItems.push(albumUnseen[ai]);
          }

          debugTrace.keptCount = mergedItems.length;

          if (mergedItems.length > 0) {
            var outObj = {
              items: mergedItems,
              albumBatch: albumItemsAll,
              isAiGenerated: true,
              badgeText: AI_BADGE_TEXT,
              modelLabel: (trackGemRes && trackGemRes.model) || (albumRes.gemRes && albumRes.gemRes.model) || storyModel,
              source: 'gemini',
              sourceLabel: 'AI Insight \u2022 Generated by Google Gemini',
              filteredSeenCount: debugTrace.albumSession.filteredBySeenSession.length,
              _resolvedTrackWiki: trackWiki || null
            };
            debugTrace.outcome = 'Selected stories (track=' + trackItems.length + ', album=' + (mergedItems.length - trackItems.length) + ')';
            self._logDecision('metadata.anecdotes', debugTrace.outcome, debugTrace);
            return outObj;
          }

          // Fallback hierarchy when 0 unseen items survived (including A3 original-story fallback)
          if (wikiFallbackInfo && wikiFallbackInfo.unseenFallback) {
            var wf = Object.assign({}, wikiFallbackInfo.unseenFallback, {
              albumBatch: albumItemsAll,
              _resolvedTrackWiki: trackWiki || null
            });
            debugTrace.outcome = wikiFallbackInfo.outcome || 'Selected Wikipedia fallback';
            self._logDecision('metadata.anecdotes', debugTrace.outcome, debugTrace);
            return wf;
          }

          if (exhaustedCachedTrack && Array.isArray(exhaustedCachedTrack.items) && exhaustedCachedTrack.items.length > 0) {
            debugTrace.outcome = 'Fallback to original cached track stories after seen exhaustion';
            self._logDecision('metadata.anecdotes', debugTrace.outcome, debugTrace);
            var cachedFb = Object.assign({}, exhaustedCachedTrack, {
              albumBatch: albumItemsAll,
              fallbackRepeatedSeen: true,
              filteredSeenCount: debugTrace.albumSession.filteredBySeenSession.length,
              _resolvedTrackWiki: trackWiki || null
            });
            return cachedFb;
          }

          if (Array.isArray(preSeenTrackItems) && preSeenTrackItems.length > 0) {
            debugTrace.outcome = 'Fallback to original track stories after seen exhaustion';
            self._logDecision('metadata.anecdotes', debugTrace.outcome, debugTrace);
            var preTrackFb = {
              items: preSeenTrackItems.slice(0, 4),
              albumBatch: albumItemsAll,
              isAiGenerated: true,
              badgeText: AI_BADGE_TEXT,
              modelLabel: (trackGemRes && trackGemRes.model) || apis.geminiModel,
              source: 'gemini',
              sourceLabel: 'AI Insight \u2022 Generated by Google Gemini',
              fallbackRepeatedSeen: true,
              filteredSeenCount: debugTrace.albumSession.filteredBySeenSession.length,
              _resolvedTrackWiki: trackWiki || null
            };
            return preTrackFb;
          }

          if (albumItemsAll.length > 0) {
            debugTrace.outcome = 'Fallback to original album stories after seen exhaustion';
            self._logDecision('metadata.anecdotes', debugTrace.outcome, debugTrace);
            var preAlbFb = {
              items: albumItemsAll.slice(0, 3),
              albumBatch: albumItemsAll,
              isAiGenerated: true,
              badgeText: AI_BADGE_TEXT,
              modelLabel: (albumRes.gemRes && albumRes.gemRes.model) || apis.geminiModel,
              source: 'gemini',
              sourceLabel: 'AI Insight \u2022 Generated by Google Gemini',
              fallbackRepeatedSeen: true,
              filteredSeenCount: debugTrace.albumSession.filteredBySeenSession.length,
              _resolvedTrackWiki: trackWiki || null
            };
            return preAlbFb;
          }

          if (wikiFallbackInfo && wikiFallbackInfo.preSeenFallback) {
            debugTrace.outcome = 'Fallback to original Wikipedia stories after seen exhaustion';
            self._logDecision('metadata.anecdotes', debugTrace.outcome, debugTrace);
            var wikiFb = Object.assign({}, wikiFallbackInfo.preSeenFallback, {
              albumBatch: albumItemsAll,
              fallbackRepeatedSeen: true,
              filteredSeenCount: debugTrace.albumSession.filteredBySeenSession.length,
              _resolvedTrackWiki: trackWiki || null
            });
            return wikiFb;
          }

          var failMsg = (wikiFallbackInfo && wikiFallbackInfo.failReason) || 'No stories passed quality filters';
          return makeDebugPayload(failMsg);
        }

        // Handle cached track stories first
        var exhaustedCachedTrackFallback = null;
        if (cachedTrack && Array.isArray(cachedTrack.items)) {
          if (seenStoryTopics.length > 0 && albumSessionHelper && typeof albumSessionHelper.filterUnseenStories === 'function') {
            var filteredCached = albumSessionHelper.filterUnseenStories(cachedTrack.items, seenStoryTopics, topicFilterOpts);
            debugTrace.albumSession.filteredBySeenSession = debugTrace.albumSession.filteredBySeenSession.concat(filteredCached.filtered);
            if (filteredCached.kept.length > 0) {
              return buildMergedResult(filteredCached.kept, null, null, null, null);
            }
            exhaustedCachedTrackFallback = cachedTrack;
            if (!apis.geminiApiKey) {
              return buildMergedResult([], null, exhaustedCachedTrackFallback, null, null);
            }
            self._logDecision('metadata.anecdotes', 'cache_hit_all_seen_retrying_gemini', {
              cacheKey: initialTrackCacheKey,
              source: cachedTrack.source || '',
              filtered: filteredCached.filtered
            });
          } else {
            return buildMergedResult(cachedTrack.items, null, null, null, null);
          }
        }

        // No Gemini API key -> Wikipedia fallback only (prefer trackWiki; allow albumWiki only on non-followup when no trackWiki)
        if (!apis.geminiApiKey) {
          debugTrace.gemini = { hasKey: false, configuredModel: apis.geminiModel, usedModel: '', ok: false, status: 0 };
          var albumFallbackWiki = (!isActiveAlbumFollowup && !trackWiki && norm.album)
            ? self._resolveAlbumStoryReference(norm, { signal: signal, isHebrewTrack: isHebrewTrack })
            : Promise.resolve({ albumWiki: null });
          return albumFallbackWiki.then(function (albFb) {
            var noKeyFallback = buildWikipediaFallback(
              trackWiki || albFb.albumWiki,
              trackWiki ? 'track' : (albFb.albumWiki ? 'album' : 'track')
            );
            if (!noKeyFallback) {
              return makeDebugPayload('No Gemini API key configured and no matching Wikipedia fallback found');
            }
            debugTrace.keptCount = noKeyFallback.items.length;
            debugTrace.outcome = 'Selected Wikipedia fallback (no Gemini API key)';
            self._logDecision('metadata.anecdotes', debugTrace.outcome, debugTrace);
            return self._cacheSet(wikiCacheKey, noKeyFallback, ttls.standardTtlDays).then(function () {
              return noKeyFallback;
            });
          });
        }

        // Build track-specific Gemini prompt (shared track-first philosophy with Track Whispers)
        var trackWikiExtract = trackWiki && trackWiki.extract ? trackWiki.extract.slice(0, 2400) : '';
        var albumTrackMentionText = albumWikitextCtx && albumWikitextCtx.trackMentionsText
          ? albumWikitextCtx.trackMentionsText.slice(0, 1600)
          : '';
        var albumFactsText = albumWikitextCtx && albumWikitextCtx.albumFactsText
          ? albumWikitextCtx.albumFactsText
          : '';
        var combinedTrackContext = [
          trackWikiExtract,
          albumTrackMentionText
            ? ('Parent Album Wikipedia Excerpt mentioning "' + norm.title + '" (' + (albumWikitextCtx.pageTitle || norm.album) + '):\n' + albumTrackMentionText)
            : '',
          albumFactsText,
          trackRef.creditTrackRef ? ('Verified Track Credits: ' + trackRef.creditTrackRef) : '',
          externalContextText
        ].filter(Boolean).join('\n\n').slice(0, 3600);
        var hasTrackSpecificGround = Boolean(trackWikiExtract || albumTrackMentionText || externalContextText);
        var useGoogleSearchGrounding = Boolean(apis.enableGeminiSearchGrounding !== false && !hasTrackSpecificGround);

        var albumBatchTitles = (Array.isArray(albumRes.items) ? albumRes.items : [])
          .map(function (it) { return trimStr(it && it.title); })
          .filter(Boolean);
        var promptSeenTopics = seenStoryTopics.slice();
        var seenTitleSet = Object.create(null);
        for (var pst = 0; pst < promptSeenTopics.length; pst += 1) {
          var pt = trimStr(promptSeenTopics[pst] && promptSeenTopics[pst].title).toLowerCase();
          if (pt) seenTitleSet[pt] = true;
        }
        if (exhaustedCachedTrackFallback && Array.isArray(exhaustedCachedTrackFallback.items)) {
          for (var eci = 0; eci < exhaustedCachedTrackFallback.items.length; eci += 1) {
            var ecItem = exhaustedCachedTrackFallback.items[eci];
            var ecTitle = trimStr(ecItem && ecItem.title);
            if (ecTitle && !seenTitleSet[ecTitle.toLowerCase()]) {
              seenTitleSet[ecTitle.toLowerCase()] = true;
              promptSeenTopics.push({ title: ecTitle, category: trimStr(ecItem.category) });
            }
          }
        }

        var avoidEntries = [];
        for (var pti = 0; pti < promptSeenTopics.length && avoidEntries.length < 18; pti += 1) {
          var pTopic = promptSeenTopics[pti];
          avoidEntries.push('- ' + trimStr(pTopic.title) + (pTopic.category ? (' (' + trimStr(pTopic.category) + ')') : ''));
        }
        for (var abi = 0; abi < albumBatchTitles.length && avoidEntries.length < 24; abi += 1) {
          if (!seenTitleSet[albumBatchTitles[abi].toLowerCase()]) {
            avoidEntries.push('- ' + albumBatchTitles[abi] + ' (already covered in album stories)');
          }
        }

        var avoidBlock = [];
        if (promptSeenTopics.length > 0) {
          avoidBlock = [
            '',
            'Album Listening Session Context (STRICT No-Repeat Rule):',
            '- The listener is playing sequentially through this album (track #' +
              String((albumSession && albumSession.trackIndexInSession) || 2) + ' in session).',
            '- Do NOT repeat, rephrase, or recycle these already-told stories or album-wide overview trivia:',
            avoidEntries.join('\n'),
            '- Focus ONLY on genuine, verified facts specific to THIS track (or verified collaborators/credits on this track).',
            '- Prefer fewer stories—or return []—rather than repeating earlier album trivia or guessing.'
          ];
        } else if (avoidEntries.length > 0) {
          avoidBlock = [
            '',
            'Already Covered Album-Level Stories (DO NOT repeat):',
            avoidEntries.join('\n')
          ];
        }

        var albumClause = norm.album ? (' (from the album "' + norm.album + '")') : '';
        var promptLines = [
          'You are a witty, deeply knowledgeable music storyteller and liner-notes editor writing for a living-room TV music lounge.',
          (hasTrackSpecificGround && promptSeenTopics.length === 0
            ? 'Share 1 to 3 genuine, track-specific music anecdotes about the song "'
            : 'Share 0 to 3 genuine, track-specific music anecdotes about the song "') +
            norm.title + '" performed by "' + norm.artist + '"' + albumClause +
            ' (return [] if you cannot reliably identify distinct verified facts for THIS track).',
          '',
          'Music Context:',
          '- Song / Track Title: ' + norm.title,
          '- Performing Musical Artist: ' + norm.artist,
          norm.album ? ('- Album: ' + norm.album) : '',
          norm.year ? ('- Release Year: ' + norm.year) : '',
          ''
        ].concat(languageRules).concat(avoidBlock).concat([
          '',
          'Accuracy & Grounding Rules:',
          '- Share real, established facts or widely documented anecdotes specifically about THIS track: songwriting, lyrical inspiration, studio/arrangement craft, collaborator role, live legacy, or release/chart/reception story.',
          '- Avoid generic parent-album overview trivia (album-level stories are handled separately).',
          '- NEVER invent fake studio accidents, quotes, bets, or personnel. Returning 0 to 3 real items (or []) is better than guessing.',
          '- NEVER guess or infer a song\'s title origin, namesake, dedication, or lyrical meaning from the title word alone (for example, never assume a personal or Hebrew name refers to a biblical figure) or from general artist stereotypes; if you cannot verify facts for THIS specific song, return [].',
          '- NEVER attribute production, songwriting, or instruments to anyone contradicting the Verified Album Facts or Verified Track Credits below, and never guess a producer from memory.',
          useGoogleSearchGrounding
            ? ('- Google Search Grounding is enabled: use Google Search to verify track-specific facts about "' + norm.title + '" by "' + norm.artist + '" before writing any anecdote. Include ONLY facts backed by verified search results; if Google Search finds no reliable facts about THIS specific song, return [].')
            : '',
          '',
          'Story Mix & Tone Guidelines:',
          '- When genuine funny, quirky, or behind-the-scenes stories exist for this song, include 1 to 2 of them using category "Funny & Quirky", "Happy Accident", or "Behind the Scenes".',
          '- Fill the remaining slots with illuminating studio, songwriting, arrangement, or cultural stories using category "Studio Craft", "Songwriting", or "History".',
          '- Skip dry encyclopedia boilerplate like bare release dates, chart position lists, label credits, or generic tracklist summaries.',
          '- Write in a vivid, conversational, punchy tone.',
          '',
          'Strict Disambiguation & Grounding Rules:',
          '- Anchor EVERY anecdote strictly in music and the recording artist "' + norm.artist + '".',
          '- NEVER write about books, novels, films, TV shows, places, or works by other artists that happen to share the title "' + norm.title + '".',
          '- If any reference context appears to be about a non-musical work (such as a novel or movie with the same title) rather than "' + norm.artist + '"\'s music, ignore that non-musical text completely.',
          '- Return ONLY a valid JSON array (0 to 3 objects) where each object has keys: "title" (hooky headline), "category" (one of "Funny & Quirky", "Happy Accident", "Behind the Scenes", "Studio Craft", "Songwriting", "History"), "body" (2-3 crisp sentences), "scope" ("track"), "confidence" ("high", "medium", or "low"), and "sourceHint" (brief source such as "Wikipedia", "artist interview", or "album liner notes").'
        ]).filter(Boolean);

        if (combinedTrackContext) {
          promptLines.push('');
          promptLines.push('Verified Track Reference Context:');
          promptLines.push(combinedTrackContext);
        }

        return self._callGemini(promptLines.join('\n'), {
          responseMimeType: 'application/json',
          temperature: 0.35,
          tier: 'rich',
          googleSearchGrounding: useGoogleSearchGrounding,
          signal: signal
        }).then(function (geminiRes) {
          if (signal && signal.aborted) {
            return null;
          }
          var inspected = parseStoryBatch(
            geminiRes.ok ? geminiRes.text : '',
            'track',
            3,
            seenStoryTopics,
            Boolean(combinedTrackContext || geminiRes.groundingChunksCount > 0),
            [],
            true
          );

          var emptySearchGrounding = Boolean(
            useGoogleSearchGrounding &&
            geminiRes.hasGroundingMetadata &&
            Array.isArray(geminiRes.webSearchQueries) &&
            geminiRes.webSearchQueries.length > 0 &&
            geminiRes.groundingChunksCount === 0
          );

          debugTrace.gemini = {
            hasKey: true,
            configuredModel: apis.geminiModel,
            usedModel: geminiRes.model || storyModel,
            ok: Boolean(geminiRes.ok),
            status: geminiRes.status !== undefined ? geminiRes.status : 0,
            finishReason: geminiRes.finishReason || '',
            blockReason: geminiRes.blockReason || '',
            errorBody: geminiRes.errorBody || '',
            attempts: Array.isArray(geminiRes.attempts) ? geminiRes.attempts : [],
            rawText: geminiRes.text ? String(geminiRes.text).slice(0, 2500) : '',
            parsedType: Array.isArray(inspected.parsed) ? ('array(' + inspected.parsed.length + ')') : (inspected.parsed === null ? 'null' : typeof inspected.parsed),
            rawItemsCount: inspected.rawItems.length,
            searchGroundingRequested: Boolean(geminiRes.searchGroundingRequested),
            searchGroundingUsed: Boolean(geminiRes.searchGroundingUsed),
            searchGroundingRejected: Boolean(geminiRes.searchGroundingRejected),
            groundingChunksCount: typeof geminiRes.groundingChunksCount === 'number' ? geminiRes.groundingChunksCount : 0,
            webSearchQueries: Array.isArray(geminiRes.webSearchQueries) ? geminiRes.webSearchQueries : [],
            groundingSources: Array.isArray(geminiRes.groundingSources) ? geminiRes.groundingSources : []
          };
          debugTrace.albumSession.filteredBySeenSession = debugTrace.albumSession.filteredBySeenSession.concat(inspected.filteredSeen);

          var trackItems = inspected.kept;
          if (emptySearchGrounding && trackItems.length > 0) {
            trackItems = [];
            inspected.preSeenValid = [];
            debugTrace.gemini.groundingGuardReason = 'Dropped ungrounded items after Google Search returned 0 grounding chunks';
            for (var di = 0; di < debugTrace.itemDecisions.length; di += 1) {
              if (debugTrace.itemDecisions[di] && debugTrace.itemDecisions[di].kept) {
                debugTrace.itemDecisions[di].kept = false;
                debugTrace.itemDecisions[di].rejectReason = 'Rejected: Google Search ran with 0 grounding chunks';
              }
            }
          }
          if (trackItems.length > 0) {
            var cachePromise = Promise.resolve();
            if (!shouldBypassCanonicalCacheWrite && aiTrackCacheKey) {
              var canonicalTrackPayload = {
                items: trackItems,
                isAiGenerated: true,
                badgeText: AI_BADGE_TEXT,
                modelLabel: geminiRes.model || storyModel,
                source: 'gemini',
                sourceLabel: 'AI Insight \u2022 Generated by Google Gemini'
              };
              var trackStoriesTtl = typeof resolveRichGeminiCacheTtlDays === 'function'
                ? resolveRichGeminiCacheTtlDays(geminiRes.model || storyModel, ttls.anecdotesTtlDays)
                : ttls.anecdotesTtlDays;
              cachePromise = self._cacheSet(aiTrackCacheKey, canonicalTrackPayload, trackStoriesTtl);
            }
            return cachePromise.then(function () {
              return buildMergedResult(trackItems, inspected.preSeenValid, exhaustedCachedTrackFallback, geminiRes, null);
            });
          }

          // Track Gemini returned 0 kept items -> check trackWiki fallback before album fill / exhausted fallback
          var wikiFbPromise = Promise.resolve(null);
          if (trackWiki) {
            wikiFbPromise = Promise.resolve(buildWikipediaFallback(trackWiki, 'track'));
          } else if (norm.title && hasPreFetchedTrackSummary) {
            var fbCandidates = buildMediaWikiCandidates(norm.title, 'song', norm.artist, isHebrewTrack);
            wikiFbPromise = self._fetchWikipediaSummary(fbCandidates, signal, 'en', function (lateWiki) {
              return isValidTrackWikipediaSummary(lateWiki, norm.title, norm.artist, norm.album);
            }).then(function (validLate) {
              return buildWikipediaFallback(validLate, 'track');
            });
          } else if (!isActiveAlbumFollowup && albumRes.wikiInfo && albumRes.wikiInfo.albumWiki) {
            wikiFbPromise = Promise.resolve(buildWikipediaFallback(albumRes.wikiInfo.albumWiki, 'album'));
          }

          return wikiFbPromise.then(function (rawWikiFb) {
            var wikiFallbackInfo = {
              unseenFallback: null,
              preSeenFallback: rawWikiFb,
              outcome: 'Selected Wikipedia fallback after Gemini returned 0 kept items',
              failReason: !geminiRes.ok
                ? ('Gemini request failed (HTTP ' + (geminiRes.status || 0) + ') and no Wikipedia fallback')
                : (inspected.rawItems.length === 0
                  ? 'Gemini returned 0 raw items and no Wikipedia fallback'
                  : 'All ' + inspected.rawItems.length + ' Gemini item(s) were filtered out and no Wikipedia fallback')
            };

            if (rawWikiFb && seenStoryTopics.length > 0 && albumSessionHelper && typeof albumSessionHelper.filterUnseenStories === 'function') {
              var fbCheck = albumSessionHelper.filterUnseenStories(rawWikiFb.items, seenStoryTopics, topicFilterOpts);
              if (fbCheck.kept.length > 0) {
                wikiFallbackInfo.unseenFallback = Object.assign({}, rawWikiFb, {
                  items: fbCheck.kept,
                  filteredSeenCount: fbCheck.filtered.length
                });
              } else {
                debugTrace.albumSession.filteredBySeenSession = debugTrace.albumSession.filteredBySeenSession.concat(fbCheck.filtered);
              }
            } else if (rawWikiFb) {
              wikiFallbackInfo.unseenFallback = rawWikiFb;
            }

            return buildMergedResult([], inspected.preSeenValid, exhaustedCachedTrackFallback, geminiRes, wikiFallbackInfo);
          });
        });
      });
    });
  };

  MetadataEngine.prototype._fetchCollaboratorFameBatch = function (candidates, signal) {
    var self = this;
    var list = Array.isArray(candidates) ? candidates : [];
    var fameByKey = Object.create(null);
    if (list.length === 0 || (signal && signal.aborted)) {
      return Promise.resolve(fameByKey);
    }

    var cacheLookups = list.map(function (cand) {
      var lang = containsHebrewScript(cand.name) ? 'he' : 'en';
      var cacheKey = buildVersionedCacheKey('collaboratorFame', lang, cand.name, '', '');
      return self._cacheGet(cacheKey).then(function (cached) {
        return { cand: cand, lang: lang, cacheKey: cacheKey, cached: cached };
      });
    });

    return Promise.all(cacheLookups).then(function (checked) {
      var missesByLang = Object.create(null);
      for (var i = 0; i < checked.length; i += 1) {
        var item = checked[i];
        if (item.cached && typeof item.cached === 'object' && typeof item.cached.views === 'number') {
          fameByKey[item.cand.normKey] = item.cached;
        } else {
          if (!missesByLang[item.lang]) {
            missesByLang[item.lang] = [];
          }
          missesByLang[item.lang].push(item);
        }
      }

      var langs = Object.keys(missesByLang);
      if (langs.length === 0 || (signal && signal.aborted)) {
        return fameByKey;
      }

      var batchTasks = langs.map(function (lang) {
        var misses = missesByLang[lang];
        var host = lang === 'he' ? 'he.wikipedia.org' : 'en.wikipedia.org';
        var titlesParam = misses.map(function (m) { return m.cand.name; }).join('|');
        var url = 'https://' + host + '/w/api.php?action=query&titles=' +
          encodeURIComponent(titlesParam) +
          '&redirects=1&prop=pageviews|pageprops&pvipdays=14&format=json&origin=*';

        return self._fetchJson(url, { signal: signal }).then(function (res) {
          if (!res || !res.ok || !res.data || !res.data.query || (signal && signal.aborted)) {
            return null;
          }
          var query = res.data.query;
          var normMap = Object.create(null);
          var normList = Array.isArray(query.normalized) ? query.normalized : [];
          for (var ni = 0; ni < normList.length; ni += 1) {
            if (normList[ni] && normList[ni].from && normList[ni].to) {
              normMap[normList[ni].from] = normList[ni].to;
            }
          }
          var redirMap = Object.create(null);
          var redirList = Array.isArray(query.redirects) ? query.redirects : [];
          for (var ri = 0; ri < redirList.length; ri += 1) {
            if (redirList[ri] && redirList[ri].from && redirList[ri].to) {
              redirMap[redirList[ri].from] = redirList[ri].to;
            }
          }
          var pageByTitle = Object.create(null);
          var pages = query.pages;
          if (pages && typeof pages === 'object') {
            var pageKeys = Object.keys(pages);
            for (var pi = 0; pi < pageKeys.length; pi += 1) {
              var pg = pages[pageKeys[pi]];
              if (pg && pg.title) {
                pageByTitle[pg.title] = pg;
              }
            }
          }

          var writes = [];
          for (var mi = 0; mi < misses.length; mi += 1) {
            var m = misses[mi];
            var resolvedTitle = m.cand.name;
            if (normMap[resolvedTitle]) {
              resolvedTitle = normMap[resolvedTitle];
            }
            for (var hop = 0; hop < 4 && redirMap[resolvedTitle]; hop += 1) {
              resolvedTitle = redirMap[resolvedTitle];
            }
            var page = pageByTitle[resolvedTitle] || null;
            var isMissing = Boolean(!page || Object.prototype.hasOwnProperty.call(page, 'missing'));
            var isDisambig = Boolean(page && page.pageprops && Object.prototype.hasOwnProperty.call(page.pageprops, 'disambiguation'));
            var totalViews = 0;
            if (!isMissing && page.pageviews && typeof page.pageviews === 'object') {
              var dayKeys = Object.keys(page.pageviews);
              for (var di = 0; di < dayKeys.length; di += 1) {
                var dayViews = page.pageviews[dayKeys[di]];
                if (typeof dayViews === 'number' && Number.isFinite(dayViews) && dayViews > 0) {
                  totalViews += dayViews;
                }
              }
            }
            var fameObj = {
              views: totalViews,
              missing: isMissing,
              disambiguation: isDisambig
            };
            fameByKey[m.cand.normKey] = fameObj;
            writes.push(self._cacheSet(m.cacheKey, fameObj, COLLABORATOR_FAME_TTL_DAYS));
          }
          return Promise.all(writes);
        }).catch(function () {
          return null;
        });
      });

      return Promise.all(batchTasks).then(function () {
        return fameByKey;
      });
    });
  };

  function computeCollaboratorFameBoost(fameObj) {
    if (!fameObj || typeof fameObj !== 'object') {
      return 0;
    }
    if (fameObj.missing) {
      return -35;
    }
    if (fameObj.views > 0 && !fameObj.disambiguation) {
      return Math.min(50, Math.round(Math.log10(fameObj.views + 1) * 10));
    }
    if (fameObj.disambiguation) {
      return 10;
    }
    return 0;
  }

  MetadataEngine.prototype.fetchCollaboratorCrossovers = function (track, context, options) {
    var self = this;
    var norm = normalizeTrack(track);
    var ctx = context || {};
    var opts = options || {};
    var signal = opts.signal || null;
    var credits = ctx.credits || null;

    if (!credits || isPlaceholderTitle(norm.title) || isNonTrackInput(norm)) {
      return Promise.resolve({ items: [], skipped: [], source: 'none' });
    }

    var settings = self._safeGetSettings();
    if (settings.demo && settings.demo.enabled) {
      return Promise.resolve({ items: [], skipped: [], source: 'demo' });
    }

    var ttls = extractCacheTtlDays(settings);
    var apis = extractApiSettings(settings);
    var excluded = Array.isArray(ctx.excludedCollaborators) ? ctx.excludedCollaborators : [];
    var ranked = selectCollaboratorCandidates(credits, norm.artist, excluded, { trackTitle: norm.title });
    var prePool = ranked.candidates.slice(0, 10);

    if (prePool.length === 0) {
      self._logDecision('metadata.crossovers', 'empty_no_candidates', {
        skipped: ranked.skipped
      });
      return Promise.resolve({ items: [], skipped: ranked.skipped, source: 'none' });
    }

    var isHeb = containsHebrewScript(norm.artist) || containsHebrewScript(norm.title);

    return self._fetchCollaboratorFameBatch(prePool, signal).then(function (fameByKey) {
      var scoredPool = prePool.map(function (cand) {
        var fame = fameByKey[cand.normKey] || null;
        var fameBoost = computeCollaboratorFameBoost(fame);
        return Object.assign({}, cand, {
          fameViews: fame ? fame.views : 0,
          fameBoost: fameBoost,
          score: cand.score + fameBoost
        });
      });
      scoredPool.sort(function (a, b) {
        return b.score - a.score;
      });
      var pool = scoredPool.slice(0, 4);

      function fetchSinglePersonSummary(cand) {
      var cacheKey = buildVersionedCacheKey('collaborator', isHeb ? 'he' : 'en', cand.name, '', '');
      return self._cacheGet(cacheKey, ttls.standardTtlDays).then(function (cachedWiki) {
        if (cachedWiki && typeof cachedWiki === 'object') {
          if (cachedWiki.notFound) {
            return null;
          }
          return cachedWiki;
        }
        var titles = [
          cand.name,
          cand.name + ' (record producer)',
          cand.name + ' (musician)',
          cand.name + ' (composer)',
          cand.name + ' (producer)'
        ];
        if (isHeb && !containsHebrewScript(cand.name)) {
          // Keep English musician/producer lookups first even on Israeli tracks when name is Latin
        }
        var lang = containsHebrewScript(cand.name) ? 'he' : 'en';
        function searchCollaboratorFallback() {
          if (signal && signal.aborted) {
            return Promise.resolve(null);
          }
          var qName = sanitizeWikiSearchTerm(cand.name);
          if (!qName) {
            return Promise.resolve(null);
          }
          var searchQuery = lang === 'he'
            ? ('"' + qName + '"')
            : ('"' + qName + '" (musician OR producer OR guitarist OR drummer OR bassist OR singer OR songwriter)');
          return self._searchWikipediaSummary({
            query: searchQuery,
            lang: lang,
            signal: signal,
            validatorFn: function (summaryObj) {
              return isValidArtistWikipediaSummary(summaryObj) &&
                isMusicRelatedWikipediaSummary(summaryObj, cand.name);
            }
          });
        }
        return self._fetchWikipediaSummary(titles, signal, lang, function (summaryObj) {
          return isMusicRelatedWikipediaSummary(summaryObj, cand.name);
        }).then(function (summaryRes) {
          if (summaryRes && trimStr(summaryRes.extract)) {
            return summaryRes;
          }
          return searchCollaboratorFallback();
        }).then(function (summaryRes) {
          if (signal && signal.aborted) {
            return null;
          }
          var toStore = (summaryRes && trimStr(summaryRes.extract))
            ? {
                title: trimStr(summaryRes.title) || cand.name,
                extract: trimStr(summaryRes.extract),
                description: trimStr(summaryRes.description),
                thumbUrl: trimStr(summaryRes.thumbUrl || ''),
                wikiUrl: trimStr(summaryRes.wikiUrl || '')
              }
            : { notFound: true };
          return self._cacheSet(cacheKey, toStore, ttls.standardTtlDays).then(function () {
            return toStore.notFound ? null : toStore;
          });
        });
      }).then(function (wikiObj) {
        var inspected = inspectCollaboratorWikiSummary(wikiObj, cand.name, cand.roleLabel, norm);
        return { cand: cand, inspected: inspected, wikiObj: wikiObj };
      });
    }

    return Promise.allSettled(pool.map(fetchSinglePersonSummary)).then(function (settled) {
      var accepted = [];
      var skipped = ranked.skipped.slice();

      function collectSettled(settledList) {
        for (var i = 0; i < settledList.length; i += 1) {
          if (settledList[i].status !== 'fulfilled' || !settledList[i].value) continue;
          var res = settledList[i].value;
          if (res.inspected && res.inspected.kept) {
            if (accepted.length < 2) {
              accepted.push(res.inspected);
            }
          } else {
            skipped.push({
              name: res.cand.name,
              reason: (res.inspected && res.inspected.reason) || 'rejected',
              wikiTitle: (res.inspected && res.inspected.wikiTitle) || ''
            });
          }
        }
      }

      collectSettled(settled);

      var wave2Promise = Promise.resolve();
      if (accepted.length < 2 && !(signal && signal.aborted) && scoredPool.length > 4) {
        var wave2Pool = [];
        for (var wi = 4; wi < scoredPool.length && wave2Pool.length < 4; wi += 1) {
          var wCand = scoredPool[wi];
          var wFame = fameByKey[wCand.normKey] || null;
          if (wFame && wFame.missing) {
            continue;
          }
          wave2Pool.push(wCand);
        }
        if (wave2Pool.length > 0) {
          wave2Promise = Promise.allSettled(wave2Pool.map(fetchSinglePersonSummary)).then(function (settled2) {
            collectSettled(settled2);
          });
        }
      }

      return wave2Promise.then(function () {
      if (accepted.length === 0 || !apis.geminiApiKey) {
        var cleanItems = [];
        for (var ci = 0; ci < accepted.length; ci += 1) {
          var a = accepted[ci];
          var offlineSummary = sanitizeCrossoverSummary(a.summary);
          if (!offlineSummary) {
            skipped.push({ name: a.name, reason: 'award_or_hall_of_fame_only' });
            continue;
          }
          var offlineWhisper = (a.whisperText && !CROSSOVER_AWARD_OR_HALL_RE.test(a.whisperText))
            ? a.whisperText
            : '';
          cleanItems.push({
            name: a.name,
            role: a.role,
            summary: offlineSummary,
            whisperText: offlineWhisper,
            wikiTitle: a.wikiTitle,
            thumbUrl: a.thumbUrl || '',
            source: 'wikipedia',
            sourceLabel: 'Wikipedia'
          });
        }
        self._logDecision('metadata.crossovers', cleanItems.length > 0 ? 'resolved_wikipedia' : 'empty', {
          accepted: cleanItems.map(function (x) { return { name: x.name, role: x.role, wikiTitle: x.wikiTitle }; }),
          skipped: skipped
        });
        return { items: cleanItems, skipped: skipped, source: cleanItems.length > 0 ? 'wikipedia' : 'none' };
      }

      var langVariant = isHeb ? 'he' : 'en';
      var crossoverModel = typeof resolveGeminiModelForTier === 'function'
        ? resolveGeminiModelForTier(apis.geminiModel, 'structured')
        : (apis.geminiModel || '');
      var cacheVariant = langVariant + '|' + crossoverModel;
      var baseAlbumName = stripEditionSuffix(norm.album) || norm.album;
      var albumContextKey = normalizeKeyPart(norm.artist) + '|' + normalizeKeyPart(baseAlbumName);

      var crossoverCacheLookups = accepted.map(function (item) {
        var cacheKey = buildVersionedCacheKey('collaboratorCrossover', cacheVariant, item.name, albumContextKey, item.role || '');
        return self._cacheGet(cacheKey).then(function (cached) {
          return { base: item, cacheKey: cacheKey, cached: cached };
        });
      });

      return Promise.all(crossoverCacheLookups).then(function (checked) {
        var cachedByKey = Object.create(null);
        var uncachedEntries = [];
        var cachedRefinerHits = 0;

        for (var ci = 0; ci < checked.length; ci += 1) {
          var entry = checked[ci];
          var cachedVal = entry.cached;
          var validCached = cachedVal && typeof cachedVal === 'object' &&
            (cachedVal.status === 'ok' || cachedVal.status === 'rejected');
          if (validCached) {
            cachedByKey[entry.cacheKey] = cachedVal;
            cachedRefinerHits += 1;
          } else {
            uncachedEntries.push(entry);
          }
        }

        var geminiPromise;
        if (uncachedEntries.length === 0 || (signal && signal.aborted)) {
          geminiPromise = Promise.resolve({ ok: true, skippedAllCached: true, text: '' });
        } else {
          var languageRule = isHeb
            ? 'Write every "summary" and "whisperText" in natural concise Hebrew or English matching the source context cleanly.'
            : 'Write every "summary" and "whisperText" in natural concise English ONLY (no non-Latin scripts).';
          var refBlocks = uncachedEntries.map(function (entry) {
            var item = entry.base;
            return '- Name: ' + item.name + ' (Role on this track: ' + item.role + ')\n  Wikipedia Bio: ' + item.extract.slice(0, 750);
          }).join('\n');

          var prompt = [
            'For each collaborator below, summarize ONLY from their verified Wikipedia Bio their most notable OTHER bands, solo projects, artists, or albums/songs (STRICTLY excluding "' + norm.artist + '" and "' + norm.album + '").',
            languageRule,
            'Rules:',
            '- For each person, return { "name": "...", "summary": "Also: <2-4 famous bands, solo projects, artists, or notable albums/songs from bio>", "whisperText": "<1 complete factual sentence combining their role on this track with 2-3 famous other bands, artists, or works from their bio>" }.',
            '- Keep "summary" at most 115 characters and "whisperText" between 55 and 155 characters. Never include character counts, "chars", or length notes in any value.',
            '- STRICT GROUNDING: Mention ONLY bands, solo projects, artists, albums, or songs explicitly named in that person\'s Wikipedia Bio text above. NEVER guess from memory.',
            '- EXCLUDE AWARDS & HONORS: NEVER include awards, nominations, prizes, honors, record labels, or halls of fame (such as "Rock and Roll Hall of Fame", "Hall of Fame", "Grammy", "Grammy Awards", "Grammy nomination", "Oscar", "Brit Awards") in "summary" or "whisperText".',
            '- EXCLUDE BAND MEMBERS: If the person is a current, founding, or former band member (frontman, singer, guitarist, bassist, drummer, keyboardist, duo/group member, etc.) of "' + norm.artist + '", they are NOT a collaborator crossover — EVEN IF they also have side projects, other bands, or solo albums. Set "summary": "" and "whisperText": "". (Only keep genuine outside collaborators such as producers, arrangers, guest performers, session musicians, or outside songwriters.)',
            '- If the Wikipedia Bio mentions NO notable external bands, solo work, artists, or albums/songs other than "' + norm.artist + '", set "summary": "" and "whisperText": "".',
            '- Return ONLY a valid JSON array.',
            '\nVerified Collaborator Biographies:\n' + refBlocks
          ].join('\n');

          geminiPromise = self._callGemini(prompt, {
            responseMimeType: 'application/json',
            temperature: 0.2,
            tier: 'structured',
            signal: signal
          });
        }

        return geminiPromise.then(function (gemRes) {
          var parsed = (!gemRes.skippedAllCached && gemRes && gemRes.ok) ? parseJsonSafely(gemRes.text) : null;
          var byName = Object.create(null);
          if (Array.isArray(parsed)) {
            for (var gi = 0; gi < parsed.length; gi += 1) {
              var g = parsed[gi];
              if (g && trimStr(g.name)) {
                byName[normalizeArtistComparisonKey(g.name)] = g;
              }
            }
          }

          var refined = [];
          var cacheWrites = [];
          var aborted = Boolean(signal && signal.aborted);

          for (var ai = 0; ai < checked.length; ai += 1) {
            var entry = checked[ai];
            var base = entry.base;
            var cachedHit = cachedByKey[entry.cacheKey];

            if (cachedHit) {
              if (cachedHit.status === 'rejected') {
                skipped.push({ name: base.name, reason: cachedHit.reason || 'gemini_self_referential_filter' });
                continue;
              }
              var cachedOut = refineCollaboratorItem(base, {
                summary: cachedHit.summary,
                whisperText: cachedHit.whisperText
              }, isHeb, norm);
              if (!cachedOut.kept) {
                skipped.push({ name: base.name, reason: cachedOut.reason });
                continue;
              }
              refined.push(cachedOut.item);
              continue;
            }

            var hit = byName[normalizeArtistComparisonKey(base.name)];
            var out = refineCollaboratorItem(base, hit, isHeb, norm);
            var canCacheResult = Boolean(!aborted && gemRes && gemRes.ok && hit);

            if (!out.kept) {
              skipped.push({ name: base.name, reason: out.reason });
              if (canCacheResult) {
                cacheWrites.push(self._cacheSet(entry.cacheKey, {
                  status: 'rejected',
                  reason: out.reason
                }, ttls.anecdotesTtlDays));
              }
              continue;
            }

            refined.push(out.item);
            if (canCacheResult) {
              cacheWrites.push(self._cacheSet(entry.cacheKey, {
                status: 'ok',
                summary: out.item.summary,
                whisperText: out.item.whisperText
              }, ttls.anecdotesTtlDays));
            }
          }

          return Promise.all(cacheWrites).then(function () {
            self._logDecision('metadata.crossovers', refined.length > 0 ? 'resolved_wikipedia' : 'empty', {
              accepted: refined.map(function (x) { return { name: x.name, role: x.role, wikiTitle: x.wikiTitle }; }),
              skipped: skipped,
              usedGeminiRefiner: Boolean((gemRes && gemRes.ok) || cachedRefinerHits > 0),
              cachedRefinerHits: cachedRefinerHits,
              uncachedRefinerCount: uncachedEntries.length
            });
            return {
              items: refined,
              skipped: skipped,
              source: refined.length > 0 ? 'wikipedia' : 'none'
            };
          });
        });
      });
      });
    });
    });
  };

  MetadataEngine.prototype.fetchShowcaseWhispers = function (track, context, options) {
    var self = this;
    var norm = normalizeTrack(track);
    var ctx = context || {};
    var opts = options || {};
    var signal = opts.signal;
    var currentSettings = self._safeGetSettings();
    var apis = extractApiSettings(currentSettings);
    var ttls = extractCacheTtlDays(currentSettings);
    var isHebrewTrack = containsHebrewScript(norm.title) ||
      containsHebrewScript(norm.artist) ||
      containsHebrewScript(norm.album);
    var langVariant = isHebrewTrack ? 'he' : 'en';

    function makeEmptyResult(reason) {
      self._logDecision('metadata.whispers', reason, {
        track: norm.title,
        artist: norm.artist,
        album: norm.album
      });
      return {
        trackItems: [],
        albumItems: [],
        items: [],
        trackDecisions: [],
        albumDecisions: [],
        source: 'none',
        isAiGenerated: false
      };
    }

    var albumSession = ctx.albumSession || {};
    var currentTrackKey = trimStr(ctx.trackKey).toLowerCase() ||
      (normalizeKeyPart(norm.title) + '::' + normalizeKeyPart(norm.artist) + '::' + normalizeKeyPart(norm.album));
    var priorStoryTopics = (Array.isArray(albumSession.seenStoryTopics) ? albumSession.seenStoryTopics : []).filter(function (topic) {
      var tk = trimStr(topic && topic.trackKey).toLowerCase();
      return !tk || tk !== currentTrackKey;
    });
    var seenCombined = []
      .concat(Array.isArray(albumSession.seenWhisperTopics) ? albumSession.seenWhisperTopics : [])
      .concat(priorStoryTopics);

    var preAlbumBatch = Array.isArray(ctx.albumBatch) && ctx.albumBatch.length > 0 ? ctx.albumBatch : null;
    var albumWhisperKey = norm.album
      ? buildVersionedCacheKey('whispersAlbum', langVariant, norm.artist, norm.album, '')
      : '';
    var trackWhisperKey = buildVersionedCacheKey('whispersTrack', langVariant, norm.artist, norm.album || '', norm.title);

    function splitAnecdoteSentences(bodyText) {
      var str = trimStr(bodyText).replace(/\s+/g, ' ');
      if (!str) return [];
      var masked = str
        .replace(/\b(?:Mr|Mrs|Ms|Dr|Prof|St|Mt|Jr|Sr|No|Vol|Op|Inc|Ltd|Co|U\.S|U\.K|feat|ft|vs)\./gi, function (m) {
          return m.slice(0, -1) + '\u0001';
        })
        .replace(/\b([A-Za-z])\.(?=\s*[A-Za-z])/g, '$1\u0001');
      var parts = masked.split(/(?<=[.!?]["'\u201D\u2019)]*)\s+(?=[A-Z\u0590-\u05FF0-9"'\u201C\u2018(])/);
      return parts.map(function (p) {
        return p.replace(/\u0001/g, '.').trim();
      }).filter(Boolean);
    }

    function getTrackScopedStories(anecdotesObj) {
      if (!anecdotesObj || !Array.isArray(anecdotesObj.items)) {
        return [];
      }
      return anecdotesObj.items.filter(function (it) {
        var sc = it && trimStr(it.scope).toLowerCase();
        return !sc || sc === 'track';
      });
    }

    function buildAnecdotesReferenceLines(anecdotesObj) {
      var list = getTrackScopedStories(anecdotesObj);
      if (list.length === 0) return '';
      var lines = [];
      for (var i = 0; i < list.length && i < 4; i += 1) {
        var it = list[i];
        var body = it && trimStr(it.body);
        if (!body) continue;
        var label = trimStr(it.title);
        lines.push('- ' + (label ? (label + ': ') : '') + body);
      }
      return lines.join('\n').slice(0, 1400);
    }

    function extractTrackWhispersFromAnecdotes(anecdotesObj, albumTexts, seenItems) {
      var list = getTrackScopedStories(anecdotesObj);
      if (list.length === 0) return [];
      var kept = [];
      var running = Array.isArray(albumTexts) ? albumTexts.slice() : [];
      var fallbackSource = trimStr(anecdotesObj.sourceLabel || anecdotesObj.source || 'Track Stories');
      for (var i = 0; i < list.length && kept.length < 2; i += 1) {
        var it = list[i];
        var sentences = splitAnecdoteSentences(it && it.body);
        for (var si = 0; si < sentences.length && kept.length < 2; si += 1) {
          var check = inspectShowcaseWhisperCandidate({
            text: sentences[si],
            scope: 'track',
            confidence: 'high',
            sourceHint: fallbackSource
          }, {
            isHebrewTrack: isHebrewTrack,
            trackTitle: norm.title,
            artistName: norm.artist,
            albumName: norm.album,
            defaultScope: 'track',
            hasReferenceContext: true,
            existingTexts: running,
            seenItems: seenItems
          });
          if (check.kept) {
            kept.push({ text: check.text, scope: 'track', sourceHint: check.sourceHint });
            running.push(check.text);
          }
        }
      }
      return kept;
    }

    function extractCrossoverWhispers(crossoversObj, existingTexts, seenItems) {
      var list = (crossoversObj && Array.isArray(crossoversObj.items))
        ? crossoversObj.items
        : (Array.isArray(crossoversObj) ? crossoversObj : []);
      if (list.length === 0) return [];
      var kept = [];
      var running = Array.isArray(existingTexts) ? existingTexts.slice() : [];
      for (var i = 0; i < list.length && kept.length < 2; i += 1) {
        var c = list[i];
        var rawWhisper = c && trimStr(c.whisperText || c.summary);
        if (!rawWhisper) continue;
        var check = inspectShowcaseWhisperCandidate({
          text: rawWhisper,
          scope: 'track',
          confidence: 'high',
          sourceHint: (c && c.sourceLabel) || 'Wikipedia'
        }, {
          isHebrewTrack: isHebrewTrack,
          trackTitle: norm.title,
          artistName: norm.artist,
          albumName: norm.album,
          defaultScope: 'track',
          hasReferenceContext: true,
          existingTexts: running,
          seenItems: seenItems
        });
        if (check.kept) {
          kept.push({ text: check.text, scope: 'track', kind: 'crossover', sourceHint: check.sourceHint });
          running.push(check.text);
        }
      }
      return kept;
    }

    if (isNonTrackInput(norm)) {
      return Promise.resolve(makeEmptyResult('skipped_non_track_input'));
    }

    if (!apis.geminiApiKey || isPlaceholderArtist(norm.artist) || isPlaceholderTitle(norm.title)) {
      if (!apis.geminiApiKey && !isPlaceholderArtist(norm.artist) && !isPlaceholderTitle(norm.title)) {
        var offlineTrackItems = extractTrackWhispersFromAnecdotes(ctx.anecdotes, [], seenCombined);
        var offlineCrossoverItems = extractCrossoverWhispers(
          ctx.crossovers,
          offlineTrackItems.map(function (x) { return x.text; }),
          seenCombined
        );
        var offlineAll = offlineTrackItems.concat(offlineCrossoverItems);
        if (offlineAll.length > 0) {
          self._logDecision('metadata.whispers', 'resolved_offline_fallback', {
            trackKept: offlineTrackItems.length,
            crossoverKept: offlineCrossoverItems.length,
            albumKept: 0
          });
          return Promise.resolve({
            trackItems: offlineAll,
            albumItems: [],
            items: offlineAll,
            trackDecisions: [],
            albumDecisions: [],
            source: offlineCrossoverItems.length > 0 ? 'wikipedia' : 'anecdotes',
            isAiGenerated: false
          });
        }
      }
      return Promise.resolve(makeEmptyResult(!apis.geminiApiKey ? 'skipped_no_gemini_key' : 'skipped_placeholder_track'));
    }

    function parseAndInspectBatch(rawText, defaultScope, maxKeep, existingTexts, seenItems, hasRef) {
      var parsed = parseJsonSafely(rawText);
      var arr = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' ? toArray(parsed.whispers || parsed.items || parsed.anecdotes) : []);
      var kept = [];
      var decisions = [];
      var runningTexts = Array.isArray(existingTexts) ? existingTexts.slice() : [];

      for (var i = 0; i < arr.length; i += 1) {
        var inspected = inspectShowcaseWhisperCandidate(arr[i], {
          isHebrewTrack: isHebrewTrack,
          trackTitle: norm.title,
          artistName: norm.artist,
          albumName: norm.album,
          defaultScope: defaultScope,
          hasReferenceContext: hasRef,
          existingTexts: runningTexts,
          seenItems: seenItems
        });
        if (inspected.kept && kept.length >= maxKeep) {
          inspected.kept = false;
          inspected.rejectReason = 'Skipped: already kept ' + maxKeep + ' whispers';
        }
        decisions.push({
          index: i,
          scope: inspected.scope,
          confidence: inspected.confidence,
          sourceHint: inspected.sourceHint,
          text: inspected.text.slice(0, 180),
          kept: inspected.kept,
          rejectReason: inspected.rejectReason
        });
        if (inspected.kept) {
          kept.push({
            text: inspected.text,
            scope: inspected.scope,
            sourceHint: inspected.sourceHint
          });
          runningTexts.push(inspected.text);
        }
      }
      return { kept: kept, decisions: decisions };
    }

    var languageRule = isHebrewTrack
      ? 'Write every whisper sentence in natural, concise Hebrew (\u05E2\u05D1\u05E8\u05D9\u05EA) ONLY (transliterate foreign names/terms; zero Latin words).'
      : 'Write every whisper sentence in natural, concise English ONLY (zero Hebrew/non-Latin letters).';

    function resolveAlbumBatch() {
      if (preAlbumBatch) {
        return Promise.resolve({ items: preAlbumBatch, decisions: [], fromCache: true, source: 'session_preserved' });
      }
      if (!albumWhisperKey) {
        return Promise.resolve({ items: [], decisions: [], fromCache: false, source: 'none' });
      }
      return self._cacheGet(albumWhisperKey).then(function (cachedAlbum) {
        if (cachedAlbum && Array.isArray(cachedAlbum.items)) {
          return { items: cachedAlbum.items, decisions: [], fromCache: true, source: 'cache' };
        }
        return self._resolveAlbumStoryReference(norm, {
          signal: signal,
          isHebrewTrack: isHebrewTrack,
          album: ctx.album || null,
          artist: ctx.artist || null
        }).then(function (albRef) {
          var refText = albRef.albumRefText ? albRef.albumRefText.slice(0, 2200) : '';

          var prompt = [
            'You are a music curator creating subtle 1-sentence ambient screen whispers for a pure showcase TV display.',
            'Generate 3 to 6 distinct, fascinating, standalone 1-sentence anecdotes about the album "' + norm.album + '" by "' + norm.artist + '" or the artist\'s era/craft.',
            languageRule,
            'Strict Rules:',
            '- Each item MUST be a single complete, self-contained sentence between 40 and 125 characters.',
            '- Focus ONLY on concrete recording methods, creative turning points, studio moments, or verified artist stories.',
            '- NO generic hype ("classic", "masterpiece", "fan favorite"), NO bare release date/label boilerplate, NO rumors, NO unfinished cliffhangers.',
            '- Return ONLY a JSON array of objects: { "text": "...", "scope": "album"|"artist", "confidence": "high"|"medium"|"low", "sourceHint": "..." }.',
            refText ? ('\nVerified Reference Context:\n' + refText) : ''
          ].filter(Boolean).join('\n');

          var richWhisperModel = typeof resolveGeminiModelForTier === 'function'
            ? resolveGeminiModelForTier(apis.geminiModel, 'rich')
            : apis.geminiModel;

          return self._callGemini(prompt, {
            responseMimeType: 'application/json',
            temperature: 0.3,
            tier: 'rich',
            signal: signal
          }).then(function (gemRes) {
            if (!gemRes || !gemRes.ok) {
              return { items: [], decisions: [], fromCache: false, source: 'error' };
            }
            var inspected = parseAndInspectBatch(gemRes.text, 'album', 6, [], [], Boolean(refText));
            var toStore = {
              items: inspected.kept,
              modelLabel: gemRes.model || richWhisperModel,
              savedAt: Date.now()
            };
            var albumWhisperTtl = typeof resolveRichGeminiCacheTtlDays === 'function'
              ? resolveRichGeminiCacheTtlDays(gemRes.model || richWhisperModel, ttls.anecdotesTtlDays)
              : ttls.anecdotesTtlDays;
            return self._cacheSet(albumWhisperKey, toStore, albumWhisperTtl).then(function () {
              return { items: inspected.kept, decisions: inspected.decisions, fromCache: false, source: 'gemini' };
            });
          });
        });
      });
    }

    function resolveTrackWhispers(albumBatchItems) {
      var albumTexts = albumBatchItems.map(function (it) { return it && it.text ? it.text : ''; }).filter(Boolean);
      return self._cacheGet(trackWhisperKey).then(function (cachedTrack) {
        if (cachedTrack && Array.isArray(cachedTrack.items)) {
          var filteredCached = [];
          for (var ci = 0; ci < cachedTrack.items.length; ci += 1) {
            var chk = inspectShowcaseWhisperCandidate(cachedTrack.items[ci], {
              isHebrewTrack: isHebrewTrack,
              trackTitle: norm.title,
              artistName: norm.artist,
              albumName: norm.album,
              defaultScope: 'track',
              hasReferenceContext: true,
              existingTexts: albumTexts.concat(filteredCached.map(function (x) { return x.text; })),
              seenItems: seenCombined
            });
            if (chk.kept) {
              filteredCached.push({ text: chk.text, scope: chk.scope, sourceHint: chk.sourceHint });
            }
          }
          return { items: filteredCached, decisions: [], fromCache: true, source: 'cache' };
        }

        return self._resolveTrackStoryReference(norm, {
          signal: signal,
          isHebrewTrack: isHebrewTrack,
          preResolvedTrackWiki: ctx.trackWiki || (ctx.anecdotes && ctx.anecdotes._resolvedTrackWiki) || null,
          credits: ctx.credits || null
        }).then(function (trackRefRes) {
          var trackWiki = trackRefRes.trackWiki;
          var wikiTrackRef = trackWiki && trackWiki.extract ? trackWiki.extract.slice(0, 1800) : '';
          var albumWikitextCtx = (trackRefRes.albumWikitextCtx && trackRefRes.albumWikitextCtx.validAlbumPage)
            ? trackRefRes.albumWikitextCtx
            : null;
          var albumTrackMentionText = albumWikitextCtx && albumWikitextCtx.trackMentionsText
            ? albumWikitextCtx.trackMentionsText.slice(0, 1200)
            : '';
          var albumFactsText = albumWikitextCtx && albumWikitextCtx.albumFactsText
            ? albumWikitextCtx.albumFactsText
            : '';
          var anecdoteTrackRef = buildAnecdotesReferenceLines(ctx.anecdotes);
          var creditTrackRef = trackRefRes.creditTrackRef || '';
          var hasTrackSpecificGround = Boolean(wikiTrackRef || albumTrackMentionText || anecdoteTrackRef);
          var hasRichTrackRef = hasTrackSpecificGround;
          var trackRef = [
            wikiTrackRef,
            albumTrackMentionText
              ? ('Parent Album Wikipedia Excerpt mentioning "' + norm.title + '" (' + (albumWikitextCtx.pageTitle || norm.album) + '):\n' + albumTrackMentionText)
              : '',
            albumFactsText,
            anecdoteTrackRef ? ('Resolved Track Stories:\n' + anecdoteTrackRef) : '',
            creditTrackRef ? ('Verified Track Credits: ' + creditTrackRef) : ''
          ].filter(Boolean).join('\n\n').slice(0, 2800);
          var avoidLines = uniqueStrings(
            albumTexts.concat(seenCombined.slice(0, 15).map(function (s) { return s.title || ''; }))
          ).filter(Boolean);
          var useGoogleSearchGrounding = Boolean(apis.enableGeminiSearchGrounding !== false && !hasTrackSpecificGround);

          var prompt = [
            'You are a music curator creating subtle 1-sentence ambient screen whispers for a pure showcase TV display.',
            (hasRichTrackRef
              ? 'Generate 1 to 3 verified, standalone 1-sentence anecdotes specifically about the song "'
              : 'Generate 0 to 3 verified, standalone 1-sentence anecdotes specifically about the song "') +
              norm.title + '" by "' + norm.artist + '"' + (norm.album ? (' (album "' + norm.album + '")') : '') +
              (hasRichTrackRef
                ? ' using the verified track context below.'
                : ' (return [] unless you have a verified, specific fact about THIS track; do NOT stretch session credits into album-wide filler).'),
            languageRule,
            'Strict Rules:',
            '- Each item MUST be 1 complete, self-contained sentence (45 to 170 characters) about THIS track: songwriting, lyrical inspiration, studio/arrangement detail, collaborator role, live legacy, or release/chart/reception story.',
            '- NEVER invent quotes, studio myths, or fake facts; ground claims in verified history or the reference context below and avoid repeating album-wide overview trivia.',
            '- NEVER guess or infer a song\'s title origin, namesake, or lyrical meaning from the title word alone (e.g., never assume a personal or Hebrew name refers to a biblical figure) or from general artist stereotypes; return [] if unsure.',
            '- NEVER attribute production or instruments to anyone contradicting Verified Album Facts or Verified Track Credits below.',
            '- NEVER turn bare performer/producer credits into generic album-level filler (e.g. "Musicians X and Y played on this album"); only cite a collaborator if there is a concrete story about THIS song.',
            '- NO clichés ("iconic", "classic"), NO dry release date/writer list boilerplate.',
            useGoogleSearchGrounding
              ? ('- Google Search Grounding is enabled: use Google Search to verify track-specific facts about "' + norm.title + '" by "' + norm.artist + '" before writing any whisper; return [] if search finds no reliable facts for THIS song.')
              : '',
            avoidLines.length > 0 ? ('- Do NOT repeat or overlap with these already-covered notes:\n' + avoidLines.slice(0, 12).map(function (l) { return '  * ' + l; }).join('\n')) : '',
            '- Return ONLY a JSON array of objects: { "text": "...", "scope": "track", "confidence": "high"|"medium"|"low", "sourceHint": "..." }.',
            trackRef ? ('\nVerified Track Reference Context:\n' + trackRef) : ''
          ].filter(Boolean).join('\n');

          var richWhisperTrackModel = typeof resolveGeminiModelForTier === 'function'
            ? resolveGeminiModelForTier(apis.geminiModel, 'rich')
            : apis.geminiModel;

          return self._callGemini(prompt, {
            responseMimeType: 'application/json',
            temperature: 0.3,
            tier: 'rich',
            googleSearchGrounding: useGoogleSearchGrounding,
            signal: signal
          }).then(function (gemRes) {
            if (!gemRes || !gemRes.ok) {
              var errFallback = extractTrackWhispersFromAnecdotes(ctx.anecdotes, albumTexts, seenCombined);
              if (errFallback.length > 0) {
                return { items: errFallback, decisions: [], fromCache: false, source: 'anecdotes' };
              }
              return { items: [], decisions: [], fromCache: false, source: 'error' };
            }
            var inspected = parseAndInspectBatch(gemRes.text, 'track', 3, albumTexts, seenCombined, Boolean(trackRef || gemRes.groundingChunksCount > 0));
            var emptySearchGrounding = Boolean(
              useGoogleSearchGrounding &&
              gemRes.hasGroundingMetadata &&
              Array.isArray(gemRes.webSearchQueries) &&
              gemRes.webSearchQueries.length > 0 &&
              gemRes.groundingChunksCount === 0
            );
            var finalItems = emptySearchGrounding ? [] : inspected.kept;
            if (emptySearchGrounding) {
              for (var dwi = 0; dwi < inspected.decisions.length; dwi += 1) {
                if (inspected.decisions[dwi] && inspected.decisions[dwi].kept) {
                  inspected.decisions[dwi].kept = false;
                  inspected.decisions[dwi].rejectReason = 'Rejected: Google Search ran with 0 grounding chunks';
                }
              }
            }
            var finalSource = 'gemini';
            if (finalItems.length === 0) {
              var fallbackItems = extractTrackWhispersFromAnecdotes(ctx.anecdotes, albumTexts, seenCombined);
              if (fallbackItems.length > 0) {
                finalItems = fallbackItems;
                finalSource = 'anecdotes';
              }
            }
            var toStore = {
              items: finalItems,
              modelLabel: gemRes.model || richWhisperTrackModel,
              savedAt: Date.now()
            };
            var trackWhisperTtl = typeof resolveRichGeminiCacheTtlDays === 'function'
              ? resolveRichGeminiCacheTtlDays(gemRes.model || richWhisperTrackModel, ttls.anecdotesTtlDays)
              : ttls.anecdotesTtlDays;
            return self._cacheSet(trackWhisperKey, toStore, trackWhisperTtl).then(function () {
              return { items: finalItems, decisions: inspected.decisions, fromCache: false, source: finalSource };
            });
          });
        });
      });
    }

    return resolveAlbumBatch().then(function (albumRes) {
      return resolveTrackWhispers(albumRes.items).then(function (trackRes) {
        var finalTrack = (trackRes.items || []).slice();
        var finalAlbum = albumRes.items || [];
        var existingAllTexts = finalTrack.concat(finalAlbum).map(function (it) { return it && it.text ? it.text : ''; }).filter(Boolean);
        var crossoverWhispers = extractCrossoverWhispers(ctx.crossovers, existingAllTexts, seenCombined);
        if (crossoverWhispers.length > 0) {
          finalTrack = finalTrack.concat(crossoverWhispers);
        }
        var combinedItems = finalTrack.concat(finalAlbum);
        self._logDecision('metadata.whispers', combinedItems.length > 0 ? 'resolved' : 'empty', {
          trackKept: finalTrack.length,
          crossoverKept: crossoverWhispers.length,
          albumKept: finalAlbum.length,
          trackSource: trackRes.source,
          albumSource: albumRes.source,
          trackFromCache: Boolean(trackRes.fromCache),
          albumFromCache: Boolean(albumRes.fromCache),
          trackDecisions: trackRes.decisions,
          albumDecisions: albumRes.decisions
        });
        return {
          trackItems: finalTrack,
          albumItems: finalAlbum,
          items: combinedItems,
          trackDecisions: trackRes.decisions,
          albumDecisions: albumRes.decisions,
          source: (trackRes.source === 'gemini' || albumRes.source === 'gemini') ? 'gemini' : (crossoverWhispers.length > 0 ? 'wikipedia' : 'none'),
          isAiGenerated: Boolean(trackRes.source === 'gemini' || albumRes.source === 'gemini')
        };
      });
    });
  };
  }

  var api = {
    attach: attach,
    extractTrackContextFromAlbumWikitext: extractTrackContextFromAlbumWikitext,
    selectCollaboratorCandidates: selectCollaboratorCandidates,
    inspectCollaboratorWikiSummary: inspectCollaboratorWikiSummary,
    isBandMemberBioForArtist: isBandMemberBioForArtist,
    sanitizeCrossoverSummary: sanitizeCrossoverSummary,
    isCreativeCrossoverRole: isCreativeCrossoverRole,
    inspectShowcaseWhisperCandidate: inspectShowcaseWhisperCandidate
  };

  if (root) {
    root.BluOSTV = root.BluOSTV || {};
    root.BluOSTV._MetadataStories = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
