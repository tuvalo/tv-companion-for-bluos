'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Config = require('../js/config.js');
const UI = require('../js/ui.js');
const UIManager = UI.constructor;
const { AppController } = require('../js/app.js');

function createMockElement(tagName, id) {
  const attrs = Object.create(null);
  const classes = new Set();
  const listeners = Object.create(null);
  const styleProps = Object.create(null);
  const node = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: id || '',
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    open: false,
    textContent: '',
    children: [],
    parentNode: null,
    scrollTop: 0,
    clientHeight: 400,
    offsetTop: 0,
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
    querySelector(sel) {
      return node.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const parts = String(sel || '').trim().split(/\s+/);
      const last = parts[parts.length - 1];
      const visit = (cur) => {
        for (const ch of cur.children) {
          if (matchesSimpleSelector(ch, last)) {
            out.push(ch);
          }
          visit(ch);
        }
      };
      visit(node);
      return out;
    },
    scrollTo(opts) {
      if (opts && typeof opts.top === 'number') {
        node.scrollTop = opts.top;
      }
    },
    focus() {},
    blur() {}
  };
  return node;
}

function matchesSimpleSelector(node, sel) {
  if (!sel) return false;
  if (sel.startsWith('#')) return node.id === sel.slice(1);
  if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
  return node.tagName.toLowerCase() === sel.toLowerCase();
}

function withMockDocument(elementsById, fn) {
  const prevDoc = global.document;
  const body = createMockElement('body');
  const docEl = createMockElement('html');
  const byIdMap = new Map(Object.entries(elementsById || {}));
  global.document = {
    body,
    documentElement: docEl,
    activeElement: null,
    createElement(tag) {
      return createMockElement(tag);
    },
    getElementById(id) {
      return byIdMap.get(id) || null;
    },
    querySelector(sel) {
      if (sel.startsWith('#')) {
        const parts = sel.split(/\s+/);
        const rootNode = byIdMap.get(parts[0].slice(1));
        if (!rootNode) return null;
        if (parts.length === 1) return rootNode;
        return rootNode.querySelector(parts.slice(1).join(' '));
      }
      for (const node of byIdMap.values()) {
        if (matchesSimpleSelector(node, sel)) return node;
        const found = node.querySelector(sel);
        if (found) return found;
      }
      return null;
    },
    querySelectorAll(sel) {
      const parts = String(sel || '').trim().split(/\s+/);
      if (parts[0].startsWith('#')) {
        const rootNode = byIdMap.get(parts[0].slice(1));
        if (!rootNode) return [];
        if (parts.length === 1) return [rootNode];
        return rootNode.querySelectorAll(parts.slice(1).join(' '));
      }
      const res = [];
      for (const node of byIdMap.values()) {
        res.push(...node.querySelectorAll(sel));
      }
      return res;
    }
  };
  return Promise.resolve()
    .then(() => fn(byIdMap))
    .finally(() => {
      if (prevDoc === undefined) delete global.document;
      else global.document = prevDoc;
    });
}

// ============================================================================
// 1. UISettings Validation, Clamping, IPv4 Guard & API-Key Verification Races
// ============================================================================

test('UISettings: validates port, clamps bounds while preserving 0/blank values, guards partial IPv4, and drops stale API key checks', async () => {
  const settingsIds = [
    'settings-dialog', 'settings-form', 'settings-feedback',
    'set-bluos-ip', 'set-bluos-port', 'set-bluos-hostname',
    'set-auto-scan', 'set-playback-controls', 'set-volume-controls', 'set-volume-step', 'volume-step-wrap',
    'set-demo-mode', 'set-cycle-interval', 'set-oled-layout', 'set-oled-mirror-interval', 'oled-mirror-metric',
    'set-showcase-idle-dim', 'set-signal-path-timeout', 'set-keep-screen-awake', 'set-keep-screen-awake-minutes', 'keep-awake-minutes-wrap',
    'set-progress-playhead-dot', 'set-adaptive-accent-color', 'set-adaptive-accent-mode', 'adaptive-accent-mode-wrap',
    'set-showcase-album-rotation', 'set-showcase-ambient-whisper',
    'set-enable-lyrics', 'set-enable-credits', 'set-enable-anecdotes', 'set-enable-album',
    'set-enable-tracklist', 'set-enable-artist', 'set-enable-gallery', 'set-enable-related',
    'set-gemini-key', 'set-gemini-model', 'set-listenbrainz-token', 'set-listenbrainz-scrobble', 'listenbrainz-scrobble-row', 'set-audiodb-key', 'set-related-blurbs', 'set-gemini-search-grounding', 'set-lg-token',
    'status-gemini-key', 'status-listenbrainz-token', 'status-audiodb-key', 'api-key-debug-wrap', 'api-key-debug-log'
  ];
  const elements = {};
  for (const id of settingsIds) {
    elements[id] = createMockElement(id === 'settings-form' ? 'form' : 'input', id);
  }
  elements['api-key-debug-wrap'].hidden = true;

  await withMockDocument(elements, async () => {
    const savedPatches = [];
    const uiMgr = new UIManager();
    uiMgr._handlers = {
      onSaveSettings: (patch) => savedPatches.push(patch)
    };
    uiMgr._bindSettingsDialog();

    // 0. populateSettingsForm({}) defaults adaptive accent ON (vibrant) with mode selector enabled
    uiMgr.populateSettingsForm({});
    assert.equal(elements['set-adaptive-accent-color'].checked, true);
    assert.equal(elements['set-adaptive-accent-mode'].value, 'vibrant');
    assert.equal(elements['set-adaptive-accent-mode'].disabled, false);

    // 1. populateSettingsForm preserves explicit 0 and empty string '' instead of falling back to defaults
    uiMgr.populateSettingsForm({
      bluos: { enableVolumeControls: false, volumeStep: 5 },
      apis: { theAudioDbApiKey: '', enableGeminiSearchGrounding: false },
      ui: {
        oledLayoutMode: 'left',
        showcaseIdleDimSeconds: 0,
        signalPathTimeoutSeconds: 0,
        keepScreenAwake: false,
        keepScreenAwakeMinutes: 0,
        adaptiveAccentColor: false,
        adaptiveAccentMode: 'legacy'
      }
    });
    assert.equal(elements['set-showcase-idle-dim'].value, '0');
    assert.equal(elements['set-signal-path-timeout'].value, '0');
    assert.equal(elements['set-keep-screen-awake-minutes'].value, '0');
    assert.equal(elements['set-audiodb-key'].value, '');
    assert.equal(elements['set-gemini-search-grounding'].checked, false);
    assert.equal(elements['set-adaptive-accent-mode'].value, 'legacy');
    // Dependent fields disabled when parent toggles are off/non-auto
    assert.equal(elements['set-volume-step'].disabled, true);
    assert.equal(elements['set-oled-mirror-interval'].disabled, true);
    assert.equal(elements['set-keep-screen-awake-minutes'].disabled, true);
    assert.equal(elements['set-adaptive-accent-mode'].disabled, true);
    // ListenBrainz scrobble toggle is disabled and dimmed when token is blank
    assert.equal(elements['set-listenbrainz-scrobble'].disabled, true);
    assert.equal(elements['set-listenbrainz-scrobble'].checked, false);
    assert.equal(elements['listenbrainz-scrobble-row'].classList.contains('is-dimmed'), true);

    // Pasting a ListenBrainz token enables the scrobble toggle and submits patch.apis.enableListenBrainzScrobble
    elements['set-listenbrainz-token'].value = 'lb-test-token-value';
    elements['settings-form'].dispatchEvent({ type: 'input', target: elements['set-listenbrainz-token'] });
    uiMgr._clearAutoSaveTimer();
    assert.equal(elements['set-listenbrainz-scrobble'].disabled, false);
    assert.equal(elements['listenbrainz-scrobble-row'].classList.contains('is-dimmed'), false);
    elements['set-listenbrainz-scrobble'].checked = true;

    // 2. Invalid port rejects submission and does NOT invoke onSaveSettings
    elements['set-bluos-port'].value = '70000';
    uiMgr._submitSettingsForm();
    assert.equal(savedPatches.length, 0);
    assert.equal(elements['settings-feedback'].classList.contains('is-error'), true);

    // 3. Out-of-range numeric settings clamp cleanly and invalid layout resets to 'auto'
    elements['set-bluos-port'].value = '11000';
    elements['set-cycle-interval'].value = '1'; // < 3 -> 20
    elements['set-volume-step'].value = '99'; // > 25 -> 25
    elements['set-oled-mirror-interval'].value = '999'; // > 240 -> 240
    elements['set-showcase-idle-dim'].value = '0'; // 0 preserved
    elements['set-signal-path-timeout'].value = '450'; // > 300 -> 300
    elements['set-keep-screen-awake-minutes'].value = '2000'; // > 1440 -> 1440
    elements['set-oled-layout'].value = 'invalid-mode';

    uiMgr._submitSettingsForm();
    assert.equal(savedPatches.length, 1);
    const p = savedPatches[0];
    assert.equal(p.ui.autoCycleIntervalSeconds, 20);
    assert.equal(p.bluos.volumeStep, 25);
    assert.equal(p.ui.oledMirrorIntervalMinutes, 240);
    assert.equal(p.ui.showcaseIdleDimSeconds, 0);
    assert.equal(p.ui.signalPathTimeoutSeconds, 300);
    assert.equal(p.ui.keepScreenAwakeMinutes, 1440);
    assert.equal(p.ui.oledLayoutMode, 'auto');
    assert.equal(p.ui.adaptiveAccentMode, 'legacy');
    assert.equal(p.apis.enableListenBrainzScrobble, true);
    assert.equal(p.apis.enableGeminiSearchGrounding, false);
    elements['set-gemini-search-grounding'].checked = true;

    // 4. Mid-keystroke partial IPv4 guard blocks auto-save on both input and change
    elements['set-bluos-ip'].value = '192.168.';
    elements['settings-form'].dispatchEvent({ type: 'input', target: elements['set-bluos-ip'] });
    assert.equal(uiMgr._autoSaveTimer, null);
    elements['settings-form'].dispatchEvent({ type: 'change', target: elements['set-bluos-ip'] });
    assert.equal(savedPatches.length, 1);
    assert.equal(elements['settings-feedback'].classList.contains('is-error'), true);

    // Complete IPv4 saves cleanly on change
    elements['set-bluos-ip'].value = '192.168.1.55';
    elements['settings-form'].dispatchEvent({ type: 'change', target: elements['set-bluos-ip'] });
    assert.equal(savedPatches.length, 2);
    assert.equal(savedPatches[1].bluos.ip, '192.168.1.55');

    // 5. API key validation: blank AudioDB skips handler; out-of-order Gemini responses drop stale result
    let validateCalls = 0;
    const resolvers = [];
    uiMgr._handlers.onValidateApiKey = () => {
      validateCalls += 1;
      return new Promise((resolve) => resolvers.push(resolve));
    };

    elements['set-audiodb-key'].value = '';
    uiMgr.verifyApiKeyField('audiodb', 0);
    assert.equal(validateCalls, 0);
    assert.match(elements['status-audiodb-key'].textContent, /Skipped/i);

    elements['set-gemini-key'].value = 'first-bad-key';
    uiMgr.verifyApiKeyField('gemini', 0);
    elements['set-gemini-key'].value = 'second-good-key';
    uiMgr.verifyApiKeyField('gemini', 0);
    assert.equal(validateCalls, 2);

    // Resolve second check as valid, then resolve superseded first check as invalid -> valid state must stick
    resolvers[1]({ state: 'valid', ok: true, message: 'Verified', debugText: '' });
    await new Promise((r) => setTimeout(r, 0));
    resolvers[0]({ state: 'invalid', ok: false, message: 'Stale error', debugText: 'STALE DEBUG' });
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(elements['status-gemini-key'].textContent, 'Verified');
    assert.equal(elements['status-gemini-key'].classList.contains('is-valid'), true);
    assert.equal(elements['api-key-debug-wrap'].hidden, true);

    // Failing check reveals debug log, and clearing key hides it again
    elements['set-gemini-key'].value = 'broken-key';
    uiMgr.verifyApiKeyField('gemini', 0);
    resolvers[2]({ state: 'invalid', ok: false, message: 'HTTP 401', debugText: '401 Unauthorized' });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(elements['api-key-debug-wrap'].hidden, false);
    assert.ok(elements['api-key-debug-log'].textContent.includes('401 Unauthorized'));

    elements['set-gemini-key'].value = '';
    uiMgr.verifyApiKeyField('gemini', 0);
    assert.equal(elements['api-key-debug-wrap'].hidden, true);
  });
});

