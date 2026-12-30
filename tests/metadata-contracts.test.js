'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Config = require('../js/config.js');
const { TTLIndexedDBCache } = require('../js/cache.js');
const { MetadataEngine } = require('../js/metadata.js');
const MetadataUtils = require('../js/metadata-utils.js');

function createJsonResponse(status, body, headersObj) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: {
      get: (name) => (headersObj && headersObj[String(name).toLowerCase()]) || 'application/json',
      forEach: (cb) => {
        if (headersObj) {
          for (const [k, v] of Object.entries(headersObj)) {
            cb(v, k);
          }
        }
      }
    },
    json: async () => body
  };
}

// ============================================================================
// 1. MusicBrainz Rate-Limited Queue, Retries & Release-Group Deduplication
// ============================================================================

test('MetadataEngine: MusicBrainz queue serializes requests, retries 429/503 up to 2x, skips retry on 404, and deduplicates release-group lookups', async () => {
  const callLog = [];
  let rgQueryCount = 0;

  const engine = new MetadataEngine({
    musicBrainzMinIntervalMs: 25,
    getSettings: () => ({ demo: { enabled: false } }),
    fetchFn: async (url) => {
      const u = String(url);
      callLog.push({ url: u, at: Date.now() });

      if (u.includes('test=retry-success')) {
        const n = callLog.filter((c) => c.url === u).length;
        if (n < 3) {
          return createJsonResponse(n === 1 ? 503 : 429, { error: 'rate limited' }, { 'retry-after': '1' });
        }
        return createJsonResponse(200, { ok: true });
      }
      if (u.includes('test=not-found')) {
        return createJsonResponse(404, { error: 'not found' });
      }
      if (u.includes('test=network-throw')) {
        throw new Error('Transient socket error');
      }
      if (u.includes('test=after-throw')) {
        return createJsonResponse(200, { recovered: true });
      }
      if (u.includes('musicbrainz.org/ws/2/release-group')) {
        rgQueryCount += 1;
        return createJsonResponse(200, {
          'release-groups': [
            { id: 'single-id', 'primary-type': 'Single' },
            { id: 'album-id', 'primary-type': 'Album' }
          ]
        });
      }
      return createJsonResponse(404, {});
    }
  });

  // Concurrent queue calls are serialized and recover cleanly even if one throws
  const [retryRes, notFoundRes, throwRes, recoveredRes] = await Promise.all([
    engine._fetchMusicBrainzJson('https://musicbrainz.org/ws/2/artist/1?test=retry-success'),
    engine._fetchMusicBrainzJson('https://musicbrainz.org/ws/2/artist/2?test=not-found'),
    engine._fetchMusicBrainzJson('https://musicbrainz.org/ws/2/artist/3?test=network-throw'),
    engine._fetchMusicBrainzJson('https://musicbrainz.org/ws/2/artist/4?test=after-throw')
  ]);

  assert.equal(retryRes.ok, true);
  assert.deepEqual(retryRes.data, { ok: true });
  assert.equal(callLog.filter((c) => c.url.includes('retry-success')).length, 3);

  assert.equal(notFoundRes.ok, false);
  assert.equal(notFoundRes.status, 404);
  assert.equal(callLog.filter((c) => c.url.includes('not-found')).length, 1);

  assert.equal(throwRes.ok, false);
  assert.equal(throwRes.networkError, true);

  assert.equal(recoveredRes.ok, true);
  assert.deepEqual(recoveredRes.data, { recovered: true });

  // Concurrent release-group queries deduplicate in-flight & prefer primary-type === 'Album'
  const [rg1, rg2] = await Promise.all([
    engine._findMusicBrainzReleaseGroup('Radiohead', 'Kid A'),
    engine._findMusicBrainzReleaseGroup('Radiohead', 'Kid A')
  ]);
  const rg3 = await engine._findMusicBrainzReleaseGroup('Radiohead', 'Kid A');
  assert.equal(rgQueryCount, 1);
  assert.equal(rg1.chosen.id, 'album-id');
  assert.equal(rg2.chosen.id, 'album-id');
  assert.equal(rg3.chosen.id, 'album-id');
});

// ============================================================================
// 2. fetchAll Fault Isolation & fetchLyrics Differential TTL (7d vs 30d)
// ============================================================================

