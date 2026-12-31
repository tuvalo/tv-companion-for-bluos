'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const os = require('node:os');

const Config = require('../js/config.js');
const DebugLogger = require('../js/logger.js');
const { TTLIndexedDBCache, buildTrackCacheKey } = require('../js/cache.js');
const LrcParser = require('../js/lrc-parser.js');
const MockBluOS = require('../js/mock-bluos.js');
const {
  parseSyncStatusXml,
  parseStatusXml,
  parsePlaylistXml,
  BluOSController
} = require('../js/bluos.js');
const {
  MetadataEngine,
  buildAvailableViews,
  stripEditionSuffix,
  buildSearchTitleVariants,
  parseJsonSafely,
  parseWikipediaCredits,
  extractTrackContextFromAlbumWikitext,
  isAiRefusalOrErrorText,
  isMusicRelatedWikipediaSummary,
  isValidTrackWikipediaSummary,
  isValidAlbumWikipediaSummary,
  CACHE_VERSIONS,
  buildVersionedCacheKey,
  isObsoleteCacheKey
} = require('../js/metadata.js');
const WebOSRenewal = require('../js/webos-renewal.js');
const { buildIpk, gatherAppEntries } = require('../scripts/build-ipk.js');
const { createServer } = require('../scripts/serve.js');

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, val) {
      store.set(key, String(val));
    },
    removeItem(key) {
      store.delete(key);
    }
  };
}

test('Config: loadSettings, saveSettings, volume migration, and localStorage persistence', () => {
  const storage = createMemoryStorage();
  const initial = Config.loadSettings(storage);
  assert.equal(initial.bluos.port, 11000);
  assert.equal(initial.bluos.enableVolumeControls, true);
  assert.equal(initial.apis.geminiModel, 'gemini-helium');
  assert.equal(initial.apis.theAudioDbApiKey, '123');
  assert.equal(Config.isInitialSetupNeeded(initial), true);

  const saved = Config.saveSettings(
    {
      bluos: { ip: '192.168.1.50' },
      apis: { geminiApiKey: 'test-key-123' },
      ui: { viewMode: 'showcase' }
    },
    storage
  );
  assert.equal(saved.bluos.ip, '192.168.1.50');
  assert.equal(saved.bluos.port, 11000);
  assert.equal(saved.bluos.enableVolumeControls, true);
  assert.equal(saved.apis.geminiApiKey, 'test-key-123');
  assert.equal(saved.ui.viewMode, 'showcase');
  assert.equal(Config.isInitialSetupNeeded(saved), false);

  const reloaded = Config.loadSettings(storage);
  assert.equal(reloaded.bluos.ip, '192.168.1.50');
  assert.equal(reloaded.apis.geminiApiKey, 'test-key-123');

  // Explicit false after migration stays false
  Config.saveSettings({ bluos: { enableVolumeControls: false } }, storage);
  assert.equal(Config.loadSettings(storage).bluos.enableVolumeControls, false);

  // Legacy saved state without volumeControlsInitialized upgrades default to true
  // Legacy ui.progressAdaptiveColor migrates to ui.adaptiveAccentColor and removes old key
  const legacyStorage = createMemoryStorage();
  legacyStorage.setItem(
    Config.STORAGE_KEY,
    JSON.stringify({
      bluos: { ip: '192.168.1.90', enableVolumeControls: false },
      ui: { progressAdaptiveColor: true }
    })
  );
  const migrated = Config.loadSettings(legacyStorage);
  assert.equal(migrated.bluos.enableVolumeControls, true);
  assert.equal(migrated.ui.adaptiveAccentColor, true);
  assert.equal('progressAdaptiveColor' in migrated.ui, false);
  Config.saveSettings({ ui: { viewMode: 'showcase' } }, legacyStorage);
  const rawAfterSave = JSON.parse(legacyStorage.getItem(Config.STORAGE_KEY));
  assert.equal(rawAfterSave.ui.adaptiveAccentColor, true);
  assert.equal('progressAdaptiveColor' in rawAfterSave.ui, false);

  // Legacy ui.progressAdaptiveColor: false migrates to adaptiveAccentColor: false and persists across save/load
  const legacyOffStorage = createMemoryStorage();
  legacyOffStorage.setItem(
    Config.STORAGE_KEY,
    JSON.stringify({
      ui: { progressAdaptiveColor: false }
    })
  );
  const migratedOff = Config.loadSettings(legacyOffStorage);
  assert.equal(migratedOff.ui.adaptiveAccentColor, false);
  Config.saveSettings({ ui: { viewMode: 'showcase' } }, legacyOffStorage);
  assert.equal(Config.loadSettings(legacyOffStorage).ui.adaptiveAccentColor, false);

  // Explicit adaptiveAccentColor: false persists across save/load
  const explicitOffStorage = createMemoryStorage();
  Config.saveSettings({ ui: { adaptiveAccentColor: false } }, explicitOffStorage);
  assert.equal(Config.loadSettings(explicitOffStorage).ui.adaptiveAccentColor, false);
  Config.saveSettings({ ui: { viewMode: 'cycling' } }, explicitOffStorage);
  assert.equal(Config.loadSettings(explicitOffStorage).ui.adaptiveAccentColor, false);

  const reset = Config.resetSettings(storage);
  assert.equal(reset.bluos.ip, '');
  assert.equal(Config.isInitialSetupNeeded(reset), true);
});

test('LrcParser: parses timestamps, multi-timestamps, offset, and binary-searches active line', () => {
  const lrc = [
    '[ar:Radiohead]',
    '[ti:Everything In Its Right Place]',
    '[offset:500]',
    '[00:05.00]First line',
    '[00:10.50][00:25.00]Repeated chorus',
    '[00:15.250]Bridge line'
  ].join('\n');

  const parsed = LrcParser.parseLrc(lrc);
  assert.equal(parsed.offsetMs, 500);
  assert.equal(parsed.hasTimestamps, true);
  assert.equal(parsed.lines.length, 4);
  // Positive [offset:500] shifts lines 500ms earlier
  assert.equal(parsed.lines[0].timeSeconds, 4.5);
  assert.equal(parsed.lines[0].text, 'First line');
  assert.equal(parsed.lines[1].timeSeconds, 10.0);
  assert.equal(parsed.lines[2].timeSeconds, 14.75);
  assert.equal(parsed.lines[3].timeSeconds, 24.5);
  assert.equal(parsed.lines[3].text, 'Repeated chorus');

  assert.equal(LrcParser.getActiveLyricIndex(parsed.lines, 2.0), -1);
  assert.equal(LrcParser.getActiveLyricIndex(parsed.lines, 4.5), 0);
  assert.equal(LrcParser.getActiveLyricIndex(parsed.lines, 10.0), 1);
  assert.equal(LrcParser.getActiveLyricIndex(parsed.lines, 15.0), 2);
  assert.equal(LrcParser.getActiveLyricIndex(parsed.lines, 40.0), 3);
});

test('TTLIndexedDBCache: enforces TTL expiration and prunes expired items', async () => {
  let fakeNow = 1_000_000;
  const cache = new TTLIndexedDBCache({
    indexedDB: null,
    nowFn: () => fakeNow
  });
  await cache.init();

  const k1 = buildTrackCacheKey('lyrics', 'Radiohead', 'Kid A', 'Everything In Its Right Place');
  const k2 = buildTrackCacheKey('anecdotes', 'Radiohead', 'Kid A', 'Everything In Its Right Place');

  await cache.set(k1, { text: 'unsynced' }, 7);
  await cache.set(k2, { trivia: ['fact'] }, 90);

  assert.deepEqual(await cache.get(k1), { text: 'unsynced' });
  assert.deepEqual(await cache.get(k2), { trivia: ['fact'] });

  // Advance 8 days -> 7-day entry expires, 90-day entry remains
  fakeNow += 8 * 24 * 60 * 60 * 1000;
  const pruned = await cache.pruneExpired();
  assert.equal(pruned, 1);
  assert.equal(await cache.get(k1), null);
  assert.deepEqual(await cache.get(k2), { trivia: ['fact'] });

  await cache.clearAll();
  assert.equal(await cache.get(k2), null);
});

test('BluOS + MockBluOSServer: XML parsing, long-polling, controls, and /24 subnet discovery', async () => {
  const storage = createMemoryStorage();
  const mockServer = new MockBluOS.MockBluOSServer({
    hosts: ['192.168.1.77'],
    port: 11000,
    longPollHoldMs: 50,
    mac: 'AA:BB:CC:DD:EE:FF',
    name: 'Test NAD Amp'
  });

  const syncXml = mockServer.getSyncStatusXml();
  const parsedSync = parseSyncStatusXml(syncXml);
  assert.equal(parsedSync.mac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(parsedSync.name, 'Test NAD Amp');

  const statusXml = mockServer.getStatusXml();
  const parsedStatus = parseStatusXml(statusXml);
  assert.equal(parsedStatus.title, MockBluOS.MOCK_TRACKS[0].title);
  assert.equal(parsedStatus.artist, MockBluOS.MOCK_TRACKS[0].artist);
  assert.equal(parsedStatus.state, 'play');

  // TidalConnect XML where song == album collapses lines and sets title1 = artist, title2 = song (no <name>)
  const tidalSameAlbumXml = [
    '<status etag="6ff8a2cb4e69742054aff6eb8e3f853e">',
    '  <album>מחכים למשיח (Remastered 2025)</album>',
    '  <artist>Shalom Hanoch</artist>',
    '  <service>TidalConnect</service>',
    '  <state>stream</state>',
    '  <title1>Shalom Hanoch</title1>',
    '  <title2>מחכים למשיח (Remastered 2025)</title2>',
    '  <totlen>347</totlen>',
    '</status>'
  ].join('\n');
  const parsedTidalSameAlbum = parseStatusXml(tidalSameAlbumXml);
  assert.equal(parsedTidalSameAlbum.title, 'מחכים למשיח (Remastered 2025)');
  assert.equal(parsedTidalSameAlbum.artist, 'Shalom Hanoch');
  assert.equal(parsedTidalSameAlbum.album, 'מחכים למשיח (Remastered 2025)');

  // Internet Radio without <artist> preserves <title1> rather than letting station <name> override it
  const radioXml = [
    '<status etag="radio-1">',
    '  <name>Radio Paradise</name>',
    '  <title1>Everything In Its Right Place</title1>',
    '  <title2>Radiohead</title2>',
    '  <state>stream</state>',
    '</status>'
  ].join('\n');
  const parsedRadio = parseStatusXml(radioXml);
  assert.equal(parsedRadio.title, 'Everything In Its Right Place');
  assert.equal(parsedRadio.artist, 'Radiohead');

  const rejectOtherIps = async () => {
    const err = new Error('Simulated ECONNREFUSED');
    err.code = 'ECONNREFUSED';
    throw err;
  };
  const baseFetch = mockServer.createFetchHandler(rejectOtherIps);
  // Configure controller with wrong IP on same /24 subnet so discovery locates 192.168.1.77
  Config.saveSettings(
    {
      bluos: {
        ip: '192.168.1.10',
        port: 11000,
        mac: 'AA:BB:CC:DD:EE:FF',
        enablePlaybackControls: true,
        enableVolumeControls: true
      }
    },
    storage
  );

  const statuses = [];
  const controller = new BluOSController({
    getSettings: () => Config.loadSettings(storage),
    saveSettings: (p) => Config.saveSettings(p, storage),
    fetchFn: baseFetch,
    onStatus: (s) => statuses.push(s)
  });

  const found = await controller.scanSubnetForBluOS({
    port: 11000,
    expectedMac: 'AA:BB:CC:DD:EE:FF',
    prefixes: ['192.168.1.'],
    batchSize: 50,
    timeoutMs: 100
  });
  assert.ok(found);
  assert.equal(found.ip, '192.168.1.77');
  assert.equal(Config.loadSettings(storage).bluos.ip, '192.168.1.77');

  // Test playback controls directly against MockBluOSServer via BluOSController
  await controller.togglePlayPause();
  assert.equal(parseStatusXml(mockServer.getStatusXml()).state, 'pause');

  await controller.nextTrack();
  assert.equal(parseStatusXml(mockServer.getStatusXml()).title, MockBluOS.MOCK_TRACKS[1].title);

  await controller.previousTrack();
  assert.equal(parseStatusXml(mockServer.getStatusXml()).title, MockBluOS.MOCK_TRACKS[0].title);

  await controller.seek(42);
  assert.equal(parseStatusXml(mockServer.getStatusXml()).secs, 42);

  await controller.setVolume(65);
  assert.equal(parseSyncStatusXml(mockServer.getSyncStatusXml()).volume, 65);

  await controller.setMute(true);
  assert.equal(parseSyncStatusXml(mockServer.getSyncStatusXml()).mute, true);
});

test('MetadataEngine: Demo Mode pruning, Smart Card Consolidation, and Showcase fallback', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: true } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    mockMetadataProvider: MockBluOS.getMockMetadata
  });

  // Track 1: Full 6 views in configured tab order
  const m1 = await engine.fetchAll(MockBluOS.MOCK_TRACKS[0]);
  assert.equal(m1.views.length, 6);
  assert.deepEqual(m1.views.map((v) => v.id), ['lyrics', 'credits', 'anecdotes', 'album', 'artist', 'related']);
  assert.equal(m1.shouldFallbackToShowcase, false);
  assert.equal(m1.lyrics.synced, true);
  assert.equal(m1.anecdotes.sourceLabel, 'Demo Mode');
  assert.equal(m1.anecdotes.items.length, 3);
  assert.equal(m1.credits.sourceLabel, 'Demo Mode');
  assert.ok(m1.credits.production.length > 0);

  // Track 2: Unsynced plain lyrics
  const m2 = await engine.fetchAll(MockBluOS.MOCK_TRACKS[1]);
  assert.equal(m2.lyrics.synced, false);
  assert.ok(m2.lyrics.plainLyrics.length > 0);
  assert.equal(m2.shouldFallbackToShowcase, false);

  // Track 3: Instrumental (no lyrics) + short bio/review (<400 chars) -> consolidated Artist & Album
  const m3 = await engine.fetchAll(MockBluOS.MOCK_TRACKS[2]);
  const ids3 = m3.views.map((v) => v.id);
  assert.ok(!ids3.includes('lyrics'));
  assert.ok(ids3.includes('artist-album'));
  assert.ok(!ids3.includes('artist'));
  assert.ok(!ids3.includes('album'));
  assert.equal(m3.shouldFallbackToShowcase, false);

  // Track 4: Zero external metadata -> Pure Showcase fallback
  const m4 = await engine.fetchAll(MockBluOS.MOCK_TRACKS[3]);
  assert.equal(m4.views.length, 0);
  assert.equal(m4.shouldFallbackToShowcase, true);
});

test('MetadataEngine: parallel fetching with APIs + 7-day unsynced lyrics TTL + Smart Card Consolidation unit check', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings(
    {
      demo: { enabled: false },
      apis: { geminiApiKey: 'fake-gem-key', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: 'fake-lb', theAudioDbApiKey: '123' }
    },
    storage
  );
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('lrclib.net/api/get')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ plainLyrics: 'Plain lyric line one\nPlain lyric line two', syncedLyrics: '' })
      };
    }
    if (u.includes('theaudiodb.com/api/v1/json/123/search.php')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          artists: [{ strArtist: 'Short Bio Artist', strBiographyEN: 'Short artist bio under 400 chars.', strCountry: 'UK', intFormedYear: '1999' }]
        })
      };
    }
    if (u.includes('theaudiodb.com/api/v1/json/123/searchalbum.php') || u.includes('album.php')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          album: [{ strAlbum: 'Short Album', strDescriptionEN: 'Short album review under 400 chars.', intYearReleased: '2001', strLabel: 'Indie' }]
        })
      };
    }
    if (u.includes('wikipedia.org/api/rest_v1/page/summary/')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ extract: 'Wikipedia grounding summary.', type: 'standard' })
      };
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      { title: 'Studio Session', category: 'Recording', body: 'Recorded live in one take.' }
                    ])
                  }
                ]
              }
            }
          ]
        })
      };
    }
    if (u.includes('labs.api.listenbrainz.org/acr-lookup/')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => [{ recording_mbid: 'rec-sample', artist_mbids: ['art-sample'] }]
      };
    }
    if (u.includes('labs.api.listenbrainz.org/similar-artists/')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => [{ name: 'Peer Band', artist_mbid: 'art-peer', score: 900 }]
      };
    }
    if (u.includes('labs.api.listenbrainz.org/similar-recordings/')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => [{ recording_mbid: 'rec-peer', recording_name: 'Peer Song', artist_credit_name: 'Peer Band', release_name: 'Peer Album' }]
      };
    }
    if (u.includes('labs.api.listenbrainz.org/mlhd-similar-recordings/')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => []
      };
    }
    return { ok: false, status: 404, headers: { get: () => 'application/json' }, json: async () => ({}) };
  };

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: mockFetch
  });

  const meta = await engine.fetchAll({
    title: 'Sample Song',
    artist: 'Short Bio Artist',
    album: 'Short Album',
    duration: 210
  });

  assert.equal(meta.lyrics.synced, false);
  assert.ok(meta.lyrics.plainLyrics.includes('Plain lyric line one'));
  assert.equal(meta.anecdotes.isAiGenerated, true);
  assert.equal(meta.anecdotes.items.length, 1);

  const built = buildAvailableViews(meta);
  const viewIds = built.views.map((v) => v.id);
  assert.ok(viewIds.includes('lyrics'));
  assert.ok(viewIds.includes('anecdotes'));
  assert.ok(viewIds.includes('artist-album'));
  assert.ok(viewIds.includes('related'));
});

test('Serve LAN HTTP: serves static HTML, WOFF/TTF Hebrew fonts, and rejects removed pairing routes', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const origin = `http://127.0.0.1:${addr.port}`;

    const indexRes = await fetch(`${origin}/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get('cache-control') || '', /no-store/);

    const woffRes = await fetch(`${origin}/css/fonts/heebo-400.woff`);
    assert.equal(woffRes.status, 200);
    assert.equal(woffRes.headers.get('content-type'), 'font/woff');

    const ttfRes = await fetch(`${origin}/css/fonts/heebo-700.ttf`);
    assert.equal(ttfRes.status, 200);
    assert.equal(ttfRes.headers.get('content-type'), 'font/ttf');

    const removedPairRes = await fetch(`${origin}/api/pair?session=abcdefgh`);
    assert.equal(removedPairRes.status, 404);

    const removedJsRes = await fetch(`${origin}/js/phone-pair.js`);
    assert.equal(removedJsRes.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('MetadataEngine: aborts in-flight fetchAll when AbortSignal triggers', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: 'k' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let fetchCalls = 0;
  const abortedEngine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (_url, opts) => {
      fetchCalls += 1;
      return new Promise((_, reject) => {
        if (opts && opts.signal && opts.signal.aborted) {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
          return;
        }
        if (opts && opts.signal) {
          opts.signal.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        }
      });
    }
  });

  const ac = new AbortController();
  ac.abort();
  const res = await abortedEngine.fetchAll(
    { title: 'Aborted Track', artist: 'Aborted Artist', album: 'Aborted Album' },
    { signal: ac.signal }
  );
  assert.equal(fetchCalls, 0);
  assert.equal(res.shouldFallbackToShowcase, true);
});

test('MetadataEngine: anchors Gemini anecdotes in music/artist and rejects non-music Wikipedia disambiguation', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings(
    {
      demo: { enabled: false },
      apis: { geminiApiKey: 'fake-gem-key', geminiModel: 'gemini-3.5-flash-lite' }
    },
    storage
  );
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let capturedPrompt = '';
  const mockFetch = async (url, init) => {
    const u = String(url);
    if (u.includes('Lost_Horizon_(Paul_McCartney_song)') || u.includes('Lost_Horizon_(song)')) {
      return { ok: false, status: 404, headers: { get: () => 'application/json' }, json: async () => ({}) };
    }
    if (u.endsWith('/Lost_Horizon')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          title: 'Lost Horizon',
          type: 'standard',
          extract: 'Lost Horizon is a 1933 novel by English writer James Hilton set in Shangri-La.'
        })
      };
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      const bodyObj = JSON.parse(init.body);
      capturedPrompt = bodyObj.contents[0].parts[0].text;
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      { title: 'Session Instrumentation', category: 'Recording', body: 'Paul McCartney layered acoustic and electronic parts.' }
                    ])
                  }
                ]
              }
            }
          ]
        })
      };
    }
    return { ok: false, status: 404, headers: { get: () => 'application/json' }, json: async () => ({}) };
  };

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: mockFetch
  });

  const result = await engine.fetchAnecdotes({
    title: 'Lost Horizon',
    artist: 'Paul McCartney',
    album: 'Egypt Station'
  });

  assert.equal(result.isAiGenerated, true);
  assert.ok(capturedPrompt.includes('Paul McCartney'));
  assert.ok(capturedPrompt.includes('NEVER write about books, novels, films'));
  assert.equal(capturedPrompt.includes('James Hilton'), false);
});

test('MetadataEngine: skips querying data for disabled views and supports empty TheAudioDB key', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings(
    {
      demo: { enabled: false },
      apis: { geminiApiKey: 'fake-gem-key', listenbrainzToken: 'fake-lb', theAudioDbApiKey: '' },
      ui: {
        enabledViews: {
          lyrics: false,
          anecdotes: true,
          artist: true,
          album: false,
          credits: false,
          gallery: false,
          related: false
        }
      }
    },
    storage
  );
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const requestedUrls = [];
  const mockFetch = async (url) => {
    const u = String(url);
    requestedUrls.push(u);
    if (u.includes('wikipedia.org/api/rest_v1/page/summary/')) {
      if (u.includes('Sample_Song')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            title: 'Sample Song',
            type: 'standard',
            extract: '"Sample Song" is a song by Paul McCartney from the album Sample Album.'
          })
        };
      }
      if (u.includes('Sample_Album')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            title: 'Sample Album',
            type: 'standard',
            extract: 'Sample Album is a studio album by Paul McCartney.'
          })
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          title: 'Paul McCartney',
          type: 'standard',
          extract: 'Sir Paul McCartney is an English musician, singer, and songwriter.'
        })
      };
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      { title: 'Studio Notes', category: 'Production', body: 'Recorded with vintage analog preamps.' }
                    ])
                  }
                ]
              }
            }
          ]
        })
      };
    }
    return { ok: false, status: 404, headers: { get: () => 'application/json' }, json: async () => ({}) };
  };

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: mockFetch
  });

  const meta = await engine.fetchAll({
    title: 'Sample Song',
    artist: 'Paul McCartney',
    album: 'Sample Album',
    duration: 200
  });

  assert.equal(requestedUrls.some((u) => u.includes('lrclib.net')), false);
  assert.equal(requestedUrls.some((u) => u.includes('listenbrainz.org')), false);
  assert.equal(requestedUrls.some((u) => u.includes('theaudiodb.com')), false);
  assert.equal(requestedUrls.some((u) => u.includes('w/api.php')), false);

  const ids = meta.views.map((v) => v.id);
  assert.deepEqual(ids, ['anecdotes', 'artist']);
});

test('WebOSRenewal: calls ResetDevModeSession.dev and persists status', async () => {
  const storage = createMemoryStorage();
  let requestedUrl = '';
  const mockFetch = async (url) => {
    requestedUrl = String(url);
    return {
      ok: true,
      status: 200,
      text: async () => '{"result":"success","errorCode":"200"}'
    };
  };

  const result = await WebOSRenewal.renewDevModeSession('MY_64_CHAR_TOKEN', mockFetch, storage);
  assert.equal(result.ok, true);
  assert.equal(
    requestedUrl,
    'https://developer.lge.com/secure/ResetDevModeSession.dev?sessionToken=MY_64_CHAR_TOKEN'
  );
  const loaded = WebOSRenewal.loadRenewalStatus(storage);
  assert.equal(loaded.ok, true);
});

test('Settings UI & Cache Clear: cache.clearAll forces re-fetch and settings HTML matches requirements', async () => {
  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  assert.ok(html.includes('id="btn-clear-cache"'));
  assert.equal(html.includes('id="btn-save-settings"'), false);
  assert.ok(html.includes('<span class="meta-label">Enabled Information Views</span>'));
  assert.equal(html.includes('disabled views are skipped and not queried'), false);

  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { theAudioDbApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let wikiCalls = 0;
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async () => {
      wikiCalls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          title: 'Test Artist',
          type: 'standard',
          extract: 'Test Artist is a rock musician.'
        })
      };
    }
  });

  await engine.fetchArtistProfile({ artist: 'Test Artist' });
  await engine.fetchArtistProfile({ artist: 'Test Artist' });
  assert.equal(wikiCalls, 1);

  await cache.clearAll();
  await engine.fetchArtistProfile({ artist: 'Test Artist' });
  assert.equal(wikiCalls, 2);
});

test('TV Browser Safe Area (Automatic 88px/0px), Fullscreen Toggle & Configurable Volume Step', () => {
  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  assert.ok(html.includes('id="btn-fullscreen"'));
  assert.ok(html.includes('id="set-volume-step"'));
  assert.equal(html.includes('id="set-top-offset"'), false);

  const css = fs.readFileSync(path.join(rootDir, 'css', 'styles.css'), 'utf8');
  assert.ok(css.includes('.artist-banner-wrap.is-portrait .artist-banner-img'));
  assert.ok(css.includes('object-fit: contain'));
  assert.ok(css.includes('justify-content: space-between'));

  const defaults = Config.loadSettings(createMemoryStorage());
  assert.equal(defaults.bluos.volumeStep, 3);
  assert.equal(defaults.bluos.enableVolumeControls, true);
  assert.equal('topSafeOffsetPx' in defaults.ui, false);
});

test('Build IPK & Privacy Hygiene: produces valid .ipk archive and zero forbidden files/IPs', () => {
  const rootDir = path.resolve(__dirname, '..');
  assert.equal(fs.existsSync(path.join(rootDir, 'config.json')), false);
  assert.equal(fs.existsSync(path.join(rootDir, '.local-config.json')), false);
  assert.equal(fs.existsSync(path.join(rootDir, 'js', 'phone-pair.js')), false);

  const entries = gatherAppEntries('io.github.tuvalo.bluoscompanion');
  const tarPaths = entries.map((e) => e.tarPath);
  assert.ok(tarPaths.includes('./usr/palm/applications/io.github.tuvalo.bluoscompanion/index.html'));
  assert.ok(tarPaths.includes('./usr/palm/applications/io.github.tuvalo.bluoscompanion/appinfo.json'));
  assert.ok(tarPaths.includes('./usr/palm/applications/io.github.tuvalo.bluoscompanion/js/app.js'));
  assert.ok(tarPaths.includes('./usr/palm/applications/io.github.tuvalo.bluoscompanion/css/styles.css'));
  assert.equal(tarPaths.some((p) => p.includes('phone-pair.js')), false);

  for (const w of ['400', '500', '700']) {
    assert.ok(tarPaths.includes(`./usr/palm/applications/io.github.tuvalo.bluoscompanion/css/fonts/heebo-${w}.woff`));
    assert.ok(tarPaths.includes(`./usr/palm/applications/io.github.tuvalo.bluoscompanion/css/fonts/heebo-${w}.ttf`));
  }

  const outPath = buildIpk();
  assert.equal(fs.existsSync(outPath), true);
  const bytes = fs.readFileSync(outPath);
  assert.equal(bytes.slice(0, 8).toString('ascii'), '!<arch>\n');
});

test('LG TV Polish: centered artwork, controls strip, visible volume controls, static Hebrew fonts, and pairing removal', () => {
  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(rootDir, 'css', 'styles.css'), 'utf8');
  const uiJs = fs.readFileSync(path.join(rootDir, 'js', 'ui.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-color.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-wings.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-settings.js'), 'utf8');
  const configJs = fs.readFileSync(path.join(rootDir, 'js', 'config.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');
  const serveJs = fs.readFileSync(path.join(rootDir, 'scripts', 'serve.js'), 'utf8');

  for (const w of ['400', '500', '700']) {
    const woff = fs.readFileSync(path.join(rootDir, 'css', 'fonts', `heebo-${w}.woff`));
    const ttf = fs.readFileSync(path.join(rootDir, 'css', 'fonts', `heebo-${w}.ttf`));
    assert.equal(woff.slice(0, 4).toString('ascii'), 'wOFF');
    assert.equal(ttf.slice(0, 4).equals(Buffer.from([0, 1, 0, 0])), true);
  }
  assert.match(serveJs, /'\.woff'\s*:\s*'font\/woff'/);
  assert.match(serveJs, /'\.ttf'\s*:\s*'font\/ttf'/);

  // Verify PhonePair and URL Bootstrap removed completely
  const combinedSource = html + configJs + appJs + uiJs + serveJs;
  assert.equal(/PhonePair|phone-pair|mobile-pair-view|parseUrlHashBootstrap|buildBootstrapUrl|\/api\/pair/.test(combinedSource), false);

  // Verify volume controls enabled by default in HTML/CSS/JS
  assert.match(html, /id="volume-controls" class="volume-controls" aria-label="Volume controls">/);
  assert.match(html, /id="set-volume-controls" type="checkbox" checked/);
  assert.match(html, /id="track-title"\s+dir="auto"/);
  assert.match(html, /class="controls-strip"[\s\S]*?id="transport-controls"[\s\S]*?id="volume-controls"/);

  // Verify artwork sizing/centering, bottom-anchored single-row controls, and Hebrew font rules
  assert.match(css, /\.artwork-frame\s*\{[\s\S]*?--art-dim:[\s\S]*?align-self:\s*center/);
  assert.match(css, /\.progress-section\s*\{[\s\S]*?margin-top:\s*0/);
  assert.match(css, /#now-playing-panel\s*\{[\s\S]*?justify-content:\s*space-between/);
  assert.match(css, /body\.mode-showcase\s+#btn-cycle-toggle[\s\S]*?display:\s*none\s*!important/);
  assert.match(css, /\.controls-strip\s*\{[\s\S]*?flex-wrap:\s*nowrap/);
  assert.match(css, /\.volume-controls\s*\{[\s\S]*?margin-left:\s*auto/);
  assert.match(css, /@font-face\s*\{[\s\S]*?font-family:\s*"HeeboFull"/);
  assert.match(css, /--font-sans:\s*"HeeboFull"/);
  assert.match(css, /\[data-hebrew="true"\]\s*\{[\s\S]*?"HeeboFull"/);
  assert.match(css, /\.api-key-status\.is-valid/);

  assert.match(uiJs, /applyTextDirectionAndFont\(titleEl,\s*title\)/);
  assert.match(uiJs, /volControls\.hidden = bluosCfg\.enableVolumeControls === false/);
  assert.match(uiJs, /UIManager\.prototype\.syncNowPlayingLayout/);
  assert.match(uiJs, /cycleBtn\.hidden = showFlag/);

  // Verify Green button removed, API keys visible (type="text") with status elements, and redundant view subtitles removed
  assert.equal(/Green \/ S|ColorF1Green|code === 404/.test(html + appJs), false);
  assert.match(html, /<span>S Showcase<\/span>/);
  assert.match(html, /id="set-gemini-key" type="text"/);
  assert.match(html, /id="set-listenbrainz-token" type="text"/);
  assert.match(html, /id="status-gemini-key"/);
  assert.match(html, /id="status-listenbrainz-token"/);
  assert.match(html, /id="status-audiodb-key"/);
  assert.match(html, /id="api-key-debug-wrap"/);
  assert.match(html, /id="api-key-debug-log"/);
  assert.match(uiJs, /_renderApiKeyDebugLog/);
  assert.equal(uiJs.includes("'Song & Album Stories'"), false);
  assert.equal(uiJs.includes("'Artist & Album Overview'"), false);
  assert.equal(uiJs.includes("'Related Music & Discovery'"), false);

  // Verify stage footer source badge placement, single-line stage tabs, removed artwork shadow, smaller bold track title, fun anecdotes & related blurbs toggle
  assert.match(html, /class="stage-footer">[\s\S]*?id="cycle-dots"[\s\S]*?id="cycle-status-note"[\s\S]*?id="stage-footer-source"/);
  assert.match(html, /id="cycle-status-note"[^>]*>[\s\S]*?class="cycle-status-icon"[\s\S]*?M6 19h4V5H6v14zm8-14v14h4V5h-4z[\s\S]*?id="cycle-status-label"/);
  assert.match(css, /\.cycle-status-note\s*\{[\s\S]*?color:\s*#fde68a;/);
  assert.equal(/id="stage-header-source"|class="stage-header-right"/.test(html), false);
  assert.match(css, /\.stage-tabs\s*\{[\s\S]*?flex-wrap:\s*nowrap;/);
  assert.match(css, /\.stage-tab\s*\{[\s\S]*?white-space:\s*nowrap;/);
  assert.match(html, /id="set-related-blurbs" type="checkbox" checked/);
  assert.equal(/id="set-related-source"|source-toggle-control/.test(html + css + uiJs), false);
  assert.match(css, /\.artwork-frame\s*\{[\s\S]*?box-shadow:\s*none;/);
  assert.match(css, /#track-title\s*\{[\s\S]*?font-size:\s*clamp\(1\.75rem,\s*2\.2vw,\s*2\.75rem\);[\s\S]*?font-weight:\s*700;/);
  assert.match(css, /\.source-badge\s*\{[\s\S]*?border-radius:\s*6px;[\s\S]*?text-transform:\s*uppercase;/);
  assert.match(css, /\.trivia-card\.is-fun/);
  const metaJs = [
    fs.readFileSync(path.join(rootDir, 'js', 'metadata-utils.js'), 'utf8'),
    fs.readFileSync(path.join(rootDir, 'js', 'metadata-clients.js'), 'utf8'),
    fs.readFileSync(path.join(rootDir, 'js', 'metadata-catalog.js'), 'utf8'),
    fs.readFileSync(path.join(rootDir, 'js', 'metadata-credits.js'), 'utf8'),
    fs.readFileSync(path.join(rootDir, 'js', 'metadata-stories.js'), 'utf8'),
    fs.readFileSync(path.join(rootDir, 'js', 'metadata.js'), 'utf8')
  ].join('\n');
  assert.match(uiJs, /_updateStageFooterSource/);
  assert.match(uiJs, /trivia-card is-fun/);
  assert.match(uiJs, /createAiSparkleSvg/);
  assert.match(uiJs, /function formatAiBadge[\s\S]*?return 'AI';/);
  assert.match(uiJs, /data\.showBlurbs !== false/);
  assert.match(uiJs, /var offsetPx = 0;/);
  assert.match(uiJs, /window\.scrollTo\(0,\s*1\)/);
  assert.match(uiJs, /el\('span',\s*'related-card-sub-part'/);
  assert.match(css, /\.source-badge \.ai-sparkle-svg/);
  assert.match(css, /body\.is-lg-tv\s+#tv-shell\s*\{[\s\S]*?position:\s*fixed;/);
  assert.equal(/\.trivia-card\s*\{[^}]*border-left/i.test(css), false);
  assert.match(css, /\.trivia-card\.is-fun\s+\.trivia-card-title\s*\{[\s\S]*?color:\s*var\(--accent-text\);/);
  assert.equal(/['"]Source:\s*/.test(metaJs), false);
  assert.equal(/['"]Source:\s*/.test(uiJs), false);
  assert.match(html, /id="set-oled-layout"/);
  assert.match(html, /id="set-oled-mirror-interval"/);
  assert.match(html, /id="set-keep-screen-awake" type="checkbox" checked/);
  assert.match(html, /id="set-keep-screen-awake-minutes" type="number" min="0" max="1440" value="30"/);
  assert.equal(html.includes('id="set-stories-debug"'), false);
  assert.equal(html.includes('id="set-view-mode"'), false);
  assert.equal(html.includes('id="set-soft-white-text"'), false);
  assert.match(css, /#keep-awake-video\s*\{[\s\S]*?position:\s*fixed;/);
  assert.equal(css.includes('.stories-debug-card'), false);
  assert.match(uiJs, /UIManager\.prototype\.setKeepScreenAwake/);
  assert.equal(uiJs.includes('stories-debug-card'), false);
  assert.match(uiJs, /HEBREW_STORY_CATEGORIES/);
  assert.match(appJs, /AppController\.prototype\._syncKeepScreenAwake/);
  assert.equal(/Manual hold/i.test(appJs + uiJs), false);
  assert.match(appJs, /manualOverrideUntil/);
  const appInfo = JSON.parse(fs.readFileSync(path.join(rootDir, 'appinfo.json'), 'utf8'));
  assert.equal(appInfo.enablePigScreenSaver, false);
  assert.equal(appInfo.screenSaverProperties && appInfo.screenSaverProperties.preferredType, 2);
  assert.equal(uiJs.includes("'Formed ' +"), false);
  assert.equal(Config.loadSettings(createMemoryStorage()).apis.enableRelatedBlurbs, true);
  assert.equal(Config.loadSettings(createMemoryStorage()).ui.oledMirrorIntervalMinutes, 15);
  assert.equal(Config.loadSettings(createMemoryStorage()).ui.oledLayoutMode, 'auto');
  assert.equal(Config.loadSettings(createMemoryStorage()).ui.keepScreenAwake, true);
  assert.equal(Config.loadSettings(createMemoryStorage()).ui.keepScreenAwakeMinutes, 30);
  assert.equal('storiesDebug' in Config.loadSettings(createMemoryStorage()).ui, false);
  assert.equal('defaultMode' in Config.loadSettings(createMemoryStorage()).ui, false);
  assert.equal('softWhiteText' in Config.loadSettings(createMemoryStorage()).ui, false);
});

test('MetadataEngine: Related Music ListenBrainz lists + single-call Gemini blurbs, LB Radio pop>=80 fallback, Hebrew/English rules, and anti-hallucination story guards', async () => {
  const storage = createMemoryStorage();
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let geminiCalls = 0;
  let lbSimilarCalls = 0;
  let lbRadioCalls = 0;
  let capturedAnecdotePrompt = '';
  let capturedHebrewPrompt = '';
  let capturedHebrewStoryPrompt = '';

  const mockFetch = async (url, init) => {
    const u = String(url);
    const headers = (init && init.headers) || {};
    if (u.includes('generativelanguage.googleapis.com')) {
      geminiCalls += 1;
      const bodyObj = JSON.parse(init.body);
      const prompt = bodyObj.contents[0].parts[0].text;
      if (prompt.includes('Funny & Quirky')) {
        capturedAnecdotePrompt = prompt;
        if (prompt.includes('קוק בצהריים')) {
          capturedHebrewStoryPrompt = prompt;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              candidates: [{
                content: {
                  parts: [{
                    text: JSON.stringify([
                      {
                        title: 'שיר סאטירי (Satirical Song)',
                        category: 'Funny & Quirky',
                        body: 'השיר קוק בצהריים הוקלט באווירת rock משעשעת בשנת 1994.',
                        confidence: 'high',
                        sourceHint: 'Wikipedia'
                      }
                    ])
                  }]
                }
              }]
            })
          };
        }
        if (prompt.includes('All Rejected Track')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              candidates: [{
                content: {
                  parts: [{
                    text: JSON.stringify([
                      { title: 'Low Item', category: 'Funny & Quirky', body: 'Wild guess.', confidence: 'low', sourceHint: 'guess' }
                    ])
                  }]
                }
              }]
            })
          };
        }
        if (prompt.includes('Confidence Test Track')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              candidates: [{
                content: {
                  parts: [{
                    text: JSON.stringify([
                      { title: 'Low Confidence', category: 'Funny & Quirky', body: 'Purely guessed story.', confidence: 'low', sourceHint: 'guess' },
                      { title: 'Medium Gem', category: 'History', body: 'Written during tour soundchecks.', confidence: 'medium', sourceHint: 'artist interview' },
                      { title: 'Verified Gem', category: 'Studio Craft', body: 'Recorded with brass section.', confidence: 'high', sourceHint: 'Wikipedia' }
                    ])
                  }]
                }
              }]
            })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify([
                    { title: 'Studio Cat Incident', category: 'Funny & Quirky', body: 'A stray studio cat walked across the synth.' }
                  ])
                }]
              }
            }]
          })
        };
      }
      if (prompt.includes('כוורת')) {
        capturedHebrewPrompt = prompt;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    artists: [
                      { name: 'כוורת', reason: 'הרכב רוק ישראלי קלאסי עם הרמוניות קוליות עשירות.' },
                      { name: 'Pink Floyd', reason: 'Layered studio arrangements and progressive atmosphere.' }
                    ],
                    tracks: [
                      { title: 'שיר סתיו', artist: 'כוורת', reason: 'מלודיה ישראלית קלאסית באווירה דומה.' }
                    ]
                  })
                }]
              }
            }]
          })
        };
      }
      if (prompt.includes('ListenBrainz Band')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    artists: [
                      { name: 'ListenBrainz Band', reason: 'Analog synth kinship' }
                    ],
                    tracks: [
                      { title: 'ListenBrainz Song', artist: 'ListenBrainz Band', reason: 'Shares the driving bassline' }
                    ]
                  })
                }]
              }
            }]
          })
        };
      }
      if (prompt.includes('NoRec Band')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    artists: [
                      { name: 'NoRec Band', reason: 'Shared atmospheric sensibility' }
                    ],
                    tracks: [
                      { title: 'Gemini Picked Track', artist: 'NoRec Band', reason: 'Matches the nocturnal mood' }
                    ]
                  })
                }]
              }
            }]
          })
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  artists: [
                    { name: 'Artist ZeroLB', reason: 'Same artist bug' },
                    { name: 'Gemini Band', reason: 'Same dreamy vibe' },
                    { name: 'The Gemini Band', reason: 'Duplicate with The' },
                    { name: 'Peer Orchestra', reason: 'Cinematic lush strings' },
                    { name: 'Gemini Band', reason: 'Exact duplicate' }
                  ],
                  tracks: [
                    { title: 'Own Song', artist: 'Artist ZeroLB', reason: 'Should be excluded' },
                    { title: 'Gemini Song', artist: 'Gemini Band', reason: 'Matching groove' },
                    { title: 'Another Gemini Song', artist: 'Gemini Band', reason: 'Duplicate artist' },
                    { title: 'Peer Song Two', artist: 'Peer Orchestra', reason: 'Distinct artist' }
                  ]
                })
              }]
            }
          }]
        })
      };
    }

    // Never send Authorization to labs.api.listenbrainz.org
    if (u.includes('labs.api.listenbrainz.org')) {
      assert.equal(headers.Authorization, undefined);
      if (u.includes('/acr-lookup/')) {
        if (u.includes('Artist%20H')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify([{ recording_mbid: 'rec-h', artist_mbids: ['art-h'] }])
          };
        }
        if (u.includes('Artist%20NoRec')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify([{ recording_mbid: 'rec-norec', artist_mbids: ['art-norec'] }])
          };
        }
        if (u.includes('Artist%20ZeroLB')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify([])
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify([{ recording_mbid: 'rec-a', artist_mbids: ['art-a'] }])
        };
      }
      if (u.includes('/similar-artists/')) {
        lbSimilarCalls += 1;
        if (u.includes('art-h')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify([
              { name: 'כוורת', artist_mbid: 'art-kaveret', score: 900 },
              { name: 'Pink Floyd', artist_mbid: 'art-pf', score: 850 }
            ])
          };
        }
        if (u.includes('art-norec')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify([{ name: 'NoRec Band', artist_mbid: 'art-nr1', score: 700 }])
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify([{ name: 'ListenBrainz Band', artist_mbid: 'art-lb', score: 920 }])
        };
      }
      if (u.includes('/similar-recordings/')) {
        lbSimilarCalls += 1;
        if (u.includes('rec-h')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify([
              {
                recording_mbid: 'rec-stav',
                recording_name: 'שיר סתיו',
                artist_credit_name: 'כוורת',
                release_name: 'סיפורי פוגי',
                caa_release_mbid: 'rel-stav',
                caa_id: 987
              }
            ])
          };
        }
        if (u.includes('rec-norec')) {
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '[]' };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify([
            {
              recording_mbid: 'rec-lb1',
              recording_name: 'ListenBrainz Song',
              artist_credit_name: 'ListenBrainz Band',
              release_name: 'LB Debut',
              caa_release_mbid: 'rel-lb1',
              caa_id: 555
            }
          ])
        };
      }
      if (u.includes('/mlhd-similar-recordings/')) {
        lbSimilarCalls += 1;
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '[]' };
      }
    }

    if (u.includes('api.listenbrainz.org/1/lb-radio/artist/art-norec')) {
      lbRadioCalls += 1;
      assert.match(u, /pop_begin=80/);
      assert.match(u, /pop_end=100/);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          'art-nr1': [{
            recording_mbid: 'rec-radio-1',
            similar_artist_mbid: 'art-nr1',
            similar_artist_name: 'NoRec Band',
            total_listen_count: 1500
          }]
        })
      };
    }

    if (u.includes('api.listenbrainz.org/1/metadata/recording/')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          'rec-radio-1': {
            recording: { name: 'Radio Verified Track' },
            artist: { name: 'NoRec Band' },
            release: { name: 'Radio Album', caa_release_mbid: 'rel-rad1', caa_id: 777 }
          }
        })
      };
    }

    if (u.includes('musicbrainz.org/ws/2/artist/')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ artists: [] })
      };
    }

    return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
  };

  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: mockFetch
  });

  // 1. ListenBrainz + Gemini hybrid with blurbs ON (zero LB token required)
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'fake-gem', listenbrainzToken: '', enableRelatedBlurbs: true }
  }, storage);

  const relHybrid = await engine.fetchRelatedMusic({ title: 'Track A', artist: 'Artist A' });
  assert.equal(relHybrid.source, 'listenbrainz+gemini');
  assert.equal(relHybrid.sourceLabel, 'ListenBrainz / AI');
  assert.equal(relHybrid.showBlurbs, true);
  assert.deepEqual(relHybrid.artists.map((a) => a.name), ['ListenBrainz Band']);
  assert.equal(relHybrid.artists[0].reason, 'Analog synth kinship');
  assert.deepEqual(relHybrid.tracks.map((t) => t.title), ['ListenBrainz Song']);
  assert.equal(relHybrid.tracks[0].album, 'LB Debut');
  assert.equal(relHybrid.tracks[0].imageUrl, 'https://coverartarchive.org/release/rel-lb1/555-250.jpg');
  assert.equal(relHybrid.tracks[0].reason, 'Shares the driving bassline');
  assert.equal(lbSimilarCalls, 3);
  assert.equal(geminiCalls, 1);

  // 2. Blurbs OFF with ListenBrainz lists present (0 extra Gemini calls)
  Config.saveSettings({
    apis: { enableRelatedBlurbs: false }
  }, storage);

  const relNoBlurbs = await engine.fetchRelatedMusic({ title: 'Track A', artist: 'Artist A' });
  assert.equal(relNoBlurbs.source, 'listenbrainz');
  assert.equal(relNoBlurbs.sourceLabel, 'ListenBrainz');
  assert.equal(relNoBlurbs.showBlurbs, false);
  assert.deepEqual(relNoBlurbs.artists.map((a) => a.name), ['ListenBrainz Band']);
  assert.equal(relNoBlurbs.artists[0].reason, '');
  assert.equal(relNoBlurbs.tracks[0].reason, '');
  assert.equal(lbSimilarCalls, 3);
  assert.equal(geminiCalls, 1);

  // 3. Per-item Hebrew vs English language tags on ListenBrainz lists
  Config.saveSettings({
    apis: { enableRelatedBlurbs: true }
  }, storage);
  const relHebrew = await engine.fetchRelatedMusic({ title: 'Track H', artist: 'Artist H' });
  assert.ok(capturedHebrewPrompt.includes('כוורת [write "reason" in Hebrew (עברית)]'));
  assert.ok(capturedHebrewPrompt.includes('Pink Floyd [write "reason" in English]'));
  assert.ok(capturedHebrewPrompt.includes('שיר סתיו — כוורת [write "reason" in Hebrew (עברית)]'));
  assert.match(relHebrew.artists[0].reason, /[\u0590-\u05FF]/);

  // 4a. Recording-level LB returns 0 tracks + Gemini key set -> Gemini picks tracks first (no lb-radio call)
  const relNoRecGemini = await engine.fetchRelatedMusic({ title: 'Track NoRec', artist: 'Artist NoRec' });
  assert.equal(relNoRecGemini.source, 'listenbrainz+gemini');
  assert.deepEqual(relNoRecGemini.tracks.map((t) => t.title), ['Gemini Picked Track']);
  assert.equal(lbRadioCalls, 0);

  // 4b. Recording-level LB returns 0 tracks + NO Gemini key -> LB Artist Radio (pop_begin=80) + metadata/recording fallback
  Config.saveSettings({
    apis: { geminiApiKey: '', enableRelatedBlurbs: true }
  }, storage);
  const relNoRecRadio = await engine.fetchRelatedMusic({ title: 'Track NoRec', artist: 'Artist NoRec' });
  assert.equal(relNoRecRadio.source, 'listenbrainz');
  assert.equal(lbRadioCalls, 1);
  assert.deepEqual(relNoRecRadio.tracks.map((t) => t.title), ['Radio Verified Track']);
  assert.equal(relNoRecRadio.tracks[0].album, 'Radio Album');
  assert.equal(relNoRecRadio.tracks[0].imageUrl, 'https://coverartarchive.org/release/rel-rad1/777-250.jpg');

  // 5. ListenBrainz unavailable -> Gemini fallback filters current artist and duplicate artists
  Config.saveSettings({
    apis: { geminiApiKey: 'fake-gem', enableRelatedBlurbs: true }
  }, storage);

  const relFallback = await engine.fetchRelatedMusic({ title: 'Track A', artist: 'Artist ZeroLB' });
  assert.equal(relFallback.source, 'gemini');
  assert.equal(relFallback.sourceLabel, 'AI');
  assert.deepEqual(relFallback.artists.map((a) => a.name), ['Gemini Band', 'Peer Orchestra']);
  assert.deepEqual(relFallback.tracks.map((t) => t.artist), ['Gemini Band', 'Peer Orchestra']);

  // 5. Verify anecdotes prompt mixes funny/quirky + factual AND blocks placeholder/low-confidence hallucinations while keeping medium/high
  const anecdotes = await engine.fetchAnecdotes({ title: 'Track B', artist: 'Artist B' }, '');
  assert.equal(anecdotes.items[0].category, 'Funny & Quirky');
  assert.match(capturedAnecdotePrompt, /real, established facts/i);

  const callsBeforePlaceholders = geminiCalls;
  assert.equal(await engine.fetchAnecdotes({ title: 'Some Track', artist: 'Unknown Artist' }), null);
  assert.equal(await engine.fetchAnecdotes({ title: 'Untitled', artist: 'Radiohead' }), null);
  assert.equal(geminiCalls, callsBeforePlaceholders);

  const compilationAnecdotes = await engine.fetchAnecdotes({ title: 'Track C', artist: 'Various Artists', album: 'Soundtrack' }, '');
  assert.ok(compilationAnecdotes && compilationAnecdotes.items.length > 0);

  const filteredAnecdotes = await engine.fetchAnecdotes({ title: 'Confidence Test Track', artist: 'Real Band' }, '');
  assert.deepEqual(filteredAnecdotes.items.map((it) => it.title), ['Medium Gem', 'Verified Gem']);

  assert.equal(await engine.fetchAnecdotes({ title: 'All Rejected Track', artist: 'Real Band' }, ''), null);

  // 6. Failed/rejected stories return null and omit the anecdotes tab (no debug tab)
  const placeholderBlocked = await engine.fetchAnecdotes({ title: 'Some Track', artist: 'Unknown Artist' }, '');
  assert.equal(placeholderBlocked, null);

  const rejectedBlocked = await engine.fetchAnecdotes({ title: 'All Rejected Track', artist: 'Real Band' }, '');
  assert.equal(rejectedBlocked, null);
  const viewsWithoutStories = buildAvailableViews({ track: {}, coverArt: {}, lyrics: {}, anecdotes: rejectedBlocked });
  assert.equal(viewsWithoutStories.views.some((v) => v.id === 'anecdotes'), false);

  // 7. Hebrew track requests Hebrew-only story text and strips mixed Latin glosses/words
  const hebrewStory = await engine.fetchAnecdotes({ title: 'קוק בצהריים', artist: 'החברים של נטאשה' }, '');
  assert.match(capturedHebrewStoryPrompt, /Language & Script Rule \(STRICT\)[\s\S]*Hebrew/);
  assert.equal(hebrewStory.items[0].title, 'שיר סאטירי');
  assert.equal(/[A-Za-z]/.test(hebrewStory.items[0].title + ' ' + hebrewStory.items[0].body), false);
  assert.ok(hebrewStory.items[0].body.includes('1994'));
});

test('MetadataEngine: validateApiKey verifies Gemini, ListenBrainz, and TheAudioDB keys live and records HTTP diagnostics on failure', async () => {
  const storage = createMemoryStorage();
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const mockFetch = async (url, init) => {
    const u = String(url);
    const headers = (init && init.headers) || {};
    if (u.includes('generativelanguage.googleapis.com')) {
      if (u.includes('key=good-gem')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ candidates: [] })
        };
      }
      return {
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        url: u,
        headers: new Headers({
          'content-type': 'application/json',
          'www-authenticate': 'Bearer realm="https://accounts.google.com/"'
        }),
        text: async () => JSON.stringify({
          error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' }
        })
      };
    }
    if (u.includes('api.listenbrainz.org/1/validate-token')) {
      if (headers.Authorization === 'Token good-lb') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ code: 200, message: 'Token valid.', valid: true, user_name: 'audiophile' })
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ code: 200, message: 'Token invalid.', valid: false })
      };
    }
    if (u.includes('theaudiodb.com')) {
      if (u.includes('/123/')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ artists: [{ strArtist: 'Radiohead' }] }) };
      }
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ artists: null }) };
    }
    return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
  };

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: mockFetch
  });

  const gemEmpty = await engine.validateApiKey('gemini', '');
  assert.equal(gemEmpty.state, 'empty');

  const gemOk = await engine.validateApiKey('gemini', 'good-gem', { model: 'gemini-3.5-flash-lite' });
  assert.equal(gemOk.state, 'valid');
  assert.equal(gemOk.ok, true);
  assert.equal(gemOk.debugText, '');

  const gemBad = await engine.validateApiKey('gemini', 'bad-gem', { model: 'gemini-3.5-flash-lite' });
  assert.equal(gemBad.state, 'invalid');
  assert.equal(gemBad.ok, false);
  assert.match(gemBad.message, /HTTP 401/);
  assert.match(gemBad.debugText, /POST https:\/\/generativelanguage\.googleapis\.com/);
  assert.match(gemBad.debugText, /Content-Type: application\/json/);
  assert.match(gemBad.debugText, /Status: 401 Unauthorized/);
  assert.match(gemBad.debugText, /www-authenticate:/i);
  assert.match(gemBad.debugText, /UNAUTHENTICATED/);

  const lbOk = await engine.validateApiKey('listenbrainz', 'good-lb');
  assert.equal(lbOk.state, 'valid');
  assert.match(lbOk.message, /audiophile/);

  const lbBad = await engine.validateApiKey('listenbrainz', 'bad-lb');
  assert.equal(lbBad.state, 'invalid');
  assert.match(lbBad.message, /Token invalid/);
  assert.match(lbBad.debugText, /api\.listenbrainz\.org/);
  assert.equal(lbBad.debugText.includes('Token bad-lb'), false);

  const tadbBlank = await engine.validateApiKey('audiodb', '');
  assert.equal(tadbBlank.state, 'empty');

  const tadbOk = await engine.validateApiKey('audiodb', '123');
  assert.equal(tadbOk.state, 'valid');

  const tadbBad = await engine.validateApiKey('audiodb', 'bad-key');
  assert.equal(tadbBad.state, 'invalid');
  assert.match(tadbBad.debugText, /theaudiodb\.com/);
});

test('DebugLogger + Serve POST /api/debug-log: tracks current track decisions/APIs invisibly, redacts secrets, and writes logs/latest.json', async () => {
  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const uiJs = fs.readFileSync(path.join(rootDir, 'js', 'ui.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-color.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-wings.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-settings.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');
  const gitignore = fs.readFileSync(path.join(rootDir, '.gitignore'), 'utf8');

  assert.match(html, /id="btn-send-debug-log"/);
  assert.match(html, /src="\.\/js\/logger\.js\?v=[\d.]+"[\s\S]*?src="\.\/js\/metadata\.js\?v=[\d.]+"[\s\S]*?src="\.\/js\/app\.js\?v=[\d.]+"/);
  assert.match(uiJs, /btn-send-debug-log[\s\S]*?onSendDebugLog/);
  assert.match(appJs, /AppController\.prototype\.sendDebugLog/);
  assert.match(gitignore, /^logs\/$/m);

  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('old::track', { title: 'Old Song', artist: 'Old Artist', state: 'play' });
  logger.logEvent('ui', 'old_event', { stale: true });
  logger.startTrack('karma police::radiohead::ok computer', {
    title: 'Karma Police',
    artist: 'Radiohead',
    album: 'OK Computer',
    state: 'play',
    service: 'Tidal',
    totlen: 264
  });

  const storage = createMemoryStorage();
  const savedSettings = Config.saveSettings({
    demo: { enabled: false },
    ui: { storiesDebug: false },
    apis: {
      geminiApiKey: 'secret-gemini-key-123',
      listenbrainzToken: 'secret-lb-token-456',
      theAudioDbApiKey: 'secret-tadb-789'
    },
    webos: {
      lgDevSessionToken: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    }
  }, storage);

  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('lrclib.net/api/get')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          trackName: 'Karma Police',
          artistName: 'Radiohead',
          syncedLyrics: '[00:01.00] Karma police'
        })
      };
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify([
                  {
                    title: 'Ending Noise',
                    category: 'Studio Craft',
                    body: 'Radiohead closed Karma Police with Jonny Greenwood self-oscillating a tape delay.',
                    confidence: 'high',
                    sourceHint: 'studio interview'
                  },
                  {
                    title: 'Weak Guess',
                    category: 'History',
                    body: 'Maybe something else.',
                    confidence: 'low',
                    sourceHint: 'guess'
                  }
                ])
              }]
            }
          }]
        })
      };
    }
    if (u.includes('labs.api.listenbrainz.org/similar-artists/')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify([{ name: 'Muse', artist_mbid: 'mb-muse', score: 800 }])
      };
    }
    return {
      ok: false,
      status: 404,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => '{}'
    };
  };

  const engine = new MetadataEngine({
    cache,
    logger,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: mockFetch
  });

  const meta = await engine.fetchAll({
    title: 'Karma Police',
    artist: 'Radiohead',
    album: 'OK Computer',
    totlen: 264
  });
  assert.equal(meta.lyrics.synced, true);
  assert.equal(meta.anecdotes.items.length, 1);

  const session = logger.getCurrentSession();
  assert.equal(session.trackKey, 'karma police::radiohead::ok computer');
  assert.equal(session.events.some((e) => e.event === 'old_event'), false);
  assert.ok(session.apiCalls.some((c) => c.provider === 'lrclib' && c.ok));
  assert.ok(session.apiCalls.some((c) => c.provider === 'gemini' && c.ok));
  assert.ok(session.decisions.some((d) => d.scope === 'metadata.anecdotes' && d.detail && Array.isArray(d.detail.itemDecisions)));
  assert.ok(session.decisions.some((d) => d.scope === 'metadata.fetchAll' && d.decision === 'completed'));

  // Verify secrets are redacted in both API call URLs and settings snapshot
  const tempLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluos-debug-logs-'));
  const server = createServer({ logDir: tempLogDir, quiet: true, enableDebugLog: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address();
    const origin = `http://127.0.0.1:${addr.port}`;

    const sendRes = await logger.sendReport(`${origin}/api/debug-log`, {
      settings: savedSettings,
      currentState: {
        effectiveMode: 'editorial',
        currentViewId: 'lyrics'
      }
    });

    assert.equal(sendRes.ok, true);
    assert.ok(sendRes.file.endsWith('.json'));
    assert.ok(fs.existsSync(path.join(tempLogDir, 'latest.json')));

    const writtenRaw = fs.readFileSync(path.join(tempLogDir, 'latest.json'), 'utf8');
    assert.equal(writtenRaw.includes('secret-gemini-key-123'), false);
    assert.equal(writtenRaw.includes('secret-lb-token-456'), false);
    assert.equal(writtenRaw.includes('secret-tadb-789'), false);
    assert.equal(writtenRaw.includes('0123456789abcdef0123456789abcdef'), false);

    const parsedWritten = JSON.parse(writtenRaw);
    assert.equal(parsedWritten.trackSession.track.title, 'Karma Police');
    assert.equal(parsedWritten.currentState.currentViewId, 'lyrics');

    const getDebugRes = await fetch(`${origin}/api/debug-log`);
    assert.equal(getDebugRes.status, 405);

    const badJsonRes = await fetch(`${origin}/api/debug-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid'
    });
    assert.equal(badJsonRes.status, 400);

    const staticLogsRes = await fetch(`${origin}/logs/latest.json`);
    assert.equal(staticLogsRes.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempLogDir, { recursive: true, force: true });
  }
});

test('Credits view: MusicBrainz release/recording lookup, Wikipedia deterministic fallback, Gemini over unstructured Wikipedia, and DebugLogger tracing', async () => {
  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const uiJs = fs.readFileSync(path.join(rootDir, 'js', 'ui.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-color.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-wings.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-settings.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(rootDir, 'css', 'styles.css'), 'utf8');

  assert.match(html, /id="view-credits"/);
  assert.match(html, /id="set-enable-credits"/);
  assert.match(uiJs, /UIManager\.prototype\._renderCreditsView/);
  assert.match(uiJs, /data\.source === 'wikipedia\+gemini'/);
  assert.match(appJs, /creditsSource:/);
  assert.match(css, /\.credits-grid/);

  // 1. MusicBrainz Single-Track Recording Query (scoped by rgid) + Shared release-group lookup + 503 retry + Rate-limiter
  {
    const storage = createMemoryStorage();
    Config.saveSettings({
      demo: { enabled: false },
      apis: { geminiApiKey: '', listenbrainzToken: '', theAudioDbApiKey: '' }
    }, storage);
    const cache = new TTLIndexedDBCache({ indexedDB: null });
    await cache.init();
    const logger = new DebugLogger.TrackDebugLogger();
    logger.startTrack('karma police::radiohead::ok computer', {
      title: 'Karma Police',
      artist: 'Radiohead',
      album: 'OK Computer',
      totlen: 262
    });

    let rgCalls = 0;
    let recLookupCalls = 0;
    let fullReleaseBrowseCalls = 0;
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org/ws/2/release-group/')) {
        rgCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            'release-groups': [{ id: 'rg-okc', title: 'OK Computer', 'primary-type': 'Album' }]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/release?release-group=')) {
        fullReleaseBrowseCalls += 1;
      }
      if (u.includes('musicbrainz.org/ws/2/recording/?query=') && u.includes('rgid%3Arg-okc')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            recordings: [{
              id: 'rec-kp',
              title: 'Karma Police',
              length: 262426,
              score: 100,
              releases: [{ title: 'OK Computer', date: '1997-05-21' }]
            }]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/rec-kp?')) {
        recLookupCalls += 1;
        if (recLookupCalls === 1) {
          return {
            ok: false,
            status: 503,
            statusText: 'Service Unavailable',
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: 'busy' })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            id: 'rec-kp',
            title: 'Karma Police',
            length: 262426,
            relations: [
              { 'target-type': 'artist', type: 'instrument', attributes: ['guitar'], artist: { name: 'Jonny Greenwood' } },
              { 'target-type': 'artist', type: 'instrument', attributes: ['piano'], artist: { name: 'Jonny Greenwood' } },
              { 'target-type': 'artist', type: 'vocal', attributes: [], artist: { name: 'Thom Yorke' } },
              { 'target-type': 'artist', type: 'producer', attributes: [], artist: { name: 'Nigel Godrich' } },
              { 'target-type': 'artist', type: 'mix', attributes: [], artist: { name: 'Nigel Godrich' } },
              {
                'target-type': 'work',
                type: 'performance',
                work: {
                  title: 'Karma Police',
                  relations: [
                    { 'target-type': 'artist', type: 'lyricist', attributes: [], artist: { name: 'Thom Yorke' } },
                    { 'target-type': 'artist', type: 'composer', attributes: [], artist: { name: 'Radiohead' } }
                  ]
                }
              }
            ]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    };

    const engine = new MetadataEngine({
      cache,
      logger,
      musicBrainzMinIntervalMs: 5,
      getSettings: () => Config.loadSettings(storage),
      fetchFn: mockFetch
    });

    const [cover, credits] = await Promise.all([
      engine.fetchCoverArt({ title: 'Karma Police', artist: 'Radiohead', album: 'OK Computer', totlen: 262 }),
      engine.fetchCredits({ title: 'Karma Police', artist: 'Radiohead', album: 'OK Computer', totlen: 262 })
    ]);

    assert.equal(fullReleaseBrowseCalls, 0, 'Should NOT fetch full album release tracklists');
    assert.equal(rgCalls, 1, 'fetchCoverArt and fetchCredits should share release-group lookup');
    assert.equal(recLookupCalls, 2, 'Should retry once on 503');
    assert.equal(cover.mbid, 'rg-okc');
    assert.equal(credits.source, 'musicbrainz');
    assert.equal(credits.sourceLabel, 'MusicBrainz');
    assert.equal(credits.scope, 'track');
    assert.equal(credits.trackTitle, 'Karma Police');
    assert.equal(credits.releaseTitle, 'OK Computer');
    assert.deepEqual(credits.performers.find((p) => p.name === 'Jonny Greenwood').roles, ['Guitar', 'Piano']);
    assert.deepEqual(credits.production.find((p) => p.name === 'Nigel Godrich').roles, ['Producer', 'Mixing']);
    assert.deepEqual(credits.songwriting.find((p) => p.name === 'Thom Yorke').roles, ['Lyricist']);

    const sess = logger.getCurrentSession();
    const resolvedDecision = sess.decisions.find((d) => d.scope === 'metadata.credits' && d.decision === 'credits_resolved');
    assert.ok(resolvedDecision && resolvedDecision.detail && resolvedDecision.detail.credits);
    assert.equal(resolvedDecision.detail.credits.recordingId, 'rec-kp');
    assert.ok(sess.apiCalls.some((c) => c.provider === 'musicbrainz' && c.ok));
  }

  // 2. MusicBrainz Recording Search Fallback (penalizes live disambiguation, matches duration)
  {
    const storage = createMemoryStorage();
    Config.saveSettings({ demo: { enabled: false } }, storage);
    const cache = new TTLIndexedDBCache({ indexedDB: null });
    await cache.init();

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org/ws/2/recording/?query=')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            recordings: [
              { id: 'rec-live', title: 'Track X', length: 300000, disambiguation: 'live, 2001 Glastonbury', score: 100 },
              { id: 'rec-studio', title: 'Track X', length: 210000, disambiguation: '', score: 95 }
            ]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/rec-studio?')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            id: 'rec-studio',
            relations: [
              { 'target-type': 'artist', type: 'producer', attributes: [], artist: { name: 'Rick Rubin' } }
            ]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    };

    const engine = new MetadataEngine({
      cache,
      musicBrainzMinIntervalMs: 0,
      getSettings: () => Config.loadSettings(storage),
      fetchFn: mockFetch
    });

    const credits = await engine.fetchCredits({ title: 'Track X', artist: 'Artist X', totlen: 210 });
    assert.equal(credits.source, 'musicbrainz');
    assert.equal(credits.production[0].name, 'Rick Rubin');
  }

  // 3. Wikipedia Deterministic Wikitext Fallback (Hebrew song infobox)
  {
    const storage = createMemoryStorage();
    Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '' } }, storage);
    const cache = new TTLIndexedDBCache({ indexedDB: null });
    await cache.init();
    const logger = new DebugLogger.TrackDebugLogger();
    logger.startTrack('הפרח בגני::זוהר ארגוב::', { title: 'הפרח בגני', artist: 'זוהר ארגוב' });

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('he.wikipedia.org/w/api.php')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            parse: {
              title: 'הפרח בגני',
              wikitext: {
                '*': '{{סינגל\n| אלבום = [[נכון להיום]]\n| כותב = [[אביהו מדינה]]\n| מלחין = [[אביהו מדינה]], [[משה בן-משה|משה בן מוש]]\n}}'
              }
            }
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    };

    const engine = new MetadataEngine({
      cache,
      logger,
      musicBrainzMinIntervalMs: 0,
      getSettings: () => Config.loadSettings(storage),
      fetchFn: mockFetch
    });

    const credits = await engine.fetchCredits({ title: 'הפרח בגני', artist: 'זוהר ארגוב' });
    assert.equal(credits.source, 'wikipedia');
    assert.equal(credits.sourceLabel, 'Wikipedia');
    assert.equal(credits.scope, 'track');
    assert.equal(credits.trackTitle, 'הפרח בגני');
    assert.ok(credits.songwriting.some((s) => s.name === 'אביהו מדינה' && s.roles.includes('Lyricist') && s.roles.includes('Composer')));
    assert.ok(credits.songwriting.some((s) => s.name === 'משה בן מוש' && s.roles.includes('Composer')));
    assert.ok(logger.getCurrentSession().decisions.some((d) => d.scope === 'metadata.credits' && d.decision === 'wikipedia_track_parsed'));
  }

  // 3b. Prefer Wikipedia == Personnel == over MusicBrainz when track Wikipedia Personnel exists
  {
    const storage = createMemoryStorage();
    Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '' } }, storage);
    const cache = new TTLIndexedDBCache({ indexedDB: null });
    await cache.init();
    const logger = new DebugLogger.TrackDebugLogger();
    logger.startTrack('when we was fab::george harrison::cloud nine', {
      title: 'When We Was Fab',
      artist: 'George Harrison',
      album: 'Cloud Nine',
      totlen: 240
    });

    let mbCalls = 0;
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org')) {
        mbCalls += 1;
      }
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('action=query')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: {
              pages: {
                '1': { title: 'When We Was Fab (George Harrison song)', missing: '' },
                '2': {
                  pageid: 999,
                  title: 'When We Was Fab',
                  revisions: [{
                    slots: {
                      main: {
                        '*': '{{Infobox song\n| artist = [[George Harrison]]\n| writer = * [[George Harrison]]\n* [[Jeff Lynne]]\n| producer = * Jeff Lynne\n* George Harrison\n}}\n==Personnel==\n*[[George Harrison]]&nbsp;– lead vocals, [[sitar]]\n*[[Gary Wright]]&nbsp;– piano\n*[[Ringo Starr]]&nbsp;– drums\n'
                      }
                    }
                  }]
                }
              }
            }
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    };

    const engine = new MetadataEngine({
      cache,
      logger,
      musicBrainzMinIntervalMs: 0,
      getSettings: () => Config.loadSettings(storage),
      fetchFn: mockFetch
    });

    const credits = await engine.fetchCredits({
      title: 'When We Was Fab',
      artist: 'George Harrison',
      album: 'Cloud Nine',
      totlen: 240
    });

    assert.equal(mbCalls, 0, 'Should prefer Wikipedia Personnel without querying MusicBrainz');
    assert.equal(credits.source, 'wikipedia');
    assert.equal(credits.sourceLabel, 'Wikipedia');
    assert.deepEqual(credits.performers.find((p) => p.name === 'Gary Wright').roles, ['piano']);
    assert.deepEqual(credits.performers.find((p) => p.name === 'George Harrison').roles, ['lead vocals', 'sitar']);
    assert.equal(credits.performers.some((p) => p.name === 'Elton John'), false);
    assert.ok(logger.getCurrentSession().decisions.some((d) => d.scope === 'metadata.credits' && d.decision === 'preferred_wikipedia_personnel'));
  }

  // 4. Gemini Grounded Extraction over Unstructured Wikipedia Prose
  {
    const storage = createMemoryStorage();
    Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: 'test-key', geminiModel: 'gemini-3.5-flash-lite' } }, storage);
    const cache = new TTLIndexedDBCache({ indexedDB: null });
    await cache.init();
    const logger = new DebugLogger.TrackDebugLogger();
    logger.startTrack('prose song::indie artist::', { title: 'Prose Song', artist: 'Indie Artist' });

    let capturedGeminiPrompt = '';
    const mockFetch = async (url, init) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/w/api.php')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            parse: {
              title: 'Prose Song',
              wikitext: {
                '*': '{{Infobox song\n| artist = Indie Artist\n}}\n== Production ==\nProse Song was written by Alice Writer, engineered by Bob Mixer, and featured Clara Cellist on cello.'
              }
            }
          })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        capturedGeminiPrompt = JSON.parse(init.body).contents[0].parts[0].text;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    songwriting: [{ name: 'Alice Writer', roles: ['Writer'] }],
                    performers: [{ name: 'Clara Cellist', roles: ['Cello'] }],
                    production: [{ name: 'Bob Mixer', roles: ['Engineer'] }],
                    other: []
                  })
                }]
              }
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    };

    const engine = new MetadataEngine({
      cache,
      logger,
      musicBrainzMinIntervalMs: 0,
      getSettings: () => Config.loadSettings(storage),
      fetchFn: mockFetch
    });

    const credits = await engine.fetchCredits({ title: 'Prose Song', artist: 'Indie Artist' });
    assert.ok(capturedGeminiPrompt.includes('Clara Cellist'));
    assert.equal(credits.source, 'wikipedia+gemini');
    assert.equal(credits.sourceLabel, 'Wikipedia / AI');
    assert.equal(credits.isAiGenerated, true);
    assert.equal(credits.performers[0].name, 'Clara Cellist');
    assert.ok(logger.getCurrentSession().decisions.some((d) => d.scope === 'metadata.credits' && d.decision === 'wikipedia_gemini_extracted'));
  }
});

test('Anecdotes & Gemini resilience: bare album Wikipedia lookup, deduplicated Wikipedia fetches, 20s Gemini timeout, and no gemini-2.5-flash-lite fallback', async () => {
  // 1. Default geminiTimeoutMs is 20000 while timeoutMs is 8000, and thinkingBudget is not forced to 0
  const defaultEngine = new MetadataEngine({});
  assert.equal(defaultEngine.timeoutMs, 8000);
  assert.equal(defaultEngine.geminiTimeoutMs, 20000);

  // 2. Bare album Wikipedia page (Second_Song) is found, shared across fetchAll sections without duplicate fetches,
  //    and 503 on gemini-3.5-flash-lite falls back to gemini-3.1-flash-lite (NOT removed gemini-2.5-flash-lite)
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'gem-key', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' },
    ui: { enabledViews: { lyrics: false, anecdotes: true, artist: true, album: true, credits: false, related: false } }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let secondSongCalls = 0;
  let capturedAnecdotePrompt = '';
  let capturedGenConfig = null;
  const geminiModelsCalled = [];

  const mockFetch = async (url, init) => {
    const u = String(url);
    if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/Second_Song') && !u.includes('_(')) {
      secondSongCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          title: 'Second Song',
          type: 'standard',
          extract: 'Second Song is a 2026 studio album by Neil Young recorded at Shangri La in Malibu and produced by Lou Adler.'
        })
      };
    }
    if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/Neil_Young') && !u.includes('_(')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          title: 'Neil Young',
          type: 'standard',
          extract: 'Neil Young is a Canadian and American singer-songwriter and musician.'
        })
      };
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      const m = u.match(/models\/([^:]+):generateContent/);
      const modelName = m ? decodeURIComponent(m[1]) : '';
      geminiModelsCalled.push(modelName);
      const bodyObj = JSON.parse(init.body);
      const prompt = bodyObj.contents[0].parts[0].text;
      if (prompt.includes('Shangri La')) {
        capturedAnecdotePrompt = prompt;
        capturedGenConfig = bodyObj.generationConfig;
      }
      if (prompt.includes('Summarize the album')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Recorded at Shangri La in Malibu with Lou Adler.' }] } }]
          })
        };
      }
      return {
        ok: false,
        status: 503,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ error: { code: 503, message: 'High demand' } })
      };
    }
    return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
  };

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: mockFetch
  });

  const result = await engine.fetchAll({
    title: 'Day after Day',
    artist: 'Neil Young',
    album: 'Second Song',
    totlen: 424
  });

  assert.equal(secondSongCalls, 1, 'In-flight Wikipedia summary fetch for Second_Song should be deduplicated across sections');
  assert.ok(capturedAnecdotePrompt.includes('Parent Album Context (Second Song):'));
  assert.deepEqual(capturedGenConfig && capturedGenConfig.thinkingConfig, { thinkingLevel: 'LOW' });
  assert.equal('thinkingBudget' in ((capturedGenConfig && capturedGenConfig.thinkingConfig) || {}), false, 'Must not set thinkingBudget');
  assert.ok(geminiModelsCalled.includes('gemini-3.5-flash-lite'));
  assert.ok(geminiModelsCalled.includes('gemini-3.1-flash-lite'));
  assert.equal(geminiModelsCalled.includes('gemini-2.5-flash-lite'), false);
  assert.equal(result.anecdotes.source, 'wikipedia');
  assert.equal(result.anecdotes.modelLabel, '');
  assert.equal(result.anecdotes.items.length, 1);

  // 3. Timeout: slow gemini-3.5-flash-lite triggers geminiTimeoutMs and does NOT retry gemini-2.5-flash-lite
  const timeoutCache = new TTLIndexedDBCache({ indexedDB: null });
  await timeoutCache.init();
  const timeoutModels = [];
  const timeoutEngine = new MetadataEngine({
    cache: timeoutCache,
    timeoutMs: 200,
    geminiTimeoutMs: 40,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = String(url);
      if (u.includes('generativelanguage.googleapis.com')) {
        const m = u.match(/models\/([^:]+):generateContent/);
        const modelName = m ? decodeURIComponent(m[1]) : '';
        timeoutModels.push(modelName);
        return new Promise((_resolve, reject) => {
          if (init && init.signal) {
            init.signal.addEventListener('abort', () => {
              const err = new Error('signal is aborted without reason');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          }
        });
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const gemRes = await timeoutEngine._callGemini('Test prompt');
  assert.equal(gemRes.ok, false);
  assert.equal(gemRes.model, 'gemini-3.5-flash-lite');
  assert.deepEqual(timeoutModels, ['gemini-3.5-flash-lite']);
});

test('OLED Progress Protection: horizontal/vertical orbit, 15s pause dimming, and Showcase flex-gap vertical drift', () => {
  const rootDir = path.resolve(__dirname, '..');
  const css = fs.readFileSync(path.join(rootDir, 'css', 'styles.css'), 'utf8');

  const {
    AppController,
    computeOledOrbitOffset,
    OLED_ORBIT_X_PERIOD_MS,
    OLED_ORBIT_Y_PERIOD_MS
  } = require('../js/app.js');

  // Verify coprime ±6px horizontal/vertical Lissajous orbit (~15-17m periods) visits both interior pixels and extremes
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  assert.notEqual(OLED_ORBIT_X_PERIOD_MS, OLED_ORBIT_Y_PERIOD_MS);
  assert.ok(OLED_ORBIT_X_PERIOD_MS >= 600000 && OLED_ORBIT_Y_PERIOD_MS >= 600000);
  assert.equal(gcd(OLED_ORBIT_X_PERIOD_MS / 1000, OLED_ORBIT_Y_PERIOD_MS / 1000), 1);
  const visitedOrbitCoords = new Set();
  let sawInterior = false;
  for (let sec = 0; sec < 3600; sec += 7) {
    const pt = computeOledOrbitOffset(sec * 1000);
    assert.ok(pt.xPx >= -6 && pt.xPx <= 6);
    assert.ok(pt.yPx >= -6 && pt.yPx <= 6);
    if (Math.abs(pt.xPx) <= 2 && Math.abs(pt.yPx) <= 2) {
      sawInterior = true;
    }
    visitedOrbitCoords.add(`${pt.xPx},${pt.yPx}`);
  }
  assert.equal(sawInterior, true);
  assert.ok(visitedOrbitCoords.size > 60, `Expected 2D Lissajous sweep across >60 grid coords, got ${visitedOrbitCoords.size}`);

  // Verify CSS hooks for smooth OLED orbit/progress transforms, pause dimming, and Showcase flex-gap drift
  assert.match(css, /#pixel-orbit-layer\s*\{[\s\S]*?transition:\s*opacity\s+220ms\s+ease,\s*transform\s+950ms\s+linear;/);
  assert.match(css, /body\.is-showcase-dimmed\s+#pixel-orbit-layer\s*\{[\s\S]*?transition:\s*opacity\s+1200ms\s+ease,\s*transform\s+950ms\s+linear;/);
  assert.match(css, /\.progress-section\.is-pause-dimmed\s*\{[\s\S]*?opacity:\s*0\.28;/);
  assert.match(css, /body\.mode-showcase \.progress-section\s*\{[\s\S]*?--showcase-progress-drift-y/);
  assert.match(css, /body\.mode-showcase \.progress-section\s*\{[\s\S]*?transition:\s*opacity\s+220ms\s+ease,\s*transform\s+950ms\s+linear;/);

  const UI = require('../js/ui.js');

  const classes = new Set();
  const styles = new Map();
  const progressSec = {
    offsetTop: 800,
    offsetHeight: 40,
    classList: {
      toggle(cls, force) {
        if (force) classes.add(cls);
        else classes.delete(cls);
      }
    },
    style: {
      setProperty(k, v) { styles.set(k, v); },
      getPropertyValue(k) { return styles.get(k) || ''; }
    }
  };
  const trackMeta = { offsetTop: 680, offsetHeight: 100 }; // bottom = 780 -> topGap = 20px -> maxUp = 16px
  const controlsStrip = { offsetTop: 856, offsetHeight: 50 }; // bottomGap = 16px -> maxDown = 12px
  const panel = {
    clientHeight: 940,
    querySelector(sel) {
      if (sel === '.track-meta') return trackMeta;
      if (sel === '.controls-strip') return controlsStrip;
      return null;
    }
  };

  const prevDoc = global.document;
  global.document = {
    getElementById(id) {
      return id === 'now-playing-panel' ? panel : null;
    },
    querySelector(sel) {
      return (sel === '#now-playing-panel .progress-section' || sel === '.progress-section') ? progressSec : null;
    }
  };

  try {
    UI.setProgressPauseDimmed(true);
    assert.equal(classes.has('is-pause-dimmed'), true);
    UI.setProgressPauseDimmed(false);
    assert.equal(classes.has('is-pause-dimmed'), false);

    // Bounded within flex gaps: topGap=20 (-4 => 16px), bottomGap=16 (-4 => 12px)
    const upPx = UI.setShowcaseProgressDrift(-1);
    assert.equal(upPx, -16);
    assert.equal(styles.get('--showcase-progress-drift-y'), '-16px');

    const downPx = UI.setShowcaseProgressDrift(1);
    assert.equal(downPx, 12);
    assert.equal(styles.get('--showcase-progress-drift-y'), '12px');

    const resetPx = UI.setShowcaseProgressDrift(0);
    assert.equal(resetPx, 0);
    assert.equal(styles.get('--showcase-progress-drift-y'), '0px');

    // Verify AppController._syncProgressPauseDim timing & wake behavior
    const dimEvents = [];
    const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;
    globalThis.BluOSTV = globalThis.BluOSTV || {};
    globalThis.BluOSTV.UI = {
      isSettingsOpen: () => false,
      setProgressPauseDimmed: (flag) => dimEvents.push(flag)
    };
    try {
      const ctrl = new AppController();
      const t0 = 1000000;
      ctrl.state.lastStatus = { state: 'pause' };
      ctrl.state.pausedSinceAt = t0;
      ctrl.state.lastActivityAt = t0;

      ctrl._syncProgressPauseDim(t0 + 10000);
      assert.equal(ctrl.state.isProgressPausedDimmed, false);

      ctrl._syncProgressPauseDim(t0 + 16000);
      assert.equal(ctrl.state.isProgressPausedDimmed, true);

      // Resuming playback immediately undims
      ctrl.state.lastStatus = { state: 'play' };
      ctrl.state.pausedSinceAt = 0;
      ctrl._syncProgressPauseDim(t0 + 17000);
      assert.equal(ctrl.state.isProgressPausedDimmed, false);

      // Pause again, dim after 15s, then activity wakes it
      ctrl.state.lastStatus = { state: 'pause' };
      ctrl.state.pausedSinceAt = t0 + 20000;
      ctrl._syncProgressPauseDim(t0 + 36000);
      assert.equal(ctrl.state.isProgressPausedDimmed, true);

      ctrl.state.lastActivityAt = t0 + 37000;
      ctrl._syncProgressPauseDim(t0 + 37000);
      assert.equal(ctrl.state.isProgressPausedDimmed, false);
      assert.deepEqual(dimEvents, [true, false, true, false]);
    } finally {
      globalThis.BluOSTV.UI = prevUI;
    }
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});


test('OLED Progress Toggles: Playhead Dot defaults off, Album-Art Adaptive Color defaults on (vibrant) with Cover Art Archive -> default palette fallback', async () => {
  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(rootDir, 'css', 'styles.css'), 'utf8');

  // 1. Both independent toggles exist in Display settings: playhead dot defaults off, adaptive accent defaults on (vibrant)
  const defaults = Config.loadSettings(createMemoryStorage());
  assert.equal(defaults.ui.progressPlayheadDot, false);
  assert.equal(defaults.ui.adaptiveAccentColor, true);
  assert.equal(defaults.ui.adaptiveAccentMode, 'vibrant');
  assert.ok(html.includes('id="set-progress-playhead-dot" type="checkbox"'));
  assert.ok(html.includes('id="set-adaptive-accent-color" type="checkbox" checked'));
  assert.ok(html.includes('id="set-adaptive-accent-mode"'));
  assert.ok(html.includes('Album-Art Adaptive Accent Color'));
  assert.match(css, /\.progress-section\.is-playhead-dot\s+\.progress-fill\s*\{[\s\S]*?opacity:\s*0;/);
  assert.match(css, /\.progress-section\.is-playhead-dot\.is-interacting\s+\.progress-fill/);

  const UI = require('../js/ui.js');
  const { AppController } = require('../js/app.js');
  const uiJs = fs.readFileSync(path.join(rootDir, 'js', 'ui.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-color.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-wings.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'js', 'ui-settings.js'), 'utf8');

  // Verify main UI cyan accents adapt via :root tokens while #settings-dialog stays non-adaptive,
  // and LG TV replaces the blue gear emoji with a monochrome currentColor SVG icon.
  assert.match(css, /\.format-pill\s*\{[\s\S]*?var\(--accent-text\)[\s\S]*?rgba\(var\(--accent-rgb\)/);
  assert.doesNotMatch(css, /\.primary-transport\s*\{[^}]*var\(--accent-rgb\)/);
  assert.doesNotMatch(css, /body\.is-android-tv\s+\.primary-transport\s*\{[^}]*var\(--accent-rgb\)/);
  assert.match(css, /\.primary-transport:hover,\s*\.primary-transport:focus-visible\s*\{[^}]*rgba\(var\(--accent-rgb\)/);
  assert.match(css, /body\.is-dpad-focus-mode\s+\.primary-transport:focus\s*\{[^}]*rgba\(var\(--accent-rgb\)/);
  assert.match(css, /\.stage-tab\.is-active\s*\{[\s\S]*?rgba\(var\(--accent-rgb\)/);
  assert.match(css, /\.cycle-dot\.is-active\s*\{[\s\S]*?var\(--accent-primary\)/);
  assert.match(css, /\.source-badge\s*\{[\s\S]*?border-left:\s*3px\s+solid\s+var\(--accent-primary\)/);
  assert.match(css, /\.trivia-card-title\s*\{[\s\S]*?color:\s*var\(--accent-text\)/);
  assert.match(css, /\.related-card\.is-clickable:focus-visible[\s\S]*?\{[\s\S]*?border-color:\s*var\(--accent-primary\);/);
  assert.doesNotMatch(css, /\.related-card\.is-clickable:focus-visible[\s\S]*?\{[^}]*var\(--border-focus\)/);
  assert.match(css, /\.tracklist-row\.is-clickable:focus-visible\s*\{[\s\S]*?outline:\s*3px\s+solid\s+var\(--accent-primary\);/);
  assert.match(css, /#settings-dialog\s+:focus-visible\s*\{[\s\S]*?var\(--border-focus\)/);
  assert.match(css, /\.settings-section\s+legend\s*\{[\s\S]*?color:\s*var\(--accent-cyan\)/);
  assert.match(css, /input\[type="checkbox"\]\.tv-switch-input:checked\s*\{[\s\S]*?border-color:\s*var\(--accent-cyan\)/);
  assert.match(uiJs, /settings:\s*\['/);
  assert.match(uiJs, /setButtonIconOrGlyph\(byId\('settings-glyph'\),\s*'settings'/);

  // 2. Pixel extraction produces bounded OLED-safe colors + accentRgb/accentTextColor and returns null on black/transparent input
  const warmCoolPixels = new Uint8ClampedArray([
    240, 90, 20, 255,
    245, 95, 25, 255,
    235, 85, 18, 255,
    30, 180, 140, 255,
    35, 175, 135, 255
  ]);
  const extracted = UI.extractAdaptivePaletteFromPixels(warmCoolPixels);
  assert.ok(extracted && extracted.startColor.startsWith('rgb('));
  assert.ok(extracted.endColor.startsWith('rgb('));
  assert.ok(extracted.dotColor.startsWith('rgb('));
  assert.match(extracted.accentRgb, /^\d+,\s*\d+,\s*\d+$/);
  assert.ok(extracted.accentTextColor.startsWith('rgb('));
  assert.notEqual(extracted.startColor, extracted.endColor);

  const blackOnlyPixels = new Uint8ClampedArray([0, 0, 0, 255, 5, 5, 5, 255, 255, 255, 255, 0]);
  assert.equal(UI.extractAdaptivePaletteFromPixels(blackOnlyPixels), null);

  // Monochrome/B&W cover with near-white JPEG rounding (254,255,253) and subtle gray must stay neutral, not boost chroma noise into bright green
  const monochromeJpegPixels = new Uint8ClampedArray([
    254, 255, 253, 255,
    254, 255, 253, 255,
    120, 128, 118, 255,
    92, 95, 90, 255,
    60, 62, 60, 255
  ]);
  const monoPalette = UI.extractAdaptivePaletteFromPixels(monochromeJpegPixels);
  assert.ok(monoPalette && monoPalette.startColor.startsWith('rgb('));
  assert.match(monoPalette.accentRgb, /^\d+,\s*\d+,\s*\d+$/);
  assert.ok(monoPalette.accentTextColor.startsWith('rgb('));
  const m = monoPalette.startColor.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
  assert.ok(m);
  assert.ok(Math.max(Number(m[1]), Number(m[2]), Number(m[3])) - Math.min(Number(m[1]), Number(m[2]), Number(m[3])) <= 20);

  // 3. Playhead Dot + Interaction classes, :root token application/removal, and Adaptive Color fallback chain
  const classes = new Set();
  const appliedPalettes = [];
  const sampledUrls = [];
  const rootProps = Object.create(null);
  let caaFallbackCalls = 0;

  const progressSec = {
    classList: {
      toggle(cls, force) {
        if (force) classes.add(cls);
        else classes.delete(cls);
      },
      add(cls) { classes.add(cls); },
      remove(cls) { classes.delete(cls); },
      contains(cls) { return classes.has(cls); }
    },
    style: {
      setProperty() {},
      removeProperty() {}
    }
  };
  const docElement = {
    style: {
      setProperty(k, v) { rootProps[k] = v; },
      removeProperty(k) { delete rootProps[k]; }
    }
  };
  const prevDoc = global.document;
  global.document = {
    documentElement: docElement,
    getElementById() { return null; },
    querySelector(sel) {
      return (sel === '#now-playing-panel .progress-section' || sel === '.progress-section') ? progressSec : null;
    }
  };

  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;
  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.UI = {
    setProgressPlayheadDot: (flag) => UI.setProgressPlayheadDot(flag),
    setAdaptiveAccentPalette: (pal) => {
      appliedPalettes.push(pal);
      UI.setAdaptiveAccentPalette(pal);
    },
    sampleImageAdaptivePalette: async (url) => {
      sampledUrls.push(url);
      if (url.includes('coverartarchive.org')) {
        return { startColor: 'rgb(190, 110, 60)', endColor: 'rgb(60, 150, 140)', dotColor: 'rgb(205, 130, 80)' };
      }
      return null; // Simulate Tidal / BluOS CDN CORS tainting
    }
  };

  const prevLogger = globalThis.BluOSTV.DebugLogger;
  const loggedColorDecisions = [];
  globalThis.BluOSTV.DebugLogger = {
    logDecision(scope, decision, detail) {
      if (scope === 'ui.adaptiveColor') {
        loggedColorDecisions.push({ decision, detail });
      }
    }
  };
  try {
    UI.setProgressPlayheadDot(true);
    assert.equal(classes.has('is-playhead-dot'), true);
    UI.triggerProgressInteraction(80);
    assert.equal(classes.has('is-interacting'), true);
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(classes.has('is-interacting'), false);

    UI.setProgressPlayheadDot(false);
    assert.equal(classes.has('is-playhead-dot'), false);

    const ctrl = new AppController();
    ctrl.metadataEngine = {
      fetchCoverArtArchiveFallback: async (track) => {
        caaFallbackCalls += 1;
        if (track.album === 'Unknown Obscure Album') {
          return { url: '', source: 'none', sourceLabel: '' };
        }
        return {
          url: 'https://coverartarchive.org/release-group/abc-123/front-500',
          source: 'coverartarchive',
          sourceLabel: 'MusicBrainz / Cover Art Archive'
        };
      }
    };

    // Case A: Toggle OFF -> keeps default cyan-violet palette (null) and skips sampling/CAA
    ctrl.state.settings = Config.loadSettings(createMemoryStorage());
    ctrl.state.settings.ui.adaptiveAccentColor = false;
    ctrl.state.currentTrackKey = 'song::band::album';
    ctrl.state.lastStatus = { title: 'Song', artist: 'Band', album: 'Album', image: 'https://resources.tidal.com/art.jpg' };
    await ctrl._syncAdaptiveAccentColor();
    assert.equal(sampledUrls.length, 0);
    assert.equal(caaFallbackCalls, 0);
    assert.equal(appliedPalettes[appliedPalettes.length - 1], null);
    assert.equal(Object.keys(rootProps).length, 0);

    // Case B: Toggle ON + BluOS/Tidal CORS block -> falls back to Cover Art Archive -> applies :root tokens
    ctrl.state.settings.ui.adaptiveAccentColor = true;
    await ctrl._syncAdaptiveAccentColor();
    assert.deepEqual(sampledUrls, [
      'https://resources.tidal.com/art.jpg',
      'https://coverartarchive.org/release-group/abc-123/front-500'
    ]);
    assert.equal(caaFallbackCalls, 1);
    assert.deepEqual(appliedPalettes[appliedPalettes.length - 1], {
      startColor: 'rgb(190, 110, 60)',
      endColor: 'rgb(60, 150, 140)',
      dotColor: 'rgb(205, 130, 80)'
    });
    assert.equal(rootProps['--accent-rgb'], '205, 130, 80');
    assert.equal(rootProps['--accent-primary'], 'rgb(205, 130, 80)');
    assert.equal(rootProps['--progress-dot-color'], 'rgb(205, 130, 80)');
    assert.ok(rootProps['--accent-text']);

    // Case B2: Next track on the same album with a new song-specific artwork URL keeps the album palette without resetting to null
    const palettesBeforeNextTrack = appliedPalettes.length;
    ctrl.state.currentTrackKey = 'song 2::band::album';
    ctrl.state.lastStatus = { title: 'Song 2', artist: 'Band', album: 'Album', image: 'https://resources.tidal.com/art-song2.jpg' };
    await ctrl._syncAdaptiveAccentColor();
    assert.equal(caaFallbackCalls, 1, 'Same album should reuse cached album palette without re-querying Cover Art Archive');
    assert.equal(sampledUrls.length, 2, 'Same album should not re-sample per-song BluOS/Tidal URL');
    assert.deepEqual(appliedPalettes.slice(palettesBeforeNextTrack), [{
      startColor: 'rgb(190, 110, 60)',
      endColor: 'rgb(60, 150, 140)',
      dotColor: 'rgb(205, 130, 80)'
    }]);
    assert.equal(rootProps['--accent-rgb'], '205, 130, 80');

    // Case C: Toggle ON + BluOS/Tidal CORS block + Cover Art Archive miss -> removes :root overrides to restore default cyan
    ctrl.state.currentTrackKey = 'rare::artist::obscure';
    ctrl.state.lastStatus = { title: 'Rare', artist: 'Artist', album: 'Unknown Obscure Album', image: 'https://resources.tidal.com/rare.jpg' };
    ctrl.state.currentMetadata = null;
    await ctrl._syncAdaptiveAccentColor();
    assert.equal(caaFallbackCalls, 2);
    assert.equal(appliedPalettes[appliedPalettes.length - 1], null);
    assert.equal(Object.keys(rootProps).length, 0);

    // Verify concise ui.adaptiveColor decision logs (none when Off; key decisions logged cleanly)
    assert.deepEqual(loggedColorDecisions.map((d) => d.decision), [
      'primary_failed',
      'caa_sampled',
      'memory_cache_hit',
      'primary_failed',
      'fallback_default_palette'
    ]);
  } finally {
    globalThis.BluOSTV.DebugLogger = prevLogger;
    globalThis.BluOSTV.UI = prevUI;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('Adaptive Accent Mode: vibrant vs legacy extraction, tint-aware monochrome, and mode-switch cache reset', async () => {
  const UI = require('../js/ui.js');
  const { AppController } = require('../js/app.js');

  // 1. Large muted tan background + small vivid crimson accent: vibrant selects crimson, legacy selects tan
  const tanAndCrimson = [];
  for (let i = 0; i < 16; i += 1) {
    tanAndCrimson.push(168, 138, 98, 255); // muted warm tan (~34 deg)
  }
  for (let i = 0; i < 4; i += 1) {
    tanAndCrimson.push(210, 18, 42, 255); // vivid crimson (~352 deg)
  }
  const tanCrimsonArr = new Uint8ClampedArray(tanAndCrimson);
  const vibRes = UI.extractAdaptivePaletteDetailed(tanCrimsonArr, { mode: 'vibrant' });
  const legRes = UI.extractAdaptivePaletteDetailed(tanCrimsonArr, { mode: 'legacy' });
  assert.equal(vibRes.paletteMode, 'vibrant');
  assert.equal(legRes.paletteMode, 'legacy');
  const parseRgb = (s) => s.match(/\d+/g).map(Number);
  const vibStart = parseRgb(vibRes.palette.startColor);
  const legStart = parseRgb(legRes.palette.startColor);
  assert.ok(vibStart[0] > 160 && vibStart[1] < 80, `Vibrant should pick crimson focal color, got ${vibRes.palette.startColor}`);
  assert.ok(legStart[1] > 100 && legStart[2] > 70, `Legacy should reflect muted tan background, got ${legRes.palette.startColor}`);

  // 2. Deep cobalt keeps rich dark bar color while accentTextColor meets OLED contrast floor
  const cobaltPixels = new Uint8ClampedArray([
    16, 53, 150, 255,
    18, 58, 158, 255,
    14, 48, 142, 255
  ]);
  const vibCobalt = UI.extractAdaptivePaletteDetailed(cobaltPixels, { mode: 'vibrant' });
  const cobaltStart = parseRgb(vibCobalt.palette.startColor);
  const cobaltText = parseRgb(vibCobalt.palette.accentTextColor);
  const relLum = (ch) => {
    const lin = (v) => {
      const n = v / 255;
      return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(ch[0]) + 0.7152 * lin(ch[1]) + 0.0722 * lin(ch[2]);
  };
  assert.ok(cobaltStart[2] > cobaltStart[0] * 2, `Expected blue-dominant startColor, got ${vibCobalt.palette.startColor}`);
  assert.ok(relLum(cobaltText) >= 0.33, `Expected legible OLED accentTextColor luminance >= 0.33, got ${relLum(cobaltText)}`);

  // 3. Warm sepia monochrome selects warm-monochrome in vibrant vs 215-deg cool monochrome in legacy
  const sepiaPixels = new Uint8ClampedArray([
    145, 138, 129, 255,
    128, 122, 114, 255,
    110, 105, 98, 255,
    94, 90, 84, 255
  ]);
  const vibSepia = UI.extractAdaptivePaletteDetailed(sepiaPixels, { mode: 'vibrant' });
  const legSepia = UI.extractAdaptivePaletteDetailed(sepiaPixels, { mode: 'legacy' });
  assert.equal(vibSepia.mode, 'warm-monochrome');
  assert.equal(legSepia.mode, 'monochrome');
  const vibSepiaStart = parseRgb(vibSepia.palette.startColor);
  const legSepiaStart = parseRgb(legSepia.palette.startColor);
  assert.ok(vibSepiaStart[0] > vibSepiaStart[2], 'Warm monochrome should stay warm-tinted');
  assert.ok(legSepiaStart[2] > legSepiaStart[0], 'Legacy monochrome should use 215 deg cool slate');

  // 4. AppController passes adaptiveAccentMode to sampler and busts cache when toggling vibrant <-> legacy
  const seenModes = [];
  const applied = [];
  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;
  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.UI = {
    setAdaptiveAccentPalette: (p) => applied.push(p),
    sampleImageAdaptivePaletteDetailed: async (_url, opts) => {
      const m = opts && opts.mode === 'legacy' ? 'legacy' : 'vibrant';
      seenModes.push(m);
      return {
        palette: {
          startColor: m === 'legacy' ? 'rgb(150, 135, 100)' : 'rgb(210, 30, 55)',
          endColor: 'rgb(100, 120, 160)',
          dotColor: 'rgb(200, 60, 80)'
        },
        mode: 'chromatic',
        paletteMode: m,
        reason: 'ok',
        chromaticCount: 100,
        neutralCount: 10
      };
    }
  };
  try {
    const ctrl = new AppController();
    ctrl.state.settings = Config.loadSettings(createMemoryStorage());
    ctrl.state.settings.ui.adaptiveAccentColor = true;
    ctrl.state.settings.ui.adaptiveAccentMode = 'vibrant';
    ctrl.state.currentTrackKey = 'track::artist::album';
    ctrl.state.lastStatus = { title: 'Track', artist: 'Artist', album: 'Album', image: 'https://coverartarchive.org/test.jpg' };

    await ctrl._syncAdaptiveAccentColor();
    assert.deepEqual(seenModes, ['vibrant']);
    assert.equal(applied[applied.length - 1].startColor, 'rgb(210, 30, 55)');

    // Switch mode to legacy and re-sync same track: cache must bust and sampler receives { mode: 'legacy' } without flashing null
    const appliedBeforeModeSwitch = applied.length;
    ctrl.state.settings.ui.adaptiveAccentMode = 'legacy';
    await ctrl._syncAdaptiveAccentColor();
    assert.deepEqual(seenModes, ['vibrant', 'legacy']);
    assert.equal(applied[applied.length - 1].startColor, 'rgb(150, 135, 100)');
    assert.equal(applied.slice(appliedBeforeModeSwitch).includes(null), false);

    // Switching to a different album clears the previous album's palette immediately while sampling runs
    const appliedBeforeNewAlbum = applied.length;
    ctrl.state.currentTrackKey = 'other::other artist::other album';
    ctrl.state.lastStatus = { title: 'Other', artist: 'Other Artist', album: 'Other Album', image: 'https://coverartarchive.org/other.jpg' };
    await ctrl._syncAdaptiveAccentColor();
    assert.equal(applied[appliedBeforeNewAlbum], null);
    assert.equal(applied[applied.length - 1].startColor, 'rgb(150, 135, 100)');
  } finally {
    globalThis.BluOSTV.UI = prevUI;
  }
});

test('Adaptive Accent Color: disabled on live radio streams (station logo ignored, CAA skipped, Radio Paradise preserved)', async () => {
  const UI = require('../js/ui.js');
  const { AppController } = require('../js/app.js');

  const rootProps = {};
  const prevDoc = global.document;
  global.document = {
    documentElement: {
      style: {
        setProperty(k, v) { rootProps[k] = v; },
        removeProperty(k) { delete rootProps[k]; }
      }
    },
    querySelector() { return null; }
  };

  const sampledUrls = [];
  const appliedPalettes = [];
  let caaFallbackCalls = 0;
  let resolveDeferredSample = null;
  let deferNextUrl = '';

  const albumPalette = {
    startColor: 'rgb(200, 90, 40)',
    endColor: 'rgb(50, 160, 150)',
    dotColor: 'rgb(220, 110, 60)'
  };
  const rpPalette = {
    startColor: 'rgb(120, 80, 210)',
    endColor: 'rgb(70, 170, 220)',
    dotColor: 'rgb(140, 100, 230)'
  };

  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;
  const prevLogger = globalThis.BluOSTV && globalThis.BluOSTV.DebugLogger;
  const loggedColorDecisions = [];
  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.UI = {
    setAdaptiveAccentPalette: (pal) => {
      appliedPalettes.push(pal);
      UI.setAdaptiveAccentPalette(pal);
    },
    sampleImageAdaptivePaletteDetailed: (url) => {
      sampledUrls.push(url);
      if (deferNextUrl && url === deferNextUrl) {
        deferNextUrl = '';
        return new Promise((resolve) => {
          resolveDeferredSample = () => resolve({
            palette: { startColor: 'rgb(240, 40, 80)', endColor: 'rgb(255, 120, 60)', dotColor: 'rgb(245, 70, 90)' },
            mode: 'chromatic',
            paletteMode: 'vibrant',
            reason: 'ok',
            chromaticCount: 20,
            neutralCount: 4
          });
        });
      }
      if (url.includes('radioparadise.com')) {
        return Promise.resolve({ palette: rpPalette, mode: 'chromatic', paletteMode: 'vibrant', reason: 'ok', chromaticCount: 20, neutralCount: 4 });
      }
      return Promise.resolve({ palette: albumPalette, mode: 'chromatic', paletteMode: 'vibrant', reason: 'ok', chromaticCount: 20, neutralCount: 4 });
    }
  };
  globalThis.BluOSTV.DebugLogger = {
    logDecision(scope, decision, detail) {
      if (scope === 'ui.adaptiveColor') {
        loggedColorDecisions.push({ decision, detail });
      }
    }
  };

  try {
    const ctrl = new AppController();
    ctrl.state.settings = Config.loadSettings(createMemoryStorage());
    ctrl.state.settings.ui.adaptiveAccentColor = true;
    ctrl.metadataEngine = {
      fetchCoverArtArchiveFallback: async () => {
        caaFallbackCalls += 1;
        return {
          url: 'https://coverartarchive.org/release-group/should-not-fetch/front-500',
          source: 'coverartarchive',
          sourceLabel: 'MusicBrainz / Cover Art Archive'
        };
      }
    };

    // 1. Normal album track applies adaptive palette to :root
    const normalTrack = {
      title: 'Album Song',
      artist: 'Real Band',
      album: 'Real Album',
      image: 'https://coverartarchive.org/real-album.jpg',
      isLiveRadio: false
    };
    ctrl.state.currentTrackKey = 'album song::real band::real album';
    ctrl.state.lastStatus = normalTrack;
    ctrl.state.currentMetadata = { track: normalTrack, coverArt: { url: normalTrack.image, source: 'bluos' } };
    await ctrl._syncAdaptiveAccentColor();
    assert.deepEqual(appliedPalettes[appliedPalettes.length - 1], albumPalette);
    assert.equal(rootProps['--accent-rgb'], '220, 110, 60');

    // 2. Station-only live radio clears :root tokens, skips sampling/CAA, and logs skipped_live_radio
    const sampledBeforeStationOnly = sampledUrls.length;
    const logsBeforeStationOnly = loggedColorDecisions.length;
    ctrl.state.currentTrackKey = 'npo radio 2::::';
    ctrl.state.lastStatus = {
      state: 'stream',
      title: 'NPO Radio 2',
      artist: '',
      album: '',
      station: 'NPO Radio 2',
      service: 'Radio',
      image: 'http://static.airable.io/48/38/271042.png',
      isLiveRadio: true,
      radioHasTrack: false,
      totlen: 0
    };
    ctrl.state.currentMetadata = { track: ctrl.state.lastStatus, coverArt: { url: ctrl.state.lastStatus.image, source: 'bluos' } };
    await ctrl._syncAdaptiveAccentColor();
    assert.equal(sampledUrls.length, sampledBeforeStationOnly);
    assert.equal(caaFallbackCalls, 0);
    assert.equal(appliedPalettes[appliedPalettes.length - 1], null);
    assert.equal(Object.keys(rootProps).length, 0);
    assert.equal(loggedColorDecisions[logsBeforeStationOnly].decision, 'skipped_live_radio');
    assert.equal(loggedColorDecisions[logsBeforeStationOnly].detail.station, 'NPO Radio 2');
    assert.equal(loggedColorDecisions[logsBeforeStationOnly].detail.radioHasTrack, false);

    // 3. Track-bearing live radio skips sampling/CAA and ignores credits releaseGroupId retry
    const sampledBeforeTrackRadio = sampledUrls.length;
    const logsBeforeTrackRadio = loggedColorDecisions.length;
    ctrl.state.currentTrackKey = 'call it what you want::fat dog::';
    ctrl.state.lastStatus = {
      state: 'stream',
      title: 'Call It What You Want',
      artist: 'Fat Dog',
      album: '',
      station: 'WXPN',
      service: 'Radio',
      image: 'http://static.airable.io/16/42/770041.png',
      isLiveRadio: true,
      radioHasTrack: true,
      totlen: 0
    };
    ctrl.state.currentMetadata = { track: ctrl.state.lastStatus, coverArt: { url: ctrl.state.lastStatus.image, source: 'bluos' } };
    await ctrl._syncAdaptiveAccentColor();
    assert.equal(sampledUrls.length, sampledBeforeTrackRadio);
    assert.equal(caaFallbackCalls, 0);
    assert.equal(appliedPalettes[appliedPalettes.length - 1], null);
    assert.equal(Object.keys(rootProps).length, 0);
    assert.equal(loggedColorDecisions[logsBeforeTrackRadio].decision, 'skipped_live_radio');
    assert.equal(loggedColorDecisions[logsBeforeTrackRadio].detail.radioHasTrack, true);

    const retried = ctrl._retryAdaptiveColorFromCredits({ releaseGroupId: 'rg-123' });
    assert.equal(retried, false);
    assert.equal(sampledUrls.length, sampledBeforeTrackRadio);
    assert.equal(caaFallbackCalls, 0);

    // 4. Returning to the previous normal album track immediately re-applies its cached palette
    ctrl.state.currentTrackKey = 'album song::real band::real album';
    ctrl.state.lastStatus = normalTrack;
    ctrl.state.currentMetadata = { track: normalTrack, coverArt: { url: normalTrack.image, source: 'bluos' } };
    await ctrl._syncAdaptiveAccentColor();
    assert.deepEqual(appliedPalettes[appliedPalettes.length - 1], albumPalette);
    assert.equal(rootProps['--accent-rgb'], '220, 110, 60');

    // 5. In-flight async sample started on a normal track does NOT overwrite default accent after switching to live radio
    deferNextUrl = 'https://coverartarchive.org/slow-album.jpg';
    const slowTrack = {
      title: 'Slow Song',
      artist: 'Slow Band',
      album: 'Slow Album',
      image: deferNextUrl,
      isLiveRadio: false
    };
    ctrl.state.currentTrackKey = 'slow song::slow band::slow album';
    ctrl.state.lastStatus = slowTrack;
    ctrl.state.currentMetadata = { track: slowTrack, coverArt: { url: slowTrack.image, source: 'bluos' } };
    const slowPromise = ctrl._syncAdaptiveAccentColor();
    assert.equal(typeof resolveDeferredSample, 'function');

    ctrl.state.currentTrackKey = 'live station::::';
    ctrl.state.lastStatus = {
      state: 'stream',
      title: 'Live Station',
      artist: '',
      album: '',
      station: 'Live Station',
      service: 'Radio',
      image: 'http://static.airable.io/logo.png',
      isLiveRadio: true,
      radioHasTrack: false,
      totlen: 0
    };
    ctrl.state.currentMetadata = { track: ctrl.state.lastStatus, coverArt: { url: ctrl.state.lastStatus.image, source: 'bluos' } };
    await ctrl._syncAdaptiveAccentColor();
    assert.equal(Object.keys(rootProps).length, 0);

    resolveDeferredSample();
    await slowPromise;
    assert.equal(appliedPalettes[appliedPalettes.length - 1], null);
    assert.equal(Object.keys(rootProps).length, 0);

    // 6. Radio Paradise (isLiveRadio: false, real cover art) keeps adaptive accent color
    const rpTrack = {
      state: 'stream',
      title: 'On The Road To Find Out',
      artist: 'Cat Stevens',
      album: 'Tea for the Tillerman',
      station: 'Mellow Mix',
      service: 'Radio Paradise',
      image: 'https://img.radioparadise.com/covers/l/10673.jpg',
      isLiveRadio: false,
      totlen: 299
    };
    ctrl.state.currentTrackKey = 'on the road to find out::cat stevens::tea for the tillerman';
    ctrl.state.lastStatus = rpTrack;
    ctrl.state.currentMetadata = { track: rpTrack, coverArt: { url: rpTrack.image, source: 'bluos' } };
    await ctrl._syncAdaptiveAccentColor();
    assert.deepEqual(appliedPalettes[appliedPalettes.length - 1], rpPalette);
    assert.equal(rootProps['--accent-rgb'], '140, 100, 230');
  } finally {
    globalThis.BluOSTV.DebugLogger = prevLogger;
    globalThis.BluOSTV.UI = prevUI;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});


test('Edition suffix normalization: strips mix/remaster tags for Wikipedia lookups with prioritized base titles', async () => {
  // 1. Edition keyword stripping vs preserving legitimate title subtitles
  assert.equal(stripEditionSuffix('A Hard Lesson (Bright-Side Mix)'), 'A Hard Lesson');
  assert.equal(stripEditionSuffix('Wish You Were Here (2011 Remaster) [Deluxe Edition]'), 'Wish You Were Here');
  assert.equal(stripEditionSuffix('Blackbird - Remastered 2009'), 'Blackbird');
  assert.equal(stripEditionSuffix('Good Riddance (Time of Your Life)'), 'Good Riddance (Time of Your Life)');
  assert.equal(stripEditionSuffix("(Don't Fear) The Reaper"), "(Don't Fear) The Reaper");
  assert.equal(stripEditionSuffix('Song - Pt. 2'), 'Song - Pt. 2');

  // 2. End-to-end anecdotes lookup prioritizes stripped "A_Hard_Lesson" before raw "(Bright-Side Mix)"
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'gem-key', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const wikiUrls = [];
  let geminiPrompt = '';
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/')) {
        wikiUrls.push(decodeURIComponent(u.split('/page/summary/')[1]));
        if (u.endsWith('/A_Hard_Lesson')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              title: 'A Hard Lesson',
              type: 'standard',
              extract: '"A Hard Lesson" is a song by English musician Peter Gabriel released on 31 May 2026 from O\\I, featuring a Bright-Side mix.'
            })
          };
        }
        return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        geminiPrompt = JSON.parse(init.body).contents[0].parts[0].text;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify([{
                    title: 'Decades in the Making',
                    category: 'History',
                    body: 'Peter Gabriel began writing A Hard Lesson between the late 1980s and early 1990s before issuing its Bright-Side mix in May 2026.',
                    confidence: 'high',
                    sourceHint: 'Wikipedia'
                  }])
                }]
              }
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const anecdotes = await engine.fetchAnecdotes({
    title: 'A Hard Lesson (Bright-Side Mix)',
    artist: 'Peter Gabriel',
    album: 'A Hard Lesson (Bright-Side Mix)'
  });

  assert.equal(anecdotes.items.length, 1);
  assert.ok(geminiPrompt.includes('released on 31 May 2026 from O\\I'));
  // Track lookup hit A_Hard_Lesson immediately without wasting 404s on A_Hard_Lesson_(Bright-Side_Mix)_(...)
  assert.equal(wikiUrls.some((s) => s === 'A_Hard_Lesson'), true);
  assert.equal(wikiUrls.some((s) => s.includes('(Bright-Side_Mix)_(Peter_Gabriel_song)')), false);
});

test('Wikipedia Credits track-number filtering: parenthesis-safe splitting, {{Track listing}} match, Option A labels & diagnostics', async () => {
  const sampleAlbumWikitext = [
    '{{Infobox album | name = Test Album | artist = The Testers }}',
    '== Track listing ==',
    '{{Track listing',
    '| title1 = Opening Song',
    '| title2 = Middle Song',
    '| title3 = Bridge Song',
    '| title4 = "Target Song" {{feat|Guest}}',
    '| title5 = Closing Song',
    '}}',
    '== Personnel ==',
    '* Alice Singer – vocals (1, 4), acoustic guitar (all tracks), 12-string guitar (1996)',
    '* Bob Bassist – bass (2, 5)',
    '* Charlie Keys – piano (tracks 3–5), organ (uncredited)',
    '* Dana Drums – drums'
  ].join('\n');

  // 1. Exact/base match via {{Track listing}} on Track 4 ("Target Song (2011 Remaster)")
  const matched = parseWikipediaCredits(sampleAlbumWikitext, { trackTitle: 'Target Song (2011 Remaster)' });
  assert.equal(matched.trackMatch.trackMatchStatus, 'matched');
  assert.equal(matched.trackMatch.matchedTrackNumber, 4);
  assert.equal(matched.trackMatch.listingCount, 5);
  assert.equal(matched.trackMatch.filteredOutRolesCount, 1); // Bob Bassist's bass (2, 5)
  const resMatched = matched.collector.toResult();
  const alice = resMatched.performers.find((p) => p.name === 'Alice Singer');
  assert.deepEqual(alice.roles, ['vocals', 'acoustic guitar', '12-string guitar (1996)']);
  assert.equal(resMatched.performers.some((p) => p.name === 'Bob Bassist'), false);
  const charlie = resMatched.performers.find((p) => p.name === 'Charlie Keys');
  assert.deepEqual(charlie.roles, ['piano', 'organ (uncredited)']);
  const dana = resMatched.performers.find((p) => p.name === 'Dana Drums');
  assert.deepEqual(dana.roles, ['drums']);

  // 2. Option A when track is not in listing -> keeps all roles with clear (track N)/(tracks ...) labels + logs diagnostic facts
  const unmatched = parseWikipediaCredits(sampleAlbumWikitext, { trackTitle: 'Unreleased Bonus Track' });
  assert.equal(unmatched.trackMatch.trackMatchStatus, 'track_not_found_in_listing');
  assert.equal(unmatched.trackMatch.matchedTrackNumber, null);
  assert.equal(unmatched.trackMatch.listingCount, 5);
  assert.ok(unmatched.trackMatch.listingSample.length >= 4);
  const resUnmatched = unmatched.collector.toResult();
  assert.deepEqual(resUnmatched.performers.find((p) => p.name === 'Alice Singer').roles, [
    'vocals (tracks 1, 4)',
    'acoustic guitar (all tracks)',
    '12-string guitar (1996)'
  ]);
  assert.deepEqual(resUnmatched.performers.find((p) => p.name === 'Bob Bassist').roles, ['bass (tracks 2, 5)']);
  assert.deepEqual(resUnmatched.performers.find((p) => p.name === 'Charlie Keys').roles, ['piano (tracks 3–5)', 'organ (uncredited)']);

  // 3. Single-track numbered # list fallback + ambiguous multiple match detection + zero-result safety fallback
  const numberedWikitext = [
    '== Track listing ==',
    '# First Song (3:12)',
    '# Second Song (4:01)',
    '# Repeated Name (2:00)',
    '# Repeated Name (Reprise)',
    '== Personnel ==',
    '* Solo Guest – saxophone (2)'
  ].join('\n');
  const numMatched = parseWikipediaCredits(numberedWikitext, { trackTitle: 'Second Song' });
  assert.equal(numMatched.trackMatch.trackMatchStatus, 'matched');
  assert.equal(numMatched.trackMatch.matchedTrackNumber, 2);
  assert.deepEqual(numMatched.collector.toResult().performers[0].roles, ['saxophone']);

  const zeroSafety = parseWikipediaCredits(numberedWikitext, { trackTitle: 'First Song' });
  assert.equal(zeroSafety.trackMatch.trackMatchStatus, 'zero_results_safety_fallback');
  assert.equal(zeroSafety.trackMatch.matchedTrackNumber, 1);
  assert.deepEqual(zeroSafety.collector.toResult().performers[0].roles, ['saxophone (track 2)']);

  const ambiguous = parseWikipediaCredits(numberedWikitext.replace('# Repeated Name (Reprise)', '# Repeated Name'), { trackTitle: 'Repeated Name' });
  assert.equal(ambiguous.trackMatch.trackMatchStatus, 'ambiguous_multiple_matches');
  assert.deepEqual(ambiguous.trackMatch.matchingTrackNumbers, [3, 4]);
  assert.deepEqual(ambiguous.collector.toResult().performers[0].roles, ['saxophone (track 2)']);

  // 4. End-to-end fetchCredits logs trackMatch diagnostic facts in DebugLogger on album fallback
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '', listenbrainzToken: '', theAudioDbApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('unmatched::artist::album', { title: 'Bonus Demo', artist: 'The Testers', album: 'Test Album' });

  const engine = new MetadataEngine({
    cache,
    logger,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/w/api.php')) {
        if (decodeURIComponent(u).includes('Test Album')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              query: {
                pages: {
                  101: { pageid: 101, title: 'Test Album', revisions: [{ '*': sampleAlbumWikitext }] }
                }
              }
            })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ query: { pages: { '-1': { missing: '' } } } })
        };
      }
      if (u.includes('musicbrainz.org')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ recordings: [], 'release-groups': [] })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const albumFallbackCredits = await engine.fetchCredits({
    title: 'Bonus Demo',
    artist: 'The Testers',
    album: 'Test Album'
  });
  assert.equal(albumFallbackCredits.source, 'wikipedia');
  assert.deepEqual(albumFallbackCredits.performers.find((p) => p.name === 'Bob Bassist').roles, ['bass (tracks 2, 5)']);
  const loggedDec = logger.getCurrentSession().decisions.find((d) => d.decision === 'wikipedia_album_parsed');
  assert.ok(loggedDec && loggedDec.detail.trackMatch);
  assert.equal(loggedDec.detail.trackMatch.trackMatchStatus, 'track_not_found_in_listing');
  assert.equal(loggedDec.detail.trackMatch.listingCount, 5);
  assert.ok(loggedDec.detail.trackMatch.reason.includes('did not match'));
});

test('Wikipedia validation (Layer 1): rejects wrong-band song articles and artist discography redirects without calling Gemini', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'gem-key', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' },
    ui: { storiesDebug: true }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('51st state::bryan adams::how\'s it goin\'', {
    title: '51st State',
    artist: 'Bryan Adams',
    album: "How's It Goin'"
  });

  const geminiPrompts = [];
  const engine = new MetadataEngine({
    cache,
    logger,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/51st_State_(song)')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: '51st State (song)',
            type: 'standard',
            description: '1986 single by New Model Army',
            extract: '"51st State" is a single by New Model Army, which appeared on their 1986 album The Ghost of Cain.'
          })
        };
      }
      if (decodeURIComponent(u).endsWith("/page/summary/How's_It_Goin'")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Bryan Adams discography',
            type: 'standard',
            extract: 'Canadian singer Bryan Adams has released 16 studio releases and Reckless (1984).'
          })
        };
      }
      if (u.endsWith('/page/summary/Bryan_Adams')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Bryan Adams',
            type: 'standard',
            extract: 'Bryan Guy Adams is a Canadian singer, songwriter, and musician.'
          })
        };
      }
      if (u.endsWith('/page/summary/Reckless_(Bryan_Adams_album)')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Reckless (Bryan Adams album)',
            type: 'standard',
            extract: 'Reckless is the fourth studio album by Canadian musician Bryan Adams, released in 1984.'
          })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const p = JSON.parse(init.body).contents[0].parts[0].text;
        geminiPrompts.push(p);
        if (p.includes('Summarize the album "Reckless"')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Reckless is Bryan Adams 1984 breakthrough studio album.' }] } }]
            })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '[]' }] } }] })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 1. Album lookup rejects Bryan Adams discography redirect -> returns null and never sends discography text to Gemini
  const albumRes = await engine.fetchAlbumDeepDive({
    title: '51st State',
    artist: 'Bryan Adams',
    album: "How's It Goin'"
  });
  assert.equal(albumRes, null);
  assert.equal(geminiPrompts.some((p) => p.includes('discography') || p.includes('16 studio releases')), false);
  const decs = logger.getCurrentSession().decisions;
  assert.ok(decs.some((d) => d.scope === 'metadata.album' && d.decision === 'rejected_wikipedia_mismatch' && d.detail.wikiTitle === 'Bryan Adams discography'));

  // 2. Anecdotes rejects New Model Army's "51st State (song)", returns null (no tab), and logs rejections
  const anecdotesRes = await engine.fetchAnecdotes({
    title: '51st State',
    artist: 'Bryan Adams',
    album: "How's It Goin'"
  });
  assert.equal(anecdotesRes, null);
  const anecdoteDecs = logger.getCurrentSession().decisions.filter((d) => d.scope === 'metadata.anecdotes');
  const lastAnecdoteDec = anecdoteDecs[anecdoteDecs.length - 1];
  assert.ok(lastAnecdoteDec && lastAnecdoteDec.detail);
  assert.equal(lastAnecdoteDec.detail.wikipedia.track.rawTitle, '51st State (song)');
  assert.equal(lastAnecdoteDec.detail.wikipedia.track.accepted, false);
  assert.equal(lastAnecdoteDec.detail.wikipedia.album.rawTitle, 'Bryan Adams discography');
  assert.equal(lastAnecdoteDec.detail.wikipedia.album.accepted, false);
  assert.equal(geminiPrompts.some((p) => p.includes('New Model Army')), false);

  // 3. Valid album still passes cleanly and gets summarized
  const validAlbum = await engine.fetchAlbumDeepDive({
    title: 'Run to You',
    artist: 'Bryan Adams',
    album: 'Reckless'
  });
  assert.ok(validAlbum && validAlbum.source === 'gemini');
  assert.ok(validAlbum.review.includes('1984 breakthrough'));
});

test('Versioned metadata caches & startup obsolete-key pruning: all sections versioned and stale entries pruned', async () => {
  // 1. Every current section key has an explicit :vN and is not considered obsolete
  const currentKeys = [
    buildVersionedCacheKey('cover', '', 'Artist', 'Album', ''),
    buildVersionedCacheKey('lyrics', '', 'Artist', 'Album', 'Title'),
    buildVersionedCacheKey('artist', '', 'Artist', '', ''),
    buildVersionedCacheKey('album', 'ai:gemini-3.5-flash-lite', 'Artist', 'Album', ''),
    buildVersionedCacheKey('anecdotesAi', 'gemini-3.5-flash-lite', 'Artist', 'Album', 'Title'),
    buildVersionedCacheKey('anecdotesWiki', '', 'Artist', 'Album', 'Title'),
    buildVersionedCacheKey('credits', 'ai:gemini-3.5-flash-lite', 'Artist', 'Album', 'Title'),
    buildVersionedCacheKey('related', 'lbtok|nogem|blurbs1', 'Artist', '', 'Title'),
    buildVersionedCacheKey('relatedListenBrainzRaw', '', 'Artist', '', 'Title')
  ];
  for (const k of currentKeys) {
    assert.match(k, /:v\d+/, `Expected explicit :vN version tag in key "${k}"`);
    assert.equal(isObsoleteCacheKey(k), false, `Current key "${k}" must not be marked obsolete`);
  }

  // Bumped versions reflect recent logic updates cleanly
  assert.ok(CACHE_VERSIONS.lyrics >= 2);
  assert.ok(CACHE_VERSIONS.artist >= 2);
  assert.ok(CACHE_VERSIONS.album >= 2);
  assert.ok(CACHE_VERSIONS.anecdotesAi >= 7);
  assert.ok(CACHE_VERSIONS.anecdotesWiki >= 4);
  assert.ok(CACHE_VERSIONS.credits >= 5);

  // 2. Unversioned legacy keys & older :v(N-1) keys are marked obsolete
  const staleKeys = [
    buildTrackCacheKey('cover', 'Artist', 'Album', ''),
    buildTrackCacheKey('lyrics', 'Artist', 'Album', 'Title'),
    buildTrackCacheKey('lyrics:v1', 'Artist', 'Album', 'Title'),
    buildTrackCacheKey('artist', 'Artist', '', ''),
    buildTrackCacheKey('album', 'Artist', 'Album', 'ai:gemini-3.5-flash-lite'),
    buildTrackCacheKey('anecdotes', 'Artist', 'Album', 'Title'),
    buildTrackCacheKey('anecdotes:ai:v6:gemini-3.5-flash-lite', 'Artist', 'Album', 'Title'),
    buildTrackCacheKey('anecdotes:wiki:v3', 'Artist', 'Album', 'Title'),
    buildTrackCacheKey('credits:v2:ai:gemini-3.5-flash-lite', 'Artist', 'Album', 'Title'),
    buildTrackCacheKey('related:v4:lfm|nogem|blurbs1', 'Artist', '', 'Title'),
    buildTrackCacheKey('related:lastfm:raw:v2', 'Artist', '', 'Title')
  ];
  for (const sk of staleKeys) {
    assert.equal(isObsoleteCacheKey(sk), true, `Stale key "${sk}" should be marked obsolete`);
  }
  assert.equal(isObsoleteCacheKey('custom_other_key::a::b::c'), false);

  // 3. Startup pruneExpired({ shouldPruneKey }) deletes obsolete entries while keeping current non-expired ones
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  for (const k of currentKeys) {
    await cache.set(k, { ok: true, k }, 30);
  }
  for (const sk of staleKeys) {
    await cache.set(sk, { stale: true, sk }, 90);
  }
  await cache.set('custom_other_key::a::b::c', { keep: true }, 30);

  const removed = await cache.pruneExpired({ shouldPruneKey: isObsoleteCacheKey });
  assert.equal(removed, staleKeys.length);

  for (const sk of staleKeys) {
    assert.equal(await cache.get(sk), null);
  }
  for (const k of currentKeys) {
    assert.deepEqual(await cache.get(k), { ok: true, k });
  }
  assert.deepEqual(await cache.get('custom_other_key::a::b::c'), { keep: true });

  // 4. AppController defers startup pruning cleanly
  const { AppController } = require('../js/app.js');
  const prevMeta = globalThis.BluOSTV && globalThis.BluOSTV.Metadata;
  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.Metadata = { isObsoleteCacheKey };
  try {
    const ctrl = new AppController();
    let pruneOpts = null;
    ctrl.cache = {
      pruneExpired: async (opts) => {
        pruneOpts = opts;
        return 0;
      }
    };
    ctrl._scheduleStartupCachePrune(25);
    assert.equal(pruneOpts, null, 'Startup prune should be deferred rather than synchronous');
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(pruneOpts && typeof pruneOpts.shouldPruneKey === 'function');
    assert.equal(pruneOpts.shouldPruneKey, isObsoleteCacheKey);
  } finally {
    globalThis.BluOSTV.Metadata = prevMeta;
  }

  // 5. Key-only IndexedDB cursor pruning: expiresAt index + store.openKeyCursor without calling openCursor()
  const nowMs = 5_000_000;
  const freshKey = buildVersionedCacheKey('lyrics', '', 'Radiohead', 'Kid A', 'Fresh');
  const expiredKey = buildVersionedCacheKey('lyrics', '', 'Radiohead', 'Kid A', 'Expired');
  const obsoleteKey = 'album::radiohead::kid a::standard';
  const bothKey = 'credits:v2:standard::radiohead::kid a::both';

  const idbRows = new Map([
    [freshKey, { key: freshKey, expiresAt: nowMs + 100000, get value() { throw new Error('Must not read valid value'); } }],
    [expiredKey, { key: expiredKey, expiresAt: nowMs - 10, value: { old: true } }],
    [obsoleteKey, { key: obsoleteKey, expiresAt: nowMs + 100000, value: { stale: true } }],
    [bothKey, { key: bothKey, expiresAt: nowMs - 5, value: { both: true } }]
  ]);
  let openCursorCalls = 0;
  let expiresIndexRange = null;
  let storeKeyCursorCalls = 0;

  const prevRange = globalThis.IDBKeyRange;
  globalThis.IDBKeyRange = {
    upperBound: (upper) => ({ upper })
  };

  try {
    const fakeStore = {
      indexNames: { contains: (n) => n === 'expiresAt' },
      delete: (k) => { idbRows.delete(k); },
      openCursor: () => {
        openCursorCalls += 1;
        throw new Error('openCursor must not be used when openKeyCursor is available');
      },
      index: (name) => {
        assert.equal(name, 'expiresAt');
        return {
          openKeyCursor: (range) => {
            expiresIndexRange = range;
            const req = { onsuccess: null, result: null };
            const expiredEntries = Array.from(idbRows.values()).filter((r) => r.expiresAt <= range.upper);
            let idx = 0;
            const step = () => {
              if (idx < expiredEntries.length) {
                const row = expiredEntries[idx++];
                req.result = { key: row.expiresAt, primaryKey: row.key, continue: () => queueMicrotask(step) };
              } else {
                req.result = null;
              }
              if (req.onsuccess) req.onsuccess({ target: req });
            };
            queueMicrotask(step);
            return req;
          }
        };
      },
      openKeyCursor: () => {
        storeKeyCursorCalls += 1;
        const req = { onsuccess: null, result: null };
        const keys = Array.from(idbRows.keys());
        let idx = 0;
        const step = () => {
          if (idx < keys.length) {
            const k = keys[idx++];
            req.result = { key: k, continue: () => queueMicrotask(step) };
          } else {
            req.result = null;
          }
          if (req.onsuccess) req.onsuccess({ target: req });
        };
        queueMicrotask(step);
        return req;
      }
    };

    const fakeIndexedDB = {
      open: () => {
        const openReq = { onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null, result: null };
        const fakeDb = {
          transaction: () => {
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore: () => fakeStore
            };
            // Complete transaction after key cursors settle
            setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 20);
            return tx;
          }
        };
        openReq.result = fakeDb;
        queueMicrotask(() => { if (openReq.onsuccess) openReq.onsuccess({ target: openReq }); });
        return openReq;
      }
    };

    const idbCache = new TTLIndexedDBCache({
      indexedDB: fakeIndexedDB,
      nowFn: () => nowMs
    });
    const prunedCount = await idbCache.pruneExpired({ shouldPruneKey: isObsoleteCacheKey });
    assert.equal(openCursorCalls, 0);
    assert.deepEqual(expiresIndexRange, { upper: nowMs });
    assert.equal(storeKeyCursorCalls, 1);
    assert.equal(prunedCount, 3); // expiredKey + bothKey (expired) + obsoleteKey (not double counted)
    assert.equal(idbRows.has(freshKey), true);
    assert.equal(idbRows.has(expiredKey), false);
    assert.equal(idbRows.has(obsoleteKey), false);
    assert.equal(idbRows.has(bothKey), false);
  } finally {
    if (prevRange === undefined) delete globalThis.IDBKeyRange;
    else globalThis.IDBKeyRange = prevRange;
  }
});

test('AppController: stepView wrapping, manual Showcase unlock, and stale-track fetch cancellation', async () => {
  const { AppController } = require('../js/app.js');
  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;
  const prevConfig = globalThis.BluOSTV && globalThis.BluOSTV.Config;
  const prevMeta = globalThis.BluOSTV && globalThis.BluOSTV.Metadata;

  const uiCalls = { switchTo: [], cleared: 0, showcaseModes: [] };
  const persistedPatches = [];

  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.Config = Object.assign({}, Config, {
    saveSettings: (patch) => {
      persistedPatches.push(patch);
      return Config.saveSettings(patch, createMemoryStorage());
    }
  });
  globalThis.BluOSTV.Metadata = { buildAvailableViews };
  globalThis.BluOSTV.UI = {
    clearStageViews: () => { uiCalls.cleared += 1; },
    renderNowPlaying: () => {},
    renderAllViews: () => {},
    renderStageNavigation: () => {},
    switchStageView: (id) => { uiCalls.switchTo.push(id); },
    setCyclePausedState: () => {},
    setShowcaseMode: (flag) => { uiCalls.showcaseModes.push(Boolean(flag)); },
    syncNowPlayingLayout: () => {},
    setProgressPlayheadDot: () => {},
    setAdaptiveAccentPalette: () => {}
  };

  try {
    const ctrl = new AppController();
    ctrl.state.settings = Config.loadSettings(createMemoryStorage());
    ctrl.state.availableViews = [
      { id: 'lyrics', label: 'Lyrics' },
      { id: 'anecdotes', label: 'Stories' },
      { id: 'credits', label: 'Credits' }
    ];
    ctrl.state.currentViewId = 'lyrics';

    // Auto-cycle step wraps forward & backward without triggering manualOverrideUntil
    ctrl.stepView(1, { manual: false });
    assert.equal(ctrl.state.currentViewId, 'anecdotes');
    assert.equal(ctrl.state.manualOverrideUntil, 0);

    ctrl.stepView(-1, { manual: false });
    ctrl.stepView(-1, { manual: false });
    assert.equal(ctrl.state.currentViewId, 'credits');

    // Manual selectViewById from Showcase unlocks userLockedShowcase and sets manualOverrideUntil
    ctrl.state.userLockedShowcase = true;
    ctrl.selectViewById('anecdotes', { manual: true });
    assert.equal(ctrl.state.userLockedShowcase, false);
    assert.ok(persistedPatches.some((p) => p.ui && p.ui.viewMode === 'cycling'));
    assert.ok(ctrl.state.manualOverrideUntil > Date.now());
    assert.equal(ctrl.state.currentViewId, 'anecdotes');

    // Stale-track race protection: Track A's delayed completion must abort and NOT overwrite Track B
    let abortSignals = [];
    let resolveTrackA = null;
    ctrl.metadataEngine = {
      fetchAll: (st, opts) => {
        abortSignals.push({ title: st.title, signal: opts.signal });
        if (st.title === 'Track A') {
          return new Promise((resolve) => { resolveTrackA = resolve; });
        }
        return Promise.resolve({
          track: st,
          coverArt: { url: '', source: 'none', sourceLabel: '' },
          artist: { name: st.artist, bio: 'Track B Bio' },
          views: [{ id: 'artist', label: 'Artist', type: 'artist', data: { name: st.artist, bio: 'Track B Bio' } }],
          shouldFallbackToShowcase: false
        });
      }
    };

    ctrl._onTrackChanged('track a::artist::album', { title: 'Track A', artist: 'Artist', album: 'Album' });
    const fetchIdAfterA = ctrl.state.trackFetchId;
    ctrl._onTrackChanged('track b::artist::album', { title: 'Track B', artist: 'Artist', album: 'Album' });

    assert.equal(abortSignals[0].signal.aborted, true, 'Track A signal must abort when Track B starts');
    assert.ok(ctrl.state.trackFetchId > fetchIdAfterA);

    // Late resolution from Track A must be ignored safely
    resolveTrackA({
      track: { title: 'Track A', artist: 'Artist' },
      artist: { name: 'Stale Artist A', bio: 'Wrong track bio' },
      views: [],
      shouldFallbackToShowcase: true
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ctrl.state.currentTrackKey, 'track b::artist::album');
    assert.equal(ctrl.state.currentMetadata.artist.name, 'Artist');
  } finally {
    globalThis.BluOSTV.UI = prevUI;
    globalThis.BluOSTV.Config = prevConfig;
    globalThis.BluOSTV.Metadata = prevMeta;
  }
});

test('MetadataEngine LRCLIB search scoring & transient network error cache isolation', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let phase = 'offline';
  let lrclibCalls = 0;

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('lrclib.net')) {
        lrclibCalls += 1;
        if (phase === 'offline') {
          throw new Error('ECONNREFUSED');
        }
        if (u.includes('/api/get')) {
          return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
        }
        if (u.includes('/api/search')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify([
              // Unsynced cover
              { trackName: 'Exact Song', artistName: 'Cover Band', albumName: 'Covers', duration: 240, plainLyrics: 'Plain only' },
              // Synced live version with wrong duration
              { trackName: 'Exact Song (Live)', artistName: 'Real Band', albumName: 'Live Tour', duration: 390, syncedLyrics: '[00:05.00] Live intro' },
              // Exact studio synced match
              { trackName: 'Exact Song', artistName: 'Real Band', albumName: 'Real Album', duration: 241, syncedLyrics: '[00:10.00] Studio verse' }
            ])
          };
        }
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 1. Transient failure must NOT be cached -> returning empty lyrics without poisoning 7-day cache
  const offlineRes = await engine.fetchLyrics({
    title: 'Exact Song',
    artist: 'Real Band',
    album: 'Real Album',
    totlen: 240
  });
  assert.equal(offlineRes.source, 'none');
  assert.equal(lrclibCalls, 2);

  // 2. Retry online hits /api/get (404) -> /api/search -> scores candidates cleanly and picks Studio verse
  phase = 'online';
  const onlineRes = await engine.fetchLyrics({
    title: 'Exact Song',
    artist: 'Real Band',
    album: 'Real Album',
    totlen: 240
  });
  assert.equal(lrclibCalls, 4);
  assert.equal(onlineRes.synced, true);
  assert.equal(onlineRes.lines[0].text, 'Studio verse');
});

test('MetadataEngine MusicBrainz recording scorer: prefers studio album + duration match over higher-score live recording', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '', listenbrainzToken: '', theAudioDbApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const lookedUpIds = [];
  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ query: { pages: { '-1': { missing: '' } } } }) };
      }
      if (u.includes('musicbrainz.org/ws/2/release-group')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ 'release-groups': [{ id: 'rg-1', title: 'Studio LP', 'primary-type': 'Album', score: 100 }] }) };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/?query=')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            recordings: [
              { id: 'rec-live', title: 'Song', score: 100, disambiguation: 'live at festival', length: 360000, releases: [{ title: 'Bootleg' }] },
              { id: 'rec-studio', title: 'Song', score: 85, disambiguation: '', length: 210000, releases: [{ title: 'Studio LP' }] }
            ]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/')) {
        const idPart = u.split('/recording/')[1].split('?')[0];
        lookedUpIds.push(idPart);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            id: idPart,
            title: 'Song',
            relations: [
              { 'target-type': 'artist', type: 'vocal', attributes: ['lead'], artist: { name: 'Studio Vocalist' } }
            ]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const credits = await engine.fetchCredits({ title: 'Song', artist: 'Real Musician', album: 'Studio LP', totlen: 211 });
  assert.deepEqual(lookedUpIds, ['rec-studio']);
  assert.equal(credits.recordingId, 'rec-studio');
  assert.equal(credits.performers[0].name, 'Studio Vocalist');
});

test('BluOS XML edge cases, relative /Artwork URL resolution & volume/seek clamping', async () => {
  // 1. parseStatusXml: resolves song title when title1 === artist, decodes entities, reads mute/canSeek=0
  const xml = [
    '<status etag="e1">',
    '  <state>stream</state>',
    '  <title1>Simon &amp; Garfunkel</title1>',
    '  <title2>Mrs. Robinson &apos;68</title2>',
    '  <artist>Simon &amp; Garfunkel</artist>',
    '  <album>Bookends &#39;68</album>',
    '  <secs>42</secs>',
    '  <totlen>243</totlen>',
    '  <volume>35</volume>',
    '  <mute>1</mute>',
    '  <canSeek>0</canSeek>',
    '  <serviceName>TIDAL</serviceName>',
    '  <image>/Artwork?service=Tidal&amp;id=9</image>',
    '</status>'
  ].join('');
  const parsed = parseStatusXml(xml);
  assert.equal(parsed.title, "Mrs. Robinson '68");
  assert.equal(parsed.artist, 'Simon & Garfunkel');
  assert.equal(parsed.album, "Bookends '68");
  assert.equal(parsed.mute, true);
  assert.equal(parsed.canSeek, false);
  assert.equal(parsed.image, '/Artwork?service=Tidal&id=9');

  // 2. Volume [0..100] and seek >= 0 clamping
  const sentUrls = [];
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, bluos: { ip: '192.168.1.44', port: 11000 } }, storage);
  const bluosCtrl = new BluOSController({
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      sentUrls.push(String(url));
      return { ok: true, status: 200, text: async () => '<ok/>' };
    }
  });

  await bluosCtrl.setVolume(-15);
  await bluosCtrl.setVolume(140);
  const invalidVol = await bluosCtrl.setVolume('not-a-number');
  await bluosCtrl.seek(-8);

  assert.equal(invalidVol.ok, false);
  assert.deepEqual(sentUrls, [
    'http://192.168.1.44:11000/Volume?level=0',
    'http://192.168.1.44:11000/Volume?level=100',
    'http://192.168.1.44:11000/Play?seek=0'
  ]);

  // 3. Relative /Artwork URL resolves against configured BluOS base URL
  const engine = new MetadataEngine({ getSettings: () => Config.loadSettings(storage) });
  const cover = await engine.fetchCoverArt({ title: 'Track', artist: 'Artist', image: '/Artwork?id=77' });
  assert.equal(cover.source, 'bluos');
  assert.equal(cover.url, 'http://192.168.1.44:11000/Artwork?id=77');
});

test('Gemini 429 & 503 fallback chain + thinkingConfig + tiering: retries gemini-helium -> gemini-3.8-flash -> gemini-3.5-flash-lite -> gemini-3.1-flash-lite, sends thinkingLevel LOW on all models, and routes structured tier to flash-lite', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'gem-key', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const calledModels = [];
  const capturedConfigs = [];
  let scenario = '503-on-3.5';

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = String(url);
      if (u.includes('generativelanguage.googleapis.com')) {
        const m = u.match(/models\/([^:]+):generateContent/);
        const modelName = m ? decodeURIComponent(m[1]) : '';
        calledModels.push(modelName);
        const bodyObj = init && init.body ? JSON.parse(init.body) : {};
        capturedConfigs.push({ model: modelName, generationConfig: bodyObj.generationConfig || {} });
        if (scenario === '503-on-3.5' && modelName === 'gemini-3.5-flash-lite') {
          return {
            ok: false,
            status: 503,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 503, message: 'High demand' } })
          };
        }
        if (scenario === '503-on-helium-3.8' && (modelName === 'gemini-helium' || modelName === 'gemini-3.8-flash')) {
          return {
            ok: false,
            status: 503,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 503, message: 'High demand' } })
          };
        }
        if (scenario === '503-on-helium-3.8-3.5' && modelName !== 'gemini-3.1-flash-lite') {
          return {
            ok: false,
            status: 503,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 503, message: 'High demand' } })
          };
        }
        if (scenario === '429-on-helium-and-503-on-3.8') {
          if (modelName === 'gemini-helium') {
            return {
              ok: false,
              status: 429,
              headers: new Headers({ 'content-type': 'application/json' }),
              text: async () => JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } })
            };
          }
          if (modelName === 'gemini-3.8-flash') {
            return {
              ok: false,
              status: 503,
              headers: new Headers({ 'content-type': 'application/json' }),
              text: async () => JSON.stringify({ error: { code: 503, message: 'High demand' } })
            };
          }
        }
        if (scenario === '503-then-429-all') {
          if (modelName === 'gemini-helium' || modelName === 'gemini-3.8-flash') {
            return {
              ok: false,
              status: 503,
              headers: new Headers({ 'content-type': 'application/json' }),
              text: async () => JSON.stringify({ error: { code: 503, message: 'High demand' } })
            };
          }
          return {
            ok: false,
            status: 429,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } })
          };
        }
        if (scenario === '429-on-helium' && modelName === 'gemini-helium') {
          return {
            ok: false,
            status: 429,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } })
          };
        }
        if (scenario === '429-on-3.5' && modelName === 'gemini-3.5-flash-lite') {
          return {
            ok: false,
            status: 429,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } })
          };
        }
        if (scenario === 'always-503') {
          return {
            ok: false,
            status: 503,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 503, message: 'High demand' } })
          };
        }
        if (scenario === '400-error') {
          return {
            ok: false,
            status: 400,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 400, message: 'Bad request' } })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Fallback succeeded' }] } }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 1. Primary gemini-3.5-flash-lite 503 falls back to gemini-3.1-flash-lite; both send thinkingLevel: 'LOW'
  const res1 = await engine._callGemini('Test 503 fallback');
  assert.equal(res1.ok, true);
  assert.equal(res1.model, 'gemini-3.1-flash-lite');
  assert.equal(res1.text, 'Fallback succeeded');
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  assert.equal(res1.attempts.length, 2);
  assert.deepEqual(capturedConfigs[0].generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
  assert.deepEqual(capturedConfigs[1].generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });

  // 2. Primary gemini-helium 503 -> 3.8-flash 503 -> 3.5-flash-lite 200
  calledModels.length = 0;
  capturedConfigs.length = 0;
  scenario = '503-on-helium-3.8';
  const res2 = await engine._callGemini('Test helium -> 3.8 -> 3.5 fallback', { model: 'gemini-helium' });
  assert.equal(res2.ok, true);
  assert.equal(res2.model, 'gemini-3.5-flash-lite');
  assert.deepEqual(calledModels, ['gemini-helium', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  assert.ok(capturedConfigs.every((c) => c.generationConfig.thinkingConfig && c.generationConfig.thinkingConfig.thinkingLevel === 'LOW'));

  // 3. Full 4-model cascade on 503: helium -> 3.8-flash -> 3.5-flash-lite -> 3.1-flash-lite
  calledModels.length = 0;
  capturedConfigs.length = 0;
  scenario = '503-on-helium-3.8-3.5';
  const res3 = await engine._callGemini('Test full 4-model 503 cascade', { model: 'gemini-helium' });
  assert.equal(res3.ok, true);
  assert.equal(res3.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(calledModels, ['gemini-helium', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  assert.deepEqual(res3.attempts.map((a) => a.status), [503, 503, 503, 200]);
  assert.ok(capturedConfigs.every((c) => c.generationConfig.thinkingConfig && c.generationConfig.thinkingConfig.thinkingLevel === 'LOW'));

  // 4a. Mixed 429 + 503 cascade: helium (429) -> 3.8-flash (503) -> 3.5-flash-lite (200)
  calledModels.length = 0;
  capturedConfigs.length = 0;
  scenario = '429-on-helium-and-503-on-3.8';
  const res4a = await engine._callGemini('Test 429 then 503', { model: 'gemini-helium' });
  assert.equal(res4a.ok, true);
  assert.equal(res4a.model, 'gemini-3.5-flash-lite');
  assert.deepEqual(calledModels, ['gemini-helium', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  assert.deepEqual(res4a.attempts.map((a) => a.status), [429, 503, 200]);
  engine.resetGeminiCooldown();

  // 4b. Exhausting entire 4-model chain returns final 429 from gemini-3.1-flash-lite
  calledModels.length = 0;
  scenario = '503-then-429-all';
  const res4b = await engine._callGemini('Test full chain exhausted', { model: 'gemini-helium' });
  assert.equal(res4b.ok, false);
  assert.equal(res4b.status, 429);
  assert.equal(res4b.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(calledModels, ['gemini-helium', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  engine.resetGeminiCooldown();

  // 5. When primary is already gemini-3.1-flash-lite, 503 does not call itself twice
  calledModels.length = 0;
  scenario = 'always-503';
  const res5 = await engine._callGemini('Already fallback model', { model: 'gemini-3.1-flash-lite' });
  assert.equal(res5.ok, false);
  assert.equal(res5.status, 503);
  assert.deepEqual(calledModels, ['gemini-3.1-flash-lite']);

  // 6. HTTP 429 falls back cleanly (helium -> 3.8-flash, and 3.5-flash-lite -> 3.1-flash-lite)
  calledModels.length = 0;
  capturedConfigs.length = 0;
  scenario = '429-on-helium';
  const res6a = await engine._callGemini('Rate limited helium', { model: 'gemini-helium' });
  assert.equal(res6a.ok, true);
  assert.equal(res6a.model, 'gemini-3.8-flash');
  assert.deepEqual(calledModels, ['gemini-helium', 'gemini-3.8-flash']);
  assert.deepEqual(capturedConfigs[0].generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
  assert.deepEqual(capturedConfigs[1].generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
  engine.resetGeminiCooldown();

  calledModels.length = 0;
  scenario = '429-on-3.5';
  const res6b = await engine._callGemini('Rate limited 3.5');
  assert.equal(res6b.ok, true);
  assert.equal(res6b.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  engine.resetGeminiCooldown();

  // 7. tier: 'structured' routes gemini-helium / gemini-3.8-flash -> gemini-3.5-flash-lite -> gemini-3.1-flash-lite
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'gem-key', geminiModel: 'gemini-helium', listenbrainzToken: '', theAudioDbApiKey: '' }
  }, storage);
  calledModels.length = 0;
  scenario = '429-on-3.5';
  const resTier = await engine._callGemini('Structured query', { tier: 'structured' });
  assert.equal(resTier.ok, true);
  assert.equal(resTier.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  engine.resetGeminiCooldown();

  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'gem-key', geminiModel: 'gemini-3.1-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' }
  }, storage);
  calledModels.length = 0;
  scenario = 'ok';
  const resTier31 = await engine._callGemini('Structured query on 3.1', { tier: 'structured' });
  assert.equal(resTier31.ok, true);
  assert.equal(resTier31.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(calledModels, ['gemini-3.1-flash-lite']);

  // 8. Non-429/503 client errors (e.g. 400) do not trigger fallback
  calledModels.length = 0;
  scenario = '400-error';
  const res8a = await engine._callGemini('Bad request 3.1');
  assert.equal(res8a.ok, false);
  assert.equal(res8a.status, 400);
  assert.deepEqual(calledModels, ['gemini-3.1-flash-lite']);

  calledModels.length = 0;
  const res8b = await engine._callGemini('Bad request helium', { model: 'gemini-helium' });
  assert.equal(res8b.ok, false);
  assert.equal(res8b.status, 400);
  assert.deepEqual(calledModels, ['gemini-helium']);
});

test('Wikipedia Credits quoted-title filtering & arranger classification: drops other tracks and keeps arrangers out of songwriting', () => {
  const feastOnScrapsWikitext = [
    '{{Infobox album',
    '| name = Feast on Scraps',
    '| artist = Alanis Morissette',
    '| arranger = Jane Orchestrator',
    '| composer = Real Composer',
    '}}',
    '== Personnel ==',
    '* [[Alanis Morissette]] – guitars, keyboards, vocals, producer',
    '* [[Suzie Katayama]] – conductor/arranger on "Simple Together"',
    '* [[Meshell Ndegeocello]] – bass on "Bent For You"',
    '* [[Eric Avery]] – bass on "Fear of Bliss"',
    '* [[Dean DeLeo]] – guitar on "Fear of Bliss" and "Unprodigal Daughter"',
    '* [[Zac Rae]] – keyboards on "Sister Blister"',
    '* Vocal Girl – vocal arranger on "Fear of Bliss"'
  ].join('\n');

  // 1. Playing "Fear Of Bliss" filters out roles restricted to other quoted song titles
  const parsedFear = parseWikipediaCredits(feastOnScrapsWikitext, { trackTitle: 'Fear Of Bliss' });
  const fearCredits = parsedFear.collector.toResult();

  assert.equal(fearCredits.performers.some((p) => p.name === 'Meshell Ndegeocello'), false);
  assert.equal(fearCredits.performers.some((p) => p.name === 'Zac Rae'), false);
  assert.equal(fearCredits.songwriting.some((p) => p.name === 'Suzie Katayama'), false);
  assert.equal(fearCredits.production.some((p) => p.name === 'Suzie Katayama'), false);

  assert.deepEqual(fearCredits.performers.find((p) => p.name === 'Eric Avery').roles, ['bass']);
  assert.deepEqual(fearCredits.performers.find((p) => p.name === 'Dean DeLeo').roles, ['guitar']);
  assert.ok(parsedFear.trackMatch.filteredOutRolesCount >= 3);

  // 2. Arrangers/orchestrators belong in production, while real composers stay in songwriting
  assert.deepEqual(fearCredits.songwriting.find((p) => p.name === 'Real Composer').roles, ['Composer']);
  assert.equal(fearCredits.songwriting.some((p) => p.name === 'Jane Orchestrator'), false);
  assert.equal(fearCredits.songwriting.some((p) => p.name === 'Vocal Girl'), false);
  assert.deepEqual(fearCredits.production.find((p) => p.name === 'Jane Orchestrator').roles, ['Arranger']);
  assert.deepEqual(fearCredits.production.find((p) => p.name === 'Vocal Girl').roles, ['vocal arranger']);

  // 3. Playing "Simple Together" keeps Suzie Katayama in production (not songwriting) and drops Fear of Bliss players
  const parsedSimple = parseWikipediaCredits(feastOnScrapsWikitext, { trackTitle: 'Simple Together' });
  const simpleCredits = parsedSimple.collector.toResult();
  assert.equal(simpleCredits.songwriting.some((p) => p.name === 'Suzie Katayama'), false);
  assert.deepEqual(simpleCredits.production.find((p) => p.name === 'Suzie Katayama').roles, ['conductor/arranger']);
  assert.equal(simpleCredits.performers.some((p) => p.name === 'Eric Avery'), false);

  // 4. Bumped credits cache version invalidates stale v3/v4 entries
  assert.equal(isObsoleteCacheKey(buildTrackCacheKey('credits:v3:ai:gemini-3.5-flash-lite', 'Alanis Morissette', 'Feast On Scraps', 'Fear Of Bliss')), true);
  assert.equal(isObsoleteCacheKey(buildTrackCacheKey('credits:v4:ai:gemini-3.5-flash-lite', 'Alanis Morissette', 'Feast On Scraps', 'Fear Of Bliss')), true);
});

test('Wikipedia Credits {{Track listing}} songwriting: extracts all_lyrics/all_music & writerN with surname expansion and disc isolation', () => {
  const wikitextWithTrackListings = [
    '{{Infobox album | name = Feast On Scraps | artist = [[Alanis Morissette]] | producer = Alanis Morissette }}',
    '== Track listing ==',
    '{{Track listing',
    '| headline = CD',
    '| all_lyrics = Morissette',
    '| all_music = Morissette, except where noted',
    '| title1 = Fear of Bliss',
    '| writer1 =',
    '| lyrics1 =',
    '| music1 =',
    '| title2 = Guest Song',
    '| writer2 = Guest Writer',
    '}}',
    '{{Track listing',
    '| headline = DVD',
    '| title1 = Baba',
    '| music1 = {{hlist|Morissette|[[Glen Ballard]]}}',
    '}}',
    '== Personnel ==',
    '* [[Alanis Morissette]] – guitars, vocals',
    '* [[Eric Avery]] – bass on "Fear of Bliss"'
  ].join('\n');

  // 1. CD track 1 gets all_lyrics / all_music ("Morissette" -> "Alanis Morissette"), NOT DVD music1 (Glen Ballard)
  const fear = parseWikipediaCredits(wikitextWithTrackListings, { trackTitle: 'Fear of Bliss', artistName: 'Alanis Morissette' });
  const fearRes = fear.collector.toResult();
  assert.ok(fear.matchedMethods.includes('track_listing'));
  assert.deepEqual(fearRes.songwriting.map((s) => s.name), ['Alanis Morissette']);
  assert.deepEqual(fearRes.songwriting[0].roles, ['Lyricist', 'Composer']);
  assert.deepEqual(fearRes.performers.find((p) => p.name === 'Eric Avery').roles, ['bass']);

  // 2. Per-track writer2 override suppresses all_lyrics/all_music fallback
  const guest = parseWikipediaCredits(wikitextWithTrackListings, { trackTitle: 'Guest Song', artistName: 'Alanis Morissette' });
  const guestRes = guest.collector.toResult();
  assert.deepEqual(guestRes.songwriting, [{ name: 'Guest Writer', roles: ['Writer'] }]);

  // 3. DVD track 1 extracts hlist co-writers cleanly
  const baba = parseWikipediaCredits(wikitextWithTrackListings, { trackTitle: 'Baba', artistName: 'Alanis Morissette' });
  const babaRes = baba.collector.toResult();
  assert.deepEqual(babaRes.songwriting, [
    { name: 'Alanis Morissette', roles: ['Composer'] },
    { name: 'Glen Ballard', roles: ['Composer'] }
  ]);
});

test('UI Stories card titles place specific item title first and category at the end', () => {
  const UI = require('../js/ui.js');
  const prevDoc = global.document;

  function makeFakeNode(tag) {
    return {
      tagName: tag,
      className: '',
      textContent: '',
      children: [],
      attrs: Object.create(null),
      setAttribute(k, v) { this.attrs[k] = v; },
      appendChild(ch) { this.children.push(ch); return ch; }
    };
  }

  global.document = {
    createElement(tag) { return makeFakeNode(tag); },
    getElementById() { return null; }
  };

  try {
    const panel = makeFakeNode('section');
    UI._renderAnecdotesView(panel, {
      items: [
        { title: 'The Under Rug Swept Vault', category: 'History', body: 'Story body' },
        { title: 'סיפור מהאולפן', category: 'Studio Craft', body: 'תוכן בעברית' },
        { title: 'Standalone Title', category: '', body: 'No category' }
      ]
    });
    const grid = panel.children.find((c) => c.className === 'anecdotes-grid');
    assert.ok(grid);
    const cardTitles = grid.children.map((card) => card.children.find((n) => n.className === 'trivia-card-title').textContent);
    assert.deepEqual(cardTitles, [
      'The Under Rug Swept Vault • History',
      'סיפור מהאולפן • קסם אולפן',
      'Standalone Title'
    ]);
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});


test('Fixed OLED Soft White (#e8eef5), Simplified Settings Categorization, Split-Screen Default & 10-min Idle Close', () => {
  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(rootDir, 'css', 'styles.css'), 'utf8');
  const UI = require('../js/ui.js');
  const { AppController } = require('../js/app.js');

  // 1. Soft White (#e8eef5) is a fixed constant in :root, and removed settings stay absent
  const defaults = Config.loadSettings(createMemoryStorage());
  assert.equal('softWhiteText' in defaults.ui, false);
  assert.equal('storiesDebug' in defaults.ui, false);
  assert.equal('defaultMode' in defaults.ui, false);
  assert.equal(html.includes('id="set-soft-white-text"'), false);
  assert.equal(html.includes('id="set-stories-debug"'), false);
  assert.equal(html.includes('id="set-view-mode"'), false);
  assert.match(css, /:root\s*\{[\s\S]*?--text-pure:\s*#e8eef5;/);
  assert.equal(css.includes('is-soft-white'), false);

  // Legacy removed UI keys are stripped on load/save
  const legacyRemoved = createMemoryStorage();
  legacyRemoved.setItem(Config.STORAGE_KEY, JSON.stringify({
    ui: { defaultMode: 'showcase', storiesDebug: true, softWhiteText: true, viewMode: 'showcase' }
  }));
  const cleaned = Config.loadSettings(legacyRemoved);
  assert.equal('defaultMode' in cleaned.ui, false);
  assert.equal('storiesDebug' in cleaned.ui, false);
  assert.equal('softWhiteText' in cleaned.ui, false);

  // Option B categorized layout, narrow numeric unit boxes, pill switches, and view chips
  assert.ok(html.includes('class="settings-connection-grid'));
  assert.ok(html.includes('class="num-unit-box'));
  assert.ok(html.includes('class="settings-row-grid"'));
  assert.ok(html.includes('class="view-chip-grid"'));
  assert.match(css, /\.num-unit-box\s+input\[type="number"\]\s*\{[\s\S]*?width:\s*3\.6rem;/);
  assert.match(css, /\.view-chip-grid\s*\{[\s\S]*?repeat\(4,/);

  // AppController always starts in Split-Screen Editorial mode (userLockedShowcase === false)
  const prevBluOSTV = Object.assign({}, globalThis.BluOSTV || {});
  globalThis.BluOSTV = {
    Config: { loadSettings: () => ({ ui: { viewMode: 'showcase' } }), saveSettings: (p) => p }
  };
  const bootCtrl = new AppController();
  bootCtrl._bindGlobalInput = () => {};
  bootCtrl._startHousekeepingLoop = () => {};
  try {
    bootCtrl.start();
    assert.equal(bootCtrl.state.userLockedShowcase, false);
  } finally {
    if (bootCtrl._tickTimer) {
      clearInterval(bootCtrl._tickTimer);
      bootCtrl._tickTimer = null;
    }
    globalThis.BluOSTV = prevBluOSTV;
  }

  // 2. Settings 10m idle auto-close (only when open & NOT dirty)
  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;
  let openFlag = true;
  let dirtyFlag = false;
  let closeCalls = 0;
  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.UI = {
    isSettingsOpen: () => openFlag,
    isSettingsDirty: () => dirtyFlag,
    closeSettingsModal: () => {
      closeCalls += 1;
      openFlag = false;
    }
  };
  try {
    const ctrl = new AppController();
    const t0 = 5000000;
    ctrl.state.lastActivityAt = t0;

    // First tick initializes settingsOpenSinceAt without closing
    assert.equal(ctrl._syncSettingsIdleAutoClose(t0 + 1000), false);
    assert.equal(ctrl.state.settingsOpenSinceAt, t0 + 1000);
    assert.equal(closeCalls, 0);

    // Before 10 minutes -> stays open
    assert.equal(ctrl._syncSettingsIdleAutoClose(t0 + 9 * 60 * 1000), false);
    assert.equal(closeCalls, 0);

    // At 10+ minutes while dirty -> stays open to protect unsaved edits
    dirtyFlag = true;
    assert.equal(ctrl._syncSettingsIdleAutoClose(t0 + 15 * 60 * 1000), false);
    assert.equal(closeCalls, 0);

    // Once clean and >= 10 minutes idle -> auto-closes cleanly
    dirtyFlag = false;
    assert.equal(ctrl._syncSettingsIdleAutoClose(t0 + 10 * 60 * 1000 + 2000), true);
    assert.equal(closeCalls, 1);
    assert.equal(openFlag, false);
    assert.equal(ctrl.state.settingsOpenSinceAt, 0);
  } finally {
    globalThis.BluOSTV.UI = prevUI;
  }
});

test('fetchArtistProfile Wikipedia disambiguation: prefers (band)/(musician), rejects non-music common nouns like Waste, and bumps artist cache', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { theAudioDbApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const wikiUrlsRequested = [];
  let mode = 'has-band-page';

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      wikiUrlsRequested.push(decodeURIComponent(u));
      if (u.includes('Garbage_(band)') && mode === 'has-band-page') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Garbage (band)',
            type: 'standard',
            extract: 'Garbage is an American rock band formed in 1993 in Madison, Wisconsin.'
          })
        };
      }
      if (u.includes('/summary/Garbage') && !u.includes('_(')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Waste',
            type: 'standard',
            extract: 'Waste (or wastes) are unwanted or unusable materials. Municipal solid waste is commonly called garbage or trash.'
          })
        };
      }
      if (u.includes('/summary/Alanis_Morissette') && !u.includes('_(')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Alanis Morissette',
            type: 'standard',
            extract: 'Alanis Nadine Morissette is a Canadian and American singer-songwriter and record producer.'
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 1. Queries (band) BEFORE bare "Garbage" and returns the rock band profile
  const garbageProfile = await engine.fetchArtistProfile({ artist: 'Garbage' });
  assert.ok(garbageProfile);
  assert.ok(garbageProfile.bio.includes('American rock band'));
  assert.equal(wikiUrlsRequested.length, 1);
  assert.ok(wikiUrlsRequested[0].endsWith('/Garbage_(band)'));

  // 2. When (band)/(musician) 404 and bare "Garbage" resolves to non-music "Waste", rejects it instead of showing trash definition
  await cache.clearAll();
  wikiUrlsRequested.length = 0;
  mode = 'no-band-page';
  const rejectedWaste = await engine.fetchArtistProfile({ artist: 'Garbage' });
  assert.equal(rejectedWaste, null);
  assert.equal(wikiUrlsRequested.some((u) => u.endsWith('/Garbage_(band)')), true);
  assert.equal(wikiUrlsRequested.some((u) => u.endsWith('/Garbage_(musician)')), true);
  assert.equal(wikiUrlsRequested.some((u) => u.endsWith('/Garbage')), true);

  // 3. Un-suffixed legitimate music artist ("Alanis Morissette") still passes validation cleanly
  const alanisProfile = await engine.fetchArtistProfile({ artist: 'Alanis Morissette' });
  assert.ok(alanisProfile && alanisProfile.bio.includes('singer-songwriter'));

  // 4. Old artist:v1 cache entries (such as wrong Waste/garbage entry) are marked obsolete
  assert.equal(isObsoleteCacheKey(buildTrackCacheKey('artist:v1', 'Garbage', '', '')), true);
});

test('Showcase OLED Protection: unified showcase dim (30s default / configurable), 15m discrete pan, and pre-reveal placement', () => {
  const {
    AppController,
    computeShowcaseHorizontalPanPhase,
    SHOWCASE_PAN_STEP_MS,
    SHOWCASE_PAN_X_PERIOD_MS,
    SHOWCASE_IDLE_DIM_MS
  } = require('../js/app.js');
  const UI = require('../js/ui.js');

  // 1. 15-minute discrete Showcase shift holds steady within each window: 0 -> +1 -> 0 -> -1 -> 0
  assert.equal(SHOWCASE_PAN_STEP_MS, 15 * 60 * 1000);
  assert.equal(SHOWCASE_PAN_X_PERIOD_MS, 60 * 60 * 1000);
  assert.equal(computeShowcaseHorizontalPanPhase(0), 0);
  assert.equal(computeShowcaseHorizontalPanPhase(SHOWCASE_PAN_STEP_MS - 1000), 0);
  assert.equal(computeShowcaseHorizontalPanPhase(SHOWCASE_PAN_STEP_MS), 1);
  assert.equal(computeShowcaseHorizontalPanPhase(2 * SHOWCASE_PAN_STEP_MS - 1000), 1);
  assert.equal(computeShowcaseHorizontalPanPhase(2 * SHOWCASE_PAN_STEP_MS), 0);
  assert.equal(computeShowcaseHorizontalPanPhase(3 * SHOWCASE_PAN_STEP_MS), -1);
  assert.equal(computeShowcaseHorizontalPanPhase(4 * SHOWCASE_PAN_STEP_MS), 0);

  // 2. UIManager.setShowcaseHorizontalPan bounds within #workspace margins & caps at +/-48px for Ambient Wings
  const bodyClasses = new Set();
  const panelStyles = new Map();
  let fakeWorkspaceWidth = 1808; // (1808 - 960)/2 = 424 spare -> capped at 48px
  const fakePanel = {
    offsetWidth: 960,
    style: {
      setProperty(k, v) { panelStyles.set(k, v); },
      getPropertyValue(k) { return panelStyles.get(k) || ''; }
    }
  };
  const prevDoc = global.document;
  global.document = {
    body: {
      classList: {
        toggle(cls, force) {
          if (force) bodyClasses.add(cls);
          else bodyClasses.delete(cls);
        }
      }
    },
    getElementById(id) {
      if (id === 'now-playing-panel') return fakePanel;
      if (id === 'workspace') return { clientWidth: fakeWorkspaceWidth };
      return null;
    }
  };

  try {
    UI.setShowcaseDimmed(true);
    assert.equal(bodyClasses.has('is-showcase-dimmed'), true);
    UI.setShowcaseDimmed(false);
    assert.equal(bodyClasses.has('is-showcase-dimmed'), false);

    // Also verifies documentElement toggling when present alongside document.body
    const rootClasses = new Set();
    global.document.documentElement = {
      classList: {
        toggle(cls, force) {
          if (force) rootClasses.add(cls);
          else rootClasses.delete(cls);
        }
      }
    };
    UI.setShowcaseDimmed(true);
    assert.equal(bodyClasses.has('is-showcase-dimmed'), true);
    assert.equal(rootClasses.has('is-showcase-dimmed'), true);
    UI.setShowcaseDimmed(false);
    assert.equal(bodyClasses.has('is-showcase-dimmed'), false);
    assert.equal(rootClasses.has('is-showcase-dimmed'), false);

    assert.equal(UI.setShowcaseHorizontalPan(1), 48);
    assert.equal(panelStyles.get('--showcase-pan-x'), '48px');
    assert.equal(UI.setShowcaseHorizontalPan(-1), -48);
    assert.equal(panelStyles.get('--showcase-pan-x'), '-48px');

    // Tighter screen (1040 - 960)/2 = 40 spare -> 40 - 24 = 16px max pan
    fakeWorkspaceWidth = 1040;
    assert.equal(UI.setShowcaseHorizontalPan(1), 16);
    assert.equal(panelStyles.get('--showcase-pan-x'), '16px');

    // Zero spare space -> strictly centered 0px
    fakeWorkspaceWidth = 960;
    assert.equal(UI.setShowcaseHorizontalPan(1), 0);
    assert.equal(panelStyles.get('--showcase-pan-x'), '0px');

    assert.equal(UI.setShowcaseHorizontalPan(0), 0);
    assert.equal(panelStyles.get('--showcase-pan-x'), '0px');
  } finally {
    global.document = prevDoc;
  }

  // 3. AppController._syncShowcaseOledDimming unified logic (30s default / configurable / 0=off), & pre-reveal placement
  const calls = { dim: [], pauseDim: [], pan: [], drift: [], orbit: [], boot: [] };
  let modalOpen = false;
  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;
  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.UI = {
    isSettingsOpen: () => modalOpen,
    setShowcaseMode: () => {},
    setAppBooting: (f) => calls.boot.push(Boolean(f)),
    setPixelOrbitOffset: (x, y) => calls.orbit.push([x, y]),
    setShowcaseDimmed: (f) => calls.dim.push(Boolean(f)),
    setShowcaseHorizontalPan: (x) => { calls.pan.push(x); return Math.round(x * 140) || 0; },
    setShowcaseProgressDrift: (y) => { calls.drift.push(y); return Math.round(y * 16) || 0; },
    setProgressPauseDimmed: (f) => calls.pauseDim.push(Boolean(f))
  };

  try {
    // Config defaults to 30s unified dim delay
    const bootStorage = createMemoryStorage();
    assert.equal(Config.loadSettings(bootStorage).ui.showcaseIdleDimSeconds, 30);
    assert.equal(SHOWCASE_IDLE_DIM_MS, 30000);
    Config.saveSettings({ ui: { showcaseIdleDimSeconds: 10 } }, bootStorage);
    assert.equal(Config.loadSettings(bootStorage).ui.showcaseIdleDimSeconds, 10);

    const ctrl = new AppController();
    const t0 = 2000000;
    ctrl.state.lastActivityAt = t0;
    ctrl.state.pausedSinceAt = t0;
    ctrl.state.lastStatus = { state: 'stream' };

    // Entering Showcase + finishing boot reveal places orbit & 0px pan BEFORE revealing shell
    ctrl.state.userLockedShowcase = true;
    ctrl._updateEffectiveMode();
    assert.ok(ctrl.state.showcaseEnteredAt > 0);
    ctrl.state.showcaseEnteredAt = t0;
    ctrl._finishAppBootReveal(t0);
    assert.equal(calls.boot[calls.boot.length - 1], false);
    assert.ok(calls.orbit.length >= 1);
    assert.equal(calls.pan[calls.pan.length - 1], 0);
    assert.equal(calls.drift[calls.drift.length - 1], 0);
    assert.equal(computeShowcaseHorizontalPanPhase(0), 0);

    // Exiting Showcase resets showcaseEnteredAt, pan, and vertical drift back to 0px
    ctrl.state.lastShowcasePanX = 85;
    ctrl.state.lastShowcaseDriftY = 12;
    ctrl.state.userLockedShowcase = false;
    ctrl.state.autoFallbackShowcase = false;
    ctrl._updateEffectiveMode();
    assert.equal(ctrl.state.showcaseEnteredAt, 0);
    assert.equal(ctrl.state.lastShowcasePanX, 0);
    assert.equal(ctrl.state.lastShowcaseDriftY, 0);
    assert.equal(calls.pan[calls.pan.length - 1], 0);
    assert.equal(calls.drift[calls.drift.length - 1], 0);

    // Info Views (split) mode while playing: default 30s stays off at 20s and dims whole screen at >=30s
    assert.equal(ctrl._syncShowcaseOledDimming(t0 + 20000), false);
    assert.equal(ctrl._syncShowcaseOledDimming(t0 + SHOWCASE_IDLE_DIM_MS), true);
    assert.equal(ctrl.state.isShowcaseDimmed, true);

    // Custom delay (e.g. 10s) and 0 (= off) in settings work in Info Views mode too
    ctrl.state.settings = { ui: { showcaseIdleDimSeconds: 10 } };
    assert.equal(ctrl._syncShowcaseOledDimming(t0 + 10000), true);
    ctrl.state.settings = { ui: { showcaseIdleDimSeconds: 0 } };
    assert.equal(ctrl._syncShowcaseOledDimming(t0 + 600000), false);
    ctrl.state.settings = { ui: { showcaseIdleDimSeconds: 30 } };
    assert.equal(ctrl._syncShowcaseOledDimming(t0 + SHOWCASE_IDLE_DIM_MS), true);

    // User activity wakes Info Views mode immediately
    ctrl._markActivity();
    assert.equal(ctrl.state.isShowcaseDimmed, false);
    const tInfoWake = ctrl.state.lastActivityAt;

    // Opening Settings wakes Info Views dim immediately
    assert.equal(ctrl._syncShowcaseOledDimming(tInfoWake + SHOWCASE_IDLE_DIM_MS), true);
    modalOpen = true;
    assert.equal(ctrl._syncShowcaseOledDimming(tInfoWake + 600000), false);
    modalOpen = false;

    // Showcase mode while playing: default 30s stays off at 20s and dims whole screen at >=30s
    ctrl.state.userLockedShowcase = true;
    ctrl.state.lastActivityAt = t0;
    assert.equal(ctrl._syncShowcaseOledDimming(t0 + 20000), false);
    assert.equal(ctrl._syncShowcaseOledDimming(t0 + SHOWCASE_IDLE_DIM_MS), true);

    // Custom delay (e.g. 10s) and 0 (= off) in settings work cleanly in Showcase mode
    ctrl.state.settings = { ui: { showcaseIdleDimSeconds: 10 } };
    assert.equal(ctrl._syncShowcaseOledDimming(t0 + 10000), true);
    ctrl.state.settings = { ui: { showcaseIdleDimSeconds: 0 } };
    assert.equal(ctrl._syncShowcaseOledDimming(t0 + 600000), false);
    ctrl.state.settings = { ui: { showcaseIdleDimSeconds: 30 } };

    // User activity wakes entire Showcase screen immediately
    ctrl._markActivity();
    assert.equal(ctrl.state.isShowcaseDimmed, false);

    // Showcase uses only unified dim (never double-dims .progress-section via split-mode pause dim)
    const tPause = ctrl.state.lastActivityAt;
    ctrl.state.lastStatus = { state: 'pause' };
    ctrl.state.pausedSinceAt = tPause;
    ctrl._syncProgressPauseDim(tPause + 20000);
    assert.equal(ctrl.state.isProgressPausedDimmed, false);
    assert.equal(ctrl._syncShowcaseOledDimming(tPause + SHOWCASE_IDLE_DIM_MS), true);

    // Opening Settings wakes Showcase dim immediately
    modalOpen = true;
    assert.equal(ctrl._syncShowcaseOledDimming(tPause + 600000), false);
  } finally {
    globalThis.BluOSTV.UI = prevUI;
  }

  // 4. Verify CSS + HTML + JS rules exist for pre-reveal boot hiding, unified idle dim across both modes (without sticky :focus-within) & focusin wake
  const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
  assert.match(html, /class="mode-cycling is-app-booting"/);
  assert.match(html, /id="set-showcase-idle-dim"[^>]*value="30"/);
  assert.match(css, /body\.is-app-booting\s+#tv-shell/);
  assert.match(css, /--showcase-pan-x:\s*0px/);
  assert.match(css, /body\.is-showcase-dimmed\s+#pixel-orbit-layer\s*\{[\s\S]*?opacity:\s*0\.72;/);
  assert.match(css, /body\.is-showcase-dimmed\s+#ambient-backdrop-image\.is-visible\s*\{[\s\S]*?opacity:\s*0\.09;/);
  assert.match(css, /:root\.is-showcase-dimmed::view-transition-group\(stage-content\)\s*\{[\s\S]*?opacity:\s*0\.72;/);
  assert.doesNotMatch(css, /is-showcase-dimmed\s+#pixel-orbit-layer:focus-within/);
  assert.match(css, /body\.mode-showcase\s+#now-playing-panel\s*\{[\s\S]*?justify-content:\s*center;/);
  assert.match(css, /body\.mode-showcase\s+#workspace\s*\{[\s\S]*?padding-top:/);
  assert.match(css, /body\.mode-showcase\s+#top-bar\s*\{[\s\S]*?position:\s*absolute;/);
  assert.match(appJs, /addEventListener\('focusin'/);

  // 5. Connection chip omits redundant "Connected" text and separator when connected (dot + player name only)
  const connClasses = new Set();
  const connAttrs = new Map();
  const fakeSep = { hidden: false };
  const fakeNameEl = { textContent: '' };
  const fakeTextEl = { textContent: 'init', hidden: false };
  const fakePill = {
    classList: {
      add(...cls) { cls.forEach((c) => connClasses.add(c)); },
      remove(...cls) { cls.forEach((c) => connClasses.delete(c)); }
    },
    querySelector(sel) { return sel === '.pill-sep' ? fakeSep : null; },
    setAttribute(k, v) { connAttrs.set(k, v); },
    removeAttribute(k) { connAttrs.delete(k); }
  };
  const prevDocConn = global.document;
  global.document = {
    getElementById(id) {
      if (id === 'connection-pill') return fakePill;
      if (id === 'connection-player-name') return fakeNameEl;
      if (id === 'connection-status-text') return fakeTextEl;
      return null;
    }
  };
  try {
    UI.renderConnectionState({ state: 'connected', playerName: 'Salon' });
    assert.equal(connClasses.has('is-connected'), true);
    assert.equal(fakeNameEl.textContent, 'Salon');
    assert.equal(fakeTextEl.textContent, '');
    assert.equal(fakeTextEl.hidden, true);
    assert.equal(fakeSep.hidden, true);
    assert.equal(connAttrs.get('aria-label'), 'Salon connected');

    UI.renderConnectionState({ state: 'searching', message: 'Searching for BluOS Player on LAN...' });
    assert.equal(connClasses.has('is-searching'), true);
    assert.equal(fakeSep.hidden, false);
    assert.equal(fakeTextEl.hidden, false);
    assert.equal(fakeTextEl.textContent, 'Searching for BluOS Player on LAN...');
  } finally {
    global.document = prevDocConn;
  }
});

test('MusicBrainz 503 backoff retry (2 retries) & credits-discovered release-group reuse for adaptive color', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, ui: { adaptiveAccentColor: true } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let rgSearchCalls = 0;
  let rgFailFirstThree = true;
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('en.wikipedia.org/')) {
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
    if (u.includes('musicbrainz.org/ws/2/release-group/')) {
      rgSearchCalls += 1;
      if (rgFailFirstThree) {
        return {
          ok: false,
          status: 503,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ error: 'busy' })
        };
      }
      // Inside a second scenario where 3rd try succeeds (503 -> 503 -> 200)
      if (rgSearchCalls <= 2) {
        return {
          ok: false,
          status: 503,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ error: 'busy' })
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          'release-groups': [{ id: 'rg-recovered', title: 'Continuo', 'primary-type': 'Album' }]
        })
      };
    }
    if (u.includes('musicbrainz.org/ws/2/recording/?query=')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          recordings: [{
            id: 'rec-smash',
            title: 'Smash',
            length: 331000,
            score: 100,
            releases: [{
              id: 'rel-cont',
              title: 'Continuo',
              status: 'Official',
              date: '2006-05-23',
              'release-group': { id: 'rg-continuo', title: 'Continuo', 'primary-type': 'Album' }
            }]
          }]
        })
      };
    }
    if (u.includes('musicbrainz.org/ws/2/recording/rec-smash?')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          id: 'rec-smash',
          title: 'Smash',
          relations: [{ 'target-type': 'artist', type: 'instrument', attributes: ['double bass'], artist: { name: 'Avishai Cohen' } }]
        })
      };
    }
    return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
  };

  // 1. Two retries recover when 3rd attempt succeeds (503 -> 503 -> 200)
  const retryEngine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 5,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: mockFetch
  });
  rgFailFirstThree = false;
  rgSearchCalls = 0;
  const recovered = await retryEngine.fetchCoverArtArchiveFallback({ artist: 'Avishai Cohen', album: 'Continuo', title: 'Smash' });
  assert.equal(rgSearchCalls, 3, 'Should perform up to 2 retries (3 total attempts) on HTTP 503');
  assert.equal(recovered.mbid, 'rg-recovered');

  // 2. Even if coverArt hits 503 on all 3 tries, credits later supplies releaseGroupId and reuses it without re-querying MusicBrainz
  await cache.clearAll();
  rgFailFirstThree = true;
  rgSearchCalls = 0;
  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 5,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: mockFetch
  });

  const { AppController } = require('../js/app.js');
  const palettesApplied = [];
  const sampledUrls = [];
  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;
  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.UI = {
    setAdaptiveAccentPalette: (p) => palettesApplied.push(p),
    sampleImageAdaptivePaletteDetailed: async (url) => {
      sampledUrls.push(url);
      if (url.includes('coverartarchive.org/release-group/rg-continuo/front-500')) {
        return {
          palette: { startColor: '#123456', endColor: '#654321', dotColor: '#123456' },
          mode: 'chromatic',
          reason: 'ok',
          chromaticCount: 50,
          neutralCount: 10
        };
      }
      return { palette: null, mode: 'none', reason: 'image_error_or_cors', chromaticCount: 0, neutralCount: 0 };
    },
    renderNowPlaying: () => {},
    renderAllViews: () => {},
    renderStageNavigation: () => {},
    switchStageView: () => {},
    syncStageViews: () => {},
    setShowcaseMode: () => {},
    isSettingsOpen: () => false
  };

  try {
    const ctrl = new AppController();
    ctrl.metadataEngine = engine;
    ctrl.state.settings = Config.loadSettings(storage);
    ctrl.state.lastStatus = {
      title: 'Smash',
      artist: 'Avishai Cohen',
      album: 'Continuo',
      totlen: 331,
      image: 'https://resources.tidal.com/images/smash/1280x1280.jpg'
    };
    ctrl.state.currentTrackKey = 'smash::avishai cohen::continuo';
    ctrl.state.currentMetadata = {
      track: ctrl.state.lastStatus,
      coverArt: { url: ctrl.state.lastStatus.image, source: 'bluos' },
      credits: null
    };

    // Initial adaptive color attempt hits CORS on TIDAL + 503x3 on MusicBrainz -> caches null
    const firstPal = await ctrl._syncAdaptiveAccentColor(null);
    assert.equal(firstPal, null);
    assert.equal(rgSearchCalls, 3);
    assert.equal(ctrl._adaptiveColorCache['url:' + ctrl.state.lastStatus.image], null);

    // Next, credits resolves via recording search and surfaces releaseGroupId = 'rg-continuo'
    const rgCallsBeforeCredits = rgSearchCalls;
    const credits = await engine.fetchCredits(ctrl.state.lastStatus);
    assert.equal(credits.releaseGroupId, 'rg-continuo');
    assert.equal(rgSearchCalls, rgCallsBeforeCredits + 3);

    // _applyMetadataSection triggers automatic adaptive color recovery using credits.releaseGroupId (without another MB call!)
    const rgCallsAfterCredits = rgSearchCalls;
    ctrl._applyMetadataSection('credits', credits);
    // Allow microtask promise chain for Cover Art Archive sampling to settle
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(rgSearchCalls, rgCallsAfterCredits, 'Should reuse credits releaseGroupId without another MusicBrainz search');
    assert.equal(sampledUrls.some((u) => u.includes('/release-group/rg-continuo/front-500')), true);
    const lastPalette = palettesApplied[palettesApplied.length - 1];
    assert.deepEqual(lastPalette, { startColor: '#123456', endColor: '#654321', dotColor: '#123456' });
  } finally {
    globalThis.BluOSTV.UI = prevUI;
  }
});

test('TheAudioDB v1 live fields (strBiography, strDescription, strReview): extraction, cache v4, and 10-foot UI formatting', async () => {
  assert.ok(CACHE_VERSIONS.artist >= 5);
  assert.ok(CACHE_VERSIONS.album >= 5);
  assert.equal(isObsoleteCacheKey(buildTrackCacheKey('artist:v3', 'Avishai Cohen', '', '')), true);
  assert.equal(isObsoleteCacheKey(buildTrackCacheKey('album:v3', 'George Harrison', 'Cloud Nine', '')), true);
  assert.equal(isObsoleteCacheKey(buildTrackCacheKey('album:v4', 'George Harrison', 'Cloud Nine', '')), true);

  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { theAudioDbApiKey: '123', geminiApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('search.php?s=Avishai')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            artists: [{
              strArtist: 'Avishai Cohen',
              strBiography: 'Paragraph one of live bio.\nParagraph two with details.',
              strArtistFanart: 'https://cdn.example/fanart1.jpg',
              strArtistFanart2: 'https://cdn.example/fanart2.jpg',
              strArtistFanart3: 'https://cdn.example/fanart1.jpg',
              strArtistWideThumb: 'https://cdn.example/wide.jpg',
              strArtistLogo: 'https://cdn.example/logo.png',
              strCountry: 'Kibbutz Kabri, Israel',
              intFormedYear: '1996',
              strGenre: 'Jazz',
              strStyle: 'Contemporary Jazz'
            }]
          })
        };
      }
      if (u.includes('searchalbum.php?s=George')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            album: [{
              strAlbum: 'Cloud Nine',
              strArtist: 'George Harrison',
              intYearReleased: '1987',
              strLabel: 'Dark Horse Records',
              strGenre: 'Rock',
              strStyle: 'Pop Rock',
              strDescription: 'Overview paragraph.\nSecond overview detail.',
              strReview: 'Critical acclaim for the production.',
              strAlbumBack: 'https://cdn.example/cloud9-back.jpg',
              strAlbumCDart: 'https://cdn.example/cloud9-cd.png'
            }]
          })
        };
      }
      if (u.includes('searchalbum.php?s=DuplicateTest')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            album: [{
              strAlbum: 'SameText',
              strArtist: 'DuplicateTest',
              strDescription: 'Identical blurb.',
              strReview: 'Identical blurb.'
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 1. Live TheAudioDB strBiography (without strBiographyEN) + extra fanart/logo resolve cleanly
  const artist = await engine.fetchArtistProfile({ artist: 'Avishai Cohen', title: 'Smash', album: 'Continuo' });
  assert.ok(artist);
  assert.equal(artist.source, 'theaudiodb');
  assert.equal(artist.bio, 'Paragraph one of live bio.\nParagraph two with details.');
  assert.deepEqual(artist.fanartUrls, [
    'https://cdn.example/fanart1.jpg',
    'https://cdn.example/fanart2.jpg',
    'https://cdn.example/wide.jpg'
  ]);
  assert.equal(artist.logoUrl, 'https://cdn.example/logo.png');
  assert.equal(artist.country, 'Kibbutz Kabri, Israel');
  assert.equal(artist.formedYear, '1996');
  assert.equal(artist.style, 'Contemporary Jazz');

  // 2. Live TheAudioDB strDescription + strReview + strStyle + back/CD art resolve separately
  const album = await engine.fetchAlbumDeepDive({ artist: 'George Harrison', album: 'Cloud Nine', title: 'When We Was Fab' });
  assert.ok(album);
  assert.equal(album.source, 'theaudiodb');
  assert.equal(album.description, 'Overview paragraph.\nSecond overview detail.');
  assert.equal(album.criticReview, 'Critical acclaim for the production.');
  assert.equal(album.review, 'Overview paragraph.\nSecond overview detail.');
  assert.equal(album.style, 'Pop Rock');
  assert.equal(album.backCoverUrl, 'https://cdn.example/cloud9-back.jpg');
  assert.equal(album.cdArtUrl, 'https://cdn.example/cloud9-cd.png');

  // Identical strReview is deduplicated cleanly
  const dupAlbum = await engine.fetchAlbumDeepDive({ artist: 'DuplicateTest', album: 'SameText', title: 'Track' });
  assert.equal(dupAlbum.description, 'Identical blurb.');
  assert.equal(dupAlbum.criticReview, '');

  // 3. UI renders split paragraphs, respects omitted artist chips, and renders separate Album Review card + style pill when present
  const UI = require('../js/ui.js');
  function createFakeEl(tagName) {
    return {
      tagName: String(tagName || 'div').toUpperCase(),
      className: '',
      textContent: '',
      children: [],
      attributes: {},
      style: {},
      appendChild(child) { this.children.push(child); return child; },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      removeAttribute(k) { delete this.attributes[k]; },
      addEventListener() {},
      removeChild(c) {
        const idx = this.children.indexOf(c);
        if (idx >= 0) this.children.splice(idx, 1);
      },
      get firstChild() { return this.children[0] || null; }
    };
  }
  function findAll(rootNode, pred) {
    const out = [];
    if (!rootNode) return out;
    if (pred(rootNode)) out.push(rootNode);
    for (const c of (rootNode.children || [])) {
      out.push(...findAll(c, pred));
    }
    return out;
  }

  const prevDoc = global.document;
  global.document = {
    createElement: (tag) => createFakeEl(tag),
    getElementById: () => null
  };
  try {
    const artistPanel = createFakeEl('div');
    UI._renderArtistView(artistPanel, artist);
    const artistPills = findAll(artistPanel, (n) => n.className === 'meta-pill').map((n) => n.textContent);
    assert.deepEqual(artistPills, []);
    const artistParas = findAll(artistPanel, (n) => n.className === 'editorial-prose').map((n) => n.textContent);
    assert.deepEqual(artistParas, ['Paragraph one of live bio.', 'Paragraph two with details.']);

    const albumPanel = createFakeEl('div');
    UI._renderAlbumView(albumPanel, album);
    const albumPills = findAll(albumPanel, (n) => n.className === 'meta-pill').map((n) => n.textContent);
    assert.deepEqual(albumPills, ['1987', 'Dark Horse Records', 'Rock', 'Pop Rock']);
    const reviewCards = findAll(albumPanel, (n) => n.className === 'album-review-card');
    assert.equal(reviewCards.length, 1);
    const overviewParas = findAll(albumPanel, (n) => n.className === 'editorial-prose' && !reviewCards[0].children.includes(n)).map((n) => n.textContent);
    const reviewParas = findAll(reviewCards[0], (n) => n.className === 'editorial-prose').map((n) => n.textContent);
    assert.deepEqual(overviewParas, ['Overview paragraph.', 'Second overview detail.']);
    assert.deepEqual(reviewParas, ['Critical acclaim for the production.']);
  } finally {
    global.document = prevDoc;
  }
});

test('Gemini relaxed JSON (unquoted keys) parses for Stories and Credits resolve across MusicBrainz title variants & Wikipedia disambiguation', async () => {
  // 1. Direct unit check of parseJsonSafely with unquoted keys, apostrophes, colons inside strings, and trailing commas
  const relaxed = `[
    {
      title: "The Ultimate Matchday Anthem",
      category: "History",
      body: "Note: Mark Knopfler's guitar theme plays at St James' Park.",
      confidence: "high",
      sourceHint: "Wikipedia",
    },
  ]`;
  const parsedRelaxed = parseJsonSafely(relaxed);
  assert.ok(Array.isArray(parsedRelaxed));
  assert.equal(parsedRelaxed.length, 1);
  assert.equal(parsedRelaxed[0].title, 'The Ultimate Matchday Anthem');
  assert.equal(parsedRelaxed[0].body, "Note: Mark Knopfler's guitar theme plays at St James' Park.");

  // 2. End-to-end anecdotes + Wikipedia disambiguation credits + MusicBrainz subtitle/base fallback
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'gem-key', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const mbQueries = [];
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('generativelanguage.googleapis.com')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: '[\n  {\n    title: "The Ultimate Matchday Anthem",\n    category: "History",\n    body: "Mark Knopfler\'s theme echoes before kick-off.",\n    confidence: "high",\n    sourceHint: "Wikipedia"\n  },\n  {\n    title: "From Silver Screen to Six-String",\n    category: "Behind the Scenes",\n    body: "Composed for the 1983 film Local Hero.",\n    confidence: "high",\n    sourceHint: "album liner notes"\n  }\n]'
                }]
              },
              finishReason: 'STOP'
            }]
          })
        };
      }
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('action=query')) {
        const parsedUrl = new URL(u);
        const titlesParam = parsedUrl.searchParams.get('titles') || '';
        if (titlesParam.includes('Going Home: Theme of the Local Hero')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              query: {
                pages: {
                  '999': {
                    pageid: 999,
                    title: 'Going Home: Theme of the Local Hero',
                    revisions: [{
                      slots: {
                        main: {
                          '*': '{{Infobox song\n| name = Going Home: Theme of the Local Hero\n| artist = [[Mark Knopfler]]\n| writer = [[Mark Knopfler]]\n| producer = [[Mark Knopfler]]\n}}\n==Personnel==\n* [[Mark Knopfler]] – guitar\n* [[Michael Brecker]] – saxophone'
                        }
                      }
                    }]
                  }
                }
              }
            })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: {
              redirects: [{ from: 'Going Home (song)', to: 'Going Home' }],
              pages: {
                '13656684': {
                  pageid: 13656684,
                  title: 'Going Home',
                  revisions: [{
                    slots: {
                      main: {
                        '*': "'''Going Home''' may refer to:\n===Songs===\n* \"[[Going Home: Theme of the Local Hero]]\", a 1983 instrumental track by Mark Knopfler from the soundtrack to the film ''Local Hero''\n{{Disambiguation}}"
                      }
                    }
                  }]
                }
              }
            }
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/release-group')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ 'release-groups': [] }) };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/?query=')) {
        const q = new URL(u).searchParams.get('query') || '';
        mbQueries.push(q);
        if (q.includes('Theme From Local Hero') && !q.includes('Extended')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              recordings: [{ id: 'mb-rec-lh', score: 95, title: 'Going Home (Theme from Local Hero)', length: 300000 }]
            })
          };
        }
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ recordings: [] }) };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/mb-rec-lh')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            id: 'mb-rec-lh',
            title: 'Going Home (Theme from Local Hero)',
            relations: [{ 'target-type': 'artist', type: 'instrument', attributes: ['guitar'], artist: { name: 'Mark Knopfler' } }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const track = {
    title: 'Going Home (Theme From Local Hero / Extended)',
    artist: 'Mark Knopfler',
    album: 'Going Home (Theme From Local Hero / Extended)',
    duration: 590
  };

  // Stories parse cleanly even when Gemini emits unquoted object keys
  const stories = await engine.fetchAnecdotes(track);
  assert.ok(stories);
  assert.equal(stories.source, 'gemini');
  assert.equal(stories.items.length, 2);
  assert.equal(stories.items[0].title, 'The Ultimate Matchday Anthem');

  // 2a. MusicBrainz falls back cleanly from "(Theme From Local Hero / Extended)" to "(Theme From Local Hero)" when Wikipedia has no match
  const mbOnlyCache = new TTLIndexedDBCache({ indexedDB: null });
  await mbOnlyCache.init();
  const mbOnlyEngine = new MetadataEngine({
    cache: mbOnlyCache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/')) {
        return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
      }
      return engine.fetchFn(url);
    }
  });
  const mbCredits = await mbOnlyEngine.fetchCredits(track);
  assert.ok(mbCredits);
  assert.equal(mbCredits.source, 'musicbrainz');
  assert.equal(mbCredits.performers[0].name, 'Mark Knopfler');
  assert.ok(mbQueries.some((q) => q.includes('Theme From Local Hero') && !q.includes('Extended')));

  // 2b. Wikipedia follows Going Home -> [[Going Home: Theme of the Local Hero]] from disambiguation page
  const wikiCredits = await engine.fetchCredits(track);
  assert.ok(wikiCredits);
  assert.equal(wikiCredits.source, 'wikipedia');
  assert.ok(wikiCredits.songwriting.some((c) => c.name === 'Mark Knopfler'));
  assert.ok(wikiCredits.performers.some((c) => c.name === 'Michael Brecker'));
});

test('AlbumSessionTracker: Tier A bidirectional /Playlist scan (including last tracks), stale queue rejection, Tier B sequential fallback, anti-false-positive guards & DebugLogger decisions', () => {
  const { AlbumSessionTracker } = require('../js/album-session.js');
  const { TrackDebugLogger } = DebugLogger;
  const logger = new TrackDebugLogger();
  const tracker = new AlbumSessionTracker({ logger });

  // 1. Tier A works even on the LAST track of an album (bidirectional contiguous scan)
  const t10 = { title: 'Track 10', artist: 'Avishai Cohen', album: 'Continuo', totlen: 280, song: 9, service: 'LocalMusic', canMovePlayback: true };
  logger.startTrack('track 10::avishai cohen::continuo', t10);
  tracker.onTrackChanged(t10, 1000);
  assert.equal(tracker.active, false);
  assert.equal(tracker.phase, 'pending');

  const fullAlbumPlaylist = {
    songs: Array.from({ length: 10 }, (_, idx) => ({
      id: idx,
      title: `Track ${idx + 1}`,
      artist: 'Avishai Cohen',
      album: 'Continuo'
    }))
  };
  tracker.applyPlaylistQueue(fullAlbumPlaylist, t10);
  assert.equal(tracker.active, true);
  assert.equal(tracker.tier, 'tier_a_playlist');
  assert.equal(tracker.albumTrackNumber, 10);
  assert.equal(tracker.albumTotalTracks, 10);
  assert.equal(tracker.lastPlaylistCheck.atAlbumTail, true);

  // 2. Switching to a different album resets cleanly; stale BluOS /Playlist during TIDAL Connect is rejected; Tier B confirms on meaningful play
  const tidalTrack1 = {
    title: 'Panopticom',
    artist: 'Peter Gabriel',
    album: 'i/o (Bright-Side Mix)',
    totlen: 313,
    song: 0,
    service: 'TIDAL connect',
    canMovePlayback: false
  };
  logger.startTrack('panopticom::peter gabriel::i/o', tidalTrack1);
  tracker.onTrackChanged(tidalTrack1, 2000);
  assert.equal(tracker.active, false);
  assert.equal(tracker.phase, 'pending');

  // Stale leftover local queue from a different album must be rejected
  tracker.applyPlaylistQueue({
    songs: [
      { id: 0, title: 'Old Song 1', artist: 'Other Band', album: 'Other Album' },
      { id: 1, title: 'Old Song 2', artist: 'Other Band', album: 'Other Album' },
      { id: 2, title: 'Old Song 3', artist: 'Other Band', album: 'Other Album' }
    ]
  }, tidalTrack1);
  assert.equal(tracker.active, false);
  assert.equal(tracker.lastDecision.reason, 'tier_a_rejected_stale_or_mismatched_queue');

  // Rapid skip (<45s and <40%) must NOT confirm Tier B
  const tidalTrack2 = {
    title: 'The Court',
    artist: 'Peter Gabriel',
    album: 'i/o',
    totlen: 260,
    song: 0,
    service: 'TIDAL connect',
    canMovePlayback: false
  };
  tracker.onTrackChanged(tidalTrack2, 12000); // only 10s elapsed
  assert.equal(tracker.active, false);
  assert.equal(tracker.lastDecision.reason, 'pending_rapid_skip_not_confirmed');

  // Meaningful play (>=45s) on Track 3 confirms Tier B
  tracker.updatePlaybackProgress(65);
  const tidalTrack3 = {
    title: 'Playing for Time',
    artist: 'Peter Gabriel',
    album: 'i/o (Dark-Side Mix)',
    totlen: 377,
    song: 0,
    service: 'TIDAL connect',
    canMovePlayback: false
  };
  tracker.onTrackChanged(tidalTrack3, 80000);
  assert.equal(tracker.active, true);
  assert.equal(tracker.tier, 'tier_b_sequential');
  assert.equal(tracker.lastDecision.reason, 'confirmed_tier_b_sequential');

  // Repeat-One same-track retrigger is ignored
  const snapBefore = tracker.trackIndexInSession;
  tracker.onTrackChanged(tidalTrack3, 90000);
  assert.equal(tracker.trackIndexInSession, snapBefore);
  assert.equal(tracker.lastDecision.reason, 'same_track_retriggered_ignored');

  // 3. Compilation / Greatest Hits & Single release guards
  tracker.onTrackChanged({ title: 'Help!', artist: 'The Beatles', album: 'Greatest Hits', totlen: 140 }, 100000);
  assert.equal(tracker.active, false);
  assert.equal(tracker.lastDecision.reason, 'not_album_compilation_or_greatest_hits_excluded');

  tracker.onTrackChanged({ title: 'Single Cut', artist: 'Indie Band', album: 'Single Cut', totlen: 210 }, 110000);
  tracker.applyReleaseMetadata({ primaryType: 'Single', trackCount: 2 }, { title: 'Single Cut' });
  assert.equal(tracker.phase, 'rejected_single');
  assert.equal(tracker.active, false);

  const decisions = logger.getCurrentSession().decisions.filter((d) => d.scope === 'albumSession');
  assert.ok(decisions.some((d) => d.decision === 'tier_a_rejected_stale_or_mismatched_queue'));
  assert.ok(decisions.some((d) => d.decision === 'confirmed_tier_b_sequential'));
  assert.ok(decisions.some((d) => d.decision === 'demoted_single_or_short_release'));
});

test('BluOS parsePlaylistXml & fetchPlaylistQueue parse queue songs accurately', async () => {
  const playlistXml = [
    '<playlist name="Queue" modified="0" length="3" id="42">',
    '  <song id="0" service="LocalMusic"><title>Airbag</title><art>Radiohead</art><alb>OK Computer</alb><fn>01.flac</fn></song>',
    '  <song id="1" service="LocalMusic"><title>Paranoid Android</title><art>Radiohead</art><alb>OK Computer</alb><fn>02.flac</fn></song>',
    '  <song id="2" service="LocalMusic"><title>Subterranean Homesick Alien</title><art>Radiohead</art><alb>OK Computer</alb><fn>03.flac</fn></song>',
    '</playlist>'
  ].join('');
  const parsed = parsePlaylistXml(playlistXml);
  assert.ok(parsed);
  assert.equal(parsed.length, 3);
  assert.equal(parsed.songs[1].title, 'Paranoid Android');
  assert.equal(parsed.songs[1].artist, 'Radiohead');
  assert.equal(parsed.songs[1].album, 'OK Computer');

  const ctrl = new BluOSController({
    getSettings: () => ({ bluos: { ip: '192.168.1.99', port: 11000 }, demo: { enabled: false } }),
    fetchFn: async (url) => {
      assert.ok(String(url).endsWith('/Playlist'));
      return { ok: true, status: 200, text: async () => playlistXml };
    }
  });
  const fetched = await ctrl.fetchPlaylistQueue();
  assert.ok(fetched);
  assert.equal(fetched.songs.length, 3);
});

test('MetadataEngine fetchAnecdotes: pure canonical cache, No-Repeat retry on cache exhaustion, and original-story fallback (no hidden tab)', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-gem-key', geminiModel: 'gemini-3.5-flash-lite', theAudioDbApiKey: '' },
    ui: { storiesDebug: false }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let capturedPrompts = [];
  let geminiCallMode = 'initial_two';
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, opts) => {
      const u = String(url);
      if (u.includes('generativelanguage.googleapis.com')) {
        const body = JSON.parse(opts.body);
        capturedPrompts.push(body.contents[0].parts[0].text);
        let payload;
        if (geminiCallMode === 'initial_two') {
          payload = [
            { title: 'Nilento Studio Acoustics', category: 'Studio Craft', body: 'Recorded at Nilento Studio in Gothenburg with Lars Nilsson.', confidence: 'high', sourceHint: 'Wikipedia' },
            { title: 'The Oud Intro on Smash', category: 'Songwriting', body: 'Avishai Cohen introduces an unexpected fretless bass ostinato.', confidence: 'high', sourceHint: 'album liner notes' }
          ];
        } else if (geminiCallMode === 'retry_fresh') {
          payload = [
            { title: 'Mark Guiliana Poly-Rhythm Shift', category: 'Studio Craft', body: 'Drummer Mark Guiliana shifts from a 7/8 pulse into straight swing mid-chorus.', confidence: 'high', sourceHint: 'artist interview' }
          ];
        } else {
          payload = [];
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{ text: JSON.stringify(payload) }]
              }
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const albumSessionCtx = {
    active: true,
    trackIndexInSession: 3,
    seenStoryTopics: [
      { title: 'Nilento Studio Acoustics', category: 'Studio Craft', keywords: ['nilento', 'studio', 'acoustics', 'gothenburg'] }
    ]
  };

  // 1. Fresh AI call with seenStoryTopics injects No-Repeat instructions, filters seen topic, and DOES NOT pollute canonical 7-day cache
  const sessionRes = await engine.fetchAnecdotes(
    { title: 'Smash', artist: 'Avishai Cohen', album: 'Continuo' },
    undefined,
    { albumSession: albumSessionCtx }
  );
  assert.ok(capturedPrompts.some((p) => p.includes('STRICT No-Repeat Rule') && p.includes('Nilento Studio Acoustics')));
  assert.ok(sessionRes);
  assert.equal(sessionRes.items.length, 1);
  assert.equal(sessionRes.items[0].title, 'The Oud Intro on Smash');

  const cacheKey = buildVersionedCacheKey('anecdotesAi', 'gemini-helium', 'Avishai Cohen', 'Continuo', 'Smash');
  assert.equal(await cache.get(cacheKey), null, 'Session-narrowed anecdotes must not overwrite canonical track cache');

  // 2. Canonical standalone fetch (empty seenStoryTopics) populates the pure canonical cache with all valid items
  const canonicalRes = await engine.fetchAnecdotes(
    { title: 'Smash', artist: 'Avishai Cohen', album: 'Continuo' },
    undefined,
    { albumSession: { active: false, seenStoryTopics: [] } }
  );
  assert.equal(canonicalRes.items.length, 2);
  const storedCanonical = await cache.get(cacheKey);
  assert.ok(storedCanonical && storedCanonical.items.length === 2);

  // 3. Cache hit where ALL cached topics were already seen triggers a fresh Gemini retry with No-Repeat without overwriting canonical cache
  geminiCallMode = 'retry_fresh';
  const allSeenCtx = {
    active: true,
    trackIndexInSession: 4,
    seenStoryTopics: [
      { title: 'Nilento Studio Acoustics', category: 'Studio Craft', keywords: ['nilento', 'studio', 'acoustics'] },
      { title: 'The Oud Intro on Smash', category: 'Songwriting', keywords: ['oud', 'intro', 'smash'] }
    ]
  };
  const retriedRes = await engine.fetchAnecdotes(
    { title: 'Smash', artist: 'Avishai Cohen', album: 'Continuo' },
    undefined,
    { albumSession: allSeenCtx }
  );
  assert.ok(retriedRes);
  assert.equal(retriedRes.items.length, 1);
  assert.equal(retriedRes.items[0].title, 'Mark Guiliana Poly-Rhythm Shift');
  assert.equal((await cache.get(cacheKey)).items.length, 2, 'Canonical cache must stay intact after retry');

  // 4. If Gemini retry returns 0 new stories, fall back to original cached stories (never hide the tab)
  geminiCallMode = 'retry_empty';
  const fallbackRes = await engine.fetchAnecdotes(
    { title: 'Smash', artist: 'Avishai Cohen', album: 'Continuo' },
    undefined,
    { albumSession: allSeenCtx }
  );
  assert.ok(fallbackRes);
  assert.equal(fallbackRes.items.length, 2);
  assert.equal(fallbackRes.fallbackRepeatedSeen, true);
});

test('Shared Stories+Whispers two-call split (album batch cached once, track-first priority, credits context, quality gate) & short TADB enrichment', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-gem', geminiModel: 'gemini-3.5-flash-lite', theAudioDbApiKey: 'test-tadb' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let albumStoryGeminiCalls = 0;
  let trackStoryGeminiCalls = 0;
  const capturedTrackPrompts = [];

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = decodeURIComponent(String(url));
      if (u.includes('search.php?s=Stub Artist')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            artists: [{ strArtist: 'Stub Artist', strBiographyEN: 'Short stub bio.', strArtistFanart: 'https://cdn.example/fan.jpg' }]
          })
        };
      }
      if (u.includes('searchalbum.php?s=Stub Artist')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            album: [{ strAlbum: 'Stub Album', strArtist: 'Stub Artist', strDescriptionEN: 'Brief album blurb.', strAlbumBack: 'https://cdn.example/back.jpg' }]
          })
        };
      }
      if (u.includes('/page/summary/Stub_Artist')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Stub Artist',
            type: 'standard',
            extract: 'Stub Artist is a pioneering experimental jazz band formed in Tel Aviv in 2004, celebrated for blending acoustic bass grooves with microtonal phrasing and live tape loops.'
          })
        };
      }
      if (u.includes('/page/summary/Stub_Album')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Stub Album',
            type: 'standard',
            extract: 'Stub Album is the 2008 studio album by Stub Artist, recorded live to two-inch analog tape across four midnight sessions with guest string players.'
          })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const prompt = JSON.parse(init.body).contents[0].parts[0].text;
        if (prompt.includes('Summarize the album')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Stub Album was recorded live to two-inch analog tape across four midnight sessions in 2008.' }] } }]
            })
          };
        }
        if (prompt.includes('about the album "')) {
          albumStoryGeminiCalls += 1;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              candidates: [{
                content: {
                  parts: [{
                    text: JSON.stringify([
                      { title: 'Midnight Tape Sessions', category: 'Studio Craft', body: 'All rhythm beds were tracked live to two-inch tape without headphones.', scope: 'album', confidence: 'high', sourceHint: 'Wikipedia' },
                      { title: 'Tel Aviv Roots', category: 'History', body: 'The trio honed the arrangements in small Tel Aviv jazz clubs before entering the studio.', scope: 'artist', confidence: 'high', sourceHint: 'interview' }
                    ])
                  }]
                }
              }]
            })
          };
        }
        trackStoryGeminiCalls += 1;
        capturedTrackPrompts.push(prompt);
        const songPayload = prompt.includes('"Track Two"')
          ? [
              { title: 'Cliché Filler Rejected', category: 'History', body: 'This timeless classic is an essential listening standout track for fans everywhere.', scope: 'track', confidence: 'high', sourceHint: 'review' },
              { title: 'Track Two Bowing Technique', category: 'Studio Craft', body: 'Bassist Dana used a rosin-heavy German bow to mimic a cello drone through the bridge.', scope: 'track', confidence: 'high', sourceHint: 'liner notes' }
            ]
          : [
              { title: 'Track One Odd Meter', category: 'Songwriting', body: 'Built around an 11/8 rhythmic cycle inspired by Balkan brass dances.', scope: 'track', confidence: 'high', sourceHint: 'interview' }
            ];
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(songPayload) }] } }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 1. Short TheAudioDB blurbs (<120 chars) are enriched by Wikipedia while preserving TADB art
  const enrichedArtist = await engine.fetchArtistProfile({ artist: 'Stub Artist', title: 'Track One', album: 'Stub Album' });
  assert.equal(enrichedArtist.source, 'theaudiodb+wikipedia');
  assert.ok(enrichedArtist.bio.includes('pioneering experimental jazz band'));
  assert.equal(enrichedArtist.fanartUrl, 'https://cdn.example/fan.jpg');

  const enrichedAlbum = await engine.fetchAlbumDeepDive({ artist: 'Stub Artist', title: 'Track One', album: 'Stub Album' });
  assert.equal(enrichedAlbum.source, 'gemini');
  assert.ok(enrichedAlbum.review.includes('two-inch analog tape'));
  assert.equal(enrichedAlbum.backCoverUrl, 'https://cdn.example/back.jpg');

  // 2. Two-call split: Track 1 generates album batch once + track stories with verified credits, merged track-first
  const t1Stories = await engine.fetchAnecdotes(
    { title: 'Track One', artist: 'Stub Artist', album: 'Stub Album' },
    undefined,
    {
      creditsPromise: Promise.resolve({
        songwriting: [{ name: 'Dana Bass' }],
        production: [{ name: 'Avi Producer' }],
        performers: [{ name: 'Stub Artist' }]
      })
    }
  );
  assert.equal(albumStoryGeminiCalls, 1);
  assert.equal(trackStoryGeminiCalls, 1);
  assert.ok(capturedTrackPrompts[0].includes('Verified Track Credits: Songwriting: Dana Bass | Production: Avi Producer'));
  assert.ok(capturedTrackPrompts[0].includes('Midnight Tape Sessions (already covered in album stories)'));
  assert.equal(t1Stories.items[0].title, 'Track One Odd Meter', 'Track story must be prioritized first');
  assert.equal(t1Stories.items[0].scope, 'track');
  assert.equal(t1Stories.items[1].title, 'Midnight Tape Sessions');
  assert.equal(t1Stories.items[1].scope, 'album');

  // 3. Track 2 reuses cached album batch (0 extra album Gemini calls), rejects cliché filler via shared gate, and excludes seen album card
  const t2Stories = await engine.fetchAnecdotes(
    { title: 'Track Two', artist: 'Stub Artist', album: 'Stub Album' },
    undefined,
    {
      albumSession: {
        active: true,
        trackIndexInSession: 2,
        seenStoryTopics: [
          { title: 'Midnight Tape Sessions', category: 'Studio Craft', keywords: ['midnight', 'tape', 'sessions', 'headphones'] }
        ]
      }
    }
  );
  assert.equal(albumStoryGeminiCalls, 1, 'Album stories batch must be cached and NOT regenerated for Track 2');
  assert.equal(trackStoryGeminiCalls, 2);
  assert.equal(t2Stories.items.some((it) => it.title === 'Cliché Filler Rejected'), false, 'Shared quality gate must reject cliché filler in Stories');
  assert.equal(t2Stories.items[0].title, 'Track Two Bowing Technique');
  assert.equal(t2Stories.items[1].title, 'Tel Aviv Roots', 'Second unseen album/artist story fills remaining slot');
});

test('Track Wikipedia search title-match guard & Whispers album-story isolation + credits-only 0-to-3 prompt', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-gem', geminiModel: 'gemini-3.5-flash-lite', theAudioDbApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let capturedWhisperTrackPrompt = '';
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = decodeURIComponent(String(url));
      if (u.includes('w/api.php') && u.includes('list=search')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: {
              search: [
                { title: 'Coat of Many Colors' },
                { title: 'Coat of Many Colors (song)' }
              ]
            }
          })
        };
      }
      if (u.includes('/page/summary/Coat_of_Many_Colors_(song)')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Coat of Many Colors (song)',
            type: 'standard',
            extract: '"Coat of Many Colors" is a song written and recorded by Dolly Parton.'
          })
        };
      }
      if (u.includes('/page/summary/Coat_of_Many_Colors')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Coat of Many Colors',
            type: 'standard',
            extract: 'Coat of Many Colors is the eighth solo studio album by Dolly Parton.'
          })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const prompt = JSON.parse(init.body).contents[0].parts[0].text;
        if (prompt.includes('ambient screen whispers') && prompt.includes('specifically about the song')) {
          capturedWhisperTrackPrompt = prompt;
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: '[]' }] } }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 1. Track search must reject "Coat of Many Colors (song)" and album page when looking up "She Never Met A Man (She Didn't Like)"
  const wrongSong = await engine._searchTrackWikipediaSummary(
    "She Never Met A Man (She Didn't Like)",
    'Dolly Parton',
    'Coat Of Many Colors'
  );
  assert.equal(wrongSong, null);

  // 2. Whispers must NOT treat scope='album' stories as Resolved Track Stories, and credits-only prompts must allow 0 to 3
  const whispersRes = await engine.fetchShowcaseWhispers(
    { title: "She Never Met A Man (She Didn't Like)", artist: 'Dolly Parton', album: 'Coat Of Many Colors' },
    {
      albumBatch: [{ text: 'Dolly Parton wrote seven of the ten tracks herself on her 1971 breakthrough album.', scope: 'album' }],
      anecdotes: {
        source: 'gemini',
        items: [
          { title: 'Album Only Story', category: 'History', body: 'Written on a dry cleaning receipt on the tour bus for the title track.', scope: 'album' }
        ]
      },
      credits: {
        production: [{ name: 'Bob Ferguson' }],
        performers: [{ name: 'David Briggs' }]
      },
      albumSession: { active: true, seenStoryTopics: [], seenWhisperTopics: [] }
    }
  );
  assert.equal(capturedWhisperTrackPrompt.includes('Album Only Story'), false, 'Album-scoped stories must not leak into Resolved Track Stories');
  assert.equal(capturedWhisperTrackPrompt.includes('Resolved Track Stories:'), false);
  assert.ok(capturedWhisperTrackPrompt.includes('Generate 0 to 3'), 'Credits-only track whisper prompt must allow 0 items instead of forcing 1 to 3');
  assert.equal(whispersRes.trackItems.length, 0);
});

test('AlbumSessionTracker & AppController: view-only per-card seen tracking and upgraded topic similarity', async () => {
  const { AlbumSessionTracker, filterUnseenStories } = require('../js/album-session.js');
  const { AppController } = require('../js/app.js');

  // 1. Upgraded topic similarity: full body indexing (>120 chars), artist/album & boilerplate exclusion, inflection matching
  const tracker = new AlbumSessionTracker();
  tracker.onTrackChanged({ title: 'Track 1', artist: 'Avishai Cohen', album: 'Continuo', totlen: 200 }, 1000);
  tracker.updatePlaybackProgress(90);
  tracker.onTrackChanged({ title: 'Track 2', artist: 'Avishai Cohen', album: 'Continuo', totlen: 200 }, 100000);

  const longIntro = 'Avishai Cohen recorded this track at Nilento Studio in Sweden during the late autumn sessions. '.repeat(2);
  tracker.recordSeenStories('track 1::avishai cohen::continuo', [
    {
      title: 'Lars Nilsson Tape Machine Trick',
      category: 'Studio Craft',
      body: longIntro + 'Engineer Lars Nilsson purposefully overdriven the Studer analog tape reels to create warm harmonic saturation.'
    }
  ]);

  // Same topic mentioned via body words past char 120 + inflectional forms ("reel", "overdriving") -> caught!
  // Distinct topic sharing only artist/album + studio boilerplate + Lars Nilsson -> NOT false-positived!
  const simCheck = filterUnseenStories([
    {
      title: 'Warm Saturation on Analog Reels',
      body: 'Lars Nilsson pushed the Studer analog tape reel into harmonic saturation by overdriving the input stage.'
    },
    {
      title: 'Shai Maestro Upright Piano Voicing',
      body: 'Avishai Cohen recorded Continuo with Lars Nilsson in the studio, featuring Shai Maestro playing an intimate upright piano solo.'
    }
  ], tracker.getPromptContext().seenStoryTopics, { artist: 'Avishai Cohen', album: 'Continuo' });

  assert.equal(simCheck.filtered.length, 1);
  assert.equal(simCheck.filtered[0].title, 'Warm Saturation on Analog Reels');
  assert.equal(simCheck.kept.length, 1);
  assert.equal(simCheck.kept[0].title, 'Shai Maestro Upright Piano Voicing');

  // 2. AppController records stories ONLY when the Track Stories view is visible (outside Showcase) and per actually-shown card
  const prevDoc = global.document;
  global.document = {
    body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, setAttribute() {} },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  let activeCardIdx = 0;
  const prevUi = global.BluOSTV && global.BluOSTV.UI;
  if (!global.BluOSTV) global.BluOSTV = {};
  global.BluOSTV.UI = {
    renderAllViews() {},
    renderStageNavigation() {},
    switchStageView(_id, opts) { if (opts && typeof opts.onAfterDomUpdate === 'function') opts.onAfterDomUpdate(); },
    setShowcaseMode() {},
    setShowcaseOledDimmed() {},
    setShowcaseHorizontalPan() {},
    setShowcaseProgressDrift() {},
    renderAlbumSessionBadge() {},
    setProgressPauseDimmed() {},
    setCyclePausedState() {},
    recenterActiveLyric() {},
    highlightLyricLine() {},
    renderNowPlaying() {},
    updateClock() {},
    setPixelOrbitOffset() {},
    setOledMirrored() {},
    setScreensaverActive() {},
    isSettingsOpen: () => false,
    getActiveAnecdoteCardIndex: () => activeCardIdx,
    selectAnecdoteCard(idx) { activeCardIdx = idx; return idx; },
    getAnecdoteCardCount: () => 2
  };
  try {
    const ctrl = new AppController();
    ctrl.albumSessionTracker = new AlbumSessionTracker();
    ctrl.albumSessionTracker.onTrackChanged({ title: 'Smash', artist: 'Avishai Cohen', album: 'Continuo', totlen: 220 }, 1000);
    ctrl.state.currentTrackKey = 'smash::avishai cohen::continuo';
    ctrl.state.settings = { ui: { viewMode: 'showcase', enabledViews: { lyrics: true, anecdotes: true } } };
    ctrl.state.userLockedShowcase = true;

    const twoStories = {
      source: 'gemini',
      items: [
        { title: 'Card Zero Story', category: 'History', body: 'First story body about the upright bass ostinato.' },
        { title: 'Card One Story', category: 'Studio Craft', body: 'Second story body about the odd-meter drum groove.' }
      ]
    };

    // Showcase mode: fetching anecdotes must NOT record any seen story
    ctrl.state.currentMetadata = {
      track: { title: 'Smash', artist: 'Avishai Cohen', album: 'Continuo' },
      lyrics: { plainLyrics: 'Some lyrics' },
      anecdotes: twoStories
    };
    ctrl._applyMetadataSection('anecdotes', twoStories);
    assert.equal(ctrl.albumSessionTracker.seenStoryTopics.length, 0, 'Showcase mode must not mark Track Stories as seen');

    // Switch out of Showcase onto Lyrics: still 0 seen stories
    ctrl.state.userLockedShowcase = false;
    ctrl.state.currentViewId = 'lyrics';
    ctrl._updateEffectiveMode();
    assert.equal(ctrl.albumSessionTracker.seenStoryTopics.length, 0, 'Viewing Lyrics must not mark Track Stories as seen');

    // Switch to Track Stories tab: only Card 0 is recorded, NOT Card 1 yet
    ctrl.selectViewById('anecdotes', { manual: true });
    assert.equal(ctrl.albumSessionTracker.seenStoryTopics.length, 1);
    assert.equal(ctrl.albumSessionTracker.seenStoryTopics[0].title, 'Card Zero Story');

    // Step carousel to Card 1: now Card 1 is recorded too
    ctrl.selectAnecdoteCard(1, { manual: true });
    assert.equal(ctrl.albumSessionTracker.seenStoryTopics.length, 2);
    assert.equal(ctrl.albumSessionTracker.seenStoryTopics[1].title, 'Card One Story');
  } finally {
    global.BluOSTV.UI = prevUi;
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('UI 1-Card Spotlight Carousel & AppController Smart View-Cycle Priority + albumSession Debug Log', async () => {
  const UI = require('../js/ui.js');
  const { AppController } = require('../js/app.js');
  const prevDoc = global.document;

  function makeFakeNode(tag) {
    return {
      tagName: tag,
      className: '',
      textContent: '',
      children: [],
      attrs: Object.create(null),
      hidden: false,
      scrollTop: 0,
      setAttribute(k, v) { this.attrs[k] = v; },
      appendChild(ch) { this.children.push(ch); return ch; }
    };
  }

  const badgeEl = {
    hidden: true,
    attrs: Object.create(null),
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; }
  };
  const badgeTextEl = { textContent: '' };

  global.document = {
    createElement(tag) { return makeFakeNode(tag); },
    getElementById(id) {
      if (id === 'album-mode-badge') return badgeEl;
      if (id === 'album-mode-text') return badgeTextEl;
      return null;
    },
    querySelectorAll() { return []; }
  };

  try {
    // 0. Top-bar Album Mode badge visibility, vinyl icon in HTML, and Tier A/B label states
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    assert.ok(indexHtml.includes('id="album-mode-badge"'));
    assert.ok(indexHtml.includes('class="album-mode-icon"'));
    UI.renderAlbumSessionBadge({ active: false, tier: 'none' });
    assert.equal(badgeEl.hidden, true);
    UI.renderAlbumSessionBadge({ active: true, tier: 'tier_b_sequential', trackIndexInSession: 2, lastDecision: { reason: 'confirmed_tier_b_sequential' } });
    assert.equal(badgeEl.hidden, false);
    assert.equal(badgeTextEl.textContent, '#2');
    assert.equal(badgeEl.attrs['data-tier'], 'tier_b_sequential');
    UI.renderAlbumSessionBadge({ active: true, tier: 'tier_a_playlist', albumTrackNumber: 4, albumTotalTracks: 10, trackIndexInSession: 4, lastDecision: { reason: 'confirmed_tier_a_playlist' } });
    assert.equal(badgeTextEl.textContent, '4/10');
    assert.equal(badgeEl.attrs['data-tier'], 'tier_a_playlist');
    // 1. UI 1-card Spotlight Carousel renders card 0 visible, hides cards 1..N, and steps cleanly
    const panel = makeFakeNode('section');
    UI._renderAnecdotesView(panel, {
      items: [
        { title: 'First Story', category: 'History', body: 'Body 1' },
        { title: 'Second Story', category: 'Studio Craft', body: 'Body 2' },
        { title: 'Third Story', category: 'Songwriting', body: 'Body 3' }
      ]
    });
    const grid = panel.children.find((c) => c.className === 'anecdotes-grid');
    assert.ok(grid);
    assert.equal(grid.children[0].hidden, false);
    assert.equal(grid.children[1].hidden, true);
    assert.equal(grid.children[2].hidden, true);
    const footer = panel.children.find((c) => c.className === 'stories-carousel-footer');
    assert.ok(footer);
    assert.equal(UI.getAnecdoteCardCount(), 3);
    assert.equal(UI.getActiveAnecdoteCardIndex(), 0);
    UI.stepAnecdoteCard(1);
    assert.equal(UI.getActiveAnecdoteCardIndex(), 1);
    assert.equal(grid.children[0].hidden, true);
    assert.equal(grid.children[1].hidden, false);

    // 2. AppController Smart View-Cycle Priority skips unchanged album views on odd passes & logs albumSession in sendDebugLog
    const ctrl = new AppController();
    ctrl.albumSessionTracker.onTrackChanged({ title: 'Track 1', artist: 'Band', album: 'Record', totlen: 200 }, 1000);
    ctrl.albumSessionTracker.updatePlaybackProgress(90);
    ctrl.albumSessionTracker.onTrackChanged({ title: 'Track 2', artist: 'Band', album: 'Record', totlen: 200 }, 100000);
    assert.equal(ctrl.albumSessionTracker.active, true);
    assert.equal(ctrl.albumSessionTracker.trackIndexInSession, 2);

    ctrl.state.availableViews = [
      { id: 'anecdotes', type: 'anecdotes', title: 'Track Stories' },
      { id: 'artist', type: 'artist', title: 'Artist Profile' },
      { id: 'credits', type: 'credits', title: 'Credits & Personnel' },
      { id: 'related', type: 'related', title: 'Related Music' }
    ];
    ctrl.state.currentViewId = 'anecdotes';
    ctrl.state.viewCyclePassCount = 1; // Odd pass -> static views ('artist', 'related') skipped on auto-cycle

    ctrl.stepView(1, { manual: false });
    assert.equal(ctrl.state.currentViewId, 'credits'); // Skipped 'artist'

    // Manual stepping NEVER skips views
    ctrl.stepView(-1, { manual: true });
    assert.equal(ctrl.state.currentViewId, 'artist');

    let sentPayload = null;
    const logRes = await ctrl.sendDebugLog({
      fetchFn: async (_url, opts) => {
        sentPayload = JSON.parse(opts.body);
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
      }
    });
    assert.equal(logRes.ok, true);
    assert.ok(sentPayload.currentState.albumSession);
    assert.equal(sentPayload.currentState.albumSession.active, true);
    assert.equal(sentPayload.currentState.albumSession.tier, 'tier_b_sequential');
    assert.equal(sentPayload.currentState.albumSession.lastDecision.reason, 'confirmed_tier_b_sequential');
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});


test('MetadataEngine fetchGallery: aggregates TADB extras, Cover Art Archive release scans, and Wikimedia photos with hygiene filtering, cache v1, and DebugLogger tracing', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: '', listenbrainzToken: '', theAudioDbApiKey: '123' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('everything::radiohead::kid a', { title: 'Everything', artist: 'Radiohead', album: 'Kid A' });

  const engine = new MetadataEngine({
    cache,
    logger,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org/ws/2/release?release-group=rg-kida')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            releases: [{ id: 'rel-kida-official', status: 'Official', title: 'Kid A' }]
          })
        };
      }
      if (u.includes('coverartarchive.org/release/rel-kida-official')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            images: [
              { approved: true, types: ['Front'], image: 'http://coverartarchive.org/release/rel-kida-official/1.jpg', thumbnails: { '1200': 'http://coverartarchive.org/release/rel-kida-official/1-1200.jpg' } },
              { approved: true, types: ['Back', 'Spine', 'Other'], comment: 'Tracklist Back', image: 'http://coverartarchive.org/release/rel-kida-official/2.jpg', thumbnails: { '1200': 'http://coverartarchive.org/release/rel-kida-official/2-1200.jpg' } },
              { approved: true, types: ['Booklet'], comment: 'Liner Page 1', image: 'http://coverartarchive.org/release/rel-kida-official/3.jpg', thumbnails: { '500': 'http://coverartarchive.org/release/rel-kida-official/3-500.jpg' } },
              { approved: true, types: ['Medium'], comment: 'Matrix', image: 'http://coverartarchive.org/release/rel-kida-official/matrix.jpg', thumbnails: { '500': 'http://coverartarchive.org/release/rel-kida-official/matrix-500.jpg' } },
              { approved: true, types: ['Matrix/Runout'], image: 'http://coverartarchive.org/release/rel-kida-official/runout.jpg', thumbnails: { '500': 'http://coverartarchive.org/release/rel-kida-official/runout-500.jpg' } },
              { approved: true, types: ['Spine'], image: 'http://coverartarchive.org/release/rel-kida-official/spine.jpg', thumbnails: { '500': 'http://coverartarchive.org/release/rel-kida-official/spine-500.jpg' } },
              { approved: false, types: ['Medium'], image: 'http://coverartarchive.org/release/rel-kida-official/4.jpg', thumbnails: { '500': 'http://coverartarchive.org/release/rel-kida-official/4-500.jpg' } }
            ]
          })
        };
      }
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('generator=images')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: {
              pages: {
                '1': { title: 'File:Commons-logo.svg', imageinfo: [{ mime: 'image/svg+xml', width: 1000, height: 1000, url: 'https://upload.wikimedia.org/commons-logo.svg' }] },
                '2': { title: 'File:Tiny_icon.png', imageinfo: [{ mime: 'image/png', width: 120, height: 120, url: 'https://upload.wikimedia.org/tiny.png' }] },
                '3': { title: 'File:Radiohead_Live_2001.jpg', imageinfo: [{ mime: 'image/jpeg', width: 1600, height: 1066, url: 'https://upload.wikimedia.org/live.jpg', thumburl: 'https://upload.wikimedia.org/1200px-live.jpg' }] }
              }
            }
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const gallery = await engine.fetchGallery(
    { title: 'Everything', artist: 'Radiohead', album: 'Kid A' },
    {
      coverArt: { url: 'https://coverartarchive.org/release/rel-kida-official/1-1200.jpg', source: 'coverartarchive', sourceLabel: 'CAA' },
      artist: {
        name: 'Radiohead',
        wikiUrl: 'https://en.wikipedia.org/wiki/Radiohead',
        fanartUrls: ['https://cdn.example/rh-fanart-1.jpg']
      },
      album: {
        title: 'Kid A',
        backCoverUrl: 'https://cdn.example/kida-back.jpg',
        cdArtUrl: 'https://cdn.example/kida-cd.png'
      },
      releaseGroupId: 'rg-kida'
    }
  );

  assert.ok(gallery && gallery.items.length >= 6);
  // Deduplicated front cover + HTTPS upgrade for CAA URLs
  const frontMatches = gallery.items.filter((it) => it.url.includes('1-1200.jpg'));
  assert.equal(frontMatches.length, 1);
  assert.ok(gallery.items.some((it) => it.url === 'https://coverartarchive.org/release/rel-kida-official/2-1200.jpg' && it.kind === 'back' && it.allowCrop === false));
  assert.ok(gallery.items.some((it) => it.kind === 'booklet' && it.allowCrop === false));
  // Unapproved CAA image & CD underside/matrix/runout/standalone spine scans excluded
  assert.equal(gallery.items.some((it) => it.url.includes('4-500.jpg')), false);
  assert.equal(gallery.items.some((it) => it.url.includes('matrix-500.jpg') || it.url.includes('runout-500.jpg') || it.url.includes('spine-500.jpg')), false);
  const caaDecision = logger.getCurrentSession().decisions.find((d) => d.scope === 'metadata.gallery' && d.decision === 'resolved' && d.detail.caaAdded === 2);
  assert.ok(caaDecision && caaDecision.detail.caaRejected === 3);
  assert.equal(isObsoleteCacheKey('gallery:v1::kula shaker::k::'), true);

  // buildAvailableViews exposes gallery when >= 1 non-front visual exists, excluding front album cover
  const built = buildAvailableViews({ gallery }, { gallery: true });
  assert.deepEqual(built.views.map((v) => v.id), ['gallery']);
  assert.equal(built.views[0].data.items.some((it) => it.kind === 'front'), false);
  const builtSingle = buildAvailableViews({ gallery: { items: [gallery.items[0]] } }, { gallery: true });
  assert.equal(builtSingle.views.length, 0);

  // When CAA/TADB yield < 5 images, Wikimedia fallback fetches & strictly filters SVG/tiny icons vs >=800px photos
  const wikiGallery = await engine.fetchGallery(
    { title: 'Live Cut', artist: 'Radiohead', album: 'Live Set' },
    {
      coverArt: { url: 'https://cdn.example/only-front.jpg', source: 'bluos' },
      artist: { name: 'Radiohead', wikiUrl: 'https://en.wikipedia.org/wiki/Radiohead' },
      skipExternalRgLookup: true
    }
  );
  assert.equal(wikiGallery.items.some((it) => it.url.includes('commons-logo')), false);
  assert.equal(wikiGallery.items.some((it) => it.url.includes('tiny.png')), false);
  assert.ok(wikiGallery.items.some((it) => it.url === 'https://upload.wikimedia.org/1200px-live.jpg' && it.source === 'wikimedia'));

  // DebugLogger recorded gallery resolution & rejection counts
  const gDecision = logger.getCurrentSession().decisions.find((d) => d.scope === 'metadata.gallery' && d.decision === 'resolved' && d.detail.wikiAdded === 1);
  assert.ok(gDecision);
  assert.equal(gDecision.detail.wikiRejected, 2);

  // Subsequent call hits cache without extra network requests
  const cachedGallery = await engine.fetchGallery(
    { title: 'Kid A', artist: 'Radiohead', album: 'Kid A' },
    { coverArt: { url: 'https://coverartarchive.org/release/rel-kida-official/1-1200.jpg' }, releaseGroupId: 'rg-kida' }
  );
  assert.equal(cachedGallery.fromCache, true);
});

test('UI Liner Gallery View & Pure Showcase Album-Only Ambient Wings Gating', async () => {
  const UI = require('../js/ui.js');
  const {
    AppController,
    SHOWCASE_WINGS_PHOTO_INITIAL_DELAY_MS,
    SHOWCASE_WHISPER_INITIAL_DELAY_MS,
    SHOWCASE_WHISPER_VISIBLE_MS
  } = require('../js/app.js');
  const prevDoc = global.document;

  // Verify Showcase & Gallery settings defaults & HTML structure
  assert.equal(Config.DEFAULT_SETTINGS.ui.showcaseAlbumRotation, true);
  assert.equal(Config.DEFAULT_SETTINGS.ui.showcaseAmbientWhisper, true);
  assert.equal(Config.DEFAULT_SETTINGS.ui.enabledViews.gallery, true);
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  ['set-showcase-album-rotation', 'set-showcase-ambient-whisper', 'set-enable-gallery', 'view-gallery']
    .forEach((id) => assert.ok(indexHtml.includes(id), `Missing ${id} in index.html`));

  function makeClassList(initial) {
    const set = new Set((initial || '').split(/\s+/).filter(Boolean));
    return {
      add(...cls) { cls.forEach((c) => set.add(c)); },
      remove(...cls) { cls.forEach((c) => set.delete(c)); },
      toggle(c, force) {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
      contains(c) { return set.has(c); }
    };
  }

  function makeFakeDomNode(tag, id, rect) {
    return {
      tagName: String(tag || 'div').toUpperCase(),
      id: id || '',
      className: '',
      classList: makeClassList(),
      textContent: '',
      children: [],
      attrs: Object.create(null),
      style: {},
      hidden: false,
      src: '',
      alt: '',
      offsetWidth: rect ? rect.width : 0,
      offsetHeight: rect ? rect.height : 0,
      parentNode: null,
      scrollTop: 0,
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] || null; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
      removeAttribute(k) { delete this.attrs[k]; },
      appendChild(ch) { ch.parentNode = this; this.children.push(ch); return ch; },
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
      get firstChild() { return this.children[0] || null; },
      getBoundingClientRect() { return rect || { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; },
      addEventListener() {}
    };
  }

  const primaryImg = makeFakeDomNode('img', 'track-artwork');
  const fallbackEl = makeFakeDomNode('div', 'track-artwork-fallback');
  const backdropEl = makeFakeDomNode('div', 'ambient-backdrop-image');
  const wingsLayer = makeFakeDomNode('div', 'showcase-wings-layer');
  const wingPhoto = makeFakeDomNode('figure', 'showcase-wing-photo');
  const wingPhotoImg = makeFakeDomNode('img', 'showcase-wing-photo-img');
  const wingWhisper = makeFakeDomNode('aside', 'showcase-wing-whisper', { left: 0, top: 0, width: 260, height: 64 });

  const byIdMap = {
    'track-artwork': primaryImg,
    'track-artwork-fallback': fallbackEl,
    'ambient-backdrop-image': backdropEl,
    'showcase-wings-layer': wingsLayer,
    'showcase-wing-photo': wingPhoto,
    'showcase-wing-photo-img': wingPhotoImg,
    'showcase-wing-whisper': wingWhisper
  };

  global.document = {
    body: { classList: makeClassList() },
    createElement(tag) { return makeFakeDomNode(tag); },
    getElementById(id) { return byIdMap[id] || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };

  try {
    // 1. Liner Gallery stage view excludes front album art (shown in Now Playing) and steps across remaining items cleanly
    const galleryPanel = makeFakeDomNode('article', 'view-gallery');
    UI._renderGalleryView(galleryPanel, {
      primaryUrl: 'https://cdn.example/front.jpg',
      items: [
        { url: 'https://cdn.example/front.jpg', kind: 'front', roleLabel: 'Front Cover', caption: 'Kid A', sourceLabel: 'CAA', allowCrop: true },
        { url: 'https://cdn.example/booklet.jpg', kind: 'booklet', roleLabel: 'Booklet', caption: 'Liner Page 1', sourceLabel: 'CAA', allowCrop: false },
        { url: 'https://cdn.example/back.jpg', kind: 'back', roleLabel: 'Back Cover', caption: 'Kid A Back', sourceLabel: 'CAA', allowCrop: false }
      ]
    });
    assert.equal(UI.getGalleryItemCount(), 2);
    assert.equal(UI.getActiveGalleryIndex(), 0);
    assert.equal(UI._galleryDom.captionText.textContent, 'Liner Page 1');
    await UI.stepGalleryItem(1, { preloadFn: async (u) => ({ ok: true, url: u, width: 1000, height: 1000 }) });
    assert.equal(UI.getActiveGalleryIndex(), 1);
    assert.equal(UI._galleryDom.captionText.textContent, 'Kid A Back');
    assert.equal(UI._galleryDom.frame.classList.contains('is-matte-contain'), true);

    // 2. AppController Pure Showcase Ambient Wings & Whisper activate ONLY during active album sessions
    const origShowWingPhoto = UI.showShowcaseWingPhoto;
    UI.showShowcaseWingPhoto = (item, opts) => origShowWingPhoto.call(UI, item, {
      ...(opts || {}),
      preloadFn: async (u) => ({ ok: true, url: u, width: 1280, height: 720 })
    });
    UI._activeWingPhotoRect = null;
    UI._activeWingWhisperRect = null;
    UI._lastWingPhotoRect = null;
    UI._lastWingWhisperRect = null;

    const ctrl = new AppController();
    ctrl.state.settings = { ...Config.DEFAULT_SETTINGS };
    ctrl.state.userLockedShowcase = true;
    ctrl.state.lastStatus = { title: 'Track 1', artist: 'Band', album: 'Record', totlen: 200 };
    ctrl.state.currentMetadata = {
      track: ctrl.state.lastStatus,
      coverArt: { url: 'https://cdn.example/front.jpg', source: 'bluos' },
      album: { year: '2000', label: 'Parlophone', genre: 'Art Rock' },
      anecdotes: { items: [{ title: 'Prophet-5 Synth', category: 'Studio Craft', body: 'Fact' }] },
      gallery: {
        sources: ['bluos', 'theaudiodb'],
        items: [
          { url: 'https://cdn.example/front.jpg', kind: 'front', allowCrop: true },
          { url: 'https://cdn.example/back.jpg', kind: 'back', allowCrop: false }
        ]
      }
    };

    // Pending (Track 1 mix/shuffle, albumSession.active === false) -> MUST NOT rotate or whisper
    ctrl.albumSessionTracker.onTrackChanged(ctrl.state.lastStatus, 1000);
    assert.equal(ctrl.albumSessionTracker.active, false);
    ctrl.state.lastShowcaseRotateAt = 1000;
    ctrl.state.lastShowcaseWhisperCycleAt = 1000;
    ctrl._syncShowcaseAlbumVisuals(1000 + SHOWCASE_WINGS_PHOTO_INITIAL_DELAY_MS + 1000);
    assert.equal(ctrl.state.showcaseGalleryIndex, 0);
    assert.equal(ctrl.state.showcaseWingPhotoVisible, false);
    assert.equal(ctrl.state.showcaseWhisperVisible, false);

    // Confirm Tier B Album Mode -> wing whisper shows at 12s for 15s, wing photo shows at 15s
    ctrl.albumSessionTracker.updatePlaybackProgress(80);
    ctrl.albumSessionTracker.onTrackChanged({ title: 'Track 2', artist: 'Band', album: 'Record', totlen: 220 }, 100000);
    assert.equal(ctrl.albumSessionTracker.active, true);
    ctrl.state.lastShowcaseRotateAt = 100000;
    ctrl.state.lastShowcaseWhisperCycleAt = 100000;
    ctrl._syncShowcaseAlbumVisuals(100000 + SHOWCASE_WHISPER_INITIAL_DELAY_MS + 500);
    assert.equal(ctrl.state.showcaseWhisperVisible, true);
    assert.equal(wingWhisper.textContent, '2000 • Parlophone');

    // Still visible after 12.5s, hides after 15s visible window
    ctrl._syncShowcaseAlbumVisuals(100000 + SHOWCASE_WHISPER_INITIAL_DELAY_MS + 500 + 12500);
    assert.equal(ctrl.state.showcaseWhisperVisible, true, 'Whisper remains visible at 12.5s');
    ctrl._syncShowcaseAlbumVisuals(100000 + SHOWCASE_WHISPER_INITIAL_DELAY_MS + 500 + SHOWCASE_WHISPER_VISIBLE_MS + 100);
    assert.equal(ctrl.state.showcaseWhisperVisible, false);

    // Wing photo shows after initial delay
    ctrl._syncShowcaseAlbumVisuals(100000 + SHOWCASE_WINGS_PHOTO_INITIAL_DELAY_MS + 500);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ctrl.state.showcaseGalleryIndex, 1);
    assert.equal(ctrl.state.showcaseWingPhotoVisible, true);

    // Exiting Showcase immediately resets gallery index & hides whisper/wings
    ctrl.state.userLockedShowcase = false;
    ctrl._syncShowcaseAlbumVisuals(200000);
    assert.equal(ctrl.state.showcaseGalleryIndex, 0);
    assert.equal(ctrl.state.showcaseWingPhotoVisible, false);
    assert.equal(ctrl.state.showcaseWhisperVisible, false);

    let sentPayload = null;
    await ctrl.sendDebugLog({
      fetchFn: async (_url, opts) => {
        sentPayload = JSON.parse(opts.body);
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
      }
    });
    assert.equal(sentPayload.currentState.currentMetadataSummary.gallerySource, 'bluos,theaudiodb');
    assert.equal(sentPayload.currentState.currentMetadataSummary.galleryCount, 2);
    UI.showShowcaseWingPhoto = origShowWingPhoto;
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});


test('Wing Whisper Discrete Fade, LG TV CSS & Cross-Track Album Gallery Continuity', async () => {
  const UI = require('../js/ui.js');
  const {
    AppController,
    SHOWCASE_WINGS_PHOTO_INITIAL_DELAY_MS,
    SHOWCASE_WINGS_PHOTO_VISIBLE_MS,
    SHOWCASE_WINGS_PHOTO_COOLDOWN_MS,
    SHOWCASE_WHISPER_INITIAL_DELAY_MS
  } = require('../js/app.js');
  const prevDoc = global.document;

  assert.equal(Object.prototype.hasOwnProperty.call(Config.DEFAULT_SETTINGS.ui, 'showcaseWhisperPosition'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(Config.DEFAULT_SETTINGS.ui, 'showcaseVisualStyle'), false);

  const memStore = new Map();
  const fakeStorage = {
    getItem(k) { return memStore.has(k) ? memStore.get(k) : null; },
    setItem(k, v) { memStore.set(k, String(v)); },
    removeItem(k) { memStore.delete(k); }
  };

  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.equal(indexHtml.includes('set-showcase-whisper-position'), false, 'Dropdown setting for whisper position should be removed');
  assert.equal(indexHtml.includes('set-showcase-visual-style'), false, 'Dropdown setting for showcase visual style should be removed');
  assert.ok(indexHtml.includes('class="showcase-artwork-stage"'));
  const trackMetaBlock = indexHtml.slice(indexHtml.indexOf('<div class="track-meta">'), indexHtml.indexOf('<div class="progress-section">'));
  assert.equal(trackMetaBlock.includes('id="showcase-wing-whisper"'), false);

  const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');
  assert.equal(stylesCss.includes('data-whisper-position'), false, 'Side margin whisper styles should be removed');
  assert.ok(stylesCss.includes('transition-behavior: allow-discrete') && stylesCss.includes('@starting-style'), 'Showcase wing items must fade in/out discretely via @starting-style and allow-discrete');
  assert.ok(stylesCss.includes('.showcase-wing-item[hidden]') && stylesCss.includes('.showcase-wing-item[data-closing]') && stylesCss.includes('@media (prefers-reduced-motion: reduce)'));
  assert.ok(stylesCss.includes('scrollbar-width: none') && stylesCss.includes('body.is-lg-tv::-webkit-scrollbar'), 'LG TV root document scrollbar must be hidden to avoid right-edge grey line');
  assert.ok(stylesCss.includes('.album-mode-pill') && stylesCss.includes('rgba(var(--accent-rgb), 0.38)'), 'Album mode chip must use selected accent palette');
  assert.ok(stylesCss.includes('justify-content: center;') && stylesCss.includes('.header-btn .btn-icon'));

  function makeClassList(initial) {
    const set = new Set((initial || '').split(/\s+/).filter(Boolean));
    return {
      add(...cls) { cls.forEach((c) => set.add(c)); },
      remove(...cls) { cls.forEach((c) => set.delete(c)); },
      toggle(c, force) {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
      contains(c) { return set.has(c); }
    };
  }

  function makeNode(tag, id, rect) {
    return {
      tagName: String(tag || 'div').toUpperCase(),
      id: id || '',
      classList: makeClassList(),
      textContent: '',
      children: [],
      attrs: Object.create(null),
      style: {
        _props: Object.create(null),
        setProperty(k, v) { this._props[k] = String(v); },
        getPropertyValue(k) { return this._props[k] || ''; },
        removeProperty(k) { delete this._props[k]; }
      },
      hidden: false,
      src: '',
      alt: '',
      offsetWidth: rect ? Math.min(300, rect.width) : 0,
      offsetHeight: rect ? 64 : 0,
      parentNode: null,
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] || null; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
      removeAttribute(k) { delete this.attrs[k]; },
      appendChild(ch) { ch.parentNode = this; this.children.push(ch); return ch; },
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
      get firstChild() { return this.children[0] || null; },
      getBoundingClientRect() { return rect || { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; },
      addEventListener() {}
    };
  }

  const layerNode = makeNode('div', 'pixel-orbit-layer', { left: 0, top: 0, width: 1440, height: 820, right: 1440, bottom: 820 });
  const wingsLayer = makeNode('div', 'showcase-wings-layer');
  const wingPhoto = makeNode('figure', 'showcase-wing-photo');
  const wingPhotoImg = makeNode('img', 'showcase-wing-photo-img');
  const wingWhisper = makeNode('aside', 'showcase-wing-whisper', { left: 0, top: 0, width: 260, height: 64 });
  const artStageNode = makeNode('div', '', { left: 450, top: 104, right: 990, bottom: 584, width: 540, height: 480 });
  const artFrameNode = makeNode('div', '', { left: 450, top: 104, right: 990, bottom: 584, width: 480, height: 480 });
  const primaryImg = makeNode('img', 'track-artwork');
  const fallbackEl = makeNode('div', 'track-artwork-fallback');
  const backdropEl = makeNode('div', 'ambient-backdrop-image');
  const titleEl = makeNode('h1', 'track-title');
  const artistEl = makeNode('p', 'track-artist');
  const albumEl = makeNode('p', 'track-album');
  const topBarNode = makeNode('header', 'top-bar', { left: 0, top: 0, right: 1440, bottom: 64, width: 1440, height: 64 });
  const settingsDialog = makeNode('dialog', 'settings-dialog');
  settingsDialog.open = false;

  const byIdMap = {
    'pixel-orbit-layer': layerNode,
    'showcase-wings-layer': wingsLayer,
    'showcase-wing-photo': wingPhoto,
    'showcase-wing-photo-img': wingPhotoImg,
    'showcase-wing-whisper': wingWhisper,
    'track-artwork': primaryImg,
    'track-artwork-fallback': fallbackEl,
    'ambient-backdrop-image': backdropEl,
    'track-title': titleEl,
    'track-artist': artistEl,
    'track-album': albumEl,
    'top-bar': topBarNode,
    'settings-dialog': settingsDialog
  };
  const bodyNode = makeNode('body');
  global.document = {
    body: bodyNode,
    createElement(tag) { return makeNode(tag); },
    getElementById(id) { return byIdMap[id] || null; },
    querySelector(sel) {
      if (sel === '#now-playing-panel .showcase-artwork-stage') return artStageNode;
      if (sel === '#now-playing-panel .artwork-frame') return artFrameNode;
      if (sel === '#top-bar .header-left' || sel === '#top-bar .header-right') return topBarNode;
      return null;
    },
    querySelectorAll() { return []; }
  };

  try {
    UI._currentArtworkUrl = '';
    UI._failedArtworkUrls = Object.create(null);
    UI._activeWingPhotoRect = null;
    UI._activeWingWhisperRect = null;
    UI._lastWingPhotoRect = null;
    UI._lastWingWhisperRect = null;

    const statusTrack2 = {
      title: 'Anna',
      artist: 'The Beatles',
      album: 'Please Please Me',
      image: 'https://cdn.example/front.jpg',
      totlen: 175
    };
    const statusTrack3 = {
      title: 'Chains',
      artist: 'The Beatles',
      album: 'Please Please Me',
      image: 'https://cdn.example/front.jpg',
      totlen: 145
    };

    const ctrl = new AppController();
    ctrl.state.settings = Config.saveSettings({
      ui: {
        viewMode: 'showcase',
        showcaseAlbumRotation: true,
        showcaseAmbientWhisper: true
      }
    }, fakeStorage);
    ctrl.state.userLockedShowcase = true;

    // Seed Track 1 then Track 2 to activate Album Mode
    ctrl.albumSessionTracker.onTrackChanged({
      title: 'I Saw Her Standing There',
      artist: 'The Beatles',
      album: 'Please Please Me',
      totlen: 175
    }, 1000);
    ctrl.albumSessionTracker.updatePlaybackProgress(90);
    ctrl.albumSessionTracker.onTrackChanged(statusTrack2, 100000);
    ctrl.state.currentTrackKey = 'anna::the beatles::please please me';
    ctrl.state.lastStatus = statusTrack2;
    ctrl.state.currentMetadata = {
      track: statusTrack2,
      coverArt: { url: 'https://cdn.example/front.jpg', source: 'bluos' },
      album: { year: '1963', label: 'Parlophone' },
      gallery: {
        sources: ['bluos', 'theaudiodb'],
        items: [
          { url: 'https://cdn.example/front.jpg', kind: 'front', source: 'bluos', allowCrop: true },
          { url: 'https://cdn.example/fanart1.jpg', kind: 'fanart', source: 'theaudiodb', allowCrop: true },
          { url: 'https://cdn.example/fanart2.jpg', kind: 'fanart', source: 'theaudiodb', allowCrop: true }
        ]
      }
    };

    // Initial render applies cover
    UI.renderNowPlaying(statusTrack2, ctrl.state.currentMetadata, ctrl.state.settings);
    assert.equal(UI._currentArtworkUrl, 'https://cdn.example/front.jpg');

    // Mock UI.showShowcaseWingPhoto synchronously for deterministic Ambient Wings tests
    const origShowWingPhoto = UI.showShowcaseWingPhoto;
    UI.showShowcaseWingPhoto = (item, opts) => origShowWingPhoto.call(UI, item, {
      ...(opts || {}),
      preloadFn: async (u) => ({ ok: true, url: u, width: 1280, height: 720 })
    });

    // Wing whisper fades in at 12s and wing photo fades into side flank at 15s while center cover stays locked
    const tRotateStart = Date.now();
    ctrl.state.lastShowcaseRotateAt = tRotateStart - SHOWCASE_WINGS_PHOTO_INITIAL_DELAY_MS - 100;
    ctrl.state.lastShowcaseWhisperCycleAt = tRotateStart - SHOWCASE_WHISPER_INITIAL_DELAY_MS - 100;
    ctrl._syncShowcaseAlbumVisuals(tRotateStart);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ctrl.state.showcaseGalleryIndex, 1);
    assert.equal(UI._currentArtworkUrl, 'https://cdn.example/front.jpg', 'Center cover stays locked in Ambient Wings');
    assert.equal(wingPhotoImg.src, 'https://cdn.example/fanart1.jpg');
    assert.equal(ctrl.state.showcaseWhisperVisible, true);
    assert.equal(wingWhisper.textContent, '1963 • Parlophone');

    // Verify Showcase whisper sources: credits + year/label only (no track numbers, story headlines, or genres)
    ctrl.state.currentMetadata.album = { year: '1963', label: 'Parlophone', genre: 'Rock and Roll' };
    ctrl.state.currentMetadata.anecdotes = { items: [{ title: 'Clickbait Story Headline', category: 'History', body: '...' }] };
    ctrl.state.currentMetadata.credits = {
      songwriting: [{ name: 'John Lennon', roles: ['Writer'] }, { name: 'Paul McCartney', roles: ['Writer'] }],
      production: [{ name: 'George Martin', roles: ['Producer'] }],
      performers: [{ name: 'George Harrison', roles: ['Lead Vocals'] }],
      other: [],
      releasePrimaryType: 'Album',
      albumTrackNumber: 11,
      albumTotalTracks: 14
    };
    ctrl._applyMetadataSection('credits', ctrl.state.currentMetadata.credits);
    assert.equal(ctrl.albumSessionTracker.albumTrackNumber, 11);
    assert.equal(ctrl.albumSessionTracker.albumTotalTracks, 14);
    const rebuiltWhispers = ctrl._buildShowcaseWhispers();
    assert.deepEqual(rebuiltWhispers, [
      'Written by John Lennon & Paul McCartney',
      'Produced by George Martin',
      'George Harrison (Lead Vocals)',
      '1963 • Parlophone'
    ]);
    assert.equal(rebuiltWhispers.some((w) => w.includes('Clickbait') || w.includes('Rock and Roll') || w.includes('Album Session') || w.includes('Track ')), false);

    // BluOS /Status poll on the SAME track keeps cover intact
    ctrl._handleBluOSStatus(statusTrack2);
    assert.equal(UI._currentArtworkUrl, 'https://cdn.example/front.jpg');

    // Opening Settings hides whisper cleanly while PAUSING without resetting showcaseGalleryIndex to 0
    settingsDialog.open = true;
    ctrl._syncShowcaseAlbumVisuals(tRotateStart + 1000);
    assert.equal(ctrl.state.showcaseWhisperVisible, false);
    assert.equal(ctrl.state.showcaseWingPhotoVisible, false);
    assert.equal(ctrl.state.showcaseGalleryIndex, 1);
    settingsDialog.open = false;

    // Debug log captures preserved gallery index
    let logPayload = null;
    await ctrl.sendDebugLog({
      fetchFn: async (_url, opts) => {
        logPayload = JSON.parse(opts.body);
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
      }
    });
    assert.equal(logPayload.currentState.currentMetadataSummary.showcaseVisualIndex, 1);

    // Track 3 of the SAME album begins: DO NOT reset showcaseGalleryIndex back to 0, AND persist Info Gallery view!
    const gallerySameAlbum = ctrl.state.currentMetadata.gallery;
    let capturedFetchOpts = null;
    ctrl.metadataEngine = {
      fetchAll: (_s, opts) => {
        capturedFetchOpts = opts;
        return new Promise(() => {}); // pending while checking immediate _onTrackChanged state
      }
    };
    const origStageTabs = byIdMap['stage-tabs'];
    const stageTabsEl = makeNode('div', 'stage-tabs');
    const viewGalleryPanel = makeNode('article', 'view-gallery');
    const viewLyricsPanel = makeNode('article', 'view-lyrics');
    const stageGalleryItems = gallerySameAlbum.items.filter((it) => it.kind !== 'front');
    viewGalleryPanel.appendChild(makeNode('div', 'gallery-stub'));
    viewLyricsPanel.appendChild(makeNode('div', 'lyrics-stub'));
    byIdMap['stage-tabs'] = stageTabsEl;
    byIdMap['view-gallery'] = viewGalleryPanel;
    byIdMap['view-lyrics'] = viewLyricsPanel;
    UI._renderedSignatures = {
      gallery: JSON.stringify(Object.assign({}, gallerySameAlbum, { items: stageGalleryItems })),
      lyrics: 'old-lyrics'
    };
    UI._activeGalleryIndex = 1;
    UI._galleryItems = stageGalleryItems;
    ctrl.state.currentViewId = 'gallery';
    UI._activeViewId = 'gallery';

    ctrl._onTrackChanged('chains::the beatles::please please me', statusTrack3);
    assert.equal(ctrl.state.showcaseGalleryIndex, 1);
    assert.equal(titleEl.textContent, 'Chains');
    // Gallery view persisted immediately while track-specific lyrics were cleared
    assert.ok(capturedFetchOpts && capturedFetchOpts.preservedGallery === gallerySameAlbum);
    assert.ok(ctrl.state.availableViews.some((v) => v.id === 'gallery'));
    assert.equal(ctrl.state.currentViewId, 'gallery');
    assert.equal(UI.getActiveGalleryIndex(), 1);
    assert.equal(viewGalleryPanel.children.length, 1, '#view-gallery DOM must stay preserved across same-album tracks');
    assert.equal(viewLyricsPanel.children.length, 0, '#view-lyrics must still clear on track change');

    // Clean up temporary stage stubs unless needed below
    if (!origStageTabs) delete byIdMap['stage-tabs'];
    else byIdMap['stage-tabs'] = origStageTabs;
    delete byIdMap['view-gallery'];
    delete byIdMap['view-lyrics'];

    // Once Track 3 gallery metadata lands, next wing cycle advances 1 -> 2 (fanart2.jpg)!
    ctrl.state.currentMetadata.gallery = gallerySameAlbum;
    const tRotate2 = (ctrl.state.lastShowcaseRotateAt || 100000) + SHOWCASE_WINGS_PHOTO_VISIBLE_MS + SHOWCASE_WINGS_PHOTO_COOLDOWN_MS + 50;
    ctrl._syncShowcaseAlbumVisuals(tRotate2);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ctrl.state.showcaseGalleryIndex, 2);
    assert.equal(wingPhotoImg.src, 'https://cdn.example/fanart2.jpg');

    // Switching to a DIFFERENT album resets gallery index back to 0
    ctrl._onTrackChanged('parachutes::coldplay::parachutes', {
      title: 'Parachutes',
      artist: 'Coldplay',
      album: 'Parachutes',
      image: 'https://cdn.example/coldplay-front.jpg',
      totlen: 180
    });
    assert.equal(ctrl.state.showcaseGalleryIndex, 0);
    assert.equal(UI._currentArtworkUrl, 'https://cdn.example/coldplay-front.jpg');

    // Wing whisper fade-out keeps caption text & closing state intact until WAAPI animation finishes
    UI.hideShowcaseWingPhoto({ immediate: true });
    UI._activeWingPhotoRect = null;
    let resolveFadeOut = null;
    wingWhisper.getAnimations = () => [{ finished: new Promise((r) => { resolveFadeOut = r; }) }];
    const showRes1 = UI.showShowcaseWingWhisper('1963 • Parlophone');
    assert.equal(showRes1.applied, true);
    assert.equal(wingWhisper.hidden, false);
    assert.equal(wingWhisper.classList.contains('is-visible'), true);
    assert.equal(wingWhisper.textContent, '1963 • Parlophone');

    UI.hideShowcaseWingWhisper();
    assert.equal(wingWhisper.classList.contains('is-visible'), false);
    assert.equal(wingWhisper.textContent, '1963 • Parlophone', 'Caption text must remain intact during fade-out');
    assert.equal(wingWhisper.hasAttribute('data-closing'), true);
    resolveFadeOut();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(wingWhisper.hidden, true);
    assert.equal(wingWhisper.textContent, '');
    assert.equal(wingWhisper.hasAttribute('data-closing'), false);

    // Mid-fade re-show cancels pending cleanup even after stale animation finishes
    let resolveStale = null;
    wingWhisper.getAnimations = () => [{ finished: new Promise((r) => { resolveStale = r; }) }];
    UI.showShowcaseWingWhisper('First whisper');
    UI.hideShowcaseWingWhisper();
    UI.showShowcaseWingWhisper('Replacement whisper');
    resolveStale();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(wingWhisper.hidden, false);
    assert.equal(wingWhisper.classList.contains('is-visible'), true);
    assert.equal(wingWhisper.textContent, 'Replacement whisper');
    delete wingWhisper.getAnimations;
    UI.hideShowcaseWingWhisper({ immediate: true });

    UI.showShowcaseWingPhoto = origShowWingPhoto;
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});


test('Dedicated fetchShowcaseWhispers (Album Batch + Track), Deterministic Quality Gate & Album Session No-Repeat', async () => {
  const { inspectShowcaseWhisperCandidate } = require('../js/metadata.js');
  const { AppController, SHOWCASE_WHISPER_CYCLE_MS } = require('../js/app.js');
  const { AlbumSessionTracker } = require('../js/album-session.js');

  // 1. Quality inspector rejects low-confidence, clichés, multi-sentence, teasers, boilerplate & duplicates
  assert.equal(inspectShowcaseWhisperCandidate({
    text: 'George Harrison recorded his vocal after learning the chords in a hotel room.',
    confidence: 'high',
    sourceHint: 'Wikipedia'
  }, { hasReferenceContext: true }).kept, true);

  assert.equal(inspectShowcaseWhisperCandidate({
    text: 'This timeless classic showcases their signature sound.',
    confidence: 'high',
    sourceHint: 'editorial'
  }).kept, false);

  assert.equal(inspectShowcaseWhisperCandidate({
    text: 'Sentence one tells a thing. Sentence two explains more details cleanly.',
    confidence: 'high',
    sourceHint: 'Wikipedia'
  }).kept, false);

  assert.equal(inspectShowcaseWhisperCandidate({
    text: 'Legend says they finished this take in five minutes',
    confidence: 'high',
    sourceHint: 'interview'
  }).kept, false);

  assert.equal(inspectShowcaseWhisperCandidate({
    text: 'What happened during the late-night session?',
    confidence: 'high',
    sourceHint: 'liner notes'
  }).kept, false);

  assert.equal(inspectShowcaseWhisperCandidate({
    text: '"Anna" is a song by The Beatles released in 1963.',
    confidence: 'high',
    sourceHint: 'Wikipedia'
  }).kept, false);

  assert.equal(inspectShowcaseWhisperCandidate({
    text: 'Too short.',
    confidence: 'high',
    sourceHint: 'Wikipedia'
  }).kept, false);

  assert.equal(inspectShowcaseWhisperCandidate({
    text: 'Speculative detail.',
    confidence: 'low',
    sourceHint: 'Wikipedia'
  }).kept, false);

  // Extended character ceiling (up to 180 chars) accepts fuller 1-sentence anecdotes while rejecting >180
  assert.equal(inspectShowcaseWhisperCandidate({
    text: 'John Lennon double-tracked his vocal late in the evening while producer George Martin adjusted tape compression in Studio Two at Abbey Road for extra punch.',
    confidence: 'high',
    sourceHint: 'studio notes'
  }, { hasReferenceContext: true }).kept, true);
  assert.equal(inspectShowcaseWhisperCandidate({
    text: 'A'.repeat(185) + '.',
    confidence: 'high',
    sourceHint: 'studio notes'
  }, { hasReferenceContext: true }).kept, false);

  // 2. MetadataEngine.fetchShowcaseWhispers calls Gemini cleanly for album batch + track, filters bad items & caches album batch
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  const logger = new DebugLogger.TrackDebugLogger();
  let geminiAlbumCalls = 0;
  let geminiTrackCalls = 0;
  const engine = new MetadataEngine({
    cache,
    logger,
    getSettings: () => ({
      apis: { geminiApiKey: 'valid-gem-key', geminiModel: 'gemini-3.5-flash-lite' },
      cache: { standardTtlDays: 30, unsyncedLyricsTtlDays: 7, anecdotesTtlDays: 90 }
    }),
    fetchFn: async (url, init) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/w/api.php')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: {
              pages: {
                '1': {
                  title: 'Please Please Me (album)',
                  extract: 'Please Please Me is the debut studio album by the Beatles, recorded mostly in a single 585-minute Abbey Road session on 11 February 1963.'
                }
              }
            }
          })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const body = JSON.parse((init && init.body) || '{}');
        const prompt = (body.contents && body.contents[0] && body.contents[0].parts[0].text) || '';
        if (prompt.includes('about the album')) {
          geminiAlbumCalls += 1;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              candidates: [{
                content: {
                  parts: [{
                    text: JSON.stringify([
                      { text: 'Ten of the fourteen album tracks were cut during one marathon 585-minute Abbey Road session.', scope: 'album', confidence: 'high', sourceHint: 'Wikipedia' },
                      { text: 'George Martin initially considered recording the Beatles live at the Cavern Club instead.', scope: 'album', confidence: 'high', sourceHint: 'Wikipedia' },
                      { text: 'John Lennon nursed a heavy cold with Zubes lozenges while straining through Twist and Shout.', scope: 'artist', confidence: 'high', sourceHint: 'studio notes' },
                      { text: 'A timeless classic and fan favorite.', scope: 'album', confidence: 'high', sourceHint: 'review' }
                    ])
                  }]
                }
              }]
            })
          };
        }
        geminiTrackCalls += 1;
        const isTrack2 = prompt.includes('"Do You Want To Know A Secret"');
        const isTrack3 = prompt.includes('"Ask Me Why"');
        if (isTrack3) {
          engine._lastTestTrack3Prompt = prompt;
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify(isTrack3
                    ? []
                    : (isTrack2
                        ? [
                            { text: 'Lennon wrote the melody after his mother sang Snow White’s wishing-well tune to him.', scope: 'track', confidence: 'high', sourceHint: 'Wikipedia' },
                            { text: 'Multiple sentences break the gate. Second sentence rejected.', scope: 'track', confidence: 'high', sourceHint: 'Wikipedia' }
                          ]
                        : [
                            { text: 'Paul McCartney counted one-two-three-four at the top to launch the debut LP cleanly.', scope: 'track', confidence: 'high', sourceHint: 'liner notes' }
                          ])
                  )
                }]
              }
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  logger.startTrack('do you want to know a secret::the beatles::please please me', {});
  const res1 = await engine.fetchShowcaseWhispers(
    { title: 'Do You Want To Know A Secret', artist: 'The Beatles', album: 'Please Please Me' },
    {}
  );
  assert.equal(geminiAlbumCalls, 1);
  assert.equal(geminiTrackCalls, 1);
  assert.equal(res1.albumItems.length, 3, 'Cliché 4th item filtered out, 3 valid album/artist items kept');
  assert.equal(res1.trackItems.length, 1, 'Multi-sentence 2nd item filtered out, 1 valid track item kept');
  const wDecision = logger.getCurrentSession().decisions.find((d) => d.scope === 'metadata.whispers' && d.decision === 'resolved');
  assert.ok(wDecision && wDecision.detail.albumDecisions.length === 4 && wDecision.detail.trackDecisions.length === 2);

  // Subsequent track on SAME album hits album batch cache -> zero extra album Gemini calls!
  const res2 = await engine.fetchShowcaseWhispers(
    { title: 'I Saw Her Standing There', artist: 'The Beatles', album: 'Please Please Me' },
    {}
  );
  assert.equal(geminiAlbumCalls, 1, 'Album-level batch reused from cache with no repeat Gemini call');
  assert.equal(geminiTrackCalls, 2);
  assert.equal(res2.trackItems[0].text.includes('Paul McCartney'), true);

  // Resolved Track Stories & Credits feed into Track Whisper prompt, same-track recordSeenStories doesn't block it, and deterministic fallback extracts cleanly when Gemini returns []
  const sessionTracker = new AlbumSessionTracker();
  sessionTracker.onTrackChanged({ title: 'Track 1', artist: 'The Beatles', album: 'Please Please Me', totlen: 180 }, 1000);
  sessionTracker.updatePlaybackProgress(80);
  sessionTracker.onTrackChanged({ title: 'Ask Me Why', artist: 'The Beatles', album: 'Please Please Me', totlen: 150 }, 90000);
  const track3Stories = {
    source: 'gemini',
    sourceLabel: 'AI Insight',
    items: [
      {
        title: 'Smokey Robinson Influence',
        category: 'Songwriting',
        body: 'Lennon modeled the opening guitar figure and falsetto lift directly after Miracles records.'
      }
    ]
  };
  sessionTracker.recordSeenStories('ask me why::the beatles::please please me', track3Stories.items);
  const res3 = await engine.fetchShowcaseWhispers(
    { title: 'Ask Me Why', artist: 'The Beatles', album: 'Please Please Me' },
    {
      trackKey: 'ask me why::the beatles::please please me',
      anecdotes: track3Stories,
      credits: { songwriting: [{ name: 'Lennon–McCartney', roles: ['Writer'] }], production: [{ name: 'George Martin', roles: ['Producer'] }] },
      albumSession: sessionTracker.getPromptContext()
    }
  );
  const p3 = engine._lastTestTrack3Prompt;
  assert.ok(p3.includes('Resolved Track Stories:\n- Smokey Robinson Influence:'));
  assert.ok(p3.includes('Verified Track Credits:'));
  const avoidIdx = p3.indexOf('Do NOT repeat or overlap');
  const ctxIdx = p3.indexOf('Verified Track Reference Context:');
  const avoidSlice = avoidIdx >= 0 ? p3.slice(avoidIdx, ctxIdx > avoidIdx ? ctxIdx : undefined) : '';
  assert.equal(avoidSlice.includes('Smokey Robinson Influence'), false, 'Same-track anecdotes must not be treated as already-seen blockers');
  assert.equal(res3.trackItems.length, 1);
  assert.ok(res3.trackItems[0].text.includes('Miracles records'));

  // 3. AlbumSessionTracker seenWhisperTopics prevents repeating album-batch whispers across songs
  const tracker = new AlbumSessionTracker();
  tracker.onTrackChanged({ title: 'Track 1', artist: 'The Beatles', album: 'Please Please Me', totlen: 180 }, 1000);
  tracker.updatePlaybackProgress(80);
  tracker.onTrackChanged({ title: 'Track 2', artist: 'The Beatles', album: 'Please Please Me', totlen: 180 }, 100000);
  assert.equal(tracker.active, true);
  tracker.recordShownWhisper(res1.albumItems[0].text, 'album');
  const unseenCheck = tracker.filterUnseenWhispers(res1.albumItems);
  assert.equal(unseenCheck.kept.length, 2);
  assert.equal(unseenCheck.filtered.length, 1);
  assert.equal(tracker.getSnapshot().seenWhisperCount, 1);

  // 4. AppController prioritizes AI whispers in _buildShowcaseWhispers & logs whispers metadata
  const prevDoc = global.document;
  const mockWingWhisperNode = {
    tagName: 'ASIDE',
    id: 'showcase-wing-whisper',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    style: {},
    attrs: Object.create(null),
    textContent: '',
    hidden: true,
    offsetWidth: 260,
    offsetHeight: 64,
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); }
  };
  global.document = {
    body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, setAttribute() {} },
    getElementById: (id) => (id === 'showcase-wing-whisper' ? mockWingWhisperNode : null),
    querySelector: () => null,
    querySelectorAll: () => []
  };
  try {
    const ctrl = new AppController();
    ctrl.state.settings = { ui: { viewMode: 'showcase', showcaseAmbientWhisper: true } };
    ctrl.state.userLockedShowcase = true;
    ctrl.albumSessionTracker = tracker;
    ctrl.state.currentMetadata = {
      track: { title: 'Track 2', artist: 'The Beatles', album: 'Please Please Me' },
      album: { year: '1963', label: 'Parlophone' },
      credits: { songwriting: [{ name: 'John Lennon', roles: ['Writer'] }], production: [], performers: [] },
      whispers: res1
    };
    ctrl._prepareShowcaseWhispers(res1);
    const ordered = ctrl._buildShowcaseWhispers();
    // Expect track whisper + 2 unseen album whispers first, then credits, then year/label
    assert.ok(ordered[0].includes('Snow White'));
    assert.ok(ordered[1].includes('Cavern Club'));
    assert.ok(ordered[2].includes('Zubes'));
    assert.equal(ordered[3], 'Written by John Lennon');
    assert.equal(ordered[4], '1963 • Parlophone');

    // Displaying whisper records it in session tracker
    ctrl.state.lastShowcaseWhisperCycleAt = Date.now() - SHOWCASE_WHISPER_CYCLE_MS - 50;
    ctrl._syncShowcaseAlbumVisuals(Date.now());
    assert.equal(tracker.seenWhisperTopics.some((w) => w.title.includes('Snow White')), true);

    let sentLog = null;
    await ctrl.sendDebugLog({
      fetchFn: async (_u, opts) => {
        sentLog = JSON.parse(opts.body);
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
      }
    });
    assert.equal(sentLog.currentState.currentMetadataSummary.whispersSource, 'gemini');
    assert.equal(sentLog.currentState.currentMetadataSummary.whispersTrackCount, 1);
    assert.equal(sentLog.currentState.currentMetadataSummary.whispersAlbumCount, 3);
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('Wikipedia summary rejects non-music album homonyms (LUX gene) & resolves all-caps artist/album/track via MediaWiki search fallback', async () => {
  const geneWiki = {
    title: 'LUX',
    extract: 'LUX or Phytoclock1 (PCL1) is a gene that codes for LUX ARRHYTHMO, a protein necessary for circadian rhythms in Arabidopsis thaliana.'
  };
  assert.equal(isMusicRelatedWikipediaSummary(geneWiki, 'ROSALÍA', 'LUX'), false);
  assert.equal(isValidAlbumWikipediaSummary(geneWiki, 'ROSALÍA', 'LUX'), false);

  // Genuine music album mentioning music keywords & diacritic-folded artist still passes
  const realAlbumWiki = {
    title: 'Lux (Rosalía album)',
    extract: 'Lux is the fourth studio album by Spanish singer Rosalia, released in 2025.'
  };
  assert.equal(isMusicRelatedWikipediaSummary(realAlbumWiki, 'ROSALÍA', 'LUX'), true);
  assert.equal(isValidAlbumWikipediaSummary(realAlbumWiki, 'ROSALÍA', 'LUX'), true);

  // Compilation/soundtrack with music keyword still passes without exact artist match
  const soundtrackWiki = {
    title: 'Pulp Fiction (soundtrack)',
    extract: 'Music from the Motion Picture Pulp Fiction is the soundtrack album to the 1994 film.'
  };
  assert.equal(isMusicRelatedWikipediaSummary(soundtrackWiki, 'Various Artists', 'Pulp Fiction'), true);

  const storage = createMemoryStorage();
  Config.saveSettings(
    {
      demo: { enabled: false },
      apis: { geminiApiKey: 'fake-gem', theAudioDbApiKey: '' },
      ui: { storiesDebug: true }
    },
    storage
  );
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('unreleased::rosalía::lux', { title: 'Unreleased', artist: 'ROSALÍA', album: 'LUX' });

  const capturedPrompts = [];
  const engine = new MetadataEngine({
    cache,
    logger,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = decodeURIComponent(String(url));
      // Direct REST lookup hits the Arabidopsis LUX gene homonym on bare /page/summary/LUX
      if (u.endsWith('/api/rest_v1/page/summary/LUX')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify(geneWiki)
        };
      }
      // Canonical mixed-case / accented targets resolved only after MediaWiki search fallback
      if (u.endsWith('/api/rest_v1/page/summary/Rosalía')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Rosalía',
            type: 'standard',
            extract: 'Rosalía Vila Tobella is a Spanish singer and songwriter known for blending flamenco with pop.'
          })
        };
      }
      if (u.endsWith('/api/rest_v1/page/summary/Lux_(Rosalía_album)')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Lux (Rosalía album)',
            type: 'standard',
            extract: 'Lux is the fourth studio album by Spanish singer Rosalía, recorded with the London Symphony Orchestra.'
          })
        };
      }
      if (u.endsWith('/api/rest_v1/page/summary/Saoko')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Saoko',
            type: 'standard',
            extract: '"Saoko" is a 2022 song by Spanish singer Rosalía from her album Motomami.'
          })
        };
      }
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('list=search')) {
        if (u.includes('"ROSALÍA"') && !u.includes('"LUX"') && !u.includes('"SAOKO"')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              query: { search: [{ title: 'Rosalía discography' }, { title: 'Rosalía' }] }
            })
          };
        }
        if (u.includes('"LUX"') && u.includes('"ROSALÍA"')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              query: { search: [{ title: 'LUX' }, { title: 'Lux (Rosalía album)' }] }
            })
          };
        }
        if (u.includes('"SAOKO"') && u.includes('"ROSALÍA"')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              query: { search: [{ title: 'Saoko' }] }
            })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ query: { search: [] } })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const prompt = JSON.parse(init.body).contents[0].parts[0].text;
        capturedPrompts.push(prompt);
        if (prompt.includes('Summarize the album')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Lux is Rosalía fourth studio album recorded with orchestral arrangements.' }] } }]
            })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify([
                    { title: 'Orchestral Sessions', category: 'Studio Craft', body: 'Recorded alongside the London Symphony Orchestra.', confidence: 'high', sourceHint: 'Wikipedia' }
                  ])
                }]
              }
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 1. All-caps ROSALÍA resolves canonical Rosalía artist summary via search fallback
  const artistRes = await engine.fetchArtistProfile({ artist: 'ROSALÍA', title: 'Track X' });
  assert.ok(artistRes && artistRes.source === 'wikipedia');
  assert.ok(artistRes.bio.includes('Spanish singer and songwriter'));

  // 2. All-caps LUX rejects Arabidopsis LUX gene and resolves Lux (Rosalía album) via search fallback
  const albumRes = await engine.fetchAlbumDeepDive({ artist: 'ROSALÍA', album: 'LUX', title: 'Track X' });
  assert.ok(albumRes && albumRes.source === 'gemini');
  assert.ok(albumRes.review.includes('fourth studio album'));
  const rejectedDecision = logger.getCurrentSession().decisions.find((d) => d.scope === 'metadata.album' && d.decision === 'rejected_wikipedia_mismatch');
  assert.ok(rejectedDecision && rejectedDecision.detail.wikiTitle === 'LUX');

  // 3. Anecdotes with missing track article recovers Lux (Rosalía album) instead of Arabsopsis LUX gene
  const anecdotesAlbumCtx = await engine.fetchAnecdotes({
    title: 'Unknown Track Title',
    artist: 'ROSALÍA',
    album: 'LUX'
  });
  assert.equal(anecdotesAlbumCtx.items.length, 1);
  assert.ok(capturedPrompts.some((p) => p.includes('London Symphony Orchestra')));
  assert.equal(capturedPrompts.some((p) => p.includes('Arabidopsis thaliana')), false);

  // 4. All-caps SAOKO track lookup resolves Saoko via MediaWiki search fallback
  const anecdotesTrackCtx = await engine.fetchAnecdotes({
    title: 'SAOKO',
    artist: 'ROSALÍA',
    album: 'MOTOMAMI'
  });
  assert.equal(anecdotesTrackCtx.items.length, 1);
  assert.ok(capturedPrompts.some((p) => p.includes('2022 song by Spanish singer Rosalía')));
});

test('Album Showcase Ambient Wings: locked center cover, collision-free flanks & opposite-wing 1 photo + 1 whisper', async () => {
  const UI = require('../js/ui.js');
  const {
    AppController,
    SHOWCASE_WINGS_PHOTO_INITIAL_DELAY_MS,
    SHOWCASE_WINGS_PHOTO_VISIBLE_MS,
    SHOWCASE_WINGS_PHOTO_COOLDOWN_MS,
    SHOWCASE_WHISPER_INITIAL_DELAY_MS,
    SHOWCASE_WHISPER_CYCLE_MS,
    SHOWCASE_WHISPER_VISIBLE_MS
  } = require('../js/app.js');

  // 1. Default config & Settings UI cleanup (Center Spotlight removed)
  assert.equal(Object.prototype.hasOwnProperty.call(Config.DEFAULT_SETTINGS.ui, 'showcaseVisualStyle'), false);
  const memStore = new Map();
  const fakeStorage = {
    getItem(k) { return memStore.has(k) ? memStore.get(k) : null; },
    setItem(k, v) { memStore.set(k, String(v)); },
    removeItem(k) { memStore.delete(k); }
  };
  assert.equal(Object.prototype.hasOwnProperty.call(Config.loadSettings(fakeStorage).ui, 'showcaseVisualStyle'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(Config.saveSettings({ ui: { showcaseVisualStyle: 'spotlight' } }, fakeStorage).ui, 'showcaseVisualStyle'), false);

  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');
  assert.equal(indexHtml.includes('set-showcase-visual-style'), false);
  assert.equal(indexHtml.includes('showcase-whisper'), false);
  assert.equal(indexHtml.includes('track-artwork-secondary'), false);
  assert.equal(indexHtml.includes('artwork-matte-backdrop'), false);
  assert.ok(indexHtml.includes('id="showcase-wings-layer"') && indexHtml.includes('id="showcase-wing-photo"') && indexHtml.includes('id="showcase-wing-whisper"'));
  const wingWhisperCss = stylesCss.slice(stylesCss.indexOf('.showcase-wing-whisper {'), stylesCss.indexOf('.showcase-wing-item:where'));
  assert.ok(stylesCss.includes('body.mode-showcase .showcase-wing-photo.is-visible') && stylesCss.includes('opacity: 0.78;'));
  assert.ok(wingWhisperCss.includes('rgba(var(--accent-rgb), 0.4)') && wingWhisperCss.includes('clamp(1.08rem, 1.25vw, 1.38rem)') && wingWhisperCss.includes('height: auto;'));
  assert.equal(wingWhisperCss.includes('-webkit-line-clamp'), false, 'Wing whisper pill must expand vertically without line-clamping');
  assert.equal(stylesCss.includes('.showcase-whisper'), false);
  assert.equal(stylesCss.includes('showcase-style-'), false);

  // 2. Subordinate photo sizing & collision-free pure placement across multiple RNG seeds
  const fitted = UI.fitShowcaseWingPhotoSize(1600, 900, 390, 680, 480, 480);
  assert.ok(fitted && fitted.width <= Math.round(480 * 0.68) && fitted.height < fitted.width);

  const containerRect = { left: 0, top: 0, width: 1440, height: 820 };
  const centerRect = { left: 450, top: 96, right: 990, bottom: 780, width: 540, height: 684 };
  const seeds = [0.02, 0.27, 0.5, 0.74, 0.98];
  for (let i = 0; i < seeds.length; i += 1) {
    let idx = i;
    const rng = () => { idx = (idx + 1) % seeds.length; return seeds[idx]; };
    const photoSlot = UI.computeShowcaseWingPlacement({
      containerRect,
      centerRect,
      topBarBottom: 68,
      itemWidth: fitted.width,
      itemHeight: fitted.height,
      preferredSide: 'left',
      randomFn: rng
    });
    assert.ok(photoSlot && photoSlot.side === 'left');
    assert.equal(UI.rectsOverlap(photoSlot, centerRect, 44), false, 'Wing photo must keep >=44px center gutter');
    assert.ok(photoSlot.top >= 88, 'Wing photo must stay clear below top bar');
    assert.ok(photoSlot.left >= 16 && (photoSlot.left + photoSlot.width) <= centerRect.left - 44);

    // Opposite flank & avoidRect guarantee 0 overlap between photo & whisper
    const whisperSlot = UI.computeShowcaseWingPlacement({
      containerRect,
      centerRect,
      topBarBottom: 68,
      itemWidth: 280,
      itemHeight: 84,
      preferredSide: 'right',
      avoidRects: [photoSlot],
      randomFn: rng
    });
    assert.ok(whisperSlot && whisperSlot.side === 'right');
    assert.equal(UI.rectsOverlap(whisperSlot, centerRect, 44), false);
    assert.equal(UI.rectsOverlap(whisperSlot, photoSlot, 24), false);

    // Even when forced onto the SAME side (when tall vertical wing can fit both), must stay >=24px apart
    const sameSideSlot = UI.computeShowcaseWingPlacement({
      containerRect,
      centerRect,
      topBarBottom: 68,
      itemWidth: 240,
      itemHeight: 80,
      preferredSide: 'left',
      avoidRects: [photoSlot],
      randomFn: rng
    });
    if (sameSideSlot) {
      assert.equal(UI.rectsOverlap(sameSideSlot, photoSlot, 24), false);
    }
  }

  // Narrow viewport with insufficient flank space returns null instead of overlapping center artwork
  const tooNarrow = UI.computeShowcaseWingPlacement({
    containerRect: { left: 0, top: 0, width: 760, height: 700 },
    centerRect: { left: 130, top: 80, right: 630, bottom: 660, width: 500, height: 580 },
    topBarBottom: 64,
    itemWidth: 240,
    itemHeight: 160
  });
  assert.equal(tooNarrow, null);

  // 3. End-to-end Controller + UI Ambient Wings orchestration
  const prevDoc = global.document;
  function makeClassList(initial) {
    const set = new Set((initial || '').split(/\s+/).filter(Boolean));
    return {
      add(...cls) { cls.forEach((c) => set.add(c)); },
      remove(...cls) { cls.forEach((c) => set.delete(c)); },
      toggle(c, force) {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
      contains(c) { return set.has(c); }
    };
  }
  function makeRectNode(tag, id, rect) {
    return {
      tagName: String(tag || 'div').toUpperCase(),
      id: id || '',
      classList: makeClassList(),
      textContent: '',
      src: '',
      hidden: true,
      offsetWidth: rect ? Math.min(300, rect.width) : 0,
      offsetHeight: rect ? 64 : 0,
      attrs: Object.create(null),
      style: {
        _props: Object.create(null),
        setProperty(k, v) { this._props[k] = String(v); },
        getPropertyValue(k) { return this._props[k] || ''; },
        removeProperty(k) { delete this._props[k]; }
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] || null; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
      removeAttribute(k) { delete this.attrs[k]; },
      getBoundingClientRect() { return rect || { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; }
    };
  }

  let dynamicCenterLeft = 450;
  let dynamicCenterRight = 990;
  const layerNode = makeRectNode('div', 'pixel-orbit-layer', { left: 0, top: 0, width: 1440, height: 820, right: 1440, bottom: 820 });
  const wingsLayerNode = makeRectNode('div', 'showcase-wings-layer');
  const wingPhotoNode = makeRectNode('figure', 'showcase-wing-photo');
  const wingPhotoImgNode = makeRectNode('img', 'showcase-wing-photo-img');
  const wingWhisperNode = makeRectNode('aside', 'showcase-wing-whisper', { left: 0, top: 0, width: 260, height: 64 });
  const artStageNode = {
    hidden: false,
    getBoundingClientRect: () => ({ left: dynamicCenterLeft, top: 104, right: dynamicCenterRight, bottom: 584, width: dynamicCenterRight - dynamicCenterLeft, height: 480 })
  };
  const artFrameNode = {
    hidden: false,
    getBoundingClientRect: () => ({ left: dynamicCenterLeft, top: 104, right: dynamicCenterRight, bottom: 584, width: 480, height: 480 })
  };
  const primaryImgNode = makeRectNode('img', 'track-artwork');
  const fallbackImgNode = makeRectNode('div', 'track-artwork-fallback');
  const nowPanelNode = makeRectNode('section', 'now-playing-panel');
  const topBarNode = makeRectNode('header', 'top-bar', { left: 0, top: 0, right: 1440, bottom: 64, width: 1440, height: 64 });
  const settingsDialog = makeRectNode('dialog', 'settings-dialog');
  settingsDialog.open = false;

  const byIdMap = {
    'pixel-orbit-layer': layerNode,
    'showcase-wings-layer': wingsLayerNode,
    'showcase-wing-photo': wingPhotoNode,
    'showcase-wing-photo-img': wingPhotoImgNode,
    'showcase-wing-whisper': wingWhisperNode,
    'track-artwork': primaryImgNode,
    'track-artwork-fallback': fallbackImgNode,
    'now-playing-panel': nowPanelNode,
    'top-bar': topBarNode,
    'settings-dialog': settingsDialog
  };
  const bodyNode = makeRectNode('body', 'body');
  global.document = {
    body: bodyNode,
    documentElement: bodyNode,
    createElement(tag) { return makeRectNode(tag); },
    getElementById(id) { return byIdMap[id] || null; },
    querySelector(sel) {
      if (sel === '#now-playing-panel .showcase-artwork-stage') return artStageNode;
      if (sel === '#now-playing-panel .artwork-frame') return artFrameNode;
      if (sel === '#top-bar .header-left' || sel === '#top-bar .header-right') return topBarNode;
      return null;
    },
    querySelectorAll() { return []; }
  };

  try {
    UI._currentArtworkUrl = '';
    UI._failedArtworkUrls = Object.create(null);
    UI._activeWingPhotoRect = null;
    UI._activeWingWhisperRect = null;
    UI._lastWingPhotoRect = null;
    UI._lastWingWhisperRect = null;

    const origShowWingPhoto = UI.showShowcaseWingPhoto;
    UI.showShowcaseWingPhoto = (item, opts) => origShowWingPhoto.call(UI, item, {
      ...(opts || {}),
      preloadFn: async (u) => ({ ok: true, url: u, width: 1280, height: 720 })
    });

    const ctrl = new AppController();
    Config.saveSettings({
      ui: {
        viewMode: 'showcase',
        showcaseAlbumRotation: true,
        showcaseAmbientWhisper: true
      }
    }, fakeStorage);
    ctrl.state.settings = Config.loadSettings(fakeStorage);
    ctrl.state.userLockedShowcase = true;

    const track2 = { title: 'Track Two', artist: 'Band', album: 'Record', image: 'https://cdn.example/front.jpg', totlen: 210 };
    ctrl.albumSessionTracker.onTrackChanged({ title: 'Track One', artist: 'Band', album: 'Record', totlen: 200 }, 1000);
    ctrl.albumSessionTracker.updatePlaybackProgress(90);
    ctrl.albumSessionTracker.onTrackChanged(track2, 100000);
    ctrl.state.currentTrackKey = 'track two::band::record';
    ctrl.state.lastStatus = track2;
    ctrl.state.currentMetadata = {
      track: track2,
      coverArt: { url: 'https://cdn.example/front.jpg', source: 'bluos' },
      album: { year: '1979', label: 'Harvest' },
      gallery: {
        sources: ['bluos', 'theaudiodb'],
        items: [
          { url: 'https://cdn.example/front.jpg', kind: 'front', source: 'bluos', allowCrop: true },
          { url: 'https://cdn.example/fanart1.jpg', kind: 'fanart', source: 'theaudiodb', allowCrop: true },
          { url: 'https://cdn.example/back.jpg', kind: 'back', source: 'coverartarchive', allowCrop: false }
        ]
      }
    };

    UI.renderNowPlaying(track2, ctrl.state.currentMetadata, ctrl.state.settings);
    assert.equal(UI._currentArtworkUrl, 'https://cdn.example/front.jpg');

    // Initial delays: first whisper fades in after 12s; wing photo follows at 15s on opposite flank (skipping front.jpg!)
    const t0 = 200000;
    ctrl._syncShowcaseAlbumVisuals(t0);
    assert.equal(ctrl.state.showcaseWingPhotoVisible, false);
    assert.equal(ctrl.state.showcaseWhisperVisible, false);

    const tWhisper1 = t0 + SHOWCASE_WHISPER_INITIAL_DELAY_MS + 100;
    ctrl._syncShowcaseAlbumVisuals(tWhisper1);
    assert.equal(ctrl.state.showcaseWhisperVisible, true, 'First whisper appears after lowered initial delay');
    assert.equal(wingWhisperNode.textContent, '1979 • Harvest');
    assert.equal(ctrl.state.showcaseWingPhotoVisible, false);
    const whisperSide = ctrl.state.showcaseWingWhisperSide;
    assert.ok(whisperSide === 'left' || whisperSide === 'right');

    const tPhotoShown = t0 + SHOWCASE_WINGS_PHOTO_INITIAL_DELAY_MS + 200;
    ctrl._syncShowcaseAlbumVisuals(tPhotoShown);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ctrl.state.showcaseWingPhotoVisible, true);
    assert.equal(wingPhotoImgNode.src, 'https://cdn.example/fanart1.jpg', 'Front album cover stays centered and is omitted from wings');
    assert.equal(UI._currentArtworkUrl, 'https://cdn.example/front.jpg');
    assert.ok(wingPhotoNode.classList.contains('is-visible'));
    const photoSide = ctrl.state.showcaseWingPhotoSide;
    assert.ok(photoSide === 'left' || photoSide === 'right');
    assert.notEqual(photoSide, whisperSide, 'Photo and whisper balance across opposite flanks');

    // Whisper hides 15s after it appeared while photo remains visible, then next whisper respects 45s SHOWCASE_WHISPER_CYCLE_MS
    ctrl._syncShowcaseAlbumVisuals(tWhisper1 + SHOWCASE_WHISPER_VISIBLE_MS + 100);
    assert.equal(ctrl.state.showcaseWhisperVisible, false);
    assert.equal(ctrl.state.showcaseWingPhotoVisible, true);
    ctrl._syncShowcaseAlbumVisuals(tWhisper1 + SHOWCASE_WHISPER_INITIAL_DELAY_MS + SHOWCASE_WHISPER_VISIBLE_MS + 500);
    assert.equal(ctrl.state.showcaseWhisperVisible, false, 'Subsequent whispers still wait SHOWCASE_WHISPER_CYCLE_MS (45s)');

    ctrl._syncShowcaseAlbumVisuals(tPhotoShown + SHOWCASE_WINGS_PHOTO_VISIBLE_MS + 100);
    assert.equal(ctrl.state.showcaseWingPhotoVisible, false);
    assert.equal(wingPhotoNode.classList.contains('is-visible'), false);

    // Next cycle advances to back.jpg after visible + cooldown
    ctrl._syncShowcaseAlbumVisuals(tPhotoShown + SHOWCASE_WINGS_PHOTO_VISIBLE_MS + SHOWCASE_WINGS_PHOTO_COOLDOWN_MS + 100);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ctrl.state.showcaseWingPhotoVisible, true);
    assert.equal(wingPhotoImgNode.src, 'https://cdn.example/back.jpg');

    // Simulated OLED horizontal pan encroaching within gutter evicts overlapping wing item cleanly
    const activeRect = UI._activeWingPhotoRect;
    if (activeRect.side === 'left') {
      dynamicCenterLeft = activeRect.left + activeRect.width + 10;
    } else {
      dynamicCenterRight = activeRect.left - 10;
    }
    UI.evictOverlappingShowcaseWings();
    assert.equal(wingPhotoNode.classList.contains('is-visible'), false);
    dynamicCenterLeft = 450;
    dynamicCenterRight = 990;

    // Default preloadImageCandidate path (without custom preloadFn) works cleanly without ReferenceError
    UI.showShowcaseWingPhoto = origShowWingPhoto;
    const defaultPreloadRes = await UI.showShowcaseWingPhoto({ url: 'https://cdn.example/default.jpg', kind: 'fanart' });
    assert.equal(defaultPreloadRes.applied, true);
    assert.equal(wingPhotoImgNode.src, 'https://cdn.example/default.jpg');

    // Failed preload logs wing_photo_skipped with reason to DebugLogger cleanly
    const prevDbg = globalThis.BluOSTV && globalThis.BluOSTV.DebugLogger;
    const testLogger = new DebugLogger.TrackDebugLogger();
    testLogger.startTrack('wing::band::record', { title: 'Wing', artist: 'Band', album: 'Record' });
    globalThis.BluOSTV.DebugLogger = testLogger;
    try {
      UI.showShowcaseWingPhoto = (item, opts) => origShowWingPhoto.call(UI, item, {
        ...(opts || {}),
        preloadFn: async (u) => ({ ok: false, reason: 'load_error', url: u })
      });
      ctrl.state.showcaseWingPhotoVisible = false;
      ctrl.state.lastShowcaseRotateAt = tPhotoShown - SHOWCASE_WINGS_PHOTO_COOLDOWN_MS - 100;
      ctrl._syncShowcaseAlbumVisuals(tPhotoShown + SHOWCASE_WINGS_PHOTO_VISIBLE_MS + 100);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(ctrl.state.showcaseWingPhotoVisible, false);
      const skipEvt = testLogger.getCurrentSession().events.find((e) => e.category === 'showcase' && e.event === 'wing_photo_skipped');
      assert.ok(skipEvt && skipEvt.data.reason === 'load_error');
    } finally {
      globalThis.BluOSTV.DebugLogger = prevDbg;
    }

    UI.showShowcaseWingPhoto = origShowWingPhoto;
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('Factual Album Tracklist View: MusicBrainz + BluOS Queue merge, multi-disc headers, live progress, and /Play?id jump', async () => {
  const Metadata = require('../js/metadata.js');
  const UI = require('../js/ui.js');
  const { MockBluOSServer } = MockBluOS;
  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(rootDir, 'css', 'styles.css'), 'utf8');

  // 1. Settings & DOM hooks
  assert.equal(Config.DEFAULT_SETTINGS.ui.enabledViews.tracklist, true);
  assert.equal(Config.normalizeEnabledViews({}).tracklist, true);
  assert.equal(Config.normalizeEnabledViews({ tracklist: false }).tracklist, false);
  assert.match(html, /id="set-enable-tracklist"/);
  assert.match(html, /id="view-tracklist"/);
  assert.match(css, /\.tracklist-row\.is-current/);

  // 2. MusicBrainz multi-disc tracklist fetch + album-scoped cache
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let releaseQueryCount = 0;
  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org/ws/2/release?release-group=rg-double')) {
        releaseQueryCount += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            releases: [{
              id: 'rel-double-1',
              title: 'The Lamb Lies Down',
              status: 'Official',
              date: '1974-11-22',
              'track-count': 3,
              media: [
                {
                  position: 1,
                  title: 'Part One',
                  tracks: [
                    { position: 1, number: '1', title: 'Track Alpha', length: 180000 },
                    { position: 2, number: '2', title: 'Track Beta', length: 240000 }
                  ]
                },
                {
                  position: 2,
                  title: 'Part Two',
                  tracks: [
                    { position: 1, number: '1', title: 'Track Gamma', length: 300000 }
                  ]
                }
              ]
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers(), text: async () => '{}' };
    }
  });

  const mbTracklist = await engine.fetchTracklist(
    { title: 'Track Beta', artist: 'Band One', album: 'The Lamb Lies Down' },
    { releaseGroupId: 'rg-double' }
  );
  assert.ok(mbTracklist);
  assert.equal(mbTracklist.discCount, 2);
  assert.equal(mbTracklist.tracks.length, 3);
  assert.equal(mbTracklist.totalDurationSecs, 720);
  assert.equal(mbTracklist.releaseYear, '1974');

  // Second track on same album hits cache with 0 network calls
  const mbTracklistCached = await engine.fetchTracklist(
    { title: 'Track Gamma', artist: 'Band One', album: 'The Lamb Lies Down' },
    { releaseGroupId: 'rg-double' }
  );
  assert.equal(releaseQueryCount, 1);
  assert.equal(mbTracklistCached.tracks.length, 3);

  // 3. Hybrid merge: BluOS Queue + MusicBrainz enrichment enables click-to-jump
  const queueJoined = Metadata.buildTracklistViewData({
    status: { title: 'Track Beta', artist: 'Band One', album: 'The Lamb Lies Down', song: 6, totlen: 240, canMovePlayback: true },
    mbTracklist,
    playlistQueue: {
      songs: [
        { id: 4, title: 'Other Artist Track', artist: 'Other', album: 'Other Album' },
        { id: 5, title: 'Track Alpha', artist: 'Band One', album: 'The Lamb Lies Down' },
        { id: 6, title: 'Track Beta', artist: 'Band One', album: 'The Lamb Lies Down' },
        { id: 7, title: 'Track Gamma', artist: 'Band One', album: 'The Lamb Lies Down' }
      ]
    },
    canMovePlayback: true,
    enablePlaybackControls: true
  });
  assert.ok(queueJoined);
  assert.equal(queueJoined.currentIndex, 1);
  assert.equal(queueJoined.trackNumber, 2);
  assert.equal(queueJoined.totalTracks, 3);
  assert.equal(queueJoined.priorElapsedSecs, 180);
  assert.equal(queueJoined.totalAlbumSecs, 720);
  assert.equal(queueJoined.canJump, true);
  assert.equal(queueJoined.tracks[0].status, 'played');
  assert.equal(queueJoined.tracks[0].queueSongId, 5);
  assert.equal(queueJoined.tracks[1].status, 'current');
  assert.equal(queueJoined.tracks[2].status, 'upcoming');

  // External Connect fallback (no queue): read-only MB tracklist still highlights active track
  const externalViewData = Metadata.buildTracklistViewData({
    status: { title: 'Track Gamma (2024 Remaster)', artist: 'Band One', album: 'The Lamb Lies Down', canMovePlayback: false },
    mbTracklist,
    playlistQueue: null,
    canMovePlayback: false,
    enablePlaybackControls: true
  });
  assert.ok(externalViewData);
  assert.equal(externalViewData.currentIndex, 2);
  assert.equal(externalViewData.priorElapsedSecs, 420);
  assert.equal(externalViewData.canJump, false);

  const builtViews = Metadata.buildAvailableViews({ tracklist: queueJoined }, { tracklist: true });
  assert.deepEqual(builtViews.views.map((v) => v.id), ['tracklist']);

  // 4. UI Rendering: <ol> semantic structure, multi-disc headings, clickable <button> inside <li>, live progress update
  function makeNode(tag) {
    const cls = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const n = {
      tagName: String(tag || 'div').toUpperCase(),
      childNodes: [],
      children: [],
      classList: {
        add: (...c) => c.forEach((x) => String(x).split(/\s+/).filter(Boolean).forEach((k) => cls.add(k))),
        remove: (...c) => c.forEach((k) => cls.delete(k)),
        toggle: (k, f) => (f ? cls.add(k) : cls.delete(k)),
        contains: (k) => cls.has(k)
      },
      style: {
        _map: new Map(),
        setProperty(k, v) { this._map.set(k, v); },
        getPropertyValue(k) { return this._map.get(k) || ''; }
      },
      set className(v) {
        cls.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((k) => cls.add(k));
      },
      get className() { return Array.from(cls).join(' '); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      click() {
        (listeners.get('click') || []).forEach((fn) => fn.call(n, {}));
      },
      appendChild(child) {
        this.childNodes.push(child);
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.childNodes.indexOf(child);
        if (idx !== -1) this.childNodes.splice(idx, 1);
        const cidx = this.children.indexOf(child);
        if (cidx !== -1) this.children.splice(cidx, 1);
      },
      get firstChild() { return this.childNodes[0] || null; },
      textContent: '',
      scrollTop: 0,
      scrollIntoView() {}
    };
    return n;
  }

  function findAll(node, pred, out = []) {
    if (!node) return out;
    if (pred(node)) out.push(node);
    for (const ch of node.childNodes || []) findAll(ch, pred, out);
    return out;
  }

  const prevDoc = global.document;
  const viewTracklistEl = makeNode('article');
  const stageFooterSource = makeNode('div');
  const cycleStatusNote = makeNode('div');
  const cycleStatusLabel = makeNode('span');
  cycleStatusNote.appendChild(cycleStatusLabel);
  cycleStatusNote.hidden = true;
  global.document = {
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => (
      id === 'view-tracklist'
        ? viewTracklistEl
        : (id === 'stage-footer-source'
          ? stageFooterSource
          : (id === 'cycle-status-note'
            ? cycleStatusNote
            : (id === 'cycle-status-label' ? cycleStatusLabel : null)))
    )
  };

  try {
    const jumpedIds = [];
    UI._handlers = { onPlayQueueTrack: (id) => jumpedIds.push(id) };
    UI._renderedSignatures = {};
    UI._viewHeaderSources = {};
    UI.renderViewContent({ id: 'tracklist', title: 'Album Tracklist', tabLabel: 'Tracklist', type: 'tracklist', data: queueJoined });

    const discHeadings = findAll(viewTracklistEl, (n) => n.tagName === 'H3');
    assert.equal(discHeadings.length, 2);
    assert.match(discHeadings[0].textContent, /Disc 1/);
    assert.match(discHeadings[1].textContent, /Disc 2/);

    const buttons = findAll(viewTracklistEl, (n) => n.tagName === 'BUTTON' && n.classList.contains('tracklist-row'));
    assert.equal(buttons.length, 3);
    assert.equal(buttons[1].getAttribute('aria-current'), 'true');
    assert.ok(buttons[0].classList.contains('is-played'));
    assert.ok(buttons[2].classList.contains('is-upcoming'));

    buttons[2].click();
    assert.deepEqual(jumpedIds, [7]);

    const pills = findAll(viewTracklistEl, (n) => n.classList.contains('meta-pill'));
    assert.equal(pills.length, 0);

    const subtitleEl = findAll(viewTracklistEl, (n) => n.classList.contains('tracklist-subtitle'))[0];
    assert.ok(subtitleEl);
    assert.equal(subtitleEl.textContent, '1974 \u00B7 3 tracks');

    UI.updateTracklistProgress(45);
    const elapsedEl = findAll(viewTracklistEl, (n) => n.classList.contains('tracklist-time-elapsed'))[0];
    const totalEl = findAll(viewTracklistEl, (n) => n.classList.contains('tracklist-time-total'))[0];
    const remainingEls = findAll(viewTracklistEl, (n) => n.classList.contains('tracklist-time-remaining'));
    assert.ok(elapsedEl && totalEl);
    assert.equal(remainingEls.length, 0);
    assert.equal(elapsedEl.textContent, '03:45'); // (180 + 45)s = 225s
    assert.equal(totalEl.textContent, '12:00'); // 720s

    const albumBar = findAll(viewTracklistEl, (n) => n.classList.contains('tracklist-album-bar'))[0];
    assert.ok(albumBar);
    assert.equal(albumBar.getAttribute('role'), 'progressbar');
    assert.equal(albumBar.getAttribute('aria-valuenow'), '225');
    assert.equal(albumBar.getAttribute('aria-valuetext'), '03:45 of 12:00');
    const segs = findAll(albumBar, (n) => n.classList.contains('tracklist-album-seg'));
    assert.equal(segs.length, 3);
    assert.equal(segs[0].style.flexGrow, '180');
    assert.equal(segs[1].style.flexGrow, '240');
    assert.equal(segs[2].style.flexGrow, '300');
    const fills = findAll(albumBar, (n) => n.classList.contains('tracklist-album-seg-fill'));
    assert.equal(fills[0].style.width, '100%');
    assert.equal(fills[1].style.width, '18.8%'); // 45 / 240 = 18.75%
    assert.equal(fills[2].style.width, '0%');

    // Fuzzy/feat. title merge + releaseId direct lookup when queue differs in count
    const featQueueMerged = Metadata.buildTracklistViewData({
      status: { title: 'Track Alpha (feat. Guest)', artist: 'Band One', album: 'The Lamb Lies Down', totlen: 180, canMovePlayback: true },
      mbTracklist,
      playlistQueue: {
        songs: [
          { id: 10, title: 'Track Alpha (feat. Guest)', artist: 'Band One', album: 'The Lamb Lies Down' },
          { id: 11, title: 'Track Gamma', artist: 'Band One', album: 'The Lamb Lies Down' }
        ]
      },
      canMovePlayback: true,
      enablePlaybackControls: true
    });
    assert.equal(featQueueMerged.tracks[0].durationSecs, 180);
    assert.equal(featQueueMerged.tracks[1].durationSecs, 300);

    // Non-clickable render when canJump === false
    UI._renderedSignatures = {};
    UI.renderViewContent({ id: 'tracklist', title: 'Album Tracklist', tabLabel: 'Tracklist', type: 'tracklist', data: externalViewData });
    assert.equal(findAll(viewTracklistEl, (n) => n.tagName === 'BUTTON').length, 0);

    // Stage footer source badge and cycle-status-note relocation
    UI._updateStageFooterSource('tracklist');
    assert.equal(stageFooterSource.hidden, false);
    assert.equal(findAll(stageFooterSource, (n) => n.classList.contains('source-badge')).length, 1);
    UI._updateStageFooterSource('unknown-view');
    assert.equal(stageFooterSource.hidden, true);
    assert.equal(stageFooterSource.childNodes.length, 0);

    // Lyrics, Artist, and Album views place source chip in stage footer rather than in-view header
    const lyricsPanel = makeNode('article');
    UI._renderLyricsView(lyricsPanel, { synced: false, plainLyrics: 'Line 1\nLine 2', sourceLabel: 'LRCLIB' });
    assert.equal(findAll(lyricsPanel, (n) => n.classList.contains('source-badge')).length, 1);
    assert.equal(findAll(lyricsPanel, (n) => n.classList.contains('source-badge') && n.classList.contains('is-unsynced')).length, 1);
    UI._updateStageFooterSource('lyrics');
    assert.equal(stageFooterSource.hidden, false);
    assert.equal(stageFooterSource.childNodes[0].textContent, 'LRCLIB');

    const syncedLyricsPanel = makeNode('article');
    UI._renderLyricsView(syncedLyricsPanel, { synced: true, lines: [{ time: 1, text: 'Line 1' }], sourceLabel: 'LRCLIB' });
    assert.equal(findAll(syncedLyricsPanel, (n) => n.classList.contains('source-badge')).length, 0);

    const artistPanel = makeNode('article');
    UI._renderArtistView(artistPanel, { name: 'Artist', bio: 'Bio', sourceLabel: 'Wikipedia' });
    assert.equal(findAll(artistPanel, (n) => n.classList.contains('source-badge')).length, 0);
    UI._updateStageFooterSource('artist');
    assert.equal(stageFooterSource.hidden, false);
    assert.equal(stageFooterSource.childNodes[0].textContent, 'Wikipedia');

    const albumPanel = makeNode('article');
    UI._renderAlbumView(albumPanel, { title: 'Album', review: 'Review', sourceLabel: 'TheAudioDB', isAiGenerated: false });
    assert.equal(findAll(albumPanel, (n) => n.classList.contains('source-badge')).length, 0);
    UI._updateStageFooterSource('album');
    assert.equal(stageFooterSource.hidden, false);
    assert.equal(stageFooterSource.childNodes[0].textContent, 'TheAudioDB');

    UI.setCyclePausedState(true);
    assert.equal(cycleStatusLabel.textContent, 'Paused');
    assert.equal(cycleStatusNote.hidden, false);
    UI.setCyclePausedState(false);
    assert.equal(cycleStatusLabel.textContent, '');
    assert.equal(cycleStatusNote.hidden, true);
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }

  // 5. MockBluOSServer /Play?id=... and BluOSController.playQueueSong
  const server = new MockBluOSServer();
  const jumpRes = await server.handleRequest(new URL('http://127.0.0.1:11000/Play?id=2'));
  assert.equal(jumpRes.status, 200);
  assert.equal(server.trackIndex, 2);
  assert.equal(server.secs, 0);

  // 6. Vinyl A1/A2/B1 side lettering normalized to normal sequential numeric track numbers
  const vinylCache = new TTLIndexedDBCache({ indexedDB: null });
  await vinylCache.init();
  const vinylEngine = new MetadataEngine({
    cache: vinylCache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org/ws/2/release?release-group=rg-vinyl-only')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            releases: [{
              id: 'rel-lp',
              title: 'Wax Record',
              status: 'Official',
              media: [
                {
                  position: 1,
                  format: '12" Vinyl',
                  tracks: [
                    { position: 1, number: 'A1', title: 'Side A Open', length: 190000 },
                    { position: 2, number: 'A2', title: 'Side A Second', length: 210000 }
                  ]
                },
                {
                  position: 2,
                  format: '12" Vinyl',
                  tracks: [
                    { position: 1, number: 'B1', title: 'Side B Open', length: 230000 }
                  ]
                }
              ]
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers(), text: async () => '{}' };
    }
  });
  const vinylTracklist = await vinylEngine.fetchTracklist(
    { title: 'Side B Open', artist: 'Wax Artist', album: 'Wax Record' },
    { releaseGroupId: 'rg-vinyl-only' }
  );
  assert.ok(vinylTracklist);
  assert.equal(vinylTracklist.discCount, 1);
  assert.deepEqual(vinylTracklist.tracks.map((t) => t.numberLabel), ['1', '2', '3']);

  // 7. Genesis regression: 8-track queue with separate Cinema Show + Aisle of Plenty vs 7-track MB medley
  // keeps sequential 1..8 numbers and prevents short queue items from stealing the combined medley duration.
  const genesisMerged = Metadata.buildTracklistViewData({
    status: { title: 'Firth of Fifth', artist: 'Genesis', album: 'Selling England by the Pound', song: 2, canMovePlayback: true },
    mbTracklist: {
      releaseYear: '1973',
      discCount: 1,
      tracks: [
        { position: 1, numberLabel: '1', discNumber: 1, title: 'Dancing With the Moonlit Knight', durationSecs: 484 },
        { position: 2, numberLabel: '2', discNumber: 1, title: 'I Know What I Like (In Your Wardrobe)', durationSecs: 247 },
        { position: 3, numberLabel: '3', discNumber: 1, title: 'Firth of Fifth', durationSecs: 576 },
        { position: 4, numberLabel: '4', discNumber: 1, title: 'More Fool Me', durationSecs: 190 },
        { position: 5, numberLabel: '5', discNumber: 1, title: 'The Battle of Epping Forest', durationSecs: 708 },
        { position: 6, numberLabel: '6', discNumber: 1, title: 'After the Ordeal', durationSecs: 256 },
        { position: 7, numberLabel: '7', discNumber: 1, title: 'The Cinema Show / Aisle of Plenty', durationSecs: 759 }
      ]
    },
    playlistQueue: {
      songs: [
        { id: 0, title: 'Dancing with the Moonlit Knight', artist: 'Genesis', album: 'Selling England by the Pound', totlen: 484 },
        { id: 1, title: 'I Know What I Like (In Your Wardrobe)', artist: 'Genesis', album: 'Selling England by the Pound', totlen: 247 },
        { id: 2, title: 'Firth of Fifth', artist: 'Genesis', album: 'Selling England by the Pound', totlen: 576 },
        { id: 3, title: 'More Fool Me', artist: 'Genesis', album: 'Selling England by the Pound', totlen: 190 },
        { id: 4, title: 'The Battle of Epping Forest', artist: 'Genesis', album: 'Selling England by the Pound', totlen: 708 },
        { id: 5, title: 'After the Ordeal', artist: 'Genesis', album: 'Selling England by the Pound', totlen: 256 },
        { id: 6, title: 'The Cinema Show', artist: 'Genesis', album: 'Selling England by the Pound', totlen: 666 },
        { id: 7, title: 'Aisle of Plenty', artist: 'Genesis', album: 'Selling England by the Pound', totlen: 93 }
      ]
    },
    canMovePlayback: true,
    enablePlaybackControls: true
  });
  assert.deepEqual(genesisMerged.tracks.map((t) => t.numberLabel), ['1', '2', '3', '4', '5', '6', '7', '8']);
  assert.equal(genesisMerged.tracks[6].durationSecs, 666);
  assert.equal(genesisMerged.tracks[7].durationSecs, 93);
});

test('Editorial prose 2-tier density: applies is-long-prose only on long Artist, Album, and Consolidated views and resets on short entries', () => {
  const rootDir = path.resolve(__dirname, '..');
  const css = fs.readFileSync(path.join(rootDir, 'css', 'styles.css'), 'utf8');
  assert.match(css, /\.is-long-prose\s+\.editorial-prose\s*\{[\s\S]*?font-size:\s*1\.35rem;/);
  assert.match(css, /\.is-long-prose\s+\.editorial-prose\s*\{[\s\S]*?max-inline-size:\s*68ch;/);
  assert.match(css, /\.is-long-prose\s+\.artist-banner-wrap\s*\{[\s\S]*?max-height:\s*240px;/);

  const UI = require('../js/ui.js');
  function createFakeEl(tagName, withClassList) {
    const node = {
      tagName: String(tagName || 'div').toUpperCase(),
      className: '',
      textContent: '',
      children: [],
      attributes: {},
      style: {},
      appendChild(child) { this.children.push(child); return child; },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      removeAttribute(k) { delete this.attributes[k]; },
      addEventListener() {},
      removeChild(c) {
        const idx = this.children.indexOf(c);
        if (idx >= 0) this.children.splice(idx, 1);
      },
      get firstChild() { return this.children[0] || null; }
    };
    if (withClassList) {
      node.classList = {
        toggle(cls, force) {
          const parts = String(node.className || '').split(/\s+/).filter(Boolean);
          const idx = parts.indexOf(cls);
          const enable = force === undefined ? idx === -1 : Boolean(force);
          if (enable && idx === -1) parts.push(cls);
          if (!enable && idx !== -1) parts.splice(idx, 1);
          node.className = parts.join(' ');
          return enable;
        }
      };
    }
    return node;
  }

  const prevDoc = global.document;
  global.document = {
    createElement: (tag) => createFakeEl(tag, false),
    getElementById: () => null
  };
  try {
    const shortBio = 'A'.repeat(240);
    const longBio = ('Long verified Wikipedia artist biography sentence with historical context. ').repeat(12).trim();

    // 1. Artist view toggles is-long-prose on and off across re-renders (className fallback)
    const artistPanel = createFakeEl('article', false);
    artistPanel.className = 'stage-view';
    UI._renderArtistView(artistPanel, { name: 'Short Artist', bio: shortBio });
    assert.equal(artistPanel.className.includes('is-long-prose'), false);

    UI._renderArtistView(artistPanel, { name: 'Long Artist', bio: longBio });
    assert.equal(artistPanel.className.includes('is-long-prose'), true);

    UI._renderArtistView(artistPanel, { name: 'Short Again', bio: shortBio });
    assert.equal(artistPanel.className.includes('is-long-prose'), false);

    // 2. Album view evaluates combined description + criticReview (classList path)
    const albumPanel = createFakeEl('article', true);
    albumPanel.className = 'stage-view';
    UI._renderAlbumView(albumPanel, {
      title: 'Concise Album',
      description: 'Short overview.',
      criticReview: 'Short acclaim.'
    });
    assert.equal(albumPanel.className.includes('is-long-prose'), false);

    UI._renderAlbumView(albumPanel, {
      title: 'Verbose Album',
      description: ('Detailed album background paragraph covering recording sessions. ').repeat(7).trim(),
      criticReview: ('Detailed critical retrospective reviewing arrangement and production. ').repeat(6).trim()
    });
    assert.equal(albumPanel.className.includes('is-long-prose'), true);

    // 3. Consolidated Artist & Album view evaluates combined prose across both blocks
    const combinedPanel = createFakeEl('article', true);
    combinedPanel.className = 'stage-view';
    UI._renderConsolidatedView(combinedPanel, {
      artist: { name: 'Artist', bio: 'Short artist blurb.' },
      album: { title: 'Album', review: 'Short album blurb.' }
    });
    assert.equal(combinedPanel.className.includes('is-long-prose'), false);

    UI._renderConsolidatedView(combinedPanel, {
      artist: { name: 'Artist', bio: ('Artist career note with multiple sentences. ').repeat(9).trim() },
      album: { title: 'Album', review: ('Album context note with multiple sentences. ').repeat(9).trim() }
    });
    assert.equal(combinedPanel.className.includes('is-long-prose'), true);
  } finally {
    global.document = prevDoc;
  }
});

test('AppController auto-cycle re-entry advances Track Stories and Liner Gallery cards across passes', async () => {
  const { AppController } = require('../js/app.js');
  const { AlbumSessionTracker } = require('../js/album-session.js');

  const prevUi = global.BluOSTV && global.BluOSTV.UI;
  let activeCardIdx = 0;
  let activeGalleryIdx = 0;
  let galleryImmediateCalls = [];

  global.BluOSTV = global.BluOSTV || {};
  global.BluOSTV.UI = {
    switchStageView(_id, opts) { if (opts && opts.onAfterDomUpdate) opts.onAfterDomUpdate(); },
    renderStageNavigation() {},
    renderAllViews() {},
    clearStageViews() {},
    clearShowcaseWings() {},
    hideShowcaseWingWhisper() {},
    setCyclePausedState() {},
    setShowcaseMode() {},
    setShowcaseOledDimmed() {},
    setShowcaseAlbumVisuals() {},
    renderAlbumSessionBadge() {},
    recenterActiveLyric() {},
    highlightLyricLine() {},
    renderNowPlaying() {},
    updateClock() {},
    setPixelOrbitOffset() {},
    setOledMirrored() {},
    setScreensaverActive() {},
    isSettingsOpen: () => false,
    getActiveAnecdoteCardIndex: () => activeCardIdx,
    selectAnecdoteCard(idx) {
      activeCardIdx = ((Number(idx) || 0) % 3 + 3) % 3;
      return activeCardIdx;
    },
    getAnecdoteCardCount: () => 3,
    getActiveGalleryIndex: () => activeGalleryIdx,
    selectGalleryItem(idx, opts) {
      activeGalleryIdx = ((Number(idx) || 0) % 3 + 3) % 3;
      galleryImmediateCalls.push(Boolean(opts && opts.immediate));
      return Promise.resolve(activeGalleryIdx);
    },
    getGalleryItemCount: () => 3
  };

  try {
    const ctrl = new AppController();
    ctrl.albumSessionTracker = new AlbumSessionTracker();
    ctrl.albumSessionTracker.onTrackChanged({ title: "Appena un po'", artist: 'PFM', album: 'Per Un Amico', totlen: 464 }, 1000);
    ctrl.state.currentTrackKey = "appena un po'::pfm::per un amico";
    ctrl.state.settings = { ui: { viewMode: 'cycling', autoCycleIntervalSeconds: 20, enabledViews: { lyrics: true, anecdotes: true, artist: true, gallery: true } } };
    ctrl.state.availableViews = [
      { id: 'lyrics', type: 'lyrics', title: 'Lyrics' },
      { id: 'anecdotes', type: 'anecdotes', title: 'Track Stories' },
      { id: 'artist', type: 'artist', title: 'Artist Profile' },
      { id: 'gallery', type: 'gallery', title: 'Liner Gallery' }
    ];
    ctrl.state.currentMetadata = {
      track: { title: "Appena un po'", artist: 'PFM', album: 'Per Un Amico' },
      anecdotes: {
        source: 'gemini',
        items: [
          { title: 'Story One', category: 'Songwriting', body: 'First story body.' },
          { title: 'Story Two', category: 'History', body: 'Second story body.' },
          { title: 'Story Three', category: 'Studio Craft', body: 'Third story body.' }
        ]
      },
      gallery: {
        source: 'bluos',
        items: [{ url: 'a.jpg' }, { url: 'b.jpg' }, { url: 'c.jpg' }]
      }
    };
    ctrl.state.currentViewId = 'lyrics';

    // 1. First visit to Stories (manual or auto) stays on Story 1 (index 0) and marks it seen
    ctrl.selectViewById('anecdotes', { manual: true });
    assert.equal(activeCardIdx, 0);
    assert.equal(ctrl.state.anecdoteViewShownThisTrack, true);
    assert.deepEqual(ctrl.albumSessionTracker.seenStoryTopics.map((t) => t.title), ['Story One']);

    // 1b. Housekeeping loop must NOT cycle through all stories in-place while staying on Stories (e.g. during 60s manual override)
    const prevSetInterval = global.setInterval;
    const prevClearInterval = global.clearInterval;
    const prevDateNow = Date.now;
    let tickFn = null;
    let fakeNow = Date.now();
    global.setInterval = (fn) => { tickFn = fn; return 123; };
    global.clearInterval = () => {};
    Date.now = () => fakeNow;
    try {
      ctrl.state.lastViewSwitchAt = fakeNow;
      ctrl.state.lastAnecdoteSwitchAt = fakeNow;
      ctrl.state.manualOverrideUntil = fakeNow + 60000;
      ctrl._startHousekeepingLoop();
      fakeNow += 30000;
      tickFn();
      assert.equal(ctrl.state.currentViewId, 'anecdotes');
      assert.equal(activeCardIdx, 0, 'Stories must not auto-step in-place after 25s while on Stories');
      fakeNow += 35000;
      tickFn();
      assert.equal(ctrl.state.currentViewId, 'artist', 'After manualOverrideUntil expires, cycle moves away from Stories');
    } finally {
      global.setInterval = prevSetInterval;
      global.clearInterval = prevClearInterval;
      Date.now = prevDateNow;
      ctrl._tickTimer = null;
    }

    // 2. First visit to Gallery stays on item 0
    ctrl.selectViewById('gallery', { manual: false });
    assert.equal(activeGalleryIdx, 0);
    assert.equal(ctrl.state.galleryViewShown, true);

    // 3. Auto-cycle returns to Stories -> advances to Story 2 (index 1) and records it
    ctrl.selectViewById('anecdotes', { manual: false });
    assert.equal(activeCardIdx, 1);
    assert.deepEqual(ctrl.albumSessionTracker.seenStoryTopics.map((t) => t.title), ['Story One', 'Story Two']);

    // 4. Manual switch away and back to Stories does NOT skip Story 2
    ctrl.selectViewById('artist', { manual: true });
    ctrl.selectViewById('anecdotes', { manual: true });
    assert.equal(activeCardIdx, 1);

    // 5. Auto-cycle returns to Gallery -> advances to item 1 with immediate=true
    ctrl.selectViewById('gallery', { manual: false });
    assert.equal(activeGalleryIdx, 1);
    assert.equal(galleryImmediateCalls[galleryImmediateCalls.length - 1], true);

    // 6. Auto-cycle returns to Stories again -> advances to Story 3 (index 2), then wraps to Story 1 (index 0)
    ctrl.selectViewById('artist', { manual: false });
    ctrl.selectViewById('anecdotes', { manual: false });
    assert.equal(activeCardIdx, 2);
    assert.deepEqual(ctrl.albumSessionTracker.seenStoryTopics.map((t) => t.title), ['Story One', 'Story Two', 'Story Three']);

    ctrl.selectViewById('artist', { manual: false });
    ctrl.selectViewById('anecdotes', { manual: false });
    assert.equal(activeCardIdx, 0);

    // 7. Manual card override protects user-selected card until expired
    ctrl.selectAnecdoteCard(2, { manual: true });
    assert.equal(activeCardIdx, 2);
    ctrl.selectViewById('artist', { manual: false });
    ctrl.selectViewById('anecdotes', { manual: false });
    assert.equal(activeCardIdx, 2, 'Recent manual card selection must not be overridden on auto-cycle re-entry');

    ctrl.state.anecdoteManualOverrideUntil = Date.now() - 1;
    ctrl.selectViewById('artist', { manual: false });
    ctrl.selectViewById('anecdotes', { manual: false });
    assert.equal(activeCardIdx, 0, 'Once manual override expires, auto-cycle re-entry resumes advancing');

    // 8. Same-album track change (while albumSession is active) preserves galleryViewShown when gallery is preserved, while resetting anecdoteViewShownThisTrack
    ctrl.albumSessionTracker.updatePlaybackProgress(100);
    ctrl.albumSessionTracker.onTrackChanged({ title: "Appena un po' 2", artist: 'PFM', album: 'Per Un Amico', totlen: 300 }, 200000);
    assert.equal(ctrl.albumSessionTracker.active, true);
    ctrl.albumSessionTracker.updatePlaybackProgress(100);
    ctrl._onTrackChanged("appena un po' 3::pfm::per un amico", { title: "Appena un po' 3", artist: 'PFM', album: 'Per Un Amico', totlen: 300 });
    assert.equal(ctrl.state.anecdoteViewShownThisTrack, false);
    assert.equal(ctrl.state.galleryViewShown, true);

    // 9. Different-album track change resets both anecdoteViewShownThisTrack and galleryViewShown
    ctrl._onTrackChanged('next track::other artist::other album', { title: 'Next Track', artist: 'Other Artist', album: 'Other Album' });
    assert.equal(ctrl.state.anecdoteViewShownThisTrack, false);
    assert.equal(ctrl.state.galleryViewShown, false);
  } finally {
    global.BluOSTV.UI = prevUi;
  }
});

test('buildAvailableViews orders all views as Lyrics, Credits, Stories, Album/Overview, Tracklist, Artist, Gallery, Related', () => {
  const longText = 'A'.repeat(450);
  const fullMeta = {
    lyrics: { synced: false, plainLyrics: 'Line 1\nLine 2' },
    credits: { production: [{ name: 'Producer', role: 'Producer' }] },
    anecdotes: { items: [{ title: 'Story', category: 'History', body: 'Story body.' }] },
    album: { description: longText },
    tracklist: { tracks: [{ title: 'Track 1' }, { title: 'Track 2' }] },
    artist: { bio: longText },
    gallery: { primaryUrl: 'https://example.com/front.jpg', items: [{ url: 'https://example.com/back.jpg', kind: 'back' }] },
    related: { artists: [{ name: 'Similar Artist' }] }
  };

  const fullBuilt = buildAvailableViews(fullMeta);
  assert.deepEqual(
    fullBuilt.views.map((v) => v.id),
    ['lyrics', 'credits', 'anecdotes', 'album', 'tracklist', 'artist', 'gallery', 'related']
  );

  const consolidatedMeta = Object.assign({}, fullMeta, {
    album: { description: 'Short album blurb.' },
    artist: { bio: 'Short artist bio.' }
  });
  const consolidatedBuilt = buildAvailableViews(consolidatedMeta);
  assert.deepEqual(
    consolidatedBuilt.views.map((v) => v.id),
    ['lyrics', 'credits', 'anecdotes', 'artist-album', 'tracklist', 'gallery', 'related']
  );
});

test('Credits view header renders non-sticky view-heading with "Album: <Title>" for album-level credits and track title for track-level credits (no chips or date)', async () => {
  const UI = require('../js/ui.js');
  function makeNode(tag) {
    const cls = new Set();
    const attrs = new Map();
    const n = {
      tagName: String(tag || 'div').toUpperCase(),
      childNodes: [],
      children: [],
      classList: {
        add: (...c) => c.forEach((k) => cls.add(k)),
        remove: (...c) => c.forEach((k) => cls.delete(k)),
        toggle: (k, f) => (f ? cls.add(k) : cls.delete(k)),
        contains: (k) => cls.has(k)
      },
      set className(v) {
        cls.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((k) => cls.add(k));
      },
      get className() { return Array.from(cls).join(' '); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(child) {
        this.childNodes.push(child);
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.childNodes.indexOf(child);
        if (idx !== -1) this.childNodes.splice(idx, 1);
        const cidx = this.children.indexOf(child);
        if (cidx !== -1) this.children.splice(cidx, 1);
      },
      get firstChild() { return this.childNodes[0] || null; },
      textContent: '',
      scrollTop: 0
    };
    return n;
  }

  function findAll(node, pred, out = []) {
    if (!node) return out;
    if (pred(node)) out.push(node);
    for (const ch of node.childNodes || []) findAll(ch, pred, out);
    return out;
  }

  const prevDoc = global.document;
  const viewCreditsEl = makeNode('article');
  const stageFooterSource = makeNode('div');
  global.document = {
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => (
      id === 'view-credits'
        ? viewCreditsEl
        : (id === 'stage-footer-source' ? stageFooterSource : null)
    )
  };

  try {
    UI._renderedSignatures = {};
    UI._viewHeaderSources = {};

    // 1. Mock album-level credits (Northern Telemetry) -> "Album: Northern Telemetry", no meta-pill chips, no date
    const albumMeta = MockBluOS.getMockMetadata(MockBluOS.MOCK_TRACKS[0]);
    assert.equal(albumMeta.credits.scope, 'album');
    UI.renderViewContent({ id: 'credits', title: 'Credits & Personnel', tabLabel: 'Credits', type: 'credits', data: albumMeta.credits });

    let headerRow = findAll(viewCreditsEl, (n) => n.classList.contains('credits-header-row'))[0];
    let heading = findAll(viewCreditsEl, (n) => n.tagName === 'H2' && n.classList.contains('view-heading'))[0];
    assert.ok(headerRow, 'Should render credits-header-row');
    assert.ok(heading, 'Should render h2.view-heading');
    assert.equal(heading.textContent, 'Album: Northern Telemetry');
    assert.equal(findAll(viewCreditsEl, (n) => n.classList.contains('meta-pill')).length, 0);
    assert.equal(findAll(viewCreditsEl, (n) => String(n.textContent || '').includes('2021-10-08')).length, 0);

    // 2. Album Wikipedia disambiguated title ("Mezzanine (album)") strips trailing (album)
    UI.renderViewContent({
      id: 'credits',
      data: {
        scope: 'album',
        releaseTitle: 'Mezzanine (album)',
        releaseDate: '1998-04-20',
        production: [{ name: 'Neil Davidge', roles: ['Producer'] }]
      }
    });
    heading = findAll(viewCreditsEl, (n) => n.tagName === 'H2' && n.classList.contains('view-heading'))[0];
    assert.equal(heading.textContent, 'Album: Mezzanine');

    // 3. Track-level MusicBrainz credits show trackTitle, not Album: <releaseTitle>
    UI.renderViewContent({
      id: 'credits',
      data: {
        scope: 'track',
        trackTitle: 'Karma Police',
        releaseTitle: 'OK Computer',
        releaseDate: '1997-06-16',
        performers: [{ name: 'Jonny Greenwood', roles: ['Guitar'] }]
      }
    });
    heading = findAll(viewCreditsEl, (n) => n.tagName === 'H2' && n.classList.contains('view-heading'))[0];
    assert.equal(heading.textContent, 'Karma Police');
    assert.equal(findAll(viewCreditsEl, (n) => n.classList.contains('meta-pill')).length, 0);

    // 4. Album Wikipedia fallback in MetadataEngine marks scope='album'
    const storage = createMemoryStorage();
    Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '' } }, storage);
    const cache = new TTLIndexedDBCache({ indexedDB: null });
    await cache.init();
    const engine = new MetadataEngine({
      cache,
      musicBrainzMinIntervalMs: 0,
      getSettings: () => Config.loadSettings(storage),
      fetchFn: async (url) => {
        const u = String(url);
        if (u.includes('en.wikipedia.org/w/api.php') && u.includes('Coat%20of%20Many%20Colors') && u.includes('action=query')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              query: {
                pages: {
                  '1': {
                    pageid: 1,
                    title: 'Coat of Many Colors',
                    revisions: [{
                      slots: {
                        main: {
                          '*': '{{Infobox album\n| name = Coat of Many Colors\n| artist = [[Dolly Parton]]\n| producer = [[Bob Ferguson]]\n}}'
                        }
                      }
                    }]
                  }
                }
              }
            })
          };
        }
        return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
      }
    });
    const albumFallbackCredits = await engine.fetchCredits({
      title: 'Missing Track',
      artist: 'Dolly Parton',
      album: 'Coat of Many Colors'
    });
    assert.equal(albumFallbackCredits.scope, 'album');
    assert.equal(albumFallbackCredits.releaseTitle, 'Coat of Many Colors');

    // 5. CSS rule for .credits-header-row is present and not sticky
    const cssText = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');
    const ruleMatch = cssText.match(/\.credits-header-row\s*\{[\s\S]*?\}/);
    assert.ok(ruleMatch, 'css/styles.css should define .credits-header-row');
    assert.equal(/position\s*:\s*sticky/i.test(ruleMatch[0]), false, '.credits-header-row must not be sticky');
  } finally {
    global.document = prevDoc;
  }
});

test('Credits Delta: quoted (on "...") scoping fix, songwriter pinning, core baseline folding, and flat fallback', () => {
  const Metadata = require('../js/metadata.js');
  const AlbumSession = require('../js/album-session.js');
  const UI = require('../js/ui.js');
  const DebugLogger = require('../js/logger.js');

  // 1. Marillion-style parenthesized (on "...") filtering removes other tracks & flags matching trackScopedEntries
  const wikiText = [
    '== Personnel ==',
    '* [[Steve Hogarth]] – vocals',
    '* [[Phil Todd]] – saxophone (on "This Strange Engine")',
    '* [[Tim Perkins]] – balalaika (on "Estonia")',
    '* [[Charlton & Newbottle School Choir]] – choir (on "Man of a Thousand Faces")'
  ].join('\n');
  const parsed = Metadata.parseWikipediaCredits(wikiText, { trackTitle: 'This Strange Engine (2024 Remix)', artistName: 'Marillion' });
  const result = parsed.collector.toResult();
  const names = result.performers.map((p) => p.name);
  assert.equal(names.includes('Phil Todd'), true);
  assert.equal(names.includes('Tim Perkins'), false);
  assert.equal(names.includes('Charlton & Newbottle School Choir'), false);
  assert.deepEqual(result.trackScopedEntries, ['phil todd::saxophone']);

  // 2. AlbumSessionTracker.computeCreditsDelta pins songwriters, highlights new writers, folds core performers
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('t1::band::alp', { title: 'Track 1', artist: 'Band', album: 'Alp' });
  const tracker = new AlbumSession.AlbumSessionTracker({ logger });
  tracker.onTrackChanged({ title: 'Track 1', artist: 'Band', album: 'Alp', totlen: 200 }, 1000);

  const c1 = {
    songwriting: [{ name: 'Lennon', roles: ['Writer'] }, { name: 'McCartney', roles: ['Writer'] }],
    performers: [{ name: 'John', roles: ['Guitar'] }, { name: 'Paul', roles: ['Bass'] }],
    production: [{ name: 'George Martin', roles: ['Producer'] }],
    other: []
  };
  const d1 = tracker.computeCreditsDelta('t1::band::alp', c1);
  assert.equal(d1.active, true);
  assert.equal(d1.hasUniquePerformer, false);
  assert.deepEqual(d1.writtenBy.map((x) => x.name), ['Lennon', 'McCartney']);
  assert.deepEqual(d1.thisTrack, []);
  assert.deepEqual(d1.coreLineup.map((x) => x.name), ['John', 'Paul', 'George Martin']);

  tracker.onTrackChanged({ title: 'Track 2', artist: 'Band', album: 'Alp', totlen: 210 }, 60000);
  const c2 = {
    songwriting: [{ name: 'Harrison', roles: ['Writer'] }],
    performers: [
      { name: 'John', roles: ['Guitar'] },
      { name: 'Paul', roles: ['Bass'] },
      { name: 'Eric Clapton', roles: ['Lead Guitar'] }
    ],
    production: [{ name: 'George Martin', roles: ['Producer'] }],
    other: []
  };
  const d2 = tracker.computeCreditsDelta('t2::band::alp', c2);
  assert.equal(d2.active, true);
  assert.equal(d2.hasUniquePerformer, true);
  const harrison = d2.writtenBy.find((x) => x.name === 'Harrison');
  const clapton = d2.thisTrack.find((x) => x.name === 'Eric Clapton');
  assert.ok(harrison && harrison.isNewForAlbum === true && harrison.isSongwriting === true);
  assert.equal(d2.thisTrack.length, 1);
  assert.ok(clapton && clapton.isSongwriting === false);
  assert.deepEqual(d2.coreLineup.map((x) => x.name), ['John', 'Paul', 'George Martin']);

  // Track 3 repeating writers still stay in calm writtenBy (never highlighted in thisTrack, never demoted to coreLineup)
  tracker.onTrackChanged({ title: 'Track 3', artist: 'Band', album: 'Alp', totlen: 220 }, 120000);
  const d3 = tracker.computeCreditsDelta('t3::band::alp', c1);
  assert.equal(d3.active, true);
  assert.equal(d3.hasUniquePerformer, false);
  assert.equal(d3.writtenBy.some((x) => x.name === 'Lennon' && x.isSongwriting), true);
  assert.equal(d3.writtenBy.find((x) => x.name === 'Lennon').isNewForAlbum, false);
  assert.deepEqual(d3.thisTrack, []);

  const deltaDecision = logger.getCurrentSession().decisions.find((d) => d.scope === 'albumSession' && d.decision === 'credits_delta_computed');
  assert.ok(deltaDecision && deltaDecision.detail && deltaDecision.detail.detail && typeof deltaDecision.detail.detail.writtenByCount === 'number');

  // 3. UI Rendering: calm Written By + highlighted This Track (only on guest/delta) + calm Core Album Lineup vs flat fallback
  function makeNode(tag) {
    const cls = new Set();
    const attrs = new Map();
    const n = {
      tagName: String(tag || 'div').toUpperCase(),
      childNodes: [],
      classList: {
        add: (...c) => c.forEach((x) => String(x).split(/\s+/).filter(Boolean).forEach((k) => cls.add(k))),
        contains: (k) => cls.has(k)
      },
      style: { _map: new Map(), setProperty(k, v) { this._map.set(k, v); }, getPropertyValue(k) { return this._map.get(k) || ''; } },
      set className(v) { cls.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((k) => cls.add(k)); },
      get className() { return Array.from(cls).join(' '); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      appendChild(c) { this.childNodes.push(c); return c; },
      removeChild(c) { const idx = this.childNodes.indexOf(c); if (idx !== -1) this.childNodes.splice(idx, 1); },
      get firstChild() { return this.childNodes[0] || null; },
      textContent: '',
      scrollTop: 0
    };
    return n;
  }
  function findAll(node, pred, out = []) {
    if (!node) return out;
    if (pred(node)) out.push(node);
    for (const ch of node.childNodes || []) findAll(ch, pred, out);
    return out;
  }

  const prevDoc = global.document;
  const viewCreditsEl = makeNode('article');
  const footerSourceEl = makeNode('div');
  global.document = {
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => (id === 'view-credits' ? viewCreditsEl : (id === 'stage-footer-source' ? footerSourceEl : null))
  };
  try {
    // Track without guest performers renders calm Written By + Core Album Lineup with ZERO highlighted cards
    UI._renderedSignatures = {};
    UI._viewHeaderSources = {};
    UI.renderViewContent({ id: 'credits', title: 'Credits', type: 'credits', data: Object.assign({}, c1, { delta: d1, scope: 'track', source: 'wikipedia', sourceLabel: 'Wikipedia' }) });
    assert.deepEqual(findAll(viewCreditsEl, (n) => n.tagName === 'H3').map((n) => n.textContent), ['Written By', 'Core Album Lineup']);
    assert.equal(findAll(viewCreditsEl, (n) => n.classList.contains('is-track-featured')).length, 0);
    assert.equal(findAll(viewCreditsEl, (n) => n.classList.contains('is-core-compact')).length, 5);

    // Track with guest Eric Clapton renders calm Written By + highlighted This Track (1 card) + calm Core Album Lineup
    UI._renderedSignatures = {};
    UI.renderViewContent({ id: 'credits', title: 'Credits', type: 'credits', data: Object.assign({}, c2, { delta: d2, scope: 'track', source: 'wikipedia', sourceLabel: 'Wikipedia' }) });
    const h3s = findAll(viewCreditsEl, (n) => n.tagName === 'H3').map((n) => n.textContent);
    assert.deepEqual(h3s, ['Written By', 'This Track', 'Core Album Lineup']);
    assert.equal(findAll(viewCreditsEl, (n) => n.classList.contains('is-track-featured')).length, 1);
    assert.equal(findAll(viewCreditsEl, (n) => n.classList.contains('is-core-compact')).length, 4);

    // Zero delta & 0 writers (Dolly Parton case): flat card grid with zero sub-category headings
    const uniformTracker = new AlbumSession.AlbumSessionTracker();
    uniformTracker.onTrackChanged({ title: 'Song A', artist: 'Singer', album: 'LP', totlen: 180 }, 1000);
    const uniformCredits = {
      songwriting: [],
      performers: [{ name: 'Pete Drake', roles: ['Steel Guitar'] }],
      production: [{ name: 'Bob Ferguson', roles: ['Producer'] }],
      other: [{ name: 'Pete Drake', roles: ['Dobro'] }]
    };
    const flatDelta = uniformTracker.computeCreditsDelta('song a::singer::lp', uniformCredits);
    assert.equal(flatDelta.active, false);
    UI._renderedSignatures = {};
    UI.renderViewContent({ id: 'credits', title: 'Credits', type: 'credits', data: Object.assign({}, uniformCredits, { delta: flatDelta, scope: 'album', releaseTitle: 'LP' }) });
    assert.equal(findAll(viewCreditsEl, (n) => n.tagName === 'H3').length, 0);
    assert.equal(findAll(viewCreditsEl, (n) => n.classList.contains('is-core-compact')).length, 2);
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('Collaborator Crossovers: candidate exclusion (no mixing/mastering), anti-self-ref gate, Surface 1 Related, Surface 3 Showcase Whispers & DebugLogger', async () => {
  const Metadata = require('../js/metadata.js');
  const UI = require('../js/ui.js');
  const DebugLogger = require('../js/logger.js');

  // 1. Candidate ranking drops self band, mixing/mastering/recording engineers, artwork, and session-seen names
  const ranked = Metadata.selectCollaboratorCandidates({
    performers: [
      { name: 'Kula Shaker', roles: ['Vocals'] },
      { name: 'Phil Todd', roles: ['Saxophone'] }
    ],
    production: [
      { name: 'Dave Meegan', roles: ['Mixing Engineer', 'Mastering'] },
      { name: 'Stewart Every', roles: ['Recording Engineer'] },
      { name: 'John Leckie', roles: ['Producer', 'Mixing', 'Engineer'] },
      { name: 'Pete Drake', roles: ['Pedal Steel', 'Producer'] }
    ],
    other: [
      { name: 'Hugh Gilmour', roles: ['Art Direction', 'Design'] }
    ],
    trackScopedEntries: ['phil todd::saxophone']
  }, 'Kula Shaker', ['Pete Drake']);

  assert.deepEqual(ranked.candidates.map((c) => c.name), ['Phil Todd', 'John Leckie']);
  assert.equal(ranked.candidates[1].roleLabel, 'Producer'); // Mixing/Engineer stripped from crossover role
  assert.equal(ranked.skipped.find((s) => s.name === 'Kula Shaker').reason, 'self_band');
  assert.equal(ranked.skipped.find((s) => s.name === 'Dave Meegan').reason, 'excluded_technical_or_visual');
  assert.equal(ranked.skipped.find((s) => s.name === 'Hugh Gilmour').reason, 'excluded_technical_or_visual');
  assert.equal(ranked.skipped.find((s) => s.name === 'Pete Drake').reason, 'already_seen_in_album');

  // 2. Inspect Wikipedia gate rejects self-referential bio & homonyms cleanly
  const selfRefCheck = Metadata.inspectCollaboratorWikiSummary({
    title: 'Dave Meegan',
    extract: 'Dave Meegan is an Irish record producer, born in Dublin in 1963. Meegan is best known for his work with Marillion.'
  }, 'Dave Meegan', 'Producer', { artist: 'Marillion', album: 'This Strange Engine', title: 'Estonia' });
  assert.equal(selfRefCheck.kept, false);
  assert.equal(selfRefCheck.reason, 'self_referential_or_sparse');

  const lecCheck = Metadata.inspectCollaboratorWikiSummary({
    title: 'John Leckie',
    extract: "John William Leckie is an English record producer. His credits include The Stone Roses' The Stone Roses (1989) and Radiohead's The Bends (1995)."
  }, 'John Leckie', 'Producer', { artist: 'Kula Shaker', album: 'K', title: 'Tattva' });
  assert.equal(lecCheck.kept, true);
  assert.match(lecCheck.summary, /The Stone Roses|The Bends/);

  // 3. Full fetchCollaboratorCrossovers + fetchAll Surface 1 & Surface 3 (even with Gemini off!) + DebugLogger
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '', listenbrainzToken: '', theAudioDbApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('tattva::kula shaker::k', { title: 'Tattva', artist: 'Kula Shaker', album: 'K' });

  let leckieWikiCalls = 0;
  const engine = new MetadataEngine({
    cache,
    logger,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/John_Leckie')) {
        leckieWikiCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'John Leckie',
            type: 'standard',
            extract: "John William Leckie is an English record producer. His credits include The Stone Roses' The Stone Roses (1989), Radiohead's The Bends (1995), and Muse's Origin of Symmetry (2001)."
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const crossoversRes = await engine.fetchCollaboratorCrossovers(
    { title: 'Tattva', artist: 'Kula Shaker', album: 'K' },
    { credits: { production: [{ name: 'John Leckie', roles: ['Producer', 'Mixing'] }] } }
  );
  assert.equal(crossoversRes.items.length, 1);
  assert.equal(crossoversRes.items[0].name, 'John Leckie');
  assert.equal(crossoversRes.items[0].role, 'Producer');
  assert.equal(leckieWikiCalls, 1);

  // Cached lookup on another track hits collaborator:v1 cache (0 extra Wiki requests)
  const crossoversCached = await engine.fetchCollaboratorCrossovers(
    { title: 'Hey Dude', artist: 'Kula Shaker', album: 'K' },
    { credits: { production: [{ name: 'John Leckie', roles: ['Producer'] }] } }
  );
  assert.equal(leckieWikiCalls, 1);
  assert.equal(crossoversCached.items.length, 1);

  const crossDec = logger.getCurrentSession().decisions.find((d) => d.scope === 'metadata.crossovers' && d.decision === 'resolved_wikipedia');
  assert.ok(crossDec && crossDec.detail.accepted.length === 1);

  // Surface 3: Showcase Whispers picks up crossover whisper independently (works offline without Gemini AND without Surface 1!)
  const whisperRes = await engine.fetchShowcaseWhispers(
    { title: 'Tattva', artist: 'Kula Shaker', album: 'K' },
    { crossovers: crossoversRes, albumSession: { active: true } }
  );
  assert.ok(whisperRes.trackItems.some((w) => w.kind === 'crossover' && /John Leckie/i.test(w.text)));

  // Surface 1: UI Related view renders Crew & Session Crossovers even with 0 similar artists
  function makeNode(tag) {
    const cls = new Set();
    const attrs = new Map();
    const n = {
      tagName: String(tag || 'div').toUpperCase(),
      childNodes: [],
      classList: {
        add: (...c) => c.forEach((x) => String(x).split(/\s+/).filter(Boolean).forEach((k) => cls.add(k))),
        contains: (k) => cls.has(k)
      },
      style: { _map: new Map(), setProperty(k, v) { this._map.set(k, v); }, getPropertyValue(k) { return this._map.get(k) || ''; } },
      set className(v) { cls.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((k) => cls.add(k)); },
      get className() { return Array.from(cls).join(' '); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      appendChild(c) { this.childNodes.push(c); return c; },
      removeChild(c) { const idx = this.childNodes.indexOf(c); if (idx !== -1) this.childNodes.splice(idx, 1); },
      get firstChild() { return this.childNodes[0] || null; },
      textContent: '',
      scrollTop: 0
    };
    return n;
  }
  function findAll(node, pred, out = []) {
    if (!node) return out;
    if (pred(node)) out.push(node);
    for (const ch of node.childNodes || []) findAll(ch, pred, out);
    return out;
  }

  const viewRelatedEl = makeNode('article');
  const footerSourceEl = makeNode('div');
  const prevDoc = global.document;
  global.document = {
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => (id === 'view-related' ? viewRelatedEl : (id === 'stage-footer-source' ? footerSourceEl : null))
  };
  try {
    const builtRel = Metadata.buildAvailableViews(
      { related: { artists: [], tracks: [], crossovers: crossoversRes.items, source: 'wikipedia', sourceLabel: 'Wikipedia' } },
      { related: true }
    );
    assert.deepEqual(builtRel.views.map((v) => v.id), ['related']);
    UI._renderedSignatures = {};
    UI._viewHeaderSources = {};
    UI.renderViewContent(builtRel.views[0]);
    const crossCards = findAll(viewRelatedEl, (n) => n.classList.contains('crossover-card'));
    assert.equal(crossCards.length, 1);
    const headings = findAll(viewRelatedEl, (n) => n.tagName === 'H3').map((n) => n.textContent);
    assert.equal(headings[0], 'Crew & Session Crossovers');
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('Collaborator Crossovers: Gemini refiner path (no crash), broadened Wikipedia bio phrases, search fallback & fetchAll error logging', async () => {
  const Metadata = require('../js/metadata.js');
  const DebugLogger = require('../js/logger.js');

  // 1. Broadened external music highlight phrases & self-reference guard
  const duffCheck = Metadata.inspectCollaboratorWikiSummary({
    title: 'Duff McKagan',
    extract: "Michael Andrew McKagan is an American musician, best known as the bassist of Guns N' Roses."
  }, 'Duff McKagan', 'Bass', { artist: 'Ozzy Osbourne', album: 'Patient Number 9', title: 'Immortal' });
  assert.equal(duffCheck.kept, true);

  const selfBandRoleCheck = Metadata.inspectCollaboratorWikiSummary({
    title: 'Steve Rothery',
    extract: 'Steve Rothery is the guitarist of Marillion'
  }, 'Steve Rothery', 'Guitar', { artist: 'Marillion', album: 'Clutching at Straws', title: 'Warm Wet Circles' });
  assert.equal(selfBandRoleCheck.kept, false);
  assert.equal(selfBandRoleCheck.reason, 'self_referential_or_sparse');

  // 2. Gemini refiner enabled + Wikipedia search fallback for (guitarist) disambiguator
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: 'test-key-123', geminiModel: 'gemini-2.5-flash', listenbrainzToken: '', theAudioDbApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('immortal::ozzy osbourne::patient number 9', { title: 'Immortal', artist: 'Ozzy Osbourne', album: 'Patient Number 9' });

  let geminiCalls = 0;
  let geminiPromptText = '';
  let wikiSearchCalls = 0;
  const engine = new MetadataEngine({
    cache,
    logger,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, fetchOpts) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/Mike_McCready_(guitarist)')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Mike McCready (guitarist)',
            type: 'standard',
            extract: 'Michael David McCready is an American musician known for being a founding member and lead guitarist of Pearl Jam.'
          })
        };
      }
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/Chad_Smith')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Chad Smith',
            type: 'standard',
            extract: 'Chad Gaylord Smith is an American musician who is the drummer of the rock band Red Hot Chili Peppers.'
          })
        };
      }
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('list=search') && u.includes('Mike%20McCready')) {
        wikiSearchCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: { search: [{ title: 'Mike McCready (guitarist)' }] }
          })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        geminiCalls += 1;
        const body = fetchOpts && fetchOpts.body ? JSON.parse(fetchOpts.body) : null;
        geminiPromptText = body && body.contents && body.contents[0] && body.contents[0].parts && body.contents[0].parts[0]
          ? body.contents[0].parts[0].text
          : '';
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify([
                    {
                      name: 'Mike McCready',
                      summary: 'Also: Pearl Jam, Temple of the Dog, Mad Season',
                      whisperText: 'Playing guitar on this track, Mike McCready is a founding member of Pearl Jam and played with Temple of the Dog.'
                    },
                    {
                      name: 'Chad Smith',
                      summary: 'Also: Red Hot Chili Peppers, Chickenfoot',
                      whisperText: 'Playing drums on this track, Chad Smith is the longtime drummer for the Red Hot Chili Peppers and Chickenfoot.'
                    }
                  ])
                }]
              }
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const res = await engine.fetchCollaboratorCrossovers(
    { title: 'Immortal', artist: 'Ozzy Osbourne', album: 'Patient Number 9' },
    {
      credits: {
        performers: [
          { name: 'Mike McCready', roles: ['Guitar'] },
          { name: 'Chad Smith', roles: ['Drums'] }
        ]
      }
    }
  );
  assert.equal(wikiSearchCalls, 1);
  assert.equal(geminiCalls, 1);
  assert.doesNotMatch(geminiPromptText, /<[^>]*(?:115|155)\s*chars[^>]*>/);
  assert.match(geminiPromptText, /Never include character counts/);
  assert.equal(res.source, 'wikipedia');
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].summary, 'Also: Pearl Jam, Temple of the Dog, Mad Season');
  assert.match(res.items[1].whisperText, /Red Hot Chili Peppers/);
  const dec = logger.getCurrentSession().decisions.find((d) => d.scope === 'metadata.crossovers' && d.decision === 'resolved_wikipedia');
  assert.ok(dec && dec.detail.usedGeminiRefiner === true);

  // 3. fetchAll logs metadata.crossovers error decision instead of silently swallowing unexpected rejections
  const errEngine = new MetadataEngine({
    cache,
    logger,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async () => ({ ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' })
  });
  errEngine.fetchCredits = async () => ({ performers: [{ name: 'Mike McCready', roles: ['Guitar'] }] });
  errEngine.fetchCollaboratorCrossovers = async () => {
    throw new Error('simulated crossover boom');
  };
  const fullRes = await errEngine.fetchAll(
    { title: 'Immortal', artist: 'Ozzy Osbourne', album: 'Patient Number 9' },
    { enabledViews: { lyrics: false, anecdotes: false, artist: false, album: false, credits: true, gallery: false, tracklist: false, related: true } }
  );
  assert.equal(fullRes.crossovers, null);
  const errDec = logger.getCurrentSession().decisions.find((d) => d.scope === 'metadata.crossovers' && d.decision === 'error');
  assert.ok(errDec && /simulated crossover boom/.test(errDec.detail.message));
});

test('Collaborator Crossovers: true person delta vs role-only delta, featured-in-title boost, batched Wikipedia pageviews & 30-day cache', async () => {
  const Metadata = require('../js/metadata.js');
  const AlbumSession = require('../js/album-session.js');

  // 1. computeCreditsDelta distinguishes new person on album from person adding a new role
  const tracker = new AlbumSession.AlbumSessionTracker();
  tracker.onTrackChanged({ title: 'Mr Darkness (feat. Zakk Wylde)', artist: 'Ozzy Osbourne', album: 'Patient Number 9', totlen: 335 }, 1000);
  tracker.computeCreditsDelta('mr darkness::ozzy osbourne::patient number 9', {
    songwriting: [{ name: 'John Osbourne', roles: ['Writer'] }],
    performers: [{ name: 'Zakk Wylde', roles: ['Guitar'] }],
    production: [{ name: 'Andrew Watt', roles: ['Producer'] }],
    other: []
  });

  tracker.onTrackChanged({ title: 'A Thousand Shades (feat. Jeff Beck)', artist: 'Ozzy Osbourne', album: 'Patient Number 9', totlen: 266 }, 60000);
  const track2Credits = {
    trackTitle: 'A Thousand Shades (feat. Jeff Beck)',
    songwriting: [{ name: 'John Osbourne', roles: ['Writer'] }],
    performers: [
      { name: 'Jeff Beck', roles: ['Guitar'] },
      { name: 'Andrew Watt', roles: ['Piano', 'Keyboard'] },
      { name: 'Robert Edward Bradley', roles: ['Producer (Guitar)', 'Guitar Recording'] }
    ],
    production: [
      { name: 'David Campbell', roles: ['Conductor', 'Instrument Arranger (Strings)'] },
      { name: 'Suzie Katayama', roles: ['Conductor'] },
      { name: 'Andrew Watt', roles: ['Producer'] }
    ],
    other: []
  };
  const d2 = tracker.computeCreditsDelta('a thousand shades (feat. jeff beck)::ozzy osbourne::patient number 9', track2Credits);
  const wattDelta = d2.thisTrack.find((x) => x.name === 'Andrew Watt');
  const beckDelta = d2.thisTrack.find((x) => x.name === 'Jeff Beck');
  assert.ok(wattDelta && wattDelta.isNewPerson === false);
  assert.ok(beckDelta && beckDelta.isNewPerson === true);

  // 2. Local ranking: Jeff Beck (performer 65 + true new person 45 + feat. 60 = 170) beats
  //    David Campbell (production 85 + 45 = 130), Robert Edward Bradley (performer 65 + 45 = 110),
  //    and Andrew Watt (production 85 + role-only delta 10 = 95)
  const ranked = Metadata.selectCollaboratorCandidates(
    Object.assign({}, track2Credits, { delta: d2 }),
    'Ozzy Osbourne',
    [],
    { trackTitle: 'A Thousand Shades (feat. Jeff Beck)' }
  );
  const scoreOf = (n) => ranked.candidates.find((c) => c.name === n).score;
  assert.equal(scoreOf('Jeff Beck'), 170);
  assert.equal(scoreOf('David Campbell'), 130);
  assert.equal(scoreOf('Robert Edward Bradley'), 110);
  assert.equal(scoreOf('Andrew Watt'), 95);
  assert.equal(ranked.candidates[0].name, 'Jeff Beck');

  // 3. Batched Wikipedia pageviews + 30-day per-person caching elevates famous collaborators and skips missing ones
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '', listenbrainzToken: '', theAudioDbApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const recordedSets = [];
  const origCacheSet = cache.set.bind(cache);
  cache.set = async (key, value, ttlDays) => {
    recordedSets.push({ key, value, ttlDays });
    return origCacheSet(key, value, ttlDays);
  };

  const fameBatches = [];
  const summaryRequests = [];
  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('prop=pageviews')) {
        const titlesParam = decodeURIComponent((u.match(/titles=([^&]+)/) || [])[1] || '');
        const queried = titlesParam.split('|').filter(Boolean);
        fameBatches.push(queried);
        const pages = {};
        let pid = 1;
        for (const name of queried) {
          if (name === 'Jeff Beck') {
            pages[String(pid++)] = { title: 'Jeff Beck', pageviews: { '2026-11-01': 9000, '2026-11-02': 11000 } };
          } else if (name === 'Chad Smith') {
            pages[String(pid++)] = { title: 'Chad Smith', pageviews: { '2026-11-01': 3000, '2026-11-02': 3500 } };
          } else if (name === 'David Campbell') {
            pages[String(pid++)] = { title: 'David Campbell', pageprops: { disambiguation: '' } };
          } else if (name === 'Andrew Watt') {
            pages[String(pid++)] = { title: 'Andrew Watt', pageviews: { '2026-11-01': 200 } };
          } else {
            pages[String(-pid)] = { title: name, missing: '' };
            pid += 1;
          }
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ query: { pages } })
        };
      }
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/')) {
        summaryRequests.push(u);
        if (u.endsWith('/Jeff_Beck')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              title: 'Jeff Beck',
              type: 'standard',
              extract: 'Geoffrey Arnold Beck was an English guitarist who rose to prominence with the Yardbirds and later fronted the Jeff Beck Group.'
            })
          };
        }
        if (u.endsWith('/Chad_Smith')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              title: 'Chad Smith',
              type: 'standard',
              extract: 'Chad Gaylord Smith is an American musician who is the drummer of the rock band Red Hot Chili Peppers.'
            })
          };
        }
        if (u.endsWith('/David_Campbell_(composer)')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              title: 'David Campbell (composer)',
              type: 'standard',
              extract: 'David Richard Campbell is a Canadian-American arranger and conductor who has worked with Radiohead and Metallica.'
            })
          };
        }
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // Note: Chad Smith (not in title) has lower local score than Suzie Katayama (130) & Robert Edward Bradley (110),
  // yet batched pageviews (6,500 views vs missing) lifts him into the top 4 alongside Jeff Beck & David Campbell
  const trackerWithChad = new AlbumSession.AlbumSessionTracker();
  trackerWithChad.onTrackChanged({ title: 'Mr Darkness (feat. Zakk Wylde)', artist: 'Ozzy Osbourne', album: 'Patient Number 9', totlen: 335 }, 1000);
  trackerWithChad.computeCreditsDelta('mr darkness::ozzy osbourne::patient number 9', {
    songwriting: [{ name: 'John Osbourne', roles: ['Writer'] }],
    performers: [{ name: 'Zakk Wylde', roles: ['Guitar'] }],
    production: [{ name: 'Andrew Watt', roles: ['Producer'] }],
    other: []
  });
  trackerWithChad.onTrackChanged({ title: 'A Thousand Shades (feat. Jeff Beck)', artist: 'Ozzy Osbourne', album: 'Patient Number 9', totlen: 266 }, 60000);
  const track2WithChadBase = Object.assign({}, track2Credits, {
    performers: track2Credits.performers.concat([{ name: 'Chad Smith', roles: ['Drums'] }])
  });
  const d2WithChad = trackerWithChad.computeCreditsDelta('a thousand shades (feat. jeff beck)::ozzy osbourne::patient number 9', track2WithChadBase);
  const track2WithChad = Object.assign({}, track2WithChadBase, {
    delta: d2WithChad
  });
  const res1 = await engine.fetchCollaboratorCrossovers(
    { title: 'A Thousand Shades (feat. Jeff Beck)', artist: 'Ozzy Osbourne', album: 'Patient Number 9' },
    { credits: track2WithChad }
  );
  assert.equal(fameBatches.length, 1);
  assert.deepEqual(res1.items.map((it) => it.name), ['Jeff Beck', 'Chad Smith']);
  assert.ok(summaryRequests.some((u) => u.includes('David_Campbell')));
  assert.ok(!summaryRequests.some((u) => u.includes('Suzie_Katayama') || u.includes('Robert_Edward_Bradley')));

  const fameWrites = recordedSets.filter((w) => w.key.startsWith('collaborator:fame:v1:'));
  assert.ok(fameWrites.length >= 5);
  assert.ok(fameWrites.every((w) => w.ttlDays === 30));

  // Second track reuses 30-day cached fame entries for David Campbell / Andrew Watt / Chad Smith
  // and ONLY queries the new collaborator Mike McCready in the batched pageviews request
  await engine.fetchCollaboratorCrossovers(
    { title: 'Immortal (feat. Mike McCready)', artist: 'Ozzy Osbourne', album: 'Patient Number 9' },
    {
      credits: {
        performers: [
          { name: 'Mike McCready', roles: ['Guitar'] },
          { name: 'Chad Smith', roles: ['Drums'] }
        ],
        production: [
          { name: 'Andrew Watt', roles: ['Producer'] }
        ]
      }
    }
  );
  assert.equal(fameBatches.length, 2);
  assert.deepEqual(fameBatches[1], ['Mike McCready']);
});

test('Track Wikipedia redirect to album article is rejected (not mislabeled Track Notes) & album fallback uses Album Notes', async () => {
  const mccartneyIiiAlbumWiki = {
    title: 'McCartney III',
    description: '2020 studio album by Paul McCartney',
    extract: 'McCartney III is the nineteenth solo album by English musician Paul McCartney, released on 18 December 2020 by Capitol Records.'
  };
  assert.equal(isValidTrackWikipediaSummary(mccartneyIiiAlbumWiki, 'Pretty Boys', 'Paul McCartney', 'McCartney III Imagined'), false);
  // Even if the track title shares tokens with the redirected album article, an album-lead article must be rejected as a track summary
  assert.equal(isValidTrackWikipediaSummary(mccartneyIiiAlbumWiki, 'McCartney', 'Paul McCartney', 'McCartney III Imagined'), false);
  assert.equal(
    isValidTrackWikipediaSummary(
      {
        title: 'Find My Way (Paul McCartney song)',
        description: '2020 song by Paul McCartney',
        extract: '"Find My Way" is a song by English musician Paul McCartney from his 2020 album McCartney III.'
      },
      'Find My Way',
      'Paul McCartney',
      'McCartney III Imagined'
    ),
    true
  );

  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'gem-key', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' },
    ui: { storiesDebug: true }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('pretty boys::paul mccartney::mccartney iii imagined', {
    title: 'Pretty Boys',
    artist: 'Paul McCartney',
    album: 'McCartney III Imagined'
  });

  // Pre-populate cached album stories that have already been seen earlier in the album session
  const albumStoriesKey = buildVersionedCacheKey(
    'anecdotesAlbum',
    'gemini-helium:en',
    'Paul McCartney',
    'McCartney III Imagined',
    ''
  );
  await cache.set(albumStoriesKey, {
    items: [
      {
        title: 'A Lockdown Masterpiece Gets a Designer Remix',
        category: 'Behind the Scenes',
        body: 'McCartney invited contemporary artists to reimagine his solo lockdown tracks.',
        scope: 'album'
      }
    ],
    modelLabel: 'gemini-helium',
    savedAt: Date.now()
  }, 90);

  const capturedPrompts = [];
  const engine = new MetadataEngine({
    cache,
    logger,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = decodeURIComponent(String(url));
      if (u.includes('/api/rest_v1/page/summary/Pretty_Boys')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'McCartney III',
            type: 'standard',
            description: '2020 studio album by Paul McCartney',
            extract: mccartneyIiiAlbumWiki.extract
          })
        };
      }
      if (u.includes('/api/rest_v1/page/summary/McCartney_III_Imagined')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'McCartney III Imagined',
            type: 'standard',
            description: '2021 remix album by Paul McCartney',
            extract: 'McCartney III Imagined is a remix album by Paul McCartney featuring guest musicians.'
          })
        };
      }
      if (u.includes('w/api.php') && u.includes('list=search')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ query: { search: [{ title: 'McCartney III' }] } })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const prompt = JSON.parse(init.body).contents[0].parts[0].text;
        capturedPrompts.push(prompt);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '[]' }] } }] })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 1. Active album follow-up when track redirects to McCartney III & Gemini returns []:
  //    must reject McCartney III as trackWiki, omit it from Gemini prompt, and NOT emit a "Track Notes" Wikipedia card.
  const followupRes = await engine.fetchAnecdotes(
    { title: 'Pretty Boys', artist: 'Paul McCartney', album: 'McCartney III Imagined' },
    null,
    {
      albumSession: {
        active: true,
        trackIndexInSession: 3,
        seenStoryTopics: [{ title: 'A Lockdown Masterpiece Gets a Designer Remix', category: 'Behind the Scenes' }]
      }
    }
  );
  assert.equal(capturedPrompts.some((p) => p.includes('nineteenth solo album')), false, 'Rejected album redirect must not be sent as Verified Track Reference Context');
  assert.equal(followupRes.source, 'gemini');
  assert.equal(followupRes.fallbackRepeatedSeen, true);
  assert.equal(followupRes.items.some((it) => it.category === 'Track Notes'), false);
  assert.equal(followupRes.items.some((it) => it.title === 'McCartney III'), false);

  // 2. Non-followup track with no trackWiki and no cached album stories that intentionally falls back to albumWiki:
  //    must label the card "Album Notes" (scope "album"), NOT "Track Notes".
  const freshCache = new TTLIndexedDBCache({ indexedDB: null });
  await freshCache.init();
  const freshEngine = new MetadataEngine({
    cache: freshCache,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = decodeURIComponent(String(url));
      if (u.includes('/api/rest_v1/page/summary/Pretty_Boys')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'McCartney III',
            type: 'standard',
            description: '2020 studio album by Paul McCartney',
            extract: mccartneyIiiAlbumWiki.extract
          })
        };
      }
      if (u.includes('/api/rest_v1/page/summary/McCartney_III_Imagined')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'McCartney III Imagined',
            type: 'standard',
            description: '2021 remix album by Paul McCartney',
            extract: 'McCartney III Imagined is a remix album by Paul McCartney featuring guest musicians.'
          })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '[]' }] } }] })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });
  const albumFallbackRes = await freshEngine.fetchAnecdotes({
    title: 'Pretty Boys',
    artist: 'Paul McCartney',
    album: 'McCartney III Imagined'
  });
  assert.equal(albumFallbackRes.source, 'wikipedia');
  assert.equal(albumFallbackRes.items.length, 1);
  assert.equal(albumFallbackRes.items[0].title, 'McCartney III Imagined');
  assert.equal(albumFallbackRes.items[0].scope, 'album');
  assert.equal(albumFallbackRes.items[0].category, 'Album Notes');
});

test('buildSearchTitleVariants strips featured-artist suffixes and MusicBrainz recording search falls back to base title', async () => {
  assert.deepEqual(
    buildSearchTitleVariants('Parasite (feat. Zakk Wylde)'),
    ['Parasite (feat. Zakk Wylde)', 'Parasite']
  );
  assert.deepEqual(
    buildSearchTitleVariants('Immortal [ft. Mike McCready]'),
    ['Immortal [ft. Mike McCready]', 'Immortal']
  );
  assert.deepEqual(
    buildSearchTitleVariants('Degradation Rules (with Tony Iommi)'),
    ['Degradation Rules (with Tony Iommi)', 'Degradation Rules']
  );
  assert.deepEqual(
    buildSearchTitleVariants('Parasite feat. Zakk Wylde'),
    ['Parasite feat. Zakk Wylde', 'Parasite']
  );
  assert.deepEqual(
    buildSearchTitleVariants('Parasite (feat. Zakk Wylde) (2022 Remaster)'),
    ['Parasite (feat. Zakk Wylde) (2022 Remaster)', 'Parasite (feat. Zakk Wylde)', 'Parasite']
  );
  assert.deepEqual(
    buildSearchTitleVariants('Parasite (2022 Remaster) (feat. Zakk Wylde)'),
    ['Parasite (2022 Remaster) (feat. Zakk Wylde)', 'Parasite (2022 Remaster)', 'Parasite']
  );
  assert.deepEqual(
    buildSearchTitleVariants('A Hard Lesson (Bright-Side Mix)'),
    ['A Hard Lesson (Bright-Side Mix)', 'A Hard Lesson']
  );
  assert.deepEqual(
    buildSearchTitleVariants('(feat. Zakk Wylde)'),
    ['(feat. Zakk Wylde)']
  );

  // End-to-end MusicBrainz recording lookup falls back from "Parasite (feat. Zakk Wylde)" to "Parasite"
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const mbQueries = [];
  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org/ws/2/release-group/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            'release-groups': [{ id: 'rg-pn9', title: 'Patient Number 9', 'primary-type': 'Album', score: 100 }]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/?query=')) {
        const q = decodeURIComponent(u.split('query=')[1].split('&')[0]);
        mbQueries.push(q);
        if (q.includes('recording:"Parasite"')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              recordings: [{ id: 'rec-parasite', title: 'Parasite', length: 246000, disambiguation: '', score: 100 }]
            })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ recordings: [] })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/rec-parasite?')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            id: 'rec-parasite',
            title: 'Parasite',
            relations: [
              { 'target-type': 'artist', type: 'instrument', attributes: ['guitar'], artist: { name: 'Zakk Wylde' } },
              { 'target-type': 'artist', type: 'producer', attributes: [], artist: { name: 'Andrew Watt' } }
            ]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const credits = await engine.fetchCredits({
    title: 'Parasite (feat. Zakk Wylde)',
    artist: 'Ozzy Osbourne',
    album: 'Patient Number 9',
    totlen: 246
  });
  assert.equal(credits.source, 'musicbrainz');
  assert.equal(credits.scope, 'track');
  assert.ok(mbQueries.some((q) => q.includes('recording:"Parasite \\(feat. Zakk Wylde\\)"')));
  assert.ok(mbQueries.some((q) => q.includes('recording:"Parasite"')));
  assert.equal(credits.performers[0].name, 'Zakk Wylde');
  assert.equal(credits.production[0].name, 'Andrew Watt');
});

test('Remote Left/Right view switching and pointer-opened Settings never leave a focus ring on #btn-settings or header controls', () => {
  const UIManager = require('../js/ui.js').constructor;
  const { AppController } = require('../js/app.js');

  const prevDoc = global.document;
  const prevWin = global.window;
  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;

  // 1. UIManager.openSettingsModal blurs #btn-settings before showModal() when openedByPointer is true
  let blurCalls = 0;
  let showModalCalls = 0;
  let activeBeforeShowModal = null;
  const settingsBtn = {
    id: 'btn-settings',
    blur() {
      blurCalls += 1;
      if (fakeDoc.activeElement === settingsBtn) {
        fakeDoc.activeElement = fakeDoc.body;
      }
    }
  };
  const settingsDialog = {
    open: false,
    showModal() {
      showModalCalls += 1;
      activeBeforeShowModal = fakeDoc.activeElement;
      this.open = true;
    }
  };
  const fakeDoc = {
    body: { tagName: 'BODY' },
    documentElement: { tagName: 'HTML' },
    activeElement: settingsBtn,
    getElementById(id) {
      if (id === 'btn-settings') return settingsBtn;
      if (id === 'settings-dialog') return settingsDialog;
      return null;
    }
  };

  global.document = fakeDoc;
  try {
    const ui = new UIManager();
    ui._handlers = { getSettings: () => ({}) };
    ui.populateSettingsForm = () => {};
    ui.verifyAllApiKeys = () => {};
    ui.setSettingsFeedback = () => {};

    // Pointer open: #btn-settings is blurred before showModal() so <dialog>.close() won't restore focus to it
    ui.openSettingsModal({ openedByPointer: true });
    assert.equal(blurCalls, 1);
    assert.equal(showModalCalls, 1);
    assert.equal(activeBeforeShowModal, fakeDoc.body);

    // Keyboard open: #btn-settings keeps focus so <dialog>.close() returns focus for keyboard accessibility
    settingsDialog.open = false;
    fakeDoc.activeElement = settingsBtn;
    ui.openSettingsModal({ openedByPointer: false });
    assert.equal(blurCalls, 1);
    assert.equal(showModalCalls, 2);
    assert.equal(activeBeforeShowModal, settingsBtn);
  } finally {
    global.document = prevDoc;
  }

  // 2. AppController._bindGlobalInput blurs pointer-focused controls on ArrowLeft/ArrowRight but preserves keyboard focus
  const listeners = new Map();
  let cycleBlurCount = 0;
  let cycleFocusVisible = false;
  const cycleBtn = {
    id: 'btn-cycle-toggle',
    tagName: 'BUTTON',
    matches(sel) {
      return sel === ':focus-visible' ? cycleFocusVisible : false;
    },
    blur() {
      cycleBlurCount += 1;
      if (appDoc.activeElement === cycleBtn) {
        appDoc.activeElement = appDoc.body;
      }
    }
  };
  const appDoc = {
    body: { tagName: 'BODY' },
    documentElement: { tagName: 'HTML' },
    activeElement: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    getElementById() {
      return null;
    }
  };
  const emitDoc = (type, evt) => {
    const fns = listeners.get(type) || [];
    for (const fn of fns) fn(evt);
  };

  global.document = appDoc;
  global.window = undefined;
  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.UI = {
    isSettingsOpen: () => false,
    setProgressPauseDimmed: () => {},
    setShowcaseDimmed: () => {},
    scrollActiveStageView: () => {}
  };

  try {
    const ctrl = new AppController();
    let stepped = [];
    ctrl.stepView = (dir) => stepped.push(dir);
    ctrl._bindGlobalInput();

    // Pointer-focused button -> ArrowRight blurs it before stepping view
    cycleFocusVisible = false;
    appDoc.activeElement = cycleBtn;
    emitDoc('pointerdown', {});
    emitDoc('focusin', { target: cycleBtn });
    emitDoc('keydown', { key: 'ArrowRight', keyCode: 39, preventDefault() {} });
    assert.equal(cycleBlurCount, 1);
    assert.equal(appDoc.activeElement, appDoc.body);
    assert.deepEqual(stepped, [1]);

    // Keyboard-focused button (:focus-visible true) -> ArrowLeft keeps focus intact
    cycleFocusVisible = true;
    appDoc.activeElement = cycleBtn;
    emitDoc('focusin', { target: cycleBtn });
    emitDoc('keydown', { key: 'ArrowLeft', keyCode: 37, preventDefault() {} });
    assert.equal(cycleBlurCount, 1);
    assert.equal(appDoc.activeElement, cycleBtn);
    assert.deepEqual(stepped, [1, -1]);
  } finally {
    global.document = prevDoc;
    global.window = prevWin;
    globalThis.BluOSTV.UI = prevUI;
  }
});

test('Related tab .crossovers-list uses explicit 2-column grid so a single crossover stays half-width', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');
  const ruleMatch = css.match(/\.crossovers-list\s*\{[^}]*\}/);
  assert.ok(ruleMatch, 'css/styles.css should define .crossovers-list');
  assert.match(ruleMatch[0], /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.doesNotMatch(ruleMatch[0], /auto-fit/);

  const mobileMatch = css.match(/@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\.crossovers-list[\s\S]*?\}/);
  assert.ok(mobileMatch, 'css/styles.css should collapse .crossovers-list to 1 column on narrow screens');
});

test('Credits: MusicBrainz prioritizes original studio mix over Atmos/5.1 mixes and falls back across sparse candidates', async () => {
  // 1. Exact If Not For You scenario: Dolby Atmos mix & 5.1 mix appear before original studio mix
  {
    const storage = createMemoryStorage();
    Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '' } }, storage);
    const cache = new TTLIndexedDBCache({ indexedDB: null });
    await cache.init();

    const lookedUpIds = [];
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org/ws/2/release-group/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            'release-groups': [{ id: 'rg-atmp', title: 'All Things Must Pass', 'primary-type': 'Album', score: 100 }]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/?query=')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            recordings: [
              {
                id: 'rec-atmos',
                title: 'If Not for You',
                length: 210000,
                disambiguation: 'Dolby Atmos mix',
                'first-release-date': '2021-08-06',
                score: 100,
                releases: [{ id: 'rel-atmos', title: 'All Things Must Pass (50th Anniversary)', status: 'Official', 'track-count': 23 }]
              },
              {
                id: 'rec-51',
                title: 'If Not for You',
                length: 210000,
                disambiguation: '5.1 mix',
                'first-release-date': '2021-08-06',
                score: 100,
                releases: [{ id: 'rel-51', title: 'All Things Must Pass', status: 'Official', 'track-count': 23 }]
              },
              {
                id: 'rec-orig',
                title: 'If Not for You',
                length: 212973,
                disambiguation: 'original studio mix',
                'first-release-date': '1970-11-27',
                score: 100,
                releases: [{ id: 'rel-orig', title: 'All Things Must Pass', status: 'Official', 'track-count': 28 }]
              }
            ]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/rec-orig?')) {
        lookedUpIds.push('rec-orig');
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            id: 'rec-orig',
            title: 'If Not for You',
            relations: [
              { 'target-type': 'artist', type: 'vocal', attributes: ['lead vocals'], artist: { name: 'George Harrison' } },
              { 'target-type': 'artist', type: 'instrument', attributes: ['piano'], artist: { name: 'Gary Wright' } },
              { 'target-type': 'artist', type: 'producer', attributes: [], artist: { name: 'Phil Spector' } },
              {
                'target-type': 'work',
                type: 'performance',
                work: {
                  title: 'If Not for You',
                  relations: [
                    { 'target-type': 'artist', type: 'composer', attributes: [], artist: { name: 'Bob Dylan' } }
                  ]
                }
              }
            ]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/rec-atmos?')) {
        lookedUpIds.push('rec-atmos');
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    };

    const engine = new MetadataEngine({
      cache,
      musicBrainzMinIntervalMs: 0,
      getSettings: () => Config.loadSettings(storage),
      fetchFn: mockFetch
    });

    const credits = await engine.fetchCredits({
      title: 'If Not For You',
      artist: 'George Harrison',
      album: 'All Things Must Pass (Remastered 2014)',
      totlen: 211
    });

    assert.deepEqual(lookedUpIds, ['rec-orig'], 'Should pick original studio mix first without fetching Dolby Atmos mix');
    assert.equal(credits.recordingId, 'rec-orig');
    assert.equal(credits.songwriting[0].name, 'Bob Dylan');
    assert.ok(credits.performers.some((p) => p.name === 'George Harrison'));
    assert.ok(credits.performers.some((p) => p.name === 'Gary Wright'));
    assert.ok(credits.production.some((p) => p.name === 'Phil Spector'));
  }

  // 2. Tie-break by earliest first-release-date when disambiguations are empty, and runner-up fallback when top recording only has songwriting
  {
    const storage = createMemoryStorage();
    Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '' } }, storage);
    const cache = new TTLIndexedDBCache({ indexedDB: null });
    await cache.init();

    const lookedUp = [];
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org/ws/2/recording/?query=')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            recordings: [
              { id: 'rec-new-empty', title: 'Song Y', length: 200000, disambiguation: '', 'first-release-date': '2022-05-01', score: 100 },
              { id: 'rec-old-empty', title: 'Song Y', length: 200000, disambiguation: '', 'first-release-date': '1975-03-10', score: 100 },
              { id: 'rec-album-ver', title: 'Song Y', length: 200000, disambiguation: 'album version', 'first-release-date': '1975-03-10', score: 100 }
            ]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/rec-album-ver?')) {
        lookedUp.push('rec-album-ver');
        // Top candidate only has Work composer credit (0 performers, 0 production) -> should check runner-up
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            id: 'rec-album-ver',
            relations: [
              {
                'target-type': 'work',
                type: 'performance',
                work: {
                  relations: [{ 'target-type': 'artist', type: 'composer', attributes: [], artist: { name: 'Writer A' } }]
                }
              }
            ]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/recording/rec-old-empty?')) {
        lookedUp.push('rec-old-empty');
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            id: 'rec-old-empty',
            relations: [
              { 'target-type': 'artist', type: 'instrument', attributes: ['drums'], artist: { name: 'Drummer B' } },
              {
                'target-type': 'work',
                type: 'performance',
                work: {
                  relations: [{ 'target-type': 'artist', type: 'composer', attributes: [], artist: { name: 'Writer A' } }]
                }
              }
            ]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    };

    const engine = new MetadataEngine({
      cache,
      musicBrainzMinIntervalMs: 0,
      getSettings: () => Config.loadSettings(storage),
      fetchFn: mockFetch
    });

    const credits = await engine.fetchCredits({ title: 'Song Y', artist: 'Artist Y', totlen: 200 });
    assert.deepEqual(lookedUp, ['rec-album-ver', 'rec-old-empty'], 'Should prioritize album version, then check earliest-dated candidate when performers/production are empty');
    assert.equal(credits.recordingId, 'rec-old-empty');
    assert.equal(credits.performers[0].name, 'Drummer B');
    assert.equal(credits.songwriting[0].name, 'Writer A');
  }
});

test('Credits: Wikipedia cover-song pages match target artist section and do not leak original-artist credits', async () => {
  const wikitextMultiVersion = [
    '{{Infobox song',
    '| name = If Not for You',
    '| artist = [[Bob Dylan]]',
    '| album = [[New Morning]]',
    '| writer = Bob Dylan',
    '| producer = [[Bob Johnston]]',
    '}}',
    '===Personnel===',
    '* [[Bob Dylan]] – vocals, harmonica',
    '* [[Charlie Daniels]] – bass',
    '==George Harrison version==',
    '{{Infobox song',
    '| name = If Not for You',
    '| artist = [[George Harrison]]',
    '| album = [[All Things Must Pass]]',
    '| writer = [[Bob Dylan]]',
    '| producer = [[George Harrison]], [[Phil Spector]]',
    '}}',
    '===Personnel===',
    '* [[George Harrison]] – vocals, acoustic guitar',
    '* [[Gary Wright]] – piano',
    '* [[Ringo Starr]] – drums',
    '===Weekly charts===',
    '* No chart entry',
    '==Olivia Newton-John version==',
    '{{Infobox song',
    '| name = If Not for You',
    '| artist = [[Olivia Newton-John]]',
    '| producer = [[Bruce Welch]], [[John Farrar]]',
    '}}'
  ].join('\n');

  // 1. Direct parseWikipediaCredits scopes to George Harrison's section
  const parsed = parseWikipediaCredits(wikitextMultiVersion, {
    trackTitle: 'If Not For You',
    artistName: 'George Harrison'
  });
  const res = parsed.collector.toResult();
  assert.ok(res.songwriting.some((s) => s.name === 'Bob Dylan'));
  assert.ok(res.production.some((p) => p.name === 'George Harrison'));
  assert.ok(res.production.some((p) => p.name === 'Phil Spector'));
  assert.equal(res.production.some((p) => p.name === 'Bob Johnston'), false, 'Must not leak original artist producer');
  assert.equal(res.production.some((p) => p.name === 'Bruce Welch'), false, 'Must not leak later cover producer');
  assert.ok(res.performers.some((p) => p.name === 'Gary Wright'));
  assert.equal(res.performers.some((p) => p.name === 'Charlie Daniels'), false, 'Must not leak original artist personnel');

  // 2. End-to-end fetchCredits accepts the page via isPageAboutArtist and prefers George Harrison's personnel
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('en.wikipedia.org/w/api.php') && u.includes('action=query')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          query: {
            redirects: [{ from: 'If Not For You', to: 'If Not for You' }],
            pages: {
              '13022661': {
                pageid: 13022661,
                title: 'If Not for You',
                revisions: [{ slots: { main: { '*': wikitextMultiVersion } } }]
              }
            }
          }
        })
      };
    }
    return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
  };

  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: mockFetch
  });

  const credits = await engine.fetchCredits({
    title: 'If Not For You',
    artist: 'George Harrison',
    album: 'All Things Must Pass (Remastered 2014)',
    totlen: 211
  });

  assert.equal(credits.source, 'wikipedia');
  assert.equal(credits.songwriting[0].name, 'Bob Dylan');
  assert.ok(credits.performers.some((p) => p.name === 'George Harrison'));
  assert.ok(credits.performers.some((p) => p.name === 'Gary Wright'));
  assert.ok(credits.production.some((p) => p.name === 'Phil Spector'));
  assert.equal(credits.production.some((p) => p.name === 'Bob Johnston'), false);
});

test('Credits: Wikipedia infobox artist matcher blocks substring/single-token false positives (Ya Ya / Johnny Hallyday, Elton John) while keeping collab segments', async () => {
  const yaYaMultiInfobox = [
    '{{Infobox song',
    '| name = Ya Ya',
    '| artist = [[Lee Dorsey]]',
    '| songwriter = [[Lee Dorsey]], [[C. L. Blast]], [[Bobby Robinson]]',
    '}}',
    '==Cover versions==',
    '{{Infobox album',
    '| name = Ya Ya',
    '| artist = [[Tony Sheridan]] & The Beat Brothers',
    '| producer = [[Bert Kaempfert]]',
    '}}',
    '===Johnny Hallyday (French version)===',
    '{{Infobox song',
    '| name = Ya ya twist',
    '| artist = [[Johnny Hallyday]]',
    "| songwriter = '''French adaptation''': Lucien Morisse, [[Georges Aber]]",
    '}}'
  ].join('\n');

  // 1. John Lennon must NOT match Johnny Hallyday's infobox via substring "john"
  const yaYaParsed = parseWikipediaCredits(yaYaMultiInfobox, {
    trackTitle: 'Ya Ya',
    artistName: 'John Lennon'
  });
  assert.equal(yaYaParsed.collector.totalCount(), 0);

  // 2. John Lennon must NOT match Elton John via single-token "john" even on word boundary
  const eltonInfobox = [
    '{{Infobox song',
    '| name = Rocket Man',
    '| artist = [[Elton John]]',
    '| writer = [[Elton John]], [[Bernie Taupin]]',
    '}}'
  ].join('\n');
  const eltonParsed = parseWikipediaCredits(eltonInfobox, {
    trackTitle: 'Rocket Man',
    artistName: 'John Lennon'
  });
  assert.equal(eltonParsed.collector.totalCount(), 0);

  // 3. Collaborative artist string "David Guetta / Sia" still matches full collab, lead-only, and featured-only infoboxes, but rejects "David Bowie"
  const collabDual = [
    '{{Infobox song',
    '| artist = [[David Guetta]] featuring [[Sia]]',
    '| writer = [[Sia]], [[David Guetta]]',
    '}}'
  ].join('\n');
  const collabLead = [
    '{{Infobox song',
    '| artist = [[David Guetta]]',
    '| producer = [[David Guetta]]',
    '}}'
  ].join('\n');
  const collabFeat = [
    '{{Infobox song',
    '| artist = [[Sia]]',
    '| writer = [[Sia]]',
    '}}'
  ].join('\n');
  const wrongDavid = [
    '{{Infobox song',
    '| artist = [[David Bowie]]',
    '| writer = [[David Bowie]]',
    '}}'
  ].join('\n');
  assert.ok(parseWikipediaCredits(collabDual, { artistName: 'David Guetta / Sia' }).collector.totalCount() >= 2);
  assert.ok(parseWikipediaCredits(collabLead, { artistName: 'David Guetta / Sia' }).collector.totalCount() >= 1);
  assert.ok(parseWikipediaCredits(collabFeat, { artistName: 'David Guetta / Sia' }).collector.totalCount() >= 1);
  assert.equal(parseWikipediaCredits(wrongDavid, { artistName: 'David Guetta / Sia' }).collector.totalCount(), 0);

  // 4. End-to-end fetchCredits for John Lennon — "Ya Ya" rejects Ya Ya (Lee Dorsey song) and falls through to Walls and Bridges
  const wallsAndBridgesWikitext = [
    '{{Infobox album',
    '| name = Walls and Bridges',
    '| artist = [[John Lennon]]',
    '| producer = John Lennon',
    '}}',
    '==Personnel==',
    '* [[John Lennon]] – vocals, piano',
    '* [[Julian Lennon]] – drums on "Ya Ya"',
    '* [[Elton John]] – piano on "Whatever Gets You thru the Night"'
  ].join('\n');

  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('list=search')) {
        if (u.includes('Ya')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              query: { search: [{ title: 'Ya Ya (Lee Dorsey song)' }] }
            })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ query: { search: [] } })
        };
      }
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('action=query') && u.includes('rvprop=content')) {
        if (u.includes('Ya_Ya_(Lee_Dorsey_song)') || u.includes('Ya%20Ya%20(Lee%20Dorsey%20song)')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              query: {
                pages: {
                  '20853969': {
                    pageid: 20853969,
                    title: 'Ya Ya (Lee Dorsey song)',
                    revisions: [{ slots: { main: { '*': yaYaMultiInfobox } } }]
                  }
                }
              }
            })
          };
        }
        if (u.includes('Walls_And_Bridges') || u.includes('Walls_and_Bridges') || u.includes('Walls%20And%20Bridges')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              query: {
                redirects: [{ from: 'Walls And Bridges', to: 'Walls and Bridges' }],
                pages: {
                  '614795': {
                    pageid: 614795,
                    title: 'Walls and Bridges',
                    revisions: [{ slots: { main: { '*': wallsAndBridgesWikitext } } }]
                  }
                }
              }
            })
          };
        }
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const credits = await engine.fetchCredits({
    title: 'Ya Ya',
    artist: 'John Lennon',
    album: 'Walls And Bridges',
    totlen: 68
  });

  assert.equal(credits.source, 'wikipedia');
  assert.equal(credits.wikiTitle, 'Walls and Bridges');
  assert.equal(credits.songwriting.some((s) => /Lucien Morisse|Georges Aber/i.test(s.name)), false);
  assert.ok(credits.performers.some((p) => p.name === 'Julian Lennon'));
  assert.ok(credits.performers.some((p) => p.name === 'John Lennon'));
});

test('BluOS Capture / HDMI eARC non-track input: blocks external APIs, suppresses Stories Debug, enters Showcase & degrades UI gracefully', async () => {
  const Metadata = require('../js/metadata.js');
  const UIManager = require('../js/ui.js').constructor;
  const { AppController } = require('../js/app.js');
  const { isNonTrackInput } = Metadata;

  const hdmiStatus = {
    state: 'stream',
    title: 'HDMI eARC',
    artist: '',
    album: '',
    name: '',
    title1: 'HDMI eARC',
    title2: '',
    title3: '',
    secs: 94,
    totlen: 0,
    image: 'http://192.168.1.50:11000/images/capture/ic_streamingNP.png',
    quality: '',
    service: 'Capture',
    volume: 29,
    mute: false,
    canSeek: false,
    canMovePlayback: false,
    song: 0,
    streamUrl: 'Capture:hw:soundchassis,0/1/25/2?id=xdynamic-Source8'
  };

  // 1. Detection positives & negatives
  assert.equal(isNonTrackInput(hdmiStatus), true);
  assert.equal(isNonTrackInput({ title: 'Living Room TV', artist: '', album: '', service: 'Capture' }), true);
  assert.equal(isNonTrackInput({ title: 'Optical In', artist: '', album: '', streamUrl: 'Capture:hw:spdif' }), true);
  assert.equal(isNonTrackInput({ title: 'HDMI eARC', artist: '', album: '' }), true);
  assert.equal(isNonTrackInput({ title: 'Line In', artist: '', album: '' }), true);
  assert.equal(isNonTrackInput({ title: 'TV', artist: 'Billie Eilish', album: 'Guitar Songs' }), false);
  assert.equal(isNonTrackInput({ title: 'Bluetooth', artist: 'Daft Punk', album: 'Homework' }), false);
  assert.equal(isNonTrackInput({ title: 'Let It Down', artist: 'George Harrison', album: 'All Things Must Pass', service: 'Tidal' }), false);

  // 2. MetadataEngine skips ALL external APIs (even with storiesDebug: true and Gemini/ListenBrainz tokens set)
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    ui: { storiesDebug: true },
    apis: {
      geminiApiKey: 'fake-gem',
      geminiModel: 'gemini-3.5-flash-lite',
      listenbrainzToken: 'fake-lb',
      theAudioDbApiKey: '123'
    }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const calledUrls = [];
  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      calledUrls.push(String(url));
      throw new Error('Unexpected external API call for non-track input: ' + url);
    }
  });

  const staleQueue = {
    songs: [
      { id: 0, title: 'My Sweet Lord', artist: 'George Harrison', album: 'All Things Must Pass', totlen: 278 },
      { id: 1, title: 'Let It Down', artist: 'George Harrison', album: 'All Things Must Pass', totlen: 297 }
    ]
  };

  assert.equal(await engine.fetchAnecdotes(hdmiStatus), null, 'storiesDebug must not generate debug tab for HDMI eARC');
  assert.equal(await engine.fetchRelatedMusic(hdmiStatus), null, 'must not call ListenBrainz or Gemini for HDMI eARC');
  const lyricsRes = await engine.fetchLyrics(hdmiStatus);
  assert.equal(lyricsRes.source, 'none');
  const caaFallback = await engine.fetchCoverArtArchiveFallback(hdmiStatus);
  assert.equal(caaFallback.url, '');
  assert.equal(Metadata.buildTracklistViewData({ status: hdmiStatus, playlistQueue: staleQueue }), null);

  const allMeta = await engine.fetchAll(hdmiStatus, { playlistQueue: staleQueue });
  assert.equal(calledUrls.length, 0, 'zero external HTTP calls should fire for HDMI eARC');
  assert.equal(allMeta.isNonTrackInput, true);
  assert.equal(allMeta.coverArt.source, 'bluos');
  assert.equal(allMeta.coverArt.url, hdmiStatus.image);
  assert.deepEqual(allMeta.views, []);
  assert.equal(allMeta.shouldFallbackToShowcase, true);

  // 3. Aborted in-flight track fetch does not leak late Gemini calls or completed logs
  const abortedController = new AbortController();
  let abortedGeminiCalls = 0;
  const abortTestEngine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('generativelanguage.googleapis.com')) {
        abortedGeminiCalls += 1;
      }
      if (u.includes('wikipedia.org/api/rest_v1/page/summary')) {
        abortedController.abort();
        return { ok: false, status: 404, headers: new Headers(), text: async () => '{}' };
      }
      return { ok: false, status: 404, headers: new Headers(), text: async () => '{}' };
    }
  });
  const lateAnecdotes = await abortTestEngine.fetchAnecdotes(
    { title: 'Let It Down', artist: 'George Harrison', album: 'All Things Must Pass' },
    undefined,
    { signal: abortedController.signal }
  );
  assert.equal(lateAnecdotes, null);
  assert.equal(abortedGeminiCalls, 0, 'aborted fetchAnecdotes must not fire Gemini after signal aborts');

  // 4. UIManager + AppController graceful degradation -> recovery on real track
  const makeEl = (id) => {
    const classes = new Set();
    return {
      id,
      hidden: false,
      textContent: '',
      style: {},
      attributes: Object.create(null),
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c)
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k]; },
      removeAttribute(k) { delete this.attributes[k]; },
      querySelector() { return null; }
    };
  };

  const els = new Map([
    ['track-title', makeEl('track-title')],
    ['track-artist', makeEl('track-artist')],
    ['track-album', makeEl('track-album')],
    ['track-artwork', makeEl('track-artwork')],
    ['track-artwork-fallback', makeEl('track-artwork-fallback')],
    ['ambient-backdrop-image', makeEl('ambient-backdrop-image')],
    ['audio-format-badge', makeEl('audio-format-badge')],
    ['audio-service-name', makeEl('audio-service-name')],
    ['audio-quality-text', makeEl('audio-quality-text')],
    ['demo-badge', makeEl('demo-badge')],
    ['transport-controls', makeEl('transport-controls')],
    ['btn-prev', makeEl('btn-prev')],
    ['btn-next', makeEl('btn-next')],
    ['btn-play-pause', makeEl('btn-play-pause')],
    ['play-pause-glyph', makeEl('play-pause-glyph')],
    ['volume-controls', makeEl('volume-controls')],
    ['volume-value', makeEl('volume-value')],
    ['time-elapsed', makeEl('time-elapsed')],
    ['time-total', makeEl('time-total')],
    ['progress-fill', makeEl('progress-fill')],
    ['progress-thumb', makeEl('progress-thumb')],
    ['progress-bar', makeEl('progress-bar')],
    ['showcase-wings-layer', makeEl('showcase-wings-layer')],
    ['btn-cycle-toggle', makeEl('btn-cycle-toggle')],
    ['btn-showcase-toggle', makeEl('btn-showcase-toggle')]
  ]);
  const progressSectionEl = makeEl('progress-section');

  const bodyEl = makeEl('body');
  const prevDoc = global.document;
  const prevWin = global.window;
  const prevBluOS = globalThis.BluOSTV;

  global.document = {
    body: bodyEl,
    getElementById: (id) => els.get(id) || null,
    querySelector: (sel) => (sel.includes('progress-section') ? progressSectionEl : null)
  };
  global.window = undefined;
  globalThis.BluOSTV = { Metadata, UI: null };

  try {
    const ui = new UIManager();
    globalThis.BluOSTV.UI = ui;

    ui.renderNowPlaying(hdmiStatus, allMeta, Config.loadSettings(storage));
    assert.equal(els.get('track-title').textContent, 'HDMI eARC');
    assert.equal(els.get('track-artist').textContent, 'TV Audio Input');
    assert.equal(progressSectionEl.hidden, true, 'progress bar hidden for live non-track input with totlen=0');
    assert.equal(els.get('btn-prev').hidden, true, 'prev button hidden when canMovePlayback=false on Capture input');
    assert.equal(els.get('btn-next').hidden, true, 'next button hidden when canMovePlayback=false on Capture input');
    assert.equal(els.get('transport-controls').hidden, false);
    assert.equal(els.get('volume-controls').hidden, false);
    assert.equal(bodyEl.classList.contains('is-non-track-input'), true);

    ui.updateProgress(120, 0, false);
    assert.equal(progressSectionEl.hidden, true, 'progress ticks keep progress bar hidden for HDMI eARC');

    // Showcase toggle button is hidden when forced into Showcase (no info views), visible when views exist
    ui.setShowcaseMode(true, false);
    assert.equal(els.get('btn-cycle-toggle').hidden, true);
    assert.equal(els.get('btn-showcase-toggle').hidden, true, 'Showcase button hidden when forced into Showcase');

    ui.setShowcaseMode(true, true);
    assert.equal(els.get('btn-showcase-toggle').hidden, false, 'Info Views button visible when user-locked Showcase has views');

    ui.setShowcaseMode(false, true);
    assert.equal(els.get('btn-cycle-toggle').hidden, false);
    assert.equal(els.get('btn-showcase-toggle').hidden, false);

    // Switching back to a real music track restores all UI controls cleanly
    ui.renderNowPlaying(
      {
        state: 'play',
        title: 'Let Down',
        artist: 'Radiohead',
        album: 'OK Computer',
        secs: 30,
        totlen: 299,
        service: 'Tidal',
        canSeek: true,
        canMovePlayback: true,
        volume: 35
      },
      { coverArt: { url: 'http://example.com/art.jpg', source: 'bluos' } },
      Config.loadSettings(storage)
    );
    assert.equal(els.get('track-title').textContent, 'Let Down');
    assert.equal(els.get('track-artist').textContent, 'Radiohead');
    assert.equal(progressSectionEl.hidden, false);
    assert.equal(els.get('btn-prev').hidden, false);
    assert.equal(els.get('btn-next').hidden, false);
    assert.equal(bodyEl.classList.contains('is-non-track-input'), false);

    // AppController skips /Playlist queue fetch and enters showcase immediately on HDMI eARC
    const ctrl = new AppController();
    let playlistCalls = 0;
    let caaFallbackCalls = 0;
    ctrl.state.settings = Config.loadSettings(storage);
    ctrl.bluosController = {
      fetchPlaylistQueue: async () => {
        playlistCalls += 1;
        return staleQueue;
      }
    };
    ctrl.metadataEngine = {
      fetchAll: engine.fetchAll.bind(engine),
      fetchCoverArtArchiveFallback: async () => {
        caaFallbackCalls += 1;
        return { url: '', source: 'none' };
      }
    };
    ui.clearStageViews = () => {};
    ui.clearShowcaseWings = () => {};
    ui.renderAllViews = () => {};
    ui.renderStageNavigation = () => {};
    ui.setCyclePausedState = () => {};
    ui.setShowcaseMode = () => {};
    ui.setAdaptiveAccentPalette = () => {};
    ui.sampleImageAdaptivePaletteDetailed = async () => ({ palette: null, mode: 'none', reason: 'cors' });

    ctrl._onTrackChanged('hdmi earc::::', hdmiStatus);
    assert.equal(ctrl.state.autoFallbackShowcase, true, 'immediately falls back to Showcase on HDMI eARC');
    assert.equal(ctrl._isEffectiveShowcase(), true);
    assert.equal(playlistCalls, 0, 'skips stale BluOS playlist queue fetch for HDMI eARC');

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(caaFallbackCalls, 0, 'adaptive accent color skips MusicBrainz/CAA fallback for HDMI eARC');
    assert.equal(ctrl.state.availableViews.length, 0);
    assert.equal(ctrl._isEffectiveShowcase(), true);
    ctrl.toggleUserShowcase();
    assert.equal(ctrl.state.userLockedShowcase, false, 'toggleUserShowcase is a no-op when forced into Showcase with no views');
  } finally {
    global.document = prevDoc;
    global.window = prevWin;
    globalThis.BluOSTV = prevBluOS;
  }
});

test('Album-Wide Credits Baseline: role-family matching preserves "5 string bass guitar" display string, Track 1 Wiki baseline & mismatch safety valve', () => {
  const AlbumSession = require('../js/album-session.js');
  const Metadata = require('../js/metadata.js');
  const DebugLogger = require('../js/logger.js');

  // 1. Canonicalization & splitting rules
  assert.deepEqual(AlbumSession.canonicalizeRoleFamily('5 string bass guitar'), { canonical: 'bass', family: 'bass' });
  assert.deepEqual(AlbumSession.splitCompoundRole('lead vocals and bass guitar'), ['lead vocals', 'bass guitar']);
  assert.deepEqual(AlbumSession.splitCompoundRole('acoustic and electric guitars'), ['acoustic and electric guitars']);
  assert.deepEqual(AlbumSession.canonicalizeRoleFamily('pedal steel'), { canonical: 'pedal steel', family: 'pedal steel' });

  // 2. 1-Shot Wikipedia album multi-track parse enables Track 1 accuracy immediately (even for Track 1 guests)
  const wikiAlbumPage = {
    title: 'Sample LP',
    wikitext: [
      '== Track listing ==',
      '{{Track listing',
      '| title1 = Opening Jam',
      '| writer1 = Alice',
      '| title2 = Middle Song',
      '| writer2 = Alice',
      '| title3 = Quiet Piece',
      '| writer3 = Alice',
      '| title4 = Finale',
      '| writer4 = Alice',
      '}}',
      '== Personnel ==',
      '* [[John Paul Jones]] – bass',
      '* [[Alice]] – guitar, vocals',
      '* [[Guest Harpist]] – harp (tracks 1)',
      '* [[Special Brass]] – trumpet (on "Finale")'
    ].join('\n')
  };

  const wikiProfile = Metadata.buildAlbumBaselineFromWikiPage(wikiAlbumPage, null, { artist: 'Band' });
  assert.ok(wikiProfile && wikiProfile.sourceType === 'wikipedia_album');
  assert.equal(wikiProfile.evaluatedTracks, 4);

  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('opening jam::band::sample lp', { title: 'Opening Jam', artist: 'Band', album: 'Sample LP' });
  const tracker = new AlbumSession.AlbumSessionTracker({ logger });
  tracker.onTrackChanged({ title: 'Opening Jam', artist: 'Band', album: 'Sample LP', totlen: 210 }, 1000);
  tracker.applyAlbumCreditsBaseline({ artist: 'Band', album: 'Sample LP', bySource: { wikipedia_album: wikiProfile } });

  // Track 1 resolved via MusicBrainz with "5 string bass guitar" + core guitarist swapping to rare cello + Track-1-only guest
  const track1MbCredits = {
    source: 'musicbrainz',
    trackTitle: 'Opening Jam',
    songwriting: [{ name: 'Alice', roles: ['Writer'] }],
    performers: [
      { name: 'John Paul Jones', roles: ['5 string bass guitar'] },
      { name: 'Alice', roles: ['guitar', 'cello'] },
      { name: 'Guest Harpist', roles: ['concert harp'] }
    ],
    production: [],
    other: []
  };

  const delta1 = tracker.computeCreditsDelta('opening jam::band::sample lp', track1MbCredits);
  assert.equal(delta1.active, true);
  assert.equal(delta1.baselineMode, 'album_baseline');
  assert.equal(delta1.baselineSourceUsed, 'wikipedia_album');
  assert.equal(delta1.priorTracksCount, 3); // Excludes current track (4 - 1 = 3)

  // "5 string bass guitar" matched "bass" via family/canonical key, yet preserves full MusicBrainz text in Core Album Lineup!
  const jpjCore = delta1.coreLineup.find((p) => p.name === 'John Paul Jones');
  assert.ok(jpjCore);
  assert.deepEqual(jpjCore.roles, ['5 string bass guitar']);
  assert.equal(delta1.thisTrack.some((p) => p.name === 'John Paul Jones'), false);

  // Core member's normal "guitar" stays calm, while rare instrument family "cello" + un-tagged Track 1 guest highlight in This Track!
  const aliceCore = delta1.coreLineup.find((p) => p.name === 'Alice');
  const aliceDelta = delta1.thisTrack.find((p) => p.name === 'Alice');
  const guestDelta = delta1.thisTrack.find((p) => p.name === 'Guest Harpist');
  assert.ok(aliceCore && aliceCore.roles.includes('guitar'));
  assert.ok(aliceDelta && aliceDelta.roles.includes('cello'));
  assert.ok(guestDelta && guestDelta.roles.includes('concert harp') && guestDelta.isNewPerson === true);

  const deltaLog = logger.getCurrentSession().decisions.find((d) => d.scope === 'albumSession' && d.decision === 'credits_delta_computed');
  assert.ok(deltaLog && deltaLog.detail.detail.baselineMode === 'album_baseline' && deltaLog.detail.detail.peerTracksCount === 3);

  // 3. Mismatch safety valve: when >60% of matched core people diverge in arbitrary prose labels, keep core members calm
  const safetyTracker = new AlbumSession.AlbumSessionTracker();
  safetyTracker.onTrackChanged({ title: 'Track 1', artist: 'Band', album: 'Divergent LP' }, 1000);
  safetyTracker.applyAlbumCreditsBaseline({
    artist: 'Band',
    album: 'Divergent LP',
    bySource: {
      wikipedia_album: {
        sourceType: 'wikipedia_album',
        perTrackSummary: [2, 3, 4].map((n) => ({
          trackTitle: 'Track ' + n,
          normTitle: 'track ' + n,
          writerKeys: ['member a'],
          nonWriterEntries: [
            { personKey: 'member a', roleKeys: ['guitar'], families: ['guitar'], trackScopedKeys: [] },
            { personKey: 'member b', roleKeys: ['drums'], families: ['drums'], trackScopedKeys: [] },
            { personKey: 'member c', roleKeys: ['bass'], families: ['bass'], trackScopedKeys: [] }
          ]
        }))
      }
    }
  });
  const divergentDelta = safetyTracker.computeCreditsDelta('track 1::band::divergent lp', {
    source: 'musicbrainz',
    trackTitle: 'Track 1',
    songwriting: [{ name: 'Member A', roles: ['Writer'] }],
    performers: [
      { name: 'Member A', roles: ['marimba'] },
      { name: 'Member B', roles: ['timpani'] },
      { name: 'Member C', roles: ['didgeridoo'] },
      { name: 'True Outsider', roles: ['oboe'] }
    ],
    production: [],
    other: []
  });
  assert.equal(divergentDelta.mismatchSafetyTriggered, true);
  assert.deepEqual(divergentDelta.thisTrack.map((p) => p.name), ['True Outsider']);
  assert.equal(divergentDelta.coreLineup.length, 3);
});

test('Album-Wide Credits Baseline: MusicBrainz release-rels fallback, Tier B Track 1 vs Track 2 & AppController late recompute', async () => {
  const Metadata = require('../js/metadata.js');
  const AlbumSession = require('../js/album-session.js');
  const UI = require('../js/ui.js');
  const DebugLogger = require('../js/logger.js');
  const AppModule = require('../js/app.js');

  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: '', listenbrainzToken: '', theAudioDbApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  // 1. MusicBrainz lookupReleaseById tries +recording-level-rels first and falls back to inc=recordings if rejected
  let enrichedAttempts = 0;
  let basicFallbackAttempts = 0;
  let wikiAlbumNetCalls = 0;
  const mbFallbackEngine = new Metadata.MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org/ws/2/release-group/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            'release-groups': [{ id: 'rg-rel-test', title: 'Test Album', 'primary-type': 'Album', score: 100 }]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/release?release-group=rg-rel-test')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            releases: [{ id: 'rel-123', title: 'Test Album', status: 'Official', 'track-count': 3, media: [{ position: 1, format: 'CD' }] }]
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/release/rel-123') && u.includes('recording-level-rels')) {
        enrichedAttempts += 1;
        return { ok: false, status: 400, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
      }
      if (u.includes('musicbrainz.org/ws/2/release/rel-123') && u.includes('inc=recordings')) {
        basicFallbackAttempts += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            id: 'rel-123',
            title: 'Test Album',
            date: '1999',
            media: [{
              position: 1,
              tracks: [
                { position: 1, title: 'Song One', length: 200000 },
                { position: 2, title: 'Song Two', length: 210000 },
                { position: 3, title: 'Song Three', length: 220000 }
              ]
            }]
          })
        };
      }
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('prop=revisions')) {
        wikiAlbumNetCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: {
              pages: {
                '1': {
                  title: 'Test Album',
                  revisions: [{
                    slots: {
                      main: {
                        '*': [
                          '{{Infobox album | name = Test Album | artist = The Trio }}',
                          '== Personnel ==',
                          '* [[Member One]] – guitar, vocals',
                          '* [[Member Two]] – drums',
                          '* [[Track Two Guest]] – flute (on "Song Two")'
                        ].join('\n')
                      }
                    }
                  }]
                }
              }
            }
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const tl = await mbFallbackEngine.fetchTracklist({ title: 'Song One', artist: 'The Trio', album: 'Test Album' });
  assert.ok(tl && tl.tracks.length === 3);
  assert.equal(enrichedAttempts, 1);
  assert.equal(basicFallbackAttempts, 1);

  // 2. Tier B Track 1 (pending, active=false) does NOT waste an extra Album Wiki network request; Track 2 (Tier B active=true) fetches once and caches!
  const tierBTrack1Baseline = await mbFallbackEngine.fetchAlbumCreditsBaseline(
    { title: 'Song One', artist: 'The Trio', album: 'Test Album' },
    { mbTracklist: tl, albumSession: { active: false } }
  );
  assert.equal(tierBTrack1Baseline, null);
  assert.equal(wikiAlbumNetCalls, 0);

  const tierBTrack2Baseline = await mbFallbackEngine.fetchAlbumCreditsBaseline(
    { title: 'Song Two', artist: 'The Trio', album: 'Test Album' },
    { mbTracklist: tl, albumSession: { active: true, tier: 'tier_b_sequential' } }
  );
  assert.ok(tierBTrack2Baseline && tierBTrack2Baseline.bySource.wikipedia_album);
  assert.equal(wikiAlbumNetCalls, 1);

  // Repeat call hits albumCreditsBaseline:v1 cache (0 extra Wiki calls)
  const cachedBaseline = await mbFallbackEngine.fetchAlbumCreditsBaseline(
    { title: 'Song Three', artist: 'The Trio', album: 'Test Album' },
    { mbTracklist: tl, albumSession: { active: true } }
  );
  assert.ok(cachedBaseline && cachedBaseline.bySource.wikipedia_album);
  assert.equal(wikiAlbumNetCalls, 1);

  // 3. MusicBrainz release rels extraction works cleanly in buildAlbumBaselineFromMbRelease
  const mbReleaseBaseline = Metadata.buildAlbumBaselineFromMbRelease({
    id: 'rel-rels',
    relations: [{ 'target-type': 'artist', type: 'producer', artist: { name: 'Core Producer' }, attributes: [] }],
    media: [{
      position: 1,
      tracks: [
        { position: 1, title: 'A', recording: { title: 'A', relations: [{ 'target-type': 'artist', type: 'instrument', artist: { name: 'Guest Trumpet' }, attributes: ['trumpet'] }] } },
        { position: 2, title: 'B', recording: { title: 'B', relations: [] } },
        { position: 3, title: 'C', recording: { title: 'C', relations: [] } }
      ]
    }]
  }, { artist: 'The Trio', album: 'Test Album' });
  assert.ok(mbReleaseBaseline && mbReleaseBaseline.evaluatedTracks === 3);
  assert.equal(mbReleaseBaseline.perTrackSummary[0].nonWriterEntries.some((e) => e.personKey === 'core producer'), true);
  assert.equal(mbReleaseBaseline.perTrackSummary[0].nonWriterEntries.some((e) => e.personKey === 'guest trumpet'), true);

  // 4. AppController late baseline recompute upgrades already-rendered Track 1 Credits cleanly
  const ctrl = new AppModule.AppController();
  ctrl.state.settings = Config.loadSettings(storage);
  ctrl.albumSessionTracker = new AlbumSession.AlbumSessionTracker();
  ctrl.albumSessionTracker.onTrackChanged({ title: 'Song One', artist: 'The Trio', album: 'Test Album', totlen: 200 }, 1000);
  ctrl.state.currentTrackKey = 'song one::the trio::test album';
  ctrl.state.currentMetadata = {
    track: { title: 'Song One', artist: 'The Trio', album: 'Test Album' },
    credits: {
      source: 'musicbrainz',
      songwriting: [{ name: 'Member One', roles: ['Writer'] }],
      performers: [
        { name: 'Member One', roles: ['guitar'] },
        { name: 'Song One Guest', roles: ['cello'] }
      ],
      production: [],
      other: []
    }
  };
  let syncedCount = 0;
  ctrl._syncAvailableViews = () => { syncedCount += 1; };

  // Initial pass before baseline -> Track 1 guest fell into Core Album Lineup
  ctrl._applyMetadataSection('credits', ctrl.state.currentMetadata.credits);
  assert.deepEqual(ctrl.state.currentMetadata.credits.delta.thisTrack, []);

  // Late baseline arrives (with Peer Tracks 2..3 having only Member One) -> recomputes delta and triggers UI sync!
  ctrl._applyMetadataSection('albumCreditsBaseline', {
    artist: 'The Trio',
    album: 'Test Album',
    bySource: {
      musicbrainz_release: {
        sourceType: 'musicbrainz_release',
        perTrackSummary: [
          { trackTitle: 'Song One', normTitle: 'song one', writerKeys: ['member one'], nonWriterEntries: [{ personKey: 'member one', roleKeys: ['guitar'], families: ['guitar'], trackScopedKeys: [] }, { personKey: 'song one guest', roleKeys: ['cello'], families: ['strings'], trackScopedKeys: [] }] },
          { trackTitle: 'Song Two', normTitle: 'song two', writerKeys: ['member one'], nonWriterEntries: [{ personKey: 'member one', roleKeys: ['guitar'], families: ['guitar'], trackScopedKeys: [] }] },
          { trackTitle: 'Song Three', normTitle: 'song three', writerKeys: ['member one'], nonWriterEntries: [{ personKey: 'member one', roleKeys: ['guitar'], families: ['guitar'], trackScopedKeys: [] }] }
        ]
      }
    }
  });
  assert.deepEqual(ctrl.state.currentMetadata.credits.delta.thisTrack.map((x) => x.name), ['Song One Guest']);
  assert.deepEqual(ctrl.state.currentMetadata.credits.delta.coreLineup.map((x) => x.name), ['Member One']);
  assert.ok(syncedCount >= 2);
});

test('Per-track Credits Delta Grouping: featured-in-title promotion, Performers & Production label, sparse writer+guest & AppController transitions', () => {
  const AlbumSession = require('../js/album-session.js');
  const UI = require('../js/ui.js');
  const AppModule = require('../js/app.js');

  // 1. Compilation / Greatest Hits (phase=idle) with (feat. Guest) promotes featured guest to thisTrack & labels core group Performers & Production
  const tracker = new AlbumSession.AlbumSessionTracker();
  tracker.onTrackChanged({ title: 'Immortal (feat. Mike McCready)', artist: 'Ozzy Osbourne', album: 'Greatest Hits', totlen: 230 }, 1000);
  assert.equal(tracker.phase, 'idle');

  const compDelta = tracker.computeCreditsDelta('immortal (feat. mike mccready)::ozzy osbourne::greatest hits', {
    trackTitle: 'Immortal (feat. Mike McCready)',
    artistName: 'Ozzy Osbourne',
    songwriting: [{ name: 'Ozzy Osbourne', roles: ['Writer'] }],
    performers: [
      { name: 'Ozzy Osbourne', roles: ['Lead Vocals'] },
      { name: 'Mike McCready', roles: ['Lead Guitar'] },
      { name: 'Robert Trujillo', roles: ['Bass'] }
    ],
    production: [{ name: 'Andrew Watt', roles: ['Producer'] }],
    other: []
  });
  assert.equal(compDelta.active, true);
  assert.equal(compDelta.coreGroupTitle, 'Performers & Production');
  assert.deepEqual(compDelta.writtenBy.map((x) => x.name), ['Ozzy Osbourne']);
  assert.deepEqual(compDelta.thisTrack.map((x) => x.name), ['Mike McCready']);
  assert.equal(compDelta.thisTrack[0].isFeaturedInTitle, true);
  assert.deepEqual(compDelta.coreLineup.map((x) => x.name), ['Ozzy Osbourne', 'Robert Trujillo', 'Andrew Watt']);

  // 2. Sparse track with only songwriter + featured guest (empty coreLineup) still activates grouped Written By + This Track
  const sparseDelta = tracker.computeCreditsDelta('duet (feat. Guest Singer)::Solo Artist::Greatest Hits', {
    trackTitle: 'Duet (feat. Guest Singer)',
    artistName: 'Solo Artist',
    songwriting: [{ name: 'Solo Artist', roles: ['Writer'] }],
    performers: [{ name: 'Guest Singer', roles: ['Vocals'] }],
    production: [],
    other: []
  });
  assert.equal(sparseDelta.active, true);
  assert.equal(sparseDelta.coreLineup.length, 0);
  assert.deepEqual(sparseDelta.thisTrack.map((x) => x.name), ['Guest Singer']);

  // 3. UI renders Performers & Production heading for per-track delta & omits core section on sparse writer+guest
  function makeNode(tag) {
    const cls = new Set();
    const attrs = new Map();
    return {
      tagName: String(tag || 'div').toUpperCase(),
      childNodes: [],
      classList: {
        add: (...c) => c.forEach((x) => String(x).split(/\s+/).filter(Boolean).forEach((k) => cls.add(k))),
        contains: (k) => cls.has(k)
      },
      style: { _map: new Map(), setProperty(k, v) { this._map.set(k, v); }, getPropertyValue(k) { return this._map.get(k) || ''; } },
      set className(v) { cls.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((k) => cls.add(k)); },
      get className() { return Array.from(cls).join(' '); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      appendChild(c) { this.childNodes.push(c); return c; },
      removeChild(c) { const idx = this.childNodes.indexOf(c); if (idx !== -1) this.childNodes.splice(idx, 1); },
      get firstChild() { return this.childNodes[0] || null; },
      textContent: '',
      scrollTop: 0
    };
  }
  function findAll(node, pred, out = []) {
    if (!node) return out;
    if (pred(node)) out.push(node);
    for (const ch of node.childNodes || []) findAll(ch, pred, out);
    return out;
  }

  const prevDoc = global.document;
  const viewCreditsEl = makeNode('article');
  const footerSourceEl = makeNode('div');
  global.document = {
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => (id === 'view-credits' ? viewCreditsEl : (id === 'stage-footer-source' ? footerSourceEl : null))
  };
  try {
    UI._renderedSignatures = {};
    UI._viewHeaderSources = {};
    UI.renderViewContent({
      id: 'credits',
      title: 'Credits',
      type: 'credits',
      data: {
        delta: compDelta,
        scope: 'track',
        trackTitle: 'Immortal (feat. Mike McCready)',
        source: 'musicbrainz',
        sourceLabel: 'MusicBrainz'
      }
    });
    assert.deepEqual(
      findAll(viewCreditsEl, (n) => n.tagName === 'H3').map((n) => n.textContent),
      ['Written By', 'This Track', 'Performers & Production']
    );

    UI._renderedSignatures = {};
    UI.renderViewContent({
      id: 'credits',
      title: 'Credits',
      type: 'credits',
      data: {
        delta: sparseDelta,
        scope: 'track',
        trackTitle: 'Duet (feat. Guest Singer)',
        source: 'musicbrainz',
        sourceLabel: 'MusicBrainz'
      }
    });
    assert.deepEqual(
      findAll(viewCreditsEl, (n) => n.tagName === 'H3').map((n) => n.textContent),
      ['Written By', 'This Track']
    );
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }

  // 4. AppController keeps Performers & Production on pending/mixed tracks and upgrades to Core Album Lineup when Tier A confirms
  const ctrl = new AppModule.AppController();
  ctrl.state.settings = { ui: { enabledViews: { credits: true } } };
  ctrl.albumSessionTracker = new AlbumSession.AlbumSessionTracker();
  const statusObj = { title: 'Song One', artist: 'Band', album: 'Studio LP', totlen: 200, song: 0 };
  ctrl.albumSessionTracker.onTrackChanged(statusObj, 1000);
  ctrl.state.lastStatus = statusObj;
  ctrl.state.currentTrackKey = 'song one::band::studio lp';
  ctrl.state.currentMetadata = {
    track: statusObj,
    credits: {
      source: 'musicbrainz',
      songwriting: [{ name: 'Alice', roles: ['Writer'] }],
      performers: [{ name: 'Alice', roles: ['Guitar'] }],
      production: [],
      other: []
    }
  };
  ctrl._syncAvailableViews = () => {};
  ctrl._applyMetadataSection('credits', ctrl.state.currentMetadata.credits);
  assert.equal(ctrl.state.currentMetadata.credits.delta.coreGroupTitle, 'Performers & Production');

  // Mixed queue rejection keeps Performers & Production
  ctrl.albumSessionTracker.applyPlaylistQueue({
    songs: [
      { id: 0, title: 'Song One', artist: 'Band', album: 'Studio LP' },
      { id: 1, title: 'Other Song', artist: 'Other Band', album: 'Other LP' }
    ]
  }, statusObj);
  ctrl._syncCreditsDeltaPresentation(null, false);
  assert.equal(ctrl.state.currentMetadata.credits.delta.coreGroupTitle, 'Performers & Production');

  // Tier A Album Queue confirmation upgrades heading to Core Album Lineup
  ctrl.albumSessionTracker.applyPlaylistQueue({
    songs: [
      { id: 0, title: 'Song One', artist: 'Band', album: 'Studio LP' },
      { id: 1, title: 'Song Two', artist: 'Band', album: 'Studio LP' },
      { id: 2, title: 'Song Three', artist: 'Band', album: 'Studio LP' }
    ]
  }, statusObj);
  ctrl._syncCreditsDeltaPresentation(null, false);
  assert.equal(ctrl.state.currentMetadata.credits.delta.coreGroupTitle, 'Core Album Lineup');
});

test('Per-track Liner Gallery: prioritizes artist/live photos over packaging scans and skips compilation CAA lookups', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: '', listenbrainzToken: '', theAudioDbApiKey: '123' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let mbLookupCount = 0;
  let caaLookupCount = 0;
  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org/ws/2/release-group/')) {
        mbLookupCount += 1;
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ 'release-groups': [] }) };
      }
      if (u.includes('musicbrainz.org/ws/2/release?release-group=rg-mix')) {
        mbLookupCount += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ releases: [{ id: 'rel-mix', status: 'Official', title: 'Studio Record' }] })
        };
      }
      if (u.includes('coverartarchive.org/release/rel-mix')) {
        caaLookupCount += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            images: [
              { approved: true, types: ['Back'], image: 'https://coverartarchive.org/release/rel-mix/back-caa.jpg', thumbnails: { '1200': 'https://coverartarchive.org/release/rel-mix/back-caa.jpg' } },
              { approved: true, types: ['Booklet'], image: 'https://coverartarchive.org/release/rel-mix/booklet-caa.jpg', thumbnails: { '1200': 'https://coverartarchive.org/release/rel-mix/booklet-caa.jpg' } }
            ]
          })
        };
      }
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('generator=images')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: {
              pages: {
                '1': { title: 'File:Artist_On_Stage.jpg', imageinfo: [{ mime: 'image/jpeg', width: 1400, height: 900, url: 'https://upload.wikimedia.org/stage.jpg', thumburl: 'https://upload.wikimedia.org/1200px-stage.jpg' }] }
              }
            }
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const galleryCtx = {
    coverArt: { url: 'https://cdn.example/front.jpg', source: 'bluos' },
    artist: {
      name: 'The Band',
      wikiUrl: 'https://en.wikipedia.org/wiki/The_Band',
      fanartUrls: ['https://cdn.example/fanart-1.jpg']
    },
    album: {
      title: 'Studio Record',
      backCoverUrl: 'https://cdn.example/tadb-back.jpg',
      cdArtUrl: 'https://cdn.example/tadb-cd.png'
    },
    releaseGroupId: 'rg-mix'
  };

  // 1. Per-track mode (albumSession.active === false): keeps front first, then leads with fanart & Wikimedia photo ahead of booklet/back/cdArt
  const perTrackGallery = await engine.fetchGallery(
    { title: 'Cut 1', artist: 'The Band', album: 'Studio Record' },
    Object.assign({}, galleryCtx, { albumSession: { active: false } })
  );
  assert.deepEqual(
    perTrackGallery.items.map((it) => it.kind),
    ['front', 'fanart', 'photo', 'booklet', 'back', 'medium', 'back']
  );

  // 2. Cache hit in per-track mode still orders artist/live photos first; cache hit in Album Mode restores sleeve-first order!
  const cachedPerTrack = await engine.fetchGallery(
    { title: 'Cut 2', artist: 'The Band', album: 'Studio Record' },
    Object.assign({}, galleryCtx, { albumSession: { active: false } })
  );
  assert.equal(cachedPerTrack.fromCache, true);
  assert.deepEqual(
    cachedPerTrack.items.map((it) => it.kind),
    ['front', 'fanart', 'photo', 'booklet', 'back', 'medium', 'back']
  );

  const cachedAlbumMode = await engine.fetchGallery(
    { title: 'Cut 2', artist: 'The Band', album: 'Studio Record' },
    Object.assign({}, galleryCtx, { albumSession: { active: true } })
  );
  assert.equal(cachedAlbumMode.fromCache, true);
  assert.equal(cachedAlbumMode.items[1].kind, 'back');
  assert.equal(cachedAlbumMode.items[2].kind, 'medium');

  // 3. Greatest Hits compilation in per-track mode skips MusicBrainz/CAA packaging lookup & still loads artist/live photos
  const prevMb = mbLookupCount;
  const prevCaa = caaLookupCount;
  const compGallery = await engine.fetchGallery(
    { title: 'Hit Song', artist: 'The Band', album: 'Greatest Hits' },
    {
      coverArt: { url: 'https://cdn.example/gh-front.jpg', source: 'bluos' },
      artist: { name: 'The Band', wikiUrl: 'https://en.wikipedia.org/wiki/The_Band', fanartUrls: ['https://cdn.example/fanart-gh.jpg'] },
      album: { title: 'Greatest Hits', backCoverUrl: 'https://cdn.example/gh-back.jpg' },
      albumSession: { active: false }
    }
  );
  assert.equal(mbLookupCount, prevMb);
  assert.equal(caaLookupCount, prevCaa);
  assert.deepEqual(compGallery.items.map((it) => it.kind), ['front', 'fanart', 'photo', 'back']);
});

test('MetadataEngine fetchAll skips fetchTracklist when there is no matching BluOS queue and !albumSession.active', async () => {
  const DebugLogger = require('../js/logger.js');
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: '', listenbrainzToken: '', theAudioDbApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const logger = new DebugLogger.TrackDebugLogger();
  let tracklistCalls = 0;
  let mbReleaseLookupCalls = 0;

  const engine = new MetadataEngine({
    cache,
    logger,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('musicbrainz.org/ws/2/release?') || u.includes('musicbrainz.org/ws/2/release/')) {
        mbReleaseLookupCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            id: 'rel-1',
            title: 'Studio LP',
            date: '2020',
            media: [{
              position: 1,
              tracks: [
                { position: 1, title: 'Track One', length: 200000 },
                { position: 2, title: 'Track Two', length: 210000 }
              ]
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const origFetchTracklist = engine.fetchTracklist.bind(engine);
  engine.fetchTracklist = (...args) => {
    tracklistCalls += 1;
    return origFetchTracklist(...args);
  };

  // 1. Stale TIDAL Connect queue / mixed queue + albumSession.active === false -> skips fetchTracklist completely
  logger.startTrack('track one::band::studio lp', { title: 'Track One', artist: 'Band', album: 'Studio LP', service: 'TIDAL connect' });
  const mixedRes = await engine.fetchAll(
    { title: 'Track One', artist: 'Band', album: 'Studio LP', service: 'TIDAL connect' },
    {
      enabledViews: { lyrics: false, credits: false, anecdotes: false, album: false, tracklist: true, artist: false, gallery: false, related: false },
      albumSession: { active: false },
      playlistQueue: {
        songs: [
          { id: 0, title: 'Unrelated Song', artist: 'Other', album: 'Other LP' },
          { id: 1, title: 'Track One', artist: 'Band', album: 'Studio LP' },
          { id: 2, title: 'Another Song', artist: 'Third', album: 'Third LP' }
        ]
      }
    }
  );
  assert.equal(tracklistCalls, 0);
  assert.equal(mbReleaseLookupCalls, 0);
  assert.equal(mixedRes.mbTracklist, null);
  assert.equal(mixedRes.tracklist, null);
  const skipDecision = logger.getCurrentSession().decisions.find((d) => d.scope === 'metadata.tracklist' && d.decision === 'skipped_non_album_context');
  assert.ok(skipDecision);

  // 2. Active Album Session (albumSession.active === true) -> runs fetchTracklist and returns tracklist view
  const activeRes = await engine.fetchAll(
    { title: 'Track One', artist: 'Band', album: 'Studio LP', service: 'TIDAL connect' },
    {
      enabledViews: { lyrics: false, credits: false, anecdotes: false, album: false, tracklist: true, artist: false, gallery: false, related: false },
      albumSession: { active: true },
      playlistQueue: null
    }
  );
  // Pre-seed via direct releaseId won't be set above, so verify fetchTracklist WAS invoked when active === true
  assert.equal(tracklistCalls, 1);
  assert.equal(activeRes.mbTracklist, null); // no release-group mocked, confirming fetchTracklist attempted lookup

  // 3. Matching BluOS album queue run (even if albumSession.active starts false) -> runs fetchTracklist
  await engine.fetchAll(
    { title: 'Track One', artist: 'Band', album: 'Studio LP', service: 'TIDAL' },
    {
      enabledViews: { lyrics: false, credits: false, anecdotes: false, album: false, tracklist: true, artist: false, gallery: false, related: false },
      albumSession: { active: false },
      playlistQueue: {
        songs: [
          { id: 0, title: 'Track One', artist: 'Band', album: 'Studio LP', totlen: 200 },
          { id: 1, title: 'Track Two', artist: 'Band', album: 'Studio LP', totlen: 210 }
        ]
      }
    }
  );
  assert.equal(tracklistCalls, 2);
});

test('Collaborator Crossovers: excludes Rock and Roll Hall of Fame, Grammy nominations, and other awards from prompt, bio gate, and summaries', async () => {
  const Metadata = require('../js/metadata.js');
  const DebugLogger = require('../js/logger.js');

  // 1. sanitizeCrossoverSummary strips halls of fame and Grammy awards/nominations while preserving bands/works
  assert.equal(
    Metadata.sanitizeCrossoverSummary('Also: Pearl Jam, Temple of the Dog, Mad Season, Rock and Roll Hall of Fame'),
    'Also: Pearl Jam, Temple of the Dog, Mad Season'
  );
  assert.equal(
    Metadata.sanitizeCrossoverSummary('Also: Smash Mouth, Grammy nomination for "All Star", The Defiant'),
    'Also: Smash Mouth, The Defiant'
  );
  assert.equal(
    Metadata.sanitizeCrossoverSummary('Also: Red Hot Chili Peppers, Chickenfoot, Grammy Awards'),
    'Also: Red Hot Chili Peppers, Chickenfoot'
  );
  assert.equal(
    Metadata.sanitizeCrossoverSummary('Also: Pearl Jam (Rock and Roll Hall of Fame), Soundgarden'),
    'Also: Pearl Jam, Soundgarden'
  );
  assert.equal(
    Metadata.sanitizeCrossoverSummary('Also: Beck, Grammy Awards'),
    'Also: Beck'
  );
  assert.equal(
    Metadata.sanitizeCrossoverSummary('Also: Rock and Roll Hall of Fame, Grammy Awards'),
    ''
  );

  // 2. inspectCollaboratorWikiSummary rejects award/Hall-of-Fame-only sentences and prefers clean band sentences
  const hallOnlyCheck = Metadata.inspectCollaboratorWikiSummary({
    title: 'Jane Doe',
    extract: 'Jane Doe is an American guitarist best known for playing with Patent Pending. She was inducted into the Rock and Roll Hall of Fame in 2017.'
  }, 'Jane Doe', 'Guitar', { artist: 'Patent Pending', album: "Spring Break '99", title: 'All Star' });
  assert.equal(hallOnlyCheck.kept, false);
  assert.equal(hallOnlyCheck.reason, 'self_referential_or_sparse');

  const grammyOnlyCheck = Metadata.inspectCollaboratorWikiSummary({
    title: 'John Smith',
    extract: 'John Smith is a songwriter for Patent Pending. He is best known for winning three Grammy Awards.'
  }, 'John Smith', 'Writer', { artist: 'Patent Pending', album: "Spring Break '99", title: 'All Star' });
  assert.equal(grammyOnlyCheck.kept, false);
  assert.equal(grammyOnlyCheck.reason, 'self_referential_or_sparse');

  const gregCampBio = 'Gregory Dean Camp is an American guitarist, songwriter, and vocalist. He is best known as a founding member of the rock band Smash Mouth and served as a guitarist and songwriter across several stints. Camp is credited as one of the main songwriters for the band, and as such received a Grammy nomination for the song "All Star". Since leaving the band for a solo career in 2008, he has rejoined Smash Mouth periodically. Camp is currently a member of The Defiant.';
  const campCheck = Metadata.inspectCollaboratorWikiSummary({
    title: 'Greg Camp',
    extract: gregCampBio
  }, 'Greg Camp', 'Composer, Lyricist', { artist: 'Patent Pending', album: "Spring Break '99", title: 'All Star' });
  assert.equal(campCheck.kept, true);
  assert.doesNotMatch(campCheck.summary, /grammy|hall of fame/i);
  assert.doesNotMatch(campCheck.whisperText, /grammy|hall of fame/i);

  // 3. End-to-end fetchCollaboratorCrossovers: updated prompt + deterministic defense-in-depth sanitizer
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { geminiApiKey: 'test-key-123', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack("all star::patent pending::spring break '99", { title: 'All Star', artist: 'Patent Pending', album: "Spring Break '99" });

  let capturedPrompt = '';
  const engine = new MetadataEngine({
    cache,
    logger,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, fetchOpts) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/Greg_Camp')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Greg Camp',
            type: 'standard',
            extract: gregCampBio
          })
        };
      }
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/Mike_McCready')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Mike McCready',
            type: 'standard',
            extract: 'Michael David McCready is an American musician known for being a founding member and lead guitarist of Pearl Jam. McCready was also a member of Temple of the Dog and Mad Season. He was inducted into the Rock and Roll Hall of Fame as a part of Pearl Jam in 2017.'
          })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const body = fetchOpts && fetchOpts.body ? JSON.parse(fetchOpts.body) : null;
        capturedPrompt = body && body.contents && body.contents[0] && body.contents[0].parts && body.contents[0].parts[0]
          ? body.contents[0].parts[0].text
          : '';
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify([
                    {
                      name: 'Greg Camp',
                      summary: 'Also: Smash Mouth, Grammy nomination for "All Star", The Defiant',
                      whisperText: 'As a composer and lyricist on this track, he is known as a founding member of Smash Mouth with a Grammy nomination for "All Star".'
                    },
                    {
                      name: 'Mike McCready',
                      summary: 'Also: Rock and Roll Hall of Fame',
                      whisperText: 'He was inducted into the Rock and Roll Hall of Fame.'
                    }
                  ])
                }]
              }
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const res = await engine.fetchCollaboratorCrossovers(
    { title: 'All Star', artist: 'Patent Pending', album: "Spring Break '99" },
    {
      credits: {
        performers: [{ name: 'Mike McCready', roles: ['Guitar'] }],
        songwriting: [{ name: 'Greg Camp', roles: ['Composer', 'Lyricist'] }]
      }
    }
  );

  // Prompt no longer asks for awards or halls of fame and explicitly excludes them
  const promptHeader = capturedPrompt.split('\nVerified Collaborator Biographies:')[0];
  assert.doesNotMatch(promptHeader, /\/awards|songs,\s*or halls of fame/i);
  assert.match(promptHeader, /EXCLUDE AWARDS & HONORS/i);

  // Greg Camp's summary & whisperText are scrubbed of the Grammy nomination
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].name, 'Greg Camp');
  assert.equal(res.items[0].summary, 'Also: Smash Mouth, The Defiant');
  assert.doesNotMatch(res.items[0].whisperText, /grammy/i);
  assert.match(res.items[0].whisperText, /Smash Mouth/);

  // Mike McCready (whose Gemini summary was solely Rock and Roll Hall of Fame) is filtered out
  assert.ok(res.skipped.some((s) => s.name === 'Mike McCready' && s.reason === 'gemini_award_or_hall_of_fame_only'));
});

test('Keep-Awake Timeout Setting: defaults to 30m, supports 0 (always), stops after idle minutes, and wakes on remote input', () => {
  const { AppController } = require('../js/app.js');
  const UIManager = require('../js/ui.js').constructor;
  const storage = createMemoryStorage();
  const defaults = Config.loadSettings(storage);
  assert.equal(defaults.ui.keepScreenAwakeMinutes, 30);

  const savedAlways = Config.saveSettings({ ui: { keepScreenAwakeMinutes: 0 } }, storage);
  assert.equal(savedAlways.ui.keepScreenAwakeMinutes, 0);
  assert.equal(Config.loadSettings(storage).ui.keepScreenAwakeMinutes, 0);

  const savedCustom = Config.saveSettings({ ui: { keepScreenAwakeMinutes: 45 } }, storage);
  assert.equal(savedCustom.ui.keepScreenAwakeMinutes, 45);

  const prevDoc = global.document;
  const prevUi = global.BluOSTV && global.BluOSTV.UI;

  const makeEl = (initial = {}) => {
    const classes = new Set();
    return {
      value: initial.value !== undefined ? initial.value : '',
      checked: Boolean(initial.checked),
      disabled: false,
      textContent: '',
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (force) classes.add(c);
          else classes.delete(c);
        },
        contains: (c) => classes.has(c)
      }
    };
  };

  const elements = {
    'set-bluos-port': makeEl({ value: '11000' }),
    'set-keep-screen-awake': makeEl({ checked: true }),
    'set-keep-screen-awake-minutes': makeEl({ value: '30' }),
    'keep-awake-minutes-wrap': makeEl()
  };
  global.document = {
    getElementById: (id) => elements[id] || null
  };

  let savedPatch = null;
  const uiMgr = new UIManager();
  uiMgr._handlers = {
    onSaveSettings: (patch) => {
      savedPatch = patch;
      return patch;
    }
  };
  uiMgr.populateSettingsForm({ ui: { keepScreenAwake: false, keepScreenAwakeMinutes: 0 } });
  assert.equal(elements['set-keep-screen-awake'].checked, false);
  assert.equal(elements['set-keep-screen-awake-minutes'].value, '0');
  assert.equal(elements['set-keep-screen-awake-minutes'].disabled, true);
  assert.equal(elements['keep-awake-minutes-wrap'].classList.contains('is-dimmed'), true);

  elements['set-keep-screen-awake'].checked = true;
  elements['set-keep-screen-awake-minutes'].value = '0';
  uiMgr._submitSettingsForm();
  assert.equal(savedPatch.ui.keepScreenAwakeMinutes, 0);
  assert.equal(elements['set-keep-screen-awake-minutes'].disabled, false);
  assert.equal(elements['keep-awake-minutes-wrap'].classList.contains('is-dimmed'), false);

  const keepAwakeCalls = [];
  if (!global.BluOSTV) global.BluOSTV = {};
  global.BluOSTV.UI = {
    setKeepScreenAwake(active) {
      keepAwakeCalls.push(Boolean(active));
    },
    isSettingsOpen: () => false,
    setProgressPauseDimmed() {},
    setShowcaseOledDimmed() {},
    setScreensaverActive() {}
  };

  try {
    const ctrl = new AppController();
    const t0 = 1_000_000;
    ctrl.state.lastActivityAt = t0;
    ctrl.state.lastStatus = { state: 'play' };
    ctrl.state.settings = {
      ui: {
        keepScreenAwake: true,
        keepScreenAwakeMinutes: 30,
        showcaseIdleDimSeconds: 30
      }
    };

    // Active before 30 minutes elapse since last remote input
    ctrl._syncKeepScreenAwake(t0 + (29 * 60 * 1000));
    assert.equal(keepAwakeCalls.at(-1), true);

    // Stops once 30 minutes elapse without remote input
    ctrl._syncKeepScreenAwake(t0 + (30 * 60 * 1000));
    assert.equal(keepAwakeCalls.at(-1), false);

    // Remote activity immediately restarts keep-awake while still playing
    ctrl._markActivity();
    assert.equal(keepAwakeCalls.at(-1), true);

    // Setting keepScreenAwakeMinutes = 0 ("always") never times out
    ctrl.state.lastActivityAt = t0;
    ctrl.state.settings.ui.keepScreenAwakeMinutes = 0;
    ctrl._syncKeepScreenAwake(t0 + (240 * 60 * 1000));
    assert.equal(keepAwakeCalls.at(-1), true);
  } finally {
    global.document = prevDoc;
    global.BluOSTV.UI = prevUi;
  }
});

test('Pointer clicks on onscreen transport buttons (e.g. #btn-next) and non-interactive areas blur sticky focus rings', () => {
  const { AppController } = require('../js/app.js');
  const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'styles.css'), 'utf8');
  assert.match(css, /button:focus:not\(:focus-visible\)/);

  const prevDoc = global.document;
  const prevWin = global.window;
  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;

  const listeners = new Map();
  let nextBlurCount = 0;
  let dialogBtnBlurCount = 0;

  const bodyEl = { tagName: 'BODY', parentNode: null };
  const artworkEl = { id: 'track-artwork', tagName: 'IMG', parentNode: bodyEl };
  const stageViewEl = {
    id: 'view-lyrics',
    tagName: 'ARTICLE',
    getAttribute: (name) => (name === 'tabindex' ? '-1' : (name === 'role' ? 'tabpanel' : null)),
    parentNode: bodyEl
  };
  const nextBtn = {
    id: 'btn-next',
    tagName: 'BUTTON',
    parentNode: bodyEl,
    matches: (sel) => sel === ':focus-visible',
    blur() {
      nextBlurCount += 1;
      if (doc.activeElement === nextBtn) {
        doc.activeElement = bodyEl;
      }
    }
  };
  const nextIconSpan = {
    tagName: 'SPAN',
    parentNode: nextBtn
  };
  const settingsDialog = { id: 'settings-dialog', tagName: 'DIALOG', parentNode: bodyEl };
  const dialogBtn = {
    id: 'btn-save-settings',
    tagName: 'BUTTON',
    parentNode: settingsDialog,
    blur() {
      dialogBtnBlurCount += 1;
    }
  };

  const doc = {
    body: bodyEl,
    documentElement: { tagName: 'HTML', parentNode: null },
    activeElement: bodyEl,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    getElementById() {
      return null;
    }
  };
  const emit = (type, evt) => {
    for (const fn of (listeners.get(type) || [])) fn(evt);
  };

  global.document = doc;
  global.window = undefined;
  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.UI = {
    isSettingsOpen: () => false,
    setProgressPauseDimmed: () => {},
    setShowcaseDimmed: () => {},
    scrollActiveStageView: () => {}
  };

  try {
    const ctrl = new AppController();
    ctrl._bindGlobalInput();

    // 1. Magic Remote / pointer click on child span inside #btn-next (even when :focus-visible is true) blurs #btn-next
    doc.activeElement = nextBtn;
    emit('pointerdown', { target: nextIconSpan });
    emit('focusin', { target: nextBtn });
    emit('click', { target: nextIconSpan, detail: 1, pointerType: 'mouse' });
    assert.equal(nextBlurCount, 1);
    assert.equal(doc.activeElement, bodyEl);

    // 2. Keyboard activation (Enter with detail=0, no pointerdown) preserves focus on #btn-next
    doc.activeElement = nextBtn;
    emit('keydown', { key: 'Enter', keyCode: 13, preventDefault() {} });
    emit('focusin', { target: nextBtn });
    emit('click', { target: nextBtn, detail: 0, pointerType: '' });
    assert.equal(nextBlurCount, 1);
    assert.equal(doc.activeElement, nextBtn);

    // 3. Clicking a non-interactive area (artwork or stage view) blurs any focused #btn-next
    emit('pointerdown', { target: artworkEl });
    assert.equal(nextBlurCount, 2);
    assert.equal(doc.activeElement, bodyEl);

    doc.activeElement = nextBtn;
    emit('mousedown', { target: stageViewEl });
    assert.equal(nextBlurCount, 3);
    assert.equal(doc.activeElement, bodyEl);

    // 4. Controls inside #settings-dialog keep focus when clicked
    doc.activeElement = dialogBtn;
    emit('pointerdown', { target: dialogBtn });
    emit('click', { target: dialogBtn, detail: 1, pointerType: 'mouse' });
    assert.equal(dialogBtnBlurCount, 0);
    assert.equal(doc.activeElement, dialogBtn);
  } finally {
    global.document = prevDoc;
    global.window = prevWin;
    globalThis.BluOSTV.UI = prevUI;
  }
});

test('Collaborator Crossovers: caches Gemini refinements (and rejections) for anecdotesTtlDays keyed by edition-stripped album, skips caching on errors, and handles partial hits', async () => {
  assert.equal(CACHE_VERSIONS.collaboratorCrossover, 2);
  assert.equal(isObsoleteCacheKey('collaborator:crossover:v2:en|gemini-3.5-flash-lite::greg camp::patent pending|spring break 99::composer'), false);
  assert.equal(isObsoleteCacheKey('collaborator:crossover:v1:en|gemini-3.5-flash-lite::greg camp::patent pending|spring break 99::composer'), true);
  assert.equal(isObsoleteCacheKey('collaborator:crossover:v0:en::greg camp::patent pending|spring break 99::composer'), true);
  assert.equal(isObsoleteCacheKey('collaborator:crossover::greg camp::patent pending|spring break 99::composer'), true);

  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-key-123', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' },
    cache: { standardTtlDays: 30, unsyncedLyricsTtlDays: 7, anecdotesTtlDays: 90 }
  }, storage);

  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const recordedSets = [];
  const origSet = cache.set.bind(cache);
  cache.set = (key, value, ttlDays) => {
    recordedSets.push({ key, value, ttlDays });
    return origSet(key, value, ttlDays);
  };

  let geminiCalls = 0;
  let lastGeminiPrompt = '';
  let geminiShouldFail = false;

  const bios = {
    Greg_Camp: 'Gregory Scott Camp is an American songwriter best known as the founding guitarist and primary songwriter of Smash Mouth, and later formed The Defiant.',
    Mike_McCready: 'Michael David McCready is an American musician who is the lead guitarist of Pearl Jam and was also a member of Temple of the Dog.',
    Chad_Smith: 'Chadwick Gaylord Smith is an American musician who has been the drummer of Red Hot Chili Peppers since 1988 and also played with Chickenfoot.'
  };

  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, fetchOpts) => {
      const u = String(url);
      for (const [slug, extract] of Object.entries(bios)) {
        if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/' + slug)) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              title: slug.replace(/_/g, ' '),
              type: 'standard',
              extract
            })
          };
        }
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        geminiCalls += 1;
        const body = fetchOpts && fetchOpts.body ? JSON.parse(fetchOpts.body) : null;
        lastGeminiPrompt = body && body.contents && body.contents[0] && body.contents[0].parts && body.contents[0].parts[0]
          ? body.contents[0].parts[0].text
          : '';
        if (geminiShouldFail) {
          return {
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } })
          };
        }
        const payload = [];
        if (lastGeminiPrompt.includes('- Name: Greg Camp')) {
          payload.push({
            name: 'Greg Camp',
            summary: 'Also: Smash Mouth, The Defiant',
            whisperText: 'Greg Camp (Composer) is also the founding guitarist and primary songwriter of Smash Mouth and The Defiant.'
          });
        }
        if (lastGeminiPrompt.includes('- Name: Mike McCready')) {
          payload.push({ name: 'Mike McCready', summary: '', whisperText: '' });
        }
        if (lastGeminiPrompt.includes('- Name: Chad Smith')) {
          payload.push({
            name: 'Chad Smith',
            summary: 'Also: Red Hot Chili Peppers, Chickenfoot',
            whisperText: 'Chad Smith (Drums) has also anchored the Red Hot Chili Peppers since 1988 and played with Chickenfoot.'
          });
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 1. Transient Gemini error (429 across chain) falls back deterministically and does NOT poison cache
  geminiShouldFail = true;
  const failRes = await engine.fetchCollaboratorCrossovers(
    { title: 'All Star', artist: 'Patent Pending', album: "Spring Break '99" },
    { credits: { songwriting: [{ name: 'Greg Camp', roles: ['Composer'] }] } }
  );
  assert.equal(geminiCalls, 2);
  assert.equal(failRes.items.length, 1);
  assert.equal(recordedSets.filter((w) => w.key.startsWith('collaborator:crossover:')).length, 0);

  // 2. First successful Gemini call caches both kept (Greg Camp) and rejected (Mike McCready) for 90 days
  engine.resetGeminiCooldown();
  geminiShouldFail = false;
  const res1 = await engine.fetchCollaboratorCrossovers(
    { title: 'All Star', artist: 'Patent Pending', album: "Spring Break '99" },
    {
      credits: {
        songwriting: [{ name: 'Greg Camp', roles: ['Composer'] }],
        performers: [{ name: 'Mike McCready', roles: ['Guitar'] }]
      }
    }
  );
  assert.equal(geminiCalls, 3);
  assert.equal(res1.items.length, 1);
  assert.equal(res1.items[0].name, 'Greg Camp');
  assert.equal(res1.items[0].summary, 'Also: Smash Mouth, The Defiant');
  assert.ok(res1.skipped.some((s) => s.name === 'Mike McCready' && s.reason === 'gemini_self_referential_filter'));

  const crossoverWrites1 = recordedSets.filter((w) => w.key.startsWith('collaborator:crossover:v2:'));
  assert.equal(crossoverWrites1.length, 2);
  assert.ok(crossoverWrites1.every((w) => w.ttlDays === 90));
  assert.ok(crossoverWrites1.some((w) => w.key.includes("patent pending|spring break '99") && w.value.status === 'ok'));
  assert.ok(crossoverWrites1.some((w) => w.key.includes('mike mccready') && w.value.status === 'rejected'));

  // 3. Replay on another track of the same album (even with edition suffix) makes 0 Gemini calls
  const res2 = await engine.fetchCollaboratorCrossovers(
    { title: 'Another Track', artist: 'Patent Pending', album: "Spring Break '99 (Deluxe Edition)" },
    {
      credits: {
        songwriting: [{ name: 'Greg Camp', roles: ['Composer'] }],
        performers: [{ name: 'Mike McCready', roles: ['Guitar'] }]
      }
    }
  );
  assert.equal(geminiCalls, 3);
  assert.equal(res2.items.length, 1);
  assert.equal(res2.items[0].summary, 'Also: Smash Mouth, The Defiant');
  assert.ok(res2.skipped.some((s) => s.name === 'Mike McCready' && s.reason === 'gemini_self_referential_filter'));

  // 4. Partial hit: cached Greg Camp + uncached Chad Smith prompts Gemini ONLY for Chad Smith
  const res3 = await engine.fetchCollaboratorCrossovers(
    { title: 'Third Track', artist: 'Patent Pending', album: "Spring Break '99" },
    {
      credits: {
        songwriting: [{ name: 'Greg Camp', roles: ['Composer'] }],
        performers: [{ name: 'Chad Smith', roles: ['Drums'] }]
      }
    }
  );
  assert.equal(geminiCalls, 4);
  assert.equal(lastGeminiPrompt.includes('- Name: Greg Camp'), false);
  assert.equal(lastGeminiPrompt.includes('- Name: Chad Smith'), true);
  assert.deepEqual(res3.items.map((x) => x.name), ['Chad Smith', 'Greg Camp']);

  // 5. Different album by the same artist gets its own cache key and calls Gemini cleanly
  const res4 = await engine.fetchCollaboratorCrossovers(
    { title: 'Track On Next LP', artist: 'Patent Pending', album: 'Second Studio Album' },
    { credits: { songwriting: [{ name: 'Greg Camp', roles: ['Composer'] }] } }
  );
  assert.equal(geminiCalls, 5);
  assert.equal(res4.items.length, 1);
  assert.ok(recordedSets.some((w) => w.key.includes('patent pending|second studio album') && w.ttlDays === 90));
});

test('Collaborator Crossovers: excludes current & former band members (even with side/solo projects), boosts "production" in other, and falls through wave-2 to real producers', async () => {
  const Metadata = require('../js/metadata.js');

  const brettExtract = "Brett Lewis Anderson is an English singer best known as the lead singer-songwriter and primary lyricist of the rock band Suede. After Suede disbanded in 2003, he fronted the Tears with former Suede guitarist Bernard Butler in 2004–2006, and released four solo albums on which he also played guitar and keyboards. Suede re-formed in 2010; they continue to record and tour.";
  const matExtract = "Mathew David Osman is an English musician and author, best known as the bassist in the rock band Suede. Osman and singer Brett Anderson are the only remaining founding members left in Suede and, along with drummer Simon Gilbert, have appeared on every Suede album. Osman's younger brother by three years is the TV presenter and author Richard Osman.";
  const bernardExtract = "Bernard Joseph Butler is an English musician, songwriter and record producer. He is best known for being the guitarist for the band Suede from 1989 to 1994, appearing on the albums Suede (1993) and Dog Man Star (1994). After leaving Suede, he formed McAlmont & Butler and The Tears.";
  const oakesExtract = "Richard John Oakes is an English musician and songwriter, best known as the guitarist, occasional pianist, backing vocalist and co-songwriter of the English band Suede. Outside Suede, he has recorded with Sean McGhee in Artmagic.";

  // 1. Deterministic band-member gate rejects current & former members even when they have side/solo projects
  for (const [person, extract] of [
    ['Brett Anderson', brettExtract],
    ['Mat Osman', matExtract],
    ['Bernard Butler', bernardExtract],
    ['Richard Oakes', oakesExtract]
  ]) {
    assert.equal(Metadata.isBandMemberBioForArtist(extract, 'Suede'), true, `${person} should be detected as a Suede band member`);
    const chk = Metadata.inspectCollaboratorWikiSummary(
      { title: person, extract },
      person,
      'vocals',
      { artist: 'Suede', album: 'Sci-Fi Lullabies Vol. 2', title: 'The Sadness in You, The Sadness in Me' }
    );
    assert.equal(chk.kept, false, `${person} should be rejected as a crossover on Suede`);
    assert.equal(chk.reason, 'band_member');
  }

  assert.equal(
    Metadata.inspectCollaboratorWikiSummary(
      {
        title: 'Damon Albarn',
        extract: 'Damon Albarn is an English musician, singer and songwriter, best known as the frontman of the rock band Blur and as the co-founder of the virtual band Gorillaz.'
      },
      'Damon Albarn',
      'Vocals',
      { artist: 'Blur', album: 'Parklife', title: 'Girls & Boys' }
    ).reason,
    'band_member'
  );

  assert.equal(
    Metadata.inspectCollaboratorWikiSummary(
      {
        title: 'Thom Yorke',
        extract: 'Thomas Edward Yorke is an English musician and the main vocalist and songwriter of the rock band Radiohead. He has also fronted Atoms for Peace and The Smile.'
      },
      'Thom Yorke',
      'Vocals',
      { artist: 'Radiohead', album: 'OK Computer', title: 'Paranoid Android' }
    ).reason,
    'band_member'
  );

  assert.equal(
    Metadata.inspectCollaboratorWikiSummary(
      {
        title: 'Paul McCartney',
        extract: 'Sir James Paul McCartney is an English singer, songwriter and musician who gained worldwide fame with the Beatles, for whom he played bass guitar and shared primary songwriting and lead vocal duties. He later formed the band Wings.'
      },
      'Paul McCartney',
      'Bass',
      { artist: 'The Beatles', album: 'Abbey Road', title: 'Come Together' }
    ).reason,
    'band_member'
  );

  assert.equal(
    Metadata.inspectCollaboratorWikiSummary(
      {
        title: 'Peter Gabriel',
        extract: 'Peter Brian Gabriel is an English musician. He rose to fame as the original lead singer and flautist of the progressive rock band Genesis before launching a solo career. He later released solo albums including So (1986) and collaborated with Kate Bush.'
      },
      'Peter Gabriel',
      'Vocals',
      { artist: 'Genesis', album: 'Selling England by the Pound', title: 'Firth of Fifth' }
    ).reason,
    'band_member'
  );

  assert.equal(
    Metadata.inspectCollaboratorWikiSummary(
      {
        title: 'Roger Waters',
        extract: 'George Roger Waters is an English musician and songwriter. In 1965, he co-founded the progressive rock band Pink Floyd and went on to release solo albums including Amused to Death.'
      },
      'Roger Waters',
      'Bass',
      { artist: 'Pink Floyd', album: 'The Dark Side of the Moon', title: 'Money' }
    ).reason,
    'band_member'
  );

  assert.equal(
    Metadata.isBandMemberBioForArtist(
      'יובל בנאי הוא זמר, מוזיקאי ופזמונאי ישראלי, סולן להקת משינה מאז הקמתה.',
      'משינה'
    ),
    true
  );

  // Genuine outside collaborators, touring/session players, and collaborators on a solo artist track are kept
  const edBullerExtract = 'Ed Buller is an English record producer best known for his work with Pulp, Suede, White Lies, and The Psychedelic Furs.';
  const edChk = Metadata.inspectCollaboratorWikiSummary(
    { title: 'Ed Buller', extract: edBullerExtract },
    'Ed Buller',
    'production',
    { artist: 'Suede', album: 'Sci-Fi Lullabies Vol. 2', title: 'The Sadness in You, The Sadness in Me' }
  );
  assert.equal(edChk.kept, true);

  const godrichChk = Metadata.inspectCollaboratorWikiSummary(
    {
      title: 'Nigel Godrich',
      extract: 'Nigel Timothy Godrich is an English record producer and audio engineer, best known for his work with Radiohead, Paul McCartney, and Beck.'
    },
    'Nigel Godrich',
    'Producer',
    { artist: 'Radiohead', album: 'OK Computer', title: 'Paranoid Android' }
  );
  assert.equal(godrichChk.kept, true);

  const mcalmontChk = Metadata.inspectCollaboratorWikiSummary(
    {
      title: 'David McAlmont',
      extract: 'David McAlmont is an English singer-songwriter who collaborated with former Suede guitarist Bernard Butler as McAlmont & Butler and released solo albums.'
    },
    'David McAlmont',
    'Vocals',
    { artist: 'Suede', album: 'Sci-Fi Lullabies Vol. 2', title: 'The Sadness in You, The Sadness in Me' }
  );
  assert.equal(mcalmontChk.kept, true);

  const touringChk = Metadata.inspectCollaboratorWikiSummary(
    {
      title: 'Neil Codling',
      extract: 'Neil Codling served as a touring keyboardist for Suede and played with Pulp and Penguin Cafe Orchestra.'
    },
    'Neil Codling',
    'Keyboards',
    { artist: 'Suede', album: 'Coming Up', title: 'Trash' }
  );
  assert.equal(touringChk.kept, true);

  // Bernard Butler on a Brett Anderson solo track is NOT a member of "Brett Anderson"
  const butlerOnBrettSolo = Metadata.inspectCollaboratorWikiSummary(
    { title: 'Bernard Butler', extract: bernardExtract },
    'Bernard Butler',
    'Guitar',
    { artist: 'Brett Anderson', album: 'Wilderness', title: 'Back to You' }
  );
  assert.equal(butlerOnBrettSolo.kept, true);

  // 2. "production" role inside `other` bucket receives producer priority (85)
  const suedeCredits = {
    performers: [
      { name: 'Brett Anderson', roles: ['vocals'] },
      { name: 'Bernard Butler', roles: ['guitars', 'keyboards'] },
      { name: 'Richard Oakes', roles: ['guitars'] },
      { name: 'Mat Osman', roles: ['bass'] }
    ],
    production: [
      { name: 'Ed Buller', roles: ['mixing'] }
    ],
    other: [
      { name: 'Ed Buller', roles: ['production'] }
    ]
  };
  const rankedSuede = Metadata.selectCollaboratorCandidates(suedeCredits, 'Suede');
  const edRanked = rankedSuede.candidates.find((c) => c.name === 'Ed Buller');
  assert.ok(edRanked);
  assert.equal(edRanked.roleLabel, 'production');
  assert.equal(edRanked.score, 85);

  // 3. End-to-end Suede scenario: even when 4 high-pageview band members outrank Ed Buller in wave 1,
  //    all 4 are rejected as `band_member`, wave-2 picks up Ed Buller, and Gemini prompt includes EXCLUDE BAND MEMBERS.
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-key-123', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let capturedPrompt = '';
  const wikiBySlug = {
    Brett_Anderson: { title: 'Brett Anderson', extract: brettExtract },
    Bernard_Butler: { title: 'Bernard Butler', extract: bernardExtract },
    Richard_Oakes: { title: 'Richard Oakes', extract: oakesExtract },
    Mat_Osman: { title: 'Mat Osman', extract: matExtract },
    Ed_Buller: { title: 'Ed Buller', extract: edBullerExtract }
  };
  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, fetchOpts) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('prop=pageviews')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: {
              pages: {
                1: { title: 'Brett Anderson', pageviews: { '2026-12-01': 15000 } },
                2: { title: 'Bernard Butler', pageviews: { '2026-12-01': 12000 } },
                3: { title: 'Richard Oakes', pageviews: { '2026-12-01': 9000 } },
                4: { title: 'Mat Osman', pageviews: { '2026-12-01': 8000 } },
                5: { title: 'Ed Buller', pageviews: { '2026-12-01': 500 } }
              }
            }
          })
        };
      }
      for (const [slug, info] of Object.entries(wikiBySlug)) {
        if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/' + slug)) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              title: info.title,
              type: 'standard',
              extract: info.extract
            })
          };
        }
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const body = fetchOpts && fetchOpts.body ? JSON.parse(fetchOpts.body) : null;
        capturedPrompt = body && body.contents && body.contents[0] && body.contents[0].parts && body.contents[0].parts[0]
          ? body.contents[0].parts[0].text
          : '';
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify([
                    {
                      name: 'Ed Buller',
                      summary: 'Also: Pulp, White Lies, The Psychedelic Furs',
                      whisperText: 'Ed Buller handled production on this track and has also produced records for Pulp, White Lies, and The Psychedelic Furs.'
                    }
                  ])
                }]
              }
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const suedeRes = await engine.fetchCollaboratorCrossovers(
    { title: 'The Sadness in You, The Sadness in Me', artist: 'Suede', album: 'Sci-Fi Lullabies Vol. 2' },
    { credits: suedeCredits }
  );

  assert.equal(suedeRes.items.length, 1);
  assert.equal(suedeRes.items[0].name, 'Ed Buller');
  assert.equal(suedeRes.items[0].summary, 'Also: Pulp, White Lies, The Psychedelic Furs');
  for (const bandMember of ['Brett Anderson', 'Bernard Butler', 'Richard Oakes', 'Mat Osman']) {
    assert.ok(
      suedeRes.skipped.some((s) => s.name === bandMember && s.reason === 'band_member'),
      `Expected ${bandMember} to be skipped with reason band_member`
    );
  }
  assert.match(capturedPrompt, /EXCLUDE BAND MEMBERS/i);
});

test('Gemini skip-settle delay: aborts rapid skips before sending Gemini HTTP requests while allowing settled tracks and skipSettleDelay calls', async () => {
  // Default constructor heuristics: live engine waits 1800ms, injected fetchFn defaults to 0ms
  const liveEngine = new MetadataEngine();
  assert.equal(liveEngine.geminiSettleDelayMs, 1800);
  assert.equal(liveEngine.geminiRpmCooldownMs, 25000);
  assert.equal(liveEngine.geminiRpdCooldownMs, 15 * 60 * 1000);

  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-key-123', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' },
    ui: { enabledViews: { lyrics: false, credits: false, anecdotes: false, album: false, tracklist: false, artist: false, gallery: false, related: true } }
  }, storage);

  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let geminiCalls = 0;
  const geminiCallTimestamps = [];
  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    geminiSettleDelayMs: 60,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      if (String(url).includes('generativelanguage.googleapis.com')) {
        geminiCalls += 1;
        geminiCallTimestamps.push(Date.now());
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    artists: [{ name: 'Portishead', reason: 'Shared trip-hop textures' }],
                    tracks: [{ title: 'Glory Box', artist: 'Portishead', reason: 'Moody downtempo match' }]
                  })
                }]
              }
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });
  assert.equal(engine.geminiSettleDelayMs, 60);

  // 1. Track skipped after 15ms (< 60ms settle delay) sends 0 Gemini HTTP requests
  const skipController = new AbortController();
  const skippedPromise = engine.fetchAll(
    { title: 'Skipped Track', artist: 'Massive Attack', album: 'Mezzanine' },
    { signal: skipController.signal }
  );
  setTimeout(() => skipController.abort(), 15);
  await skippedPromise;
  assert.equal(geminiCalls, 0);

  // 2. Settled track sends Gemini request after ~60ms, and immediate skipSettleDelay call bypasses wait
  const settledController = new AbortController();
  const startedAt = Date.now();
  const settledPromise = engine.fetchAll(
    { title: 'Settled Track', artist: 'Massive Attack', album: 'Mezzanine' },
    { signal: settledController.signal }
  );
  const bypassRes = await engine._callGemini('Quick Explore prompt', {
    skipSettleDelay: true,
    signal: settledController.signal
  });
  assert.equal(bypassRes.ok, true);
  assert.equal(geminiCalls, 1);

  const settledMeta = await settledPromise;
  assert.equal(geminiCalls, 2);
  assert.ok((geminiCallTimestamps[1] - startedAt) >= 45);
  assert.equal(settledMeta.related.artists[0].name, 'Portishead');

  // 3. Subsequent _callGemini on the same already-settled signal pays 0ms extra wait
  const followStart = Date.now();
  const followRes = await engine._callGemini('Tail whisper prompt', { signal: settledController.signal });
  assert.equal(followRes.ok, true);
  assert.equal(geminiCalls, 3);
  assert.ok((Date.now() - followStart) < 35);
});

test('Gemini per-model 429 cooldown & flash-lite fallback: isolates cooldowns per model, falls back on 429, distinguishes RPM vs RPD + Retry-After, and resets selectively', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-key-123', geminiModel: 'gemini-3.5-flash-lite', listenbrainzToken: '', theAudioDbApiKey: '' }
  }, storage);

  let fakeNow = 1000000;
  let geminiCalls = 0;
  const calledModels = [];
  let nextMode = 'rpm429';
  let modelModes = {};
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('track::artist::album', { title: 'Track', artist: 'Artist', album: 'Album' });

  const engine = new MetadataEngine({
    logger,
    nowFn: () => fakeNow,
    geminiRpmCooldownMs: 25000,
    geminiRpdCooldownMs: 900000,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('generativelanguage.googleapis.com')) {
        geminiCalls += 1;
        const m = u.match(/models\/([^:]+):generateContent/);
        const modelName = m ? decodeURIComponent(m[1]) : '';
        calledModels.push(modelName);
        const effectiveMode = modelModes[modelName] || nextMode;
        if (effectiveMode === 'rpm429') {
          return {
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 429, message: 'Quota exceeded for GenerateRequestsPerMinutePerProjectPerModel' } })
          };
        }
        if (effectiveMode === 'retryAfter45') {
          return {
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            headers: new Headers({ 'content-type': 'application/json', 'retry-after': '45' }),
            text: async () => JSON.stringify({ error: { code: 429, message: 'Rate limit exceeded' } })
          };
        }
        if (effectiveMode === 'rpd429') {
          return {
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 429, message: 'Quota exceeded for metric: GenerateRequestsPerDayPerProjectPerModel' } })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'ok-' + modelName }] } }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 1. RPM 429 across chain (3.5 -> 3.1) activates 25s cooldown on both; next calls skip network immediately
  const r1 = await engine._callGemini('prompt 1');
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 429);
  assert.equal(r1.model, 'gemini-3.1-flash-lite');
  assert.equal(geminiCalls, 2);

  nextMode = 'ok';
  const r2 = await engine._callGemini('prompt 2');
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 429);
  assert.equal(r2.cooldownSkipped, true);
  assert.equal(geminiCalls, 2);

  // Still inside 25s window at +24s
  fakeNow += 24000;
  const r3 = await engine._callGemini('prompt 3');
  assert.equal(r3.cooldownSkipped, true);
  assert.equal(geminiCalls, 2);

  // Past 25s window -> Gemini resumes
  fakeNow += 2000;
  const r4 = await engine._callGemini('prompt 4');
  assert.equal(r4.ok, true);
  assert.equal(r4.text, 'ok-gemini-3.5-flash-lite');
  assert.equal(geminiCalls, 3);

  // 2. Retry-After: 45 header extends RPM cooldown to 45s across both models
  nextMode = 'retryAfter45';
  await engine._callGemini('prompt 5');
  assert.equal(geminiCalls, 5);
  nextMode = 'ok';
  fakeNow += 30000;
  const r6 = await engine._callGemini('prompt 6');
  assert.equal(r6.cooldownSkipped, true);
  assert.equal(geminiCalls, 5);

  fakeNow += 16000;
  const r7 = await engine._callGemini('prompt 7');
  assert.equal(r7.ok, true);
  assert.equal(geminiCalls, 6);

  // 3. Daily RPD 429 activates 15-minute cooldown, and resetGeminiCooldown() clears it
  nextMode = 'rpd429';
  await engine._callGemini('prompt 8');
  assert.equal(geminiCalls, 8);
  nextMode = 'ok';
  fakeNow += 10 * 60 * 1000; // +10 min still blocked by 15m RPD cooldown
  const r9 = await engine._callGemini('prompt 9');
  assert.equal(r9.cooldownSkipped, true);
  assert.equal(geminiCalls, 8);

  engine.resetGeminiCooldown();
  const r10 = await engine._callGemini('prompt 10');
  assert.equal(r10.ok, true);
  assert.equal(geminiCalls, 9);

  // 4. Per-model isolation across all 4 models: helium (RPD 429) -> 3.8-flash (RPD 429) -> 3.5-flash-lite (RPM 429) -> 3.1-flash-lite
  calledModels.length = 0;
  modelModes = { 'gemini-helium': 'rpd429' };
  const p0 = await engine._callGemini('p0', { model: 'gemini-helium' });
  assert.equal(p0.ok, true);
  assert.equal(p0.model, 'gemini-3.8-flash');
  assert.deepEqual(calledModels, ['gemini-helium', 'gemini-3.8-flash']);

  // Next call skips cooled helium directly to 3.8-flash
  calledModels.length = 0;
  modelModes = { 'gemini-3.8-flash': 'rpd429' };
  const p1 = await engine._callGemini('p1', { model: 'gemini-helium' });
  assert.equal(p1.ok, true);
  assert.equal(p1.model, 'gemini-3.5-flash-lite');
  assert.deepEqual(calledModels, ['gemini-3.8-flash', 'gemini-3.5-flash-lite']);

  // Next call skips both cooled helium and 3.8-flash, starting directly on 3.5-flash-lite
  calledModels.length = 0;
  modelModes = {};
  const p2 = await engine._callGemini('p2', { model: 'gemini-helium' });
  assert.equal(p2.ok, true);
  assert.equal(p2.model, 'gemini-3.5-flash-lite');
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite']);

  // 3.5-flash-lite hits RPM 429 -> falls back to 3.1-flash-lite
  calledModels.length = 0;
  modelModes = { 'gemini-3.5-flash-lite': 'rpm429' };
  const p3 = await engine._callGemini('p3', { model: 'gemini-helium' });
  assert.equal(p3.ok, true);
  assert.equal(p3.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);

  // +10s: helium (15m RPD), 3.8 (15m RPD), and 3.5 (25s RPM) all skipped -> goes straight to 3.1-flash-lite
  fakeNow += 10000;
  calledModels.length = 0;
  modelModes = {};
  const p4 = await engine._callGemini('p4', { model: 'gemini-helium' });
  assert.equal(p4.ok, true);
  assert.equal(p4.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(calledModels, ['gemini-3.1-flash-lite']);

  // +16s (past 25s RPM on 3.5, still inside 15m RPD on helium & 3.8): skips both and resumes 3.5-flash-lite
  fakeNow += 16000;
  calledModels.length = 0;
  const p5 = await engine._callGemini('p5', { model: 'gemini-helium' });
  assert.equal(p5.ok, true);
  assert.equal(p5.model, 'gemini-3.5-flash-lite');
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite']);

  // Selective reset of only gemini-3.8-flash restores 3.8-flash while keeping helium cooled
  engine.resetGeminiCooldown('gemini-3.8-flash');
  calledModels.length = 0;
  const p6 = await engine._callGemini('p6', { model: 'gemini-helium' });
  assert.equal(p6.ok, true);
  assert.equal(p6.model, 'gemini-3.8-flash');
  assert.deepEqual(calledModels, ['gemini-3.8-flash']);

  // Selective reset of gemini-helium restores helium immediately
  engine.resetGeminiCooldown('gemini-helium');
  calledModels.length = 0;
  const p7 = await engine._callGemini('p7', { model: 'gemini-helium' });
  assert.equal(p7.ok, true);
  assert.equal(p7.model, 'gemini-helium');
  assert.deepEqual(calledModels, ['gemini-helium']);

  const decs = logger.getCurrentSession().decisions.filter((d) => d.scope === 'metadata.gemini');
  assert.ok(decs.some((d) => d.decision === 'cooldown_activated' && d.detail.reason === 'rpm'));
  assert.ok(decs.some((d) => d.decision === 'cooldown_activated' && d.detail.reason === 'rpd'));
  assert.ok(decs.some((d) => d.decision === 'cooldown_skipped'));
  assert.ok(decs.some((d) => d.decision === 'fallback_after_429' && d.detail.fromModel === 'gemini-helium' && d.detail.toModel === 'gemini-3.8-flash'));
  assert.ok(decs.some((d) => d.decision === 'fallback_after_429' && d.detail.fromModel === 'gemini-3.8-flash' && d.detail.toModel === 'gemini-3.5-flash-lite'));
  assert.ok(decs.some((d) => d.decision === 'cooldown_fallback_selected' && d.detail.primaryModel === 'gemini-helium'));
});

test('Multi-performer classical & soundtrack queue matching: full tracklist for both, Album Session only for shared performers', () => {
  const { AlbumSessionTracker } = require('../js/album-session.js');
  const { buildTracklistViewData } = require('../js/metadata.js');
  const { extractPlaylistAlbumRun } = require('../js/metadata-catalog.js');

  // 1. Exact Danny Elfman classical repro (16 tracks; tracks 7, 10, 14 drop orchestra/conductor)
  function makeElfmanSongs(includeAlbumId) {
    const album = 'Danny Elfman: Cello Concerto & Film Music';
    const fullArtist = 'Lionel Bringuier, Gautier Capuçon, BBC Concert Orchestra';
    const duoArtist = 'Gautier Capuçon, Jérôme Ducros';
    const titles = [
      'I. Cercare',
      'II. Moto (Quasi) Perpetuo',
      'III. Meditazione',
      'IV. Ritorno a Casa',
      'Edward Scissorhands: Ice Dance',
      "The Nightmare Before Christmas: Jack's Lament",
      'The Simpsons: Main Theme',
      "Alice in Wonderland: Alice's Theme",
      'Spider-Man: Main Titles',
      'Fifty Shades Freed: Freed',
      'Black Beauty: Main Titles',
      'Batman: Waltz to the Death',
      "Milk: Give 'Em Hope",
      'Fifty Shades of Grey: Shades of Grey',
      'Good Will Hunting: End Titles',
      "Dick Tracy: Tess' Theme"
    ];
    return titles.map((title, idx) => ({
      id: idx,
      service: 'Idagio',
      albumid: includeAlbumId ? 'Idagio:888' : '',
      title,
      artist: (idx === 6 || idx === 9 || idx === 13) ? duoArtist : fullArtist,
      album,
      totlen: 200 + idx
    }));
  }

  for (const withAlbumId of [true, false]) {
    const songs = makeElfmanSongs(withAlbumId);
    const playlist = { songs };
    const track1Status = {
      title: 'I. Cercare',
      artist: 'Lionel Bringuier, Gautier Capuçon, BBC Concert Orchestra',
      album: 'Danny Elfman: Cello Concerto & Film Music',
      totlen: 513,
      song: 0,
      service: 'IDAGIO',
      canMovePlayback: true
    };

    const run = extractPlaylistAlbumRun(playlist, track1Status);
    assert.ok(run, `extractPlaylistAlbumRun should succeed (withAlbumId=${withAlbumId})`);
    assert.equal(run.songs.length, 16);
    assert.equal(run.currentIndex, 0);

    const tl = buildTracklistViewData({
      status: track1Status,
      playlistQueue: playlist,
      canMovePlayback: true,
      enablePlaybackControls: true
    });
    assert.ok(tl);
    assert.equal(tl.totalTracks, 16);
    assert.equal(tl.tracks.length, 16);

    const tracker = new AlbumSessionTracker();
    tracker.onTrackChanged(track1Status, 1000);
    tracker.applyPlaylistQueue(playlist, track1Status);
    assert.equal(tracker.active, true);
    assert.equal(tracker.tier, 'tier_a_playlist');
    assert.equal(tracker.albumTrackNumber, 1);
    assert.equal(tracker.albumTotalTracks, 16);
    const initialAlbumKey = tracker.albumKey;
    tracker.recordSeenStories('track1-key', [{ title: 'Cello Concerto Origin', body: 'Story body', category: 'History' }]);

    // Advance from Track 6 -> Track 7 (different artist string, shares Gautier Capuçon)
    const track6Status = Object.assign({}, track1Status, {
      title: "The Nightmare Before Christmas: Jack's Lament",
      song: 5,
      totlen: 205
    });
    tracker.onTrackChanged(track6Status, 60000);
    assert.equal(tracker.active, true);
    assert.equal(tracker.albumKey, initialAlbumKey);

    const track7Status = {
      title: 'The Simpsons: Main Theme',
      artist: 'Gautier Capuçon, Jérôme Ducros',
      album: 'Danny Elfman: Cello Concerto & Film Music',
      totlen: 206,
      song: 6,
      service: 'IDAGIO',
      canMovePlayback: true
    };
    tracker.onTrackChanged(track7Status, 120000);
    assert.equal(tracker.active, true);
    assert.equal(tracker.albumKey, initialAlbumKey);
    assert.equal(tracker.seenStoryTopics.length, 1);

    tracker.applyPlaylistQueue(playlist, track7Status);
    assert.equal(tracker.active, true);
    assert.equal(tracker.albumTrackNumber, 7);
    assert.equal(tracker.albumTotalTracks, 16);
    assert.equal(tracker.lastPlaylistCheck.outcome, 'confirmed_tier_a_playlist');
  }

  // 2. Multi-artist soundtrack (Pulp Fiction): Tracklist shows all 4 tracks via albumid+service,
  //    but AlbumSessionTracker does NOT falsely enter single-artist Album Session mode.
  const soundtrackPlaylist = {
    songs: [
      { id: 0, service: 'Qobuz', albumid: 'Qobuz:999', title: 'Misirlou', artist: 'Dick Dale', album: 'Pulp Fiction', totlen: 135 },
      { id: 1, service: 'Qobuz', albumid: 'Qobuz:999', title: 'Jungle Boogie', artist: 'Kool & the Gang', album: 'Pulp Fiction', totlen: 185 },
      { id: 2, service: 'Qobuz', albumid: 'Qobuz:999', title: 'Girl, You\'ll Be a Woman Soon', artist: 'Urge Overkill', album: 'Pulp Fiction', totlen: 190 },
      { id: 3, service: 'Qobuz', albumid: 'Qobuz:999', title: 'Son of a Preacher Man', artist: 'Dusty Springfield', album: 'Pulp Fiction', totlen: 145 }
    ]
  };
  const soundtrackT1 = {
    title: 'Misirlou',
    artist: 'Dick Dale',
    album: 'Pulp Fiction',
    totlen: 135,
    song: 0,
    service: 'Qobuz',
    canMovePlayback: true
  };
  const stRun = extractPlaylistAlbumRun(soundtrackPlaylist, soundtrackT1);
  assert.ok(stRun);
  assert.equal(stRun.songs.length, 4);
  const stTracklist = buildTracklistViewData({ status: soundtrackT1, playlistQueue: soundtrackPlaylist });
  assert.ok(stTracklist);
  assert.equal(stTracklist.totalTracks, 4);

  const stTracker = new AlbumSessionTracker();
  stTracker.onTrackChanged(soundtrackT1, 1000);
  stTracker.applyPlaylistQueue(soundtrackPlaylist, soundtrackT1);
  assert.equal(stTracker.active, false);
  assert.equal(stTracker.lastPlaylistCheck.outcome, 'tier_a_rejected_short_or_mixed_run');
  const firstTrackKey = stTracker.albumKey;
  stTracker.onTrackChanged({
    title: 'Jungle Boogie',
    artist: 'Kool & the Gang',
    album: 'Pulp Fiction',
    totlen: 185,
    song: 1,
    service: 'Qobuz'
  }, 60000);
  assert.equal(stTracker.active, false);
  assert.notEqual(stTracker.albumKey, firstTrackKey);

  // 3. Negative guards: generic album title with different/sentinel albumid or mismatched service must NOT merge
  const sameGenericTitleDiffAlbumId = {
    songs: [
      { id: 0, service: 'Qobuz', albumid: 'Qobuz:111', title: 'Dawn', artist: 'Artist One', album: 'Home', totlen: 200 },
      { id: 1, service: 'Qobuz', albumid: 'Qobuz:222', title: 'Dusk', artist: 'Artist Two', album: 'Home', totlen: 210 }
    ]
  };
  assert.equal(extractPlaylistAlbumRun(sameGenericTitleDiffAlbumId, {
    title: 'Dawn', artist: 'Artist One', album: 'Home', song: 0, service: 'Qobuz'
  }), null);

  const sentinelZeroAlbumId = {
    songs: [
      { id: 0, service: 'LocalMusic', albumid: '0', title: 'Dawn', artist: 'Artist One', album: 'Home', totlen: 200 },
      { id: 1, service: 'LocalMusic', albumid: '0', title: 'Dusk', artist: 'Artist Two', album: 'Home', totlen: 210 }
    ]
  };
  assert.equal(extractPlaylistAlbumRun(sentinelZeroAlbumId, {
    title: 'Dawn', artist: 'Artist One', album: 'Home', song: 0, service: 'LocalMusic'
  }), null);

  const mismatchedServiceAlbumId = {
    songs: [
      { id: 0, service: 'Qobuz', albumid: '12345', title: 'Dawn', artist: 'Artist One', album: 'Home', totlen: 200 },
      { id: 1, service: 'Tidal', albumid: '12345', title: 'Dusk', artist: 'Artist Two', album: 'Home', totlen: 210 }
    ]
  };
  assert.equal(extractPlaylistAlbumRun(mismatchedServiceAlbumId, {
    title: 'Dawn', artist: 'Artist One', album: 'Home', song: 0, service: 'Qobuz'
  }), null);

  // 4. Negative guard: stale local queue during TIDAL Connect + Various Artists / Greatest Hits exclusions
  const tidalStatus = {
    title: 'Panopticom',
    artist: 'Peter Gabriel',
    album: 'i/o',
    song: 0,
    service: 'TIDAL connect'
  };
  assert.equal(extractPlaylistAlbumRun(soundtrackPlaylist, tidalStatus), null);

  const compilationQueue = {
    songs: [
      { id: 0, service: 'Qobuz', albumid: 'Qobuz:777', title: 'Track 1', artist: 'Artist A', album: 'Greatest Hits', totlen: 200 },
      { id: 1, service: 'Qobuz', albumid: 'Qobuz:777', title: 'Track 2', artist: 'Artist A', album: 'Greatest Hits', totlen: 210 }
    ]
  };
  assert.equal(extractPlaylistAlbumRun(compilationQueue, {
    title: 'Track 1', artist: 'Artist A', album: 'Greatest Hits', song: 0, service: 'Qobuz'
  }), null);

  const vaQueue = {
    songs: [
      { id: 0, service: 'Qobuz', albumid: 'Qobuz:778', title: 'Track 1', artist: 'Various Artists', album: 'Now 99', totlen: 200 },
      { id: 1, service: 'Qobuz', albumid: 'Qobuz:778', title: 'Track 2', artist: 'Various Artists', album: 'Now 99', totlen: 210 }
    ]
  };
  assert.equal(extractPlaylistAlbumRun(vaQueue, {
    title: 'Track 1', artist: 'Various Artists', album: 'Now 99', song: 0, service: 'Qobuz'
  }), null);
});

test('Gemini model tiering: routes structured tasks (album summary, crossovers, LB-backed related, unstructured credits) to flash-lite while keeping stories and LB-empty related on gemini-helium with thinkingLevel LOW', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: {
      geminiApiKey: 'test-key-tier',
      geminiModel: 'gemini-helium',
      listenbrainzToken: '',
      theAudioDbApiKey: '',
      enableRelatedBlurbs: true
    }
  }, storage);

  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const geminiCalls = [];
  let lbReturnsData = true;

  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/Echoes_LP')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Echoes LP',
            type: 'standard',
            extract: 'Echoes LP is a 2020 studio album by The Echo Band recorded in London.'
          })
        };
      }
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/The_Echo_Band')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'The Echo Band',
            type: 'standard',
            extract: 'The Echo Band is a British indie rock band formed in 2015.'
          })
        };
      }
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/Jane_Producer')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Jane Producer',
            type: 'standard',
            extract: 'Jane Producer is a British record producer known for albums by Blur and Pulp.'
          })
        };
      }
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('action=query') && u.includes('rvprop=content')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: {
              pages: {
                101: {
                  pageid: 101,
                  title: 'Echoes LP',
                  revisions: [{
                    slots: {
                      main: {
                        '*': 'Echoes LP is a studio album by The Echo Band. Jane Producer produced and mixed the track in London.'
                      }
                    }
                  }]
                }
              }
            }
          })
        };
      }
      if (u.includes('musicbrainz.org/ws/2/artist')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            artists: [{ id: '11111111-1111-4111-8111-111111111111', name: 'The Echo Band', score: 100 }]
          })
        };
      }
      if (u.includes('labs.api.listenbrainz.org/acr-lookup/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify(lbReturnsData ? [{ recording_mbid: 'rec-echo', artist_mbids: ['11111111-1111-4111-8111-111111111111'] }] : [])
        };
      }
      if (u.includes('labs.api.listenbrainz.org/similar-artists')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify(lbReturnsData ? [{ name: 'Blur', artist_mbid: 'art-blur', score: 900 }] : [])
        };
      }
      if (u.includes('labs.api.listenbrainz.org/similar-recordings')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify(lbReturnsData ? [{ recording_mbid: 'rec-parklife', recording_name: 'Parklife', artist_credit_name: 'Blur', release_name: 'Parklife' }] : [])
        };
      }
      if (u.includes('labs.api.listenbrainz.org/mlhd-similar-recordings')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify([])
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const m = u.match(/models\/([^:]+):generateContent/);
        const modelName = m ? decodeURIComponent(m[1]) : '';
        const bodyObj = init && init.body ? JSON.parse(init.body) : {};
        const prompt = bodyObj.contents[0].parts[0].text;
        geminiCalls.push({
          model: modelName,
          thinkingConfig: bodyObj.generationConfig && bodyObj.generationConfig.thinkingConfig,
          prompt
        });
        let text = '[]';
        if (prompt.includes('Summarize the album')) {
          text = 'Echoes LP is a 2020 studio album by The Echo Band recorded in London.';
        } else if (prompt.includes('For each collaborator below')) {
          text = JSON.stringify([{
            name: 'Jane Producer',
            summary: 'Also: Blur, Pulp',
            whisperText: 'Jane Producer (Producer) has also produced acclaimed records for Blur and Pulp.'
          }]);
        } else if (prompt.includes('Extract ONLY explicitly stated music credits')) {
          text = JSON.stringify({
            songwriting: [],
            performers: [],
            production: [{ name: 'Jane Producer', roles: ['Producer'] }],
            other: []
          });
        } else if (prompt.includes('knowledgeable music curator')) {
          text = JSON.stringify({
            artists: [{ name: 'Blur', reason: 'Shares British indie rock roots.' }],
            tracks: [{ title: 'Parklife', artist: 'Blur', reason: 'Upbeat Britpop companion.' }]
          });
        } else if (prompt.includes('liner-notes editor')) {
          text = JSON.stringify([{
            title: 'London sessions',
            category: 'Studio Craft',
            body: 'The Echo Band recorded Echoes LP in London with producer Jane Producer.',
            scope: 'track',
            confidence: 'high',
            sourceHint: 'Wikipedia'
          }]);
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text }] } }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const track = { title: 'Morning Signal', artist: 'The Echo Band', album: 'Echoes LP' };

  await engine.fetchAlbumDeepDive(track);
  assert.equal(geminiCalls.at(-1).model, 'gemini-3.5-flash-lite');

  await engine.fetchCollaboratorCrossovers(track, {
    credits: { production: [{ name: 'Jane Producer', roles: ['Producer'] }] }
  });
  assert.equal(geminiCalls.at(-1).model, 'gemini-3.5-flash-lite');

  await engine.fetchCredits(track);
  assert.equal(geminiCalls.at(-1).model, 'gemini-3.5-flash-lite');

  await engine.fetchRelatedMusic(track);
  assert.equal(geminiCalls.at(-1).model, 'gemini-3.5-flash-lite');

  await engine.fetchAnecdotes(track);
  assert.equal(geminiCalls.at(-1).model, 'gemini-helium');

  lbReturnsData = false;
  await engine.fetchRelatedMusic({ title: 'Obscure Track', artist: 'The Echo Band', album: 'Echoes LP' });
  assert.equal(geminiCalls.at(-1).model, 'gemini-helium');

  assert.ok(geminiCalls.length >= 6);
  assert.ok(geminiCalls.every((c) => c.thinkingConfig && c.thinkingConfig.thinkingLevel === 'LOW'));
});

test('Gemini cache TTL degradation: uses 7d TTL when rich tasks fall back to flash-lite, reserving full TTL for gemini-helium and gemini-3.8-flash', async () => {
  const { resolveRichGeminiCacheTtlDays } = require('../js/metadata-utils.js');

  // 1. Direct helper checks
  assert.equal(resolveRichGeminiCacheTtlDays('gemini-helium', 90), 90);
  assert.equal(resolveRichGeminiCacheTtlDays('gemini-3.8-flash', 90), 90);
  assert.equal(resolveRichGeminiCacheTtlDays('gemini-3.5-flash-lite', 90), 7);
  assert.equal(resolveRichGeminiCacheTtlDays('gemini-3.1-flash-lite', 90), 7);
  assert.equal(resolveRichGeminiCacheTtlDays('gemini-3.5-flash-lite', 30), 7);
  assert.equal(resolveRichGeminiCacheTtlDays('gemini-3.5-flash-lite', 3), 3);

  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: {
      geminiApiKey: 'test-key-ttl',
      geminiModel: 'gemini-helium',
      listenbrainzToken: '',
      theAudioDbApiKey: '',
      enableRelatedBlurbs: true
    },
    cache: { standardTtlDays: 30, unsyncedLyricsTtlDays: 7, anecdotesTtlDays: 90 }
  }, storage);

  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const recordedWrites = [];
  const origSet = cache.set.bind(cache);
  cache.set = (key, value, ttlDays) => {
    recordedWrites.push({ key, value, ttlDays });
    return origSet(key, value, ttlDays);
  };

  let richModelsRateLimited = false;
  let lbHasData = false;

  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = String(url);
      if (u.includes('en.wikipedia.org/api/rest_v1/page/summary/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'Harbor Nights',
            type: 'standard',
            extract: 'Harbor Nights is a studio album recorded by The Harbor Quartet in Bristol.'
          })
        };
      }
      if (u.includes('labs.api.listenbrainz.org/acr-lookup/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify(lbHasData ? [{ recording_mbid: 'rec-hq', artist_mbids: ['art-hq'] }] : [])
        };
      }
      if (u.includes('labs.api.listenbrainz.org/similar-artists/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify(lbHasData ? [{ name: 'Portishead', artist_mbid: 'art-p', score: 900 }] : [])
        };
      }
      if (u.includes('labs.api.listenbrainz.org/similar-recordings/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify(lbHasData ? [{ recording_mbid: 'rec-p', recording_name: 'Roads', artist_credit_name: 'Portishead', release_name: 'Dummy' }] : [])
        };
      }
      if (u.includes('labs.api.listenbrainz.org/mlhd-similar-recordings/')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '[]' };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const m = u.match(/models\/([^:]+):generateContent/);
        const modelName = m ? decodeURIComponent(m[1]) : '';
        if (richModelsRateLimited && (modelName === 'gemini-helium' || modelName === 'gemini-3.8-flash')) {
          return {
            ok: false,
            status: 429,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } })
          };
        }
        const bodyObj = init && init.body ? JSON.parse(init.body) : {};
        const prompt = bodyObj.contents[0].parts[0].text;
        let text = '[]';
        if (prompt.includes('ambient screen whispers')) {
          text = JSON.stringify([
            {
              text: 'The Harbor Quartet tracked Harbor Nights live to two-inch tape in a converted Bristol warehouse.',
              scope: prompt.includes('specifically about the song') ? 'track' : 'album',
              confidence: 'high',
              sourceHint: 'Wikipedia'
            }
          ]);
        } else if (prompt.includes('liner-notes editor')) {
          text = JSON.stringify([
            {
              title: 'Bristol warehouse acoustics',
              category: 'Studio Craft',
              body: 'The Harbor Quartet captured the room resonance on Harbor Nights using vintage ribbon microphones.',
              scope: prompt.includes('Parent Album') || prompt.includes('about the album') ? 'album' : 'track',
              confidence: 'high',
              sourceHint: 'Wikipedia'
            }
          ]);
        } else if (prompt.includes('knowledgeable music curator')) {
          text = JSON.stringify({
            artists: [{ name: 'Portishead', reason: 'Shares moody Bristol trip-hop textures.' }],
            tracks: [{ title: 'Roads', artist: 'Portishead', reason: 'Atmospheric slow-burn arrangement.' }]
          });
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  // 2. Full TTL (90d stories/whispers, 30d LB-empty related) when served by gemini-helium
  const trackRich = { title: 'Foghorn', artist: 'The Harbor Quartet', album: 'Harbor Nights' };
  await engine.fetchAnecdotes(trackRich);
  await engine.fetchShowcaseWhispers(trackRich, {});
  await engine.fetchRelatedMusic(trackRich);

  const richWrites = recordedWrites.splice(0, recordedWrites.length);
  assert.equal(richWrites.find((w) => w.key.startsWith('anecdotes:album:')).ttlDays, 90);
  assert.equal(richWrites.find((w) => w.key.startsWith('anecdotes:ai:')).ttlDays, 90);
  assert.equal(richWrites.find((w) => w.key.startsWith('whispers:album:')).ttlDays, 90);
  assert.equal(richWrites.find((w) => w.key.startsWith('whispers:track:')).ttlDays, 90);
  assert.equal(richWrites.find((w) => w.key.startsWith('related:v')).ttlDays, 30);

  // 3. Degraded 7d TTL when rich models hit 429 and fall back to gemini-3.5-flash-lite
  richModelsRateLimited = true;
  const trackFallback = { title: 'Breakwater', artist: 'The Harbor Quartet', album: 'Harbor Nights Two' };
  await engine.fetchAnecdotes(trackFallback);
  await engine.fetchShowcaseWhispers(trackFallback, {});
  await engine.fetchRelatedMusic(trackFallback);

  const fallbackWrites = recordedWrites.splice(0, recordedWrites.length);
  assert.equal(fallbackWrites.find((w) => w.key.startsWith('anecdotes:album:')).ttlDays, 7);
  assert.equal(fallbackWrites.find((w) => w.key.startsWith('anecdotes:ai:')).ttlDays, 7);
  assert.equal(fallbackWrites.find((w) => w.key.startsWith('whispers:album:')).ttlDays, 7);
  assert.equal(fallbackWrites.find((w) => w.key.startsWith('whispers:track:')).ttlDays, 7);
  assert.equal(fallbackWrites.find((w) => w.key.startsWith('related:v')).ttlDays, 7);

  // 4. Structured-tier ListenBrainz-backed Related Music keeps full 30d TTL on flash-lite
  lbHasData = true;
  await engine.fetchRelatedMusic({ title: 'Tidepool', artist: 'The Harbor Quartet', album: 'Harbor Nights Two' });
  const lbStructuredWrites = recordedWrites.splice(0, recordedWrites.length);
  assert.equal(lbStructuredWrites.find((w) => w.key.startsWith('related:v')).ttlDays, 30);
});

function createPinnedViewHarness() {
  const { AppController } = require('../js/app.js');
  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;
  const prevConfig = globalThis.BluOSTV && globalThis.BluOSTV.Config;
  const prevMeta = globalThis.BluOSTV && globalThis.BluOSTV.Metadata;

  const events = {
    switchTo: [],
    navRenders: [],
    loadingStates: [],
    cyclePausedCalls: []
  };

  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.Config = Object.assign({}, Config, {
    saveSettings: (patch) => Config.saveSettings(patch, createMemoryStorage())
  });
  globalThis.BluOSTV.Metadata = { buildAvailableViews };
  globalThis.BluOSTV.UI = {
    clearStageViews: () => { events.loadingStates.push({ loading: false, label: '', via: 'clear' }); },
    clearShowcaseWings: () => {},
    hideShowcaseWingWhisper: () => {},
    renderNowPlaying: () => {},
    renderAllViews: () => {},
    renderStageNavigation: (views, activeId) => {
      events.navRenders.push({
        viewIds: Array.isArray(views) ? views.map((v) => v.id) : [],
        activeId
      });
    },
    switchStageView: (id, opts) => {
      events.switchTo.push(id);
      events.loadingStates.push({ loading: false, label: '', via: 'switch' });
      if (opts && typeof opts.onAfterDomUpdate === 'function') {
        opts.onAfterDomUpdate();
      }
    },
    setStageLoadingState: (loading, label) => {
      events.loadingStates.push({ loading: Boolean(loading), label: label || '', via: 'direct' });
    },
    setCyclePausedState: (paused) => {
      events.cyclePausedCalls.push(Boolean(paused));
    },
    setShowcaseMode: () => {},
    syncNowPlayingLayout: () => {},
    setProgressPlayheadDot: () => {},
    setAdaptiveAccentPalette: () => {},
    updateProgress: () => {},
    recenterActiveLyric: () => {},
    updateActiveLyric: () => {},
    renderAlbumSessionBadge: () => {}
  };

  const ctrl = new AppController();
  ctrl.state.settings = Config.loadSettings(createMemoryStorage());

  const restore = () => {
    ctrl._clearPinnedHoldTimer();
    globalThis.BluOSTV.UI = prevUI;
    globalThis.BluOSTV.Config = prevConfig;
    globalThis.BluOSTV.Metadata = prevMeta;
  };

  return { ctrl, events, restore };
}

test('AppController pinned view: pause captures view, manual switch updates pin, unpause clears pin, and pause label stays boolean', () => {
  const { ctrl, events, restore } = createPinnedViewHarness();
  try {
    ctrl.state.availableViews = [
      { id: 'lyrics', title: 'Lyrics', tabLabel: 'Lyrics', type: 'lyrics', data: {} },
      { id: 'credits', title: 'Credits', tabLabel: 'Credits', type: 'credits', data: {} },
      { id: 'artist', title: 'Artist', tabLabel: 'Artist', type: 'artist', data: {} }
    ];
    ctrl.state.currentViewId = 'lyrics';

    // Pause captures currentViewId as pinnedViewId and keeps boolean pause indicator
    ctrl.toggleUserCyclePause();
    assert.equal(ctrl.state.cycleUserPaused, true);
    assert.equal(ctrl.state.pinnedViewId, 'lyrics');
    assert.deepEqual(events.cyclePausedCalls, [true]);

    // Manual tab click while paused updates pinnedViewId
    ctrl.selectViewById('credits', { manual: true });
    assert.equal(ctrl.state.currentViewId, 'credits');
    assert.equal(ctrl.state.pinnedViewId, 'credits');

    // Manual remote stepView while paused also updates pinnedViewId
    ctrl.stepView(1, { manual: true });
    assert.equal(ctrl.state.currentViewId, 'artist');
    assert.equal(ctrl.state.pinnedViewId, 'artist');

    // Unpause clears pinnedViewId
    ctrl.toggleUserCyclePause();
    assert.equal(ctrl.state.cycleUserPaused, false);
    assert.equal(ctrl.state.pinnedViewId, '');
    assert.deepEqual(events.cyclePausedCalls.slice(-1), [false]);
  } finally {
    restore();
  }
});

test('AppController pinned view: brief loading hold prevents flashing faster views when lyrics or credits load later', async () => {
  const { ctrl, events, restore } = createPinnedViewHarness();
  try {
    const artistData = { name: 'The Harbor Quartet', bio: 'A detailed biography exceeding four hundred characters. '.repeat(12) };
    const lyricsData = { synced: false, plainLyrics: 'Line one\nLine two', source: 'lrclib' };
    const creditsData = { songwriting: [{ name: 'Alice', roles: ['Writer'] }], performers: [], production: [], other: [] };

    // Track 1: paused on lyrics
    ctrl.state.availableViews = [
      { id: 'lyrics', title: 'Lyrics', tabLabel: 'Lyrics', type: 'lyrics', data: lyricsData },
      { id: 'artist', title: 'Artist', tabLabel: 'Artist', type: 'artist', data: artistData }
    ];
    ctrl.state.currentViewId = 'lyrics';
    ctrl.toggleUserCyclePause();
    assert.equal(ctrl.state.pinnedViewId, 'lyrics');

    let finishTrack2 = null;
    let emitTrack2Section = null;
    ctrl.metadataEngine = {
      fetchAll: (_st, opts) => new Promise((resolve) => {
        emitTrack2Section = opts.onSection;
        finishTrack2 = resolve;
      })
    };

    events.switchTo.length = 0;
    events.loadingStates.length = 0;
    events.navRenders.length = 0;

    ctrl._onTrackChanged('track two::the harbor quartet::harbor nights', {
      title: 'Track Two',
      artist: 'The Harbor Quartet',
      album: 'Harbor Nights'
    });

    assert.equal(ctrl.state.pinnedHoldActive, true);
    assert.ok(events.loadingStates.some((s) => s.loading === true && s.label === 'Lyrics'));

    // Faster artist section arrives first -> stage must stay in loading hold (no switch to artist)
    emitTrack2Section('artist', artistData);
    assert.equal(ctrl.state.currentViewId, '');
    assert.deepEqual(events.switchTo, []);
    assert.deepEqual(events.navRenders.slice(-1)[0], { viewIds: ['artist'], activeId: '' });

    // Lyrics arrives -> hold ends and stage switches directly to lyrics
    emitTrack2Section('lyrics', lyricsData);
    assert.equal(ctrl.state.pinnedHoldActive, false);
    assert.equal(ctrl.state.currentViewId, 'lyrics');
    assert.deepEqual(events.switchTo, ['lyrics']);

    finishTrack2({
      track: { title: 'Track Two', artist: 'The Harbor Quartet', album: 'Harbor Nights' },
      coverArt: { url: '', source: 'none' },
      artist: artistData,
      lyrics: lyricsData,
      views: [
        { id: 'lyrics', title: 'Lyrics', tabLabel: 'Lyrics', type: 'lyrics', data: lyricsData },
        { id: 'artist', title: 'Artist', tabLabel: 'Artist', type: 'artist', data: artistData }
      ],
      shouldFallbackToShowcase: false
    });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(events.switchTo, ['lyrics']);

    // Now test pinning a non-lyrics view (credits) across Track 3
    emitTrack2Section('credits', creditsData);
    ctrl.selectViewById('credits', { manual: true });
    assert.equal(ctrl.state.pinnedViewId, 'credits');
    events.switchTo.length = 0;
    events.loadingStates.length = 0;

    let finishTrack3 = null;
    let emitTrack3Section = null;
    ctrl.metadataEngine = {
      fetchAll: (_st, opts) => new Promise((resolve) => {
        emitTrack3Section = opts.onSection;
        finishTrack3 = resolve;
      })
    };

    ctrl._onTrackChanged('track three::the harbor quartet::harbor nights', {
      title: 'Track Three',
      artist: 'The Harbor Quartet',
      album: 'Harbor Nights'
    });
    assert.ok(events.loadingStates.some((s) => s.loading === true && s.label === 'Credits'));

    emitTrack3Section('artist', artistData);
    assert.deepEqual(events.switchTo, [], 'must not flash artist while waiting for pinned credits');

    emitTrack3Section('credits', creditsData);
    assert.equal(ctrl.state.currentViewId, 'credits');
    assert.deepEqual(events.switchTo, ['credits']);

    finishTrack3({
      track: { title: 'Track Three', artist: 'The Harbor Quartet', album: 'Harbor Nights' },
      coverArt: { url: '', source: 'none' },
      artist: artistData,
      credits: creditsData,
      views: [
        { id: 'credits', title: 'Credits', tabLabel: 'Credits', type: 'credits', data: creditsData },
        { id: 'artist', title: 'Artist', tabLabel: 'Artist', type: 'artist', data: artistData }
      ],
      shouldFallbackToShowcase: false
    });
    await new Promise((r) => setTimeout(r, 5));
  } finally {
    restore();
  }
});

test('AppController pinned view: empty settlement falls back cleanly without losing pin and recovers on next track', async () => {
  const { ctrl, events, restore } = createPinnedViewHarness();
  try {
    const artistData = { name: 'The Harbor Quartet', bio: 'A detailed biography exceeding four hundred characters. '.repeat(12) };
    const lyricsData = { synced: false, plainLyrics: 'Verse one', source: 'lrclib' };

    ctrl.state.availableViews = [
      { id: 'lyrics', title: 'Lyrics', tabLabel: 'Lyrics', type: 'lyrics', data: lyricsData }
    ];
    ctrl.state.currentViewId = 'lyrics';
    ctrl.toggleUserCyclePause();

    let emitInstrumental = null;
    let finishInstrumental = null;
    ctrl.metadataEngine = {
      fetchAll: (_st, opts) => new Promise((resolve) => {
        emitInstrumental = opts.onSection;
        finishInstrumental = resolve;
      })
    };

    events.switchTo.length = 0;
    ctrl._onTrackChanged('instrumental::the harbor quartet::harbor nights', {
      title: 'Instrumental',
      artist: 'The Harbor Quartet',
      album: 'Harbor Nights'
    });

    // Artist arrives first -> still holding
    emitInstrumental('artist', artistData);
    assert.equal(ctrl.state.pinnedHoldActive, true);
    assert.deepEqual(events.switchTo, []);

    // Lyrics settles empty -> hold releases immediately and falls back to artist, keeping pinnedViewId === 'lyrics'
    emitInstrumental('lyrics', { synced: false, lines: [], plainLyrics: '', source: 'none' });
    assert.equal(ctrl.state.pinnedHoldActive, false);
    assert.equal(ctrl.state.currentViewId, 'artist');
    assert.equal(ctrl.state.pinnedViewId, 'lyrics', 'automatic fallback must preserve pinnedViewId');
    assert.deepEqual(events.switchTo, ['artist']);

    finishInstrumental({
      track: { title: 'Instrumental', artist: 'The Harbor Quartet', album: 'Harbor Nights' },
      coverArt: { url: '', source: 'none' },
      artist: artistData,
      lyrics: { synced: false, lines: [], plainLyrics: '', source: 'none' },
      views: [{ id: 'artist', title: 'Artist', tabLabel: 'Artist', type: 'artist', data: artistData }],
      shouldFallbackToShowcase: false
    });
    await new Promise((r) => setTimeout(r, 5));

    // Track 3 has lyrics -> automatically recovers to lyrics
    let emitTrack3 = null;
    let finishTrack3 = null;
    ctrl.metadataEngine = {
      fetchAll: (_st, opts) => new Promise((resolve) => {
        emitTrack3 = opts.onSection;
        finishTrack3 = resolve;
      })
    };

    events.switchTo.length = 0;
    ctrl._onTrackChanged('vocal return::the harbor quartet::harbor nights', {
      title: 'Vocal Return',
      artist: 'The Harbor Quartet',
      album: 'Harbor Nights'
    });
    emitTrack3('artist', artistData);
    assert.deepEqual(events.switchTo, []);
    emitTrack3('lyrics', lyricsData);
    assert.equal(ctrl.state.currentViewId, 'lyrics');
    assert.deepEqual(events.switchTo, ['lyrics']);

    finishTrack3({
      track: { title: 'Vocal Return', artist: 'The Harbor Quartet', album: 'Harbor Nights' },
      coverArt: { url: '', source: 'none' },
      artist: artistData,
      lyrics: lyricsData,
      views: [
        { id: 'lyrics', title: 'Lyrics', tabLabel: 'Lyrics', type: 'lyrics', data: lyricsData },
        { id: 'artist', title: 'Artist', tabLabel: 'Artist', type: 'artist', data: artistData }
      ],
      shouldFallbackToShowcase: false
    });
    await new Promise((r) => setTimeout(r, 5));
  } finally {
    restore();
  }
});

test('AppController pinned view: grace timeout falls back, late arrival snaps back unless user manually overrode', async () => {
  const { ctrl, events, restore } = createPinnedViewHarness();
  try {
    ctrl._pinnedHoldTimeoutMs = 25;
    const artistData = { name: 'The Harbor Quartet', bio: 'A detailed biography exceeding four hundred characters. '.repeat(12) };
    const lyricsData = { synced: false, plainLyrics: 'Late lyrics line', source: 'lrclib' };

    ctrl.state.availableViews = [
      { id: 'lyrics', title: 'Lyrics', tabLabel: 'Lyrics', type: 'lyrics', data: lyricsData }
    ];
    ctrl.state.currentViewId = 'lyrics';
    ctrl.toggleUserCyclePause();

    let emitTrackA = null;
    let finishTrackA = null;
    ctrl.metadataEngine = {
      fetchAll: (_st, opts) => new Promise((resolve) => {
        emitTrackA = opts.onSection;
        finishTrackA = resolve;
      })
    };

    events.switchTo.length = 0;
    ctrl._onTrackChanged('slow lyrics::the harbor quartet::harbor nights', {
      title: 'Slow Lyrics',
      artist: 'The Harbor Quartet',
      album: 'Harbor Nights'
    });
    emitTrackA('artist', artistData);
    assert.equal(ctrl.state.pinnedHoldActive, true);
    assert.deepEqual(events.switchTo, []);

    // Wait for 25ms grace timeout to expire -> falls back to artist
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(ctrl.state.pinnedHoldActive, false);
    assert.equal(ctrl.state.pinnedHoldExpired, true);
    assert.equal(ctrl.state.currentViewId, 'artist');
    assert.equal(ctrl.state.pinnedViewId, 'lyrics');
    assert.deepEqual(events.switchTo, ['artist']);

    // Late lyrics arrives -> snaps back to lyrics automatically
    emitTrackA('lyrics', lyricsData);
    assert.equal(ctrl.state.currentViewId, 'lyrics');
    assert.deepEqual(events.switchTo, ['artist', 'lyrics']);
    finishTrackA({
      track: { title: 'Slow Lyrics', artist: 'The Harbor Quartet', album: 'Harbor Nights' },
      coverArt: { url: '', source: 'none' },
      artist: artistData,
      lyrics: lyricsData,
      views: [
        { id: 'lyrics', title: 'Lyrics', tabLabel: 'Lyrics', type: 'lyrics', data: lyricsData },
        { id: 'artist', title: 'Artist', tabLabel: 'Artist', type: 'artist', data: artistData }
      ],
      shouldFallbackToShowcase: false
    });
    await new Promise((r) => setTimeout(r, 5));

    // Now verify manual override during hold updates pin and prevents late arrival from yanking user away
    let emitTrackB = null;
    let finishTrackB = null;
    ctrl.metadataEngine = {
      fetchAll: (_st, opts) => new Promise((resolve) => {
        emitTrackB = opts.onSection;
        finishTrackB = resolve;
      })
    };
    events.switchTo.length = 0;
    ctrl._onTrackChanged('manual override::the harbor quartet::harbor nights', {
      title: 'Manual Override',
      artist: 'The Harbor Quartet',
      album: 'Harbor Nights'
    });
    emitTrackB('artist', artistData);
    assert.equal(ctrl.state.pinnedHoldActive, true);

    // User clicks artist tab while holding
    ctrl.selectViewById('artist', { manual: true });
    assert.equal(ctrl.state.pinnedHoldActive, false);
    assert.equal(ctrl.state.currentViewId, 'artist');
    assert.equal(ctrl.state.pinnedViewId, 'artist');

    // Late lyrics arrives -> must NOT yank away from artist
    emitTrackB('lyrics', lyricsData);
    assert.equal(ctrl.state.currentViewId, 'artist');
    assert.deepEqual(events.switchTo, ['artist']);
    finishTrackB({
      track: { title: 'Manual Override', artist: 'The Harbor Quartet', album: 'Harbor Nights' },
      coverArt: { url: '', source: 'none' },
      artist: artistData,
      lyrics: lyricsData,
      views: [
        { id: 'lyrics', title: 'Lyrics', tabLabel: 'Lyrics', type: 'lyrics', data: lyricsData },
        { id: 'artist', title: 'Artist', tabLabel: 'Artist', type: 'artist', data: artistData }
      ],
      shouldFallbackToShowcase: false
    });
    await new Promise((r) => setTimeout(r, 5));
  } finally {
    restore();
  }
});

test('AppController pinned view: handles artist-album consolidation and Album Mode track 2+ static pin', async () => {
  const { ctrl, events, restore } = createPinnedViewHarness();
  try {
    const shortArtist = { name: 'Short Artist', bio: 'Brief bio.' };
    const shortAlbum = { title: 'Short LP', description: 'Brief review.' };
    const longArtist = { name: 'Long Artist', bio: 'Extended biography text. '.repeat(25) };
    const lyricsData = { synced: false, plainLyrics: 'Some lyrics', source: 'lrclib' };

    // Simulate active Album Mode on track 2+ where albumLandedOnTrackUnique normally promotes lyrics
    ctrl.albumSessionTracker = {
      active: true,
      albumKey: 'short artist::short lp',
      trackIndexInSession: 2,
      onTrackChanged: () => {},
      getSnapshot: () => ({ active: true, trackIndexInSession: 2 }),
      getPromptContext: () => ({ active: true, trackIndexInSession: 2 }),
      applyPlaylistQueue: () => {},
      applyReleaseMetadata: () => {}
    };

    ctrl.state.availableViews = [
      { id: 'lyrics', title: 'Lyrics', tabLabel: 'Lyrics', type: 'lyrics', data: lyricsData },
      { id: 'artist', title: 'Artist', tabLabel: 'Artist', type: 'artist', data: longArtist }
    ];
    ctrl.state.currentViewId = 'artist';
    ctrl.toggleUserCyclePause();
    assert.equal(ctrl.state.pinnedViewId, 'artist');

    let emitTrack2 = null;
    let finishTrack2 = null;
    ctrl.metadataEngine = {
      fetchAll: (_st, opts) => new Promise((resolve) => {
        emitTrack2 = opts.onSection;
        finishTrack2 = resolve;
      })
    };

    events.switchTo.length = 0;
    ctrl._onTrackChanged('track 2::short artist::short lp', {
      title: 'Track 2',
      artist: 'Short Artist',
      album: 'Short LP'
    });

    // Lyrics arrives first -> must hold for pinned artist, NOT promote lyrics via albumLandedOnTrackUnique
    emitTrack2('lyrics', lyricsData);
    assert.equal(ctrl.state.pinnedHoldActive, true);
    assert.deepEqual(events.switchTo, []);

    // Short album arrives first -> still holds for pinned 'artist'; then artist arrives -> consolidates into artist-album
    emitTrack2('album', shortAlbum);
    assert.equal(ctrl.state.pinnedHoldActive, true);
    assert.deepEqual(events.switchTo, []);
    emitTrack2('artist', shortArtist);
    assert.equal(ctrl.state.pinnedHoldActive, false);
    assert.equal(ctrl.state.currentViewId, 'artist-album');
    assert.deepEqual(events.switchTo, ['artist-album']);

    finishTrack2({
      track: { title: 'Track 2', artist: 'Short Artist', album: 'Short LP' },
      coverArt: { url: '', source: 'none' },
      artist: shortArtist,
      album: shortAlbum,
      lyrics: lyricsData,
      views: [
        { id: 'lyrics', title: 'Lyrics', tabLabel: 'Lyrics', type: 'lyrics', data: lyricsData },
        { id: 'artist-album', title: 'Overview', tabLabel: 'Artist & Album', type: 'consolidated', data: { artist: shortArtist, album: shortAlbum } }
      ],
      shouldFallbackToShowcase: false
    });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(ctrl.state.currentViewId, 'artist-album');
  } finally {
    restore();
  }
});

test('Credits Delta Option 1 & Hybrid Filtering: filters business/marketing/distribution, keeps artwork calm, parses Hebrew tracklists/roles, and enforces structural baseline guards', () => {
  const Metadata = require('../js/metadata.js');
  const AlbumSession = require('../js/album-session.js');
  const { CACHE_VERSIONS, isObsoleteCacheKey } = require('../js/metadata-utils.js');

  // 1. Cache versions bumped so stale credits and v1 baselines are pruned
  assert.ok(CACHE_VERSIONS.credits >= 9);
  assert.ok(CACHE_VERSIONS.albumCreditsBaseline >= 2);
  assert.equal(isObsoleteCacheKey('credits:v7:ai:gemini-3.5-flash-lite::a::b::c'), true);
  assert.equal(isObsoleteCacheKey('credits:v8:ai:gemini-3.5-flash-lite::a::b::c'), true);
  assert.equal(isObsoleteCacheKey('album:credits:baseline:v1::a::b::'), true);
  assert.equal(isObsoleteCacheKey('credits:v9:ai:gemini-3.5-flash-lite::a::b::c'), false);
  assert.equal(isObsoleteCacheKey('album:credits:baseline:v2::a::b::'), false);

  // 2. Hybrid filtering + Hebrew infobox shorthand & vav-conjunction cleanup
  const hebrewTrackWikitext = [
    '{{סינגל',
    '| מאת = [[אביתר בנאי]]',
    '| אלבום = [[שיחות שלום]]',
    '| כותב = [[אביתר בנאי]]',
    '| מלחין = בנאי',
    '| מפיק = [[תמיר מוסקט]]',
    '| עיבוד = בנאי, מוסקט, [[איתמר ציגלר]], [[יוגב גלוסמן]] ו[[רועי חרמון]]',
    '}}',
    '== קרדיטים ==',
    '* [[אביתר בנאי]] – מילים, לחן, שירה, קולות וגיטרה',
    '* [[תמיר מוסקט]] – הפקה מוזיקלית, עיבוד, תופים, תכנותים, קלידים, סאמפלים, הקלטה ומיקס',
    '* [[איתמר ציגלר]] – עיבוד, בס וקולות',
    '* [[יוגב גלוסמן]] – עיבוד, עיבוד מיתרים, גיטרה חשמלית, כלי קשת וקולות',
    '* רועי חרמון – עיבוד, וורליצר, סינתיסייזרים וקולות',
    '* ליהו מלמד – טכנאי הקלטה',
    '* ארן לביא – מאסטרינג',
    '* מירה נאור – הפקה בפועל',
    '* ערן שמואלי – איור',
    '* סטודיו לי ותמר – עיצוב גרפי',
    '* אורטל לביא – שיווק דיגיטלי',
    '* [[נענע דיסק]] – הפצה דיגיטלית'
  ].join('\n');

  const parsedTrack = Metadata.parseWikipediaCredits(hebrewTrackWikitext, {
    trackTitle: 'מעונה לעונה',
    artistName: 'אביתר בנאי'
  });
  const trackCredits = parsedTrack.collector.toResult({ source: 'wikipedia', trackTitle: 'מעונה לעונה' });

  // Shorthands & vav-conjunction split cleanly; no standalone בנאי / מוסקט / combined card
  assert.deepEqual(trackCredits.songwriting.map((x) => x.name), ['אביתר בנאי']);
  assert.equal(trackCredits.production.some((x) => x.name === 'בנאי' || x.name === 'מוסקט' || x.name.includes('גלוסמן ורועי')), false);
  assert.equal(trackCredits.production.some((x) => x.name === 'יוגב גלוסמן'), true);
  assert.equal(trackCredits.production.some((x) => x.name === 'רועי חרמון'), true);

  // Distribution, marketing, executive producer filtered out completely; artwork stays in `other`
  const allParsedNames = [].concat(
    trackCredits.songwriting,
    trackCredits.performers,
    trackCredits.production,
    trackCredits.other
  ).map((x) => x.name);
  assert.equal(allParsedNames.includes('מירה נאור'), false);
  assert.equal(allParsedNames.includes('אורטל לביא'), false);
  assert.equal(allParsedNames.includes('נענע דיסק'), false);
  assert.deepEqual(trackCredits.other.map((x) => x.name), ['ערן שמואלי', 'סטודיו לי ותמר']);

  // 3. Hebrew {{רשימת השמעה}} parses tracklist songwriters, while 1-person infobox-only album baseline is rejected
  const hebrewAlbumWikitext = [
    '{{אלבום',
    '| שם = שיחות שלום',
    '| מאת = [[אביתר בנאי]]',
    '| הפקה = [[תמיר מוסקט]]',
    '}}',
    '==רשימת שירים==',
    '{{רשימת השמעה',
    '| שם1 = [[מעונה לעונה]]',
    '| שם2 = חלל',
    '| שם3 = הדרך',
    '| מילים3 = [[אורי זוהר]]',
    '| הכל נכתב = [[אביתר בנאי]]',
    '}}'
  ].join('\n');

  const songFromList = Metadata.parseWikipediaCredits(hebrewAlbumWikitext, {
    trackTitle: 'הדרך',
    artistName: 'אביתר בנאי'
  }).collector.toResult();
  assert.deepEqual(songFromList.songwriting, [{ name: 'אורי זוהר', roles: ['Lyricist'] }]);
  assert.equal(
    Metadata.buildAlbumBaselineFromWikiPage(
      { title: 'שיחות שלום', wikitext: hebrewAlbumWikitext },
      ['מעונה לעונה', 'חלל', 'הדרך'],
      { artist: 'אביתר בנאי', album: 'שיחות שלום' }
    ),
    null
  );

  // 4. Option 1 structural guard: 0-performer baseline triggers performerCoverageMismatch & keeps artwork calm
  const mbZeroPerfBaseline = {
    sourceType: 'musicbrainz_release',
    perTrackSummary: ['חלל', 'הדרך', 'סוף'].map((t) => ({
      trackTitle: t,
      normTitle: t,
      hasPerformers: false,
      writerKeys: ['אביתר בנאי'],
      nonWriterEntries: ['תמיר מוסקט', 'יוגב גלוסמן', 'רועי חרמון', 'איתמר ציגלר'].map((n) => ({
        personKey: n,
        roleKeys: ['arranger'],
        families: ['arranger'],
        trackScopedKeys: []
      }))
    }))
  };
  const tracker1 = new AlbumSession.AlbumSessionTracker();
  tracker1.onTrackChanged({ title: 'מעונה לעונה', artist: 'אביתר בנאי', album: 'שיחות שלום', totlen: 214 }, 1000);
  tracker1.applyAlbumCreditsBaseline({ artist: 'אביתר בנאי', album: 'שיחות שלום', bySource: { musicbrainz_release: mbZeroPerfBaseline } });
  const mismatchDelta = tracker1.computeCreditsDelta('מעונה לעונה::אביתר בנאי::שיחות שלום', trackCredits);
  assert.equal(mismatchDelta.performerCoverageMismatch, true);
  assert.deepEqual(mismatchDelta.thisTrack, []);
  assert.equal(mismatchDelta.coreLineup.some((x) => x.name === 'ערן שמואלי'), true);

  // 5. Hebrew role-family matching + artwork calm even against a rich performer baseline
  const richHebrewBaseline = {
    sourceType: 'wikipedia_album',
    perTrackSummary: ['חלל', 'הדרך', 'סוף'].map((t) => ({
      trackTitle: t,
      normTitle: t,
      hasPerformers: true,
      writerKeys: ['אביתר בנאי'],
      nonWriterEntries: [
        { personKey: 'אביתר בנאי', roleKeys: ['vocals', 'guitar'], families: ['vocals', 'guitar'], trackScopedKeys: [] },
        { personKey: 'תמיר מוסקט', roleKeys: ['producer', 'drums', 'keyboards'], families: ['producer', 'drums', 'keyboards'], trackScopedKeys: [] },
        { personKey: 'איתמר ציגלר', roleKeys: ['bass', 'vocals'], families: ['bass', 'vocals'], trackScopedKeys: [] }
      ]
    }))
  };
  const tracker2 = new AlbumSession.AlbumSessionTracker();
  tracker2.onTrackChanged({ title: 'מעונה לעונה', artist: 'אביתר בנאי', album: 'שיחות שלום', totlen: 214 }, 1000);
  tracker2.applyAlbumCreditsBaseline({ artist: 'אביתר בנאי', album: 'שיחות שלום', bySource: { wikipedia_album: richHebrewBaseline } });
  const hebrewRoleDelta = tracker2.computeCreditsDelta('מעונה לעונה::אביתר בנאי::שיחות שלום', {
    source: 'wikipedia',
    trackTitle: 'מעונה לעונה',
    songwriting: [{ name: 'אביתר בנאי', roles: ['מילים', 'לחן'] }],
    performers: [
      { name: 'אביתר בנאי', roles: ['שירה', 'קולות וגיטרה'] },
      { name: 'תמיר מוסקט', roles: ['תופים', 'קלידים'] },
      { name: 'איתמר ציגלר', roles: ['בס וקולות'] },
      { name: 'אורח מיוחד', roles: ['צ\'לו'] }
    ],
    production: [{ name: 'תמיר מוסקט', roles: ['הפקה מוזיקלית', 'הקלטה ומיקס'] }],
    other: [{ name: 'ערן שמואלי', roles: ['איור'] }]
  });
  assert.equal(hebrewRoleDelta.performerCoverageMismatch, false);
  assert.deepEqual(hebrewRoleDelta.thisTrack.map((x) => x.name), ['אורח מיוחד']);
  assert.equal(hebrewRoleDelta.coreLineup.some((x) => x.name === 'ערן שמואלי'), true);
  assert.equal(hebrewRoleDelta.coreLineup.some((x) => x.name === 'איתמר ציגלר'), true);

  // 6. Option 1 preserves real large guest/orchestral tracks when core >= 2 (e.g. A Thousand Shades / Isn't It A Pity),
  //    while collapsing degenerate core <= 1 with > 6 un-matched cards
  const richCoreBaseline = {
    sourceType: 'musicbrainz_release',
    perTrackSummary: ['Track 2', 'Track 3', 'Track 4'].map((t) => ({
      trackTitle: t,
      normTitle: t,
      hasPerformers: true,
      writerKeys: ['ozzy'],
      nonWriterEntries: [
        { personKey: 'core drums', roleKeys: ['drums'], families: ['drums'], trackScopedKeys: [] },
        { personKey: 'core bass', roleKeys: ['bass'], families: ['bass'], trackScopedKeys: [] },
        { personKey: 'core guitar', roleKeys: ['guitar'], families: ['guitar'], trackScopedKeys: [] },
        { personKey: 'core prod', roleKeys: ['producer'], families: ['producer'], trackScopedKeys: [] }
      ]
    }))
  };
  const tracker3 = new AlbumSession.AlbumSessionTracker();
  tracker3.onTrackChanged({ title: 'Big Orchestral (feat. Guest Hero)', artist: 'Ozzy', album: 'LP', totlen: 260 }, 1000);
  tracker3.applyAlbumCreditsBaseline({ artist: 'Ozzy', album: 'LP', bySource: { musicbrainz_release: richCoreBaseline } });
  const largeValidDelta = tracker3.computeCreditsDelta('big orchestral (feat. guest hero)::ozzy::lp', {
    source: 'musicbrainz',
    trackTitle: 'Big Orchestral (feat. Guest Hero)',
    songwriting: [{ name: 'Ozzy', roles: ['Writer'] }],
    performers: [
      { name: 'Core Drums', roles: ['Drums'] },
      { name: 'Core Bass', roles: ['Bass'] },
      { name: 'Core Guitar', roles: ['Guitar'] },
      { name: 'Guest Hero', roles: ['Guitar'] },
      { name: 'Violin 1', roles: ['Violin'] },
      { name: 'Violin 2', roles: ['Violin'] },
      { name: 'Violin 3', roles: ['Violin'] },
      { name: 'Viola 1', roles: ['Viola'] },
      { name: 'Cello 1', roles: ['Cello'] },
      { name: 'Cello 2', roles: ['Cello'] },
      { name: 'Cello 3', roles: ['Cello'] }
    ],
    production: [{ name: 'Core Prod', roles: ['Producer'] }],
    other: []
  });
  assert.equal(largeValidDelta.coreLineup.length, 4);
  assert.equal(largeValidDelta.thisTrack.length, 8);
  assert.equal(largeValidDelta.thisTrack.some((x) => x.name === 'Guest Hero' && x.isFeaturedInTitle), true);

  // Degenerate core === 1 with > 6 non-core cards collapses to calm coreLineup
  const oneCoreBaseline = {
    sourceType: 'wikipedia_album',
    perTrackSummary: ['Track 2', 'Track 3', 'Track 4'].map((t) => ({
      trackTitle: t,
      normTitle: t,
      hasPerformers: true,
      writerKeys: ['singer'],
      nonWriterEntries: [
        { personKey: 'only core', roleKeys: ['drums'], families: ['drums'], trackScopedKeys: [] }
      ]
    }))
  };
  const tracker4 = new AlbumSession.AlbumSessionTracker();
  tracker4.onTrackChanged({ title: 'Track 1', artist: 'Singer', album: 'LP', totlen: 200 }, 1000);
  tracker4.applyAlbumCreditsBaseline({ artist: 'Singer', album: 'LP', bySource: { wikipedia_album: oneCoreBaseline } });
  const collapsedDelta = tracker4.computeCreditsDelta('track 1::singer::lp', {
    source: 'wikipedia',
    trackTitle: 'Track 1',
    songwriting: [{ name: 'Singer', roles: ['Writer'] }],
    performers: [
      { name: 'Only Core', roles: ['Drums'] },
      { name: 'P1', roles: ['Guitar'] },
      { name: 'P2', roles: ['Bass'] },
      { name: 'P3', roles: ['Piano'] },
      { name: 'P4', roles: ['Organ'] },
      { name: 'P5', roles: ['Violin'] },
      { name: 'P6', roles: ['Cello'] },
      { name: 'P7', roles: ['Trumpet'] }
    ],
    production: [],
    other: []
  });
  assert.deepEqual(collapsedDelta.thisTrack, []);
  assert.equal(collapsedDelta.coreLineup.length, 8);
});

test('extractTrackContextFromAlbumWikitext: mines Hebrew & English album prose + infobox facts while guarding title tracks and short titles', () => {
  const hebrewAlbumWikitext = [
    '{{אלבום',
    '| סוג = אלבום אולפן',
    '| שם = שיחות שלום',
    '| מאת = [[אביתר בנאי]]',
    '| יצא לאור = [[20 בספטמבר]] [[2024]]',
    '| הפקה = [[תמיר מוסקט]]',
    '| מקום הקלטה = [[וייברומונק איסט]]',
    '| הוקלט = [[2023]] - [[2024]]',
    '| חברת תקליטים = [[נענע דיסק]]',
    '}}',
    '"\'\'\'שיחות שלום\'\'\'" הוא [[אלבום אולפן]] התשיעי של [[אביתר בנאי]]. כל השירים באלבום נכתבו על ידי בנאי והופקו על ידי [[תמיר מוסקט]].',
    '',
    '==הפקה==',
    'האלבום "שיחות שלום" יצא פחות משנה לאחר האלבום הקודם. ב[[ספטמבר]] [[2023]] יצא לאור הסינגל "[[מעונה לעונה]]".',
    '',
    'הקטע "הרב אורי" איננו שיר אלא הקלטה קצרה. השיר "יהונתן" הוא מחווה ל[[יהונתן גפן]] ולגיבורי התרבות עליהם גדל בנאי ביניהם [[שלום חנוך]], [[מאיר אריאל]], [[יהודית רביץ]], [[דוד (משפחה)|הדוד]] [[יוסי בנאי]] והאח [[מאיר בנאי]].{{הערה|שם=שוורץ}}{{הערה|{{ynet|עינב שיף|כותרת|link|2024}}}}',
    '',
    'שיר הנושא, "שיחות שלום" מתאר [[קבוצת תמיכה]] של [[התמכרות|מכורים]] בחברה הישראלית.',
    '',
    '==רשימת שירים==',
    '{{רשימת השמעה | שם8 = יהונתן | אורך8 = 3:56 }}',
    '',
    '==קישורים חיצוניים==',
    '* יהונתן - קישור כללי'
  ].join('\n');

  // 1. Hebrew track "יהונתן" extracts Yehonatan Geffen tribute + Tamir Muskat producer, strips nested {{הערה|{{ynet|...}}}}, skips tracklist
  const heRes = extractTrackContextFromAlbumWikitext(hebrewAlbumWikitext, 'יהונתן', {
    albumName: 'שיחות שלום',
    artistName: 'אביתר בנאי',
    pageTitle: 'שיחות שלום'
  });
  assert.equal(heRes.validAlbumPage, true);
  assert.equal(heRes.hasTrackMention, true);
  assert.ok(heRes.trackMentionsText.includes('יהונתן גפן'));
  assert.ok(heRes.trackMentionsText.includes('הדוד יוסי בנאי'));
  assert.equal(heRes.trackMentionsText.includes('ynet'), false);
  assert.equal(heRes.trackMentionsText.includes('אורך8'), false);
  assert.ok(heRes.albumFactsText.includes('Producer: תמיר מוסקט'));
  assert.ok(heRes.albumFactsText.includes('Studio: וייברומונק איסט'));

  // 2. Title track "שיחות שלום" skips lead album definition paragraph and keeps title-track prose paragraph
  const titleTrackRes = extractTrackContextFromAlbumWikitext(hebrewAlbumWikitext, 'שיחות שלום', {
    albumName: 'שיחות שלום',
    artistName: 'אביתר בנאי',
    pageTitle: 'שיחות שלום'
  });
  assert.equal(titleTrackRes.hasTrackMention, true);
  assert.ok(titleTrackRes.trackMentionsText.includes('קבוצת תמיכה'));
  assert.equal(titleTrackRes.trackMentionsText.includes('אלבום האולפן התשיעי'), false);

  // 3. English album wikitext & short-title guard ("Run")
  const enWikitext = [
    '{{Infobox album',
    '| name = Sample LP',
    '| artist = [[The Testers]]',
    '| released = 2022',
    '| studio = Sound City',
    '| producer = [[Alex Producer]]',
    '}}',
    'Sample LP is the third album by The Testers.',
    '',
    '== Recording ==',
    'The band took a long run around the block before recording the album.',
    '',
    'The closing track "Run" was tracked in a single acoustic take with Alex Producer on upright piano.',
    '',
    '== Personnel ==',
    '* Alex Producer – producer on "Run"'
  ].join('\n');

  const enRes = extractTrackContextFromAlbumWikitext(enWikitext, 'Run (2022 Remaster)', {
    albumName: 'Sample LP',
    artistName: 'The Testers',
    pageTitle: 'Sample LP'
  });
  assert.equal(enRes.validAlbumPage, true);
  assert.equal(enRes.hasTrackMention, true);
  assert.ok(enRes.trackMentionsText.includes('single acoustic take'));
  assert.equal(enRes.trackMentionsText.includes('around the block'), false, 'Short unquoted word "run" must not match');
  assert.ok(enRes.albumFactsText.includes('Producer: Alex Producer'));
  assert.ok(enRes.albumFactsText.includes('Studio: Sound City'));

  // 4. Wrong artist rejects album page
  const wrongArtist = extractTrackContextFromAlbumWikitext(enWikitext, 'Run', {
    albumName: 'Sample LP',
    artistName: 'Completely Different Artist',
    pageTitle: 'Sample LP'
  });
  assert.equal(wrongArtist.validAlbumPage, false);
  assert.equal(wrongArtist.hasTrackMention, false);
});

test('Hebrew regression (אביתר בנאי / יהונתן / שיחות שלום): grounds on album wikitext, prefers rich model, and skips search grounding', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-gem', geminiModel: 'gemini-3.5-flash-lite', enableGeminiSearchGrounding: true }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('יהונתן::אביתר בנאי::שיחות שלום', {
    title: 'יהונתן',
    artist: 'אביתר בנאי',
    album: 'שיחות שלום'
  });

  const hebrewAlbumWikitext = [
    '{{אלבום | שם = שיחות שלום | מאת = [[אביתר בנאי]] | הפקה = [[תמיר מוסקט]] | יצא לאור = [[20 בספטמבר]] [[2024]] }}',
    '==הפקה==',
    'השיר "יהונתן" הוא מחווה ל[[יהונתן גפן]] ולגיבורי התרבות עליהם גדל בנאי.'
  ].join('\n');

  let capturedTrackCall = null;
  const geminiModels = [];

  const engine = new MetadataEngine({
    cache,
    logger,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = decodeURIComponent(String(url));
      if (u.includes('he.wikipedia.org/api/rest_v1/page/summary/יהונתן_(שיר)')) {
        return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
      }
      if (u.includes('he.wikipedia.org/api/rest_v1/page/summary/יהונתן')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'יהונתן',
            type: 'standard',
            extract: 'יהונתן הוא דמות מקראית מספר שמואל, בנו של שאול המלך.'
          })
        };
      }
      if (u.includes('he.wikipedia.org/api/rest_v1/page/summary/שיחות_שלום')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'שיחות שלום',
            type: 'standard',
            extract: 'שיחות שלום הוא אלבום האולפן התשיעי של אביתר בנאי בהפקת תמיר מוסקט.'
          })
        };
      }
      if (u.includes('he.wikipedia.org/api/rest_v1/page/summary/אביתר_בנאי')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            title: 'אביתר בנאי',
            type: 'standard',
            extract: 'אביתר בנאי הוא זמר-יוצר ישראלי.'
          })
        };
      }
      if (u.includes('he.wikipedia.org/w/api.php') && u.includes('prop=revisions')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: {
              pages: {
                '999': {
                  title: 'שיחות שלום',
                  revisions: [{ slots: { main: { '*': hebrewAlbumWikitext } } }]
                }
              }
            }
          })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const m = u.match(/models\/([^:]+):generateContent/);
        const modelName = m ? decodeURIComponent(m[1]) : '';
        geminiModels.push(modelName);
        const bodyObj = JSON.parse(init.body);
        const prompt = bodyObj.contents[0].parts[0].text;
        if (prompt.includes('about the album')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({
              candidates: [{
                content: {
                  parts: [{
                    text: JSON.stringify([
                      { title: 'יצירה בצל המלחמה', category: 'History', body: 'האלבום נוצר בתקופה מאתגרת בהפקת תמיר מוסקט.', scope: 'album', confidence: 'high', sourceHint: 'ויקיפדיה' }
                    ])
                  }]
                }
              }]
            })
          };
        }
        capturedTrackCall = { model: modelName, body: bodyObj, prompt };
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify([
                    { title: 'מחווה ליהונתן גפן', category: 'Songwriting', body: 'השיר נכתב כמחווה ליהונתן גפן ולגיבורי התרבות של אביתר בנאי, בהפקת תמיר מוסקט.', scope: 'track', confidence: 'high', sourceHint: 'ויקיפדיה' }
                  ])
                }]
              }
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const res = await engine.fetchAnecdotes({ title: 'יהונתן', artist: 'אביתר בנאי', album: 'שיחות שלום' });
  assert.ok(res && res.items.length >= 1);
  assert.equal(res.items[0].title, 'מחווה ליהונתן גפן');
  assert.ok(capturedTrackCall, 'Track Gemini call must run');
  assert.equal(capturedTrackCall.model, 'gemini-helium', 'Stories must prefer rich model even when flash-lite is configured');
  assert.deepEqual(geminiModels, ['gemini-helium', 'gemini-helium']);
  assert.equal(capturedTrackCall.body.tools, undefined, 'Google Search tool must NOT be attached when album wikitext already grounds the track');
  assert.equal(capturedTrackCall.body.generationConfig.responseMimeType, 'application/json');
  assert.ok(capturedTrackCall.prompt.includes('Share 1 to 3 genuine, track-specific music anecdotes'));
  assert.ok(capturedTrackCall.prompt.includes('יהונתן גפן'));
  assert.ok(capturedTrackCall.prompt.includes('Producer: תמיר מוסקט'));
  assert.equal(capturedTrackCall.prompt.includes('דמות מקראית'), false);

  const dec = logger.getCurrentSession().decisions.find((d) => d.scope === 'metadata.anecdotes');
  assert.equal(dec.detail.wikipedia.track.accepted, false);
  assert.equal(dec.detail.wikipedia.albumWikitext.hasTrackMention, true);
  assert.equal(dec.detail.gemini.searchGroundingRequested, false);
});

test('Stories & Whispers: rich-model priority + fallback, inverted prompt fix (0 to 3), cache bumps, and Google Search grounding', async () => {
  assert.ok(CACHE_VERSIONS.anecdotesAi >= 9);
  assert.ok(CACHE_VERSIONS.anecdotesAlbum >= 2);
  assert.ok(CACHE_VERSIONS.whispersTrack >= 4);
  assert.ok(CACHE_VERSIONS.whispersAlbum >= 2);

  // 1. Ungrounded track: prompt says "Share 0 to 3", includes anti-guessing rule, enables Google Search grounding, parses fenced JSON, and tries rich->fallback chain
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-gem', geminiModel: 'gemini-3.5-flash-lite', enableGeminiSearchGrounding: true }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('mystery cut::obscure band::deep lp', {});

  const callRecords = [];
  const engine = new MetadataEngine({
    cache,
    logger,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const u = String(url);
      if (u.includes('generativelanguage.googleapis.com')) {
        const m = u.match(/models\/([^:]+):generateContent/);
        const modelName = m ? decodeURIComponent(m[1]) : '';
        const bodyObj = JSON.parse(init.body);
        const prompt = bodyObj.contents[0].parts[0].text;
        callRecords.push({ model: modelName, body: bodyObj, prompt });
        if (prompt.includes('about the album')) {
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '[]' }] } }] }) };
        }
        // Force 503 on gemini-helium to verify rich fallback chain -> gemini-3.8-flash
        if (modelName === 'gemini-helium') {
          return { ok: false, status: 503, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{"error":{"code":503}}' };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: '```json\n[{"title":"Grounded Track Fact","category":"History","body":"Verified via web interview that this song was recorded in a converted barn.","scope":"track","confidence":"high","sourceHint":"Rolling Stone"}]\n```'
                }]
              },
              groundingMetadata: {
                webSearchQueries: ['Mystery Cut Obscure Band'],
                groundingChunks: [{ web: { uri: 'https://example.com/interview', title: 'Rolling Stone Interview' } }]
              }
            }]
          })
        };
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    }
  });

  const groundedRes = await engine.fetchAnecdotes({ title: 'Mystery Cut', artist: 'Obscure Band', album: 'Deep LP' });
  assert.ok(groundedRes && groundedRes.items.length === 1);
  assert.equal(groundedRes.items[0].title, 'Grounded Track Fact');
  assert.equal(groundedRes.modelLabel, 'gemini-3.8-flash');

  const trackCalls = callRecords.filter((c) => !c.prompt.includes('about the album'));
  assert.deepEqual(trackCalls.map((c) => c.model), ['gemini-helium', 'gemini-3.8-flash']);
  assert.deepEqual(trackCalls[0].body.tools, [{ google_search: {} }]);
  assert.equal(trackCalls[0].body.generationConfig.responseMimeType, undefined, 'responseMimeType must be omitted when google_search tool is active');
  assert.ok(trackCalls[0].prompt.includes('Share 0 to 3 genuine, track-specific music anecdotes'));
  assert.equal(trackCalls[0].prompt.includes('Share 1 to 3 genuine, track-specific music anecdotes'), false);
  assert.ok(trackCalls[0].prompt.includes('NEVER guess or infer a song\'s title origin'));
  assert.ok(trackCalls[0].prompt.includes('Google Search Grounding is enabled'));

  const groundedDec = logger.getCurrentSession().decisions.find((d) => d.scope === 'metadata.anecdotes');
  assert.equal(groundedDec.detail.gemini.searchGroundingRequested, true);
  assert.equal(groundedDec.detail.gemini.searchGroundingUsed, true);
  assert.equal(groundedDec.detail.gemini.groundingChunksCount, 1);
  assert.deepEqual(groundedDec.detail.gemini.webSearchQueries, ['Mystery Cut Obscure Band']);
  assert.equal(groundedDec.detail.gemini.groundingSources[0].uri, 'https://example.com/interview');

  // 2. When enableGeminiSearchGrounding is false, tools are omitted and responseMimeType is kept
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-gem', geminiModel: 'gemini-3.5-flash-lite', enableGeminiSearchGrounding: false }
  }, storage);
  callRecords.length = 0;
  await engine.fetchAnecdotes({ title: 'No Search Song', artist: 'Obscure Band', album: 'Deep LP' });
  const noSearchTrack = callRecords.find((c) => !c.prompt.includes('about the album'));
  assert.equal(noSearchTrack.body.tools, undefined);
  assert.equal(noSearchTrack.body.generationConfig.responseMimeType, 'application/json');

  // 3. HTTP 400 on google_search tool retries once on the same model without tools and sets searchGroundingRejected
  let saw400Retry = false;
  const retryEngine = new MetadataEngine({
    cache: new TTLIndexedDBCache({ indexedDB: null }),
    getSettings: () => ({ apis: { geminiApiKey: 'test-gem', geminiModel: 'gemini-helium', enableGeminiSearchGrounding: true } }),
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.tools) {
        return { ok: false, status: 400, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{"error":{"code":400,"message":"Tool unsupported"}}' };
      }
      saw400Retry = true;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '[]' }] } }] })
      };
    }
  });
  const retryGem = await retryEngine._callGemini('Test grounding fallback', { responseMimeType: 'application/json', googleSearchGrounding: true });
  assert.equal(saw400Retry, true);
  assert.equal(retryGem.ok, true);
  assert.equal(retryGem.searchGroundingRequested, true);
  assert.equal(retryGem.searchGroundingRejected, true);

  // 4. Empty-search grounding guard: when Google Search runs (webSearchQueries.length > 0) with 0 groundingChunks, drop ungrounded track items
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-gem', geminiModel: 'gemini-helium', enableGeminiSearchGrounding: true }
  }, storage);
  const emptyChunkEngine = new MetadataEngine({
    cache: new TTLIndexedDBCache({ indexedDB: null }),
    logger,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (_url, init) => {
      const prompt = JSON.parse(init.body).contents[0].parts[0].text;
      if (prompt.includes('about the album')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '[]' }] } }] }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify([
                  { title: 'Hallucinated Guess', category: 'Songwriting', body: 'This invented story has zero backing sources from search.', scope: 'track', confidence: 'high', sourceHint: 'interview' }
                ])
              }]
            },
            groundingMetadata: {
              webSearchQueries: ['Unknown Track Zero Chunks'],
              groundingChunks: []
            }
          }]
        })
      };
    }
  });
  const emptyChunkStories = await emptyChunkEngine.fetchAnecdotes({ title: 'Zero Chunks Song', artist: 'Unknown Indie', album: 'No Wiki LP' });
  assert.equal(emptyChunkStories, null, 'Track stories must be dropped when Google Search ran with 0 groundingChunks');
  const emptyChunkWhispers = await emptyChunkEngine.fetchShowcaseWhispers({ title: 'Zero Chunks Song', artist: 'Unknown Indie', album: 'No Wiki LP' }, {});
  assert.equal(emptyChunkWhispers.trackItems.length, 0, 'Track whispers must be dropped when Google Search ran with 0 groundingChunks');

  // 5. Verify Default Settings and HTML checkbox for enableGeminiSearchGrounding
  assert.equal(Config.DEFAULT_SETTINGS.apis.enableGeminiSearchGrounding, true);
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /id="set-gemini-search-grounding" type="checkbox" checked/);
});

test('Snarky Puppy "Bet" regression: rejects homonymous Wikipedia matches, blocks AI refusals, and uses Search Grounding for Album Deep-Dive', async () => {
  assert.ok(CACHE_VERSIONS.album >= 5);
  assert.ok(CACHE_VERSIONS.anecdotesAlbum >= 3);
  assert.equal(isObsoleteCacheKey(buildTrackCacheKey('album:v4', 'Snarky Puppy', 'Bet', '')), true);
  assert.equal(isObsoleteCacheKey(buildTrackCacheKey('anecdotes:album:v2', 'Snarky Puppy', 'Bet', '')), true);

  // 1. Wikipedia validators reject exact false positives from logs/latest.json
  const octavianBetSong = {
    title: 'Bet (song)',
    description: '2019 single by Octavian featuring Skepta and Michael Phantom',
    extract: '"Bet" is a song performed by French-British rapper, singer and songwriter Octavian, featuring vocals from English rapper Skepta and Michael Phantom.'
  };
  const soulTrainAwards = {
    title: '2014 Soul Train Music Awards',
    description: 'Music awards ceremony in Las Vegas, US',
    extract: 'The 2014 Soul Train Music Awards was held at the Orleans Arena in Las Vegas, Nevada, on Centric and BET on November 30, 2014.'
  };
  const daIceBio = {
    title: 'Da-ice',
    description: 'Japanese male vocal and dance group',
    extract: 'Da-ice is a Japanese boy band. The group consists of five members.'
  };
  const billMuterBio = {
    title: 'Bill Muter',
    description: 'Musical artist',
    extract: 'Bill Muter, also known as Tubavisionary, is an American tuba player, educator and author from South Florida.'
  };
  const snarkyBandBio = {
    title: 'Snarky Puppy',
    description: 'American jazz ensemble',
    extract: 'Snarky Puppy is an American jazz fusion band led by bassist Michael League.'
  };

  for (const bad of [octavianBetSong, soulTrainAwards, daIceBio, billMuterBio]) {
    assert.equal(isMusicRelatedWikipediaSummary(bad, 'Snarky Puppy', 'Bet'), false, `Should reject ${bad.title} in isMusicRelatedWikipediaSummary`);
    assert.equal(isValidAlbumWikipediaSummary(bad, 'Snarky Puppy', 'Bet'), false, `Should reject ${bad.title} in isValidAlbumWikipediaSummary`);
  }
  assert.equal(isValidTrackWikipediaSummary(octavianBetSong, 'Bet', 'Snarky Puppy', 'Bet'), false);
  assert.equal(isValidAlbumWikipediaSummary(snarkyBandBio, 'Snarky Puppy', 'Bet'), false);

  // Valid albums & nickname redirect still pass
  assert.equal(isValidAlbumWikipediaSummary({
    title: 'Reckless (Bryan Adams album)',
    description: '1984 studio album by Bryan Adams',
    extract: 'Reckless is the fourth studio album by Canadian musician Bryan Adams, released in 1984.'
  }, 'Bryan Adams', 'Reckless'), true);
  assert.equal(isValidAlbumWikipediaSummary({
    title: 'Lux (Rosalía album)',
    description: '2025 studio album by Rosalía',
    extract: 'Lux is the fourth studio album by Spanish singer Rosalía, released in 2025.'
  }, 'ROSALÍA', 'LUX'), true);
  assert.equal(isValidAlbumWikipediaSummary({
    title: 'Pulp Fiction (soundtrack)',
    description: '1994 soundtrack album',
    extract: 'Music from the Motion Picture Pulp Fiction is the soundtrack album to the 1994 film.'
  }, 'Various Artists', 'Pulp Fiction'), true);
  assert.equal(isValidAlbumWikipediaSummary({
    title: 'The Beatles (album)',
    description: '1968 studio album by the Beatles',
    extract: 'The Beatles, commonly known as the White Album, is the ninth studio album by the English rock band the Beatles.'
  }, 'The Beatles', 'White Album'), true);

  // 2. isAiRefusalOrErrorText rejects refusals, Hebrew refusals, and raw JSON while keeping valid prose
  assert.equal(isAiRefusalOrErrorText('Based on the provided Wikipedia context, there is no information available regarding an album titled *"Bet"* or the musical collective Snarky Puppy. Therefore, a summary cannot be generated while remaining strictly grounded in the provided text.'), true);
  assert.equal(isAiRefusalOrErrorText('על סמך הטקסט שסופק, אין מידע זמין על האלבום המבוקש ולכן לא ניתן לסכם.'), true);
  assert.equal(isAiRefusalOrErrorText('{"summary": ""}'), true);
  assert.equal(isAiRefusalOrErrorText('[]'), true);
  assert.equal(isAiRefusalOrErrorText('Too short.'), true);
  assert.equal(isAiRefusalOrErrorText('Bet is a 2022 single by Snarky Puppy from their Grammy-winning live-in-studio album Empire Central.'), false);

  function makeWikiFetch(geminiHandler) {
    return async (url, init) => {
      const u = decodeURIComponent(String(url));
      if (u.includes('theaudiodb.com')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ album: null }) };
      }
      if (u.endsWith('/page/summary/Bet_(album)')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(daIceBio) };
      }
      if (u.endsWith('/page/summary/Bet_(song)')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(octavianBetSong) };
      }
      if (u.endsWith('/page/summary/2014_Soul_Train_Music_Awards')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(soulTrainAwards) };
      }
      if (u.endsWith('/page/summary/Snarky_Puppy')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(snarkyBandBio) };
      }
      if (u.includes('en.wikipedia.org/w/api.php') && u.includes('list=search')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({
            query: { search: [{ title: '2014 Soul Train Music Awards' }, { title: 'Bill Muter' }] }
          })
        };
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const bodyObj = JSON.parse(init.body);
        return geminiHandler(bodyObj);
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    };
  }

  // 3. Search-grounded Album Deep-Dive succeeds when Wikipedia misses and Search Grounding returns chunks
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-gem', geminiModel: 'gemini-3.5-flash-lite', enableGeminiSearchGrounding: true }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('bet::snarky puppy::bet', { title: 'Bet', artist: 'Snarky Puppy', album: 'Bet' });

  const albumCalls = [];
  const groundedEngine = new MetadataEngine({
    cache,
    logger,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: makeWikiFetch((bodyObj) => {
      albumCalls.push(bodyObj);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  summary: 'Bet is a 2022 single by **Snarky Puppy** previewing their Grammy-winning album *Empire Central*. Written by Michael League and dedicated to Dallas musician RC Williams, it blends gospel, soul, and Brazilian funk grooves recorded live in studio.',
                  year: '2022',
                  label: 'GroundUP Music',
                  genre: 'Jazz Fusion'
                })
              }]
            },
            groundingMetadata: {
              webSearchQueries: ['Snarky Puppy Bet Empire Central'],
              groundingChunks: [{ web: { uri: 'https://en.wikipedia.org/wiki/Empire_Central', title: 'Empire Central' } }]
            }
          }]
        })
      };
    })
  });

  const albumOk = await groundedEngine.fetchAlbumDeepDive({ title: 'Bet', artist: 'Snarky Puppy', album: 'Bet' });
  assert.ok(albumOk && albumOk.source === 'gemini');
  assert.equal(albumOk.year, '2022');
  assert.equal(albumOk.label, 'GroundUP Music');
  assert.equal(albumOk.genre, 'Jazz Fusion');
  assert.equal(albumOk.review.includes('*'), false, 'Markdown emphasis asterisks should be stripped');
  assert.ok(albumOk.review.includes('Empire Central'));
  assert.equal(albumCalls.length, 1);
  assert.deepEqual(albumCalls[0].tools, [{ google_search: {} }]);
  assert.equal(albumCalls[0].contents[0].parts[0].text.includes('Soul Train'), false);
  assert.equal(albumCalls[0].contents[0].parts[0].text.includes('Da-ice'), false);
  const viewsOk = buildAvailableViews({ album: albumOk });
  assert.ok(viewsOk.views.some((v) => v.id === 'album'));

  // 4. Refusal text, empty JSON {"summary":""}, 0 chunks, and searchGroundingRejected all return null & omit album view without caching
  const failureCases = [
    {
      name: 'refusal text',
      expectedDecision: 'rejected_gemini_refusal',
      response: {
        candidates: [{
          content: { parts: [{ text: 'Based on the provided Wikipedia context, there is no information available regarding an album titled "Bet".' }] },
          groundingMetadata: { webSearchQueries: ['Snarky Puppy Bet'], groundingChunks: [{ web: { uri: 'https://example.com', title: 'Test' } }] }
        }]
      }
    },
    {
      name: 'empty json summary',
      expectedDecision: 'rejected_gemini_refusal',
      response: {
        candidates: [{
          content: { parts: [{ text: '{"summary": ""}' }] },
          groundingMetadata: { webSearchQueries: ['Snarky Puppy Bet'], groundingChunks: [{ web: { uri: 'https://example.com', title: 'Test' } }] }
        }]
      }
    },
    {
      name: '0 grounding chunks',
      expectedDecision: 'rejected_gemini_ungrounded',
      response: {
        candidates: [{
          content: { parts: [{ text: '{"summary": "Bet is a 2022 single by Snarky Puppy recorded live in studio in Dallas, Texas."}' }] },
          groundingMetadata: { webSearchQueries: ['Snarky Puppy Bet'], groundingChunks: [] }
        }]
      }
    }
  ];

  for (const tc of failureCases) {
    const tcCache = new TTLIndexedDBCache({ indexedDB: null });
    await tcCache.init();
    const tcLogger = new DebugLogger.TrackDebugLogger();
    tcLogger.startTrack('bet::snarky puppy::bet', {});
    let gemCallCount = 0;
    const tcEngine = new MetadataEngine({
      cache: tcCache,
      logger: tcLogger,
      getSettings: () => Config.loadSettings(storage),
      fetchFn: makeWikiFetch(() => {
        gemCallCount += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify(tc.response)
        };
      })
    });
    const res1 = await tcEngine.fetchAlbumDeepDive({ title: 'Bet', artist: 'Snarky Puppy', album: 'Bet' });
    assert.equal(res1, null, `Case "${tc.name}" must return null`);
    assert.equal(buildAvailableViews({ album: res1 }).views.some((v) => v.id === 'album'), false);
    assert.ok(tcLogger.getCurrentSession().decisions.some((d) => d.scope === 'metadata.album' && d.decision === tc.expectedDecision), `Expected ${tc.expectedDecision} for ${tc.name}`);
    // Confirm failure was NOT cached
    await tcEngine.fetchAlbumDeepDive({ title: 'Bet', artist: 'Snarky Puppy', album: 'Bet' });
    assert.equal(gemCallCount, 2, `Case "${tc.name}" must not be cached`);
  }

  // 5. searchGroundingRejected (HTTP 400 on google_search) returns null and logs rejected_gemini_ungrounded
  const rejCache = new TTLIndexedDBCache({ indexedDB: null });
  await rejCache.init();
  const rejLogger = new DebugLogger.TrackDebugLogger();
  rejLogger.startTrack('bet::snarky puppy::bet', {});
  const rejEngine = new MetadataEngine({
    cache: rejCache,
    logger: rejLogger,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: makeWikiFetch((bodyObj) => {
      if (bodyObj.tools) {
        return { ok: false, status: 400, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{"error":{"code":400}}' };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"summary": "Bet is a 2022 single by Snarky Puppy recorded live in studio in Dallas."}' }] } }]
        })
      };
    })
  });
  const rejRes = await rejEngine.fetchAlbumDeepDive({ title: 'Bet', artist: 'Snarky Puppy', album: 'Bet' });
  assert.equal(rejRes, null);
  assert.ok(rejLogger.getCurrentSession().decisions.some((d) => d.scope === 'metadata.album' && d.decision === 'rejected_gemini_ungrounded'));

  // 6. When enableGeminiSearchGrounding is false and Wikipedia misses, 0 Gemini calls are made
  const noGroundStorage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-gem', geminiModel: 'gemini-3.5-flash-lite', enableGeminiSearchGrounding: false }
  }, noGroundStorage);
  let noGroundGemCalls = 0;
  const noGroundEngine = new MetadataEngine({
    cache: new TTLIndexedDBCache({ indexedDB: null }),
    getSettings: () => Config.loadSettings(noGroundStorage),
    fetchFn: makeWikiFetch(() => {
      noGroundGemCalls += 1;
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' };
    })
  });
  const noGroundRes = await noGroundEngine.fetchAlbumDeepDive({ title: 'Bet', artist: 'Snarky Puppy', album: 'Bet' });
  assert.equal(noGroundRes, null);
  assert.equal(noGroundGemCalls, 0);

  // 7. fetchAnecdotes for Snarky Puppy / Bet rejects Octavian & Soul Train Awards and enables Search Grounding for track stories
  const storyCache = new TTLIndexedDBCache({ indexedDB: null });
  await storyCache.init();
  const storyLogger = new DebugLogger.TrackDebugLogger();
  storyLogger.startTrack('bet::snarky puppy::bet', { title: 'Bet', artist: 'Snarky Puppy', album: 'Bet' });
  const storyCalls = [];
  const storyEngine = new MetadataEngine({
    cache: storyCache,
    logger: storyLogger,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: makeWikiFetch((bodyObj) => {
      storyCalls.push(bodyObj);
      const prompt = bodyObj.contents[0].parts[0].text;
      if (prompt.includes('about the album')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '[]' }] } }] }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify([
                  { title: 'Dedicated to RC Williams', category: 'Songwriting', body: 'Michael League wrote Bet as a tribute to Dallas musician RC Williams.', scope: 'track', confidence: 'high', sourceHint: 'Bass Magazine' }
                ])
              }]
            },
            groundingMetadata: {
              webSearchQueries: ['Snarky Puppy Bet RC Williams'],
              groundingChunks: [{ web: { uri: 'https://bassmagazine.com/snarky-puppy-bet', title: 'Bass Magazine' } }]
            }
          }]
        })
      };
    })
  });
  const storyRes = await storyEngine.fetchAnecdotes({ title: 'Bet', artist: 'Snarky Puppy', album: 'Bet' });
  assert.ok(storyRes && storyRes.items.length === 1);
  assert.equal(storyRes.items[0].title, 'Dedicated to RC Williams');
  const trackStoryCall = storyCalls.find((c) => !c.contents[0].parts[0].text.includes('about the album'));
  const albumStoryCall = storyCalls.find((c) => c.contents[0].parts[0].text.includes('about the album'));
  assert.ok(trackStoryCall && albumStoryCall);
  assert.deepEqual(trackStoryCall.tools, [{ google_search: {} }]);
  assert.equal(trackStoryCall.contents[0].parts[0].text.includes('Octavian'), false);
  assert.equal(albumStoryCall.contents[0].parts[0].text.includes('Soul Train'), false);
});

test('UI Stories card titles use scope-aware Hebrew labels and minimal album indicator', () => {
  const UI = require('../js/ui.js');
  const prevDoc = global.document;

  function makeFakeNode(tag) {
    return {
      tagName: tag,
      className: '',
      textContent: '',
      children: [],
      attrs: Object.create(null),
      setAttribute(k, v) { this.attrs[k] = v; },
      appendChild(ch) { this.children.push(ch); return ch; }
    };
  }

  global.document = {
    createElement(tag) { return makeFakeNode(tag); },
    getElementById() { return null; }
  };

  try {
    const panel = makeFakeNode('section');
    UI._renderAnecdotesView(panel, {
      items: [
        { title: 'שלום פנימי בעולם סוער', category: 'Songwriting', scope: 'album', body: 'תוכן על האלבום' },
        { title: 'כתיבה אישית', category: 'Songwriting', scope: 'artist', body: 'תוכן על האמן' },
        { title: 'החיבור המפתיע עם תמיר מוסקט', category: 'Studio Craft', scope: 'album', body: 'תוכן אולפן' },
        { title: 'שיחות שלום', category: 'Album Notes', scope: 'album', body: 'האלבום התשיעי' },
        { title: 'Midnight Tape Sessions', category: 'Studio Craft', scope: 'album', body: 'Album story body' },
        { title: 'מחווה ליהונתן גפן', category: 'Songwriting', scope: 'track', body: 'תוכן על השיר' }
      ]
    });
    const grid = panel.children.find((c) => c.className === 'anecdotes-grid');
    assert.ok(grid);
    const cardTitles = grid.children.map((card) => card.children.find((n) => n.className === 'trivia-card-title').textContent);
    assert.deepEqual(cardTitles, [
      'שלום פנימי בעולם סוער • כתיבת האלבום',
      'כתיבה אישית • כתיבה ויצירה',
      'החיבור המפתיע עם תמיר מוסקט • האלבום • קסם אולפן',
      'שיחות שלום • על האלבום',
      'Midnight Tape Sessions • Album • Studio Craft',
      'מחווה ליהונתן גפן • כתיבת השיר'
    ]);
  } finally {
    if (prevDoc === undefined) delete global.document;
    else global.document = prevDoc;
  }
});

test('Gemini rich-model timeout fallback: degrades down chain on timeout while external abort stops immediately', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { geminiApiKey: 'test-gem', geminiModel: 'gemini-helium' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('timeout fallback::artist::album', {});

  const calledModels = [];
  const engine = new MetadataEngine({
    cache,
    logger,
    timeoutMs: 200,
    geminiTimeoutMs: 35,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const m = String(url).match(/models\/([^:]+):generateContent/);
      const modelName = m ? decodeURIComponent(m[1]) : '';
      calledModels.push(modelName);
      if (modelName === 'gemini-helium') {
        return {
          ok: false,
          status: 503,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => '{"error":{"code":503}}'
        };
      }
      if (modelName === 'gemini-3.8-flash') {
        return new Promise((_resolve, reject) => {
          if (init && init.signal) {
            init.signal.addEventListener('abort', () => {
              const err = new Error('signal is aborted without reason');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          }
        });
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: '[{"title":"Recovered"}]' }] } }]
        })
      };
    }
  });

  // 1. 503 on gemini-helium + timeout on gemini-3.8-flash -> falls back to gemini-3.5-flash-lite and succeeds
  const res = await engine._callGemini('Test rich timeout fallback', { responseMimeType: 'application/json' });
  assert.equal(res.ok, true);
  assert.equal(res.model, 'gemini-3.5-flash-lite');
  assert.deepEqual(calledModels, ['gemini-helium', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  const dec = logger.getCurrentSession().decisions.find((d) => d.scope === 'metadata.gemini' && d.decision === 'fallback_after_timeout');
  assert.ok(dec);
  assert.equal(dec.detail.fromModel, 'gemini-3.8-flash');
  assert.equal(dec.detail.toModel, 'gemini-3.5-flash-lite');

  // 2. External AbortController abort during a rich-model call must NOT trigger timeout fallback
  calledModels.length = 0;
  const externalController = new AbortController();
  const abortEngine = new MetadataEngine({
    cache,
    timeoutMs: 200,
    geminiTimeoutMs: 120,
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async (url, init) => {
      const m = String(url).match(/models\/([^:]+):generateContent/);
      const modelName = m ? decodeURIComponent(m[1]) : '';
      calledModels.push(modelName);
      setTimeout(() => externalController.abort(), 15);
      return new Promise((_resolve, reject) => {
        if (init && init.signal) {
          init.signal.addEventListener('abort', () => {
            const err = new Error('signal is aborted without reason');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        }
      });
    }
  });
  const abortedRes = await abortEngine._callGemini('Test external abort', { signal: externalController.signal });
  assert.equal(abortedRes.ok, false);
  assert.deepEqual(calledModels, ['gemini-helium']);
});









