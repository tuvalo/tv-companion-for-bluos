'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Platform = require('../js/platform.js');
const DpadNav = require('../js/dpad-nav.js');
const BluOS = require('../js/bluos.js');
const UIOnboarding = require('../js/ui-onboarding.js');

const ROOT_DIR = path.resolve(__dirname, '..');

function makeClassList() {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      const next = force === undefined ? !set.has(c) : Boolean(force);
      if (next) set.add(c);
      else set.delete(c);
      return next;
    },
    _set: set
  };
}

function makeFakeElement(tag, id, rect, extra) {
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  const opts = extra || {};
  const el = {
    tagName: tag.toUpperCase(),
    id: id || '',
    type: opts.type || '',
    disabled: Boolean(opts.disabled),
    readOnly: Boolean(opts.readOnly),
    hidden: Boolean(opts.hidden),
    open: Boolean(opts.open),
    checked: Boolean(opts.checked),
    value: opts.value || '',
    textContent: opts.textContent || '',
    parentNode: null,
    classList: makeClassList(),
    style: {},
    children,
    clickedCount: 0,
    focusedCount: 0,
    blurredCount: 0,
    get firstChild() {
      return children[0] || null;
    },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx !== -1) {
        children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    setAttribute(name, val) {
      attrs.set(name, String(val));
      if (name === 'open') el.open = true;
      if (name === 'hidden') el.hidden = true;
      if (name === 'class') {
        String(val).split(/\s+/).filter(Boolean).forEach((c) => el.classList.add(c));
      }
    },
    removeAttribute(name) {
      attrs.delete(name);
      if (name === 'open') el.open = false;
      if (name === 'hidden') el.hidden = false;
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      const list = listeners.get(evt.type) || [];
      list.forEach((fn) => fn(evt));
      return true;
    },
    click() {
      el.clickedCount += 1;
      el.dispatchEvent({ type: 'click', target: el });
    },
    focus() {
      el.focusedCount += 1;
      if (opts.doc) opts.doc.activeElement = el;
    },
    blur() {
      el.blurredCount += 1;
      if (opts.doc && opts.doc.activeElement === el) {
        opts.doc.activeElement = opts.doc.body;
      }
    },
    showModal() {
      el.open = true;
      attrs.set('open', '');
    },
    close() {
      el.open = false;
      attrs.delete('open');
      el.dispatchEvent({ type: 'close', target: el });
    },
    getBoundingClientRect() {
      return rect || { left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 };
    },
    scrollIntoView() {},
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    }
  };
  if (opts.attrs) {
    Object.entries(opts.attrs).forEach(([k, v]) => el.setAttribute(k, v));
  }
  if (opts.classes) {
    opts.classes.forEach((c) => el.classList.add(c));
  }
  return el;
}

function makeKeyEvent(key, keyCode) {
  return {
    key,
    keyCode,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    }
  };
}

test('Platform.detectPlatform handles Tizen, webOS, file:// tie-breaker, query overrides, and browser', () => {
  assert.equal(Platform.detectPlatform({ window: {}, navigator: { userAgent: 'Mozilla/5.0' }, location: { protocol: 'http:', search: '' } }), 'browser');
  assert.equal(Platform.detectPlatform({ window: { webOS: {} }, navigator: { userAgent: '' }, location: { protocol: 'file:', search: '' } }), 'webos');
  assert.equal(Platform.detectPlatform({ window: {}, navigator: { userAgent: 'Web0S; Linux/SmartTV' }, location: { protocol: 'http:', search: '' } }), 'webos');
  assert.equal(Platform.detectPlatform({ window: {}, navigator: { userAgent: 'Mozilla/5.0' }, location: { protocol: 'file:', search: '' } }), 'webos');

  // CRITICAL: Tizen packaged .wgt uses file:// and MUST resolve to 'tizen', never 'webos'
  assert.equal(Platform.detectPlatform({ window: { tizen: {} }, navigator: { userAgent: 'Mozilla/5.0' }, location: { protocol: 'file:', search: '' } }), 'tizen');
  assert.equal(Platform.detectPlatform({ window: { webapis: {} }, navigator: { userAgent: 'Mozilla/5.0' }, location: { protocol: 'file:', search: '' } }), 'tizen');
  assert.equal(Platform.detectPlatform({ window: {}, navigator: { userAgent: 'SMART-TV; LINUX; Tizen 5.0' }, location: { protocol: 'file:', search: '' } }), 'tizen');

  // Simulation query overrides
  assert.equal(Platform.detectPlatform({ window: {}, navigator: { userAgent: 'Chrome/120' }, location: { protocol: 'http:', search: '?platform=tizen' } }), 'tizen');
  assert.equal(Platform.detectPlatform({ window: {}, navigator: { userAgent: 'Chrome/120' }, location: { protocol: 'http:', search: '?foo=1&platform=webos' } }), 'webos');
  assert.equal(Platform.isDpadOnly({ window: {}, navigator: { userAgent: 'Chrome/120' }, location: { protocol: 'http:', search: '?platform=tizen' } }), true);
  assert.equal(Platform.isDpadOnly({ window: { webOS: {} }, navigator: { userAgent: 'Web0S' }, location: { protocol: 'file:', search: '' } }), false);
});

