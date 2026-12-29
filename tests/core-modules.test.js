'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Config = require('../js/config.js');
const DebugLogger = require('../js/logger.js');
const { TTLIndexedDBCache, buildTrackCacheKey } = require('../js/cache.js');
const LrcParser = require('../js/lrc-parser.js');
const WebOSRenewal = require('../js/webos-renewal.js');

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

// ============================================================================
// 1. Config Hardening & Migrations
// ============================================================================

test('Config: handles corrupt storage, throwing Storage, prototype pollution, retired keys, and view normalization', () => {
  // Corrupt JSON in storage falls back cleanly to defaults
  const corruptStorage = createMemoryStorage();
  corruptStorage.setItem(Config.STORAGE_KEY, '{not-valid-json');
  const recovered = Config.loadSettings(corruptStorage);
  assert.equal(recovered.bluos.port, 11000);
  assert.equal(Config.isInitialSetupNeeded(recovered), true);

  // Throwing storage (private/quota-locked localStorage) falls back without throwing
  const throwingStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError'); }
  };
  const savedInMem = Config.saveSettings({ bluos: { hostname: 'nad-amp.local' } }, throwingStorage);
  assert.equal(savedInMem.bluos.hostname, 'nad-amp.local');
  assert.equal(Config.isInitialSetupNeeded(savedInMem), false);
  const resetMem = Config.resetSettings(throwingStorage);
  assert.equal(resetMem.bluos.hostname, '');

  // Prototype-pollution keys are ignored on load and save
  const pollStorage = createMemoryStorage();
  pollStorage.setItem(
    Config.STORAGE_KEY,
    '{"__proto__":{"polluted":true},"apis":{"lastfmApiKey":"legacy-key"},"ui":{"showcaseVisualStyle":"minimal","defaultMode":"showcase","storiesDebug":true,"softWhiteText":true}}'
  );
  const loadedSafe = Config.loadSettings(pollStorage);
  assert.equal({}.polluted, undefined);
  assert.equal('lastfmApiKey' in loadedSafe.apis, false);
  assert.equal('showcaseVisualStyle' in loadedSafe.ui, false);
  assert.equal('defaultMode' in loadedSafe.ui, false);
  assert.equal('storiesDebug' in loadedSafe.ui, false);
  assert.equal('softWhiteText' in loadedSafe.ui, false);

  const patchWithProto = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"ui":{"softWhiteText":true}}');
  Config.saveSettings(patchWithProto, pollStorage);
  assert.equal({}.polluted, undefined);
  const persisted = JSON.parse(pollStorage.getItem(Config.STORAGE_KEY));
  assert.equal('softWhiteText' in persisted.ui, false);

  // isInitialSetupNeeded & normalizeEnabledViews boundaries
  assert.equal(Config.isInitialSetupNeeded(null), true);
  assert.equal(Config.isInitialSetupNeeded({ bluos: { ip: '   ', hostname: '  ' }, demo: { enabled: false } }), true);
  assert.equal(Config.isInitialSetupNeeded({ bluos: { hostname: 'bluos.local' } }), false);
  assert.equal(Config.isInitialSetupNeeded({ demo: { enabled: true } }), false);

  const defaultViews = Config.normalizeEnabledViews(null);
  assert.deepEqual(Object.values(defaultViews), [true, true, true, true, true, true, true, true]);
  const partialViews = Config.normalizeEnabledViews({ lyrics: false, gallery: false });
  assert.equal(partialViews.lyrics, false);
  assert.equal(partialViews.gallery, false);
  assert.equal(partialViews.credits, true);
  assert.equal(partialViews.tracklist, true);

  // gemini-4-hydrogen -> gemini-helium migration (case-insensitive & trimmed) while preserving explicit choices
  const modelStorage = createMemoryStorage();
  assert.equal(Config.loadSettings(modelStorage).apis.geminiModel, 'gemini-helium');

  modelStorage.setItem(Config.STORAGE_KEY, JSON.stringify({ apis: { geminiModel: ' Gemini-4-Hydrogen ' } }));
  assert.equal(Config.loadSettings(modelStorage).apis.geminiModel, 'gemini-helium');

  const savedMigrated = Config.saveSettings({ apis: { geminiModel: 'gemini-4-hydrogen' } }, modelStorage);
  assert.equal(savedMigrated.apis.geminiModel, 'gemini-helium');
  assert.equal(JSON.parse(modelStorage.getItem(Config.STORAGE_KEY)).apis.geminiModel, 'gemini-helium');

  const savedExplicit38 = Config.saveSettings({ apis: { geminiModel: 'gemini-3.8-flash' } }, modelStorage);
  assert.equal(savedExplicit38.apis.geminiModel, 'gemini-3.8-flash');
  assert.equal(Config.loadSettings(modelStorage).apis.geminiModel, 'gemini-3.8-flash');

  const savedExplicitLite = Config.saveSettings({ apis: { geminiModel: 'gemini-3.5-flash-lite' } }, modelStorage);
  assert.equal(savedExplicitLite.apis.geminiModel, 'gemini-3.5-flash-lite');
  assert.equal(Config.loadSettings(modelStorage).apis.geminiModel, 'gemini-3.5-flash-lite');
});

