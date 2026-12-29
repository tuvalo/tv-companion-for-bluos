#!/usr/bin/env node
/**
 * Stages a Samsung Tizen TV web app directory (`dist/tizen/` or `dist/tizen-demo/`)
 * and emits an unsigned `.wgt` ZIP archive using zero external dependencies.
 *
 * Flags:
 *   --with-demo   Bundle mock-bluos.js, demo-bootstrap.js, and demo-assets/
 *                 (for testing on Samsung Remote Test Lab without a LAN BluOS player).
 *   --out <dir>   Override the output staging directory.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const TIZEN_CONFIG_PATH = path.join(ROOT_DIR, 'tizen', 'config.xml');

const EXCLUDED_TIZEN_REL_PATHS = new Set([
  'js/mock-bluos.js',
  'js/demo-bootstrap.js'
]);

function readPackageVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  return String(pkg.version || '1.0.0').trim();
}

function buildTizenHtml(rawIndexHtml, options) {
  const opts = options || {};
  const withDemo = Boolean(opts.withDemo);
  let html = String(rawIndexHtml || '');

  const platformMatch = html.match(/<script defer src="\.\/js\/platform\.js\?v=[^"]+"><\/script>/);
  if (!platformMatch) {
    throw new Error('Expected platform.js script tag in index.html');
  }
  html = html.replace(
    platformMatch[0],
    '<script src="$WEBAPIS/webapis/webapis.js"></script>\n  ' + platformMatch[0]
  );

  if (withDemo) {
    const bluosMatch = html.match(/<script defer src="\.\/js\/bluos\.js(\?v=[^"]+)"><\/script>/);
    if (!bluosMatch) {
      throw new Error('Expected bluos.js script tag in index.html');
    }
    const verQuery = bluosMatch[1];
    html = html.replace(
      bluosMatch[0],
      `<script defer src="./js/mock-bluos.js${verQuery}"></script>\n  ${bluosMatch[0]}`
    );

    const appMatch = html.match(/<script defer src="\.\/js\/app\.js\?v=[^"]+"><\/script>/);
    if (!appMatch) {
      throw new Error('Expected app.js script tag in index.html');
    }
    html = html.replace(
      appMatch[0],
      `<script defer src="./js/demo-bootstrap.js${verQuery}"></script>\n  ${appMatch[0]}`
    );
  }

  return html;
}

function buildConfigXml(rawXml, version) {
  return String(rawXml || '').replace(
    /(<widget\b[^>]*\bversion=")[^"]*(")/,
    `$1${version}$2`
  );
}

function collectDirFiles(dirPath, relPrefix, excludedRelPaths) {
  const out = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const abs = path.join(dirPath, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (excludedRelPaths && excludedRelPaths.has(rel)) continue;
    if (entry.isDirectory()) {
      out.push(...collectDirFiles(abs, rel, excludedRelPaths));
    } else if (entry.isFile()) {
      out.push({ rel, abs });
    }
  }
  return out;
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

// Minimal CRC32 table for pure-Node PKZIP (.wgt) creation
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createZipArchive(sourceDir) {
  const files = collectDirFiles(sourceDir, '', null);
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.rel.replace(/\\/g, '/'), 'utf8');
    const raw = fs.readFileSync(file.abs);
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const checksum = crc32(raw);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4);         // version needed
    localHeader.writeUInt16LE(0, 6);          // flags
    localHeader.writeUInt16LE(8, 8);          // method: deflate
    localHeader.writeUInt16LE(0, 10);         // mod time
    localHeader.writeUInt16LE(0x5421, 12);    // mod date (deterministic)
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);         // extra length

    localChunks.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDirBuf, eocd]);
}

function buildTizenSite(options) {
  const opts = options || {};
  const withDemo = Boolean(opts.withDemo);
  const version = readPackageVersion();
  const defaultOutDir = path.join(DIST_DIR, withDemo ? 'tizen-demo' : 'tizen');
  const outDir = opts.outDir ? path.resolve(opts.outDir) : defaultOutDir;
  const wgtDir = opts.wgtDir ? path.resolve(opts.wgtDir) : path.dirname(outDir);

  if (!fs.existsSync(TIZEN_CONFIG_PATH)) {
    throw new Error(`Missing Tizen config.xml: ${TIZEN_CONFIG_PATH}`);
  }
  const iconSource = fs.existsSync(path.join(ROOT_DIR, 'largeIcon.png'))
    ? path.join(ROOT_DIR, 'largeIcon.png')
    : path.join(ROOT_DIR, 'icon.png');
  if (!fs.existsSync(iconSource)) {
    throw new Error('Missing required icon.png / largeIcon.png in repository root.');
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const rawConfig = fs.readFileSync(TIZEN_CONFIG_PATH, 'utf8');
  fs.writeFileSync(path.join(outDir, 'config.xml'), buildConfigXml(rawConfig, version), 'utf8');

  const rawHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  fs.writeFileSync(path.join(outDir, 'index.html'), buildTizenHtml(rawHtml, { withDemo }), 'utf8');

  // Samsung Smart Hub prefers a crisper 130x130+ icon (largeIcon.png)
  fs.copyFileSync(iconSource, path.join(outDir, 'icon.png'));

  copyDirFiltered(path.join(ROOT_DIR, 'css'), path.join(outDir, 'css'), 'css', null);
  copyDirFiltered(
    path.join(ROOT_DIR, 'js'),
    path.join(outDir, 'js'),
    'js',
    withDemo ? null : EXCLUDED_TIZEN_REL_PATHS
  );

  if (withDemo && fs.existsSync(path.join(ROOT_DIR, 'demo-assets'))) {
    copyDirFiltered(path.join(ROOT_DIR, 'demo-assets'), path.join(outDir, 'demo-assets'), 'demo-assets', null);
  }

  fs.mkdirSync(wgtDir, { recursive: true });
  const wgtName = withDemo
    ? `io.github.tuvalo.bluoscompanion_${version}_tizen_demo.wgt`
    : `io.github.tuvalo.bluoscompanion_${version}_tizen.wgt`;
  const wgtPath = path.join(wgtDir, wgtName);
  fs.writeFileSync(wgtPath, createZipArchive(outDir));

  return { outDir, wgtPath, version, withDemo };
}

function parseCliArgs(argv) {
  let withDemo = false;
  let outDir = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--with-demo') {
      withDemo = true;
    } else if (arg === '--out' && i + 1 < argv.length) {
      outDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
    }
  }
  return { withDemo, outDir: outDir || undefined };
}

if (require.main === module) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = buildTizenSite(cli);
  console.log(`Staged Tizen${result.withDemo ? ' (demo)' : ''} directory: ${result.outDir}`);
  console.log(`Built .wgt archive: ${result.wgtPath}`);
}

module.exports = { buildTizenHtml, buildConfigXml, buildTizenSite, createZipArchive };
