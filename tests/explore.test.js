'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const Config = require('../js/config.js');
const { TTLIndexedDBCache } = require('../js/cache.js');
const MockBluOS = require('../js/mock-bluos.js');
const { MetadataEngine } = require('../js/metadata.js');
const UI = require('../js/ui.js');
const UIManager = UI.constructor;
const { AppController } = require('../js/app.js');

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); }
  };
}

function createMockElement(tagName, id) {
  const attrs = Object.create(null);
  const classes = new Set();
  const listeners = Object.create(null);
  const node = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: id || '',
    type: '',
    hidden: false,
    textContent: '',
    scrollTop: 0,
    children: [],
    parentNode: null,
    style: { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } },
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
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    removeAttribute(k) { delete attrs[k]; },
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
    get firstChild() { return node.children[0] || null; },
    set className(val) {
      classes.clear();
      String(val || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    get className() { return Array.from(classes).join(' '); },
    addEventListener(type, fn) {
      listeners[type] = listeners[type] || [];
      listeners[type].push(fn);
      node._listeners = listeners;
    },
    dispatchEvent(evt) {
      let cur = node;
      while (cur) {
        const list = (cur._listeners && cur._listeners[evt.type]) || [];
        for (const fn of list) fn(evt);
        cur = cur.parentNode;
      }
    },
    closest(sel) {
      let cur = node;
      while (cur) {
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const parts = String(sel || '').trim().split(/\s+/);
      const last = parts[parts.length - 1];
      const visit = (cur) => {
        for (const ch of cur.children) {
          if (matchesSimpleSelector(ch, last)) out.push(ch);
          visit(ch);
        }
      };
      visit(node);
      return out;
    },
    scrollBy(opts) {
      if (opts && typeof opts.top === 'number') node.scrollTop += opts.top;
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

function findAll(rootNode, pred) {
  const out = [];
  const visit = (n) => {
    if (!n) return;
    if (pred(n)) out.push(n);
    for (const ch of (n.children || [])) visit(ch);
  };
  visit(rootNode);
  return out;
}

async function withMockDocument(elementsById, fn) {
  const prevDoc = global.document;
  const body = createMockElement('body');
  const docEl = createMockElement('html');
  const byIdMap = new Map(Object.entries(elementsById || {}));
  global.document = {
    body,
    documentElement: docEl,
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    createElement(tag) { return createMockElement(tag); },
    getElementById(id) { return byIdMap.get(id) || null; },
    querySelector(sel) { return global.document.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const parts = String(sel || '').trim().split(/\s+/);
      if (parts[0] && parts[0].startsWith('#')) {
        const rootNode = byIdMap.get(parts[0].slice(1));
        if (!rootNode) return [];
        if (parts.length === 1) return [rootNode];
        return rootNode.querySelectorAll(parts.slice(1).join(' '));
      }
      return [];
    }
  };
  try {
    return await fn({ body, docEl });
  } finally {
    global.document = prevDoc;
  }
}

function makeJsonRes(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => data
  };
}

test('MetadataEngine.fetchExplorePerson: progressive Wikipedia + MusicBrainz graph, 30d cache, and AbortSignal', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { theAudioDbApiKey: '', geminiApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const calls = [];
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    musicBrainzMinIntervalMs: 0,
    fetchFn: async (url) => {
      calls.push(url);
      if (url.includes('en.wikipedia.org/api/rest_v1/page/summary/Jeff_Beck')) {
        return makeJsonRes({
          title: 'Jeff Beck',
          description: 'English rock guitarist',
          extract: 'Jeff Beck was an English guitarist who played with the Yardbirds and led solo fusion albums.',
          thumbnail: { source: 'https://upload.wikimedia.org/jeff-beck.jpg' }
        });
      }
      if (url.includes('musicbrainz.org/ws/2/artist/?query=')) {
        return makeJsonRes({
          artists: [
            { id: 'mb-jb-1', name: 'Jeff Beck', type: 'Person', score: 100, country: 'GB' }
          ]
        });
      }
      if (url.includes('musicbrainz.org/ws/2/release-group?artist=mb-jb-1')) {
        return makeJsonRes({
          'release-groups': [
            { id: 'rg-live', title: 'Live at the Hollywood Bowl', 'first-release-date': '2017', 'secondary-types': ['Live'] },
            { id: 'rg-blow', title: 'Blow by Blow', 'first-release-date': '1975-03-29', 'secondary-types': [] },
            { id: 'rg-wired', title: 'Wired', 'first-release-date': '1976-05-01', 'secondary-types': [] },
            { id: 'rg-ozzy', title: 'Patient Number 9', 'first-release-date': '2022-09-09', 'secondary-types': [] }
          ]
        });
      }
      if (url.includes('musicbrainz.org/ws/2/artist/mb-jb-1?inc=artist-rels')) {
        return makeJsonRes({
          id: 'mb-jb-1',
          relations: [
            { type: 'member of band', artist: { id: 'mb-yb', name: 'The Yardbirds' } },
            { type: 'collaboration', artist: { id: 'mb-oz', name: 'Ozzy Osbourne' } },
            { type: 'collaboration', artist: { id: 'mb-jh', name: 'Jan Hammer' } }
          ]
        });
      }
      return makeJsonRes({}, 404);
    }
  });

  const partials = [];
  const res = await engine.fetchExplorePerson({
    name: 'Jeff Beck',
    role: 'Lead Guitar',
    contextTrack: { title: 'A Thousand Shades', artist: 'Ozzy Osbourne', album: 'Patient Number 9' }
  }, {
    onPartial: (p) => partials.push(p)
  });

  assert.equal(partials.length, 1);
  assert.equal(partials[0].loadingAlbums, true);
  assert.equal(partials[0].thumbUrl, 'https://upload.wikimedia.org/jeff-beck.jpg');

  assert.equal(res.kind, 'person');
  assert.equal(res.name, 'Jeff Beck');
  assert.equal(res.loadingAlbums, false);
  assert.equal(res.albums.length, 2); // Live filtered out, Patient Number 9 (current album) excluded
  assert.deepEqual(res.albums.map((a) => a.title).sort(), ['Blow by Blow', 'Wired']);
  assert.equal(calls.some((u) => u.includes('limit=100') && !u.includes('inc=ratings')), true);
  assert.equal(calls.some((u) => u.includes('action=query') && u.includes('rvprop=content')), false); // Non-production role skips Track B
  assert.equal(res.connections.length, 2); // Ozzy Osbourne excluded as context artist
  assert.deepEqual(res.connections.map((c) => c.name), ['The Yardbirds', 'Jan Hammer']);

  const callCountAfterCold = calls.length;
  const cachedRes = await engine.fetchExplorePerson({
    name: 'Jeff Beck',
    role: 'Guest Guitar',
    contextTrack: { title: 'A Thousand Shades', artist: 'Ozzy Osbourne', album: 'Patient Number 9' }
  });
  assert.equal(calls.length, callCountAfterCold);
  assert.equal(cachedRes.albums.length, 2);

  // AbortSignal cancellation check
  const ac = new AbortController();
  ac.abort();
  const abortedRes = await engine.fetchExplorePerson({ name: 'Tony Iommi' }, { signal: ac.signal });
  assert.equal(abortedRes, null);
});

test('MetadataEngine.fetchExploreAlbum: resolves Recommended Track parent release and falls back to Artist when unmapped', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: false }, apis: { theAudioDbApiKey: '', geminiApiKey: '' } }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    musicBrainzMinIntervalMs: 0,
    fetchFn: async (url) => {
      if (url.includes('/ws/2/recording/?query=')) {
        if (url.includes('Orphan')) {
          return makeJsonRes({ recordings: [] });
        }
        return makeJsonRes({
          recordings: [{
            id: 'rec-1',
            releases: [{
              id: 'rel-1',
              title: 'Blow by Blow',
              'release-group': { id: 'rg-blow', 'primary-type': 'Album', 'secondary-types': [] }
            }]
          }]
        });
      }
      if (url.includes('Blow_by_Blow')) {
        return makeJsonRes({
          title: 'Blow by Blow',
          extract: 'Blow by Blow is the debut solo studio album by guitarist Jeff Beck, released in 1975.'
        });
      }
      if (url.includes('/ws/2/release?release-group=rg-blow')) {
        return makeJsonRes({
          releases: [{
            id: 'rel-1',
            status: 'Official',
            media: [{
              position: 1,
              format: 'CD',
              tracks: [
                { position: 1, title: 'You Know What I Mean', length: 245000 },
                { position: 6, title: "Cause We've Ended as Lovers", length: 352000 }
              ]
            }]
          }]
        });
      }
      if (url.includes('en.wikipedia.org/w/api.php') && url.includes('action=query')) {
        return makeJsonRes({ query: { pages: {} } });
      }
      if (url.includes('en.wikipedia.org/api/rest_v1/page/summary/Obscure_Artist')) {
        return makeJsonRes({
          title: 'Obscure Artist',
          description: 'Indie musician',
          extract: 'Obscure Artist is an independent rock musician.'
        });
      }
      return makeJsonRes({}, 404);
    }
  });

  const partials = [];
  const albumRes = await engine.fetchExploreAlbum({
    artist: 'Jeff Beck',
    trackTitle: "Cause We've Ended as Lovers"
  }, {
    onPartial: (p) => partials.push(p)
  });

  assert.equal(partials.length, 1);
  assert.equal(albumRes.kind, 'album');
  assert.equal(albumRes.title, 'Blow by Blow');
  assert.equal(albumRes.highlightTrack, "Cause We've Ended as Lovers");
  assert.equal(albumRes.tracks.length, 2);
  assert.match(albumRes.coverUrl, /coverartarchive\.org\/release-group\/rg-blow\/front-500/);

  // Track with no resolvable parent release falls back seamlessly to artist person card
  const fallbackRes = await engine.fetchExploreAlbum({
    artist: 'Obscure Artist',
    trackTitle: 'Orphan Single'
  });
  assert.equal(fallbackRes.kind, 'person');
  assert.equal(fallbackRes.name, 'Obscure Artist');
});