// ============================================================================
// 2. UIManager View, Lyrics, Progress & Now Playing Contracts
// ============================================================================

test('UIManager: updates active/near lyric classes, clamps progress & ARIA, renders mute/controls, and switches stage views', async () => {
  const stageViews = createMockElement('div', 'stage-views');
  const stageTabs = createMockElement('div', 'stage-tabs');
  const cycleDots = createMockElement('div', 'cycle-dots');

  const viewLyrics = createMockElement('section', 'view-lyrics');
  viewLyrics.className = 'stage-view inactive';
  viewLyrics.setAttribute('data-view', 'lyrics');
  const viewCredits = createMockElement('section', 'view-credits');
  viewCredits.className = 'stage-view inactive';
  viewCredits.setAttribute('data-view', 'credits');
  stageViews.appendChild(viewLyrics);
  stageViews.appendChild(viewCredits);

  const nowPlayingPanel = createMockElement('section', 'now-playing-panel');
  const progressSection = createMockElement('div', 'progress-section');
  progressSection.className = 'progress-section';
  nowPlayingPanel.appendChild(progressSection);

  const audioFormatBadge = createMockElement('div', 'audio-format-badge');
  const pillSep = createMockElement('span', '');
  pillSep.className = 'pill-sep';
  audioFormatBadge.appendChild(pillSep);

  const elements = {
    'stage-views': stageViews,
    'stage-tabs': stageTabs,
    'cycle-dots': cycleDots,
    'view-lyrics': viewLyrics,
    'view-credits': viewCredits,
    'now-playing-panel': nowPlayingPanel,
    'time-elapsed': createMockElement('span', 'time-elapsed'),
    'time-total': createMockElement('span', 'time-total'),
    'progress-fill': createMockElement('div', 'progress-fill'),
    'progress-thumb': createMockElement('div', 'progress-thumb'),
    'progress-bar': createMockElement('div', 'progress-bar'),
    'track-title': createMockElement('h1', 'track-title'),
    'track-artist': createMockElement('p', 'track-artist'),
    'track-album': createMockElement('p', 'track-album'),
    'audio-format-badge': audioFormatBadge,
    'audio-service-name': createMockElement('span', 'audio-service-name'),
    'audio-quality-text': createMockElement('span', 'audio-quality-text'),
    'demo-badge': createMockElement('span', 'demo-badge'),
    'transport-controls': createMockElement('div', 'transport-controls'),
    'btn-prev': createMockElement('button', 'btn-prev'),
    'btn-next': createMockElement('button', 'btn-next'),
    'btn-play-pause': createMockElement('button', 'btn-play-pause'),
    'play-pause-glyph': createMockElement('span', 'play-pause-glyph'),
    'volume-controls': createMockElement('div', 'volume-controls'),
    'volume-value': createMockElement('span', 'volume-value'),
    'stage-pinned-loading': createMockElement('div', 'stage-pinned-loading'),
    'stage-pinned-loading-text': createMockElement('span', 'stage-pinned-loading-text')
  };

  await withMockDocument(elements, async () => {
    const uiMgr = new UIManager();

    // 1. Progress clamping & canSeek cursor/ARIA
    uiMgr.updateProgress(-5, 200, false);
    assert.equal(elements['time-elapsed'].textContent, '00:00');
    assert.equal(elements['time-total'].textContent, '03:20');
    assert.equal(elements['progress-fill'].style.getProperty('width') || elements['progress-fill'].style.width, '0.00%');
    assert.equal(elements['progress-bar'].style.cursor, 'default');

    uiMgr.updateProgress(999, 200, true);
    assert.equal(elements['time-elapsed'].textContent, '03:20');
    assert.equal(elements['progress-bar'].getAttribute('aria-valuenow'), '200');
    assert.equal(elements['progress-bar'].style.cursor, 'pointer');

    // 2. renderNowPlaying respects mute, disabled controls, and album+year formatting
    uiMgr.renderNowPlaying(
      { title: 'Subterranean', artist: 'Radiohead', album: 'OK Computer', year: '1997', state: 'play', mute: true, volume: 40, secs: 10, totlen: 267 },
      {},
      { bluos: { enablePlaybackControls: false, enableVolumeControls: true }, demo: { enabled: false } }
    );
    assert.equal(elements['track-album'].textContent, 'OK Computer (1997)');
    assert.equal(elements['volume-value'].textContent, 'MUTED');
    assert.equal(elements['transport-controls'].hidden, true);
    assert.equal(elements['volume-controls'].hidden, false);

    // 3. Stage view rendering & switching updates inactive/aria-hidden/inert/tab/dot state
    const views = [
      {
        id: 'lyrics',
        title: 'Lyrics',
        tabLabel: 'Lyrics',
        type: 'lyrics',
        data: {
          synced: true,
          sourceLabel: 'LRCLIB',
          lines: [
            { timeSeconds: 1, text: 'Line 0' },
            { timeSeconds: 5, text: 'Line 1' },
            { timeSeconds: 10, text: 'Line 2' }
          ]
        }
      },
      {
        id: 'credits',
        title: 'Credits',
        tabLabel: 'Credits',
        type: 'credits',
        data: { songwriting: [{ name: 'Thom Yorke', roles: ['Writer'] }], source: 'musicbrainz', sourceLabel: 'MusicBrainz' }
      }
    ];
    uiMgr.renderAllViews(views);
    uiMgr.renderStageNavigation(views, 'lyrics');
    uiMgr.switchStageView('lyrics', { immediate: true });

    assert.equal(viewLyrics.classList.contains('inactive'), false);
    assert.equal(viewLyrics.getAttribute('aria-hidden'), null);
    assert.equal(viewLyrics.getAttribute('inert'), null);
    assert.equal(viewCredits.classList.contains('inactive'), true);
    assert.equal(viewCredits.getAttribute('aria-hidden'), 'true');
    assert.equal(viewCredits.getAttribute('inert'), '');

    // 4. updateActiveLyric sets is-active on lineIndex and is-near on adjacent lines, and clears when index=-1
    uiMgr.updateActiveLyric(1);
    assert.equal(uiMgr._lyricLineEls[0].classList.contains('is-near'), true);
    assert.equal(uiMgr._lyricLineEls[1].classList.contains('is-active'), true);
    assert.equal(uiMgr._lyricLineEls[2].classList.contains('is-near'), true);

    uiMgr.updateActiveLyric(-1);
    assert.equal(uiMgr._lyricLineEls[0].classList.contains('is-near'), false);
    assert.equal(uiMgr._lyricLineEls[1].classList.contains('is-active'), false);
    assert.equal(uiMgr._lyricLineEls[2].classList.contains('is-near'), false);

    // Switching to credits updates active tab/dot
    uiMgr.switchStageView('credits', { immediate: true });
    assert.equal(viewCredits.classList.contains('inactive'), false);
    assert.equal(viewLyrics.classList.contains('inactive'), true);
    assert.equal(stageTabs.children[1].getAttribute('aria-selected'), 'true');
    assert.equal(cycleDots.children[1].classList.contains('is-active'), true);

    // 5. OLED idle dimming avoids document.startViewTransition (prevents top-layer brightness flash)
    let viewTransitionCalls = 0;
    document.startViewTransition = (cb) => {
      viewTransitionCalls += 1;
      cb();
      return {
        updateCallbackDone: Promise.resolve(),
        finished: Promise.resolve()
      };
    };

    // Undimmed non-immediate switch uses View Transitions
    uiMgr.setShowcaseDimmed(false);
    assert.equal(document.body.classList.contains('is-showcase-dimmed'), false);
    assert.equal(document.documentElement.classList.contains('is-showcase-dimmed'), false);
    uiMgr.switchStageView('lyrics', { immediate: false });
    assert.equal(viewTransitionCalls, 1);
    assert.equal(viewLyrics.classList.contains('inactive'), false);

    // Dimmed non-immediate switch skips View Transitions and uses in-DOM is-entering fade
    uiMgr.setShowcaseDimmed(true);
    assert.equal(document.body.classList.contains('is-showcase-dimmed'), true);
    assert.equal(document.documentElement.classList.contains('is-showcase-dimmed'), true);
    uiMgr.switchStageView('credits', { immediate: false });
    assert.equal(viewTransitionCalls, 1);
    assert.equal(viewCredits.classList.contains('inactive'), false);
    assert.equal(viewCredits.classList.contains('is-entering'), true);
    assert.equal(viewLyrics.classList.contains('inactive'), true);
    assert.equal(viewLyrics.classList.contains('is-entering'), false);

    // Switching back clears is-entering from the previous panel
    uiMgr.switchStageView('lyrics', { immediate: false });
    assert.equal(viewTransitionCalls, 1);
    assert.equal(viewLyrics.classList.contains('is-entering'), true);
    assert.equal(viewCredits.classList.contains('is-entering'), false);

    // Restoring undimmed re-enables View Transitions
    uiMgr.setShowcaseDimmed(false);
    assert.equal(document.body.classList.contains('is-showcase-dimmed'), false);
    assert.equal(document.documentElement.classList.contains('is-showcase-dimmed'), false);
    uiMgr.switchStageView('credits', { immediate: false });
    assert.equal(viewTransitionCalls, 2);

    // 6. Pinned loading hold indicator toggles visibility & text and clears on switchStageView/clearStageViews
    elements['stage-pinned-loading'].hidden = true;
    uiMgr.setStageLoadingState(true, 'Credits');
    assert.equal(elements['stage-pinned-loading'].hidden, false);
    assert.equal(elements['stage-pinned-loading-text'].textContent, 'Loading Credits\u2026');

    uiMgr.switchStageView('credits', { immediate: true });
    assert.equal(elements['stage-pinned-loading'].hidden, true);
    assert.equal(elements['stage-pinned-loading-text'].textContent, '');

    uiMgr.setStageLoadingState(true, '');
    assert.equal(elements['stage-pinned-loading'].hidden, false);
    assert.equal(elements['stage-pinned-loading-text'].textContent, 'Loading view\u2026');

    uiMgr.clearStageViews();
    assert.equal(elements['stage-pinned-loading'].hidden, true);
    assert.equal(elements['stage-pinned-loading-text'].textContent, '');
  });
});

