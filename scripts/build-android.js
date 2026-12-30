#!/usr/bin/env node
/**
 * Stages lean production web assets into `android/app/src/main/assets/` and optionally
 * invokes Gradle (`./gradlew`) to assemble a Google TV / Android TV APK into `dist/`.
 *
 * Production-only: excludes `js/mock-bluos.js`, `js/demo-bootstrap.js`, and `demo-assets/`.
 *
 * Flags:
 *   --stage-only            Stage web assets only (skip Gradle build).
 *   --debug                 Build debug APK (`assembleDebug`).
 *   --version-name <ver>    Override APK versionName (defaults to ANDROID_VERSION_NAME or package.json version).
 *   --out <dir>             Override asset staging directory (default: android/app/src/main/assets).
 *   --apk-dir <dir>         Override dist output directory (default: dist/).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const ANDROID_DIR = path.join(ROOT_DIR, 'android');
const DEFAULT_ASSETS_DIR = path.join(ANDROID_DIR, 'app', 'src', 'main', 'assets');

const EXCLUDED_ANDROID_REL_PATHS = new Set([
  'js/mock-bluos.js',
  'js/demo-bootstrap.js'
]);

function readPackageVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  return String(pkg.version || '1.0.0').trim();
}

/**
 * Deterministic monotonic Android versionCode from semver (matches android/app/build.gradle.kts).
 *   major * 1_000_000 + minor * 10_000 + patch * 100 + prereleaseOrdinal
 */
function computeVersionCode(versionName) {
  const match = String(versionName || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z]+)\.?(\d+)?)?/);
  if (!match) {
    return 1000000;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const preTag = (match[4] || '').toLowerCase();
  const preNum = match[5] ? Number(match[5]) : 0;

  let ordinal = 1;
  if (!preTag) {
    ordinal = 99;
  } else if (preTag === 'alpha') {
    ordinal = Math.min(20, Math.max(1, preNum));
  } else if (preTag === 'beta') {
    ordinal = Math.min(49, Math.max(1, preNum));
  } else if (preTag === 'rc') {
    ordinal = 49 + Math.min(49, Math.max(1, preNum));
  }

  return major * 1000000 + minor * 10000 + patch * 100 + ordinal;
}

/**
 * Rewrites the viewport meta tag so xhdpi (960x540dp) Android TV / Google TV WebViews
 * render the full 1920x1080 10-foot editorial split-screen layout edge-to-edge.
 */
function buildAndroidHtml(rawIndexHtml) {
  const html = String(rawIndexHtml || '');
  const viewportRe = /<meta\s+name="viewport"\s+content="[^"]*"\s*>/i;
  if (!viewportRe.test(html)) {
    throw new Error('Expected <meta name="viewport"> tag in index.html');
  }
  return html.replace(
    viewportRe,
    '<meta name="viewport" content="width=1920, user-scalable=no">'
  );
}

function copyDirFiltered(srcDir, destDir, relPrefix, excludedRelPaths) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const srcAbs = path.join(srcDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (excludedRelPaths && excludedRelPaths.has(rel)) continue;
    const destAbs = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(srcAbs, destAbs, rel, excludedRelPaths);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcAbs, destAbs);
    }
  }
}

function stageAndroidAssets(options) {
  const opts = options || {};
  const assetsDir = opts.outDir ? path.resolve(opts.outDir) : DEFAULT_ASSETS_DIR;

  fs.rmSync(assetsDir, { recursive: true, force: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  const rawHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'index.html'), buildAndroidHtml(rawHtml), 'utf8');

  copyDirFiltered(path.join(ROOT_DIR, 'css'), path.join(assetsDir, 'css'), 'css', null);
  copyDirFiltered(
    path.join(ROOT_DIR, 'js'),
    path.join(assetsDir, 'js'),
    'js',
    EXCLUDED_ANDROID_REL_PATHS
  );

  for (const asset of ['icon.png', 'largeIcon.png']) {
    const src = path.join(ROOT_DIR, asset);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(assetsDir, asset));
    }
  }

  return assetsDir;
}

function hasReleaseSigningConfigured() {
  if (
    process.env.ANDROID_KEYSTORE_PATH &&
    process.env.ANDROID_KEYSTORE_PASSWORD &&
    process.env.ANDROID_KEY_ALIAS
  ) {
    return true;
  }
  return fs.existsSync(path.join(ANDROID_DIR, 'keystore.properties'));
}