test('MockBluOS.getMockExploreNode returns offline person & album graphs in Demo Mode', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: true } }, storage);
  const engine = new MetadataEngine({
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async () => {
      throw new Error('Network should not be called in Demo Mode');
    }
  });

  const person = await engine.fetchExplorePerson({ name: 'Maren Lind', role: 'Producer' });
  assert.equal(person.kind, 'person');
  assert.equal(person.name, 'Maren Lind');
  assert.ok(person.albums.length >= 2);

  const album = await engine.fetchExploreAlbum({ artist: 'Kestrel & Loom', album: 'Signal Drift' });
  assert.equal(album.kind, 'album');
  assert.equal(album.title, 'Signal Drift');
  assert.ok(album.personnel.some((p) => p.name === 'Maren Lind'));
});

test('UI & AppController: clickable Credits/Related cards, max depth 3, BACK key pop, track change preservation, and idle auto-return', async () => {
  const stageTabs = createMockElement('div', 'stage-tabs');
  const exploreBar = createMockElement('div', 'explore-header-bar');
  exploreBar.hidden = true;
  const exitBtn = createMockElement('button', 'btn-explore-exit-live');
  const crumbsEl = createMockElement('nav', 'explore-breadcrumbs');
  const livePill = createMockElement('span', 'explore-live-track-pill');
  livePill.hidden = true;
  const cycleDots = createMockElement('div', 'cycle-dots');
  const footerSource = createMockElement('div', 'stage-footer-source');
  const stageViews = createMockElement('div', 'stage-views');
  const viewCredits = createMockElement('article', 'view-credits');
  viewCredits.setAttribute('data-view', 'credits');
  const viewRelated = createMockElement('article', 'view-related');
  viewRelated.setAttribute('data-view', 'related');
  viewRelated.className = 'stage-view inactive';
  const viewExplore = createMockElement('article', 'view-explore');
  viewExplore.setAttribute('data-view', 'explore');
  viewExplore.className = 'stage-view inactive';
  stageViews.appendChild(viewCredits);
  stageViews.appendChild(viewRelated);
  stageViews.appendChild(viewExplore);

  const nowPlayingPanel = createMockElement('section', 'now-playing-panel');
  const artworkFrame = createMockElement('div', 'artwork-frame');
  const transportControls = createMockElement('div', 'transport-controls');
  const btnNext = createMockElement('button', 'btn-next');
  transportControls.appendChild(btnNext);
  nowPlayingPanel.appendChild(artworkFrame);
  nowPlayingPanel.appendChild(transportControls);

  const elements = {
    'stage-tabs': stageTabs,
    'explore-header-bar': exploreBar,
    'btn-explore-exit-live': exitBtn,
    'explore-breadcrumbs': crumbsEl,
    'explore-live-track-pill': livePill,
    'cycle-dots': cycleDots,
    'stage-footer-source': footerSource,
    'stage-views': stageViews,
    'view-credits': viewCredits,
    'view-related': viewRelated,
    'view-explore': viewExplore,
    'now-playing-panel': nowPlayingPanel,
    'transport-controls': transportControls,
    'btn-next': btnNext,
    'btn-cycle-toggle': createMockElement('button', 'btn-cycle-toggle'),
    'btn-showcase-toggle': createMockElement('button', 'btn-showcase-toggle')
  };

  await withMockDocument(elements, async ({ body }) => {
    const ui = new UIManager();
    const exploredPayloads = [];
    let exitedCount = 0;

    ui.init({
      getSettings: () => Config.loadSettings(createMemoryStorage()),
      onExploreNode: (node) => exploredPayloads.push(node),
      onExitExploreToLive: () => { exitedCount += 1; }
    });

    ui.renderViewContent({
      id: 'credits',
      data: {
        delta: {
          active: true,
          writtenBy: [{ name: 'Thom Yorke', roles: ['Writer'] }],
          thisTrack: [{ name: 'Nigel Godrich', roles: ['Producer'], isNewForAlbum: true }],
          coreLineup: [{ name: 'Jonny Greenwood', roles: ['Guitar'] }]
        }
      }
    });

    const creditBtns = findAll(viewCredits, (n) => n.tagName === 'BUTTON' && n.classList.contains('credit-card'));
    assert.equal(creditBtns.length, 3);
    creditBtns[1].dispatchEvent({ type: 'click' });
    assert.equal(exploredPayloads[0].type, 'person');
    assert.equal(exploredPayloads[0].name, 'Nigel Godrich');

    ui.renderViewContent({
      id: 'related',
      data: {
        crossovers: [{ name: 'Jeff Beck', role: 'Lead Guitar', summary: 'Played with The Yardbirds.' }],
        artists: [{ name: 'Portishead', reason: 'Bristol trip-hop' }],
        tracks: [{ title: 'Roads', artist: 'Portishead', reason: 'Warm Rhodes' }]
      }
    });

    const relBtns = findAll(viewRelated, (n) => n.tagName === 'BUTTON' && n.classList.contains('related-card'));
    assert.equal(relBtns.length, 3);
    relBtns[2].dispatchEvent({ type: 'click' });
    assert.equal(exploredPayloads[1].type, 'track');
    assert.equal(exploredPayloads[1].trackTitle, 'Roads');
    assert.equal(exploredPayloads[1].knownSummary, 'Warm Rhodes');

    // AppController integration with MockBluOS explore nodes
    const app = new AppController();
    app.state.settings = Config.loadSettings(createMemoryStorage());
    app.state.settings.demo.enabled = true;
    app.state.lastStatus = { title: 'Glass Harbor', artist: 'Kestrel & Loom', album: 'Northern Telemetry', state: 'play' };
    app.metadataEngine = {
      fetchAll: async () => ({ views: [], shouldFallbackToShowcase: false }),
      fetchExplorePerson: async (p) => MockBluOS.getMockExploreNode('person', p),
      fetchExploreTrack: async (p) => MockBluOS.getMockExploreNode('track', p),
      fetchExploreAlbum: async (p) => MockBluOS.getMockExploreNode('album', p)
    };

    const prevUI = global.window && global.window.BluOSTV ? global.window.BluOSTV.UI : null;
    global.BluOSTV = global.BluOSTV || {};
    const sharedUI = require('../js/ui.js');
    const origRenderExplore = sharedUI.renderExploreState;
    sharedUI.renderExploreState = ui.renderExploreState.bind(ui);

    try {
      await app.openExploreNode({ type: 'person', name: 'Nadia Solberg', label: 'Nadia Solberg' });
      assert.equal(app.state.exploreTrail.length, 1);
      assert.equal(body.classList.contains('is-exploring'), true);
      assert.equal(exploreBar.hidden, false);
      assert.equal(stageTabs.hidden, true);

      // Clicking transport button does NOT exit explore; clicking artwork DOES exit
      btnNext.dispatchEvent({ type: 'click', target: btnNext });
      assert.equal(exitedCount, 0);
      artworkFrame.dispatchEvent({ type: 'click', target: artworkFrame });
      assert.equal(exitedCount, 1);

      // Depth cap at 3 + BACK key pops 1 level at a time
      await app.openExploreNode({ type: 'album', artist: 'Kestrel & Loom', album: 'Signal Drift', label: 'Signal Drift' });
      await app.openExploreNode({ type: 'person', name: 'Maren Lind', label: 'Maren Lind' });
      await app.openExploreNode({ type: 'album', artist: 'Kestrel & Loom', album: 'Afterglow Transit', label: 'Afterglow Transit' });
      assert.equal(app.state.exploreTrail.length, 3);
      assert.equal(app.state.exploreTrail[2].label, 'Afterglow Transit');

      // Track change while exploring preserves trail and populates live pill
      app.state.currentTrackKey = 'old';
      app._onTrackChanged('new::track::key', { title: 'Sodium Rain', artist: 'Kestrel & Loom', album: 'Northern Telemetry', state: 'play' });
      assert.equal(app.state.exploreTrail.length, 3);
      assert.equal(livePill.hidden, false);
      assert.equal(livePill.textContent, 'Now: Sodium Rain');

      // Left/Right arrow keys do not step underlying root views while exploring
      let stepped = false;
      app.stepView = () => { stepped = true; };
      app._handleGlobalKeyDown({ key: 'ArrowRight', keyCode: 39, preventDefault() {} }, () => {});
      assert.equal(stepped, false);

      // LG Back key (461) pops one level
      app._handleGlobalKeyDown({ key: 'BrowserBack', keyCode: 461, preventDefault() {} }, () => {});
      assert.equal(app.state.exploreTrail.length, 2);

      // Idle timeout (>3 min) auto-exits to live
      app.state.exploreLastActivityAt = Date.now() - (3 * 60 * 1000 + 5000);
      app._runHousekeepingTick(Date.now());
      assert.equal(app.state.exploreTrail.length, 0);
      assert.equal(body.classList.contains('is-exploring'), false);
    } finally {
      sharedUI.renderExploreState = origRenderExplore;
      if (prevUI && global.window && global.window.BluOSTV) {
        global.window.BluOSTV.UI = prevUI;
      }
    }
  });
});