test('Platform.initRemoteKeys registers Tizen media keys with fallback and skips LG webOS', () => {
  const batchCalls = [];
  const tizenBatchWin = {
    tizen: {
      tvinputdevice: {
        registerKeyBatch: (keys) => batchCalls.push(keys)
      }
    }
  };
  assert.equal(Platform.initRemoteKeys(tizenBatchWin), true);
  assert.equal(batchCalls.length, 1);
  assert.ok(batchCalls[0].includes('MediaPlayPause'));
  assert.ok(batchCalls[0].includes('MediaTrackNext'));
  assert.ok(batchCalls[0].includes('MediaTrackPrevious'));

  // Per-key fallback when registerKeyBatch throws
  const singleKeys = [];
  const tizenFallbackWin = {
    tizen: {
      tvinputdevice: {
        registerKeyBatch: () => { throw new Error('batch unsupported'); },
        registerKey: (k) => singleKeys.push(k)
      }
    }
  };
  assert.equal(Platform.initRemoteKeys(tizenFallbackWin), true);
  assert.ok(singleKeys.includes('MediaPlayPause'));

  // No-op on LG webOS
  assert.equal(Platform.initRemoteKeys({ webOS: {} }), false);
});

test('Platform normalizes Tizen and LG remote key codes without altering LG Back (461)', () => {
  assert.equal(Platform.isBackKey({ key: '', keyCode: 461 }), true);
  assert.equal(Platform.isBackKey({ key: '', keyCode: 10009 }), true);
  assert.equal(Platform.isBackKey({ key: 'BrowserBack', keyCode: 0 }), true);
  assert.equal(Platform.isBackKey({ key: 'Escape', keyCode: 27 }), true);

  assert.equal(Platform.isHardwareBackKey({ key: '', keyCode: 461 }, { window: { webOS: {} } }), true);
  assert.equal(Platform.isHardwareBackKey({ key: '', keyCode: 10009 }, { window: { tizen: {} } }), true);
  assert.equal(Platform.isHardwareBackKey({ key: 'Escape', keyCode: 27 }, { window: { webOS: {} } }), false);
  assert.equal(Platform.isHardwareBackKey({ key: 'Escape', keyCode: 27 }, { location: { search: '?platform=tizen' } }), true);

  assert.equal(Platform.isPlayPauseKey({ key: '', keyCode: 10252 }), true);
  assert.equal(Platform.isPlayPauseKey({ key: '', keyCode: 415 }), true);
  assert.equal(Platform.isNextKey({ key: '', keyCode: 10233 }), true);
  assert.equal(Platform.isNextKey({ key: '', keyCode: 417 }), true);
  assert.equal(Platform.isPrevKey({ key: '', keyCode: 10232 }), true);
  assert.equal(Platform.isPrevKey({ key: '', keyCode: 412 }), true);
});

test('Platform native Tizen hooks & BluOS subnet hint prepend TV local IP /24', () => {
  const screenCalls = [];
  let exited = false;
  const tizenWin = {
    tizen: {
      application: {
        getCurrentApplication: () => ({ exit: () => { exited = true; } })
      }
    },
    webapis: {
      appcommon: {
        AppCommonScreenSaverState: { SCREEN_SAVER_OFF: 0, SCREEN_SAVER_ON: 1 },
        setScreenSaver: (val) => screenCalls.push(val)
      },
      network: {
        getIp: () => '10.20.30.44'
      }
    },
    location: { hostname: '' }
  };

  assert.equal(Platform.setNativeScreenSaverDisabled(true, tizenWin), true);
  assert.equal(Platform.setNativeScreenSaverDisabled(false, tizenWin), true);
  assert.deepEqual(screenCalls, [0, 1]);

  assert.equal(Platform.exitApp(tizenWin), true);
  assert.equal(exited, true);

  assert.equal(Platform.getLocalIp(tizenWin), '10.20.30.44');
  assert.equal(Platform.getLocalIp({ webapis: { network: { getIp: () => '0.0.0.0' } } }), '');

  const ctrl = new BluOS.BluOSController({ getSettings: () => ({ bluos: {} }) });
  const subnets = ctrl.deriveCandidateSubnets({ bluos: {} }, tizenWin);
  assert.equal(subnets[0], '10.20.30.');
  assert.ok(subnets.includes('192.168.1.'));
});

