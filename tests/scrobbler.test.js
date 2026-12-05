const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Config = require('../js/config.js');
const Scrobbler = require('../js/scrobbler.js');
const {
  ListenBrainzScrobbler,
  isRadioStream,
  isEligibleForScrobble,
  computeScrobbleThresholdSec,
  buildListenPayload,
  QUEUE_STORAGE_KEY
} = Scrobbler;

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    _map: store
  };
}

function createFakeClock(startMs = 1700000000000) {
  let nowMs = startMs;
  return {
    now: () => nowMs,
    advance(ms) { nowMs += ms; },
    set(ms) { nowMs = ms; }
  };
}

function createBaseSettings(overrides = {}) {
  const apis = Object.assign({
    listenbrainzToken: 'test-lb-token-123',
    enableListenBrainzScrobble: true
  }, overrides.apis || {});
  const demo = Object.assign({ enabled: false }, overrides.demo || {});
  return { apis, demo };
}

function createTrackStatus(overrides = {}) {
  return Object.assign({
    state: 'play',
    title: 'Everything In Its Right Place',
    artist: 'Radiohead',
    album: 'Kid A',
    service: 'Qobuz',
    totlen: 200,
    secs: 0,
    streamUrl: 'qobuz:track:123'
  }, overrides);
}

function createMockFetch(responses = []) {
  const calls = [];
  let idx = 0;
  const fetchFn = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url, opts, body });
    const next = responses[idx] || { status: 200, ok: true, text: '{"status":"ok"}', headers: new Map() };
    if (idx < responses.length) {
      idx += 1;
    }
    if (next instanceof Error) {
      throw next;
    }
    const headersObj = next.headers instanceof Map ? next.headers : new Map(Object.entries(next.headers || {}));
    return {
      status: next.status !== undefined ? next.status : 200,
      ok: next.ok !== undefined ? next.ok : (next.status >= 200 && next.status < 300),
      headers: { get: (k) => headersObj.get(k) || null },
      text: async () => next.text || '{"status":"ok"}'
    };
  };
  return { fetchFn, calls };
}

const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0));

test('Scrobbler defaults off in Config and index.html loads scrobbler.js before app.js', () => {
  assert.equal(Config.DEFAULT_SETTINGS.apis.enableListenBrainzScrobble, false);
  const loaded = Config.loadSettings(createMemoryStorage());
  assert.equal(loaded.apis.enableListenBrainzScrobble, false);

  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const toggleMatch = html.match(/<input\b[^>]*id="set-listenbrainz-scrobble"[^>]*>/);
  assert.ok(toggleMatch, 'Settings HTML should include #set-listenbrainz-scrobble');
  assert.equal(/\bchecked\b/.test(toggleMatch[0]), false, 'Scrobble checkbox must default unchecked');

  const albumSessionIdx = html.indexOf('./js/album-session.js');
  const scrobblerIdx = html.indexOf('./js/scrobbler.js');
  const appIdx = html.indexOf('./js/app.js');
  assert.ok(albumSessionIdx !== -1 && scrobblerIdx !== -1 && appIdx !== -1);
  assert.ok(albumSessionIdx < scrobblerIdx && scrobblerIdx < appIdx, 'scrobbler.js must load between album-session.js and app.js');
});

test('Scrobbler gating: disabled setting, missing token, and Demo Mode prevent HTTP requests', async () => {
  const clock = createFakeClock();
  const { fetchFn, calls } = createMockFetch();
  const storage = createMemoryStorage();

  const cases = [
    createBaseSettings({ apis: { enableListenBrainzScrobble: false } }),
    createBaseSettings({ apis: { listenbrainzToken: '   ', enableListenBrainzScrobble: true } }),
    createBaseSettings({ demo: { enabled: true } })
  ];

  for (const settings of cases) {
    const scrobbler = new ListenBrainzScrobbler({
      getSettings: () => settings,
      fetchFn,
      storage,
      now: clock.now,
      playingNowDelayMs: 0
    });
    const st = createTrackStatus();
    scrobbler.onStatus(st);
    for (let s = 1; s <= 120; s += 1) {
      clock.advance(1000);
      scrobbler.onProgressTick(s, 200, Object.assign({}, st, { secs: s }));
    }
    await flushMicrotasks();
    assert.equal(calls.length, 0);
  }
});

