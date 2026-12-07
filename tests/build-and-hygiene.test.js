'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { gatherAppEntries } = require('../scripts/build-ipk.js');
const { buildDemoHtml, buildDemoSite } = require('../scripts/build-demo.js');
const { createServer, isDebugLogFlagEnabled } = require('../scripts/serve.js');
const { initWebDemo } = require('../js/demo-bootstrap.js');
const Config = require('../js/config.js');

const ROOT_DIR = path.resolve(__dirname, '..');

function stripCommentsStringsAndRegex(source) {
  let out = '';
  let i = 0;
  let lastSignificant = '';
  let lastWord = '';
  let hasTemplateLiteral = false;

  const regexPrecedingWords = new Set([
    'return', 'typeof', 'void', 'delete', 'throw', 'case', 'in', 'instanceof', 'new', 'else', 'do'
  ]);
  const regexPrecedingChars = new Set([
    '', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '^', '~'
  ]);

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    // Block comment
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) break;
      out += ' ';
      i = end + 2;
      continue;
    }

    // Line comment
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i + 2);
      if (end === -1) break;
      out += '\n';
      i = end + 1;
      continue;
    }

    // Single or double quoted string
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += '""';
      lastSignificant = quote;
      lastWord = '';
      continue;
    }

    // Backtick template literal (disallowed in ES5 webOS js/)
    if (ch === '`') {
      hasTemplateLiteral = true;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '`') {
          i += 1;
          break;
        }
        i += 1;
      }
      out += '""';
      lastSignificant = '`';
      lastWord = '';
      continue;
    }

    // Regex literal vs division operator
    if (ch === '/') {
      const isRegex = regexPrecedingChars.has(lastSignificant) || regexPrecedingWords.has(lastWord);
      if (isRegex) {
        i += 1;
        let inClass = false;
        while (i < source.length) {
          const rc = source[i];
          if (rc === '\\') {
            i += 2;
            continue;
          }
          if (rc === '[') {
            inClass = true;
            i += 1;
            continue;
          }
          if (rc === ']' && inClass) {
            inClass = false;
            i += 1;
            continue;
          }
          if (rc === '/' && !inClass) {
            i += 1;
            while (i < source.length && /[gimsuy]/.test(source[i])) {
              i += 1;
            }
            break;
          }
          if (rc === '\n') {
            break;
          }
          i += 1;
        }
        out += '//';
        lastSignificant = '/';
        lastWord = '';
        continue;
      }
    }

    out += ch;
    if (!/\s/.test(ch)) {
      if (/[A-Za-z0-9_$]/.test(ch)) {
        if (/[A-Za-z0-9_$]/.test(lastSignificant)) {
          lastWord += ch;
        } else {
          lastWord = ch;
        }
      } else {
        lastWord = '';
      }
      lastSignificant = ch;
    }
    i += 1;
  }

  return { stripped: out, hasTemplateLiteral };
}

test('TV .ipk excludes demo-only scripts and demo-assets, and index.html uses uniform ?v=1.0.0 cache busting', () => {
  const entries = gatherAppEntries('io.github.tuvalo.bluoscompanion');
  const tarPaths = entries.map((e) => e.tarPath);

  assert.equal(tarPaths.some((p) => p.includes('mock-bluos.js')), false);
  assert.equal(tarPaths.some((p) => p.includes('demo-bootstrap.js')), false);
  assert.equal(tarPaths.some((p) => p.includes('demo-assets')), false);
  assert.ok(tarPaths.includes('./usr/palm/applications/io.github.tuvalo.bluoscompanion/js/ui-onboarding.js'));
  assert.ok(tarPaths.includes('./usr/palm/applications/io.github.tuvalo.bluoscompanion/js/app.js'));

  const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.equal(html.includes('mock-bluos.js'), false);
  assert.equal(html.includes('demo-bootstrap.js'), false);

  const assetRefs = Array.from(html.matchAll(/(?:href|src)="(\.\/(?:css|js)\/[^"]+)"/g)).map((m) => m[1]);
  assert.ok(assetRefs.length >= 20);
  for (const ref of assetRefs) {
    assert.ok(ref.endsWith('?v=1.0.0'), `Expected uniform ?v=1.0.0 on ${ref}`);
  }
});

