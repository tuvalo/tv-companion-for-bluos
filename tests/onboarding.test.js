'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Config = require('../js/config.js');
const UI = require('../js/ui.js');
const UIOnboarding = require('../js/ui-onboarding.js');

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); }
  };
}

function createMockElement(tagName, id) {
  const attrs = Object.create(null);
  const classes = new Set();
  const listeners = Object.create(null);
  const styleProps = Object.create(null);
  const node = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: id || '',
    type: '',
    value: '',
    href: '',
    target: '',
    rel: '',
    checked: false,
    disabled: false,
    hidden: false,
    open: false,
    textContent: '',
    children: [],
    parentNode: null,
    style: {
      setProperty(k, v) { styleProps[k] = v; },
      removeProperty(k) { delete styleProps[k]; },
      getProperty(k) { return styleProps[k]; }
    },
    classList: {
      add(...names) { names.forEach((n) => classes.add(n)); },
      remove(...names) { names.forEach((n) => classes.delete(n)); },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
          return classes.has(name);
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
      contains(name) { return classes.has(name); }
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k === 'id') node.id = String(v);
      if (k === 'open') node.open = true;
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    removeAttribute(k) {
      delete attrs[k];
      if (k === 'open') node.open = false;
    },
    appendChild(child) {
      child.parentNode = node;
      node.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = node.children.indexOf(child);
      if (idx !== -1) {
        node.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    get firstChild() {
      return node.children.length > 0 ? node.children[0] : null;
    },
    set className(val) {
      classes.clear();
      String(val || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    get className() {
      return Array.from(classes).join(' ');
    },
    addEventListener(type, fn) {
      listeners[type] = listeners[type] || [];
      listeners[type].push(fn);
    },
    dispatchEvent(evt) {
      const list = listeners[evt.type] || [];
      for (const fn of list) {
        fn(evt);
      }
    },
    click() {
      node.dispatchEvent({ type: 'click', target: node, preventDefault() {} });
    },
    showModal() {
      node.open = true;
    },
    close() {
      if (!node.open) return;
      node.open = false;
      node.dispatchEvent({ type: 'close', target: node });
    },
    focus() {},
    blur() {}
  };
  return node;
}

function collectNodes(rootNode, pred, out = []) {
  if (!rootNode) return out;
  if (pred(rootNode)) out.push(rootNode);
  for (const ch of rootNode.children || []) {
    collectNodes(ch, pred, out);
  }
  return out;
}

function findNodeById(rootNodes, id) {
  for (const r of rootNodes) {
    const found = collectNodes(r, (n) => n.id === id)[0];
    if (found) return found;
  }
  return null;
}

async function withOnboardingDom(isWebDemo, fn) {
  const prevDoc = global.document;
  const body = createMockElement('body');
  if (isWebDemo) body.classList.add('is-web-demo');

  const staticIds = [
    'settings-dialog', 'settings-form', 'btn-close-settings', 'settings-feedback',
    'settings-onboarding-banner', 'settings-onboarding-desc',
    'btn-launch-onboarding-banner', 'btn-dismiss-onboarding-banner', 'btn-run-onboarding-wizard',
    'settings-byok-summary', 'set-bluos-ip', 'set-bluos-port', 'set-bluos-hostname',
    'set-auto-scan', 'set-demo-mode', 'set-playback-controls', 'set-volume-controls',
    'set-volume-step', 'set-oled-layout', 'set-oled-mirror-interval', 'set-showcase-idle-dim',
    'set-signal-path-timeout', 'set-keep-screen-awake', 'set-keep-screen-awake-minutes',
    'set-progress-playhead-dot', 'set-adaptive-accent-color', 'set-adaptive-accent-mode',
    'set-showcase-album-rotation', 'set-showcase-ambient-whisper',
    'set-enable-lyrics', 'set-enable-credits', 'set-enable-anecdotes', 'set-enable-album',
    'set-enable-tracklist', 'set-enable-artist', 'set-enable-gallery', 'set-enable-related',
    'set-gemini-key', 'set-gemini-model', 'set-listenbrainz-token', 'set-listenbrainz-scrobble',
    'set-audiodb-key', 'set-related-blurbs', 'set-gemini-search-grounding', 'set-lg-token',
    'onboarding-dialog', 'onboarding-step-pills', 'onboarding-body', 'onboarding-save-status',
    'btn-onboarding-skip-all', 'btn-onboarding-prev', 'btn-onboarding-skip-step', 'btn-onboarding-next'
  ];

  const byIdMap = new Map();
  for (const id of staticIds) {
    const tag = id.endsWith('-dialog') ? 'dialog' : (id.startsWith('btn-') ? 'button' : 'div');
    byIdMap.set(id, createMockElement(tag, id));
  }
  byIdMap.get('set-bluos-port').value = '11000';
  byIdMap.get('set-gemini-model').value = 'gemini-helium';

  global.document = {
    body,
    activeElement: null,
    createElement(tag) {
      return createMockElement(tag);
    },
    createElementNS(_ns, tag) {
      return createMockElement(tag);
    },
    createTextNode(txt) {
      return { nodeType: 3, textContent: String(txt), children: [] };
    },
    getElementById(id) {
      if (byIdMap.has(id)) return byIdMap.get(id);
      return findNodeById(byIdMap.values(), id);
    }
  };

  try {
    return await fn(byIdMap);
  } finally {
    global.document = prevDoc;
  }
}

// Standalone ISO/IEC 18004 EC-M decoder used to verify generated QR matrices
function decodeIsoQrMatrix(qr) {
  const SPEC = [
    null,
    { version: 1, size: 21, totalData: 16, blocks: [{ data: 16, ec: 10 }], align: [], remainder: 0 },
    { version: 2, size: 25, totalData: 28, blocks: [{ data: 28, ec: 16 }], align: [6, 18], remainder: 7 },
    { version: 3, size: 29, totalData: 44, blocks: [{ data: 44, ec: 26 }], align: [6, 22], remainder: 7 },
    { version: 4, size: 33, totalData: 64, blocks: [{ data: 32, ec: 18 }, { data: 32, ec: 18 }], align: [6, 26], remainder: 7 },
    { version: 5, size: 37, totalData: 86, blocks: [{ data: 43, ec: 24 }, { data: 43, ec: 24 }], align: [6, 30], remainder: 7 },
    { version: 6, size: 41, totalData: 108, blocks: [{ data: 27, ec: 16 }, { data: 27, ec: 16 }, { data: 27, ec: 16 }, { data: 27, ec: 16 }], align: [6, 34], remainder: 7 }
  ];

  const { version, size, modules } = qr;
  const spec = SPEC[version];
  assert.ok(spec, `Unsupported QR version ${version}`);
  assert.equal(modules.length, size);

  // Verify finder pattern centers and dark module
  assert.equal(modules[3][3], 1);
  assert.equal(modules[3][size - 4], 1);
  assert.equal(modules[size - 4][3], 1);
  assert.equal(modules[4 * version + 9][8], 1);

  // Verify timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    assert.equal(modules[6][i], i % 2 === 0 ? 1 : 0);
    assert.equal(modules[i][6], i % 2 === 0 ? 1 : 0);
  }

  // Read both copies of 15-bit format info & verify BCH parity
  const fmtCoords1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
  ];
  const fmtCoords2 = [
    [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8], [size - 5, 8], [size - 6, 8], [size - 7, 8],
    [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5], [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1]
  ];
  let fmt1 = 0;
  let fmt2 = 0;
  for (let i = 0; i < 15; i += 1) {
    fmt1 = (fmt1 << 1) | modules[fmtCoords1[i][0]][fmtCoords1[i][1]];
    fmt2 = (fmt2 << 1) | modules[fmtCoords2[i][0]][fmtCoords2[i][1]];
  }
  assert.equal(fmt1, fmt2, 'Format info copies must match');
  const unmaskedFmt = fmt1 ^ 0x5412;
  let rem = unmaskedFmt;
  for (let b = 14; b >= 10; b -= 1) {
    if ((rem >> b) & 1) rem ^= 0x537 << (b - 10);
  }
  assert.equal(rem, 0, 'Format info BCH remainder must be 0');
  const fmtData = unmaskedFmt >> 10;
  assert.equal((fmtData >> 3) & 3, 0, 'EC Level M bits must be 00');
  const maskId = fmtData & 7;

  // Build function mask to identify data/EC cells
  const isFunc = Array.from({ length: size }, () => Array(size).fill(false));
  const markFinder = (tr, lc) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = tr + dr;
        const c = lc + dc;
        if (r >= 0 && c >= 0 && r < size && c < size) isFunc[r][c] = true;
      }
    }
  };
  markFinder(0, 0);
  markFinder(0, size - 7);
  markFinder(size - 7, 0);
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if ((ar <= 8 && ac <= 8) || (ar <= 8 && ac >= size - 9) || (ar >= size - 9 && ac <= 8)) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          assert.equal(modules[ar + dr][ac + dc], Math.max(Math.abs(dr), Math.abs(dc)) % 2 === 0 ? 1 : 0);
          isFunc[ar + dr][ac + dc] = true;
        }
      }
    }
  }
  for (let i = 8; i < size - 8; i += 1) {
    isFunc[6][i] = true;
    isFunc[i][6] = true;
  }
  isFunc[4 * version + 9][8] = true;
  for (const [r, c] of fmtCoords1) isFunc[r][c] = true;
  for (const [r, c] of fmtCoords2) isFunc[r][c] = true;

  const maskBit = (r, c) => {
    if (maskId === 0) return (r + c) % 2 === 0;
    if (maskId === 1) return r % 2 === 0;
    if (maskId === 2) return c % 3 === 0;
    if (maskId === 3) return (r + c) % 3 === 0;
    if (maskId === 4) return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    if (maskId === 5) return ((r * c) % 2 + (r * c) % 3) === 0;
    if (maskId === 6) return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  };

  // Extract bits in zigzag order and unmask
  const bits = [];
  let col = size - 1;
  let upward = true;
  while (col > 0) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const cc = col - dc;
        if (!isFunc[row][cc]) {
          bits.push(modules[row][cc] ^ (maskBit(row, cc) ? 1 : 0));
        }
      }
    }
    upward = !upward;
    col -= 2;
  }

  const totalCodewords = spec.blocks.reduce((acc, b) => acc + b.data + b.ec, 0);
  const codewords = [];
  for (let i = 0; i < totalCodewords; i += 1) {
    let cw = 0;
    for (let k = 0; k < 8; k += 1) cw = (cw << 1) | bits[i * 8 + k];
    codewords.push(cw);
  }

  // De-interleave data and EC blocks
  const dataBlocks = spec.blocks.map(() => []);
  const ecBlocks = spec.blocks.map(() => []);
  let cursor = 0;
  const maxD = Math.max(...spec.blocks.map((b) => b.data));
  for (let i = 0; i < maxD; i += 1) {
    for (let b = 0; b < spec.blocks.length; b += 1) {
      if (i < spec.blocks[b].data) dataBlocks[b].push(codewords[cursor++]);
    }
  }
  const maxE = Math.max(...spec.blocks.map((b) => b.ec));
  for (let i = 0; i < maxE; i += 1) {
    for (let b = 0; b < spec.blocks.length; b += 1) {
      if (i < spec.blocks[b].ec) ecBlocks[b].push(codewords[cursor++]);
    }
  }

  // Verify Reed-Solomon syndromes === 0 for every block
  const exp = new Array(512);
  const log = new Array(256);
  let v = 1;
  for (let i = 0; i < 255; i += 1) {
    exp[i] = v;
    log[v] = i;
    v = (v << 1) ^ (v & 0x80 ? 0x11d : 0);
  }
  for (let i = 255; i < 512; i += 1) exp[i] = exp[i - 255];
  const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : exp[log[a] + log[b]]);

  for (let b = 0; b < spec.blocks.length; b += 1) {
    const full = dataBlocks[b].concat(ecBlocks[b]);
    for (let rootIdx = 0; rootIdx < spec.blocks[b].ec; rootIdx += 1) {
      let evalVal = 0;
      const x = exp[rootIdx];
      for (const byte of full) {
        evalVal = gfMul(evalVal, x) ^ byte;
      }
      assert.equal(evalVal, 0, `RS syndrome non-zero at block ${b}, root ${rootIdx}`);
    }
  }

  // Decode Byte-mode payload
  const dataBytes = [].concat(...dataBlocks);
  const dataBits = [];
  for (const db of dataBytes) {
    for (let k = 7; k >= 0; k -= 1) dataBits.push((db >> k) & 1);
  }
  let p = 0;
  const readBits = (n) => {
    let val = 0;
    for (let i = 0; i < n; i += 1) val = (val << 1) | dataBits[p++];
    return val;
  };
  assert.equal(readBits(4), 4, 'Expected byte mode (0100)');
  const charCount = readBits(8);
  const decodedBytes = [];
  for (let i = 0; i < charCount; i += 1) decodedBytes.push(readBits(8));
  return Buffer.from(decodedBytes).toString('utf8');
}