test('MetadataEngine: fetchAll isolates section rejections & callback errors and returns showcase fallback on empty identity', async () => {
  let networkCalls = 0;
  const engine = new MetadataEngine({
    getSettings: () => ({ demo: { enabled: false }, apis: { theAudioDbApiKey: '' } }),
    fetchFn: async () => {
      networkCalls += 1;
      return createJsonResponse(404, {});
    }
  });

  // Empty identity short-circuits without any external requests
  const emptyRes = await engine.fetchAll({ title: '', artist: '', album: '' });
  assert.equal(networkCalls, 0);
  assert.deepEqual(emptyRes.views, []);
  assert.equal(emptyRes.shouldFallbackToShowcase, true);

  // One section rejecting and onSection throwing must not abort other fulfilled sections
  engine.fetchLyrics = async () => { throw new Error('LRCLIB exploded'); };
  engine.fetchArtistProfile = async () => ({
    name: 'Test Band',
    bio: 'Test Band is a progressive rock quartet formed in 1995.',
    source: 'wikipedia',
    sourceLabel: 'Wikipedia'
  });
  engine.fetchCoverArt = async () => ({ url: '', source: 'none', sourceLabel: '' });
  engine.fetchAlbumDeepDive = async () => null;
  engine.fetchCredits = async () => null;
  engine.fetchAnecdotes = async () => null;
  engine.fetchRelatedMusic = async () => null;

  const sectionsSeen = [];
  const res = await engine.fetchAll(
    { title: 'Song', artist: 'Test Band', album: '' },
    {
      onSection(name) {
        sectionsSeen.push(name);
        throw new Error('Broken UI listener');
      }
    }
  );

  assert.ok(sectionsSeen.includes('artist'));
  assert.equal(res.artist.name, 'Test Band');
  assert.equal(res.lyrics.plainLyrics, '');
  assert.deepEqual(res.views.map((v) => v.id), ['artist']);
  assert.equal(res.shouldFallbackToShowcase, false);
});

test('MetadataEngine fetchLyrics: caches unsynced lyrics for 7 days, synced lyrics for 30 days, and skips placeholder tracks', async () => {
  let fakeNow = 100_000_000;
  const cache = new TTLIndexedDBCache({ indexedDB: null, nowFn: () => fakeNow });
  await cache.init();

  let lrclibHits = 0;
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(),
    fetchFn: async (url) => {
      lrclibHits += 1;
      const u = String(url);
      if (u.includes('Unsynced')) {
        return createJsonResponse(200, { plainLyrics: 'Plain line 1\nPlain line 2', syncedLyrics: '' });
      }
      return createJsonResponse(200, { syncedLyrics: '[00:02.00]Synced line' });
    }
  });

  // Placeholder artist + title skips LRCLIB completely
  const skipped = await engine.fetchLyrics({ title: 'Unknown Track', artist: 'Unknown Artist' });
  assert.equal(skipped.source, 'none');
  assert.equal(lrclibHits, 0);

  await engine.fetchLyrics({ title: 'Unsynced Song', artist: 'Band', album: 'LP', duration: 180 });
  await engine.fetchLyrics({ title: 'Synced Song', artist: 'Band', album: 'LP', duration: 180 });
  assert.equal(lrclibHits, 2);

  // Within 6 days both are served from cache
  fakeNow += 6 * 24 * 60 * 60 * 1000;
  await engine.fetchLyrics({ title: 'Unsynced Song', artist: 'Band', album: 'LP', duration: 180 });
  await engine.fetchLyrics({ title: 'Synced Song', artist: 'Band', album: 'LP', duration: 180 });
  assert.equal(lrclibHits, 2);

  // At 8 days (> 7d unsynced TTL, < 30d synced TTL), only unsynced re-fetches
  fakeNow += 2 * 24 * 60 * 60 * 1000;
  await engine.fetchLyrics({ title: 'Unsynced Song', artist: 'Band', album: 'LP', duration: 180 });
  await engine.fetchLyrics({ title: 'Synced Song', artist: 'Band', album: 'LP', duration: 180 });
  assert.equal(lrclibHits, 3);
});