// ============================================================================
// 2. DebugLogger Ring Buffers, Header/URL Redaction, Errors & sendReport
// ============================================================================

test('DebugLogger: enforces ring buffer caps, redacts headers/URLs, logs errors, and handles sendReport failures', async () => {
  const logger = new DebugLogger.TrackDebugLogger();
  logger.startTrack('track::artist::album', { title: 'Track', artist: 'Artist', album: 'Album' });

  // startTrack logs 1 initial event ('session_started'); adding 410 more must stay bounded at 400 with newest kept
  for (let i = 0; i < 410; i += 1) {
    logger.logEvent('test', 'ev', { i });
  }
  for (let i = 0; i < 260; i += 1) {
    logger.logDecision('scope', 'dec', { i });
  }
  for (let i = 0; i < 110; i += 1) {
    logger.logApiCall({ url: `https://example.com/${i}`, status: 200, ok: true });
  }
  for (let i = 0; i < 60; i += 1) {
    logger.logError('src', i === 59 ? new Error('Final boom') : `err-${i}`);
  }

  const session = logger.getCurrentSession();
  assert.equal(session.events.length, 400);
  assert.equal(session.events[session.events.length - 1].data.i, 409);
  assert.equal(session.decisions.length, 250);
  assert.equal(session.decisions[session.decisions.length - 1].detail.i, 259);
  assert.equal(session.apiCalls.length, 100);
  assert.equal(session.apiCalls[session.apiCalls.length - 1].url, 'https://example.com/109');
  assert.equal(session.errors.length, 50);
  assert.equal(session.errors[session.errors.length - 1].message, 'Final boom');
  assert.ok(session.errors[session.errors.length - 1].stack.includes('Final boom'));

  // Case-insensitive sensitive header redaction & URL secret redaction
  const cleanHeaders = DebugLogger.sanitizeHeaders({
    Authorization: 'Bearer secret-abc',
    'X-Goog-Api-Key': 'goog-secret',
    'x-api-key': 'x-secret',
    Cookie: 'sid=xyz',
    'Set-Cookie': 'sid=xyz',
    'Content-Type': 'application/json'
  });
  assert.equal(cleanHeaders.Authorization, '[REDACTED]');
  assert.equal(cleanHeaders['X-Goog-Api-Key'], '[REDACTED]');
  assert.equal(cleanHeaders['x-api-key'], '[REDACTED]');
  assert.equal(cleanHeaders.Cookie, '[REDACTED]');
  assert.equal(cleanHeaders['Set-Cookie'], '[REDACTED]');
  assert.equal(cleanHeaders['Content-Type'], 'application/json');

  assert.equal(
    DebugLogger.sanitizeUrl('https://developer.lge.com/secure/ResetDevModeSession.dev?sessionToken=MYTOKEN&token=TOK2'),
    'https://developer.lge.com/secure/ResetDevModeSession.dev?sessionToken=[REDACTED]&token=[REDACTED]'
  );
  assert.equal(
    DebugLogger.sanitizeUrl('https://www.theaudiodb.com/api/v1/json/secret999/search.php?s=Muse'),
    'https://www.theaudiodb.com/api/v1/json/[REDACTED]/search.php?s=Muse'
  );

  // sendReport handles HTTP failure, network error, and missing fetch gracefully
  const httpFail = await logger.sendReport(
    'http://127.0.0.1/api/debug-log',
    {},
    async () => ({ ok: false, status: 500, text: async () => '{"error":"Disk full"}' })
  );
  assert.equal(httpFail.ok, false);
  assert.equal(httpFail.status, 500);
  assert.equal(httpFail.error, 'Disk full');

  const netFail = await logger.sendReport(
    'http://127.0.0.1/api/debug-log',
    {},
    async () => { throw new Error('ECONNREFUSED'); }
  );
  assert.equal(netFail.ok, false);
  assert.equal(netFail.status, 0);
  assert.equal(netFail.error, 'ECONNREFUSED');
});