test('Config onboarding helpers distinguish fresh installs, existing upgraders, Settings banner, and Web Demo', () => {
  const storage = createMemoryStorage();
  const fresh = Config.loadSettings(storage);
  assert.equal(fresh.apis.geminiModel, 'gemini-helium');
  assert.equal(fresh.onboarding.completed, false);
  assert.equal(fresh.onboarding.bannerDismissed, false);

  assert.equal(Config.shouldShowFirstRunOnboarding(fresh, { isWebDemo: false }), true);
  assert.equal(Config.shouldShowFirstRunOnboarding(fresh, { isWebDemo: true }), false);

  const existingPlayer = Config.saveSettings({ bluos: { ip: '192.168.1.50' } }, storage);
  assert.equal(Config.shouldShowFirstRunOnboarding(existingPlayer, { isWebDemo: false }), false);
  assert.equal(Config.shouldShowSettingsOnboardingBanner(existingPlayer, { isWebDemo: false, isWebOSApp: false }), true);
  assert.equal(Config.shouldShowSettingsOnboardingBanner(existingPlayer, { isWebDemo: true, isWebOSApp: false }), false);

  const missingLan = Config.getMissingOnboardingEnhancements(existingPlayer, { isWebOSApp: false });
  assert.deepEqual(missingLan.map((m) => m.id), ['gemini', 'listenbrainz']);

  const missingWebOS = Config.getMissingOnboardingEnhancements(existingPlayer, { isWebOSApp: true });
  assert.deepEqual(missingWebOS.map((m) => m.id), ['gemini', 'listenbrainz', 'lg-tv']);

  const dismissed = Config.saveSettings({ onboarding: { bannerDismissed: true } }, storage);
  assert.equal(Config.shouldShowSettingsOnboardingBanner(dismissed, { isWebOSApp: true }), false);

  const allKeys = Config.saveSettings({
    onboarding: { bannerDismissed: false },
    apis: { geminiApiKey: 'AIzaTest', listenbrainzToken: 'lb-tok' },
    webos: { lgDevSessionToken: 'lg-tok' }
  }, storage);
  assert.equal(Config.shouldShowSettingsOnboardingBanner(allKeys, { isWebOSApp: true }), false);
});