test('index.html loads metadata-explore.js and ui-explore.js in strict dependency order', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const metaExploreIdx = html.indexOf('./js/metadata-explore.js');
  const metaIdx = html.indexOf('./js/metadata.js');
  const uiExploreIdx = html.indexOf('./js/ui-explore.js');
  const uiIdx = html.indexOf('./js/ui.js');
  assert.ok(metaExploreIdx !== -1 && metaIdx !== -1 && metaExploreIdx < metaIdx);
  assert.ok(uiExploreIdx !== -1 && uiIdx !== -1 && uiExploreIdx < uiIdx);
  assert.ok(html.includes('id="explore-header-bar"'));
  assert.ok(html.includes('id="view-explore"'));
});

test('Track A: ListenBrainz Popularity + iTunes Search rank studio albums by fame (filtering compilations/live) and fall back to random 4', async () => {
  const ExploreUtils = require('../js/metadata-explore.js');

  const rawRgs = [
    { id: 'rg-1', title: 'Pablo Honey', 'first-release-date': '1993', 'secondary-types': [] },
    { id: 'rg-2', title: 'The Bends', 'first-release-date': '1995', 'secondary-types': [] },
    { id: 'rg-3', title: 'OK Computer', 'first-release-date': '1997', 'secondary-types': [] },
    { id: 'rg-4', title: 'Kid A', 'first-release-date': '2000', 'secondary-types': [] },
    { id: 'rg-5', title: 'In Rainbows', 'first-release-date': '2007', 'secondary-types': [] },
    { id: 'rg-gh', title: 'Radiohead: The Best Of', 'first-release-date': '2008', 'secondary-types': ['Compilation'] }
  ];

  // 1. With ListenBrainz + iTunes: ignores Compilation, prefers LB MBID rank then iTunes rank, sets fallbackCoverUrl
  const ranked = ExploreUtils.selectEssentialReleaseGroups(rawRgs, 'Radiohead', '', {
    listenbrainzTopReleaseGroups: [
      { releaseGroupMbid: 'rg-gh', name: 'Radiohead: The Best Of', imageUrl: 'https://coverartarchive.org/release/gh/1-250.jpg' },
      { releaseGroupMbid: 'rg-5', name: 'In Rainbows', imageUrl: 'https://coverartarchive.org/release/ir/1-250.jpg' },
      { releaseGroupMbid: 'rg-3', name: 'OK Computer', imageUrl: '' }
    ],
    itunesTopAlbums: [
      { name: 'Kid A', imageUrl: 'https://is1.mzstatic.com/kida-300x300bb.jpg' },
      { name: 'The Bends', imageUrl: 'https://is1.mzstatic.com/bends-300x300bb.jpg' },
      { name: 'OK Computer', imageUrl: 'https://is1.mzstatic.com/okc-300x300bb.jpg' }
    ]
  });
  assert.deepEqual(ranked.map((a) => a.title), ['In Rainbows', 'OK Computer', 'Kid A', 'The Bends']);
  assert.equal(ranked[0].fallbackCoverUrl, 'https://coverartarchive.org/release/ir/1-250.jpg');
  assert.equal(ranked[1].fallbackCoverUrl, 'https://is1.mzstatic.com/okc-300x300bb.jpg');
  assert.equal(ranked[2].fallbackCoverUrl, 'https://is1.mzstatic.com/kida-300x300bb.jpg');

  // 2. Without ListenBrainz or iTunes: randomly selects 4 studio albums (never picking Compilation, and not locked to earliest 4)
  const randPicked = ExploreUtils.selectEssentialReleaseGroups(rawRgs, 'Radiohead', '', {
    listenbrainzTopReleaseGroups: [],
    itunesTopAlbums: [],
    randomFn: () => 0.99
  });
  assert.equal(randPicked.length, 4);
  assert.equal(randPicked.some((a) => a.title === 'Radiohead: The Best Of'), false);
  const randShifted = ExploreUtils.selectEssentialReleaseGroups(rawRgs, 'Radiohead', '', {
    listenbrainzTopReleaseGroups: [],
    itunesTopAlbums: [],
    randomFn: () => 0
  });
  assert.equal(randShifted.length, 4);
  assert.equal(randShifted.some((a) => a.title === 'In Rainbows'), true);

  // 3. Integration: fetchExplorePerson runs iTunes Search (no Auth) + ListenBrainz Popularity (with Token) in parallel, no inc=ratings
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { listenbrainzToken: 'lb-tok-123', theAudioDbApiKey: '', geminiApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const requests = [];
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    musicBrainzMinIntervalMs: 0,
    fetchFn: async (url, init) => {
      requests.push({ url, headers: (init && init.headers) || {} });
      if (url.includes('page/summary/Radiohead')) {
        return makeJsonRes({
          title: 'Radiohead',
          extract: 'Radiohead are an English rock band formed in 1985.'
        });
      }
      if (url.includes('itunes.apple.com/search')) {
        return makeJsonRes({
          results: [
            { collectionName: 'The Bends', artworkUrl100: 'http://is1.mzstatic.com/bends/100x100bb.jpg' }
          ]
        });
      }
      if (url.includes('api.listenbrainz.org/1/popularity/top-release-groups-for-artist/mb-rh')) {
        return makeJsonRes([
          {
            release_group_mbid: 'rg-3',
            release: { name: 'OK Computer', caa_release_mbid: 'rel-okc', caa_id: 111 }
          },
          {
            release_group_mbid: 'rg-5',
            release: { name: 'In Rainbows', caa_release_mbid: 'rel-ir', caa_id: 222 }
          }
        ]);
      }
      if (url.includes('musicbrainz.org/ws/2/artist/?query=')) {
        return makeJsonRes({ artists: [{ id: 'mb-rh', name: 'Radiohead', type: 'Group', score: 100 }] });
      }
      if (url.includes('musicbrainz.org/ws/2/release-group?artist=mb-rh')) {
        return makeJsonRes({ 'release-groups': rawRgs });
      }
      if (url.includes('musicbrainz.org/ws/2/artist/mb-rh?inc=artist-rels')) {
        return makeJsonRes({ id: 'mb-rh', relations: [] });
      }
      return makeJsonRes({}, 404);
    }
  });

  const person = await engine.fetchExplorePerson({ name: 'Radiohead', role: 'Artist' });
  const itunesReq = requests.find((r) => r.url.includes('itunes.apple.com/search'));
  const lbReq = requests.find((r) => r.url.includes('api.listenbrainz.org/1/popularity/top-release-groups-for-artist/'));
  assert.ok(itunesReq);
  assert.equal(itunesReq.headers.Authorization, undefined);
  assert.ok(lbReq);
  assert.equal(lbReq.headers.Authorization, 'Token lb-tok-123');
  assert.equal(requests.some((r) => r.url.includes('inc=ratings')), false);
  assert.equal(person.albums[0].title, 'OK Computer');
  assert.equal(person.albums[1].title, 'In Rainbows');
  assert.equal(person.albums[2].title, 'The Bends');
  assert.equal(person.albums[2].fallbackCoverUrl, 'https://is1.mzstatic.com/bends/300x300bb.jpg');
  assert.match(person.sourceLabel, /ListenBrainz/);
  assert.match(person.sourceLabel, /iTunes/);
});

