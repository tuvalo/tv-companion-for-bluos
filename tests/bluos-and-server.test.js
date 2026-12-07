'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const MockBluOS = require('../js/mock-bluos.js');
const {
  parseSyncStatusXml,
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