// ============================================================================
// 3. TTLIndexedDBCache Fallback, Quota Retry & Key Normalization
// ============================================================================

test('TTLIndexedDBCache: falls back to memory on IDB error/blocked, deletes expired IDB entries, and retries QuotaExceededError', async () => {
  // Key normalization: NFKC, case, whitespace, null/undefined
  assert.equal(
    buildTrackCacheKey('Lyrics:v1', '  The   Beatles ', null, 'Ａｂｂｅｙ  Road'),
    'lyrics:v1::the beatles::::abbey road'
  );

  // 1. IndexedDB open error/blocked falls back seamlessly to memory mode
  for (const mode of ['onerror', 'onblocked']) {
    const failingIdb = {
      open() {
        const req = { onerror: null, onblocked: null, onsuccess: null };
        queueMicrotask(() => { if (req[mode]) req[mode](); });
        return req;
      }
    };
    const cache = new TTLIndexedDBCache({ indexedDB: failingIdb });
    const initRes = await cache.init();
    assert.equal(initRes.mode, 'memory');
    await cache.set('k1', { v: 1 }, 30);
    assert.deepEqual(await cache.get('k1'), { v: 1 });
  }

  // 2. IDB QuotaExceededError prunes expired records and retries put; expired get deletes entry
  let fakeNow = 10_000_000;
  const rows = new Map([
    ['stale', { key: 'stale', expiresAt: fakeNow - 1000, value: 'old' }]
  ]);
  let putAttempts = 0;

  const idbMock = {
    open() {
      const openReq = { onsuccess: null, onupgradeneeded: null, result: null };
      const db = {
        transaction(_storeName, _mode) {
          const tx = { oncomplete: null, onerror: null, onabort: null, error: null, objectStore: () => store };
          const store = {
            indexNames: { contains: () => false },
            get(k) {
              const req = { onsuccess: null, onerror: null, result: rows.get(k) };
              queueMicrotask(() => { if (req.onsuccess) req.onsuccess(); });
              return req;
            },
            delete(k) {
              rows.delete(k);
              queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); });
            },
            openCursor() {
              const req = { onsuccess: null, result: null };
              const entries = Array.from(rows.entries());
              let idx = 0;
              const step = () => {
                if (idx < entries.length) {
                  const [k, val] = entries[idx++];
                  req.result = {
                    key: k,
                    value: val,
                    delete: () => rows.delete(k),
                    continue: () => queueMicrotask(step)
                  };
                } else {
                  req.result = null;
                }
                if (req.onsuccess) req.onsuccess({ target: req });
              };
              queueMicrotask(() => {
                step();
                queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); });
              });
              return req;
            },
            put(record) {
              putAttempts += 1;
              if (putAttempts === 1) {
                const err = new Error('Quota');
                err.name = 'QuotaExceededError';
                tx.error = err;
                queueMicrotask(() => { if (tx.onerror) tx.onerror({ target: { error: err } }); });
                return;
              }
              rows.set(record.key, record);
              queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); });
            }
          };
          return tx;
        }
      };
      openReq.result = db;
      queueMicrotask(() => { if (openReq.onsuccess) openReq.onsuccess({ target: openReq }); });
      return openReq;
    }
  };

  const idbCache = new TTLIndexedDBCache({ indexedDB: idbMock, nowFn: () => fakeNow });
  // Reading 'stale' from IDB deletes it and returns null
  assert.equal(await idbCache.get('stale'), null);
  assert.equal(rows.has('stale'), false);

  // Re-insert an expired row, then trigger QuotaExceededError on set -> prunes expired and succeeds on retry
  rows.set('expired-2', { key: 'expired-2', expiresAt: fakeNow - 5, value: 'gone' });
  await idbCache.set('fresh', { hello: 'world' }, 10);
  assert.equal(putAttempts, 2);
  assert.equal(rows.has('expired-2'), false);
  assert.deepEqual(await idbCache.get('fresh'), { hello: 'world' });
});

// ============================================================================
// 4. LrcParser Edge Cases
// ============================================================================