test('UIOnboarding QR generator produces ISO/IEC 18004 EC-M scannable SVG matrices for all onboarding URLs', () => {
  const urls = [
    UIOnboarding.GEMINI_KEY_URL,
    UIOnboarding.LISTENBRAINZ_TOKEN_URL,
    UIOnboarding.THINQ_IOS_URL,
    UIOnboarding.THINQ_ANDROID_URL
  ];
  for (const url of urls) {
    const matrix = UIOnboarding.generateQrMatrix(url);
    const decoded = decodeIsoQrMatrix(matrix);
    assert.equal(decoded, url);

    const svg = UIOnboarding.renderQrSvg(url, 'onboarding-qr-svg', `QR for ${url}`);
    assert.match(svg, /^<svg[^>]*viewBox="0 0 \d+ \d+"[^>]*>/);
    assert.match(svg, /<rect width="\d+" height="\d+" fill="#ffffff"\/>/);
    assert.match(svg, /<path d="M[^"]+" fill="#0f172a"\/>/);
  }
});

test('UIOnboarding wizard renders 5 steps on webOS and 4 on LAN, splits Get/Paste cards, and persists changes', async () => {
  const storage = createMemoryStorage();
  let settings = Config.loadSettings(storage);
  let scanCalled = 0;
  let renewCalledWith = null;

  await withOnboardingDom(false, async (byIdMap) => {
    const ui = new UI.constructor();
    ui.init({
      getSettings: () => settings,
      onSaveSettings: (patch) => {
        settings = Config.saveSettings(patch, storage);
        return settings;
      },
      onResetSettings: () => {
        settings = Config.resetSettings(storage);
        return settings;
      },
      onScanLan: () => {
        scanCalled += 1;
        return Promise.resolve({ ip: '192.168.1.77', name: 'Bluesound NODE' });
      },
      onValidateApiKey: (provider, key) => {
        if (provider === 'gemini') {
          return Promise.resolve({ state: 'valid', ok: true, message: '\u2713 Gemini API key verified' });
        }
        if (provider === 'listenbrainz') {
          return Promise.resolve({ state: 'valid', ok: true, message: '\u2713 ListenBrainz token verified (omry)' });
        }
        return Promise.resolve({ state: 'empty', ok: false, message: '' });
      },
      onRenewWebOS: (tok) => {
        renewCalledWith = tok;
        return Promise.resolve({ ok: true, message: 'GNL' });
      }
    });

    const fs = require('node:fs');
    const path = require('node:path');
    const onboardingSrc = fs.readFileSync(path.join(__dirname, '..', 'js', 'ui-onboarding.js'), 'utf8');
    const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const onboardingHtmlMatch = /<!-- ONBOARDING_DIALOG_START -->([\s\S]*?)<!-- ONBOARDING_DIALOG_END -->/.exec(htmlSrc);
    assert.ok(onboardingHtmlMatch, 'Expected onboarding dialog section in index.html');
    const forbiddenGlyphRe = /\\u(?:25B4|25BE|23EE|23F8|23ED|2192|2197)|[\u25B4\u25BE\u23EE\u23F8\u23ED\u2192\u2197]/;
    assert.equal(forbiddenGlyphRe.test(onboardingSrc), false, 'ui-onboarding.js must not use missing/emoji glyphs');
    assert.equal(/&[lr]arr;|[\u25B4\u25BE\u23EE\u23F8\u23ED\u2192\u2197]/.test(onboardingHtmlMatch[1]), false, 'onboarding dialog HTML must not use missing glyphs');

    // 1. LAN mode -> 4 steps (no LG TV Renewal, no AudioDB)
    ui.openOnboardingWizard({ isWebOSApp: false, autoScan: false });
    assert.equal(ui.isOnboardingOpen(), true);
    let pills = collectNodes(byIdMap.get('onboarding-step-pills'), (n) => n.tagName === 'BUTTON');
    assert.deepEqual(pills.map((p) => p.getAttribute('data-step-id')), ['player', 'gemini', 'listenbrainz', 'ready']);
    let body = byIdMap.get('onboarding-body');
    const manualBtn = findNodeById([body], 'btn-onboarding-toggle-manual');
    assert.ok(manualBtn);
    assert.equal(collectNodes(manualBtn, (n) => n.classList.contains('onboarding-chevron') && !n.classList.contains('is-open')).length, 1);
    manualBtn.click();
    const manualBtnOpen = findNodeById([byIdMap.get('onboarding-body')], 'btn-onboarding-toggle-manual');
    assert.equal(collectNodes(manualBtnOpen, (n) => n.classList.contains('onboarding-chevron') && n.classList.contains('is-open')).length, 1);

    // Close and open in webOS mode -> 5 steps + autoScan
    ui.closeOnboardingWizard({ skipMarkComplete: true });
    ui.openOnboardingWizard({ isWebOSApp: true, autoScan: true });
    assert.equal(scanCalled, 1);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(settings.bluos.ip, '192.168.1.77');
    pills = collectNodes(byIdMap.get('onboarding-step-pills'), (n) => n.tagName === 'BUTTON');
    assert.deepEqual(pills.map((p) => p.getAttribute('data-step-id')), ['player', 'gemini', 'listenbrainz', 'lg-tv', 'ready']);

    // 2. Step 2 Gemini: Free-tier badge, QR + ThinQ drawer, NO model selector / blurbs toggle
    pills[1].click();
    body = byIdMap.get('onboarding-body');
    assert.equal(collectNodes(body, (n) => n.tagName === 'SELECT').length, 0);
    assert.equal(collectNodes(body, (n) => n.type === 'checkbox').length, 0);
    assert.equal(collectNodes(body, (n) => n.tagName === 'SVG').length, 1);
    assert.ok(collectNodes(body, (n) => /free Google/i.test(n.textContent)).length >= 1);

    // Expand ThinQ QR drawer -> 2 extra QRs (App Store + Google Play) and CSS chevron rotates
    const thinqBtnClosed = findNodeById([body], 'btn-onboarding-thinq-qr');
    assert.equal(collectNodes(thinqBtnClosed, (n) => n.classList.contains('onboarding-chevron') && !n.classList.contains('is-open')).length, 1);
    thinqBtnClosed.click();
    assert.equal(collectNodes(body, (n) => n.tagName === 'SVG').length, 3);
    const thinqBtnOpen = findNodeById([body], 'btn-onboarding-thinq-qr');
    assert.equal(collectNodes(thinqBtnOpen, (n) => n.classList.contains('onboarding-chevron') && n.classList.contains('is-open')).length, 1);

    // 3. Step 3 ListenBrainz: Smarter Related Music preview + auto-enables scrobble upon verification
    pills[2].click();
    body = byIdMap.get('onboarding-body');
    assert.ok(collectNodes(body, (n) => n.textContent.includes('Smarter Related Music')).length >= 1);
    const lbInput = findNodeById([body], 'onboarding-lb-token');
    lbInput.value = 'valid-lb-tok-123';
    lbInput.dispatchEvent({ type: 'input', target: lbInput });
    ui._verifyOnboardingApiKey('listenbrainz', 0);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(settings.apis.enableListenBrainzScrobble, true);

    // User manually turns scrobble off -> respected
    const scrobbleCb = findNodeById([body], 'onboarding-lb-scrobble');
    scrobbleCb.checked = false;
    scrobbleCb.dispatchEvent({ type: 'change', target: scrobbleCb });
    assert.equal(settings.apis.enableListenBrainzScrobble, false);

    // 4. Step 4 LG TV Renewal -> triggers onRenewWebOS and translates raw "GNL" into meaningful text
    pills[3].click();
    body = byIdMap.get('onboarding-body');
    const lgInput = findNodeById([body], 'onboarding-lg-token');
    lgInput.value = '0'.repeat(64);
    lgInput.dispatchEvent({ type: 'input', target: lgInput });
    findNodeById([body], 'btn-onboarding-test-lg').click();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(renewCalledWith, '0'.repeat(64));
    const lgStatus = findNodeById([body], 'onboarding-lg-status');
    assert.ok(lgStatus);
    assert.match(lgStatus.textContent, /renewed/i);
    assert.equal(/\bGNL\b/i.test(lgStatus.textContent), false);

    // Back key steps back to ListenBrainz rather than closing
    assert.equal(ui.handleOnboardingBackKey(), true);
    assert.equal(ui.isOnboardingOpen(), true);

    // 5. Final Step Style & Ready: NO Ambient Whispers toggle, NO adaptive accent prompt, preview shows vibrant accent
    pills[4].click();
    body = byIdMap.get('onboarding-body');
    assert.equal(collectNodes(body, (n) => n.textContent.includes('Ambient Whisper')).length, 0);
    assert.equal(findNodeById([body], 'onboarding-adaptive-accent'), null);
    assert.equal(collectNodes(body, (n) => /Adaptive album accent/i.test(n.textContent)).length, 0);
    assert.equal(collectNodes(body, (n) => n.classList.contains('onboarding-mode-btn')).length, 0);
    const previewEl = collectNodes(body, (n) => n.classList.contains('onboarding-mini-player'))[0];
    assert.ok(previewEl);
    assert.equal(previewEl.classList.contains('is-adaptive-vibrant'), true);
    const previewCtrls = findNodeById([body], 'onboarding-preview-controls');
    assert.ok(previewCtrls);
    assert.equal(collectNodes(previewCtrls, (n) => n.classList.contains('onboarding-mini-btn')).length, 3);
    assert.equal(collectNodes(previewCtrls, (n) => n.classList.contains('is-primary')).length, 1);
    assert.equal(collectNodes(previewCtrls, (n) => n.classList.contains('onboarding-mini-vol-btn')).length, 2);
    assert.equal(collectNodes(previewCtrls, (n) => n.tagName === 'SVG').length, 5);
    assert.equal(collectNodes(previewCtrls, (n) => /[\u23EE\u23F8\u23ED]/.test(n.textContent)).length, 0);
    const showCtrl = findNodeById([body], 'onboarding-show-controls');
    showCtrl.checked = false;
    showCtrl.dispatchEvent({ type: 'change', target: showCtrl });
    assert.equal(findNodeById([body], 'onboarding-preview-controls'), null);
    assert.equal(collectNodes(body, (n) => n.textContent.includes('Clean Display Only')).length, 0);
    assert.equal(settings.bluos.enablePlaybackControls, false);
    assert.equal(settings.bluos.enableVolumeControls, false);

    // Start Listening finishes onboarding and preserves default vibrant adaptive accent
    byIdMap.get('btn-onboarding-next').click();
    assert.equal(ui.isOnboardingOpen(), false);
    assert.equal(settings.onboarding.completed, true);
    assert.equal(settings.ui.adaptiveAccentColor, true);
    assert.equal(settings.ui.adaptiveAccentMode, 'vibrant');

    // Re-running onboarding must NOT overwrite a user's existing Settings choice (false / legacy)
    settings = Config.saveSettings({ ui: { adaptiveAccentColor: false, adaptiveAccentMode: 'legacy' } }, storage);
    ui.openOnboardingWizard({ isWebOSApp: false, autoScan: false });
    const rerunPills = collectNodes(byIdMap.get('onboarding-step-pills'), (n) => n.tagName === 'BUTTON');
    rerunPills[rerunPills.length - 1].click();
    const rerunBody = byIdMap.get('onboarding-body');
    const rerunPreview = collectNodes(rerunBody, (n) => n.classList.contains('onboarding-mini-player'))[0];
    assert.ok(rerunPreview);
    assert.equal(rerunPreview.classList.contains('is-adaptive-vibrant'), false);
    assert.equal(rerunPreview.classList.contains('is-adaptive-legacy'), false);
    const rerunShowCtrl = findNodeById([rerunBody], 'onboarding-show-controls');
    rerunShowCtrl.checked = true;
    rerunShowCtrl.dispatchEvent({ type: 'change', target: rerunShowCtrl });
    byIdMap.get('btn-onboarding-next').click();
    assert.equal(settings.ui.adaptiveAccentColor, false);
    assert.equal(settings.ui.adaptiveAccentMode, 'legacy');
  });
});

