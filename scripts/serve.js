#!/usr/bin/env node
/**
 * Zero-dependency plain-HTTP LAN server for BluOS Now Playing TV App.
 * Serves static files over HTTP (required by Smart TV browsers to avoid Mixed Content / PNA blocks).
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { buildDemoHtml } = require('./build-demo');

const ROOT_DIR = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf'
};

function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const ifaceList of Object.values(interfaces)) {
    if (!Array.isArray(ifaceList)) continue;
    for (const iface of ifaceList) {
      if (iface && iface.family === 'IPv4' && !iface.internal) {
        addresses.push(iface.address);
      }
    }
  }
  return addresses;
}

function getLanSubnets(addresses) {
  const list = Array.isArray(addresses) ? addresses : getLanAddresses();
  const seen = new Set();
  const group192 = [];
  const group10 = [];
  const group172 = [];

  for (const ip of list) {
    if (typeof ip !== 'string') continue;
    const match = ip.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!match) continue;
    const a = Number(match[1]);
    const b = Number(match[2]);
    const c = Number(match[3]);
    const d = Number(match[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) continue;
    const prefix = `${a}.${b}.${c}.`;
    if (seen.has(prefix)) continue;

    if (a === 192 && b === 168) {
      seen.add(prefix);
      group192.push(prefix);
    } else if (a === 10) {
      seen.add(prefix);
      group10.push(prefix);
    } else if (a === 172 && b >= 16 && b <= 31) {
      seen.add(prefix);
      group172.push(prefix);
    }
  }

  return [...group192, ...group10, ...group172];
}

function resolveStaticPath(pathname) {
  const decoded = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  const normalized = path.posix.normalize(decoded).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.resolve(ROOT_DIR, '.' + normalized);
  if (!fullPath.startsWith(ROOT_DIR + path.sep) && fullPath !== path.join(ROOT_DIR, 'index.html')) {
    return null;
  }
  const rel = path.relative(ROOT_DIR, fullPath);
  // Prevent serving hidden files, tests, scripts, or dist artifacts over HTTP
  const allowedTopLevel = new Set(['index.html', 'appinfo.json', 'icon.png', 'largeIcon.png']);
  const firstSegment = rel.split(path.sep)[0];
  if (!allowedTopLevel.has(rel) && firstSegment !== 'css' && firstSegment !== 'js' && firstSegment !== 'demo-assets') {
    return null;
  }
  return fullPath;
}

const MAX_DEBUG_LOG_BYTES = 5 * 1024 * 1024;

function sanitizeSlug(str) {
  const cleaned = String(str || '')
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return cleaned.slice(0, 48);
}

function formatLogTimestamp(date) {
  return date.toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function sendJson(res, statusCode, obj, extraHeaders) {
  const headers = Object.assign(
    {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    },
    extraHeaders || {}
  );
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(obj));
}

function handleDebugLogPost(req, res, logDir, quiet) {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept'
  };

  let totalBytes = 0;
  let tooLarge = false;
  const chunks = [];

  req.on('data', (chunk) => {
    if (tooLarge) return;
    totalBytes += chunk.length;
    if (totalBytes > MAX_DEBUG_LOG_BYTES) {
      tooLarge = true;
      sendJson(res, 413, { ok: false, error: 'Debug log payload too large' }, corsHeaders);
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 400, { ok: false, error: 'Request stream error' }, corsHeaders);
    }
  });

  req.on('end', () => {
    if (tooLarge || res.headersSent) return;
    let payload;
    try {
      const raw = Buffer.concat(chunks).toString('utf8');
      payload = JSON.parse(raw);
    } catch (_err) {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' }, corsHeaders);
      return;
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      sendJson(res, 400, { ok: false, error: 'Expected JSON object payload' }, corsHeaders);
      return;
    }

    try {
      fs.mkdirSync(logDir, { recursive: true });
      const track = payload.trackSession && payload.trackSession.track ? payload.trackSession.track : null;
      const artistSlug = sanitizeSlug(track && track.artist);
      const titleSlug = sanitizeSlug(track && track.title);
      const trackSlug = [artistSlug, titleSlug].filter(Boolean).join('_') || 'idle';
      const fileName = `${formatLogTimestamp(new Date())}_${trackSlug}.json`;
      const filePath = path.join(logDir, fileName);
      const latestPath = path.join(logDir, 'latest.json');
      const serialized = JSON.stringify(payload, null, 2) + '\n';

      fs.writeFileSync(filePath, serialized, 'utf8');
      fs.writeFileSync(latestPath, serialized, 'utf8');

      const relFile = path.relative(ROOT_DIR, filePath);
      const relLatest = path.relative(ROOT_DIR, latestPath);
      const displayFile = relFile.startsWith('..') ? filePath : relFile;
      const displayLatest = relLatest.startsWith('..') ? latestPath : relLatest;

      if (!quiet) {
        const trackLabel = track && (track.artist || track.title)
          ? `${track.artist || 'Unknown'} - ${track.title || 'Unknown'}`
          : 'Idle / No Track';
        console.log(`[debug-log] Saved ${displayFile} (and ${displayLatest}) [${trackLabel}]`);
      }

      sendJson(res, 200, { ok: true, file: displayFile, latestFile: displayLatest }, corsHeaders);
    } catch (writeErr) {
      sendJson(res, 500, { ok: false, error: writeErr.message || 'Failed to save debug log' }, corsHeaders);
    }
  });
}

function createServer(options) {
  const opts = options || {};
  const logDir = opts.logDir || path.join(ROOT_DIR, 'logs');
  const quiet = Boolean(opts.quiet);
  const enableDebugLog = Boolean(opts.enableDebugLog);

  return http.createServer((req, res) => {
    let reqUrl;
    try {
      const hostHeader = typeof req.headers.host === 'string' && req.headers.host.trim()
        ? req.headers.host.trim()
        : 'localhost';
      reqUrl = new URL(req.url || '/', `http://${hostHeader}`);
    } catch (_err) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (reqUrl.pathname === '/api/debug-log') {
      if (!enableDebugLog) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Accept'
        });
        res.end();
        return;
      }
      if (req.method === 'POST') {
        handleDebugLogPost(req, res, logDir, quiet);
        return;
      }
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    if (reqUrl.pathname === '/api/network-info') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const body = JSON.stringify({ ok: true, subnets: getLanSubnets() });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        if (req.method === 'HEAD') {
          res.end();
        } else {
          res.end(body);
        }
        return;
      }
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    if (reqUrl.pathname === '/demo' || reqUrl.pathname === '/demo.html') {
      fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8', (err, rawHtml) => {
        if (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Server Error');
          return;
        }
        try {
          const demoHtml = buildDemoHtml(rawHtml);
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate'
          });
          if (req.method === 'HEAD') {
            res.end();
          } else {
            res.end(demoHtml);
          }
        } catch (_transformErr) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Demo Build Error');
        }
      });
      return;
    }

    let filePath;
    try {
      filePath = resolveStaticPath(reqUrl.pathname);
    } catch (_err) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (!filePath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    fs.readFile(filePath, (err, content) => {
      if (err) {
        res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(err.code === 'ENOENT' ? 'Not Found' : 'Server Error');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store, no-cache, must-revalidate'
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(content);
      }
    });
  });
}

function isDebugLogFlagEnabled(argv, env) {
  const args = Array.isArray(argv) ? argv : process.argv;
  const environment = env || process.env;
  return environment.ENABLE_DEBUG_LOG === '1' ||
    environment.npm_config_debug_log === 'true' ||
    args.includes('--debug-log');
}

function printStartupBanner(port, options) {
  const opts = options || {};
  const lanIps = getLanAddresses();
  const primaryIp = lanIps[0] || 'localhost';
  const baseUrl = `http://${primaryIp}:${port}/`;

  console.log('');
  console.log('========================================================================');
  console.log('  TV Companion for BluOS — Local HTTP Server');
  console.log('========================================================================');
  console.log(`  TV Browser URL : ${baseUrl}`);
  console.log(`  Demo Preview   : http://${primaryIp}:${port}/demo.html`);
  if (lanIps.length > 1) {
    lanIps.slice(1).forEach((ip) => console.log(`  Alternate LAN  : http://${ip}:${port}/`));
  }
  console.log(`  Debug Log API  : ${opts.enableDebugLog ? 'enabled (logs/)' : 'disabled (run "npm run start:debug", "npm start --debug-log", or ENABLE_DEBUG_LOG=1)'}`);
  console.log('');
  console.log('  Configure player IP & optional API keys directly in TV Settings (Gear icon)');
  console.log('  using the TV remote or your TV\'s phone keyboard app (LG ThinQ, Google TV / Home, or Samsung SmartThings).');
  console.log('========================================================================');
  console.log('');
}

if (require.main === module) {
  const enableDebugLog = isDebugLogFlagEnabled(process.argv, process.env);
  const server = createServer({ enableDebugLog });
  server.listen(PORT, HOST, () => {
    printStartupBanner(PORT, { enableDebugLog });
  });
}

module.exports = { createServer, getLanAddresses, getLanSubnets, resolveStaticPath, isDebugLogFlagEnabled };
