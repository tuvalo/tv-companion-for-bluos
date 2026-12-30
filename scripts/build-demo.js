#!/usr/bin/env node
/**
 * Builds the static Interactive Demo site into dist/demo/ for GitHub Pages
 * by combining the shared core (css/, js/, demo-assets/, icons) with
 * mock-bluos.js and demo-bootstrap.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_OUT_DIR = path.join(ROOT_DIR, 'dist', 'demo');

function readPackageVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  return String(pkg.version || '1.0.0').trim();
}

function buildDemoHtml(rawIndexHtml) {
  let html = String(rawIndexHtml || '');
  const version = readPackageVersion();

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

  const bluosTag = `  <script defer src="./js/bluos.js?v=${version}"></script>`;
  if (!html.includes(bluosTag)) {
    throw new Error('Expected bluos.js script tag in index.html');
  }
  html = html.replace(
    bluosTag,
    `  <script defer src="./js/mock-bluos.js?v=${version}"></script>\n` + bluosTag
  );

  const appTag = `  <script defer src="./js/app.js?v=${version}"></script>`;
  if (!html.includes(appTag)) {
    throw new Error('Expected app.js script tag in index.html');
  }
  html = html.replace(
    appTag,
    `  <script defer src="./js/demo-bootstrap.js?v=${version}"></script>\n` + appTag
  );

  // Strip onboarding wizard dialog, Settings banner, Run Wizard button, exit confirm dialog, and script tag from Interactive Demo
  html = html.replace(/\s*<!-- SETTINGS_ONBOARDING_BANNER_START -->[\s\S]*?<!-- SETTINGS_ONBOARDING_BANNER_END -->/g, '');
  html = html.replace(/\s*<!-- RUN_ONBOARDING_BTN_START -->[\s\S]*?<!-- RUN_ONBOARDING_BTN_END -->/g, '');
  html = html.replace(/\s*<!-- ONBOARDING_DIALOG_START -->[\s\S]*?<!-- ONBOARDING_DIALOG_END -->/g, '');
  html = html.replace(/\s*<!-- EXIT_CONFIRM_DIALOG_START -->[\s\S]*?<!-- EXIT_CONFIRM_DIALOG_END -->/g, '');
  html = html.replace(/\s*<script defer src="\.\/js\/ui-onboarding\.js\?v=[^"]+"><\/script>/g, '');

  return html;
}

const EXCLUDED_DEMO_REL_PATHS = new Set([
  'ui-onboarding.js'
]);

function copyFilteredDir(srcDir, destDir, excludedNames) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (excludedNames && excludedNames.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(srcPath, destPath, null);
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

  copyFilteredDir(path.join(ROOT_DIR, 'css'), path.join(targetDir, 'css'), null);
  copyFilteredDir(path.join(ROOT_DIR, 'js'), path.join(targetDir, 'js'), EXCLUDED_DEMO_REL_PATHS);

  const demoAssetsDir = path.join(ROOT_DIR, 'demo-assets');
  if (fs.existsSync(demoAssetsDir)) {
    copyFilteredDir(demoAssetsDir, path.join(targetDir, 'demo-assets'));
  }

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