function buildAndroidApk(options) {
  const opts = options || {};
  const debug = Boolean(opts.debug);
  const versionName = String(
    opts.versionName || process.env.ANDROID_VERSION_NAME || readPackageVersion()
  ).trim();
  const apkDir = opts.apkDir ? path.resolve(opts.apkDir) : DIST_DIR;

  const assetsDir = stageAndroidAssets({ outDir: opts.outDir });
  console.log(`Staged Android TV assets: ${assetsDir}`);

  if (opts.stageOnly) {
    return { assetsDir, apkPath: '', versionName, versionCode: computeVersionCode(versionName), debug };
  }

  const gradlew = process.platform === 'win32'
    ? path.join(ANDROID_DIR, 'gradlew.bat')
    : path.join(ANDROID_DIR, 'gradlew');
  if (!fs.existsSync(gradlew)) {
    throw new Error(`Missing Gradle wrapper: ${gradlew}`);
  }

  const task = debug ? 'assembleDebug' : 'assembleRelease';
  const args = [task, `-PappVersionName=${versionName}`];
  if (!debug && hasReleaseSigningConfigured()) {
    args.push('-PrequireReleaseSigning=true');
  }

  const env = Object.assign({}, process.env);
  if (!env.ANDROID_HOME && !env.ANDROID_SDK_ROOT) {
    const macSdk = path.join(process.env.HOME || '', 'Library', 'Android', 'sdk');
    if (fs.existsSync(macSdk)) {
      env.ANDROID_HOME = macSdk;
      env.ANDROID_SDK_ROOT = macSdk;
    }
  }

  const result = spawnSync(gradlew, args, {
    cwd: ANDROID_DIR,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });

  if (result.status !== 0) {
    throw new Error(`Gradle ${task} failed with exit code ${result.status}`);
  }

  const outApkDir = path.join(ANDROID_DIR, 'app', 'build', 'outputs', 'apk', debug ? 'debug' : 'release');
  const candidates = [
    path.join(outApkDir, debug ? 'app-debug.apk' : 'app-release.apk'),
    path.join(outApkDir, 'app-release-unsigned.apk')
  ];
  const builtApk = candidates.find((p) => fs.existsSync(p));
  if (!builtApk) {
    throw new Error(`Expected built APK in ${outApkDir}`);
  }

  fs.mkdirSync(apkDir, { recursive: true });
  const isUnsigned = builtApk.endsWith('-unsigned.apk');
  const suffix = debug ? 'googletv_debug.apk' : (isUnsigned ? 'googletv_unsigned.apk' : 'googletv.apk');
  const destName = `io.github.tuvalo.bluoscompanion_${versionName}_${suffix}`;
  const apkPath = path.join(apkDir, destName);
  fs.copyFileSync(builtApk, apkPath);

  console.log(`Built Android TV APK: ${apkPath} (versionName=${versionName}, versionCode=${computeVersionCode(versionName)})`);
  return { assetsDir, apkPath, versionName, versionCode: computeVersionCode(versionName), debug };
}

function parseCliArgs(argv) {
  let stageOnly = false;
  let debug = false;
  let versionName = '';
  let outDir = '';
  let apkDir = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--stage-only') {
      stageOnly = true;
    } else if (arg === '--debug') {
      debug = true;
    } else if (arg === '--version-name' && i + 1 < argv.length) {
      versionName = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--version-name=')) {
      versionName = arg.slice('--version-name='.length);
    } else if (arg === '--out' && i + 1 < argv.length) {
      outDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
    } else if (arg === '--apk-dir' && i + 1 < argv.length) {
      apkDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--apk-dir=')) {
      apkDir = arg.slice('--apk-dir='.length);
    }
  }

  return {
    stageOnly,
    debug,
    versionName: versionName || undefined,
    outDir: outDir || undefined,
    apkDir: apkDir || undefined
  };
}

if (require.main === module) {
  const cli = parseCliArgs(process.argv.slice(2));
  buildAndroidApk(cli);
}

module.exports = {
  buildAndroidHtml,
  computeVersionCode,
  stageAndroidAssets,
  buildAndroidApk
};