test('MetadataEngine fetchLyrics: resolves Hebrew->English artist alias via Wikipedia langlinks, reuses alias cache, and rejects homonyms', async () => {
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let wikiLanglinksCalls = 0;
  let mbArtistCalls = 0;
  const lrclibQueries = [];

  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.startsWith('https://lrclib.net/api/get?')) {
        return createJsonResponse(404, { message: 'Failed to find specified track', statusCode: 404 });
      }
      if (u.startsWith('https://lrclib.net/api/search?q=')) {
        const q = decodeURIComponent(u.split('q=')[1] || '');
        lrclibQueries.push(q);
        if (q === 'אביתר בנאי מעונה לעונה' || q === 'אביתר בנאי חלל') {
          return createJsonResponse(200, []);
        }
        if (q === 'Eviatar Banai מעונה לעונה') {
          return createJsonResponse(200, [
            {
              id: 34800702,
              artistName: 'Eviatar Banai',
              trackName: 'מעונה לעונה',
              albumName: 'מעונה לעונה',
              duration: 214,
              syncedLyrics: '[00:12.00]אני סוף אני אינסוף'
            }
          ]);
        }
        if (q === 'Eviatar Banai חלל') {
          return createJsonResponse(200, [
            {
              id: 36463050,
              artistName: 'אמיר דדון',
              trackName: 'חלל',
              albumName: 'חלל',
              duration: 303,
              syncedLyrics: '[00:05.00]Wrong artist homonym'
            },
            {
              id: 13802399,
              artistName: 'Eviatar Banai',
              trackName: 'חלל',
              albumName: 'שיחות שלום',
              duration: 252,
              syncedLyrics: '[00:10.00]חלל מתוך שיחות שלום'
            }
          ]);
        }
        return createJsonResponse(200, []);
      }
      if (u.includes('he.wikipedia.org/w/api.php') && u.includes('prop=langlinks')) {
        wikiLanglinksCalls += 1;
        return createJsonResponse(200, {
          query: {
            pages: {
              '98330': {
                pageid: 98330,
                title: 'אביתר בנאי',
                langlinks: [{ lang: 'en', '*': 'Eviatar Banai' }]
              }
            }
          }
        });
      }
      if (u.includes('musicbrainz.org/ws/2/artist')) {
        mbArtistCalls += 1;
        return createJsonResponse(200, { artists: [] });
      }
      return createJsonResponse(404, {});
    }
  });

  const track1 = await engine.fetchLyrics({
    title: 'מעונה לעונה',
    artist: 'אביתר בנאי',
    album: 'שיחות שלום',
    duration: 214
  });
  assert.equal(track1.synced, true);
  assert.equal(track1.source, 'lrclib');
  assert.equal(track1.lines[0].text, 'אני סוף אני אינסוף');
  assert.equal(wikiLanglinksCalls, 1);
  assert.equal(mbArtistCalls, 0);

  const track2 = await engine.fetchLyrics({
    title: 'חלל',
    artist: 'אביתר בנאי',
    album: 'שיחות שלום',
    duration: 252
  });
  assert.equal(track2.synced, true);
  assert.equal(track2.lines[0].text, 'חלל מתוך שיחות שלום');
  assert.equal(wikiLanglinksCalls, 1, 'Second track by same artist must reuse cached alias');
  assert.deepEqual(lrclibQueries, [
    'אביתר בנאי מעונה לעונה',
    'Eviatar Banai מעונה לעונה',
    'אביתר בנאי חלל',
    'Eviatar Banai חלל'
  ]);
});

