/**
 * Contract tests for the Jws-hosted workbench: launch token, static files, API
 * proxy and WebSocket forwarding against a fake kernel.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createWorkbenchHost } from '../host.mjs'

const TOKEN = 'kernel-token'

/** Fake kernel: mints a cookie, serves a shell, echoes API and WebSocket traffic. */
async function fakeKernel() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://kernel.invalid')
    if (url.pathname === '/' && url.searchParams.get('token') === TOKEN) {
      res.writeHead(303, { location: './', 'set-cookie': 'ds-1=abc; Path=/; HttpOnly' })
      res.end()
      return
    }
    if (req.headers.cookie !== 'ds-1=abc') {
      res.writeHead(401).end()
      return
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>kernel shell</h1>')
      return
    }
    if (url.pathname.startsWith('/api')) {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ path: url.pathname, method: req.method, body, host: req.headers.host }))
      })
      return
    }
    res.writeHead(404).end()
  })
  server.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n')
    socket.on('data', chunk => socket.write('echo:' + chunk))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

function dist() {
  const directory = mkdtempSync(join(tmpdir(), 'jws-workbench-'))
  mkdirSync(join(directory, 'assets'))
  writeFileSync(join(directory, 'index.html'), '<!doctype html><h1>jws shell</h1>')
  writeFileSync(join(directory, 'assets/app-1.js'), 'console.log(1)')
  return directory
}

async function launch(host) {
  const response = await fetch(host.launchUrl('http://127.0.0.1:' + String(host.server.address().port)), { redirect: 'manual' })
  assert.equal(response.status, 303)
  return response.headers.getSetCookie()[0].split(';')[0]
}

test('serves the shell only with the launch cookie', async () => {
  const kernel = await fakeKernel()
  const host = createWorkbenchHost({ kernelUrl: `http://127.0.0.1:${String(kernel.port)}/?token=${TOKEN}`, distDir: dist() })
  const port = await host.listen()
  const origin = 'http://127.0.0.1:' + String(port)

  const denied = await fetch(origin + '/')
  assert.equal(denied.status, 401)

  const wrong = await fetch(origin + '/launch?token=nope', { redirect: 'manual' })
  assert.equal(wrong.status, 401)

  const cookie = await launch(host)
  const shell = await fetch(origin + '/', { headers: { cookie } })
  assert.equal(shell.status, 200)
  assert.match(await shell.text(), /jws shell/)

  const asset = await fetch(origin + '/assets/app-1.js', { headers: { cookie } })
  assert.equal(asset.status, 200)
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable')

  await host.close()
  kernel.server.closeAllConnections(); kernel.server.close()
})

test('forwards API requests with the kernel cookie and host', async () => {
  const kernel = await fakeKernel()
  const host = createWorkbenchHost({ kernelUrl: `http://127.0.0.1:${String(kernel.port)}/?token=${TOKEN}`, distDir: dist() })
  const port = await host.listen()
  const cookie = await launch(host)

  const response = await fetch('http://127.0.0.1:' + String(port) + '/api/echo', {
    method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: 'ping',
  })
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.body, 'ping')
  assert.equal(payload.host, '127.0.0.1:' + String(kernel.port))

  await host.close()
  kernel.server.closeAllConnections(); kernel.server.close()
})

test('rejects proxied traffic without the launch cookie', async () => {
  const kernel = await fakeKernel()
  const host = createWorkbenchHost({ kernelUrl: `http://127.0.0.1:${String(kernel.port)}/?token=${TOKEN}`, distDir: dist() })
  const port = await host.listen()

  const response = await fetch('http://127.0.0.1:' + String(port) + '/api/echo', { method: 'POST', body: 'x' })
  assert.equal(response.status, 401)

  await host.close()
  kernel.server.closeAllConnections(); kernel.server.close()
})

test('forwards WebSocket upgrades', async () => {
  const kernel = await fakeKernel()
  const host = createWorkbenchHost({ kernelUrl: `http://127.0.0.1:${String(kernel.port)}/?token=${TOKEN}`, distDir: dist() })
  const port = await host.listen()
  const cookie = await launch(host)

  const reply = await new Promise((resolveReply, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write('GET /api/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nCookie: ' + cookie + '\r\n\r\n')
    })
    let received = ''
    let greeted = false
    const timer = setTimeout(() => { socket.destroy(); resolveReply(received) }, 3000)
    socket.on('data', chunk => {
      received += chunk
      if (!greeted && received.includes('101')) { greeted = true; socket.write('hi') }
      if (received.includes('echo:')) { clearTimeout(timer); socket.destroy(); resolveReply(received) }
    })
    socket.on('error', error => { clearTimeout(timer); reject(error) })
  })
  assert.match(reply, /101 Switching Protocols/)
  assert.match(reply, /echo:hi/)

  await host.close()
  kernel.server.closeAllConnections(); kernel.server.close()
})