test('Settings onboarding banner guides existing users with missing BYOK keys and can be dismissed', async () => {
  const storage = createMemoryStorage();
  let settings = Config.saveSettings({ bluos: { ip: '192.168.1.50' } }, storage);

  await withOnboardingDom(false, (byIdMap) => {
    const ui = new UI.constructor();
    ui.init({
      getSettings: () => settings,
      onSaveSettings: (patch) => {
        settings = Config.saveSettings(patch, storage);
        return settings;
      }
    });

    ui.openSettingsModal();
    const banner = byIdMap.get('settings-onboarding-banner');
    assert.equal(banner.hidden, false);
    assert.match(byIdMap.get('settings-onboarding-desc').textContent, /^Finish setup:.*Gemini.*ListenBrainz/i);
    assert.equal(byIdMap.get('settings-byok-summary').textContent, '0/2 BYOK keys configured');

    // Launch Setup Wizard jumps directly to first unconfigured BYOK step (Gemini)
    byIdMap.get('btn-launch-onboarding-banner').click();
    assert.equal(ui.isSettingsOpen(), false);
    assert.equal(ui.isOnboardingOpen(), true);
    const activePill = collectNodes(byIdMap.get('onboarding-step-pills'), (n) => n.classList.contains('is-active'))[0];
    assert.equal(activePill.getAttribute('data-step-id'), 'gemini');

    ui.closeOnboardingWizard({ skipMarkComplete: true });
    ui.openSettingsModal();
    byIdMap.get('btn-dismiss-onboarding-banner').click();
    assert.equal(banner.hidden, true);
    assert.equal(settings.onboarding.bannerDismissed, true);
  });
});

