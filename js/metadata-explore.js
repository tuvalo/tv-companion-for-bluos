/**
 * @fileoverview Lazy on-demand "Liner Notes Rabbit Hole" graph fetchers.
 *
 * Responsibilities:
 * - `fetchExplorePerson`: Resolves a musician, producer, or recommended artist
 *   progressively (fast Wikipedia bio + portrait first, then lazy MusicBrainz
 *   studio release-groups & artist relations) with 30-day TTL caching.
 * - `fetchExploreAlbum`: Resolves an album (or a recommended track's parent
 *   release, falling back cleanly to the artist card if no release exists) by
 *   reusing `fetchAlbumDeepDive`, `fetchCoverArt`, `fetchTracklist`, and
 *   `fetchCredits`.
 * - `fetchExploreTrack`: Resolves a recommended track hybrid node (track-first
 *   Wikipedia summary, recommendation blurb, songwriters/credits, and an isolated
 *   parent album card) with zero extra Gemini calls.
 *
 * Dependencies: `BluOSTV._MetadataUtils` (`js/metadata-utils.js`).
 * Exports: `window.BluOSTV._MetadataExplore` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  var U = root.BluOSTV._MetadataUtils || (typeof require === 'function' ? require('./metadata-utils.js') : null);

  var trimStr = U.trimStr;
  var normalizeMultiline = U.normalizeMultiline;
  var containsHebrewScript = U.containsHebrewScript;
  var isPlaceholderArtist = U.isPlaceholderArtist;
  var buildVersionedCacheKey = U.buildVersionedCacheKey;
  var extractApiSettings = U.extractApiSettings;
  var extractCacheTtlDays = U.extractCacheTtlDays;
  var buildCoverArtArchiveImageUrl = U.buildCoverArtArchiveImageUrl;
  var upgradeItunesArtworkUrl = U.upgradeItunesArtworkUrl;
  var parseJsonSafely = U.parseJsonSafely;
  var escapeLucenePhrase = U.escapeLucenePhrase;
  var normalizeArtistComparisonKey = U.normalizeArtistComparisonKey;
  var stripEditionSuffix = U.stripEditionSuffix;
  var buildMediaWikiCandidates = U.buildMediaWikiCandidates;
  var buildArtistWikiCandidates = U.buildArtistWikiCandidates;
  var isValidArtistWikipediaSummary = U.isValidArtistWikipediaSummary;
  var isValidTrackWikipediaSummary = U.isValidTrackWikipediaSummary;
  var isMusicRelatedWikipediaSummary = U.isMusicRelatedWikipediaSummary;
  var foldLatinDiacritics = U.foldLatinDiacritics;
  var normalizeTrackComparisonTitle = U.normalizeTrackComparisonTitle;

  var EXCLUDED_RG_SECONDARY_RE = /^(?:compilation|live|remix|dj-mix|mixtape\/street|soundtrack|spokenword|interview|audiobook|audio drama|demo)$/i;
  var PRODUCTION_ROLE_RE = /\b(?:co-?producer|executive\s+producer|producer|engineer(?:ing)?|mix(?:ing|er)?|master(?:ing)?)\b|\u05DE\u05E4\u05D9\u05E7|\u05D4\u05E4\u05E7\u05D4/i;

  function isProductionRole(role) {
    return PRODUCTION_ROLE_RE.test(trimStr(role));
  }

  function isSignalAborted(signal) {
    return Boolean(signal && signal.aborted);
  }

  function isExplorableName(name) {
    var s = trimStr(name);
    if (!s || s.length < 2 || isPlaceholderArtist(s)) {
      return false;
    }
    if (/^(?:traditional|public domain|unknown|n\/a|none|various)$/i.test(s)) {
      return false;
    }
    return true;
  }

  function scoreMusicBrainzArtistCandidate(artistObj, targetName) {
    if (!artistObj || !artistObj.id || !trimStr(artistObj.name)) {
      return -9999;
    }
    var targetFold = foldLatinDiacritics(trimStr(targetName)).toLowerCase();
    var candFold = foldLatinDiacritics(trimStr(artistObj.name)).toLowerCase();
    var score = Number(artistObj.score) || 0;
    if (candFold === targetFold) {
      score += 50;
    } else if (candFold.indexOf(targetFold) === 0 || targetFold.indexOf(candFold) === 0) {
      score += 20;
    }
    if (artistObj.type === 'Person' || artistObj.type === 'Group') {
      score += 10;
    }
    if (trimStr(artistObj.disambiguation) || trimStr(artistObj.country)) {
      score += 5;
    }
    return score;
  }

  function formatYearFromDate(dateStr) {
    var m = String(dateStr || '').match(/^(\d{4})/);
    return m ? m[1] : '';
  }

  function shuffleWithRandomFn(arr, randomFn) {
    var out = arr.slice();
    var rand = typeof randomFn === 'function' ? randomFn : Math.random;
    for (var i = out.length - 1; i > 0; i -= 1) {
      var r = Number(rand());
      if (!Number.isFinite(r) || r < 0 || r >= 1) {
        r = Math.random();
      }
      var j = Math.floor(r * (i + 1));
      var tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  }

  function selectEssentialReleaseGroups(rawGroups, artistName, excludedAlbumTitle, options) {
    var opts = options || {};
    var list = Array.isArray(rawGroups) ? rawGroups : [];
    if (list.length === 0) {
      return [];
    }
    var excludedNorm = normalizeTrackComparisonTitle(stripEditionSuffix(excludedAlbumTitle || '') || excludedAlbumTitle || '');
    var studio = [];
    var fallback = [];

    for (var i = 0; i < list.length; i += 1) {
      var rg = list[i];
      if (!rg || !rg.id || !trimStr(rg.title)) {
        continue;
      }
      var secTypes = Array.isArray(rg['secondary-types']) ? rg['secondary-types'] : [];
      var isNonStudio = secTypes.some(function (st) {
        return EXCLUDED_RG_SECONDARY_RE.test(trimStr(st));
      });
      var item = {
        id: rg.id,
        title: trimStr(rg.title),
        year: formatYearFromDate(rg['first-release-date']),
        artist: trimStr(artistName),
        coverUrl: 'https://coverartarchive.org/release-group/' + encodeURIComponent(rg.id) + '/front-250'
      };
      if (isNonStudio) {
        fallback.push(item);
      } else {
        studio.push(item);
      }
    }

    var pool = studio.length > 0 ? studio : fallback;
    var seenTitles = Object.create(null);
    var deduped = [];
    for (var j = 0; j < pool.length; j += 1) {
      var normTitle = normalizeTrackComparisonTitle(stripEditionSuffix(pool[j].title) || pool[j].title);
      if (!normTitle || seenTitles[normTitle]) {
        continue;
      }
      if (excludedNorm && normTitle === excludedNorm) {
        continue;
      }
      seenTitles[normTitle] = true;
      deduped.push(Object.assign({}, pool[j], { _normTitle: normTitle }));
    }

    if (deduped.length === 0) {
      return [];
    }

    var lbList = Array.isArray(opts.listenbrainzTopReleaseGroups) ? opts.listenbrainzTopReleaseGroups : [];
    var lbByMbid = Object.create(null);
    var lbByNorm = Object.create(null);
    for (var lbi = 0; lbi < lbList.length; lbi += 1) {
      var lbItem = lbList[lbi];
      if (!lbItem) continue;
      var lbMbid = trimStr(lbItem.releaseGroupMbid || lbItem.mbid || '');
      var lbName = trimStr(lbItem.name || '');
      var lbImageUrl = trimStr(lbItem.imageUrl || '');
      if (lbMbid && !Object.prototype.hasOwnProperty.call(lbByMbid, lbMbid)) {
        lbByMbid[lbMbid] = { rank: lbi, imageUrl: lbImageUrl };
      }
      var lbNorm = lbName ? normalizeTrackComparisonTitle(stripEditionSuffix(lbName) || lbName) : '';
      if (lbNorm && !Object.prototype.hasOwnProperty.call(lbByNorm, lbNorm)) {
        lbByNorm[lbNorm] = { rank: lbi, imageUrl: lbImageUrl };
      }
    }

    var itunesList = Array.isArray(opts.itunesTopAlbums) ? opts.itunesTopAlbums : [];
    var itunesByNorm = Object.create(null);
    for (var iti = 0; iti < itunesList.length; iti += 1) {
      var itItem = itunesList[iti];
      if (!itItem || !trimStr(itItem.name)) continue;
      var itNorm = normalizeTrackComparisonTitle(stripEditionSuffix(itItem.name) || itItem.name);
      if (itNorm && !Object.prototype.hasOwnProperty.call(itunesByNorm, itNorm)) {
        itunesByNorm[itNorm] = {
          rank: iti,
          imageUrl: trimStr(itItem.imageUrl || '')
        };
      }
    }

    var matchedLb = [];
    var matchedItunes = [];
    var unmatched = [];
    for (var k = 0; k < deduped.length; k += 1) {
      var cand = deduped[k];
      var candNorm = cand._normTitle;
      delete cand._normTitle;
      var lbHit = (cand.id && Object.prototype.hasOwnProperty.call(lbByMbid, cand.id))
        ? lbByMbid[cand.id]
        : (candNorm && Object.prototype.hasOwnProperty.call(lbByNorm, candNorm) ? lbByNorm[candNorm] : null);
      var itHit = (candNorm && Object.prototype.hasOwnProperty.call(itunesByNorm, candNorm))
        ? itunesByNorm[candNorm]
        : null;

      if (lbHit) {
        cand._rank = lbHit.rank;
        var lbFallback = lbHit.imageUrl || (itHit ? itHit.imageUrl : '');
        if (lbFallback) {
          cand.fallbackCoverUrl = lbFallback;
        }
        matchedLb.push(cand);
      } else if (itHit) {
        cand._rank = itHit.rank;
        if (itHit.imageUrl) {
          cand.fallbackCoverUrl = itHit.imageUrl;
        }
        matchedItunes.push(cand);
      } else {
        unmatched.push(cand);
      }
    }

    matchedLb.sort(function (a, b) { return a._rank - b._rank; });
    matchedItunes.sort(function (a, b) { return a._rank - b._rank; });
    var matched = matchedLb.concat(matchedItunes);
    for (var m = 0; m < matched.length; m += 1) {
      delete matched[m]._rank;
    }

    // If ListenBrainz/iTunes missed or matched < 4, randomly sample remaining studio albums.
    var randomFill = shuffleWithRandomFn(unmatched, opts.randomFn);
    return matched.concat(randomFill).slice(0, 4);
  }

  function stripWikiLinkSyntax(str) {
    return trimStr(
      String(str || '')
        .replace(/\[\[(?:[^|\]]+\|)?([^\]]+)\]\]/g, '$1')
        .replace(/'{2,}/g, '')
        .replace(/<[^>]+>/g, '')
        .replace(/\{\{[^}]*\}\}/g, '')
    );
  }

  function extractProductionDiscographySection(wikitext) {
    var text = String(wikitext || '');
    if (!text) {
      return { text: '', isDiscographySection: false };
    }
    var headingRe = /^(={2,4})\s*([^=\n]+?)\s*={2,4}\s*$/gm;
    var match;
    var sections = [];
    while ((match = headingRe.exec(text)) !== null) {
      sections.push({
        level: match[1].length,
        title: trimStr(match[2]),
        start: match.index + match[0].length,
        headingIdx: match.index
      });
    }

    function getSectionBody(idx, maxLen) {
      var sec = sections[idx];
      var endIdx = text.length;
      for (var k = idx + 1; k < sections.length; k += 1) {
        if (sections[k].level <= sec.level) {
          endIdx = sections[k].headingIdx;
          break;
        }
      }
      return trimStr(text.slice(sec.start, endIdx)).slice(0, maxLen);
    }

    var specificProdRe = /^(?:selected\s+)?(?:production\s+discography|production\s+credits|as\s+(?:a\s+)?(?:record\s+)?producer|notable\s+production\s+works)$/i;
    for (var s = 0; s < sections.length; s += 1) {
      if (specificProdRe.test(sections[s].title)) {
        var specBody = getSectionBody(s, 4000);
        if (specBody) {
          return { text: specBody, isDiscographySection: true };
        }
      }
    }

    var preferredRe = /^(?:selected\s+)?(?:discography|selected\s+credits|notable\s+works|credits)$/i;
    for (var i = 0; i < sections.length; i += 1) {
      if (preferredRe.test(sections[i].title)) {
        var prefBody = getSectionBody(i, 4000);
        if (prefBody) {
          return { text: prefBody, isDiscographySection: true };
        }
      }
    }

    var careerRe = /^(?:career|music(?:al)?\s+career|producing\s+career|production\s+career|record\s+production|production|biography|history)$/i;
    for (var c = 0; c < sections.length; c += 1) {
      if (careerRe.test(sections[c].title)) {
        var careerBody = getSectionBody(c, 4000);
        if (careerBody) {
          return { text: careerBody, isDiscographySection: false };
        }
      }
    }

    var leadEnd = sections.length > 0 ? sections[0].headingIdx : text.length;
    return {
      text: trimStr(text.slice(0, Math.min(leadEnd, 3000))),
      isDiscographySection: false
    };
  }

  function parseProductionAlbumsFromWikitext(sectionText, personName, excludedAlbumTitle) {
    var raw = String(sectionText || '');
    if (!raw) {
      return [];
    }
    var personKey = normalizeArtistComparisonKey(personName);
    var excludedNorm = normalizeTrackComparisonTitle(stripEditionSuffix(excludedAlbumTitle || '') || excludedAlbumTitle || '');
    var seen = Object.create(null);
    var out = [];
    var lines = raw.split(/\r?\n/);

    for (var i = 0; i < lines.length; i += 1) {
      var rawLine = trimStr(lines[i]);
      if (!rawLine || /^={2,}/.test(rawLine) || /^\{\{|\}\}/.test(rawLine) || /^\|\s*[a-z_]+\s*=/i.test(rawLine)) {
        continue;
      }
      // Convert bold-italic (''''') to italics ('') and strip bold (''') so '''Person Name''' is never matched as ''Album''.
      var line = rawLine.replace(/'''''/g, '\'\'').replace(/'''/g, '');
      if (/^\{|\|-|!\s/.test(line) && line.indexOf('\'\'') === -1) {
        continue;
      }
      var italicMatch = line.match(/''(?:\[\[([^|\]]+\|)?([^\]]+)\]\]|([^'\n]{2,90}))''/);
      if (!italicMatch) {
        continue;
      }
      var albumTitle = trimStr(italicMatch[2] || italicMatch[3] || '');
      if (!albumTitle || albumTitle.length < 2 || /\bdiscography\b/i.test(albumTitle)) {
        continue;
      }
      var normTitle = normalizeTrackComparisonTitle(stripEditionSuffix(albumTitle) || albumTitle);
      if (!normTitle || seen[normTitle] || (excludedNorm && normTitle === excludedNorm)) {
        continue;
      }

      var yearMatch = line.match(/\b(19\d{2}|20\d{2})\b/);
      var year = yearMatch ? yearMatch[1] : '';

      var remainder = line.replace(italicMatch[0], ' ');
      var artistName = '';
      var linkRe = /\[\[(?:[^|\]]+\|)?([^\]]+)\]\]/g;
      var lm;
      while ((lm = linkRe.exec(remainder)) !== null) {
        var candArt = trimStr(lm[1]);
        var candKey = normalizeArtistComparisonKey(candArt);
        if (!candArt || candKey === personKey || /^\d{4}$/.test(candArt) || /\b(?:records|recordings|music|studio|grammy|producer|engineer|album)\b/i.test(candArt)) {
          continue;
        }
        artistName = candArt;
        break;
      }

      if (!artistName) {
        var plainParts = stripWikiLinkSyntax(remainder).split(/\s*(?:[-–—]|\|\|)\s*/);
        for (var pi = 0; pi < plainParts.length; pi += 1) {
          var part = trimStr(plainParts[pi]).replace(/^\(?\d{4}\)?[:\s]*/, '').replace(/\s*\(?\d{4}\)?$/, '').trim();
          var partKey = normalizeArtistComparisonKey(part);
          if (part && part.length >= 2 && part.length <= 60 && partKey !== personKey && !/^(?:producer|co-producer|engineer|mixing|mixed|mastering|album|lp|ep)$/i.test(part)) {
            artistName = part;
            break;
          }
        }
      }

      seen[normTitle] = true;
      out.push({
        id: '',
        title: albumTitle,
        year: year,
        artist: artistName || trimStr(personName),
        coverUrl: ''
      });
      if (out.length >= 4) {
        break;
      }
    }
    return out;
  }

  function formatRelationLabel(relType) {
    var raw = trimStr(relType).toLowerCase();
    if (raw === 'member of band') return 'Member of';
    if (raw === 'founder') return 'Founded';
    if (raw === 'collaboration') return 'Collaborated with';
    if (raw === 'supporting musician') return 'Played with';
    if (raw === 'vocal supporting musician') return 'Vocals with';
    if (raw === 'instrumental supporting musician') return 'Instruments with';
    if (raw === 'tribute') return 'Tribute';
    if (raw === 'teacher' || raw === 'student') return 'Mentorship';
    return raw ? (raw.charAt(0).toUpperCase() + raw.slice(1)) : 'Connected to';
  }

  function extractArtistConnections(artistData, selfName, contextArtistName) {
    var rels = artistData && Array.isArray(artistData.relations) ? artistData.relations : [];
    if (rels.length === 0) {
      return [];
    }
    var selfKey = normalizeArtistComparisonKey(selfName);
    var ctxKey = normalizeArtistComparisonKey(contextArtistName);
    var seen = Object.create(null);
    var out = [];

    for (var i = 0; i < rels.length; i += 1) {
      var r = rels[i];
      if (!r || !r.artist || !trimStr(r.artist.name)) {
        continue;
      }
      var targetName = trimStr(r.artist.name);
      var key = normalizeArtistComparisonKey(targetName);
      if (!key || key === selfKey || (ctxKey && key === ctxKey) || seen[key] || !isExplorableName(targetName)) {
        continue;
      }
      if (/^(?:is person|married|sibling|parent|child|relative)/i.test(String(r.type || ''))) {
        continue;
      }
      seen[key] = true;
      out.push({
        name: targetName,
        relation: formatRelationLabel(r.type || ''),
        mbid: r.artist.id || ''
      });
      if (out.length >= 4) {
        break;
      }
    }
    return out;
  }

  function buildPersonnelFromCredits(credits) {
    if (!credits || typeof credits !== 'object') {
      return [];
    }
    var order = [];
    var byPerson = Object.create(null);
    var groups = ['songwriting', 'production', 'performers', 'other'];
    for (var g = 0; g < groups.length; g += 1) {
      var list = Array.isArray(credits[groups[g]]) ? credits[groups[g]] : [];
      for (var i = 0; i < list.length; i += 1) {
        var entry = list[i];
        var name = entry && trimStr(entry.name);
        if (!isExplorableName(name)) {
          continue;
        }
        var pKey = normalizeArtistComparisonKey(name);
        if (!pKey) {
          continue;
        }
        if (!byPerson[pKey]) {
          byPerson[pKey] = { name: name, roles: [] };
          order.push(byPerson[pKey]);
        }
        var roles = Array.isArray(entry.roles) ? entry.roles : [];
        for (var r = 0; r < roles.length; r += 1) {
          var roleStr = trimStr(roles[r]);
          if (roleStr && byPerson[pKey].roles.indexOf(roleStr) === -1) {
            byPerson[pKey].roles.push(roleStr);
          }
        }
      }
    }
    return order.slice(0, 12);
  }

  function buildConnectionFallback(name, role, contextTrack) {
    var ctx = contextTrack || {};
    var cleanRole = trimStr(role);
    var title = trimStr(ctx.title);
    var artist = trimStr(ctx.artist);
    if (!title && !artist) {
      return '';
    }
    if (cleanRole && title && artist) {
      return cleanRole + ' on "' + title + '" by ' + artist + '.';
    }
    if (title && artist) {
      return 'Featured in connection with "' + title + '" by ' + artist + '.';
    }
    return artist ? ('Connected to ' + artist + '.') : '';
  }

  function buildTrackConnectionFallback(trackTitle, artist, contextTrack) {
    var ctx = contextTrack || {};
    var ctxTitle = trimStr(ctx.title);
    var ctxArtist = trimStr(ctx.artist);
    if (ctxTitle && ctxArtist) {
      return 'Recommended from "' + ctxTitle + '" by ' + ctxArtist + '.';
    }
    if (ctxTitle) {
      return 'Recommended from "' + ctxTitle + '".';
    }
    if (ctxArtist) {
      return 'Recommended alongside ' + ctxArtist + '.';
    }
    return '';
  }

  function extractSongwriterNames(credits) {
    var list = credits && Array.isArray(credits.songwriting) ? credits.songwriting : [];
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < list.length; i += 1) {
      var name = list[i] && trimStr(list[i].name);
      if (!isExplorableName(name)) {
        continue;
      }
      var key = normalizeArtistComparisonKey(name);
      if (!key || seen[key]) {
        continue;
      }
      seen[key] = true;
      out.push(name);
      if (out.length >= 4) {
        break;
      }
    }
    return out;
  }

  function findMatchingTrackDuration(tracks, trackTitle) {
    var targetNorm = normalizeTrackComparisonTitle(stripEditionSuffix(trackTitle || '') || trackTitle || '');
    if (!targetNorm || !Array.isArray(tracks) || tracks.length === 0) {
      return null;
    }
    for (var i = 0; i < tracks.length; i += 1) {
      var tr = tracks[i];
      if (!tr || !tr.title || typeof tr.durationSecs !== 'number' || tr.durationSecs <= 0) {
        continue;
      }
      var trNorm = normalizeTrackComparisonTitle(stripEditionSuffix(tr.title) || tr.title);
      if (trNorm === targetNorm) {
        return tr.durationSecs;
      }
    }
    return null;
  }

  function normalizeTracklistRows(tracklistRes) {
    if (!tracklistRes || !Array.isArray(tracklistRes.tracks)) {
      return [];
    }
    return tracklistRes.tracks.map(function (t) {
      return {
        number: t.numberLabel || t.discTrackNumber || t.position || '',
        title: trimStr(t.title),
        durationSecs: typeof t.durationSecs === 'number' ? t.durationSecs : null
      };
    }).filter(function (t) { return Boolean(t.title); });
  }

  function resolveTrackParentRelease(engine, artist, trackTitle, signal) {
    var recQueryParts = ['recording:"' + escapeLucenePhrase(trackTitle) + '"'];
    if (artist && !isPlaceholderArtist(artist)) {
      recQueryParts.push('artist:"' + escapeLucenePhrase(artist) + '"');
    }
    var recUrl = 'https://musicbrainz.org/ws/2/recording/?query=' +
      encodeURIComponent(recQueryParts.join(' AND ')) +
      '&fmt=json&limit=5';

    return engine._fetchMusicBrainzJson(recUrl, { signal: signal }).then(function (recRes) {
      if (isSignalAborted(signal)) {
        return null;
      }
      var recordings = (recRes && recRes.ok && recRes.data && Array.isArray(recRes.data.recordings))
        ? recRes.data.recordings
        : [];
      var bestRel = null;
      for (var i = 0; i < recordings.length; i += 1) {
        var rels = Array.isArray(recordings[i] && recordings[i].releases) ? recordings[i].releases : [];
        for (var r = 0; r < rels.length; r += 1) {
          var rel = rels[r];
          var rg = rel && rel['release-group'];
          if (rel && rel.title && rg && rg.id) {
            var prim = String(rg['primary-type'] || '');
            var sec = Array.isArray(rg['secondary-types']) ? rg['secondary-types'] : [];
            var isComp = sec.some(function (s) { return EXCLUDED_RG_SECONDARY_RE.test(trimStr(s)); });
            if (prim === 'Album' && !isComp) {
              bestRel = { album: trimStr(rel.title), rgId: rg.id };
              break;
            }
            if (!bestRel) {
              bestRel = { album: trimStr(rel.title), rgId: rg.id };
            }
          }
        }
        if (bestRel && bestRel.album) {
          break;
        }
      }
      return bestRel;
    });
  }

  function attach(MetadataEngine) {
    /**
     * Resolves an artist/collaborator Rabbit Hole node progressively:
     * 1) Immediate Wikipedia bio + portrait (reusing cached collaborator data when present)
     * 2) Lazy MusicBrainz artist -> studio release-groups + artist relations
     */
    MetadataEngine.prototype.fetchExplorePerson = function (params, options) {
      var self = this;
      var p = params || {};
      var opts = options || {};
      var signal = opts.signal || null;
      var onPartial = typeof opts.onPartial === 'function' ? opts.onPartial : null;
      var name = trimStr(p.name);
      var role = trimStr(p.role);
      var contextTrack = p.contextTrack || {};
      var knownSummary = trimStr(p.knownSummary);

      if (!isExplorableName(name)) {
        return Promise.resolve(null);
      }

      var settings = self._safeGetSettings();
      if (settings.demo && settings.demo.enabled) {
        var mockMod = root.BluOSTV && root.BluOSTV.MockBluOS;
        if (mockMod && typeof mockMod.getMockExploreNode === 'function') {
          return Promise.resolve(mockMod.getMockExploreNode('person', p));
        }
      }

      var ttls = extractCacheTtlDays(settings);
      var apis = extractApiSettings(settings);
      var isProdRole = isProductionRole(role);
      var isHeb = containsHebrewScript(name);
      var lang = isHeb ? 'he' : 'en';
      var cacheVariant = [
        lang,
        apis.listenbrainzToken ? 'lbtok' : 'nolbtok',
        isProdRole ? ('prod:' + (apis.geminiApiKey ? 'gem' : 'nogem')) : 'std'
      ].join(':');
      var exploreCacheKey = buildVersionedCacheKey('explorePerson', cacheVariant, name, '', '');
      var collabCacheKey = buildVersionedCacheKey('collaborator', lang, name, '', '');

      function emitPartial(payload) {
        if (onPartial && !isSignalAborted(signal)) {
          try {
            onPartial(payload);
          } catch (_err) {
            // Ignore partial UI callback errors
          }
        }
      }

      return self._cacheGet(exploreCacheKey, ttls.standardTtlDays).then(function (cachedPerson) {
        if (cachedPerson && typeof cachedPerson === 'object') {
          self._logDecision('metadata.explore.person', 'cache_hit', { name: name });
          return Object.assign({}, cachedPerson, {
            role: role || cachedPerson.role || '',
            connectionSummary: knownSummary || buildConnectionFallback(name, role, contextTrack) || cachedPerson.connectionSummary || ''
          });
        }

        // Phase A: Fast Wikipedia bio + portrait (check collaborator cache first)
        var wikiPromise = self._cacheGet(collabCacheKey, ttls.standardTtlDays).then(function (collabCached) {
          if (collabCached && typeof collabCached === 'object' && !collabCached.notFound && trimStr(collabCached.extract)) {
            return collabCached;
          }
          var candidates = [
            name,
            name + ' (musician)',
            name + ' (band)',
            name + ' (record producer)',
            name + ' (singer)',
            name + ' (composer)',
            name + ' (guitarist)'
          ];
          if (isHeb) {
            candidates = buildArtistWikiCandidates(name, true);
          }
          return self._fetchWikipediaSummary(candidates, signal, lang, function (summaryObj) {
            return isValidArtistWikipediaSummary(summaryObj) || isMusicRelatedWikipediaSummary(summaryObj, name);
          }).then(function (directWiki) {
            if (directWiki && trimStr(directWiki.extract)) {
              return directWiki;
            }
            return self._searchArtistWikipediaSummary(name, signal);
          });
        });

        return wikiPromise.then(function (wikiObj) {
          if (isSignalAborted(signal)) {
            return null;
          }

          var resolvedName = trimStr((wikiObj && wikiObj.title) ? wikiObj.title.replace(/\s*\([^)]*\)\s*$/, '') : name) || name;
          var bio = wikiObj && trimStr(wikiObj.extract) ? normalizeMultiline(wikiObj.extract) : '';
          var subtitle = wikiObj && trimStr(wikiObj.description) ? trimStr(wikiObj.description) : role;
          var thumbUrl = wikiObj && trimStr(wikiObj.thumbUrl) ? trimStr(wikiObj.thumbUrl) : trimStr(p.knownThumbUrl || '');
          var connectionSummary = knownSummary || buildConnectionFallback(name, role, contextTrack);

          var partialPayload = {
            kind: 'person',
            name: resolvedName,
            queryName: name,
            role: role,
            subtitle: subtitle,
            thumbUrl: thumbUrl,
            bio: bio,
            connectionSummary: connectionSummary,
            albums: [],
            connections: [],
            loadingAlbums: true,
            source: wikiObj ? 'wikipedia' : 'none',
            sourceLabel: wikiObj ? 'Wikipedia' : ''
          };
          emitPartial(partialPayload);

          // Phase B: Lazy MusicBrainz artist -> studio albums (+ parallel iTunes Search & optional ListenBrainz Popularity) + artist relations
          var artistSearchUrl = 'https://musicbrainz.org/ws/2/artist/?query=' +
            encodeURIComponent('artist:"' + escapeLucenePhrase(name) + '"') +
            '&fmt=json&limit=5';

          var itunesQueryName = resolvedName || name;
          var itunesCountryParam = (isHeb || containsHebrewScript(itunesQueryName)) ? '&country=IL' : '';
          var itunesTopPromise = self._fetchJson(
            'https://itunes.apple.com/search?term=' +
            encodeURIComponent(itunesQueryName) +
            '&entity=album&attribute=artistTerm&limit=25' +
            itunesCountryParam,
            { signal: signal }
          ).then(function (itRes) {
            if (!itRes || !itRes.ok || !itRes.data || !Array.isArray(itRes.data.results)) {
              return [];
            }
            return itRes.data.results.map(function (a) {
              return {
                name: trimStr(a && a.collectionName),
                imageUrl: upgradeItunesArtworkUrl(a && a.artworkUrl100, 300)
              };
            }).filter(function (a) { return Boolean(a.name); });
          }).catch(function () { return []; });

          function fetchProductionAlbumsFallback(currentCount) {
            if (!isProdRole || currentCount >= 2 || !wikiObj || !trimStr(wikiObj.title)) {
              return Promise.resolve([]);
            }
            return self._fetchWikipediaWikitext([{
              title: wikiObj.title,
              lang: wikiObj.lang || lang
            }], signal).then(function (wikiPage) {
              if (isSignalAborted(signal) || !wikiPage || !trimStr(wikiPage.wikitext)) {
                return [];
              }
              var sectionInfo = extractProductionDiscographySection(wikiPage.wikitext);
              var sectionText = sectionInfo.text;
              var detAlbums = sectionInfo.isDiscographySection
                ? parseProductionAlbumsFromWikitext(sectionText, resolvedName, contextTrack.album)
                : [];
              if (!apis.geminiApiKey) {
                return detAlbums;
              }

              var snippet = (sectionText || wikiPage.wikitext).slice(0, 3500);
              var wikiFold = foldLatinDiacritics(wikiPage.wikitext).toLowerCase();
              var excludedNorm = normalizeTrackComparisonTitle(stripEditionSuffix(contextTrack.album || '') || contextTrack.album || '');
              var prompt = [
                'Extract up to 4 famous or landmark albums produced, engineered, or mixed by "' + resolvedName + '" strictly from the Wikipedia wikitext below.',
                contextTrack.album ? ('Exclude "' + contextTrack.album + '".') : '',
                'Return ONLY a JSON array of objects: [{"title":"Album Title","artist":"Primary Artist","year":"YYYY"}].',
                'STRICT GROUNDING: Only include albums explicitly named in the wikitext below. Never invent albums.',
                '\nWikipedia Wikitext:\n' + snippet
              ].filter(Boolean).join('\n');

              return self._callGemini(prompt, {
                responseMimeType: 'application/json',
                temperature: 0.1,
                tier: 'structured',
                skipSettleDelay: true,
                signal: signal
              }).then(function (gemRes) {
                if (isSignalAborted(signal) || !gemRes || !gemRes.ok || !gemRes.text) {
                  return detAlbums;
                }
                var parsed = parseJsonSafely(gemRes.text);
                if (!Array.isArray(parsed)) {
                  return detAlbums;
                }
                var verified = [];
                var seenNorms = Object.create(null);
                for (var gi = 0; gi < parsed.length; gi += 1) {
                  var item = parsed[gi];
                  var gTitle = item && trimStr(item.title);
                  if (!gTitle) continue;
                  var gNorm = normalizeTrackComparisonTitle(stripEditionSuffix(gTitle) || gTitle);
                  if (!gNorm || seenNorms[gNorm] || (excludedNorm && gNorm === excludedNorm)) continue;
                  var gFold = foldLatinDiacritics(gTitle).toLowerCase();
                  if (wikiFold.indexOf(gFold) === -1 && wikiFold.indexOf(gNorm) === -1) {
                    continue;
                  }
                  seenNorms[gNorm] = true;
                  verified.push({
                    id: '',
                    title: gTitle,
                    year: trimStr(item.year || '').slice(0, 4),
                    artist: trimStr(item.artist) || resolvedName,
                    coverUrl: ''
                  });
                  if (verified.length >= 4) break;
                }
                if (parsed.length > 0) {
                  for (var di = 0; di < detAlbums.length && verified.length < 4; di += 1) {
                    var dNorm = normalizeTrackComparisonTitle(stripEditionSuffix(detAlbums[di].title) || detAlbums[di].title);
                    if (dNorm && !seenNorms[dNorm]) {
                      seenNorms[dNorm] = true;
                      verified.push(detAlbums[di]);
                    }
                  }
                }
                return verified;
              }).catch(function () { return detAlbums; });
            }).catch(function () { return []; });
          }

          return Promise.all([
            self._fetchMusicBrainzJson(artistSearchUrl, { signal: signal }),
            itunesTopPromise
          ]).then(function (headPair) {
            if (isSignalAborted(signal)) {
              return null;
            }
            var mbSearchRes = headPair[0];
            var itunesTopAlbums = Array.isArray(headPair[1]) ? headPair[1] : [];
            var artists = (mbSearchRes && mbSearchRes.ok && mbSearchRes.data && Array.isArray(mbSearchRes.data.artists))
              ? mbSearchRes.data.artists
              : [];
            var bestArtist = null;
            var bestScore = -Infinity;
            for (var i = 0; i < artists.length; i += 1) {
              var sc = scoreMusicBrainzArtistCandidate(artists[i], name);
              if (sc > bestScore) {
                bestScore = sc;
                bestArtist = artists[i];
              }
            }

            if (!bestArtist || !bestArtist.id || bestScore < 40) {
              return fetchProductionAlbumsFallback(0).then(function (prodAlbums) {
                if (isSignalAborted(signal)) {
                  return null;
                }
                var fallbackOnly = Object.assign({}, partialPayload, {
                  albums: prodAlbums,
                  loadingAlbums: false
                });
                if (bio || prodAlbums.length > 0) {
                  return self._cacheSet(exploreCacheKey, fallbackOnly, ttls.standardTtlDays).then(function () {
                    return fallbackOnly;
                  });
                }
                return fallbackOnly;
              });
            }

            var mbid = bestArtist.id;
            var rgUrl = 'https://musicbrainz.org/ws/2/release-group?artist=' +
              encodeURIComponent(mbid) +
              '&type=album&limit=100&fmt=json';
            var relUrl = 'https://musicbrainz.org/ws/2/artist/' +
              encodeURIComponent(mbid) +
              '?inc=artist-rels&fmt=json';

            var lbTopRgPromise = apis.listenbrainzToken
              ? self._fetchJson(
                  'https://api.listenbrainz.org/1/popularity/top-release-groups-for-artist/' +
                  encodeURIComponent(mbid),
                  {
                    headers: { Authorization: 'Token ' + apis.listenbrainzToken },
                    signal: signal
                  }
                ).then(function (lbRes) {
                  if (!lbRes || !lbRes.ok || !Array.isArray(lbRes.data)) {
                    return [];
                  }
                  return lbRes.data.map(function (item) {
                    var rel = (item && item.release) || {};
                    return {
                      releaseGroupMbid: trimStr(item && item.release_group_mbid),
                      name: trimStr(rel.name),
                      imageUrl: buildCoverArtArchiveImageUrl(rel.caa_release_mbid, rel.caa_id, 250)
                    };
                  }).filter(function (entry) {
                    return Boolean(entry.releaseGroupMbid || entry.name);
                  });
                }).catch(function () { return []; })
              : Promise.resolve([]);

            return Promise.all([
              self._fetchMusicBrainzJson(rgUrl, { signal: signal }),
              lbTopRgPromise
            ]).then(function (rgPair) {
              if (isSignalAborted(signal)) {
                return null;
              }
              var rgRes = rgPair[0];
              var lbTopRgs = Array.isArray(rgPair[1]) ? rgPair[1] : [];
              var rawRgs = (rgRes && rgRes.ok && rgRes.data && Array.isArray(rgRes.data['release-groups']))
                ? rgRes.data['release-groups']
                : [];
              var essentialAlbums = selectEssentialReleaseGroups(
                rawRgs,
                bestArtist.name || resolvedName,
                contextTrack.album,
                {
                  listenbrainzTopReleaseGroups: lbTopRgs,
                  itunesTopAlbums: itunesTopAlbums,
                  randomFn: opts.randomFn
                }
              );

              return Promise.all([
                self._fetchMusicBrainzJson(relUrl, { signal: signal }),
                fetchProductionAlbumsFallback(essentialAlbums.length)
              ]).then(function (tailPair) {
                if (isSignalAborted(signal)) {
                  return null;
                }
                var relRes = tailPair[0];
                var prodAlbums = Array.isArray(tailPair[1]) ? tailPair[1] : [];
                if (prodAlbums.length > 0 && essentialAlbums.length < 4) {
                  var seenAlb = Object.create(null);
                  essentialAlbums.forEach(function (ea) {
                    seenAlb[normalizeTrackComparisonTitle(stripEditionSuffix(ea.title) || ea.title)] = true;
                  });
                  for (var pi = 0; pi < prodAlbums.length && essentialAlbums.length < 4; pi += 1) {
                    var pNorm = normalizeTrackComparisonTitle(stripEditionSuffix(prodAlbums[pi].title) || prodAlbums[pi].title);
                    if (pNorm && !seenAlb[pNorm]) {
                      seenAlb[pNorm] = true;
                      essentialAlbums.push(prodAlbums[pi]);
                    }
                  }
                }

                var relData = (relRes && relRes.ok && relRes.data) ? relRes.data : null;
                var connections = extractArtistConnections(relData, bestArtist.name || resolvedName, contextTrack.artist);
                var lbMbidSet = Object.create(null);
                var lbNameSet = Object.create(null);
                lbTopRgs.forEach(function (lb) {
                  if (lb.releaseGroupMbid) lbMbidSet[lb.releaseGroupMbid] = true;
                  var ln = normalizeTrackComparisonTitle(stripEditionSuffix(lb.name) || lb.name);
                  if (ln) lbNameSet[ln] = true;
                });
                var itunesNameSet = Object.create(null);
                itunesTopAlbums.forEach(function (it) {
                  var inorm = normalizeTrackComparisonTitle(stripEditionSuffix(it.name) || it.name);
                  if (inorm) itunesNameSet[inorm] = true;
                });
                var usedListenBrainz = essentialAlbums.some(function (ea) {
                  return Boolean(
                    (ea.id && lbMbidSet[ea.id]) ||
                    lbNameSet[normalizeTrackComparisonTitle(stripEditionSuffix(ea.title) || ea.title)]
                  );
                });
                var usedItunes = essentialAlbums.some(function (ea) {
                  return Boolean(itunesNameSet[normalizeTrackComparisonTitle(stripEditionSuffix(ea.title) || ea.title)]);
                });
                var sourceParts = [];
                if (wikiObj) sourceParts.push('Wikipedia');
                if (essentialAlbums.length > 0 || connections.length > 0) sourceParts.push('MusicBrainz');
                if (usedListenBrainz) sourceParts.push('ListenBrainz');
                if (usedItunes) sourceParts.push('iTunes');

                var finalPayload = {
                  kind: 'person',
                  name: resolvedName,
                  queryName: name,
                  mbid: mbid,
                  role: role,
                  subtitle: subtitle || trimStr(bestArtist.disambiguation),
                  thumbUrl: thumbUrl,
                  bio: bio,
                  connectionSummary: connectionSummary,
                  albums: essentialAlbums,
                  connections: connections,
                  loadingAlbums: false,
                  source: sourceParts.length > 0 ? sourceParts.join('+').toLowerCase() : 'none',
                  sourceLabel: sourceParts.join(' \u2022 ')
                };

                self._logDecision('metadata.explore.person', 'resolved', {
                  name: resolvedName,
                  mbid: mbid,
                  albumsCount: essentialAlbums.length,
                  connectionsCount: connections.length,
                  hasBio: Boolean(bio)
                });

                if (bio || essentialAlbums.length > 0 || connections.length > 0) {
                  return self._cacheSet(exploreCacheKey, finalPayload, ttls.standardTtlDays).then(function () {
                    return finalPayload;
                  });
                }
                return finalPayload;
              });
            });
          });
        });
      });
    };

    /**
     * Resolves an Album (or Recommended Track -> parent release) Rabbit Hole node.
     * Falls back seamlessly to `fetchExplorePerson` if a track has no resolvable release.
     */
    MetadataEngine.prototype.fetchExploreAlbum = function (params, options) {
      var self = this;
      var p = params || {};
      var opts = options || {};
      var signal = opts.signal || null;
      var onPartial = typeof opts.onPartial === 'function' ? opts.onPartial : null;
      var artist = trimStr(p.artist);
      var album = trimStr(p.album);
      var trackTitle = trimStr(p.trackTitle);
      var releaseGroupId = trimStr(p.releaseGroupId);

      if (!album && !trackTitle && isExplorableName(artist)) {
        return self.fetchExplorePerson({
          name: artist,
          role: 'Artist',
          contextTrack: p.contextTrack || {}
        }, opts);
      }
      if (!album && !trackTitle) {
        return Promise.resolve(null);
      }

      var settings = self._safeGetSettings();
      if (settings.demo && settings.demo.enabled) {
        var mockMod = root.BluOSTV && root.BluOSTV.MockBluOS;
        if (mockMod && typeof mockMod.getMockExploreNode === 'function') {
          return Promise.resolve(mockMod.getMockExploreNode('album', p));
        }
      }

      var ttls = extractCacheTtlDays(settings);

      function emitPartial(payload) {
        if (onPartial && !isSignalAborted(signal)) {
          try {
            onPartial(payload);
          } catch (_err) {
            // Ignore partial UI callback errors
          }
        }
      }

      // If clicked from a Recommended Track without an album name, resolve parent release-group first.
      var targetResolutionPromise;
      if (album) {
        targetResolutionPromise = Promise.resolve({
          artist: artist,
          album: album,
          releaseGroupId: releaseGroupId,
          highlightTrack: trackTitle
        });
      } else {
        targetResolutionPromise = resolveTrackParentRelease(self, artist, trackTitle, signal).then(function (bestRel) {
          if (isSignalAborted(signal)) {
            return null;
          }
          if (!bestRel || !bestRel.album) {
            return { fallbackToArtist: true };
          }
          return {
            artist: artist,
            album: bestRel.album,
            releaseGroupId: bestRel.rgId,
            highlightTrack: trackTitle
          };
        });
      }

      return targetResolutionPromise.then(function (target) {
        if (!target || isSignalAborted(signal)) {
          return null;
        }
        if (target.fallbackToArtist) {
          return self.fetchExplorePerson({
            name: artist,
            role: trackTitle ? ('Track: ' + trackTitle) : 'Recommended Artist',
            contextTrack: p.contextTrack || {}
          }, opts);
        }

        var cacheKey = buildVersionedCacheKey('exploreAlbum', target.releaseGroupId || '', target.artist, target.album, '');
        return self._cacheGet(cacheKey, ttls.standardTtlDays).then(function (cachedAlbum) {
          if (cachedAlbum && typeof cachedAlbum === 'object') {
            self._logDecision('metadata.explore.album', 'cache_hit', { album: target.album, artist: target.artist });
            return Object.assign({}, cachedAlbum, {
              highlightTrack: target.highlightTrack || cachedAlbum.highlightTrack || ''
            });
          }

          var synthTrack = {
            artist: target.artist,
            album: target.album,
            title: target.highlightTrack || target.album
          };

          var coverPromise = target.releaseGroupId
            ? Promise.resolve({
                url: 'https://coverartarchive.org/release-group/' + encodeURIComponent(target.releaseGroupId) + '/front-500',
                mbid: target.releaseGroupId,
                source: 'coverartarchive',
                sourceLabel: 'Cover Art Archive'
              })
            : self.fetchCoverArt(synthTrack, { signal: signal }).catch(function () { return { url: '' }; });

          var deepDivePromise = self.fetchAlbumDeepDive(synthTrack, { signal: signal }).catch(function () { return null; });

          return Promise.all([coverPromise, deepDivePromise]).then(function (head) {
            if (isSignalAborted(signal)) {
              return null;
            }
            var cover = head[0] || { url: '' };
            var dive = head[1] || null;
            var knownRg = target.releaseGroupId || (cover && cover.mbid) || '';

            var partialPayload = {
              kind: 'album',
              title: (dive && dive.title) || target.album,
              artist: (dive && dive.artist) || target.artist,
              year: (dive && dive.year) || '',
              label: (dive && dive.label) || '',
              genre: (dive && dive.genre) || '',
              coverUrl: trimStr((cover && cover.url) || (dive && dive.thumbUrl) || ''),
              synopsis: trimStr((dive && (dive.review || dive.description || dive.criticReview)) || ''),
              highlightTrack: target.highlightTrack || '',
              tracks: [],
              personnel: [],
              releaseGroupId: knownRg,
              loadingDetails: true,
              source: (dive && dive.source) || (cover && cover.source) || 'none',
              sourceLabel: (dive && dive.sourceLabel) || (cover && cover.sourceLabel) || ''
            };
            emitPartial(partialPayload);

            var tracklistPromise = self.fetchTracklist(synthTrack, {
              releaseGroupId: knownRg,
              coverArt: cover
            }, { signal: signal }).catch(function () { return null; });

            var creditsPromise = self.fetchCredits(synthTrack, { signal: signal }).catch(function () { return null; });

            return Promise.all([tracklistPromise, creditsPromise]).then(function (tail) {
              if (isSignalAborted(signal)) {
                return null;
              }
              var tracklistRes = tail[0];
              var creditsRes = tail[1];
              var tracks = normalizeTracklistRows(tracklistRes);
              var personnel = buildPersonnelFromCredits(creditsRes);
              var yearVal = partialPayload.year || formatYearFromDate(tracklistRes && tracklistRes.releaseDate) || '';

              var sourceLabels = [];
              [partialPayload.sourceLabel, tracklistRes && tracklistRes.sourceLabel, creditsRes && creditsRes.sourceLabel]
                .forEach(function (lbl) {
                  var clean = trimStr(lbl).replace(/^source:\s*/i, '');
                  if (clean && sourceLabels.indexOf(clean) === -1) {
                    sourceLabels.push(clean);
                  }
                });

              var finalPayload = Object.assign({}, partialPayload, {
                year: yearVal,
                tracks: tracks.slice(0, 18),
                personnel: personnel,
                loadingDetails: false,
                sourceLabel: sourceLabels.join(' \u2022 ')
              });

              self._logDecision('metadata.explore.album', 'resolved', {
                album: finalPayload.title,
                artist: finalPayload.artist,
                tracksCount: finalPayload.tracks.length,
                personnelCount: finalPayload.personnel.length
              });

              if (finalPayload.synopsis || finalPayload.tracks.length > 0 || finalPayload.personnel.length > 0) {
                return self._cacheSet(cacheKey, finalPayload, ttls.standardTtlDays).then(function () {
                  return finalPayload;
                });
              }
              return finalPayload;
            });
          });
        });
      });
    };

    /**
     * Resolves a Recommended Track hybrid Rabbit Hole node:
     * 1) Parallel free Wikipedia song summary + parent release lookup (zero Gemini calls)
     * 2) Parallel track/album credits + optional parent album cover/deep-dive/tracklist
     */
    MetadataEngine.prototype.fetchExploreTrack = function (params, options) {
      var self = this;
      var p = params || {};
      var opts = options || {};
      var signal = opts.signal || null;
      var onPartial = typeof opts.onPartial === 'function' ? opts.onPartial : null;
      var trackTitle = trimStr(p.trackTitle || p.title);
      var artist = trimStr(p.artist);
      var album = trimStr(p.album);
      var releaseGroupId = trimStr(p.releaseGroupId);
      var knownSummary = trimStr(p.knownSummary);
      var knownImageUrl = trimStr(p.knownImageUrl);
      var contextTrack = p.contextTrack || {};

      if (!trackTitle && isExplorableName(artist)) {
        return self.fetchExplorePerson({
          name: artist,
          role: 'Recommended Artist',
          knownSummary: knownSummary,
          contextTrack: contextTrack
        }, opts);
      }
      if (!trackTitle && !album) {
        return Promise.resolve(null);
      }

      var settings = self._safeGetSettings();
      if (settings.demo && settings.demo.enabled) {
        var mockMod = root.BluOSTV && root.BluOSTV.MockBluOS;
        if (mockMod && typeof mockMod.getMockExploreNode === 'function') {
          return Promise.resolve(mockMod.getMockExploreNode('track', p));
        }
      }

      var ttls = extractCacheTtlDays(settings);
      var isHeb = containsHebrewScript(trackTitle) || containsHebrewScript(artist);
      var lang = isHeb ? 'he' : 'en';
      var cacheKey = buildVersionedCacheKey('exploreTrack', lang, artist, album, trackTitle);

      function emitPartial(payload) {
        if (onPartial && !isSignalAborted(signal)) {
          try {
            onPartial(payload);
          } catch (_err) {
            // Ignore partial UI callback errors
          }
        }
      }

      return self._cacheGet(cacheKey, ttls.standardTtlDays).then(function (cachedTrack) {
        if (cachedTrack && typeof cachedTrack === 'object') {
          self._logDecision('metadata.explore.track', 'cache_hit', {
            title: trackTitle,
            artist: artist,
            album: album
          });
          return Object.assign({}, cachedTrack, {
            connectionSummary: knownSummary || cachedTrack.connectionSummary || '',
            coverUrl: cachedTrack.coverUrl || knownImageUrl || ''
          });
        }

        // Stage 1: Free Wikipedia song summary + parent release resolution (parallel, zero Gemini calls)
        var songCandidates = trackTitle
          ? buildMediaWikiCandidates(trackTitle, 'song', artist, isHeb)
          : [];
        var wikiSongPromise = songCandidates.length > 0
          ? self._fetchWikipediaSummary(songCandidates, signal, lang, function (wikiObj) {
              return isValidTrackWikipediaSummary(wikiObj, trackTitle, artist, album);
            }).catch(function () { return null; })
          : Promise.resolve(null);

        var parentReleasePromise = album
          ? Promise.resolve({ album: album, rgId: releaseGroupId })
          : resolveTrackParentRelease(self, artist, trackTitle, signal).catch(function () { return null; });

        return Promise.all([wikiSongPromise, parentReleasePromise]).then(function (stage1) {
          if (isSignalAborted(signal)) {
            return null;
          }
          var wikiSong = stage1[0] || null;
          var parentRel = stage1[1] || null;
          var resolvedAlbum = parentRel && trimStr(parentRel.album) ? trimStr(parentRel.album) : '';
          var resolvedRgId = (parentRel && trimStr(parentRel.rgId)) || releaseGroupId || '';
          var trackAbout = wikiSong && trimStr(wikiSong.extract) ? normalizeMultiline(wikiSong.extract) : '';
          var caaPartialUrl = resolvedRgId
            ? ('https://coverartarchive.org/release-group/' + encodeURIComponent(resolvedRgId) + '/front-500')
            : '';
          var partialCoverUrl = knownImageUrl || caaPartialUrl || trimStr(wikiSong && wikiSong.thumbUrl) || '';
          var connectionSummary = knownSummary || buildTrackConnectionFallback(trackTitle, artist, contextTrack);

          var partialSourceLabels = [];
          if (trackAbout) {
            partialSourceLabels.push('Wikipedia');
          }
          if (resolvedAlbum) {
            partialSourceLabels.push('MusicBrainz');
          }

          var partialPayload = {
            kind: 'track',
            title: trackTitle || resolvedAlbum,
            artist: artist,
            year: '',
            durationSecs: null,
            coverUrl: partialCoverUrl,
            connectionSummary: connectionSummary,
            trackAbout: trackAbout,
            songwriters: [],
            credits: [],
            creditsScope: '',
            parentAlbum: resolvedAlbum ? {
              title: resolvedAlbum,
              artist: artist,
              year: '',
              label: '',
              genre: '',
              coverUrl: knownImageUrl || caaPartialUrl || '',
              synopsis: '',
              tracks: [],
              releaseGroupId: resolvedRgId
            } : null,
            loadingDetails: true,
            source: trackAbout ? 'wikipedia' : (resolvedAlbum ? 'musicbrainz' : 'none'),
            sourceLabel: partialSourceLabels.join(' \u2022 ')
          };
          emitPartial(partialPayload);

          // Stage 2: Reuse existing fetchers for credits & parent album details (no new Gemini calls)
          var synthTrack = {
            artist: artist,
            album: resolvedAlbum || '',
            title: trackTitle
          };

          var creditsPromise = self.fetchCredits(synthTrack, { signal: signal }).catch(function () { return null; });

          var coverPromise;
          var deepDivePromise;
          var tracklistPromise;
          if (resolvedAlbum) {
            if (resolvedRgId) {
              coverPromise = Promise.resolve({
                url: caaPartialUrl,
                mbid: resolvedRgId,
                source: 'coverartarchive',
                sourceLabel: 'Cover Art Archive'
              });
            } else if (knownImageUrl) {
              coverPromise = Promise.resolve({ url: knownImageUrl, source: 'related', sourceLabel: '' });
            } else {
              coverPromise = self.fetchCoverArt(synthTrack, { signal: signal }).catch(function () { return { url: '' }; });
            }
            deepDivePromise = self.fetchAlbumDeepDive(synthTrack, { signal: signal }).catch(function () { return null; });
            tracklistPromise = self.fetchTracklist(synthTrack, {
              releaseGroupId: resolvedRgId
            }, { signal: signal }).catch(function () { return null; });
          } else {
            coverPromise = Promise.resolve(null);
            deepDivePromise = Promise.resolve(null);
            tracklistPromise = Promise.resolve(null);
          }

          return Promise.all([creditsPromise, coverPromise, deepDivePromise, tracklistPromise]).then(function (stage2) {
            if (isSignalAborted(signal)) {
              return null;
            }
            var creditsRes = stage2[0];
            var cover = stage2[1];
            var dive = stage2[2];
            var tracklistRes = stage2[3];

            var credits = buildPersonnelFromCredits(creditsRes).slice(0, 10);
            var songwriters = extractSongwriterNames(creditsRes);
            var creditsScope = trimStr(creditsRes && creditsRes.scope);
            var tracks = normalizeTracklistRows(tracklistRes);
            var durationSecs = findMatchingTrackDuration(tracks, trackTitle);
            var yearVal = (dive && dive.year) || formatYearFromDate(tracklistRes && tracklistRes.releaseDate) || '';
            var knownRg = resolvedRgId || trimStr(cover && cover.mbid) || '';
            var finalCoverUrl = trimStr((cover && cover.url) || knownImageUrl || (dive && dive.thumbUrl) || partialCoverUrl || '');

            var parentAlbumObj = null;
            if (resolvedAlbum) {
              parentAlbumObj = {
                title: (dive && dive.title) || resolvedAlbum,
                artist: (dive && dive.artist) || artist,
                year: yearVal,
                label: (dive && dive.label) || '',
                genre: (dive && dive.genre) || '',
                coverUrl: trimStr((cover && cover.url) || (dive && dive.thumbUrl) || ''),
                synopsis: trimStr((dive && (dive.review || dive.description || dive.criticReview)) || ''),
                tracks: tracks.slice(0, 18),
                releaseGroupId: knownRg
              };
            }

            var sourceLabels = [];
            [
              trackAbout ? 'Wikipedia' : '',
              dive && dive.sourceLabel,
              tracklistRes && tracklistRes.sourceLabel,
              creditsRes && creditsRes.sourceLabel
            ].forEach(function (lbl) {
              var clean = trimStr(lbl).replace(/^source:\s*/i, '');
              if (clean && sourceLabels.indexOf(clean) === -1) {
                sourceLabels.push(clean);
              }
            });

            var finalPayload = {
              kind: 'track',
              title: trackTitle || (parentAlbumObj ? parentAlbumObj.title : ''),
              artist: artist || (parentAlbumObj ? parentAlbumObj.artist : ''),
              year: yearVal,
              durationSecs: durationSecs,
              coverUrl: finalCoverUrl,
              connectionSummary: connectionSummary,
              trackAbout: trackAbout,
              songwriters: songwriters,
              credits: credits,
              creditsScope: creditsScope,
              parentAlbum: parentAlbumObj,
              loadingDetails: false,
              source: trackAbout
                ? 'wikipedia'
                : ((dive && dive.source) || (creditsRes && creditsRes.source) || (tracklistRes && tracklistRes.source) || 'none'),
              sourceLabel: sourceLabels.join(' \u2022 ')
            };

            self._logDecision('metadata.explore.track', 'resolved', {
              title: finalPayload.title,
              artist: finalPayload.artist,
              hasTrackAbout: Boolean(finalPayload.trackAbout),
              creditsCount: finalPayload.credits.length,
              hasParentAlbum: Boolean(finalPayload.parentAlbum)
            });

            var shouldCache = Boolean(
              finalPayload.trackAbout ||
              finalPayload.credits.length > 0 ||
              (finalPayload.parentAlbum && (finalPayload.parentAlbum.synopsis || finalPayload.parentAlbum.tracks.length > 0))
            );
            if (shouldCache) {
              return self._cacheSet(cacheKey, finalPayload, ttls.standardTtlDays).then(function () {
                return finalPayload;
              });
            }
            return finalPayload;
          });
        });
      });
    };
  }

  var MetadataExplore = {
    attach: attach,
    isExplorableName: isExplorableName,
    isProductionRole: isProductionRole,
    selectEssentialReleaseGroups: selectEssentialReleaseGroups,
    extractProductionDiscographySection: extractProductionDiscographySection,
    parseProductionAlbumsFromWikitext: parseProductionAlbumsFromWikitext,
    extractArtistConnections: extractArtistConnections,
    buildPersonnelFromCredits: buildPersonnelFromCredits
  };

  root.BluOSTV._MetadataExplore = MetadataExplore;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = MetadataExplore;
  }
})(typeof window !== 'undefined' ? window : globalThis);