test('Scrobbler filtering: excludes radio streams, short tracks, passthrough inputs, and placeholders while allowing Radiohead', () => {
  const settings = createBaseSettings();

  assert.equal(isRadioStream({ totlen: 0, service: 'Qobuz' }), true);
  assert.equal(isRadioStream({ totlen: 200, service: 'TuneIn' }), true);
  assert.equal(isRadioStream({ totlen: 200, service: 'Radio Paradise' }), true);
  assert.equal(isRadioStream({ totlen: 200, service: 'CalmRadio' }), true);
  assert.equal(isRadioStream({ totlen: 200, service: 'Library', streamUrl: 'http://example.com/live.m3u8' }), true);
  assert.equal(isRadioStream({ totlen: 200, service: 'Library', streamUrl: 'http://example.com/station.pls' }), true);

  assert.equal(isEligibleForScrobble(createTrackStatus({ totlen: 0 }), settings).ok, false);
  assert.equal(isEligibleForScrobble(createTrackStatus({ totlen: 29 }), settings).ok, false);
  assert.equal(isEligibleForScrobble(createTrackStatus({ service: 'TuneIn' }), settings).ok, false);
  assert.equal(isEligibleForScrobble(createTrackStatus({ service: 'Radio Paradise' }), settings).ok, false);
  assert.equal(isEligibleForScrobble(createTrackStatus({ service: 'CalmRadio' }), settings).ok, false);
  assert.equal(isEligibleForScrobble(createTrackStatus({ streamUrl: 'https://stream.example.org/radio.m3u8' }), settings).ok, false);
  assert.equal(isEligibleForScrobble({
    state: 'stream',
    title: 'HDMI eARC',
    artist: '',
    album: '',
    service: 'Capture',
    streamUrl: 'capture:hw:0',
    totlen: 200
  }, settings).ok, false);
  assert.equal(isEligibleForScrobble(createTrackStatus({ artist: 'Unknown Artist' }), settings).ok, false);

  // Songs with "Radio" in artist or title on regular streaming/NAS services MUST still scrobble
  assert.equal(isRadioStream(createTrackStatus({ artist: 'Radiohead', title: 'Radio Ga Ga', service: 'Qobuz' })), false);
  assert.equal(isEligibleForScrobble(createTrackStatus({ artist: 'Radiohead', title: 'Radio Ga Ga', service: 'Qobuz' }), settings).ok, true);
  assert.equal(isEligibleForScrobble(createTrackStatus({ artist: 'Queen', title: 'Radio Ga Ga', service: 'Tidal' }), settings).ok, true);
});