test('UIOnboarding multi-player discovery: presents selectable radio list without auto-hijacking and persists selected player', async () => {
  const storage = createMemoryStorage();
  let settings = Config.loadSettings(storage);
  let manualSuccessPlayer = null;
  const discoveredList = [
    { ip: '192.168.1.50', port: 11000, mac: 'AA:BB:00:00:00:01', name: 'Living Room NAD', model: 'NAD M10 V2', group: 'Home' },
    { ip: '192.168.1.51', port: 11000, mac: 'AA:BB:00:00:00:02', name: 'Studio NODE', model: 'Bluesound NODE' }
  ];

  await withOnboardingDom(false, async (byIdMap) => {
    const ui = new UI.constructor();
    ui.init({
      getSettings: () => settings,
      onSaveSettings: (patch) => {
        settings = Config.saveSettings(patch, storage);
        return settings;
      },
      onPlayersDiscovered: (list) => {
        settings = Config.saveSettings({ bluos: { knownPlayers: list } }, storage);
      },
      onManualScanSuccess: (player) => {
        manualSuccessPlayer = player;
      },
      onScanLan: () => Promise.resolve(discoveredList)
    });

    ui.openOnboardingWizard({ autoScan: true });
    await new Promise((r) => setTimeout(r, 10));

    // Multiple players must NOT auto-select player #1
    assert.equal(manualSuccessPlayer, null);
    assert.equal(settings.bluos.ip, '');
    assert.equal(settings.bluos.knownPlayers.length, 2);

    const body = byIdMap.get('onboarding-body');
    const cards = collectNodes(body, (n) => n.classList.contains('player-pick-card'));
    assert.equal(cards.length, 2);
    assert.equal(collectNodes(body, (n) => n.textContent === 'Grouped').length, 1);

    // Selecting the second room persists it as active alongside full knownPlayers roster
    cards[1].click();
    assert.equal(settings.bluos.ip, '192.168.1.51');
    assert.equal(settings.bluos.mac, 'AA:BB:00:00:00:02');
    assert.equal(settings.bluos.playerName, 'Studio NODE');
    assert.equal(settings.bluos.knownPlayers.length, 2);
    assert.equal(manualSuccessPlayer.ip, '192.168.1.51');
  });
});