test('BluOSController._fetchWithTimeout rejects cleanly without AbortController (Chrome 63 / Tizen 5.0)', async () => {
  const origAbort = globalThis.AbortController;
  const origXhr = globalThis.XMLHttpRequest;
  globalThis.AbortController = undefined;

  let aborted = false;
  globalThis.XMLHttpRequest = function MockXhr() {
    this.open = () => {};
    this.abort = () => { aborted = true; };
    this.send = () => {
      setTimeout(() => {
        if (typeof this.ontimeout === 'function') this.ontimeout();
      }, 15);
    };
  };

  try {
    const ctrl = new BluOS.BluOSController({ getSettings: () => ({ bluos: { ip: '192.168.1.50' } }) });
    await assert.rejects(
      () => ctrl._fetchWithTimeout('http://192.168.1.50:11000/Status', 20, null, { bluos: {} }),
      (err) => err && err.name === 'TimeoutError'
    );
    assert.equal(aborted, true);
  } finally {
    globalThis.AbortController = origAbort;
    globalThis.XMLHttpRequest = origXhr;
  }
});

test('DpadNav Lean-Back + Focus Mode state machine: spatial nav, OLED mirror, inert filtering, Explicit Edit Mode, and Exit dialog', async () => {
  const body = makeFakeElement('body', 'body');
  const doc = {
    body,
    activeElement: body,
    createElement: (t) => makeFakeElement(t),
    getElementById: (id) => byIdMap.get(id) || null,
    querySelector: (sel) => {
      if (sel === '.remote-hints') return hintsEl;
      if (sel === '.stage-view:not(.inactive)') return activeView;
      if (sel === '#stage-tabs .stage-tab.is-active') return tabActive;
      return null;
    }
  };

  const hintsEl = makeFakeElement('div', '');
  const btnLeft = makeFakeElement('button', 'btn-prev', { left: 100, top: 600, right: 180, bottom: 660, width: 80, height: 60 }, { doc });
  const btnSettings = makeFakeElement('button', 'btn-settings', { left: 1700, top: 30, right: 1760, bottom: 80, width: 60, height: 50 }, { doc });
  const tabActive = makeFakeElement('button', 'tab-credits', { left: 800, top: 120, right: 940, bottom: 170, width: 140, height: 50 }, { doc, classes: ['stage-tab', 'is-active'] });
  const chip1 = makeFakeElement('button', 'chip-1', { left: 820, top: 260, right: 1020, bottom: 320, width: 200, height: 60 }, { doc });
  const inactiveContainer = makeFakeElement('article', 'view-lyrics', { left: 820, top: 260, right: 1020, bottom: 320, width: 200, height: 60 }, { classes: ['stage-view', 'inactive'], attrs: { inert: '' } });
  const hiddenChip = makeFakeElement('button', 'chip-hidden', { left: 820, top: 260, right: 1020, bottom: 320, width: 200, height: 60 }, { doc });
  inactiveContainer.appendChild(hiddenChip);

  const activeView = makeFakeElement('article', 'view-credits', { left: 800, top: 220, right: 1800, bottom: 900, width: 1000, height: 680 }, { classes: ['stage-view'] });
  activeView.appendChild(chip1);
  activeView.querySelectorAll = () => [chip1];

  const exitDialog = makeFakeElement('dialog', 'exit-confirm-dialog', { left: 700, top: 400, right: 1220, bottom: 620, width: 520, height: 220 }, { doc });
  const btnCancel = makeFakeElement('button', 'btn-exit-cancel', { left: 760, top: 530, right: 900, bottom: 580, width: 140, height: 50 }, { doc });
  const btnConfirm = makeFakeElement('button', 'btn-exit-confirm', { left: 960, top: 530, right: 1100, bottom: 580, width: 140, height: 50 }, { doc });
  exitDialog.appendChild(btnCancel);
  exitDialog.appendChild(btnConfirm);

  const settingsDialog = makeFakeElement('dialog', 'settings-dialog', { left: 400, top: 100, right: 1460, bottom: 900, width: 1060, height: 800 }, { doc });
  const ipInput = makeFakeElement('input', 'set-bluos-ip', { left: 460, top: 200, right: 860, bottom: 250, width: 400, height: 50 }, { doc, type: 'text' });
  const saveBtn = makeFakeElement('button', 'btn-scan-lan', { left: 460, top: 320, right: 640, bottom: 370, width: 180, height: 50 }, { doc });
  settingsDialog.appendChild(ipInput);
  settingsDialog.appendChild(saveBtn);
  settingsDialog.querySelectorAll = () => [ipInput, saveBtn];

  const byIdMap = new Map([
    ['btn-prev', btnLeft],
    ['btn-settings', btnSettings],
    ['view-credits', activeView],
    ['exit-confirm-dialog', exitDialog],
    ['btn-exit-cancel', btnCancel],
    ['btn-exit-confirm', btnConfirm],
    ['settings-dialog', settingsDialog],
    ['set-bluos-ip', ipInput],
    ['btn-scan-lan', saveBtn]
  ]);

  body.querySelectorAll = () => [btnLeft, btnSettings, tabActive, chip1, hiddenChip];

  // Disabled (LG webOS) ignores everything
  const lgNav = new DpadNav.DpadNavController({ enabled: false, document: doc, window: {} });
  assert.equal(lgNav.handleKeyDown(makeKeyEvent('Enter', 13)), false);

  let exited = false;
  const nav = new DpadNav.DpadNavController({
    enabled: true,
    document: doc,
    window: {},
    idleClearMs: 40,
    onConfirmExit: () => { exited = true; return true; }
  });

  // 1. Proposal A — Direct Spatial Zones: NO hidden OK gate.
  //    ArrowDown from idle wakes anchored on active View Tab and enters active stage chip immediately.
  assert.equal(nav.focusModeActive, false);
  const wakeDown = makeKeyEvent('ArrowDown', 40);
  assert.equal(nav.handleKeyDown(wakeDown), true);
  assert.equal(wakeDown.defaultPrevented, true);
  assert.equal(nav.focusModeActive, true);
  assert.equal(body.classList.contains('is-dpad-focus-mode'), true);
  assert.equal(doc.activeElement, chip1);

  // 2. Spatial nav moves geometrically Up -> tabActive, Right -> btnSettings, Down -> already-active tab (no switch!)
  assert.equal(nav.handleKeyDown(makeKeyEvent('ArrowUp', 38)), true);
  assert.equal(doc.activeElement, tabActive);
  assert.equal(nav.handleKeyDown(makeKeyEvent('ArrowUp', 38)), true);
  assert.equal(doc.activeElement, btnSettings);
  assert.equal(nav.handleKeyDown(makeKeyEvent('ArrowDown', 40)), true);
  assert.equal(doc.activeElement, tabActive);
  assert.equal(tabActive.clickedCount, 0);

  // 3. Past leftmost tab edge crosses directly to Left Controls (btnLeft)
  assert.equal(nav.handleKeyDown(makeKeyEvent('ArrowLeft', 37)), true);
  assert.equal(doc.activeElement, btnLeft);

  // 4. OLED mirror swap test: findNextFocusable adapts purely via rect coordinates
  const leftPanelBtn = makeFakeElement('button', 'p-left', { left: 100, top: 300, right: 200, bottom: 350, width: 100, height: 50 });
  const rightPanelBtn = makeFakeElement('button', 'p-right', { left: 1200, top: 300, right: 1300, bottom: 350, width: 100, height: 50 });
  assert.equal(DpadNav.findNextFocusable(rightPanelBtn, 'left', [leftPanelBtn, rightPanelBtn]), leftPanelBtn);
  assert.equal(DpadNav.findNextFocusable(leftPanelBtn, 'right', [leftPanelBtn, rightPanelBtn]), rightPanelBtn);

  // 5. Back hides focus ring; second root Back returns false for Exit Confirmation
  assert.equal(nav.handleKeyDown(makeKeyEvent('', 10009)), true);
  assert.equal(nav.focusModeActive, false);
  assert.equal(body.classList.contains('is-dpad-focus-mode'), false);
  assert.equal(nav.handleKeyDown(makeKeyEvent('', 10009)), false);

  // 6. Idle timer auto-clears Focus Mode on main stage
  nav.enterFocusMode(chip1);
  assert.equal(nav.focusModeActive, true);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(nav.focusModeActive, false);

  // 7. Settings modal Explicit Edit Mode:
  //    - While browsing, inputs stay locked readOnly so Down/Left/Right glide freely without opening IME
  //    - Pressing Enter unlocks input for editing (Left preserves cursor)
  //    - Pressing Back exits edit mode and re-locks input WITHOUT closing Settings
  settingsDialog.showModal();
  doc.activeElement = ipInput;
  const browseLeftEvt = makeKeyEvent('ArrowLeft', 37);
  assert.equal(nav.handleKeyDown(browseLeftEvt), true);
  assert.equal(browseLeftEvt.defaultPrevented, true);
  assert.equal(ipInput.readOnly, true);

  // Press Enter to enter Edit Mode
  const enterEditEvt = makeKeyEvent('Enter', 13);
  assert.equal(nav.handleKeyDown(enterEditEvt), true);
  assert.equal(enterEditEvt.defaultPrevented, true);
  assert.equal(ipInput.readOnly, false);
  assert.equal(nav.isEditingInput(), true);

  // Left inside Edit Mode preserves text cursor movement
  const editLeftEvt = makeKeyEvent('ArrowLeft', 37);
  assert.equal(nav.handleKeyDown(editLeftEvt), true);
  assert.equal(editLeftEvt.defaultPrevented, false);

  // Back exits Edit Mode without closing Settings
  const backEditEvt = makeKeyEvent('', 10009);
  assert.equal(nav.handleKeyDown(backEditEvt), true);
  assert.equal(backEditEvt.defaultPrevented, true);
  assert.equal(ipInput.readOnly, true);
  assert.equal(nav.isEditingInput(), false);

  // Down moves cleanly to next control
  const downEvt = makeKeyEvent('ArrowDown', 40);
  assert.equal(nav.handleKeyDown(downEvt), true);
  assert.equal(downEvt.defaultPrevented, true);
  assert.equal(doc.activeElement, saveBtn);
  settingsDialog.close();

  // 8. Exit Confirmation dialog: Cancel default-focused, ArrowRight -> Confirm, Enter exits
  assert.equal(nav.openExitConfirmDialog(), true);
  assert.equal(doc.activeElement, btnCancel);
  assert.equal(nav.handleKeyDown(makeKeyEvent('', 10009)), true);
  assert.equal(nav.isExitConfirmOpen(), false);
  nav.openExitConfirmDialog();
  nav.handleKeyDown(makeKeyEvent('ArrowRight', 39));
  assert.equal(doc.activeElement, btnConfirm);
  nav.handleKeyDown(makeKeyEvent('Enter', 13));
  assert.equal(exited, true);

  nav.destroy();
});

