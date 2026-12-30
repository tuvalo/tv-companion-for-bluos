/**
 * metadata.js — MetadataEngine Orchestrator & Public BluOSTV.Metadata Facade
 *
 * Phase 4 orchestrator coordinating 5 cohesive metadata submodules loaded before
 * this file in index.html (and required automatically when loaded in Node):
 *   - metadata-utils.js   : normalization, cache versioning, Wikipedia & string helpers
 *   - metadata-clients.js : MetadataEngine constructor, HTTP/MB/Wiki/Gemini transport
 *   - metadata-catalog.js : coverArt, lyrics, artist, album, gallery, tracklist, related
 *   - metadata-credits.js : Wikipedia/MusicBrainz credits + album credits baseline
 *   - metadata-stories.js : anecdotes, collaborator crossovers, showcase whispers
 *
 * Exposes: window.BluOSTV.Metadata (and module.exports in Node tests).
 */
(function (root) {
  'use strict';

  var isNode = typeof require === 'function';
  var U = (root && root.BluOSTV && root.BluOSTV._MetadataUtils) ||
    (isNode ? require('./metadata-utils.js') : {});
  var Clients = (root && root.BluOSTV && root.BluOSTV._MetadataClients) ||
    (isNode ? require('./metadata-clients.js') : {});
  var Catalog = (root && root.BluOSTV && root.BluOSTV._MetadataCatalog) ||
    (isNode ? require('./metadata-catalog.js') : {});
  var Credits = (root && root.BluOSTV && root.BluOSTV._MetadataCredits) ||
    (isNode ? require('./metadata-credits.js') : {});
  var Stories = (root && root.BluOSTV && root.BluOSTV._MetadataStories) ||
    (isNode ? require('./metadata-stories.js') : {});
  var Explore = (root && root.BluOSTV && root.BluOSTV._MetadataExplore) ||
    (isNode ? require('./metadata-explore.js') : {});

  var MetadataEngine = Clients.MetadataEngine;
  var buildApiKeyDebugReport = Clients.buildApiKeyDebugReport;

  // Attach domain methods onto MetadataEngine.prototype in dependency order
  if (Catalog && typeof Catalog.attach === 'function') Catalog.attach(MetadataEngine);
  if (Credits && typeof Credits.attach === 'function') Credits.attach(MetadataEngine);
  if (Stories && typeof Stories.attach === 'function') Stories.attach(MetadataEngine);
  if (Explore && typeof Explore.attach === 'function') Explore.attach(MetadataEngine);

  var DEFAULT_GEMINI_MODEL = U.DEFAULT_GEMINI_MODEL;
  var CACHE_VERSIONS = U.CACHE_VERSIONS;
  var getAlbumSessionHelper = U.getAlbumSessionHelper;
  var trimStr = U.trimStr;
  var isPlaceholderArtist = U.isPlaceholderArtist;
  var isPlaceholderTitle = U.isPlaceholderTitle;
  var isNonTrackInput = U.isNonTrackInput;
  var isStationOnlyRadio = U.isStationOnlyRadio;
  var normalizeKeyPart = U.normalizeKeyPart;
  var buildVersionedCacheKey = U.buildVersionedCacheKey;
  var isObsoleteCacheKey = U.isObsoleteCacheKey;
  var normalizeTrack = U.normalizeTrack;
  var extractEnabledViews = U.extractEnabledViews;
  var parseJsonSafely = U.parseJsonSafely;
  var stripEditionSuffix = U.stripEditionSuffix;
  var buildSearchTitleVariants = U.buildSearchTitleVariants;
  var isAiRefusalOrErrorText = U.isAiRefusalOrErrorText;
  var isMusicRelatedWikipediaSummary = U.isMusicRelatedWikipediaSummary;
  var isValidTrackWikipediaSummary = U.isValidTrackWikipediaSummary;
  var isValidAlbumWikipediaSummary = U.isValidAlbumWikipediaSummary;
  var buildAvailableViews = U.buildAvailableViews;

  var buildTracklistViewData = Catalog.buildTracklistViewData;
  var extractPlaylistAlbumRun = Catalog.extractPlaylistAlbumRun;

  // =========================================================================
  // 1. FETCH-ALL ORCHESTRATION HELPERS
  // =========================================================================

  /** Creates empty fallback shapes shared across early-return and partial-error paths. */
  function createEmptySectionPlaceholders() {
    return {
      emptyLyrics: {
        synced: false,
        plainLyrics: '',
        lines: [],
        offsetMs: 0,
        instrumental: false,
        source: 'none',
        sourceLabel: ''
      },
      emptyCover: { url: '', source: 'none', sourceLabel: '' }
    };
  }

  /** Wraps a section promise to emit progressive UI callbacks without breaking rejection paths. */
  function wrapSectionNotifier(onSection) {
    return function notify(section, promise) {
      return promise.then(function (val) {
        if (onSection) {
          try {
            onSection(section, val);
          } catch (_err) {
            // ignore UI callback errors
          }
        }
        return val;
      });
    };
  }

  /** Shapes deterministic Demo Mode payloads returned by MockBluOS into fetchAll schema. */
  function buildDemoFetchResult(engine, norm, mockAll, enabledViews, emptyCover, emptyLyrics) {
    var demoCover = emptyCover;
    if (typeof mockAll.coverArt === 'string') {
      demoCover = { url: mockAll.coverArt, source: 'demo', sourceLabel: 'Demo Mode' };
    } else if (mockAll.coverArt && mockAll.coverArt.url) {
      demoCover = mockAll.coverArt;
    } else if (norm.image) {
      demoCover = { url: norm.image, source: 'bluos', sourceLabel: 'BluOS' };
    }

    var demoLyrics = (enabledViews.lyrics && mockAll.lyrics)
      ? engine._normalizeLyricsPayload(mockAll.lyrics)
      : emptyLyrics;
    var demoAnecdotes = (enabledViews.anecdotes && mockAll.anecdotes) ? mockAll.anecdotes : null;
    if (Array.isArray(demoAnecdotes)) {
      demoAnecdotes = {
        items: demoAnecdotes,
        isAiGenerated: false,
        badgeText: '',
        modelLabel: '',
        source: 'demo',
        sourceLabel: 'Demo Mode'
      };
    }
    var demoResult = {
      track: norm,
      coverArt: demoCover,
      lyrics: demoLyrics,
      artist: enabledViews.artist ? (mockAll.artist || null) : null,
      album: enabledViews.album ? (mockAll.album || null) : null,
      anecdotes: demoAnecdotes,
      credits: enabledViews.credits ? (mockAll.credits || null) : null,
      gallery: enabledViews.gallery ? (mockAll.gallery || null) : null,
      related: enabledViews.related ? (mockAll.related || null) : null
    };
    var demoViews = buildAvailableViews(demoResult, enabledViews);
    demoResult.views = demoViews.views;
    demoResult.shouldFallbackToShowcase = demoViews.shouldFallbackToShowcase;
    engine._logDecision('metadata.fetchAll', 'demo_resolved', {
      viewIds: demoViews.views.map(function (v) { return v.id; }),
      shouldFallbackToShowcase: demoViews.shouldFallbackToShowcase
    });
    return demoResult;
  }

  /**
   * Builds the early tracklist promise: reuses preserved tracklist across album tracks,
   * or waits for coverArt + credits so MusicBrainz release IDs can guide release matching.
   */
  function startEarlyTracklistTask(engine, norm, opts, enabledViews, notify, coverArtTask, creditsTask, emptyCover, tracklistFetchOpts) {
    var hasPreservedTracklistEarly = Boolean(
      opts.preservedTracklist &&
      Array.isArray(opts.preservedTracklist.tracks) &&
      opts.preservedTracklist.tracks.length >= 2
    );
    var needTracklistEarly = Boolean(
      enabledViews.tracklist &&
      norm.album &&
      !isPlaceholderArtist(norm.artist)
    );
    if (!needTracklistEarly) {
      return Promise.resolve(null);
    }
    if (hasPreservedTracklistEarly) {
      return notify('mbTracklist', Promise.resolve(opts.preservedTracklist));
    }
    return Promise.allSettled([coverArtTask, creditsTask]).then(function (head) {
      var liveAlbumSession = (typeof opts.getAlbumSession === 'function' ? opts.getAlbumSession() : null) ||
        opts.albumSession ||
        null;
      var livePlaylistQueue = (typeof opts.getPlaylistQueue === 'function' ? opts.getPlaylistQueue() : null) ||
        opts.playlistQueue ||
        null;
      var liveQueueRun = extractPlaylistAlbumRun(livePlaylistQueue, norm);
      var isAlbumActive = Boolean(liveAlbumSession && liveAlbumSession.active);
      if (!isAlbumActive && !liveQueueRun) {
        engine._logDecision('metadata.tracklist', 'skipped_non_album_context', {
          album: norm.album,
          albumSessionActive: false,
          hasMatchingQueueRun: false
        });
        return notify('mbTracklist', Promise.resolve(null));
      }
      var headCover = (head[0].status === 'fulfilled' && head[0].value) ? head[0].value : emptyCover;
      var headCredits = head[1].status === 'fulfilled' ? head[1].value : null;
      return notify('mbTracklist', engine.fetchTracklist(norm, {
        coverArt: headCover,
        credits: headCredits,
        releaseId: (headCredits && headCredits.releaseId) || '',
        releaseGroupId: (headCredits && headCredits.releaseGroupId) || (headCover && headCover.mbid) || '',
        preferredTrackCount: (liveQueueRun && liveQueueRun.songs ? liveQueueRun.songs.length : 0) ||
          (headCredits && headCredits.albumTotalTracks) || 0
      }, tracklistFetchOpts)).catch(function () {
        return null;
      });
    });
  }

  /**
   * Resolves dependent tail tasks (crossovers, gallery, showcase whispers, album credits baseline)
   * after the primary sections settle, then builds tracklist + available views.
   */
  function resolveTailSections(engine, norm, opts, enabledViews, notify, fetchOpts, headValues, captured, tracklistPromise) {
    var coverArt = headValues.coverArt;
    var lyrics = headValues.lyrics;
    var artist = headValues.artist;
    var album = headValues.album;
    var anecdotes = headValues.anecdotes;
    var credits = headValues.credits;
    var related = headValues.related;

    if (opts.signal && opts.signal.aborted) {
      return {
        track: norm,
        coverArt: coverArt,
        lyrics: lyrics,
        artist: artist,
        album: album,
        anecdotes: anecdotes,
        credits: credits,
        crossovers: null,
        gallery: null,
        tracklist: null,
        mbTracklist: null,
        whispers: null,
        related: related,
        views: [],
        shouldFallbackToShowcase: true
      };
    }

    var combined = {
      track: norm,
      coverArt: coverArt,
      lyrics: lyrics,
      artist: artist,
      album: album,
      anecdotes: anecdotes,
      credits: credits,
      crossovers: null,
      gallery: null,
      tracklist: null,
      mbTracklist: null,
      whispers: null,
      related: related
    };

    var settingsNow = engine._safeGetSettings();
    var showcaseRotOn = Boolean(settingsNow && settingsNow.ui && settingsNow.ui.showcaseAlbumRotation !== false);
    var showcaseWhisperOn = Boolean(settingsNow && settingsNow.ui && settingsNow.ui.showcaseAmbientWhisper !== false);
    var needGallery = Boolean(
      enabledViews.gallery ||
      (opts.albumSession && opts.albumSession.active && showcaseRotOn)
    );
    var needWhispers = Boolean(
      opts.showcaseActive &&
      showcaseWhisperOn &&
      opts.albumSession &&
      opts.albumSession.active
    );
    var needCrossovers = Boolean(
      credits &&
      (enabledViews.related || needWhispers) &&
      !isPlaceholderTitle(norm.title)
    );

    var crossoversPromise = needCrossovers
      ? notify('crossovers', engine.fetchCollaboratorCrossovers(norm, {
          credits: credits,
          excludedCollaborators: (opts.albumSession && Array.isArray(opts.albumSession.seenCollaborators))
            ? opts.albumSession.seenCollaborators
            : []
        }, fetchOpts)).catch(function (err) {
          if (!(fetchOpts.signal && fetchOpts.signal.aborted)) {
            engine._logDecision('metadata.crossovers', 'error', {
              message: err && err.message ? err.message : String(err || 'unknown')
            });
          }
          return null;
        })
      : Promise.resolve(null);

    var liveAlbumSessionTail = (typeof opts.getAlbumSession === 'function' ? opts.getAlbumSession() : null) ||
      opts.albumSession ||
      null;
    var hasPreservedGallery = Boolean(
      opts.preservedGallery &&
      Array.isArray(opts.preservedGallery.items) &&
      opts.preservedGallery.items.length > 0
    );
    var galleryPromise = needGallery
      ? (hasPreservedGallery
          ? notify('gallery', Promise.resolve(opts.preservedGallery))
          : notify('gallery', engine.fetchGallery(norm, {
              coverArt: coverArt,
              artist: artist,
              album: album,
              releaseGroupId: (credits && credits.releaseGroupId) || (coverArt && coverArt.mbid) || '',
              skipExternalRgLookup: !norm.album,
              albumSession: liveAlbumSessionTail
            }, fetchOpts)).catch(function () {
              return null;
            }))
      : Promise.resolve(null);

    var whispersPromise = crossoversPromise.then(function (resolvedCrossovers) {
      if (resolvedCrossovers && Array.isArray(resolvedCrossovers.items) && resolvedCrossovers.items.length > 0) {
        combined.crossovers = resolvedCrossovers;
        if (enabledViews.related) {
          var baseRelated = (related && typeof related === 'object')
            ? related
            : {
                artists: [],
                tracks: [],
                showBlurbs: true,
                isAiGenerated: false,
                source: 'wikipedia',
                sourceLabel: 'Wikipedia'
              };
          combined.related = Object.assign({}, baseRelated, {
            crossovers: resolvedCrossovers.items
          });
          notify('related', Promise.resolve(combined.related));
        }
      }
      if (!needWhispers) {
        return null;
      }
      return notify('whispers', engine.fetchShowcaseWhispers(norm, {
        trackKey: normalizeKeyPart(norm.title) + '::' + normalizeKeyPart(norm.artist) + '::' + normalizeKeyPart(norm.album),
        artist: artist,
        album: album,
        anecdotes: anecdotes,
        trackWiki: (anecdotes && anecdotes._resolvedTrackWiki) || null,
        credits: credits,
        crossovers: resolvedCrossovers || null,
        albumSession: opts.albumSession,
        albumBatch: Array.isArray(opts.preservedAlbumWhispers) ? opts.preservedAlbumWhispers : null
      }, fetchOpts)).catch(function () {
        return null;
      });
    });

    var albumHelperRef = getAlbumSessionHelper();
    var isCompilationAlbumTrack = Boolean(
      albumHelperRef &&
      typeof albumHelperRef.isCompilationAlbum === 'function' &&
      albumHelperRef.isCompilationAlbum(norm.album, norm.artist)
    );
    var needAlbumCreditsBaseline = Boolean(
      enabledViews.credits &&
      norm.album &&
      !isCompilationAlbumTrack &&
      !isPlaceholderArtist(norm.artist) &&
      !isNonTrackInput(norm)
    );
    var albumBaselinePromise = needAlbumCreditsBaseline
      ? tracklistPromise.then(function (resolvedMbTracklist) {
          var liveAlbumSession = (typeof opts.getAlbumSession === 'function' ? opts.getAlbumSession() : null) ||
            opts.albumSession ||
            null;
          var livePlaylistQueue = (typeof opts.getPlaylistQueue === 'function' ? opts.getPlaylistQueue() : null) ||
            opts.playlistQueue ||
            null;
          return engine.fetchAlbumCreditsBaseline(norm, {
            credits: credits,
            albumWikiPage: captured.albumWikiPage,
            mbReleaseData: captured.mbReleaseData,
            mbTracklist: resolvedMbTracklist,
            playlistQueue: livePlaylistQueue,
            albumSession: liveAlbumSession,
            preservedBaseline: opts.preservedAlbumBaseline || null
          }, fetchOpts).then(function (baselineRes) {
            if (baselineRes) {
              notify('albumCreditsBaseline', Promise.resolve(baselineRes));
            }
            return baselineRes;
          }).catch(function () {
            return null;
          });
        })
      : Promise.resolve(null);

    return Promise.all([galleryPromise, whispersPromise, tracklistPromise, crossoversPromise, albumBaselinePromise]).then(function (tailResults) {
      var gallery = tailResults[0];
      var whispers = tailResults[1];
      var mbTracklist = tailResults[2];
      var crossovers = tailResults[3];
      var albumCreditsBaseline = tailResults[4];

      combined.gallery = gallery;
      combined.whispers = whispers;
      combined.mbTracklist = mbTracklist;
      combined.albumCreditsBaseline = albumCreditsBaseline;
      combined.crossovers = crossovers || combined.crossovers || null;

      var finalLiveQueue = (typeof opts.getPlaylistQueue === 'function' ? opts.getPlaylistQueue() : null) ||
        opts.playlistQueue ||
        null;
      var finalLiveAlbumSession = (typeof opts.getAlbumSession === 'function' ? opts.getAlbumSession() : null) ||
        opts.albumSession ||
        null;
      combined.tracklist = enabledViews.tracklist
        ? buildTracklistViewData({
            status: norm,
            mbTracklist: mbTracklist,
            playlistQueue: finalLiveQueue,
            albumSession: finalLiveAlbumSession,
            canMovePlayback: opts.canMovePlayback,
            enablePlaybackControls: !(settingsNow && settingsNow.bluos && settingsNow.bluos.enablePlaybackControls === false)
          })
        : null;

      var viewSummary = buildAvailableViews(combined, enabledViews);
      combined.views = viewSummary.views;
      combined.shouldFallbackToShowcase = viewSummary.shouldFallbackToShowcase;
      engine._logDecision('metadata.fetchAll', 'completed', {
        viewIds: viewSummary.views.map(function (v) { return v.id; }),
        shouldFallbackToShowcase: viewSummary.shouldFallbackToShowcase,
        sections: {
          coverArt: coverArt && coverArt.source ? coverArt.source : 'none',
          lyrics: lyrics && lyrics.source ? (lyrics.source + (lyrics.synced ? ':synced' : (lyrics.plainLyrics ? ':plain' : ':empty'))) : 'none',
          artist: artist && artist.source ? artist.source : 'none',
          album: album && album.source ? album.source : 'none',
          anecdotes: anecdotes && anecdotes.source ? (anecdotes.source + ':' + (Array.isArray(anecdotes.items) ? anecdotes.items.length : 0)) : 'none',
          credits: credits && credits.source ? credits.source : 'none',
          creditsBaseline: (albumCreditsBaseline && albumCreditsBaseline.bySource)
            ? Object.keys(albumCreditsBaseline.bySource).join('+')
            : 'none',
          crossovers: combined.crossovers && Array.isArray(combined.crossovers.items) ? ('wikipedia:' + combined.crossovers.items.length) : 'none',
          gallery: gallery && Array.isArray(gallery.items) ? ('items:' + gallery.items.length) : 'none',
          tracklist: combined.tracklist && Array.isArray(combined.tracklist.tracks)
            ? (combined.tracklist.source + ':' + combined.tracklist.tracks.length)
            : 'none',
          whispers: whispers && Array.isArray(whispers.items)
            ? ('track:' + (whispers.trackItems ? whispers.trackItems.length : 0) + '/album:' + (whispers.albumItems ? whispers.albumItems.length : 0))
            : 'none',
          related: combined.related && combined.related.source ? combined.related.source : 'none'
        }
      });
      return combined;
    });
  }

  /**
   * Fetches all metadata sections concurrently via Promise.allSettled so slow or failing
   * providers never block the rest of the UI, and returns available views + showcase fallback flag.
   */
  MetadataEngine.prototype.fetchAll = function (track, options) {
    var self = this;
    var norm = normalizeTrack(track);
    var opts = options || {};
    var onSection = typeof opts.onSection === 'function' ? opts.onSection : null;
    var enabledViews = extractEnabledViews(self._safeGetSettings(), opts.enabledViews);
    var placeholders = createEmptySectionPlaceholders();
    var emptyLyrics = placeholders.emptyLyrics;
    var emptyCover = placeholders.emptyCover;

    if (!norm.title && !norm.artist && !norm.album) {
      self._logDecision('metadata.fetchAll', 'skipped_empty_track_identity', { enabledViews: enabledViews });
      var emptyMeta = {
        track: norm,
        coverArt: emptyCover,
        lyrics: emptyLyrics,
        artist: null,
        album: null,
        anecdotes: null,
        credits: null,
        related: null
      };
      var emptyViews = buildAvailableViews(emptyMeta, enabledViews);
      emptyMeta.views = emptyViews.views;
      emptyMeta.shouldFallbackToShowcase = emptyViews.shouldFallbackToShowcase;
      return Promise.resolve(emptyMeta);
    }

    self._logDecision('metadata.fetchAll', 'started', {
      title: norm.title,
      artist: norm.artist,
      album: norm.album,
      duration: norm.duration,
      enabledViews: enabledViews
    });

    var notify = wrapSectionNotifier(onSection);

    return self._getMockSection(norm, null).then(function (mockRes) {
      if (mockRes.handled && mockRes.value) {
        return buildDemoFetchResult(self, norm, mockRes.value, enabledViews, emptyCover, emptyLyrics);
      }

      if (isNonTrackInput(norm)) {
        self._logDecision('metadata.fetchAll', 'skipped_non_track_input', {
          title: norm.title,
          service: norm.service,
          streamUrl: norm.streamUrl
        });
        return notify('coverArt', self.fetchCoverArt(norm, { signal: opts.signal || null })).then(function (coverArt) {
          var nonTrackMeta = {
            track: norm,
            coverArt: coverArt || emptyCover,
            lyrics: emptyLyrics,
            artist: null,
            album: null,
            anecdotes: null,
            credits: null,
            crossovers: null,
            gallery: null,
            tracklist: null,
            mbTracklist: null,
            whispers: null,
            related: null,
            isNonTrackInput: true
          };
          var nonTrackViews = buildAvailableViews(nonTrackMeta, enabledViews);
          nonTrackMeta.views = nonTrackViews.views;
          nonTrackMeta.shouldFallbackToShowcase = nonTrackViews.shouldFallbackToShowcase;
          self._logDecision('metadata.fetchAll', 'completed_non_track_input', {
            viewIds: nonTrackViews.views.map(function (v) { return v.id; }),
            shouldFallbackToShowcase: nonTrackMeta.shouldFallbackToShowcase,
            coverArt: (coverArt && coverArt.source) ? coverArt.source : 'none'
          });
          return nonTrackMeta;
        });
      }

      if (isStationOnlyRadio(norm)) {
        self._logDecision('metadata.fetchAll', 'skipped_station_only_radio', {
          title: norm.title,
          station: norm.station,
          service: norm.service,
          streamUrl: norm.streamUrl
        });
        return notify('coverArt', self.fetchCoverArt(norm, { signal: opts.signal || null })).then(function (coverArt) {
          var stationMeta = {
            track: norm,
            coverArt: coverArt || emptyCover,
            lyrics: emptyLyrics,
            artist: null,
            album: null,
            anecdotes: null,
            credits: null,
            crossovers: null,
            gallery: null,
            tracklist: null,
            mbTracklist: null,
            whispers: null,
            related: null,
            isStationOnlyRadio: true
          };
          var stationViews = buildAvailableViews(stationMeta, enabledViews);
          stationMeta.views = stationViews.views;
          stationMeta.shouldFallbackToShowcase = stationViews.shouldFallbackToShowcase;
          self._logDecision('metadata.fetchAll', 'completed_station_only_radio', {
            viewIds: stationViews.views.map(function (v) { return v.id; }),
            shouldFallbackToShowcase: stationMeta.shouldFallbackToShowcase,
            coverArt: (coverArt && coverArt.source) ? coverArt.source : 'none'
          });
          return stationMeta;
        });
      }

      var captured = { albumWikiPage: null, mbReleaseData: null };
      if (typeof self._markTrackStartForGemini === 'function') {
        if (norm.isLiveRadio) {
          self._markTrackStartForGemini(opts.signal || null, self.radioGeminiSettleDelayMs);
        } else {
          self._markTrackStartForGemini(opts.signal || null);
        }
      }
      var fetchOpts = { signal: opts.signal || null };
      var lyricsFetchOpts = (norm.isLiveRadio && !(norm.duration > 0))
        ? { signal: opts.signal || null, forceUnsynced: true }
        : fetchOpts;
      var creditsFetchOpts = {
        signal: opts.signal || null,
        onAlbumWikiPage: function (page) { captured.albumWikiPage = page; }
      };
      var tracklistFetchOpts = {
        signal: opts.signal || null,
        onMbReleaseData: function (relData) { captured.mbReleaseData = relData; }
      };

      var coverArtTask = self.fetchCoverArt(norm, fetchOpts);
      var lyricsTask = enabledViews.lyrics ? self.fetchLyrics(norm, lyricsFetchOpts) : Promise.resolve(emptyLyrics);
      var artistTask = enabledViews.artist ? self.fetchArtistProfile(norm, fetchOpts) : Promise.resolve(null);
      var albumTask = enabledViews.album ? self.fetchAlbumDeepDive(norm, fetchOpts) : Promise.resolve(null);
      var creditsTask = enabledViews.credits ? self.fetchCredits(norm, creditsFetchOpts) : Promise.resolve(null);
      var anecdotesOpts = {
        signal: opts.signal || null,
        albumSession: opts.albumSession || null,
        creditsPromise: enabledViews.credits ? creditsTask : null,
        preservedAlbumStories: Array.isArray(opts.preservedAlbumStories) ? opts.preservedAlbumStories : null
      };
      var anecdotesTask = enabledViews.anecdotes ? self.fetchAnecdotes(norm, undefined, anecdotesOpts) : Promise.resolve(null);
      var relatedTask = enabledViews.related ? self.fetchRelatedMusic(norm, fetchOpts) : Promise.resolve(null);

      var tracklistPromise = startEarlyTracklistTask(
        self, norm, opts, enabledViews, notify, coverArtTask, creditsTask, emptyCover, tracklistFetchOpts
      );

      return Promise.allSettled([
        notify('coverArt', coverArtTask),
        notify('lyrics', lyricsTask),
        notify('artist', artistTask),
        notify('album', albumTask),
        notify('anecdotes', anecdotesTask),
        notify('credits', creditsTask),
        notify('related', relatedTask)
      ]).then(function (settled) {
        var headValues = {
          coverArt: (settled[0].status === 'fulfilled' && settled[0].value) ? settled[0].value : emptyCover,
          lyrics: (settled[1].status === 'fulfilled' && settled[1].value) ? settled[1].value : emptyLyrics,
          artist: settled[2].status === 'fulfilled' ? settled[2].value : null,
          album: settled[3].status === 'fulfilled' ? settled[3].value : null,
          anecdotes: settled[4].status === 'fulfilled' ? settled[4].value : null,
          credits: settled[5].status === 'fulfilled' ? settled[5].value : null,
          related: settled[6].status === 'fulfilled' ? settled[6].value : null
        };
        return resolveTailSections(self, norm, opts, enabledViews, notify, fetchOpts, headValues, captured, tracklistPromise);
      });
    });
  };

  // =========================================================================
  // 2. API KEY VALIDATION (SETTINGS DIALOG TEST BUTTONS)
  // =========================================================================

  function makeFailedValidationResult(provider, key, message, attempts) {
    var list = Array.isArray(attempts) ? attempts.filter(Boolean) : [];
    var last = list.length > 0 ? list[list.length - 1] : {};
    var debugText = buildApiKeyDebugReport(provider, key, list);
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error(debugText);
    }
    return {
      provider: provider,
      state: 'invalid',
      ok: false,
      message: message,
      debugText: debugText,
      request: last.request || null,
      response: {
        status: last.status || 0,
        statusText: last.statusText || '',
        headers: last.responseHeaders || {},
        body: last.errorBody || ''
      }
    };
  }

  /** Validates an API key or user token against Gemini, ListenBrainz, or TheAudioDB endpoints. */
  MetadataEngine.prototype.validateApiKey = function (provider, apiKey, options) {
    var key = trimStr(apiKey);
    var opts = options || {};
    var self = this;

    if (provider === 'gemini') {
      if (!key) {
        return Promise.resolve({ provider: 'gemini', state: 'empty', ok: false, message: '', debugText: '' });
      }
      var targetModel = trimStr(opts.model) || DEFAULT_GEMINI_MODEL;
      var genUrl = 'https://generativelanguage.googleapis.com/v1beta/models/' +
        encodeURIComponent(targetModel) +
        ':generateContent?key=' +
        encodeURIComponent(key);
      var testBody = JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'ok' }] }],
        generationConfig: {
          maxOutputTokens: 1,
          temperature: 0,
          thinkingConfig: { thinkingLevel: 'LOW' }
        }
      });

      var geminiAttempts = [];
      return this._fetchJson(genUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: testBody,
        signal: opts.signal
      }).then(function (res) {
        geminiAttempts.push(res);
        if (res.status === 404) {
          var modelsUrl = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=5&key=' +
            encodeURIComponent(key);
          return self._fetchJson(modelsUrl, { signal: opts.signal }).then(function (modelsRes) {
            geminiAttempts.push(modelsRes);
            return modelsRes;
          });
        }
        return res;
      }).then(function (res) {
        if (res.ok) {
          return { provider: 'gemini', state: 'valid', ok: true, message: '\u2713 Gemini API key verified', debugText: '' };
        }
        if (res.status === 429) {
          return { provider: 'gemini', state: 'valid', ok: true, message: '\u2713 Gemini key valid (rate-limited)', debugText: '' };
        }
        var statusHint = res.status ? (' (HTTP ' + res.status + ')') : ' (network error)';
        var apiErrMsg = (res.data && res.data.error && res.data.error.message)
          ? (' - ' + String(res.data.error.message))
          : '';
        return makeFailedValidationResult(
          'gemini',
          key,
          '\u2717 Invalid Gemini API key' + statusHint + apiErrMsg,
          geminiAttempts
        );
      });
    }

    if (provider === 'listenbrainz') {
      if (!key) {
        return Promise.resolve({ provider: 'listenbrainz', state: 'empty', ok: false, message: '', debugText: '' });
      }
      var lbUrl = 'https://api.listenbrainz.org/1/validate-token';
      return this._fetchJson(lbUrl, {
        headers: { Authorization: 'Token ' + key },
        signal: opts.signal
      }).then(function (res) {
        if (res.ok && res.data && res.data.valid === true) {
          var userSuffix = trimStr(res.data.user_name) ? (' (' + trimStr(res.data.user_name) + ')') : '';
          return {
            provider: 'listenbrainz',
            state: 'valid',
            ok: true,
            message: '\u2713 ListenBrainz token verified' + userSuffix,
            debugText: ''
          };
        }
        var errMsg = (res.data && (res.data.message || res.data.error))
          ? (' (' + String(res.data.message || res.data.error) + ')')
          : (res.status ? (' (HTTP ' + res.status + ')') : '');
        return makeFailedValidationResult(
          'listenbrainz',
          key,
          '\u2717 Invalid ListenBrainz token' + errMsg,
          [res]
        );
      });
    }

    if (provider === 'audiodb') {
      if (!key) {
        return Promise.resolve({ provider: 'audiodb', state: 'empty', ok: false, message: 'Skipped (blank disables TheAudioDB)', debugText: '' });
      }
      var tadbUrl = 'https://www.theaudiodb.com/api/v1/json/' +
        encodeURIComponent(key) +
        '/search.php?s=Radiohead';
      return this._fetchJson(tadbUrl, { signal: opts.signal }).then(function (res) {
        if (res.ok && res.data && Array.isArray(res.data.artists)) {
          return { provider: 'audiodb', state: 'valid', ok: true, message: '\u2713 TheAudioDB key verified', debugText: '' };
        }
        var statusHint = res.status ? (' (HTTP ' + res.status + ')') : '';
        return makeFailedValidationResult(
          'audiodb',
          key,
          '\u2717 Invalid TheAudioDB key' + statusHint,
          [res]
        );
      });
    }

    return Promise.resolve({ provider: provider, state: 'empty', ok: false, message: '', debugText: '' });
  };

  MetadataEngine.prototype.fetchMetadata = MetadataEngine.prototype.fetchAll;
  MetadataEngine.prototype.fetchTrackMetadata = MetadataEngine.prototype.fetchAll;

  // =========================================================================
  // 3. PUBLIC FACADE EXPORTS
  // =========================================================================

  var Metadata = {
    MetadataEngine: MetadataEngine,
    buildAvailableViews: buildAvailableViews,
    buildTracklistViewData: buildTracklistViewData,
    stripEditionSuffix: stripEditionSuffix,
    buildSearchTitleVariants: buildSearchTitleVariants,
    parseJsonSafely: parseJsonSafely,
    parseWikipediaCredits: Credits.parseWikipediaCredits,
    buildAlbumBaselineFromWikiPage: Credits.buildAlbumBaselineFromWikiPage,
    buildAlbumBaselineFromMbRelease: Credits.buildAlbumBaselineFromMbRelease,
    extractTrackContextFromAlbumWikitext: Stories.extractTrackContextFromAlbumWikitext,
    selectCollaboratorCandidates: Stories.selectCollaboratorCandidates,
    inspectCollaboratorWikiSummary: Stories.inspectCollaboratorWikiSummary,
    isBandMemberBioForArtist: Stories.isBandMemberBioForArtist,
    sanitizeCrossoverSummary: Stories.sanitizeCrossoverSummary,
    isCreativeCrossoverRole: Stories.isCreativeCrossoverRole,
    inspectShowcaseWhisperCandidate: Stories.inspectShowcaseWhisperCandidate,
    isAiRefusalOrErrorText: isAiRefusalOrErrorText,
    isMusicRelatedWikipediaSummary: isMusicRelatedWikipediaSummary,
    isValidTrackWikipediaSummary: isValidTrackWikipediaSummary,
    isValidAlbumWikipediaSummary: isValidAlbumWikipediaSummary,
    isNonTrackInput: isNonTrackInput,
    isStationOnlyRadio: isStationOnlyRadio,
    CACHE_VERSIONS: CACHE_VERSIONS,
    buildVersionedCacheKey: buildVersionedCacheKey,
    isObsoleteCacheKey: isObsoleteCacheKey
  };

  if (root) {
    root.BluOSTV = root.BluOSTV || {};
    root.BluOSTV.Metadata = Metadata;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Metadata;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