test('Track B: Producer/Engineer/Mixer role triggers Wikipedia wikitext discography fallback (deterministic + Gemini grounded)', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { listenbrainzToken: '', theAudioDbApiKey: '', geminiApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const wikitext = [
    'Nigel Godrich is an English record producer.',
    '== Production discography ==',
    '* [[Radiohead]] – \'\'[[OK Computer]]\'\' (1997)',
    '* [[Beck]] – \'\'[[Sea Change (album)|Sea Change]]\'\' (2002)',
    '* [[Radiohead]] – \'\'[[In Rainbows]]\'\' (2007)',
    '* [[Radiohead]] – \'\'[[Kid A]]\'\' (2000)'
  ].join('\n');

  let wikitextCalls = 0;
  let geminiCalls = 0;
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    musicBrainzMinIntervalMs: 0,
    fetchFn: async (url) => {
      if (url.includes('page/summary/Nigel_Godrich')) {
        return makeJsonRes({
          title: 'Nigel Godrich',
          description: 'English record producer',
          extract: 'Nigel Godrich is an English record producer and audio engineer.'
        });
      }
      if (url.includes('action=query') && url.includes('rvprop=content')) {
        wikitextCalls += 1;
        return makeJsonRes({
          query: {
            pages: {
              '123': {
                title: 'Nigel Godrich',
                revisions: [{ slots: { main: { '*': wikitext } } }]
              }
            }
          }
        });
      }
      if (url.includes('musicbrainz.org/ws/2/artist/?query=')) {
        return makeJsonRes({ artists: [{ id: 'mb-ng', name: 'Nigel Godrich', type: 'Person', score: 100 }] });
      }
      if (url.includes('musicbrainz.org/ws/2/release-group?artist=mb-ng')) {
        return makeJsonRes({ 'release-groups': [] }); // Pure producer has 0 solo albums
      }
      if (url.includes('musicbrainz.org/ws/2/artist/mb-ng?inc=artist-rels')) {
        return makeJsonRes({ id: 'mb-ng', relations: [] });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        geminiCalls += 1;
        return makeJsonRes({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify([
                  { title: 'Sea Change', artist: 'Beck', year: '2002' },
                  { title: 'Hallucinated Fake Album', artist: 'Fake', year: '2099' },
                  { title: 'OK Computer', artist: 'Radiohead', year: '1997' }
                ])
              }]
            }
          }]
        });
      }
      return makeJsonRes({}, 404);
    }
  });

  // 1. Guitarist role with 0 solo albums must NOT invoke Track B
  const nonProd = await engine.fetchExplorePerson({
    name: 'Nigel Godrich',
    role: 'Guitar',
    contextTrack: { title: 'Everything In Its Right Place', artist: 'Radiohead', album: 'Kid A' }
  });
  assert.equal(wikitextCalls, 0);
  assert.equal(nonProd.albums.length, 0);

  // 2. Producer role triggers deterministic wikitext fallback and excludes current album ("Kid A")
  const prodDet = await engine.fetchExplorePerson({
    name: 'Nigel Godrich',
    role: 'Producer • Mix',
    contextTrack: { title: 'Everything In Its Right Place', artist: 'Radiohead', album: 'Kid A' }
  });
  assert.equal(wikitextCalls, 1);
  assert.equal(geminiCalls, 0);
  assert.deepEqual(prodDet.albums.map((a) => a.title), ['OK Computer', 'Sea Change', 'In Rainbows']);
  assert.equal(prodDet.albums[1].artist, 'Beck');

  // 3. Producer role with Gemini key validates albums against wikitext and drops hallucinations
  Config.saveSettings({
    demo: { enabled: false },
    apis: { listenbrainzToken: '', theAudioDbApiKey: '', geminiApiKey: 'gem-key-123' }
  }, storage);
  const prodGem = await engine.fetchExplorePerson({
    name: 'Nigel Godrich',
    role: 'Mixing Engineer',
    contextTrack: { title: 'Everything In Its Right Place', artist: 'Radiohead', album: 'Kid A' }
  });
  assert.equal(geminiCalls, 1);
  assert.equal(prodGem.albums.some((a) => a.title === 'Hallucinated Fake Album'), false);
  assert.equal(prodGem.albums[0].title, 'Sea Change');
  assert.equal(prodGem.albums[1].title, 'OK Computer');
  assert.equal(prodGem.albums[2].title, 'In Rainbows'); // Filled from deterministic wikitext parser
});