test('UIOnboarding exports SmartThings URLs and uses 4 steps on Tizen vs 5 steps on LG webOS', () => {
  assert.ok(UIOnboarding.SMARTTHINGS_IOS_URL.includes('smartthings'));
  assert.ok(UIOnboarding.SMARTTHINGS_ANDROID_URL.includes('oneconnect'));
  assert.deepEqual(UIOnboarding.getOnboardingSteps(false).map((s) => s.id), ['player', 'gemini', 'listenbrainz', 'ready']);
  assert.deepEqual(UIOnboarding.getOnboardingSteps(true).map((s) => s.id), ['player', 'gemini', 'listenbrainz', 'lg-tv', 'ready']);
});

test('css/styles.css has zero Chrome 63-incompatible :has(), :where(), :is(), or inset: rules and splits :popover-open fallback', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'css', 'styles.css'), 'utf8');
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/:has\(/.test(withoutComments), false, 'css/styles.css must not use :has()');
  assert.equal(/:where\(/.test(withoutComments), false, 'css/styles.css must not use :where()');
  assert.equal(/:is\(/.test(withoutComments), false, 'css/styles.css must not use :is()');
  assert.equal(/\binset\s*:/.test(withoutComments), false, 'css/styles.css must not use inset: shorthand');
  assert.ok(withoutComments.includes('.signal-path-popover.is-popover-open'));
  assert.ok(withoutComments.includes('html.no-flex-gap'));
  assert.ok(withoutComments.includes('body.is-dpad-focus-mode :focus'));
  assert.ok(withoutComments.includes('body.is-lg-tv #tv-shell'));
  assert.ok(withoutComments.includes('.view-chip.is-checked'));
});