// ============================================================================
// 3. AppController Remote Keymap, Screensaver & OLED Zeroing
// ============================================================================

test('AppController: handles remote keys, screensaver wake/activation, and OLED zeroing under screensaver', async () => {
  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;
  const calls = {
    closeSettings: 0,
    scrolled: [],
    screensaver: [],
    orbit: [],
    drift: [],
    pan: [],
    playPause: 0,
    next: 0,
    prev: 0
  };
  let settingsOpen = false;

  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.UI = {
    isSettingsOpen: () => settingsOpen,
    closeSettingsModal: () => {
      settingsOpen = false;
      calls.closeSettings += 1;
    },
    scrollActiveStageView: (px) => calls.scrolled.push(px),
    setScreensaverActive: (active, statusLabel, trackLabel) => calls.screensaver.push({ active, statusLabel, trackLabel }),
    setScreensaverDriftOffset: () => {},
    setPixelOrbitOffset: (x, y) => calls.orbit.push([x, y]),
    setShowcaseProgressDrift: (v) => { calls.drift.push(v); return v; },
    setShowcaseHorizontalPan: (v) => { calls.pan.push(v); return v; },
    setShowcaseDimmed: () => {},
    setShowcaseMode: () => {},
    setKeepScreenAwake: () => {},
    setProgressPauseDimmed: () => {},
    setOledMirrored: () => {},
    updateClock: () => {},
    setCyclePausedState: () => {},
    renderNowPlaying: () => {},
    updateActiveLyric: () => {},
    setAppBooting: () => {},
    clearShowcaseWings: () => {}
  };

  await withMockDocument({}, async () => {
    try {
      const ctrl = new AppController();
      ctrl.state.settings = Config.loadSettings();
      ctrl.state.availableViews = [{ id: 'lyrics' }, { id: 'credits' }];
      ctrl.state.currentViewId = 'lyrics';
      ctrl.bluosController = {
        togglePlayPause: async () => { calls.playPause += 1; },
        nextTrack: async () => { calls.next += 1; },
        previousTrack: async () => { calls.prev += 1; }
      };

      const makeKeyEvt = (key, keyCode) => ({
        key,
        keyCode: keyCode || 0,
        prevented: false,
        preventDefault() { this.prevented = true; }
      });

      // 1. Screensaver consumes first key press and wakes up without triggering transport
      ctrl.state.isScreensaverActive = true;
      const wakeEvt = makeKeyEvt('MediaPlayPause', 415);
      ctrl._handleGlobalKeyDown(wakeEvt, () => {});
      assert.equal(wakeEvt.prevented, true);
      assert.equal(ctrl.state.isScreensaverActive, false);
      assert.equal(calls.playPause, 0);

      // 2. WebOS Back (461) closes open Settings modal; otherwise exits locked Showcase
      settingsOpen = true;
      ctrl._handleGlobalKeyDown(makeKeyEvt('BrowserBack', 461), () => {});
      assert.equal(calls.closeSettings, 1);
      assert.equal(settingsOpen, false);

      ctrl.state.userLockedShowcase = true;
      ctrl._handleGlobalKeyDown(makeKeyEvt('BrowserBack', 461), () => {});
      assert.equal(ctrl.state.userLockedShowcase, false);

      // 3. Typing inside <input> ignores global shortcuts ('s', media keys)
      global.document.activeElement = { tagName: 'INPUT' };
      ctrl._handleGlobalKeyDown(makeKeyEvt('s'), () => {});
      assert.equal(ctrl.state.userLockedShowcase, false);
      global.document.activeElement = null;

      // 4. 's' toggles showcase, Up/Down scroll stage, and media keys dispatch BluOS commands
      ctrl._handleGlobalKeyDown(makeKeyEvt('s'), () => {});
      assert.equal(ctrl.state.userLockedShowcase, true);
      ctrl._handleGlobalKeyDown(makeKeyEvt('s'), () => {});
      assert.equal(ctrl.state.userLockedShowcase, false);

      ctrl._handleGlobalKeyDown(makeKeyEvt('ArrowUp', 38), () => {});
      ctrl._handleGlobalKeyDown(makeKeyEvt('ArrowDown', 40), () => {});
      assert.deepEqual(calls.scrolled, [-220, 220]);

      ctrl._handleGlobalKeyDown(makeKeyEvt('MediaPlayPause', 415), () => {});
      ctrl._handleGlobalKeyDown(makeKeyEvt('MediaTrackNext', 417), () => {});
      ctrl._handleGlobalKeyDown(makeKeyEvt('MediaTrackPrevious', 412), () => {});
      assert.equal(calls.playPause, 1);
      assert.equal(calls.next, 1);
      assert.equal(calls.prev, 1);

      // 5. Housekeeping tick activates screensaver when paused past idleScreensaverMinutes (unless Settings is open)
      const t0 = 1_000_000;
      ctrl.state.lastStatus = { state: 'pause', title: 'Track X', artist: 'Artist Y' };
      ctrl.state.pausedSinceAt = t0;
      ctrl.state.lastActivityAt = t0;
      ctrl.state.settings.ui.idleScreensaverMinutes = 5;

      settingsOpen = true;
      ctrl._runHousekeepingTick(t0 + 6 * 60 * 1000);
      assert.equal(ctrl.state.isScreensaverActive, false);

      settingsOpen = false;
      ctrl._runHousekeepingTick(t0 + 6 * 60 * 1000);
      assert.equal(ctrl.state.isScreensaverActive, true);
      assert.equal(calls.screensaver[calls.screensaver.length - 1].active, true);
      assert.equal(calls.screensaver[calls.screensaver.length - 1].trackLabel, 'Track X — Artist Y');

      // 6. _syncOledPositions zeroes orbit, drift, and pan when screensaver is active
      ctrl.state.lastOrbitX = 4;
      ctrl.state.lastOrbitY = -3;
      ctrl.state.lastShowcaseDriftY = 10;
      ctrl.state.lastShowcasePanX = 32;
      ctrl._syncOledPositions(t0 + 6 * 60 * 1000);
      assert.deepEqual(calls.orbit[calls.orbit.length - 1], [0, 0]);
      assert.equal(calls.drift[calls.drift.length - 1], 0);
      assert.equal(calls.pan[calls.pan.length - 1], 0);
    } finally {
      globalThis.BluOSTV.UI = prevUI;
    }
  });
});

