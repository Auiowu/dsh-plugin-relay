import test from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { buildAltNames, certificateFingerprint, detectDefaultRouteIPv4, ensureTlsCertificate, isVirtualInterfaceName, localIPv4Addresses, pickAdvertiseHost, resolveAdvertiseHost } from '../src/tls.ts'

async function withTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-relay-tls-'))
  try { await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

function lanInterfaces(): NodeJS.Dict<os.NetworkInterfaceInfo[]> {
  return {
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' } as os.NetworkInterfaceInfo],
    wlan0: [
      { address: '192.168.31.7', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:01', internal: false, cidr: '192.168.31.7/24' } as os.NetworkInterfaceInfo,
      { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '00:00:00:00:00:01', internal: false, scopeid: 1, cidr: 'fe80::1/64' } as os.NetworkInterfaceInfo,
    ],
    eth0: [{ address: '10.0.0.5', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:02', internal: false, cidr: '10.0.0.5/8' } as os.NetworkInterfaceInfo],
  }
}

test('detected LAN IPv4 addresses are ordered with private ranges first', () => {
  const addresses = localIPv4Addresses(lanInterfaces())
  assert.deepEqual(addresses, ['192.168.31.7', '10.0.0.5'])
  assert.equal(localIPv4Addresses({}).length, 0)
})

test('advertise host prefers explicit IP literal, then first LAN IPv4, then loopback', () => {
  assert.equal(pickAdvertiseHost('', lanInterfaces()), '192.168.31.7')
  assert.equal(pickAdvertiseHost('10.1.2.3', lanInterfaces()), '10.1.2.3')
  assert.equal(pickAdvertiseHost('[fe80::2]', lanInterfaces()), 'fe80::2')
  assert.equal(pickAdvertiseHost('not-an-ip', lanInterfaces()), '192.168.31.7')
  assert.equal(pickAdvertiseHost('', {}), '127.0.0.1')
})

test('certificate SANs include localhost, loopback and detected LAN IPv4 addresses', () => {
  const alt = buildAltNames(['192.168.50.4', 'relay.local'], lanInterfaces())
  assert.ok(alt.dns.includes('localhost'))
  assert.ok(alt.dns.includes('relay.local'))
  assert.ok(alt.ips.includes('127.0.0.1'))
  assert.ok(alt.ips.includes('::1'))
  assert.ok(alt.ips.includes('192.168.31.7'))
  assert.ok(alt.ips.includes('10.0.0.5'))
  assert.ok(alt.ips.includes('192.168.50.4'))
})

function multiNicInterfaces(): NodeJS.Dict<os.NetworkInterfaceInfo[]> {
  const iface = (address: string, family: 'IPv4' | 'IPv6' = 'IPv4', internal = false): os.NetworkInterfaceInfo => ({
    address, netmask: '255.255.255.0', family, mac: '00:00:00:00:00:00', internal,
    ...(family === 'IPv4' ? { cidr: address + '/24' } : { scopeid: 0, cidr: address + '/64' }),
  } as os.NetworkInterfaceInfo)
  return {
    'vEthernet (WSL)': [iface('172.26.128.1')],
    'VMware Network Adapter VMnet1': [iface('192.168.13.1')],
    'VMware Network Adapter VMnet8': [iface('192.168.17.1')],
    'VirtualBox Host-Only Network': [iface('192.168.56.1')],
    'vEthernet (Default Switch)': [iface('192.168.240.1')],
    'vEthernet (管理)': [iface('169.254.232.143')],
    'Loopback Pseudo-Interface 1': [iface('127.0.0.1', 'IPv4', true)],
    '以太网 5': [iface('192.168.56.1')],
    '以太网': [iface('172.20.10.8')],
  }
}

test('default-route detection wins over interface ordering: real 172.28 NIC is advertised despite 192.168 virtual adapters', async () => {
  const interfaces = multiNicInterfaces()
  // With virtual adapters filtered, the offline fallback already resolves the physical 172.28 NIC.
  assert.equal(pickAdvertiseHost('', interfaces), '172.20.10.8')
  // A real physical 192.168 WLAN would win the private-range ranking, so the route probe must take priority.
  const unit = (address: string): os.NetworkInterfaceInfo => ({ address, netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: address + '/24' } as os.NetworkInterfaceInfo)
  const ranked: NodeJS.Dict<os.NetworkInterfaceInfo[]> = { WLAN: [unit('192.168.0.11')], '以太网': [unit('172.20.10.8')] }
  assert.equal(pickAdvertiseHost('', ranked), '192.168.0.11')
  assert.equal(pickAdvertiseHost('', ranked, '172.20.10.8'), '172.20.10.8')
  assert.equal(await resolveAdvertiseHost('', { probe: async () => '172.20.10.8', interfaces: ranked }), '172.20.10.8')
  // Probe results that are not a local non-internal IPv4 address are ignored and fall back to interface ranking.
  assert.equal(await resolveAdvertiseHost('', { probe: async () => '203.0.113.9', interfaces: ranked }), '192.168.0.11')
  assert.equal(await resolveAdvertiseHost('', { probe: async () => '127.0.0.1', interfaces: ranked }), '192.168.0.11')
  assert.equal(await resolveAdvertiseHost('', { probe: async () => '169.254.1.2', interfaces: ranked }), '192.168.0.11')
})

test('fallback excludes virtual adapters, link-local addresses and numbered duplicate names', async () => {
  const interfaces = multiNicInterfaces()
  for (const name of ['vEthernet (WSL)', 'VMware Network Adapter VMnet8', 'VirtualBox Host-Only Network', 'Hyper-V Virtual Ethernet Adapter', 'Docker0', 'Tailscale', 'ZeroTier One', 'TAP-Windows Adapter V9', 'Bluetooth Network Connection', 'WireGuard Tunnel', 'vEthernet (Default Switch)']) {
    assert.equal(isVirtualInterfaceName(name), true, name)
  }
  for (const name of ['以太网', 'WLAN', 'eth0', 'wlan0', 'Ethernet']) assert.equal(isVirtualInterfaceName(name), false, name)
  // Probe failure -> fallback: VMnet/VirtualBox/link-local excluded, numbered "以太网 5" ranked after the primary "以太网".
  const offline = await resolveAdvertiseHost('', { probe: async () => undefined, interfaces })
  assert.equal(offline, '172.20.10.8')
  const rejected = await resolveAdvertiseHost('', { probe: async () => { throw new Error('udp unavailable') }, interfaces })
  assert.equal(rejected, '172.20.10.8')
  // Only virtual adapters left -> loopback rather than an unreachable virtual address.
  const virtualOnly: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
    'vEthernet (Default Switch)': multiNicInterfaces()['vEthernet (Default Switch)'],
    'VMware Network Adapter VMnet1': multiNicInterfaces()['VMware Network Adapter VMnet1'],
  }
  assert.equal(await resolveAdvertiseHost('', { probe: async () => undefined, interfaces: virtualOnly }), '127.0.0.1')
  // Link-local and loopback-only addresses are never chosen.
  const linkLocalOnly: NodeJS.Dict<os.NetworkInterfaceInfo[]> = { '以太网': [{ ...(multiNicInterfaces()['以太网']![0]!), address: '169.254.10.20', cidr: '169.254.10.20/16' }] }
  assert.equal(await resolveAdvertiseHost('', { probe: async () => undefined, interfaces: linkLocalOnly }), '127.0.0.1')
})

test('explicit advertiseHost wins over route detection; invalid values fall through without throwing', async () => {
  let probeCalls = 0
  const probe = async (): Promise<string | undefined> => { probeCalls += 1; return '172.20.10.8' }
  const interfaces = multiNicInterfaces()
  assert.equal(await resolveAdvertiseHost('10.1.2.3', { probe, interfaces }), '10.1.2.3')
  assert.equal(await resolveAdvertiseHost('[fe80::2]', { probe, interfaces }), 'fe80::2')
  assert.equal(probeCalls, 0, 'explicit config must not touch the network probe')
  assert.equal(await resolveAdvertiseHost('not-an-ip', { probe, interfaces }), '172.20.10.8')
  assert.equal(probeCalls, 1)
  assert.equal(await resolveAdvertiseHost('', { probe: async () => { throw new Error('boom') }, interfaces }), '172.20.10.8')
  assert.equal(await resolveAdvertiseHost(undefined, { probe: async () => undefined, interfaces: {} }), '127.0.0.1')
})

test('detectDefaultRouteIPv4 never throws and resolves undefined for malformed or unreachable probe targets', async () => {
  const started = Date.now()
  const value = await detectDefaultRouteIPv4([{ address: 'not-an-ip', port: 0 }], 30)
  assert.equal(value, undefined)
  assert.ok(Date.now() - started < 2000)
})

test('first start generates and persists an EC certificate; later starts reuse the same fingerprint', async () => {
  await withTemp(async (dir) => {
    const first = await ensureTlsCertificate(dir)
    assert.equal(first.generated, true)
    assert.match(first.fingerprint, /^[0-9a-f]{64}$/)
    const x509 = new X509Certificate(first.cert)
    assert.ok(x509.checkPrivateKey(createPrivateKey(first.key)))
    const san = x509.subjectAltName ?? ''
    assert.ok(san.includes('DNS:localhost'))
    assert.ok(san.includes('IP Address:127.0.0.1'))
    assert.ok(san.includes('IP Address:::1') || san.includes('IP Address:0:0:0:0:0:0:0:1'))
    assert.equal(certificateFingerprint(first.cert), first.fingerprint)
    assert.ok(!first.cert.includes('PRIVATE KEY'))
    assert.ok(first.key.includes('PRIVATE KEY'))
    assert.ok(Date.parse(x509.validTo) > Date.now() + 365 * 24 * 3600 * 1000)

    const certStat = await stat(path.join(dir, 'tls', 'cert.pem'))
    const keyStat = await stat(path.join(dir, 'tls', 'key.pem'))
    if (process.platform !== 'win32') {
      assert.equal(keyStat.mode & 0o777, 0o600)
      assert.equal(certStat.mode & 0o777, 0o644)
    }
    const second = await ensureTlsCertificate(dir)
    assert.equal(second.generated, false)
    assert.equal(second.fingerprint, first.fingerprint)
    assert.equal(await readFile(path.join(dir, 'tls', 'cert.pem'), 'utf8'), first.cert)
  })
})

test('a damaged key causes rotation with a new fingerprint', async () => {
  await withTemp(async (dir) => {
    const first = await ensureTlsCertificate(dir)
    await writeFile(path.join(dir, 'tls', 'key.pem'), 'not a key')
    const rotated = await ensureTlsCertificate(dir)
    assert.equal(rotated.generated, true)
    assert.notEqual(rotated.fingerprint, first.fingerprint)
    assert.ok(new X509Certificate(rotated.cert).checkPrivateKey(createPrivateKey(rotated.key)))
  })
})

test('an expired certificate is regenerated', async () => {
  await withTemp(async (dir) => {
    const first = await ensureTlsCertificate(dir, { days: 1 })
    assert.equal(first.generated, true)
    const later = await ensureTlsCertificate(dir, { now: Date.now() + 10 * 24 * 3600 * 1000 })
    assert.equal(later.generated, true)
    assert.notEqual(later.fingerprint, first.fingerprint)
  })
})

test('generated certificate completes a real TLS handshake for 127.0.0.1', async () => {
  await withTemp(async (dir) => {
    const material = await ensureTlsCertificate(dir)
    const server = https.createServer({ key: material.key, cert: material.cert, minVersion: 'TLSv1.2' }, (_req, res) => { res.end('ok') })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      assert.ok(address !== null && typeof address === 'object')
      const port = (address as { port: number }).port
      const body = await new Promise<string>((resolve, reject) => {
        const req = https.request({ host: '127.0.0.1', port, path: '/', ca: material.cert, servername: 'localhost', agent: false }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        })
        req.on('error', reject)
        req.end()
      })
      assert.equal(body, 'ok')
      // Pin comparison: SHA-256 of the presented leaf DER equals the persisted fingerprint.
      const handshake = await new Promise<X509Certificate>((resolve, reject) => {
        const req = https.request({ host: '127.0.0.1', port, path: '/', rejectUnauthorized: false, agent: false }, (res) => {
          const socket = res.socket as import('node:tls').TLSSocket
          const cert = socket.getPeerCertificate()
          res.resume()
          res.on('end', () => resolve(new X509Certificate(cert.raw)))
        })
        req.on('error', reject)
        req.end()
      })
      assert.equal(certificateFingerprint(handshake.toString()), material.fingerprint)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
