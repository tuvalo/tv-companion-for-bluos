#!/usr/bin/env node
/**
 * Builds the static Interactive Demo site into dist/demo/ for GitHub Pages
 * by combining the shared core (css/, js/, icons) with mock-bluos.js and
 * demo-bootstrap.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_OUT_DIR = path.join(ROOT_DIR, 'dist', 'demo');

const DEMO_TOUR_BANNER_HTML = [
  '    <aside id="demo-tour-banner" class="demo-tour-banner" aria-label="Interactive demo hints" hidden>',
  '      <span class="demo-tour-text">',
  '        <strong>Interactive Demo</strong> &bull; Use &#9664;/&#9654; to switch views, click any Credit or Related Artist to Explore, click the audio badge for Signal Path, or press <kbd>S</kbd> for Showcase.',
  '      </span>',
  '      <button type="button" id="btn-dismiss-demo-tour" class="demo-tour-close" aria-label="Dismiss demo hints">&times;</button>',
  '    </aside>'
].join('\n');

function buildDemoHtml(rawIndexHtml) {
  let html = String(rawIndexHtml || '');

  if (!html.includes('<title>TV Companion for BluOS</title>')) {
    throw new Error('Expected <title>TV Companion for BluOS</title> in index.html');
  }
  html = html.replace(
    '<title>TV Companion for BluOS</title>',
    '<title>TV Companion for BluOS — Interactive Demo</title>'
  );

  if (!/<body\b[^>]*class="[^"]*"/.test(html)) {
    throw new Error('Expected <body> with class attribute in index.html');
  }
  html = html.replace(/<body(\b[^>]*\bclass=")([^"]*)"/, '<body$1$2 is-web-demo"');

  const bluosTag = '  <script defer src="./js/bluos.js?v=1.0.0"></script>';
  if (!html.includes(bluosTag)) {
    throw new Error('Expected bluos.js script tag in index.html');
  }
  html = html.replace(
    bluosTag,
    '  <script defer src="./js/mock-bluos.js?v=1.0.0"></script>\n' + bluosTag
  );

  const appTag = '  <script defer src="./js/app.js?v=1.0.0"></script>';
  if (!html.includes(appTag)) {
    throw new Error('Expected app.js script tag in index.html');
  }
  html = html.replace(
    appTag,
    '  <script defer src="./js/demo-bootstrap.js?v=1.0.0"></script>\n' + appTag
  );

  const screensaverAnchor = '  </div>\n\n  <!-- True Black OLED Idle Screensaver';
  if (!html.includes(screensaverAnchor)) {
    throw new Error('Expected #tv-shell closing anchor in index.html');
  }
  html = html.replace(
    screensaverAnchor,
    DEMO_TOUR_BANNER_HTML + '\n' + screensaverAnchor
  );

  return html;
}

function copyFilteredDir(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function buildDemoSite(outDir) {
  const targetDir = path.resolve(outDir || DEFAULT_OUT_DIR);
  const indexHtmlPath = path.join(ROOT_DIR, 'index.html');
  const rawHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  const demoHtml = buildDemoHtml(rawHtml);

  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  fs.writeFileSync(path.join(targetDir, 'index.html'), demoHtml, 'utf8');
  fs.writeFileSync(path.join(targetDir, '.nojekyll'), '', 'utf8');

  copyFilteredDir(path.join(ROOT_DIR, 'css'), path.join(targetDir, 'css'));
  copyFilteredDir(path.join(ROOT_DIR, 'js'), path.join(targetDir, 'js'));

  for (const asset of ['icon.png', 'largeIcon.png']) {
    const src = path.join(ROOT_DIR, asset);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(targetDir, asset));
    }
  }

  return targetDir;
}

if (require.main === module) {
  const out = buildDemoSite();
  console.log(`Built Interactive Demo site: ${out}`);
}

module.exports = { buildDemoHtml, buildDemoSite };
