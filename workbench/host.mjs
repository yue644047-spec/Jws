import { createServer, request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { createReadStream, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { acceptHmrTelemetry } from './server/handler.ts';

const OWN_COOKIE = 'jws-workbench-v1';

export function derivePreviewToken(token) {
  return createHmac('sha256', token).update('jws-preview-v1').digest('hex').slice(0, 32);
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

function readCookie(headerValue, name) {
  if (typeof headerValue !== 'string') return undefined;
  for (const segment of headerValue.split(';')) {
    const at = segment.indexOf('=');
    if (at === -1 || segment.slice(0, at).trim() !== name) continue;
    return segment.slice(at + 1).trim();
  }
  return undefined;
}

function sameSecret(actual, expected) {
  const left = Buffer.from(actual, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function makeTarget(url) {
  const parsed = new URL(url);
  return { url: parsed, authority: parsed.host, origin: parsed.origin };
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

function proxyHeaders(req, target) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (name === 'host' || name === 'cookie' || name === 'origin' || name === 'referer' || name === 'connection') continue;
    headers[name] = value;
  }
  headers.host = target.authority;
  if (req.headers.origin !== undefined) headers.origin = target.origin;
  if (req.headers.referer !== undefined) headers.referer = target.origin + '/';
  return headers;
}

/**
 * Create the unified local Workbench HTTP/WebSocket host.
 */
export function createWorkbenchHost({
  distDir,
  devUrl,
  apiHandler,
  monitor,
  token = randomBytes(32).toString('hex'),
  hmrSecret = randomBytes(24).toString('hex'),
  previewToken = derivePreviewToken(token),
  log = () => {},
}) {
  const dev = devUrl === undefined ? undefined : makeTarget(devUrl);
  const root = resolve(distDir);
  const shell = resolve(root, 'index.html');

  function authorized(req) {
    const cookie = readCookie(req.headers.cookie, OWN_COOKIE);
    return cookie !== undefined && sameSecret(cookie, token);
  }

  function fileFor(pathname) {
    const target = resolve(root, '.' + pathname);
    if (target !== root && !target.startsWith(root + sep)) return undefined;
    try {
      if (!statSync(target).isFile()) return undefined;
    } catch {
      return undefined;
    }
    return target;
  }

  function serveFile(req, res, file) {
    const extension = extname(file).toLowerCase();
    const immutable = /^[\\/]assets[\\/]/.test(file.slice(root.length));
    res.writeHead(200, {
      'content-type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }

  function forwardToDev(req, res) {
    const upstream = httpRequest({
      protocol: dev.url.protocol,
      hostname: dev.url.hostname,
      port: dev.url.port,
      method: req.method,
      path: req.url,
      headers: proxyHeaders(req, dev),
    }, upstreamResponse => {
      res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(res);
    });
    upstream.on('error', error => {
      if (!res.headersSent) sendJson(res, 502, { error: 'Vite 开发服务器不可达', detail: error.message });
      else res.destroy();
    });
    req.pipe(upstream);
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://jws.invalid');
    } catch {
      res.writeHead(400).end();
      return;
    }
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === '/__host/health') {
      sendJson(res, 200, { ok: true, ...(dev === undefined ? { dist: root } : { dev: dev.origin }) });
      return;
    }

    if (pathname === '/api/hmr-telemetry' && req.method === 'POST') {
      const provided = typeof req.headers['x-jws-hmr-secret'] === 'string' ? req.headers['x-jws-hmr-secret'] : '';
      if (!provided || !sameSecret(provided, hmrSecret)) {
        sendJson(res, 401, { error: 'HMR telemetry unauthorized' });
        return;
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        bytes += buf.length;
        if (bytes > 262_144) { sendJson(res, 413, { error: 'payload too large' }); return; }
        chunks.push(buf);
      }
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (monitor && payload && typeof payload === 'object' && !Array.isArray(payload)) {
          const recorded = acceptHmrTelemetry(monitor, payload);
          sendJson(res, 200, recorded);
          return;
        }
        sendJson(res, 400, { error: 'invalid telemetry payload' });
      } catch {
        sendJson(res, 400, { error: 'invalid json' });
      }
      return;
    }

    if (pathname === '/launch') {
      const candidate = url.searchParams.get('token') ?? '';
      if (!sameSecret(candidate, token)) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('launch token rejected\n');
        return;
      }
      res.writeHead(303, {
        location: './',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'set-cookie': `${OWN_COOKIE}=${token}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`,
      });
      res.end();
      return;
    }

    if (pathname.startsWith('/preview/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const candidate = pathname.slice('/preview/'.length).split('/')[0] ?? '';
      if (!candidate || !sameSecret(candidate, previewToken)) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('preview token rejected\n');
        return;
      }
      if (apiHandler && await apiHandler(req, res)) return;
      sendJson(res, 404, { error: '预览资源不存在' });
      return;
    }

    if (!authorized(req)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('open this workbench through its launch URL\n');
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (apiHandler && await apiHandler(req, res)) return;
      sendJson(res, 404, { error: '接口不存在' });
      return;
    }

    if (dev !== undefined) {
      forwardToDev(req, res);
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (pathname === '/' || pathname === '/index.html') {
        serveFile(req, res, shell);
        return;
      }
      const asset = fileFor(pathname);
      if (asset !== undefined) {
        serveFile(req, res, asset);
        return;
      }
      if (!extname(pathname)) {
        serveFile(req, res, shell);
        return;
      }
    }
    sendJson(res, 404, { error: '页面资源不存在' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      log('request failed: ' + error.message);
      if (!res.headersSent) sendJson(res, 500, { error: 'workbench host failed', detail: error.message });
      else res.destroy();
    });
  });

  const upgraded = new Set();
  server.on('upgrade', (req, socket, head) => {
    const fail = () => {
      if (!socket.destroyed) socket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n');
      socket.destroy();
    };
    if (!authorized(req) || dev === undefined) {
      fail();
      return;
    }
    upgraded.add(socket);
    socket.on('close', () => upgraded.delete(socket));
    const upstream = createConnection({ host: dev.url.hostname, port: Number(dev.url.port) });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    upstream.on('connect', () => {
      const headers = proxyHeaders(req, dev);
      headers.connection = 'Upgrade';
      headers.upgrade = req.headers.upgrade ?? 'websocket';
      let raw = `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1\r\n`;
      for (const [name, value] of Object.entries(headers)) {
        for (const item of Array.isArray(value) ? value : [value]) raw += `${name}: ${item}\r\n`;
      }
      upstream.write(raw + '\r\n');
      if (head !== undefined && head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
  });

  return {
    server,
    token,
    hmrSecret,
    previewToken,
    launchUrl(origin) {
      return `${origin}/launch?token=${token}`;
    },
    listen(port = 0) {
      return new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolveListen(server.address().port);
        });
      });
    },
    close() {
      return new Promise(resolveClose => {
        server.close(() => resolveClose());
        server.closeAllConnections();
        for (const socket of upgraded) socket.destroy();
      });
    },
  };
}