test('MetadataEngine fetchLyrics: falls back to MusicBrainz artist aliases/sort-name when Wikipedia langlinks miss', async () => {
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let mbArtistCalls = 0;
  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.startsWith('https://lrclib.net/api/get?')) {
        return createJsonResponse(404, {});
      }
      if (u.startsWith('https://lrclib.net/api/search?q=')) {
        const q = decodeURIComponent(u.split('q=')[1] || '');
        if (q === 'Eviatar Banai מעונה לעונה') {
          return createJsonResponse(200, [
            {
              id: 34800702,
              artistName: 'Eviatar Banai',
              trackName: 'מעונה לעונה',
              albumName: 'שיחות שלום',
              duration: 214,
              syncedLyrics: '[00:03.00]Resolved via MB alias'
            }
          ]);
        }
        return createJsonResponse(200, []);
      }
      if (u.includes('he.wikipedia.org/w/api.php') && u.includes('prop=langlinks')) {
        return createJsonResponse(200, { query: { pages: { '-1': { missing: '' } } } });
      }
      if (u.includes('musicbrainz.org/ws/2/artist')) {
        mbArtistCalls += 1;
        return createJsonResponse(200, {
          artists: [
            {
              id: 'f0bdaa19-6f9f-42f3-b392-7782b24725b5',
              name: 'אביתר בנאי',
              'sort-name': 'Banai, Eviatar',
              score: 100,
              aliases: [{ name: 'Eviatar Banai', primary: true }]
            }
          ]
        });
      }
      return createJsonResponse(404, {});
    }
  });

  const res = await engine.fetchLyrics({
    title: 'מעונה לעונה',
    artist: 'אביתר בנאי',
    album: 'שיחות שלום',
    duration: 214
  });
  assert.equal(mbArtistCalls, 1);
  assert.equal(res.synced, true);
  assert.equal(res.lines[0].text, 'Resolved via MB alias');
});

test('MetadataEngine fetchLyrics: Option A strict rejects homonyms when no alias resolves and caches not-found for 1 day', async () => {
  let fakeNow = 500_000_000;
  const cache = new TTLIndexedDBCache({ indexedDB: null, nowFn: () => fakeNow });
  await cache.init();

  let lrclibSearchCalls = 0;
  const engine = new MetadataEngine({
    cache,
    musicBrainzMinIntervalMs: 0,
    getSettings: () => Config.loadSettings(),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.startsWith('https://lrclib.net/api/get?')) {
        return createJsonResponse(404, {});
      }
      if (u.startsWith('https://lrclib.net/api/search?q=')) {
        lrclibSearchCalls += 1;
        // Return a wrong-artist homonym even though artist does not match
        return createJsonResponse(200, [
          {
            id: 999,
            artistName: 'אמיר דדון',
            trackName: 'חלל',
            albumName: 'חלל',
            duration: 252,
            syncedLyrics: '[00:01.00]Wrong artist lyrics'
          }
        ]);
      }
      if (u.includes('he.wikipedia.org/w/api.php')) {
        return createJsonResponse(200, { query: { pages: { '-1': { missing: '' } } } });
      }
      if (u.includes('musicbrainz.org/ws/2/artist')) {
        return createJsonResponse(200, { artists: [] });
      }
      return createJsonResponse(404, {});
    }
  });

  const track = { title: 'חלל', artist: 'אמן עצמאי', album: 'אלבום', duration: 252 };
  const first = await engine.fetchLyrics(track);
  assert.equal(first.source, 'none');
  assert.equal(first.lines.length, 0);
  assert.equal(lrclibSearchCalls, 1);

  // At 12 hours (< 1 day TTL), empty result is served from cache
  fakeNow += 12 * 60 * 60 * 1000;
  const cachedEmpty = await engine.fetchLyrics(track);
  assert.equal(cachedEmpty.source, 'none');
  assert.equal(lrclibSearchCalls, 1);

  // At 25 hours (> 1 day TTL), cache expires and re-fetches
  fakeNow += 13 * 60 * 60 * 1000;
  const retried = await engine.fetchLyrics(track);
  assert.equal(retried.source, 'none');
  assert.equal(lrclibSearchCalls, 2);
});

// ============================================================================
// 3. MetadataUtils Guarantees
// ============================================================================