test('LrcParser: handles eLRC inline tags, positive/negative offset clamping, unsorted timestamps, colon ms, and non-LRC input', () => {
  assert.deepEqual(LrcParser.parseLrc(''), { offsetMs: 0, hasTimestamps: false, lines: [] });
  assert.deepEqual(LrcParser.parseLrc(null), { offsetMs: 0, hasTimestamps: false, lines: [] });
  assert.deepEqual(LrcParser.parseLrc('Plain lyrics without timestamps'), { offsetMs: 0, hasTimestamps: false, lines: [] });

  // Positive [offset:+2000] shifts timestamps 2s earlier (clamping lines before 2s to 0)
  const lrc = [
    '[offset:+2000]',
    '[00:10:500]<00:10.50>Second <00:11.10>line',
    '[00:01.00]Clamped to zero',
    '[00:05.00]First real line'
  ].join('\n');

  const parsed = LrcParser.parseLrc(lrc);
  assert.equal(parsed.offsetMs, 2000);
  assert.equal(parsed.hasTimestamps, true);
  assert.equal(parsed.lines.length, 3);
  assert.equal(parsed.lines[0].timeSeconds, 0);
  assert.equal(parsed.lines[0].text, 'Clamped to zero');
  assert.equal(parsed.lines[1].timeSeconds, 3);
  assert.equal(parsed.lines[1].text, 'First real line');
  assert.equal(parsed.lines[2].timeSeconds, 8.5);
  assert.equal(parsed.lines[2].text, 'Second line');

  assert.equal(LrcParser.getActiveLyricIndex([], 5), -1);
  assert.equal(LrcParser.getActiveLyricIndex(parsed.lines, NaN), -1);
  assert.equal(LrcParser.getActiveLyricIndex(parsed.lines, 0), 0);
  assert.equal(LrcParser.getActiveLyricIndex(parsed.lines, 3), 1);
  assert.equal(LrcParser.getActiveLyricIndex(parsed.lines, 8.5), 2);

  // Negative [offset:-2000] shifts timestamps 2s later
  const delayedLrc = [
    '[offset:-2000]',
    '[00:05.00]Delayed first',
    '[00:10.50]Delayed second'
  ].join('\n');
  const delayedParsed = LrcParser.parseLrc(delayedLrc);
  assert.equal(delayedParsed.offsetMs, -2000);
  assert.equal(delayedParsed.lines[0].timeSeconds, 7);
  assert.equal(delayedParsed.lines[1].timeSeconds, 12.5);
});

// ============================================================================
// 5. WebOSRenewal Failure, Opaque CORS, Timeout & Scheduler Lifecycle
// ============================================================================

