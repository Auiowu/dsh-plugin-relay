#!/usr/bin/env node
// Build smoke: import the bundled ESM entry from a real ESM module (no CJS -e wrapper / global require),
// check the Host plugin exports, then run apply() against a fake Cordis context with real HTTPS + TLS +
// loopback pairing so apply-time dynamic requires in bundled CJS dependencies are exercised too.
import net from 'node:net'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const entry = process.argv[2] === undefined ? path.join(root, 'dist/index.js') : path.resolve(process.cwd(), process.argv[2])
const rel = path.relative(root, entry).split(path.sep).join('/')

function fail(message) {
  console.error('bundle smoke FAILED: ' + message)
  process.exit(1)
}
function assert(condition, message) { if (!condition) fail(message) }

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      srv.close(() => resolve(port))
    })
  })
}

function request(port, method, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, method, path: requestPath, rejectUnauthorized: false, agent: false, headers: { 'X-DSH-Relay-Protocol': '1', ...headers } }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode ?? 0, json, text })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.setTimeout(3000, () => req.destroy(new Error('timeout')))
    req.end()
  })
}

const mod = await import(pathToFileURL(entry).href)
assert(typeof mod.apply === 'function', 'missing export apply(ctx, config)')
assert(mod.name === 'dsh-relay', 'unexpected plugin name export: ' + String(mod.name))
assert(Array.isArray(mod.inject) && mod.inject.includes('sessionController'), 'missing inject declaration')
assert(mod.Config !== undefined && typeof mod.Config === 'function', 'missing Config schema export')
const defaults = mod.Config({})
assert(defaults.port === 48765, 'Config default port mismatch: ' + String(defaults.port))
assert(defaults.bindHost === '0.0.0.0', 'Config default bindHost mismatch')
assert(defaults.pairingTtlSeconds === 120, 'Config default pairingTtlSeconds mismatch')

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-relay-bundle-'))
const port = await freePort()
const logs = []
const effects = []
const listeners = []
const services = {
  sessionController: { list: async () => ({ items: [] }) },
  sessionQuery: {}, workspaceRegistry: {}, modelController: {}, agents: {}, agentDefaultModel: {},
}
const loggerFor = () => ({
  info: (...args) => logs.push(['info', args.join(' ')]),
  warn: (...args) => logs.push(['warn', args.join(' ')]),
  error: (...args) => logs.push(['error', args.join(' ')]),
  debug: () => {},
})
const ctx = {
  logger: loggerFor,
  on: (event, listener) => { listeners.push(event) },
  effect: (callback, label) => { effects.push({ callback, label }) },
  get: (name) => services[name],
  ...services,
}

let cleanup
try {
  mod.apply(ctx, {
    port, bindHost: '127.0.0.1', serverName: 'Bundle Smoke', advertiseHost: '127.0.0.1',
    pairingTtlSeconds: 120, allowPairing: true, localControl: true, dataDir,
    rateLimitPerMinute: 300, maxConnections: 8,
  })
  assert(listeners.includes('agent/assistant-stream'), 'apply did not register agent/assistant-stream listener')
  assert(effects.length === 1 && typeof effects[0].callback === 'function', 'apply did not register exactly one ctx.effect')
  cleanup = effects[0].callback()
  assert(typeof cleanup === 'function', 'ctx.effect callback did not return a cleanup function')

  let info
  let lastError
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const res = await request(port, 'GET', '/v1/info')
      if (res.status === 200) { info = res; break }
      lastError = new Error('status ' + String(res.status))
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (info === undefined) fail('HTTPS listener did not come up: ' + String(lastError))
  assert(info.json?.protocolVersion === 1, 'info protocolVersion mismatch')
  assert(info.json?.name === 'Bundle Smoke', 'info name mismatch: ' + String(info.json?.name))

  const secret = (await readFile(path.join(dataDir, 'local-control.secret'), 'utf8')).trim()
  assert(/^[A-Za-z0-9_-]{43}$/.test(secret), 'local control secret was not generated')
  const pairing = await request(port, 'GET', '/v1/local/pairing', { 'X-DSH-Relay-Local-Token': secret })
  assert(pairing.status === 200, 'local pairing helper failed: ' + String(pairing.status) + ' ' + pairing.text)
  assert(typeof pairing.json?.pairingUri === 'string' && pairing.json.pairingUri.startsWith('dshrelay://pair?host=127.0.0.1&port=' + String(port) + '&fp='), 'unexpected pairing URI')
  const errors = logs.filter(([level]) => level === 'error')
  assert(errors.length === 0, 'apply logged errors: ' + JSON.stringify(errors))
  await cleanup()
  cleanup = undefined
  await new Promise((resolve) => setTimeout(resolve, 100))
  const errorsAfter = logs.filter(([level]) => level === 'error')
  assert(errorsAfter.length === 0, 'cleanup logged errors: ' + JSON.stringify(errorsAfter))
  console.log('bundle smoke ok: ' + rel + ' — real ESM import, exports, apply(ctx.effect + ctx.on), bundled TLS certificate generation, HTTPS /v1/info, loopback /v1/local/pairing and cleanup')
} catch (error) {
  try { if (cleanup !== undefined) await cleanup() } catch {}
  console.error('bundle smoke FAILED: ' + (error && error.stack ? error.stack : String(error)))
  process.exitCode = 1
} finally {
  await rm(dataDir, { recursive: true, force: true })
}