test('MetadataUtils: resolveBluosBaseUrl, CAA/iTunes image helpers, obsolete cache pruning, filterRelatedEntries, and sanitizeStoryTextLanguage', () => {
  // resolveBluosBaseUrl
  assert.equal(
    MetadataUtils.resolveBluosBaseUrl({ baseUrl: 'http://192.168.1.9:11000/' }, {}),
    'http://192.168.1.9:11000'
  );
  assert.equal(
    MetadataUtils.resolveBluosBaseUrl({}, { bluos: { ip: '192.168.1.25', port: 11001 } }),
    'http://192.168.1.25:11001'
  );
  assert.equal(
    MetadataUtils.resolveBluosBaseUrl({}, { bluos: { hostname: 'nad.local', port: 99999 } }),
    'http://nad.local:11000'
  );
  assert.equal(
    MetadataUtils.resolveBluosBaseUrl({}, { bluos: { hostname: 'https://player.local:8443/' } }),
    'https://player.local:8443'
  );

  // Cover Art Archive & iTunes artwork helpers
  assert.equal(
    MetadataUtils.buildCoverArtArchiveImageUrl('rel-123', 456789, 250),
    'https://coverartarchive.org/release/rel-123/456789-250.jpg'
  );
  assert.equal(MetadataUtils.buildCoverArtArchiveImageUrl('', 456789), '');
  assert.equal(
    MetadataUtils.upgradeItunesArtworkUrl('http://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/100x100bb.jpg', 300),
    'https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/300x300bb.jpg'
  );
  assert.equal(MetadataUtils.isObsoleteCacheKey('related:lastfm:raw:v2::a::t'), true);
  assert.equal(MetadataUtils.isObsoleteCacheKey('related:listenbrainz:raw:v1::a::t'), false);
  assert.ok(MetadataUtils.CACHE_VERSIONS.lyrics >= 3);
  assert.equal(MetadataUtils.isObsoleteCacheKey('lyrics:v2::a::b::c'), true);
  assert.equal(MetadataUtils.isObsoleteCacheKey('lyrics:v3::a::b::c'), false);
  assert.equal(MetadataUtils.isObsoleteCacheKey('lyrics:artist:alias:v1::a::::'), false);

  // filterRelatedEntries strips current/featured artist, deduplicates, caps at 6, and enforces 1 track per artist
  const filtered = MetadataUtils.filterRelatedEntries(
    [
      { name: 'Radiohead' },
      { name: 'The Cure' },
      { name: 'Cure' },
      { name: 'Björk' },
      { name: 'Bjork' },
      { name: 'A3' },
      { name: 'A4' },
      { name: 'A5' },
      { name: 'A6' },
      { name: 'A7' }
    ],
    [
      { title: 'Self Song', artist: 'Radiohead feat. Guest' },
      { title: 'Song One', artist: 'Portishead' },
      { title: 'Song Two', artist: 'Portishead' },
      { title: 'T2', artist: 'B2' },
      { title: 'T3', artist: 'B3' },
      { title: 'T4', artist: 'B4' },
      { title: 'T5', artist: 'B5' },
      { title: 'T6', artist: 'B6' },
      { title: 'T7', artist: 'B7' }
    ],
    'Radiohead'
  );
  assert.equal(filtered.artists.length, 6);
  assert.deepEqual(filtered.artists.map((a) => a.name), ['The Cure', 'Björk', 'A3', 'A4', 'A5', 'A6']);
  assert.equal(filtered.tracks.length, 6);
  assert.deepEqual(filtered.tracks.map((t) => t.artist), ['Portishead', 'B2', 'B3', 'B4', 'B5', 'B6']);

  // sanitizeStoryTextLanguage strips foreign-script glosses cleanly
  assert.equal(
    MetadataUtils.sanitizeStoryTextLanguage('האלבום הוקלט (Recorded in Tel Aviv) באולפן.', true),
    'האלבום הוקלט באולפן.'
  );
  assert.equal(
    MetadataUtils.sanitizeStoryTextLanguage('Recorded in London (לונדון) in 1997.', false),
    'Recorded in London in 1997.'
  );
});

// ============================================================================
// 4. Airable Live Radio Protections & Hardened Validators
// ============================================================================

