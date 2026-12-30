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
    assert.ok(fs.existsSync(path.join(tmpDir, 'js', 'dpad-nav.js')));
    assert.equal(fs.existsSync(path.join(tmpDir, 'js', 'tizen-nav.js')), false);
    assert.ok(fs.existsSync(path.join(tmpDir, 'js', 'app.js')));
    assert.equal(fs.existsSync(path.join(tmpDir, 'js', 'mock-bluos.js')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'js', 'demo-bootstrap.js')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'demo-assets')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Platform keyboard bridge & DpadNav Explicit Edit Mode on Android TV (locks inputs, glides past selects, exits on IME hide)', () => {
  const DpadNav = require('../js/dpad-nav.js');
  const kbCalls = [];
  const winListeners = new Map();
  const win = {
    AndroidTV: {
      showKeyboard: () => kbCalls.push('show'),
      hideKeyboard: () => kbCalls.push('hide')
    },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: (t, fn) => {
      const list = winListeners.get(t) || [];
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchEvent: (evt) => {
      (winListeners.get(evt.type) || []).forEach((fn) => fn(evt));
    }
  };

  assert.equal(Platform.showNativeKeyboard(win), true);
  assert.equal(Platform.hideNativeKeyboard(win), true);
  assert.deepEqual(kbCalls, ['show', 'hide']);
  kbCalls.length = 0;

  function makeEl(tag, id, rect, extra) {
    const attrs = new Map();
    const classes = new Set();
    const opts = extra || {};
    const el = {
      tagName: tag.toUpperCase(),
      id,
      type: opts.type || '',
      disabled: false,
      readOnly: Boolean(opts.readOnly),
      open: Boolean(opts.open),
      value: opts.value || '',
      parentNode: null,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      focus: () => { doc.activeElement = el; },
      blur: () => { if (doc.activeElement === el) doc.activeElement = doc.body; },
      getBoundingClientRect: () => rect
    };
    return el;
  }

  const body = makeEl('body', '', { left: 0, top: 0, right: 1920, bottom: 1080, width: 1920, height: 1080 });
  const dialog = makeEl('dialog', 'settings-dialog', { left: 200, top: 100, right: 1700, bottom: 980, width: 1500, height: 880 }, { open: true });
  const ipInput = makeEl('input', 'set-bluos-ip', { left: 300, top: 200, right: 700, bottom: 250, width: 400, height: 50 }, { type: 'text', value: '192.168.1.50' });
  const layoutSelect = makeEl('select', 'set-oled-layout', { left: 300, top: 300, right: 700, bottom: 350, width: 400, height: 50 });
  const nextBtn = makeEl('button', 'btn-save', { left: 300, top: 400, right: 500, bottom: 450, width: 200, height: 50 });
  ipInput.parentNode = dialog;
  layoutSelect.parentNode = dialog;
  nextBtn.parentNode = dialog;
  dialog.querySelectorAll = () => [ipInput, layoutSelect, nextBtn];

  const doc = {
    body,
    activeElement: ipInput,
    getElementById: (id) => (id === 'settings-dialog' ? dialog : null),
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {}
  };

  function keyEvt(key, keyCode) {
    return { key, keyCode, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  }

  const origPlatform = globalThis.BluOSTV && globalThis.BluOSTV.Platform;
  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.Platform = Platform;

  const nav = new DpadNav.DpadNavController({ enabled: true, document: doc, window: win });
  try {
    // 1. ArrowDown glides past ipInput (locking it) -> layoutSelect -> nextBtn
    const d1 = keyEvt('ArrowDown', 40);
    assert.equal(nav.handleKeyDown(d1), true);
    assert.equal(ipInput.readOnly, true);
    assert.equal(ipInput.getAttribute('inputmode'), 'none');
    assert.equal(doc.activeElement, layoutSelect);

    // 2. ArrowDown glides cleanly past <select> without stalling
    const d2 = keyEvt('ArrowDown', 40);
    assert.equal(nav.handleKeyDown(d2), true);
    assert.equal(d2.defaultPrevented, true);
    assert.equal(doc.activeElement, nextBtn);

    // 3. Enter on ipInput enters Edit Mode and calls AndroidTV.showKeyboard()
    doc.activeElement = ipInput;
    const enter = keyEvt('Enter', 13);
    assert.equal(nav.handleKeyDown(enter), true);
    assert.equal(ipInput.readOnly, false);
    assert.equal(ipInput.classList.contains('is-dpad-editing'), true);
    assert.deepEqual(kbCalls, ['show']);

    // 4. Native Gboard Back (bluos-ime-hidden) exits Edit Mode and re-locks input
    win.dispatchEvent({ type: 'bluos-ime-hidden' });
    assert.equal(nav.isEditingInput(), false);
    assert.equal(ipInput.readOnly, true);
    assert.equal(ipInput.classList.contains('is-dpad-editing'), false);
    assert.deepEqual(kbCalls, ['show', 'hide']);
  } finally {
    nav.destroy();
    globalThis.BluOSTV.Platform = origPlatform;
  }
});

