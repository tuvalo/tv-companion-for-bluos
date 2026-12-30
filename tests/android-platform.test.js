'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Platform = require('../js/platform.js');
const UIOnboarding = require('../js/ui-onboarding.js');
const {
  buildAndroidHtml,
  computeVersionCode,
  stageAndroidAssets
} = require('../scripts/build-android.js');

const ROOT_DIR = path.resolve(__dirname, '..');

function makeClassList() {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
    _set: set
  };
}

test('Platform detects Android TV / Google TV via bridge, UA, and query override before file://', () => {
  assert.equal(
    Platform.detectPlatform({
      window: { AndroidTV: {} },
      navigator: { userAgent: 'Mozilla/5.0' },
      location: { protocol: 'file:', search: '' }
    }),
    'androidtv'
  );

  assert.equal(
    Platform.detectPlatform({
      window: {},
      navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14) BluOSAndroidTV/1.0' },
      location: { protocol: 'file:', search: '' }
    }),
    'androidtv'
  );

  assert.equal(
    Platform.detectPlatform({
      window: {},
      navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 12; BRAVIA 4K VH2)' },
      location: { protocol: 'https:', search: '' }
    }),
    'androidtv'
  );

  assert.equal(
    Platform.detectPlatform({
      window: {},
      navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' },
      location: { protocol: 'http:', search: '?platform=androidtv' }
    }),
    'androidtv'
  );

  // Regular Android phone must NOT be classified as Android TV
  assert.equal(
    Platform.detectPlatform({
      window: {},
      navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/135.0.0.0 Mobile' },
      location: { protocol: 'https:', search: '' }
    }),
    'browser'
  );

  const env = {
    window: { AndroidTV: {} },
    navigator: { userAgent: 'Mozilla/5.0 BluOSAndroidTV/1.0' },
    location: { protocol: 'http:', search: '' }
  };
  assert.equal(Platform.isAndroidTV(env), true);
  assert.equal(Platform.isTizen(env), false);
  assert.equal(Platform.isWebOS(env), false);
  assert.equal(Platform.isTv(env), true);
  assert.equal(Platform.isDpadOnly(env), true);
});

test('Platform.applyPlatformClasses adds is-tv and is-android-tv on Android TV', () => {
  const htmlClasses = makeClassList();
  const bodyClasses = makeClassList();
  const doc = {
    documentElement: { classList: htmlClasses },
    body: { classList: bodyClasses }
  };

  const detected = Platform.applyPlatformClasses(doc, {
    window: { AndroidTV: {} },
    navigator: { userAgent: 'Mozilla/5.0 BluOSAndroidTV/1.0' },
    location: { protocol: 'http:', search: '' }
  });

  assert.equal(detected, 'androidtv');
  assert.equal(htmlClasses.contains('is-tv'), true);
  assert.equal(htmlClasses.contains('is-android-tv'), true);
  assert.equal(bodyClasses.contains('is-tv'), true);
  assert.equal(bodyClasses.contains('is-android-tv'), true);
});

test('Platform native hooks delegate to window.AndroidTV bridge and skip /api/network-info', async () => {
  const calls = [];
  const win = {
    AndroidTV: {
      setKeepScreenOn: (active) => calls.push(['keepScreenOn', active]),
      exitApp: () => calls.push(['exitApp']),
      getLocalIp: () => '192.168.1.42'
    }
  };

  assert.equal(Platform.setNativeScreenSaverDisabled(true, win), true);
  assert.equal(Platform.setNativeScreenSaverDisabled(false, win), true);
  assert.equal(Platform.exitApp(win), true);
  assert.equal(Platform.getLocalIp(win), '192.168.1.42');
  assert.deepEqual(calls, [
    ['keepScreenOn', true],
    ['keepScreenOn', false],
    ['exitApp']
  ]);

  let fetchedNetworkInfo = false;
  const subnets = await Platform.getLocalSubnetsAsync({
    window: { AndroidTV: {} },
    navigator: { userAgent: 'BluOSAndroidTV/1.0' },
    location: { protocol: 'http:', search: '' },
    fetchFn: async () => {
      fetchedNetworkInfo = true;
      return { ok: true, json: async () => ({ subnets: ['10.0.0.'] }) };
    }
  });
  assert.equal(fetchedNetworkInfo, false);
  assert.deepEqual(subnets, []);

  const subnetsWithIp = await Platform.getLocalSubnetsAsync({
    window: win,
    navigator: { userAgent: 'BluOSAndroidTV/1.0' },
    location: { protocol: 'http:', search: '' }
  });
  assert.deepEqual(subnetsWithIp, ['192.168.1.']);
});