test('Track B regression: bold lead bio (birth year) is never parsed as an album and Career section feeds Gemini', async () => {
  const ExploreUtils = require('../js/metadata-explore.js');

  const peterAsherWikitext = [
    '{{Infobox musical artist',
    '| name = \'\'Peter Asher\'\'',
    '| birth_date = {{Birth date and age|df=yes|1944|06|22}}',
    '}}',
    '\'\'\'Peter Asher\'\'\' (born 22 June 1944) is an English guitarist, singer, manager and record producer in [[Peter and Gordon]].',
    'In 2019, Asher published a book \'\'The Beatles from A to Zed\'\' about [[The Beatles]].',
    'The 2025 documentary film \'\'[[Peter Asher: Everywhere Man]]\'\' covers his career.',
    '==Early life==',
    'He acted in 1953.',
    '==Career==',
    'He produced \'\'[[Sweet Baby James]]\'\' and \'\'[[Mud Slide Slim and the Blue Horizon]]\'\' for [[James Taylor]].',
    '===1970s–1980s===',
    'He produced \'\'[[Simple Dreams]]\'\' and \'\'[[Heart Like a Wheel]]\'\' for [[Linda Ronstadt]].'
  ].join('\n');

  // 1. Deterministic parser ignores bold '''Peter Asher''' + birth year 1944 and infobox fields, while keeping valid bold-year discography lines
  const parsedFromLead = ExploreUtils.parseProductionAlbumsFromWikitext(
    '\'\'\'Peter Asher\'\'\' (born 22 June 1944) in [[Peter and Gordon]].\n| name = \'\'Peter Asher\'\'',
    'Peter Asher',
    ''
  );
  assert.deepEqual(parsedFromLead, []);

  const parsedFromDiscog = ExploreUtils.parseProductionAlbumsFromWikitext(
    '* \'\'\'1975\'\'\' – [[Linda Ronstadt]] – \'\'[[Heart Like a Wheel]]\'\'',
    'Peter Asher',
    ''
  );
  assert.equal(parsedFromDiscog.length, 1);
  assert.equal(parsedFromDiscog[0].title, 'Heart Like a Wheel');
  assert.equal(parsedFromDiscog[0].year, '1975');
  assert.equal(parsedFromDiscog[0].artist, 'Linda Ronstadt');

  // 2. Section extractor picks Career (with subsections) when no Discography heading exists, and includes subsections of Production discography
  const careerSec = ExploreUtils.extractProductionDiscographySection(peterAsherWikitext);
  assert.equal(careerSec.isDiscographySection, false);
  assert.match(careerSec.text, /Sweet Baby James/);
  assert.match(careerSec.text, /Simple Dreams/);

  const nestedDiscog = ExploreUtils.extractProductionDiscographySection([
    'Intro.',
    '== Production discography ==',
    '=== 1970s ===',
    '* [[James Taylor]] – \'\'[[Sweet Baby James]]\'\' (1970)'
  ].join('\n'));
  assert.equal(nestedDiscog.isDiscographySection, true);
  assert.match(nestedDiscog.text, /Sweet Baby James/);

  // 3. End-to-end: MusicBrainz release-group timeout on producer without a Discography section
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { listenbrainzToken: '', theAudioDbApiKey: '', geminiApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  let geminiPromptText = '';
  let geminiResponseJson = '[]';
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    musicBrainzMinIntervalMs: 0,
    fetchFn: async (url, init) => {
      if (url.includes('page/summary/Peter_Asher')) {
        return makeJsonRes({
          title: 'Peter Asher',
          description: 'English musician and producer (born 1944)',
          extract: 'Peter Asher is an English guitarist, singer, manager and record producer.'
        });
      }
      if (url.includes('action=query') && url.includes('rvprop=content')) {
        return makeJsonRes({
          query: {
            pages: {
              '1928519': {
                title: 'Peter Asher',
                revisions: [{ slots: { main: { '*': peterAsherWikitext } } }]
              }
            }
          }
        });
      }
      if (url.includes('musicbrainz.org/ws/2/artist/?query=')) {
        return makeJsonRes({ artists: [{ id: 'mb-pa', name: 'Peter Asher', type: 'Person', score: 100 }] });
      }
      if (url.includes('musicbrainz.org/ws/2/release-group?artist=mb-pa')) {
        return makeJsonRes({}, 503); // Simulate MusicBrainz failure/timeout
      }
      if (url.includes('musicbrainz.org/ws/2/artist/mb-pa?inc=artist-rels')) {
        return makeJsonRes({ id: 'mb-pa', relations: [] });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        geminiPromptText = String(init && init.body || '');
        return makeJsonRes({
          candidates: [{ content: { parts: [{ text: geminiResponseJson }] } }]
        });
      }
      return makeJsonRes({}, 404);
    }
  });

  // Without Gemini key and without a Discography section: must return [] instead of lead-prose/birthday garbage
  const noGem = await engine.fetchExplorePerson({
    name: 'Peter Asher',
    role: 'Producer',
    contextTrack: { title: "You've Got a Friend", artist: 'James Taylor', album: 'Mud Slide Slim and the Blue Horizon' }
  });
  assert.deepEqual(noGem.albums, []);

  // With Gemini returning []: must NOT backfill "Peter Asher" (1944)
  Config.saveSettings({
    demo: { enabled: false },
    apis: { listenbrainzToken: '', theAudioDbApiKey: '', geminiApiKey: 'gem-key-123' }
  }, storage);
  geminiResponseJson = '[]';
  const emptyGem = await engine.fetchExplorePerson({
    name: 'Peter Asher',
    role: 'Producer',
    contextTrack: { title: "You've Got a Friend", artist: 'James Taylor', album: 'Mud Slide Slim and the Blue Horizon' }
  });
  assert.deepEqual(emptyGem.albums, []);
  assert.match(geminiPromptText, /Sweet Baby James/);
  assert.match(geminiPromptText, /Simple Dreams/);

  // With Gemini extracting real albums from Career section (after clearing cache): excludes current album
  await cache.clearAll();
  geminiResponseJson = JSON.stringify([
    { title: 'Mud Slide Slim and the Blue Horizon', artist: 'James Taylor', year: '1971' },
    { title: 'Sweet Baby James', artist: 'James Taylor', year: '1970' },
    { title: 'Simple Dreams', artist: 'Linda Ronstadt', year: '1977' }
  ]);
  const withGem = await engine.fetchExplorePerson({
    name: 'Peter Asher',
    role: 'Producer',
    contextTrack: { title: "You've Got a Friend", artist: 'James Taylor', album: 'Mud Slide Slim and the Blue Horizon' }
  });
  assert.deepEqual(withGem.albums.map((a) => a.title), ['Sweet Baby James', 'Simple Dreams']);
});

