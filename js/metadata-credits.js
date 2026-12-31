/**
 * @fileoverview Track & Album credits parsers, MusicBrainz recording scorer, and baseline builder.
 *
 * Responsibilities:
 * - Deterministic Wikipedia wikitext parsing (`parseWikipediaCredits`) across
 *   `{{Track listing}}` templates, song/album infoboxes, and `== Personnel ==` sections,
 *   including per-track number filtering (`(4)`, `(1, 4)`) and quoted song scoping (`on "Song"`).
 * - MusicBrainz recording candidate scoring (preferring original studio mixes over Atmos/5.1).
 * - `fetchCredits` 4-tier waterfall (Track Wiki Personnel -> MusicBrainz -> Track/Album Wiki -> Gemini).
 * - `fetchAlbumCreditsBaseline` & 1-shot builders (`buildAlbumBaselineFromWikiPage`,
 *   `buildAlbumBaselineFromMbRelease`) used by `AlbumSessionTracker.computeCreditsDelta`.
 *
 * Dependencies: `BluOSTV._MetadataUtils` (`js/metadata-utils.js`) and `BluOSTV._MetadataCatalog`.
 * Exports: `window.BluOSTV._MetadataCredits` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  var U = root.BluOSTV._MetadataUtils || (typeof require === 'function' ? require('./metadata-utils.js') : null);

  var AI_BADGE_TEXT = U.AI_BADGE_TEXT;
  var EDITION_KEYWORD_RE = U.EDITION_KEYWORD_RE;
  var getAlbumSessionHelper = U.getAlbumSessionHelper;
  var trimStr = U.trimStr;
  var containsHebrewScript = U.containsHebrewScript;
  var isPlaceholderArtist = U.isPlaceholderArtist;
  var isPlaceholderTitle = U.isPlaceholderTitle;
  var isNonTrackInput = U.isNonTrackInput;
  var normalizeKeyPart = U.normalizeKeyPart;
  var buildVersionedCacheKey = U.buildVersionedCacheKey;
  var escapeLucenePhrase = U.escapeLucenePhrase;
  var normalizeTrack = U.normalizeTrack;
  var extractApiSettings = U.extractApiSettings;
  var resolveGeminiModelForTier = U.resolveGeminiModelForTier;
  var extractCacheTtlDays = U.extractCacheTtlDays;
  var parseJsonSafely = U.parseJsonSafely;
  var stripWikiMarkup = U.stripWikiMarkup;
  var stripEditionSuffix = U.stripEditionSuffix;
  var buildSearchTitleVariants = U.buildSearchTitleVariants;
  var buildMediaWikiCandidates = U.buildMediaWikiCandidates;
  var normalizeTrackComparisonTitle = U.normalizeTrackComparisonTitle;
  var isDiscographyWikipediaTitle = U.isDiscographyWikipediaTitle;
  var foldLatinDiacritics = U.foldLatinDiacritics;

  function resolveExtractPlaylistAlbumRun() {
    if (root.BluOSTV && root.BluOSTV._MetadataCatalog && typeof root.BluOSTV._MetadataCatalog.extractPlaylistAlbumRun === 'function') {
      return root.BluOSTV._MetadataCatalog.extractPlaylistAlbumRun;
    }
    if (typeof require === 'function') {
      try {
        return require('./metadata-catalog.js').extractPlaylistAlbumRun;
      } catch (_err) {
        return null;
      }
    }
    return null;
  }

  // ============================================================================
  // 1. Role Classification & Collector
  // ============================================================================

  function titleCaseRole(str) {
    var s = trimStr(str).replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    return s.replace(/\b([a-z])/g, function (m) { return m.toUpperCase(); });
  }

  var EXCLUDED_BUSINESS_CREDIT_RE = /\b(?:digital\s+distribution|distribution|distributor|digital\s+marketing|marketing|publicity|public\s+relations|promotion|promotional|executive\s+producer|executive\s+production|co-?executive\s+producer|artist\s+management|management|manager|a\s*&\s*r|legal|business\s+affairs|licensing|booking|publishing|publisher|liner\s+notes|record\s+label)\b|^label$/i;
  var EXCLUDED_BUSINESS_HE_RE = /\u05D4\u05E4\u05E6\u05D4(?:\s+\u05D3\u05D9\u05D2\u05D9\u05D8\u05DC\u05D9\u05EA)?|\u05E9\u05D9\u05D5\u05D5\u05E7(?:\s+\u05D3\u05D9\u05D2\u05D9\u05D8\u05DC\u05D9)?|\u05D9\u05D7\u05E1\u05D9\s+\u05E6\u05D9\u05D1\u05D5\u05E8|\u05D9\u05D7"\u05E6|\u05D4\u05E4\u05E7\u05D4\s+\u05D1\u05E4\u05D5\u05E2\u05DC|\u05DE\u05E4\u05D9\u05E7\u05D4?\s+\u05D1\u05E4\u05D5\u05E2\u05DC|\u05D7\u05D1\u05E8\u05EA\s+\u05EA\u05E7\u05DC\u05D9\u05D8\u05D9\u05DD|\u05D9\u05D9\u05E6\u05D5\u05D2|\u05E0\u05D9\u05D4\u05D5\u05DC(?:\s+(?:\u05D0\u05D9\u05E9\u05D9|\u05D4\u05E4\u05E7\u05D4|\u05E4\u05E8\u05D5\u05D9\u05E7\u05D8|\u05E9\u05D9\u05D5\u05D5\u05E7|\u05DE\u05D3\u05D9\u05D4))?(?!\s+(?:\u05DE\u05D5\u05D6\u05D9\u05E7\u05DC\u05D9|\u05D0\u05D5\u05DE\u05E0\u05D5\u05EA\u05D9|\u05D0\u05DE\u05E0\u05D5\u05EA\u05D9))/;

  function isExcludedBusinessCreditRole(roleText) {
    var clean = trimStr(roleText).replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) {
      return false;
    }
    return EXCLUDED_BUSINESS_CREDIT_RE.test(clean) || EXCLUDED_BUSINESS_HE_RE.test(clean);
  }

  function classifyCreditCategory(roleText) {
    var lower = String(roleText || '').toLowerCase();
    if (/\b(composer|lyricist|writer|songwriter|librettist|translator|adaptor|lyrics|words)\b/.test(lower) ||
        /\u05DE\u05DC\u05D7\u05D9\u05DF|\u05DC\u05D7\u05DF|\u05DB\u05D5\u05EA\u05D1|\u05DE\u05D9\u05DC\u05D9\u05DD|\u05E4\u05D6\u05DE\u05D5\u05E0\u05D0\u05D9/.test(lower)) {
      return 'songwriting';
    }
    if (/\b(arranger|arrangement|orchestrator|orchestration)\b/.test(lower) ||
        /\u05E2\u05D9\u05D1\u05D5\u05D3|\u05DE\u05E2\u05D1\u05D3/.test(lower)) {
      return 'production';
    }
    if (/\b(instrument|vocal|vocals|singing|singer|performer|soloist|orchestra|choir|chorus|guitar|guitars|bass|drum|drums|piano|keyboard|keyboards|synth|synthesizer|synthesizers|violin|viola|cello|sax|saxophone|trumpet|trombone|flute|clarinet|oboe|sitar|mandolin|oud|bouzouki|darbuka|tabla|percussion|congas|bongos|tambourine|organ|harmonica|harp|banjo|ukulele|accordion|mellotron|glockenspiel|harpsichord|clavinet|rhodes|wurlitzer|theremin|strings|brass|horns|backing)\b/.test(lower) ||
        /\u05E9\u05D9\u05E8\u05D4|\u05E7\u05D5\u05DC\u05D5\u05EA|\u05D2\u05D9\u05D8\u05E8\u05D4|\u05D1\u05E1|\u05EA\u05D5\u05E4\u05D9\u05DD|\u05E4\u05E1\u05E0\u05EA\u05E8|\u05E7\u05DC\u05D9\u05D3\u05D9\u05DD|\u05E1\u05D9\u05E0\u05EA\u05D9\u05E1\u05D9\u05D9\u05D6\u05E8|\u05D5\u05D5\u05E8\u05DC\u05D9\u05E6\u05E8|\u05DB\u05D9\u05E0\u05D5\u05E8|\u05D7\u05DC\u05D9\u05DC|\u05DB\u05DC\u05D9 \u05D4\u05E7\u05E9\u05D4|\u05DB\u05DC\u05D9 \u05E7\u05E9\u05EA|\u05E1\u05D0\u05DE\u05E4\u05DC\u05D9\u05DD/.test(lower)) {
      return 'performers';
    }
    if (/\b(producer|co-producer|executive producer|engineer|recording|recorded|mix|mixing|mixed|mastering|mastered|editor|editing|programming|programmed|sound|balance|conductor|conducting|director|assistant)\b/.test(lower) ||
        /\u05DE\u05E4\u05D9\u05E7|\u05D4\u05E4\u05E7\u05D4|\u05D4\u05E7\u05DC\u05D8\u05D4|\u05DE\u05D9\u05E7\u05E1|\u05DE\u05D0\u05E1\u05D8\u05E8\u05D9\u05E0\u05D2|\u05D8\u05DB\u05E0\u05D0\u05D9|\u05E0\u05D9\u05E6\u05D5\u05D7|\u05EA\u05DB\u05E0\u05D5\u05EA/.test(lower)) {
      return 'production';
    }
    return 'other';
  }

  function createCreditsCollector() {
    var buckets = {
      songwriting: { list: [], map: Object.create(null) },
      performers: { list: [], map: Object.create(null) },
      production: { list: [], map: Object.create(null) },
      other: { list: [], map: Object.create(null) }
    };
    var trackScopedEntries = [];
    var trackScopedSet = Object.create(null);

    function add(category, name, role) {
      var cleanName = trimStr(name);
      var cleanRole = trimStr(role);
      if (!cleanName || !cleanRole) return;
      if (isExcludedBusinessCreditRole(cleanRole)) return;
      var cat = buckets[category] ? category : 'other';
      var bucket = buckets[cat];
      var key = normalizeKeyPart(cleanName);
      if (!key) return;
      if (!bucket.map[key]) {
        bucket.map[key] = { name: cleanName, roles: [] };
        bucket.list.push(bucket.map[key]);
      }
      var roleKey = normalizeKeyPart(cleanRole);
      var existing = bucket.map[key].roles;
      for (var i = 0; i < existing.length; i += 1) {
        if (normalizeKeyPart(existing[i]) === roleKey) {
          return;
        }
      }
      existing.push(cleanRole);
    }

    function addTrackScoped(name, role) {
      var pKey = normalizeKeyPart(name);
      var rKey = normalizeKeyPart(role);
      if (!pKey || !rKey) return;
      var combo = pKey + '::' + rKey;
      if (!trackScopedSet[combo]) {
        trackScopedSet[combo] = true;
        trackScopedEntries.push(combo);
      }
    }

    function totalCount() {
      return buckets.songwriting.list.length +
        buckets.performers.list.length +
        buckets.production.list.length +
        buckets.other.list.length;
    }

    function toResult(extra) {
      var base = {
        songwriting: buckets.songwriting.list,
        performers: buckets.performers.list,
        production: buckets.production.list,
        other: buckets.other.list
      };
      if (trackScopedEntries.length > 0) {
        base.trackScopedEntries = trackScopedEntries.slice();
      }
      return Object.assign(base, extra || {});
    }

    return { add: add, addTrackScoped: addTrackScoped, totalCount: totalCount, toResult: toResult };
  }

  // ============================================================================
  // 2. MusicBrainz Credit Formatters & Candidate Scoring
  // ============================================================================

  function formatMusicBrainzRole(relType, attributes) {
    var type = trimStr(relType).toLowerCase();
    var attrs = Array.isArray(attributes) ? attributes.map(trimStr).filter(Boolean) : [];
    if (!type) return [];

    if (type === 'instrument') {
      if (attrs.length > 0) {
        return attrs.map(titleCaseRole).filter(Boolean);
      }
      return ['Instrument'];
    }
    if (type === 'vocal') {
      if (attrs.length > 0) {
        return attrs.map(function (a) {
          var formatted = titleCaseRole(a);
          return /vocal/i.test(formatted) ? formatted : (formatted + ' Vocals');
        }).filter(Boolean);
      }
      return ['Vocals'];
    }
    if (type === 'mix') {
      return [attrs.length > 0 ? (attrs.map(titleCaseRole).join(' ') + ' Mixing') : 'Mixing'];
    }
    if (type === 'recording') {
      return [attrs.length > 0 ? (attrs.map(titleCaseRole).join(' ') + ' Recording') : 'Recording'];
    }
    if (type === 'mastering') {
      return [attrs.length > 0 ? (attrs.map(titleCaseRole).join(' ') + ' Mastering') : 'Mastering'];
    }
    if (type === 'engineer') {
      return [attrs.length > 0 ? (attrs.map(titleCaseRole).join(' ') + ' Engineer') : 'Engineer'];
    }
    if (type === 'instrument arranger' || type === 'vocal arranger') {
      var base = titleCaseRole(type);
      return [attrs.length > 0 ? (base + ' (' + attrs.map(titleCaseRole).join(', ') + ')') : base];
    }
    var label = titleCaseRole(type);
    if (attrs.length > 0) {
      label += ' (' + attrs.map(titleCaseRole).join(', ') + ')';
    }
    return label ? [label] : [];
  }

  function extractMusicBrainzCredits(recording, release) {
    var collector = createCreditsCollector();

    function ingestRelations(rels, forcedCategory) {
      var list = Array.isArray(rels) ? rels : [];
      for (var i = 0; i < list.length; i += 1) {
        var rel = list[i];
        if (!rel || typeof rel !== 'object') continue;
        if (rel['target-type'] === 'artist' && rel.artist && trimStr(rel.artist.name)) {
          var roles = formatMusicBrainzRole(rel.type, rel.attributes);
          for (var r = 0; r < roles.length; r += 1) {
            var cat = forcedCategory || classifyCreditCategory(rel.type + ' ' + roles[r]);
            collector.add(cat, rel['target-credit'] || rel.artist.name, roles[r]);
          }
        } else if (rel['target-type'] === 'work' && rel.work && Array.isArray(rel.work.relations)) {
          ingestRelations(rel.work.relations, 'songwriting');
        }
      }
    }

    if (recording && Array.isArray(recording.relations)) {
      ingestRelations(recording.relations, '');
    }
    if (release && Array.isArray(release.relations)) {
      ingestRelations(release.relations, '');
    }

    return collector;
  }

  function parseMusicBrainzDateSortKey(dateStr) {
    var s = trimStr(dateStr);
    if (!s) return 99999999;
    var m = s.match(/^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/);
    if (!m) return 99999999;
    var y = parseInt(m[1], 10);
    var mo = m[2] ? parseInt(m[2], 10) : 12;
    var d = m[3] ? parseInt(m[3], 10) : 31;
    return (y * 10000) + (mo * 100) + d;
  }

  function scoreMusicBrainzRecordingCandidate(rec, norm) {
    if (!rec || !rec.id) return -1;
    var score = typeof rec.score === 'number' ? Math.min(50, rec.score / 2) : 0;
    var disamb = String(rec.disambiguation || '').toLowerCase();
    var titleLower = String((norm && norm.title) || '').toLowerCase();
    var recTitleLower = String(rec.title || '').toLowerCase();
    var combinedMeta = disamb + ' ' + recTitleLower;

    if (/\blive\b|\bbootleg\b|\bconcert\b|\bfestival\b|\bdemo\b/.test(disamb) &&
        !/\blive\b|\bbootleg\b|\bconcert\b|\bfestival\b|\bdemo\b/.test(titleLower)) {
      score -= 45;
    }

    // Prioritize original studio mix / album version and deprioritize surround/spatial/alternate mixes
    var isOriginalStudio = /\boriginal(?:\s+(?:studio|album|stereo|mono|lp))?(?:\s+(?:mix|version|recording|master))?\b|\b(?:studio|album|lp)\s+(?:mix|version|recording)\b|\bstandard\s+(?:mix|version)\b/.test(disamb);
    var isSurroundMix = /\b(?:dolby\s*atmos|atmos|5\.1|7\.1|surround|spatial|binaural|quadraphonic|quad|immersive)\b/.test(combinedMeta) &&
      !/\b(?:dolby\s*atmos|atmos|5\.1|7\.1|surround|spatial|binaural|quadraphonic|quad|immersive)\b/.test(titleLower);
    var isAlternateMix = (
      /\b(?:remix|re-?mix|alt(?:ernate)?\s+mix|early\s+mix|rough\s+mix|instrumental|karaoke|a\s*capella|acapella|radio\s+edit|backing\s+track)\b/.test(disamb) ||
      /\b(?:19|20)\d{2}\s+(?:stereo\s+|mono\s+)?(?:mix|remix)\b/.test(disamb)
    ) && !/\b(?:remix|re-?mix|instrumental|karaoke|a\s*capella|acapella|radio\s+edit|backing\s+track)\b/.test(titleLower);

    if (isOriginalStudio && !isSurroundMix && !isAlternateMix) {
      score += 15;
    }
    if (isSurroundMix) {
      score -= 15;
    }
    if (isAlternateMix) {
      score -= 12;
    }

    if (norm.duration > 0 && typeof rec.length === 'number' && rec.length > 0) {
      var diffSec = Math.abs((rec.length / 1000) - norm.duration);
      if (diffSec <= 5) score += 30;
      else if (diffSec <= 15) score += 15;
      else if (diffSec > 45) score -= 20;
    }
    var releases = Array.isArray(rec.releases) ? rec.releases : [];
    var targetAlbumNorm = normalizeKeyPart(norm.album);
    var targetAlbumBaseNorm = normalizeKeyPart(stripEditionSuffix(norm.album));
    var matchedAlbumExact = false;
    var matchedAlbumBase = false;
    for (var i = 0; i < releases.length; i += 1) {
      var rawRelTitle = releases[i] && releases[i].title;
      var relTitle = normalizeKeyPart(rawRelTitle);
      if (targetAlbumNorm && relTitle === targetAlbumNorm) {
        matchedAlbumExact = true;
        break;
      }
      if (targetAlbumBaseNorm && normalizeKeyPart(stripEditionSuffix(rawRelTitle)) === targetAlbumBaseNorm) {
        matchedAlbumBase = true;
      }
    }
    if (matchedAlbumExact) {
      score += 35;
    } else if (matchedAlbumBase) {
      score += 20;
    }
    return score;
  }

  // ============================================================================
  // 3. Wikipedia Wikitext Parsers (Track Listing, Infobox & Personnel)
  // ============================================================================

  function splitCreditNames(rawValue) {
    var normalizedRaw = String(rawValue || '').replace(/\]\]\s*\u05D5\s*\[\[/g, ']], [[');
    var cleaned = stripWikiMarkup(normalizedRaw);
    var parts = cleaned.split(/[\n,*;•·]+/);
    var out = [];
    for (var i = 0; i < parts.length; i += 1) {
      var item = trimStr(parts[i].replace(/^\s*[-–—]\s*/, ''));
      if (!item || item.length < 2 || item.length > 80) continue;
      if (!/[a-z0-9\u0590-\u05FF]/i.test(item)) continue;
      if (/^(?:various|unknown|none|n\/a)$/i.test(item)) continue;
      out.push(item);
    }
    return out;
  }

  function isMusicCreditsWikitext(wikitext, pageTitle, norm) {
    var text = String(wikitext || '');
    if (!text) return false;
    var hasMusicTemplate = /\{\{\s*(?:infobox\s+(?:song|single|album|musical\s+composition)|סינגל|אלבום|שיר)/i.test(text);
    if (hasMusicTemplate) return true;
    var hasPersonnelHeading = /==\s*(?:personnel|credits|track\s+listing|צוות|משתתפים|קרדיטים|הפקה)\s*==/i.test(text);
    if (hasPersonnelHeading) return true;
    var combined = (String(pageTitle || '') + ' ' + text.slice(0, 1800)).toLowerCase();
    var hasMusicWord = /\b(song|single|album|band|musician|singer|composer|lyricist|producer|recorded)\b/.test(combined) ||
      /\u05E9\u05D9\u05E8|\u05D0\u05DC\u05D1\u05D5\u05DD|\u05D6\u05DE\u05E8|\u05DC\u05D4\u05E7\u05D4|\u05DE\u05DC\u05D7\u05D9\u05DF|\u05E4\u05D6\u05DE\u05D5\u05E0\u05D0\u05D9/.test(combined);
    var artistOk = !norm.artist || isPlaceholderArtist(norm.artist) || combined.indexOf(norm.artist.toLowerCase()) !== -1;
    return Boolean(hasMusicWord && artistOk);
  }

  /**
   * Splits a comma/semicolon-separated Wikipedia role string without breaking inside (...) or [...].
   */
  function splitCreditRoleParts(roleStr) {
    var str = trimStr(roleStr);
    if (!str) {
      return [];
    }
    var parts = [];
    var buf = '';
    var parenDepth = 0;
    var bracketDepth = 0;
    for (var i = 0; i < str.length; i += 1) {
      var ch = str.charAt(i);
      if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')' && parenDepth > 0) {
        parenDepth -= 1;
      } else if (ch === '[') {
        bracketDepth += 1;
      } else if (ch === ']' && bracketDepth > 0) {
        bracketDepth -= 1;
      }
      if ((ch === ',' || ch === ';') && parenDepth === 0 && bracketDepth === 0) {
        var piece = trimStr(buf);
        if (piece) parts.push(piece);
        buf = '';
      } else {
        buf += ch;
      }
    }
    var tail = trimStr(buf);
    if (tail) parts.push(tail);
    return parts;
  }

  /**
   * Extracts balanced {{Track listing ...}} template blocks from wikitext.
   */
  function extractTrackListingTemplates(wikitext) {
    var results = [];
    var text = String(wikitext || '');
    var re = /\{\{\s*(?:track\s*listing|tracklist|\u05E8\u05E9\u05D9\u05DE\u05EA\s+\u05E8\u05E6\u05D5\u05E2\u05D5\u05EA|\u05E8\u05E9\u05D9\u05DE\u05EA\s+\u05D4\u05E9\u05DE\u05E2\u05D4)(?=\s*(?:\r?\n|\||\}\}|$))/gi;
    var m;
    while ((m = re.exec(text)) !== null) {
      var start = m.index;
      var depth = 0;
      var end = -1;
      for (var i = start; i < text.length - 1; i += 1) {
        if (text.charAt(i) === '{' && text.charAt(i + 1) === '{') {
          depth += 1;
          i += 1;
        } else if (text.charAt(i) === '}' && text.charAt(i + 1) === '}') {
          depth -= 1;
          i += 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      if (end !== -1) {
        results.push(text.slice(start, end));
        re.lastIndex = end;
      }
    }
    return results;
  }

  function expandArtistSurnameShorthand(name, artistHint) {
    var candidate = trimStr(name);
    var artist = trimStr(artistHint);
    if (!candidate || !artist || /\s/.test(candidate) || candidate.length < 3 || candidate.indexOf('.') !== -1) {
      return candidate;
    }
    var artistWords = artist.split(/\s+/);
    if (artistWords.length >= 2 && artistWords[artistWords.length - 1].toLowerCase() === candidate.toLowerCase()) {
      return artist;
    }
    return candidate;
  }

  function expandUniqueSurnameShorthand(name, knownFullNames, artistHint) {
    var candidate = trimStr(name);
    if (!candidate || /\s/.test(candidate) || candidate.length < 3 || candidate.indexOf('.') !== -1) {
      return candidate;
    }
    var fromArtist = expandArtistSurnameShorthand(candidate, artistHint);
    if (fromArtist !== candidate) {
      return fromArtist;
    }
    var candLower = candidate.toLowerCase();
    var list = Array.isArray(knownFullNames) ? knownFullNames : [];
    var matchedFull = '';
    var seenFull = Object.create(null);
    for (var i = 0; i < list.length; i += 1) {
      var full = trimStr(list[i]);
      if (!full || !/\s/.test(full)) continue;
      var words = full.split(/\s+/);
      if (words.length >= 2 && words[words.length - 1].toLowerCase() === candLower) {
        var normFull = full.toLowerCase();
        if (!seenFull[normFull]) {
          seenFull[normFull] = true;
          if (matchedFull) {
            return candidate;
          }
          matchedFull = full;
        }
      }
    }
    return matchedFull || candidate;
  }

  function extractTrackListingPeople(rawVal, artistHint) {
    var cleaned = stripWikiMarkup(rawVal)
      .replace(/,?\s*\bexcept\s+(?:where|as)\s+noted\b\.?/gi, '')
      .replace(/^(?:all\s+)?(?:lyrics|music|writing|songs|tracks)(?:\s+(?:written|composed))?\s*(?:and\s+(?:composed|written)\s+)?by\s*:?\s*/gi, '')
      .replace(/\s+\b(?:and|&)\b\s+(?![Tt]he\b)/g, '\n');
    var names = splitCreditNames(cleaned);
    var out = [];
    for (var i = 0; i < names.length; i += 1) {
      var n = trimStr(names[i].replace(/\([^)]*\)/g, ' '));
      if (!n || n.length < 2) continue;
      if (/^(?:instrumental|traditional|public\s+domain|except\s+(?:where|as)\s+noted|see\s+notes?)$/i.test(n)) continue;
      out.push(expandArtistSurnameShorthand(n, artistHint));
    }
    return out;
  }

  function parseTrackListingTemplateData(tpl) {
    var inner = tpl.slice(2, -2);
    var masked = '';
    var braceDepth = 0;
    var bracketDepth = 0;
    for (var ci = 0; ci < inner.length; ci += 1) {
      var c = inner.charAt(ci);
      var nextC = inner.charAt(ci + 1);
      if (c === '{' && nextC === '{') {
        braceDepth += 1;
        masked += '  ';
        ci += 1;
        continue;
      }
      if (c === '}' && nextC === '}' && braceDepth > 0) {
        braceDepth -= 1;
        masked += '  ';
        ci += 1;
        continue;
      }
      if (c === '[' && nextC === '[') {
        bracketDepth += 1;
        masked += '[[';
        ci += 1;
        continue;
      }
      if (c === ']' && nextC === ']' && bracketDepth > 0) {
        bracketDepth -= 1;
        masked += ']]';
        ci += 1;
        continue;
      }
      if (braceDepth > 0) {
        masked += ' ';
      } else if (bracketDepth > 0 && c === '|') {
        // Avoid splitting [[Link|Label]] on parameter separator scan
        masked += '\u0000';
      } else {
        masked += c;
      }
    }

    var allFields = { writing: '', lyrics: '', music: '' };
    var tracksByNum = Object.create(null);
    var paramRegex = /(?:^|\n|\|)\s*([a-z0-9_\u0590-\u05FF][a-z0-9_\u0590-\u05FF ]*?)\s*=/gi;
    var matches = [];
    var pm;
    while ((pm = paramRegex.exec(masked)) !== null) {
      matches.push({ idx: pm.index + pm[0].length, key: trimStr(pm[1]).toLowerCase().replace(/\s+/g, ' ') });
    }
    var HEBREW_TRACK_FIELD_MAP = {
      '\u05E9\u05DD': 'title',
      '\u05DB\u05D5\u05EA\u05D1': 'writer',
      '\u05DE\u05D9\u05DC\u05D9\u05DD': 'lyrics',
      '\u05DC\u05D7\u05DF': 'music'
    };
    for (var mi = 0; mi < matches.length; mi += 1) {
      var valStart = matches[mi].idx;
      var restMasked = masked.slice(valStart);
      var nextBar = restMasked.indexOf('|');
      var valEnd = nextBar !== -1 ? (valStart + nextBar) : inner.length;
      var rawVal = trimStr(inner.slice(valStart, valEnd));
      var key = matches[mi].key;

      if ((key === 'all_writing' || key === '\u05D4\u05DB\u05DC \u05E0\u05DB\u05EA\u05D1' || key === '\u05DB\u05DC \u05D4\u05E9\u05D9\u05E8\u05D9\u05DD') && rawVal) {
        allFields.writing = rawVal;
      } else if ((key === 'all_lyrics' || key === '\u05DB\u05DC \u05D4\u05DE\u05D9\u05DC\u05D9\u05DD') && rawVal) {
        allFields.lyrics = rawVal;
      } else if ((key === 'all_music' || key === '\u05D4\u05DB\u05DC \u05D4\u05D5\u05DC\u05D7\u05DF' || key === '\u05DB\u05DC \u05D4\u05DC\u05D7\u05E0\u05D9\u05DD') && rawVal) {
        allFields.music = rawVal;
      } else {
        var tk = key.match(/^(title|writer|lyrics|music)(\d+)$/);
        var heTk = !tk ? key.match(/^(\u05E9\u05DD|\u05DB\u05D5\u05EA\u05D1|\u05DE\u05D9\u05DC\u05D9\u05DD|\u05DC\u05D7\u05DF)(\d+)$/) : null;
        var fieldKind = tk ? tk[1] : (heTk ? HEBREW_TRACK_FIELD_MAP[heTk[1]] : '');
        var fieldNum = tk ? tk[2] : (heTk ? heTk[2] : '');
        if (fieldKind && fieldNum) {
          var n = parseInt(fieldNum, 10);
          if (Number.isFinite(n) && n > 0) {
            if (!tracksByNum[n]) {
              tracksByNum[n] = { localNum: n, title: '', writer: '', lyrics: '', music: '' };
            }
            if (fieldKind === 'title') {
              var cleanedTitle = trimStr(stripWikiMarkup(rawVal).replace(/\s*\(\s*\)\s*/g, ''));
              if (cleanedTitle) tracksByNum[n].title = cleanedTitle;
            } else {
              tracksByNum[n][fieldKind] = rawVal;
            }
          }
        }
      }
    }

    var tracks = [];
    var keys = Object.keys(tracksByNum);
    for (var k = 0; k < keys.length; k += 1) {
      var item = tracksByNum[keys[k]];
      if (item && item.title) {
        tracks.push(item);
      }
    }
    tracks.sort(function (a, b) { return a.localNum - b.localNum; });
    return { all: allFields, tracks: tracks };
  }

  function resolveMatchedTrackListingSongwriting(matchedEntry) {
    if (!matchedEntry || !matchedEntry.songData) return [];
    var t = matchedEntry.songData;
    var all = matchedEntry.allFields || { writing: '', lyrics: '', music: '' };
    var out = [];

    var writerRaw = trimStr(t.writer) || (!trimStr(t.lyrics) && !trimStr(t.music) ? trimStr(all.writing) : '');
    if (writerRaw) {
      out.push({ role: 'Writer', raw: writerRaw });
    }
    var lyricsRaw = trimStr(t.lyrics) || (!trimStr(t.writer) ? trimStr(all.lyrics) : '');
    if (lyricsRaw) {
      out.push({ role: 'Lyricist', raw: lyricsRaw });
    }
    var musicRaw = trimStr(t.music) || (!trimStr(t.writer) ? trimStr(all.music) : '');
    if (musicRaw) {
      out.push({ role: 'Composer', raw: musicRaw });
    }
    return out;
  }

  function extractWikitextTrackListingEntries(wikitext) {
    var text = String(wikitext || '').replace(/<!--[\s\S]*?-->/g, '');
    var entries = [];
    var templates = extractTrackListingTemplates(text);
    var cumulativeOffset = 0;

    for (var ti = 0; ti < templates.length; ti += 1) {
      var parsedTpl = parseTrackListingTemplateData(templates[ti]);
      var maxLocal = 0;
      for (var pi = 0; pi < parsedTpl.tracks.length; pi += 1) {
        var pItem = parsedTpl.tracks[pi];
        if (pItem.localNum > maxLocal) maxLocal = pItem.localNum;
        entries.push({
          num: cumulativeOffset + pItem.localNum,
          title: pItem.title,
          songData: pItem,
          allFields: parsedTpl.all
        });
      }
      cumulativeOffset += maxLocal;
    }

    // Fallback: numbered/ordered lines (# or 1.) inside == Track listing == if no template found
    if (entries.length === 0) {
      var listSecMatch = text.match(/==+\s*(?:Track\s*listing|Tracklist|\u05E8\u05E9\u05D9\u05DE\u05EA\s+\u05E8\u05E6\u05D5\u05E2\u05D5\u05EA|\u05E8\u05E9\u05D9\u05DE\u05EA\s+\u05D4\u05E9\u05D9\u05E8\u05D9\u05DD|\u05E8\u05E9\u05D9\u05DE\u05EA\s+\u05E9\u05D9\u05E8\u05D9\u05DD)\s*==+([\s\S]*?)(?=\n==[^=]|$)/i);
      if (listSecMatch && listSecMatch[1]) {
        var lines = listSecMatch[1].split(/\r?\n/);
        var runningNum = 0;
        for (var li = 0; li < lines.length; li += 1) {
          var line = trimStr(lines[li]);
          var ordMatch = line.match(/^(?:#+|\d+\.)\s+(.+)$/);
          if (!ordMatch) continue;
          runningNum += 1;
          var cleanedOrd = trimStr(stripWikiMarkup(ordMatch[1]))
            .replace(/\s*\(?\d{1,2}:\d{2}\)?\s*$/, '')
            .replace(/\s*(?:\u2013|\u2014|-)\s*\d{1,2}:\d{2}\s*$/, '')
            .replace(/^["'\u201C\u201D]+|["'\u201C\u201D]+$/g, '');
          if (cleanedOrd) {
            entries.push({ num: runningNum, title: trimStr(cleanedOrd), songData: null, allFields: null });
          }
        }
      }
    }

    return entries;
  }

  function analyzeWikitextTrackListing(wikitext, rawTrackTitle) {
    var rawTarget = trimStr(rawTrackTitle);
    var strippedTarget = stripEditionSuffix(rawTarget);
    var normExact = normalizeTrackComparisonTitle(rawTarget);
    var normStripped = normalizeTrackComparisonTitle(strippedTarget);
    var searchedTitles = [];
    if (rawTarget) searchedTitles.push(rawTarget);
    if (strippedTarget && strippedTarget !== rawTarget) searchedTitles.push(strippedTarget);

    var baseDiag = {
      trackMatchStatus: 'not_applicable_no_title',
      matchedTrackNumber: null,
      listingCount: 0,
      listingSample: [],
      searchedTitles: searchedTitles,
      matchingTrackNumbers: [],
      reason: ''
    };

    if (!normExact && !normStripped) {
      baseDiag.reason = 'No track title provided for comparison';
      return { diag: baseDiag, matchedSongwriting: [] };
    }

    var entries = extractWikitextTrackListingEntries(wikitext);

    baseDiag.listingCount = entries.length;
    baseDiag.listingSample = entries.slice(0, 5).map(function (e) {
      return { num: e.num, title: e.title };
    });

    if (entries.length === 0) {
      baseDiag.trackMatchStatus = 'no_track_listing_found';
      baseDiag.reason = 'No {{Track listing}} template or numbered tracklist found on Wikipedia page';
      return { diag: baseDiag, matchedSongwriting: [] };
    }

    var exactMatches = [];
    var baseMatches = [];
    for (var ei = 0; ei < entries.length; ei += 1) {
      var ent = entries[ei];
      var normEntry = normalizeTrackComparisonTitle(ent.title);
      var normEntryBase = normalizeTrackComparisonTitle(stripEditionSuffix(ent.title));
      if (!normEntry) continue;
      if (normExact && normEntry === normExact) {
        exactMatches.push(ent.num);
      } else if (
        (normStripped && (normEntry === normStripped || normEntryBase === normStripped)) ||
        (normExact && normEntryBase === normExact)
      ) {
        baseMatches.push(ent.num);
      }
    }

    function uniqueNums(arr) {
      var out = [];
      for (var u = 0; u < arr.length; u += 1) {
        if (out.indexOf(arr[u]) === -1) out.push(arr[u]);
      }
      return out;
    }

    var exactUnique = uniqueNums(exactMatches);
    var baseUnique = uniqueNums(baseMatches);
    var combinedUnique = exactUnique.length > 0 ? exactUnique : baseUnique;
    baseDiag.matchingTrackNumbers = combinedUnique;

    if (combinedUnique.length === 1) {
      baseDiag.trackMatchStatus = 'matched';
      baseDiag.matchedTrackNumber = combinedUnique[0];
      baseDiag.reason = exactUnique.length === 1
        ? ('Exact tracklist title match at track ' + combinedUnique[0])
        : ('Base tracklist title match at track ' + combinedUnique[0]);
      var matchedEntry = null;
      for (var mj = 0; mj < entries.length; mj += 1) {
        if (entries[mj].num === combinedUnique[0]) {
          matchedEntry = entries[mj];
          break;
        }
      }
      return {
        diag: baseDiag,
        matchedSongwriting: resolveMatchedTrackListingSongwriting(matchedEntry)
      };
    }

    if (combinedUnique.length > 1) {
      baseDiag.trackMatchStatus = 'ambiguous_multiple_matches';
      baseDiag.reason = 'Track title matched multiple positions (' + combinedUnique.join(', ') + ') in track listing';
      return { diag: baseDiag, matchedSongwriting: [] };
    }

    baseDiag.trackMatchStatus = 'track_not_found_in_listing';
    baseDiag.reason = 'Track title did not match any entry in the Wikipedia track listing';
    return { diag: baseDiag, matchedSongwriting: [] };
  }

  /**
   * Parses a parenthetical like "(4)", "(1, 4)", "(tracks 2–5)", or "(all tracks)".
   * Returns null for non-track text such as "(1996)", "(acoustic)", or "(12-string)".
   */
  function parseTrackSpecInner(innerText) {
    var raw = trimStr(innerText);
    if (!raw) return null;
    if (/\bexcept\b/i.test(raw)) {
      return null;
    }
    if (/^(?:all(?:\s+tracks)?|album(?:\s+wide)?|throughout)$/i.test(raw)) {
      return {
        isAllTracks: true,
        numbers: [],
        ranges: [],
        rawNumbersText: '',
        alreadyLabeledTrack: true
      };
    }

    var alreadyLabeled = /^(?:on\s+)?tracks?\b/i.test(raw);
    var cleaned = trimStr(raw.replace(/^(?:on\s+)?tracks?\s*[:#]?\s*/i, ''));
    if (!cleaned) return null;

    var specRe = /^\d{1,3}(?:\s*[-–—]\s*\d{1,3})?(?:\s*(?:,|&|\band\b|\/)\s*\d{1,3}(?:\s*[-–—]\s*\d{1,3})?)*$/i;
    if (!specRe.test(cleaned)) {
      return null;
    }

    var tokens = cleaned.split(/\s*(?:,|&|\band\b|\/)\s*/i);
    var numbers = [];
    var ranges = [];
    for (var i = 0; i < tokens.length; i += 1) {
      var tok = trimStr(tokens[i]);
      if (!tok) continue;
      var rangeMatch = tok.match(/^(\d{1,3})\s*[-–—]\s*(\d{1,3})$/);
      if (rangeMatch) {
        var a = parseInt(rangeMatch[1], 10);
        var b = parseInt(rangeMatch[2], 10);
        if (a < 1 || a > 150 || b < 1 || b > 150 || b < a || (b - a) > 60) {
          return null;
        }
        ranges.push([a, b]);
      } else {
        var n = parseInt(tok, 10);
        if (!Number.isFinite(n) || n < 1 || n > 150) {
          return null;
        }
        numbers.push(n);
      }
    }

    if (numbers.length === 0 && ranges.length === 0) {
      return null;
    }

    var isMultiple = (numbers.length + ranges.length) > 1 || ranges.length > 0;
    return {
      isAllTracks: false,
      numbers: numbers,
      ranges: ranges,
      rawNumbersText: cleaned.replace(/\s*,\s*/g, ', ').replace(/\s*[-–—]\s*/g, '–'),
      isMultiple: isMultiple,
      alreadyLabeledTrack: alreadyLabeled
    };
  }

  function trackSpecContainsNumber(spec, targetNum) {
    if (!spec) return true;
    if (spec.isAllTracks) return true;
    for (var i = 0; i < spec.numbers.length; i += 1) {
      if (spec.numbers[i] === targetNum) return true;
    }
    for (var r = 0; r < spec.ranges.length; r += 1) {
      if (targetNum >= spec.ranges[r][0] && targetNum <= spec.ranges[r][1]) return true;
    }
    return false;
  }

  function extractQuotedTrackTitleClause(roleText) {
    var src = String(roleText || '');
    var m = src.match(/(^|[\s(\[])(\b(?:on|for)\s+(?:tracks?\s+)?(["\u201C][^"\u201D]{1,120}["\u201D](?:\s*(?:,|&|\band\b|\/)\s*["\u201C][^"\u201D]{1,120}["\u201D])*))/i);
    if (!m) return null;
    var lead = m[1] || '';
    var clauseBody = m[2] || '';
    var quotesText = m[3] || '';
    var startIndex = m.index + lead.length;
    var endIndex = startIndex + clauseBody.length;
    if (lead === '(' || lead === '[') {
      var expectedClose = lead === '(' ? ')' : ']';
      var closeMatch = src.slice(endIndex).match(/^\s*([)\]])/);
      if (closeMatch && closeMatch[1] === expectedClose) {
        startIndex = m.index;
        endIndex += closeMatch[0].length;
      }
    }
    var before = src.slice(0, startIndex);
    if (/\bexcept\b/i.test(before)) {
      return null;
    }
    var titles = [];
    var qRe = /["\u201C]([^"\u201D]{1,120})["\u201D]/g;
    var qm;
    while ((qm = qRe.exec(quotesText)) !== null) {
      var candidate = trimStr(qm[1]);
      if (candidate) {
        titles.push(candidate);
      }
    }
    if (titles.length === 0) return null;
    return {
      fullClause: src.slice(startIndex, endIndex),
      matchIndex: startIndex,
      titles: titles
    };
  }

  function quotedTrackTitlesMatchTarget(titles, targetTrackTitle) {
    var rawTarget = trimStr(targetTrackTitle);
    var normTargetExact = normalizeTrackComparisonTitle(rawTarget);
    var normTargetBase = normalizeTrackComparisonTitle(stripEditionSuffix(rawTarget));
    if (!normTargetExact && !normTargetBase) {
      return false;
    }
    for (var i = 0; i < titles.length; i += 1) {
      var candExact = normalizeTrackComparisonTitle(titles[i]);
      var candBase = normalizeTrackComparisonTitle(stripEditionSuffix(titles[i]));
      if (!candExact && !candBase) continue;
      if (normTargetExact && (candExact === normTargetExact || candBase === normTargetExact)) {
        return true;
      }
      if (normTargetBase && (candExact === normTargetBase || candBase === normTargetBase)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Evaluates one role chip string against matchedTrackNumber (and optional targetTrackTitle):
   * - If matchedTrackNumber is known: filters out roles for other tracks and strips matched "(4)".
   * - If unmatched (Option A): rewrites bare "(4)" / "(1, 4)" clearly as "(track 4)" / "(tracks 1, 4)".
   * - If no numeric "(N)" spec is present and targetTrackTitle is given: filters quoted 'on "Song"' clauses.
   */
  function formatAndFilterRoleForTrack(roleText, matchedTrackNumber, targetTrackTitle) {
    var text = trimStr(roleText);
    if (!text) return { keep: false, text: '', trackScoped: false };

    var specs = [];
    var trackScoped = false;
    var rewritten = text.replace(/\(([^()]+)\)/g, function (full, inner) {
      var parsed = parseTrackSpecInner(inner);
      if (!parsed) {
        return full;
      }
      specs.push(parsed);
      if (typeof matchedTrackNumber === 'number') {
        if (!parsed.isAllTracks) {
          trackScoped = true;
        }
        // Strip redundant track-number annotation once verified for this track
        return '';
      }
      if (parsed.isAllTracks) {
        return full;
      }
      if (parsed.alreadyLabeledTrack) {
        return full;
      }
      var prefix = parsed.isMultiple ? 'tracks ' : 'track ';
      return '(' + prefix + parsed.rawNumbersText + ')';
    });

    rewritten = trimStr(rewritten.replace(/\s+/g, ' '));
    if (!rewritten) {
      return { keep: false, text: '', trackScoped: false };
    }

    if (typeof matchedTrackNumber === 'number' && specs.length > 0) {
      for (var i = 0; i < specs.length; i += 1) {
        if (!trackSpecContainsNumber(specs[i], matchedTrackNumber)) {
          return { keep: false, text: '', trackScoped: false };
        }
      }
    }

    var targetTitle = trimStr(targetTrackTitle);
    if (specs.length === 0 && targetTitle) {
      var quotedClause = extractQuotedTrackTitleClause(rewritten);
      if (quotedClause) {
        if (!quotedTrackTitlesMatchTarget(quotedClause.titles, targetTitle)) {
          return { keep: false, text: '', trackScoped: false };
        }
        trackScoped = true;
        var strippedQuoted = trimStr(
          (rewritten.slice(0, quotedClause.matchIndex) + ' ' + rewritten.slice(quotedClause.matchIndex + quotedClause.fullClause.length))
            .replace(/\(\s*\)/g, '')
            .replace(/\(\s*[,;:]\s*/g, '(')
            .replace(/\s+([)\]])/g, '$1')
            .replace(/\s+/g, ' ')
        );
        if (!strippedQuoted) {
          return { keep: false, text: '', trackScoped: false };
        }
        rewritten = strippedQuoted;
      }
    }

    return { keep: true, text: rewritten, trackScoped: trackScoped };
  }

  function escapeRegexLiteral(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function normalizeArtistMatchText(str) {
    return foldLatinDiacritics(trimStr(str)).toLowerCase();
  }

  function containsWholeWordPhrase(haystack, needle) {
    var h = normalizeArtistMatchText(haystack);
    var n = normalizeArtistMatchText(needle);
    if (!h || !n) {
      return false;
    }
    var re = new RegExp('(?:^|[^a-z0-9\\u0590-\\u05ff])' + escapeRegexLiteral(n) + '(?=$|[^a-z0-9\\u0590-\\u05ff])', 'i');
    return re.test(h);
  }

  function splitArtistCollabSegments(artistName) {
    var raw = trimStr(artistName);
    if (!raw) {
      return [];
    }
    return raw
      .split(/\s*(?:\/|;|,|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bwith\b|\band\b|&)\s*/i)
      .map(function (seg) { return trimStr(seg); })
      .filter(function (seg) { return seg.length >= 2; });
  }

  function tokenizeArtistName(name) {
    var clean = normalizeArtistMatchText(name);
    if (!clean) {
      return [];
    }
    var all = clean.split(/[^a-z0-9\u0590-\u05FF]+/).filter(Boolean);
    var longTokens = all.filter(function (t) { return t.length >= 3; });
    if (longTokens.length > 0) {
      return longTokens;
    }
    return all.filter(function (t) { return t.length >= 2; });
  }

  function buildArtistMatcher(artistName) {
    var cleanArtist = normalizeArtistMatchText(artistName);
    var tokens = tokenizeArtistName(artistName);
    var collabSegments = splitArtistCollabSegments(artistName);
    var segmentSpecs = collabSegments.length > 1
      ? collabSegments.map(function (seg) {
          return {
            clean: normalizeArtistMatchText(seg),
            tokens: tokenizeArtistName(seg)
          };
        })
      : [];

    function matchesPhraseAndAllTokens(rawStr, targetClean, targetTokens) {
      var s = normalizeArtistMatchText(rawStr);
      if (!s || !targetClean) return false;
      if (containsWholeWordPhrase(s, targetClean)) return true;
      if (targetTokens.length === 0) return false;
      for (var i = 0; i < targetTokens.length; i += 1) {
        if (!containsWholeWordPhrase(s, targetTokens[i])) return false;
      }
      return true;
    }

    return {
      cleanArtist: cleanArtist,
      tokens: tokens,
      matchesLoose: function (str) {
        var s = normalizeArtistMatchText(str);
        if (!s || !cleanArtist) return false;
        if (containsWholeWordPhrase(s, cleanArtist)) return true;
        for (var i = 0; i < tokens.length; i += 1) {
          if (containsWholeWordPhrase(s, tokens[i])) return true;
        }
        return false;
      },
      matchesStrict: function (str) {
        return matchesPhraseAndAllTokens(str, cleanArtist, tokens);
      },
      matchesInfoboxArtist: function (str) {
        if (matchesPhraseAndAllTokens(str, cleanArtist, tokens)) {
          return true;
        }
        for (var i = 0; i < segmentSpecs.length; i += 1) {
          if (matchesPhraseAndAllTokens(str, segmentSpecs[i].clean, segmentSpecs[i].tokens)) {
            return true;
          }
        }
        return false;
      }
    };
  }

  function extractWikitextArtistFields(wikitext) {
    var fields = [];
    var re = /^\s*\|\s*(?:artist|אמן|מבצע)\s*=\s*([^\n]+)/gim;
    var m;
    while ((m = re.exec(String(wikitext || ''))) !== null) {
      var val = trimStr(stripWikiMarkup(m[1]));
      if (val) {
        fields.push({ value: val, index: m.index });
      }
    }
    return fields;
  }

  function findArtistMatchingSection(wikitext, matcher) {
    var text = String(wikitext || '');
    var headingRe = /^(={2,5})\s*([^=\n]+?)\s*\1\s*$/gm;
    var bestMatch = null;
    var m;
    while ((m = headingRe.exec(text)) !== null) {
      var level = m[1].length;
      var headingTitle = trimStr(stripWikiMarkup(m[2]));
      if (!matcher.matchesStrict(headingTitle)) continue;
      if (!bestMatch || level < bestMatch.level) {
        bestMatch = { index: m.index, endOfHeading: m.index + m[0].length, level: level };
        if (level === 2) break;
      }
    }
    if (!bestMatch) return null;
    var after = text.slice(bestMatch.endOfHeading);
    var stopRe = new RegExp('\\r?\\n={1,' + bestMatch.level + '}[^=]');
    var stopMatch = after.match(stopRe);
    var endIndex = stopMatch ? (bestMatch.endOfHeading + stopMatch.index) : text.length;
    return text.slice(bestMatch.index, endIndex);
  }

  /**
   * When a song page opens with another artist's infobox (e.g. original recording vs cover version),
   * narrows wikitext to the target artist's section or infobox so original-artist credits do not leak.
   */
  function scopeWikitextToArtist(wikitext, artistName) {
    var text = String(wikitext || '');
    if (!text || !artistName || isPlaceholderArtist(artistName)) {
      return text;
    }
    var matcher = buildArtistMatcher(artistName);
    var artistFields = extractWikitextArtistFields(text);
    if (artistFields.length === 0 || matcher.matchesInfoboxArtist(artistFields[0].value)) {
      return text;
    }
    var sectionSlice = findArtistMatchingSection(text, matcher);
    if (sectionSlice) {
      return sectionSlice;
    }
    for (var i = 1; i < artistFields.length; i += 1) {
      if (matcher.matchesInfoboxArtist(artistFields[i].value)) {
        var before = text.slice(0, artistFields[i].index);
        var boxStart = before.lastIndexOf('{{');
        var startIdx = boxStart !== -1 ? boxStart : artistFields[i].index;
        var rest = text.slice(startIdx);
        var nextSec = rest.match(/\r?\n==[^=]/);
        return nextSec ? rest.slice(0, nextSec.index) : rest;
      }
    }
    return '';
  }

  function parseWikipediaCredits(wikitext, options) {
    var opts = options || {};
    var collector = createCreditsCollector();
    var unfilteredCollector = createCreditsCollector();
    var rawText = String(wikitext || '').replace(/<!--[\s\S]*?-->/g, '');
    var text = scopeWikitextToArtist(rawText, opts.artistName);
    var matchedMethods = [];

    var trackListingAnalysis = opts.trackTitle
      ? analyzeWikitextTrackListing(text, opts.trackTitle)
      : {
          diag: {
            trackMatchStatus: 'not_applicable_no_title',
            matchedTrackNumber: null,
            listingCount: 0,
            listingSample: [],
            searchedTitles: [],
            matchingTrackNumbers: [],
            reason: 'Track title omitted'
          },
          matchedSongwriting: []
        };
    var trackMatch = trackListingAnalysis.diag;
    var matchedNum = (trackMatch.trackMatchStatus === 'matched' && typeof trackMatch.matchedTrackNumber === 'number')
      ? trackMatch.matchedTrackNumber
      : null;

    var matchedTrackSongwriting = trackListingAnalysis.matchedSongwriting || [];
    for (var tsi = 0; tsi < matchedTrackSongwriting.length; tsi += 1) {
      var swEntry = matchedTrackSongwriting[tsi];
      var swPeople = extractTrackListingPeople(swEntry.raw, opts.artistName || '');
      for (var swp = 0; swp < swPeople.length; swp += 1) {
        collector.add('songwriting', swPeople[swp], swEntry.role);
        unfilteredCollector.add('songwriting', swPeople[swp], swEntry.role);
      }
      if (swPeople.length > 0 && matchedMethods.indexOf('track_listing') === -1) {
        matchedMethods.push('track_listing');
      }
    }

    var fieldMappings = [
      { keys: ['lyricist', 'lyrics', 'פזמונאי', 'כותב', 'מילים', 'מחבר'], role: 'Lyricist', category: 'songwriting' },
      { keys: ['composer', 'music', 'מלחין', 'לחן'], role: 'Composer', category: 'songwriting' },
      { keys: ['writer', 'songwriter'], role: 'Writer', category: 'songwriting' },
      { keys: ['arranger', 'עיבוד', 'מעבד'], role: 'Arranger', category: 'production' },
      { keys: ['producer', 'מפיק', 'הפקה'], role: 'Producer', category: 'production' }
    ];

    var knownFullNames = [];
    if (opts.artistName && /\s/.test(trimStr(opts.artistName))) {
      knownFullNames.push(trimStr(opts.artistName));
    }
    var pendingInfoboxEntries = [];

    var infoboxMatch = text.match(/\{\{\s*(?:infobox\s+(?:song|single|album)|סינגל|אלבום|שיר)[\s\S]*?\n\}\}/i);
    if (infoboxMatch) {
      var box = infoboxMatch[0];
      var lines = box.split(/\r?\n/);
      var currentField = '';
      var currentVal = [];

      function flushInfoboxField() {
        if (!currentField) return;
        var valStr = currentVal.join('\n');
        for (var m = 0; m < fieldMappings.length; m += 1) {
          if (fieldMappings[m].keys.indexOf(currentField) !== -1) {
            var names = splitCreditNames(valStr);
            for (var n = 0; n < names.length; n += 1) {
              if (/\s/.test(names[n])) {
                knownFullNames.push(names[n]);
              }
              pendingInfoboxEntries.push({
                category: fieldMappings[m].category,
                name: names[n],
                role: fieldMappings[m].role
              });
            }
            if (names.length > 0 && matchedMethods.indexOf('infobox') === -1) {
              matchedMethods.push('infobox');
            }
            break;
          }
        }
      }

      for (var li = 0; li < lines.length; li += 1) {
        if (/^\s*\}\}\s*$/.test(lines[li])) {
          break;
        }
        var fieldMatch = lines[li].match(/^\s*\|\s*([^=\n|]+?)\s*=\s*(.*)$/);
        if (fieldMatch) {
          flushInfoboxField();
          currentField = trimStr(fieldMatch[1]).toLowerCase();
          currentVal = [fieldMatch[2]];
        } else if (currentField) {
          currentVal.push(lines[li]);
        }
      }
      flushInfoboxField();
    }

    var filteredOutRolesCount = 0;
    var personnelSectionBody = '';
    var personnelHeadingMatch = text.match(/(?:^|\r?\n)(={2,})\s*(?:Personnel|Credits|צוות|משתתפים|קרדיטים|נגנים ושותפים)\s*=+/i);
    if (personnelHeadingMatch) {
      var pLevel = personnelHeadingMatch[1].length;
      var pBodyStart = personnelHeadingMatch.index + personnelHeadingMatch[0].length;
      var pAfter = text.slice(pBodyStart);
      var pStopMatch = pAfter.match(new RegExp('\\r?\\n={1,' + pLevel + '}[^=]'));
      personnelSectionBody = pStopMatch ? pAfter.slice(0, pStopMatch.index) : pAfter;
    }
    if (personnelSectionBody) {
      var pScanLines = personnelSectionBody.split(/\r?\n/);
      for (var psi = 0; psi < pScanLines.length; psi += 1) {
        var rawScanLine = trimStr(pScanLines[psi]);
        if (!/^\*+/.test(rawScanLine)) continue;
        var cleanScanLine = trimStr(stripWikiMarkup(rawScanLine.replace(/^\*+\s*/, '')));
        var sepScanMatch = cleanScanLine.match(/^(.+?)\s+(?:\u2013|\u2014|-|:)\s+(.+)$/);
        if (sepScanMatch) {
          var scanPerson = trimStr(sepScanMatch[1]);
          if (scanPerson && scanPerson.length <= 70 && /\s/.test(scanPerson)) {
            knownFullNames.push(scanPerson);
          }
        }
      }
    }
    for (var pii = 0; pii < pendingInfoboxEntries.length; pii += 1) {
      var ibEntry = pendingInfoboxEntries[pii];
      var resolvedIbName = expandUniqueSurnameShorthand(ibEntry.name, knownFullNames, opts.artistName || '');
      collector.add(ibEntry.category, resolvedIbName, ibEntry.role);
      unfilteredCollector.add(ibEntry.category, resolvedIbName, ibEntry.role);
    }
    if (personnelSectionBody) {
      var pLines = personnelSectionBody.split(/\r?\n/);
      for (var pi = 0; pi < pLines.length; pi += 1) {
        var rawLine = trimStr(pLines[pi]);
        if (!/^\*+/.test(rawLine)) continue;
        var cleanLine = trimStr(stripWikiMarkup(rawLine.replace(/^\*+\s*/, '')));
        if (!cleanLine) continue;
        var sepMatch = cleanLine.match(/^(.+?)\s+(?:\u2013|\u2014|-|:)\s+(.+)$/);
        if (!sepMatch) continue;
        var personName = trimStr(sepMatch[1]);
        var roleStr = trimStr(sepMatch[2]);
        if (!personName || !roleStr || personName.length > 70) continue;
        var roleParts = splitCreditRoleParts(roleStr);
        var addedAnyForLine = false;
        var targetTitle = trimStr(opts.trackTitle);
        for (var rp = 0; rp < roleParts.length; rp += 1) {
          var rawRoleText = roleParts[rp];
          var optionARole = formatAndFilterRoleForTrack(rawRoleText, null);
          if (optionARole.keep) {
            unfilteredCollector.add(classifyCreditCategory(optionARole.text), personName, optionARole.text);
          }
          if (matchedNum !== null || targetTitle) {
            var filteredRole = formatAndFilterRoleForTrack(rawRoleText, matchedNum, targetTitle);
            if (filteredRole.keep) {
              collector.add(classifyCreditCategory(filteredRole.text), personName, filteredRole.text);
              if (filteredRole.trackScoped) {
                collector.addTrackScoped(personName, filteredRole.text);
              }
              addedAnyForLine = true;
            } else {
              filteredOutRolesCount += 1;
            }
          } else if (optionARole.keep) {
            collector.add(classifyCreditCategory(optionARole.text), personName, optionARole.text);
            addedAnyForLine = true;
          }
        }
        if ((addedAnyForLine || ((matchedNum !== null || targetTitle) && roleParts.length > 0)) && matchedMethods.indexOf('personnel') === -1) {
          matchedMethods.push('personnel');
        }
      }
    }

    var finalCollector = collector;
    if (matchedNum !== null && collector.totalCount() === 0 && unfilteredCollector.totalCount() > 0) {
      finalCollector = unfilteredCollector;
      trackMatch.trackMatchStatus = 'zero_results_safety_fallback';
      trackMatch.reason = 'Filtering for track ' + matchedNum + ' left 0 credits; fell back to unfiltered album credits';
    }
    trackMatch.filteredOutRolesCount = filteredOutRolesCount;

    return {
      collector: finalCollector,
      matchedMethods: matchedMethods,
      trackMatch: trackMatch
    };
  }

  function extractRelevantCreditWikitext(wikitext, artistName) {
    var rawText = String(wikitext || '').replace(/<!--[\s\S]*?-->/g, '');
    var text = scopeWikitextToArtist(rawText, artistName);
    var chunks = [];
    var infoboxMatch = text.match(/\{\{\s*(?:infobox\s+(?:song|single|album)|סינגל|אלבום|שיר)[\s\S]*?\n\}\}/i);
    if (infoboxMatch) {
      chunks.push(infoboxMatch[0]);
    }
    var sectionRegex = /(==+\s*[^=\n]+\s*==+[\s\S]*?)(?=\n==[^=]|$)/g;
    var match;
    while ((match = sectionRegex.exec(text)) !== null) {
      var sec = match[1];
      if (/^==+\s*(?:Personnel|Credits|Production|Composition|Recording|Background|הפקה|יצירה|רקע|צוות|משתתפים|קרדיטים)/i.test(sec)) {
        chunks.push(sec);
      }
    }
    if (chunks.length === 0) {
      chunks.push(text.slice(0, 3500));
    }
    return stripWikiMarkup(chunks.join('\n\n')).replace(/\n{3,}/g, '\n\n').slice(0, 4500);
  }

  function isMusicCreditsPageAboutArtist(wikiPage, norm) {
    if (!wikiPage || !wikiPage.wikitext || !isMusicCreditsWikitext(wikiPage.wikitext, wikiPage.title, norm)) {
      return false;
    }
    if (!norm || !norm.artist || isPlaceholderArtist(norm.artist)) {
      return true;
    }
    var matcher = buildArtistMatcher(norm.artist);
    var artistFields = extractWikitextArtistFields(wikiPage.wikitext);
    if (artistFields.length > 0) {
      for (var afi = 0; afi < artistFields.length; afi += 1) {
        if (matcher.matchesInfoboxArtist(artistFields[afi].value)) {
          return true;
        }
      }
      return Boolean(findArtistMatchingSection(wikiPage.wikitext, matcher));
    }

    var hay = wikiPage.title + ' ' + wikiPage.wikitext.slice(0, 4000);
    if (matcher.matchesInfoboxArtist(hay)) {
      return true;
    }
    return /\{\{\s*(?:infobox\s+(?:song|single|album)|סינגל|אלבום|שיר)/i.test(wikiPage.wikitext);
  }

  // ============================================================================
  // 4. Decomposed fetchCredits Stage Helpers
  // ============================================================================

  function extractDisambiguationCandidateTitles(wikiPage, targetTitle, artistName) {
    if (!wikiPage || !wikiPage.wikitext || !wikiPage.title) {
      return [];
    }
    if (!/\{\{\s*(?:disambiguation|disambig|dab|hndis|פירושונים)\b/i.test(wikiPage.wikitext) &&
        !/\bmay refer to:\s*$/im.test(wikiPage.wikitext.slice(0, 600))) {
      return [];
    }
    var cleanArtist = trimStr(artistName).toLowerCase();
    var artistTokens = cleanArtist.split(/[^a-z0-9\u0590-\u05FF]+/).filter(function (t) { return t.length >= 3; });
    if (artistTokens.length === 0 && !cleanArtist) {
      return [];
    }
    var baseTitleTokens = trimStr(stripEditionSuffix(targetTitle))
      .toLowerCase()
      .split(/[^a-z0-9\u0590-\u05FF]+/)
      .filter(function (t) { return t.length >= 3; });
    var extraSubTokens = trimStr(targetTitle)
      .toLowerCase()
      .split(/[^a-z0-9\u0590-\u05FF]+/)
      .filter(function (t) { return t.length >= 4 && !EDITION_KEYWORD_RE.test(t) && baseTitleTokens.indexOf(t) === -1; });

    var scored = [];
    var seenLinks = Object.create(null);
    var lines = wikiPage.wikitext.split(/\r?\n/);
    for (var li = 0; li < lines.length; li += 1) {
      var line = lines[li];
      if (!line || /^\s*\[\[(?:category|קטגוריה):/i.test(line)) {
        continue;
      }
      var plainLine = stripWikiMarkup(line).toLowerCase();
      var artistMatched = cleanArtist && plainLine.indexOf(cleanArtist) !== -1;
      if (!artistMatched && artistTokens.length > 0) {
        artistMatched = true;
        for (var ati = 0; ati < artistTokens.length; ati += 1) {
          if (plainLine.indexOf(artistTokens[ati]) === -1) {
            artistMatched = false;
            break;
          }
        }
      }
      if (!artistMatched) {
        continue;
      }

      var linkRe = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g;
      var lm;
      var linkIndex = 0;
      while ((lm = linkRe.exec(line)) !== null) {
        var rawTarget = trimStr(lm[1]);
        linkIndex += 1;
        if (!rawTarget || /^(?:file|image|category|special|wikipedia|template|help|קטגוריה|קובץ):/i.test(rawTarget)) {
          continue;
        }
        var targetLower = rawTarget.toLowerCase();
        if (targetLower === cleanArtist || isDiscographyWikipediaTitle(rawTarget)) {
          continue;
        }
        var titleHitScore = 0;
        for (var bt = 0; bt < baseTitleTokens.length; bt += 1) {
          if (targetLower.indexOf(baseTitleTokens[bt]) !== -1) {
            titleHitScore += 10;
          }
        }
        for (var st = 0; st < extraSubTokens.length; st += 1) {
          if (targetLower.indexOf(extraSubTokens[st]) !== -1) {
            titleHitScore += 5;
          }
        }
        if (titleHitScore === 0 && linkIndex > 1) {
          continue;
        }
        if (linkIndex === 1) {
          titleHitScore += 8;
        }
        if (!seenLinks[rawTarget]) {
          seenLinks[rawTarget] = true;
          scored.push({ title: rawTarget, lang: wikiPage.lang || 'en', score: titleHitScore });
        }
      }
    }

    scored.sort(function (a, b) { return b.score - a.score; });
    return scored.slice(0, 4).map(function (item) {
      return { title: item.title, lang: item.lang };
    });
  }

  function searchWikipediaCreditsFallback(engine, norm, targetTitle, lang, signal) {
    var qBase = trimStr(stripEditionSuffix(targetTitle));
    if (!qBase || !norm.artist || isPlaceholderArtist(norm.artist)) {
      return Promise.resolve([]);
    }
    var searchQuery = '"' + qBase + '" "' + norm.artist + '"';
    var url = 'https://' + encodeURIComponent(lang || 'en') + '.wikipedia.org/w/api.php?action=query&list=search&srsearch=' +
      encodeURIComponent(searchQuery) +
      '&srlimit=4&format=json&origin=*';
    var baseTokens = qBase.toLowerCase().split(/[^a-z0-9\u0590-\u05FF]+/).filter(function (t) { return t.length >= 3; });
    var cleanArtistLower = trimStr(norm.artist).toLowerCase();
    return engine._fetchJson(url, { signal: signal }).then(function (res) {
      var hits = (res && res.ok && res.data && res.data.query && Array.isArray(res.data.query.search))
        ? res.data.query.search
        : [];
      var out = [];
      for (var i = 0; i < hits.length; i += 1) {
        var hTitle = trimStr(hits[i] && hits[i].title);
        if (!hTitle) continue;
        var hLower = hTitle.toLowerCase();
        if (hLower === cleanArtistLower || isDiscographyWikipediaTitle(hTitle)) {
          continue;
        }
        var hasToken = baseTokens.length === 0 || baseTokens.some(function (tok) { return hLower.indexOf(tok) !== -1; });
        if (!hasToken) {
          continue;
        }
        out.push({ title: hTitle, lang: lang || 'en' });
      }
      return out.slice(0, 3);
    });
  }

  function fetchAndParseWikiCredits(engine, norm, candidates, noMatchDecision, parsedDecision, targetTitle, signal, isHeb) {
    if (!candidates || candidates.length === 0) {
      return Promise.resolve(null);
    }

    function acceptWikiPage(page) {
      if (!isMusicCreditsPageAboutArtist(page, norm)) {
        return null;
      }
      var parsed = parseWikipediaCredits(page.wikitext, { trackTitle: norm.title, artistName: norm.artist });
      engine._logDecision('metadata.credits', parsedDecision, {
        pageTitle: page.title,
        lang: page.lang,
        matchedMethods: parsed.matchedMethods,
        parsedCount: parsed.collector.totalCount(),
        trackMatch: parsed.trackMatch
      });
      return {
        page: page,
        parsed: parsed
      };
    }

    return engine._fetchWikipediaWikitext(candidates, signal).then(function (wikiPage) {
      var accepted = acceptWikiPage(wikiPage);
      if (accepted) {
        return accepted;
      }

      var disambigTargets = extractDisambiguationCandidateTitles(wikiPage, targetTitle, norm.artist);
      var followPromise = disambigTargets.length > 0
        ? engine._fetchWikipediaWikitext(disambigTargets, signal).then(function (resolvedPage) {
            engine._logDecision('metadata.credits', 'wikipedia_disambiguation_follow', {
              fromTitle: wikiPage ? wikiPage.title : '',
              targets: disambigTargets.map(function (t) { return t.title; }),
              matchedTitle: resolvedPage ? resolvedPage.title : ''
            });
            return acceptWikiPage(resolvedPage);
          })
        : Promise.resolve(null);

      return followPromise.then(function (disambigResult) {
        if (disambigResult) {
          return disambigResult;
        }
        return searchWikipediaCreditsFallback(engine, norm, targetTitle, (wikiPage && wikiPage.lang) || (isHeb ? 'he' : 'en'), signal)
          .then(function (searchCandidates) {
            if (!searchCandidates || searchCandidates.length === 0) {
              return null;
            }
            return engine._fetchWikipediaWikitext(searchCandidates, signal).then(function (searchedPage) {
              return acceptWikiPage(searchedPage);
            });
          })
          .then(function (searchedResult) {
            if (searchedResult) {
              return searchedResult;
            }
            engine._logDecision('metadata.credits', noMatchDecision, {
              foundTitle: wikiPage ? wikiPage.title : ''
            });
            return null;
          });
      });
    });
  }

  function buildMusicBrainzTrackResult(engine, norm, searchedRgId, bestRec, recData, col) {
    var releasesList = Array.isArray(bestRec.releases) ? bestRec.releases : [];
    var matchedRel = releasesList[0] || null;
    var bestRelScore = -1;
    var matchedRgId = '';
    var targetAlbumNorm = normalizeKeyPart(norm.album);
    for (var rli = 0; rli < releasesList.length; rli += 1) {
      var relItem = releasesList[rli];
      if (!relItem) continue;
      var relRg = relItem['release-group'];
      var relRgId = (relRg && relRg.id) ? relRg.id : '';
      var relPrimaryType = (relRg && relRg['primary-type']) ? relRg['primary-type'] : '';
      var relScore = 0;
      if (searchedRgId && relRgId === searchedRgId) {
        relScore += 100;
      } else if (targetAlbumNorm && (normalizeKeyPart((relRg && relRg.title) || '') === targetAlbumNorm || normalizeKeyPart(relItem.title) === targetAlbumNorm)) {
        relScore += 60;
      }
      if (relPrimaryType === 'Album') {
        relScore += 30;
      } else if (/^single$/i.test(relPrimaryType)) {
        relScore -= 40;
      }
      if (relItem.status === 'Official') {
        relScore += 15;
      }
      if (Number(relItem['track-count']) > 0) {
        relScore += 5;
      }
      if (relScore > bestRelScore) {
        bestRelScore = relScore;
        matchedRel = relItem;
        matchedRgId = relRgId;
      }
    }

    var effectiveRgId = trimStr(searchedRgId || matchedRgId);
    if (effectiveRgId) {
      engine._rememberDiscoveredReleaseGroup(norm.artist, norm.album, norm.title, effectiveRgId);
    }

    var relTotalTracks = 0;
    var relTrackNumber = null;
    var matchedPrimaryType = (matchedRel && matchedRel['release-group'] && matchedRel['release-group']['primary-type']) || '';
    if (matchedRel) {
      var explicitTotal = Number(matchedRel['track-count']) || 0;
      var mediaList = Array.isArray(matchedRel.media) ? matchedRel.media : [];
      var summedTotal = 0;
      var firstMatchedPos = null;
      for (var mi = 0; mi < mediaList.length; mi += 1) {
        var med = mediaList[mi];
        if (!med) continue;
        var discTracks = Number(med['track-count']) || 0;
        summedTotal += discTracks;
        if (firstMatchedPos === null && Array.isArray(med.track) && med.track.length > 0 &&
            (!med.position || med.position === 1 || explicitTotal === discTracks)) {
          var trPos = (typeof med['track-offset'] === 'number' && Number.isFinite(med['track-offset']))
            ? (med['track-offset'] + 1)
            : parseInt(med.track[0] && med.track[0].number, 10);
          if (Number.isFinite(trPos) && trPos > 0) {
            firstMatchedPos = trPos;
          }
        }
      }
      relTotalTracks = explicitTotal > 0 ? explicitTotal : summedTotal;
      if (firstMatchedPos !== null && (relTotalTracks === 0 || firstMatchedPos <= relTotalTracks)) {
        relTrackNumber = firstMatchedPos;
      }
    }

    return col.toResult({
      recordingId: bestRec.id,
      releaseId: trimStr((matchedRel && matchedRel.id) || ''),
      releaseGroupId: effectiveRgId,
      scope: 'track',
      trackTitle: trimStr(norm.title || (recData && recData.title) || bestRec.title || ''),
      releaseTitle: trimStr(norm.album || (matchedRel && matchedRel.title) || ''),
      releaseDate: trimStr((matchedRel && matchedRel.date) || ''),
      releasePrimaryType: matchedPrimaryType,
      albumTrackNumber: relTrackNumber,
      albumTotalTracks: relTotalTracks > 0 ? relTotalTracks : null,
      source: 'musicbrainz',
      sourceLabel: 'MusicBrainz'
    });
  }

  function fetchMusicBrainzTrackCredits(engine, norm, signal) {
    var searchedRgId = '';
    var titleVariants = buildSearchTitleVariants(norm.title);

    function searchRecordings(rgId, variantIdx) {
      var idx = typeof variantIdx === 'number' ? variantIdx : 0;
      var recTitle = titleVariants[idx] || norm.title;
      var qParts = ['recording:"' + escapeLucenePhrase(recTitle) + '"'];
      if (rgId) {
        qParts.push('rgid:' + rgId);
      } else if (norm.artist && !isPlaceholderArtist(norm.artist)) {
        qParts.push('artist:"' + escapeLucenePhrase(norm.artist) + '"');
      }
      var searchUrl = 'https://musicbrainz.org/ws/2/recording/?query=' +
        encodeURIComponent(qParts.join(' AND ')) +
        '&fmt=json&limit=10';
      return engine._fetchMusicBrainzJson(searchUrl, { signal: signal }).then(function (searchRes) {
        var recs = (searchRes && searchRes.ok && searchRes.data && Array.isArray(searchRes.data.recordings))
          ? searchRes.data.recordings
          : [];
        if (recs.length === 0 && rgId) {
          return searchRecordings('', idx);
        }
        if (recs.length === 0 && searchRes && searchRes.ok && idx + 1 < titleVariants.length) {
          return searchRecordings('', idx + 1);
        }
        return recs;
      });
    }

    var rgPromise = norm.album
      ? engine._findMusicBrainzReleaseGroup(norm.artist, norm.album, signal).then(function (rgRes) {
          var rgId = (rgRes && rgRes.chosen && rgRes.chosen.id) ? rgRes.chosen.id : '';
          if (rgId) {
            engine._logDecision('metadata.credits', 'musicbrainz_release_group_matched', {
              releaseGroupId: rgId,
              title: rgRes.chosen.title || ''
            });
          }
          return rgId;
        })
      : Promise.resolve('');

    return rgPromise.then(function (rgId) {
      searchedRgId = rgId || '';
      return searchRecordings(rgId, 0);
    }).then(function (recs) {
      if (!recs || recs.length === 0) {
        engine._logDecision('metadata.credits', 'musicbrainz_recording_search_empty', {});
        return null;
      }
      var scored = recs.map(function (r) {
        return {
          rec: r,
          score: scoreMusicBrainzRecordingCandidate(r, norm),
          firstReleaseKey: parseMusicBrainzDateSortKey(r && r['first-release-date'])
        };
      }).sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score;
        if (a.firstReleaseKey !== b.firstReleaseKey) return a.firstReleaseKey - b.firstReleaseKey;
        return 0;
      });

      engine._logDecision('metadata.credits', 'musicbrainz_recording_candidates', {
        count: scored.length,
        top: scored.slice(0, 3).map(function (x) {
          return {
            id: x.rec.id,
            title: x.rec.title,
            length: x.rec.length,
            disambiguation: x.rec.disambiguation || '',
            firstReleaseDate: x.rec['first-release-date'] || '',
            score: x.score
          };
        })
      });

      var topCandidate = scored[0];
      if (!topCandidate || !topCandidate.rec || !topCandidate.rec.id || topCandidate.score < 0) {
        return null;
      }

      var lookupCandidates = [topCandidate];
      for (var ci = 1; ci < scored.length && lookupCandidates.length < 3; ci += 1) {
        var cand = scored[ci];
        if (cand && cand.rec && cand.rec.id && cand.score >= 0 && cand.score >= topCandidate.score - 25) {
          lookupCandidates.push(cand);
        }
      }

      function tryLookupCandidate(candIdx, bestFallback) {
        if (candIdx >= lookupCandidates.length) {
          return bestFallback
            ? buildMusicBrainzTrackResult(engine, norm, searchedRgId, bestFallback.rec, bestFallback.recData, bestFallback.col)
            : null;
        }
        var candRec = lookupCandidates[candIdx].rec;
        var lookupUrl = 'https://musicbrainz.org/ws/2/recording/' +
          encodeURIComponent(candRec.id) +
          '?inc=artist-rels+work-rels+work-level-rels&fmt=json';
        return engine._fetchMusicBrainzJson(lookupUrl, { signal: signal }).then(function (recRes) {
          if (!recRes || !recRes.ok || !recRes.data) {
            return tryLookupCandidate(candIdx + 1, bestFallback);
          }
          var col = extractMusicBrainzCredits(recRes.data, null);
          var cnt = col.totalCount();
          engine._logDecision('metadata.credits', 'musicbrainz_recording_lookup_rels', {
            recordingId: candRec.id,
            recordingTitle: recRes.data.title || candRec.title || '',
            totalCredits: cnt
          });
          var candidateSnapshot = cnt > 0
            ? { rec: candRec, recData: recRes.data, col: col, cnt: cnt }
            : null;
          var nextFallback = bestFallback;
          if (candidateSnapshot && (!nextFallback || candidateSnapshot.cnt > nextFallback.cnt)) {
            nextFallback = candidateSnapshot;
          }
          var colRes = col.toResult();
          if (colRes.performers.length > 0 || colRes.production.length > 0) {
            return buildMusicBrainzTrackResult(engine, norm, searchedRgId, candRec, recRes.data, col);
          }
          return tryLookupCandidate(candIdx + 1, nextFallback);
        });
      }

      return tryLookupCandidate(0, null);
    });
  }

  function extractCreditsWithGeminiFromWiki(engine, norm, apis, wikiPage, trackMatchInfo, wikiScope, signal) {
    if (!wikiPage || !wikiPage.wikitext || !apis.geminiApiKey) {
      if (wikiPage && !apis.geminiApiKey) {
        engine._logDecision('metadata.credits', 'wikipedia_unstructured_no_gemini_key', {
          pageTitle: wikiPage.title
        });
      }
      return Promise.resolve(null);
    }

    var relevantText = extractRelevantCreditWikitext(wikiPage.wikitext, norm.artist);
    if (!relevantText) {
      return Promise.resolve(null);
    }

    var matchNum = (
      trackMatchInfo &&
      trackMatchInfo.trackMatchStatus === 'matched' &&
      typeof trackMatchInfo.matchedTrackNumber === 'number'
    ) ? trackMatchInfo.matchedTrackNumber : null;

    var prompt = [
      'Extract ONLY explicitly stated music credits for "' + norm.title + '"' +
        (norm.artist ? (' by "' + norm.artist + '"') : '') +
        (matchNum !== null ? (' (Track ' + matchNum + ' on this album)') : '') +
        ' from the Wikipedia text below.',
      'STRICT RULES:',
      '- Do NOT guess or use outside memory. Include ONLY people and roles explicitly named in the supplied text.',
      matchNum !== null
        ? ('- Focus on credits for Track ' + matchNum + ' plus album-wide credits; omit credits explicitly restricted to other track numbers or other song titles.')
        : '- Focus on credits for "' + norm.title + '" plus album-wide credits; omit credits restricted to other song titles, and format non-matching track numbers as "(track N)" or "(tracks 1, 4)" rather than bare "(N)".',
      '- Do NOT include bare track numbers like "(4)" inside role strings for the matched track.',
      '- Return ONLY a valid JSON object with keys "songwriting", "performers", "production", "other".',
      '- Each key must map to an array of objects: { "name": "<person or group>", "roles": ["<role or instrument>", ...] }.',
      '- Put lyricists, composers, and songwriters in "songwriting".',
      '- Put vocalists and instrumentalists in "performers".',
      '- Put producers, recording/mixing/mastering engineers, arrangers, orchestrators, and conductors in "production".',
      '- If no credits appear in the text, return empty arrays for all 4 keys.',
      '',
      'Wikipedia Context (' + wikiPage.title + '):',
      relevantText
    ].join('\n');

    return engine._callGemini(prompt, {
      responseMimeType: 'application/json',
      temperature: 0.2,
      tier: 'structured',
      signal: signal
    }).then(function (geminiRes) {
      var parsed = geminiRes && geminiRes.ok ? parseJsonSafely(geminiRes.text) : null;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        engine._logDecision('metadata.credits', 'wikipedia_gemini_invalid_json', {
          geminiOk: Boolean(geminiRes && geminiRes.ok),
          geminiStatus: geminiRes ? geminiRes.status : 0
        });
        return null;
      }

      var aiCollector = createCreditsCollector();
      var catKeys = ['songwriting', 'performers', 'production', 'other'];
      for (var c = 0; c < catKeys.length; c += 1) {
        var catName = catKeys[c];
        var arr = Array.isArray(parsed[catName]) ? parsed[catName] : [];
        for (var idx = 0; idx < arr.length; idx += 1) {
          var item = arr[idx];
          if (!item || typeof item !== 'object') continue;
          var person = trimStr(item.name);
          var roles = Array.isArray(item.roles)
            ? item.roles.map(trimStr).filter(Boolean)
            : (trimStr(item.role) ? [trimStr(item.role)] : []);
          for (var r = 0; r < roles.length; r += 1) {
            var formattedRole = formatAndFilterRoleForTrack(roles[r], matchNum, norm.title);
            if (formattedRole.keep) {
              aiCollector.add(catName, person, formattedRole.text);
            }
          }
        }
      }

      var aiCount = aiCollector.totalCount();
      engine._logDecision('metadata.credits', aiCount > 0 ? 'wikipedia_gemini_extracted' : 'wikipedia_gemini_empty', {
        pageTitle: wikiPage.title,
        model: geminiRes.model || '',
        extractedCount: aiCount
      });
      if (aiCount <= 0) {
        return null;
      }
      var resolvedScope = wikiScope === 'track' ? 'track' : 'album';
      return aiCollector.toResult({
        scope: resolvedScope,
        trackTitle: resolvedScope === 'track' ? trimStr(norm.title || wikiPage.title) : '',
        releaseTitle: wikiPage.title,
        releaseDate: '',
        wikiTitle: wikiPage.title,
        isAiGenerated: true,
        badgeText: AI_BADGE_TEXT,
        modelLabel: geminiRes.model || '',
        source: 'wikipedia+gemini',
        sourceLabel: 'Wikipedia / AI'
      });
    });
  }

  // ============================================================================
  // 5. Album-Wide Credits Baseline Builders (0-Cost Cross-Track Reference)
  // ============================================================================

  function collectBaselineTrackTitles(trackTitles, wikitextFallback) {
    var seen = Object.create(null);
    var out = [];
    var raw = Array.isArray(trackTitles) ? trackTitles : [];
    for (var i = 0; i < raw.length && out.length < 40; i += 1) {
      var title = trimStr(typeof raw[i] === 'string' ? raw[i] : (raw[i] && raw[i].title));
      if (!title) continue;
      var k = normalizeTrackComparisonTitle(title) || title.toLowerCase();
      if (!seen[k]) {
        seen[k] = true;
        out.push(title);
      }
    }
    if (out.length < 3 && wikitextFallback) {
      var wikiEntries = extractWikitextTrackListingEntries(wikitextFallback);
      for (var wi = 0; wi < wikiEntries.length && out.length < 40; wi += 1) {
        var wt = trimStr(wikiEntries[wi] && wikiEntries[wi].title);
        if (!wt) continue;
        var wk = normalizeTrackComparisonTitle(wt) || wt.toLowerCase();
        if (!seen[wk]) {
          seen[wk] = true;
          out.push(wt);
        }
      }
    }
    return out;
  }

  /**
   * Synchronously builds a normalized album-wide credits baseline from one downloaded
   * album Wikipedia page evaluated against all album track titles (0 extra network calls).
   */
  function buildAlbumBaselineFromWikiPage(wikiPage, trackTitles, norm) {
    if (!wikiPage || !wikiPage.wikitext) {
      return null;
    }
    var helper = getAlbumSessionHelper();
    if (!helper || typeof helper.buildNormalizedTrackCreditsEntry !== 'function') {
      return null;
    }
    var n = norm || {};
    var titles = collectBaselineTrackTitles(trackTitles, wikiPage.wikitext);
    if (titles.length < 3) {
      return null;
    }
    var perTrackSummary = [];
    var anyNonWriters = false;
    var hasPersonnelSection = false;
    var distinctNonWriterPeople = Object.create(null);
    for (var i = 0; i < titles.length; i += 1) {
      var title = titles[i];
      var parsed = parseWikipediaCredits(wikiPage.wikitext, {
        trackTitle: title,
        artistName: n.artist || ''
      });
      if (parsed && Array.isArray(parsed.matchedMethods) && parsed.matchedMethods.indexOf('personnel') !== -1) {
        hasPersonnelSection = true;
      }
      var rawResult = parsed && parsed.collector ? parsed.collector.toResult() : null;
      if (!rawResult) continue;
      var summary = helper.buildNormalizedTrackCreditsEntry(title, rawResult);
      if (summary.nonWriterEntries.length > 0) {
        anyNonWriters = true;
        for (var nwi = 0; nwi < summary.nonWriterEntries.length; nwi += 1) {
          var nwKey = summary.nonWriterEntries[nwi] && summary.nonWriterEntries[nwi].personKey;
          if (nwKey) {
            distinctNonWriterPeople[nwKey] = true;
          }
        }
      }
      if (summary.nonWriterEntries.length > 0 || summary.writerKeys.length > 0) {
        perTrackSummary.push(summary);
      }
    }
    if (perTrackSummary.length < 3 || !anyNonWriters) {
      return null;
    }
    if (!hasPersonnelSection && Object.keys(distinctNonWriterPeople).length < 2) {
      return null;
    }
    return {
      sourceType: 'wikipedia_album',
      wikiTitle: trimStr(wikiPage.title),
      evaluatedTracks: perTrackSummary.length,
      perTrackSummary: perTrackSummary
    };
  }

  /**
   * Builds a normalized album-wide credits baseline from one MusicBrainz release
   * payload containing track recordings and artist/work relationships.
   */
  function buildAlbumBaselineFromMbRelease(releaseData, norm) {
    if (!releaseData || !Array.isArray(releaseData.media) || releaseData.media.length === 0) {
      return null;
    }
    var helper = getAlbumSessionHelper();
    if (!helper || typeof helper.buildNormalizedTrackCreditsEntry !== 'function') {
      return null;
    }
    var sortedMedia = releaseData.media.slice().sort(function (a, b) {
      return (Number(a && a.position) || 0) - (Number(b && b.position) || 0);
    });
    var perTrackSummary = [];
    var anyTrackSpecificRels = false;
    var anyNonWriters = false;

    for (var mi = 0; mi < sortedMedia.length && perTrackSummary.length < 50; mi += 1) {
      var med = sortedMedia[mi];
      var rawList = med && (Array.isArray(med.tracks) ? med.tracks : (Array.isArray(med.track) ? med.track : []));
      if (!rawList || rawList.length === 0) continue;
      for (var ti = 0; ti < rawList.length && perTrackSummary.length < 50; ti += 1) {
        var tr = rawList[ti] || {};
        var trTitle = trimStr(tr.title || (tr.recording && tr.recording.title) || '');
        if (!trTitle) continue;
        var rec = tr.recording || null;
        if (rec && Array.isArray(rec.relations) && rec.relations.length > 0) {
          anyTrackSpecificRels = true;
        }
        var col = extractMusicBrainzCredits(rec, releaseData);
        var rawResult = col.toResult();
        var summary = helper.buildNormalizedTrackCreditsEntry(trTitle, rawResult);
        if (summary.nonWriterEntries.length > 0) {
          anyNonWriters = true;
        }
        perTrackSummary.push(summary);
      }
    }

    if (perTrackSummary.length < 3 || !anyNonWriters || (!anyTrackSpecificRels && !Array.isArray(releaseData.relations))) {
      return null;
    }
    return {
      sourceType: 'musicbrainz_release',
      releaseId: trimStr(releaseData.id || ''),
      releaseGroupId: trimStr((releaseData['release-group'] && releaseData['release-group'].id) || ''),
      evaluatedTracks: perTrackSummary.length,
      perTrackSummary: perTrackSummary
    };
  }

  // ============================================================================
  // 6. Prototype Fetchers Attached onto MetadataEngine
  // ============================================================================

  /**
   * Attaches `fetchCredits` and `fetchAlbumCreditsBaseline` onto `MetadataEngine.prototype`.
   */
  function attach(MetadataEngine) {
    /**
     * 5b. Fetch Track & Album Credits:
     * 1) Track Wikipedia == Personnel == (preferred when available)
     * 2) MusicBrainz single-track recording lookup (scoped by release-group ID when album is known)
     * 3) Song/Album Wikipedia infobox or == Personnel == fallback
     * 4) Gemini grounded extraction strictly from unstructured Wikipedia wikitext
     */
    MetadataEngine.prototype.fetchCredits = function (track, options) {
      var self = this;
      var norm = normalizeTrack(track);
      var opts = options || {};
      var signal = opts.signal || null;

      return self._getMockSection(norm, 'credits').then(function (mockRes) {
        if (mockRes.handled) {
          return mockRes.value || null;
        }

        if (isNonTrackInput(norm)) {
          self._logDecision('metadata.credits', 'skipped_non_track_input', {
            title: norm.title,
            service: norm.service
          });
          return null;
        }

        var isVariousArtist = /^(?:various|various\s+artists|va)$/i.test(trimStr(norm.artist));
        if (isPlaceholderTitle(norm.title) || (isPlaceholderArtist(norm.artist) && !(isVariousArtist && norm.album))) {
          self._logDecision('metadata.credits', 'skipped_placeholder_track', {
            title: norm.title,
            artist: norm.artist
          });
          return null;
        }

        var settings = self._safeGetSettings();
        var apis = extractApiSettings(settings);
        var ttls = extractCacheTtlDays(settings);
        var creditsAiModel = typeof resolveGeminiModelForTier === 'function'
          ? resolveGeminiModelForTier(apis.geminiModel, 'structured')
          : apis.geminiModel;
        var cacheVariant = apis.geminiApiKey ? ('ai:' + creditsAiModel) : 'standard';
        var cacheKey = buildVersionedCacheKey('credits', cacheVariant, norm.artist, norm.album, norm.title);

        return self._cacheGet(cacheKey).then(function (cached) {
          if (cached) {
            self._logDecision('metadata.credits', 'cache_hit', {
              cacheKey: cacheKey,
              source: cached.source || '',
              credits: cached
            });
            return cached;
          }

          var isHeb = containsHebrewScript(norm.title) || containsHebrewScript(norm.artist) || containsHebrewScript(norm.album);
          var trackCandidates = buildMediaWikiCandidates(norm.title, 'song', norm.artist, isHeb);
          var albumCandidates = buildMediaWikiCandidates(norm.album, 'album', norm.artist, isHeb);

          function resolveAlbumWikiOrGemini() {
            return fetchAndParseWikiCredits(
              self,
              norm,
              albumCandidates,
              'wikipedia_album_no_matching_page',
              'wikipedia_album_parsed',
              norm.album,
              signal,
              isHeb
            ).then(function (albumWikiRes) {
              if (albumWikiRes && albumWikiRes.page && typeof opts.onAlbumWikiPage === 'function') {
                try {
                  opts.onAlbumWikiPage(albumWikiRes.page);
                } catch (_err) {
                  // Ignore optional baseline callback errors
                }
              }
              if (!albumWikiRes) return null;
              if (albumWikiRes.parsed.collector.totalCount() > 0) {
                return albumWikiRes.parsed.collector.toResult({
                  scope: 'album',
                  releaseTitle: albumWikiRes.page.title,
                  releaseDate: '',
                  wikiTitle: albumWikiRes.page.title,
                  source: 'wikipedia',
                  sourceLabel: 'Wikipedia'
                });
              }
              return extractCreditsWithGeminiFromWiki(self, norm, apis, albumWikiRes.page, albumWikiRes.parsed.trackMatch, 'album', signal);
            });
          }

          return fetchAndParseWikiCredits(
            self,
            norm,
            trackCandidates,
            'wikipedia_track_no_matching_page',
            'wikipedia_track_parsed',
            norm.title,
            signal,
            isHeb
          ).then(function (trackWikiRes) {
            var hasTrackPersonnel = Boolean(
              trackWikiRes &&
              trackWikiRes.parsed &&
              trackWikiRes.parsed.matchedMethods.indexOf('personnel') !== -1 &&
              trackWikiRes.parsed.collector.totalCount() > 0
            );

            if (hasTrackPersonnel) {
              self._logDecision('metadata.credits', 'preferred_wikipedia_personnel', {
                pageTitle: trackWikiRes.page.title
              });
              return trackWikiRes.parsed.collector.toResult({
                scope: 'track',
                trackTitle: trimStr(norm.title || trackWikiRes.page.title),
                releaseTitle: trackWikiRes.page.title,
                releaseDate: '',
                wikiTitle: trackWikiRes.page.title,
                source: 'wikipedia',
                sourceLabel: 'Wikipedia'
              });
            }

            return fetchMusicBrainzTrackCredits(self, norm, signal).then(function (mbCredits) {
              if (mbCredits) {
                return mbCredits;
              }
              if (trackWikiRes && trackWikiRes.parsed && trackWikiRes.parsed.collector.totalCount() > 0) {
                return trackWikiRes.parsed.collector.toResult({
                  scope: 'track',
                  trackTitle: trimStr(norm.title || trackWikiRes.page.title),
                  releaseTitle: trackWikiRes.page.title,
                  releaseDate: '',
                  wikiTitle: trackWikiRes.page.title,
                  source: 'wikipedia',
                  sourceLabel: 'Wikipedia'
                });
              }
              if (trackWikiRes && trackWikiRes.page) {
                return extractCreditsWithGeminiFromWiki(self, norm, apis, trackWikiRes.page, trackWikiRes.parsed && trackWikiRes.parsed.trackMatch, 'track', signal)
                  .then(function (aiTrackCredits) {
                    return aiTrackCredits || resolveAlbumWikiOrGemini();
                  });
              }
              return resolveAlbumWikiOrGemini();
            });
          }).then(function (finalCredits) {
            if (!finalCredits) {
              self._logDecision('metadata.credits', 'not_found', {});
              return null;
            }
            self._logDecision('metadata.credits', 'credits_resolved', {
              source: finalCredits.source,
              songwriting: finalCredits.songwriting.length,
              performers: finalCredits.performers.length,
              production: finalCredits.production.length,
              other: finalCredits.other.length,
              credits: finalCredits
            });
            return self._cacheSet(cacheKey, finalCredits, ttls.standardTtlDays).then(function () {
              return finalCredits;
            });
          });
        });
      });
    };

    /**
     * Fetches or builds the cached 1-shot AlbumCreditsBaseline (from Album Wikipedia
     * wikitext and/or MusicBrainz release rels) without looping per-track fetches or calling Gemini.
     */
    MetadataEngine.prototype.fetchAlbumCreditsBaseline = function (track, context, options) {
      var self = this;
      var norm = normalizeTrack(track);
      var ctx = context || {};
      var opts = options || {};
      var signal = opts.signal || null;

      if (!norm.album || isPlaceholderArtist(norm.artist) || isNonTrackInput(norm)) {
        return Promise.resolve(null);
      }
      var settings = self._safeGetSettings();
      if (settings.demo && settings.demo.enabled) {
        return Promise.resolve(null);
      }

      var ttls = extractCacheTtlDays(settings);
      var cacheKey = buildVersionedCacheKey('albumCreditsBaseline', '', norm.artist, norm.album, '');
      var isHeb = containsHebrewScript(norm.title) || containsHebrewScript(norm.artist) || containsHebrewScript(norm.album);
      var isAlbumSessionActive = Boolean(ctx.albumSession && ctx.albumSession.active);

      var extractPlaylistAlbumRunFn = resolveExtractPlaylistAlbumRun();
      var queueRun = (ctx.playlistQueue && extractPlaylistAlbumRunFn)
        ? extractPlaylistAlbumRunFn(ctx.playlistQueue, norm)
        : null;
      var candidateTitles = [];
      if (queueRun && Array.isArray(queueRun.songs) && queueRun.songs.length >= 3) {
        candidateTitles = queueRun.songs.map(function (s) { return s && s.title; }).filter(Boolean);
      } else if (ctx.mbTracklist && Array.isArray(ctx.mbTracklist.tracks) && ctx.mbTracklist.tracks.length >= 3) {
        candidateTitles = ctx.mbTracklist.tracks.map(function (t) { return t && t.title; }).filter(Boolean);
      }

      return self._cacheGet(cacheKey, ttls.standardTtlDays).then(function (cached) {
        var preserved = (ctx.preservedBaseline && ctx.preservedBaseline.bySource) ? ctx.preservedBaseline : null;
        var baseObj = (cached && cached.bySource)
          ? cached
          : (preserved || {
              artist: norm.artist,
              album: norm.album,
              totalAlbumTracks: candidateTitles.length,
              bySource: {},
              updatedAt: Date.now()
            });
        var bySource = Object.assign({}, baseObj.bySource || {});
        var dirty = false;

        if (!bySource.wikipedia_album && ctx.albumWikiPage) {
          var syncWiki = buildAlbumBaselineFromWikiPage(ctx.albumWikiPage, candidateTitles, norm);
          if (syncWiki) {
            bySource.wikipedia_album = syncWiki;
            dirty = true;
          }
        }
        if (!bySource.musicbrainz_release && ctx.mbReleaseData) {
          var syncMb = buildAlbumBaselineFromMbRelease(ctx.mbReleaseData, norm);
          if (syncMb) {
            bySource.musicbrainz_release = syncMb;
            dirty = true;
          }
        }

        if (cached && !dirty) {
          if (!bySource.wikipedia_album && isAlbumSessionActive && candidateTitles.length >= 3 && !ctx.skipNetworkWiki) {
            // Allow upgrading a Tier B Track-1 MB-only baseline with Wikipedia once Tier B confirms on Track 2
          } else {
            self._logDecision('metadata.creditsBaseline', 'cache_hit', {
              album: norm.album,
              sources: Object.keys(bySource)
            });
            return baseObj;
          }
        }

        var wikiPromise = Promise.resolve(null);
        if (!bySource.wikipedia_album && isAlbumSessionActive && (candidateTitles.length >= 3 || norm.album) && !ctx.skipNetworkWiki) {
          var albumCandidates = buildMediaWikiCandidates(norm.album, 'album', norm.artist, isHeb);
          wikiPromise = self._fetchWikipediaWikitext(albumCandidates, signal).then(function (wikiPage) {
            if (!wikiPage || !isMusicCreditsPageAboutArtist(wikiPage, norm)) {
              return null;
            }
            return buildAlbumBaselineFromWikiPage(wikiPage, candidateTitles, norm);
          }).catch(function () {
            return null;
          });
        }

        return wikiPromise.then(function (wikiBuilt) {
          if (wikiBuilt) {
            bySource.wikipedia_album = wikiBuilt;
            dirty = true;
          }
          var mbReleaseId = trimStr(
            (ctx.mbTracklist && ctx.mbTracklist.releaseId) ||
            (ctx.credits && ctx.credits.releaseId) ||
            ''
          );
          var currentIsMb = Boolean(ctx.credits && /^musicbrainz/i.test(String(ctx.credits.source || '')));
          var needMbNetwork = Boolean(
            !bySource.musicbrainz_release &&
            isAlbumSessionActive &&
            mbReleaseId &&
            !ctx.skipNetworkMb &&
            (!bySource.wikipedia_album || currentIsMb)
          );
          var mbPromise = needMbNetwork
            ? self._fetchMusicBrainzJson(
                'https://musicbrainz.org/ws/2/release/' +
                encodeURIComponent(mbReleaseId) +
                '?inc=recordings+recording-level-rels+work-rels+work-level-rels+artist-rels&fmt=json',
                { signal: signal }
              ).then(function (res) {
                if (!res || !res.ok || !res.data) {
                  return null;
                }
                return buildAlbumBaselineFromMbRelease(res.data, norm);
              }).catch(function () {
                return null;
              })
            : Promise.resolve(null);

          return mbPromise.then(function (mbBuilt) {
            if (mbBuilt) {
              bySource.musicbrainz_release = mbBuilt;
              dirty = true;
            }
            var activeSources = Object.keys(bySource);
            if (activeSources.length === 0) {
              self._logDecision('metadata.creditsBaseline', 'empty', {
                album: norm.album,
                albumSessionActive: isAlbumSessionActive,
                candidateTitleCount: candidateTitles.length
              });
              return null;
            }
            var maxEval = 0;
            for (var si = 0; si < activeSources.length; si += 1) {
              var prof = bySource[activeSources[si]];
              if (prof && prof.evaluatedTracks > maxEval) {
                maxEval = prof.evaluatedTracks;
              }
            }
            var resultObj = {
              artist: norm.artist,
              album: norm.album,
              totalAlbumTracks: Math.max(candidateTitles.length, maxEval),
              bySource: bySource,
              updatedAt: Date.now()
            };
            if (!dirty && cached) {
              return resultObj;
            }
            self._logDecision('metadata.creditsBaseline', 'resolved', {
              album: norm.album,
              sources: activeSources,
              wikiTracksCount: bySource.wikipedia_album ? bySource.wikipedia_album.evaluatedTracks : 0,
              mbTracksCount: bySource.musicbrainz_release ? bySource.musicbrainz_release.evaluatedTracks : 0
            });
            return self._cacheSet(cacheKey, resultObj, ttls.standardTtlDays).then(function () {
              return resultObj;
            });
          });
        });
      });
    };
  }

  var MetadataCredits = {
    attach: attach,
    parseWikipediaCredits: parseWikipediaCredits,
    buildAlbumBaselineFromWikiPage: buildAlbumBaselineFromWikiPage,
    buildAlbumBaselineFromMbRelease: buildAlbumBaselineFromMbRelease
  };

  root.BluOSTV._MetadataCredits = MetadataCredits;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = MetadataCredits;
  }
})(typeof window !== 'undefined' ? window : globalThis);