test('Interactive Demo build: transforms index.html and emits complete static site into dist/demo', () => {
  const tempDemoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluos-demo-build-'));
  try {
    const outDir = buildDemoSite(tempDemoDir);
    assert.ok(fs.existsSync(path.join(outDir, 'index.html')));
    assert.ok(fs.existsSync(path.join(outDir, '.nojekyll')));
    assert.ok(fs.existsSync(path.join(outDir, 'js', 'mock-bluos.js')));
    assert.ok(fs.existsSync(path.join(outDir, 'js', 'demo-bootstrap.js')));
    assert.equal(fs.existsSync(path.join(outDir, 'js', 'ui-onboarding.js')), false);
    assert.ok(fs.existsSync(path.join(outDir, 'css', 'styles.css')));
    assert.ok(fs.existsSync(path.join(outDir, 'demo-assets', 'cover-northern-telemetry.jpg')));
    assert.ok(fs.existsSync(path.join(outDir, 'icon.png')));

    const demoHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.ok(demoHtml.includes('<title>TV Companion for BluOS — Interactive Demo</title>'));
    assert.match(demoHtml, /<body[^>]*\bis-web-demo\b/);
    assert.equal(demoHtml.includes('demo-tour-banner'), false);
    assert.equal(demoHtml.includes('btn-dismiss-demo-tour'), false);
    assert.equal(demoHtml.includes('onboarding-dialog'), false);
    assert.equal(demoHtml.includes('ui-onboarding.js'), false);
    assert.equal(demoHtml.includes('settings-onboarding-banner'), false);
    assert.equal(demoHtml.includes('btn-run-onboarding-wizard'), false);

    const mockIdx = demoHtml.indexOf('./js/mock-bluos.js?v=1.0.0');
    const bluosIdx = demoHtml.indexOf('./js/bluos.js?v=1.0.0');
    const bootIdx = demoHtml.indexOf('./js/demo-bootstrap.js?v=1.0.0');
    const appIdx = demoHtml.indexOf('./js/app.js?v=1.0.0');
    assert.ok(mockIdx !== -1 && bluosIdx !== -1 && mockIdx < bluosIdx);
    assert.ok(bootIdx !== -1 && appIdx !== -1 && bootIdx < appIdx);
  } finally {
    fs.rmSync(tempDemoDir, { recursive: true, force: true });
  }
});

test('DemoBootstrap: enables Demo Mode automatically with adaptive accent color', () => {
  const localMap = new Map();
  const sessionMap = new Map();
  const localStorageMock = {
    getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
    setItem: (k, v) => localMap.set(k, String(v)),
    removeItem: (k) => localMap.delete(k)
  };
  const sessionStorageMock = {
    getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
    setItem: (k, v) => sessionMap.set(k, String(v))
  };

  const classes = new Set();
  const docMock = {
    body: { classList: { add: (c) => classes.add(c) } }
  };

  initWebDemo({
    document: docMock,
    Config,
    storage: localStorageMock,
    sessionStorage: sessionStorageMock
  });

  assert.equal(classes.has('is-web-demo'), true);
  assert.equal(Config.loadSettings(localStorageMock).demo.enabled, true);
  assert.equal(Config.loadSettings(localStorageMock).ui.adaptiveAccentColor, true);
});

test('serve.js defaults to read-only (disables /api/debug-log), detects npm --debug-log, and serves /demo.html', async () => {
  assert.equal(isDebugLogFlagEnabled(['node', 'scripts/serve.js'], {}), false);
  assert.equal(isDebugLogFlagEnabled(['node', 'scripts/serve.js', '--debug-log'], {}), true);
  assert.equal(isDebugLogFlagEnabled(['node', 'scripts/serve.js'], { npm_config_debug_log: 'true' }), true);
  assert.equal(isDebugLogFlagEnabled(['node', 'scripts/serve.js'], { ENABLE_DEBUG_LOG: '1' }), true);

  const server = createServer({ quiet: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${origin}/api/debug-log`, { method: 'OPTIONS' })).status, 404);
    assert.equal((await fetch(`${origin}/api/debug-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    })).status, 404);

    const demoRes = await fetch(`${origin}/demo.html`);
    assert.equal(demoRes.status, 200);
    const demoHtml = await demoRes.text();
    assert.ok(demoHtml.includes('mock-bluos.js?v=1.0.0'));
    assert.ok(demoHtml.includes('demo-bootstrap.js?v=1.0.0'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('webOS compatibility guard: js/ modules avoid unsupported ES6+ syntax and legacy icon generator is gone', () => {
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'scripts', 'generate-icons.js')), false);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  assert.equal('generate:icons' in (pkg.scripts || {}), false);

  const jsDir = path.join(ROOT_DIR, 'js');
  const files = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js')).sort();
  assert.ok(files.length >= 20);

  for (const file of files) {
    const raw = fs.readFileSync(path.join(jsDir, file), 'utf8');
    const { stripped, hasTemplateLiteral } = stripCommentsStringsAndRegex(raw);
    assert.equal(hasTemplateLiteral, false, `${file} contains template literals`);
    assert.equal(/\b(?:const|let)\s+/.test(stripped), false, `${file} uses const/let`);
    assert.equal(/=>/.test(stripped), false, `${file} uses arrow functions`);
    assert.equal(/\bclass\s+[A-Za-z_$]/.test(stripped), false, `${file} uses ES6 class`);
    assert.equal(/\?\./.test(stripped), false, `${file} uses optional chaining (?.)`);
    assert.equal(/\?\?/.test(stripped), false, `${file} uses nullish coalescing (??)`);
    assert.equal(/^\s*(?:import|export)\s+/m.test(stripped), false, `${file} uses ESM import/export`);
  }
});