test('MetadataEngine fetchLyrics: requires non-placeholder title AND artist, forces unsynced on live radio without poisoning cache', async () => {
  const cache = new TTLIndexedDBCache({ forceMemory: true });
  let lrclibCalls = 0;

  const engine = new MetadataEngine({
    cache,
    getSettings: () => ({ demo: { enabled: false }, cache: { standardTtlDays: 30, unsyncedLyricsTtlDays: 7 } }),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('lrclib.net')) {
        lrclibCalls += 1;
        return createJsonResponse(200, {
          trackName: 'Call It What You Want',
          artistName: 'Fat Dog',
          syncedLyrics: '[00:05.00] First line\n[00:10.00] Second line',
          plainLyrics: 'First line\nSecond line'
        });
      }
      return createJsonResponse(404, {});
    }
  });

  // 1. Station-only Hebrew radio title with empty artist -> zero LRCLIB calls
  const emptyArtist = await engine.fetchLyrics({ title: 'גלגלצ', artist: '' });
  assert.equal(emptyArtist.source, 'none');
  assert.equal(lrclibCalls, 0);

  // 2. Placeholder artist with real title -> zero LRCLIB calls
  const placeholderArtist = await engine.fetchLyrics({ title: 'Some Song', artist: 'Unknown Artist' });
  assert.equal(placeholderArtist.source, 'none');
  assert.equal(lrclibCalls, 0);

  // 3. Airable live radio track (duration 0) returns unsynced plain lyrics
  const radioRes = await engine.fetchLyrics({
    title: 'Call It What You Want',
    artist: 'Fat Dog',
    album: '',
    duration: 0,
    isLiveRadio: true,
    radioHasTrack: true
  });
  assert.equal(lrclibCalls, 1);
  assert.equal(radioRes.source, 'lrclib');
  assert.equal(radioRes.synced, false);
  assert.equal(radioRes.lines.length, 0);
  assert.ok(radioRes.plainLyrics.includes('First line'));

  // 4. Subsequent direct streaming service lookup hits cache and gets full synced lyrics intact
  const directRes = await engine.fetchLyrics({
    title: 'Call It What You Want',
    artist: 'Fat Dog',
    album: '',
    duration: 210,
    isLiveRadio: false
  });
  assert.equal(lrclibCalls, 1);
  assert.equal(directRes.synced, true);
  assert.equal(directRes.lines.length, 2);
});

test('MetadataUtils.isValidArtistWikipediaSummary: rejects song, single, album, and radio station articles', () => {
  assert.equal(MetadataUtils.isValidArtistWikipediaSummary({
    title: 'Call It What You Want (Fat Dog song)',
    description: '2026 single by Fat Dog',
    extract: 'Call It What You Want is a song by the English band Fat Dog.'
  }), false);

  assert.equal(MetadataUtils.isValidArtistWikipediaSummary({
    title: 'Take It on the Run',
    description: '1981 single by REO Speedwagon',
    extract: 'Take It on the Run is a power ballad single by the American rock band REO Speedwagon.'
  }), false);

  assert.equal(MetadataUtils.isValidArtistWikipediaSummary({
    title: 'WXPN',
    description: 'Public radio station in Philadelphia',
    extract: 'WXPN is a public radio station licensed to Philadelphia, Pennsylvania.'
  }), false);

  assert.equal(MetadataUtils.isValidArtistWikipediaSummary({
    title: 'Fat Dog (band)',
    description: 'English rock band',
    extract: 'Fat Dog are an English band formed in London.'
  }), true);

  assert.equal(MetadataUtils.isValidArtistWikipediaSummary({
    title: 'REO Speedwagon',
    description: 'American rock band',
    extract: 'REO Speedwagon is an American rock band from Champaign, Illinois.'
  }), true);

  assert.equal(MetadataUtils.isValidArtistWikipediaSummary({
    title: 'ברי סחרוף',
    description: 'זמר ויוצר ישראלי',
    extract: 'ברי סחרוף הוא זמר, מוזיקאי ומלחין ישראלי.'
  }), true);
});

test('MetadataEngine fetchRelatedMusic: rejects mismatched ListenBrainz fuzzy artist lookup', async () => {
  const lbCalls = [];
  const engine = new MetadataEngine({
    getSettings: () => ({
      demo: { enabled: false },
      apis: { listenbrainzToken: 'tok-123', geminiApiKey: '' }
    }),
    fetchFn: async (url) => {
      const u = String(url);
      lbCalls.push(u);
      if (u.includes('acr-lookup')) {
        return createJsonResponse(200, []);
      }
      if (u.includes('/1/metadata/lookup/')) {
        return createJsonResponse(200, {
          artist_credit_name: 'Fat',
          artist_mbids: ['41638001-56a5-4f62-85a1-261c3b89d365'],
          recording_mbid: '8c1dbe12-2f93-48e3-ada6-97f4cb306d59',
          recording_name: 'Dog'
        });
      }
      if (u.includes('musicbrainz.org/ws/2/artist')) {
        return createJsonResponse(200, { artists: [] });
      }
      return createJsonResponse(404, {});
    }
  });

  const res = await engine.fetchRelatedMusic({
    title: 'Call It What You Want',
    artist: 'Fat Dog'
  });
  assert.equal(res, null);
  assert.equal(lbCalls.some((u) => u.includes('similar-artists')), false);
  assert.equal(lbCalls.some((u) => u.includes('similar-recordings')), false);
});