test('UIOnboarding skips LG TV step and shows Google TV phone keyboard URLs on Android TV', () => {
  const steps = UIOnboarding.getOnboardingSteps(false);
  assert.equal(steps.length, 4);
  assert.equal(steps.some((s) => s.id === 'lg-tv'), false);

  const onboardingSrc = fs.readFileSync(path.join(ROOT_DIR, 'js', 'ui-onboarding.js'), 'utf8');
  assert.ok(onboardingSrc.includes('https://apps.apple.com/app/google-tv/id746894884'));
  assert.ok(onboardingSrc.includes('https://play.google.com/store/apps/details?id=com.google.android.videos'));
  assert.equal(typeof UIOnboarding.isAndroidTVAppRuntime, 'function');
});

test('build-android.js rewrites viewport to 1920px, excludes demo assets, and computes monotonic versionCodes', () => {
  const rawHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const androidHtml = buildAndroidHtml(rawHtml);
  assert.ok(androidHtml.includes('<meta name="viewport" content="width=1920, user-scalable=no">'));
  assert.equal(androidHtml.includes('width=device-width'), false);

  assert.equal(computeVersionCode('1.3.0-beta.1'), 1030001);
  assert.equal(computeVersionCode('1.3.0-beta.2'), 1030002);
  assert.equal(computeVersionCode('1.3.0-rc.1'), 1030050);
  assert.equal(computeVersionCode('1.3.0'), 1030099);
  assert.ok(computeVersionCode('1.3.0-beta.1') < computeVersionCode('1.3.0-beta.2'));
  assert.ok(computeVersionCode('1.3.0-beta.2') < computeVersionCode('1.3.0-rc.1'));
  assert.ok(computeVersionCode('1.3.0-rc.1') < computeVersionCode('1.3.0'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluos-android-stage-'));
  try {
    stageAndroidAssets({ outDir: tmpDir });
    assert.ok(fs.existsSync(path.join(tmpDir, 'index.html')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'css', 'styles.css')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'js', 'platform.js')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'js', 'app.js')));
    assert.equal(fs.existsSync(path.join(tmpDir, 'js', 'mock-bluos.js')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'js', 'demo-bootstrap.js')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'demo-assets')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UIManager.applyTvSafeArea hides #btn-fullscreen on Android TV (.apk) and Tizen (.wgt), keeps it on http browser / webOS browser', () => {
  const UI = require('../js/ui.js');
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origBluOSTV = globalThis.BluOSTV;

  function runScenario({ protocol, isTizen, isAndroidTV, isWebOS }) {
    const fsBtn = {
      hidden: false,
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = String(v); }
    };
    const fsGlyph = { textContent: '', firstChild: null, appendChild() {}, removeChild() {} };
    const docEl = {
      style: { setProperty() {} },
      requestFullscreen() {}
    };
    globalThis.document = {
      documentElement: docEl,
      body: { classList: { contains: () => false } },
      getElementById: (id) => (id === 'btn-fullscreen' ? fsBtn : (id === 'fullscreen-glyph' ? fsGlyph : null)),
      querySelector: () => null,
      createElementNS: () => ({ setAttribute() {}, appendChild() {} })
    };
    globalThis.window = {
      location: { protocol },
      innerHeight: 1080,
      scrollY: 0,
      scrollTo() {},
      matchMedia: () => ({ matches: false })
    };
    const savedPlatform = globalThis.BluOSTV.Platform;
    globalThis.BluOSTV.Platform = {
      isTizen: () => Boolean(isTizen),
      isAndroidTV: () => Boolean(isAndroidTV),
      isWebOS: () => Boolean(isWebOS)
    };
    try {
      UI.applyTvSafeArea();
    } finally {
      globalThis.BluOSTV.Platform = savedPlatform;
    }
    return fsBtn.hidden;
  }

  try {
    // Android TV APK over http://localhost/ -> hidden
    assert.equal(runScenario({ protocol: 'http:', isAndroidTV: true }), true);
    // Tizen WGT over http:// or file:// -> hidden
    assert.equal(runScenario({ protocol: 'http:', isTizen: true }), true);
    assert.equal(runScenario({ protocol: 'file:', isTizen: true }), true);
    // LG webOS IPK over file:// -> hidden
    assert.equal(runScenario({ protocol: 'file:', isWebOS: true }), true);
    // LG webOS TV Browser over http:// -> visible
    assert.equal(runScenario({ protocol: 'http:', isWebOS: true }), false);
    // Desktop browser over http:// -> visible
    assert.equal(runScenario({ protocol: 'http:' }), false);
  } finally {
    globalThis.document = origDoc;
    globalThis.window = origWin;
    globalThis.BluOSTV = origBluOSTV;
  }
});