test('Scrobbler honest timing: scrobbles 200s track at 100s and 600s track at 240s cap', async () => {
  assert.equal(computeScrobbleThresholdSec(200), 100);
  assert.equal(computeScrobbleThresholdSec(600), 240);

  // 200s track -> 100s threshold
  const clock1 = createFakeClock();
  const mock1 = createMockFetch();
  const scrobbler1 = new ListenBrainzScrobbler({
    getSettings: () => createBaseSettings(),
    fetchFn: mock1.fetchFn,
    storage: createMemoryStorage(),
    now: clock1.now,
    playingNowDelayMs: 0
  });
  const st200 = createTrackStatus({ totlen: 200, secs: 0 });
  scrobbler1.onStatus(st200);
  await flushMicrotasks();
  assert.equal(mock1.calls.length, 1);
  assert.equal(mock1.calls[0].body.listen_type, 'playing_now');
  assert.equal(mock1.calls[0].body.payload[0].listened_at, undefined);

  for (let s = 1; s <= 99; s += 1) {
    clock1.advance(1000);
    scrobbler1.onProgressTick(s, 200, st200);
  }
  await flushMicrotasks();
  assert.equal(mock1.calls.length, 1, 'Must not scrobble at 99s of 200s track');

  clock1.advance(1000);
  scrobbler1.onProgressTick(100, 200, st200);
  await flushMicrotasks();
  assert.equal(mock1.calls.length, 2, 'Must scrobble at 100s of 200s track');
  assert.equal(mock1.calls[1].body.listen_type, 'single');
  assert.equal(mock1.calls[1].body.payload[0].listened_at, Math.floor(1700000000000 / 1000));

  // 600s track -> 240s (4 min) cap
  const clock2 = createFakeClock();
  const mock2 = createMockFetch();
  const scrobbler2 = new ListenBrainzScrobbler({
    getSettings: () => createBaseSettings(),
    fetchFn: mock2.fetchFn,
    storage: createMemoryStorage(),
    now: clock2.now,
    playingNowDelayMs: 0
  });
  const st600 = createTrackStatus({ totlen: 600, secs: 0 });
  scrobbler2.onStatus(st600);
  for (let s = 1; s <= 239; s += 1) {
    clock2.advance(1000);
    scrobbler2.onProgressTick(s, 600, st600);
  }
  await flushMicrotasks();
  assert.equal(mock2.calls.filter((c) => c.body.listen_type === 'single').length, 0);

  clock2.advance(1000);
  scrobbler2.onProgressTick(240, 600, st600);
  await flushMicrotasks();
  assert.equal(mock2.calls.filter((c) => c.body.listen_type === 'single').length, 1);
});

test('Scrobbler honest timing: rejects seeks, pauses, mid-track opens, and standby freezes; credits throttled lockstep playback', async () => {
  // 1. Seek from 10s to 190s on a 200s track and finish remaining 10s -> 20s actual != 100s -> NO scrobble
  const clock1 = createFakeClock();
  const mock1 = createMockFetch();
  const s1 = new ListenBrainzScrobbler({
    getSettings: () => createBaseSettings(),
    fetchFn: mock1.fetchFn,
    storage: createMemoryStorage(),
    now: clock1.now,
    playingNowDelayMs: 0
  });
  const st = createTrackStatus({ totlen: 200, secs: 0 });
  s1.onStatus(st);
  for (let s = 1; s <= 10; s += 1) {
    clock1.advance(1000);
    s1.onProgressTick(s, 200, st);
  }
  // User seeks to 190s (only 1s wall time elapsed)
  clock1.advance(1000);
  s1.onStatus(Object.assign({}, st, { secs: 190 }));
  for (let s = 191; s <= 200; s += 1) {
    clock1.advance(1000);
    s1.onProgressTick(s, 200, st);
  }
  await flushMicrotasks();
  assert.equal(mock1.calls.filter((c) => c.body.listen_type === 'single').length, 0);

  // 2. Pausing for 10 minutes does not accumulate time; resuming finishes honestly at 100s
  const clock2 = createFakeClock();
  const mock2 = createMockFetch();
  const s2 = new ListenBrainzScrobbler({
    getSettings: () => createBaseSettings(),
    fetchFn: mock2.fetchFn,
    storage: createMemoryStorage(),
    now: clock2.now,
    playingNowDelayMs: 0
  });
  s2.onStatus(st);
  for (let s = 1; s <= 50; s += 1) {
    clock2.advance(1000);
    s2.onProgressTick(s, 200, st);
  }
  s2.onStatus(Object.assign({}, st, { state: 'pause', secs: 50 }));
  clock2.advance(10 * 60 * 1000); // 10 min paused
  s2.onStatus(Object.assign({}, st, { state: 'play', secs: 50 }));
  await flushMicrotasks();
  assert.equal(mock2.calls.filter((c) => c.body.listen_type === 'single').length, 0);

  for (let s = 51; s <= 99; s += 1) {
    clock2.advance(1000);
    s2.onProgressTick(s, 200, st);
  }
  await flushMicrotasks();
  assert.equal(mock2.calls.filter((c) => c.body.listen_type === 'single').length, 0);
  clock2.advance(1000);
  s2.onProgressTick(100, 200, st);
  await flushMicrotasks();
  assert.equal(mock2.calls.filter((c) => c.body.listen_type === 'single').length, 1);

  // 3. Opening app mid-track at 180s/200s and playing remaining 20s does NOT scrobble
  const clock3 = createFakeClock();
  const mock3 = createMockFetch();
  const s3 = new ListenBrainzScrobbler({
    getSettings: () => createBaseSettings(),
    fetchFn: mock3.fetchFn,
    storage: createMemoryStorage(),
    now: clock3.now,
    playingNowDelayMs: 0
  });
  s3.onStatus(Object.assign({}, st, { secs: 180 }));
  for (let s = 181; s <= 200; s += 1) {
    clock3.advance(1000);
    s3.onProgressTick(s, 200, st);
  }
  await flushMicrotasks();
  assert.equal(mock3.calls.filter((c) => c.body.listen_type === 'single').length, 0);

  // 4. Standby freeze (wallDelta=600s, posDelta=0s) adds 0s; throttled timer lockstep (wallDelta=30s, posDelta=30s) adds 30s
  const clock4 = createFakeClock();
  const mock4 = createMockFetch();
  const s4 = new ListenBrainzScrobbler({
    getSettings: () => createBaseSettings(),
    fetchFn: mock4.fetchFn,
    storage: createMemoryStorage(),
    now: clock4.now,
    playingNowDelayMs: 0
  });
  s4.onStatus(Object.assign({}, st, { secs: 0 }));
  clock4.advance(600 * 1000);
  s4.onProgressTick(0, 200, st); // frozen: posDelta=0 -> 0s added
  await flushMicrotasks();
  assert.equal(mock4.calls.filter((c) => c.body.listen_type === 'single').length, 0);

  // Lockstep 30s + 30s + 40s = 100s
  clock4.advance(30 * 1000);
  s4.onProgressTick(30, 200, st);
  clock4.advance(30 * 1000);
  s4.onProgressTick(60, 200, st);
  await flushMicrotasks();
  assert.equal(mock4.calls.filter((c) => c.body.listen_type === 'single').length, 0);
  clock4.advance(40 * 1000);
  s4.onProgressTick(100, 200, st);
  await flushMicrotasks();
  assert.equal(mock4.calls.filter((c) => c.body.listen_type === 'single').length, 1);
});