test('MetadataEngine.fetchExploreTrack: classic track with Wikipedia summary, parent album, credits, duration, 30d cache, AbortSignal, and zero Gemini calls', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { theAudioDbApiKey: '', geminiApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const calls = [];
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    musicBrainzMinIntervalMs: 0,
    fetchFn: async (url) => {
      calls.push(url);
      if (url.includes('page/summary/Letting_Go_(Wings_song)') || url.includes('page/summary/Letting_Go')) {
        return makeJsonRes({
          title: 'Letting Go (Wings song)',
          description: '1975 single by Wings',
          extract: '"Letting Go" is a song written by Paul and Linda McCartney and released as the second single from Venus and Mars in 1975.',
          thumbnail: { source: 'https://upload.wikimedia.org/letting-go.jpg' }
        });
      }
      if (url.includes('page/summary/Venus_and_Mars')) {
        return makeJsonRes({
          title: 'Venus and Mars (Wings album)',
          description: '1975 studio album by Wings',
          extract: 'Venus and Mars is the fourth studio album by the British-American rock band Wings, released in May 1975.'
        });
      }
      if (url.includes('/ws/2/recording/?query=')) {
        return makeJsonRes({
          recordings: [{
            id: 'rec-lg',
            releases: [{
              id: 'rel-vm',
              title: 'Venus and Mars',
              'release-group': { id: 'rg-vm', 'primary-type': 'Album', 'secondary-types': [] }
            }]
          }]
        });
      }
      if (url.includes('/ws/2/release?release-group=rg-vm')) {
        return makeJsonRes({
          releases: [{
            id: 'rel-vm',
            status: 'Official',
            date: '1975-05-27',
            media: [{
              position: 1,
              format: 'CD',
              tracks: [
                { position: 1, title: 'Venus and Mars', length: 80000 },
                { position: 6, title: 'Letting Go', length: 273000 }
              ]
            }]
          }]
        });
      }
      if (url.includes('/ws/2/recording/')) {
        return makeJsonRes({
          id: 'rec-lg',
          title: 'Letting Go',
          relations: [
            { type: 'instrument', attributes: ['bass guitar'], artist: { id: 'a-pm', name: 'Paul McCartney' } },
            { type: 'vocal', attributes: ['lead vocals'], artist: { id: 'a-pm', name: 'Paul McCartney' } }
          ]
        });
      }
      return makeJsonRes({}, 404);
    }
  });

  const partials = [];
  const res = await engine.fetchExploreTrack({
    trackTitle: 'Letting Go',
    artist: 'Paul McCartney & Wings',
    knownSummary: 'Shares the punchy 1970s horn-driven groove.',
    knownImageUrl: 'https://coverartarchive.org/release/vm/front-250.jpg',
    contextTrack: { title: 'What You Got', artist: 'John Lennon', album: 'Walls And Bridges' }
  }, {
    onPartial: (p) => partials.push(p)
  });

  assert.equal(partials.length, 1);
  assert.equal(partials[0].kind, 'track');
  assert.equal(partials[0].loadingDetails, true);
  assert.equal(partials[0].parentAlbum.title, 'Venus and Mars');

  assert.equal(res.kind, 'track');
  assert.equal(res.title, 'Letting Go');
  assert.equal(res.durationSecs, 273);
  assert.equal(res.year, '1975');
  assert.equal(res.connectionSummary, 'Shares the punchy 1970s horn-driven groove.');
  assert.match(res.trackAbout, /Letting Go/);
  assert.equal(res.parentAlbum.title, 'Venus and Mars');
  assert.equal(res.parentAlbum.tracks.length, 2);
  assert.equal(calls.some((u) => u.includes('generativelanguage.googleapis.com')), false);

  // Cache hit avoids additional network calls
  const countAfterCold = calls.length;
  const cachedRes = await engine.fetchExploreTrack({
    trackTitle: 'Letting Go',
    artist: 'Paul McCartney & Wings',
    knownSummary: 'Updated blurb override'
  });
  assert.equal(calls.length, countAfterCold);
  assert.equal(cachedRes.title, 'Letting Go');
  assert.equal(cachedRes.connectionSummary, 'Updated blurb override');

  // AbortSignal cancellation check
  const ac = new AbortController();
  ac.abort();
  const aborted = await engine.fetchExploreTrack({ trackTitle: 'Band on the Run', artist: 'Wings' }, { signal: ac.signal });
  assert.equal(aborted, null);
});