test('BluOSController.scanSubnetForBluOS deduplicates concurrent scans, replays progress, and resets after completion', async () => {
  const ipFetchCounts = new Map();
  let releaseFirstBatch;
  const firstBatchGate = new Promise((resolve) => { releaseFirstBatch = resolve; });

  const mockFetch = async (url) => {
    const m = String(url).match(/^http:\/\/([^:]+):/);
    const ip = m ? m[1] : url;
    ipFetchCounts.set(ip, (ipFetchCounts.get(ip) || 0) + 1);
    if (ip === '192.168.50.1') {
      await firstBatchGate;
    }
    if (ip === '192.168.50.30') {
      return {
        ok: true,
        status: 200,
        text: async () => '<SyncStatus mac="AA:BB:CC:DD:EE:FF" name="Living Room" model="POWERNODE" brand="Bluesound" volume="40" mute="0" etag="1"/>'
      };
    }
    return { ok: false, status: 404, text: async () => '' };
  };

  const ctrl = new BluOS.BluOSController({
    getSettings: () => ({ bluos: { port: 11000 } }),
    saveSettings: () => {},
    fetchFn: mockFetch
  });

  const progressA = [];
  const progressB = [];
  const scanOpts = { prefixes: ['192.168.50.'], port: 11000, batchSize: 16, timeoutMs: 200 };

  const pA = ctrl.scanSubnetForBluOS({ ...scanOpts, onProgress: (p) => progressA.push(p) });
  // Trigger a second concurrent scan while the first batch is still in flight
  const pB = ctrl.scanSubnetForBluOS({ ...scanOpts, onProgress: (p) => progressB.push(p) });

  assert.equal(pA, pB, 'Concurrent identical scans must share the exact same promise');

  releaseFirstBatch();
  const [resA, resB] = await Promise.all([pA, pB]);

  assert.equal(resA.ip, '192.168.50.30');
  assert.equal(resB.ip, '192.168.50.30');
  assert.ok(progressA.length > 0 && progressB.length > 0);
  assert.equal(progressA.length, progressB.length);
  for (const [ip, count] of ipFetchCounts.entries()) {
    assert.equal(count, 1, `Expected single fetch per IP during deduplicated scan, got ${count} for ${ip}`);
  }

  // Subsequent scan after completion executes fresh
  const progressC = [];
  const pC = ctrl.scanSubnetForBluOS({ ...scanOpts, onProgress: (p) => progressC.push(p) });
  assert.notEqual(pC, pA);
  const resC = await pC;
  assert.equal(resC.ip, '192.168.50.30');
  assert.equal(ipFetchCounts.get('192.168.50.30'), 2);
});

