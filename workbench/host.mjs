/**
 * Host the personal workbench on Jws.
 *
 * Jws owns the address, the launch token and the process. The DSH kernel keeps
 * the engine (sessions, projects, knowledge); every request Jws cannot answer
 * from its own files is forwarded there with the kernel's own browser cookie,
 * so the page never sees the kernel origin or its launch token.
 */
import { createServer, request as httpRequest } from 'node:http'
import { createConnection } from 'node:net'
import { createReadStream, statSync } from 'node:fs'
import { extname, resolve, sep } from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'

/** Cookie that carries this host's own launch token. */
const OWN_COOKIE = 'jws-workbench-v1'

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

function readCookie(headerValue, name) {
  if (typeof headerValue !== 'string') return undefined
  for (const segment of headerValue.split(';')) {
    const at = segment.indexOf('=')
    if (at === -1 || segment.slice(0, at).trim() !== name) continue
    return segment.slice(at + 1).trim()
  }
  return undefined
}

function sameSecret(actual, expected) {
  const left = Buffer.from(actual, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

/** Authentication state of the upstream kernel, kept fresh across kernel restarts. */
class KernelSession {
  constructor(url) {
    this.url = new URL(url)
    /** Kernel URL for one index request: the launch token lives in its query. */
    this.indexUrl = this.url.href
    this.cookie = undefined
    this.pending = undefined
  }

  get authority() {
    return this.url.host
  }

  get origin() {
    return this.url.origin
  }

  /** Resolve the kernel cookie once; a failed attempt is retried by the next caller. */
  async ensure() {
    if (this.cookie !== undefined) return this.cookie
    this.pending ??= this.exchange().finally(() => { this.pending = undefined })
    return this.pending
  }

  async exchange() {
    const response = await fetch(this.indexUrl, { redirect: 'manual', headers: { 'cache-control': 'no-store' } })
    const cookies = response.headers.getSetCookie?.() ?? []
    const minted = cookies.map(value => value.split(';')[0]).find(value => value !== '')
    if (response.status !== 303 || minted === undefined) {
      throw new Error(`kernel did not accept the launch token (HTTP ${String(response.status)})`)
    }
    this.cookie = minted
    return minted
  }

  /** Drop a cookie the kernel rejected, so the next request re-exchanges the token. */
  reset() {
    this.cookie = undefined
  }
}

function proxyHeaders(req, kernel, cookie) {
  const headers = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (name === 'host' || name === 'cookie' || name === 'origin' || name === 'referer' || name === 'connection') continue
    headers[name] = value
  }
  headers.host = kernel.authority
  if (req.headers.origin !== undefined) headers.origin = kernel.origin
  if (req.headers.referer !== undefined) headers.referer = kernel.origin + '/'
  if (cookie !== undefined) headers.cookie = cookie
  return headers
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

/**
 * Start the host.
 * @param {object} options
 * @param {string} options.kernelUrl Kernel entry URL carrying its launch token.
 * @param {string} options.distDir Directory holding the built workbench frontend.
 * @param {string} [options.token] Launch token for this host; generated when omitted.
 * @param {(message: string) => void} [options.log]
 */
export function createWorkbenchHost({ kernelUrl, distDir, token = randomBytes(32).toString('hex'), log = () => {}, verbose = false }) {
  const kernel = new KernelSession(kernelUrl)
  const root = resolve(distDir)
  /** The SPA shell, served for `/` and for extension-less routes. */
  const shell = resolve(root, 'index.html')

  function authorized(req) {
    const cookie = readCookie(req.headers.cookie, OWN_COOKIE)
    return cookie !== undefined && sameSecret(cookie, token)
  }

  function fileFor(pathname) {
    const target = resolve(root, '.' + pathname)
    if (target !== root && !target.startsWith(root + sep)) return undefined
    try {
      if (!statSync(target).isFile()) return undefined
    } catch {
      return undefined
    }
    return target
  }

  function serveFile(req, res, file) {
    const extension = extname(file).toLowerCase()
    const immutable = /^[\\/]assets[\\/]/.test(file.slice(root.length))
    res.writeHead(200, {
      'content-type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    createReadStream(file).on('error', () => res.destroy()).pipe(res)
  }

  async function proxy(req, res) {
    let cookie
    try {
      cookie = await kernel.ensure()
    } catch (error) {
      log('kernel unreachable: ' + error.message)
      sendJson(res, 503, { error: 'workbench kernel is unreachable', detail: error.message })
      return
    }
    const upstream = httpRequest({
      protocol: kernel.url.protocol,
      hostname: kernel.url.hostname,
      port: kernel.url.port,
      method: req.method,
      path: req.url,
      headers: proxyHeaders(req, kernel, cookie),
    }, upstreamResponse => {
      if (upstreamResponse.statusCode === 401) kernel.reset()
      if (verbose) log(`${req.method ?? 'GET'} ${req.url ?? '/'} -> ${String(upstreamResponse.statusCode)}`)
      res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
      upstreamResponse.pipe(res)
    })
    upstream.on('error', error => {
      if (!res.headersSent) sendJson(res, 502, { error: 'workbench kernel request failed', detail: error.message })
      else res.destroy()
    })
    req.pipe(upstream)
  }

  async function handle(req, res) {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://jws.invalid')
    } catch {
      res.writeHead(400).end()
      return
    }
    const pathname = decodeURIComponent(url.pathname)

    if (pathname === '/__host/health') {
      sendJson(res, 200, { ok: true, kernel: kernel.origin, dist: root })
      return
    }
    if (pathname === '/launch') {
      const candidate = url.searchParams.get('token') ?? ''
      if (!sameSecret(candidate, token)) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('launch token rejected\n')
        return
      }
      res.writeHead(303, {
        location: './',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'set-cookie': `${OWN_COOKIE}=${token}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`,
      })
      res.end()
      return
    }
    if (!authorized(req)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end('open this workbench through its launch URL\n')
      return
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (pathname === '/' || pathname === '/index.html') {
        serveFile(req, res, shell)
        return
      }
      const asset = fileFor(pathname)
      if (asset !== undefined) {
        serveFile(req, res, asset)
        return
      }
      // Unknown extension-less paths are client routes; hashed misses stay 404 from the kernel.
      if (!pathname.startsWith('/api') && !extname(pathname)) {
        serveFile(req, res, shell)
        return
      }
    }
    await proxy(req, res)
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      log('request failed: ' + error.message)
      if (!res.headersSent) sendJson(res, 500, { error: 'workbench host failed', detail: error.message })
      else res.destroy()
    })
  })

  // The SPA talks to the kernel over a WebSocket; forward the upgrade untouched
  // apart from the kernel's host, origin and cookie.
  /** Upgraded sockets leave the HTTP server's connection tracking; keep them for shutdown. */
  const upgraded = new Set()
  server.on('upgrade', (req, socket, head) => {
    const fail = () => {
      if (!socket.destroyed) socket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n')
      socket.destroy()
    }
    if (!authorized(req)) {
      fail()
      return
    }
    upgraded.add(socket)
    socket.on('close', () => upgraded.delete(socket))
    void (async () => {
      const cookie = await kernel.ensure().catch(() => undefined)
      const upstream = createConnection({ host: kernel.url.hostname, port: Number(kernel.url.port) })
      upstream.on('error', () => socket.destroy())
      socket.on('error', () => upstream.destroy())
      upstream.on('connect', () => {
        const headers = proxyHeaders(req, kernel, cookie)
        headers.connection = 'Upgrade'
        headers.upgrade = req.headers.upgrade ?? 'websocket'
        let raw = `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1\r\n`
        for (const [name, value] of Object.entries(headers)) {
          for (const item of Array.isArray(value) ? value : [value]) raw += `${name}: ${item}\r\n`
        }
        upstream.write(raw + '\r\n')
        if (head !== undefined && head.length > 0) upstream.write(head)
        upstream.pipe(socket)
        socket.pipe(upstream)
      })
    })().catch(error => {
      log('upgrade failed: ' + error.message)
      fail()
    })
  })

  return {
    server,
    token,
    kernel,
    /** Launch URL for a browser: sets this host's cookie and drops the query token. */
    launchUrl(origin) {
      return `${origin}/launch?token=${token}`
    },
    listen(port = 0) {
      return new Promise((resolveListen, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          resolveListen(server.address().port)
        })
      })
    },
    close() {
      return new Promise(resolveClose => {
        server.close(() => resolveClose())
        // Keep-alive and upgraded sockets do not end on their own; shutdown must not wait for them.
        server.closeAllConnections()
        for (const socket of upgraded) socket.destroy()
      })
    },
  }
}