test('MetadataEngine.fetchExploreTrack: Bless You / 50 Ways edge case keeps track hero, songwriters, and isolated parent album with zero Gemini calls', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { theAudioDbApiKey: '', geminiApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const calls = [];
  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    musicBrainzMinIntervalMs: 0,
    fetchFn: async (url) => {
      calls.push(url);
      if (url.includes('page/summary/50_Ways_to_Leave_Your_Lover')) {
        return makeJsonRes({
          title: '50 Ways to Leave Your Lover',
          description: '2010 studio album by Bo Stief, Bobo Moreno & Ole Kock Hansen',
          extract: '50 Ways to Leave Your Lover is a 2010 covers album by Bo Stief, Bobo Moreno & Ole Kock Hansen.'
        });
      }
      if (url.includes('/ws/2/release-group/?query=')) {
        return makeJsonRes({
          'release-groups': [{
            id: 'rg-50w',
            title: '50 Ways to Leave Your Lover',
            'primary-type': 'Album',
            'secondary-types': [],
            score: 100
          }]
        });
      }
      if (url.includes('/ws/2/recording/?query=')) {
        return makeJsonRes({
          recordings: [{
            id: 'rec-by',
            title: 'Bless You',
            'artist-credit': [{ name: 'Bo Stief, Bobo Moreno & Ole Kock Hansen' }],
            relations: [
              {
                type: 'performance',
                work: {
                  id: 'work-by',
                  title: 'Bless You',
                  relations: [
                    { type: 'composer', artist: { id: 'a-jl', name: 'John Lennon' } }
                  ]
                }
              },
              { type: 'instrument', attributes: ['bass guitar'], artist: { id: 'a-bs', name: 'Bo Stief' } },
              { type: 'vocal', attributes: ['lead vocals'], artist: { id: 'a-bm', name: 'Bobo Moreno' } }
            ],
            releases: [{
              id: 'rel-50w',
              title: '50 Ways to Leave Your Lover',
              'release-group': { id: 'rg-50w', 'primary-type': 'Album', 'secondary-types': [] }
            }]
          }]
        });
      }
      if (url.includes('/ws/2/release?release-group=rg-50w')) {
        return makeJsonRes({
          releases: [{
            id: 'rel-50w',
            status: 'Official',
            date: '2010-03-01',
            media: [{
              position: 1,
              format: 'CD',
              tracks: [
                { position: 1, title: '50 Ways to Leave Your Lover', length: 282000 },
                { position: 4, title: 'Bless You', length: 253000 }
              ]
            }]
          }]
        });
      }
      return makeJsonRes({}, 404);
    }
  });

  // Override fetchCredits to verify deterministic songwriter extraction without relying on full MB work endpoint mocks
  engine.fetchCredits = async () => ({
    songwriting: [{ name: 'John Lennon', roles: ['Composer'] }],
    performers: [
      { name: 'Bobo Moreno', roles: ['Lead Vocals'] },
      { name: 'Bo Stief', roles: ['Bass'] }
    ],
    production: [],
    other: [],
    scope: 'track',
    source: 'musicbrainz',
    sourceLabel: 'MusicBrainz'
  });

  const res = await engine.fetchExploreTrack({
    trackTitle: 'Bless You',
    artist: 'Bo Stief, Bobo Moreno & Ole Kock Hansen',
    album: '50 Ways to Leave Your Lover',
    knownSummary: 'Danish jazz cover of John Lennon\'s 1974 ballad.',
    contextTrack: { title: 'What You Got', artist: 'John Lennon', album: 'Walls And Bridges' }
  });

  assert.equal(res.kind, 'track');
  assert.equal(res.title, 'Bless You');
  assert.equal(res.trackAbout, '');
  assert.deepEqual(res.songwriters, ['John Lennon']);
  assert.equal(res.durationSecs, 253);
  assert.equal(res.parentAlbum.title, '50 Ways to Leave Your Lover');
  assert.equal(res.creditsScope, 'track');
  assert.equal(calls.some((u) => u.includes('generativelanguage.googleapis.com')), false);
});