test('serve.js getLanSubnets filters RFC1918 subnets and /api/network-info serves JSON', async () => {
  const { createServer, getLanSubnets } = require('../scripts/serve.js');
  const filtered = getLanSubnets([
    '169.254.12.34',
    '8.8.8.8',
    '172.20.10.5',
    '10.0.0.15',
    '192.168.50.100',
    '192.168.50.200',
    '172.32.0.1'
  ]);
  assert.deepEqual(filtered, ['192.168.50.', '10.0.0.', '172.20.10.']);

  const server = createServer({ quiet: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${origin}/api/network-info`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.ok(Array.isArray(data.subnets));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Platform.getWebOSLocalIpAsync & getLocalSubnetsAsync follow Tizen -> webOS Luna -> /api/network-info priority', async () => {
  const webosWin = {
    webOS: {
      service: {
        request: (_uri, opts) => {
          opts.onSuccess({
            wired: { state: 'disconnected', ipAddress: '' },
            wifi: { state: 'connected', ipAddress: '192.168.50.42' }
          });
        }
      }
    }
  };
  assert.equal(await Platform.getWebOSLocalIpAsync(webosWin, 200), '192.168.50.42');

  const failingWebosWin = {
    webOS: {
      service: {
        request: (_uri, opts) => opts.onFailure({ errorText: 'denied' })
      }
    }
  };
  assert.equal(await Platform.getWebOSLocalIpAsync(failingWebosWin, 200), '');

  // Priority 1: Tizen getIp() wins over Luna & HTTP
  let httpCalled = false;
  const tizenSubnets = await Platform.getLocalSubnetsAsync({
    window: {
      tizen: {},
      webapis: { network: { getIp: () => '10.10.20.30' } },
      webOS: webosWin.webOS
    },
    location: { protocol: 'http:', search: '' },
    fetchFn: async () => { httpCalled = true; return { ok: true, json: async () => ({ subnets: ['192.168.1.'] }) }; }
  });
  assert.deepEqual(tizenSubnets, ['10.10.20.']);
  assert.equal(httpCalled, false);

  // Priority 2: LG webOS Luna wins over HTTP
  const webosSubnets = await Platform.getLocalSubnetsAsync({
    window: webosWin,
    location: { protocol: 'http:', search: '' },
    fetchFn: async () => { httpCalled = true; return { ok: true, json: async () => ({ subnets: ['192.168.1.'] }) }; }
  });
  assert.deepEqual(webosSubnets, ['192.168.50.']);
  assert.equal(httpCalled, false);

  // Priority 3: /api/network-info fallback on plain HTTP browser
  const serverSubnets = await Platform.getLocalSubnetsAsync({
    window: {},
    location: { protocol: 'http:', search: '' },
    fetchFn: async (url) => {
      assert.equal(url, '/api/network-info');
      httpCalled = true;
      return { ok: true, json: async () => ({ ok: true, subnets: ['192.168.50.', '10.0.0.'] }) };
    }
  });
  assert.equal(httpCalled, true);
  assert.deepEqual(serverSubnets, ['192.168.50.', '10.0.0.']);
});

test('BluOSController.probeGatewaySubnets ranks responding router first and scanSubnetForBluOS deduplicates during async resolution', async () => {
  const ctrl = new BluOS.BluOSController({ getSettings: () => ({ bluos: {} }) });
  const probeOpts = [];
  const winners = await ctrl.probeGatewaySubnets(
    ['192.168.1.', '192.168.50.', '10.0.0.'],
    120,
    async (url, opts) => {
      probeOpts.push(opts);
      if (url === 'http://192.168.50.1/') {
        return { type: 'opaque' };
      }
      throw new Error('unreachable');
    }
  );
  assert.deepEqual(winners, ['192.168.50.']);
  assert.ok(probeOpts.length === 3 && probeOpts.every((o) => o && o.redirect === 'manual' && o.mode === 'no-cors'));

  let releaseDetect;
  const detectGate = new Promise((resolve) => { releaseDetect = resolve; });
  const origGetLocal = Platform.getLocalSubnetsAsync;
  Platform.getLocalSubnetsAsync = async () => {
    await detectGate;
    return ['192.168.50.'];
  };

  const scannedOrder = [];
  const scanCtrl = new BluOS.BluOSController({
    getSettings: () => ({ bluos: { port: 11000 } }),
    saveSettings: () => {},
    window: { location: { hostname: 'localhost' } },
    fetchFn: async (url) => {
      const m = String(url).match(/^http:\/\/([^:]+):/);
      const ip = m ? m[1] : url;
      scannedOrder.push(ip);
      if (ip === '192.168.50.7') {
        return {
          ok: true,
          status: 200,
          text: async () => '<SyncStatus mac="11:22:33:44:55:66" name="Study" model="NODE" brand="Bluesound" volume="30" mute="0" etag="2"/>'
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }
  });

  try {
    const p1 = scanCtrl.scanSubnetForBluOS({ port: 11000, batchSize: 16, timeoutMs: 200 });
    const p2 = scanCtrl.scanSubnetForBluOS({ port: 11000, batchSize: 16, timeoutMs: 200 });
    assert.equal(p1, p2, 'Concurrent auto-subnet scans must deduplicate before async detection resolves');
    releaseDetect();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ip, '192.168.50.7');
    assert.equal(r2.ip, '192.168.50.7');
    assert.ok(scannedOrder[0].startsWith('192.168.50.'), `Expected 192.168.50.x to be scanned first, got ${scannedOrder[0]}`);
  } finally {
    Platform.getLocalSubnetsAsync = origGetLocal;
  }
});

test('tizen/config.xml targets tv-samsung 5.0+ with public-only privileges and LAN/API CSP', () => {
  const xmlPath = path.join(ROOT_DIR, 'tizen', 'config.xml');
  assert.ok(fs.existsSync(xmlPath));
  const xml = fs.readFileSync(xmlPath, 'utf8');
  assert.ok(xml.includes('required_version="5.0"'));
  assert.ok(xml.includes('<tizen:profile name="tv-samsung"/>'));
  assert.ok(xml.includes('<access origin="*" subdomains="true"/>'));
  assert.ok(xml.includes('http://tizen.org/privilege/internet'));
  assert.ok(xml.includes('http://tizen.org/privilege/tv.inputdevice'));
  assert.ok(xml.includes('http://developer.samsung.com/privilege/network.public'));
  assert.ok(xml.includes('http://tizen.org/privilege/application.launch'));
  assert.equal(/partner/i.test(xml), false, 'config.xml must use public-level privileges only');
  assert.ok(xml.includes('connect-src'));
  assert.ok(xml.includes('img-src'));
});

test('scripts/build-tizen.js stages prod & --with-demo bundles, injects $WEBAPIS, emits valid .wgt ZIP, and leaves root index.html untouched', () => {
  const os = require('node:os');
  const { buildTizenSite } = require('../scripts/build-tizen.js');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));

  const rootHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.equal(rootHtml.includes('$WEBAPIS'), false, 'Root index.html must not contain $WEBAPIS');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bluos-tizen-build-'));
  try {
    // 1. Production build
    const prod = buildTizenSite({ outDir: path.join(tmpRoot, 'tizen'), wgtDir: tmpRoot });
    assert.equal(path.basename(prod.wgtPath), `io.github.tuvalo.bluoscompanion_${pkg.version}_tizen.wgt`);
    assert.ok(fs.existsSync(path.join(prod.outDir, 'config.xml')));
    assert.ok(fs.existsSync(path.join(prod.outDir, 'icon.png')));
    assert.ok(fs.existsSync(path.join(prod.outDir, 'css', 'styles.css')));
    assert.ok(fs.existsSync(path.join(prod.outDir, 'js', 'platform.js')));
    assert.ok(fs.existsSync(path.join(prod.outDir, 'js', 'dpad-nav.js')));
    assert.equal(fs.existsSync(path.join(prod.outDir, 'js', 'tizen-nav.js')), false);
    assert.ok(fs.existsSync(path.join(prod.outDir, 'js', 'app.js')));
    assert.equal(fs.existsSync(path.join(prod.outDir, 'js', 'mock-bluos.js')), false);
    assert.equal(fs.existsSync(path.join(prod.outDir, 'js', 'demo-bootstrap.js')), false);
    assert.equal(fs.existsSync(path.join(prod.outDir, 'demo-assets')), false);

    const stagedCfg = fs.readFileSync(path.join(prod.outDir, 'config.xml'), 'utf8');
    assert.ok(stagedCfg.includes(`version="${pkg.version}"`));

    const stagedHtml = fs.readFileSync(path.join(prod.outDir, 'index.html'), 'utf8');
    const webapisIdx = stagedHtml.indexOf('$WEBAPIS/webapis/webapis.js');
    const platIdx = stagedHtml.indexOf('./js/platform.js');
    assert.ok(webapisIdx !== -1 && platIdx !== -1 && webapisIdx < platIdx);
    assert.equal(stagedHtml.includes('mock-bluos.js'), false);

    const wgtBuf = fs.readFileSync(prod.wgtPath);
    assert.equal(wgtBuf[0], 0x50);
    assert.equal(wgtBuf[1], 0x4b);
    assert.equal(wgtBuf[2], 0x03);
    assert.equal(wgtBuf[3], 0x04);

    // 2. Demo build
    const demo = buildTizenSite({ withDemo: true, outDir: path.join(tmpRoot, 'tizen-demo'), wgtDir: tmpRoot });
    assert.equal(path.basename(demo.wgtPath), `io.github.tuvalo.bluoscompanion_${pkg.version}_tizen_demo.wgt`);
    assert.ok(fs.existsSync(path.join(demo.outDir, 'js', 'mock-bluos.js')));
    assert.ok(fs.existsSync(path.join(demo.outDir, 'js', 'demo-bootstrap.js')));
    assert.ok(fs.existsSync(path.join(demo.outDir, 'demo-assets', 'cover-northern-telemetry.jpg')));
    const demoHtml = fs.readFileSync(path.join(demo.outDir, 'index.html'), 'utf8');
    assert.ok(demoHtml.includes('mock-bluos.js'));
    assert.ok(demoHtml.includes('demo-bootstrap.js'));
    assert.ok(demoHtml.includes('id="exit-confirm-dialog"'));
    assert.equal(/<body[^>]*\bis-web-demo\b/.test(demoHtml), false, 'Tizen demo build must keep TV UI & exit dialog active');

    // 3. Release workflow publishes .wgt alongside .ipk; Apps2Samsung guide present; Docker clutter removed
    const releaseYml = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', 'release.yml'), 'utf8');
    assert.ok(releaseYml.includes('npm run build:tizen'));
    assert.ok(releaseYml.includes('*.wgt'));
    assert.ok(releaseYml.includes('*.ipk'));
    const guide = fs.readFileSync(path.join(ROOT_DIR, 'docs', 'SETUP_TIZEN.md'), 'utf8');
    assert.ok(guide.includes('Apps2Samsung'));
    assert.equal(fs.existsSync(path.join(ROOT_DIR, 'docker')), false);
    assert.equal(fs.existsSync(path.join(ROOT_DIR, '.dockerignore')), false);
    assert.equal(fs.existsSync(path.join(ROOT_DIR, '.github', 'workflows', 'tizen-docker.yml')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('DemoBootstrap.initWebDemo skips is-web-demo class on Tizen while still enabling Demo Mode', () => {
  const { initWebDemo } = require('../js/demo-bootstrap.js');
  const Config = require('../js/config.js');

  function makeStorage() {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k)
    };
  }

  // Tizen --with-demo build: demo enabled, NO is-web-demo class
  const tizenClasses = new Set();
  const tizenLocal = makeStorage();
  initWebDemo({
    document: { body: { classList: { add: (c) => tizenClasses.add(c) } } },
    Config,
    Platform: { isTizen: () => true },
    storage: tizenLocal,
    sessionStorage: makeStorage()
  });
  assert.equal(tizenClasses.has('is-web-demo'), false);
  assert.equal(Config.loadSettings(tizenLocal).demo.enabled, true);

  // Regular web browser demo: adds is-web-demo class
  const webClasses = new Set();
  const webLocal = makeStorage();
  initWebDemo({
    document: { body: { classList: { add: (c) => webClasses.add(c) } } },
    Config,
    Platform: { isTizen: () => false },
    storage: webLocal,
    sessionStorage: makeStorage()
  });
  assert.equal(webClasses.has('is-web-demo'), true);
  assert.equal(Config.loadSettings(webLocal).demo.enabled, true);
});

test('DpadNav scopes D-pad focus inside open player-switcher-popover and delegates Back to close it', () => {
  const doc = {
    body: null,
    activeElement: null,
    getElementById: (id) => byIdMap.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [row1, row2, outsideBtn],
    createElement: (tag) => makeFakeElement(tag, '')
  };
  const row1 = makeFakeElement('button', 'ps-1', { left: 40, top: 80, right: 260, bottom: 128, width: 220, height: 48 }, { doc });
  const row2 = makeFakeElement('button', 'ps-2', { left: 40, top: 136, right: 260, bottom: 184, width: 220, height: 48 }, { doc });
  const outsideBtn = makeFakeElement('button', 'btn-settings', { left: 1600, top: 20, right: 1648, bottom: 68, width: 48, height: 48 }, { doc });
  const popover = makeFakeElement('div', 'player-switcher-popover', { left: 32, top: 72, right: 272, bottom: 212, width: 240, height: 140 }, { doc });
  popover.appendChild(row1);
  popover.appendChild(row2);
  popover.querySelectorAll = () => [row1, row2];
  const body = makeFakeElement('body', '', { left: 0, top: 0, right: 1920, bottom: 1080, width: 1920, height: 1080 }, { doc });
  body.appendChild(popover);
  body.appendChild(outsideBtn);
  doc.body = body;
  doc.activeElement = row1;
  const byIdMap = new Map([
    ['player-switcher-popover', popover],
    ['btn-settings', outsideBtn],
    ['ps-1', row1],
    ['ps-2', row2]
  ]);

  const nav = new DpadNav.DpadNavController({
    enabled: true,
    document: doc,
    window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    isPlayerSwitcherOpen: () => true
  });

  nav.enterFocusMode();
  assert.equal(doc.activeElement, row1);

  // ArrowDown moves to row2; ArrowRight must NOT escape to outsideBtn
  nav.handleKeyDown(makeKeyEvent('ArrowDown', 40));
  assert.equal(doc.activeElement, row2);
  nav.handleKeyDown(makeKeyEvent('ArrowRight', 39));
  assert.equal(doc.activeElement, row2);

  // Back returns false so AppController closes the popover
  assert.equal(nav.handleKeyDown(makeKeyEvent('', 10009)), false);
  nav.destroy();
});