test('Signal Path popover: builds honest BluOS telemetry nodes, renders DOM, and closes on Back/idle/hide', async () => {
  const audioFormatBadge = createMockElement('button', 'audio-format-badge');
  const pillSep = createMockElement('span', '');
  pillSep.className = 'pill-sep';
  audioFormatBadge.appendChild(pillSep);

  const signalPopover = createMockElement('div', 'signal-path-popover');
  const signalChain = createMockElement('ol', 'signal-path-chain');

  const elements = {
    'audio-format-badge': audioFormatBadge,
    'audio-service-name': createMockElement('span', 'audio-service-name'),
    'audio-quality-text': createMockElement('span', 'audio-quality-text'),
    'signal-path-popover': signalPopover,
    'signal-path-chain': signalChain,
    'track-title': createMockElement('h1', 'track-title'),
    'track-artist': createMockElement('p', 'track-artist'),
    'track-album': createMockElement('p', 'track-album'),
    'demo-badge': createMockElement('span', 'demo-badge'),
    'transport-controls': createMockElement('div', 'transport-controls'),
    'btn-prev': createMockElement('button', 'btn-prev'),
    'btn-next': createMockElement('button', 'btn-next'),
    'btn-play-pause': createMockElement('button', 'btn-play-pause'),
    'play-pause-glyph': createMockElement('span', 'play-pause-glyph'),
    'volume-controls': createMockElement('div', 'volume-controls'),
    'volume-value': createMockElement('span', 'volume-value'),
    'time-elapsed': createMockElement('span', 'time-elapsed'),
    'time-total': createMockElement('span', 'time-total'),
    'progress-fill': createMockElement('div', 'progress-fill'),
    'progress-thumb': createMockElement('div', 'progress-thumb'),
    'progress-bar': createMockElement('div', 'progress-bar')
  };

  await withMockDocument(elements, async () => {
    const uiMgr = new UIManager();
    let toggledState = null;
    uiMgr.init({
      getSettings: () => Config.loadSettings(),
      onSignalPathToggled: (isOpen) => { toggledState = isOpen; }
    });

    // 1. Rich streamFormat + db telemetry
    uiMgr.renderConnectionState({
      state: 'connected',
      playerName: 'Salon',
      brand: 'NAD',
      modelName: 'C 399'
    });
    uiMgr.renderNowPlaying({
      state: 'stream',
      title: 'Trash (Remastered)',
      artist: 'Suede',
      service: 'TIDAL connect',
      quality: 'cd',
      streamFormat: 'FLAC 44100/16/2',
      volume: 39,
      db: -31.5,
      mute: false
    }, null, Config.loadSettings());

    // Top-bar chip preserves raw quality text
    assert.equal(elements['audio-service-name'].textContent, 'TIDAL connect');
    assert.equal(elements['audio-quality-text'].textContent, 'cd');
    assert.equal(audioFormatBadge.hidden, false);

    uiMgr.openSignalPathPopover();
    assert.equal(uiMgr.isSignalPathOpen(), true);
    assert.equal(toggledState, true);
    assert.equal(audioFormatBadge.getAttribute('aria-expanded'), 'true');
    assert.equal(audioFormatBadge.classList.contains('is-open'), true);
    assert.equal(signalChain.children.length, 3);
    assert.equal(signalChain.children[0].children[1].children[0].textContent, 'TIDAL Connect');
    assert.equal(signalChain.children[0].children[1].children[1].textContent, 'Direct stream');
    assert.equal(signalChain.children[1].children[1].children[0].textContent, 'FLAC 44.1 kHz / 16-bit');
    assert.equal(signalChain.children[1].children[1].children[1].textContent, '2 ch • CD');
    assert.equal(signalChain.children[2].children[1].children[0].textContent, 'Salon (NAD C 399)');
    assert.equal(signalChain.children[2].children[1].children[1].textContent, 'Volume 39% (-31.5 dB)');

    // 2. HDMI eARC / Capture degrades honestly when streamFormat & quality are empty
    uiMgr.renderNowPlaying({
      state: 'stream',
      title: 'HDMI eARC',
      service: 'Capture',
      quality: '',
      streamFormat: '',
      streamUrl: 'Capture:hw:soundchassis,0/1/25/2?id=xdynamic-Source8',
      volume: 29,
      mute: false
    }, null, Config.loadSettings());
    assert.equal(signalChain.children[0].children[1].children[0].textContent, 'HDMI eARC');
    assert.equal(signalChain.children[0].children[1].children[1].textContent, 'Local capture input');
    assert.equal(signalChain.children[1].children[1].children[0].textContent, 'Format unreported');
    assert.equal(signalChain.children[1].children[1].children[1].textContent, 'Handled in hardware');

    // 3. Radio Paradise displays station/mix in source badge and Signal Path source node
    uiMgr.renderNowPlaying({
      state: 'stream',
      title: 'On The Road To Find Out',
      artist: 'Cat Stevens',
      album: 'Tea for the Tillerman',
      service: 'Radio Paradise',
      station: 'Mellow Mix',
      quality: 'cd',
      streamFormat: 'FLAC 16/44.1',
      streamUrl: 'RadioParadise:/1:4/Mellow%20Mix',
      volume: 12,
      mute: false
    }, null, Config.loadSettings());
    assert.equal(elements['audio-service-name'].textContent, 'Radio Paradise \u2014 Mellow Mix');
    assert.equal(elements['audio-quality-text'].textContent, 'cd');
    assert.equal(signalChain.children[0].children[1].children[0].textContent, 'Radio Paradise');
    assert.equal(signalChain.children[0].children[1].children[1].textContent, 'Mellow Mix \u2022 Network stream');

    // Avoid duplicating station when it matches service name
    uiMgr.renderNowPlaying({
      state: 'stream',
      title: 'On The Road To Find Out',
      artist: 'Cat Stevens',
      service: 'Radio Paradise',
      station: 'Radio Paradise',
      quality: 'cd',
      streamUrl: 'RadioParadise:/1:4/Mellow%20Mix'
    }, null, Config.loadSettings());
    assert.equal(elements['audio-service-name'].textContent, 'Radio Paradise');
    assert.equal(signalChain.children[0].children[1].children[1].textContent, 'Network stream');

    // 4. Fallback when streamFormat is absent + fixed volume + grouped
    const tierModel = uiMgr._buildSignalPathModel({
      state: 'play',
      service: 'Qobuz',
      quality: 'hd',
      volume: -1,
      group: 'Salon + Kitchen'
    }, { playerName: 'Salon', brand: 'NAD', modelName: 'NAD C 399' });
    assert.equal(tierModel.nodes[1].label, 'Hi-Res tier');
    assert.equal(tierModel.nodes[1].sub, 'Rate not reported');
    assert.equal(tierModel.nodes[2].label, 'Salon (NAD C 399)');
    assert.equal(tierModel.nodes[2].sub, 'Fixed volume • Grouped');

    // 5. Hiding the source chip closes the popover automatically
    uiMgr.renderNowPlaying({ state: 'stop', service: '', quality: '' }, null, Config.loadSettings());
    assert.equal(audioFormatBadge.hidden, true);
    assert.equal(uiMgr.isSignalPathOpen(), false);
    assert.equal(toggledState, false);
  });

  // 5. AppController closes Signal Path popover on webOS Back (461) and 2m idle timeout
  const prevUI = globalThis.BluOSTV.UI;
  let signalOpen = true;
  let signalCloseCalls = 0;
  globalThis.BluOSTV.UI = {
    isSettingsOpen: () => false,
    closeSettingsModal: () => {},
    isSignalPathOpen: () => signalOpen,
    closeSignalPathPopover: () => {
      signalOpen = false;
      signalCloseCalls += 1;
    },
    setScreensaverActive: () => {},
    setScreensaverDriftOffset: () => {},
    setPixelOrbitOffset: () => {},
    setShowcaseProgressDrift: () => 0,
    setShowcaseHorizontalPan: () => 0,
    setShowcaseDimmed: () => {},
    setShowcaseMode: () => {},
    setKeepScreenAwake: () => {},
    setProgressPauseDimmed: () => {},
    setOledMirrored: () => {},
    updateClock: () => {},
    setCyclePausedState: () => {},
    renderNowPlaying: () => {},
    updateActiveLyric: () => {},
    setAppBooting: () => {},
    clearShowcaseWings: () => {}
  };

  await withMockDocument({}, async () => {
    try {
      const ctrl = new AppController();
      ctrl.state.settings = Config.loadSettings();
      ctrl.state.signalPathOpenedAt = 1_000_000;
      ctrl.state.lastActivityAt = 1_000_000;
      const backEvt = { key: 'BrowserBack', keyCode: 461, prevented: false, preventDefault() { this.prevented = true; } };
      ctrl._handleGlobalKeyDown(backEvt, () => {});
      assert.equal(backEvt.prevented, true);
      assert.equal(signalCloseCalls, 1);
      assert.equal(signalOpen, false);

      // Default 20s timeout: stays open at 15s, closes at 20s
      signalOpen = true;
      ctrl.state.signalPathOpenedAt = 1_000_000;
      ctrl.state.lastActivityAt = 1_000_000;
      ctrl._runHousekeepingTick(1_000_000 + 15 * 1000);
      assert.equal(signalOpen, true);
      ctrl._runHousekeepingTick(1_000_000 + 20 * 1000 + 100);
      assert.equal(signalCloseCalls, 2);
      assert.equal(signalOpen, false);

      // Configured 45s timeout and 0 (off)
      signalOpen = true;
      ctrl.state.settings.ui.signalPathTimeoutSeconds = 45;
      ctrl.state.signalPathOpenedAt = 2_000_000;
      ctrl.state.lastActivityAt = 2_000_000;
      ctrl._runHousekeepingTick(2_000_000 + 25 * 1000);
      assert.equal(signalOpen, true);
      ctrl._runHousekeepingTick(2_000_000 + 45 * 1000 + 100);
      assert.equal(signalCloseCalls, 3);
      assert.equal(signalOpen, false);

      signalOpen = true;
      ctrl.state.settings.ui.signalPathTimeoutSeconds = 0;
      ctrl.state.signalPathOpenedAt = 3_000_000;
      ctrl.state.lastActivityAt = 3_000_000;
      ctrl._runHousekeepingTick(3_000_000 + 120 * 1000);
      assert.equal(signalOpen, true);
      assert.equal(signalCloseCalls, 3);
    } finally {
      globalThis.BluOSTV.UI = prevUI;
    }
  });
});