test('Scrobbler Repeat-1 detection: wrapping back to start after scrobbling triggers a second scrobble', async () => {
  const clock = createFakeClock(1700000000000);
  const { fetchFn, calls } = createMockFetch();
  const scrobbler = new ListenBrainzScrobbler({
    getSettings: () => createBaseSettings(),
    fetchFn,
    storage: createMemoryStorage(),
    now: clock.now,
    playingNowDelayMs: 0
  });

  const st = createTrackStatus({ totlen: 200, secs: 0 });
  scrobbler.onStatus(st);
  for (let s = 1; s <= 198; s += 1) {
    clock.advance(1000);
    scrobbler.onProgressTick(s, 200, Object.assign({}, st, { secs: s }));
  }
  await flushMicrotasks();
  const firstSingles = calls.filter((c) => c.body.listen_type === 'single');
  assert.equal(firstSingles.length, 1);

  // Track repeats from 198s back to 1s
  clock.advance(2000);
  scrobbler.onStatus(Object.assign({}, st, { secs: 1 }));
  for (let s = 2; s <= 102; s += 1) {
    clock.advance(1000);
    scrobbler.onProgressTick(s, 200, Object.assign({}, st, { secs: s }));
  }
  await flushMicrotasks();
  const allSingles = calls.filter((c) => c.body.listen_type === 'single');
  assert.equal(allSingles.length, 2);
  assert.ok(allSingles[1].body.payload[0].listened_at > allSingles[0].body.payload[0].listened_at);
});

