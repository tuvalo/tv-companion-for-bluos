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