test('DpadNav Proposal A: live tab switching, prose-only stage scrolling, and Up-at-top climbs back to active tab', () => {
  const DpadNav = require('../js/dpad-nav.js');

  function makeNode(tag, id, rect, classes) {
    const cls = new Set(classes || []);
    const node = {
      tagName: tag.toUpperCase(),
      id: id || '',
      disabled: false,
      hidden: false,
      parentNode: null,
      scrollTop: 0,
      scrollHeight: 1200,
      clientHeight: 500,
      clickedCount: 0,
      classList: {
        add: (c) => cls.add(c),
        remove: (c) => cls.delete(c),
        contains: (c) => cls.has(c)
      },
      getAttribute: () => null,
      hasAttribute: () => false,
      focus: () => { doc.activeElement = node; },
      blur: () => { if (doc.activeElement === node) doc.activeElement = doc.body; },
      click: () => { node.clickedCount += 1; },
      getBoundingClientRect: () => rect,
      querySelectorAll: () => []
    };
    return node;
  }

  const body = makeNode('body', '', { left: 0, top: 0, right: 1920, bottom: 1080, width: 1920, height: 1080 });
  const tab1 = makeNode('button', 'tab-lyrics', { left: 800, top: 120, right: 920, bottom: 170, width: 120, height: 50 }, ['stage-tab', 'is-active']);
  const tab2 = makeNode('button', 'tab-stories', { left: 940, top: 120, right: 1060, bottom: 170, width: 120, height: 50 }, ['stage-tab']);
  const proseView = makeNode('article', 'view-lyrics', { left: 800, top: 200, right: 1800, bottom: 900, width: 1000, height: 700 }, ['stage-view']);
  proseView.querySelectorAll = () => [];
  body.querySelectorAll = () => [tab1, tab2];

  const doc = {
    body,
    activeElement: body,
    getElementById: (id) => (id === 'view-lyrics' ? proseView : null),
    querySelector: (sel) => {
      if (sel === '.stage-view:not(.inactive)') return proseView;
      if (sel === '#stage-tabs .stage-tab.is-active') return tab1.classList.contains('is-active') ? tab1 : tab2;
      if (sel === '#stage-tabs .stage-tab') return tab1;
      return null;
    },
    addEventListener() {},
    removeEventListener() {}
  };

  function keyEvt(key, keyCode) {
    return { key, keyCode, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  }

  const selectedViews = [];
  const nav = new DpadNav.DpadNavController({
    enabled: true,
    document: doc,
    window: {},
    onSelectView: (viewId) => selectedViews.push(viewId)
  });

  // Expose data-view-id on tabs for synchronous onSelectView switching
  tab1.getAttribute = (k) => (k === 'data-view-id' ? 'lyrics' : null);
  tab2.getAttribute = (k) => (k === 'data-view-id' ? 'stories' : null);

  // Right from idle wakes on tab1, moves focus immediately to tab2 (NEVER snaps back to tab1),
  // calls onSelectView('stories') directly without calling .click(), and never focuses proseView.
  assert.equal(nav.handleKeyDown(keyEvt('ArrowRight', 39)), true);
  assert.equal(doc.activeElement, tab2);
  assert.deepEqual(selectedViews, ['stories']);
  assert.equal(tab2.clickedCount, 0);

  // Simulate active class update after view swap
  tab1.classList.remove('is-active');
  tab2.classList.add('is-active');

  // Down from active tab on prose-only view starts stage scrolling
  assert.equal(nav.handleKeyDown(keyEvt('ArrowDown', 40)), true);
  assert.equal(proseView.scrollTop, 220);

  // Up scrolls back to 0 first
  assert.equal(nav.handleKeyDown(keyEvt('ArrowUp', 38)), true);
  assert.equal(proseView.scrollTop, 0);

  // Up again at scrollTop === 0 climbs straight back onto the active tab (tab2)
  assert.equal(nav.handleKeyDown(keyEvt('ArrowUp', 38)), true);
  assert.equal(doc.activeElement, tab2);

  nav.destroy();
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