test('Scrobbler playing_now debounce: skips before delay emit nothing; settled play emits playing_now', async () => {
  const clock = createFakeClock();
  const { fetchFn, calls } = createMockFetch();
  const scrobbler = new ListenBrainzScrobbler({
    getSettings: () => createBaseSettings(),
    fetchFn,
    storage: createMemoryStorage(),
    now: clock.now,
    playingNowDelayMs: 25
  });

  scrobbler.onStatus(createTrackStatus({ title: 'Track A' }));
  // Rapid skip after 5ms -> switches to Track B, then pauses before 25ms
  await new Promise((r) => setTimeout(r, 5));
  scrobbler.onStatus(createTrackStatus({ title: 'Track B' }));
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.listen_type, 'playing_now');
  assert.equal(calls[0].body.payload[0].track_metadata.track_name, 'Track B');
  assert.equal(calls[0].body.payload[0].listened_at, undefined);
});

test('Scrobbler buildListenPayload attaches valid MBIDs and omits malformed MBIDs and placeholder album', () => {
  const payload = buildListenPayload({
    title: 'Paranoid Android',
    artist: 'Radiohead',
    album: 'Unknown Album',
    service: 'Qobuz',
    totlen: 387.2,
    startedAtMs: 1700000000000,
    metadata: {
      credits: {
        recordingId: '9f9c5f0d-1234-4abc-8def-0123456789ab',
        releaseId: 'not-a-uuid',
        releaseGroupId: 'a1b2c3d4-5678-4def-9012-abcdef123456',
        albumTrackNumber: 2
      },
      mbTracklist: {
        releaseId: '11111111-2222-3333-4444-555555555555'
      }
    }
  }, 'single');

  assert.equal(payload.listen_type, 'single');
  const item = payload.payload[0];
  assert.equal(item.listened_at, 1700000000);
  assert.equal(item.track_metadata.release_name, undefined);
  const info = item.track_metadata.additional_info;
  assert.equal(info.media_player, 'BluOS');
  assert.equal(info.submission_client, 'BluOS Now Playing');
  assert.equal(info.duration_ms, 387200);
  assert.equal(info.music_service_name, 'Qobuz');
  assert.equal(info.recording_mbid, '9f9c5f0d-1234-4abc-8def-0123456789ab');
  assert.equal(info.release_mbid, undefined);
  assert.equal(info.release_group_mbid, 'a1b2c3d4-5678-4def-9012-abcdef123456');
  assert.equal(info.tracknumber, 2);
});

test('Scrobbler offline retry queue: queues on 503, flushes via import on recovery, caps at 50, and backs off on 401', async () => {
  const clock = createFakeClock(1700000000000);
  const storage = createMemoryStorage();
  const mock = createMockFetch([
    { status: 503, ok: false, text: 'Service Unavailable' },
    { status: 200, ok: true, text: '{"status":"ok"}' }
  ]);

  const scrobbler = new ListenBrainzScrobbler({
    getSettings: () => createBaseSettings(),
    fetchFn: mock.fetchFn,
    storage,
    now: clock.now,
    playingNowDelayMs: 5000 // keeps playing_now out of synchronous test flow
  });

  const st = createTrackStatus({ totlen: 100, secs: 0 });
  scrobbler.onStatus(st);
  for (let s = 1; s <= 50; s += 1) {
    clock.advance(1000);
    scrobbler.onProgressTick(s, 100, st);
  }
  await flushMicrotasks();

  // First single failed with 503 -> queued in storage
  const queued = JSON.parse(storage.getItem(QUEUE_STORAGE_KEY));
  assert.equal(queued.length, 1);
  assert.equal(queued[0].track_metadata.track_name, 'Everything In Its Right Place');

  // Calling flush immediately during backoff should skip
  const skipped = await scrobbler.flushQueue();
  assert.equal(skipped, false);
  assert.equal(mock.calls.length, 1);

  // Advance past 30s backoff -> flush sends listen_type: 'import' and clears queue
  clock.advance(31000);
  const flushed = await scrobbler.flushQueue();
  assert.equal(flushed, true);
  assert.equal(mock.calls.length, 2);
  assert.equal(mock.calls[1].body.listen_type, 'import');
  assert.equal(mock.calls[1].body.payload.length, 1);
  assert.equal(storage.getItem(QUEUE_STORAGE_KEY), null);

  // Cap at 50 queued entries (oldest dropped)
  for (let i = 0; i < 55; i += 1) {
    scrobbler._enqueueListen({
      listened_at: 1700000000 + i,
      track_metadata: { artist_name: 'Artist', track_name: `Track ${i}` }
    });
  }
  const capped = JSON.parse(storage.getItem(QUEUE_STORAGE_KEY));
  assert.equal(capped.length, 50);
  assert.equal(capped[0].track_metadata.track_name, 'Track 5');
  assert.equal(capped[49].track_metadata.track_name, 'Track 54');

  // 401 keeps queue untouched and sets 5-minute cooldown; changing token resets cooldown
  const mock401 = createMockFetch([
    { status: 401, ok: false, text: 'Unauthorized' },
    { status: 200, ok: true, text: '{"status":"ok"}' }
  ]);
  const s401 = new ListenBrainzScrobbler({
    getSettings: () => createBaseSettings(),
    fetchFn: mock401.fetchFn,
    storage,
    now: clock.now,
    playingNowDelayMs: 5000
  });
  const ok401 = await s401.flushQueue();
  assert.equal(ok401, false);
  assert.equal(JSON.parse(storage.getItem(QUEUE_STORAGE_KEY)).length, 50);
  // Immediate retry blocked by 401 cooldown
  assert.equal(await s401.flushQueue(), false);
  assert.equal(mock401.calls.length, 1);
  // Updating token clears cooldown and retries immediately
  const nextSettings = createBaseSettings({ apis: { listenbrainzToken: 'new-valid-token' } });
  s401._getSettings = () => nextSettings;
  s401.onSettingsChanged(nextSettings, null);
  await flushMicrotasks();
  assert.equal(mock401.calls.length, 2);
  assert.equal(storage.getItem(QUEUE_STORAGE_KEY), null);
});