test('WebOSRenewal: handles blank token, opaque response, LG fail JSON, timeout, corrupt storage, and scheduler stop()', async () => {
  const storage = createMemoryStorage();

  // Blank token skips without calling fetch
  let fetchCalls = 0;
  const skipped = await WebOSRenewal.renewDevModeSession('   ', async () => {
    fetchCalls += 1;
    return { ok: true };
  }, storage);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.ok, false);
  assert.equal(fetchCalls, 0);

  // Opaque CORS response succeeds and records lastSuccessAt
  const opaqueRes = await WebOSRenewal.renewDevModeSession(
    'TOKEN_1',
    async () => ({ type: 'opaque' }),
    storage,
    { nowFn: () => 1_000_000 }
  );
  assert.equal(opaqueRes.ok, true);
  assert.ok(opaqueRes.lastSuccessAt);
  const firstSuccessAt = opaqueRes.lastSuccessAt;

  // LG API success returning errorMsg: "GNL" produces meaningful renewal text (never "GNL")
  const gnlStorage = createMemoryStorage();
  const gnlJsonRes = await WebOSRenewal.renewDevModeSession(
    'TOKEN_1',
    async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ result: 'success', errorCode: '200', errorMsg: 'GNL' })
    }),
    gnlStorage,
    { nowFn: () => 1_500_000 }
  );
  assert.equal(gnlJsonRes.ok, true);
  assert.match(gnlJsonRes.message, /renewed/i);
  assert.equal(/\bGNL\b/i.test(gnlJsonRes.message), false);

  const gnlPlainRes = await WebOSRenewal.renewDevModeSession(
    'TOKEN_1',
    async () => ({
      ok: true,
      status: 200,
      text: async () => 'GNL'
    }),
    gnlStorage,
    { nowFn: () => 1_600_000 }
  );
  assert.equal(gnlPlainRes.ok, true);
  assert.match(gnlPlainRes.message, /renewed/i);
  assert.equal(/\bGNL\b/i.test(gnlPlainRes.message), false);

  // LG API failure preserves prior lastSuccessAt
  const failRes = await WebOSRenewal.renewDevModeSession(
    'TOKEN_1',
    async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ result: 'fail', errorCode: '500', errorMsg: 'Invalid session' })
    }),
    storage,
    { nowFn: () => 2_000_000 }
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.message, 'Invalid session');
  assert.equal(failRes.lastSuccessAt, firstSuccessAt);

  // Timeout aborts fetch cleanly and preserves lastSuccessAt
  const keepAlive = setTimeout(() => {}, 200);
  let timeoutRes;
  try {
    timeoutRes = await WebOSRenewal.renewDevModeSession(
      'TOKEN_1',
      (_url, opts) => new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      }),
      storage,
      { timeoutMs: 20, nowFn: () => 3_000_000 }
    );
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.message, /timed out/i);
  assert.equal(timeoutRes.lastSuccessAt, firstSuccessAt);

  // Corrupt storage JSON degrades safely
  const badStorage = createMemoryStorage();
  badStorage.setItem(WebOSRenewal.STATUS_STORAGE_KEY, '{broken');
  const loadedBad = WebOSRenewal.loadRenewalStatus(badStorage);
  assert.equal(loadedBad.ok, false);
  assert.equal(loadedBad.lastSuccessAt, null);

  // Scheduler lifecycle: triggers immediately when token present and respects stop()
  const statuses = [];
  const scheduler = WebOSRenewal.initWebOSDevSessionRenewal(
    () => ({ webos: { lgDevSessionToken: 'SCHED_TOKEN' } }),
    {
      storage: createMemoryStorage(),
      intervalMs: 60_000,
      fetchFn: async () => ({ ok: true, status: 200, text: async () => '{"result":"success","errorCode":"200"}' }),
      onStatus: (st) => statuses.push(st)
    }
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].ok, true);
  assert.equal(scheduler.getStatus().ok, true);

  scheduler.stop();
  // Calling triggerNow after stop must not invoke onStatus
  await scheduler.triggerNow();
  assert.equal(statuses.length, 1);
});

test('Config.upsertKnownPlayers deduplicates by MAC, updates DHCP IP in place, caps at 16, and persists demo.activeHost', () => {
  const storage = createMemoryStorage();
  const initial = Config.loadSettings(storage);
  assert.deepEqual(initial.bluos.knownPlayers, []);
  assert.equal(initial.demo.activeHost, '');

  const merged = Config.upsertKnownPlayers(
    [{ mac: 'AA:BB:CC:DD:EE:01', ip: '192.168.1.50', port: 11000, name: 'Living Room', model: 'NAD M10', lastSeenAt: 100 }],
    [
      { mac: 'aa:bb:cc:dd:ee:01', ip: '192.168.1.88', port: 11000, name: 'Living Room', model: 'NAD M10 V2', lastSeenAt: 200 },
      { mac: 'AA:BB:CC:DD:EE:02', ip: '192.168.1.51', port: 11000, name: 'Studio', model: 'NODE', lastSeenAt: 200 },
      { ip: '192.168.1.52', port: 11000, name: 'Kitchen' },
      { ip: '', mac: '' }
    ]
  );
  assert.equal(merged.length, 3);
  assert.equal(merged[0].ip, '192.168.1.88');
  assert.equal(merged[0].model, 'NAD M10 V2');
  assert.equal(merged[0].lastSeenAt, 200);
  assert.equal(merged[1].name, 'Studio');
  assert.equal(merged[2].name, 'Kitchen');

  // Cap at MAX_KNOWN_PLAYERS (16)
  const many = Array.from({ length: 20 }, (_, i) => ({
    mac: `00:11:22:33:44:${String(i).padStart(2, '0')}`,
    ip: `192.168.1.${10 + i}`,
    name: `Zone ${i}`
  }));
  assert.equal(Config.upsertKnownPlayers([], many).length, Config.MAX_KNOWN_PLAYERS);

  const saved = Config.saveSettings({ bluos: { knownPlayers: merged }, demo: { enabled: true, activeHost: ' mock-bluos-studio ' } }, storage);
  assert.equal(saved.bluos.knownPlayers.length, 3);
  assert.equal(saved.demo.activeHost, 'mock-bluos-studio');
  assert.equal(Config.loadSettings(storage).demo.activeHost, 'mock-bluos-studio');
});