test('MetadataEngine fetchAll: short-circuits station-only radio with zero metadata API calls', async () => {
  const calls = [];
  const engine = new MetadataEngine({
    getSettings: () => ({ demo: { enabled: false } }),
    fetchFn: async (url) => {
      calls.push(String(url));
      return createJsonResponse(404, {});
    }
  });

  const res = await engine.fetchAll({
    title: 'גלגלצ',
    artist: '',
    album: '',
    station: 'גלגלצ',
    service: 'Radio',
    streamUrl: 'Airable:radio:https://7818664144.airable.io/radio/station/5769765987992287',
    image: 'http://static.airable.io/69/88/637180.png',
    isLiveRadio: true,
    radioHasTrack: false,
    totlen: 0
  });
  assert.equal(calls.length, 0);
  assert.equal(res.isStationOnlyRadio, true);
  assert.equal(res.shouldFallbackToShowcase, true);
  assert.equal(res.coverArt.url, 'http://static.airable.io/69/88/637180.png');
});

test('MetadataEngine: radioGeminiSettleDelayMs delays Gemini on live radio and cancels cleanly on abort', async () => {
  let geminiCalls = 0;
  const engine = new MetadataEngine({
    geminiSettleDelayMs: 0,
    radioGeminiSettleDelayMs: 80,
    getSettings: () => ({
      demo: { enabled: false },
      apis: { geminiApiKey: 'key-123', geminiModel: 'gemini-3.5-flash-lite' }
    }),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('generativelanguage.googleapis.com')) {
        geminiCalls += 1;
        return createJsonResponse(200, {
          candidates: [{ content: { parts: [{ text: '{"artists":[],"tracks":[]}' }] } }]
        });
      }
      if (u.includes('acr-lookup') || u.includes('musicbrainz.org')) {
        return createJsonResponse(200, { artists: [] });
      }
      return createJsonResponse(404, {});
    }
  });

  const ac = new AbortController();
  engine._markTrackStartForGemini(ac.signal, engine.radioGeminiSettleDelayMs);
  const abortedPromise = engine._callGemini('test prompt', { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 15));
  ac.abort();
  const abortedRes = await abortedPromise;
  assert.equal(abortedRes.aborted, true);
  assert.equal(geminiCalls, 0);

  // Non-radio signal still honors geminiSettleDelayMs: 0 immediately
  const directAc = new AbortController();
  engine._markTrackStartForGemini(directAc.signal);
  const directRes = await engine._callGemini('test prompt', { signal: directAc.signal });
  assert.equal(directRes.ok, true);
  assert.equal(geminiCalls, 1);
});