test('Player Switcher popover: no scan button, handles 1-player & multi-player modes, mutual exclusion, and switchActivePlayer resets session', async () => {
  const connPill = createMockElement('button', 'connection-pill');
  const connChevron = createMockElement('span', 'connection-pill-chevron');
  const switcherPopover = createMockElement('div', 'player-switcher-popover');
  const switcherTitle = createMockElement('span', 'player-switcher-title');
  const switcherList = createMockElement('ul', 'player-switcher-list');
  const switcherFooter = createMockElement('div', 'player-switcher-footer');
  const switcherSettingsBtn = createMockElement('button', 'btn-player-switcher-settings');
  const signalPopover = createMockElement('div', 'signal-path-popover');
  const audioFormatBadge = createMockElement('button', 'audio-format-badge');

  const elements = {
    'connection-pill': connPill,
    'connection-pill-chevron': connChevron,
    'player-switcher-popover': switcherPopover,
    'player-switcher-title': switcherTitle,
    'player-switcher-list': switcherList,
    'player-switcher-footer': switcherFooter,
    'btn-player-switcher-settings': switcherSettingsBtn,
    'signal-path-popover': signalPopover,
    'audio-format-badge': audioFormatBadge
  };

  let knownPlayers = [
    { ip: '192.168.1.50', port: 11000, mac: 'AA:01', name: 'Living Room', isActive: true, online: true, state: 'play', artist: 'Suede', title: 'Trash' }
  ];
  let isDemo = false;
  let selectedPlayer = null;
  let settingsOpened = false;

  await withMockDocument(elements, async () => {
    const uiMgr = new UI.constructor();
    uiMgr.init({
      getSettings: () => ({ demo: { enabled: isDemo } }),
      getKnownPlayers: () => knownPlayers,
      onProbePlayers: async (list) => list.map((p) => Object.assign({}, p, { online: true, state: p.state || 'idle' })),
      onSelectPlayer: (p) => { selectedPlayer = p; },
      onSignalPathToggled: () => {}
    });
    uiMgr.openSettingsModal = () => { settingsOpened = true; };

    // 1. Single player: chevron hidden, popover opens with title "BluOS Player" and no scan button
    uiMgr.updateConnectionPillSwitcherState(1);
    assert.equal(connChevron.hidden, true);
    uiMgr.openPlayerSwitcherPopover();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(uiMgr.isPlayerSwitcherOpen(), true);
    assert.equal(switcherTitle.textContent, 'BluOS Player');
    assert.equal(switcherFooter.hidden, false);
    assert.equal(switcherList.children.length, 1);
    assert.equal(/scan\s*lan/i.test(switcherTitle.textContent), false);

    // Clicking "Scan / Manage in Settings…" closes popover and opens Settings
    switcherSettingsBtn.dispatchEvent({ type: 'click', target: switcherSettingsBtn });
    assert.equal(uiMgr.isPlayerSwitcherOpen(), false);
    assert.equal(settingsOpened, true);

    // 2. Mutual exclusion with Signal Path popover
    uiMgr.openSignalPathPopover();
    assert.equal(uiMgr.isSignalPathOpen(), true);
    uiMgr.openPlayerSwitcherPopover();
    assert.equal(uiMgr.isPlayerSwitcherOpen(), true);
    assert.equal(uiMgr.isSignalPathOpen(), false);

    // 3. Multi-player Demo Mode hides Settings footer and shows chevron
    isDemo = true;
    knownPlayers = [
      { ip: 'mock-bluos', host: 'mock-bluos', port: 11000, mac: '00:11', name: 'Living Room Streamer', isActive: true, state: 'play', title: 'Glass Harbor', artist: 'Kestrel & Loom' },
      { ip: 'mock-bluos-studio', host: 'mock-bluos-studio', port: 11000, mac: '00:22', name: 'Studio Monitor', isActive: false, state: 'play', title: 'Cinder Waltz', artist: 'Velvet Pier', group: 'Studio' }
    ];
    uiMgr.openPlayerSwitcherPopover();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(connChevron.hidden, false);
    assert.equal(switcherTitle.textContent, 'BluOS Players');
    assert.equal(switcherFooter.hidden, true);
    assert.equal(switcherList.children.length, 2);

    // Clicking second player closes popover and triggers onSelectPlayer
    const secondBtn = switcherList.children[1].children[0];
    secondBtn.dispatchEvent({ type: 'click', target: secondBtn });
    assert.equal(uiMgr.isPlayerSwitcherOpen(), false);
    assert.equal(selectedPlayer.host, 'mock-bluos-studio');
  });

  // 4. AppController.switchActivePlayer resets session, queue, scrobbler, and closes popover on Back/idle
  const prevUI = globalThis.BluOSTV.UI;
  let switcherOpen = true;
  let switcherCloseCalls = 0;
  globalThis.BluOSTV.UI = {
    isSettingsOpen: () => false,
    closeSettingsModal: () => {},
    isSignalPathOpen: () => false,
    closeSignalPathPopover: () => {},
    isPlayerSwitcherOpen: () => switcherOpen,
    closePlayerSwitcherPopover: () => { switcherOpen = false; switcherCloseCalls += 1; },
    updateConnectionPillSwitcherState: () => {},
    clearStageViews: () => {},
    renderNowPlaying: () => {},
    renderAlbumSessionBadge: () => {},
    setScreensaverActive: () => {},
    setScreensaverDriftOffset: () => {},
    setPixelOrbitOffset: () => {},
    setShowcaseProgressDrift: () => 0,
    setShowcaseHorizontalPan: () => 0,
    setShowcaseDimmed: () => {},
    setShowcaseMode: () => {},
    setKeepScreenAwake: () => {},
    setProgressPauseDimmed: () => {},
    setOledMirrored: () => {},
    updateClock: () => {},
    setCyclePausedState: () => {},
    updateActiveLyric: () => {},
    setAppBooting: () => {},
    clearShowcaseWings: () => {},
    applyTvSafeArea: () => {}
  };

  await withMockDocument({}, async () => {
    try {
      const ctrl = new AppController();
      ctrl.state.settings = Config.saveSettings({
        demo: { enabled: false },
        bluos: { ip: '192.168.1.50', port: 11000, mac: 'AA:01', playerName: 'Living Room' }
      });
      ctrl.state.lastPlaylistQueue = { songs: [{ id: 1, title: 'Old' }] };
      let reconnected = 0;
      let scrobblerReset = 0;
      let albumReset = 0;
      ctrl.bluosController = { reconnect: () => { reconnected += 1; } };
      ctrl.scrobbler = { reset: () => { scrobblerReset += 1; }, onSettingsChanged: () => {} };
      ctrl.albumSessionTracker = { reset: () => { albumReset += 1; }, getSnapshot: () => ({ active: false }) };

      ctrl.switchActivePlayer({ ip: '192.168.1.51', port: 11000, mac: 'AA:02', name: 'Studio' });
      assert.equal(ctrl.state.settings.bluos.ip, '192.168.1.51');
      assert.equal(ctrl.state.settings.bluos.playerName, 'Studio');
      assert.equal(ctrl.state.lastPlaylistQueue, null);
      assert.equal(reconnected, 1);
      assert.equal(scrobblerReset, 1);
      assert.equal(albumReset, 1);

      // Back closes switcher popover
      switcherOpen = true;
      const backEvt = { key: 'BrowserBack', keyCode: 461, prevented: false, preventDefault() { this.prevented = true; } };
      ctrl._handleGlobalKeyDown(backEvt, () => {});
      assert.equal(backEvt.prevented, true);
      assert.equal(switcherOpen, false);
      assert.equal(switcherCloseCalls, 1);

      // Idle timeout closes switcher popover
      switcherOpen = true;
      ctrl.state.settings.ui.signalPathTimeoutSeconds = 20;
      ctrl.state.playerSwitcherOpenedAt = 1_000_000;
      ctrl.state.lastActivityAt = 1_000_000;
      ctrl._runHousekeepingTick(1_000_000 + 21 * 1000);
      assert.equal(switcherOpen, false);
      assert.equal(switcherCloseCalls, 2);

      // Demo Mode room list exposes 3 rooms and switches activeHost
      const MockBluOS = require('../js/mock-bluos.js');
      const prevMock = globalThis.BluOSTV.MockBluOS;
      globalThis.BluOSTV.MockBluOS = MockBluOS;
      try {
        ctrl.state.settings = Config.saveSettings({ demo: { enabled: true, activeHost: 'mock-bluos' } });
        const demoList = ctrl.getKnownPlayersList();
        assert.equal(demoList.length, 3);
        assert.equal(demoList[0].isActive, true);
        ctrl.switchActivePlayer(demoList[1]);
        assert.equal(ctrl.state.settings.demo.activeHost, 'mock-bluos-studio');
        assert.equal(reconnected, 2);
        assert.equal(ctrl.getKnownPlayersList()[1].isActive, true);
      } finally {
        globalThis.BluOSTV.MockBluOS = prevMock;
      }
    } finally {
      globalThis.BluOSTV.UI = prevUI;
    }
  });
});

