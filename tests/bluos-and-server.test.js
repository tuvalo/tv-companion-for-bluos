'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const MockBluOS = require('../js/mock-bluos.js');
const {
  parseSyncStatusXml,
  parseAirableTrackTitle,
  parseStatusXml,
  parsePlaylistXml,
  BluOSController
} = require('../js/bluos.js');
const { createServer, resolveStaticPath } = require('../scripts/serve.js');

function createSettingsStore(initial) {
  let state = JSON.parse(JSON.stringify(initial));
  return {
    get: () => JSON.parse(JSON.stringify(state)),
    save: (patch) => {
      state = Object.assign({}, state, patch, {
        bluos: Object.assign({}, state.bluos || {}, patch.bluos || {})
      });
      return JSON.parse(JSON.stringify(state));
    }
  };
}

// ============================================================================
// 1. BluOSController Polling Lifecycle, Outage Auto-Scan & Control Guards
// ============================================================================

test('BluOSController: long-poll lifecycle receives live updates and stop() terminates cleanly', async () => {
  const mockServer = new MockBluOS.MockBluOSServer({
    hosts: ['192.168.1.50'],
    port: 11000,
    longPollHoldMs: 5000,
    mac: '11:22:33:44:55:66',
    name: 'Studio Node'
  });

  const store = createSettingsStore({
    bluos: { ip: '192.168.1.50', port: 11000, enableAutoSubnetScan: false },
    demo: { enabled: false }
  });

  const connStates = [];
  const statuses = [];
  const ctrl = new BluOSController({
    getSettings: store.get,
    saveSettings: store.save,
    fetchFn: mockServer.createFetchHandler(async () => {
      throw new Error('Unexpected external URL');
    }),
    onConnectionState: (st) => connStates.push(st.state),
    onStatus: (st) => statuses.push(st),
    longPollTimeoutSec: 5
  });

  ctrl.startPolling();
  try {
    // Wait for initial SyncStatus + Status
    for (let i = 0; i < 40 && statuses.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].state, 'play');
    assert.ok(connStates.includes('connecting'));
    assert.ok(connStates.includes('connected'));

    // Trigger remote state change while long-poll is parked -> wakes immediately with updated state
    mockServer.setState('pause');
    for (let i = 0; i < 40 && statuses.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(statuses.length >= 2);
    assert.equal(statuses[statuses.length - 1].state, 'pause');
  } finally {
    ctrl.stop();
  }

  const countAfterStop = statuses.length;
  mockServer.setState('play');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(statuses.length, countAfterStop);
});

test('BluOSController: outage triggers subnet auto-scan recovery and updates persisted player IP', async () => {
  const mockServer = new MockBluOS.MockBluOSServer({
    hosts: ['192.168.1.77'],
    port: 11000,
    longPollHoldMs: 5000,
    mac: 'AA:BB:CC:11:22:33',
    name: 'Living Room M10'
  });

  const store = createSettingsStore({
    bluos: {
      ip: '192.168.1.10',
      port: 11000,
      mac: 'AA:BB:CC:11:22:33',
      enableAutoSubnetScan: true
    },
    demo: { enabled: false }
  });

  const statuses = [];
  const connStates = [];
  const rejectOtherIps = async () => {
    const err = new Error('ECONNREFUSED');
    err.code = 'ECONNREFUSED';
    throw err;
  };

  const ctrl = new BluOSController({
    getSettings: store.get,
    saveSettings: store.save,
    fetchFn: mockServer.createFetchHandler(rejectOtherIps),
    autoScanThresholdMs: 0,
    backoffDelaysMs: [10],
    onConnectionState: (s) => connStates.push(s.state),
    onStatus: (s) => statuses.push(s)
  });

  ctrl.startPolling();
  try {
    for (let i = 0; i < 60 && statuses.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(statuses.length >= 1);
    assert.equal(store.get().bluos.ip, '192.168.1.77');
    assert.ok(connStates.includes('searching'));
    assert.ok(connStates.includes('connected'));
  } finally {
    ctrl.stop();
  }
});

test('BluOSController: enforces playback/volume disable guards, validates queue song IDs, and deduplicates candidate subnets', async () => {
  let fetchCalls = 0;
  const ctrl = new BluOSController({
    getSettings: () => ({
      bluos: {
        ip: '10.0.0.15',
        port: 11000,
        enablePlaybackControls: false,
        enableVolumeControls: false
      },
      demo: { enabled: false }
    }),
    fetchFn: async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, text: async () => '<ok/>' };
    },
    win: { location: { hostname: '192.168.1.22' } }
  });

  for (const res of [
    await ctrl.togglePlayPause(),
    await ctrl.nextTrack(),
    await ctrl.previousTrack(),
    await ctrl.seek(15),
    await ctrl.playQueueSong(3),
    await ctrl.setVolume(25),
    await ctrl.setMute(true)
  ]) {
    assert.equal(res.ok, false);
    assert.equal(res.disabled, true);
  }
  assert.equal(fetchCalls, 0);

  // Invalid queue ID rejects even when playback controls are enabled
  const enabledCtrl = new BluOSController({
    getSettings: () => ({
      bluos: { ip: '10.0.0.15', port: 11000, enablePlaybackControls: true },
      demo: { enabled: false }
    }),
    fetchFn: async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, text: async () => '<ok/>' };
    }
  });
  assert.equal((await enabledCtrl.playQueueSong('')).ok, false);
  assert.equal((await enabledCtrl.playQueueSong(null)).ok, false);
  assert.equal(fetchCalls, 0);

  // Subnet ordering & deduplication: saved IP subnet -> window host subnet -> defaults
  const subnets = ctrl.deriveCandidateSubnets(
    { bluos: { ip: '192.168.1.40' } },
    { location: { hostname: '192.168.1.22' } }
  );
  assert.deepEqual(subnets, ['192.168.1.', '192.168.0.', '192.168.50.']);
  const customSubnets = ctrl.deriveCandidateSubnets(
    { bluos: { ip: '10.0.0.40' } },
    { location: { hostname: '172.16.4.8' } }
  );
  assert.deepEqual(customSubnets, ['10.0.0.', '172.16.4.', '192.168.1.', '192.168.0.', '192.168.50.']);
});