test('MetadataEngine.fetchExploreTrack stays kind=track with parentAlbum=null when no album resolves', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({
    demo: { enabled: false },
    apis: { theAudioDbApiKey: '', geminiApiKey: '' }
  }, storage);
  const cache = new TTLIndexedDBCache({ indexedDB: null });
  await cache.init();

  const engine = new MetadataEngine({
    cache,
    getSettings: () => Config.loadSettings(storage),
    musicBrainzMinIntervalMs: 0,
    fetchFn: async (url) => {
      if (url.includes('/ws/2/recording/?query=')) {
        return makeJsonRes({ recordings: [] });
      }
      return makeJsonRes({}, 404);
    }
  });

  const res = await engine.fetchExploreTrack({
    trackTitle: 'Unmapped Single',
    artist: 'Mystery Quartet',
    knownSummary: 'Late-night instrumental groove.',
    contextTrack: { title: 'What You Got', artist: 'John Lennon' }
  });

  assert.equal(res.kind, 'track');
  assert.equal(res.title, 'Unmapped Single');
  assert.equal(res.parentAlbum, null);
  assert.equal(res.connectionSummary, 'Late-night instrumental groove.');
});

test('UIExplore renders hybrid track hero + clearly labeled Appears On Album card with clickable hops', async () => {
  const stageTabs = createMockElement('div', 'stage-tabs');
  const exploreBar = createMockElement('div', 'explore-header-bar');
  exploreBar.hidden = true;
  const exitBtn = createMockElement('button', 'btn-explore-exit-live');
  const crumbsEl = createMockElement('nav', 'explore-breadcrumbs');
  const livePill = createMockElement('span', 'explore-live-track-pill');
  const cycleDots = createMockElement('div', 'cycle-dots');
  const footerSource = createMockElement('div', 'stage-footer-source');
  const stageViews = createMockElement('div', 'stage-views');
  const viewExplore = createMockElement('article', 'view-explore');
  viewExplore.setAttribute('data-view', 'explore');
  stageViews.appendChild(viewExplore);

  await withMockDocument({
    'stage-tabs': stageTabs,
    'explore-header-bar': exploreBar,
    'btn-explore-exit-live': exitBtn,
    'explore-breadcrumbs': crumbsEl,
    'explore-live-track-pill': livePill,
    'cycle-dots': cycleDots,
    'stage-footer-source': footerSource,
    'stage-views': stageViews,
    'view-explore': viewExplore
  }, async () => {
    const ui = new UIManager();
    const hops = [];
    ui.init({
      getSettings: () => Config.loadSettings(createMemoryStorage()),
      onExploreNode: (node) => hops.push(node),
      onExitExploreToLive: () => {}
    });

    ui.renderExploreState({
      trail: [{ type: 'track', label: 'Bless You', key: 'track::bless you' }],
      loading: false,
      nodeData: {
        kind: 'track',
        title: 'Bless You',
        artist: 'Bo Stief, Bobo Moreno & Ole Kock Hansen',
        year: '2010',
        durationSecs: 253,
        coverUrl: '',
        connectionSummary: 'Intimate Danish jazz cover of John Lennon.',
        trackAbout: '',
        songwriters: ['John Lennon'],
        credits: [
          { name: 'John Lennon', roles: ['Composer'] },
          { name: 'Bobo Moreno', roles: ['Lead Vocals'] }
        ],
        creditsScope: 'track',
        parentAlbum: {
          title: '50 Ways to Leave Your Lover',
          artist: 'Bo Stief, Bobo Moreno & Ole Kock Hansen',
          year: '2010',
          label: 'Stunt Records',
          genre: 'Jazz',
          synopsis: '2010 covers album.',
          releaseGroupId: 'rg-50w',
          tracks: [
            { number: '1', title: '50 Ways to Leave Your Lover', durationSecs: 282 },
            { number: '4', title: 'Bless You', durationSecs: 253 }
          ]
        },
        loadingDetails: false,
        sourceLabel: 'MusicBrainz'
      }
    });

    const heroTitle = findAll(viewExplore, (n) => n.tagName === 'H2' && n.classList.contains('explore-title'))[0];
    assert.equal(heroTitle.textContent, 'Bless You');

    const badges = findAll(viewExplore, (n) => n.classList.contains('explore-kind-badge'));
    assert.deepEqual(badges.map((b) => b.textContent), ['Recommended Track', 'Appears On Album']);

    const highlighted = findAll(viewExplore, (n) => n.classList.contains('explore-track-row') && n.classList.contains('is-highlighted'));
    assert.equal(highlighted.length, 1);
    assert.ok(findAll(highlighted[0], (n) => n.classList.contains('explore-track-selected-pill')).length === 1);

    // Click artist pill
    const artistBtn = findAll(viewExplore, (n) => n.tagName === 'BUTTON' && n.classList.contains('explore-artist-link'))[0];
    artistBtn.dispatchEvent({ type: 'click' });
    assert.equal(hops[0].type, 'person');
    assert.equal(hops[0].name, 'Bo Stief, Bobo Moreno & Ole Kock Hansen');

    // Click credit chip
    const creditChip = findAll(viewExplore, (n) => n.tagName === 'BUTTON' && n.classList.contains('explore-link-chip'))[0];
    creditChip.dispatchEvent({ type: 'click' });
    assert.equal(hops[1].type, 'person');
    assert.equal(hops[1].name, 'John Lennon');

    // Click Full Album hop
    const fullAlbumBtn = findAll(viewExplore, (n) => n.tagName === 'BUTTON' && n.classList.contains('explore-parent-album-hop'))[0];
    fullAlbumBtn.dispatchEvent({ type: 'click' });
    assert.equal(hops[2].type, 'album');
    assert.equal(hops[2].album, '50 Ways to Leave Your Lover');
    assert.equal(hops[2].releaseGroupId, 'rg-50w');
  });
});

test('MockBluOS.getMockExploreNode supports offline hybrid track nodes in Demo Mode', async () => {
  const storage = createMemoryStorage();
  Config.saveSettings({ demo: { enabled: true } }, storage);
  const engine = new MetadataEngine({
    getSettings: () => Config.loadSettings(storage),
    fetchFn: async () => {
      throw new Error('Network should not be called in Demo Mode');
    }
  });

  const trackNode = await engine.fetchExploreTrack({
    trackTitle: 'Sodium Rain',
    artist: 'Kestrel & Loom',
    knownSummary: 'Atmospheric synth pulse'
  });
  assert.equal(trackNode.kind, 'track');
  assert.equal(trackNode.title, 'Sodium Rain');
  assert.equal(trackNode.connectionSummary, 'Atmospheric synth pulse');
  assert.equal(trackNode.parentAlbum.title, 'Northern Telemetry');
  assert.ok(trackNode.parentAlbum.tracks.some((t) => t.title === 'Sodium Rain'));
});