test('Airable Live Radio UI & AppController: empty artist hides subtitle, LIVE indicator toggles cleanly, connecting & settle debounce gate fetchAll', async () => {
  const timeRow = createMockElement('div', '');
  const progressBar = createMockElement('div', 'progress-bar');
  const liveIndicator = createMockElement('div', 'live-indicator');
  liveIndicator.hidden = true;
  const progressSection = createMockElement('div', '');
  progressSection.querySelector = (sel) => (sel === '.time-row' ? timeRow : null);
  progressSection.appendChild(progressBar);
  progressSection.appendChild(timeRow);
  progressSection.appendChild(liveIndicator);

  const audioFormatBadge = createMockElement('button', 'audio-format-badge');
  const pillSep = createMockElement('span', '');
  audioFormatBadge.querySelector = () => pillSep;

  const elements = {
    'track-title': createMockElement('h1', 'track-title'),
    'track-artist': createMockElement('p', 'track-artist'),
    'track-album': createMockElement('p', 'track-album'),
    'audio-format-badge': audioFormatBadge,
    'audio-service-name': createMockElement('span', 'audio-service-name'),
    'audio-quality-text': createMockElement('span', 'audio-quality-text'),
    'progress-bar': progressBar,
    'live-indicator': liveIndicator,
    'time-elapsed': createMockElement('span', 'time-elapsed'),
    'time-total': createMockElement('span', 'time-total'),
    'progress-fill': createMockElement('div', 'progress-fill'),
    'progress-thumb': createMockElement('div', 'progress-thumb'),
    'demo-badge': createMockElement('span', 'demo-badge'),
    'transport-controls': createMockElement('div', 'transport-controls'),
    'volume-controls': createMockElement('div', 'volume-controls'),
    'volume-value': createMockElement('span', 'volume-value')
  };

  await withMockDocument(elements, async () => {
    const origQS = global.document.querySelector;
    global.document.querySelector = (sel) => {
      if (sel && sel.includes('.progress-section')) return progressSection;
      return origQS ? origQS(sel) : null;
    };
    try {
      const uiMgr = new UIManager();
      uiMgr.renderNowPlaying({
        state: 'stream',
        title: 'גלגלצ',
        artist: '',
        album: '',
        station: 'גלגלצ',
        service: 'Radio',
        quality: '128',
        streamUrl: 'Airable:radio:https://7818664144.airable.io/radio/station/5769765987992287',
        isLiveRadio: true,
        radioHasTrack: false,
        secs: 42,
        totlen: 0
      }, null, Config.loadSettings());

      assert.equal(elements['track-title'].textContent, 'גלגלצ');
      assert.equal(elements['track-artist'].textContent, '');
      assert.equal(elements['track-artist'].hidden, true);
      assert.equal(elements['audio-service-name'].textContent, 'Radio \u2014 גלגלצ');
      assert.equal(progressSection.hidden, false);
      assert.equal(progressSection.classList.contains('is-live-stream'), true);
      assert.equal(progressBar.hidden, true);
      assert.equal(timeRow.hidden, true);
      assert.equal(liveIndicator.hidden, false);

      // Switching back to a normal TIDAL track restores progress bar and artist line
      uiMgr.renderNowPlaying({
        state: 'play',
        title: 'Bet',
        artist: 'Snarky Puppy',
        album: 'Bet',
        service: 'TIDAL',
        quality: 'hd',
        isLiveRadio: false,
        radioHasTrack: false,
        secs: 124,
        totlen: 334
      }, null, Config.loadSettings());

      assert.equal(elements['track-artist'].textContent, 'Snarky Puppy');
      assert.equal(elements['track-artist'].hidden, false);
      assert.equal(progressSection.classList.contains('is-live-stream'), false);
      assert.equal(progressBar.hidden, false);
      assert.equal(timeRow.hidden, false);
      assert.equal(liveIndicator.hidden, true);

      // Tuning in mid-commercial with multi-segment station name trims badge to first segment only
      uiMgr.renderNowPlaying({
        state: 'stream',
        title: 'NPO Radio 2 - NPO Radio 2 Top 2000 - NPO',
        artist: '',
        album: '',
        station: 'NPO Radio 2 - NPO Radio 2 Top 2000 - NPO',
        service: 'Radio',
        quality: '192',
        streamUrl: 'Airable:radio:https://7818664144.airable.io/radio/station/1649039696902036',
        isLiveRadio: true,
        radioHasTrack: false,
        secs: 112,
        totlen: 0
      }, null, Config.loadSettings());
      assert.equal(elements['audio-service-name'].textContent, 'Radio \u2014 NPO Radio 2');
      assert.equal(elements['track-title'].textContent, 'NPO Radio 2 - NPO Radio 2 Top 2000 - NPO');

      // Remembering a clean station name keeps the badge stable during later commercial bumpers
      const npoUrl = 'Airable:radio:https://7818664144.airable.io/radio/station/999999';
      uiMgr.renderNowPlaying({
        state: 'stream',
        title: 'Some Song',
        artist: 'Some Artist',
        station: 'NPO Radio 2',
        service: 'Radio',
        quality: '192',
        streamUrl: npoUrl,
        isLiveRadio: true,
        radioHasTrack: true,
        totlen: 0
      }, null, Config.loadSettings());
      assert.equal(elements['audio-service-name'].textContent, 'Radio \u2014 NPO Radio 2');

      uiMgr.renderNowPlaying({
        state: 'stream',
        title: 'Sponsor Break - NPO Radio 2 - NPO',
        artist: '',
        station: 'Sponsor Break - NPO Radio 2 - NPO',
        service: 'Radio',
        quality: '192',
        streamUrl: npoUrl,
        isLiveRadio: true,
        radioHasTrack: false,
        totlen: 0
      }, null, Config.loadSettings());
      assert.equal(elements['audio-service-name'].textContent, 'Radio \u2014 NPO Radio 2');
      assert.equal(elements['track-title'].textContent, 'Sponsor Break - NPO Radio 2 - NPO');

      // Non-isLiveRadio services (e.g. Radio Paradise) keep station verbatim
      uiMgr.renderNowPlaying({
        state: 'stream',
        title: 'Track',
        artist: 'Artist',
        station: 'Mellow Mix - HD',
        service: 'Radio Paradise',
        quality: 'cd',
        streamUrl: 'RadioParadise:/1:4/Mellow%20Mix',
        isLiveRadio: false,
        totlen: 299
      }, null, Config.loadSettings());
      assert.equal(elements['audio-service-name'].textContent, 'Radio Paradise \u2014 Mellow Mix - HD');
    } finally {
      global.document.querySelector = origQS;
    }
  });

  // AppController connecting gate + settle debounce + station-only skip
  const prevUI = globalThis.BluOSTV.UI;
  const prevMetadata = globalThis.BluOSTV.Metadata;
  globalThis.BluOSTV.Metadata = require('../js/metadata.js');
  globalThis.BluOSTV.UI = {
    clearStageViews: () => {},
    clearShowcaseWings: () => {},
    hideShowcaseWingWhisper: () => {},
    renderNowPlaying: () => {},
    updateProgress: () => {},
    updateActiveLyric: () => {},
    setShowcaseMode: () => {},
    setCyclePausedState: () => {},
    setKeepScreenAwake: () => {},
    setProgressPauseDimmed: () => {},
    setShowcaseDimmed: () => {},
    setAppBooting: () => {},
    renderAllViews: () => {},
    renderStageNavigation: () => {}
  };

  await withMockDocument({}, async () => {
    try {
      const fetchCalls = [];
      const ctrl = new AppController();
      ctrl._radioSettleDelayMs = 40;
      ctrl.state.settings = Config.loadSettings();
      ctrl._syncAdaptiveAccentColor = () => {};
      ctrl.metadataEngine = {
        fetchAll: (status) => {
          fetchCalls.push({ title: status.title, artist: status.artist });
          return Promise.resolve({ views: [], shouldFallbackToShowcase: true });
        }
      };

      // 1. Station-only radio skips fetchAll and falls back to Showcase
      ctrl._handleBluOSStatus({
        state: 'stream',
        title: 'גלגלצ',
        artist: '',
        album: '',
        station: 'גלגלצ',
        service: 'Radio',
        isLiveRadio: true,
        radioHasTrack: false,
        totlen: 0
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(fetchCalls.length, 0);
      assert.equal(ctrl.state.autoFallbackShowcase, true);

      // 2. Track-bearing radio in 'connecting' waits until 'stream' + settle delay
      ctrl._handleBluOSStatus({
        state: 'connecting',
        title: 'We Three Kings',
        artist: 'Ella Fitzgerald',
        album: '',
        station: 'Christmas FM Classics',
        service: 'Radio',
        isLiveRadio: true,
        radioHasTrack: true,
        totlen: 0
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(fetchCalls.length, 0);

      ctrl._handleBluOSStatus({
        state: 'stream',
        title: 'We Three Kings',
        artist: 'Ella Fitzgerald',
        album: '',
        station: 'Christmas FM Classics',
        service: 'Radio',
        isLiveRadio: true,
        radioHasTrack: true,
        totlen: 0
      });
      assert.equal(fetchCalls.length, 0);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(fetchCalls.length, 1);
      assert.deepEqual(fetchCalls[0], { title: 'We Three Kings', artist: 'Ella Fitzgerald' });

      // 3. Changing track before settle timer expires cancels first fetch
      ctrl._handleBluOSStatus({
        state: 'stream',
        title: 'First Song',
        artist: 'Band A',
        album: '',
        station: 'WXPN',
        service: 'Radio',
        isLiveRadio: true,
        radioHasTrack: true,
        totlen: 0
      });
      await new Promise((r) => setTimeout(r, 15));
      ctrl._handleBluOSStatus({
        state: 'stream',
        title: 'Second Song',
        artist: 'Band B',
        album: '',
        station: 'WXPN',
        service: 'Radio',
        isLiveRadio: true,
        radioHasTrack: true,
        totlen: 0
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(fetchCalls.length, 2);
      assert.deepEqual(fetchCalls[1], { title: 'Second Song', artist: 'Band B' });
    } finally {
      globalThis.BluOSTV.UI = prevUI;
      globalThis.BluOSTV.Metadata = prevMetadata;
    }
  });
});

test('AppController Showcase auto-fallback hysteresis and Showcase hold prevent mode whiplash', async () => {
  const prevUI = globalThis.BluOSTV && globalThis.BluOSTV.UI;
  const prevMetadata = globalThis.BluOSTV && globalThis.BluOSTV.Metadata;

  globalThis.BluOSTV = globalThis.BluOSTV || {};
  globalThis.BluOSTV.Metadata = require('../js/metadata.js');

  await withMockDocument({}, async () => {
    const modeChanges = [];
    globalThis.BluOSTV.UI = {
      clearStageViews: () => {},
      clearShowcaseWings: () => {},
      hideShowcaseWingWhisper: () => {},
      renderNowPlaying: () => {},
      updateProgress: () => {},
      updateActiveLyric: () => {},
      setShowcaseMode: (flag) => { modeChanges.push(Boolean(flag)); },
      setCyclePausedState: () => {},
      setKeepScreenAwake: () => {},
      setProgressPauseDimmed: () => {},
      setShowcaseDimmed: () => {},
      setAppBooting: () => {},
      renderAllViews: () => {},
      renderStageNavigation: () => {},
      switchStageView: () => {},
      setStageLoadingState: () => {},
      setCycleStatus: () => {}
    };

    try {
      const makeView = (id, title) => ({ id, title, tabLabel: title, type: 'artist', data: { name: title, bio: 'Sample bio text.' } });
      const makeCtrl = (fetchAllImpl) => {
        const ctrl = new AppController();
        ctrl._radioSettleDelayMs = 15;
        ctrl._showcaseFallbackDelaysMs = {
          emptyTrack: 35,
          stationRadio: 55,
          noViews: 35
        };
        ctrl.state.settings = Config.loadSettings();
        ctrl._syncAdaptiveAccentColor = () => {};
        ctrl.metadataEngine = { fetchAll: fetchAllImpl };
        return ctrl;
      };

      // 1. Editorial -> station-only radio -> new radio song within grace window stays in Editorial
      {
        const ctrl = makeCtrl((status) => Promise.resolve({
          views: [makeView('artist', status.artist || status.title)],
          shouldFallbackToShowcase: false
        }));
        ctrl._handleBluOSStatus({
          state: 'stream',
          title: 'Song One',
          artist: 'Artist One',
          album: '',
          station: 'WXPN',
          service: 'Radio',
          isLiveRadio: true,
          radioHasTrack: true,
          totlen: 0
        });
        await new Promise((r) => setTimeout(r, 35));
        assert.equal(ctrl.state.autoFallbackShowcase, false);
        modeChanges.length = 0;

        ctrl._handleBluOSStatus({
          state: 'stream',
          title: 'WXPN',
          artist: 'Station ID',
          album: '',
          station: 'WXPN',
          service: 'Radio',
          isLiveRadio: true,
          radioHasTrack: false,
          totlen: 0
        });
        assert.equal(ctrl.state.autoFallbackShowcase, false, 'defers Showcase on station-only break after Editorial track');
        assert.equal(modeChanges.includes(true), false);

        await new Promise((r) => setTimeout(r, 20));
        ctrl._handleBluOSStatus({
          state: 'stream',
          title: 'Song Two',
          artist: 'Artist Two',
          album: '',
          station: 'WXPN',
          service: 'Radio',
          isLiveRadio: true,
          radioHasTrack: true,
          totlen: 0
        });
        await new Promise((r) => setTimeout(r, 70));
        assert.equal(ctrl.state.autoFallbackShowcase, false);
        assert.equal(modeChanges.includes(true), false, 'never flashed Showcase during brief station ID');
      }

      // 2. Editorial -> station-only radio sustained past grace window enters Showcase
      {
        const ctrl = makeCtrl(() => Promise.resolve({
          views: [makeView('artist', 'Artist One')],
          shouldFallbackToShowcase: false
        }));
        ctrl._handleBluOSStatus({
          state: 'stream',
          title: 'Song One',
          artist: 'Artist One',
          album: '',
          station: 'WXPN',
          service: 'Radio',
          isLiveRadio: true,
          radioHasTrack: true,
          totlen: 0
        });
        await new Promise((r) => setTimeout(r, 35));
        assert.equal(ctrl.state.autoFallbackShowcase, false);

        ctrl._handleBluOSStatus({
          state: 'stream',
          title: 'WXPN',
          artist: '',
          album: '',
          station: 'WXPN',
          service: 'Radio',
          isLiveRadio: true,
          radioHasTrack: false,
          totlen: 0
        });
        assert.equal(ctrl.state.autoFallbackShowcase, false);
        await new Promise((r) => setTimeout(r, 75));
        assert.equal(ctrl.state.autoFallbackShowcase, true, 'enters Showcase after sustained station-only radio');
      }

      // 3. Editorial -> empty trackKey gap -> new track cancels timer; sustained empty enters Showcase
      {
        const ctrl = makeCtrl(() => Promise.resolve({
          views: [makeView('artist', 'Artist')],
          shouldFallbackToShowcase: false
        }));
        ctrl._onTrackChanged('song a::artist a::album a', { title: 'Song A', artist: 'Artist A', album: 'Album A' });
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(ctrl.state.autoFallbackShowcase, false);
        modeChanges.length = 0;

        ctrl._onTrackChanged('', { state: 'connecting', title: '', artist: '', album: '' });
        assert.equal(ctrl.state.autoFallbackShowcase, false, 'defers Showcase on empty trackKey gap');
        await new Promise((r) => setTimeout(r, 15));
        ctrl._onTrackChanged('song b::artist b::album b', { title: 'Song B', artist: 'Artist B', album: 'Album B' });
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(ctrl.state.autoFallbackShowcase, false);
        assert.equal(modeChanges.includes(true), false, 'cancelled empty-track Showcase timer on next track');

        ctrl._onTrackChanged('', { state: 'stop', title: '', artist: '', album: '' });
        assert.equal(ctrl.state.autoFallbackShowcase, false);
        await new Promise((r) => setTimeout(r, 55));
        assert.equal(ctrl.state.autoFallbackShowcase, true, 'enters Showcase after sustained empty trackKey');
      }

      // 4a. Showcase hold: track with 0 metadata stays in Showcase (never flashes Editorial)
      {
        const showcaseActiveFlags = [];
        const ctrl = makeCtrl((_status, opts) => {
          showcaseActiveFlags.push(opts.showcaseActive);
          return Promise.resolve({ views: [], shouldFallbackToShowcase: true });
        });
        ctrl.state.autoFallbackShowcase = true;
        ctrl.state.currentTrackKey = 'prev::none::';
        modeChanges.length = 0;

        ctrl._onTrackChanged('no meta::artist::album', { title: 'No Meta', artist: 'Artist', album: 'Album' });
        assert.equal(ctrl.state.autoFallbackShowcase, true, 'holds Showcase immediately on track change');
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(ctrl.state.autoFallbackShowcase, true);
        assert.equal(modeChanges.includes(false), false, 'never exited Showcase for a 0-view track');
        assert.deepEqual(showcaseActiveFlags, [false], 'does not falsely mark userLockedShowcase showcaseActive');
      }

      // 4b. Showcase hold: track emitting a partial view exits Showcase only once first view arrives
      {
        let emitSection = null;
        let resolveAll = null;
        const ctrl = makeCtrl((_status, opts) => {
          emitSection = opts.onSection;
          return new Promise((resolve) => { resolveAll = resolve; });
        });
        ctrl.state.autoFallbackShowcase = true;
        ctrl.state.currentTrackKey = 'prev::none::';
        modeChanges.length = 0;

        ctrl._onTrackChanged('has meta::artist::album', { title: 'Has Meta', artist: 'Artist', album: 'Album' });
        assert.equal(ctrl.state.autoFallbackShowcase, true, 'stays in Showcase while fetching');
        assert.equal(modeChanges.includes(false), false);

        emitSection('artist', { name: 'Artist', bio: 'Bio arrived.' });
        assert.equal(ctrl.state.autoFallbackShowcase, false, 'exits Showcase as soon as first view arrives');
        assert.equal(modeChanges.includes(false), true);
        resolveAll({
          artist: { name: 'Artist', bio: 'Bio arrived.' },
          views: [makeView('artist', 'Artist')],
          shouldFallbackToShowcase: false
        });
        await new Promise((r) => setTimeout(r, 15));
      }

      // 5. Final 0-views grace: skipping cancels fallback; staying enters Showcase after grace
      {
        let callIdx = 0;
        const ctrl = makeCtrl(() => {
          callIdx += 1;
          if (callIdx === 2) {
            return Promise.resolve({ views: [], shouldFallbackToShowcase: true });
          }
          return Promise.resolve({ views: [makeView('artist', 'Artist')], shouldFallbackToShowcase: false });
        });
        ctrl._onTrackChanged('track 1::a::a', { title: 'Track 1', artist: 'A', album: 'A' });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(ctrl.state.autoFallbackShowcase, false);
        modeChanges.length = 0;

        ctrl._onTrackChanged('track 2::b::b', { title: 'Track 2', artist: 'B', album: 'B' });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(ctrl.state.autoFallbackShowcase, false, 'defers Showcase when track resolves with 0 views');
        assert.equal(modeChanges.includes(true), false);

        // Skip within grace window
        ctrl._onTrackChanged('track 3::c::c', { title: 'Track 3', artist: 'C', album: 'C' });
        await new Promise((r) => setTimeout(r, 55));
        assert.equal(ctrl.state.autoFallbackShowcase, false);
        assert.equal(modeChanges.includes(true), false, 'skipping within noViews grace avoids Showcase flash');

        // Wait past grace window on a 0-views track
        ctrl.metadataEngine.fetchAll = () => Promise.resolve({ views: [], shouldFallbackToShowcase: true });
        ctrl._onTrackChanged('track 4::d::d', { title: 'Track 4', artist: 'D', album: 'D' });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(ctrl.state.autoFallbackShowcase, false);
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(ctrl.state.autoFallbackShowcase, true, 'enters Showcase after noViews grace expires');
      }

      // 6. _recomputeTracklistView(true) mid-fetch does NOT prematurely set autoFallbackShowcase
      {
        const ctrl = makeCtrl(() => new Promise(() => {}));
        ctrl.state.autoFallbackShowcase = false;
        ctrl.state.currentMetadata = {
          track: { title: 'Mid Fetch', artist: 'Artist', album: 'Album' },
          coverArt: { url: '', source: 'none', sourceLabel: '' },
          lyrics: null,
          artist: null,
          album: null,
          anecdotes: null,
          credits: null,
          gallery: null,
          mbTracklist: null,
          tracklist: null,
          whispers: null,
          related: null
        };
        ctrl._recomputeTracklistView(true);
        assert.equal(ctrl.state.autoFallbackShowcase, false, '_recomputeTracklistView(true) must not flip autoFallbackShowcase mid-fetch');
      }
    } finally {
      globalThis.BluOSTV.UI = prevUI;
      globalThis.BluOSTV.Metadata = prevMetadata;
    }
  });
});