test('Artist identity matching & primary-artist fallback: rejects Robert Eibach for David Guetta / Sia and resolves David Guetta', async () => {
  // 1. doesWikipediaSummaryMatchArtist
  assert.equal(MetadataUtils.doesWikipediaSummaryMatchArtist({
    title: 'Robert Eibach',
    extract: 'Robert Eibach is an American producer and DJ who remixed tracks.'
  }, 'David Guetta / Sia'), false);
  assert.equal(MetadataUtils.doesWikipediaSummaryMatchArtist({
    title: 'David Guetta',
    extract: 'Pierre David Guetta is a French DJ and record producer.'
  }, 'David Guetta / Sia'), true);
  assert.equal(MetadataUtils.doesWikipediaSummaryMatchArtist({
    title: 'Sia (musician)',
    extract: 'Sia Kate Isobelle Furler is an Australian singer.'
  }, 'David Guetta / Sia'), true);
  assert.equal(MetadataUtils.doesWikipediaSummaryMatchArtist({
    title: 'Sia Furler',
    extract: 'Sia Kate Isobelle Furler is an Australian singer.'
  }, 'Sia'), true);
  assert.equal(MetadataUtils.doesWikipediaSummaryMatchArtist({
    title: 'Stefani Germanotta',
    extract: 'Stefani Joanne Angelina Germanotta, known professionally as Lady Gaga, is an American singer.'
  }, 'Lady Gaga'), true);
  assert.equal(MetadataUtils.doesWikipediaSummaryMatchArtist({
    title: 'ברי סחרוף',
    extract: 'ברי סחרוף הוא זמר ומוזיקאי ישראלי.'
  }, 'ברי סחרוף'), true);

  // 2. extractPrimaryArtist
  assert.equal(MetadataUtils.extractPrimaryArtist('David Guetta / Sia'), 'David Guetta');
  assert.equal(MetadataUtils.extractPrimaryArtist('David Guetta/Sia'), 'David Guetta');
  assert.equal(MetadataUtils.extractPrimaryArtist('Daft Punk feat. Pharrell Williams'), 'Daft Punk');
  assert.equal(MetadataUtils.extractPrimaryArtist('AC/DC'), '');
  assert.equal(MetadataUtils.extractPrimaryArtist('Radiohead'), '');

  // 3. fetchArtistProfile end-to-end: rejects Robert Eibach and falls back to David Guetta
  const cache = new TTLIndexedDBCache({ forceMemory: true });
  const tadbQueries = [];
  const engine = new MetadataEngine({
    cache,
    getSettings: () => ({ demo: { enabled: false }, apis: { theAudioDbApiKey: '123' } }),
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('theaudiodb.com')) {
        tadbQueries.push(decodeURIComponent(u.split('s=')[1] || ''));
        if (u.includes('David%20Guetta%20%2F%20Sia')) {
          return createJsonResponse(200, { artists: null });
        }
        if (u.includes('David%20Guetta')) {
          return createJsonResponse(200, {
            artists: [{
              strArtist: 'David Guetta',
              strBiographyEN: 'Pierre David Guetta is a French DJ, record producer, and songwriter who rose to international prominence in the 2000s.'
            }]
          });
        }
        if (u.includes('Simon%20%26%20Garfunkel')) {
          return createJsonResponse(200, {
            artists: [{
              strArtist: 'Simon & Garfunkel',
              strBiographyEN: 'Simon & Garfunkel were an American folk rock duo consisting of singer-songwriter Paul Simon and singer Art Garfunkel.'
            }]
          });
        }
        return createJsonResponse(200, { artists: null });
      }
      if (u.includes('list=search')) {
        return createJsonResponse(200, {
          query: {
            search: [
              { title: 'Flames (David Guetta and Sia song)' },
              { title: 'Robert Eibach' }
            ]
          }
        });
      }
      if (u.includes('page/summary/Robert_Eibach')) {
        return createJsonResponse(200, {
          title: 'Robert Eibach',
          description: 'American producer & DJ',
          extract: 'Robert Eibach is an American producer and DJ.'
        });
      }
      return createJsonResponse(404, {});
    }
  });

  const guettaProfile = await engine.fetchArtistProfile({
    title: 'Titanium',
    artist: 'David Guetta / Sia'
  });
  assert.ok(guettaProfile);
  assert.equal(guettaProfile.name, 'David Guetta');
  assert.equal(guettaProfile.source, 'theaudiodb');
  assert.deepEqual(tadbQueries, ['David Guetta / Sia', 'David Guetta']);

  // Cached under original "David Guetta / Sia" key
  const cachedGuetta = await engine.fetchArtistProfile({
    title: 'Titanium',
    artist: 'David Guetta / Sia'
  });
  assert.equal(cachedGuetta.name, 'David Guetta');
  assert.equal(tadbQueries.length, 2);

  // "Simon & Garfunkel" resolves directly without splitting
  const sgProfile = await engine.fetchArtistProfile({
    title: 'The Sound of Silence',
    artist: 'Simon & Garfunkel'
  });
  assert.equal(sgProfile.name, 'Simon & Garfunkel');
  assert.deepEqual(tadbQueries, ['David Guetta / Sia', 'David Guetta', 'Simon & Garfunkel']);
});