test('AppController integration: toggling enableListenBrainzScrobble does not re-fetch metadata and forwards ticks/MBIDs to scrobbler', () => {
  const { AppController } = require('../js/app.js');
  const app = new AppController();
  try {
    app.state.settings = Config.saveSettings({
      bluos: { ip: '', port: 11000, hostname: '' },
      apis: {
        listenbrainzToken: 'test-lb-token-123',
        enableListenBrainzScrobble: false
      },
      demo: { enabled: false }
    });
    app.state.currentTrackKey = 'everything in its right place::radiohead::kid a';
    app.state.lastStatus = createTrackStatus({ secs: 12 });

    const calls = {
      trackChanged: 0,
      onSettingsChanged: [],
      onStatus: [],
      updateTrackMetadata: []
    };
    app._onTrackChanged = () => { calls.trackChanged += 1; };
    app.scrobbler = {
      onSettingsChanged(s, st) { calls.onSettingsChanged.push({ s, st }); },
      onStatus(st) { calls.onStatus.push(st); },
      onProgressTick() {},
      updateTrackMetadata(k, m) { calls.updateTrackMetadata.push({ k, m }); },
      reset() {}
    };

    app.applyUserSettings({ apis: { enableListenBrainzScrobble: true } });
    assert.equal(calls.trackChanged, 0, 'Toggling scrobble must NOT trigger metadata re-fetch');
    assert.equal(calls.onSettingsChanged.length, 1);
    assert.equal(calls.onSettingsChanged[0].st, app.state.lastStatus);

    app._handleBluOSStatus(app.state.lastStatus);
    assert.equal(calls.onStatus.length, 1);

    const fullMeta = { credits: { recordingId: '9f9c5f0d-1234-4abc-8def-0123456789ab' } };
    app.metadataEngine = { buildAvailableViews: () => ({ views: [], shouldFallbackToShowcase: true }) };
    app._applyFullMetadata(fullMeta);
    assert.equal(calls.updateTrackMetadata.length, 1);
    assert.equal(calls.updateTrackMetadata[0].k, app.state.currentTrackKey);
    assert.equal(calls.updateTrackMetadata[0].m, fullMeta);
  } finally {
    Config.resetSettings();
  }
});
