#!/usr/bin/env node
/**
 * Builds a webOS .ipk package (Debian ar archive containing debian-binary,
 * control.tar.gz, and data.tar.gz under /usr/palm/applications/<id>/).
 * Uses @webos-tools/cli (`ares-package`) if available in PATH, or falls back
 * to a pure-Node deterministic .ipk packager with zero external dependencies.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const APP_ITEMS = [
  'index.html',
  'appinfo.json',
  'icon.png',
  'largeIcon.png',
  'css',
  'js'
];

const EXCLUDED_IPK_REL_PATHS = new Set([
  'js/mock-bluos.js',
  'js/demo-bootstrap.js'
]);

function collectFiles(dirPath, prefix) {
  const results = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const abs = path.join(dirPath, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (EXCLUDED_IPK_REL_PATHS.has(rel)) continue;
    if (entry.isDirectory()) {
      results.push({ type: 'dir', rel, abs });
      results.push(...collectFiles(abs, rel));
    } else if (entry.isFile()) {
      results.push({ type: 'file', rel, abs });
    }
  }
  return results;
}

function gatherAppEntries(appId) {
  const basePrefix = `usr/palm/applications/${appId}`;
  const entries = [
    { type: 'dir', tarPath: './', data: null },
    { type: 'dir', tarPath: './usr/', data: null },
    { type: 'dir', tarPath: './usr/palm/', data: null },
    { type: 'dir', tarPath: './usr/palm/applications/', data: null },
    { type: 'dir', tarPath: `./${basePrefix}/`, data: null }
  ];

  for (const item of APP_ITEMS) {
    const abs = path.join(ROOT_DIR, item);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required app asset: ${item}`);
    }
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      entries.push({ type: 'dir', tarPath: `./${basePrefix}/${item}/`, data: null });
      const children = collectFiles(abs, item);
      for (const child of children) {
        if (child.type === 'dir') {
          entries.push({ type: 'dir', tarPath: `./${basePrefix}/${child.rel}/`, data: null });
        } else {
          entries.push({
            type: 'file',
            tarPath: `./${basePrefix}/${child.rel}`,
            data: fs.readFileSync(child.abs)
          });
        }
      }
    } else {
      entries.push({
        type: 'file',
        tarPath: `./${basePrefix}/${item}`,
        data: fs.readFileSync(abs)
      });
    }
  }
  return entries;
}

function writeOctal(buf, offset, length, value) {
  const oct = value.toString(8).padStart(length - 1, '0');
  buf.write(oct, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function createTarHeader(tarPath, size, isDir, mtimeSec) {
  const header = Buffer.alloc(512, 0);
  const cleanName = tarPath.slice(0, 100);
  header.write(cleanName, 0, 100, 'utf8');
  writeOctal(header, 100, 8, isDir ? 0o755 : 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, isDir ? 0 : size);
  writeOctal(header, 136, 12, mtimeSec);
  header.fill(0x20, 148, 156); // checksum field spaces before calculation
  header[156] = isDir ? 0x35 : 0x30; // '5' dir, '0' file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write('root', 265, 32, 'ascii');
  header.write('root', 297, 32, 'ascii');

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) {
    checksum += header[i];
  }
  const chkStr = checksum.toString(8).padStart(6, '0');
  header.write(chkStr, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function createTarGz(entries) {
  const mtimeSec = Math.floor(Date.now() / 1000);
  const chunks = [];
  for (const entry of entries) {
    const isDir = entry.type === 'dir';
    const data = isDir ? Buffer.alloc(0) : entry.data;
    chunks.push(createTarHeader(entry.tarPath, data.length, isDir, mtimeSec));
    if (!isDir && data.length > 0) {
      chunks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) {
        chunks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }
  // End-of-archive 2 zero blocks
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
}

function arEntry(name, content) {
  const header = Buffer.alloc(60, 0x20);
  const mtime = Math.floor(Date.now() / 1000).toString(10);
  header.write(name, 0, Math.min(name.length, 16), 'ascii');
  header.write(mtime, 16, Math.min(mtime.length, 12), 'ascii');
  header.write('0', 28, 1, 'ascii');
  header.write('0', 34, 1, 'ascii');
  header.write('100644', 40, 6, 'ascii');
  const sizeStr = String(content.length);
  header.write(sizeStr, 48, Math.min(sizeStr.length, 10), 'ascii');
  header.write('`\n', 58, 2, 'ascii');

  const pad = content.length % 2 === 1 ? Buffer.from([0x0a]) : Buffer.alloc(0);
  return Buffer.concat([header, content, pad]);
}

function buildWithPureNode(appinfo) {
  const dataEntries = gatherAppEntries(appinfo.id);
  const dataTarGz = createTarGz(dataEntries);

  const installedSizeKb = Math.max(1, Math.ceil(dataTarGz.length / 1024));
  const controlText = [
    `Package: ${appinfo.id}`,
    `Version: ${appinfo.version}`,
    'Section: misc',
    'Priority: optional',
    'Architecture: all',
    `Installed-Size: ${installedSizeKb}`,
    `Maintainer: ${appinfo.vendor || 'tuvalo'}`,
    `Description: ${appinfo.title || 'TV Companion for BluOS'}`,
    'webOS-Package-Format-Version: 2',
    ''
  ].join('\n');

  const controlTarGz = createTarGz([
    { type: 'dir', tarPath: './', data: null },
    { type: 'file', tarPath: './control', data: Buffer.from(controlText, 'utf8') }
  ]);

  const debianBinary = Buffer.from('2.0\n', 'ascii');
  const arMagic = Buffer.from('!<arch>\n', 'ascii');

  const ipkBuffer = Buffer.concat([
    arMagic,
    arEntry('debian-binary', debianBinary),
    arEntry('control.tar.gz', controlTarGz),
    arEntry('data.tar.gz', dataTarGz)
  ]);

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const outName = `${appinfo.id}_${appinfo.version}_all.ipk`;
  const outPath = path.join(DIST_DIR, outName);
  fs.writeFileSync(outPath, ipkBuffer);
  return outPath;
}

function tryAresPackage() {
  const stagingDir = path.join(DIST_DIR, '.staging');
  try {
    execFileSync('which', ['ares-package'], { stdio: 'ignore' });
  } catch (_err) {
    return null;
  }

  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  for (const item of APP_ITEMS) {
    fs.cpSync(path.join(ROOT_DIR, item), path.join(stagingDir, item), { recursive: true });
  }
  for (const relPath of EXCLUDED_IPK_REL_PATHS) {
    fs.rmSync(path.join(stagingDir, relPath), { force: true });
  }
  try {
    execFileSync('ares-package', [stagingDir, '-o', DIST_DIR], { stdio: 'inherit' });
    const appinfo = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'appinfo.json'), 'utf8'));
    const outPath = path.join(DIST_DIR, `${appinfo.id}_${appinfo.version}_all.ipk`);
    fs.rmSync(stagingDir, { recursive: true, force: true });
    return fs.existsSync(outPath) ? outPath : null;
  } catch (_err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    return null;
  }
}

function buildIpk() {
  const appinfo = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'appinfo.json'), 'utf8'));
  if (!fs.existsSync(path.join(ROOT_DIR, 'icon.png')) || !fs.existsSync(path.join(ROOT_DIR, 'largeIcon.png'))) {
    throw new Error('Missing required icon.png or largeIcon.png in repository root.');
  }

  const aresOut = tryAresPackage();
  if (aresOut) {
    console.log(`Built .ipk via ares-package: ${aresOut}`);
    return aresOut;
  }

  const pureOut = buildWithPureNode(appinfo);
  console.log(`Built .ipk via pure-Node packager: ${pureOut}`);
  return pureOut;
}

if (require.main === module) {
  buildIpk();
}

module.exports = { buildIpk, gatherAppEntries };