test('BluOSController: initial no-host scan emits live progress and Settings-guided not_found error', async () => {
  const states = [];
  let ctrl = null;
  ctrl = new BluOSController({
    getSettings: () => ({
      bluos: { ip: '', port: 11000, enableAutoSubnetScan: true },
      demo: { enabled: false }
    }),
    fetchFn: async () => ({ ok: false, status: 404, text: async () => '' }),
    win: { location: { hostname: '192.168.1.20' } },
    backoffDelaysMs: [50],
    onConnectionState: (st) => {
      states.push(st);
      if (st.state === 'error' && ctrl) {
        ctrl.stop();
      }
    }
  });
  ctrl.scanSubnetForBluOS = async (opts) => {
    if (opts && typeof opts.onProgress === 'function') {
      opts.onProgress({ scannedHosts: 32, totalHosts: 254, currentSubnet: '192.168.1.', found: null });
    }
    return null;
  };

  ctrl.startPolling();
  for (let i = 0; i < 20 && !states.some((s) => s.state === 'error'); i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  ctrl.stop();

  assert.ok(states.some((s) => s.state === 'searching' && /Scanning LAN \(192\.168\.1\.x/.test(s.message)));
  const errState = states.find((s) => s.state === 'error');
  assert.ok(errState);
  assert.equal(errState.reason, 'not_found');
  assert.match(errState.message, /Settings/);
});

// ============================================================================
// 2. BluOS XML Parser Edge Cases
// ============================================================================

test('BluOS XML parsers: handle null/invalid XML, CDATA, numeric hex/dec entities, and self-closing tags', () => {
  assert.equal(parseStatusXml(null), null);
  assert.equal(parseStatusXml(''), null);
  assert.equal(parseStatusXml('<SyncStatus mac="00:11"/>'), null);
  assert.equal(parseSyncStatusXml('<status/>'), null);
  assert.equal(parsePlaylistXml('<status/>'), null);

  const statusXml = [
    '<status etag="e42">',
    '  <state>play</state>',
    '  <title1><![CDATA[Rock & Roll <Live>]]></title1>',
    '  <artist/>',
    '  <title2>Led&#x20;Zeppelin&#x27;s</title2>',
    '  <album>How the West Was Won &#38; More</album>',
    '</status>'
  ].join('');
  const parsed = parseStatusXml(statusXml);
  assert.equal(parsed.title, 'Rock & Roll <Live>');
  assert.equal(parsed.artist, "Led Zeppelin's");
  assert.equal(parsed.album, 'How the West Was Won & More');

  const richStatusXml = [
    '<status etag="e43">',
    '  <state>stream</state>',
    '  <serviceName>TIDAL connect</serviceName>',
    '  <quality>hd</quality>',
    '  <streamFormat>FLAC 96000/24/2</streamFormat>',
    '  <volume db="-24.5">58</volume>',
    '  <group>Living Room + Kitchen</group>',
    '</status>'
  ].join('');
  const richParsed = parseStatusXml(richStatusXml);
  assert.equal(richParsed.streamFormat, 'FLAC 96000/24/2');
  assert.equal(richParsed.volume, 58);
  assert.equal(richParsed.db, -24.5);
  assert.equal(richParsed.group, 'Living Room + Kitchen');

  const syncParsed = parseSyncStatusXml(
    '<SyncStatus etag="9" mac="AA:BB" name="Living Room" brand="NAD" modelName="C 399" volume="39" db="-31.5" group="Living Room + Kitchen" master="192.168.1.50"/>'
  );
  assert.equal(syncParsed.db, -31.5);
  assert.equal(syncParsed.group, 'Living Room + Kitchen');
  assert.equal(syncParsed.master, '192.168.1.50');
});

test('parseStatusXml: handles Radio Paradise shifted layout without affecting other services', () => {
  // 1. Real Radio Paradise payload (from logs/latest.json)
  const rpXml = [
    '<status etag="56fcbe667b89f1fe0f278d5a8ab88765">',
    '  <state>stream</state>',
    '  <serviceName>Radio Paradise</serviceName>',
    '  <streamUrl>RadioParadise:/1:4/Mellow%20Mix</streamUrl>',
    '  <title1>Mellow Mix</title1>',
    '  <title2>On The Road To Find Out</title2>',
    '  <title3>Cat Stevens &#x2022; Tea for the Tillerman</title3>',
    '  <artist>Cat Stevens</artist>',
    '  <album>Tea for the Tillerman</album>',
    '  <name/>',
    '  <quality>cd</quality>',
    '  <streamFormat>FLAC 16/44.1</streamFormat>',
    '  <secs>28</secs>',
    '  <totlen>299</totlen>',
    '</status>'
  ].join('');
  const rp = parseStatusXml(rpXml);
  assert.equal(rp.title, 'On The Road To Find Out');
  assert.equal(rp.artist, 'Cat Stevens');
  assert.equal(rp.album, 'Tea for the Tillerman');
  assert.equal(rp.station, 'Mellow Mix');
  assert.equal(rp.title1, 'Mellow Mix');
  assert.equal(rp.title2, 'On The Road To Find Out');
  assert.equal(rp.title3, 'Cat Stevens \u2022 Tea for the Tillerman');

  // 2. Self-titled song on Radio Paradise (title2 === artist) still resolves title2 and station
  const rpSelfTitledXml = [
    '<status etag="rp-2">',
    '  <state>stream</state>',
    '  <service>Radio Paradise</service>',
    '  <streamUrl>RadioParadise:/1:0/Main%20Mix</streamUrl>',
    '  <title1>Main Mix</title1>',
    '  <title2>Bad Company</title2>',
    '  <title3>Bad Company &#x2022; Bad Company</title3>',
    '  <artist>Bad Company</artist>',
    '  <album>Bad Company</album>',
    '</status>'
  ].join('');
  const rpSelf = parseStatusXml(rpSelfTitledXml);
  assert.equal(rpSelf.title, 'Bad Company');
  assert.equal(rpSelf.artist, 'Bad Company');
  assert.equal(rpSelf.album, 'Bad Company');
  assert.equal(rpSelf.station, 'Main Mix');

  // 3. Radio Paradise bumper / missing tags: falls back to title1, does not leak title2/title3 into artist/album
  const rpBumperXml = [
    '<status etag="rp-3">',
    '  <state>stream</state>',
    '  <serviceName>Radio Paradise</serviceName>',
    '  <streamUrl>RadioParadise:/1:4/Mellow%20Mix</streamUrl>',
    '  <title1>Mellow Mix</title1>',
    '  <title2/>',
    '  <title3>Cat Stevens &#x2022; Tea for the Tillerman</title3>',
    '  <artist/>',
    '  <album/>',
    '</status>'
  ].join('');
  const rpBumper = parseStatusXml(rpBumperXml);
  assert.equal(rpBumper.title, 'Mellow Mix');
  assert.equal(rpBumper.artist, '');
  assert.equal(rpBumper.album, '');
  assert.equal(rpBumper.station, 'Mellow Mix');

  // 4. Matched solely by streamUrl prefix when service/serviceName is omitted
  const rpUrlOnlyXml = [
    '<status etag="rp-4">',
    '  <state>stream</state>',
    '  <streamUrl>RadioParadise:/1:0/Main%20Mix</streamUrl>',
    '  <title1>Main Mix</title1>',
    '  <title2>Everything In Its Right Place</title2>',
    '  <title3>Radiohead &#x2022; Kid A</title3>',
    '  <artist>Radiohead</artist>',
    '  <album>Kid A</album>',
    '</status>'
  ].join('');
  const rpUrlOnly = parseStatusXml(rpUrlOnlyXml);
  assert.equal(rpUrlOnly.title, 'Everything In Its Right Place');
  assert.equal(rpUrlOnly.artist, 'Radiohead');
  assert.equal(rpUrlOnly.album, 'Kid A');
  assert.equal(rpUrlOnly.station, 'Main Mix');

  // 5. Non-Radio Paradise service with bullet in title3 (IDAGIO-style) keeps existing behavior
  const idagioXml = [
    '<status etag="idagio-1">',
    '  <state>play</state>',
    '  <service>IDAGIO</service>',
    '  <name>I. Cercare</name>',
    '  <title1>I. Cercare</title1>',
    '  <title2>Lionel Bringuier, Gautier Capu&#xE7;on, BBC Concert Orchestra</title2>',
    '  <title3>Danny Elfman &#x2022; Concerto for Violoncello and Orchestra (2022)</title3>',
    '  <artist>Lionel Bringuier, Gautier Capu&#xE7;on, BBC Concert Orchestra</artist>',
    '  <album>Danny Elfman: Cello Concerto &amp; Film Music</album>',
    '</status>'
  ].join('');
  const idagio = parseStatusXml(idagioXml);
  assert.equal(idagio.title, 'I. Cercare');
  assert.equal(idagio.artist, 'Lionel Bringuier, Gautier Capu\u00E7on, BBC Concert Orchestra');
  assert.equal(idagio.album, 'Danny Elfman: Cello Concerto & Film Music');
  assert.equal(idagio.station, '');
});

// ============================================================================
// 3. LAN HTTP Server Security, CORS & Error Limits (scripts/serve.js)
// ============================================================================

test('Serve LAN HTTP: blocks path traversal & internal dirs, handles OPTIONS/HEAD/405, and enforces JSON object & 5MB limits', async () => {
  assert.equal(resolveStaticPath('/../package.json'), null);
  assert.equal(resolveStaticPath('/scripts/serve.js'), null);
  assert.equal(resolveStaticPath('/tests/app.test.js'), null);
  assert.equal(resolveStaticPath('/logs/latest.json'), null);
  assert.equal(resolveStaticPath('/.git/config'), null);
  assert.ok(resolveStaticPath('/') && resolveStaticPath('/').endsWith('index.html'));
  assert.ok(resolveStaticPath('/js/app.js') && resolveStaticPath('/js/app.js').endsWith(path.join('js', 'app.js')));

  const tempLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluos-serve-test-'));
  const server = createServer({ logDir: tempLogDir, quiet: true, enableDebugLog: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const origin = `http://127.0.0.1:${server.address().port}`;

    // Traversal and non-allowlisted paths return 404
    assert.equal((await fetch(`${origin}/../package.json`)).status, 404);
    assert.equal((await fetch(`${origin}/scripts/serve.js`)).status, 404);
    assert.equal((await fetch(`${origin}/tests/app.test.js`)).status, 404);

    // HEAD on static file returns 200 with empty body; POST on static file returns 405
    const headRes = await fetch(`${origin}/appinfo.json`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), '');
    assert.equal((await fetch(`${origin}/index.html`, { method: 'POST' })).status, 405);

    // OPTIONS preflight on /api/debug-log returns 204 with CORS headers
    const optRes = await fetch(`${origin}/api/debug-log`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    // Non-object JSON array returns 400
    const arrRes = await fetch(`${origin}/api/debug-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '[]'
    });
    assert.equal(arrRes.status, 400);

    // Payload > 5 MiB returns 413
    const oversized = JSON.stringify({ pad: 'x'.repeat(5 * 1024 * 1024 + 1024) });
    const bigRes = await fetch(`${origin}/api/debug-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: oversized
    });
    assert.equal(bigRes.status, 413);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempLogDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Single XML Parse & Sub-Second Clock Anchoring (js/bluos.js)
// ============================================================================

test('parseStatusXml: parses DOM once per XML payload when DOMParser is available', () => {
  const prevDomParser = globalThis.DOMParser;
  let parseCount = 0;

  function makeFakeDoc(tagMap, attrMap) {
    return {
      getElementsByTagName(name) {
        if (name === '*') {
          return [];
        }
        if (Object.prototype.hasOwnProperty.call(tagMap, name)) {
          return [{
            nodeName: name,
            textContent: tagMap[name],
            attributes: attrMap[name] || []
          }];
        }
        if (Object.prototype.hasOwnProperty.call(attrMap, name)) {
          return [{
            nodeName: name,
            textContent: '',
            attributes: attrMap[name]
          }];
        }
        return [];
      }
    };
  }

  globalThis.DOMParser = class MockDOMParser {
    parseFromString(_xml, _mime) {
      parseCount += 1;
      return makeFakeDoc(
        {
          state: 'play',
          title1: 'Daydreaming',
          artist: 'Radiohead',
          album: 'A Moon Shaped Pool',
          secs: '42',
          totlen: '384',
          volume: '55',
          serviceName: 'TIDAL',
          streamFormat: 'FLAC 48000/24/2',
          canSeek: '1'
        },
        {
          status: [{ name: 'etag', value: 'e-single-parse' }],
          volume: [{ name: 'db', value: '-21.0' }]
        }
      );
    }
  };

  try {
    const parsed = parseStatusXml('<status etag="e-single-parse"><state>play</state></status>');
    assert.equal(parseCount, 1);
    assert.equal(parsed.etag, 'e-single-parse');
    assert.equal(parsed.title, 'Daydreaming');
    assert.equal(parsed.artist, 'Radiohead');
    assert.equal(parsed.album, 'A Moon Shaped Pool');
    assert.equal(parsed.secs, 42);
    assert.equal(parsed.totlen, 384);
    assert.equal(parsed.volume, 55);
    assert.equal(parsed.db, -21.0);
    assert.equal(parsed.service, 'TIDAL');
    assert.equal(parsed.canSeek, true);
  } finally {
    if (prevDomParser === undefined) {
      delete globalThis.DOMParser;
    } else {
      globalThis.DOMParser = prevDomParser;
    }
  }
});

test('BluOSController: preserves sub-second phase across status updates, clamps drift, handles seeks, and anchors mid-track joins', () => {
  let fakeNowMs = 10000;
  const ctrl = new BluOSController({
    nowFn: () => fakeNowMs,
    getSettings: () => ({ bluos: { ip: '192.168.1.50', port: 11000 }, demo: { enabled: false } })
  });
  ctrl._running = true;

  const trackA = (overrides) => Object.assign({
    etag: 'e1',
    state: 'play',
    title: 'Track A',
    artist: 'Artist A',
    album: 'Album A',
    secs: 25,
    totlen: 200
  }, overrides || {});

  // 1. Mid-track join anchors at secs + 0.5 and advances continuously
  ctrl._emitStatus(trackA({ secs: 25 }));
  assert.equal(ctrl.getCurrentSecs(), 25.5);
  fakeNowMs += 300; // 25.8
  assert.equal(Math.round(ctrl.getCurrentSecs() * 100) / 100, 25.8);

  // 2. Volume change within same integer second preserves 25.8 (no snap back to 25.0)
  ctrl._emitStatus(trackA({ etag: 'e2', secs: 25, volume: 42 }));
  assert.equal(Math.round(ctrl.getCurrentSecs() * 100) / 100, 25.8);

  // 3. Steady-state small lag (est = 29.85, BluOS = 30) snaps up to 30.0
  fakeNowMs += 4050; // est = 25.8 + 4.05 = 29.85
  ctrl._emitStatus(trackA({ etag: 'e3', secs: 30 }));
  assert.equal(ctrl.getCurrentSecs(), 30);

  // 4. Tiny overshoot (est = 30.10, BluOS = 29 -> overshoot 0.10 < 0.25) clamps to 29.9
  fakeNowMs += 100; // est = 30.10
  ctrl._emitStatus(trackA({ etag: 'e4', secs: 29 }));
  assert.equal(ctrl.getCurrentSecs(), 29.9);

  // 5. Moderate overshoot (est = 30.60, BluOS = 29 -> overshoot 0.60 <= 1.5) anchors to 29.5
  fakeNowMs += 700; // est = 29.9 + 0.7 = 30.6
  ctrl._emitStatus(trackA({ etag: 'e5', secs: 29 }));
  assert.equal(ctrl.getCurrentSecs(), 29.5);

  // 6. Pause & resume within the same integer second preserves sub-second phase
  fakeNowMs += 300; // est = 29.8
  ctrl._emitStatus(trackA({ etag: 'e6', state: 'pause', secs: 29 }));
  assert.equal(Math.round(ctrl.getCurrentSecs() * 100) / 100, 29.8);
  fakeNowMs += 5000; // paused for 5s -> est stays 29.8
  assert.equal(Math.round(ctrl.getCurrentSecs() * 100) / 100, 29.8);
  ctrl._emitStatus(trackA({ etag: 'e7', state: 'play', secs: 29 }));
  assert.equal(Math.round(ctrl.getCurrentSecs() * 100) / 100, 29.8);

  // 7. True forward seek (> 1.5s) resets to secs + 0.5
  ctrl._emitStatus(trackA({ etag: 'e8', secs: 120 }));
  assert.equal(ctrl.getCurrentSecs(), 120.5);

  // 8. True backward seek to secs=0 arms early sync and resets to 0
  ctrl._emitStatus(trackA({ etag: 'e9', secs: 0 }));
  assert.equal(ctrl.getCurrentSecs(), 0);
  assert.equal(ctrl._needsEarlyTrackSync, true);

  // 9. Early post-start sync reconciliation (est = 3.0, BluOS = 2 under _inEarlyTrackSync) anchors to 2.5
  fakeNowMs += 3000;
  ctrl._inEarlyTrackSync = true;
  ctrl._emitStatus(trackA({ etag: 'e10', secs: 2 }));
  ctrl._inEarlyTrackSync = false;
  assert.equal(ctrl.getCurrentSecs(), 2.5);
});

test('BluOSController: defaults to 30s long-poll and performs a 3s early post-start sync on secs=0 tracks', async () => {
  const defaultCtrl = new BluOSController();
  assert.equal(defaultCtrl._longPollTimeoutSec, 30);

  const requestedUrls = [];
  let pollCount = 0;
  let ctrl = null;

  const fetchFn = async (url) => {
    requestedUrls.push(url);
    if (url.endsWith('/SyncStatus')) {
      return {
        ok: true,
        status: 200,
        text: async () => '<SyncStatus etag="s1" mac="00:11:22:33:44:55" name="Test Node"/>'
      };
    }
    if (url.includes('/Status')) {
      pollCount += 1;
      if (pollCount === 1) {
        return {
          ok: true,
          status: 200,
          text: async () => '<status etag="e1"><state>play</state><title1>Song</title1><artist>Band</artist><album>LP</album><secs>0</secs><totlen>200</totlen></status>'
        };
      }
      if (pollCount === 2) {
        return {
          ok: true,
          status: 200,
          text: async () => '<status etag="e2"><state>play</state><title1>Song</title1><artist>Band</artist><album>LP</album><secs>2</secs><totlen>200</totlen></status>'
        };
      }
      ctrl.stop();
      return {
        ok: true,
        status: 200,
        text: async () => '<status etag="e3"><state>play</state><title1>Song</title1><artist>Band</artist><album>LP</album><secs>32</secs><totlen>200</totlen></status>'
      };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  ctrl = new BluOSController({
    getSettings: () => ({ bluos: { ip: '192.168.1.50', port: 11000, enableAutoSubnetScan: false }, demo: { enabled: false } }),
    fetchFn,
    earlySyncDelayMs: 3000
  });

  ctrl.startPolling();
  for (let i = 0; i < 40 && pollCount < 3; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  ctrl.stop();

  const statusUrls = requestedUrls.filter((u) => u.includes('/Status'));
  assert.ok(statusUrls.length >= 3);
  assert.equal(statusUrls[0].includes('timeout='), false);
  assert.ok(statusUrls[1].includes('timeout=3&etag=e1'));
  assert.ok(statusUrls[2].includes('timeout=30&etag=e2'));
});

test('BluOS multi-player discovery: parses <slave>, findAll streams & stops after active subnet, cancels cleanly, and probes roster', async () => {
  const { MockBluOSServer } = require('../js/mock-bluos.js');

  // 1. <slave> parsing in parseSyncStatusXml
  const syncWithSlaves = parseSyncStatusXml(
    '<SyncStatus etag="1" mac="AA:BB:CC:DD:EE:01" name="Living Room" group="Home" master="192.168.1.50">' +
      '<slave id="192.168.1.51" port="11000"/>' +
      '<slave id="192.168.1.52" port="11001"/>' +
    '</SyncStatus>'
  );
  assert.deepEqual(syncWithSlaves.slaves, [
    { ip: '192.168.1.51', port: 11000 },
    { ip: '192.168.1.52', port: 11001 }
  ]);

  // 2. findAll discovers all players on active subnet, deduplicates by MAC, streams onPlayerFound, stops before fallback subnet
  const playersByIp = new Map([
    ['192.168.1.10', { mac: 'AA:BB:00:00:00:01', name: 'Living Room', model: 'NAD M10', group: 'Living + Kitchen' }],
    ['192.168.1.50', { mac: 'AA:BB:00:00:00:02', name: 'Studio', model: 'Bluesound NODE' }],
    ['192.168.1.90', { mac: 'AA:BB:00:00:00:01', name: 'Living Room', model: 'NAD M10' }] // duplicate MAC
  ]);
  const scannedPrefixes = new Set();
  const ctrl = new BluOSController({
    getSettings: () => ({ bluos: { ip: '', port: 11000 }, demo: { enabled: false } }),
    saveSettings: () => { throw new Error('findAll autoSave:false must not mutate settings'); },
    fetchFn: async (url) => {
      const m = /^http:\/\/(\d+\.\d+\.\d+)\.(\d+):11000\/SyncStatus$/.exec(url);
      if (m) {
        scannedPrefixes.add(`${m[1]}.`);
        const fullIp = `${m[1]}.${m[2]}`;
        const hit = playersByIp.get(fullIp);
        if (hit) {
          return {
            ok: true,
            status: 200,
            text: async () => `<SyncStatus etag="1" mac="${hit.mac}" name="${hit.name}" model="${hit.model}"${hit.group ? ` group="${hit.group}"` : ''}/>`
          };
        }
      }
      return { ok: false, status: 404, text: async () => '' };
    }
  });

  const streamed = [];
  const found = await ctrl.scanSubnetForBluOS({
    prefixes: ['192.168.1.', '192.168.0.'],
    findAll: true,
    autoSave: false,
    batchSize: 32,
    onPlayerFound: (p) => streamed.push(p.name)
  });

  assert.equal(found.length, 2);
  assert.deepEqual(found.map((p) => p.name), ['Living Room', 'Studio']);
  assert.deepEqual(streamed, ['Living Room', 'Studio']);
  assert.equal(found[0].group, 'Living + Kitchen');
  assert.equal(scannedPrefixes.has('192.168.1.'), true);
  assert.equal(scannedPrefixes.has('192.168.0.'), false, 'Must stop before fallback subnet once >=1 player found');

  // 3. Cancellation via AbortSignal stops remaining batches and returns null
  const abortCtrl = new AbortController();
  const cancelRes = await ctrl.scanSubnetForBluOS({
    prefixes: ['192.168.1.'],
    findAll: true,
    autoSave: false,
    batchSize: 25,
    signal: abortCtrl.signal,
    onPlayerFound: () => abortCtrl.abort()
  });
  assert.equal(cancelRes, null);

  // 4. Multi-room MockBluOSServer + probeKnownPlayers
  const mock = new MockBluOSServer({ longPollHoldMs: 100 });
  const demoPlayers = mock.getDemoPlayers();
  assert.equal(demoPlayers.length, 3);
  assert.deepEqual(demoPlayers.map((p) => p.host), ['mock-bluos', 'mock-bluos-studio', 'mock-bluos-study']);

  const demoCtrl = new BluOSController({
    mockServer: mock,
    getSettings: () => ({ bluos: { port: 11000 }, demo: { enabled: true, activeHost: 'mock-bluos-studio' } })
  });
  assert.equal(demoCtrl._resolveEndpointTarget().host, 'mock-bluos-studio');

  const probed = await demoCtrl.probeKnownPlayers(demoPlayers);
  assert.equal(probed.length, 3);
  assert.equal(probed[0].online, true);
  assert.equal(probed[0].state, 'play');
  assert.equal(probed[0].title, 'Glass Harbor');
  assert.equal(probed[1].online, true);
  assert.equal(probed[1].state, 'play');
  assert.equal(probed[1].title, 'Cinder Waltz');
  assert.equal(probed[2].online, true);
  assert.equal(probed[2].state, 'pause');
  assert.equal(probed[2].title, 'Prelude in Pale Amber');

  // Offline player degrades cleanly
  const offlineCtrl = new BluOSController({
    getSettings: () => ({ bluos: { port: 11000 }, demo: { enabled: false } }),
    fetchFn: async () => { throw new Error('EHOSTUNREACH'); }
  });
  const offlineProbed = await offlineCtrl.probeKnownPlayers([{ ip: '192.168.1.99', port: 11000, name: 'Garage' }]);
  assert.equal(offlineProbed[0].online, false);
  assert.equal(offlineProbed[0].state, 'offline');
});

test('parseStatusXml: strictly parses Airable Radio logs without affecting TuneIn, Icecast, TIDAL, or Radio Paradise', () => {
  // 1. WXPN: Airable Radio with "Artist - Title"
  const wxpn = parseStatusXml([
    '<status etag="8f1c9c168504d5ed296cbaaf83fb96db">',
    '  <state>stream</state>',
    '  <service>Radio</service>',
    '  <streamUrl>Airable:radio:https://7818664144.airable.io/radio/station/5605392541736365</streamUrl>',
    '  <title1>WXPN</title1>',
    '  <title2>Fat Dog - Call It What You Want</title2>',
    '  <title3/>',
    '  <name/>',
    '  <artist/>',
    '  <album/>',
    '  <secs>108</secs>',
    '  <totlen>0</totlen>',
    '  <canSeek>0</canSeek>',
    '  <image>http://static.airable.io/16/42/770041.png</image>',
    '</status>'
  ].join(''));
  assert.equal(wxpn.isLiveRadio, true);
  assert.equal(wxpn.radioHasTrack, true);
  assert.equal(wxpn.artist, 'Fat Dog');
  assert.equal(wxpn.title, 'Call It What You Want');
  assert.equal(wxpn.album, '');
  assert.equal(wxpn.station, 'WXPN');

  // 2. Christmas FM Classics: tagline first, then ICY track
  const xmasTagline = parseStatusXml([
    '<status etag="xmas-1">',
    '  <state>connecting</state>',
    '  <service>Radio</service>',
    '  <streamUrl>Airable:radio:https://7818664144.airable.io/radio/station/4113369244150817</streamUrl>',
    '  <title1>Christmas FM Classics</title1>',
    '  <title2>Christmas classics and crooners</title2>',
    '  <totlen>0</totlen>',
    '</status>'
  ].join(''));
  assert.equal(xmasTagline.isLiveRadio, true);
  assert.equal(xmasTagline.radioHasTrack, false);
  assert.equal(xmasTagline.title, 'Christmas FM Classics');
  assert.equal(xmasTagline.artist, 'Christmas classics and crooners');
  assert.equal(xmasTagline.station, 'Christmas FM Classics');

  const xmasTrack = parseStatusXml([
    '<status etag="xmas-2">',
    '  <state>stream</state>',
    '  <service>Radio</service>',
    '  <streamUrl>Airable:radio:https://7818664144.airable.io/radio/station/4113369244150817</streamUrl>',
    '  <title1>Christmas FM Classics</title1>',
    '  <title2>Ella Fitzgerald - We Three Kings</title2>',
    '  <totlen>0</totlen>',
    '</status>'
  ].join(''));
  assert.equal(xmasTrack.isLiveRadio, true);
  assert.equal(xmasTrack.radioHasTrack, true);
  assert.equal(xmasTrack.artist, 'Ella Fitzgerald');
  assert.equal(xmasTrack.title, 'We Three Kings');
  assert.equal(xmasTrack.station, 'Christmas FM Classics');

  // 3. 94.7 WLS: tagline first, then ICY track
  const wlsTagline = parseStatusXml([
    '<status etag="wls-1">',
    '  <state>connecting</state>',
    '  <service>Radio</service>',
    '  <streamUrl>Airable:radio:https://7818664144.airable.io/radio/station/2594391933642328</streamUrl>',
    '  <title1>94.7 WLS</title1>',
    '  <title2>Chicago\'s Classic Hits!</title2>',
    '  <totlen>0</totlen>',
    '</status>'
  ].join(''));
  assert.equal(wlsTagline.isLiveRadio, true);
  assert.equal(wlsTagline.radioHasTrack, false);
  assert.equal(wlsTagline.title, '94.7 WLS');
  assert.equal(wlsTagline.artist, "Chicago's Classic Hits!");
  assert.equal(wlsTagline.station, '94.7 WLS');

  const wlsTrack = parseStatusXml([
    '<status etag="wls-2">',
    '  <state>stream</state>',
    '  <service>Radio</service>',
    '  <streamUrl>Airable:radio:https://7818664144.airable.io/radio/station/2594391933642328</streamUrl>',
    '  <title1>94.7 WLS</title1>',
    '  <title2>REO Speedwagon - Take It On The Run</title2>',
    '  <totlen>0</totlen>',
    '</status>'
  ].join(''));
  assert.equal(wlsTrack.isLiveRadio, true);
  assert.equal(wlsTrack.radioHasTrack, true);
  assert.equal(wlsTrack.artist, 'REO Speedwagon');
  assert.equal(wlsTrack.title, 'Take It On The Run');
  assert.equal(wlsTrack.station, '94.7 WLS');

  // 4. Galgalatz: station-only Hebrew Airable Radio with empty title2
  const galgalatz = parseStatusXml([
    '<status etag="a27eae65548445eacc345c982a85281d">',
    '  <state>stream</state>',
    '  <service>Radio</service>',
    '  <streamUrl>Airable:radio:https://7818664144.airable.io/radio/station/5769765987992287</streamUrl>',
    '  <title1>גלגלצ</title1>',
    '  <title2/>',
    '  <title3/>',
    '  <totlen>0</totlen>',
    '</status>'
  ].join(''));
  assert.equal(galgalatz.isLiveRadio, true);
  assert.equal(galgalatz.radioHasTrack, false);
  assert.equal(galgalatz.title, 'גלגלצ');
  assert.equal(galgalatz.artist, '');
  assert.equal(galgalatz.station, 'גלגלצ');

  // 5. parseAirableTrackTitle edge cases
  assert.deepEqual(parseAirableTrackTitle('Jay-Z - Empire State of Mind', 'Hot 97'), {
    artist: 'Jay-Z',
    title: 'Empire State of Mind'
  });
  assert.deepEqual(parseAirableTrackTitle('Blink-182 \u2013 All The Small Things', 'KROQ'), {
    artist: 'Blink-182',
    title: 'All The Small Things'
  });
  assert.deepEqual(parseAirableTrackTitle('A-ha | Take On Me', 'Radio X'), {
    artist: 'A-ha',
    title: 'Take On Me'
  });
  assert.equal(parseAirableTrackTitle('https://wxpn.org - listen now', 'WXPN'), null);
  assert.equal(parseAirableTrackTitle('WXPN - WXPN', 'WXPN'), null);
  assert.equal(parseAirableTrackTitle('WXPN - Live Broadcast', 'WXPN'), null);
  assert.equal(parseAirableTrackTitle('Unknown Artist - Some Song', 'WXPN'), null);
  assert.equal(parseAirableTrackTitle('No Delimiter Here', 'WXPN'), null);
  assert.equal(parseAirableTrackTitle('Artist - ---', 'WXPN'), null);

  // 6. Strict exclusion: TuneIn, Icecast, Radio without Airable:radio:, TIDAL, and Radio Paradise stay untouched
  const tunein = parseStatusXml([
    '<status etag="ti-1"><state>stream</state><service>TuneIn</service>',
    '<streamUrl>TuneIn:s12345</streamUrl><title1>Some Station</title1>',
    '<title2>Artist - Song</title2><totlen>0</totlen></status>'
  ].join(''));
  assert.equal(tunein.isLiveRadio, false);
  assert.equal(tunein.title, 'Some Station');
  assert.equal(tunein.artist, 'Artist - Song');

  const noUrlRadio = parseStatusXml([
    '<status etag="nu-1"><state>stream</state><service>Radio</service>',
    '<streamUrl/><title1>Some Station</title1>',
    '<title2>Artist - Song</title2><totlen>0</totlen></status>'
  ].join(''));
  assert.equal(noUrlRadio.isLiveRadio, false);

  const tidal = parseStatusXml([
    '<status etag="td-1"><state>play</state><service>TIDAL</service>',
    '<title1>Bet</title1><title2>Snarky Puppy</title2><artist>Snarky Puppy</artist>',
    '<album>Bet</album><totlen>334</totlen></status>'
  ].join(''));
  assert.equal(tidal.isLiveRadio, false);
  assert.equal(tidal.title, 'Bet');
  assert.equal(tidal.artist, 'Snarky Puppy');

  const rp = parseStatusXml([
    '<status etag="rp-1"><state>stream</state><serviceName>Radio Paradise</serviceName>',
    '<streamUrl>RadioParadise:/1:4/Mellow%20Mix</streamUrl><title1>Mellow Mix</title1>',
    '<title2>On The Road To Find Out</title2><artist>Cat Stevens</artist>',
    '<album>Tea for the Tillerman</album><totlen>299</totlen></status>'
  ].join(''));
  assert.equal(rp.isLiveRadio, false);
  assert.equal(rp.station, 'Mellow Mix');

  // Airable with explicit artist tag or totlen > 0 must NOT trigger Airable live-radio parser
  const airableWithDur = parseStatusXml([
    '<status etag="ad-1"><state>stream</state><service>Radio</service>',
    '<streamUrl>Airable:radio:https://x.airable.io/1</streamUrl><title1>Show</title1>',
    '<title2>Band - Track</title2><totlen>210</totlen></status>'
  ].join(''));
  assert.equal(airableWithDur.isLiveRadio, false);
});
